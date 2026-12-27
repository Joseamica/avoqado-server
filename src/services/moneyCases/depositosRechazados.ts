import { Prisma } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import { abrirCasos, type CasoNuevo } from './abrirCasos'
import { CATEGORIA_COBRO_EN_CANCELADA } from '../payments/cobroDelDeposito'
import { CATEGORIA_DEVOLUCION_TARDA } from '../payments/devolucionDelDeposito'

/**
 * Bandeja de casos de dinero (hz:cf0cb7d8:D5): Stripe rechazó para siempre la devolución del depósito de una reserva (un rechazo
 * no se reintenta) y el dinero sigue sin regresar. Hoy el dueño ve «No se pudo devolver» en la ficha; aquí nace su caso, que sigue
 * abierto hasta que una persona lo cierra («Devuelto» con su referencia, o «Explicado»). Lee un dato ya guardado (la reserva), así
 * que una caída nunca pierde el caso, y cubre a todo escritor del rechazo, también al servidor anterior durante una publicación.
 *
 * No abre otro si ese mismo depósito ya tiene su caso: el de «cobro sobre reserva cancelada» o el «está tardando» (rechazo después
 * del intento 8), ABIERTO, o cerrado «Devuelto» (alguien ya lo devolvió). Uno cerrado «Explicado» no cubre: pudo cerrarse antes del
 * rechazo («va en camino») y el dinero no regresó (Codex r1 #1); tampoco el cierre viejo sin tipo (el código anterior cerraba el
 * «está tardando» solo al fallar). Lo peor que pasa así es un caso de más, que se cierra «Explicado». Su propia llave, abierta o
 * cerrada, nunca se repite ni se reabre. Desde el piso de los detectores de la bandeja (9-nov).
 *
 * Un caso pide CONFIRMAR en Stripe antes de devolver por otra vía (Codex r3 #1): la versión anterior del servidor (hasta su
 * publicación del 7-dic, 20:42 CDMX) marcaba «No se pudo devolver» ante CUALQUIER error, también uno pasajero o un fallo al guardar
 * una devolución que Stripe sí hizo. Esos casos lo dicen en su evidencia (`codigoAnterior`).
 */
export const CATEGORIA_DEVOLUCION_RECHAZADA = 'DEPOSIT_REFUND_FAILED'
export const llaveDeDevolucionRechazada = (reservationId: string) => `deposito-devolucion-fallida:${reservationId}`

/** Desde aquí (UTC) el rechazo lo escribe el código de hoy, que sólo marca FAILED ante un «no» definitivo de Stripe. */
const ESCRITOR_NUEVO_DESDE = '2026-12-08 03:00:00'

/** Tope por corrida: lo que no cabe entra en la siguiente (cada 6 h). */
export const DEPOSITOS_POR_CORRIDA = 500

/** Tope de su consulta: corre en su propia transacción corta, aparte del paso de casos (Codex r2 #4), como las tarjetas tardías. */
export const LIMITE_DE_DEPOSITOS_RECHAZADOS_MS = 20_000

export async function abrirCasosDeDepositosRechazados(): Promise<number> {
  return prisma.$transaction(
    async db => {
      await db.$executeRawUnsafe(`SET LOCAL statement_timeout = ${LIMITE_DE_DEPOSITOS_RECHAZADOS_MS}`)
      return abrirCasosDeDepositosRechazadosEn(db)
    },
    { timeout: LIMITE_DE_DEPOSITOS_RECHAZADOS_MS + 5_000, maxWait: 10_000 },
  )
}

export async function abrirCasosDeDepositosRechazadosEn(db: Pick<Prisma.TransactionClient, '$queryRawUnsafe' | 'moneyAnomaly'>) {
  const filas = await db.$queryRawUnsafe<
    Array<{
      id: string
      venueId: string
      codigo: string
      monto: Prisma.Decimal | null
      motivo: string | null
      ref: string | null
      cobro: string | null
      anterior: boolean
    }>
  >(
    `SELECT r.id, r."venueId", r."confirmationCode" AS codigo, r."depositAmount" AS monto, r."refundFailedReason" AS motivo,
            r."refundProcessorRef" AS ref, r."depositProcessorRef" AS cobro,
            r."refundRequestedAt" < TIMESTAMP '${ESCRITOR_NUEVO_DESDE}' AS anterior
     FROM "Reservation" r
     WHERE r."refundStatus" = 'FAILED' AND r."depositStatus" = 'PAID'
       AND r."refundRequestedAt" >= TIMESTAMP '2026-11-09 00:00:00'
       AND NOT EXISTS (
         SELECT 1 FROM "MoneyAnomaly" m
         WHERE m."reservationId" = r.id
           AND (
             (m.category = $1 AND m."stripeEventId" = $2 || r.id)
             OR (m.category IN ($3, $4) AND (m."resolvedAt" IS NULL OR m."resolutionKind" = 'DEVUELTO'))
             -- El reclamo al banco que ganó el negocio ya abrió su caso por esta misma devolución (reclamoDeCita.ts).
             OR (m."stripeEventId" LIKE 'reclamo-ganado:%' AND m."observedState"->>'devolucion' = 'FAILED')
           )
       )
     ORDER BY r."refundRequestedAt", r.id
     LIMIT ${DEPOSITOS_POR_CORRIDA}
     -- hz:0e9fdf20:D5: la que alguien está cambiando se ve en la siguiente corrida; si no, el caso nacería con el dinero ya retirado.
     FOR NO KEY UPDATE OF r SKIP LOCKED`,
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
        expectedState: {
          venueId: r.venueId,
          confirmationCode: r.codigo,
          refundStatus: 'SUCCEEDED',
          motivo: 'Stripe no devolvió el depósito: confírmalo en Stripe con su cobro y devuélvelo por otra vía, o explica por qué no',
        },
        observedState: {
          refundStatus: 'FAILED',
          motivo: r.motivo,
          depositProcessorRef: r.cobro,
          refundProcessorRef: r.ref,
          ...(r.anterior
            ? {
                codigoAnterior:
                  'Lo marcó la versión anterior, que decía «No se pudo devolver» ante cualquier error: puede que Stripe sí lo haya devuelto',
              }
            : {}),
        },
      }),
    ),
  )
}
