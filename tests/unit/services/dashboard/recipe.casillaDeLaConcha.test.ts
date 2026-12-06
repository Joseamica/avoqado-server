/**
 * hz:ddfcd1d0:D4 «la concha con receta», regla 4 del spec: con la casilla «restar también su receta» prendida, la receta no se queda
 * sin ingredientes obligatorios ni se borra. Si se vaciara, la venta dejaría de restar los gramos y la pieza saldría a costo 0: el
 * costo de ventas perdería esa venta en silencio. Sin la casilla, los escritores de recetas se comportan como siempre.
 */
import prisma from '@/utils/prismaClient'
import { deleteRecipe, removeRecipeLine, updateRecipe, updateRecipeLine } from '@/services/dashboard/recipe.service'
import AppError from '@/errors/AppError'
import { Decimal } from '@prisma/client/runtime/library'

jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

jest.mock('@/services/dashboard/recipe-cost-graph-lock', () => ({
  acquireRecipeCostGraphVenueLockV1: jest.fn(),
  lockRecipeCostGraphRowsV1: jest.fn().mockResolvedValue(true),
  lockRecipeCostProductForUpdateV1: jest.fn().mockResolvedValue(true),
  lockRecipeCostRawMaterialsForShareV1: jest.fn().mockImplementation(async (_tx, _venue, ids) => ids),
}))

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    product: { findFirst: jest.fn() },
    recipe: { findFirst: jest.fn(), update: jest.fn(), delete: jest.fn() },
    rawMaterial: { findMany: jest.fn() },
    recipeLine: { update: jest.fn(), delete: jest.fn(), deleteMany: jest.fn() },
    $transaction: jest.fn(),
  },
}))

jest.mock('@/config/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }))

const VENUE = 'venue-panaderia'
const CONCHA = 'product-concha'

const HARINA = {
  id: 'raw-harina',
  venueId: VENUE,
  name: 'Harina',
  costPerUnit: new Decimal('0.02'),
  unit: 'GRAM',
  active: true,
  deletedAt: null,
}

const lineaHarina = {
  id: 'line-harina',
  recipeId: 'recipe-concha',
  rawMaterialId: HARINA.id,
  quantity: new Decimal(45),
  unit: 'GRAM',
  costPerServing: new Decimal('0.9'),
  displayOrder: 0,
  isOptional: false,
  substituteNotes: null,
  rawMaterial: HARINA,
}

function recetaBloqueada(lines: unknown[]) {
  const row = { id: 'recipe-concha', productId: CONCHA, portionYield: 1, totalCost: new Decimal('0.9'), product: { venueId: VENUE }, lines }
  ;(prisma.recipe.findFirst as jest.Mock).mockImplementation(async ({ select }: any) => (select ? { id: row.id } : row))
}

/** Lo que el producto tiene DESPUÉS de las escrituras de la tx (la lectura de la guarda va al final). */
function productoDespues(casilla: boolean, obligatorias: number) {
  ;(prisma.product.findFirst as jest.Mock).mockResolvedValue({
    deductRecipeOnSale: casilla,
    recipe: { lines: Array.from({ length: obligatorias }, (_, i) => ({ id: `l${i}` })) },
  })
}

async function codigoDe(promesa: Promise<unknown>) {
  const error = await promesa.then(
    () => null,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(AppError)
  return { status: (error as AppError).statusCode, code: (error as AppError).code, message: (error as AppError).message }
}

describe('Receta de un producto que resta su receta al venderse (hz:ddfcd1d0:D4)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(prisma.$transaction as jest.Mock).mockImplementation(async callback => callback(prisma))
    ;(prisma.recipe.update as jest.Mock).mockResolvedValue({ id: 'recipe-concha' })
    ;(prisma.recipe.delete as jest.Mock).mockResolvedValue({})
    ;(prisma.recipeLine.update as jest.Mock).mockResolvedValue({ id: 'line-harina' })
    ;(prisma.recipeLine.delete as jest.Mock).mockResolvedValue({})
    ;(prisma.recipeLine.deleteMany as jest.Mock).mockResolvedValue({ count: 1 })
    ;(prisma.rawMaterial.findMany as jest.Mock).mockResolvedValue([HARINA])
    recetaBloqueada([lineaHarina])
  })

  it('quitar el último ingrediente obligatorio con la casilla prendida: 409 en español', async () => {
    productoDespues(true, 0)
    const e = await codigoDe(removeRecipeLine(VENUE, CONCHA, 'line-harina'))
    expect(e.status).toBe(409)
    expect(e.code).toBe('RECIPE_REQUIRED_BY_SALE_DEDUCTION')
    expect(e.message).toMatch(/ingrediente obligatorio/)
  })

  it('volver opcional el último ingrediente obligatorio con la casilla prendida: 409', async () => {
    productoDespues(true, 0)
    const e = await codigoDe(updateRecipeLine(VENUE, CONCHA, 'line-harina', { isOptional: true }))
    expect(e.status).toBe(409)
  })

  it('reemplazar la receta por una sin obligatorios con la casilla prendida: 409', async () => {
    productoDespues(true, 0)
    const e = await codigoDe(
      updateRecipe(VENUE, CONCHA, { lines: [{ rawMaterialId: HARINA.id, quantity: 45, unit: 'GRAM', isOptional: true }] } as any),
    )
    expect(e.status).toBe(409)
  })

  it('borrar la receta con la casilla prendida: 409', async () => {
    productoDespues(true, 0)
    const e = await codigoDe(deleteRecipe(VENUE, CONCHA))
    expect(e.status).toBe(409)
  })

  it('con la casilla, mientras quede un ingrediente obligatorio, se guarda', async () => {
    productoDespues(true, 1)
    await expect(updateRecipeLine(VENUE, CONCHA, 'line-harina', { quantity: 50 })).resolves.toBeDefined()
  })

  // Regresión: sin la casilla, todo como antes (una receta puede quedar vacía o borrarse)
  it.each([
    ['quitar el último ingrediente', () => removeRecipeLine(VENUE, CONCHA, 'line-harina')],
    ['volverlo opcional', () => updateRecipeLine(VENUE, CONCHA, 'line-harina', { isOptional: true })],
    ['borrar la receta', () => deleteRecipe(VENUE, CONCHA)],
  ])('sin la casilla: %s se permite como siempre', async (_n, accion) => {
    productoDespues(false, 0)
    await expect(accion()).resolves.not.toThrow()
  })
})
