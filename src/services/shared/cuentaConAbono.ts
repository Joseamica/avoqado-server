import { Prisma } from '@prisma/client'

import { BadRequestError } from '@/errors/AppError'
import { summarizeRefunds } from './orderBalance'

/**
 * D1 «A · como Square» (founder, 7-dic, hz:bfdfe409:D1): una cuenta con un abono no acepta descuentos NUEVOS por ningún camino (TPV,
 * POS, cola sin red, cupón, automáticos). Para descontar tarde, primero se devuelve el pago, como el «Cancelar todos los pagos» de
 * Square. Quitar un descuento sí se deja: sube la cuenta, nunca la deja debajo de lo cobrado. Una sola definición para todos los
 * escritores, para que no vuelvan a contestar distinto.
 *
 * El límite: sólo ve lo que el SERVIDOR ya registró. Un cobro que todavía no llega (efectivo sin red en otro aparato, una tarjeta en
 * curso) se registra completo cuando llega y, si deja la cuenta con sobrepago, queda en la bitácora del negocio y en el monitoreo
 * de Avoqado (`avisarSobrepago`).
 */
export const CUENTA_CON_ABONO = 'CUENTA_CON_ABONO'
export const CUENTA_CON_ABONO_SIN_DESCUENTOS =
  'Esta cuenta ya tiene un pago: el descuento se pone antes de cobrar. Para ponerlo ahora, primero devuelve el pago.'
export const CUENTA_CON_ABONO_SIN_CUPONES =
  'Esta cuenta ya tiene un pago: el cupón se pone antes de cobrar. Para ponerlo ahora, primero devuelve el pago.'

/**
 * Codex r7 #6: todo lo cobrado ya se devolvió, pero sin reabrir la cuenta (una devolución POR ARTÍCULOS es devolver producto, no un
 * abono: el saldo sigue contando ese pago contra los productos devueltos; o un reembolso de antes de D19). No queda pago que devolver,
 * así que «primero devuelve el pago» engañaría: este texto dice lo que sí se puede hacer.
 */
export const CUENTA_CON_DEVOLUCION_SIN_REABRIR =
  'El pago de esta cuenta ya se devolvió, pero sigue aplicado a sus productos: ya no admite descuentos, cupones ni premios. Cobra lo que falta tal como está.'

/**
 * ¿Le queda a la cuenta dinero cobrado? La MISMA lectura con que el saldo decide lo pagado (`summarizeRefunds` → `netPaidAmount`: lo
 * cobrado de los `Payment` COMPLETED menos lo que un reembolso volvió a deber, D19), no la cabecera: `paidAmount` y `paymentStatus` los
 * escribe después otra transacción (vales V7, cripto) y hay cuentas viejas en PENDING con pagos (Codex r4 #1, r6 #1). Una sola
 * autoridad (Codex r6 #3): si el saldo sigue contando un dinero como pagado, la cuenta tiene abono; si se devolvió y la cuenta lo vuelve
 * a deber, no. `'DEVUELTO_SIN_REABRIR'`: todo se devolvió pero el saldo lo sigue contando (por artículos, o antes de D19; éste medido en
 * 0, `docs/audit/huecos-extremadamente-raros.md`). Se llama bajo el candado de la cuenta; `PAID` lo rechaza cada escritor antes.
 * Agregado por tipo: una consulta acotada aunque la cuenta tenga muchos cobros.
 */
export async function abonoDeLaCuentaEnTx(
  tx: Prisma.TransactionClient,
  venueId: string,
  order: { id: string },
): Promise<'ABONO' | 'DEVUELTO_SIN_REABRIR' | null> {
  return (await cobroDeLaCuentaEnTx(tx, venueId, order)).abono
}

/** La misma lectura, con lo cobrado SIN propina (lo que cubre los productos; la propina no es del total de la cuenta). */
async function cobroDeLaCuentaEnTx(
  tx: Prisma.TransactionClient,
  venueId: string,
  order: { id: string },
): Promise<{ abono: 'ABONO' | 'DEVUELTO_SIN_REABRIR' | null; sinPropina: Prisma.Decimal }> {
  const porTipo = await tx.payment.groupBy({
    by: ['type'],
    where: { venueId, orderId: order.id, status: 'COMPLETED' },
    _sum: { amount: true, tipAmount: true, reopenedAmount: true, reopenedTipAmount: true },
  })
  const { netPaidAmount, netTipAmount, refundState } = summarizeRefunds(
    porTipo.map(g => ({
      type: g.type,
      amount: g._sum.amount,
      tipAmount: g._sum.tipAmount,
      reopenedAmount: g._sum.reopenedAmount,
      reopenedTipAmount: g._sum.reopenedTipAmount,
    })),
  )
  const sinPropina = netPaidAmount.minus(netTipAmount)
  if (!netPaidAmount.greaterThan(0)) return { abono: null, sinPropina }
  return { abono: refundState === 'FULL' ? 'DEVUELTO_SIN_REABRIR' : 'ABONO', sinPropina }
}

/**
 * D3 (Codex r3 #4 #5): lo que la CABECERA dice del cobro, con una sola regla para todos los escritores: `PAID`, o `PARTIAL` con dinero
 * pagado. Un abono devuelto y reabierto deja `PARTIAL` con pagado $0 (D19) y ahí deciden los cobros (`abonoDeLaCuentaEnTx`); una cuenta
 * vieja con el pago sólo en la cabecera sigue frenada. Se usa JUNTO con los cobros, nunca en su lugar.
 */
export function cabeceraConPago(o: { paymentStatus: string | null; paidAmount: Prisma.Decimal | number | null }): boolean {
  return o.paymentStatus === 'PAID' || (o.paymentStatus === 'PARTIAL' && new Prisma.Decimal(o.paidAmount ?? 0).greaterThan(0))
}

export async function tieneAbonoEnTx(tx: Prisma.TransactionClient, venueId: string, order: { id: string }): Promise<boolean> {
  return (await abonoDeLaCuentaEnTx(tx, venueId, order)) !== null
}

/** El rechazo REPETIDO de la cola (su texto original no se guardó): vale para el abono vivo y para el pago ya devuelto. */
export const CUENTA_CON_ABONO_REPETIDO =
  'Esa cuenta ya tenía un pago aplicado y no admitió el descuento. Revisa la cuenta antes de repetirlo.'

/** El texto del rechazo: el de quien llama («primero devuelve el pago»), o el de la devolución que no reabrió. */
export function textoDeCuentaConAbono(abono: 'ABONO' | 'DEVUELTO_SIN_REABRIR', texto: string): string {
  return abono === 'DEVUELTO_SIN_REABRIR' ? CUENTA_CON_DEVOLUCION_SIN_REABRIR : texto
}

/** La guarda de los escritores: con dinero cobrado, 400 `CUENTA_CON_ABONO` con el texto que corresponde. */
export async function rechazarSiTieneAbonoEnTx(
  tx: Prisma.TransactionClient,
  venueId: string,
  order: { id: string },
  texto: string = CUENTA_CON_ABONO_SIN_DESCUENTOS,
): Promise<void> {
  const abono = await abonoDeLaCuentaEnTx(tx, venueId, order)
  if (abono) throw new BadRequestError(textoDeCuentaConAbono(abono, texto), CUENTA_CON_ABONO)
}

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
export async function rechazarSiHayCobroEnLaTerminal(
  tx: Prisma.TransactionClient,
  input: { venueId: string; orderId: string },
  mensaje: string = DESCUENTO_CON_COBRO_EN_LA_TERMINAL,
) {
  const { assertNoLiveTerminalCharge } = await import('./orderCancelGuard')
  await assertNoLiveTerminalCharge(tx, input, { mensaje })
}

/**
 * D3 «B · como Square» (founder, 7-dic, hz:bfdfe409:D3): con un abono, la TPV no regala, quita, anula ni baja la cantidad o el peso de
 * un producto; primero se devuelve el pago. Antes la cortesía y «quitar producto» dejaban la cuenta debajo de lo cobrado con saldo $0
 * (`Math.max(0, …)`) y nadie lo veía. Misma lectura del abono que D1 y el mismo candado de la cuenta que el registro del cobro.
 */
export const CUENTA_CON_ABONO_SIN_QUITAR = 'Esta cuenta ya tiene un pago: para quitar o regalar productos, primero devuelve el pago.'
export const CUENTA_DEVUELTA_SIN_QUITAR =
  'El pago de esta cuenta ya se devolvió, pero sigue aplicado a sus productos: ya no se le pueden quitar ni regalar productos. Cobra lo que falta tal como está.'
export const CARGO_CON_ABONO_REPETIDO =
  'Esa cuenta ya tenía un pago aplicado y no admitió el cargo por servicio. Revisa la cuenta antes de repetirlo.'
export const CORTESIA_CON_ABONO_REPETIDA =
  'Esa cuenta ya tenía un pago aplicado y no admitió la cortesía. Revisa la cuenta antes de repetirla.'
export const QUITAR_CARGO_CON_COBRO_EN_LA_TERMINAL =
  'Hay un cobro con tarjeta en curso en la terminal para esta cuenta: espera a que termine para quitar el cargo por servicio.'
export const QUITAR_CON_COBRO_EN_LA_TERMINAL =
  'Hay un cobro con tarjeta en curso en la terminal para esta cuenta: espera a que termine para quitar o regalar productos.'
/**
 * D3 «B» (founder, 7-dic, tras Codex r5): la red final del carrito y de las rondas protege el DINERO: con un abono, ningún recálculo
 * (un descuento por categoría que ahora alcanza a más renglones, lo que no se vio) deja la cuenta por DEBAJO de lo ya cobrado sin
 * propina. Antes (r4) comparaba con el total de antes, que tras un cobro con propina la incluye: rechazaba rondas legítimas (Codex r5
 * #4). Que un recálculo baje la cuenta sin pasar de lo cobrado es del motor de descuentos y pasa igual sin abono (AJENO, r5 #2). Con la
 * terminal cobrando, nada que baje el total entra: cobraría de más. Bajo el candado de la cuenta; si nada baja, ni consulta.
 */
export const CUENTA_DEBAJO_DE_LO_COBRADO =
  'Esta cuenta ya tiene un pago y este cambio la dejaría por debajo de lo cobrado: primero devuelve el pago.'
export const TOTAL_BAJARIA_CON_COBRO_EN_LA_TERMINAL =
  'Hay un cobro con tarjeta en curso en la terminal para esta cuenta y este cambio bajaría su total: espera a que termine.'

export async function rechazarSiQuedaDebajoDeLoCobradoEnTx(
  tx: Prisma.TransactionClient,
  input: {
    venueId: string
    orderId: string
    cabecera: { paymentStatus: string | null; paidAmount: Prisma.Decimal | number | null }
    totalAntes: Prisma.Decimal | number
    totalNuevo: Prisma.Decimal | number
  },
): Promise<void> {
  const nuevo = new Prisma.Decimal(input.totalNuevo)
  if (!nuevo.lessThan(input.totalAntes)) return
  const { abono, sinPropina } = await cobroDeLaCuentaEnTx(tx, input.venueId, { id: input.orderId })
  // Una cuenta vieja con el pago sólo en la cabecera (Codex r3 #5) cuenta con lo que dice la cabecera.
  const cobrado = abono ? sinPropina : cabeceraConPago(input.cabecera) ? new Prisma.Decimal(input.cabecera.paidAmount ?? 0) : null
  if (cobrado && nuevo.lessThan(cobrado)) {
    throw new BadRequestError(abono === 'DEVUELTO_SIN_REABRIR' ? CUENTA_DEVUELTA_SIN_QUITAR : CUENTA_DEBAJO_DE_LO_COBRADO, CUENTA_CON_ABONO)
  }
  await rechazarSiHayCobroEnLaTerminal(tx, input, TOTAL_BAJARIA_CON_COBRO_EN_LA_TERMINAL)
}

/** D3 (Codex r5 #1): separar, dividir por puesto o juntar una cuenta que la terminal está cobrando cambia lo que va a cobrar. */
export const SEPARAR_CON_COBRO_EN_LA_TERMINAL =
  'Hay un cobro con tarjeta en curso en la terminal para esta cuenta: espera a que termine para separar o juntar cuentas.'
/** D3 (Codex r4 #4): los comensales mueven el cargo automático; con la terminal cobrando no se cambian. */
export const COMENSALES_CON_COBRO_EN_LA_TERMINAL =
  'Hay un cobro con tarjeta en curso en la terminal para esta cuenta: espera a que termine para cambiar los comensales.'

export async function rechazarQuitarConAbonoEnTx(tx: Prisma.TransactionClient, input: { venueId: string; orderId: string }): Promise<void> {
  const abono = await abonoDeLaCuentaEnTx(tx, input.venueId, { id: input.orderId })
  if (abono) {
    throw new BadRequestError(abono === 'DEVUELTO_SIN_REABRIR' ? CUENTA_DEVUELTA_SIN_QUITAR : CUENTA_CON_ABONO_SIN_QUITAR, CUENTA_CON_ABONO)
  }
  await rechazarSiHayCobroEnLaTerminal(tx, input, QUITAR_CON_COBRO_EN_LA_TERMINAL)
}
