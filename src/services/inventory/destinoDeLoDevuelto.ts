import { BatchStatus } from '@prisma/client'
import { venueStartOfDay } from '@/utils/datetime'

/**
 * Adónde va lo que regresa a un lote (hz:a66e7173:D2). Lo comparten la cancelación de una venta y
 * la recepción de un traslado:
 *   · A_LA_VENTA: el lote estaba ACTIVE o DEPLETED y su día no ha pasado; revive como siempre.
 *   · SE_QUEDA_FUERA: RETENIDO o CADUCADO; las piezas se quedan con él, fuera del disponible.
 *   · CADUCA_AHORA: estaba AGOTADO y caducó AYER o antes. Revivirlo vendería producto caducado, y el
 *     cron de caducidad no lo vería nunca (sólo mira lotes ACTIVE): queda CADUCADO con lo devuelto.
 * Se compara por DÍA, con el reloj de la madrugada (hora de México): lo que caduca hoy se vende el resto
 * del día, como lo del anaquel (hz:nube0000:na8087e3).
 * Un lote ACTIVE con la fecha vencida sí revive: el cron lo caduca entero en su siguiente vuelta.
 */
export function destinoDeLoDevuelto(lote: {
  status: BatchStatus
  expirationDate: Date | null
}): 'A_LA_VENTA' | 'SE_QUEDA_FUERA' | 'CADUCA_AHORA' {
  if (lote.status === BatchStatus.QUARANTINED || lote.status === BatchStatus.EXPIRED) return 'SE_QUEDA_FUERA'
  if (lote.status === BatchStatus.DEPLETED && lote.expirationDate && lote.expirationDate < venueStartOfDay()) return 'CADUCA_AHORA'
  return 'A_LA_VENTA'
}
