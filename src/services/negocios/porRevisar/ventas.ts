/**
 * «Para revisar», las ventas de ayer: cancelaciones (con lo anulado, las cortesías y los descuentos) y reembolsos fuera de lo normal,
 * para varias sucursales a la vez (hz:fefe1a4f:D11).
 *
 *  - Todo va por la hora de LLEGADA (`createdAt`), a propósito, también los reembolsos: lo que un aparato sube tarde sale al día
 *    siguiente, una sola vez, en lugar de perderse.
 *  - Un aviso nombra la SESIÓN con la que se hizo, no a quien lo hizo: en una caja compartida pueden ser personas distintas.
 *  - Una lectura que falla truena: la atrapa quien llama. Una lista vacía sólo quiere decir que no hay nada que revisar.
 */
import { Prisma } from '@prisma/client'
import { sqlDevueltoDeLoCobradoDeMas } from '@/services/dashboard/devueltoDeLoCobradoDeMas'
import { sqlAdelantado, sqlNoEsAjusteDeLaApp } from '@/services/dashboard/salesSummaryPoblacion'
import { EXCHANGE_REFUND_ROLE } from '@/services/exchanges/exchangeMarks'
import { sqlOrdenSinTarjetas } from '@/services/giftCards/giftCardMarks'
import { sqlPaymentIsNotReservationPrepayment } from '@/services/reservation/reservationPrepaymentMarks'
import { PARTE_QUE_CUENTA } from '@/services/shared/aplicacionDelDescuento'
import { CAMINO_ATRAS_SIN_COBRO } from '@/services/tpv/ventaDeCobrarSinCobro.tpv.service'
import prisma from '@/utils/prismaClient'
import { utcTs } from '@/utils/sqlDates'

export type AvisoDeVentas = {
  type: 'VOIDS' | 'REFUNDS'
  venueId: string
  /** Día de negocio, `AAAA-MM-DD`. */
  day: string
  staffId: string | null
  staffName: string | null
  /** Ventas distintas (`VOIDS`) o reembolsos (`REFUNDS`). */
  count: number
  /** Pesos. */
  amount: number
  /** Sólo en `VOIDS`: ventas de cada tipo. Una venta puede estar en varios, así que la suma puede pasar de `count`. */
  kinds?: { cancelled: number; voided: number; comped: number; discounted: number }
}

const AVISAR = { cancelaciones: 5, reembolsos: 2, pesos: 500, vecesLoNormal: 2, diasDeHistoria: 28 } as const
const DIA_MS = 24 * 60 * 60 * 1000
/** `OrderDiscount` no tiene índice por fecha: con este tope se puede llegar por la cuenta. Lo que se le puso a una abierta hace más de 30
 *  días no sale. */
const MARGEN_DE_LA_CUENTA_MS = 30 * DIA_MS

/** El motivo que manda la pantalla de cobro de ANDROID y WINDOWS al soltar la venta que ella misma creó (`CancelacionDeCobroHttp.kt`). */
const MOTIVO_COBRO_SOLTADO = 'Cobro con tarjeta cancelado en el POS'

/** El motivo con que el sistema registra solo la devolución de un cobro que Blumon canceló (`deshacerReversado`, `tpv/avisoDelMotor.ts`).
 *  Se reconoce por él porque su llave, `motor-reverso-<folio>`, se guarda en `Payment` hecha huella; y por traer referencia, porque en un
 *  reembolso sin venta la tablet deja teclear cualquier motivo. */
const MOTIVO_COBRO_REVERSADO = 'Blumon canceló el cobro'

/** El importe de un Json, o `NULL` si no es un número: un `::numeric` directo sobre un texto tumbaría la lectura entera. */
const pesos = (json: string) => Prisma.raw(`CASE WHEN jsonb_typeof(${json}) = 'number' THEN (${json})::text::numeric END`)

const dejoCancelada = (fila: 'al' | 'c' | 'antes') =>
  Prisma.raw(
    `(${fila}.action = 'ORDER_CANCELLED' OR (${fila}.action = 'ORDER_UPDATED' AND ${fila}.data->>'status' IN ('CANCELLED', 'DELETED')))`,
  )

/** La cancelación de una venta que sólo se soltó en la pantalla de cobro. Sin marca se reconoce por el tiempo: así llega de iOS y de las
 *  apps viejas. El motivo solo no basta, porque al cancelar se puede teclear: la venta debe ser de ANDROID (WINDOWS manda lo mismo) y no
 *  haber enviado nada. Puede dar `NULL`: se usa con `IS TRUE` o `IS NOT TRUE`. */
const soltada = (fila: 'al' | 'c') => {
  const f = Prisma.raw(fila)
  return Prisma.sql`(${f}.data->>'camino' = ${CAMINO_ATRAS_SIN_COBRO}
    OR ((${f}.data->>'reason' = ${MOTIVO_COBRO_SOLTADO} AND o.source = 'AVOQADO_ANDROID'
        OR ${f}."createdAt" - COALESCE(o."clientCreatedAt", o."createdAt") < INTERVAL '10 minutes')
      AND NOT EXISTS (
        SELECT 1 FROM "OrderItem" i WHERE i."orderId" = o.id
          AND (i."sentToKitchenAt" IS NOT NULL OR i."sentAt" IS NOT NULL OR i."printedAt" IS NOT NULL))))`
}

/**
 * Una fila `(venueId, staffId, venta, tipo, importe, cuando)` por cada vez que alguien canceló, anuló, regaló o descontó entre `desde` y
 * `hasta`, los dos incluidos. Con `personas`, sólo lo de ellas. Cada tipo sale de un solo lugar, así que nada se suma dos veces.
 * Lo de $0 no sale: es la mesa que se abrió y se fue sin pedir. Lo que no se pudo leer (`NULL`) sí: no saber cuánto fue no es $0.
 */
function sqlVeces(venueIds: string[], desde: Date, hasta: Date, personas?: string[]): Prisma.Sql {
  const enElRango = (fila: string) => Prisma.sql`${Prisma.raw(fila)}."createdAt" BETWEEN ${utcTs(desde)} AND ${utcTs(hasta)}`
  const deAlguien = (columna: string) =>
    personas ? Prisma.sql`${Prisma.raw(columna)} = ANY(${personas}::text[])` : Prisma.sql`${Prisma.raw(columna)} IS NOT NULL`

  return Prisma.sql`SELECT * FROM (
    -- Canceladas. Editar en el panel una que ya lo estaba escribe otra vez su estado: cuenta sólo la primera vez que quedó cancelada,
    -- sin importar quién fue (otra persona, el sistema, la app de reparto, o porque le anularon todos los productos).
    SELECT al."venueId", al."staffId", o.id AS venta, 'cancelled' AS tipo, o.total AS importe, al."createdAt" AS cuando
    FROM "ActivityLog" al JOIN "Order" o ON o.id = al."entityId" AND o."venueId" = al."venueId"
    WHERE al."venueId" = ANY(${venueIds}::text[]) AND ${enElRango('al')} AND ${deAlguien('al."staffId"')} AND ${dejoCancelada('al')}
      AND al.data->>'motivo' IS DISTINCT FROM 'VENTA_DE_TARJETAS_DEVUELTA'
      AND o."mergedIntoOrderId" IS NULL
      AND ${soltada('al')} IS NOT TRUE
      AND NOT EXISTS (
        SELECT 1 FROM "ActivityLog" antes
        WHERE antes.entity = 'Order' AND antes."entityId" = o.id AND (antes."createdAt", antes.id) < (al."createdAt", al.id)
          AND (${dejoCancelada('antes')} OR antes.action = 'DELIVERY_ORDER_CANCELLED'))
      AND NOT EXISTS (
        SELECT 1 FROM "OrderAction" v
        WHERE v."orderId" = o.id AND v."actionType" = 'VOID' AND v.metadata->'voidedAllItems' = 'true'::jsonb AND v."createdAt" < al."createdAt")
    UNION ALL
    -- Anulados, sólo lo que ya se había enviado.
    SELECT o."venueId", oa."performedById", o.id, 'voided', ${pesos("oa.metadata->'voidAmount'")}, oa."createdAt"
    FROM "OrderAction" oa JOIN "Order" o ON o.id = oa."orderId"
    WHERE o."venueId" = ANY(${venueIds}::text[]) AND ${enElRango('oa')} AND ${deAlguien('oa."performedById"')}
      AND oa."actionType" = 'VOID' AND oa.metadata->'sentToKitchen' = 'true'::jsonb
    UNION ALL
    -- Cortesías con su bitácora. En las de un producto la venta va en data; el mostrador del POS nombra distinto el importe, y
    -- su bitácora lleva a quien SUBIÓ la venta: quien cobró firma la fila «Cortesía», que nace justo antes.
    SELECT al."venueId", quien."staffId", o.id, 'comped',
           COALESCE(${pesos("al.data->'amount'")}, ${pesos("al.data->'lineSubtotalGivenAway'")}), al."createdAt"
    FROM "ActivityLog" al
    JOIN "Order" o ON o.id = CASE WHEN al.entity = 'OrderItem' THEN al.data->>'orderId' ELSE al."entityId" END AND o."venueId" = al."venueId"
    CROSS JOIN LATERAL (
      SELECT COALESCE((
        SELECT sv."staffId" FROM "OrderDiscount" od JOIN "StaffVenue" sv ON sv.id = od."appliedById"
        WHERE al.data->'lineSubtotalGivenAway' IS NOT NULL AND od."orderId" = o.id AND od.type = 'COMP'
          AND al."entityId" = ANY(od."appliedToItemIds") AND od."createdAt" <= al."createdAt"
        ORDER BY od."createdAt" DESC LIMIT 1), al."staffId") AS "staffId") quien
    WHERE al."venueId" = ANY(${venueIds}::text[]) AND ${enElRango('al')} AND ${deAlguien('quien."staffId"')}
      AND al.action IN ('ITEM_COMPED', 'ORDER_ITEM_COMPED', 'ORDER_COMPED')
      AND NOT EXISTS (
        SELECT 1 FROM "ActivityLog" c
        WHERE c.entity = 'Order' AND c."entityId" = o.id AND ${dejoCancelada('c')} AND ${soltada('c')} IS TRUE)
    UNION ALL
    -- Descuentos puestos por una persona (un cupón no: lo trae el cliente), y las cortesías que se dan como descuento («Cortesía» de toda la
    -- cuenta en la terminal, o una del catálogo), que no dejan bitácora de cortesía. La fila espejo de una cortesía dada a mano no va: ya
    -- salió arriba. Quien firma es un StaffVenue. Al separar la cuenta, todas las partes son de la venta donde nació el descuento.
    SELECT o."venueId", sv."staffId", COALESCE(od."nacioEnOrderId", o.id), CASE WHEN od.type = 'COMP' THEN 'comped' ELSE 'discounted' END,
           od.amount, od."createdAt"
    FROM "Order" o JOIN "OrderDiscount" od ON od."orderId" = o.id JOIN "StaffVenue" sv ON sv.id = od."appliedById"
    WHERE o."venueId" = ANY(${venueIds}::text[]) AND o."createdAt" >= ${utcTs(new Date(desde.getTime() - MARGEN_DE_LA_CUENTA_MS))}
      AND ${enElRango('od')} AND ${deAlguien('sv."staffId"')} AND ${PARTE_QUE_CUENTA}
      AND od.amount > 0 AND NOT od."isAutomatic" AND od."couponCodeId" IS NULL AND od."loyaltyTransactionId" IS NULL
      AND (NOT od."isComp"
        OR (od.type = 'COMP' AND (od."discountId" IS NOT NULL OR od.reparto->'espejo' IS DISTINCT FROM 'true'::jsonb)))
    ) todas WHERE importe IS DISTINCT FROM 0`
}

/** Un día de negocio de las sucursales que se piden juntas: comparten `zona`. `desde` y `hasta` van incluidos. */
type Ayer = { dia: string; zona: string; desde: Date; hasta: Date }
type DePersona = { venueId: string; staffId: string }
type Sumado = { venueId: string; staffId: string | null; count: number; amount: Prisma.Decimal }

const llave = (x: { venueId: string; staffId: string }) => `${x.venueId}|${x.staffId}`

/** Quien ayer pasó los mínimos y además hizo más del doble de lo que hace en un día suyo. */
async function cancelaciones(venueIds: string[], desde: Date, hasta: Date) {
  const deAyer = await prisma.$queryRaw<Array<DePersona & Sumado & NonNullable<AvisoDeVentas['kinds']>>>`
    SELECT "venueId", "staffId", COUNT(DISTINCT venta)::int AS count, ROUND(SUM(importe), 2) AS amount,
           ${Prisma.join(
             ['cancelled', 'voided', 'comped', 'discounted'].map(
               tipo => Prisma.sql`COUNT(DISTINCT venta) FILTER (WHERE tipo = ${tipo})::int AS ${Prisma.raw(tipo)}`,
             ),
           )}
    FROM (${sqlVeces(venueIds, desde, hasta)}) v
    GROUP BY 1, 2
    HAVING COUNT(DISTINCT venta) >= ${AVISAR.cancelaciones} AND ROUND(SUM(importe), 2) >= ${AVISAR.pesos}`
  if (deAyer.length === 0) return []

  // Sólo de esas personas se leen sus 28 días anteriores. Se divide entre los días que trabajó, no entre los que canceló ni entre 28: quien
  // sólo viene los sábados se compara con sus sábados. Un día son 24 h contadas desde el inicio de ayer.
  const inicio = new Date(desde.getTime() - AVISAR.diasDeHistoria * DIA_MS)
  const fin = new Date(desde.getTime() - 1)
  const [venues, personas] = [deAyer.map(x => x.venueId), deAyer.map(x => x.staffId)]
  const suyo = (fila: string) =>
    Prisma.sql`${Prisma.raw(fila)}."venueId" = ANY(${venues}::text[]) AND ${Prisma.raw(fila)}."createdAt" BETWEEN ${utcTs(inicio)} AND ${utcTs(fin)}`
  const historia = await prisma.$queryRaw<Array<DePersona & { veces: number; dias: number }>>`
    WITH veces AS (${sqlVeces(venues, inicio, fin, personas)}),
    trabajo AS (
      SELECT "venueId", "staffId", cuando FROM veces
      UNION ALL SELECT p."venueId", p."processedById", p."createdAt" FROM "Payment" p WHERE ${suyo('p')} AND p."processedById" = ANY(${personas}::text[])
      UNION ALL SELECT o."venueId", o."createdById", o."createdAt" FROM "Order" o WHERE ${suyo('o')} AND o."createdById" = ANY(${personas}::text[])
      UNION ALL SELECT o."venueId", o."servedById", o."createdAt" FROM "Order" o WHERE ${suyo('o')} AND o."servedById" = ANY(${personas}::text[])
      UNION ALL SELECT al."venueId", al."staffId", al."createdAt" FROM "ActivityLog" al WHERE ${suyo('al')} AND al."staffId" = ANY(${personas}::text[])
    )
    SELECT t."venueId", t."staffId", COUNT(DISTINCT FLOOR(EXTRACT(EPOCH FROM t.cuando - ${utcTs(inicio)}) / 86400))::int AS dias,
           (SELECT COUNT(DISTINCT v.venta)::int FROM veces v WHERE v."venueId" = t."venueId" AND v."staffId" = t."staffId") AS veces
    FROM trabajo t GROUP BY 1, 2`
  const normal = new Map(historia.map(h => [llave(h), h]))
  return deAyer.filter(x => {
    const h = normal.get(llave(x))
    return !h || x.count * h.dias > AVISAR.vecesLoNormal * h.veces
  })
}

/**
 * Los reembolsos se suman por sucursal: las reglas de `ventasPorSucursal` (tampoco es uno el abono devuelto de un encargo que aún no era
 * venta), sin los que nadie del negocio decidió (la app de reparto, los que no tienen persona, el cobro que Blumon canceló) ni los de un
 * «Cambio». Uno repartido en varios cobros es uno, y el que sólo regresó un cobro repetido queda en $0.
 */
function reembolsos(venueIds: string[], { desde, hasta, zona }: Ayer): Promise<Sumado[]> {
  const importe = Prisma.raw(`SUM(ABS(p.amount) - COALESCE(p."reopenedAmount", 0) - ${sqlDevueltoDeLoCobradoDeMas('p')})`)
  return prisma.$queryRaw<Sumado[]>`
    SELECT "venueId", COUNT(*)::int AS count, ROUND(SUM(importe), 2) AS amount, CASE WHEN COUNT(DISTINCT persona) = 1 THEN MIN(persona) END AS "staffId"
    FROM (
      SELECT p."venueId", COALESCE((p."processorData"->'refundGroup')::text, p.id) AS reembolso, MIN(p."processedById") AS persona, ${importe} AS importe
      FROM "Payment" p JOIN "Order" o ON o.id = p."orderId"
      WHERE p."venueId" = ANY(${venueIds}::text[]) AND p."createdAt" BETWEEN ${utcTs(desde)} AND ${utcTs(hasta)}
        AND p.type = 'REFUND' AND p.status = 'COMPLETED' AND o.status NOT IN ('CANCELLED', 'DELETED')
        AND NOT ${Prisma.raw(sqlAdelantado('p', 'o', zona))}
        AND ${sqlOrdenSinTarjetas('p."orderId"')} AND ${sqlPaymentIsNotReservationPrepayment('p')} AND ${sqlNoEsAjusteDeLaApp('p')}
        AND p."processedById" IS NOT NULL AND p.source <> 'DELIVERY_PLATFORM'
        AND (p."processorData"->>'refundReason' = ${MOTIVO_COBRO_REVERSADO} AND p."referenceNumber" IS NOT NULL) IS NOT TRUE
        AND COALESCE(p."processorData"->'exchange'->>'role', ${EXCHANGE_REFUND_ROLE.CHAIN}) = ${EXCHANGE_REFUND_ROLE.CHAIN}
      GROUP BY 1, 2
      HAVING ${importe} > 0
    ) r
    GROUP BY 1
    HAVING COUNT(*) >= ${AVISAR.reembolsos} AND ROUND(SUM(importe), 2) >= ${AVISAR.pesos}`
}

/** Con su partícula: «De la Cruz Pérez» es «De la Cruz», no «De». */
const PRIMER_APELLIDO = /^(?:(?:de|del|la|las|los)\s+)*\S+/i

type Nombre = { id: string; firstName: string; lastName: string; venueId: string | null }

/** Nombre y primer apellido; con los dos si alguien más de esa sucursal se llama igual. */
async function nombrar(venueIds: string[], staffIds: string[]): Promise<(venueId: string, staffId: string) => string | null> {
  // La segunda parte trae a quien no tiene puesto en esa sucursal, como la dueña de la organización.
  const gente = await prisma.$queryRaw<Nombre[]>`
    SELECT s.id, s."firstName", s."lastName", sv."venueId" FROM "StaffVenue" sv JOIN "Staff" s ON s.id = sv."staffId"
    WHERE sv."venueId" = ANY(${venueIds}::text[])
    UNION ALL
    SELECT s.id, s."firstName", s."lastName", NULL FROM "Staff" s WHERE s.id = ANY(${staffIds}::text[])`
  const corto = (g: Nombre) => `${g.firstName.trim()} ${PRIMER_APELLIDO.exec(g.lastName.trim())?.[0] ?? ''}`.trim()
  return (venueId, staffId) => {
    const quien = gente.find(g => g.id === staffId)
    if (!quien) return null
    const tocayo = gente.some(
      g => g.venueId === venueId && g.id !== staffId && corto(g).localeCompare(corto(quien), 'es', { sensitivity: 'base' }) === 0,
    )
    return tocayo ? `${quien.firstName.trim()} ${quien.lastName.trim()}` : corto(quien)
  }
}

/**
 * Los avisos del día `ayer`, de mayor a menor importe. Quien llama agrupa las sucursales por zona; `dia` se devuelve tal cual en `day`.
 */
export async function avisosDeVentas(venueIds: string[], ayer: Ayer): Promise<AvisoDeVentas[]> {
  if (venueIds.length === 0) return []
  const [voids, refunds] = await Promise.all([cancelaciones(venueIds, ayer.desde, ayer.hasta), reembolsos(venueIds, ayer)])
  const todos = [
    ...voids.map(({ cancelled, voided, comped, discounted, ...x }) => ({
      ...x,
      type: 'VOIDS' as const,
      kinds: { cancelled, voided, comped, discounted },
    })),
    ...refunds.map(x => ({ ...x, type: 'REFUNDS' as const })),
  ]
  if (todos.length === 0) return []
  const nombre = await nombrar(
    todos.map(x => x.venueId),
    todos.flatMap(x => x.staffId ?? []),
  )
  const orden = (x: AvisoDeVentas) => `${x.venueId}|${x.type}|${x.staffId}`
  return todos
    .map(
      ({ type, venueId, staffId, count, amount, ...resto }): AvisoDeVentas => ({
        type,
        venueId,
        day: ayer.dia,
        staffId,
        staffName: staffId && nombre(venueId, staffId),
        count,
        amount: Number(amount),
        ...resto,
      }),
    )
    .sort((a, b) => b.amount - a.amount || (orden(a) < orden(b) ? -1 : 1))
}
