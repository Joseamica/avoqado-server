/**
 * hz:2cf27d4c:D3, dirección C: la ventana del producto guarda en UNA petición y UNA transacción el producto, sus existencias y su receta.
 * O queda todo, o nada; y si otra persona cambió lo que se iba a reemplazar, 409 PRODUCT_CHANGED sin escribir. Contra Postgres REAL.
 */
import { EditProductWithInventorySchema, UpdateRecipeSchema } from '@/schemas/dashboard/inventory.schema'
import { logAction } from '@/services/dashboard/activity-log.service'
import { updateProduct } from '@/services/dashboard/product.dashboard.service'
import { adjustInventoryStock } from '@/services/dashboard/productInventory.service'
import { editProductWithInventory, setupSimpleStockStep3, switchInventoryMethod } from '@/services/dashboard/productWizard.service'
import {
  configureVariableIngredient,
  createRecipe,
  deleteRecipe,
  getRecipe,
  removeRecipeLine,
  updateRecipe,
} from '@/services/dashboard/recipe.service'
import prisma from '@/utils/prismaClient'
import { conProducto, limpiarNegocios, nuevoNegocio } from '../fiscal/exclusionContable.fixtures'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: () => null } }))
jest.setTimeout(120_000)
afterAll(limpiarNegocios)

const CAMBIO = { statusCode: 409, code: 'PRODUCT_CHANGED' }
const actor = { type: 'SERVICE' as const, servicePrincipalId: 'DEMO_VENUE_SEED' }

async function caso() {
  const { venueId, rfc } = await nuevoNegocio({ contabilidad: false })
  const { productId } = await conProducto({ venueId, rfc } as any)
  const insumo = async (name: string) =>
    (
      await prisma.rawMaterial.create({
        data: {
          venueId,
          name,
          sku: `${name}-${rfc}`,
          category: 'DAIRY',
          unit: 'KILOGRAM',
          unitType: 'WEIGHT',
          currentStock: 5,
          minimumStock: 1,
          reorderPoint: 2,
          costPerUnit: 200,
          avgCostPerUnit: 200,
        },
      })
    ).id
  const [cafe, azucar] = [await insumo('Café'), await insumo('Azúcar')]
  const linea = (rawMaterialId: string, quantity: number, mas = {}) => ({ rawMaterialId, quantity, unit: 'KILOGRAM', ...mas })
  // Lo que la ventana leyó al abrir, como lo manda.
  const receta = async () => {
    const r = await getRecipe(venueId, productId)
    if (!r) return null
    const { id, portionYield, prepTime, cookTime, notes } = r
    return {
      ...{ id, portionYield, prepTime, cookTime, notes },
      lines: r.lines.map(l => ({
        rawMaterialId: l.rawMaterialId,
        quantity: Number(l.quantity),
        unit: l.unit,
        isOptional: l.isOptional,
        substituteNotes: l.substituteNotes,
        isVariable: l.isVariable,
        linkedModifierGroupId: l.linkedModifierGroupId,
      })),
    }
  }
  const guardar = (product: object, inventory: object, expectedRecipe: unknown, veCostos = true) =>
    editProductWithInventory(
      venueId,
      productId,
      EditProductWithInventorySchema.parse({ params: { venueId, productId }, body: { product, inventory, expectedRecipe } }).body as any,
      actor,
      veCostos,
    )
  const conReceta = async (lines: object[] = [linea(cafe, 0.02)], mas = {}) => {
    await createRecipe(venueId, productId, { portionYield: 1, lines, ...mas } as any)
    await updateProduct(venueId, productId, { trackInventory: true, inventoryMethod: 'RECIPE' }, actor)
  }
  const conPiezas = () => setupSimpleStockStep3(venueId, productId, { initialStock: 7, reorderPoint: 3, costPerUnit: 20 })
  const quedo = async () => {
    const p = await prisma.product.findUniqueOrThrow({
      where: { id: productId },
      include: { inventory: true, recipe: { include: { lines: true } } },
    })
    return {
      producto: [p.name, Number(p.price), p.trackInventory ? p.inventoryMethod : null, p.cost && Number(p.cost)],
      existencias: p.inventory && [Number(p.inventory.currentStock), Number(p.inventory.minimumStock)],
      receta: p.recipe && Object.fromEntries(p.recipe.lines.map(l => [l.rawMaterialId === cafe ? 'Café' : 'Azúcar', Number(l.quantity)])),
    }
  }
  const movimientos = () => prisma.inventoryMovement.count({ where: { inventory: { productId } } })
  return { venueId, productId, cafe, azucar, linea, receta, guardar, conReceta, conPiezas, quedo, movimientos }
}

describe('la ventana del producto guarda todo junto', () => {
  it('🔴 nombre, costo, existencias y mínimo en una; lo que no viaja se queda, con lo que otro cambió', async () => {
    const c = await caso()
    await c.conPiezas()
    await updateProduct(c.venueId, c.productId, { price: 120 }, actor) // otra persona
    await c.guardar(
      { name: 'Latte', cost: 25, expectedInventoryMethod: 'QUANTITY' },
      { method: 'QUANTITY', initialStock: 9, reorderPoint: 4 },
      null,
    )
    expect(await c.quedo()).toEqual({ producto: ['Latte', 120, 'QUANTITY', 25], existencias: [9, 4], receta: null })
    expect(await c.movimientos()).toBe(2)

    await prisma.inventory.updateMany({ where: { productId: c.productId }, data: { currentStock: 6 } }) // se vendieron 3
    await c.guardar({ expectedInventoryMethod: 'QUANTITY' }, { method: 'QUANTITY', reorderPoint: 0 }, null)
    expect(await c.quedo()).toEqual({ producto: ['Latte', 120, 'QUANTITY', 25], existencias: [6, 0], receta: null })
    expect(await c.movimientos()).toBe(2)
  })

  it('🔴 si la receta no se puede guardar, tampoco el nombre ni el cambio de cantidad a receta', async () => {
    const c = await caso()
    const ajeno = await caso()
    await c.conPiezas()
    const antes = await c.quedo()
    const recipe = { portionYield: 1, lines: [c.linea(ajeno.cafe, 0.02)] }
    await expect(
      c.guardar({ name: 'Latte', expectedInventoryMethod: 'QUANTITY' }, { method: 'RECIPE', recipe }, null),
    ).rejects.toMatchObject({
      statusCode: 400,
    })
    expect(await c.quedo()).toEqual(antes)
  })

  it('🔴 si las existencias no se pueden guardar, la receta y el nombre siguen', async () => {
    const c = await caso()
    await c.conReceta()
    const antes = await c.quedo()
    const noCabe = { method: 'QUANTITY', initialStock: 1e13 } // la columna lo rechaza cuando la receta ya se quitó
    await expect(c.guardar({ name: 'Latte', cost: 25, expectedInventoryMethod: 'RECIPE' }, noCabe, await c.receta())).rejects.toThrow()
    expect(await c.quedo()).toEqual(antes)
  })

  it('un producto sin control se prende con sus existencias o con su receta', async () => {
    const c = await caso()
    await c.guardar({ cost: 12, expectedInventoryMethod: null }, { method: 'QUANTITY', initialStock: 3, reorderPoint: 1 }, null)
    expect(await c.quedo()).toEqual({ producto: ['Café', 100, 'QUANTITY', 12], existencias: [3, 1], receta: null })
    const d = await caso()
    const recipe = { portionYield: 2, notes: 'Molido fino', lines: [d.linea(d.cafe, 0.02)] }
    await d.guardar({ expectedInventoryMethod: null }, { method: 'RECIPE', recipe }, null)
    expect((await d.quedo()).producto[2]).toBe('RECIPE')
    expect(await d.receta()).toMatchObject({ portionYield: 2, notes: 'Molido fino', lines: [{ quantity: 0.02 }] })
  })
})

describe('lo que otra persona cambió mientras tanto', () => {
  it('🔴 el café con 0.05: quien vio 0.02 no regresa los ingredientes; quien sólo cambia las notas, sí guarda y no los toca', async () => {
    const c = await caso()
    await c.conReceta()
    const vista = await c.receta()
    await updateRecipe(c.venueId, c.productId, { lines: [c.linea(c.cafe, 0.05)] } as any) // la gerente corrige
    const seen = { expectedInventoryMethod: 'RECIPE' }
    await expect(
      c.guardar(
        { name: 'Latte', ...seen },
        { method: 'RECIPE', recipe: { lines: [c.linea(c.cafe, 0.02), c.linea(c.azucar, 0.01)] } },
        vista,
      ),
    ).rejects.toMatchObject(CAMBIO)
    expect(await c.quedo()).toMatchObject({ producto: ['Café', 100, 'RECIPE', null], receta: { Café: 0.05 } })
    await c.guardar(seen, { method: 'RECIPE', recipe: { notes: 'Con espuma' } }, vista)
    expect(await c.receta()).toMatchObject({ notes: 'Con espuma', lines: [{ quantity: 0.05 }] })
  })

  it('🔴 «variable» que otro prendió en un renglón cuenta como cambio de los ingredientes', async () => {
    const c = await caso()
    await c.conReceta()
    const vista = await c.receta()
    const { id: grupo } = await prisma.modifierGroup.create({ data: { venueId: c.venueId, name: 'Tipo de café' } })
    const { id } = await prisma.recipeLine.findFirstOrThrow({ where: { rawMaterialId: c.cafe } })
    await configureVariableIngredient(c.venueId, c.productId, id, { isVariable: true, linkedModifierGroupId: grupo })
    const lines = [{ ...vista!.lines[0], quantity: 0.03 }]
    await expect(c.guardar({ expectedInventoryMethod: 'RECIPE' }, { method: 'RECIPE', recipe: { lines } }, vista)).rejects.toMatchObject(
      CAMBIO,
    )
    expect((await c.receta())!.lines[0]).toMatchObject({ quantity: 0.02, isVariable: true, linkedModifierGroupId: grupo })
  })

  it('🔴 la ventana sí prende y apaga «variable»: compara lo que vio', async () => {
    const c = await caso()
    const { id: grupo } = await prisma.modifierGroup.create({ data: { venueId: c.venueId, name: 'Tipo de café' } })
    await c.conReceta()
    const como = () =>
      prisma.recipeLine.findFirst({ where: { rawMaterialId: c.cafe }, select: { isVariable: true, linkedModifierGroupId: true } })
    for (const variable of [
      { isVariable: true, linkedModifierGroupId: grupo },
      { isVariable: false, linkedModifierGroupId: null },
    ]) {
      const recipe = { lines: [c.linea(c.cafe, 0.02, variable)] }
      await c.guardar({ expectedInventoryMethod: 'RECIPE' }, { method: 'RECIPE', recipe }, await c.receta())
      expect(await como()).toEqual(variable)
    }
  })

  it('el orden de los renglones, su costo y los decimales no cuentan como cambio', async () => {
    const c = await caso()
    await c.conReceta([c.linea(c.cafe, 0.02), c.linea(c.azucar, 0.1)])
    const vista = (await c.receta())!
    vista.lines.reverse()
    await prisma.recipeLine.updateMany({ where: { recipe: { productId: c.productId } }, data: { costPerServing: 99 } })
    await c.guardar({ expectedInventoryMethod: 'RECIPE' }, { method: 'RECIPE', recipe: { lines: [c.linea(c.azucar, 0.2)] } }, vista)
    expect((await c.quedo()).receta).toEqual({ Azúcar: 0.2 })
  })

  it('🔴 una receta vacía sigue siendo una receta: agregarle un ingrediente conserva sus porciones y notas', async () => {
    const c = await caso()
    await c.conReceta([c.linea(c.cafe, 0.02)], { portionYield: 4, notes: 'Para la jarra' })
    const { id } = await prisma.recipeLine.findFirstOrThrow({ where: { rawMaterialId: c.cafe } })
    await removeRecipeLine(c.venueId, c.productId, id)
    const vista = await c.receta()
    expect(vista).toMatchObject({ lines: [] })
    const inventory = { method: 'RECIPE', recipe: { lines: [c.linea(c.azucar, 0.1)] } }
    await expect(c.guardar({ expectedInventoryMethod: 'RECIPE' }, inventory, null)).rejects.toMatchObject(CAMBIO)
    await c.guardar({ expectedInventoryMethod: 'RECIPE' }, inventory, vista)
    expect(await c.receta()).toMatchObject({ portionYield: 4, notes: 'Para la jarra', lines: [{ quantity: 0.1 }] })
  })

  it('🔴 activar la receta guardada: si otro la quitó, la vació o la rehízo, no se activa', async () => {
    const c = await caso()
    await c.conPiezas()
    await createRecipe(c.venueId, c.productId, { portionYield: 1, lines: [c.linea(c.cafe, 0.02)] } as any)
    const vista = await c.receta()
    const activar = () => c.guardar({ expectedInventoryMethod: 'QUANTITY' }, { method: 'RECIPE', recipe: {} }, vista)
    const { id } = await prisma.recipeLine.findFirstOrThrow({ where: { rawMaterialId: c.cafe } })
    await removeRecipeLine(c.venueId, c.productId, id)
    await expect(activar()).rejects.toMatchObject(CAMBIO)
    await deleteRecipe(c.venueId, c.productId)
    await expect(activar()).rejects.toMatchObject(CAMBIO)
    await createRecipe(c.venueId, c.productId, { portionYield: 1, lines: [c.linea(c.cafe, 0.02)] } as any)
    await expect(activar()).rejects.toMatchObject(CAMBIO)
    expect((await c.quedo()).producto[2]).toBe('QUANTITY')
    await c.guardar({ expectedInventoryMethod: 'QUANTITY' }, { method: 'RECIPE', recipe: {} }, await c.receta())
    expect(await c.quedo()).toMatchObject({ producto: ['Café', 100, 'RECIPE', 20], receta: { Café: 0.02 }, existencias: [7, 3] })
  })

  it('🔴 pasar de receta a cantidad quita la receta que se vio; si otro la corrigió (aunque sean las notas), no', async () => {
    const c = await caso()
    await c.conReceta()
    const vista = await c.receta()
    const pasar = (v: unknown) =>
      c.guardar({ cost: 15, expectedInventoryMethod: 'RECIPE' }, { method: 'QUANTITY', initialStock: 5, reorderPoint: 1 }, v)
    await updateRecipe(c.venueId, c.productId, { notes: 'Doble carga' } as any)
    await expect(pasar(vista)).rejects.toMatchObject(CAMBIO)
    expect(await c.quedo()).toMatchObject({ producto: ['Café', 100, 'RECIPE', null], receta: { Café: 0.02 } })
    await pasar(await c.receta())
    expect(await c.quedo()).toEqual({ producto: ['Café', 100, 'QUANTITY', 15], existencias: [5, 1], receta: null })
  })

  it('🔴 la receta guardada de un producto que NO se llevaba con receta no se borra: la ventana no la enseñó', async () => {
    const c = await caso()
    await createRecipe(c.venueId, c.productId, { portionYield: 1, lines: [c.linea(c.cafe, 0.02)] } as any)
    await c.guardar({ cost: 15, expectedInventoryMethod: null }, { method: 'QUANTITY', initialStock: 5, reorderPoint: 1 }, await c.receta())
    await c.guardar({ expectedInventoryMethod: 'QUANTITY' }, { method: 'QUANTITY', reorderPoint: 2 }, null)
    expect(await c.quedo()).toEqual({ producto: ['Café', 100, 'QUANTITY', 15], existencias: [5, 2], receta: { Café: 0.02 } })
  })

  it('🔴 si otro ya cambió cómo se lleva, o si se vende por kilo, no se guarda nada', async () => {
    const c = await caso()
    await c.conPiezas()
    const antes = await c.quedo()
    await expect(c.guardar({ expectedInventoryMethod: null }, { method: 'QUANTITY', initialStock: 1 }, null)).rejects.toMatchObject(CAMBIO)
    await expect(c.guardar({ expectedInventoryMethod: 'RECIPE' }, { method: 'QUANTITY', initialStock: 1 }, null)).rejects.toMatchObject(
      CAMBIO,
    )
    await expect(
      c.guardar({ expectedInventoryMethod: 'QUANTITY', expectedSoldByWeight: true }, { method: 'QUANTITY', initialStock: 1 }, null),
    ).rejects.toMatchObject(CAMBIO)
    expect(await c.quedo()).toEqual(antes)
  })
})

// «Editar Receta»: eran dos peticiones, y entre una y otra la ventana decía «Receta actualizada» con la cantidad sin guardar (Codex un envío r8 #2 y #4).
describe('«Editar Receta» guarda lo que cambió y la cantidad con el lápiz abierto', () => {
  const conDos = async () => {
    const c = await caso()
    await c.conReceta([c.linea(c.cafe, 0.02), c.linea(c.azucar, 0.01)], { portionYield: 1, notes: 'De la gerente' })
    const editar = async (body: object) =>
      updateRecipe(
        c.venueId,
        c.productId,
        UpdateRecipeSchema.parse({ params: { venueId: c.venueId, productId: c.productId }, body }).body as any,
      )
    const costo = async () => Number((await prisma.recipe.findUniqueOrThrow({ where: { productId: c.productId } })).totalCost)
    return { ...c, editar, costo, kilos: (rawMaterialId: string, quantity: number) => ({ rawMaterialId, unit: 'KILOGRAM', quantity }) }
  }

  it('🔴 las porciones y la cantidad en una, con su costo; los demás ingredientes y las notas no se tocan', async () => {
    const c = await conDos()
    const antes = (await c.receta())!
    jest.mocked(logAction).mockClear()
    await c.editar({ portionYield: 2, lineQuantity: c.kilos(c.cafe, 0.05) })
    expect(await c.receta()).toEqual({ ...antes, portionYield: 2, lines: [{ ...antes.lines[0], quantity: 0.05 }, antes.lines[1]] })
    expect(await c.costo()).toBe(6) // (0.05 + 0.01) kg × $200 ÷ 2 porciones
    // La bitácora dice el costo que quedó, no el de antes de cambiar las porciones (Codex un envío r9 #3).
    const bitacora = jest.mocked(logAction).mock.calls.map(([x]) => x)
    expect(bitacora.map(x => x.action)).toEqual(['RECIPE_LINE_UPDATED', 'RECIPE_UPDATED'])
    expect(bitacora[0].data).toMatchObject({ oldCostPerServing: 4, newCostPerServing: 5 })
  })

  it('🔴 más de tres decimales: el costo es el de la cantidad que queda guardada (Codex un envío r9 #1)', async () => {
    const c = await conDos()
    await c.editar({ lineQuantity: c.kilos(c.cafe, 0.0015) })
    expect((await c.receta())!.lines.map(l => l.quantity)).toEqual([0.002, 0.01])
    expect(await c.costo()).toBe(2.4) // (0.002 + 0.01) kg × $200
  })

  it('🔴 lo que con las porciones nuevas sí cabe, entra; y la lista completa junto con una cantidad suelta, no (Codex un envío r9 #4 y #5)', async () => {
    const c = await conDos()
    await c.editar({ portionYield: 10, lineQuantity: c.kilos(c.cafe, 5000) }) // $1,000,000 entre una porción no cabría
    expect(await c.costo()).toBeCloseTo(100000.2)
    await expect(c.editar({ lines: [c.linea(c.cafe, 0.02)], lineQuantity: c.kilos(c.cafe, 0.05) })).rejects.toThrow()
  })

  it('🔴 sólo la cantidad: queda en la bitácora de cuánto a cuánto', async () => {
    const c = await conDos()
    jest.mocked(logAction).mockClear()
    await c.editar({ lineQuantity: c.kilos(c.azucar, 0.03) })
    expect((await c.receta())!.lines.map(l => l.quantity)).toEqual([0.02, 0.03])
    expect(await c.costo()).toBe(10)
    expect(jest.mocked(logAction).mock.calls.map(([x]) => x)).toEqual([
      expect.objectContaining({
        action: 'RECIPE_LINE_UPDATED',
        data: expect.objectContaining({ ingredient: 'Azúcar', oldQuantity: 0.01, newQuantity: 0.03 }),
      }),
    ])
  })

  it('🔴 si otra persona quitó el ingrediente o lo puso en otra unidad: 409, y tampoco se guardan las porciones', async () => {
    const c = await conDos()
    const antes = await c.receta()
    const cambio = { statusCode: 409, code: 'RECIPE_LINE_CHANGED' }
    await expect(c.editar({ portionYield: 5, lineQuantity: { ...c.kilos(c.cafe, 300), unit: 'GRAM' } })).rejects.toMatchObject(cambio)
    expect(await c.receta()).toEqual(antes)
    await updateRecipe(c.venueId, c.productId, { lines: [c.linea(c.azucar, 0.01)] } as any)
    await expect(c.editar({ portionYield: 5, lineQuantity: c.kilos(c.cafe, 0.05) })).rejects.toMatchObject(cambio)
    expect(await c.receta()).toMatchObject({ portionYield: 1, lines: [{ rawMaterialId: c.azucar }] })
  })

  it('🔴 si la cantidad no se puede guardar, tampoco las porciones', async () => {
    const c = await conDos()
    const antes = await c.receta()
    await expect(c.editar({ portionYield: 5, lineQuantity: c.kilos(c.cafe, 0) })).rejects.toThrow()
    await expect(c.editar({ portionYield: 5, lineQuantity: c.kilos(c.cafe, 1e12) })).rejects.toThrow()
    expect(await c.receta()).toEqual(antes)
  })

  it('🔴 otra persona guardó la receta y le cambió el id a los renglones: la cantidad entra en el suyo', async () => {
    const c = await conDos()
    await updateRecipe(c.venueId, c.productId, { lines: [c.linea(c.cafe, 0.02), c.linea(c.azucar, 0.09)] } as any)
    await c.editar({ lineQuantity: c.kilos(c.cafe, 0.05) })
    expect((await c.receta())!.lines.map(l => l.quantity)).toEqual([0.05, 0.09])
  })
})

describe('dos a la vez, con dos conexiones', () => {
  it('🔴 corregir los ingredientes mientras otro prende «variable»: nunca dos «guardado» con uno perdido', async () => {
    for (let vuelta = 0; vuelta < 8; vuelta++) {
      const c = await caso()
      await c.conReceta()
      const vista = await c.receta()
      const { id: grupo } = await prisma.modifierGroup.create({ data: { venueId: c.venueId, name: 'Tipo de café' } })
      const { id } = await prisma.recipeLine.findFirstOrThrow({ where: { rawMaterialId: c.cafe } })
      const [edicion, activacion] = await Promise.allSettled([
        c.guardar(
          { expectedInventoryMethod: 'RECIPE' },
          { method: 'RECIPE', recipe: { lines: [{ ...vista!.lines[0], quantity: 0.03 }] } },
          vista,
        ),
        configureVariableIngredient(c.venueId, c.productId, id, { isVariable: true, linkedModifierGroupId: grupo }),
      ])
      expect([edicion.status, activacion.status].filter(s => s === 'fulfilled')).toHaveLength(1)
      const [final] = (await c.receta())!.lines
      expect([final.quantity, final.isVariable]).toEqual(edicion.status === 'fulfilled' ? [0.03, false] : [0.02, true])
    }
  })

  it('🔴 guardar la ventana y ajustar con una compra a la vez: las dos entran, sin trabarse', async () => {
    const c = await caso()
    await c.conPiezas()
    for (let vuelta = 1; vuelta <= 3; vuelta++) {
      await Promise.all([
        c.guardar(
          { name: `Café ${vuelta}`, cost: 20, expectedInventoryMethod: 'QUANTITY' },
          { method: 'QUANTITY', reorderPoint: vuelta },
          null,
        ),
        adjustInventoryStock(c.venueId, c.productId, { type: 'PURCHASE', quantity: 1, unitCost: 21 } as any),
      ])
    }
    expect(await c.quedo()).toMatchObject({ existencias: [10, 3] })
    expect((await c.quedo()).producto[0]).toBe('Café 3')
  })
})

describe('quien no ve costos no se lleva una receta que acaba de recibir su primer costo (hz:e255fb63:D1, Codex r3 #2)', () => {
  const GUARDADO = { statusCode: 409, code: 'COSTO_GUARDADO' }
  const aPiezas = [{ expectedInventoryMethod: 'RECIPE' }, { method: 'QUANTITY', initialStock: 4, reorderPoint: 1 }] as const

  it('🔴 por la ventana del producto y por el cambio de método: 409 y la receta sigue; quien los ve, sí', async () => {
    const c = await caso()
    await c.conReceta()
    const vista = await c.receta()
    await expect(c.guardar(...aPiezas, vista, false)).rejects.toMatchObject(GUARDADO)
    await expect(switchInventoryMethod(c.venueId, c.productId, 'QUANTITY', undefined, false)).rejects.toMatchObject(GUARDADO)
    expect(await c.quedo()).toMatchObject({ receta: { Café: 0.02 }, producto: expect.arrayContaining(['RECIPE']) })
    await c.guardar(...aPiezas, vista)
    expect((await c.quedo()).receta).toBeNull()
  })

  it('una receta en $0 se cambia sin la casilla, por los dos caminos', async () => {
    for (const cambiar of [
      async (c: Awaited<ReturnType<typeof caso>>) => c.guardar(...aPiezas, await c.receta(), false),
      (c: Awaited<ReturnType<typeof caso>>) => switchInventoryMethod(c.venueId, c.productId, 'QUANTITY', undefined, false),
    ]) {
      const c = await caso()
      await prisma.rawMaterial.updateMany({ where: { venueId: c.venueId }, data: { costPerUnit: 0, avgCostPerUnit: 0 } })
      await c.conReceta()
      await cambiar(c)
      expect((await c.quedo()).receta).toBeNull()
    }
  })
})
