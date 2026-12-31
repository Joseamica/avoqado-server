/**
 * hz:20bf198f:D15 · La terminal, el panel y la caja mandan a la vez el ticket del MISMO cobro, cada quien a otro correo. El recibo es uno
 * solo y guarda un correo: cada envío debe salir al que pidió su pantalla.
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import emailService from '@/services/email.service'
import * as caja from '@/controllers/mobile/receipt.mobile.controller'
import * as terminal from '@/controllers/tpv/payment.tpv.controller'
import * as panel from '@/controllers/dashboard/payment.dashboard.controller'

const url = new URL(process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? '')
if (!['localhost', '127.0.0.1'].includes(url.hostname) || /\/av-db-25$/.test(url.pathname)) throw new Error('Sólo en una base desechable')

const s = randomUUID().slice(0, 8)
let organizationId: string
let venueId: string
let paymentId: string

beforeAll(async () => {
  organizationId = (await prisma.organization.create({ data: { name: s, email: `t-${s}@x.test`, phone: '5500000000' } })).id
  venueId = (await prisma.venue.create({ data: { organizationId, name: s, slug: `t-${s}`, seatCapExempt: true } })).id
  const order = await prisma.order.create({
    data: { venueId, orderNumber: `T-${s}`, subtotal: 100, taxAmount: 0, total: 100, status: 'COMPLETED', paymentStatus: 'PAID' },
  })
  const pago = { venueId, orderId: order.id, amount: 100, tipAmount: 0, method: 'CASH' as const, status: 'COMPLETED' as const }
  paymentId = (await prisma.payment.create({ data: { ...pago, feePercentage: 0, feeAmount: 0, netAmount: 100 } })).id
})

afterAll(async () => {
  if (!venueId) return
  await prisma.digitalReceipt.deleteMany({ where: { paymentId } })
  await prisma.payment.deleteMany({ where: { venueId } })
  await prisma.order.deleteMany({ where: { venueId } })
  await prisma.venue.delete({ where: { id: venueId } })
  await prisma.organization.delete({ where: { id: organizationId } })
  await prisma.$disconnect()
})

const mandar = async (controlador: any, body: object) => {
  const res: any = { status: () => res, json: () => res }
  let error: unknown
  await controlador({ params: { venueId, paymentId }, body, authContext: { userId: 'u1', venueId } }, res, (e: unknown) => (error = e))
  expect(error).toBeUndefined()
}

it('🔴 tres pantallas a la vez: a cada correo le llega uno, y el recibo guarda uno de los que sí salieron', async () => {
  const espia = jest.spyOn(emailService, 'sendReceiptEmail').mockResolvedValue(true)
  await mandar(terminal.sendPaymentReceipt, { recipientEmail: 'primero@x.test' }) // el recibo ya existe, como tras un cobro real
  for (let vuelta = 0; vuelta < 15; vuelta++) {
    espia.mockClear()
    await Promise.all([
      mandar(terminal.sendPaymentReceipt, { recipientEmail: 'ana@x.test' }),
      mandar(panel.sendPaymentReceipt, { recipientEmail: 'beto@x.test' }),
      mandar(caja.sendReceiptEmail, { paymentId, email: 'caro@x.test' }),
    ])
    expect(espia.mock.calls.map(c => c[0]).sort()).toEqual(['ana@x.test', 'beto@x.test', 'caro@x.test'])
  }
  const recibos = await prisma.digitalReceipt.findMany({ where: { paymentId } })
  expect(recibos).toHaveLength(1)
  expect(recibos[0]).toMatchObject({ status: 'SENT' })
  expect(['ana@x.test', 'beto@x.test', 'caro@x.test']).toContain(recibos[0].recipientEmail)
})
