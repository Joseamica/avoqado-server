import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import prisma from '@/utils/prismaClient'
import type { McpScope } from '../scope'
import { createGuard, ScopeError } from '../guard'
import { text } from '../respond'
import { fichaDeLaOrganizacion, serializedInventoryService } from '@/services/serialized-inventory/serializedInventory.service'
import { simCustodyService } from '@/services/serialized-inventory/custody.service'
import { auditMcpWrite } from '../audit'
import { ROLE_HIERARCHY } from '@/lib/permissions'
import { Prisma, StaffRole } from '@prisma/client'
import { moduleService, MODULE_CODES } from '@/services/modules/module.service'
import { stockDashboardService } from '@/services/stock-dashboard/stockDashboard.service'
import { orgInventoryByResponsibleService } from '@/services/organization-dashboard/orgInventoryByResponsible.service'
import { simRegistrationService } from '@/services/serialized-inventory/simRegistration.service'
import { hasPermission } from '@/services/access/access.service'
import { cayoEnOtro, YA_CAMBIO } from '../loQueSeVio'

const SERIALIZED_OFF_MSG = 'El inventario serializado no está activo en este local (módulo SERIALIZED_INVENTORY apagado).'

// Plain-Spanish gloss for each custody state, so the SIM custody timeline reads
// like the dashboard instead of raw enum values.
const CUSTODY_STATE_ES: Record<string, string> = {
  ADMIN_HELD: 'En almacén (sin supervisor)',
  SUPERVISOR_HELD: 'En poder del supervisor',
  PROMOTER_PENDING: 'Asignado a promotor (pendiente de aceptar en TPV)',
  PROMOTER_HELD: 'En poder del promotor (vendible)',
  PROMOTER_REJECTED: 'Rechazado por el promotor (requiere recolección del supervisor)',
  SOLD: 'Vendido',
}

export function registerSerializedTools(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)
  /** Quién trae un artículo es dato de gerencia: lo mismo que pide la cadena de custodia del panel. */
  const veCustodia = (venueId: string) => {
    const role = scope.perVenueAccess.get(venueId)?.role
    return !!role && ROLE_HIERARCHY[role] >= ROLE_HIERARCHY[StaffRole.MANAGER]
  }

  /**
   * Org-level read gate for the responsible-inventory table: there must be an
   * active org in this connection AND at least one of its venues with the
   * serialized-inventory module on. Read-only, so it needs no write permission
   * beyond the connection's own scope.
   */
  async function requireOrgSerializedAccess(): Promise<{ orgId: string } | { moduleOff: true }> {
    if (!scope.activeOrg) {
      throw new ScopeError('No hay una organización activa en esta conexión — reconéctate eligiendo una organización.')
    }
    // SERIALIZED_INVENTORY es un MODULE: se gatea con isModuleEnabled (incluye
    // el fallback org-level), NUNCA con el resolver de Features/tier — cruzarlos
    // falla en silencio porque casi todos los venues están grandfathered.
    const orgVenueIds = [...scope.perVenueAccess.entries()]
      .filter(([, access]) => access.organizationId === scope.activeOrg)
      .map(([venueId]) => venueId)
    const flags = await Promise.all(orgVenueIds.map(id => moduleService.isModuleEnabled(id, MODULE_CODES.SERIALIZED_INVENTORY)))
    if (!flags.some(Boolean)) return { moduleOff: true }
    return { orgId: scope.activeOrg }
  }

  /** Org-level gate: caller must hold `sim-custody:approve-registration` in SOME venue of the active org. Mirrors cash-out's requireOrgReadAccess. */
  function requireOrgApprovalAccess(): string {
    if (!scope.activeOrg) {
      throw new ScopeError('No hay una organización activa en esta conexión — reconéctate eligiendo una organización.')
    }
    for (const access of scope.perVenueAccess.values()) {
      if (access.organizationId === scope.activeOrg && hasPermission(access, 'sim-custody:approve-registration')) return scope.activeOrg
    }
    throw new ScopeError('Missing permission sim-custody:approve-registration in this organization')
  }

  /**
   * Mirrors organizationStockControl.routes.ts (`ORG_STOCK_READER_ROLES`): OWNER/ADMIN/MANAGER —or
   * platform SUPERADMIN— may read the org-wide custody table. 🔴 Es un gate de ROL a propósito, no
   * de permiso: `inventory:read` lo resuelven también CASHIER/WAITER/KITCHEN por dependencia.
   */
  function requireOrgInventoryReader(): string {
    if (!scope.activeOrg) {
      throw new ScopeError('No hay una organización activa en esta conexión — reconéctate eligiendo una organización.')
    }
    if (scope.isSuperAdmin) return scope.activeOrg
    for (const access of scope.perVenueAccess.values()) {
      if (
        access.organizationId === scope.activeOrg &&
        (access.role === StaffRole.OWNER || access.role === StaffRole.ADMIN || access.role === StaffRole.MANAGER)
      ) {
        return scope.activeOrg
      }
    }
    throw new ScopeError('No tienes acceso al inventario de la organización')
  }

  server.tool(
    'serialized_inventory',
    'Inventory of serialized items (SIMs, barcoded units, certificates) across your venues, counted by status: AVAILABLE, SOLD, RETURNED, DAMAGED. Pass venueId to focus one venue. (Org-level items not tied to a venue are not counted here.)',
    {
      venueId: z.string().optional().describe('Focus one venue (must be in your scope); omit for all your venues'),
    },
    async ({ venueId }) => {
      const where = guard.venueFilter(venueId) // throws if out of scope
      // SERIALIZED_INVENTORY is a MODULE (VenueModule), gated platform-wide via moduleService
      // .isModuleEnabled (NOT the Feature/tier resolver) — incl. its org-level fallback. Filter to
      // venues where the module is actually on, so only module-enabled venues (e.g. PlayTelecom) see it.
      const requestedIds = venueId ? [venueId] : scope.allowedVenueIds
      const enabledFlags = await Promise.all(requestedIds.map(id => moduleService.isModuleEnabled(id, MODULE_CODES.SERIALIZED_INVENTORY)))
      const entitledIds = requestedIds.filter((_, i) => enabledFlags[i])
      if (entitledIds.length === 0) {
        return text({ ok: false, moduleRequired: true, error: SERIALIZED_OFF_MSG })
      }
      where.venueId = { in: entitledIds }
      const grouped = await prisma.serializedItem.groupBy({
        by: ['status'],
        where,
        _count: { _all: true },
      })
      const byStatus: Record<string, number> = {}
      for (const g of grouped) byStatus[g.status] = g._count._all
      const total = Object.values(byStatus).reduce((a, b) => a + b, 0)
      return text({
        venuesInScope: venueId ? 1 : scope.allowedVenueIds.length,
        available: byStatus.AVAILABLE ?? 0,
        sold: byStatus.SOLD ?? 0,
        total,
        byStatus,
      })
    },
  )

  server.tool(
    'mark_serialized_item',
    'Mark a serialized item (SIM / ICCID / barcode) as RETURNED (it goes back to the warehouse and is unlinked from the order it was sold on) or DAMAGED (it goes back to the warehouse, stops counting as available, no new sale of it can be started — one already open can still finish — and stays linked to its sale, if any). Identify it by serial number within a venue you can access. IMPORTANT: this changes INVENTORY state only — it does NOT refund the customer or reverse the payment. Any money refund is separate (cash by hand, or a card refund done physically on the terminal). By DEFAULT it only PREVIEWS; call again with confirm:true to apply. This WRITES — requires inventory:adjust.',
    {
      venueId: z.string().describe('Venue that owns the item (must be in your scope)'),
      serialNumber: z.string().min(1).describe('Serial number / ICCID / barcode of the item'),
      action: z.enum(['returned', 'damaged']).describe("'returned' unlinks it from its sale; 'damaged' records that it is damaged"),
      confirm: z.boolean().optional().describe('Must be true to actually change the item state; without it you get a preview'),
    },
    async ({ venueId, serialNumber, action, confirm }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('inventory:adjust', venueId) // write gate (per-venue role)
      // SERIALIZED_INVENTORY is a MODULE — gate the same way the platform does (isModuleEnabled,
      // incl. org-level fallback), NOT the Feature/tier resolver. Only module-on venues can write.
      if (!(await moduleService.isModuleEnabled(venueId, MODULE_CODES.SERIALIZED_INVENTORY))) {
        return text({ ok: false, moduleRequired: true, error: SERIALIZED_OFF_MSG })
      }
      const ficha = await prisma.serializedItem.findUnique({
        where: {
          venueId_serialNumber: { venueId, serialNumber: await serializedInventoryService.resolveStoredSerial(venueId, serialNumber) },
        },
        select: {
          id: true,
          serialNumber: true,
          status: true,
          custodyState: true,
          orderItemId: true,
          assignedPromoterId: true,
          assignedSupervisorId: true,
          category: { select: { name: true } },
          orderItem: { select: { order: { select: { orderNumber: true } } } },
          assignedPromoter: { select: { firstName: true, lastName: true } },
          assignedSupervisor: { select: { firstName: true, lastName: true } },
        },
      })
      if (!ficha) return text({ ok: false, error: `No encontré «${serialNumber}» en esta sucursal.` })
      const venta = ficha.orderItem?.order.orderNumber ?? null
      const { id, status, custodyState, orderItemId, assignedPromoterId, assignedSupervisorId } = ficha
      const visto = { id, status, custodyState, orderItemId, assignedPromoterId, assignedSupervisorId }
      // Con ficha de la organización, la serie es el mismo artículo en todas sus sucursales; sin ella, en otra puede ser uno distinto.
      const enTodas = !!(await fichaDeLaOrganizacion(prisma, venueId, ficha.serialNumber))
      const otro = cayoEnOtro([visto, enTodas])
      if (otro) return otro
      if (!confirm) {
        const queda = action === 'returned' ? 'RETURNED' : 'DAMAGED'
        const effect =
          `${ficha.status === queda ? 'ya estaba' : 'queda'} como ${action === 'returned' ? 'devuelto' : 'dañado'} y ` +
          `${ficha.custodyState === 'ADMIN_HELD' ? 'sigue en el' : 'regresa al'} almacén`
        const aCargo = [ficha.assignedPromoter, assignedSupervisorId === assignedPromoterId ? null : ficha.assignedSupervisor]
        // Quién lo trae sólo lo ve quien puede ver la cadena de custodia (`sim_custody`).
        const heldBy = veCustodia(venueId)
          ? aCargo.flatMap(p => (p ? [`${p.firstName} ${p.lastName}`.trim()] : []))
          : aCargo.some(p => p)
            ? ['quien lo traía']
            : []
        return text({
          ok: false,
          requiresConfirmation: true,
          change: { serialNumber: ficha.serialNumber, action, effect, sale: venta, heldBy },
          message: [
            `«${ficha.serialNumber}» (${ficha.category.name}) ${effect}.`,
            ficha.status === 'AVAILABLE' ? 'Deja de contarse como disponible.' : null,
            // Un dañado no se empieza a vender, pero a una venta ya abierta se le acepta el dinero (hz:3d4be3d8:D4).
            action === 'damaged'
              ? `Ya no se puede empezar una venta con él en ${enTodas ? 'ninguna' : 'esta'} sucursal; una que ya estuviera abierta sí puede terminar.`
              : ficha.status === 'DAMAGED'
                ? 'Se le quita la marca de dañado, que impedía empezar a venderlo; si otro registro de este mismo artículo sigue dañado, todavía no se puede empezar una venta con él.'
                : null,
            venta
              ? `${action === 'returned' ? 'Se desliga de' : 'Sigue ligado a'} la venta ${venta}, que no cambia: aquí no se le devuelve dinero al cliente.`
              : null,
            heldBy.length ? `Ya no está a cargo de ${heldBy.join(' ni de ')}.` : null,
          ]
            .filter(Boolean)
            .join(' '),
        })
      }
      try {
        const item =
          action === 'returned'
            ? await serializedInventoryService.markAsReturned(venueId, serialNumber, visto)
            : await serializedInventoryService.markAsDamaged(venueId, serialNumber, visto)
        await auditMcpWrite(scope, {
          action: 'SERIALIZED_ITEM_MARKED',
          entity: 'SerializedItem',
          entityId: item.id,
          venueId,
          data: { serialNumber: item.serialNumber, status: item.status, action },
        })
        return text({ ok: true, item: { serialNumber: item.serialNumber, status: item.status, custodyState: item.custodyState } })
      } catch (err) {
        // La ficha existe (se acaba de leer): si ya no está como se vio, la vendieron o la movieron justo antes.
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025') return text(YA_CAMBIO)
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  server.tool(
    'sim_custody',
    'Chain of custody (cadena de custodia) of ONE serialized item — a SIM / ICCID / barcoded unit — in an organization you can access. Given the serial number, returns the item\'s CURRENT custody state (in the warehouse / with a supervisor / with a promoter / sold), who currently holds it (supervisor + promoter), and the full timeline of every handoff: who passed it to whom, when, the state change, the actor, and the reason (e.g. employee terminated, damaged SIM). Answers "¿quién tiene este SIM ahora? ¿por las manos de quién pasó? ¿quién lo perdió?". Only for venues with the SERIALIZED_INVENTORY module (e.g. telecom). Pass venueId + serialNumber.',
    {
      venueId: z.string().describe('A venue in the org that owns the item (must be in your scope) — used for the module gate'),
      serialNumber: z.string().min(1).describe('Serial number / ICCID / barcode of the item'),
    },
    async ({ venueId, serialNumber }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      // SERIALIZED_INVENTORY is a MODULE — gate exactly like the platform (isModuleEnabled, incl.
      // org-level fallback), NOT the Feature/tier resolver. Only module-on venues may read custody.
      if (!(await moduleService.isModuleEnabled(venueId, MODULE_CODES.SERIALIZED_INVENTORY))) {
        return text({ ok: false, moduleRequired: true, error: SERIALIZED_OFF_MSG })
      }
      // M2 role gate: the custody chain (forensic "who lost/holds this SIM") is management-level
      // visibility. Mirror the dashboard timeline controller, which requires OWNER/ADMIN/MANAGER/
      // SUPERADMIN (simCustody.dashboard.controller listEvents) — so a low-role staffer in scope
      // can't read the org-wide custody history the dashboard would 403.
      if (!veCustodia(venueId)) {
        return text({ ok: false, error: 'Solo OWNER, ADMIN o MANAGER pueden ver la cadena de custodia de un serial.' })
      }
      const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { organizationId: true } })
      const orgId = venue?.organizationId
      // Case-insensitive serial lookup (legacy lowercase rows exist — serial bug class).
      // Scope to THIS venue or its org so an operator never reads another org's custody chain.
      const item = await prisma.serializedItem.findFirst({
        where: {
          serialNumber: { equals: serialNumber, mode: 'insensitive' as const },
          OR: [{ venueId }, ...(orgId ? [{ organizationId: orgId }] : [])],
        },
        select: {
          id: true,
          serialNumber: true,
          status: true,
          custodyState: true,
          assignedSupervisor: { select: { firstName: true, lastName: true } },
          assignedPromoter: { select: { firstName: true, lastName: true } },
        },
      })
      if (!item) {
        return text({ ok: false, error: `No encontré un ítem serializado con serial "${serialNumber}" en tu organización.` })
      }
      const events = await prisma.serializedItemCustodyEvent.findMany({
        where: { serializedItemId: item.id },
        orderBy: { createdAt: 'asc' }, // chronological: first handoff → latest
        take: 200,
      })
      // Events use plain String staff FKs (survive Staff deletion for forensics) — resolve names in one query.
      const staffIds = [...new Set(events.flatMap(e => [e.fromStaffId, e.toStaffId, e.actorStaffId].filter((id): id is string => !!id)))]
      const staff = staffIds.length
        ? await prisma.staff.findMany({ where: { id: { in: staffIds } }, select: { id: true, firstName: true, lastName: true } })
        : []
      const nameOf = new Map(staff.map(s => [s.id, `${s.firstName} ${s.lastName}`.trim()]))
      // Resolve to a name; NEVER fall back to the raw staff id (M2 — don't leak internal identifiers
      // for staff deleted since the event). A deleted actor still shows in the chain, just anonymized.
      const who = (id: string | null) => (id ? (nameOf.get(id) ?? '(empleado eliminado)') : null)
      const fullName = (p: { firstName: string | null; lastName: string | null } | null) =>
        p ? `${p.firstName ?? ''} ${p.lastName ?? ''}`.trim() || null : null

      return text({
        venueId,
        item: {
          serialNumber: item.serialNumber,
          status: item.status,
          custodyState: item.custodyState,
          custodyStateLabel: CUSTODY_STATE_ES[item.custodyState] ?? item.custodyState,
          heldBySupervisor: fullName(item.assignedSupervisor),
          heldByPromoter: fullName(item.assignedPromoter),
        },
        eventCount: events.length,
        timeline: events.map(e => ({
          at: e.createdAt.toISOString(),
          eventType: e.eventType,
          fromState: e.fromState,
          toState: e.toState,
          fromStaff: who(e.fromStaffId),
          toStaff: who(e.toStaffId),
          actor: who(e.actorStaffId),
          reason: e.reason ?? null,
        })),
      })
    },
  )

  server.tool(
    'change_sim_category',
    'OWNER-only: reclassify one or many serialized items (SIM / ICCID) to a different org-level category (e.g. move SIMs from "SIM de Evento" to "SIM de Intercambio"). Use this to CORRECT a wrong SIM type — including SIMs that were ALREADY SOLD: pass allowSold:true and it reclassifies them too. IMPORTANT: this only changes the SIM\'s TYPE as it shows in the reports (weekly/monthly SIM-type breakdowns read the live category); it NEVER touches the sale, the amount, the promoter, or the custody chain. Only for venues with the SERIALIZED_INVENTORY module (telecom / white-label). By DEFAULT it only PREVIEWS; call again with confirm:true to apply. This WRITES.',
    {
      venueId: z
        .string()
        .describe('A venue in the org that owns the SIMs (must be in your scope) — used for the module gate and to resolve the org'),
      serialNumbers: z.array(z.string().min(1)).min(1).max(500).describe('ICCIDs / serial numbers to reclassify (max 500)'),
      categoryName: z
        .string()
        .min(1)
        .describe('Target category name, e.g. "SIM de Intercambio" (resolved to an org-level category, case-insensitive)'),
      allowSold: z
        .boolean()
        .optional()
        .describe(
          'Set true to reclassify SOLD SIMs too (correction path — only the SIM type in reports changes, the sale is untouched). Default false: sold SIMs are rejected with SIM_SOLD.',
        ),
      confirm: z.boolean().optional().describe('Must be true to actually apply; without it you get a preview'),
    },
    async ({ venueId, serialNumbers, categoryName, allowSold, confirm }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      // SERIALIZED_INVENTORY is a MODULE — gate exactly like the platform (isModuleEnabled, incl.
      // org-level fallback). Only module-on venues (telecom / white-label) may reclassify SIMs.
      if (!(await moduleService.isModuleEnabled(venueId, MODULE_CODES.SERIALIZED_INVENTORY))) {
        return text({ ok: false, moduleRequired: true, error: SERIALIZED_OFF_MSG })
      }
      // Write-scope (mcp:write) + the platform permission gate, evaluated for THIS venue.
      guard.requirePermission('serialized-inventory:change-category', venueId)
      // Extra MCP restriction (founder request): reclassifying SIMs — especially sold ones — is
      // OWNER-only here, stricter than the dashboard (OWNER/ADMIN). SUPERADMIN is above OWNER.
      const access = scope.perVenueAccess.get(venueId)
      const callerRole = access?.role
      if (!callerRole || ROLE_HIERARCHY[callerRole] < ROLE_HIERARCHY[StaffRole.OWNER]) {
        return text({ ok: false, error: 'Solo un OWNER puede cambiar la categoría de SIMs desde aquí.' })
      }
      const organizationId = access?.organizationId
      if (!organizationId) {
        return text({ ok: false, error: 'No pude resolver la organización de este venue.' })
      }

      // Resolve the target category name → id within the org (matches the service's own
      // OR: [org-level, venue-in-org] category scope). Case-insensitive.
      const categories = await prisma.itemCategory.findMany({
        where: { OR: [{ organizationId }, { venue: { organizationId } }] },
        select: { id: true, name: true },
      })
      const target = categories.find(c => c.name.trim().toLowerCase() === categoryName.trim().toLowerCase())
      if (!target) {
        return text({
          ok: false,
          error: `No encontré la categoría "${categoryName}" en esta organización.`,
          availableCategories: categories.map(c => c.name),
        })
      }

      const otro = cayoEnOtro(target.id)
      if (otro) return otro
      if (!confirm) {
        return text({
          ok: false,
          requiresConfirmation: true,
          change: {
            serialCount: serialNumbers.length,
            toCategory: target.name,
            allowSold: allowSold ?? false,
          },
          message:
            `Esto reclasificará ${serialNumbers.length} SIM(s) a la categoría "${target.name}"` +
            `${allowSold ? ', INCLUYENDO los que ya estén vendidos (solo cambia su tipo en los reportes; la venta NO se toca)' : ' (los SIMs ya vendidos serán rechazados con SIM_SOLD; usa allowSold:true para incluirlos)'}.` +
            ' Confirma con el operador; luego vuelve a llamar con confirm:true.',
        })
      }

      try {
        const result = await simCustodyService.changeCategory({
          actor: { staffId: scope.staffId, organizationId, role: callerRole },
          serialNumbers,
          categoryId: target.id,
          allowSold: allowSold ?? false,
        })
        await auditMcpWrite(scope, {
          action: 'SERIALIZED_ITEM_CATEGORY_CHANGED',
          entity: 'SerializedItem',
          entityId: venueId, // bulk op — no single entity; anchor the MCP audit on the venue
          venueId,
          data: {
            toCategoryId: target.id,
            toCategoryName: target.name,
            allowSold: allowSold ?? false,
            summary: result.summary,
          },
        })
        return text({
          ok: result.summary.failed === 0,
          toCategory: target.name,
          allowSold: allowSold ?? false,
          summary: result.summary,
          results: result.results,
        })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  server.tool(
    'reassign_sim_supervisor',
    'Move SIMs / ICCIDs from one SUPERVISOR to another in bulk — e.g. a supervisor leaves or changes territory and their warehouse has to pass to the new one. Identify the target supervisor by NAME (resolved among the active supervisors of the org; ambiguous or unknown names return the candidate list instead of guessing). ONLY SIMs the supervisor still holds in their warehouse are moved: a SIM a promoter already carries keeps its old supervisor — collect it from the promoter first. The custody state, the promoter and the sale are never touched, and every move is written to the custody timeline. Only for venues with the SERIALIZED_INVENTORY module (telecom / white-label). By DEFAULT it only PREVIEWS; call again with confirm:true to apply. This WRITES — requires sim-custody:reassign-supervisor.',
    {
      venueId: z
        .string()
        .describe('A venue in the org that owns the SIMs (must be in your scope) — used for the module gate and to resolve the org'),
      serialNumbers: z.array(z.string().min(1)).min(1).max(500).describe('ICCIDs / serial numbers to move (max 500)'),
      toSupervisorName: z
        .string()
        .min(1)
        .describe('Name of the destination supervisor, e.g. "Juan Nájera" (matched case/accent-insensitively among the org supervisors)'),
      confirm: z.boolean().optional().describe('Must be true to actually apply; without it you get a preview'),
    },
    async ({ venueId, serialNumbers, toSupervisorName, confirm }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      // SERIALIZED_INVENTORY is a MODULE — gate exactly like the platform (isModuleEnabled, incl.
      // org-level fallback), NOT the Feature/tier resolver.
      if (!(await moduleService.isModuleEnabled(venueId, MODULE_CODES.SERIALIZED_INVENTORY))) {
        return text({ ok: false, moduleRequired: true, error: SERIALIZED_OFF_MSG })
      }
      guard.requirePermission('sim-custody:reassign-supervisor', venueId)

      const access = scope.perVenueAccess.get(venueId)
      const callerRole = access?.role
      const organizationId = access?.organizationId
      if (!callerRole || !organizationId) {
        return text({ ok: false, error: 'No pude resolver la organización de este venue.' })
      }

      // Resolve the supervisor NAME → staffId among the org's ACTIVE MANAGERs — the
      // same set the dashboard dropdown offers, so the MCP can never propose a target
      // the service rejects with SUPERVISOR_NOT_FOUND.
      const rows = await prisma.staffVenue.findMany({
        where: { active: true, role: StaffRole.MANAGER, venue: { organizationId } },
        select: { staff: { select: { id: true, firstName: true, lastName: true } } },
      })
      const supervisors = new Map<string, string>()
      for (const r of rows) {
        if (r.staff) supervisors.set(r.staff.id, `${r.staff.firstName ?? ''} ${r.staff.lastName ?? ''}`.trim())
      }
      const norm = (s: string) =>
        s
          .normalize('NFD')
          .replace(/\p{Diacritic}/gu, '')
          .trim()
          .toLowerCase()
      const wanted = norm(toSupervisorName)
      const matches = [...supervisors.entries()].filter(([, name]) => {
        const n = norm(name)
        return n === wanted || n.includes(wanted) || wanted.includes(n)
      })
      // Resolve-don't-guess: 0 or 2+ matches → hand back the candidates and stop.
      if (matches.length !== 1) {
        return text({
          ok: false,
          error:
            matches.length === 0
              ? `No encontré un supervisor llamado "${toSupervisorName}" en esta organización.`
              : `"${toSupervisorName}" coincide con más de un supervisor — dime cuál exactamente.`,
          availableSupervisors: [...supervisors.values()].sort(),
          ...(matches.length > 1 ? { matched: matches.map(([, name]) => name) } : {}),
        })
      }
      const [toSupervisorStaffId, toSupervisorFullName] = matches[0]

      const otro = cayoEnOtro(toSupervisorStaffId)
      if (otro) return otro
      if (!confirm) {
        return text({
          ok: false,
          requiresConfirmation: true,
          change: { serialCount: serialNumbers.length, toSupervisor: toSupervisorFullName },
          message:
            `Esto pasará ${serialNumbers.length} SIM(s) a "${toSupervisorFullName}". Solo se mueven los que su supervisor actual ` +
            'todavía tiene en bodega; los que ya trae un promotor se rechazan con NOT_IN_SUPERVISOR_STATE (hay que recolectarlos ' +
            'del promotor primero). Ni la venta ni el promotor se tocan. Confirma con el operador; luego vuelve a llamar con confirm:true.',
        })
      }

      try {
        const result = await simCustodyService.reassignSupervisor({
          actor: { staffId: scope.staffId, organizationId, role: callerRole },
          toSupervisorStaffId,
          serialNumbers,
        })
        await auditMcpWrite(scope, {
          action: 'SIM_CUSTODY_REASSIGNED_SUPERVISOR',
          entity: 'SerializedItem',
          entityId: venueId, // bulk op — no single entity; anchor the MCP audit on the venue
          venueId,
          data: { toSupervisorStaffId, toSupervisorName: toSupervisorFullName, summary: result.summary },
        })
        return text({
          ok: result.summary.failed === 0,
          toSupervisor: toSupervisorFullName,
          summary: result.summary,
          results: result.results,
        })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  server.tool(
    'collect_sims_from_supervisor',
    'Collect SIMs / ICCIDs from their SUPERVISORS back to the admin warehouse in bulk — e.g. the back office pulls a batch of stock back from the field. Paste the list of ICCIDs (max 500). ONLY SIMs a supervisor still holds in their warehouse come back: a SIM a promoter already carries is NOT collected and comes back as HAS_DOWNSTREAM_CUSTODY (collect it from the promoter first). SIMs already in the admin warehouse are reported as ok without changes; sold or unknown ICCIDs are reported per row and never block the rest. Every collection is written to the custody timeline with its reason. Only for venues with the SERIALIZED_INVENTORY module (telecom / white-label). By DEFAULT it only PREVIEWS; call again with confirm:true to apply. This WRITES — requires sim-custody:collect-from-supervisor.',
    {
      venueId: z
        .string()
        .describe('A venue in the org that owns the SIMs (must be in your scope) — used for the module gate and to resolve the org'),
      serialNumbers: z.array(z.string().min(1)).min(1).max(500).describe('ICCIDs / serial numbers to collect (max 500)'),
      reason: z
        .enum(['SUPERVISOR_COLLECTION', 'STAFF_TERMINATED', 'DAMAGED_SIM'])
        .optional()
        .describe('Why they are collected: SUPERVISOR_COLLECTION (default), STAFF_TERMINATED or DAMAGED_SIM'),
      confirm: z.boolean().optional().describe('Must be true to actually apply; without it you get a preview'),
    },
    async ({ venueId, serialNumbers, reason, confirm }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      // SERIALIZED_INVENTORY is a MODULE — gate exactly like the platform (isModuleEnabled, incl.
      // org-level fallback), NOT the Feature/tier resolver.
      if (!(await moduleService.isModuleEnabled(venueId, MODULE_CODES.SERIALIZED_INVENTORY))) {
        return text({ ok: false, moduleRequired: true, error: SERIALIZED_OFF_MSG })
      }
      guard.requirePermission('sim-custody:collect-from-supervisor', venueId)

      const access = scope.perVenueAccess.get(venueId)
      const callerRole = access?.role
      const organizationId = access?.organizationId
      if (!callerRole || !organizationId) {
        return text({ ok: false, error: 'No pude resolver la organización de este venue.' })
      }

      const collectionReason = reason ?? 'SUPERVISOR_COLLECTION'
      const REASON_LABEL = {
        SUPERVISOR_COLLECTION: 'Recolección de Supervisor',
        STAFF_TERMINATED: 'Baja de promotor',
        DAMAGED_SIM: 'SIM defectuoso',
      } as const

      if (!confirm) {
        return text({
          ok: false,
          requiresConfirmation: true,
          change: { serialCount: serialNumbers.length, reason: REASON_LABEL[collectionReason] },
          message:
            `Esto regresará ${serialNumbers.length} SIM(s) al almacén del administrador (motivo: ${REASON_LABEL[collectionReason]}). ` +
            'Solo se recolectan los que un supervisor todavía tiene en bodega; los que ya trae un promotor se rechazan con ' +
            'HAS_DOWNSTREAM_CUSTODY (hay que recolectarlos del promotor primero). Confirma con el operador; luego vuelve a llamar con confirm:true.',
        })
      }

      try {
        const result = await simCustodyService.collectFromSupervisorBulk({
          actor: { staffId: scope.staffId, organizationId, role: callerRole },
          serialNumbers,
          reason: collectionReason,
        })
        await auditMcpWrite(scope, {
          action: 'SIM_CUSTODY_COLLECTED_FROM_SUPERVISOR_BULK',
          entity: 'SerializedItem',
          entityId: venueId, // bulk op — no single entity; anchor the MCP audit on the venue
          venueId,
          data: { reason: collectionReason, summary: result.summary },
        })
        return text({
          ok: result.summary.failed === 0,
          reason: REASON_LABEL[collectionReason],
          summary: result.summary,
          results: result.results,
        })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  server.tool(
    'reassign_sim_promoter',
    "Move SIMs / ICCIDs from one PROMOTER to another in bulk — e.g. a promoter quits mid-shift or goes on leave and the SIMs they are carrying have to pass to whoever covers them. Identify the target promoter by NAME (resolved among the active promoters of the org; ambiguous or unknown names return the candidate list instead of guessing). ONLY SIMs a promoter is currently carrying are moved — already accepted on the TPV (PROMOTER_HELD) or still pending acceptance (PROMOTER_PENDING). A SIM still in the warehouse or in the supervisor's hands is rejected with NOT_IN_PROMOTER_STATE: assign it down the chain instead. The custody state, the supervisor and the sale are never touched, and every move is written to the custody timeline. Only for venues with the SERIALIZED_INVENTORY module (telecom / white-label). By DEFAULT it only PREVIEWS; call again with confirm:true to apply. This WRITES — requires sim-custody:reassign.",
    {
      venueId: z
        .string()
        .describe('A venue in the org that owns the SIMs (must be in your scope) — used for the module gate and to resolve the org'),
      serialNumbers: z.array(z.string().min(1)).min(1).max(500).describe('ICCIDs / serial numbers to move (max 500)'),
      toPromoterName: z
        .string()
        .min(1)
        .describe('Name of the destination promoter, e.g. "María López" (matched case/accent-insensitively among the org promoters)'),
      confirm: z.boolean().optional().describe('Must be true to actually apply; without it you get a preview'),
    },
    async ({ venueId, serialNumbers, toPromoterName, confirm }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      // SERIALIZED_INVENTORY is a MODULE — gate exactly like the platform (isModuleEnabled, incl.
      // org-level fallback), NOT the Feature/tier resolver.
      if (!(await moduleService.isModuleEnabled(venueId, MODULE_CODES.SERIALIZED_INVENTORY))) {
        return text({ ok: false, moduleRequired: true, error: SERIALIZED_OFF_MSG })
      }
      guard.requirePermission('sim-custody:reassign', venueId)

      const access = scope.perVenueAccess.get(venueId)
      const callerRole = access?.role
      const organizationId = access?.organizationId
      if (!callerRole || !organizationId) {
        return text({ ok: false, error: 'No pude resolver la organización de este venue.' })
      }

      // Resolve the promoter NAME → staffId among the org's ACTIVE WAITER/CASHIER staff —
      // the same set `reassignPromoter` validates against (and the dashboard dropdown
      // offers), so the MCP can never propose a target the service rejects with
      // PROMOTER_NOT_FOUND.
      const rows = await prisma.staffVenue.findMany({
        where: { active: true, role: { in: [StaffRole.WAITER, StaffRole.CASHIER] }, venue: { organizationId } },
        select: { staff: { select: { id: true, firstName: true, lastName: true } } },
      })
      const promoters = new Map<string, string>()
      for (const r of rows) {
        if (r.staff) promoters.set(r.staff.id, `${r.staff.firstName ?? ''} ${r.staff.lastName ?? ''}`.trim())
      }
      const norm = (s: string) =>
        s
          .normalize('NFD')
          .replace(/\p{Diacritic}/gu, '')
          .trim()
          .toLowerCase()
      const wanted = norm(toPromoterName)
      const matches = [...promoters.entries()].filter(([, name]) => {
        const n = norm(name)
        return n === wanted || n.includes(wanted) || wanted.includes(n)
      })
      // Resolve-don't-guess: 0 or 2+ matches → hand back the candidates and stop.
      if (matches.length !== 1) {
        return text({
          ok: false,
          error:
            matches.length === 0
              ? `No encontré un promotor llamado "${toPromoterName}" en esta organización.`
              : `"${toPromoterName}" coincide con más de un promotor — dime cuál exactamente.`,
          availablePromoters: [...promoters.values()].sort(),
          ...(matches.length > 1 ? { matched: matches.map(([, name]) => name) } : {}),
        })
      }
      const [toPromoterStaffId, toPromoterFullName] = matches[0]

      const otro = cayoEnOtro(toPromoterStaffId)
      if (otro) return otro
      if (!confirm) {
        return text({
          ok: false,
          requiresConfirmation: true,
          change: { serialCount: serialNumbers.length, toPromoter: toPromoterFullName },
          message:
            `Esto pasará ${serialNumbers.length} SIM(s) a "${toPromoterFullName}". Solo se mueven los que un promotor ya trae ` +
            '(aceptados en la TPV o pendientes de aceptar); los que siguen en bodega o en poder del supervisor se rechazan con ' +
            'NOT_IN_PROMOTER_STATE (hay que asignarlos por la cadena normal). Los ya aceptados quedan aceptados a nombre de ' +
            `"${toPromoterFullName}", sin que los acepte en la TPV. Ni la venta ni el supervisor se tocan. Confirma con ` +
            'el operador; luego vuelve a llamar con confirm:true.',
        })
      }

      try {
        const result = await simCustodyService.reassignPromoter({
          actor: { staffId: scope.staffId, organizationId, role: callerRole },
          toPromoterStaffId,
          serialNumbers,
        })
        await auditMcpWrite(scope, {
          action: 'SIM_CUSTODY_REASSIGNED_PROMOTER',
          entity: 'SerializedItem',
          entityId: venueId, // bulk op — no single entity; anchor the MCP audit on the venue
          venueId,
          data: { toPromoterStaffId, toPromoterName: toPromoterFullName, summary: result.summary },
        })
        return text({
          ok: result.summary.failed === 0,
          toPromoter: toPromoterFullName,
          summary: result.summary,
          results: result.results,
        })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  server.tool(
    'serialized_stock_by_category',
    'Serialized inventory (SIMs) broken down BY CATEGORY/TYPE across your organization: for each type (e.g. "SIM de Intercambio", "SIM de Evento", "$100 de Promotor", "e-SIM"), how many are AVAILABLE vs SOLD. Counts the ORG-LEVEL pool (PlayTelecom registers SIMs at org level, not per store). Answers "¿cuántas SIM de cada tipo tengo disponibles / vendidas?". Only for venues with the SERIALIZED_INVENTORY module. Pass venueId (any venue in the org — used for the module gate and to resolve the org).',
    { venueId: z.string().describe('A venue in the org (must be in your scope) — for the module gate + org resolution') },
    async ({ venueId }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('inventory:read', venueId)
      if (!(await moduleService.isModuleEnabled(venueId, MODULE_CODES.SERIALIZED_INVENTORY))) {
        return text({ ok: false, moduleRequired: true, error: SERIALIZED_OFF_MSG })
      }
      const access = scope.perVenueAccess.get(venueId)
      const orgId = access?.organizationId
      if (!orgId) return text({ ok: false, error: 'No pude resolver la organización de este venue.' })
      const rows = await serializedInventoryService.getOrgStockByCategory(orgId, scope.allowedVenueIds)
      return text({
        orgId,
        categories: rows.map(r => ({ category: r.category.name, available: r.available, sold: r.sold })),
        totalAvailable: rows.reduce((a, r) => a + r.available, 0),
        totalSold: rows.reduce((a, r) => a + r.sold, 0),
      })
    },
  )

  server.tool(
    'list_serialized_items',
    'List INDIVIDUAL serialized items (SIMs / ICCIDs) in your organization, including the ORG-LEVEL pool (venueId=null). Filter by status (AVAILABLE / SOLD / RETURNED / DAMAGED), by category name, by custody state, or by the promoter currently holding them (assignedPromoterId). Paginated (returns `total`). Answers "lista los SIMs disponibles", "¿qué SIMs trae el promotor X?". Only for venues with the SERIALIZED_INVENTORY module. Pass venueId (any venue in the org — for the module gate + org resolution).',
    {
      venueId: z.string().describe('A venue in the org (must be in your scope) — for the module gate + org resolution'),
      status: z.enum(['AVAILABLE', 'SOLD', 'RETURNED', 'DAMAGED']).optional().describe('Filter by item status'),
      categoryName: z.string().optional().describe('Filter by category/type name (case-insensitive, resolved to an org category)'),
      custodyState: z
        .enum(['ADMIN_HELD', 'SUPERVISOR_HELD', 'PROMOTER_PENDING', 'PROMOTER_HELD', 'PROMOTER_REJECTED', 'SOLD'])
        .optional()
        .describe('Filter by custody state'),
      assignedPromoterId: z.string().optional().describe('Only items currently held by this promoter (staffId)'),
      limit: z.number().int().positive().max(200).optional().describe('Max items (default 50)'),
      offset: z.number().int().min(0).optional().describe('Pagination offset (default 0)'),
    },
    async ({ venueId, status, categoryName, custodyState, assignedPromoterId, limit, offset }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('inventory:read', venueId)
      if (!(await moduleService.isModuleEnabled(venueId, MODULE_CODES.SERIALIZED_INVENTORY))) {
        return text({ ok: false, moduleRequired: true, error: SERIALIZED_OFF_MSG })
      }
      const orgId = scope.perVenueAccess.get(venueId)?.organizationId
      if (!orgId) return text({ ok: false, error: 'No pude resolver la organización de este venue.' })
      let categoryId: string | undefined
      if (categoryName) {
        const cats = await prisma.itemCategory.findMany({
          where: { OR: [{ organizationId: orgId }, { venue: { organizationId: orgId } }] },
          select: { id: true, name: true },
        })
        const match = cats.find(c => c.name.trim().toLowerCase() === categoryName.trim().toLowerCase())
        if (!match)
          return text({ ok: false, error: `No encontré la categoría "${categoryName}".`, availableCategories: cats.map(c => c.name) })
        categoryId = match.id
      }
      const { items, total } = await serializedInventoryService.listOrgItems({
        orgId,
        allowedVenueIds: scope.allowedVenueIds,
        categoryId,
        status: status as never,
        custodyState: custodyState as never,
        assignedPromoterId,
        skip: offset ?? 0,
        take: limit ?? 50,
      })
      return text({
        orgId,
        total,
        count: items.length,
        items: items.map(i => ({
          serialNumber: i.serialNumber,
          status: i.status,
          custodyState: i.custodyState,
          category: i.category?.name ?? null,
          venueId: i.venueId,
        })),
      })
    },
  )

  server.tool(
    'serialized_sales_by_promoter',
    'Desglose de SIMs VENDIDAS por PROMOTOR y por TIPO/categoría de SIM (la tabla "promotor × tipo de SIM"). Responde "¿qué tipo de SIM vendió cada promotor?", "detalle de SIM por promotor", "corte por promotor y tipo". Opcionalmente filtra por rango de fechas (días locales del venue). Cubre las tiendas de la organización MÁS el pool org-level. Este desglose SÍ existe: cada SIM guarda su categoría y el promotor que la traía, y ese vínculo se conserva tras la venta — usa ESTE tool en vez de listar SIMs una por una con list_serialized_items. Solo venues con SERIALIZED_INVENTORY. Pass venueId (cualquier venue de la org — para el gate del módulo y resolver la org).',
    {
      venueId: z.string().describe('Venue (must be in your scope) — for the module gate + org resolution'),
      from: z.string().optional().describe('Fecha inicial YYYY-MM-DD (día local del venue). Omitir = todas las ventas históricas'),
      to: z.string().optional().describe('Fecha final YYYY-MM-DD (día local del venue, inclusive)'),
    },
    async ({ venueId, from, to }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('inventory:read', venueId)
      if (!(await moduleService.isModuleEnabled(venueId, MODULE_CODES.SERIALIZED_INVENTORY))) {
        return text({ ok: false, moduleRequired: true, error: SERIALIZED_OFF_MSG })
      }
      const orgId = scope.perVenueAccess.get(venueId)?.organizationId
      if (!orgId) return text({ ok: false, error: 'No pude resolver la organización de este venue.' })

      // Venue-local calendar days (never a bare new Date('YYYY-MM-DD') — runtime-tz trap).
      const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
      const result = await serializedInventoryService.getOrgSalesByPromoterAndCategory({
        orgId,
        allowedVenueIds: scope.allowedVenueIds,
        from,
        to,
        timezone: venue?.timezone,
      })

      return text({
        orgId,
        range: result.range ? { from: result.range.from.toISOString(), to: result.range.to.toISOString() } : null,
        totalSold: result.totalSold,
        promoterCount: result.promoters.length,
        promoters: result.promoters,
      })
    },
  )

  server.tool(
    'serialized_low_stock',
    'Alerta de SIMs por acabarse por CATEGORÍA/tipo, según el mínimo configurado por tienda (StockAlertConfig). Responde "¿qué tipo de SIM se me está acabando?". Solo venues con SERIALIZED_INVENTORY. Pass venueId. Este es el equivalente, para inventario serializado (SIMs), de low_stock — low_stock NO cubre SIMs.',
    { venueId: z.string().describe('Venue (must be in your scope)') },
    async ({ venueId }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('inventory:read', venueId)
      if (!(await moduleService.isModuleEnabled(venueId, MODULE_CODES.SERIALIZED_INVENTORY))) {
        return text({ ok: false, moduleRequired: true, error: SERIALIZED_OFF_MSG })
      }
      const alerts = await stockDashboardService.getLowStockAlerts(venueId)
      return text({
        venueId,
        count: alerts.length,
        alerts: alerts.map(a => ({
          category: a.categoryName,
          currentStock: a.currentStock,
          minimumStock: a.minimumStock,
          alertLevel: a.alertLevel,
        })),
      })
    },
  )

  server.tool(
    'serialized_stock_movements',
    'Feed de movimientos recientes de inventario serializado (SIMs): registros, ventas, devoluciones y daños, con quién los tiene/tuvo (promotor, supervisor o almacén). Responde "¿qué ha pasado con las SIMs últimamente?" / "¿quién registró/vendió tal SIM?". Solo venues con SERIALIZED_INVENTORY. Pass venueId; opcionalmente limit, fromDate/toDate (YYYY-MM-DD) y responsibleStaffId para filtrar.',
    {
      venueId: z.string().describe('Venue (must be in your scope)'),
      limit: z.number().int().positive().max(100).optional().describe('Max movements (default 20)'),
      fromDate: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe('Filter from this day (YYYY-MM-DD), inclusive'),
      toDate: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe('Filter up to this day (YYYY-MM-DD), inclusive'),
      responsibleStaffId: z
        .string()
        .optional()
        .describe('Only movements for this responsible staffId (promoter/supervisor); use "__admin_held__" for warehouse-held items'),
    },
    async ({ venueId, limit, fromDate, toDate, responsibleStaffId }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('inventory:read', venueId)
      if (!(await moduleService.isModuleEnabled(venueId, MODULE_CODES.SERIALIZED_INVENTORY))) {
        return text({ ok: false, moduleRequired: true, error: SERIALIZED_OFF_MSG })
      }
      const movements = await stockDashboardService.getRecentMovements(venueId, limit ?? 20, {
        ...(fromDate ? { dateFrom: new Date(fromDate) } : {}),
        ...(toDate ? { dateTo: new Date(toDate) } : {}),
        ...(responsibleStaffId ? { responsibleStaffId } : {}),
      })
      return text({
        venueId,
        count: movements.length,
        movements: movements.map(m => ({
          serialNumber: m.serialNumber,
          category: m.categoryName,
          type: m.type,
          at: new Date(m.timestamp).toISOString(),
          venue: m.venueName,
          registeredBy: m.userName,
          soldBy: m.soldByName ?? null,
          soldAtVenue: m.soldAtVenueName ?? null,
          itemCount: m.itemCount ?? null,
          responsible: m.responsible,
        })),
      })
    },
  )

  server.tool(
    'serialized_stock_trend',
    'Tendencia diaria de stock disponible vs ventas de inventario serializado (SIMs) en los últimos N días — un punto por día. Responde "¿cómo ha ido bajando/subiendo el stock?" / "¿cuántas SIMs se vendieron por día?". Solo venues con SERIALIZED_INVENTORY. Pass venueId; opcionalmente days (default 14).',
    {
      venueId: z.string().describe('Venue (must be in your scope)'),
      days: z.number().int().positive().max(90).optional().describe('Number of days back (default 14)'),
    },
    async ({ venueId, days }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('inventory:read', venueId)
      if (!(await moduleService.isModuleEnabled(venueId, MODULE_CODES.SERIALIZED_INVENTORY))) {
        return text({ ok: false, moduleRequired: true, error: SERIALIZED_OFF_MSG })
      }
      const trend = await stockDashboardService.getStockVsSales(venueId, days ?? 14)
      return text({ venueId, days: days ?? 14, trend })
    },
  )

  server.tool(
    'serialized_stock_metrics',
    'Resumen de métricas de inventario serializado (SIMs) para un venue: piezas totales, valor total estimado, piezas disponibles, vendidas hoy y vendidas esta semana. Responde "¿cuánto stock tengo?" / "¿cuánto llevo vendido hoy/esta semana en SIMs?". Solo venues con SERIALIZED_INVENTORY. Pass venueId.',
    { venueId: z.string().describe('Venue (must be in your scope)') },
    async ({ venueId }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('inventory:read', venueId)
      if (!(await moduleService.isModuleEnabled(venueId, MODULE_CODES.SERIALIZED_INVENTORY))) {
        return text({ ok: false, moduleRequired: true, error: SERIALIZED_OFF_MSG })
      }
      const metrics = await stockDashboardService.getStockMetrics(venueId)
      return text({ venueId, ...metrics })
    },
  )

  server.tool(
    'sim_pending_approvals',
    'Cola de aprobaciones de SIMs pendientes en tu organización. queue="registration" = solicitudes de registro de SIMs de promotores (SimRegistrationRequest PENDING); queue="stock" = SIMs ya registrados que requieren visto bueno del OWNER (requiresOwnerApproval). Devuelve UNA página: si nextCursor no es null hay más SIMs, pídelas con cursor. Los totales son de TODA la cola (count; en "registration" count = solicitudes y pendingSims = SIMs). Responde "¿qué SIMs/stock tengo pendiente de aprobar?".',
    {
      queue: z.enum(['registration', 'stock']).describe('Which approval queue to read'),
      limit: z.number().int().positive().max(200).optional().describe('SIMs per page (default 50)'),
      cursor: z.string().optional().describe("Pagination cursor (from a previous call's nextCursor, same queue)"),
      search: z.string().optional().describe('Filter by serial number substring'),
    },
    async ({ queue, limit, cursor, search }) => {
      const orgId = requireOrgApprovalAccess() // throws ScopeError if not permitted in the active org
      if (queue === 'registration') {
        const [page, count, pendingSims] = await Promise.all([
          simRegistrationService.listPendingPage(orgId, { cursor, limit, search }),
          simRegistrationService.countPending(orgId),
          simRegistrationService.countPendingSims(orgId),
        ])
        return text({ queue, orgId, count, pendingSims, ...page })
      }
      const [page, count] = await Promise.all([
        simRegistrationService.listPendingStockApprovals(orgId, { cursor, limit, search }),
        simRegistrationService.countPendingStockApprovals(orgId),
      ])
      return text({ queue, orgId, count, ...page })
    },
  )

  server.tool(
    'inventory_by_responsible',
    'Tabla de control de inventario serializado por responsable, en tres niveles: ciudad › supervisor › promotor. Por cada promotor devuelve cuántos se le asignaron, cuántos aceptó de recibido, cuántos trae EN MANO HOY, y el estado de sus ventas (aprobada, en revisión de admin, en revisión por el promotor, rechazada). Responde "¿cuántos SIMs debe traer físicamente cada promotor?" y sirve para auditar en tienda. Los promotores dados de baja o sin sucursal salen en un grupo aparte para que nada quede fuera del conteo. Filtro opcional por sucursal receptora (el punto por donde entró el inventario) y por tipo.',
    {
      receivingVenueId: z
        .string()
        .optional()
        .describe('Sólo el inventario que entró por esta sucursal receptora; omítelo para ver TODO lo que el promotor trae en la mano'),
      categoryId: z.string().optional().describe('Sólo un tipo de artículo'),
    },
    async ({ receivingVenueId, categoryId }) => {
      const orgId = requireOrgInventoryReader()
      const access = await requireOrgSerializedAccess()
      if ('moduleOff' in access) {
        return text({ ok: false, moduleRequired: true, error: SERIALIZED_OFF_MSG })
      }

      const data = await orgInventoryByResponsibleService.getInventoryByResponsible(orgId, {
        receivingVenueId: receivingVenueId ?? null,
        categoryId: categoryId ?? null,
      })

      return text({
        ok: true,
        scope: receivingVenueId ? 'filtrado por sucursal receptora' : 'todo el inventario en manos de promotores',
        totalPais: data.total,
        ciudades: data.cities,
        sinSucursalOBajas: data.unassigned,
      })
    },
  )
}
