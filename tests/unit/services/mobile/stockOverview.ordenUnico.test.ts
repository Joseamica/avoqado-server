import { prismaMock } from '../../../__helpers__/setup'
import { getStockOverview } from '@/services/mobile/inventory.mobile.service'

/**
 * hz:7dc9092c:D8 — las apps recorren TODAS las páginas de `stock-overview`. El nombre de un producto se puede repetir,
 * así que ordenar sólo por nombre deja que dos homónimos cambien de lugar entre una página y la siguiente: uno sale dos
 * veces y el otro nunca. El orden lleva el id como desempate único.
 */
describe('getStockOverview: páginas con orden único', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.product.findMany.mockResolvedValue([] as any)
    prismaMock.product.count.mockResolvedValue(230)
  })

  it('P1 ordena por nombre y desempata por id, en la página que se pide', async () => {
    await getStockOverview('venue-1', 2, 100)

    expect(prismaMock.product.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: [{ name: 'asc' }, { id: 'asc' }], skip: 100, take: 100 }),
    )
  })

  it('P2 en orden descendente el desempate también baja', async () => {
    await getStockOverview('venue-1', 1, 50, { sortBy: 'name_desc' })

    expect(prismaMock.product.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: [{ name: 'desc' }, { id: 'desc' }], skip: 0, take: 50 }),
    )
  })

  it('P1 devuelve el total real y cuántas páginas hay, aunque la página venga vacía', async () => {
    const r = await getStockOverview('venue-1', 1, 100)

    expect(r.pagination).toEqual({ page: 1, pageSize: 100, total: 230, totalPages: 3 })
  })
})
