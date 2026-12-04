/**
 * D6 (hz:117e7d39:D6, 3-dic-2026) — el asistente de texto a SQL (`SharedQueryService`) contesta «hoy» y «ayer» de VENTAS con el día de
 * negocio (de las 4:00 a. m. a 1 ms antes de las 4:00 del día siguiente, en la zona del negocio): a la 1:30 a. m. del domingo, «hoy»
 * todavía es el sábado. Las reservas no se mueven: «reservas de hoy» siguen siendo las del día de calendario. Los periodos que no tienen frontera
 * de día («últimos 7 días» = 7 × 24 h hacia atrás) no cambian. Se corre también con `TZ=UTC` (producción):
 *
 *   TZ=UTC npx jest --selectProjects unit --testPathPattern "shared-query.diaDeNegocio"
 */
jest.mock('@/services/dashboard/reservation.dashboard.service', () => ({
  getReservationStats: jest.fn().mockResolvedValue({ total: 0 }),
}))

import { prismaMock } from '@tests/__helpers__/setup'
import { SharedQueryService } from '@/services/dashboard/shared-query.service'
import { getVenueDateRange } from '@/utils/datetime'
import { HORA_DE_CORTE } from '@/utils/diaDeNegocio'

const CDMX = 'America/Mexico_City'
const A_LA_UNA_Y_MEDIA = new Date('2026-12-06T07:30:00.000Z') // dom 6-dic, 1:30 a. m. en la CDMX
const iso = ({ from, to }: { from: Date; to: Date }) => [from.toISOString(), to.toISOString()]

beforeEach(() => {
  jest.useFakeTimers({ now: A_LA_UNA_Y_MEDIA, doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] })
})
afterEach(() => jest.useRealTimers())

describe('getVenueDateRange con la hora de corte', () => {
  it('🔴 «today» con la hora es el día de negocio del 5 (4:00 a. m. del 5 a 3:59:59.999 del 6); sin ella, el 6 de calendario como siempre', () => {
    expect(iso(getVenueDateRange('today', CDMX, HORA_DE_CORTE))).toEqual(['2026-12-05T10:00:00.000Z', '2026-12-06T09:59:59.999Z'])
    expect(iso(getVenueDateRange('today', CDMX))).toEqual(['2026-12-06T06:00:00.000Z', '2026-12-07T05:59:59.999Z'])
  })

  it('«yesterday» con la hora es el día de negocio anterior (el 4); en Tijuana, con SU zona', () => {
    expect(iso(getVenueDateRange('yesterday', CDMX, HORA_DE_CORTE))).toEqual(['2026-12-04T10:00:00.000Z', '2026-12-05T09:59:59.999Z'])
    // 23:30 del 5 en Tijuana: hoy de negocio es el 5 y ayer el 4, a las 4:00 a. m. de Tijuana (12:00Z).
    expect(iso(getVenueDateRange('yesterday', 'America/Tijuana', HORA_DE_CORTE))).toEqual([
      '2026-12-04T12:00:00.000Z',
      '2026-12-05T11:59:59.999Z',
    ])
  })

  it('los periodos sin frontera de día (7 × 24 h hacia atrás) no cambian con la hora', () => {
    expect(iso(getVenueDateRange('last7days', CDMX, HORA_DE_CORTE))).toEqual(iso(getVenueDateRange('last7days', CDMX)))
  })
})

describe('SharedQueryService: ventas por día de negocio, reservas por día de calendario', () => {
  beforeEach(() => {
    prismaMock.venue.findUnique.mockResolvedValue({ timezone: CDMX, currency: 'MXN' })
    prismaMock.payment.aggregate.mockResolvedValue({ _sum: { amount: null }, _count: 0 })
    prismaMock.order.aggregate.mockResolvedValue({ _count: 0 })
  })

  it('🔴 «¿cuánto vendí hoy?» a la 1:30 a. m. del 6 lee el día de negocio del 5, con el cobro de la 1:30', async () => {
    const ventas = await SharedQueryService.getSalesForPeriod('venue-1', 'today')
    expect(iso(ventas.dateRange)).toEqual(['2026-12-05T10:00:00.000Z', '2026-12-06T09:59:59.999Z'])
  })

  it('«reservas de hoy» a la 1:30 a. m. del 6 siguen siendo las del 6 de calendario', async () => {
    const reservas = await SharedQueryService.getReservationSummary('venue-1', 'today')
    expect(iso(reservas.dateRange)).toEqual(['2026-12-06T06:00:00.000Z', '2026-12-07T05:59:59.999Z'])
  })
})
