/**
 * hz:99a60f18:D1 (diseño v4 #9): el costo que la tablet sugiere por renglón. Orden: la tarifa vigente de ESE proveedor en la misma
 * unidad y > 0 → el costo del artículo > 0 → vacío. La SQL de la tarifa la prueba la integración de la compra de la tablet.
 */
import { Prisma } from '@prisma/client'
import { costosSugeridosDeCompra } from '@/services/shared/costoSugeridoDeCompra'

const D = (v: number) => new Prisma.Decimal(v)

function db(o: { insumos?: any[]; productos?: any[]; tarifas?: any[] }) {
  return {
    rawMaterial: { findMany: jest.fn().mockResolvedValue(o.insumos ?? []) },
    product: { findMany: jest.fn().mockResolvedValue(o.productos ?? []) },
    $queryRaw: jest.fn().mockResolvedValue(o.tarifas ?? []),
  } as any
}

const insumo = { id: 'rm1', name: 'Harina', unit: 'KILOGRAM', costPerUnit: D(18.5), ivaCompra: 'EXENTO' }
const producto = {
  id: 'p1',
  name: 'Refresco',
  unit: 'UNIT',
  cost: D(12),
  ivaTratamiento: 'IVA_16',
  trackInventory: true,
  inventoryMethod: 'QUANTITY',
  recipe: null,
  inventory: { id: 'inv1' },
}

describe('costosSugeridosDeCompra (hz:99a60f18:D1)', () => {
  it('P1 la tarifa vigente del proveedor gana al costo del insumo', async () => {
    const r = await costosSugeridosDeCompra(
      db({ insumos: [insumo], tarifas: [{ rawMaterialId: 'rm1', pricePerUnit: D(17.25) }] }),
      'v',
      's1',
      ['rm1'],
    )
    expect(r).toEqual([
      {
        id: 'rm1',
        tipo: 'RAW_MATERIAL',
        nombre: 'Harina',
        unidad: 'KILOGRAM',
        costo: 17.25,
        fuente: 'PROVEEDOR',
        ivaCompra: 'EXENTO',
        comprable: true,
        motivo: null,
      },
    ])
  })

  it('P1 sin tarifa, el costo del artículo; un producto traduce su IVA de venta', async () => {
    const r = await costosSugeridosDeCompra(db({ insumos: [insumo], productos: [producto] }), 'v', 's1', ['p1', 'rm1'])
    expect(r.map(x => [x.id, x.costo, x.fuente, x.ivaCompra])).toEqual([
      ['p1', 12, 'ARTICULO', 'IVA_16'],
      ['rm1', 18.5, 'ARTICULO', 'EXENTO'],
    ])
  })

  it('P1 costo en cero o nulo: vacío, sin fuente', async () => {
    const r = await costosSugeridosDeCompra(
      db({ insumos: [{ ...insumo, costPerUnit: D(0) }], productos: [{ ...producto, cost: null }] }),
      'v',
      null,
      ['rm1', 'p1'],
    )
    expect(r.map(x => [x.costo, x.fuente])).toEqual([
      [null, null],
      [null, null],
    ])
  })

  it('P1 sin proveedor no se consulta la tarifa', async () => {
    const d = db({ insumos: [insumo] })
    await costosSugeridosDeCompra(d, 'v', null, ['rm1'])
    expect(d.$queryRaw).not.toHaveBeenCalled()
  })

  it('P1 un producto con receta (método nulo) sale no comprable con su motivo', async () => {
    const r = await costosSugeridosDeCompra(db({ productos: [{ ...producto, inventoryMethod: null, recipe: { id: 'r' } }] }), 'v', null, [
      'p1',
    ])
    expect(r[0]).toMatchObject({ comprable: false, motivo: '"Refresco" se prepara con receta: compra sus insumos, no el producto.' })
  })

  it('P2 un id desconocido se omite y los repetidos salen una vez', async () => {
    const r = await costosSugeridosDeCompra(db({ insumos: [insumo] }), 'v', null, ['rm1', 'nope', 'rm1'])
    expect(r.map(x => x.id)).toEqual(['rm1'])
  })

  it('P2 más de 100 artículos se rechaza con 400', async () => {
    const ids = Array.from({ length: 101 }, (_, i) => `id${i}`)
    await expect(costosSugeridosDeCompra(db({}), 'v', null, ids)).rejects.toMatchObject({
      statusCode: 400,
      message: 'Máximo 100 productos o insumos por consulta.',
    })
  })
})
