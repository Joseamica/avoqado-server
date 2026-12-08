/**
 * hz:ea4f509b:D7 — La página de la clienta con una cita por pagar. La cita con anticipo en línea sólo nace pagada: mientras paga, su
 * liga (`cancelSecret`) apunta a la cita por pagar. El GET, cancelar, cambiar horario y soltar el apartado la entienden sin cambiar la
 * página publicada: misma forma de respuesta, el GET nunca contesta un error por Stripe y siempre antes de 6 s (A9), y cancelar a medio
 * pago vence la liga o, si ya se pagó, crea la cita sin confirmación y la cancela con la política de siempre (A10).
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

const noExiste = () => new NotFoundError('Reservacion no encontrada')
const nunca = () => new Promise(() => {})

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

describe('D7 · GET de la liga de la clienta con una cita por pagar', () => {
  it('GET de una cita por pagar responde PENDING/PENDING con las llaves de hoy, sin reschedule y con cancellation.allowed', async () => {
    // La forma de hoy: la misma cita ya nacida, por el camino de siempre.
    leerLaReserva.mockResolvedValueOnce(reservaReal())
    const hoy = llamar(publicController.getReservation)
    await hoy.promesa
    const deHoy = comoJson(hoy.res.json.mock.calls[0][0])
    expect(deHoy.reschedule).toBeDefined()
    delete deHoy.reschedule

    // La política no deja cancelar en línea: abandonar una liga sin pagar no depende de ella.
    getReservationSettings.mockResolvedValue(ajustes({ allowCustomerCancel: false }))
    const { res, next, promesa } = llamar(publicController.getReservation)
    await promesa
    expect(next).not.toHaveBeenCalled()
    const pendiente = comoJson(res.json.mock.calls[0][0])
    expect(firma(pendiente)).toEqual(firma(deHoy))
    expect(pendiente).not.toHaveProperty('reschedule')
    expect(pendiente).toMatchObject({
      confirmationCode: 'RES-ABC123',
      status: 'PENDING',
      depositStatus: 'PENDING',
      depositAmount: '250',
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

  it('GET: Stripe dice pagada → contesta la reserva real CONFIRMED/PAID', async () => {
    leerPagoDeLaCita.mockResolvedValue(lecturaPagada)
    leerLaReserva.mockRejectedValueOnce(noExiste()).mockResolvedValue(reservaReal())

    const { res, next, promesa } = llamar(publicController.getReservation)
    await promesa

    expect(next).not.toHaveBeenCalled()
    // Una sola consulta por liga cada 3 s (CAS sobre la marca de la última consulta).
    const [cas] = prismaMock.reservationCheckout.updateMany.mock.calls[0]
    expect(cas.where).toMatchObject({ id: CITA, venueId: NEGOCIO, status: 'ESPERANDO_PAGO' })
    expect(cas.where.OR[0]).toEqual({ lastStripeCheckAt: null })
    expect(Date.now() - cas.where.OR[1].lastStripeCheckAt.lte.getTime()).toBeGreaterThanOrEqual(3_000)
    expect(cas.data.lastStripeCheckAt).toBeInstanceOf(Date)
    // La crea el GET con su confirmación (no es una cancelación).
    expect(crearCitaPagada).toHaveBeenCalledWith(CITA, lecturaPagada)
    expect(res.json.mock.calls[0][0]).toMatchObject({ status: 'CONFIRMED', depositStatus: 'PAID', confirmationCode: 'RES-ABC123' })
    expect(res.json.mock.calls[0][0].reschedule).toBeDefined()
  })

  it('GET: Stripe consultado hace menos de 3 s → no se vuelve a consultar; ficha pendiente', async () => {
    prismaMock.reservationCheckout.updateMany.mockResolvedValue({ count: 0 })

    const { res, promesa } = llamar(publicController.getReservation)
    await promesa

    expect(leerPagoDeLaCita).not.toHaveBeenCalled()
    expect(res.json.mock.calls[0][0]).toMatchObject({ status: 'PENDING', depositStatus: 'PENDING' })
  })

  it('GET sin liga de Stripe instalada → ficha pendiente sin consultar a Stripe', async () => {
    prismaMock.reservationCheckout.findFirst.mockResolvedValue(citaPorPagar({ checkoutSessionId: null }))

    const { res, promesa } = llamar(publicController.getReservation)
    await promesa

    expect(prismaMock.reservationCheckout.updateMany).not.toHaveBeenCalled()
    expect(leerPagoDeLaCita).not.toHaveBeenCalled()
    expect(res.json.mock.calls[0][0]).toMatchObject({ status: 'PENDING' })
  })

  describe('el plazo de 6 s cubre leer Stripe, crear, releer y armar la respuesta real (A9)', () => {
    async function contestaAlVencerElPlazo(preparar: () => void) {
      jest.useFakeTimers()
      preparar()
      const { res, next, promesa } = llamar(publicController.getReservation)
      await jest.advanceTimersByTimeAsync(5_999)
      expect(res.json).not.toHaveBeenCalled()
      await jest.advanceTimersByTimeAsync(1)
      await promesa
      expect(next).not.toHaveBeenCalled()
      expect(res.json).toHaveBeenCalledTimes(1)
      expect(res.json.mock.calls[0][0]).toMatchObject({ status: 'PENDING', depositStatus: 'PENDING' })
    }

    it('GET: Stripe tarda más de 6 s → ficha pendiente en menos de 7 s', async () => {
      await contestaAlVencerElPlazo(() => leerPagoDeLaCita.mockImplementation(nunca))
    })

    it('Stripe rápido y creación lenta → ficha pendiente a los 6 s; la creación sigue sola', async () => {
      await contestaAlVencerElPlazo(() => {
        leerPagoDeLaCita.mockResolvedValue(lecturaPagada)
        crearCitaPagada.mockImplementation(nunca)
      })
      expect(crearCitaPagada).toHaveBeenCalledWith(CITA, lecturaPagada)
    })

    it('Stripe rápido y relectura lenta → ficha pendiente a los 6 s', async () => {
      await contestaAlVencerElPlazo(() => {
        leerPagoDeLaCita.mockResolvedValue(lecturaPagada)
        leerLaReserva.mockRejectedValueOnce(noExiste()).mockImplementation(nunca)
      })
    })

    // G3 (Codex r2 B2): los 6 s se cuentan desde que entra la petición, también lo que tarda armar la ficha pendiente. Antes el
    // reloj arrancaba después de la ficha: con la base lenta, la página (que corta a los 10 s) veía un error y dejaba de consultar.
    it('G3: la ficha pendiente tarda 4 s y Stripe no contesta → a los 6 s desde que entró, la ficha (no a los 10 s)', async () => {
      jest.useFakeTimers()
      getReservationSettings.mockImplementation(() => new Promise(r => setTimeout(() => r(ajustes()), 4_000)))
      leerPagoDeLaCita.mockImplementation(nunca)
      const { res, next, promesa } = llamar(publicController.getReservation)

      await jest.advanceTimersByTimeAsync(5_999)
      expect(res.json).not.toHaveBeenCalled()
      await jest.advanceTimersByTimeAsync(1)
      expect(res.json).toHaveBeenCalledTimes(1)
      await promesa
      expect(next).not.toHaveBeenCalled()
      expect(res.json.mock.calls[0][0]).toMatchObject({
        status: 'PENDING',
        depositStatus: 'PENDING',
        product: { id: 'servicio-1', name: 'Corte' },
      })
    })

    it('G3: ni la ficha ni Stripe terminan → a los 6 s una ficha mínima con las mismas llaves, PENDING/PENDING (< 7 s)', async () => {
      // La ficha completa, para comparar las llaves.
      const completa = llamar(publicController.getReservation)
      await completa.promesa
      const deReferencia = completa.res.json.mock.calls[0][0]

      jest.useFakeTimers()
      getReservationSettings.mockImplementation(nunca)
      leerPagoDeLaCita.mockImplementation(nunca)
      const { res, next, promesa } = llamar(publicController.getReservation)

      await jest.advanceTimersByTimeAsync(6_000)
      expect(res.json).toHaveBeenCalledTimes(1)
      await promesa
      expect(next).not.toHaveBeenCalled()
      const minima = res.json.mock.calls[0][0]
      expect(Object.keys(minima).sort()).toEqual(Object.keys(deReferencia).sort())
      expect(Object.keys(minima.cancellation).sort()).toEqual(Object.keys(deReferencia.cancellation).sort())
      expect(minima).toMatchObject({
        confirmationCode: 'RES-ABC123',
        status: 'PENDING',
        depositStatus: 'PENDING',
        depositAmount: new Prisma.Decimal(250),
        startsAt: INICIO,
        endsAt: FIN,
        cancellation: { allowed: true, reason: null },
      })
    })

    it('la creación que termina después del plazo no truena (nadie la espera)', async () => {
      let terminar!: () => void
      await contestaAlVencerElPlazo(() => {
        leerPagoDeLaCita.mockResolvedValue(lecturaPagada)
        crearCitaPagada.mockImplementation(() => new Promise((_, rechazar) => (terminar = () => rechazar(new Error('tarde')))))
      })
      terminar()
      await jest.advanceTimersByTimeAsync(0)
    })
  })

  it.each([
    ['Stripe lanza', () => leerPagoDeLaCita.mockRejectedValue(new Error('Stripe no contesta'))],
    [
      'la creación lanza',
      () => {
        leerPagoDeLaCita.mockResolvedValue(lecturaPagada)
        crearCitaPagada.mockRejectedValue(new Error('se cayó la base'))
      },
    ],
    ['la marca de la consulta lanza', () => prismaMock.reservationCheckout.updateMany.mockRejectedValue(new Error('base lenta'))],
  ])('GET: %s → ficha pendiente, nunca 5xx', async (_caso, preparar) => {
    preparar()

    const { res, next, promesa } = llamar(publicController.getReservation)
    await promesa

    expect(next).not.toHaveBeenCalled()
    expect(res.json.mock.calls[0][0]).toMatchObject({ status: 'PENDING', depositStatus: 'PENDING' })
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

  it.each(['VENCIDA', 'CANCELADA'])('GET de una cita por pagar %s → CANCELLED/EXPIRED con las mismas llaves', async status => {
    prismaMock.reservationCheckout.findFirst.mockResolvedValue(citaPorPagar({ status }))

    const { res, next, promesa } = llamar(publicController.getReservation)
    await promesa

    expect(next).not.toHaveBeenCalled()
    expect(leerPagoDeLaCita).not.toHaveBeenCalled()
    const cuerpo = res.json.mock.calls[0][0]
    expect(cuerpo).toMatchObject({ status: 'CANCELLED', depositStatus: 'EXPIRED', aPagarEnLaCita: null })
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
    expect(cuerpo).toMatchObject({ confirmationCode: 'RES-ABC123', status: 'CANCELLED', depositStatus: 'EXPIRED', creditsRefunded: 0 })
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
    expect(cancelarLaReserva).toHaveBeenCalledWith(NEGOCIO, RESERVA, 'CUSTOMER', undefined)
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

  it.each(['VENCIDA', 'CANCELADA'])('cancelar repetido (%s) → «ya cancelada» de hoy, sin tocar Stripe', async status => {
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
      depositStatus: 'EXPIRED',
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
