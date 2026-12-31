import { Prisma } from '@prisma/client'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { Decimal } from '@prisma/client/runtime/library'
import prisma from '@/utils/prismaClient'
import type { McpScope } from '../scope'
import { hastaDecimales, sinRuido } from '../decimales'
import { costoVisible, type DiceCosto } from '../costosOcultos'
import { createGuard } from '../guard'
import { noSePuede, text } from '../respond'
import { operationHash } from '@/utils/operationHash'
import { auditMcpWrite, mcpProvenance } from '../audit'
import { registerInventoryWasteTools } from './inventoryWaste'
import { registerProductionTools } from './produccion'
import { adjustInventoryStock, exigirQueAlcance } from '@/services/dashboard/productInventory.service'
import {
  createRawMaterial,
  updateRawMaterial,
  adjustStock as adjustRawMaterialStock,
  type LoQueHaceElAjuste,
  exigirCostoSiSeCompra,
} from '@/services/dashboard/rawMaterial.service'
import { AdjustStockSchema, COSTO_MAYOR_A_CERO, precioDeSurtido } from '@/schemas/dashboard/inventory.schema'
import { listPresentations, setPresentations, exigirPresentacionesValidas } from '@/services/dashboard/rawMaterialPresentation.service'
import { getAutoReorderConfig, setAutoReorderConfig, vistaPreviaDelReorden } from '@/services/dashboard/autoReorder.service'
import {
  getBatchesForRawMaterial,
  quarantineBatch,
  releaseBatchFromQuarantine,
  type LoQueHaceConElLote,
} from '@/services/dashboard/fifoBatch.service'
import { resumirConteo, retencionShopify } from '@/services/shared/stockCountSummary'
import { cancelStockCount } from '@/services/mobile/inventory.mobile.service'
import { planGateMessage, textoDePlanRequerido } from '../planGate'
import { canAccessFeature } from '@/services/access/access.service'
import { venuesWithFeatureAccess } from '@/services/access/basePlan.service'
import { venueStartOfDay, venueEndOfDay } from '@/utils/datetime'
import { BatchStatus, MovementType, RawMaterialMovementType, RawMaterialCategory, Unit } from '@prisma/client'
import { DECIMALES_DEL_COSTO_POR_UNIDAD } from '../../services/inventory/decimalesDelCosto'
import { cayoEnOtro, porQueNo, siSeRepite } from '../loQueSeVio'
import { ensayar, soloSiEs } from '@/utils/ensayar'
import { deCuantoACuanto, detalles, di, dia, suAviso, verbo, zonaDe } from './existencias'

const MOVEMENT_TYPE = {
  adjustment: MovementType.ADJUSTMENT,
  purchase: MovementType.PURCHASE,
  loss: MovementType.LOSS,
} as const

const round2 = (n: number): number => Math.round(n * 100) / 100
const URGENCIA = { LOW: 'baja', MEDIUM: 'media', HIGH: 'alta', CRITICAL: 'crítica' } as const
/** Las existencias se guardan con 3 decimales (0.435 kg). */
const round3 = (n: number): number => Math.round(n * 1000) / 1000

/** The operator speaks Spanish; the Prisma enum does not. Keys stay Spanish — they are the values the operator passes in. */
const BATCH_STATUS_BY_INPUT = {
  activo: BatchStatus.ACTIVE,
  agotado: BatchStatus.DEPLETED,
  caducado: BatchStatus.EXPIRED,
  retenido: BatchStatus.QUARANTINED,
} as const

/** Same reason in reverse: what we hand back to the operator is a Spanish label, not the raw enum. */
const BATCH_STATUS_LABEL = {
  [BatchStatus.ACTIVE]: 'Activo',
  [BatchStatus.DEPLETED]: 'Agotado',
  [BatchStatus.EXPIRED]: 'Caducado',
  [BatchStatus.QUARANTINED]: 'Retenido',
} as const

const COMO_SE_ANOTA = { ADJUSTMENT: 'ajuste', PURCHASE: 'compra', COUNT: 'conteo de hoy' } as const

/** hz:39ee10e9:D9 · Lo que hace un ajuste de insumo; `ya` = ya se guardó. */
const loQueHaceElAjuste = (
  name: string,
  delta: number,
  h: LoQueHaceElAjuste,
  unidad: string,
  zona: string,
  ya: boolean,
  dice: DiceCosto,
): string[] => {
  const n = Math.abs(delta)
  if (!n)
    return [ya ? `La existencia de «${name}» no cambió: hay ${h.quedan}.` : `No cambia la existencia de «${name}»: hoy hay ${h.quedan}.`]
  const entra = delta > 0
  const mueve = ya
    ? verbo(n, entra ? 'Entró' : 'Salió', entra ? 'Entraron' : 'Salieron')
    : verbo(n, entra ? 'Entra' : 'Sale', entra ? 'Entran' : 'Salen')
  return [
    `${mueve} ${di(n, unidad)} de «${name}»: ${deCuantoACuanto(h.habia, h.quedan, ya)}.`,
    ...detalles(h, { unidad, zona, ya, dice }),
    ...suAviso(h.aviso, h.quedan, unidad, ya),
  ]
}

/** hz:39ee10e9:D9 · Lo que pasa con un lote al retenerlo o liberarlo; `ya` = ya se guardó. */
const loQueHaceConElLote = (
  cual: string,
  estaba: BatchStatus,
  h: LoQueHaceConElLote,
  unidad: string,
  zona: string,
  ya: boolean,
  dice: DiceCosto,
): string[] => {
  const n = Math.abs(h.mueve)
  const retiene = h.estado === BatchStatus.QUARANTINED
  return [
    retiene
      ? `${ya ? 'Quedó retenido' : 'Se retiene'} el lote ${cual}: no se usa hasta que lo liberen.`
      : `${ya ? 'Quedó liberado' : 'Se libera'} el lote ${cual}.`,
    ...(n > 0
      ? [
          `${retiene ? verbo(n, ya ? 'Salió' : 'Sale', ya ? 'Salieron' : 'Salen') : verbo(n, ya ? 'Regresó' : 'Regresa', ya ? 'Regresaron' : 'Regresan')} ${di(n, unidad)} ${retiene ? 'de' : 'a'} existencias: ${deCuantoACuanto(h.habia, Number(new Decimal(h.habia).add(h.mueve)), ya)}.`,
          ...detalles({ costo: h.costo, cubre: h.cubre }, { unidad, zona, ya, dice }),
        ]
      : retiene
        ? [
            `No ${ya ? 'cambió' : 'cambia'} las existencias: ${estaba === BatchStatus.ACTIVE ? 'a ese lote no le queda nada' : `ese lote ya estaba ${BATCH_STATUS_LABEL[estaba].toLowerCase()}`}.`,
          ]
        : h.estado === BatchStatus.EXPIRED
          ? [
              `Caducó el ${dia(h.caduca!, zona)}: ${ya ? 'quedó' : 'queda'} como caducado y no ${ya ? 'regresó' : 'regresa'} nada a existencias${h.leQueda > 0 ? ` (le ${verbo(h.leQueda, 'quedaba', 'quedaban')} ${di(h.leQueda, unidad)})` : ''}.`,
            ]
          : [
              `Ya no le ${ya ? 'quedaba' : 'queda'} nada: ${ya ? 'quedó' : 'queda'} como agotado y no ${ya ? 'cambió' : 'cambia'} las existencias.`,
            ]),
  ]
}

// Funciones, no constantes: una misma instancia de Zod en dos campos sale en el JSON Schema como
// `$ref` al otro campo, sin `type`, y el directorio de Claude lo marca como parámetro sin tipo.
const rawMaterialQuantityInput = () =>
  z
    .number()
    .finite('La cantidad debe ser finita')
    .min(0, 'La cantidad no puede ser negativa')
    .max(999999999.999, 'La cantidad supera el rango permitido')
    .refine(v => new Decimal(v).decimalPlaces() <= 3, 'La cantidad admite hasta 3 decimales')
// `conCero`: un insumo «Lo hacemos aquí» puede ir a $0 (hz:ddfcd1d0:D4); quien llama exige la casilla.
const rawMaterialCostInput = (conCero = false) =>
  z
    .number()
    .finite('El costo debe ser finito')
    .min(0, 'El costo no puede ser negativo')
    // El tope de la columna (Decimal(14,8)) y el mismo texto que el panel (Codex D1 código r3 #7).
    .max(999999.99999999, 'El costo por unidad debe ser menor a $1,000,000')
    .refine(v => conCero || v > 0, 'El costo debe ser positivo')
    .refine(v => new Decimal(v).decimalPlaces() <= DECIMALES_DEL_COSTO_POR_UNIDAD, 'El costo admite hasta 8 decimales')

export function registerInventoryTools(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)
  // Merma (log_waste en dos pasos, list_waste_reports): mismo servicio que el POS y el dashboard.
  // `adjust_stock` sigue igual: corrige existencias; la merma declara pérdidas con motivo y folio.
  registerInventoryWasteTools(server, scope)
  // «Registrar producción» (hz:ddfcd1d0:D4): entrada de los insumos «Lo hacemos aquí», mismo servicio que el panel.
  registerProductionTools(server, scope)

  server.tool(
    'low_stock',
    'Products running low in a venue you can access: items whose current stock is at or below their minimum (reorder) level. Returns the product, current vs minimum stock, how short it is, and when it was last restocked — most depleted first. Answers "¿qué se me está acabando? ¿qué necesito reordenar?". Pass venueId.',
    {
      venueId: z.string().describe('Venue whose inventory to check (must be in your scope)'),
      limit: z.number().int().positive().max(100).optional().describe('Max items to return (default 50)'),
      offset: z.number().int().min(0).optional().describe('Offset from the previous page'),
    },
    async ({ venueId, limit, offset = 0 }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('inventory:read', venueId) // WHY: mirror the dashboard's inventory:read gate — a low role shouldn't read stock/costs the dashboard 403s
      const gate = await planGateMessage(venueId, 'INVENTORY_TRACKING', 'El control de inventario') // PREMIUM tier
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      // One SQL statement: a consistent total plus a bounded page, even when offset exceeds the total.
      const [result] = await prisma.$queryRaw<Array<{ total: number; lowStock: unknown[] }>>`
        WITH low AS (
          SELECT i.id, p.name AS product, p.sku, i."currentStock", i."minimumStock",
            ROUND(i."minimumStock" - i."currentStock", 2) AS "shortBy",
            to_char(i."lastRestockedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "lastRestockedAt"
          FROM "Inventory" i JOIN "Product" p ON p.id = i."productId" AND p."venueId" = i."venueId"
          WHERE i."venueId" = ${venueId} AND i."minimumStock" > 0 AND i."currentStock" <= i."minimumStock"
            -- hz:7dc9092c:D13: un producto que pasó a receta conserva su fila de cuando era por pieza; no es su existencia.
            AND p."inventoryMethod" IS DISTINCT FROM 'RECIPE'
        ), page AS (
          SELECT * FROM low ORDER BY "shortBy" DESC, id LIMIT ${limit ?? 50} OFFSET ${offset}
        )
        SELECT (SELECT COUNT(*)::int FROM low) AS total,
          COALESCE((SELECT jsonb_agg(to_jsonb(page) - 'id' ORDER BY "shortBy" DESC, id) FROM page), '[]'::jsonb) AS "lowStock"
      `
      const count = result.lowStock.length
      const hasMore = offset + count < result.total
      return text({ venueId, ...result, count, hasMore, nextOffset: hasMore ? offset + count : null })
    },
  )

  server.tool(
    'reorder_suggestions',
    'What to re-order right now in a venue you can access: raw materials at/below their reorder point, with the suggested quantity, the best supplier (by price/lead-time/rating), estimated cost and urgency. Lines that auto-reorder would prepare today come first (when auto-reorder is disabled: what it would prepare once enabled). A line it would not prepare comes with no supplier or cost and a skippedReason: OPEN_ORDER (already on an open purchase order), REJECTED_ORDER (its order was rejected in the last 14 days), LOW_URGENCY (below the minimum urgency set for the venue), DAILY_CAP (does not fit in today\'s spending cap), BELOW_MINIMUM (the whole order to that supplier is under the minimum it asks for; belowSupplierMinimum says how much is missing, in pesos), NO_SUPPLIER, NO_QUANTITY (not enough usage history to suggest a quantity) or UNUSABLE_PRICE (the supplier price is zero or in another unit). Also returns whether auto-reorder is enabled. Answers "¿qué pido y a quién?". Pass venueId. The server enforces plan access and returns a clear message if the venue is not entitled — do NOT pre-judge plan eligibility yourself.',
    {
      venueId: z.string().describe('Venue whose reorder suggestions to compute (must be in your scope)'),
    },
    async ({ venueId }) => {
      guard.venueFilter(venueId) // throws if out of scope
      guard.requirePermission('inventory:read', venueId) // WHY: mirror the dashboard's inventory:read gate — reorder suggestions expose purchase costs
      const entitled = [...(await venuesWithFeatureAccess([venueId], 'AUTO_REORDER'))]
      if (entitled.length === 0) {
        return text({ ok: false, planRequired: true, error: await textoDePlanRequerido('AUTO_REORDER', 'El re-orden automático', venueId) })
      }
      const config = await getAutoReorderConfig(venueId)
      const { items, ...totales } = await vistaPreviaDelReorden(venueId)
      return text({ venueId, autoReorderEnabled: config.enabled, ...totales, suggestions: items })
    },
  )

  server.tool(
    'pending_auto_reorder_orders',
    'List purchase orders the automatic reorder prepared for a manager to send. Returns totals with VAT in MXN and links for review in the Dashboard. Opening a link does not send the order. Answers “¿qué compras tengo por enviar?”.',
    { venueId: z.string(), page: z.number().int().min(1).max(100_000).default(1) },
    async ({ venueId, page }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('inventory:read', venueId)
      const gate = await planGateMessage(venueId, 'INVENTORY_TRACKING', 'El control de inventario')
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      const where = { venueId, autoGenerated: true, status: 'DRAFT' as const }
      const take = 50
      const [total, venue, orders] = await prisma.$transaction(
        async tx => {
          await tx.$executeRaw`SET TRANSACTION READ ONLY`
          return Promise.all([
            tx.purchaseOrder.count({ where }),
            tx.venue.findUniqueOrThrow({ where: { id: venueId }, select: { slug: true } }),
            tx.purchaseOrder.findMany({
              where,
              take: take,
              skip: (page - 1) * take,
              orderBy: [{ orderDate: 'desc' }, { id: 'desc' }],
              select: { id: true, orderNumber: true, total: true, supplier: { select: { name: true } } },
            }),
          ])
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
      )
      return text({
        venueId,
        total,
        page,
        hasMore: page * take < total,
        orders: orders.map(o => ({
          folio: o.orderNumber,
          proveedor: o.supplier.name,
          totalMxn: o.total.toFixed(2),
          path: `/venues/${encodeURIComponent(venue.slug)}/inventory/purchase-orders/${o.id}`,
        })),
      })
    },
  )

  server.tool(
    'configure_auto_reorder',
    'Turn automatic supplier re-ordering ON or OFF for a venue you can access, and set the optional daily spend cap (MXN) and minimum urgency. When ON, the nightly job prepares purchase orders for low-stock ingredients for a manager to review and send. This WRITES — requires the inventory:update permission; the server enforces plan access and returns a clear message if the venue is not entitled, so do NOT pre-judge plan eligibility yourself.',
    {
      venueId: z.string().describe('Venue to configure (must be in your scope)'),
      enabled: z.boolean().describe('true = turn auto-reorder ON (prepares drafts for a manager to send), false = OFF'),
      dailyCapMxn: z
        .number()
        .finite()
        .positive()
        .nullable()
        .optional()
        .describe('Daily confirmed reorder spending cap in MXN. null clears it. Omit to keep the current cap.'),
      minUrgency: z
        .enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'])
        .optional()
        .describe('Only auto-order items at/above this urgency. Omit to keep the current minimum.'),
      confirm: z.boolean().optional().describe('Must be true to actually apply; without it you get a preview'),
    },
    async ({ venueId, enabled, dailyCapMxn, minUrgency, confirm }) => {
      guard.venueFilter(venueId) // throws if out of scope
      guard.requirePermission('inventory:update', venueId) // write gate
      const entitled = [...(await venuesWithFeatureAccess([venueId], 'AUTO_REORDER'))]
      if (entitled.length === 0) {
        return text({ ok: false, planRequired: true, error: await textoDePlanRequerido('AUTO_REORDER', 'El re-orden automático', venueId) })
      }
      // Lo que se omite se conserva: se enseña cómo QUEDA todo, y si alguien lo movió se vuelve a enseñar (hz:39ee10e9:D4, Codex r12 #9).
      const current = await getAutoReorderConfig(venueId)
      const otro = cayoEnOtro(current)
      if (otro) return otro
      if (!confirm) {
        const queda = {
          dailyCapMxn: dailyCapMxn === undefined ? current.dailyCapMxn : dailyCapMxn,
          minUrgency: minUrgency ?? current.minUrgency,
        }
        const tope = (n: number | null) => (n === null ? 'sin tope' : `$${n} al día`)
        // High-impact: turning this ON makes the nightly job prepare purchase orders. Never on a vague request.
        return text({
          ok: false,
          requiresConfirmation: true,
          change: { label: 'Auto-reorden', from: current.enabled ? 'ON' : 'OFF', to: enabled ? 'ON' : 'OFF' },
          dailyCap: { from: current.dailyCapMxn, to: queda.dailyCapMxn },
          minUrgencyChange: { from: current.minUrgency, to: queda.minUrgency },
          message: `Esto ${enabled ? 'ENCENDERÁ' : 'apagará'} el re-orden automático${enabled ? ' — el reorden preparará órdenes de compra para que el gerente las revise y envíe' : ''}. Tope de gasto: ${tope(current.dailyCapMxn)} → ${tope(queda.dailyCapMxn)}. Urgencia mínima: ${URGENCIA[current.minUrgency]} → ${URGENCIA[queda.minUrgency]}. Confirma con el operador; luego vuelve a llamar con confirm:true.`,
        })
      }
      try {
        const config = await setAutoReorderConfig(
          venueId,
          { enabled, dailyCapMxn, minUrgency },
          { staffId: scope.staffId, provenance: await mcpProvenance(scope) },
        )
        return text({ ok: true, config })
      } catch (err) {
        // e.g. enabling without a venue delivery address (blocked by setAutoReorderConfig)
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  server.tool(
    'adjust_stock',
    'Adjust the stock of a QUANTITY-tracked product in a venue you can access, found by name. `delta` is the CHANGE (not the new total): positive adds (e.g. 50 = stock received), negative subtracts (e.g. -10 = waste/correction). Cannot push stock below 0. By DEFAULT this only PREVIEWS the change (current stock → new stock); call again with confirm:true to actually apply it. This WRITES — requires inventory:adjust. Without PREMIUM (INVENTORY_TRACKING) only type `adjustment` is allowed; `purchase` and `loss` need PREMIUM. If the name matches several products it returns them so you can be specific.',
    {
      venueId: z.string().describe('Venue that owns the product (must be in your scope)'),
      name: z.string().min(1).describe('Product name or part of it'),
      delta: z
        .number()
        .transform(sinRuido(3))
        .refine(...hastaDecimales(3))
        .describe('Stock CHANGE: positive adds (50 received), negative subtracts (-10 waste). NOT the new total.'),
      type: z
        .enum(['adjustment', 'purchase', 'loss'])
        .optional()
        .describe("Reason category: 'adjustment' (default), 'purchase' (stock received), 'loss' (waste/damage)"),
      reason: z.string().optional().describe('Free-text reason (e.g. "merma", "recepción de mercancía")'),
      confirm: z.boolean().optional().describe('Must be true to actually apply the adjustment; without it you get a preview'),
    },
    async ({ venueId, name, delta, type, reason, confirm }) => {
      const where = guard.venueFilter(venueId) // throws ScopeError if out of scope
      guard.requirePermission('inventory:adjust', venueId) // write gate (per-venue role)
      const gate = await planGateMessage(venueId, 'INVENTORY_TRACKING', 'El control de inventario') // PREMIUM tier
      if (gate) {
        // D2 (18-nov): sin Premium sólo el AJUSTE simple de piezas, como «Ajustar existencias» del panel
        // (routes/dashboard/inventory.routes.ts, candadoDelAjusteDePiezas). Compra y merma siguen Premium.
        if ((type ?? 'adjustment') !== 'adjustment') return text({ ok: false, planRequired: true, error: gate })
        const access = scope.perVenueAccess.get(venueId)
        const marcaBlanca = access ? canAccessFeature(access, 'AVOQADO_INVENTORY') : null
        if (!marcaBlanca?.allowed) {
          return text({
            ok: false,
            error:
              marcaBlanca?.reason === 'ROLE_NOT_ALLOWED'
                ? 'Tu rol no tiene acceso al inventario en esta sucursal.'
                : 'El inventario no está activado en esta sucursal.',
          })
        }
      }
      const matches = await prisma.product.findMany({
        where: { ...where, name: { contains: name, mode: 'insensitive' as const }, trackInventory: true, inventoryMethod: 'QUANTITY' },
        select: { id: true, name: true, inventory: { select: { currentStock: true } } },
        take: 10,
      })
      if (matches.length === 0) {
        return text({ ok: false, error: `No encontré un producto con inventario por cantidad que coincida con "${name}".` })
      }
      if (matches.length > 1) {
        return text({
          ok: false,
          ambiguous: true,
          error: `"${name}" coincide con varios productos — sé más específico.`,
          matches: matches.map(m => m.name),
        })
      }
      const currentStock = Number(matches[0].inventory?.currentStock ?? 0)
      const otro = cayoEnOtro(matches[0].id)
      if (otro) return otro
      if (!confirm) {
        const actual = new Prisma.Decimal(currentStock)
        // A 3 decimales, como lo guarda la columna.
        const no = await noSePuede(() => exigirQueAlcance(actual, actual.add(delta).toDecimalPlaces(3)))
        if (no) return no
        siSeRepite({ sin: ['name'] })
        return text({
          ok: false,
          requiresConfirmation: true,
          change: { product: matches[0].name, label: 'Stock', from: currentStock, delta, to: round3(currentStock + delta) },
          message: `Esto ajustará el stock de "${matches[0].name}": ${currentStock} ${delta >= 0 ? '+' : ''}${delta} → ${round3(currentStock + delta)}. Confirma con el operador; luego vuelve a llamar con confirm:true.`,
        })
      }
      try {
        const result = await adjustInventoryStock(
          venueId,
          matches[0].id,
          { quantity: delta, type: MOVEMENT_TYPE[type ?? 'adjustment'], reason },
          scope.staffId,
        )
        await auditMcpWrite(scope, {
          action: 'INVENTORY_STOCK_ADJUSTED',
          entity: 'Product',
          entityId: matches[0].id,
          venueId,
          data: { name: matches[0].name, delta, type: type ?? 'adjustment', reason, newStock: result.currentStock },
        })
        return text({ ok: true, product: matches[0].name, newStock: result.currentStock, minimumStock: result.minimumStock })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  server.tool(
    'adjust_raw_material_stock',
    'Adjust stock of ONE existing raw material / ingredient, not a finished product. First use list_raw_materials in the chosen venue to obtain its exact id, stock and base unit. delta is the CHANGE in that unit, never the new total: +82 adds 82 liters; -2 removes 2. Do not guess units or counts, convert them silently, or use adjust_stock for ingredients. Requires inventory:adjust and PREMIUM (INVENTORY_TRACKING). Preview by default; show the ingredient, venue, unit and change to the operator, then confirm with the returned token. For a NEW ingredient, create_raw_material accepts initial currentStock directly. For waste use log_waste; for transfers use the transfer workflow. Never automatically retry after a timeout: inspect the movements first.',
    {
      venueId: z.string().min(1, 'La sucursal es requerida').describe('Exact venue chosen by the operator'),
      rawMaterialId: z.string().min(1, 'El insumo es requerido').describe('Exact ingredient id from list_raw_materials in this venue'),
      delta: AdjustStockSchema.shape.body.shape.quantity.describe('Stock CHANGE in the base unit, NOT the new total'),
      unit: z
        .nativeEnum(Unit, { errorMap: () => ({ message: 'La unidad del insumo no es válida' }) })
        .describe('Exact base unit from list_raw_materials'),
      type: z
        .enum(['ADJUSTMENT', 'PURCHASE', 'COUNT'])
        .optional()
        .describe('Movement reason; default ADJUSTMENT. COUNT still takes a delta, not a total.'),
      reason: z
        .string()
        .trim()
        .min(1, 'El motivo es requerido')
        .max(500, 'El motivo es demasiado largo')
        .describe('Reason supplied by the operator'),
      confirm: z.boolean().optional().describe('True only after the operator authorizes the preview'),
    },
    async ({ venueId, rawMaterialId, delta, unit, type, reason, confirm }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('inventory:adjust', venueId)
      const gate = await planGateMessage(venueId, 'INVENTORY_TRACKING', 'El control de inventario')
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      const ingredient = await prisma.rawMaterial.findFirst({
        where: { id: rawMaterialId, venueId, active: true, deletedAt: null },
        select: { id: true, name: true, unit: true, currentStock: true },
      })
      if (!ingredient)
        return text({
          ok: false,
          needsInput: true,
          question: 'No encontré ese insumo activo en esta sucursal. Revisa su ID con list_raw_materials; no uses otro como sustituto.',
        })
      if (unit !== ingredient.unit)
        return text({
          ok: false,
          needsInput: true,
          question: `"${ingredient.name}" se guarda en ${ingredient.unit}. Indica el cambio en esa unidad antes de continuar.`,
        })
      const quantity = new Decimal(delta)
      if (!quantity.toDecimalPlaces(3).equals(quantity))
        return text({ ok: false, error: 'El cambio debe tener como máximo 3 decimales para guardarse sin perder cantidad.' })
      const current = new Decimal(ingredient.currentStock)
      const next = current.add(quantity)
      // Sólo un cambio que QUITA puede dejar existencias negativas; uno que agrega sobre un saldo ya negativo (una venta por
      // receta restó sin insumo, D14) se acepta, igual que en el panel.
      if ((quantity.lessThan(0) && next.lessThan(0)) || next.greaterThanOrEqualTo(1_000_000_000))
        return text({ ok: false, error: 'El ajuste dejaría existencias negativas o excedería el máximo permitido. Revisa la cantidad.' })
      const zona = await zonaDe(venueId)
      const pedido = { quantity: delta, type: RawMaterialMovementType[type ?? 'ADJUSTMENT'], reason }
      // Lo autorizado además de la cantidad. Las existencias no: se sigue vendiendo mientras se confirma, y se enseñan como «hoy».
      const exacto = ({ costo, caduca }: LoQueHaceElAjuste) => [costo, caduca && dia(caduca, zona)]
      try {
        // The shared dashboard service owns FIFO, atomic increments, movements and the actor's audit. Aquí corre completo y se deshace.
        const va = (await ensayar<LoQueHaceElAjuste>(terminar =>
          adjustRawMaterialStock(venueId, rawMaterialId, pedido, scope.staffId, undefined, terminar),
        ))!
        const otro = cayoEnOtro(exacto(va))
        if (otro) return otro
        if (!confirm) {
          siSeRepite({ en: rawMaterialId })
          return text({
            ok: false,
            requiresConfirmation: true,
            venueId,
            change: { rawMaterialId, ingredient: ingredient.name, unit, from: va.habia, delta, to: va.quedan },
            message: [
              ...loQueHaceElAjuste(ingredient.name, delta, va, unit, zona, false, costoVisible(guard, venueId)),
              `Se anota como ${COMO_SE_ANOTA[type ?? 'ADJUSTMENT']}. Motivo: «${reason}».`,
            ].join(' '),
          })
        }
        let hizo = va
        const soloLoVisto = soloSiEs(exacto(va), exacto)
        const updated = await adjustRawMaterialStock(venueId, rawMaterialId, pedido, scope.staffId, undefined, h => {
          soloLoVisto(h)
          hizo = h
        })
        return text({
          ...{ ok: true, venueId, rawMaterialId, ingredient: ingredient.name, unit, delta, newStock: Number(updated.currentStock) },
          message: ['Listo.', ...loQueHaceElAjuste(ingredient.name, delta, hizo, unit, zona, true, costoVisible(guard, venueId))].join(' '),
        })
      } catch (err) {
        return text(porQueNo(err))
      }
    },
  )

  server.tool(
    'stock_value',
    'The value of a venue\'s QUANTITY-tracked inventory: total cost value (current stock × unit cost) and total retail value (current stock × price), the potential margin between them, and how many in-stock items are missing a cost. Lists the top items by cost value. Only items WITH a cost set count toward the cost total — never estimated. Answers "¿cuánto vale mi inventario? ¿cuánto tengo invertido en stock?". Pass venueId. (Serialized items — SIMs/barcodes — are not included; use serialized_inventory.)',
    {
      venueId: z.string().describe('Venue whose inventory value to compute (must be in your scope)'),
      limit: z.number().int().positive().max(100).optional().describe('How many top items (by cost value) to list (default 20)'),
      offset: z.number().int().min(0).optional().describe('Offset from the previous page; totals always cover all inventory'),
    },
    async ({ venueId, limit, offset = 0 }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('inventory:read', venueId) // WHY: mirror the dashboard's inventory:read gate — inventory valuation/margin is not free-for-all
      const gate = await planGateMessage(venueId, 'INVENTORY_TRACKING', 'El control de inventario') // PREMIUM tier
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      const [result] = await prisma.$queryRaw<
        Array<{
          productsInStock: number
          itemsWithoutCost: number
          totalCostValue: number
          totalRetailValue: number
          potentialMargin: number
          topItems: unknown[]
        }>
      >`
        WITH valued AS (
          SELECT i.id, p.name AS product, p.sku, i."currentStock" AS stock, p.cost AS "unitCost",
            ROUND(i."currentStock" * p.cost, 2) AS "costValue",
            i."currentStock" * p.price AS retail
          FROM "Inventory" i JOIN "Product" p ON p.id = i."productId" AND p."venueId" = i."venueId"
          WHERE i."venueId" = ${venueId} AND i."currentStock" > 0
            AND p."inventoryMethod" IS DISTINCT FROM 'RECIPE' -- hz:7dc9092c:D13: la fila vieja de una receta no es existencia
        ), page AS (
          SELECT id, product, sku, stock, "unitCost", "costValue", ROUND(retail, 2) AS "retailValue"
          FROM valued ORDER BY COALESCE("costValue", 0) DESC, id LIMIT ${limit ?? 20} OFFSET ${offset}
        )
        SELECT COUNT(*)::int AS "productsInStock", COUNT(*) FILTER (WHERE "unitCost" IS NULL)::int AS "itemsWithoutCost",
          COALESCE(SUM("costValue"), 0)::float8 AS "totalCostValue",
          ROUND(COALESCE(SUM(retail), 0), 2)::float8 AS "totalRetailValue",
          ROUND(COALESCE(SUM(retail), 0) - COALESCE(SUM("costValue"), 0), 2)::float8 AS "potentialMargin",
          COALESCE((SELECT jsonb_agg(to_jsonb(page) - 'id' ORDER BY COALESCE("costValue", 0) DESC, id) FROM page), '[]'::jsonb) AS "topItems"
        FROM valued
      `
      const count = result.topItems.length
      const hasMore = offset + count < result.productsInStock
      return text({ venueId, ...result, count, hasMore, nextOffset: hasMore ? offset + count : null })
    },
  )

  server.tool(
    'update_raw_material',
    'Edit the name, description, cost per BASE UNIT, reorder thresholds, warehouse location (storageLocation) or «Lo hacemos aquí» (producedInHouse) of ONE existing ingredient. Obtain its exact id with list_raw_materials. Cost changes recalculate related recipe costs through the shared inventory service, and what is already in stock takes the new cost too (except what came in with a purchase order, from another venue, or is quarantined; past sales never change). Does NOT change stock quantities (use adjust_raw_material_stock) nor the unit: the unit is fixed when the ingredient is created; if it is wrong, create a new ingredient with the right unit and swap it in its recipes. Never create a duplicate to rename or change a cost. Show current → new values, then confirm with the returned arguments and token. Requires inventory:update, mcp:write and PREMIUM (INVENTORY_TRACKING). Costs are pesos per base unit, with at most 8 decimals; stock thresholds at most 3 decimals.',
    {
      venueId: z.string().min(1),
      rawMaterialId: z.string().min(1),
      name: z.string().trim().min(1, 'El nombre es requerido').max(200).optional(),
      description: z.string().max(2000).optional(),
      // $0 sólo con «Lo hacemos aquí»: lo decide `updateRawMaterial` con lo guardado (hz:ddfcd1d0:D4).
      costPerUnit: rawMaterialCostInput(true).optional(),
      minimumStock: rawMaterialQuantityInput().optional(),
      reorderPoint: rawMaterialQuantityInput().optional(),
      producedInHouse: z.boolean().optional().describe('«Lo hacemos aquí»: made in the venue; it appears in register_production'),
      storageLocation: z
        .string()
        .trim()
        .min(1, 'Escribe la ubicación, o manda null para quitarla')
        .max(40, 'La ubicación lleva hasta 40 letras')
        .nullable()
        .optional()
        .describe('Ubicación en almacén, free text e.g. "A1-P2"; it is printed on the transfer delivery note. null removes it'),
      expectedUpdatedAt: z.string().datetime().optional(),
      confirm: z.boolean().optional(),
    },
    async ({ venueId, rawMaterialId, expectedUpdatedAt, confirm, ...fields }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('inventory:update', venueId)
      const gate = await planGateMessage(venueId, 'INVENTORY_TRACKING', 'El control de inventario')
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      const changes = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined))
      if (!Object.keys(changes).length)
        return text({
          ok: false,
          needsInput: true,
          error:
            'Indica qué nombre, descripción, costo, umbral, ubicación o «Lo hacemos aquí» deseas cambiar. Las existencias se ajustan con adjust_raw_material_stock y la unidad en el dashboard.',
        })
      const existing = await prisma.rawMaterial.findFirst({ where: { id: rawMaterialId, venueId, active: true, deletedAt: null } })
      if (!existing) return text({ ok: false, needsInput: true, error: 'No encontré ese insumo en esta sucursal. Usa list_raw_materials.' })
      const minimum = new Decimal(fields.minimumStock ?? existing.minimumStock)
      const reorder = new Decimal(fields.reorderPoint ?? existing.reorderPoint)
      if (minimum.gt(reorder) || (existing.maximumStock !== null && reorder.gt(existing.maximumStock)))
        return text({
          ok: false,
          needsInput: true,
          error: 'El mínimo debe ser menor o igual al punto de reorden; éste no puede superar el máximo configurado.',
        })
      if (!confirm) {
        const no = await noSePuede(() => exigirCostoSiSeCompra(existing, fields))
        if (no) return no
        return text({
          ok: true,
          requiresConfirmation: true,
          expectedUpdatedAt: existing.updatedAt.toISOString(),
          venueId,
          rawMaterialId,
          unit: existing.unit,
          change: {
            from: Object.fromEntries(
              Object.keys(changes).map(k => [
                k,
                k === 'costPerUnit' || k === 'minimumStock' || k === 'reorderPoint'
                  ? Number(existing[k as 'costPerUnit'])
                  : existing[k as 'name' | 'producedInHouse' | 'storageLocation'],
              ]),
            ),
            to: changes,
          },
          message: `Editar "${existing.name}" en esta sucursal (${existing.unit}). Cambiar costos recalcula las recetas relacionadas y lo que ya tienes pasa a valer el costo nuevo, salvo lo que entró con orden de compra, llegó de otra sucursal o está retenido; no modifica cantidades, unidades ni ventas anteriores. Confirma los valores mostrados.`,
        })
      }
      if (!expectedUpdatedAt) return text({ ok: false, needsInput: true, error: 'Solicita una nueva vista previa.' })
      const updated = await updateRawMaterial(venueId, rawMaterialId, changes, scope.staffId, expectedUpdatedAt)
      return text({
        ok: true,
        venueId,
        rawMaterialId: updated.id,
        name: updated.name,
        unit: updated.unit,
        costPerUnit: Number(updated.costPerUnit),
        minimumStock: Number(updated.minimumStock),
        reorderPoint: Number(updated.reorderPoint),
        producedInHouse: updated.producedInHouse,
        storageLocation: updated.storageLocation,
        ...(updated.stockCostCorrection && { stockCostCorrection: updated.stockCostCorrection }), // pesos
      })
    },
  )

  server.tool(
    'create_raw_material',
    'Create a NEW raw material / ingredient (for recipe-based inventory) in a venue you can access: name, category, unit of measure, current stock, minimum stock, reorder point and cost per unit. Recipes consume these. This WRITES — requires inventory:create. category ∈ {MEAT, POULTRY, SEAFOOD, DAIRY, CHEESE, EGGS, VEGETABLES, FRUITS, GRAINS, BREAD, PASTA, RICE, BEANS, SPICES, HERBS, OILS, SAUCES, CONDIMENTS, BEVERAGES, ALCOHOL, CLEANING, PACKAGING, OTHER}. unit ∈ {KILOGRAM, GRAM, POUND, OUNCE, LITER, MILLILITER, GALLON, CUP, TABLESPOON, TEASPOON, PIECE, UNIT, DOZEN, BOX, BAG, BOTTLE, CAN, JAR, …}.',
    {
      venueId: z.string().describe('Venue to create the raw material in (must be in your scope)'),
      name: z.string().min(1).describe('Ingredient name, e.g. "Harina"'),
      category: z.string().min(1).describe('Category (see list in the tool description)'),
      unit: z.string().min(1).describe('Unit of measure (see list in the tool description)'),
      currentStock: rawMaterialQuantityInput().describe('Current stock on hand (in the chosen unit)'),
      minimumStock: rawMaterialQuantityInput().describe('Minimum stock before it is "low" (must be ≤ reorderPoint)'),
      reorderPoint: rawMaterialQuantityInput().describe('Stock level at which to reorder'),
      costPerUnit: rawMaterialCostInput(true).describe('Cost per unit (money). 0 only for something made here (producedInHouse)'),
      sku: z.string().optional().describe('Stock code (auto-generated from the name if omitted)'),
      description: z.string().optional().describe('Description'),
      perishable: z.boolean().optional().describe('Whether it is perishable'),
      producedInHouse: z
        .boolean()
        .optional()
        .describe(
          '«Lo hacemos aquí»: made in the venue (e.g. the baked piece inside a recipe). It appears in register_production; its cost is usually 0 because the recipe of the product that sells it already carries it',
        ),
    },
    async ({
      venueId,
      name,
      category,
      unit,
      currentStock,
      minimumStock,
      reorderPoint,
      costPerUnit,
      sku,
      description,
      perishable,
      producedInHouse,
    }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('inventory:create', venueId) // write gate (per-venue role)
      const gate = await planGateMessage(venueId, 'INVENTORY_TRACKING', 'El control de inventario') // PREMIUM tier
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      const catU = category.trim().toUpperCase()
      const unitU = unit.trim().toUpperCase()
      if (!(Object.values(RawMaterialCategory) as string[]).includes(catU)) {
        return text({ ok: false, error: `Categoría "${category}" inválida. Opciones: ${Object.values(RawMaterialCategory).join(', ')}` })
      }
      if (!(Object.values(Unit) as string[]).includes(unitU)) {
        return text({ ok: false, error: `Unidad "${unit}" inválida. Opciones: ${Object.values(Unit).join(', ')}` })
      }
      if (minimumStock > reorderPoint) return text({ ok: false, error: 'minimumStock debe ser menor o igual a reorderPoint.' })
      if (costPerUnit <= 0 && producedInHouse !== true) return text({ ok: false, error: COSTO_MAYOR_A_CERO })

      const finalSku =
        sku?.trim() ||
        `${
          name
            .toUpperCase()
            .replace(/[^A-Z0-9]/g, '')
            .slice(0, 8) || 'RAW'
        }-${operationHash({ venueId, name: name.trim().toLowerCase(), unit: unitU }).slice(0, 10).toUpperCase()}`
      const existing = await prisma.rawMaterial.findFirst({
        where: { venueId, OR: [{ sku: finalSku }, { name: { equals: name.trim(), mode: 'insensitive' } }] },
        select: { id: true, name: true, sku: true, unit: true, currentStock: true, active: true, deletedAt: true },
      })
      if (existing)
        return text({
          ok: false,
          needsInput: true,
          existingRawMaterial: { ...existing, currentStock: Number(existing.currentStock) },
          error:
            'Ya existe un insumo con ese nombre o SKU. Verifica el registro antes de reintentar; para editarlo usa update_raw_material y para existencias adjust_raw_material_stock.',
        })
      try {
        const rm = await createRawMaterial(
          venueId,
          {
            name: name.trim(),
            sku: finalSku,
            category: catU as RawMaterialCategory,
            unit: unitU as Unit,
            currentStock,
            minimumStock,
            reorderPoint,
            costPerUnit,
            perishable: perishable ?? false,
            ...(description ? { description } : {}),
            ...(producedInHouse !== undefined ? { producedInHouse } : {}),
          },
          { staffId: scope.staffId, source: 'customer-mcp' },
        )
        return text({ ok: true, rawMaterial: { id: rm.id, name: rm.name, sku: rm.sku, category: catU, unit: unitU, currentStock } })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  server.tool(
    'get_inventory_movements',
    'Movement history (kardex / bitácora) of a venue\'s inventory: every stock change — purchases, sales, manual ADJUSTMENTs, losses, counts, transfers — with WHO made it, WHEN, the change in quantity, the stock BEFORE and AFTER, and the reason. Covers BOTH QUANTITY-tracked products and raw materials/ingredients. Filter by `type` (use ADJUSTMENT to spot manual edits — e.g. someone lowering stock by hand), by item `name`, and by date range; newest first. Answers "¿quién bajó el inventario manualmente?", "¿qué ajustes se hicieron del 1 al 15?", "¿por qué cambió el stock de X?". A negative quantity = stock went DOWN. Pass venueId. PREMIUM (INVENTORY_TRACKING).',
    {
      venueId: z.string().describe('Venue whose movement history to read (must be in your scope)'),
      type: z
        .enum(['ADJUSTMENT', 'PURCHASE', 'SALE', 'USAGE', 'LOSS', 'SPOILAGE', 'TRANSFER', 'COUNT', 'RETURN'])
        .optional()
        .describe('Only this movement type. ADJUSTMENT = manual edit (best for spotting hand-lowered stock). Omit for all types.'),
      name: z.string().optional().describe('Only movements of products/ingredients whose name contains this text'),
      fromDate: z.string().optional().describe('Venue-local start date YYYY-MM-DD (inclusive). Omit for no lower bound.'),
      toDate: z.string().optional().describe('Venue-local end date YYYY-MM-DD (inclusive, whole day). Omit for no upper bound.'),
      limit: z.number().int().positive().max(200).optional().describe('Max movements to return (default 50)'),
    },
    async ({ venueId, type, name, fromDate, toDate, limit }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('inventory:read', venueId) // WHY: mirror the dashboard's inventory:read gate — the movement kardex (WHO adjusted stock) is sensitive anti-fraud data
      const gate = await planGateMessage(venueId, 'INVENTORY_TRACKING', 'El control de inventario') // PREMIUM tier
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      const take = limit ?? 50
      // Venue-local day window → real UTC instants (noon-anchor keeps the calendar day under any host TZ).
      const tz = (await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } }))?.timezone || 'America/Mexico_City'
      const gte = fromDate ? venueStartOfDay(tz, new Date(`${fromDate}T12:00:00`)) : undefined
      const lte = toDate ? venueEndOfDay(tz, new Date(`${toDate}T12:00:00`)) : undefined
      const createdAt = gte || lte ? { ...(gte ? { gte } : {}), ...(lte ? { lte } : {}) } : undefined
      const nameFilter = name ? { contains: name, mode: 'insensitive' as const } : undefined

      // `type` is the union of both enums; only apply it to a source where it is a valid member,
      // so e.g. type=SALE returns only product movements and type=USAGE only raw-material ones.
      const productType = type && (Object.values(MovementType) as string[]).includes(type) ? (type as MovementType) : undefined
      const rawType =
        type && (Object.values(RawMaterialMovementType) as string[]).includes(type) ? (type as RawMaterialMovementType) : undefined
      const skipProducts = type !== undefined && productType === undefined
      const skipRaw = type !== undefined && rawType === undefined

      const [productMoves, rawMoves] = await Promise.all([
        skipProducts
          ? []
          : prisma.inventoryMovement.findMany({
              where: {
                inventory: { venueId, ...(nameFilter ? { product: { name: nameFilter } } : {}) },
                ...(productType ? { type: productType } : {}),
                ...(createdAt ? { createdAt } : {}),
              },
              select: {
                type: true,
                quantity: true,
                previousStock: true,
                newStock: true,
                reason: true,
                reference: true,
                createdBy: true,
                createdAt: true,
                inventory: { select: { product: { select: { name: true, sku: true } } } },
              },
              orderBy: { createdAt: 'desc' },
              take,
            }),
        skipRaw
          ? []
          : prisma.rawMaterialMovement.findMany({
              where: {
                venueId,
                ...(nameFilter ? { rawMaterial: { name: nameFilter } } : {}),
                ...(rawType ? { type: rawType } : {}),
                ...(createdAt ? { createdAt } : {}),
              },
              select: {
                type: true,
                quantity: true,
                unit: true,
                previousStock: true,
                newStock: true,
                reason: true,
                reference: true,
                createdBy: true,
                createdAt: true,
                rawMaterial: { select: { name: true, sku: true } },
              },
              orderBy: { createdAt: 'desc' },
              take,
            }),
      ])

      // Resolve every createdBy staffId → "First Last" in one query.
      const staffIds = [...new Set([...productMoves, ...rawMoves].map(m => m.createdBy).filter((id): id is string => !!id))]
      const staff = staffIds.length
        ? await prisma.staff.findMany({ where: { id: { in: staffIds } }, select: { id: true, firstName: true, lastName: true } })
        : []
      const staffName = new Map(staff.map(s => [s.id, `${s.firstName} ${s.lastName}`.trim()]))

      const merged = [
        ...productMoves.map(m => ({
          kind: 'product' as const,
          item: m.inventory?.product?.name ?? null,
          sku: m.inventory?.product?.sku ?? null,
          unit: 'unit',
          type: m.type as string,
          quantity: Number(m.quantity), // negative = stock went down
          previousStock: Number(m.previousStock),
          newStock: Number(m.newStock),
          reason: m.reason ?? null,
          reference: m.reference ?? null,
          by: m.createdBy ? (staffName.get(m.createdBy) ?? m.createdBy) : null,
          at: m.createdAt.toISOString(),
        })),
        ...rawMoves.map(m => ({
          kind: 'rawMaterial' as const,
          item: m.rawMaterial?.name ?? null,
          sku: m.rawMaterial?.sku ?? null,
          unit: m.unit as string,
          type: m.type as string,
          quantity: Number(m.quantity), // negative = stock went down
          previousStock: Number(m.previousStock),
          newStock: Number(m.newStock),
          reason: m.reason ?? null,
          reference: m.reference ?? null,
          by: m.createdBy ? (staffName.get(m.createdBy) ?? m.createdBy) : null,
          at: m.createdAt.toISOString(),
        })),
      ]
        .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)) // newest first
        .slice(0, take)

      // Quick anti-fraud summary: how many manual adjustments and the net hand-applied change.
      // En cantidad 0 es una corrección de costo que escribe el SERVIDOR: no movió existencia (hz:77bc0e80:D41).
      const adjustments = merged.filter(m => m.type === 'ADJUSTMENT' && m.quantity !== 0)
      const netAdjustmentQuantity = round2(adjustments.reduce((sum, m) => sum + m.quantity, 0))

      return text({
        venueId,
        count: merged.length,
        filters: { type: type ?? null, name: name ?? null, fromDate: fromDate ?? null, toDate: toDate ?? null },
        adjustmentCount: adjustments.length,
        netAdjustmentQuantity, // sum of ADJUSTMENT deltas in this window; negative = net hand-removed
        movements: merged,
      })
    },
  )

  server.tool(
    'stock_counts',
    'Physical inventory counts (conteos de existencia) of a venue: each count with its status (IN_PROGRESS/COMPLETED/CANCELLED), who created it, when, and every line — QUANTITY products AND raw materials/ingredients (RECIPE products are never counted; their stock derives from ingredients) — with expected vs physically-counted quantity and the variance. Answers "¿cuándo fue el último conteo?", "¿qué diferencias salieron?", "¿qué insumos faltaron contra sistema?". Newest first. Pass venueId. Each count also carries `summary` (how many lines were actually counted, matches, mismatches, and the difference per unit — only counted lines) and `cancelledAt` when it was discarded. A counted line can be NOT applied because of the Shopify connection: it carries when it was held (ISO, fechas en UTC) and why — the product was syncing with Shopify when the count was confirmed (recount it once that finishes) or a difference with Shopify is pending review (resolve it first in Integraciones → Shopify) — and each count says how many lines were not applied. The variance of a held line did NOT change stock: never present it as applied. The per-unit difference of the count summary still includes the lines that were not applied. PREMIUM (INVENTORY_TRACKING).',
    {
      venueId: z.string().describe('Venue whose stock counts to read (must be in your scope)'),
      status: z.enum(['IN_PROGRESS', 'COMPLETED', 'CANCELLED']).optional().describe('Only counts in this status. Omit for all.'),
      limit: z.number().int().positive().max(50).optional().describe('Max counts to return (default 10)'),
    },
    async ({ venueId, status, limit }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('inventory:read', venueId)
      const gate = await planGateMessage(venueId, 'INVENTORY_TRACKING', 'El control de inventario')
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      const counts = await prisma.stockCount.findMany({
        where: { venueId, ...(status ? { status } : {}) },
        include: {
          items: {
            include: {
              product: { select: { name: true, sku: true } },
              rawMaterial: { select: { name: true, sku: true, unit: true } },
            },
          },
          createdByUser: { select: { firstName: true, lastName: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: limit ?? 10,
      })

      return text({
        ok: true,
        counts: counts.map(c => {
          // La misma regla que el dashboard y las apps: sólo líneas contadas, diferencia por unidad.
          const summary = resumirConteo(
            c.items.map(i => ({ expected: i.expected, counted: i.counted, countedAt: i.countedAt, unit: i.rawMaterial?.unit ?? null })),
          )
          return {
            id: c.id,
            revision: c.revision,
            type: c.type,
            status: c.status,
            note: c.note,
            createdAt: c.createdAt.toISOString(),
            completedAt: c.completedAt?.toISOString() ?? null,
            cancelledAt: c.cancelledAt?.toISOString() ?? null,
            createdBy: c.createdByUser ? `${c.createdByUser.firstName} ${c.createdByUser.lastName}` : null,
            itemCount: c.items.length,
            // Back-compat: el MISMO número que `summary.countedCount`. La regla de «qué línea cuenta
            // como contada» vive una sola vez, en resumirConteo; aquí sólo se reexpone.
            countedLines: summary.countedCount,
            summary,
            // Líneas contadas que NO se aplicaron por Shopify (L5); `summary` las sigue contando.
            noAplicadas: c.items.filter(i => i.shopifyHeldAt).length,
            items: c.items.map(i => ({
              kind: i.rawMaterialId ? 'INGREDIENT' : 'PRODUCT',
              name: i.product?.name ?? i.rawMaterial?.name ?? '',
              sku: i.product?.sku ?? i.rawMaterial?.sku ?? null,
              unit: i.rawMaterial?.unit ?? null,
              expected: Number(i.expected),
              counted: i.countedAt ? Number(i.counted) : null,
              variance: i.countedAt ? round2(Number(i.counted) - Number(i.expected)) : null,
              shopifyHeld: retencionShopify(i),
            })),
          }
        }),
      })
    },
  )

  server.tool(
    'cancel_stock_count',
    'Cancel (discard) a physical inventory count that is still IN_PROGRESS and will never be finished — "dejarlo ir". It never touches stock: only a confirmed (COMPLETED) count adjusts inventory. Completed or currently-applying counts cannot be cancelled. By DEFAULT this only PREVIEWS (shows the count and what will change); call again with confirm:true to actually cancel. This WRITES — requires inventory:update. Cannot be undone. PREMIUM (INVENTORY_TRACKING).',
    {
      venueId: z.string().describe('Venue that owns the count (must be in your scope)'),
      countId: z.string().describe('Id of the count, from stock_counts'),
      expectedRevision: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe('Revisión exacta recibida en la vista previa; repítela sin cambios al confirmar'),
      confirm: z.boolean().optional().describe('Must be true to actually cancel; without it you get a preview'),
    },
    async ({ venueId, countId, expectedRevision, confirm }) => {
      const where = guard.venueFilter(venueId)
      guard.requirePermission('inventory:update', venueId)
      const gate = await planGateMessage(venueId, 'INVENTORY_TRACKING', 'El control de inventario')
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      const count = await prisma.stockCount.findFirst({
        where: { ...where, id: countId },
        select: { id: true, revision: true, status: true, type: true, createdAt: true, _count: { select: { items: true } } },
      })
      // Resolve-don't-guess: fuera del alcance no se toca, y no se ofrece otro conteo en su lugar.
      if (!count) return text({ ok: false, error: 'No encontré ese conteo en este negocio.' })

      if (!confirm || expectedRevision === undefined) {
        if (count.status === 'COMPLETED')
          return text({ ok: false, error: 'Ese conteo ya está completado: ya ajustó el inventario y no se puede cancelar.' })
        if (count.status === 'CANCELLED') return text({ ok: false, error: 'Ese conteo ya estaba cancelado.' })
        if (count.status === 'APPLYING')
          return text({ ok: false, error: 'Ese conteo se está aplicando al inventario; espera a que termine.' })
        return text({
          ok: false,
          requiresConfirmation: true,
          expectedRevision: count.revision,
          change: {
            count: count.id,
            type: count.type,
            createdAt: count.createdAt.toISOString(),
            lines: count._count.items,
            label: 'Estado',
            from: 'IN_PROGRESS',
            to: 'CANCELLED',
          },
          // Timestamp completo, no el día cortado del ISO: `slice(0, 10)` es el día en UTC y una
          // tarde de CDMX ya cayó en el día siguiente ahí — le diría al operador una fecha equivocada.
          message: `Esto cancelará el conteo ${count.type === 'FULL' ? 'completo' : 'cíclico'} del ${count.createdAt.toISOString()} (${
            count._count.items
          } artículos). No toca el inventario y no se puede deshacer. Confirma con el operador; luego vuelve a llamar con confirm:true y expectedRevision:${count.revision}.`,
        })
      }

      try {
        const result = await cancelStockCount(count.id, venueId, scope.staffId, expectedRevision)
        // El servicio ya escribe STOCK_COUNT_CANCELLED; este asiento marca que la escritura vino por IA.
        await auditMcpWrite(scope, {
          action: 'STOCK_COUNT_CANCELLED_MCP',
          entity: 'StockCount',
          entityId: count.id,
          venueId,
          data: {
            type: count.type,
            lines: count._count.items,
            expectedRevision,
            revision: result.revision,
            cancelledAt: result.cancelledAt,
          },
        })
        return text({ ok: true, count: result })
      } catch (err) {
        const error = err as Error & { code?: string; details?: unknown }
        return text({
          ok: false,
          error: error.message,
          ...(error.code ? { code: error.code } : {}),
          ...(error.details !== undefined ? { details: error.details } : {}),
        })
      }
    },
  )

  server.tool(
    'raw_material_presentations',
    'Presentaciones de compra/salida de un insumo: las unidades en que se COMPRA o se REMISIONA (caja, cono, kilo…) y cuántas unidades base equivale cada una. Sirve al flujo del CEDIS "compro en caja, entrego en cono o kilos". Un insumo sin presentaciones opera sólo en su unidad base. Requiere inventory:read.',
    {
      venueId: z.string().describe('Venue del insumo (debe estar en tu alcance)'),
      rawMaterialId: z.string().describe('Insumo a consultar'),
    },
    async ({ venueId, rawMaterialId }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('inventory:read', venueId)
      const gate = await planGateMessage(venueId, 'INVENTORY_TRACKING', 'El control de inventario')
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      const rm = await prisma.rawMaterial.findFirst({ where: { id: rawMaterialId, venueId }, select: { name: true, unit: true } })
      if (!rm) return text({ ok: false, error: 'Insumo no encontrado en este venue.' })

      const presentations = await listPresentations(venueId, rawMaterialId)
      return text({
        ok: true,
        insumo: rm.name,
        unidadBase: rm.unit,
        presentaciones: presentations.map(p => ({
          nombre: p.name,
          equivaleAUnidadesBase: Number(p.factorToBase),
          empaqueVacio: p.tareWeight == null ? null : Number(p.tareWeight),
          precioDeSurtido: p.transferPrice == null ? null : Number(p.transferPrice),
          esUnidadDeCompra: p.isPurchase,
          esUnidadDeSalida: p.isDefaultOut,
        })),
      })
    },
  )

  server.tool(
    'set_raw_material_presentations',
    'Configura las presentaciones de compra/salida de un insumo (ej. "1 caja = 360 piezas", "1 cono = 30 piezas"). REEMPLAZA el conjunto completo: manda TODAS las presentaciones que deben quedar. El factor es explícito, así que puede cruzar dimensiones (ej. "1 kilo = 18.18 piezas" para huevo). Cambiar estos factores altera cómo se valúan las compras futuras, así que es CONFIRM-GATED: la primera llamada devuelve un previo actual→nuevo y sólo ejecuta con confirm:true. Requiere inventory:update.',
    {
      venueId: z.string().describe('Venue del insumo (debe estar en tu alcance)'),
      rawMaterialId: z.string().describe('Insumo a configurar'),
      presentations: z
        .array(
          z.object({
            name: z.string().min(1).describe('Nombre de la presentación, ej. "caja"'),
            factorToBase: z
              .number()
              .positive()
              .transform(sinRuido(6))
              .refine(...hastaDecimales(6))
              .describe('Cuántas unidades BASE hay en 1 de esta presentación'),
            tareWeight: z
              .number()
              .min(0)
              .transform(sinRuido(6))
              .refine(...hastaDecimales(6))
              .nullable()
              .optional()
              .describe(
                'Empaque vacío: cuánto pesa el empaque solo (el cartón de la caja), en la unidad base. Sólo insumos por peso. Si no lo mandas se conserva el que ya tenía; null lo quita',
              ),
            transferPrice: precioDeSurtido()
              .optional()
              .describe(
                'Precio de surtido: lo que dice la remisión por cada una al surtir a otra sucursal, en pesos con IVA. No cambia el costo ni traslados ya creados. Si no lo mandas se conserva el que ya tenía; null lo quita',
              ),
            isPurchase: z.boolean().optional().describe('Es la unidad en que se compra'),
            isDefaultOut: z.boolean().optional().describe('Es la unidad de salida por defecto'),
          }),
        )
        .describe('Conjunto COMPLETO de presentaciones (una lista vacía las elimina todas)'),
      confirm: z.boolean().optional().describe('true para ejecutar; sin esto sólo devuelve el previo'),
    },
    async ({ venueId, rawMaterialId, presentations, confirm }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('inventory:update', venueId)
      const gate = await planGateMessage(venueId, 'INVENTORY_TRACKING', 'El control de inventario')
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      const rm = await prisma.rawMaterial.findFirst({ where: { id: rawMaterialId, venueId }, select: { name: true, unit: true } })
      if (!rm) return text({ ok: false, error: 'Insumo no encontrado en este venue.' })

      const actuales = await listPresentations(venueId, rawMaterialId)
      const describe = (list: { name: string; factorToBase: unknown; tareWeight?: unknown }[]) =>
        list.length === 0
          ? 'sin presentaciones'
          : list
              .map(
                p =>
                  `1 ${p.name} = ${Number(p.factorToBase)} ${rm.unit}${p.tareWeight != null ? ` (empaque vacío ${Number(p.tareWeight)})` : ''}`,
              )
              .join(' · ')
      // Aparte del texto y con su llave: el catálogo certificado la quita (`directory/redact.ts`) y dentro del texto se colaba.
      const precios = (list: { name: string; transferPrice?: unknown }[]) =>
        list
          .filter(p => p.transferPrice != null)
          .map(p => `1 ${p.name} se surte a $${Number(p.transferPrice).toFixed(2)}`)
          .join(' · ') || 'sin precios'

      const otro = cayoEnOtro([
        rm.unit,
        actuales.map(a => [a.name, String(a.factorToBase), String(a.tareWeight), String(a.transferPrice), a.isPurchase, a.isDefaultOut]),
      ])
      if (otro) return otro
      if (!confirm) {
        const no = await noSePuede(() => exigirPresentacionesValidas(rm.unit, presentations))
        if (no) return no
        // Sin empaque vacío o sin precio de surtido se conserva el guardado (como hace el guardado): el previo enseña ese.
        const nuevas = presentations.map(p => {
          const guardada = actuales.find(a => a.name === p.name.trim())
          return {
            ...p,
            tareWeight: p.tareWeight === undefined ? guardada?.tareWeight : p.tareWeight,
            transferPrice: p.transferPrice === undefined ? guardada?.transferPrice : p.transferPrice,
          }
        })
        return text({
          ok: false,
          requiresConfirmation: true,
          insumo: rm.name,
          preview: {
            actual: describe(actuales),
            nuevo: describe(nuevas),
            precioDeSurtido: { actual: precios(actuales), nuevo: precios(nuevas) },
          },
          aviso: 'Afecta cómo se valúan y convierten las compras futuras de este insumo. Vuelve a llamar con confirm:true para aplicar.',
        })
      }

      const saved = await setPresentations(venueId, rawMaterialId, presentations, scope.staffId)
      await auditMcpWrite(scope, {
        action: 'RAW_MATERIAL_PRESENTATIONS_UPDATED',
        entity: 'RawMaterial',
        entityId: rawMaterialId,
        venueId,
        data: {
          antes: describe(actuales),
          despues: describe(saved),
          precioDeSurtido: { antes: precios(actuales), despues: precios(saved) },
        },
      })
      return text({
        ok: true,
        insumo: rm.name,
        unidadBase: rm.unit,
        presentaciones: saved.map(p => ({
          nombre: p.name,
          equivaleAUnidadesBase: Number(p.factorToBase),
          empaqueVacio: p.tareWeight == null ? null : Number(p.tareWeight),
          precioDeSurtido: p.transferPrice == null ? null : Number(p.transferPrice),
        })),
      })
    },
  )
  server.tool(
    'stock_batches',
    'Lotes de un insumo en una sucursal a la que tengas acceso, del más viejo al más nuevo (el orden real en que se van a consumir: PEPS). Devuelve número de lote, cantidad inicial y remanente, costo unitario con el que entró, lo que vale hoy lo que queda (valeHoy), fecha de recepción, caducidad, estado (activo / agotado / caducado / retenido) y la orden de compra que lo trajo. Responde "¿qué lotes tengo?", "¿qué se me caduca primero?", "¿de qué compra vino este lote?". El insumo se busca por nombre; si coincide con varios, los devuelve para que seas específico.',
    {
      venueId: z.string().describe('Sucursal dueña del insumo (debe estar en tu alcance)'),
      material: z.string().min(1).describe('Nombre del insumo o parte de él'),
      estado: z
        .enum(['activo', 'agotado', 'caducado', 'retenido'])
        .optional()
        .describe('Filtra por estado del lote; sin esto devuelve todos'),
    },
    async ({ venueId, material, estado }) => {
      const where = guard.venueFilter(venueId)
      guard.requirePermission('inventory:read', venueId) // WHY: mirror the dashboard's inventory:read gate — per-batch costs are not free-for-all
      const gate = await planGateMessage(venueId, 'INVENTORY_TRACKING', 'El control de inventario')
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      const matches = await prisma.rawMaterial.findMany({
        where: { ...where, name: { contains: material, mode: 'insensitive' as const } },
        select: { id: true, name: true, unit: true },
        take: 10,
      })
      if (matches.length === 0) {
        return text({ ok: false, error: `No encontré un insumo que coincida con "${material}".` })
      }
      if (matches.length > 1) {
        return text({
          ok: false,
          ambiguous: true,
          error: `"${material}" coincide con varios insumos — sé más específico.`,
          matches: matches.map(m => m.name),
        })
      }

      const batches = await getBatchesForRawMaterial(venueId, matches[0].id, { status: estado ? BATCH_STATUS_BY_INPUT[estado] : undefined })
      return text({
        ok: true,
        insumo: matches[0].name,
        unidad: matches[0].unit,
        lotes: batches.map((b: any) => ({
          lote: b.batchNumber,
          id: b.id,
          cantidadInicial: Number(b.initialQuantity),
          remanente: Number(b.remainingQuantity),
          costoUnitario: Number(b.costPerUnit), // pesos, 1:1: con el que entró
          valeHoy: b.remainingValue == null ? null : Number(b.remainingValue), // lo que queda, con el costo ya corregido
          recibido: b.receivedDate,
          caduca: b.expirationDate ?? null,
          estado: BATCH_STATUS_LABEL[b.status as keyof typeof BATCH_STATUS_LABEL] ?? b.status,
          ordenDeCompra: b.purchaseOrderItem?.purchaseOrder?.orderNumber ?? null,
        })),
      })
    },
  )

  server.tool(
    'quarantine_batch',
    'Retiene un lote por un problema de calidad (almacén de cuarentena), o lo libera. Retener SACA el lote de la rotación PEPS y descuenta su remanente del disponible; liberar lo regresa, salvo que ya haya caducado. ALTO IMPACTO: mueve existencia real. Por DEFECTO sólo PREVISUALIZA; vuelve a llamar con confirm:true para aplicarlo. ESCRIBE — requiere inventory:adjust. El motivo es obligatorio: es lo que va a leer quien audite la decisión.',
    {
      venueId: z.string().describe('Sucursal dueña del lote (debe estar en tu alcance)'),
      batchId: z.string().min(1).describe('Id del lote (lo devuelve stock_batches)'),
      accion: z.enum(['retener', 'liberar']).describe("'retener' lo saca de circulación; 'liberar' lo regresa"),
      motivo: z.string().min(1).describe('Por qué se retiene o se libera (queda en la bitácora)'),
      confirm: z.boolean().optional().describe('Debe ser true para aplicar; sin esto sólo obtienes la previsualización'),
    },
    async ({ venueId, batchId, accion, motivo, confirm }) => {
      const where = guard.venueFilter(venueId)
      guard.requirePermission('inventory:adjust', venueId) // moving available stock is an adjustment, not a generic update
      const gate = await planGateMessage(venueId, 'INVENTORY_TRACKING', 'El control de inventario')
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      // Resolve against the in-scope venue BEFORE touching anything: a batchId from
      // another venue must not even show up in the preview.
      const batch = await prisma.stockBatch.findFirst({
        where: { ...where, id: batchId },
        select: {
          id: true,
          batchNumber: true,
          status: true,
          remainingQuantity: true,
          unit: true,
          rawMaterial: { select: { name: true, currentStock: true } },
        },
      })
      if (!batch) return text({ ok: false, error: 'No encontré ese lote en esa sucursal.' })

      const isQuarantine = accion === 'retener'
      if (isQuarantine && batch.status === 'QUARANTINED')
        return text({ ok: false, error: `El lote ${batch.batchNumber} ya está retenido.` })
      if (!isQuarantine && batch.status !== 'QUARANTINED')
        return text({ ok: false, error: `El lote ${batch.batchNumber} no está retenido.` })

      const zona = await zonaDe(venueId)
      const mueve = isQuarantine ? quarantineBatch : releaseBatchFromQuarantine
      const exacto = ({ estado, mueve, costo }: LoQueHaceConElLote) => [batch.status, estado, mueve, costo]
      try {
        // Corre completo y se deshace: si ya caducó o cuánto cubre de lo vendido sin existencia (D14) lo dice el mismo servicio.
        const va = (await ensayar<LoQueHaceConElLote>(terminar => mueve(venueId, batchId, motivo, scope.staffId, terminar)))!
        const otro = cayoEnOtro(exacto(va))
        if (otro) return otro
        const cual = `${batch.batchNumber} de «${batch.rawMaterial.name}»`
        if (!confirm) {
          return text({
            ok: false,
            requiresConfirmation: true,
            change: {
              ...{ insumo: batch.rawMaterial.name, lote: batch.batchNumber, label: 'Estado del lote' },
              ...{ from: BATCH_STATUS_LABEL[batch.status], to: BATCH_STATUS_LABEL[va.estado] },
            },
            message: [
              ...loQueHaceConElLote(cual, batch.status, va, batch.unit, zona, false, costoVisible(guard, venueId)),
              `Motivo: «${motivo}».`,
            ].join(' '),
          })
        }

        let hizo = va
        const soloLoVisto = soloSiEs(exacto(va), exacto)
        const result = await mueve(venueId, batchId, motivo, scope.staffId, h => {
          soloLoVisto(h)
          hizo = h
        })
        await auditMcpWrite(scope, {
          action: isQuarantine ? 'STOCK_BATCH_QUARANTINED' : 'STOCK_BATCH_RELEASED',
          entity: 'StockBatch',
          entityId: batchId,
          venueId,
          data: { lote: batch.batchNumber, insumo: batch.rawMaterial.name, motivo, remanente: hizo.leQueda },
        })
        // Al liberar, lo que de verdad quedó en el lote (D14: ya con la deuda pagada) y cuánto cubrió lo vendido sin existencia.
        const regreso = !isQuarantine && (result.status === 'ACTIVE' || result.status === 'DEPLETED')
        return text({
          ...{ ok: true, lote: batch.batchNumber, insumo: batch.rawMaterial.name },
          estado: BATCH_STATUS_LABEL[result.status as keyof typeof BATCH_STATUS_LABEL] ?? result.status,
          ...(regreso ? { disponible: Number(result.remainingQuantity), cubrioDeuda: hizo.cubre } : {}),
          message: ['Listo.', ...loQueHaceConElLote(cual, batch.status, hizo, batch.unit, zona, true, costoVisible(guard, venueId))].join(
            ' ',
          ),
        })
      } catch (err) {
        return text(porQueNo(err))
      }
    },
  )

  // ── Postings de inventario (fase 2): el "¿esta venta ya descontó?" consultable ──
  // Antes esa pregunta sólo se podía inferir leyendo logs. Cada venta pagada deja
  // un posting con su estado; este tool lo expone para soporte y conciliación.
  server.tool(
    'inventory_postings',
    'Estado de la DEDUCCIÓN de inventario de las ventas de un venue ("¿esta venta sí descontó del almacén?"). Cada venta pagada genera un posting: APPLIED = descontó completo · PARTIAL_FAILED = alguna línea falló (el sweeper la reintenta) · PENDING/APPLYING = en curso · SKIPPED = no aplicaba (venta sin productos rastreados, o vales que ya descontaron en su propia transacción; el motivo viene en skipReason). Sirve para responder "¿por qué el stock no bajó con esta venta?" y para detectar deducciones atoradas. Filtra por estado y rango de fechas; más recientes primero. PREMIUM (INVENTORY_TRACKING).',
    {
      venueId: z.string().describe('Venue cuyos postings leer (debe estar en tu alcance)'),
      status: z
        .enum(['PENDING', 'APPLYING', 'APPLIED', 'PARTIAL_FAILED', 'SKIPPED'])
        .optional()
        .describe('Sólo postings en este estado. PARTIAL_FAILED = deducciones que quedaron a medias. Omite para todos.'),
      orderId: z.string().optional().describe('Sólo el posting de esta orden'),
      limit: z.number().int().positive().max(200).optional().describe('Máximo de postings a devolver (default 50)'),
    },
    async ({ venueId, status, orderId, limit }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('inventory:read', venueId)
      const gate = await planGateMessage(venueId, 'INVENTORY_TRACKING', 'El control de inventario')
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      try {
        const postings = await prisma.inventoryPosting.findMany({
          where: { venueId, ...(status ? { status } : {}), ...(orderId ? { orderId } : {}) },
          include: {
            lines: { select: { effectKey: true, productId: true, status: true, expectedQuantityBase: true, reason: true } },
          },
          orderBy: { createdAt: 'desc' },
          take: limit ?? 50,
        })

        // `InventoryPosting.orderId` es escalar (sin relación de vuelta): el folio
        // se resuelve en UNA consulta extra para que la respuesta sea legible.
        const orderIds = postings.map(p => p.orderId).filter((id): id is string => !!id)
        const orders = orderIds.length
          ? await prisma.order.findMany({ where: { id: { in: orderIds }, venueId }, select: { id: true, orderNumber: true } })
          : []
        const folioById = new Map(orders.map(o => [o.id, o.orderNumber]))

        return text({
          ok: true,
          total: postings.length,
          postings: postings.map(p => ({
            id: p.id,
            orderId: p.orderId,
            orderNumber: p.orderId ? (folioById.get(p.orderId) ?? null) : null,
            status: p.status,
            skipReason: p.skipReason,
            attempts: p.attempts,
            lastError: p.lastError,
            appliedAt: p.appliedAt,
            createdAt: p.createdAt,
            lines: p.lines.map(l => ({
              productId: l.productId,
              status: l.status,
              // Cantidad en unidad base: piezas, o kilos en venta por peso.
              expected: Number(l.expectedQuantityBase),
              reason: l.reason,
            })),
          })),
        })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )
}
