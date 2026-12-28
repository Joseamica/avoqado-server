/**
 * Centralized Date/Time Utility for Avoqado Backend
 *
 * **CRITICAL: This file MUST stay in sync with frontend's datetime.ts**
 *
 * **Best Practices (Stripe, AWS, Shopify standard):**
 * - STORE: Always UTC in PostgreSQL (Prisma handles this automatically) ✅
 * - TRANSMIT: Always ISO 8601 with Z suffix (e.g., "2025-10-29T12:30:00.000Z") ✅
 * - COMPUTE: Convert to venue timezone for date range calculations ✅
 * - ISOLATE: Each venue operates in its own timezone ✅
 *
 * **Architecture:**
 *
 * Frontend (Luxon) ──[ISO 8601 UTC]──> Backend (date-fns-tz) ──> Database (UTC)
 *                      ^                                ^
 *                      |                                |
 *              "2025-10-29T12:30:00.000Z"    new Date() / Prisma
 *
 * **Key Principle:**
 * When filtering data by date ranges, we must consider the venue's timezone.
 * Example: "Today" in Mexico City (CST) is different from "Today" in UTC.
 *
 * **Usage Examples:**
 *
 * ```typescript
 * // In controllers:
 * import { parseDateRange, getVenueDateRange } from '@/utils/datetime'
 *
 * // Parse ISO strings from frontend:
 * const { from, to } = parseDateRange(req.query.fromDate, req.query.toDate)
 *
 * // Get relative date ranges in venue timezone:
 * const range = getVenueDateRange('last7days', venue.timezone)
 *
 * // In Prisma queries:
 * const orders = await prisma.order.findMany({
 *   where: {
 *     venueId,
 *     createdAt: { gte: from, lte: to }  // Prisma converts to UTC automatically
 *   }
 * })
 * ```
 */

import { startOfDay, endOfDay, subDays, startOfWeek, endOfWeek, startOfMonth, endOfMonth, parseISO, isValid, formatISO } from 'date-fns'
import { formatInTimeZone, fromZonedTime, toZonedTime } from 'date-fns-tz'

import { BadRequestError } from '../errors/AppError'
import { diaDeNegocioDe, finDelDiaDeNegocio, hoyDeNegocio, inicioDelDiaDeNegocio } from './diaDeNegocio'
import { addCivilDays } from './venueDateKeys'

/**
 * Default timezone for Mexico (most common for Avoqado venues)
 */
export const DEFAULT_TIMEZONE = 'America/Mexico_City'

/**
 * CRITICAL: Database Timezone Reality (verified 2026-02-06)
 *
 * PostgreSQL is configured with timezone = 'America/Mexico_City', and datetime
 * columns use `timestamp without time zone`.
 *
 * **Prisma stores REAL UTC.** Prisma sends JavaScript Date values (which are
 * internally UTC) as literal timestamps to PostgreSQL. PG stores them as-is
 * in `timestamp without time zone` columns, bypassing its timezone setting.
 * Verified: payment at 1:10 PM Mexico → DB shows 19:10 (= 1:10 PM + 6h UTC).
 *
 * **Raw SQL NOW() stores Mexico local time.** When PG evaluates NOW(), it
 * applies its timezone setting and stores the local result.
 *
 * SOLUTION: Use fromZonedTime() to convert venue-local boundaries to real UTC.
 * Example: "Feb 6 midnight Mexico" → fromZonedTime → 2026-02-06T06:00:00Z (UTC)
 *
 * IMPORTANT: Do NOT use setHours(0,0,0,0) — that creates UTC midnight, not
 * venue midnight. Do NOT use "fake UTC" (new Date('...T00:00:00.000Z')) for
 * Prisma-stored data — it's 6 hours off.
 */

/**
 * Get start of day in venue timezone, converted to real UTC for Prisma queries.
 *
 * Example: venueStartOfDay('America/Mexico_City') on Feb 6
 *   → midnight Mexico = 2026-02-06T06:00:00.000Z (UTC)
 *
 * @param timezone - Venue IANA timezone
 * @param referenceDate - Date to get start of day for (default: now)
 */
export function venueStartOfDay(timezone: string = DEFAULT_TIMEZONE, referenceDate?: Date): Date {
  const ref = referenceDate ?? new Date()
  const venueNow = toZonedTime(ref, timezone)
  return fromZonedTime(startOfDay(venueNow), timezone)
}

/**
 * Desde qué instante rige una tarifa, un costo o un plazo. El panel manda el DÍA elegido como medianoche UTC, que en México son las
 * 6 p. m. de la víspera: esa noche ya se cobraba con la nueva (hz:a2645786:D3). Un día empieza a las 0:00 de México; con hora es «desde
 * ahora» y se respeta. Una fila que ya estaba guardada a medianoche UTC conserva su instante: ahí mismo terminó la anterior.
 */
export function inicioDeVigencia(fecha: Date): Date {
  return fecha.getTime() % 86_400_000 === 0 ? fromZonedTime(`${fecha.toISOString().slice(0, 10)}T00:00:00`, DEFAULT_TIMEZONE) : fecha
}

/**
 * Get end of day in venue timezone, converted to real UTC for Prisma queries.
 *
 * Example: venueEndOfDay('America/Mexico_City') on Feb 6
 *   → 23:59:59.999 Mexico = 2026-02-07T05:59:59.999Z (UTC)
 *
 * @param timezone - Venue IANA timezone
 * @param referenceDate - Date to get end of day for (default: now)
 */
export function venueEndOfDay(timezone: string = DEFAULT_TIMEZONE, referenceDate?: Date): Date {
  const ref = referenceDate ?? new Date()
  const venueNow = toZonedTime(ref, timezone)
  return fromZonedTime(endOfDay(venueNow), timezone)
}

/**
 * Get start of day N days offset from now in venue timezone for Prisma queries.
 * Use negative values for past dates.
 *
 * Example: venueStartOfDayOffset('America/Mexico_City', -7)
 *   → midnight 7 days ago in Mexico, converted to real UTC
 *
 * @param timezone - Venue IANA timezone
 * @param daysOffset - Number of days to offset (negative = past)
 */
export function venueStartOfDayOffset(timezone: string = DEFAULT_TIMEZONE, daysOffset: number = 0): Date {
  const now = new Date()
  const venueNow = toZonedTime(now, timezone)
  const offsetDay = subDays(startOfDay(venueNow), -daysOffset)
  return fromZonedTime(offsetDay, timezone)
}

/**
 * Get start of month in venue timezone, converted to real UTC for Prisma queries.
 *
 * Example: venueStartOfMonth('America/Mexico_City') on Feb 6
 *   → Feb 1 midnight Mexico = 2026-02-01T06:00:00.000Z (UTC)
 *
 * @param timezone - Venue IANA timezone
 */
export function venueStartOfMonth(timezone: string = DEFAULT_TIMEZONE): Date {
  const now = new Date()
  const venueNow = toZonedTime(now, timezone)
  return fromZonedTime(startOfMonth(venueNow), timezone)
}

/**
 * Parse ISO date strings from frontend and convert to real UTC range
 * using venue timezone boundaries.
 *
 * Frontend sends ISO strings (e.g., "2026-02-06T06:00:00.000Z" or "2026-02-06").
 * This function creates venue-timezone start/end-of-day boundaries in real UTC
 * for Prisma queries.
 *
 * @param fromDate - ISO string or YYYY-MM-DD from frontend
 * @param toDate - ISO string or YYYY-MM-DD from frontend
 * @param timezone - Venue IANA timezone
 * @param defaultDays - Fallback days if dates not provided
 * @param horaDeCorte - Día de negocio (hz:117e7d39:D6): con ella, cada día va de esa hora a 1 ms antes de esa hora del día
 *   siguiente (`diaDeNegocio.ts`); un instante se lleva al día de negocio que lo contiene. Omitida: exactamente medianoche a
 *   medianoche, como siempre (fiscal y organización no la pasan).
 */
export function parseDbDateRange(
  fromDate?: string,
  toDate?: string,
  timezone: string = DEFAULT_TIMEZONE,
  defaultDays: number = 1,
  horaDeCorte?: number,
): DateRange {
  if (horaDeCorte != null) return rangoDelDiaDeNegocio(fromDate, toDate, timezone, defaultDays, horaDeCorte)

  let from: Date
  let to: Date

  // A bare `YYYY-MM-DD` is a venue-LOCAL calendar day. We must NOT parse it with
  // parseISO (→ midnight in the Node RUNTIME tz): on a UTC host (prod default, no
  // TZ set) parseISO('2026-06-02') = 2026-06-02T00:00:00Z = jun-1 18:00 in Mexico,
  // so venueStartOfDay floored it to jun-1 — the whole range shifted a day earlier
  // (income statement / org dashboard reported the wrong days on prod). fromZonedTime
  // interprets the naive string in the VENUE tz, runtime-independent. Full ISO instants
  // (e.g. "...Z") are already absolute, so keep the venue-day-of-that-instant behaviour.
  const isBareDay = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s)

  if (fromDate) {
    // 400 (no 500): una fecha con formato válido pero irreal (mes 13, día 99, 30-feb) llega aquí.
    if (!isValid(parseISO(fromDate))) throw new BadRequestError(`La fecha inicial '${fromDate}' no es una fecha válida.`)
    from = isBareDay(fromDate) ? fromZonedTime(`${fromDate}T00:00:00.000`, timezone) : venueStartOfDay(timezone, parseISO(fromDate))
  } else {
    from = venueStartOfDayOffset(timezone, -defaultDays)
  }

  if (toDate) {
    if (!isValid(parseISO(toDate))) throw new BadRequestError(`La fecha final '${toDate}' no es una fecha válida.`)
    to = isBareDay(toDate) ? fromZonedTime(`${toDate}T23:59:59.999`, timezone) : venueEndOfDay(timezone, parseISO(toDate))
  } else {
    to = venueEndOfDay(timezone)
  }

  return { from, to }
}

/** `parseDbDateRange` con día de negocio. Un día suelto nunca pasa por `parseISO`: sólo un instante completo («…Z»). */
function rangoDelDiaDeNegocio(
  fromDate: string | undefined,
  toDate: string | undefined,
  tz: string,
  defaultDays: number,
  hora: number,
): DateRange {
  const diaDe = (s: string, cual: string) => {
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s // lo valida inicio/fin (400 si es irreal)
    const instante = parseISO(s)
    if (!isValid(instante)) throw new BadRequestError(`La fecha ${cual} '${s}' no es una fecha válida.`)
    return diaDeNegocioDe(instante, tz, hora)
  }
  const hoy = hoyDeNegocio(tz, new Date(), hora)
  const desde = fromDate ? diaDe(fromDate, 'inicial') : addCivilDays(hoy, -defaultDays)
  const hasta = toDate ? diaDe(toDate, 'final') : hoy
  return { from: inicioDelDiaDeNegocio(desde, tz, hora), to: finDelDiaDeNegocio(hasta, tz, hora) }
}

/**
 * Date range type returned by all date range functions
 */
export interface DateRange {
  from: Date
  to: Date
}

/**
 * Supported relative date range types (matches frontend filters)
 */
export type RelativeDateRange =
  | 'today'
  | 'yesterday'
  | 'last7days'
  | 'last30days'
  | 'thisWeek' // Últimos 7 días (NOT calendar week)
  | 'thisMonth' // Últimos 30 días (NOT calendar month)
  | 'lastWeek' // Previous 7 days
  | 'lastMonth' // Previous 30 days
  | 'allTime' // All historical data (from 2020-01-01)

/**
 * Parse ISO 8601 date strings from frontend to Date objects
 *
 * **CRITICAL:** Frontend always sends ISO strings with 'Z' suffix (UTC)
 * Example: "2025-10-29T12:30:00.000Z"
 *
 * @param fromDate - ISO string from frontend query parameter
 * @param toDate - ISO string from frontend query parameter
 * @param defaultDays - Number of days to look back if dates not provided (default: 7)
 * @returns DateRange with from/to as Date objects in UTC
 *
 * @example
 * // In controller:
 * const { fromDate, toDate } = req.query
 * const { from, to } = parseDateRange(fromDate, toDate)
 *
 * // Result: { from: Date(UTC), to: Date(UTC) }
 */
export function parseDateRange(fromDate?: string, toDate?: string, defaultDays: number = 7): DateRange {
  let from: Date
  let to: Date

  // Parse fromDate
  if (fromDate) {
    const parsedFrom = parseISO(fromDate)
    if (!isValid(parsedFrom)) {
      throw new Error(`Invalid fromDate: ${fromDate}. Expected ISO 8601 format.`)
    }
    from = parsedFrom
  } else {
    // Default: N days ago
    from = subDays(new Date(), defaultDays)
  }

  // Parse toDate
  if (toDate) {
    const parsedTo = parseISO(toDate)
    if (!isValid(parsedTo)) {
      throw new Error(`Invalid toDate: ${toDate}. Expected ISO 8601 format.`)
    }
    to = parsedTo
  } else {
    // Default: now
    to = new Date()
  }

  return { from, to }
}

/**
 * Get date range for relative period in venue's timezone
 *
 * **CRITICAL:** This function ensures date ranges match the dashboard frontend exactly.
 *
 * **Key Difference from Naive Approach:**
 * - "Today" means start/end of day in VENUE timezone, not UTC
 * - "Last 7 days" means exactly 7 days from now, not calendar week
 *
 * @param period - Relative date period (e.g., 'today', 'last7days')
 * @param timezone - Venue timezone (IANA format, e.g., 'America/Mexico_City')
 * @param horaDeCorte - Día de negocio (hz:117e7d39:D6): con ella, 'today' y 'yesterday' son días de negocio (de esa hora a 1 ms antes
 *   de esa hora del día siguiente; a la 1:30 a. m. «hoy» todavía es ayer). Los periodos sin frontera de día (N × 24 h) no cambian.
 *   Omitida: medianoche a medianoche, como siempre (las reservas no la pasan).
 * @returns DateRange with from/to in UTC (for Prisma queries)
 *
 * @example
 * // Get "today" in Mexico City timezone:
 * const range = getVenueDateRange('today', 'America/Mexico_City')
 * // If current time in Mexico is Oct 29 2025 14:30 CST
 * // Returns: {
 * //   from: Oct 29 2025 00:00:00 CST → Oct 29 2025 06:00:00 UTC
 * //   to:   Oct 29 2025 23:59:59 CST → Oct 30 2025 05:59:59 UTC
 * // }
 *
 * @example
 * // Get "last 7 days" (matches dashboard filter):
 * const range = getVenueDateRange('last7days', 'America/Mexico_City')
 * // Returns: from = 7 days ago, to = now (both in UTC)
 */
export function getVenueDateRange(period: RelativeDateRange, timezone: string = DEFAULT_TIMEZONE, horaDeCorte?: number): DateRange {
  if (horaDeCorte != null && (period === 'today' || period === 'yesterday')) {
    const hoy = hoyDeNegocio(timezone, new Date(), horaDeCorte)
    const dia = period === 'today' ? hoy : addCivilDays(hoy, -1)
    return { from: inicioDelDiaDeNegocio(dia, timezone, horaDeCorte), to: finDelDiaDeNegocio(dia, timezone, horaDeCorte) }
  }

  // Get current time in venue timezone
  const nowUtc = new Date()
  const nowVenue = toZonedTime(nowUtc, timezone)

  let from: Date
  let to: Date

  switch (period) {
    case 'today':
      // Start and end of today in venue timezone
      from = fromZonedTime(startOfDay(nowVenue), timezone)
      to = fromZonedTime(endOfDay(nowVenue), timezone)
      break

    case 'yesterday':
      // Start and end of yesterday in venue timezone
      const yesterdayVenue = subDays(nowVenue, 1)
      from = fromZonedTime(startOfDay(yesterdayVenue), timezone)
      to = fromZonedTime(endOfDay(yesterdayVenue), timezone)
      break

    case 'last7days':
    case 'thisWeek':
      // Last 7 days from now (NOT calendar week)
      // This matches dashboard "Últimos 7 días" filter
      from = subDays(nowUtc, 7)
      to = nowUtc
      break

    case 'last30days':
    case 'thisMonth':
      // Last 30 days from now (NOT calendar month)
      // This matches dashboard "Últimos 30 días" filter
      from = subDays(nowUtc, 30)
      to = nowUtc
      break

    case 'lastWeek':
      // Previous 7-day period
      from = subDays(nowUtc, 14)
      to = subDays(nowUtc, 7)
      break

    case 'lastMonth':
      // Previous 30-day period
      from = subDays(nowUtc, 60)
      to = subDays(nowUtc, 30)
      break

    case 'allTime':
      // All historical data — start from 2020-01-01 UTC
      from = new Date('2020-01-01T00:00:00.000Z')
      to = nowUtc
      break

    default:
      throw new Error(`Unsupported period: ${period}`)
  }

  return { from, to }
}

/**
 * Get date range for calendar week in venue timezone
 *
 * **USE WITH CAUTION:** This returns the calendar week (Monday-Sunday),
 * which is different from "last 7 days". Most dashboard filters use
 * "last 7 days", not calendar weeks.
 *
 * @param timezone - Venue timezone
 * @returns DateRange for current calendar week in venue timezone
 */
export function getCalendarWeek(timezone: string = DEFAULT_TIMEZONE): DateRange {
  const nowUtc = new Date()
  const nowVenue = toZonedTime(nowUtc, timezone)

  const weekStart = startOfWeek(nowVenue, { weekStartsOn: 1 }) // Monday
  const weekEnd = endOfWeek(nowVenue, { weekStartsOn: 1 })

  return {
    from: fromZonedTime(weekStart, timezone),
    to: fromZonedTime(weekEnd, timezone),
  }
}

/**
 * Get date range for calendar month in venue timezone
 *
 * **USE WITH CAUTION:** This returns the calendar month (1st-31st),
 * which is different from "last 30 days". Most dashboard filters use
 * "last 30 days", not calendar months.
 *
 * @param timezone - Venue timezone
 * @returns DateRange for current calendar month in venue timezone
 */
export function getCalendarMonth(timezone: string = DEFAULT_TIMEZONE): DateRange {
  const nowUtc = new Date()
  const nowVenue = toZonedTime(nowUtc, timezone)

  const monthStart = startOfMonth(nowVenue)
  const monthEnd = endOfMonth(nowVenue)

  return {
    from: fromZonedTime(monthStart, timezone),
    to: fromZonedTime(monthEnd, timezone),
  }
}

/**
 * Format a Date object to ISO 8601 string with Z suffix
 *
 * Use this when sending dates back to frontend in API responses.
 *
 * @param date - Date object (assumed to be in UTC)
 * @returns ISO string like "2025-10-29T12:30:00.000Z"
 *
 * @example
 * const order = await prisma.order.findUnique({ where: { id } })
 * res.json({
 *   order: {
 *     ...order,
 *     createdAt: toISOString(order.createdAt)
 *   }
 * })
 */
export function toISOString(date: Date): string {
  return formatISO(date, { format: 'extended' })
}

/**
 * Convert UTC date to venue timezone for display/logging
 *
 * **IMPORTANT:** Use this ONLY for logging or admin displays.
 * Always store and transmit dates in UTC.
 *
 * @param date - UTC Date object
 * @param timezone - Venue timezone
 * @returns Date object adjusted to venue timezone
 *
 * @example
 * const orderCreatedAt = new Date('2025-10-29T18:30:00.000Z') // UTC
 * const venueTime = toVenueTime(orderCreatedAt, 'America/Mexico_City')
 * // Result: Oct 29 2025 12:30:00 (CST, UTC-6)
 */
export function toVenueTime(date: Date, timezone: string = DEFAULT_TIMEZONE): Date {
  return toZonedTime(date, timezone)
}

/**
 * Format date in venue timezone for human-readable display
 *
 * @param date - UTC Date object
 * @param timezone - Venue timezone
 * @param formatString - date-fns format string (default: 'yyyy-MM-dd HH:mm:ss')
 * @returns Formatted string in venue timezone
 *
 * @example
 * const orderTime = new Date('2025-10-29T18:30:00.000Z')
 * formatInVenueTimezone(orderTime, 'America/Mexico_City')
 * // Returns: "2025-10-29 12:30:00" (CST)
 */
export function formatInVenueTimezone(
  date: Date,
  timezone: string = DEFAULT_TIMEZONE,
  formatString: string = 'yyyy-MM-dd HH:mm:ss',
): string {
  // 🔴 NOT `format(date, fmt, { timeZone })`: in date-fns-tz that option only feeds
  // the `z` tokens and the wall clock comes from the HOST tz (UTC in prod/CI) —
  // a 20:00 Mexico payment rendered as the next day. `formatInTimeZone` converts.
  return formatInTimeZone(date, timezone, formatString)
}

/**
 * One Intl formatter per zone string (a handful in all): `formatInTimeZone` builds one per call, ~40 µs a row. An invalid zone
 * caches the default one under its own name (no retry per row). Capped: venue zones are user input (case variants…).
 */
const relojes = new Map<string, Intl.DateTimeFormat>()
const nuevoReloj = (timeZone: string) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'longOffset',
  })
function relojDe(timezone: string): Intl.DateTimeFormat {
  let reloj = relojes.get(timezone)
  if (!reloj) {
    try {
      reloj = nuevoReloj(timezone)
    } catch {
      reloj = nuevoReloj(DEFAULT_TIMEZONE)
    }
    if (relojes.size >= 200) relojes.clear() // ponytail: a full clear is enough for a cache of a few zones
    relojes.set(timezone, reloj)
  }
  return reloj
}

/**
 * The venue's wall clock at `instante`, in parts («2026», «11», «21», «20», «30», «00», «-06:00»). For exports that write one date
 * per row (D13): a cached formatter per zone, so 20,000 rows don't hold the event loop. A zone that is not valid IANA («GMT-6»)
 * falls back to `DEFAULT_TIMEZONE` instead of throwing.
 */
export function relojDelNegocio(
  instante: Date,
  timezone: string | null | undefined,
): { anio: string; mes: string; dia: string; hora: string; minuto: string; segundo: string; desfase: string } {
  // Una zona IANA cabe en 64 caracteres: un texto más largo no entra al caché como llave (Codex r6), va el default.
  const zona = timezone && timezone.length <= 64 ? timezone : DEFAULT_TIMEZONE
  const p: Record<string, string> = {}
  for (const { type, value } of relojDe(zona).formatToParts(instante)) p[type] = value
  // longOffset: «GMT-06:00», or «GMT» at offset zero.
  const desfase = p.timeZoneName === 'GMT' ? '+00:00' : (p.timeZoneName ?? '').replace('GMT', '')
  return { anio: p.year, mes: p.month, dia: p.day, hora: p.hour, minuto: p.minute, segundo: p.second, desfase }
}

/**
 * Validate if a string is a valid IANA timezone
 *
 * @param timezone - Timezone string to validate
 * @returns true if valid, false otherwise
 *
 * @example
 * isValidTimezone('America/Mexico_City') // true
 * isValidTimezone('Invalid/Timezone') // false
 */
export function isValidTimezone(timezone: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: timezone })
    return true
  } catch {
    return false
  }
}

/**
 * La zona del negocio si es IANA válida; si no (vacía, `null`, un legado como «GMT-6»), `America/Mexico_City`.
 * Formatear una fecha con una zona inválida lanza `RangeError`: un aviso de cobro no puede perderse por eso.
 */
export function zonaValida(timezone: string | null | undefined): string {
  return timezone && isValidTimezone(timezone) ? timezone : DEFAULT_TIMEZONE
}

/** «12 de enero a las 8:44 a.m.», en la zona del negocio: hasta cuándo o desde cuándo se puede algo. Un día sin hora se queda corto. */
export function fechaConHora(instante: Date, timezone: string | null | undefined): string {
  const timeZone = zonaValida(timezone)
  const dia = instante.toLocaleDateString('es-MX', { day: 'numeric', month: 'long', timeZone })
  const hora = instante.toLocaleTimeString('es-MX', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone })
  return `${dia} a ${hora.startsWith('1:') ? 'la' : 'las'} ${hora}`
}

/** En qué zona se lee el día de una fecha de orden de compra: la del negocio o, si el panel viejo guardó un día sin hora, la universal. */
export function zonaDeLaOrden(instante: Date, timezone: string | null | undefined): string {
  // ponytail: medianoche UTC exacta = el panel viejo, que ya era un día de calendario. Una hora real del SERVIDOR en ese
  // milisegundo exacto saldría un día después; para borrar esta regla, corregir esas filas en la base (igual que el DASHBOARD).
  return instante.getTime() % 86_400_000 === 0 ? 'UTC' : zonaValida(timezone)
}

/**
 * El DÍA de una fecha de orden de compra (la de orden o la de entrega esperada), formateado en español, para lo que lee el
 * proveedor (PDF y correo). Misma regla que el DASHBOARD (`fechasDeLaOrden.ts` › `diaDeLaOrden`): el panel nuevo guarda la
 * medianoche del negocio, el SERVIDOR (reorden, POS) la hora real, y el panel viejo la medianoche UTC del día. Sin `timeZone`,
 * producción (UTC) ponía el día siguiente a una orden de las 22:33 de México (hz:7b93121d:D3).
 */
export function fechaDeLaOrden(
  valor: Date | string,
  timezone: string | null | undefined,
  opciones: Intl.DateTimeFormatOptions = {},
): string {
  const instante = new Date(valor)
  return instante.toLocaleDateString('es-MX', { ...opciones, timeZone: zonaDeLaOrden(instante, timezone) })
}

/**
 * Get timezone offset in hours for a given timezone
 *
 * @param timezone - IANA timezone
 * @returns Offset in hours (e.g., -6 for CST)
 *
 * @example
 * getTimezoneOffset('America/Mexico_City') // -6 (CST)
 * getTimezoneOffset('America/New_York') // -5 (EST)
 */
export function getTimezoneOffset(timezone: string = DEFAULT_TIMEZONE): number {
  const now = new Date()
  const utcDate = new Date(now.toLocaleString('en-US', { timeZone: 'UTC' }))
  const tzDate = new Date(now.toLocaleString('en-US', { timeZone: timezone }))
  return (utcDate.getTime() - tzDate.getTime()) / (1000 * 60 * 60)
}

/**
 * Generate SQL date filter string for text-to-SQL assistant
 *
 * **WARNING:** These filters use NOW() and CURRENT_DATE which return Mexico
 * local time (due to PG timezone = America/Mexico_City). This is CORRECT for
 * querying Prisma-stored UTC data ONLY because PG applies timezone conversion
 * when comparing `timestamp without time zone` values with `timestamptz` functions.
 *
 * For relative ranges (last7days, etc.) the ~6hr error is negligible.
 * For day-boundary ranges (today, yesterday) there may be edge-case mismatches.
 *
 * @param period - Relative date period
 * @param columnName - Database column name (default: 'createdAt')
 * @returns SQL WHERE clause fragment
 */
export function getSqlDateFilter(period: RelativeDateRange, columnName: string = '"createdAt"'): string {
  switch (period) {
    case 'today':
      return `${columnName} >= CURRENT_DATE AND ${columnName} < CURRENT_DATE + INTERVAL '1 day'`

    case 'yesterday':
      return `${columnName} >= CURRENT_DATE - INTERVAL '1 day' AND ${columnName} < CURRENT_DATE`

    case 'last7days':
    case 'thisWeek':
      return `${columnName} >= NOW() - INTERVAL '7 days'`

    case 'last30days':
    case 'thisMonth':
      return `${columnName} >= NOW() - INTERVAL '30 days'`

    case 'lastWeek':
      return `${columnName} >= NOW() - INTERVAL '14 days' AND ${columnName} < NOW() - INTERVAL '7 days'`

    case 'lastMonth':
      return `${columnName} >= NOW() - INTERVAL '60 days' AND ${columnName} < NOW() - INTERVAL '30 days'`

    case 'allTime':
      return `${columnName} >= '2020-01-01'::timestamp`

    default:
      throw new Error(`Unsupported period: ${period}`)
  }
}

/**
 * EXAMPLES OF COMMON USE CASES
 * ============================
 *
 * 1. Controller receiving dates from frontend:
 *
 * ```typescript
 * export async function getDashboardData(req: Request, res: Response) {
 *   const { fromDate, toDate } = req.query
 *   const { venueId } = req.params
 *
 *   // Parse ISO strings from frontend
 *   const { from, to } = parseDateRange(fromDate, toDate)
 *
 *   // Query database (Prisma converts to UTC automatically)
 *   const orders = await prisma.order.findMany({
 *     where: {
 *       venueId,
 *       createdAt: { gte: from, lte: to }
 *     }
 *   })
 *
 *   res.json({ orders })
 * }
 * ```
 *
 * 2. Chatbot interpreting relative dates:
 *
 * ```typescript
 * // User asks: "¿cuánto vendí esta semana?"
 * const venue = await prisma.venue.findUnique({ where: { id: venueId } })
 * const range = getVenueDateRange('thisWeek', venue.timezone)
 *
 * // Generate SQL for OpenAI
 * const sqlFilter = getSqlDateFilter('thisWeek')
 * // Result: '"createdAt" >= NOW() - INTERVAL \'7 days\''
 * ```
 *
 * 3. Comparing with previous period:
 *
 * ```typescript
 * const currentPeriod = getVenueDateRange('last7days', venue.timezone)
 * const previousPeriod = getVenueDateRange('lastWeek', venue.timezone)
 *
 * const currentSales = await getSales(venueId, currentPeriod)
 * const previousSales = await getSales(venueId, previousPeriod)
 *
 * const percentageChange = ((currentSales - previousSales) / previousSales) * 100
 * ```
 */

/**
 * Hora local del VENUE ("02:31 p.m."), para mensajes que lee una persona parada en el mostrador.
 *
 * 🔴 Existe porque `toLocaleTimeString('es-MX', …)` SIN `timeZone` usa la zona del PROCESO, que en
 * Fly.io es **UTC**. Un "ya se entregó a las 20:31" cuando fueron las 14:31 no es un detalle
 * cosmético: el área deja de creerle al sistema y vuelve a su libreta. Y en Culiacán
 * (`America/Mazatlan`) ni siquiera el default de Ciudad de México sirve — se pasa por una hora.
 */
export function formatVenueTime(date: Date | string, timezone: string = DEFAULT_TIMEZONE): string {
  return new Date(date).toLocaleTimeString('es-MX', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: timezone,
  })
}

// ==========================================
// VIGENCIA SEMANAL/HORARIA (descuentos, promociones, reglas de upsell)
// ==========================================

/** Ventana de vigencia recurrente: qué días y entre qué horas aplica algo. */
export interface VenueSchedule {
  /** 0 = domingo … 6 = sábado. Vacío = todos los días. */
  daysOfWeek: number[]
  /** "HH:mm" en hora del NEGOCIO. Null junto con timeUntil = todo el día. */
  timeFrom: string | null
  timeUntil: string | null
}

/**
 * Un formateador por zona. Construirlo cuesta ~50 µs y `/promotions` evalúa miles de instantes por llamada (hasta 48 por
 * promoción): con uno nuevo cada vez, 500 promociones gastaban ~0.5 s de CPU. Sólo se guarda lo que se construyó bien: una
 * zona inválida vuelve a lanzar en cada llamada, como antes.
 */
const formateadoresPorZona = new Map<string, Intl.DateTimeFormat>()
// ponytail: se vacía entero al llegar a 1,000 llaves. Las zonas reales son pocas, pero Intl acepta cualquier mezcla de
// mayúsculas («america/MEXICO_city») y desfases («+05:30»): sin techo, una zona hostil haría crecer el mapa. LRU si hiciera falta.
const FORMATEADORES_MAX = 1_000

function formateadorDeZona(timezone: string): Intl.DateTimeFormat {
  let formateador = formateadoresPorZona.get(timezone)
  if (!formateador) {
    formateador = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hour12: false,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
    })
    if (formateadoresPorZona.size >= FORMATEADORES_MAX) formateadoresPorZona.clear()
    formateadoresPorZona.set(timezone, formateador)
  }
  return formateador
}

/** Hora "HH:mm" y día de la semana de un instante, leídos en una zona dada. */
function venueLocalParts(instant: Date, timezone: string): { time: string; day: number } {
  const parts = formateadorDeZona(timezone).formatToParts(instant)

  const get = (type: string) => parts.find(p => p.type === type)?.value ?? ''
  // `hour12: false` devuelve "24" a medianoche en algunos entornos — es una
  // trampa conocida de Intl y dejaría "24:30" fuera de cualquier ventana.
  const hour = get('hour') === '24' ? '00' : get('hour')
  const dayIndex = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'))

  return { time: `${hour}:${get('minute')}`, day: dayIndex }
}

/**
 * ¿Está vigente ahora una ventana semanal/horaria, en la hora del NEGOCIO?
 *
 * 🔴 Reemplaza a un `isWithinTimeWindow` privado que leía `new Date().getHours()`
 * —la zona del PROCESO—. El server corre en UTC y los venues están en
 * America/Mexico_City: un happy hour de 18:00 se evaluaba 6 horas corrido.
 *
 * 🔴 Y arregla la ventana que cruza la medianoche. Un "martes de 22:00 a 02:00"
 * sigue vivo el miércoles a la 1:00 am: la ventana la abrió el martes. Validar
 * `daysOfWeek` contra el día de HOY lo mataba a medianoche, que es justo cuando
 * la gente lo está usando.
 *
 * Es pura y recibe el instante por parámetro para poder probarse sola.
 */
export function isWithinVenueSchedule(schedule: VenueSchedule, now: Date, timezone: string = DEFAULT_TIMEZONE): boolean {
  let local: { time: string; day: number }
  try {
    local = venueLocalParts(now, timezone)
  } catch {
    // Una zona inválida en la base no puede apagar los descuentos de un local.
    local = venueLocalParts(now, DEFAULT_TIMEZONE)
  }

  const days = schedule.daysOfWeek ?? []
  const appliesOn = (day: number) => days.length === 0 || days.includes(day)

  // Sin ventana completa no hay nada de hora que evaluar: manda sólo el día.
  if (!schedule.timeFrom || !schedule.timeUntil) {
    return appliesOn(local.day)
  }

  // Ventana normal dentro del mismo día.
  if (schedule.timeFrom <= schedule.timeUntil) {
    return appliesOn(local.day) && local.time >= schedule.timeFrom && local.time <= schedule.timeUntil
  }

  // Ventana que cruza la medianoche: el día que cuenta es el que la ABRIÓ.
  if (local.time >= schedule.timeFrom) {
    return appliesOn(local.day) // arrancó hoy
  }
  if (local.time <= schedule.timeUntil) {
    return appliesOn((local.day + 6) % 7) // arrancó ayer
  }
  return false
}

const DIAS_CORTOS = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb']

/**
 * La misma ventana, como la lee una persona: «lun a vie, de 5:00 pm a 7:00 pm» (hz:2eb4740a:D4). Tres o más días seguidos van como
 * rango, también si cruzan el domingo («vie a dom»). Con una sola orilla no hay hora que decir: `isWithinVenueSchedule` tampoco la mide.
 */
export function horarioEnPalabras({ daysOfWeek, timeFrom, timeUntil }: VenueSchedule): string {
  const dias = [1, 2, 3, 4, 5, 6, 0].filter(dia => daysOfWeek.includes(dia))
  const inicios = dias.filter(dia => !dias.includes((dia + 6) % 7)) // el que no tiene a su víspera abre una racha
  let texto = dias
    .map(dia => DIAS_CORTOS[dia])
    .join(', ')
    .replace(/, ([^,]*)$/, ' y $1')
  if (inicios.length === 0) texto = 'todos los días'
  else if (inicios.length === 1 && dias.length > 2)
    texto = `${DIAS_CORTOS[inicios[0]]} a ${DIAS_CORTOS[(inicios[0] + dias.length - 1) % 7]}`

  const hora = (hhmm: string) => {
    const [h, m] = hhmm.split(':')
    return `${Number(h) % 12 || 12}:${m} ${Number(h) < 12 ? 'am' : 'pm'}`
  }
  return timeFrom && timeUntil ? `${texto}, de ${hora(timeFrom)} a ${hora(timeUntil)}` : texto
}
