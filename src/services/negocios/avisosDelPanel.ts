/**
 * «Necesita tu atención»: qué sucursal dejó de vender y qué terminal dejó de conectarse, comparadas con ellas mismas otras semanas a esta
 * hora. Un aviso falso enseña a no mirar la tarjeta: en la duda, no sale. Por eso ni un rato callado ni cerrar a su hora avisan:
 * - la sucursal que calla, en cada una de las DOS semanas anteriores cobró en ese mismo rato lo suficiente (5 cobros si hoy no ha vendido
 *   nada, 10 si ya vendía) y 2 horas después todavía vendía. Medido con ventas reales (26-dic-2026): así avisa el 3 % de los días; con una sola semana, el 22 %.
 * - la terminal que se fue, la semana pasada seguía cobrando 30 minutos después.
 */
import { NON_OPERATIONAL_VENUE_STATUSES } from '@/lib/venueStatus.constants'
import { sumsLegacyQrPayments } from '@/services/legacy/qrPayments.legacy.service'
import { periodoDelPanel, type RangoDeZona } from '@/services/negocios/periodoDelPanel'
import type { SucursalDelPanel } from '@/services/negocios/sucursalesDelDueno'
import { OPEN_ORDER_STATUSES } from '@/services/online-ordering/constants'
import { TIPOS_DE_TERMINAL_DE_COBRO } from '@/services/shared/candadoDePosiciones'
import { sqlNoEstaEnCurso } from '@/services/shared/cuentaDeEncargo'
import { sqlHoraReal, sqlRangoHoraReal } from '@/services/shared/horaRealDelAparato'
import prisma from '@/utils/prismaClient'
import { utcTsParam } from '@/utils/sqlDates'

export const AVISOS = {
  cobrosSiHoyNoHaVendido: 5,
  cobrosSiHoyYaVendia: 10,
  horasSinVender: 2,
  minutosSinConexion: 30,
  juntarDesde: 3,
} as const
const TOPE_DE_AVISOS = 100

/**
 * Lo que pide algún aviso, aquí o en «Para revisar». A quien le falte uno, una lista vacía no le quiere decir «todo en orden». Un aviso que
 * pida otro permiso no compila hasta que esté aquí.
 */
export const PERMISOS_DE_LOS_AVISOS = ['reports:read', 'cash-drawer:view-expected', 'inventory:read', 'tpv:read'] as const
export type PermisoDeAviso = (typeof PERMISOS_DE_LOS_AVISOS)[number]

export type PanelAlert =
  | { type: 'NO_SALES'; venueId: string; since: string; expected: number }
  /** `venues`: las `count` que callan, de la que lleva más tiempo sin vender a la que menos. */
  | { type: 'MANY_NO_SALES'; count: number; of: number; venues: { venueId: string; since: string }[] }
  | { type: 'TERMINAL_OFFLINE'; venueId: string; terminalName: string; since: string }

export interface PanelAlerts {
  items: PanelAlert[]
  total: number
}

const enTexto = (valores: readonly string[]) => valores.map(v => `'${v}'`).join(', ')

type Tramo = readonly [desde: string, hasta: string]
// $1 sucursales; hoy de $2 a $3 (T); la semana pasada de $4 a $5; y sólo «sin ventas», hace dos semanas de $6 a $7.
const HOY: Tramo = [utcTsParam(2), utcTsParam(3)]
const SEMANA_PASADA: Tramo = [utcTsParam(4), utcTsParam(5)]
const HACE_DOS_SEMANAS: Tramo = [utcTsParam(6), utcTsParam(7)]
/** De una hora de esa semana a la misma de hoy (no siempre son 7 × 24 h: hay cambios de horario). */
const desfaseDe = ([desde]: Tramo) => `(${HOY[0]} - ${desde})`

const HORA_DEL_COBRO = sqlHoraReal('p')
const ES_COBRO = `p.status = 'COMPLETED' AND p.type IS DISTINCT FROM 'REFUND'`
const cobroEn = ([desde, hasta]: Tramo) => `${ES_COBRO} AND ${sqlRangoHoraReal('p', desde, hasta)}`
/**
 * Los de la sucursal `v` que son venta: el abono de un encargo en curso no lo es, aunque la terminal que lo cobró sí esté trabajando.
 * Ya trae su `WHERE`: lo que se le agregue empieza con `AND`.
 */
const ventasEn = (tramo: Tramo) =>
  `"Payment" p JOIN "Order" o ON o.id = p."orderId" WHERE p."venueId" = v.id AND ${cobroEn(tramo)} AND ${sqlNoEstaEnCurso('o')}`

/** Una semana anterior hasta esta misma hora: cuánto llevaba, cuánto de eso en este rato y si 2 horas después de `desde` seguía vendiendo. */
function semanaAnterior(tramo: Tramo): string {
  const desde = `rato.desde - ${desfaseDe(tramo)}`
  return `
    SELECT COUNT(*) AS cobros,
           COUNT(*) FILTER (WHERE ${HORA_DEL_COBRO} >= ${desde})::int AS esperados,
           MAX(${HORA_DEL_COBRO}) >= ${desde} + INTERVAL '${AVISOS.horasSinVender} hours' AS seguia
    FROM ${ventasEn(tramo)}`
}

/**
 * Una fila por cada sucursal que en las dos semanas anteriores ya llevaba 5 cobros a esta hora. `desde`: el último cobro de hoy o, si no hay,
 * la hora del primero de la semana pasada. `callada`: han pasado 2 horas de verdad, no ha llegado ni se ha movido una cuenta, y las otras dos
 * semanas sí vendía. El minuto de gracia es del último cobro: un abono mueve su propia cuenta un instante después.
 */
const SIN_VENTAS = `
  SELECT v.id AS "venueId", rato.desde, antes.esperados,
         rato.desde <= ${HOY[1]} - INTERVAL '${AVISOS.horasSinVender} hours'
         AND antes.esperados >= rato.minimo AND antes.seguia
         AND hace_dos.esperados >= rato.minimo AND hace_dos.seguia
         AND NOT EXISTS (
           SELECT 1 FROM "Order" o
           WHERE o."venueId" = v.id AND o."createdAt" > rato.desde AND ${sqlHoraReal('o')} > rato.desde
             AND ${sqlNoEstaEnCurso('o')}
         )
         AND NOT EXISTS (
           SELECT 1 FROM "Order" o
           WHERE o."venueId" = v.id
             AND o.status IN (${enTexto(OPEN_ORDER_STATUSES)}) AND o."paymentStatus" IN ('PENDING', 'PARTIAL')
             AND o."updatedAt" > rato.desde + INTERVAL '1 minute'
             AND ${sqlNoEstaEnCurso('o')}
         ) AS callada
  FROM unnest($1::text[]) AS v(id)
  CROSS JOIN LATERAL (
    SELECT MAX(${HORA_DEL_COBRO}) AS ultimo FROM ${ventasEn(HOY)}
  ) hoy
  CROSS JOIN LATERAL (
    SELECT MIN(${HORA_DEL_COBRO}) + ${desfaseDe(SEMANA_PASADA)} AS primero
    FROM ${ventasEn(SEMANA_PASADA)} AND hoy.ultimo IS NULL
  ) apertura
  CROSS JOIN LATERAL (
    SELECT COALESCE(hoy.ultimo, apertura.primero) AS desde,
           CASE WHEN hoy.ultimo IS NULL THEN ${AVISOS.cobrosSiHoyNoHaVendido} ELSE ${AVISOS.cobrosSiHoyYaVendia} END AS minimo
  ) rato
  CROSS JOIN LATERAL (${semanaAnterior(SEMANA_PASADA)}
  ) antes
  CROSS JOIN LATERAL (${semanaAnterior(HACE_DOS_SEMANAS)}
  ) hace_dos
  WHERE antes.cobros >= ${AVISOS.cobrosSiHoyNoHaVendido} AND hace_dos.cobros >= ${AVISOS.cobrosSiHoyNoHaVendido}
  ORDER BY rato.desde, v.id`

/**
 * Terminales que cobraron hoy y ya no se conectan, aunque su sucursal cobró en caja 30 minutos o más después; la semana pasada, ellas también.
 * `LIMIT 1` y no `EXISTS`: con muchas sucursales, Postgres volvía el `EXISTS` una lectura de toda la tabla de cobros.
 */
const SIN_CONEXION = `
  SELECT t."venueId", t.name AS "terminalName", conexion.ultima
  FROM "Terminal" t
  CROSS JOIN LATERAL (
    SELECT GREATEST(t."lastHeartbeat", MAX(p."createdAt")) AS ultima FROM "Payment" p
    WHERE p."terminalId" = t.id AND p."venueId" = t."venueId" AND ${cobroEn(HOY)}
    HAVING COUNT(*) > 0
  ) conexion
  CROSS JOIN LATERAL (
    SELECT 1 FROM "Payment" p
    WHERE p."terminalId" = t.id AND p."venueId" = t."venueId" AND ${cobroEn(SEMANA_PASADA)}
      AND ${HORA_DEL_COBRO} >= conexion.ultima - ${desfaseDe(SEMANA_PASADA)} + INTERVAL '${AVISOS.minutosSinConexion} minutes'
    LIMIT 1
  ) ella_entonces
  CROSS JOIN LATERAL (
    SELECT 1 FROM "Payment" p
    WHERE p."venueId" = t."venueId" AND (p."terminalId" IS NOT NULL OR p."createdByDeviceUid" IS NOT NULL) AND ${cobroEn(HOY)}
      AND ${HORA_DEL_COBRO} >= conexion.ultima + INTERVAL '${AVISOS.minutosSinConexion} minutes'
    LIMIT 1
  ) la_caja_hoy
  WHERE t."venueId" = ANY($1::text[])
    AND t.type IN (${enTexto(TIPOS_DE_TERMINAL_DE_COBRO)}) AND t.status = 'ACTIVE' AND NOT t."isLocked"
  ORDER BY conexion.ultima, t.id`

type AvisoDeSucursal = Exclude<PanelAlert, { type: 'MANY_NO_SALES' }>
/** Cada zona ya viene en orden; esto las junta (y conserva el orden de las que empatan). */
const deLaMasAntigua = (avisos: AvisoDeSucursal[]): AvisoDeSucursal[] => avisos.sort((a, b) => a.since.localeCompare(b.since))

/**
 * Sólo se llama con «hoy». Si una lectura falla, truena: una lista vacía quiere decir «todo en orden».
 * `puede`: el de la terminal sale sólo con `tpv:read` en esa sucursal; lo de ventas ya lo permite `reports:read`.
 */
export async function avisosDelPanel(
  sucursales: SucursalDelPanel[],
  rangos: Map<string, RangoDeZona>,
  T: Date,
  puede: (permiso: PermisoDeAviso, venueId: string) => boolean = () => true,
): Promise<PanelAlerts> {
  // De la que también cobra por el QR anterior no se afirma nada: esos cobros viven en otra base.
  const vigiladas = sucursales.filter(s => !NON_OPERATIONAL_VENUE_STATUSES.includes(s.status) && !sumsLegacyQrPayments(s.id))
  const sinVentas: AvisoDeSucursal[] = []
  const sinConexion: AvisoDeSucursal[] = []
  let yaVendian = 0

  for (const [zona, { actual, comparado }] of rangos) {
    const venueIds = vigiladas.filter(s => s.timezone === zona).map(s => s.id)
    if (venueIds.length === 0) continue
    const datos = [venueIds, actual.desde, T, comparado.desde, comparado.hasta]
    // El «hoy» de hace una semana a esta misma hora: su semana pasada es hace dos.
    const haceDos = periodoDelPanel({ period: 'today' }, zona, comparado.hasta)!.comparado
    const [ventas, terminales] = await Promise.all([
      prisma.$queryRawUnsafe<Array<{ venueId: string; desde: Date; esperados: number; callada: boolean }>>(
        SIN_VENTAS,
        ...datos,
        haceDos.desde,
        haceDos.hasta,
      ),
      prisma.$queryRawUnsafe<Array<{ venueId: string; terminalName: string; ultima: Date }>>(SIN_CONEXION, ...datos),
    ])
    yaVendian += ventas.length
    for (const { venueId, desde, esperados, callada } of ventas) {
      if (callada) sinVentas.push({ type: 'NO_SALES', venueId, since: desde.toISOString(), expected: esperados })
    }
    for (const { venueId, terminalName, ultima } of terminales) {
      if (puede('tpv:read', venueId)) sinConexion.push({ type: 'TERMINAL_OFFLINE', venueId, terminalName, since: ultima.toISOString() })
    }
  }

  // «9 de 12 sucursales sin ventas»: las 12 son las que en las dos semanas anteriores ya llevaban 5 cobros a esta hora.
  const count = sinVentas.length
  const juntar = count >= AVISOS.juntarDesde && count * 2 >= yaVendian
  const calladas = deLaMasAntigua(sinVentas)
  const deVentas: PanelAlert[] = juntar
    ? [{ type: 'MANY_NO_SALES', count, of: yaVendian, venues: calladas.map(({ venueId, since }) => ({ venueId, since })) }]
    : calladas
  const todos = [...deVentas, ...deLaMasAntigua(sinConexion)]
  return { items: todos.slice(0, TOPE_DE_AVISOS), total: todos.length }
}
