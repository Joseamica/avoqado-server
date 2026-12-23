/**
 * «Ventas por hora laboral» como Toast (hz:117e7d39:D5): lo cobrado ÷ las horas registradas en el checador, las dos en la MISMA
 * ventana, el día de negocio de 4:00 a. m. a 4:00 a. m. del día siguiente (el corte fijo de la caja).
 *
 * - Lo cobrado es la regla de «Total ventas» de la misma pantalla (`getBasicMetricsData`): cobros por su hora real, sin propina.
 *   Así un día cerrado no se mueve si una cuenta abierta antes del corte se cobra después (va al día del cobro).
 * - Las horas salen al segundo de las checadas (nunca del total redondeado), recortadas a la ventana y a 24 h por checada, sin
 *   rechazadas y sin descansos; lo encimado de una misma persona cuenta una vez. Una checada abierta cuenta hasta «ahora».
 * - La cifra (cobrado ÷ horas) la calcula aquí `cifraPorHora`, al centavo exacto, para la web y el MCP por igual.
 *
 * Diseño (workspace): docs/audit/2026-12-02-graficas-home-en-ceros/d5-ventas-por-hora/diseno.md.
 */
import { Prisma } from '@prisma/client'
import { DateTime, Duration } from 'luxon'
import { BadRequestError, NotFoundError } from '../../errors/AppError'
import prisma from '../../utils/prismaClient'
import { zonaDelCalculo } from '../../utils/sanitizeTimezone'
import { utcTs } from '../../utils/sqlDates'
import { BUSINESS_DAY_START_HOUR } from '../shared/cashDrawerAutoClose'
import { getBasicMetricsData } from './generalStats.dashboard.service'

const MAX_DIAS = 366

/** Una ventana de negocio `[inicio, fin)`; `fin` nunca pasa de «ahora». */
export interface Ventana {
  inicio: Date
  fin: Date
  enCurso: boolean
}

/**
 * Las ventanas de los días de negocio `desde`…`hasta` (AAAA-MM-DD, del negocio) y del periodo anterior del mismo número de días.
 * Cada corte es a las 4:00 locales de SU fecha (en Tijuana hay días de 23 y 25 h). Si el actual va a la mitad, el anterior se
 * corta a la misma hora del reloj (como «Comparar con» del Resumen de ventas). Un periodo que todavía no empieza no tiene anterior.
 */
export function ventanasDeNegocio(
  desde: string,
  hasta: string,
  zonaGuardada: string | null | undefined,
  ahora: Date,
  comparar?: { desde: string; hasta: string; mover?: string },
): { actual: Ventana | { noEmpieza: true; inicio: Date }; anterior: Ventana | null } {
  const zona = zonaDelCalculo(zonaGuardada)
  const fecha = (f: string) => {
    const d = /^\d{4}-\d{2}-\d{2}$/.test(f) ? DateTime.fromISO(f, { zone: zona }) : null
    // Una fecha que no existió en esa zona (Samoa se saltó el 30-dic-2011) Luxon la recorre al día siguiente: es inválida (Codex r3 #2).
    if (!d?.isValid || d.toISODate() !== f) throw new BadRequestError(`Fecha inválida: ${f}. Usa AAAA-MM-DD.`)
    return d
  }
  const d = fecha(desde)
  const h = fecha(hasta)
  const dias = Math.round(h.diff(d, 'days').days) + 1
  if (dias < 1) throw new BadRequestError('La fecha final es anterior a la inicial.')
  if (dias > MAX_DIAS) throw new BadRequestError(`El periodo no puede pasar de ${MAX_DIAS} días.`)

  const corte = (x: DateTime) => x.set({ hour: BUSINESS_DAY_START_HOUR, minute: 0, second: 0, millisecond: 0 })
  const inicio = corte(d)
  const finCompleto = corte(h.plus({ days: 1 }))
  const t = DateTime.fromJSDate(ahora).setZone(zona)
  if (inicio > t) return { actual: { noEmpieza: true, inicio: inicio.toJSDate() }, anterior: null }

  // El periodo de comparación: el que eligió el dueño en el Inicio (ayer, el mismo día de la semana pasada, el mes o el año
  // anterior…) o, sin él, los mismos días justo antes. Va en días de negocio y siempre antes del actual.
  const ad = comparar ? fecha(comparar.desde) : d.minus({ days: dias })
  const ah = comparar ? fecha(comparar.hasta) : d.minus({ days: 1 })
  const diasAnterior = Math.round(ah.diff(ad, 'days').days) + 1
  if (diasAnterior < 1) throw new BadRequestError('La fecha final del periodo de comparación es anterior a la inicial.')
  // Un día más: el año anterior de 366 días puede traer el 29 de febrero (Codex panel r1 #7).
  if (diasAnterior > MAX_DIAS + 1) throw new BadRequestError(`El periodo de comparación no puede pasar de ${MAX_DIAS + 1} días.`)
  if (ad >= d) throw new BadRequestError('El periodo de comparación tiene que empezar antes que el periodo.')
  // Si el actual va a la mitad, el de comparación se corta a la misma hora del reloj, con UN solo reloj (el de esta petición) y
  // movida lo que se movió el periodo. El Inicio dice cuánto (`mover`: un día, un mes, un año…, con la regla de sus demás filas;
  // Codex panel r1 #1 y r2 #2); sin él (la tool del MCP), los días entre los dos periodos.
  const inicioAnterior = corte(ad)
  const finAnteriorCompleto = corte(ah.plus({ days: 1 }))
  const enCurso = finCompleto > t
  const mover = comparar?.mover ? desplazamiento(comparar.mover) : Duration.fromObject({ days: Math.round(d.diff(ad, 'days').days) })
  const mismaHora = DateTime.max(mismaHoraDelReloj(t, mover), inicioAnterior)
  const finAnterior = enCurso ? DateTime.min(mismaHora, finAnteriorCompleto) : finAnteriorCompleto
  return {
    actual: { inicio: inicio.toJSDate(), fin: (enCurso ? t : finCompleto).toJSDate(), enCurso },
    anterior: { inicio: inicioAnterior.toJSDate(), fin: finAnterior.toJSDate(), enCurso: false },
  }
}

/**
 * La misma hora del reloj `dias` antes. Si no existió (el salto de marzo en Tijuana, o de media hora en otras zonas), Luxon la
 * recorre adelante lo que dura el salto: se corta en el salto, el primer minuto con el horario nuevo (Codex código r1 #2 y r2 #3).
 */
function mismaHoraDelReloj(t: DateTime, mover: Duration): DateTime {
  const m = t.minus(mover)
  // Sólo un desplazamiento de calendario (días, semanas, meses, años) conserva la hora del reloj; uno exacto se resta tal cual.
  const deCalendario = !mover.hours && !mover.minutes && !mover.seconds && !mover.milliseconds
  if (!deCalendario || (m.hour === t.hour && m.minute === t.minute)) return m
  let x = m.minus({ minutes: m.offset - m.minus({ hours: 3 }).offset }).startOf('minute') // antes del salto
  while (x.offset !== m.offset) x = x.plus({ minutes: 1 }) // a lo más los minutos que dura el salto
  return x
}

/** Cuánto se movió el periodo de comparación, en ISO 8601 («P1D», «P1M», «P1Y»…). Positivo y de a lo más tres años. */
function desplazamiento(iso: string): Duration {
  const d = Duration.fromISO(iso)
  const dias = d.isValid ? d.as('days') : NaN
  if (!(dias > 0 && dias <= 3 * 366)) throw new BadRequestError(`Desplazamiento inválido: ${iso}. Usa ISO 8601, por ejemplo P1D o P1M.`)
  return d
}

/**
 * Lo cobrado ÷ las horas, al centavo y exacto: en enteros (centavos y milisegundos), con el medio centavo hacia arriba, sin el
 * error del punto flotante (Codex código r1 #3 y r2 #1). Sin horas no hay cifra.
 */
// ponytail: el resultado vuelve a `number`; exacto hasta ~$90 billones por hora (2^53 centavos). Más allá pierde centavos (Codex r3 #1).
export function cifraPorHora(cobrado: number, segundos: number): number | null {
  const ms = BigInt(Math.round(segundos * 1000))
  if (ms <= 0n) return null
  const centavos = BigInt(Math.round(cobrado * 100))
  const signo = centavos < 0n ? -1n : 1n
  const num = signo * centavos * 3_600_000n
  return Number(signo * ((2n * num + ms) / (2n * ms))) / 100
}

/** Lo cobrado en `[inicio, fin)`: la suma de «Total ventas». Su filtro incluye el fin (`<=`), por eso se le pide `fin − 1 ms`. */
async function cobrado(venueId: string, inicio: Date, fin: Date) {
  const r = await getBasicMetricsData(venueId, {
    fromDate: inicio.toISOString(),
    toDate: new Date(fin.getTime() - 1).toISOString(),
    responseMode: 'aggregated-v1',
  })
  return { cobrado: r.summary.totalAmount, ...(r.legacyUnavailable ? { legacyUnavailable: true as const } : {}) }
}

/**
 * Segundos registrados en el checador dentro de `[inicio, hasta)` en UNA consulta agregada (nada de filas a Node), con los
 * índices `time_entries(venueId, clockInTime)` y `time_entry_breaks(timeEntryId)`.
 * Tramo de cada checada: `[max(entrada, inicio), min(salida ?? hasta, hasta, entrada + 24 h))`. Por persona: unión de tramos menos
 * unión de descansos (cada descanso recortado a su tramo; uno abierto, hasta el fin del tramo). «Por revisar»: checadas que aportan
 * horas o entraron en la ventana y son salida olvidada o de más de 24 h, más cada persona con checadas encimadas.
 */
export function sqlHorasRegistradas(venueId: string, inicio: Date, hasta: Date, ahora: Date): Prisma.Sql {
  return Prisma.sql`
    WITH e AS (
      SELECT t."id", t."staffId", t."salidaOlvidada", t."clockInTime" >= ${utcTs(inicio)} AS entro,
             GREATEST(t."clockInTime", ${utcTs(inicio)}) AS ini,
             LEAST(COALESCE(t."clockOutTime", ${utcTs(hasta)}), ${utcTs(hasta)}, t."clockInTime" + INTERVAL '24 hours') AS fin,
             (COALESCE(t."clockOutTime", ${utcTs(ahora)}) - t."clockInTime") > INTERVAL '24 hours' AS largo
      FROM "time_entries" t
      WHERE t."venueId" = ${venueId} AND t."validationStatus" <> 'REJECTED'
        AND t."clockInTime" >= ${utcTs(inicio)} - INTERVAL '24 hours' AND t."clockInTime" < ${utcTs(hasta)}
    ),
    i AS (
      SELECT x.*, MAX(x.f) OVER (PARTITION BY x."staffId", x.signo ORDER BY x.s, x.f
                                 ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS hasta_antes
      FROM (
        SELECT "staffId", 1 AS signo, ini AS s, fin AS f FROM e WHERE fin > ini
        UNION ALL
        SELECT e."staffId", -1, GREATEST(b."startTime", e.ini), LEAST(COALESCE(b."endTime", e.fin), e.fin)
        FROM e JOIN "time_entry_breaks" b ON b."timeEntryId" = e."id"
        WHERE e.fin > e.ini AND LEAST(COALESCE(b."endTime", e.fin), e.fin) > GREATEST(b."startTime", e.ini)
      ) x
    )
    SELECT
      (SELECT COALESCE(SUM(signo * GREATEST(0, EXTRACT(EPOCH FROM (f - GREATEST(s, COALESCE(hasta_antes, s)))))), 0) FROM i)::float8 AS segundos,
      (SELECT COUNT(*) FROM e WHERE fin > ini)::int AS checadas,
      ((SELECT COUNT(*) FROM e WHERE ("salidaOlvidada" OR largo) AND (fin > ini OR entro))
        + (SELECT COUNT(*) FROM (SELECT 1 FROM i WHERE signo = 1 GROUP BY "staffId"
             HAVING SUM(EXTRACT(EPOCH FROM (f - s))) > SUM(GREATEST(0, EXTRACT(EPOCH FROM (f - GREATEST(s, COALESCE(hasta_antes, s)))))) + 1) y))::int AS "porRevisar"
  `
}

async function horasRegistradas(venueId: string, inicio: Date, hasta: Date, ahora: Date) {
  const [r] = await prisma.$queryRaw<Array<{ segundos: number; checadas: number; porRevisar: number }>>(
    sqlHorasRegistradas(venueId, inicio, hasta, ahora),
  )
  return { segundos: Number(r.segundos), checadas: r.checadas, porRevisar: r.porRevisar }
}

/**
 * Lo que pinta la tarjeta: el periodo y su anterior, cada uno con lo cobrado, los segundos, las checadas y las «por revisar».
 * `checadorApagado` es el interruptor de HOY (no hay historia del interruptor). Sin permiso de Asistencia no se llama.
 */
export async function getVentasPorHoraLaboral(
  venueId: string,
  desde: string,
  hasta: string,
  ahora: Date = new Date(),
  comparar?: { desde: string; hasta: string; mover?: string },
) {
  const venue = await prisma.venue.findUnique({
    where: { id: venueId },
    select: { timezone: true, settings: { select: { attendanceEnabled: true } } },
  })
  if (!venue) throw new NotFoundError(`Venue with ID ${venueId} not found`)
  const { actual, anterior } = ventanasDeNegocio(desde, hasta, venue.timezone, ahora, comparar)

  const checadorApagado = venue.settings?.attendanceEnabled === false
  const leer = async (v: Ventana) => {
    const [c, h] = await Promise.all([cobrado(venueId, v.inicio, v.fin), horasRegistradas(venueId, v.inicio, v.fin, ahora)])
    // La cifra la pone el SERVIDOR (una sola regla para la web y el MCP). Sin checador o con cobros por leer, ese cociente
    // mentiría: null (Codex código r1 #1).
    const ventasPorHora = checadorApagado || c.legacyUnavailable ? null : cifraPorHora(c.cobrado, h.segundos)
    return { ...v, ...c, ...h, ventasPorHora }
  }
  const [a, b] = await Promise.all(['noEmpieza' in actual ? actual : leer(actual), anterior ? leer(anterior) : null])
  return { checadorApagado, actual: a, anterior: b }
}
