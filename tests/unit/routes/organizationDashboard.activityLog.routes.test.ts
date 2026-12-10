import express, { type NextFunction, type Request, type Response } from 'express'
import request from 'supertest'

import { prismaMock } from '@tests/__helpers__/setup'

/**
 * 🔴 «Registro de actividad» de la ORGANIZACIÓN — quién lo puede leer (hz:7dcf398f:D1).
 *
 * `GET .../activity-log` y `.../activity-log/actions` sólo pedían `checkOrgAccess` (ser MIEMBRO activo de la
 * organización): una cajera de UNA sucursal, con su token, leía por la API quién hizo qué en TODAS las
 * sucursales, con los datos de cada renglón. La pantalla del DASHBOARD sólo la abren el dueño y el superadmin
 * (`OwnerProtectedRoute`), y la bitácora de una sucursal es del dueño (`activity:read`, sólo OWNER).
 *
 * Ahora las dos piden al DUEÑO de la organización con la regla con la que ya hereda OWNER en todas sus
 * sucursales (`esDuenoDeLaOrganizacion`: fila OWNER de la org, o la cuenta vieja que es miembro y OWNER de
 * una sucursal suya), o al superadmin de verdad.
 *
 * La autorización es la REAL; sólo se simulan la autenticación, la capa de datos y el servicio que lee.
 */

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

// El servicio está simulado en `tests/__helpers__/setup.ts` sólo con `logAction`: aquí se le suman las dos lecturas.
jest.mock('@/services/dashboard/activity-log.service', () => ({
  logAction: jest.fn(),
  queryActivityLogs: jest.fn(),
  getDistinctActions: jest.fn(),
}))

import organizationDashboardRoutes from '@/routes/dashboard/organizationDashboard.routes'
import * as activityLogService from '@/services/dashboard/activity-log.service'

const ORG = 'org-a'
const VENUE_A = 'venue-a'

/** Filas `StaffVenue`. */
const SUCURSAL: Array<{ staffId: string; venueId: string; organizationId: string; role: string }> = [
  { staffId: 'cajero', venueId: VENUE_A, organizationId: ORG, role: 'CASHIER' },
  { staffId: 'promotor', venueId: VENUE_A, organizationId: ORG, role: 'WAITER' },
  { staffId: 'gerente', venueId: VENUE_A, organizationId: ORG, role: 'MANAGER' },
  { staffId: 'admin-sucursal', venueId: VENUE_A, organizationId: ORG, role: 'ADMIN' },
  { staffId: 'duena-vieja', venueId: VENUE_A, organizationId: ORG, role: 'OWNER' }, // cuenta vieja: OWNER de sucursal, MEMBER de la org
  { staffId: 'super-1', venueId: 'venue-plataforma', organizationId: 'org-plataforma', role: 'SUPERADMIN' },
  { staffId: 'super-dueno', venueId: 'venue-plataforma', organizationId: 'org-plataforma', role: 'SUPERADMIN' }, // superadmin Y dueño de ORG
  { staffId: 'dueno-org', venueId: VENUE_A, organizationId: ORG, role: 'OWNER' },
  { staffId: 'cajero-super', venueId: VENUE_A, organizationId: ORG, role: 'CASHIER' }, // cajera aquí…
  { staffId: 'cajero-super', venueId: 'venue-plataforma', organizationId: 'org-plataforma', role: 'SUPERADMIN' }, // …superadmin allá
  { staffId: 'admin-ascendido', venueId: VENUE_A, organizationId: ORG, role: 'ADMIN' }, // ADMIN de sucursal…
  { staffId: 'admin-ascendido', venueId: 'venue-plataforma', organizationId: 'org-plataforma', role: 'SUPERADMIN' }, // …recién hecho superadmin
]
/** Filas `StaffOrganization`. */
const ORGANIZACION: Array<{ staffId: string; organizationId: string; role: string; isActive: boolean }> = [
  { staffId: 'cajero', organizationId: ORG, role: 'MEMBER', isActive: true },
  { staffId: 'promotor', organizationId: ORG, role: 'MEMBER', isActive: true },
  { staffId: 'gerente', organizationId: ORG, role: 'MEMBER', isActive: true },
  { staffId: 'admin-sucursal', organizationId: ORG, role: 'MEMBER', isActive: true },
  { staffId: 'miembro-org', organizationId: ORG, role: 'MEMBER', isActive: true }, // sólo fila de la org, sin sucursal
  { staffId: 'admin-org', organizationId: ORG, role: 'ADMIN', isActive: true },
  { staffId: 'duena-vieja', organizationId: ORG, role: 'MEMBER', isActive: true },
  { staffId: 'dueno-org', organizationId: ORG, role: 'OWNER', isActive: true },
  { staffId: 'super-dueno', organizationId: ORG, role: 'OWNER', isActive: true },
  { staffId: 'admin-ascendido', organizationId: ORG, role: 'MEMBER', isActive: true },
  { staffId: 'cajero-super', organizationId: ORG, role: 'MEMBER', isActive: true },
]

function coincideRol(filtro: unknown, rol: string): boolean {
  if (filtro === undefined) return true
  if (typeof filtro === 'string') return filtro === rol
  return ((filtro as { in?: string[] }).in ?? []).includes(rol)
}

function makeApp() {
  const app = express()
  app.use(express.json())
  app.use('/dashboard/organizations', organizationDashboardRoutes)
  app.use((error: any, _req: Request, res: Response, _next: NextFunction) => {
    res.status(error.statusCode ?? 500).json({ message: error.message, code: error.code })
  })
  return app
}

function como(userId: string, tokenRole: string) {
  const venueId = SUCURSAL.find(f => f.staffId === userId)?.venueId ?? VENUE_A
  return { 'x-test-auth-context': JSON.stringify({ userId, orgId: ORG, venueId, role: tokenRole }) }
}

const BASE = `/dashboard/organizations/${ORG}`

/** Repite la petición de la puerta con una sesión armada a mano (para «Ver como»). */
function pedirComo(pedir: (u: string, r: string) => request.Test, sesion: Record<string, unknown>) {
  return pedir('x', 'x').set('x-test-auth-context', JSON.stringify(sesion))
}

const queryActivityLogs = activityLogService.queryActivityLogs as jest.Mock
const getDistinctActions = activityLogService.getDistinctActions as jest.Mock

const PUERTAS: Array<[string, (u: string, r: string) => request.Test, () => jest.Mock]> = [
  [
    'GET .../activity-log',
    (u, r) => request(makeApp()).get(`${BASE}/activity-log?venueId=${VENUE_A}&page=2`).set(como(u, r)),
    () => queryActivityLogs,
  ],
  [
    'GET .../activity-log/actions',
    (u, r) => request(makeApp()).get(`${BASE}/activity-log/actions`).set(como(u, r)),
    () => getDistinctActions,
  ],
]

beforeEach(() => {
  jest.clearAllMocks()
  queryActivityLogs.mockResolvedValue({ logs: [], total: 0, page: 1, pageSize: 25, totalPages: 0 })
  getDistinctActions.mockResolvedValue(['PAYMENT_COMPLETED'])

  prismaMock.staff.findUnique.mockResolvedValue({ active: true } as any)

  prismaMock.staffVenue.findFirst.mockImplementation((({ where }: any) => {
    const fila = SUCURSAL.find(
      f =>
        f.staffId === where?.staffId &&
        coincideRol(where?.role, f.role) &&
        (!where?.venue?.organizationId || where.venue.organizationId === f.organizationId),
    )
    return Promise.resolve(fila ? { id: `sv-${fila.staffId}` } : null)
  }) as any)
  prismaMock.staffOrganization.findFirst.mockImplementation((({ where }: any) => {
    const fila = ORGANIZACION.find(
      f =>
        f.staffId === where?.staffId &&
        f.organizationId === where?.organizationId &&
        (where?.isActive !== true || f.isActive) &&
        coincideRol(where?.role, f.role),
    )
    return Promise.resolve(fila ? { id: `so-${fila.staffId}` } : null)
  }) as any)
  // `esDuenoDeLaOrganizacion` lee la membresía por su llave compuesta.
  prismaMock.staffOrganization.findUnique.mockImplementation((({ where }: any) => {
    const llave = where?.staffId_organizationId
    const fila = ORGANIZACION.find(f => f.staffId === llave?.staffId && f.organizationId === llave?.organizationId)
    return Promise.resolve(fila ? { isActive: fila.isActive, role: fila.role } : null)
  }) as any)
})

describe.each(PUERTAS)('%s', (_label, pedir, servicio) => {
  it.each([
    ['una cajera', 'cajero', 'CASHIER'],
    ['un promotor', 'promotor', 'WAITER'],
    ['el gerente de una sucursal', 'gerente', 'MANAGER'],
    ['el administrador de una sucursal', 'admin-sucursal', 'ADMIN'],
    ['un miembro de la org sin sucursal', 'miembro-org', 'VIEWER'],
    ['el administrador de la org (no dueño)', 'admin-org', 'ADMIN'],
  ])('🔴 %s → 403 en español y no se lee nada', async (_l, userId, rol) => {
    const res = await pedir(userId, rol)

    expect(res.status).toBe(403)
    expect(res.body).toMatchObject({ success: false, error: 'owner_required' })
    expect(res.body.message).toMatch(/dueño de la organización/)
    expect(servicio()).not.toHaveBeenCalled()
  })

  it.each([
    ['el dueño de la organización', 'dueno-org', 'OWNER'],
    ['la dueña de cuenta vieja (OWNER de su sucursal)', 'duena-vieja', 'OWNER'],
    ['el superadmin de verdad', 'super-1', 'SUPERADMIN'],
  ])('%s sí puede leerla', async (_l, userId, rol) => {
    const res = await pedir(userId, rol)

    expect(res.status).toBe(200)
    expect(res.body.success).toBe(true)
    expect(servicio()).toHaveBeenCalledTimes(1)
  })

  it('un token que dice SUPERADMIN de quien ya no lo es → 403', async () => {
    const res = await pedir('cajero', 'SUPERADMIN')

    expect(res.status).toBe(403)
    expect(servicio()).not.toHaveBeenCalled()
  })

  it.each([
    ['la TPV (sesión abierta por PIN)', { terminalSerialNumber: 'AVQD-123' }],
    ['el POS (sesión de aparato)', { origen: 'POS' }],
    ['la ayuda por WhatsApp', { venueId: 'support-personal' }],
  ])('🔴 el dueño desde %s → 403: esa sesión es de UNA sucursal', async (_l, extra) => {
    const res = await pedirComo(pedir, { userId: 'dueno-org', orgId: ORG, venueId: VENUE_A, role: 'OWNER', ...extra })

    expect(res.status).toBe(403)
    expect(servicio()).not.toHaveBeenCalled()
  })

  it('🔴 la TPV de una cajera que es superadmin en OTRO lado → 403: su sesión de aparato es de UNA sucursal', async () => {
    const res = await pedirComo(pedir, {
      userId: 'cajero-super',
      orgId: ORG,
      venueId: VENUE_A,
      role: 'CASHIER',
      terminalSerialNumber: 'AVQD-123',
    })

    expect(res.status).toBe(403)
    expect(servicio()).not.toHaveBeenCalled()
  })

  it('el dueño con su sesión del panel en OTRA sucursal de la org (cambió de sucursal) sí la ve', async () => {
    const res = await pedirComo(pedir, { userId: 'dueno-org', orgId: ORG, venueId: 'venue-b', role: 'OWNER' })

    expect(res.status).toBe(200)
    expect(servicio()).toHaveBeenCalledTimes(1)
  })

  it('un superadmin recién ascendido cuyo token aún dice ADMIN sí la ve (manda la base)', async () => {
    const res = await pedir('admin-ascendido', 'ADMIN')

    expect(res.status).toBe(200)
    expect(servicio()).toHaveBeenCalledTimes(1)
  })

  it('el superadmin en «Ver como» a la dueña (persona) sí la ve', async () => {
    const res = await pedirComo(pedir, {
      userId: 'dueno-org',
      realUserId: 'super-1',
      orgId: ORG,
      venueId: VENUE_A,
      role: 'OWNER',
      isImpersonating: true,
      impersonation: { mode: 'user', impersonatedUserId: 'dueno-org' },
    })

    expect(res.status).toBe(200)
    expect(servicio()).toHaveBeenCalledTimes(1)
  })

  it('🔴 «Ver como» a la dueña (persona) de alguien que ya no es superadmin → 403', async () => {
    const res = await pedirComo(pedir, {
      userId: 'dueno-org',
      realUserId: 'cajero',
      orgId: ORG,
      venueId: VENUE_A,
      role: 'OWNER',
      isImpersonating: true,
      impersonation: { mode: 'user', impersonatedUserId: 'dueno-org' },
    })

    expect(res.status).toBe(403)
    expect(servicio()).not.toHaveBeenCalled()
  })

  it('🔴 el superadmin en «Ver como» a una cajera (persona) → 403, como la cajera', async () => {
    const res = await pedirComo(pedir, {
      userId: 'cajero',
      realUserId: 'super-1',
      orgId: ORG,
      venueId: VENUE_A,
      role: 'CASHIER',
      isImpersonating: true,
      impersonation: { mode: 'user', impersonatedUserId: 'cajero' },
    })

    expect(res.status).toBe(403)
    expect(servicio()).not.toHaveBeenCalled()
  })

  it('🔴 un superadmin que TAMBIÉN es dueño, en «Ver como» CAJERA (rol) → 403: cuenta el puesto simulado', async () => {
    const res = await pedirComo(pedir, {
      userId: 'super-dueno',
      realUserId: 'super-dueno',
      orgId: ORG,
      venueId: VENUE_A,
      role: 'CASHIER',
      isImpersonating: true,
      impersonation: { mode: 'role' },
    })

    expect(res.status).toBe(403)
    expect(servicio()).not.toHaveBeenCalled()
  })

  it('el superadmin en «Ver como» DUEÑO (rol) sí la ve', async () => {
    const res = await pedirComo(pedir, {
      userId: 'super-1',
      realUserId: 'super-1',
      orgId: ORG,
      venueId: VENUE_A,
      role: 'OWNER',
      isImpersonating: true,
      impersonation: { mode: 'role' },
    })

    expect(res.status).toBe(200)
    expect(servicio()).toHaveBeenCalledTimes(1)
  })

  it('🔴 el superadmin en «Ver como» CAJERA (rol) → 403, como la cajera', async () => {
    const res = await pedirComo(pedir, {
      userId: 'super-1',
      realUserId: 'super-1',
      orgId: ORG,
      venueId: VENUE_A,
      role: 'CASHIER',
      isImpersonating: true,
      impersonation: { mode: 'role' },
    })

    expect(res.status).toBe(403)
    expect(servicio()).not.toHaveBeenCalled()
  })

  it('🔴 «Ver como» DUEÑO de alguien que ya no es superadmin → 403', async () => {
    const res = await pedirComo(pedir, {
      userId: 'cajero',
      realUserId: 'cajero',
      orgId: ORG,
      venueId: VENUE_A,
      role: 'OWNER',
      isImpersonating: true,
      impersonation: { mode: 'role' },
    })

    expect(res.status).toBe(403)
    expect(servicio()).not.toHaveBeenCalled()
  })

  it('sin token → 401', async () => {
    const res = await pedir('x', 'x').unset('x-test-auth-context')
    expect(res.status).toBe(401)
    expect(servicio()).not.toHaveBeenCalled()
  })
})

describe('regresión: lo que lee el dueño no cambia', () => {
  it('la bitácora pasa los filtros y la organización de la ruta tal cual', async () => {
    const res = await request(makeApp())
      .get(`${BASE}/activity-log?venueId=${VENUE_A}&action=PAYMENT_COMPLETED&page=2&pageSize=10`)
      .set(como('dueno-org', 'OWNER'))

    expect(res.status).toBe(200)
    expect(queryActivityLogs).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: ORG, venueId: VENUE_A, action: 'PAYMENT_COMPLETED', page: 2, pageSize: 10 }),
    )
  })

  it('las acciones se piden para la organización de la ruta', async () => {
    const res = await request(makeApp()).get(`${BASE}/activity-log/actions`).set(como('dueno-org', 'OWNER'))

    expect(res.status).toBe(200)
    expect(res.body.data).toEqual(['PAYMENT_COMPLETED'])
    expect(getDistinctActions).toHaveBeenCalledWith(ORG)
  })

  it('el dueño de OTRA organización sigue sin entrar (checkOrgAccess)', async () => {
    const res = await request(makeApp()).get(`/dashboard/organizations/org-b/activity-log`).set(como('dueno-org', 'OWNER'))

    expect(res.status).toBe(403)
    expect(queryActivityLogs).not.toHaveBeenCalled()
  })
})

describe('el tamaño de página lo pone el servidor (hz:b18b3ed3:D5)', () => {
  const pedir = (query: string) => request(makeApp()).get(`${BASE}/activity-log?${query}`).set(como('dueno-org', 'OWNER'))

  it.each([
    'pageSize=100000',
    'pageSize=101',
    'pageSize=0',
    'pageSize=abc',
    'page=-5',
    'page=0',
    'page=1.5',
    'page=1e308',
    'page=100001',
    'page[toString]=x',
    'page[a]=1',
    'startDate=ayer',
    'endDate=no-es-fecha',
    'startDate=2026-02-31',
    'startDate=2026-12-01T00:00:00%2B24:00',
    'endDate=2026-12-01T00:00:00-99:99',
    'search=caja%00x',
    'venueId=v%00',
    'staffId=s%00',
    'action=A%00',
    'entity=E%00',
  ])('%s → 400 en español, sin llegar a la base', async query => {
    const res = await pedir(query)
    expect(res.status).toBe(400)
    expect(res.body.message).toMatch(/^Error de validación/)
    expect(queryActivityLogs).not.toHaveBeenCalled()
  })

  it('una búsqueda larga (texto pegado) sigue pasando', async () => {
    const res = await pedir(`search=${'a'.repeat(500)}`)
    expect(res.status).toBe(200)
  })

  it('el máximo, 100, sí pasa', async () => {
    const res = await pedir('pageSize=100')
    expect(res.status).toBe(200)
    expect(queryActivityLogs).toHaveBeenCalledWith(expect.objectContaining({ pageSize: 100 }))
  })

  it('sin page ni pageSize el servicio pone sus defaults', async () => {
    const res = await pedir('')
    expect(res.status).toBe(200)
    expect(queryActivityLogs).toHaveBeenCalledWith(expect.objectContaining({ page: undefined, pageSize: undefined }))
  })

  it('las fechas ISO y el resto de los filtros siguen llegando', async () => {
    const res = await pedir(
      `venueId=${VENUE_A}&staffId=s1&entity=Payment&search=caja&startDate=2026-12-01T00:00:00.000Z&endDate=2026-12-10`,
    )
    expect(res.status).toBe(200)
    expect(queryActivityLogs).toHaveBeenCalledWith(
      expect.objectContaining({
        venueId: VENUE_A,
        staffId: 's1',
        entity: 'Payment',
        search: 'caja',
        startDate: '2026-12-01T00:00:00.000Z',
        endDate: '2026-12-10',
      }),
    )
  })

  it('una cajera sigue recibiendo 403 (la puerta va antes que la validación)', async () => {
    const res = await request(makeApp()).get(`${BASE}/activity-log?pageSize=100000`).set(como('cajero', 'CASHIER'))
    expect(res.status).toBe(403)
  })
})
