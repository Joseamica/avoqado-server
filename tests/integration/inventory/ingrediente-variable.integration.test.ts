/**
 * hz:e8fc64b1:D5: un ingrediente que un extra puede sustituir («Ingrediente Variable») se guarda por todos los caminos que escriben
 * renglones de receta. Pasa por el mismo esquema que la ruta, que era lo que tiraba los campos. Contra Postgres REAL.
 */
import {
  AddRecipeLineSchema,
  CreateProductWithInventorySchema,
  CreateRecipeSchema,
  ProductWizardStep3RecipeSchema,
  UpdateRecipeSchema,
} from '@/schemas/dashboard/inventory.schema'
import { deleteModifierGroup } from '@/services/dashboard/menu.dashboard.service'
import { createProductWithInventory, setupRecipeStep3 } from '@/services/dashboard/productWizard.service'
import { deductStockForRecipe } from '@/services/dashboard/rawMaterial.service'
import {
  addRecipeLine,
  configureVariableIngredient,
  createRecipe,
  getRecipe,
  updateRecipe,
  updateRecipeLine,
} from '@/services/dashboard/recipe.service'
import prisma from '@/utils/prismaClient'
import { Prisma } from '@prisma/client'
import { conProducto, limpiarNegocios, nuevoNegocio } from '../fiscal/exclusionContable.fixtures'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: () => null } }))
jest.setTimeout(120_000)

afterAll(limpiarNegocios)

async function caso() {
  const x = await nuevoNegocio({ contabilidad: false })
  const { productId, categoryId } = await conProducto(x)
  const insumo = async (name: string) =>
    (
      await prisma.rawMaterial.create({
        data: {
          venueId: x.venueId,
          name,
          sku: `${name}-${x.rfc}`,
          category: 'DAIRY',
          unit: 'LITER',
          unitType: 'VOLUME',
          currentStock: 5,
          minimumStock: 1,
          reorderPoint: 2,
          costPerUnit: 20,
          avgCostPerUnit: 20,
        },
      })
    ).id
  const grupo = async (name: string, venueId = x.venueId) => (await prisma.modifierGroup.create({ data: { venueId, name } })).id
  const [leche, cafe, grupoId] = [await insumo('Leche'), await insumo('Café'), await grupo('Tipo de leche')]
  const params = { venueId: x.venueId, productId }
  const variable = { rawMaterialId: leche, quantity: 0.2, unit: 'LITER', isVariable: true, linkedModifierGroupId: grupoId }
  const fijo = { rawMaterialId: cafe, quantity: 0.1, unit: 'LITER' }
  // Lo que de verdad llega al servicio después de validar la petición.
  const crear = (lines: object[]) =>
    createRecipe(x.venueId, productId, CreateRecipeSchema.parse({ params, body: { portionYield: 1, lines } }).body as any)
  const editar = (body: object) => updateRecipe(x.venueId, productId, UpdateRecipeSchema.parse({ params, body }).body as any)
  const agregar = (body: object) => addRecipeLine(x.venueId, productId, AddRecipeLineSchema.parse({ params, body }).body as any)
  const quedo = async (id = productId) =>
    Object.fromEntries(
      (await getRecipe(x.venueId, id))!.lines.map(l => [l.rawMaterial.name, l.isVariable ? (l.linkedModifierGroup?.name ?? '?') : 'fijo']),
    )
  return { x, insumo, productId, categoryId, params, leche, cafe, grupoId, grupo, variable, fijo, crear, editar, agregar, quedo }
}

describe('Ingrediente variable de una receta', () => {
  it('🔴 crear la receta lo guarda, y al leerla dice con qué grupo', async () => {
    const c = await caso()
    await c.crear([c.variable, c.fijo])
    expect(await c.quedo()).toEqual({ Leche: 'Tipo de leche', Café: 'fijo' })
  })

  it('🔴 agregar un ingrediente a una receta que ya existe lo guarda', async () => {
    const c = await caso()
    await c.crear([c.fijo])
    await c.agregar(c.variable)
    expect(await c.quedo()).toEqual({ Leche: 'Tipo de leche', Café: 'fijo' })
  })

  it('🔴 la ventana del producto lo guarda: al crear la receta de uno que ya existe y al dar de alta', async () => {
    const c = await caso()
    const paso3 = { portionYield: 1, ingredients: [c.variable, c.fijo] }
    await setupRecipeStep3(c.x.venueId, c.productId, ProductWizardStep3RecipeSchema.parse({ params: c.params, body: paso3 }).body as any)
    expect(await c.quedo()).toEqual({ Leche: 'Tipo de leche', Café: 'fijo' })

    const alta = CreateProductWithInventorySchema.parse({
      params: { venueId: c.x.venueId },
      body: {
        product: { name: 'Latte', price: 60, categoryId: c.categoryId },
        inventory: { useInventory: true, inventoryMethod: 'RECIPE' },
        recipe: paso3,
      },
    })
    const { productId } = await createProductWithInventory(
      c.x.venueId,
      alta.body as any,
      {
        type: 'SERVICE',
        servicePrincipalId: 'DEMO_VENUE_SEED',
      } as any,
    )
    expect(await c.quedo(productId)).toEqual({ Leche: 'Tipo de leche', Café: 'fijo' })
  })

  // «Recetas › Editar» del panel viejo reenvía los ingredientes como los leyó al abrir, con «variable» incluido (Codex un envío r1 #2).
  it('🔴 una pestaña vieja que cambia las porciones no apaga ni prende lo que otra persona configuró', async () => {
    const c = await caso()
    const vieja = [{ ...c.variable, isVariable: false, linkedModifierGroupId: null }]
    await c.crear(vieja)
    const { id } = await prisma.recipeLine.findFirstOrThrow({ where: { rawMaterialId: c.leche } })
    await configureVariableIngredient(c.x.venueId, c.productId, id, { isVariable: true, linkedModifierGroupId: c.grupoId })
    await c.editar({ portionYield: 2, lines: vieja })
    expect(await c.quedo()).toEqual({ Leche: 'Tipo de leche' })
    expect((await getRecipe(c.x.venueId, c.productId))!.portionYield).toBe(2)

    const { id: ahora } = await prisma.recipeLine.findFirstOrThrow({ where: { rawMaterialId: c.leche } })
    await configureVariableIngredient(c.x.venueId, c.productId, ahora, { isVariable: false })
    await c.editar({ portionYield: 3, lines: [c.variable, { ...c.fijo, isVariable: true, linkedModifierGroupId: c.grupoId }] })
    expect(await c.quedo()).toEqual({ Leche: 'fijo', Café: 'Tipo de leche' }) // el que llega nuevo sí entra como viene
  })

  it('🔴 quien no manda los campos (panel viejo, asistente) no se los quita a los que ya los tenían', async () => {
    const c = await caso()
    await c.crear([c.variable])
    await c.editar({ lines: [{ rawMaterialId: c.leche, quantity: 0.3, unit: 'LITER' }, c.fijo] })
    expect(await c.quedo()).toEqual({ Leche: 'Tipo de leche', Café: 'fijo' })
  })

  it('prenderlo sin grupo no se guarda y dice qué falta', async () => {
    const c = await caso()
    const sinGrupo = { ...c.variable, linkedModifierGroupId: null }
    const mensaje = 'Elige el grupo de modificadores que puede sustituir a «Leche».'
    await expect(c.crear([sinGrupo])).rejects.toMatchObject({ statusCode: 400, message: mensaje })
    await c.crear([c.fijo])
    await expect(c.agregar(sinGrupo)).rejects.toMatchObject({ statusCode: 400, message: mensaje })
    await expect(c.editar({ lines: [sinGrupo] })).rejects.toMatchObject({ statusCode: 400, message: mensaje })
    expect(await c.quedo()).toEqual({ Café: 'fijo' })
  })

  it('un grupo de otro negocio o archivado no se liga, pero la que ya lo traía se puede volver a guardar (D16)', async () => {
    const c = await caso()
    const otro = await caso()
    await expect(c.crear([{ ...c.variable, linkedModifierGroupId: otro.grupoId }])).rejects.toMatchObject({ statusCode: 404 })
    await c.crear([c.variable])
    await deleteModifierGroup(c.x.venueId, c.grupoId)
    await c.editar({ lines: [{ ...c.variable, quantity: 0.4 }] })
    expect(await c.quedo()).toEqual({ Leche: 'Tipo de leche' })
    await c.editar({ lines: [c.fijo] })
    await expect(c.agregar(c.variable)).rejects.toMatchObject({ statusCode: 404 })
  })

  // Codex r1 #1: los vales de área ya lo hacían así (`areaTicketV7`, `sustituidas`); la venta normal lo descontaba una vez por renglón.
  it('🔴 un extra que sustituye a dos ingredientes se descuenta una sola vez, y ninguno de los dos', async () => {
    const c = await caso()
    const almendra = await c.insumo('Almendra')
    await prisma.stockBatch.createMany({
      data: [c.leche, c.cafe, almendra].map((rawMaterialId, i) => ({
        venueId: c.x.venueId,
        rawMaterialId,
        batchNumber: `L${i}-${c.x.rfc}`,
        initialQuantity: 5,
        remainingQuantity: 5,
        unit: 'LITER' as const,
        costPerUnit: 20,
        receivedDate: new Date(),
      })),
    })
    await c.crear([c.variable, { ...c.fijo, isVariable: true, linkedModifierGroupId: c.grupoId }])
    const extra = {
      quantity: 1,
      modifier: {
        id: 'x',
        name: 'De almendra',
        groupId: c.grupoId,
        inventoryMode: 'SUBSTITUTION',
        rawMaterialId: almendra,
        quantityPerUnit: new Prisma.Decimal(0.25),
        unit: 'LITER',
      },
    }
    await deductStockForRecipe(c.x.venueId, c.productId, 2, 'orden-1', undefined, [extra] as any)
    const saldo = async (id: string) => Number((await prisma.rawMaterial.findUniqueOrThrow({ where: { id } })).currentStock)
    expect([await saldo(almendra), await saldo(c.leche), await saldo(c.cafe)]).toEqual([4.5, 5, 5])
  })

  // Codex r1 #2: lo opcional no se descuenta al vender; con los dos prendidos no se descontaba ni la base ni el sustituto.
  it('🔴 un ingrediente no puede ser opcional y variable a la vez, por ningún camino', async () => {
    const c = await caso()
    const mensaje = '«Leche» no puede ser opcional y variable a la vez: lo opcional no se descuenta al vender.'
    const losDos = { ...c.variable, isOptional: true }
    await expect(c.crear([losDos])).rejects.toMatchObject({ statusCode: 400, message: mensaje })
    await c.crear([c.variable])
    await expect(c.editar({ lines: [losDos] })).rejects.toMatchObject({ statusCode: 400, message: mensaje })
    const { id } = await prisma.recipeLine.findFirstOrThrow({ where: { rawMaterialId: c.leche } })
    await expect(updateRecipeLine(c.x.venueId, c.productId, id, { isOptional: true })).rejects.toMatchObject({ message: mensaje })
    await configureVariableIngredient(c.x.venueId, c.productId, id, { isVariable: false })
    await c.editar({ lines: [{ ...c.fijo, rawMaterialId: c.leche, isOptional: true }] })
    const { id: opcional } = await prisma.recipeLine.findFirstOrThrow({ where: { rawMaterialId: c.leche } })
    await expect(
      configureVariableIngredient(c.x.venueId, c.productId, opcional, { isVariable: true, linkedModifierGroupId: c.grupoId }),
    ).rejects.toMatchObject({ statusCode: 400, message: mensaje })
  })
})
