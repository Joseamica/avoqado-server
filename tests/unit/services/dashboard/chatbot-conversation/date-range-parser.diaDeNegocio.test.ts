/**
 * D6 (hz:117e7d39:D6, 3-dic-2026) — un rango pedido con palabras en el asistente del panel («del 4 de diciembre al 5 de diciembre»;
 * el parser pide el mes en los dos lados) se lee en la zona del NEGOCIO, nunca con la de CDMX fija, y con el corte de las 4:00 sólo
 * cuando la lectura es de ventas o dinero (las mismas lecturas que pasan `HORA_DE_CORTE` a `getVenueDateRange`). Reservas siguen de
 * medianoche a medianoche. Se corre también con `TZ=UTC`:
 *
 *   TZ=UTC npx jest --selectProjects unit --testPathPattern "date-range-parser.diaDeNegocio"
 */
jest.mock('@/services/dashboard/reservation.dashboard.service', () => ({
  getReservationStats: jest.fn().mockResolvedValue({ total: 0 }),
}))

import { prismaMock } from '@tests/__helpers__/setup'
import { parseCustomDateRange } from '@/services/dashboard/chatbot-conversation/date-range-parser'
import { SharedQueryService } from '@/services/dashboard/shared-query.service'

const A_LA_UNA_Y_MEDIA = new Date('2026-12-06T07:30:00.000Z') // dom 6-dic, 1:30 a. m. en la CDMX
const iso = ({ from, to }: { from: Date; to: Date }) => [from.toISOString(), to.toISOString()]
const delCuatroAlCinco = (pregunta: string) => {
  const rango = parseCustomDateRange(pregunta, A_LA_UNA_Y_MEDIA)
  if (!rango || typeof rango === 'string') throw new Error('Se esperaba un rango de días')
  return rango
}
const enLaZona = (timezone: string) => {
  prismaMock.venue.findUnique.mockResolvedValue({ timezone, currency: 'MXN' })
  prismaMock.payment.aggregate.mockResolvedValue({ _sum: { amount: null }, _count: 0 })
  prismaMock.order.aggregate.mockResolvedValue({ _count: 0 })
}

beforeEach(() => {
  jest.useFakeTimers({ now: A_LA_UNA_Y_MEDIA, doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] })
})
afterEach(() => jest.useRealTimers())

it('el parser guarda los días que se pidieron, tal cual', () => {
  expect(delCuatroAlCinco('cuanto vendi del 4 de diciembre al 5 de diciembre').dias).toEqual({ desde: '2026-12-04', hasta: '2026-12-05' })
})

it('🔴 ventas «del 4 de diciembre al 5 de diciembre» en CDMX: del 4 a las 4:00 a. m. al 6 a las 3:59:59.999 a. m.', async () => {
  enLaZona('America/Mexico_City')
  const ventas = await SharedQueryService.getSalesForPeriod(
    'venue-1',
    delCuatroAlCinco('cuanto vendi del 4 de diciembre al 5 de diciembre'),
  )
  expect(iso(ventas.dateRange)).toEqual(['2026-12-04T10:00:00.000Z', '2026-12-06T09:59:59.999Z'])
})

it('🔴 ventas «del 4 de diciembre al 5 de diciembre» en Tijuana: en SU zona, no la de CDMX', async () => {
  enLaZona('America/Tijuana')
  const ventas = await SharedQueryService.getSalesForPeriod(
    'venue-1',
    delCuatroAlCinco('cuanto vendi del 4 de diciembre al 5 de diciembre'),
  )
  expect(iso(ventas.dateRange)).toEqual(['2026-12-04T12:00:00.000Z', '2026-12-06T11:59:59.999Z'])
})

it('reservas «del 4 de diciembre al 5 de diciembre» siguen de medianoche a medianoche, en la zona del negocio', async () => {
  enLaZona('America/Mexico_City')
  const cdmx = await SharedQueryService.getReservationSummary('venue-1', delCuatroAlCinco('reservas del 4 de diciembre al 5 de diciembre'))
  expect(iso(cdmx.dateRange)).toEqual(['2026-12-04T06:00:00.000Z', '2026-12-06T05:59:59.999Z'])
  enLaZona('America/Tijuana')
  const tijuana = await SharedQueryService.getReservationSummary(
    'venue-1',
    delCuatroAlCinco('reservas del 4 de diciembre al 5 de diciembre'),
  )
  expect(iso(tijuana.dateRange)).toEqual(['2026-12-04T08:00:00.000Z', '2026-12-06T07:59:59.999Z'])
})

it('un rango de instantes exactos (sin días pedidos, p. ej. el del panel) se usa tal cual', async () => {
  enLaZona('America/Tijuana')
  const exacto = { from: new Date('2026-12-04T15:00:00.000Z'), to: new Date('2026-12-04T18:00:00.000Z') }
  const ventas = await SharedQueryService.getSalesForPeriod('venue-1', exacto)
  expect(iso(ventas.dateRange)).toEqual(['2026-12-04T15:00:00.000Z', '2026-12-04T18:00:00.000Z'])
})
