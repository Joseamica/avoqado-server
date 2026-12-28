import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { ShiftStatus } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import type { McpScope } from '../scope'
import { createGuard } from '../guard'
import { text } from '../respond'
import { mcpProvenance } from '../audit'
import AppError from '@/errors/AppError'
import { correctCashCount, previewCashCountCorrection } from '@/services/dashboard/cashCountCorrection.service'
import { describeDifference, normalizeCorrectionInput } from '@/services/dashboard/cashCountCorrection.rules'
import { getExpectedCashAmount, getCloseoutHistory } from '@/services/dashboard/cashCloseout.dashboard.service'
import { getDrawerStatus, getDrawerSessions } from '@/services/dashboard/cashDrawer.dashboard.service'
import { porCajaDeHoy } from '@/services/mobile/end-of-day.mobile.service'
import { listarCajonSinVenta } from '@/services/shared/cajonSinVenta.service'
import { listarEfectivoSinCorte } from '@/services/shared/efectivoSinCorte'
import logger from '@/config/logger'
import { ventasSinTarjetasPorTurno } from '@/services/shared/ventasDelTurno'

const money = (d: { toString(): string } | null): number | null => (d == null ? null : Number(d))
const round2 = (n: number): number => Math.round(n * 100) / 100

export function registerShiftTools(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)

  server.tool(
    'list_shifts',
    'Cash-register shifts (turnos de caja) for a venue you can access: who opened it and WHO CLOSED it (they need not be the same person — since 3-sep-2026 closing either the shift or the physical drawer closes both), since when, sales/tips/orders so far, cash vs card collected, starting/ending cash, physical cash declared at close, the resulting difference, and status. Defaults to currently open shifts. `closedBy` is null for shifts closed before that date or closed with no signed-in person. Answers "¿cómo va la caja? ¿quién está en turno? ¿cuánto llevan en efectivo? ¿cuánto contaron al cerrar? ¿quién cerró?". Pass venueId.',
    {
      venueId: z.string().describe('Venue whose shifts to read (must be in your scope)'),
      status: z.enum(['open', 'closed', 'all']).optional().describe("Which shifts: 'open' (default — open or closing), 'closed', or 'all'"),
      limit: z.number().int().positive().max(50).optional().describe('Max shifts to return (default 20)'),
    },
    async ({ venueId, status, limit }) => {
      const where = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('shifts:read', venueId) // WHY: mirror the dashboard's shifts:read gate — shift rows expose drawer cash (starting/ending/declared/difference)
      const statusFilter =
        status === 'closed'
          ? { status: ShiftStatus.CLOSED }
          : status === 'all'
            ? {}
            : { status: { in: [ShiftStatus.OPEN, ShiftStatus.CLOSING] } }
      const shifts = await prisma.shift.findMany({
        where: { ...where, ...statusFilter },
        select: {
          id: true,
          startTime: true,
          endTime: true,
          status: true,
          startingCash: true,
          endingCash: true,
          cashDeclared: true,
          cashDifference: true,
          totalSales: true,
          totalTips: true,
          totalOrders: true,
          totalCashPayments: true,
          totalCardPayments: true,
          staff: { select: { firstName: true, lastName: true } },
          // Quién CERRÓ. `staff` es quien abrió, y con el gesto único de cierre (3-sep-2026) no
          // tienen por qué ser la misma persona: la caja la puede cerrar la tablet y el turno la
          // PAX. `null` en los turnos anteriores a la columna — no se adivina hacia atrás.
          closedBy: { select: { firstName: true, lastName: true } },
        },
        orderBy: { startTime: 'desc' },
        take: limit ?? 20,
      })
      // R3 (Codex #5 del cierre): el `totalSales` de un turno SIN cerrar es el acumulado en vivo (cuenta las cargas de tarjetas de
      // regalo); sus ventas salen de la agregación que las excluye, la misma que sondea la PAX. El cierre firma el total sin ellas.
      // Cierre r1: UNA consulta agrupada para todos los turnos sin cerrar de la respuesta.
      const ventasSinCerrar = await ventasSinTarjetasPorTurno(
        venueId,
        shifts.filter(s => s.status !== ShiftStatus.CLOSED).map(s => s.id),
      )
      return text({
        venueId,
        count: shifts.length,
        shifts: shifts.map(s => ({
          staff: `${s.staff.firstName} ${s.staff.lastName}`.trim(),
          closedBy: s.closedBy ? `${s.closedBy.firstName} ${s.closedBy.lastName}`.trim() : null,
          status: s.status,
          openedAt: s.startTime.toISOString(),
          closedAt: s.endTime?.toISOString() ?? null,
          sales: money(ventasSinCerrar.get(s.id) ?? s.totalSales),
          tips: money(s.totalTips),
          orders: s.totalOrders,
          cash: money(s.totalCashPayments),
          card: money(s.totalCardPayments),
          startingCash: money(s.startingCash),
          endingCash: money(s.endingCash),
          cashDeclared: money(s.cashDeclared),
          cashDifference: money(s.cashDifference),
        })),
      })
    },
  )

  // ── Cajón físico — fase 1 de la unificación de caja (auditoría 27-ago) ─────────────────
  // `list_shifts` es la PAX (Shift); esto es el cajón que escriben Android y la TPV al cobrar.
  // Hasta hoy el MCP no podía leerlo. Mismo permiso que el arqueo de la PAX: es el mismo dato.
  server.tool(
    'get_cash_drawer_status',
    'The PHYSICAL cash drawer right now (caja física) for a venue you can access: whether a drawer is open, who opened it and when, starting cash, cash sales, pay-ins/pay-outs, and — only if you hold `cash-drawer:view-expected` (MANAGER+) — the EXPECTED cash. While a drawer is OPEN that figure is withheld from anyone without it: the cashier must count blind, so revealing it here would defeat the control. Also reports anomalies (e.g. more than one drawer open at once). This is the drawer written by the Android POS and by the terminal on every cash sale; it is NOT the shift (turno) of list_shifts, but since 3-sep-2026 opening either one opens BOTH, linked — so `shiftId` tells you which shift this drawer belongs to (null for drawers opened before that, or opened with no shift). Answers "¿está abierta la caja? ¿cuánto efectivo debería haber ahorita?". Pass venueId. Read-only.',
    { venueId: z.string().describe('Venue whose physical drawer to read (must be in your scope)') },
    async ({ venueId }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('shifts:read', venueId)
      // Conteo ciego: el esperado sólo para quien tiene `cash-drawer:view-expected`.
      // Sin esto, un cajero podía pedírselo al asistente y teclearlo en su cierre.
      const puedeVerEsperado = guard.tienePermiso('cash-drawer:view-expected', venueId)
      return text({ venueId, ...(await getDrawerStatus(venueId, puedeVerEsperado)) })
    },
  )

  server.tool(
    'list_cash_drawer_sessions',
    'History of PHYSICAL cash drawer sessions (arqueos de caja) for a venue you can access, newest first, open and closed alike. Each session: who opened/closed it and when, device, starting cash, cash sales, pay-ins, pay-outs, the expected cash (open drawers: only with `cash-drawer:view-expected`), whether the cashier actually COUNTED at close (`counted`), the counted amount and the over/short (positive = sobrante, negative = faltante). Cash that arrived AFTER a session was signed is listed apart in `llegoDespues` (never inside the signed figures), with its exact total `totalLlegoDespues`; when `llegoDespuesSiguiente` is not null, call again with sessionId and llegoDespuesCursor for the next page. A session with counted=false was closed WITHOUT counting — never treat it as reconciled. `shiftId` links the drawer to its shift (turno de caja) when both were opened by the same gesture; null for older sessions. Answers "¿hubo faltante ayer? ¿quién cerró la caja el martes? ¿cuántas veces cerraron sin contar?". Pass venueId. Read-only.',
    {
      venueId: z.string().describe('Venue whose drawer sessions to read (must be in your scope)'),
      page: z.number().int().positive().optional().describe('Page (default 1)'),
      pageSize: z.number().int().positive().max(50).optional().describe('Sessions per page (default 20, max 50)'),
      sessionId: z.string().optional().describe('Only this session (required with llegoDespuesCursor)'),
      llegoDespuesCursor: z
        .string()
        .optional()
        .describe("Next page of that session's «llegó después» list: pass its `llegoDespuesSiguiente` value, with sessionId"),
    },
    async ({ venueId, page, pageSize, sessionId, llegoDespuesCursor }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('shifts:read', venueId)
      const puedeVerEsperado = guard.tienePermiso('cash-drawer:view-expected', venueId)
      // Codex v12 r1 #7: la página siguiente de «Llegó después» de UNA sesión, con el mismo cursor que el DASHBOARD.
      const pagina = {
        page: page ?? 1,
        pageSize: pageSize ?? 20,
        ...(sessionId ? { sesionId: sessionId } : {}),
        ...(llegoDespuesCursor ? { llegoDespuesCursor } : {}),
      }
      return text({ venueId, ...(await getDrawerSessions(venueId, pagina, puedeVerEsperado)) })
    },
  )

  server.tool(
    'list_cash_drawer_no_sale_opens',
    'Times someone tapped «Abrir cajón» on the POS WITHOUT a sale (to open the PHYSICAL cash drawer) for a venue you can access, newest first: who did it, when, on which device, and who authorized it with their PIN if one was asked (anyone with the permission, not necessarily a manager: never state their role). `result` is what the device knows: SENT = the device handed the order over to the printer or its queue without an error (it proves neither that the printer executed it nor that the drawer opened), FAILED = the device got an error sending it, UNKNOWN = no answer (the printer never replied or the app closed midway). Never state as a fact that the drawer opened. `uploadedByName` = someone else was signed in when it reached the server. `receivedAt` = when it reached us (a device without internet uploads later, so an EMPTY list never proves nobody opened the drawer); `openedAtIsArrival` true = the device clock was not credible and `openedAt` is the arrival time. It does NOT include drawers opened by a cash payment or with the physical key, and it moves no money. Requires `cash-drawer:view-expected`.',
    {
      venueId: z.string().describe('Venue whose drawer openings to read (must be in your scope)'),
      page: z.number().int().positive().optional().describe('Page (default 1)'),
      pageSize: z.number().int().positive().max(50).optional().describe('Openings per page (default 20, max 50)'),
    },
    async ({ venueId, page, pageSize }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('cash-drawer:view-expected', venueId)
      return text({ venueId, ...(await listarCajonSinVenta(venueId, { page: page ?? 1, pageSize: pageSize ?? 20 })) })
    },
  )

  server.tool(
    'cash_closeout',
    'Cash register closeout (corte de caja) for a venue you can access. Two parts: (1) the cash EXPECTED in the drawer RIGHT NOW since the last cut — the sum of completed cash payments minus cash refunds — with how many cash transactions and whether a cut is due; and (2) the history of past closeouts, each showing expected vs the actual counted amount, the variance (faltante if negative / sobrante if positive), the deposit method, who closed it and when. Answers "¿cuánto efectivo debería haber en caja?", "¿cuál fue el corte de hoy/ayer?", "¿hubo faltante o sobrante?". Pass venueId. Read-only; requires the settlements:read permission.',
    {
      venueId: z.string().describe('Venue whose cash closeout to read (must be in your scope)'),
      limit: z.number().int().positive().max(50).optional().describe('How many past closeouts to list (default 10)'),
    },
    async ({ venueId, limit }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('settlements:read', venueId) // same gate as the dashboard cash-closeouts endpoints
      const [expected, history, cajas] = await Promise.all([
        getExpectedCashAmount(venueId),
        getCloseoutHistory(venueId, 1, limit ?? 10),
        // Varias cajas (aditivo, Task 11): el corte de HOY por caja, en pesos, con el mismo conteo ciego que el cierre del día. Si falla,
        // el corte viaja como antes, sin él (ausente = «sin dato»).
        (async () => porCajaDeHoy(venueId, guard.tienePermiso('cash-drawer:view-expected', venueId)))().catch((error: unknown) => {
          logger.error('[cash_closeout] no se pudo leer el corte por caja; viaja sin él', { venueId, error })
          return null
        }),
      ])
      const pesosOrNull = (cents: number | null | undefined) => (cents === null || cents === undefined ? null : cents / 100)
      return text({
        venueId,
        // What SHOULD be in the drawer now, before the next cut.
        currentDrawer: {
          expectedCash: round2(expected.expectedAmount),
          cashTransactions: expected.transactionCount,
          sinceLastCloseout: expected.periodStart.toISOString(),
          daysSinceLastCloseout: expected.daysSinceLastCloseout,
          hasPriorCloseouts: expected.hasCloseouts,
          needsCloseout: expected.needsCloseout, // true only when there is real cash activity to cut
        },
        totalCloseouts: history.pagination.total,
        recentCloseouts: history.data.map(c => ({
          id: c.id,
          periodStart: c.periodStart.toISOString(),
          periodEnd: c.periodEnd.toISOString(),
          expected: money(c.expectedAmount),
          actual: money(c.actualAmount),
          variance: money(c.variance), // negative = faltante, positive = sobrante
          variancePercent: money(c.variancePercent),
          depositMethod: c.depositMethod,
          closedBy: c.closedBy ? `${c.closedBy.firstName} ${c.closedBy.lastName}`.trim() : null,
          notes: c.notes ?? null,
          at: c.createdAt.toISOString(),
        })),
        ...(cajas
          ? {
              // Hoy (día de negocio), una fila por caja. «debeHaber», «diferencia» y «enCurso» van null sin cash-drawer:view-expected.
              porCaja: cajas.porCaja.map(f => ({
                cajaId: f.cajaId,
                nombre: f.nombre,
                abierta: f.abierta,
                debeHaber: pesosOrNull(f.debeHaberCents),
                contado: pesosOrNull(f.contadoCents),
                diferencia: pesosOrNull(f.diferenciaCents),
                enCurso: pesosOrNull(f.enCursoCents),
              })),
              // El efectivo de hoy que no entró a ninguna caja (aparatos en «Ninguna», cobrado sin caja abierta), con signo.
              ...(cajas.sinCajaCents !== undefined ? { sinCaja: cajas.sinCajaCents / 100 } : {}),
            }
          : {}),
      })
    },
  )

  server.tool(
    'list_cash_without_drawer',
    'Cash collected (or refunded) on one business day of a venue you can access that did NOT land in any cash drawer ("efectivo sin corte"): devices set to no drawer, cash taken with no drawer open, a terminal shift with no drawer linked. Each row: whether it is a sale or a refund, the signed amount in pesos (refunds negative), the time it was charged (device time when it sent one) and when it reached the server, the order, the device, who charged it, its component key (`llave`) and whether it is cash held for a third party such as a delivery app (`porCuentaDeTercero`). `total` and `count` are the exact totals for the whole day even when the list is paged. Answers "¿qué efectivo no entró a ninguna caja hoy?", "¿por qué no cuadra el cierre del día?". Pass venueId; `date` (YYYY-MM-DD, 4:00 to 4:00 in the venue time zone) defaults to today; page with `cursor` from `next`. Read-only.',
    {
      venueId: z.string().describe('Venue to read (must be in your scope)'),
      date: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe('Business day YYYY-MM-DD (default: today)'),
      cursor: z.string().optional().describe('`next` from the previous page'),
      limit: z.number().int().positive().max(100).optional().describe('Rows per page (default 50, max 100)'),
    },
    async ({ venueId, date, cursor, limit }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('payments:read', venueId) // same gate as the POS and dashboard lists
      const r = await listarEfectivoSinCorte(venueId, { fecha: date, cursor, limite: limit })
      return text({
        venueId,
        date: r.fecha,
        // hz:de3ca3e4:D1 (v12.3, aditivo): el día de negocio aplicado, con el mismo nombre que la lista del POS y del DASHBOARD.
        fecha: r.fecha,
        from: r.desde,
        to: r.hasta,
        total: r.totalCents / 100,
        count: r.cuenta,
        rows: r.renglones.map(f => ({
          paymentId: f.paymentId,
          kind: f.tipo === 'DEVOLUCION' ? 'refund' : 'sale',
          amount: f.montoCents / 100,
          chargedAt: f.hora,
          receivedAt: f.horaDeRegistro,
          orderId: f.orderId,
          device: f.aparato,
          chargedBy: f.cobradoPor,
          // v12.3 B12: la llave del componente (venta, devolución o la parte de un tercero) y si es efectivo por cuenta de un tercero.
          llave: f.llave,
          porCuentaDeTercero: f.porCuentaDeTercero ?? false,
        })),
        next: r.siguiente,
      })
    },
  )

  const mxn = new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN' })

  server.tool(
    'correct_cash_count',
    "Corrects the counted cash (efectivo contado) of an ALREADY CLOSED cash closeout (corte). Writes signed money: the shift and its physical drawer change together, and the difference is recalculated from the drawer's movements (counted − expected), the same way a late cash movement recalculates a closed drawer. Confirm-gated: call WITHOUT confirm first to get a preview, show it to the user, then call again with confirm:true and send back the preview's expectedCurrentCount, expectedResultingDifference and expectedCorrectionCount unchanged. Needs shifts:update. Fails with CASH_COUNT_CHANGED if the count moved since the preview.",
    {
      venueId: z.string().describe('Venue that owns the shift (must be in your scope)'),
      shiftId: z.string().describe('The closed shift (turno) whose counted cash to correct'),
      countedCash: z.number().min(0).max(99999999.99).describe('Efectivo realmente contado, en pesos (máximo 2 decimales)'),
      reason: z.string().max(300).describe('Motivo de la corrección (de 3 a 300 caracteres); queda en la bitácora'),
      expectedCurrentCount: z.number().optional().describe('From the preview: the counted cash before the correction'),
      expectedResultingDifference: z.number().optional().describe('From the preview: the difference after the correction'),
      expectedCorrectionCount: z.number().optional().describe('From the preview: how many corrections the shift already had'),
      confirm: z.boolean().optional().describe('true only after the user approved the preview'),
    },
    async ({
      venueId,
      shiftId,
      countedCash,
      reason,
      expectedCurrentCount,
      expectedResultingDifference,
      expectedCorrectionCount,
      confirm,
    }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('shifts:update', venueId)
      try {
        if (confirm !== true) {
          normalizeCorrectionInput({ countedCash, reason }) // the preview has no reason: validate it here so a bad one fails early
          const p = await previewCashCountCorrection(venueId, shiftId, countedCash)
          return text({
            ok: false,
            requiresConfirmation: true,
            expectedCurrentCount: p.countedBefore,
            expectedResultingDifference: p.differenceAfter,
            expectedCorrectionCount: p.correctionsBefore,
            preview: p,
            message: `Contado ${mxn.format(p.countedBefore)} → ${mxn.format(p.countedAfter)} · ${describeDifference(p.differenceBefore)} → ${describeDifference(p.differenceAfter)}. Vuelve a llamar con confirm:true para guardar.`,
          })
        }
        const missing = (
          [
            ['expectedCurrentCount', expectedCurrentCount],
            ['expectedResultingDifference', expectedResultingDifference],
            ['expectedCorrectionCount', expectedCorrectionCount],
          ] as const
        ).find(([, v]) => v === undefined)
        if (missing) return text({ ok: false, needsInput: true, field: missing[0] })
        const result = await correctCashCount({
          venueId,
          shiftId,
          countedCash,
          reason,
          expectedCurrentCount: expectedCurrentCount!,
          expectedResultingDifference: expectedResultingDifference!,
          expectedCorrectionCount: expectedCorrectionCount!,
          staffId: scope.staffId,
          source: 'MCP',
          provenance: await mcpProvenance(scope),
        })
        // No auditMcpWrite: the service already writes its own ActivityLog row (with the MCP provenance), as cancel_unpaid_order.
        return text({ ok: true, ...result })
      } catch (err) {
        if (err instanceof AppError) return text({ ok: false, code: err.code, error: err.message })
        throw err
      }
    },
  )
}
