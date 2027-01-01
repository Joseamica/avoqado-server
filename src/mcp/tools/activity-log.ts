import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { fromZonedTime } from 'date-fns-tz'
import prisma from '@/utils/prismaClient'
import type { McpScope } from '../scope'
import { createGuard } from '../guard'
import { text } from '../respond'
import { DIA } from '../dia'
import { hasPermission } from '@/services/access/access.service'
import { personasDeLaBitacora } from '@/services/dashboard/activityLog.personas'

export function registerActivityLogTools(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)
  server.tool(
    'get_activity_log',
    "Audit trail for your venue(s): who did what and when — orders (comp/void/discount), payments, refunds, shifts, staff/access changes, inventory receiving and SIM custody, config changes, and manager-PIN authorizations. PAYMENT_WITHOUT_SHIFT means real money was preserved without a cash shift and data.reason distinguishes NO_SHIFT, SHIFT_NOT_OPEN, CLAIM_LOST, SALE_SHIFT_CLOSED, ORDER_AUTHORITY_UNAVAILABLE, or an unclassified historical case; it requires reconciliation. SALE_SHIFT_CLOSED = a sale a terminal recorded offline arrived after its own shift (data.saleShiftId) had been closed: it was NOT added to the new shift, and the closed shift's signed cut was not recalculated. ORDER_AUTHORITY_UNAVAILABLE means the processor may have captured money but the tenant-scoped Order lock was lost, so the requester must reconcile manually without writing into the Order’s current tenant. PERMISSION_OVERRIDE_USED = a manager authorized a blocked action for someone else and that PIN was spent attempting it, one action and one time; whether it was done is told by the action's own row; the approver is in data.authorizedByStaffVenueId. The exception is entity Order with data.operationKey starting with cuenta:cobrar-ajena: — a manager only AUTHORIZED charging another waiter’s check (entityId is the order): it does not say the check was charged, and it covers every payment of that check. With data.operationKey starting with mesa:abrir: it does prove the check in entityId was opened (written in that same transaction; if the table already had a check and it was reused, there is no TABLE_OPENED row). PERMISSION_OVERRIDE_INSUFFICIENT = someone typed a valid PIN that does NOT carry that permission — the classic internal-fraud signal. PERMISSION_OVERRIDE_REJECTED = an expired or already-used token. PERMISSION_DENIED = a plain denial, no PIN attempted — only WRITE attempts (POST/PUT/PATCH/DELETE) and cross-venue access attempts are recorded; a denied READ is the app asking for a screen the role cannot see and is deliberately not audited, since it flooded the trail and buried real events. ORDER_PREVIOUS_PRICE_HONORED = a POS sale charged the lower price the customer saw on a catalog up to 72 h old instead of today's list price; data.lineas has precioRespetado and precioActual in pesos; an entry with modifierId is an extra (modifier) of that line, priced per unit. With data.reservationId it is the check opened when that booking arrived, charged at the price from when it was booked (higher than today's only if it was already paid in full online). ORDER_AUTO_DISCOUNT_UNVERIFIED («Descuento automático sin comprobar») = a sale carried a discount the register put by itself that could not be verified: data.renglones has each line and its motivo. HORA (outside its dates, days or hours), PRODUCTO_NO_PARTICIPA, CLIENTE_NO_ES_DEL_GRUPO (it is only for a customer group and the sale's customer is not in it, or there is none), DESCUENTO_CAMBIO or DESCUENTO_BORRADO: it was applied anyway, as the customer saw it (pesos is what it took off). FIRMA (not a rule this server issued): the sale was recorded without that discount. ORDER_GROUP_DISCOUNT_MOVED = the customer of an open check was chosen, changed or removed, and what had already been sent changed its automatic discount to follow that customer's group: data.puestos has what was put and data.quitados what was taken off (itemId, producto = the product, name = the discount, and pesos each), and data.customerId the new customer (null if the check was left without one). COMANDA_OMITIDA_VENTA_TARDIA = a sale a terminal recorded offline arrived more than data.umbralMinutos after it happened, so no kitchen ticket was sent (the counter already handed the order over); data.edadMs and data.fuenteDeLaEdad say how late it was and how that was measured. VENTA_SIN_RED_RECHAZADA / VENTA_SIN_RED_REINTENTANDO / VENTA_SIN_RED_PRECIO_CAMBIADO / VENTA_SIN_RED_TURNO_CERRADO = a sale a terminal recorded offline (money already collected) reached the server with a problem, and the owners and admins got an alert: RECHAZADA = the server did not record it with an answer the terminal treats as final (it stays on the terminal as pending review and may be recorded by hand; data.motivo has the server's answer), REINTENTANDO = not recorded yet but the terminal keeps retrying on its own (a permission or session problem): fix that and it uploads by itself, never record it by hand, PRECIO_CAMBIADO = recorded but the server total no longer matches what was collected (unrecognized displayed price, balance due or overpayment), TURNO_CERRADO = recorded without shift because its own shift was already closed; entityId is the sale key (externalId) and data has terminalSerial, montoCents and orderId. VENTA_EXTRAS_FUERA_DE_REGLA = a sale was recorded as the device sent it, but its extras (modifiers) do not meet the menu's group limits (group maximum, required group minimum, per-option cap), usually because the menu changed after the device loaded it or an older app version did not ask for them; data.faltas lists each one in Spanish, data.quien is who sent it and data.isOfflineReplay is the flag the device sent (offline queue, also set by the cash machine; it does NOT mean the order is paid: check the order's payment status): someone may want to review the order. COBRO_SIN_RED_CON_DIFERENCIA = a POS tablet charged a table in cash while offline believing the check owed data.saldoEsperado, but when the server applied that payment the check owed data.saldoDelServidor (both in pesos); data.diferencia = saldoEsperado − saldoDelServidor (negative: the table may still owe that amount; positive: it was likely overpaid), data.aparato is the device and data.paymentId the payment, which was recorded as usual: someone should review the table. CARD_RECORDED_WITHOUT_PERMISSION = a terminal session WITHOUT the «Cobrar» permission (payments:create) recorded a card payment the bank had already approved: it was recorded anyway (the money is real) and the owners and managers got one alert; staffId is the session, data.processedById who the payment says charged, data.permission, data.role, data.amount and data.tipAmount in pesos, data.terminalSerial and data.paymentId: review that person's role if they should not charge. DESCUENTO_SIN_PERMISO_SIN_RED = a sale (or a pay-later open check) that a POS recorded offline carried a whole-sale discount put by someone without the apply-discounts permission and without a manager PIN; it was recorded as sent (a paid sale's cash is already in the drawer), and someone should review it: data.discountId and data.nombre say which discount, data.amount is the discount in pesos and data.externalId the sale key. A whole-sale discount applied with permission or with a manager PIN shows as DISCOUNT_APPLIED with data.aplicadoPor (who put it) and data.autorizadoPor (the manager, when a PIN was used). AREA_TICKET_LINE_ADJUSTED = at the register someone left data.toQuantity pieces (0 = removed) of data.product out of data.fromQuantity on an area ticket before charging it, keeping the rest of the ticket: data.code is the ticket, data.amountBefore/data.amountAfter the line amount and data.ticketTotal what the ticket is worth now, in pesos (going back up is an undo). AREA_TICKET_REMOVED_FROM_SALE = the whole ticket was taken out of the sale; it can be scanned again. ORDER_CANCELLED and GIFT_CARD_BALANCE_RETURNED_ORDER_CANCELLED (cancelling an unpaid check from the POS; the second also returns its gift-card balance), ORDER_COMPED (the whole check given for free) and ORDER_SERVICE_CHARGE_APPLIED (a service charge added to a check) carry data.autorizadoPor too when a manager PIN authorized it. In data, keys ending in Por or StaffVenueId, and overrideAuthorizedBy, can hold a person's id (who authorized, who applied a discount), and keys ending in customerId or customerIds, plus entityId when entity is Customer, hold a customer's id: personas maps those ids to the name; an id that is not in personas stays as an id. Most recent first. Pass venueId to focus one venue; filter by action code or date range. Requires the activity:read permission (owner-level).",
    {
      venueId: z.string().optional().describe('Focus one venue (must be in your scope); omit for all your venues'),
      action: z
        .string()
        .optional()
        .describe(
          'Filter by exact action code, e.g. PAYMENT_COMPLETED, PAYMENT_WITHOUT_SHIFT, SIM_CUSTODY_ASSIGNED_TO_PROMOTER or PERMISSION_OVERRIDE_USED (manager-PIN approvals; the approver is in data.authorizedByStaffVenueId)',
        ),
      startDate: DIA.optional().describe('Day YYYY-MM-DD lower bound (inclusive), venue-local; no time'),
      endDate: DIA.optional().describe('Day YYYY-MM-DD upper bound (inclusive), venue-local; no time'),
      limit: z.number().int().min(1).max(100).default(25).describe('Max rows'),
    },
    async ({ venueId, action, startDate, endDate, limit }) => {
      // Owner-only: enforce activity:read PER VENUE (mirror the dashboard endpoint gate).
      // Venue-scope isolation alone is not enough — a non-owner staff in scope must not read the audit trail.
      let venueIds: string[]
      if (venueId) {
        guard.requirePermission('activity:read', venueId) // throws if out of scope OR lacking the permission
        venueIds = [venueId]
      } else {
        venueIds = scope.allowedVenueIds.filter(v => {
          const access = scope.perVenueAccess.get(v)
          return !!access && hasPermission(access, 'activity:read')
        })
        if (venueIds.length === 0) return text({ count: 0, logs: [], personas: {} })
      }

      const where: Record<string, unknown> = { venueId: { in: venueIds } }
      if (action) where.action = action
      if (startDate || endDate) {
        // Parse bare YYYY-MM-DD in the platform tz (STRING, not new Date()) so the day range is
        // host-tz-independent (prod runs UTC). See critical-warnings.md timezone trap.
        const tz = 'America/Mexico_City'
        const createdAt: Record<string, Date> = {}
        if (startDate) createdAt.gte = fromZonedTime(`${startDate}T00:00:00.000`, tz)
        if (endDate) createdAt.lte = fromZonedTime(`${endDate}T23:59:59.999`, tz)
        where.createdAt = createdAt
      }
      const logs = await prisma.activityLog.findMany({
        where: where as any,
        select: {
          id: true,
          action: true,
          entity: true,
          entityId: true,
          data: true,
          createdAt: true,
          venueId: true,
          staff: { select: { firstName: true, lastName: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: limit,
      })
      return text({ count: logs.length, logs, personas: await personasDeLaBitacora(logs, { venueId: { in: venueIds } }) })
    },
  )
}
