import { Prisma, type OnlineOrderStatus } from '@prisma/client'
import logger from '@/config/logger'
import { FOLIO_CERRADO, avisarAGerentes } from '@/services/shared/cuentaCancelada'
import prisma from '@/utils/prismaClient'
import { utcTs } from '@/utils/sqlDates'
import { OPEN_ONLINE_STATUSES, SALIDA_VENTANA_MIN, VENTANA_DE_CERRADOS_MS } from '../constants'
import { leerSalida } from './salidaDeLaReserva'

const VENTANA_MS = SALIDA_VENTANA_MIN * 60_000
/** Lo ya entregado sigue contando un día: esa pieza sí se preparó para esa salida. */
const ENTREGADO_CUENTA_MS = 24 * 3_600_000

/**
 * Un valor por estado y no un arreglo: con el arreglo Postgres no estima cuántos hay y recorre todo el historial. Y escritos en el SQL
 * (son constantes de aquí) y no como parámetros, que se convierten a su tipo otra vez en cada fila.
 */
const unoPorUno = (estados: OnlineOrderStatus[]) => Prisma.raw(estados.map(s => `'${s}'`).join(', '))
const ABIERTOS = unoPorUno(OPEN_ONLINE_STATUSES)
const CERRADOS = unoPorUno(FOLIO_CERRADO)

/**
 * Los pedidos de salida del negocio que siguen vivos, en SQL, con las columnas que se pidan de `g`:
 * - los guardados que nadie ha abierto y no han vencido (lo mismo que dice `guardadoVivoWhere`);
 * - los que ya son folio, sean de cuando sean, con el pedido abierto (o en lo que diga `ademas`) y la cuenta sin anular ni devolver
 *   completa. Una venta devuelta conserva su `PAID` (`summarizeRefunds`): se ve en el neto de la VENTA, sin la propina (la barra se la
 *   puede quedar, y devolver sólo la propina no devuelve el pedido). Un abono devuelto deja la cuenta por pagar, así que sigue viva;
 * - y el folio cerrado que un cobro tardío todavía revive (`syncPaidClosedFolios`, su misma ventana): el cierre normal anula su cuenta.
 *   Pasada la ventana, o anulada su cuenta, ya no ocupa y ella puede pedir otro; si después entra su cobro, revive y se avisa
 *   (`avisarSiYaTeniaOtro`).
 */
const pedidosVivos = (venueId: string, now: Date, columnas: Prisma.Sql, ademas: Prisma.Sql = Prisma.empty) => Prisma.sql`
      SELECT ${columnas} FROM "OnlineOrderGuardado" g
      WHERE g."venueId" = ${venueId} AND g."salidaDeReservaId" IS NOT NULL AND g.status = 'GUARDADO' AND g."valeHasta" > ${utcTs(now)}
      UNION ALL
      SELECT ${columnas} FROM "OnlineOrderGuardado" g
      JOIN "OnlineOrder" oo ON oo."orderId" = g."orderId" AND oo."venueId" = ${venueId}
      JOIN "Order" o ON o.id = oo."orderId" AND o."venueId" = ${venueId}
      WHERE g."venueId" = ${venueId} AND g."salidaDeReservaId" IS NOT NULL AND g.status = 'LLEGO'
        AND (oo.status IN (${ABIERTOS}) ${ademas} OR (oo.status IN (${CERRADOS}) AND NOT oo."requiresAcceptance"
          AND oo."updatedAt" >= ${utcTs(new Date(now.getTime() - VENTANA_DE_CERRADOS_MS))}))
        AND oo."refundedAt" IS NULL AND o.status NOT IN ('CANCELLED', 'DELETED')
        AND NOT (o."paymentStatus" IN ('PAID', 'REFUNDED') AND EXISTS (
          SELECT 1 FROM "Payment" p WHERE p."orderId" = o.id AND p."venueId" = ${venueId} AND p.status = 'COMPLETED'
          HAVING bool_or(p.type = 'REFUND' AND p.amount < 0) AND SUM(p.amount) <= 0
        ))`

/**
 * Shake al salir (hz:a5bfc2b4:D1): cuántas piezas ya tiene apuntadas la barra para la ventana de 15 min de esa salida. Cada pedido
 * cuenta en la salida de HOY de su reserva (sigue los cambios de clase y de hora), así que se mueve sin escribir nada; una clase que ya
 * no está en pie no cuenta (`claseEnPie`). Exacta y sin tope de filas, en una sola consulta y sólo con lecturas: corre también dentro de
 * la transacción de quien ya tomó sus candados.
 * ponytail: lo entregado hoy se busca recorriendo los pedidos en línea del negocio (13 ms medidos con 100,000); si algún negocio pasa de
 * ahí, índice `OnlineOrder(venueId, completedAt)` con CONCURRENTLY.
 */
export async function piezasEnLaVentana(db: Prisma.TransactionClient, p: { venueId: string; salida: Date; now: Date }): Promise<number> {
  const { venueId, salida, now } = p
  const desde = new Date(Math.floor(salida.getTime() / VENTANA_MS) * VENTANA_MS)
  const hasta = new Date(desde.getTime() + VENTANA_MS)
  const [fila] = await db.$queryRaw<{ piezas: number }[]>(Prisma.sql`
    WITH RECURSIVE vigentes AS (
      SELECT v.id, v."salidaDeReservaId",
        (SELECT COALESCE(SUM((i ->> 'quantity')::int), 0) FROM jsonb_array_elements(v.request -> 'items') i) AS piezas
      FROM (${pedidosVivos(
        venueId,
        now,
        Prisma.sql`g.id, g."salidaDeReservaId", g.request`,
        Prisma.sql`OR (oo.status = 'COMPLETED' AND oo."completedAt" >= ${utcTs(new Date(now.getTime() - ENTREGADO_CUENTA_MS))})`,
      )}) v
    ), cadena AS (
      SELECT v.id, v.piezas, r."changedToReservationId", r.status, r."classSessionId"
      FROM vigentes v JOIN "Reservation" r ON r.id = v."salidaDeReservaId" AND r."venueId" = ${venueId}
      UNION
      SELECT c.id, c.piezas, r."changedToReservationId", r.status, r."classSessionId"
      FROM cadena c JOIN "Reservation" r ON r.id = c."changedToReservationId" AND r."venueId" = ${venueId}
    )
    SELECT COALESCE(SUM(c.piezas), 0)::int AS piezas
    FROM cadena c JOIN "ClassSession" s ON s.id = c."classSessionId" AND s."venueId" = ${venueId}
    WHERE c."changedToReservationId" IS NULL AND c.status <> 'CANCELLED' AND s.status = 'SCHEDULED'
      AND s."endsAt" >= ${utcTs(desde)} AND s."endsAt" < ${utcTs(hasta)}`)
  return fila.piezas
}

/**
 * El pedido que la clienta ya tiene vivo para esa salida, o `null`: sin llegar o con su folio abierto, pedido con la reserva de hoy o con
 * cualquiera de las que cambió por ella. Sólo el de su ficha. `excepto`: el guardado que no cuenta.
 */
export async function pedidoVivoDeLaSalida(
  db: Prisma.TransactionClient,
  p: { venueId: string; reservaDeHoyId: string; customerId: string; now: Date; excepto?: string },
): Promise<{ trackingToken: string; folio: string } | null> {
  const { venueId } = p
  const [suyo] = await db.$queryRaw<{ trackingToken: string; folio: string }[]>(Prisma.sql`
    WITH RECURSIVE suyas AS (
      SELECT r.id FROM "Reservation" r WHERE r.id = ${p.reservaDeHoyId} AND r."venueId" = ${venueId}
      UNION
      SELECT r.id FROM "Reservation" r JOIN suyas s ON r."changedToReservationId" = s.id WHERE r."venueId" = ${venueId}
    )
    SELECT v."trackingToken", v.folio
    FROM (${pedidosVivos(
      venueId,
      p.now,
      Prisma.sql`g.id, g."createdAt", g."trackingToken", g.folio, g."customerId", g."salidaDeReservaId"`,
    )}) v
    WHERE v."customerId" = ${p.customerId} AND v."salidaDeReservaId" IN (SELECT id FROM suyas)${
      p.excepto ? Prisma.sql` AND v.id <> ${p.excepto}` : Prisma.empty
    }
    ORDER BY v."createdAt" DESC, v.id DESC
    LIMIT 1`)
  return suyo ?? null
}

/**
 * Un folio de salida revivió con un cobro tardío (`syncPaidClosedFolios`) y ella ya había pedido otro para esa salida: no se cancela
 * ninguno (el otro puede ser justo la corrección que quería), se avisa a los gerentes cuáles son los dos. Va DESPUÉS del commit y nunca
 * lanza: dentro de la transacción, un aviso que truena la aborta y el folio pagado no revive. Si el mismo folio se cierra y revive otra
 * vez, de esos dos no se vuelve a avisar.
 */
export async function avisarSiYaTeniaOtro(d: {
  venueId: string
  orderId: string
  onlineOrderId: string
  orderNumber: string
  now: Date
}): Promise<void> {
  const { venueId, orderId, onlineOrderId, orderNumber, now } = d
  try {
    const g = await prisma.onlineOrderGuardado.findFirst({
      where: { venueId, orderId },
      select: { id: true, customerId: true, salidaDeReservaId: true },
    })
    if (!g?.salidaDeReservaId || !g.customerId) return
    const hoy = await leerSalida(prisma, { venueId, reservaId: g.salidaDeReservaId })
    if (!hoy) return
    const { reservaDeHoyId } = hoy
    const otro = await pedidoVivoDeLaSalida(prisma, { venueId, reservaDeHoyId, customerId: g.customerId, now, excepto: g.id })
    if (!otro) return

    const aviso = {
      title: 'Dos pedidos para la misma salida',
      message: `El pedido #${orderNumber} se cobró tarde y volvió a estar activo, pero la clienta ya tenía otro para la misma clase (folio ${otro.folio}). Pregúntale cuál quiere y deja sólo uno.`,
    }
    if ((await prisma.notification.count({ where: { venueId, entityType: 'Order', entityId: orderId, ...aviso } })) > 0) return
    await avisarAGerentes(prisma, { venueId, orderId, ...aviso, metadata: { onlineOrderId, orderNumber, otroFolio: otro.folio } })
  } catch (error) {
    logger.error('[OnlineOrdering] revivió un folio y no se pudo avisar si la clienta ya tenía otro para esa salida', {
      venueId,
      orderId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}
