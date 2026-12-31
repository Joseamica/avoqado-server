import { operationHash } from '@/utils/operationHash'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { enlaceParaQuienInvita } from '@/services/dashboard/enlaceDeInvitacion'
import { z } from 'zod'
import prisma from '@/utils/prismaClient'
import type { McpScope } from '../scope'
import { createGuard } from '../guard'
import { requireWriteScopeAlways } from '../requireWriteScopeAlways'
import { personSearchWhere } from '../personSearch'
import { cayoEnOtro } from '../loQueSeVio'
import { noSePuede, text } from '../respond'
import { auditMcpWrite } from '../audit'
import {
  inviteTeamMember,
  puedeInvitarComoDuenaDeLaOrg,
  SOLO_EL_DUENO_DE_LA_ORG,
  updateTeamMember,
  exigirCorreoParaInvitar,
  exigirCambioDePuestoOEstado,
} from '@/services/dashboard/team.dashboard.service'
import { ROLE_HIERARCHY } from '@/lib/permissions'
import { motivoPinNuevoInvalido } from '@/schemas/common/pin.schema'
import { StaffRole } from '@prisma/client'
import type { DescansoCorregido } from '@/services/dashboard/descansoCorregido.service'
import { DateTime } from 'luxon'
import { asignacionesVigentes } from '@/services/dashboard/rh/asignaciones.service'
import { pagoGenericoPermitido } from '@/services/dashboard/rh/marcaBlanca'
import { hoyDeLaSede } from '@/services/dashboard/rh/vigencias'

// SUPERADMIN deliberately excluded — an agent must never be able to grant it.
const INVITE_ROLE_MAP: Record<string, StaffRole> = {
  owner: StaffRole.OWNER,
  admin: StaffRole.ADMIN,
  manager: StaffRole.MANAGER,
  cashier: StaffRole.CASHIER,
  waiter: StaffRole.WAITER,
  kitchen: StaffRole.KITCHEN,
  host: StaffRole.HOST,
  viewer: StaffRole.VIEWER,
}

/** Las horas que escribe la IA, en la zona del negocio: sólo lo que la confirmación puede enseñar igual. */
function horasDelNegocio(horas: string[], zone: string): { fechas: DateTime[] } | { error: string } {
  // Sólo lo que se pide: una zona entre corchetes se confirmaba en ESA zona y se guardaba otra hora; los segundos no se enseñaban.
  const formato = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:00(\.0+)?)?(Z|[+-]\d\d(:?\d\d)?)?$/
  const mal = { error: 'Escribe las horas como AAAA-MM-DDTHH:mm.' }
  if (!horas.every(h => formato.test(h))) return mal
  // Sin desfase, una hora que pasó dos veces es siempre la primera: Luxon la elige según la hora de ahora, y repetir guardaba otra.
  const fechas = horas.map(h => {
    const d = DateTime.fromISO(h, { zone, setZone: true }) // con desfase escrito, su zona es ese desfase
    return d.zone.isUniversal ? d.setZone(zone) : d.getPossibleOffsets()[0]
  })
  if (!fechas.every(d => d.isValid)) return mal
  // La noche en que se adelanta el reloj, Luxon cambia la hora que no existió por otra: se dice, no se guarda.
  const noEs = horas.find((h, i) => !h.startsWith(fechas[i].toFormat("yyyy-MM-dd'T'HH:mm")))
  if (noEs) {
    return { error: `${noEs}: esa hora no existe en el reloj del negocio (la noche en que se adelanta, una hora no pasa). ¿Qué hora fue?` }
  }
  return { fechas }
}

/** La noche en que se atrasa el reloj, una hora pasa dos veces y la confirmación no las distingue: se hace en el panel. */
function pasoDosVeces(fechas: DateTime[]) {
  const doble = fechas.find(d => d.getPossibleOffsets().length > 1)
  if (!doble) return null
  return text({
    ok: false,
    error: `Esa noche las ${doble.toFormat('HH:mm')} pasaron dos veces (se atrasó el reloj). Hazlo en el panel, en Asistencia.`,
  })
}

/** Nómina y las horas extra dejan fuera una checada rechazada: ahí no se promete que cambie lo que se paga. */
const RECHAZADA = 'Está rechazada: sus horas no cuentan en la nómina.'
/** Contesta con lo que de verdad quedó, no con lo que decía la vista previa: la pudieron rechazar en ese mismo instante. */
const loQueQuedo = ({ repetida, rechazada, ...checada }: DescansoCorregido, yaEstaba: string) =>
  text({ ok: true, [yaEstaba]: repetida, ...checada, ...(rechazada && { message: RECHAZADA }) })

/** 8.5 → «8 h 30 min». */
const enHoras = (horas: number) => {
  const min = Math.round(horas * 60)
  return min % 60 ? `${Math.floor(min / 60)} h ${min % 60} min` : `${min / 60} h`
}

/**
 * RH fase 1a: puestos vigentes HOY de una página de personas, con UNA consulta por lote (asignacionesVigentes), nunca una
 * por persona. En una sucursal de marca blanca RH no se muestra: devuelve null y la respuesta no lleva `puestos`.
 */
async function puestosVigentes(venueId: string, staffIds: string[]) {
  if (staffIds.length === 0 || !(await pagoGenericoPermitido(venueId))) return null
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
  const vigentes = await asignacionesVigentes(venueId, staffIds, hoyDeLaSede(venue?.timezone ?? 'America/Mexico_City'))
  return (staffId: string) =>
    (vigentes.get(staffId) ?? []).map(a => ({
      assignmentId: a.id,
      positionId: a.positionId,
      nombre: a.positionName,
      relacion: a.relation ?? 'Sin definir',
      desde: a.effectiveFrom,
    }))
}

export function registerStaffTools(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)

  server.tool(
    'who_is_late_now',
    'Who SHOULD already be at work RIGHT NOW and has not clocked in yet, for ONE venue. Answers "\u00bfya llegaron todos?", "\u00bfqui\u00e9n falta?", "\u00bfqui\u00e9n falta por llegar?" while the day is still happening \u2014 the attendance report answers the same question AFTER the fact. Uses the venue schedule (fixed roster, rotating shifts and exceptions) plus the venue tolerance in minutes; someone without a schedule is never judged, and a day off is never judged. Read-only.',
    {
      venueId: z.string().describe('Venue (must be in your scope)'),
    },
    async ({ venueId }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('attendance:read', venueId)
      const { quienVaTarde } = await import('../../services/dashboard/attendanceLiveAlert')
      return text(await quienVaTarde(venueId, new Date()))
    },
  )

  server.tool(
    'work_shifts',
    "Rotating WORK shifts: the venue's shift templates (e.g. Abre 08–16, Cierre 11–19) and the person×day assignments for a date range (max 31 days), with DRAFT/PUBLISHED status. Only PUBLISHED assignments count for attendance and commissions, and only when the venue enabled rotating shifts. Read-only. Pass venueId, from and to (YYYY-MM-DD).",
    {
      venueId: z.string().describe('Venue (must be in your scope)'),
      from: z.string().describe('Start date YYYY-MM-DD'),
      to: z.string().describe('End date YYYY-MM-DD (max 31 days)'),
    },
    async ({ venueId, from, to }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('attendance:read', venueId)
      const { listTemplates, getAssignments } = await import('../../services/dashboard/workShift.service')
      const settings = await prisma.venueSettings.findUnique({ where: { venueId }, select: { rotatingShiftsEnabled: true } })
      const [templates, assignments] = await Promise.all([listTemplates(venueId, true), getAssignments(venueId, from, to)])
      return text({ venueId, rotatingShiftsEnabled: settings?.rotatingShiftsEnabled ?? false, templates, assignments })
    },
  )

  server.tool(
    'list_staff',
    'List the team (roster) of a venue you can access: each member\'s membership id, staff id, name, role and whether their account is active. The IDs can be passed to reservation staff/schedule tools. Optionally filter by name or only active members. Pass venueId. Answers "who works here / who is on my team?". For sales performance use staff_ranking instead. Cada persona trae sus puestos vigentes hoy (nombre, relación —«Sin definir» si no se ha indicado— y desde cuándo; no se incluyen en sucursales de marca blanca) con los ids para terminar una asignación.',
    {
      venueId: z.string().describe('Venue whose team to list (must be in your scope)'),
      search: z.string().optional().describe('Filter by name (partial, case-insensitive)'),
      activeOnly: z.boolean().optional().describe('Only active accounts'),
      limit: z.number().int().positive().max(200).optional().describe('Max members to return (default 200)'),
      offset: z.number().int().min(0).optional().describe('Offset from the previous page'),
    },
    async ({ venueId, search, activeOnly, limit, offset = 0 }) => {
      const where = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('teams:read', venueId) // read gate — mirror the dashboard's checkPermission
      const filter = {
        ...where,
        ...(activeOnly || search
          ? {
              staff: {
                ...(activeOnly ? { active: true } : {}),
                ...(search
                  ? {
                      ...personSearchWhere(search),
                    }
                  : {}),
              },
            }
          : {}),
      }
      const total = await prisma.staffVenue.count({ where: filter })
      const rows = await prisma.staffVenue.findMany({
        where: filter,
        select: { id: true, staffId: true, role: true, staff: { select: { firstName: true, lastName: true, active: true } } },
        orderBy: [{ role: 'asc' }, { staff: { firstName: 'asc' } }, { id: 'asc' }],
        skip: offset,
        take: limit ?? 200,
      })
      const puestosDe = await puestosVigentes(
        venueId,
        rows.map(r => r.staffId),
      )
      return text({
        venueId,
        count: rows.length,
        total,
        hasMore: offset + rows.length < total,
        nextOffset: offset + rows.length < total ? offset + rows.length : null,
        staff: rows.map(r => ({
          staffVenueId: r.id,
          staffId: r.staffId,
          name: `${r.staff.firstName} ${r.staff.lastName}`.trim(),
          role: r.role,
          active: r.staff.active,
          ...(puestosDe ? { puestos: puestosDe(r.staffId) } : {}),
        })),
      })
    },
  )

  server.tool(
    'attendance_payroll_summary',
    "Fase 3 del checador — payroll bridge for ONE venue: per-person period numbers a payroll needs (scheduled/worked days, late days + minutes, absences BY TYPE — vacation, paid/unpaid leave, sick leave, justified — and worked hours). ALSO returns OVERTIME. Overtime is AUTHORIZED, not automatic: overtimeMinutes is what the clock MEASURED, and it splits into overtimeApprovedMinutes (someone signed off), overtimePendingMinutes (nobody has reviewed it yet — chase these, unpaid hours must never be invisible) and overtimeDeniedMinutes (reviewed and refused). overtimeWeeks breaks the APPROVED minutes down week by week; a week the requested range does not fully cover is flagged `parcial`, meaning its total can still grow. overtimeDaysToReview lists days whose clock-out changed AFTER being authorized. Overtime counts ONLY time worked AFTER the scheduled end, minus breaks taken in that window — arriving early is not overtime. 🔴 Avoqado does NOT apply Mexican labour law to these numbers: it does not split them into double/triple pay rates and it does not judge whether the art. 66 caps were exceeded. Those limits changed on 1-May-2026 and keep changing yearly until 2030, and getting them wrong would give the owner false comfort about compliance. Report the MINUTES and say plainly that the rate and any legal assessment belong to the venue's payroll system or its accountant. Never state or imply that a week is or is not legally compliant. Use approve_overtime to authorize. Same permission as the dashboard payroll view.",
    {
      venueId: z.string().describe('Venue whose payroll summary to read (must be in your scope)'),
      startDate: z.string().describe('Period start, YYYY-MM-DD (venue-local)'),
      endDate: z.string().describe('Period end, YYYY-MM-DD (max 92 days)'),
    },
    async ({ venueId, startDate, endDate }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('attendance:read', venueId)
      const { getPayrollSummary } = await import('../../services/dashboard/attendancePayroll.service')
      const summary = await getPayrollSummary(venueId, startDate, endDate)
      return text(summary)
    },
  )

  server.tool(
    'approve_overtime',
    'Authorize the overtime worked by ONE person on ONE day, so it can be paid. The founder decided overtime is NOT paid just because the clock measured it: someone authorizes it, and only the authorized minutes count as payable. You may authorize LESS than measured (partial: "she stayed 2 h, I approve 1 h") but NEVER more — the server recomputes what the clock actually measured and rejects anything above it. Authorizing 0 means reviewed and DENIED, which is different from not reviewed (no record) — unreviewed overtime shows up as PENDING in attendance_payroll_summary so unpaid hours can never be invisible. Re-authorizing the same day CORRECTS the previous decision, it does not add to it. Two-step: the first call returns a preview WITH an expectedSourceFingerprint, and the second call must send that value back together with confirm:true — that is what guarantees you are signing the workday you actually reviewed and not whatever the punches say by then.',
    {
      venueId: z.string().describe('Venue where the person works (must be in your scope)'),
      staffVenueId: z.string().describe('Membership id of the person (staffVenueId from attendance_payroll_summary), NOT the staffId'),
      date: z.string().describe('Day of the SHIFT, YYYY-MM-DD (venue-local)'),
      minutesApproved: z.number().int().min(0).describe('Minutes to authorize. 0 = reviewed and denied'),
      note: z.string().max(500).optional().describe('Why (optional) — kept in the audit trail'),
      expectedUpdatedAt: z
        .string()
        .optional()
        .describe(
          'REQUIRED to change a day that is already authorized: the updatedAt you saw (from attendance_payroll_summary). Without it the change is refused, so two people cannot silently overwrite each other',
        ),
      expectedSourceFingerprint: z
        .string()
        .optional()
        .describe(
          'REQUIRED to write: the `expectedSourceFingerprint` the PREVIEW returned. It identifies the exact workday you reviewed (punches, breaks, schedule, timezone). If the punches changed since the preview, the write is refused instead of signing hours nobody looked at — run the preview again and use the new value.',
        ),
      confirm: z.boolean().optional().describe('Set true to actually write; without it you get a preview'),
    },
    async ({ venueId, staffVenueId, date, minutesApproved, note, confirm, expectedUpdatedAt, expectedSourceFingerprint }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      // Firmar lo que se paga NO es leer un reporte: `:manage`, que los roles de piso no tienen.
      guard.requirePermission('attendance:manage', venueId)
      // 🔴 Y el scope OAuth de ESCRITURA, sin depender del interruptor de despliegue. El guard
      // general es observar-y-permitir a propósito (para no romper conexiones al desplegar),
      // pero un token de sólo lectura que firma nómina es un agujero, no un riesgo de rollout.
      // Hallazgo #6 de la auditoría de Codex (29-ago-2026).
      requireWriteScopeAlways(scope, 'attendance:manage', 'mueve dinero de nómina')

      const { approveOvertime, exigirMinutosTrabajados } = await import('../../services/dashboard/overtimeApproval.service')

      // Confirmación de dos pasos: esto decide cuánto se le paga a una persona, y lo dispara un
      // modelo interpretando una petición vaga. La vista previa enseña el ANTES y el DESPUÉS.
      if (!confirm) {
        // 🔴 `getAttendanceReport`, NO `buildAttendanceGrid`: la rejilla cruda nace siempre con
        // `overtimeApprovedUpdatedAt` en null —lo rellena el reporte al cruzar con las
        // autorizaciones guardadas—, así que la vista previa devolvía null y CUALQUIER
        // corrección por MCP recibía conflicto para siempre (4ª auditoría de Codex,
        // 31-ago-2026, P1 #4). La primera autorización funcionaba; cambiarla, nunca.
        const { getAttendanceReport } = await import('../../services/dashboard/attendance.dashboard.service')
        const { rows } = await getAttendanceReport(venueId, date, date)
        const celda = rows.find(c => c.staffVenueId === staffVenueId && c.date === date)
        if (!celda) return text({ ok: false, error: 'No encontré a esa persona ese día en este negocio.' })
        const no = await noSePuede(() => exigirMinutosTrabajados(celda.overtimeMinutes, minutesApproved))
        if (no) return no
        // 🔴 La vista previa DEVUELVE la huella de la jornada que acaba de enseñar, y la
        // confirmación tiene que devolvérnosla. Sin este ida y vuelta, entre la previa y el
        // confirm alguien puede cambiar las checadas y el segundo paso firmaría una jornada
        // que nadie miró (3ª auditoría de Codex, 31-ago-2026, P1 #2).
        return text({
          ok: false,
          requiresConfirmation: true,
          preview: {
            persona: celda.name,
            dia: date,
            minutosMedidos: celda.overtimeMinutes,
            minutosAAutorizar: minutesApproved,
          },
          expectedSourceFingerprint: celda.overtimeFingerprint,
          expectedUpdatedAt: celda.overtimeApprovedUpdatedAt,
          message:
            `Vas a autorizar ${minutesApproved} de los ${celda.overtimeMinutes} minutos extra que ` +
            `${celda.name} trabajó el ${date}. Eso es lo que saldrá hacia la nómina. ` +
            `Confirma con confirm:true y devuelve el expectedSourceFingerprint de esta respuesta ` +
            `(y el expectedUpdatedAt si el día ya estaba autorizado).`,
        })
      }

      const r = await approveOvertime({
        venueId,
        staffVenueId,
        date,
        minutesApproved,
        approvedById: scope.staffId,
        note,
        expectedUpdatedAt,
        expectedSourceFingerprint,
        source: 'customer-mcp',
      })
      return text({ ok: true, ...r })
    },
  )

  server.tool(
    'venue_attendance',
    'Attendance (time clock) of ONE venue you can access: who is clocked in RIGHT NOW, and the clock-in/clock-out records for a date range with hours worked, break minutes and whether a manager already approved or rejected each one. Answers "\u00bfqui\u00e9n est\u00e1 trabajando ahora?", "\u00bfa qu\u00e9 hora lleg\u00f3 Ana?", "\u00bfqu\u00e9 checadas faltan por aprobar?". Staff clock in on the venue terminal or app \u2014 this tool only READS. clockInFromDeviceClock / clockOutFromDeviceClock / breaksFromDeviceClock = recorded offline with the device\u2019s own clock, so the time is unconfirmed. In breaks, meal = the shift\u2019s meal (45 minutes at most); mealClosedItself = its end was never marked. Pass venueId; omit dates for today. For an ORGANIZATION-wide roll-up with late/absent status, white-label operators have staff_attendance instead.',
    {
      venueId: z.string().describe('Venue whose attendance to read (must be in your scope)'),
      onlyActive: z.boolean().optional().describe('Only who is clocked in right now (ignores the date range)'),
      startDate: z.string().optional().describe('Range start, YYYY-MM-DD (defaults to today)'),
      endDate: z.string().optional().describe('Range end, YYYY-MM-DD (defaults to today)'),
      pendingOnly: z.boolean().optional().describe('Only finished shifts still awaiting a manager decision'),
      limit: z.number().int().positive().max(200).optional().describe('Max records to return (default 100)'),
    },
    async ({ venueId, onlyActive, startDate, endDate, pendingOnly, limit }) => {
      const where = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      // Same gate as the dashboard route: the roles that review attendance, not the ones that clock in.
      guard.requirePermission('tpv-time-entries:read', venueId)

      if (onlyActive) {
        const active = await prisma.timeEntry.findMany({
          where: { ...where, status: { in: ['CLOCKED_IN', 'ON_BREAK'] } },
          select: { id: true, clockInTime: true, status: true, staff: { select: { firstName: true, lastName: true } } },
          orderBy: { clockInTime: 'asc' },
        })
        return text({
          venueId,
          count: active.length,
          onShift: active.map(e => ({
            timeEntryId: e.id,
            name: `${e.staff.firstName} ${e.staff.lastName}`.trim(),
            since: e.clockInTime,
            onBreak: e.status === 'ON_BREAK',
          })),
        })
      }

      const venue = await prisma.venue.findUnique({
        where: { id: venueId },
        select: { timezone: true, settings: { select: { salidaOlvidadaCorte: true } } },
      })
      const timezone = venue?.timezone || 'America/Mexico_City'
      const from = startDate ? DateTime.fromISO(startDate, { zone: timezone }).startOf('day').toJSDate() : undefined
      const to = endDate ? DateTime.fromISO(endDate, { zone: timezone }).endOf('day').toJSDate() : undefined

      const rows = await prisma.timeEntry.findMany({
        where: {
          ...where,
          ...(from || to ? { clockInTime: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } } : {}),
          ...(pendingOnly ? { validationStatus: 'PENDING', clockOutTime: { not: null } } : {}),
        },
        select: {
          id: true,
          clockInTime: true,
          clockOutTime: true,
          totalHours: true,
          breakMinutes: true,
          status: true,
          validationStatus: true,
          autoClockOut: true,
          salidaOlvidada: true,
          clockInOrigenHora: true,
          clockOutOrigenHora: true,
          _count: { select: { breaks: { where: { horaDelAparato: true } } } },
          agregadaAMano: true,
          notes: true,
          breaks: {
            select: { id: true, startTime: true, endTime: true, corregidoAt: true, llaveInicio: true, llaveFin: true },
            orderBy: { startTime: 'asc' },
            take: 50,
          },
          staff: { select: { firstName: true, lastName: true } },
        },
        orderBy: { clockInTime: 'desc' },
        take: limit ?? 100,
      })

      const { descansoQuitado } = await import('../../services/dashboard/descansoCorregido.service')
      const { queComidaEs, sinRegreso } = await import('../../services/shared/toquesDeDescanso')
      const deComida = await queComidaEs(
        prisma,
        rows.flatMap(r => r.breaks),
      )
      return text({
        venueId,
        // A qué hora se da por olvidada una salida en esta sucursal (la elige en Equipo → Asistencia; de fábrica, 04:00).
        forgottenClockOutCutoff: venue?.settings?.salidaOlvidadaCorte ?? '04:00',
        count: rows.length,
        entries: rows.map(r => ({
          timeEntryId: r.id,
          name: `${r.staff.firstName} ${r.staff.lastName}`.trim(),
          clockIn: r.clockInTime,
          clockOut: r.clockOutTime,
          hours: r.totalHours == null ? null : Number(r.totalHours),
          breakMinutes: r.breakMinutes ?? 0,
          // meal = su comida del turno (45 minutos a lo más); mealClosedItself = no marcó el fin y se cerró sola a los 45.
          // end null = sin terminar. noReturnMarked = lo inició, no marcó su regreso y luego marcó otra cosa: no se descontó y falta corregirlo.
          breaks: r.breaks
            .filter(b => !descansoQuitado(b))
            .map(b => {
              const { comida, seCerroSola } = deComida(b)
              return {
                breakId: b.id,
                start: b.startTime,
                end: b.endTime,
                ...(sinRegreso(b) && { noReturnMarked: true }),
                ...(comida && { meal: true, mealClosedItself: seCerroSola }),
              }
            }),
          stillIn: r.clockOutTime === null,
          autoClosedBySystem: r.autoClockOut,
          // «Salida olvidada · revisar»: no marcó salida y el sistema la cerró (con la salida de su horario o en 0 h).
          forgottenClockOutNeedsReview: r.salidaOlvidada,
          // La checada se guardó sin internet y su hora sale del reloj del aparato, que se pudo mover (hz:45c542ef:D4).
          clockInFromDeviceClock: r.clockInOrigenHora === 'RELOJ_DEL_CELULAR',
          clockOutFromDeviceClock: r.clockOutOrigenHora === 'RELOJ_DEL_CELULAR',
          breaksFromDeviceClock: r._count.breaks > 0,
          // La agregó un gerente: la persona no la marcó en ningún aparato. Quién, cuándo y por qué, en su nota.
          addedByManager: r.agregadaAMano,
          ...(r.agregadaAMano ? { addedNote: r.notes } : {}),
          review: r.validationStatus,
        })),
      })
    },
  )

  server.tool(
    'add_time_entry',
    'Add the workday ONE person forgot to clock (or could not clock because the device was down): clock-in, clock-out and the reason. It counts in punctuality and payroll like any other record, and it is stored as added by hand, with who added it and why. It does NOT replace the clock and does NOT edit an existing record: if the person already has a record that overlaps, the request is refused and says which one. Nobody can add their own. Answers "a Ana se le olvidó checar el viernes, trabajó de 9 a 6". Two-step: the first call returns a preview, confirm:true writes it. Sending the same hours twice does not create a second record.',
    {
      venueId: z.string().describe('Venue where the person worked (must be in your scope)'),
      staffId: z.string().describe('Staff id, from list_staff'),
      clockIn: z
        .string()
        .describe(
          'Clock-in, venue-local: YYYY-MM-DDTHH:mm. Add the offset (e.g. -08:00) only for an hour that happened twice (clocks went back)',
        ),
      clockOut: z.string().describe('Clock-out, venue-local: YYYY-MM-DDTHH:mm (the next day if the shift crosses midnight)'),
      reason: z.string().trim().min(3).max(200).describe('Why it is being added by hand; kept with the record'),
      confirm: z.boolean().optional().describe('Set true to actually write; without it you get a preview'),
    },
    async ({ venueId, staffId, clockIn, clockOut, reason, confirm }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('attendance:manage', venueId)
      requireWriteScopeAlways(scope, 'attendance:manage', 'cambia las horas que se pagan en nómina')

      const persona = await prisma.staffVenue.findUnique({
        where: { staffId_venueId: { staffId, venueId } },
        select: { staff: { select: { firstName: true, lastName: true } }, venue: { select: { timezone: true } } },
      })
      if (!persona) return text({ ok: false, error: 'Esa persona no es del equipo de este negocio.' })
      const zone = persona.venue.timezone || 'America/Mexico_City'
      const horas = horasDelNegocio([clockIn, clockOut], zone)
      if ('error' in horas) return text({ ok: false, error: horas.error })
      const [entrada, salida] = horas.fechas
      const { agregarChecada, revisarChecadaAgregada } = await import('../../services/dashboard/checadaAgregada.service')

      if (!confirm) {
        const no = await noSePuede(() =>
          revisarChecadaAgregada(prisma, {
            venueId,
            staffId,
            entrada: entrada.toJSDate(),
            salida: salida.toJSDate(),
            actorStaffId: scope.staffId,
            ahora: new Date(),
          }),
        )
        if (no) return no
        const nombre = `${persona.staff.firstName} ${persona.staff.lastName}`.trim()
        const f = 'dd/MM/yyyy HH:mm'
        return text({
          ok: false,
          requiresConfirmation: true,
          preview: { persona: nombre, entrada: entrada.toFormat(f), salida: salida.toFormat(f), motivo: reason },
          message: `Vas a agregar a mano una checada de ${nombre}: entrada ${entrada.toFormat(f)}, salida ${salida.toFormat(f)}. Cuenta en su puntualidad y en la nómina. Confirma con confirm:true.`,
        })
      }
      const { repetida, ...checada } = await agregarChecada({
        venueId,
        staffId,
        clockInTime: entrada.toJSDate(),
        clockOutTime: salida.toJSDate(),
        motivo: reason,
        actorStaffId: scope.staffId,
        source: 'customer-mcp',
      })
      return text({ ok: true, alreadyExisted: repetida, ...checada })
    },
  )

  server.tool(
    'correct_break',
    'Correct or remove ONE break on a time record: the person forgot to end it, ended it late, or marked it by mistake. Hours worked and payroll are recalculated; it also works while the person is still on shift. For a break that was never marked use add_break. Nobody can correct their own. The original stays in the audit trail with who, when and why. Answers "Raúl olvidó terminar su descanso, volvió a las 2:30". Two-step: the first call returns a preview, confirm:true writes it.',
    {
      venueId: z.string().describe('Venue of the record (must be in your scope)'),
      timeEntryId: z.string().describe('timeEntryId from venue_attendance'),
      breakId: z.string().describe('breakId from venue_attendance'),
      start: z.string().optional().describe('New start, venue-local YYYY-MM-DDTHH:mm. Omit it to keep the current start'),
      end: z.string().optional().describe('New end, venue-local YYYY-MM-DDTHH:mm. Omit it to keep the current end'),
      remove: z.boolean().optional().describe('true removes the break: that time counts as worked. Do not send start or end with it'),
      reason: z.string().trim().min(3).max(200).describe('Why it is being corrected; kept with the record'),
      confirm: z.boolean().optional().describe('Set true to actually write; without it you get a preview'),
      expectedRevision: z
        .string()
        .optional()
        .describe(
          'expectedRevision from the preview, required with confirm:true. If the break changed meanwhile, nothing is written; with anything different from what was previewed (times, remove or reason) you get a new preview',
        ),
    },
    async ({ venueId, timeEntryId, breakId, start, end, remove, reason, confirm, expectedRevision }) => {
      const where = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('attendance:manage', venueId)
      requireWriteScopeAlways(scope, 'attendance:manage', 'cambia las horas que se pagan en nómina')

      const b = await prisma.timeEntryBreak.findFirst({
        where: { id: breakId, timeEntry: { ...where, id: timeEntryId } },
        select: {
          startTime: true,
          endTime: true,
          updatedAt: true,
          timeEntry: {
            select: {
              validationStatus: true,
              staff: { select: { firstName: true, lastName: true } },
              venue: { select: { timezone: true } },
            },
          },
        },
      })
      if (!b) return text({ ok: false, error: 'Ese descanso ya no está en la checada.' })
      if (remove ? start || end : !start && !end) {
        return text({ ok: false, error: 'Di la hora nueva (start o end) o remove:true para quitarlo, no las dos cosas.' })
      }
      const zone = b.timeEntry.venue.timezone || 'America/Mexico_City'
      const horas = horasDelNegocio(
        [start, end].filter((h): h is string => !!h),
        zone,
      )
      if ('error' in horas) return text({ ok: false, error: horas.error })
      const doble = pasoDosVeces(horas.fechas)
      if (doble) return doble
      const inicio = start ? horas.fechas[0].toJSDate() : b.startTime
      const fin = end ? horas.fechas[horas.fechas.length - 1].toJSDate() : b.endTime
      if (!remove && !fin) return text({ ok: false, error: 'Ese descanso sigue sin terminar: di a qué hora terminó (end).' })

      const f = (d: Date | null) => (d ? DateTime.fromJSDate(d, { zone }).toFormat('dd/MM/yyyy HH:mm') : 'sin terminar')
      const queda = remove ? 'sin ese descanso' : `${f(inicio)} a ${f(fin)}`
      const rechazada = b.timeEntry.validationStatus === 'REJECTED'
      // Cómo iba a quedar: si sólo se dijo una hora y otra persona movió la otra, ya no es lo que se enseñó.
      const otro = cayoEnOtro([rechazada, queda])
      if (otro) return otro
      // La versión que se enseñó y la huella de lo que se pidió: confirmar otra hora, otro motivo, o quitarlo, la enseña otra vez.
      const pedido = operationHash({ breakId, remove: remove === true, start, end, reason })
      const vista = `${b.updatedAt.toISOString()}|${pedido}`
      // Se escribe contra lo que se confirmó, no contra lo de ahora: el servicio dice si ya estaba hecho o si cambió.
      const [version, aprobado] = (expectedRevision ?? '').split('|')
      const visto = new Date(version)
      const { corregirDescanso, revisarDescanso } = await import('../../services/dashboard/descansoCorregido.service')
      const despues = remove ? null : { startTime: inicio, endTime: fin! }
      if (!confirm || aprobado !== pedido || Number.isNaN(+visto)) {
        let r!: Awaited<ReturnType<typeof revisarDescanso>>
        const no = await noSePuede(async () => {
          r = await revisarDescanso(prisma, {
            venueId,
            timeEntryId,
            breakId,
            visto: b.updatedAt,
            despues,
            actorStaffId: scope.staffId,
            ahora: new Date(),
          })
        })
        if (no) return no
        if (r.yaEsta) return loQueQuedo(r.yaEsta, 'alreadyDone')
        // Lo que se va a guardar, no lo que se pidió: si el siguiente descanso empieza a segundos, termina ahí.
        const ahora = r.nuevo ? `${f(r.nuevo.startTime)} a ${f(r.nuevo.endTime)}` : queda
        const nombre = `${b.timeEntry.staff.firstName} ${b.timeEntry.staff.lastName}`.trim()
        const antes = b.endTime ? `${f(b.startTime)} a ${f(b.endTime)}` : `${f(b.startTime)}, sin terminar`
        return text({
          ok: false,
          requiresConfirmation: true,
          expectedRevision: vista, // arriba: es lo que el catálogo firma para el paso 2
          preview: { persona: nombre, antes, despues: ahora, motivo: reason },
          message: `Vas a ${remove ? 'quitar' : 'corregir'} el descanso de ${nombre}: antes ${antes}; ${remove ? 'ese tiempo contará como trabajado' : `ahora ${ahora}`}. ${rechazada ? RECHAZADA : 'Cambia sus horas en la nómina.'} Confirma con confirm:true y expectedRevision:'${vista}'.`,
        })
      }
      const quedo = await corregirDescanso({
        venueId,
        timeEntryId,
        breakId,
        visto,
        despues,
        motivo: reason,
        actorStaffId: scope.staffId,
        source: 'customer-mcp',
      })
      return loQueQuedo(quedo, 'alreadyDone')
    },
  )

  server.tool(
    'add_break',
    'Add ONE break that the person took and never marked, on an existing time record. Hours worked and payroll are recalculated; it also works while the person is still on shift. It does NOT change a break that is already there (use correct_break), and nobody can add their own. Who, when and why stay in the audit trail. Answers "Raúl no marcó su comida, fue de 2 a 2:30". Two-step: the first call returns a preview, confirm:true writes it.',
    {
      venueId: z.string().describe('Venue of the record (must be in your scope)'),
      timeEntryId: z.string().describe('timeEntryId from venue_attendance'),
      start: z.string().describe('Start of the break, venue-local YYYY-MM-DDTHH:mm'),
      end: z.string().describe('End of the break, venue-local YYYY-MM-DDTHH:mm (the next day if it crosses midnight)'),
      reason: z.string().trim().min(3).max(200).describe('Why it is being added by hand; kept with the record'),
      confirm: z.boolean().optional().describe('Set true to actually write; without it you get a preview'),
    },
    async ({ venueId, timeEntryId, start, end, reason, confirm }) => {
      const where = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('attendance:manage', venueId)
      requireWriteScopeAlways(scope, 'attendance:manage', 'cambia las horas que se pagan en nómina')

      const e = await prisma.timeEntry.findFirst({
        where: { ...where, id: timeEntryId },
        select: {
          staff: { select: { firstName: true, lastName: true } },
          venue: { select: { timezone: true } },
        },
      })
      if (!e) return text({ ok: false, error: 'No encontramos esa checada.' })
      const zone = e.venue.timezone || 'America/Mexico_City'
      const horas = horasDelNegocio([start, end], zone)
      if ('error' in horas) return text({ ok: false, error: horas.error })
      const doble = pasoDosVeces(horas.fechas)
      if (doble) return doble
      const { agregarDescanso, revisarDescanso } = await import('../../services/dashboard/descansoCorregido.service')
      const pedido = {
        venueId,
        timeEntryId,
        despues: { startTime: horas.fechas[0].toJSDate(), endTime: horas.fechas[1].toJSDate() },
        actorStaffId: scope.staffId,
      }

      let r!: Awaited<ReturnType<typeof revisarDescanso>>
      const no = await noSePuede(async () => {
        r = await revisarDescanso(prisma, { ...pedido, ahora: new Date() })
      })
      if (no) return no
      // La persona sí lo había marcado, o alguien ya lo agregó: no hay nada que confirmar.
      if (r.yaEsta) return loQueQuedo(r.yaEsta, 'alreadyExisted')
      const nombre = `${e.staff.firstName} ${e.staff.lastName}`.trim()
      const cambio = r.cerrada && { antes: enHoras(r.horas ?? 0), ahora: enHoras(r.cerrada.totalHours) }
      const otro = cayoEnOtro([nombre, cambio, r.rechazada])
      if (otro) return otro
      if (!confirm) {
        // Lo que se va a guardar, no lo que se pidió: si el siguiente descanso empieza a segundos, termina ahí.
        const [inicio, fin] = [r.nuevo!.startTime, r.nuevo!.endTime].map(d => DateTime.fromJSDate(d, { zone }).toFormat('dd/MM/yyyy HH:mm'))
        const sus = cambio
          ? `Sus horas trabajadas pasan de ${cambio.antes} a ${cambio.ahora}${r.rechazada ? `. ${RECHAZADA}` : ', y así cuentan en la nómina.'}`
          : 'Sigue en turno: sus horas se calculan cuando marque su salida.'
        return text({
          ok: false,
          requiresConfirmation: true,
          preview: { persona: nombre, inicio, fin, horasTrabajadas: cambio, motivo: reason },
          message: `Vas a agregar un descanso de ${nombre}: ${inicio} a ${fin}. ${sus} Queda anotado por qué: ${reason}.`,
        })
      }
      return loQueQuedo(await agregarDescanso({ ...pedido, motivo: reason, source: 'customer-mcp' }), 'alreadyExisted')
    },
  )

  server.tool(
    'remove_added_time_entry',
    'Remove a time record that a manager ADDED BY HAND by mistake (addedByManager: true in venue_attendance). Records the person clocked themselves can never be removed. What it contained stays in the audit trail. Two-step: the first call returns a preview, confirm:true removes it.',
    {
      venueId: z.string().describe('Venue of the record (must be in your scope)'),
      timeEntryId: z.string().describe('timeEntryId from venue_attendance'),
      confirm: z.boolean().optional().describe('Set true to actually remove it; without it you get a preview'),
      expectedRevision: z
        .enum(['PENDING', 'APPROVED', 'REJECTED'])
        .optional()
        .describe('expectedRevision from the preview, required with confirm:true. If it changed meanwhile, nothing is removed'),
    },
    async ({ venueId, timeEntryId, confirm, expectedRevision }) => {
      const where = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('attendance:manage', venueId)
      requireWriteScopeAlways(scope, 'attendance:manage', 'cambia las horas que se pagan en nómina')

      const { exigirQueSePuedaQuitar, quitarChecadaAgregada } = await import('../../services/dashboard/checadaAgregada.service')
      if (!confirm || !expectedRevision) {
        const e = await prisma.timeEntry.findFirst({
          where: { ...where, id: timeEntryId },
          select: {
            staffId: true,
            clockInTime: true,
            clockOutTime: true,
            agregadaAMano: true,
            validationStatus: true,
            notes: true,
            staff: { select: { firstName: true, lastName: true } },
            venue: { select: { timezone: true } },
          },
        })
        if (!e) return text({ ok: false, error: 'Esa checada ya no está.' })
        const no = await noSePuede(() => exigirQueSePuedaQuitar(e, scope.staffId))
        if (no) return no
        const f = (d: Date | null) =>
          d && DateTime.fromJSDate(d, { zone: e.venue.timezone || 'America/Mexico_City' }).toFormat('dd/MM/yyyy HH:mm')
        const nombre = `${e.staff.firstName} ${e.staff.lastName}`.trim()
        return text({
          ok: false,
          requiresConfirmation: true,
          expectedRevision: e.validationStatus, // arriba: es lo que el catálogo firma para el paso 2
          preview: { persona: nombre, entrada: f(e.clockInTime), salida: f(e.clockOutTime), nota: e.notes },
          message: `Vas a quitar la checada que se agregó a mano a ${nombre} (${f(e.clockInTime)} a ${f(e.clockOutTime)}). ${e.validationStatus === 'REJECTED' ? 'Está rechazada: sus horas ya no cuentan.' : 'Sus horas dejan de contar en la nómina.'} Confirma con confirm:true y expectedRevision:'${e.validationStatus}'.`,
        })
      }
      await quitarChecadaAgregada({ venueId, timeEntryId, actorStaffId: scope.staffId, vista: expectedRevision, source: 'customer-mcp' })
      return text({ ok: true })
    },
  )

  server.tool(
    'staff_documents',
    'Documents on file for ONE team member of a venue you can access: type (ID, CURP, social security, contract, certification…), file name, who uploaded it, when, and its expiry date if it has one. 🔴 This is an EXPENSE of TRUST: the underlying files are personal data, so this tool returns only the METADATA — never the file contents or a download link. Answers "\u00bfya tenemos el contrato de Ana?", "\u00bfa qui\u00e9n le vence un certificado?". Requires the dedicated staff-documents:read permission (OWNER/ADMIN), NOT teams:read. Pass venueId + staffId.',
    {
      venueId: z.string().describe('Venue the person works at (must be in your scope)'),
      staffId: z.string().describe('Staff id, from list_staff'),
      expiringOnly: z.boolean().optional().describe('Only documents with an expiry date already set'),
    },
    async ({ venueId, staffId, expiringOnly }) => {
      const where = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      // Puerta propia: `teams:read` la tiene MANAGER, y un gerente no debe leer el
      // expediente de sus compañeros ni siquiera a través de un agente.
      guard.requirePermission('staff-documents:read', venueId)

      const docs = await prisma.staffDocument.findMany({
        where: {
          ...where,
          staffId,
          deletedAt: null,
          ...(expiringOnly ? { expiresAt: { not: null } } : {}),
        },
        select: {
          id: true,
          type: true,
          label: true,
          fileName: true,
          expiresAt: true,
          createdAt: true,
          uploadedBy: { select: { firstName: true, lastName: true } },
        },
        orderBy: [{ type: 'asc' }, { createdAt: 'desc' }],
      })

      return text({
        venueId,
        staffId,
        count: docs.length,
        // Deliberadamente SIN fileUrl: el agente sabe QUE existe, no puede abrirlo.
        documents: docs.map(d => ({
          documentId: d.id,
          type: d.type,
          label: d.label,
          fileName: d.fileName,
          expiresAt: d.expiresAt,
          uploadedAt: d.createdAt,
          uploadedBy: d.uploadedBy ? `${d.uploadedBy.firstName} ${d.uploadedBy.lastName}`.trim() : null,
        })),
      })
    },
  )

  server.tool(
    'staff_detail',
    'Detail of ONE team member of a venue you can access, found by name: their account status and the role they hold at EACH of your venues where they work. The drill-down after list_staff — answers "¿qué rol tiene Juan? ¿en qué locales trabaja? ¿está activo?". Does NOT expose contact details (email/phone). If the name matches several people it returns them so you can be specific. Incluye sus puestos vigentes hoy en esta sucursal (nombre, relación —«Sin definir» si no se ha indicado— y desde cuándo). Pass venueId + name.',
    {
      venueId: z.string().describe('Venue to search within (must be in your scope)'),
      name: z.string().min(1).describe('Team member name or part of it'),
    },
    async ({ venueId, name }) => {
      const base = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('teams:read', venueId) // read gate — mirror the dashboard's checkPermission
      const matches = await prisma.staffVenue.findMany({
        where: {
          ...base,
          staff: {
            ...personSearchWhere(name),
          },
        },
        select: { staffId: true, staff: { select: { firstName: true, lastName: true, active: true } } },
        take: 5,
      })
      if (matches.length === 0) {
        return text({ found: false, error: `No encontré ningún miembro del equipo que coincida con "${name}" en este local.` })
      }
      if (matches.length > 1) {
        return text({
          found: false,
          ambiguous: true,
          error: `"${name}" coincide con varias personas — sé más específico.`,
          matches: matches.map(m => `${m.staff.firstName} ${m.staff.lastName}`.trim()),
        })
      }

      const m = matches[0]
      // The role they hold at each of the CALLER's venues (scope-limited — never reveals venues outside scope).
      const assignments = await prisma.staffVenue.findMany({
        where: { staffId: m.staffId, ...guard.venueFilter() },
        select: { role: true, venue: { select: { name: true } } },
        orderBy: { venue: { name: 'asc' } },
      })
      const puestosDe = await puestosVigentes(venueId, [m.staffId])
      return text({
        found: true,
        staff: { name: `${m.staff.firstName} ${m.staff.lastName}`.trim(), active: m.staff.active },
        venues: assignments.map(a => ({ venue: a.venue?.name ?? null, role: a.role })),
        ...(puestosDe ? { puestos: puestosDe(m.staffId) } : {}),
      })
    },
  )

  server.tool(
    'invite_staff',
    '🔴 CRITICAL (grants access). Invite a NEW team member to a venue you can access — sends them an invitation (email when an email is given). By DEFAULT this only PREVIEWS the invite; to actually send it you must call again with confirm:true. Pass first/last name, their role, and EITHER an email (+ optional message) to invite them to the panel OR a PIN (4-10 digits, never 8) so they enter today at the terminal and POS without email — never both. SUPERADMIN cannot be granted here. This WRITES — requires teams:invite.',
    {
      venueId: z.string().describe('Venue to invite into (must be in your scope)'),
      firstName: z.string().min(1).describe('First name'),
      lastName: z.string().min(1).describe('Last name'),
      role: z
        .enum(['owner', 'admin', 'manager', 'cashier', 'waiter', 'kitchen', 'host', 'viewer'])
        .describe('Role to grant (no superadmin)'),
      email: z.string().optional().describe('Email to send the invitation to (not together with pin)'),
      pin: z
        .string()
        .optional()
        .describe('PIN to enter at the terminal and POS today, no email (4-10 digits, not 8; not together with email)'),
      message: z.string().optional().describe('Optional personal message in the invite'),
      confirm: z.boolean().optional().describe('Must be true to actually send the invite; without it you get a preview'),
    },
    async ({ venueId, firstName, lastName, role, email, pin, message, confirm }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('teams:invite', venueId) // write gate (per-venue role)
      const mappedRole = INVITE_ROLE_MAP[role]

      // Role ceiling: the AI can never grant a role ABOVE the connected user's own
      // role at this venue (least-privilege on the LLM surface). teams:invite alone
      // would otherwise let a MANAGER mint an OWNER/ADMIN. requirePermission already
      // proved an access entry exists for this venue, so callerRole is defined.
      const callerRoleEnLaSucursal = scope.perVenueAccess.get(venueId)?.role as StaffRole
      const callerLevel = ROLE_HIERARCHY[callerRoleEnLaSucursal] ?? 0
      if ((ROLE_HIERARCHY[mappedRole] ?? 0) > callerLevel) {
        return text({
          ok: false,
          error: `No puedes otorgar el rol ${mappedRole}: es superior a tu propio rol. Solo puedes invitar con un rol igual o menor al tuyo.`,
        })
      }

      // hz:f65dda20:D3 · Propietario sólo lo da la dueña de la organización: se dice ya en la vista previa, no al confirmar.
      if (mappedRole === StaffRole.OWNER && !(await puedeInvitarComoDuenaDeLaOrg(venueId, scope.staffId, callerRoleEnLaSucursal))) {
        return text({ ok: false, error: SOLO_EL_DUENO_DE_LA_ORG })
      }

      // Mismo texto que el formulario del dashboard.
      if (pin && email) {
        return text({
          ok: false,
          error:
            'Escribe sólo uno. Con PIN entra hoy a la terminal y al POS, sin correo. Con correo le llega una invitación para entrar al panel.',
        })
      }
      const motivoPin = pin ? motivoPinNuevoInvalido(pin) : null
      if (motivoPin) return text({ ok: false, error: motivoPin })

      if (!confirm) {
        // Si ese PIN ya es de alguien NO se dice aquí: una vista previa no deja rastro y serviría para adivinar de quién es cada PIN.
        const no = pin ? null : await noSePuede(() => exigirCorreoParaInvitar(email))
        if (no) return no
        return text({
          ok: false,
          requiresConfirmation: true,
          preview: { name: `${firstName} ${lastName}`.trim(), role: mappedRole, email: email ?? null, withPin: !!pin },
          message: pin
            ? `Esto DARÁ DE ALTA a ${firstName} ${lastName} como ${mappedRole}: entra con su PIN a la terminal y al POS, sin correo. Vuelve a llamar con confirm:true para darlo de alta.`
            : `Esto INVITARÁ a ${firstName} ${lastName} como ${mappedRole}${email ? ` y le enviará un correo a ${email}` : ''}. Vuelve a llamar con confirm:true para enviar.`,
        })
      }

      try {
        const result = await inviteTeamMember(venueId, scope.staffId, {
          firstName,
          lastName,
          role: mappedRole,
          ...(email ? { email } : {}),
          ...(pin ? { type: 'tpv-only' as const, pin } : {}),
          ...(message ? { message } : {}),
          // Mismos candados que el panel: rango (canAssignRole) y, para invitar como Propietario, ser dueña de la
          // organización (hz:f65dda20:D3). Sin esto el servicio lo toma por llamada interna y no revisa nada.
          callerRole: callerRoleEnLaSucursal,
        })
        await auditMcpWrite(scope, {
          action: 'STAFF_INVITED',
          entity: 'Invitation',
          entityId: (result.invitation as { id?: string } | null)?.id ?? 'invitation',
          venueId,
          data: { name: `${firstName} ${lastName}`.trim(), role: mappedRole, email: email ?? null, emailSent: result.emailSent },
        })
        return text({
          ok: true,
          invited: {
            name: `${firstName} ${lastName}`.trim(),
            role: mappedRole,
            emailSent: result.emailSent,
            isTPVOnly: result.isTPVOnly,
            ...(result.pinConflicts ? { pinConflicts: result.pinConflicts } : {}),
            // Sólo si el correo falló (para compartirlo a mano): ver `enlaceParaQuienInvita`.
            inviteLink: enlaceParaQuienInvita(result),
          },
        })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  server.tool(
    'update_staff_member',
    "🔴 CRITICAL (changes access). Change a team member's ROLE and/or ACTIVATE/DEACTIVATE them in a venue you can access, found by name. Deactivating blocks their access (it does NOT delete them); the service refuses to remove the last administrator. SUPERADMIN cannot be granted. By DEFAULT this only PREVIEWS the change (current → new); to apply it call again with confirm:true. This WRITES — requires teams:update.",
    {
      venueId: z.string().describe('Venue where the member works (must be in your scope)'),
      name: z.string().min(1).describe('Team member name or part of it'),
      role: z
        .enum(['owner', 'admin', 'manager', 'cashier', 'waiter', 'kitchen', 'host', 'viewer'])
        .optional()
        .describe('New role (omit to keep; no superadmin)'),
      active: z.boolean().optional().describe('true = activate, false = deactivate (omit to keep)'),
      resolvedStaffVenueId: z.string().optional().describe('StaffVenue exacto devuelto por la vista previa'),
      expectedSourceFingerprint: z.string().optional().describe('Huella exacta devuelta por la vista previa'),
      confirm: z.boolean().optional().describe('Must be true to actually apply; without it you get a preview'),
    },
    async ({ venueId, name, role, active, confirm, resolvedStaffVenueId, expectedSourceFingerprint }) => {
      const base = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('teams:update', venueId) // write gate (per-venue role)
      if (role === undefined && active === undefined) return text({ ok: false, error: 'Pasa al menos role o active.' })

      const matches = await prisma.staffVenue.findMany({
        where: {
          ...base,
          ...(confirm && resolvedStaffVenueId
            ? { id: resolvedStaffVenueId }
            : {
                staff: {
                  ...personSearchWhere(name),
                },
              }),
        },
        select: { id: true, staffId: true, role: true, active: true, staff: { select: { firstName: true, lastName: true, active: true } } },
        take: 5,
      })
      if (matches.length === 0) return text({ ok: false, error: `No encontré ningún miembro que coincida con "${name}" en este local.` })
      if (matches.length > 1) {
        return text({
          ok: false,
          ambiguous: true,
          error: `"${name}" coincide con varias personas — sé más específico.`,
          matches: matches.map(m => `${m.staff.firstName} ${m.staff.lastName}`.trim()),
        })
      }

      const m = matches[0]
      const fullName = `${m.staff.firstName} ${m.staff.lastName}`.trim()
      const newRole = role ? INVITE_ROLE_MAP[role] : undefined

      // Role ceiling (least-privilege on the LLM surface). requirePermission already
      // proved an access entry exists for this venue, so callerLevel is defined.
      //   1. can't change your OWN role/status via the agent (self-escalation),
      //   2. can't manage a member who already OUTRANKS you,
      //   3. can't GRANT a role above your own.
      const callerLevel = ROLE_HIERARCHY[scope.perVenueAccess.get(venueId)?.role as StaffRole] ?? 0
      if (m.staffId === scope.staffId) {
        return text({ ok: false, error: 'No puedes cambiar tu propio rol o estado desde el agente. Pídeselo a otro administrador.' })
      }
      if ((ROLE_HIERARCHY[m.role] ?? 0) > callerLevel) {
        return text({ ok: false, error: `No puedes modificar a ${fullName}: su rol (${m.role}) es superior al tuyo.` })
      }
      if (newRole && (ROLE_HIERARCHY[newRole] ?? 0) > callerLevel) {
        return text({ ok: false, error: `No puedes otorgar el rol ${newRole}: es superior a tu propio rol.` })
      }

      const expectedState = { role: m.role, active: m.active }
      const fingerprint = operationHash({ id: m.id, staffId: m.staffId, ...expectedState })
      if (confirm && (!resolvedStaffVenueId || resolvedStaffVenueId !== m.id || expectedSourceFingerprint !== fingerprint)) {
        return text({
          ok: false,
          needsInput: true,
          question: 'El miembro o sus permisos cambiaron. Solicita y confirma una nueva vista previa.',
        })
      }
      const changes = {
        ...(newRole && newRole !== m.role ? { role: { from: m.role, to: newRole } } : {}),
        ...(active !== undefined && active !== m.active ? { active: { from: m.active, to: active } } : {}),
      }
      if (Object.keys(changes).length === 0) return text({ ok: false, error: `${fullName} ya está exactamente así — nada que cambiar.` })

      if (!confirm) {
        const no = await noSePuede(() => exigirCambioDePuestoOEstado(venueId, m, { role: newRole, active }))
        if (no) return no
        return text({
          ok: false,
          requiresConfirmation: true,
          resolvedStaffVenueId: m.id,
          expectedSourceFingerprint: fingerprint,
          preview: { member: fullName, changes },
          message: `Esto CAMBIARÁ a ${fullName}: ${JSON.stringify(changes)}. Vuelve a llamar con confirm:true para aplicar.`,
        })
      }

      try {
        await updateTeamMember(venueId, m.id, {
          ...(newRole ? { role: newRole } : {}),
          ...(active !== undefined ? { active } : {}),
          performedBy: scope.staffId,
          callerRole: scope.perVenueAccess.get(venueId)?.role as StaffRole,
          expectedState,
        })
        await auditMcpWrite(scope, {
          action: 'STAFF_MEMBER_UPDATED',
          entity: 'StaffVenue',
          entityId: m.id,
          venueId,
          data: { member: fullName, changes },
        })
        return text({ ok: true, member: fullName, applied: changes })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )
}
