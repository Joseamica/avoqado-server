import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import type { HorarioSemanal } from '@/services/delivery-channels/core/deliveryHours.service'
import { toMinutes } from '@/services/mobile/menu.mobile.service'
import { AL_LLEGAR_MAX_HORAS, AL_LLEGAR_MIN_RESTANTE_MIN } from './constants'

const DAY_KEYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'] as const

/** «HH:MM» de 00:00 a 23:59, con dos dígitos. El MISMO patrón usa el Zod de ajustes (tarea 13). */
export const HHMM_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/
export const MAX_RANGES_PER_DAY = 4

/**
 * H5 (r2): la ÚNICA validación del horario de PEDIDOS; la usan la precarga (tarea 4) y el Zod de ajustes (tarea 13).
 * Como `esHorarioValido` de reparto, pero el cierre PUEDE ser menor que la apertura: 22:00–02:00 sigue abierto en la
 * madrugada del día siguiente (igual que `isWithinHours`). El contrato de reparto no se toca.
 */
export function isValidOrderingHours(v: unknown): v is HorarioSemanal {
  if (!v || typeof v !== 'object') return false
  const semana = v as Record<string, { enabled?: unknown; ranges?: unknown } | undefined>
  return DAY_KEYS.every(dia => {
    const d = semana[dia]
    if (!d || typeof d.enabled !== 'boolean' || !Array.isArray(d.ranges) || d.ranges.length > MAX_RANGES_PER_DAY) return false
    // Un día abierto sin franjas abriría «de nunca a nunca»: se rechaza el horario entero (misma regla que reparto).
    if (d.enabled && d.ranges.length === 0) return false
    return (d.ranges as Array<{ open?: unknown; close?: unknown } | null>).every(
      r =>
        typeof r?.open === 'string' &&
        typeof r?.close === 'string' &&
        HHMM_PATTERN.test(r.open) &&
        HHMM_PATTERN.test(r.close) &&
        r.open !== r.close, // una franja de largo cero no abre nunca
    )
  })
}

/**
 * ¿`now` cae dentro del horario semanal, en la hora de pared del venue? `null` = sin restricción.
 * La franja que cruza la medianoche (20:00–02:00) sigue vigente en la madrugada del día siguiente.
 */
export function isWithinHours(hours: HorarioSemanal | null | undefined, now: Date, timezone: string): boolean {
  if (!hours) return true
  const todayIdx = Number(formatInTimeZone(now, timezone, 'i')) % 7 // 'i': 1 = lunes … 7 = domingo → 0 = domingo
  const yesterdayIdx = (todayIdx + 6) % 7
  const [h, m] = formatInTimeZone(now, timezone, 'HH:mm').split(':').map(Number)
  const nowMin = h * 60 + m

  const today = hours[DAY_KEYS[todayIdx]]
  if (today?.enabled) {
    for (const r of today.ranges ?? []) {
      const open = toMinutes(r.open)
      const close = toMinutes(r.close)
      if (open === null || close === null) continue
      if (open <= close ? nowMin >= open && nowMin < close : nowMin >= open) return true
    }
  }

  const yesterday = hours[DAY_KEYS[yesterdayIdx]]
  if (yesterday?.enabled) {
    for (const r of yesterday.ranges ?? []) {
      const open = toMinutes(r.open)
      const close = toMinutes(r.close)
      if (open === null || close === null) continue
      if (open > close && nowMin < close) return true
    }
  }
  return false
}

/**
 * T4: ¿a qué hora cierra la franja vigente? `null` si no hay horario, `now` está fuera de horario o no hay un cierre futuro (R45).
 * R32: junta las franjas contiguas (09–13 + 13–17 ⇒ cierra 17:00; martes 20–00 + miércoles 00–02 ⇒ 02:00).
 * Trabaja en minutos desde la medianoche local de hoy (ayer = −1440, mañana = +1440).
 */
export function closesAt(hours: HorarioSemanal | null | undefined, now: Date, timezone: string): Date | null {
  if (!hours) return null
  const todayIdx = Number(formatInTimeZone(now, timezone, 'i')) % 7
  const [h, m] = formatInTimeZone(now, timezone, 'HH:mm').split(':').map(Number)
  const nowMin = h * 60 + m

  const spans: Array<[number, number]> = []
  for (const offset of [-1, 0, 1]) {
    const day = hours[DAY_KEYS[(todayIdx + 7 + offset) % 7]]
    if (!day?.enabled) continue
    for (const r of day.ranges ?? []) {
      const open = toMinutes(r.open)
      const close = toMinutes(r.close)
      if (open === null || close === null || open === close) continue
      spans.push([offset * 1440 + open, offset * 1440 + (open < close ? close : close + 1440)])
    }
  }
  spans.sort((a, b) => a[0] - b[0])

  let end: number | null = null
  for (const [open, close] of spans) {
    if (end === null) {
      if (open <= nowMin && nowMin < close) end = close
    } else if (open <= end) end = Math.max(end, close)
    else break
  }
  if (end === null) return null

  return instanteDeHoraDePared(paredDeHoy(formatInTimeZone(now, timezone, 'yyyy-MM-dd'), end), timezone, now)
}

/** «YYYY-MM-DDTHH:mm:00» de `min` minutos desde la medianoche de la fecha local `hoy` (puede ser negativo o pasar de 1440). */
function paredDeHoy(hoy: string, min: number): string {
  const dayShift = Math.floor(min / 1440)
  const minDelDia = min - dayShift * 1440
  const date = new Date(`${hoy}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() + dayShift)
  const hh = String(Math.floor(minDelDia / 60)).padStart(2, '0')
  const mm = String(minDelDia % 60).padStart(2, '0')
  return `${date.toISOString().slice(0, 10)}T${hh}:${mm}:00`
}

/**
 * Hora de pared del venue («YYYY-MM-DDTHH:mm:ss», respeta el DST) → el primer instante POSTERIOR a `now` que la tiene; `null` si ya pasó.
 * R45: con el negocio abierto el cierre nunca queda en o antes de ahora. En la hora repetida (el reloj se atrasa) da la primera
 * aparición antes de ella y la segunda entre las dos; si tampoco hay instante futuro (esa hora no existe ese día), null: quien fija el
 * plazo usa sus 30 min.
 * ponytail: supone cambios de horario de 1 h (los de México y EE. UU.); otra amplitud cae en null = 30 min.
 */
/** ¿Esa hora de pared existe ese día? En el salto de primavera (02:00 → 03:00) las 02:30 no existen. */
function existeLaHora(wall: string, timezone: string): boolean {
  return formatInTimeZone(fromZonedTime(wall, timezone), timezone, "yyyy-MM-dd'T'HH:mm:ss") === wall
}

export function instanteDeHoraDePared(wall: string, timezone: string, now: Date): Date | null {
  const primera = fromZonedTime(wall, timezone)
  if (primera > now) return primera
  const otraVez = new Date(primera.getTime() + 3_600_000)
  return otraVez > now && formatInTimeZone(otraVez, timezone, "yyyy-MM-dd'T'HH:mm:ss") === wall ? otraVez : null
}

/**
 * Pedir sin caja prendida (§3.2): hasta cuándo vale un pedido «al llegar» (`valeHasta`) y cuándo abre la tienda (`abrimos`, null si ya
 * está en horario). Día de servicio = las franjas del día local en que abren (la que pasa de medianoche es del día en que abre); las que
 * se tocan son una sola ventana (R32). En horario y con ≥ AL_LLEGAR_MIN_RESTANTE_MIN en la ventana FINAL del día → `valeHasta` = su
 * cierre. Si no → la siguiente apertura y el cierre de su día. `null` sin horario, sin apertura útil o con `valeHasta` a más de
 * AL_LLEGAR_MAX_HORAS. Los minutos que quedan se miden en instantes reales: en la hora repetida nunca sale un `valeHasta` a < 60 min.
 */
export function ventanaAlLlegar(
  hours: HorarioSemanal | null | undefined,
  now: Date,
  timezone: string,
): { valeHasta: Date; abrimos: Date | null } | null {
  if (!hours) return null
  const hoy = formatInTimeZone(now, timezone, 'yyyy-MM-dd')
  const todayIdx = Number(formatInTimeZone(now, timezone, 'i')) % 7
  const [h, m] = formatInTimeZone(now, timezone, 'HH:mm').split(':').map(Number)
  const nowMin = h * 60 + m
  const instante = (min: number) => instanteDeHoraDePared(paredDeHoy(hoy, min), timezone, now)

  // Ventanas por día de servicio, en minutos desde la medianoche local de hoy. Con el tope de 48 h basta mirar hasta +3 días (el spec dice
  // 7, el resultado es el mismo): +2 ya cubre las 48 h y el +3 queda de margen por si un día de 23 h (cambio de horario) las acorta.
  const dias: Array<Array<[number, number]>> = []
  for (let d = -1; d <= 3; d++) {
    const dia = hours[DAY_KEYS[(todayIdx + 7 + d) % 7]]
    const franjas: Array<[number, number]> = []
    for (const r of dia?.enabled ? (dia.ranges ?? []) : []) {
      const open = toMinutes(r.open)
      const close = toMinutes(r.close)
      if (open === null || close === null || open === close) continue
      franjas.push([d * 1440 + open, d * 1440 + (open < close ? close : close + 1440)])
    }
    franjas.sort((a, b) => a[0] - b[0])
    const ventanas: Array<[number, number]> = []
    for (const [abre, cierra] of franjas) {
      const ultima = ventanas[ventanas.length - 1]
      if (ultima && abre <= ultima[1]) ultima[1] = Math.max(ultima[1], cierra)
      else ventanas.push([abre, cierra])
    }
    dias.push(ventanas)
  }

  const minimoMs = AL_LLEGAR_MIN_RESTANTE_MIN * 60_000
  const resultado = (abrimos: Date | null, valeHasta: Date) =>
    valeHasta.getTime() - now.getTime() > AL_LLEGAR_MAX_HORAS * 3_600_000 ? null : { valeHasta, abrimos }

  // En horario: ¿a la ventana final de SU día le quedan ≥ 60 min (a partir de ahora, o de su apertura si aún no abre)? Las franjas de
  // días distintos pueden solaparse (la validación lo permite): vale el primer día de servicio con ahora dentro que lo cumpla.
  for (const ventanas of dias) {
    if (!ventanas.some(([abre, cierra]) => abre <= nowMin && nowMin < cierra)) continue
    const [abre, cierra] = ventanas[ventanas.length - 1]
    const cierre = instante(cierra)
    // Codex r4: una apertura que no existe ese día (primavera) no sirve para medir los 60 min.
    const desde = abre <= nowMin ? now : existeLaHora(paredDeHoy(hoy, abre), timezone) ? instante(abre) : null
    if (cierre && desde && cierre.getTime() - desde.getTime() >= minimoMs) return resultado(null, cierre)
  }

  // La siguiente apertura y el cierre de su día; nunca con un `valeHasta` a < 60 min de ahora.
  for (const ventanas of dias) {
    if (!ventanas.length) continue
    const cierre = instante(ventanas[ventanas.length - 1][1])
    if (!cierre || cierre.getTime() - now.getTime() < minimoMs) continue
    // Codex C7 y R2-7: la apertura cuyo instante futuro es el MÁS TEMPRANO, no la primera por hora de pared: en la hora repetida una
    // apertura «ya pasada» vuelve a ocurrir, y puede hacerlo después de otra que el reloj pone más tarde.
    // R2-7 y Codex r3: sólo se salta una APERTURA que no existe ese día (el reloj se adelanta); un cierre así sigue siendo cierre.
    const abrimos = ventanas
      .map(([abre]) => (existeLaHora(paredDeHoy(hoy, abre), timezone) ? instante(abre) : null))
      .filter((d): d is Date => d !== null)
      .sort((a, b) => a.getTime() - b.getTime())[0]
    if (abrimos) return resultado(abrimos, cierre)
  }
  return null
}

/**
 * Shake al salir: con la barra cerrada, el primer instante después de `now` en que vuelve a abrir, en los próximos 7 días; `null` si no
 * abre. Una apertura que no existe ese día (el reloj se adelanta) se salta, como en `ventanaAlLlegar`.
 */
export function proximaApertura(hours: HorarioSemanal, now: Date, timezone: string): Date | null {
  const hoy = formatInTimeZone(now, timezone, 'yyyy-MM-dd')
  const todayIdx = Number(formatInTimeZone(now, timezone, 'i')) % 7
  for (let d = 0; d <= 7; d++) {
    const dia = hours[DAY_KEYS[(todayIdx + d) % 7]]
    const abren = (dia?.enabled ? (dia.ranges ?? []) : [])
      .map(r => toMinutes(r.open))
      .map(min => (min === null ? null : paredDeHoy(hoy, d * 1440 + min)))
      .map(pared => (pared && existeLaHora(pared, timezone) ? instanteDeHoraDePared(pared, timezone, now) : null))
      .filter((t): t is Date => t !== null)
    if (abren.length > 0) return new Date(Math.min(...abren.map(t => t.getTime())))
  }
  return null
}
