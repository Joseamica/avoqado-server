import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import prisma from '@/utils/prismaClient'
import type { McpScope } from '../scope'
import { createGuard } from '../guard'
import { personSearchWhere } from '../personSearch'
import { exigirRenglonesAnulables } from '@/services/tpv/order.tpv.service'
import { noSePuede, text } from '../respond'
import { auditMcpWrite, mcpProvenance } from '../audit'
import { TableStatus } from '@prisma/client'
import AppError from '@/errors/AppError'
import { ORDER_LOCK_WAIT_BUDGET } from '@/services/shared/paymentShiftClaim'
import { moveOrderToTable, assignOrderWaiter, setTableStatusInTransaction } from '@/services/tpv/table.tpv.service'
import { compWholeOrder } from '@/services/mobile/comp-item.mobile.service'
import {
  LO_DE_LA_CITA_NO_SE_CANCELA,
  PROMOCION_NO_SE_ANULA_SUELTA,
  VOID_ITEM_PROMOTION,
  VOID_ITEM_RESERVED,
  voidOrderItem,
} from '@/services/mobile/void-item.mobile.service'
import { esLlaveDeRonda } from '@/services/mobile/llaveDeRonda'
import { isTableOwnershipEnforced, staffCanManageAllTables } from '@/middlewares/checkTableOwnership.middleware'
import { requireWriteScopeAlways } from '../requireWriteScopeAlways'
import { planGateMessage } from '../planGate'
import { updateOrderDetails, splitOrderItems, splitOrderBySeat, mergeOrders } from '@/services/mobile/order.mobile.service'
import { permisoDeUnir } from '@/services/mobile/separarCuenta/unirPartes'
// Módulo LIGERO (sólo Prisma): el `.service` arrastra sockets y candados que el MCP no necesita para leer.
import { getFloorPlan } from '@/services/dashboard/floorPlan/floorPlan.read'
import { getTableTimeColors, setTableTimeColors } from '@/services/dashboard/floorPlan/tableTimeColors.service'

const STATUS_MAP: Record<string, TableStatus> = {
  available: TableStatus.AVAILABLE,
  occupied: TableStatus.OCCUPIED,
  reserved: TableStatus.RESERVED,
  cleaning: TableStatus.CLEANING,
}

const LIVE_CHECK_EXCLUDED = ['COMPLETED', 'CANCELLED', 'DELETED'] as const

/**
 * El rechazo de unir dos cuentas. Diseño §C.6: `code`/`details` aditivos — p. ej. `ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE` con el
 * `requestId` del cobro de terminal vivo sobre la cuenta origen, o `SEPARACION_CAMBIO` — para que el agente no lo confunda con otro.
 */
function rechazoAlUnir(err: unknown) {
  const dominio = err instanceof AppError ? err : null
  return text({
    ok: false,
    error: (err as Error).message,
    ...(dominio?.code ? { code: dominio.code } : {}),
    ...(dominio && dominio.details !== undefined ? { details: dominio.details } : {}),
  })
}

export function registerTableTools(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)

  server.tool(
    'tables_status',
    'Live table/floor status for a venue you can access: every table with its number, area/section, capacity, status (available/occupied/reserved/cleaning) and — when occupied — the live order on it (order number, total, paid, remaining balance, payment status, opened-at). Plus a count by status. Answers "¿qué mesas tengo ocupadas / libres ahorita? ¿cuánto lleva la mesa 12?". Pass venueId; optionally filter by area. (Dine-in venues; appointment/retail venues may simply have no tables.)',
    {
      venueId: z.string().describe('Venue whose tables to read (must be in your scope)'),
      area: z.string().optional().describe('Filter to one area/section by name (partial, case-insensitive)'),
      includeInactive: z.boolean().optional().describe('Include inactive/archived tables (default: only active)'),
    },
    async ({ venueId, area, includeInactive }) => {
      const base = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      const rows = await prisma.table.findMany({
        where: {
          ...base,
          // An archived table still holding a live check stays listed (a device offline with the old floor plan opened it there);
          // otherwise that check would be invisible here while the POS shows it. Same set as `/tables`.
          ...(includeInactive ? {} : { OR: [{ active: true }, { orders: { some: { status: { notIn: [...LIVE_CHECK_EXCLUDED] } } } }] }),
          ...(area ? { area: { name: { contains: area, mode: 'insensitive' as const } } } : {}),
        },
        select: {
          id: true,
          number: true,
          capacity: true,
          status: true,
          active: true,
          isTabSlot: true,
          area: { select: { name: true } },
          currentOrder: {
            select: { orderNumber: true, total: true, paidAmount: true, remainingBalance: true, paymentStatus: true, createdAt: true },
          },
          // 🔴 The LIVE checks decide occupancy — `Table.status` alone does not.
          //
          // `status` is a denormalized column that drifts from reality: the shared
          // table-release step only frees a table when `Table.currentOrderId` equals
          // the order being closed, which an order created by SPLIT_ORDER never
          // satisfies (`currentOrderId` is never set for split children). So a table
          // can sit at OCCUPIED with zero open checks — forever. Seen on a real
          // device, twice.
          //
          // avoqado-android, avoqado-ios and avoqado-tpv all already derive
          // free/occupied from the open checks for exactly this reason, so none of
          // them shows the phantom. This tool was the only consumer still trusting
          // the raw column — meaning an owner asking the assistant "¿cuántas mesas
          // tengo ocupadas?" got an inflated count with no way to tell it was wrong.
          orders: {
            where: { status: { notIn: [...LIVE_CHECK_EXCLUDED] } },
            select: { id: true },
          },
        },
        orderBy: { number: 'asc' },
      })
      // Fichas de barra (cuentas con nombre, «+ Abrir cuenta»): no son mesas. Sus cuentas vivas se cuentan aparte.
      const tables = rows.filter(t => !t.isTabSlot)
      const cuentasSinMesa = rows.reduce((n, t) => n + (t.isTabSlot ? t.orders.length : 0), 0)

      /**
       * Occupancy mirrored from the clients, by exact rule: a live check is the only
       * truth about occupancy; `status` still rules for RESERVED and CLEANING, which
       * are legitimate states without a check.
       */
      const effectiveStatus = (t: (typeof rows)[number]): string => {
        if (t.status === 'RESERVED' || t.status === 'CLEANING') return t.status
        const hasOpenCheck = t.orders.length > 0 || t.currentOrder !== null
        return hasOpenCheck ? 'OCCUPIED' : 'AVAILABLE'
      }

      const byStatus: Record<string, number> = {}
      for (const t of tables) {
        const s = effectiveStatus(t)
        byStatus[s] = (byStatus[s] ?? 0) + 1
      }

      // Propiedad de mesa (PRO): con el switch encendido, solo el mesero dueño
      // modifica/cierra sus mesas desde el POS (override: 'tables:manage-all').
      const settings = await prisma.venueSettings.findUnique({
        where: { venueId },
        select: { enforceTableOwnership: true },
      })

      return text({
        venueId,
        total: tables.length,
        enforceTableOwnership: settings?.enforceTableOwnership === true,
        byStatus, // { AVAILABLE: n, OCCUPIED: n, RESERVED: n, CLEANING: n }
        // Cuentas abiertas con nombre en la barra, sin mesa. No tienen área: con el filtro `area` no se cuentan y el campo no va.
        ...(area ? {} : { cuentasSinMesa }),
        tables: tables.map(t => ({
          number: t.number,
          area: t.area?.name ?? null,
          capacity: t.capacity,
          status: effectiveStatus(t),
          // Kept so a drifted row is diagnosable instead of silently corrected: when
          // this differs from `status`, the denormalized column is stale for that table.
          storedStatus: t.status,
          ...(t.active === false ? { archived: true } : {}),
          order: t.currentOrder
            ? {
                orderNumber: t.currentOrder.orderNumber,
                total: Number(t.currentOrder.total),
                paid: Number(t.currentOrder.paidAmount),
                balance: Number(t.currentOrder.remainingBalance),
                paymentStatus: t.currentOrder.paymentStatus,
                openedAt: t.currentOrder.createdAt.toISOString(),
              }
            : null,
        })),
      })
    },
  )

  server.tool(
    'list_areas',
    'The areas / sections of a venue you can access (e.g. Terraza, Barra, Salón): each with its description and how many tables it has. Answers "¿qué áreas / secciones tengo?". Pass venueId. (For live occupancy use tables_status.)',
    {
      venueId: z.string().describe('Venue whose areas to list (must be in your scope)'),
    },
    async ({ venueId }) => {
      const where = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      const areas = await prisma.area.findMany({
        where,
        select: { name: true, description: true, _count: { select: { tables: true } } },
        orderBy: { name: 'asc' },
      })
      return text({
        venueId,
        count: areas.length,
        areas: areas.map(a => ({ name: a.name, description: a.description, tables: a._count.tables })),
      })
    },
  )

  server.tool(
    'floor_plan',
    'The floor plan (plano del salón) of a venue you can access, area by area: each area with its shape (wide, square or tall), its tables (number, seats, shape, size — «automático» or «A × B cuadros» of the area grid — and whether it is placed on the plan) and how many walls, bars, service areas (kitchen, bathroom…), doors and labels it has, plus the tables not placed yet. Answers "¿cómo está acomodado mi salón?" or "¿qué mesas no están en el plano?". Pass venueId. Also returns tableTimeColors (enabled, orangeMinutes, redMinutes, revision): the minutes after which an open table turns orange and red. The plan is edited in the web dashboard (Configuración → Mesas y plano). For live occupancy use tables_status.',
    { venueId: z.string().describe('Venue whose floor plan to read (must be in your scope)') },
    async ({ venueId }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('tables:read', venueId, 'read')
      const [plan, tableTimeColors] = await Promise.all([getFloorPlan(venueId), getTableTimeColors(venueId)])
      const SHAPE = { WIDE: 'ancha', SQUARE: 'cuadrada', TALL: 'larga' } as const
      const TABLE_SHAPE = { SQUARE: 'cuadrada', ROUND: 'redonda', RECTANGLE: 'larga' } as const
      // La cuadrícula de cada forma de área (la del editor, `gridOf` del dashboard): el tamaño propio se guarda 0–1 de ella.
      const GRID = { WIDE: [40, 25], SQUARE: [40, 40], TALL: [25, 40] } as const
      /**
       * `customSizeCells`: LA conversión de 0–1 a cuadros, idéntica en el dashboard, Android e iOS (no hay librería
       * compartida entre repos: se copia por valor). floor(x + 0.5), de 2 al lado de su eje; redonda y cuadrada, el menor.
       */
      const customSizeCells = (
        shape: string,
        width: number | null | undefined,
        height: number | null | undefined,
        cols: number,
        rows: number,
      ) => {
        if (width == null || height == null) return null
        const w = Math.min(Math.max(Math.floor(width * cols + 0.5), 2), cols)
        const h = Math.min(Math.max(Math.floor(height * rows + 0.5), 2), rows)
        const side = Math.min(w, h)
        return shape === 'RECTANGLE' ? { w, h } : { w: side, h: side }
      }
      const sizeOf = (t: { shape: string; width: number | null; height: number | null }, floorShape: keyof typeof GRID) => {
        const [cols, rows] = GRID[floorShape]
        const c = customSizeCells(t.shape, t.width, t.height, cols, rows)
        return c ? `${c.w} × ${c.h} cuadros` : 'automático'
      }
      const areaIds = new Set(plan.areas.map(a => a.id))
      // Acomodada = tiene las DOS coordenadas. La misma regla decide «placed» y «unplacedTables».
      const isPlaced = (t: { positionX: number | null; positionY: number | null }) => t.positionX !== null && t.positionY !== null
      const areas = plan.areas.map(a => {
        const tables = plan.tables.filter(t => t.areaId === a.id)
        const els = plan.elements.filter(e => e.areaId === a.id)
        const count = (type: string) => els.filter(e => e.type === type).length
        return {
          name: a.name,
          shape: SHAPE[a.floorShape ?? 'WIDE'],
          // capacity 0 = «sin dato»: no suma lugares.
          seats: tables.reduce((sum, t) => sum + (t.capacity > 0 ? t.capacity : 0), 0),
          tables: tables.map(t => ({
            number: t.number,
            seats: t.capacity > 0 ? t.capacity : null,
            shape: TABLE_SHAPE[t.shape],
            placed: isPlaced(t),
            size: sizeOf(t, a.floorShape ?? 'WIDE'),
          })),
          walls: count('WALL'),
          bars: count('BAR_COUNTER'),
          // Textos sin espacios de más: la PAX vieja los guardaba tal cual (el editor ya los recorta al publicar).
          serviceAreas: els.filter(e => e.type === 'SERVICE_AREA').map(e => e.label?.trim() || 'Área de servicio'),
          doors: count('DOOR'),
          labels: els.flatMap(e => {
            const label = e.type === 'LABEL' ? e.label?.trim() : undefined
            return label ? [label] : []
          }),
        }
      })
      const unplacedTables = plan.tables.filter(t => !t.areaId || !areaIds.has(t.areaId) || !isPlaced(t)).map(t => t.number)
      return text({
        venueId,
        areaCount: areas.length,
        tableCount: plan.tables.length,
        areas,
        unplacedTables,
        // Colores de mesa por tiempo; su `revision` es la que hay que devolver a set_table_time_colors.
        tableTimeColors,
        ...(plan.overLimit ? { note: 'El plano pasa los límites del editor; se muestran los primeros elementos.' } : {}),
      })
    },
  )

  server.tool(
    'set_table_time_colors',
    'Set the table time colors of a venue you can access: whether open tables turn orange and red with the time their check has been open, and after how many minutes each (orange 1–720, red greater than orange and at most 1440). Send ALL four values together, with the `revision` that floor_plan returned in tableTimeColors; if someone changed the colors since, nothing is saved and you must read floor_plan again. This WRITES — it changes what every POS shows; requires tables:configure. Pass venueId + enabled + orangeMinutes + redMinutes + revision.',
    {
      venueId: z.string().describe('Venue whose colors to change (must be in your scope)'),
      enabled: z.boolean().describe('true = open tables change color with time; false = they never do'),
      orangeMinutes: z.number().describe('Minutes open before the table turns orange (whole number, 1–720)'),
      redMinutes: z.number().describe('Minutes open before the table turns red (whole number, greater than orangeMinutes, at most 1440)'),
      revision: z.number().describe('The `revision` from floor_plan → tableTimeColors, exactly as read there'),
    },
    async ({ venueId, enabled, orangeMinutes, redMinutes, revision }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('tables:configure', venueId) // write gate (same name as the dashboard route)
      try {
        // El servicio es el único escritor y deja UNA fila en ActivityLog con el autor y la procedencia MCP (sin auditMcpWrite).
        const tableTimeColors = await setTableTimeColors(
          venueId,
          { enabled, orangeMinutes, redMinutes, revision },
          scope.staffId,
          await mcpProvenance(scope),
        )
        return text({ ok: true, tableTimeColors })
      } catch (err) {
        if (err instanceof AppError && err.statusCode === 409) {
          return text({ ok: false, error: 'Alguien más cambió los colores; vuelve a leer el plano' })
        }
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  server.tool(
    'set_table_status',
    'Set the status of a table in a venue you can access, found by its number: available, occupied, reserved or cleaning. Safety: a table with a live (open) order CANNOT be marked available — close/pay that order first. This WRITES — it changes the floor; requires tables:update. Pass venueId + table number + the new status.',
    {
      venueId: z.string().describe('Venue that owns the table (must be in your scope)'),
      number: z.string().min(1).describe('Table number, e.g. "12"'),
      status: z.enum(['available', 'occupied', 'reserved', 'cleaning']).describe('New status for the table'),
    },
    async ({ venueId, number, status }) => {
      const where = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('tables:update', venueId) // write gate (per-venue role)
      const table = await prisma.table.findFirst({
        where: { ...where, number, active: true },
        select: { id: true, number: true, status: true, currentOrderId: true },
      })
      if (!table) return text({ ok: false, error: `No encontré la mesa "${number}" activa en este local.` })

      const target = STATUS_MAP[status]
      try {
        const updated = await prisma.$transaction(tx => setTableStatusInTransaction(tx, venueId, table.id, target), ORDER_LOCK_WAIT_BUDGET)
        await auditMcpWrite(scope, {
          action: 'TABLE_STATUS_SET',
          entity: 'Table',
          entityId: table.id,
          venueId,
          data: { number: updated.number, from: table.status, to: updated.status },
        })
        return text({ ok: true, table: { number: updated.number, status: updated.status } })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  server.tool(
    'move_table_check',
    'TABLE_SERVICE: move the OPEN check (cuenta) from one table to another in a venue you can access. The order keeps its items/courses; the source table is released and the target becomes occupied. Fails if the target is occupied/reserved or the order is already paid. This WRITES; requires tables:update. Pass venueId + source table number + target table number.',
    {
      venueId: z.string().describe('Venue that owns both tables (must be in your scope)'),
      fromNumber: z.string().min(1).describe('Table number the check is on now, e.g. "8"'),
      toNumber: z.string().min(1).describe('Destination table number, e.g. "12"'),
    },
    async ({ venueId, fromNumber, toNumber }) => {
      const where = guard.venueFilter(venueId)
      // Espejo EXACTO de la ruta HTTP: mover la cuenta es un acto de SALA y migró a
      // `tables:update` (auditoría de permisos de piso, "Forma B"). Con `orders:update`
      // el MCP sería el atajo que la ruta ya no da.
      guard.requirePermission('tables:update', venueId)
      const source = await prisma.table.findFirst({
        where: { ...where, number: fromNumber, active: true },
        select: { id: true, number: true, currentOrderId: true },
      })
      if (!source) return text({ ok: false, error: `No encontré la mesa "${fromNumber}" activa en este local.` })
      if (!source.currentOrderId) return text({ ok: false, error: `La mesa ${fromNumber} no tiene cuenta abierta.` })
      const target = await prisma.table.findFirst({
        where: { ...where, number: toNumber, active: true },
        select: { id: true },
      })
      if (!target) return text({ ok: false, error: `No encontré la mesa "${toNumber}" activa en este local.` })

      try {
        await moveOrderToTable(venueId, source.currentOrderId, target.id)
        await auditMcpWrite(scope, {
          action: 'TABLE_CHECK_MOVED',
          entity: 'Order',
          entityId: source.currentOrderId,
          venueId,
          data: { from: fromNumber, to: toNumber },
        })
        return text({ ok: true, moved: { orderId: source.currentOrderId, from: fromNumber, to: toNumber } })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  server.tool(
    'assign_table_check',
    'TABLE_SERVICE: reassign the OPEN check (cuenta) of a table to another waiter/staff member. Sales attribution (tips, corte) follows the new waiter. This WRITES; requires orders:update. Pass venueId + table number + the staff member (id, or a name to search).',
    {
      venueId: z.string().describe('Venue that owns the table (must be in your scope)'),
      number: z.string().min(1).describe('Table number whose check to reassign, e.g. "8"'),
      staff: z.string().min(1).describe('Staff id, or a name fragment to search among the venue staff'),
    },
    async ({ venueId, number, staff }) => {
      const where = guard.venueFilter(venueId)
      guard.requirePermission('orders:update', venueId)
      const table = await prisma.table.findFirst({
        where: { ...where, number, active: true },
        select: { id: true, currentOrderId: true },
      })
      if (!table) return text({ ok: false, error: `No encontré la mesa "${number}" activa en este local.` })
      if (!table.currentOrderId) return text({ ok: false, error: `La mesa ${number} no tiene cuenta abierta.` })

      // Resolve staff: exact id first, then name search within the venue.
      let staffId = staff
      const byId = await prisma.staffVenue.findFirst({ where: { venueId, staffId: staff }, select: { staffId: true } })
      if (!byId) {
        const matches = await prisma.staffVenue.findMany({
          where: {
            venueId,
            staff: {
              ...personSearchWhere(staff),
            },
          },
          select: { staffId: true, staff: { select: { firstName: true, lastName: true } } },
          take: 5,
        })
        if (matches.length === 0) return text({ ok: false, error: `No encontré personal "${staff}" en este local.` })
        if (matches.length > 1) {
          return text({
            ok: false,
            error: 'Hay varias coincidencias — especifica mejor.',
            matches: matches.map(m => ({ id: m.staffId, name: `${m.staff.firstName} ${m.staff.lastName}` })),
          })
        }
        staffId = matches[0].staffId
      }

      try {
        const result = await assignOrderWaiter(venueId, table.currentOrderId, staffId)
        await auditMcpWrite(scope, {
          action: 'TABLE_CHECK_ASSIGNED',
          entity: 'Order',
          entityId: table.currentOrderId,
          venueId,
          data: { table: number, staffId, staffName: result.staffName },
        })
        return text({ ok: true, assigned: { table: number, waiter: result.staffName } })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  server.tool(
    'comp_table_check',
    'TABLE_SERVICE: comp the ENTIRE open check of a table ("Cortesía en la cuenta") — every line stays visible but stops costing money; totals recompute. Blocked once the order is paid/partially paid. This WRITES money; requires orders:comp. Pass venueId + table number + reason.',
    {
      venueId: z.string().describe('Venue that owns the table (must be in your scope)'),
      number: z.string().min(1).describe('Table number whose check to comp, e.g. "8"'),
      reason: z.string().min(1).describe('Reason for the comp (e.g. "Reclamo del cliente")'),
    },
    async ({ venueId, number, reason }) => {
      const where = guard.venueFilter(venueId)
      guard.requirePermission('orders:comp', venueId)
      const table = await prisma.table.findFirst({
        where: { ...where, number, active: true },
        select: { id: true, currentOrderId: true },
      })
      if (!table) return text({ ok: false, error: `No encontré la mesa "${number}" activa en este local.` })
      if (!table.currentOrderId) return text({ ok: false, error: `La mesa ${number} no tiene cuenta abierta.` })
      try {
        const result = await compWholeOrder({ venueId, orderId: table.currentOrderId, reason, staffId: scope.staffId })
        await auditMcpWrite(scope, {
          action: 'TABLE_CHECK_COMPED',
          entity: 'Order',
          entityId: table.currentOrderId,
          venueId,
          data: { table: number, reason, items: result.itemsComped, amount: result.compedAmount },
        })
        return text({ ok: true, comped: { table: number, items: result.itemsComped, amount: result.compedAmount } })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  server.tool(
    'void_table_check_item',
    'TABLE_SERVICE: «Anular producto» — quita UN producto de la cuenta abierta de una mesa, aunque ya se haya mandado a cocina (el cliente cambió de parecer, se capturó mal). También quita lo que se AGREGÓ por error a la cuenta de una cita (sin mesa, folio RES-…): pasa `folio` en vez de `number`; lo reservado no sale por aquí, el anticipo pagado en línea no lo impide y un pago hecho en la caja sí. El producto sale de la cuenta y el total se recalcula; no se cobra ni descuenta inventario. Pide el motivo, que queda en la bitácora. No se puede si la cuenta ya tiene pagos, con el único producto de la cuenta (eso es anular la cuenta completa, desde el POS) ni con una pieza de una promoción. Con la regla de dueño de mesa, sólo su mesero o quien administra todas las mesas. Para regalarlo en vez de quitarlo es una cortesía. Sin confirm:true sólo muestra qué se anularía; la confirmación anula exactamente el renglón que mostró. This WRITES money; requires orders:void. Pass venueId + table number (or the appointment check folio) + the product (its line id, or part of its name) + reason.',
    {
      venueId: z.string().describe('Venue that owns the table (must be in your scope)'),
      number: z.string().min(1).optional().describe('Table number whose check has the product, e.g. "8"'),
      folio: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe('Instead of number: folio of the check opened by an appointment arrival, e.g. "RES-12345678"'),
      item: z.string().min(1).describe('Line id of the product on the check, or part of its name (e.g. "agua de pepino")'),
      reason: z.string().trim().min(1).max(120).describe('Reason (e.g. "El cliente cambió de parecer", "Error de entrada")'),
      confirm: z.boolean().optional().describe('true to void it for real, only after the user authorized it'),
      resolvedOrderItemId: z.string().optional().describe('The line the preview showed; the confirmation fills it, never invent it'),
      expectedVersion: z.number().int().optional().describe('The check version the preview showed; the confirmation fills it'),
    },
    async ({ venueId, number, folio, item, reason, confirm, resolvedOrderItemId, expectedVersion }) => {
      const where = guard.venueFilter(venueId)
      guard.requirePermission('orders:void', venueId)
      requireWriteScopeAlways(scope, 'orders:void', 'quita un producto de la cuenta de una mesa')
      // El mismo candado de plan que la ruta del POS (Codex r2 #5).
      const gate = await planGateMessage(venueId, 'TABLE_SERVICE', 'El servicio de mesas')
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      if (!number === !folio) return text({ ok: false, error: 'Dime la mesa o el folio de la cuenta de la cita (sólo uno).' })
      const select = {
        id: true,
        version: true,
        paymentStatus: true,
        servedById: true,
        servedBy: { select: { firstName: true, lastName: true } },
      } as const
      const lugar = folio ? `la cuenta ${folio}` : `la mesa ${number}`
      let cuenta
      if (folio) {
        // El folio no es único y el panel lo puede editar (Codex D4 r1): con dos abiertas iguales no se adivina.
        const abiertas = await prisma.order.findMany({
          where: {
            ...where,
            orderNumber: { equals: folio, mode: 'insensitive' },
            source: 'TPV',
            reservationId: { not: null },
            tableId: null,
            status: { notIn: [...LIVE_CHECK_EXCLUDED] },
          },
          select,
          take: 2,
        })
        if (abiertas.length > 1)
          return text({ ok: false, error: `Hay más de una cuenta abierta con el folio ${folio}: hazlo desde el POS.` })
        if (abiertas.length === 0) return text({ ok: false, error: `No encontré una cuenta de cita abierta con el folio ${folio}.` })
        cuenta = abiertas[0]
      } else {
        const table = await prisma.table.findFirst({
          where: { ...where, number, active: true },
          select: { id: true, currentOrderId: true },
        })
        if (!table) return text({ ok: false, error: `No encontré la mesa "${number}" activa en este local.` })
        if (!table.currentOrderId) return text({ ok: false, error: `La mesa ${number} no tiene cuenta abierta.` })
        cuenta = await prisma.order.findFirst({ where: { id: table.currentOrderId, venueId }, select })
        if (!cuenta) return text({ ok: false, error: `La mesa ${number} no tiene cuenta abierta.` })
      }
      const orderId = cuenta.id
      // Dueño de la mesa, como la ruta del POS (`checkTableOwnership`; Codex r1 #3). La cuenta de una cita no tiene mesa: ahí tampoco.
      if (!folio && (await isTableOwnershipEnforced(venueId))) {
        if (cuenta.servedById && cuenta.servedById !== scope.staffId && !(await staffCanManageAllTables(scope.staffId, venueId))) {
          const dueno = cuenta.servedBy ? `${cuenta.servedBy.firstName} ${cuenta.servedBy.lastName}`.trim() : 'otro mesero'
          return text({
            ok: false,
            error: `La mesa ${number} es de ${dueno}: sólo su mesero o quien administra todas las mesas anula sus productos.`,
          })
        }
      }
      const lineas = await prisma.orderItem.findMany({
        where: { orderId },
        select: {
          id: true,
          productName: true,
          quantity: true,
          total: true,
          sentToKitchenAt: true,
          isCortesia: true,
          orderPromotionId: true,
          externalId: true,
        },
        orderBy: { createdAt: 'asc' },
        take: 200, // una cuenta de mesa no llega ni cerca; es el techo del listado
      })
      // Al confirmar se anula EXACTAMENTE el renglón que mostró la vista previa (Codex r1 #5): nunca se vuelve a buscar por nombre,
      // o una cuenta nueva en la misma mesa con otro «agua de pepino» se anularía con la aprobación dada sobre la anterior.
      if (confirm) {
        const vista = resolvedOrderItemId ? lineas.find(l => l.id === resolvedOrderItemId) : undefined
        if (!vista) return text({ ok: false, error: 'La cuenta cambió desde la vista previa: vuelve a pedirla.' })
      }
      const buscado = item.trim().toLowerCase()
      const porId = lineas.filter(l => l.id === (confirm ? resolvedOrderItemId : item.trim()))
      const candidatas = porId.length > 0 || confirm ? porId : lineas.filter(l => (l.productName ?? '').toLowerCase().includes(buscado))
      const ver = (l: (typeof lineas)[number]) => ({
        id: l.id,
        producto: l.productName,
        cantidad: l.quantity,
        importe: Number(l.total),
        enviadoACocina: l.sentToKitchenAt != null,
        ...(l.isCortesia ? { cortesia: true } : {}),
      })
      if (candidatas.length === 0) {
        return text({
          ok: false,
          error: `No encontré "${item}" en ${folio ? lugar : `la cuenta de ${lugar}`}.`,
          productos: lineas.map(ver),
        })
      }
      if (candidatas.length > 1) {
        return text({
          ok: false,
          ambiguous: true,
          error: 'Hay varios productos así en la cuenta: elige uno por su id.',
          productos: candidatas.map(ver),
        })
      }
      const linea = candidatas[0]
      if (linea.orderPromotionId) return text({ ok: false, error: PROMOCION_NO_SE_ANULA_SUELTA, code: VOID_ITEM_PROMOTION })
      if (folio && !esLlaveDeRonda(linea.externalId))
        return text({ ok: false, error: LO_DE_LA_CITA_NO_SE_CANCELA, code: VOID_ITEM_RESERVED })
      if (!confirm) {
        const no = await noSePuede(() =>
          exigirRenglonesAnulables(
            { paymentStatus: cuenta.paymentStatus, items: lineas },
            { itemIds: [linea.id], soloSinCobros: !folio, sinCancelarLaCuenta: true },
          ),
        )
        if (no) return no
        return text({
          ok: false,
          requiresConfirmation: true,
          resolvedOrderItemId: linea.id,
          // La confirmación anula sobre la cuenta tal como se VIO (Codex r2 #4): si otra caja la cambió (p. ej. regaló ese mismo
          // renglón), el SERVIDOR contesta que cambió y hay que pedir otra vista previa.
          expectedVersion: cuenta.version,
          preview: {
            ...(folio ? { cuenta: folio } : { mesa: number }),
            producto: ver(linea),
            motivo: reason,
            efecto: folio
              ? 'El producto sale de la cuenta de la cita y el total se recalcula. El anticipo pagado en línea no lo impide; si la caja ya le cobró una parte, no se anula y se dice por qué.'
              : 'El producto sale de la cuenta y el total se recalcula (con sus descuentos, IVA y cargos). Si la cuenta ya tiene pagos o es su único producto, no se anula y se dice por qué.',
          },
          mensaje: 'Vuelve a llamar con confirm:true para anularlo.',
        })
      }
      try {
        const result = await voidOrderItem({
          venueId,
          orderId,
          itemId: linea.id,
          reason,
          actorId: scope.staffId,
          ...(expectedVersion != null ? { expectedVersion } : {}),
        })
        await auditMcpWrite(scope, {
          action: 'TABLE_CHECK_ITEM_VOIDED',
          entity: 'Order',
          entityId: orderId,
          venueId,
          data: {
            ...(folio ? { folio } : { table: number }),
            itemId: linea.id,
            product: linea.productName,
            amount: Number(linea.total),
            reason,
          },
        })
        return text({
          ok: true,
          anulado: { ...(folio ? { cuenta: folio } : { mesa: number }), producto: linea.productName, nuevoTotal: result.total },
        })
      } catch (err) {
        // Sólo el 409 de VERSIÓN (sin código, o `VERSION_CONFLICT`) es «la cuenta cambió». Los 409 con su propio código (un cobro
        // en curso en la terminal, vales) traen el motivo verdadero y la salida: pedir otra vista previa no sirve (Codex r3 #3).
        if (err instanceof AppError && err.statusCode === 409 && (!err.code || err.code === 'VERSION_CONFLICT')) {
          return text({ ok: false, error: 'La cuenta cambió desde la vista previa: vuelve a pedirla.', code: 'ORDER_CHANGED' })
        }
        if (err instanceof AppError) return text({ ok: false, error: err.message, ...(err.code ? { code: err.code } : {}) })
        throw err
      }
    },
  )

  server.tool(
    'set_table_check_details',
    "TABLE_SERVICE: update the open check's metadata on a table — display name (nombre), notes (notas), covers (comensales) and/or attached customer. Name and notes never touch money. Covers can add or remove the automatic service charge that the venue applies from a minimum number of covers. Changing or detaching the customer removes the discounts that belonged only to the previous customer (her referral reward, a coupon assigned to her and applied without its code, points or stamp rewards she redeemed, which go back to her) and, whoever was there before, a coupon that is only for a customer group the new customer is not in, so the check total can go UP; `removedDiscountsCount` says how many were removed, counting each name once. When covers or the customer change, the response carries `checkTotal` (pesos) after the change; tell the user. If the check already received a payment and carries one of those, the change is rejected with the reason. Items already sent also follow the customer: the automatic discounts of the customer's group are put on them, or taken off when the customer leaves, so the total can go down or up. `details.sentItemsKept` means the customer changed but those items stayed as they were, because the check already has a payment (PAYMENT) or a terminal is charging it (TERMINAL_CHARGE). This WRITES; requires orders:update. Pass venueId + table number + any of the fields.",
    {
      venueId: z.string().describe('Venue that owns the table (must be in your scope)'),
      number: z.string().min(1).describe('Table number whose check to update, e.g. "8"'),
      name: z.string().optional().describe('Check display name; empty string clears it'),
      notes: z.string().optional().describe('Check notes (alergias, ocasión...); empty string clears'),
      covers: z.number().int().min(1).max(200).optional().describe('Comensales'),
      customerId: z.string().optional().describe('Customer id to attach; empty string detaches'),
    },
    async ({ venueId, number, name, notes, covers, customerId }) => {
      const where = guard.venueFilter(venueId)
      guard.requirePermission('orders:update', venueId)
      const table = await prisma.table.findFirst({
        where: { ...where, number, active: true },
        select: { id: true, currentOrderId: true },
      })
      if (!table) return text({ ok: false, error: `No encontré la mesa "${number}" activa en este local.` })
      if (!table.currentOrderId) return text({ ok: false, error: `La mesa ${number} no tiene cuenta abierta.` })
      try {
        // 🔴 R4-2 (ronda 4 post-QA de sellos tardíos; decisión «A»): en una venta COBRADA, cambiar el cliente exige
        // `payments:create`; el servicio lo decide bajo el candado de la venta (sin el permiso ⇒ 403, `ok: false` abajo).
        const opciones =
          customerId !== undefined
            ? {
                puedeCambiarClienteEnVentaCobrada: guard.tienePermiso('payments:create', venueId),
                customerAttribution: guard.customerAttributionActor(venueId),
              }
            : {}
        const guardado = await updateOrderDetails(venueId, table.currentOrderId, { name, notes, covers, customerId }, opciones)
        // hz:d8f737a3:D3 (Codex r9): el nombre de un premio de referidos lleva el nombre de la clienta; una conexión de sólo escritura no
        // lo lee. El MCP dice CUÁNTOS descuentos se quitaron, nunca cuáles (ni en la respuesta ni en la bitácora).
        const { removedDiscounts, ...result } = guardado as typeof guardado & { removedDiscounts?: Array<{ name: string }> }
        const quitados = removedDiscounts?.length ? { removedDiscountsCount: removedDiscounts.length } : {}
        await auditMcpWrite(scope, {
          action: 'TABLE_CHECK_DETAILS_SET',
          entity: 'Order',
          entityId: table.currentOrderId,
          venueId,
          data: { table: number, ...result, ...quitados },
        })
        // hz:1b1ff063:D1 (Codex r4 #5, r5 #4): cambiar la clienta (quita lo que era sólo de la anterior) o los comensales (cargo por
        // persona) mueven el total. El cambio ya se guardó: si esta lectura falla, se responde el éxito sin el total (Codex r5 #3).
        const cuenta =
          customerId !== undefined || covers !== undefined
            ? await prisma.order.findFirst({ where: { id: table.currentOrderId, venueId }, select: { total: true } }).catch(() => null)
            : null
        return text({ ok: true, details: result, ...quitados, ...(cuenta ? { checkTotal: Number(cuenta.total) } : {}) })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  server.tool(
    'split_table_check',
    'TABLE_SERVICE: split the open check of a table into a SECOND check on the SAME table by moving specific items. Pass venueId + table number + the item ids to move (list them first via tables_status/find_order). At least one item must stay. A percentage or fixed-amount discount on the whole check and the automatic service charge are divided between both checks with the items. A discount that the register put on one item by itself moves with that item. Refused when the check has a payment, a loyalty reward, a courtesy recorded as a discount, any other discount on only some items, a service charge added by hand, or a promotion that would be split. This WRITES; requires orders:update.',
    {
      venueId: z.string().describe('Venue that owns the table (must be in your scope)'),
      number: z.string().min(1).describe('Table number whose check to split, e.g. "8"'),
      itemIds: z.array(z.string()).min(1).describe('OrderItem ids to move to the new check'),
    },
    async ({ venueId, number, itemIds }) => {
      const where = guard.venueFilter(venueId)
      guard.requirePermission('orders:update', venueId)
      const table = await prisma.table.findFirst({
        where: { ...where, number, active: true },
        select: { id: true, currentOrderId: true },
      })
      if (!table) return text({ ok: false, error: `No encontré la mesa "${number}" activa en este local.` })
      if (!table.currentOrderId) return text({ ok: false, error: `La mesa ${number} no tiene cuenta abierta.` })
      try {
        const result = await splitOrderItems(venueId, table.currentOrderId, itemIds, scope.staffId)
        await auditMcpWrite(scope, {
          action: 'TABLE_CHECK_SPLIT',
          entity: 'Order',
          entityId: table.currentOrderId,
          venueId,
          data: { table: number, newOrder: result.created.orderNumber, items: itemIds.length },
        })
        return text({ ok: true, split: result })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  server.tool(
    'split_table_check_by_seat',
    'TABLE_SERVICE: split the open check of a table into ONE CHECK PER SEAT ("dividir por puesto") — every line tagged with a seat number moves to its own new check; lines with no seat stay put. Needs at least two seats with items. The LOWEST seat number stays on the original check; the rest become new checks. Blocked if the check already has discounts or any service charge, automatic ones included (their amount was calculated over the whole check), or if it was already split with its automatic service charge: move the items to another check instead. The exception is a discount that the register put on one item by itself: it does not block and moves with that item. This WRITES; requires orders:update. Pass venueId + table number.',
    {
      venueId: z.string().describe('Venue that owns the table (must be in your scope)'),
      number: z.string().min(1).describe('Table number whose check to divide by seat, e.g. "8"'),
    },
    async ({ venueId, number }) => {
      const where = guard.venueFilter(venueId)
      guard.requirePermission('orders:update', venueId)
      const table = await prisma.table.findFirst({
        where: { ...where, number, active: true },
        select: { id: true, currentOrderId: true },
      })
      if (!table) return text({ ok: false, error: `No encontré la mesa "${number}" activa en este local.` })
      if (!table.currentOrderId) return text({ ok: false, error: `La mesa ${number} no tiene cuenta abierta.` })
      try {
        const result = await splitOrderBySeat(venueId, table.currentOrderId, scope.staffId)
        await auditMcpWrite(scope, {
          action: 'TABLE_CHECK_SPLIT_BY_SEAT',
          entity: 'Order',
          entityId: table.currentOrderId,
          venueId,
          data: { table: number, checksCreated: result.created.length, seats: result.created.map(c => c.seat) },
        })
        return text({ ok: true, split: result })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  server.tool(
    'merge_table_check',
    "TABLE_SERVICE: merge two open checks into one — every item from the SOURCE table's check moves onto the TARGET table's check, and the source check is cancelled and its table freed. Use when two tables' groups combine; two checks of the SAME table are joined with undo_table_check_split instead. The shares of a discount or service charge left by an earlier split move with their items. A discount that the register put on one item by itself moves with that item too. Blocked if either check already has a payment, if the source check has any other discount or a service charge added by hand (their amount was calculated over that check alone — remove them first, then merge), or if those shares conflict with a discount or service charge of the target check. Also blocked (code ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE, details.requestId + details.orderId) while the SOURCE check has a card-terminal charge whose outcome is not yet confirmed — merging would cancel an order a charge can still land on; wait for or cancel that charge first. A live charge on the TARGET does not block. This WRITES; requires orders:merge (its OWN permission since 2026-08 — WAITER/CASHIER do not hold it, so the POS asks a manager for a PIN instead; there is no such prompt here). Pass venueId + the target table (whose check survives) + the source table (whose check disappears into it).",
    {
      venueId: z.string().describe('Venue that owns both tables (must be in your scope)'),
      targetNumber: z.string().min(1).describe('Table number whose check ABSORBS the other and survives, e.g. "12"'),
      sourceNumber: z.string().min(1).describe('Table number whose check gets merged in and then disappears, e.g. "8"'),
    },
    async ({ venueId, targetNumber, sourceNumber }) => {
      const where = guard.venueFilter(venueId)
      // 🔴 Espejo EXACTO de la ruta HTTP (mobile y tpv). Con `orders:update` el
      // MCP era el tercer atajo alrededor del candado: un agente con permiso
      // genérico de edición fusionaba cheques que en el POS piden PIN.
      guard.requirePermission('orders:merge', venueId)
      const target = await prisma.table.findFirst({
        where: { ...where, number: targetNumber, active: true },
        select: { id: true, currentOrderId: true },
      })
      if (!target) return text({ ok: false, error: `No encontré la mesa "${targetNumber}" activa en este local.` })
      if (!target.currentOrderId) return text({ ok: false, error: `La mesa ${targetNumber} no tiene cuenta abierta.` })
      const source = await prisma.table.findFirst({
        where: { ...where, number: sourceNumber, active: true },
        select: { id: true, currentOrderId: true },
      })
      if (!source) return text({ ok: false, error: `No encontré la mesa "${sourceNumber}" activa en este local.` })
      if (!source.currentOrderId) return text({ ok: false, error: `La mesa ${sourceNumber} no tiene cuenta abierta.` })
      try {
        const result = await mergeOrders(venueId, target.currentOrderId, source.currentOrderId, scope.staffId)
        await auditMcpWrite(scope, {
          action: 'TABLE_CHECKS_MERGED',
          entity: 'Order',
          entityId: target.currentOrderId,
          venueId,
          data: { target: targetNumber, source: sourceNumber, items: result.merged.items },
        })
        return text({ ok: true, merged: result })
      } catch (err) {
        return rechazoAlUnir(err)
      }
    },
  )

  server.tool(
    'undo_table_check_split',
    'TABLE_SERVICE: undo a split — the check that was split off goes back into the check it came from, on the SAME table, and that check returns to exactly what it was. Works only while NEITHER check has changed since the split; blocked if either already has a payment. Pass venueId + originalOrderId (the check that STAYS) + splitOrderId (the check the split created); both ids come from open_orders (id, orderNumber, table). If it answers code SEPARACION_CAMBIO (one of the checks changed) or SEPARACION_NO_ES_ESTA_PAREJA (they do not come from the same split: divided by seat, or split before undo existed): ask the operator whether to join them with the amounts they have now, and ONLY if they say yes call again with keepCurrentAmounts:true (that also joins any two open checks of the same table). This WRITES; requires orders:update to undo (the same as splitting) and orders:merge with keepCurrentAmounts:true.',
    {
      venueId: z.string().describe('Venue that owns both checks (must be in your scope)'),
      originalOrderId: z
        .string()
        .min(1)
        .describe('Order id (from open_orders) of the check that was split; it STAYS and gets the items back'),
      splitOrderId: z
        .string()
        .min(1)
        .describe('Order id (from open_orders) of the check the split created; it disappears into the original'),
      keepCurrentAmounts: z
        .boolean()
        .optional()
        .describe('true = join both checks with the amounts they have NOW instead of undoing the split. Only after the operator agreed'),
    },
    async ({ venueId, originalOrderId, splitOrderId, keepCurrentAmounts }) => {
      const where = guard.venueFilter(venueId)
      guard.requirePermission(permisoDeUnir(!keepCurrentAmounts), venueId) // la misma regla que las rutas HTTP y la cola
      // Por cuenta, `mergeOrders` junta cualquier pareja; esta tool, sólo las de una misma mesa. Si falta una de las dos, contesta él.
      const cuentas = await prisma.order.findMany({
        where: { ...where, id: { in: [originalOrderId, splitOrderId] } },
        select: { id: true, tableId: true },
        take: 2,
      })
      const estanLasDos = cuentas.length === 2
      if (estanLasDos && (!cuentas[0].tableId || cuentas[0].tableId !== cuentas[1].tableId)) {
        return text({
          ok: false,
          error: 'Esas dos cuentas no están en la misma mesa, así que no se juntó nada. Para juntar dos mesas usa merge_table_check.',
        })
      }
      try {
        const result = await mergeOrders(venueId, originalOrderId, splitOrderId, scope.staffId, {
          porCuenta: true,
          // Si alguien mueve una mientras tanto, se rechaza bajo su candado (`ORDER_MOVED`).
          ...(estanLasDos
            ? { esperado: { destino: { tableId: cuentas[0].tableId }, origenes: [{ orderId: splitOrderId, tableId: cuentas[0].tableId }] } }
            : {}),
          ...(keepCurrentAmounts ? {} : { deshacerSeparacion: true as const }),
        })
        await auditMcpWrite(scope, {
          action: keepCurrentAmounts ? 'TABLE_CHECKS_MERGED' : 'TABLE_CHECK_SPLIT_UNDONE',
          entity: 'Order',
          entityId: originalOrderId,
          venueId,
          data: { originalOrderId, splitOrderId, items: result.merged.items },
        })
        return text({ ok: true, merged: result })
      } catch (err) {
        return rechazoAlUnir(err)
      }
    },
  )
}
