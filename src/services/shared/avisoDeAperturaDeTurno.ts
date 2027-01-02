import logger from '@/config/logger'
import socketManager from '@/communication/sockets'
import { AUTO_CLOSED_BY_NAME } from './cashDrawerAutoClose'

interface AperturaPorAvisar {
  /** El turno que se creó; sin él (sólo se ligó al que ya estaba) no se anuncia una apertura. */
  abierto?: { shiftId: string; staffId: string; staffName: string; startTime: Date }
  /** El turno de un día anterior que se cerró solo al abrir, sin conteo. `staffId` es quien lo abrió: nadie lo cerró. */
  relevado?: { shiftId: string; staffId: string; startTime: Date; endTime: Date }
}

/**
 * hz:6ce9b604:D2: «Turno abierto» y «Turno cerrado» en vivo en el panel, venga la apertura de la terminal o del POS. Va aquí, y no en
 * cada ruta, porque toda apertura pasa por `abrirTurnoDeCaja`: el aviso vivía sólo en la de la TPV y las demás se quedaban calladas.
 *
 * Se llama DESPUÉS del commit y nunca lanza: la caja ya quedó abierta. El aviso no lleva importes (`ShiftEventPayload`).
 */
export function avisarAperturaDeTurno(venueId: string, { abierto, relevado }: AperturaPorAvisar): void {
  try {
    const broadcasting = socketManager.getBroadcastingService()
    if (!broadcasting) return
    if (relevado) {
      broadcasting.broadcastShiftEvent(venueId, 'closed', {
        shiftId: relevado.shiftId,
        staffId: relevado.staffId,
        staffName: AUTO_CLOSED_BY_NAME,
        status: 'CLOSED',
        startTime: relevado.startTime.toISOString(),
        endTime: relevado.endTime.toISOString(),
        venueId,
      })
    }
    if (abierto) {
      broadcasting.broadcastShiftEvent(venueId, 'opened', {
        shiftId: abierto.shiftId,
        staffId: abierto.staffId,
        staffName: abierto.staffName,
        status: 'OPEN',
        startTime: abierto.startTime.toISOString(),
        venueId,
      })
    }
  } catch (error) {
    logger.warn('[TURNO DE CAJA] No se pudo avisar en vivo la apertura del turno', { venueId, error })
  }
}
