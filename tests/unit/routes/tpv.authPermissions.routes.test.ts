/**
 * GET /tpv/auth/permissions — Codex r8 (P2-5, 22-sep).
 *
 * La terminal guarda esta lista y la usa SIN RED: el respaldo de «no se presentó tarjeta» decide con ella quién puede
 * cerrar un cobro en el aparato. La ruta la calculaba con el ROL DEL TOKEN, y el token no se entera de los cambios: un
 * OWNER bajado a CASHIER seguía descargando —con éxito, y fresca— la lista de OWNER, mientras la declaración en el servidor
 * (`no-instrument-resolution.service.ts`, `miembroDelVenue`) ya lo rechazaba con su rol vigente. Sin red, la terminal usaba
 * la lista y lo dejaba pasar. Tampoco miraba si la persona seguía activa en el negocio.
 *
 * Monta el router REAL de `tpv.routes.ts`; sólo la autenticación (contexto inyectado por cabecera), prisma y el logger van
 * simulados. 🔴 Con un mock los campos llegan gratis: por eso una prueba fija también la FORMA de la consulta — si el
 * `select` deja de pedir `role` o `active`, en producción llegan `undefined` y esto vuelve a fallar en verde.
 */

import express from 'express'
import type { Server } from 'http'
import request from 'supertest'
import { StaffRole } from '@prisma/client'

jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  authenticateTokenMiddleware: (req: any, _res: any, next: any) => {
    const ctx = req.headers['x-test-auth-context']
    if (ctx) req.authContext = JSON.parse(ctx as string)
    next()
  },
}))

jest.mock('@/middlewares/validation', () => ({
  validateRequest: () => (_req: any, _res: any, next: any) => next(),
}))

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    // La persona existe y está ACTIVA (H2: sin eso el resolutor niega). Función normal: sobrevive a los reset de mocks.
    staff: { findUnique: async () => ({ active: true }) },
    staffVenue: { findFirst: jest.fn(), findUnique: jest.fn() },
    venueRolePermission: { findUnique: jest.fn() },
    venue: { findUnique: jest.fn() },
    staffOrganization: { findUnique: jest.fn(), findFirst: jest.fn() },
  },
}))

jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))

import prisma from '@/utils/prismaClient'
import tpvRouter from '@/routes/tpv.routes'
import { expandWildcards } from '@/lib/permissions'
import { resolveStaffVenuePermissions } from '@/lib/resolveEffectivePermissions'

const staffVenueFindUnique = (prisma as any).staffVenue.findUnique as jest.Mock
const staffVenueFindFirst = (prisma as any).staffVenue.findFirst as jest.Mock
const venueFindUnique = (prisma as any).venue.findUnique as jest.Mock
const staffOrganizationFindUnique = (prisma as any).staffOrganization.findUnique as jest.Mock
const staffOrganizationFindFirst = (prisma as any).staffOrganization.findFirst as jest.Mock
const venueRolePermissionFindUnique = (prisma as any).venueRolePermission.findUnique as jest.Mock

const VENUE = 'venue-A'
const STAFF = 'staff-1'
const PERMISO = 'payments:resolve-no-instrument'
const REVISADA = 'payments:reconcile-uncharged'

let server: Server

beforeAll(done => {
  const app = express()
  app.use(express.json())
  app.use('/tpv', tpvRouter)
  server = app.listen(0, done)
})

afterAll(done => {
  server.close(done)
})

beforeEach(() => {
  jest.clearAllMocks()
  venueRolePermissionFindUnique.mockResolvedValue(null) // sin personalización del negocio: el rol tal cual
  staffVenueFindFirst.mockResolvedValue(null)
  venueFindUnique.mockResolvedValue({ organizationId: 'org-1' })
  staffOrganizationFindUnique.mockResolvedValue(null)
  staffOrganizationFindFirst.mockResolvedValue(null)
})

/** El token dice OWNER: es lo que la terminal trae desde que el dueño inició sesión. */
const conTokenDe = (role: StaffRole = StaffRole.OWNER) =>
  request(server)
    .get('/tpv/auth/permissions')
    .set('x-test-auth-context', JSON.stringify({ userId: STAFF, venueId: VENUE, role }))

const miembro = (role: StaffRole, extra: Record<string, unknown> = {}) => ({
  role,
  active: true,
  permissionSetId: null,
  permissionSet: null,
  staff: { active: true },
  ...extra,
})

describe('GET /tpv/auth/permissions · la lista sale del rol VIGENTE, no del token (Codex r8 P2-5)', () => {
  it('un OWNER bajado a CASHIER descarga la lista de CASHIER aunque su token siga diciendo OWNER', async () => {
    staffVenueFindUnique.mockResolvedValue(miembro(StaffRole.CASHIER))

    const r = await conTokenDe(StaffRole.OWNER)

    expect(r.status).toBe(200)
    expect(r.body.data.role).toBe(StaffRole.CASHIER)
    expect(r.body.data.permissions).not.toContain(PERMISO)
    expect(r.body.data.permissions.sort()).toEqual(expandWildcards(resolveStaffVenuePermissions({ role: StaffRole.CASHIER }, null)).sort())
  })

  it('la DUEÑA de la organización con fila de CAJERA aquí recibe lo del OWNER, como la ruta; la declaración, de su fila (Codex 4d código r4 #3)', async () => {
    staffVenueFindUnique.mockResolvedValue(miembro(StaffRole.CASHIER))
    staffOrganizationFindFirst.mockResolvedValue({ id: 'so-1' })

    const r = await conTokenDe(StaffRole.CASHIER)

    expect(r.status).toBe(200)
    expect(r.body.data.permissions).toEqual(expect.arrayContaining(['orders:comp', 'tpv-orders:comp']))
    expect(r.body.data.permissions).not.toContain(PERMISO)
  })

  it('la DUEÑA de la organización con su fila de CAJERA INACTIVA recibe lo del OWNER, sin declarar (Codex 4d código r5 #3)', async () => {
    staffVenueFindUnique.mockResolvedValue(miembro(StaffRole.CASHIER, { active: false }))
    staffOrganizationFindUnique.mockResolvedValue({ role: 'OWNER', isActive: true })

    const r = await conTokenDe(StaffRole.CASHIER)

    expect(r.status).toBe(200)
    expect(r.body.data.permissions).toEqual(expect.arrayContaining(['orders:comp', 'tpv-orders:comp']))
    expect(r.body.data.permissions).not.toContain(PERMISO)
    expect(r.body.data.permissions).not.toContain(REVISADA)
  })

  it('la DUEÑA con fila de CAJERA sin «Revisar cobros no realizados»: la terminal tampoco lo trae, como el servidor (Codex 4d código r5 #4)', async () => {
    staffVenueFindUnique.mockResolvedValue(miembro(StaffRole.CASHIER))
    staffOrganizationFindFirst.mockResolvedValue({ id: 'so-1' })
    venueRolePermissionFindUnique.mockImplementation(async ({ where }: any) =>
      where?.venueId_role?.role === StaffRole.CASHIER
        ? { permissions: [], deniedPermissions: [], exactPermissions: ['orders:read'], exactSince: new Date('2026-12-02') }
        : null,
    )

    const r = await conTokenDe(StaffRole.CASHIER)

    expect(r.status).toBe(200)
    expect(r.body.data.permissions).toContain('orders:comp')
    expect(r.body.data.permissions).not.toContain(REVISADA)
  })

  it('control · un OWNER vigente sí lo trae', async () => {
    staffVenueFindUnique.mockResolvedValue(miembro(StaffRole.OWNER))

    const r = await conTokenDe(StaffRole.OWNER)

    expect(r.status).toBe(200)
    expect(r.body.data.permissions).toContain(PERMISO)
  })

  it('dado de baja en el negocio: lista VACÍA (autoritativa), no la del token', async () => {
    staffVenueFindUnique.mockResolvedValue(miembro(StaffRole.OWNER, { active: false }))

    const r = await conTokenDe(StaffRole.OWNER)

    expect(r.status).toBe(200)
    expect(r.body.data.permissions).toEqual([])
  })

  it('persona dada de baja en Avoqado: lista VACÍA', async () => {
    staffVenueFindUnique.mockResolvedValue(miembro(StaffRole.OWNER, { staff: { active: false } }))

    const r = await conTokenDe(StaffRole.OWNER)

    expect(r.status).toBe(200)
    expect(r.body.data.permissions).toEqual([])
  })

  it('sin membresía en el negocio: 403, nunca la lista del rol del token', async () => {
    staffVenueFindUnique.mockResolvedValue(null)

    const r = await conTokenDe(StaffRole.OWNER)

    expect(r.status).toBe(403)
    expect(r.body.data).toBeUndefined()
  })

  it('FORMA de la consulta: pide el rol, si sigue activo y si la persona sigue activa', async () => {
    staffVenueFindUnique.mockResolvedValue(miembro(StaffRole.MANAGER))

    await conTokenDe(StaffRole.OWNER)

    const args = staffVenueFindUnique.mock.calls[0][0]
    expect(args.where).toEqual({ staffId_venueId: { staffId: STAFF, venueId: VENUE } })
    expect(args.select).toMatchObject({
      role: true,
      active: true,
      permissionSetId: true,
      permissionSet: true,
      staff: { select: { active: true } },
    })
  })
})

/**
 * Codex r9 (P2-6, 23-sep): el servidor autoriza SIN membresía en el negocio a tres identidades (`checkPermission.middleware.ts`):
 * un SUPERADMIN acreditado en cualquier `StaffVenue`, el OWNER activo de la organización y el acceso maestro de la terminal.
 * El 403 de la ronda 8 les quitaba Ajustes y el modo kiosco local. Se les devuelve la lista de su rol, SIN la declaración
 * «no se presentó tarjeta»: ésa el servidor la exige de un MIEMBRO (`miembroDelVenue`), y sin red la terminal decide con esta lista.
 */
describe('GET /tpv/auth/permissions · identidades autorizadas sin membresía (Codex r9 P2-6)', () => {
  const ajustes = 'tpv-terminal:settings'

  it('un SUPERADMIN acreditado en OTRO negocio recibe su lista, sin la declaración', async () => {
    staffVenueFindUnique.mockResolvedValue(null)
    staffVenueFindFirst.mockResolvedValue({ id: 'sv-super' })

    const r = await conTokenDe(StaffRole.SUPERADMIN)

    expect(r.status).toBe(200)
    expect(r.body.data.role).toBe(StaffRole.SUPERADMIN)
    expect(r.body.data.permissions).toContain(ajustes)
    expect(r.body.data.permissions).not.toContain(PERMISO)
    // Superadmin DE VERDAD: fila activa de persona activa (Codex H6, 24-sep).
    expect(staffVenueFindFirst.mock.calls[0][0].where).toEqual({
      staffId: STAFF,
      role: StaffRole.SUPERADMIN,
      active: true,
      staff: { active: true },
    })
  })

  it('el OWNER activo de la organización recibe la lista de OWNER, sin la declaración', async () => {
    staffVenueFindUnique.mockResolvedValue(null)
    staffOrganizationFindUnique.mockResolvedValue({ role: 'OWNER', isActive: true })

    const r = await conTokenDe(StaffRole.OWNER)

    expect(r.status).toBe(200)
    expect(r.body.data.role).toBe(StaffRole.OWNER)
    expect(r.body.data.permissions).toContain(ajustes)
    expect(r.body.data.permissions).not.toContain(PERMISO)
    expect(r.body.data.permissions).not.toContain(REVISADA) // también la exige de un miembro (`miembroDelVenue`)
  })

  it('el acceso maestro de la terminal conserva Ajustes y kiosco, sin la declaración', async () => {
    staffVenueFindUnique.mockResolvedValue(null)

    const r = await request(server)
      .get('/tpv/auth/permissions')
      .set('x-test-auth-context', JSON.stringify({ userId: 'MASTER_ADMIN', venueId: VENUE, role: StaffRole.SUPERADMIN }))

    expect(r.status).toBe(200)
    expect(r.body.data.permissions).toContain(ajustes)
    expect(r.body.data.permissions).not.toContain(PERMISO)
  })

  it('control · un miembro de la organización que NO es OWNER sigue en 403', async () => {
    staffVenueFindUnique.mockResolvedValue(null)
    staffOrganizationFindUnique.mockResolvedValue({ role: 'MEMBER', isActive: true })

    expect((await conTokenDe(StaffRole.OWNER)).status).toBe(403)
  })

  it('control · un OWNER de la organización INACTIVO sigue en 403', async () => {
    staffVenueFindUnique.mockResolvedValue(null)
    staffOrganizationFindUnique.mockResolvedValue({ role: 'OWNER', isActive: false })

    expect((await conTokenDe(StaffRole.OWNER)).status).toBe(403)
  })
})

// «Permisos como Square» (hz:e255fb63:D3, Codex f1-r3 #4): con una LISTA EXACTA, la terminal recibe esa lista y nunca las
// columnas viejas de la fila (que aquí conceden otra cosa a propósito).
describe('GET /tpv/auth/permissions · puesto guardado como lista exacta', () => {
  it('recibe la lista exacta, no lo que dirían las columnas viejas', async () => {
    staffVenueFindUnique.mockResolvedValue(miembro(StaffRole.CASHIER))
    venueRolePermissionFindUnique.mockResolvedValue({
      permissions: ['menu:read'],
      deniedPermissions: [PERMISO],
      exactPermissions: [PERMISO, 'orders:read'],
      exactSince: new Date('2026-12-02'),
    })

    const r = await conTokenDe(StaffRole.CASHIER)

    expect(r.status).toBe(200)
    expect(r.body.data.permissions.sort()).toEqual([PERMISO, 'orders:read'].sort())
  })

  it('lista exacta vacía: viaja como sin-permisos:ninguno (una lista vacía la terminal la lee como «no llegó»)', async () => {
    staffVenueFindUnique.mockResolvedValue(miembro(StaffRole.CASHIER))
    venueRolePermissionFindUnique.mockResolvedValue({
      permissions: [PERMISO],
      deniedPermissions: [],
      exactPermissions: [],
      exactSince: new Date('2026-12-02'),
    })

    const r = await conTokenDe(StaffRole.CASHIER)

    expect(r.status).toBe(200)
    expect(r.body.data.permissions).toEqual(['sin-permisos:ninguno'])
  })

  // Codex f1-r4 #4: el DUEÑO de la organización sin asignación personal también recibe la lista exacta del puesto OWNER (no la
  // de fábrica ni las columnas viejas), sin la declaración «no se presentó tarjeta».
  it('el OWNER de la organización sin asignación recibe la lista exacta de OWNER', async () => {
    staffVenueFindUnique.mockResolvedValue(null)
    staffOrganizationFindUnique.mockResolvedValue({ role: 'OWNER', isActive: true })
    venueRolePermissionFindUnique.mockResolvedValue({
      permissions: ['*:*'],
      deniedPermissions: [],
      exactPermissions: ['orders:read', PERMISO],
      exactSince: new Date('2026-12-02'),
    })

    const r = await conTokenDe(StaffRole.OWNER)

    expect(r.status).toBe(200)
    expect(r.body.data.role).toBe(StaffRole.OWNER)
    expect(r.body.data.permissions).toEqual(['orders:read'])
  })
})
