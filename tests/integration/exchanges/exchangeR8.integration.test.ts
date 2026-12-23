import { Prisma } from '@prisma/client'
import { fromZonedTime } from 'date-fns-tz'
import prisma from '@/utils/prismaClient'
import { createExchange, type CreateExchangeBody } from '@/services/exchanges/exchange.service'
import { adoptarAntesDeFirmar, postCashSaleToDrawer } from '@/services/shared/cashDrawerPosting'
import { CashDrawerReconcilerJob, defaults } from '@/jobs/cash-drawer-reconciler.job'
import { getSalesSummary } from '@/services/dashboard/sales-summary.dashboard.service'
import { getBasicMetricsData } from '@/services/dashboard/generalStats.dashboard.service'
import { getTransactions } from '@/services/mobile/transaction.mobile.service'
import { aggregatePaymentsByMethod } from '@/services/legacy/mergedPayments.service'
import { getBankAndCashSummary, getIncomeStatement } from '@/services/dashboard/accounting.dashboard.service'
import { readShiftPaymentsForClose, aggregateShiftPayments } from '@/services/tpv/shift.tpv.service'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { executeExchangeInTransaction, payCashOrder } from '@/services/mobile/order.mobile.service'
import { operationHash } from '@/utils/operationHash'
import { writeRefundInTx } from '@/services/shared/writeRefundInTx'
import { seedClothingSale } from './seedExchange'
import { runWithContext } from '@/observability/executionContext'
import { marcarCobroDeLaPeticion } from '@/services/shared/cajaDelCobro'
import { abrirTurnoDeCaja } from '@/services/shared/turnoDeCaja'
import { calculateExpectedAmount, closeSession } from '@/services/mobile/cash-drawer.mobile.service'
import { randomUUID } from 'crypto'
import { DEL_CORTE } from '@/services/shared/eventosDelCorte'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn(async () => undefined) }))
jest.mock('@/services/shared/cashDrawerPosting', () => {
  const real = jest.requireActual('@/services/shared/cashDrawerPosting')
  return {
    ...real,
    postCashRefundToDrawer: jest.fn(real.postCashRefundToDrawer),
    postCashSaleToDrawer: jest.fn(real.postCashSaleToDrawer),
    adoptarAntesDeFirmar: jest.fn(real.adoptarAntesDeFirmar),
  }
})
jest.mock('@/services/shared/writeRefundInTx', () => {
  const real = jest.requireActual('@/services/shared/writeRefundInTx')
  return { ...real, writeRefundInTx: jest.fn(real.writeRefundInTx) }
})
jest.setTimeout(90000)
type Seed = Awaited<ReturnType<typeof seedClothingSale>>
const fixtures: Seed[] = []
async function seed(price = 400) {
  const s = await seedClothingSale()
  fixtures.push(s)
  await prisma.venue.update({ where: { id: s.venueId }, data: { seatCapExempt: true, timezone: 'America/Mexico_City' } })
  await prisma.product.update({ where: { id: s.products[3].id }, data: { price: new Prisma.Decimal(price) } })
  await prisma.payment.updateMany({ where: { venueId: s.venueId }, data: { createdAt: new Date(s.drawer.openedAt.getTime() - 60000) } })
  return s
}
function body(s: Seed, price = 400): CreateExchangeBody {
  return s.body({
    taken: [{ productId: s.products[3].id, quantity: 1 }],
    settlement: {
      kind: price > 500 ? 'COLLECT' : 'PAYOUT',
      method: 'CASH',
      expectedDifferenceCents: (price - 500) * 100,
      cashDrawerSessionId: s.drawer.id,
    },
  })
}
const events = (s: Seed) => prisma.cashDrawerEvent.findMany({ where: { venueId: s.venueId }, take: 20 })
const reconciler = (now: Date) => new CashDrawerReconcilerJob({ cron: { start: () => undefined, stop: () => undefined }, now: () => now })

/** Sólo Date en Node: PostgreSQL/Prisma mantienen sus propios relojes reales. */
function transactionClock(at: Date) {
  jest.useFakeTimers({
    now: at,
    doNotFake: [
      'hrtime',
      'nextTick',
      'performance',
      'queueMicrotask',
      'setTimeout',
      'clearTimeout',
      'setInterval',
      'clearInterval',
      'setImmediate',
      'clearImmediate',
    ],
  })
}

beforeAll(() => {
  const u = new URL(process.env.TEST_DATABASE_URL!)
  expect(['localhost', '127.0.0.1']).toContain(u.hostname)
  expect(u.pathname).toMatch(/^\/avoqado_(?:h1a_test_\d{8}(?:_\d+)?|cambio_test_20261020)$/)
})
afterEach(() => {
  jest.useRealTimers()
  jest.restoreAllMocks()
})
afterAll(async () => {
  for (const s of fixtures) {
    await prisma.fiscalEmisor.deleteMany({ where: { venueId: s.venueId } })
    await s.cleanup()
  }
  await prisma.$disconnect()
})

describe('R8: el dato confirmado sobrevive a recuperación y reportes', () => {
  it('un efectivo ya capturado que llega después a la venta nueva conserva SU caja, no la del cambio', async () => {
    const s = await seed(600)
    const { exchange: e } = await createExchange(s.input(body(s, 600)))
    await prisma.cashDrawerSession.update({ where: { id: s.drawer.id }, data: { status: 'CLOSED', closedAt: new Date() } })
    await prisma.shift.update({ where: { id: s.shift.id }, data: { status: 'CLOSED', endTime: new Date() } })
    const shift = await prisma.shift.create({ data: { venueId: s.venueId, staffId: s.staffId, status: 'OPEN', startTime: new Date() } })
    const next = await prisma.cashDrawerSession.create({
      data: {
        venueId: s.venueId,
        openedByStaffId: s.staffId,
        openedByName: 'S2',
        startingAmount: 0,
        shiftId: shift.id,
      },
    })
    jest.mocked(postCashSaleToDrawer).mockResolvedValueOnce('FAILED')
    const late = await payCashOrder(s.venueId, e.newOrderId, {
      amount: 10000,
      tip: 0,
      staffId: s.staffId,
      idempotencyKey: `late-${e.id}`,
      isOfflineReplay: true,
    })
    const p = await prisma.payment.findUniqueOrThrow({ where: { id: late.paymentId } })
    await reconciler(new Date(p.createdAt.getTime() + 10 * 60000)).runNow()
    expect((await events(s)).filter(r => r.localId === `srv-cash-sale:${p.id}`).map(r => [r.sessionId, Number(r.amount)])).toEqual([
      [next.id, 100],
    ])
    expect((await events(s)).filter(r => r.localId === `srv-cash-sale:${e.paymentIds.at(-1)}`).map(r => r.sessionId)).toEqual([s.drawer.id])
  })

  it('el instante contable es UTC real incluso si la conexión Postgres tiene zona de México', async () => {
    const s = await seed()
    const real = prisma.$transaction.bind(prisma)
    jest.spyOn(prisma, '$transaction').mockImplementationOnce(((run: (tx: Prisma.TransactionClient) => Promise<unknown>, options: object) =>
      real(async tx => {
        await tx.$executeRaw`SET LOCAL TIME ZONE 'America/Mexico_City'`
        return run(tx)
      }, options)) as typeof prisma.$transaction)
    const before = Date.now()
    const { exchange: e } = await createExchange(s.input(body(s)))
    const after = Date.now()
    const rows = await prisma.payment.findMany({ where: { id: { in: [...e.refundPaymentIds, ...e.paymentIds] } }, take: 20 })
    const order = await prisma.order.findUniqueOrThrow({ where: { id: e.newOrderId } })
    const exchange = await prisma.exchange.findUniqueOrThrow({ where: { id: e.id } })
    for (const row of [...rows, order, exchange]) {
      expect(row.createdAt.getTime()).toBeGreaterThanOrEqual(before)
      expect(row.createdAt.getTime()).toBeLessThanOrEqual(after)
    }
    expect(rows.map(r => r.createdAt.toISOString())).toEqual(rows.map(() => order.createdAt.toISOString()))
  })

  it('la venta nueva guarda el turno que ganó sus cobros si S1 cierra antes del primer reclamo', async () => {
    const s = await seed()
    let shiftId = ''
    const real = jest.requireActual('@/services/shared/writeRefundInTx').writeRefundInTx
    jest.mocked(writeRefundInTx).mockImplementationOnce(async (tx, input) => {
      // Otra conexión cierra/reabre después de crear la venta, antes de reclamar su primer movimiento.
      await prisma.shift.update({ where: { id: s.shift.id }, data: { status: 'CLOSED', endTime: new Date() } })
      shiftId = (await prisma.shift.create({ data: { venueId: s.venueId, staffId: s.staffId, status: 'OPEN', startTime: new Date() } })).id
      return real(tx, input)
    })
    const { exchange: e } = await createExchange(s.input(body(s)))
    const newOrder = await prisma.order.findUniqueOrThrow({ where: { id: e.newOrderId } })
    const payments = await prisma.payment.findMany({ where: { id: { in: [...e.refundPaymentIds, ...e.paymentIds] } }, take: 20 })
    expect(payments.map(p => p.shiftId)).toEqual(payments.map(() => shiftId))
    expect(newOrder.shiftId).toBe(shiftId)
    expect(Number((await prisma.shift.findUniqueOrThrow({ where: { id: shiftId } })).totalSales)).toBe(-100)
  })

  it('la bitácora ya existe si el proceso muere antes de todos los efectos; el replay no la duplica', async () => {
    const s = await seed()
    const input = s.input(body(s))
    const requestHash = operationHash({ venueId: s.venueId, ...input.body, idempotencyKey: undefined, isOfflineReplay: undefined })
    const outcome = await executeExchangeInTransaction({ ...input, requestHash, originalOrderId: s.order.id })
    expect('replay' in outcome).toBe(false)
    if (!('postCommit' in outcome)) throw new Error('Expected a completed immediate exchange')
    const log = await prisma.activityLog.findMany({ where: { venueId: s.venueId, action: 'EXCHANGE_CREATED' }, take: 10 })
    expect(log).toHaveLength(1)
    expect(log[0]).toMatchObject({
      entityId: outcome.exchangeId,
      staffId: s.staffId,
      data: {
        differenceAmount: -100,
        deviceId: input.body.deviceId,
        isOfflineReplay: false,
      },
    })
    await createExchange(input)
    expect(await prisma.activityLog.count({ where: { venueId: s.venueId, action: 'EXCHANGE_CREATED' } })).toBe(1)
  })

  it('COLLECT conserva la caja elegida también cuando la recuperación pierde su ventana temporal', async () => {
    const s = await seed(600)
    const input = s.input(body(s, 600))
    const requestHash = operationHash({ venueId: s.venueId, ...input.body, idempotencyKey: undefined, isOfflineReplay: undefined })
    const outcome = await executeExchangeInTransaction({ ...input, requestHash, originalOrderId: s.order.id })
    if (!('postCommit' in outcome)) throw new Error('Expected a completed immediate exchange')
    const payment = await prisma.payment.findUniqueOrThrow({ where: { id: outcome.response.paymentIds.at(-1)! } })
    await prisma.cashDrawerSession.update({
      where: { id: s.drawer.id },
      data: {
        status: 'CLOSED',
        closedAt: new Date(payment.createdAt.getTime() - 1),
        actualAmount: 100,
        overShort: 0,
      },
    })
    const s2 = await prisma.cashDrawerSession.create({
      data: {
        venueId: s.venueId,
        openedByStaffId: s.staffId,
        openedByName: 'S2',
        startingAmount: 200,
        openedAt: payment.createdAt,
      },
    })
    await reconciler(new Date(payment.createdAt.getTime() + 10 * 60000)).runNow()
    expect((await events(s)).filter(r => r.type === 'CASH_SALE').map(r => [r.sessionId, Number(r.amount)])).toEqual([[s.drawer.id, 100]])
    expect(await prisma.cashDrawerEvent.count({ where: { sessionId: s2.id } })).toBe(0)
    expect((await prisma.exchange.findUniqueOrThrow({ where: { id: outcome.exchangeId } })).cashDrawerSessionId).toBe(s.drawer.id)
  })

  // Ronda 7 (Codex vc-codigo-r6 #2): el PAYOUT ya no es un efecto después del commit; va en la transacción del Cambio. No hay caída entre
  // los dos: el Cambio y su salida de caja quedan juntos o no queda ninguno.
  it('guarda S1 con el PAYOUT ya adentro (misma transacción); el conciliador no lo repite ni lo mueve aunque sólo S2 cubra la fecha; repetir no duplica', async () => {
    const s = await seed()
    const input = s.input(body(s))
    const { exchange: e } = await createExchange(input)
    expect((await events(s)).map(r => [r.type, r.sessionId, Number(r.amount)])).toEqual([['PAY_OUT', s.drawer.id, 100]])
    const refund = await prisma.payment.findUniqueOrThrow({ where: { id: e.refundPaymentIds[0] } })
    await prisma.cashDrawerSession.update({
      where: { id: s.drawer.id },
      data: {
        status: 'CLOSED',
        closedAt: new Date(refund.createdAt.getTime() - 1),
        actualAmount: 100,
        overShort: 0,
      },
    })
    const s2 = await prisma.cashDrawerSession.create({
      data: {
        venueId: s.venueId,
        openedByStaffId: s.staffId,
        openedByName: 'S2',
        startingAmount: 200,
        openedAt: refund.createdAt,
      },
    })
    const job = reconciler(new Date(refund.createdAt.getTime() + 10 * 60000))
    await job.runNow()
    await job.runNow()
    expect((await events(s)).map(r => [r.type, r.sessionId, Number(r.amount)])).toEqual([['PAY_OUT', s.drawer.id, 100]])
    expect((await events(s))[0]).toMatchObject({ staffId: s.staffId, orderId: s.order.id, note: 'Reembolso: Cambio de producto' })
    expect(await prisma.cashDrawerEvent.count({ where: { sessionId: s2.id } })).toBe(0)
    expect((await prisma.exchange.findUniqueOrThrow({ where: { id: e.id } })).cashDrawerSessionId).toBe(s.drawer.id)
    // El corte firmado después de la salida no se toca: ya la contaba.
    expect(Number((await prisma.cashDrawerSession.findUniqueOrThrow({ where: { id: s.drawer.id } })).overShort)).toBe(0)
    expect((await createExchange(input)).replay).toBe(true)
    expect(await events(s)).toHaveLength(1)
  })

  it.each([400, 600])('un solo instante a medianoche local: venta, porciones y cobros (%s)', async price => {
    const s = await seed(price)
    const at = fromZonedTime('2026-10-31T23:59:59.999', 'America/Mexico_City')
    const previous = new Date(at.getTime() - 864e5)
    await prisma.order.update({ where: { id: s.order.id }, data: { createdAt: previous } })
    await prisma.payment.updateMany({ where: { venueId: s.venueId }, data: { createdAt: previous } })
    transactionClock(at)
    const { exchange: e } = await createExchange(s.input(body(s, price)))
    jest.useRealTimers()
    jest.restoreAllMocks()
    const rows = await prisma.payment.findMany({ where: { id: { in: [...e.refundPaymentIds, ...e.paymentIds] } }, take: 20 })
    expect(rows.map(r => r.createdAt.toISOString())).toEqual(rows.map(() => at.toISOString()))
    expect((await prisma.order.findUniqueOrThrow({ where: { id: e.newOrderId } })).createdAt).toEqual(at)
    // El libro conserva el orden de las porciones sin sumar milisegundos al reloj.
    expect(
      rows
        .filter(r => r.type === 'REFUND')
        .sort((a, b) => a.id.localeCompare(b.id))
        .map(r => r.id),
    ).toEqual(e.refundPaymentIds)
  })

  it('a medianoche del negocio todos los reportes registran sólo -$100 el mismo día, sin -$400 al siguiente', async () => {
    const s = await seed()
    await prisma.fiscalEmisor.create({
      data: {
        venueId: s.venueId,
        rfc: 'AAA010101AAA',
        legalName: 'Fiscal de prueba',
        regimenFiscal: '601',
        lugarExpedicion: '01000',
        includeCashInAccounting: true,
        includeOffTerminalSalesInGlobal: true,
      },
    })
    const tz = 'America/Mexico_City'
    const at = fromZonedTime('2026-10-31T23:59:59.999', tz)
    const previous = new Date(at.getTime() - 864e5)
    await prisma.order.update({ where: { id: s.order.id }, data: { createdAt: previous } })
    await prisma.payment.updateMany({ where: { venueId: s.venueId }, data: { createdAt: previous } })
    transactionClock(at)
    await createExchange(s.input(body(s)))
    jest.useRealTimers()
    jest.restoreAllMocks()
    for (const [day, delta] of [
      ['2026-10-31', -100],
      ['2026-11-01', 0],
    ] as const) {
      const from = fromZonedTime(`${day}T00:00:00.000`, tz),
        to = fromZonedTime(`${day}T23:59:59.999`, tz)
      const summary = await getSalesSummary(s.venueId, {
        startDate: from.toISOString(),
        endDate: to.toISOString(),
        groupBy: 'paymentMethod',
      })
      expect(summary.summary.netSales).toBe(delta)
      expect(summary.byPaymentMethodDetailed?.reduce((n, p) => n + p.amount, 0) ?? 0).toBe(delta)
      const metrics = await getBasicMetricsData(s.venueId, {
        fromDate: from.toISOString(),
        toDate: to.toISOString(),
        responseMode: 'aggregated-v1',
      })
      // Esta tarjeta histórica muestra cobros brutos (no resta ningún reembolso, tampoco los ordinarios).
      expect(metrics.summary.totalAmount).toBe(0)
      const transactions = await getTransactions(s.venueId, 1, 100, { dateFrom: from.toISOString(), dateTo: to.toISOString() })
      expect(transactions.data.reduce((sum, row) => sum + row.amount, 0)).toBe(delta)
      const methods = await aggregatePaymentsByMethod(
        s.venueId,
        { fromDate: from, toDate: to, includeRefunds: true, excludeCancelledOrders: false },
        'dinero',
      )
      expect(methods.reduce((n, p) => n + p.amount, 0)).toBe(delta)
      const banks = await getBankAndCashSummary(s.venueId, { from: day, to: day })
      expect(banks.totals.cashInflowCents).toBe(delta * 100)
      const income = await getIncomeStatement(s.venueId, { from: day, to: day })
      expect(income.revenue.netRevenueCents).toBe(delta * 100)
      expect(income.fiscalRevenue.netRevenueCents).toBe(delta * 100)
    }
    expect(Number((await prisma.shift.findUniqueOrThrow({ where: { id: s.shift.id } })).totalSales)).toBe(400)
    const cut = aggregateShiftPayments(await readShiftPaymentsForClose(s.venueId, s.shift.id, previous, at, null))
    expect(Number(cut.totalSales)).toBe(400)
    expect((await events(s)).map(r => [r.type, Number(r.amount)])).toEqual([['PAY_OUT', 100]])
  })

  it('la recuperación ordinaria por ventana y el PAYOUT inmediato siguen funcionando', async () => {
    const s = await seed()
    const e = (await createExchange(s.input(body(s)))).exchange
    expect((await events(s)).map(r => [r.type, r.sessionId, Number(r.amount)])).toEqual([['PAY_OUT', s.drawer.id, 100]])
    expect(await defaults.findUnpostedCashRefunds(new Date(0), new Date(Date.now() + 1000), 200)).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: e.refundPaymentIds[0] })]),
    )
    const ordinary = await seed()
    const r = await issueRefund({
      venueId: ordinary.venueId,
      staffId: ordinary.staffId,
      paymentId: ordinary.payments[0].id,
      amount: 10000,
      reason: 'RETURNED_GOODS',
    })
    await prisma.cashDrawerEvent.deleteMany({ where: { venueId: ordinary.venueId } })
    const refund = await prisma.payment.findUniqueOrThrow({ where: { id: r.refundId } })
    await reconciler(new Date(refund.createdAt.getTime() + 10 * 60000)).runNow()
    expect((await events(ordinary)).map(r => [r.type, r.sessionId, Number(r.amount)])).toEqual([['PAY_OUT', ordinary.drawer.id, 100]])
  })
})

/**
 * Ronda 6 (founder, dirección B), regla 2 «Cambio: nunca a un corte firmado» (Codex vc-codigo r5 #3): el efectivo de un Cambio va a la
 * caja que mandó el aparato si sigue abierta; si ya cerró, o el SERVIDOR todavía no la conoce, cae en la caja abierta de hoy de esa caja,
 * también en una que se abre después el mismo día. Nunca en una sesión firmada.
 */
describe('Ronda 6 · regla 2: el efectivo de un Cambio nunca entra a un corte firmado', () => {
  const aparatos: string[] = []
  afterAll(async () => {
    await prisma.terminal.deleteMany({ where: { deviceUid: { in: aparatos } } })
  })
  /** El POS de la caja principal: su cobro en vivo lleva la hora de llegada (`horaDelCobro`), como en producción. */
  async function enElPos<T>(s: Seed, fn: () => Promise<T>): Promise<T> {
    const uid = `pos-${s.venueId}`
    if (!aparatos.includes(uid)) {
      aparatos.push(uid)
      await prisma.terminal.create({
        data: { venueId: s.venueId, name: 'POS de la caja', type: 'POS_ANDROID', deviceUid: uid, serialNumber: uid },
      })
    }
    return runWithContext(
      { correlationId: `r6-${randomUUID()}`, source: 'http', entrypoint: 'POST /api/v1/mobile/prueba/exchanges', aparatoDelPos: uid },
      fn,
    )
  }
  /** El GERENTE cuenta y firma la caja (lo que deja `closeSession`): conteo, diferencia y quién. */
  const firmar = (s: Seed, contado: number, diferencia: number, closedAt = new Date()) =>
    prisma.cashDrawerSession.update({
      where: { id: s.drawer.id },
      data: { status: 'CLOSED', closedAt, actualAmount: contado, overShort: diferencia, closedByStaffId: s.staffId },
    })
  const abrir = (s: Seed, fondo: number, openedAt?: Date) =>
    abrirTurnoDeCaja({
      venueId: s.venueId,
      staffId: s.staffId,
      staffName: 'Cajera',
      startingCash: fondo,
      source: 'CAJA_MOVIL',
      localId: randomUUID(),
      caja: { tipo: 'PRINCIPAL' },
      openedAt,
    })
  const corte = async (id: string) => {
    const c = await prisma.cashDrawerSession.findUniqueOrThrow({
      where: { id },
      select: {
        status: true,
        actualAmount: true,
        overShort: true,
        startingAmount: true,
        // hz:de3ca3e4:D1 (plan v12 §3): el corte es lo suyo; lo que llegó después de firmarlo va debajo, aparte.
        events: { where: DEL_CORTE, select: { type: true, amount: true, note: true } },
      },
    })
    return {
      contado: c.actualAmount == null ? null : Number(c.actualAmount),
      diferencia: c.overShort == null ? null : Number(c.overShort),
      esperado: Number(calculateExpectedAmount(c)),
      movimientos: c.events.filter(e => e.type !== 'OPEN').map(e => [e.type, Number(e.amount)]),
    }
  }
  const unaCaja = (body: CreateExchangeBody, cashDrawerSessionId: string) => ({
    ...body,
    settlement: { ...body.settlement, cashDrawerSessionId },
  })

  // hz:de3ca3e4:D1 (v12.3 B1, Codex v12 r2): el Cambio guarda en su transacción la gaveta que eligió el aparato. Si ya la firmaron, sus $80
  // quedan debajo de ESE corte («llegó después»), nunca dentro ni en la caja que se abre después (antes caían en la de después).
  it('r5 #3: $500 → $580 con la caja abierta en $500; el envío se corta, el GERENTE cierra con $580 y el reintento llega después → los $80 no entran al corte firmado: quedan debajo de él («llegó después»), nunca en la caja que se abre después', async () => {
    const s = await seed(580)
    await prisma.cashDrawerSession.update({ where: { id: s.drawer.id }, data: { startingAmount: 500 } })
    const input = s.input(body(s, 580))
    // La CAJERA recibe los $80 y el envío se corta antes de llegar. El GERENTE cuenta $580 (fondo + los $80) y firma: sobran $80.
    await firmar(s, 580, 80)

    // «Confirmar estado» vuelve a mandar la solicitud guardada, y es la primera que llega.
    const { exchange: e } = await enElPos(s, () => createExchange(input))
    const pago = e.paymentIds.at(-1)!
    expect(await corte(s.drawer.id)).toEqual({ contado: 580, diferencia: 80, esperado: 500, movimientos: [] })
    expect((await prisma.exchange.findUniqueOrThrow({ where: { id: e.id } })).cashDrawerSessionId).toBe(s.drawer.id)
    const movimiento = await prisma.cashDrawerEvent.findFirstOrThrow({ where: { venueId: s.venueId, localId: `srv-cash-sale:${pago}` } })
    expect(movimiento).toMatchObject({ sessionId: s.drawer.id, posteriorAlCierre: true })

    // Ese mismo día, la CAJERA abre otra vez la caja con $500: los $80 del Cambio NO caen ahí.
    const { cashDrawerSessionId: s2 } = await abrir(s, 500)
    expect(await corte(s2)).toMatchObject({ contado: null, esperado: 500, movimientos: [] })

    // El conciliador no lo repite ni lo mueve al corte firmado.
    const job = reconciler(new Date(Date.now() + 10 * 60000))
    await job.runNow()
    await job.runNow()
    expect(await prisma.cashDrawerEvent.count({ where: { venueId: s.venueId, localId: `srv-cash-sale:${pago}` } })).toBe(1)
    expect(await corte(s.drawer.id)).toEqual({ contado: 580, diferencia: 80, esperado: 500, movimientos: [] })
  })

  it.each([
    ['al llegar la apertura, los $80 caen en ESA caja; nunca en la firmada de antes', false],
    [
      'si esa caja ya se firmó cuando pasa el conciliador, los $80 quedan debajo de ESE corte («llegó después»): nunca entran a un corte firmado',
      true,
    ],
  ])(
    'apertura en camino: la CAJERA abre con $500 y la apertura todavía no llega cuando llega el Cambio de $80 → %s',
    async (_caso, firmadaAntes) => {
      const s = await seed(580)
      // La caja de antes: abrió hace 30 min con $100 y la firmaron hace 10 (la venta original es de antes de abrirla).
      await prisma.cashDrawerSession.update({ where: { id: s.drawer.id }, data: { openedAt: new Date(Date.now() - 30 * 60000) } })
      await prisma.payment.updateMany({ where: { venueId: s.venueId }, data: { createdAt: new Date(Date.now() - 40 * 60000) } })
      await firmar(s, 100, 0, new Date(Date.now() - 10 * 60000))
      const abrioEnElAparato = new Date(Date.now() - 60000)
      // El aparato manda la caja que acaba de abrir; el SERVIDOR todavía no la conoce.
      const enCamino = `c${randomUUID().replace(/-/g, '').slice(0, 24)}`
      const { exchange: e } = await enElPos(s, () => createExchange(s.input(unaCaja(body(s, 580), enCamino))))
      const pago = e.paymentIds.at(-1)!
      expect(await prisma.cashDrawerEvent.count({ where: { venueId: s.venueId, localId: `srv-cash-sale:${pago}` } })).toBe(0)

      // Llega la apertura, con la hora del aparato (antes del Cambio), y el conciliador la encuentra.
      const { cashDrawerSessionId: s2 } = await abrir(s, 500, abrioEnElAparato)
      if (firmadaAntes)
        await prisma.cashDrawerSession.update({
          where: { id: s2 },
          data: { status: 'CLOSED', closedAt: new Date(), actualAmount: 580, overShort: 80, closedByStaffId: s.staffId },
        })
      const job = reconciler(new Date(Date.now() + 10 * 60000))
      await job.runNow()
      await job.runNow()
      // v12 §3: la caja que mandó el aparato ya estaba firmada ⇒ los $80 van a ESA caja como «llegó después», nunca a su corte.
      if (firmadaAntes)
        expect(
          await prisma.cashDrawerEvent.count({ where: { sessionId: s2, localId: `srv-cash-sale:${pago}`, posteriorAlCierre: true } }),
        ).toBe(1)
      expect(await corte(s2)).toMatchObject(
        firmadaAntes
          ? { contado: 580, diferencia: 80, esperado: 500, movimientos: [] }
          : { contado: null, esperado: 580, movimientos: [['CASH_SALE', 80]] },
      )
      expect(await corte(s.drawer.id)).toEqual({ contado: 100, diferencia: 0, esperado: 100, movimientos: [] })
    },
  )

  it('PAYOUT $500 → $400: la caja que mandó el aparato ya está firmada → sin otra abierta, «Revisa la caja» sin escribir nada; ya abierta otra hoy, los $100 salen de ESA', async () => {
    const s = await seed(400)
    await firmar(s, 0, -100)
    const input = s.input(body(s, 400))

    await expect(createExchange(input)).rejects.toMatchObject({ code: 'EXCHANGE_SETTLEMENT_UNAVAILABLE', statusCode: 422 })
    expect(await prisma.exchange.count({ where: { venueId: s.venueId } })).toBe(0)

    const { cashDrawerSessionId: s2 } = await abrir(s, 500)
    const { exchange: e } = await createExchange(input)
    expect((await prisma.exchange.findUniqueOrThrow({ where: { id: e.id } })).cashDrawerSessionId).toBe(s2)
    expect(await corte(s2)).toMatchObject({ esperado: 400, movimientos: [['PAY_OUT', 100]] })
    expect(await corte(s.drawer.id)).toEqual({ contado: 0, diferencia: -100, esperado: 100, movimientos: [] })
  })

  // Ronda 7 (Codex vc-codigo-r6 #2): la CAJERA cambia un artículo de $500 por uno de $400 y pierde la respuesta; «Confirmar estado» manda
  // la solicitud guardada (con la caja de antes, ya firmada) y el SERVIDOR elige la caja nueva, abierta con $500, mientras el GERENTE la
  // firma. La salida de $100 se decide bajo el candado de la gaveta: o entra antes de la firma (y el conteo la ve), o el Cambio recibe
  // 422 y no se escribe nada. El corte nuevo nunca queda en «sobrante $100».
  describe('ronda 7 · el retiro del Cambio se decide bajo el candado de la gaveta (Codex vc-codigo-r6 #2)', () => {
    const espera = (ms: number) => new Promise(r => setTimeout(r, ms))
    const cerrarComoGerente = (s: Seed, sessionId: string, contado: number) =>
      closeSession({
        venueId: s.venueId,
        staffId: s.staffId,
        staffName: 'Gerente',
        actualAmount: contado,
        sessionId,
        localId: randomUUID(),
      })
    /** La caja de antes ya firmada y la nueva abierta con $500 (sin movimientos). */
    async function cajaNueva(s: Seed) {
      await firmar(s, 100, 0)
      return (await abrir(s, 500)).cashDrawerSessionId
    }
    const salidas = async (id: string) => (await corte(id)).movimientos.filter(([tipo]) => tipo === 'PAY_OUT')

    it('la firma gana: el GERENTE ya apartó la caja nueva para firmarla con $500 cuando llega el Cambio → 422 sin escribir nada; el corte queda en $0 y la caja de antes intacta', async () => {
      const s = await seed(400)
      const s2 = await cajaNueva(s)
      const real = jest.requireActual('@/services/shared/cashDrawerPosting').adoptarAntesDeFirmar as typeof adoptarAntesDeFirmar
      let apartada!: () => void
      const yaApartada = new Promise<void>(r => (apartada = r))
      // Sólo el cierre del GERENTE pasa por aquí (el Cambio no firma cajas).
      jest.mocked(adoptarAntesDeFirmar).mockImplementationOnce(async (tx, venueId, sessionId) => {
        const n = await real(tx, venueId, sessionId)
        apartada()
        // El GERENTE sigue firmando mientras el Cambio se procesa.
        await espera(1500)
        return n
      })

      const firma = cerrarComoGerente(s, s2, 500)
      await yaApartada
      const cambio = await enElPos(s, () => createExchange(s.input(body(s, 400)))).catch(e => e)
      const cerrada = await firma

      expect(cambio).toMatchObject({ code: 'EXCHANGE_SETTLEMENT_UNAVAILABLE', statusCode: 422 })
      expect(await prisma.exchange.count({ where: { venueId: s.venueId } })).toBe(0)
      expect(cerrada).toMatchObject({ status: 'CLOSED', overShort: 0 })
      expect(await corte(s2)).toMatchObject({ contado: 500, diferencia: 0, esperado: 500 })
      expect(await salidas(s2)).toEqual([])
      expect(await corte(s.drawer.id)).toEqual({ contado: 100, diferencia: 0, esperado: 100, movimientos: [] })
    })

    it('el Cambio gana: ya apartó la caja nueva cuando el GERENTE empieza a firmar → la firma espera, ve la salida de $100 y su conteo de $400 queda en $0; nada se ajusta después de la firma', async () => {
      const s = await seed(400)
      const s2 = await cajaNueva(s)
      const real = jest.requireActual('@/services/shared/writeRefundInTx').writeRefundInTx
      let firma: ReturnType<typeof cerrarComoGerente> | undefined
      jest.mocked(writeRefundInTx).mockImplementationOnce(async (...args: Parameters<typeof writeRefundInTx>) => {
        // El Cambio ya eligió su caja. El GERENTE cuenta $400: los $500 menos los $100 que la CAJERA le entrega a la clienta.
        firma = cerrarComoGerente(s, s2, 400)
        await espera(500)
        return real(...args)
      })

      const { exchange: e } = await enElPos(s, () => createExchange(s.input(body(s, 400))))
      const cerrada = await firma!

      expect((await prisma.exchange.findUniqueOrThrow({ where: { id: e.id } })).cashDrawerSessionId).toBe(s2)
      expect(cerrada).toMatchObject({ status: 'CLOSED', overShort: 0 })
      expect(await corte(s2)).toMatchObject({ contado: 400, diferencia: 0, esperado: 400 })
      expect(await salidas(s2)).toEqual([['PAY_OUT', 100]])
      expect(await prisma.activityLog.count({ where: { venueId: s.venueId, action: 'CASH_DRAWER_ADJUSTED_AFTER_CLOSE' } })).toBe(0)
      expect(await corte(s.drawer.id)).toEqual({ contado: 100, diferencia: 0, esperado: 100, movimientos: [] })
    })
  })

  // Ronda 8 (Codex vc-codigo-r7 #1): el POS recién iniciado manda el Cambio SIN el id de la gaveta (sí con su caja, `cajaDelCobro`). Si el
  // Cambio entrega efectivo de la gaveta y la caja no es «Ninguna», sin una gaveta abierta de esa caja bajo el candado sale el mismo 422 y
  // no se escribe nada, mande o no el id: nunca «¡Cambio hecho!» con los $100 fuera del corte. Las apps que no mandan su caja, como develop.
  describe('ronda 8 · Cambio sin id de gaveta (Codex vc-codigo-r7 #1)', () => {
    /** Lo que hace el controlador real con el `cajaDelCobro` del cuerpo (`marcarCobroDeLaPeticion`). */
    const conSuCaja = <T>(s: Seed, caja: string, fn: () => Promise<T>) =>
      enElPos(s, () => {
        marcarCobroDeLaPeticion({ cajaDelCobro: caja, deLaCola: false, createdAtLocal: undefined })
        return fn()
      })
    const sinId = (b: CreateExchangeBody): CreateExchangeBody => ({ ...b, settlement: { ...b.settlement, cashDrawerSessionId: null } })
    /** La caja de la venta con $500 de fondo, firmada por el GERENTE con $500 ($0) antes de que llegue el Cambio. */
    async function firmadaCon500(s: Seed) {
      await prisma.cashDrawerSession.update({ where: { id: s.drawer.id }, data: { startingAmount: 500 } })
      await firmar(s, 500, 0)
    }

    it('$500 → $400 sin id y el GERENTE firmó antes → 422, 0 Cambios y el corte intacto; «Confirmar estado» (el cuerpo guardado) tampoco devuelve un Cambio sin retiro; con otra caja abierta, los $100 salen de ESA', async () => {
      const s = await seed(400)
      await firmadaCon500(s)
      const input = s.input(sinId(body(s, 400)))

      for (let envio = 0; envio < 2; envio++) {
        await expect(conSuCaja(s, 'PRINCIPAL', () => createExchange(input))).rejects.toMatchObject({
          code: 'EXCHANGE_SETTLEMENT_UNAVAILABLE',
          statusCode: 422,
        })
        expect(await prisma.exchange.count({ where: { venueId: s.venueId } })).toBe(0)
        expect(await prisma.payment.count({ where: { venueId: s.venueId, type: 'REFUND' } })).toBe(0)
        expect(await corte(s.drawer.id)).toEqual({ contado: 500, diferencia: 0, esperado: 500, movimientos: [] })
      }

      const { cashDrawerSessionId: s2 } = await abrir(s, 500)
      const { exchange: e } = await conSuCaja(s, 'PRINCIPAL', () => createExchange(input))
      expect((await prisma.exchange.findUniqueOrThrow({ where: { id: e.id } })).cashDrawerSessionId).toBe(s2)
      expect(await corte(s2)).toMatchObject({ esperado: 400, movimientos: [['PAY_OUT', 100]] })
      expect(await corte(s.drawer.id)).toEqual({ contado: 500, diferencia: 0, esperado: 500, movimientos: [] })
    })

    it('la caja del aparato es «Ninguna»: el Cambio pasa sin gaveta y sin retiro (no lleva caja), como siempre', async () => {
      const s = await seed(400)
      await firmadaCon500(s)
      const { exchange: e } = await conSuCaja(s, 'NINGUNA', () => createExchange(s.input(sinId(body(s, 400)))))
      expect((await prisma.exchange.findUniqueOrThrow({ where: { id: e.id } })).cashDrawerSessionId).toBeNull()
      expect(await prisma.cashDrawerEvent.count({ where: { venueId: s.venueId, type: 'PAY_OUT' } })).toBe(0)
    })

    it('app vieja (no manda su caja) sin id y la caja firmada: como develop, el Cambio se guarda sin gaveta y sin retiro', async () => {
      const s = await seed(400)
      await firmadaCon500(s)
      const { exchange: e } = await enElPos(s, () => createExchange(s.input(sinId(body(s, 400)))))
      expect((await prisma.exchange.findUniqueOrThrow({ where: { id: e.id } })).cashDrawerSessionId).toBeNull()
      expect(await corte(s.drawer.id)).toEqual({ contado: 500, diferencia: 0, esperado: 500, movimientos: [] })
    })
  })
})
