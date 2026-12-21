import type { Prisma } from '@prisma/client'
import { cardOnlineAvailable, findCardMerchant } from '../card/merchant'
import { ventanaAlLlegar } from '../hours'
import { buildVenueContact } from '../settings.service'
import type { AcceptingState } from '../types'
import { salidaDeAdmision, type SalidaDeAdmision } from './admision'
import { hayCajaCapazDePagados } from './cajaSignal.service'

export type TarjetaAlLlegar =
  | { permitido: true; valeHasta: Date; abrimos: Date | null }
  | {
      permitido: false
      motivo: SalidaDeAdmision | 'TARJETA_DE_AHORA' | 'SIN_VENTANA' | 'SIN_CONTACTO' | 'SIN_CAJA_CAPAZ' | 'SIN_COMERCIO'
    }

/**
 * hz:be9ff982:D1: ¿se ofrece pagar con tarjeta AL PEDIR con la caja apagada (la clienta paga ya y el pedido espera, pagado, hasta que la
 * caja toque «Ya llegó»)? Una sola regla para `/info` (ofrecer), el borrador y su revisión en la transacción (`alCrear`).
 * Primero lo barato, de los ajustes y del estado (la casilla, «Nadie», pedir con la caja apagada, la tarjeta de «Nadie», pausa y estado: las
 * salidas de `salidaDeAdmision`, las MISMAS de `admisionAlLlegar`); luego la base y el proveedor. El primero que falla da el `motivo`:
 *   APAGADO · NO_NADIE · SIN_PAGO_EN_CAJA · PAUSA · ESTADO · TARJETA_DE_AHORA · SIN_VENTANA · SIN_CONTACTO (la clienta lo necesita para pedir
 *   su devolución) · SIN_CAJA_CAPAZ (`hayCajaCapazDePagados`) · SIN_COMERCIO (un Stripe que hoy cobre).
 * Decisión 9: con la tienda `OPEN` se ofrece cuando la tarjeta de AHORA no (`cardOnlineAvailable`: sin sondeo rápido en 90 s o sin comercio);
 * si ya se ofrece, la clienta paga como siempre (`TARJETA_DE_AHORA`). Decisión 10: la ventana es la de la fase 1 (`ventanaAlLlegar`: el
 * cierre de ese día, 60 min útiles mínimo, 48 h máximo; dentro de horario con menos de 60 min, la siguiente apertura y su cierre).
 * Con `alCrear` (la clienta ya vio la oferta) también valen `OPEN` y `PAUSED/TOO_BUSY` y no se vuelve a preguntar por la tarjeta de ahora:
 * si la caja despierta mientras ella paga, el pedido sigue siendo «al llegar». Todo se lee con `db` (el `tx` de quien llama).
 */
export async function tarjetaAlLlegar(
  state: AcceptingState,
  venueId: string,
  timezone: string,
  now: Date,
  db: Prisma.TransactionClient,
  opts?: { alCrear?: boolean },
): Promise<TarjetaAlLlegar> {
  const c = state.config
  const no = (motivo: Extract<TarjetaAlLlegar, { permitido: false }>['motivo']): TarjetaAlLlegar => ({ permitido: false, motivo })
  if (!c.cardAlLlegar || !c.cardOnlineNadie) return no('APAGADO')
  const salida = salidaDeAdmision(state, now, { ...opts, conAbierta: true })
  if (salida) return no(salida)
  if (state.status === 'OPEN' && opts?.alCrear !== true && (await cardOnlineAvailable(c, db, venueId))) return no('TARJETA_DE_AHORA')
  const ventana = ventanaAlLlegar(c.hours, now, timezone)
  if (!ventana) return no('SIN_VENTANA')
  // El teléfono como lo ve la clienta (`buildVenueContact`): vacío o en blanco es «no hay».
  const negocio = await db.venue.findUnique({ where: { id: venueId }, select: { phone: true } })
  if (!buildVenueContact(negocio ?? {}).phone) return no('SIN_CONTACTO')
  if (!(await hayCajaCapazDePagados(venueId, now, db))) return no('SIN_CAJA_CAPAZ')
  if (!(await findCardMerchant(db, venueId))) return no('SIN_COMERCIO')
  return { permitido: true, ...ventana }
}
