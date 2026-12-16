/**
 * Integración (base REAL desechable) — hz:433063d4:D18, Task 15: la devolución de la TERMINAL en un folio con paquete (diseño §3.3).
 *
 * `recordRefund` nunca rechaza por el paquete (el dinero ya salió): se anota como hoy y, en su misma transacción, recalcula el caso de
 * la cuenta (`CREDIT_PACK_UNBACKED`). Si la cuenta aparta algo, la devolución llevó venta y la regla sigue en orden, deja un aviso en el
 * folio (`FolioPackNotice`). El barrido nocturno y el vigilante recalculan los casos abiertos (cuenta → caso, nunca al revés) y la
 * bandeja de casos no los cierra: se resuelven en el folio.
 */
import '../../__helpers__/integration-setup'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { recordRefund } from '@/services/tpv/refund.tpv.service'
import { CREDIT_PACK_UNBACKED, llaveDelCasoDelPaquete } from '@/services/creditPacks/paqueteEnElFolio'
import { CREDIT_PACK_LINE_HELD } from '@/services/shared/creditPacksOnPaidOrder'
import { abrirCasosPorDetectores, escalarCasosVencidos, revisarCasosVencidosDelPaquete } from '@/services/moneyCases/casosDelVigilante'
import { closeMoneyCase } from '@/services/superadmin/moneyCases.service'
import { GiftCardReconciliationJob } from '@/jobs/giftCardReconciliation.job'
import { seedClothingSale } from '../exchanges/seedExchange'
import { limpiarNegocioDePrueba } from '../giftCards/sembrarTarjetasDeRegalo'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { broadcastToUser: jest.fn(), getBroadcastingService: jest.fn(() => null) },
}))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn(async () => undefined) }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn(async () => undefined) }))
jest.setTimeout(120_000)

const D = (n: number | string) => new Prisma.Decimal(n)
const DIA = 24 * 60 * 60 * 1000

type Seed = Awaited<ReturnType<typeof seedClothingSale>>
const fixtures: Seed[] = []

/**
 * Un folio del shake ($100, la falda del sembrado) y un paquete de $1,000 (renglón sin producto, como la tienda), cobrado con la
 * tarjeta de la TPV. `pagado` = lo que cobró la terminal (un abono si es menos que el folio); `propina` va en el mismo cobro.
 */
async function folio(o: { pagado?: number; propina?: number; entregado?: boolean; paquete?: boolean } = {}) {
  const paquete = o.paquete !== false
  const total = paquete ? 1100 : 100
  const pagado = o.pagado ?? total
  const s = await seedClothingSale({ card: true, list: 100, payments: [pagado] })
  fixtures.push(s)
  const categoria = await prisma.menuCategory.create({ data: { venueId: s.venueId, name: 'Clases', slug: 'clases' } })
  const yoga = await prisma.product.create({
    data: { venueId: s.venueId, sku: `${s.venueId}-yoga`, name: 'Yoga', type: 'CLASS', categoryId: categoria.id, price: D(200) },
  })
  let linea: string | null = null
  if (paquete) {
    const pack = await prisma.creditPack.create({
      data: {
        venueId: s.venueId,
        name: '10 clases',
        price: D(1000),
        validityDays: 30,
        items: { create: [{ productId: yoga.id, quantity: 10 }] },
      },
    })
    linea = (
      await prisma.orderItem.create({
        data: {
          orderId: s.order.id,
          productId: null,
          productName: '10 clases',
          quantity: 1,
          unitPrice: D(1000),
          taxAmount: D(0),
          total: D(1000),
          sequence: 1,
          creditPackId: pack.id,
        },
      })
    ).id
    if (o.entregado !== false && pagado >= total) {
      await prisma.creditPackPurchase.create({
        data: {
          venueId: s.venueId,
          customerId: s.customer.id,
          creditPackId: pack.id,
          amountPaid: D(1000),
          orderItemId: linea,
          status: 'ACTIVE',
        },
      })
    }
  }
  const pagada = pagado >= total
  await prisma.order.update({
    where: { id: s.order.id },
    data: {
      subtotal: D(total),
      total: D(total),
      paidAmount: D(pagado),
      tipAmount: D(o.propina ?? 0),
      remainingBalance: D(total - pagado),
      status: pagada ? 'COMPLETED' : 'PENDING',
      paymentStatus: pagada ? 'PAID' : 'PARTIAL',
    },
  })
  if (o.propina) await prisma.payment.update({ where: { id: s.payments[0].id }, data: { tipAmount: D(o.propina) } })
  return { s, linea, orderId: s.order.id, venueId: s.venueId }
}
type Folio = Awaited<ReturnType<typeof folio>>

let ref = 0
/** La terminal ya devolvió a la tarjeta y AVISA (`recordRefund`). La llave se repite para un reintento de la cola. */
const terminal = (f: Folio, cents: number, extra: { llave?: string; tipRefundCents?: number } = {}) => {
  const llave = extra.llave ?? `${f.venueId.slice(-10)}-terminal-${++ref}`
  return recordRefund(
    f.venueId,
    {
      venueId: f.venueId,
      originalPaymentId: f.s.payments[0].id,
      originalOrderId: f.orderId,
      amount: cents,
      reason: 'CUSTOMER_REQUEST',
      merchantAccountId: f.s.payments[0].merchantAccountId,
      authorizationNumber: 'ANGELPAY_SDK',
      referenceNumber: `REF-${llave.slice(-16)}`,
      isPartialRefund: true,
      currency: 'MXN',
      processor: 'angelpay',
      idempotencyKey: llave,
      ...(extra.tipRefundCents !== undefined ? { tipRefundCents: extra.tipRefundCents } : {}),
    } as Parameters<typeof recordRefund>[1],
    f.s.staffId,
  )
}

const casoDe = (f: Folio) =>
  prisma.moneyAnomaly.findMany({ where: { stripeEventId: llaveDelCasoDelPaquete(f.orderId), category: CREDIT_PACK_UNBACKED }, take: 5 })
const avisosDe = (f: Folio) => prisma.folioPackNotice.findMany({ where: { orderId: f.orderId }, orderBy: { createdAt: 'asc' }, take: 10 })
const devolucionesDe = (f: Folio) =>
  prisma.payment.findMany({ where: { venueId: f.venueId, orderId: f.orderId, type: 'REFUND' }, orderBy: { createdAt: 'asc' }, take: 10 })
/** Un cobro tardío de la cuenta que NO pasa por el recálculo (lo que el barrido o el vigilante tienen que ver). */
const cobroTardio = (f: Folio, pesos: number) =>
  prisma.payment.create({
    data: {
      venueId: f.venueId,
      orderId: f.orderId,
      amount: D(pesos),
      tipAmount: D(0),
      netAmount: D(pesos),
      feeAmount: D(0),
      feePercentage: D(0),
      method: 'CASH',
      source: 'POS',
      status: 'COMPLETED',
      type: 'REGULAR',
    },
  })
/** Sólo la pasada de casos del paquete: las demás búsquedas de la revisión nocturna no encuentran nada. */
const revisionNocturna = () => {
  const nada = async () => []
  return new GiftCardReconciliationJob({
    cron: { start: () => undefined, stop: () => undefined },
    buscarCuentasPagadasConPendientes: nada,
    buscarFoliosConPaquetePorEntregar: nada,
    buscarSaldosDescuadrados: nada,
    buscarCobrosConSaldoSinCanje: nada,
    buscarReembolsosSinReverso: nada,
    buscarCancelacionesAtoradas: nada,
    buscarCandidatasSinRespaldo: nada,
    buscarCandidatasEnCero: nada,
  }).runNow()
}

afterAll(async () => {
  for (const f of fixtures) {
    const venueId = f.venueId
    const step = (fn: () => Promise<unknown>) => fn().catch(error => console.warn('paqueteEnElFolio.terminal: limpieza', String(error)))
    await step(() => prisma.moneyAnomaly.deleteMany({ where: { venueId } }))
    await step(() => prisma.folioPackNotice.deleteMany({ where: { venueId } }))
    await step(() => prisma.creditPackPurchase.deleteMany({ where: { venueId } }))
    await step(() => prisma.transactionCost.deleteMany({ where: { payment: { venueId } } }))
    await step(() => limpiarNegocioDePrueba(venueId))
    await step(() => prisma.creditPack.deleteMany({ where: { venueId } }))
    await step(() => f.cleanup())
  }
  await prisma.$disconnect()
})

describe('hz:433063d4:D18 · la devolución de la terminal en un folio con paquete · Postgres real', () => {
  it('la TPV devuelve $1,000 de un folio shake+paquete con tarjeta: se anota (200) y abre CREDIT_PACK_UNBACKED con faltante $900', async () => {
    const f = await folio()
    const r = await terminal(f, 100000)

    expect(r).toMatchObject({ originalPaymentId: f.s.payments[0].id, amount: 1000 })
    expect((await devolucionesDe(f)).map(d => d.id)).toEqual([r.id])
    const casos = await casoDe(f)
    expect(casos).toHaveLength(1)
    expect(casos[0]).toMatchObject({ venueId: f.venueId, resolvedAt: null })
    expect(casos[0].amount!.toFixed(2)).toBe('900.00')
    expect(casos[0].expectedState).toMatchObject({ orderId: f.orderId, conservadoVentaCents: 10000, apartadoCents: 100000 })
    // Con la regla rota no hay aviso: el caso ya lleva al gerente al paquete.
    expect(await avisosDe(f)).toHaveLength(0)
  })

  it('la TPV devuelve $100: se anota, sin caso, con un aviso de $100', async () => {
    const f = await folio()
    const r = await terminal(f, 10000)

    expect(await casoDe(f)).toHaveLength(0)
    const avisos = await avisosDe(f)
    expect(avisos).toHaveLength(1)
    expect(avisos[0]).toMatchObject({
      venueId: f.venueId,
      orderId: f.orderId,
      refundPaymentId: r.id,
      amountCents: 10000,
      dismissedAt: null,
    })
  })

  it('pura propina: ni caso ni aviso', async () => {
    const f = await folio({ propina: 50 })
    const r = await terminal(f, 5000, { tipRefundCents: 5000 })

    const [devolucion] = await devolucionesDe(f)
    expect(devolucion.id).toBe(r.id)
    expect(devolucion.amount.toFixed(2)).toBe('0.00')
    expect(devolucion.tipAmount.toFixed(2)).toBe('-50.00')
    expect(await casoDe(f)).toHaveLength(0)
    expect(await avisosDe(f)).toHaveLength(0)
  })

  it('abono de un folio sin pagar devuelto en la TPV: como hoy, vuelve a deberse, sin caso', async () => {
    const f = await folio({ pagado: 500 })
    await terminal(f, 50000)

    const cuenta = await prisma.order.findUniqueOrThrow({
      where: { id: f.orderId },
      select: { remainingBalance: true, paymentStatus: true },
    })
    expect(cuenta.remainingBalance.toFixed(2)).toBe('1100.00')
    expect(cuenta.paymentStatus).toBe('PARTIAL')
    expect(await casoDe(f)).toHaveLength(0)
    expect(await avisosDe(f)).toHaveLength(0)
  })

  it('el reintento de la cola (misma llave) no duplica caso ni aviso', async () => {
    const f = await folio()
    const chica = `${f.venueId.slice(-10)}-chica`
    const grande = `${f.venueId.slice(-10)}-grande`

    const primera = await terminal(f, 10000, { llave: chica })
    expect((await terminal(f, 10000, { llave: chica })).id).toBe(primera.id)
    const segunda = await terminal(f, 100000, { llave: grande })
    expect((await terminal(f, 100000, { llave: grande })).id).toBe(segunda.id)

    expect(await devolucionesDe(f)).toHaveLength(2)
    expect((await avisosDe(f)).map(a => a.refundPaymentId)).toEqual([primera.id])
    const casos = await casoDe(f)
    expect(casos).toHaveLength(1)
    expect(casos[0].amount!.toFixed(2)).toBe('1000.00')
  })

  it('un cobro tardío devuelve el dinero: el barrido cierra el caso (aunque ya estuviera escalado)', async () => {
    const f = await folio()
    await terminal(f, 100000)
    const [abierto] = await casoDe(f)
    await prisma.moneyAnomaly.update({ where: { id: abierto.id }, data: { dueAt: new Date(Date.now() - DIA), escalatedAt: new Date() } })
    await cobroTardio(f, 900)

    const r = await revisionNocturna()

    expect(r.casosDelPaqueteRevisados).toBeGreaterThanOrEqual(1)
    expect(r.casosDelPaqueteCerrados).toBeGreaterThanOrEqual(1)
    const [cerrado] = await casoDe(f)
    expect(cerrado).toMatchObject({ id: abierto.id, resolvedBy: 'SYSTEM', resolutionKind: 'EXPLICADO' })
    expect(cerrado.resolvedAt).not.toBeNull()
  })

  it('el vigilante cierra en vez de escalar un caso que ya no corresponde, y escala el que sigue roto', async () => {
    const yaNo = await folio()
    const sigue = await folio()
    await terminal(yaNo, 100000)
    await terminal(sigue, 100000)
    const vencido = new Date('2000-01-01T00:00:00Z') // el más viejo de la base: el lote general lo tomaría primero
    await prisma.moneyAnomaly.updateMany({
      where: { stripeEventId: { in: [llaveDelCasoDelPaquete(yaNo.orderId), llaveDelCasoDelPaquete(sigue.orderId)] } },
      data: { dueAt: vencido },
    })
    await cobroTardio(yaNo, 900)

    // El lote general de vencidos (que toma las filas de casos sin la cuenta) ya no toca los del paquete.
    await escalarCasosVencidos()
    expect((await casoDe(yaNo))[0].escalatedAt).toBeNull()
    expect((await casoDe(sigue))[0].escalatedAt).toBeNull()

    await abrirCasosPorDetectores([])

    const [cerrado] = await casoDe(yaNo)
    expect(cerrado).toMatchObject({ resolvedBy: 'SYSTEM', resolutionKind: 'EXPLICADO', escalatedAt: null })
    expect(cerrado.resolvedAt).not.toBeNull()
    const [roto] = await casoDe(sigue)
    expect(roto.resolvedAt).toBeNull()
    expect(roto.escalatedAt).not.toBeNull()
  })

  it('el vigilante revisa un caso mientras la TPV registra otra devolución de esa cuenta (Promise.all) → las dos terminan', async () => {
    const f = await folio()
    await terminal(f, 100000)
    await prisma.moneyAnomaly.updateMany({
      where: { stripeEventId: llaveDelCasoDelPaquete(f.orderId) },
      data: { dueAt: new Date('2000-01-01T00:00:00Z') },
    })
    const warn = jest.spyOn(logger, 'warn')

    const [vigilante, otra] = await Promise.allSettled([revisarCasosVencidosDelPaquete(), terminal(f, 5000)])

    expect(vigilante.status).toBe('fulfilled')
    expect(otra.status).toBe('fulfilled')
    // Mismo orden de candados (cuenta → caso): nadie tuvo que reintentar por un interbloqueo.
    expect(warn.mock.calls.filter(([m]) => String(m).includes('interbloqueo'))).toHaveLength(0)
    warn.mockRestore()
    const casos = await casoDe(f)
    expect(casos).toHaveLength(1)
    expect(casos[0].resolvedAt).toBeNull()
    expect(casos[0].amount!.toFixed(2)).toBe('950.00')
    expect(casos[0].escalatedAt).not.toBeNull()
    expect(await devolucionesDe(f)).toHaveLength(2)
  })

  it('la bandeja no cierra un CREDIT_PACK_UNBACKED ni un CREDIT_PACK_LINE_HELD: 409 PACK_CASE_IN_FOLIO', async () => {
    const f = await folio()
    await terminal(f, 100000)
    const [sinRespaldo] = await casoDe(f)
    const retenido = await prisma.moneyAnomaly.create({
      data: {
        category: CREDIT_PACK_LINE_HELD,
        stripeEventId: `retenido-prueba:${f.linea}`,
        venueId: f.venueId,
        amount: D(1000),
        expectedState: { venueId: f.venueId, orderId: f.orderId },
        observedState: {},
      },
    })

    for (const [caso, monto] of [
      [sinRespaldo.id, '900.00'],
      [retenido.id, '1000.00'],
    ] as const) {
      for (const tipo of ['DEVUELTO', 'EXPLICADO'] as const) {
        await expect(closeMoneyCase({ id: caso, tipo, texto: 'ya quedó', montoVisto: monto, staffId: f.s.staffId })).rejects.toMatchObject({
          statusCode: 409,
          code: 'PACK_CASE_IN_FOLIO',
          message: 'Este caso se resuelve en el folio del negocio.',
        })
      }
      expect((await prisma.moneyAnomaly.findUniqueOrThrow({ where: { id: caso } })).resolvedAt).toBeNull()
    }
  })

  it('una venta sin paquete: recordRefund como hoy (sin caso ni aviso)', async () => {
    const f = await folio({ paquete: false })
    const r = await terminal(f, 5000)

    expect((await devolucionesDe(f)).map(d => d.id)).toEqual([r.id])
    const cobro = await prisma.payment.findUniqueOrThrow({ where: { id: f.s.payments[0].id }, select: { processorData: true } })
    expect(cobro.processorData).toMatchObject({ refundedAmountCents: 5000, isFullyRefunded: false })
    expect(await casoDe(f)).toHaveLength(0)
    expect(await avisosDe(f)).toHaveLength(0)
    expect(await prisma.moneyAnomaly.count({ where: { venueId: f.venueId } })).toBe(0)
  })
})
