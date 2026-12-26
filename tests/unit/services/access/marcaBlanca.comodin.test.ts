/**
 * hz:1d10e3f9:D5 — «Todos los permisos» (`*:*`) se saltaba la marca blanca: el filtro sólo conocía permisos sueltos y el
 * comodín pasaba entero. Ahora `*:*` vale «lo conocido menos lo que la sucursal le APAGA a ese puesto» (función en la
 * configuración sin el puesto en `allowedRoles`); lo que la configuración ni menciona lo conserva, como los puestos de fábrica.
 * `recurso:*` (la forma de fábrica de OWNER, ADMIN y MANAGER) y `*:acción` se quedan como hoy a propósito.
 * Todos los lectores (panel, MCP, asistente) pasan por `getUserAccess` → `hasPermission`: se prueba por ahí con la base simulada.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { getUserAccess, hasPermission } from '@/services/access/access.service'
import {
  accesoPorFuncion,
  apagadosAlPuesto,
  filtrarPorMarcaBlanca,
  operaConTodosLosPermisos,
  type MarcaBlancaDelPuesto,
} from '@/services/access/marcaBlanca'
import { permissionListGrants } from '@/lib/permissions'
import { FORBIDDEN_LLM_PARAMS } from '@/services/dashboard/chatbot-actions/types'
import { StaffRole } from '@prisma/client'

/** Promociones restringida a OWNER; pedidos y menú para OWNER/ADMIN/MANAGER; TPVs ni se mencionan. */
const CONFIG = {
  enabledFeatures: [
    { code: 'AVOQADO_PROMOTIONS', source: 'core', access: { allowedRoles: ['OWNER'], dataScope: 'venue' } },
    { code: 'AVOQADO_ORDERS', source: 'core', access: { allowedRoles: ['OWNER', 'ADMIN', 'MANAGER'], dataScope: 'venue' } },
    { code: 'AVOQADO_MENU', source: 'core' },
  ],
}

function negocio(opciones: { role: StaffRole; config: unknown | null; fila?: { exactPermissions: string[] }; conjunto?: string[] }) {
  prismaMock.staffVenue.findFirst.mockResolvedValue(null) // no es superadmin
  prismaMock.staffVenue.findUnique.mockResolvedValue({
    role: opciones.role,
    active: true,
    permissionSetId: opciones.conjunto ? 'ps1' : null,
    permissionSet: opciones.conjunto ? ({ id: 'ps1', permissions: opciones.conjunto } as any) : null,
    venue: { organizationId: 'org1' },
  } as any)
  prismaMock.venue.findUnique.mockResolvedValue({ organizationId: 'org1' } as any)
  prismaMock.venueModule.findFirst.mockResolvedValue(opciones.config ? ({ enabled: true, config: opciones.config } as any) : null)
  prismaMock.organizationModule.findFirst.mockResolvedValue(null)
  prismaMock.venueRolePermission.findMany.mockResolvedValue(opciones.fila ? ([{ role: opciones.role, ...opciones.fila }] as any) : [])
  prismaMock.staffOrganization.findMany.mockResolvedValue([])
  prismaMock.staff.findUnique.mockResolvedValue({ active: true } as any)
}

const PROMOCIONES = ['discounts:read', 'discounts:write', 'coupons:read', 'coupons:write']

describe('marca blanca + «Todos los permisos» (*:*)', () => {
  describe('lo nuevo: el comodín ya no se salta lo que la marca blanca le quita al puesto', () => {
    it('ADMIN con *:*: pierde Promociones (sólo OWNER); conserva pedidos, menú, TPVs (no mencionada) y lo de sistema', async () => {
      negocio({ role: StaffRole.ADMIN, config: CONFIG, fila: { exactPermissions: ['*:*'] } })
      const access = await getUserAccess('staff1', 'v1')
      for (const p of PROMOCIONES) expect(hasPermission(access, p)).toBe(false)
      expect(hasPermission(access, 'tpv:read')).toBe(true)
      expect(hasPermission(access, 'inventory:read')).toBe(true)
      expect(hasPermission(access, 'orders:read')).toBe(true)
      expect(hasPermission(access, 'online-orders:manage')).toBe(true)
      expect(hasPermission(access, 'menu:write')).toBe(true)
      // Sin entrada en el mapa: de sistema, se conserva como con las piezas sueltas.
      expect(hasPermission(access, 'scale:use')).toBe(true)
      expect(hasPermission(access, 'discounts:apply')).toBe(true)
    })

    it('un permiso que nazca mañana en un recurso que la marca blanca no toca sigue llegando (comodín del recurso)', async () => {
      negocio({ role: StaffRole.ADMIN, config: CONFIG, fila: { exactPermissions: ['*:*'] } })
      const access = await getUserAccess('staff1', 'v1')
      expect(hasPermission(access, 'scale:accion-nueva')).toBe(true)
      expect(access.corePermissions).not.toContain('*:*')
    })

    it('Conjunto de Permisos con *:* también se filtra', async () => {
      negocio({ role: StaffRole.MANAGER, config: CONFIG, conjunto: ['*:*'] })
      const access = await getUserAccess('staff1', 'v1')
      for (const p of PROMOCIONES) expect(hasPermission(access, p)).toBe(false)
      expect(hasPermission(access, 'orders:read')).toBe(true)
    })

    it('configuración de telecom (sólo sus pantallas; Comisiones sólo para OWNER): ADMIN con *:* conserva inventario, SIMs, pedidos y cobros', () => {
      const telecom = {
        enabledFeatures: [
          { code: 'COMMAND_CENTER', source: 'module_specific' },
          { code: 'SERIALIZED_STOCK', source: 'module_specific' },
          { code: 'STORES_ANALYSIS', source: 'module_specific', access: { allowedRoles: ['OWNER'], dataScope: 'org' } },
          { code: 'AVOQADO_COMMISSIONS', source: 'avoqado_core', access: { allowedRoles: ['OWNER'], dataScope: 'venue' } },
        ],
      }
      const marca = { whiteLabelEnabled: true, featureAccess: accesoPorFuncion({ config: telecom }, StaffRole.ADMIN).featureAccess }
      const lista = filtrarPorMarcaBlanca(['*:*'], StaffRole.ADMIN, marca)
      for (const p of ['inventory:read', 'serialized-inventory:sell', 'orders:read', 'payments:read', 'tpv:read', 'shifts:close']) {
        expect(conceden(lista, p)).toBe(true)
      }
      expect(conceden(lista, 'commissions:read')).toBe(false)
      expect(conceden(lista, 'attendance:org-manage')).toBe(false)
    })

    it('OWNER con *:* en la misma sucursal conserva Promociones (la configuración se la da a él)', async () => {
      negocio({ role: StaffRole.OWNER, config: CONFIG, fila: { exactPermissions: ['*:*'] } })
      const access = await getUserAccess('staff1', 'v1')
      for (const p of PROMOCIONES) expect(hasPermission(access, p)).toBe(true)
      expect(hasPermission(access, 'tpv:read')).toBe(true)
      expect(access.corePermissions).toEqual(['*:*'])
    })
  })

  describe('lo que NO cambia (regresión)', () => {
    it('sin marca blanca, *:* pasa entero', async () => {
      negocio({ role: StaffRole.ADMIN, config: null, fila: { exactPermissions: ['*:*'] } })
      const access = await getUserAccess('staff1', 'v1')
      expect(access.corePermissions).toEqual(['*:*'])
    })

    it('con marca blanca que no le quita nada al puesto, *:* pasa entero', () => {
      const todas = { whiteLabelEnabled: true, featureAccess: new Proxy({}, { get: () => ({ allowed: true }) }) }
      expect(filtrarPorMarcaBlanca(['*:*'], StaffRole.ADMIN, todas as MarcaBlancaDelPuesto)).toEqual(['*:*'])
    })

    it('SUPERADMIN no se filtra', () => {
      expect(filtrarPorMarcaBlanca(['*:*'], StaffRole.SUPERADMIN, marcaDe(StaffRole.SUPERADMIN))).toEqual(['*:*'])
    })

    it('las piezas sueltas se filtran igual que hoy', () => {
      const lista = ['discounts:read', 'orders:read', 'tpv:read', 'scale:use', 'sin-permisos:ninguno']
      expect(filtrarPorMarcaBlanca(lista, StaffRole.ADMIN, marcaDe(StaffRole.ADMIN))).toEqual([
        'orders:read',
        'scale:use',
        'sin-permisos:ninguno',
      ])
    })

    it('*:acción se queda como hoy: pasa entero', () => {
      expect(filtrarPorMarcaBlanca(['*:read', 'discounts:read'], StaffRole.ADMIN, marcaDe(StaffRole.ADMIN))).toEqual(['*:read'])
    })

    it('recurso:* (la forma de fábrica de OWNER/ADMIN/MANAGER) se queda como hoy: pasa entero', () => {
      const lista = ['discounts:*', 'tpv:*', 'orders:read']
      expect(filtrarPorMarcaBlanca(lista, StaffRole.ADMIN, marcaDe(StaffRole.ADMIN))).toEqual(lista)
    })

    it('ADMIN de fábrica (sin fila) en la misma sucursal: lo mismo que hoy', async () => {
      negocio({ role: StaffRole.ADMIN, config: CONFIG })
      const access = await getUserAccess('staff1', 'v1')
      // `discounts:*` y `tpv:*` vienen de fábrica como comodín de recurso: siguen pasando (decisión aparte, ver promesa).
      expect(hasPermission(access, 'discounts:read')).toBe(true)
      expect(hasPermission(access, 'tpv:read')).toBe(true)
      expect(access.corePermissions).not.toContain('*:*')
    })
  })
})

/** Pedidos y Cobros sólo para OWNER. */
const VENTAS_SOLO_DUENO = {
  enabledFeatures: [
    { code: 'AVOQADO_ORDERS', source: 'core', access: { allowedRoles: ['OWNER'], dataScope: 'venue' } },
    { code: 'AVOQADO_PAYMENTS', source: 'core', access: { allowedRoles: ['OWNER'], dataScope: 'venue' } },
  ],
}
const marcaDeVentas = (role: StaffRole): MarcaBlancaDelPuesto => ({
  whiteLabelEnabled: true,
  featureAccess: accesoPorFuncion({ config: VENTAS_SOLO_DUENO }, role).featureAccess,
})

describe('operar desde un aparato', () => {
  it('sin marca blanca, SUPERADMIN u OWNER al que no le apagan nada: sin `apagadosPorMarcaBlanca`', async () => {
    negocio({ role: StaffRole.ADMIN, config: null, fila: { exactPermissions: ['*:*'] } })
    expect((await getUserAccess('staff1', 'v1')).apagadosPorMarcaBlanca).toBeUndefined()
    negocio({ role: StaffRole.OWNER, config: VENTAS_SOLO_DUENO, fila: { exactPermissions: ['*:*'] } })
    expect((await getUserAccess('staff1', 'v1')).apagadosPorMarcaBlanca).toBeUndefined()
    expect(apagadosAlPuesto(StaffRole.SUPERADMIN, marcaDeVentas(StaffRole.SUPERADMIN))).toEqual([])
  })

  it('al OPERAR desde un aparato (cola sin red, caja de la TPV, cripto) *:* sigue entero; piezas sueltas, como hoy', async () => {
    negocio({ role: StaffRole.ADMIN, config: VENTAS_SOLO_DUENO, fila: { exactPermissions: ['*:*'] } })
    expect(operaConTodosLosPermisos(await getUserAccess('staff1', 'v1'))).toBe(true)
    negocio({ role: StaffRole.ADMIN, config: VENTAS_SOLO_DUENO, fila: { exactPermissions: ['orders:*', 'payments:*'] } })
    expect(operaConTodosLosPermisos(await getUserAccess('staff1', 'v1'))).toBe(false)
    negocio({ role: StaffRole.ADMIN, config: null, fila: { exactPermissions: ['*:*'] } })
    expect(operaConTodosLosPermisos(await getUserAccess('staff1', 'v1'))).toBe(false) // ['*:*'] entero: hasPermission ya concede
  })

  it('las piezas nuevas del contexto de acciones no las puede poner el modelo', () => {
    expect(FORBIDDEN_LLM_PARAMS).toContain('apagadosPorMarcaBlanca')
  })
})

function marcaDe(role: StaffRole): MarcaBlancaDelPuesto {
  const featureAccess: MarcaBlancaDelPuesto['featureAccess'] = {}
  for (const f of CONFIG.enabledFeatures) {
    featureAccess[f.code] = {
      allowed: role === StaffRole.SUPERADMIN || (f.access?.allowedRoles ?? ['OWNER', 'ADMIN', 'MANAGER']).includes(role),
    }
  }
  return { whiteLabelEnabled: true, featureAccess }
}

function conceden(lista: string[], permiso: string): boolean {
  return permissionListGrants(lista, permiso)
}
