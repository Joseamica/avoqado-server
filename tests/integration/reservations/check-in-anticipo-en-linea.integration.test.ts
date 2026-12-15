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
import {
  checkInReservation,
  checkInReservationAndOpenOrder,
  undoCheckInConSello,
  type CheckInActor,
} from '@/services/reservation/checkIn.service'
import { sqlLateralDeLaCuenta } from '@/services/dashboard/salesSummaryPoblacion'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { PRESUPUESTO_DEL_SELLO } from '@/services/wallet/stampLedger.service'
import { payCashOrder } from '@/services/mobile/order.mobile.service'
import {
  abrirCasosDeAnticiposSinAplicar,
  CATEGORIA_ANTICIPO_SIN_APLICAR,
  llaveDeAnticipoSinAplicar,
} from '@/services/moneyCases/anticiposSinAplicar'

// Codex c4 #1: el cobro en efectivo de la cola (`payCashOrder`) avisa por socket, alertas y recibo; aquí no hay servidor de sockets.
jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null) }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))

const RUN = Date.now()

describe('hz:fa9494ad:D14 — llegada de una reserva con anticipo pagado en línea (integration, real DB)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let staffId: string | undefined
  let actor: CheckInActor
  let yogaId: string
  let masajeId: string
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

  /** «Deshacer llegada» del panel: la misma transacción que abre el controlador. */
  const deshacer = (reservationId: string) =>
    withDeadlockRetry(tx => undoCheckInConSello(tx, { reservationId, venueId: venueId!, actor, source: 'DASHBOARD', now: new Date() }), {
      etiqueta: 'undoCheckIn',
      ...PRESUPUESTO_DEL_SELLO,
    })

  /** Las cuentas VIVAS de la reserva y los anticipos que siguen aplicados en ellas (sin su devolución). */
  const vivasDeLaReserva = async (reservationId: string) => {
    const vivas = await prisma.order.findMany({
      where: { venueId, reservationId, status: { notIn: ['CANCELLED', 'DELETED'] } },
      include: { payments: { where: { status: 'COMPLETED' }, include: { tenderType: { select: { systemKind: true } } } } },
    })
    const anticiposVivos = vivas.flatMap(o =>
      o.payments.filter(
        p =>
          p.type !== 'REFUND' &&
          p.tenderType?.systemKind === 'RESERVATION_PREPAYMENT' &&
          !o.payments.some(
            r => r.type === 'REFUND' && (r.processorData as { originalPaymentId?: string } | null)?.originalPaymentId === p.id,
          ),
      ),
    )
    return { vivas, anticiposVivos }
  }

  /** Lo que falta en una cuenta, con la misma cuenta del Resumen de ventas. */
  const faltaDe = async (orderId: string) => {
    const [fila] = await prisma.$queryRawUnsafe<Array<{ falta: Prisma.Decimal }>>(
      `SELECT cuenta.falta FROM "Order" o ${sqlLateralDeLaCuenta('o')} WHERE o.id = $1`,
      orderId,
    )
    return Number(fila.falta)
  }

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
    // Codex c4 #1: también cobra en efectivo (el cobro valida que sea del negocio).
    const staff = await prisma.staff.create({
      data: {
        email: `recep-ant-${RUN}@test.com`,
        firstName: 'Recepción',
        lastName: 'ITEST',
        venues: { create: { venueId: venue.id, role: 'CASHIER', active: true } },
      },
    })
    staffId = staff.id
    actor = { type: 'HUMAN', staffId: staff.id }
    const category = await prisma.menuCategory.create({ data: { venueId: venue.id, name: 'Clases', slug: `clases-ant-${RUN}` } })
    const yoga = await prisma.product.create({
      data: { venueId: venue.id, sku: `ANT-${RUN}`, name: 'Yoga', categoryId: category.id, price: new Prisma.Decimal(200) },
    })
    yogaId = yoga.id
    masajeId = (
      await prisma.product.create({
        data: { venueId: venue.id, sku: `ANT-M-${RUN}`, name: 'Masaje', categoryId: category.id, price: new Prisma.Decimal(880) },
        select: { id: true },
      })
    ).id
    customerId = (await prisma.customer.create({ data: { venueId: venue.id, firstName: 'Ana' }, select: { id: true } })).id
  })

  afterAll(async () => {
    const step = (fn: () => Promise<unknown>) => fn().catch(() => {})
    if (!venueId) return
    await step(() => prisma.moneyAnomaly.deleteMany({ where: { venueId } }))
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
    await step(() => prisma.staffVenue.deleteMany({ where: { venueId } }))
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
    expect(log.data).toMatchObject({ applied: '200.00', deposit: '300.00', notApplied: '100.00' })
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

  // Codex c1 #1: la apertura de la cuenta y el deshacer toman el MISMO candado de la fila de la reserva y deciden con lo leído después.
  // Antes, un deshacer que entraba mientras la cuenta se abría dejaba la reserva «Confirmada» con una cuenta viva y su anticipo aplicado.
  it('🔴 abrir la cuenta y deshacer la llegada A LA VEZ: o la llegada sigue con su anticipo, o queda «Confirmada» sin anticipo vivo', async () => {
    for (let vuelta = 0; vuelta < 5; vuelta += 1) {
      // Llegada ya marcada cuya cuenta no nació (el primer intento falló): el siguiente toque la abre mientras otro la deshace.
      const r = await conAnticipo(80, {
        status: 'CHECKED_IN',
        checkedInAt: new Date(),
        statusLog: [
          { status: 'CONFIRMED', at: new Date(Date.now() - 60_000).toISOString(), by: null },
          { status: 'CHECKED_IN', at: new Date().toISOString(), by: staffId!, source: 'DASHBOARD' },
        ],
      })
      await Promise.allSettled([llegada(r.id), deshacer(r.id)])

      const { status } = await prisma.reservation.findUniqueOrThrow({ where: { id: r.id } })
      const { vivas, anticiposVivos } = await vivasDeLaReserva(r.id)
      if (status === 'CHECKED_IN') {
        expect(vivas).toHaveLength(1)
        expect(anticiposVivos).toHaveLength(1)
        expect(await faltaDe(vivas[0].id)).toBe(120)
      } else {
        expect(status).toBe('CONFIRMED')
        expect(anticiposVivos).toHaveLength(0)
      }
    }
  })

  // Llegada → deshacer → llegada otra vez: la cuenta anulada NO se reabre; nace otra con su propia llave (`resdep:<la nueva>`), que no
  // choca con la del primero ni con la de su anulación (`resdep-undo:<la anulada>`).
  it('🔴 llegada → deshacer → llegada: una sola cuenta viva con un solo «Pagado en línea», y se puede deshacer otra vez', async () => {
    const r = await conAnticipo(80)
    await llegada(r.id)
    await deshacer(r.id)
    const segunda = await llegada(r.id)

    const { vivas, anticiposVivos } = await vivasDeLaReserva(r.id)
    expect(vivas).toHaveLength(1)
    expect(segunda.orderId).toBe(vivas[0].id)
    expect(anticiposVivos).toHaveLength(1)
    expect(anticiposVivos[0].idempotencyKey).toBe(`resdep:${vivas[0].id}`)
    expect(Number(anticiposVivos[0].amount)).toBe(80)
    expect(await faltaDe(vivas[0].id)).toBe(120)

    await deshacer(r.id)
    const despues = await vivasDeLaReserva(r.id)
    expect(despues.vivas).toHaveLength(0)
    expect(despues.anticiposVivos).toHaveLength(0)
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: r.id } })).status).toBe('CONFIRMED')
    // Cada anulación con su llave; el depósito sigue pagado en la reserva.
    const anulaciones = await prisma.payment.findMany({
      where: { venueId, type: 'REFUND', idempotencyKey: { startsWith: 'resdep-undo:' }, order: { reservationId: r.id } },
      select: { idempotencyKey: true },
    })
    expect(anulaciones).toHaveLength(2)
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: r.id } })).depositStatus).toBe('PAID')
  })

  // hz:fa9494ad:D14 (Codex c4 #2). GERENTE deshace una llegada equivocada (su cuenta se anula con el reverso del anticipo) → la
  // clienta llega de verdad → RECEPCIÓN marca la llegada y se guarda, pero falla la apertura de su cuenta → RECEPCIÓN reintenta.
  // Antes el reintento contestaba «ya registrada» sin cuenta para siempre: la cuenta anulada por el deshacer contaba como «ya hubo».
  describe('reintento de la llegada tras deshacer otra (Codex c4 #2)', () => {
    /** La llegada se guarda y su cuenta NO se abre (lo que deja una apertura que falló). */
    const llegadaSinCuenta = (reservationId: string) =>
      prisma.$transaction(tx => checkInReservation(tx, { reservationId, venueId: venueId!, actor, source: 'DASHBOARD', now: new Date() }))

    it('🔴 la segunda llegada cuya cuenta no se abrió: el reintento SÍ la abre, con su anticipo', async () => {
      const r = await conAnticipo(80)
      await llegada(r.id)
      await deshacer(r.id)
      expect((await llegadaSinCuenta(r.id)).outcome).toBe('CHECKED_IN')

      const reintento = await llegada(r.id)

      const { vivas, anticiposVivos } = await vivasDeLaReserva(r.id)
      expect(vivas).toHaveLength(1)
      expect(reintento).toMatchObject({ outcome: 'already', orderId: vivas[0].id, orderCreated: true })
      expect(anticiposVivos).toHaveLength(1)
      expect(await faltaDe(vivas[0].id)).toBe(120)
    })

    it('regresión: si el negocio canceló la cuenta de la llegada vigente, el reintento NO abre otra', async () => {
      const r = await conAnticipo(80)
      await llegada(r.id)
      await deshacer(r.id)
      const segunda = await llegada(r.id)
      await prisma.order.update({ where: { id: segunda.orderId! }, data: { status: 'CANCELLED' } })

      const reintento = await llegada(r.id)

      expect(reintento).toMatchObject({ outcome: 'already', orderId: null, orderCreated: false })
      expect(await prisma.order.count({ where: { venueId, reservationId: r.id } })).toBe(2)
    })
  })

  // hz:fa9494ad:D14 (Codex c4 #1). La CAJERA cobra en efectivo SIN RED lo que falta (queda en la cola), alguien deshace la llegada
  // en el panel y DESPUÉS la caja sube su cola. Antes la cuenta quedaba «Pagada» $880 con $580 de dinero real: el reverso del
  // anticipo no reabría el saldo y el efectivo ya capturado reabría la cuenta contando el anticipo anulado.
  describe('efectivo de la cola sin red que llega después de deshacer la llegada (Codex c4 #1)', () => {
    /** El efectivo que ya entró al cajón y llega por la cola (dinero capturado, no un cobro nuevo). */
    const efectivoDeLaCola = (orderId: string, pesos: number) =>
      payCashOrder(venueId!, orderId, {
        amount: pesos * 100,
        tip: 0,
        staffId: staffId!,
        idempotencyKey: `cola-${RUN}-${Math.random().toString(36).slice(2, 10)}`,
        isOfflineReplay: true,
      })
    const casosDe = (orderId: string) =>
      prisma.moneyAnomaly.count({ where: { stripeEventId: llaveDeAnticipoSinAplicar(orderId), category: CATEGORIA_ANTICIPO_SIN_APLICAR } })
    const laCuenta = (orderId: string) => prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { payments: true } })

    it('🔴 la cuenta NO queda pagada: debe los $300 del anticipo, trae UN efectivo de $580 y el vigilante abre el caso', async () => {
      const r = await conAnticipo(300, { productId: masajeId })
      const { orderId } = await llegada(r.id)
      await deshacer(r.id)
      await efectivoDeLaCola(orderId!, 580)

      const order = await laCuenta(orderId!)
      expect(order.status).not.toBe('CANCELLED')
      expect(order.paymentStatus).toBe('PARTIAL')
      expect(Number(order.paidAmount)).toBe(580)
      expect(Number(order.remainingBalance)).toBe(300)
      expect(await faltaDe(order.id)).toBe(300)
      const efectivos = order.payments.filter(p => p.type !== 'REFUND' && p.method === 'CASH')
      expect(efectivos).toHaveLength(1)
      expect(Number(efectivos[0].amount)).toBe(580)
      // El reverso no devuelve dinero: sólo vuelve a deber el anticipo anulado.
      const reverso = order.payments.find(p => p.idempotencyKey === `resdep-undo:${order.id}`)
      expect(Number(reverso?.reopenedAmount)).toBe(300)
      // El depósito sigue PAGADO en la reserva y la cuenta viva no lo trae: lo atiende la bandeja de casos de dinero.
      await abrirCasosDeAnticiposSinAplicar()
      expect(await casosDe(order.id)).toBe(1)
    })

    it('con el depósito ya devuelto a la clienta: la cuenta debe sus $300 y el vigilante NO abre caso', async () => {
      const r = await conAnticipo(300, { productId: masajeId })
      const { orderId } = await llegada(r.id)
      await deshacer(r.id)
      await prisma.reservation.update({ where: { id: r.id }, data: { depositStatus: 'REFUNDED', refundStatus: 'SUCCEEDED' } })
      await efectivoDeLaCola(orderId!, 580)

      const order = await laCuenta(orderId!)
      expect(order.paymentStatus).toBe('PARTIAL')
      expect(Number(order.remainingBalance)).toBe(300)
      await abrirCasosDeAnticiposSinAplicar()
      expect(await casosDe(order.id)).toBe(0)
    })

    it('el anticipo cubría la cuenta entera (PAID): deshacer no reabre nada', async () => {
      const r = await conAnticipo(200)
      const { orderId } = await llegada(r.id)
      await deshacer(r.id)

      const order = await laCuenta(orderId!)
      expect(order.status).toBe('CANCELLED')
      expect(order.paymentStatus).toBe('PAID')
      expect(Number(order.paidAmount)).toBe(200)
      expect(Number(order.remainingBalance)).toBe(0)
      expect(order.payments.find(p => p.idempotencyKey === `resdep-undo:${order.id}`)?.reopenedAmount ?? null).toBeNull()
    })
  })

  it('el primer anticipo del negocio crea solo su medio de sistema, una vez', async () => {
    const medios = await prisma.venueTenderType.findMany({ where: { venueId, systemKind: 'RESERVATION_PREPAYMENT' } })
    expect(medios).toHaveLength(1)
  })
})
