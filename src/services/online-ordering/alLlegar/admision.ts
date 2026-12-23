import type { Prisma } from '@prisma/client'
import { ventanaAlLlegar } from '../hours'
import type { AcceptingState } from '../types'
import { estadoDeCajas } from './cajaSignal.service'

export type AdmisionAlLlegar =
  | { permitido: true; valeHasta: Date; abrimos: Date | null }
  | {
      permitido: false
      motivo: 'APAGADO' | 'NO_NADIE' | 'SIN_PAGO_EN_CAJA' | 'PAUSA' | 'ESTADO' | 'SIN_CAJA_CAPAZ' | 'SIN_VENTANA'
    }

/**
 * Pedir sin caja prendida (§3.2): ¿se puede guardar un pedido «al llegar»? Un solo lugar para `/info` (ofrecer) y la creación (admitir).
 * Ofrecer exige `OFFLINE/NO_DEVICE` o `CLOSED/OUTSIDE_HOURS` (también R56). Con `alCrear`, un «al llegar» que la clienta ya vio entra
 * también con `OPEN` o `PAUSED/TOO_BUSY` (Codex r11 R9-01: volvió una caja, o «Mi equipo» dejó pedidos por aceptar). El apagado y la
 * pausa de verdad (a mano, con hora o sola) se leen de los ajustes, no del código de estado: así nunca se confunden con `TOO_BUSY`.
 */
export async function admisionAlLlegar(
  state: AcceptingState,
  venueId: string,
  timezone: string,
  now: Date,
  db?: Prisma.TransactionClient,
  opts?: { alCrear?: boolean },
): Promise<AdmisionAlLlegar> {
  const c = state.config
  const no = (motivo: Extract<AdmisionAlLlegar, { permitido: false }>['motivo']): AdmisionAlLlegar => ({ permitido: false, motivo })
  if (!c.prepareOnArrival) return no('APAGADO')
  if (c.requiresAcceptance !== false) return no('NO_NADIE')
  if (!c.acceptsPayAtPickup) return no('SIN_PAGO_EN_CAJA')
  if (!c.enabled) return no('ESTADO')
  if (c.manualPause || (c.pausedUntil && new Date(c.pausedUntil) > now) || state.autoPausedAt) return no('PAUSA')
  const ofrece =
    (state.status === 'OFFLINE' && state.reason === 'NO_DEVICE') || (state.status === 'CLOSED' && state.reason === 'OUTSIDE_HOURS')
  const yaVisto = opts?.alCrear === true && (state.status === 'OPEN' || (state.status === 'PAUSED' && state.reason === 'TOO_BUSY'))
  if (!ofrece && !yaVisto) return no('ESTADO')
  if (!(await estadoDeCajas(venueId, now, db)).hayCapaz) return no('SIN_CAJA_CAPAZ')
  const ventana = ventanaAlLlegar(c.hours, now, timezone)
  return ventana ? { permitido: true, ...ventana } : no('SIN_VENTANA')
}
