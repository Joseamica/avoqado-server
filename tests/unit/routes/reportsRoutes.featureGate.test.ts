/**
 * Plan-tier gating on /api/v1/dashboard/reports — mounts the REAL reports router with the
 * REAL checkFeatureAccess middleware and REAL clampSalesSummaryRangeToToday, mocking only
 * auth (context injector), checkPermission (passthrough), prisma, and the report controllers.
 *
 * Coverage:
 *   - sales-by-item: fully Pro-gated (ADVANCED_REPORTS) → Free 403 / Pro 200.
 *   - refunds: fully Pro-gated → Free 403.
 *   - sales-summary: NOT 403'd for Free — clamped to "today" in venue timezone:
 *       Free + multi-day range  → 403 code PLAN_LIMIT_RANGE (Spanish message)
 *       Free + today            → 200 (controller reached)
 *       Pro / grandfathered / demo + multi-day → 200 (any range)
 *   - pay-later-aging: deliberately ungated → Free 200.
 */

import express from 'express'
import type { Server } from 'http'
import request from 'supertest'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    hybridContract: { groupBy: jest.fn().mockResolvedValue([]) }, // planDelNegocio: sin contratos de plan
    capabilityGrant: { findFirst: jest.fn().mockResolvedValue(null), groupBy: jest.fn().mockResolvedValue([]) },
    // staffVenue powers the SUPERADMIN bypass in checkFeatureAccess (requestIsSuperAdmin).
    // Without it, prisma.staffVenue is undefined → the gate throws → catch returns 500.
    staffVenue: { findFirst: jest.fn() },
    venue: { findUnique: jest.fn() },
    venueFeature: { findFirst: jest.fn(), findMany: jest.fn() },
  },
}))
// Planes editables F2 (Task 10): los portones leen las versiones publicadas; esta suite prueba la regla con la v1.
jest.mock('@/services/access/repartosDeLaOferta', () => ({
  __esModule: true,
  repartosPublicados: async () => jest.requireActual('@/services/access/repartoDePlanes').REPARTOS_V1,
  olvidarRepartos: () => undefined,
}))

jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

// Permission gate is not under test — passthrough, but KEEP the real resolveRequestVenueId
// (used by both checkFeatureAccess and the clamp middleware).
jest.mock('@/middlewares/checkPermission.middleware', () => ({
  ...jest.requireActual('@/middlewares/checkPermission.middleware'),
  checkPermission: () => (_req: any, _res: any, next: any) => next(),
}))

// Report controllers are not under test — each returns 200 with a marker.
jest.mock('@/controllers/dashboard/reports.dashboard.controller', () => ({
  payLaterAgingReport: (_req: any, res: any) => res.json({ report: 'pay-later-aging' }),
}))
jest.mock('@/controllers/dashboard/sales-summary.dashboard.controller', () => ({
  salesSummaryReport: (_req: any, res: any) => res.json({ report: 'sales-summary' }),
  salesSummaryExport: (_req: any, res: any) => res.json({ report: 'sales-summary-export' }),
}))
jest.mock('@/controllers/dashboard/sales-by-item.dashboard.controller', () => ({
  salesByItemReport: (_req: any, res: any) => res.json({ report: 'sales-by-item' }),
}))
jest.mock('@/controllers/dashboard/refunds.dashboard.controller', () => ({
  refundsReport: (_req: any, res: any) => res.json({ report: 'refunds' }),
}))

import prisma from '@/utils/prismaClient'
import reportsRoutes from '@/routes/dashboard/reports.routes'

const staffVenueFindFirst = (prisma as any).staffVenue.findFirst as jest.Mock
const venueFindUnique = (prisma as any).venue.findUnique as jest.Mock
const vfFindFirst = (prisma as any).venueFeature.findFirst as jest.Mock
const vfFindMany = (prisma as any).venueFeature.findMany as jest.Mock

const VENUE_ID = 'venue_rep_1'
const TZ = 'America/Mexico_City'

function createApp() {
  const app = express()
  // Stand-in for authenticateTokenMiddleware (dashboard.routes.ts mounts it before reportsRoutes).
  app.use((req: any, _res, next) => {
    req.authContext = { userId: 'user_1', venueId: VENUE_ID, orgId: 'org_1', role: 'OWNER' }
    next()
  })
  app.use('/api/v1/dashboard/reports', reportsRoutes)
  return app
}

/** Venue mock rows — the same findUnique serves the exemption check (seatCapExempt+status) and the timezone fetch. */
const FREE_ACTIVE_VENUE = { seatCapExempt: false, status: 'ACTIVE', timezone: TZ }
const GRANDFATHERED_VENUE = { seatCapExempt: true, status: 'ACTIVE', timezone: TZ }
const DEMO_VENUE = { seatCapExempt: false, status: 'LIVE_DEMO', timezone: TZ }

const PRO_PLAN_ROW = { active: true, suspendedAt: null, endDate: null, feature: { code: 'PLAN_PRO' } }

const now = () => new Date().toISOString()
const daysAgo = (d: number) => new Date(Date.now() - d * 86400000).toISOString()

beforeEach(() => {
  jest.clearAllMocks()
  staffVenueFindFirst.mockResolvedValue(null) // requester is NOT a platform superadmin
  venueFindUnique.mockResolvedValue(FREE_ACTIVE_VENUE)
  vfFindFirst.mockResolvedValue(null) // no own VenueFeature grant
  vfFindMany.mockResolvedValue([]) // no paid base plan (Free)
})

// UN server escuchando para todo el archivo, reusado por cada request.
//
// Por qué no pasarle la *app* a supertest: cuando recibe una app en vez de un server, llama
// `app.listen(0)` en CADA request y lo cierra al terminar la respuesta
// (supertest/lib/test.js:60). Eso es un ciclo de bind/close de un puerto efímero POR REQUEST,
// y ese churn es lo que dejaba estos archivos flaky — el rojo caía en un test al azar y con
// síntoma al azar: "socket hang up", un mock de middleware que "nunca se llamó" porque el
// request no llegó, o un cuelgue hasta el timeout de Jest dejando un TCPSERVERWRAP abierto.
//
// Nada es específico de estas rutas: la app es idéntica en cada llamada y todo el estado por
// test vive en los mocks. Enlazar una vez elimina el churn.
let server: Server

beforeAll(() => {
  server = createApp().listen(0)
})

afterAll(done => {
  server.close(done)
})

describe('?venueId= en un reporte venue-scoped — /full-testing 2026-08-18', () => {
  // El venue de un reporte se indica en la ruta (/venues/:venueId/…) o en el header x-venue-id.
  // Un `?venueId=` de OTRO venue se ignoraba en silencio y el 200 traía datos del venue del
  // token: quien lo mandó cree que ve el venue X y ve el suyo. Ahora es 400 con la instrucción.
  it('otro venue en ?venueId= → 400 con mensaje que dice dónde va el venue', async () => {
    vfFindMany.mockResolvedValue([PRO_PLAN_ROW])
    const res = await request(server)
      .get('/api/v1/dashboard/reports/sales-by-item')
      .query({ startDate: now(), endDate: now(), venueId: 'otro_venue' })
    expect(res.status).toBe(400)
    expect(res.body.message).toMatch(/x-venue-id/)
  })

  it('el mismo venue en ?venueId= no estorba → 200', async () => {
    vfFindMany.mockResolvedValue([PRO_PLAN_ROW])
    const res = await request(server)
      .get('/api/v1/dashboard/reports/sales-by-item')
      .query({ startDate: now(), endDate: now(), venueId: VENUE_ID })
    expect(res.status).toBe(200)
  })
})

describe('GET /reports/sales-by-item — fully Pro-gated (ADVANCED_REPORTS)', () => {
  it('Free venue → 403 ADVANCED_REPORTS', async () => {
    const res = await request(server).get('/api/v1/dashboard/reports/sales-by-item').query({ startDate: now(), endDate: now() })

    expect(res.status).toBe(403)
    expect(res.body.featureCode).toBe('ADVANCED_REPORTS')
    expect(res.body.subscriptionRequired).toBe(true)
  })

  it('PRO venue → 200 (controller reached)', async () => {
    vfFindMany.mockResolvedValue([PRO_PLAN_ROW])

    const res = await request(server).get('/api/v1/dashboard/reports/sales-by-item').query({ startDate: now(), endDate: now() })

    expect(res.status).toBe(200)
    expect(res.body).toEqual({ report: 'sales-by-item' })
  })
})

describe('GET /reports/refunds — fully Pro-gated (ADVANCED_REPORTS)', () => {
  it('Free venue → 403 ADVANCED_REPORTS', async () => {
    const res = await request(server).get('/api/v1/dashboard/reports/refunds').query({ startDate: now(), endDate: now() })

    expect(res.status).toBe(403)
    expect(res.body.featureCode).toBe('ADVANCED_REPORTS')
  })
})

describe('GET /reports/sales-summary — Free gets TODAY only (range clamp, never a blanket 403)', () => {
  it('Free venue + multi-day range → 403 PLAN_LIMIT_RANGE with Spanish message', async () => {
    const res = await request(server)
      .get('/api/v1/dashboard/reports/sales-summary')
      .query({ startDate: daysAgo(7), endDate: now() })

    expect(res.status).toBe(403)
    expect(res.body.code).toBe('PLAN_LIMIT_RANGE')
    expect(res.body.featureCode).toBe('ADVANCED_REPORTS')
    expect(res.body.message).toContain('plan Pro')
  })

  // hz:0a8a6dbd:D4: el mismo pase que ya tiene `checkFeatureAccess` en los otros reportes; el panel le abre el histórico.
  it.each(['/sales-summary', '/sales-summary/export'])('superadmin de Avoqado en un negocio Gratis + 7 días en %s → 200', async ruta => {
    staffVenueFindFirst.mockResolvedValue({ id: 'sv_super' })
    const res = await request(server)
      .get('/api/v1/dashboard/reports' + ruta)
      .query({ startDate: daysAgo(7), endDate: now() })
    expect(res.status).toBe(200)
  })

  it('Free venue + today range → 200 (basic today-only summary is included in Free)', async () => {
    const res = await request(server).get('/api/v1/dashboard/reports/sales-summary').query({ startDate: now(), endDate: now() })

    expect(res.status).toBe(200)
    expect(res.body).toEqual({ report: 'sales-summary' })
  })

  it('PRO venue + multi-day range → 200 (any range)', async () => {
    vfFindMany.mockResolvedValue([PRO_PLAN_ROW])

    const res = await request(server)
      .get('/api/v1/dashboard/reports/sales-summary')
      .query({ startDate: daysAgo(30), endDate: now() })

    expect(res.status).toBe(200)
    expect(res.body).toEqual({ report: 'sales-summary' })
  })

  it('GRANDFATHERED venue + multi-day range → 200 (exempt)', async () => {
    venueFindUnique.mockResolvedValue(GRANDFATHERED_VENUE)

    const res = await request(server)
      .get('/api/v1/dashboard/reports/sales-summary')
      .query({ startDate: daysAgo(30), endDate: now() })

    expect(res.status).toBe(200)
    expect(res.body).toEqual({ report: 'sales-summary' })
  })

  it('DEMO venue (LIVE_DEMO) + multi-day range → 200 (demos showcase everything)', async () => {
    venueFindUnique.mockResolvedValue(DEMO_VENUE)

    const res = await request(server)
      .get('/api/v1/dashboard/reports/sales-summary')
      .query({ startDate: daysAgo(30), endDate: now() })

    expect(res.status).toBe(200)
    expect(res.body).toEqual({ report: 'sales-summary' })
  })

  it('Free venue + missing dates → falls through to controller (which owns the 400)', async () => {
    const res = await request(server).get('/api/v1/dashboard/reports/sales-summary')

    // Controller mock answers 200 here; the point is the clamp does NOT 403 on missing dates.
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ report: 'sales-summary' })
  })
})

describe('GET /reports/pay-later-aging — deliberately ungated (own permission, not ADVANCED_REPORTS)', () => {
  it('Free venue → 200', async () => {
    const res = await request(server).get('/api/v1/dashboard/reports/pay-later-aging')

    expect(res.status).toBe(200)
    expect(res.body).toEqual({ report: 'pay-later-aging' })
  })
})
