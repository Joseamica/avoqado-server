/**
 * Día de negocio (hz:117e7d39:D6, Task 3): las rutas del PANEL aplican el día de negocio SÓLO si la petición trae la marca de
 * versión `diaDeNegocio=1` (`pideDiaDeNegocio(req.query)`); sin ella interpretan «5 dic» como calendario, como siempre.
 *
 * 🔴 La marca tiene que SOBREVIVIR a `validateRequest`: su `z.object()` quita las llaves que no declara y reemplaza `req.query`
 * con lo ya parseado. Por eso la ruta de «Descuentos» se prueba con su Zod real, no con un `req` armado a mano.
 */
import type { NextFunction, Request, Response } from 'express'
import { z } from 'zod'

import { validateRequest } from '../../../../src/middlewares/validation'
import { appliedDiscountsQuerySchema, venueParamsSchema } from '../../../../src/schemas/dashboard/discount.schema'
import { getAppliedDiscounts } from '../../../../src/controllers/dashboard/discount.dashboard.controller'
import { getTenderCommissions } from '../../../../src/controllers/dashboard/tenderType.dashboard.controller'
import { promotionSalesReport } from '../../../../src/controllers/dashboard/promotion-sales.dashboard.controller'
import { getUpsellPerformance } from '../../../../src/controllers/dashboard/upsell.dashboard.controller'
import { listarDescuentosAplicados } from '../../../../src/services/dashboard/descuentosAplicados.service'
import { getTenderCommissionsReport } from '../../../../src/services/dashboard/tenderType.dashboard.service'
import { getPromotionSales } from '../../../../src/services/dashboard/promotion-sales.dashboard.service'
import { getPerformance } from '../../../../src/services/upsell/upsellImpression.service'
import prisma from '../../../../src/utils/prismaClient'

jest.mock('../../../../src/services/dashboard/descuentosAplicados.service', () => ({
  ...jest.requireActual('../../../../src/services/dashboard/descuentosAplicados.service'),
  listarDescuentosAplicados: jest.fn(),
}))
jest.mock('../../../../src/services/dashboard/tenderType.dashboard.service', () => ({
  ...jest.requireActual('../../../../src/services/dashboard/tenderType.dashboard.service'),
  getTenderCommissionsReport: jest.fn(),
}))
jest.mock('../../../../src/services/dashboard/promotion-sales.dashboard.service', () => ({
  ...jest.requireActual('../../../../src/services/dashboard/promotion-sales.dashboard.service'),
  getPromotionSales: jest.fn(),
}))
jest.mock('../../../../src/services/upsell/upsellImpression.service', () => ({
  ...jest.requireActual('../../../../src/services/upsell/upsellImpression.service'),
  getPerformance: jest.fn(),
}))

const m = (f: unknown) => f as jest.Mock
const db = prisma as any

function makeRes() {
  const res: any = {}
  res.status = jest.fn(() => res)
  res.json = jest.fn(() => res)
  return res as Response
}

/** Una petición con su query CRUDA, para que la lea el middleware o el controlador real. */
const peticion = (query: Record<string, string>, extra: Record<string, unknown> = {}) =>
  ({
    params: { venueId: 'v1' },
    query,
    headers: {},
    authContext: { venueId: 'v1', userId: 'u1', role: 'OWNER' },
    ...extra,
  }) as unknown as Request

beforeEach(() => {
  jest.clearAllMocks()
  db.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' })
})

describe('Descuentos (ruta con su Zod real)', () => {
  const validar = validateRequest(z.object({ params: venueParamsSchema, query: appliedDiscountsQuerySchema }))

  async function pedir(query: Record<string, string>) {
    const req = peticion(query)
    let error: unknown
    await validar(req, makeRes(), ((e?: unknown) => {
      error = e
    }) as NextFunction)
    expect(error).toBeUndefined()
    await getAppliedDiscounts(req, makeRes(), jest.fn())
    return m(listarDescuentosAplicados).mock.calls[0]
  }

  it('con `diaDeNegocio=1` la marca llega al servicio (sobrevive a la validación)', async () => {
    const [, filtros] = await pedir({ from: '2026-12-05', to: '2026-12-05', diaDeNegocio: '1' })
    expect(filtros).toMatchObject({ from: '2026-12-05', to: '2026-12-05', diaDeNegocio: true })
  })

  it('sin la marca, un panel viejo sigue en calendario', async () => {
    const [, filtros] = await pedir({ from: '2026-12-05', to: '2026-12-05' })
    expect(filtros.diaDeNegocio).toBe(false)
  })
})

describe('Comisiones por forma de pago', () => {
  it('con la marca la pasa; sin ella, no', async () => {
    await getTenderCommissions(peticion({ from: '2026-12-05', to: '2026-12-05', diaDeNegocio: '1' }), makeRes(), jest.fn())
    expect(getTenderCommissionsReport).toHaveBeenLastCalledWith('v1', { from: '2026-12-05', to: '2026-12-05', diaDeNegocio: true })
    await getTenderCommissions(peticion({ from: '2026-12-05', to: '2026-12-05' }), makeRes(), jest.fn())
    expect(getTenderCommissionsReport).toHaveBeenLastCalledWith('v1', { from: '2026-12-05', to: '2026-12-05', diaDeNegocio: false })
  })
})

describe('Reporte de promociones', () => {
  it('con la marca la pasa; sin ella, no', async () => {
    await promotionSalesReport(peticion({ startDate: '2026-12-05', endDate: '2026-12-05', diaDeNegocio: '1' }), makeRes(), jest.fn())
    expect(getPromotionSales).toHaveBeenLastCalledWith('v1', expect.objectContaining({ startDate: '2026-12-05', diaDeNegocio: true }))
    await promotionSalesReport(peticion({ startDate: '2026-12-05', endDate: '2026-12-05' }), makeRes(), jest.fn())
    expect(getPromotionSales).toHaveBeenLastCalledWith('v1', expect.objectContaining({ startDate: '2026-12-05', diaDeNegocio: false }))
  })
})

describe('Desempeño del upsell', () => {
  it('con la marca el «5 dic» va de las 4:00 del 5 a las 3:59:59.999 del 6; sin ella, de medianoche a medianoche', async () => {
    await getUpsellPerformance(peticion({ from: '2026-12-05', to: '2026-12-05', diaDeNegocio: '1' }), makeRes())
    expect(getPerformance).toHaveBeenLastCalledWith('v1', new Date('2026-12-05T10:00:00.000Z'), new Date('2026-12-06T09:59:59.999Z'))
    await getUpsellPerformance(peticion({ from: '2026-12-05', to: '2026-12-05' }), makeRes())
    expect(getPerformance).toHaveBeenLastCalledWith('v1', new Date('2026-12-05T06:00:00.000Z'), new Date('2026-12-06T05:59:59.999Z'))
  })
})
