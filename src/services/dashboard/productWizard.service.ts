import { getContext } from '@/observability/executionContext'
import prisma from '../../utils/prismaClient'
import { resolverMarca } from '../menus/marcaDelProducto'
import { Decimal } from '@prisma/client/runtime/library'
import { Prisma, Unit } from '@prisma/client'
import AppError from '../../errors/AppError'
import { createRecipe, createRecipeEnTx, findAndLockRecipeGraphByProductV1, updateRecipeEnTx } from './recipe.service'
import { acquireRecipeCostGraphVenueLockV1 } from './recipe-cost-graph-lock'
import type { CreateRecipeDto, EditProductWithInventoryDto, UpdateRecipeDto } from '@/schemas/dashboard/inventory.schema'
import { setProductInventoryMethod, InventoryMethod } from './productInventoryIntegration.service'
import { costoGuardadoError, ensureQuantityInventoryRow, isNonInventoriable, NON_INVENTORIABLE_MESSAGE } from './quantityInventoryRow'
import { productoLlevaInventario } from './productoLlevaInventario'
import logger from '@/config/logger'
import { logAction } from './activity-log.service'
import type { CatalogActor } from '../../types/master-catalog'
import {
  assertLegacyCatalogGovernanceForVenue,
  assertLegacyProductReferencesForVenue,
  writeLegacyServiceProductCreationAuditForVenue,
} from '../master-catalog/catalogGovernance.service'
import { normalizarIvaDeProducto, traducirErrorDeIva } from '../fiscal/normalizarIvaDeProducto'
import { bloquearParaCambiarIva } from '../fiscal/exclusionContable'
import { registrarCambioDeIva } from '../fiscal/encendidoIva.service'
import { pedirCuadreAlVolverACantidad, suspenderParejaPorReceta } from '../commerce-channels/shopify/shopify.store.service'
import { productoCambioError, updateProduct } from './product.dashboard.service'
import { exigirGrupoVendible } from '../menus/minimoDelGrupo'
import { reintentarSiHayBloqueoMutuo } from './commission/commission-utils'

/**
 * Product Creation Wizard Service
 * Guides users through creating products with optional inventory integration
 */

export interface WizardStep1Data {
  // Basic product info
  name: string
  description?: string
  price: number
  categoryId: string
  imageUrl?: string
  // Inventory codes (optional; SKU auto-generated if empty)
  sku?: string
  gtin?: string
  /** Marca (hz:5fad4f26:D18), sólo para reportes. Vacía o null = sin marca. */
  brand?: string | null
  // Product type (defaults to FOOD if omitted)
  type?: string
  // Service-specific (SERVICE, APPOINTMENTS_SERVICE)
  duration?: number
  // Class-specific (CLASS)
  maxParticipants?: number
  layoutConfig?: Record<string, unknown> | null
  // Estación de impresión (ruteo de comandas)
  printStationId?: string | null
  // Lo mismo que guarda el alta normal (product.dashboard.service.createProduct)
  modifierGroupIds?: string[]
  soldByWeight?: boolean
  satProductKey?: string | null
  satUnitKey?: string | null
  objetoImp?: '01' | '02' | '03' | '04'
  // Servicios con reserva: «Acepta paquetes», «Requiere crédito» y pago anticipado (sin ellos, los defaults del schema).
  allowCreditRedemption?: boolean
  requireCreditForBooking?: boolean
  upfrontPolicy?: 'inherit' | 'required' | 'at_venue' | 'optional'
  /** «Disponible» del alta de servicios y clases. Sin él (apps y pestañas viejas), nace activo. */
  active?: boolean
  /** Tiempo de limpieza después de la cita: aparta agenda, no mueve la hora del cliente. Sin él, ninguno. */
  bufferAfterMin?: number | null
}

export interface WizardStep2Data {
  // Inventory decision
  useInventory: boolean
  inventoryMethod?: InventoryMethod // 'QUANTITY' | 'RECIPE'
}

export interface WizardStep3SimpleStockData {
  // Sin `initialStock`, el saldo queda como esté y sólo se guardan mínimo y costo.
  initialStock?: number
  reorderPoint: number
  costPerUnit: number
  // Versión del producto que vio el panel en su paso anterior: si cambió en medio, 409 PRODUCT_CHANGED.
  expectedUpdatedAt?: string
}

export interface WizardStep3RecipeData {
  // For RECIPE_BASED: recipe configuration
  portionYield: number
  prepTime?: number
  cookTime?: number
  notes?: string
  ingredients: Array<{
    rawMaterialId: string
    quantity: number
    unit: string
    isOptional?: boolean
    substituteNotes?: string
    isVariable?: boolean
    linkedModifierGroupId?: string | null
  }>
}

/** Categoría del alta: tiene que ser de este negocio. */
async function validarCategoriaDelAlta(venueId: string, categoryId: string) {
  const category = await prisma.menuCategory.findFirst({ where: { id: categoryId, venueId, deletedAt: null } })
  if (!category) throw new AppError('La categoría no existe o no pertenece a este negocio', 404)
  return category
}

/**
 * El alta del producto (paso 1) dentro de una transacción que le pasan: así el alta por piezas guarda producto, método y saldo en
 * UNA sola (na1d52b5, Codex r4 #1-#3). Lanza los errores crudos de Prisma; `traducirErrorDelAlta` los pone en español.
 */
async function crearProductoEnTx(tx: Prisma.TransactionClient, venueId: string, data: WizardStep1Data, actor: CatalogActor) {
  const providedSku = data.sku?.trim()
  const providedGtin = data.gtin?.trim()
  const modifierGroupIds = [...new Set(data.modifierGroupIds ?? [])]
  const active = data.active ?? true
  // Como el alta normal: con un campo de IVA, la organización se bloquea PRIMERO (orden del catálogo).
  const traeIva = data.objetoImp !== undefined && data.objetoImp !== null
  if (traeIva) await bloquearParaCambiarIva(tx, { venueId })
  await assertLegacyCatalogGovernanceForVenue(tx, { venueId, operation: 'CREATE', willBeVendable: active, actor })
  await assertLegacyProductReferencesForVenue(tx, {
    venueId,
    categoryId: data.categoryId,
    printStationId: data.printStationId,
  })
  if (modifierGroupIds.length > 0) {
    const propios = await tx.modifierGroup.count({ where: { id: { in: modifierGroupIds }, venueId, active: true } })
    if (propios !== modifierGroupIds.length) throw new AppError('Grupo de modificadores no encontrado', 404)
    // hz:5fad4f26:D10 (Codex r2 #1): como el alta directa, un grupo que la caja ya no puede cumplir no se liga (en orden: candados).
    for (const id of [...modifierGroupIds].sort()) await exigirGrupoVendible(tx, id)
  }
  const encendido = traeIva && (await tx.venueIvaPorProducto.count({ where: { venueId } })) > 0
  // Marca (hz:5fad4f26:D18): como el alta normal, bajo la guardia del catálogo y con la forma que ya usa el negocio. Sin marca, nada.
  const marca = data.brand != null ? await resolverMarca(tx, venueId, data.brand) : null
  const created = await tx.product.create({
    data: {
      venueId,
      createdById: actor.type === 'HUMAN' ? actor.staffId : null,
      categoryId: data.categoryId,
      printStationId: data.printStationId ?? null,
      name: data.name,
      sku: providedSku && providedSku.length > 0 ? providedSku : `SKU-${Date.now()}`,
      gtin: providedGtin && providedGtin.length > 0 ? providedGtin : undefined,
      ...(marca !== null ? { brand: marca } : {}),
      description: data.description,
      price: new Decimal(data.price),
      imageUrl: data.imageUrl && data.imageUrl.trim() !== '' ? data.imageUrl : undefined,
      active,
      ...(data.type && { type: data.type as any }),
      ...(data.duration && { duration: data.duration }),
      bufferAfterMin: data.bufferAfterMin,
      ...(data.maxParticipants && { maxParticipants: data.maxParticipants }),
      ...(data.layoutConfig !== undefined && {
        layoutConfig: data.layoutConfig ? (data.layoutConfig as Prisma.InputJsonValue) : Prisma.JsonNull,
      }),
      // Venta por peso: price es el precio POR KG; la unidad se fija en KILOGRAM.
      soldByWeight: data.soldByWeight ?? false,
      ...(data.soldByWeight ? { unit: Unit.KILOGRAM } : {}),
      ...(data.satProductKey !== undefined && { satProductKey: data.satProductKey }),
      ...(data.satUnitKey !== undefined && { satUnitKey: data.satUnitKey }),
      allowCreditRedemption: data.allowCreditRedemption,
      requireCreditForBooking: data.requireCreditForBooking,
      upfrontPolicy: data.upfrontPolicy,
      // IVA: sólo `ivaTratamiento`; el trigger de Product deriva la tupla.
      ...normalizarIvaDeProducto({ objetoImp: data.objetoImp }, null, encendido),
      modifierGroups: modifierGroupIds.length
        ? { create: modifierGroupIds.map((groupId, index) => ({ groupId, displayOrder: index })) }
        : undefined,
      externalData: {
        wizardCompleted: false,
        inventoryConfigured: false,
      },
    },
  })
  // Plan 6b (H14): con la tupla vieja del asistente (D18 lo cubre el normalizador del alta), un alta con otro IVA deja rastro.
  await registrarCambioDeIva(tx, {
    venueId,
    productId: created.id,
    producto: created.name,
    antes: null,
    despues: created.ivaTratamiento,
    staffId: actor.type === 'HUMAN' ? actor.staffId : null,
    origen: 'DASHBOARD',
  })
  if (actor.type === 'SERVICE') {
    await writeLegacyServiceProductCreationAuditForVenue(tx, { venueId, productId: created.id, actor })
  }
  return created
}

/**
 * Un choque de llave única (P2002) dice CUÁL columna chocó, para que el panel le diga al usuario qué código cambiar en vez de un
 * 500 genérico; un error de IVA sale en español. Lo demás se lanza tal cual.
 */
function traducirErrorDelAlta(error: unknown, data: WizardStep1Data): never {
  const providedSku = data.sku?.trim()
  const providedGtin = data.gtin?.trim()
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
    const target = (error.meta?.target as string[] | string | undefined) ?? ''
    const isSkuConflict = Array.isArray(target) ? target.includes('sku') : String(target).includes('sku')
    const isGtinConflict = Array.isArray(target) ? target.includes('gtin') : String(target).includes('gtin')
    if (isSkuConflict) {
      throw new AppError(
        `El SKU "${providedSku}" ya está en uso por otro producto en esta sucursal. Usa un código distinto o déjalo vacío para auto-generar.`,
        409,
      )
    }
    if (isGtinConflict) {
      throw new AppError(`El GTIN "${providedGtin}" ya está asignado a otro producto en esta sucursal.`, 409)
    }
    throw new AppError('Ya existe un producto con esos datos en esta sucursal.', 409)
  }
  traducirErrorDeIva(error)
  throw error
}

/**
 * Step 1: Create basic product
 * Returns productId for subsequent steps
 */
export async function createProductStep1(venueId: string, data: WizardStep1Data, actor: CatalogActor) {
  const category = await validarCategoriaDelAlta(venueId, data.categoryId)
  let product
  try {
    product = await prisma.$transaction(tx => crearProductoEnTx(tx, venueId, data, actor))
  } catch (error) {
    traducirErrorDelAlta(error, data)
  }

  return {
    success: true,
    productId: product.id,
    product: {
      id: product.id,
      name: product.name,
      price: product.price.toNumber(),
      category: category.name,
    },
    nextStep: 'inventory_decision',
    message: 'Product created successfully. Configure inventory next.',
  }
}

/**
 * Step 2: Configure inventory type
 * User decides if and how to track inventory
 */
export async function configureInventoryStep2(venueId: string, productId: string, data: WizardStep2Data) {
  // 🔴 Por negocio: el permiso se autorizó en `venueId`; un producto de otro negocio no existe.
  const product = await prisma.product.findUnique({
    where: { id: productId, venueId },
  })

  if (!product) {
    throw new AppError('Producto no encontrado', 404)
  }

  if (!productoLlevaInventario(data)) {
    // User doesn't want inventory tracking
    await prisma.product.update({
      where: { id: productId },
      data: {
        trackInventory: false,
        inventoryMethod: null,
        externalData: {
          ...(product.externalData as any),
          wizardCompleted: true,
          inventoryConfigured: true,
        },
      },
    })

    return {
      success: true,
      inventoryMethod: null,
      nextStep: 'complete',
      message: 'Product created without inventory tracking',
    }
  }

  if (!data.inventoryMethod) {
    throw new AppError('Elige cómo se controla el inventario de este producto', 400)
  }

  // Set inventory method (✅ WORLD-CLASS: Uses dedicated column)
  await setProductInventoryMethod(venueId, productId, data.inventoryMethod, { staffId: getContext()?.userId })

  await prisma.product.update({
    where: { id: productId },
    data: {
      externalData: {
        ...(product.externalData as any),
        inventoryConfigured: true,
      },
    },
  })

  return {
    success: true,
    inventoryMethod: data.inventoryMethod,
    nextStep: data.inventoryMethod === 'QUANTITY' ? 'simple_stock_setup' : 'recipe_setup',
    message: `Inventory method set to ${data.inventoryMethod}`,
  }
}

/**
 * Existencias y mínimo de un producto por cantidad, con su movimiento. Lo que no viaja queda como esté. Devuelve el saldo con el que queda.
 */
async function escribirExistenciasEnTx(
  tx: Prisma.TransactionClient,
  venueId: string,
  productId: string,
  data: { initialStock?: number; reorderPoint?: number },
): Promise<Decimal> {
  // La fila tiene que existir para poder tomar su candado; una existente no se toca.
  await tx.inventory.createMany({ data: [{ productId, venueId, currentStock: 0, minimumStock: 0 }], skipDuplicates: true })
  const [fila] = await tx.$queryRaw<Array<{ id: string; currentStock: Prisma.Decimal }>>`
    SELECT id, "currentStock" FROM "Inventory" WHERE "productId" = ${productId} FOR UPDATE`
  const saldoPrevio = new Decimal(fila.currentStock)
  // Sin existencias en la petición el saldo queda como esté: ni se escribe ni deja movimiento.
  const nuevoSaldo = data.initialStock === undefined ? saldoPrevio : new Decimal(data.initialStock)
  const delta = nuevoSaldo.minus(saldoPrevio)
  // Una fila en 0 y sin kardex (la deja el paso 2 o nace aquí) recibe el PRIMER saldo, no un ajuste.
  const esSaldoInicial =
    saldoPrevio.isZero() && !(await tx.inventoryMovement.findFirst({ where: { inventoryId: fila.id }, select: { id: true } }))

  await tx.inventory.update({
    where: { id: fila.id },
    data: {
      ...(data.initialStock === undefined ? {} : { currentStock: nuevoSaldo }),
      ...(data.reorderPoint === undefined ? {} : { minimumStock: new Decimal(data.reorderPoint) }),
    },
  })

  // Sin cambio de saldo no se inventa un movimiento de cero (sería ruido en el
  // kardex); re-correr el asistente con el mismo número no ensucia el historial.
  if (!delta.isZero()) {
    await tx.inventoryMovement.create({
      data: {
        inventoryId: fila.id,
        type: 'ADJUSTMENT',
        quantity: delta,
        previousStock: saldoPrevio,
        newStock: nuevoSaldo,
        reason: esSaldoInicial ? 'Saldo inicial (asistente de producto)' : 'Ajuste de existencias (asistente de producto)',
      },
    })
  }
  return nuevoSaldo
}

/**
 * Lo que guarda el paso 3 por piezas, dentro de una transacción que le pasan (el paso 3 suelto y el alta por piezas de un solo
 * paso, na1d52b5). Devuelve el saldo con el que queda.
 */
async function guardarPiezasEnTx(
  tx: Prisma.TransactionClient,
  venueId: string,
  productId: string,
  data: WizardStep3SimpleStockData,
): Promise<Decimal> {
  const esperado = data.expectedUpdatedAt ? new Date(data.expectedUpdatedAt) : undefined
  const mismaVersion = (v: Date) => !esperado || v.getTime() === esperado.getTime()
  // 🔴 Por negocio: sin esto se creaba un Inventory de ESTE negocio para el producto de otro.
  const product = await tx.product.findUnique({
    where: { id: productId, venueId },
    select: { externalData: true, updatedAt: true, recipe: { select: { id: true } } },
  })
  if (!product) throw new AppError('Producto no encontrado', 404)
  if (!mismaVersion(product.updatedAt)) throw productoCambioError()
  // La versión se vuelve a exigir al escribir el producto (abajo), salvo si este paso ya lo escribió y tiene su candado.
  let versionAlEscribir = esperado

  // ✅ Auto-switch de RECETA a CANTIDAD en vez de un 409.
  if (product.recipe) {
    // Este camino escribe el producto PRIMERO (switchInventoryMethod toma su candado): la versión se compara bajo ese mismo candado.
    if (esperado) {
      const [fila] = await tx.$queryRaw<Array<{ updatedAt: Date }>>`SELECT "updatedAt" FROM "Product" WHERE id = ${productId} FOR UPDATE`
      if (!fila || !mismaVersion(fila.updatedAt)) throw productoCambioError()
    }
    logger.info('🔄 Auto-switching from RECIPE to QUANTITY - cleaning up existing recipe')
    await switchInventoryMethod(venueId, productId, 'QUANTITY', tx)
    versionAlEscribir = undefined
  }

  const nuevoSaldo = await escribirExistenciasEnTx(tx, venueId, productId, data)

  // El producto AL FINAL, como la entrada de mercancía (inventario → costo): con el orden al revés, una
  // entrada del mismo producto a la vez se trababa con este paso (Postgres abortaba una de las dos).
  // Y queda «por cantidad» de verdad: antes sólo lo decía la respuesta, y un producto RECETA sin
  // receta, o sin inventario, recibía un saldo que la venta ignoraba.
  let updated
  try {
    updated = await tx.product.update({
      // Con versión: si otro la cambió desde que se leyó, no hay fila que escribir (P2025) y se revierte todo el paso.
      where: { id: productId, ...(versionAlEscribir ? { updatedAt: versionAlEscribir } : {}) },
      data: {
        trackInventory: true,
        inventoryMethod: 'QUANTITY',
        cost: new Decimal(data.costPerUnit), // ✅ Save cost per unit
        externalData: {
          ...(product.externalData as any),
          wizardCompleted: true,
          inventoryConfigured: true,
        },
      },
    })
  } catch (e) {
    if (versionAlEscribir && (e as { code?: string }).code === 'P2025') throw productoCambioError()
    throw e
  }
  // Una clase o una cita no llevan existencias: se revierte todo el paso (misma regla que Artículos).
  if (isNonInventoriable(updated.type, updated.trackInventory)) throw new AppError(NON_INVENTORIABLE_MESSAGE, 400)
  return nuevoSaldo
}

function respuestaDePiezas(saldoFinal: Decimal, data: WizardStep3SimpleStockData) {
  return {
    success: true,
    inventoryMethod: 'QUANTITY',
    initialStock: saldoFinal.toNumber(),
    minimumStock: data.reorderPoint,
    nextStep: 'complete',
    message: `Simple stock tracking configured: ${saldoFinal.toString()} unit(s) in stock`,
  }
}

/**
 * Step 3A: Setup simple stock (for retail/jewelry)
 * Creates/updates the product's raw material record
 */
export async function setupSimpleStockStep3(venueId: string, productId: string, data: WizardStep3SimpleStockData) {
  // 🔴 Todo cambio de saldo deja movimiento (audit Codex xhigh 2026-08-14). Antes
  // este paso escribía `currentStock` a secas —incluso PISANDO un inventario que
  // ya tenía saldo— sin `InventoryMovement`: el kardex nacía roto y la
  // reconciliación (`saldo == apertura + Σ deltas`) era imposible de cumplir.
  // Ése era el origen REAL del descuadre medido, no las ventas.
  //
  // 🔴 Y TODO el paso va en UNA transacción (auditorías de Codex, 29-sep): el cambio de receta a cantidad,
  // el producto, el saldo leído BAJO CANDADO de la fila, el kardex y el costo. Leído afuera, una venta en
  // medio dejaba saldo ≠ Σ movimientos; y un fallo al anotar el movimiento dejaba el saldo cambiado sin
  // kardex, o la receta ya borrada. La venta (`deductSimpleStock`) toma el mismo candado de la fila.
  const saldoFinal = await prisma.$transaction(tx => guardarPiezasEnTx(tx, venueId, productId, data))
  return respuestaDePiezas(saldoFinal, data)
}

/**
 * Step 3B: Setup recipe (for restaurants)
 * Creates recipe with ingredients
 */
export async function setupRecipeStep3(venueId: string, productId: string, data: WizardStep3RecipeData) {
  const product = await prisma.product.findUnique({
    where: { id: productId },
  })

  if (!product) {
    throw new AppError('Producto no encontrado', 404)
  }

  if (product.venueId !== venueId) {
    throw new AppError('El producto no pertenece a este negocio', 403)
  }

  // ✅ WORLD-CLASS: Auto-switch from QUANTITY to RECIPE if needed
  // Instead of blocking with 409 error, intelligently clean up conflicting config
  const existingQuantityStock = await prisma.rawMaterial.findFirst({
    where: {
      venueId,
      sku: `PRODUCT-${productId}`,
    },
  })

  if (existingQuantityStock) {
    logger.info('🔄 Auto-switching from QUANTITY to RECIPE - cleaning up existing quantity tracking')
    await switchInventoryMethod(venueId, productId, 'RECIPE')
  }

  // Validate that all ingredients exist
  const rawMaterialIds = data.ingredients.map(i => i.rawMaterialId)
  const rawMaterials = await prisma.rawMaterial.findMany({
    where: {
      id: { in: rawMaterialIds },
      venueId,
    },
  })

  if (rawMaterials.length !== rawMaterialIds.length) {
    throw new AppError('Algunos ingredientes no existen o no pertenecen a este negocio', 404)
  }

  // Create recipe
  const recipe = await createRecipe(venueId, productId, {
    portionYield: data.portionYield,
    prepTime: data.prepTime,
    cookTime: data.cookTime,
    notes: data.notes,
    lines: data.ingredients.map(ing => ({
      rawMaterialId: ing.rawMaterialId,
      quantity: ing.quantity,
      unit: ing.unit as Unit,
      isOptional: ing.isOptional || false,
      substituteNotes: ing.substituteNotes,
      isVariable: ing.isVariable,
      linkedModifierGroupId: ing.linkedModifierGroupId,
    })),
  })

  // Mark wizard as complete
  await prisma.product.update({
    where: { id: productId },
    data: {
      externalData: {
        ...(product.externalData as any),
        wizardCompleted: true,
        inventoryConfigured: true,
      },
    },
  })

  return {
    success: true,
    inventoryMethod: 'RECIPE',
    recipeId: recipe.id,
    recipeCost: recipe.totalCost.toNumber(),
    portionYield: data.portionYield,
    ingredientCount: data.ingredients.length,
    nextStep: 'complete',
    message: `Recipe configured with ${data.ingredients.length} ingredient(s)`,
  }
}

type RenglonVisto = NonNullable<EditProductWithInventoryDto['expectedRecipe']>['lines'][number]
/** Los ingredientes para compararlos: sin orden, sin costos calculados, y con el decimal y el `null` de la base iguales a los del panel. */
const firmaDeRenglones = (lines: Array<Omit<RenglonVisto, 'quantity'> & { quantity: number | Prisma.Decimal }>) =>
  JSON.stringify(
    lines
      .map(l => [
        l.rawMaterialId,
        Number(l.quantity),
        l.unit,
        l.isOptional,
        l.substituteNotes || null,
        l.isVariable,
        l.linkedModifierGroupId,
      ])
      .sort(([a], [b]) => (String(a) < String(b) ? -1 : 1)),
  )

/**
 * La ventana del producto guarda TODO en una petición y una transacción (hz:2cf27d4c:D3): el producto, y sus existencias o su receta. O queda
 * todo o nada. Antes eran tres peticiones, y según cuál fallara quedaba medio producto o se regresaban los ingredientes que otro corrigió.
 * Lo que otra persona cambió de lo que aquí se reemplaza ⇒ 409 PRODUCT_CHANGED.
 */
export async function editProductWithInventory(
  venueId: string,
  productId: string,
  { product, inventory, expectedRecipe }: EditProductWithInventoryDto,
  actor: CatalogActor,
  veCostos = true,
) {
  let receta: { accion: 'RECIPE_CREATED' | 'RECIPE_UPDATED' | 'RECIPE_DELETED'; id: string } | undefined
  // «Ajustar existencias» con una compra toma las filas al revés (Inventory → Product): la que Postgres aborte se repite completa.
  const guardado = await reintentarSiHayBloqueoMutuo('editProductWithInventory', () =>
    updateProduct(
      venueId,
      productId,
      { ...product, trackInventory: true, inventoryMethod: inventory.method } as Parameters<typeof updateProduct>[2],
      actor,
      undefined,
      {
        veCostos,
        enTx: {
          // El candado de recetas va antes que el negocio y el producto en todos sus escritores (`catalogPublicationAuthorityLock`).
          antes: tx => acquireRecipeCostGraphVenueLockV1(tx, venueId),
          despues: async tx => {
            receta = undefined // un intento abortado no deja bitácora
            if (inventory.method === 'QUANTITY') {
              // Pasar de receta a cantidad quita la receta que se vio. Una guardada en un producto que no se llevaba así se queda: la
              // ventana no la enseñó.
              const hoy =
                product.expectedInventoryMethod === 'RECIPE' ? await findAndLockRecipeGraphByProductV1(tx, venueId, productId) : null
              if (hoy) {
                const datos = ({ id, portionYield, prepTime, cookTime, notes, lines }: NonNullable<typeof expectedRecipe> | typeof hoy) =>
                  JSON.stringify([id, portionYield, prepTime, cookTime, notes, firmaDeRenglones(lines)])
                if (!expectedRecipe || datos(hoy) !== datos(expectedRecipe)) throw productoCambioError()
                // El primer costo pudo llegar mientras se guardaba (Codex r3 #2).
                if (!veCostos && Number(hoy.totalCost) !== 0) throw costoGuardadoError()
                await tx.recipe.delete({ where: { id: hoy.id } })
                receta = { accion: 'RECIPE_DELETED', id: hoy.id }
              }
              await escribirExistenciasEnTx(tx, venueId, productId, inventory)
            } else {
              const { recipe } = inventory
              const hoy = await findAndLockRecipeGraphByProductV1(tx, venueId, productId)
              if (hoy?.id !== expectedRecipe?.id) throw productoCambioError()
              if (!hoy) {
                if (!recipe.lines) throw new AppError('Agrega al menos un ingrediente', 400)
                const nueva = await createRecipeEnTx(tx, venueId, productId, {
                  ...recipe,
                  portionYield: recipe.portionYield ?? 1,
                } as CreateRecipeDto)
                receta = { accion: 'RECIPE_CREATED', id: nueva.id }
              } else {
                // Reemplazar los ingredientes exige que sigan siendo los que se vieron. Sin reemplazarlos, que siga habiendo: con una
                // receta vacía la venta no descuenta nada.
                if (recipe.lines ? firmaDeRenglones(hoy.lines) !== firmaDeRenglones(expectedRecipe!.lines) : hoy.lines.length === 0)
                  throw productoCambioError()
                if (Object.keys(recipe).length > 0) {
                  await updateRecipeEnTx(tx, venueId, productId, recipe as UpdateRecipeDto, { variablesComoVienen: true })
                  receta = { accion: 'RECIPE_UPDATED', id: hoy.id }
                }
              }
            }
          },
        },
      },
    ),
  )
  if (receta)
    logAction({
      venueId,
      staffId: actor.type === 'HUMAN' ? actor.staffId : undefined,
      action: receta.accion,
      entity: 'Recipe',
      entityId: receta.id,
      data: { productId, productName: guardado.name, source: 'PRODUCT_EDIT' },
    })
  return { productId, inventoryMethod: inventory.method }
}

/**
 * Alta por piezas en UN solo paso (na1d52b5, 17-nov-2026, tras la parada de Codex r4): el producto, su método «por piezas», su fila
 * de inventario y su saldo inicial con su movimiento se guardan en UNA transacción. Nadie puede verlo, venderlo, ligarlo por SKU
 * (agregadores) ni encenderlo antes de que exista con sus piezas; si algo falla o el SERVIDOR se reinicia a medio camino, no queda
 * nada; y el gobierno del catálogo maestro se revisa bajo el mismo candado que el alta (antes: tres pasos con huecos entre ellos).
 */
async function altaPorPiezasEnUnSoloPaso(
  venueId: string,
  data: { product: WizardStep1Data; simpleStock?: WizardStep3SimpleStockData },
  actor: CatalogActor,
) {
  await validarCategoriaDelAlta(venueId, data.product.categoryId)
  let alta!: { productId: string; saldo?: Decimal }
  try {
    alta = await prisma.$transaction(async tx => {
      const created = await crearProductoEnTx(tx, venueId, data.product, actor)
      // El paso 2 por piezas (`setProductInventoryMethod`), en la misma transacción.
      const porPiezas = await tx.product.update({
        where: { id: created.id, venueId },
        data: {
          trackInventory: true,
          inventoryMethod: 'QUANTITY',
          externalData: { ...(created.externalData as any), inventoryConfigured: true },
        },
      })
      await pedirCuadreAlVolverACantidad(tx, created.id)
      await ensureQuantityInventoryRow(tx, porPiezas)
      const saldo = data.simpleStock ? await guardarPiezasEnTx(tx, venueId, created.id, data.simpleStock) : undefined
      return { productId: created.id, saldo }
    })
  } catch (error) {
    traducirErrorDelAlta(error, data.product)
  }

  const staffId = actor.type === 'HUMAN' ? actor.staffId : undefined
  logAction({
    venueId,
    staffId,
    action: 'PRODUCT_INVENTORY_METHOD_SET',
    entity: 'Product',
    entityId: alta.productId,
    data: { inventoryMethod: 'QUANTITY' },
  })
  logAction({
    venueId,
    staffId,
    action: 'PRODUCT_CREATED',
    entity: 'Product',
    entityId: alta.productId,
    data: { name: data.product.name, inventoryMethod: 'QUANTITY' },
  })

  return {
    success: true,
    productId: alta.productId,
    inventoryMethod: 'QUANTITY' as const,
    details: alta.saldo && data.simpleStock ? respuestaDePiezas(alta.saldo, data.simpleStock) : undefined,
    message: 'Product created successfully with inventory configuration',
  }
}

/**
 * Complete wizard flow - all in one call
 * For simpler UIs that don't need step-by-step
 */
export async function createProductWithInventory(
  venueId: string,
  data: {
    product: WizardStep1Data
    inventory: WizardStep2Data
    simpleStock?: WizardStep3SimpleStockData
    recipe?: WizardStep3RecipeData
  },
  actor: CatalogActor,
) {
  // na1d52b5: un tipo que no lleva inventario (clase, cita, servicio…) no puede nacer con él, aunque falte el saldo inicial (Codex
  // r3 #3): la misma regla que la edición normal (`isNonInventoriable`).
  const llevaInventario = productoLlevaInventario(data.inventory)
  if (llevaInventario && isNonInventoriable(data.product.type, true)) {
    throw new AppError(NON_INVENTORIABLE_MESSAGE, 400)
  }
  // Por piezas (todos los planes): todo en una transacción. La receta (Premium) sigue en pasos, como siempre.
  if (llevaInventario && data.inventory.inventoryMethod === 'QUANTITY') {
    return altaPorPiezasEnUnSoloPaso(venueId, data, actor)
  }

  // Step 1: Create product
  const step1Result = await createProductStep1(venueId, data.product, actor)
  const productId = step1Result.productId

  try {
    // Step 2: Configure inventory
    const step2Result = await configureInventoryStep2(venueId, productId, data.inventory)

    // Step 3: Setup inventory details
    let step3Result
    if (step2Result.inventoryMethod === 'QUANTITY' && data.simpleStock) {
      step3Result = await setupSimpleStockStep3(venueId, productId, data.simpleStock)
    } else if (step2Result.inventoryMethod === 'RECIPE' && data.recipe) {
      step3Result = await setupRecipeStep3(venueId, productId, data.recipe)
    }

    logAction({
      venueId,
      staffId: actor.type === 'HUMAN' ? actor.staffId : undefined,
      action: 'PRODUCT_CREATED',
      entity: 'Product',
      entityId: productId,
      data: { name: data.product.name, inventoryMethod: step2Result.inventoryMethod },
    })

    return {
      success: true,
      productId,
      inventoryMethod: step2Result.inventoryMethod,
      details: step3Result,
      message: 'Product created successfully with inventory configuration',
    }
  } catch (error) {
    // Rollback: Delete the product if inventory setup fails
    await prisma.product.delete({
      where: { id: productId },
    })
    throw error
  }
}

/**
 * Get wizard progress for a product
 * Returns current step and what's completed
 */
export async function getWizardProgress(venueId: string, productId: string) {
  const product = await prisma.product.findUnique({
    where: { id: productId, venueId },
    include: {
      recipe: {
        select: {
          id: true,
          totalCost: true,
          lines: {
            select: {
              rawMaterialId: true,
            },
          },
        },
      },
    },
  })

  if (!product) {
    throw new AppError('Producto no encontrado', 404)
  }

  const externalData = (product.externalData as any) || {}
  const wizardCompleted = externalData.wizardCompleted || false
  const inventoryConfigured = externalData.inventoryConfigured || false
  const inventoryMethod = product.inventoryMethod // ✅ WORLD-CLASS: Read from dedicated column

  // ✅ WORLD-CLASS: Check if quantity tracking inventory exists (Inventory table, not RawMaterial)
  const inventoryRecord = await prisma.inventory.findUnique({
    where: {
      productId,
    },
  })

  return {
    productId: product.id,
    productName: product.name,
    wizardCompleted,
    steps: {
      productCreated: true,
      inventoryDecided: !!product.inventoryMethod,
      inventoryConfigured,
    },
    inventoryMethod,
    details:
      inventoryMethod === 'QUANTITY' && inventoryRecord
        ? {
            currentStock: inventoryRecord.currentStock.toNumber(),
            minimumStock: inventoryRecord.minimumStock.toNumber(),
            reservedStock: inventoryRecord.reservedStock.toNumber(),
            costPerUnit: product.cost?.toNumber() || 0, // ✅ Include cost per unit
          }
        : inventoryMethod === 'RECIPE' && product.recipe
          ? {
              recipeId: product.recipe.id,
              recipeCost: product.recipe.totalCost.toNumber(),
              ingredientCount: product.recipe.lines.length,
            }
          : null,
    nextStep: !product.inventoryMethod
      ? 'inventory_decision'
      : !inventoryConfigured
        ? inventoryMethod === 'QUANTITY'
          ? 'simple_stock_setup'
          : 'recipe_setup'
        : 'complete',
  }
}

/**
 * Switch inventory method (auto-conversion)
 * Handles conversion between QUANTITY ↔ RECIPE
 * Automatically removes old configuration and updates inventoryMethod
 */
export async function switchInventoryMethod(
  venueId: string,
  productId: string,
  newMethod: InventoryMethod,
  db?: Prisma.TransactionClient,
  veCostos = true,
): Promise<{ success: true; newMethod: InventoryMethod; message: string }> {
  // Con `db`, dentro de la transacción del llamador (el paso 3 del asistente): si algo falla después,
  // la receta sigue ahí.
  if (!db) return prisma.$transaction(tx => switchInventoryMethod(venueId, productId, newMethod, tx, veCostos))

  const product = await db.product.findUnique({ where: { id: productId }, select: { venueId: true } })
  if (!product) {
    throw new AppError('Producto no encontrado', 404)
  }
  if (product.venueId !== venueId) {
    throw new AppError('El producto no pertenece a este negocio', 403)
  }

  // 🔴 El producto PRIMERO (toma su candado de fila) y DESPUÉS se toca la configuración vieja por
  // `productId` (auditoría de Codex, 29-sep): otro cambio que escribe el mismo producto espera aquí o
  // ya terminó, y lo que sigue ve lo que dejó. Y `deleteMany`: lo que otro ya borró no es error.
  const updated = await db.product.update({
    where: { id: productId },
    data: {
      inventoryMethod: newMethod,
    },
  })
  if (newMethod === 'RECIPE') {
    // Conector Shopify (12 bis.5, #9): bajo receta la venta ya no escribe Inventory, así que la pareja se suspende.
    // Orden de candados (§10.3, N24): el `product.update` de arriba ya tomó el Product; sigue la pareja.
    await suspenderParejaPorReceta(db, updated)
    // hz:7dc9092c:D13: la fila de Inventory se CONSERVA y no se toca. Borrarla se llevaba en cascada todo el historial del producto
    // (ventas, entradas, ajustes, conteos) y su costo de ventas. Bajo receta nadie la lee como existencia (los lectores miran el
    // método) y, sin UPDATE de `currentStock`, el guardia de Shopify no encola nada. Al volver a piezas regresa con su último
    // saldo, como ya pasaba por `setProductInventoryMethod` y el PATCH del producto.
  } else if (newMethod === 'QUANTITY') {
    // Conector Shopify: la pareja suspendida por la receta pide su cuadre (antes de Inventory, §10.3).
    await pedirCuadreAlVolverACantidad(db, productId)
    // Switching TO QUANTITY: Remove existing recipe (lines first: foreign key)
    await db.recipeLine.deleteMany({ where: { recipe: { productId } } })
    // Quien no ve costos sólo se lleva una receta en $0: el primer costo pudo llegar mientras se guardaba (Codex r3 #2).
    await db.recipe.deleteMany({ where: { productId, ...(veCostos ? {} : { totalCost: 0 }) } })
    if (!veCostos && (await db.recipe.count({ where: { productId } })) > 0) throw costoGuardadoError()
  }
  await ensureQuantityInventoryRow(db, updated)

  return {
    success: true,
    newMethod,
    message: `Inventory method switched to ${newMethod} successfully`,
  }
}
