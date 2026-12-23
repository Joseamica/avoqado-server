/** hz:ffa5d034:D3 — el gerente ve qué impresora no imprime, a partir de la lista completa que manda cada aparato. */
const mockPrisma: any = { kitchenPendingReport: { findMany: jest.fn() }, terminal: { findMany: jest.fn() } }
jest.mock('../../../../src/utils/prismaClient', () => ({ __esModule: true, default: mockPrisma }))

import { getKitchenPendingAlerts } from '../../../../src/services/printing/kitchenPending.service'

const AHORA = new Date('2026-12-22T21:00:00.000Z')
const hace = (min: number) => new Date(AHORA.getTime() - min * 60_000)
const comanda = (orderNumber: string, min: number) => ({
  orderNumber,
  place: 'Mesa 5',
  failedAt: hace(min).toISOString(),
  items: [{ name: 'Taco', quantity: 2 }],
})
const estacion = (station: string, tickets: any[], total = tickets.length) => ({ station, total, cause: 'No contesta', tickets })
const fila = (deviceId: string, stations: any[], reportada = 1, rev = 7n) => ({ deviceId, rev, stations, reportedAt: hace(reportada) })

beforeEach(() => {
  jest.clearAllMocks()
  mockPrisma.terminal.findMany.mockResolvedValue([
    { deviceUid: 'a', name: 'Caja 1' },
    { deviceUid: 'b', name: 'Barra' },
  ])
})
const leer = async (...filas: any[]) => {
  mockPrisma.kitchenPendingReport.findMany.mockResolvedValue(filas)
  return (await getKitchenPendingAlerts('v1', AHORA)).alerts
}

describe('getKitchenPendingAlerts', () => {
  it('dos rondas de la MISMA cuenta salen las dos, en un solo aviso con la hora de la primera', async () => {
    const alerts = await leer(fila('a', [estacion('Cocina', [comanda('12', 30), comanda('12', 5)])]))
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toMatchObject({ station: 'Cocina', total: 2, since: hace(30).toISOString(), stale: false })
    expect(alerts[0].tickets).toHaveLength(2)
  })

  it('dos aparatos con la misma estación son un aviso; otra estación es otro', async () => {
    const alerts = await leer(
      fila('a', [estacion('Cocina', [comanda('1', 5)])]),
      fila('b', [estacion('cocina ', [comanda('2', 20)]), estacion('Barra', [comanda('3', 1)])]),
    )
    expect(alerts.map(a => [a.station, a.total, a.devices.map(d => d.name)])).toEqual([
      ['cocina', 2, ['Caja 1', 'Barra']],
      ['Barra', 1, ['Barra']],
    ])
    expect(alerts[0].since).toBe(hace(20).toISOString())
  })

  it('el total es el real aunque la lista venga recortada', async () => {
    const [a] = await leer(fila('a', [estacion('Cocina', [comanda('1', 5)], 43)]))
    expect(a.total).toBe(43)
  })

  it('un aparato callado más de 10 min ya no afirma: va aparte y marcado', async () => {
    const alerts = await leer(
      fila('a', [estacion('Cocina', [comanda('1', 40)])], 11),
      fila('b', [estacion('Cocina', [comanda('2', 3)])], 9),
    )
    expect(alerts.map(a => [a.stale, a.total])).toEqual([
      [false, 1],
      [true, 1],
    ])
    expect(alerts[1].lastSeenAt).toBe(hace(11).toISOString())
  })

  it('lo de más de 8 h ya no cuenta', async () => {
    expect(await leer(fila('a', [estacion('Cocina', [comanda('1', 481)])], 300))).toEqual([])
    const [a] = await leer(fila('a', [estacion('Cocina', [comanda('1', 481), comanda('2', 10)])]))
    expect(a).toMatchObject({ total: 1, since: hace(10).toISOString() })
  })
})
