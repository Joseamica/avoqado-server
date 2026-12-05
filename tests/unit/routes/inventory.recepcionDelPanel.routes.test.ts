/**
 * «Recibir artículo» del DASHBOARD manda «cuántos llegaron ahora» con su número de envío (hz:a66e7173:D14).
 *
 * La ruta del panel llega al MISMO servicio y al MISMO controlador que la tablet (`receiveStock`, familia 2a): suma lo que llegó y,
 * con `Idempotency-Key`, un reintento por respuesta perdida no suma dos veces. Diferencias con la ruta de la tablet, a propósito:
 * pide `inventory:update` (como las otras recepciones del panel), pasa por el candado de plan del router, y el número es OBLIGATORIO.
 */
import express from 'express'
import request from 'supertest'

const mockPermisos: string[] = []
jest.mock('@/middlewares/checkPermission.middleware', () => ({
  ...jest.requireActual('@/middlewares/checkPermission.middleware'),
  checkPermission: (permiso: string) => (_req: any, _res: any, next: any) => {
    mockPermisos.push(permiso)
    next()
  },
}))
jest.mock('@/middlewares/checkFeatureAccess.middleware', () => ({
  ...jest.requireActual('@/middlewares/checkFeatureAccess.middleware'),
  checkFeatureAccess: () => (_req: any, _res: any, next: any) => next(),
}))
jest.mock('@/services/mobile/purchase-order.mobile.service', () => ({
  __esModule: true,
  receiveStock: jest.fn().mockResolvedValue({ id: 'po-1' }),
}))

import inventoryRouter from '@/routes/dashboard/inventory.routes'
import { receiveStock } from '@/services/mobile/purchase-order.mobile.service'

const app = express()
app.use(express.json())
app.use(
  '/venues/:venueId/inventory',
  (req: any, _res, next) => {
    req.authContext = { userId: 'gerente-1', venueId: 'venue-1', orgId: 'org-1', role: 'MANAGER' }
    next()
  },
  inventoryRouter,
)
app.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode ?? 500).json({ message: err.message }))

const RUTA = '/venues/venue-1/inventory/purchase-orders/po-1/receive-delivery'
const cuerpo = { items: [{ itemId: 'item-1', receivedQuantity: 1.1 }] }

describe('POST /purchase-orders/:poId/receive-delivery (recepción del panel con número)', () => {
  beforeEach(() => {
    mockPermisos.length = 0
    ;(receiveStock as jest.Mock).mockClear()
  })

  it('🔴 llega a receiveStock con lo que llegó ahora, quién lo recibe y el número de envío', async () => {
    const res = await request(app).post(RUTA).set('Idempotency-Key', 'envio-123').send(cuerpo)

    expect(res.status).toBe(200)
    expect(receiveStock).toHaveBeenCalledWith('po-1', 'venue-1', [{ itemId: 'item-1', receivedQuantity: 1.1 }], 'gerente-1', 'envio-123', {
      permitirBorrador: true,
    })
    expect(mockPermisos).toContain('inventory:update')
  })

  it('🔴 sin número de envío se rechaza sin tocar nada: un reintento sin él sumaría dos veces', async () => {
    const res = await request(app).post(RUTA).send(cuerpo)

    expect(res.status).toBe(400)
    expect(receiveStock).not.toHaveBeenCalled()
  })

  it('un número de envío mal formado se rechaza con el mismo validador de la tablet', async () => {
    const res = await request(app).post(RUTA).set('Idempotency-Key', 'x'.repeat(129)).send(cuerpo)

    expect(res.status).toBe(400)
    expect(receiveStock).not.toHaveBeenCalled()
  })
})
