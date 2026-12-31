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
import type { Prisma } from '@prisma/client'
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

/** Un turno y cuándo empezó y terminó de verdad cada tramo suyo. Sin tramos = ese día no tenía turno. */
export interface TurnoReal {
  expected: ExpectedDay
  readonly tramos: Array<[number, number]>
}

export function turnoReal(date: string, expected: ExpectedDay, timezone: string): TurnoReal {
  const calcular = (): Array<[number, number]> => {
    if (!expected.start || !expected.end) return []
    const dia = DateTime.fromISO(date, { zone: timezone })
    return (expected.tramos ?? [{ open: expected.start, close: expected.end }]).map(({ open, close }) => {
      const [hour, minute] = open.split(':').map(Number)
      const fin = instanteDeSalidaEsperada({ date, expectedStart: open, expectedEnd: close }, timezone)!
      return [dia.set({ hour, minute, second: 0, millisecond: 0 }).toMillis(), fin.toMillis()]
    })
  }
  // Una sola vez, y sólo si alguien los pide: 50 personas × 92 días retenían el hilo del servidor el doble de tiempo.
  let tramos: Array<[number, number]> | undefined
  return {
    expected,
    get tramos() {
      return (tramos ??= calcular())
    },
  }
}

const cruzaLaMedianoche = ({ start, end }: ExpectedDay) => !!start && !!end && end <= start

/** Milisegundos de la checada que caen dentro de esos tramos. Sin salida, cero: todavía no se puede probar. */
function msCubiertos(e: Pick<ChecadaDelDia, 'clockInTime' | 'clockOutTime'>, { tramos }: TurnoReal): number {
  const [entra, sale] = [e.clockInTime.getTime(), e.clockOutTime?.getTime() ?? 0]
  return tramos.reduce((suma, [inicio, fin]) => suma + Math.max(0, Math.min(sale, fin) - Math.max(entra, inicio)), 0)
}

/** Con cuánto margen antes de empezar ya puede ser suya una entrada. */
const DOS_HORAS_MS = 2 * 60 * 60_000

/**
 * De qué DÍA es una checada: del turno que MÁS cubrió, entre el de ayer (si cruza la medianoche), el de hoy y el de mañana
 * (founder, 26-dic: «a»). Si cubrió lo mismo de dos, el que empezó primero; si no cubrió ninguno, del día en que se marcó. Sin
 * salida todavía no se sabe cuánto va a cubrir: decide la entrada más cercana de los turnos en curso o que empiezan en dos horas,
 * y se corrige sola al salir. Es la ÚNICA definición, y sólo depende de la checada y de los horarios: contesta lo mismo se pida
 * el rango que se pida (hz:47a60776:D4).
 */
export function diaDeLaChecada(e: ChecadaDelDia, turnoDe: (dia: string) => TurnoReal): string {
  const entra = e.clockInTime.getTime()
  const sale = e.clockOutTime?.getTime() ?? 0
  const fechaA = (n: number) => new Date(Date.parse(e.localDate) + n * 24 * 60 * 60_000).toISOString().slice(0, 10)
  // El de ayer sólo puede ser dueño de la madrugada si termina hoy.
  const terminaHoy = cruzaLaMedianoche(turnoDe(fechaA(-1)).expected)
  // Lo de casi todos: anoche no había turno y no alcanza el de mañana (con dos horas de margen).
  const [hora, minuto] = e.localTime.split(':').map(Number)
  const msDelDia = (hora * 60 + minuto) * 60_000 + Math.max(0, sale - entra)
  if (!terminaHoy && msDelDia + DOS_HORAS_MS < 24 * 60 * 60_000) return e.localDate

  const turnos = (terminaHoy ? [-1, 0, 1] : [0, 1])
    .map(n => ({ fecha: fechaA(n), turno: turnoDe(fechaA(n)) }))
    .filter(({ turno }) => turno.tramos.length > 0)
  const cubrio = turnos.map(({ turno }) => msCubiertos(e, turno))
  const mas = Math.max(0, ...cubrio)
  if (mas > 0) return turnos[cubrio.indexOf(mas)].fecha
  if (sale > entra) return e.localDate
  const distancia = ({ turno }: { turno: TurnoReal }) => Math.abs(turno.tramos[0][0] - entra)
  const cercanos = turnos.filter(({ turno: { tramos: t } }) => t[0][0] - entra <= DOS_HORAS_MS && entra < t[t.length - 1][1])
  return cercanos.sort((a, b) => distancia(a) - distancia(b))[0]?.fecha ?? e.localDate
}

/**
 * La LLEGADA que se juzga, de entre las checadas de ese día. En un día con turno que cruza la medianoche: la primera de la TARDE
 * (`overnightSameDayThreshold`), la de la madrugada siguiente (llegó tarde) o la que cubrió parte del turno; quien sólo cubrió la
 * mañana, faltó a su noche. En los demás, la primera.
 */
function llegadaDe<T extends ChecadaDelDia>(suyas: T[], date: string, turno: TurnoReal): T | null {
  if (!cruzaLaMedianoche(turno.expected)) return suyas[0] ?? null
  const desde = overnightSameDayThreshold(turno.expected.start!)
  return suyas.find(e => e.localDate > date || e.localTime >= desde || msCubiertos(e, turno) > 0) ?? null
}

/** Lo que hay que leer de una persona para saber sus turnos entre esas fechas. */
const selectDeSusTurnos = (desde: string, hasta: string, rotating: boolean) =>
  ({
    startDate: true,
    endDate: true,
    workSchedule: { select: { weekly: true } },
    workScheduleExceptions: {
      where: { startDate: { lte: hasta }, endDate: { gte: desde } },
      // Orden fijo: el desempate final vive en `resolveExpectedDay`, pero la entrada no debe
      // depender del plan de Postgres (Codex P2-6).
      orderBy: [{ startDate: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      select: { startDate: true, endDate: true, kind: true, startTime: true, endTime: true, type: true },
    },
    // Turnos rotativos: sólo cuentan las PUBLICADAS, y sólo si el venue los prendió.
    workShiftAssignments: rotating
      ? {
          where: { date: { gte: desde, lte: hasta }, status: 'PUBLISHED' },
          select: { date: true, startTime: true, endTime: true, status: true },
        }
      : false,
  }) satisfies Prisma.StaffVenueSelect

/** Los turnos de una persona, día por día: los mismos para el reporte y la nómina (hz:47a60776:D4). */
function turnosDeLaPersona(
  m: {
    startDate: Date
    endDate?: Date | null
    workSchedule: { weekly: unknown } | null
    workScheduleExceptions: unknown[]
    workShiftAssignments?: Array<{ date: string; startTime: string; endTime: string; status: string }>
  },
  timezone: string,
) {
  const weekly = (m.workSchedule?.weekly as WeeklyWorkSchedule) ?? null
  const exceptions = m.workScheduleExceptions as WorkScheduleException[]
  // Ventana de pertenencia en fechas del negocio: fuera de ella no se juzga a nadie.
  const joinedIso = DateTime.fromJSDate(m.startDate).setZone(timezone).toISODate()!
  const leftIso = m.endDate ? DateTime.fromJSDate(m.endDate).setZone(timezone).toISODate()! : null
  const delEquipo = (dia: string) => dia >= joinedIso && !(leftIso && dia > leftIso)
  const turnos = new Map<string, TurnoReal>()
  const turnoDe = (dia: string): TurnoReal => {
    let turno = turnos.get(dia)
    if (!turno) {
      const expected = delEquipo(dia)
        ? resolveExpectedDay(weekly, exceptions, dia, m.workShiftAssignments?.find(a => a.date === dia) ?? null)
        : { start: null, end: null, isDayOff: false }
      turno = turnoReal(dia, expected, timezone)
      turnos.set(dia, turno)
    }
    return turno
  }
  return { leftIso, delEquipo, turnoDe }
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

/** Los descansos de una checada, sólo lo que cae dentro de ella: lo que se pasa no es de la siguiente, y uno en cero no cambió ningún minuto. */
function descansosDentro(e: { clockInTime: Date; clockOutTime: Date | null; breaks: DescansoDelDia[] }): DescansoDelDia[] {
  return (e.breaks ?? []).flatMap(b => {
    const startTime = b.startTime < e.clockInTime ? e.clockInTime : b.startTime
    const endTime = b.endTime && e.clockOutTime && b.endTime > e.clockOutTime ? e.clockOutTime : b.endTime
    return endTime && endTime <= startTime ? [] : [{ startTime, endTime }]
  })
}

export async function buildAttendanceGrid(
  venueId: string,
  startDate: string,
  endDate: string,
): Promise<{
  cells: AttendanceGridCell[]
  graceMinutes: number
  timezone: string
  /** Las checadas que son de un día del periodo (`diaDeLaChecada`), también las que cayeron fuera del turno de ese día. */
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

  // Dos horas antes: donde la medianoche se repite (La Habana), `startOf('day')` da la segunda. Abajo manda la fecha local.
  const rangeStart = start.startOf('day').minus({ hours: 2 }).toJSDate()
  const rangeEnd = end.endOf('day').toJSDate()

  /**
   * 🔴 Dos días MÁS por cada lado, sólo para CONSULTAR horarios — nunca para producir celdas.
   *
   * Para saber de qué día es una checada hacen falta el turno de ayer, el de hoy y el de mañana (`diaDeLaChecada`), y puede ser
   * de este rango una marcada el día de antes (23:55 para el turno de las 00:30) o el día después (la madrugada de la última
   * noche). Con menos, la misma semana daba números distintos según el rango (31-ago, P1 #1; hz:47a60776:D4).
   */
  const primerDia = start.minus({ days: 2 }).toISODate()!
  const ultimoDia = end.plus({ days: 2 }).toISODate()!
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
      ...selectDeSusTurnos(primerDia, ultimoDia, rotating),
    },
  })

  // Un solo barrido de checadas para todo el rango: pedirlas por persona y por día haría
  // una consulta por celda de la tabla.
  // Con un día de más por cada lado: la de las 23:55 para el turno de las 00:30 y la madrugada de la última noche.
  const entries = await prisma.timeEntry.findMany({
    where: {
      venueId,
      clockInTime: {
        gte: DateTime.fromJSDate(rangeStart).minus({ days: 1 }).toJSDate(),
        lte: end.plus({ days: 1 }).endOf('day').toJSDate(),
      },
    },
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
  // Por fecha y no por instante: donde el reloj salta a medianoche (Santiago), el último día se perdía (hz:47a60776:D4, r1 #1).
  const dias: string[] = []
  for (let d = start; d.toISODate()! <= end.toISODate()!; d = d.plus({ days: 1 })) dias.push(d.toISODate()!)

  const porPersona = new Map<string, DayEntry[]>()
  // Quién checó en el periodo (y la madrugada siguiente, que puede ser de su último turno).
  const checaronEnElRango = new Set<string>()
  for (const entry of entries) {
    const local = DateTime.fromJSDate(entry.clockInTime).setZone(timezone)
    const localDate = local.toISODate()!
    if (localDate >= dias[0]) checaronEnElRango.add(entry.staffId)
    // Una checada RECHAZADA por el gerente no cuenta como presencia: si contara, rechazarla
    // no serviría de nada (auditoría Codex, P2).
    if (entry.validationStatus === 'REJECTED') continue
    if (!porPersona.has(entry.staffId)) porPersona.set(entry.staffId, [])
    porPersona.get(entry.staffId)!.push({
      staffId: entry.staffId,
      clockInTime: entry.clockInTime,
      clockOutTime: entry.clockOutTime,
      totalHours: Number(entry.totalHours ?? 0),
      breakMinutes: entry.breakMinutes ?? 0,
      breaks: descansosDentro(entry),
      localDate,
      localTime: local.toFormat('HH:mm'),
    })
  }

  // Hoy en la zona del negocio. Un día que aún no termina NO puede ser falta: la persona
  // todavía puede llegar. Días futuros tampoco se juzgan.
  const todayIso = DateTime.now().setZone(timezone).toISODate()!

  const rows: AttendanceGridCell[] = []
  const workedTotalsByStaff = new Map<string, AttendanceWorkedTotals>()
  for (const membership of memberships) {
    const { leftIso, delEquipo, turnoDe } = turnosDeLaPersona(membership, timezone)

    // 🔴 Cada checada es de UN día, y se decide aquí, antes de juzgar nada. Por eso los días sueltos suman lo mismo que el rango y
    // ninguna checada sale en dos periodos ni en ninguno (hz:47a60776:D4).
    const checadasPorDia = new Map<string, DayEntry[]>()
    for (const e of porPersona.get(membership.staffId) ?? []) {
      if (leftIso && e.localDate > leftIso) continue // lo fechado después de su baja no es de nadie
      const dia = diaDeLaChecada(e, turnoDe)
      if (!checadasPorDia.has(dia)) checadasPorDia.set(dia, [])
      checadasPorDia.get(dia)!.push(e)
    }

    // Quién sale: quien checa asistencia (rh/checaAsistencia) y, siempre, quien SÍ checó en el periodo — son horas que pueden
    // pagarse y nunca se esconden aunque la persona sea un inversionista.
    const checo = checaronEnElRango.has(membership.staffId) || checadasPorDia.has(dias[0])
    if (!checo && !checaAsistencia(membership.role, membership.staff.staffAssignments ?? [])) continue

    for (const date of dias) {
      if (!delEquipo(date)) continue
      const turno = turnoDe(date)
      const { expected } = turno
      const suyas = checadasPorDia.get(date) ?? []
      if (suyas.length > 0) {
        const suma = workedTotalsByStaff.get(membership.staffId) ?? { days: 0, totalHours: 0, breakMinutes: 0 }
        suma.days += 1
        for (const e of suyas) {
          suma.totalHours += e.totalHours
          suma.breakMinutes += e.breakMinutes
        }
        workedTotalsByStaff.set(membership.staffId, suma)
      }
      const picked = llegadaDe(suyas, date, turno)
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
      // En horario partido que acaba de madrugada (00:30–08:00 y 20:00–01:00), la salida es la del día siguiente: con el horario
      // junto (00:30–01:00) se comparaba contra la 01:00 de ese mismo día y toda la mañana salía como extra.
      const ultimo = expected.tramos?.at(-1)
      const soloElUltimoCruza =
        !!ultimo && ultimo.close <= ultimo.open && !!expected.start && !!expected.end && expected.end > expected.start
      const turnoDeLaExtra = {
        date,
        expectedStart: soloElUltimoCruza ? ultimo.open : expected.start,
        expectedEnd: soloElUltimoCruza ? ultimo.close : expected.end,
      }
      const overtimeMinutes = minutosExtraDelDia({
        turno: turnoDeLaExtra,
        intervalos: actual?.intervalos ?? [],
        descansos: actual?.breaks ?? [],
        timezone,
      })
      // La huella firma el MISMO turno con que se midió: si cambia lo medido, cambia la firma.
      // La huella se calcula sólo cuando hay algo que autorizar: para un día sin extra no
      // sirve de nada y cuesta un hash por celda.
      const overtimeFingerprint =
        overtimeMinutes > 0
          ? huellaDeLaJornada({ turno: turnoDeLaExtra, intervalos: actual?.intervalos ?? [], descansos: actual?.breaks ?? [], timezone })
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
