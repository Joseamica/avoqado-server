import { Prisma } from '@prisma/client'
import logger from '../../config/logger'
import prisma from '../../utils/prismaClient'
import { sqlFilaEsperaLlegada } from '../online-ordering/alLlegar/visibilidad'
import { abrirCasos, type CasoNuevo } from './abrirCasos'

/**
 * Bandeja de casos de dinero (hz:be9ff982:D1): un pedido en línea «al llegar» que se quedó con el dinero de la clienta y nadie resolvió.
 * Uno por cuenta, en tres casos:
 *  (a) pagó con tarjeta, venció sin llegada (`noArrivalAt`) y a los 3 días sigue sin devolverse ni entregarse;
 *  (b) lleva 3 días vencido y nunca se pudo marcar, sin importar por qué: el cobro sigue en duda (`CAPTURING`: Stripe pudo cobrar), la
 *      cuenta no quedó pagada completa o la marca falla en cada pasada; o
 *  (c) su tarjeta FALLÓ y la cuenta tiene dinero de otro camino: no se rechaza (tiene dinero) ni se marca (no pagó con la tarjeta), así que
 *      ni la caja ni el dueño lo ven. Se abre en cuanto vence. Extremadamente raro.
 * Sin dinero neto en la cuenta no hay caso (ya se le devolvió todo), salvo en `CAPTURING`: ahí el dinero todavía no está anotado.
 * Lee datos ya guardados: una caída nunca pierde el caso, y su llave nunca se repite ni se reabre.
 */
export const CATEGORIA_PAGADO_SIN_LLEGADA = 'ONLINE_ORDER_PAID_NO_ARRIVAL'
export const llaveDePagadoSinLlegada = (orderId: string) => `pagado-sin-llegada:${orderId}`

export const DIAS_SIN_RESOLVER = 3
/** Tope por corrida: los que ya tienen caso salen antes, así que la siguiente sigue con los que faltan. */
export const PAGADOS_SIN_LLEGADA_POR_CORRIDA = 200
/** Tope de su consulta: corre en su propia transacción corta, como sus hermanos. */
export const LIMITE_DE_PAGADOS_SIN_LLEGADA_MS = 20_000

const MOTIVO =
  'La clienta pagó un pedido en línea y nadie registró que llegara por él. Averigua con el negocio si se lo llevó o devuélvele su dinero, y ciérralo «Devuelto» con la referencia o «Explicado»'
/** Con el cobro en duda no se sabe si pagó: primero Stripe, y devolver sólo si de verdad se cobró. */
const MOTIVO_EN_DUDA =
  'Todavía no se sabe si su tarjeta se cobró: revísalo primero en Stripe. Si no se cobró, ciérralo «Explicado». Si sí se cobró, averigua con el negocio si la clienta se llevó su pedido o devuélvele su dinero, y ciérralo «Devuelto» con la referencia o «Explicado»'
/** Si además hay otro dinero, se resuelve aquí: cerrado este caso, su llave ya no abre otro aunque la tarjeta termine fallando. */
const motivoEnDuda = (pagado: string) =>
  Number(pagado) > 0
    ? `${MOTIVO_EN_DUDA}. La cuenta también tiene $${pagado} de otro pago: revísalo y devuélvelo antes de cerrar, aunque la tarjeta no se haya cobrado`
    : MOTIVO_EN_DUDA
const CAUSA_SIN_LLEGADA = `Venció sin que nadie registrara su llegada y lleva más de ${DIAS_SIN_RESOLVER} días sin devolverse ni entregarse`
const CAUSA_TARJETA_FALLIDA =
  'Su tarjeta falló y la cuenta tiene dinero de otro camino: el pedido venció sin poder cerrarse solo, y ni la caja ni el panel lo enseñan'
const SIN_MARCAR = `Venció hace más de ${DIAS_SIN_RESOLVER} días y`
const CAUSA_EN_DUDA = `${SIN_MARCAR} el cobro a su tarjeta sigue sin confirmarse. El monto es el del cargo, no lo que hay en la cuenta`
const CAUSA_CUENTA_INCOMPLETA = `${SIN_MARCAR} su tarjeta se cobró, pero la cuenta no está pagada completa: por eso no se marcó sin llegada`
const CAUSA_SIN_MARCA = `${SIN_MARCAR} el sistema no ha podido marcarlo como pagado sin llegada: revisa también por qué falla`

/** Qué le pasó a cada uno, en llano. */
function causaDe(r: { sin_llegada: Date | null; cargo: string; cuenta: string }): string {
  if (r.sin_llegada) return CAUSA_SIN_LLEGADA
  if (r.cargo === 'CAPTURING') return CAUSA_EN_DUDA
  if (r.cargo === 'CAPTURE_FAILED') return CAUSA_TARJETA_FALLIDA
  return r.cuenta === 'PAID' ? CAUSA_SIN_MARCA : CAUSA_CUENTA_INCOMPLETA
}

export async function abrirCasosDePagadosSinLlegada(): Promise<number> {
  return prisma.$transaction(
    async db => {
      await db.$executeRawUnsafe(`SET LOCAL statement_timeout = ${LIMITE_DE_PAGADOS_SIN_LLEGADA_MS}`)
      return abrirCasosDePagadosSinLlegadaEn(db)
    },
    { timeout: LIMITE_DE_PAGADOS_SIN_LLEGADA_MS + 5_000, maxWait: 10_000 },
  )
}

export async function abrirCasosDePagadosSinLlegadaEn(db: Pick<Prisma.TransactionClient, '$queryRawUnsafe' | 'moneyAnomaly'>) {
  // Lee por índice sólo lo que sigue en `AWAITING_ARRIVAL` (lo resuelto sale de ahí), nunca toda la tabla.
  // Las devoluciones son filas COMPLETED con importe y propina en negativo, como en `netoCobradoPorCuenta`: el neto las resta solo.
  const filas = await db.$queryRawUnsafe<
    Array<{
      order_id: string
      venue_id: string
      folio: string
      total: string
      pagado: string
      cargo: string
      importe_del_cargo: string
      cuenta: string
      vencio: Date
      sin_llegada: Date | null
      devolucion_pedida: Date | null
    }>
  >(
    `SELECT o.id AS order_id, oo."venueId" AS venue_id, o."orderNumber" AS folio, o.total::numeric(12, 2)::text AS total,
            dinero.neto::numeric(12, 2)::text AS pagado, c.status::text AS cargo, c.amount::numeric(12, 2)::text AS importe_del_cargo,
            o."paymentStatus"::text AS cuenta, oo."pickupDeadlineAt" AS vencio, oo."noArrivalAt" AS sin_llegada,
            oo."refundRequestedAt" AS devolucion_pedida
     FROM "OnlineOrder" oo
     JOIN "Order" o ON o.id = oo."orderId"
     JOIN "OnlineOrderCharge" c ON c."onlineOrderId" = oo.id
     CROSS JOIN LATERAL (SELECT COALESCE(SUM(p.amount + p."tipAmount"), 0) AS neto
                         FROM "Payment" p WHERE p."orderId" = o.id AND p.status = 'COMPLETED') dinero
     WHERE ${sqlFilaEsperaLlegada('oo')}
       AND oo."pickupDeadlineAt" <= (now() AT TIME ZONE 'utc')
       AND oo."refundedAt" IS NULL
       AND (dinero.neto > 0 OR c.status = 'CAPTURING')
       AND (COALESCE(oo."noArrivalAt", oo."pickupDeadlineAt") <= (now() AT TIME ZONE 'utc') - make_interval(days => $1::int)
         OR (oo."noArrivalAt" IS NULL AND c.status = 'CAPTURE_FAILED' AND (o."paymentStatus" <> 'PENDING' OR o."paidAmount" > 0)))
       AND NOT EXISTS (SELECT 1 FROM "MoneyAnomaly" m WHERE m."stripeEventId" = $2 || o.id AND m.category = $3)
     ORDER BY oo."pickupDeadlineAt", oo.id
     LIMIT ${PAGADOS_SIN_LLEGADA_POR_CORRIDA}`,
    DIAS_SIN_RESOLVER,
    llaveDePagadoSinLlegada(''),
    CATEGORIA_PAGADO_SIN_LLEGADA,
  )
  if (filas.length === PAGADOS_SIN_LLEGADA_POR_CORRIDA)
    logger.error(`🚨 [Casos de dinero] pagados sin llegada: llenó el tope de ${PAGADOS_SIN_LLEGADA_POR_CORRIDA}; la siguiente pasada sigue`)
  const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null)
  return abrirCasos(
    db,
    filas.map((r): CasoNuevo => {
      const enDuda = r.cargo === 'CAPTURING'
      return {
        category: CATEGORIA_PAGADO_SIN_LLEGADA,
        key: llaveDePagadoSinLlegada(r.order_id),
        venueId: r.venue_id,
        amount: enDuda ? r.importe_del_cargo : r.pagado,
        expectedState: { venueId: r.venue_id, orderId: r.order_id, orderNumber: r.folio, motivo: enDuda ? motivoEnDuda(r.pagado) : MOTIVO },
        observedState: {
          folio: r.folio,
          total: r.total,
          pagado: r.pagado,
          cargo: r.cargo,
          vencio: iso(r.vencio),
          sinLlegadaDesde: iso(r.sin_llegada),
          devolucionPedida: iso(r.devolucion_pedida),
          causa: causaDe(r),
        },
      }
    }),
  )
}
