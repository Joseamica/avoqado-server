/**
 * hz:8c55a053:D1 · La devolución que la TERMINAL ya hizo no se pierde aunque otra del mismo cobro, registrada a mano, haya entrado
 * antes, contra Postgres REAL. Caso: la terminal devuelve a la tarjeta sin conexión con Avoqado (queda en su cola); antes de que suba,
 * en el panel se registra otra devolución del mismo cobro. Al subir, ya «no cabía»: el SERVIDOR contestaba 400, la terminal la marcaba
 * FAILED permanente y el dinero que el banco devolvió quedaba sin registro.
 * Ahora se sigue rechazando —anotarla encima de la otra la contaría dos veces (Codex r1)—, pero ya no en silencio: abre UN caso en la
 * bandeja de casos de dinero con lo que devolvió la terminal y lo que ya estaba registrado, y el texto le dice a la cajera que Avoqado
 * ya lo está revisando. El reintento de la cola no abre otro. En efectivo (la terminal avisa antes de entregar) no hay caso.
 * Promesa: docs/audit/2026-12-13-devolucion-terminal-sin-saldo/promesa.md (workspace).
 *
 * Correr (en la nube, con su propia base; el veredicto está en el CUERPO, no en el exit):
 *   cd /Users/amieva/Documents/Programming/Avoqado && AVQ_TREE=$PWD/avoqado-server/.worktrees/d1-devolucion-terminal-sin-saldo \
 *     ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects integration --testPathPattern "devolucionDeTerminalSinSaldo" --ci
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { recordRefund } from '@/services/tpv/refund.tpv.service'
import { seedClothingSale } from '../exchanges/seedExchange'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { broadcastToUser: jest.fn(), getBroadcastingService: jest.fn(() => null) },
}))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn(async () => undefined) }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn(async () => undefined) }))
jest.setTimeout(120_000)

type Seed = Awaited<ReturnType<typeof seedClothingSale>>
const fixtures: Seed[] = []

/** Una venta de $500 con tarjeta de la TPV (procesada por Avoqado, AngelPay). */
async function seed() {
  const s = await seedClothingSale({ card: true })
  fixtures.push(s)
  return s
}

/** El GERENTE registra en el panel una devolución del mismo cobro (por el mismo medio, sin pasar por la terminal). */
const enElPanel = (s: Seed, cents: number) =>
  issueRefund({
    venueId: s.venueId,
    paymentId: s.payments[0].id,
    amount: cents,
    reason: 'OTHER',
    staffId: s.staffId,
    idempotencyKey: `panel-${randomUUID().slice(0, 12)}`,
  })

let ref = 0
/** La terminal ya devolvió a la tarjeta y AVISA (`recordRefund`). La llave se repite para un reintento de la cola. */
const terminal = (s: Seed, cents: number, llave = `${s.venueId.slice(-10)}-terminal-${++ref}`) =>
  recordRefund(
    s.venueId,
    {
      venueId: s.venueId,
      originalPaymentId: s.payments[0].id,
      originalOrderId: s.order.id,
      amount: cents,
      reason: 'CUSTOMER_REQUEST',
      merchantAccountId: s.payments[0].merchantAccountId,
      authorizationNumber: 'ANGELPAY_SDK',
      referenceNumber: `REF-${llave.slice(-16)}`,
      isPartialRefund: cents < 50000,
      currency: 'MXN',
      processor: 'angelpay',
      idempotencyKey: llave,
    } as Parameters<typeof recordRefund>[1],
    s.staffId,
  )

const casos = (s: Seed) =>
  prisma.moneyAnomaly.findMany({
    where: { venueId: s.venueId, category: 'TPV_REFUND_NOT_RECORDED' },
    orderBy: [{ detectedAt: 'asc' }, { id: 'asc' }],
    take: 10,
  })
const devolucionesDe = (s: Seed) =>
  prisma.payment.findMany({
    where: { venueId: s.venueId, type: 'REFUND', processorData: { path: ['originalPaymentId'], equals: s.payments[0].id } },
    orderBy: { createdAt: 'asc' },
    select: { id: true, amount: true, tipAmount: true },
    take: 10,
  })
const acumulado = async (s: Seed) => {
  const cobro = await prisma.payment.findUniqueOrThrow({ where: { id: s.payments[0].id }, select: { processorData: true } })
  return (cobro.processorData as { refundedAmountCents?: number; isFullyRefunded?: boolean }) ?? {}
}
const NO_CABE =
  /No se pudo anotar el reembolso de \$500\.00: de este cobro sólo quedan \$400\.00 por reembolsar, porque otro reembolso se registró antes\. Avoqado ya abrió un caso/

afterAll(async () => {
  for (const s of fixtures) {
    await prisma.moneyAnomaly.deleteMany({ where: { venueId: s.venueId } })
    await prisma.transactionCost.deleteMany({ where: { payment: { venueId: s.venueId } } })
    await s.cleanup().catch(error => console.warn('devolucionDeTerminalSinSaldo: la limpieza no terminó', String(error)))
  }
  await prisma.$disconnect()
})

describe('hz:8c55a053:D1 · la devolución de la terminal que ya no «cabe» · Postgres real', () => {
  it('🔴 panel primero ($100), terminal después ($500): no se anota (los números no cambian) pero abre UN caso con todo; el reintento no abre otro', async () => {
    const s = await seed()
    const panel = await enElPanel(s, 10000)
    const llave = `${s.venueId.slice(-10)}-terminal-tarde`

    await expect(terminal(s, 50000, llave)).rejects.toThrow(NO_CABE)

    expect((await devolucionesDe(s)).map(f => f.id)).toEqual([panel.refundId])
    expect(await acumulado(s)).toMatchObject({ refundedAmountCents: 10000 })
    let abiertos = await casos(s)
    expect(abiertos).toHaveLength(1)
    expect(abiertos[0]).toMatchObject({ resolvedAt: null, owner: 'Avoqado' })
    expect(abiertos[0].stripeEventId).toMatch(/^tpv-devolucion-sin-registrar:[0-9a-f]{40}$/)
    expect(abiertos[0].amount?.toFixed(2)).toBe('500.00')
    expect(abiertos[0].dueAt).not.toBeNull()
    expect(abiertos[0].expectedState).toMatchObject({ orderId: s.order.id, monto: '500.00', quedaban: '400.00' })
    expect(abiertos[0].observedState).toMatchObject({
      originalPaymentId: s.payments[0].id,
      terminalRefundCents: 50000,
      quedabanCents: 40000,
      totalDelCobroCents: 50000,
      devueltoAntesCents: 10000,
      devolucionesAntes: [{ refundPaymentId: panel.refundId, montoCents: 10000, origen: 'PANEL_O_POS', authorizationNumber: null }],
      devolucionesAntesTotal: 1,
      llaveDeLaTerminal: llave,
      authorizationNumber: 'ANGELPAY_SDK',
      processor: 'angelpay',
      staffId: s.staffId,
    })

    // La cola de la terminal reintenta el MISMO envío: mismo rechazo, el mismo caso.
    await expect(terminal(s, 50000, llave)).rejects.toThrow(NO_CABE)
    abiertos = await casos(s)
    expect(abiertos).toHaveLength(1)
  })

  it('dos devoluciones DISTINTAS de la terminal: la segunda no se anota y abre su caso con la primera como «TERMINAL»', async () => {
    const s = await seed()
    const primera = await terminal(s, 50000)

    await expect(terminal(s, 50000)).rejects.toThrow(/sólo quedan \$0\.00 por (devolver|reembolsar)/)

    expect(await devolucionesDe(s)).toHaveLength(1)
    const [caso] = await casos(s)
    expect(caso.observedState).toMatchObject({
      devolucionesAntes: [{ refundPaymentId: primera.id, origen: 'TERMINAL', authorizationNumber: 'ANGELPAY_SDK' }],
    })
  })

  it('más que el cobro entero (el banco no la pudo aprobar): el rechazo de siempre, sin caso', async () => {
    const s = await seed()
    await enElPanel(s, 10000)

    await expect(terminal(s, 50001)).rejects.toThrow(
      'No se puede devolver $500.01: de este cobro sólo quedan $400.00 por devolver. Puede que alguien ya haya hecho otro reembolso de este cobro; actualiza la pantalla.',
    )
    expect(await casos(s)).toHaveLength(0)
  })

  it('si cabe en lo que queda, se anota como siempre y no abre caso', async () => {
    const s = await seed()
    await enElPanel(s, 10000)

    await terminal(s, 40000)

    expect(await acumulado(s)).toMatchObject({ refundedAmountCents: 50000, isFullyRefunded: true })
    expect(await casos(s)).toHaveLength(0)
  })

  it('en efectivo la terminal avisa ANTES de entregar: el rechazo de siempre, sin caso', async () => {
    const s = await seedClothingSale()
    fixtures.push(s)

    await expect(terminal(s, 50001)).rejects.toThrow(
      'No se puede devolver $500.01: de este cobro sólo quedan $500.00 por devolver. Puede que alguien ya haya hecho otro reembolso de este cobro; actualiza la pantalla.',
    )
    expect(await casos(s)).toHaveLength(0)
  })
})
