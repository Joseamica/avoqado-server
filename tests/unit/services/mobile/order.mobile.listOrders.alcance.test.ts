/**
 * «Ver el historial de ventas de todo el equipo» (`orders:read-all`): sin el permiso, «Pedidos» del POS trae lo que aún debe de
 * todos y, del historial, sólo lo propio. El alcance va en el MISMO `AND` que la búsqueda por folio, así que buscar el folio
 * de una cuenta pagada ajena no la saca. El conteo usa el mismo `where`.
 */
import { prismaMock } from '../../../__helpers__/setup'
import { listOrders } from '@/services/mobile/order.mobile.service'
import { whereOrdenesVisibles } from '@/services/shared/alcanceDeHistorial'
import { filtroPorFolio } from '@/services/shared/filtroPorFolio'

const PROPIO = { todo: false as const, staffId: 'cstaffaaaaaaaaaaaaaaaaaaa' }

beforeEach(() => {
  jest.clearAllMocks()
  ;(prismaMock.$transaction as jest.Mock).mockImplementation(async (ops: any) => (Array.isArray(ops) ? Promise.all(ops) : ops(prismaMock)))
  prismaMock.order.findMany.mockResolvedValue([])
  prismaMock.order.count.mockResolvedValue(0)
})

const whereDeLaLista = () => (prismaMock.order.findMany as jest.Mock).mock.calls[0][0].where

describe('«Pedidos» del POS con el historial recortado', () => {
  it.each([
    ['por omisión', {}],
    ['buscando por folio (una pagada ajena no sale)', { search: '1042' }],
    ['filtrando por estado', { status: 'COMPLETED' }],
  ])('%s: el alcance va en el AND y el conteo usa el mismo where', async (_caso, extra) => {
    await listOrders('venue-1', { page: 1, pageSize: 20, alcance: PROPIO, ...extra })
    const where = whereDeLaLista()
    expect(where.AND).toEqual(expect.arrayContaining([whereOrdenesVisibles(PROPIO)]))
    if ('search' in extra) expect(where.AND).toEqual(expect.arrayContaining([filtroPorFolio(extra.search as string)]))
    expect((prismaMock.order.count as jest.Mock).mock.calls[0][0].where).toBe(where)
  })

  it('con el permiso, la lista es la de hoy (sin alcance)', async () => {
    await listOrders('venue-1', { page: 1, pageSize: 20, search: '1042', alcance: { todo: true } })
    const conPermiso = whereDeLaLista()
    jest.clearAllMocks()
    prismaMock.order.findMany.mockResolvedValue([])
    prismaMock.order.count.mockResolvedValue(0)
    await listOrders('venue-1', { page: 1, pageSize: 20, search: '1042' })
    expect(conPermiso).toEqual(whereDeLaLista())
  })
})
