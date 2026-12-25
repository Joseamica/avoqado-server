import type { Prisma } from '@prisma/client'
import { ventanaAlLlegar } from '../hours'
import type { AcceptingState, OnlineOrderingConfig } from '../types'
import { estadoDeCajas } from './cajaSignal.service'

/** Por qué la configuración o el estado de la tienda no dejan «al llegar» (ni la tarjeta con la caja apagada): ver `salidaDeAdmision`. */
export type SalidaDeAdmision = 'APAGADO' | 'NO_NADIE' | 'SIN_PAGO_EN_CAJA' | 'PAUSA' | 'ESTADO'

export type AdmisionAlLlegar =
  | { permitido: true; valeHasta: Date; abrimos: Date | null }
  | { permitido: false; motivo: SalidaDeAdmision | 'SIN_CAJA_CAPAZ' | 'SIN_VENTANA' }

/**
 * Las salidas de apagado, «Nadie», pausa y estado, en un solo lugar: las leen igual `admisionAlLlegar` (pedir «al llegar») y
 * `tarjetaAlLlegar` (hz:be9ff982:D1, pagar con tarjeta al pedir con la caja apagada). `null` = ninguna salida.
 * Ofrecer exige `OFFLINE/NO_DEVICE` o `CLOSED/OUTSIDE_HOURS` (también R56). Con `alCrear`, un «al llegar» que la clienta ya vio entra
 * también con `OPEN` o `PAUSED/TOO_BUSY` (Codex r11 R9-01: volvió una caja, o «Mi equipo» dejó pedidos por aceptar). `conAbierta`
 * (sólo la tarjeta, decisión 9) deja pasar también `OPEN` al ofrecer: la regla de la tarjeta decide después si la de AHORA ya se ofrece.
 * El apagado y la pausa de verdad (a mano, con hora o sola) se leen de los ajustes, no del código de estado: así nunca se confunden con `TOO_BUSY`.
 */
export function salidaDeAdmision(
  state: AcceptingState,
  now: Date,
  opts?: { alCrear?: boolean; conAbierta?: boolean },
): SalidaDeAdmision | null {
  const c = state.config
  if (!c.prepareOnArrival) return 'APAGADO'
  if (c.requiresAcceptance !== false) return 'NO_NADIE'
  if (!c.acceptsPayAtPickup) return 'SIN_PAGO_EN_CAJA'
  if (!c.enabled) return 'ESTADO'
  if (c.manualPause || (c.pausedUntil && new Date(c.pausedUntil) > now) || state.autoPausedAt) return 'PAUSA'
  const ofrece =
    (state.status === 'OFFLINE' && state.reason === 'NO_DEVICE') ||
    (state.status === 'CLOSED' && state.reason === 'OUTSIDE_HOURS') ||
    (opts?.conAbierta === true && state.status === 'OPEN')
  const yaVisto = opts?.alCrear === true && (state.status === 'OPEN' || (state.status === 'PAUSED' && state.reason === 'TOO_BUSY'))
  return ofrece || yaVisto ? null : 'ESTADO'
}

/**
 * Pedir sin caja prendida (§3.2): ¿se puede guardar un pedido «al llegar»? Un solo lugar para `/info` (ofrecer) y la creación (admitir).
 * Las salidas de apagado, «Nadie», pausa y estado son las de `salidaDeAdmision`.
 */
export async function admisionAlLlegar(
  state: AcceptingState,
  venueId: string,
  timezone: string,
  now: Date,
  db?: Prisma.TransactionClient,
  opts?: { alCrear?: boolean },
): Promise<AdmisionAlLlegar> {
  const salida = salidaDeAdmision(state, now, opts)
  if (salida) return { permitido: false, motivo: salida }
  if (!(await estadoDeCajas(venueId, now, db)).hayCapaz) return { permitido: false, motivo: 'SIN_CAJA_CAPAZ' }
  const ventana = ventanaAlLlegar(state.config.hours, now, timezone)
  return ventana ? { permitido: true, ...ventana } : { permitido: false, motivo: 'SIN_VENTANA' }
}

/**
 * El estado de la tienda con el que se decide un «al llegar» AL ESCRIBIRLO, con los ajustes releídos bajo los candados. Sin
 * `getAcceptingStatus`: usa el cliente global y la pausa sola, y éste es un cuerpo reintentable (S5b). Con `alCrear` sólo frenan el apagado
 * y la pausa de verdad, que se leen de la fila releída; caja, horario y saturación no cuentan (Codex r11 R9-01).
 */
export function estadoAlEscribir(alCotizar: AcceptingState, config: OnlineOrderingConfig, ahora: Date): AcceptingState {
  if (!config.enabled) return { status: 'DISABLED', reason: 'NOT_ENABLED', config }
  const pausada = config.manualPause || (!!config.pausedUntil && new Date(config.pausedUntil) > ahora)
  return pausada ? { status: 'PAUSED', reason: 'MANUAL_PAUSE', config } : { ...alCotizar, config }
}

/** ¿La ventana de hoy es la que vio la clienta? Sin `valeHastaVisto`, no. */
export const mismaVentana = (
  hoy: { valeHasta: Date; abrimos: Date | null },
  visto: { abrimosVisto?: string | null; valeHastaVisto?: string },
): boolean =>
  hoy.valeHasta.getTime() === Date.parse(visto.valeHastaVisto ?? '') &&
  (hoy.abrimos?.getTime() ?? null) === (visto.abrimosVisto ? Date.parse(visto.abrimosVisto) : null)
