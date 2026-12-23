/**
 * «Reportes» del POS con el día de negocio (hz:117e7d39:D12, fase 1b de D6): la app nueva manda `diaDeNegocio=1` y las barras y
 * las horas cortan a las 4:00 a. m., como el «Resumen de ventas» del panel. Una app vieja no la manda y recibe lo de siempre.
 */
import type { Request, Response } from 'express'

const mockGetSalesSummary = jest.fn()
jest.mock('@/services/dashboard/sales-summary.dashboard.service', () => ({
  getSalesSummary: (...a: unknown[]) => mockGetSalesSummary(...a),
}))
const mockGetSalesByItem = jest.fn()
jest.mock('@/services/dashboard/sales-by-item.dashboard.service', () => ({
  getSalesByItem: (...a: unknown[]) => mockGetSalesByItem(...a),
}))
const mockVenue = jest.fn()
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { venue: { findUnique: (...a: unknown[]) => mockVenue(...a) } },
}))

import { salesByItem, salesSummary } from '@/controllers/mobile/reports.mobile.controller'

async function pedir(query: Record<string, string>) {
  const json = jest.fn()
  const next = jest.fn()
  await salesSummary({ params: { venueId: 'v1' }, query } as unknown as Request, { json } as unknown as Response, next)
  expect(next).not.toHaveBeenCalled()
  return mockGetSalesSummary.mock.calls[0][1]
}

const rango = { startDate: '2026-12-04T10:00:00.000Z', endDate: '2026-12-05T09:59:59.999Z', reportType: 'hours' }

describe('GET /mobile/…/reports/sales-summary — día de negocio', () => {
  beforeEach(() => {
    mockGetSalesSummary.mockReset().mockResolvedValue({})
    mockVenue.mockReset().mockResolvedValue({ timezone: 'America/Mexico_City' })
  })

  it.each(['1', 'true'])('🔴 con diaDeNegocio=%s pide las barras del día de negocio', async marca => {
    expect(await pedir({ ...rango, diaDeNegocio: marca })).toEqual(expect.objectContaining({ diaDeNegocio: true }))
  })

  it.each([undefined, '0', 'false', 'si'])('🔴 sin la marca (app vieja) o con otro valor (%s): las barras de siempre', async marca => {
    const f = await pedir({ ...rango, ...(marca ? { diaDeNegocio: marca } : {}) })
    expect(f.diaDeNegocio).toBe(false)
  })

  it('el rango, el tipo de reporte y la agrupación siguen siendo los que manda la app', async () => {
    expect(await pedir({ ...rango, diaDeNegocio: '1' })).toEqual(
      expect.objectContaining({ startDate: rango.startDate, endDate: rango.endDate, reportType: 'hours', groupBy: 'paymentMethod' }),
    )
  })

  it('🔴 una zona guardada que no sirve («GMT-6») se calcula en Ciudad de México, como en el panel', async () => {
    mockVenue.mockResolvedValue({ timezone: 'GMT-6' })
    expect((await pedir({ ...rango, diaDeNegocio: '1' })).timezone).toBe('America/Mexico_City')
  })

  it('la zona válida del negocio se respeta (Tijuana)', async () => {
    mockVenue.mockResolvedValue({ timezone: 'America/Tijuana' })
    expect((await pedir(rango)).timezone).toBe('America/Tijuana')
  })
})

describe('GET /mobile/…/reports/sales-by-item — la misma zona que el resumen', () => {
  beforeEach(() => {
    mockGetSalesByItem.mockReset().mockResolvedValue({})
    mockVenue.mockReset()
  })

  async function zonaDeProductos() {
    const next = jest.fn()
    await salesByItem(
      { params: { venueId: 'v1' }, query: { startDate: rango.startDate, endDate: rango.endDate } } as unknown as Request,
      { json: jest.fn() } as unknown as Response,
      next,
    )
    expect(next).not.toHaveBeenCalled()
    return mockGetSalesByItem.mock.calls[0][1].timezone
  }

  it('🔴 con «GMT-6» guardada, Productos también se calcula en Ciudad de México (si no, el POS no carga «Reportes»)', async () => {
    mockVenue.mockResolvedValue({ timezone: 'GMT-6' })
    expect(await zonaDeProductos()).toBe('America/Mexico_City')
  })

  it('Tijuana se respeta y sin zona sigue Ciudad de México', async () => {
    mockVenue.mockResolvedValueOnce({ timezone: 'America/Tijuana' })
    expect(await zonaDeProductos()).toBe('America/Tijuana')
    mockGetSalesByItem.mockClear()
    mockVenue.mockResolvedValueOnce(null)
    expect(await zonaDeProductos()).toBe('America/Mexico_City')
  })
})
