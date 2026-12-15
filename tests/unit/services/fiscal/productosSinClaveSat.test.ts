// tests/unit/services/fiscal/productosSinClaveSat.test.ts
//
// hz:0f68e878:D1 (opción C, 15-dic): cuántos productos se facturarían con la clave genérica 01010101 «No existe en el catálogo».
// Misma regla que `cfdiPayloadBuilder.resolveItem`: clave del producto ?? clave de su categoría ?? la del giro.

jest.mock('../../../../src/utils/prismaClient', () => {
  const m: any = {
    venue: { findUnique: jest.fn() },
    product: { count: jest.fn(), groupBy: jest.fn(), findMany: jest.fn() },
    menuCategory: { findMany: jest.fn() },
  }
  // La transacción interactiva corre el callback con el mismo cliente (simulado).
  m.$transaction = jest.fn((fn: (tx: unknown) => unknown) => fn(m))
  return { __esModule: true, default: m }
})

import { Prisma } from '@prisma/client'
import prisma from '../../../../src/utils/prismaClient'
import { conteoSinClaveSatPorSucursal, productosSinClaveSat, sugerenciaDelGiro } from '../../../../src/services/fiscal/productosSinClaveSat'
import { sectorSatDefaults } from '../../../../src/services/fiscal/satCatalog'

const venueFindUnique = prisma.venue.findUnique as jest.Mock
const productCount = prisma.product.count as jest.Mock
const productGroupBy = prisma.product.groupBy as jest.Mock
const productFindMany = prisma.product.findMany as jest.Mock
const categoryFindMany = prisma.menuCategory.findMany as jest.Mock
const transaction = (prisma as any).$transaction as jest.Mock

const VENUE = 'cvenue000000000000000000a'
const ACTIVO = { active: true, deletedAt: null }
const EN_SU_FICHA = { satProductKey: '01010101' }
const LA_HEREDAN = [
  { satProductKey: null, category: { defaultSatProductKey: '01010101' } },
  { satProductKey: null, category: { defaultSatProductKey: null }, venue: { type: { notIn: ['RESTAURANT'] } } },
]

beforeEach(() => jest.clearAllMocks())

describe('productosSinClaveSat', () => {
  it('cuenta los que salen con la genérica, separa los que la tienen en su ficha y agrupa por categoría los que la heredan', async () => {
    venueFindUnique.mockResolvedValue({ type: 'CAFE' })
    productCount.mockResolvedValueOnce(12).mockResolvedValueOnce(2)
    productFindMany.mockResolvedValue([
      { id: 'cp1', name: 'Agua' },
      { id: 'cp2', name: 'Vaso' },
    ])
    productGroupBy.mockResolvedValue([
      { categoryId: 'ccat1', _count: { id: 7 } },
      { categoryId: 'ccat2', _count: { id: 3 } },
    ])
    categoryFindMany.mockResolvedValue([
      { id: 'ccat2', name: 'Tés' },
      { id: 'ccat1', name: 'Bebidas calientes' },
    ])

    const r = await productosSinClaveSat(VENUE)

    expect(r.total).toBe(12)
    expect(r.enSuFicha).toEqual({
      total: 2,
      productos: [
        { id: 'cp1', nombre: 'Agua' },
        { id: 'cp2', nombre: 'Vaso' },
      ],
    })
    // En el orden del conteo (más productos primero), no en el de la base.
    expect(r.categorias).toEqual([
      { id: 'ccat1', nombre: 'Bebidas calientes', productos: 7 },
      { id: 'ccat2', nombre: 'Tés', productos: 3 },
    ])
    expect(r.sugerencia).toEqual({ clave: '90101700', descripcion: 'Servicios de cafetería' })

    // Total: la clave que GANA en resolveItem es la genérica (Codex r4 #1): en su ficha, de su categoría, o ninguna y el giro no tiene
    // clave de siempre.
    expect(productCount.mock.calls[0][0].where).toEqual({ venueId: VENUE, ...ACTIVO, OR: [EN_SU_FICHA, ...LA_HEREDAN] })
    // En su ficha (la categoría no los cambia, Codex r5 #1): contados y hasta 5 por nombre.
    expect(productCount.mock.calls[1][0].where).toEqual({ venueId: VENUE, ...ACTIVO, ...EN_SU_FICHA })
    expect(productFindMany.mock.calls[0][0]).toMatchObject({
      where: { venueId: VENUE, ...ACTIVO, ...EN_SU_FICHA },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      take: 5,
    })
    // Las categorías sólo con los que la HEREDAN (ahí se corrige con una clave), acotado y con desempate estable.
    const gb = productGroupBy.mock.calls[0][0]
    expect(gb.where).toEqual({ venueId: VENUE, ...ACTIVO, OR: LA_HEREDAN })
    expect(gb.take).toBe(5)
    expect(gb.orderBy).toEqual([{ _count: { id: 'desc' } }, { categoryId: 'asc' }])
    expect(categoryFindMany.mock.calls[0][0].where).toEqual({ id: { in: ['ccat1', 'ccat2'] }, venueId: VENUE })
    // Todo sobre la misma foto de la base (Codex r5 #2).
    expect(transaction).toHaveBeenCalledTimes(1)
    expect(transaction.mock.calls[0][1]).toEqual({ isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
  })

  it('sin ninguno en su ficha: no busca nombres de productos', async () => {
    venueFindUnique.mockResolvedValue({ type: 'CAFE' })
    productCount.mockResolvedValueOnce(4).mockResolvedValueOnce(0)
    productGroupBy.mockResolvedValue([{ categoryId: 'ccat1', _count: { id: 4 } }])
    categoryFindMany.mockResolvedValue([{ id: 'ccat1', name: 'Café' }])

    const r = await productosSinClaveSat(VENUE)

    expect(r.enSuFicha).toEqual({ total: 0, productos: [] })
    expect(productFindMany).not.toHaveBeenCalled()
  })

  it('todos en su ficha: sin categorías y sin buscar nombres de categorías', async () => {
    venueFindUnique.mockResolvedValue({ type: 'CAFE' })
    productCount.mockResolvedValueOnce(1).mockResolvedValueOnce(1)
    productFindMany.mockResolvedValue([{ id: 'cp1', name: 'Agua' }])
    productGroupBy.mockResolvedValue([])

    const r = await productosSinClaveSat(VENUE)

    expect(r.categorias).toEqual([])
    expect(categoryFindMany).not.toHaveBeenCalled()
  })

  it('sin productos con la genérica: total 0, y no consulta de más', async () => {
    venueFindUnique.mockResolvedValue({ type: 'BAR' })
    productCount.mockResolvedValue(0)

    const r = await productosSinClaveSat(VENUE)

    expect(r).toEqual({
      total: 0,
      enSuFicha: { total: 0, productos: [] },
      categorias: [],
      sugerencia: { clave: '90101502', descripcion: 'Bares' },
    })
    expect(productCount).toHaveBeenCalledTimes(1)
    expect(productGroupBy).not.toHaveBeenCalled()
    expect(categoryFindMany).not.toHaveBeenCalled()
  })

  it('restaurante: el mismo filtro (sus productos sin clave quedan fuera por su giro; la genérica guardada a mano sí cuenta)', async () => {
    venueFindUnique.mockResolvedValue({ type: 'RESTAURANT' })
    productCount.mockResolvedValue(0)

    const r = await productosSinClaveSat(VENUE)

    expect(r.total).toBe(0)
    expect(r.sugerencia).toBeNull()
    expect(productCount.mock.calls[0][0].where.OR[0]).toEqual(EN_SU_FICHA)
    expect(productCount.mock.calls[0][0].where.OR[2].venue).toEqual({ type: { notIn: ['RESTAURANT'] } })
  })

  it('negocio que no existe: 0, sin consultar productos', async () => {
    venueFindUnique.mockResolvedValue(null)
    const r = await productosSinClaveSat(VENUE)
    expect(r).toEqual({ total: 0, enSuFicha: { total: 0, productos: [] }, categorias: [], sugerencia: null })
    expect(productCount).not.toHaveBeenCalled()
  })

  it('tienda: sí cuenta (su clave de siempre es la genérica) y no hay sugerencia por giro', async () => {
    venueFindUnique.mockResolvedValue({ type: 'RETAIL_STORE' })
    productCount.mockResolvedValueOnce(3).mockResolvedValueOnce(0)
    productGroupBy.mockResolvedValue([{ categoryId: 'ccat9', _count: { id: 3 } }])
    categoryFindMany.mockResolvedValue([{ id: 'ccat9', name: 'Ropa' }])

    const r = await productosSinClaveSat(VENUE)

    expect(r.total).toBe(3)
    expect(r.sugerencia).toBeNull()
  })
})

describe('conteoSinClaveSatPorSucursal (MCP, varias sucursales)', () => {
  it('UNA consulta agrupada por sucursal, con el mismo filtro', async () => {
    productGroupBy.mockResolvedValue([{ venueId: 'cv1', _count: { id: 7 } }])

    const m = await conteoSinClaveSatPorSucursal(['cv1', 'cv2'])

    expect(m.get('cv1')).toBe(7)
    expect(m.get('cv2')).toBeUndefined()
    expect(productGroupBy).toHaveBeenCalledTimes(1)
    const arg = productGroupBy.mock.calls[0][0]
    expect(arg.by).toEqual(['venueId'])
    expect(arg.where.venueId).toEqual({ in: ['cv1', 'cv2'] })
    expect(arg.where.OR).toHaveLength(3)
  })

  it('sin sucursales no consulta', async () => {
    expect((await conteoSinClaveSatPorSucursal([])).size).toBe(0)
    expect(productGroupBy).not.toHaveBeenCalled()
  })
})

describe('sugerenciaDelGiro', () => {
  it.each([
    ['CAFE', '90101700'],
    ['BAR', '90101502'],
    ['NIGHTCLUB', '90101502'],
    ['FAST_FOOD', '90101503'],
    ['FOOD_TRUCK', '90101504'],
    ['CATERING', '90101603'],
    ['CLOUD_KITCHEN', '90101800'],
    ['HOTEL_RESTAURANT', '90101500'],
  ] as const)('%s sugiere %s', (giro, clave) => {
    expect(sugerenciaDelGiro(giro)?.clave).toBe(clave)
  })

  it.each(['RETAIL_STORE', 'BAKERY', 'SALON', 'OTHER', 'RESTAURANT'] as const)('%s no sugiere nada', giro => {
    expect(sugerenciaDelGiro(giro)).toBeNull()
  })
})

describe('regresión: la clave al facturar NO cambia (sin clave automática por giro)', () => {
  it.each(['CAFE', 'BAR', 'FAST_FOOD', 'FOOD_TRUCK', 'BAKERY', 'OTHER'] as const)('%s sigue con 01010101/H87', giro => {
    expect(sectorSatDefaults(giro)).toEqual({ productKey: '01010101', unitKey: 'H87' })
  })
  it('restaurante sigue con 90101500/E48', () => {
    expect(sectorSatDefaults('RESTAURANT')).toEqual({ productKey: '90101500', unitKey: 'E48' })
  })
})
