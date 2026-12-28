/**
 * hz:dbbb9a75:D5 · La terminal registra un reembolso y esa compra ya tenía otro por otro medio, contra Postgres REAL. Caso: la CAJERA A
 * devuelve un producto de $200 en la terminal, que tarda en avisar; la CAJERA B devuelve la misma pieza en efectivo; al llegar el aviso los
 * dos caben en la venta y nadie se entera. Ahora el vigilante abre UN caso. Las devoluciones son las de verdad (`issueRefund`,
 * `recordRefund`); el orden entre ellas es el de su hora de registro.
 * Promesa: docs/audit/2026-12-28-apartar-devolucion-de-terminal/promesa.md (workspace).
 *
 * Correr (en la nube, con su propia base; el veredicto está en el CUERPO, no en el exit):
 *   AVQ_TREE=<worktree> ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects=integration --runInBand --testPathPattern "dobleDevolucion" --ci
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { recordRefund } from '@/services/tpv/refund.tpv.service'
import { abrirCasosPorDetectores } from '@/services/moneyCases/casosDelVigilante'
import { recordGiftCardAnomaly } from '@/services/giftCards/giftCardAnomaly'
import { seedClothingSale } from '../exchanges/seedExchange'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { broadcastToUser: jest.fn(), getBroadcastingService: jest.fn(() => null) },
}))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn(async () => undefined) }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn(async () => undefined) }))
jest.setTimeout(180_000)

type Seed = Awaited<ReturnType<typeof seedClothingSale>>
const fixtures: Seed[] = []
const CATEGORIA = 'TPV_REFUND_AFTER_OTHER_REFUND'
const DIA_MS = 86_400_000

/** Una venta de $500 pagada con tarjeta en la terminal; con `efectivo`, su primer cobro fue en efectivo y el segundo con tarjeta. */
async function venta(opts: { efectivo?: boolean } = {}) {
  const s = await seedClothingSale({ card: true, payments: opts.efectivo ? [300, 200] : [500] })
  fixtures.push(s)
  if (opts.efectivo) {
    s.payments[0] = await prisma.payment.update({
      where: { id: s.payments[0].id },
      data: { method: 'CASH', source: 'POS', fundsFlow: 'CASH_DRAWER', merchantAccountId: null },
    })
  }
  return s
}

/** La CAJERA B, en el POS o el panel. */
const enLaCaja = (s: Seed, cents: number, cobro = s.payments[0]) =>
  issueRefund({
    venueId: s.venueId,
    paymentId: cobro.id,
    amount: cents,
    reason: 'OTHER',
    staffId: s.staffId,
    idempotencyKey: `caja-${randomUUID().slice(0, 12)}`,
  })

/** La terminal ya devolvió a la tarjeta y AVISA. */
const enLaTerminal = (s: Seed, cents: number, cobro = s.payments[s.payments.length - 1], llave = randomUUID()) =>
  recordRefund(
    s.venueId,
    {
      venueId: s.venueId,
      originalPaymentId: cobro.id,
      originalOrderId: cobro.orderId,
      amount: cents,
      reason: 'CUSTOMER_REQUEST',
      merchantAccountId: cobro.merchantAccountId,
      authorizationNumber: 'ANGELPAY_SDK',
      referenceNumber: `REF-${llave.slice(0, 12)}`,
      isPartialRefund: cents < Number(cobro.amount) * 100,
      currency: 'MXN',
      processor: 'angelpay',
      idempotencyKey: llave,
    } as Parameters<typeof recordRefund>[1],
    s.staffId,
  )

/** Un cambio dejó otra cuenta en la misma compra: su cobro con crédito viene de la tarjeta original y, además, pagó $200 en efectivo. */
async function otraCuentaDeLaCompra(s: Seed) {
  const nueva = await prisma.order.create({
    data: { venueId: s.venueId, orderNumber: `NUEVA-${s.venueId}`, subtotal: 300, taxAmount: 0, total: 300 },
  })
  const cobro = (amount: number) =>
    prisma.payment.create({
      data: {
        venueId: s.venueId,
        orderId: nueva.id,
        amount,
        tipAmount: 0,
        netAmount: amount,
        feeAmount: 0,
        feePercentage: 0,
        method: 'CASH',
        source: 'POS',
        fundsFlow: 'CASH_DRAWER',
        status: 'COMPLETED',
        type: 'REGULAR',
        splitType: 'FULLPAYMENT',
      },
    })
  const conCredito = await cobro(100)
  const exchange = await prisma.exchange.create({
    data: {
      venueId: s.venueId,
      idempotencyKey: randomUUID(),
      requestHash: 'prueba',
      status: 'COMPLETED',
      originalOrderId: s.order.id,
      originalPaymentId: s.payments[0].id,
      newOrderId: nueva.id,
      returnedAmount: 100,
      takenAmount: 300,
      differenceAmount: 200,
      settlementKind: 'COLLECT',
      settlementMethod: 'CASH',
      lines: [],
      staffId: s.staffId,
    },
  })
  await prisma.exchangeCreditLink.create({
    data: {
      venueId: s.venueId,
      exchangeId: exchange.id,
      originPaymentId: s.payments[0].id,
      creditRefundPaymentId: randomUUID(),
      creditPaymentId: conCredito.id,
      amount: 100,
    },
  })
  return cobro(200)
}

/** Una vuelta en la que este detector SÍ corrió: el vigilante se traga el error de cada uno, y «sin caso» pasaría con él caído (Codex r1 #1). */
const correElVigilante = async () => {
  expect(await abrirCasosPorDetectores(undefined)).toHaveProperty('doblesDevoluciones')
}
const casos = (s: Seed) => prisma.moneyAnomaly.findMany({ where: { venueId: s.venueId, category: CATEGORIA }, take: 10 })
const moverAntes = (id: string, ms: number) => prisma.payment.update({ where: { id }, data: { createdAt: new Date(Date.now() - ms) } })
/** La hora de una fila queda `ms` después de la otra: así se ven dos transacciones que esperaron la misma cuenta. */
async function ponerDespues(id: string, de: string, ms: number) {
  const { createdAt } = await prisma.payment.findUniqueOrThrow({ where: { id: de }, select: { createdAt: true } })
  await prisma.payment.update({ where: { id }, data: { createdAt: new Date(createdAt.getTime() + ms) } })
}

afterAll(async () => {
  for (const s of fixtures) {
    await prisma.moneyAnomaly.deleteMany({ where: { venueId: s.venueId } })
    await prisma.transactionCost.deleteMany({ where: { payment: { venueId: s.venueId } } })
    await s.cleanup().catch(error => console.warn('dobleDevolucion: la limpieza no terminó', String(error)))
  }
  await prisma.$disconnect()
})

describe('hz:dbbb9a75:D5 · la terminal registra un reembolso y la compra ya tenía otro · Postgres real', () => {
  it('🔴 la caja devolvió $200 y luego llega la terminal con $200 del MISMO cobro: un caso con negocio, plazo y las dos', async () => {
    const s = await venta()
    const caja = await enLaCaja(s, 20000)
    const terminal = await enLaTerminal(s, 20000)

    await correElVigilante()

    const [caso, ...mas] = await casos(s)
    expect(mas).toHaveLength(0)
    expect(caso).toMatchObject({ stripeEventId: `doble-devolucion-terminal:${terminal.id}`, owner: 'Avoqado', resolvedAt: null })
    expect(caso.amount?.toFixed(2)).toBe('200.00')
    expect(Math.abs(caso.dueAt!.getTime() - caso.detectedAt.getTime() - 3 * DIA_MS)).toBeLessThan(60_000)
    expect(caso.expectedState).toMatchObject({ orderId: s.order.id, orderNumber: s.order.orderNumber })
    expect(caso.observedState).toMatchObject({
      terminalMonto: '200.00',
      refundPaymentId: terminal.id,
      otroMonto: '200.00',
      otrosReembolsos: caja.refundId,
    })
  })

  it('el vigilante corre otra vez, o la terminal reintenta el mismo envío: sigue siendo un solo caso', async () => {
    const s = await venta()
    await enLaCaja(s, 20000)
    const llave = randomUUID()
    await enLaTerminal(s, 20000, s.payments[0], llave)
    await correElVigilante()
    await enLaTerminal(s, 20000, s.payments[0], llave)
    await correElVigilante()

    expect(await casos(s)).toHaveLength(1)
  })

  it('🔴 en cobros DISTINTOS de la misma venta (efectivo $300, tarjeta $200): el monto es lo más que pudo salir dos veces', async () => {
    const s = await venta({ efectivo: true })
    await enLaCaja(s, 30000)
    await enLaTerminal(s, 20000)

    await correElVigilante()

    const [caso] = await casos(s)
    expect(caso.amount?.toFixed(2)).toBe('200.00')
    expect(caso.observedState).toMatchObject({ terminalMonto: '200.00', otroMonto: '300.00', otroMedio: 'Efectivo' })
  })

  it('antes salieron $100 y $50, y la terminal devolvió $200: los suma, nombra los dos y el monto son esos $150', async () => {
    const s = await venta()
    const uno = await enLaCaja(s, 10000)
    const dos = await enLaCaja(s, 5000)
    await enLaTerminal(s, 20000)

    await correElVigilante()

    const [caso] = await casos(s)
    expect(caso.amount?.toFixed(2)).toBe('150.00')
    expect(caso.observedState).toMatchObject({
      terminalMonto: '200.00',
      otroMonto: '150.00',
      otrosReembolsos: `${uno.refundId}, ${dos.refundId}`,
    })
  })

  it('la terminal registró PRIMERO y la caja devolvió después, viéndola: sin caso', async () => {
    const s = await venta({ efectivo: true })
    const terminal = await enLaTerminal(s, 20000)
    await moverAntes(terminal.id, 60_000)
    await enLaCaja(s, 30000)

    await correElVigilante()

    expect(await casos(s)).toHaveLength(0)
  })

  it('dos reembolsos hechos en la terminal, o uno solo: sin caso', async () => {
    const dos = await venta()
    await enLaTerminal(dos, 20000)
    await enLaTerminal(dos, 20000)
    const uno = await venta()
    await enLaTerminal(uno, 20000)

    await correElVigilante()

    expect(await casos(dos)).toHaveLength(0)
    expect(await casos(uno)).toHaveLength(0)
  })

  it('el otro reembolso es de hace más de 3 días: sin caso; de hace menos, con caso', async () => {
    const viejo = await venta()
    await moverAntes((await enLaCaja(viejo, 20000)).refundId, 3 * DIA_MS + 3_600_000)
    await enLaTerminal(viejo, 20000)
    const reciente = await venta()
    await moverAntes((await enLaCaja(reciente, 20000)).refundId, 3 * DIA_MS - 3_600_000)
    await enLaTerminal(reciente, 20000)

    await correElVigilante()

    expect(await casos(viejo)).toHaveLength(0)
    expect(await casos(reciente)).toHaveLength(1)
  })

  it('🔴 el otro reembolso está en la OTRA cuenta de la misma compra, unida por un cambio: con caso', async () => {
    const s = await venta()
    const cobroNuevo = await otraCuentaDeLaCompra(s)
    await enLaCaja(s, 20000, cobroNuevo)
    await enLaTerminal(s, 20000)

    await correElVigilante()

    expect(await casos(s)).toHaveLength(1)
  })

  it('🔴 a la de la caja le corrigieron la autorización a mano: sigue siendo de la caja, con caso (Codex plan r1 #2)', async () => {
    const s = await venta()
    const caja = await enLaCaja(s, 20000)
    await prisma.payment.update({ where: { id: caja.refundId }, data: { authorizationNumber: '123456' } })
    await enLaTerminal(s, 20000)

    await correElVigilante()

    expect(await casos(s)).toHaveLength(1)
  })

  it('🔴 la caja terminó antes pero su hora quedó unos segundos después (esperaban la misma cuenta): con caso (Codex plan r1 #3)', async () => {
    const s = await venta()
    const caja = await enLaCaja(s, 20000)
    const terminal = await enLaTerminal(s, 20000)
    await ponerDespues(caja.refundId, terminal.id, 5_000)

    await correElVigilante()

    expect(await casos(s)).toHaveLength(1)
  })

  it('el reembolso en varios cobros que ya dice que la terminal devolvió esa parte (`covers`): sin caso aunque sea segundos después', async () => {
    const s = await venta()
    const caja = await enLaCaja(s, 20000)
    const terminal = await enLaTerminal(s, 20000)
    await ponerDespues(caja.refundId, terminal.id, 5_000)
    const { processorData } = await prisma.payment.findUniqueOrThrow({ where: { id: caja.refundId }, select: { processorData: true } })
    await prisma.payment.update({
      where: { id: caja.refundId },
      data: { processorData: { ...(processorData as object), refundGroup: { covers: [terminal.id] } } },
    })

    await correElVigilante()

    expect(await casos(s)).toHaveLength(0)
  })

  it('si ese reembolso de la terminal ya tiene su caso de saldo a favor duplicado, no abre otro (Codex plan r1 #1)', async () => {
    const s = await venta()
    await enLaCaja(s, 20000)
    const terminal = await enLaTerminal(s, 20000)
    await recordGiftCardAnomaly(prisma, { check: 'STORE_CREDIT_DOUBLE_REFUND', id: terminal.id, venueId: s.venueId, detail: {} })

    await correElVigilante()

    expect(await casos(s)).toHaveLength(0)
  })

  it('el otro renglón es el reverso de «Pagado en línea» (deshacer la llegada de una cita): no salió dinero, sin caso', async () => {
    const s = await venta()
    const caja = await enLaCaja(s, 20000)
    const enLinea = await prisma.venueTenderType.create({
      data: {
        venueId: s.venueId,
        name: 'Pagado en línea',
        normalizedName: 'pagado en linea',
        baseMethod: 'OTHER',
        systemKind: 'RESERVATION_PREPAYMENT',
      },
    })
    await prisma.payment.update({ where: { id: caja.refundId }, data: { tenderTypeId: enLinea.id } })
    await enLaTerminal(s, 20000)

    await correElVigilante()

    expect(await casos(s)).toHaveLength(0)
  })
})
