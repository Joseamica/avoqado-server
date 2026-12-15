import { Unit } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import { areUnitsCompatible, convertUnit } from '../../utils/unitConversion'

export type RecipeCostCalculationErrorCode =
  | 'INVALID_PORTION_YIELD'
  | 'INVALID_LINE_QUANTITY'
  | 'INVALID_LINE_COST'
  | 'INCOMPATIBLE_LINE_UNIT'

export class RecipeCostCalculationError extends Error {
  constructor(
    public readonly code: RecipeCostCalculationErrorCode,
    public readonly lineId?: string,
  ) {
    super(code)
    Object.setPrototypeOf(this, new.target.prototype)
  }
}

/**
 * Lo que UNA porción lleva de un renglón de la receta (D13). Las cantidades de la receta son de la TANDA, y la tanda rinde
 * `portionYield` porciones («Porciones por receta»): todo lo que descuenta, repone, aparta o cuenta existencias por pieza
 * vendida pasa por aquí. Un rinde vacío o inválido cuenta como 1: el costo lo rechaza, pero una venta nunca se frena por eso.
 */
export function porPorcion(quantity: Decimal.Value, portionYield: number | null | undefined): Decimal {
  return new Decimal(quantity).div(rindeValido(portionYield))
}

function rindeValido(portionYield: number | null | undefined): number {
  return typeof portionYield === 'number' && Number.isSafeInteger(portionYield) && portionYield > 0 ? portionYield : 1
}

/**
 * Cuántas piezas completas alcanzan con `stock` si la tanda usa `tanda` (ya en la unidad del insumo) y rinde `portionYield`.
 * Una sola división, `stock × rinde ÷ tanda`: dividir primero entre el rinde deja un periódico (0.100 ÷ 6) que pierde la última
 * pieza justa, y en `Number` 0.15 / 0.05 = 2.999… (Codex D13 r1 #7 y r2 #3). Tanda 0 = no limita; existencia negativa = 0.
 */
/** El mismo techo que una existencia Decimal(12,3): 999,999,999. Cabe en el Int de Kotlin (2,147,483,647). */
export const TOPE_DE_PIEZAS = 999_999_999

export function piezasQueAlcanzan(stock: Decimal.Value, tanda: Decimal.Value, portionYield: number | null | undefined): number {
  const t = new Decimal(tanda)
  if (t.lte(0)) return Infinity
  const piezas = new Decimal(stock).mul(rindeValido(portionYield)).div(t).floor().toNumber()
  // Nunca −N (un insumo en negativo, D14) ni más que TOPE_DE_PIEZAS: ANDROID, WINDOWS y la TPV leen el número como Int de
  // Kotlin y uno mayor tumba la lectura del catálogo entero (Codex, auditoría de apps viejas, 2-dic).
  return Math.min(TOPE_DE_PIEZAS, Math.max(0, piezas))
}

/**
 * Lo que sale (o vuelve) del almacén por una receta, a los 3 decimales de la existencia, los lotes, los movimientos y los
 * apartados (Decimal(12,3)). Sin esto, 0.0015 kg se guardaba como −0.002 en el movimiento y la existencia bajaba 0.001, y un
 * apartado de 0.0004 kg quedaba en 0 y el vale no salía (Codex D13 r1 #1 y #6). Si la receta pide algo, nunca sale 0: mínimo
 * 0.001 (más vale que un insumo diminuto se acabe un poco antes a que nunca baje).
 */
// ponytail: 3 decimales como las columnas Decimal(12,3); residuo ≤ 0.001 de la unidad por operación (founder «A», 2-dic). Más
// precisión = migrar unas 30 columnas de inventario, sólo si un cliente lo pide.
export function paraElAlmacen(quantity: Decimal.Value): Decimal {
  const q = new Decimal(quantity)
  if (q.lte(0)) return q
  const redondeado = q.toDecimalPlaces(3, Decimal.ROUND_HALF_UP)
  return redondeado.isZero() ? new Decimal('0.001') : redondeado
}

/** Smallest quantity RecipeLine.quantity Decimal(12,3) can still store. */
export const MIN_STORABLE_RECIPE_QUANTITY = '0.001'

const RECIPE_QUANTITY_SCALE = 3

/**
 * Would Postgres still hold this quantity once it lands in Decimal(12,3)?
 *
 * A value below 0.0005 is accepted by every "positive number" check and then
 * stored as 0, after which this calculator rejects the line on EVERY later
 * mutation and the recipe can no longer be edited (Testarudo Cafe,
 * 2026-09-04). The Zod schema is the friendly boundary check; this one exists
 * because recipe lines are also written by callers that never see it — the
 * chatbot action engine today, an import or MCP tool tomorrow.
 */
export function storesAsNonzeroRecipeQuantityV1(quantity: Decimal | number | string): boolean {
  const value = new Decimal(quantity)
  return value.isFinite() && value.toDecimalPlaces(RECIPE_QUANTITY_SCALE, Decimal.ROUND_HALF_UP).gt(0)
}

/** Largest quantity a Decimal(12,3) column (RecipeLine.quantity, Modifier.quantityPerUnit) stores. */
const MAX_STORABLE_QUANTITY = '999999999.999'
export const CANTIDAD_MUY_GRANDE = 'es demasiado grande: el máximo es 999,999,999.999'

/** Recipe.totalCost, RecipeLine.costPerServing and Modifier.cost are Decimal(10,4): a cost above this answered 500 (hz:090f52b0:D2). */
export function fitsRecipeCostColumnV1(cost: Decimal | number | string): boolean {
  const value = new Decimal(cost)
  return value.isFinite() && value.toDecimalPlaces(RECIPE_COST_SCALE, Decimal.ROUND_HALF_UP).abs().lte('999999.9999')
}

/** Does it fit the column once Postgres rounds it? A larger one reached the database and answered 500 (hz:090f52b0:D2). */
export function fitsQuantityColumnV1(quantity: Decimal | number | string): boolean {
  const value = new Decimal(quantity)
  return value.isFinite() && value.toDecimalPlaces(RECIPE_QUANTITY_SCALE, Decimal.ROUND_HALF_UP).lte(MAX_STORABLE_QUANTITY)
}

export interface RecipeCostLineDescriptionV1 {
  id: string
  ingredientName: string
}

/**
 * Spanish, actionable text for a cost error raised by an already-persisted
 * graph. The dashboard prints the AppError message verbatim, so a generic
 * "Recipe cost inputs are invalid" left the operator with no way to know which
 * of the existing lines was blocking the save (Testarudo Cafe, 2026-09-04).
 */
export function describeRecipeCostErrorV1(error: RecipeCostCalculationError, lines: readonly RecipeCostLineDescriptionV1[]): string {
  // WHY: A missing name must never degrade into a printed line id — that is
  // noise to the operator and leaks an internal identifier into the UI.
  const ingredient = lines.find(line => line.id === error.lineId)?.ingredientName
  const subject = ingredient ? `"${ingredient}"` : 'uno de los ingredientes'

  switch (error.code) {
    case 'INVALID_PORTION_YIELD':
      return 'El rendimiento de la receta (cuántas porciones salen) debe ser un número entero mayor a 0. Corrígelo en la receta para poder guardar.'
    case 'INVALID_LINE_QUANTITY':
      return `La cantidad de ${subject} en esta receta quedó en 0. Edita ese renglón y ponle al menos ${MIN_STORABLE_RECIPE_QUANTITY}, o quítalo de la receta.`
    case 'INVALID_LINE_COST':
      return `El costo de ${subject} es negativo. Corrígelo en Inventario → Ingredientes para poder guardar la receta.`
    case 'INCOMPATIBLE_LINE_UNIT':
      return `La unidad de ${subject} en la receta no es compatible con la unidad en la que se almacena ese ingrediente (peso con peso, volumen con volumen). Corrige la unidad de ese renglón.`
  }
}

export interface RecipeCostLineV1 {
  id: string
  quantity: Decimal
  unit: Unit
  rawMaterial: {
    unit: Unit
    costPerUnit: Decimal
  }
}

export interface RecipeCostResultV1 {
  batchCost: Decimal
  costPerPortion: Decimal
  lines: Array<{ id: string; costPerServing: Decimal }>
}

const RECIPE_COST_SCALE = 4

function roundRecipeCost(value: Decimal): Decimal {
  // WHY: Recipe and RecipeLine persist Decimal(10,4); explicit HALF_UP makes
  // read-only readiness and legacy recalculation byte-consistent at that edge.
  return value.toDecimalPlaces(RECIPE_COST_SCALE, Decimal.ROUND_HALF_UP)
}

/**
 * Pure recipe-cost truth shared by legacy mutation and H1 readiness reads.
 * Recipe.totalCost is deliberately returned per portion, never per batch.
 */
export function calculateRecipeCostV1(input: { portionYield: number; lines: readonly RecipeCostLineV1[] }): RecipeCostResultV1 {
  // WHY: A zero/fractional yield cannot represent portions and must not be
  // silently replaced with one because that hides invalid PREPARED_DISH data.
  if (!Number.isSafeInteger(input.portionYield) || input.portionYield <= 0) {
    throw new RecipeCostCalculationError('INVALID_PORTION_YIELD')
  }
  const yieldDecimal = new Decimal(input.portionYield.toString())
  let batchCost = new Decimal('0')
  const unroundedLineCosts: Array<{ id: string; costPerServing: Decimal }> = []

  for (const line of input.lines) {
    // WHY: Nonpositive quantities and negative costs must become readiness
    // findings; a zero-cost ingredient remains a valid reviewed business value.
    if (!line.quantity.isFinite() || line.quantity.lte(0)) {
      throw new RecipeCostCalculationError('INVALID_LINE_QUANTITY', line.id)
    }
    if (!line.rawMaterial.costPerUnit.isFinite() || line.rawMaterial.costPerUnit.lt(0)) {
      throw new RecipeCostCalculationError('INVALID_LINE_COST', line.id)
    }
    if (line.unit !== line.rawMaterial.unit && !areUnitsCompatible(line.unit, line.rawMaterial.unit)) {
      throw new RecipeCostCalculationError('INCOMPATIBLE_LINE_UNIT', line.id)
    }

    // WHY: costPerUnit is denominated in the raw-material base unit, so the
    // recipe quantity must be converted before Decimal multiplication.
    const quantityInRawMaterialUnit =
      line.unit === line.rawMaterial.unit ? new Decimal(line.quantity) : convertUnit(line.quantity, line.unit, line.rawMaterial.unit)
    const lineBatchCost = quantityInRawMaterialUnit.mul(line.rawMaterial.costPerUnit)
    batchCost = batchCost.add(lineBatchCost)
    unroundedLineCosts.push({ id: line.id, costPerServing: lineBatchCost.div(yieldDecimal) })
  }

  return {
    batchCost: roundRecipeCost(batchCost),
    costPerPortion: roundRecipeCost(batchCost.div(yieldDecimal)),
    lines: unroundedLineCosts.map(line => ({ ...line, costPerServing: roundRecipeCost(line.costPerServing) })),
  }
}
