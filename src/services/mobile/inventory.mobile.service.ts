/**
 * Mobile Inventory Service
 *
 * Stock overview and stock count management for iOS/Android apps.
 */

import prisma from '../../utils/prismaClient'
import logger from '../../config/logger'
import { BadRequestError, ConflictError, NotFoundError } from '../../errors/AppError'
import { MovementType, Prisma, RawMaterialMovementType, StockCountStatus } from '@prisma/client'
import { checkAndCreateLowStockAlert } from '../dashboard/rawMaterial.service'
import { crearLoteEnTx, deductStockFIFOInTx } from '../dashboard/fifoBatch.service'
import { centavos } from '../inventory/importeDelLote'
import { modoDeLotesEnTx } from '../inventory/modoDeLotes'
import { CANTIDAD_INVALIDA } from '../shared/renglonDeCompra'
import { withDeadlockRetry, withSerializableRetry } from '../../utils/serializableRetry'
import { logAction } from '../dashboard/activity-log.service'
import { computeInventoryAvailability } from '../dashboard/product.dashboard.service'
import { productoComprable } from '../shared/productoComprable'
import { resumirConteo, estadoParaClientes, retencionShopify } from '../shared/stockCountSummary'
import {
  apartadasBajoCandado,
  ENVIO_EN_CAMINO,
  refrescarEspejoParaConteo,
  type DepsConteo,
  type MotivoRetenido,
} from '../commerce-channels/shopify/shopify.count.service'
import { notifyShopify } from '../commerce-channels/shopify/shopify.notify.service'
import {
  conMovimientoDespues,
  contadoHaceMsInvalido,
  hayMovimientoDesde,
  horaDeLaLinea,
  loDeDespuesDelInsumo,
  loDeDespuesDelProducto,
  VENTANA_DE_LA_TANDA_MS,
} from './stockCountBase'

// NOTE: When full inventory management is implemented in mobile (iOS/Android),
// all CRUD operations (products, raw materials, recipes, suppliers, POs) must
// include logAction calls matching the dashboard pattern. See:
// - product.dashboard.service.ts (PRODUCT_CREATED/UPDATED/DELETED)
// - rawMaterial.service.ts (RAW_MATERIAL_CREATED/UPDATED/DELETED, STOCK_ADJUSTED)
// - recipe.service.ts (RECIPE_CREATED/UPDATED/DELETED)
// - supplier.service.ts (SUPPLIER_CREATED/UPDATED/DELETED)
// - purchaseOrder.service.ts (PURCHASE_ORDER_* actions)

export interface StockOverviewFilters {
  search?: string
  categoryId?: string
  sortBy?: 'name_asc' | 'name_desc' | 'stock_low' | 'stock_high'
}

/**
 * Get stock overview for a venue - products with inventory tracking enabled.
 */
export async function getStockOverview(venueId: string, page: number, pageSize: number, filters?: StockOverviewFilters) {
  const skip = (page - 1) * pageSize
  const take = pageSize

  const whereClause: any = {
    venueId,
    trackInventory: true,
    active: true,
    deletedAt: null,
  }

  if (filters?.search) {
    const term = filters.search.trim()
    whereClause.OR = [
      { name: { contains: term, mode: 'insensitive' } },
      { sku: { contains: term, mode: 'insensitive' } },
      { gtin: { contains: term, mode: 'insensitive' } },
    ]
  }

  if (filters?.categoryId) {
    whereClause.categoryId = filters.categoryId
  }

  // Determine ordering. El nombre de un producto se puede repetir: sin desempate único, Postgres puede acomodar dos
  // homónimos distinto en cada página y uno sale dos veces mientras el otro no sale nunca. Las apps recorren todas las
  // páginas (hz:7dc9092c:D8), así que el orden tiene que ser el mismo en cada una.
  let orderBy: any = [{ name: 'asc' }, { id: 'asc' }]
  if (filters?.sortBy === 'name_desc') orderBy = [{ name: 'desc' }, { id: 'desc' }]
  // stock_low/stock_high will be sorted after query since stock is in a relation

  const [products, total] = await Promise.all([
    prisma.product.findMany({
      where: whereClause,
      include: {
        inventory: true,
        category: { select: { id: true, name: true } },
        // La receta es imprescindible para los productos con
        // inventoryMethod=RECIPE: su disponibilidad NO vive en `inventory`
        // (nunca tienen registro propio), se calcula desde los insumos.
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
      orderBy,
      skip,
      take,
    }),
    prisma.product.count({ where: whereClause }),
  ])

  const items = products.map(p => {
    // hz:7dc9092c:D13: un producto que pasó a receta conserva su fila de cuando era por pieza; ya no es su existencia.
    const inv = p.inventoryMethod === 'RECIPE' ? null : p.inventory
    const reservedStock = inv ? Number(inv.reservedStock) : 0
    // 🔴 MISMA fuente de verdad que el POS y el dashboard. Antes esto hacía
    // `inventory?.currentStock ?? 0`, así que TODO producto por receta salía
    // en 0 (rojo, "agotado") aunque el POS lo vendiera sin problema: los
    // productos RECIPE nunca tienen registro propio en `inventory`, su
    // disponibilidad son las porciones que alcanzan los insumos.
    //
    // El administrador veía "Hamburguesa de Pollo: 0" mientras el mesero la
    // vendía con "Disponible: 33". Dos pantallas de la misma app, dos
    // verdades distintas. (Encontrado en una D3, 2026-07-28.)
    const { availableQuantity, availableQuantityExact, limitingIngredient } = computeInventoryAvailability(p)
    // El exacto primero: en un producto por peso `availableQuantity` viene
    // truncado a entero por compatibilidad, y la pantalla de Inventario es
    // justo donde el dueño necesita ver los 8.065 kg, no "8".
    const currentStock = availableQuantityExact ?? availableQuantity ?? (inv ? Number(inv.currentStock) : 0)
    return {
      id: p.id,
      name: p.name,
      sku: p.sku,
      gtin: p.gtin,
      imageUrl: p.imageUrl,
      categoryName: p.category?.name ?? null,
      unit: p.unit,
      onHand: currentStock,
      available: currentStock - reservedStock,
      onOrder: 0, // TODO: implement purchase orders
      // ADITIVOS: el cliente los usa para explicar QUÉ se acabó en un
      // producto por receta, en vez de un "0" sin causa. Los clientes viejos
      // los ignoran.
      inventoryMethod: p.inventoryMethod ?? null,
      limitingIngredientName: limitingIngredient?.name ?? null,
      // ADITIVO (hz:99a60f18:D1): si la hoja de compras lo ofrece. Lo decide el mismo clasificador que el alta.
      comprable: productoComprable(p),
    }
  })

  // Sort by stock if requested
  if (filters?.sortBy === 'stock_low') {
    items.sort((a, b) => a.onHand - b.onHand)
  } else if (filters?.sortBy === 'stock_high') {
    items.sort((a, b) => b.onHand - a.onHand)
  }

  return {
    items,
    pagination: {
      page,
      pageSize,
      total,
      totalPages: Math.ceil(total / pageSize),
    },
  }
}

// Alias: la regla vive en shared/stockCountSummary.ts (la usan /dashboard y el MCP).
const clientStockCountStatus = estadoParaClientes

type LockedStockCount = {
  id: string
  status: StockCountStatus
  revision: number
  applyingAt: Date | null
  lastWriteId: string | null
  lastWriteBase: number | null
  lastWriteRevision: number | null
  lastWriteSeq: number | null
}

const STOCK_COUNT_REVISION_CONFLICT_MESSAGE = 'El conteo cambió desde que lo viste. Revisa el estado actual antes de continuar.'
const STOCK_COUNT_APPLYING_MESSAGE = 'Este conteo se está aplicando al inventario. Espera unos segundos y vuelve a intentarlo.'

function validateExpectedRevision(expectedRevision: number | undefined): void {
  if (expectedRevision !== undefined && (!Number.isInteger(expectedRevision) || expectedRevision < 0)) {
    throw new BadRequestError('La revisión esperada debe ser un entero mayor o igual a cero')
  }
}

async function lockStockCount(tx: Prisma.TransactionClient, countId: string, venueId: string): Promise<LockedStockCount | null> {
  const rows = await tx.$queryRaw<LockedStockCount[]>`
    SELECT id, status, revision, "applyingAt", "lastWriteId", "lastWriteBase", "lastWriteRevision", "lastWriteSeq"
    FROM "StockCount"
    WHERE id = ${countId} AND "venueId" = ${venueId}
    FOR UPDATE
  `
  return rows[0] ?? null
}

function throwRevisionConflict(locked: LockedStockCount, countId: string, venueId: string, expectedRevision: number): never {
  throw new ConflictError(STOCK_COUNT_REVISION_CONFLICT_MESSAGE, 'INVENTORY_COUNT_REVISION_CONFLICT', {
    venueId,
    countId,
    expectedRevision,
    currentRevision: locked.revision,
    status: locked.status,
  })
}

// hz:fadcb147:D35 — el número de envío del aparato: un cuid v1 (como todo id que nace fuera de Prisma) que el aparato usa en
// TODOS sus envíos desde una misma revisión base, y un orden que sube en cada intento.
const WRITE_ID = /^c[a-z0-9]{24}$/

type EnvioDelAparato = { writeId: string; writeSeq: number }

function validarEnvio(writeId: unknown, writeSeq: unknown, expectedRevision: number | undefined): EnvioDelAparato | undefined {
  if (writeId === undefined || writeId === null) return undefined
  if (typeof writeId !== 'string' || !WRITE_ID.test(writeId)) {
    throw new BadRequestError('El número del envío no es válido')
  }
  if (typeof writeSeq !== 'number' || !Number.isInteger(writeSeq) || writeSeq < 1) {
    throw new BadRequestError('El número del envío requiere su orden (un entero mayor o igual a uno)')
  }
  // Sin la revisión no hay base desde la cual seguir escribiendo (Codex D35 plan r1 #7).
  if (expectedRevision === undefined) throw new BadRequestError('El número del envío requiere la revisión esperada')
  return { writeId, writeSeq }
}

/**
 * hz:fadcb147:D35 — desde qué revisión se juzga el envío. Si lo último escrito en el conteo fue ESTE envío (mismo número, misma
 * base) y nadie subió la revisión después, el aparato perdió la respuesta y sigue escribiendo encima de lo que él mismo dejó: la
 * base efectiva es la revisión actual. Cualquier otro escritor (PUT sin número, confirm, cancel, panel, MCP) sube la revisión y
 * deja de coincidir con `lastWriteRevision`. Un intento viejo que llega tarde (orden menor) no pasa. Si no, la base es la que
 * mandó el aparato, como siempre.
 */
function sigueLaCadena(locked: LockedStockCount, expectedRevision: number | undefined, envio: EnvioDelAparato | undefined) {
  return (
    !!envio &&
    locked.lastWriteId === envio.writeId &&
    locked.lastWriteBase === expectedRevision &&
    locked.lastWriteRevision === locked.revision &&
    envio.writeSeq >= (locked.lastWriteSeq ?? 0)
  )
}

function baseEfectiva(locked: LockedStockCount, expectedRevision: number | undefined, envio: EnvioDelAparato | undefined) {
  return sigueLaCadena(locked, expectedRevision, envio) ? locked.revision : expectedRevision
}

function assertExpectedRevision(locked: LockedStockCount, countId: string, venueId: string, expectedRevision?: number): void {
  if (expectedRevision !== undefined && locked.revision !== expectedRevision) {
    throwRevisionConflict(locked, countId, venueId, expectedRevision)
  }
}

function throwStockCountApplying(locked: LockedStockCount, countId: string, venueId: string): never {
  throw new ConflictError(STOCK_COUNT_APPLYING_MESSAGE, 'STOCK_COUNT_APPLYING', {
    venueId,
    countId,
    currentRevision: locked.revision,
    status: locked.status,
  })
}

/**
 * Get stock counts for a venue.
 */
export async function getStockCounts(venueId: string) {
  const counts = await prisma.stockCount.findMany({
    // 🔴 Un conteo CANCELLED no viaja a las apps, y quien lo obliga es iOS:
    // `enum StockCountStatus: String, Codable` sólo declara IN_PROGRESS y
    // COMPLETED, y `StockCount.status` no es opcional — UNA fila cancelada
    // tumba el decode del ARRAY entero (avoqado-ios
    // `Inventory/Models/InventoryModels.swift`). Android NO se rompe: allá
    // `status` es un `String` con rama `else -> status`
    // (`inventory/data/model/InventoryModels.kt`). La exclusión sigue siendo
    // obligatoria por iOS. El MCP y el dashboard sí los enseñan: los dos leen
    // por su cuenta (`services/dashboard/stockCountAudit.service.ts`), sin
    // este filtro.
    where: { venueId, status: { not: 'CANCELLED' } },
    include: {
      items: {
        include: {
          product: { select: { id: true, name: true, sku: true, gtin: true, imageUrl: true } },
          rawMaterial: { select: { id: true, name: true, sku: true, gtin: true, unit: true } },
        },
      },
      createdByUser: { select: { id: true, firstName: true, lastName: true } },
    },
    orderBy: { createdAt: 'desc' },
  })

  return counts.map(c => ({
    id: c.id,
    revision: c.revision,
    type: c.type,
    status: clientStockCountStatus(c.status),
    note: c.note,
    createdAt: c.createdAt.toISOString(),
    createdBy: c.createdByUser ? `${c.createdByUser.firstName} ${c.createdByUser.lastName}` : null,
    itemCount: c.items.length,
    // Aditivo: qué se contó de verdad. Sólo líneas con countedAt.
    summary: resumirConteo(
      c.items.map(i => ({ expected: i.expected, counted: i.counted, countedAt: i.countedAt, unit: i.rawMaterial?.unit ?? null })),
    ),
    items: c.items.map(mapCountItem),
  }))
}

/**
 * Map a StockCountItem (product OR raw-material line) to the wire shape.
 * Compat: `productId` falls back to the raw material id so pre-ingredient
 * app versions (which decode it as non-optional) keep parsing; they can
 * still count the line because updates go by item.id. New clients switch
 * on `itemType` / `rawMaterialId`.
 */
export function mapCountItem(item: {
  id: string
  productId: string | null
  rawMaterialId: string | null
  expected: unknown
  counted: unknown
  countedAt: Date | null
  shopifyHeldAt: Date | null
  shopifyHeldReason: string | null
  product: { name: string; sku: string | null; gtin: string | null; imageUrl: string | null } | null
  rawMaterial: { name: string; sku: string | null; gtin: string | null; unit: string } | null
}) {
  return {
    id: item.id,
    productId: item.productId ?? item.rawMaterialId,
    rawMaterialId: item.rawMaterialId,
    itemType: item.rawMaterialId ? 'RAW_MATERIAL' : 'PRODUCT',
    productName: item.product?.name ?? item.rawMaterial?.name ?? '',
    sku: item.product?.sku ?? item.rawMaterial?.sku ?? null,
    gtin: item.product?.gtin ?? item.rawMaterial?.gtin ?? null,
    imageUrl: item.product?.imageUrl ?? null,
    unit: item.rawMaterial?.unit ?? null,
    expected: Number(item.expected),
    // Se conserva como número aunque la línea no esté contada: un null aquí
    // revienta el Double no nulable de Android. La verdad de «¿se contó?» es
    // countedAt, no este número.
    counted: Number(item.counted),
    difference: Number(item.counted) - Number(item.expected),
    // null = todavía no se ha contado. Las apps lo leen como `yaSeConto`.
    countedAt: item.countedAt ? item.countedAt.toISOString() : null,
    // Aditivo (L5): la línea contada que NO se aplicó por Shopify (hora ISO UTC + motivo); null = se aplicó.
    shopifyHeld: retencionShopify(item),
  }
}

/**
 * List active raw materials (ingredients) — for the cycle-count "add items"
 * picker and barcode matching in the counting flow.
 */
export async function getRawMaterials(venueId: string) {
  const rawMaterials = await prisma.rawMaterial.findMany({
    where: { venueId, active: true, deletedAt: null },
    select: { id: true, name: true, sku: true, gtin: true, unit: true, currentStock: true },
    orderBy: { name: 'asc' },
  })
  return rawMaterials.map(rm => ({
    id: rm.id,
    name: rm.name,
    sku: rm.sku,
    gtin: rm.gtin,
    unit: rm.unit,
    onHand: Number(rm.currentStock),
  }))
}

/**
 * Create a new stock count.
 */
export async function createStockCount(
  venueId: string,
  userId: string,
  type: 'CYCLE' | 'FULL',
  productIds?: string[],
  // Opt-in (additive): only clients that understand ingredient lines send
  // these — old app versions keep getting product-only counts.
  includeRawMaterials?: boolean,
  rawMaterialIds?: string[],
) {
  // For FULL count, get all products with inventory tracking
  let productsToCount: { id: string; currentStock: number }[] = []
  let rawMaterialsToCount: { id: string; currentStock: number }[] = []

  if (type === 'FULL') {
    // RECIPE products are excluded: their stock derives from ingredient
    // consumption, so physically counting the finished product is meaningless
    // (Square Recipes parity: counts cover QUANTITY products + ingredients).
    const products = await prisma.product.findMany({
      where: { venueId, trackInventory: true, active: true, deletedAt: null, inventoryMethod: { not: 'RECIPE' } },
      include: { inventory: true },
    })
    productsToCount = products.map(p => ({
      id: p.id,
      currentStock: p.inventory ? Number(p.inventory.currentStock) : 0,
    }))

    if (includeRawMaterials) {
      const rawMaterials = await prisma.rawMaterial.findMany({
        where: { venueId, active: true, deletedAt: null },
        select: { id: true, currentStock: true },
      })
      rawMaterialsToCount = rawMaterials.map(rm => ({ id: rm.id, currentStock: Number(rm.currentStock) }))
    }
  } else {
    if (productIds && productIds.length > 0) {
      const products = await prisma.product.findMany({
        where: { id: { in: productIds }, venueId, active: true, deletedAt: null, inventoryMethod: { not: 'RECIPE' } },
        include: { inventory: true },
      })
      productsToCount = products.map(p => ({
        id: p.id,
        currentStock: p.inventory ? Number(p.inventory.currentStock) : 0,
      }))
    }
    if (rawMaterialIds && rawMaterialIds.length > 0) {
      const rawMaterials = await prisma.rawMaterial.findMany({
        where: { id: { in: rawMaterialIds }, venueId, active: true, deletedAt: null },
        select: { id: true, currentStock: true },
      })
      rawMaterialsToCount = rawMaterials.map(rm => ({ id: rm.id, currentStock: Number(rm.currentStock) }))
    }
  }

  // Un conteo sin líneas no es un conteo: el POS lo daría por "Completado" y el
  // gerente perdería el recorrido entero sin un solo aviso. Pasó de verdad —
  // mandó un producto con inventoryMethod RECIPE, que aquí se descarta a
  // propósito (su existencia se calcula desde los insumos), y el conteo se
  // guardó vacío. Mejor fallar aquí que archivar un conteo que miente.
  if (productsToCount.length === 0 && rawMaterialsToCount.length === 0) {
    throw new BadRequestError(
      'Ninguno de los productos seleccionados se puede contar. Los productos con receta no ' +
        'llevan existencia propia: cuenta sus insumos.',
    )
  }

  const count = await prisma.stockCount.create({
    data: {
      venueId,
      type,
      status: 'IN_PROGRESS',
      createdById: userId,
      items: {
        create: [
          ...productsToCount.map(p => ({
            productId: p.id,
            expected: p.currentStock,
            counted: 0,
          })),
          ...rawMaterialsToCount.map(rm => ({
            rawMaterialId: rm.id,
            expected: rm.currentStock,
            counted: 0,
          })),
        ],
      },
    },
    include: {
      items: {
        include: {
          product: { select: { id: true, name: true, sku: true, gtin: true, imageUrl: true } },
          rawMaterial: { select: { id: true, name: true, sku: true, gtin: true, unit: true } },
        },
      },
    },
  })

  logAction({
    staffId: userId,
    venueId,
    action: 'STOCK_COUNT_CREATED',
    entity: 'StockCount',
    entityId: count.id,
    data: { type, itemCount: count.items.length, rawMaterialCount: rawMaterialsToCount.length, source: 'MOBILE' },
  })

  return {
    id: count.id,
    revision: count.revision,
    type: count.type,
    status: clientStockCountStatus(count.status),
    note: count.note,
    createdAt: count.createdAt.toISOString(),
    createdBy: null,
    itemCount: count.items.length,
    summary: resumirConteo(
      count.items.map(i => ({ expected: i.expected, counted: i.counted, countedAt: i.countedAt, unit: i.rawMaterial?.unit ?? null })),
    ),
    items: count.items.map(mapCountItem),
  }
}

/**
 * Update stock count items (set counted quantities).
 */
export async function updateStockCount(
  countId: string,
  venueId: string,
  // `contadoHaceMs` (D10): hace cuánto contó el aparato la línea, con su propio reloj. Opcional y aditivo: las apps viejas
  // no lo mandan.
  items: { id: string; counted: number; contadoHaceMs?: unknown }[],
  note?: string,
  expectedRevision?: number,
  // hz:fadcb147:D35 — opcionales: las apps viejas, el panel y el MCP no los mandan y siguen igual.
  writeId?: unknown,
  writeSeq?: unknown,
) {
  validateExpectedRevision(expectedRevision)
  const envio = validarEnvio(writeId, writeSeq, expectedRevision)
  // D10: «ahora» se toma al llegar, antes de esperar el candado: la edad que manda el aparato se mide hasta aquí.
  const llegada = new Date()
  // hz:3c1c30f5:D1 — la forma, antes de todo: una cantidad vacía o con letras llegaba a Prisma y salía 500 «error del servidor».
  // Con el interruptor de lotes apagado o prendido, 400 con qué está mal. Un número en texto («2») sigue valiendo, como antes.
  if (!Array.isArray(items)) throw new BadRequestError('Faltan las líneas del conteo')
  if (items.some(item => typeof item?.id !== 'string' || !item.id)) throw new BadRequestError('Cada línea del conteo necesita su id')
  // Estricto (Codex r1 #1): un número finito o un texto de dígitos. Decimal.js leía «0x10» como 16 y Prisma lo rechazaba (500).
  const esCantidad = (c: unknown) => (typeof c === 'number' ? Number.isFinite(c) : typeof c === 'string' && /^-?\d+(\.\d+)?$/.test(c))
  if (items.some(item => !esCantidad(item.counted))) throw new BadRequestError(CANTIDAD_INVALIDA)
  // Un conteo físico no puede ser negativo: nadie cuenta "menos siete
  // cervezas" en el anaquel. (El DELTA del ajuste sí puede serlo — contaste
  // menos de lo que el sistema creía; lo CONTADO, no.) Sin este guard, una
  // báscula con la tara mal puesta o un signo colado dejaban el inventario en
  // un valor imposible sin pasar por una venta — el único camino donde el
  // negativo es señal legítima. Todo-o-nada, ANTES de escribir nada.
  const negativo = items.find(item => item.counted < 0)
  if (negativo) {
    throw new BadRequestError('La cantidad contada no puede ser negativa')
  }
  // Lotes con importe (hz:77bc0e80:D41, F1b): lo contado con más de 3 decimales NO se rechaza, tampoco prendido. `counted` guarda 3 y el
  // ajuste al confirmar sale de lo GUARDADO, así que el importe del lote nunca ve otra cantidad; y rechazarlo perdía el conteo de una
  // tableta vieja (su teclado deja teclear los que sea) o hecho sin red, y contestaba 400 a un envío repetido que ya estaba aplicado.

  return prisma.$transaction(async tx => {
    const locked = await lockStockCount(tx, countId, venueId)
    if (!locked) throw new NotFoundError('Conteo no encontrado o ya completado')
    assertExpectedRevision(locked, countId, venueId, baseEfectiva(locked, expectedRevision, envio))
    if (locked.status === 'APPLYING' && expectedRevision !== undefined) {
      throwStockCountApplying(locked, countId, venueId)
    }
    if (locked.status !== 'IN_PROGRESS') throw new NotFoundError('Conteo no encontrado o ya completado')
    // hz:fadcb147:D35 — el mismo número y el mismo orden que lo último escrito es la MISMA petición repetida (OkHttp la reenvía
    // sola tras un corte; el aparato nunca reusa un orden): ya está aplicada, se contesta igual sin volver a escribir.
    if (sigueLaCadena(locked, expectedRevision, envio) && envio!.writeSeq === locked.lastWriteSeq) {
      return { success: true, revision: locked.revision }
    }

    // Tenant isolation: only fetch the requested ids, under the locked parent,
    // instead of hydrating every line in a potentially large FULL count.
    const requestedIds = [...new Set(items.map(item => item.id))]
    const ownedLines =
      requestedIds.length === 0
        ? []
        : await tx.stockCountItem.findMany({
            where: { stockCountId: countId, id: { in: requestedIds } },
            select: { id: true, counted: true, countedAt: true, appliedAt: true },
          })
    const ownedById = new Map(ownedLines.map(item => [item.id, item]))
    if (requestedIds.some(id => !ownedById.has(id))) {
      throw new BadRequestError('Una de las líneas no pertenece a este conteo')
    }
    // Una línea que ya se aplicó (una confirmación que falló a la mitad y volvió a «En progreso»):
    // - con la MISMA cantidad (las apps re-mandan todo al confirmar) no se toca;
    // - con otra cantidad, la ENCARGADA la corrigió: se reabre con su cantidad y su hora nuevas y el siguiente «Confirmar» la
    //   aplica. Un conteo es absoluto (contado + lo de después), así que aplicarla otra vez no suma dos veces; un intento viejo
    //   que reviva no la toma, porque el reclamo exige la cantidad y la hora que leyó. Ni 409 (atoraba el conteo, r2 #4) ni
    //   silencio (perdía la corrección, r3 #4).
    const mismaCantidad = (a: Prisma.Decimal.Value, b: number) =>
      new Prisma.Decimal(a).toDecimalPlaces(3).equals(new Prisma.Decimal(b).toDecimalPlaces(3))

    // D10: la hora de cada línea es la base del ajuste al confirmar. El aparato dice hace cuánto la contó; una app vieja
    // que re-manda la misma cantidad conserva la hora que ya tenía (ver `horaDeLaLinea`).
    const conteo =
      items.length > 0 ? await tx.stockCount.findFirst({ where: { id: countId, venueId }, select: { createdAt: true, type: true } }) : null
    const ahora = llegada
    await Promise.all(
      items.map(item => {
        const previa = ownedById.get(item.id)
        const reabre = !!previa?.appliedAt
        if (reabre && mismaCantidad(previa!.counted as Prisma.Decimal.Value, item.counted)) return null
        // Sólo reabre quien manda la revisión que vio (Codex esperado r4, R2): una app vieja sin revisión (ANDROID 2.18.1)
        // puede traer un número anterior a la corrección que otra encargada ya aplicó. Ahí lo aplicado se queda, como antes.
        if (reabre && expectedRevision === undefined) return null
        if (contadoHaceMsInvalido(item.contadoHaceMs)) {
          logger.warn('[StockCount] contadoHaceMs inválido: se ignora y se usa la regla del servidor', { countId, itemId: item.id })
        }
        const countedAt = horaDeLaLinea({
          contadoHaceMs: item.contadoHaceMs,
          previa: previa?.countedAt ?? null,
          cantidadPrevia: previa?.countedAt ? (previa.counted as Prisma.Decimal.Value) : null,
          cantidadNueva: item.counted,
          aperturaDelCompleto: conteo?.type === 'FULL' ? conteo.createdAt : null,
          ahora,
        })
        return tx.stockCountItem.update({
          where: { id: item.id },
          data: reabre
            ? { counted: item.counted, countedAt, appliedAt: null, shopifyHeldAt: null, shopifyHeldReason: null }
            : { counted: item.counted, countedAt },
        })
      }),
    )

    const updated = await tx.stockCount.update({
      where: { id: countId },
      data: {
        ...(note !== undefined ? { note } : {}),
        revision: { increment: 1 },
        // hz:fadcb147:D35 — sin número, nadie puede seguir encima de esta escritura.
        lastWriteId: envio?.writeId ?? null,
        lastWriteBase: envio ? expectedRevision! : null,
        lastWriteRevision: envio ? locked.revision + 1 : null,
        lastWriteSeq: envio?.writeSeq ?? null,
      },
      select: { revision: true },
    })
    return { success: true, revision: updated.revision }
  })
}

/**
 * «Dejarlo ir»: un borrador que nadie va a terminar. Sólo desde IN_PROGRESS.
 *
 * Reclamo atómico (updateMany condicional), igual que el claim del confirm:
 * dos cancelaciones, o una cancelación contra un confirm en vuelo, no se
 * pisan — quien pierde el reclamo recibe el motivo real. Un conteo cancelado
 * nunca ajustó el inventario; se conserva para consulta.
 */
export async function cancelStockCount(
  countId: string,
  venueId: string,
  userId: string,
  expectedRevision?: number,
  // hz:fadcb147:D35 — el descarte que llega detrás de un guardado cuya respuesta se perdió trae el número de ese envío.
  writeId?: unknown,
  writeSeq?: unknown,
) {
  validateExpectedRevision(expectedRevision)
  const envio = validarEnvio(writeId, writeSeq, expectedRevision)
  const result = await prisma.$transaction(async tx => {
    const locked = await lockStockCount(tx, countId, venueId)
    if (!locked) throw new NotFoundError('Conteo no encontrado')
    assertExpectedRevision(locked, countId, venueId, baseEfectiva(locked, expectedRevision, envio))
    if (locked.status === 'CANCELLED') throw new ConflictError('Este conteo ya estaba cancelado')
    if (locked.status === 'APPLYING') {
      if (expectedRevision !== undefined) throwStockCountApplying(locked, countId, venueId)
      throw new ConflictError('Este conteo se está aplicando al inventario; espera a que termine')
    }
    if (locked.status === 'COMPLETED') throw new ConflictError('Un conteo completado no se puede cancelar: ya ajustó el inventario')

    const cancelledAt = new Date()
    const claim = await tx.stockCount.updateMany({
      where: { id: countId, venueId, status: 'IN_PROGRESS', revision: locked.revision },
      data: { status: 'CANCELLED', cancelledAt, revision: { increment: 1 } },
    })
    if (claim.count === 0) {
      throw new ConflictError('El conteo cambió mientras intentabas cancelarlo. Revisa su estado actual.')
    }
    return { id: countId, status: 'CANCELLED' as const, cancelledAt: cancelledAt.toISOString(), revision: locked.revision + 1 }
  })

  logAction({
    staffId: userId,
    venueId,
    action: 'STOCK_COUNT_CANCELLED',
    entity: 'StockCount',
    entityId: countId,
    data: { cancelledAt: result.cancelledAt, revision: result.revision },
  })

  return result
}

/**
 * Confirm a stock count - applies inventory adjustments.
 *
 * 🔴 CLAIM ATÓMICO + SET EN TX CON RELECTURA (fase 3, 2026-08-13):
 *
 * - Doble-confirm: dos confirmaciones concurrentes pasaban ambas el check de
 *   status (leído fuera de toda transacción) y aplicaban los ajustes DOS veces.
 *   Ahora el claim IN_PROGRESS→COMPLETED es un updateMany condicional: solo
 *   quien lo gana aplica; el perdedor recibe 404.
 * - TOCTOU: el delta se calculaba contra el snapshot cargado al ABRIR la
 *   confirmación; una venta en la ventana quedaba pisada por el SET y el
 *   movimiento guardaba un previousStock mentiroso. Ahora cada línea relee su
 *   stock DENTRO de su transacción con FOR UPDATE y aplica contra ese valor.
 * - Si la aplicación falla, el claim se revierte a IN_PROGRESS (mejor esfuerzo)
 *   para que el cajero pueda reintentar; re-confirmar es seguro porque cada
 *   línea vuelve a medir su delta contra el stock fresco.
 * - 🔴 COMPLETED se estampa AL FINAL, no como claim (auditoría 2026-08-13): el
 *   claim ahora es IN_PROGRESS→APPLYING. Antes el claim marcaba COMPLETED
 *   primero; un crash a media aplicación (o un revert fallido) dejaba un conteo
 *   "completado" con cero ajustes aplicados y SIN camino de reintento — el
 *   propio guard del claim respondía "ya completado". Un APPLYING huérfano
 *   (lease vencido) sí puede re-reclamarse: re-aplicar es seguro porque cada
 *   línea mide su delta contra el stock fresco (las ya aplicadas dan delta 0).
 */

/** D10: lo que el ajuste de una línea dice de su base, para la bitácora del confirm (aditivo). */
function detalleDeLaBase(
  countedAt: Date | null,
  base: { despues: number; movimientos: number } | null,
  loContadoManda = false,
): { contadoEn?: string; despuesDeContar?: number; movimientosDespues?: number; loContadoManda?: boolean } {
  return {
    ...(countedAt ? { contadoEn: countedAt.toISOString() } : {}),
    ...(base ? { despuesDeContar: base.despues, movimientosDespues: base.movimientos } : {}),
    ...(loContadoManda ? { loContadoManda: true } : {}),
  }
}

/**
 * D10: la línea guarda como esperado lo que había A LA HORA DE CONTAR (`actual − todo lo movido después`), así el
 * historial dice «faltaron 2» aunque la foto de la apertura se haya tomado antes o después de la venta. Fuera del rango de
 * la columna (sólo con un kardex que no cuadra) se queda la foto: un número imposible no debe tumbar el ajuste.
 */
async function guardarEsperadoAlContar(tx: Prisma.TransactionClient, itemId: string, esperado: Prisma.Decimal): Promise<void> {
  if (esperado.abs().greaterThanOrEqualTo(1e9)) return
  await tx.stockCountItem.update({ where: { id: itemId }, data: { expected: esperado.toNumber() } })
}

/** Un APPLYING más viejo que esto es un worker muerto: el conteo se re-reclama. */
const STOCK_COUNT_APPLYING_LEASE_MS = 2 * 60 * 1000

export async function confirmStockCount(
  countId: string,
  venueId: string,
  userId: string,
  expectedRevision?: number,
  shopifyDeps: DepsConteo = {},
  // D10: `loContadoManda` deja cada línea en lo contado, como antes de D10. Lo usa `set_stock_by_code` del MCP, que
  // promete una cantidad FINAL (Codex r2-R7).
  opciones: { loContadoManda?: boolean } = {},
) {
  validateExpectedRevision(expectedRevision)
  const claimResult = await prisma.$transaction(async tx => {
    const locked = await lockStockCount(tx, countId, venueId)
    if (!locked) throw new NotFoundError('Conteo no encontrado o ya completado')

    if (locked.status === 'COMPLETED' && expectedRevision !== undefined && locked.revision === expectedRevision + 1) {
      return { alreadyCompleted: true as const, revision: locked.revision }
    }
    assertExpectedRevision(locked, countId, venueId, expectedRevision)
    if (locked.status === 'COMPLETED' || locked.status === 'CANCELLED') {
      throw new NotFoundError('Conteo no encontrado o ya completado')
    }

    const staleBefore = new Date(Date.now() - STOCK_COUNT_APPLYING_LEASE_MS)
    const staleApplying = locked.status === 'APPLYING' && locked.applyingAt !== null && locked.applyingAt < staleBefore
    if (locked.status === 'APPLYING' && !staleApplying) {
      if (expectedRevision !== undefined) throwStockCountApplying(locked, countId, venueId)
      throw new NotFoundError('Conteo no encontrado, en proceso o ya completado')
    }

    // The parent lock is held before this coherent snapshot is loaded. PUT and
    // cancel use the same lock, so neither can mutate the aggregate between
    // the snapshot and the APPLYING claim.
    const count = await tx.stockCount.findFirst({
      where: { id: countId, venueId },
      include: {
        items: {
          include: {
            product: { include: { inventory: true } },
            rawMaterial: { select: { id: true, name: true, currentStock: true, unit: true } },
          },
        },
      },
    })
    if (!count) throw new NotFoundError('Conteo no encontrado o ya completado')

    const countedItems = count.items.filter(item => item.countedAt !== null)
    if (countedItems.some(item => Number(item.counted) < 0)) {
      throw new BadRequestError('La cantidad contada no puede ser negativa. Corrige la línea y vuelve a confirmar.')
    }

    const claimStamp = new Date()
    const claim = await tx.stockCount.updateMany({
      where: {
        id: countId,
        venueId,
        revision: locked.revision,
        OR: [{ status: 'IN_PROGRESS' }, { status: 'APPLYING', applyingAt: { lt: staleBefore } }],
      },
      // hz:fadcb147:D35 — aplicar rompe la cadena del último envío: si falla a la mitad y vuelve a «En progreso» con la misma
      // revisión, lo que hay ya no es sólo de ese aparato (pudo ajustar existencias), y su descarte o su guardado reciben 409.
      data: {
        status: 'APPLYING',
        applyingAt: claimStamp,
        lastWriteId: null,
        lastWriteBase: null,
        lastWriteRevision: null,
        lastWriteSeq: null,
      },
    })
    if (claim.count === 0) throw new NotFoundError('Conteo no encontrado, en proceso o ya completado')

    return { alreadyCompleted: false as const, revision: locked.revision, claimStamp, countedItems }
  })

  if (claimResult.alreadyCompleted) return { success: true, revision: claimResult.revision }
  const { claimStamp, countedItems, revision: baseRevision } = claimResult

  // Ajustes realmente aplicados (con el stock fresco de cada tx) — es lo que
  // se audita; el resumen contra `expected` mentía e incluía líneas no contadas.
  const appliedAdjustments: Array<{
    productId: string | null
    productName: string
    previous: number
    counted: number
    difference: number
    // D10 (aditivo): desde cuándo cuenta la línea y cuánto se movió después.
    contadoEn?: string
    despuesDeContar?: number
    movimientosDespues?: number
    loContadoManda?: boolean
  }> = []
  // §12.1: líneas que NO se aplicaron por Shopify (un envío en camino o una duda por revisar); aditivo en la respuesta.
  const noAplicados: Array<{ productId: string; motivo: MotivoRetenido }> = []

  try {
    // ── Insumos: la verdad es el conteo físico → SET contra relectura ────────
    const ingredientFailures: { rawMaterialId: string; name: string; error: string }[] = []
    // D10: una sola lectura dice qué insumos se movieron después de contarse; sólo ésos consultan el kardex bajo candado.
    // Lo que llegue (o siga sin confirmarse) después de la lectura de la tanda lo ve cada línea bajo su candado.
    const ventanaDeLaTanda = new Date(Date.now() - VENTANA_DE_LA_TANDA_MS)
    const insumosConMovimiento = opciones.loContadoManda
      ? new Set<string>()
      : await conMovimientoDespues(
          prisma,
          'RawMaterialMovement',
          venueId,
          countedItems
            .filter(i => i.rawMaterialId && i.rawMaterial && !i.appliedAt)
            .map(i => ({ id: i.rawMaterialId!, desde: i.countedAt! })),
        )
    for (const item of countedItems) {
      if (!item.rawMaterialId || !item.rawMaterial) continue
      // 🔴 Idempotencia por línea (audit 2026-08-13): una línea con sello
      // appliedAt YA aplicó en un intento anterior — re-aplicarla re-SETearía
      // el stock al valor contado y borraría las ventas ocurridas después del
      // crash del worker original.
      if (item.appliedAt) continue
      const rawMaterialId = item.rawMaterialId
      const counted = Number(item.counted)
      const reason = `Conteo de inventario #${countId}`

      try {
        // hz:7dc9092c:D16: un bloqueo mutuo (40P01) con otra transacción de inventario repite la línea (familia 1 «A»). El
        // cuerpo sólo escribe en la base; lo de la bitácora sale en el retorno (`base`), así sólo cuenta el intento que ganó.
        const applied = await withSerializableRetry(
          async tx => {
            // Lotes con importe (hz:77bc0e80:D41): una lectura del modo por línea, que es su transacción.
            const { prendido: lotesConImporte } = await modoDeLotesEnTx(tx)
            // 🛡️ CLAIM por línea DENTRO de la tx (cerca contra el worker
            // original resucitado): el `item.appliedAt` del pre-read puede ser
            // stale — un reemplazo pudo aplicar esta línea después de que este
            // worker la cargó. Solo quien voltea appliedAt NULL→now aplica; el
            // sello y el efecto commitean (o se revierten) JUNTOS, y el row
            // lock del updateMany serializa a los dos workers.
            const lineClaim = await tx.stockCountItem.updateMany({
              // La cantidad y la hora que este intento leyó: uno vencido que revive no aplica un recuento viejo (Codex r2 #3, r3 #3).
              where: { id: item.id, appliedAt: null, counted: item.counted, countedAt: item.countedAt },
              data: { appliedAt: new Date() },
            })
            if (lineClaim.count === 0) {
              return { delta: 0, previous: 0, batch: null as any, base: null }
            }
            const lineResult = await (async () => {
              // Relectura CON CANDADO: el delta se mide contra el stock del
              // momento de aplicar, no contra el snapshot de la apertura.
              const rows = await tx.$queryRaw<
                Array<{ currentStock: unknown; unit: string; costPerUnit: unknown; perishable: boolean; shelfLifeDays: number | null }>
              >`
              SELECT "currentStock", unit, "costPerUnit", perishable, "shelfLifeDays"
              FROM "RawMaterial"
              WHERE id = ${rawMaterialId} AND "venueId" = ${venueId}
              FOR UPDATE
            `
              if (rows.length === 0) {
                throw new NotFoundError(`Insumo ${rawMaterialId} no encontrado en esta sucursal`)
              }
              const fresh = rows[0]
              const current = Number(fresh.currentStock)
              // D10: el ajuste corrige lo que había A LA HORA DE CONTAR; lo que se movió después (ventas, mermas,
              // entradas) se queda encima. Sin movimientos después, es lo de siempre: contado − actual.
              // Lo que la tanda no vio (llegó después de leerla) también paga la consulta exacta (Codex esperado r1 #2, r2 #1).
              // Y si el saldo no es el que se leyó al cargar, algo se movió aunque su hora sea vieja (r3 #1).
              const seMovio =
                !opciones.loContadoManda &&
                (insumosConMovimiento.has(rawMaterialId) ||
                  !new Prisma.Decimal(String(fresh.currentStock)).equals(new Prisma.Decimal(String(item.rawMaterial!.currentStock))) ||
                  (await hayMovimientoDesde(tx, 'RawMaterialMovement', venueId, rawMaterialId, ventanaDeLaTanda)))
              const despues = seMovio
                ? await loDeDespuesDelInsumo(tx, venueId, rawMaterialId, item.countedAt!)
                : { despues: new Prisma.Decimal(0), movimientos: 0, todo: new Prisma.Decimal(0) }
              // Si el kardex dice que se gastó DESPUÉS más de lo que se contó, algo no cuadra (receta o conteo): el insumo
              // queda en cero, no en deuda (una deuda separaba el saldo de sus lotes en la siguiente compra: Codex r2-R5).
              const objetivoExacto = Prisma.Decimal.max(new Prisma.Decimal(String(item.counted)).plus(despues.despues), 0)
              const deltaExacto = objetivoExacto.minus(new Prisma.Decimal(String(fresh.currentStock)))
              const delta = deltaExacto.toNumber()
              const objetivo = objetivoExacto.toNumber()
              // D10: lo que se movió después de contar (para la bitácora del confirm).
              const base = { despues: despues.despues.toNumber(), movimientos: despues.movimientos }
              if (!opciones.loContadoManda) {
                await guardarEsperadoAlContar(tx, item.id, new Prisma.Decimal(String(fresh.currentStock)).minus(despues.todo))
              }

              if (delta === 0) {
                await tx.rawMaterial.update({ where: { id: rawMaterialId }, data: { lastCountAt: new Date() } })
                return { delta, previous: current, batch: null as any, base }
              }

              if (delta < 0) {
                try {
                  await deductStockFIFOInTx(tx, venueId, rawMaterialId, Math.abs(delta), RawMaterialMovementType.COUNT, {
                    reason,
                    createdBy: userId,
                  })
                  await tx.rawMaterial.update({ where: { id: rawMaterialId }, data: { lastCountAt: new Date() } })
                  return { delta, previous: current, batch: null as any, base }
                } catch (error) {
                  // Fallback SOLO para el hueco legítimo: insumo seed/legacy con
                  // saldo pero sin lotes ACTIVE (o con menos lote que saldo). El
                  // catch-all anterior tragaba CUALQUIER error y rompía el
                  // invariante currentStock == Σ lotes ACTIVE sin avisar.
                  const message = error instanceof Error ? error.message : String(error)
                  const isBatchGap = message.includes('No active batches') || message.includes('Insufficient stock')
                  if (!isBatchGap) throw error

                  // D10: con lo vendido después, el ajuste puede pedir más de lo que hay en lotes. Primero se vacían
                  // los lotes (FIFO), y sólo lo que falta va directo al saldo: así el saldo y sus lotes no se separan.
                  const enLotes = await tx.stockBatch.aggregate({
                    where: { venueId, rawMaterialId, status: 'ACTIVE', remainingQuantity: { gt: 0 } },
                    _sum: { remainingQuantity: true },
                  })
                  let porLotes = Prisma.Decimal.min(new Prisma.Decimal(String(enLotes?._sum?.remainingQuantity ?? 0)), deltaExacto.abs())
                  if (porLotes.greaterThan(0)) {
                    try {
                      await deductStockFIFOInTx(tx, venueId, rawMaterialId, porLotes, RawMaterialMovementType.COUNT, {
                        reason,
                        createdBy: userId,
                      })
                    } catch (otro) {
                      const m2 = otro instanceof Error ? otro.message : String(otro)
                      if (!(m2.includes('No active batches') || m2.includes('Insufficient stock'))) throw otro
                      porLotes = new Prisma.Decimal(0)
                    }
                  }
                  const antesDelDirecto = new Prisma.Decimal(String(fresh.currentStock)).minus(porLotes)
                  const directo = deltaExacto.abs().minus(porLotes)

                  await tx.rawMaterial.update({
                    where: { id: rawMaterialId },
                    data: { currentStock: objetivo, lastCountAt: new Date() },
                  })
                  if (directo.greaterThan(0)) {
                    await tx.rawMaterialMovement.create({
                      data: {
                        rawMaterialId,
                        venueId,
                        type: RawMaterialMovementType.COUNT,
                        quantity: directo.neg().toNumber(),
                        unit: (fresh.unit as any) ?? 'PIECE',
                        previousStock: antesDelDirecto.toNumber(),
                        newStock: objetivo,
                        reason: `${reason} (ajuste directo, sin lotes)`,
                        createdBy: userId,
                      },
                    })
                  }
                  return { delta, previous: current, batch: null as any, base }
                }
              }

              // delta > 0: el excedente contado entra como lote nuevo (misma
              // mecánica que adjustStock) para conservar currentStock == Σ lotes.
              // Sin bitácora dentro del cuerpo que se repite: STOCK_BATCH_CREATED va después del commit (hz:7dc9092c:D16).
              // E17 (definitivo): el excedente contado vale lo que hoy dice su movimiento, a centavos.
              const importe = lotesConImporte ? centavos(new Prisma.Decimal(String(fresh.costPerUnit ?? 0)).mul(delta)) : undefined
              const created = await crearLoteEnTx(
                venueId,
                rawMaterialId,
                {
                  quantity: delta,
                  unit: fresh.unit as any,
                  costPerUnit: Number(fresh.costPerUnit ?? 0),
                  receivedDate: new Date(),
                  expirationDate:
                    fresh.perishable && fresh.shelfLifeDays ? new Date(Date.now() + fresh.shelfLifeDays * 24 * 60 * 60 * 1000) : undefined,
                  prendido: lotesConImporte,
                  importe,
                },
                tx,
              )

              await tx.rawMaterial.update({
                where: { id: rawMaterialId },
                data: { currentStock: { increment: delta }, lastCountAt: new Date() },
              })

              await tx.rawMaterialMovement.create({
                data: {
                  rawMaterialId,
                  venueId,
                  batchId: created.id,
                  type: RawMaterialMovementType.COUNT,
                  quantity: delta,
                  unit: fresh.unit as any,
                  previousStock: current,
                  newStock: objetivo,
                  // Prendido, la entrada lleva su importe (I1); apagado, el de hoy, sin redondear.
                  costImpact: importe ?? Number(fresh.costPerUnit ?? 0) * delta,
                  reason,
                  createdBy: userId,
                },
              })
              return { delta, previous: current, batch: created, base }
            })()

            return lineResult
          },
          { timeoutMs: 10_000, maxRetries: 3, baseDelayMs: 40, reintentarInterbloqueo: true, etiqueta: 'confirmStockCount' },
        )

        // Post-commit (fire-and-forget): auditoría y alertas fuera de la tx.
        if (applied.batch) {
          void logAction({
            staffId: userId,
            venueId,
            action: 'STOCK_BATCH_CREATED',
            entity: 'StockBatch',
            entityId: applied.batch.id,
            data: { batchNumber: applied.batch.batchNumber, rawMaterialId, quantity: applied.delta },
          })
        }
        if (applied.delta !== 0) {
          void logAction({
            staffId: userId,
            venueId,
            action: 'STOCK_ADJUSTED',
            entity: 'RawMaterial',
            entityId: rawMaterialId,
            data: { name: (item.rawMaterial as any).name ?? rawMaterialId, quantity: applied.delta, type: RawMaterialMovementType.COUNT },
          })
          await checkAndCreateLowStockAlert(venueId, rawMaterialId)
          appliedAdjustments.push({
            productId: rawMaterialId,
            productName: (item.rawMaterial as any).name ?? rawMaterialId,
            previous: applied.previous,
            counted,
            difference: applied.delta,
            ...detalleDeLaBase(item.countedAt, applied.base),
          })
        }
      } catch (error) {
        ingredientFailures.push({
          rawMaterialId,
          name: (item.rawMaterial as any).name ?? rawMaterialId,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    if (ingredientFailures.length > 0) {
      throw new Error(`No se pudo ajustar ${ingredientFailures.length} insumo(s): ${ingredientFailures.map(f => f.name).join(', ')}`)
    }

    // Conector Shopify (12 bis.14, §11.1, §12.1): el espejo se pone al día ANTES de las tx de las líneas (nunca HTTP
    // dentro de una tx), sin preguntar por lo que tiene un envío en camino; cada línea decide bajo candado. Sin pareja
    // Shopify no sale nada a la red y la línea se aplica como siempre.
    const shopify = await refrescarEspejoParaConteo(
      venueId,
      countedItems.filter(i => i.product && !i.appliedAt && i.product.inventory).map(i => i.product!.id),
      shopifyDeps,
    )

    // D10: con pareja de Shopify (también desconectada) lo contado manda: un pedido de Shopify después de contar baja el
    // disponible Y sube las apartadas, que a la hora de contar no se pueden reconstruir. Una sola lectura para todas.
    const lineasDeProducto = countedItems.filter(i => i.product && !i.appliedAt && i.product.inventory)
    const productosConPareja = new Set(
      // Sin sucursal ligada (`sinShopify`) no se pregunta por parejas (Minor 5): una pareja vieja de una sucursal ya
      // desconectada no hace falta aquí, porque lo que escribió su espejo («Shopify:…») nunca cuenta como «después».
      opciones.loContadoManda || shopify.sinShopify || lineasDeProducto.length === 0
        ? []
        : (
            (await prisma.shopifyVariantLink.findMany({
              where: { productId: { in: lineasDeProducto.map(i => i.product!.id) } },
              select: { productId: true },
              take: lineasDeProducto.length,
            })) ?? []
          ).map(r => r.productId),
    )
    const inventariosConMovimiento = opciones.loContadoManda
      ? new Set<string>()
      : await conMovimientoDespues(
          prisma,
          'InventoryMovement',
          venueId,
          lineasDeProducto
            .filter(i => !productosConPareja.has(i.product!.id))
            .map(i => ({ id: i.product!.inventory!.id, desde: i.countedAt! })),
        )

    // ── Productos: SET contra relectura FOR UPDATE dentro de su tx ──────────
    for (const item of countedItems) {
      if (!item.product) continue
      // Idempotencia por línea: ya aplicada en un intento anterior (ver arriba).
      if (item.appliedAt) {
        // Una retenida en un intento anterior sigue sin aplicarse: se vuelve a decir (su aviso ya salió).
        if (item.shopifyHeldAt) noAplicados.push({ productId: item.product.id, motivo: item.shopifyHeldReason as MotivoRetenido })
        continue
      }

      // hz:7dc9092c:D13: si el producto pasó a receta con el conteo abierto, su fila se conserva (antes se borraba y la línea se
      // saltaba aquí): sigue sin aplicarse, la fila guardada no es su existencia.
      const inventory = item.product.inventoryMethod === 'RECIPE' ? null : item.product.inventory
      if (!inventory) continue

      const counted = Number(item.counted)
      // hz:7dc9092c:D16: la línea de producto también repite un 40P01 (familia 1 «A»); el cuerpo sólo escribe en la base
      // y el aviso a Shopify y la bitácora van después del commit.
      const applied = await withDeadlockRetry(
        async tx => {
          // 🛡️ CLAIM por línea dentro de la tx (mismo patrón que los insumos):
          // el appliedAt del pre-read puede ser stale para un worker resucitado;
          // solo quien voltea NULL→now aplica, y sello+efecto commitean juntos.
          const lineClaim = await tx.stockCountItem.updateMany({
            where: { id: item.id, appliedAt: null, counted: item.counted, countedAt: item.countedAt }, // r2 #3 y r3 #3: ver los insumos
            data: { appliedAt: new Date() },
          })
          if (lineClaim.count === 0) return null

          // §11.1: sucursal → tienda → pareja ANTES de Inventory; las apartadas son las del espejo en este momento.
          const ajuste = await apartadasBajoCandado(tx, item.product!.id, shopify)
          if (typeof ajuste === 'string') {
            // §12.1: no se aplica. La línea queda sellada (el claim de arriba) y marcada; el stock no cambia.
            await tx.stockCountItem.update({
              where: { id: item.id },
              data: { shopifyHeldAt: new Date(), shopifyHeldReason: ajuste },
            })
            return ajuste
          }
          const rows = await tx.$queryRaw<Array<{ currentStock: unknown; inventoryMethod: string | null }>>`
            SELECT i."currentStock", p."inventoryMethod" FROM "Inventory" i JOIN "Product" p ON p.id = i."productId"
            WHERE i.id = ${inventory.id} FOR UPDATE OF i
          `
          // hz:7dc9092c:D13: pasó a receta entre la foto del conteo y esta línea. Su fila se conserva (su historial) y no es su
          // existencia: la línea se salta sin sellar, igual que si la foto ya la hubiera visto como receta.
          if (rows[0]?.inventoryMethod === 'RECIPE') {
            await tx.stockCountItem.update({ where: { id: item.id }, data: { appliedAt: null } })
            return null
          }
          // Con la existencia ya bloqueada, UNA lectura de la pareja decide (Codex esperado r5 #1 y #2). Si la de las apartadas la
          // vio, ya la tiene bloqueada y no se puede ir. Una pareja que la lista no vio trae apartadas que el conteo no refrescó:
          // no se aplica un número que podría estar mal, la línea se retiene y se vuelve a contar (§12.1; r2 #2 y r3 #2). Una que
          // la lista vio y ya no existe deja de mandar: lo vendido después de contar se queda encima, como sin Shopify.
          const parejaAhora =
            !shopify.sinShopify &&
            !opciones.loContadoManda &&
            !!(await tx.shopifyVariantLink.findUnique({ where: { productId: item.product!.id }, select: { id: true } }))
          if (parejaAhora && !productosConPareja.has(item.product!.id)) {
            await tx.stockCountItem.update({
              where: { id: item.id },
              data: { shopifyHeldAt: new Date(), shopifyHeldReason: ENVIO_EN_CAMINO },
            })
            return ENVIO_EN_CAMINO
          }
          const loContadoManda = parejaAhora || !!opciones.loContadoManda
          const previousStock = new Prisma.Decimal(String(rows.length > 0 ? rows[0].currentStock : inventory.currentStock))
          // N26: la resta y la comparación en Decimal. Sin pareja (o sin apartadas) el objetivo es el contado, como siempre.
          const contado = new Prisma.Decimal(String(item.counted)).minus(ajuste?.apartadas ?? 0)
          // D10: lo que se movió después de contar se queda encima (objetivo = contado + lo de después).
          // Lo que la tanda no vio (llegó después de leerla) también paga la consulta exacta (Codex esperado r1 #2, r2 #1).
          // Y si el saldo no es el que se leyó al cargar, algo se movió aunque su hora sea vieja (r3 #1).
          // La tanda se saltó los productos que la lista creyó de Shopify: si su pareja ya no está, la consulta exacta (r5 #2).
          const seMovio =
            !loContadoManda &&
            (productosConPareja.has(item.product!.id) ||
              inventariosConMovimiento.has(inventory.id) ||
              !previousStock.equals(new Prisma.Decimal(String(inventory.currentStock))) ||
              (await hayMovimientoDesde(tx, 'InventoryMovement', venueId, inventory.id, ventanaDeLaTanda)))
          const despues = seMovio ? await loDeDespuesDelProducto(tx, inventory.id, item.countedAt!) : null
          const objetivo = despues ? contado.plus(despues.despues) : contado
          const difference = objetivo.minus(previousStock)
          // D10: la línea dice lo que había A LA HORA DE CONTAR. Si lo contado manda (Shopify), esa hora no se puede
          // reconstruir y la foto se queda como estaba.
          if (!loContadoManda) {
            await guardarEsperadoAlContar(tx, item.id, previousStock.plus(ajuste?.apartadas ?? 0).minus(despues?.todo ?? 0))
          }
          if (difference.isZero()) return null

          // Prisma recibe los mismos tipos que antes (Number) y un conteo sin Shopify escribe idéntico a como escribía. Sin
          // pérdida: un Decimal(12,3) menos un entero de Shopify cabe en 13 cifras y un double guarda 15 exactas.
          await tx.inventory.update({
            where: { id: inventory.id },
            data: {
              currentStock: objetivo.toNumber(),
              lastCountedAt: new Date(),
            },
          })
          await tx.inventoryMovement.create({
            data: {
              inventoryId: inventory.id,
              type: MovementType.COUNT,
              quantity: difference.toNumber(),
              previousStock: previousStock.toNumber(),
              newStock: objetivo.toNumber(),
              reason: ajuste?.nota ? `Conteo de inventario #${countId} (${ajuste.nota})` : `Conteo de inventario #${countId}`,
              createdBy: userId,
            },
          })
          // El resumen de la bitácora sigue en Number y con la misma resta de siempre (idéntico sin Shopify).
          return {
            previousStock: previousStock.toNumber(),
            difference: objetivo.toNumber() - previousStock.toNumber(),
            base: despues ? { despues: despues.despues.toNumber(), movimientos: despues.movimientos } : null,
            loContadoManda,
          }
        },
        { etiqueta: 'confirmStockCount' },
      )

      if (typeof applied === 'string') {
        // §12.1: se dice en la respuesta y con un aviso que dice qué hacer según el motivo. `notifyShopify` no lanza.
        noAplicados.push({ productId: item.product.id, motivo: applied })
        await notifyShopify(venueId, 'CONTEO_NO_APLICADO', { productId: item.product.id, productName: item.product.name, motivo: applied })
        continue
      }
      if (applied) {
        appliedAdjustments.push({
          productId: item.productId,
          productName: (item.product as any)?.name ?? item.productId ?? '',
          previous: applied.previousStock,
          counted,
          difference: applied.difference,
          ...detalleDeLaBase(item.countedAt, applied.base, applied.loContadoManda),
        })
      }
    }
  } catch (error) {
    // Revertir el claim (mejor esfuerzo) para que el cajero pueda reintentar de
    // inmediato. Si este revert también falla, el conteo queda APPLYING — que
    // NO es terminal: tras el lease se puede volver a reclamar. Nunca queda un
    // COMPLETED mentiroso con líneas sin aplicar.
    //
    // 🛡️ CERCADO con el sello del claim (audit ronda 4): un worker resucitado
    // cuyo lease ya fue re-reclamado NO puede regresar a IN_PROGRESS el conteo
    // que el reemplazo tiene APPLYING (o ya completó) — eso reabría la edición
    // de un conteo cuyas líneas selladas ya no se re-aplican.
    await prisma.stockCount
      .updateMany({
        where: { id: countId, venueId, status: 'APPLYING', applyingAt: claimStamp, revision: baseRevision },
        data: { status: 'IN_PROGRESS', completedAt: null, applyingAt: null },
      })
      .catch(() => undefined)
    throw error
  }

  // 🔴 COMPLETED se estampa DESPUÉS de aplicar todo: si el proceso muere antes
  // de esta línea, el conteo queda APPLYING (recuperable), no "completado".
  // 🛡️ También cercado por el sello: si otro worker re-reclamó, él decide.
  const completed = await prisma.stockCount.updateMany({
    where: { id: countId, venueId, status: 'APPLYING', applyingAt: claimStamp, revision: baseRevision },
    data: { status: 'COMPLETED', completedAt: new Date(), applyingAt: null, revision: { increment: 1 } },
  })
  if (completed.count === 0) {
    logger.warn('🛡️ [StockCount] Cierre perdido: otro worker re-reclamó el conteo — el nuevo dueño decide el estado final', {
      countId,
      venueId,
    })
    // 🔴 NO se reporta éxito ni se audita STOCK_COUNT_CONFIRMED: el reemplazo
    // sigue aplicando (o puede revertir) — decir "completado" aquí mentiría al
    // cliente y a la bitácora. Las líneas que ESTE worker sí aplicó quedan
    // selladas (appliedAt) y el dueño del claim termina el trabajo.
    throw new ConflictError('Otro dispositivo está aplicando este conteo. Verifica su estado en unos segundos.', 'STOCK_COUNT_RECLAIMED')
  }

  logAction({
    staffId: userId,
    venueId,
    action: 'STOCK_COUNT_CONFIRMED',
    entity: 'StockCount',
    entityId: countId,
    data: {
      adjustmentsCount: appliedAdjustments.length,
      adjustments: appliedAdjustments,
      revision: baseRevision + 1,
      source: 'MOBILE',
      // K18: las líneas retenidas por Shopify (§12.1); sólo cuando hay alguna, la bitácora de siempre no cambia.
      ...(noAplicados.length > 0 ? { noAplicados } : {}),
    },
  })

  // `noAplicados` es aditivo y sólo aparece cuando hay alguno: la respuesta de siempre no cambia.
  return noAplicados.length > 0 ? { success: true, revision: baseRevision + 1, noAplicados } : { success: true, revision: baseRevision + 1 }
}
