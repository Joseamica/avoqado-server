/**
 * Filtro «Con productos anulados» (`withVoids`, hz:e9a77248:A): el controlador lo convierte UNA vez (`aBooleanoWithVoids`) y lo manda
 * igual al listado, al resumen y al GET viejo de exporte. Sin el parámetro (o con uno raro) el filtro no existe.
 */
jest.mock('@/services/dashboard/order.dashboard.service', () => ({
  ...jest.requireActual('@/services/dashboard/order.dashboard.service'),
  getOrders: jest.fn().mockResolvedValue({ data: [], meta: { total: 0, page: 1, pageSize: 10, pageCount: 0 } }),
  countOrdersForExport: jest.fn().mockResolvedValue(0),
  fetchOrdersForExport: jest.fn().mockResolvedValue([]),
}))
jest.mock('@/services/dashboard/orderSummary.dashboard.service', () => ({
  getOrdersSummary: jest.fn().mockResolvedValue({ groups: [], filteredGroups: [], total: 0, filteredTotal: 0 }),
}))

import { countOrdersForExport, getOrders } from '@/services/dashboard/order.dashboard.service'
import { getOrdersSummary } from '@/services/dashboard/orderSummary.dashboard.service'
import {
  exportOrdersData,
  getOrdersData,
  getOrdersSummary as getOrdersSummaryData,
} from '@/controllers/dashboard/order.dashboard.controller'

const res = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn(), setHeader: jest.fn(), send: jest.fn() }) as any
const pedir = (query: Record<string, unknown>) => ({ params: { venueId: 'venue-1' }, query, authContext: { userId: 'u1' } }) as any

beforeEach(() => jest.clearAllMocks())

describe.each([['1'], ['true']])('controlador de órdenes · withVoids=%s', valor => {
  it('listado: llega como true a los filtros del servicio', async () => {
    await getOrdersData(pedir({ withVoids: valor }), res(), jest.fn())
    expect((getOrders as jest.Mock).mock.calls[0][3]).toMatchObject({ withVoids: true })
  })
  it('resumen: llega como true a los filtros del servicio', async () => {
    await getOrdersSummaryData(pedir({ withVoids: valor }), res(), jest.fn())
    expect((getOrdersSummary as jest.Mock).mock.calls[0][1]).toMatchObject({ withVoids: true })
  })
  it('GET viejo de exporte: llega como true al conteo', async () => {
    await exportOrdersData(pedir({ withVoids: valor, format: 'csv' }), res(), jest.fn())
    expect((countOrdersForExport as jest.Mock).mock.calls[0][1]).toMatchObject({ withVoids: true })
  })
})

describe('controlador de órdenes · sin withVoids', () => {
  it.each([[{}], [{ withVoids: 'x' }], [{ withVoids: 'false' }]])(
    '%p: el filtro no existe en el listado, el resumen ni el exporte',
    async query => {
      await getOrdersData(pedir(query), res(), jest.fn())
      await getOrdersSummaryData(pedir(query), res(), jest.fn())
      await exportOrdersData(pedir({ ...query, format: 'csv' }), res(), jest.fn())
      expect((getOrders as jest.Mock).mock.calls[0][3].withVoids).toBeUndefined()
      expect((getOrdersSummary as jest.Mock).mock.calls[0][1].withVoids).toBeUndefined()
      expect((countOrdersForExport as jest.Mock).mock.calls[0][1].withVoids).toBeUndefined()
    },
  )
})
