/**
 * hz:117e7d39:D3 — la gráfica «reservation-overview» de Gráficas (Home) trae los números de la pantalla
 * Reservaciones (total, por estado, por canal, % de no-show). Sólo los ve quien tiene `reservations:read`;
 * las demás gráficas no preguntan ese permiso.
 */
const mockTienePermiso = jest.fn()
jest.mock('@/middlewares/permissionFlag.middleware', () => ({
  tienePermisoEnVenue: (...a: unknown[]) => mockTienePermiso(...a),
}))

const mockGetChartData = jest.fn()
jest.mock('@/services/dashboard/generalStats.dashboard.service', () => ({
  getChartData: (...a: unknown[]) => mockGetChartData(...a),
}))

import type { NextFunction, Request, Response } from 'express'
import { getChartData } from '@/controllers/dashboard/generalStats.dashboard.controller'

function llamar(chartType: string) {
  const req = {
    params: { venueId: 'v1', chartType },
    query: { fromDate: '2025-03-06T06:00:00.000Z', toDate: '2025-03-07T05:59:59.999Z' },
    authContext: { userId: 'staff-1', venueId: 'v1', role: 'WAITER' },
  } as unknown as Request<{ venueId: string; chartType: string }>
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() } as unknown as Response
  const next = jest.fn() as unknown as NextFunction
  return { req, res, next }
}

describe('getChartData · permiso de Reservaciones para «reservation-overview»', () => {
  beforeEach(() => {
    mockTienePermiso.mockReset()
    mockGetChartData.mockReset().mockResolvedValue({ reservations: [], summary: {}, total: 0, byStatus: {} })
  })

  it('sin reservations:read → 403 con mensaje en español y no calcula nada', async () => {
    mockTienePermiso.mockResolvedValue(false)
    const { req, res, next } = llamar('reservation-overview')

    await getChartData(req as any, res, next)

    expect(mockTienePermiso).toHaveBeenCalledWith(req, 'reservations:read')
    expect(next).toHaveBeenCalledTimes(1)
    const error = (next as jest.Mock).mock.calls[0][0]
    expect(error.statusCode).toBe(403)
    expect(error.message).toBe('Necesitas permiso de Reservaciones para ver esta gráfica')
    expect(mockGetChartData).not.toHaveBeenCalled()
    expect(res.status).not.toHaveBeenCalled()
  })

  it('con reservations:read → 200 con los datos de la gráfica', async () => {
    mockTienePermiso.mockResolvedValue(true)
    const { req, res, next } = llamar('reservation-overview')

    await getChartData(req as any, res, next)

    expect(mockGetChartData).toHaveBeenCalledWith('v1', 'reservation-overview', req.query, { diaDeNegocio: false })
    expect(res.status).toHaveBeenCalledWith(200)
    expect(res.json).toHaveBeenCalledWith({ reservations: [], summary: {}, total: 0, byStatus: {} })
    expect(next).not.toHaveBeenCalled()
  })

  it('otra gráfica no pregunta el permiso de Reservaciones', async () => {
    const { req, res, next } = llamar('peak-hours')

    await getChartData(req as any, res, next)

    expect(mockTienePermiso).not.toHaveBeenCalled()
    expect(mockGetChartData).toHaveBeenCalledWith('v1', 'peak-hours', req.query, { diaDeNegocio: false })
    expect(res.status).toHaveBeenCalledWith(200)
    expect(next).not.toHaveBeenCalled()
  })
})
