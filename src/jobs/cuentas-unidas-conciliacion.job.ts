import logger from '../config/logger'
import { runInJobContext } from '../observability/jobContext'
import prisma from '../utils/prismaClient'
import { retry, shouldRetryDbConnectionError } from '../utils/retry'
import { utcTs } from '../utils/sqlDates'

/**
 * hz:e9a77248:D5 (Codex r1 #1): la marca `Order.mergedIntoOrderId` de las cuentas UNIDAS que el SERVIDOR viejo aplicó durante el
 * despliegue. El relleno de la migración (`…_order_cuenta_unida_relleno`) corre ANTES de que arranque esta versión; una unión que
 * la versión anterior aplica en ese rato queda sin marca y seguiría contando como cancelada. Una sola pasada, unos minutos después
 * de arrancar, con el MISMO UPDATE del relleno acotado a la bitácora de las últimas 24 h (índice de `ActivityLog.createdAt`).
 */
export const ESPERA_TRAS_ARRANCAR_MS = 15 * 60_000
const VENTANA_MS = 24 * 60 * 60_000

/** El UPDATE del relleno, sobre las bitácoras `ORDERS_MERGED` desde `desde`. Idempotente: no pisa marcas. Devuelve cuántas marcó. */
export async function marcarCuentasUnidasDesde(desde: Date): Promise<number> {
  return prisma.$executeRaw`
    WITH "unionesDeLaBitacora" AS (
      SELECT a."data" ->> 'sourceOrderId' AS "origenId", a."venueId", min(a."entityId") AS "destinoId"
      FROM "ActivityLog" a
      WHERE a."createdAt" >= ${utcTs(desde)}
        AND a."action" = 'ORDERS_MERGED'
        AND a."entity" = 'Order'
        AND a."entityId" IS NOT NULL
        AND a."venueId" IS NOT NULL
      GROUP BY 1, 2
      HAVING count(DISTINCT a."entityId") = 1
    )
    UPDATE "Order" o
    SET "mergedIntoOrderId" = u."destinoId"
    FROM "unionesDeLaBitacora" u
    WHERE o."id" = u."origenId"
      AND o."venueId" = u."venueId"
      AND o."status" = 'CANCELLED'
      AND o."mergedIntoOrderId" IS NULL
      AND u."destinoId" <> o."id"
  `
}

/** Nunca lanza: lo que falle queda en el log (la unida seguiría en «Cancelados», como antes de D5). */
export async function conciliarCuentasUnidasRecientes(): Promise<void> {
  try {
    // El UPDATE no pisa marcas: repetirlo tras un corte de conexión es seguro.
    const marcadas = await retry(() => marcarCuentasUnidasDesde(new Date(Date.now() - VENTANA_MS)), {
      retries: 2,
      initialDelay: 1500,
      shouldRetry: shouldRetryDbConnectionError,
      context: 'cuentas-unidas-conciliacion.update',
    })
    if (marcadas > 0) logger.info(`[cuentas-unidas] ${marcadas} cuenta(s) unida(s) del despliegue quedaron marcadas`)
  } catch (error) {
    logger.error('[cuentas-unidas] no se pudo conciliar la marca de las cuentas unidas recientes', error)
  }
}

// ponytail: una sola pasada por arranque cubre la ventana del despliegue (uniones del SERVIDOR viejo después del relleno). Se puede
// quitar en cuanto esta versión ya esté en producción; si algún día se necesitara siempre, pasarla a un job con scheduleJob.
export function programarConciliacionDeCuentasUnidas(): NodeJS.Timeout {
  const temporizador = setTimeout(() => {
    void runInJobContext('cuentas-unidas-conciliacion', conciliarCuentasUnidasRecientes)
  }, ESPERA_TRAS_ARRANCAR_MS)
  temporizador.unref()
  return temporizador
}
