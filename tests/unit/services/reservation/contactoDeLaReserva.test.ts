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

const deLaCita = { guestPhone: '5511111111', guestEmail: 'cita@ejemplo.mx' }
const deLaFicha = { phone: '5522222222', email: 'ficha@ejemplo.mx' }

describe('contactoDeLaReserva', () => {
  it.each([
    ['la ficha gana', { ...deLaCita, customer: deLaFicha }, deLaFicha],
    ['sin ficha, el de la cita', { ...deLaCita, customer: null }, { phone: '5511111111', email: 'cita@ejemplo.mx' }],
    [
      'cada dato por su lado, y uno vacío no cuenta',
      { ...deLaCita, customer: { phone: '', email: 'ficha@ejemplo.mx' } },
      { phone: '5511111111', email: 'ficha@ejemplo.mx' },
    ],
    ['ninguno', { guestPhone: null, guestEmail: '', customer: { phone: null, email: null } }, { phone: null, email: null }],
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
      guestName: 'Ana',
      ...deLaCita,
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
})
