import prisma from '../../utils/prismaClient'
import { Decimal } from '@prisma/client/runtime/library'
import { Unit, RawMaterialCategory, Prisma, PurchaseOrderStatus } from '@prisma/client'
import AppError, { ConflictError, NotFoundError } from '../../errors/AppError'
import { getReorderSupplierOffers, rankSupplierOffers } from './supplier.service'
import { logAction } from './activity-log.service'
import { venueHasFeatureAccess, getVenueBaseTier } from '../access/basePlan.service'
import { hasCapabilityGrant } from '../access/capabilityGrants.service'
import { crearConNumeroDeOrden, llaveDelFolio, numerarEnTx } from './purchaseOrder.service'
import { calcularTotalesPorRenglon, importeDelRenglon, type IvaCompra } from '../shared/purchaseOrderAmounts'
import { venueStartOfDay } from '../../utils/datetime'
import { zonaDelCalculo } from '../../utils/sanitizeTimezone'
import { utcTs } from '../../utils/sqlDates'
import { salidaCancelada } from '../inventory/costoDelRegreso'
import { ConcurrencyLimiter } from '../../utils/concurrencyLimiter'
import { retry } from '../../utils/retry'
import { isModelLockTimeoutError, isRetryableDbError, isSerializationFailure } from '../../utils/serializableRetry'
import { setTimeout as sleep } from 'node:timers/promises'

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

/**
 * El total con IVA de una orden con estos renglones, como lo guarda la orden: la MISMA cuenta que el alta (`calcularTotalesPorRenglon`,
 * sin comisión): cada renglón al centavo con el IVA de compra de su insumo (D8) y el IVA redondeado una vez por tasa. El tope, el
 * pedido mínimo y la orden usan ESTE número (D42).
 */
export function totalConIva(
  renglones: Array<{ unitPrice: Decimal | number | string; quantityOrdered: Decimal | number | string; ivaCompra: IvaCompra }>,
): Decimal {
  return calcularTotalesPorRenglon(renglones, 0).totalAmount
}

/**
 * Un pedido a un proveedor mientras se va armando: la suma de los importes de sus renglones por IVA de compra (≤ 3 claves) y su total.
 * Sumar un renglón cuesta O(1), no volver a recorrer los anteriores (D46, Codex r3 #5: con 800 renglones tardaba 0.5 s). El total sale
 * de `totalConIva` con cada base como un renglón de cantidad 1: la misma aritmética que la orden, sobre bases que ya son centavos.
 */
type PedidoEnCurso = { bases: Map<IvaCompra, Decimal>; total: Decimal }
const pedidoVacio = (): PedidoEnCurso => ({ bases: new Map(), total: new Decimal(0) })

function conRenglones(pedido: PedidoEnCurso, nuevos: SugerenciaDeReorden[]): PedidoEnCurso {
  const bases = new Map(pedido.bases)
  for (const s of nuevos) {
    const proveedor = s.suggestion.recommendedSupplier!
    const importe = importeDelRenglon({ unitPrice: proveedor.effectivePrice, quantityOrdered: s.suggestion.suggestedQuantity })
    bases.set(s.ivaCompra, (bases.get(s.ivaCompra) ?? new Decimal(0)).add(importe))
  }
  const total = totalConIva([...bases].map(([ivaCompra, base]) => ({ unitPrice: base, quantityOrdered: 1, ivaCompra })))
  return { bases, total }
}

/**
 * Qué renglones caben en el «Tope de gasto diario», los más urgentes primero (así vienen). Cada orden se cuenta como saldrá: agrupada
 * por proveedor, cada renglón al centavo como lo guarda la orden (D51) y su IVA redondeado al centavo una sola vez por tasa (Codex r1 #6:
 * redondear el IVA por renglón dejaba fuera uno que sí cabía; D8: cada renglón con el IVA de su insumo), encima de lo que el reorden ya ordenó hoy.
 */
export function renglonesQueCabenEnElTope(candidatos: SugerenciaDeReorden[], tope: Decimal, yaGastado: Decimal) {
  const pedidoPorProveedor = new Map<string, PedidoEnCurso>()
  let gastado = yaGastado
  const caben: string[] = []
  let fuera = 0
  for (const s of candidatos) {
    const proveedor = s.suggestion.recommendedSupplier!
    const antes = pedidoPorProveedor.get(proveedor.id) ?? pedidoVacio()
    const despues = conRenglones(antes, [s])
    const conEste = gastado.sub(antes.total).add(despues.total)
    if (conEste.greaterThan(tope)) {
      fuera++
      continue
    }
    pedidoPorProveedor.set(proveedor.id, despues)
    gastado = conEste
    caben.push(s.rawMaterial.id)
  }
  return { caben, fuera }
}

/**
 * D46 (hz:77bc0e80:D46): los proveedores cuyo pedido, con ESTOS renglones, queda bajo su «orden mínima»: el total con IVA que la orden
 * guardaría (el mismo que gasta el tope: una prueba los amarra al centavo; cada renglón al centavo, como lo guarda la orden desde
 * D51), sobre el pedido completo y no insumo por insumo.
 */
export function proveedoresBajoElMinimo(renglones: SugerenciaDeReorden[]) {
  const pedidos = new Map<string, { supplier: string; minimumOrder: number; pedido: PedidoEnCurso }>()
  for (const s of renglones) {
    const proveedor = s.suggestion.recommendedSupplier!
    if (!proveedor.minimumOrder) continue
    const actual = pedidos.get(proveedor.id) ?? { supplier: proveedor.name, minimumOrder: proveedor.minimumOrder, pedido: pedidoVacio() }
    actual.pedido = conRenglones(actual.pedido, [s])
    pedidos.set(proveedor.id, actual)
  }
  const cortos = new Map<string, { supplier: string; minimumOrder: number; orderTotal: number; missing: number }>()
  for (const [id, { supplier, minimumOrder, pedido }] of pedidos) {
    const total = pedido.total
    if (total.lessThan(minimumOrder)) {
      cortos.set(id, { supplier, minimumOrder, orderTotal: total.toNumber(), missing: new Decimal(minimumOrder).sub(total).toNumber() })
    }
  }
  return cortos
}

/**
 * Lo que la corrida sí pide. Nunca devuelve un pedido bajo su mínimo ni arriba del tope (Codex r1 #1 y r2 #1, #2: repartir el tope
 * renglón por renglón y después quitar a los cortos dejaba fuera pedidos que sí cabían):
 * 1. El proveedor cuyo pedido COMPLETO no junta su mínimo no se pide hoy, haya tope o no, y no ocupa tope (`bajoElMinimo`).
 * 2. Con tope, por urgencia: un proveedor SIN mínimo entra renglón por renglón, como antes de D46; uno CON mínimo entra con su pedido
 *    completo, en el turno de su insumo más urgente, o no entra hoy. Lo que el tope deja fuera va en `fuera` y espera a otra corrida.
 */
export function renglonesQueSePiden(candidatos: SugerenciaDeReorden[], tope: Decimal | null, yaGastado: Decimal | null) {
  const proveedorDe = (s: SugerenciaDeReorden) => s.suggestion.recommendedSupplier!.id
  const cortos = proveedoresBajoElMinimo(candidatos)
  const alcanzan = candidatos.filter(s => !cortos.has(proveedorDe(s)))
  const bajoElMinimo = candidatos.length - alcanzan.length
  if (!tope || !yaGastado) return { caben: alcanzan.map(s => s.rawMaterial.id), fuera: 0, bajoElMinimo }

  // Una pasada con el gasto acumulado (Codex r3 #5: volver a sumar lo ya elegido en cada turno tardaba 0.5 s con 800 renglones).
  // Mide igual que `renglonesQueCabenEnElTope`: cada orden agrupada por proveedor, con su IVA y su redondeo.
  const pedidoCompleto = new Map<string, SugerenciaDeReorden[]>()
  for (const s of alcanzan) {
    if (!s.suggestion.recommendedSupplier!.minimumOrder) continue
    pedidoCompleto.set(proveedorDe(s), [...(pedidoCompleto.get(proveedorDe(s)) ?? []), s])
  }
  const pedidoPorProveedor = new Map<string, PedidoEnCurso>()
  const yaDecididos = new Set<string>()
  const caben: string[] = []
  let gastado = yaGastado
  for (const s of alcanzan) {
    const proveedor = proveedorDe(s)
    const bloque = pedidoCompleto.get(proveedor) ?? [s]
    if (pedidoCompleto.has(proveedor) && yaDecididos.has(proveedor)) continue
    yaDecididos.add(proveedor)
    const antes = pedidoPorProveedor.get(proveedor) ?? pedidoVacio()
    const despues = conRenglones(antes, bloque)
    const conEste = gastado.sub(antes.total).add(despues.total)
    if (conEste.greaterThan(tope)) continue
    pedidoPorProveedor.set(proveedor, despues)
    gastado = conEste
    caben.push(...bloque.map(o => o.rawMaterial.id))
  }
  return { caben, fuera: alcanzan.length - caben.length, bajoElMinimo }
}

/** Por qué la corrida de hoy no pediría un insumo que está bajo. Lo enseñan el panel y el MCP. */
export type MotivoDeNoPedir =
  | 'NO_SUPPLIER'
  | 'NO_QUANTITY'
  | 'UNUSABLE_PRICE'
  | 'OPEN_ORDER'
  | 'REJECTED_ORDER'
  | 'LOW_URGENCY'
  | 'BELOW_MINIMUM'
  | 'DAILY_CAP'

/**
 * LA selección del reorden: la usan la corrida y las vistas previas, así que la lista no promete lo que la corrida salta
 * (hz:78a44aa6:D3: enseñaba como pedido lo ya pedido, lo de urgencia menor y lo que no cabe en el tope). `gasto` es lo que el
 * reorden ya ordenó hoy (null sin tope). `rechazadas` cuenta aparte porque un insumo puede tener una orden abierta y otra rechazada.
 */
export function seleccionDelReorden(
  sugerencias: SugerenciaDeReorden[],
  bloqueos: Array<{ rawMaterialId: string; rejected: boolean; open: boolean }>,
  ajustes: Pick<AutoReorderConfig, 'dailyCapMxn' | 'minUrgency'>,
  gasto: Decimal | null,
) {
  const bloqueoDe = new Map(bloqueos.map(b => [b.rawMaterialId, b]))
  const motivos = new Map<string, MotivoDeNoPedir>()
  let rechazadas = 0
  const motivoDe = (s: SugerenciaDeReorden): MotivoDeNoPedir | null => {
    if (!s.suggestion.recommendedSupplier) return 'NO_SUPPLIER'
    if (s.suggestion.suggestedQuantity <= 0) return 'NO_QUANTITY'
    if (!tarifaUsable(s)) return 'UNUSABLE_PRICE'
    const bloqueo = bloqueoDe.get(s.rawMaterial.id)
    if (bloqueo?.rejected) rechazadas++
    if (bloqueo) return bloqueo.open ? 'OPEN_ORDER' : 'REJECTED_ORDER'
    return URGENCY_RANK[s.suggestion.urgency] < URGENCY_RANK[ajustes.minUrgency] ? 'LOW_URGENCY' : null
  }
  const candidatos = sugerencias.filter(s => {
    const motivo = motivoDe(s)
    if (motivo) motivos.set(s.rawMaterial.id, motivo)
    return !motivo
  })
  candidatos.sort((a, b) => URGENCY_RANK[b.suggestion.urgency] - URGENCY_RANK[a.suggestion.urgency])
  const cortos = proveedoresBajoElMinimo(candidatos)
  const { caben } = renglonesQueSePiden(candidatos, ajustes.dailyCapMxn === null ? null : new Decimal(ajustes.dailyCapMxn), gasto)
  const piden = new Set(caben)
  for (const s of candidatos) {
    if (piden.has(s.rawMaterial.id)) continue
    motivos.set(s.rawMaterial.id, cortos.has(s.suggestion.recommendedSupplier!.id) ? 'BELOW_MINIMUM' : 'DAILY_CAP')
  }
  return { candidatos, caben, cortos, motivos, rechazadas }
}

/** La selección con lo que hoy dice la base: las órdenes que frenan cada insumo y lo que el reorden ya gastó del tope. */
async function seleccionDeHoy(
  db: Prisma.TransactionClient,
  venueId: string,
  sugerencias: SugerenciaDeReorden[],
  ajustes: Pick<AutoReorderConfig, 'dailyCapMxn' | 'minUrgency'>,
  timezone: string | null | undefined,
  ahora: Date,
  gastoDeHoy = gastoAutomaticoDeHoy,
) {
  const solas = sugerencias.filter(seOrdenariaSola).map(s => s.rawMaterial.id)
  const gasto =
    ajustes.dailyCapMxn === null || !solas.length ? null : await gastoDeHoy(db, venueId, venueStartOfDay(zonaDelCalculo(timezone), ahora))
  const bloqueos = solas.length ? await findReorderBlockers(db, venueId, solas, ahora) : []
  return seleccionDelReorden(sugerencias, bloqueos, ajustes, gasto)
}

/**
 * La lista «Esto se re-ordenaría hoy» del panel y `reorder_suggestions` del MCP: primero lo que se pediría (para que el tope de 50
 * renglones no lo esconda) y lo demás con su razón, sin proveedor ni costo.
 */
export async function vistaPreviaDelReorden(venueId: string) {
  const ahora = new Date()
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { autoReorderConfig: true, timezone: true } })
  const config = parseAutoReorderConfig(venue?.autoReorderConfig ?? null)
  const { suggestions, totalSuggestions, criticalCount } = await getReorderSuggestions(venueId, undefined, prisma, ahora)
  const { caben, cortos, motivos } = await seleccionDeHoy(prisma, venueId, suggestions, config, venue?.timezone, ahora)
  const piden = new Set(caben)
  const enOrden = [...suggestions].sort((a, b) => Number(piden.has(b.rawMaterial.id)) - Number(piden.has(a.rawMaterial.id)))
  const items = enOrden.slice(0, 50).map(s => {
    const motivo = motivos.get(s.rawMaterial.id) ?? null
    return {
      name: s.rawMaterial.name,
      currentStock: s.rawMaterial.currentStock,
      reorderPoint: s.rawMaterial.reorderPoint,
      urgency: s.suggestion.urgency,
      suggestedQuantity: s.suggestion.suggestedQuantity,
      estimatedCost: motivo ? null : s.suggestion.estimatedCost,
      supplier: motivo ? null : s.suggestion.recommendedSupplier!.name,
      belowSupplierMinimum: motivo === 'BELOW_MINIMUM' ? cortos.get(s.suggestion.recommendedSupplier!.id)! : null,
      skippedReason: motivo,
    }
  })
  return { totalSuggestions, criticalCount, items }
}

function sqlGastoAutomaticoDeHoy(venueId: string, desde: Date, mode: 'prepare' | 'confirm') {
  // Confirmations share the reorder lock. Preparing also reserves today's open drafts.
  return Prisma.sql`
    SELECT COALESCE(SUM(COALESCE(d."amount", po."total")), 0) AS gasto
    FROM "PurchaseOrder" po
    LEFT JOIN "PurchaseOrderDispatch" d ON d."purchaseOrderId" = po.id
    WHERE po."venueId" = ${venueId} AND po."autoGenerated" AND (
      d."confirmedAt" >= ${utcTs(desde)}
      OR (d."purchaseOrderId" IS NULL AND (
        po."approvedAt" >= ${utcTs(desde)}
        OR (${mode === 'prepare'} AND po."status" = 'DRAFT' AND po."orderDate" >= ${utcTs(desde)})
      ))
    )`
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

const llaveDelReorden = (venueId: string) => Prisma.sql`hashtextextended(${`auto-reorder:${venueId}`}, 0)`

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
      if (lockTimeoutMs !== undefined) await tx.$executeRaw`SELECT set_config('lock_timeout', ${`${lockTimeoutMs}ms`}, true)`
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(${llaveDelReorden(venueId)})`)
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
  /** D46: el pedido a su proveedor queda bajo el «pedido mínimo» de ese proveedor: no se prepara y se vuelve a calcular en la siguiente. */
  skippedBajoElMinimo: number
  /** Compatibilidad de la respuesta. Los insumos repuestos se excluyen al preparar la foto. */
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
  skippedBajoElMinimo: 0,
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

export function findReorderBlockers(
  db: Prisma.TransactionClient,
  venueId: string,
  materialIds: string[],
  now: Date,
  excludeOrderId?: string,
) {
  const cortePorRechazo = new Date(now.getTime() - DIAS_QUE_UNA_RECHAZADA_FRENA_LA_RECOMPRA * 24 * 60 * 60 * 1000)
  return db.$queryRaw<{ rawMaterialId: string; rejected: boolean; open: boolean }[]>`
    SELECT i."rawMaterialId", BOOL_OR(po.status = 'REJECTED') AS rejected, BOOL_OR(po.status <> 'REJECTED') AS "open"
    FROM "PurchaseOrderItem" i
    JOIN "PurchaseOrder" po ON po.id = i."purchaseOrderId"
    WHERE po."venueId" = ${venueId} AND i."rawMaterialId" = ANY(${materialIds}::text[])
      -- Una orden abierta frena sólo un renglón que sigue esperando mercancía, como «ya pedido» (hz:5e629f81:D1): uno completo, uno
      -- «Dañado»/«No se tramitará» o uno cerrado con «Cerrar lo que falta» ya no va a llegar.
      AND ((po.status = ANY(${OPEN_PO_STATUSES}::"PurchaseOrderStatus"[])
          AND i."quantityOrdered" > i."quantityReceived" AND i."receiveStatus" NOT IN ('DAMAGED', 'NOT_PROCESSED'))
        OR (po.status = 'REJECTED' AND po."rejectedAt" >= ${utcTs(cortePorRechazo)}))
      ${excludeOrderId ? Prisma.sql`AND po.id <> ${excludeOrderId}` : Prisma.empty}
    GROUP BY i."rawMaterialId"
  `
}

/** Dependencies injected for testability; defaults wire the real implementations. */
export interface AutoReorderDeps {
  getReorderSuggestions: typeof getReorderSuggestions
  createPurchaseOrdersFromSuggestions: typeof createPurchaseOrdersFromSuggestions
  venueHasFeatureAccess: typeof venueHasFeatureAccess
  getVenueBaseTier: typeof getVenueBaseTier
  hasCapabilityGrant: typeof hasCapabilityGrant
  gastoAutomaticoDeHoy: typeof gastoAutomaticoDeHoy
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

/** Suggest purchases from current stock and usage, or from the caller's snapshot. */
export async function getReorderSuggestions(
  venueId: string,
  options?: {
    category?: string
    includeNearReorder?: boolean // Include items within 10% of reorder point
    limit?: number
    offset?: number
  },
  db: Prisma.TransactionClient = prisma,
  asOf = new Date(),
) {
  // Find raw materials at or below reorder point
  const rawMaterials = await db.rawMaterial.findMany({
    where: {
      venueId,
      active: true,
      deletedAt: null,
      ...(!options && { currentStock: { lte: db.rawMaterial.fields.reorderPoint } }),
      ...(options?.category && { category: options.category as RawMaterialCategory }),
    },
    select: { id: true, name: true, sku: true, category: true, unit: true, currentStock: true, reorderPoint: true, ivaCompra: true },
    // Orden fijo: con dos insumos empatados y un tope que sólo deja uno, la vista previa y la corrida escogen el mismo.
    orderBy: { id: 'asc' },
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

  const materialIds = materialsNeedingReorder.map(rm => rm.id)
  const start90 = new Date(asOf)
  const start30 = new Date(asOf)
  start90.setDate(start90.getDate() - 90)
  start30.setDate(start30.getDate() - 30)
  const daysFrom = (start: Date) => Math.ceil((asOf.getTime() - start.getTime()) / 86_400_000)
  const days90 = daysFrom(start90)
  const days30 = Math.max(1, daysFrom(start30))
  const usage = materialIds.length
    ? await db.$queryRaw<{ rawMaterialId: string; used90: Decimal; used30: Decimal | null }[]>`
        SELECT rmm."rawMaterialId", SUM(ABS(rmm.quantity)) AS "used90",
          SUM(ABS(rmm.quantity)) FILTER (WHERE rmm."createdAt" >= ${utcTs(start30)}) AS "used30"
        FROM "RawMaterialMovement" rmm
        WHERE rmm."venueId" = ${venueId} AND rmm.type = 'USAGE' AND rmm."rawMaterialId" = ANY(${materialIds}::text[])
          AND rmm."createdAt" BETWEEN ${utcTs(start90)} AND ${utcTs(asOf)}
          -- Una venta cancelada (su insumo ya regresó) no es demanda: no infla lo que se sugiere pedir (hz:7dc9092c:D6).
          AND NOT ${salidaCancelada('rmm')}
        GROUP BY rmm."rawMaterialId"
      `
    : []
  const usageByMaterial = new Map(usage.map(row => [row.rawMaterialId, row]))
  const offers = materialIds.length ? await getReorderSupplierOffers(db, venueId, materialIds, asOf) : null

  const suggestions = materialsNeedingReorder.map(rm => {
    const history = usageByMaterial.get(rm.id)
    const forecastedUsage = history?.used90.div(days90).mul(30)
    const suggestedQuantity = forecastedUsage ? Math.ceil(forecastedUsage.add(forecastedUsage.mul(0.25)).toNumber()) : 0
    const suppliers = rankSupplierOffers(offers?.get(rm.id) ?? [], suggestedQuantity)

    // Get best supplier (highest score)
    const bestSupplier = suppliers.length > 0 ? suppliers[0] : null

    const urgency = urgenciaDelInsumo(rm.currentStock, rm.reorderPoint)

    // Calculate estimated cost
    const estimatedCost = bestSupplier ? bestSupplier.analysis.totalCost : null

    // Calculate days until stockout based on usage rate
    const avgDailyUsage = history?.used30?.div(days30).toNumber() ?? 0
    const daysUntilStockout = avgDailyUsage > 0 ? Math.floor(rm.currentStock.toNumber() / avgDailyUsage) : null

    return {
      // D8: el IVA de compra del insumo; con él cuentan el tope y el pedido mínimo, y con ÉL se guarda la orden (el que aprobó el tope).
      ivaCompra: rm.ivaCompra as IvaCompra,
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
              // Identifica la tarifa de la sugerencia.
              pricingId: bestSupplier.pricing.id,
              totalCost: bestSupplier.analysis.totalCost,
              estimatedDeliveryDate: new Date(asOf.getTime() + bestSupplier.supplier.leadTimeDays * 24 * 60 * 60 * 1000),
              meetsMinimumOrder: bestSupplier.analysis.meetsMinimumOrder,
              // D46: el «pedido mínimo» del proveedor; el reorden lo mide contra su pedido completo (`proveedoresBajoElMinimo`).
              minimumOrder: bestSupplier.supplier.minimumOrder,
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
  })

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
 * Create purchase orders from reorder suggestions
 * Automatically generates POs for materials with supplier recommendations
 */
/**
 * Totales de una orden del reorden con la MISMA cuenta que el alta manual (`calcularTotalesPorRenglon`): cada renglón al centavo con
 * el IVA de compra de su insumo (D8), el IVA al centavo una vez por tasa, así que el correo al proveedor muestra un total que suma lo
 * que se ve. `taxRate` es la que se guarda en la cabecera: la común, o la efectiva si hay varias.
 * Antes el reorden guardaba el subtotal sin redondear: $10.013 daba $11.62 contra $11.61 del alta manual (D51 r4 #8).
 */
export function totalesDelReorden(
  items: Array<{ quantity: Decimal | number | string; pricePerUnit: Decimal | number | string; ivaCompra: IvaCompra }>,
) {
  const { subtotal, taxRate, taxAmount, totalAmount } = calcularTotalesPorRenglon(
    items.map(item => ({ unitPrice: item.pricePerUnit, quantityOrdered: item.quantity, ivaCompra: item.ivaCompra })),
    null,
  )
  return { subtotal, taxRate, taxAmount, total: totalAmount }
}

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
  const requestedIds = new Set(rawMaterialIds)
  const relevantSuggestions = suggestions.filter(s => requestedIds.has(s.rawMaterial.id))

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
      ivaCompra: IvaCompra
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
      // El IVA que la sugerencia llevó al tope, aunque el insumo cambie después: la orden guarda lo que se aprobó.
      ivaCompra: suggestion.ivaCompra,
    })
  }

  // Create purchase orders (one per supplier)
  const createdOrders = []
  for (const [supplierId, items] of supplierGroups.entries()) {
    // Una sola cuenta para toda orden de compra (D51 y D8): cada renglón al centavo con el IVA de su insumo, el subtotal es su suma y
    // el IVA va al centavo por tasa. Es el MISMO número que contó el tope (D42), y el documento cuadra: subtotal + IVA = total.
    const { subtotal, taxRate, taxAmount, total } = totalesDelReorden(items)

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
            createMany: {
              data: items.map(item => ({
                rawMaterialId: item.rawMaterialId,
                quantityOrdered: item.quantity,
                unit: item.unit as Unit,
                unitPrice: item.pricePerUnit,
                total: importeDelRenglon({ unitPrice: item.pricePerUnit, quantityOrdered: item.quantity }),
                ivaCompra: item.ivaCompra,
                quantityReceived: 0,
              })),
            },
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
    const order = options?.tx
      ? await numerarEnTx(options.tx, venueId, crear, options.orderDate)
      : await crearConNumeroDeOrden(venueId, crear, options?.orderDate)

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
const preparacionesEnParalelo = new ConcurrencyLimiter(2)
const corridasPorSucursal = new Map<string, { cola: Promise<void>; esperando: Promise<AutoReorderRunResult> | null }>()

async function retryWhileReorderBusy<T>(attempt: () => Promise<T>, waitMs: number): Promise<T> {
  const deadline = performance.now() + waitMs
  let delay = 40
  for (;;) {
    try {
      return await attempt()
    } catch (error) {
      const remaining = deadline - performance.now()
      if (!(error instanceof ConflictError) || error.code !== 'AUTO_REORDER_BUSY' || remaining <= 0) throw error
      await sleep(Math.min(remaining, delay * (0.8 + Math.random() * 0.4)))
      delay = Math.min(delay * 2, 2_000)
    }
  }
}

/**
 * Corre el reorden automático de una sucursal: la noche, «Ejecutar ahora» y cada cobro que lo dispara pasan por aquí. Dos llamadas a la
 * vez nunca corren juntas; la segunda corre en cuanto la primera termina y la tercera se junta con la segunda.
 */
export function runAutoReorderForVenue(
  venueId: string,
  prefetchedConfig?: AutoReorderConfig,
  deps?: Partial<AutoReorderDeps>,
  source?: 'manual' | 'nightly',
  // Quien tocó «Ejecutar ahora». Los cobros y la noche no la mandan: el reorden que disparan es del sistema, no de la cajera. Si su
  // corrida se junta con otra que ya esperaba, firma la que esperaba.
  staffId?: string,
): Promise<AutoReorderRunResult> {
  if (source) {
    // Let other callers use the venue queue during the longer wait for a purchase to finish.
    return retryWhileReorderBusy(
      () => runAutoReorderForVenue(venueId, prefetchedConfig, deps, undefined, staffId),
      source === 'nightly' ? 60_000 : 3_000,
    )
  }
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
    return correrReordenDeLaSucursal(venueId, prefetchedConfig, deps, soltarTurno, staffId)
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
  staffId?: string,
): Promise<AutoReorderRunResult> {
  const d: AutoReorderDeps = {
    getReorderSuggestions,
    createPurchaseOrdersFromSuggestions,
    venueHasFeatureAccess,
    getVenueBaseTier,
    hasCapabilityGrant,
    gastoAutomaticoDeHoy,
    ...deps,
  }

  // El ajuste preliminar ahorra trabajo cuando está apagado. El vigente se lee en la foto.
  let config = prefetchedConfig
  if (!config) {
    const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { autoReorderConfig: true } })
    config = parseAutoReorderConfig(venue?.autoReorderConfig ?? null)
  }
  if (!config.enabled) return { ...ZERO_RESULT, reason: 'disabled' }

  // 2. Feature gate (PREMIUM)
  const accessIssue = await autoReorderAccessIssue(venueId, d)
  if (accessIssue) return { ...ZERO_RESULT, reason: accessIssue }

  const prepare = () =>
    retry(
      () =>
        preparacionesEnParalelo.run(() =>
          prisma.$transaction(
            async foto => {
              // The first statement fixes the snapshot. If either lock is busy, release it and retry with a fresh snapshot.
              const [{ ahora, libre }] = await foto.$queryRaw<{ ahora: Date; libre: boolean }[]>`
            SELECT clock_timestamp() AS ahora,
              CASE WHEN pg_try_advisory_xact_lock(${llaveDelReorden(venueId)})
                THEN pg_try_advisory_xact_lock(${llaveDelFolio(venueId)})
                ELSE false END AS libre
          `
              if (!libre) return { ocupado: true as const }
              // A foreign-key lock while saving a draft must not hold up other purchases in the venue.
              await foto.$executeRaw`SET LOCAL lock_timeout = '2s'`
              const venue = await foto.venue.findUnique({ where: { id: venueId }, select: { autoReorderConfig: true, timezone: true } })
              const vigente = parseAutoReorderConfig(venue?.autoReorderConfig ?? null)
              if (!vigente.enabled) return { apagado: true as const }

              const { suggestions } = await d.getReorderSuggestions(venueId, undefined, foto, ahora)
              const result: AutoReorderRunResult = { ...ZERO_RESULT, ran: true }
              if (suggestions.length === 0) {
                result.reason = 'nothing_low'
                return { result, finalIds: [], creadas: null }
              }
              const { candidatos, caben, motivos, rechazadas } = await seleccionDeHoy(
                foto,
                venueId,
                suggestions,
                vigente,
                venue?.timezone,
                ahora,
                d.gastoAutomaticoDeHoy,
              )
              const cuantos = (motivo: MotivoDeNoPedir) => [...motivos.values()].filter(m => m === motivo).length
              result.skippedNoSupplier = cuantos('NO_SUPPLIER')
              result.skippedTarifaNoUsable = cuantos('UNUSABLE_PRICE')
              result.skippedRejectedPo = rechazadas
              result.skippedOpenPo = cuantos('OPEN_ORDER') + cuantos('REJECTED_ORDER')
              result.skippedLowUrgency = cuantos('LOW_URGENCY')
              result.skippedBajoElMinimo = cuantos('BELOW_MINIMUM')
              result.skippedCap = cuantos('DAILY_CAP')
              const finalIds = caben
              const creadas = finalIds.length
                ? await d.createPurchaseOrdersFromSuggestions(venueId, finalIds, {
                    autoApprove: false,
                    autoGenerated: true,
                    sugerencias: candidatos,
                    tx: foto,
                    orderDate: ahora,
                  })
                : null
              return { result, finalIds, creadas }
            },
            { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 10_000, maxWait: 5_000 },
          ),
        ),
      {
        retries: 4,
        initialDelay: 40,
        maxDelay: 200,
        shouldRetry: (error: unknown) => {
          if (isSerializationFailure(error)) return true
          // A folio committed just as the first statement started may be outside the snapshot.
          if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') return false
          const target = error.meta?.target
          return Array.isArray(target) && target.length === 2 && target.includes('venueId') && target.includes('orderNumber')
        },
        context: 'auto-reorder.prepare',
      },
    )

  const corrida = await retryWhileReorderBusy(async () => {
    const prepared = await prepare().catch(error => {
      // Only lock timeouts enter the busy loop here. Serialization and folio collisions have their own retries.
      if (isModelLockTimeoutError(error) || (isRetryableDbError(error) && !isSerializationFailure(error))) {
        return { ocupado: true as const }
      }
      throw error
    })
    if ('ocupado' in prepared) {
      throw new ConflictError('Hay una corrida o un guardado en curso. Intenta de nuevo.', 'AUTO_REORDER_BUSY')
    }
    return prepared
  }, 550)

  alTerminarDeCrear?.()
  if ('apagado' in corrida) return { ...ZERO_RESULT, reason: 'disabled' }
  const { result, finalIds, creadas } = corrida
  if (!creadas) {
    await logAction({ staffId, venueId, action: 'AUTO_REORDER_RUN', entity: 'PurchaseOrder', data: { ...result, ordersCreated: 0 } })
    return result
  }
  result.ordersCreated = creadas.ordersCreated
  result.itemsOrdered = finalIds.length
  logAction({
    staffId,
    venueId,
    action: 'AUTO_REORDER_PO_CREATED',
    entity: 'PurchaseOrder',
    data: { ordersCreated: creadas.ordersCreated, materialCount: finalIds.length, autoApprove: false },
  })

  // 9. Audit
  await logAction({
    staffId,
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
      skippedBajoElMinimo: result.skippedBajoElMinimo,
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
function hasDeliveryAddress(address: string | null | undefined): boolean {
  return !!address?.trim()
}

export async function venueHasDeliveryAddress(venueId: string): Promise<boolean> {
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { address: true } })
  return hasDeliveryAddress(venue?.address)
}

/** Message shown when trying to enable auto-reorder without a venue delivery address. */
export const AUTO_REORDER_NO_ADDRESS_MSG =
  'Para activar el re-orden automático, primero agrega la dirección de tu sucursal — es a dónde tus proveedores entregarán los pedidos.'

/** Apply only the submitted settings to the current configuration under the venue lock. */
export async function setAutoReorderConfig(
  venueId: string,
  patch: Partial<AutoReorderConfig>,
  actor?: { staffId: string; provenance?: Record<string, string> },
): Promise<AutoReorderConfig> {
  // D42 (Codex r2 #2): con el candado del reorden. Si una corrida está creando órdenes, el guardado espera a que termine; así
  // «Configuración guardada» nunca llega antes de una orden que usó el tope viejo, y toda corrida que empieza después ya lee éste.
  const { config, changes } = await conCandadoDelReorden(venueId, async tx => {
    const [venue] = await tx.$queryRaw<{ autoReorderConfig: Prisma.JsonValue | null; address: string | null }[]>`
      SELECT "autoReorderConfig", "address" FROM "Venue" WHERE "id" = ${venueId} FOR UPDATE
    `
    if (!venue) throw new NotFoundError('Sucursal no encontrada.')
    const current = parseAutoReorderConfig(venue.autoReorderConfig)
    const { enabled, dailyCapMxn, minUrgency } = patch
    const changes = {
      ...(enabled !== undefined && enabled !== current.enabled && { enabled }),
      ...(dailyCapMxn !== undefined && dailyCapMxn !== current.dailyCapMxn && { dailyCapMxn }),
      ...(minUrgency !== undefined && minUrgency !== current.minUrgency && { minUrgency }),
    }
    const config = { ...current, ...changes }
    // Block enabling without a delivery address — the supplier PO email needs a ship-to address.
    if (config.enabled && !hasDeliveryAddress(venue.address)) throw new AppError(AUTO_REORDER_NO_ADDRESS_MSG, 400)
    if (Object.keys(changes).length) await tx.venue.update({ where: { id: venueId }, data: { autoReorderConfig: config } })
    return { config, changes }
  }).catch(e => {
    // P2028: la transacción no consiguió conexión o se le acabó el tiempo esperando a la corrida que está creando órdenes.
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2028') {
      throw new AppError('El reorden automático está creando órdenes en este momento. Vuelve a guardar en unos segundos.', 409)
    }
    throw e
  })
  if (Object.keys(changes).length) {
    await logAction({
      staffId: actor?.staffId,
      venueId,
      action: 'AUTO_REORDER_CONFIG_UPDATED',
      entity: 'Venue',
      entityId: venueId,
      data: { ...changes, ...actor?.provenance },
    })
  }
  return config
}
