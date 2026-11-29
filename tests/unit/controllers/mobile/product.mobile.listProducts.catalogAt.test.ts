/**
 * Se cobra el precio que vio el cliente, Task 5: el catálogo móvil trae su hora (`catalogAt`) en la RAÍZ de la respuesta.
 * La sella el servidor ANTES de leer los productos (si no, un cambio de precio ocurrido durante la lectura quedaría
 * "antes" del catálogo que la tablet ya trae). Aditivo: `data` queda igual para las apps viejas.
 */
import prisma from '@/utils/prismaClient'
import { listProducts } from '@/controllers/mobile/product.mobile.controller'

const prismaMock = prisma as any

const PRODUCTO = { id: 'p1', name: 'Café', price: 45, trackInventory: false, inventory: null, recipe: null }

/** El cuerpo que sale por la red: con caché o sin ella, el catálogo se manda ya convertido (`res.type('json').send`). */
async function pedir() {
  const res: any = { json: jest.fn(), send: jest.fn(), type: jest.fn() }
  res.type.mockReturnValue(res)
  await listProducts({ params: { venueId: 'v1' } } as any, res, jest.fn())
  return res.json.mock.calls.length ? res.json.mock.calls[0][0] : JSON.parse(res.send.mock.calls[0][0])
}

describe('GET /mobile/venues/:venueId/products — catalogAt', () => {
  beforeEach(() => {
    jest.useFakeTimers()
    jest.setSystemTime(new Date('2026-10-17T18:00:00.000Z'))
  })
  afterEach(() => {
    jest.useRealTimers()
  })

  it('catalogAt es la hora de ANTES del findMany, aunque la lectura tarde 5 s', async () => {
    prismaMock.product.findMany.mockImplementation(async () => {
      jest.setSystemTime(new Date('2026-10-17T18:00:05.000Z')) // la lectura tarda 5 s
      return [PRODUCTO]
    })
    const body = await pedir()
    expect(body.catalogAt).toBe('2026-10-17T18:00:00.000Z')
  })

  it('formato fijo: 24 caracteres, UTC, con milisegundos (iOS lo parsea con fracciones)', async () => {
    jest.setSystemTime(new Date('2026-10-17T18:00:00.007Z'))
    prismaMock.product.findMany.mockResolvedValue([PRODUCTO])
    const { catalogAt } = await pedir()
    expect(catalogAt).toHaveLength(24)
    expect(catalogAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
    expect(catalogAt).toBe('2026-10-17T18:00:00.007Z')
  })

  it('aditivo: success y data quedan idénticos y catalogAt sólo vive en la raíz', async () => {
    prismaMock.product.findMany.mockResolvedValue([PRODUCTO])
    const body = await pedir()
    expect(Object.keys(body).sort()).toEqual(['catalogAt', 'data', 'success'])
    expect(body.success).toBe(true)
    expect(body.data).toHaveLength(1)
    expect(body.data[0]).toEqual(expect.objectContaining({ id: 'p1', name: 'Café', price: 45 }))
    expect(body.data[0]).not.toHaveProperty('catalogAt')
  })
})
