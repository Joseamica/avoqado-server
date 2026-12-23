/**
 * hz:117e7d39:D6 (T3 Minor 3): la marca `diaDeNegocio=1` del panel nuevo tiene que llegar al SERVICIO por las rutas de verdad (su
 * validación, sus candados y su controlador), no sólo en la prueba del controlador. Si un esquema estricto la tirara en el camino, la
 * pantalla volvería a la medianoche sin avisar. Se simulan sólo la sesión, el permiso, el plan y el servicio final.
 */
import express, { type NextFunction, type Request, type Response } from 'express'
import request from 'supertest'

import { prismaMock } from '@tests/__helpers__/setup'

jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  authenticateTokenMiddleware: (req: Request, _res: Response, next: NextFunction) => {
    ;(req as any).authContext = { userId: 'staff-1', orgId: 'org-1', venueId: 'venue-1', role: 'OWNER' }
    next()
  },
}))
jest.mock('@/middlewares/checkPermission.middleware', () => ({
  ...jest.requireActual('@/middlewares/checkPermission.middleware'),
  checkPermission: () => (_req: Request, _res: Response, next: NextFunction) => next(),
}))
jest.mock('@/middlewares/checkFeatureAccess.middleware', () => ({
  ...jest.requireActual('@/middlewares/checkFeatureAccess.middleware'),
  checkFeatureAccess: () => (_req: Request, _res: Response, next: NextFunction) => next(),
}))
const mockTender = jest.fn()
jest.mock('@/services/dashboard/tenderType.dashboard.service', () => ({
  ...jest.requireActual('@/services/dashboard/tenderType.dashboard.service'),
  getTenderCommissionsReport: (...a: unknown[]) => mockTender(...a),
}))
const mockPromociones = jest.fn()
jest.mock('@/services/dashboard/promotion-sales.dashboard.service', () => ({
  ...jest.requireActual('@/services/dashboard/promotion-sales.dashboard.service'),
  getPromotionSales: (...a: unknown[]) => mockPromociones(...a),
}))
const mockUpsell = jest.fn()
jest.mock('@/services/upsell/upsellImpression.service', () => ({
  ...jest.requireActual('@/services/upsell/upsellImpression.service'),
  getPerformance: (...a: unknown[]) => mockUpsell(...a),
}))

import dashboardRoutes from '@/routes/dashboard.routes'

const app = express()
app.use(express.json())
app.use('/api/v1/dashboard', dashboardRoutes)
app.use((e: any, _req: Request, res: Response, _next: NextFunction) => res.status(e.statusCode ?? 500).json({ message: e.message }))

const V = '/api/v1/dashboard/venues/venue-1'
const R = '/api/v1/dashboard/reports/venues/venue-1'
const DIA = 'from=2026-12-05&to=2026-12-05'

beforeEach(() => {
  mockTender.mockReset().mockResolvedValue({ rows: [] })
  mockPromociones.mockReset().mockResolvedValue({ promotions: [] })
  mockUpsell.mockReset().mockResolvedValue({})
  prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' } as any)
})

describe('la marca del día de negocio llega al servicio por la ruta', () => {
  it('Tipos de pago · «lo que te costaron»: con la marca, el servicio la recibe; sin ella, no', async () => {
    expect((await request(app).get(`${V}/tender-types/commissions?${DIA}&diaDeNegocio=1`)).status).toBe(200)
    expect(mockTender).toHaveBeenLastCalledWith('venue-1', { from: '2026-12-05', to: '2026-12-05', diaDeNegocio: true })
    expect((await request(app).get(`${V}/tender-types/commissions?${DIA}`)).status).toBe(200)
    expect(mockTender).toHaveBeenLastCalledWith('venue-1', { from: '2026-12-05', to: '2026-12-05', diaDeNegocio: false })
  })

  it('Promociones: con la marca, el servicio la recibe; sin ella, no', async () => {
    const rango = 'startDate=2026-12-05T10:00:00.000Z&endDate=2026-12-06T09:59:59.999Z'
    expect((await request(app).get(`${R}/promotions?${rango}&diaDeNegocio=1`)).status).toBe(200)
    expect(mockPromociones).toHaveBeenLastCalledWith('venue-1', expect.objectContaining({ diaDeNegocio: true }))
    expect((await request(app).get(`${R}/promotions?${rango}`)).status).toBe(200)
    expect(mockPromociones).toHaveBeenLastCalledWith('venue-1', expect.objectContaining({ diaDeNegocio: false }))
  })

  it('Sugerencias de venta · desempeño: con la marca, el día va de las 4:00 a las 3:59:59.999; sin ella, de medianoche', async () => {
    expect((await request(app).get(`${V}/upsell-performance?${DIA}&diaDeNegocio=1`)).status).toBe(200)
    expect(mockUpsell).toHaveBeenLastCalledWith('venue-1', new Date('2026-12-05T10:00:00.000Z'), new Date('2026-12-06T09:59:59.999Z'))
    expect((await request(app).get(`${V}/upsell-performance?${DIA}`)).status).toBe(200)
    expect(mockUpsell).toHaveBeenLastCalledWith('venue-1', new Date('2026-12-05T06:00:00.000Z'), new Date('2026-12-06T05:59:59.999Z'))
  })
})
