/**
 * hz:1d10e3f9:D5 — «Todos los permisos» (`*:*`) se saltaba la marca blanca: el filtro sólo conocía permisos sueltos y el
 * comodín pasaba entero. Ahora `*:*` (y cualquier comodín de todos los recursos, `*:acción`) vale «la lista conocida menos lo
 * que la marca blanca le quita al puesto», igual que las piezas sueltas. `recurso:*` (la forma de fábrica de OWNER, ADMIN y
 * MANAGER) se queda como hoy a propósito: cambiarlo movería el acceso de todos esos puestos en las sucursales con marca blanca.
 * Todos los lectores (panel, MCP, asistente) pasan por `getUserAccess` → `hasPermission`: se prueba por ahí con la base simulada.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { getUserAccess, hasPermission } from '@/services/access/access.service'
import { filtrarPorMarcaBlanca, type MarcaBlancaDelPuesto } from '@/services/access/marcaBlanca'
import { permissionListGrants } from '@/lib/permissions'
import { StaffRole } from '@prisma/client'

/** Promociones restringida a OWNER; pedidos y menú para todos; TPVs NO encendida en la configuración. */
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
      'ADMIN con *:* (%s): pierde Promociones (sólo OWNER) y TPVs (no encendida); conserva pedidos, menú y lo de sistema',
      async (_n, fila) => {
        negocio({ role: StaffRole.ADMIN, config: CONFIG, fila })
        const access = await getUserAccess('staff1', 'v1')
        for (const p of PROMOCIONES) expect(hasPermission(access, p)).toBe(false)
        expect(hasPermission(access, 'tpv:read')).toBe(false)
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

    it('*:acción (comodín de todos los recursos) también: *:read no da discounts:read, sí orders:read', () => {
      const marca = marcaDe(StaffRole.ADMIN)
      const lista = filtrarPorMarcaBlanca(['*:read'], StaffRole.ADMIN, marca)
      expect(conceden(lista, 'discounts:read')).toBe(false)
      expect(conceden(lista, 'orders:read')).toBe(true)
      expect(conceden(lista, 'orders:write')).toBe(false)
    })

    it('OWNER con *:* en la misma sucursal conserva Promociones (la configuración se la da a él)', async () => {
      negocio({ role: StaffRole.OWNER, config: CONFIG, fila: { exactPermissions: ['*:*'], exactSince: FECHA } })
      const access = await getUserAccess('staff1', 'v1')
      for (const p of PROMOCIONES) expect(hasPermission(access, p)).toBe(true)
      expect(hasPermission(access, 'tpv:read')).toBe(false)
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
