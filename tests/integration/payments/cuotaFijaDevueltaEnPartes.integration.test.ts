/**
 * hz:52f90cc6:D4 · Un cobro con tarjeta devuelto en varias partes regresa también la cuota fija de su comisión, UNA vez, en la parte que
 * completa el total, contra Postgres REAL. Antes cada parte se comparaba sola con el cobro: las dos eran «parciales» y los $2 fijos no
 * volvían nunca, aunque ya no quedara nada cobrado.
 *
 * Correr (en la nube, con su propia base; el veredicto está en el CUERPO, no en el exit):
 *   AVQ_TREE=<worktree> ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects integration --testPathPattern "cuotaFijaDevueltaEnPartes" --ci
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { recordRefund } from '@/services/tpv/refund.tpv.service'
import { createRefundTransactionCost } from '@/services/payments/transactionCost.service'
import { devolucionesQueCompletan } from '@/services/payments/devolucionesQueCompletan'
import { ensureStoreCreditTender } from '@/services/storeCredit/storeCreditTender'
import { ensureExchangeCreditTender } from '@/services/exchanges/exchangeCreditTender'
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

/** Una venta de $500 con tarjeta al 3.5 % + $2 (comisión $19.50); al proveedor, 2 % + $1. */
async function seed() {
  const s = await seedClothingSale({ card: true })
  fixtures.push(s)
  await prisma.transactionCost.create({
    data: {
      paymentId: s.payments[0].id,
      merchantAccountId: s.payments[0].merchantAccountId!,
      transactionType: 'CREDIT',
      amount: 500,
      providerRate: 0.02,
      providerCostAmount: 10,
      providerFixedFee: 1,
      venueRate: 0.035,
      venueChargeAmount: 17.5,
      venueFixedFee: 2,
      grossProfit: 8.5,
      profitMargin: 0.4359,
    },
  })
  return s
}

let ref = 0
const terminal = async (s: Seed, cents: number) =>
  (
    await recordRefund(
      s.venueId,
      {
        venueId: s.venueId,
        originalPaymentId: s.payments[0].id,
        originalOrderId: s.order.id,
        amount: cents,
        reason: 'CUSTOMER_REQUEST',
        merchantAccountId: s.payments[0].merchantAccountId,
        authorizationNumber: 'ANGELPAY_SDK',
        referenceNumber: `REF-${++ref}-${s.venueId.slice(-8)}`,
        isPartialRefund: cents < 50000,
        currency: 'MXN',
        processor: 'angelpay',
        idempotencyKey: randomUUID(),
      } as Parameters<typeof recordRefund>[1],
      s.staffId,
    )
  ).id as string
const panel = async (s: Seed, cents: number) =>
  (
    await issueRefund({
      venueId: s.venueId,
      paymentId: s.payments[0].id,
      amount: cents,
      reason: 'OTHER',
      staffId: s.staffId,
      idempotencyKey: `panel-${randomUUID().slice(0, 12)}`,
    })
  ).refundId

/** Lo regresado por una devolución: [porcentaje, cuota fija] del negocio y [porcentaje, cuota fija] del proveedor. El del panel llega solo. */
const regresado = async (refundId: string) => {
  for (let i = 0; i < 100; i++) {
    const c = await prisma.transactionCost.findUnique({ where: { paymentId: refundId } })
    if (c) return [c.venueChargeAmount, c.venueFixedFee, c.providerCostAmount, c.providerFixedFee].map(n => Number(n) + 0)
    await new Promise(r => setTimeout(r, 50))
  }
  throw new Error(`la devolución ${refundId} se quedó sin costo`)
}

afterAll(async () => {
  for (const s of fixtures) {
    await prisma.transactionCost.deleteMany({ where: { payment: { venueId: s.venueId } } })
    await s.cleanup().catch(error => console.warn('cuotaFijaDevueltaEnPartes: la limpieza no terminó', String(error)))
  }
  await prisma.$disconnect()
})

describe('hz:52f90cc6:D4 · la parte fija de la comisión, devuelta en partes · Postgres real', () => {
  it('🔴 $200 en la terminal y $300 en el panel: la primera sólo su porcentaje, la que completa también la cuota fija; todo queda en cero', async () => {
    const s = await seed()
    const primera = await terminal(s, 20000)
    const ultima = await panel(s, 30000)

    expect(await regresado(primera)).toEqual([-7, 0, -4, 0])
    expect(await regresado(ultima)).toEqual([-10.5, -2, -6, -1])
    const suma = await prisma.transactionCost.aggregate({
      where: { payment: { venueId: s.venueId } },
      _sum: {
        amount: true,
        venueChargeAmount: true,
        venueFixedFee: true,
        providerCostAmount: true,
        providerFixedFee: true,
        grossProfit: true,
      },
    })
    expect(Object.values(suma._sum).map(Number)).toEqual([0, 0, 0, 0, 0, 0])
  })

  it('en tres partes, sólo la tercera; y si falta un peso, ninguna', async () => {
    const s = await seed()
    const partes = [await terminal(s, 10000), await terminal(s, 15000), await terminal(s, 24900)]
    for (const p of partes) expect((await regresado(p))[1]).toBe(0)
    expect((await regresado(await terminal(s, 100)))[1]).toBe(-2)
  })

  it('🔴 dos devoluciones al mismo tiempo: la cuota fija regresa exactamente una vez', async () => {
    const s = await seed()
    const ids = await Promise.all([terminal(s, 20000), panel(s, 30000)])
    const fijas = await Promise.all(ids.map(async id => (await regresado(id))[1]))
    expect(fijas.sort()).toEqual([-2, 0])
  })

  it('da lo mismo si el costo se calcula después y al revés', async () => {
    const s = await seed()
    const primera = await terminal(s, 20000)
    const ultima = await terminal(s, 30000)
    await prisma.transactionCost.deleteMany({ where: { paymentId: { in: [primera, ultima] } } })
    for (const id of [ultima, primera]) await createRefundTransactionCost(id, s.payments[0].id)
    expect((await regresado(primera))[1]).toBe(0)
    expect((await regresado(ultima))[1]).toBe(-2)
  })

  // Lo que no regresó por la tarjeta no completa la devolución: el banco sólo devolvió $300 de $500.
  it.each([
    ['a saldo a favor', 'COMPLETED', ensureStoreCreditTender],
    ['como crédito de un cambio', 'COMPLETED', (venueId: string) => ensureExchangeCreditTender(prisma, venueId)],
    ['que no quedó hecha', 'FAILED', null],
  ] as const)('con $200 devueltos %s, los $300 de la tarjeta siguen siendo una parte', async (_caso, status, medio) => {
    const s = await seed()
    await prisma.payment.create({
      data: {
        venueId: s.venueId,
        orderId: s.order.id,
        amount: -200,
        netAmount: -200,
        feeAmount: 0,
        feePercentage: 0,
        method: 'OTHER',
        status,
        type: 'REFUND',
        tenderTypeId: medio ? (await medio(s.venueId)).id : null,
        processorData: { originalPaymentId: s.payments[0].id },
      },
    })
    expect((await regresado(await terminal(s, 30000)))[1]).toBe(0)
  })

  it('no mezcla cobros ni sucursales, y sin cobros no pregunta nada', async () => {
    const s = await seed()
    const otra = await seed()
    await terminal(s, 20000)
    const total = await terminal(otra, 50000)
    const cobrado = new Map([
      [s.payments[0].id, 500],
      [otra.payments[0].id, 500],
    ])
    expect(await devolucionesQueCompletan(prisma, s.venueId, cobrado)).toEqual(new Set())
    expect(await devolucionesQueCompletan(prisma, otra.venueId, cobrado)).toEqual(new Set([total]))
    expect(await devolucionesQueCompletan(prisma, s.venueId, new Map())).toEqual(new Set())
  })

  it('con propina que en flotante no suma exacto (56.90 + 5.69 = 62.59) también completa; de un cobro que no se conoce, nunca', async () => {
    const s = await seed()
    const devolver = async (originalPaymentId: string) =>
      (
        await prisma.payment.create({
          data: {
            venueId: s.venueId,
            orderId: s.order.id,
            amount: -56.9,
            tipAmount: -5.69,
            netAmount: -62.59,
            feeAmount: 0,
            feePercentage: 0,
            method: 'CREDIT_CARD',
            status: 'COMPLETED',
            type: 'REFUND',
            processorData: { originalPaymentId },
          },
        })
      ).id
    const id = await devolver(s.payments[0].id)
    await devolver('un-cobro-que-no-esta')
    expect(await devolucionesQueCompletan(prisma, s.venueId, new Map([[s.payments[0].id, 56.9 + 5.69]]))).toEqual(new Set([id]))
  })
})
