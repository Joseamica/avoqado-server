// tests/integration/payments/devolverEnVariosCobros.destinos.integration.test.ts
/**
 * 🔴 DINERO, contra Postgres REAL · hz:801a9cf9:D2: a dónde va cada parte de una devolución repartida: saldo a favor, la tarjeta de regalo
 * con que se pagó, la gaveta de la máquina de efectivo y el inventario (una sola vez).
 *
 * Correr (en la nube, con su propia base): npx jest --selectProjects integration \
 *   --testPathPattern tests/integration/payments/devolverEnVariosCobros.destinos.integration.test.ts --ci
 */
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import type { TxConReintento } from '@/utils/serializableRetry'
import { abonarSaldoAFavorEnTx, prepararSobreDeSaldoAFavorEnTx } from '@/services/giftCards/giftCardLedger'
import { previewRefund, type VistaPreviaDelReembolso } from '@/services/dashboard/reembolsoEnVariosCobros.service'
import { issuePosRefund, type PosRefundInput } from '@/services/storeCredit/storeCreditRefund.service'
import { recordRefund } from '@/services/tpv/refund.tpv.service'
import { marcarDevolucionEnTerminal, olvidarDevolucionEnTerminal } from '@/services/storeCredit/terminalRefundMarker'
import { snapshotDeLaMaquina } from '@/services/mobile/order.mobile.service'
import { getTransactionDetail } from '@/services/mobile/transaction.mobile.service'
import { seedClothingSale } from '../exchanges/seedExchange'
import { crearNegocioDePrueba, limpiarNegocioDePrueba, sembrarCanje, sembrarVentaDeTarjetas } from '../giftCards/sembrarTarjetasDeRegalo'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { broadcastToUser: jest.fn(), getBroadcastingService: jest.fn(() => null) },
}))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn(async () => undefined) }))
jest.setTimeout(120_000)

type Seed = Awaited<ReturnType<typeof seedClothingSale>>
const limpiezas: Array<() => Promise<unknown>> = []
let n = 0
async function venta(opts: Parameters<typeof seedClothingSale>[0] = {}) {
  const s = await seedClothingSale({ list: 800, payments: [300, 500], ...opts })
  limpiezas.push(() => s.cleanup())
  await prisma.customer.update({
    where: { id: s.customer.id },
    data: { phone: `55${String(10_000_000 + ((process.pid * 97 + ++n * 7919 + Date.now()) % 89_999_999)).padStart(8, '0')}` },
  })
  return s
}
afterAll(async () => {
  for (const limpiar of limpiezas) await limpiar().catch(() => undefined)
})

const partes = (v: VistaPreviaDelReembolso) => v.parts!.map(({ paymentId, saleCents, tipCents }) => ({ paymentId, saleCents, tipCents }))
const devolver = (s: Seed, v: VistaPreviaDelReembolso, over: Partial<PosRefundInput> = {}) =>
  issuePosRefund({
    venueId: s.venueId,
    paymentId: s.payments[0].id,
    items: [{ orderItemId: s.order.items[0].id, quantity: 1 }],
    parts: partes(v),
    idempotencyKey: `grupo-${s.venueId}`,
    reason: 'RETURNED_GOODS',
    staffId: s.staffId,
    ...over,
  })
const ver = (s: Seed, toStoreCredit = false) =>
  previewRefund({
    venueId: s.venueId,
    paymentId: s.payments[0].id,
    items: [{ orderItemId: s.order.items[0].id, quantity: 1 }],
    toStoreCredit,
  })
const filas = (orderId: string) => prisma.payment.findMany({ where: { orderId, type: 'REFUND' }, orderBy: { amount: 'desc' }, take: 10 })
const aSaldo = (s: Seed) => ({ refundMethod: 'STORE_CREDIT' as const, customerId: s.customer.id })

it('🔴 la prenda regresa UNA vez al inventario aunque el dinero salga de dos cobros, y el detalle dice que la cuenta tiene otro', async () => {
  const s = await venta()
  const antes = await prisma.inventory.findFirstOrThrow({ where: { productId: s.products[0].id } })
  const r = await devolver(s, await ver(s), { restockItemIds: [s.order.items[0].id] })
  expect(r).toMatchObject({ amount: 800 })
  expect(r.refunds).toHaveLength(2)
  const despues = await prisma.inventory.findFirstOrThrow({ where: { productId: s.products[0].id } })
  expect(Number(despues.currentStock) - Number(antes.currentStock)).toBe(1)
  expect(await getTransactionDetail(s.venueId, s.payments[1].id)).toMatchObject({
    orderId: s.order.id,
    hasOtherPayments: true,
    remainingRefundable: 0,
  })
})

it('🔴 con la tarjeta ya devuelta en la terminal: la prenda regresa UNA vez y el efectivo sólo saca lo que falta', async () => {
  const s = await venta()
  await prisma.payment.update({ where: { id: s.payments[1].id }, data: { method: 'CREDIT_CARD', source: 'TPV' } })
  const antes = await prisma.inventory.findFirstOrThrow({ where: { productId: s.products[0].id } })
  const { id } = await recordRefund(
    s.venueId,
    {
      venueId: s.venueId,
      originalPaymentId: s.payments[1].id,
      amount: 50000,
      reason: 'CUSTOMER_REQUEST',
      isPartialRefund: false,
      currency: 'MXN',
    } as never,
    s.staffId,
  )
  const pedido = { venueId: s.venueId, paymentId: s.payments[0].id, items: [{ orderItemId: s.order.items[0].id, quantity: 1 }] }
  const v = await previewRefund({ ...pedido, covers: [id] })
  expect(await devolver(s, v, { covers: [id], restockItemIds: [s.order.items[0].id] })).toMatchObject({ amount: 300 })
  const despues = await prisma.inventory.findFirstOrThrow({ where: { productId: s.products[0].id } })
  expect(Number(despues.currentStock) - Number(antes.currentStock)).toBe(1)
})

it('🔴 a saldo a favor entra también lo cobrado con tarjeta en la terminal: un solo saldo por el total, y el reenvío contesta lo mismo', async () => {
  const s = await venta()
  await prisma.payment.update({ where: { id: s.payments[1].id }, data: { method: 'CREDIT_CARD', source: 'TPV' } })
  expect(await ver(s)).toMatchObject({ parts: null, reason: 'NEEDS_TERMINAL' })
  const v = await ver(s, true)
  expect(v.parts!.map(p => p.saleCents)).toEqual([30000, 50000])

  const r = await devolver(s, v, aSaldo(s))
  expect(r.storeCredit).toMatchObject({ customerId: s.customer.id, amountCents: 80000, newBalanceCents: 80000 })
  // La respuesta se perdió y la reenvía OTRA cajera con la misma llave.
  expect(await devolver(s, v, { ...aSaldo(s), staffId: s.seller.id })).toEqual(r)
  expect(await filas(s.order.id)).toHaveLength(2)
})

it('🔴 con la terminal devolviendo OTRO cobro de la cuenta, a saldo a favor no se da nada hasta que lo registre', async () => {
  const s = await venta()
  await prisma.payment.update({ where: { id: s.payments[1].id }, data: { method: 'CREDIT_CARD', source: 'TPV' } })
  const v = await ver(s, true)
  marcarDevolucionEnTerminal(s.payments[1].id)
  await expect(devolver(s, v, aSaldo(s))).rejects.toMatchObject({ code: 'STORE_CREDIT_TERMINAL_REFUND_IN_PROGRESS' })
  expect(await filas(s.order.id)).toHaveLength(0)
  olvidarDevolucionEnTerminal(s.payments[1].id)
  // Ya registrada: pasa quien dijo qué devoluciones vio.
  await expect(devolver(s, v, aSaldo(s))).rejects.toMatchObject({ code: 'STORE_CREDIT_TERMINAL_REFUND_IN_PROGRESS' })
  expect(await devolver(s, v, { ...aSaldo(s), vioLasDevoluciones: true })).toMatchObject({ amount: 800 })
})

it('si el reparto cambió, a saldo a favor lo dice con el prefijo que las apps reconocen y su código original', async () => {
  const s = await venta()
  const v = await ver(s, true)
  v.parts![0].saleCents -= 100
  v.parts![1].saleCents += 100
  await expect(devolver(s, v, aSaldo(s))).rejects.toMatchObject({
    code: 'STORE_CREDIT_REJECTED',
    details: expect.objectContaining({ originalCode: 'REFUND_SPLIT_CHANGED' }),
  })
})

it('🔴 la parte de la máquina de efectivo sale de la caja en la misma transacción; sin caja abierta no se devuelve nada', async () => {
  const s = await venta()
  await prisma.payment.update({ where: { id: s.payments[0].id }, data: snapshotDeLaMaquina(`QP-${s.venueId}`) })
  const v = await ver(s)
  // Codex r9 #3: el dinero entró a la máquina, pero sale de la gaveta; la vista previa dice de dónde sale.
  expect(v.parts).toMatchObject([
    { paymentId: s.payments[0].id, label: 'Efectivo · máquina', fromDrawer: true },
    { paymentId: s.payments[1].id, fromDrawer: true },
  ])
  // Codex r10 #5: a saldo a favor no sale nada de la gaveta.
  expect((await ver(s, true)).parts!.map(p => p.fromDrawer)).toEqual([false, false])
  // El permiso que concedió la ruta no alcanza para sacar billetes de la caja: no se escribe nada.
  await expect(devolver(s, v, { permisoConcedido: 'payments:refund' })).rejects.toMatchObject({ code: 'REFUND_NEEDS_REFUND_TO_CASH' })
  await prisma.cashDrawerSession.update({ where: { id: s.drawer.id }, data: { status: 'CLOSED' } })
  await expect(devolver(s, v, { permisoConcedido: 'payments:refund-to-cash' })).rejects.toMatchObject({ code: 'CASH_DRAWER_NOT_OPEN' })
  expect(await filas(s.order.id)).toHaveLength(0)

  await prisma.cashDrawerSession.update({ where: { id: s.drawer.id }, data: { status: 'OPEN' } })
  await devolver(s, v, { permisoConcedido: 'payments:refund-to-cash' })
  const salidas = await prisma.cashDrawerEvent.findMany({ where: { sessionId: s.drawer.id, type: 'PAY_OUT' }, take: 10 })
  expect(salidas.map(e => Number(e.amount)).sort()).toEqual([300, 500])
})

// Codex r8 #7: un vale que el negocio cuenta como efectivo está en la gaveta y el corte lo descuenta; `method` (OTHER) no lo dice.
it('cada parte dice si sale de la gaveta, también un vale que cuenta como efectivo', async () => {
  const s = await venta()
  await prisma.payment.update({ where: { id: s.payments[0].id }, data: { method: 'OTHER', fundsFlow: 'CASH_DRAWER', tenderLabel: 'Vale' } })
  await prisma.payment.update({ where: { id: s.payments[1].id }, data: { method: 'BANK_TRANSFER', fundsFlow: 'EXTERNAL_RECORDED' } })
  expect((await ver(s)).parts).toMatchObject([
    { paymentId: s.payments[0].id, method: 'OTHER', label: 'Vale', fromDrawer: true },
    { paymentId: s.payments[1].id, method: 'BANK_TRANSFER', fromDrawer: false },
  ])
})

describe('pagada con tarjeta de regalo y efectivo', () => {
  /** Con `suSaldo`, el sobre con que pagó es el saldo a favor de la clienta (nació de una devolución). */
  async function cuenta(suSaldo = false) {
    const { organizationId, venueId, staffId } = await crearNegocioDePrueba('grupo-regalo')
    limpiezas.push(() => limpiarNegocioDePrueba(venueId))
    const vendida = await sembrarVentaDeTarjetas({ venueId, organizationId, staffId, montos: [500], metodo: 'CASH' })
    const clienta = await prisma.customer.create({
      data: { venueId, firstName: 'Clienta', phone: `5588${process.pid}${n++}`.slice(0, 10).padEnd(10, '1') },
    })
    const giftCardIds = suSaldo
      ? [
          await prisma.$transaction(async tx => {
            const conReintento = tx as unknown as TxConReintento
            const abono = await abonarSaldoAFavorEnTx(conReintento, {
              preparado: await prepararSobreDeSaldoAFavorEnTx(conReintento, { venueId, customerId: clienta.id }),
              monto: new Prisma.Decimal(500),
              staffId,
              origen: { orderId: vendida.orderId, refundPaymentId: `previo-${venueId}` },
              folio: 'PREVIO',
              tipo: 'REEMBOLSO',
            })
            return abono.giftCardId
          }),
        ]
      : vendida.giftCardIds
    const canje = await sembrarCanje({ venueId, staffId, giftCardIds, total: 800, conSaldo: 500, restoEnEfectivo: 300 })
    const item = await prisma.orderItem.findFirstOrThrow({ where: { orderId: canje.orderId }, select: { id: true } })
    const paymentId = canje.pagoEnEfectivo!.id
    const items = [{ orderItemId: item.id, quantity: 1 }]
    const base = { venueId, paymentId, items, idempotencyKey: `regalo-${venueId}`, reason: 'RETURNED_GOODS' as const, staffId }
    const saldo = async () => Number((await prisma.giftCard.findUniqueOrThrow({ where: { id: giftCardIds[0] } })).balance)
    return { ...canje, clienta, venueId, paymentId, items, base, saldo }
  }

  it('🔴 lo de la tarjeta regresa a SU tarjeta y lo de efectivo, en efectivo', async () => {
    const c = await cuenta()
    const v = await previewRefund({ venueId: c.venueId, paymentId: c.paymentId, items: c.items })
    expect(v.parts).toMatchObject([
      { paymentId: c.paymentId, saleCents: 30000, refundToGiftCardBalance: false },
      { paymentId: c.pagoConSaldo.id, saleCents: 50000, refundToGiftCardBalance: true },
    ])
    const antes = await c.saldo()
    await issuePosRefund({ ...c.base, parts: partes(v) })
    expect((await c.saldo()) - antes).toBe(500)
  })

  it('🔴 a saldo a favor: sólo lo de efectivo va al saldo de la clienta; lo de la tarjeta, a su tarjeta', async () => {
    const { clienta, ...c } = await cuenta()
    const v = await previewRefund({ venueId: c.venueId, paymentId: c.paymentId, items: c.items, toStoreCredit: true })
    const antes = await c.saldo()
    const r = await issuePosRefund({ ...c.base, parts: partes(v), refundMethod: 'STORE_CREDIT', customerId: clienta.id })
    expect((await c.saldo()) - antes).toBe(500)
    expect(r).toMatchObject({ amount: 800, storeCredit: { customerId: clienta.id, amountCents: 30000 } })
  })

  it.each(['efectivo', 'saldo'] as const)(
    '🔴 pagó con SU propio saldo a favor y se le devuelve a ese mismo saldo (abierta desde el %s): «saldo nuevo» es lo que de verdad quedó',
    async desde => {
      const { clienta, ...c } = await cuenta(true)
      const paymentId = desde === 'efectivo' ? c.paymentId : c.pagoConSaldo.id
      const v = await previewRefund({ venueId: c.venueId, paymentId, items: c.items, toStoreCredit: true })
      const pedir = () => issuePosRefund({ ...c.base, paymentId, parts: partes(v), refundMethod: 'STORE_CREDIT', customerId: clienta.id })
      const antes = await c.saldo()
      const r = await pedir()
      expect((await c.saldo()) - antes).toBe(800)
      expect(r.storeCredit).toMatchObject({
        customerId: clienta.id,
        amountCents: 30000,
        newBalanceCents: Math.round((await c.saldo()) * 100),
      })
      // La respuesta se perdió: el reenvío contesta lo mismo.
      expect(await pedir()).toEqual(r)
    },
  )
})
