import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import type { OperatingHours } from '../dashboard/reservationSettings.service'

/**
 * Única lectura del horario semanal de reservas (hz:dfe25992:D33): un turno que cierra «antes» de abrir (18:00 a 02:00) cierra al día
 * siguiente, y es del día en que ABRE: la 1:00 a. m. del sábado es de la noche del viernes, aunque el sábado esté cerrado.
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

/** Los turnos que ABREN en esa fecha (vacío si el día está apagado). */
export function ratosDelDia(hours: OperatingHours, fecha: string, timezone: string): Rato[] {
  const dia = hours[diaDeLaSemana(fecha)]
  if (!dia?.enabled || !Array.isArray(dia.ranges)) return []
  return dia.ranges.flatMap(rango => ratoAbierto(fecha, timezone, rango?.open, rango?.close) ?? [])
}

/** Los turnos que pueden estar abiertos a esa hora: los de su fecha y los de la noche anterior. */
export function nocheDelDia(hours: OperatingHours, instante: Date, timezone: string): Rato[] {
  const fecha = formatInTimeZone(instante, timezone, 'yyyy-MM-dd')
  return [...ratosDelDia(hours, otroDia(fecha, -1), timezone), ...ratosDelDia(hours, fecha, timezone)]
}
