/**
 * hz:ea4f509b:D7 — La página de la clienta con una cita por pagar. La cita con anticipo en línea sólo nace pagada: mientras paga, su
 * liga (`cancelSecret`) apunta a la cita por pagar. El GET, cancelar, cambiar horario y soltar el apartado la entienden sin cambiar la
 * página publicada: misma forma de respuesta; el GET sólo lee (nunca consulta Stripe ni crea la cita: lo hacen el aviso y el barrido,
 * H1), y cancelar a medio pago vence la liga o, si ya se pagó, crea la cita sin confirmación y la cancela con la política de siempre (A10).
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { Prisma } from '@prisma/client'
import { BadRequestError, NotFoundError } from '@/errors/AppError'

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
const getReservationSettings = jest.fn()
jest.mock('@/services/dashboard/reservationSettings.service', () => ({
  ...jest.requireActual('@/services/dashboard/reservationSettings.service'),
  getReservationSettings: (...a: unknown[]) => getReservationSettings(...a),
}))
const expireAuthorizationCheckout = jest.fn()
jest.mock('@/services/payments/provider-registry', () => ({ getProvider: () => ({ expireAuthorizationCheckout }) }))

import * as publicController from '@/controllers/public/reservation.public.controller'
import * as reservationService from '@/services/dashboard/reservation.dashboard.service'
import emailService from '@/services/email.service'
import { MOTIVO_PLAZO_VENCIDO, MOTIVO_SESION_VENCIDA } from '@/services/payments/cobroDelDeposito'
import { vencerCitaPorPagar } from '@/services/reservation/citaPorPagar.service'
import { solicitudAJson } from '@/services/reservation/citaPorPagar.tipos'

const NEGOCIO = 'negocio-d7'
const SECRETO = '00000000-0000-4000-8000-0000000000d7'
const RESERVA = 'cl000000000000000000000d7'
const CITA = 'cita-por-pagar-d7'
const APARTADO = 'apartado-d7'
const HORA = 3_600_000
const INICIO = new Date(Date.now() + 72 * HORA)
const FIN = new Date(INICIO.getTime() + HORA)
const FIN_DEL_BLOQUE = new Date(FIN.getTime() + 30 * 60_000)
const NEGOCIO_PUBLICO = { name: 'Negocio', slug: 'negocio', timezone: 'America/Mexico_City' }

const contexto = {
  paymentPolicyOverride: {
    deposits: {
      enabled: true,
      mode: 'deposit' as const,
      percentageOfTotal: null,
      fixedAmount: 250,
      requiredForPartySizeGte: null,
      paymentWindowHrs: 60,
    },
  },
  cobroAceptado: { v: 1, total: '700.00', hoy: '250.00', enLaCita: '450.00', precioVariable: false },
}
const datos = {
  startsAt: INICIO,
  endsAt: FIN,
  duration: 60,
  channel: 'WEB' as const,
  productId: 'servicio-1',
  productIds: ['servicio-1'],
  guestName: 'Ana',
  guestEmail: 'ana@ejemplo.mx',
  partySize: 1,
  specialRequests: 'Sin perfume',
  modifierSelections: [{ productId: 'servicio-1', modifierId: 'extra-1', quantity: 2 }],
}

const citaPorPagar = (o: Record<string, unknown> = {}) => ({
  id: CITA,
  venueId: NEGOCIO,
  status: 'ESPERANDO_PAGO',
  reservationId: RESERVA,
  confirmationCode: 'RES-ABC123',
  cancelSecret: SECRETO,
  solicitud: solicitudAJson({ data: datos, contexto }),
  bloqueAceptado: {
    finalEndsAt: FIN.toISOString(),
    blockedEndsAt: FIN_DEL_BLOQUE.toISOString(),
    duration: 60,
    assignedStaffId: 'prof-1',
    extras: [{ productId: 'servicio-1', modifierId: 'extra-1', name: 'Extra', quantity: 2, price: '50' }],
  },
  holdId: APARTADO,
  depositAmount: new Prisma.Decimal(250),
  ecommerceMerchantId: 'comercio-d7',
  checkoutSessionId: 'cs_d7',
  expiresAt: new Date(Date.now() + HORA),
  paymentIntentId: null,
  paidAt: null,
  lastStripeCheckAt: null,
  createdAt: new Date(Date.now() - 60_000),
  updatedAt: new Date('2026-12-07T18:00:00.000Z'),
  venue: NEGOCIO_PUBLICO,
  ...o,
})

/** Lo que devuelve `getReservationByCancelSecret` con la cita ya nacida (misma identidad que la cita por pagar). */
const reservaReal = (o: Record<string, unknown> = {}) => ({
  id: RESERVA,
  idDeLaLiga: RESERVA,
  abiertaConLigaDe: null,
  venueId: NEGOCIO,
  confirmationCode: 'RES-ABC123',
  cancelSecret: SECRETO,
  status: 'CONFIRMED',
  startsAt: INICIO,
  endsAt: FIN,
  duration: 60,
  partySize: 1,
  guestName: 'Ana',
  guestEmail: 'ana@ejemplo.mx',
  venue: NEGOCIO_PUBLICO,
  product: { id: 'servicio-1', name: 'Corte', price: new Prisma.Decimal(600) },
  productId: 'servicio-1',
  productIds: ['servicio-1'],
  assignedStaff: { id: 'prof-1', firstName: 'Lu', lastName: 'Paz' },
  assignedStaffId: 'prof-1',
  table: null,
  specialRequests: 'Sin perfume',
  depositAmount: new Prisma.Decimal(250),
  depositStatus: 'PAID',
  refundStatus: null,
  cobroAceptado: contexto.cobroAceptado,
  classSessionId: null,
  changedToReservationId: null,
  ...o,
})

const lecturaPagada = {
  checkoutSessionId: 'cs_d7',
  pagado: true,
  montoPagado: new Prisma.Decimal(250),
  paymentIntentId: 'pi_d7',
  pagadoEn: new Date(),
}

const ajustes = (cancelacion: Record<string, unknown> = {}) => ({
  cancellation: {
    allowCustomerCancel: true,
    minHoursBeforeStart: 2,
    allowCustomerReschedule: true,
    creditRefundMode: 'ALWAYS',
    creditFreeRefundHoursBefore: 24,
    creditLateRefundPercent: 0,
    ...cancelacion,
  },
})

const noExiste = () => new NotFoundError('Reservación no encontrada')

function llamar(
  handler: (req: any, res: any, next: any) => Promise<unknown>,
  o: { params?: Record<string, string>; body?: Record<string, unknown>; query?: Record<string, string> } = {},
) {
  const req: any = { params: { venueSlug: 'negocio', cancelSecret: SECRETO, ...o.params }, body: o.body ?? {}, query: o.query ?? {} }
  const res: any = { json: jest.fn(), status: jest.fn(), end: jest.fn() }
  res.status.mockReturnValue(res)
  const next = jest.fn()
  return { req, res, next, promesa: handler(req, res, next) }
}

/** Llaves y tipos (como llegan a la página, en JSON) de una respuesta; de un arreglo basta su primer renglón. */
const firma = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.slice(0, 1).map(firma)
  if (v === null) return 'null'
  if (typeof v === 'object') {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, x]) => [k, firma(x)]),
    )
  }
  return typeof v
}
const comoJson = (v: unknown) => JSON.parse(JSON.stringify(v))

let leerLaReserva: jest.SpyInstance
let cancelarLaReserva: jest.SpyInstance

beforeEach(() => {
  jest.useRealTimers()
  prismaMock.$transaction.mockReset().mockImplementation(async (fn: any) => fn(prismaMock))
  prismaMock.$executeRaw.mockReset().mockResolvedValue(0)
  prismaMock.$queryRaw.mockReset().mockResolvedValue([{ id: APARTADO }])
  prismaMock.reservationCheckout.findFirst.mockReset().mockResolvedValue(citaPorPagar())
  prismaMock.reservationCheckout.findUnique.mockReset().mockResolvedValue(citaPorPagar())
  prismaMock.reservationCheckout.updateMany.mockReset().mockResolvedValue({ count: 1 })
  prismaMock.slotHold.deleteMany.mockReset().mockResolvedValue({ count: 1 })
  prismaMock.ecommerceMerchant.findFirst.mockReset().mockResolvedValue({ id: 'comercio-d7', provider: { code: 'STRIPE_CONNECT' } })
  prismaMock.product.findMany
    .mockReset()
    .mockResolvedValue([{ id: 'servicio-1', name: 'Corte', price: new Prisma.Decimal(600), duration: 60 }])
  prismaMock.staff.findUnique.mockReset().mockResolvedValue({ firstName: 'Lu', lastName: 'Paz' })
  prismaMock.creditTransaction.findMany.mockReset().mockResolvedValue([])
  prismaMock.creditTransaction.aggregate.mockReset().mockResolvedValue({ _sum: { quantity: null } } as any) // hz:6ecaa6e1:D2: la cancelada cuenta lo devuelto
  prismaMock.reservationModifier.findMany
    .mockReset()
    .mockResolvedValue([{ id: 'rm-1', productId: 'servicio-1', name: 'Extra', quantity: 2, price: new Prisma.Decimal(50) }])
  prismaMock.reservation.findFirst.mockReset().mockResolvedValue(null)
  getReservationSettings.mockReset().mockResolvedValue(ajustes())
  leerPagoDeLaCita.mockReset().mockResolvedValue('ABIERTA')
  crearCitaPagada.mockReset().mockResolvedValue({ desenlace: 'CREADA', reservationId: RESERVA })
  avisarCitaConfirmada.mockReset().mockResolvedValue(undefined)
  expireAuthorizationCheckout.mockReset().mockResolvedValue(undefined)
  leerLaReserva = jest.spyOn(reservationService, 'getReservationByCancelSecret').mockRejectedValue(noExiste())
  cancelarLaReserva = jest.spyOn(reservationService, 'cancelReservation')
  jest.spyOn(emailService, 'sendReservationCancelledEmail').mockResolvedValue(undefined as any)
})

afterEach(() => {
  jest.useRealTimers()
  leerLaReserva.mockRestore()
  cancelarLaReserva.mockRestore()
})

// Son los mismos rechazos de `rescheduleClassReservation` (`DEPOSIT_NOT_SETTLED`): la página no ofrece lo que al final se le niega.
describe('hz:0f02ba7c:D9 · «Cambiar horario» de lo que se paga al reservar en línea', () => {
  it.each([
    [
      'una clase sin pagar',
      { classSessionId: 'clase-1', depositStatus: 'PENDING', status: 'PENDING' },
      { allowed: false, reason: 'DEPOSIT_PENDING' },
    ],
    [
      'una clase con el pago en disputa',
      { classSessionId: 'clase-1', depositStatus: 'DISPUTED' },
      { allowed: false, reason: 'DEPOSIT_DISPUTED' },
    ],
    ['una clase pagada', { classSessionId: 'clase-1', depositStatus: 'PAID' }, { allowed: true }],
    ['una cita con el pago en disputa', { depositStatus: 'DISPUTED' }, { allowed: true }],
  ])('%s', async (_caso, reserva, esperado) => {
    leerLaReserva.mockResolvedValueOnce(reservaReal(reserva))
    const { res, promesa } = llamar(publicController.getReservation)
    await promesa
    const { allowed, reason } = comoJson(res.json.mock.calls[0][0]).reschedule
    expect({ allowed, ...(reason && { reason }) }).toEqual(esperado)
  })
})

describe('D7 · GET de la liga de la clienta con una cita por pagar', () => {
  it('GET de una cita por pagar responde PENDING/PENDING con las llaves de hoy, sin reschedule y con cancellation.allowed', async () => {
    // La forma de hoy: la misma cita ya nacida, por el camino de siempre.
    const seLoQueda = { forfeitDeposit: true, minHoursBeforeStart: 1 }
    getReservationSettings.mockResolvedValue(ajustes(seLoQueda))
    leerLaReserva.mockResolvedValueOnce(reservaReal())
    const hoy = llamar(publicController.getReservation)
    await hoy.promesa
    const deHoy = comoJson(hoy.res.json.mock.calls[0][0])
    expect(deHoy.reschedule).toBeDefined()
    delete deHoy.reschedule

    // La política no deja cancelar en línea: abandonar una liga sin pagar no depende de ella.
    getReservationSettings.mockResolvedValue(ajustes({ ...seLoQueda, allowCustomerCancel: false }))
    const { res, next, promesa } = llamar(publicController.getReservation)
    await promesa
    expect(next).not.toHaveBeenCalled()
    const pendiente = comoJson(res.json.mock.calls[0][0])
    // hz:0f02ba7c:D5: por pagar se puede pagar desde aquí; ya nacida y pagada, no. Los dos valores ya existían.
    expect([deHoy.depositPayable, pendiente.depositPayable]).toEqual([
      { ok: false, motivo: 'NOT_REQUESTED' },
      { ok: true, motivo: null },
    ])
    expect(firma({ ...pendiente, depositPayable: null })).toEqual(firma({ ...deHoy, depositPayable: null }))
    expect(pendiente).not.toHaveProperty('reschedule')
    expect(pendiente).toMatchObject({
      confirmationCode: 'RES-ABC123',
      status: 'PENDING',
      depositStatus: 'PENDING',
      depositAmount: '250',
      depositForfeitHours: 1,
      depositPendingDecision: false,
      startsAt: INICIO.toISOString(),
      endsAt: FIN.toISOString(),
      duration: 60,
      guestName: 'Ana',
      specialRequests: 'Sin perfume',
      venue: NEGOCIO_PUBLICO,
      product: { id: 'servicio-1', name: 'Corte', price: '600' },
      services: [{ id: 'servicio-1', name: 'Corte', price: 600, duration: 60 }],
      assignedStaff: { firstName: 'Lu', lastName: 'Paz' },
      aPagarEnLaCita: 450,
      cancellation: { allowed: true, reason: null, creditsUsed: 0 },
      modifiers: [{ productId: 'servicio-1', name: 'Extra', quantity: 2, price: 50 }],
    })
    // Sólo productos del negocio de la liga.
    expect(prismaMock.product.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { id: { in: ['servicio-1'] }, venueId: NEGOCIO } }),
    )
    // Sin liga de Stripe que consultar todavía (ABIERTA): no se crea nada.
    expect(crearCitaPagada).not.toHaveBeenCalled()
  })

  // H1: el GET sólo lee. La cita pagada la crean el aviso de Stripe y el barrido de 5 min: el GET nunca le pregunta a Stripe, nunca
  // crea la cita ni marca la consulta, y no tiene plazo propio que vencer (la página lo vuelve a pedir mientras siga PENDING).
  it('H1: el GET de una cita por pagar nunca llama a Stripe ni crea la cita, aunque ya esté pagada: contesta la ficha pendiente', async () => {
    leerPagoDeLaCita.mockResolvedValue(lecturaPagada)

    const { res, next, promesa } = llamar(publicController.getReservation)
    await promesa

    expect(next).not.toHaveBeenCalled()
    expect(leerPagoDeLaCita).not.toHaveBeenCalled()
    expect(crearCitaPagada).not.toHaveBeenCalled()
    expect(expireAuthorizationCheckout).not.toHaveBeenCalled()
    expect(prismaMock.reservationCheckout.updateMany).not.toHaveBeenCalled()
    expect(res.json.mock.calls[0][0]).toMatchObject({
      status: 'PENDING',
      depositStatus: 'PENDING',
      product: { id: 'servicio-1', name: 'Corte' },
    })
  })

  it('H1: la ficha tarda (base lenta) → el GET la espera completa, sin plazo propio ni ficha mínima', async () => {
    jest.useFakeTimers()
    getReservationSettings.mockImplementation(() => new Promise(r => setTimeout(() => r(ajustes()), 8_000)))
    const { res, next, promesa } = llamar(publicController.getReservation)

    await jest.advanceTimersByTimeAsync(7_999)
    expect(res.json).not.toHaveBeenCalled()
    await jest.advanceTimersByTimeAsync(1)
    await promesa
    expect(next).not.toHaveBeenCalled()
    expect(res.json.mock.calls[0][0]).toMatchObject({ status: 'PENDING', product: { id: 'servicio-1', name: 'Corte' } })
  })

  it('GET de una fila CREADA → la reserva real', async () => {
    prismaMock.reservationCheckout.findFirst.mockResolvedValue(citaPorPagar({ status: 'CREADA' }))
    leerLaReserva.mockRejectedValueOnce(noExiste()).mockResolvedValue(reservaReal())

    const { res, next, promesa } = llamar(publicController.getReservation)
    await promesa

    expect(next).not.toHaveBeenCalled()
    expect(leerPagoDeLaCita).not.toHaveBeenCalled()
    expect(res.json.mock.calls[0][0]).toMatchObject({ status: 'CONFIRMED', depositStatus: 'PAID' })
  })

  // hz:fa9494ad:D8: la que la clienta canceló a medio pago no tuvo depósito (null: la página no dice «expiró»); la vencida, EXPIRED.
  it.each([
    ['VENCIDA', 'EXPIRED'],
    ['CANCELADA', null],
  ])('GET de una cita por pagar %s → CANCELLED con las mismas llaves y depósito %s', async (status, deposito) => {
    prismaMock.reservationCheckout.findFirst.mockResolvedValue(citaPorPagar({ status }))

    const { res, next, promesa } = llamar(publicController.getReservation)
    await promesa

    expect(next).not.toHaveBeenCalled()
    expect(leerPagoDeLaCita).not.toHaveBeenCalled()
    const cuerpo = res.json.mock.calls[0][0]
    expect(cuerpo).toMatchObject({ status: 'CANCELLED', depositStatus: deposito, aPagarEnLaCita: null })
    expect(cuerpo).not.toHaveProperty('reschedule')
  })

  it('GET sin reserva ni cita por pagar → el 404 de hoy', async () => {
    prismaMock.reservationCheckout.findFirst.mockResolvedValue(null)

    const { res, next, promesa } = llamar(publicController.getReservation)
    await promesa

    expect(res.json).not.toHaveBeenCalled()
    expect(next.mock.calls[0][0]).toBeInstanceOf(NotFoundError)
    expect(prismaMock.reservationCheckout.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { cancelSecret: SECRETO, venue: { slug: 'negocio' } } }),
    )
  })
})

describe('D7 · cancelar desde la liga a medio pago', () => {
  /** La respuesta de cancelar de hoy (mismas llaves). */
  const llavesDeHoy = ['cancelledAt', 'confirmationCode', 'creditsRefunded', 'depositStatus', 'refundPolicy', 'refundStatus', 'status']
  const canceladaPorElServicio = {
    confirmationCode: 'RES-ABC123',
    status: 'CANCELLED',
    cancelledAt: new Date(),
    depositStatus: 'PAID',
    refundStatus: 'PENDING',
    creditsRefunded: 0,
    policyApplied: null,
  }

  it('cancelar a medio pago → la sesión se vence, CANCELADA, apartado borrado, respuesta de hoy', async () => {
    const { res, next, promesa } = llamar(publicController.cancelReservation)
    await promesa

    expect(next).not.toHaveBeenCalled()
    expect(expireAuthorizationCheckout).toHaveBeenCalledWith(expect.objectContaining({ id: 'comercio-d7' }), 'cs_d7')
    expect(prismaMock.reservationCheckout.updateMany).toHaveBeenCalledWith({
      where: { id: CITA, venueId: NEGOCIO, status: 'ESPERANDO_PAGO', checkoutSessionId: 'cs_d7' },
      data: { status: 'CANCELADA' },
    })
    expect(prismaMock.slotHold.deleteMany).toHaveBeenCalledWith({ where: { id: APARTADO, venueId: NEGOCIO } })
    // Orden de candados: la agenda del negocio, luego las filas.
    expect(prismaMock.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      prismaMock.reservationCheckout.updateMany.mock.invocationCallOrder[0],
    )
    expect(prismaMock.reservationCheckout.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      prismaMock.slotHold.deleteMany.mock.invocationCallOrder[0],
    )
    const cuerpo = res.json.mock.calls[0][0]
    expect(Object.keys(cuerpo).sort()).toEqual(llavesDeHoy)
    expect(cuerpo).toMatchObject({ confirmationCode: 'RES-ABC123', status: 'CANCELLED', depositStatus: null, creditsRefunded: 0 })
    expect(cuerpo.cancelledAt).toBeInstanceOf(Date)
    // No había cita: ni se cancela una reserva ni sale correo.
    expect(leerPagoDeLaCita).not.toHaveBeenCalled()
    expect(cancelarLaReserva).not.toHaveBeenCalled()
    expect(emailService.sendReservationCancelledEmail).not.toHaveBeenCalled()
  })

  it('sin liga instalada → se cancela sin Stripe, sólo si sigue sin liga (A1)', async () => {
    prismaMock.reservationCheckout.findFirst.mockResolvedValue(citaPorPagar({ checkoutSessionId: null }))
    prismaMock.reservationCheckout.findUnique.mockResolvedValue(citaPorPagar({ checkoutSessionId: null }))

    const { res, promesa } = llamar(publicController.cancelReservation)
    await promesa

    expect(expireAuthorizationCheckout).not.toHaveBeenCalled()
    expect(prismaMock.reservationCheckout.updateMany).toHaveBeenCalledWith({
      where: { id: CITA, venueId: NEGOCIO, status: 'ESPERANDO_PAGO', checkoutSessionId: null },
      data: { status: 'CANCELADA' },
    })
    expect(res.json.mock.calls[0][0]).toMatchObject({ status: 'CANCELLED' })
  })

  it('vencer la liga pierde su respuesta y Stripe dice vencida → CANCELADA', async () => {
    expireAuthorizationCheckout.mockRejectedValue(new Error('socket hang up'))
    leerPagoDeLaCita.mockResolvedValue('VENCIDA')

    const { res, promesa } = llamar(publicController.cancelReservation)
    await promesa

    expect(prismaMock.reservationCheckout.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { status: 'CANCELADA' } }))
    expect(res.json.mock.calls[0][0]).toMatchObject({ status: 'CANCELLED' })
  })

  it.each(['ABIERTA', 'SIN_RESPUESTA'])(
    'vencer la liga falla y Stripe dice %s → 503 «Inténtalo de nuevo.», sin tocar nada',
    async lectura => {
      expireAuthorizationCheckout.mockRejectedValue(new Error('Stripe caído'))
      leerPagoDeLaCita.mockResolvedValue(lectura)

      const { res, next, promesa } = llamar(publicController.cancelReservation)
      await promesa

      expect(res.json).not.toHaveBeenCalled()
      expect(next.mock.calls[0][0]).toMatchObject({ statusCode: 503, message: 'Inténtalo de nuevo.' })
      expect(prismaMock.reservationCheckout.updateMany).not.toHaveBeenCalled()
      expect(prismaMock.slotHold.deleteMany).not.toHaveBeenCalled()
    },
  )

  it('cancelar cuando Stripe ya cobró → cita creada sin confirmación y cancelada con la política; sólo el correo de cancelación', async () => {
    expireAuthorizationCheckout.mockRejectedValue(new Error('This Checkout Session is not in an expirable state'))
    leerPagoDeLaCita.mockResolvedValue(lecturaPagada)
    leerLaReserva.mockRejectedValueOnce(noExiste()).mockResolvedValue(reservaReal())
    cancelarLaReserva.mockResolvedValue(canceladaPorElServicio)

    const { res, next, promesa } = llamar(publicController.cancelReservation)
    await promesa

    expect(next).not.toHaveBeenCalled()
    expect(crearCitaPagada).toHaveBeenCalledWith(CITA, lecturaPagada, { sinConfirmacion: true })
    expect(cancelarLaReserva).toHaveBeenCalledWith(NEGOCIO, RESERVA, 'CUSTOMER', undefined, { decididaEn: expect.any(Date) })
    expect(emailService.sendReservationCancelledEmail).toHaveBeenCalledTimes(1)
    expect(avisarCitaConfirmada).not.toHaveBeenCalled()
    const cuerpo = res.json.mock.calls[0][0]
    expect(Object.keys(cuerpo).sort()).toEqual(llavesDeHoy)
    expect(cuerpo).toMatchObject({ status: 'CANCELLED', depositStatus: 'PAID', refundStatus: 'PENDING' })
    // La cita por pagar no se cierra a mano: ya es CREADA.
    expect(prismaMock.reservationCheckout.updateMany).not.toHaveBeenCalled()
  })

  it('cancelar cuando Stripe ya cobró y la política no deja → la cita queda CONFIRMED, sale la confirmación y la respuesta de error de hoy', async () => {
    expireAuthorizationCheckout.mockRejectedValue(new Error('This Checkout Session is not in an expirable state'))
    leerPagoDeLaCita.mockResolvedValue(lecturaPagada)
    leerLaReserva.mockRejectedValueOnce(noExiste()).mockResolvedValue(reservaReal({ startsAt: new Date(Date.now() + HORA) }))

    const { res, next, promesa } = llamar(publicController.cancelReservation)
    await promesa

    expect(res.json).not.toHaveBeenCalled()
    const error = next.mock.calls[0][0]
    expect(error).toBeInstanceOf(BadRequestError)
    expect(error.message).toBe('No se puede cancelar con menos de 2 horas de anticipación. Contacta al negocio directamente.')
    expect(cancelarLaReserva).not.toHaveBeenCalled()
    expect(avisarCitaConfirmada).toHaveBeenCalledWith(RESERVA)
    // El aviso sale ANTES de contestar.
    expect(avisarCitaConfirmada.mock.invocationCallOrder[0]).toBeLessThan(next.mock.invocationCallOrder[0])
    expect(emailService.sendReservationCancelledEmail).not.toHaveBeenCalled()
  })

  it('ganó el aviso (la creó otro) → este POST no manda confirmación y sigue como una cancelación normal', async () => {
    expireAuthorizationCheckout.mockRejectedValue(new Error('This Checkout Session is not in an expirable state'))
    leerPagoDeLaCita.mockResolvedValue(lecturaPagada)
    crearCitaPagada.mockResolvedValue({ desenlace: 'YA_RESUELTA', reservationId: RESERVA })
    prismaMock.reservationCheckout.findUnique.mockResolvedValueOnce(citaPorPagar()).mockResolvedValue(citaPorPagar({ status: 'CREADA' }))
    leerLaReserva.mockRejectedValueOnce(noExiste()).mockResolvedValue(reservaReal({ startsAt: new Date(Date.now() + HORA) }))

    const { next, promesa } = llamar(publicController.cancelReservation)
    await promesa

    expect(next.mock.calls[0][0]).toBeInstanceOf(BadRequestError)
    expect(avisarCitaConfirmada).not.toHaveBeenCalled()
  })

  it('ganó el POST y la cancelación falla por un error pasajero → sale la confirmación y el error de hoy', async () => {
    expireAuthorizationCheckout.mockRejectedValue(new Error('This Checkout Session is not in an expirable state'))
    leerPagoDeLaCita.mockResolvedValue(lecturaPagada)
    leerLaReserva.mockRejectedValueOnce(noExiste()).mockResolvedValue(reservaReal())
    const pasajero = new Error('se cayó la base')
    cancelarLaReserva.mockRejectedValue(pasajero)

    const { next, promesa } = llamar(publicController.cancelReservation)
    await promesa

    expect(next).toHaveBeenCalledWith(pasajero)
    expect(avisarCitaConfirmada).toHaveBeenCalledWith(RESERVA)
    expect(avisarCitaConfirmada.mock.invocationCallOrder[0]).toBeLessThan(next.mock.invocationCallOrder[0])
  })

  it.each([
    ['VENCIDA', 'EXPIRED'],
    ['CANCELADA', null],
  ])('cancelar repetido (%s) → «ya cancelada» de hoy con depósito %s, sin tocar Stripe', async (status, deposito) => {
    prismaMock.reservationCheckout.findFirst.mockResolvedValue(citaPorPagar({ status }))

    const { res, next, promesa } = llamar(publicController.cancelReservation)
    await promesa

    expect(next).not.toHaveBeenCalled()
    expect(expireAuthorizationCheckout).not.toHaveBeenCalled()
    expect(prismaMock.reservationCheckout.updateMany).not.toHaveBeenCalled()
    const cuerpo = res.json.mock.calls[0][0]
    expect(Object.keys(cuerpo).sort()).toEqual(llavesDeHoy)
    expect(cuerpo).toEqual({
      confirmationCode: 'RES-ABC123',
      status: 'CANCELLED',
      cancelledAt: citaPorPagar().updatedAt,
      depositStatus: deposito,
      refundStatus: null,
      creditsRefunded: 0,
      refundPolicy: null,
    })
  })

  it('la cerró otro entre la lectura y la escritura → «ya cancelada», sin borrar el apartado', async () => {
    prismaMock.reservationCheckout.updateMany.mockResolvedValue({ count: 0 })
    prismaMock.reservationCheckout.findUnique.mockResolvedValueOnce(citaPorPagar()).mockResolvedValue(citaPorPagar({ status: 'VENCIDA' }))

    const { res, promesa } = llamar(publicController.cancelReservation)
    await promesa

    expect(prismaMock.slotHold.deleteMany).not.toHaveBeenCalled()
    expect(res.json.mock.calls[0][0]).toMatchObject({ status: 'CANCELLED' })
  })
})

describe('D7 · cambiar horario y soltar el apartado a medio pago', () => {
  it.each([
    ['la disponibilidad', publicController.getRescheduleAvailability, { query: { date: '2026-12-20' } }],
    ['apartar el nuevo horario', publicController.createRescheduleHold, { body: { startsAt: INICIO.toISOString() } }],
    ['cambiar', publicController.rescheduleReservation, { body: { startsAt: INICIO.toISOString(), holdId: 'otro' } }],
  ] as const)('cambiar horario a medio pago (%s) → 409 con el texto fijo, sin tocar nada', async (_caso, handler, o) => {
    const { res, next, promesa } = llamar(handler as any, o as any)
    await promesa

    expect(res.json).not.toHaveBeenCalled()
    expect(next.mock.calls[0][0]).toMatchObject({ statusCode: 409, message: 'Termina tu pago o cancela para elegir otro horario.' })
    expect(prismaMock.reservationCheckout.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.slotHold.deleteMany).not.toHaveBeenCalled()
    expect(prismaMock.slotHold.create).not.toHaveBeenCalled()
  })

  it('soltar el apartado de una cita por pagar → éxito sin borrarlo (se decide bajo el candado del apartado)', async () => {
    prismaMock.venue.findFirst.mockResolvedValue({ id: NEGOCIO, slug: 'negocio' })
    prismaMock.venue.findUnique.mockResolvedValue({ id: NEGOCIO, slug: 'negocio' })
    prismaMock.slotHold.deleteMany.mockResolvedValue({ count: 0 })

    const { res, next, promesa } = llamar(publicController.cancelHold, { params: { holdId: APARTADO } })
    await promesa

    expect(next).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(204)
    expect(prismaMock.slotHold.deleteMany).toHaveBeenCalledWith({
      where: {
        id: APARTADO,
        venueId: NEGOCIO,
        NOT: { reservationCheckout: { is: { status: 'ESPERANDO_PAGO' } } },
      },
    })
    // Primero el candado del apartado, después la decisión: la cita por pagar que se guardó mientras esperaba ya se ve.
    expect(prismaMock.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(prismaMock.slotHold.deleteMany.mock.invocationCallOrder[0])
  })

  it('F4: soltar el apartado espera una conexión y su candado con plazos amplios (no los 2 s / 5 s por omisión de Prisma)', async () => {
    prismaMock.venue.findFirst.mockResolvedValue({ id: NEGOCIO, slug: 'negocio' })
    prismaMock.venue.findUnique.mockResolvedValue({ id: NEGOCIO, slug: 'negocio' })
    prismaMock.slotHold.deleteMany.mockResolvedValue({ count: 1 })

    const { res, next, promesa } = llamar(publicController.cancelHold, { params: { holdId: APARTADO } })
    await promesa

    expect(next).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(204)
    expect(prismaMock.$transaction).toHaveBeenCalledWith(expect.any(Function), { maxWait: 10_000, timeout: 15_000 })
  })
})

describe('D7 · vencerCitaPorPagar (A1)', () => {
  it('la liga se instala entre la selección y la escritura del barrido → no se vence ni se suelta el apartado', async () => {
    prismaMock.reservationCheckout.updateMany.mockResolvedValue({ count: 0 })

    await expect(vencerCitaPorPagar(CITA, { checkoutSessionId: null })).resolves.toBe(false)

    expect(prismaMock.reservationCheckout.updateMany).toHaveBeenCalledWith({
      where: { id: CITA, venueId: NEGOCIO, status: 'ESPERANDO_PAGO', checkoutSessionId: null },
      data: { status: 'VENCIDA' },
    })
    expect(prismaMock.slotHold.deleteMany).not.toHaveBeenCalled()
  })

  it('gana la transición → VENCIDA y suelta su apartado en la misma transacción, con la agenda primero', async () => {
    await expect(vencerCitaPorPagar(CITA, { checkoutSessionId: 'cs_d7' })).resolves.toBe(true)

    expect(prismaMock.reservationCheckout.updateMany).toHaveBeenCalledWith({
      where: { id: CITA, venueId: NEGOCIO, status: 'ESPERANDO_PAGO', checkoutSessionId: 'cs_d7' },
      data: { status: 'VENCIDA' },
    })
    expect(prismaMock.slotHold.deleteMany).toHaveBeenCalledWith({ where: { id: APARTADO, venueId: NEGOCIO } })
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1)
    expect(prismaMock.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      prismaMock.reservationCheckout.updateMany.mock.invocationCallOrder[0],
    )
  })
})

// hz:fa9494ad:D15 — el aviso de Stripe y el barrido también dejan «EXPIRED» en lo que una persona canceló antes de que la clienta pagara.
describe('D15 · la página sólo dice que el depósito venció cuando de verdad venció', () => {
  const cancelada = (cancelledBy: string | null, cancellationReason: string | null) =>
    reservaReal({ status: 'CANCELLED', depositStatus: 'EXPIRED', cancelledBy, cancellationReason, cancelledAt: new Date() })

  it.each([
    ['recepción canceló la reserva', 'personal-1', null, null],
    ['el negocio canceló la clase', 'SYSTEM', 'Sesión cancelada por el negocio', null],
    ['la clienta canceló', 'CUSTOMER', null, null],
    ['venció el plazo del depósito', 'SYSTEM', MOTIVO_PLAZO_VENCIDO, 'EXPIRED'],
    ['venció la liga de Stripe', 'SYSTEM', MOTIVO_SESION_VENCIDA, 'EXPIRED'],
    ['cancelada vieja sin autor', null, null, 'EXPIRED'],
  ])('GET: %s', async (_caso, quien, motivo, esperado) => {
    leerLaReserva.mockResolvedValue(cancelada(quien, motivo))
    const { res, next, promesa } = llamar(publicController.getReservation)
    await promesa
    expect(next).not.toHaveBeenCalled()
    expect(res.json.mock.calls[0][0]).toMatchObject({ status: 'CANCELLED', depositStatus: esperado })
  })

  it('«Cancelar» sobre la que ya canceló recepción tampoco contesta «vencido»', async () => {
    leerLaReserva.mockResolvedValue(cancelada('personal-1', null))
    cancelarLaReserva.mockResolvedValue({ ...cancelada('personal-1', null), yaEstabaCancelada: true })
    const { res, next, promesa } = llamar(publicController.cancelReservation)
    await promesa
    expect(next).not.toHaveBeenCalled()
    expect(res.json.mock.calls[0][0]).toMatchObject({ status: 'CANCELLED', depositStatus: null })
  })
})
