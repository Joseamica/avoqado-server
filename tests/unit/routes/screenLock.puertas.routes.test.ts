/**
 * Bloqueo de pantalla con PIN — las dos puertas HTTP que lo escriben (la tercera, el MCP, en
 * tests/unit/mcp-customer/screenLock.tools.test.ts):
 *   - DASHBOARD: PUT /dashboard/tpv/:tpvId/settings (conserva `tpv-settings:update`);
 *   - POS: PATCH /mobile/venues/:venueId/terminals/:terminalId/settings (lista blanca estricta, aparato exacto).
 *
 * `checkPermission` y `setScreenLock` son los REALES; sólo se simula la capa de datos y el rol que devuelve el resolutor
 * dentro de la transacción. La regla nueva (sólo dueño, administrador o superadmin) aplica SÓLO si la petición trae campos del
 * candado: una gerente sigue guardando lo demás, también desde una app vieja.
 */
import express, { type NextFunction, type Request, type Response } from 'express'
import request from 'supertest'

import { prismaMock } from '@tests/__helpers__/setup'
import { getUserAccess } from '@/services/access/access.service'

jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  authenticateTokenMiddleware: (req: Request, res: Response, next: NextFunction) => {
    const raw = req.headers['x-test-auth-context']
    const value = Array.isArray(raw) ? raw[0] : raw
    if (!value) {
      res.status(401).json({ message: 'No autorizado' })
      return
    }
    ;(req as any).authContext = JSON.parse(value)
    next()
  },
}))

jest.mock('@/middlewares/validateVenueAccess.middleware', () => ({
  validateVenueAccess: (_req: Request, _res: Response, next: NextFunction) => next(),
  requireVenueMembership: (_req: Request, _res: Response, next: NextFunction) => next(),
}))

jest.mock('@/services/access/access.service', () => ({
  ...jest.requireActual('@/services/access/access.service'),
  getUserAccess: jest.fn(),
}))

import dashboardRoutes from '@/routes/dashboard.routes'
import mobileRoutes from '@/routes/mobile.routes'

const VENUE_A = 'venue-a'
const VENUE_B = 'venue-b'
const TABLET = 'device-tablet-1'

type Fila = { id: string; venueId: string; type: string; deviceUid: string | null; screenLockEnabled: boolean; screenLockMinutes: number }
let TERMINALS: Fila[]

const MEMBERSHIPS: Record<string, string> = {
  'owner-a': 'OWNER',
  'admin-a': 'ADMIN',
  'manager-a': 'MANAGER',
  'cashier-a': 'CASHIER',
}

function makeApp() {
  const app = express()
  app.use(express.json())
  app.use('/api/v1/dashboard', dashboardRoutes)
  app.use('/api/v1/mobile', mobileRoutes)
  app.use((error: any, _req: Request, res: Response, _next: NextFunction) => {
    res.status(error.statusCode ?? 500).json({ message: error.message, code: error.code })
  })
  return app
}

const as = (userId: string) => ({
  'x-test-auth-context': JSON.stringify({ userId, venueId: VENUE_A, orgId: 'org-a', role: MEMBERSHIPS[userId] }),
  'x-venue-id': VENUE_A,
})

const tablero = (userId: string, tpvId: string, body: unknown) =>
  request(makeApp())
    .put(`/api/v1/dashboard/tpv/${tpvId}/settings`)
    .set(as(userId))
    .send(body as any)

const pos = (userId: string, terminalId: string, body: unknown, deviceUid = TABLET) =>
  request(makeApp())
    .patch(`/api/v1/mobile/venues/${VENUE_A}/terminals/${terminalId}/settings`)
    .set(as(userId))
    .set('x-device-id', deviceUid)
    .send(body as any)

// La bitácora del candado se escribe DENTRO de su transacción (Codex bloqueo r2 #9), no con `logAction`.
const bitacoraDelCandado = () =>
  prismaMock.activityLog.create.mock.calls.map((c: any[]) => c[0]?.data).filter((p: any) => p?.action === 'TERMINAL_SCREEN_LOCK_UPDATED')
const escriturasDelCandado = () =>
  prismaMock.terminal.update.mock.calls.filter((c: any[]) => c[0]?.data && 'screenLockEnabled' in c[0].data)

beforeEach(() => {
  TERMINALS = [
    { id: 'pos-a', venueId: VENUE_A, type: 'POS_ANDROID', deviceUid: TABLET, screenLockEnabled: false, screenLockMinutes: 2 },
    { id: 'win-a', venueId: VENUE_A, type: 'POS_DESKTOP', deviceUid: 'device-win-1', screenLockEnabled: false, screenLockMinutes: 2 },
    { id: 'ios-a', venueId: VENUE_A, type: 'POS_IOS', deviceUid: 'device-ios-1', screenLockEnabled: false, screenLockMinutes: 2 },
    { id: 'pax-a', venueId: VENUE_A, type: 'TPV_ANDROID', deviceUid: null, screenLockEnabled: false, screenLockMinutes: 2 },
  ]
  const conAjustes = (t: Fila) => ({
    ...t,
    config: { settings: { showTipScreen: true } },
    configOverrides: null,
    venue: { organizationId: null },
  })
  const coincide = (t: Fila, where: any) =>
    t.id === where?.id &&
    (where?.venueId === undefined || t.venueId === where.venueId) &&
    (where?.deviceUid === undefined || t.deviceUid === where.deviceUid)
  prismaMock.terminal.findUnique.mockImplementation((({ where }: any) => {
    const t = TERMINALS.find(x => coincide(x, where))
    return Promise.resolve(t ? conAjustes(t) : null)
  }) as any)
  prismaMock.terminal.findFirst.mockImplementation((({ where }: any) => {
    const t = TERMINALS.find(x => coincide(x, where))
    return Promise.resolve(t ? conAjustes(t) : null)
  }) as any)
  prismaMock.terminal.update.mockImplementation((async ({ where }: any) => {
    const t = TERMINALS.find(x => coincide(x, where))
    if (!t) {
      const { Prisma } = jest.requireActual('@prisma/client')
      throw new Prisma.PrismaClientKnownRequestError('no', { code: 'P2025', clientVersion: 'x' })
    }
    return {}
  }) as any)
  prismaMock.$transaction.mockImplementation((cb: any) => cb(prismaMock))
  // El candado de la fila (`SELECT id, "venueId" … FOR UPDATE`): la terminal con su negocio REAL.
  prismaMock.$queryRaw.mockImplementation((async (_sql: TemplateStringsArray, id: string) =>
    TERMINALS.filter(t => t.id === id).map(t => ({ id: t.id, venueId: t.venueId }))) as any)
  prismaMock.organizationAttendanceConfig.findUnique.mockResolvedValue(null)

  // Capa de datos de la autorización real (`checkPermission`).
  prismaMock.staffVenue.findFirst.mockResolvedValue(null)
  prismaMock.staffVenue.findUnique.mockImplementation((({ where }: any) => {
    const role = where?.staffId_venueId?.venueId === VENUE_A ? MEMBERSHIPS[where?.staffId_venueId?.staffId] : undefined
    return Promise.resolve(role ? { role, active: true, permissionSetId: null, permissionSet: null } : null)
  }) as any)
  prismaMock.venue.findUnique.mockImplementation((({ where }: any) => Promise.resolve({ id: where?.id, organizationId: 'org-a' })) as any)
  prismaMock.staffOrganization.findUnique.mockResolvedValue(null)
  prismaMock.staffOrganization.findFirst.mockResolvedValue(null)
  prismaMock.venueRolePermission.findUnique.mockResolvedValue(null)
  prismaMock.staff.findUnique.mockResolvedValue({ active: true } as any)

  // El rol que el resolutor de hoy devuelve DENTRO de la transacción, para la sucursal pedida.
  ;(getUserAccess as jest.Mock).mockImplementation(async (userId: string, venueId: string) => {
    const role = venueId === VENUE_A ? MEMBERSHIPS[userId] : undefined
    if (!role) throw new Error('sin acceso')
    // Los permisos efectivos: con los de fábrica, MANAGER también tiene `tpv-settings:update` (lo que lo frena es el rol).
    return { role, corePermissions: ['tpv:read', 'tpv-settings:read', 'tpv-settings:update'] }
  })
})

/**
 * La pestaña «Seguridad» de la ficha del POS lee el candado de `GET /dashboard/tpv/:tpvId/settings`: sin los campos, no enseña el
 * interruptor. Van SÓLO para POS_ANDROID y POS_DESKTOP, y salen de la MISMA búsqueda del aparato que ya hace la ruta.
 */
describe('DASHBOARD — GET /dashboard/tpv/:tpvId/settings', () => {
  const leer = (userId: string, tpvId: string) => request(makeApp()).get(`/api/v1/dashboard/tpv/${tpvId}/settings`).set(as(userId))

  it.each(['pos-a', 'win-a'])('🔑 un POS de ANDROID o WINDOWS (%s): trae screenLockEnabled y screenLockMinutes', async tpvId => {
    TERMINALS.find(t => t.id === tpvId)!.screenLockEnabled = true
    TERMINALS.find(t => t.id === tpvId)!.screenLockMinutes = 5
    const r = await leer('manager-a', tpvId)

    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ showTipScreen: true, screenLockEnabled: true, screenLockMinutes: 5 })
  })

  it.each(['pax-a', 'ios-a'])('una TPV o un iPad (%s): NO los trae', async tpvId => {
    const r = await leer('manager-a', tpvId)

    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ showTipScreen: true })
    expect(r.body).not.toHaveProperty('screenLockEnabled')
    expect(r.body).not.toHaveProperty('screenLockMinutes')
  })

  it('🔴 sin otra consulta: las columnas salen de la búsqueda del aparato que amarra la ruta a su sucursal', async () => {
    await leer('manager-a', 'pos-a')

    const delAparato = prismaMock.terminal.findUnique.mock.calls.filter((c: any[]) => c[0]?.select?.screenLockEnabled)
    expect(delAparato).toHaveLength(1)
    expect(delAparato[0][0].select).toEqual({ id: true, venueId: true, type: true, screenLockEnabled: true, screenLockMinutes: true })
  })
})

describe('DASHBOARD — PUT /dashboard/tpv/:tpvId/settings', () => {
  it('🔑 ADMIN prende el candado: 200 con el valor y bitácora con antes, después y origen', async () => {
    const r = await tablero('admin-a', 'pos-a', { screenLockEnabled: true, screenLockMinutes: 5 })

    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ screenLockEnabled: true, screenLockMinutes: 5 })
    expect(bitacoraDelCandado()).toEqual([
      expect.objectContaining({
        staffId: 'admin-a',
        venueId: VENUE_A,
        entityId: 'pos-a',
        data: expect.objectContaining({
          antes: { screenLockEnabled: false, screenLockMinutes: 2 },
          despues: { screenLockEnabled: true, screenLockMinutes: 5 },
          source: 'DASHBOARD',
        }),
      }),
    ])
  })

  it('el candado NO se cuela en el JSON de ajustes de la terminal (`config.settings`)', async () => {
    await tablero('owner-a', 'pos-a', { screenLockEnabled: true })

    const escriturasDelJson = prismaMock.terminal.update.mock.calls.filter((c: any[]) => c[0]?.data?.config)
    expect(escriturasDelJson).toHaveLength(0)
  })

  it('🔴 MANAGER con campos del candado: 403 con el mensaje y nada se escribe', async () => {
    const r = await tablero('manager-a', 'pos-a', { screenLockEnabled: true })

    expect(r.status).toBe(403)
    expect(r.body.message).toBe('Sólo un administrador o propietario puede cambiar el bloqueo de pantalla')
    expect(escriturasDelCandado()).toHaveLength(0)
    expect(bitacoraDelCandado()).toHaveLength(0)
  })

  it('🔴 la GERENTE sigue guardando «Mostrar propina» sin campos del candado', async () => {
    const r = await tablero('manager-a', 'pos-a', { showTipScreen: false })

    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ showTipScreen: false })
    expect(r.body).not.toHaveProperty('screenLockEnabled')
  })

  it('un cajero ni llega: `tpv-settings:update` se conserva', async () => {
    const r = await tablero('cashier-a', 'pos-a', { screenLockEnabled: true })

    expect(r.status).toBe(403)
    expect(escriturasDelCandado()).toHaveLength(0)
  })

  it('🔴 el aparato se mudó de sucursal entre la lectura de la ruta y la escritura: 409', async () => {
    prismaMock.$queryRaw.mockImplementation((async () => [{ id: 'pos-a', venueId: VENUE_B }]) as any)
    const r = await tablero('admin-a', 'pos-a', { screenLockEnabled: true })

    expect(r.status).toBe(409)
    expect(escriturasDelCandado()).toHaveLength(0)
  })

  it('minutos fuera de 1, 2, 5 o 10: 400 por el esquema', async () => {
    const r = await tablero('admin-a', 'pos-a', { screenLockMinutes: 3 })

    expect(r.status).toBe(400)
    expect(escriturasDelCandado()).toHaveLength(0)
  })

  it('una terminal de cobro (TPV) no tiene candado: 422', async () => {
    const r = await tablero('admin-a', 'pax-a', { screenLockEnabled: true })

    expect(r.status).toBe(422)
  })
})

describe('POS — PATCH /mobile/venues/:venueId/terminals/:terminalId/settings', () => {
  it('🔑 ADMIN desde SU tablet: 200 y bitácora con origen POS y el aparato', async () => {
    const r = await pos('admin-a', 'pos-a', { screenLockEnabled: true })

    expect(r.status).toBe(200)
    expect(r.body.data).toMatchObject({ terminalId: 'pos-a', screenLockEnabled: true, screenLockMinutes: 2 })
    expect(r.body.data.settings).toBeTruthy() // la forma de siempre: `settings` sigue llegando
    expect(bitacoraDelCandado()).toEqual([
      expect.objectContaining({ entityId: 'pos-a', data: expect.objectContaining({ source: 'POS', deviceUid: TABLET }) }),
    ])
  })

  it('🔑 WINDOWS con ficha POS_DESKTOP también lo cambia desde su caja', async () => {
    const r = await pos('owner-a', 'win-a', { screenLockMinutes: 10 }, 'device-win-1')

    expect(r.status).toBe(200)
    expect(r.body.data).toMatchObject({ screenLockMinutes: 10 })
  })

  it('🔴 MANAGER con campos del candado: 403 con el mensaje y nada se escribe', async () => {
    const r = await pos('manager-a', 'pos-a', { screenLockEnabled: true })

    expect(r.status).toBe(403)
    expect(r.body.message).toBe('Sólo un administrador o propietario puede cambiar el bloqueo de pantalla')
    expect(escriturasDelCandado()).toHaveLength(0)
  })

  it('🔴 la GERENTE sigue guardando «Mostrar propina» desde el POS (app vieja, sin campos del candado)', async () => {
    const r = await pos('manager-a', 'pos-a', { showTipScreen: false })

    expect(r.status).toBe(200)
    expect(r.body.data.settings).toMatchObject({ showTipScreen: false })
    expect(r.body.data).not.toHaveProperty('screenLockEnabled')
  })

  it('🔴 MANAGER que mezcla propina y candado: 403 y NO se guarda la propina tampoco', async () => {
    const r = await pos('manager-a', 'pos-a', { showTipScreen: false, screenLockEnabled: true })

    expect(r.status).toBe(403)
    expect(prismaMock.terminal.update).not.toHaveBeenCalled()
  })

  it('una tablet no cambia el candado de OTRA (aparato exacto): 404', async () => {
    const r = await pos('admin-a', 'win-a', { screenLockEnabled: true }, TABLET)

    expect(r.status).toBe(404)
  })

  it('un iPad (POS_IOS) no lo tiene: 422 por su lista de ajustes', async () => {
    const r = await pos('admin-a', 'ios-a', { screenLockEnabled: true }, 'device-ios-1')

    expect(r.status).toBe(422)
    expect(r.body.code).toBe('SETTING_NOT_SUPPORTED_BY_DEVICE')
  })

  it.each([[{ screenLockMinutes: 3 }], [{ screenLockEnabled: 'si' }], [{ screenLockOtro: true }]])(
    'el esquema estricto rechaza %j',
    async body => {
      const r = await pos('admin-a', 'pos-a', body)

      expect(r.status).toBe(400)
    },
  )
})
