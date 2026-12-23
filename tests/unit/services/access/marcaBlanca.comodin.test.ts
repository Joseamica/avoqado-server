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
  concedeElAsistente,
  filtrarPorMarcaBlanca,
  operaConTodosLosPermisos,
  type MarcaBlancaDelPuesto,
} from '@/services/access/marcaBlanca'
import { concedeConDependencias, getEffectiveRolePermissions, permissionListGrants } from '@/lib/permissions'
import { permisosConocidos } from '@/lib/permisosDelRol'
import { diferenciasPorLector } from '@/lib/migracionListaExacta'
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

const FECHA = new Date('2026-12-01T00:00:00Z')

function negocio(opciones: {
  role: StaffRole
  config: unknown | null
  fila?: { permissions?: string[]; deniedPermissions?: string[]; exactPermissions?: string[]; exactSince?: Date | null }
  conjunto?: string[]
}) {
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
  prismaMock.venueRolePermission.findMany.mockResolvedValue(
    opciones.fila
      ? ([
          {
            role: opciones.role,
            permissions: [],
            deniedPermissions: [],
            exactPermissions: [],
            exactSince: null,
            ...opciones.fila,
          },
        ] as any)
      : [],
  )
  prismaMock.staffOrganization.findMany.mockResolvedValue([])
  prismaMock.staff.findUnique.mockResolvedValue({ active: true } as any)
}

const PROMOCIONES = ['discounts:read', 'discounts:write', 'coupons:read', 'coupons:write']

describe('marca blanca + «Todos los permisos» (*:*)', () => {
  describe('lo nuevo: el comodín ya no se salta lo que la marca blanca le quita al puesto', () => {
    it.each([
      ['lista exacta', { exactPermissions: ['*:*'], exactSince: FECHA }],
      ['fila heredada', { permissions: ['*:*'] }],
    ])(
      'ADMIN con *:* (%s): pierde Promociones (sólo OWNER); conserva pedidos, menú, TPVs (no mencionada) y lo de sistema',
      async (_n, fila) => {
        negocio({ role: StaffRole.ADMIN, config: CONFIG, fila })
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
      },
    )

    it('un permiso que nazca mañana en un recurso que la marca blanca no toca sigue llegando (comodín del recurso)', async () => {
      negocio({ role: StaffRole.ADMIN, config: CONFIG, fila: { exactPermissions: ['*:*'], exactSince: FECHA } })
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
      negocio({ role: StaffRole.OWNER, config: CONFIG, fila: { exactPermissions: ['*:*'], exactSince: FECHA } })
      const access = await getUserAccess('staff1', 'v1')
      for (const p of PROMOCIONES) expect(hasPermission(access, p)).toBe(true)
      expect(hasPermission(access, 'tpv:read')).toBe(true)
      expect(access.corePermissions).toEqual(['*:*'])
    })
  })

  describe('lo que NO cambia (regresión)', () => {
    it('sin marca blanca, *:* pasa entero', async () => {
      negocio({ role: StaffRole.ADMIN, config: null, fila: { exactPermissions: ['*:*'], exactSince: FECHA } })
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

    it('*:acción se queda como hoy: pasa entero (abrirlo ganaría dependencias en el asistente)', () => {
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

/** Pedidos y Cobros sólo para OWNER: lo que el asistente recuperaba sumando dependencias (Codex r1 #2 y r2 #1). */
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

describe('el asistente no se salta lo que la sucursal le apaga al puesto', () => {
  /** Lo que hacen `conversation-orchestrator`, `action-engine` y text-to-SQL con el resultado de `getUserAccess`. */
  const asistente = (a: Awaited<ReturnType<typeof getUserAccess>>, p: string) =>
    concedeElAsistente(a.corePermissions, a.listaExacta === true, a.apagadosPorMarcaBlanca ?? [], p)

  it.each([
    ['fila heredada', { fila: { permissions: ['*:*'] } }],
    ['Conjunto de Permisos', { conjunto: ['*:*'] }],
  ])('ADMIN con *:* (%s): el asistente niega ventas y cobros, igual que el panel y el MCP', async (_n, origen) => {
    negocio({ role: StaffRole.ADMIN, config: VENTAS_SOLO_DUENO, ...origen })
    const access = await getUserAccess('staff1', 'v1')
    // Antes de D5 contestaba todo; con el filtro solo, `orders:attach-customer` (sin mapa) le devolvía `orders:read` y `payments:read`
    // por el cálculo viejo con dependencias (el de una fila heredada).
    expect(concedeConDependencias(access.corePermissions, 'orders:read')).toBe(true)
    expect(asistente(access, 'orders:read')).toBe(false)
    expect(asistente(access, 'payments:read')).toBe(false)
    // «Contesta igual que el panel»: para todo permiso conocido, el asistente concede lo mismo que `hasPermission`.
    expect(permisosConocidos().filter(p => asistente(access, p) !== hasPermission(access, p))).toEqual([])
  })

  it('piezas sueltas: el asistente evalúa exactamente como hoy (sin `apagadosPorMarcaBlanca`)', async () => {
    const sueltas = ['orders:attach-customer', 'payments:*', 'scale:use']
    negocio({ role: StaffRole.MANAGER, config: VENTAS_SOLO_DUENO, fila: { permissions: sueltas } })
    const access = await getUserAccess('staff1', 'v1')
    expect(access.apagadosPorMarcaBlanca).toBeUndefined()
    for (const p of permisosConocidos()) expect(asistente(access, p)).toBe(concedeConDependencias(access.corePermissions, p))
  })

  it('sin marca blanca, SUPERADMIN, OWNER al que no le apagan nada: sin `apagadosPorMarcaBlanca`, como hoy', async () => {
    negocio({ role: StaffRole.ADMIN, config: null, fila: { permissions: ['*:*'] } })
    expect((await getUserAccess('staff1', 'v1')).apagadosPorMarcaBlanca).toBeUndefined()
    negocio({ role: StaffRole.OWNER, config: VENTAS_SOLO_DUENO, fila: { permissions: ['*:*'] } })
    expect((await getUserAccess('staff1', 'v1')).apagadosPorMarcaBlanca).toBeUndefined()
    expect(apagadosAlPuesto(StaffRole.SUPERADMIN, marcaDeVentas(StaffRole.SUPERADMIN))).toEqual([])
    for (const role of [StaffRole.OWNER, StaffRole.MANAGER, StaffRole.CASHIER, StaffRole.WAITER]) {
      const lista = getEffectiveRolePermissions(role, null)
      for (const p of permisosConocidos()) expect(concedeElAsistente(lista, false, [], p)).toBe(concedeConDependencias(lista, p))
    }
  })

  it('al OPERAR desde un aparato (cola sin red, caja de la TPV, cripto) *:* sigue entero; piezas sueltas, como hoy', async () => {
    negocio({ role: StaffRole.ADMIN, config: VENTAS_SOLO_DUENO, fila: { permissions: ['*:*'] } })
    expect(operaConTodosLosPermisos(await getUserAccess('staff1', 'v1'))).toBe(true)
    negocio({ role: StaffRole.ADMIN, config: VENTAS_SOLO_DUENO, fila: { permissions: ['orders:*', 'payments:*'] } })
    expect(operaConTodosLosPermisos(await getUserAccess('staff1', 'v1'))).toBe(false)
    negocio({ role: StaffRole.ADMIN, config: null, fila: { permissions: ['*:*'] } })
    expect(operaConTodosLosPermisos(await getUserAccess('staff1', 'v1'))).toBe(false) // ['*:*'] entero: hasPermission ya concede
  })

  it('las piezas nuevas del contexto de acciones no las puede poner el modelo', () => {
    expect(FORBIDDEN_LLM_PARAMS).toContain('apagadosPorMarcaBlanca')
  })

  it('fase 3: convertir una fila heredada *:* no cambia lo que contesta el asistente, con cualquier configuración', () => {
    const fila = { permissions: ['*:*'], deniedPermissions: [], exactPermissions: [], exactSince: null }
    const catalogo = { read: true, requestOverride: true }
    for (const marca of [marcaDeVentas(StaffRole.ADMIN), marcaDe(StaffRole.ADMIN), { whiteLabelEnabled: true, featureAccess: {} }]) {
      expect(diferenciasPorLector(StaffRole.ADMIN, fila, catalogo, marca).find(d => d.lector === 'chatbot')).toBeUndefined()
    }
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
