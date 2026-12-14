/**
 * Integration (REAL DB) — hz:fa9494ad:D14: la llegada de una reserva con anticipo PAGADO en línea abre la cuenta con ese anticipo
 * ya aplicado como el pago «Pagado en línea», y la caja sólo cobra lo que falta.
 *
 * Antes: la cuenta nacía al precio completo y la caja cobraba otra vez lo que la clienta ya había pagado al reservar.
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test'

import '../../__helpers__/integration-setup'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { checkInReservationAndOpenOrder, type CheckInActor } from '@/services/reservation/checkIn.service'
import { sqlLateralDeLaCuenta } from '@/services/dashboard/salesSummaryPoblacion'

const RUN = Date.now()

describe('hz:fa9494ad:D14 — llegada de una reserva con anticipo pagado en línea (integration, real DB)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let staffId: string | undefined
  let actor: CheckInActor
  let yogaId: string
  let customerId: string

  const mkReservation = async (extra: Partial<Prisma.ReservationUncheckedCreateInput> = {}) =>
    prisma.reservation.create({
      data: {
        venueId: venueId!,
        confirmationCode: `ITEST-ANT-${RUN}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`,
        startsAt: new Date(Date.now() + 3600_000),
        endsAt: new Date(Date.now() + 7200_000),
        blockedEndsAt: new Date(Date.now() + 7200_000),
        duration: 60,
        status: 'CONFIRMED',
        productId: yogaId,
        customerId,
        guestName: 'Ana',
        statusLog: [{ status: 'CONFIRMED', at: new Date().toISOString(), by: null }],
        ...extra,
      },
    })

  const conAnticipo = (importe: number, extra: Partial<Prisma.ReservationUncheckedCreateInput> = {}) =>
    mkReservation({
      depositAmount: new Prisma.Decimal(importe),
      depositStatus: 'PAID',
      depositPaidAt: new Date(),
      depositProcessorRef: `pi_itest_${RUN}_${Math.random().toString(36).slice(2, 8)}`,
      ...extra,
    })

  const llegada = (reservationId: string) =>
    checkInReservationAndOpenOrder({ reservationId, venueId: venueId!, actor, source: 'DASHBOARD', now: new Date() })

  /** La cuenta de la reserva, sus pagos con su medio, y lo que la caja ve que falta (la misma cuenta del Resumen de ventas). */
  const cuentaDeLaReserva = async (reservationId: string) => {
    const orders = await prisma.order.findMany({
      where: { venueId, reservationId },
      include: { payments: { include: { tenderType: { select: { systemKind: true } }, allocations: true } } },
    })
    expect(orders).toHaveLength(1)
    const [order] = orders
    const [fila] = await prisma.$queryRawUnsafe<Array<{ sin_cobrar: boolean; falta: Prisma.Decimal }>>(
      `SELECT (cuenta.abierta AND NOT cuenta.es_venta AND cuenta.falta > 0.005) AS sin_cobrar, cuenta.falta FROM "Order" o ${sqlLateralDeLaCuenta('o')} WHERE o.id = $1`,
      order.id,
    )
    return { order, pagos: order.payments, sinCobrar: fila.sin_cobrar, falta: Number(fila.falta) }
  }

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: 'ITEST ANT Org', email: `itest-ant-${RUN}@test.com`, phone: '5550000000' },
    })
    orgId = org.id
    const venue = await prisma.venue.create({
      data: {
        name: 'ITEST ANT Venue',
        slug: `itest-ant-${RUN}`,
        organizationId: org.id,
        address: 'X',
        city: 'X',
        state: 'X',
        country: 'MX',
        zipCode: '00000',
        timezone: 'America/Mexico_City',
      },
    })
    venueId = venue.id
    const staff = await prisma.staff.create({ data: { email: `recep-ant-${RUN}@test.com`, firstName: 'Recepción', lastName: 'ITEST' } })
    staffId = staff.id
    actor = { type: 'HUMAN', staffId: staff.id }
    const category = await prisma.menuCategory.create({ data: { venueId: venue.id, name: 'Clases', slug: `clases-ant-${RUN}` } })
    const yoga = await prisma.product.create({
      data: { venueId: venue.id, sku: `ANT-${RUN}`, name: 'Yoga', categoryId: category.id, price: new Prisma.Decimal(200) },
    })
    yogaId = yoga.id
    customerId = (await prisma.customer.create({ data: { venueId: venue.id, firstName: 'Ana' }, select: { id: true } })).id
  })

  afterAll(async () => {
    const step = (fn: () => Promise<unknown>) => fn().catch(() => {})
    if (!venueId) return
    await step(() => prisma.paymentEffect.deleteMany({ where: { venueId } }))
    await step(() => prisma.paymentAllocation.deleteMany({ where: { order: { venueId } } }))
    await step(() => prisma.payment.deleteMany({ where: { venueId } }))
    await step(() => prisma.orderItemModifier.deleteMany({ where: { orderItem: { order: { venueId } } } }))
    await step(() => prisma.orderItem.deleteMany({ where: { order: { venueId } } }))
    await step(() => prisma.order.deleteMany({ where: { venueId } }))
    await step(() => prisma.activityLog.deleteMany({ where: { venueId } }))
    await step(() => prisma.reservation.deleteMany({ where: { venueId } }))
    await step(() => prisma.venueTenderTypeRevision.deleteMany({ where: { tenderType: { venueId } } }))
    await step(() => prisma.venueTenderType.deleteMany({ where: { venueId } }))
    await step(() => prisma.customer.deleteMany({ where: { venueId } }))
    await step(() => prisma.product.deleteMany({ where: { venueId } }))
    await step(() => prisma.menuCategory.deleteMany({ where: { venueId } }))
    await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
    if (staffId) await step(() => prisma.staff.deleteMany({ where: { id: staffId } }))
    if (orgId) await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
  })

  it('🔴 anticipo parcial: la cuenta vale lo de siempre, trae «Pagado en línea» y sólo falta la diferencia', async () => {
    const r = await conAnticipo(80)
    await llegada(r.id)
    const { order, pagos, falta, sinCobrar } = await cuentaDeLaReserva(r.id)

    expect(Number(order.total)).toBe(200)
    expect(pagos).toHaveLength(1)
    expect(pagos[0]).toMatchObject({
      status: 'COMPLETED',
      method: 'OTHER',
      fundsFlow: 'EXTERNAL_RECORDED',
      shiftId: null,
      merchantAccountId: null,
      processedById: null,
      idempotencyKey: `resdep:${order.id}`,
    })
    expect(Number(pagos[0].amount)).toBe(80)
    expect(Number(pagos[0].tipAmount)).toBe(0)
    expect(pagos[0].tenderType?.systemKind).toBe('RESERVATION_PREPAYMENT')
    expect(pagos[0].allocations.map(a => Number(a.amount))).toEqual([80])
    expect(order.paymentStatus).toBe('PARTIAL')
    expect(falta).toBe(120)
    expect(sinCobrar).toBe(true)
    expect(await prisma.activityLog.count({ where: { venueId, entityId: order.id, action: 'RESERVATION_DEPOSIT_APPLIED' } })).toBe(1)
    // El depósito sigue siendo de la reserva: cancelarla lo devuelve por su camino de siempre.
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: r.id } })).depositStatus).toBe('PAID')
  })

  it('🔴 anticipo por el total: la cuenta nace pagada y no sale en «Sin cobrar»', async () => {
    const r = await conAnticipo(200)
    await llegada(r.id)
    const { order, pagos, falta, sinCobrar } = await cuentaDeLaReserva(r.id)

    expect(Number(pagos[0].amount)).toBe(200)
    expect(order.paymentStatus).toBe('PAID')
    expect(falta).toBe(0)
    expect(sinCobrar).toBe(false)
  })

  it('anticipo MAYOR que la cuenta: se aplica sólo hasta el total y el sobrante queda anotado', async () => {
    const r = await conAnticipo(300)
    await llegada(r.id)
    const { order, pagos, falta } = await cuentaDeLaReserva(r.id)

    expect(Number(pagos[0].amount)).toBe(200)
    expect(falta).toBe(0)
    const log = await prisma.activityLog.findFirstOrThrow({ where: { venueId, entityId: order.id, action: 'RESERVATION_DEPOSIT_APPLIED' } })
    expect(log.data).toMatchObject({ applied: 200, deposit: 300, notApplied: 100 })
  })

  it.each([
    ['ya devuelto', { depositStatus: 'REFUNDED' as const, refundStatus: 'SUCCEEDED' as const }],
    ['con la devolución pedida', { refundStatus: 'PENDING' as const }],
    ['con la devolución fallida', { refundStatus: 'FAILED' as const }],
    ['todavía sin pagar', { depositStatus: 'PENDING' as const, depositPaidAt: null }],
  ])('un anticipo %s NO se aplica: la cuenta queda completa por cobrar', async (_caso, extra) => {
    const r = await conAnticipo(80, extra)
    await llegada(r.id)
    const { order, pagos, falta } = await cuentaDeLaReserva(r.id)

    expect(pagos).toHaveLength(0)
    expect(order.paymentStatus).toBe('PENDING')
    expect(falta).toBe(200)
  })

  it('marcar la llegada dos veces no aplica el anticipo dos veces', async () => {
    const r = await conAnticipo(80)
    await llegada(r.id)
    await llegada(r.id).catch(() => {})
    const { pagos, falta } = await cuentaDeLaReserva(r.id)

    expect(pagos).toHaveLength(1)
    expect(falta).toBe(120)
  })

  it('dos llegadas A LA VEZ (dos pantallas): una sola cuenta y un solo «Pagado en línea»', async () => {
    const r = await conAnticipo(80)
    await Promise.allSettled([llegada(r.id), llegada(r.id)])
    const { pagos, falta } = await cuentaDeLaReserva(r.id)

    expect(pagos).toHaveLength(1)
    expect(falta).toBe(120)
  })

  it('el primer anticipo del negocio crea solo su medio de sistema, una vez', async () => {
    const medios = await prisma.venueTenderType.findMany({ where: { venueId, systemKind: 'RESERVATION_PREPAYMENT' } })
    expect(medios).toHaveLength(1)
  })
})
