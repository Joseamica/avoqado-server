import express, { type NextFunction, type Request, type Response } from 'express'
import { listaExacta } from '@tests/__helpers__/listaExacta'
import request from 'supertest'

import { prismaMock } from '@tests/__helpers__/setup'
import { logAction } from '@/services/dashboard/activity-log.service'

/**
 * 🔴 Las escrituras del panel white-label (`/venues/:venueId/stores-analysis/...`) — quién puede.
 *
 * Sólo pedían `whiteLabelAccess` (sesión + ser miembro de una sucursal con white-label), así que
 * un cajero o un promotor:
 *   · aprobaba o rechazaba checadas de TODA la org, las suyas incluidas, y con `depositAmount`
 *     creaba un `CashDeposit` APROBADO (dinero); o las regresaba a pendiente;
 *   · le cambiaba a cualquiera sus sucursales: dejaba sin acceso a un gerente o al dueño, o
 *     reactivaba a alguien dado de baja;
 *   · creaba, cambiaba o borraba metas de venta de cualquier tienda.
 *
 * Ahora:
 *   · checadas (validar y regresar a pendiente): `attendance:manage` en la sucursal de la petición
 *     (lo tienen MANAGER, ADMIN y OWNER; «nunca a roles de piso»). Y nadie valida ni regresa SU
 *     PROPIA checada, el dueño de la org tampoco (precedente del founder, horas extra, 30-ago).
 *     La regla vive en el servicio: la puerta de la org también la cumple.
 *   · sucursales de una persona: `teams:update` + jerarquía (nadie toca a alguien de rol mayor; al
 *     dueño de la org sólo el dueño de la org), nadie se quita su último acceso ni se da sucursales
 *     a sí mismo (salvo el dueño de la org), y no se reactiva a alguien dado de baja.
 *   · metas por tienda: piso de supervisor (ningún permiso las da a MANAGER: `commissions:create`
 *     es de ADMIN para arriba, y los supervisores las ponen hoy).
 *
 * La autorización es la REAL (`checkPermission`, la regla del supervisor, `checkOrgAccess`,
 * `requireOrgManager`) y también el servicio de checadas; sólo se simulan la autenticación, el
 * candado white-label (sólo prueba membresía), la capa de datos y el servicio de metas.
 */

const createSalesGoalMock = jest.fn()
const updateSalesGoalMock = jest.fn()
const deleteSalesGoalMock = jest.fn()

jest.mock('@/services/dashboard/commission/sales-goal.service', () => ({
  ...jest.requireActual('@/services/dashboard/commission/sales-goal.service'),
  createSalesGoal: (...args: unknown[]) => createSalesGoalMock(...args),
  updateSalesGoal: (...args: unknown[]) => updateSalesGoalMock(...args),
  deleteSalesGoal: (...args: unknown[]) => deleteSalesGoalMock(...args),
}))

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

// El candado white-label sólo prueba membresía + módulo; aquí pasa siempre (se prueba aparte).
jest.mock('@/middlewares/verifyAccess.middleware', () => ({
  verifyAccess: () => (req: any, _res: any, next: any) => {
    req.access = { role: req.authContext?.role }
    next()
  },
}))

import storesAnalysisRouter from '@/routes/dashboard/storesAnalysis.routes'
import organizationDashboardRoutes from '@/routes/dashboard/organizationDashboard.routes'
import organizationConfigRoutes from '@/routes/dashboard/organizationConfig.routes'
import { organizationDashboardService } from '@/services/organization-dashboard/organizationDashboard.service'

const ORG = 'org-pt'
const VA = 'venue-a' // la sucursal de la petición
const VB = 'venue-b' // otra tienda de la org
const ORG_DE_LA_SUCURSAL: Record<string, string> = { [VA]: ORG, [VB]: ORG, 'venue-plataforma': 'org-plataforma' }

/** Filas `StaffVenue`. */
const SUCURSAL: Array<{ staffId: string; venueId: string; role: string; active: boolean }> = [
  { staffId: 'cajero', venueId: VA, role: 'CASHIER', active: true },
  { staffId: 'promotor', venueId: VA, role: 'WAITER', active: true }, // los promotores de PlayTelecom son WAITER
  { staffId: 'hostess', venueId: VA, role: 'HOST', active: true },
  { staffId: 'cocina', venueId: VA, role: 'KITCHEN', active: true },
  { staffId: 'viewer', venueId: VA, role: 'VIEWER', active: true },
  { staffId: 'gerente', venueId: VA, role: 'MANAGER', active: true }, // el supervisor de PlayTelecom
  { staffId: 'gerente2', venueId: VA, role: 'MANAGER', active: true },
  { staffId: 'admin-suc', venueId: VA, role: 'ADMIN', active: true },
  { staffId: 'dueno-suc', venueId: VA, role: 'OWNER', active: true }, // dueño de la sucursal, NO de la org
  { staffId: 'admin-org', venueId: VA, role: 'CASHIER', active: true }, // ADMIN de la org, cajero en la tienda
  { staffId: 'baja', venueId: VA, role: 'CASHIER', active: true }, // persona dada de baja (Staff.active=false)
  { staffId: 'ex-gerente', venueId: VA, role: 'CASHIER', active: true },
  { staffId: 'ex-gerente', venueId: VB, role: 'OWNER', active: false }, // fila vieja, apagada, de rol mayor
  { staffId: 'super-1', venueId: 'venue-plataforma', role: 'SUPERADMIN', active: true },
  { staffId: 'dueno-org-cajero', venueId: VA, role: 'CASHIER', active: true }, // dueño de la org con una fila MENOR en la tienda
  // hz:4f44541a:D5 — el rango cuenta EN la sucursal que se toca
  { staffId: 'admin-a-gerente-b', venueId: VA, role: 'ADMIN', active: true },
  { staffId: 'admin-a-gerente-b', venueId: VB, role: 'MANAGER', active: true },
  { staffId: 'dueno-a-gerente-b', venueId: VA, role: 'OWNER', active: true },
  { staffId: 'dueno-a-gerente-b', venueId: VB, role: 'MANAGER', active: true },
  { staffId: 'admin-ab', venueId: VA, role: 'ADMIN', active: true },
  { staffId: 'admin-ab', venueId: VB, role: 'ADMIN', active: true },
  { staffId: 'admin-b', venueId: VB, role: 'ADMIN', active: true },
  { staffId: 'admin-a-exgerente-b', venueId: VA, role: 'ADMIN', active: true },
  { staffId: 'admin-a-exgerente-b', venueId: VB, role: 'MANAGER', active: false }, // se quitó B a sí mismo
  { staffId: 'admin-org-gerente-b', venueId: VA, role: 'ADMIN', active: true }, // además ADMIN de la org
  { staffId: 'admin-org-gerente-b', venueId: VB, role: 'MANAGER', active: true },
  { staffId: 'cajera-b-admin-org', venueId: VB, role: 'CASHIER', active: true }, // además ADMIN de la org
  { staffId: 'super-token-viejo', venueId: VA, role: 'ADMIN', active: true },
  { staffId: 'super-token-viejo', venueId: VB, role: 'MANAGER', active: true },
  { staffId: 'super-token-viejo', venueId: 'venue-plataforma', role: 'SUPERADMIN', active: true }, // ascendido; su token dice ADMIN
  // hz:52db422d:D4 — el puesto que la ficha apagada todavía guarda
  { staffId: 'sin-tiendas', venueId: VA, role: 'MANAGER', active: false }, // le quitaron todas: gerente en A, cajero en B
  { staffId: 'sin-tiendas', venueId: VB, role: 'CASHIER', active: false },
  { staffId: 'cajero-a-exgerente-b', venueId: VA, role: 'CASHIER', active: true },
  { staffId: 'cajero-a-exgerente-b', venueId: VB, role: 'MANAGER', active: false },
  { staffId: 'gerente-a-excajero-b', venueId: VA, role: 'MANAGER', active: true },
  { staffId: 'gerente-a-excajero-b', venueId: VB, role: 'CASHIER', active: false },
  { staffId: 'excajero-a-exadmin-b', venueId: VA, role: 'CASHIER', active: false },
  { staffId: 'excajero-a-exadmin-b', venueId: VB, role: 'ADMIN', active: false },
  { staffId: 'excajero-a', venueId: VA, role: 'CASHIER', active: false }, // sin ninguna activa, y nunca tuvo B
  { staffId: 'super-a-excajero-b', venueId: VA, role: 'SUPERADMIN', active: true },
  { staffId: 'super-a-excajero-b', venueId: VB, role: 'CASHIER', active: false },
]
/** Filas `StaffOrganization` de la org. */
const ORGANIZACION: Array<{ staffId: string; role: string; isActive: boolean }> = [
  ...['cajero', 'promotor', 'hostess', 'cocina', 'viewer', 'gerente', 'gerente2', 'admin-suc', 'dueno-suc', 'baja', 'ex-gerente'].map(
    staffId => ({ staffId, role: 'MEMBER', isActive: true }),
  ),
  ...['admin-a-gerente-b', 'dueno-a-gerente-b', 'admin-ab', 'admin-b', 'admin-a-exgerente-b'].map(staffId => ({
    staffId,
    role: 'MEMBER',
    isActive: true,
  })), // hz:4f44541a:D5
  ...[
    'sin-tiendas',
    'gerente-a-excajero-b',
    'cajero-a-exgerente-b',
    'excajero-a-exadmin-b',
    'excajero-a',
    'super-a-excajero-b',
    'sin-fichas',
  ].map(staffId => ({
    staffId,
    role: 'MEMBER',
    isActive: true,
  })), // hz:52db422d:D4
  { staffId: 'admin-org-gerente-b', role: 'ADMIN', isActive: true },
  { staffId: 'cajera-b-admin-org', role: 'ADMIN', isActive: true },
  { staffId: 'dueno-org', role: 'OWNER', isActive: true }, // Isaac: dueño de la org, sin fila de sucursal
  { staffId: 'admin-org', role: 'ADMIN', isActive: true },
  { staffId: 'ex-miembro', role: 'MEMBER', isActive: false }, // sacado de la org
  { staffId: 'dueno-org-cajero', role: 'OWNER', isActive: true },
  { staffId: 'ex-dueno-org', role: 'OWNER', isActive: false }, // fue dueño de la org; su fila ya está apagada
  { staffId: 'dueno-org-baja', role: 'OWNER', isActive: true }, // fila de dueño viva, pero la persona está dada de baja
]
const DADOS_DE_BAJA = new Set(['baja', 'dueno-org-baja'])

/** «Deshacer» un rechazo mira si otra checada ocupa esas horas: sin ellas la fila no se parece a la de la base. */
const HORAS = { clockInTime: new Date('2026-10-16T15:00:00Z'), clockOutTime: new Date('2026-10-16T23:00:00Z'), breaks: [] }

/** Checadas: id → de quién y de qué sucursal. */
let ESTADO: Record<
  string,
  typeof HORAS & {
    id: string
    staffId: string
    venueId: string
    validationStatus: string
    validatedAt: Date | null
    validatedBy: string | null
  }
> = {}
const CHECADAS: Record<string, { staffId: string; venueId: string }> = {
  'te-cajero': { staffId: 'cajero', venueId: VA },
  'te-gerente': { staffId: 'gerente', venueId: VA },
  'te-dueno-org': { staffId: 'dueno-org', venueId: VB },
}

function coincideRol(filtro: unknown, rol: string): boolean {
  if (filtro === undefined) return true
  if (typeof filtro === 'string') return filtro === rol
  return ((filtro as { in?: string[] }).in ?? []).includes(rol)
}

function makeApp() {
  const app = express()
  app.use(express.json())
  app.use('/dashboard/venues/:venueId/stores-analysis', storesAnalysisRouter)
  app.use('/dashboard/organizations', organizationDashboardRoutes)
  app.use('/dashboard/organizations/:orgId', organizationConfigRoutes)
  app.use((error: any, _req: Request, res: Response, _next: NextFunction) => {
    res.status(error.statusCode ?? 500).json({ message: error.message, code: error.code })
  })
  return app
}

const ROL_DEL_TOKEN: Record<string, string> = {
  cajero: 'CASHIER',
  promotor: 'WAITER',
  hostess: 'HOST',
  cocina: 'KITCHEN',
  viewer: 'VIEWER',
  gerente: 'MANAGER',
  gerente2: 'MANAGER',
  'admin-suc': 'ADMIN',
  'dueno-suc': 'OWNER',
  'dueno-org': 'OWNER',
  'super-1': 'SUPERADMIN',
  'dueno-org-cajero': 'CASHIER',
  'ex-dueno-org': 'OWNER', // el token se emitió cuando todavía lo era
  'dueno-org-baja': 'OWNER',
  'admin-a-gerente-b': 'ADMIN',
  'dueno-a-gerente-b': 'OWNER',
  'admin-ab': 'ADMIN',
  'admin-a-exgerente-b': 'ADMIN',
  'admin-org-gerente-b': 'ADMIN',
  'super-token-viejo': 'ADMIN',
}

/** `VenueRolePermission` por `venueId:rol` (lo que el negocio personalizó); se cambia por prueba. */
let PERSONALIZACION: Record<string, { exactPermissions: string[] }> = {}

function como(userId: string) {
  return { 'x-test-auth-context': JSON.stringify({ userId, orgId: ORG, venueId: VA, role: ROL_DEL_TOKEN[userId] ?? 'CASHIER' }) }
}

const BASE = `/dashboard/venues/${VA}/stores-analysis`

const EL_PISO = [
  ['un cajero', 'cajero'],
  ['un promotor (WAITER)', 'promotor'],
  ['una hostess', 'hostess'],
  ['cocina', 'cocina'],
  ['un viewer', 'viewer'],
] as const

function bitacora(action: string) {
  return (logAction as jest.Mock).mock.calls.map(([p]) => p).filter(p => p?.action === action)
}

beforeEach(() => {
  jest.clearAllMocks()
  createSalesGoalMock.mockResolvedValue({ id: 'g1' })
  updateSalesGoalMock.mockResolvedValue({ id: 'g1' })
  deleteSalesGoalMock.mockResolvedValue(undefined)

  prismaMock.staff.findUnique.mockImplementation((({ where }: any) =>
    Promise.resolve({ id: where?.id, active: !DADOS_DE_BAJA.has(where?.id), firstName: 'Ana', lastName: 'Prueba' })) as any)

  prismaMock.venue.findUnique.mockImplementation((({ where }: any) =>
    Promise.resolve(
      ORG_DE_LA_SUCURSAL[where?.id]
        ? { id: where.id, organizationId: ORG_DE_LA_SUCURSAL[where.id], timezone: 'America/Mexico_City' }
        : null,
    )) as any)
  prismaMock.venue.findMany.mockImplementation((({ where }: any) =>
    Promise.resolve(
      where?.organizationId === ORG
        ? [
            { id: VA, name: 'Tienda A' },
            { id: VB, name: 'Tienda B' },
          ]
        : [],
    )) as any)

  prismaMock.staffVenue.findFirst.mockImplementation((({ where }: any) => {
    const fila = SUCURSAL.find(
      f =>
        f.staffId === where?.staffId &&
        (where?.active !== true || f.active) &&
        (where?.staff?.active !== true || !DADOS_DE_BAJA.has(f.staffId)) &&
        coincideRol(where?.role, f.role) &&
        (!where?.venue?.organizationId || ORG_DE_LA_SUCURSAL[f.venueId] === where.venue.organizationId),
    )
    return Promise.resolve(fila ? { id: `sv-${fila.staffId}-${fila.venueId}`, role: fila.role } : null)
  }) as any)
  prismaMock.staffVenue.findUnique.mockImplementation((({ where }: any) => {
    const { staffId, venueId } = where?.staffId_venueId ?? {}
    const fila = SUCURSAL.find(f => f.staffId === staffId && f.venueId === venueId)
    return Promise.resolve(fila ? { role: fila.role, active: fila.active, permissionSetId: null, permissionSet: null } : null)
  }) as any)
  prismaMock.staffVenue.findMany.mockImplementation((({ where }: any) => {
    const enVenues: string[] | undefined = where?.venueId?.in
    const filas = SUCURSAL.filter(
      f => f.staffId === where?.staffId && (!enVenues || enVenues.includes(f.venueId)) && (where?.active !== true || f.active),
    )
    return Promise.resolve(
      filas.map(f => ({ id: `sv-${f.staffId}-${f.venueId}`, ...f, venue: { name: f.venueId === VA ? 'Tienda A' : 'Tienda B' } })),
    )
  }) as any)
  prismaMock.staffVenue.upsert.mockResolvedValue({ pin: null } as any)
  prismaMock.staffVenue.updateMany.mockResolvedValue({ count: 1 } as any)

  prismaMock.staffOrganization.findFirst.mockImplementation((({ where }: any) => {
    // La org puede venir directa o por el venue (`organization.venues.some.id`, el resolutor de rol, P2-6).
    const orgPedida = where?.organizationId ?? ORG_DE_LA_SUCURSAL[where?.organization?.venues?.some?.id]
    const fila = ORGANIZACION.find(
      f =>
        orgPedida === ORG &&
        f.staffId === where?.staffId &&
        (where?.isActive !== true || f.isActive) &&
        (where?.staff?.active !== true || !DADOS_DE_BAJA.has(f.staffId)) &&
        coincideRol(where?.role, f.role),
    )
    return Promise.resolve(fila ? { id: `so-${fila.staffId}`, role: fila.role, isActive: fila.isActive } : null)
  }) as any)
  prismaMock.staffOrganization.findUnique.mockImplementation((({ where }: any) => {
    const { staffId, organizationId } = where?.staffId_organizationId ?? {}
    const fila = organizationId === ORG ? ORGANIZACION.find(f => f.staffId === staffId) : undefined
    return Promise.resolve(fila ? { role: fila.role, isActive: fila.isActive } : null)
  }) as any)
  PERSONALIZACION = {}
  prismaMock.venueRolePermission.findUnique.mockImplementation((({ where }: any) => {
    const { venueId, role } = where?.venueId_role ?? {}
    return Promise.resolve(PERSONALIZACION[`${venueId}:${role}`] ?? null)
  }) as any)

  // Estado de cada checada en la «base»: la transición atómica (`updateMany` con el estado previo en el
  // `where`) sólo escribe si la fila sigue en ese estado, como Postgres.
  ESTADO = Object.fromEntries(
    Object.entries(CHECADAS).map(([id, c]) => [
      id,
      { ...HORAS, id, ...c, validationStatus: 'PENDING', validatedAt: null as Date | null, validatedBy: null as string | null },
    ]),
  )
  prismaMock.timeEntry.findFirst.mockImplementation((({ where }: any) => {
    const checada = ESTADO[where?.id]
    if (!checada || ORG_DE_LA_SUCURSAL[checada.venueId] !== where?.venue?.organizationId) return Promise.resolve(null)
    return Promise.resolve({ ...checada })
  }) as any)
  prismaMock.timeEntry.findUnique.mockImplementation((({ where }: any) =>
    Promise.resolve(ESTADO[where?.id] ? { ...ESTADO[where.id] } : null)) as any)
  prismaMock.timeEntry.updateMany.mockImplementation((({ where, data }: any) => {
    const checada = ESTADO[where?.id]
    const mismaFecha = (a: Date | null, b: Date | null) => (a?.getTime() ?? null) === (b?.getTime() ?? null)
    if (
      !checada ||
      (where?.validationStatus !== undefined && checada.validationStatus !== where.validationStatus) ||
      ('validatedAt' in (where ?? {}) && !mismaFecha(checada.validatedAt, where.validatedAt)) ||
      ('validatedBy' in (where ?? {}) && checada.validatedBy !== where.validatedBy)
    ) {
      return Promise.resolve({ count: 0 })
    }
    Object.assign(checada, data)
    return Promise.resolve({ count: 1 })
  }) as any)
  prismaMock.timeEntry.update.mockImplementation((({ where, data }: any) => {
    if (ESTADO[where?.id]) Object.assign(ESTADO[where.id], data)
    return Promise.resolve({ id: where.id, ...data })
  }) as any)
  prismaMock.cashDeposit.create.mockResolvedValue({ id: 'dep-1' } as any)
  prismaMock.cashDeposit.deleteMany.mockResolvedValue({ count: 0 } as any)
})

// ─────────────────────────────────────────────────────────────────────────────
// Checadas
// ─────────────────────────────────────────────────────────────────────────────

function validarEnSucursal(userId: string, checada: string, body: Record<string, unknown> = { status: 'APPROVED', depositAmount: 150 }) {
  return request(makeApp()).post(`${BASE}/time-entry/${checada}/validate`).set(como(userId)).send(body)
}
function regresarAPendiente(userId: string, checada: string) {
  return request(makeApp()).post(`${BASE}/time-entry/${checada}/reset-validation`).set(como(userId)).send({})
}
function validarEnLaOrg(userId: string, checada: string) {
  return request(makeApp())
    .patch(`/dashboard/organizations/${ORG}/time-entries/${checada}/validate`)
    .set(como(userId))
    .send({ status: 'APPROVED' })
}

function nadaEscritoEnLaChecada() {
  expect(prismaMock.timeEntry.update).not.toHaveBeenCalled()
  expect(prismaMock.timeEntry.updateMany).not.toHaveBeenCalled()
  expect(prismaMock.cashDeposit.create).not.toHaveBeenCalled()
  expect(prismaMock.cashDeposit.deleteMany).not.toHaveBeenCalled()
}

describe('POST .../time-entry/:id/validate (aprobar con depósito = dinero)', () => {
  it.each(EL_PISO)('🔴 %s → 403 y nada escrito (ni la checada ni el depósito)', async (_l, userId) => {
    const res = await validarEnSucursal(userId, 'te-cajero')

    expect(res.status).toBe(403)
    expect(res.body.required).toBe('attendance:manage')
    nadaEscritoEnLaChecada()
  })

  it.each([
    ['el gerente de la sucursal (supervisor)', 'gerente'],
    ['el dueño de la organización', 'dueno-org'],
    ['el superadmin de verdad', 'super-1'],
  ])('%s aprueba la checada de otro, con su depósito, y queda en la bitácora con autor, sucursal y org', async (_l, userId) => {
    const res = await validarEnSucursal(userId, 'te-cajero')

    expect(res.status).toBe(200)
    expect(prismaMock.timeEntry.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'te-cajero', validationStatus: 'PENDING' },
        data: expect.objectContaining({ validatedBy: userId }),
      }),
    )
    expect(prismaMock.cashDeposit.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ staffId: 'cajero', approvedById: userId }) }),
    )
    expect(bitacora('TIME_ENTRY_APPROVED')).toEqual([
      expect.objectContaining({ staffId: userId, venueId: VA, organizationId: ORG, entityId: 'te-cajero' }),
    ])
  })

  it.each([
    ['🔴 el gerente NO aprueba su propia checada', 'gerente', 'te-gerente'],
    ['🔴 el dueño de la org tampoco (por persona, no por rol)', 'dueno-org', 'te-dueno-org'],
  ])('%s → 403 en español y nada escrito', async (_l, userId, checada) => {
    const res = await validarEnSucursal(userId, checada)

    expect(res.status).toBe(403)
    expect(res.body.code).toBe('SELF_VALIDATION_FORBIDDEN')
    expect(res.body.message).toMatch(/propia checada/)
    nadaEscritoEnLaChecada()
  })
})

describe('POST .../time-entry/:id/reset-validation', () => {
  it.each(EL_PISO)('🔴 %s → 403 y nada escrito', async (_l, userId) => {
    const res = await regresarAPendiente(userId, 'te-cajero')

    expect(res.status).toBe(403)
    expect(res.body.required).toBe('attendance:manage')
    nadaEscritoEnLaChecada()
  })

  it.each([
    ['el gerente de la sucursal', 'gerente'],
    ['el dueño de la organización', 'dueno-org'],
  ])('%s la regresa a pendiente, con autor y org en la bitácora', async (_l, userId) => {
    const res = await regresarAPendiente(userId, 'te-cajero')

    expect(res.status).toBe(200)
    // Regresar a pendiente es un CAS sobre la validación leída (ronda 8).
    expect(prismaMock.timeEntry.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'te-cajero', validationStatus: 'PENDING' }) }),
    )
    expect(bitacora('TIME_ENTRY_VALIDATION_RESET')).toEqual([
      expect.objectContaining({ staffId: userId, venueId: VA, organizationId: ORG, entityId: 'te-cajero' }),
    ])
  })

  it.each([
    ['🔴 el gerente NO regresa la suya', 'gerente', 'te-gerente'],
    ['🔴 el dueño de la org tampoco', 'dueno-org', 'te-dueno-org'],
  ])('%s → 403 y nada escrito', async (_l, userId, checada) => {
    const res = await regresarAPendiente(userId, checada)

    expect(res.status).toBe(403)
    expect(res.body.code).toBe('SELF_VALIDATION_FORBIDDEN')
    nadaEscritoEnLaChecada()
  })
})

describe('la misma regla por la puerta de la ORGANIZACIÓN (PATCH /organizations/:orgId/time-entries/:id/validate)', () => {
  it('el gerente aprueba la checada de otro', async () => {
    const res = await validarEnLaOrg('gerente', 'te-cajero')

    expect(res.status).toBe(200)
    expect(prismaMock.timeEntry.updateMany).toHaveBeenCalled()
  })

  it.each([
    ['🔴 el gerente NO aprueba la suya', 'gerente', 'te-gerente'],
    ['🔴 el dueño de la org tampoco', 'dueno-org', 'te-dueno-org'],
  ])('%s → 403 y nada escrito', async (_l, userId, checada) => {
    const res = await validarEnLaOrg(userId, checada)

    expect(res.status).toBe(403)
    expect(res.body.code).toBe('SELF_VALIDATION_FORBIDDEN')
    nadaEscritoEnLaChecada()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// Metas por tienda
// ─────────────────────────────────────────────────────────────────────────────

const PUERTAS_DE_METAS: Array<[string, (u: string) => request.Test, () => jest.Mock, unknown[], number]> = [
  [
    'POST .../store/:storeId/goals',
    u => request(makeApp()).post(`${BASE}/store/${VB}/goals`).set(como(u)).send({ goal: 1000, goalType: 'AMOUNT', period: 'MONTHLY' }),
    () => createSalesGoalMock,
    [VB, { staffId: null, goal: 1000, goalType: 'AMOUNT', period: 'MONTHLY' }],
    201,
  ],
  [
    'PATCH .../store/:storeId/goals/:goalId',
    u => request(makeApp()).patch(`${BASE}/store/${VB}/goals/g1`).set(como(u)).send({ goal: 2000 }),
    () => updateSalesGoalMock,
    [VB, 'g1', { goal: 2000 }],
    200,
  ],
  [
    'DELETE .../store/:storeId/goals/:goalId',
    u => request(makeApp()).delete(`${BASE}/store/${VB}/goals/g1`).set(como(u)),
    () => deleteSalesGoalMock,
    [VB, 'g1'],
    200,
  ],
]

describe.each(PUERTAS_DE_METAS)('%s', (_label, pedir, servicio, argumentos, estadoSiPasa) => {
  it.each(EL_PISO)('🔴 %s → 403 en español y nada escrito', async (_l, userId) => {
    const res = await pedir(userId)

    expect(res.status).toBe(403)
    expect(res.body).toMatchObject({ success: false, error: 'insufficient_role', message: 'Se requiere rol de supervisor o superior' })
    expect(servicio()).not.toHaveBeenCalled()
  })

  it.each([
    ['el gerente (supervisor)', 'gerente'],
    ['el dueño de la organización', 'dueno-org'],
    ['el superadmin de verdad', 'super-1'],
  ])('%s sí puede, y el servicio recibe autor y org para la bitácora', async (_l, userId) => {
    const res = await pedir(userId)

    expect(res.status).toBe(estadoSiPasa)
    expect(servicio()).toHaveBeenCalledWith(...argumentos, { staffId: userId, organizationId: ORG })
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// Sucursales de una persona
// ─────────────────────────────────────────────────────────────────────────────

function cambiarSucursales(actor: string, staffId: string, venueIds: string[]) {
  return request(makeApp()).patch(`${BASE}/team/${staffId}/venues`).set(como(actor)).send({ venueIds })
}

function nadaEscritoEnSucursales() {
  expect(prismaMock.staffVenue.upsert).not.toHaveBeenCalled()
  expect(prismaMock.staffVenue.updateMany).not.toHaveBeenCalled()
}

describe('PATCH .../team/:staffId/venues — el tope de usuarios del plan (hz:6aeee04e:D1)', () => {
  const tiendaBLlena = () => {
    // assertCanAddSeatsBulk lee las sucursales por id: B no exenta, sin plan de pago, 2 de 2.
    const deFabrica = prismaMock.venue.findMany.getMockImplementation()
    prismaMock.venue.findMany.mockImplementation(((args: any) =>
      args?.where?.id?.in
        ? Promise.resolve([{ id: VB, seatCapExempt: false, organization: { seatCapExempt: false } }])
        : deFabrica?.(args)) as any)
    prismaMock.venueFeature.findMany.mockResolvedValue([])
    prismaMock.staffVenue.groupBy.mockResolvedValue([{ venueId: VB, _count: { _all: 2 } }] as any)
    prismaMock.invitation.groupBy.mockResolvedValue([] as any)
  }

  it('darle a un cajero la tienda B llena → 403 SEAT_CAP_REACHED y no se le da', async () => {
    tiendaBLlena()
    const res = await cambiarSucursales('gerente', 'cajero', [VA, VB])

    expect(res.status).toBe(403)
    expect(res.body.code).toBe('SEAT_CAP_REACHED')
    expect(prismaMock.staffVenue.upsert).not.toHaveBeenCalled()
    expect(bitacora('VENUE_ASSIGNED')).toEqual([])
  })

  it('otra pestaña ya se la dio mientras tanto (con el candado ya está activa): no se cuenta otra vez y no sale el aviso (Codex r1 #4)', async () => {
    tiendaBLlena()
    const deFabrica = prismaMock.staffVenue.findMany.getMockImplementation()
    prismaMock.staffVenue.findMany.mockImplementation(((args: any) =>
      args?.where?.active === true ? Promise.resolve([{ venueId: VB }]) : deFabrica?.(args)) as any)
    const res = await cambiarSucursales('gerente', 'cajero', [VA, VB])

    expect(res.status).toBe(200)
    expect(prismaMock.staffVenue.groupBy).not.toHaveBeenCalled()
  })

  it('regresión: sólo quitar una tienda no abre transacción ni cuenta el tope (Codex r1 #7)', async () => {
    tiendaBLlena()
    const res = await cambiarSucursales('dueno-org', 'cajero', [])

    expect(res.status).toBe(200)
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })

  it('un bloqueo mutuo con «Desactivar» (otro orden de fichas) se repite y la tienda se da (Codex r2 #2)', async () => {
    tiendaBLlena()
    prismaMock.staffVenue.groupBy.mockResolvedValue([{ venueId: VB, _count: { _all: 1 } }] as any)
    prismaMock.$transaction.mockRejectedValueOnce(Object.assign(new Error('deadlock detected'), { code: '40P01' }))
    const res = await cambiarSucursales('gerente', 'cajero', [VA, VB])

    expect(res.status).toBe(200)
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(2)
    expect(prismaMock.staffVenue.upsert).toHaveBeenCalled()
  })

  it('regresión: con lugar en B, se le da', async () => {
    tiendaBLlena()
    prismaMock.staffVenue.groupBy.mockResolvedValue([{ venueId: VB, _count: { _all: 1 } }] as any)
    const res = await cambiarSucursales('gerente', 'cajero', [VA, VB])

    expect(res.status).toBe(200)
    expect(prismaMock.staffVenue.upsert).toHaveBeenCalled()
  })
})

describe('PATCH .../team/:staffId/venues — el piso', () => {
  it.each(EL_PISO)('🔴 %s no le cambia las sucursales a nadie: 403 y nada escrito', async (_l, userId) => {
    const res = await cambiarSucursales(userId, 'promotor', [])

    expect(res.status).toBe(403)
    expect(res.body.required).toBe('teams:update')
    nadaEscritoEnSucursales()
  })
})

describe('PATCH .../team/:staffId/venues — quién sí, y a quién', () => {
  it.each([
    ['el gerente (supervisor)', 'gerente'],
    ['el dueño de la organización', 'dueno-org'],
    ['el superadmin de verdad', 'super-1'],
  ])('%s le agrega la tienda B a un cajero, con autor, la sucursal tocada y la org en la bitácora', async (_l, actor) => {
    const res = await cambiarSucursales(actor, 'cajero', [VA, VB])

    expect(res.status).toBe(200)
    expect(prismaMock.staffVenue.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { staffId_venueId: { staffId: 'cajero', venueId: VB } },
        create: expect.objectContaining({ role: 'CASHIER' }),
      }),
    )
    expect(bitacora('VENUE_ASSIGNED')).toEqual([
      expect.objectContaining({ staffId: actor, venueId: VB, organizationId: ORG, entityId: 'cajero' }),
    ])
  })

  it('el gerente le cambia las sucursales a otro gerente (mismo rol)', async () => {
    const res = await cambiarSucursales('gerente', 'gerente2', [VA, VB])

    expect(res.status).toBe(200)
    expect(prismaMock.staffVenue.upsert).toHaveBeenCalled()
  })

  it('quitarle una tienda es borrado SUAVE (active:false, pin:null) y queda en la bitácora', async () => {
    const res = await cambiarSucursales('dueno-org', 'cajero', [])

    expect(res.status).toBe(200)
    expect(prismaMock.staffVenue.updateMany).toHaveBeenCalledWith({
      where: { staffId: 'cajero', venueId: VA },
      data: { active: false, pin: null, deactivatedBySeatCap: false },
    })
    expect(bitacora('VENUE_REMOVED')).toEqual([expect.objectContaining({ staffId: 'dueno-org', venueId: VA, organizationId: ORG })])
  })

  it.each([
    ['🔴 el gerente NO toca al ADMIN de la org (aunque en la tienda sea cajero)', 'gerente', 'admin-org', 'role_above'],
    ['🔴 el gerente NO toca al ADMIN de la sucursal', 'gerente', 'admin-suc', 'role_above'],
    ['🔴 el gerente NO toca a quien tuvo un rol mayor (fila apagada de OWNER)', 'gerente', 'ex-gerente', 'role_above'],
    ['🔴 el gerente NO toca al dueño de la org', 'gerente', 'dueno-org', 'owner_required'],
    ['🔴 el dueño de una SUCURSAL tampoco toca al dueño de la org', 'dueno-suc', 'dueno-org', 'owner_required'],
  ])('%s → 403 y nada escrito', async (_l, actor, objetivo, error) => {
    const res = await cambiarSucursales(actor, objetivo, [VA])

    expect(res.status).toBe(403)
    expect(res.body.error).toBe(error)
    nadaEscritoEnSucursales()
  })

  it('🔴 nadie se quita su último acceso: 409 y nada escrito', async () => {
    const res = await cambiarSucursales('gerente', 'gerente', [])

    expect(res.status).toBe(409)
    expect(res.body.error).toBe('last_access')
    nadaEscritoEnSucursales()
  })

  it('🔴 el gerente no se da tiendas a sí mismo: 403 y nada escrito', async () => {
    const res = await cambiarSucursales('gerente', 'gerente', [VA, VB])

    expect(res.status).toBe(403)
    expect(res.body.error).toBe('self_assignment')
    nadaEscritoEnSucursales()
  })

  it('🔴 no reactiva a alguien dado de baja (Staff.active=false): 409 y nada escrito', async () => {
    const res = await cambiarSucursales('dueno-org', 'baja', [VA, VB])

    expect(res.status).toBe(409)
    expect(res.body.error).toBe('staff_deactivated')
    nadaEscritoEnSucursales()
  })

  it('🔴 si mientras tanto borraron la ficha que se quita, no da 500: lo demás quedó guardado (hz:fcd47470:D2)', async () => {
    prismaMock.staffVenue.updateMany.mockResolvedValue({ count: 0 } as any)
    const res = await cambiarSucursales('dueno-org', 'cajero', [VB])

    expect(res.status).toBe(200)
    expect(prismaMock.staffVenue.upsert).toHaveBeenCalled()
    expect(bitacora('VENUE_REMOVED')).toEqual([])
  })

  it('a alguien dado de baja sí se le pueden QUITAR tiendas (sigue siendo borrado suave)', async () => {
    const res = await cambiarSucursales('dueno-org', 'baja', [])

    expect(res.status).toBe(200)
    expect(prismaMock.staffVenue.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { active: false, pin: null, deactivatedBySeatCap: false } }),
    )
    expect(prismaMock.staffVenue.upsert).not.toHaveBeenCalled()
  })

  it('🔴 a quien ya no es de la organización: 404 y nada escrito', async () => {
    const res = await cambiarSucursales('dueno-org', 'ex-miembro', [VA])

    expect(res.status).toBe(404)
    nadaEscritoEnSucursales()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// hz:4f44541a:D5: el rango se compara EN la sucursal que se agrega o se quita
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Se comparaba sólo el rol de quien actúa en la sucursal de la petición (A): un ADMIN de A que en B es GERENTE le quitaba B a la
 * ADMIN de B (o le daba B con un rol mayor al suyo de B), lo que el «Equipo» de B ya no le deja hacer (hz:4f44541a:D3). Ahora,
 * si quien actúa tiene o tuvo ficha en la sucursal que se toca, ahí cuenta esa ficha (también apagada: si no, bastaba quitarse
 * B uno mismo). Quien nunca tuvo ficha ahí sigue con la regla del panel de toda la org (el supervisor de A le da la tienda B a
 * un cajero), sin cambio.
 */
describe('el rango cuenta en CADA sucursal que se toca, no sólo en la de la petición', () => {
  function cambiarPorLaOrg(actor: string, staffId: string, venueIds: string[]) {
    return request(makeApp()).patch(`/dashboard/organizations/${ORG}/team/${staffId}/venues`).set(como(actor)).send({ venueIds })
  }

  beforeEach(() => {
    prismaMock.timeEntry.findMany.mockResolvedValue([] as any)
    prismaMock.shift.findMany.mockResolvedValue([] as any)
  })

  it('🔴 el caso de la ficha: ADMIN en A y GERENTE en B no le quita B a la ADMIN de B → 403 y nada escrito', async () => {
    const res = await cambiarSucursales('admin-a-gerente-b', 'admin-b', [])

    expect(res.status).toBe(403)
    expect(res.body.error).toBe('role_above')
    nadaEscritoEnSucursales()
  })

  it('🔴 …ni le da B a una ADMIN de A (en B quedaría arriba de él) → 403 y nada escrito', async () => {
    const res = await cambiarSucursales('admin-a-gerente-b', 'admin-suc', [VA, VB])

    expect(res.status).toBe(403)
    expect(res.body.error).toBe('role_above')
    nadaEscritoEnSucursales()
  })

  it('🔴 …ni quitándose antes su propia ficha de B (la ficha apagada sigue contando) → 403 y nada escrito', async () => {
    const res = await cambiarSucursales('admin-a-exgerente-b', 'admin-b', [])

    expect(res.status).toBe(403)
    expect(res.body.error).toBe('role_above')
    nadaEscritoEnSucursales()
  })

  // La puerta de la org la cierra además D4 (hz:4f44541a:D4) a sólo la dueña de la org: aquí basta con que no escriba.
  it('🔴 por la puerta de la org: DUEÑO de A y GERENTE en B tampoco le quita B a la ADMIN de B → 403 y nada escrito', async () => {
    const res = await cambiarPorLaOrg('dueno-a-gerente-b', 'admin-b', [])

    expect(res.status).toBe(403)
    nadaEscritoEnSucursales()
  })

  it('🔴 ser ADMIN de la org no sube su rango en B: con ficha de GERENTE en B no le quita B a la ADMIN de B → 403', async () => {
    const res = await cambiarSucursales('admin-org-gerente-b', 'admin-b', [])

    expect(res.status).toBe(403)
    expect(res.body.error).toBe('role_above')
    nadaEscritoEnSucursales()
  })

  it('…ni sube el de la persona en B: el GERENTE de B le quita B a una CAJERA de B que es ADMIN de la org (Codex r1)', async () => {
    const res = await cambiarSucursales('admin-a-gerente-b', 'cajera-b-admin-org', [])

    expect(res.status).toBe(200)
    expect(prismaMock.staffVenue.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { staffId: 'cajera-b-admin-org', venueId: VB } }),
    )
  })

  it('el superadmin de verdad con token viejo (dice ADMIN) no pasa por la regla de la sucursal (Codex r1)', async () => {
    const res = await cambiarSucursales('super-token-viejo', 'admin-b', [])

    expect(res.status).toBe(200)
    expect(prismaMock.staffVenue.updateMany).toHaveBeenCalled()
  })

  it('una sucursal repetida en la petición se busca una sola vez (Codex r2)', async () => {
    await cambiarSucursales('admin-a-gerente-b', 'cajero', [VA, VB, VB, VB])

    const deLasFichasDelQueActua = prismaMock.staffVenue.findMany.mock.calls.find(
      ([arg]: any[]) => arg?.where?.staffId === 'admin-a-gerente-b',
    )
    expect(deLasFichasDelQueActua?.[0]).toMatchObject({ where: { venueId: { in: [VB] } }, take: 1 })
  })

  it('quien es ADMIN también en B sí le quita B a la ADMIN de B (mismo rango)', async () => {
    const res = await cambiarSucursales('admin-ab', 'admin-b', [])

    expect(res.status).toBe(200)
    expect(prismaMock.staffVenue.updateMany).toHaveBeenCalledWith({
      where: { staffId: 'admin-b', venueId: VB },
      data: { active: false, pin: null, deactivatedBySeatCap: false },
    })
  })

  it('regresión: el GERENTE de B sí le da B a un cajero (su rol en B alcanza)', async () => {
    const res = await cambiarSucursales('admin-a-gerente-b', 'cajero', [VA, VB])

    expect(res.status).toBe(200)
    expect(prismaMock.staffVenue.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { staffId_venueId: { staffId: 'cajero', venueId: VB } } }),
    )
  })

  it('sin cambio: quien nunca tuvo ficha en B sigue con la regla del panel (la ADMIN de A le quita B a la ADMIN de B)', async () => {
    const res = await cambiarSucursales('admin-suc', 'admin-b', [])

    expect(res.status).toBe(200)
    expect(prismaMock.staffVenue.updateMany).toHaveBeenCalled()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// hz:52db422d:D4 — quitarle a alguien sus tiendas y devolvérselas lo regresaba de «Sólo consulta»
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Quitar una tienda apaga la ficha y le CONSERVA el puesto; al devolverla, el `upsert` se lo pisaba con el de otra ficha activa o, si no
 * quedaba ninguna, con VIEWER. Ahora la ficha que ya existía se prende con el puesto que guardaba (como «Activar» y «Equipo»), y sólo una
 * tienda que nunca tuvo toma uno prestado.
 */
describe('devolverle una tienda le regresa el puesto que tenía ahí (hz:52db422d:D4)', () => {
  const porLaOrg = (actor: string, staffId: string, venueIds: string[]) =>
    request(makeApp()).patch(`/dashboard/organizations/${ORG}/team/${staffId}/venues`).set(como(actor)).send({ venueIds })
  const PUERTAS = [
    ['la puerta del negocio', porLaOrg],
    ['la puerta de la sucursal', cambiarSucursales],
  ] as const

  /** El puesto con que quedó cada ficha, como lo dejaría Postgres: lo que había + `update`, o `create` si no había. */
  const quedo = () =>
    Object.fromEntries(
      prismaMock.staffVenue.upsert.mock.calls.map(([{ where, update, create }]: any[]) => {
        const { staffId, venueId } = where.staffId_venueId
        const fila = SUCURSAL.find(f => f.staffId === staffId && f.venueId === venueId)
        return [venueId, fila ? { ...fila, ...update }.role : create.role]
      }),
    )

  beforeEach(() => {
    prismaMock.timeEntry.findMany.mockResolvedValue([] as any)
    prismaMock.shift.findMany.mockResolvedValue([] as any)
    prismaMock.staffVenue.upsert.mockImplementation((({ where, update, create }: any) => {
      const { staffId, venueId } = where.staffId_venueId
      const fila = SUCURSAL.find(f => f.staffId === staffId && f.venueId === venueId)
      return Promise.resolve({ pin: null, ...(fila ? { ...fila, ...update } : create) })
    }) as any)
  })

  describe.each(PUERTAS)('%s', (_puerta, cambiar) => {
    it('🔴 le quitaron todas y se las devuelven: gerente en A y cajero en B, no «Sólo consulta»', async () => {
      const res = await cambiar('dueno-org', 'sin-tiendas', [VA, VB])

      expect(res.status).toBe(200)
      expect(quedo()).toEqual({ [VA]: 'MANAGER', [VB]: 'CASHIER' })
      // …y lo dice: la pantalla no tiene que adivinarlo, y la bitácora guarda el que quedó.
      expect(res.body.data.addedRoles).toEqual([
        { venueId: VA, venueName: 'Tienda A', role: 'MANAGER' },
        { venueId: VB, venueName: 'Tienda B', role: 'CASHIER' },
      ])
      expect(bitacora('VENUE_ASSIGNED').map(b => [b.venueId, b.data.role])).toEqual([
        [VA, 'MANAGER'],
        [VB, 'CASHIER'],
      ])
    })

    it('🔴 gerente en A, le devuelven B donde era cajero: vuelve de cajero, no sube a gerente', async () => {
      const res = await cambiar('dueno-org', 'gerente-a-excajero-b', [VA, VB])

      expect(res.status).toBe(200)
      expect(quedo()).toEqual({ [VB]: 'CASHIER' })
    })

    it('🔴 hoy es cajero en A y en B fue gerente (lo bajaron, o lo reinvitaron con menos): B no le regresa el puesto de antes', async () => {
      const res = await cambiar('dueno-org', 'cajero-a-exgerente-b', [VA, VB])

      expect(res.status).toBe(200)
      expect(quedo()).toEqual({ [VB]: 'CASHIER' })
      expect(res.body.data.addedRoles).toEqual([{ venueId: VB, venueName: 'Tienda B', role: 'CASHIER' }])
    })

    it('al prender una ficha no escribe el puesto: si alguien lo cambió a la vez, manda ese cambio', async () => {
      await cambiar('dueno-org', 'sin-tiendas', [VA])

      expect(prismaMock.staffVenue.upsert.mock.calls[0][0].update).toEqual({ active: true })
    })

    it('🔴 una tienda que nunca tuvo, sin ninguna activa: toma el puesto de su ficha apagada, el que enseña la pantalla', async () => {
      const res = await cambiar('dueno-org', 'excajero-a', [VB])

      expect(res.status).toBe(200)
      expect(quedo()).toEqual({ [VB]: 'CASHIER' })
    })

    it('regresión: quien nunca ha tenido ninguna tienda entra de «Sólo consulta»', async () => {
      const res = await cambiar('dueno-org', 'sin-fichas', [VA])

      expect(res.status).toBe(200)
      expect(quedo()).toEqual({ [VA]: 'VIEWER' })
    })

    it('🔴 el tope del plan mira el puesto de CADA tienda: de superadmin en A y cajero en B, B sí ocupa un lugar', async () => {
      const deFabrica = prismaMock.venue.findMany.getMockImplementation()
      prismaMock.venue.findMany.mockImplementation(((args: any) =>
        args?.where?.id?.in
          ? Promise.resolve([{ id: VB, seatCapExempt: false, organization: { seatCapExempt: false } }])
          : deFabrica?.(args)) as any)
      prismaMock.venueFeature.findMany.mockResolvedValue([])
      prismaMock.staffVenue.groupBy.mockResolvedValue([{ venueId: VB, _count: { _all: 2 } }] as any)
      prismaMock.invitation.groupBy.mockResolvedValue([] as any)
      const res = await cambiar('super-1', 'super-a-excajero-b', [VA, VB])

      expect(res.status).toBe(403)
      expect(res.body.code).toBe('SEAT_CAP_REACHED')
      expect(prismaMock.staffVenue.upsert).not.toHaveBeenCalled()
    })
  })

  it.each([
    ['el gerente de A no revive a quien era ADMIN en B', 'gerente'],
    ['ni quien es ADMIN en A y gerente en B (en B quedaría arriba de él)', 'admin-a-gerente-b'],
  ])('🔴 %s → 403 y nada escrito', async (_l, actor) => {
    const res = await cambiarSucursales(actor, 'excajero-a-exadmin-b', [VA, VB])

    expect(res.status).toBe(403)
    expect(res.body.error).toBe('role_above')
    nadaEscritoEnSucursales()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// P2-6 (Codex, 15-oct): el dueño de la ORGANIZACIÓN con una fila MENOR en la tienda
// ─────────────────────────────────────────────────────────────────────────────

describe('el dueño de la organización que además es CAJERO en la tienda', () => {
  it('🔴 checkPermission lo trata como OWNER, igual que getUserAccess: valida checadas ajenas (attendance:manage)', async () => {
    const res = await validarEnSucursal('dueno-org-cajero', 'te-cajero')

    expect(res.status).toBe(200)
    expect(prismaMock.cashDeposit.create).toHaveBeenCalledTimes(1)
  })

  it('🔴 …y cambia las sucursales de un cajero (teams:update)', async () => {
    const res = await cambiarSucursales('dueno-org-cajero', 'cajero', [VA, VB])

    expect(res.status).toBe(200)
    expect(prismaMock.staffVenue.upsert).toHaveBeenCalled()
  })

  it('conserva las exclusiones del negocio para el rol OWNER: si la tienda le quitó attendance:manage al OWNER, 403', async () => {
    PERSONALIZACION[`${VA}:OWNER`] = listaExacta('OWNER', [], ['attendance:manage'])

    const res = await validarEnSucursal('dueno-org-cajero', 'te-cajero')

    expect(res.status).toBe(403)
    expect(res.body.required).toBe('attendance:manage')
    nadaEscritoEnLaChecada()
  })

  it('regresión: un cajero que NO es dueño de la org sigue siendo cajero (403)', async () => {
    const res = await validarEnSucursal('cajero', 'te-gerente')

    expect(res.status).toBe(403)
    nadaEscritoEnLaChecada()
  })

  it('regresión: el ADMIN de la org con fila de cajero NO sube a OWNER (sólo el dueño tiene precedencia)', async () => {
    const res = await validarEnSucursal('admin-org', 'te-cajero')

    expect(res.status).toBe(403)
    nadaEscritoEnLaChecada()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// P1-5 (Codex, 15-oct): repetir una aprobación con depósito creaba DOS depósitos aprobados
// ─────────────────────────────────────────────────────────────────────────────

describe('aprobar es idempotente: la repetición no crea otro depósito', () => {
  it('🔴 por la puerta de la sucursal: la misma aprobación con $150 dos veces → un solo depósito, y la 2ª responde la checada ya aprobada', async () => {
    const primera = await validarEnSucursal('gerente', 'te-cajero')
    const segunda = await validarEnSucursal('gerente', 'te-cajero')

    expect(primera.status).toBe(200)
    expect(segunda.status).toBe(200)
    expect(segunda.body.data).toMatchObject({ id: 'te-cajero', validationStatus: 'APPROVED', validatedBy: 'gerente' })
    expect(prismaMock.cashDeposit.create).toHaveBeenCalledTimes(1)
    // La repetición no es otra aprobación: un solo asiento en la bitácora.
    expect(bitacora('TIME_ENTRY_APPROVED')).toHaveLength(1)
  })

  it('🔴 dos supervisores distintos aprobando la misma checada: un solo depósito, a nombre del primero', async () => {
    await validarEnSucursal('gerente', 'te-cajero')
    const segunda = await validarEnSucursal('dueno-org', 'te-cajero')

    expect(segunda.status).toBe(200)
    expect(segunda.body.data.validatedBy).toBe('gerente')
    expect(prismaMock.cashDeposit.create).toHaveBeenCalledTimes(1)
  })

  it('🔴 por la puerta de la organización la repetición tampoco escribe de nuevo', async () => {
    await validarEnLaOrg('gerente', 'te-cajero')
    const segunda = await validarEnLaOrg('gerente', 'te-cajero')

    expect(segunda.status).toBe(200)
    expect(prismaMock.timeEntry.updateMany).toHaveBeenCalledTimes(2) // la 2ª intenta la transición y no ocurre
    expect(ESTADO['te-cajero'].validationStatus).toBe('APPROVED')
    expect(bitacora('TIME_ENTRY_APPROVED')).toHaveLength(1)
  })

  it('🔴 aprobar una checada ya RECHAZADA (sin regresarla a pendiente) → 409 en español y ni depósito ni cambio', async () => {
    await validarEnSucursal('gerente', 'te-cajero', { status: 'REJECTED' })
    const res = await validarEnSucursal('gerente', 'te-cajero')

    expect(res.status).toBe(409)
    expect(res.body.code).toBe('TIME_ENTRY_ALREADY_VALIDATED')
    expect(res.body.message).toMatch(/pendiente/)
    expect(ESTADO['te-cajero'].validationStatus).toBe('REJECTED')
    expect(prismaMock.cashDeposit.create).not.toHaveBeenCalled()
  })

  it('regresión: regresarla a pendiente y volver a aprobar sí crea el depósito nuevo (el viejo lo borra el reinicio)', async () => {
    await validarEnSucursal('gerente', 'te-cajero')
    await regresarAPendiente('gerente', 'te-cajero')
    const res = await validarEnSucursal('gerente', 'te-cajero')

    expect(res.status).toBe(200)
    expect(prismaMock.cashDeposit.create).toHaveBeenCalledTimes(2)
    expect(prismaMock.cashDeposit.deleteMany).toHaveBeenCalledTimes(1)
  })

  it('regresión: rechazar no crea depósito aunque traiga monto', async () => {
    const res = await validarEnSucursal('gerente', 'te-cajero', { status: 'REJECTED', depositAmount: 150 })

    expect(res.status).toBe(200)
    expect(prismaMock.cashDeposit.create).not.toHaveBeenCalled()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// P1-4 (Codex, 15-oct) y D4 (12-dic): la OTRA puerta — PATCH /organizations/:orgId/team/:staffId/venues
// ─────────────────────────────────────────────────────────────────────────────

/**
 * El panel de la organización tiene su propia ruta para lo mismo. Su `requireOrgOwner` aceptaba ser OWNER de UNA
 * sucursal y no tenía ninguna de las reglas de arriba: el dueño de la tienda A se agregaba la B como OWNER (200). Desde
 * P1-4 las dos puertas usan la MISMA función (`revisarCambioDeSucursales`), y desde D4 (hz:4f44541a:D4) esta puerta es
 * sólo de la dueña de la organización (o un superadmin de verdad), como el resto de «Usuarios» de la organización.
 */
describe('PATCH /organizations/:orgId/team/:staffId/venues — sólo la dueña de la org, con las mismas reglas', () => {
  function cambiarPorLaOrg(actor: string, staffId: string, venueIds: string[]) {
    return request(makeApp()).patch(`/dashboard/organizations/${ORG}/team/${staffId}/venues`).set(como(actor)).send({ venueIds })
  }

  beforeEach(() => {
    // Revisiones de seguridad de la ruta al quitar sucursales (turno abierto, corte abierto): no hay ninguno.
    prismaMock.timeEntry.findMany.mockResolvedValue([] as any)
    prismaMock.shift.findMany.mockResolvedValue([] as any)
  })

  it.each([
    ['🔴 el caso de Codex: agregarse otra sucursal a sí mismo', 'dueno-suc', [VA, VB]],
    ['🔴 tocar al dueño de la organización', 'dueno-org', [VA]],
    ['🔴 agregarle la tienda B a un cajero', 'cajero', [VA, VB]],
    ['🔴 quitarle su tienda a un cajero', 'cajero', []],
  ])('D4: el dueño de UNA sucursal ya no pasa la puerta (%s) → 403 ORG_OWNER_REQUIRED y nada escrito', async (_c, objetivo, venueIds) => {
    const res = await cambiarPorLaOrg('dueno-suc', objetivo as string, venueIds as string[])

    expect(res.status).toBe(403)
    expect(res.body.code).toBe('ORG_OWNER_REQUIRED')
    nadaEscritoEnSucursales()
  })

  it('🔴 nadie se quita su último acceso, tampoco la dueña de la org → 409', async () => {
    const res = await cambiarPorLaOrg('dueno-org-cajero', 'dueno-org-cajero', [])

    expect(res.status).toBe(409)
    expect(res.body.error).toBe('last_access')
    nadaEscritoEnSucursales()
  })

  it('🔴 no le devuelve sucursales a quien está dado de baja → 409', async () => {
    const res = await cambiarPorLaOrg('dueno-org', 'baja', [VA, VB])

    expect(res.status).toBe(409)
    expect(res.body.error).toBe('staff_deactivated')
    nadaEscritoEnSucursales()
  })

  it('🔴 a quien ya no es de la organización: 404 y nada escrito (antes el upsert le creaba filas)', async () => {
    const res = await cambiarPorLaOrg('dueno-org', 'ex-miembro', [VA])

    expect(res.status).toBe(404)
    nadaEscritoEnSucursales()
  })

  it('la dueña de la org le agrega la tienda B a un cajero, con autor y org en la bitácora', async () => {
    const res = await cambiarPorLaOrg('dueno-org', 'cajero', [VA, VB])

    expect(res.status).toBe(200)
    expect(prismaMock.staffVenue.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { staffId_venueId: { staffId: 'cajero', venueId: VB } } }),
    )
    expect(bitacora('VENUE_ASSIGNED')).toEqual([
      expect.objectContaining({ staffId: 'dueno-org', venueId: VB, organizationId: ORG, entityId: 'cajero' }),
    ])
  })

  it('el superadmin de verdad sí cambia las sucursales del dueño de la org', async () => {
    const res = await cambiarPorLaOrg('super-1', 'dueno-org', [VA])

    expect(res.status).toBe(200)
    expect(prismaMock.staffVenue.upsert).toHaveBeenCalled()
  })

  it('quitarle una tienda sigue siendo borrado suave, con autor y org en la bitácora', async () => {
    const res = await cambiarPorLaOrg('dueno-org', 'cajero', [])

    expect(res.status).toBe(200)
    expect(prismaMock.staffVenue.updateMany).toHaveBeenCalledWith({
      where: { staffId: 'cajero', venueId: VA },
      data: { active: false, pin: null, deactivatedBySeatCap: false },
    })
    expect(bitacora('VENUE_REMOVED')).toEqual([expect.objectContaining({ staffId: 'dueno-org', venueId: VA, organizationId: ORG })])
  })

  it('regresión: un gerente no pasa la puerta de la org (sigue siendo de dueño) → 403', async () => {
    const res = await cambiarPorLaOrg('gerente', 'cajero', [VA, VB])

    expect(res.status).toBe(403)
    nadaEscritoEnSucursales()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// Ronda 8 (Codex r2, 16-oct): un «deshacer» ATRASADO duplicaba depósitos
// ─────────────────────────────────────────────────────────────────────────────

/**
 * `resetTimeEntryValidation` leía la checada ANTES de la transacción y escribía PENDING sin comprobar que siguiera
 * siendo la misma validación. La secuencia de Codex: dos «deshacer» leen la checada rechazada → el primero termina →
 * se aprueba ($150) → el segundo, tarde, la regresa a PENDING (y borra por la fecha VIEJA, así que no toca el depósito
 * nuevo) → se aprueba otra vez ($300). Ahora la vuelta a pendiente es un CAS sobre el estado Y la marca de la
 * validación que se leyó; si no coincide, 409 y no se borra nada.
 */
describe('regresar a pendiente es un CAS sobre la validación que se leyó', () => {
  it('🔴 la secuencia de Codex: el «deshacer» atrasado → 409, nada borrado, y la re-aprobación NO crea un segundo depósito', async () => {
    await validarEnSucursal('gerente', 'te-cajero', { status: 'REJECTED' })
    const lecturaVieja = { ...ESTADO['te-cajero'] } // lo que leyó el segundo «deshacer» antes de que pasara nada

    const primero = await regresarAPendiente('gerente', 'te-cajero')
    const aprobacion = await validarEnSucursal('gerente', 'te-cajero') // $150
    prismaMock.timeEntry.findFirst.mockImplementationOnce((() => Promise.resolve({ ...lecturaVieja })) as any)
    const segundo = await regresarAPendiente('gerente', 'te-cajero')
    const reaprobacion = await validarEnSucursal('gerente', 'te-cajero')

    expect(primero.status).toBe(200)
    expect(aprobacion.status).toBe(200)
    expect(segundo.status).toBe(409)
    expect(segundo.body.code).toBe('TIME_ENTRY_CHANGED')
    expect(segundo.body.message).toMatch(/cambió/)
    expect(ESTADO['te-cajero'].validationStatus).toBe('APPROVED')
    expect(prismaMock.cashDeposit.deleteMany).not.toHaveBeenCalled() // el primero deshizo un rechazo: no trae depósito (hz:0e225ce4:D2)
    expect(reaprobacion.status).toBe(200) // repetición idempotente de la ronda 7
    expect(prismaMock.cashDeposit.create).toHaveBeenCalledTimes(1) // $150, no $300
    expect(bitacora('TIME_ENTRY_VALIDATION_RESET')).toHaveLength(1)
  })

  it('🔴 dos «deshacer» de la misma aprobación (doble clic, o el reintento de red): el segundo no vuelve a borrar', async () => {
    await validarEnSucursal('gerente', 'te-cajero')
    const lecturaVieja = { ...ESTADO['te-cajero'] }

    const primero = await regresarAPendiente('gerente', 'te-cajero')
    prismaMock.timeEntry.findFirst.mockImplementationOnce((() => Promise.resolve({ ...lecturaVieja })) as any)
    const segundo = await regresarAPendiente('gerente', 'te-cajero')

    expect(primero.status).toBe(200)
    // Ya quedó en pendiente: es una repetición, se responde como está, sin borrar ni otro asiento.
    expect(segundo.status).toBe(200)
    expect(segundo.body.data.validationStatus).toBe('PENDING')
    expect(prismaMock.cashDeposit.deleteMany).toHaveBeenCalledTimes(1)
    expect(bitacora('TIME_ENTRY_VALIDATION_RESET')).toHaveLength(1)
  })

  it('regresión: un «deshacer» normal regresa a pendiente y borra el depósito de esa aprobación', async () => {
    await validarEnSucursal('gerente', 'te-cajero')

    const res = await regresarAPendiente('gerente', 'te-cajero')

    expect(res.status).toBe(200)
    expect(ESTADO['te-cajero']).toMatchObject({ validationStatus: 'PENDING', validatedAt: null, validatedBy: null })
    expect(prismaMock.cashDeposit.deleteMany).toHaveBeenCalledTimes(1)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// Valores por defecto de TPV de la organización (17-oct): sólo el dueño de la org
// ─────────────────────────────────────────────────────────────────────────────

/**
 * `PUT …/org-tpv-defaults` guarda los ajustes de TPV de la organización y los EMPUJA a todas las terminales de
 * todas sus sucursales (cobro con tarjeta incluido). Las dos puertas lo dejaban al dueño de UNA sucursal: la de la
 * sucursal con `requireOwnerPlus` (OWNER del token/acceso) y la de la org con el `requireOrgOwner` que acepta ser
 * OWNER de cualquier tienda. Ahora las dos piden la regla estrecha `esDuenoDeEstaOrganizacionOSuperadmin`: fila
 * ACTIVA de dueño de ESTA org, de una persona activa, o un superadmin de verdad. Leer (GET y /stats) no cambia.
 */
describe('PUT org-tpv-defaults — sólo el dueño de la organización (las dos puertas)', () => {
  const AJUSTES = { enableCardPayments: false, requireAvoqadoServerForCardPayment: false }
  const MENSAJE = 'Sólo el dueño del negocio puede cambiar los valores por defecto de todas las terminales. Pídeselo al dueño.'
  const PUERTAS = [
    ['la puerta de la sucursal', `${BASE}/org-tpv-defaults`],
    ['la puerta de la organización', `/dashboard/organizations/${ORG}/org-tpv-defaults`],
  ] as const

  let guardar: jest.SpyInstance
  let leer: jest.SpyInstance
  let contar: jest.SpyInstance
  beforeEach(() => {
    guardar = jest.spyOn(organizationDashboardService, 'upsertOrgTpvDefaults').mockResolvedValue({ config: AJUSTES, terminalsUpdated: 3 })
    leer = jest.spyOn(organizationDashboardService, 'getOrgTpvDefaults').mockResolvedValue(AJUSTES)
    contar = jest.spyOn(organizationDashboardService, 'getOrgTpvStats').mockResolvedValue({ totalTerminals: 3, venues: [] } as any)
  })
  afterEach(() => {
    guardar.mockRestore()
    leer.mockRestore()
    contar.mockRestore()
  })

  function guardarPor(ruta: string, actor: string) {
    return request(makeApp()).put(ruta).set(como(actor)).send({ settings: AJUSTES })
  }

  describe.each(PUERTAS)('%s', (_puerta, ruta) => {
    it.each([
      ['🔴 el dueño de UNA sucursal que no es dueño de la org', 'dueno-suc'],
      ['🔴 quien fue dueño de la org (fila apagada)', 'ex-dueno-org'],
      ['🔴 el dueño de la org dado de baja (persona inactiva)', 'dueno-org-baja'],
    ])('%s → 403 en español, con código, nada escrito y la negativa en la bitácora', async (_l, actor) => {
      const res = await guardarPor(ruta, actor)

      expect(res.status).toBe(403)
      expect(res.body.message).toBe(MENSAJE)
      expect(res.body.code).toBe('ORG_OWNER_REQUIRED')
      expect(guardar).not.toHaveBeenCalled()
      expect(prismaMock.organizationAttendanceConfig.upsert).not.toHaveBeenCalled()
      expect(prismaMock.terminal.updateMany).not.toHaveBeenCalled()
      expect(bitacora('PERMISSION_DENIED')).toEqual([
        expect.objectContaining({ staffId: actor, organizationId: ORG, entity: 'organization-owner', entityId: 'ORG_TPV_DEFAULTS' }),
      ])
    })

    it.each([
      ['el dueño de la org', 'dueno-org'],
      ['el superadmin de verdad', 'super-1'],
    ])('%s sí guarda, y el servicio recibe quién lo hizo', async (_l, actor) => {
      const res = await guardarPor(ruta, actor)

      expect(res.status).toBe(200)
      expect(res.body.data.terminalsUpdated).toBe(3)
      // La puerta de la sucursal pasa además SU sucursal, para que el asiento salga en la bitácora de esa tienda.
      const sucursal = ruta.startsWith(BASE) ? [VA] : []
      expect(guardar).toHaveBeenCalledWith(ORG, AJUSTES, actor, ...sucursal)
      expect(bitacora('PERMISSION_DENIED')).toEqual([])
    })

    it.each([
      ['GET', ''],
      ['GET', '/stats'],
    ])('leer (%s%s): la dueña del negocio sí, la de una sucursal no (hz:0817eb11:D2)', async (_m, sufijo) => {
      expect((await request(makeApp()).get(`${ruta}${sufijo}`).set(como('dueno-suc'))).status).toBe(403)
      expect(sufijo ? contar : leer).not.toHaveBeenCalled()

      expect((await request(makeApp()).get(`${ruta}${sufijo}`).set(como('dueno-org'))).status).toBe(200)
      expect(sufijo ? contar : leer).toHaveBeenCalledTimes(1)
    })
  })

  it('el dueño de la org que además es CAJERO en una tienda sigue siendo el dueño (puerta de la org)', async () => {
    const res = await guardarPor(`/dashboard/organizations/${ORG}/org-tpv-defaults`, 'dueno-org-cajero')

    expect(res.status).toBe(200)
    expect(guardar).toHaveBeenCalledWith(ORG, AJUSTES, 'dueno-org-cajero')
  })

  it('🔴 la consulta de dueño mira ESTA org, la fila activa, el rol OWNER y la persona activa', async () => {
    await guardarPor(`${BASE}/org-tpv-defaults`, 'dueno-suc')

    expect(prismaMock.staffOrganization.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { staffId: 'dueno-suc', organizationId: ORG, role: 'OWNER', isActive: true, leftAt: null, staff: { active: true } },
      }),
    )
  })
})

/**
 * Ronda 2 (17-oct): el mismo hueco sobre el MISMO dato. `org-attendance-config` escribe la fila
 * `OrganizationAttendanceConfig` (checador, cobro en efectivo/tarjeta, escáner, cambaceo — y su `settings` es el JSON
 * de TPV de arriba, que las terminales heredan) y su DELETE la borra entera. Las dos puertas se la dejaban al dueño
 * de UNA tienda. Ahora: la misma regla estrecha. Leer (GET) no cambia.
 */
describe('PUT/DELETE org-attendance-config — sólo el dueño de la organización (las dos puertas)', () => {
  const CUERPO = { attendanceTracking: true, enableCardPayments: false, registrarComida: true }
  const MENSAJE =
    'Sólo el dueño del negocio puede cambiar la configuración de checador y terminales de todas las sucursales. Pídeselo al dueño.'
  const ORG_BASE = `/dashboard/organizations/${ORG}`
  const ESCRITURAS = [
    ['PUT por la sucursal', 'put', `${BASE}/org-attendance-config`],
    ['DELETE por la sucursal', 'delete', `${BASE}/org-attendance-config`],
    ['PUT por la organización', 'put', `${ORG_BASE}/org-attendance-config`],
    ['DELETE por la organización', 'delete', `${ORG_BASE}/org-attendance-config`],
  ] as const

  let guardar: jest.SpyInstance
  let borrar: jest.SpyInstance
  let leer: jest.SpyInstance
  beforeEach(() => {
    guardar = jest.spyOn(organizationDashboardService, 'upsertOrgAttendanceConfig').mockResolvedValue({ id: 'cfg-1' } as any)
    borrar = jest.spyOn(organizationDashboardService, 'deleteOrgAttendanceConfig').mockResolvedValue(undefined)
    leer = jest.spyOn(organizationDashboardService, 'getOrgAttendanceConfig').mockResolvedValue({ id: 'cfg-1' } as any)
  })
  afterEach(() => {
    guardar.mockRestore()
    borrar.mockRestore()
    leer.mockRestore()
  })

  function escribir(metodo: 'put' | 'delete', ruta: string, actor: string) {
    const r = request(makeApp())[metodo](ruta).set(como(actor))
    return metodo === 'put' ? r.send(CUERPO) : r
  }

  describe.each(ESCRITURAS)('%s', (_l, metodo, ruta) => {
    it.each([
      ['🔴 el dueño de UNA sucursal que no es dueño de la org', 'dueno-suc'],
      ['🔴 quien fue dueño de la org (fila apagada)', 'ex-dueno-org'],
      ['🔴 el dueño de la org dado de baja (persona inactiva)', 'dueno-org-baja'],
    ])('%s → 403 en español, con código, nada escrito y la negativa en la bitácora', async (_a, actor) => {
      const res = await escribir(metodo, ruta, actor)

      expect(res.status).toBe(403)
      expect(res.body.message).toBe(MENSAJE)
      expect(res.body.code).toBe('ORG_OWNER_REQUIRED')
      expect(guardar).not.toHaveBeenCalled()
      expect(borrar).not.toHaveBeenCalled()
      expect(prismaMock.organizationAttendanceConfig.upsert).not.toHaveBeenCalled()
      expect(prismaMock.organizationAttendanceConfig.deleteMany).not.toHaveBeenCalled()
      expect(bitacora('PERMISSION_DENIED')).toEqual([
        expect.objectContaining({ staffId: actor, organizationId: ORG, entity: 'organization-owner', entityId: 'ORG_ATTENDANCE_CONFIG' }),
      ])
    })

    it.each([
      ['el dueño de la org', 'dueno-org'],
      ['el superadmin de verdad', 'super-1'],
    ])('%s sí escribe, y el servicio recibe quién lo hizo', async (_a, actor) => {
      const res = await escribir(metodo, ruta, actor)

      expect(res.status).toBe(200)
      const sucursal = ruta.startsWith(BASE) ? [VA] : []
      if (metodo === 'put') expect(guardar).toHaveBeenCalledWith(ORG, CUERPO, actor, ...sucursal)
      else expect(borrar).toHaveBeenCalledWith(ORG, actor, ...sucursal)
      expect(bitacora('PERMISSION_DENIED')).toEqual([])
    })
  })

  it.each([
    ['la puerta de la sucursal', `${BASE}/org-attendance-config`],
    ['la puerta de la organización', `${ORG_BASE}/org-attendance-config`],
  ])('leer por %s: la dueña del negocio sí, la de una sucursal no (hz:0817eb11:D2)', async (_l, ruta) => {
    const deUna = await request(makeApp()).get(ruta).set(como('dueno-suc'))
    expect([deUna.status, deUna.body.message]).toEqual([403, 'Sólo el Propietario del negocio puede ver esta información.'])
    expect(leer).not.toHaveBeenCalled()

    expect((await request(makeApp()).get(ruta).set(como('dueno-org'))).status).toBe(200)
    expect(leer).toHaveBeenCalledTimes(1)
  })
})
