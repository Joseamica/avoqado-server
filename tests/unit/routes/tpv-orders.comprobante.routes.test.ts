import express, { type NextFunction, type Request, type Response } from 'express'
import request from 'supertest'

import { prismaMock } from '@tests/__helpers__/setup'

/**
 * hz:7ec64f51:D13 — el comprobante SPEI de un pedido de terminal.
 * 1. Abrir la liga del correo sólo LEE: `approve/check` dice qué se va a aprobar y si la liga todavía sirve. Aprueba un POST.
 * 2. El SUPERADMIN aprueba y rechaza con su sesión, sin liga.
 */
const mockApprove = jest.fn()
const mockReject = jest.fn()
jest.mock('@/services/dashboard/terminalOrder/terminalOrder.service', () => ({
  ...jest.requireActual('@/services/dashboard/terminalOrder/terminalOrder.service'),
  approveSpei: (...a: unknown[]) => mockApprove(...a),
  rejectSpei: (...a: unknown[]) => mockReject(...a),
  quienAprueba: async (id: string) => ({ id, email: 'ana@avoqado.test' }),
}))

import { signApprovalToken } from '@/services/dashboard/terminalOrder/token.service'
import publicRoutes from '@/routes/public.routes'
import superadminTpvOrders from '@/routes/superadmin/terminalOrder.routes'

process.env.TERMINAL_ORDER_TOKEN_SECRET = 'secreto-de-prueba-de-32-caracteres-x'

const SUBIDO = '2026-12-24T15:00:00.123Z'
const app = express()
app.use(express.json())
app.use('/public', publicRoutes)
app.use(
  '/superadmin/tpv-orders',
  (req: Request, _res: Response, next: NextFunction) => {
    ;(req as any).authContext = { userId: 'staff_1', role: 'SUPERADMIN' }
    next()
  },
  superadminTpvOrders,
)
app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  res.status(err.statusCode ?? 500).json({ message: err.message, code: err.code })
})

const enBase = (extra: Record<string, unknown> = {}) => ({
  orderNumber: 'AVO-0001',
  paymentStatus: 'PROOF_UPLOADED',
  totalCents: 116000,
  currency: 'MXN',
  speiProofUrl: 'https://almacen.test/proof.pdf',
  speiApprovalToken: 'otra',
  venue: { name: 'Negocio de prueba' },
  ...extra,
})

beforeEach(() => {
  mockApprove.mockReset().mockResolvedValue({ id: 'ord_1', orderNumber: 'AVO-0001', paymentStatus: 'PAID' })
  mockReject.mockReset().mockResolvedValue({ id: 'ord_1', orderNumber: 'AVO-0001', paymentStatus: 'REJECTED' })
})

describe('la liga del correo', () => {
  const liga = () => signApprovalToken({ orderId: 'ord_1', action: 'approve' })
  const check = (token: string, id = 'ord_1') => request(app).get(`/public/tpv-orders/${id}/approve/check`).query({ token })

  it('approve/check con la liga vigente: folio, negocio, monto y comprobante, sin aprobar nada', async () => {
    const token = liga()
    prismaMock.terminalOrder.findUnique.mockResolvedValue(enBase({ speiApprovalToken: token }) as any)
    prismaMock.terminalOrder.findMany.mockResolvedValue([])
    prismaMock.terminalOrder.count.mockResolvedValue(0)
    const res = await check(token)
    expect(res.status).toBe(200)
    expect(res.body.data).toEqual({
      orderId: 'ord_1',
      valid: true,
      vigente: true,
      orderNumber: 'AVO-0001',
      paymentStatus: 'PROOF_UPLOADED',
      venueName: 'Negocio de prueba',
      totalCents: 116000,
      currency: 'MXN',
      speiProofUrl: 'https://almacen.test/proof.pdf',
      otrosPedidosSpei: { pedidos: [], total: 0 },
    })
    expect(mockApprove).not.toHaveBeenCalled()
  })

  it.each([
    ['hay un comprobante más nuevo', { speiApprovalToken: 'otra' }],
    ['ya se pagó', { paymentStatus: 'PAID', speiApprovalToken: null }],
  ])('approve/check cuando %s: la liga ya no sirve y no enseña el comprobante', async (_, extra) => {
    prismaMock.terminalOrder.findUnique.mockResolvedValue(enBase(extra) as any)
    const res = await check(liga())
    expect(res.status).toBe(200)
    expect(res.body.data).toMatchObject({ vigente: false, speiProofUrl: null, paymentStatus: enBase(extra).paymentStatus })
  })

  it('approve/check: liga vencida 401, de otro pedido 403, pedido que no existe 404', async () => {
    prismaMock.terminalOrder.findUnique.mockResolvedValue(null)
    expect((await check(signApprovalToken({ orderId: 'ord_1', action: 'approve', expiresInSeconds: -1 }))).status).toBe(401)
    expect((await check(liga(), 'ord_2')).status).toBe(403)
    expect((await check(liga())).status).toBe(404)
  })

  it('aprobar es un POST', async () => {
    const token = liga()
    // Abrir la liga no aprueba: la ruta por GET ya no existe.
    expect((await request(app).get('/public/tpv-orders/ord_1/approve').query({ token })).status).toBe(404)
    expect(mockApprove).not.toHaveBeenCalled()
    const res = await request(app).post('/public/tpv-orders/ord_1/approve').query({ token })
    expect(res.status).toBe(200)
    expect(res.body.data).toEqual({ orderId: 'ord_1', orderNumber: 'AVO-0001' })
    expect(mockApprove).toHaveBeenCalledWith({ orderId: 'ord_1', approvedBy: 'magic-link', token })
  })
})

describe('el SUPERADMIN, con su sesión', () => {
  const enviar = (ruta: string, body: unknown) =>
    request(app)
      .post(`/superadmin/tpv-orders/ord_1/${ruta}`)
      .send(body as object)

  it('aprobar-comprobante: a nombre de quien aprueba, con el comprobante que tenía en pantalla', async () => {
    const res = await enviar('aprobar-comprobante', { comprobanteSubidoEn: SUBIDO })
    expect(res.status).toBe(200)
    expect(mockApprove).toHaveBeenCalledWith({
      orderId: 'ord_1',
      approvedBy: 'ana@avoqado.test',
      staffId: 'staff_1',
      comprobanteSubidoEn: new Date(SUBIDO),
    })
  })

  it('rechazar-comprobante: con su motivo', async () => {
    const res = await enviar('rechazar-comprobante', { comprobanteSubidoEn: SUBIDO, reason: 'El monto no coincide' })
    expect(res.status).toBe(200)
    expect(mockReject).toHaveBeenCalledWith({
      orderId: 'ord_1',
      rejectedBy: 'ana@avoqado.test',
      staffId: 'staff_1',
      comprobanteSubidoEn: new Date(SUBIDO),
      reason: 'El monto no coincide',
    })
  })

  it('sin la hora del comprobante, o con un motivo de menos de 5 letras, es 400 y no decide nada', async () => {
    expect((await enviar('aprobar-comprobante', {})).status).toBe(400)
    expect((await enviar('rechazar-comprobante', { reason: 'El monto no coincide' })).status).toBe(400)
    expect((await enviar('rechazar-comprobante', { comprobanteSubidoEn: SUBIDO, reason: '  no  ' })).status).toBe(400)
    expect(mockApprove).not.toHaveBeenCalled()
    expect(mockReject).not.toHaveBeenCalled()
  })

  it('🔴 el pedido y la liga traen los otros pedidos SPEI de la organización que pudo pagar el mismo depósito, y cuántos son', async () => {
    const otro = {
      id: 'ord_2',
      orderNumber: 'AVO-0002',
      paymentStatus: 'PAID',
      totalCents: 116000,
      currency: 'MXN',
      createdAt: SUBIDO,
      venue: { name: 'Sucursal Sur' },
    }
    const porRevisar = enBase({ id: 'ord_1', paymentMethod: 'SPEI', venue: { name: 'Sucursal Norte', organizationId: 'org_1' } })
    prismaMock.terminalOrder.findUnique.mockResolvedValue(porRevisar as any)
    prismaMock.terminalOrder.findMany.mockResolvedValue([otro] as any)
    prismaMock.terminalOrder.count.mockResolvedValue(31)
    const otros = { pedidos: [otro], total: 31 }
    const res = await request(app).get('/superadmin/tpv-orders/ord_1')
    expect(res.body.data.otrosPedidosSpei).toEqual(otros)
    expect(prismaMock.terminalOrder.findMany.mock.calls[0][0]).toMatchObject({
      where: {
        venue: { organizationId: 'org_1' },
        id: { not: 'ord_1' },
        paymentMethod: 'SPEI',
        paymentStatus: { in: ['PROOF_UPLOADED', 'PAID', 'REFUNDED'] },
        totalCents: 116000,
        currency: 'MXN',
      },
      take: 20,
    })

    // La liga del correo también tiene el botón «Aprobar».
    const token = signApprovalToken({ orderId: 'ord_1', action: 'approve' })
    prismaMock.terminalOrder.findUnique.mockResolvedValue({ ...porRevisar, speiApprovalToken: token } as any)
    expect((await request(app).get('/public/tpv-orders/ord_1/approve/check').query({ token })).body.data.otrosPedidosSpei).toEqual(otros)

    // Sin comprobante por revisar no hay nada que comparar.
    prismaMock.terminalOrder.findMany.mockClear()
    prismaMock.terminalOrder.findUnique.mockResolvedValue(enBase({ paymentStatus: 'PAID', paymentMethod: 'SPEI' }) as any)
    expect((await request(app).get('/superadmin/tpv-orders/ord_1')).body.data.otrosPedidosSpei).toBeNull()
    expect(prismaMock.terminalOrder.findMany).not.toHaveBeenCalled()
  })

  it('un pedido CON_DEPOSITO (lo frena la base) es 409 APRUEBA_CON_CLAVE; otro error pasa tal cual', async () => {
    mockApprove.mockRejectedValue(
      new Error('Invalid invocation: SPEI_SIN_DEPOSITO: el pedido ord_1 se aprueba con los datos de su depósito'),
    )
    const res = await enviar('aprobar-comprobante', { comprobanteSubidoEn: SUBIDO })
    expect(res.status).toBe(409)
    expect(res.body.code).toBe('APRUEBA_CON_CLAVE')

    mockApprove.mockRejectedValue(new Error('se cayó la base'))
    expect((await enviar('aprobar-comprobante', { comprobanteSubidoEn: SUBIDO })).status).toBe(500)
  })
})
