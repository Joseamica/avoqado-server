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

  // hz:b269897f:D1, dirección 1: cada renglón dice cuántos «Ya recibidos» vio quien capturó; el SERVIDOR lo compara bajo el candado.
  it('🔴 pasa lo que vio quien recibe («Ya recibidos» al capturar) a receiveStock', async () => {
    const res = await request(app)
      .post(RUTA)
      .set('Idempotency-Key', 'envio-123')
      .send({ items: [{ itemId: 'item-1', receivedQuantity: 1.1, quantityReceivedBefore: 0.6 }] })

    expect(res.status).toBe(200)
    expect((receiveStock as jest.Mock).mock.calls[0][2]).toEqual([{ itemId: 'item-1', receivedQuantity: 1.1, quantityReceivedBefore: 0.6 }])
  })

  it('sin lo que vio (ausente o null), sigue como hoy', async () => {
    const res = await request(app)
      .post(RUTA)
      .set('Idempotency-Key', 'envio-123')
      .send({ items: [{ itemId: 'item-1', receivedQuantity: 1.1, quantityReceivedBefore: null }] })

    expect(res.status).toBe(200)
    expect((receiveStock as jest.Mock).mock.calls[0][2][0].quantityReceivedBefore).toBeUndefined()
  })

  it.each([[-1], ['0'], [0.0004], [true], [{}]])('🔴 lo que vio no es un número válido (%p): 400 sin tocar nada', async vio => {
    const res = await request(app)
      .post(RUTA)
      .set('Idempotency-Key', 'envio-123')
      .send({ items: [{ itemId: 'item-1', receivedQuantity: 1.1, quantityReceivedBefore: vio }] })

    expect(res.status).toBe(400)
    expect(res.body).toEqual({ success: false, message: 'Lo recibido que viste no es válido' })
    expect(receiveStock).not.toHaveBeenCalled()
  })

  // hz:8c61d087:D1: el envío pesado va a su propia ruta, para que un SERVIDOR sin ella conteste 404 en vez de tirar las pesadas.
  it('🔴 `/receive-weighed-delivery` es la misma recepción, con sus pesadas y con el número obligatorio', async () => {
    const PESADAS = RUTA.replace('receive-delivery', 'receive-weighed-delivery')
    const pesadas = [{ empaques: 2, bruto: 45, empaqueVacio: 4, nota: 43 }]
    const items = [{ itemId: 'item-1', receivedQuantity: 2, quantityReceivedBefore: 0, pesadas }]

    expect((await request(app).post(PESADAS).send({ items })).status).toBe(400)
    expect(receiveStock).not.toHaveBeenCalled()

    expect((await request(app).post(PESADAS).set('Idempotency-Key', 'envio-123').send({ items })).status).toBe(200)
    expect(receiveStock).toHaveBeenCalledWith('po-1', 'venue-1', items, 'gerente-1', 'envio-123', { permitirBorrador: true })
    expect(mockPermisos).toContain('inventory:update')
  })
})
