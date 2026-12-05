/**
 * Día de negocio (hz:117e7d39:D6, Task 4): las cubetas (días, semanas, meses y día de la semana) de las rutas del PANEL siguen el día
 * de 4:00 a. m. SÓLO si la petición trae la marca `diaDeNegocio=1`; sin ella, como siempre. La ruta MÓVIL (POS «Reportes») nunca la
 * pasa, aunque la mandaran (foco 5).
 *
 * 🔴 En las rutas con Zod («Gráficas» y métricas del Inicio) la marca tiene que sobrevivir a `validateRequest`: su `z.object()` quita
 * las llaves que no declara. Por eso se prueban con su esquema real.
 */
import type { NextFunction, Request, Response } from 'express'
import { z } from 'zod'

const mockGetSalesSummary = jest.fn()
jest.mock('@/services/dashboard/sales-summary.dashboard.service', () => ({
  ...jest.requireActual('@/services/dashboard/sales-summary.dashboard.service'),
  getSalesSummary: (...a: unknown[]) => mockGetSalesSummary(...a),
}))
jest.mock('@/services/dashboard/sales-by-item.dashboard.service', () => ({
  ...jest.requireActual('@/services/dashboard/sales-by-item.dashboard.service'),
  getSalesByItem: jest.fn().mockResolvedValue({ items: [] }),
}))
jest.mock('@/services/dashboard/generalStats.dashboard.service', () => ({
  ...jest.requireActual('@/services/dashboard/generalStats.dashboard.service'),
  getBasicMetricsData: jest.fn().mockResolvedValue({}),
  getChartData: jest.fn().mockResolvedValue({}),
}))
jest.mock('@/services/access/basePlan.service', () => ({ venueHasFeatureAccess: jest.fn().mockResolvedValue(true) }))
jest.mock('@/services/access/rolVigente', () => ({ esSuperadminDeLaSesion: jest.fn().mockResolvedValue(false) }))
jest.mock('@/services/venuePaymentConfig.service', () => ({
  ...jest.requireActual('@/services/venuePaymentConfig.service'),
  exigirComercioDelNegocio: jest.fn().mockResolvedValue(undefined),
}))

import { validateRequest } from '@/middlewares/validation'
import { salesSummaryExport, salesSummaryReport } from '@/controllers/dashboard/sales-summary.dashboard.controller'
import { salesByItemReport } from '@/controllers/dashboard/sales-by-item.dashboard.controller'
import { getBasicMetrics, getChartData } from '@/controllers/dashboard/generalStats.dashboard.controller'
import { salesSummary as salesSummaryMovil } from '@/controllers/mobile/reports.mobile.controller'
import { getSalesByItem } from '@/services/dashboard/sales-by-item.dashboard.service'
import * as generalStatsService from '@/services/dashboard/generalStats.dashboard.service'
import { BasicMetricsQuerySchema, GeneralStatsQuerySchema } from '@/schemas/dashboard/generalStats.schema'
import { prismaMock } from '@tests/__helpers__/setup'

// El día de negocio del 5 en la Ciudad de México: 4:00 del 5 → 3:59:59.999 del 6.
const DIA_5 = { startDate: '2026-12-05T10:00:00.000Z', endDate: '2026-12-06T09:59:59.999Z' }
const resumen = { summary: { grossSales: 0, totalCollected: 0, transactionCount: 0 }, byPeriod: [], filtered: false }

function makeRes() {
  const res: Record<string, jest.Mock> = {}
  res.status = jest.fn(() => res)
  res.json = jest.fn(() => res)
  res.setHeader = jest.fn(() => res)
  res.send = jest.fn(() => res)
  return res as unknown as Response
}

const peticion = (query: Record<string, string>, params: Record<string, string> = {}) =>
  ({
    params,
    query,
    headers: {},
    authContext: { venueId: 'v1', userId: 'u1', orgId: 'o1', role: 'OWNER' },
  }) as unknown as Request

beforeEach(() => {
  jest.clearAllMocks()
  ;(prismaMock.venue.findUnique as jest.Mock).mockResolvedValue({ timezone: 'America/Mexico_City' })
  mockGetSalesSummary.mockReset().mockResolvedValue(resumen)
})

describe('Resumen de ventas (GET y exporte)', () => {
  it('con `diaDeNegocio=1` la marca llega al servicio; sin ella, `false` (un panel viejo, como siempre)', async () => {
    await salesSummaryReport(peticion({ ...DIA_5, reportType: 'days', diaDeNegocio: '1' }), makeRes(), jest.fn())
    expect(mockGetSalesSummary.mock.calls[0][1]).toMatchObject({ ...DIA_5, reportType: 'days', diaDeNegocio: true })
    await salesSummaryReport(peticion({ ...DIA_5, reportType: 'days' }), makeRes(), jest.fn())
    expect(mockGetSalesSummary.mock.calls[1][1]).toMatchObject({ reportType: 'days', diaDeNegocio: false })
  })

  it('«Comparar con»: el periodo actual se lee con la marca', async () => {
    await salesSummaryReport(
      peticion({ ...DIA_5, reportType: 'days', compareTo: 'previous_period', diaDeNegocio: '1' }),
      makeRes(),
      jest.fn(),
    )
    expect(mockGetSalesSummary.mock.calls[0][1]).toMatchObject({ reportType: 'days', diaDeNegocio: true })
  })

  it('el exporte con «Por periodo» también la pasa; sin ella, no', async () => {
    const q = { ...DIA_5, mode: 'summary', format: 'csv', sections: 'byPeriod', reportType: 'days' }
    await salesSummaryExport(peticion({ ...q, diaDeNegocio: '1' }), makeRes(), jest.fn())
    expect(mockGetSalesSummary.mock.calls[0][1]).toMatchObject({ reportType: 'days', diaDeNegocio: true })
    await salesSummaryExport(peticion(q), makeRes(), jest.fn())
    expect(mockGetSalesSummary.mock.calls[1][1]).toMatchObject({ reportType: 'days', diaDeNegocio: false })
  })
})

describe('🔴 Ruta móvil (POS «Reportes»): el día de negocio sólo con la marca de la app nueva (D12, fase 1b)', () => {
  it('con la marca la pasa; sin ella (ANDROID e iOS de hoy), las barras de siempre', async () => {
    await salesSummaryMovil(peticion({ ...DIA_5, reportType: 'days', diaDeNegocio: '1' }, { venueId: 'v1' }), makeRes(), jest.fn())
    expect(mockGetSalesSummary.mock.calls.at(-1)[1].diaDeNegocio).toBe(true)
    await salesSummaryMovil(peticion({ ...DIA_5, reportType: 'days' }, { venueId: 'v1' }), makeRes(), jest.fn())
    expect(mockGetSalesSummary.mock.calls.at(-1)[1].diaDeNegocio).toBe(false)
  })
})

describe('Ventas por artículo / por categoría', () => {
  it('con la marca la pasa; sin ella, no', async () => {
    await salesByItemReport(peticion({ ...DIA_5, reportType: 'days', diaDeNegocio: '1' }), makeRes(), jest.fn())
    expect(getSalesByItem).toHaveBeenLastCalledWith('v1', expect.objectContaining({ reportType: 'days', diaDeNegocio: true }))
    await salesByItemReport(peticion({ ...DIA_5, reportType: 'days' }), makeRes(), jest.fn())
    expect(getSalesByItem).toHaveBeenLastCalledWith('v1', expect.objectContaining({ reportType: 'days', diaDeNegocio: false }))
  })
})

describe('Inicio: métricas y gráficas (rutas con su Zod real)', () => {
  const FECHAS = { fromDate: DIA_5.startDate, toDate: DIA_5.endDate }

  async function validar(esquema: z.ZodTypeAny, query: Record<string, string>, params: Record<string, string>) {
    const req = peticion(query, params)
    let error: unknown
    await validateRequest(z.object({ query: esquema }))(req, makeRes(), ((e?: unknown) => {
      error = e
    }) as NextFunction)
    expect(error).toBeUndefined()
    return req
  }

  it('basic-metrics: la marca sobrevive a la validación y llega como `diaDeNegocio: true`; sin ella, `false`', async () => {
    const conMarca = await validar(BasicMetricsQuerySchema, { ...FECHAS, diaDeNegocio: '1' }, { venueId: 'v1' })
    await getBasicMetrics(conMarca as any, makeRes(), jest.fn())
    expect(generalStatsService.getBasicMetricsData).toHaveBeenLastCalledWith('v1', expect.anything(), { diaDeNegocio: true })
    const sinMarca = await validar(BasicMetricsQuerySchema, FECHAS, { venueId: 'v1' })
    await getBasicMetrics(sinMarca as any, makeRes(), jest.fn())
    expect(generalStatsService.getBasicMetricsData).toHaveBeenLastCalledWith('v1', expect.anything(), { diaDeNegocio: false })
  })

  it('gráficas: la marca llega a `getChartData`; sin ella, `false`', async () => {
    const params = { venueId: 'v1', chartType: 'revenue-trends' }
    const conMarca = await validar(GeneralStatsQuerySchema, { ...FECHAS, diaDeNegocio: '1' }, params)
    await getChartData(conMarca as any, makeRes(), jest.fn())
    expect(generalStatsService.getChartData).toHaveBeenLastCalledWith('v1', 'revenue-trends', expect.anything(), { diaDeNegocio: true })
    const sinMarca = await validar(GeneralStatsQuerySchema, FECHAS, params)
    await getChartData(sinMarca as any, makeRes(), jest.fn())
    expect(generalStatsService.getChartData).toHaveBeenLastCalledWith('v1', 'revenue-trends', expect.anything(), { diaDeNegocio: false })
  })

  it('una marca demasiado larga no pasa la validación (mensaje en español)', async () => {
    const req = peticion({ ...FECHAS, diaDeNegocio: 'x'.repeat(11) }, { venueId: 'v1' })
    let error: any
    await validateRequest(z.object({ query: GeneralStatsQuerySchema }))(req, makeRes(), ((e?: unknown) => {
      error = e
    }) as NextFunction)
    expect(error).toBeDefined()
  })
})
