/**
 * 🔴 DINERO — Redondeo de efectivo (Task 5), contra Postgres REAL: el Resumen de ventas enseña el ajuste aparte.
 *
 * Una venta de $39.92 cobrada como $40.00 guarda `Payment.amount` 39.92 (la venta, exacta) y `cashRoundingAmount` 0.08. Las ventas,
 * el total cobrado y la ganancia siguen con la venta exacta; `summary.cashRounding` suma los ajustes con la MISMA hora real (la del
 * aparato si se cobró sin red) y los MISMOS filtros que los cobros, en la cabecera, por periodo y en los exportes.
 *
 *   ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects=integration --testPathPattern dashboard/sales-summary-redondeo --ci
 */

import prisma from '@/utils/prismaClient'
import {
  fetchSalesSummaryDetailRows,
  flattenSalesSummaryForExport,
  getSalesSummary,
} from '@/services/dashboard/sales-summary.dashboard.service'
import { ventasDetalladas, VENTAS_DETALLADAS_COLUMNAS } from '@/services/exports/exportadores/ventasDetalladas.exportador'

const TZ = 'America/Mexico_City'
const DIA_11 = { startDate: '2026-11-11T06:00:00.000Z', endDate: '2026-11-12T05:59:59.999Z' }
const DIA_12 = { startDate: '2026-11-12T06:00:00.000Z', endDate: '2026-11-13T05:59:59.999Z' }
const suffix = `redondeo-resumen-${Date.now()}`
const redondeoDeLaFila = VENTAS_DETALLADAS_COLUMNAS.find(c => c.id === 'cashRounding')!.value

let orgId: string | undefined
let venueId: string | undefined
let seq = 0

async function venta(p: {
  monto: number
  redondeo: number
  llegada: Date
  delAparato?: Date
  method?: 'CASH' | 'CREDIT_CARD'
  /** La cuenta queda debiendo (decisión B): el Resumen excluye sus cobros, el estado del periodo no. */
  totalDeLaCuenta?: number
}) {
  seq += 1
  const order = await prisma.order.create({
    data: {
      venueId: venueId!,
      orderNumber: `RR-${seq}-${suffix}`,
      createdAt: p.llegada,
      clientCreatedAt: p.delAparato ?? null,
      contratoDePrecio: 'IVA_INCLUIDO',
      subtotal: p.totalDeLaCuenta ?? p.monto,
      taxAmount: 0,
      discountAmount: 0,
      tipAmount: 0,
      total: p.totalDeLaCuenta ?? p.monto,
      status: p.totalDeLaCuenta ? 'PENDING' : 'COMPLETED',
      paymentStatus: p.totalDeLaCuenta ? 'PARTIAL' : 'PAID',
    },
    select: { id: true },
  })
  await prisma.payment.create({
    data: {
      venueId: venueId!,
      orderId: order.id,
      amount: p.monto,
      tipAmount: 0,
      cashRoundingAmount: p.redondeo,
      method: p.method ?? 'CASH',
      status: 'COMPLETED',
      type: 'REGULAR',
      feePercentage: 0,
      feeAmount: 0,
      netAmount: p.monto,
      createdAt: p.llegada,
      clientCreatedAt: p.delAparato ?? null,
    },
  })
}

beforeAll(async () => {
  orgId = (
    await prisma.organization.create({
      data: { name: `Redondeo resumen ${suffix}`, email: `${suffix}@example.test`, phone: '0000000000' },
      select: { id: true },
    })
  ).id
  venueId = (
    await prisma.venue.create({
      data: { organizationId: orgId, name: `rr-${suffix}`, slug: `rr-${suffix}`, timezone: TZ },
      select: { id: true },
    })
  ).id
  // El 11 a las 12:00: $39.92 cobrados como $40.00 (+0.08).
  await venta({ monto: 39.92, redondeo: 0.08, llegada: new Date('2026-11-11T18:00:00.000Z') })
  // El 11 a las 13:00, con tarjeta: sin ajuste (nunca hay redondeo en tarjeta).
  await venta({ monto: 20, redondeo: 0, llegada: new Date('2026-11-11T19:00:00.000Z'), method: 'CREDIT_CARD' })
  // Sin internet: 23:50 del 11 «hacia abajo» ($10.10 → $10.00), subida a las 00:10 del 12.
  await venta({
    monto: 10.1,
    redondeo: -0.1,
    llegada: new Date('2026-11-12T06:10:00.000Z'),
    delAparato: new Date('2026-11-12T05:50:00.000Z'),
  })
  // El 12 a las 10:00: sin ajuste.
  await venta({ monto: 30, redondeo: 0, llegada: new Date('2026-11-12T16:00:00.000Z') })
  // El 13 a las 12:00 (decisión B): la cuenta se corrigió a $99.00, el cobro estimado de $98.98 «hacia abajo» (−0.48) se conserva,
  // el cajón recibe $98.50 y la cuenta queda debiendo 2¢.
  await venta({ monto: 98.98, redondeo: -0.48, llegada: new Date('2026-11-13T18:00:00.000Z'), totalDeLaCuenta: 99 })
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

describe('Resumen de ventas · redondeo de efectivo', () => {
  it('🔴 cabecera: las ventas siguen exactas y el redondeo va aparte; la venta sin red de las 23:50 cae en el día del aparato', async () => {
    const r = await getSalesSummary(venueId!, { ...DIA_11, timezone: TZ })
    expect(r.summary.grossSales).toBeCloseTo(70.02, 2)
    expect(r.summary.totalCollected).toBeCloseTo(70.02, 2)
    expect(r.summary.cashRounding).toBe(-0.02)

    const del12 = await getSalesSummary(venueId!, { ...DIA_12, timezone: TZ })
    expect(del12.summary.cashRounding).toBe(0)
  })

  it('filtro por efectivo: el mismo ajuste, sin duplicar; filtro por tarjeta: 0', async () => {
    expect((await getSalesSummary(venueId!, { ...DIA_11, timezone: TZ, paymentMethod: 'CASH' })).summary.cashRounding).toBe(-0.02)
    expect((await getSalesSummary(venueId!, { ...DIA_11, timezone: TZ, paymentMethod: 'CARD' })).summary.cashRounding).toBe(0)
  })

  it('por periodo: cada barra lleva su ajuste y las barras suman la cabecera', async () => {
    const r = await getSalesSummary(venueId!, { ...DIA_11, timezone: TZ, reportType: 'hours' })
    const conAjuste = (r.byPeriod ?? []).filter(p => (p.metrics.cashRounding ?? 0) !== 0).map(p => p.metrics.cashRounding)
    expect(conAjuste).toEqual([0.08, -0.1])
    const suma = (r.byPeriod ?? []).reduce((s, p) => s + (p.metrics.cashRounding ?? 0), 0)
    expect(Number(suma.toFixed(2))).toBe(r.summary.cashRounding)
  })

  it('exporte del resumen: renglón «Redondeo de efectivo» en los totales, sin tocar «Total cobrado»', async () => {
    const r = await getSalesSummary(venueId!, { ...DIA_11, timezone: TZ })
    const { rows } = flattenSalesSummaryForExport(r, ['totals'], TZ)
    expect(rows.find(f => f.label.startsWith('Redondeo de efectivo'))).toMatchObject({ amount: -0.02 })
    expect(rows.find(f => f.label === 'Total cobrado')?.amount).toBeCloseTo(70.02, 2)
  })

  it('🔴 Estado del periodo (Codex código r1 #2): en el archivo, «Ya en tu mano» es venta + ajuste', async () => {
    const r = await getSalesSummary(venueId!, { ...DIA_11, timezone: TZ, groupBy: 'paymentMethod', includeMerchantBreakdown: true })
    // `netToReceive` sigue con las ventas exactas (39.92 + 10.10): el DASHBOARD le suma `summary.cashRounding` en el navegador.
    expect(r.statementDestinations!.drawer.netToReceive).toBeCloseTo(50.02, 2)
    expect(r.summary.cashRounding).toBe(-0.02)
    expect(r.statementDestinations!.drawer.cashRounding).toBe(-0.02)
    const { rows } = flattenSalesSummaryForExport(r, ['statement'], TZ)
    expect(rows.find(f => f.label === 'Ya en tu mano (efectivo)')?.amount).toBe(50)
  })

  it('🔴 Estado del periodo con una cuenta que queda debiendo (Codex código r2 #2): el ajuste sale de los cobros del cajón', async () => {
    const DIA_13 = { startDate: '2026-11-13T06:00:00.000Z', endDate: '2026-11-14T05:59:59.999Z' }
    const r = await getSalesSummary(venueId!, { ...DIA_13, timezone: TZ, groupBy: 'paymentMethod', includeMerchantBreakdown: true })
    // El Resumen excluye el abono de la cuenta abierta; el cajón no.
    expect(r.summary.cashRounding).toBe(0)
    expect(r.statementDestinations!.drawer.netToReceive).toBeCloseTo(98.98, 2)
    expect(r.statementDestinations!.drawer.cashRounding).toBe(-0.48)
    const { rows } = flattenSalesSummaryForExport(r, ['statement'], TZ)
    expect(rows.find(f => f.label === 'Ya en tu mano (efectivo)')?.amount).toBe(98.5)
    expect(rows.find(f => f.label === 'Te queda')?.amount).toBe(98.5)
  })

  it('🔴 «Ventas detalladas»: la descarga directa y la de segundo plano traen la columna con el ajuste de cada cobro', async () => {
    const directa = await fetchSalesSummaryDetailRows(venueId!, DIA_11, 1000)
    const filtros = ventasDetalladas.parsearFiltros(DIA_11)
    const fondo = await ventasDetalladas.pagina(venueId!, filtros, new Date(), null, 500)
    for (const filas of [directa, fondo]) {
      expect(filas.map(f => redondeoDeLaFila(f)).sort()).toEqual([-0.1, 0, 0.08])
    }
  })
})
