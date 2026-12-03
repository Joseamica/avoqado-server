/**
 * D6 (3-dic-2026) — el tablero de inventario serializado cuenta «hoy», «7 días» y la gráfica de 14 días en la zona del NEGOCIO, no en
 * la de CDMX ni en la del proceso. Producción corre en UTC; se corre también con `TZ=UTC`:
 *
 *   TZ=UTC npx jest --selectProjects unit --testPathPattern "stockDashboard.zonaDelNegocio"
 *
 * Un negocio en America/Tijuana y otro en America/Cancun ven su día y su semana en SU zona.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { stockDashboardService } from '@/services/stock-dashboard/stockDashboard.service'

const CDMX = 'America/Mexico_City'
const TIJUANA = 'America/Tijuana'
const CANCUN = 'America/Cancun'

const iso = (d: Date) => d.toISOString()

function fijarReloj(now: string) {
  jest.useFakeTimers({
    now: new Date(now),
    doNotFake: [
      'hrtime',
      'nextTick',
      'performance',
      'queueMicrotask',
      'requestAnimationFrame',
      'cancelAnimationFrame',
      'requestIdleCallback',
      'cancelIdleCallback',
      'setImmediate',
      'clearImmediate',
      'setInterval',
      'clearInterval',
      'setTimeout',
      'clearTimeout',
    ],
  })
}

const negocio = (timezone: string | null) => prismaMock.venue.findUnique.mockResolvedValue({ organizationId: null, timezone } as any)

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.serializedItem.count.mockResolvedValue(0)
  prismaMock.itemCategory.findMany.mockResolvedValue([])
})
afterEach(() => {
  jest.useRealTimers()
})

// 16-nov 05:30Z: domingo 15 a las 23:30 en CDMX y 21:30 en Tijuana, pero lunes 16 a las 00:30 en Cancún.
const AHORA = '2026-11-16T05:30:00Z'

describe('getStockMetrics: «vendidas hoy» y «últimos 7 días» desde la medianoche del negocio', () => {
  it.each([
    [CDMX, '2026-11-15T06:00:00.000Z', '2026-11-08T06:00:00.000Z'],
    [TIJUANA, '2026-11-15T08:00:00.000Z', '2026-11-08T08:00:00.000Z'],
    [CANCUN, '2026-11-16T05:00:00.000Z', '2026-11-09T05:00:00.000Z'],
  ])('%s', async (zona, hoy, hace7) => {
    fijarReloj(AHORA)
    negocio(zona)

    await stockDashboardService.getStockMetrics('v1')

    const vendidas = prismaMock.serializedItem.count.mock.calls.map(c => c[0]!.where as any).filter(w => w.status === 'SOLD')
    expect(vendidas.map(w => iso(w.soldAt.gte))).toEqual([hoy, hace7])
  })

  it('una zona inválida o vacía cae en CDMX', async () => {
    fijarReloj(AHORA)
    negocio('No/Existe')
    await stockDashboardService.getStockMetrics('v1')
    const vendidas = prismaMock.serializedItem.count.mock.calls.map(c => c[0]!.where as any).filter(w => w.status === 'SOLD')
    expect(iso(vendidas[0].soldAt.gte)).toBe('2026-11-15T06:00:00.000Z')
  })
})

describe('getCategoryStock: las ventas de 7 días desde la medianoche del negocio', () => {
  it.each([
    [TIJUANA, '2026-11-08T08:00:00.000Z'],
    [CANCUN, '2026-11-09T05:00:00.000Z'],
  ])('%s', async (zona, hace7) => {
    fijarReloj(AHORA)
    negocio(zona)
    prismaMock.itemCategory.findMany.mockResolvedValue([{ id: 'c1', name: 'SIM', color: null, suggestedPrice: null }] as any)
    prismaMock.stockAlertConfig.findMany.mockResolvedValue([])

    await stockDashboardService.getCategoryStock('v1')

    const vendidas = prismaMock.serializedItem.count.mock.calls.map(c => c[0]!.where as any).filter(w => w.status === 'SOLD')
    expect(iso(vendidas[0].soldAt.gte)).toBe(hace7)
  })
})

describe('getStockVsSales: cada día de la gráfica va de medianoche a medianoche del negocio, sin huecos', () => {
  it.each([
    // [zona, último día de la gráfica, su inicio, el inicio del día siguiente]
    [TIJUANA, '2026-11-15', '2026-11-15T08:00:00.000Z', '2026-11-16T08:00:00.000Z'],
    [CANCUN, '2026-11-16', '2026-11-16T05:00:00.000Z', '2026-11-17T05:00:00.000Z'],
  ])('%s: termina en su «hoy»', async (zona, ultimoDia, inicio, siguiente) => {
    fijarReloj(AHORA)
    negocio(zona)

    const puntos = await stockDashboardService.getStockVsSales('v1', 14)

    expect(puntos).toHaveLength(14)
    expect(puntos[13].date).toBe(ultimoDia)
    const ventas = prismaMock.serializedItem.count.mock.calls.map(c => c[0]!.where as any).filter(w => w.status === 'SOLD')
    expect([iso(ventas[13].soldAt.gte), iso(ventas[13].soldAt.lt)]).toEqual([inicio, siguiente])
  })

  it('el día del cambio de horario de Tijuana (1-nov, 25 h) es UN día y los días se tocan sin hueco ni encime', async () => {
    fijarReloj('2026-11-03T20:00:00Z') // martes 3-nov, 12:00 Tijuana
    negocio(TIJUANA)

    const puntos = await stockDashboardService.getStockVsSales('v1', 4)

    expect(puntos.map(p => p.date)).toEqual(['2026-10-31', '2026-11-01', '2026-11-02', '2026-11-03'])
    const rangos = prismaMock.serializedItem.count.mock.calls.map(c => c[0]!.where as any).filter(w => w.status === 'SOLD')
    expect(rangos.map(w => [iso(w.soldAt.gte), iso(w.soldAt.lt)])).toEqual([
      ['2026-10-31T07:00:00.000Z', '2026-11-01T07:00:00.000Z'],
      ['2026-11-01T07:00:00.000Z', '2026-11-02T08:00:00.000Z'], // 25 h: PDT → PST
      ['2026-11-02T08:00:00.000Z', '2026-11-03T08:00:00.000Z'],
      ['2026-11-03T08:00:00.000Z', '2026-11-04T08:00:00.000Z'],
    ])
  })
})
