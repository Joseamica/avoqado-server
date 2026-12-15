/**
 * 🔴 D31 (hz:a3cf9914:D31, founder «A», 14-dic): qué pide cada ruta, leído del router REAL de Express (sin mocks ni DB).
 *
 * 1. El portal de Stripe (`POST …/billing-portal`, «Poner mi tarjeta», «Actualizar método de pago», «Administrar» del aviso de
 *    prueba) pide «Gestionar Suscripciones» Y «Gestionar Métodos de Pago» (hz:abdd85a0:D1): el portal pone la tarjeta con que se
 *    cobra el plan y el completo además deja cancelarlo. Antes sólo pedía el primero.
 * 2. Guardar la sucursal (`PUT /venues/:venueId`) pide el permiso de lo que cambia (hz:b82ca1b7:D3): la casilla nueva
 *    «Editar datos de la sucursal» para los datos y `venues:manage` para lo demás (ver `permisoDelGuardadoDeLaSucursal`).
 *    Borrar, suspender, cerrar y reactivar siguen con `venues:manage`.
 */
import { StaffRole } from '@prisma/client'
import dashboardRouter from '@/routes/dashboard.routes'
import { authenticateTokenMiddleware } from '@/middlewares/authenticateToken.middleware'
import { permisoDelGuardadoDeLaSucursal, verLaSucursal } from '@/middlewares/permisoDelGuardadoDeLaSucursal.middleware'
import { hasPermission, INDIVIDUAL_PERMISSIONS_BY_RESOURCE } from '@/lib/permissions'
import { DEPENDENCIAS_DEL_EDITOR } from '@/lib/dependenciasDelEditor'
import { filaConcede, type FilaDeRol } from '@/lib/permisosDelRol'

function capasDeLaRuta(method: string, routePath: string): any[] | undefined {
  for (const layer of (dashboardRouter as any).stack ?? []) {
    if (!layer.route || layer.route.path !== routePath) continue
    const capas: any[] = layer.route.stack ?? []
    if (capas.some(c => c.method === method)) return capas
  }
  return undefined
}
const permisosDe = (capas: any[]) =>
  capas.flatMap(c => {
    const h = c.handle as any
    return typeof h?.requiredPermission === 'string'
      ? [h.requiredPermission]
      : Array.isArray(h?.requiredPermissions)
        ? h.requiredPermissions
        : []
  })

const exacta = (lista: string[]): FilaDeRol => ({ permissions: [], deniedPermissions: [], exactPermissions: lista, exactSince: new Date() })

describe('Portal de Stripe de la tarjeta del plan (hz:abdd85a0:D1)', () => {
  it('🔴 pide «Gestionar Suscripciones» y «Gestionar Métodos de Pago»', () => {
    const capas = capasDeLaRuta('post', '/venues/:venueId/billing-portal')
    expect(capas).toBeDefined()
    expect(capas!.some(c => c.handle === authenticateTokenMiddleware)).toBe(true)
    expect(permisosDe(capas!).sort()).toEqual(['billing:payment-methods:manage', 'billing:subscriptions:manage'])
    // En UN solo guardia (una lectura del puesto, sin PIN de gerente), no dos `checkPermission` encadenados (Codex r2 #1).
    expect(capas!.filter(c => Array.isArray((c.handle as any)?.requiredPermissions))).toHaveLength(1)
  })

  it('un puesto con sólo uno de los dos no pasa; con los dos, sí', () => {
    const pasa = (lista: string[]) =>
      ['billing:subscriptions:manage', 'billing:payment-methods:manage'].every(p => filaConcede(StaffRole.ADMIN, exacta(lista), p))
    expect(pasa(['billing:subscriptions:manage'])).toBe(false)
    expect(pasa(['billing:payment-methods:manage'])).toBe(false)
    expect(pasa(['billing:subscriptions:manage', 'billing:payment-methods:manage'])).toBe(true)
  })

  it.each([StaffRole.OWNER, StaffRole.ADMIN])('%s de fábrica sigue abriendo el portal', role => {
    expect(hasPermission(role, null, 'billing:subscriptions:manage')).toBe(true)
    expect(hasPermission(role, null, 'billing:payment-methods:manage')).toBe(true)
  })
})

describe('Guardar la sucursal (hz:b82ca1b7:D3)', () => {
  it('🔴 PUT /venues/:venueId decide con el permiso de lo que cambia, ya no con venues:manage a secas', () => {
    const capas = capasDeLaRuta('put', '/venues/:venueId')
    expect(capas).toBeDefined()
    expect(capas!.some(c => c.handle === authenticateTokenMiddleware)).toBe(true)
    expect(capas!.some(c => c.handle === permisoDelGuardadoDeLaSucursal)).toBe(true)
    expect(permisosDe(capas!)).toEqual([])
  })

  it.each([
    ['delete', '/venues/:venueId'],
    ['post', '/venues/:venueId/suspend'],
    ['post', '/venues/:venueId/close'],
    ['post', '/venues/:venueId/reactivate'],
  ])('%s %s sigue pidiendo venues:manage', (method, ruta) => {
    expect(permisosDe(capasDeLaRuta(method, ruta)!)).toEqual(['venues:manage'])
  })

  it('«Editar datos de la sucursal» tiene casilla y NO arrastra «Ver configuración del venue» (Codex r3 #1)', () => {
    expect(INDIVIDUAL_PERMISSIONS_BY_RESOURCE.venues).toContain('venues:edit-info')
    // venues:read también abre GET /venues (todas las sucursales de la organización): la casilla no la prende.
    expect(DEPENDENCIAS_DEL_EDITOR['venues:edit-info']).toBeUndefined()
  })

  it('🔴 GET /venues/:venueId acepta la casilla (para abrir «Este local») sin dar venues:read; GET /venues sigue con venues:read', () => {
    expect(capasDeLaRuta('get', '/venues/:venueId')!.some(c => c.handle === verLaSucursal)).toBe(true)
    expect(permisosDe(capasDeLaRuta('get', '/venues')!)).toEqual(['venues:read'])
  })

  it('de fábrica: la traen DUEÑO y ADMIN (por venues:*); GERENTE y los demás, no (hoy tampoco guardan la sucursal)', () => {
    expect(hasPermission(StaffRole.OWNER, null, 'venues:edit-info')).toBe(true)
    expect(hasPermission(StaffRole.ADMIN, null, 'venues:edit-info')).toBe(true)
    for (const role of [StaffRole.MANAGER, StaffRole.CASHIER, StaffRole.WAITER, StaffRole.KITCHEN, StaffRole.HOST, StaffRole.VIEWER]) {
      expect(hasPermission(role, null, 'venues:edit-info')).toBe(false)
    }
  })

  it('una lista exacta con venues:* la cubre; con venues:manage suelto, no (eso lo hace la migración)', () => {
    expect(filaConcede(StaffRole.ADMIN, exacta(['venues:*']), 'venues:edit-info')).toBe(true)
    expect(filaConcede(StaffRole.MANAGER, exacta(['venues:manage', 'venues:read']), 'venues:edit-info')).toBe(false)
    expect(filaConcede(StaffRole.MANAGER, exacta(['venues:edit-info', 'venues:read']), 'venues:manage')).toBe(false)
  })
})
