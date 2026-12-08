import { isDeepStrictEqual } from 'node:util'
import prisma from '../../utils/prismaClient'
import { Decimal } from '@prisma/client/runtime/library'
import { Unit, RawMaterialCategory, Prisma, PurchaseOrderStatus } from '@prisma/client'
import AppError from '../../errors/AppError'
import { getSupplierRecommendations } from './supplier.service'
import { logAction } from './activity-log.service'
import { venueHasFeatureAccess, getVenueBaseTier } from '../access/basePlan.service'
import { hasCapabilityGrant } from '../access/capabilityGrants.service'
import { apartarFolio, crearConNumeroDeOrden, numerarEnTx } from './purchaseOrder.service'
import { venueStartOfDay } from '../../utils/datetime'
import { utcTs } from '../../utils/sqlDates'

/**
 * Auto-Reorder Suggestion System
 * Analyzes inventory levels and usage patterns to suggest purchase orders
 */

export type ReorderUrgency = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW'

export interface AutoReorderConfig {
  enabled: boolean
  dailyCapMxn: number | null
  minUrgency: ReorderUrgency
}

export const DEFAULT_AUTO_REORDER_CONFIG: AutoReorderConfig = {
  enabled: false,
  dailyCapMxn: null,
  minUrgency: 'LOW',
}

export const URGENCY_RANK: Record<ReorderUrgency, number> = { LOW: 0, MEDIUM: 1, HIGH: 2, CRITICAL: 3 }

/** IVA de la orden automática; el «Tope de gasto diario» compara el total con él, el mismo que dice la orden (D42). */
const IVA_DE_LA_ORDEN = new Decimal('0.16')

type SugerenciaDeReorden = Awaited<ReturnType<typeof getReorderSuggestions>>['suggestions'][number]

/**
 * Si el reorden automático puede mandar esta sugerencia sola al proveedor: la tarifa está en la unidad del insumo y no queda en $0
 * (D42, Codex r1 #7 y #9). La corrida y las vistas previas del panel y del MCP usan esta misma regla (Codex r2 #7).
 */
export function tarifaUsable(s: SugerenciaDeReorden): boolean {
  const proveedor = s.suggestion.recommendedSupplier
  return !!proveedor && proveedor.unit === s.rawMaterial.unit && proveedor.effectivePrice > 0
}

/** Si la corrida pediría esta sugerencia: hay cantidad que pedir y la tarifa se puede usar. Las vistas previas usan ésta (Codex r3). */
export function seOrdenariaSola(s: SugerenciaDeReorden): boolean {
  return s.suggestion.suggestedQuantity > 0 && tarifaUsable(s)
}

function sqlTarifasVigentes(venueId: string, pricingIds: string[], ahora: Date) {
  return Prisma.sql`
      SELECT sugerida.id, vigente.active
      FROM "SupplierPricing" sugerida
      JOIN "Supplier" s ON s.id = sugerida."supplierId"
      JOIN LATERAL (
        SELECT p.id FROM "SupplierPricing" p
        WHERE p."supplierId" = sugerida."supplierId" AND p."rawMaterialId" = sugerida."rawMaterialId"
          AND p.active AND p."pricePerUnit" >= 0
          AND p."effectiveFrom" <= ${utcTs(ahora)} AND (p."effectiveTo" IS NULL OR p."effectiveTo" > ${utcTs(ahora)})
        ORDER BY p."effectiveFrom" DESC, p.id DESC LIMIT 1
      ) actual ON true
      JOIN "SupplierPricing" vigente ON vigente.id = actual.id
      WHERE sugerida.id IN (${Prisma.join(pricingIds)}) AND s."venueId" = ${venueId} AND s.active AND s."deletedAt" IS NULL
        AND vigente.unit = sugerida.unit AND vigente."pricePerUnit" = sugerida."pricePerUnit"
        AND vigente."minimumQuantity" = sugerida."minimumQuantity"
        AND vigente."bulkDiscount" IS NOT DISTINCT FROM sugerida."bulkDiscount"`
}

/** Revalida las condiciones de la sugerencia y aparta la tarifa vigente y su proveedor hasta guardar el borrador. */
export async function tarifasVigentes(tx: Prisma.TransactionClient, venueId: string, pricingIds: string[]): Promise<Set<string>> {
  if (pricingIds.length === 0) return new Set()
  const leer = (ids: string[]) =>
    tx.$queryRaw<{ id: string; active: boolean }[]>(Prisma.sql`${sqlTarifasVigentes(venueId, ids, new Date())} FOR SHARE OF vigente, s`)
  const filas = await leer(pricingIds)
  // Si el reemplazo se confirmó mientras esperábamos la fila, el nuevo ID sólo se ve en otra lectura.
  const reemplazadas = filas.filter(f => !f.active).map(f => f.id)
  const vigentes = reemplazadas.length ? [...filas, ...(await leer(reemplazadas))] : filas
  return new Set(vigentes.filter(f => f.active).map(f => f.id))
}

/**
 * El total con IVA de una orden con este subtotal, como lo guarda la orden: subtotal al centavo + su IVA al centavo, la misma cuenta
 * que `calcularTotalesDeOrden` sin comisión (D51: el total es la suma de lo que se ve, como el CFDI). El tope y la orden usan ESTE
 * número (D42).
 */
export function totalConIva(subtotal: Decimal): Decimal {
  const base = subtotal.toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
  return base.add(base.mul(IVA_DE_LA_ORDEN).toDecimalPlaces(2, Decimal.ROUND_HALF_UP))
}

/**
 * Qué renglones caben en el «Tope de gasto diario», los más urgentes primero (así vienen). Cada orden se cuenta como saldrá: agrupada
 * por proveedor y con su IVA redondeado al centavo una sola vez (Codex r1 #6: redondear por renglón dejaba fuera uno que sí cabía),
 * encima de lo que el reorden ya ordenó hoy.
 */
export function renglonesQueCabenEnElTope(candidatos: SugerenciaDeReorden[], tope: Decimal, yaGastado: Decimal) {
  const subtotalPorProveedor = new Map<string, Decimal>()
  let gastado = yaGastado
  const caben: string[] = []
  let fuera = 0
  for (const s of candidatos) {
    const proveedor = s.suggestion.recommendedSupplier!
    const antes = subtotalPorProveedor.get(proveedor.id) ?? new Decimal(0)
    const despues = antes.add(new Decimal(s.suggestion.suggestedQuantity).mul(proveedor.effectivePrice))
    const conEste = gastado.sub(totalConIva(antes)).add(totalConIva(despues))
    if (conEste.greaterThan(tope)) {
      fuera++
      continue
    }
    subtotalPorProveedor.set(proveedor.id, despues)
    gastado = conEste
    caben.push(s.rawMaterial.id)
  }
  return { caben, fuera }
}

/** Count the higher of the current cost and the commitment sent to the supplier.
 * If received lines cannot be matched to an older dispatch, preserve its full commitment.
 */
function sqlGastoAutomaticoDeHoy(venueId: string, desde: Date, mode: 'prepare' | 'confirm') {
  const orders = Prisma.sql`
    FROM "PurchaseOrder" po
    LEFT JOIN "PurchaseOrderDispatch" d ON d."purchaseOrderId" = po.id`
  const spendingScope = Prisma.sql`
    WHERE po."venueId" = ${venueId} AND po."autoGenerated" AND
      ((d."purchaseOrderId" IS NOT NULL AND
        (d."confirmedAt" >= ${utcTs(desde)} OR d."sentAt" >= ${utcTs(desde)} OR (d."sentAt" IS NULL AND
          d."confirmedAt" >= ${utcTs(desde)} - interval '24 hours')))
        OR (d."purchaseOrderId" IS NULL AND po."orderDate" >= ${utcTs(desde)}
          AND (${mode === 'prepare'} OR po."status" <> 'DRAFT')))`
  // D42 r15: sin FOR SHARE de las otras órdenes a propósito. El tope frena los envíos automáticos con lo guardado en este
  // instante; lo que una persona cambie al mismo tiempo en otra orden queda igual que «enviar y luego editar» (válido), y
  // esperar sus filas tumbaba el envío tras una recepción ajena. Los procesos automáticos se ordenan con el candado del reorden.
  return Prisma.sql`
    SELECT COALESCE(SUM(CASE
      WHEN po."status" IN ('CANCELLED', 'REJECTED') THEN
        GREATEST(
          received.current_subtotal + ROUND(received.current_subtotal * po."taxRate", 2),
          -- Cancelling locally does not cancel an email already accepted or awaiting verification.
          CASE WHEN po."status" = 'CANCELLED' AND (d."sentAt" IS NOT NULL OR d."needsReviewAt" IS NOT NULL)
            THEN d."amount" END,
          CASE WHEN received.missing_price OR (received.has_goods AND sealed.tax_rate IS NULL) THEN d."amount"
            ELSE received.sealed_subtotal + ROUND(received.sealed_subtotal * sealed.tax_rate, 2) END)
      WHEN d."purchaseOrderId" IS NOT NULL THEN GREATEST(d."amount", po."total")
      ELSE po."total" END), 0) AS gasto
    ${orders}
    CROSS JOIN LATERAL (
      SELECT (d."payload" #>> '{confirmedCost,taxRate}')::numeric AS tax_rate,
        d."payload" #> '{confirmedCost,unitPrices}' AS unit_prices
    ) sealed
    LEFT JOIN LATERAL (
      -- Same rounding as totalConIva: round the subtotal, then add its rounded VAT.
      SELECT ROUND(COALESCE(SUM(i."quantityReceived" * i."unitPrice"), 0), 2) AS current_subtotal,
        ROUND(COALESCE(SUM(i."quantityReceived" * line.sealed_price), 0), 2) AS sealed_subtotal,
        COUNT(*) > 0 AS has_goods,
        BOOL_OR(line.sealed_price IS NULL) AS missing_price
      FROM "PurchaseOrderItem" i
      CROSS JOIN LATERAL (
        SELECT (sealed.unit_prices ->> (i."rawMaterialId" || ':' || i.unit::text))::numeric AS sealed_price
      ) line
      WHERE i."purchaseOrderId" = po.id AND i."quantityReceived" > 0 AND po."status" IN ('CANCELLED', 'REJECTED')
    ) received ON true
    ${spendingScope}`
}

export async function gastoAutomaticoDeHoy(
  db: Prisma.TransactionClient,
  venueId: string,
  desde: Date,
  mode: 'prepare' | 'confirm' = 'prepare',
): Promise<Decimal> {
  const [fila] = await db.$queryRaw<{ gasto: Prisma.Decimal }[]>(sqlGastoAutomaticoDeHoy(venueId, desde, mode))
  return new Decimal(fila?.gasto ?? 0)
}

/**
 * Corre `trabajo` con el candado del reorden de la sucursal, en una transacción: dos corridas a la vez (un cobro que lo dispara,
 * «Ejecutar ahora», la noche) se forman, y la segunda ve la configuración, las órdenes y el gasto que dejó la primera (D42, Codex r1
 * #1 y #2). Orden de candados: éste y luego el del folio (`numerarEnTx`); nadie los toma al revés.
 */
export async function conCandadoDelReorden<T>(
  venueId: string,
  trabajo: (tx: Prisma.TransactionClient) => Promise<T>,
  lockTimeoutMs?: number,
): Promise<T> {
  return prisma.$transaction(
    async tx => {
      if (lockTimeoutMs !== undefined) await tx.$queryRaw`SELECT set_config('lock_timeout', ${`${lockTimeoutMs}ms`}, true)`
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`auto-reorder:${venueId}`}, 0))`)
      return trabajo(tx)
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 20_000, maxWait: 5_000 },
  )
}

/** Parse the venue's autoReorderConfig JSON into a typed, defaulted config. */
export function parseAutoReorderConfig(json: Prisma.JsonValue | null | undefined): AutoReorderConfig {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return { ...DEFAULT_AUTO_REORDER_CONFIG }
  const o = json as Record<string, unknown>
  const minU = typeof o.minUrgency === 'string' && o.minUrgency in URGENCY_RANK ? (o.minUrgency as ReorderUrgency) : 'LOW'
  const cap = typeof o.dailyCapMxn === 'number' && o.dailyCapMxn > 0 ? o.dailyCapMxn : null
  return { enabled: o.enabled === true, dailyCapMxn: cap, minUrgency: minU }
}

export interface AutoReorderRunResult {
  ran: boolean
  reason?: string
  ordersCreated: number
  emailsSent: number
  itemsOrdered: number
  skippedOpenPo: number
  /** Insumos que NO se pidieron porque alguien rechazó su orden hace menos de 14 días. */
  skippedRejectedPo: number
  skippedNoSupplier: number
  skippedCap: number
  skippedLowUrgency: number
  /** D42: la tarifa del proveedor está en otra unidad que el insumo, o en $0: la orden no se puede mandar sola. */
  skippedTarifaNoUsable: number
  /** D42 (Codex r3 #2): el insumo ya no está bajo su punto de reorden cuando se revisa bajo el candado (alguien lo repuso). */
  skippedYaRepuesto: number
}

const ZERO_RESULT: AutoReorderRunResult = {
  ran: false,
  ordersCreated: 0,
  emailsSent: 0,
  itemsOrdered: 0,
  skippedOpenPo: 0,
  skippedRejectedPo: 0,
  skippedNoSupplier: 0,
  skippedCap: 0,
  skippedLowUrgency: 0,
  skippedTarifaNoUsable: 0,
  skippedYaRepuesto: 0,
}

export const OPEN_PO_STATUSES: PurchaseOrderStatus[] = [
  PurchaseOrderStatus.DRAFT,
  PurchaseOrderStatus.PENDING_APPROVAL,
  PurchaseOrderStatus.APPROVED,
  PurchaseOrderStatus.SENT,
  PurchaseOrderStatus.CONFIRMED,
  PurchaseOrderStatus.SHIPPED,
  PurchaseOrderStatus.PARTIAL,
]

/**
 * Cuántos días una orden RECHAZADA sigue frenando la recompra automática del mismo
 * insumo.
 *
 * Una orden rechazada NO estaba en la lista de "abiertas", así que el cron volvía a
 * pedir esa misma noche lo que un gerente acababa de frenar — y a la mañana siguiente
 * había otra orden idéntica esperando. El gerente rechaza, el sistema insiste.
 *
 * Pero tampoco puede frenarla para siempre: una orden rechazada y olvidada dejaría
 * ese insumo sin reponer indefinidamente, y ese es un problema peor —desabasto
 * silencioso— que una orden duplicada. A las dos semanas el cron vuelve a proponerla,
 * dando por hecho que si nadie la retomó, la necesidad sigue ahí.
 */
const DIAS_QUE_UNA_RECHAZADA_FRENA_LA_RECOMPRA = 14

/** Dependencies injected for testability; defaults wire the real implementations. */
export interface AutoReorderDeps {
  getReorderSuggestions: typeof getReorderSuggestions
  createPurchaseOrdersFromSuggestions: typeof createPurchaseOrdersFromSuggestions
  venueHasFeatureAccess: typeof venueHasFeatureAccess
  getVenueBaseTier: typeof getVenueBaseTier
  hasCapabilityGrant: typeof hasCapabilityGrant
  gastoAutomaticoDeHoy: typeof gastoAutomaticoDeHoy
  conCandadoDelReorden: typeof conCandadoDelReorden
  tarifasVigentes: typeof tarifasVigentes
  existenciasParaReorden: typeof existenciasParaReorden
  apartarFolio: typeof apartarFolio
  comprobarFoto: typeof comprobarFoto
}

/**
 * Get suggested quantity based on historical usage
 * Uses exponential moving average for demand forecasting
 */
async function calculateSuggestedQuantity(venueId: string, rawMaterialId: string, daysToForecast: number = 30): Promise<number> {
  const endDate = new Date()
  const startDate = new Date(endDate)
  startDate.setDate(startDate.getDate() - 90) // Last 90 days of data

  // Get usage movements
  const movements = await prisma.rawMaterialMovement.findMany({
    where: {
      venueId,
      rawMaterialId,
      createdAt: {
        gte: startDate,
        lte: endDate,
      },
      type: 'USAGE',
    },
    orderBy: {
      createdAt: 'asc',
    },
  })

  if (movements.length === 0) {
    return 0 // No historical data, cannot forecast
  }

  // Calculate daily average usage
  const totalUsage = movements.reduce((sum, m) => sum.add(m.quantity.abs()), new Decimal(0))
  const daysWithData = Math.ceil((endDate.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24))
  const avgDailyUsage = totalUsage.div(daysWithData)

  // Forecast for specified days + safety stock (25%)
  const forecastedUsage = avgDailyUsage.mul(daysToForecast)
  const safetyStock = forecastedUsage.mul(0.25)
  const suggestedQuantity = forecastedUsage.add(safetyStock)

  return Math.ceil(suggestedQuantity.toNumber())
}

/** Urgencia por la existencia contra el punto de reorden: la misma regla para la sugerencia y para la corrida (D42, Codex r4 #2). */
/** Existencia como fracción del punto de reorden (1 = justo en el punto). */
export function nivelDeExistencia(currentStock: Decimal, reorderPoint: Decimal): Decimal {
  return currentStock.div(reorderPoint.equals(0) ? new Decimal(1) : reorderPoint)
}

export function urgenciaDelInsumo(currentStock: Decimal, reorderPoint: Decimal): ReorderUrgency {
  const stockLevel = nivelDeExistencia(currentStock, reorderPoint)
  if (stockLevel.lessThanOrEqualTo(0)) return 'CRITICAL' // sin existencia
  if (stockLevel.lessThan(0.5)) return 'HIGH' // bajo el 50 % del punto de reorden
  if (stockLevel.lessThan(0.8)) return 'MEDIUM' // bajo el 80 %
  return 'LOW' // cerca del punto de reorden
}

function sqlExistenciasParaReorden(venueId: string, ids: string[]) {
  return Prisma.sql`
    SELECT "id", "currentStock", "reorderPoint" FROM "RawMaterial"
    WHERE "id" IN (${Prisma.join(ids)}) AND "venueId" = ${venueId} AND "active" = true AND "deletedAt" IS NULL
    ORDER BY "id"`
}

type Existencias = Map<string, { currentStock: Decimal; reorderPoint: Decimal }>

export async function existenciasParaReorden(tx: Prisma.TransactionClient, venueId: string, ids: string[]): Promise<Existencias> {
  if (ids.length === 0) return new Map()
  const filas = await tx.$queryRaw<{ id: string; currentStock: Prisma.Decimal; reorderPoint: Prisma.Decimal }[]>(
    sqlExistenciasParaReorden(venueId, ids),
  )
  return new Map(filas.map(f => [f.id, { currentStock: new Decimal(f.currentStock), reorderPoint: new Decimal(f.reorderPoint) }]))
}

type FotoDePreparacion = {
  gastoDesde: Date | null
  gasto: Decimal | null
  pricingIds: string[]
  tarifas: Set<string>
  idsCompras: string[]
  cortePorRechazo: Date
  abiertas: Set<string | null>
  rechazadas: Set<string | null>
  idsExistencias: string[]
  existencias: Existencias
}

/** Una sentencia Read Committed: todos los datos de la comprobación salen de la misma foto posterior al candado. */
async function comprobarFoto(tx: Prisma.TransactionClient, venueId: string, foto: FotoDePreparacion) {
  const gasto = foto.gastoDesde ? Prisma.sql`(${sqlGastoAutomaticoDeHoy(venueId, foto.gastoDesde, 'prepare')})` : Prisma.sql`NULL`
  const tarifas = foto.pricingIds.length
    ? Prisma.sql`ARRAY(SELECT id FROM (${sqlTarifasVigentes(venueId, foto.pricingIds, new Date())}) t WHERE active)`
    : Prisma.sql`ARRAY[]::text[]`
  const compras = foto.idsCompras.length
    ? Prisma.sql`SELECT i."rawMaterialId", po.status = 'REJECTED' AS rechazada
      FROM "PurchaseOrderItem" i JOIN "PurchaseOrder" po ON po.id = i."purchaseOrderId"
      WHERE po."venueId" = ${venueId} AND i."rawMaterialId" IN (${Prisma.join(foto.idsCompras)})
        AND (po.status IN (${Prisma.join(OPEN_PO_STATUSES.map(estado => Prisma.sql`${estado}::"PurchaseOrderStatus"`))})
          OR (po.status = 'REJECTED' AND po."rejectedAt" >= ${utcTs(foto.cortePorRechazo)}))`
    : Prisma.sql`SELECT NULL::text AS "rawMaterialId", false AS rechazada WHERE false`
  const existencias = foto.idsExistencias.length
    ? Prisma.sql`(SELECT jsonb_object_agg(id, ARRAY["currentStock"::text, "reorderPoint"::text])
         FROM (${sqlExistenciasParaReorden(venueId, foto.idsExistencias)}) e)`
    : Prisma.sql`NULL`

  const [actual] = await tx.$queryRaw<
    {
      gasto: Prisma.Decimal | null
      tarifas: string[]
      abiertas: string[]
      rechazadas: string[]
      existencias: Record<string, [string, string]> | null
    }[]
  >(Prisma.sql`WITH compras AS (${compras})
    SELECT ${gasto} AS gasto, ${tarifas} AS tarifas, ${existencias} AS existencias,
      ARRAY(SELECT DISTINCT "rawMaterialId" FROM compras) AS abiertas,
      ARRAY(SELECT DISTINCT "rawMaterialId" FROM compras WHERE rechazada) AS rechazadas`)
  const stock = Object.entries(actual.existencias ?? {})
  const cambioTarifa = !isDeepStrictEqual(foto.tarifas, new Set(actual.tarifas))
  const coincide =
    !cambioTarifa &&
    (foto.gasto === null ? actual.gasto === null : actual.gasto !== null && foto.gasto.eq(actual.gasto)) &&
    isDeepStrictEqual(foto.abiertas, new Set(actual.abiertas)) &&
    isDeepStrictEqual(foto.rechazadas, new Set(actual.rechazadas)) &&
    foto.existencias.size === stock.length &&
    stock.every(([id, [saldo, punto]]) => {
      const antes = foto.existencias.get(id)
      return antes?.currentStock.eq(saldo) && antes.reorderPoint.eq(punto)
    })
  return { coincide, cambioTarifa }
}

/**
 * Get all raw materials that need reordering
 */
export async function getReorderSuggestions(
  venueId: string,
  options?: {
    category?: string
    includeNearReorder?: boolean // Include items within 10% of reorder point
    limit?: number
    offset?: number
  },
) {
  // Find raw materials at or below reorder point
  const rawMaterials = await prisma.rawMaterial.findMany({
    where: {
      venueId,
      active: true,
      deletedAt: null,
      ...(options?.category && { category: options.category as RawMaterialCategory }),
    },
    include: {
      supplierPricing: {
        where: {
          active: true,
        },
        include: {
          supplier: {
            select: {
              id: true,
              name: true,
              active: true,
              rating: true,
              leadTimeDays: true,
            },
          },
        },
      },
    },
    ...(options?.limit && { take: options.limit }),
    ...(options?.offset && { skip: options.offset }),
  })

  // Filter materials that need reordering
  const materialsNeedingReorder = rawMaterials.filter(rm => {
    if (options?.includeNearReorder) {
      const nearReorderThreshold = rm.reorderPoint.mul(1.1) // Within 10% of reorder point
      return rm.currentStock.lessThanOrEqualTo(nearReorderThreshold)
    }
    return rm.currentStock.lessThanOrEqualTo(rm.reorderPoint)
  })

  // Generate suggestions for each material
  const asOf = new Date()
  const suggestions = await Promise.all(
    materialsNeedingReorder.map(async rm => {
      // Calculate suggested order quantity
      const suggestedQuantity = await calculateSuggestedQuantity(venueId, rm.id, 30)

      // Get supplier recommendations
      const suppliers = await getSupplierRecommendations(venueId, rm.id, suggestedQuantity, undefined, asOf)

      // Get best supplier (highest score)
      const bestSupplier = suppliers.length > 0 ? suppliers[0] : null

      const urgency = urgenciaDelInsumo(rm.currentStock, rm.reorderPoint)

      // Calculate estimated cost
      const estimatedCost = bestSupplier ? bestSupplier.analysis.totalCost : null

      // Calculate days until stockout based on usage rate
      const avgDailyUsage = await calculateAverageDailyUsage(venueId, rm.id)
      const daysUntilStockout = avgDailyUsage > 0 ? Math.floor(rm.currentStock.toNumber() / avgDailyUsage) : null

      return {
        rawMaterial: {
          id: rm.id,
          name: rm.name,
          sku: rm.sku,
          category: rm.category,
          unit: rm.unit,
          currentStock: rm.currentStock.toNumber(),
          reorderPoint: rm.reorderPoint.toNumber(),
          stockLevel: nivelDeExistencia(rm.currentStock, rm.reorderPoint).toNumber(),
        },
        suggestion: {
          urgency,
          suggestedQuantity,
          estimatedCost,
          daysUntilStockout,
          recommendedSupplier: bestSupplier
            ? {
                id: bestSupplier.supplier.id,
                name: bestSupplier.supplier.name,
                leadTimeDays: bestSupplier.supplier.leadTimeDays,
                pricePerUnit: bestSupplier.pricing.pricePerUnit,
                // D42: el precio por ESTA cantidad, con el descuento por volumen; es el que lleva la orden.
                effectivePrice: bestSupplier.pricing.effectivePrice,
                // D42: la unidad de la tarifa; el reorden automático no manda una orden si no es la del insumo.
                unit: bestSupplier.pricing.unit,
                // Identifica las condiciones originales aunque la tarifa se haya reemplazado al guardar el insumo.
                pricingId: bestSupplier.pricing.id,
                totalCost: bestSupplier.analysis.totalCost,
                estimatedDeliveryDate: new Date(Date.now() + bestSupplier.supplier.leadTimeDays * 24 * 60 * 60 * 1000),
                meetsMinimumOrder: bestSupplier.analysis.meetsMinimumOrder,
              }
            : null,
          alternativeSuppliers: suppliers.slice(1, 4).map(s => ({
            id: s.supplier.id,
            name: s.supplier.name,
            pricePerUnit: s.pricing.pricePerUnit,
            totalCost: s.analysis.totalCost,
            leadTimeDays: s.supplier.leadTimeDays,
            score: s.analysis.scores.totalScore,
          })),
        },
        analysis: {
          hasSuppliers: suppliers.length > 0,
          supplierCount: suppliers.length,
          avgDailyUsage,
          forecastPeriodDays: 30,
          includesSafetyStock: true,
          safetyStockPercentage: 25,
        },
      }
    }),
  )

  // Sort by urgency (CRITICAL first, then by days until stockout)
  const urgencyOrder = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 }
  suggestions.sort((a, b) => {
    if (urgencyOrder[a.suggestion.urgency] !== urgencyOrder[b.suggestion.urgency]) {
      return urgencyOrder[a.suggestion.urgency] - urgencyOrder[b.suggestion.urgency]
    }
    // If same urgency, sort by days until stockout (ascending, nulls last)
    if (a.suggestion.daysUntilStockout === null) return 1
    if (b.suggestion.daysUntilStockout === null) return -1
    return a.suggestion.daysUntilStockout - b.suggestion.daysUntilStockout
  })

  return {
    totalSuggestions: suggestions.length,
    criticalCount: suggestions.filter(s => s.suggestion.urgency === 'CRITICAL').length,
    highCount: suggestions.filter(s => s.suggestion.urgency === 'HIGH').length,
    mediumCount: suggestions.filter(s => s.suggestion.urgency === 'MEDIUM').length,
    lowCount: suggestions.filter(s => s.suggestion.urgency === 'LOW').length,
    suggestions,
    pagination: {
      limit: options?.limit,
      offset: options?.offset,
      hasMore: options?.limit ? suggestions.length === options.limit : false,
    },
  }
}

/**
 * Calculate average daily usage for a raw material
 */
async function calculateAverageDailyUsage(venueId: string, rawMaterialId: string): Promise<number> {
  const endDate = new Date()
  const startDate = new Date(endDate)
  startDate.setDate(startDate.getDate() - 30) // Last 30 days

  const usageData = await prisma.rawMaterialMovement.findMany({
    where: {
      venueId,
      rawMaterialId,
      createdAt: {
        gte: startDate,
        lte: endDate,
      },
      type: 'USAGE',
    },
  })

  if (usageData.length === 0) return 0

  const totalUsage = usageData.reduce((sum, m) => sum.add(m.quantity.abs()), new Decimal(0))
  const days = Math.max(1, Math.ceil((endDate.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24)))

  return totalUsage.div(days).toNumber()
}

/**
 * Create purchase orders from reorder suggestions
 * Automatically generates POs for materials with supplier recommendations
 */
export async function createPurchaseOrdersFromSuggestions(
  venueId: string,
  rawMaterialIds: string[],
  options?: {
    staffId?: string
    autoApprove?: boolean
    autoGenerated?: boolean
    /** Las sugerencias con las que el reorden ya aprobó el tope: la orden sale con ESAS cantidades y precios, sin recalcular. */
    sugerencias?: SugerenciaDeReorden[]
    /** La transacción del candado del reorden: las órdenes se crean dentro de ella (D42). */
    tx?: Prisma.TransactionClient
    /** El reloj con que el reorden calculó el día del tope; la orden queda con esa fecha (D42). */
    orderDate?: Date
  },
) {
  if (rawMaterialIds.length === 0) {
    throw new AppError('No raw materials specified', 400)
  }

  const suggestions = options?.sugerencias ?? (await getReorderSuggestions(venueId)).suggestions
  const relevantSuggestions = suggestions.filter(s => rawMaterialIds.includes(s.rawMaterial.id))

  if (relevantSuggestions.length === 0) {
    throw new AppError('No valid suggestions found for the specified materials', 404)
  }

  // Group suggestions by supplier
  const supplierGroups = new Map<
    string,
    Array<{
      rawMaterialId: string
      quantity: number
      pricePerUnit: number
      unit: string
    }>
  >()

  for (const suggestion of relevantSuggestions) {
    if (!suggestion.suggestion.recommendedSupplier) continue

    const supplierId = suggestion.suggestion.recommendedSupplier.id
    if (!supplierGroups.has(supplierId)) {
      supplierGroups.set(supplierId, [])
    }

    supplierGroups.get(supplierId)!.push({
      rawMaterialId: suggestion.rawMaterial.id,
      quantity: suggestion.suggestion.suggestedQuantity,
      pricePerUnit: suggestion.suggestion.recommendedSupplier.effectivePrice,
      unit: suggestion.rawMaterial.unit,
    })
  }

  // Create purchase orders (one per supplier)
  const createdOrders = []
  for (const [supplierId, items] of supplierGroups.entries()) {
    // Compute IVA like the manual createPurchaseOrder flow (net subtotal + 16% IVA) so the
    // supplier PO email shows a coherent tax line (not "(16%) $0.00") and matches manual POs.
    // D42: el total es el MISMO que contó el tope, y el documento cuadra al centavo: subtotal + IVA = total (redondear cada
    // columna por su lado podía dejar un centavo de diferencia en lo que lee el proveedor).
    const subtotalExacto = items.reduce((sum, item) => sum.add(new Decimal(item.quantity).mul(item.pricePerUnit)), new Decimal(0))
    const taxRate = IVA_DE_LA_ORDEN
    const total = totalConIva(subtotalExacto)
    const subtotal = subtotalExacto.toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
    const taxAmount = total.sub(subtotal)

    const crear = (tx: Prisma.TransactionClient, orderNumber: string) =>
      tx.purchaseOrder.create({
        data: {
          venueId,
          supplierId,
          orderNumber,
          orderDate: options?.orderDate ?? new Date(),
          status: options?.autoApprove ? 'APPROVED' : 'DRAFT',
          autoGenerated: options?.autoGenerated ?? false,
          subtotal,
          taxRate,
          taxAmount,
          total,
          createdBy: options?.staffId,
          ...(options?.autoApprove && {
            approvedBy: options.staffId,
            approvedAt: new Date(),
          }),
          items: {
            create: items.map(item => ({
              rawMaterial: {
                connect: { id: item.rawMaterialId },
              },
              quantityOrdered: item.quantity,
              unit: item.unit as Unit,
              unitPrice: item.pricePerUnit,
              total: new Decimal(item.quantity).mul(item.pricePerUnit),
              quantityReceived: 0,
            })),
          },
        },
        include: {
          supplier: true,
          items: {
            include: {
              rawMaterial: true,
            },
          },
        },
      })
    const order = options?.tx ? await numerarEnTx(options.tx, venueId, crear) : await crearConNumeroDeOrden(venueId, crear)

    createdOrders.push(order)
  }

  // Dentro de la transacción del reorden la bitácora la escribe él al confirmar (fuera de la transacción, como pide la regla).
  if (!options?.tx)
    logAction({
      staffId: options?.staffId,
      venueId,
      action: 'AUTO_REORDER_PO_CREATED',
      entity: 'PurchaseOrder',
      data: { ordersCreated: createdOrders.length, materialCount: rawMaterialIds.length, autoApprove: options?.autoApprove },
    })

  return {
    success: true,
    ordersCreated: createdOrders.length,
    orders: createdOrders,
  }
}

/**
 * Auto-reorder for one venue: detect low-stock items, drop ones already on an open PO,
 * apply urgency and budget limits, and create drafts grouped by supplier for review. No-op unless the venue has AUTO_REORDER AND config.enabled.
 *
 * @param prefetchedConfig pass the venue's parsed config to skip a re-read (cron path); omit to read it.
 * @param deps injected for tests; omit in production to use the real implementations.
 */
/**
 * Las corridas de cada sucursal en este proceso: la que corre y, a lo más, UNA que espera (D42, Codex r2 #5). Una llamada que llega
 * con otra ya esperando recibe ESA: empieza después de la llamada, así que ve lo que la llamada vio (el cobro que la disparó). Las que
 * esperan no apartan conexión de la base; sólo la que corre abre su transacción. El candado de Postgres sigue debajo para otra copia
 * del servidor (una publicación que se encima unos segundos con la anterior).
 * ponytail: en memoria del proceso; sirve porque producción corre UNA instancia (sin Redis). Con varias, la fila pasaría a una tabla.
 */
const corridasPorSucursal = new Map<string, { cola: Promise<void>; esperando: Promise<AutoReorderRunResult> | null }>()

/**
 * Corre el reorden automático de una sucursal: la noche, «Ejecutar ahora» y cada cobro que lo dispara pasan por aquí. Dos llamadas a la
 * vez nunca corren juntas; la segunda corre en cuanto la primera termina y la tercera se junta con la segunda.
 */
export function runAutoReorderForVenue(
  venueId: string,
  prefetchedConfig?: AutoReorderConfig,
  deps?: Partial<AutoReorderDeps>,
): Promise<AutoReorderRunResult> {
  let fila = corridasPorSucursal.get(venueId)
  if (!fila) {
    fila = { cola: Promise.resolve(), esperando: null }
    corridasPorSucursal.set(venueId, fila)
  }
  if (fila.esperando) return fila.esperando
  const f = fila
  // El turno de la siguiente se suelta en cuanto ésta termina de decidir y crear (bajo el candado), no al terminar sus correos: un
  // correo lento no frena el reorden de la sucursal (Codex r3 #5).
  let soltarTurno!: () => void
  const turno = new Promise<void>(r => (soltarTurno = r))
  const corrida = f.cola.then(() => {
    f.esperando = null // ya empezó: la siguiente llamada forma otra que espere a ésta
    return correrReordenDeLaSucursal(venueId, prefetchedConfig, deps, soltarTurno)
  })
  corrida.then(soltarTurno, soltarTurno)
  f.esperando = corrida
  f.cola = turno
  turno.then(() => {
    if (f.cola === turno && !f.esperando && corridasPorSucursal.get(venueId) === f) corridasPorSucursal.delete(venueId)
  })
  return corrida
}

/**
 * Una corrida sin la fila del proceso: sólo el candado de Postgres la ordena. Se exporta para probar ese candado como lo vería una
 * segunda copia del servidor; todo lo demás llama a `runAutoReorderForVenue`.
 */
export async function correrReordenDeLaSucursal(
  venueId: string,
  prefetchedConfig?: AutoReorderConfig,
  deps?: Partial<AutoReorderDeps>,
  alTerminarDeCrear?: () => void,
): Promise<AutoReorderRunResult> {
  const d: AutoReorderDeps = {
    getReorderSuggestions,
    createPurchaseOrdersFromSuggestions,
    venueHasFeatureAccess,
    getVenueBaseTier,
    hasCapabilityGrant,
    gastoAutomaticoDeHoy,
    conCandadoDelReorden,
    tarifasVigentes,
    existenciasParaReorden,
    comprobarFoto,
    apartarFolio,
    ...deps,
  }

  // 1. Resolve config. Ésta sólo decide si vale la pena calcular; la que manda se relee bajo el candado (paso 5).
  let config = prefetchedConfig
  if (!config) {
    const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { autoReorderConfig: true } })
    config = parseAutoReorderConfig(venue?.autoReorderConfig ?? null)
  }
  if (!config.enabled) return { ...ZERO_RESULT, reason: 'disabled' }

  // 2. Feature gate (PREMIUM)
  const accessIssue = await autoReorderAccessIssue(venueId, d)
  if (accessIssue) return { ...ZERO_RESULT, reason: accessIssue }

  // 3. Suggestions
  const { suggestions } = await d.getReorderSuggestions(venueId)
  if (suggestions.length === 0) return { ...ZERO_RESULT, ran: true, reason: 'nothing_low' }

  // 5–8, bajo el candado del reorden de la sucursal: la configuración vigente, las órdenes abiertas, el gasto de hoy y las órdenes
  // nuevas se leen y escriben en la misma fila de espera, así dos corridas no gastan dos veces el mismo tope (D42, Codex r1 #1 y #2).
  const corrida = await d.conCandadoDelReorden(venueId, async tx => {
    const venue = await tx.venue.findUnique({ where: { id: venueId }, select: { autoReorderConfig: true, timezone: true } })
    const vigente = parseAutoReorderConfig(venue?.autoReorderConfig ?? null)
    if (!vigente.enabled) return { apagado: true as const }

    // Serializa las altas, incluidas las órdenes manuales, antes de leer compras abiertas.
    await d.apartarFolio(tx, venueId)
    let sugerencias = suggestions
    for (let intento = 1; intento <= 3; intento++) {
      const ahora = new Date()
      const result: AutoReorderRunResult = { ...ZERO_RESULT, ran: true }
      const candidates = sugerencias.filter(s => {
        if (!s.suggestion.recommendedSupplier) {
          result.skippedNoSupplier++
          return false
        }
        if (s.suggestion.suggestedQuantity <= 0) return false
        if (tarifaUsable(s)) return true
        result.skippedTarifaNoUsable++
        return false
      })
      if (candidates.length === 0) return { result, finalIds: [], creadas: null }

      const gastoDesde = vigente.dailyCapMxn != null ? venueStartOfDay(venue?.timezone || undefined, ahora) : null
      const gasto = gastoDesde ? await d.gastoAutomaticoDeHoy(tx, venueId, gastoDesde) : null

      // Aparta las tarifas válidas y sus proveedores hasta guardar los borradores.
      const pricingIds = candidates.map(s => s.suggestion.recommendedSupplier!.pricingId)
      const tarifas = await d.tarifasVigentes(tx, venueId, pricingIds)
      let candidatos = candidates.filter(s => {
        if (tarifas.has(s.suggestion.recommendedSupplier!.pricingId)) return true
        result.skippedTarifaNoUsable++
        return false
      })

      const idsCompras = candidatos.map(s => s.rawMaterial.id)
      const cortePorRechazo = new Date(ahora.getTime() - DIAS_QUE_UNA_RECHAZADA_FRENA_LA_RECOMPRA * 24 * 60 * 60 * 1000)
      const openItems = idsCompras.length
        ? await tx.purchaseOrderItem.findMany({
            where: {
              rawMaterialId: { in: idsCompras },
              purchaseOrder: {
                venueId,
                OR: [{ status: { in: OPEN_PO_STATUSES } }, { status: PurchaseOrderStatus.REJECTED, rejectedAt: { gte: cortePorRechazo } }],
              },
            },
            select: { rawMaterialId: true, purchaseOrder: { select: { status: true } } },
          })
        : []
      const abiertas = new Set(openItems.map(i => i.rawMaterialId))
      const rechazadas = new Set(openItems.filter(i => i.purchaseOrder.status === PurchaseOrderStatus.REJECTED).map(i => i.rawMaterialId))
      result.skippedRejectedPo = rechazadas.size
      candidatos = candidatos.filter(s => {
        if (!abiertas.has(s.rawMaterial.id)) return true
        result.skippedOpenPo++
        return false
      })

      // La existencia se vuelve a leer también al confirmar el envío. Preparar no aparta stock.
      const idsExistencias = candidatos.map(s => s.rawMaterial.id)
      const existencias = idsExistencias.length ? await d.existenciasParaReorden(tx, venueId, idsExistencias) : new Map()
      const minRank = URGENCY_RANK[vigente.minUrgency]
      candidatos = candidatos.flatMap(s => {
        const e = existencias.get(s.rawMaterial.id)
        if (!e || e.currentStock.greaterThan(e.reorderPoint)) {
          result.skippedYaRepuesto++
          return []
        }
        const urgency = urgenciaDelInsumo(e.currentStock, e.reorderPoint)
        if (URGENCY_RANK[urgency] < minRank) {
          result.skippedLowUrgency++
          return []
        }
        return [{ ...s, suggestion: { ...s.suggestion, urgency } }]
      })
      candidatos.sort((a, b) => URGENCY_RANK[b.suggestion.urgency] - URGENCY_RANK[a.suggestion.urgency])

      let finalIds = candidatos.map(s => s.rawMaterial.id)
      if (vigente.dailyCapMxn != null && gasto) {
        const { caben, fuera } = renglonesQueCabenEnElTope(candidatos, new Decimal(vigente.dailyCapMxn), gasto)
        result.skippedCap = fuera
        finalIds = caben
      }

      const comprobacion = await d.comprobarFoto(tx, venueId, {
        gasto,
        gastoDesde,
        pricingIds,
        tarifas,
        idsCompras,
        cortePorRechazo,
        abiertas,
        rechazadas,
        idsExistencias,
        existencias,
      })
      if (!comprobacion.coincide) {
        if (comprobacion.cambioTarifa && intento < 3) sugerencias = (await d.getReorderSuggestions(venueId)).suggestions
        continue
      }
      if (finalIds.length === 0) return { result, finalIds, creadas: null }
      const creadas = await d.createPurchaseOrdersFromSuggestions(venueId, finalIds, {
        autoApprove: false,
        autoGenerated: true,
        sugerencias: candidatos,
        tx,
        orderDate: ahora,
      })
      return { result, finalIds, creadas }
    }
    const result: AutoReorderRunResult = { ...ZERO_RESULT, ran: true, reason: 'inputs_changed' }
    return { result, finalIds: [], creadas: null }
  })

  alTerminarDeCrear?.()
  if ('apagado' in corrida) return { ...ZERO_RESULT, reason: 'disabled' }
  const { result, finalIds, creadas } = corrida
  if (!creadas) {
    await logAction({ venueId, action: 'AUTO_REORDER_RUN', entity: 'PurchaseOrder', data: { ...result, ordersCreated: 0 } })
    return result
  }
  result.ordersCreated = creadas.ordersCreated
  result.itemsOrdered = finalIds.length
  logAction({
    venueId,
    action: 'AUTO_REORDER_PO_CREATED',
    entity: 'PurchaseOrder',
    data: { ordersCreated: creadas.ordersCreated, materialCount: finalIds.length, autoApprove: false },
  })

  // 9. Audit
  await logAction({
    venueId,
    action: 'AUTO_REORDER_RUN',
    entity: 'PurchaseOrder',
    data: {
      ordersCreated: result.ordersCreated,
      emailsSent: result.emailsSent,
      itemsOrdered: result.itemsOrdered,
      skippedOpenPo: result.skippedOpenPo,
      skippedRejectedPo: result.skippedRejectedPo,
      skippedCap: result.skippedCap,
      skippedLowUrgency: result.skippedLowUrgency,
      skippedNoSupplier: result.skippedNoSupplier,
      skippedTarifaNoUsable: result.skippedTarifaNoUsable,
      skippedYaRepuesto: result.skippedYaRepuesto,
    },
  })

  return result
}

export async function autoReorderAccessIssue(
  venueId: string,
  access: Pick<AutoReorderDeps, 'venueHasFeatureAccess' | 'getVenueBaseTier' | 'hasCapabilityGrant'> = {
    venueHasFeatureAccess,
    getVenueBaseTier,
    hasCapabilityGrant,
  },
): Promise<'no_feature' | 'not_premium' | null> {
  if (!(await access.venueHasFeatureAccess(venueId, 'AUTO_REORDER'))) return 'no_feature'
  // Demo/grandfather bypass alone does not grant automatic purchasing.
  if ((await access.getVenueBaseTier(venueId)) !== 'PREMIUM' && !(await access.hasCapabilityGrant(venueId, 'AUTO_REORDER'))) {
    return 'not_premium'
  }
  return null
}

/** Read the venue's parsed auto-reorder config. */
export async function getAutoReorderConfig(venueId: string): Promise<AutoReorderConfig> {
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { autoReorderConfig: true } })
  return parseAutoReorderConfig(venue?.autoReorderConfig ?? null)
}

/**
 * True when the venue has a delivery address (street). Auto-reorder emails a purchase order to the
 * supplier with the venue as ship-to; without an address that PO would say "N/A", so enabling
 * auto-reorder requires an address.
 */
export async function venueHasDeliveryAddress(venueId: string): Promise<boolean> {
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { address: true } })
  return !!venue?.address && venue.address.trim().length > 0
}

/** Message shown when trying to enable auto-reorder without a venue delivery address. */
export const AUTO_REORDER_NO_ADDRESS_MSG =
  'Para activar el re-orden automático, primero agrega la dirección de tu sucursal — es a dónde tus proveedores entregarán los pedidos.'

/** Persist a new auto-reorder config (full overwrite of the JSON singleton). */
export async function setAutoReorderConfig(venueId: string, config: AutoReorderConfig): Promise<AutoReorderConfig> {
  // Block enabling without a delivery address — the supplier PO email needs a ship-to address.
  if (config.enabled && !(await venueHasDeliveryAddress(venueId))) {
    throw new AppError(AUTO_REORDER_NO_ADDRESS_MSG, 400)
  }
  // D42 (Codex r2 #2): con el candado del reorden. Si una corrida está creando órdenes, el guardado espera a que termine; así
  // «Configuración guardada» nunca llega antes de una orden que usó el tope viejo, y toda corrida que empieza después ya lee éste.
  try {
    await conCandadoDelReorden(venueId, tx =>
      tx.venue.update({
        where: { id: venueId },
        data: { autoReorderConfig: config as unknown as Prisma.InputJsonValue },
      }),
    )
  } catch (e) {
    // P2028: la transacción no consiguió conexión o se le acabó el tiempo esperando a la corrida que está creando órdenes.
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2028') {
      throw new AppError('El reorden automático está creando órdenes en este momento. Vuelve a guardar en unos segundos.', 409)
    }
    throw e
  }
  return config
}
