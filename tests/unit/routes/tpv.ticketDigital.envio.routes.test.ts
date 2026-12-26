/**
 * hz:828283a6:D10 · La terminal decía «✓ Ticket enviado» aunque no saliera: sus dos rutas contestaban 200 antes de mandar el correo o el
 * WhatsApp. Aquí corre el camino real (forma de los datos → controlador); sólo se simulan la sesión, la base y quien arma y manda.
 */
import express, { type NextFunction, type Request, type Response } from 'express'
import request from 'supertest'
import { prismaMock } from '@tests/__helpers__/setup'
import { InternalServerError } from '@/errors/AppError'

const generar = jest.fn()
const mandarCorreo = jest.fn()
const mandarWhatsApp = jest.fn()
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({
  __esModule: true,
  ...jest.requireActual('@/services/dashboard/receipt.dashboard.service'),
  generateAndStoreReceipt: (...a: unknown[]) => generar(...a),
  sendReceiptByEmail: (...a: unknown[]) => mandarCorreo(...a),
}))
jest.mock('@/services/whatsapp.service', () => ({
  __esModule: true,
  ...jest.requireActual('@/services/whatsapp.service'),
  sendReceiptWhatsApp: (...a: unknown[]) => mandarWhatsApp(...a),
}))
jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  authenticateTokenMiddleware: (req: Request, _res: Response, next: NextFunction) => {
    ;(req as any).authContext = { userId: 's1', venueId: V, orgId: 'org1', role: 'CASHIER' }
    next()
  },
}))

import tpvRoutes from '@/routes/tpv.routes'

const V = 'cmventa0000000000000000v1'
const P = 'cmventa0000000000000000p1'
const app = express()
app.use(express.json())
app.use(tpvRoutes)
app.use((err: any, _req: Request, res: Response, _next: NextFunction) => res.status(err.statusCode ?? 500).json({ message: err.message }))
const correo = () => request(app).post(`/venues/${V}/payments/${P}/send-receipt`).send({ recipientEmail: 'cliente@correo.mx' })
const whatsapp = () => request(app).post(`/venues/${V}/payments/${P}/send-whatsapp`).send({ recipientPhone: '5500000000' })

beforeEach(() => {
  prismaMock.payment.findFirst.mockResolvedValue({ id: P, venueId: V } as any)
  prismaMock.digitalReceipt.update.mockReset().mockResolvedValue({} as any)
  generar.mockReset().mockResolvedValue({ id: 'r1', accessKey: 'k1', dataSnapshot: {} })
  mandarCorreo.mockReset().mockResolvedValue({ id: 'r1', status: 'SENT' })
  mandarWhatsApp.mockReset().mockResolvedValue(true)
})

describe.each([
  ['correo', correo, mandarCorreo, 'Recibo enviado exitosamente'],
  ['WhatsApp', whatsapp, mandarWhatsApp, 'Recibo enviado por WhatsApp exitosamente'],
])('terminal · ticket por %s', (_canal, enviar, mandar, mensaje) => {
  it('🔴 contesta 200 hasta que salió, con los campos de siempre', async () => {
    let salio = () => {}
    mandar.mockReturnValue(new Promise(r => (salio = () => r(true))))
    let contesto = false
    const respuesta = enviar().then(r => ((contesto = true), r))
    await new Promise(r => setTimeout(r, 200))
    expect(mandar).toHaveBeenCalledTimes(1)
    expect(contesto).toBe(false)

    salio()
    const r = await respuesta
    expect(r.status).toBe(200)
    expect(r.body).toEqual({ success: true, receiptId: 'r1', message: mensaje })
  })

  it('🔴 si no salió, contesta error y no «enviado»', async () => {
    mandar.mockRejectedValue(new InternalServerError('no salió'))
    const r = await enviar()
    expect(r.status).toBe(500)
    expect(r.body.success).toBeUndefined()
  })

  it('un cobro de otra sucursal: 404 y no se manda nada', async () => {
    prismaMock.payment.findFirst.mockResolvedValue(null)
    expect((await enviar()).status).toBe(404)
    expect(mandar).not.toHaveBeenCalled()
  })
})

it('WhatsApp que no salió: el teléfono no queda guardado como si se le hubiera mandado', async () => {
  mandarWhatsApp.mockRejectedValue(new Error('Error al enviar WhatsApp'))
  await whatsapp()
  expect(prismaMock.digitalReceipt.update).not.toHaveBeenCalled()
})

it('WhatsApp que sí salió: el ticket queda «Enviado», como el del correo y el de la tablet', async () => {
  await whatsapp()
  expect(prismaMock.digitalReceipt.update).toHaveBeenCalledTimes(1)
  expect(prismaMock.digitalReceipt.update).toHaveBeenCalledWith({
    where: { id: 'r1' },
    data: { recipientPhone: '5500000000', status: 'SENT', sentAt: expect.any(Date) },
  })
})
