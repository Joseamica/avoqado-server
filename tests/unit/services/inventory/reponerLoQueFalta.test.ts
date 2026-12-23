import { anotarRegresoEnTx, enElAlmacen, faltaPorReponerEnTx } from '@/services/inventory/reponerLoQueFalta'

// Codex c1 #3: la receta y la pieza se clasificaban con dos lecturas distintas del producto; un cambio de método entre las dos
// regresaba la prenda por los dos caminos (2 de 1). Se clasifica UNA vez y los dos caminos quedan excluyentes.
describe('anotarRegresoEnTx', () => {
  it('clasifica cada producto una sola vez: la receta va al camino de recetas y su línea nace no elegible', async () => {
    const tx = {
      product: {
        findMany: jest.fn(async () => [
          { id: 'p-receta', trackInventory: true, inventoryMethod: 'RECIPE', inventory: null },
          { id: 'p-pieza', trackInventory: true, inventoryMethod: 'QUANTITY', inventory: { id: 'inv' } },
        ]),
      },
      inventoryPosting: { findUnique: jest.fn(async () => null), create: jest.fn(async () => ({ id: 'posting' })) },
    }
    const regreso = await anotarRegresoEnTx(tx as never, {
      venueId: 'v',
      orderId: 'o',
      refundPaymentId: 'r',
      motivo: 'Devolución: regresa al inventario',
      reponer: [
        { orderItemId: 'i-receta', productId: 'p-receta', cantidad: 1 },
        { orderItemId: 'i-pieza', productId: 'p-pieza', cantidad: 1 },
      ],
      noReponer: [],
    })
    expect(tx.product.findMany).toHaveBeenCalledTimes(1)
    expect(regreso.recetas).toEqual([{ orderItemId: 'i-receta', quantity: 1 }])
    const snapshot = (tx.inventoryPosting.create.mock.calls[0] as any)[0].data.payloadSnapshot
    expect(snapshot.lines).toEqual([
      { orderItemId: 'i-receta', productId: 'p-receta', inventoryMethod: 'RECIPE', eligible: false },
      { orderItemId: 'i-pieza', productId: 'p-pieza', inventoryMethod: 'QUANTITY', eligible: true },
    ])
  })
})

// hz:7bbc2870:D2: una pesada es un renglón de cantidad 1 con sus kilos aparte; lo que regresa se cuenta en kilos, como salió.
describe('por peso', () => {
  const falta = async (item: object, anotado: number[] = []) => {
    const tx = {
      orderItem: { findMany: jest.fn(async () => [{ id: 'i', productId: 'p', ...item }]) },
      exchange: { findFirst: jest.fn(async () => null) },
      inventoryPostingLine: { findMany: jest.fn(async () => anotado.map(n => ({ orderItemId: 'i', expectedQuantityBase: n }))) },
    }
    return (await faltaPorReponerEnTx(tx as never, 'v', 'o')).get('i')
  }

  it('lo que falta de una pesada son sus kilos; de lo demás, sus piezas', async () => {
    expect(await falta({ quantity: 1, weightQuantity: '2.5' })).toMatchObject({ falta: 2.5 })
    expect(await falta({ quantity: 3, weightQuantity: null }, [1])).toMatchObject({ falta: 2 })
  })

  it('de una pesada ya anotada falta lo que no ha vuelto: nada si volvió entera, el resto si una devolución vieja fue a medias', async () => {
    expect(await falta({ quantity: 1, weightQuantity: '2.5' }, [2.5])).toBeUndefined()
    const medio = (await falta({ quantity: 1, weightQuantity: '1' }, [0.5]))!
    expect(medio).toMatchObject({ falta: 0.5 })
    expect(enElAlmacen(0.5, medio)).toBe(0.5)
  })

  it('devolver «1» de una pesada mueve todos sus kilos; de piezas, las pedidas topadas por lo que falta', async () => {
    const kilos = (await falta({ quantity: 1, weightQuantity: '2.5' }))!
    expect([enElAlmacen(1, kilos), enElAlmacen(0, kilos)]).toEqual([2.5, 0])
    const piezas = (await falta({ quantity: 3 }, [1]))!
    expect([enElAlmacen(1, piezas), enElAlmacen(3, piezas)]).toEqual([1, 2])
  })
})
