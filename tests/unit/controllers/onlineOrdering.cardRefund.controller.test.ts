// F1 (revisión final, pedidos en línea fase 2): el contrato de «Devolver a la tarjeta» — la llave en el encabezado
// `Idempotency-Key` (como la TPV), el monto en PESOS — con el esquema y el controlador REALES; el servicio, simulado.
import express from 'express'
import request from 'supertest'
import { validateRequest } from '@/middlewares/validation'
import { cardRefundSchema } from '@/schemas/online-ordering.schema'

const mockRefund = jest.fn()
const mockLista = jest.fn()
const mockEfecto = jest.fn()
const mockCredito = jest.fn()
jest.mock('@/services/online-ordering/card/refund.service', () => ({
  __esModule: true,
  refundCardOnlineOrder: (...a: unknown[]) => mockRefund(...a),
  listCardRefunds: (...a: unknown[]) => mockLista(...a),
  efectoDeDevolverUnPedido: (...a: unknown[]) => mockEfecto(...a),
  creditoDeDevolverUnPedido: (...a: unknown[]) => mockCredito(...a),
  resolveReversedCardRefund: jest.fn(),
}))

import { listCardRefundsHandler, refundCardHandler } from '@/controllers/dashboard/onlineOrdering.dashboard.controller'

const app = express()
app.use(express.json())
app.use((req: any, _res, next) => {
  req.authContext = { userId: 'staff-1' }
  next()
})
app.post('/venues/:venueId/online-ordering/orders/:orderId/card-refund', validateRequest(cardRefundSchema), refundCardHandler)
app.get('/venues/:venueId/online-ordering/orders/:orderId/card-refunds', listCardRefundsHandler)
app.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode ?? 500).json({ message: err.message, code: err.code }))

const URL_ = '/venues/cvenue000000000000000001/online-ordering/orders/corder000000000000000001/card-refund'
const KEY = 'llave-del-panel-0001'
const body = (o: Record<string, unknown> = {}) => ({ amount: '125.50', reason: 'CANCELLED_ORDER', expectedLatestRefundId: null, ...o })

beforeEach(() => {
  mockRefund.mockReset()
  mockRefund.mockResolvedValue({ status: 'RECORDED', cardRefundStatus: 'RECORDED', cardRefundId: 'cr1', refundId: 'p1', replay: false })
})

describe('POST …/card-refund: lo último que vio el operador', () => {
  it('es obligatorio: sin él → 400 sin llamar al servicio', async () => {
    const { expectedLatestRefundId: _sinVista, ...sinVista } = body()
    const r = await request(app).post(URL_).set('Idempotency-Key', KEY).send(sinVista)
    expect(r.status).toBe(400)
    expect(r.body.message).toContain('Falta el último reembolso que viste')
    expect(mockRefund).not.toHaveBeenCalled()
  })

  it.each([[123], ['']])('un valor raro (%j) → 400 en español', async vista => {
    const r = await request(app)
      .post(URL_)
      .set('Idempotency-Key', KEY)
      .send(body({ expectedLatestRefundId: vista }))
    expect(r.status).toBe(400)
    expect(r.body.message).toContain('El último reembolso que viste')
    expect(mockRefund).not.toHaveBeenCalled()
  })

  it.each([[null], ['cr-la-ultima-que-vio']])('llega tal cual al servicio: %s', async vista => {
    const r = await request(app)
      .post(URL_)
      .set('Idempotency-Key', KEY)
      .send(body({ expectedLatestRefundId: vista }))
    expect(r.status).toBe(200)
    expect(mockRefund.mock.calls[0][0].expectedLatestRefundId).toBe(vista)
  })
})

describe('POST …/card-refund: llave y monto', () => {
  it('la llave en el encabezado Idempotency-Key basta (el cuerpo ya no la exige); el monto llega en pesos', async () => {
    const r = await request(app).post(URL_).set('Idempotency-Key', KEY).send(body())
    expect(r.status).toBe(200)
    expect(mockRefund).toHaveBeenCalledTimes(1)
    const arg = mockRefund.mock.calls[0][0]
    expect(arg).toMatchObject({ idempotencyKey: KEY, staffId: 'staff-1', reason: 'CANCELLED_ORDER' })
    expect(arg.amount.toFixed(2)).toBe('125.50') // pesos, nunca centavos
  })

  it('la llave en el cuerpo sigue sirviendo (clientes de antes)', async () => {
    const r = await request(app)
      .post(URL_)
      .send(body({ idempotencyKey: KEY }))
    expect(r.status).toBe(200)
    expect(mockRefund.mock.calls[0][0].idempotencyKey).toBe(KEY)
  })

  it('las dos iguales → pasa; distintas → 400 IDEMPOTENCY_KEY_MISMATCH sin llamar al servicio', async () => {
    expect(
      (
        await request(app)
          .post(URL_)
          .set('Idempotency-Key', KEY)
          .send(body({ idempotencyKey: KEY }))
      ).status,
    ).toBe(200)
    const r = await request(app)
      .post(URL_)
      .set('Idempotency-Key', KEY)
      .send(body({ idempotencyKey: 'otra-llave-0002' }))
    expect(r.status).toBe(400)
    expect(r.body.code).toBe('IDEMPOTENCY_KEY_MISMATCH')
    expect(mockRefund).toHaveBeenCalledTimes(1)
  })

  it('sin llave en ningún lado → 400 sin llamar al servicio', async () => {
    const r = await request(app).post(URL_).send(body())
    expect(r.status).toBe(400)
    expect(r.body.message).toMatch(/Idempotency-Key/)
    expect(mockRefund).not.toHaveBeenCalled()
  })

  it('una llave mal formada en el encabezado → 400 sin llamar al servicio', async () => {
    const r = await request(app).post(URL_).set('Idempotency-Key', 'corta').send(body())
    expect(r.status).toBe(400)
    expect(mockRefund).not.toHaveBeenCalled()
  })
})

describe('POST …/card-refund: el destino (D661, Task 5)', () => {
  it('sin destino llega como tarjeta (CARD); CARD y STORE_CREDIT llegan tal cual', async () => {
    await request(app).post(URL_).set('Idempotency-Key', KEY).send(body())
    expect(mockRefund.mock.calls[0][0].destino).toBe('CARD')
    for (const destino of ['CARD', 'STORE_CREDIT']) {
      mockRefund.mockClear()
      const r = await request(app).post(URL_).set('Idempotency-Key', KEY).send(body({ destino }))
      expect(r.status).toBe(200)
      expect(mockRefund.mock.calls[0][0].destino).toBe(destino)
    }
  })

  it('un destino desconocido → 400 en español sin llamar al servicio', async () => {
    const r = await request(app)
      .post(URL_)
      .set('Idempotency-Key', KEY)
      .send(body({ destino: 'CASH' }))
    expect(r.status).toBe(400)
    expect(r.body.message).toContain('El destino del reembolso')
    expect(mockRefund).not.toHaveBeenCalled()
  })

  it('el 400 FULL_REFUND_ONLY y el 409 PRINT_IN_FLIGHT del servicio llegan con su código y su texto', async () => {
    const { BadRequestError, ConflictError } = jest.requireActual('@/errors/AppError')
    mockRefund.mockRejectedValueOnce(
      new BadRequestError('Este pedido se devuelve completo: $250.00. No se aplicó nada.', 'FULL_REFUND_ONLY'),
    )
    const a = await request(app).post(URL_).set('Idempotency-Key', KEY).send(body())
    expect(a.status).toBe(400)
    expect(a.body).toMatchObject({ code: 'FULL_REFUND_ONLY', message: expect.stringContaining('$250.00') })
    mockRefund.mockRejectedValueOnce(new ConflictError('Se está imprimiendo la comanda; intenta en un momento', 'PRINT_IN_FLIGHT'))
    const b = await request(app).post(URL_).set('Idempotency-Key', KEY).send(body())
    expect(b.status).toBe(409)
    expect(b.body).toMatchObject({ code: 'PRINT_IN_FLIGHT', message: 'Se está imprimiendo la comanda; intenta en un momento' })
  })
})

describe('hz:be9ff982:D1 · el efecto de la devolución', () => {
  it('GET …/card-refunds: viaja junto a `data`; sin efecto («Mi equipo»), la respuesta de siempre', async () => {
    mockLista.mockResolvedValue([{ id: 'cr1' }])
    mockEfecto.mockResolvedValueOnce('EN_ESPERA').mockResolvedValueOnce(null)
    const con = await request(app).get(`${URL_}s`)
    expect(con.body).toEqual({ success: true, data: [{ id: 'cr1' }], efecto: 'EN_ESPERA' })
    expect(mockEfecto).toHaveBeenCalledWith('cvenue000000000000000001', 'corder000000000000000001')
    expect((await request(app).get(`${URL_}s`)).body).toEqual({ success: true, data: [{ id: 'cr1' }] })
  })

  it('GET …/card-refunds: dice qué pasa con el crédito de su paquete sólo si gastó alguno (hz:24d26862:D8)', async () => {
    mockLista.mockResolvedValue([])
    mockEfecto.mockResolvedValue(null)
    mockCredito.mockResolvedValueOnce('NO_REGRESA').mockResolvedValueOnce(null)
    expect((await request(app).get(`${URL_}s`)).body).toEqual({ success: true, data: [], credito: 'NO_REGRESA' })
    expect(mockCredito).toHaveBeenCalledWith('cvenue000000000000000001', 'corder000000000000000001')
    expect((await request(app).get(`${URL_}s`)).body).toEqual({ success: true, data: [] })
  })

  it('POST …/card-refund: llega al servicio como lo que se vio; sin él (panel viejo) no se inventa', async () => {
    await request(app)
      .post(URL_)
      .set('Idempotency-Key', KEY)
      .send(body({ efecto: 'SIN_LLEGADA' }))
    expect(mockRefund.mock.calls[0][0].efectoEsperado).toEqual({ efecto: 'SIN_LLEGADA' })
    await request(app).post(URL_).set('Idempotency-Key', KEY).send(body())
    expect(mockRefund.mock.calls[1][0]).not.toHaveProperty('efectoEsperado')
  })

  it('un efecto desconocido → 400 en español sin llamar al servicio', async () => {
    const r = await request(app)
      .post(URL_)
      .set('Idempotency-Key', KEY)
      .send(body({ efecto: 'CANCELADO' }))
    expect(r.status).toBe(400)
    expect(r.body.message).toContain('El efecto del reembolso')
    expect(mockRefund).not.toHaveBeenCalled()
  })
})
