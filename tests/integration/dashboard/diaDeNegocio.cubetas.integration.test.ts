/**
 * Día de negocio en las CUBETAS (REAL PostgreSQL · hz:117e7d39:D6, Task 4). El día va de 4:00 a. m. a 3:59:59.999 del siguiente.
 *
 * Tres cobros en la Ciudad de México: 23:50 del sábado 5, 1:30 y 4:10 del domingo 6 (más dos de la madrugada del 30-nov y del 1-dic
 * para las semanas y los meses). Con la marca `diaDeNegocio`, el de la 1:30 es del 5: «Por días» da 2 el 5 y 1 el 6, «Por día de la
 * semana» lo pone en sábado, y lo mismo las gráficas del Inicio. Sin la marca (un panel viejo, o un POS viejo por la ruta MÓVIL) todo
 * queda como hoy, a medianoche (foco 5); la ruta MÓVIL con la marca del POS nuevo corta igual que el panel (D12).
 *
 * 🔴 El QR anterior (foco 2): el puente se siembra DE VERDAD (un esquema propio en la base desechable, con las tablas que lee el puente
 * y su SQL real), porque sin él la prueba saldría verde vacía. Un cobro nativo de la 1:30 y uno del QR anterior de las 23:50 del 5 son
 * UNA sola barra el día de negocio del 5, con la suma exacta de los dos.
 *
 * 🔴 Las reservas no se mueven (foco 4, hallazgo #14): «Reservas de hoy» a la 1:30 del 6 sigue contando las del 6 de calendario.
 *
 *   Sólo en la nube (base desechable): ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects integration \
 *     --testPathPattern "diaDeNegocio.cubetas" --runInBand --ci
 */
import { Client, Pool, types } from 'pg'
import type { Request, Response } from 'express'

let mockPuente: Pool | null = null
// El puente del QR anterior lee SU base por este pool: aquí apunta a un esquema propio dentro de la base desechable.
jest.mock('@/services/legacy/legacyPool', () => ({
  get legacyPool() {
    return mockPuente
  },
}))

import prisma from '@/utils/prismaClient'
import { getSalesSummary, type SalesSummaryFilters } from '@/services/dashboard/sales-summary.dashboard.service'
import { getSalesByItem } from '@/services/dashboard/sales-by-item.dashboard.service'
import { getBasicMetricsData, getChartData, getExtendedMetrics } from '@/services/dashboard/generalStats.dashboard.service'
import { salesSummary as salesSummaryMovil } from '@/controllers/mobile/reports.mobile.controller'
import { SharedQueryService } from '@/services/dashboard/shared-query.service'
import { LEGACY_MINDFORM_VENUE_ID, MINDFORM_NEW_VENUE_ID } from '@/services/legacy/qrPayments.legacy.service'

const TZ = 'America/Mexico_City'
const s = `cubetas-${Date.now()}`
const ESQUEMA = `legado_qr_${process.pid}_${Date.now()}`

// Los cobros, en UTC (la Ciudad de México es UTC−6 todo el año).
const SAB_23_50 = new Date('2026-12-06T05:50:00.000Z') // sábado 5, 23:50
const DOM_01_30 = new Date('2026-12-06T07:30:00.000Z') // domingo 6, 1:30 → día de negocio del 5
const DOM_04_10 = new Date('2026-12-06T10:10:00.000Z') // domingo 6, 4:10
const LUN_30_01_30 = new Date('2026-11-30T07:30:00.000Z') // lunes 30-nov, 1:30 → domingo 29 (semana anterior)
const MAR_01_01_30 = new Date('2026-12-01T07:30:00.000Z') // martes 1-dic, 1:30 → lunes 30-nov (noviembre)

// Días de negocio del 5 y 6 (4:00 del 5 → 3:59:59.999 del 7) y los mismos días de calendario.
const NEGOCIO_5_6 = { startDate: '2026-12-05T10:00:00.000Z', endDate: '2026-12-07T09:59:59.999Z' }
const CALENDARIO_5_6 = { startDate: '2026-12-05T06:00:00.000Z', endDate: '2026-12-07T05:59:59.999Z' }

let orgId: string
let venueId: string
let seq = 0

async function venta(venue: string, monto: number, at: Date) {
  seq += 1
  const order = await prisma.order.create({
    data: {
      venueId: venue,
      orderNumber: `CUB-${seq}-${s}`,
      createdAt: at,
      contratoDePrecio: 'IVA_INCLUIDO',
      subtotal: monto,
      taxAmount: 0,
      discountAmount: 0,
      tipAmount: 0,
      total: monto,
      status: 'COMPLETED',
      paymentStatus: 'PAID',
      items: { create: [{ productName: 'Café', quantity: 1, unitPrice: monto, taxAmount: 0, total: monto }] },
    },
    select: { id: true },
  })
  await prisma.payment.create({
    data: {
      venueId: venue,
      orderId: order.id,
      amount: monto,
      tipAmount: 0,
      method: 'CASH',
      status: 'COMPLETED',
      type: 'REGULAR',
      feePercentage: 0,
      feeAmount: 0,
      netAmount: monto,
      createdAt: at,
    },
  })
}

async function reserva(at: Date) {
  seq += 1
  await prisma.reservation.create({
    data: {
      venueId,
      confirmationCode: `CUB-${seq}-${s}`.slice(0, 40),
      status: 'CONFIRMED',
      startsAt: at,
      endsAt: new Date(at.getTime() + 3_600_000),
      duration: 60,
      blockedEndsAt: new Date(at.getTime() + 3_600_000),
      partySize: 2,
    },
  })
}

async function limpiar(v: string) {
  await prisma.reservation.deleteMany({ where: { venueId: v } })
  await prisma.review.deleteMany({ where: { venueId: v } })
  await prisma.payment.deleteMany({ where: { venueId: v } })
  await prisma.orderItem.deleteMany({ where: { order: { venueId: v } } })
  await prisma.order.deleteMany({ where: { venueId: v } })
  await prisma.venue.deleteMany({ where: { id: v } })
}

/** Las barras como las lee la pantalla: periodo, bruto, cobrado, propinas y cobros. */
const barras = (r: { byPeriod?: Array<{ period: string; metrics: any }> }) =>
  (r.byPeriod ?? []).map(p => ({
    period: p.period,
    grossSales: p.metrics.grossSales,
    totalCollected: p.metrics.totalCollected,
    tips: p.metrics.tips,
    transactionCount: p.metrics.transactionCount,
  }))
const porPeriodo = (r: { byPeriod?: Array<{ period: string; metrics: any }> }) =>
  Object.fromEntries((r.byPeriod ?? []).map(p => [p.period, p.metrics.grossSales]))

const resumen = (venue: string, f: Partial<SalesSummaryFilters> & { startDate: string; endDate: string }) =>
  getSalesSummary(venue, { timezone: TZ, ...f })

beforeAll(async () => {
  // Restos de una corrida abortada (el negocio del QR anterior tiene id fijo).
  await limpiar(MINDFORM_NEW_VENUE_ID)

  orgId = (
    await prisma.organization.create({
      data: { name: `Cubetas ${s}`, email: `${s}@example.test`, phone: '0000000000' },
      select: { id: true },
    })
  ).id
  venueId = (
    await prisma.venue.create({
      data: { organizationId: orgId, name: `cub-${s}`, slug: `cub-${s}`, timezone: TZ, seatCapExempt: true },
      select: { id: true },
    })
  ).id
  await prisma.venue.create({
    data: { id: MINDFORM_NEW_VENUE_ID, organizationId: orgId, name: `cub-qr-${s}`, slug: `cub-qr-${s}`, timezone: TZ, seatCapExempt: true },
  })

  await venta(venueId, 100, SAB_23_50)
  await venta(venueId, 50, DOM_01_30)
  await venta(venueId, 30, DOM_04_10)
  await venta(venueId, 7, LUN_30_01_30)
  await venta(venueId, 3, MAR_01_01_30)
  // Reseñas de la 1:30 (5 estrellas) y de las 4:10 (3) del domingo.
  await prisma.review.create({ data: { venueId, overallRating: 5, createdAt: DOM_01_30 } })
  await prisma.review.create({ data: { venueId, overallRating: 3, createdAt: DOM_04_10 } })
  // Reservas: 20:00 del 5, 1:00 y 13:00 del 6 (por la hora de la cita).
  await reserva(new Date('2026-12-06T02:00:00.000Z'))
  await reserva(new Date('2026-12-06T07:00:00.000Z'))
  await reserva(new Date('2026-12-06T19:00:00.000Z'))

  // El negocio del QR anterior: un cobro nativo de la 1:30 del 6.
  await venta(MINDFORM_NEW_VENUE_ID, 50, DOM_01_30)

  // El puente: las tablas que lee, en su propio esquema, con dos cobros QR (en centavos, como la base anterior).
  const admin = new Client({ connectionString: process.env.TEST_DATABASE_URL })
  await admin.connect()
  try {
    await admin.query(`CREATE SCHEMA "${ESQUEMA}"`)
    await admin.query(`CREATE TABLE "${ESQUEMA}"."Payment" (
      id text PRIMARY KEY, "venueId" text, amount numeric, status text, method text, "cardBrand" text, last4 text,
      "createdAt" timestamp, "updatedAt" timestamp, source text, "splitType" text, "tableNumber" int, "waiterName" text,
      currency text, bank text)`)
    await admin.query(`CREATE TABLE "${ESQUEMA}"."Tip" ("paymentId" text, amount numeric, "createdAt" timestamp)`)
    await admin.query(
      `INSERT INTO "${ESQUEMA}"."Payment" (id, "venueId", amount, status, method, "createdAt", currency) VALUES
         ('pi_cubetas_1', $1, 2000, 'ACCEPTED', 'STRIPE', '2026-12-06 05:50:00', 'MXN'),
         ('pi_cubetas_2', $1, 1500, 'ACCEPTED', 'STRIPE', '2026-12-06 10:20:00', 'MXN')`,
      [LEGACY_MINDFORM_VENUE_ID],
    )
    await admin.query(`INSERT INTO "${ESQUEMA}"."Tip" ("paymentId", amount) VALUES ('pi_cubetas_1', 200)`)
  } finally {
    await admin.end()
  }
  mockPuente = new Pool({
    connectionString: process.env.TEST_DATABASE_URL,
    options: `-c search_path=${ESQUEMA}`,
    max: 2,
    // Como en producción (Node en UTC): el `timestamp` de la base anterior es UTC, sin importar la zona de quien corre la prueba.
    types: {
      getTypeParser: ((oid: number, formato?: any) =>
        oid === 1114 ? (v: string) => new Date(`${v.replace(' ', 'T')}Z`) : types.getTypeParser(oid, formato)) as any,
    },
  })
})

afterAll(async () => {
  await mockPuente?.end()
  const admin = new Client({ connectionString: process.env.TEST_DATABASE_URL })
  await admin.connect()
  await admin.query(`DROP SCHEMA IF EXISTS "${ESQUEMA}" CASCADE`)
  await admin.end()
  if (venueId) await limpiar(venueId)
  await limpiar(MINDFORM_NEW_VENUE_ID)
  if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
  await prisma.$disconnect()
})

describe('Resumen de ventas · «Por días» y «Por día de la semana»', () => {
  it('🔴 con la marca, `days` da 2 cobros el 5 (23:50 y 1:30) y 1 el 6 (4:10); cada barra empieza a las 4:00', async () => {
    const r = await resumen(venueId, { ...NEGOCIO_5_6, reportType: 'days', diaDeNegocio: true })
    expect(barras(r)).toEqual([
      { period: '2026-12-05T10:00:00.000Z', grossSales: 150, totalCollected: 150, tips: 0, transactionCount: 2 },
      { period: '2026-12-06T10:00:00.000Z', grossSales: 30, totalCollected: 30, tips: 0, transactionCount: 1 },
    ])
    // Las barras siguen sumando la cabecera.
    expect(r.summary.grossSales).toBe(180)
  })

  it('regresión (foco 5): sin la marca, el 5 y el 6 de calendario dan lo de hoy (1 el 5, 2 el 6), a medianoche', async () => {
    const r = await resumen(venueId, { ...CALENDARIO_5_6, reportType: 'days' })
    expect(barras(r)).toEqual([
      { period: '2026-12-05T06:00:00.000Z', grossSales: 100, totalCollected: 100, tips: 0, transactionCount: 1 },
      { period: '2026-12-06T06:00:00.000Z', grossSales: 80, totalCollected: 80, tips: 0, transactionCount: 2 },
    ])
  })

  it('🔴 `dailySum` con la marca pone el de la 1:30 en sábado (el día de la semana del 5); sin ella, en domingo', async () => {
    const con = await resumen(venueId, { ...NEGOCIO_5_6, reportType: 'dailySum', diaDeNegocio: true })
    expect(porPeriodo(con)).toMatchObject({ saturday: 150, sunday: 30 })
    const sin = await resumen(venueId, { ...CALENDARIO_5_6, reportType: 'dailySum' })
    expect(porPeriodo(sin)).toMatchObject({ saturday: 100, sunday: 80 })
  })

  it('semanas y meses de negocio: la 1:30 del lunes es de la semana anterior; la 1:30 del 1-dic, de noviembre', async () => {
    const semanas = await resumen(venueId, {
      startDate: '2026-11-23T10:00:00.000Z',
      endDate: '2026-12-07T09:59:59.999Z',
      reportType: 'weeks',
      diaDeNegocio: true,
    })
    expect(porPeriodo(semanas)).toEqual({ '2026-11-23T10:00:00.000Z': 7, '2026-11-30T10:00:00.000Z': 183 })
    const meses = await resumen(venueId, {
      startDate: '2026-11-01T10:00:00.000Z',
      endDate: '2027-01-01T09:59:59.999Z',
      reportType: 'months',
      diaDeNegocio: true,
    })
    expect(porPeriodo(meses)).toEqual({ '2026-11-01T10:00:00.000Z': 10, '2026-12-01T10:00:00.000Z': 180 })
    // Sin la marca, como hoy.
    const mesesHoy = await resumen(venueId, {
      startDate: '2026-11-01T06:00:00.000Z',
      endDate: '2027-01-01T05:59:59.999Z',
      reportType: 'months',
    })
    expect(porPeriodo(mesesHoy)).toEqual({ '2026-11-01T06:00:00.000Z': 7, '2026-12-01T06:00:00.000Z': 183 })
  })

  it('🔴 «Por horas» no cambia de etiqueta con la marca: la 1:30 sigue a la 1, pero el eje empieza en el corte (S1: 04:00 … 23:00, 00:00 … 03:00)', async () => {
    const r = await resumen(venueId, { ...NEGOCIO_5_6, reportType: 'hourlySum', diaDeNegocio: true })
    const porHora = new Map((r.byPeriod ?? []).map(p => [parseInt(String(p.period), 10), p.metrics.grossSales]))
    expect(porHora.get(1)).toBe(50)
    expect(porHora.get(23)).toBe(100)
    expect(porHora.get(4)).toBe(30)
    const eje = (r.byPeriod ?? []).map(p => p.period)
    expect([eje[0], eje[19], eje[20], eje[23]]).toEqual(['04:00', '23:00', '00:00', '03:00'])
    // Sin la marca, de 00:00 a 23:00 como siempre
    const sin = await resumen(venueId, { ...CALENDARIO_5_6, reportType: 'hourlySum' })
    expect([sin.byPeriod?.[0].period, sin.byPeriod?.[23].period]).toEqual(['00:00', '23:00'])
  })
})

// S4 (Codex código r1 #10): la gráfica por día del asistente con días pedidos con palabras va por día de NEGOCIO; un rango de calendario,
// por calendario. Las barras salen en orden de tiempo.
describe('Asistente · la gráfica de ventas por día (SharedQueryService)', () => {
  it('🔴 «del 5 al 6 de diciembre»: el 5 trae el cobro de la 1:30 del 6 (150) y el 6, el de las 4:10 (30); sin barra suelta del 7', async () => {
    const r = await SharedQueryService.getSalesTimeSeries(venueId, { dias: { desde: '2026-12-05', hasta: '2026-12-06' } } as any)
    expect(r.dataPoints.map(p => [p.date, p.revenue])).toEqual([
      ['2026-12-05', 150],
      ['2026-12-06', 30],
    ])
  })

  it('regresión: un rango de calendario sigue por calendario (el 5: 100; el 6: 80)', async () => {
    const r = await SharedQueryService.getSalesTimeSeries(venueId, {
      from: new Date(CALENDARIO_5_6.startDate),
      to: new Date(CALENDARIO_5_6.endDate),
    })
    expect(r.dataPoints.map(p => [p.date, p.revenue])).toEqual([
      ['2026-12-05', 100],
      ['2026-12-06', 80],
    ])
  })
})

describe('Ventas por artículo («Por días» y «Por día de la semana»)', () => {
  const dias = (r: { byPeriod?: Array<{ period: string; grossSales: number }> }) =>
    Object.fromEntries((r.byPeriod ?? []).map(p => [p.period, p.grossSales]))

  it('🔴 con la marca, el artículo de la 1:30 es del 5 (y del sábado); sin ella, del 6 (y del domingo)', async () => {
    const con = await getSalesByItem(venueId, { ...NEGOCIO_5_6, timezone: TZ, reportType: 'days', diaDeNegocio: true })
    expect(dias(con)).toEqual({ '2026-12-05T10:00:00.000Z': 150, '2026-12-06T10:00:00.000Z': 30 })
    const sin = await getSalesByItem(venueId, { ...CALENDARIO_5_6, timezone: TZ, reportType: 'days' })
    expect(dias(sin)).toEqual({ '2026-12-05T06:00:00.000Z': 100, '2026-12-06T06:00:00.000Z': 80 })
    const semana = await getSalesByItem(venueId, { ...NEGOCIO_5_6, timezone: TZ, reportType: 'dailySum', diaDeNegocio: true })
    expect(dias(semana)).toMatchObject({ saturday: 150, sunday: 30 })
  })
})

describe('🔴 Ruta MÓVIL (POS «Reportes»): la app vieja sigue con medianoche; la nueva (D12) pide el día de negocio', () => {
  async function movil(query: Record<string, string>) {
    let cuerpo: any
    const res = { json: (b: unknown) => (cuerpo = b), status: () => res } as unknown as Response
    const next = jest.fn()
    await salesSummaryMovil({ params: { venueId }, query } as unknown as Request, res, next)
    expect(next).not.toHaveBeenCalled()
    return cuerpo.data
  }

  it('sin la marca (ANDROID e iOS de hoy): cada barra es un día de calendario, como siempre', async () => {
    const semana = { startDate: '2026-11-30T06:00:00.000Z', endDate: '2026-12-07T05:59:59.999Z' }
    const data = await movil({ ...semana, reportType: 'days' })
    expect(porPeriodo(data)).toEqual({
      '2026-11-30T06:00:00.000Z': 7,
      '2026-12-01T06:00:00.000Z': 3,
      '2026-12-05T06:00:00.000Z': 100,
      '2026-12-06T06:00:00.000Z': 80,
    })
    const hoy = await resumen(venueId, { ...semana, groupBy: 'paymentMethod', reportType: 'days' })
    expect(data.byPeriod).toEqual(hoy.byPeriod)
  })

  it('🔴 con la marca y la semana que arma la app nueva (de 4:00 a 4:00): la 1:30 del 6 es del 5, como en el panel', async () => {
    const semana = { startDate: '2026-11-30T10:00:00.000Z', endDate: '2026-12-07T09:59:59.999Z' }
    const data = await movil({ ...semana, reportType: 'days', diaDeNegocio: '1' })
    // La 1:30 del lunes 30 es del domingo 29 (fuera); la 1:30 del 1-dic, del 30; el 5 trae 23:50 + 1:30 y el 6, las 4:10.
    expect(porPeriodo(data)).toEqual({
      '2026-11-30T10:00:00.000Z': 3,
      '2026-12-05T10:00:00.000Z': 150,
      '2026-12-06T10:00:00.000Z': 30,
    })
    const panel = await resumen(venueId, { ...semana, groupBy: 'paymentMethod', reportType: 'days', diaDeNegocio: true })
    expect(data.byPeriod).toEqual(panel.byPeriod)
  })
})

describe('🔴 QR anterior (puente sembrado): una sola barra por día de negocio, con la suma exacta', () => {
  it('el nativo de la 1:30 ($50) y el QR de las 23:50 ($20 + $2 de propina) son UNA barra el 5; el QR de las 4:20 ($15), el 6', async () => {
    const r = await resumen(MINDFORM_NEW_VENUE_ID, { ...NEGOCIO_5_6, reportType: 'days', diaDeNegocio: true })
    expect(r.legacyUnavailable).toBeUndefined()
    expect(barras(r)).toEqual([
      { period: '2026-12-05T10:00:00.000Z', grossSales: 70, totalCollected: 72, tips: 2, transactionCount: 2 },
      { period: '2026-12-06T10:00:00.000Z', grossSales: 15, totalCollected: 15, tips: 0, transactionCount: 1 },
    ])
    // La cabecera trae los tres cobros (el puente sí contestó).
    expect(r.summary.grossSales).toBe(85)
    expect(r.summary.transactionCount).toBe(3)
  })

  it('`dailySum` con la marca: sábado $70, domingo $15', async () => {
    const r = await resumen(MINDFORM_NEW_VENUE_ID, { ...NEGOCIO_5_6, reportType: 'dailySum', diaDeNegocio: true })
    expect(porPeriodo(r)).toMatchObject({ saturday: 70, sunday: 15 })
  })

  it('con el filtro «QR anterior» (sólo el puente): las barras también son de día de negocio', async () => {
    const r = await resumen(MINDFORM_NEW_VENUE_ID, { ...NEGOCIO_5_6, reportType: 'days', paymentMethod: 'QR_LEGACY', diaDeNegocio: true })
    // Este atajo arma las barras en el orden en que las devuelve el puente (sin ORDER BY): se ordenan aquí.
    expect(
      barras(r)
        .map(b => [b.period, b.totalCollected, b.transactionCount])
        .sort(),
    ).toEqual([
      ['2026-12-05T10:00:00.000Z', 22, 1],
      ['2026-12-06T10:00:00.000Z', 15, 1],
    ])
  })

  it('regresión: sin la marca, a medianoche como hoy ($20 el 5; $50 + $15 el 6)', async () => {
    const r = await resumen(MINDFORM_NEW_VENUE_ID, { ...CALENDARIO_5_6, reportType: 'days' })
    expect(porPeriodo(r)).toEqual({ '2026-12-05T06:00:00.000Z': 20, '2026-12-06T06:00:00.000Z': 65 })
  })
})

describe('Inicio: día de la semana de basic-metrics y gráficas por día', () => {
  const FECHAS_NEGOCIO = { fromDate: NEGOCIO_5_6.startDate, toDate: NEGOCIO_5_6.endDate }
  const FECHAS_CALENDARIO = { fromDate: CALENDARIO_5_6.startDate, toDate: CALENDARIO_5_6.endDate }

  it('🔴 `performanceByWeekday` con la marca: la 1:30 del domingo va al sábado; sin ella, como hoy', async () => {
    const con = await getBasicMetricsData(venueId, { ...FECHAS_NEGOCIO, responseMode: 'aggregated-v1' }, { diaDeNegocio: true })
    expect(con.performanceByWeekday).toEqual([30, 0, 0, 0, 0, 0, 150])
    const sin = await getBasicMetricsData(venueId, { ...FECHAS_CALENDARIO, responseMode: 'aggregated-v1' })
    expect(sin.performanceByWeekday).toEqual([80, 0, 0, 0, 0, 0, 100])
  })

  it('🔴 `performanceByWeekday` del negocio del QR anterior: el nativo (SQL) y los del puente (JS) con la misma regla', async () => {
    const con = await getBasicMetricsData(
      MINDFORM_NEW_VENUE_ID,
      { ...FECHAS_NEGOCIO, responseMode: 'aggregated-v1' },
      { diaDeNegocio: true },
    )
    expect(con.legacyUnavailable).toBeUndefined()
    expect(con.performanceByWeekday).toEqual([15, 0, 0, 0, 0, 0, 70])
    const sin = await getBasicMetricsData(MINDFORM_NEW_VENUE_ID, { ...FECHAS_CALENDARIO, responseMode: 'aggregated-v1' })
    expect(sin.performanceByWeekday).toEqual([65, 0, 0, 0, 0, 0, 20])
  })

  it('ingresos, ticket promedio y satisfacción por día de negocio con la marca; sin ella, por día de calendario', async () => {
    const ingresos = (await getChartData(venueId, 'revenue-trends', FECHAS_NEGOCIO, { diaDeNegocio: true })) as any
    expect(ingresos.revenue.map((d: any) => [d.date, d.revenue])).toEqual([
      ['2026-12-05', 150],
      ['2026-12-06', 30],
    ])
    const ticket = (await getChartData(venueId, 'aov-trends', FECHAS_NEGOCIO, { diaDeNegocio: true })) as any
    expect(ticket.aov.map((d: any) => [d.date, d.aov, d.orderCount])).toEqual([
      ['2026-12-05', 75, 2],
      ['2026-12-06', 30, 1],
    ])
    const satisfaccion = (await getChartData(venueId, 'customer-satisfaction', FECHAS_NEGOCIO, { diaDeNegocio: true })) as any
    expect(satisfaccion.satisfaction.map((d: any) => [d.date, d.rating, d.reviewCount])).toEqual([
      ['2026-12-05', '5.0', 1],
      ['2026-12-06', '3.0', 1],
    ])

    const ingresosHoy = (await getChartData(venueId, 'revenue-trends', FECHAS_CALENDARIO)) as any
    expect(ingresosHoy.revenue.map((d: any) => [d.date, d.revenue])).toEqual([
      ['2026-12-05', 100],
      ['2026-12-06', 80],
    ])
    const satisfaccionHoy = (await getChartData(venueId, 'customer-satisfaction', FECHAS_CALENDARIO)) as any
    expect(satisfaccionHoy.satisfaction.map((d: any) => [d.date, d.rating, d.reviewCount])).toEqual([['2026-12-06', '4.0', 2]])
  })
})

describe('🔴 Las reservas siguen en calendario (hallazgo #14)', () => {
  it('«Reservas de hoy» a la 1:30 del 6 cuenta las del 6 de calendario (1:00 y 13:00), no la de las 20:00 del 5', async () => {
    // «Hoy» que pide «Gráficas (Home)» a la 1:30 del 6: el 6 de calendario. Aunque la petición trajera la marca, la ventana no se mueve.
    const hoy6 = { fromDate: '2026-12-06T06:00:00.000Z', toDate: '2026-12-07T05:59:59.999Z' }
    for (const filtros of [hoy6, { ...hoy6, diaDeNegocio: '1' }]) {
      const { reservationStats } = (await getExtendedMetrics(venueId, 'indicadores', filtros, { conReservas: true })) as any
      expect(reservationStats.total).toBe(2)
    }
  })

  it('la gráfica de reservas agrupa por la fecha de la cita aunque las ventas vayan por día de negocio', async () => {
    const r = (await getChartData(
      venueId,
      'reservation-overview',
      { fromDate: NEGOCIO_5_6.startDate, toDate: NEGOCIO_5_6.endDate },
      { diaDeNegocio: true },
    )) as any
    expect(r.reservations.map((d: any) => [d.date, d.total])).toEqual([
      ['2026-12-05', 1],
      ['2026-12-06', 2],
    ])
  })
})
