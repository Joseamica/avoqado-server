/*
  API tests for the sales-summary export route:
    GET /api/v1/dashboard/reports/venues/:venueId/sales-summary/export

  Streams a CSV/XLSX/PDF of the sales summary.
    - mode=summary flattens getSalesSummary() (Free-tier today-only via range clamp).
    - mode=detailed is PREMIUM-gated on TRANSACTION_EXPORT and emits per-payment rows,
      with a pre-flight row-cap → 413.

  Six assertions (regression):
   1. summary mode → 200 + text/csv + attachment Content-Disposition.
   2. detailed mode for a non-entitled venue → 403 carrying the platform-wide
      feature-gate contract (featureCode='TRANSACTION_EXPORT', subscriptionRequired=true).
   3. detailed mode over the row cap → 413 with { success: false }.
   4. detailed mode for a PREMIUM venue → 200 + text/csv.
   5. detailed mode + paymentMethod=QR_LEGACY → 400 (BadRequest), NOT 500. Legacy QR
      transactions have no per-payment row in the native Payment table; the controller
      rejects them BEFORE buildPaymentWhereFilter('QR_LEGACY') can throw. (Edge bug fix.)
   6. summary mode + sections=merchantAccounts tier gate (FIX 1, tier-leak): a
      NON-entitled venue (ADVANCED_REPORTS=false) → 200 but getSalesSummary is called
      with includeMerchantBreakdown:false (flag dropped → no per-merchant rows leak).
      Positive twin: an entitled venue (ADVANCED_REPORTS=true) → includeMerchantBreakdown:true.

  Harness mirrors tests/api-tests/dashboard/saleVerificationEdit.api.test.ts: Prisma is
  globally mocked via tests/__helpers__/setup.ts (prismaMock) and the REAL controller +
  REAL route run against the mock. There is NO real test database.

  DEVIATION FROM THE PLAN (mocking mechanism): the plan used jest.spyOn(access,…) /
  jest.spyOn(svc,…). That does NOT work here — beforeAll calls jest.resetModules() before
  importing @/app, so the app's middleware/controller capture a *different* module
  instance of basePlan.service / sales-summary.dashboard.service than the test's top-level
  `import * as`. A spy on the test's instance never intercepts the app's instance, and the
  route's clampSalesSummaryRangeToToday middleware (which also calls venueHasFeatureAccess)
  hit the REAL impl → 500. Fixed by following the repo's established pattern
  (tests/unit/services/planState.retentionOffer.test.ts): jest.mock(..., factory) preserving
  the real module and overriding only the fns we drive, via hoisted mock vars. This replaces
  the module for ALL importers (middleware + controller) regardless of resetModules.
  Assertions + the 4 cases are unchanged.
*/

import request from 'supertest'
import jwt from 'jsonwebtoken'
import type { Express } from 'express'
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import { prismaMock } from '@tests/__helpers__/setup'
import { mirrorTokenRoleOnStaffVenue } from '@tests/__helpers__/venueRoleMock'
import type { SalesSummaryResponse } from '@/services/dashboard/sales-summary.dashboard.service'
// Real MindForm venue id — the ONE venue allowed to filter QR_LEGACY. Imported (not
// hard-coded) so the test stays in lockstep with the controller's own guard source.
import { MINDFORM_NEW_VENUE_ID as MINDFORM_VENUE_ID } from '@/services/legacy/qrPayments.legacy.service'

// ── Hoisted mock fns (driven per test) ─────────────────────────────────────
const mockVenueHasFeatureAccess = jest.fn<Promise<boolean>, [string, string]>()
const mockGetSalesSummary = jest.fn()
const mockCountSalesSummaryDetailRows = jest.fn()
const mockFetchSalesSummaryDetailRows = jest.fn()

// Replace the module for EVERY importer (route middleware + controller). Preserve the
// real module so types/other exports are intact; override only venueHasFeatureAccess.
jest.mock('@/services/access/basePlan.service', () => {
  const actual = jest.requireActual('@/services/access/basePlan.service')
  return { __esModule: true, ...actual, venueHasFeatureAccess: (...a: [string, string]) => mockVenueHasFeatureAccess(...a) }
})

// Preserve the real sales-summary service (flattenSalesSummaryForExport, types,
// buildPaymentWhereFilter, etc.) and override only the data-fetching fns.
jest.mock('@/services/dashboard/sales-summary.dashboard.service', () => {
  const actual = jest.requireActual('@/services/dashboard/sales-summary.dashboard.service')
  return {
    __esModule: true,
    ...actual,
    getSalesSummary: (...a: unknown[]) => mockGetSalesSummary(...a),
    countSalesSummaryDetailRows: (...a: unknown[]) => mockCountSalesSummaryDetailRows(...a),
    fetchSalesSummaryDetailRows: (...a: unknown[]) => mockFetchSalesSummaryDetailRows(...a),
  }
})

let app: Express
const TEST_SECRET = 'test-secret'
// CUID-style ids for realism/consistency with the other api-tests.
const ORG_ID = 'cltestorgsse01234567890123'
const VENUE_ID = 'cltestvenuesse0123456789012'
const STAFF_ID = 'cltestuseridsse012345678901'

// A historical range (NOT "today"): only reachable when ADVANCED_REPORTS is granted, so the
// clamp middleware passes it through (every case mocks ADVANCED_REPORTS=true).
const RANGE = 'startDate=2026-06-01T00:00:00.000Z&endDate=2026-06-07T23:59:59.999Z'

// A TODAY-only range in the venue timezone (America/Mexico_City — what venue.findUnique mocks).
// The Free-tier clamp (clampSalesSummaryRangeToToday) lets a NON-entitled venue through ONLY
// when both startDate and endDate fall on today's calendar date in that tz. We compute the
// instants dynamically (start-of-day / end-of-day of today's Mexico_City date) so the
// non-entitled summary case can reach the controller without ADVANCED_REPORTS. Mirrors the
// instants the dashboard sends for a same-day query.
const VENUE_TZ = 'America/Mexico_City'
const todayRange = () => {
  const todayKey = formatInTimeZone(new Date(), VENUE_TZ, 'yyyy-MM-dd') // e.g. 2026-06-15
  const startISO = fromZonedTime(`${todayKey}T00:00:00.000`, VENUE_TZ).toISOString()
  const endISO = fromZonedTime(`${todayKey}T23:59:59.999`, VENUE_TZ).toISOString()
  return `startDate=${startISO}&endDate=${endISO}`
}

// Minimally-valid SalesSummaryResponse — the REAL flattener reads `summary` + byPaymentMethod.
// byMerchantAccount is intentionally ABSENT (mirrors getSalesSummary dropping it when
// includeMerchantBreakdown is false), so the flattener produces zero 'merchantAccounts' rows.
const makeFakeReport = (): SalesSummaryResponse => ({
  dateRange: { startDate: new Date('2026-06-01'), endDate: new Date('2026-06-07') },
  reportType: 'summary',
  summary: {
    grossSales: 1000,
    items: 1000,
    serviceCosts: 0,
    discounts: 100,
    refunds: 25,
    netSales: 875,
    deferredSales: 0,
    taxes: 140,
    tips: 60,
    platformFees: 12,
    staffCommissions: 0,
    commissions: 12,
    totalCollected: 935,
    netProfit: 863,
    transactionCount: 42,
  },
  byPaymentMethod: [{ method: 'CARD', amount: 700, count: 30, percentage: 70 }],
  filtered: false,
})

const exportUrl = (qs: string) => `/api/v1/dashboard/reports/venues/${VENUE_ID}/sales-summary/export?${qs}`

beforeAll(async () => {
  process.env.NODE_ENV = process.env.NODE_ENV || 'test'
  process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || TEST_SECRET
  process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-session'
  process.env.COOKIE_SECRET = process.env.COOKIE_SECRET || 'test-cookie'
  process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://user:pass@localhost:5432/testdb'

  jest.resetModules()

  // Bypass express-session middleware (not relevant to these routes).
  jest.mock('@/config/session', () => ({
    __esModule: true,
    default: (_req: any, _res: any, next: any) => next(),
  }))

  const mod = await import('@/app')
  app = mod.default
})

/** JWT matching AvoqadoJwtPayload — tokenVenueId === :venueId so the token role drives access. */
const makeToken = (role: string) => {
  // El rol se AUTORIZA contra StaffVenue, no contra el JWT (7bdbac01).
  mirrorTokenRoleOnStaffVenue(role, VENUE_ID)
  return jwt.sign({ sub: STAFF_ID, orgId: ORG_ID, venueId: VENUE_ID, role }, process.env.ACCESS_TOKEN_SECRET || TEST_SECRET)
}

const authHeader = (role: string) => ({ Authorization: `Bearer ${makeToken(role)}` })

beforeEach(() => {
  // No SUPERADMIN bypass; no per-venue custom permission override.
  prismaMock.staffVenue.findFirst.mockResolvedValue(null)
  prismaMock.venueRolePermission.findUnique.mockResolvedValue(null)
  // venue.findUnique is hit by the clamp middleware + summary-mode timezone fetch.
  prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' })
})

describe('GET /api/v1/dashboard/reports/venues/:venueId/sales-summary/export', () => {
  it('summary mode returns a CSV (200, text/csv)', async () => {
    // venueHasFeatureAccess: true for any code (ADVANCED_REPORTS clamp passthrough + merchant gate).
    mockVenueHasFeatureAccess.mockResolvedValue(true)
    mockGetSalesSummary.mockResolvedValue(makeFakeReport())

    const res = await request(app)
      .get(exportUrl(`mode=summary&format=csv&${RANGE}`))
      .set(authHeader('OWNER'))

    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toContain('text/csv')
    expect(res.headers['content-disposition']).toContain('attachment')
  })

  it('detailed mode is PREMIUM-gated: 403 for a non-entitled venue', async () => {
    // ADVANCED_REPORTS true (clamp passes) but TRANSACTION_EXPORT false → controller 403.
    mockVenueHasFeatureAccess.mockImplementation(async (_v, code) => code === 'ADVANCED_REPORTS')

    const res = await request(app)
      .get(exportUrl(`mode=detailed&format=csv&${RANGE}`))
      .set(authHeader('OWNER'))

    expect(res.status).toBe(403)
    // Must match the platform-wide feature-gate contract verbatim — featureCode +
    // subscriptionRequired are what the dashboard FeatureGate/upsell + export dialog read.
    expect(res.body.featureCode).toBe('TRANSACTION_EXPORT')
    expect(res.body.subscriptionRequired).toBe(true)
  })

  it('row-cap exceeded returns 413', async () => {
    mockVenueHasFeatureAccess.mockResolvedValue(true)
    mockCountSalesSummaryDetailRows.mockResolvedValue(20_000)

    const res = await request(app)
      .get(exportUrl(`mode=detailed&format=csv&${RANGE}`))
      .set(authHeader('OWNER'))

    expect(res.status).toBe(413)
    expect(res.body.success).toBe(false)
  })

  it('detailed CSV for a PREMIUM venue returns 200', async () => {
    mockVenueHasFeatureAccess.mockResolvedValue(true)
    mockCountSalesSummaryDetailRows.mockResolvedValue(3)
    mockFetchSalesSummaryDetailRows.mockResolvedValue([])

    const res = await request(app)
      .get(exportUrl(`mode=detailed&format=csv&${RANGE}`))
      .set(authHeader('OWNER'))

    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toContain('text/csv')
  })

  // Codex r1 #1: el GET viejo ya no arma lo grande en el hilo. Directo = archivo como hoy; segundo plano = 413 sin traer filas.
  it('GET viejo, de segundo plano (4,224 × 13 columnas) ⇒ 413 «recarga la página» y no trae filas', async () => {
    mockVenueHasFeatureAccess.mockResolvedValue(true)
    mockCountSalesSummaryDetailRows.mockResolvedValue(4_224)
    const res = await request(app)
      .get(exportUrl(`mode=detailed&format=xlsx&${RANGE}`))
      .set(authHeader('OWNER'))
    expect(res.status).toBe(413)
    expect(res.body).toEqual({ success: false, message: 'Este archivo es grande: recarga la página para descargarlo en segundo plano' })
    expect(mockFetchSalesSummaryDetailRows).not.toHaveBeenCalled()
  })
  it('GET viejo, del carril directo (1,000 × 13 = 13,000 celdas) ⇒ 200 con el archivo, como hoy', async () => {
    mockVenueHasFeatureAccess.mockResolvedValue(true)
    mockCountSalesSummaryDetailRows.mockResolvedValue(1_000)
    mockFetchSalesSummaryDetailRows.mockResolvedValue([])
    const res = await request(app)
      .get(exportUrl(`mode=detailed&format=csv&${RANGE}`))
      .set(authHeader('OWNER'))
    expect(res.status).toBe(200)
    expect(res.headers['content-disposition']).toContain('ventas-detalladas')
  })
  it('GET viejo, frontera: 1,539 × 13 = 20,007 celdas ya es 413; con 2 columnas pedidas, 3,000 filas es directo', async () => {
    mockVenueHasFeatureAccess.mockResolvedValue(true)
    mockFetchSalesSummaryDetailRows.mockResolvedValue([])
    mockCountSalesSummaryDetailRows.mockResolvedValue(1_539)
    expect(
      (
        await request(app)
          .get(exportUrl(`mode=detailed&format=csv&${RANGE}`))
          .set(authHeader('OWNER'))
      ).status,
    ).toBe(413)
    mockCountSalesSummaryDetailRows.mockResolvedValue(3_000)
    expect(
      (
        await request(app)
          .get(exportUrl(`mode=detailed&format=csv&columns=createdAt,amount&${RANGE}`))
          .set(authHeader('OWNER'))
      ).status,
    ).toBe(200)
  })
  it('GET viejo, PDF de 900 filas ⇒ 200 (el PDF no cambia: su tope sigue en 1,000)', async () => {
    mockVenueHasFeatureAccess.mockResolvedValue(true)
    mockCountSalesSummaryDetailRows.mockResolvedValue(900)
    mockFetchSalesSummaryDetailRows.mockResolvedValue([])
    const res = await request(app)
      .get(exportUrl(`mode=detailed&format=pdf&${RANGE}`))
      .set(authHeader('OWNER'))
    expect(res.status).toBe(200)
  })

  // ── FIX (edge bug): QR_LEGACY in detailed mode must 400, NEVER 500 ──────────
  // Legacy QR transactions live in the legacy avo-pwa store, not the native Payment
  // table that the detailed export reads. Without the controller guard, paymentMethod
  // =QR_LEGACY flows into buildPaymentWhereFilter('QR_LEGACY') which THROWS → unhandled
  // 500. The controller now rejects it up front with a BadRequestError (400).
  //
  // CRITICAL: we must use the MindForm venue id here. For ANY OTHER venue, the earlier
  // "QR_LEGACY filter is only available for the MindForm venue" guard already 400s before
  // the detailed branch — so a non-MindForm venue would pass even WITHOUT the new guard and
  // wouldn't exercise the fix. The MindForm venue clears that earlier guard and reaches the
  // detailed branch, where ONLY the new guard stands between QR_LEGACY and the throwing
  // buildPaymentWhereFilter('QR_LEGACY'). El token va al venue de MindForm, así que la
  // membresía se espeja en `StaffVenue` para ESE venue (7bdbac01: la base autoriza, no el JWT).
  it('detailed mode + paymentMethod=QR_LEGACY (MindForm venue) returns 400 (BadRequest), not 500', async () => {
    mockVenueHasFeatureAccess.mockResolvedValue(true) // ADVANCED_REPORTS clamp + TRANSACTION_EXPORT

    mirrorTokenRoleOnStaffVenue('OWNER', MINDFORM_VENUE_ID)
    const mindformToken = jwt.sign(
      { sub: STAFF_ID, orgId: ORG_ID, venueId: MINDFORM_VENUE_ID, role: 'OWNER' },
      process.env.ACCESS_TOKEN_SECRET || TEST_SECRET,
    )
    const mindformUrl = `/api/v1/dashboard/reports/venues/${MINDFORM_VENUE_ID}/sales-summary/export?mode=detailed&format=csv&paymentMethod=QR_LEGACY&${RANGE}`

    const res = await request(app)
      .get(mindformUrl)
      .set({ Authorization: `Bearer ${mindformToken}` })

    expect(res.status).toBe(400)
    // The per-payment fetch must NEVER run for QR_LEGACY (would have thrown → 500).
    expect(mockCountSalesSummaryDetailRows).not.toHaveBeenCalled()
    expect(mockFetchSalesSummaryDetailRows).not.toHaveBeenCalled()
  })

  // ── FIX 1 coverage (tier-leak): merchantAccounts section must NOT leak PRO data ──
  // The merchant-reconciliation block (byMerchantAccount) rides ADVANCED_REPORTS (PRO).
  // A NON-entitled venue requesting sections=merchantAccounts must still get a 200, but
  // the controller must call getSalesSummary with includeMerchantBreakdown:false so
  // byMerchantAccount is omitted and the REAL flattener emits ZERO merchantAccounts rows.
  it('summary mode drops includeMerchantBreakdown for a NON-entitled venue (no tier leak)', async () => {
    // ADVANCED_REPORTS=false for ALL codes → not entitled. To reach the controller despite the
    // Free-tier clamp (which also checks ADVANCED_REPORTS), we use a today-only range so the
    // clamp passes the request through.
    mockVenueHasFeatureAccess.mockResolvedValue(false)
    mockGetSalesSummary.mockResolvedValue(makeFakeReport())

    const res = await request(app)
      .get(exportUrl(`mode=summary&format=csv&sections=merchantAccounts&${todayRange()}`))
      .set(authHeader('OWNER'))

    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toContain('text/csv')

    // Most direct, robust assertion of FIX 1: the controller dropped the flag.
    expect(mockGetSalesSummary).toHaveBeenCalledTimes(1)
    const [, filters] = mockGetSalesSummary.mock.calls[0] as [string, { includeMerchantBreakdown?: boolean }]
    expect(filters.includeMerchantBreakdown).toBe(false)

    // And the REAL flattener (not mocked) genuinely produced NO merchant-account rows:
    // byMerchantAccount is absent in makeFakeReport, so the CSV body has zero 'merchantAccounts' rows.
    expect(res.text).not.toMatch(/merchantAccounts/)
  })

  // ── D13 (carril E): el archivo trae lo que se marcó y lo que se ve ──
  const filtrosDelReporte = () => mockGetSalesSummary.mock.calls[0][1] as { reportType: string; includeMerchantBreakdown?: boolean }

  it('el archivo trae lo cobrado por adelantado, como la pantalla', async () => {
    mockVenueHasFeatureAccess.mockResolvedValue(true)
    const report = makeFakeReport()
    mockGetSalesSummary.mockResolvedValue({ ...report, summary: { ...report.summary, workOrderPayments: 300, workOrderPaymentsCount: 1 } })

    const res = await request(app)
      .get(exportUrl(`mode=summary&format=csv&sections=totals&${todayRange()}`))
      .set(authHeader('OWNER'))

    expect(res.status).toBe(200)
    expect(mockGetSalesSummary.mock.calls[0][1]).toMatchObject({ includePrepaid: true })
    expect(res.text).toContain('Abonos de encargos (no es venta),1,300')
  })

  it('🔴 D13.2 · «Por periodo» pide el desglose del tipo de informe que se ve (reportType)', async () => {
    mockVenueHasFeatureAccess.mockResolvedValue(true)
    mockGetSalesSummary.mockResolvedValue({
      ...makeFakeReport(),
      reportType: 'hours',
      // Las 20:00 del 1 de junio en CDMX = 02:00 UTC del 2: el archivo la escribe en la hora del negocio, con año (Codex r2 #6).
      byPeriod: [
        {
          period: '2026-06-02T02:00:00.000Z',
          periodLabel: '1 jun, 08:00 p.m.',
          metrics: { ...makeFakeReport().summary, totalCollected: 120, transactionCount: 3 },
        },
      ],
    })
    const res = await request(app)
      .get(exportUrl(`mode=summary&format=csv&sections=byPeriod&reportType=hours&${RANGE}`))
      .set(authHeader('OWNER'))
    expect(res.status).toBe(200)
    expect(filtrosDelReporte().reportType).toBe('hours')
    expect(res.text).toContain('2026-06-01 20:00')
  })

  it('🔴 D13.2 · «Por periodo» sin tipo de informe (o con «Resumen») va por día — un DASHBOARD viejo también recibe filas', async () => {
    mockVenueHasFeatureAccess.mockResolvedValue(true)
    mockGetSalesSummary.mockResolvedValue(makeFakeReport())
    await request(app)
      .get(exportUrl(`mode=summary&format=csv&sections=totals,byPeriod&${RANGE}`))
      .set(authHeader('OWNER'))
    expect(filtrosDelReporte().reportType).toBe('days')
    mockGetSalesSummary.mockClear()
    await request(app)
      .get(exportUrl(`mode=summary&format=csv&sections=byPeriod&reportType=summary&${RANGE}`))
      .set(authHeader('OWNER'))
    expect(filtrosDelReporte().reportType).toBe('days')
  })

  it('sin «Por periodo» no calcula periodos aunque llegue un reportType', async () => {
    mockVenueHasFeatureAccess.mockResolvedValue(true)
    mockGetSalesSummary.mockResolvedValue(makeFakeReport())
    await request(app)
      .get(exportUrl(`mode=summary&format=csv&sections=totals&reportType=hours&${RANGE}`))
      .set(authHeader('OWNER'))
    expect(filtrosDelReporte().reportType).toBe('summary')
  })

  it('🔒 «Por periodo» en un negocio sin ADVANCED_REPORTS no calcula periodos (su pantalla tampoco los enseña)', async () => {
    mockVenueHasFeatureAccess.mockResolvedValue(false)
    mockGetSalesSummary.mockResolvedValue(makeFakeReport())
    const res = await request(app)
      .get(exportUrl(`mode=summary&format=csv&sections=byPeriod&reportType=hours&${todayRange()}`))
      .set(authHeader('OWNER'))
    expect(res.status).toBe(200)
    expect(filtrosDelReporte().reportType).toBe('summary')
  })

  it('«Por horas» que pasa el tope del formato ⇒ 413 en español, sin armar el archivo', async () => {
    mockVenueHasFeatureAccess.mockResolvedValue(true)
    const horas = Array.from({ length: 1001 }, (_, i) => ({
      period: `h${i}`,
      periodLabel: `h${i}`,
      metrics: { ...makeFakeReport().summary },
    }))
    mockGetSalesSummary.mockResolvedValue({ ...makeFakeReport(), byPeriod: horas })
    const res = await request(app)
      .get(exportUrl(`mode=summary&format=pdf&sections=byPeriod&reportType=hours&${RANGE}`))
      .set(authHeader('OWNER'))
    expect(res.status).toBe(413)
    // Sólo cuenta los periodos (sin etiquetarlos): con las otras secciones serían más, por eso «al menos».
    expect(res.body.message).toMatch(/al menos 1,001 filas y el máximo en PDF es 1,000/)
  })

  it('Codex D13 r3 #1 · una zona guardada fuera de IANA («GMT-6») no tumba «Por periodo»', async () => {
    mockVenueHasFeatureAccess.mockResolvedValue(true)
    mockGetSalesSummary.mockResolvedValue(makeFakeReport())
    // «GMT» lo acepta Intl pero no el cálculo en SQL (Codex r4): va a su nombre canónico, «UTC» (r5).
    for (const [zona, calculo] of [
      ['GMT-6', 'America/Mexico_City'],
      ['GMT', 'UTC'],
    ]) {
      mockGetSalesSummary.mockClear()
      prismaMock.venue.findUnique.mockResolvedValue({ timezone: zona })
      const res = await request(app)
        .get(exportUrl(`mode=summary&format=csv&sections=byPeriod&${RANGE}`))
        .set(authHeader('OWNER'))
      expect(res.status).toBe(200)
      expect((mockGetSalesSummary.mock.calls[0][1] as { timezone: string }).timezone).toBe(calculo)
    }
  })

  it('un reportType que no existe ⇒ 400', async () => {
    mockVenueHasFeatureAccess.mockResolvedValue(true)
    const res = await request(app)
      .get(exportUrl(`mode=summary&format=csv&sections=byPeriod&reportType=years&${RANGE}`))
      .set(authHeader('OWNER'))
    expect(res.status).toBe(400)
    expect(mockGetSalesSummary).not.toHaveBeenCalled()
  })

  it('🔴 D13.5 · pedir secciones y que ninguna sea válida ⇒ 400 en español, no un archivo con Totales y Métodos', async () => {
    mockVenueHasFeatureAccess.mockResolvedValue(true)
    for (const qs of ['sections=', 'sections=nada']) {
      const res = await request(app)
        .get(exportUrl(`mode=summary&format=csv&${qs}&${RANGE}`))
        .set(authHeader('OWNER'))
      expect(res.status).toBe(400)
      expect(res.body.message).toMatch(/al menos una sección/)
    }
    expect(mockGetSalesSummary).not.toHaveBeenCalled()
  })

  it('sin el parámetro `sections` sigue el default de siempre (Totales y Métodos de pago)', async () => {
    mockVenueHasFeatureAccess.mockResolvedValue(true)
    mockGetSalesSummary.mockResolvedValue(makeFakeReport())
    const res = await request(app)
      .get(exportUrl(`mode=summary&format=csv&${RANGE}`))
      .set(authHeader('OWNER'))
    expect(res.status).toBe(200)
    expect(res.text).toContain('Ventas brutas')
    // Carril F (deuda del carril E): «Sección» y «Concepto» en español en el archivo, no los ids (`totals`, `CARD`).
    expect(res.text).toContain('Totales')
    expect(res.text).toContain('Métodos de pago')
    expect(res.text).toContain('Tarjeta')
    expect(res.text).not.toMatch(/(^|[,"])(totals|paymentMethods|CARD)([,"]|$)/m)
    // Carril F (full-testing W3 y W4): arriba el periodo y los filtros; los nombres de la pantalla.
    const lineas = res.text.replace(/^\uFEFF/, '').split(/\r?\n/)
    expect(lineas[1]).toMatch(/^Periodo,/)
    expect(lineas[2]).toMatch(/^Filtros,Ninguno/)
    expect(res.text).toContain('Devoluciones')
    expect(res.text).toContain('Neto cobrado')
    expect(res.text).not.toMatch(/Reembolsos|Total cobrado/)
  })

  it('🔴 D13.6 · la sección «statement» se acepta y pide el estado de cuenta (compuerta Pro)', async () => {
    mockVenueHasFeatureAccess.mockResolvedValue(true)
    mockGetSalesSummary.mockResolvedValue(makeFakeReport())
    const res = await request(app)
      .get(exportUrl(`mode=summary&format=csv&sections=statement&${RANGE}`))
      .set(authHeader('OWNER'))
    expect(res.status).toBe(200)
    expect(filtrosDelReporte().includeMerchantBreakdown).toBe(true)
  })

  it('«statement» en un negocio sin ADVANCED_REPORTS no pide el estado de cuenta (sin fuga Pro)', async () => {
    mockVenueHasFeatureAccess.mockResolvedValue(false)
    mockGetSalesSummary.mockResolvedValue(makeFakeReport())
    const res = await request(app)
      .get(exportUrl(`mode=summary&format=csv&sections=statement&${todayRange()}`))
      .set(authHeader('OWNER'))
    expect(res.status).toBe(200)
    expect(filtrosDelReporte().includeMerchantBreakdown).toBe(false)
  })

  // Positive twin: an entitled venue (ADVANCED_REPORTS=true) keeps includeMerchantBreakdown:true.
  // Codex r8 #4 · r9-r11 (carril F, regla de parada): el encabezado nombra el comercio por su clave; nunca busca ni imprime su nombre.
  it('🔴 con filtro de comercio, el encabezado dice su clave y no su nombre, aunque el reporte traiga el desglose', async () => {
    mockVenueHasFeatureAccess.mockResolvedValue(true)
    mockGetSalesSummary.mockResolvedValue({
      ...makeFakeReport(),
      filtered: true,
      byMerchantAccount: [{ merchantAccountId: 'clmerchantsse012345678901', displayName: 'Cuenta A' }],
    } as never)
    // La clave es de este negocio (tiene cobros aquí): pasa la validación del comercio (Codex r13).
    prismaMock.payment.findFirst.mockResolvedValue({ id: 'clpagosse0123456789012345' } as never)
    const res = await request(app)
      .get(exportUrl(`mode=summary&format=csv&merchantAccountId=clmerchantsse012345678901&${RANGE}`))
      .set(authHeader('OWNER'))
    expect(res.status).toBe(200)
    expect(res.text).toContain('Filtros,Comercio con clave clmerchantsse012345678901')
    expect(res.text).not.toContain('Comercio Cuenta A')
    // Sólo se pregunta si hay un cobro de este negocio con esa clave; nunca su nombre.
    expect(prismaMock.payment.findFirst).toHaveBeenCalledWith({
      where: { venueId: VENUE_ID, merchantAccountId: 'clmerchantsse012345678901' },
      select: { id: true },
    })
  })

  it('🔴 Codex r13 · un comercio que no es de este negocio ⇒ 400 en español, sin armar el archivo', async () => {
    mockVenueHasFeatureAccess.mockResolvedValue(true)
    mockGetSalesSummary.mockClear()
    prismaMock.payment.findFirst.mockResolvedValue(null)
    const res = await request(app)
      .get(exportUrl(`mode=summary&format=csv&merchantAccountId=clajenosse01234567890123a&${RANGE}`))
      .set(authHeader('OWNER'))
    expect(res.status).toBe(400)
    expect(JSON.stringify(res.body)).toContain('Ese comercio no es de este negocio')
    expect(mockGetSalesSummary).not.toHaveBeenCalled()
  })

  it('summary mode keeps includeMerchantBreakdown for an ENTITLED venue', async () => {
    mockVenueHasFeatureAccess.mockResolvedValue(true)
    mockGetSalesSummary.mockResolvedValue(makeFakeReport())

    const res = await request(app)
      .get(exportUrl(`mode=summary&format=csv&sections=merchantAccounts&${RANGE}`))
      .set(authHeader('OWNER'))

    expect(res.status).toBe(200)
    expect(mockGetSalesSummary).toHaveBeenCalledTimes(1)
    const [, filters] = mockGetSalesSummary.mock.calls[0] as [string, { includeMerchantBreakdown?: boolean }]
    expect(filters.includeMerchantBreakdown).toBe(true)
  })
})
