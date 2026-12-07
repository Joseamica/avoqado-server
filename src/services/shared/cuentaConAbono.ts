import { Prisma } from '@prisma/client'

/**
 * D1 «A · como Square» (founder, 7-dic, hz:bfdfe409:D1): una cuenta con un abono no acepta descuentos NUEVOS por ningún camino (TPV,
 * POS, cola sin red, cupón, automáticos). Para descontar tarde, primero se devuelve el pago, como el «Cancelar todos los pagos» de
 * Square. Quitar un descuento sí se deja: sube la cuenta, nunca la deja debajo de lo cobrado. Una sola definición para todos los
 * escritores, para que no vuelvan a contestar distinto.
 *
 * El límite: sólo ve lo que el SERVIDOR ya registró. Un cobro que todavía no llega (efectivo sin red en otro aparato, una tarjeta en
 * curso) se registra completo cuando llega y, si deja la cuenta con sobrepago, avisa al dueño (`avisarSobrepago`).
 */
export const CUENTA_CON_ABONO = 'CUENTA_CON_ABONO'
export const CUENTA_CON_ABONO_SIN_DESCUENTOS =
  'Esta cuenta ya tiene un pago: el descuento se pone antes de cobrar. Para ponerlo ahora, primero devuelve el pago.'
export const CUENTA_CON_ABONO_SIN_CUPONES =
  'Esta cuenta ya tiene un pago: el cupón se pone antes de cobrar. Para ponerlo ahora, primero devuelve el pago.'

/**
 * Un pago parcial con dinero cobrado de verdad (neto de lo devuelto), no sólo `paymentStatus` (Codex r3 #1): devolver TODO el abono deja
 * la cuenta en `PARTIAL` con $0 pagados (`saldoReabiertoAlReembolsar` no toca el estado), y entonces sí se puede descontar. Una cuenta
 * `PENDING` sigue como hoy aunque traiga importe pagado (datos viejos inconsistentes). Se llama con la cuenta leída bajo su candado;
 * `PAID` lo rechaza cada escritor antes, con su texto de siempre.
 */
export const tieneAbono = (order: { paymentStatus: string; paidAmount: Prisma.Decimal | number | string | null }): boolean =>
  order.paymentStatus === 'PARTIAL' && new Prisma.Decimal(order.paidAmount ?? 0).greaterThan(0)

export const DESCUENTO_CON_COBRO_EN_LA_TERMINAL =
  'Hay un cobro con tarjeta en curso en la terminal para esta cuenta: espera a que termine para poner el descuento.'

/**
 * D1 (Codex r3 #3), como el canje de puntos (D39): la terminal admitida cobra el importe que se le mandó; un descuento nuevo mientras
 * cobra dejaría la cuenta debajo de lo que se va a cobrar. Bajo el MISMO candado de la cuenta que la admisión del cobro: o la terminal
 * ve el descuento, o el descuento ve la terminal. Devuelve la fila del cobro que lo impide (null si no hay). Import dinámico: el
 * servicio de terminal no debe cargar en los servicios de descuentos ni en sus pruebas sólo por esta consulta.
 */
export async function cobroDeTerminalEnCurso(
  tx: Prisma.TransactionClient,
  input: { venueId: string; orderId: string },
): Promise<{ requestId: string } | null> {
  const { findLiveTerminalCharge } = await import('./orderCancelGuard')
  return findLiveTerminalCharge(tx, input)
}

/** Lo mismo, con el 409 que las apps ya conocen (`ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE`, `details.requestId`) y este texto. */
export async function rechazarSiHayCobroEnLaTerminal(tx: Prisma.TransactionClient, input: { venueId: string; orderId: string }) {
  const { assertNoLiveTerminalCharge } = await import('./orderCancelGuard')
  await assertNoLiveTerminalCharge(tx, input, { mensaje: DESCUENTO_CON_COBRO_EN_LA_TERMINAL })
}
