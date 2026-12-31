import { Product, Prisma, ProductType } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import AppError, { BadRequestError, ConflictError } from '../../errors/AppError'
import { deleteFileFromStorage, estaEnLaCarpetaDelNegocio } from '../storage.service'
import logger from '../../config/logger'
import socketManager from '../../communication/sockets'
import { logAction } from './activity-log.service'
import { NOMBRE_DE_PRODUCTO_OBLIGATORIO } from '../../schemas/dashboard/menu.schema'
import { resolverMarca } from '../menus/marcaDelProducto'
import { rearmCustomerReturnPostingsInTx } from '../inventory/inventoryPosting.service'
import {
  ensureQuantityInventoryRow,
  inventoryMethodForNewProduct,
  costoGuardadoError,
  costoViejoNoAplica,
  isNonInventoriable,
  NON_INVENTORIABLE_MESSAGE,
  aceptaPrecioCero,
  PRECIO_MAYOR_A_CERO,
} from './quantityInventoryRow'
import { areUnitsCompatible, convertUnit } from '../../utils/unitConversion'
import { piezasQueAlcanzan, porPorcion } from './recipe-cost-calculator'
import type { CatalogActor } from '../../types/master-catalog'
import {
  assertLegacyCatalogGovernanceForVenue,
  assertLegacyProductReferencesForVenue,
  assertLegacyCatalogProductUpdateGovernance,
  writeLegacyServiceProductCreationAuditForVenue,
} from '../master-catalog/catalogGovernance.service'
import { normalizarIvaDeProducto, traducirErrorDeIva } from '../fiscal/normalizarIvaDeProducto'
import { bloquearParaCambiarIva } from '../fiscal/exclusionContable'
import { encenderBajoCandados, prepararEncendido, registrarCambioDeIva, type OrigenIva } from '../fiscal/encendidoIva.service'
import type { IvaTratamiento } from '../fiscal/ivaTratamiento'
import { quedaHecho } from '@/utils/quedaHecho'
import { isRetryableDbError } from '../../utils/serializableRetry'
import { ajustarParejaAlProducto } from '../commerce-channels/shopify/shopify.store.service'
import { productGroupInclude, withVariantFields } from '../product-variants/variantPayload'
import { assertLooseProductForModifiers, assertNoGroupOwnedChanges } from '../product-variants/groupOwnedFields'
import { groupOwnedFieldError, isGroupWriterViolation } from '../product-variants/variantErrors'
import { exigirGrupoVendible } from '../menus/minimoDelGrupo'
import { etiquetaDelEstadoDeLaOrden } from '../shared/etiquetasDeCompra'
import { revisarLugaresReservados } from '../reservation/lugaresReservados'
import { lugaresDelMapa } from '../reservation/classBooking.service'
import { actualizarLoPublicadoEnLosPases } from '../aggregators/passSessionSync'
import { exigirTipoFijo } from '../reservation/tipoFijo'

export interface CreateProductDto {
  name: string
  description?: string
  /** Marca (hz:5fad4f26:D18), sólo para reportes. Vacía o null = sin marca; se guarda con `resolverMarca`. */
  brand?: string | null
  price: number
  type: ProductType
  imageUrl?: string
  sku: string
  gtin?: string
  categoryId: string
  modifierGroupIds?: string[]

  // ═══════════════════════════════════════════════════════════════
  // Square-aligned contextual fields
  // ═══════════════════════════════════════════════════════════════
  isAlcoholic?: boolean // Only for FOOD_AND_BEV
  kitchenName?: string // Short name for kitchen display (max 50)
  abbreviation?: string // Ultra-short text for POS (max 24)
  duration?: number // Minutes (for SERVICE, APPOINTMENTS_SERVICE)
  bufferAfterMin?: number // Tiempo de limpieza DESPUÉS del servicio: aparta agenda, no mueve la hora del cliente
  soldByWeight?: boolean // Venta por peso: price = precio POR KG; forces unit KILOGRAM

  // Event fields
  eventDate?: string | Date
  eventTime?: string
  eventEndTime?: string
  eventCapacity?: number
  eventLocation?: string

  // Digital fields
  downloadUrl?: string
  downloadLimit?: number
  fileSize?: string

  // Donation fields
  suggestedAmounts?: number[]
  allowCustomAmount?: boolean
  donationCause?: string

  // Credit Packs
  allowCreditRedemption?: boolean
  requireCreditForBooking?: boolean
  upfrontPolicy?: 'inherit' | 'required' | 'at_venue' | 'optional'

  // General-purpose duration
  durationMinutes?: number

  // Campos fiscales SAT (CFDI 4.0)
  satProductKey?: string | null
  satUnitKey?: string | null
  objetoImp?: '01' | '02' | '03' | '04'
  // IVA por producto: el único valor que se escribe (ver normalizarIvaDeProducto).
  // `taxRate` sigue existiendo aquí sólo para que un cliente viejo (que aún manda la
  // tasa cruda) pueda seguir siendo interpretado — nunca se escribe directo a la BD.
  taxRate?: number
  ivaTratamiento?: string

  // Estación de impresión (ruteo de comandas)
  printStationId?: string | null

  // Inventario (el esquema de alta ya los acepta; mismos tipos que UpdateProductDto)
  trackInventory?: boolean
  inventoryMethod?: 'QUANTITY' | 'RECIPE' | null
}

export interface UpdateProductDto {
  // Versión que el panel obtuvo en su paso anterior: si el producto cambió en medio, 409 PRODUCT_CHANGED. No es un campo del producto.
  // Estricta a propósito: coincidir en los campos pedidos NO prueba que sea una repetición (Codex r2 de la ronda 5); por eso el panel
  // no reintenta solo las peticiones que llevan versión.
  expectedUpdatedAt?: string
  // hz:2cf27d4c:D3 · ¿El precio y el costo que se escriben son por pieza (false) o por kilo (true)? Si el producto ya no se vende así, 409
  // PRODUCT_CHANGED: $25 por pieza no puede quedar como $25 por kilo. Tampoco es un campo del producto.
  expectedSoldByWeight?: boolean
  // Lo mismo para el inventario (null = no llevaba, aunque conserve el método: ANDROID lo apaga así): cambiar el mínimo no regresa «por cantidad», borrando la receta, lo que otro ya
  // convirtió. Tampoco es un campo del producto.
  expectedInventoryMethod?: 'QUANTITY' | 'RECIPE' | null
  name?: string
  description?: string
  /** Marca (hz:5fad4f26:D18), sólo para reportes. Vacía o null = sin marca; se guarda con `resolverMarca`. */
  brand?: string | null
  price?: number
  type?: ProductType
  imageUrl?: string | null
  sku?: string
  gtin?: string | null
  categoryId?: string
  modifierGroupIds?: string[]
  active?: boolean
  displayOrder?: number
  trackInventory?: boolean
  inventoryMethod?: 'QUANTITY' | 'RECIPE' | null

  // ═══════════════════════════════════════════════════════════════
  // Square-aligned contextual fields
  // ═══════════════════════════════════════════════════════════════
  isAlcoholic?: boolean
  kitchenName?: string | null
  abbreviation?: string | null
  duration?: number | null
  bufferAfterMin?: number | null
  soldByWeight?: boolean // Venta por peso: al activarlo, price = precio POR KG y unit se fuerza a KILOGRAM
  cost?: number | null // Costo por unidad de venta (pieza, o kilo si se vende por peso). hz:fadcb147:D29
  unit?: string | null // Unidad de medida (forzada a KILOGRAM cuando soldByWeight pasa a true)

  // Event fields
  eventDate?: string | Date | null
  eventTime?: string | null
  eventEndTime?: string | null
  eventCapacity?: number | null
  eventLocation?: string | null

  // Digital fields
  downloadUrl?: string | null
  downloadLimit?: number | null
  fileSize?: string | null

  // Donation fields
  suggestedAmounts?: number[]
  allowCustomAmount?: boolean
  donationCause?: string | null

  // Credit Packs
  allowCreditRedemption?: boolean
  requireCreditForBooking?: boolean
  upfrontPolicy?: 'inherit' | 'required' | 'at_venue' | 'optional'

  // Mapa de lugares de una clase (null = sin mapa) y la huella del aviso LUGARES_RESERVADOS que aceptó quien edita (hz:3558a552:D6)
  layoutConfig?: Prisma.InputJsonObject | null
  lugaresReservadosVistos?: string

  // General-purpose duration
  durationMinutes?: number | null

  // Campos fiscales SAT (CFDI 4.0)
  satProductKey?: string | null
  satUnitKey?: string | null
  objetoImp?: '01' | '02' | '03' | '04'
  // IVA por producto: ver el comentario homólogo en CreateProductDto.
  taxRate?: number
  ivaTratamiento?: string

  // Estación de impresión (ruteo de comandas)
  printStationId?: string | null
}

export interface ReorderProductsDto {
  id: string
  displayOrder: number
}

// ═══════════════════════════════════════════════════════════════
// PRODUCT TYPE VALIDATION (Square-aligned)
// ═══════════════════════════════════════════════════════════════

/**
 * Types that CANNOT track inventory (services, digital, donations)
 */
const _NO_INVENTORY_TYPES: ProductType[] = ['SERVICE', 'APPOINTMENTS_SERVICE', 'CLASS', 'DIGITAL', 'DONATION']

/**
 * Validate product data based on its type (Square-aligned rules)
 */
function validateProductByType(data: CreateProductDto | UpdateProductDto, _isUpdate: boolean = false): void {
  // Aquí y no sólo en el esquema: la IA conectada y las altas por lote entran directo al servicio.
  if (data.name !== undefined && !data.name.trim()) throw new BadRequestError(NOMBRE_DE_PRODUCTO_OBLIGATORIO)

  const type = data.type

  if (!type) return // Type not being changed in update

  // Kitchen name validation (max 50 chars)
  if (data.kitchenName && data.kitchenName.length > 50) {
    throw new AppError('El nombre para cocina debe tener 50 caracteres o menos', 400)
  }

  // Abbreviation validation (max 24 chars, like Square)
  if (data.abbreviation && data.abbreviation.length > 24) {
    throw new AppError('La abreviatura debe tener 24 caracteres o menos', 400)
  }

  // Duration validation (1-1440 minutes = 1 min to 24 hours)
  if (data.duration !== undefined && data.duration !== null) {
    if (data.duration < 1 || data.duration > 1440) {
      throw new AppError('La duración debe ser de 1 a 1440 minutos', 400)
    }
  }

  // Buffer post-servicio (0-240 minutos). Cuatro horas ya es un turno completo.
  if (data.bufferAfterMin !== undefined && data.bufferAfterMin !== null) {
    if (data.bufferAfterMin < 0 || data.bufferAfterMin > 240) {
      throw new AppError('El tiempo de limpieza debe estar entre 0 y 240 minutos', 400)
    }
  }

  // Type-specific validations
  switch (type) {
    case 'FOOD_AND_BEV':
      // isAlcoholic is optional, defaults to false
      break

    case 'SERVICE':
    case 'APPOINTMENTS_SERVICE':
      // Services cannot track inventory
      if ('trackInventory' in data && data.trackInventory === true) {
        throw new AppError('Los servicios no llevan inventario', 400)
      }
      break

    case 'EVENT':
      // Event date is recommended but not strictly required (can be TBD)
      // Capacity validation
      if (data.eventCapacity !== undefined && data.eventCapacity !== null && data.eventCapacity < 1) {
        throw new AppError('El cupo del evento debe ser de al menos 1', 400)
      }
      break

    case 'DIGITAL':
      // Digital products cannot track inventory (infinite by nature)
      if ('trackInventory' in data && data.trackInventory === true) {
        throw new AppError('Los productos digitales no llevan inventario', 400)
      }
      // Download URL is recommended but can be added later
      break

    case 'DONATION':
      // Donations cannot track inventory
      if ('trackInventory' in data && data.trackInventory === true) {
        throw new AppError('Las donaciones no llevan inventario', 400)
      }
      // Suggested amounts validation
      if (data.suggestedAmounts) {
        for (const amount of data.suggestedAmounts) {
          if (amount <= 0) {
            throw new AppError('Los montos sugeridos de donación deben ser positivos', 400)
          }
        }
      }
      break

    case 'REGULAR':
    case 'OTHER':
      // No special validations
      break

    // Legacy types (deprecated but still valid for backwards compatibility)
    case 'FOOD':
    case 'BEVERAGE':
    case 'ALCOHOL':
    case 'RETAIL':
      // Allow but log deprecation warning
      logger.warn(`Using deprecated product type: ${type}. Consider migrating to Square-aligned types.`)
      break
  }
}

/**
 * Normalize product type for legacy compatibility
 * Maps legacy types to new Square-aligned types for queries
 */
export function normalizeProductType(type: ProductType): ProductType {
  const legacyMap: Record<string, ProductType> = {
    FOOD: 'FOOD_AND_BEV',
    BEVERAGE: 'FOOD_AND_BEV',
    ALCOHOL: 'FOOD_AND_BEV',
    RETAIL: 'REGULAR',
  }
  return (legacyMap[type] as ProductType) || type
}

/**
 * Calculate available portions from recipe (Toast POS pattern)
 *
 * Logic: For each ingredient, calculate how many complete portions can be made.
 * Return the MINIMUM (bottleneck ingredient determines max portions).
 *
 * Example:
 *   Burger recipe:
 *     - Beef: 3750g stock ÷ 250g per burger = 15 portions
 *     - Bun: 40 buns ÷ 2 per burger = 20 portions
 *     - Lettuce: 1500g ÷ 50g per burger = 30 portions
 *   Result: Math.min(15, 20, 30) = 15 burgers available
 */
function tandaEnUnidadDelInsumo(line: any): Prisma.Decimal {
  const q = new Prisma.Decimal(line.quantity ?? 0)
  const lineUnit = line.unit
  const rmUnit = line.rawMaterial?.unit ?? lineUnit
  return lineUnit !== rmUnit && areUnitsCompatible(lineUnit, rmUnit) ? convertUnit(q, lineUnit, rmUnit) : q
}

/**
 * Los renglones que limitan: los opcionales no (hz:67ccb3a5:D2), igual que la venta (`deductStockForRecipe`), la caja de la
 * TPV (`getProductInventoryStatus`) y Uber/Rappi (`menuSync`). Un aguacate opcional agotado no deja el producto en 0.
 * Si TODOS son opcionales, cuentan todos, como antes de D2: dejarlo en 0 hacía que la TPV dijera «No disponible» con insumos de
 * sobra (Codex, auditoría de apps viejas, 2-dic).
 */
function renglonesQueLimitan(recipe: any): any[] {
  const lines = recipe?.lines ?? []
  const obligatorios = lines.filter((line: any) => !line.isOptional)
  return obligatorios.length > 0 ? obligatorios : lines
}

function calculateAvailablePortions(recipe: any): number {
  const lines = renglonesQueLimitan(recipe)
  if (lines.length === 0) {
    return 0 // Receta sin renglones
  }

  const portionsPerIngredient = lines.map((line: any) => {
    // La tanda en la unidad del insumo (receta en kg, insumo en g: sin esto «9210 g / 0.062 kg» daba 148,544) y cuántas
    // piezas alcanzan con lo que rinde (D13). Tanda 0 = ingrediente que no limita.
    return piezasQueAlcanzan(line.rawMaterial?.currentStock ?? 0, tandaEnUnidadDelInsumo(line), recipe.portionYield)
  })

  // Return minimum (bottleneck ingredient)
  return Math.min(...portionsPerIngredient)
}

/**
 * Recipe shortage detail (identifies WHICH raw material limits a recipe).
 *
 * `calculateAvailablePortions` only returns the number of portions; this
 * surfaces the bottleneck ingredient + the ones that can't make even one
 * portion, so the TPV can tell the cashier exactly what to restock instead of
 * a generic "SIN INSUMOS". Mirrors the same math (incl. unit conversion).
 */
type IngredientShortage = {
  rawMaterialId: string
  name: string
  required: number
  available: number
  unit: string
  maxPortions: number
}

function computeRecipeShortage(recipe: any): {
  limitingIngredient: IngredientShortage | null
  insufficientIngredients: IngredientShortage[]
} {
  const lines = renglonesQueLimitan(recipe)
  if (lines.length === 0) {
    return { limitingIngredient: null, insufficientIngredients: [] }
  }

  const yields: IngredientShortage[] = lines
    .map((line: any): IngredientShortage | null => {
      const rm = line.rawMaterial
      const tanda = tandaEnUnidadDelInsumo(line)
      if (tanda.isZero()) return null // Tanda 0 = no limita (skip, same as calculateAvailablePortions)
      const stock = Number(rm?.currentStock ?? 0)
      return {
        rawMaterialId: rm?.id ?? '',
        name: rm?.name ?? 'Insumo',
        required: porPorcion(tanda, recipe.portionYield).toNumber(), // por pieza (D13)
        available: stock,
        unit: rm?.unit ?? line.unit,
        maxPortions: piezasQueAlcanzan(rm?.currentStock ?? 0, tanda, recipe.portionYield),
      }
    })
    .filter((y: IngredientShortage | null): y is IngredientShortage => y !== null)
    .sort((a: IngredientShortage, b: IngredientShortage) => a.maxPortions - b.maxPortions)

  if (yields.length === 0) {
    return { limitingIngredient: null, insufficientIngredients: [] }
  }

  return {
    limitingIngredient: yields[0], // bottleneck
    insufficientIngredients: yields.filter(y => y.maxPortions <= 0), // can't make even 1
  }
}

/**
 * Unified availability for a product (Toast POS pattern) — the single source of
 * truth used by getProducts / getProduct / getProductByBarcode so all three
 * return the same shape.
 *
 * - QUANTITY: availableQuantity = current stock; no ingredient detail.
 * - RECIPE: availableQuantity = min portions; plus limitingIngredient +
 *   insufficientIngredients so clients can explain WHAT ran out.
 * - not tracked: everything null (unlimited).
 */
// Exported: el POS móvil (product.mobile.controller) reutiliza EXACTAMENTE este
// cálculo para que iOS/Android expliquen QUÉ falta igual que el TPV/dashboard.
/**
 * Gramo entero: la báscula y `AreaTicketLine.weightKg` trabajan a 3 decimales,
 * así que redondear ahí evita que un binario como 8.064999… se arrastre a la UI.
 */
function roundKilos(kg: number): number {
  return Math.round(kg * 1000) / 1000
}

export function computeInventoryAvailability(product: any): {
  availableQuantity: number | null
  /**
   * Existencia sin truncar. Campo NUEVO y opcional: `availableQuantity` no puede
   * dejar de ser entero sin romper las apps ya instaladas, así que el decimal
   * viaja aparte y sólo lo lee quien lo entiende.
   */
  availableQuantityExact: number | null
  limitingIngredient: IngredientShortage | null
  insufficientIngredients: IngredientShortage[] | null
} {
  if (!product.trackInventory) {
    return { availableQuantity: null, availableQuantityExact: null, limitingIngredient: null, insufficientIngredients: null }
  }
  if (product.inventoryMethod === 'QUANTITY') {
    const currentStock = Number(product.inventory?.currentStock ?? 0)
    const floored = Math.floor(currentStock)
    // `availableQuantity` SIGUE SIENDO ENTERO a propósito: las apps instaladas
    // lo deserializan como Int y un 8.065 las rompería. Lo único que cambia es
    // que una existencia positiva jamás se reporta como 0 — 0.435 kg de jamón
    // se veía "agotado" con casi medio kilo en el mostrador.
    return {
      availableQuantity: product.soldByWeight && currentStock > 0 ? Math.max(floored, 1) : floored,
      // El valor real, para quien sepa leerlo. Por peso el decimal ES el
      // inventario: 8.065 kg no es "8".
      availableQuantityExact: product.soldByWeight ? roundKilos(currentStock) : floored,
      limitingIngredient: null,
      insufficientIngredients: null,
    }
  }
  if (product.inventoryMethod === 'RECIPE' && product.recipe) {
    const shortage = computeRecipeShortage(product.recipe)
    const portions = calculateAvailablePortions(product.recipe)
    return {
      availableQuantity: portions,
      // Las porciones ya son enteras; se expone igual para que el cliente no
      // tenga que preguntarse por qué a veces falta el campo.
      availableQuantityExact: portions,
      limitingIngredient: shortage.limitingIngredient,
      insufficientIngredients: shortage.insufficientIngredients,
    }
  }
  return { availableQuantity: null, availableQuantityExact: null, limitingIngredient: null, insufficientIngredients: null }
}

/**
 * Get all products for a venue (excluding soft-deleted)
 *
 * ✅ WORLD-CLASS: Calculates availableQuantity for both QUANTITY and RECIPE tracking
 * (Toast POS pattern - unified field for frontend display)
 */
export async function getProducts(
  venueId: string,
  options?: {
    includeRecipe?: boolean
    includeModifiers?: boolean
    includePricingPolicy?: boolean
    categoryId?: string
    orderBy?: 'displayOrder' | 'name'
  },
  // D2 (30-nov): la copia del catálogo lee la huella y los productos en UNA foto (`leerConSuVersion`).
  db: Prisma.TransactionClient = prisma,
): Promise<any[]> {
  // Heavy relations default ON (backward-compatible — this endpoint always loaded them). But this
  // one list query is fanned out to ~10 dashboard pages, and most only need id/name/price for a
  // dropdown (home, reservations, promotions, referrals). Loading EVERY product's modifier tree
  // AND recipe tree for those made GET /products slow on large catalogs (270-product venues →
  // "Request Closed Prematurely") and fragile under DB stress. Light callers now pass
  // includeRecipe:false / includeModifiers:false to skip the deep trees they don't use.
  const includeRecipe = options?.includeRecipe ?? true
  const includeModifiers = options?.includeModifiers ?? true
  const products = await db.product.findMany({
    where: {
      venueId,
      deletedAt: null, // Exclude soft-deleted products
      ...(options?.categoryId && { categoryId: options.categoryId }),
    },
    include: {
      category: true,
      inventory: true, // ✅ For QUANTITY tracking
      ...productGroupInclude, // Variantes: 4 campos opcionales del contrato (nunca `variants`)
      ...(includeModifiers && {
        modifierGroups: {
          include: {
            group: {
              include: {
                modifiers: { where: { active: true }, orderBy: { id: 'asc' as const } },
              },
            },
          },
          orderBy: { displayOrder: 'asc' as const },
        },
      }),
      ...(includeRecipe && {
        recipe: {
          include: {
            lines: {
              include: {
                rawMaterial: {
                  select: {
                    id: true,
                    name: true,
                    sku: true,
                    unit: true,
                    currentStock: true,
                    minimumStock: true,
                    avgCostPerUnit: true,
                    active: true,
                  },
                },
              },
            },
          },
        },
      }),
      // ✅ Include pricing policy for pricing analysis page
      ...(options?.includePricingPolicy && {
        pricingPolicy: true,
      }),
    },
    orderBy: options?.orderBy === 'name' ? { name: 'asc' } : { displayOrder: 'asc' },
  })

  // availableQuantity needs the recipe tree — only compute it when recipe was loaded. Light callers
  // (includeRecipe:false) don't use availableQuantity, so we skip the per-product availability work.
  const salida = includeRecipe ? products.map(product => ({ ...product, ...computeInventoryAvailability(product) })) : products
  return salida.map(sinFilaDeReceta).map(withVariantFields)
}

/**
 * hz:7dc9092c:D13: un producto que pasó a receta conserva su fila de cuando era por pieza (su historial). Esa fila no es su
 * existencia ni su mínimo: el panel («Stock Bajo», la ficha, el CSV del menú) y la terminal la reciben como antes de conservarla,
 * `null`. La existencia de una receta viaja en `availableQuantity`, que se calcula con el producto completo.
 */
function sinFilaDeReceta<T extends { inventoryMethod?: string | null; inventory?: unknown }>(product: T): T {
  return product.inventoryMethod === 'RECIPE' ? { ...product, inventory: null } : product
}

/**
 * Get a single product by ID (excluding soft-deleted)
 *
 * ✅ WORLD-CLASS: Calculates availableQuantity for both QUANTITY and RECIPE tracking
 * (Toast POS pattern - unified field for frontend display)
 */
export async function getProduct(venueId: string, productId: string): Promise<any> {
  const product = await prisma.product.findFirst({
    where: {
      id: productId,
      venueId,
      deletedAt: null, // Exclude soft-deleted products
    },
    include: {
      category: true,
      inventory: true, // ✅ For QUANTITY tracking
      ...productGroupInclude,
      modifierGroups: {
        include: {
          group: {
            include: {
              modifiers: { where: { active: true }, orderBy: { id: 'asc' as const } },
            },
          },
        },
        orderBy: { displayOrder: 'asc' },
      },
      // ✅ Include recipe for availableQuantity calculation
      recipe: {
        include: {
          lines: {
            include: {
              rawMaterial: {
                select: {
                  id: true,
                  name: true,
                  sku: true,
                  unit: true,
                  currentStock: true,
                  minimumStock: true,
                  avgCostPerUnit: true,
                  active: true,
                },
              },
            },
          },
        },
      },
    },
  })

  if (!product) {
    return null
  }

  // ✅ Calculate availableQuantity + ingredient shortage (Toast POS pattern)
  return withVariantFields(
    sinFilaDeReceta({
      ...product,
      ...computeInventoryAvailability(product), // availableQuantity + limitingIngredient + insufficientIngredients
    }),
  )
}

/**
 * Create a new product
 */
export async function createProduct(venueId: string, productData: CreateProductDto, actor: CatalogActor): Promise<Product> {
  // ✅ Validate product data based on type (Square-aligned)
  validateProductByType(productData)

  const { modifierGroupIds, ...productFields } = productData

  type CreatedProductWithRelations = Prisma.ProductGetPayload<{
    include: {
      category: true
      modifierGroups: {
        include: {
          group: true
        }
      }
    }
  }>

  // Plan 4: con un campo de IVA, la organización se bloquea PRIMERO (orden del catálogo), antes del cerco del negocio.
  const traeIva = [productFields.ivaTratamiento, productFields.taxRate, productFields.objetoImp].some(v => v !== undefined && v !== null)

  const createProductInTransaction = async (): Promise<CreatedProductWithRelations> =>
    prisma.$transaction(
      async tx => {
        if (traeIva) await bloquearParaCambiarIva(tx, { venueId })
        await assertLegacyCatalogGovernanceForVenue(tx, { venueId, operation: 'CREATE', willBeVendable: true, actor })
        await assertLegacyProductReferencesForVenue(tx, {
          venueId,
          categoryId: productFields.categoryId,
          printStationId: productFields.printStationId,
        })
        if (modifierGroupIds?.length) {
          // D16: un grupo archivado ya no se enlaza (la FK dejó de impedirlo). Va después de la guardia de catálogo, que ya tomó el
          // negocio `FOR NO KEY UPDATE`: un borrado en curso termina antes. No tomar aquí `FOR SHARE`: subir el candado es deadlock.
          const vivos = await tx.modifierGroup.count({ where: { id: { in: modifierGroupIds }, venueId, active: true } })
          if (vivos !== new Set(modifierGroupIds).size) throw new AppError('Grupo de modificadores no encontrado', 404)
          // hz:5fad4f26:D10 (Codex r1 #2): un grupo que la caja ya no puede cumplir no se liga al producto nuevo (en orden: candados).
          for (const id of [...new Set(modifierGroupIds)].sort()) await exigirGrupoVendible(tx, id)
        }
        const maxOrder = await tx.product.findFirst({
          where: { venueId },
          orderBy: { displayOrder: 'desc' },
          select: { displayOrder: true },
        })

        const displayOrder = (maxOrder?.displayOrder || 0) + 1

        // Marca (hz:5fad4f26:D18): bajo la guardia del catálogo (ya tomó el negocio), reusando la forma que ya usa el negocio.
        // Sin marca no viaja nada: el alta queda idéntica a la de siempre.
        const marca = productFields.brand != null ? await resolverMarca(tx, venueId, productFields.brand) : null

        // IVA por producto: sólo se escribe `ivaTratamiento` (nunca `taxRate`/`objetoImp`
        // directo) — el trigger de Product deriva la tupla. `actual = null` porque el
        // producto todavía no existe.
        const encendido = (await tx.venueIvaPorProducto.count({ where: { venueId } })) > 0

        let product: CreatedProductWithRelations
        try {
          product = await tx.product.create({
            data: {
              // Basic fields
              name: productFields.name,
              description: productFields.description,
              price: productFields.price,
              type: productFields.type,
              imageUrl: productFields.imageUrl,
              sku: productFields.sku,
              gtin: productFields.gtin,
              ...(marca !== null ? { brand: marca } : {}),
              categoryId: productFields.categoryId,
              printStationId: productFields.printStationId ?? null,
              venueId,
              createdById: actor.type === 'HUMAN' ? actor.staffId : null,
              displayOrder,
              active: true,

              // ═══════════════════════════════════════════════════════════════
              // Square-aligned contextual fields
              // ═══════════════════════════════════════════════════════════════
              isAlcoholic: productFields.isAlcoholic ?? false,
              kitchenName: productFields.kitchenName,
              abbreviation: productFields.abbreviation,
              duration: productFields.duration,
              bufferAfterMin: productFields.bufferAfterMin,

              // Inventario: el esquema lo acepta y antes se tiraba (nacía sin inventario aunque se pidiera).
              // Sólo viaja si se pidió: sin inventario, el alta queda idéntica (contrato H1A congelado).
              ...(productFields.trackInventory === true && {
                trackInventory: true,
                inventoryMethod: inventoryMethodForNewProduct(true, productFields.inventoryMethod),
              }),

              // Venta por peso: price is the price PER KG; unit pinned to KILOGRAM.
              soldByWeight: productFields.soldByWeight ?? false,
              ...(productFields.soldByWeight ? { unit: 'KILOGRAM' as const } : {}),

              // Event fields
              eventDate: productFields.eventDate ? new Date(productFields.eventDate) : undefined,
              eventTime: productFields.eventTime,
              eventEndTime: productFields.eventEndTime,
              eventCapacity: productFields.eventCapacity,
              eventLocation: productFields.eventLocation,

              // Digital fields
              downloadUrl: productFields.downloadUrl,
              downloadLimit: productFields.downloadLimit,
              fileSize: productFields.fileSize,

              // Donation fields
              suggestedAmounts: productFields.suggestedAmounts,
              allowCustomAmount: productFields.allowCustomAmount ?? true,
              donationCause: productFields.donationCause,

              // Credit Packs
              allowCreditRedemption: productFields.allowCreditRedemption ?? true,
              requireCreditForBooking: productFields.requireCreditForBooking ?? false,
              upfrontPolicy: productFields.upfrontPolicy,

              // General-purpose duration
              durationMinutes: productFields.durationMinutes,

              // Campos fiscales SAT (CFDI 4.0)
              ...(productFields.satProductKey !== undefined && { satProductKey: productFields.satProductKey }),
              ...(productFields.satUnitKey !== undefined && { satUnitKey: productFields.satUnitKey }),
              ...normalizarIvaDeProducto(
                { ivaTratamiento: productFields.ivaTratamiento, taxRate: productFields.taxRate, objetoImp: productFields.objetoImp },
                null,
                encendido,
              ),

              // Modifier groups
              modifierGroups: modifierGroupIds?.length
                ? {
                    create: modifierGroupIds.map((groupId, index) => ({
                      groupId,
                      displayOrder: index,
                    })),
                  }
                : undefined,
            },
            include: {
              category: true,
              modifierGroups: {
                include: {
                  group: true,
                },
              },
            },
          })
        } catch (e) {
          traducirErrorDeIva(e)
          throw e
        }

        await ensureQuantityInventoryRow(tx, product)
        await quedaHecho(tx, 'create_product')
        // Plan 6b (H14): un alta con IVA distinto de 16 % deja su rastro en la misma transacción (el alta nunca enciende).
        await registrarCambioDeIva(tx, {
          venueId,
          productId: product.id,
          producto: product.name,
          antes: null,
          despues: product.ivaTratamiento,
          staffId: actor.type === 'HUMAN' ? actor.staffId : null,
          origen: 'DASHBOARD',
        })

        // WHY: SERVICE callers have no Staff FK, so their durable provenance must
        // commit atomically with the Product instead of fabricating a HUMAN actor.
        if (actor.type === 'SERVICE') {
          await writeLegacyServiceProductCreationAuditForVenue(tx, {
            venueId,
            productId: product.id,
            actor,
          })
        }

        return product
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      },
    )

  const maxRetries = 3
  let product: CreatedProductWithRelations | null = null

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      product = await createProductInTransaction()
      break
    } catch (error) {
      // Un 40001 del candado crudo de la organización llega como P2010 (no P2034): también es un conflicto de concurrencia.
      const isSerializationConflict = isRetryableDbError(error)

      if (isSerializationConflict && attempt < maxRetries) {
        logger.warn('Retrying product creation after serialization conflict', {
          venueId,
          sku: productFields.sku,
          attempt,
          maxRetries,
        })
        continue
      }

      // Reintentos agotados: un 409 claro, nunca el P2010/P2034 crudo (que saldría 500).
      if (isSerializationConflict) {
        throw new ConflictError(
          'El catálogo de este negocio está ocupado en este momento. Vuelve a intentarlo en unos segundos.',
          'CATALOGO_OCUPADO',
        )
      }
      throw error
    }
  }

  if (!product) {
    throw new AppError('No se pudo crear el producto después de reintentos de concurrencia.', 500)
  }

  // 🔌 REAL-TIME: Broadcast product creation via Socket.IO
  const broadcastingService = socketManager.getBroadcastingService()
  if (broadcastingService) {
    try {
      // Broadcast menu item created event
      broadcastingService.broadcastMenuItemCreated(venueId, {
        itemId: product.id,
        itemName: product.name,
        sku: product.sku,
        categoryId: product.categoryId,
        categoryName: product.category.name,
        price: Number(product.price),
        available: product.active,
        imageUrl: product.imageUrl,
        description: product.description,
        modifierGroupIds: product.modifierGroups.map(mg => mg.groupId),
      })

      // Broadcast menu_updated event for full refresh
      broadcastingService.broadcastMenuUpdated(venueId, {
        updateType: 'PARTIAL_UPDATE',
        productIds: [product.id],
        categoryIds: [product.categoryId],
        reason: 'ITEM_ADDED',
      })

      logger.info('🔌 Menu item created event broadcasted', {
        venueId,
        productId: product.id,
        productName: product.name,
        categoryId: product.categoryId,
      })
    } catch (broadcastError) {
      logger.error('Failed to broadcast product creation events', {
        venueId,
        productId: product.id,
        error: broadcastError instanceof Error ? broadcastError.message : 'Unknown broadcast error',
      })
    }
  }

  try {
    logAction({
      venueId,
      staffId: actor.type === 'HUMAN' ? actor.staffId : undefined,
      action: 'PRODUCT_CREATED',
      entity: 'Product',
      entityId: product.id,
      data: { name: product.name },
    })
  } catch (logError) {
    logger.warn('Failed to log PRODUCT_CREATED action', {
      venueId,
      productId: product.id,
      error: logError instanceof Error ? logError.message : 'Unknown log error',
    })
  }

  return product
}

/**
 * Update an existing product
 */
/**
 * El producto cambió entre dos pasos de un mismo guardado (otra ventana o aparato lo editó en medio). Lo usan el PUT del producto y el
 * paso 3 del asistente cuando el panel manda `expectedUpdatedAt` (Codex r4 #1, PR #273 del DASHBOARD): una activación atrasada no
 * vuelve a prender un inventario que otra ventana ya apagó.
 */
export const productoCambioError = () =>
  new ConflictError(
    'Este producto cambió mientras se guardaba (alguien lo editó en otra ventana o aparato). No se aplicó este cambio para no deshacer el otro. Ábrelo de nuevo para ver cómo quedó.',
    'PRODUCT_CHANGED',
  )

/** D1 (choques): otra persona quitó un grupo de modificadores mientras este producto se editaba, o el id ya no es del negocio. */
export const GRUPO_DE_MODIFICADORES_YA_NO_EXISTE =
  'Uno de los grupos de modificadores ya no existe: alguien pudo quitarlo mientras editabas. Vuelve a abrir el producto e inténtalo de nuevo.'

export async function updateProduct(
  venueId: string,
  productId: string,
  productData: UpdateProductDto,
  actor: CatalogActor,
  // Codex 6b r1 P2-5: con `ivaTratamiento`, una vista previa vieja del IVA también responde «El producto cambió desde la vista previa».
  expectedState?: Pick<Product, 'name' | 'price' | 'active'> & { ivaTratamiento?: IvaTratamiento },
  opts: {
    origen?: OrigenIva
    /** `false`: quien guarda no ve costos y no vacía uno sin enterarse (hz:e255fb63:D1). */
    veCostos?: boolean
    // Lo que se guarda JUNTO con el producto (existencias y receta: `editProductWithInventory`). `antes`: candados que van antes que el
    // negocio y el producto. `despues`: con el producto ya escrito y su fila tomada; si algo falla, tampoco queda el producto.
    enTx?: {
      antes: (tx: Prisma.TransactionClient) => Promise<void>
      despues: (tx: Prisma.TransactionClient) => Promise<void>
    }
  } = {},
): Promise<Product> {
  // ✅ Validate product data based on type (Square-aligned)
  // Lo esperado y el «sí» a quitar lugares reservados no son campos del producto: se quitan aquí, antes de que el spread los copie a la
  // escritura.
  const { expectedUpdatedAt, expectedSoldByWeight, expectedInventoryMethod, lugaresReservadosVistos, ...datosDelProducto } = productData
  productData = datosDelProducto
  validateProductByType(productData, true)

  const { modifierGroupIds, ...productFields } = productData

  // First check if product exists and belongs to venue
  const existingProduct = await prisma.product.findFirst({
    where: { id: productId, venueId },
  })

  if (!existingProduct) {
    throw new AppError(`Product with ID ${productId} not found in venue ${venueId}`, 404)
  }
  // El panel manda sólo lo que cambió (hz:2cf27d4c:D3): sin `type`, `validateProductByType` no alcanza a ver que es un servicio viejo.
  if (productData.trackInventory === true && (productData.type ?? existingProduct.type) === 'SERVICE')
    throw new AppError('Los servicios no llevan inventario', 400)

  // If modifierGroupIds is provided, update the relationships
  const updateData: any = { ...productFields }

  // IVA por producto: `taxRate`/`objetoImp`/`ivaTratamiento` NUNCA se escriben directo —
  // el spread de arriba los habría copiado tal cual. Se borran aquí y se recalculan más
  // abajo, YA vetados por normalizarIvaDeProducto, dentro de la transacción.
  delete updateData.taxRate
  delete updateData.objetoImp
  delete updateData.ivaTratamiento
  // Marca (hz:5fad4f26:D18): tampoco se copia tal cual; se resuelve dentro de la transacción (`resolverMarca`).
  delete updateData.brand

  // ✅ WORLD-CLASS: If trackInventory is set to false, clear inventoryMethod
  if (productData.trackInventory === false) {
    updateData.inventoryMethod = null
  }

  // Venta por peso: al ACTIVAR soldByWeight, price pasa a ser precio/kg → forzar
  // unit=KILOGRAM (espejo del create y del mobile). Guardado por `=== true` para
  // no tocar `unit` en updates parciales ni al desactivar (no revertimos la unidad,
  // igual que el mobile — sin lógica de reversión salvo que el founder la pida).
  if (productData.soldByWeight === true) {
    updateData.unit = 'KILOGRAM'
  }

  // ✅ Handle event date conversion
  if (productData.eventDate !== undefined) {
    updateData.eventDate = productData.eventDate ? new Date(productData.eventDate) : null
  }

  if (modifierGroupIds !== undefined) {
    // Validate that all provided modifier group IDs exist and belong to the venue
    if (modifierGroupIds.length > 0) {
      const validModifierGroups = await prisma.modifierGroup.findMany({
        where: {
          id: { in: modifierGroupIds },
          venueId,
          active: true,
        },
        select: { id: true },
      })

      const validGroupIds = validModifierGroups.map(group => group.id)
      const invalidGroupIds = modifierGroupIds.filter(id => !validGroupIds.includes(id))

      if (invalidGroupIds.length > 0) {
        throw new AppError(GRUPO_DE_MODIFICADORES_YA_NO_EXISTE, 400)
      }

      // hz:960ee149:D1: el orden es el que mandó el panel (no el de la base); un id repetido cuenta en su primera posición.
      updateData.modifierGroups = {
        deleteMany: {}, // Remove all existing relationships
        create: [...new Set(modifierGroupIds)].map((groupId, index) => ({
          groupId,
          displayOrder: index,
        })),
      }
    } else {
      // No modifier groups selected, just remove all existing relationships
      updateData.modifierGroups = {
        deleteMany: {}, // Remove all existing relationships
      }
    }
  }

  // Plan 4: con un campo de IVA, la organización se bloquea PRIMERO (orden del catálogo), antes del cerco negocio → producto.
  const traeIva = [productFields.ivaTratamiento, productFields.taxRate, productFields.objetoImp].some(v => v !== undefined && v !== null)
  const staffId = actor.type === 'HUMAN' ? actor.staffId : null
  const origen = opts.origen ?? 'DASHBOARD'
  // Plan 6b (spec §5.2, D11): el XML de las facturas viejas se lee AQUÍ, fuera de la transacción; dentro se revalida. Un encendido
  // condenado por lo que no depende del candado (fecha, contabilidad, POS, aparatos, ajuste de Uber) sale aquí con su 409 (I-1).
  const plan = traeIva ? await prepararEncendido(venueId, productFields.ivaTratamiento, existingProduct, staffId) : null
  // El encendido lee aparatos y documentos y sella las facturas viejas: 5 s no alcanzan con muchas.
  const opcionesTx = plan ? { timeout: 30_000, maxWait: 5_000 } : opts.enTx ? { timeout: 15_000 } : undefined

  // El precio vigente BAJO el candado del catálogo (Codex 15-oct): `existingProduct` se leyó antes y otra edición pudo
  // cambiarlo en medio; la bitácora no debe atribuirle a esta persona un cambio de precio ajeno.
  let precioBajoCandado: Prisma.Decimal | undefined
  let costoVaciadoDe: number | null = null // hz:fadcb147:D29: para la bitácora
  let marcaAntes: string | null = null // hz:5fad4f26:D18: para la bitácora
  let pediaPaquete = false // hz:2790c379:D3: ídem, lo lee `laApartaronGratis`
  let sinLugar = 0 // hz:3558a552:D6: ídem, reservas que se quedaron sin su lugar del mapa
  let cambioElCupo = false // hz:02940462:D2: el mapa tiene otra cantidad de lugares
  const product = await prisma.$transaction(async tx => {
    await opts.enTx?.antes(tx)
    // Plan 6b (D10): encender toma la admisión exclusiva ANTES de la organización; sin encendido, el orden de siempre (plan 4).
    if (plan) await encenderBajoCandados(tx, { venueId, productId, plan, staffId, origen })
    else if (traeIva) await bloquearParaCambiarIva(tx, { venueId })
    await assertLegacyCatalogProductUpdateGovernance(tx, {
      venueId,
      productId,
      requestedActive: productData.active === true,
      actor,
    })
    // D16: la validación de arriba corrió sin candado. La guardia de catálogo ya tomó el negocio (`FOR NO KEY UPDATE`): un borrado en
    // curso terminó antes. Si no, este PATCH re-enlazaría un grupo recién archivado.
    if (modifierGroupIds?.length) {
      const vivos = await tx.modifierGroup.count({ where: { id: { in: modifierGroupIds }, venueId, active: true } })
      if (vivos !== new Set(modifierGroupIds).size) throw new AppError(GRUPO_DE_MODIFICADORES_YA_NO_EXISTE, 400)
      // hz:5fad4f26:D10 (Codex r1 #2): sólo los grupos NUEVOS en este producto tienen que poderse vender; lo que ya tenía se conserva.
      const ya = await tx.productModifierGroup.findMany({ where: { productId }, select: { groupId: true }, take: 500 })
      const tenia = new Set((ya ?? []).map(v => v.groupId))
      for (const id of [...new Set(modifierGroupIds)].filter(id => !tenia.has(id)).sort()) await exigirGrupoVendible(tx, id)
    }
    await assertLegacyProductReferencesForVenue(tx, {
      venueId,
      categoryId: productData.categoryId,
      printStationId: productData.printStationId,
    })
    // Variantes (spec §6): los datos del padre se editan en el padre; el trigger lo impone, aquí se dice en español.
    // La guardia de gobierno ya tomó la fila (FOR NO KEY UPDATE): basta releer dentro de la transacción (ronda 2).
    const fila = await tx.product.findFirst({
      where: { id: productId, venueId },
      select: {
        id: true,
        productGroupId: true,
        name: true,
        description: true,
        type: true,
        imageUrl: true,
        categoryId: true,
        printStationId: true,
        satProductKey: true,
        satUnitKey: true,
        ivaTratamiento: true,
        taxRate: true,
        objetoImp: true,
      },
    })
    if (fila) await assertNoGroupOwnedChanges(tx, fila, productData as unknown as Record<string, unknown>)
    if (fila) exigirTipoFijo(fila, productData.type)
    // Variante con el mismo conjunto de extras (ronda 1, N3): no se reescriben sus uniones ni su orden (son del padre).
    if (fila?.productGroupId) delete updateData.modifierGroups

    // IVA por producto: sólo se escribe `ivaTratamiento` (nunca `taxRate`/`objetoImp`
    // directo) — el trigger de Product deriva la tupla desde ese único valor.
    const actual = await tx.product.findFirstOrThrow({
      where: { id: productId, venueId },
      select: {
        ivaTratamiento: true,
        taxRate: true,
        objetoImp: true,
        price: true,
        soldByWeight: true,
        cost: true,
        brand: true,
        requireCreditForBooking: true,
        layoutConfig: true,
      },
    })
    precioBajoCandado = actual.price
    pediaPaquete = actual.requireCreditForBooking
    if (productFields.layoutConfig !== undefined) {
      sinLugar = await revisarLugaresReservados(tx, {
        venueId,
        productId,
        antes: actual.layoutConfig,
        despues: productFields.layoutConfig,
        vistos: lugaresReservadosVistos,
      })
      cambioElCupo = lugaresDelMapa(actual.layoutConfig).size !== lugaresDelMapa(productFields.layoutConfig).size
    }
    // Marca (hz:5fad4f26:D18): limpia, y si el negocio ya tiene una equivalente en OTRO producto, ésa (bajo la guardia del catálogo).
    if (productFields.brand !== undefined) {
      marcaAntes = actual.brand ?? null
      updateData.brand = await resolverMarca(tx, venueId, productFields.brand, productId)
    }
    const encendido = (await tx.venueIvaPorProducto.count({ where: { venueId } })) > 0
    Object.assign(
      updateData,
      normalizarIvaDeProducto(
        { ivaTratamiento: productFields.ivaTratamiento, taxRate: productFields.taxRate, objetoImp: productFields.objetoImp },
        { ivaTratamiento: actual.ivaTratamiento, taxRate: Number(actual.taxRate), objetoImp: actual.objetoImp },
        encendido,
      ),
    )

    const incluir = { category: true, modifierGroups: { include: { group: true } } } satisfies Prisma.ProductInclude
    let updated
    try {
      updated = await tx.product.update({
        where: {
          id: productId,
          ...(expectedState ? { venueId, deletedAt: null, ...expectedState } : {}),
          // Bajo el candado de fila que ya tomó la guardia de gobierno: comparar aquí es atómico.
          ...(expectedUpdatedAt ? { updatedAt: new Date(expectedUpdatedAt) } : {}),
          ...(expectedSoldByWeight !== undefined ? { soldByWeight: expectedSoldByWeight } : {}),
          ...(expectedInventoryMethod === null ? { OR: [{ trackInventory: false }, { inventoryMethod: null }] } : {}),
          ...(expectedInventoryMethod ? { trackInventory: true, inventoryMethod: expectedInventoryMethod } : {}),
        },
        data: updateData,
        include: incluir,
      })
    } catch (e) {
      if (expectedState && (e as { code?: string }).code === 'P2025')
        throw new ConflictError('El producto cambió desde la vista previa. Revisa y confirma de nuevo.')
      const traiaLoVisto = expectedUpdatedAt || expectedSoldByWeight !== undefined || expectedInventoryMethod !== undefined
      if (traiaLoVisto && (e as { code?: string }).code === 'P2025') throw productoCambioError()
      // El trigger del escritor único ganó una carrera (lo agruparon mientras se editaba): 409, nunca 500.
      if (isGroupWriterViolation(e)) throw groupOwnedFieldError('con variantes')
      traducirErrorDeIva(e)
      throw e
    }
    // Con el estado FINAL (el PATCH parcial puede no traer `type`): una cita o un evento no se inventaría. Revierte todo.
    if (isNonInventoriable(updated.type, updated.trackInventory)) throw new AppError(NON_INVENTORIABLE_MESSAGE, 400)
    // hz:99e19f75:D2: igual con $0, sólo en una clase o una cita. Un producto que ya estaba en $0 deja cambiar lo demás.
    const cambiaPrecioOTipo = productData.price !== undefined || (productData.type !== undefined && productData.type !== fila?.type)
    if (cambiaPrecioOTipo && Number(updated.price) === 0 && !aceptaPrecioCero(updated.type)) throw new AppError(PRECIO_MAYOR_A_CERO, 400)
    // hz:fadcb147:D29: pieza ↔ peso sin el costo nuevo ⇒ el costo viejo se vacía aquí mismo (nunca queda el de la pieza como el del kilo).
    costoVaciadoDe = costoViejoNoAplica(actual, updated, productData.cost !== undefined) ? Number(actual.cost) : null
    if (costoVaciadoDe != null && opts.veCostos === false) throw costoGuardadoError()
    if (costoVaciadoDe != null) updated = await tx.product.update({ where: { id: productId }, data: { cost: null }, include: incluir })
    // P1-2 (Shopify): pasar a kilo, a receta o sin control de existencias suspende la pareja; volver a pieza pide el
    // cuadre. Después del Product y ANTES de Inventory (orden de candados del conector).
    await ajustarParejaAlProducto(tx, updated)
    await ensureQuantityInventoryRow(tx, updated)
    await rearmCustomerReturnPostingsInTx(tx, updated)
    // Plan 6b (H14, §5.7): antes → después, autor y origen, en la MISMA transacción del cambio.
    await registrarCambioDeIva(tx, {
      venueId,
      productId,
      producto: updated.name,
      antes: actual.ivaTratamiento,
      despues: updated.ivaTratamiento,
      staffId,
      origen,
    })
    await opts.enTx?.despues(tx)
    return updated
  }, opcionesTx)
  if (cambioElCupo) await actualizarLoPublicadoEnLosPases(venueId, productId)

  // 🔌 REAL-TIME: Broadcast product update via Socket.IO
  const broadcastingService = socketManager.getBroadcastingService()
  if (broadcastingService) {
    // Detect what changed
    const priceChanged = productData.price !== undefined && productData.price !== Number(existingProduct.price)
    const availabilityChanged = productData.active !== undefined && productData.active !== existingProduct.active

    // Broadcast specific price change event
    if (priceChanged) {
      const oldPrice = Number(existingProduct.price)
      const newPrice = productData.price!
      const priceChange = newPrice - oldPrice
      // Desde $0 no hay porcentaje (como en `catalogPublicationOutbox`).
      const priceChangePercent = oldPrice === 0 ? null : (priceChange / oldPrice) * 100

      broadcastingService.broadcastProductPriceChanged(venueId, {
        productId: product.id,
        productName: product.name,
        sku: product.sku,
        oldPrice,
        newPrice,
        priceChange,
        priceChangePercent,
        categoryId: product.categoryId,
        categoryName: product.category.name,
      })

      logger.info('🔌 Product price changed event broadcasted', {
        venueId,
        productId: product.id,
        productName: product.name,
        oldPrice,
        newPrice,
        priceChange: `${priceChange >= 0 ? '+' : ''}${priceChange.toFixed(2)}`,
        priceChangePercent: priceChangePercent === null ? null : `${priceChangePercent >= 0 ? '+' : ''}${priceChangePercent.toFixed(2)}%`,
      })
    }

    // Broadcast specific availability change event
    if (availabilityChanged) {
      broadcastingService.broadcastMenuItemAvailabilityChanged(venueId, {
        itemId: product.id,
        itemName: product.name,
        available: product.active,
        previousAvailability: existingProduct.active,
        reason: 'MANUAL',
      })

      logger.info('🔌 Menu item availability changed event broadcasted', {
        venueId,
        itemId: product.id,
        itemName: product.name,
        available: product.active,
        previousAvailability: existingProduct.active,
      })
    }

    // Broadcast general menu item updated event
    broadcastingService.broadcastMenuItemUpdated(venueId, {
      itemId: product.id,
      itemName: product.name,
      sku: product.sku,
      categoryId: product.categoryId,
      categoryName: product.category.name,
      price: Number(product.price),
      available: product.active,
      imageUrl: product.imageUrl,
      description: product.description,
      modifierGroupIds: product.modifierGroups.map(mg => mg.groupId),
    })

    // Broadcast menu_updated event for full refresh
    broadcastingService.broadcastMenuUpdated(venueId, {
      updateType: 'PARTIAL_UPDATE',
      productIds: [product.id],
      categoryIds: [product.categoryId],
      reason: priceChanged ? 'PRICE_CHANGE' : availabilityChanged ? 'AVAILABILITY_CHANGE' : 'ITEM_ADDED',
    })

    logger.info('🔌 Menu updated event broadcasted', {
      venueId,
      productId: product.id,
      updateReason: priceChanged ? 'PRICE_CHANGE' : availabilityChanged ? 'AVAILABILITY_CHANGE' : 'GENERAL_UPDATE',
    })
  }

  // Quién lo cambió y de cuánto a cuánto quedó el precio (founder, 15-oct): antes no quedaba ni la persona.
  logAction({
    venueId,
    staffId: actor.type === 'HUMAN' ? actor.staffId : undefined,
    action: 'PRODUCT_UPDATED',
    entity: 'Product',
    entityId: product.id,
    data: {
      changes: Object.keys(productData),
      ...(sinLugar > 0 ? { reservasSinLugar: sinLugar } : {}),
      // Sólo si ESTA petición cambió el precio, y desde el precio vigente bajo el candado.
      ...(productData.price !== undefined && precioBajoCandado != null && Number(precioBajoCandado) !== Number(product.price)
        ? { price: { from: Number(precioBajoCandado), to: Number(product.price) } }
        : {}),
      ...(costoVaciadoDe != null ? { costCleared: { from: costoVaciadoDe, reason: 'SOLD_BY_WEIGHT_CHANGED' } } : {}),
      // Marca (hz:5fad4f26:D18): de cuál a cuál, sólo si ESTA petición la cambió.
      ...(productData.brand !== undefined && marcaAntes !== ((product as { brand?: string | null }).brand ?? null)
        ? { brand: { from: marcaAntes, to: (product as { brand?: string | null }).brand ?? null } }
        : {}),
      // «Sólo con paquete» (hz:2790c379:D3): qué pedía la clase y desde cuándo ya no, aunque no haya cambiado; lo lee `laApartaronGratis`.
      ...(productData.requireCreditForBooking !== undefined && product.type === 'CLASS'
        ? { requireCreditForBooking: { from: pediaPaquete, to: product.requireCreditForBooking, at: product.updatedAt.toISOString() } }
        : {}),
      ...(actor.type === 'SERVICE' ? { servicePrincipalId: actor.servicePrincipalId } : actor.impersonating ? { impersonating: true } : {}),
    },
  })

  return product
}

/**
 * IVA por producto, plan 5 (D1): ARCHIVAR = deja de venderse y de verse (`active=false`) y conserva su historia, receta,
 * inventario, kárdex e IVA (`deletedAt` + `deletedBy`). Es la ÚNICA forma de «borrar» un producto: la usan el borrado del
 * dashboard (y con él la acción del chatbot), el del móvil y «Reemplazar menú». Nunca toca uno ya archivado. Restaurar =
 * limpiar `deletedAt`/`deletedBy` (lo hace la importación por SKU).
 */
export async function archivarProductos(
  db: Pick<Prisma.TransactionClient, 'product' | 'productGroup' | '$queryRaw'>,
  where: { venueId: string; id?: string; sku?: { notIn: string[] } },
  deletedBy: string | null,
  /** Salida opcional: los padres archivados por quedarse sin variantes vivas, para su ActivityLog DESPUÉS del commit. */
  archivedGroupIds?: string[],
  /**
   * `false` SÓLO para quien ya bloqueó el producto antes (Shopify, §10.3: Product → sucursal → tienda): tomar el negocio
   * después invertiría el orden contra la importación y las ediciones (negocio → producto). Si el producto es una variante, ese
   * llamador ya tomó el negocio y la familia ANTES del producto (Shopify, bloque 5: `lockGroupForCleanup`).
   */
  venueFirst = true,
): Promise<number> {
  if (where.id) {
    // Variantes: orden de candados del motor (negocio → padre → variantes). Sin esto, borrar una talla mientras otra persona
    // edita su familia se trababa (deadlock) entre la fila de la talla y la del padre. Los masivos (reemplazar menú) ya
    // corren detrás del cerco del negocio, que el motor también espera. Codex #2: el negocio va ANTES de leer si es variante
    // (quien agrupa toma su cerco y espera); leída después, una agrupación en medio dejaba el padre fuera del orden.
    if (venueFirst) await db.$queryRaw`SELECT id FROM "Venue" WHERE id = ${where.venueId} FOR SHARE`
    const p = await db.product.findFirst({ where: { id: where.id, venueId: where.venueId }, select: { productGroupId: true } })
    if (p?.productGroupId) {
      if (!venueFirst) await db.$queryRaw`SELECT id FROM "Venue" WHERE id = ${where.venueId} FOR SHARE`
      await db.$queryRaw`SELECT id FROM "ProductGroup" WHERE id = ${p.productGroupId} FOR UPDATE`
    }
  }
  const deletedAt = new Date()
  const { count } = await db.product.updateMany({
    where: { ...where, deletedAt: null },
    data: { deletedAt, deletedBy, active: false },
  })
  // Variantes (decisión 3c): una familia que con esto se quedó sin variantes vivas se archiva igual que en detachVariant. Sólo
  // las que perdieron una variante en ESTA sentencia (mismo `deletedAt`). Por páginas y por id (ronda 1, N2: hay que saber
  // cuáles, para su bitácora): cada vuelta archiva las que encontró, que salen del filtro, así que termina sola.
  if (count) {
    const vacias: Prisma.ProductGroupWhereInput = {
      venueId: where.venueId,
      deletedAt: null,
      products: { some: { deletedAt }, none: { deletedAt: null } },
    }
    for (;;) {
      const grupos = await db.productGroup.findMany({ where: vacias, select: { id: true }, orderBy: { id: 'asc' }, take: 500 })
      if (!grupos.length) break
      const ids = grupos.map(g => g.id)
      await db.productGroup.updateMany({ where: { id: { in: ids }, deletedAt: null }, data: { deletedAt, deletedBy } })
      archivedGroupIds?.push(...ids)
      if (grupos.length < 500) break
    }
  }
  return count
}

/**
 * hz:78d02b29:D1 (hermano de hz:e178c47d:D1 en insumos): borrar UN producto que viene en una orden de compra abierta escondía la
 * mercancía al recibirla. Lo piden el borrado del panel y el del POS; NO «Reemplazar menú» (archivado masivo) ni Shopify (refleja lo
 * que ya pasó en la tienda): ahí, y si una orden se crea en este mismo instante, frena la recepción (409 con el producto archivado).
 * «Abierta» es la misma que el aviso de «ya pedido». Se importa al usarse: ese módulo carga el de compras.
 */
export async function negarSiVieneEnCompraAbierta(venueId: string, productId: string, nombre: string): Promise<void> {
  const { pedidoEnOrdenesAbiertas } = await import('./purchaseOrderOnOrder.service')
  const enCamino = (await pedidoEnOrdenesAbiertas(venueId, { productIds: [productId] }))[0]
  if (!enCamino || enCamino.totalDeOrdenes === 0) return
  const folios = enCamino.ordenes.map(o => o.orderNumber)
  const resto = enCamino.totalDeOrdenes - folios.length
  const donde =
    enCamino.totalDeOrdenes === 1
      ? `viene en la orden ${folios[0]} (${etiquetaDelEstadoDeLaOrden(enCamino.ordenes[0].status)})`
      : `viene en ${enCamino.totalDeOrdenes} órdenes abiertas (${folios.join(', ')}${resto > 0 ? ` y ${resto} más` : ''})`
  throw new BadRequestError(
    `No se puede borrar «${nombre}»: ${donde}. Recíbela, márcalo «No se tramitará» o quítalo de la orden antes de borrarlo.`,
  )
}

/** Plan 5 (D5): el código que lanza el trigger BEFORE DELETE de "Product" y lo que ve el usuario si alguna ruta lo alcanzara. */
export const PRODUCTO_CON_VENTAS_NO_SE_BORRA = 'PRODUCTO_CON_VENTAS_NO_SE_BORRA'
export const MENSAJE_PRODUCTO_CON_VENTAS =
  'Este producto ya tiene ventas y no se puede borrar de verdad. Bórralo desde el menú: se archiva, deja de venderse y conserva su historia.'

/**
 * El trigger lanza P0001 con el código en el texto. Codex C5-3: sólo con la FORMA de ese error de Postgres — un error de
 * modelo de Prisma lo trae en el mensaje (`PostgresError { code: "P0001", … }`), uno crudo (`$executeRaw`) como P2010 con el
 * código de Postgres en `meta`. Un AppError u otro error que sólo MENCIONE el código (una categoría que se llama así) no lo es.
 */
export function esProductoConVentas(err: unknown): boolean {
  if (!err || err instanceof AppError) return false
  const e = err as { code?: unknown; message?: unknown; meta?: { code?: unknown; message?: unknown } }
  if (e.code !== undefined) {
    return e.code === 'P2010' && e.meta?.code === 'P0001' && String(e.meta?.message ?? '').includes(PRODUCTO_CON_VENTAS_NO_SE_BORRA)
  }
  const texto = String(e.message ?? '')
  return /PostgresError \{ code: "P0001"/.test(texto) && texto.includes(PRODUCTO_CON_VENTAS_NO_SE_BORRA)
}

/**
 * Delete a product (soft delete)
 * Also deletes the product image from Firebase Storage
 */
export async function deleteProduct(venueId: string, productId: string, userId: string): Promise<void> {
  // First check if product exists and belongs to venue (and is not already deleted)
  const existingProduct = await prisma.product.findFirst({
    where: {
      id: productId,
      venueId,
      deletedAt: null, // Ensure product is not already soft-deleted
    },
  })

  if (!existingProduct) {
    throw new AppError(`Product with ID ${productId} not found in venue ${venueId}`, 404)
  }

  await negarSiVieneEnCompraAbierta(venueId, productId, existingProduct.name)

  // Delete image from Firebase Storage if nobody else uses it. Una variante (o una ya separada, auditoría A6) trae la foto del
  // padre: borrarla dejaría sin foto a la familia entera.
  const url = existingProduct.imageUrl
  const otrosLaUsan = url
    ? (await prisma.product.count({ where: { venueId, imageUrl: url, id: { not: existingProduct.id } } })) +
      (await prisma.productGroup.count({ where: { venueId, imageUrl: url } }))
    : 0
  // Sólo un archivo de la carpeta de ESTE negocio: la URL la escribe quien edita y puede ser de otro (Codex r10 de demos).
  const slug = url && otrosLaUsan === 0 ? (await prisma.venue.findUnique({ where: { id: venueId }, select: { slug: true } }))?.slug : null
  if (url && otrosLaUsan === 0 && slug && estaEnLaCarpetaDelNegocio(url, slug, venueId)) {
    logger.info(`🗑️  Deleting product image from storage: ${url}`)
    await deleteFileFromStorage(url).catch(error => {
      logger.error(`❌ Failed to delete product image from storage`, error)
      // Continue with soft delete even if storage cleanup fails
    })
  }

  // Plan 5 (D1): archivar = deletedAt + deletedBy + active=false (el widget y la app de clientes filtran sólo `active`).
  // En transacción: si era la última variante viva, el padre se archiva junto con ella (decisión 3c).
  const padresArchivados: string[] = []
  await prisma.$transaction(tx => archivarProductos(tx, { venueId, id: productId }, userId, padresArchivados))

  // 🔌 REAL-TIME: Broadcast product deletion via Socket.IO
  const broadcastingService = socketManager.getBroadcastingService()
  if (broadcastingService) {
    // Broadcast menu item deleted event
    broadcastingService.broadcastMenuItemDeleted(venueId, {
      itemId: productId,
      itemName: existingProduct.name,
      sku: existingProduct.sku,
      categoryId: existingProduct.categoryId,
    })

    // Broadcast menu_updated event for full refresh
    broadcastingService.broadcastMenuUpdated(venueId, {
      updateType: 'PARTIAL_UPDATE',
      productIds: [productId],
      categoryIds: [existingProduct.categoryId],
      reason: 'ITEM_REMOVED',
    })

    logger.info('🔌 Menu item deleted event broadcasted', {
      venueId,
      productId,
      productName: existingProduct.name,
      categoryId: existingProduct.categoryId,
    })
  }

  logAction({
    staffId: userId,
    venueId,
    action: 'PRODUCT_DELETED',
    entity: 'Product',
    entityId: productId,
    data: { name: existingProduct.name },
  })
  // Ronda 1 (N2): era la última variante viva y el padre se archivó con ella (3c).
  for (const groupId of padresArchivados) {
    logAction({
      staffId: userId,
      venueId,
      action: 'PRODUCT_GROUP_ARCHIVED',
      entity: 'ProductGroup',
      entityId: groupId,
      data: { reason: 'LAST_VARIANT_ARCHIVED', productId },
    })
  }
}

/**
 * Reorder products by updating their display order
 */
export async function reorderProducts(venueId: string, reorderData: ReorderProductsDto[]): Promise<Prisma.BatchPayload[]> {
  const transactions = reorderData.map(item =>
    prisma.product.updateMany({
      where: { id: item.id, venueId },
      data: { displayOrder: item.displayOrder },
    }),
  )

  return prisma.$transaction(transactions)
}

/**
 * Assign a modifier group to a product
 */
export async function assignModifierGroupToProduct(
  venueId: string,
  productId: string,
  data: { modifierGroupId: string; displayOrder?: number },
): Promise<any> {
  return prisma.$transaction(async tx => {
    // Check if product exists, belongs to venue and is not a variant (its extras belong to the parent)
    await assertLooseProductForModifiers(tx, venueId, productId, `Product with ID ${productId} not found in venue ${venueId}`)

    // Check if modifier group exists and belongs to venue
    const modifierGroup = await tx.modifierGroup.findFirst({
      where: { id: data.modifierGroupId, venueId, active: true },
    })

    if (!modifierGroup) {
      throw new AppError(`Modifier group with ID ${data.modifierGroupId} not found in venue ${venueId}`, 404)
    }

    // Get next display order if not provided
    let displayOrder = data.displayOrder
    if (displayOrder === undefined) {
      const maxOrder = await tx.productModifierGroup.findFirst({
        where: { productId },
        orderBy: { displayOrder: 'desc' },
        select: { displayOrder: true },
      })
      displayOrder = (maxOrder?.displayOrder || 0) + 1
    }

    return tx.productModifierGroup.create({
      data: {
        productId,
        groupId: data.modifierGroupId,
        displayOrder,
      },
      include: {
        group: true,
      },
    })
  })
}

/**
 * Remove a modifier group from a product
 */
export async function removeModifierGroupFromProduct(venueId: string, productId: string, modifierGroupId: string): Promise<void> {
  await prisma.$transaction(async tx => {
    // Check if product exists, belongs to venue and is not a variant (its extras belong to the parent)
    await assertLooseProductForModifiers(tx, venueId, productId, `Product with ID ${productId} not found in venue ${venueId}`)

    await tx.productModifierGroup.deleteMany({
      where: {
        productId,
        groupId: modifierGroupId,
      },
    })
  })
}

/**
 * Search product by barcode (SKU)
 *
 * ✅ BARCODE QUICK ADD: Find product by scanning barcode
 * Uses unique constraint (venueId, sku) for O(1) lookup
 */
export async function getProductByBarcode(venueId: string, barcode: string): Promise<any | null> {
  const product = await prisma.product.findFirst({
    where: {
      venueId,
      OR: [{ sku: barcode }, { gtin: barcode }],
      active: true,
      deletedAt: null,
    },
    include: {
      category: true,
      inventory: true,
      ...productGroupInclude,
      modifierGroups: {
        include: {
          group: {
            include: {
              modifiers: { where: { active: true }, orderBy: { id: 'asc' as const } },
            },
          },
        },
        orderBy: { displayOrder: 'asc' },
      },
      recipe: {
        include: {
          lines: {
            include: {
              rawMaterial: {
                select: {
                  id: true,
                  name: true,
                  sku: true,
                  unit: true,
                  currentStock: true,
                  minimumStock: true,
                  avgCostPerUnit: true,
                  active: true,
                },
              },
            },
          },
        },
      },
    },
  })

  if (!product) {
    return null
  }

  // ✅ Calculate availableQuantity + ingredient shortage (Toast POS pattern)
  return withVariantFields(
    sinFilaDeReceta({
      ...product,
      ...computeInventoryAvailability(product), // availableQuantity + limitingIngredient + insufficientIngredients
    }),
  )
}

// ═══════════════════════════════════════════════════════════════
// PRODUCT TYPE CONFIGURATION (Square-aligned)
// ═══════════════════════════════════════════════════════════════

/**
 * Product type configuration for frontend display
 * Based on Square's CatalogItemProductType enum
 */
export interface ProductTypeConfig {
  code: ProductType
  label: string
  labelEs: string
  description: string
  descriptionEs: string
  hasAlcoholToggle?: boolean
  fields: string[]
  canTrackInventory: boolean
  icon?: string // Lucide icon name suggestion
}

/**
 * Complete product type definitions (Square-aligned)
 */
const PRODUCT_TYPE_CONFIGS: ProductTypeConfig[] = [
  {
    code: 'REGULAR' as ProductType,
    label: 'Regular Item',
    labelEs: 'Producto regular',
    description: 'Physical products that can be tracked in inventory',
    descriptionEs: 'Productos físicos que pueden rastrearse en inventario',
    fields: ['sku', 'trackInventory', 'inventoryMethod'],
    canTrackInventory: true,
    icon: 'Package',
  },
  {
    code: 'FOOD_AND_BEV' as ProductType,
    label: 'Food & Beverage',
    labelEs: 'Bebidas y alimentos preparados',
    description: 'Food, drinks, and alcoholic beverages',
    descriptionEs: 'Comida, bebidas y bebidas alcohólicas',
    hasAlcoholToggle: true,
    fields: ['isAlcoholic', 'kitchenName', 'abbreviation', 'calories', 'allergens', 'prepTime', 'cookingNotes'],
    canTrackInventory: true,
    icon: 'UtensilsCrossed',
  },
  {
    code: 'APPOINTMENTS_SERVICE' as ProductType,
    label: 'Service / Appointment',
    labelEs: 'Servicio / Cita',
    description: 'Bookable services with a specific duration',
    descriptionEs: 'Servicios reservables con una duración específica',
    fields: ['duration'],
    canTrackInventory: false,
    icon: 'Calendar',
  },
  {
    code: 'CLASS' as ProductType,
    label: 'Class / Workshop',
    labelEs: 'Clase / Taller',
    description: 'Group sessions with a fixed capacity — yoga, fitness, courses',
    descriptionEs: 'Sesiones grupales con cupo fijo — yoga, fitness, cursos',
    fields: ['maxParticipants'],
    canTrackInventory: false,
    icon: 'Users',
  },
  {
    code: 'EVENT' as ProductType,
    label: 'Event Ticket',
    labelEs: 'Boleto de evento',
    // hz:bea1acdf:D4: el boleto no se reserva en línea; un taller dado de alta aquí no salía en su fecha.
    description: 'Tickets for concerts or shows. A workshop with a date and limited spots goes in Services, as “Class / Workshop”',
    descriptionEs: 'Boletos para conciertos o shows. Un taller con fecha y lugares va en Servicios, como «Clase / Taller»',
    fields: ['eventDate', 'eventTime', 'eventEndTime', 'eventCapacity', 'eventLocation'],
    canTrackInventory: false,
    icon: 'Ticket',
  },
  {
    code: 'DIGITAL' as ProductType,
    label: 'Digital Product',
    labelEs: 'Producto digital',
    description: 'Downloadable content, licenses, or subscriptions',
    descriptionEs: 'Contenido descargable, licencias o suscripciones',
    fields: ['downloadUrl', 'downloadLimit', 'fileSize'],
    canTrackInventory: false,
    icon: 'Download',
  },
  {
    code: 'DONATION' as ProductType,
    label: 'Donation',
    labelEs: 'Donación',
    description: 'Charitable contributions with suggested amounts',
    descriptionEs: 'Contribuciones caritativas con montos sugeridos',
    fields: ['suggestedAmounts', 'allowCustomAmount', 'donationCause'],
    canTrackInventory: false,
    icon: 'Heart',
  },
]

/**
 * Industry-specific type recommendations
 * (which types make sense for which VenueType)
 */
const INDUSTRY_TYPE_MATRIX: Record<string, ProductType[]> = {
  // Restaurant/Food Service
  RESTAURANT: ['FOOD_AND_BEV', 'REGULAR', 'DONATION'],
  CAFE: ['FOOD_AND_BEV', 'REGULAR', 'DONATION'],
  BAR: ['FOOD_AND_BEV', 'REGULAR', 'EVENT', 'DONATION'],
  FOOD_TRUCK: ['FOOD_AND_BEV', 'REGULAR'],
  BAKERY: ['FOOD_AND_BEV', 'REGULAR'],
  PIZZERIA: ['FOOD_AND_BEV', 'REGULAR', 'DONATION'],

  // Retail
  RETAIL_STORE: ['REGULAR', 'DIGITAL', 'DONATION'],
  CLOTHING_STORE: ['REGULAR', 'DONATION'],
  ELECTRONICS_STORE: ['REGULAR', 'DIGITAL', 'APPOINTMENTS_SERVICE'],
  GROCERY_STORE: ['REGULAR', 'FOOD_AND_BEV'],
  CONVENIENCE_STORE: ['REGULAR', 'FOOD_AND_BEV'],
  PHARMACY: ['REGULAR', 'APPOINTMENTS_SERVICE'],

  // Services
  SALON: ['APPOINTMENTS_SERVICE', 'REGULAR', 'DONATION'],
  SPA: ['APPOINTMENTS_SERVICE', 'CLASS', 'REGULAR', 'DONATION'],
  GYM: ['CLASS', 'APPOINTMENTS_SERVICE', 'REGULAR', 'EVENT', 'DONATION'],
  CLINIC: ['APPOINTMENTS_SERVICE', 'REGULAR'],

  // Entertainment
  THEATER: ['EVENT', 'FOOD_AND_BEV', 'REGULAR', 'DONATION'],
  MUSEUM: ['EVENT', 'REGULAR', 'DONATION'],
  NIGHT_CLUB: ['FOOD_AND_BEV', 'EVENT', 'DONATION'],

  // Telecom (PlayTelecom specific)
  TELECOM: ['REGULAR', 'DIGITAL', 'APPOINTMENTS_SERVICE'],

  // Default (all types available)
  OTHER: ['REGULAR', 'FOOD_AND_BEV', 'APPOINTMENTS_SERVICE', 'CLASS', 'EVENT', 'DIGITAL', 'DONATION'],
}

/**
 * Get available product types for a venue
 * Returns filtered types based on venue's industry
 *
 * @param venueId - The venue to get types for
 * @returns Product type configurations available for this venue
 */
export async function getProductTypesForVenue(venueId: string): Promise<{
  types: ProductTypeConfig[]
  venueType: string
  recommended: ProductType[]
}> {
  const venue = await prisma.venue.findUnique({
    where: { id: venueId },
    select: { type: true },
  })

  if (!venue) {
    throw new AppError('Negocio no encontrado', 404)
  }

  const venueType = venue.type || 'OTHER'
  const recommendedTypes = INDUSTRY_TYPE_MATRIX[venueType] || INDUSTRY_TYPE_MATRIX.OTHER

  // Filter and sort: recommended types first, then others
  const recommended = PRODUCT_TYPE_CONFIGS.filter(t => recommendedTypes.includes(t.code))
  const others = PRODUCT_TYPE_CONFIGS.filter(t => !recommendedTypes.includes(t.code))

  return {
    types: [...recommended, ...others],
    venueType,
    recommended: recommendedTypes,
  }
}

/**
 * Get all product type configurations (for superadmin/reference)
 */
export function getAllProductTypeConfigs(): ProductTypeConfig[] {
  return PRODUCT_TYPE_CONFIGS
}
