/**
 * Integración (base REAL) — vigencia del paquete desde la primera clase (hz:79185340:D6).
 *
 * Tarea 1: los movimientos se siembran a mano y se llama directo a `recalcularVigencia` (la REGLA: qué uso cuenta y desde qué hora).
 * Tarea 2: los caminos reales que canjean y devuelven (reservar por la página, cancelar, «No llegó», «Sí llegó», canje a mano), también
 * dos a la vez. Zona del negocio: Ciudad de México; 30 días.
 * Tarea 3: los cambios de horario (el estudio mueve la clase, la cita cambia de hora, cambiar de clase) y el Ilimitado que no se reserva
 * al revés (`exigirPeriodo`, `noAntesDe`), también dos a la vez.
 * Tarea 4: la venta en el POS (con y sin foto) nace sin estrenar, y editar el paquete después de vender no toca lo vendido.
 * Tarea 5: lo que se lee. Cada respuesta que sirve un paquete o una compra trae `validityStartsOnFirstClass` y `daysFromFirstClass`.
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test'
process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'test-access-secret'
process.env.REFRESH_TOKEN_SECRET = process.env.REFRESH_TOKEN_SECRET || 'test-refresh-secret'

import '../../__helpers__/integration-setup'

jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: new Proxy({}, { get: () => jest.fn(async () => true) }),
}))
jest.mock('@/services/whatsapp.service', () => ({
  ...jest.requireActual('@/services/whatsapp.service'),
  sendReservationConfirmationWhatsApp: jest.fn(async () => true),
  sendReservationCancelledWhatsApp: jest.fn(async () => true),
}))
jest.mock('@/communication/rabbitmq/gcal-push-consumer', () => ({
  __esModule: true,
  publishPushNotification: jest.fn().mockResolvedValue(undefined),
}))

import request from 'supertest'
import bcrypt from 'bcryptjs'
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import { es } from 'date-fns/locale'
import { Prisma, CreditPurchaseStatus, CreditTransactionType, ReservationStatus } from '@prisma/client'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import { recalcularVigencia, recalcularVigenciaDeReservas, vencimientoDesde } from '@/services/credits/vigenciaDesdePrimeraClase'
import { redeemCreditsForReservation } from '@/services/reservation/creditRedemption.service'
import {
  cancelReservation,
  completeReservation,
  markNoShow,
  rescheduleAppointmentReservation,
  rescheduleClassReservation,
  updateReservation,
} from '@/services/dashboard/reservation.dashboard.service'
import { updateClassSession } from '@/services/dashboard/classSession.dashboard.service'
import { getAvailablePacks, lookupCustomerCredits } from '@/services/dashboard/creditPack.public.service'
import { mintRescheduleAppointmentHold } from '@/services/reservation/appointmentSlotHold.service'
import { undoNoShow } from '@/services/reservation/undoNoShow.service'
import {
  getCreditPackById,
  getCreditPacks,
  getCustomerPurchases,
  redeemItemManually,
  updateCreditPack,
} from '@/services/dashboard/creditPack.dashboard.service'
import { getCustomerCreditsById, sellPackInPerson } from '@/services/mobile/creditPack.mobile.service'
import { getCustomerPortal } from '@/services/public/customerPortal.public.service'
import { firmarFotoDelPaquete, leerFotoDelPaquete } from '@/services/shared/creditPacksOnPaidOrder'
import { addCivilDays, venueDayKey } from '@/utils/venueDateKeys'
import { isDeadlockError } from '@/utils/serializableRetry'
import { elSaldo, enFila, sinReintentoPorInterbloqueo } from './enFila'

// Valores de prueba armados por una función, para que ningún escáner los tome por secretos.
const fijo = (n: string) => `Fijo-${n}-1!`
const PASSWORD = fijo('vigencia')
const P = '/api/v1/public'
const RUN = Date.now()
const H = 3_600_000
const ENE10 = new Date('2027-01-10T15:00:00Z')
const ENE15 = new Date('2027-01-15T15:00:00Z')
const ENE20 = new Date('2027-01-20T15:00:00Z')
/** Fin del día (Ciudad de México) que cae 30 días después del 15-ene: sirve todo el 14-feb. */
const FIN_14_FEB = '2027-02-15T05:59:59.999Z'
const FIN_9_FEB = '2027-02-10T05:59:59.999Z'

describe('hz:79185340:D6 · recalcularVigencia (base real)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let yoga: string
  let pilates: string
  let ana: string
  let pack: string
  let staffId: string | undefined
  let staffVenueId: string
  let slug: string
  let n = 0
  const email = `ana-vigencia-${RUN}@test.com`

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: 'ITEST Vigencia Org', email: `itest-vigencia-${RUN}@test.com`, phone: '5550000000' },
    })
    orgId = org.id
    slug = `itest-vigencia-${RUN}`
    venueId = (
      await prisma.venue.create({
        data: {
          name: 'ITEST Vigencia',
          slug,
          organizationId: org.id,
          address: 'X',
          city: 'X',
          state: 'X',
          country: 'MX',
          zipCode: '00000',
          timezone: 'America/Mexico_City',
          status: 'TRIAL',
        },
        select: { id: true },
      })
    ).id
    // Reservar en línea hasta un año antes (la regla se prueba con clases a 30 días); «No llegó» devuelve la clase.
    await prisma.reservationSettings.create({
      data: { venueId, publicBookingEnabled: true, maxAdvanceDays: 365, creditNoShowRefund: true, googleCalendarPushEnabled: false },
    })
    const category = await prisma.menuCategory.create({ data: { venueId, name: 'Clases', slug: `clases-vigencia-${RUN}` } })
    const producto = async (name: string) =>
      (
        await prisma.product.create({
          data: {
            venueId: venueId!,
            sku: `VIG-${name}-${RUN}`,
            name,
            type: 'CLASS',
            categoryId: category.id,
            price: new Prisma.Decimal(200),
          },
          select: { id: true },
        })
      ).id
    yoga = await producto('Yoga')
    pilates = await producto('Pilates')
    ana = (
      await prisma.customer.create({
        data: { venueId, email, password: await bcrypt.hash(PASSWORD, 4), firstName: 'Ana', active: true },
      })
    ).id
    pack = (await prisma.creditPack.create({ data: { venueId, name: 'Pack', price: new Prisma.Decimal(1000) } })).id
    staffId = (
      await prisma.staff.create({ data: { email: `itest-vigencia-${RUN}@example.test`, firstName: 'Recepción', lastName: 'Prueba' } })
    ).id
    staffVenueId = (await prisma.staffVenue.create({ data: { venueId, staffId, role: 'CASHIER' }, select: { id: true } })).id
  })

  afterAll(async () => {
    const step = (fn: () => Promise<unknown>) => fn().catch(() => {})
    if (venueId) {
      const where = { venueId }
      await step(() => prisma.reservationNoShowCorrection.deleteMany({ where }))
      await step(() => prisma.creditTransaction.deleteMany({ where }))
      await step(() => prisma.creditItemBalance.deleteMany({ where: { creditPackPurchase: where } }))
      await step(() => prisma.creditPackPurchase.deleteMany({ where }))
      await step(() => prisma.creditPack.deleteMany({ where }))
      await step(() => prisma.slotHold.deleteMany({ where }))
      await step(() => prisma.calendarSyncOutbox.deleteMany({ where }))
      await step(() => prisma.reservation.deleteMany({ where }))
      await step(() => prisma.classSession.deleteMany({ where }))
      await step(() => prisma.reservationSettings.deleteMany({ where }))
      await step(() => prisma.product.deleteMany({ where }))
      await step(() => prisma.menuCategory.deleteMany({ where }))
      await step(() => prisma.customer.deleteMany({ where }))
      await step(() => prisma.activityLog.deleteMany({ where }))
      await step(() => prisma.notification.deleteMany({ where }))
      await step(() => prisma.staffVenue.deleteMany({ where }))
      await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
    }
    if (staffId) await step(() => prisma.staff.deleteMany({ where: { id: staffId } }))
    if (orgId) await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
  })

  /** Una compra de Ana, con un saldo de 10 por producto (Yoga, si no se dice); los de `ilimitados`, Ilimitado. `dias` null = compra normal. */
  const compra = async (
    opts: {
      dias?: number | null
      expiresAt?: Date | null
      status?: CreditPurchaseStatus
      productos?: string[]
      ilimitados?: string[]
    } = {},
  ) => {
    const c = await prisma.creditPackPurchase.create({
      data: {
        venueId: venueId!,
        customerId: ana,
        creditPackId: pack,
        amountPaid: new Prisma.Decimal(1000),
        daysFromFirstClass: opts.dias === undefined ? 30 : opts.dias,
        expiresAt: opts.expiresAt ?? null,
        status: opts.status ?? CreditPurchaseStatus.ACTIVE,
        itemBalances: {
          create: (opts.productos ?? [yoga]).map(productId =>
            opts.ilimitados?.includes(productId)
              ? { productId, originalQuantity: 99_999, remainingQuantity: 99_999, unlimited: true }
              : { productId, originalQuantity: 10, remainingQuantity: 10 },
          ),
        },
      },
      select: { id: true, itemBalances: { select: { id: true, productId: true } } },
    })
    const saldoDe = (productId: string) => c.itemBalances.find(b => b.productId === productId)!.id
    return { id: c.id, balanceId: c.itemBalances[0].id, saldoDe }
  }
  const clase = async (startsAt: Date, productId = yoga) =>
    (
      await prisma.classSession.create({
        data: { venueId: venueId!, productId, startsAt, endsAt: new Date(startsAt.getTime() + H), duration: 60, capacity: 10 },
        select: { id: true },
      })
    ).id
  const reserva = async (
    startsAt: Date,
    opts: {
      classSessionId?: string
      status?: ReservationStatus
      cancelledAt?: Date
      cancellationReason?: string
      changedToReservationId?: string
    } = {},
  ) => {
    n += 1
    const endsAt = new Date(startsAt.getTime() + H)
    return (
      await prisma.reservation.create({
        data: {
          venueId: venueId!,
          confirmationCode: `VIG-${RUN}-${n}`,
          startsAt,
          endsAt,
          blockedEndsAt: endsAt,
          duration: 60,
          status: opts.status ?? 'CONFIRMED',
          customerId: ana,
          productId: yoga,
          classSessionId: opts.classSessionId,
          cancelledAt: opts.cancelledAt,
          cancellationReason: opts.cancellationReason,
          changedToReservationId: opts.changedToReservationId,
        },
        select: { id: true },
      })
    ).id
  }
  const mov = (
    c: { id: string; balanceId: string },
    type: CreditTransactionType,
    quantity: number,
    opts: { reservationId?: string; createdAt?: Date } = {},
  ) =>
    prisma.creditTransaction.create({
      data: {
        venueId: venueId!,
        customerId: ana,
        creditPackPurchaseId: c.id,
        creditItemBalanceId: c.balanceId,
        type,
        quantity,
        reservationId: opts.reservationId,
        createdAt: opts.createdAt,
      },
    })
  /** Reserva de una clase con su canje de 1. */
  const canjeEnClase = async (c: { id: string; balanceId: string }, startsAt: Date, opts: Parameters<typeof reserva>[1] = {}) => {
    const reservationId = await reserva(startsAt, { classSessionId: await clase(startsAt), ...opts })
    await mov(c, 'REDEEM', -1, { reservationId })
    return reservationId
  }
  const recalcular = (ids: string[]) => prisma.$transaction(tx => recalcularVigencia(tx, ids))
  const leer = (id: string) => prisma.creditPackPurchase.findUniqueOrThrow({ where: { id }, select: { expiresAt: true, updatedAt: true } })
  const vence = async (c: { id: string }) => {
    const mapa = await recalcular([c.id])
    const guardado = (await leer(c.id)).expiresAt
    expect(mapa.get(c.id) ?? null).toEqual(guardado)
    return guardado?.toISOString() ?? null
  }

  describe('la primera clase reservada fija el vencimiento', () => {
    it('sin movimientos → sin estrenar; el 15-ene → fin del 14-feb; otra el 10-ene → fin del 9-feb', async () => {
      const c = await compra()
      expect(await vence(c)).toBeNull()
      await canjeEnClase(c, ENE15)
      expect(await vence(c)).toBe(FIN_14_FEB)
      await canjeEnClase(c, ENE10)
      expect(await vence(c)).toBe(FIN_9_FEB)
    })

    it('escribe siempre, aunque la fecha no cambie', async () => {
      const c = await compra()
      await canjeEnClase(c, ENE15)
      await recalcular([c.id])
      // Una marca vieja fija: así la segunda escritura se ve aunque caiga en el mismo milisegundo que la primera.
      const ANTES = new Date('2020-01-01T00:00:00.000Z')
      await prisma.creditPackPurchase.update({ where: { id: c.id }, data: { updatedAt: ANTES } })
      await recalcular([c.id])
      const despues = await leer(c.id)
      expect(despues.expiresAt?.toISOString()).toBe(FIN_14_FEB)
      expect(despues.updatedAt.getTime()).toBeGreaterThan(ANTES.getTime())
    })

    it('varias compras en una llamada, cada una con lo suyo', async () => {
      const a = await compra()
      const b = await compra()
      await canjeEnClase(a, ENE15)
      const mapa = await recalcular([a.id, b.id])
      expect(mapa.get(a.id)?.toISOString()).toBe(FIN_14_FEB)
      expect(mapa.has(b.id)).toBe(true)
      expect(mapa.get(b.id)).toBeNull()
    })
  })

  describe('qué uso está vivo', () => {
    it('REDEEM -1 y REFUND +1 → no cuenta', async () => {
      const c = await compra()
      const r = await canjeEnClase(c, ENE15)
      await mov(c, 'REFUND', 1, { reservationId: r })
      expect(await vence(c)).toBeNull()
    })

    it('REDEEM -3 y REFUND +1 (devolución parcial) → cuenta', async () => {
      const c = await compra()
      const r = await reserva(ENE15, { classSessionId: await clase(ENE15) })
      await mov(c, 'REDEEM', -3, { reservationId: r })
      await mov(c, 'REFUND', 1, { reservationId: r })
      expect(await vence(c)).toBe(FIN_14_FEB)
    })

    it('«No llegó» sin devolución → cuenta', async () => {
      const c = await compra()
      await canjeEnClase(c, ENE15, { status: 'NO_SHOW' })
      expect(await vence(c)).toBe(FIN_14_FEB)
    })

    it('canje a mano (sin reserva) → cuenta con su createdAt', async () => {
      const c = await compra()
      await mov(c, 'REDEEM', -1, { createdAt: ENE15 })
      expect(await vence(c)).toBe(FIN_14_FEB)
    })

    it('ADJUST y PURCHASE → no cuentan', async () => {
      const c = await compra()
      await mov(c, 'PURCHASE', 10, { createdAt: ENE10 })
      await mov(c, 'ADJUST', -1, { createdAt: ENE15 })
      expect(await vence(c)).toBeNull()
    })
  })

  describe('la hora del uso', () => {
    it.each(['CONFIRMED', 'NO_SHOW', 'COMPLETED'] as const)('reserva %s con la clase en otra hora → la de la clase', async status => {
      const c = await compra()
      const r = await reserva(ENE20, { classSessionId: await clase(ENE15), status })
      await mov(c, 'REDEEM', -1, { reservationId: r })
      expect(await vence(c)).toBe(FIN_14_FEB)
    })

    it('cita sin clase → la de la reserva', async () => {
      const c = await compra()
      const r = await reserva(ENE15)
      await mov(c, 'REDEEM', -1, { reservationId: r })
      expect(await vence(c)).toBe(FIN_14_FEB)
    })
  })

  describe('cambiar de clase', () => {
    const cambiada = async (cancelledAt: Date, opts: { conLiga: boolean; motivo?: string }) => {
      const c = await compra()
      const nueva = opts.conLiga ? await reserva(ENE20, { classSessionId: await clase(ENE20) }) : undefined
      const r = await canjeEnClase(c, ENE15, {
        status: 'CANCELLED',
        cancelledAt,
        changedToReservationId: nueva,
        cancellationReason: opts.motivo,
      })
      await mov(c, 'REFUND', 1, { reservationId: r })
      return c
    }

    it('con liga y cancelada después de empezar la clase, crédito devuelto → cuenta', async () => {
      const c = await cambiada(new Date(ENE15.getTime() + H), { conLiga: true })
      expect(await vence(c)).toBe(FIN_14_FEB)
    })

    it('con liga y cancelada antes de empezar → no cuenta', async () => {
      const c = await cambiada(new Date(ENE15.getTime() - 24 * H), { conLiga: true })
      expect(await vence(c)).toBeNull()
    })

    it('«Cambio a otra clase» escrito a mano, sin liga, después de empezar → no cuenta', async () => {
      const c = await cambiada(new Date(ENE15.getTime() + H), { conLiga: false, motivo: 'Cambio a otra clase' })
      expect(await vence(c)).toBeNull()
    })
  })

  describe('lo que no se toca', () => {
    it('compra normal → expiresAt y updatedAt intactos, y no sale en el mapa', async () => {
      const expiresAt = new Date('2027-03-01T05:59:59.999Z')
      const c = await compra({ dias: null, expiresAt })
      await canjeEnClase(c, ENE15)
      const antes = await leer(c.id)
      const mapa = await recalcular([c.id])
      expect(mapa.size).toBe(0)
      expect(await leer(c.id)).toEqual(antes)
      expect(antes.expiresAt).toEqual(expiresAt)
    })

    it('compra REFUNDED → intacta', async () => {
      const c = await compra({ status: CreditPurchaseStatus.REFUNDED })
      await canjeEnClase(c, ENE15)
      const antes = await leer(c.id)
      const mapa = await recalcular([c.id])
      expect(mapa.size).toBe(0)
      expect(await leer(c.id)).toEqual(antes)
      expect(antes.expiresAt).toBeNull()
    })

    it('sin compras → mapa vacío', async () => {
      expect((await recalcular([])).size).toBe(0)
    })
  })

  it('recalcularVigenciaDeReservas recalcula las compras de esas reservas', async () => {
    const c = await compra()
    const r = await canjeEnClase(c, ENE15)
    expect((await leer(c.id)).expiresAt).toBeNull()
    await prisma.$transaction(tx => recalcularVigenciaDeReservas(tx, { id: r }))
    expect((await leer(c.id)).expiresAt?.toISOString()).toBe(FIN_14_FEB)
  })

  it('recalcularVigenciaDeReservas con un filtro vacío no hace nada (no recorre todas las compras de la base)', async () => {
    const c = await compra()
    await canjeEnClase(c, ENE15)
    await prisma.$transaction(tx => recalcularVigenciaDeReservas(tx, {}))
    await prisma.$transaction(tx => recalcularVigenciaDeReservas(tx, { id: undefined, classSessionId: undefined }))
    expect((await leer(c.id)).expiresAt).toBeNull()
  })

  // ---------------------------------------------------------------------------------------------------------------------------------
  // Tarea 2 · los caminos reales que canjean y devuelven. Las clases van en fechas relativas a hoy (la página no deja reservar en el
  // pasado), a las 10:00 del negocio salvo que se diga otra hora.
  // ---------------------------------------------------------------------------------------------------------------------------------
  describe('los caminos reales: canjear y devolver (tarea 2), mover y el Ilimitado (tarea 3)', () => {
    const TZ = 'America/Mexico_City'
    // «Hoy» se fija una vez: si la suite cruza la medianoche del negocio, todas las fechas siguen contando desde el mismo día.
    const HOY = venueDayKey(new Date(), TZ)
    /** La hora `hhmm` del negocio, `k` días después de hoy. */
    const aLas = (k: number, hhmm = '10:00') => fromZonedTime(`${addCivilDays(HOY, k)}T${hhmm}:00.000`, TZ)
    /** El vencimiento de 30 días si la primera clase es `primera`. */
    const vence = (primera: Date) => vencimientoDesde(primera, 30, TZ).toISOString()
    const LEJOS = aLas(200, '23:59')
    const expira = async (c: { id: string }) => (await leer(c.id)).expiresAt?.toISOString() ?? null

    // Cada petición, otro visitante: los topes públicos son por IP real.
    let ip = 0
    const visitante = () => `10.81.${Math.floor(++ip / 250)}.${ip % 250}`
    let sesion: string | undefined
    const token = async () => {
      if (sesion) return sesion
      const res = await request(app)
        .post(`${P}/venues/${slug}/customer/login`)
        .set('cf-connecting-ip', visitante())
        .send({ email, password: PASSWORD })
      expect(res.status).toBe(200)
      sesion = res.body.token as string
      return sesion
    }
    /** Reservar una clase en la página, pagando con un saldo (el camino de la clienta). */
    const reservarClase = async (body: { classSessionId: string; creditItemBalanceId: string; expectedStartsAt?: string }) =>
      request(app)
        .post(`${P}/venues/${slug}/reservations`)
        .set('cf-connecting-ip', visitante())
        .set('Authorization', `Bearer ${await token()}`)
        .send({ guestName: 'Ana', guestPhone: '+525511112222', guestEmail: email, ...body })
    const reservar = async (balanceId: string, startsAt: Date, productId = yoga) => {
      const res = await reservarClase({ classSessionId: await clase(startsAt, productId), creditItemBalanceId: balanceId })
      expect(res.status).toBe(201)
      const { id } = await prisma.reservation.findFirstOrThrow({
        where: { venueId, confirmationCode: res.body.confirmationCode },
        select: { id: true },
      })
      return { res, reservationId: id }
    }
    const cancelar = (reservationId: string) => cancelReservation(venueId!, reservationId, staffId!)
    /** Una cita que empezó hace una hora, pagada con 1 crédito por el canje de siempre (para «No llegó»). */
    const reservaQueYaEmpezo = async (balanceId: string) => {
      n += 1
      const startsAt = new Date(Date.now() - H)
      const r = await prisma.reservation.create({
        data: {
          venueId: venueId!,
          confirmationCode: `VIG2-${RUN}-${n}`,
          startsAt,
          endsAt: new Date(startsAt.getTime() + H),
          blockedEndsAt: new Date(startsAt.getTime() + H),
          duration: 60,
          status: 'CONFIRMED',
          customerId: ana,
          productId: yoga,
          statusLog: [{ status: 'CONFIRMED', at: new Date().toISOString(), by: null }],
        },
        select: { id: true },
      })
      await prisma.$transaction(tx =>
        redeemCreditsForReservation(tx, {
          venueId: venueId!,
          reservationId: r.id,
          confirmationCode: r.id,
          balanceIds: [balanceId],
          creditsPerBalance: 1,
          customerId: ana,
        }),
      )
      return { reservationId: r.id, startsAt }
    }
    const siLlego = (reservationId: string) =>
      prisma.$transaction(
        tx =>
          undoNoShow(tx, {
            reservationId,
            venueId: venueId!,
            actor: { type: 'HUMAN', staffId: staffId! },
            source: 'DASHBOARD',
            now: new Date(),
          }),
        { timeout: 30_000 },
      )

    describe('desde la primera clase', () => {
      it('canjear la primera → fin del día 30 y la respuesta ya lo trae; una más temprana la adelanta', async () => {
        const c = await compra()
        const primera = await reservar(c.balanceId, aLas(10))
        expect(primera.res.body.creditBalance.expiresAt).toBe(vence(aLas(10)))
        expect(await expira(c)).toBe(vence(aLas(10)))

        const antes = await reservar(c.balanceId, aLas(5))
        expect(antes.res.body.creditBalance.expiresAt).toBe(vence(aLas(5)))
        expect(await expira(c)).toBe(vence(aLas(5)))
      })

      it('cancelar la única con devolución → sin estrenar', async () => {
        const c = await compra()
        const { reservationId } = await reservar(c.balanceId, aLas(10))
        expect(await expira(c)).toBe(vence(aLas(10)))
        await cancelar(reservationId)
        expect(await expira(c)).toBeNull()
      })

      it('cancelar la primera de dos → la fecha de la segunda', async () => {
        const c = await compra()
        const { reservationId } = await reservar(c.balanceId, aLas(5))
        await reservar(c.balanceId, aLas(10))
        expect(await expira(c)).toBe(vence(aLas(5)))
        await cancelar(reservationId)
        expect(await expira(c)).toBe(vence(aLas(10)))
      })

      it('cancelar tarde con 0 % (no regresa la clase) → no cambia', async () => {
        const c = await compra()
        const enTresHoras = new Date(Date.now() + 3 * H)
        const { reservationId } = await reservar(c.balanceId, enTresHoras)
        expect(await expira(c)).toBe(vence(enTresHoras))
        const cancelada = await cancelar(reservationId)
        expect(cancelada.creditsRefunded).toBe(0)
        expect(await expira(c)).toBe(vence(enTresHoras))
      })

      it('canje a mano sin estrenar → fin del día 30 contado desde hoy', async () => {
        const c = await compra()
        const canje = await redeemItemManually(venueId!, c.balanceId, staffVenueId)
        expect(await expira(c)).toBe(vence(canje.createdAt))
      })

      it('«No llegó» con devolución → sin estrenar; «Sí llegó» vuelve a cobrar → la fecha regresa; completarla → no cambia', async () => {
        const c = await compra()
        const { reservationId, startsAt } = await reservaQueYaEmpezo(c.balanceId)
        expect(await expira(c)).toBe(vence(startsAt))

        await markNoShow(venueId!, reservationId, staffId!)
        expect(await expira(c)).toBeNull()

        expect((await siLlego(reservationId)).outcome).toBe('UNDONE')
        expect(await expira(c)).toBe(vence(startsAt))

        await completeReservation(venueId!, reservationId, staffId!)
        expect(await expira(c)).toBe(vence(startsAt))
      })

      it('la clase de las 22:00 del día en que vence se canjea; la de las 00:30 del día siguiente, no', async () => {
        const c = await compra()
        await reservar(c.balanceId, aLas(2))
        expect(await expira(c)).toBe(vence(aLas(2)))

        await reservar(c.balanceId, aLas(32, '22:00'))
        const tarde = await reservarClase({ classSessionId: await clase(aLas(33, '00:30')), creditItemBalanceId: c.balanceId })
        expect(tarde.status).toBe(400)
        expect(tarde.body.code).toBe('CREDIT_PACK_AFTER_EXPIRY')
        expect(await expira(c)).toBe(vence(aLas(2)))
      })
    })

    describe('compra normal: los mismos caminos no tocan su fecha', () => {
      it('canjear (la respuesta trae su fecha), cancelar con devolución y canje a mano', async () => {
        const c = await compra({ dias: null, expiresAt: LEJOS })
        const { res, reservationId } = await reservar(c.balanceId, aLas(10))
        expect(res.body.creditBalance.expiresAt).toBe(LEJOS.toISOString())
        await reservar(c.balanceId, aLas(5))
        await cancelar(reservationId)
        await redeemItemManually(venueId!, c.balanceId, staffVenueId)
        expect(await expira(c)).toBe(LEJOS.toISOString())
      })

      it('«No llegó», «Sí llegó» y completarla', async () => {
        const c = await compra({ dias: null, expiresAt: LEJOS })
        const { reservationId } = await reservaQueYaEmpezo(c.balanceId)
        await markNoShow(venueId!, reservationId, staffId!)
        expect((await siLlego(reservationId)).outcome).toBe('UNDONE')
        await completeReservation(venueId!, reservationId, staffId!)
        expect(await expira(c)).toBe(LEJOS.toISOString())
      })
    })

    /**
     * Dos a la vez sin reintento por interbloqueo: el alta de la clase y mover una clase repiten solos un 40P01 (`withSerializableRetry`
     * con `reintentarInterbloqueo`); aquí se anota cada uno para verlo. Los reintentos por serialización (40001) corren como en producción.
     */
    const sinTrabas = () => {
      sinReintentoPorInterbloqueo()
      const trabas: unknown[] = []
      let espia: jest.SpyInstance
      beforeAll(() => {
        const original = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>
        espia = jest.spyOn(prisma, '$transaction').mockImplementation(((...a: unknown[]) =>
          original(...a).catch((e: unknown) => {
            if (isDeadlockError(e)) trabas.push(e)
            throw e
          })) as never)
      })
      afterAll(() => espia.mockRestore())
      afterEach(() => expect(trabas).toEqual([]))
    }
    const laCompra = (id: string) => (tx: Prisma.TransactionClient) =>
      tx.$queryRaw`SELECT id FROM "CreditPackPurchase" WHERE id = ${id} FOR UPDATE`

    describe('dos a la vez (traslape forzado, sin reintento por interbloqueo)', () => {
      sinTrabas()

      it.each<[string, number | null]>([
        ['desde la primera clase', 30],
        ['normal', null],
      ])(
        'dos canjes de la misma compra con saldos distintos (%s) → los dos entran y la fecha es la de la clase más temprana',
        async (_c, dias) => {
          const c = await compra({ dias, expiresAt: dias === null ? LEJOS : null, productos: [yoga, pilates] })
          const [deYoga, dePilates] = [await clase(aLas(12)), await clase(aLas(8), pilates)]
          const [a, b] = await enFila(laCompra(c.id), [
            () => reservarClase({ classSessionId: deYoga, creditItemBalanceId: c.saldoDe(yoga) }),
            () => reservarClase({ classSessionId: dePilates, creditItemBalanceId: c.saldoDe(pilates) }),
          ])
          expect([a.status, b.status]).toEqual([201, 201])
          expect(await expira(c)).toBe(dias === null ? LEJOS.toISOString() : vence(aLas(8)))
        },
      )

      it.each<[string, string, number | null]>([
        ['desde la primera clase', 'la devolución', 30],
        ['desde la primera clase', 'el canje', 30],
        ['normal', 'la devolución', null],
        ['normal', 'el canje', null],
      ])(
        'un canje mientras se devuelve el primer uso (%s, primero %s) → la fecha es la del canje que queda vivo',
        async (_c, primero, dias) => {
          const c = await compra({ dias, expiresAt: dias === null ? LEJOS : null })
          const { reservationId } = await reservar(c.balanceId, aLas(5))
          const otra = await clase(aLas(10))
          const devolver = () => cancelar(reservationId)
          const canjear = () => reservarClase({ classSessionId: otra, creditItemBalanceId: c.balanceId })
          const fila = primero === 'el canje' ? [canjear, devolver] : [devolver, canjear]
          const resultados = await enFila(elSaldo(c.balanceId), fila)
          const canje = resultados[fila.indexOf(canjear)]
          expect(canje.status).toBe(201)
          expect(await expira(c)).toBe(dias === null ? LEJOS.toISOString() : vence(aLas(10)))
        },
      )
    })

    describe('cambios de horario y el Ilimitado que no se reserva al revés (tarea 3)', () => {
      let masaje: string
      beforeAll(async () => {
        // Citas: cualquier hora, sin aviso mínimo y con cambio de horario de la clienta (como el negocio de `ilimitadoReglas`).
        const todoElDia = Object.fromEntries(
          ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'].map(dia => [
            dia,
            { enabled: true, ranges: [{ open: '00:00', close: '23:59' }] },
          ]),
        )
        await prisma.reservationSettings.update({
          where: { venueId },
          data: {
            allowCustomerReschedule: true,
            minNoticeMin: 0,
            capacityMode: 'pacing',
            pacingMaxPerSlot: 10,
            minHoursBeforeCancel: null,
            operatingHours: todoElDia as Prisma.InputJsonValue,
          },
        })
        const { categoryId } = await prisma.product.findUniqueOrThrow({ where: { id: yoga }, select: { categoryId: true } })
        masaje = (
          await prisma.product.create({
            data: {
              venueId: venueId!,
              sku: `VIG-Masaje-${RUN}`,
              name: 'Masaje',
              type: 'APPOINTMENTS_SERVICE',
              duration: 60,
              categoryId,
              price: new Prisma.Decimal(500),
            },
            select: { id: true },
          })
        ).id
      })

      const ilimitado = () => compra({ ilimitados: [yoga] })
      const claseDe = async (reservationId: string) =>
        (await prisma.reservation.findUniqueOrThrow({ where: { id: reservationId }, select: { classSessionId: true } })).classSessionId!
      const estado = async (reservationId: string) =>
        (await prisma.reservation.findUniqueOrThrow({ where: { id: reservationId }, select: { status: true } })).status
      /** El estudio mueve la clase (DASHBOARD). */
      const moverClase = async (classSessionId: string, a: Date) =>
        updateClassSession(
          venueId!,
          classSessionId,
          { startsAt: a.toISOString(), endsAt: new Date(a.getTime() + H).toISOString() } as any,
          staffId,
        )
      /** Recepción cambia la reserva a una clase nueva de Yoga a la hora `a`. */
      const cambiarDeClase = async (reservationId: string, a: Date) =>
        rescheduleClassReservation({
          venueId: venueId!,
          reservationId,
          newClassSessionId: await clase(a),
          rescheduledBy: staffId!,
          audiencia: 'PERSONAL',
        })
      /** Una clase de Yoga que empezó `hace` ms, reservada y pagada con el canje de siempre (no se puede reservar en la página). */
      const claseQueYaEmpezo = async (balanceId: string, hace = H) => {
        const startsAt = new Date(Date.now() - hace)
        const reservationId = await reserva(startsAt, { classSessionId: await clase(startsAt) })
        await prisma.$transaction(tx =>
          redeemCreditsForReservation(tx, {
            venueId: venueId!,
            reservationId,
            confirmationCode: reservationId,
            balanceIds: [balanceId],
            creditsPerBalance: 1,
            customerId: ana,
          }),
        )
        return { reservationId, startsAt }
      }
      /** Una cita de masaje a la hora `a`, pagada con 1 crédito. */
      const cita = async (balanceId: string, a: Date) => {
        n += 1
        const { id } = await prisma.reservation.create({
          data: {
            venueId: venueId!,
            confirmationCode: `VIG3-${RUN}-${n}`,
            startsAt: a,
            endsAt: new Date(a.getTime() + H),
            blockedEndsAt: new Date(a.getTime() + H),
            duration: 60,
            status: 'CONFIRMED',
            customerId: ana,
            productId: masaje,
            guestName: 'Ana',
            guestPhone: '+525511112222',
            guestEmail: email,
            statusLog: [{ status: 'CONFIRMED', at: new Date().toISOString(), by: null }],
          },
          select: { id: true },
        })
        await prisma.$transaction(tx =>
          redeemCreditsForReservation(tx, {
            venueId: venueId!,
            reservationId: id,
            confirmationCode: id,
            balanceIds: [balanceId],
            creditsPerBalance: 1,
            customerId: ana,
          }),
        )
        return id
      }
      const elDia = (k: number) => formatInTimeZone(aLas(k), TZ, "d 'de' MMMM", { locale: es })
      const inicioDelDia = (k: number) => fromZonedTime(`${addCivilDays(HOY, k)}T00:00:00.000`, TZ).toISOString()
      const saldoDe = async (balanceId: string) =>
        (await prisma.creditItemBalance.findUniqueOrThrow({ where: { id: balanceId }, select: { remainingQuantity: true } }))
          .remainingQuantity
      const losSaldosDe = async (purchaseId: string, startsAt?: Date) =>
        (await lookupCustomerCredits(venueId!, ana, startsAt ? { startsAt } : undefined)).purchases.find((p: any) => p.id === purchaseId)!
          .itemBalances as any[]

      describe('el estudio mueve la clase o la cita cambia de hora: la fecha sigue', () => {
        it('mover la clase de la primera reserva → la fecha sigue a la clase, a más temprano y a más tarde', async () => {
          const c = await compra()
          const { reservationId } = await reservar(c.balanceId, aLas(10))
          await moverClase(await claseDe(reservationId), aLas(5))
          expect(await expira(c)).toBe(vence(aLas(5)))
          await moverClase(await claseDe(reservationId), aLas(15))
          expect(await expira(c)).toBe(vence(aLas(15)))
        })

        it('también con la reserva en «No llegó» sin devolución', async () => {
          const c = await compra()
          const empezo = new Date(Date.now() - H)
          const classSessionId = await clase(empezo)
          const reservationId = await reserva(empezo, { classSessionId, status: 'NO_SHOW' })
          await mov(c, 'REDEEM', -1, { reservationId })
          await recalcular([c.id])
          expect(await expira(c)).toBe(vence(empezo))
          await moverClase(classSessionId, aLas(-3))
          expect(await expira(c)).toBe(vence(aLas(-3)))
        })

        it('la cita que cambia de hora en el panel → la fecha la sigue', async () => {
          const c = await compra({ productos: [masaje] })
          const id = await cita(c.balanceId, aLas(10))
          expect(await expira(c)).toBe(vence(aLas(10)))
          await updateReservation(
            venueId!,
            id,
            { startsAt: aLas(5), endsAt: new Date(aLas(5).getTime() + H), duration: 60 },
            { writeOrigin: 'DASHBOARD' },
            staffId!,
          )
          expect(await expira(c)).toBe(vence(aLas(5)))
        })

        it('la cita que la clienta cambia con su apartado → la fecha la sigue', async () => {
          const c = await compra({ productos: [masaje] })
          const id = await cita(c.balanceId, aLas(10))
          const hold = await mintRescheduleAppointmentHold({ venueId: venueId!, reservationId: id, requestedStartsAt: aLas(15) })
          await rescheduleAppointmentReservation({
            venueId: venueId!,
            reservationId: id,
            newStartsAt: aLas(15),
            holdId: hold.id,
            rescheduledBy: 'CUSTOMER',
            writeOrigin: 'PUBLIC',
          })
          expect(await expira(c)).toBe(vence(aLas(15)))
        })
      })

      // Codex código r2 H3: la clienta tiene abierta «Confirma tu reserva» de mañana 10:00 y RECEPCIÓN mueve la clase a dentro de 90 min.
      // La página manda la hora que enseñó (`expectedStartsAt`); si ya no es la de la clase, 409 y no se aparta ni se canjea nada.
      describe('reservar con la hora que vio la clienta (expectedStartsAt)', () => {
        const enNoventaMinutos = () => new Date(Date.now() + 90 * 60_000)
        const reservasDe = (classSessionId: string) => prisma.reservation.count({ where: { venueId, classSessionId } })
        const canjesDe = (purchaseId: string) => prisma.creditTransaction.count({ where: { creditPackPurchaseId: purchaseId } })

        it.each([
          ['en UTC', (d: Date) => d.toISOString()],
          ['con la zona del negocio', (d: Date) => formatInTimeZone(d, TZ, "yyyy-MM-dd'T'HH:mm:ss.SSSXXX")],
        ])('la misma hora que la clase (%s) → reserva y la fecha cuenta desde ella', async (_, texto) => {
          const c = await compra()
          const classSessionId = await clase(aLas(1))
          const res = await reservarClase({ classSessionId, creditItemBalanceId: c.balanceId, expectedStartsAt: texto(aLas(1)) })
          expect(res.status).toBe(201)
          expect(await reservasDe(classSessionId)).toBe(1)
          expect(await expira(c)).toBe(vence(aLas(1)))
        })

        it('🔴 la clase se movió → 409 CLASS_TIME_CHANGED, sin reserva, sin canje y sin tocar el vencimiento', async () => {
          const c = await compra()
          const classSessionId = await clase(aLas(1))
          const vista = aLas(1).toISOString()
          await moverClase(classSessionId, enNoventaMinutos())
          const antes = await leer(c.id)

          const res = await reservarClase({ classSessionId, creditItemBalanceId: c.balanceId, expectedStartsAt: vista })
          expect(res.status).toBe(409)
          expect(res.body.code).toBe('CLASS_TIME_CHANGED')
          expect(await reservasDe(classSessionId)).toBe(0)
          expect(await saldoDe(c.balanceId)).toBe(10)
          expect(await canjesDe(c.id)).toBe(0)
          expect(await leer(c.id)).toEqual(antes)
          expect(antes.expiresAt).toBeNull()
        })

        it('sin expectedStartsAt (página ya publicada) → reserva como hoy, con la hora nueva', async () => {
          const c = await compra()
          const classSessionId = await clase(aLas(1))
          const nueva = enNoventaMinutos()
          await moverClase(classSessionId, nueva)
          const res = await reservarClase({ classSessionId, creditItemBalanceId: c.balanceId })
          expect(res.status).toBe(201)
          expect(await reservasDe(classSessionId)).toBe(1)
          expect(await expira(c)).toBe(vence(nueva))
        })
      })

      describe('cambiar de clase', () => {
        it.each<[string, () => Promise<{ id: string; balanceId: string }>]>([
          ['normal', () => compra()],
          ['Ilimitado', () => ilimitado()],
        ])('una que ya empezó, con el paquete vigente (%s) → la fecha no se mueve', async (_t, comprar) => {
          const c = await comprar()
          const { reservationId, startsAt } = await claseQueYaEmpezo(c.balanceId)
          expect(await expira(c)).toBe(vence(startsAt))
          await cambiarDeClase(reservationId, aLas(5))
          expect(await expira(c)).toBe(vence(startsAt))
        })

        it.each<[string, () => Promise<{ id: string; balanceId: string }>, string]>([
          ['normal', () => compra({ dias: 1 }), 'Los creditos han expirado'],
          ['Ilimitado', () => compra({ dias: 1, ilimitados: [yoga] }), 'CREDIT_UNLIMITED_AFTER_EXPIRY'],
        ])(
          'una que ya empezó, con el paquete vencido (%s) → se rechaza y no se cancela ni se devuelve nada',
          async (_t, comprar, error) => {
            const c = await comprar()
            const { reservationId, startsAt } = await claseQueYaEmpezo(c.balanceId, 3 * 24 * H)
            const antes = await expira(c)
            expect(antes).toBe(vencimientoDesde(startsAt, 1, TZ).toISOString())
            const fallo = await cambiarDeClase(reservationId, aLas(5)).catch(e => e)
            expect([fallo.code, fallo.message]).toContain(error)
            expect(await estado(reservationId)).toBe('CONFIRMED')
            expect(await prisma.creditTransaction.count({ where: { reservationId, type: 'REFUND' } })).toBe(0)
            expect(await expira(c)).toBe(antes)
          },
        )

        it('la única, sin empezar → la fecha sigue a la clase nueva', async () => {
          const c = await compra()
          const { reservationId } = await reservar(c.balanceId, aLas(10))
          await cambiarDeClase(reservationId, aLas(5))
          expect(await expira(c)).toBe(vence(aLas(5)))
        })

        // Codex código r1 H1: la reserva cambiada guarda la hora que tenía al cambiarse; el estudio ya no la mueve con la clase.
        it('cambio a tiempo y después el estudio corre la clase original a antes del cambio → la fecha sigue a la clase nueva', async () => {
          const c = await compra()
          const { reservationId } = await reservar(c.balanceId, aLas(10))
          const original = await claseDe(reservationId)
          await cambiarDeClase(reservationId, aLas(5))
          expect(await expira(c)).toBe(vence(aLas(5)))
          await moverClase(original, aLas(-3))
          expect(await expira(c)).toBe(vence(aLas(5)))
        })

        it('control: cambio tardío (la clase ya empezó) sigue contando, con su hora, aunque el estudio corra después la clase original', async () => {
          const c = await compra()
          const { reservationId, startsAt } = await claseQueYaEmpezo(c.balanceId)
          const original = await claseDe(reservationId)
          await cambiarDeClase(reservationId, aLas(5))
          expect(await expira(c)).toBe(vence(startsAt))
          await moverClase(original, aLas(-3))
          expect(await expira(c)).toBe(vence(startsAt))
        })

        it('Ilimitado con su única clase el día 10, movida al día 46 → entra y vence el día 76', async () => {
          const c = await ilimitado()
          const { reservationId } = await reservar(c.balanceId, aLas(10))
          await cambiarDeClase(reservationId, aLas(46))
          expect(await expira(c)).toBe(vence(aLas(46)))
        })

        it('Ilimitado con su única clase ya empezada, movida al día 46 → CREDIT_UNLIMITED_AFTER_EXPIRY (regresión)', async () => {
          const c = await ilimitado()
          const { reservationId } = await claseQueYaEmpezo(c.balanceId)
          await expect(cambiarDeClase(reservationId, aLas(46))).rejects.toMatchObject({ code: 'CREDIT_UNLIMITED_AFTER_EXPIRY' })
        })
      })

      describe('Ilimitado con clases los días 10 y 38: no se reserva al revés', () => {
        const conDosClases = async (comprar: () => Promise<{ id: string; balanceId: string; saldoDe: (p: string) => string }>) => {
          const c = await comprar()
          const primera = await reservar(c.balanceId, aLas(10))
          const segunda = await reservar(c.balanceId, aLas(38))
          expect(await expira(c)).toBe(vence(aLas(10)))
          return { c, primera: primera.reservationId, segunda: segunda.reservationId }
        }

        it('el día 7 se rechaza con el texto de la clienta y no cambia nada; el día 8 entra', async () => {
          const { c, segunda } = await conDosClases(ilimitado)
          const saldo = await saldoDe(c.balanceId)
          const classSessionId = await clase(aLas(7))
          const res = await reservarClase({ classSessionId, creditItemBalanceId: c.balanceId })
          expect(res.status).toBe(400)
          expect(res.body.code).toBe('CREDIT_UNLIMITED_LEAVES_OUT')
          expect(res.body.message).toBe(
            `Con lo que ya reservaste, tu Ilimitado cubre reservas desde el ${elDia(8)}. Elige otra fecha o cancela tu última reserva.`,
          )
          expect(await prisma.reservation.count({ where: { classSessionId } })).toBe(0)
          expect(await saldoDe(c.balanceId)).toBe(saldo)
          expect(await expira(c)).toBe(vence(aLas(10)))

          await reservar(c.balanceId, aLas(8))
          expect(await expira(c)).toBe(vence(aLas(8)))
          expect(await estado(segunda)).toBe('CONFIRMED')
        })

        it('recepción cambia la del día 10 al día 7 → el texto del personal, y nada se mueve', async () => {
          const { c, primera } = await conDosClases(ilimitado)
          await expect(cambiarDeClase(primera, aLas(7))).rejects.toMatchObject({
            code: 'CREDIT_UNLIMITED_LEAVES_OUT',
            message: `Con lo ya reservado, este Ilimitado cubre reservas desde el ${elDia(8)}. Elige otra fecha o cancela la última reserva.`,
          })
          expect(await estado(primera)).toBe('CONFIRMED')
          expect(await expira(c)).toBe(vence(aLas(10)))
        })

        it('lo que ve la página: noAntesDe el día 8 sin horario; con el horario del día 7, DEJA_FUERA', async () => {
          const { c } = await conDosClases(ilimitado)
          const [sinHorario] = await losSaldosDe(c.id)
          expect(sinHorario.noAntesDe).toBe(inicioDelDia(8))
          const [alSiete] = await losSaldosDe(c.id, aLas(7))
          expect(alSiete).toMatchObject({ sirve: false, motivo: 'DEJA_FUERA', noAntesDe: inicioDelDia(8) })
          const [alOcho] = await losSaldosDe(c.id, aLas(8))
          expect(alOcho).toMatchObject({ sirve: true })
        })

        it('una compra con Ilimitado y otro producto: el otro producto el día 7 también se rechaza, y también lo ve la página', async () => {
          const { c } = await conDosClases(() => compra({ productos: [yoga, pilates], ilimitados: [yoga] }))
          const res = await reservarClase({ classSessionId: await clase(aLas(7), pilates), creditItemBalanceId: c.saldoDe(pilates) })
          expect(res.status).toBe(400)
          expect(res.body.code).toBe('CREDIT_UNLIMITED_LEAVES_OUT')
          const saldos = await losSaldosDe(c.id)
          expect(saldos.map(s => s.noAntesDe)).toEqual([inicioDelDia(8), inicioDelDia(8)])
        })

        it('el mismo orden con un paquete normal → entra, la fecha se adelanta y la del día 38 sigue reservada', async () => {
          const c = await compra()
          await reservar(c.balanceId, aLas(10))
          const { reservationId: segunda } = await reservar(c.balanceId, aLas(38))
          await reservar(c.balanceId, aLas(7))
          expect(await expira(c)).toBe(vence(aLas(7)))
          expect(await estado(segunda)).toBe('CONFIRMED')
          expect((await losSaldosDe(c.id))[0]).not.toHaveProperty('noAntesDe')
        })

        it('el estudio movió la del día 38 al día 51 → reservar el día 15 entra (canje y página)', async () => {
          const { c, segunda } = await conDosClases(ilimitado)
          await moverClase(await claseDe(segunda), aLas(51))
          expect(await expira(c)).toBe(vence(aLas(10)))
          expect((await losSaldosDe(c.id, aLas(15)))[0]).toMatchObject({ sirve: true })
          await reservar(c.balanceId, aLas(15))
          expect(await expira(c)).toBe(vence(aLas(10)))
        })

        it('el estudio movió la del día 38 al día 51 → cambiar la del día 10 al día 15 entra: vence el día 45 y la del 51 sigue', async () => {
          const { c, primera, segunda } = await conDosClases(ilimitado)
          await moverClase(await claseDe(segunda), aLas(51))
          await cambiarDeClase(primera, aLas(15))
          expect(await expira(c)).toBe(vence(aLas(15)))
          expect(await estado(segunda)).toBe('CONFIRMED')
        })

        describe('lo que hace el estudio no se frena', () => {
          it('canje a mano hoy → entra y la fecha se adelanta; la del día 38 sigue reservada', async () => {
            const { c, segunda } = await conDosClases(ilimitado)
            const canje = await redeemItemManually(venueId!, c.balanceId, staffVenueId)
            expect(await expira(c)).toBe(vence(canje.createdAt))
            expect(await estado(segunda)).toBe('CONFIRMED')
          })

          it('«Sí llegó» de una de hoy → entra y la fecha se adelanta; la del día 38 sigue reservada', async () => {
            const c = await ilimitado()
            const { reservationId, startsAt } = await reservaQueYaEmpezo(c.balanceId)
            await markNoShow(venueId!, reservationId, staffId!)
            expect(await expira(c)).toBeNull()
            await reservar(c.balanceId, aLas(10))
            const { reservationId: segunda } = await reservar(c.balanceId, aLas(38))
            expect((await siLlego(reservationId)).outcome).toBe('UNDONE')
            expect(await expira(c)).toBe(vence(startsAt))
            expect(await estado(segunda)).toBe('CONFIRMED')
          })

          it('mover la clase del día 10 al día 5 → entra y la fecha se adelanta; la del día 38 sigue reservada', async () => {
            const { c, primera, segunda } = await conDosClases(ilimitado)
            await moverClase(await claseDe(primera), aLas(5))
            expect(await expira(c)).toBe(vence(aLas(5)))
            expect(await estado(segunda)).toBe('CONFIRMED')
          })
        })
      })

      describe('dos a la vez (traslape forzado, sin reintento por interbloqueo)', () => {
        sinTrabas()
        type Llamada = () => Promise<any>
        const orden = (primero: string, estudio: Llamada, clienta: Llamada) =>
          primero === 'el estudio' ? [estudio, clienta] : [clienta, estudio]

        it.each(['el estudio', 'la clienta'])(
          'el estudio mueve la primera clase al día 15 mientras la clienta cancela la del día 10 (primero %s) → vence el día 15',
          async primero => {
            const c = await compra()
            const { reservationId: a } = await reservar(c.balanceId, aLas(5))
            const { reservationId: b } = await reservar(c.balanceId, aLas(10))
            const claseA = await claseDe(a)
            await enFila(
              laCompra(c.id),
              orden(
                primero,
                () => moverClase(claseA, aLas(15)),
                () => cancelar(b),
              ),
            )
            expect(await expira(c)).toBe(vence(aLas(15)))
          },
        )

        it.each(['el estudio', 'la clienta'])(
          'el estudio mueve la primera clase al día 15 mientras la clienta reserva el día 10 (primero %s) → vence el día 10',
          async primero => {
            const c = await compra()
            const { reservationId: a } = await reservar(c.balanceId, aLas(5))
            const [claseA, otra] = [await claseDe(a), await clase(aLas(10))]
            const reservarOtra = () => reservarClase({ classSessionId: otra, creditItemBalanceId: c.balanceId })
            const resultados = await enFila(
              laCompra(c.id),
              orden(primero, () => moverClase(claseA, aLas(15)), reservarOtra),
            )
            expect(resultados[primero === 'el estudio' ? 1 : 0].status).toBe(201)
            expect(await expira(c)).toBe(vence(aLas(10)))
          },
        )

        it.each(['el canje', 'la devolución'])(
          'canjear Yoga mientras se devuelve la de Pilates de la misma compra (primero %s) → la fecha es la de Yoga',
          async primero => {
            const c = await compra({ productos: [yoga, pilates] })
            const { reservationId: dePilates } = await reservar(c.saldoDe(pilates), aLas(5), pilates)
            const deYoga = await clase(aLas(10))
            const canjear = () => reservarClase({ classSessionId: deYoga, creditItemBalanceId: c.saldoDe(yoga) })
            const devolver = () => cancelar(dePilates)
            const fila = primero === 'el canje' ? [canjear, devolver] : [devolver, canjear]
            const resultados = await enFila(laCompra(c.id), fila)
            expect(resultados[fila.indexOf(canjear)].status).toBe(201)
            expect(await expira(c)).toBe(vence(aLas(10)))
          },
        )
      })
    })
  })

  describe('tarea 4: vender en el POS y editar después de vender', () => {
    const DIA = 24 * H
    let paquete: string
    beforeEach(async () => {
      paquete = (
        await prisma.creditPack.create({
          data: {
            venueId: venueId!,
            name: 'Desde la primera',
            price: new Prisma.Decimal(1000),
            validityDays: 30,
            validityStartsOnFirstClass: true,
            items: { create: [{ productId: yoga, quantity: 10 }] },
          },
          select: { id: true },
        })
      ).id
    })
    const elPaquete = () => prisma.creditPack.findUniqueOrThrow({ where: { id: paquete }, include: { items: true } })
    const laCompra = (id: string) =>
      prisma.creditPackPurchase.findUniqueOrThrow({ where: { id }, select: { expiresAt: true, daysFromFirstClass: true, updatedAt: true } })
    const vender = (foto?: ReturnType<typeof leerFotoDelPaquete>) => sellPackInPerson(venueId!, paquete, ana, staffVenueId, { foto })

    it('POS sin foto, con el interruptor → sin estrenar: expiresAt null y daysFromFirstClass 30', async () => {
      const c = await vender()
      expect(await laCompra(c.id)).toMatchObject({ expiresAt: null, daysFromFirstClass: 30 })
    })

    it('POS sin foto, apagado → como hoy: vence en 30 días', async () => {
      await updateCreditPack(venueId!, paquete, { validityStartsOnFirstClass: false })
      const antes = Date.now()
      const c = await vender()
      const compra = await laCompra(c.id)
      expect(compra.daysFromFirstClass).toBeNull()
      expect(compra.expiresAt!.getTime()).toBeGreaterThanOrEqual(antes + 30 * DIA - 1000)
    })

    it('🔴 POS con foto: la dueña lo apaga y lo baja a 15 días antes de entregar → se entrega lo de la foto', async () => {
      const foto = leerFotoDelPaquete(firmarFotoDelPaquete(await elPaquete()))
      expect(foto).toMatchObject({ validityDays: 30, validityStartsOnFirstClass: true })
      await updateCreditPack(venueId!, paquete, { validityDays: 15, validityStartsOnFirstClass: false })
      const c = await vender(foto)
      expect(await laCompra(c.id)).toMatchObject({ expiresAt: null, daysFromFirstClass: 30 })
    })

    it('🔴 editar el paquete después de vender (apagarlo, cambiar los días, quitarlos) → lo vendido no cambia', async () => {
      const sinEstrenar = await vender()
      const estrenada = await vender()
      // Ya canjeó su primera clase: su fecha la puso la regla (aquí, a mano).
      await prisma.creditPackPurchase.update({ where: { id: estrenada.id }, data: { expiresAt: new Date(FIN_14_FEB) } })
      const antes = [await laCompra(sinEstrenar.id), await laCompra(estrenada.id)]

      await updateCreditPack(venueId!, paquete, { validityDays: 15 })
      await updateCreditPack(venueId!, paquete, { validityStartsOnFirstClass: false })
      await updateCreditPack(venueId!, paquete, { validityDays: null })

      expect(
        await prisma.creditPack.findUniqueOrThrow({
          where: { id: paquete },
          select: { validityDays: true, validityStartsOnFirstClass: true },
        }),
      ).toEqual({ validityDays: null, validityStartsOnFirstClass: false })
      expect([await laCompra(sinEstrenar.id), await laCompra(estrenada.id)]).toEqual(antes)
      expect(antes.map(c => c.daysFromFirstClass)).toEqual([30, 30])
    })

    it('un POS viejo manda validityDays: null sin el interruptor → queda apagado, sin error', async () => {
      await updateCreditPack(venueId!, paquete, { validityDays: null })
      expect(
        await prisma.creditPack.findUniqueOrThrow({
          where: { id: paquete },
          select: { validityDays: true, validityStartsOnFirstClass: true },
        }),
      ).toEqual({ validityDays: null, validityStartsOnFirstClass: false })
    })
  })

  // Tarea 5: ninguna respuesta que sirve un paquete o una compra deja caer los campos nuevos (un `select` explícito los esconde).
  describe('tarea 5: lo que se lee trae el interruptor y los días', () => {
    let paqueteDesde: string
    let paqueteNormal: string
    let sinEstrenar: { id: string }
    let normal: { id: string }
    beforeAll(async () => {
      const crear = async (name: string, desdeLaPrimera: boolean) =>
        (
          await prisma.creditPack.create({
            data: {
              venueId: venueId!,
              name,
              price: new Prisma.Decimal(1000),
              validityDays: 30,
              validityStartsOnFirstClass: desdeLaPrimera,
              items: { create: [{ productId: yoga, quantity: 10 }] },
            },
            select: { id: true },
          })
        ).id
      paqueteDesde = await crear('T5 desde la primera', true)
      paqueteNormal = await crear('T5 normal', false)
      const comprar = (creditPackId: string, expiresAt: Date | null, daysFromFirstClass: number | null) =>
        prisma.creditPackPurchase.create({
          data: {
            venueId: venueId!,
            customerId: ana,
            creditPackId,
            amountPaid: new Prisma.Decimal(1000),
            expiresAt,
            daysFromFirstClass,
            itemBalances: { create: [{ productId: yoga, originalQuantity: 10, remainingQuantity: 10 }] },
          },
          select: { id: true },
        })
      sinEstrenar = await comprar(paqueteDesde, null, 30)
      normal = await comprar(paqueteNormal, new Date(Date.now() + 30 * DIA_T5), null)
    })
    const DIA_T5 = 24 * H
    const de = <T extends { id: string }>(filas: T[], id: string) => filas.find(f => f.id === id)!

    it('la lista de paquetes (página de reservas, kiosco, tienda): el interruptor sólo en el paquete que lo tiene', async () => {
      const packs = await getAvailablePacks(venueId!)
      expect(de(packs, paqueteDesde)).toMatchObject({ validityDays: 30, validityStartsOnFirstClass: true })
      expect(de(packs, paqueteNormal)).toMatchObject({ validityDays: 30, validityStartsOnFirstClass: false })
    })

    it('«Mis créditos» de la página de reservas (lookupCustomerCredits): días sin fecha para la compra sin estrenar', async () => {
      const { purchases } = await lookupCustomerCredits(venueId!, ana)
      expect(de(purchases, sinEstrenar.id)).toMatchObject({ expiresAt: null, daysFromFirstClass: 30, productTypes: ['CLASS'] })
      expect(de(purchases, normal.id).daysFromFirstClass).toBeNull()
    })

    it('el panel: lista de paquetes, un paquete y las compras de la clienta (ficha y lista de compras)', async () => {
      expect(de(await getCreditPacks(venueId!), paqueteDesde)).toMatchObject({ validityStartsOnFirstClass: true })
      expect(await getCreditPackById(venueId!, paqueteDesde)).toMatchObject({ validityStartsOnFirstClass: true })
      const { purchases } = await getCustomerPurchases(venueId!, { customerId: ana, limit: 100 })
      expect(de(purchases, sinEstrenar.id)).toMatchObject({ expiresAt: null, daysFromFirstClass: 30 })
      expect(de(purchases, normal.id).daysFromFirstClass).toBeNull()
    })

    it('el POS (ANDROID, ficha de la clienta): sus compras traen los días', async () => {
      const { purchases } = await getCustomerCreditsById(venueId!, ana)
      expect(de(purchases, sinEstrenar.id)).toMatchObject({ expiresAt: null, daysFromFirstClass: 30, productTypes: ['CLASS'] })
      expect(de(purchases, normal.id)).not.toHaveProperty('productTypes')
    })

    it('el portal de la clienta: sus compras traen los días', async () => {
      const portal = await getCustomerPortal(venueId!, ana)
      expect(de(portal.credits.purchases, sinEstrenar.id)).toMatchObject({ expiresAt: null, daysFromFirstClass: 30 })
    })
  })
})
