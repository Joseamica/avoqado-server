import { ivaDeCompraDe, ivaDeCompraDelProducto } from '@/services/shared/ivaDeCompra'
import type { IvaTratamiento } from '@/services/fiscal/ivaTratamiento'

/** Un cliente de Prisma de mentira que cuenta las consultas. */
function dbFalso(insumos: Array<{ id: string; ivaCompra: string }>, productos: Array<{ id: string; ivaTratamiento: string }>) {
  const rawMaterial = { findMany: jest.fn(async (args: any) => insumos.filter(i => args.where.id.in.includes(i.id))) }
  const product = { findMany: jest.fn(async (args: any) => productos.filter(p => args.where.id.in.includes(p.id))) }
  return { db: { rawMaterial, product } as any, rawMaterial, product }
}

describe('ivaDeCompraDelProducto (spec D8 §5.3)', () => {
  const tabla: Array<[IvaTratamiento, string]> = [
    ['IVA_16', 'IVA_16'],
    ['IVA_0', 'IVA_0'],
    ['EXENTO', 'EXENTO'],
    ['NO_OBJETO', 'EXENTO'],
    ['IVA_8', 'IVA_16'],
    ['BLOQUEADO_03', 'IVA_16'],
    ['BLOQUEADO_04', 'IVA_16'],
  ]
  it.each(tabla)('%s -> %s', (venta, compra) => {
    expect(ivaDeCompraDelProducto(venta)).toBe(compra)
  })
})

describe('ivaDeCompraDe', () => {
  it('insumo IVA_0, producto EXENTO y producto BLOQUEADO_03 -> [IVA_0, EXENTO, IVA_16] con 2 consultas en lote', async () => {
    const { db, rawMaterial, product } = dbFalso(
      [{ id: 'i1', ivaCompra: 'IVA_0' }],
      [
        { id: 'p1', ivaTratamiento: 'EXENTO' },
        { id: 'p2', ivaTratamiento: 'BLOQUEADO_03' },
      ],
    )
    const r = await ivaDeCompraDe(db, 'v1', [{ rawMaterialId: 'i1' }, { productId: 'p1' }, { productId: 'p2' }])
    expect(r).toEqual(['IVA_0', 'EXENTO', 'IVA_16'])
    expect(rawMaterial.findMany).toHaveBeenCalledTimes(1)
    expect(product.findMany).toHaveBeenCalledTimes(1)
    // S6: con tope igual al número de ids únicos (un id, una fila), para el guardia de `findMany` sin tope.
    expect(rawMaterial.findMany.mock.calls[0][0]).toEqual({
      where: { id: { in: ['i1'] }, venueId: 'v1', deletedAt: null },
      select: { id: true, ivaCompra: true },
      take: 1,
    })
    expect(product.findMany.mock.calls[0][0]).toEqual({
      where: { id: { in: ['p1', 'p2'] }, venueId: 'v1', deletedAt: null },
      select: { id: true, ivaTratamiento: true },
      take: 2,
    })
  })

  it('mismo orden que la entrada, un id repetido va una sola vez a la consulta', async () => {
    const { db, rawMaterial } = dbFalso(
      [
        { id: 'a', ivaCompra: 'IVA_16' },
        { id: 'b', ivaCompra: 'EXENTO' },
      ],
      [],
    )
    const r = await ivaDeCompraDe(db, 'v1', [{ rawMaterialId: 'b' }, { rawMaterialId: 'a' }, { rawMaterialId: 'b' }])
    expect(r).toEqual(['EXENTO', 'IVA_16', 'EXENTO'])
    expect(rawMaterial.findMany.mock.calls[0][0].where.id.in).toEqual(['b', 'a'])
    expect(rawMaterial.findMany.mock.calls[0][0].take).toBe(2) // S6: los ids únicos, no los renglones
  })

  it('sin insumos no consulta insumos; sin productos no consulta productos; sin renglones, ninguna', async () => {
    const solo = dbFalso([], [{ id: 'p1', ivaTratamiento: 'IVA_0' }])
    expect(await ivaDeCompraDe(solo.db, 'v1', [{ productId: 'p1' }])).toEqual(['IVA_0'])
    expect(solo.rawMaterial.findMany).not.toHaveBeenCalled()
    const vacio = dbFalso([], [])
    expect(await ivaDeCompraDe(vacio.db, 'v1', [])).toEqual([])
    expect(vacio.rawMaterial.findMany).not.toHaveBeenCalled()
    expect(vacio.product.findMany).not.toHaveBeenCalled()
  })

  it('con insumo y producto a la vez gana el insumo', async () => {
    const { db } = dbFalso([{ id: 'i1', ivaCompra: 'IVA_0' }], [{ id: 'p1', ivaTratamiento: 'IVA_16' }])
    expect(await ivaDeCompraDe(db, 'v1', [{ rawMaterialId: 'i1', productId: 'p1' }])).toEqual(['IVA_0'])
  })

  it('un insumo de otra sucursal (no vuelve en la consulta) -> 404 con el mismo texto de verificarRenglonesDelVenue', async () => {
    const { db } = dbFalso([], [])
    await expect(ivaDeCompraDe(db, 'v1', [{ rawMaterialId: 'ajeno' }])).rejects.toMatchObject({
      statusCode: 404,
      message: 'No se encontraron estos insumos en la sucursal: ajeno',
    })
  })

  it('un producto de otra sucursal -> 404 con el mismo texto', async () => {
    const { db } = dbFalso([], [{ id: 'p1', ivaTratamiento: 'IVA_16' }])
    await expect(ivaDeCompraDe(db, 'v1', [{ productId: 'p1' }, { productId: 'ajeno' }])).rejects.toMatchObject({
      statusCode: 404,
      message: 'No se encontraron estos productos en la sucursal: ajeno',
    })
  })

  it('un renglón sin insumo ni producto -> 400 y no consulta nada', async () => {
    const { db, rawMaterial, product } = dbFalso([], [])
    await expect(ivaDeCompraDe(db, 'v1', [{ rawMaterialId: null, productId: null }])).rejects.toMatchObject({
      statusCode: 400,
      message: 'Cada renglón debe indicar un insumo o un producto.',
    })
    expect(rawMaterial.findMany).not.toHaveBeenCalled()
    expect(product.findMany).not.toHaveBeenCalled()
  })
})
