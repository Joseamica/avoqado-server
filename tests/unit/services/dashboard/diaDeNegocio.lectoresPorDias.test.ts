/**
 * Día de negocio (hz:117e7d39:D6, Task 3): los lectores que filtran ventas por días pasan la hora de corte (4:00) a
 * `parseDbDateRange` SÓLO cuando se les pide (`diaDeNegocio: true`, que las rutas del panel sacan de la marca `diaDeNegocio=1`).
 *
 * Dos garantías por lector, con la venta de la 1:30 a. m. del sábado 6 (CDMX, UTC-6 → 07:30Z):
 *  - con la marca, el «5 dic» incluye esa venta (es del día de negocio del 5);
 *  - SIN la marca, el «5 dic» de calendario que manda un panel viejo da exactamente lo de siempre (medianoche a medianoche).
 *
 * Se corre también con `TZ=UTC`: nada de esto puede depender de la zona del proceso.
 */
import { Decimal } from '@prisma/client/runtime/library'
import { prismaMock } from '../../../__helpers__/setup'
import { listarDescuentosAplicados } from '@/services/dashboard/descuentosAplicados.service'
import { getPromotionSales } from '@/services/dashboard/promotion-sales.dashboard.service'
import { getTenderCommissionsReport } from '@/services/dashboard/tenderType.dashboard.service'
import { getGiftCardLiabilityAging, getGiftCardSummary, listPendingAccountingReview } from '@/services/giftCards/giftCardReports.service'
import { getDeliveryDailySummary } from '@/services/delivery-channels/core/deliverySummary.service'

const db = prismaMock as any

const CDMX = 'America/Mexico_City'
/** La venta de la 1:30 a. m. del sábado 6 de diciembre en CDMX. */
const LA_1_30_DEL_6 = new Date('2026-12-06T07:30:00.000Z')
/** El 5 de diciembre de CALENDARIO (lo que manda un panel viejo) y el 5 de diciembre DE NEGOCIO. */
const CALENDARIO_5 = { from: '2026-12-05T06:00:00.000Z', to: '2026-12-06T05:59:59.999Z' }
const NEGOCIO_5 = { from: '2026-12-05T10:00:00.000Z', to: '2026-12-06T09:59:59.999Z' }

const cuenta = (r: { from: Date; to: Date }, t: Date) => t.getTime() >= r.from.getTime() && t.getTime() <= r.to.getTime()
const iso = (r: { from: Date; to: Date }) => ({ from: r.from.toISOString(), to: r.to.toISOString() })

beforeEach(() => {
  jest.clearAllMocks()
  db.venue.findUnique.mockResolvedValue({ timezone: CDMX })
})

describe('descuentos aplicados', () => {
  beforeEach(() => {
    db.orderDiscount.aggregate = jest.fn().mockResolvedValue({ _count: { _all: 0 }, _sum: { amount: new Decimal(0) } })
    db.orderDiscount.groupBy = jest.fn().mockResolvedValue([])
    db.orderDiscount.count = jest.fn().mockResolvedValue(0)
    db.orderDiscount.findMany = jest.fn().mockResolvedValue([])
  })

  it('con la marca, la venta de la 1:30 del 6 cuenta el 5', async () => {
    const r = await listarDescuentosAplicados('v1', { from: '2026-12-05', to: '2026-12-05', diaDeNegocio: true })
    expect(iso(r)).toEqual(NEGOCIO_5)
    expect(cuenta(r, LA_1_30_DEL_6)).toBe(true)
  })

  it('sin la marca, el «5 dic» de calendario da lo de hoy: la 1:30 del 6 NO cuenta', async () => {
    const r = await listarDescuentosAplicados('v1', { from: '2026-12-05', to: '2026-12-05' })
    expect(iso(r)).toEqual(CALENDARIO_5)
    expect(cuenta(r, LA_1_30_DEL_6)).toBe(false)
  })
})

describe('reporte de promociones', () => {
  beforeEach(() => {
    db.$queryRawUnsafe = jest.fn().mockResolvedValue([])
  })

  it('con la marca, la venta de la 1:30 del 6 cuenta el 5', async () => {
    const r = await getPromotionSales('v1', { startDate: '2026-12-05', endDate: '2026-12-05', timezone: CDMX, diaDeNegocio: true })
    const rango = { from: r.dateRange.startDate, to: r.dateRange.endDate }
    expect(iso(rango)).toEqual(NEGOCIO_5)
    expect(cuenta(rango, LA_1_30_DEL_6)).toBe(true)
    // El SQL recibe ese mismo rango.
    expect(db.$queryRawUnsafe.mock.calls[0].slice(2).map((d: Date) => d.toISOString())).toEqual([NEGOCIO_5.from, NEGOCIO_5.to])
  })

  it('sin la marca, el «5 dic» de calendario da lo de hoy', async () => {
    const r = await getPromotionSales('v1', { startDate: '2026-12-05', endDate: '2026-12-05', timezone: CDMX })
    const rango = { from: r.dateRange.startDate, to: r.dateRange.endDate }
    expect(iso(rango)).toEqual(CALENDARIO_5)
    expect(cuenta(rango, LA_1_30_DEL_6)).toBe(false)
  })
})

describe('comisiones por forma de pago', () => {
  beforeEach(() => {
    db.payment.groupBy.mockResolvedValue([])
  })

  it('con la marca, la venta de la 1:30 del 6 cuenta el 5', async () => {
    const r = await getTenderCommissionsReport('v1', { from: '2026-12-05', to: '2026-12-05', diaDeNegocio: true })
    expect(iso(r)).toEqual(NEGOCIO_5)
    expect(cuenta(r, LA_1_30_DEL_6)).toBe(true)
    expect(db.payment.groupBy.mock.calls[0][0].where.createdAt).toEqual({ gte: r.from, lte: r.to })
  })

  it('sin la marca, el «5 dic» de calendario da lo de hoy', async () => {
    const r = await getTenderCommissionsReport('v1', { from: '2026-12-05', to: '2026-12-05' })
    expect(iso(r)).toEqual(CALENDARIO_5)
    expect(cuenta(r, LA_1_30_DEL_6)).toBe(false)
  })
})

describe('tarjetas de regalo', () => {
  const rangoDeLa = (llamada: unknown[]) => {
    const where = (llamada[0] as { where: { createdAt: { gte: Date; lte: Date } } }).where
    return { from: where.createdAt.gte, to: where.createdAt.lte }
  }

  beforeEach(() => {
    db.giftCardActivity.groupBy = jest.fn().mockResolvedValue([])
    db.giftCard.aggregate = jest.fn().mockResolvedValue({ _sum: { balance: null }, _count: { _all: 0 } })
    db.payment.count = jest.fn().mockResolvedValue(0)
    db.payment.findMany = jest.fn().mockResolvedValue([])
    db.payment.groupBy = jest.fn().mockResolvedValue([])
  })

  it('con la marca, el Resumen cuenta la venta de la 1:30 del 6 en el 5', async () => {
    await getGiftCardSummary('v1', { from: '2026-12-05', to: '2026-12-05', diaDeNegocio: true })
    const rango = rangoDeLa(db.giftCardActivity.groupBy.mock.calls[0])
    expect(iso(rango)).toEqual(NEGOCIO_5)
    expect(cuenta(rango, LA_1_30_DEL_6)).toBe(true)
  })

  it('sin la marca, el Resumen del «5 dic» de calendario da lo de hoy', async () => {
    await getGiftCardSummary('v1', { from: '2026-12-05', to: '2026-12-05' })
    const rango = rangoDeLa(db.giftCardActivity.groupBy.mock.calls[0])
    expect(iso(rango)).toEqual(CALENDARIO_5)
    expect(cuenta(rango, LA_1_30_DEL_6)).toBe(false)
  })

  it('el mismo canje sale el 5 en el Resumen y el 6 en los pendientes contables (siguen en calendario)', async () => {
    await getGiftCardSummary('v1', { from: '2026-12-05', to: '2026-12-05', diaDeNegocio: true })
    await listPendingAccountingReview('v1', { from: '2026-12-05', to: '2026-12-05' })
    const resumen = rangoDeLa(db.giftCardActivity.groupBy.mock.calls[0])
    const pendientes = rangoDeLa(db.payment.count.mock.calls[0])
    expect(cuenta(resumen, LA_1_30_DEL_6)).toBe(true) // el canje de la 1:30 del 6 es del 5…
    expect(iso(pendientes)).toEqual(CALENDARIO_5)
    expect(cuenta(pendientes, LA_1_30_DEL_6)).toBe(false) // …y para el contador (calendario) es del 6
  })

  it('la antigüedad de saldos sigue en calendario: el corte «5 dic» termina a las 23:59:59.999 de CDMX', async () => {
    db.$queryRaw = jest.fn().mockResolvedValue([])
    const r = await getGiftCardLiabilityAging('v1', '2026-12-05')
    expect(r.at).toBe('2026-12-05')
    const fin = ((db.$queryRaw.mock.calls[0][0] as { values: unknown[] }).values as unknown[])
      .filter((x): x is Date => x instanceof Date)
      .map(d => d.toISOString())
    expect(fin.length).toBeGreaterThan(0)
    expect(new Set(fin)).toEqual(new Set([CALENDARIO_5.to]))
  })
})

describe('resumen de pedidos de delivery de hoy', () => {
  afterEach(() => jest.useRealTimers())

  it('a la 1:30 a. m. «hoy» todavía es el día de negocio de ayer: cuenta desde las 4:00 del 5', async () => {
    jest.useFakeTimers({ now: LA_1_30_DEL_6, doNotFake: ['nextTick', 'setImmediate'] })
    db.order.groupBy.mockResolvedValue([])
    await getDeliveryDailySummary('v1')
    expect(db.order.groupBy.mock.calls[0][0].where.createdAt).toEqual({ gte: new Date(NEGOCIO_5.from) })
  })

  it('a las 10:00 a. m. «hoy» es el día de calendario: cuenta desde las 4:00 del 6', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-06T16:00:00.000Z'), doNotFake: ['nextTick', 'setImmediate'] })
    db.order.groupBy.mockResolvedValue([])
    await getDeliveryDailySummary('v1')
    expect(db.order.groupBy.mock.calls[0][0].where.createdAt).toEqual({ gte: new Date('2026-12-06T10:00:00.000Z') })
  })
})
