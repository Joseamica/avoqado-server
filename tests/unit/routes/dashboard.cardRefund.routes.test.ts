// hz:866db0a4:D5 — las rutas de «Reembolsar a su tarjeta» de una liga: permiso, forma y qué le llega al servicio.
import express from 'express'
import request from 'supertest'

const mockReembolsar = jest.fn()
const mockAnotar = jest.fn()
const mockTarjeta = jest.fn()
const mockCobro = jest.fn()
jest.mock('@/services/online-ordering/card/refundDeLiga.service', () => ({
  __esModule: true,
  reembolsarLigaALaTarjeta: (...a: unknown[]) => mockReembolsar(...a),
  cardRefundDelPago: (...a: unknown[]) => mockTarjeta(...a),
}))
jest.mock('@/services/dashboard/refund.dashboard.service', () => ({
  ...jest.requireActual('@/services/dashboard/refund.dashboard.service'),
  issueRefund: (...a: unknown[]) => mockAnotar(...a),
}))
jest.mock('@/services/dashboard/payment.dashboard.service', () => ({
  ...jest.requireActual('@/services/dashboard/payment.dashboard.service'),
  getPaymentById: (...a: unknown[]) => mockCobro(...a),
}))

import { getPayment } from '@/controllers/dashboard/payment.dashboard.controller'
import { authenticateTokenMiddleware } from '@/middlewares/authenticateToken.middleware'
import dashboardRouter from '@/routes/dashboard.routes'

const manejadores = (path: string) => {
  const capa = (dashboardRouter as any).stack.find((l: any) => l.route?.path === path && l.route.methods.post)
  return (capa?.route.stack ?? []).map((l: any) => l.handle)
}
const PAGO = '/venues/:venueId/payments/:paymentId'

const app = express()
app.use(express.json())
app.use((req: any, _res, next) => {
  req.authContext = { userId: 'quien-reembolsa', venueId: 'venue-del-token' }
  next()
})
// La sesión y el permiso se comprueban aparte; aquí corren el esquema y el controlador montados.
for (const ruta of [`${PAGO}/card-refund`, `${PAGO}/refund`])
  app.post(
    ruta,
    ...manejadores(ruta).filter((h: any) => h !== authenticateTokenMiddleware && !h.requiredPermission && h.name !== 'permisoDeReembolso'),
  )
app.use((e: any, _req: any, res: any, _next: any) => res.status(e.statusCode ?? 500).json({ message: e.message, code: e.code }))

const URL_ = '/venues/venue-de-la-ruta/payments/pago-1/card-refund'
const cuerpo = (o: Record<string, unknown> = {}) => ({
  amount: 50_000,
  reason: 'OTHER',
  idempotencyKey: 'llave-del-panel-0001',
  devolucionesVistas: [],
  ...o,
})

beforeEach(() => {
  jest.clearAllMocks()
  mockReembolsar.mockResolvedValue({ status: 'RECORDED', cardRefundStatus: 'RECORDED', cardRefundId: 'cr1', refundId: 'r1', replay: false })
  mockAnotar.mockResolvedValue({ refundId: 'r1' })
})

describe('POST …/payments/:paymentId/card-refund', () => {
  it('pide sesión y `payments:refund`, en ese orden y antes de todo lo demás', () => {
    const hs = manejadores(`${PAGO}/card-refund`)
    expect(hs[0]).toBe(authenticateTokenMiddleware)
    expect(hs[1].requiredPermission).toBe('payments:refund')
  })

  it('el negocio sale de la ruta, la persona de la sesión, y contesta 200 con `data`', async () => {
    const r = await request(app)
      .post(URL_)
      .send(cuerpo({ note: '  Talla  ', tipRefundCents: 0 }))
    expect(r.status).toBe(200)
    expect(r.body).toEqual({
      success: true,
      data: { status: 'RECORDED', cardRefundStatus: 'RECORDED', cardRefundId: 'cr1', refundId: 'r1', replay: false },
    })
    expect(mockReembolsar).toHaveBeenCalledWith({
      venueId: 'venue-de-la-ruta',
      paymentId: 'pago-1',
      staffId: 'quien-reembolsa',
      amount: 50_000,
      reason: 'OTHER',
      note: 'Talla',
      tipRefundCents: 0,
      idempotencyKey: 'llave-del-panel-0001',
      devolucionesVistas: [],
    })
  })

  it('por productos: renglones, reposición y propina llegan tal cual', async () => {
    const productos = { items: [{ orderItemId: 'r1', quantity: 2 }], restockItemIds: ['r1'], tipRefundCents: 2_000 }
    expect(
      (
        await request(app)
          .post(URL_)
          .send(cuerpo({ amount: undefined, ...productos }))
      ).status,
    ).toBe(200)
    expect(mockReembolsar.mock.calls[0][0]).toMatchObject(productos)
  })

  it.each([
    ['sin la lista que vio', { devolucionesVistas: undefined }, 'Faltan los reembolsos que viste'],
    ['sin llave', { idempotencyKey: undefined }, 'Falta la llave'],
    ['llave rara', { idempotencyKey: 'corta' }, 'La llave'],
    ['sin importe ni productos', { amount: undefined }, 'Indica el importe o los productos'],
    ['importe en pesos', { amount: 12.5 }, 'El importe va en centavos'],
    ['importe en cero', { amount: 0 }, 'El importe debe ser mayor que cero'],
    ['propina negativa', { tipRefundCents: -1 }, 'La propina'],
    ['motivo inventado', { reason: 'RETURNED_GOODS ' }, 'Motivo inválido'],
  ])('%s → 400 en español, sin llegar al servicio', async (_caso, cambio, mensaje) => {
    const r = await request(app).post(URL_).send(cuerpo(cambio))
    expect(r.status).toBe(400)
    expect(r.body.message).toContain(mensaje)
    expect(mockReembolsar).not.toHaveBeenCalled()
  })
})

describe('POST …/payments/:paymentId/refund («Sólo anotarlo») con lo que vio', () => {
  const anotar = (o: Record<string, unknown> = {}) =>
    request(app)
      .post('/venues/venue-de-la-ruta/payments/pago-1/refund')
      .send({ amount: 100, reason: 'OTHER', ...o })
  const regla = () => mockAnotar.mock.calls[0][0].reglasBajoCandado
  const tx = { venueSettings: { findUnique: jest.fn().mockResolvedValue(null) } }
  const cobro = { original: { tenderSystemKind: null }, existingRefunds: [{ id: 'uno' }] }

  it('la lista cambió → 409; es la de ahora → pasa', async () => {
    expect((await anotar({ devolucionesVistas: [] })).status).toBe(201)
    await expect(regla()(tx, cobro)).rejects.toMatchObject({ statusCode: 409, code: 'PACK_NEW_REFUND' })
    mockAnotar.mockClear()
    await anotar({ devolucionesVistas: ['uno'] })
    await expect(regla()(tx, cobro)).resolves.toBeUndefined()
  })

  it('sin ella (paneles viejos y apps) todo sigue igual', async () => {
    expect((await anotar()).status).toBe(201)
    await expect(regla()(tx, cobro)).resolves.toBeUndefined()
  })

  it.each([['uno'], [[1]], [{}]])('una lista rara (%j) → 400', async devolucionesVistas => {
    expect((await anotar({ devolucionesVistas })).status).toBe(400)
    expect(mockAnotar).not.toHaveBeenCalled()
  })
})

describe('GET …/payments/:paymentId agrega `cardRefund`', () => {
  const detalle = async (cobro: Record<string, unknown>) => {
    mockCobro.mockResolvedValue({ id: 'pago-1', orderId: null, ...cobro })
    const res: any = { status: jest.fn(() => res), json: jest.fn(() => res) }
    await getPayment({ params: { venueId: 'v1', paymentId: 'pago-1' } } as any, res, jest.fn())
    return res.json.mock.calls[0][0]
  }

  it('en un cobro de Stripe, con lo que diga el servicio', async () => {
    const cardRefund = { available: true, last4: '4242', refunds: [] }
    mockTarjeta.mockResolvedValue(cardRefund)
    expect(await detalle({ processor: 'stripe' })).toMatchObject({ id: 'pago-1', cardRefund })
    expect(mockTarjeta).toHaveBeenCalledWith('v1', 'pago-1')
  })

  it('si no aplica, la respuesta es la de siempre, sin el campo', async () => {
    mockTarjeta.mockResolvedValue(undefined)
    expect(await detalle({ processor: 'stripe' })).not.toHaveProperty('cardRefund')
    mockTarjeta.mockClear()
    expect(await detalle({ processor: 'blumon' })).not.toHaveProperty('cardRefund')
    expect(mockTarjeta).not.toHaveBeenCalled()
  })
})
