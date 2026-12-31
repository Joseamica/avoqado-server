import { format } from 'date-fns'
import { es } from 'date-fns/locale'
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import { BadRequestError } from '@/errors/AppError'
import { HORA_DE_CORTE } from '@/utils/diaDeNegocio'
import type { DaySchedule, OperatingHours } from '../dashboard/reservationSettings.service'

/**
 * Única lectura del horario semanal de reservas (hz:dfe25992:D33): un turno que cierra «antes» de abrir (18:00 a 02:00) cierra al día
 * siguiente, y es del día en que ABRE: la 1:00 a. m. del sábado es de la noche del viernes, aunque el sábado esté cerrado.
 *
 * Y del horario de una sola fecha (hz:nube0000:na2e9b25): es el de la semana, de un solo día. Todo lo que lee el horario pasa por aquí.
 */
export interface Rato {
  startsAt: Date
  endsAt: Date
}

const HORA = /^([01]\d|2[0-3]):[0-5]\d$/
const DIAS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'] as const

export const diaDeLaSemana = (fecha: string) => DIAS[new Date(`${fecha}T12:00:00Z`).getUTCDay()]

/** «2026-12-31» + 1 = «2027-01-01». Sin zona horaria: es una fecha del calendario, no un instante. */
export function otroDia(fecha: string, dias: number): string {
  const dia = new Date(`${fecha}T12:00:00Z`)
  dia.setUTCDate(dia.getUTCDate() + dias)
  return dia.toISOString().slice(0, 10)
}

/** El turno que abre en `fecha`; null si lo guardado no son horas. Dura cero si el cambio de hora se lo salta entero (2:00 a 3:00). */
export function ratoAbierto(fecha: string, timezone: string, open: unknown, close: unknown): Rato | null {
  if (typeof open !== 'string' || typeof close !== 'string' || !HORA.test(open) || !HORA.test(close) || open === close) return null
  const startsAt = fromZonedTime(`${fecha}T${open}:00`, timezone)
  // La noche que la frontera adelanta el reloj no hay 2:00 y salía la 1:00: se abre a las 3:00.
  if (formatInTimeZone(startsAt, timezone, 'HH:mm') !== open) startsAt.setTime(startsAt.getTime() + 3_600_000)
  const endsAt = fromZonedTime(`${close < open ? otroDia(fecha, 1) : fecha}T${close}:00`, timezone)
  return { startsAt, endsAt: endsAt > startsAt ? endsAt : startsAt }
}

/** El horario de ESA fecha: el suyo si el negocio le puso uno; si no, el de su día de la semana. */
export const horarioDelDia = (hours: OperatingHours, fecha: string): DaySchedule => hours.fechas?.[fecha] ?? hours[diaDeLaSemana(fecha)]

/** El horario de la semana solo, como sale a las apps desde siempre: las fechas viajan aparte, en `specialDates`. */
export function soloLaSemana(hours: OperatingHours): OperatingHours {
  const { fechas: _fechas, ...semana } = hours
  return semana
}

/** Los turnos que ABREN en esa fecha (vacío si el día está apagado). */
export function ratosDelDia(hours: OperatingHours, fecha: string, timezone: string): Rato[] {
  const dia = horarioDelDia(hours, fecha)
  if (!dia?.enabled || !Array.isArray(dia.ranges)) return []
  return dia.ranges.flatMap(rango => ratoAbierto(fecha, timezone, rango?.open, rango?.close) ?? [])
}

/** Los turnos que pueden estar abiertos a esa hora: los de su fecha y los de la noche anterior. */
export function nocheDelDia(hours: OperatingHours, instante: Date, timezone: string): Rato[] {
  const fecha = formatInTimeZone(instante, timezone, 'yyyy-MM-dd')
  return [...ratosDelDia(hours, otroDia(fecha, -1), timezone), ...ratosDelDia(hours, fecha, timezone)]
}

/**
 * La noche de ese día (cierra después de las 12) que se encima con otro turno suyo o con uno del día siguiente. Dos turnos encimados que no
 * cruzan la medianoche siempre se han podido guardar.
 */
export function nocheEncimada(dia: DaySchedule | undefined, siguiente: DaySchedule | undefined) {
  if (!dia?.enabled) return undefined
  for (const [n, noche] of dia.ranges.entries()) {
    if (noche.close >= noche.open) continue
    const suyo = dia.ranges.find((otro, j) => j !== n && (otro.close > noche.open || otro.close < otro.open))
    const con = suyo ?? (siguiente?.enabled ? siguiente.ranges.find(otro => otro.open < noche.close) : undefined)
    if (con) return { n, cierra: noche.close, abre: con.open, delMismoDia: !!suyo }
  }
  return undefined
}

/** Ninguna de esas fechas se encima con la noche de su víspera ni con el día que le sigue. Un día cuyos turnos ya terminaron no estorba a nadie. */
export function exigirNochesSinEncimar(hours: OperatingHours, fechas: string[], timezone: string, ahora = new Date()): void {
  for (const dia of new Set(fechas.flatMap(fecha => [otroDia(fecha, -1), fecha]))) {
    if (!ratosDelDia(hours, dia, timezone).some(rato => rato.endsAt > ahora)) continue
    const siguiente = otroDia(dia, 1)
    const encimada = nocheEncimada(horarioDelDia(hours, dia), horarioDelDia(hours, siguiente))
    if (!encimada) continue
    throw new BadRequestError(
      `El horario del ${enLetra(dia)} cierra a las ${encimada.cierra} del ${enLetra(siguiente)} y se encima con el turno del ${enLetra(encimada.delMismoDia ? dia : siguiente)} de las ${encimada.abre}`,
      'HORARIO_ENCIMADO',
    )
  }
}

/** «viernes 1 de enero» */
export const enLetra = (fecha: string): string => format(new Date(`${fecha}T12:00:00`), "EEEE d 'de' MMMM", { locale: es })

export const cabeEnElHorario = (hours: OperatingHours, startsAt: Date, endsAt: Date, timezone: string): boolean =>
  nocheDelDia(hours, startsAt, timezone).some(rato => rato.startsAt <= startsAt && rato.endsAt >= endsAt)

/**
 * Una clase: ¿la deja fuera el horario de una FECHA? Si ninguna fecha la toca es `false`: el horario de la semana nunca ha impedido guardar una
 * clase, y cada lista sigue con su regla de siempre.
 */
export function laSacaUnaFecha(hours: OperatingHours, startsAt: Date, endsAt: Date, timezone: string): boolean {
  if (!hours.fechas || cabeEnElHorario(hours, startsAt, endsAt, timezone)) return false
  const dia = formatInTimeZone(startsAt, timezone, 'yyyy-MM-dd')
  if (hours.fechas[dia]) return true
  const ayer = otroDia(dia, -1)
  if (!hours.fechas[ayer]) return false
  // Empieza en la noche de ayer: antes del corte de los reportes, siempre; después, si el horario de ayer (el suyo o el de la semana) llega ahí.
  if (Number(formatInTimeZone(startsAt, timezone, 'H')) < HORA_DE_CORTE) return true
  return [...ratosDelDia(hours, ayer, timezone), ...ratosDelDia(soloLaSemana(hours), ayer, timezone)].some(
    rato => rato.startsAt <= startsAt && rato.endsAt > startsAt,
  )
}
