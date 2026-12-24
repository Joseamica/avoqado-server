/**
 * "La caja liquida cualquier cheque" — caso #4 de la auditoría de permisos de piso.
 *
 * Con el switch `VenueSettings.enforceTableOwnership` encendido (PRO, opt-in), el CAJERO
 * no podía cobrar NINGUNA mesa que hubiera abierto un mesero: 403 "Solo Juan Pérez puede
 * modificar esta mesa". Cobrar es literalmente su trabajo. El único escape era
 * `tables:manage-all`, que le regalaría editar, descontar, cortesiar, cancelar, mover y
 * fusionar CUALQUIER mesa — o sea, apagar la propiedad de mesa por la puerta de atrás.
 *
 * Nace un override acotado, `tables:pay-any`: sólo exime del candado de propiedad a la
 * ruta de COBRO. Es lo que hacen Toast y Square — tienen dueño de mesa para editar el
 * cheque, pero dejan que la caja lo liquide.
 *
 * El espejo offline va en el MISMO cambio: `PAY_CASH` evalúa la misma regla en el
 * reducer, y dejarlo con el override viejo significaría que el cajero cobra con red y no
 * cobra sin ella.
 */

import { StaffRole } from '@prisma/client'
import mobileRouter from '@/routes/mobile.routes'
import tpvRouter from '@/routes/tpv.routes'
import { DEFAULT_PERMISSIONS, INDIVIDUAL_PERMISSIONS_BY_RESOURCE, hasPermission, resolvePermissions } from '@/lib/permissions'

/** Lee la lista de permisos-override con la que se montó `checkTableOwnership` en una ruta. */
function ownershipOverridesOf(router: any, method: string, path: string): string[] | undefined {
  for (const layer of router.stack ?? []) {
    if (!layer.route || layer.route.path !== path) continue
    const routeLayers: any[] = layer.route.stack ?? []
    if (!routeLayers.some(rl => rl.method === method)) continue
    const ownershipLayer = routeLayers.find(rl => Array.isArray((rl.handle as any)?.ownershipOverridePermissions))
    return (ownershipLayer?.handle as any)?.ownershipOverridePermissions
  }
  return undefined
}

/** ¿El candado de propiedad de esa ruta deja pasar dinero ya capturado (R2-6)? */
function dejaPasarDineroCapturado(router: any, method: string, path: string): boolean | undefined {
  for (const layer of router.stack ?? []) {
    if (!layer.route || layer.route.path !== path) continue
    const routeLayers: any[] = layer.route.stack ?? []
    if (!routeLayers.some(rl => rl.method === method)) continue
    const ownershipLayer = routeLayers.find(rl => Array.isArray((rl.handle as any)?.ownershipOverridePermissions))
    return (ownershipLayer?.handle as any)?.dejaPasarDineroCapturado === true
  }
  return undefined
}

/** Todas las rutas del router (y de los que monta) cuyo candado de propiedad acepta el PIN del gerente para cobrar una mesa ajena. */
function rutasConPinDeMesaAjena(router: any): string[] {
  return (router.stack ?? []).flatMap((layer: any) => {
    if (!layer.route) return rutasConPinDeMesaAjena(layer.handle ?? {})
    return (layer.route.stack ?? [])
      .filter((rl: any) => (rl.handle as any)?.aceptaPinDeMesaAjena === true)
      .map((rl: any) => `${rl.method} ${layer.route.path}`)
  })
}

const PAY = '/venues/:venueId/orders/:orderId/pay'

describe('Sólo la ruta de COBRO se exime del candado de propiedad de mesa', () => {
  it('POST …/orders/:orderId/pay acepta tables:pay-any además de tables:manage-all', () => {
    expect(ownershipOverridesOf(mobileRouter, 'post', PAY)).toEqual(['tables:manage-all', 'tables:pay-any'])
  })

  it.each([
    ['post', '/venues/:venueId/orders/:orderId/discounts'],
    ['post', '/venues/:venueId/orders/:orderId/comp'],
    ['post', '/venues/:venueId/orders/:orderId/split'],
    ['post', '/venues/:venueId/orders/:orderId/merge'],
    ['post', '/venues/:venueId/orders/:orderId/move'],
    ['delete', '/venues/:venueId/orders/:orderId'],
    ['post', '/venues/:venueId/orders/:orderId/items'],
  ])('🔴 %s %s NO se exime: editar la mesa ajena sigue prohibido', (method, path) => {
    expect(ownershipOverridesOf(mobileRouter, method, path)).toEqual(['tables:manage-all'])
    expect(dejaPasarDineroCapturado(mobileRouter, method, path)).toBe(false)
  })

  it('🔴 R2-6: sólo la ruta de COBRO deja pasar el dinero ya capturado (la cola sin red) sobre una mesa ajena', () => {
    expect(dejaPasarDineroCapturado(mobileRouter, 'post', PAY)).toBe(true)
  })
})

describe('Permisos 4e-5 (hz:1c2e2347:D7) · el PIN del gerente para cobrar la mesa de otro mesero', () => {
  it('/pay y /pay-gift-card aceptan el PIN; «regresar saldo y cancelar», agregar, descontar, cortesía, separar, mover y cancelar, no', () => {
    // La lista completa: una ruta nueva que lo acepte se nota aquí.
    expect(rutasConPinDeMesaAjena(mobileRouter).sort()).toEqual([`post ${PAY}`, `post ${PAY}-gift-card`])
    // Estas rutas existen, con su candado, y no lo aceptan.
    for (const [method, path] of [
      ['post', '/venues/:venueId/orders/:orderId/gift-balance-return-and-cancel'],
      ['post', '/venues/:venueId/orders/:orderId/items'],
      ['post', '/venues/:venueId/orders/:orderId/discounts'],
      ['post', '/venues/:venueId/orders/:orderId/comp'],
      ['post', '/venues/:venueId/orders/:orderId/split'],
      ['post', '/venues/:venueId/orders/:orderId/move'],
      ['delete', '/venues/:venueId/orders/:orderId'],
    ]) {
      expect([path, ownershipOverridesOf(mobileRouter, method, path)]).toEqual([path, expect.arrayContaining(['tables:manage-all'])])
    }
  })

  it('la terminal no lo acepta en ninguna ruta', () => {
    expect(rutasConPinDeMesaAjena(tpvRouter)).toEqual([])
  })
})

describe('Quién gana y quién no', () => {
  it('CASHIER puede liquidar un cheque ajeno', () => {
    expect(hasPermission(StaffRole.CASHIER, null, 'tables:pay-any')).toBe(true)
    expect(DEFAULT_PERMISSIONS[StaffRole.CASHIER]).toContain('tables:pay-any')
  })

  it('🔴 CASHIER sigue SIN tables:manage-all — no gana editar, cortesiar ni cancelar mesas ajenas', () => {
    expect(hasPermission(StaffRole.CASHIER, null, 'tables:manage-all')).toBe(false)
  })

  it.each([StaffRole.MANAGER, StaffRole.ADMIN, StaffRole.OWNER])('%s conserva el override por tables:manage-all', role => {
    expect(hasPermission(role, null, 'tables:manage-all')).toBe(true)
    expect(hasPermission(role, null, 'tables:pay-any')).toBe(true)
  })

  it('tables:manage-all implica tables:pay-any (quien puede todo, puede cobrar)', () => {
    expect(Array.from(resolvePermissions(['tables:manage-all']))).toContain('tables:pay-any')
  })

  it('🔴 pero no al revés: cobrar cualquier mesa no regala administrarlas', () => {
    const desdeCobro = Array.from(resolvePermissions(['tables:pay-any']))
    expect(desdeCobro).not.toContain('tables:manage-all')
    expect(desdeCobro).not.toContain('tables:update')
  })

  it('WAITER NO lo recibe: la propiedad de mesa existe justamente para separarlos entre sí', () => {
    expect(hasPermission(StaffRole.WAITER, null, 'tables:pay-any')).toBe(false)
  })

  it('KITCHEN, HOST y VIEWER tampoco', () => {
    for (const role of [StaffRole.KITCHEN, StaffRole.HOST, StaffRole.VIEWER]) {
      expect(hasPermission(role, null, 'tables:pay-any')).toBe(false)
    }
  })

  it('es asignable uno por uno desde el editor de roles', () => {
    expect(INDIVIDUAL_PERMISSIONS_BY_RESOURCE['tables']).toContain('tables:pay-any')
  })
})
