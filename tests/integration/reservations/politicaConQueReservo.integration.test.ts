/**
 * Integración (base REAL desechable) — hz:2790c379:D2: el dueño cambia la política de cancelación y ya había reservas.
 *
 * Antes: se aplicaba la de HOY. La clienta reservó con «se devuelve si cancelas con 12 h», el dueño la cambió a «nunca» y ella perdía su
 * clase aunque cancelara a tiempo. Ahora: conserva la política con que reservó completa, salvo que la de hoy le convenga igual o más en todo.
 */
jest.mock('@/communication/rabbitmq/gcal-push-consumer', () => ({
  __esModule: true,
  publishPushNotification: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/services/reservation/avisosDeClase', () => ({
  ...jest.requireActual('@/services/reservation/avisosDeClase'),
  avisarClaseCancelada: jest.fn().mockResolvedValue(undefined),
}))

import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import {
  cancelReservation as cancelarDesdeLiga,
  getReservation,
  rescheduleReservation as cambiarDesdeLiga,
} from '@/controllers/public/reservation.public.controller'
import { redeemCreditsForReservation } from '@/services/reservation/creditRedemption.service'
import {
  cancelReservation,
  clasesAlCancelar,
  markNoShow,
  rescheduleClassReservation,
} from '@/services/dashboard/reservation.dashboard.service'
import { updateReservationSettings } from '@/services/dashboard/reservationSettings.service'
import type { AjustesDeCancelacion } from '@/services/reservation/politicaConQueReservo'

const RUN = Date.now()
const H = 3_600_000
/** Con la que abre cada prueba: completa con 12 h, sin quedarse el depósito, en línea hasta 2 h antes. */
const DE_FABRICA: AjustesDeCancelacion = {
  allowCustomerCancel: true,
  minHoursBeforeStart: 2,
  forfeitDeposit: false,
  creditRefundMode: 'TIME_BASED',
  creditFreeRefundHoursBefore: 12,
  creditLateRefundPercent: 0,
  creditNoShowRefund: false,
  allowCustomerReschedule: true,
}

describe('hz:2790c379:D2 · quien ya reservó conserva su política de cancelación (integración, base real)', () => {
  let orgId: string
  let venueId: string
  let clienta: { id: string }
  let yoga: { id: string }
  let pack: { id: string }
  const slug = `itest-politica-${RUN}`
  let n = 0

  /** El dueño guarda en Ajustes. La espera evita que caiga en el mismo milisegundo que una reserva. */
  const cambia = async (cancellation: Partial<AjustesDeCancelacion>) => {
    await new Promise(r => setTimeout(r, 5))
    await updateReservationSettings(venueId, { cancellation })
    await new Promise(r => setTimeout(r, 5))
  }

  const nuevaClase = (startsAt: Date) =>
    prisma.classSession.create({
      data: { venueId, productId: yoga.id, startsAt, endsAt: new Date(startsAt.getTime() + H), duration: 60, capacity: 10 },
      select: { id: true },
    })

  /** Reserva confirmada dentro de `horas`, pagada con 1 de 5 clases (saldo 4). */
  const inscrita = async (horas: number, extra: Partial<Prisma.ReservationUncheckedCreateInput> = {}) => {
    n += 1
    const purchase = await prisma.creditPackPurchase.create({
      data: {
        venueId,
        customerId: clienta.id,
        creditPackId: pack.id,
        amountPaid: new Prisma.Decimal(1000),
        expiresAt: new Date(Date.now() + 30 * 24 * H),
        itemBalances: { create: [{ productId: yoga.id, originalQuantity: 5, remainingQuantity: 5 }] },
      },
      select: { itemBalances: { select: { id: true } } },
    })
    const balanceId = purchase.itemBalances[0].id
    const startsAt = new Date(Date.now() + horas * H)
    const endsAt = new Date(startsAt.getTime() + H)
    const cancelSecret = `secreto-politica-${RUN}-${n}`
    const reserva = await prisma.reservation.create({
      data: {
        venueId,
        classSessionId: (await nuevaClase(startsAt)).id,
        confirmationCode: `POL-${RUN}-${n}`,
        startsAt,
        endsAt,
        blockedEndsAt: endsAt,
        duration: 60,
        status: 'CONFIRMED',
        confirmedAt: new Date(),
        channel: 'WEB',
        customerId: clienta.id,
        productId: yoga.id,
        cancelSecret,
        ...extra,
      },
    })
    await prisma.$transaction(tx =>
      redeemCreditsForReservation(tx, {
        venueId,
        reservationId: reserva.id,
        confirmationCode: reserva.confirmationCode,
        balanceIds: [balanceId],
        creditsPerBalance: 1,
        customerId: clienta.id,
      }),
    )
    return { reserva, balanceId, cancelSecret }
  }

  const saldo = async (id: string) => (await prisma.creditItemBalance.findUniqueOrThrow({ where: { id } })).remainingQuantity
  const leida = (id: string) => prisma.reservation.findUniqueOrThrow({ where: { id } })
  const anteriores = async () =>
    ((await prisma.reservationSettings.findUnique({ where: { venueId } }))?.politicasAnteriores ?? []) as Array<Record<string, unknown>>

  const pide = async (handler: (req: any, res: any, next: any) => unknown, cancelSecret: string, body: Record<string, unknown> = {}) => {
    const res: any = { json: jest.fn() }
    const next = jest.fn()
    await handler({ params: { venueSlug: slug, cancelSecret }, query: {}, body }, res, next)
    return { ficha: res.json.mock.calls[0]?.[0], error: next.mock.calls[0]?.[0] }
  }

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: 'ITEST Política', email: `itest-politica-${RUN}@test.com`, phone: '5550000000' },
    })
    orgId = org.id
    const venue = await prisma.venue.create({
      data: {
        name: 'ITEST Política',
        slug,
        organizationId: orgId,
        address: 'X',
        city: 'X',
        state: 'X',
        country: 'MX',
        zipCode: '00000',
        timezone: 'America/Mexico_City',
        status: 'TRIAL' as any,
      },
      select: { id: true },
    })
    venueId = venue.id
    const category = await prisma.menuCategory.create({ data: { venueId, name: 'Clases', slug: `clases-${RUN}` } })
    yoga = await prisma.product.create({
      data: { venueId, sku: `POL-yoga-${RUN}`, name: 'Yoga', type: 'CLASS', categoryId: category.id, price: new Prisma.Decimal(200) },
      select: { id: true },
    })
    pack = await prisma.creditPack.create({
      data: {
        venueId,
        name: '5 clases',
        price: new Prisma.Decimal(1000),
        validityDays: 30,
        items: { create: [{ productId: yoga.id, quantity: 5 }] },
      },
      select: { id: true },
    })
    clienta = await prisma.customer.create({ data: { venueId, firstName: 'Karla' }, select: { id: true } })
  })

  afterAll(async () => {
    if (!venueId) return
    const step = (fn: () => Promise<unknown>) => fn().catch(() => {})
    await step(() => prisma.creditTransaction.deleteMany({ where: { venueId } }))
    await step(() => prisma.creditItemBalance.deleteMany({ where: { creditPackPurchase: { venueId } } }))
    await step(() => prisma.creditPackPurchase.deleteMany({ where: { venueId } }))
    await step(() => prisma.reservation.deleteMany({ where: { venueId } }))
    await step(() => prisma.classSession.deleteMany({ where: { venueId } }))
    await step(() => prisma.creditPackItem.deleteMany({ where: { creditPack: { venueId } } }))
    await step(() => prisma.creditPack.deleteMany({ where: { venueId } }))
    await step(() => prisma.product.deleteMany({ where: { venueId } }))
    await step(() => prisma.menuCategory.deleteMany({ where: { venueId } }))
    await step(() => prisma.customer.deleteMany({ where: { venueId } }))
    await step(() => prisma.activityLog.deleteMany({ where: { venueId } }))
    await step(() => prisma.reservationSettings.deleteMany({ where: { venueId } }))
    await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
    await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
    await prisma.$disconnect()
  })

  beforeEach(async () => {
    await prisma.reservationSettings.deleteMany({ where: { venueId } })
    await prisma.reservationSettings.create({ data: { venueId, googleCalendarPushEnabled: false } })
  })

  it('🔴 reservó con «se devuelve con 12 h» y el dueño la cambia a «nunca»: cancela a 24 h y recupera su clase', async () => {
    const { reserva, balanceId } = await inscrita(24)
    await cambia({ creditRefundMode: 'NEVER' })

    expect((await cancelReservation(venueId, reserva.id, 'CUSTOMER')).creditsRefunded).toBe(1)
    expect(await saldo(balanceId)).toBe(5)
  })

  it('quien reserva DESPUÉS del cambio tiene la política nueva', async () => {
    await cambia({ creditRefundMode: 'NEVER' })
    const { reserva, balanceId } = await inscrita(24)

    expect((await cancelReservation(venueId, reserva.id, 'CUSTOMER')).creditsRefunded).toBe(0)
    expect(await saldo(balanceId)).toBe(4)
  })

  it('si el cambio le conviene más, gana el cambio: de «nunca» a «siempre»', async () => {
    await cambia({ creditRefundMode: 'NEVER' })
    const { reserva, balanceId } = await inscrita(24)
    await cambia({ creditRefundMode: 'ALWAYS' })

    expect((await cancelReservation(venueId, reserva.id, 'CUSTOMER')).creditsRefunded).toBe(1)
    expect(await saldo(balanceId)).toBe(5)
  })

  it('🔴 con tres políticas distintas vale la de cuando reservó: ni la de en medio ni la de hoy', async () => {
    const { cancelSecret } = await inscrita(24)
    await cambia({ minHoursBeforeStart: 48 })
    await cambia({ minHoursBeforeStart: 72 })

    expect((await pide(getReservation, cancelSecret)).ficha.cancellation).toMatchObject({ allowed: true, minHoursBeforeStart: 2 })
  })

  it('🔴 y si la de en medio le convenía más, tampoco es la suya', async () => {
    await cambia({ minHoursBeforeStart: 48 })
    const { cancelSecret } = await inscrita(24)
    await cambia({ minHoursBeforeStart: 2 })
    await cambia({ minHoursBeforeStart: 72 })

    expect((await pide(getReservation, cancelSecret)).ficha.cancellation).toMatchObject({ allowed: false, minHoursBeforeStart: 48 })
  })

  it('🔴 el plazo: la liga la deja cancelar con sus 2 h aunque hoy pidan 48, y dice SUS horas', async () => {
    const { cancelSecret, balanceId } = await inscrita(24)
    await cambia({ minHoursBeforeStart: 48, creditFreeRefundHoursBefore: 48 })

    const { ficha } = await pide(getReservation, cancelSecret)
    expect(ficha.cancellation).toMatchObject({ allowed: true, minHoursBeforeStart: 2, creditsRefundable: 1 })
    expect(ficha.reschedule).toMatchObject({ allowed: true, minHoursBeforeStart: 2 })

    const { ficha: cancelada, error } = await pide(cancelarDesdeLiga, cancelSecret, { expectedCreditsRefunded: 1 })
    expect(error).toBeUndefined()
    expect(cancelada).toMatchObject({ status: 'CANCELLED', creditsRefunded: 1 })
    expect(await saldo(balanceId)).toBe(5)
  })

  it('🔴 pasado SU plazo, el rechazo dice sus horas y no las de hoy', async () => {
    const { cancelSecret } = await inscrita(1)
    await cambia({ minHoursBeforeStart: 48 })

    const { error } = await pide(cancelarDesdeLiga, cancelSecret)
    expect(error.message).toContain('menos de 2 horas')
  })

  it('🔴 si el dueño apaga cancelar y cambiar en línea, quien ya había reservado todavía puede', async () => {
    const { cancelSecret } = await inscrita(24)
    await cambia({ allowCustomerCancel: false, allowCustomerReschedule: false })

    const { ficha } = await pide(getReservation, cancelSecret)
    expect(ficha.cancellation).toMatchObject({ allowed: true, allowCustomerCancel: true })
    expect(ficha.reschedule.allowed).toBe(true)
  })

  it('🔴 el depósito: reservó con «se devuelve» y hoy se pierde con menos de 48 h: se le devuelve sin preguntar', async () => {
    const { reserva, cancelSecret } = await inscrita(24, {
      depositAmount: new Prisma.Decimal(100),
      depositStatus: 'PAID',
      depositPaidAt: new Date(),
      depositProcessorRef: `pi_politica_${RUN}`,
    })
    await cambia({ forfeitDeposit: true, minHoursBeforeStart: 48 })

    expect((await pide(getReservation, cancelSecret)).ficha.depositForfeitHours).toBeNull()
    await cancelReservation(venueId, reserva.id, 'staff-de-prueba')
    // Este negocio de prueba no tiene Stripe: la devolución queda pedida y fallida, a la vista. Lo que importa: no quedó sin decidir.
    expect(await leida(reserva.id)).toMatchObject({ depositStatus: 'PAID', refundStatus: 'FAILED' })
  })

  it('🔴 no llegó: reservó cuando su clase regresaba y el dueño lo apagó: regresa', async () => {
    await cambia({ creditNoShowRefund: true })
    const { reserva, balanceId } = await inscrita(-1)
    await cambia({ creditNoShowRefund: false })

    await markNoShow(venueId, reserva.id, 'staff-de-prueba')
    expect(await saldo(balanceId)).toBe(5)
  })

  it.each(['CONFIRMED', 'PENDING'] as const)('🔴 si la cambian de clase después, conserva la suya (%s)', async status => {
    const { reserva, balanceId } = await inscrita(24, { status, ...(status === 'PENDING' && { confirmedAt: null }) })
    await cambia({ creditRefundMode: 'NEVER' })
    const otra = await nuevaClase(new Date(Date.now() + 30 * H))
    await rescheduleClassReservation({
      venueId,
      reservationId: reserva.id,
      newClassSessionId: otra.id,
      rescheduledBy: 'CUSTOMER',
      audiencia: 'CLIENTA',
    } as any)
    const { changedToReservationId } = await leida(reserva.id)

    expect((await cancelReservation(venueId, changedToReservationId!, 'CUSTOMER')).creditsRefunded).toBe(1)
    expect(await saldo(balanceId)).toBe(5)
  })

  it('🔴 desde su liga cambia de clase dos veces con SU plazo, y la última reserva todavía conserva la suya', async () => {
    const { cancelSecret, balanceId } = await inscrita(24)
    await cambia({ minHoursBeforeStart: 48, creditRefundMode: 'NEVER' })

    let liga = cancelSecret
    for (const horas of [26, 28]) {
      const startsAt = new Date(Date.now() + horas * H)
      const { id: classSessionId } = await nuevaClase(startsAt)
      const { ficha, error } = await pide(cambiarDesdeLiga, liga, { classSessionId })
      expect(error).toBeUndefined()
      expect(ficha).toMatchObject({ status: 'CONFIRMED', startsAt })
      expect(ficha.cancelSecret).not.toBe(liga)
      liga = ficha.cancelSecret
    }

    const { ficha: cancelada, error } = await pide(cancelarDesdeLiga, liga, { expectedCreditsRefunded: 1 })
    expect(error).toBeUndefined()
    expect(cancelada).toMatchObject({ status: 'CANCELLED', creditsRefunded: 1 })
    expect(await saldo(balanceId)).toBe(5)
  })

  it('🔴 si la de hoy mejora una cosa y empeora otra, conserva la suya completa: no puede cambiar de clase fuera de SU plazo', async () => {
    await cambia({ minHoursBeforeStart: 24 })
    const { cancelSecret } = await inscrita(3)
    await cambia({ minHoursBeforeStart: 2, allowCustomerReschedule: false })

    const { ficha } = await pide(getReservation, cancelSecret)
    expect(ficha.reschedule).toMatchObject({ allowed: false, minHoursBeforeStart: 24 })
    expect(ficha.cancellation).toMatchObject({ allowed: false, minHoursBeforeStart: 24 })
  })

  it('lo que se dice antes de cancelar es lo que después pasa', async () => {
    const { reserva, balanceId } = await inscrita(24)
    await cambia({ creditRefundMode: 'NEVER' })

    const dicho = (await clasesAlCancelar(await leida(reserva.id), 'staff-de-prueba', new Date())).reduce((suma, p) => suma + p.regresan, 0)
    expect(dicho).toBe(1)
    expect((await cancelReservation(venueId, reserva.id, 'staff-de-prueba')).creditsRefunded).toBe(dicho)
    expect(await saldo(balanceId)).toBe(4 + dicho)
  })

  it('volver a guardar lo mismo (el panel reenvía todo) no agrega versiones; cambiar otra cosa, tampoco', async () => {
    await cambia(DE_FABRICA)
    await updateReservationSettings(venueId, { slotIntervalMin: 30 })
    expect(await anteriores()).toHaveLength(0)

    await cambia({ creditFreeRefundHoursBefore: 24 })
    expect(await anteriores()).toEqual([{ ...DE_FABRICA, hasta: expect.any(String) }])
  })

  it('🔴 un negocio que nunca había guardado Ajustes: vale la política de fábrica con que se reservó', async () => {
    await prisma.reservationSettings.deleteMany({ where: { venueId } })
    const { reserva } = await inscrita(24)
    await cambia({ creditRefundMode: 'NEVER' })

    expect((await cancelReservation(venueId, reserva.id, 'CUSTOMER')).creditsRefunded).toBe(1)
  })
})
