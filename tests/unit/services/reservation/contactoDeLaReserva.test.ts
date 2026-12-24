/**
 * hz:0e9fdf20:D1 (R12) · Un solo contacto: primero la ficha de la clienta y, si falta, el de la cita.
 */
const correo = jest.fn()
const whatsapp = jest.fn()
jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: { sendReservationConfirmedEmail: (...a: unknown[]) => correo(...a) },
}))
jest.mock('@/services/whatsapp.service', () => ({
  sendReservationConfirmationWhatsApp: (...a: unknown[]) => whatsapp(...a),
  formatModifiersForWhatsApp: () => '',
}))

import { Prisma } from '@prisma/client'
import { avisarCitaConfirmada } from '@/services/reservation/avisoDeCitaConfirmada'
import { contactoDeLaReserva } from '@/services/reservation/contactoDeLaReserva'
import { prismaMock } from '../../../__helpers__/setup'

const deLaCita = { guestName: null, guestPhone: '5511111111', guestEmail: 'cita@ejemplo.mx' }
const deLaFicha = { firstName: 'Ana', lastName: 'Ruiz', phone: '5522222222', email: 'ficha@ejemplo.mx' }

describe('contactoDeLaReserva', () => {
  it.each([
    ['la ficha gana', { ...deLaCita, customer: deLaFicha }, { name: 'Ana Ruiz', phone: '5522222222', email: 'ficha@ejemplo.mx' }],
    ['sin ficha, el de la cita', { ...deLaCita, customer: null }, { name: null, phone: '5511111111', email: 'cita@ejemplo.mx' }],
    [
      'cada dato por su lado, y uno vacío no cuenta',
      { ...deLaCita, customer: { ...deLaFicha, lastName: null, phone: '' } },
      { name: 'Ana', phone: '5511111111', email: 'ficha@ejemplo.mx' },
    ],
    [
      'el nombre, al revés: primero el que se dio en la cita',
      { ...deLaCita, guestName: 'Anita', customer: deLaFicha },
      { name: 'Anita', phone: '5522222222', email: 'ficha@ejemplo.mx' },
    ],
    [
      'ninguno',
      { guestName: ' ', guestPhone: null, guestEmail: '', customer: { firstName: null, lastName: ' ', phone: null, email: null } },
      { name: null, phone: null, email: null },
    ],
  ])('%s', (_caso, reserva, esperado) => {
    expect(contactoDeLaReserva(reserva)).toEqual(esperado)
  })
})

describe('avisarCitaConfirmada: a quién y cuánto falta', () => {
  const pagada = (extra: Record<string, unknown>) =>
    prismaMock.reservation.findUnique.mockResolvedValue({
      id: 'r1',
      status: 'CONFIRMED',
      depositStatus: 'PAID',
      confirmationCode: 'RES-UNO',
      cancelSecret: 'secreto',
      ...deLaCita,
      guestName: 'Ana',
      customer: deLaFicha,
      startsAt: new Date('2026-12-28T17:00:00Z'),
      productId: null,
      productIds: [],
      depositAmount: new Prisma.Decimal(200),
      refundStatus: null,
      cobroAceptado: { v: 1, total: '650.00', hoy: '0.00', enLaCita: '650.00', precioVariable: false },
      venue: { name: 'Mi estudio', slug: 'mi-estudio', timezone: 'America/Mexico_City' },
      ...extra,
    })
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.reservationModifier.findMany.mockResolvedValue([])
  })

  it('el anticipo que pidió el personal: al contacto de la ficha, y ya descontado de lo que falta', async () => {
    pagada({ depositRequestedAt: new Date() })
    await avisarCitaConfirmada('r1')
    expect(correo).toHaveBeenCalledWith('ficha@ejemplo.mx', expect.objectContaining({ depositPaidMxn: 200, owedAtVenueMxn: 450 }))
    expect(whatsapp).toHaveBeenCalledWith('5522222222', expect.anything())
  })

  it('el depósito que se pagó al reservar en línea: como siempre, al contacto que dio al reservar', async () => {
    pagada({ depositRequestedAt: null })
    await avisarCitaConfirmada('r1')
    expect(correo).toHaveBeenCalledWith('cita@ejemplo.mx', expect.objectContaining({ depositPaidMxn: 200, owedAtVenueMxn: 650 }))
    expect(whatsapp).toHaveBeenCalledWith('5511111111', expect.anything())
  })

  it.each([
    ['el anticipo que pidió el personal: saluda con el nombre de su ficha', new Date(), 'Ana Ruiz'],
    ['el depósito que se pagó al reservar en línea: como siempre', null, 'Cliente'],
  ])('sin nombre en la cita, %s', async (_caso, depositRequestedAt, customerName) => {
    pagada({ depositRequestedAt, guestName: null })
    await avisarCitaConfirmada('r1')
    expect(correo).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ customerName }))
    expect(whatsapp).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ customerName }))
  })
})
