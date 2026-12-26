/**
 * Asistencia — lectura y validación de checadas desde el dashboard del negocio.
 *
 * El motor del checador ya existe y lo consumen la TPV, Android e iOS
 * (`services/tpv/time-entry.tpv.service.ts`): marcar entrada y salida con PIN, los
 * descansos, la foto y el GPS. Este servicio NO reimplementa nada de eso — solo abre
 * la lectura y la aprobación al dueño de un negocio normal, que hasta ahora únicamente
 * existían en el panel de organización, detrás del acceso white-label.
 *
 * Lo único que aporta es el acotamiento por venue. Las funciones que se reusan reciben
 * `staffId` / `timeEntryId` sueltos porque nacieron dentro de una sesión de terminal ya
 * atada a su venue; expuestas por HTTP, ese id llega del cliente y hay que comprobarlo.
 */
import { DateTime } from 'luxon'

import { BadRequestError, NotFoundError } from '../../errors/AppError'
import prisma from '../../utils/prismaClient'
import { getCurrentlyClockedInStaff, getTimeEntries } from '../tpv/time-entry.tpv.service'
import { evaluateAttendance, type AttendanceStatus } from './attendanceEvaluator'
import {
  type DescansoDelDia,
  estadoDeAutorizacion,
  huellaDeLaJornada,
  instanteDeSalidaEsperada,
  type IntervaloTrabajado,
  minutosAutorizadosEfectivos,
  minutosExtraDelDia,
} from './overtime'
import { type ExpectedDay, resolveExpectedDay, type WeeklyWorkSchedule, type WorkScheduleException } from './workSchedule.service'
import type { TimeEntryStatus } from '@prisma/client'
import { checaAsistencia } from './rh/checaAsistencia'
import { fechaComoDbDate } from './staffPay/periodos'
import { fotoParaVer } from './fotoDeEntrada'

export interface VenueTimeEntriesQuery {
  staffId?: string
  startDate?: string
  endDate?: string
  status?: TimeEntryStatus
  limit?: number
  offset?: number
  /** Sólo las «Salida olvidada · revisar», de cualquier fecha (D3). */
  salidaOlvidada?: boolean
}

/** Checadas del negocio. `getTimeEntries` ya filtra por venueId, así que basta con pasarlo. */
export async function getVenueTimeEntries(venueId: string, query: VenueTimeEntriesQuery = {}) {
  // El motor TPV hace `new Date(startDate)` — medianoche UTC, no del negocio. Se le pasan
  // instantes ya resueltos en la zona del venue para que el día final entre completo.
  const { from, to } = await venueDateRange(venueId, query.startDate, query.endDate)
  const page = await getTimeEntries({
    venueId,
    ...query,
    startDate: from?.toISOString(),
    endDate: to?.toISOString(),
  })
  // Foto de entrada lista para pintarse (campo NUEVO; `checkInPhotoUrl` se queda como estaba): la selfie privada del POS
  // sale firmada 10 min y sólo si es de ESTE negocio; la URL pública de la TPV, tal cual. Firmar es local (sin red) y la
  // página ya viene acotada por `limit`.
  const timeEntries = await Promise.all(
    page.timeEntries.map(async entry => ({ ...entry, checkInPhotoViewUrl: await fotoParaVer(venueId, entry.checkInPhotoUrl) })),
  )
  return { ...page, timeEntries }
}

/** Quién está dentro en este momento. Ya viene acotado al venue. */
export async function getVenueActiveStaff(venueId: string) {
  return getCurrentlyClockedInStaff(venueId)
}

/**
 * Horas de una persona en un rango.
 *
 * `getStaffTimeSummary` recibe sólo `staffId`, sin venue: sin esta comprobación previa,
 * un negocio podría pedir el resumen de un empleado de otro negocio pasando su id.
 */
export async function getVenueStaffTimeSummary(venueId: string, staffId: string, startDate: string, endDate: string) {
  const membership = await prisma.staffVenue.findFirst({
    where: { staffId, venueId },
    select: { id: true },
  })

  if (!membership) {
    throw new NotFoundError('Ese empleado no pertenece a este negocio')
  }

  // 🔴 NO se delega a `getStaffTimeSummary`: esa función filtra sólo por staffId y sumaba las
  // horas de TODOS los negocios donde trabaja la persona (auditoría Codex 2026-08-26, P1).
  // Aquí se acota a este venue y se interpreta el rango en SU zona horaria.
  const { from, to } = await venueDateRange(venueId, startDate, endDate)
  const entries = await prisma.timeEntry.findMany({
    // Una RECHAZADA no cuenta como trabajada, igual que en el reporte y en la nómina (hz:47a60776:D4).
    where: { staffId, venueId, clockInTime: { gte: from, lte: to }, validationStatus: { not: 'REJECTED' } },
    select: { totalHours: true, breakMinutes: true },
  })

  const totalHours = entries.reduce((sum, e) => sum + Number(e.totalHours ?? 0), 0)
  const totalBreakMinutes = entries.reduce((sum, e) => sum + (e.breakMinutes ?? 0), 0)
  return {
    staffId,
    venueId,
    period: { startDate, endDate },
    totalHours: Number(totalHours.toFixed(2)),
    totalBreakMinutes,
    totalShifts: entries.length,
    averageHoursPerShift: entries.length ? Number((totalHours / entries.length).toFixed(2)) : 0,
  }
}

/**
 * Convierte un rango 'YYYY-MM-DD' (fecha del NEGOCIO) en dos instantes UTC que cubren esos
 * días completos EN LA ZONA DEL VENUE. `new Date('2026-08-20')` es medianoche UTC — en México,
 * el 19 a las 18:00 — y dejaba fuera casi todo el día final (auditoría Codex, P1).
 */
async function venueDateRange(venueId: string, startDate?: string, endDate?: string) {
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
  const tz = venue?.timezone || 'America/Mexico_City'
  return {
    from: startDate ? DateTime.fromISO(startDate, { zone: tz }).startOf('day').toJSDate() : undefined,
    to: endDate ? DateTime.fromISO(endDate, { zone: tz }).endOf('day').toJSDate() : undefined,
  }
}

/**
 * Reporte de puntualidad: junta el cuadrante con lo que realmente pasó.
 *
 * 🔴 Todo se resuelve en la zona del NEGOCIO. El cuadrante dice "9:00" en hora local y las
 * checadas se guardan en UTC; compararlas crudas hace que en México todo el mundo llegue
 * seis horas tarde.
 *
 * A quien NO tiene cuadrante no se le juzga (`NO_SCHEDULE`), nunca se le marca falta: un
 * negocio que aún no armó sus horarios no debe abrir la pantalla y ver a todo su personal
 * en rojo.
 */
export interface AttendanceReportRow {
  staffId: string
  staffVenueId: string
  name: string
  date: string
  expectedStart: string | null
  expectedEnd: string | null
  clockInTime: Date | null
  clockOutTime: Date | null
  status: AttendanceStatus
  lateMinutes: number
  earlyLeaveMinutes: number
  /**
   * Minutos trabajados DESPUÉS de la hora de salida del cuadrante, ya sin los descansos que
   * caen en esa ventana. Llegar temprano no cuenta — ver `overtime.ts`.
   *
   * Vive en el RENGLÓN y no sólo en la celda porque autorizar horas extra es por DÍA: la
   * pantalla necesita el desglose diario, no el total del periodo.
   */
  overtimeMinutes: number
  /**
   * Minutos ya autorizados de ese día. `null` = NADIE lo ha revisado, que no es lo mismo que
   * 0 = revisado y negado. Sin esta distinción la pantalla no puede decirle al gerente qué le
   * falta por mirar.
   */
  overtimeApprovedMinutes: number | null
  /**
   * La revisión de esa autorización, para poder CORREGIRLA sin pisar a nadie.
   *
   * 🔴 Sin esto la exigencia de mandar `expectedUpdatedAt` sería inaplicable: quien corrige
   * no tendría de dónde sacarla. `null` cuando no hay autorización todavía.
   */
  overtimeApprovedUpdatedAt: string | null
  /**
   * Huella de la jornada que produjo esos minutos. Es lo que permite invalidar una
   * autorización cuando las checadas cambiaron aunque el total coincida (hallazgo #4).
   */
  overtimeFingerprint: string | null
}

/** Tope inclusivo del reporte de puntualidad, en días. */
export const MAX_REPORT_DAYS = 92

/**
 * Desde qué hora del MISMO día cuenta una checada para un turno que cruza la medianoche: dos horas
 * antes de la entrada, con tope en las 12:00 (para un 22:00–06:00 sigue siendo 12:00; para un
 * 10:00–06:00 es 08:00 — antes se ignoraba la entrada puntual de las 10:00, Codex P2). Misma regla en
 * comisiones.
 */
export function overnightSameDayThreshold(start: string): string {
  const [h, m] = start.split(':').map(Number)
  const minutes = Math.max(0, h * 60 + m - 120)
  const hh = String(Math.floor(minutes / 60)).padStart(2, '0')
  const mm = String(minutes % 60).padStart(2, '0')
  const t = `${hh}:${mm}`
  return t < '12:00' ? t : '12:00'
}

/** Lo que decide de qué día es una checada. Fecha y 'HH:mm' en hora del negocio. */
export interface ChecadaDelDia {
  clockInTime: Date
  clockOutTime: Date | null
  localDate: string
  localTime: string
}

/** Milisegundos de la checada que caen dentro del turno que empezó el día [date]. */
function msDentroDelTurno(e: ChecadaDelDia, date: string, turno: ExpectedDay, timezone: string): number {
  const [hour, minute] = turno.start!.split(':').map(Number)
  const inicio = DateTime.fromISO(date, { zone: timezone }).set({ hour, minute }).toMillis()
  const fin = instanteDeSalidaEsperada({ date, expectedStart: turno.start, expectedEnd: turno.end }, timezone)!.toMillis()
  return Math.max(0, Math.min(e.clockOutTime!.getTime(), fin) - Math.max(e.clockInTime.getTime(), inicio))
}

/**
 * ¿Esta checada de la madrugada es del turno NOCTURNO de AYER? Sí, si entró antes de que terminara y es el turno que MÁS cubrió,
 * comparado con el de hoy (founder, 26-dic: «a»); si cubrió lo mismo de los dos, el que empezó primero. Sin salida todavía no se
 * sabe cuánto va a cubrir: decide la entrada más cercana, y se corrige sola al salir. Es la ÚNICA definición de «es de anoche»:
 * la usan la rejilla y las comisiones. Sólo depende de la checada y de los dos horarios, así que contesta lo mismo se pida el
 * rango que se pida (hz:47a60776:D4).
 */
export function esDelTurnoDeAnoche(e: ChecadaDelDia, ayer: ExpectedDay, hoy: ExpectedDay, timezone: string): boolean {
  if (!ayer.start || !ayer.end || ayer.end > ayer.start || e.localTime >= ayer.end) return false
  if (hoy.isDayOff || !hoy.start || !hoy.end) return true
  if (e.clockOutTime) {
    const fechaDeAyer = DateTime.fromISO(e.localDate, { zone: timezone }).minus({ days: 1 }).toISODate()!
    const deAyer = msDentroDelTurno(e, fechaDeAyer, ayer, timezone)
    const deHoy = msDentroDelTurno(e, e.localDate, hoy, timezone)
    if (deAyer || deHoy) return deAyer >= deHoy
  }
  const minutos = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5))
  const paraElDeHoy = minutos(hoy.start) - minutos(e.localTime)
  const desdeElDeAnoche = minutos(e.localTime) + 24 * 60 - minutos(ayer.start)
  return paraElDeHoy > 120 || paraElDeHoy >= desdeElDeAnoche
}

/**
 * La LLEGADA que se juzga, de entre las checadas de ese día: en un día con turno que cruza la medianoche, la de la TARDE de ese
 * día o, si no la hay, la de la madrugada siguiente (llegó tarde, después de medianoche); en los demás, la primera. La usan la
 * rejilla y las comisiones.
 */
export function llegadaDe<T extends ChecadaDelDia>(suyas: T[], date: string, expected: ExpectedDay): T | null {
  const overnight = !!expected.start && !!expected.end && expected.end <= expected.start
  if (!overnight) return suyas[0] ?? null
  const desde = overnightSameDayThreshold(expected.start!)
  return suyas.find(e => e.localDate > date || e.localTime >= desde) ?? null
}

/**
 * Una celda por persona-día de TODO el rango, sin esconder nada: la rejilla es la única
 * verdad que comparten el reporte de puntualidad (que filtra los días sin novedad) y el
 * resumen de nómina de la fase 3 (que necesita también vacaciones, permisos y descansos).
 */
export interface AttendanceGridCell extends AttendanceReportRow {
  /** Tipo de la excepción OFF que ganó ese día (VACATION, SICK_LEAVE…). null = no es ausencia tipificada. */
  absenceType: string | null
}

export interface AttendanceWorkedTotals {
  /** Días con alguna checada suya, aunque no sea la llegada que se juzga: cubrió la mañana y faltó a su noche (hz:47a60776:D4). */
  days: number
  totalHours: number
  breakMinutes: number
}

export async function buildAttendanceGrid(
  venueId: string,
  startDate: string,
  endDate: string,
): Promise<{
  cells: AttendanceGridCell[]
  graceMinutes: number
  timezone: string
  /** Las checadas que son de un día del periodo (`esDelTurnoDeAnoche`), también las que cayeron fuera del turno de ese día. */
  workedTotalsByStaff: Map<string, AttendanceWorkedTotals>
}> {
  const venue = await prisma.venue.findUnique({
    where: { id: venueId },
    select: { timezone: true, settings: { select: { attendanceGraceMinutes: true, rotatingShiftsEnabled: true } } },
  })
  if (!venue) throw new NotFoundError('Negocio no encontrado')

  const timezone = venue.timezone || 'America/Mexico_City'
  const graceMinutes = venue.settings?.attendanceGraceMinutes ?? 10
  const rotating = venue.settings?.rotatingShiftsEnabled === true

  // Validar ANTES de consultar: un rango absurdo (0001-01-01..9999-12-31) no debe costar ni
  // una consulta, y menos traerse toda la historia del venue (auditoría Codex fase 2, P2-2).
  const start = DateTime.fromISO(startDate, { zone: timezone })
  const end = DateTime.fromISO(endDate, { zone: timezone })
  if (!start.isValid || !end.isValid) throw new BadRequestError('Fechas inválidas')
  if (end < start) throw new BadRequestError('El rango termina antes de empezar')
  // Tope INCLUSIVO: el reporte materializa personas × días en memoria; 92 días cubren un
  // trimestre. Del día 1 al día 92 hay diff 91 — `> 92` dejaba pasar 93 (Codex P2-2).
  if (end.diff(start, 'days').days > MAX_REPORT_DAYS - 1) throw new BadRequestError(`El rango máximo es de ${MAX_REPORT_DAYS} días`)

  const rangeStart = start.startOf('day').toJSDate()
  const rangeEnd = end.endOf('day').toJSDate()

  /**
   * 🔴 Un día MÁS que el rango pedido, sólo para CONSULTAR — nunca para producir celdas.
   *
   * La atribución de un turno nocturno necesita saber qué le tocaba al día siguiente, y si ese
   * día caía fuera del rango la consulta no lo traía: la misma semana daba números distintos
   * según el rango. Domingo→domingo inventaba 420 minutos de extra que domingo→lunes
   * clasificaba correctamente (4ª auditoría de Codex, 31-ago-2026, P1 #1).
   */
  const diaSiguienteAlRango = end.plus({ days: 1 }).toISODate()!
  // Y el horario de un día ANTES: el turno de la noche anterior puede ser dueño de la primera madrugada del rango (hz:47a60776:D4).
  const diaAnteriorAlRango = start.minus({ days: 1 }).toISODate()!
  // Puestos vigentes HOY, con la misma definición que la lista de Personas (asignacionesVigentes): deciden quién sale.
  const hoyDb = fechaComoDbDate(DateTime.now().setZone(timezone).toISODate()!)

  // Quien estuvo en el equipo en ALGÚN momento del rango, aunque hoy ya no esté: dar de baja
  // pone `active=false, endDate=hoy`, y su historia no debe desaparecer del reporte de la
  // quincena. Y quien entró el día 20 no puede tener faltas del 1 al 19 (Codex P2-4).
  const memberships = await prisma.staffVenue.findMany({
    where: {
      venueId,
      startDate: { lte: rangeEnd },
      OR: [{ active: true, endDate: null }, { endDate: { gte: rangeStart } }],
    },
    select: {
      id: true,
      staffId: true,
      role: true,
      startDate: true,
      endDate: true,
      staff: {
        select: {
          firstName: true,
          lastName: true,
          staffAssignments: {
            where: { venueId, effectiveFrom: { lte: hoyDb }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: hoyDb } }] },
            select: { tracksAttendance: true },
          },
        },
      },
      workSchedule: { select: { weekly: true } },
      // 🔴 Hasta `endDate + 1`, NO hasta `endDate`. La atribución de un turno nocturno
      // necesita saber qué le tocaba al día SIGUIENTE para no robarle su jornada, y si ese
      // día cae fuera del rango la consulta no lo traía: la misma semana daba resultados
      // distintos según el rango que pidieras — domingo→domingo inventaba 420 minutos que
      // domingo→lunes clasificaba bien (4ª auditoría de Codex, 31-ago-2026, P1 #1).
      //
      // Las CELDAS siguen acotadas al rango original; esto sólo amplía lo que se consulta.
      workScheduleExceptions: {
        where: { startDate: { lte: diaSiguienteAlRango }, endDate: { gte: diaAnteriorAlRango } },
        // Orden fijo: el desempate final vive en `resolveExpectedDay`, pero la entrada no debe
        // depender del plan de Postgres (Codex P2-6).
        orderBy: [{ startDate: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
        select: { startDate: true, endDate: true, kind: true, startTime: true, endTime: true, type: true },
      },
      // Turnos rotativos: sólo cuentan las PUBLICADAS, y sólo si el venue los prendió.
      workShiftAssignments: rotating
        ? {
            // Igual que las excepciones: un día más, para poder preguntar por el turno del
            // día siguiente sin depender de dónde termine el rango consultado.
            where: { date: { gte: diaAnteriorAlRango, lte: diaSiguienteAlRango }, status: 'PUBLISHED' },
            select: { date: true, startTime: true, endTime: true, status: true },
          }
        : false,
    },
  })

  // Un solo barrido de checadas para todo el rango: pedirlas por persona y por día haría
  // una consulta por celda de la tabla.
  // El tope superior se asoma hasta el MEDIODÍA siguiente al rango: la llegada de las 00:05
  // del día rangeEnd+1 pertenece al turno nocturno que empezó el último día del rango.
  // Hasta el FIN del día siguiente: un turno nocturno puede terminar después del mediodía (Codex P2).
  const entriesUntil = end.plus({ days: 1 }).endOf('day').toJSDate()
  const entries = await prisma.timeEntry.findMany({
    // Dos horas antes: donde la medianoche se repite (La Habana), `startOf('day')` da la segunda. Abajo manda la fecha local.
    where: { venueId, clockInTime: { gte: start.startOf('day').minus({ hours: 2 }).toJSDate(), lte: entriesUntil } },
    select: {
      staffId: true,
      clockInTime: true,
      clockOutTime: true,
      validationStatus: true,
      totalHours: true,
      breakMinutes: true,
      // Los INTERVALOS, no el total: un descanso dentro de la hora extra se descuenta, y uno
      // dentro de la jornada ordinaria no. Con el agregado esa distinción no se puede hacer.
      breaks: { select: { startTime: true, endTime: true } },
    },
    orderBy: { clockInTime: 'asc' },
  })

  interface DayEntry extends ChecadaDelDia {
    staffId: string
    totalHours: number
    breakMinutes: number
    /** Intervalos de descanso de ESA checada, para descontar los que caen en la hora extra. */
    breaks: DescansoDelDia[]
  }
  const byStaffAndDay = new Map<string, DayEntry[]>()
  // Quién checó en el periodo (y la madrugada siguiente, que puede ser de su último turno).
  const checaronEnElRango = new Set<string>()
  for (const entry of entries) {
    const local = DateTime.fromJSDate(entry.clockInTime).setZone(timezone)
    if (local.toISODate()! < start.toISODate()!) continue
    checaronEnElRango.add(entry.staffId)
    // Una checada RECHAZADA por el gerente no cuenta como presencia: si contara, rechazarla
    // no serviría de nada (auditoría Codex, P2).
    if (entry.validationStatus === 'REJECTED') continue
    const key = `${entry.staffId}|${local.toISODate()}`
    if (!byStaffAndDay.has(key)) byStaffAndDay.set(key, [])
    byStaffAndDay.get(key)!.push({
      staffId: entry.staffId,
      clockInTime: entry.clockInTime,
      clockOutTime: entry.clockOutTime,
      totalHours: Number(entry.totalHours ?? 0),
      breakMinutes: entry.breakMinutes ?? 0,
      breaks: entry.breaks ?? [],
      localDate: local.toISODate()!,
      localTime: local.toFormat('HH:mm'),
    })
  }

  // Hoy en la zona del negocio. Un día que aún no termina NO puede ser falta: la persona
  // todavía puede llegar. Días futuros tampoco se juzgan.
  const todayIso = DateTime.now().setZone(timezone).toISODate()!

  // Los días del rango, con el de antes y el de después. Por fecha y no por instante: donde el reloj salta a medianoche
  // (Santiago), el último día se perdía (hz:47a60776:D4, r1 #1).
  const calendario = [diaAnteriorAlRango]
  for (let d = start; d.toISODate()! <= diaSiguienteAlRango; d = d.plus({ days: 1 })) calendario.push(d.toISODate()!)

  // Quién sale: quien checa asistencia (rh/checaAsistencia) y, siempre, quien SÍ checó en el periodo — son horas que pueden
  // pagarse y nunca se esconden aunque la persona sea un inversionista.
  const personas = memberships.filter(m => checaronEnElRango.has(m.staffId) || checaAsistencia(m.role, m.staff.staffAssignments ?? []))

  const rows: AttendanceGridCell[] = []
  const workedTotalsByStaff = new Map<string, AttendanceWorkedTotals>()
  for (const membership of personas) {
    const weekly = (membership.workSchedule?.weekly as unknown as WeeklyWorkSchedule) ?? null
    const exceptions = membership.workScheduleExceptions as unknown as WorkScheduleException[]
    // Ventana de pertenencia en fechas del negocio: fuera de ella no se juzga a nadie.
    const joinedIso = DateTime.fromJSDate(membership.startDate).setZone(timezone).toISODate()!
    const leftIso = membership.endDate ? DateTime.fromJSDate(membership.endDate).setZone(timezone).toISODate()! : null

    const delEquipo = (dia: string) => dia >= joinedIso && !(leftIso && dia > leftIso)
    const turnoDe = (dia: string): ExpectedDay => {
      if (!delEquipo(dia)) return { start: null, end: null, isDayOff: false }
      const asignacion = rotating
        ? ((
            (membership as any).workShiftAssignments as
              | Array<{ date: string; startTime: string; endTime: string; status: string }>
              | undefined
          )?.find(a => a.date === dia) ?? null)
        : null
      return resolveExpectedDay(weekly, exceptions, dia, asignacion)
    }
    const turnos = calendario.map(turnoDe)

    /**
     * 🔴 Cada checada es de UN día, y se decide aquí, antes de juzgar nada: la madrugada del turno de anoche es de ayer (founder,
     * 26-ago); lo demás, del día en que se marcó. Por eso los días sueltos suman lo mismo que el rango y ninguna checada sale
     * en dos periodos ni en ninguno (hz:47a60776:D4).
     */
    const checadasDe = (i: number): DayEntry[] => {
      // Lo fechado después de su baja no es de nadie: no se le suma a su último día.
      const marcadas = (dia: string) => (leftIso && dia > leftIso ? [] : (byStaffAndDay.get(`${membership.staffId}|${dia}`) ?? []))
      return [
        ...marcadas(calendario[i]).filter(e => !esDelTurnoDeAnoche(e, turnos[i - 1], turnos[i], timezone)),
        ...marcadas(calendario[i + 1]).filter(e => esDelTurnoDeAnoche(e, turnos[i], turnos[i + 1], timezone)),
      ]
    }

    // Sin el primero ni el último: ésos sólo se consultan, no son del rango.
    for (let i = 1; i < calendario.length - 1; i++) {
      const date = calendario[i]
      if (!delEquipo(date)) continue
      const expected = turnos[i]
      const suyas = checadasDe(i)
      if (suyas.length > 0) {
        const suma = workedTotalsByStaff.get(membership.staffId) ?? { days: 0, totalHours: 0, breakMinutes: 0 }
        suma.days += 1
        for (const e of suyas) {
          suma.totalHours += e.totalHours
          suma.breakMinutes += e.breakMinutes
        }
        workedTotalsByStaff.set(membership.staffId, suma)
      }
      const picked = llegadaDe(suyas, date, expected)
      let actual: {
        clockInTime: Date
        clockOutTime: Date | null
        breaks: DescansoDelDia[]
        /** Los tramos REALES trabajados ese día: sin ellos, el hueco entre dos checadas se paga. */
        intervalos: IntervaloTrabajado[]
      } | null = null
      if (picked) {
        // La PRIMERA entrada manda como llegada; la salida es la ÚLTIMA registrada de su jornada (salió a comer y volvió a
        // checar, o regresó de madrugada a seguir su turno de noche). Todo lo que sigue a la llegada en `suyas` es de este día.
        let clockOutTime = picked.clockOutTime
        const breaks: DescansoDelDia[] = [...picked.breaks]
        // 🔴 Cada checada aporta su tramo. `clockInTime`/`clockOutTime` siguen siendo la
        // PRIMERA entrada y la ÚLTIMA salida —eso es lo que el reporte enseña y lo que el
        // evaluador de retardos necesita—, pero la hora extra se calcula sobre los tramos:
        // si no, el hueco entre «salí a las 17:00» y «volví a las 18:00» se paga como
        // trabajado (hallazgo #1 de Codex, el más caro de los nueve).
        const intervalos: IntervaloTrabajado[] = [{ entrada: picked.clockInTime, salida: picked.clockOutTime }]
        // Por posición, no por minuto: quien marca Entrada, Salida por error y Entrada otra vez en el mismo minuto perdía la
        // segunda, que es la jornada entera (hz:47a60776:D4).
        for (const sib of suyas.slice(suyas.indexOf(picked) + 1)) {
          clockOutTime = sib.clockOutTime ?? clockOutTime
          intervalos.push({ entrada: sib.clockInTime, salida: sib.clockOutTime })
          // Los descansos de la continuación son suyos igual: uno tomado después de
          // reingresar cae dentro de la misma jornada y no puede pagarse como hora extra.
          breaks.push(...sib.breaks)
        }
        actual = { clockInTime: picked.clockInTime, clockOutTime, breaks, intervalos }
      }

      // Sin checada en un día que no ha terminado (hoy o futuro): pendiente, no falta.
      const dayStillOpen = date >= todayIso
      const evaluation =
        !actual && dayStillOpen && !expected.isDayOff && expected.start
          ? { status: 'PENDING' as const, lateMinutes: 0, earlyLeaveMinutes: 0 }
          : evaluateAttendance({
              expectedStart: expected.start,
              expectedEnd: expected.end,
              timezone,
              graceMinutes,
              scheduleDate: date,
              clockInTime: actual?.clockInTime ?? null,
              clockOutTime: actual?.clockOutTime ?? null,
              isDayOff: expected.isDayOff,
            })

      // Hora extra del día: sale de la MISMA celda que el retardo, así que el reporte y la
      // nómina no pueden divergir — es la lección que ya costó cara entre el reporte y las
      // comisiones con los turnos nocturnos.
      const turnoDelDia = { date, expectedStart: expected.start, expectedEnd: expected.end }
      const overtimeMinutes = minutosExtraDelDia({
        turno: turnoDelDia,
        intervalos: actual?.intervalos ?? [],
        descansos: actual?.breaks ?? [],
        timezone,
      })
      // La huella se calcula sólo cuando hay algo que autorizar: para un día sin extra no
      // sirve de nada y cuesta un hash por celda.
      const overtimeFingerprint =
        overtimeMinutes > 0
          ? huellaDeLaJornada({ turno: turnoDelDia, intervalos: actual?.intervalos ?? [], descansos: actual?.breaks ?? [], timezone })
          : null

      rows.push({
        overtimeMinutes,
        overtimeFingerprint,
        // La rejilla no consulta autorizaciones: quien las necesita (reporte y nómina) las
        // pide agrupadas, en UNA consulta, en vez de una por celda.
        overtimeApprovedMinutes: null,
        overtimeApprovedUpdatedAt: null,
        absenceType: expected.isDayOff ? (expected.absenceType ?? null) : null,
        staffId: membership.staffId,
        staffVenueId: membership.id,
        name: `${membership.staff.firstName} ${membership.staff.lastName}`.trim(),
        date,
        expectedStart: expected.start,
        expectedEnd: expected.end,
        clockInTime: actual?.clockInTime ?? null,
        clockOutTime: actual?.clockOutTime ?? null,
        ...evaluation,
      })
    }
  }

  rows.sort((a, b) => (a.date === b.date ? a.name.localeCompare(b.name) : b.date.localeCompare(a.date)))
  return { cells: rows, graceMinutes, timezone, workedTotalsByStaff }
}

export async function getAttendanceReport(
  venueId: string,
  startDate: string,
  endDate: string,
): Promise<{ rows: AttendanceReportRow[]; graceMinutes: number; timezone: string }> {
  const { cells, graceMinutes, timezone } = await buildAttendanceGrid(venueId, startDate, endDate)
  // Los días sin nada que contar no llegan a la pantalla: descanso sin novedad y gente
  // sin cuadrante que tampoco marcó. Llenar la tabla de filas vacías la vuelve ilegible.
  // (Un día con horas extra SIEMPRE tiene checada, así que este filtro nunca lo esconde.)
  const rows = cells.filter(c => !((c.status === 'DAY_OFF' || c.status === 'NO_SCHEDULE' || c.status === 'PENDING') && !c.clockInTime))

  // Qué horas extra ya se autorizaron. Sólo se pregunta si hay algo que autorizar: una
  // consulta de más en un reporte que no la necesita es una consulta de más en cada carga.
  const conExtra = rows.filter(r => r.overtimeMinutes > 0)
  if (conExtra.length > 0) {
    const aprobadas = await prisma.overtimeApproval.findMany({
      where: {
        staffVenueId: { in: [...new Set(conExtra.map(r => r.staffVenueId))] },
        date: { gte: startDate, lte: endDate },
      },
      select: { staffVenueId: true, date: true, minutesApproved: true, minutesMeasured: true, sourceFingerprint: true, updatedAt: true },
    })
    const porDia = new Map(aprobadas.map(a => [`${a.staffVenueId}|${a.date}`, a]))
    for (const r of rows) {
      const a = porDia.get(`${r.staffVenueId}|${r.date}`)
      r.overtimeApprovedUpdatedAt = a ? a.updatedAt.toISOString() : null

      // 🔴 El reporte tiene que enseñar lo MISMO que nómina va a pagar (hallazgo #11 de
      // Codex). Antes se devolvía `minutesApproved` en crudo, así que la pantalla podía decir
      // «120 autorizadas» mientras el resumen pagaba 30 — el gerente firmaba mirando un
      // número y el empleado cobraba otro. Se aplican aquí las MISMAS dos reglas:
      //
      //   · si la jornada cambió (la huella no coincide), la autorización no vale;
      //   · nunca se enseña más de lo que el reloj mide hoy.
      if (!a) {
        // `null` y no `0`: sin revisar y negado son estados distintos.
        r.overtimeApprovedMinutes = null
        continue
      }
      // 🔴 Y se decide con la MISMA función que usan el resumen y el desglose semanal, no
      // con una copia de la regla. Ésta era la TERCERA copia: cuando el reparto se quedó sin
      // la comprobación de huella, una fila llegó a decir «0 autorizados / 120 pendientes» y
      // mandar 120 al pago a la vez (2ª auditoría de Codex, 30-ago-2026, P1 #1).
      const dia = {
        date: r.date,
        medidos: r.overtimeMinutes,
        autorizados: a.minutesApproved,
        medidosAlAutorizar: a.minutesMeasured,
        huellaActual: r.overtimeFingerprint,
        huellaAlAutorizar: a.sourceFingerprint,
      }
      r.overtimeApprovedMinutes =
        estadoDeAutorizacion(dia) === 'VIGENTE'
          ? minutosAutorizadosEfectivos(dia)
          : // La jornada cambió: la firma vieja no dice nada de lo que hay hoy, así que el día
            // vuelve a «sin revisar» — que es lo que nómina también hace.
            null
    }
  }

  return { rows, graceMinutes, timezone }
}
