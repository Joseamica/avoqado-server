import { Prisma } from '@prisma/client'
import { abrirCasos, type CasoNuevo } from './abrirCasos'
import { CATEGORIA_COBRO_EN_CANCELADA } from '../payments/cobroDelDeposito'
import { CATEGORIA_DEVOLUCION_TARDA } from '../payments/devolucionDelDeposito'

/**
 * Bandeja de casos de dinero, fase 2 (hz:cf0cb7d8:D5 y D4): dos detectores de la corrida de 6 h que leen un dato ya guardado, así que
 * una caída nunca pierde el caso. Cada uno abre como mucho `TOPE` por corrida (lo que no cabe entra en la siguiente) y una llave
 * que ya existe, abierta o cerrada, nunca se repite ni se reabre.
 */
type Db = Pick<Prisma.TransactionClient, '$queryRawUnsafe' | 'moneyAnomaly'>

const TOPE = 500

export const CATEGORIA_DEVOLUCION_RECHAZADA = 'DEPOSIT_REFUND_FAILED'
export const llaveDeDevolucionRechazada = (reservationId: string) => `deposito-devolucion-fallida:${reservationId}`

/**
 * D5: Stripe rechazó para siempre la devolución del depósito (un rechazo no se reintenta) y el dinero sigue sin regresar. El caso
 * sigue abierto hasta que una persona lo cierra («Devuelto» con su referencia, o «Explicado»).
 * No abre otro si ese mismo depósito ya tiene su caso: el de «cobro sobre reserva cancelada» o el «está tardando» (rechazo después
 * del intento 8), ABIERTO, o cerrado «Devuelto» (alguien ya lo devolvió, con su referencia). Uno cerrado «Explicado» no cubre: pudo
 * cerrarse antes del rechazo («va en camino») y el dinero no regresó (Codex r1 #1); tampoco el cierre viejo sin tipo (el código
 * anterior cerraba el «está tardando» solo al fallar). Lo peor que pasa así es un caso de más, que se cierra «Explicado».
 * Desde el piso de los detectores de la bandeja (9-nov).
 */
export async function abrirCasosDeDepositosRechazados(db: Db): Promise<number> {
  const filas = await db.$queryRawUnsafe<
    Array<{ id: string; venueId: string; codigo: string; monto: Prisma.Decimal | null; motivo: string | null; ref: string | null }>
  >(
    `SELECT r.id, r."venueId", r."confirmationCode" AS codigo, r."depositAmount" AS monto, r."refundFailedReason" AS motivo,
            r."refundProcessorRef" AS ref
     FROM "Reservation" r
     WHERE r."refundStatus" = 'FAILED' AND r."depositStatus" = 'PAID'
       AND r."refundRequestedAt" >= TIMESTAMP '2026-11-09 00:00:00'
       AND NOT EXISTS (
         SELECT 1 FROM "MoneyAnomaly" m
         WHERE m."reservationId" = r.id
           AND (
             (m.category = $1 AND m."stripeEventId" = $2 || r.id)
             OR (m.category IN ($3, $4)
                 AND (m."resolvedAt" IS NULL OR m."resolutionKind" = 'DEVUELTO'))
           )
       )
     ORDER BY r."refundRequestedAt", r.id
     LIMIT ${TOPE}`,
    CATEGORIA_DEVOLUCION_RECHAZADA,
    llaveDeDevolucionRechazada(''),
    CATEGORIA_COBRO_EN_CANCELADA,
    CATEGORIA_DEVOLUCION_TARDA,
  )
  return abrirCasos(
    db,
    filas.map(
      (r): CasoNuevo => ({
        category: CATEGORIA_DEVOLUCION_RECHAZADA,
        key: llaveDeDevolucionRechazada(r.id),
        venueId: r.venueId,
        amount: r.monto,
        reservationId: r.id,
        expectedState: { venueId: r.venueId, confirmationCode: r.codigo, refundStatus: 'SUCCEEDED' },
        observedState: { refundStatus: 'FAILED', motivo: r.motivo, refundProcessorRef: r.ref },
      }),
    ),
  )
}

export const CATEGORIA_COBRO_EN_SUCURSAL_SIN_VENTAS = 'CAPTURED_PAYMENT_IN_SALES_DISABLED_VENUE'
export const llaveDeCobroEnSucursalSinVentas = (paymentId: string) => `sucursal-sin-ventas:${paymentId}`

/**
 * D4: un procesador ya cobró y el cobro se guardó en una sucursal que en ese momento tenía las ventas apagadas. La marca la deja el
 * disparador de `Payment` en la misma sentencia (migración 20261210120000), así que el caso nace aunque el dueño prenda las ventas
 * antes de esta corrida. Monto = cobro + propina (lo que cobró el procesador).
 */
export async function abrirCasosDeCobrosEnSucursalSinVentas(db: Db): Promise<number> {
  const filas = await db.$queryRawUnsafe<
    Array<{ paymentId: string; venueId: string; orderId: string; method: string; monto: Prisma.Decimal; marcadoEn: Date }>
  >(
    `SELECT p.id AS "paymentId", p."venueId", p."orderId", p.method::text AS method, p.amount + p."tipAmount" AS monto,
            c."createdAt" AS "marcadoEn"
     FROM "CapturedPaymentInSalesDisabledVenue" c
     JOIN "Payment" p ON p.id = c."paymentId"
     WHERE NOT EXISTS (
       SELECT 1 FROM "MoneyAnomaly" m WHERE m."stripeEventId" = $1 || c."paymentId" AND m.category = $2
     )
     ORDER BY c."createdAt", c."paymentId"
     LIMIT ${TOPE}`,
    llaveDeCobroEnSucursalSinVentas(''),
    CATEGORIA_COBRO_EN_SUCURSAL_SIN_VENTAS,
  )
  return abrirCasos(
    db,
    filas.map(
      (p): CasoNuevo => ({
        category: CATEGORIA_COBRO_EN_SUCURSAL_SIN_VENTAS,
        key: llaveDeCobroEnSucursalSinVentas(p.paymentId),
        venueId: p.venueId,
        amount: p.monto,
        expectedState: {
          venueId: p.venueId,
          paymentId: p.paymentId,
          orderId: p.orderId,
          motivo: 'Un procesador cobró en una sucursal con las ventas apagadas: revisar si se devuelve o se explica',
        },
        observedState: { salesEnabled: false, method: p.method, marcadoEn: p.marcadoEn.toISOString() },
      }),
    ),
  )
}
