import { Prisma, Recipe, Unit } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import { CreateRecipeDto, UpdateRecipeDto } from '../../schemas/dashboard/inventory.schema'
import { Decimal } from '@prisma/client/runtime/library'
import AppError from '@/errors/AppError'
import { logAction } from './activity-log.service'
import { areUnitsCompatible } from '../../utils/unitConversion'
import {
  calculateRecipeCostV1,
  CANTIDAD_MUY_GRANDE,
  describeRecipeCostErrorV1,
  fitsQuantityColumnV1,
  fitsRecipeCostColumnV1,
  MIN_STORABLE_RECIPE_QUANTITY,
  RecipeCostCalculationError,
  storesAsNonzeroRecipeQuantityV1,
  type RecipeCostLineDescriptionV1,
} from './recipe-cost-calculator'
import {
  acquireRecipeCostGraphVenueLockV1,
  lockRecipeCostGraphRowsV1,
  lockRecipeCostProductForUpdateV1,
  lockRecipeCostRawMaterialsForShareV1,
} from './recipe-cost-graph-lock'
import { getContext } from '@/observability/executionContext'

function calculateRecipeCostForMutationV1(
  input: Parameters<typeof calculateRecipeCostV1>[0],
  describedLines: readonly RecipeCostLineDescriptionV1[] = [],
) {
  try {
    const calculated = calculateRecipeCostV1(input)
    // Una cantidad que cabe por un insumo caro puede dar un costo que no cabe en su columna, y la base contestaba un 500 (hz:090f52b0:D2).
    const linea = calculated.lines.find(line => !fitsRecipeCostColumnV1(line.costPerServing))
    if (linea || !fitsRecipeCostColumnV1(calculated.costPerPortion)) {
      const ingrediente = linea && describedLines.find(line => line.id === linea.id)?.ingredientName
      const sujeto = ingrediente ? `de "${ingrediente}" en la receta` : 'de la receta'
      throw new AppError(
        `El costo ${sujeto} no cabe: el máximo es $999,999.99 por porción. Revisa la cantidad o la unidad.`,
        400,
        true,
        'RECIPE_COST_TOO_LARGE',
      )
    }
    return calculated
  } catch (error) {
    // WHY: Invalid historical graph data is actionable 422 state, never an
    // unexpected 500 leaking calculator internals from a mutation endpoint.
    // The message names the offending ingredient because the dashboard prints
    // it verbatim and the culprit is usually a line the user did not touch.
    if (error instanceof RecipeCostCalculationError) {
      throw new AppError(describeRecipeCostErrorV1(error, describedLines), 422, true, 'RECIPE_COST_INPUT_INVALID', {
        reason: error.code,
        lineId: error.lineId,
      })
    }
    throw error
  }
}

/**
 * Reject a quantity the database would round away to 0 before it is written.
 * Zod already guards the HTTP boundary; this guards every other caller (the
 * chatbot action engine today), so a recipe can never be born uneditable.
 */
function assertRecipeLineQuantitiesAreStorable(lines: ReadonlyArray<{ quantity: number; ingredientName?: string }>): void {
  for (const line of lines) {
    const subject = line.ingredientName ? `de "${line.ingredientName}" ` : ''
    if (!fitsQuantityColumnV1(line.quantity)) {
      throw new AppError(`La cantidad ${subject}${CANTIDAD_MUY_GRANDE}.`, 400, true, 'RECIPE_QUANTITY_TOO_LARGE') // hz:090f52b0:D2
    }
    if (storesAsNonzeroRecipeQuantityV1(line.quantity)) continue
    throw new AppError(
      `La cantidad ${subject}es demasiado pequeña: se guarda con 3 decimales, así que debe ser al menos ${MIN_STORABLE_RECIPE_QUANTITY}.`,
      400,
      true,
      'RECIPE_QUANTITY_TOO_SMALL',
    )
  }
}

/** Line id → ingredient name, so a 422 can name the row the operator must fix. */
function describeRecipeLinesV1(lines: ReadonlyArray<{ id: string; rawMaterial: { name: string } }>): RecipeCostLineDescriptionV1[] {
  return lines.map(line => ({ id: line.id, ingredientName: line.rawMaterial.name }))
}

export async function findAndLockRecipeGraphByProductV1(
  tx: Prisma.TransactionClient,
  venueId: string,
  productId: string,
  additionalRawMaterialIds: readonly string[] = [],
) {
  // WHY: This first post-advisory lookup discovers the row id only; every
  // authoritative field is reread after the fixed Recipe/line/RM lock chain.
  const candidate = await tx.recipe.findFirst({
    where: { productId, product: { venueId } },
    select: { id: true },
  })
  if (!candidate || !(await lockRecipeCostGraphRowsV1(tx, venueId, candidate.id, additionalRawMaterialIds))) return null

  return tx.recipe.findFirst({
    where: { id: candidate.id, productId, product: { venueId } },
    include: {
      product: true,
      lines: { include: { rawMaterial: true }, orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }] },
    },
  })
}

function assertRecipeGraphVenueV1(recipe: { lines: Array<{ rawMaterial: { venueId: string } }> }, venueId: string): void {
  // WHY: A corrupt legacy cross-Venue FK must fail before any foreign cost can
  // be used to persist Recipe or RecipeLine values.
  if (recipe.lines.some(line => line.rawMaterial.venueId !== venueId)) {
    throw new AppError(
      'Esta receta tiene un ingrediente de otra sucursal. Quítalo y elige un insumo de este negocio.',
      422,
      true,
      'RECIPE_COST_INPUT_INVALID',
    )
  }
}

/**
 * Validate every recipe line is dimensionally compatible with its raw material
 * (mass↔mass, volume↔volume) and reject otherwise. Without this guard a user
 * can save "1 LITER of Protein (stored in GRAM)" and break inventory deduction
 * silently. See deductStockForRecipe for the runtime conversion using the same
 * compatibility check.
 */
function assertRecipeLinesUnitsAreValid(
  lines: Array<{ rawMaterialId: string; unit: Unit | string }>,
  rawMaterials: Array<{ id: string; name: string; unit: Unit }>,
): void {
  for (const line of lines) {
    const rm = rawMaterials.find(r => r.id === line.rawMaterialId)
    if (!rm) continue // missing-ingredient error is raised elsewhere
    const lineUnit = line.unit as Unit
    if (lineUnit !== rm.unit && !areUnitsCompatible(lineUnit, rm.unit)) {
      throw new AppError(
        `Recipe line unit ${lineUnit} is incompatible with ingredient "${rm.name}" stored in ${rm.unit}. Use a compatible unit (mass↔mass, volume↔volume).`,
        400,
      )
    }
  }
}

/** Lo opcional no se descuenta al vender: junto con «variable» no se descontaba ni la base ni el sustituto (hz:e8fc64b1:D5). */
function exigirNoOpcionalYVariable(line: { isOptional?: boolean | null; isVariable: boolean }, nombre: string): void {
  if (line.isOptional && line.isVariable)
    throw new AppError(`«${nombre}» no puede ser opcional y variable a la vez: lo opcional no se descuenta al vender.`, 400)
}

/**
 * «Ingrediente variable» de cada renglón, en el mismo orden (hz:e8fc64b1:D5). Quien no manda el dato (panel viejo, asistente, MCP) no se lo
 * quita al renglón que ya lo tenía. Encendido lleva su grupo: sin él nada lo puede sustituir, y el reembolso ya no regresaría el insumo.
 */
async function resolverVariables(
  tx: Prisma.TransactionClient,
  venueId: string,
  lines: Array<{ rawMaterialId: string; isOptional?: boolean; isVariable?: boolean; linkedModifierGroupId?: string | null }>,
  rawMaterials: Array<{ id: string; name: string }>,
  antes: Array<{ rawMaterialId: string; isVariable: boolean; linkedModifierGroupId: string | null }> = [],
): Promise<Array<{ isVariable: boolean; linkedModifierGroupId: string | null }>> {
  const porLigar = new Set<string>()
  const nombreDe = (id: string) => rawMaterials.find(rm => rm.id === id)?.name ?? 'este ingrediente'
  const renglones = lines.map(line => {
    const previo = antes.find(l => l.rawMaterialId === line.rawMaterialId)
    if (line.isVariable === undefined) {
      return { isVariable: previo?.isVariable ?? false, linkedModifierGroupId: previo?.linkedModifierGroupId ?? null }
    }
    if (!line.isVariable) return { isVariable: false, linkedModifierGroupId: null }
    const grupo = line.linkedModifierGroupId ?? null
    // El que ya estaba así se puede volver a guardar igual (D16: su grupo pudo archivarse).
    if (previo?.isVariable && previo.linkedModifierGroupId === grupo) return { isVariable: true, linkedModifierGroupId: grupo }
    if (!grupo) throw new AppError(`Elige el grupo de modificadores que puede sustituir a «${nombreDe(line.rawMaterialId)}».`, 400)
    porLigar.add(grupo)
    return { isVariable: true, linkedModifierGroupId: grupo }
  })
  if (
    porLigar.size > 0 &&
    (await tx.modifierGroup.count({ where: { id: { in: [...porLigar] }, venueId, active: true } })) !== porLigar.size
  ) {
    throw new AppError('El grupo de modificadores que elegiste ya no está disponible. Elige otro.', 404)
  }
  lines.forEach((line, i) => exigirNoOpcionalYVariable({ ...line, ...renglones[i] }, nombreDe(line.rawMaterialId)))
  return renglones
}

/**
 * Get recipe for a product
 */
export async function getRecipe(venueId: string, productId: string) {
  const recipe = await prisma.recipe.findUnique({
    where: { productId },
    include: {
      product: {
        select: {
          id: true,
          name: true,
          price: true,
          venueId: true,
          trackInventory: true,
          inventoryMethod: true,
        },
      },
      lines: {
        include: {
          rawMaterial: true,
          linkedModifierGroup: { select: { id: true, name: true } },
        },
        orderBy: {
          displayOrder: 'asc',
        },
      },
    },
  })

  if (recipe && recipe.product.venueId !== venueId) {
    throw new AppError('Recipe not found', 404)
  }

  return recipe
}

/**
 * Create a new recipe for a product
 */
/**
 * Who is writing this recipe, for the audit trail. The dashboard omits it (the HTTP layer
 * already attributes the request); the MCP passes it so an AI-driven write is told apart
 * from a human one. It rides the RECIPE_CREATED entry this function ALREADY writes instead
 * of adding a second one — two entries for one recipe is a corrupted trail, not a richer one.
 */
export interface RecipeWriteActorV1 {
  staffId?: string
  source?: string
}

export async function createRecipe(venueId: string, productId: string, data: CreateRecipeDto, actor?: RecipeWriteActorV1): Promise<Recipe> {
  const recipe = await prisma.$transaction(tx => createRecipeEnTx(tx, venueId, productId, data))

  logAction({
    venueId,
    action: 'RECIPE_CREATED',
    entity: 'Recipe',
    entityId: recipe.id,
    staffId: actor?.staffId ?? getContext()?.userId,
    data: { productId, productName: recipe.product.name, ...(actor?.source ? { source: actor.source } : {}) },
  })

  return recipe as any
}

/** Crear la receta dentro de la transacción de quien llama. Si ésta ya tomó filas, el candado de recetas tiene que ir ANTES. */
export async function createRecipeEnTx(tx: Prisma.TransactionClient, venueId: string, productId: string, data: CreateRecipeDto) {
  const requestedLineRawMaterialIds = data.lines.map(line => line.rawMaterialId)
  if (new Set(requestedLineRawMaterialIds).size !== requestedLineRawMaterialIds.length) {
    // WHY: RecipeLine is unique by recipe+RM; rejecting duplicates explicitly
    // keeps malformed input at stable 400 instead of surfacing Prisma P2002/500.
    throw new AppError('A recipe cannot contain the same ingredient twice', 400, true, 'RECIPE_DUPLICATE_INGREDIENT')
  }
  await acquireRecipeCostGraphVenueLockV1(tx, venueId)

  // WHY: Product, duplicate Recipe, and RM cost inputs are all reread after
  // the shared Venue lock so cooperating graph writers cannot create phantoms.
  if (!(await lockRecipeCostProductForUpdateV1(tx, venueId, productId))) {
    throw new AppError(`Product with ID ${productId} not found in venue ${venueId}`, 404)
  }
  const product = await tx.product.findFirst({ where: { id: productId, venueId } })
  if (!product) throw new AppError(`Product with ID ${productId} not found in venue ${venueId}`, 404)
  if (await tx.recipe.findUnique({ where: { productId } })) {
    throw new AppError(`Recipe already exists for product ${product.name}`, 400)
  }

  const rawMaterialIds = [...new Set(requestedLineRawMaterialIds)]
  const lockedIds = await lockRecipeCostRawMaterialsForShareV1(tx, venueId, rawMaterialIds)
  const rawMaterials = await tx.rawMaterial.findMany({
    where: { id: { in: lockedIds }, venueId, active: true, deletedAt: null },
  })
  if (rawMaterials.length !== rawMaterialIds.length) {
    const foundIds = rawMaterials.map(rawMaterial => rawMaterial.id)
    const missingIds = rawMaterialIds.filter(id => !foundIds.includes(id))
    throw new AppError(
      'Some ingredients are inactive, deleted, or not found. ' +
        'Please reactivate them or choose alternatives. ' +
        `Missing IDs: ${missingIds.join(', ')}`,
      400,
    )
  }
  assertRecipeLinesUnitsAreValid(data.lines, rawMaterials)
  assertRecipeLineQuantitiesAreStorable(
    data.lines.map(line => ({
      quantity: line.quantity,
      ingredientName: rawMaterials.find(rawMaterial => rawMaterial.id === line.rawMaterialId)?.name,
    })),
  )

  const calculated = calculateRecipeCostForMutationV1(
    {
      portionYield: data.portionYield,
      lines: data.lines.map((line, index) => ({
        id: `new:${index}`,
        quantity: new Decimal(line.quantity),
        unit: line.unit as Unit,
        rawMaterial: rawMaterials.find(rawMaterial => rawMaterial.id === line.rawMaterialId)!,
      })),
    },
    data.lines.map((line, index) => ({
      id: `new:${index}`,
      ingredientName: rawMaterials.find(rawMaterial => rawMaterial.id === line.rawMaterialId)!.name,
    })),
  )
  const costsByIndex = new Map(calculated.lines.map(line => [Number(line.id.slice(4)), line.costPerServing]))
  const variables = await resolverVariables(tx, venueId, data.lines, rawMaterials)

  return tx.recipe.create({
    data: {
      productId,
      portionYield: data.portionYield,
      totalCost: calculated.costPerPortion,
      prepTime: data.prepTime,
      cookTime: data.cookTime,
      notes: data.notes,
      lines: {
        create: data.lines.map((line, index) => ({
          rawMaterialId: line.rawMaterialId,
          quantity: line.quantity,
          unit: line.unit as Unit,
          costPerServing: costsByIndex.get(index)!,
          displayOrder: index,
          isOptional: line.isOptional,
          substituteNotes: line.substituteNotes,
          ...variables[index],
        })),
      },
    },
    include: { lines: { include: { rawMaterial: true } }, product: true },
  })
}

/**
 * Update an existing recipe. `lineQuantity`: la cantidad de un ingrediente junto con lo demás que cambió; entra todo o nada. Va por ingrediente y
 * unidad, no por renglón: guardar la receta en otra computadora le cambia el id a todos, y 300 g no son 300 kg (hz:2cf27d4c:D3).
 */
export async function updateRecipe(venueId: string, productId: string, data: UpdateRecipeDto): Promise<Recipe> {
  const { lineQuantity, ...cambios } = data
  const staffId = getContext()?.userId
  const { recipe, renglon } = await prisma.$transaction(async tx => {
    const renglon =
      lineQuantity &&
      (await updateRecipeLineEnTx(
        tx,
        venueId,
        productId,
        line => line.rawMaterialId === lineQuantity.rawMaterialId && line.unit === lineQuantity.unit,
        { quantity: lineQuantity.quantity },
        cambios.portionYield,
      ))
    if (renglon === null) {
      throw new AppError(
        'No se guardó nada: otra persona quitó ese ingrediente de la receta o le cambió la unidad. Revísalo y vuelve a guardar.',
        409,
        true,
        'RECIPE_LINE_CHANGED',
      )
    }
    return { renglon, recipe: await updateRecipeEnTx(tx, venueId, productId, cambios) }
  })

  if (renglon) registrarRenglon(venueId, productId, renglon, staffId)
  if (!renglon || Object.keys(cambios).length) {
    logAction({ staffId, venueId, action: 'RECIPE_UPDATED', entity: 'Recipe', entityId: recipe.id, data: { productId } })
  }
  return recipe as any
}

/**
 * Editar la receta dentro de la transacción de quien llama (ver `createRecipeEnTx`). `variablesComoVienen`: sólo quien ya comparó los renglones
 * con los que vio la persona. Sin eso, el que ya estaba conserva su «variable»: la pestaña vieja de Recetas reenvía lo que leyó al abrir, y
 * prenderlo o apagarlo tiene su propio botón (`configureVariableIngredient`) (hz:e8fc64b1:D5).
 */
export async function updateRecipeEnTx(
  tx: Prisma.TransactionClient,
  venueId: string,
  productId: string,
  data: UpdateRecipeDto,
  { variablesComoVienen = false } = {},
) {
  if (data.lines) {
    const requestedIds = data.lines.map(line => line.rawMaterialId)
    if (new Set(requestedIds).size !== requestedIds.length) {
      // WHY: Full-line replacement must reject duplicates before delete/create
      // so the old graph survives and no database uniqueness error leaks.
      throw new AppError('A recipe cannot contain the same ingredient twice', 400, true, 'RECIPE_DUPLICATE_INGREDIENT')
    }
  }
  await acquireRecipeCostGraphVenueLockV1(tx, venueId)
  if (data.lines === undefined && data.portionYield === undefined) {
    // WHY: Metadata changes affect readiness/updatedAt, and the locked
    // Product+Recipe tenant relation stays stable through the update.
    const existingRecipe = await findAndLockRecipeGraphByProductV1(tx, venueId, productId)
    if (!existingRecipe) throw new AppError(`Recipe not found for product ${productId}`, 404)
    return tx.recipe.update({
      where: { id: existingRecipe.id },
      data: { prepTime: data.prepTime, cookTime: data.cookTime, notes: data.notes },
      include: { lines: { include: { rawMaterial: true } }, product: true },
    })
  }
  const requestedRawMaterialIds = data.lines ? [...new Set(data.lines.map(line => line.rawMaterialId))] : []
  const existingRecipe = await findAndLockRecipeGraphByProductV1(tx, venueId, productId, requestedRawMaterialIds)
  if (!existingRecipe) throw new AppError(`Recipe not found for product ${productId}`, 404)
  assertRecipeGraphVenueV1(existingRecipe, venueId)

  if (data.lines !== undefined) {
    // WHY: Candidate RMs were locked with the old graph in one sorted set;
    // this post-lock read is the only cost input used by the replacement.
    const rawMaterials = await tx.rawMaterial.findMany({
      where: { id: { in: requestedRawMaterialIds }, venueId, active: true, deletedAt: null },
    })
    if (rawMaterials.length !== requestedRawMaterialIds.length) {
      const foundIds = rawMaterials.map(rawMaterial => rawMaterial.id)
      const missingIds = requestedRawMaterialIds.filter(id => !foundIds.includes(id))
      throw new AppError(
        'Some ingredients are inactive, deleted, or not found. ' +
          'Please reactivate them or choose alternatives. ' +
          `Missing IDs: ${missingIds.join(', ')}`,
        400,
      )
    }
    assertRecipeLinesUnitsAreValid(data.lines, rawMaterials)
    assertRecipeLineQuantitiesAreStorable(
      data.lines.map(line => ({
        quantity: line.quantity,
        ingredientName: rawMaterials.find(rawMaterial => rawMaterial.id === line.rawMaterialId)?.name,
      })),
    )

    const portionYield = data.portionYield ?? existingRecipe.portionYield
    const calculated = calculateRecipeCostForMutationV1(
      {
        portionYield,
        lines: data.lines.map((line, index) => ({
          id: `new:${index}`,
          quantity: new Decimal(line.quantity),
          unit: line.unit as Unit,
          rawMaterial: rawMaterials.find(rawMaterial => rawMaterial.id === line.rawMaterialId)!,
        })),
      },
      data.lines.map((line, index) => ({
        id: `new:${index}`,
        ingredientName: rawMaterials.find(rawMaterial => rawMaterial.id === line.rawMaterialId)!.name,
      })),
    )
    const costsByIndex = new Map(calculated.lines.map(line => [Number(line.id.slice(4)), line.costPerServing]))
    const yaEstaba = new Set(existingRecipe.lines.map(line => line.rawMaterialId))
    const comoSeResuelven = data.lines.map(line =>
      variablesComoVienen || !yaEstaba.has(line.rawMaterialId) ? line : { ...line, isVariable: undefined },
    )
    const variables = await resolverVariables(tx, venueId, comoSeResuelven, rawMaterials, existingRecipe.lines)

    await tx.recipeLine.deleteMany({ where: { recipeId: existingRecipe.id } })
    return tx.recipe.update({
      where: { id: existingRecipe.id },
      data: {
        portionYield: data.portionYield,
        totalCost: calculated.costPerPortion,
        prepTime: data.prepTime,
        cookTime: data.cookTime,
        notes: data.notes,
        lines: {
          create: data.lines.map((line, index) => ({
            rawMaterialId: line.rawMaterialId,
            quantity: line.quantity,
            unit: line.unit as Unit,
            costPerServing: costsByIndex.get(index)!,
            displayOrder: index,
            isOptional: line.isOptional,
            substituteNotes: line.substituteNotes,
            ...variables[index],
          })),
        },
      },
      include: { lines: { include: { rawMaterial: true } }, product: true },
    })
  }

  // WHY: Yield is the denominator for aggregate and line costs; the
  // calculation uses only the graph reread after every row lock.
  const calculated = calculateRecipeCostForMutationV1(
    {
      portionYield: data.portionYield as number,
      lines: existingRecipe.lines,
    },
    describeRecipeLinesV1(existingRecipe.lines),
  )
  for (const line of calculated.lines) {
    await tx.recipeLine.update({ where: { id: line.id }, data: { costPerServing: line.costPerServing } })
  }
  return tx.recipe.update({
    where: { id: existingRecipe.id },
    data: {
      portionYield: data.portionYield,
      totalCost: calculated.costPerPortion,
      prepTime: data.prepTime,
      cookTime: data.cookTime,
      notes: data.notes,
    },
    include: { lines: { include: { rawMaterial: true } }, product: true },
  })
}

/**
 * Delete a recipe
 */
export async function deleteRecipe(venueId: string, productId: string): Promise<void> {
  const recipe = await prisma.$transaction(async tx => {
    await acquireRecipeCostGraphVenueLockV1(tx, venueId)
    const locked = await findAndLockRecipeGraphByProductV1(tx, venueId, productId)
    if (!locked) throw new AppError(`Recipe not found for product ${productId}`, 404)

    // WHY: Deletion participates in the same graph lock so a concurrent line or
    // RM recomputation cannot write a cost into a graph being removed.
    await tx.recipe.delete({ where: { id: locked.id } })
    return locked
  })

  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'RECIPE_DELETED',
    entity: 'Recipe',
    entityId: recipe.id,
    data: { productId },
  })
}

/**
 * Add a single ingredient to a recipe
 */
export async function addRecipeLine(
  venueId: string,
  productId: string,
  data: {
    rawMaterialId: string
    quantity: number
    unit: string
    isOptional?: boolean
    substituteNotes?: string
    isVariable?: boolean
    linkedModifierGroupId?: string | null
  },
) {
  const { recipeLine, rawMaterialName, costPerServing } = await prisma.$transaction(async tx => {
    await acquireRecipeCostGraphVenueLockV1(tx, venueId)
    const recipe = await findAndLockRecipeGraphByProductV1(tx, venueId, productId, [data.rawMaterialId])
    if (!recipe) throw new AppError(`Recipe not found for product ${productId}`, 404)
    assertRecipeGraphVenueV1(recipe, venueId)
    if (recipe.lines.some(line => line.rawMaterialId === data.rawMaterialId)) {
      // WHY: The database enforces one line per RM; a stable 400 preserves the
      // locked graph and never leaks a Prisma uniqueness error.
      throw new AppError('A recipe cannot contain the same ingredient twice', 400, true, 'RECIPE_DUPLICATE_INGREDIENT')
    }

    const rawMaterial = await tx.rawMaterial.findFirst({
      where: { id: data.rawMaterialId, venueId, active: true, deletedAt: null },
    })
    if (!rawMaterial) {
      throw new AppError(`Ingredient is inactive, deleted, or not found. ` + `Please reactivate it or choose an alternative.`, 400)
    }
    assertRecipeLinesUnitsAreValid([{ rawMaterialId: data.rawMaterialId, unit: data.unit }], [rawMaterial])
    assertRecipeLineQuantitiesAreStorable([{ quantity: data.quantity, ingredientName: rawMaterial.name }])

    // WHY: Recomputing the entire locked graph makes add-line atomic even when
    // historical derived columns were already stale before this mutation.
    const calculated = calculateRecipeCostForMutationV1(
      {
        portionYield: recipe.portionYield,
        lines: [
          ...recipe.lines,
          {
            id: 'new-line',
            quantity: new Decimal(data.quantity),
            unit: data.unit as Unit,
            rawMaterial,
          },
        ],
      },
      [...describeRecipeLinesV1(recipe.lines), { id: 'new-line', ingredientName: rawMaterial.name }],
    )
    for (const lineCost of calculated.lines.filter(line => line.id !== 'new-line')) {
      await tx.recipeLine.update({ where: { id: lineCost.id }, data: { costPerServing: lineCost.costPerServing } })
    }
    const nextLineCost = calculated.lines.find(line => line.id === 'new-line')!.costPerServing
    const [variable] = await resolverVariables(tx, venueId, [data], [rawMaterial])
    const created = await tx.recipeLine.create({
      data: {
        recipeId: recipe.id,
        rawMaterialId: data.rawMaterialId,
        quantity: data.quantity,
        unit: data.unit as Unit,
        costPerServing: nextLineCost,
        displayOrder: Math.max(...recipe.lines.map(line => line.displayOrder), -1) + 1,
        isOptional: data.isOptional || false,
        substituteNotes: data.substituteNotes,
        ...variable,
      },
      include: { rawMaterial: true },
    })
    await tx.recipe.update({ where: { id: recipe.id }, data: { totalCost: calculated.costPerPortion } })
    return { recipeLine: created, rawMaterialName: rawMaterial.name, costPerServing: nextLineCost }
  })

  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'RECIPE_LINE_ADDED',
    entity: 'RecipeLine',
    entityId: recipeLine.id,
    data: {
      productId,
      ingredient: rawMaterialName,
      quantity: data.quantity,
      unit: data.unit,
      costPerServing: costPerServing.toNumber(),
    },
  })

  return recipeLine
}

/**
 * Update a single recipe line (inline edit). Recomputes costPerServing using
 * post-fix unit conversion + recipe.totalCost. Validates dimensional unit
 * compatibility before saving.
 */
export async function updateRecipeLine(venueId: string, productId: string, recipeLineId: string, data: CambioDeRenglon, staffId?: string) {
  const mutation = await prisma.$transaction(tx => updateRecipeLineEnTx(tx, venueId, productId, line => line.id === recipeLineId, data))
  if (!mutation) throw new AppError(`Recipe line not found`, 404)
  registrarRenglon(venueId, productId, mutation, staffId)
  return mutation.updatedLine
}

type CambioDeRenglon = { quantity?: number; unit?: string; isOptional?: boolean; substituteNotes?: string | null }

/** `null`: la receta ya no tiene ese renglón. `portionYield`: las porciones, si cambian en la misma petición: el costo sale una vez, con las que quedan. */
async function updateRecipeLineEnTx(
  tx: Prisma.TransactionClient,
  venueId: string,
  productId: string,
  esElRenglon: (line: { id: string; rawMaterialId: string; unit: Unit }) => boolean,
  data: CambioDeRenglon,
  portionYield?: number,
) {
  await acquireRecipeCostGraphVenueLockV1(tx, venueId)
  const recipe = await findAndLockRecipeGraphByProductV1(tx, venueId, productId)
  if (!recipe) throw new AppError(`Recipe not found for product ${productId}`, 404)
  assertRecipeGraphVenueV1(recipe, venueId)

  const line = recipe.lines.find(esElRenglon)
  if (!line) return null
  const recipeLineId = line.id
  const nextUnit = (data.unit ?? line.unit) as Unit
  const nextQuantity = data.quantity ?? line.quantity.toNumber()
  assertRecipeLinesUnitsAreValid([{ rawMaterialId: line.rawMaterialId, unit: nextUnit }], [line.rawMaterial])
  assertRecipeLineQuantitiesAreStorable([{ quantity: nextQuantity, ingredientName: line.rawMaterial.name }])
  if (data.isOptional) exigirNoOpcionalYVariable({ isOptional: true, isVariable: line.isVariable }, line.rawMaterial.name)

  // WHY: The modified input and every untouched line share one post-lock
  // calculation, so aggregate and derived rows commit from the same snapshot.
  const calculated = calculateRecipeCostForMutationV1(
    {
      portionYield: portionYield ?? recipe.portionYield,
      lines: recipe.lines.map(candidate =>
        candidate.id === recipeLineId ? { ...candidate, quantity: new Decimal(nextQuantity), unit: nextUnit } : candidate,
      ),
    },
    describeRecipeLinesV1(recipe.lines),
  )
  let updatedLine: any = null
  for (const lineCost of calculated.lines) {
    if (lineCost.id === recipeLineId) {
      updatedLine = await tx.recipeLine.update({
        where: { id: recipeLineId },
        data: {
          quantity: new Decimal(nextQuantity),
          unit: nextUnit,
          isOptional: data.isOptional ?? line.isOptional,
          substituteNotes: data.substituteNotes !== undefined ? data.substituteNotes : line.substituteNotes,
          costPerServing: lineCost.costPerServing,
        },
        include: { rawMaterial: true },
      })
    } else {
      await tx.recipeLine.update({ where: { id: lineCost.id }, data: { costPerServing: lineCost.costPerServing } })
    }
  }
  await tx.recipe.update({ where: { id: recipe.id }, data: { totalCost: calculated.costPerPortion } })
  return {
    recipeLineId,
    updatedLine,
    ingredientName: line.rawMaterial.name,
    oldQuantity: line.quantity.toNumber(),
    nextQuantity,
    oldUnit: line.unit,
    nextUnit,
    oldCost: (line.costPerServing ?? new Decimal(0)).toNumber(),
    newCost: calculated.lines.find(lineCost => lineCost.id === recipeLineId)!.costPerServing.toNumber(),
  }
}

function registrarRenglon(
  venueId: string,
  productId: string,
  mutation: NonNullable<Awaited<ReturnType<typeof updateRecipeLineEnTx>>>,
  staffId?: string,
) {
  logAction({
    venueId,
    staffId,
    action: 'RECIPE_LINE_UPDATED',
    entity: 'RecipeLine',
    entityId: mutation.recipeLineId,
    data: {
      productId,
      ingredient: mutation.ingredientName,
      oldQuantity: mutation.oldQuantity,
      newQuantity: mutation.nextQuantity,
      oldUnit: mutation.oldUnit,
      newUnit: mutation.nextUnit,
      oldCostPerServing: mutation.oldCost,
      newCostPerServing: mutation.newCost,
    },
  })
}

/**
 * Remove an ingredient from a recipe
 */
export async function removeRecipeLine(venueId: string, productId: string, recipeLineId: string): Promise<void> {
  const removed = await prisma.$transaction(async tx => {
    await acquireRecipeCostGraphVenueLockV1(tx, venueId)
    const recipe = await findAndLockRecipeGraphByProductV1(tx, venueId, productId)
    if (!recipe) throw new AppError(`Recipe not found for product ${productId}`, 404)
    assertRecipeGraphVenueV1(recipe, venueId)

    const line = recipe.lines.find(candidate => candidate.id === recipeLineId)
    if (!line) throw new AppError(`Recipe line not found`, 404)
    const calculated = calculateRecipeCostForMutationV1(
      {
        portionYield: recipe.portionYield,
        lines: recipe.lines.filter(candidate => candidate.id !== recipeLineId),
      },
      describeRecipeLinesV1(recipe.lines),
    )

    // WHY: Empty remaining graphs are valid zero-cost mutations; readiness
    // separately reports EMPTY_LINES without turning this delete into a 500.
    await tx.recipeLine.delete({ where: { id: recipeLineId } })
    for (const lineCost of calculated.lines) {
      await tx.recipeLine.update({ where: { id: lineCost.id }, data: { costPerServing: lineCost.costPerServing } })
    }
    await tx.recipe.update({ where: { id: recipe.id }, data: { totalCost: calculated.costPerPortion } })
    return {
      ingredient: line.rawMaterial.name,
      quantity: line.quantity.toNumber(),
      unit: line.unit,
      costPerServing: line.costPerServing?.toNumber() ?? 0,
    }
  })

  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'RECIPE_LINE_REMOVED',
    entity: 'RecipeLine',
    entityId: recipeLineId,
    data: {
      productId,
      ingredient: removed.ingredient,
      quantity: removed.quantity,
      unit: removed.unit,
      costPerServingRemoved: removed.costPerServing,
    },
  })
}

/**
 * Recalculate recipe cost (useful when ingredient prices change). Updates
 * BOTH Recipe.totalCost and every RecipeLine.costPerServing — the previous
 * version only refreshed the total which left lines stale and showed
 * inconsistent cost breakdowns in the dashboard.
 */
export async function recalculateRecipeCost(recipeId: string): Promise<Recipe> {
  // WHY: This preflight discovers only the Venue lock key. No cost or line
  // value is trusted until Product+Recipe and the graph are locked and reread.
  const preflight = await prisma.recipe.findUnique({
    where: { id: recipeId },
    select: { id: true, product: { select: { venueId: true } } },
  })
  if (!preflight) throw new AppError('Recipe not found', 404)

  const updatedRecipe = await prisma.$transaction(async tx => {
    await acquireRecipeCostGraphVenueLockV1(tx, preflight.product.venueId)
    const locked = await lockRecipeCostGraphRowsV1(tx, preflight.product.venueId, recipeId)
    if (!locked) {
      const live = await tx.recipe.findUnique({ where: { id: recipeId }, select: { product: { select: { venueId: true } } } })
      if (live && live.product.venueId !== preflight.product.venueId) {
        throw new AppError('Recipe venue changed; retry recalculation', 409, true, 'RECIPE_COST_VENUE_CHANGED')
      }
      throw new AppError('Recipe not found', 404)
    }

    const recipe = await tx.recipe.findUnique({
      where: { id: recipeId },
      include: { product: { select: { venueId: true } }, lines: { include: { rawMaterial: true } } },
    })
    if (!recipe) throw new AppError('Recipe not found', 404)
    if (recipe.product.venueId !== preflight.product.venueId) {
      throw new AppError('Recipe venue changed; retry recalculation', 409, true, 'RECIPE_COST_VENUE_CHANGED')
    }
    assertRecipeGraphVenueV1(recipe, preflight.product.venueId)

    // WHY: Legacy mutation and H1 read share this neutral Decimal truth, using
    // only post-lock inputs so totalCost remains cost per portion at commit.
    const calculated = calculateRecipeCostForMutationV1(
      { lines: recipe.lines, portionYield: recipe.portionYield },
      describeRecipeLinesV1(recipe.lines),
    )
    for (const lc of calculated.lines) {
      await tx.recipeLine.update({ where: { id: lc.id }, data: { costPerServing: lc.costPerServing } })
    }
    return tx.recipe.update({
      where: { id: recipeId },
      data: { totalCost: calculated.costPerPortion },
      include: {
        lines: {
          include: {
            rawMaterial: true,
          },
        },
        product: true,
      },
    })
  })

  return updatedRecipe as any
}

/**
 * Configure a recipe line as a variable ingredient
 * Variable ingredients can be substituted by modifier selections
 * ✅ WORLD-CLASS: Toast/Square pattern for modifier-based substitution
 *
 * @param venueId - Venue ID for authorization
 * @param productId - Product ID that owns the recipe
 * @param recipeLineId - Recipe line to configure
 * @param isVariable - Whether this ingredient is variable (can be substituted)
 * @param linkedModifierGroupId - Modifier group that provides substitution options
 */
export async function configureVariableIngredient(
  venueId: string,
  productId: string,
  recipeLineId: string,
  data: {
    isVariable: boolean
    linkedModifierGroupId?: string | null
  },
) {
  // Con los mismos candados que quien reescribe los renglones: suelto, un guardado de la receta podía borrar esta activación ya contestada.
  return prisma.$transaction(async tx => {
    await acquireRecipeCostGraphVenueLockV1(tx, venueId)
    const recipe = await findAndLockRecipeGraphByProductV1(tx, venueId, productId)
    if (!recipe) throw new AppError(`Recipe not found for product ${productId}`, 404)
    const line = recipe.lines.find(l => l.id === recipeLineId)
    if (!line) throw new AppError(`Recipe line not found`, 404)
    const [variable] = await resolverVariables(tx, venueId, [{ ...line, ...data }], [line.rawMaterial], [line])

    return tx.recipeLine.update({
      where: { id: recipeLineId },
      data: variable,
      include: {
        rawMaterial: true,
        linkedModifierGroup: {
          include: {
            modifiers: {
              include: {
                rawMaterial: {
                  select: { id: true, name: true, unit: true, currentStock: true },
                },
              },
            },
          },
        },
      },
    })
  })
}

/**
 * Get recipe with full modifier inventory configuration
 * Returns recipe lines with their linked modifier groups and raw materials
 */
export async function getRecipeWithInventoryConfig(venueId: string, productId: string) {
  const recipe = await prisma.recipe.findUnique({
    where: { productId },
    include: {
      product: {
        select: {
          id: true,
          name: true,
          price: true,
          venueId: true,
        },
      },
      lines: {
        include: {
          rawMaterial: {
            select: { id: true, name: true, unit: true, currentStock: true, costPerUnit: true },
          },
          linkedModifierGroup: {
            include: {
              modifiers: {
                include: {
                  rawMaterial: {
                    select: { id: true, name: true, unit: true, currentStock: true },
                  },
                },
              },
            },
          },
        },
        orderBy: {
          displayOrder: 'asc',
        },
      },
    },
  })

  if (recipe && recipe.product.venueId !== venueId) {
    throw new AppError('Recipe not found', 404)
  }

  return recipe
}
