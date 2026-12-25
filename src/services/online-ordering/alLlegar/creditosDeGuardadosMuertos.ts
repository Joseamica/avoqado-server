import logger from '@/config/logger'
import { regresarPaqueteEnTx } from '@/services/credits/paqueteDelPedido'
import { ORDER_LOCK_WAIT_BUDGET } from '@/services/shared/paymentShiftClaim'
import prisma from '@/utils/prismaClient'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { utcTs } from '@/utils/sqlDates'
import type { ReadCandidates, Reloj } from '../types'
import { tomarGuardado } from './tomarGuardado'
import { guardadoVivo } from './vivo'

const POR_PASADA = 50
/** Más atrás ya se intentó decenas de miles de veces. Sin este límite, cada pasada volvía a revisar todos los guardados de la historia. */
const VENTANA_MS = 30 * 24 * 60 * 60_000

/**
 * hz:a5bfc2b4:D1 — un pedido guardado que ya no está vivo y nunca fue cuenta le regresa a la clienta el crédito de su paquete. Al vencido no
 * lo escribe nadie: su crédito sólo regresa aquí. Los cancelados ya lo regresaron al cancelarse; si algún camino lo olvidara, también sale
 * aquí, porque se busca por estado y no por evento. Cada uno en su transacción, con los candados de «Ya llegó» y revisado otra vez bajo
 * ellos: o nace la cuenta con su crédito gastado, o regresa. Devuelve cuántos guardados lo recibieron.
 */
export async function regresarDeGuardadosMuertos(reloj: Reloj, readEntry: ReadCandidates): Promise<number> {
  let regresados = 0
  for (const { id, venueId } of await readEntry(() => leerMuertos(reloj()))) {
    try {
      const unidades = await withDeadlockRetry(
        async tx => {
          const g = await tomarGuardado(tx, venueId, id)
          if (!g || g.orderId || guardadoVivo(g, reloj())) return 0
          return regresarPaqueteEnTx(tx, { venueId, guardadoId: g.id, folio: g.folio })
        },
        { etiqueta: 'regresarDeGuardadosMuertos', ...ORDER_LOCK_WAIT_BUDGET },
      )
      if (unidades > 0) regresados += 1
    } catch (error) {
      logger.error('[OnlineOrdering] no se pudo regresar el crédito de un pedido guardado (la pasada sigue)', {
        guardadoId: id,
        venueId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  if (regresados > 0) logger.info('[OnlineOrdering] créditos de paquete regresados de pedidos guardados que murieron', { regresados })
  return regresados
}

/**
 * Los que todavía deben su crédito: `OnlineOrderGuardado_orderId_key` con `…_venueId_status_valeHasta_idx`, y sus movimientos por
 * `CreditTransaction_guardadoId_idx` (medido con 300 mil guardados: ~70 ms). Primero los que acaban de morir: uno que fallara siempre se va
 * quedando atrás y no tapa a los nuevos. Lo de un paquete ya devuelto no cuenta.
 */
const leerMuertos = (ahora: Date) => prisma.$queryRaw<Array<{ id: string; venueId: string }>>`
  SELECT g.id, g."venueId" FROM "OnlineOrderGuardado" g
  WHERE g."orderId" IS NULL
    AND g."valeHasta" > ${utcTs(new Date(ahora.getTime() - VENTANA_MS))}
    AND (g.status <> 'GUARDADO' OR g."valeHasta" <= ${utcTs(ahora)})
    AND EXISTS (
      SELECT 1 FROM "CreditTransaction" t
      JOIN "CreditPackPurchase" p ON p.id = t."creditPackPurchaseId" AND p.status <> 'REFUNDED'
      WHERE t."guardadoId" = g.id AND t.type IN ('REDEEM', 'REFUND')
      GROUP BY t."creditItemBalanceId"
      HAVING SUM(t.quantity) < 0
    )
  ORDER BY g."valeHasta" DESC, g.id DESC
  LIMIT ${POR_PASADA}`
