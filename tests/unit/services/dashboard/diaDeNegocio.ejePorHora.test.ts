/**
 * hz:117e7d39:D6 (diseño §5.2.3, revisión final): con la marca `diaDeNegocio`, «Por hora del día» empieza en el corte: 4, 5, … 23, 0, … 3.
 * Así el panel, «Por artículo», «Por categoría» y el exporte enseñan la madrugada al final de su día, no antes de las 4:00. Sin la
 * marca (el panel viejo, la ruta del POS), de 0 a 23 como siempre. «Por día de la semana» no cambia de orden.
 */
jest.mock('@/services/legacy/qrPayments.legacy.service', () => ({
  ...jest.requireActual('@/services/legacy/qrPayments.legacy.service'),
  forEachLegacyPaymentPage: jest.fn(async () => ({ unavailable: false })),
  getLegacyPeriodMetrics: jest.fn(async () => ({ rows: [], unavailable: false })),
}))

import { getSalesByItem } from '@/services/dashboard/sales-by-item.dashboard.service'
import { getSalesSummary } from '@/services/dashboard/sales-summary.dashboard.service'
import { sumsLegacyQrPayments } from '@/services/legacy/qrPayments.legacy.service'
import { horasDesdeElCorte } from '@/utils/diaDeNegocio'
import { prismaMock } from '@tests/__helpers__/setup'

/** El negocio del puente del QR anterior (el único con cobros QR viejos); la primera prueba confirma que sí es él. */
const NEGOCIO_DEL_QR_ANTERIOR = 'cmisvi38o001fhr2828ygmxi2'
const RANGO = { startDate: '2026-12-05T10:00:00.000Z', endDate: '2026-12-06T09:59:59.999Z', timezone: 'America/Mexico_City' }
const hh = (h: number) => `${String(h).padStart(2, '0')}:00`
const DEL_CORTE = [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 0, 1, 2, 3].map(hh)
const DE_MEDIANOCHE = Array.from({ length: 24 }, (_, h) => hh(h))

/** El mock global no trae todos los modelos: crea el que falte. */
function m(modelo: string, metodo: string, valor: unknown) {
  const p = prismaMock as any
  p[modelo] = p[modelo] ?? {}
  p[modelo][metodo] = p[modelo][metodo] ?? jest.fn()
  p[modelo][metodo].mockResolvedValue(valor)
}

beforeEach(() => {
  ;(prismaMock as any).$queryRawUnsafe = jest.fn().mockResolvedValue([])
  ;(prismaMock as any).$queryRaw = jest.fn().mockResolvedValue([])
  m('payment', 'aggregate', { _sum: { amount: null, tipAmount: null }, _count: 0 })
  m('order', 'aggregate', { _sum: { remainingBalance: null }, _count: 0 })
  m('orderPromotion', 'aggregate', { _sum: { discountCents: null } })
  m('orderItem', 'aggregate', { _sum: { discountAmount: null } })
  m('commissionCalculation', 'aggregate', { _sum: { netCommission: 0 } })
  m('payment', 'count', 0)
  m('payment', 'groupBy', [])
  m('giftCard', 'findFirst', null)
})

it('horasDesdeElCorte: del corte a las 23 y luego de 0 al corte (con 0, de 0 a 23)', () => {
  expect(horasDesdeElCorte().map(hh)).toEqual(DEL_CORTE)
  expect(horasDesdeElCorte(0).map(hh)).toEqual(DE_MEDIANOCHE)
})

describe('Resumen de ventas · «Por hora del día»', () => {
  it('🔴 con la marca, de 04:00 a 03:00; la etiqueta de cada hora no cambia', async () => {
    const r = await getSalesSummary('venue-1', { ...RANGO, reportType: 'hourlySum', diaDeNegocio: true })
    expect(r.byPeriod?.map(p => p.period)).toEqual(DEL_CORTE)
    expect(r.byPeriod?.[0].periodLabel).toBe('4:00 AM')
    expect(r.byPeriod?.[23].periodLabel).toBe('3:00 AM')
  })

  it('regresión: sin la marca, de 00:00 a 23:00 como siempre; «Por día de la semana» no cambia', async () => {
    const r = await getSalesSummary('venue-1', { ...RANGO, reportType: 'hourlySum' })
    expect(r.byPeriod?.map(p => p.period)).toEqual(DE_MEDIANOCHE)
    const semana = await getSalesSummary('venue-1', { ...RANGO, reportType: 'dailySum', diaDeNegocio: true })
    expect(semana.byPeriod?.map(p => p.period)).toEqual(['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'])
  })

  it('🔴 el filtro «QR anterior» también: con la marca, de 04:00 a 03:00; sin ella, de 00:00 a 23:00', async () => {
    expect(sumsLegacyQrPayments(NEGOCIO_DEL_QR_ANTERIOR)).toBe(true)
    const con = await getSalesSummary(NEGOCIO_DEL_QR_ANTERIOR, {
      ...RANGO,
      paymentMethod: 'QR_LEGACY',
      reportType: 'hourlySum',
      diaDeNegocio: true,
    })
    expect(con.byPeriod?.map(p => p.period)).toEqual(DEL_CORTE)
    const sin = await getSalesSummary(NEGOCIO_DEL_QR_ANTERIOR, { ...RANGO, paymentMethod: 'QR_LEGACY', reportType: 'hourlySum' })
    expect(sin.byPeriod?.map(p => p.period)).toEqual(DE_MEDIANOCHE)
  })
})

describe('Ventas por artículo y por categoría · «Por hora del día»', () => {
  it('🔴 con la marca, de 04:00 a 03:00 (la misma lectura sirve a «Por categoría»)', async () => {
    const r = await getSalesByItem('venue-1', { ...RANGO, reportType: 'hourlySum', diaDeNegocio: true })
    expect(r.byPeriod?.map(p => p.period)).toEqual(DEL_CORTE)
    const categorias = await getSalesByItem('venue-1', { ...RANGO, reportType: 'hourlySum', groupBy: 'category', diaDeNegocio: true })
    expect(categorias.byPeriod?.map(p => p.period)).toEqual(DEL_CORTE)
  })

  it('regresión: sin la marca, de 00:00 a 23:00', async () => {
    const r = await getSalesByItem('venue-1', { ...RANGO, reportType: 'hourlySum' })
    expect(r.byPeriod?.map(p => p.period)).toEqual(DE_MEDIANOCHE)
  })
})

// hz:08222a89:D4: `period` es la llave que leen los clientes (en inglés); `periodLabel` es lo que se lee en pantalla.
describe('«Resumen por días»: la etiqueta sale en español y la llave no cambia', () => {
  const SIETE_DIAS = [
    ['sunday', 'Domingo'],
    ['monday', 'Lunes'],
    ['tuesday', 'Martes'],
    ['wednesday', 'Miércoles'],
    ['thursday', 'Jueves'],
    ['friday', 'Viernes'],
    ['saturday', 'Sábado'],
  ]
  const llaveYEtiqueta = (periodos?: Array<{ period: string; periodLabel?: string }>) => periodos?.map(p => [p.period, p.periodLabel])

  it('Resumen de ventas', async () => {
    const r = await getSalesSummary('venue-1', { ...RANGO, reportType: 'dailySum' })
    expect(llaveYEtiqueta(r.byPeriod)).toEqual(SIETE_DIAS)
  })

  it('Ventas por artículo y por categoría', async () => {
    const r = await getSalesByItem('venue-1', { ...RANGO, reportType: 'dailySum' })
    expect(llaveYEtiqueta(r.byPeriod)).toEqual(SIETE_DIAS)
  })
})
