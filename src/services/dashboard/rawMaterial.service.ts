import { RawMaterial, RawMaterialMovementType, Prisma, Unit, UnitType, ModifierInventoryMode } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import logger from '../../config/logger'
import prisma from '../../utils/prismaClient'
import AppError, { BadRequestError, NotFoundError } from '../../errors/AppError'
import { COSTO_MAYOR_A_CERO, CreateRawMaterialDto, UpdateRawMaterialDto, AdjustStockDto } from '../../schemas/dashboard/inventory.schema'
import {
  corregirLoQueHayEnTx,
  CorreccionDeLoQueHay,
  crearLoteEnTx,
  createStockBatch,
  deductStockFIFO,
  deductStockFIFOInTx,
  INSUMO_NO_ENCONTRADO,
  leerSaldoConCandado,
} from './fifoBatch.service'
import { valorDelRegreso, type RegresoDeReembolso } from '../inventory/costoDelRegreso'
import { wasteHistoryFields } from './productInventory.service'
import { withDeadlockRetry, withSerializableRetry } from '../../utils/serializableRetry'
import { sendLowStockAlertNotification } from './notification.service'
import { logAction } from './activity-log.service'
import { etiquetaDelEstadoDeLaOrden } from '../shared/etiquetasDeCompra'
import { tarifaVigente } from './supplier.service'
import { areUnitsCompatible, convertUnit } from '../../utils/unitConversion'
import { TEMPERATURA_NO_ES_UNIDAD_DE_INSUMO, esUnidadDeTemperatura } from '../shared/renglonDeCompra'
import {
  calculateRecipeCostV1,
  describeRecipeCostErrorV1,
  paraElAlmacen,
  porPorcion,
  RecipeCostCalculationError,
} from './recipe-cost-calculator'
import { acquireRecipeCostGraphVenueLockV1, lockRecipeCostGraphsForRawMaterialUpdateV1 } from './recipe-cost-graph-lock'
import type { PostingFence } from '../inventory/postingFence'
import { DECIMALES_DEL_COSTO_POR_UNIDAD } from '../inventory/decimalesDelCosto'
import { anotarAjusteAMano } from '../inventory/esOtroAjuste'
import { exigirLoQueSeVio } from '../inventory/loQueSeVio'
import { centavos } from '../inventory/importeDelLote'
import { modoDeLotesEnTx, repetirSiCambioElModo } from '../inventory/modoDeLotes'
import { TOPE_DEL_IMPORTE_A_CENTAVOS, cantidadDelInventario, rechazarSiExcedeLaPrecision } from '../inventory/precisionDelInventario'
import { claseDeLaVenta, creditoDeVentaNueva, guardarCreditoDelRegreso, ventaDelReembolso } from '../inventory/regresoConImporte'
import { getContext } from '@/observability/executionContext'
import type { Revisar } from '@/utils/ensayar'

function calculateRawMaterialRecipeCostV1(
  input: Parameters<typeof calculateRecipeCostV1>[0],
  recipe: { productName: string; lines: ReadonlyArray<{ id: string; rawMaterial: { name: string } }> },
) {
  try {
    return calculateRecipeCostV1(input)
  } catch (error) {
    // WHY: A cost edit must roll back cleanly when historical Recipe inputs are
    // invalid; exposing a stable 422 avoids committing a partially fresh graph.
    // The blocking recipe belongs to a DIFFERENT product than the one being
    // edited, so the message must name it or the operator cannot find it.
    if (error instanceof RecipeCostCalculationError) {
      const detail = describeRecipeCostErrorV1(
        error,
        recipe.lines.map(line => ({ id: line.id, ingredientName: line.rawMaterial.name })),
      )
      throw new AppError(
        `No se pudo guardar el ingrediente porque afecta a la receta de "${recipe.productName}". ${detail}`,
        422,
        true,
        'RECIPE_COST_INPUT_INVALID',
        { reason: error.code, lineId: error.lineId },
      )
    }
    throw error
  }
}

/**
 * Convert a quantity to a raw material's storage unit. Recipes and modifiers can
 * declare their own unit (e.g. "0.062 KILOGRAM" of a protein stored in GRAM);
 * deductStockFIFO expects the value already in rawMaterial.unit, so callers must
 * normalize first or stock will diverge by a factor of 1000.
 *
 * Throws BadRequestError if the units are dimensionally incompatible (mass vs
 * volume) — that's a misconfigured recipe, not something to silently coerce.
 */
function toRawMaterialUnit(quantity: Decimal | number, fromUnit: Unit, rawMaterial: { id: string; name: string; unit: Unit }): number {
  if (fromUnit === rawMaterial.unit) {
    return new Decimal(quantity).toNumber()
  }
  if (!areUnitsCompatible(fromUnit, rawMaterial.unit)) {
    throw new BadRequestError(
      `Recipe/modifier unit ${fromUnit} is incompatible with raw material "${rawMaterial.name}" stored in ${rawMaterial.unit}`,
    )
  }
  return convertUnit(quantity, fromUnit, rawMaterial.unit).toNumber()
}

/**
 * Helper function to get UnitType from Unit
 */
export function getUnitType(unit: Unit): UnitType {
  const unitStr = unit as string

  const weightUnits = ['GRAM', 'KILOGRAM', 'MILLIGRAM', 'POUND', 'OUNCE', 'TON'] as const
  const volumeUnits = ['MILLILITER', 'LITER', 'GALLON', 'QUART', 'PINT', 'CUP', 'FLUID_OUNCE', 'TABLESPOON', 'TEASPOON'] as const
  const countUnits = ['UNIT', 'PIECE', 'DOZEN', 'CASE', 'BOX', 'BAG', 'BOTTLE', 'CAN', 'JAR'] as const
  const lengthUnits = ['METER', 'CENTIMETER', 'MILLIMETER', 'INCH', 'FOOT'] as const
  const tempUnits = ['CELSIUS', 'FAHRENHEIT'] as const
  const timeUnits = ['MINUTE', 'HOUR', 'DAY'] as const

  if (weightUnits.includes(unitStr as any)) return UnitType.WEIGHT
  if (volumeUnits.includes(unitStr as any)) return UnitType.VOLUME
  if (countUnits.includes(unitStr as any)) return UnitType.COUNT
  if (lengthUnits.includes(unitStr as any)) return UnitType.LENGTH
  if (tempUnits.includes(unitStr as any)) return UnitType.TEMPERATURE
  if (timeUnits.includes(unitStr as any)) return UnitType.TIME

  // Default fallback
  return UnitType.COUNT
}

/** Filters a raw-material listing can be narrowed by. Shared by the screen and its export. */
export interface RawMaterialFilters {
  category?: string
  /** Applied IN MEMORY (`currentStock <= reorderPoint` compares two columns). See below. */
  lowStock?: boolean
  active?: boolean
  search?: string
}

/**
 * The one place the raw-material filter is written. The screen listing and the export count
 * both read from here on purpose: a second where-clause built for the export drifts from the
 * one behind the screen, and then the file quietly disagrees with what the user is looking at.
 *
 * `lowStock` is deliberately NOT here — it compares two columns of the same row, which Prisma
 * cannot express, so the listing applies it after the query. Anything counting with this
 * clause therefore gets an UPPER BOUND when `lowStock` is on.
 */
function buildRawMaterialsWhereClause(venueId: string, filters?: RawMaterialFilters): Prisma.RawMaterialWhereInput {
  return {
    venueId,
    deletedAt: null, // Exclude soft-deleted records
    ...(filters?.category && { category: filters.category as any }),
    ...(filters?.active !== undefined && { active: filters.active }),
    ...(filters?.search && {
      OR: [{ name: { contains: filters.search, mode: 'insensitive' } }, { sku: { contains: filters.search, mode: 'insensitive' } }],
    }),
  }
}

/**
 * Get all raw materials for a venue
 */
export async function getRawMaterials(venueId: string, filters?: RawMaterialFilters): Promise<RawMaterial[]> {
  const where = buildRawMaterialsWhereClause(venueId, filters)

  // Handle low stock filter separately
  let rawMaterials = await prisma.rawMaterial.findMany({
    where,
    include: {
      _count: {
        select: {
          recipeLines: true,
        },
      },
      lowStockAlerts: {
        where: {
          status: 'ACTIVE',
        },
      },
    },
    // `id` is the tie-breaker, not decoration: two raw materials can share a name, and a
    // non-unique sort hands back a different arrangement per call — two exports taken minutes
    // apart stop being comparable, and any future pagination would drop rows outright.
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
  })

  if (filters?.lowStock) {
    rawMaterials = rawMaterials.filter(rm => rm.currentStock <= rm.reorderPoint)
  }

  const ultimaEntrada = await lastRestockByRawMaterial(
    venueId,
    rawMaterials.map(rm => rm.id),
  )
  return rawMaterials.map(rm => ({ ...rm, lastRestockAt: ultimaEntrada.get(rm.id) ?? null })) as any
}

/** Movimientos que meten mercancía: compra recibida (orden de compra) o traslado que llega de otra sucursal. */
const TIPOS_DE_ENTRADA = [RawMaterialMovementType.PURCHASE, RawMaterialMovementType.TRANSFER_IN]

/**
 * «Último restock» de cada insumo (hz:ca369b5a:D3): fecha de su última ENTRADA de mercancía en el venue, en UNA consulta
 * agrupada por los ids pedidos (nunca una por fila). Ajustes, conteos, mermas y devoluciones no cuentan; una «compra» con
 * cantidad negativa (ajuste manual con ese tipo) tampoco, porque no metió nada.
 */
async function lastRestockByRawMaterial(venueId: string, rawMaterialIds: string[]): Promise<Map<string, Date | null>> {
  if (rawMaterialIds.length === 0) return new Map()
  const filas = await prisma.rawMaterialMovement.groupBy({
    by: ['rawMaterialId'],
    where: { venueId, rawMaterialId: { in: rawMaterialIds }, type: { in: TIPOS_DE_ENTRADA }, quantity: { gt: 0 } },
    _max: { createdAt: true },
  })
  return new Map(filas.map(f => [f.rawMaterialId, f._max.createdAt]))
}

/**
 * Get a single raw material by ID
 */
export async function getRawMaterial(venueId: string, rawMaterialId: string): Promise<RawMaterial | null> {
  const rawMaterial = await prisma.rawMaterial.findFirst({
    where: {
      id: rawMaterialId,
      venueId,
    },
    include: {
      recipeLines: {
        include: {
          recipe: {
            include: {
              product: true,
            },
          },
        },
      },
      movements: {
        orderBy: {
          createdAt: 'desc',
        },
        take: 20,
      },
      supplierPricing: {
        // D46: sólo la tarifa vigente. Con una programada también activa, el editor enseñaba al proveedor dos veces (Codex r1 #4).
        where: tarifaVigente(new Date()),
        include: {
          supplier: true,
        },
      },
      lowStockAlerts: {
        where: {
          status: 'ACTIVE',
        },
      },
    },
  })

  return rawMaterial as any
}

/** El texto del tope del ajuste que agrega; el alta (R12) dice lo mismo. */
function textoDelTopeDelImporte(cantidad: Decimal.Value, impacto: Decimal): string {
  return `La cantidad ingresada (${cantidad}) genera un impacto de costo de ${impacto.toFixed(
    2,
  )} que excede el máximo permitido. Verifica la cantidad — es posible que tenga ceros de más.`
}

/**
 * Create a new raw material
 */
export async function createRawMaterial(
  venueId: string,
  data: CreateRawMaterialDto,
  actor?: { staffId?: string; source?: string },
): Promise<RawMaterial> {
  // D41 · T0b: un insumo en °C o °F haría que sus compras se conviertan con desplazamiento (10 °C = 50 °F).
  if (esUnidadDeTemperatura(data.unit)) throw new AppError(TEMPERATURA_NO_ES_UNIDAD_DE_INSUMO, 400)

  // Check for duplicate SKU
  const existing = await prisma.rawMaterial.findFirst({
    where: {
      venueId,
      sku: data.sku,
    },
  })

  if (existing) {
    throw new AppError(`Ya existe un insumo con el SKU ${data.sku}. Usa otro SKU o edita el insumo que ya lo tiene.`, 400)
  }

  // Extract unit from data and convert to typed enum
  const { unit: unitFromDto, ...restData } = data
  const unit = unitFromDto as Unit
  const unitType = getUnitType(unit)

  // Create the raw material and (when there is initial stock) its backing batch +
  // movement atomically. Previously the RM was created, then createStockBatch ran
  // OUTSIDE any transaction, then the movement in a third step — so a failure in
  // the batch/movement left the RM claiming currentStock with no batch to back it
  // (the same atomicity flaw that orphaned a batch in adjustStock, firma #27).
  const { rawMaterial, batch } = await prisma.$transaction(async tx => {
    // Lotes con importe (hz:77bc0e80:D41): UNA lectura del modo para el lote y su movimiento.
    const { prendido } = await modoDeLotesEnTx(tx)
    if (data.currentStock > 0) {
      // T10, prendido: la existencia inicial con más de 3 decimales, o que vale desde $999,999.995 (R12: a centavos ya es
      // $1,000,000.00), se rechaza antes de crear nada. Apagado, lo de hoy.
      rechazarSiExcedeLaPrecision(prendido, data.currentStock, data.name)
      data = { ...data, currentStock: cantidadDelInventario(prendido, data.currentStock) }
      if (prendido) {
        const valor = new Decimal(data.currentStock).mul(data.costPerUnit || 0).abs()
        if (valor.greaterThanOrEqualTo(TOPE_DEL_IMPORTE_A_CENTAVOS))
          throw new AppError(textoDelTopeDelImporte(data.currentStock, valor), 400)
      }
    }
    const createdRm = await tx.rawMaterial.create({
      data: {
        ...restData,
        venueId,
        unit,
        unitType,
        avgCostPerUnit: data.avgCostPerUnit || data.costPerUnit,
      },
    })

    let createdBatch: Awaited<ReturnType<typeof createStockBatch>> | null = null
    if (data.currentStock > 0) {
      // E21 (definitivo): lo que vale la existencia inicial, a centavos. Apagado no se usa.
      const importe = prendido ? centavos(new Decimal(data.currentStock).mul(data.costPerUnit || 0)) : undefined
      createdBatch = await createStockBatch(
        venueId,
        createdRm.id,
        {
          quantity: data.currentStock,
          unit,
          costPerUnit: data.costPerUnit || 0,
          receivedDate: new Date(),
          expirationDate:
            data.perishable && data.shelfLifeDays ? new Date(Date.now() + data.shelfLifeDays * 24 * 60 * 60 * 1000) : undefined,
          prendido,
          importe,
        },
        actor?.staffId,
        tx,
        { skipAudit: true },
      )

      await tx.rawMaterialMovement.create({
        data: {
          rawMaterialId: createdRm.id,
          venueId,
          batchId: createdBatch.id,
          type: RawMaterialMovementType.ADJUSTMENT,
          quantity: data.currentStock,
          unit,
          previousStock: 0,
          newStock: data.currentStock,
          // Prendido, la entrada lleva su importe (I1); apagado, sin `costImpact`, como hoy.
          ...(importe ? { costImpact: importe } : {}),
          reason: 'Initial stock',
          createdBy: actor?.staffId,
        },
      })
    }

    return { rawMaterial: createdRm, batch: createdBatch }
  })

  // Audit AFTER commit (fire-and-forget) — createStockBatch skipped its internal
  // log so a rolled-back batch leaves no phantom STOCK_BATCH_CREATED entry.
  if (batch) {
    void logAction({
      venueId,
      action: 'STOCK_BATCH_CREATED',
      staffId: actor?.staffId,
      entity: 'StockBatch',
      entityId: batch.id,
      data: {
        batchNumber: batch.batchNumber,
        rawMaterialId: rawMaterial.id,
        quantity: data.currentStock,
        costPerUnit: data.costPerUnit || 0,
      },
    })
  }

  logAction({
    venueId,
    action: 'RAW_MATERIAL_CREATED',
    staffId: actor?.staffId,
    entity: 'RawMaterial',
    entityId: rawMaterial.id,
    // El IVA de compra con que nació (D8): sin él, la bitácora no dice de dónde salió el IVA de sus compras.
    data: { name: rawMaterial.name, ivaCompra: rawMaterial.ivaCompra, ...(actor?.source ? { source: actor.source } : {}) },
  })

  return rawMaterial
}

/**
 * hz:fadcb147:D40 (founder, 5-dic: «a») — la unidad se elige al CREAR el insumo y ya no se cambia. Cambiarla no convierte
 * nada: 5 kg pasarían a ser 5 g, −1 kg vendido en negativo a −1 g, y una venta cancelada, un lote en cuarentena, una compra,
 * un traslado o un conteo capturados en la unidad vieja entrarían leídos en la nueva. Si quedó mal: si no se usa, se borra y
 * se crea otro; si ya se usa, se crea otro y se cambia en sus recetas (Restaurant365; Odoo 16–18 y NetSuite lo bloquean en
 * cuanto hay movimientos). La MISMA unidad siempre pasa: el editor del DASHBOARD la manda en cada guardado.
 */
export const MENSAJE_UNIDAD_FIJA =
  'La unidad de un ingrediente se elige al crearlo y ya no se puede cambiar, porque no se convertiría lo que ya se registró. Si quedó mal, crea un ingrediente nuevo con la unidad correcta y cámbialo en sus recetas.'

/** Costo $0 sólo con «Lo hacemos aquí» (hz:ddfcd1d0:D4), decidido con lo guardado. Sólo si la petición toca el costo o la casilla: un insumo viejo que ya estaba en $0 se sigue pudiendo renombrar. */
export function exigirCostoSiSeCompra(
  existing: { costPerUnit: Prisma.Decimal; producedInHouse: boolean },
  data: { costPerUnit?: number; producedInHouse?: boolean },
): void {
  if (data.costPerUnit === undefined && data.producedInHouse === undefined) return
  const costoFinal = new Decimal(data.costPerUnit ?? existing.costPerUnit)
  if (costoFinal.lessThanOrEqualTo(0) && !(data.producedInHouse ?? existing.producedInHouse)) {
    throw new AppError(COSTO_MAYOR_A_CERO, 400, true, 'COST_REQUIRED')
  }
}

/**
 * Update an existing raw material
 */
export async function updateRawMaterial(
  venueId: string,
  rawMaterialId: string,
  data: UpdateRawMaterialDto,
  staffId?: string,
  expectedUpdatedAt?: string,
): Promise<RawMaterial & { stockCostCorrection?: CorreccionDeLoQueHay }> {
  // Strip currentStock from update — stock changes must go through adjustStock()
  // to maintain StockBatch consistency
  // La unidad tampoco se escribe: sólo se compara con la guardada (D40, MENSAJE_UNIDAD_FIJA).
  const { currentStock: _stripStock, unit: _unidadPedida, ...safeData } = data as any

  const updateData: any = { ...safeData }

  // Un cruce con una venta del mismo insumo (40P01) repite la transacción completa, que sólo escribe en la base.
  const mutation = await withDeadlockRetry(
    async tx => {
      let lockedRecipeIds: string[] = []
      let recomputedRecipes: Array<{ productName: string; oldTotal: number; newTotal: number }> = []
      if (data.costPerUnit !== undefined) {
        await acquireRecipeCostGraphVenueLockV1(tx, venueId)
        const candidates = await tx.recipe.findMany({
          where: { lines: { some: { rawMaterialId } }, product: { venueId } },
          select: { id: true },
          orderBy: { id: 'asc' },
        })
        lockedRecipeIds = await lockRecipeCostGraphsForRawMaterialUpdateV1(
          tx,
          venueId,
          candidates.map(recipe => recipe.id),
          rawMaterialId,
        )
      } else if (data.producedInHouse !== undefined || data.ivaCompra !== undefined) {
        // Codex código r1 #7 (hz:ddfcd1d0:D4): quitar «Lo hacemos aquí» decide con el costo guardado; sin el candado de la fila, un
        // $0 que otra edición escribía al mismo tiempo pasaba con la casilla ya apagada. Con él, las dos se ordenan en la misma fila.
        // D8 (S3): el IVA de compra también: la versión que pide el MCP y el «antes» de la bitácora se leen con la fila tomada.
        await tx.$queryRaw`SELECT id FROM "RawMaterial" WHERE id = ${rawMaterialId} AND "venueId" = ${venueId} FOR UPDATE`
      }

      // WHY: This live read follows the target RM UPDATE lock whenever a cost is
      // supplied, so the cost decision never uses a stale snapshot.
      const existing = await tx.rawMaterial.findFirst({ where: { id: rawMaterialId, venueId, deletedAt: null } })
      if (!existing) throw new AppError(INSUMO_NO_ENCONTRADO, 404)
      if (expectedUpdatedAt && existing.updatedAt.toISOString() !== expectedUpdatedAt)
        throw new AppError('El insumo cambió. Solicita una nueva vista previa antes de editarlo.', 409)
      if (data.unit !== undefined && data.unit !== existing.unit) {
        throw new AppError(MENSAJE_UNIDAD_FIJA, 409, true, 'UNIDAD_FIJA', { unidad: existing.unit })
      }
      exigirCostoSiSeCompra(existing, data)
      // Con los decimales que se guardan: 0.123456789 queda 0.12345679 y, si eso ya tiene, el costo no cambia.
      const costChanging =
        data.costPerUnit !== undefined &&
        !new Decimal(data.costPerUnit).toDecimalPlaces(DECIMALES_DEL_COSTO_POR_UNIDAD).equals(existing.costPerUnit)
      const updated = await tx.rawMaterial.update({
        where: { id: rawMaterialId, venueId, deletedAt: null, ...(expectedUpdatedAt ? { updatedAt: new Date(expectedUpdatedAt) } : {}) },
        // El promedio es el espejo del costo vigente (D10): una edición a mano también lo mueve (Codex D1 código r2 #7), pero sólo si
        // el costo cambia de verdad (r3 #6): un panel abierto antes de una compra manda el costo que traía y regresaba el promedio.
        data: costChanging ? { ...updateData, avgCostPerUnit: data.costPerUnit } : updateData,
      })

      if (costChanging) {
        recomputedRecipes = await recomputeRecipesUsingRawMaterial(tx, venueId, rawMaterialId, lockedRecipeIds)
      }

      // D8: el IVA de compra sólo cuenta como cambio si el valor es otro; las órdenes ya guardadas no se tocan (cada renglón
      // guarda el suyo).
      const ivaCompraChanging = data.ivaCompra !== undefined && data.ivaCompra !== existing.ivaCompra
      // Al final: los lotes se toman lo menos posible, para no estorbarle a una venta (hz:bda06625:D1).
      const stockCostCorrection = costChanging ? await corregirLoQueHayEnTx(tx, updated, staffId) : undefined
      return {
        rawMaterial: updated,
        stockCostCorrection,
        costChanging,
        oldCost: existing.costPerUnit,
        recomputedRecipes,
        ivaCompraChanging,
        oldIvaCompra: existing.ivaCompra,
      }
    },
    { etiqueta: 'updateRawMaterial' },
  )
  const { rawMaterial, stockCostCorrection, costChanging, oldCost, recomputedRecipes, ivaCompraChanging, oldIvaCompra } = mutation

  if (recomputedRecipes.length > 0) {
    // WHY: The operational activity log uses the global best-effort logger, so
    // it is emitted only after the graph transaction has committed successfully.
    logAction({
      venueId,
      staffId,
      action: 'RECIPES_RECOMPUTED',
      entity: 'RawMaterial',
      entityId: rawMaterialId,
      data: {
        trigger: 'raw_material_cost_or_unit_change',
        oldCost: oldCost.toNumber(),
        newCost: rawMaterial.costPerUnit.toNumber(),
        recipesAffected: recomputedRecipes.length,
        recipes: recomputedRecipes,
      },
    })
  }

  logAction({
    venueId,
    staffId,
    action: 'RAW_MATERIAL_UPDATED',
    entity: 'RawMaterial',
    entityId: rawMaterial.id,
    data: {
      name: rawMaterial.name,
      costChanged: costChanging,
      oldCostPerUnit: costChanging ? oldCost.toNumber() : undefined,
      newCostPerUnit: costChanging ? rawMaterial.costPerUnit.toNumber() : undefined,
      stockCostCorrection,
      ivaCompraChanged: ivaCompraChanging,
      oldIvaCompra: ivaCompraChanging ? oldIvaCompra : undefined,
      newIvaCompra: ivaCompraChanging ? rawMaterial.ivaCompra : undefined,
    },
  })

  return { ...rawMaterial, ...(stockCostCorrection && { stockCostCorrection }) }
}

/**
 * Recompute Recipe.totalCost + RecipeLine.costPerServing for locked, valid
 * graphs changed through this dashboard editor. Non-cooperating transfer and
 * offline recovery writers may still make readiness report H1 STALE; they are
 * explicitly inventoried follow-up rather than a claimed global invariant.
 *
 * Returns the committed-delta summary so the caller can log after transaction.
 */
async function recomputeRecipesUsingRawMaterial(
  tx: Prisma.TransactionClient,
  venueId: string,
  rawMaterialId: string,
  lockedRecipeIds: readonly string[],
): Promise<Array<{ productName: string; oldTotal: number; newTotal: number }>> {
  const recipes = await tx.recipe.findMany({
    where: { id: { in: [...lockedRecipeIds] }, lines: { some: { rawMaterialId } }, product: { venueId } },
    include: {
      product: { select: { id: true, name: true, venueId: true } },
      lines: { include: { rawMaterial: true }, orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }] },
    },
    orderBy: { id: 'asc' },
  })

  const recipeUpdates: Array<{ productName: string; oldTotal: number; newTotal: number }> = []

  for (const recipe of recipes) {
    if (recipe.lines.some(line => line.rawMaterial.venueId !== venueId)) {
      throw new AppError(
        'No se pudo recalcular el costo: una receta que usa este insumo tiene un ingrediente de otra sucursal. Revisa esa receta.',
        422,
        true,
        'RECIPE_COST_INPUT_INVALID',
      )
    }
    const calculated = calculateRawMaterialRecipeCostV1(
      { portionYield: recipe.portionYield, lines: recipe.lines },
      { productName: recipe.product.name, lines: recipe.lines },
    )
    for (const line of calculated.lines) {
      await tx.recipeLine.update({ where: { id: line.id }, data: { costPerServing: line.costPerServing } })
    }
    await tx.recipe.update({ where: { id: recipe.id }, data: { totalCost: calculated.costPerPortion } })
    if (!calculated.costPerPortion.equals(recipe.totalCost)) {
      recipeUpdates.push({
        productName: recipe.product.name,
        oldTotal: recipe.totalCost.toNumber(),
        newTotal: calculated.costPerPortion.toNumber(),
      })
    }
  }

  return recipeUpdates
}

/**
 * Delete a raw material (soft delete)
 * Throws BadRequestError with detailed recipe information if the material is in use
 */
export async function deleteRawMaterial(venueId: string, rawMaterialId: string, staffId?: string): Promise<void> {
  const existing = await prisma.rawMaterial.findFirst({
    where: { id: rawMaterialId, venueId, deletedAt: null },
    include: {
      recipeLines: {
        include: {
          recipe: {
            include: {
              product: {
                select: {
                  id: true,
                  name: true,
                  price: true,
                },
              },
            },
          },
        },
      },
      // hz:fadcb147:D40 (Codex r3 #3): un extra activo ligado a un insumo borrado seguiría descontándolo, oculto.
      modifiers: { where: { active: true }, select: { name: true } },
    },
  })

  if (!existing) {
    throw new NotFoundError(INSUMO_NO_ENCONTRADO)
  }

  // Check if material is used in any recipes
  if (existing.recipeLines.length > 0) {
    // Build detailed recipe information for better UX
    const recipesUsing = existing.recipeLines.map(line => ({
      id: line.recipe.id,
      productId: line.recipe.product.id,
      productName: line.recipe.product.name,
      productPrice: line.recipe.product.price,
      quantity: line.quantity,
      unit: line.unit,
      isOptional: line.isOptional,
    }))

    // Throw BadRequestError with detailed data (following FAANG pattern)
    const error = new BadRequestError(
      `Cannot delete raw material "${existing.name}" - it is used in ${existing.recipeLines.length} recipe(s). ` +
        `Please remove it from all recipes first, or deactivate it instead to preserve usage history.`,
    )

    // Attach structured data for frontend to display
    ;(error as any).data = {
      materialId: existing.id,
      materialName: existing.name,
      recipeCount: existing.recipeLines.length,
      recipes: recipesUsing,
      suggestion: 'deactivate', // Suggest alternative action
    }

    throw error
  }

  if (existing.modifiers.length > 0) {
    const extras = existing.modifiers.map(m => `«${m.name}»`).join(', ')
    throw new BadRequestError(
      existing.modifiers.length === 1
        ? `No se puede borrar «${existing.name}»: lo usa el extra ${extras}. Quítalo de ese extra primero.`
        : `No se puede borrar «${existing.name}»: lo usan los extras ${extras}. Quítalo de esos extras primero.`,
    )
  }

  // hz:e178c47d:D1: con una compra en camino, borrarlo escondía la mercancía al recibirla (el saldo y su costo quedaban en un insumo
  // que ya no se ve). «Abierta» es la misma que el aviso de «ya pedido». Se importa al usarse: ese módulo carga el de compras.
  // Codex r1 #2: el insumo se bloquea ANTES de mirar las compras y el borrado va en la misma transacción. Toda recepción de compra
  // toma ese candado y relee el borrado (`crearLoteEnTx`, `applyItemReceiveStatusInTx`): la que ganó ya se ve aquí; la que llega
  // después espera y contesta 409.
  const { pedidoEnOrdenesAbiertas } = await import('./purchaseOrderOnOrder.service')
  await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "RawMaterial" WHERE id = ${rawMaterialId} AND "venueId" = ${venueId} FOR UPDATE`
    const enCamino = (await pedidoEnOrdenesAbiertas(venueId, { rawMaterialIds: [rawMaterialId] }, tx))[0]
    if (enCamino && enCamino.totalDeOrdenes > 0) {
      // Una orden puede traerlo en dos unidades (dos filas, mismo folio): el aviso no repite folios y el resto cuenta órdenes (r1 #6).
      const folios = [...new Set(enCamino.ordenes.map(o => o.orderNumber))]
      const resto = enCamino.totalDeOrdenes - folios.length
      const donde =
        enCamino.totalDeOrdenes === 1
          ? `viene en la orden ${folios[0]} (${etiquetaDelEstadoDeLaOrden(enCamino.ordenes[0].status)})`
          : `viene en ${enCamino.totalDeOrdenes} órdenes abiertas (${folios.join(', ')}${resto > 0 ? ` y ${resto} más` : ''})`
      throw new BadRequestError(
        `No se puede borrar «${existing.name}»: ${donde}. Recíbela, márcalo «No se tramitará» o quítalo de la orden antes de borrarlo.`,
      )
    }

    // Soft delete: set deletedAt timestamp instead of actually deleting
    await tx.rawMaterial.update({
      where: { id: rawMaterialId },
      data: {
        deletedAt: new Date(),
        deletedBy: staffId,
        active: false, // Also mark as inactive
      },
    })
  })

  logAction({
    staffId,
    venueId,
    action: 'RAW_MATERIAL_DELETED',
    entity: 'RawMaterial',
    entityId: rawMaterialId,
    data: { name: existing.name },
  })
}

/**
 * Deactivate a raw material (without deleting)
 * Use this when a material is still referenced in recipes but you want to stop using it
 * This preserves all historical data and relationships
 */
export async function deactivateRawMaterial(venueId: string, rawMaterialId: string): Promise<RawMaterial> {
  const existing = await prisma.rawMaterial.findFirst({
    where: { id: rawMaterialId, venueId, deletedAt: null },
  })

  if (!existing) {
    throw new NotFoundError(INSUMO_NO_ENCONTRADO)
  }

  if (!existing.active) {
    throw new BadRequestError(`Raw material "${existing.name}" is already deactivated`)
  }

  // Deactivate without deleting - preserves all usage history
  const deactivated = await prisma.rawMaterial.update({
    where: { id: rawMaterialId },
    data: {
      active: false,
    },
  })

  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'RAW_MATERIAL_DEACTIVATED',
    entity: 'RawMaterial',
    entityId: deactivated.id,
    data: { name: deactivated.name },
  })

  return deactivated
}

/**
 * Reactivate a previously deactivated raw material
 */
export async function reactivateRawMaterial(venueId: string, rawMaterialId: string): Promise<RawMaterial> {
  const existing = await prisma.rawMaterial.findFirst({
    where: { id: rawMaterialId, venueId, deletedAt: null },
  })

  if (!existing) {
    throw new NotFoundError(INSUMO_NO_ENCONTRADO)
  }

  if (existing.active) {
    throw new BadRequestError(`Raw material "${existing.name}" is already active`)
  }

  // Reactivate
  const reactivated = await prisma.rawMaterial.update({
    where: { id: rawMaterialId },
    data: {
      active: true,
    },
  })

  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'RAW_MATERIAL_REACTIVATED',
    entity: 'RawMaterial',
    entityId: reactivated.id,
    data: { name: reactivated.name },
  })

  return reactivated
}

/**
 * Adjust stock for a raw material (manual adjustment)
 * Uses FIFO batch tracking for deductions
 *
 * `regreso`: lo que regresa por un reembolso con «Reabastecer» (`restockItem`). Entra en un lote al costo con que salió por su
 * renglón (no al de hoy) y el movimiento queda ligado a la línea del vale CUSTOMER_RETURN: el costo de ventas sólo lo suma (D33).
 * `null`: también lo regresó un reembolso, sin renglón. Sin él, es un ajuste a mano (`esOtroAjuste.ts`).
 */
export function adjustStock(...a: Parameters<typeof ajustarUnaVez>): Promise<RawMaterial> {
  return repetirSiCambioElModo(() => ajustarUnaVez(...a))
}

/** hz:39ee10e9:D9 · Lo que hace un ajuste, para enseñarlo antes de confirmar y compararlo al guardar. */
export interface LoQueHaceElAjuste {
  habia: number
  quedan: number
  /** Lo que valen las piezas que entran o salen. */
  costo: number
  /** De lo que entra, lo que se fue a cubrir ventas que lo dejaron en negativo. */
  cubre: number
  caduca: Date | null
  /** Queda en su mínimo o por debajo, y se enciende su aviso (abajo, después de guardar). */
  aviso: { minimo: number; avisaAEncargados: boolean } | null
}

async function ajustarUnaVez(
  venueId: string,
  rawMaterialId: string,
  data: AdjustStockDto,
  staffId?: string,
  regreso?: RegresoDeReembolso | null,
  alTerminar?: Revisar<LoQueHaceElAjuste>,
): Promise<RawMaterial> {
  const movementType = data.type as RawMaterialMovementType
  if (movementType === RawMaterialMovementType.TRANSFER_OUT || movementType === RawMaterialMovementType.TRANSFER_IN) {
    throw new AppError('Los movimientos de traslado solo pueden generarse desde el flujo de traslados entre sucursales', 400)
  }
  // Un «Uso» es costo de ventas (`cogs.service.ts`): si sumara existencia, lo borraría (hz:77bc0e80:D41, Codex código r1 #4).
  if (movementType === RawMaterialMovementType.USAGE && data.quantity > 0) {
    throw new AppError('«Uso» resta existencia: escribe la cantidad con signo menos. Para agregar, elige «Ajuste» o «Compra».', 400)
  }
  // Lotes con importe (hz:77bc0e80:D41): con este modo se revisan decimales y topes ANTES de abrir la transacción. La transacción (la
  // salida FIFO, o la entrada de abajo) lo compara con el suyo: si ya es otro, no escribe nada y se empieza de nuevo.
  const { prendido: revisar } = await modoDeLotesEnTx(prisma)
  const rawMaterial = await prisma.rawMaterial.findFirst({
    where: { id: rawMaterialId, venueId },
  })

  if (!rawMaterial) {
    throw new AppError(INSUMO_NO_ENCONTRADO, 404)
  }
  // T10, prendido: más de 3 decimales se rechaza antes de escribir (la existencia guarda 3 y redondearía en silencio).
  rechazarSiExcedeLaPrecision(revisar, data.quantity, rawMaterial.name)
  data = { ...data, quantity: cantidadDelInventario(revisar, data.quantity) }

  const previousStock = rawMaterial.currentStock
  // Antes de «No alcanza»: si la existencia ya no es la que enseñaba el recuento, eso es lo que hay que decirle.
  exigirLoQueSeVio(rawMaterial.name, previousStock, data.expectedStock)
  const newStock = previousStock.add(data.quantity)

  // Sólo un ajuste que QUITA puede dejar el saldo debajo de cero. Uno que agrega sobre un saldo ya negativo (D14: ventas
  // que restaron sin lote; p. ej. reponer 2 kg con −5 kg, o la devolución de un reembolso) se acepta: el lote nuevo paga
  // primero esa deuda (`pagarDeudaAlEntrar`). Antes se rechazaba con «el ajuste quita -2».
  if (data.quantity < 0 && newStock.lessThan(0)) {
    throw new AppError(
      `No alcanza el inventario de este insumo: hay ${previousStock} y el ajuste quita ${previousStock.sub(newStock)}. Si alguien lo usó o ajustó mientras tanto, actualiza la pantalla.`,
      400,
    )
  }

  let updatedRawMaterial: RawMaterial

  // En la transacción del ajuste: pregunta «¿Es otro?» y lo anota en la bitácora.
  const anotar = async (tx: Prisma.TransactionClient) => {
    if (regreso !== undefined) return
    if (data.expectedStock !== undefined) {
      const fila = await tx.rawMaterial.findUnique({ where: { id: rawMaterialId }, select: { currentStock: true } })
      if (fila) exigirLoQueSeVio(rawMaterial.name, fila.currentStock, data.expectedStock)
    }
    await anotarAjusteAMano(tx, {
      venueId,
      staffId,
      entity: 'RawMaterial',
      entityId: rawMaterialId,
      nombre: rawMaterial.name,
      tipo: data.type,
      cantidad: new Decimal(data.quantity),
      visto: data.lastSeenMovementId,
    })
  }

  // Con todo escrito y antes de guardar. Sólo si alguien lo va a mirar: el panel no lo pide.
  const enseñar = async (tx: Prisma.TransactionClient, quedan: Decimal, hizo: Partial<LoQueHaceElAjuste>) => {
    if (!alTerminar) return
    const seEnciende =
      quedan.lessThanOrEqualTo(rawMaterial.reorderPoint) &&
      !(await tx.lowStockAlert.findFirst({ where: { rawMaterialId, status: 'ACTIVE' }, select: { id: true } }))
    alTerminar({
      ...{ habia: quedan.sub(data.quantity).toNumber(), quedan: quedan.toNumber(), costo: 0, cubre: 0, caduca: null, ...hizo },
      aviso: seEnciende ? { minimo: Number(rawMaterial.reorderPoint), avisaAEncargados: true } : null,
    })
  }

  // Handle stock deductions using FIFO
  if (data.quantity < 0) {
    const deductionAmount = Math.abs(data.quantity)

    // Use FIFO to deduct from oldest batches
    const salidas = await deductStockFIFO(venueId, rawMaterialId, deductionAmount, data.type, {
      reason: data.reason,
      reference: data.reference,
      createdBy: staffId,
      alRevisar: revisar,
      antes: anotar,
      despues: (tx, movs) =>
        enseñar(tx, new Decimal(movs[movs.length - 1].newStock), {
          costo: movs.reduce((t, m) => t.sub(m.costImpact ?? 0), new Decimal(0)).toNumber(),
        }),
    })
    // La salida ya quedó guardada: si releer falla, se contesta con lo que ella dijo. Un 500 haría que la repitieran y saliera dos veces
    // (hz:5b427945:D1, Codex código r1 #1).
    updatedRawMaterial = (await prisma.rawMaterial.findUnique({ where: { id: rawMaterialId } }).catch(() => null)) ?? {
      ...rawMaterial,
      currentStock: salidas[salidas.length - 1].newStock,
    }
  }
  // Handle stock additions by creating a new batch
  else if (data.quantity > 0) {
    // Guard: RawMaterialMovement.costImpact is Decimal(10,4) — it caps at < 1e6.
    // A user typo (extra zeros) produces a costImpact that overflows and throws a
    // cryptic Postgres 22003 AFTER the batch is written. Validate BEFORE any write
    // so we fail cleanly with a 400 instead of leaving an orphan batch behind.
    // (Same unit here → createStockBatch does not re-normalize the cost, so this
    // projection matches the movement's costImpact exactly.)
    // Un regreso no entra al costo de hoy (D33): su tope lo pone la columna dentro de la transacción (Codex D33 código r1 #8).
    // Prendido el importe nace a centavos: desde $999,999.995 ya es $1,000,000.00 y no cabe (T10, Codex plan r3 #8).
    const rechazarSiNoCabeElImporte = (costo: Decimal) => {
      const projectedCostImpact = costo.mul(data.quantity).abs()
      if (projectedCostImpact.greaterThanOrEqualTo(revisar ? TOPE_DEL_IMPORTE_A_CENTAVOS : 1_000_000)) {
        throw new AppError(textoDelTopeDelImporte(data.quantity, projectedCostImpact), 400)
      }
    }
    if (!regreso) rechazarSiNoCabeElImporte(rawMaterial.costPerUnit)

    // Create the batch, update currentStock and record the movement atomically.
    // Previously createStockBatch ran OUTSIDE this transaction, so any later
    // failure (this overflow, a timeout, etc.) left an orphan batch in FIFO.
    // Un cruce con una venta del mismo insumo (40P01) repite la transacción completa (hz:a66e7173:D1): sólo escribe en la base.
    const { batch, updated } = await withDeadlockRetry(
      async tx => {
        const { prendido, loadedAt } = await modoDeLotesEnTx(tx, revisar)
        // E15/E16, prendido: el ajuste que agrega por un reembolso (con renglón, o sin él con la referencia del reembolso) es un
        // regreso de esa venta. Apagado no se busca nada: es lo de hoy.
        const ventaDelRegreso =
          prendido && loadedAt && data.type === RawMaterialMovementType.ADJUSTMENT
            ? (regreso?.orderId ?? (data.reference ? await ventaDelReembolso(tx, venueId, data.reference) : null))
            : null
        // Un regreso se valúa con el insumo ya bloqueado (el candado de D14, el mismo que toma el lote): dos reembolsos del mismo
        // renglón no acreditan dos veces (D33), ni dos regresos de la misma venta pasan de su fondo (E15/E16).
        // Y toda entrada, para leer abajo la ficha vigente.
        await leerSaldoConCandado(tx, venueId, rawMaterialId)
        await anotar(tx)
        // La venta nueva tiene una sola autoridad, su fondo; la de antes de la carga sigue con la regla de hoy.
        const credito =
          ventaDelRegreso && loadedAt && (await claseDeLaVenta(tx, { venueId, orderId: ventaDelRegreso, loadedAt })) === 'NUEVA'
            ? await creditoDeVentaNueva(tx, { venueId, orderId: ventaDelRegreso, rawMaterialId, cantidad: data.quantity })
            : null
        // La ficha se lee otra vez con el insumo tomado: si alguien la edita mientras esta entrada iba en camino, el lote nace con su
        // costo y su caducidad de ahora, no con los que se leyeron antes (hz:bda06625:D1). El tope se revisa otra vez, con ese costo.
        const ficha = (await tx.rawMaterial.findFirst({ where: { id: rawMaterialId, venueId } })) ?? rawMaterial
        const costoVigente = new Decimal(ficha.costPerUnit)
        if (!regreso) rechazarSiNoCabeElImporte(costoVigente)
        const costoDelRegreso =
          regreso && !credito
            ? await valorDelRegreso(tx, {
                venueId,
                orderId: regreso.orderId,
                orderItemId: regreso.orderItemId,
                cantidad: data.quantity,
                articulo: { rawMaterialId },
              })
            : null
        // E14 (definitivo): el ajuste que agrega vale lo que hoy dice su movimiento, a centavos. Un regreso de una venta de antes
        // nace con su valor de hoy a centavos (D33: el de su renglón; D30: el costo vigente); el de una venta nueva, con su crédito.
        const importe = credito
          ? credito.importe
          : prendido
            ? centavos(costoDelRegreso ? costoDelRegreso.valor : costoVigente.mul(data.quantity))
            : undefined
        const created = await crearLoteEnTx(
          venueId,
          rawMaterialId,
          {
            quantity: data.quantity,
            unit: rawMaterial.unit,
            costPerUnit: costoDelRegreso ? costoDelRegreso.porUnidad.toNumber() : costoVigente.toNumber(), // Use current cost
            receivedDate: new Date(),
            expirationDate:
              ficha.perishable && ficha.shelfLifeDays ? new Date(Date.now() + ficha.shelfLifeDays * 24 * 60 * 60 * 1000) : undefined,
            prendido,
            importe,
            esRegreso: ventaDelRegreso !== null,
          },
          tx,
        )

        // 🔴 INCREMENTO ATÓMICO, NO ASIGNACIÓN (fase 3, 2026-08-13). Antes esto
        // escribía `newStock` calculado desde la lectura hecha al INICIO de la
        // función: dos ajustes concurrentes (o un ajuste cruzado con una
        // recepción de OC) leían el mismo saldo y la segunda escritura PISABA a
        // la primera. Estar dentro de la transacción no lo previene — con READ
        // COMMITTED un leer-modificar-escribir sigue perdiendo actualizaciones;
        // sólo delegar la suma a la base (`increment`) lo evita.
        const updatedRm = await tx.rawMaterial.update({
          where: { id: rawMaterialId },
          data: {
            currentStock: { increment: data.quantity },
            lastCountAt: data.type === RawMaterialMovementType.COUNT ? new Date() : undefined,
          },
        })

        // El kardex deriva previousStock/newStock del RESULTADO del update — la
        // lectura vieja mentiría bajo concurrencia y rompería la cadena
        // previousStock[i] == newStock[i-1] con la que se reconstruye el saldo.
        const newStockAtomic = updatedRm.currentStock
        const previousStockAtomic = newStockAtomic.sub(data.quantity)

        // Prendido, la entrada lleva su importe (I1); apagado, el de hoy, sin redondear. El D33 de una venta de antes lleva su
        // valor a 4 decimales, como hoy: es lo que suma el lector de hoy.
        const costImpact = credito
          ? credito.importe
          : costoDelRegreso
            ? costoDelRegreso.valor
            : (importe ?? created.costPerUnit.mul(data.quantity))
        const movimiento = await tx.rawMaterialMovement.create({
          data: {
            rawMaterialId,
            venueId,
            batchId: created.id,
            type: data.type,
            quantity: data.quantity,
            unit: rawMaterial.unit,
            previousStock: previousStockAtomic,
            newStock: newStockAtomic,
            costImpact,
            reason: data.reason || `Entrada manual (lote ${created.batchNumber})`,
            reference: data.reference,
            postingLineId: regreso?.postingLineId,
            createdBy: staffId,
          },
        })
        if (credito) await guardarCreditoDelRegreso(tx, movimiento.id, credito)
        await enseñar(tx, newStockAtomic, {
          ...{ costo: Number(costImpact), caduca: created.expirationDate },
          cubre: alTerminar ? new Decimal(data.quantity).sub(created.remainingQuantity).toNumber() : 0,
        })

        return { batch: created, updated: updatedRm }
      },
      { etiqueta: 'adjustStock' },
    )

    // Audit AFTER commit (fire-and-forget, outside the tx) so a rolled-back batch
    // never leaves a phantom STOCK_BATCH_CREATED log — crearLoteEnTx has none.
    void logAction({
      staffId,
      venueId,
      action: 'STOCK_BATCH_CREATED',
      entity: 'StockBatch',
      entityId: batch.id,
      data: { batchNumber: batch.batchNumber, rawMaterialId, quantity: data.quantity, costPerUnit: batch.costPerUnit.toNumber() },
    })

    updatedRawMaterial = updated as RawMaterial
  }
  // Zero quantity adjustment (e.g., COUNT with no change)
  else {
    // Con la fila tomada, y todo o nada: un recuento rechazado porque la existencia cambió no deja puesta su fecha (hz:5b427945:D4).
    updatedRawMaterial = await withDeadlockRetry(
      async tx => {
        await leerSaldoConCandado(tx, venueId, rawMaterialId)
        await anotar(tx)
        const contado = await tx.rawMaterial.update({
          where: { id: rawMaterialId },
          // `undefined` = no se toca: reescribir la que se leyó antes del candado borraba la de un conteo recién hecho (Codex código r3 #3).
          data: { lastCountAt: data.type === RawMaterialMovementType.COUNT ? new Date() : undefined },
        })
        await enseñar(tx, contado.currentStock, {})
        return contado
      },
      { etiqueta: 'adjustStock' },
    )
  }

  if (regreso !== undefined)
    logAction({
      staffId,
      venueId,
      action: 'STOCK_ADJUSTED',
      entity: 'RawMaterial',
      entityId: rawMaterialId,
      data: { name: rawMaterial.name, quantity: data.quantity, type: data.type },
    })

  // El ajuste ya quedó guardado: si el aviso falla, contestar 500 haría que lo repitieran y entrara dos veces (hz:5b427945:D1).
  try {
    // Check if we need to create a low stock alert
    const finalStock = updatedRawMaterial.currentStock
    if (finalStock.lessThanOrEqualTo(rawMaterial.reorderPoint)) {
      const existingAlert = await prisma.lowStockAlert.findFirst({
        where: {
          rawMaterialId,
          status: 'ACTIVE',
        },
      })

      if (!existingAlert) {
        // En cero O EN NEGATIVO (D14: una venta por receta puede dejarlo debajo de cero) el insumo está agotado.
        const alertType = finalStock.lessThanOrEqualTo(0) ? 'OUT_OF_STOCK' : 'LOW_STOCK'

        await prisma.lowStockAlert.create({
          data: {
            venueId,
            rawMaterialId,
            alertType,
            threshold: rawMaterial.reorderPoint,
            currentLevel: finalStock,
          },
        })

        // Send notification
        await sendLowStockAlertNotification(
          venueId,
          rawMaterialId,
          alertType,
          finalStock.toNumber(),
          rawMaterial.unit,
          rawMaterial.reorderPoint.toNumber(),
        )
      }
    }
  } catch (error) {
    logger.error('No se pudo crear el aviso de existencia baja tras un ajuste ya guardado', { error, venueId, rawMaterialId })
  }

  return updatedRawMaterial
}

/**
 * Get recipes that use a specific raw material
 */
export async function getRawMaterialRecipes(venueId: string, rawMaterialId: string) {
  const rawMaterial = await prisma.rawMaterial.findFirst({
    where: {
      id: rawMaterialId,
      venueId,
      deletedAt: null,
    },
  })

  if (!rawMaterial) {
    throw new AppError(INSUMO_NO_ENCONTRADO, 404)
  }

  // Find all recipe lines that use this raw material
  const recipeLines = await prisma.recipeLine.findMany({
    where: {
      rawMaterialId,
      recipe: {
        product: {
          venue: {
            id: venueId,
          },
        },
      },
    },
    include: {
      recipe: {
        include: {
          product: {
            select: {
              id: true,
              name: true,
              price: true,
            },
          },
          lines: {
            select: {
              id: true,
              quantity: true,
              unit: true,
            },
          },
        },
      },
    },
  })

  // Transform to unique products with their recipes
  const productsMap = new Map()

  for (const line of recipeLines) {
    const productId = line.recipe.product.id

    if (!productsMap.has(productId)) {
      productsMap.set(productId, {
        id: line.recipe.product.id,
        name: line.recipe.product.name,
        price: line.recipe.product.price,
        recipe: {
          id: line.recipe.id,
          totalCost: line.recipe.totalCost,
          portionYield: line.recipe.portionYield,
          lines: line.recipe.lines,
        },
      })
    }
  }

  return Array.from(productsMap.values())
}

/** Date window a kardex query can be narrowed to. Shared by the screen and its export. */
export interface StockMovementFilters {
  startDate?: Date
  endDate?: Date
}

/**
 * The one place the kardex filter is written. The screen listing, the export count and the
 * export fetch all read from here on purpose: a second where-clause built for the export
 * drifts from the one behind the screen, and then the file quietly disagrees with what the
 * user is looking at.
 */
function buildStockMovementsWhereClause(venueId: string, rawMaterialId: string, filters?: StockMovementFilters) {
  return {
    rawMaterialId,
    venueId,
    ...((filters?.startDate || filters?.endDate) && {
      createdAt: {
        ...(filters?.startDate && { gte: filters.startDate }),
        ...(filters?.endDate && { lte: filters.endDate }),
      },
    }),
  }
}

/**
 * Get stock movements for a raw material
 */
export async function getStockMovements(
  venueId: string,
  rawMaterialId: string,
  options?: StockMovementFilters & {
    limit?: number
  },
) {
  const movements = await prisma.rawMaterialMovement.findMany({
    where: buildStockMovementsWhereClause(venueId, rawMaterialId, options),
    // `createdAt` alone is not unique — bulk movements written in the same transaction share a
    // timestamp to the millisecond, and a non-unique sort drops rows across pages silently.
    // `id` is the tiebreaker.
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: options?.limit || 100,
  })

  return movements
}

/**
 * Row count for the kardex export, using the SAME filter builder as the listing. The
 * controller counts before building so it can refuse a file that would be truncated — a
 * truncated export reads as complete, which is the failure nobody reports.
 */
export async function countStockMovementsForExport(
  venueId: string,
  rawMaterialId: string,
  filters?: StockMovementFilters,
): Promise<number> {
  return prisma.rawMaterialMovement.count({
    where: buildStockMovementsWhereClause(venueId, rawMaterialId, filters),
  })
}

/**
 * Kardex rows for the export: the SAME listing the screen calls, plus the two things the
 * report is actually read for — WHICH material and WHO moved it.
 *
 * Both need resolving here rather than through an `include`: the listing returns bare
 * movement rows, and `RawMaterialMovement.createdBy` is a plain staff id with no Prisma
 * relation behind it, so the names take their own scoped lookups. `limit` comes from the
 * caller's cap; leaving it out inherits the listing's default page size of 100 and hands
 * over a fraction of the year as if it were the year.
 *
 * Merma (Codex P3-2, spec §4.6): cada renglón con folio trae el folio, su código de motivo y la
 * cantidad «sin existencia» — ésta sólo en el primer movimiento del folio, la MISMA ancla que el
 * Historial (`wasteHistoryFields`) —, así la declaración se reconstruye sumando por folio. Los folios
 * salen de UNA consulta acotada por los ids de esta página (sin N+1); un kardex sin merma no la paga.
 */
export async function fetchStockMovementsForExport(
  venueId: string,
  rawMaterialId: string,
  filters: StockMovementFilters | undefined,
  limit: number,
) {
  const movements = await getStockMovements(venueId, rawMaterialId, { ...filters, limit })

  const staffIds = Array.from(new Set(movements.map(m => m.createdBy).filter((id): id is string => Boolean(id))))

  // Scoped to the venue like every other query: a staff id read off a movement row still gets
  // checked against this venue's roster before its name is printed. Skipped entirely when no
  // movement carries an author, so a system-generated kardex costs one query, not two.
  const staffPromise: Promise<{ id: string; firstName: string; lastName: string }[]> =
    staffIds.length > 0
      ? prisma.staff.findMany({
          where: { id: { in: staffIds }, venues: { some: { venueId } } },
          select: { id: true, firstName: true, lastName: true },
        })
      : Promise.resolve([])

  const reportIds = Array.from(new Set(movements.map(m => m.wasteReportId).filter((id): id is string => Boolean(id))))
  const reportsPromise =
    reportIds.length > 0
      ? prisma.inventoryWasteReport.findMany({
          where: { id: { in: reportIds }, venueId },
          take: reportIds.length,
          select: {
            id: true,
            reasonCode: true,
            unrecordedQuantity: true,
            rawMovements: { select: { id: true }, orderBy: { id: 'asc' }, take: 1 },
          },
        })
      : Promise.resolve([])

  const [rawMaterial, staff, reports] = await Promise.all([
    prisma.rawMaterial.findFirst({
      where: { id: rawMaterialId, venueId },
      select: { name: true },
    }),
    staffPromise,
    reportsPromise,
  ])

  const staffNameById = new Map(staff.map(s => [s.id, `${s.firstName} ${s.lastName}`.trim()]))
  const reportById = new Map(reports.map(report => [report.id, report]))

  return movements.map(movement => ({
    ...movement,
    rawMaterialName: rawMaterial?.name ?? '',
    staffName: movement.createdBy ? (staffNameById.get(movement.createdBy) ?? '') : '',
    ...wasteHistoryFields(
      movement.id,
      movement.wasteReportId,
      movement.wasteReportId ? (reportById.get(movement.wasteReportId) ?? null) : null,
      'rawMovements',
    ),
  }))
}

/**
 * Type for order item modifiers passed to inventory deduction functions
 * Contains the modifier details needed for inventory tracking
 */
export interface OrderModifierForInventory {
  quantity: number
  modifier: {
    id: string
    name: string
    groupId: string
    rawMaterialId: string | null
    quantityPerUnit: Decimal | null
    unit: Unit | null
    inventoryMode: ModifierInventoryMode
    /** Extra ligado a un platillo del menú (encargo 27771e): lo descuenta `deductInventoryForProduct`, no esta función. */
    linkedProductId?: string | null
  }
}

/**
 * Deduct stock for ADDITION modifiers in an order item
 * ADDITION modifiers add extra ingredients on top of the recipe
 * Example: "Extra Bacon" adds 30g bacon to a burger
 *
 * Note: SUBSTITUTION modifiers are handled in deductStockForRecipe
 */
export async function deductStockForModifiers(
  venueId: string,
  orderItemQuantity: number,
  orderModifiers: OrderModifierForInventory[],
  orderId: string,
  staffId?: string,
  postingLineId?: string,
  fence?: PostingFence,
): Promise<void> {
  for (const orderModifier of orderModifiers) {
    const { modifier, quantity: modifierQty } = orderModifier

    // Skip modifiers without inventory tracking
    if (!modifier.rawMaterialId || !modifier.quantityPerUnit) continue

    // Only process ADDITION modifiers here
    // SUBSTITUTION modifiers are handled in deductStockForRecipe
    if (modifier.inventoryMode !== 'ADDITION') continue

    // Calculate total quantity: modifier.quantityPerUnit × orderItem.quantity × modifier selection qty.
    // Convert from modifier.unit → rawMaterial.unit before deducting.
    const modRawMaterial = await prisma.rawMaterial.findUniqueOrThrow({
      where: { id: modifier.rawMaterialId },
      select: { id: true, name: true, unit: true },
    })
    const modifierUnit = modifier.unit ?? modRawMaterial.unit
    const totalInModifierUnit = modifier.quantityPerUnit.mul(orderItemQuantity).mul(modifierQty)
    // Mismo redondeo que la receta (`paraElAlmacen`): si no, el movimiento y la existencia se redondean cada uno por su lado.
    // A los 3 decimales del almacén, mínimo 0.001 (Codex D14 r2 #2: 0.4 g en kg salía 0.000 y quedaba «aplicado»).
    const totalQuantity = paraElAlmacen(toRawMaterialUnit(totalInModifierUnit, modifierUnit, modRawMaterial)).toNumber()

    await deductStockFIFO(venueId, modifier.rawMaterialId, totalQuantity, RawMaterialMovementType.USAGE, {
      reason: `Modifier: ${modifier.name}`,
      reference: orderId,
      createdBy: staffId,
      postingLineId,
      fence,
      // D14: la venta resta aunque falte insumo; el insumo queda en negativo (ver `pagarDeudaAlEntrar`).
      faltanteEnNegativo: true,
    })

    // Check for low stock after deduction
    await checkAndCreateLowStockAlert(venueId, modifier.rawMaterialId)
  }
}

/**
 * Helper function to check and create low stock alerts.
 * Exported so post-commit callers (e.g. el conteo físico móvil, que ya no
 * delega en adjustStock) generen la misma alerta que el resto del motor.
 */
export async function checkAndCreateLowStockAlert(venueId: string, rawMaterialId: string): Promise<void> {
  const rawMaterial = await prisma.rawMaterial.findUnique({
    where: { id: rawMaterialId },
  })

  if (!rawMaterial) return

  if (rawMaterial.currentStock.lessThanOrEqualTo(rawMaterial.reorderPoint)) {
    const existingAlert = await prisma.lowStockAlert.findFirst({
      where: {
        rawMaterialId,
        status: 'ACTIVE',
      },
    })

    if (!existingAlert) {
      // En cero O EN NEGATIVO (D14: una venta por receta puede dejarlo debajo de cero) el insumo está agotado.
      const alertType = rawMaterial.currentStock.lessThanOrEqualTo(0) ? 'OUT_OF_STOCK' : 'LOW_STOCK'

      await prisma.lowStockAlert.create({
        data: {
          venueId,
          rawMaterialId,
          alertType,
          threshold: rawMaterial.reorderPoint,
          currentLevel: rawMaterial.currentStock,
        },
      })

      // Send notification only if the raw material has notifications enabled
      if (rawMaterial.notifyOnLowStock) {
        await sendLowStockAlertNotification(
          venueId,
          rawMaterialId,
          alertType,
          rawMaterial.currentStock.toNumber(),
          rawMaterial.unit,
          rawMaterial.reorderPoint.toNumber(),
        )
      }
    }
  }
}

/**
 * Deduct stock based on recipe usage (called when order is completed)
 * Uses FIFO batch tracking for accurate cost tracking
 *
 * ✅ WORLD-CLASS: Supports variable ingredients that can be substituted by modifiers
 * Example: Recipe has "Whole Milk" but customer chose "Almond Milk" modifier
 *
 * 🔴 TODO-O-NADA (fase 3, 2026-08-13): las líneas de la receta se deducen dentro
 * de UNA sola transacción Serializable. Antes cada línea abría (y commiteaba) su
 * propia transacción vía deductStockFIFO: si la 5ª fallaba, las 4 anteriores ya
 * estaban deducidas y el inventario quedaba mal en silencio. El reintento por
 * conflicto transitorio vive AQUÍ (la receta completa) porque con la tx
 * envolvente nada commitea por separado — ver el comentario largo en
 * fifoBatch.service.ts.
 */
export async function deductStockForRecipe(
  venueId: string,
  productId: string,
  quantity: number,
  orderId: string,
  staffId?: string,
  orderModifiers?: OrderModifierForInventory[],
  postingLineId?: string,
  fence?: PostingFence,
) {
  const recipe = await prisma.recipe.findUnique({
    where: { productId },
    include: {
      product: true,
      lines: {
        include: {
          rawMaterial: true,
          linkedModifierGroup: true,
        },
      },
    },
  })

  if (!recipe) {
    // No recipe = no deduction needed
    return
  }

  const applicableLines = recipe.lines.filter(line => !line.isOptional)
  if (applicableLines.length === 0) {
    return
  }

  // Capture per-ingredient deductions for the audit log so the activity feed
  // can show "Sold 1x Hazelnut treat → 62g Proteina, 21g Sarais, 125g Dátiles".
  // Construida DENTRO del intento de transacción: un reintento la reinicia, así
  // el trace nunca duplica líneas de un intento abortado.
  const deductionTrace = await withSerializableRetry(
    async tx => {
      const trace: Array<{ rawMaterialId: string; ingredient: string; quantity: number; unit: string }> = []
      // Un extra que sustituye a dos renglones descuenta UNA vez, como los vales de área (hz:e8fc64b1:D5). Por posición: «2 de Cochinita»
      // pueden ser dos veces el mismo extra.
      const yaSustituyo = new Set<number>()

      for (const line of applicableLines) {
        // ✅ Check if this is a variable ingredient that can be substituted
        if (line.isVariable && line.linkedModifierGroupId && orderModifiers?.length) {
          // Cada SUSTITUCIÓN elegida del grupo ligado descuenta lo suyo (encargo a508f4): «2 de Cochinita + 1 de Papa» son tres
          // renglones y descuentan tres veces, igual que las ADICIONES. Antes sólo contaba la primera (`find`).
          const elegidas = orderModifiers.flatMap((om, posicion) =>
            om.modifier.groupId === line.linkedModifierGroupId &&
            om.modifier.inventoryMode === 'SUBSTITUTION' &&
            om.modifier.rawMaterialId &&
            om.modifier.quantityPerUnit
              ? [posicion]
              : [],
          )

          for (const posicion of elegidas) {
            if (yaSustituyo.has(posicion)) continue
            yaSustituyo.add(posicion)
            const substitutionModifier = orderModifiers[posicion]
            // Use modifier's ingredient instead of recipe default. Convert from
            // modifier.unit → rawMaterial.unit (modifier may declare grams while
            // the raw material is stored in kilograms or vice-versa).
            const subRawMaterial = await tx.rawMaterial.findUniqueOrThrow({
              where: { id: substitutionModifier.modifier.rawMaterialId! },
              select: { id: true, name: true, unit: true },
            })
            const subModifierUnit = substitutionModifier.modifier.unit ?? subRawMaterial.unit
            const totalQtyInRecipeUnit = substitutionModifier.modifier.quantityPerUnit!.mul(quantity).mul(substitutionModifier.quantity)
            const totalQty = paraElAlmacen(toRawMaterialUnit(totalQtyInRecipeUnit, subModifierUnit, subRawMaterial)).toNumber() // mínimo 0.001, como la receta base

            await deductStockFIFOInTx(tx, venueId, substitutionModifier.modifier.rawMaterialId!, totalQty, RawMaterialMovementType.USAGE, {
              reason: `Substitution: ${substitutionModifier.modifier.name} for ${recipe.product?.name}`,
              reference: orderId,
              createdBy: staffId,
              postingLineId,
              fence,
              faltanteEnNegativo: true, // D14: la venta resta aunque falte insumo
            })

            trace.push({
              rawMaterialId: substitutionModifier.modifier.rawMaterialId!,
              ingredient: `${subRawMaterial.name} (substituted via ${substitutionModifier.modifier.name})`,
              quantity: totalQty,
              unit: subRawMaterial.unit,
            })
          }
          if (elegidas.length > 0) continue // Skip default ingredient - it was substituted
        }

        // Use default recipe ingredient (no substitution or not a variable ingredient).
        // Convert RecipeLine.unit → rawMaterial.unit so that "0.062 KILOGRAM"
        // becomes "62 GRAM" when the raw material is stored in grams.
        const deductionInRecipeUnit = porPorcion(line.quantity, recipe.portionYield).mul(quantity) // la tanda ÷ lo que rinde × vendidas (D13)
        const deductionQuantity = paraElAlmacen(toRawMaterialUnit(deductionInRecipeUnit, line.unit, line.rawMaterial)).toNumber()

        // Use FIFO to deduct from oldest batches — within the enveloping tx
        await deductStockFIFOInTx(tx, venueId, line.rawMaterialId, deductionQuantity, RawMaterialMovementType.USAGE, {
          reason: `Sold ${quantity}x ${recipe.product?.name || 'product'}`,
          reference: orderId,
          createdBy: staffId,
          postingLineId,
          fence,
          // D14 (founder, 2-dic: «Sí, que reste»): una venta cobrada es un hecho. Lo que los lotes no cubren se resta igual y el
          // insumo queda en negativo; antes la receta entera se revertía, la línea del vale quedaba FAILED y no restaba nada.
          faltanteEnNegativo: true,
        })

        trace.push({
          rawMaterialId: line.rawMaterialId,
          ingredient: line.rawMaterial.name,
          quantity: deductionQuantity,
          unit: line.rawMaterial.unit,
        })
      }

      return trace
    },
    {
      // La receta completa (~10 insumos) comparte una tx: presupuesto un poco
      // mayor que el de un insumo suelto, mismo criterio de pocos reintentos
      // cortos (esto vive en la ruta del cobro).
      timeoutMs: 15_000,
      maxRetries: 3,
      baseDelayMs: 40,
      // Un cruce con otra transacción de los mismos insumos (40P01) también se repite, con este mismo lazo (hz:a66e7173:D1).
      reintentarInterbloqueo: true,
      etiqueta: 'deductStockForRecipe',
    },
  )

  // Las alertas de stock bajo se revisan DESPUÉS del commit: dentro de la tx
  // leerían estado sin commitear (o de un intento abortado) y mandan
  // notificaciones que no se pueden deshacer con un rollback.
  const alertedMaterialIds = new Set(deductionTrace.map(d => d.rawMaterialId))
  for (const rawMaterialId of alertedMaterialIds) {
    await checkAndCreateLowStockAlert(venueId, rawMaterialId)
  }

  // Single audit entry per order/product for the whole deduction. This is the
  // bridge ActivityLog was missing for sale events — without it there's no
  // searchable trail of "what got consumed when this order was paid".
  if (deductionTrace.length > 0) {
    logAction({
      venueId,
      staffId,
      action: 'INVENTORY_DEDUCTED_FOR_SALE',
      entity: 'Order',
      entityId: orderId,
      data: {
        productId,
        productName: recipe.product?.name,
        portionsSold: quantity,
        ingredients: deductionTrace,
      },
    })
  }
}

/**
 * Row count for the export, using the SAME filter builder as `getRawMaterials`. The controller
 * counts before building so it can refuse a file that would be truncated — a truncated export
 * reads as complete, which is the failure nobody reports.
 *
 * ⚠️ With `lowStock` on this is an UPPER BOUND, not the row count: that filter is applied in
 * memory (it compares `currentStock` against `reorderPoint`, two columns of the same row, which
 * Prisma cannot express). Refusing on an upper bound would 413 a fifty-row file, so the caller
 * has to fall back to counting the fetched rows — see `exportRawMaterials`.
 */
export async function countRawMaterialsForExport(venueId: string, filters?: RawMaterialFilters): Promise<number> {
  return prisma.rawMaterial.count({ where: buildRawMaterialsWhereClause(venueId, filters) })
}
