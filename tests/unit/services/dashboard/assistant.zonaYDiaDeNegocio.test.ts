/**
 * D6 (3-dic-2026) — el asistente anterior (`POST /assistant/query`) contesta «hoy», «ayer», «últimos 7 días» y «30 días» de ventas
 * con el DÍA DE NEGOCIO (de las 4:00 a. m. a 1 ms antes de las 4:00 del día siguiente) en la zona del negocio, no a medianoche de
 * CDMX. Producción corre en UTC; se corre también con `TZ=UTC`:
 *
 *   TZ=UTC npx jest --selectProjects unit --testPathPattern "assistant.zonaYDiaDeNegocio"
 *
 * Un negocio en America/Tijuana y otro en America/Cancun, con el reloj a una hora donde sus «hoy» son distintos.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import assistant from '@/services/dashboard/assistant.dashboard.service'

const CDMX = 'America/Mexico_City'
const TIJUANA = 'America/Tijuana'
const CANCUN = 'America/Cancun'

const iso = (d: Date) => d.toISOString()
const getSalesData = (venueId: string, timeframe?: string) => (assistant as any).getSalesData(venueId, timeframe)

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

function negocio(timezone: string | null) {
  prismaMock.venue.findUnique.mockResolvedValue({ currency: 'MXN', name: 'Negocio', timezone } as any)
  prismaMock.payment.aggregate.mockResolvedValue({ _sum: { amount: null }, _count: 0 } as any)
}

/** Los cuatro rangos (hoy, ayer, 7 días, 30 días) con que se consultaron los cobros, como [desde, hasta] reales del cobro. */
function rangos() {
  return (prismaMock.payment.aggregate.mock.calls as any[][]).map(c => {
    const r = (c[0]!.where as any).AND[1].OR[0].clientCreatedAt
    return [iso(r.gte), iso(r.lte)]
  })
}

beforeEach(() => {
  jest.clearAllMocks()
})
afterEach(() => {
  jest.useRealTimers()
})

describe('asistente anterior: ventas por día de negocio en la zona del negocio', () => {
  it.each([
    // 16-nov 10:30Z = 02:30 en Tijuana (todavía el día de negocio del 15) · 05:30 en Cancún (ya el del 16) · 04:30 en CDMX (el del 16)
    [TIJUANA, ['2026-11-15T12:00:00.000Z', '2026-11-16T11:59:59.999Z'], ['2026-11-14T12:00:00.000Z', '2026-11-15T11:59:59.999Z']],
    [CANCUN, ['2026-11-16T09:00:00.000Z', '2026-11-17T08:59:59.999Z'], ['2026-11-15T09:00:00.000Z', '2026-11-16T08:59:59.999Z']],
    [CDMX, ['2026-11-16T10:00:00.000Z', '2026-11-17T09:59:59.999Z'], ['2026-11-15T10:00:00.000Z', '2026-11-16T09:59:59.999Z']],
  ])('%s: «hoy» y «ayer» son sus días de 4:00 a. m. a 4:00 a. m.', async (zona, hoy, ayer) => {
    fijarReloj('2026-11-16T10:30:00Z')
    negocio(zona)

    await getSalesData('v1')

    const [rHoy, rAyer] = rangos()
    expect(rHoy).toEqual(hoy)
    expect(rAyer).toEqual(ayer)
  })

  it('«7 días» y «30 días» empiezan a las 4:00 del día de negocio de hace 7 y 30 días y terminan con el de hoy (Cancún)', async () => {
    fijarReloj('2026-11-16T10:30:00Z')
    negocio(CANCUN)

    const r = await getSalesData('v1')

    const [, , semana, mes] = rangos()
    expect(semana).toEqual(['2026-11-09T09:00:00.000Z', '2026-11-17T08:59:59.999Z'])
    expect(mes).toEqual(['2026-10-17T09:00:00.000Z', '2026-11-17T08:59:59.999Z'])
    expect(r.periodo).toEqual({ inicio: '2026-11-09T09:00:00.000Z', fin: '2026-11-17T08:59:59.999Z' })
  })

  it('el timeframe «today» deja el periodo en el día de negocio de hoy', async () => {
    fijarReloj('2026-11-16T10:30:00Z')
    negocio(TIJUANA)

    const r = await getSalesData('v1', 'today')

    expect(r.periodo).toEqual({ inicio: '2026-11-15T12:00:00.000Z', fin: '2026-11-16T11:59:59.999Z' })
  })

  it('una zona inválida o vacía cae en CDMX en vez de tronar', async () => {
    fijarReloj('2026-11-16T10:30:00Z')
    negocio('No/Existe')

    await getSalesData('v1')

    expect(rangos()[0]).toEqual(['2026-11-16T10:00:00.000Z', '2026-11-17T09:59:59.999Z'])
  })

  it('la consulta del negocio pide su zona (una sola lectura del reloj para los cuatro rangos)', async () => {
    fijarReloj('2026-11-16T10:30:00Z')
    negocio(CDMX)

    await getSalesData('v1')

    expect(prismaMock.venue.findUnique.mock.calls[0][0]!.select).toMatchObject({ timezone: true })
  })
})
