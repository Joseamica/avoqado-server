/**
 * hz:ea4f509b:D7 — El aviso de Stripe para una cita por pagar (`metadata.type = reservation_checkout`). No confía en el objeto del
 * evento (A3): lee el pago con `leerPagoDeLaCita`, igual que el GET y el barrido, y sólo con un pago crea la cita. Si la lectura no
 * es un pago, contesta un error para que Stripe vuelva a avisar. El aviso de liga vencida cierra la cita por pagar con ESA liga (A1).
 * Los depósitos de las reservas de antes (sin ese tipo) siguen su camino de hoy.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { Prisma } from '@prisma/client'

const leerPagoDeLaCita = jest.fn()
const crearCitaPagada = jest.fn()
jest.mock('@/services/reservation/citaPagada.service', () => ({
  ...jest.requireActual('@/services/reservation/citaPagada.service'),
  leerPagoDeLaCita: (...a: unknown[]) => leerPagoDeLaCita(...a),
  crearCitaPagada: (...a: unknown[]) => crearCitaPagada(...a),
}))
const avisarCitaConfirmada = jest.fn()
jest.mock('@/services/reservation/avisoDeCitaConfirmada', () => ({
  avisarCitaConfirmada: (...a: unknown[]) => avisarCitaConfirmada(...a),
}))
const registrarCobroDelDeposito = jest.fn()
jest.mock('@/services/payments/cobroDelDeposito', () => ({
  ...jest.requireActual('@/services/payments/cobroDelDeposito'),
  registrarCobroDelDeposito: (...a: unknown[]) => registrarCobroDelDeposito(...a),
}))
jest.mock('@/services/email.service', () => ({ __esModule: true, default: {} }))

import { processStripeConnectWebhookEvent } from '@/services/payments/reservation-deposit-webhook.service'

const NEGOCIO = 'negocio-d7'
const CITA = 'cita-por-pagar-d7'
const APARTADO = 'apartado-d7'
const SESION = 'cs_d7'
const metadata = { type: 'reservation_checkout', reservationCheckoutId: CITA, reservationId: 'reserva-d7', venueId: NEGOCIO }

const aviso = (type: string, id = 'evt_d7') =>
  ({
    id,
    type,
    account: 'acct_d7',
    livemode: false,
    created: 1_765_000_000,
    data: { id: SESION, payment_status: 'paid', payment_intent: 'pi_evento', amount_total: 25_000, metadata },
  }) as any

const pagada = {
  checkoutSessionId: SESION,
  pagado: true,
  montoPagado: new Prisma.Decimal(250),
  paymentIntentId: 'pi_d7',
  pagadoEn: new Date('2026-12-07T18:00:00Z'),
}
const p2002 = () => Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })

beforeEach(() => {
  jest.clearAllMocks()
  ;(prismaMock as any).$transaction.mockImplementation(async (fn: unknown) =>
    typeof fn === 'function' ? (fn as (tx: unknown) => unknown)(prismaMock) : Promise.all(fn as unknown[]),
  )
  prismaMock.processedStripeEvent.create.mockResolvedValue({ processedAt: new Date() } as any)
  prismaMock.processedStripeEvent.deleteMany.mockResolvedValue({ count: 1 } as any)
})

describe('D7 · aviso checkout.session.completed de una cita por pagar', () => {
  it('crea la cita una vez con la lectura de Stripe (no con el evento); repetido → nada', async () => {
    // Primera entrega: sigue esperando; tras crear, ya no.
    prismaMock.reservationCheckout.findFirst.mockResolvedValueOnce({ id: CITA, venueId: NEGOCIO, status: 'ESPERANDO_PAGO' } as any)
    prismaMock.reservationCheckout.findUnique.mockResolvedValue({ status: 'CREADA' } as any)
    leerPagoDeLaCita.mockResolvedValue(pagada)
    crearCitaPagada.mockResolvedValue({ desenlace: 'CREADA', reservationId: 'reserva-d7' })

    await processStripeConnectWebhookEvent(aviso('checkout.session.completed'))

    expect(prismaMock.reservationCheckout.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: CITA, venueId: NEGOCIO } }),
    )
    expect(leerPagoDeLaCita).toHaveBeenCalledWith(CITA)
    // A3: la lectura de Stripe (pi_d7, su hora), no el objeto del evento (pi_evento).
    expect(crearCitaPagada).toHaveBeenCalledTimes(1)
    expect(crearCitaPagada).toHaveBeenCalledWith(CITA, pagada)
    expect(prismaMock.processedStripeEvent.create).toHaveBeenCalledTimes(1)
    expect(prismaMock.processedStripeEvent.deleteMany).not.toHaveBeenCalled()

    // Segunda entrega del mismo aviso: la cita por pagar ya está CREADA.
    prismaMock.reservationCheckout.findFirst.mockResolvedValueOnce({ id: CITA, venueId: NEGOCIO, status: 'CREADA' } as any)
    prismaMock.processedStripeEvent.create.mockRejectedValue(p2002())

    await expect(processStripeConnectWebhookEvent(aviso('checkout.session.completed'))).resolves.toBeUndefined()

    expect(crearCitaPagada).toHaveBeenCalledTimes(1)
    expect(leerPagoDeLaCita).toHaveBeenCalledTimes(1)
  })

  it('la lectura no es un pago (Stripe no contestó) → error para que Stripe reintente, sin crear y con el reclamo liberado', async () => {
    prismaMock.reservationCheckout.findFirst.mockResolvedValue({ id: CITA, venueId: NEGOCIO, status: 'ESPERANDO_PAGO' } as any)
    prismaMock.reservationCheckout.findUnique.mockResolvedValue({ status: 'ESPERANDO_PAGO' } as any)
    leerPagoDeLaCita.mockResolvedValue('SIN_RESPUESTA')

    await expect(processStripeConnectWebhookEvent(aviso('checkout.session.completed'))).rejects.toMatchObject({ statusCode: 503 })

    expect(crearCitaPagada).not.toHaveBeenCalled()
    expect(prismaMock.processedStripeEvent.deleteMany).toHaveBeenCalledWith({
      where: { endpoint: 'connect', stripeEventId: 'evt_d7', processedAt: expect.any(Date) },
    })
  })

  it('crear falla por la base → el error sale (Stripe reintenta) y se libera el reclamo', async () => {
    prismaMock.reservationCheckout.findFirst.mockResolvedValue({ id: CITA, venueId: NEGOCIO, status: 'ESPERANDO_PAGO' } as any)
    leerPagoDeLaCita.mockResolvedValue(pagada)
    crearCitaPagada.mockRejectedValue(new Error('se cayó la base'))

    await expect(processStripeConnectWebhookEvent(aviso('checkout.session.completed'))).rejects.toThrow('se cayó la base')

    expect(prismaMock.processedStripeEvent.deleteMany).toHaveBeenCalledTimes(1)
  })

  it('F1 (T7 m2): pago sobre una cita por pagar ya cerrada (VENCIDA) → 🚨 y UNA alerta de dinero, sin leer Stripe ni crear nada', async () => {
    prismaMock.reservationCheckout.findFirst.mockResolvedValue({
      id: CITA,
      venueId: NEGOCIO,
      status: 'VENCIDA',
      reservationId: 'reserva-d7',
    } as any)
    prismaMock.moneyAnomaly.createMany.mockResolvedValue({ count: 1 })

    await expect(processStripeConnectWebhookEvent(aviso('checkout.session.completed'))).resolves.toBeUndefined()

    expect(prismaMock.moneyAnomaly.createMany).toHaveBeenCalledWith({
      data: [
        {
          category: 'RESERVATION_CHECKOUT_PAID_AFTER_CLOSE',
          stripeEventId: `cita-por-pagar:${CITA}`,
          reservationId: 'reserva-d7',
          expectedState: { status: 'ESPERANDO_PAGO o CREADA' },
          observedState: { status: 'VENCIDA', venueId: NEGOCIO, checkoutSessionId: SESION, eventId: 'evt_d7' },
        },
      ],
      skipDuplicates: true,
    })
    expect(leerPagoDeLaCita).not.toHaveBeenCalled()
    expect(crearCitaPagada).not.toHaveBeenCalled()
  })

  it('regresión: aviso repetido de una cita por pagar ya CREADA → sin alerta', async () => {
    prismaMock.reservationCheckout.findFirst.mockResolvedValue({
      id: CITA,
      venueId: NEGOCIO,
      status: 'CREADA',
      reservationId: 'reserva-d7',
    } as any)

    await processStripeConnectWebhookEvent(aviso('checkout.session.completed'))

    expect(prismaMock.moneyAnomaly.createMany).not.toHaveBeenCalled()
  })

  it('una cita por pagar que no existe aquí (otro ambiente con la misma cuenta) → se contesta 2xx sin leer Stripe', async () => {
    prismaMock.reservationCheckout.findFirst.mockResolvedValue(null)

    await expect(processStripeConnectWebhookEvent(aviso('checkout.session.completed'))).resolves.toBeUndefined()

    expect(leerPagoDeLaCita).not.toHaveBeenCalled()
    expect(crearCitaPagada).not.toHaveBeenCalled()
    expect(prismaMock.reservation.findFirst).not.toHaveBeenCalled()
  })
})

describe('D7 · aviso checkout.session.expired de una cita por pagar', () => {
  it('→ VENCIDA con ESA liga (A1) y apartado borrado', async () => {
    prismaMock.reservationCheckout.findUnique.mockResolvedValue({ venueId: NEGOCIO, holdId: APARTADO } as any)
    prismaMock.reservationCheckout.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.slotHold.deleteMany.mockResolvedValue({ count: 1 })

    await processStripeConnectWebhookEvent(aviso('checkout.session.expired'))

    expect(prismaMock.reservationCheckout.updateMany).toHaveBeenCalledWith({
      where: { id: CITA, venueId: NEGOCIO, status: 'ESPERANDO_PAGO', checkoutSessionId: SESION },
      data: { status: 'VENCIDA' },
    })
    expect(prismaMock.slotHold.deleteMany).toHaveBeenCalledWith({ where: { id: APARTADO, venueId: NEGOCIO } })
    expect(prismaMock.reservation.updateMany).not.toHaveBeenCalled()
  })
})

describe('regresión · el depósito de una reserva de antes sigue el camino de hoy', () => {
  it('aviso completed de reservation_deposit → registra el cobro de la reserva, sin la cita por pagar', async () => {
    prismaMock.reservation.findFirst.mockResolvedValue({ id: 'r1', venueId: 'v1' } as any)
    registrarCobroDelDeposito.mockResolvedValue('CONFIRMADA')
    const evento = aviso('checkout.session.completed', 'evt_viejo')
    evento.data.metadata = { type: 'reservation_deposit' }

    await processStripeConnectWebhookEvent(evento)

    expect(registrarCobroDelDeposito).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({ reservationId: 'r1', checkoutSessionId: SESION, paymentIntentId: 'pi_evento' }),
    )
    expect(avisarCitaConfirmada).toHaveBeenCalledWith('r1')
    expect(leerPagoDeLaCita).not.toHaveBeenCalled()
    expect(prismaMock.reservationCheckout.findFirst).not.toHaveBeenCalled()
  })

  it('aviso expired de reservation_deposit → cancela la reserva vencida como hoy', async () => {
    prismaMock.reservation.updateMany.mockResolvedValue({ count: 1 })
    const evento = aviso('checkout.session.expired', 'evt_viejo_vencido')
    evento.data.metadata = { type: 'reservation_deposit' }

    await processStripeConnectWebhookEvent(evento)

    expect(prismaMock.reservation.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ checkoutSessionId: SESION, depositStatus: 'PENDING' }) }),
    )
    expect(prismaMock.reservationCheckout.updateMany).not.toHaveBeenCalled()
  })
})
