/**
 * 🔴 DINERO — hz:1764cda1:D2: la comisión se redondea POR COBRO en todas las pantallas, contra Postgres REAL.
 *
 * Dos cobros de $25 al 3.5 % cobran $0.88 cada uno ($1.76). Formas de pago, los renglones por día y canal, y Saldo Disponible sumaban sin
 * redondear y decían $1.75; el estado de cuenta y la liquidación, $1.76. Y un periodo con sólo la devolución trae la comisión en negativo.
 *
 *   ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects=integration --runInBand --testPathPattern dashboard/comision-por-cobro --ci
 */
import prisma from '@/utils/prismaClient'
import { getAvailableBalance, getBalanceByCardType, getSettlementTimeline } from '@/services/dashboard/availableBalance.dashboard.service'
import { getSalesSummary } from '@/services/dashboard/sales-summary.dashboard.service'

const TZ = 'America/Mexico_City'
const suffix = `comision-${Date.now()}`
const VENTA = { from: new Date('2025-04-08T06:00:00.000Z'), to: new Date('2025-04-09T05:59:59.999Z') }
const DEVOLUCION = { from: new Date('2025-04-10T06:00:00.000Z'), to: new Date('2025-04-11T05:59:59.999Z') }
let orgId: string
let venueId: string
let providerId: string
let merchantId: string

async function cobro(signo: 1 | -1, at: string, originalPaymentId?: string) {
  const order = await prisma.order.create({
    data: {
      venueId,
      orderNumber: `C-${at}-${signo}-${suffix}`,
      createdAt: new Date(at),
      subtotal: 25,
      taxAmount: 0,
      total: 25,
      status: 'COMPLETED',
      paymentStatus: 'PAID',
    },
    select: { id: true },
  })
  const { id } = await prisma.payment.create({
    data: {
      venueId,
      orderId: order.id,
      amount: 25 * signo,
      tipAmount: 0,
      method: 'CREDIT_CARD',
      cardBrand: 'VISA',
      status: 'COMPLETED',
      type: signo === 1 ? 'REGULAR' : 'REFUND',
      feePercentage: 0.035,
      feeAmount: 0.88 * signo,
      netAmount: 24.12 * signo,
      merchantAccountId: merchantId,
      createdAt: new Date(at),
      ...(originalPaymentId ? { processorData: { originalPaymentId } } : {}),
    },
    select: { id: true },
  })
  await prisma.transactionCost.create({
    data: {
      paymentId: id,
      merchantAccountId: merchantId,
      transactionType: 'CREDIT',
      amount: 25 * signo,
      providerRate: 0,
      providerCostAmount: 0,
      venueRate: 0.035,
      venueChargeAmount: 0.875 * signo,
      venueFixedFee: 0,
      grossProfit: 0,
      profitMargin: 0,
    },
  })
  return id
}

beforeAll(async () => {
  orgId = (await prisma.organization.create({ data: { name: suffix, email: `${suffix}@example.test`, phone: '0000000000' } })).id
  venueId = (await prisma.venue.create({ data: { organizationId: orgId, name: suffix, slug: suffix, timezone: TZ } })).id
  providerId = (await prisma.paymentProvider.create({ data: { code: suffix, name: suffix, type: 'PAYMENT_PROCESSOR' } })).id
  merchantId = (await prisma.merchantAccount.create({ data: { providerId, externalMerchantId: suffix, credentialsEncrypted: {} } })).id
  const primero = await cobro(1, '2025-04-08T18:00:00.000Z')
  await cobro(1, '2025-04-08T19:00:00.000Z')
  await cobro(-1, '2025-04-10T18:00:00.000Z', primero)
})

afterAll(async () => {
  await prisma.transactionCost.deleteMany({ where: { payment: { venueId } } })
  await prisma.payment.deleteMany({ where: { venueId } })
  await prisma.order.deleteMany({ where: { venueId } })
  await prisma.merchantAccount.deleteMany({ where: { id: merchantId } })
  await prisma.paymentProvider.deleteMany({ where: { id: providerId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
  await prisma.$disconnect()
})

/** La comisión que dice cada pantalla, en centavos exactos (sin el ruido de sumar flotantes). */
async function comisiones(rango: { from: Date; to: Date }) {
  const c = (n: number | undefined) => (n === undefined ? undefined : Number(n.toFixed(6)))
  const resumen = await getSalesSummary(venueId, {
    startDate: rango.from.toISOString(),
    endDate: rango.to.toISOString(),
    timezone: TZ,
    groupBy: 'paymentMethod',
    reportType: 'days',
    includeMerchantBreakdown: true,
  })
  const tarjeta = resumen.byPaymentMethodDetailed?.find(b => b.bucket === 'CARD')
  const [saldo, porTipo, linea] = await Promise.all([
    getAvailableBalance(venueId, rango),
    getBalanceByCardType(venueId, rango),
    getSettlementTimeline(venueId, rango),
  ])
  const credito = porTipo.find(b => b.cardType === 'CREDIT')!
  return {
    'Resumen, cabecera': c(resumen.summary.platformFees),
    'Resumen, por día': c(resumen.byPeriod?.reduce((s, p) => s + p.metrics.platformFees, 0)),
    'Resumen, por comercio': c(resumen.byMerchantAccount?.reduce((s, m) => s + m.platformFee, 0)),
    'Formas de pago, Tarjeta': c(tarjeta?.platformFees),
    'Formas de pago, Crédito': c(tarjeta?.subBuckets?.find(s => s.type === 'CREDIT')?.platformFees),
    'Saldo Disponible, arriba': c(saldo.totalFees),
    'Saldo Disponible, por tipo': c(credito.fees),
    'Saldo Disponible, neto por tipo': c(credito.totalSales - credito.settledAmount - credito.pendingAmount),
    'Saldo Disponible, línea de tiempo': c(linea.reduce((s, e) => s + e.fees, 0)),
  }
}
const todas = (valor: number) => ({
  'Resumen, cabecera': valor,
  'Resumen, por día': valor,
  'Resumen, por comercio': valor,
  'Formas de pago, Tarjeta': valor,
  'Formas de pago, Crédito': valor,
  'Saldo Disponible, arriba': valor,
  'Saldo Disponible, por tipo': valor,
  'Saldo Disponible, neto por tipo': valor,
  'Saldo Disponible, línea de tiempo': valor,
})

it('dos cobros de $25 al 3.5 %: todas las pantallas dicen $1.76', async () => {
  expect(await comisiones(VENTA)).toEqual(todas(1.76))
})

it('un periodo con sólo la devolución: todas dicen −$0.88 (comisión devuelta)', async () => {
  expect(await comisiones(DEVOLUCION)).toEqual(todas(-0.88))
})
