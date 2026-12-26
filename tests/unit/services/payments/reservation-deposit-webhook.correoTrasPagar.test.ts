import { prismaMock } from '@tests/__helpers__/setup'

const sendReservationConfirmedEmail = jest.fn()
const sendReservationConfirmationWhatsApp = jest.fn()
jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: { sendReservationConfirmedEmail: (...a: unknown[]) => sendReservationConfirmedEmail(...a) },
}))
jest.mock('@/services/whatsapp.service', () => ({
  __esModule: true,
  sendReservationConfirmationWhatsApp: (...a: unknown[]) => sendReservationConfirmationWhatsApp(...a),
  formatModifiersForWhatsApp: jest.fn(() => ''),
}))
jest.mock('@/services/payments/cobroDelDeposito', () => ({
  ...jest.requireActual('@/services/payments/cobroDelDeposito'),
  registrarCobroDelDeposito: jest.fn().mockResolvedValue('CONFIRMADA'),
}))

import { processStripeConnectWebhookEvent } from '@/services/payments/reservation-deposit-webhook.service'

/**
 * hz:cf6cbc51:D1 r5 #3: el correo de «Reservación confirmada» sale fuera de la transacción. Si en medio RECEPCIÓN cancela y Stripe
 * devuelve el anticipo, el correo ya no debe decir «confirmada» ni «A pagar en el lugar $250»: se vuelve a leer la cita al mandarlo.
 */
const aviso = {
  id: 'evt_1',
  type: 'checkout.session.completed',
  account: 'acct_1',
  livemode: false,
  data: { id: 'cs_1', payment_status: 'paid', payment_intent: 'pi_1', metadata: { type: 'reservation_deposit' } },
} as any
/** El correo sale después, sin que el aviso lo espere (hz:0f02ba7c:D5). */
const llegaElAviso = async () => {
  await processStripeConnectWebhookEvent(aviso)
  await new Promise(listo => setImmediate(listo))
}
const leida = (status: string, depositStatus: string) => ({
  id: 'r1',
  status,
  depositStatus,
  confirmationCode: 'RES-1',
  cancelSecret: 'secreto',
  guestName: 'Ana',
  guestEmail: 'ana@ejemplo.mx',
  guestPhone: '+525512345678',
  startsAt: new Date('2026-12-10T17:00:00Z'),
  productId: 'p1',
  productIds: ['p1'],
  depositAmount: 400,
  cobroAceptado: { v: 1, total: '650.00', hoy: '400.00', enLaCita: '250.00', precioVariable: false },
  venue: { name: 'Negocio', slug: 'negocio', timezone: 'America/Mexico_City' },
})

describe('correo tras pagar el anticipo (D1 r5 #3)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(prismaMock as any).$transaction.mockImplementation(async (fn: unknown) =>
      typeof fn === 'function' ? (fn as (tx: unknown) => unknown)(prismaMock) : Promise.all(fn as unknown[]),
    )
    prismaMock.processedStripeEvent.create.mockResolvedValue({} as any)
    prismaMock.reservation.findFirst.mockResolvedValue({ id: 'r1', venueId: 'v1' } as any)
    prismaMock.product.findMany.mockResolvedValue([{ id: 'p1', name: 'Corte' }] as any)
    prismaMock.reservationModifier.findMany.mockResolvedValue([])
  })

  it('cancelada y devuelta antes de mandar el correo → no sale «Reservación confirmada» ni el WhatsApp', async () => {
    prismaMock.reservation.findUnique.mockResolvedValue(leida('CANCELLED', 'REFUNDED') as any)

    await llegaElAviso()

    expect(sendReservationConfirmedEmail).not.toHaveBeenCalled()
    expect(sendReservationConfirmationWhatsApp).not.toHaveBeenCalled()
  })

  // r6 #6: RECEPCIÓN registró la llegada antes de que saliera el correo: la cita sí está pagada, el correo y el WhatsApp salen.
  it('r6 #6: llegada registrada y pagada antes del correo → el correo y el WhatsApp salen igual', async () => {
    prismaMock.reservation.findUnique.mockResolvedValue(leida('CHECKED_IN', 'PAID') as any)

    await llegaElAviso()

    expect(sendReservationConfirmedEmail).toHaveBeenCalledWith('ana@ejemplo.mx', expect.objectContaining({ depositPaidMxn: 400 }))
    expect(sendReservationConfirmationWhatsApp).toHaveBeenCalled()
  })

  // r7 #4: deshicieron la llegada y la cita volvió a «Pendiente» antes del correo: no se le dice «confirmada».
  it('r7 #4: la cita volvió a PENDING (llegada deshecha) con el anticipo pagado → no sale «Reservación confirmada»', async () => {
    prismaMock.reservation.findUnique.mockResolvedValue(leida('PENDING', 'PAID') as any)

    await llegaElAviso()

    expect(sendReservationConfirmedEmail).not.toHaveBeenCalled()
    expect(sendReservationConfirmationWhatsApp).not.toHaveBeenCalled()
  })

  // r8 #3: RECEPCIÓN la completó antes del correo: el pago es válido y el correo (con «Pagado hoy») sale igual.
  it('r8 #3: cita completada con el anticipo pagado → el correo y el WhatsApp salen', async () => {
    prismaMock.reservation.findUnique.mockResolvedValue(leida('COMPLETED', 'PAID') as any)

    await llegaElAviso()

    expect(sendReservationConfirmedEmail).toHaveBeenCalledWith('ana@ejemplo.mx', expect.objectContaining({ depositPaidMxn: 400 }))
    expect(sendReservationConfirmationWhatsApp).toHaveBeenCalled()
  })

  it('no-show con el anticipo pagado → no sale «Reservación confirmada»', async () => {
    prismaMock.reservation.findUnique.mockResolvedValue(leida('NO_SHOW', 'PAID') as any)

    await llegaElAviso()

    expect(sendReservationConfirmedEmail).not.toHaveBeenCalled()
  })

  it('regresión: sigue confirmada y pagada → el correo sale con «A pagar en el lugar $250» guardado al reservar', async () => {
    prismaMock.reservation.findUnique.mockResolvedValue(leida('CONFIRMED', 'PAID') as any)

    await llegaElAviso()

    expect(sendReservationConfirmedEmail).toHaveBeenCalledWith(
      'ana@ejemplo.mx',
      expect.objectContaining({ depositPaidMxn: 400, owedAtVenueMxn: 250 }),
    )
    expect(sendReservationConfirmationWhatsApp).toHaveBeenCalled()
  })
})
