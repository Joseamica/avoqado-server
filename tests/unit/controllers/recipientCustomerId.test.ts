/** hz:e255fb63:D1 · Quien no ve el contacto dice a QUÉ cliente: el recibo sale a su ficha y la reserva se lleva su contacto. */
const mockVe = jest.fn()
jest.mock('@/middlewares/veElContacto', () => ({ veElContacto: (...a: unknown[]) => mockVe(...a) }))
jest.mock('@/services/customers/contactoDeLaFicha', () => ({
  contactoParaElRecibo: jest.fn(async (_v: string, _c: string, campo: string) => (campo === 'phone' ? '5512345678' : 'ficha@correo.mx')),
  conContactoDeLaFicha: jest.fn(async (_v: string, r: object) => ({ ...r, guestPhone: '5512345678' })),
}))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    digitalReceipt: { findUnique: jest.fn(), update: jest.fn() },
    payment: { findFirst: jest.fn().mockResolvedValue({ id: 'pago', venueId: 'v1' }) },
  },
}))
jest.mock('@/services/whatsapp.service', () => ({ __esModule: true, sendReceiptWhatsApp: jest.fn() }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({
  __esModule: true,
  generateAndStoreReceipt: jest.fn().mockResolvedValue({ id: 'r1', accessKey: 'k1', dataSnapshot: {} }),
  sendReceiptByEmail: jest.fn().mockResolvedValue({ status: 'SENT' }),
}))
jest.mock('@/services/dashboard/reservation.dashboard.service', () => ({ createReservation: jest.fn().mockResolvedValue({}) }))
jest.mock('@/services/dashboard/classSession.dashboard.service', () => ({
  addAttendee: jest.fn().mockResolvedValue({ reservation: {}, orderId: null }),
}))

import * as caja from '@/controllers/mobile/receipt.mobile.controller'
import * as terminal from '@/controllers/tpv/payment.tpv.controller'
import * as panel from '@/controllers/dashboard/payment.dashboard.controller'
import { createReservation } from '@/controllers/dashboard/reservation.dashboard.controller'
import { addAttendee } from '@/controllers/dashboard/classSession.dashboard.controller'
import { createReservation as guardarReserva } from '@/services/dashboard/reservation.dashboard.service'
import { addAttendee as inscribir } from '@/services/dashboard/classSession.dashboard.service'
import { contactoParaElRecibo } from '@/services/customers/contactoDeLaFicha'
import { generateAndStoreReceipt, sendReceiptByEmail } from '@/services/dashboard/receipt.dashboard.service'
import { sendReceiptWhatsApp } from '@/services/whatsapp.service'
import { sendReceiptBodySchema, sendWhatsAppReceiptBodySchema } from '@/schemas/tpv.schema'
import prisma from '@/utils/prismaClient'

const recibos = prisma.digitalReceipt as any
const llamar = async (controlador: any, body: object) => {
  const res: any = { status: jest.fn(() => res), json: jest.fn(() => res) }
  const next = jest.fn()
  await controlador({ params: { venueId: 'v1', paymentId: 'pago', sessionId: 's1' }, body, authContext: { userId: 'u1' } }, res, next)
  expect(next).not.toHaveBeenCalled()
  return res
}
beforeEach(() => {
  jest.clearAllMocks()
  recibos.findUnique.mockResolvedValue({ id: 'r1', accessKey: 'k1', payment: { venueId: 'v1' }, dataSnapshot: {} })
})

const correoGenerado = () => (generateAndStoreReceipt as jest.Mock).mock.calls[0].at(-1)
const correoGuardado = () => recibos.update.mock.calls[0][0].data.recipientEmail
// Al mandar va el de la petición, no el que haya quedado guardado en el recibo (hz:20bf198f:D15).
const correoMandado = () => (sendReceiptByEmail as jest.Mock).mock.calls[0]?.[1]
const whatsapp = () => (sendReceiptWhatsApp as jest.Mock).mock.calls[0][0]

describe.each([
  ['caja, correo', caja.sendReceiptEmail, 'email', 'otro@correo.mx', 'ficha@correo.mx', correoGuardado],
  ['caja, WhatsApp', caja.sendReceiptWhatsapp, 'phone', '3399998888', '5512345678', whatsapp],
  ['terminal, correo', terminal.sendPaymentReceipt, 'recipientEmail', 'otro@correo.mx', 'ficha@correo.mx', correoGenerado],
  ['terminal, WhatsApp', terminal.sendPaymentReceiptWhatsApp, 'recipientPhone', '3399998888', '5512345678', whatsapp],
  ['panel, correo', panel.sendPaymentReceipt, 'recipientEmail', 'otro@correo.mx', 'ficha@correo.mx', correoGenerado],
])('%s', (_, controlador, campo, escrito, deLaFicha, destino) => {
  it('con recipientCustomerId sale al de la ficha', async () => {
    await llamar(controlador, { receiptAccessKey: 'k1', recipientCustomerId: 'c1' })
    expect(destino()).toBe(deLaFicha)
    if (destino !== whatsapp) expect(correoMandado()).toBe(deLaFicha)
  })
  it('lo tecleado manda, como hoy: no se busca ninguna ficha', async () => {
    await llamar(controlador, { receiptAccessKey: 'k1', [campo]: escrito })
    expect(destino()).toBe(escrito)
    if (destino !== whatsapp) expect(correoMandado()).toBe(escrito)
    expect(contactoParaElRecibo).not.toHaveBeenCalled()
  })
})

it('sin destino: el mismo 400 de siempre', async () => {
  for (const c of [caja.sendReceiptEmail, caja.sendReceiptWhatsapp])
    expect((await llamar(c, { receiptAccessKey: 'k1' })).status).toHaveBeenCalledWith(400)
  for (const [esquema, campo] of [
    [sendReceiptBodySchema, 'recipientEmail'],
    [sendWhatsAppReceiptBodySchema, 'recipientPhone'],
  ] as const) {
    expect(esquema.safeParse({ body: { recipientCustomerId: 'c1' } }).success).toBe(true)
    expect(esquema.safeParse({ body: { [campo]: 'x', recipientCustomerId: 'c1' } }).success).toBe(false)
    expect(esquema.safeParse({ body: {} }).error?.issues).toEqual([
      expect.objectContaining({ code: 'invalid_type', received: 'undefined', path: ['body', campo] }),
    ])
  }
})

describe('reservar e inscribir', () => {
  const pedido = { customerId: 'c1', guestName: 'Ana' }
  const guardado = async (ve: boolean) => {
    mockVe.mockResolvedValue(ve)
    await llamar(createReservation, pedido)
    await llamar(addAttendee, pedido)
    return [(guardarReserva as jest.Mock).mock.calls[0][1], (inscribir as jest.Mock).mock.calls[0][2]]
  }
  it('quien no lo ve: se guarda con el contacto de la ficha', async () => {
    expect(await guardado(false)).toEqual([
      { ...pedido, guestPhone: '5512345678' },
      { ...pedido, guestPhone: '5512345678' },
    ])
  })
  it('quien sí lo ve: se guarda lo que mandó la pantalla, como hoy', async () => {
    expect(await guardado(true)).toEqual([pedido, pedido])
  })
})
