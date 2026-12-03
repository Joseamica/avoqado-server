/**
 * 🔴 EL DÍA DE NEGOCIO (hz:117e7d39:D6): el día de ventas empieza a las `HORA_DE_CORTE` (4:00 a. m.) en la zona del negocio y
 * termina 1 ms antes de las 4:00 del día siguiente. Una venta de la 1:30 a. m. del sábado es del viernes: un bar que cierra a
 * las 2:00 no parte su noche en dos días. Es el mismo corte con el que la caja se cierra sola (`cashDrawerAutoClose.ts`), así
 * que la hora vive SÓLO aquí.
 *
 * Reglas fijas (las prueba `tests/unit/utils/diaDeNegocio.test.ts`, con `TZ=UTC` y con `TZ=America/Mexico_City`):
 *  - Nada depende de la zona del proceso: un día suelto «AAAA-MM-DD» nunca pasa por `new Date('…')` ni `parseISO`.
 *  - Cambio de horario: una hora local que no existe (salto de primavera) se va a la siguiente que sí existe; una hora que se
 *    repite (otoño) toma la PRIMERA vez. Así los días se tocan sin hueco ni encime: fin(D) + 1 ms = inicio(D + 1).
 *  - Una zona que no sirve cae en `America/Mexico_City` (`zonaDelCalculo`, la misma que acepta el SQL), en JS y en SQL igual.
 *  - La hora se valida entero 0–23 antes de usarla, y sobre todo antes de interpolarla en SQL.
 */
import { BadRequestError } from '../errors/AppError'
import { zonaDelCalculo } from './sanitizeTimezone'
import { localInstantRaw, localWallClockRaw } from './sqlDates'
import { addCivilDays } from './venueDateKeys'

export const HORA_DE_CORTE = 4

const MS_HORA = 3_600_000

function horaValida(hora: unknown): number {
  if (typeof hora !== 'number' || !Number.isInteger(hora) || hora < 0 || hora > 23) {
    throw new Error(`Hora de corte inválida: ${String(hora)} (tiene que ser un entero de 0 a 23)`)
  }
  return hora
}

/** «AAAA-MM-DD» real → su medianoche como milisegundos «UTC ingenuos». Una fecha irreal (30-feb) no se recorre: se rechaza. */
function diaValido(dia: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dia) || addCivilDays(dia, 0) !== dia) {
    throw new BadRequestError(`Fecha inválida: ${dia}. Usa AAAA-MM-DD.`)
  }
  const [anio, mes, d] = dia.split('-').map(Number)
  return Date.UTC(anio, mes - 1, d)
}

/** Un formateador por zona: construirlo por llamada cuesta ~40 µs. */
const relojes = new Map<string, Intl.DateTimeFormat>()

/** La hora de pared de `zona` en el instante `t`, como milisegundos «UTC ingenuos» (Date.UTC de lo que marca el reloj). */
function pared(t: number, zona: string): number {
  let reloj = relojes.get(zona)
  if (!reloj) {
    reloj = new Intl.DateTimeFormat('en-US', {
      timeZone: zona,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    })
    if (relojes.size >= 200) relojes.clear() // ponytail: vaciar entero basta para un caché de pocas zonas
    relojes.set(zona, reloj)
  }
  const p: Record<string, number> = {}
  for (const { type, value } of reloj.formatToParts(t)) p[type] = Number(value)
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) + (((t % 1000) + 1000) % 1000)
}

/** El primer instante en que el reloj del negocio marca `dia` a la `hora` en punto (o la siguiente hora válida, si ésa no existió). */
export function inicioDelDiaDeNegocio(dia: string, tz: string, hora = HORA_DE_CORTE): Date {
  const meta = diaValido(dia) + horaValida(hora) * MS_HORA
  const zona = zonaDelCalculo(tz)
  // Adivinanza: la meta menos el desfase de alrededor, corregido una vez. Casi siempre es el primer instante.
  let t = meta - (pared(meta, zona) - meta)
  t = meta - (pared(t, zona) - t)
  if (pared(t, zona) === meta && pared(t - 1, zona) < meta) return new Date(t)
  // Un cambio de horario cerca del corte: búsqueda binaria del primer instante con pared ≥ meta. Es monótona porque la meta es
  // una hora en punto y los cambios son de horas enteras (todas las zonas de México y EE. UU.).
  let antes = meta - 15 * MS_HORA // pared < meta: el desfase más alto es +14 h
  let desde = meta + 13 * MS_HORA // pared ≥ meta: el más bajo es −12 h
  while (desde - antes > 1) {
    const medio = Math.floor((antes + desde) / 2)
    if (pared(medio, zona) < meta) antes = medio
    else desde = medio
  }
  return new Date(desde)
}

/** El último milisegundo del día de negocio: 1 ms antes de que empiece el siguiente. */
export function finDelDiaDeNegocio(dia: string, tz: string, hora = HORA_DE_CORTE): Date {
  diaValido(dia) // `addCivilDays` recorrería un 30-feb en silencio
  return new Date(inicioDelDiaDeNegocio(addCivilDays(dia, 1), tz, hora).getTime() - 1)
}

/**
 * El día de negocio D que contiene el instante (inicio(D) ≤ t < inicio(D + 1)): la fecha de su hora local menos el corte, la
 * misma regla que `diaDeNegocioSqlRaw`.
 */
export function diaDeNegocioDe(instante: Date, tz: string, hora = HORA_DE_CORTE): string {
  const h = horaValida(hora)
  return new Date(pared(instante.getTime(), zonaDelCalculo(tz)) - h * MS_HORA).toISOString().slice(0, 10)
}

/** El día de negocio de ahora: a la 1:30 a. m. todavía es ayer. */
export function hoyDeNegocio(tz: string, ahora = new Date(), hora = HORA_DE_CORTE): string {
  return diaDeNegocioDe(ahora, tz, hora)
}

/** SQL: el día de negocio (`date`) de una columna DateTime (UTC), `(<hora local> - INTERVAL 'h hours')::date`. */
export function diaDeNegocioSqlRaw(tz: string, colExpr: string, hora = HORA_DE_CORTE): string {
  return `(${localWallClockRaw(zonaDelCalculo(tz), colExpr)} - INTERVAL '${horaValida(hora)} hours')::date`
}

const UNIDADES = ['day', 'week', 'month']

/**
 * SQL: el inicio (`timestamptz`) del día, semana (desde el lunes) o mes de negocio de una columna DateTime: se trunca la hora
 * local menos el corte y se le regresa el corte. Para agrupar ventas por día de negocio con la etiqueta en el instante real.
 */
export function truncarAlNegocioSqlRaw(tz: string, colExpr: string, unidad: 'day' | 'week' | 'month', hora = HORA_DE_CORTE): string {
  if (!UNIDADES.includes(unidad)) throw new Error(`Unidad inválida: ${String(unidad)}`)
  const zona = zonaDelCalculo(tz)
  const h = horaValida(hora)
  return localInstantRaw(
    zona,
    `(DATE_TRUNC('${unidad}', ${localWallClockRaw(zona, colExpr)} - INTERVAL '${h} hours') + INTERVAL '${h} hours')`,
  )
}

/** ¿La petición pide el día de negocio? Sólo `diaDeNegocio=1` o `=true`; las apps que no la mandan siguen con la medianoche. */
export function pideDiaDeNegocio(query: Record<string, unknown>): boolean {
  return query.diaDeNegocio === '1' || query.diaDeNegocio === 'true'
}
