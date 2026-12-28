import { Prisma } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import { abrirCasos, type CasoNuevo } from './abrirCasos'
import { ALIVE_ORDER_EXCLUDED_STATUSES } from '../reservation/createOrderFromReservation'
import { PREFIJO_DEL_DESHACER_DEL_ANTICIPO } from '../reservation/reservationPrepaymentPredicates'
import { SQL_LATERAL_DEL_ANTICIPO, sqlPaymentIsNotReservationPrepayment } from '../reservation/reservationPrepaymentMarks'

/**
 * Bandeja de casos de dinero (hz:fa9494ad:D14, línea 2 de la regla de dinero): el cliente pagó en línea el anticipo de su reserva y
 * una cuenta VIVA de esa reserva no lo trae aplicado, así que la caja puede cobrarle completo (ese anticipo, dos veces). No se previene
 * en esta fase: queda registrado aquí hasta que una persona lo cierra («Devuelto» o «Explicado»).
 *
 * Abre UN caso por cuenta cuando la reserva (de la misma sucursal) trae el anticipo por aplicar —la misma regla que la llegada,
 * `reservaTraeAnticipoPorAplicar`, sin mirar `depositSettledAt`: esa cuenta sigue viva por el total (hz:0e9fdf20:D1)—, la cuenta no
 * tiene «Pagado en línea» neto (la misma suma que el Resumen de ventas) y además:
 *  (a) el anticipo se pagó DESPUÉS de nacer la cuenta (el POS la ligó antes del pago, o el aviso del pago llegó tras la llegada),
 *      con una holgura: la fecha del pago se sella antes de que su escritura espere a la cuenta (o es la del procesador), así que
 *      puede quedar unos instantes ANTES de la cuenta que no lo vio; o
 *  (b) la cuenta ya trae el reverso de «Deshacer llegada» y está viva otra vez (un cobro tardío la reabrió).
 * Si la cuenta de la reserva se juntó con otra (hz:e1c9f36f:D3, Codex r3 #7), se mira la que la recibió: ahí se cobra su servicio.
 * Esas dos dejan fuera las cuentas de antes de D14, que nunca traían el anticipo. Una cuenta de $0 no abre (la llegada tampoco le aplica
 * nada). Lee un dato ya guardado: una caída nunca pierde el caso, y su llave nunca se repite ni se reabre.
 */
export const CATEGORIA_ANTICIPO_SIN_APLICAR = 'RESERVATION_PREPAYMENT_NOT_APPLIED'
export const llaveDeAnticipoSinAplicar = (orderId: string) => `anticipo-sin-aplicar:${orderId}`

/** Cuántos días atrás mira, por la fecha en que nació la cuenta. Cubre un vigilante caído casi un mes. */
export const DIAS_DE_ANTICIPOS_SIN_APLICAR = 30

/**
 * Holgura de (a). El POS ya no liga una cuenta a una reserva con el anticipo pagado y la llegada lo aplica, así que una cuenta viva
 * sin anticipo cuyo pago tiene fecha de minutos antes sólo puede ser la que no lo alcanzó a ver.
 */
export const HOLGURA_DEL_PAGO_MIN = 15

/** Tope por corrida: lo que no cabe entra en la siguiente (cada 6 h). */
export const ANTICIPOS_POR_CORRIDA = 500

/** Tope de su consulta: corre en su propia transacción corta, aparte del paso de casos, como sus hermanos. */
export const LIMITE_DE_ANTICIPOS_SIN_APLICAR_MS = 20_000

/**
 * La cuenta donde se cobra la reserva: la suya o, si se juntó con otra, la última que la recibió (Codex r4 #4), sin importar cuántas
 * uniones haya (r5 #1). `UNION` descarta repetidas, así que un ciclo no la deja girando. Sin unión no lee nada.
 */
const LATERAL_DEL_DESTINO = `LEFT JOIN LATERAL (
       WITH RECURSIVE cadena AS (
         SELECT o.id, o."orderNumber", o.status, o.total, o."mergedIntoOrderId" FROM "Order" o
         WHERE o.id = "Order"."mergedIntoOrderId" AND o."venueId" = "Order"."venueId"
         UNION
         SELECT o.id, o."orderNumber", o.status, o.total, o."mergedIntoOrderId" FROM cadena c
         JOIN "Order" o ON o.id = c."mergedIntoOrderId" AND o."venueId" = "Order"."venueId"
       )
       SELECT id, "orderNumber", status, total FROM cadena WHERE "mergedIntoOrderId" IS NULL LIMIT 1
     ) destino ON true`
const DONDE_SE_COBRA = (columna: string) => `COALESCE(destino."${columna}", "Order"."${columna}")`
const VIVA = `${DONDE_SE_COBRA('status')} NOT IN (${ALIVE_ORDER_EXCLUDED_STATUSES.map(s => `'${s}'`).join(', ')})`
/** La cuenta trae el reverso de «Deshacer llegada» (llave única por sucursal: índice `Payment_venueId_idempotencyKey_key`). */
const DESHECHA = `EXISTS (SELECT 1 FROM "Payment" u WHERE u."venueId" = "Order"."venueId" AND u."idempotencyKey" = $2 || "Order".id)`

const MOTIVO =
  'El cliente pagó en línea un anticipo que esta cuenta no trae aplicado: si en caja pagó la cuenta completa, devuélvele el anticipo (se cobró dos veces); si todavía debe, cóbrale sólo lo que falta. Ciérralo «Devuelto» con la referencia o «Explicado»'
const CAUSA_PAGADO_DESPUES =
  'El anticipo se pagó después de abrir la cuenta (se ligó antes del pago, o el aviso del pago llegó tras la llegada): la cuenta nunca lo trajo'
/** La franja de la holgura: la fecha del pago es ANTERIOR a la cuenta, así que no se afirma el orden (c3 #2). */
const CAUSA_PAGADO_CASI_A_LA_VEZ =
  'El anticipo quedó pagado minutos antes de nacer la cuenta y la cuenta no lo trae: el pago y la cuenta se cruzaron, o la cuenta se abrió sin aplicar el anticipo'
const CAUSA_UNIDA = 'La cuenta de su llegada se juntó con ésta'
const CAUSA_DESHECHA =
  'Se deshizo la llegada (su anticipo se anuló) y la cuenta volvió a abrirse con un cobro posterior: ya no trae el anticipo'

export async function abrirCasosDeAnticiposSinAplicar(): Promise<number> {
  return prisma.$transaction(
    async db => {
      await db.$executeRawUnsafe(`SET LOCAL statement_timeout = ${LIMITE_DE_ANTICIPOS_SIN_APLICAR_MS}`)
      return abrirCasosDeAnticiposSinAplicarEn(db)
    },
    { timeout: LIMITE_DE_ANTICIPOS_SIN_APLICAR_MS + 5_000, maxWait: 10_000 },
  )
}

export async function abrirCasosDeAnticiposSinAplicarEn(db: Pick<Prisma.TransactionClient, '$queryRawUnsafe' | 'moneyAnomaly'>) {
  // `"Order"` va sin alias para reusar la suma neta del anticipo del Resumen de ventas tal cual. El filtro de cuenta viva repite el
  // predicado de las vivas del índice parcial `Order_reservationId_alive_or_merged_key`; la ventana va por `Order_createdAt_idx`. «Pagado en caja» suma los
  // cobros netos sin «Pagado en línea» (`paidAmount` puede seguir contando un anticipo ya anulado).
  const filas = await db.$queryRawUnsafe<
    Array<{
      order_id: string
      cuenta_id: string
      unida: boolean
      venue_id: string
      folio: string
      estado: string
      total: string
      pagado: string
      cuenta_abierta: Date
      reservation_id: string
      codigo: string
      deposito: string
      deposito_pagado: Date | null
      monto: string
      deshecha: boolean
    }>
  >(
    `SELECT "Order".id AS order_id, ${DONDE_SE_COBRA('id')} AS cuenta_id, destino.id IS NOT NULL AS unida, "Order"."venueId" AS venue_id,
            ${DONDE_SE_COBRA('orderNumber')} AS folio, ${DONDE_SE_COBRA('status')}::text AS estado,
            ${DONDE_SE_COBRA('total')}::text AS total, "Order"."createdAt" AS cuenta_abierta,
            (SELECT COALESCE(SUM(p.amount), 0) FROM "Payment" p
             WHERE p."orderId" = ${DONDE_SE_COBRA('id')} AND p.status = 'COMPLETED' AND ${sqlPaymentIsNotReservationPrepayment('p').sql})::numeric(12, 2)::text AS pagado,
            res.id AS reservation_id, res."confirmationCode" AS codigo, res."depositAmount"::text AS deposito,
            res."depositPaidAt" AS deposito_pagado, LEAST(res."depositAmount", ${DONDE_SE_COBRA('total')})::numeric(12, 2)::text AS monto,
            ${DESHECHA} AS deshecha
     FROM "Order"
     JOIN "Reservation" res ON res.id = "Order"."reservationId"
     ${LATERAL_DEL_DESTINO}
     ${SQL_LATERAL_DEL_ANTICIPO}
     WHERE "Order"."reservationId" IS NOT NULL AND ${VIVA}
       AND "Order"."createdAt" >= (now() AT TIME ZONE 'utc') - make_interval(days => $1::int)
       AND ${DONDE_SE_COBRA('total')} > 0
       AND res."venueId" = "Order"."venueId"
       AND res."depositStatus" = 'PAID' AND res."refundStatus" IS NULL AND res."depositAmount" > 0
       AND COALESCE(anticipo.aplicado, 0) = 0
       AND (res."depositPaidAt" > "Order"."createdAt" - make_interval(mins => ${HOLGURA_DEL_PAGO_MIN}) OR ${DESHECHA})
       AND NOT EXISTS (SELECT 1 FROM "MoneyAnomaly" m WHERE m."stripeEventId" = $3 || "Order".id AND m.category = $4)
     ORDER BY "Order"."createdAt", "Order".id
     LIMIT ${ANTICIPOS_POR_CORRIDA}
     -- hz:0e9fdf20:D5: como en depositosRechazados.ts: la que alguien está cambiando se ve en la siguiente corrida.
     FOR NO KEY UPDATE OF res SKIP LOCKED`,
    DIAS_DE_ANTICIPOS_SIN_APLICAR,
    PREFIJO_DEL_DESHACER_DEL_ANTICIPO,
    llaveDeAnticipoSinAplicar(''),
    CATEGORIA_ANTICIPO_SIN_APLICAR,
  )
  return abrirCasos(
    db,
    filas.map((r): CasoNuevo => {
      const pagado = r.deposito_pagado === null ? null : new Date(r.deposito_pagado).getTime()
      const abierta = new Date(r.cuenta_abierta).getTime()
      const porLaFecha =
        pagado === null || pagado <= abierta - HOLGURA_DEL_PAGO_MIN * 60_000
          ? null
          : pagado > abierta
            ? CAUSA_PAGADO_DESPUES
            : CAUSA_PAGADO_CASI_A_LA_VEZ
      const causa = [r.unida ? CAUSA_UNIDA : null, r.deshecha ? CAUSA_DESHECHA : null, porLaFecha].filter(Boolean).join(' · ')
      return {
        category: CATEGORIA_ANTICIPO_SIN_APLICAR,
        key: llaveDeAnticipoSinAplicar(r.order_id),
        venueId: r.venue_id,
        amount: r.monto,
        reservationId: r.reservation_id,
        expectedState: {
          venueId: r.venue_id,
          orderId: r.cuenta_id,
          orderNumber: r.folio,
          reservationId: r.reservation_id,
          confirmationCode: r.codigo,
          anticipoAplicado: r.monto,
          motivo: MOTIVO,
        },
        observedState: {
          folio: r.folio,
          estado: r.estado,
          total: r.total,
          deposito: r.deposito,
          pagadoEnCaja: r.pagado,
          anticipoAplicado: '0.00',
          cuentaAbierta: new Date(r.cuenta_abierta).toISOString(),
          depositoPagado: r.deposito_pagado ? new Date(r.deposito_pagado).toISOString() : null,
          causa,
        },
      }
    }),
  )
}
