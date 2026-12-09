/**
 * hz:de3ca3e4:D1 (plan v12 §4 + v12.1 B6): «Efectivo sin corte».
 *
 * El efectivo cobrado (o devuelto) en un día que NO tiene su movimiento en ninguna caja: aparatos en «Ninguna», cobros sin caja
 * abierta, el turno de la TPV que no lleva a una gaveta (B3)… Se calcula con un anti-join sobre el `Payment` por la llave de CADA
 * componente (`srv-cash-sale:<id>` / `srv-refund:<id>` / `srv-third-party:<id>`), así que no depende de que el conciliador haya corrido. Sirve en cualquier
 * sucursal, haya tenido caja o no (B6); el AVISO es otra cosa (§8).
 *
 * Un solo filtro (`sqlSinCorte`) lo comparten la lista, su total y el «Sin caja» del Cierre del día: los tres dicen lo mismo.
 */
import { Prisma } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import { utcTs } from '../../utils/sqlDates'
import { DEFAULT_TIMEZONE } from '../../utils/datetime'
import { finDelDiaDeNegocio, hoyDeNegocio, inicioDelDiaDeNegocio } from '../../utils/diaDeNegocio'
import { BadRequestError } from '../../errors/AppError'
import { sqlHoraReal, sqlRangoHoraRealSql } from './horaRealDelAparato'
import { SQL_ES_EFECTIVO } from './cashDrawerPosting'

/** Renglones por página: el que se pide si no dicen, y el máximo que el servidor acepta (lo de más se recorta, no truena). */
export const SIN_CORTE_POR_PAGINA = 50
export const SIN_CORTE_MAXIMO = 100

const HORA = Prisma.raw(sqlHoraReal('p'))

/**
 * Los componentes de efectivo de cada pago, por su llave (alias `c`): la venta (o la devolución, con signo) y, aparte, lo cobrado por
 * cuenta de Rappi (`srv-third-party:`, su PAY_IN). Codex v12 r1 #2: cada componente es su propio renglón: si la venta quedó en un corte y
 * la parte de Rappi no (o al revés), sólo el que falta es «sin corte». Se usa como `FROM ${DESDE_LOS_COMPONENTES}`.
 */
export const DESDE_LOS_COMPONENTES = Prisma.sql`"Payment" p CROSS JOIN LATERAL (VALUES
    ((CASE WHEN p.type = 'REFUND' THEN 'srv-refund:' ELSE 'srv-cash-sale:' END) || p.id,
     p.amount + COALESCE(p."tipAmount", 0) + COALESCE(p."cashRoundingAmount", 0), false),
    ('srv-third-party:' || p.id, CASE WHEN p.type = 'REFUND' THEN 0 ELSE COALESCE(p."thirdPartyCashAmount", 0) END, true)
  ) AS c(llave, monto, tercero)`

/**
 * El filtro de «sin corte» para `DESDE_LOS_COMPONENTES` (alias `p` y `c`): efectivo COMPLETED de Avoqado, del negocio, en la ventana, cuyo
 * componente no tiene su movimiento en ninguna caja (lo que llegó después de un corte SÍ tiene movimiento: no es «sin corte»). Un
 * componente en $0 no movió efectivo. `venueId` null = todas las sucursales (el barrido de avisos, §8).
 */
export function sqlSinCorte(venueId: string | null, ventana: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`${venueId === null ? Prisma.sql`TRUE` : Prisma.sql`p."venueId" = ${venueId}`}
      AND p.status = 'COMPLETED'
      AND p.type <> 'TEST'
      AND ${ventana}
      -- Sólo lo cobrado en Avoqado (SoftRestaurant lleva su propia caja), como el conciliador.
      AND p."originSystem" = 'AVOQADO'
      AND ${SQL_ES_EFECTIVO('p')}
      AND c.monto <> 0
      AND NOT EXISTS (
        -- ve-posteriores: «sin corte»: un componente con su movimiento, aunque haya llegado después, no es «sin corte»
        SELECT 1 FROM "CashDrawerEvent" e WHERE e."venueId" = p."venueId" AND e."localId" = c.llave
      )`
}

export interface RenglonSinCorte {
  paymentId: string
  /** La llave del componente que falta (`srv-cash-sale:<id>`, `srv-refund:<id>` o `srv-third-party:<id>`). */
  llave: string
  tipo: 'VENTA' | 'DEVOLUCION'
  /** Aditivo (Codex v12 r1 #2): `true` en el renglón de lo cobrado por cuenta de Rappi (llave `srv-third-party:`); ausente en los demás. */
  porCuentaDeTercero?: true
  /** Con signo: la devolución resta. */
  montoCents: number
  /** La hora del cobro (la del aparato si la mandó; si no, la de llegada). */
  hora: string
  /** La hora en que llegó al servidor. */
  horaDeRegistro: string
  orderId: string | null
  /** Aditivo: el número de la orden del cobro, si tiene. */
  folio?: string
  /** Nombre de la Terminal que cobró (la del cobro o la del aparato del POS); `null` = «Aparato no disponible» (nunca el identificador). */
  aparato: string | null
  cobradoPor: string | null
}

export interface EfectivoSinCorte {
  /** Día de negocio (YYYY-MM-DD, 4:00 a 4:00 en la zona de la sucursal). */
  fecha: string
  desde: string
  hasta: string
  /** Suma exacta del día (con signo) y cuántos cobros son, aunque la lista venga en páginas. */
  totalCents: number
  cuenta: number
  renglones: RenglonSinCorte[]
  /** Cursor opaco de la página siguiente (`?cursor=`), o `null` si no hay más. */
  siguiente: string | null
}

function cursorDe(r: { hora: Date; llave: string }): string {
  return Buffer.from(JSON.stringify([r.hora.toISOString(), r.llave])).toString('base64url')
}

function leerCursor(cursor: string): { hora: Date; llave: string } {
  try {
    const [hora, llave] = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    const fecha = new Date(hora)
    if (typeof hora === 'string' && typeof llave === 'string' && llave && !isNaN(fecha.getTime())) return { hora: fecha, llave }
  } catch {
    // cae al 400 de abajo
  }
  throw new BadRequestError('El cursor no es válido', 'SIN_CORTE_CURSOR_INVALIDO')
}

const FECHA = /^\d{4}-\d{2}-\d{2}$/

/** La lista de «Efectivo sin corte» de un día de negocio, del más nuevo al más viejo, paginada con cursor `(hora, llave)`. */
export async function listarEfectivoSinCorte(
  venueId: string,
  opciones: { fecha?: string; cursor?: string; limite?: number } = {},
): Promise<EfectivoSinCorte> {
  if (opciones.fecha !== undefined && !FECHA.test(opciones.fecha)) {
    throw new BadRequestError('La fecha debe ser AAAA-MM-DD', 'SIN_CORTE_FECHA_INVALIDA')
  }
  const pedido = Number(opciones.limite)
  const limite = Number.isInteger(pedido) && pedido > 0 ? Math.min(pedido, SIN_CORTE_MAXIMO) : SIN_CORTE_POR_PAGINA
  const desdeCursor = opciones.cursor ? leerCursor(opciones.cursor) : null

  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
  const zona = venue?.timezone || DEFAULT_TIMEZONE
  const fecha = opciones.fecha ?? hoyDeNegocio(zona)
  let desde: Date, hasta: Date
  try {
    desde = inicioDelDiaDeNegocio(fecha, zona)
    hasta = finDelDiaDeNegocio(fecha, zona)
  } catch {
    throw new BadRequestError('La fecha no existe', 'SIN_CORTE_FECHA_INVALIDA')
  }
  const donde = sqlSinCorte(venueId, sqlRangoHoraRealSql('p', desde, hasta))
  const despuesDelCursor = desdeCursor
    ? Prisma.sql`AND (comp.hora, comp.llave) < (${utcTs(desdeCursor.hora)}, ${desdeCursor.llave})`
    : Prisma.empty

  // Codex v12 r1 #11: UNA consulta (una sola foto de la base): el total del día y la página nunca cuentan cosas distintas.
  const todas = await prisma.$queryRaw<
    Array<{
      total: Prisma.Decimal | null
      cuenta: bigint | number
      id: string | null
      llave: string
      tercero: boolean
      type: string | null
      monto: Prisma.Decimal
      hora: Date
      createdAt: Date
      orderId: string | null
      aparato: string | null
      nombre: string | null
      apellido: string | null
      folio: string | null
    }>
  >`
    WITH comp AS (
      SELECT p.id, p."venueId", c.llave, c.tercero, p.type::text AS type, c.monto, ${HORA} AS hora, p."createdAt", p."orderId",
             p."terminalId", p."createdByDeviceUid", p."processedById"
      FROM ${DESDE_LOS_COMPONENTES}
      WHERE ${donde}
    ),
    t AS (SELECT SUM(monto) AS total, COUNT(*) AS cuenta FROM comp)
    SELECT t.total, t.cuenta, f.id, f.llave, f.tercero, f.type, f.monto, f.hora, f."createdAt", f."orderId",
           -- Codex v12 r1 #8: el nombre de la terminal del cobro (TPV) o del aparato del POS que lo mandó; sin Terminal, null.
           COALESCE(tt.name, tu.name) AS aparato, s."firstName" AS nombre, s."lastName" AS apellido, o."orderNumber" AS folio
    FROM t
    LEFT JOIN LATERAL (
      SELECT * FROM comp WHERE TRUE ${despuesDelCursor} ORDER BY comp.hora DESC, comp.llave DESC LIMIT ${limite + 1}
    ) f ON TRUE
    LEFT JOIN "Terminal" tt ON tt.id = f."terminalId" AND tt."venueId" = f."venueId"
    LEFT JOIN "Terminal" tu ON tu."venueId" = f."venueId" AND tu."deviceUid" = f."createdByDeviceUid"
    LEFT JOIN "Staff" s ON s.id = f."processedById"
    LEFT JOIN "Order" o ON o.id = f."orderId"
    ORDER BY f.hora DESC, f.llave DESC
  `
  const totales = todas.slice(0, 1)
  const filas = todas.filter((f): f is (typeof todas)[number] & { id: string } => f.id !== null)
  const hayMas = filas.length > limite
  const pagina = filas.slice(0, limite)
  return {
    fecha,
    desde: desde.toISOString(),
    hasta: hasta.toISOString(),
    totalCents: Math.round(Number(totales[0]?.total ?? 0) * 100),
    cuenta: Number(totales[0]?.cuenta ?? 0),
    renglones: pagina.map(f => ({
      paymentId: f.id,
      llave: f.llave,
      tipo: f.type === 'REFUND' ? 'DEVOLUCION' : 'VENTA',
      ...(f.tercero ? { porCuentaDeTercero: true as const } : {}),
      montoCents: Math.round(Number(f.monto) * 100),
      hora: new Date(f.hora).toISOString(),
      horaDeRegistro: new Date(f.createdAt).toISOString(),
      orderId: f.orderId,
      ...(f.folio ? { folio: f.folio } : {}),
      aparato: f.aparato,
      cobradoPor: [f.nombre, f.apellido].filter(Boolean).join(' ').trim() || null,
    })),
    siguiente: hayMas ? cursorDe({ hora: new Date(pagina[pagina.length - 1].hora), llave: pagina[pagina.length - 1].llave }) : null,
  }
}
