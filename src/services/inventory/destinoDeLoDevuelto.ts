import { BatchStatus } from '@prisma/client'

/**
 * Adónde va lo que regresa a un lote (hz:a66e7173:D2). Lo comparten la cancelación de una venta y
 * la recepción de un traslado:
 *   · A_LA_VENTA: el lote estaba ACTIVE o DEPLETED y su fecha no ha pasado; revive como siempre.
 *   · SE_QUEDA_FUERA: RETENIDO o CADUCADO; las piezas se quedan con él, fuera del disponible.
 *   · CADUCA_AHORA: estaba AGOTADO y su fecha ya pasó. Revivirlo vendería producto caducado, y el
 *     cron de caducidad no lo vería nunca (sólo mira lotes ACTIVE): queda CADUCADO con lo devuelto.
 * Un lote ACTIVE con la fecha vencida sí revive: el cron lo caduca entero en su siguiente vuelta.
 * La recepción sólo aparta SE_QUEDA_FUERA: lo demás paga primero lo vendido sin existencia, y lo que llegó vencido lo da de baja ella
 * misma al terminar (hz:nube0000:na8087e3).
 */
export function destinoDeLoDevuelto(
  lote: { status: BatchStatus; expirationDate: Date | null },
  ahora: Date = new Date(),
): 'A_LA_VENTA' | 'SE_QUEDA_FUERA' | 'CADUCA_AHORA' {
  if (lote.status === BatchStatus.QUARANTINED || lote.status === BatchStatus.EXPIRED) return 'SE_QUEDA_FUERA'
  if (lote.status === BatchStatus.DEPLETED && lote.expirationDate && lote.expirationDate <= ahora) return 'CADUCA_AHORA'
  return 'A_LA_VENTA'
}
