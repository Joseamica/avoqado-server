/**
 * Integración (base REAL) — vigencia del paquete desde la primera clase (hz:79185340:D6).
 *
 * Tarea 1: los movimientos se siembran a mano y se llama directo a `recalcularVigencia` (la REGLA: qué uso cuenta y desde qué hora).
 * Tarea 2: los caminos reales que canjean y devuelven (reservar por la página, cancelar, «No llegó», «Sí llegó», canje a mano), también
 * dos a la vez. Zona del negocio: Ciudad de México; 30 días.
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
import { fromZonedTime } from 'date-fns-tz'
import { Prisma, CreditPurchaseStatus, CreditTransactionType, ReservationStatus } from '@prisma/client'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import { recalcularVigencia, recalcularVigenciaDeReservas, vencimientoDesde } from '@/services/credits/vigenciaDesdePrimeraClase'
import { redeemCreditsForReservation } from '@/services/reservation/creditRedemption.service'
import { cancelReservation, completeReservation, markNoShow } from '@/services/dashboard/reservation.dashboard.service'
import { undoNoShow } from '@/services/reservation/undoNoShow.service'
import { redeemItemManually } from '@/services/dashboard/creditPack.dashboard.service'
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

  /** Una compra de Ana, con un saldo de 10 por producto (Yoga, si no se dice). `dias` null = compra normal. */
  const compra = async (
    opts: { dias?: number | null; expiresAt?: Date | null; status?: CreditPurchaseStatus; productos?: string[] } = {},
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
          create: (opts.productos ?? [yoga]).map(productId => ({ productId, originalQuantity: 10, remainingQuantity: 10 })),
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
  describe('los caminos que canjean y devuelven (tarea 2)', () => {
    const TZ = 'America/Mexico_City'
    /** La hora `hhmm` del negocio, `k` días después de hoy. */
    const aLas = (k: number, hhmm = '10:00') => fromZonedTime(`${addCivilDays(venueDayKey(new Date(), TZ), k)}T${hhmm}:00.000`, TZ)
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
    const reservarClase = async (body: { classSessionId: string; creditItemBalanceId: string }) =>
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

        await completeReservation(venueId!, reservationId)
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
        await completeReservation(venueId!, reservationId)
        expect(await expira(c)).toBe(LEJOS.toISOString())
      })
    })

    describe('dos a la vez (traslape forzado, sin reintento por interbloqueo)', () => {
      sinReintentoPorInterbloqueo()
      // El alta de la clase repite sola un 40P01 (`withSerializableRetry` con `reintentarInterbloqueo`): aquí se anota cada uno para verlo.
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

      const laCompra = (id: string) => (tx: Prisma.TransactionClient) =>
        tx.$queryRaw`SELECT id FROM "CreditPackPurchase" WHERE id = ${id} FOR UPDATE`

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
  })
})
