/**
 * Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
 *
 * Al separar una cuenta, un descuento queda en dos filas (una por cuenta) con el mismo `aplicacionId`: son DOS PARTES de UNA aplicación.
 * Lo que se cuenta (un uso del cupón, un apartado, un canje, un uso del tope del catálogo) se cuenta UNA vez por aplicación; lo que se
 * suma (el ahorro) es la suma de sus partes. Una fila sin `aplicacionId` (nunca se separó) es su propia aplicación, como siempre.
 */
import { Prisma } from '@prisma/client'

/** La llave de la aplicación de una fila: la de su aplicación si se separó; si no, la fila misma. */
export function llaveDeAplicacion(fila: { id: string; aplicacionId: string | null }): string {
  return fila.aplicacionId ?? fila.id
}

/**
 * Una parte cuenta si su cuenta sigue viva y, si es parte de una aplicación separada, si todavía descuenta algo: una parte en $0 (su
 * producto se regaló) o de una cuenta anulada no aparta ni sostiene nada. Una fila que nunca se separó se lee como hoy. Pide los alias
 * `od` (OrderDiscount) y `o` (su Order).
 */
export const PARTE_QUE_CUENTA = Prisma.sql`(od."aplicacionId" IS NULL OR od.amount > 0) AND o.status::text NOT IN ('CANCELLED', 'DELETED')`

/** Sin canje de su aplicación: ni de su cuenta (como hoy) ni de otra parte de la misma aplicación. Mismos alias que `PARTE_QUE_CUENTA`. */
export const SIN_CANJE_DE_LA_APLICACION = Prisma.sql`NOT EXISTS (
  SELECT 1 FROM "CouponRedemption" cr
  WHERE cr."orderId" = o.id OR (od."aplicacionId" IS NOT NULL AND cr."aplicacionId" = od."aplicacionId"))`

/**
 * Cuántas aplicaciones hay en un grupo de filas: cada fila que nunca se separó (el conteo de siempre) más cada aplicación separada UNA vez,
 * tenga una parte o dos. El importe se sigue sumando fila por fila (`SUM(od.amount)`): es la suma de sus partes. `soloSi` cuenta sólo las
 * que cumplen algo. Mismos alias que `PARTE_QUE_CUENTA`.
 */
export const cuantasAplicaciones = (soloSi: Prisma.Sql = Prisma.sql`TRUE`): Prisma.Sql =>
  Prisma.sql`(count(*) FILTER (WHERE od."aplicacionId" IS NULL AND ${soloSi}) + count(DISTINCT od."aplicacionId") FILTER (WHERE ${soloSi}))::int`

/**
 * Los usos de UNA clienta que vienen de aplicaciones separadas, como filas `(id, "discountId")`: la cuenta donde nació cada aplicación, y
 * sólo si se le dio a ELLA (identidad congelada al separar: cambiar la clienta de una cuenta, o ponerle una después, no mueve el uso; una
 * aplicación sin beneficiaria no es de nadie). Quien llama las junta con las cuentas suyas SIN separar (`od."aplicacionId" IS NULL`), que
 * se leen como siempre. `delDescuento` filtra `od."discountId"`. Sin las filas de vales V7, que son sólo reporte.
 * Es una rama aparte y no un `CASE` sobre la clienta: con el `CASE`, Postgres ya no puede partir de las cuentas de ella y acaba recorriendo
 * todas las ventas (medido con 60,000 usos: 0.3 ms → 40 ms, en cada venta).
 * ponytail: recorre el índice de `aplicacionId` (sólo las filas separadas); si llegan a ser decenas de miles, índice por beneficiaria.
 */
export function usosSeparadosDeLaClienta(venueId: string, customerId: string, delDescuento: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`
    SELECT od."nacioEnOrderId" AS id, od."discountId"
    FROM "OrderDiscount" od
    JOIN "Order" o ON o.id = od."orderId"
    WHERE od."aplicacionId" IS NOT NULL AND od."beneficiarioCustomerId" = ${customerId} AND o."venueId" = ${venueId}
      AND ${PARTE_QUE_CUENTA} AND ${delDescuento} AND (od."reparto"->>'deValeV7') IS DISTINCT FROM 'true'`
}

/**
 * Las aplicaciones de cupón que apartan un uso de un código o de un descuento: partes que cuentan, sin canje, contadas UNA vez por
 * aplicación (`count(DISTINCT llave)`): separar la cuenta no gasta otro lugar. Con `beneficiaria`, sólo las separadas que se le dieron a
 * ella (las de sus cuentas sin separar las cuenta quien llama).
 */
export async function apartadosDeCupones(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  venueId: string,
  de: { couponCodeId: string } | { discountId: string },
  beneficiaria?: string,
): Promise<number> {
  const filtro = 'couponCodeId' in de ? Prisma.sql`cc.id = ${de.couponCodeId}` : Prisma.sql`cc."discountId" = ${de.discountId}`
  const suyas = beneficiaria
    ? Prisma.sql`AND od."aplicacionId" IS NOT NULL AND od."beneficiarioCustomerId" = ${beneficiaria}`
    : Prisma.empty
  const [fila] = await db.$queryRaw<Array<{ n: number }>>`
    SELECT count(DISTINCT COALESCE(od."aplicacionId", od.id))::int AS n
    FROM "OrderDiscount" od
    JOIN "CouponCode" cc ON cc.id = od."couponCodeId"
    JOIN "Order" o ON o.id = od."orderId"
    WHERE ${filtro} AND o."venueId" = ${venueId} AND ${PARTE_QUE_CUENTA} AND ${SIN_CANJE_DE_LA_APLICACION} ${suyas}`
  return fila?.n ?? 0
}

/**
 * El ahorro de cada aplicación: la suma de sus partes en cuentas pagadas (o reembolsadas: reembolsar no deshace lo que se ahorró). Con
 * tope por `ids`: lee sólo las aplicaciones pedidas. Una aplicación sin ninguna parte pagada no sale en el mapa.
 */
export async function ahorroDeAplicaciones(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  venueId: string,
  ids: string[],
): Promise<Map<string, number>> {
  const unicos = [...new Set(ids)]
  if (unicos.length === 0) return new Map()
  const filas = await db.$queryRaw<Array<{ id: string; ahorro: string }>>`
    SELECT od."aplicacionId" AS id, SUM(od.amount)::text AS ahorro
    FROM "OrderDiscount" od
    JOIN "Order" o ON o.id = od."orderId"
    WHERE od."aplicacionId" = ANY(${unicos}::text[]) AND o."venueId" = ${venueId} AND o."paymentStatus"::text IN ('PAID', 'REFUNDED')
    GROUP BY od."aplicacionId"`
  return new Map((filas ?? []).map(f => [f.id, Number(f.ahorro)]))
}

/** El ahorro que se enseña de un canje: el de su aplicación si tiene y ya hay una parte pagada; si no, el que se guardó al canjear. */
export function ahorroDelCanje(canje: { aplicacionId: string | null; amountSaved: Prisma.Decimal | number }, ahorros: Map<string, number>) {
  const deLaAplicacion = canje.aplicacionId ? ahorros.get(canje.aplicacionId) : undefined
  return deLaAplicacion ?? Number(canje.amountSaved)
}
