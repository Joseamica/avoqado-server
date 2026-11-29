/**
 * 🔴 DINERO — Redondeo de efectivo en «Saldo disponible» (Codex código r1 #1), contra Postgres REAL.
 *
 * Una venta de $39.92 cobrada en $40.00 (`cashRoundingAmount` +0.08): el diálogo de corte espera $40.00, así que el resumen, el
 * desglose por tipo, el calendario y la línea de tiempo también dicen $40.00 de efectivo. Las ventas exactas no cambian.
 *
 *   ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects=integration --testPathPattern dashboard/availableBalance-redondeo --ci
 */

import prisma from '@/utils/prismaClient'
import {
  getAvailableBalance,
  getBalanceByCardType,
  getSettlementCalendar,
  getSettlementTimeline,
} from '@/services/dashboard/availableBalance.dashboard.service'
import { getExpectedCashAmount } from '@/services/dashboard/cashCloseout.dashboard.service'

const suffix = `ab-redondeo-${Date.now()}`
let orgId: string | undefined
let venueId: string | undefined
const cobrado = new Date(Date.now() - 60_000)
const rango = { from: new Date(Date.now() - 86_400_000), to: new Date(Date.now() + 86_400_000) }

beforeAll(async () => {
  orgId = (
    await prisma.organization.create({
      data: { name: `AB redondeo ${suffix}`, email: `${suffix}@example.test`, phone: '0000000000' },
      select: { id: true },
    })
  ).id
  venueId = (
    await prisma.venue.create({
      data: {
        organizationId: orgId,
        name: `abr-${suffix}`,
        slug: `abr-${suffix}`,
        timezone: 'America/Mexico_City',
        createdAt: new Date(Date.now() - 3 * 86_400_000),
      },
      select: { id: true },
    })
  ).id
  const order = await prisma.order.create({
    data: {
      venueId,
      orderNumber: `ABR-${suffix}`,
      createdAt: cobrado,
      subtotal: 39.92,
      taxAmount: 0,
      total: 39.92,
      status: 'COMPLETED',
      paymentStatus: 'PAID',
    },
    select: { id: true },
  })
  await prisma.payment.create({
    data: {
      venueId,
      orderId: order.id,
      amount: 39.92,
      tipAmount: 0,
      cashRoundingAmount: 0.08,
      method: 'CASH',
      status: 'COMPLETED',
      type: 'REGULAR',
      feePercentage: 0,
      feeAmount: 0,
      netAmount: 39.92,
      createdAt: cobrado,
    },
  })
})

afterAll(async () => {
  if (venueId) {
    await prisma.payment.deleteMany({ where: { venueId } })
    await prisma.order.deleteMany({ where: { venueId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
  }
  if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
  await prisma.$disconnect()
})

describe('Saldo disponible · redondeo de efectivo', () => {
  it('🔴 resumen, desglose, calendario y línea de tiempo dicen $40.00, igual que el esperado del corte', async () => {
    const corte = await getExpectedCashAmount(venueId!)
    expect(corte.expectedAmount).toBeCloseTo(40, 2)

    const resumen = await getAvailableBalance(venueId!)
    expect(resumen.availableNow).toBeCloseTo(corte.expectedAmount, 2)

    const efectivo = (await getBalanceByCardType(venueId!)).find(b => b.cardType === 'CASH')!
    expect(efectivo.baseSales).toBeCloseTo(39.92, 2) // la venta, exacta
    expect(efectivo.cashRounding).toBeCloseTo(0.08, 2)
    expect(efectivo.totalSales).toBeCloseTo(40, 2)
    expect(efectivo.netAmount).toBeCloseTo(40, 2)
    expect(efectivo.settledAmount).toBeCloseTo(40, 2)

    const dia = (await getSettlementCalendar(venueId!, rango))[0]
    expect(dia.totalNetAmount).toBeCloseTo(40, 2)
    expect(dia.byCardType.find(c => c.cardType === 'CASH')?.netAmount).toBeCloseTo(40, 2)

    const linea = (await getSettlementTimeline(venueId!, rango)).find(e => e.cardType === 'CASH')!
    expect(linea.grossAmount).toBeCloseTo(40, 2)
  })
})
