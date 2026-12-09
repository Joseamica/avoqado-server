/**
 * Mobile TPV Settings controller — plan-tier info on the venue-settings payload.
 *
 * Context (2026-06): POS apps (iOS + Android) call GET /api/v1/mobile/venues/:venueId/settings
 * at venue-select and need the venue's plan tier to gate UI by plan. The dashboard plan
 * endpoint requires `billing:subscriptions:read`, which POS staff don't have, so the plan
 * info ships here as an ADDITIVE, OPTIONAL `plan` field:
 *
 *   plan: { tier: 'FREE'|'PRO'|'PREMIUM'|'ENTERPRISE', grandfathered: boolean, exempt: boolean }
 *
 * Guarantees under test:
 *   1. tier derives from the active base plan (PLAN_PRO → 'PRO'; none → 'FREE').
 *   2. grandfathered (Venue.seatCapExempt) implies exempt:true (apps skip ALL gating).
 *   3. RESILIENCE: a plan-lookup failure must NEVER break venue-select — the settings
 *      payload is returned WITHOUT the plan field (apps fail open) and the error is logged.
 *   4. Existing fields (terminals/settings/activeTerminalId) are never removed (old apps).
 */

import express, { type NextFunction, type Request, type Response } from 'express'
import request from 'supertest'

import { prismaMock } from '@tests/__helpers__/setup'
import logger from '@/config/logger'
import { getTpvSettings } from '@/services/dashboard/tpv.dashboard.service'

const acknowledgeDisplayModeRequestMock = jest.fn()
const updateLocalDisplayModeMock = jest.fn()

jest.mock('@/services/dashboard/tpv.dashboard.service', () => ({
  getTpvSettings: jest.fn(),
}))

// El orquestador de las huellas del poll se simula: la prueba del controlador no toca la base por él (su sobre se fija en
// pollEnvelope.mobile.controller.test.ts).
const collectPollFingerprintsMock = jest.fn(async (..._a: unknown[]) => ({}))
jest.mock('@/services/customer-display/posPollFingerprints', () => ({
  ...jest.requireActual('@/services/customer-display/posPollFingerprints'),
  collectPollFingerprints: (...a: unknown[]) => collectPollFingerprintsMock(...a),
}))

// La regla del «Menú del aparato» se simula (su prueba vive en deviceMenus.service.test.ts); las constantes y TODO son las reales.
const resolveDeviceMenuFilterMock = jest.fn(async (..._a: unknown[]) => ({ visibleCategoryIds: null, visibleMenuIds: null }) as unknown)
jest.mock('@/services/devices/deviceMenus.service', () => ({
  ...jest.requireActual('@/services/devices/deviceMenus.service'),
  resolveDeviceMenuFilter: (...a: unknown[]) => resolveDeviceMenuFilterMock(...a),
}))

jest.mock('@/services/display-mode-request.service', () => {
  const actual = jest.requireActual('@/services/display-mode-request.service')
  return {
    ...actual,
    acknowledgeDisplayModeRequest: (...args: unknown[]) => acknowledgeDisplayModeRequestMock(...args),
    updateLocalDisplayMode: (...args: unknown[]) => updateLocalDisplayModeMock(...args),
  }
})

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
  requireVenueMembership: (req: Request, res: Response, next: NextFunction) => {
    const allowedVenueIds: string[] = (req as any).authContext?.allowedVenueIds ?? []
    if (!allowedVenueIds.includes(req.params.venueId)) {
      res.status(403).json({ message: 'No tienes acceso a este establecimiento' })
      return
    }
    next()
  },
}))

import { getVenueTpvSettings, getDisplayModeRequest, updateDisplayMode } from '@/controllers/mobile/tpvSettings.mobile.controller'
import { DisplayModeRequestError } from '@/services/display-mode-request.service'
import mobileRoutes from '@/routes/mobile.routes'
import { POLL_TERMINAL_SELECT } from '@/services/customer-display/posPollFingerprints'
import { VERSION_MINIMA_VARIAS_CAJAS } from '@/services/shared/cajaDelAparato'
import { runWithContext } from '@/observability/executionContext'

const venueId = 'venue-123'
const mockedGetTpvSettings = getTpvSettings as jest.MockedFunction<typeof getTpvSettings>

function makeRes(): Response & { __json: any } {
  const res: any = {}
  res.__json = undefined
  res.status = jest.fn(() => res)
  res.json = jest.fn((body: any) => {
    res.__json = body
    return res
  })
  return res
}

function makeReq(deviceUid?: string): Request {
  return {
    params: { venueId },
    headers: deviceUid ? { 'x-device-id': deviceUid } : {},
  } as unknown as Request
}

/** Active PLAN_PRO VenueFeature row as returned by getVenueBaseTier's findMany select. */
const activeProRow = { active: true, suspendedAt: null, endDate: null, feature: { code: 'PLAN_PRO' } }

describe('getVenueTpvSettings (mobile) — plan-tier info', () => {
  beforeEach(() => {
    // No terminals → settings null, no per-terminal settings lookup. Keeps the focus on `plan`.
    prismaMock.terminal.findMany.mockResolvedValue([])
    mockedGetTpvSettings.mockResolvedValue({} as Awaited<ReturnType<typeof getTpvSettings>>)
  })

  it('includes plan.tier "PRO" for a venue with an active PLAN_PRO base plan', async () => {
    prismaMock.venueFeature.findMany.mockResolvedValue([activeProRow])
    prismaMock.venue.findUnique.mockResolvedValue({ seatCapExempt: false, status: 'ACTIVE' })

    const res = makeRes()
    const next = jest.fn() as NextFunction
    await getVenueTpvSettings(makeReq(), res, next)

    expect(next).not.toHaveBeenCalled()
    expect(res.__json.success).toBe(true)
    expect(res.__json.data.plan).toMatchObject({ tier: 'PRO', grandfathered: false, exempt: false })
    expect(res.__json.data.plan).toMatchObject({
      accessSchemaVersion: 1,
      accessObservedAt: expect.any(String),
      commercialPlanTier: null,
      grantedFeatureCodes: expect.arrayContaining(['CHATBOT', 'TABLE_SERVICE', 'PRICE_LABELS']),
    })
    // Existing contract fields are untouched (additive change only)
    expect(res.__json.data.terminals).toEqual([])
    expect(res.__json.data.settings).toBeNull()
    expect(res.__json.data.activeTerminalId).toBeNull()
  })

  it('reports grandfathered:true → exempt:true (and tier FREE when no base plan)', async () => {
    prismaMock.venueFeature.findMany.mockResolvedValue([]) // no active base plan
    prismaMock.venue.findUnique.mockResolvedValue({ seatCapExempt: true, status: 'ACTIVE' })

    const res = makeRes()
    await getVenueTpvSettings(makeReq(), res, jest.fn() as NextFunction)

    expect(res.__json.data.plan).toMatchObject({ tier: 'FREE', grandfathered: true, exempt: true })
  })

  it('reports exempt:true for demo-status venues (TRIAL) even when not grandfathered', async () => {
    prismaMock.venueFeature.findMany.mockResolvedValue([])
    prismaMock.venue.findUnique.mockResolvedValue({ seatCapExempt: false, status: 'TRIAL' })

    const res = makeRes()
    await getVenueTpvSettings(makeReq(), res, jest.fn() as NextFunction)

    expect(res.__json.data.plan).toMatchObject({ tier: 'FREE', grandfathered: false, exempt: true })
  })

  it('still returns the settings payload WITHOUT plan when the plan lookup throws (fail open)', async () => {
    prismaMock.venueFeature.findMany.mockRejectedValue(new Error('db exploded'))
    prismaMock.venue.findUnique.mockRejectedValue(new Error('db exploded'))

    const res = makeRes()
    const next = jest.fn() as NextFunction
    await getVenueTpvSettings(makeReq(), res, next)

    // Venue-select on the POS must survive: 200 payload, no error propagation
    expect(next).not.toHaveBeenCalled()
    expect(res.__json.success).toBe(true)
    expect(res.__json.data).not.toHaveProperty('plan')
    expect(res.__json.data.terminals).toEqual([])
    expect(res.__json.data.settings).toBeNull()
    expect(res.__json.data.activeTerminalId).toBeNull()
    // ...and the failure is observable in logs
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('plan info'), expect.objectContaining({ venueId }))
  })

  it('returns the workspace for the requesting device instead of the first active terminal', async () => {
    prismaMock.venueFeature.findMany.mockResolvedValue([])
    prismaMock.venue.findUnique.mockResolvedValue({ seatCapExempt: false, status: 'ACTIVE' })
    prismaMock.terminal.findMany.mockResolvedValue([
      {
        id: 'terminal-area',
        name: 'Cremería',
        status: 'ACTIVE',
        deviceUid: 'device-area',
        defaultWorkspace: 'AREA_OPERATIONS',
        canIssueAreaTickets: true,
        canCheckoutAreaTickets: false,
        canDeliverAreaTickets: true,
        fulfillmentAreaId: 'area-cremeria',
        config: {},
        configOverrides: {},
      },
      {
        id: 'terminal-checkout',
        name: 'Caja',
        status: 'ACTIVE',
        deviceUid: 'device-checkout',
        defaultWorkspace: 'AREA_OPERATIONS',
        canIssueAreaTickets: false,
        canCheckoutAreaTickets: true,
        canDeliverAreaTickets: false,
        fulfillmentAreaId: null,
        config: {},
        configOverrides: {},
      },
    ] as any)

    const res = makeRes()
    await getVenueTpvSettings(makeReq('device-checkout'), res, jest.fn() as NextFunction)

    expect(mockedGetTpvSettings).toHaveBeenCalledWith('terminal-checkout', { venueId })
    expect(res.__json.data.activeTerminalId).toBe('terminal-checkout')
    expect(res.__json.data.deviceTerminal).toEqual({
      id: 'terminal-checkout',
      defaultWorkspace: 'AREA_OPERATIONS',
      canIssueAreaTickets: false,
      canCheckoutAreaTickets: true,
      canDeliverAreaTickets: false,
      fulfillmentAreaId: null,
      // Sin `type` en la fila simulada no hay tipo de aparato que resolver ⇒ ningún ajuste.
      configurableSettings: [],
      visibleCategoryIds: null,
      visibleMenuIds: null,
      // Varias cajas (Task 9): aditivo; sin ficha de caja, la principal de siempre.
      caja: { id: null, nombre: 'Caja principal', ninguna: false, efectiva: true },
    })
    expect(res.__json.data.terminals[0]).not.toHaveProperty('deviceUid')
    expect(res.__json.data.terminals[0]).not.toHaveProperty('defaultWorkspace')
    expect(res.__json.data.terminals[0]).not.toHaveProperty('canIssueAreaTickets')
  })

  it('returns an INACTIVE POS workspace when its exact device id is making the request', async () => {
    prismaMock.venueFeature.findMany.mockResolvedValue([])
    prismaMock.venue.findUnique.mockResolvedValue({ seatCapExempt: false, status: 'ACTIVE' })
    prismaMock.terminal.findMany.mockResolvedValue([
      {
        id: 'terminal-default',
        name: 'Caja activa',
        status: 'ACTIVE',
        deviceUid: 'device-default',
        defaultWorkspace: 'STANDARD_POS',
        canIssueAreaTickets: false,
        canCheckoutAreaTickets: true,
        canDeliverAreaTickets: false,
        fulfillmentAreaId: null,
        config: {},
        configOverrides: {},
      },
      {
        id: 'terminal-cremeria',
        name: 'Samsung Cremería',
        status: 'INACTIVE',
        deviceUid: 'device-cremeria',
        defaultWorkspace: 'AREA_OPERATIONS',
        canIssueAreaTickets: true,
        canCheckoutAreaTickets: false,
        canDeliverAreaTickets: true,
        fulfillmentAreaId: 'area-cremeria',
        config: {},
        configOverrides: {},
      },
    ] as any)

    const res = makeRes()
    await getVenueTpvSettings(makeReq('device-cremeria'), res, jest.fn() as NextFunction)

    expect(mockedGetTpvSettings).toHaveBeenCalledWith('terminal-cremeria', { venueId })
    expect(res.__json.data.activeTerminalId).toBe('terminal-cremeria')
    expect(res.__json.data.deviceTerminal).toEqual({
      id: 'terminal-cremeria',
      defaultWorkspace: 'AREA_OPERATIONS',
      canIssueAreaTickets: true,
      canCheckoutAreaTickets: false,
      canDeliverAreaTickets: true,
      fulfillmentAreaId: 'area-cremeria',
      // Sin `type` en la fila simulada no hay tipo de aparato que resolver ⇒ ningún ajuste.
      configurableSettings: [],
      visibleCategoryIds: null,
      visibleMenuIds: null,
      // Varias cajas (Task 9): aditivo; sin ficha de caja, la principal de siempre.
      caja: { id: null, nombre: 'Caja principal', ninguna: false, efectiva: true },
    })
  })

  it('varias cajas (vc-r2 #11): una WINDOWS con versionCode 55 y ficha «Barra» recibe la principal con efectiva:false y fichaNombre', async () => {
    const restaurar = VERSION_MINIMA_VARIAS_CAJAS.POS_DESKTOP
    VERSION_MINIMA_VARIAS_CAJAS.POS_DESKTOP = 60
    try {
      prismaMock.venueFeature.findMany.mockResolvedValue([])
      prismaMock.venue.findUnique.mockResolvedValue({ seatCapExempt: false, status: 'ACTIVE' })
      prismaMock.cashRegister.findFirst.mockResolvedValue({ name: 'Barra' })
      prismaMock.terminal.findMany.mockResolvedValue([
        {
          id: 'terminal-pc',
          name: 'PC Barra',
          type: 'POS_DESKTOP',
          status: 'ACTIVE',
          deviceUid: 'device-pc',
          defaultWorkspace: 'STANDARD_POS',
          canIssueAreaTickets: false,
          canCheckoutAreaTickets: true,
          canDeliverAreaTickets: false,
          fulfillmentAreaId: null,
          config: {},
          configOverrides: {},
          cashRegisterId: 'barra',
          sinCaja: false,
        },
      ] as any)

      const res = makeRes()
      await runWithContext({ correlationId: 'c', source: 'http', entrypoint: 'GET x', cliente: { versionCode: 55 } } as any, () =>
        getVenueTpvSettings(makeReq('device-pc'), res, jest.fn() as NextFunction),
      )

      expect(res.__json.data.deviceTerminal.caja).toEqual({
        id: null,
        nombre: 'Caja principal',
        ninguna: false,
        efectiva: false,
        fichaNombre: 'Barra',
      })
      // La ficha de caja no se filtra a la lista de terminales.
      expect(res.__json.data.terminals[0]).not.toHaveProperty('cashRegisterId')
      expect(res.__json.data.terminals[0]).not.toHaveProperty('sinCaja')
    } finally {
      VERSION_MINIMA_VARIAS_CAJAS.POS_DESKTOP = restaurar
    }
  })

  it('keeps the legacy first-active behavior when the client sends no device id', async () => {
    prismaMock.venueFeature.findMany.mockResolvedValue([])
    prismaMock.venue.findUnique.mockResolvedValue({ seatCapExempt: false, status: 'ACTIVE' })
    prismaMock.terminal.findMany.mockResolvedValue([
      {
        id: 'terminal-legacy',
        name: 'Legacy',
        status: 'ACTIVE',
        deviceUid: 'some-device',
        defaultWorkspace: 'STANDARD_POS',
        canIssueAreaTickets: false,
        canCheckoutAreaTickets: false,
        canDeliverAreaTickets: false,
        fulfillmentAreaId: null,
        config: {},
        configOverrides: {},
      },
    ] as any)

    const res = makeRes()
    await getVenueTpvSettings(makeReq(), res, jest.fn() as NextFunction)

    expect(mockedGetTpvSettings).toHaveBeenCalledWith('terminal-legacy', { venueId })
    expect(res.__json.data.activeTerminalId).toBe('terminal-legacy')
    expect(res.__json.data.deviceTerminal).toBeNull()
  })
})

describe('getVenueTpvSettings (mobile) — receiptInfo (encabezado del ticket impreso)', () => {
  /** Distingue la consulta del encabezado del ticket de la del plan (grandfather):
   *  ambas pasan por `prisma.venue.findUnique`, pero solo la del ticket pide
   *  `fiscalEmisors`. */
  function mockVenueLookups(receiptVenue: unknown) {
    prismaMock.venue.findUnique.mockImplementation(((args: { select?: Record<string, unknown> }) => {
      if (args?.select?.fiscalEmisors) {
        return receiptVenue instanceof Error ? Promise.reject(receiptVenue) : Promise.resolve(receiptVenue)
      }
      return Promise.resolve({ seatCapExempt: false, status: 'ACTIVE' })
    }) as any)
  }

  beforeEach(() => {
    prismaMock.terminal.findMany.mockResolvedValue([])
    mockedGetTpvSettings.mockResolvedValue({} as Awaited<ReturnType<typeof getTpvSettings>>)
    prismaMock.venueFeature.findMany.mockResolvedValue([])
  })

  it('returns venue identity + first fiscal emisor for the printed receipt header', async () => {
    mockVenueLookups({
      name: 'Testarudo Cafe',
      logo: 'https://cdn.avoqado.io/testarudo/logo.png',
      phone: '5512345678',
      address: 'Napoles 47',
      city: 'Cuauhtemoc',
      state: 'Ciudad de Mexico',
      zipCode: '06600',
      fiscalEmisors: [{ legalName: 'TESTARUDO CAFE S.A.P.I. DE C.V.', rfc: 'TCA2501231A6', lugarExpedicion: '06600' }],
    })

    const res = makeRes()
    await getVenueTpvSettings(makeReq(), res, jest.fn() as NextFunction)

    expect(res.__json.success).toBe(true)
    expect(res.__json.data.receiptInfo).toMatchObject({
      name: 'Testarudo Cafe',
      logoUrl: 'https://cdn.avoqado.io/testarudo/logo.png',
      phone: '5512345678',
      address: 'Napoles 47',
      city: 'Cuauhtemoc',
      state: 'Ciudad de Mexico',
      zipCode: '06600',
      legalName: 'TESTARUDO CAFE S.A.P.I. DE C.V.',
      rfc: 'TCA2501231A6',
      lugarExpedicion: '06600',
    })
  })

  it('🔴 fase 1: además de los campos de siempre, llegan los emisores por venta y el diseño', async () => {
    // El constructor tiene sus propias pruebas; ésta demuestra el CABLEADO: que lo nuevo
    // atraviesa el controlador y sale en la respuesta HTTP.
    mockVenueLookups({
      name: 'Testarudo Cafe',
      logo: null,
      phone: null,
      address: null,
      city: null,
      state: null,
      zipCode: null,
      rfc: 'VIE900101AAA',
      legalName: 'VIEJO SA',
      fiscalEmisors: [
        { id: 'emA', legalName: 'A SA', rfc: 'AAA010101AAA', lugarExpedicion: '06600', merchantConfigs: [{ merchantAccountId: 'maA' }] },
        { id: 'emB', legalName: 'B SA', rfc: 'BBB020202BBB', lugarExpedicion: '06700', merchantConfigs: [{ merchantAccountId: 'maB' }] },
      ],
    })

    const res = makeRes()
    await getVenueTpvSettings(makeReq(), res, jest.fn() as NextFunction)

    const info = res.__json.data.receiptInfo
    // Lo de siempre: el emisor PRINCIPAL, sin cambiar de nombre ni de valor.
    expect(info.rfc).toBe('AAA010101AAA')
    // Lo nuevo: todos los emisores con sus cuentas, para elegir el de la venta.
    expect(info.fiscalEmisors).toHaveLength(2)
    expect(info.fiscalEmisors[1].merchantAccountIds).toEqual(['maB'])
    expect(info.principalEmisorId).toBe('emA')
    // Y las columnas legacy de Venue, que son la tercera fuente del RFC.
    expect(info.legacy).toEqual({ rfc: 'VIE900101AAA', legalName: 'VIEJO SA' })
    // El diseño del ticket viaja con su revisión: sin fila, la canónica y revision 0.
    expect(res.__json.data.receiptLayout).toMatchObject({ schemaVersion: 1, revision: 0 })
    expect(Array.isArray(res.__json.data.receiptLayout.blocks)).toBe(true)
  })

  it('queries the emisores por (createdAt, id) — orden TOTAL: el primero es el principal — shape of the query', async () => {
    // El mock contesta lo que sea; esta prueba fija la FORMA de la consulta,
    // que es lo que un mock deja pasar gratis.
    mockVenueLookups({ name: 'X', fiscalEmisors: [] })

    await getVenueTpvSettings(makeReq(), makeRes(), jest.fn() as NextFunction)

    expect(prismaMock.venue.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: venueId },
        select: expect.objectContaining({
          // 🔴 Cambió a propósito (fase 1 del diseñador de tickets): ya no basta el emisor
          // principal — la app tiene que poder elegir el de la VENTA, así que viajan TODOS
          // con sus cuentas de cobro y SIN `take: 1`. El `orderBy` se conserva porque es
          // justo lo que define cuál es el principal.
          fiscalEmisors: {
            // 🔴 Orden TOTAL (E3/F3 de la 5ª ronda): a igual fecha decide el id; antes Postgres elegía el principal.
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            select: {
              id: true,
              legalName: true,
              rfc: true,
              lugarExpedicion: true,
              regimenFiscal: true, // hz:41d22374:D3: el régimen va debajo del RFC
              merchantConfigs: { orderBy: [{ merchantAccountId: 'asc' }, { id: 'asc' }], select: { merchantAccountId: true } },
            },
          },
        }),
      }),
    )
  })

  it('venue without fiscal emisor → fiscal fields null, venue identity still present', async () => {
    mockVenueLookups({
      name: 'Sin Factura',
      logo: null,
      phone: null,
      address: 'Calle 1',
      city: null,
      state: null,
      zipCode: null,
      fiscalEmisors: [],
    })

    const res = makeRes()
    await getVenueTpvSettings(makeReq(), res, jest.fn() as NextFunction)

    expect(res.__json.data.receiptInfo).toMatchObject({
      name: 'Sin Factura',
      logoUrl: null,
      phone: null,
      address: 'Calle 1',
      city: null,
      state: null,
      zipCode: null,
      legalName: null,
      rfc: null,
      lugarExpedicion: null,
    })
  })

  it('still returns the settings payload WITHOUT receiptInfo when the lookup throws (fail open)', async () => {
    mockVenueLookups(new Error('db exploded'))

    const res = makeRes()
    const next = jest.fn() as NextFunction
    await getVenueTpvSettings(makeReq(), res, next)

    expect(next).not.toHaveBeenCalled()
    expect(res.__json.success).toBe(true)
    expect(res.__json.data).not.toHaveProperty('receiptInfo')
    expect(res.__json.data.terminals).toEqual([])
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('encabezado del ticket'), expect.objectContaining({ venueId }))
  })
})

describe('mobile display-mode delivery and compatible ACK', () => {
  const terminalId = 'terminal-display-1'
  const deviceUid = 'device-display-1'
  const requestedAt = new Date(Date.now() - 60_000).toISOString()
  const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString()
  const pendingRequest = {
    requestId: 'request-display-1',
    desiredInverted: true,
    status: 'PENDING',
    requestedAt,
    requestedBy: 'staff-1',
    expiresAt,
  }

  function routeAuthHeaders(allowedVenueIds: string[] = [venueId]): Record<string, string> {
    return {
      'x-test-auth-context': JSON.stringify({ userId: 'staff-1', venueId, allowedVenueIds }),
      'x-device-id': `  ${deviceUid}  `,
    }
  }

  function makeRouteApp() {
    const app = express()
    app.use(express.json())
    app.use('/api/v1/mobile', mobileRoutes)
    app.use((error: any, _req: Request, res: Response, _next: NextFunction) => {
      res.status(error.statusCode ?? 500).json({
        message: error.message,
        ...(error.code ? { code: error.code } : {}),
        ...(error.details !== undefined ? { details: error.details } : {}),
      })
    })
    return app
  }

  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.terminal.findFirst.mockResolvedValue({
      id: terminalId,
      customerDisplayRequest: pendingRequest,
      customerDisplayRequestExpiresAt: new Date(expiresAt),
    })
    updateLocalDisplayModeMock.mockResolvedValue({
      mutated: true,
      version: 0,
      request: null,
      customerDisplayInverted: true,
      previousCustomerDisplayInverted: false,
    })
    acknowledgeDisplayModeRequestMock.mockResolvedValue({
      mutated: true,
      version: 1,
      request: { ...pendingRequest, status: 'APPLIED', resolvedAt: new Date().toISOString() },
      customerDisplayInverted: true,
    })
  })

  it('GET binds only by normalized X-Device-ID + venue + POS (ANDROID or WINDOWS) and returns the server terminal id', async () => {
    const response = await request(makeRouteApp()).get(`/api/v1/mobile/venues/${venueId}/display-mode-request`).set(routeAuthHeaders())

    expect(response.status).toBe(200)
    expect(prismaMock.terminal.findFirst).toHaveBeenCalledWith({
      where: { venueId, deviceUid, type: { in: ['POS_ANDROID', 'POS_DESKTOP'] } },
      select: POLL_TERMINAL_SELECT,
    })
    expect(response.body.data.terminalId).toBe(terminalId)
    expect(response.body.data.request).toEqual({
      requestId: pendingRequest.requestId,
      desiredInverted: true,
      requestedAt,
      expiresAt,
    })
    expect(response.body.data.capabilities).toEqual({ customerDisplayDesign: 2 })
  })

  it.each([
    { customerDisplayRequest: null, customerDisplayRequestExpiresAt: null },
    {
      customerDisplayRequest: { ...pendingRequest, status: 'APPLIED' },
      customerDisplayRequestExpiresAt: new Date(expiresAt),
    },
    {
      customerDisplayRequest: { ...pendingRequest, expiresAt: new Date(Date.now() - 1_000).toISOString() },
      customerDisplayRequestExpiresAt: new Date(Date.now() - 1_000),
    },
  ])('GET returns request:null without mutating non-deliverable state %#', async stored => {
    prismaMock.terminal.findFirst.mockResolvedValue({ id: terminalId, ...stored })

    const response = await request(makeRouteApp()).get(`/api/v1/mobile/venues/${venueId}/display-mode-request`).set(routeAuthHeaders())

    expect(response.status).toBe(200)
    expect(response.body.data).toMatchObject({ terminalId, request: null })
    expect(response.body.data).toHaveProperty('capabilityReport')
    expect(prismaMock.terminal.update).not.toHaveBeenCalled()
    expect(prismaMock.terminal.updateMany).not.toHaveBeenCalled()
  })

  it('GET rejects missing device identity and another venue before reading requests', async () => {
    const missingDevice = await request(makeRouteApp())
      .get(`/api/v1/mobile/venues/${venueId}/display-mode-request`)
      .set({ 'x-test-auth-context': routeAuthHeaders()['x-test-auth-context'] })
    expect(missingDevice.status).toBe(400)
    expect(missingDevice.body).toMatchObject({ code: 'DEVICE_ID_REQUIRED' })

    const wrongVenue = await request(makeRouteApp())
      .get(`/api/v1/mobile/venues/${venueId}/display-mode-request`)
      .set(routeAuthHeaders(['venue-elsewhere']))
    expect(wrongVenue.status).toBe(403)
    expect(prismaMock.terminal.findFirst).not.toHaveBeenCalled()
  })

  it('GET returns a stable 404 when no POS Android matches the exact device binding', async () => {
    prismaMock.terminal.findFirst.mockResolvedValue(null)

    const response = await request(makeRouteApp()).get(`/api/v1/mobile/venues/${venueId}/display-mode-request`).set(routeAuthHeaders())

    expect(response.status).toBe(404)
    expect(response.body).toMatchObject({ code: 'DEVICE_NOT_FOUND' })
  })

  it('preserves the legacy PATCH body/status/response and performs the exact technical binding inside the service', async () => {
    const response = await request(makeRouteApp())
      .patch(`/api/v1/mobile/venues/${venueId}/terminals/${terminalId}/display-mode`)
      .set(routeAuthHeaders())
      .send({ customerDisplayInverted: true })

    expect(response.status).toBe(200)
    expect(response.body).toEqual({ success: true, data: { id: terminalId, customerDisplayInverted: true } })
    expect(updateLocalDisplayModeMock).toHaveBeenCalledWith({
      venueId,
      terminalId,
      confirmedInverted: true,
      binding: { deviceUid, type: 'POS_ANDROID' },
    })
    expect(acknowledgeDisplayModeRequestMock).not.toHaveBeenCalled()
  })

  it('accepts an APPLIED v1 ACK without capability gating and uses server-bound route identity', async () => {
    const response = await request(makeRouteApp())
      .patch(`/api/v1/mobile/venues/${venueId}/terminals/${terminalId}/display-mode`)
      .set(routeAuthHeaders())
      .send({ customerDisplayInverted: true, requestId: pendingRequest.requestId, outcome: 'APPLIED' })

    expect(response.status).toBe(200)
    expect(acknowledgeDisplayModeRequestMock).toHaveBeenCalledWith({
      venueId,
      terminalId,
      requestId: pendingRequest.requestId,
      outcome: 'APPLIED',
      confirmedInverted: true,
      binding: { deviceUid, type: 'POS_ANDROID' },
    })
    expect(prismaMock.terminal.findFirst).not.toHaveBeenCalled()
  })

  it('accepts coherent REJECTED/LOCAL_OVERRIDE and rejects malformed or extra ACK fields', async () => {
    const accepted = await request(makeRouteApp())
      .patch(`/api/v1/mobile/venues/${venueId}/terminals/${terminalId}/display-mode`)
      .set(routeAuthHeaders())
      .send({
        customerDisplayInverted: false,
        requestId: pendingRequest.requestId,
        outcome: 'REJECTED',
        resultCode: 'LOCAL_OVERRIDE',
      })
    expect(accepted.status).toBe(200)
    expect(acknowledgeDisplayModeRequestMock).toHaveBeenCalledWith({
      venueId,
      terminalId,
      requestId: pendingRequest.requestId,
      outcome: 'REJECTED',
      resultCode: 'LOCAL_OVERRIDE',
      confirmedInverted: false,
      binding: { deviceUid, type: 'POS_ANDROID' },
    })

    const missingResult = await request(makeRouteApp())
      .patch(`/api/v1/mobile/venues/${venueId}/terminals/${terminalId}/display-mode`)
      .set(routeAuthHeaders())
      .send({ customerDisplayInverted: false, requestId: pendingRequest.requestId, outcome: 'REJECTED' })
    expect(missingResult.status).toBe(400)

    const extra = await request(makeRouteApp())
      .patch(`/api/v1/mobile/venues/${venueId}/terminals/${terminalId}/display-mode`)
      .set(routeAuthHeaders())
      .send({ customerDisplayInverted: true, unexpected: true })
    expect(extra.status).toBe(400)
  })

  it('maps a binding loss to stable 403 and a superseded ACK to stable 409', async () => {
    updateLocalDisplayModeMock.mockRejectedValueOnce(
      Object.assign(new Error('El dispositivo no corresponde a esta terminal.'), {
        statusCode: 403,
        code: 'DEVICE_BINDING_MISMATCH',
      }),
    )
    const mismatch = await request(makeRouteApp())
      .patch(`/api/v1/mobile/venues/${venueId}/terminals/${terminalId}/display-mode`)
      .set(routeAuthHeaders())
      .send({ customerDisplayInverted: true })
    expect(mismatch.status).toBe(403)
    expect(mismatch.body).toMatchObject({ code: 'DEVICE_BINDING_MISMATCH' })

    acknowledgeDisplayModeRequestMock.mockRejectedValueOnce(
      new DisplayModeRequestError('DEVICE_REQUEST_SUPERSEDED', 'La solicitud cambió; el valor físico sí fue registrado.'),
    )
    const superseded = await request(makeRouteApp())
      .patch(`/api/v1/mobile/venues/${venueId}/terminals/${terminalId}/display-mode`)
      .set(routeAuthHeaders())
      .send({ customerDisplayInverted: true, requestId: pendingRequest.requestId, outcome: 'APPLIED' })
    expect(superseded.status).toBe(409)
    expect(superseded.body).toMatchObject({ code: 'DEVICE_REQUEST_SUPERSEDED' })
  })
})

describe('getVenueTpvSettings (mobile) — la lectura de ajustes queda acotada al venue', () => {
  // 🔴 Auditoría de Codex (2026-09-16, C3): el controlador encuentra la terminal en la lista del
  // venue, pero luego leía sus ajustes SÓLO por id. Si la terminal se reasigna entre las dos
  // lecturas, la segunda devolvería la configuración del negocio nuevo.
  it('pide los ajustes de la terminal del aparato con el venue de la ruta', async () => {
    prismaMock.terminal.findMany.mockResolvedValue([
      { id: 'term-device', status: 'ACTIVE', deviceUid: 'device-1', name: 'Caja 1', type: 'POS_ANDROID' },
    ])
    prismaMock.venueFeature.findMany.mockResolvedValue([])
    prismaMock.venue.findUnique.mockResolvedValue({ seatCapExempt: false, status: 'ACTIVE' })
    mockedGetTpvSettings.mockResolvedValue({} as Awaited<ReturnType<typeof getTpvSettings>>)

    const res = makeRes()
    await getVenueTpvSettings(makeReq('device-1'), res, jest.fn() as NextFunction)

    expect(res.__json.success).toBe(true)
    expect(mockedGetTpvSettings).toHaveBeenCalledWith('term-device', { venueId })
  })
})

describe('getVenueTpvSettings (mobile) — qué ajustes puede cambiar ESTE aparato', () => {
  beforeEach(() => {
    prismaMock.venueFeature.findMany.mockResolvedValue([])
    prismaMock.venue.findUnique.mockResolvedValue({ seatCapExempt: false, status: 'ACTIVE' })
    mockedGetTpvSettings.mockResolvedValue({} as Awaited<ReturnType<typeof getTpvSettings>>)
  })

  /**
   * La lista viaja del servidor a la app para que Android/iOS NO la lleven codificada: si mañana un
   * tipo de aparato gana o pierde un ajuste, no hace falta publicar un APK.
   */
  it.each([
    ['POS_ANDROID', ['showReviewScreen', 'showTipScreen', 'tipSuggestions', 'screenLockEnabled', 'screenLockMinutes']],
    ['POS_IOS', ['showReviewScreen', 'showTipScreen', 'tipSuggestions']],
    ['KDS', []],
  ] as const)('una ficha %s recibe exactamente sus ajustes configurables', async (type, expected) => {
    prismaMock.terminal.findMany.mockResolvedValue([
      { id: 'terminal-1', name: 'Tablet', status: 'ACTIVE', type, deviceUid: 'device-1', config: {}, configOverrides: {} },
    ] as any)

    const res = makeRes()
    await getVenueTpvSettings(makeReq('device-1'), res, jest.fn() as NextFunction)

    expect(res.__json.data.deviceTerminal.configurableSettings).toEqual(expected)
    // El campo es interno del aparato: no se filtra a la lista pública de terminales.
    expect(res.__json.data.terminals[0]).not.toHaveProperty('configurableSettings')
  })

  it('una terminal de COBRO conserva su catálogo completo (la app del TPV no se toca)', async () => {
    prismaMock.terminal.findMany.mockResolvedValue([
      { id: 'pax-1', name: 'PAX', status: 'ACTIVE', type: 'TPV_ANDROID', deviceUid: 'device-pax', config: {}, configOverrides: {} },
    ] as any)

    const res = makeRes()
    await getVenueTpvSettings(makeReq('device-pax'), res, jest.fn() as NextFunction)

    expect(res.__json.data.deviceTerminal.configurableSettings).toEqual(
      expect.arrayContaining(['showReviewScreen', 'showTipScreen', 'kioskModeEnabled', 'requirePinLogin']),
    )
  })
})

describe('getVenueTpvSettings (mobile) — Menú del aparato', () => {
  const posRow = (type: string) =>
    [
      {
        id: 'terminal-pos',
        name: 'Caja',
        status: 'ACTIVE',
        type,
        deviceUid: 'device-pos',
        defaultWorkspace: 'STANDARD_POS',
        canIssueAreaTickets: false,
        canCheckoutAreaTickets: true,
        canDeliverAreaTickets: false,
        fulfillmentAreaId: null,
        config: {},
        configOverrides: {},
      },
    ] as any

  beforeEach(() => {
    resolveDeviceMenuFilterMock.mockClear()
    prismaMock.venueFeature.findMany.mockResolvedValue([])
    prismaMock.venue.findUnique.mockResolvedValue({ seatCapExempt: false, status: 'ACTIVE' })
    mockedGetTpvSettings.mockResolvedValue({} as Awaited<ReturnType<typeof getTpvSettings>>)
  })

  it('el aparato POS recibe su filtro', async () => {
    prismaMock.terminal.findMany.mockResolvedValue(posRow('POS_ANDROID'))
    resolveDeviceMenuFilterMock.mockResolvedValue({ visibleCategoryIds: ['c1', 'c2'], visibleMenuIds: ['m1'] })
    const res = makeRes()
    await getVenueTpvSettings(makeReq('device-pos'), res, jest.fn() as NextFunction)
    expect(resolveDeviceMenuFilterMock).toHaveBeenCalledWith(venueId, 'terminal-pos')
    expect(res.__json.data.deviceTerminal).toMatchObject({ visibleCategoryIds: ['c1', 'c2'], visibleMenuIds: ['m1'] })
  })

  it('una TPV recibe null en los dos y no se resuelve la regla', async () => {
    prismaMock.terminal.findMany.mockResolvedValue(posRow('TPV_ANDROID'))
    const res = makeRes()
    await getVenueTpvSettings(makeReq('device-pos'), res, jest.fn() as NextFunction)
    expect(resolveDeviceMenuFilterMock).not.toHaveBeenCalled()
    expect(res.__json.data.deviceTerminal).toMatchObject({ visibleCategoryIds: null, visibleMenuIds: null })
  })

  it('si la regla falla, /settings responde 200 con null en los dos y deja un aviso', async () => {
    prismaMock.terminal.findMany.mockResolvedValue(posRow('POS_ANDROID'))
    resolveDeviceMenuFilterMock.mockRejectedValueOnce(new Error('bd caída'))
    const res = makeRes()
    const next = jest.fn() as NextFunction
    await getVenueTpvSettings(makeReq('device-pos'), res, next)
    expect(next).not.toHaveBeenCalled()
    expect(res.__json.success).toBe(true)
    expect(res.__json.data.deviceTerminal).toMatchObject({ visibleCategoryIds: null, visibleMenuIds: null })
    expect(logger.warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ venueId, terminalId: 'terminal-pos' }))
  })

  it('sin X-Device-ID no hay deviceTerminal, como hoy', async () => {
    prismaMock.terminal.findMany.mockResolvedValue(posRow('POS_ANDROID'))
    const res = makeRes()
    await getVenueTpvSettings(makeReq(), res, jest.fn() as NextFunction)
    expect(resolveDeviceMenuFilterMock).not.toHaveBeenCalled()
    expect(res.__json.data.deviceTerminal).toBeNull()
  })
})

describe('el sondeo guarda el reporte de dibujo del POS de Windows (hz:a5fa2439:D1)', () => {
  const VENUE_A = 'venue-a'
  const VENUE_B = 'venue-b'
  const URL_DE = (v: string) => `/api/v1/mobile/venues/${v}/display-mode-request`
  const REPORTE = 'v=1;proc=3fa9c1d2;rev=2;api=SOFTWARE_FAST;paint=712;perf=LIGHT;set=FAST;cpu=Intel(R) i5;cores=4;ram=7.9;screen=1920x1080'
  const auth = {
    'x-test-auth-context': JSON.stringify({ userId: 'staff-1', venueId: VENUE_A, allowedVenueIds: [VENUE_A, VENUE_B] }),
    'x-device-id': 'pc-1',
  }
  // La ficha EXACTA de cada sucursal: el mismo aparato tiene una en A y otra en B.
  const fichaDe = (v: string) => ({
    id: v === VENUE_A ? 'terminal-de-a' : 'terminal-de-b',
    customerDisplayRequest: null,
    customerDisplayRequestExpiresAt: null,
  })
  const app = () => {
    const a = express()
    a.use(express.json())
    a.use('/api/v1/mobile', mobileRoutes)
    a.use((e: any, _q: Request, s: Response, _n: NextFunction) => s.status(e.statusCode ?? 500).json({ code: e.code, message: e.message }))
    return a
  }
  const vaciar = () => new Promise(r => setImmediate(r))
  const sentencias = () =>
    prismaMock.$executeRaw.mock.calls.map(([q]: any[]) => q).filter((q: any) => typeof q?.sql === 'string') as Array<{
      sql: string
      values: unknown[]
    }>

  // El cuerpo de HOY, fijo: el reporte no le agrega ni le quita nada.
  const cuerpoDeHoy = (terminalId: string) => ({
    data: {
      terminalId,
      request: null,
      fingerprints: {},
      capabilities: { customerDisplayDesign: 2 },
      capabilityReport: { requested: true },
    },
  })

  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.terminal.findFirst.mockImplementation((args: any) => Promise.resolve(fichaDe(args.where.venueId)))
    prismaMock.$transaction.mockImplementation((cb: any) => cb(prismaMock))
    prismaMock.$executeRaw.mockResolvedValue(1)
  })

  it('con y sin la cabecera la respuesta es idéntica a la de hoy', async () => {
    const sinCabecera = await request(app()).get(URL_DE(VENUE_A)).set(auth)
    const conCabecera = await request(app()).get(URL_DE(VENUE_A)).set(auth).set('x-device-diagnostics', REPORTE)
    await vaciar()

    expect(sinCabecera.status).toBe(200)
    expect(conCabecera.status).toBe(200)
    expect(sinCabecera.body).toEqual(cuerpoDeHoy('terminal-de-a'))
    expect(conCabecera.body).toEqual(sinCabecera.body)
    expect(sentencias()).toHaveLength(1) // sólo el sondeo con cabecera escribe
  })

  it('la respuesta se envía ANTES de que termine la escritura (con la escritura retenida, ya llegó)', async () => {
    let soltar!: (v: unknown) => void
    prismaMock.$transaction.mockImplementationOnce(() => new Promise(r => (soltar = r)))

    const r = await request(app()).get(URL_DE(VENUE_A)).set(auth).set('x-device-diagnostics', REPORTE)

    expect(r.status).toBe(200)
    expect(r.body).toEqual(cuerpoDeHoy('terminal-de-a'))
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1) // la escritura empezó y sigue retenida
    soltar(1)
    await vaciar()
  })

  it.each([
    ['la cabecera dos veces', [REPORTE, REPORTE]],
    ['ñ§;;;', 'ñ§;;;'],
    ['5 000 caracteres', `${REPORTE};x=${'a'.repeat(5_000)}`],
  ])('con %s ⇒ 200, mismo cuerpo y sin escritura', async (_caso, valor) => {
    const r = await request(app())
      .get(URL_DE(VENUE_A))
      .set(auth)
      .set('x-device-diagnostics', valor as any)
    await vaciar()

    expect(r.status).toBe(200)
    expect(r.body).toEqual(cuerpoDeHoy('terminal-de-a'))
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })

  it('el sondeo a la sucursal B guarda el reporte en la ficha de B, no en la de A', async () => {
    const r = await request(app()).get(URL_DE(VENUE_B)).set(auth).set('x-device-diagnostics', REPORTE)
    await vaciar()

    expect(r.body.data.terminalId).toBe('terminal-de-b')
    const [escritura] = sentencias()
    expect(escritura.values).toContain('terminal-de-b')
    expect(escritura.values).not.toContain('terminal-de-a')
  })

  it('el reporte no toca lastHeartbeat ni escribe la ficha por el modelo', async () => {
    await request(app()).get(URL_DE(VENUE_A)).set(auth).set('x-device-diagnostics', REPORTE)
    await vaciar()

    const [escritura] = sentencias()
    expect(escritura.sql).not.toMatch(/lastHeartbeat/)
    expect(prismaMock.terminal.update).not.toHaveBeenCalled()
    expect(prismaMock.terminal.updateMany).not.toHaveBeenCalled()
  })

  it('si guardar falla, el sondeo ya respondió 200 y no pasa el error a next', async () => {
    prismaMock.$transaction.mockRejectedValueOnce(new Error('lock timeout'))
    const r = await request(app()).get(URL_DE(VENUE_A)).set(auth).set('x-device-diagnostics', REPORTE)
    await vaciar()

    expect(r.status).toBe(200)
    expect(r.body).toEqual(cuerpoDeHoy('terminal-de-a'))
  })
})
