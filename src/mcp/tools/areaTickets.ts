import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import prisma from '@/utils/prismaClient'
import AppError from '@/errors/AppError'
import { existingId } from '@/schemas/common/existingId.schema'
import { sesionesPorConciliar, updateArea } from '@/services/dashboard/areaTicket.dashboard.service'
import { valesSinCobrar } from '@/services/shared/valesSinCobrar'
import { DEFAULT_TIMEZONE } from '@/utils/datetime'
import { finDelDiaDeNegocio, hoyDeNegocio, inicioDelDiaDeNegocio } from '@/utils/diaDeNegocio'
import { operationHash } from '@/utils/operationHash'
import { DIA } from '../dia'
import { ScopeError, createGuard } from '../guard'
import { text } from '../respond'
import type { McpScope } from '../scope'

const decimal = (value: { toString(): string } | null): string | null => (value == null ? null : value.toString())

export function registerAreaTicketTools(server: McpServer, scope: McpScope): void {
  const guard = createGuard(scope)

  server.tool(
    'area_ticket_status',
    'Look up an area ticket or final delivery receipt by its scanned code. Returns payment, claim, print and delivery state without changing anything. For a ticket on the EXTERNAL settlement route (another POS charges it in its own register — Avoqado never sees that money), also returns settlementRoute and the externalSettlement sub-object (status/handoffState/confirmationMode/amounts). Venue-scoped and read-only.',
    {
      venueId: z.string().describe('Venue to inspect (must be in your scope)'),
      code: z.string().trim().min(1).max(64).describe('Area-ticket code or final delivery-receipt code'),
    },
    async ({ venueId, code }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('orders:read', venueId)

      const [ticket, order] = await Promise.all([
        prisma.areaTicket.findUnique({
          where: { venueId_code: { venueId, code } },
          select: {
            id: true,
            code: true,
            status: true,
            total: true,
            printStatus: true,
            issuedAt: true,
            claimedAt: true,
            claimExpiresAt: true,
            paidAt: true,
            cancelledAt: true,
            expiresAt: true,
            // AVOQADO (caja propia) o EXTERNAL (otro POS cobra en SU caja — Avoqado
            // nunca ve ese dinero). Sin esto, un vale EXTERNAL se veía indistinguible
            // de uno normal desde este tool (Task 13, plan "caja externa fase 1").
            settlementRoute: true,
            fulfillmentArea: { select: { id: true, name: true } },
            checkoutSession: { select: { id: true, status: true } },
            order: {
              select: {
                id: true,
                orderNumber: true,
                paymentStatus: true,
                areaDeliveryCode: true,
              },
            },
            fulfillment: {
              select: {
                deliveredAt: true,
                method: true,
                deliveredByStaff: { select: { firstName: true, lastName: true } },
              },
            },
            // `issueAreaTicket` SOLO crea esta fila cuando el área es EXTERNAL — en
            // un vale AVOQADO viene `null`, y eso es el caso normal, no un dato que
            // falte. Nunca se convierte en un Payment ni se llama "pagado": queda
            // "confirmado" o "asumido" (ver el comentario en
            // areaTicketExternal.mobile.service.ts).
            externalSettlement: {
              select: {
                status: true,
                handoffState: true,
                confirmationMode: true,
                referenceAmount: true,
                externalAmount: true,
                externalReference: true,
                confirmedAt: true,
                notes: true,
                confirmedByStaff: { select: { firstName: true, lastName: true } },
              },
            },
          },
        }),
        prisma.order.findUnique({
          where: { venueId_areaDeliveryCode: { venueId, areaDeliveryCode: code } },
          select: {
            id: true,
            orderNumber: true,
            paymentStatus: true,
            areaDeliveryCode: true,
            areaTickets: {
              select: {
                id: true,
                code: true,
                status: true,
                total: true,
                fulfillmentArea: { select: { id: true, name: true } },
                fulfillment: { select: { deliveredAt: true, method: true } },
              },
              orderBy: { issuedAt: 'asc' },
            },
          },
        }),
      ])

      if (!ticket && !order) return text({ found: false, code })
      if (ticket) {
        return text({
          found: true,
          kind: 'AREA_TICKET',
          ticket: {
            ...ticket,
            total: decimal(ticket.total),
            deliveredBy: ticket.fulfillment?.deliveredByStaff
              ? `${ticket.fulfillment.deliveredByStaff.firstName} ${ticket.fulfillment.deliveredByStaff.lastName}`.trim()
              : null,
            externalSettlement: ticket.externalSettlement
              ? {
                  status: ticket.externalSettlement.status,
                  handoffState: ticket.externalSettlement.handoffState,
                  confirmationMode: ticket.externalSettlement.confirmationMode,
                  // Pesos 1:1, igual que `total` arriba — NUNCA centavos.
                  referenceAmount: decimal(ticket.externalSettlement.referenceAmount),
                  externalAmount: decimal(ticket.externalSettlement.externalAmount),
                  externalReference: ticket.externalSettlement.externalReference,
                  confirmedAt: ticket.externalSettlement.confirmedAt,
                  confirmedBy: ticket.externalSettlement.confirmedByStaff
                    ? `${ticket.externalSettlement.confirmedByStaff.firstName} ${ticket.externalSettlement.confirmedByStaff.lastName}`.trim()
                    : null,
                  notes: ticket.externalSettlement.notes,
                }
              : null,
          },
        })
      }
      return text({
        found: true,
        kind: 'DELIVERY_RECEIPT',
        order: {
          ...order,
          areaTickets: order!.areaTickets.map(candidate => ({
            ...candidate,
            total: decimal(candidate.total),
          })),
        },
      })
    },
  )

  server.tool(
    'pending_area_ticket_deliveries',
    'List area tickets still waiting for physical delivery to the customer, oldest ISSUED first, grouped by emitting area. Covers BOTH settlement routes: AVOQADO tickets already PAID, and EXTERNAL tickets whose charge in the other register was already confirmed or assumed (settlementRoute + externalSettlement tell the two apart — a PENDING/NOT_CHARGED external ticket is never eligible here). Read-only; requires area-tickets:deliver.',
    {
      venueId: z.string().describe('Venue to inspect (must be in your scope)'),
      limit: z.number().int().min(1).max(100).default(50),
    },
    async ({ venueId, limit }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('area-tickets:deliver', venueId, 'read')
      const tickets = await prisma.areaTicket.findMany({
        where: {
          venueId,
          fulfillment: null,
          // Espejo verificado CAMPO POR CAMPO contra la autoridad de este
          // dominio, `listPendingAreaTicketFulfillment` en
          // `areaTicketV7.mobile.service.ts:1963-1995` (fix round 1 de la Task
          // 13 — la ronda anterior solo había verificado la mitad EXTERNAL y
          // este comentario afirmaba paridad completa sin haberla revisado;
          // ver el reporte). Dos diferencias quedan a propósito, nombradas
          // para que nadie las lea como un hueco sin explicar:
          //   - La autoridad además filtra por `fulfillmentAreaId` de UNA
          //     terminal (el dispositivo de entrega autenticado). Este tool
          //     es de venue completo — "grouped by emitting area" en su
          //     descripción de arriba — así que no hay una sola área que
          //     filtrar: es la diferencia entre "qué ve ESTA terminal" y "qué
          //     hay pendiente en TODO el venue", no un campo olvidado.
          //   - La autoridad pagina con cursor (`decodePendingCursor`); este
          //     tool siempre usó `limit` simple, desde antes de la Task 13.
          //     No se agrega paginación por cursor aquí — sería un cambio de
          //     contrato que nadie pidió.
          fulfillmentModeSnapshot: { not: 'IMMEDIATE' },
          // Unión explícita por ruta — nativos: pagados como siempre, Y con su
          // orden todavía viva. Externos: cobro ya elegible en la otra caja. Un
          // vale EXTERNAL NUNCA llega a status PAID (el CHECK de la Task 2 se lo
          // impide), así que sin la segunda rama la ruta EXTERNAL era invisible
          // en esta cola — el hueco que cierra la Task 13.
          OR: [
            {
              settlementRoute: 'AVOQADO',
              status: 'PAID',
              // Sin este filtro, un vale que se quedó marcado PAID pero cuya
              // orden se canceló o se borró DESPUÉS seguía apareciendo aquí
              // como "pendiente de entregar", mientras que la cola real del
              // personal (la autoridad de arriba) ya lo ignoraba — el hueco
              // concreto que encontró la revisión de esta ronda.
              order: { paymentStatus: 'PAID', status: { notIn: ['CANCELLED', 'DELETED'] } },
            },
            {
              settlementRoute: 'EXTERNAL',
              status: 'ISSUED',
              fulfillmentArea: { externalDeliveryTracking: 'TRACKED' },
              // "Ya cobrado afuera" = alguien lo confirmó (con o sin diferencia de
              // importe) o el área lo asume al imprimir — el MISMO conjunto de
              // estados (YA_COBRADO_AFUERA) que habilita entregar en
              // `fulfillAreaTicket`. PENDING y NOT_CHARGED quedan fuera a
              // propósito: todavía no hay autorización para soltar el producto.
              externalSettlement: { status: { in: ['CONFIRMED', 'DISCREPANCY', 'ASSUMED'] } },
            },
          ],
        },
        select: {
          id: true,
          code: true,
          issuedAt: true,
          paidAt: true,
          total: true,
          settlementRoute: true,
          fulfillmentArea: { select: { id: true, name: true } },
          order: { select: { id: true, orderNumber: true, areaDeliveryCode: true } },
          externalSettlement: { select: { status: true, referenceAmount: true, externalAmount: true } },
          // Sin los renglones que la caja quitó del vale (quedan en 0): no se entregan.
          _count: { select: { lines: { where: { quantity: { gt: 0 } } } } },
        },
        // `issuedAt`, no `paidAt`: un vale EXTERNAL nunca tiene `paidAt` (esa
        // columna solo la escribe la transición AVOQADO→PAID), así que ordenar
        // por ella dejaría a los externos sin un orden real (NULLs al final,
        // sin importar cuánto llevaran esperando). `issuedAt` sí existe siempre
        // y es el mismo criterio que usa la cola equivalente del lado móvil.
        orderBy: [{ issuedAt: 'asc' }, { id: 'asc' }],
        take: limit,
      })
      return text({
        count: tickets.length,
        tickets: tickets.map(ticket => ({
          ...ticket,
          total: decimal(ticket.total),
          lines: ticket._count.lines,
          _count: undefined,
          // Solo existe en la ruta EXTERNAL — null en cualquier vale AVOQADO.
          externalSettlement: ticket.externalSettlement
            ? {
                status: ticket.externalSettlement.status,
                referenceAmount: decimal(ticket.externalSettlement.referenceAmount),
                externalAmount: decimal(ticket.externalSettlement.externalAmount),
              }
            : null,
        })),
      })
    },
  )

  server.tool(
    'unpaid_area_tickets',
    'End-of-day control list: area tickets issued at a counter on one business day (venue-local; today by default) that nobody has paid at the register. Each row has the ticket code, emitting area, amount, issue time, who issued it and from which device, ordered by area. A ticket still unpaid whose product is no longer at the counter means the goods left without the money reaching the register. Status ISSUED = waiting for payment, CLAIMED = a register has it mid-payment, EXPIRED = it was scanned at the register after expiring and was not charged. Paid, delivered and cancelled tickets are never listed. Covers only tickets charged at an Avoqado register; tickets charged at the register of another system have their own queue (pending_external_confirmations). count and total cover every unpaid ticket of the day even when the list is capped by limit. Returns enabled:false when the venue does not use area tickets. Read-only: it never expires, cancels or charges a ticket.',
    {
      venueId: z.string().describe('Venue to inspect (must be in your scope)'),
      date: DIA.optional().describe('Business day YYYY-MM-DD, venue-local; no time. Defaults to today'),
      limit: z.number().int().min(1).max(100).default(50),
    },
    async ({ venueId, date, limit }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('orders:read', venueId)
      const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
      const timezone = venue?.timezone || DEFAULT_TIMEZONE
      // El día es el día de NEGOCIO (hz:117e7d39:D6), de las 4:00 a. m. a 3:59:59.999 a. m. del día siguiente: un `AAAA-MM-DD` se lee como
      // texto en su zona, nunca con `new Date()` (el servidor corre en UTC). Sin día, el de hoy (a la 1:30 a. m. todavía es ayer).
      const dia = date ?? hoyDeNegocio(timezone)
      const from = inicioDelDiaDeNegocio(dia, timezone)
      const to = finDelDiaDeNegocio(dia, timezone)
      const vales = await valesSinCobrar(venueId, from, to, limit)
      if (!vales) return text({ enabled: false, message: 'This venue does not use area tickets.' })
      // Pesos 1:1 como texto, igual que las demás tools de vales — NUNCA centavos.
      const pesos = (cents: number) => (cents / 100).toFixed(2)
      return text({
        enabled: true,
        timezone,
        from: from.toISOString(),
        to: to.toISOString(),
        count: vales.count,
        total: pesos(vales.totalCents),
        shown: vales.tickets.length,
        tickets: vales.tickets.map(vale => ({
          code: vale.code,
          area: vale.areaName,
          total: pesos(vale.totalCents),
          issuedAt: vale.issuedAt,
          issuedBy: vale.issuedByName,
          terminal: vale.terminalName,
          status: vale.status,
        })),
      })
    },
  )

  server.tool(
    'area_ticket_reconciliation_queue',
    'List TWO different reconciliation queues in one call: AVOQADO checkout sessions frozen because a payment outcome requires reconciliation (`sessions`), and open incidents on EXTERNAL-route tickets — unconfirmed charges, amount variances, etc. (`externalIncidents`) — opened by staff or by the hourly reconciliation job. Neither releases claims, retries payments, nor resolves an incident. Read-only; requires area-tickets:configure.',
    {
      venueId: z.string().describe('Venue to inspect (must be in your scope)'),
      limit: z.number().int().min(1).max(100).default(50),
    },
    async ({ venueId, limit }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('area-tickets:configure', venueId, 'read')
      const [sessions, externalIncidents] = await Promise.all([
        // R12-4: lo mismo que cuenta y lista el panel (RR o con un intento UNKNOWN).
        prisma.areaTicketCheckoutSession.findMany({
          where: sesionesPorConciliar(venueId),
          select: {
            id: true,
            status: true,
            activePaymentAttemptId: true,
            lastHeartbeatAt: true,
            updatedAt: true,
            terminal: { select: { id: true, name: true } },
            order: {
              select: {
                id: true,
                orderNumber: true,
                paymentStatus: true,
                total: true,
                paidAmount: true,
                remainingBalance: true,
              },
            },
            paymentAttempts: {
              select: {
                id: true,
                sequence: true,
                status: true,
                amount: true,
                method: true,
                paymentId: true,
                providerReference: true,
                lastCheckedAt: true,
              },
              orderBy: { sequence: 'asc' },
            },
            _count: { select: { tickets: true } },
          },
          orderBy: { updatedAt: 'asc' },
          take: limit,
        }),
        // Cola de la ruta EXTERNAL: cargos sin confirmar, discrepancias de importe,
        // etc. Es un dominio APARTE de `sessions` — un vale EXTERNAL nunca crea
        // AreaTicketCheckoutSession, así que nunca aparecería ahí. `status: 'OPEN'`
        // porque esto es trabajo pendiente, no historial — mismo criterio que ya
        // aplica `sessions` arriba con RECONCILIATION_REQUIRED. Las abre esta misma
        // acción (Task 7, discrepancia de importe) o el job horario de conciliación
        // (Task 12, cargo sin confirmar).
        prisma.areaTicketExternalIncident.findMany({
          where: { venueId, status: 'OPEN' },
          select: {
            id: true,
            kind: true,
            status: true,
            detail: true,
            openedAt: true,
            occurrenceCount: true,
            reopenedAt: true,
            areaTicket: { select: { id: true, code: true, fulfillmentArea: { select: { id: true, name: true } } } },
          },
          orderBy: { openedAt: 'asc' },
          take: limit,
        }),
      ])
      return text({
        count: sessions.length,
        sessions: sessions.map(session => ({
          ...session,
          ticketCount: session._count.tickets,
          _count: undefined,
          order: session.order
            ? {
                ...session.order,
                total: decimal(session.order.total),
                paidAmount: decimal(session.order.paidAmount),
                remainingBalance: decimal(session.order.remainingBalance),
              }
            : null,
          paymentAttempts: session.paymentAttempts.map(attempt => ({
            ...attempt,
            amount: decimal(attempt.amount),
          })),
        })),
        warning: 'No inicies otro cobro ni liberes claims desde esta consulta. Primero verifica el proveedor y el Payment asociado.',
        externalIncidents: {
          count: externalIncidents.length,
          items: externalIncidents.map(incident => ({
            id: incident.id,
            kind: incident.kind,
            status: incident.status,
            // Ya viene en pesos: quien abrió la incidencia (Task 7 o el job de la
            // Task 12) formateó los importes con `.toFixed(2)` antes de guardarla
            // — se reenvía tal cual, sin volver a tocarlo.
            detail: incident.detail,
            openedAt: incident.openedAt,
            occurrenceCount: incident.occurrenceCount,
            reopenedAt: incident.reopenedAt,
            ticket: incident.areaTicket
              ? {
                  id: incident.areaTicket.id,
                  code: incident.areaTicket.code,
                  area: incident.areaTicket.fulfillmentArea?.name ?? null,
                }
              : null,
          })),
          warning:
            'Una incidencia abierta NO bloquea el piso ni afirma nada por sí sola. UNCONFIRMED_CHARGE no significa "no se cobró" — hay que confirmarlo o declarar explícitamente que no se cobró (nunca inferirlo desde aquí).',
        },
      })
    },
  )

  server.tool(
    'pending_external_confirmations',
    'List EXTERNAL-route area tickets stuck waiting for a human to confirm the charge that happened in the OTHER register — Avoqado never saw that money move and has no independent proof of it. This is exactly the queue behind the dashboard\'s "cobros por confirmar" screen. Excludes tickets already CONFIRMED or in DISCREPANCY (someone already stated an outcome), NOT_CHARGED (already declared uncharged), ASSUMED (the venue opted out of confirming those — see ExternalConfirmationMode.ASSUME_ON_PRINT), and any ticket that is not ISSUED or not on the EXTERNAL route. Read-only — this tool never confirms anything. Requires area-tickets:configure.',
    {
      venueId: z.string().describe('Venue to inspect (must be in your scope)'),
      limit: z.number().int().min(1).max(100).default(50),
    },
    async ({ venueId, limit }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('area-tickets:configure', venueId, 'read')

      const tickets = await prisma.areaTicket.findMany({
        where: {
          venueId,
          // Espejo campo por campo de la autoridad de este criterio,
          // `listPendingExternalConfirmation` (Task 9,
          // areaTicketExternal.mobile.service.ts:608-616) — tres condiciones,
          // cada una descarta algo distinto:
          settlementRoute: 'EXTERNAL', // la ruta AVOQADO nunca tiene cobro externo que confirmar
          status: 'ISSUED', // CANCELLED/EXPIRED son vales muertos, nada que confirmar
          externalSettlement: { status: 'PENDING' },
          // ↑ deja fuera CONFIRMED y NOT_CHARGED (alguien ya declaró qué pasó) y —
          // el que se presta a confusión — ASSUMED: nace de la política
          // ExternalConfirmationMode.ASSUME_ON_PRINT, que por diseño NO exige
          // verificación humana. Meterlo aquí le daría al operador una tarea que
          // el propio local decidió que no hacía falta (ver el comentario 🔴 en
          // la autoridad, líneas 572-582 del mismo archivo).
          //
          // Divergencia deliberada frente a la autoridad — nombrada, no un hueco:
          // `listPendingExternalConfirmation` ADEMÁS filtra por el
          // `fulfillmentAreaId` de la terminal autenticada que hace la llamada.
          // Este tool no tiene esa sesión de dispositivo de la que derivar un
          // área — un operador de MCP pregunta por el VENUE completo, no por "el
          // área de mi terminal" — así que lista todas las áreas y expone `area`
          // por fila para distinguirlas. Mismo patrón, misma razón, que ya
          // declaró `pending_area_ticket_deliveries` arriba.
        },
        select: {
          id: true,
          code: true,
          issuedAt: true,
          fulfillmentArea: { select: { id: true, name: true } },
          externalSettlement: { select: { referenceAmount: true, handoffState: true, confirmationMode: true } },
        },
        // Mismo orden que la autoridad: el más viejo primero, igual que se
        // acumula la urgencia real de confirmar.
        orderBy: [{ issuedAt: 'asc' }, { id: 'asc' }],
        // La autoridad pagina con cursor (`decodePendingCursor`) porque la
        // consume un dispositivo con outbox propio. Este tool usa `limit`
        // simple, igual que `pending_area_ticket_deliveries` arriba y por la
        // misma razón: agregar paginación por cursor aquí sería un cambio de
        // contrato que nadie pidió.
        take: limit,
      })

      return text({
        count: tickets.length,
        items: tickets.map(ticket => {
          const settlement = ticket.externalSettlement! // el WHERE de arriba ya garantiza que existe y está PENDING
          return {
            id: ticket.id,
            code: ticket.code,
            issuedAt: ticket.issuedAt,
            area: ticket.fulfillmentArea?.name ?? null,
            // Pesos 1:1, igual que sus vecinos — NUNCA centavos.
            referenceAmount: decimal(settlement.referenceAmount),
            handoffState: settlement.handoffState,
            confirmationMode: settlement.confirmationMode,
          }
        }),
        warning:
          'Solo lectura. Confirmar un cobro externo, o declarar que no se cobró, se hace en el dashboard o el POS del área — ningún tool de este MCP lo hace. No infieras que un vale de esta lista ya tiene cobro confirmado o asumido: si aparece aquí es justamente porque nadie lo ha resuelto todavía.',
      })
    },
  )

  // D2 de vales (3-nov-2026): la misma decisión que el interruptor «Comanda» del panel y de la hoja del POS.
  server.tool(
    'set_area_ticket_comanda',
    'Turn the kitchen ticket ("comanda") of a voucher area (vales por área) on or off. Off: the device that issues vouchers for that area prints only the voucher, with no kitchen ticket and no "No salió la comanda" warning (for areas where nobody prepares anything apart, like a deli counter). On is the default. By DEFAULT it only PREVIEWS (current → new): show it to the user and, after their OK, call again with confirm:true and the expectedSourceFingerprint the preview returns. This WRITES — requires area-tickets:configure.',
    {
      venueId: existingId().describe('Venue (must be in your scope)'),
      areaId: existingId().describe('Voucher area (FulfillmentArea id; area_ticket_status lists them)'),
      sendsComanda: z.boolean().describe('true = sends the kitchen ticket; false = only the voucher'),
      expectedSourceFingerprint: z.string().max(128).optional().describe('Exact fingerprint returned by the preview'),
      confirm: z.boolean().optional().describe('Must be true to actually save; without it you get a preview'),
    },
    async ({ venueId, areaId, sendsComanda, expectedSourceFingerprint, confirm }) => {
      try {
        guard.venueFilter(venueId)
        guard.requirePermission('area-tickets:configure', venueId)
        const area = await prisma.fulfillmentArea.findFirst({
          where: { id: areaId, venueId },
          select: { id: true, name: true, sendsComanda: true },
        })
        if (!area) return text({ ok: false, error: 'Esa área de vales no existe en este local.' })
        const estado = (prendida: boolean) => (prendida ? 'manda comanda' : 'sólo el vale, sin comanda')
        const fingerprint = operationHash({
          tool: 'set_area_ticket_comanda',
          areaId,
          name: area.name,
          from: area.sendsComanda,
          sendsComanda,
        })
        if (!confirm)
          return text({
            ok: false,
            requiresConfirmation: true,
            expectedSourceFingerprint: fingerprint,
            preview: { area: area.name, current: estado(area.sendsComanda), new: estado(sendsComanda) },
            message: `Esto cambiará «${area.name}» de «${estado(area.sendsComanda)}» a «${estado(sendsComanda)}», para todos sus aparatos. Confirma con el operador; luego vuelve a llamar con confirm:true.`,
          })
        if (expectedSourceFingerprint !== fingerprint)
          return text({
            ok: false,
            needsInput: true,
            question: 'El área o lo elegido cambió desde la vista previa. Pide la vista previa otra vez y confirma.',
          })
        // El servicio del panel deja la bitácora (FULFILLMENT_AREA_UPDATED) con quién y desde dónde.
        // Lo confirmado y la escritura en UNA operación (Codex r3): si renombraron o cambiaron el área en medio, no escribe.
        await updateArea(venueId, areaId, { sendsComanda }, scope.staffId, {
          source: 'mcp',
          siSigueComo: { name: area.name, sendsComanda: area.sendsComanda },
        })
        return text({ ok: true, area: area.name, sendsComanda, message: `Listo: «${area.name}» ${estado(sendsComanda)}.` })
      } catch (err) {
        if (err instanceof ScopeError) return text({ ok: false, error: err.message })
        if (err instanceof AppError && err.code === 'AREA_CHANGED')
          return text({
            ok: false,
            needsInput: true,
            question: 'El área cambió desde la vista previa. Pide la vista previa otra vez y confirma.',
          })
        if (!(err instanceof AppError) || !err.isOperational) throw err
        return text({ ok: false, error: err.message, ...(err.code ? { code: err.code } : {}) })
      }
    },
  )
}
