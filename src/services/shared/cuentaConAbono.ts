import { Prisma } from '@prisma/client'

import { BadRequestError } from '@/errors/AppError'
import { WHERE_PAYMENT_IS_NOT_RESERVATION_PREPAYMENT } from '@/services/reservation/reservationPrepaymentMarks'
import { impuestoQueSeCobraAparte, summarizeRefunds } from './orderBalance'
import { baseDeCargos } from './serviceCharges'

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
type Monto = Prisma.Decimal | number | string | null | undefined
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
  sinElAnticipo = false,
): Promise<{ abono: 'ABONO' | 'DEVUELTO_SIN_REABRIR' | null; sinPropina: Prisma.Decimal; propina: Prisma.Decimal }> {
  const porTipo = await tx.payment.groupBy({
    by: ['type'],
    where: { venueId, orderId: order.id, status: 'COMPLETED', ...(sinElAnticipo && WHERE_PAYMENT_IS_NOT_RESERVATION_PREPAYMENT) },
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
  if (!netPaidAmount.greaterThan(0)) return { abono: null, sinPropina, propina: netTipAmount }
  return { abono: refundState === 'FULL' ? 'DEVUELTO_SIN_REABRIR' : 'ABONO', sinPropina, propina: netTipAmount }
}

/**
 * hz:26a49023:D6 (Codex r1 #3): la propina que YA trajeron los cobros, con la misma lectura que el saldo (`computeOrderBalance` suma
 * al total la propina neta de los `Payment`). No la cabecera: el alta de una cuenta puede anotar `tipAmount` antes de cobrar.
 */
export async function propinaCobradaEnTx(tx: Prisma.TransactionClient, venueId: string, order: { id: string }): Promise<Prisma.Decimal> {
  return (await cobroDeLaCuentaEnTx(tx, venueId, order)).propina
}

/**
 * D3 (Codex r3 #4 #5): lo que la CABECERA dice del cobro, con una sola regla para todos los escritores: `PAID`, o `PARTIAL` con dinero
 * pagado. Un abono devuelto y reabierto deja `PARTIAL` con pagado $0 (D19) y ahí deciden los cobros (`abonoDeLaCuentaEnTx`); una cuenta
 * vieja con el pago sólo en la cabecera sigue frenada. Se usa JUNTO con los cobros, nunca en su lugar.
 */
export function cabeceraConPago(o: { paymentStatus: string | null; paidAmount: Monto }): boolean {
  return o.paymentStatus === 'PAID' || (o.paymentStatus === 'PARTIAL' && new Prisma.Decimal(o.paidAmount ?? 0).greaterThan(0))
}

/**
 * Lo cobrado que dice la CABECERA, sin propina (Codex r6 #4): sólo cuenta si `cabeceraConPago`. Es el respaldo de las cuentas viejas
 * con el pago anotado sólo en el resumen (sin filas de cobro); se usa JUNTO con los cobros, nunca en su lugar.
 */
export function cobradoDeLaCabecera(o: { paymentStatus: string | null; paidAmount: Monto; tipAmount: Monto }): Prisma.Decimal {
  if (!cabeceraConPago(o)) return new Prisma.Decimal(0)
  return Prisma.Decimal.max(0, new Prisma.Decimal(o.paidAmount ?? 0).minus(new Prisma.Decimal(o.tipAmount ?? 0)))
}

export async function tieneAbonoEnTx(tx: Prisma.TransactionClient, venueId: string, order: { id: string }): Promise<boolean> {
  return (await abonoDeLaCuentaEnTx(tx, venueId, order)) !== null
}

/** El rechazo REPETIDO de la cola (su texto original no se guardó): vale para el abono vivo y para el pago ya devuelto. */
export const CUENTA_CON_ABONO_REPETIDO =
  'Esa cuenta ya tenía un pago aplicado y no admitió el descuento. Revisa la cuenta antes de repetirlo.'

/** El texto del rechazo: el de quien llama («primero devuelve el pago»), o el de la devolución que no reabrió. */
export function textoDeCuentaConAbono(
  abono: 'ABONO' | 'DEVUELTO_SIN_REABRIR',
  texto: string,
  textoDevuelto: string = CUENTA_CON_DEVOLUCION_SIN_REABRIR,
): string {
  return abono === 'DEVUELTO_SIN_REABRIR' ? textoDevuelto : texto
}

/** La guarda de los escritores: con dinero cobrado, 400 `CUENTA_CON_ABONO` con el texto que corresponde. */
export async function rechazarSiTieneAbonoEnTx(
  tx: Prisma.TransactionClient,
  venueId: string,
  order: { id: string },
  texto: string = CUENTA_CON_ABONO_SIN_DESCUENTOS,
  textoDevuelto: string = CUENTA_CON_DEVOLUCION_SIN_REABRIR,
): Promise<void> {
  const abono = await abonoDeLaCuentaEnTx(tx, venueId, order)
  if (abono) throw new BadRequestError(textoDeCuentaConAbono(abono, texto, textoDevuelto), CUENTA_CON_ABONO)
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
export const CUENTA_CON_ABONO_SIN_CARGOS =
  'Esta cuenta ya tiene un pago: para poner o quitar cargos por servicio, primero devuelve el pago.'
export const CUENTA_DEVUELTA_SIN_CARGOS =
  'El pago de esta cuenta ya se devolvió, pero sigue aplicado a sus productos: ya no se le pueden poner ni quitar cargos por servicio. Cobra lo que falta tal como está.'
export const CUENTA_CON_ABONO_SIN_PUNTOS =
  'Esta cuenta ya tiene un pago: los puntos se canjean antes de cobrar. Para canjearlos ahora, primero devuelve el pago.'
export const CUENTA_DEVUELTA_SIN_PUNTOS =
  'El pago de esta cuenta ya se devolvió, pero sigue aplicado a sus productos: ya no se le pueden canjear puntos. Cobra lo que falta tal como está.'
/** hz:26a49023:D1: no piden devolver nada. Desde D6 (10-dic) sólo los dice una ANULACIÓN: «Quitar» del POS ya se deja con abono. */
export const CUENTA_CON_ABONO_SIN_QUITAR_DESCUENTO =
  'Esta cuenta ya tiene un pago: su descuento ya no se puede quitar. Cobra lo que falta tal como está.'
export const CUENTA_DEVUELTA_SIN_QUITAR_DESCUENTO =
  'El pago de esta cuenta ya se devolvió, pero su descuento ya no se puede quitar. Cobra lo que falta tal como está.'
/**
 * hz:26a49023:D7: separar y dividir por puesto se rechazan con PAID, PARTIAL o un cobro registrado (eso no cambia), pero con un abono la
 * cuenta todavía debe y «ya pagada» confundía. Un solo texto, cierto en todos esos casos (abono vivo, devuelto, centavos, vales con el
 * cierre atrasado; Codex r1 #1 #2) y SIN consulta nueva en el rechazo: una consulta ahí podía vencerse y la cola sin red convertía
 * el rechazo definitivo en RETRY (Codex r1 #3). Sin instrucción de qué hacer: una cuenta con vales nunca se separa (Codex r2). PAID
 * sigue «ya pagada». Límite: una cuenta vieja con un abono borrado (versión de octubre) quedó PARTIAL sin pago; ahí el texto miente
 * igual que antes («ya pagada»): docs/audit/huecos-extremadamente-raros.md del workspace.
 */
export const CUENTA_CON_COBRO_SIN_SEPARAR = 'Esta cuenta ya tiene un cobro registrado: ya no se puede separar.'
export const CUENTA_CON_COBRO_SIN_DIVIDIR = 'Esta cuenta ya tiene un cobro registrado: ya no se puede dividir por puesto.'

export const CARGO_CON_ABONO_REPETIDO =
  'Esa cuenta ya tenía un pago aplicado y no admitió el cargo por servicio. Revisa la cuenta antes de repetirlo.'
export const CORTESIA_CON_ABONO_REPETIDA =
  'Esa cuenta ya tenía un pago aplicado y no admitió la cortesía. Revisa la cuenta antes de repetirla.'
/**
 * D3 «A» (founder, 8-dic; cierra la familia de la pesada: Codex r4 #3, r5 #6, r6 #7, r7 #4, r8 #3): con un abono, una pesada que ya
 * está en la cuenta no sube de peso; los gramos de más se agregan como otro producto, que se cobra completo al precio de hoy. Rechazo
 * definitivo (400) para que la cola no se quede esperando.
 */
export const PESADA_CON_ABONO = 'PESADA_CON_ABONO'
export const PESADA_CON_ABONO_TEXTO = 'Esta cuenta ya tiene un pago: agrega los gramos de más como otro producto.'
export const QUITAR_CON_COBRO_EN_LA_TERMINAL =
  'Hay un cobro con tarjeta en curso en la terminal para esta cuenta: espera a que termine para quitar o regalar productos.'
/**
 * D3 «D · una sola puerta» (founder, 8-dic; Codex r6): TODO lo que baja el total de una cuenta abierta pasa por aquí (rondas y carrito,
 * quitar un descuento, quitar un cargo, comensales, separar). Con dinero cobrado, ningún recálculo deja la cuenta en lo ya cobrado o
 * por debajo (sin propina): primero se devuelve el pago. Con la terminal cobrando, nada que baje el total entra: cobraría de más. Lo que
 * no baja (rondas, agregar) ni consulta. «Antes» y «nuevo» van SIEMPRE sin propina y con la misma fórmula
 * (`totalSinPropinaDeLaCabecera`): `Order.total` a veces trae la propina (la guarda el cobro) y comparar con él rechazaba rondas
 * válidas (Codex r6 #3). Bajo el candado de la cuenta.
 */
/** Pendiente de la regla del mercado (plan D, paso 3; Codex r6 #2): quedar EXACTAMENTE en lo cobrado también se rechaza. */
const RECHAZA_QUEDAR_EN_LO_COBRADO = true
export const CUENTA_DEBAJO_DE_LO_COBRADO = RECHAZA_QUEDAR_EN_LO_COBRADO
  ? 'Esta cuenta ya tiene un pago y este cambio la dejaría en lo ya cobrado o por debajo: primero devuelve el pago.'
  : 'Esta cuenta ya tiene un pago y este cambio la dejaría por debajo de lo cobrado: primero devuelve el pago.'
export const TOTAL_BAJARIA_CON_COBRO_EN_LA_TERMINAL =
  'Hay un cobro con tarjeta en curso en la terminal para esta cuenta y este cambio bajaría su total: espera a que termine.'

/** El total de la cuenta SIN propina, leído de la cabecera: lo que cubren los productos, cargos e IVA aparte. */
export function totalSinPropinaDeLaCabecera(o: {
  subtotal?: Monto
  discountAmount?: Monto
  serviceChargeAmount?: Monto
  contratoDePrecio: string | null | undefined
  taxAmount: Monto
  status: string | null | undefined
}): Prisma.Decimal {
  return baseDeCargos(new Prisma.Decimal(o.subtotal ?? 0), new Prisma.Decimal(o.discountAmount ?? 0))
    .plus(impuestoQueSeCobraAparte(o))
    .plus(new Prisma.Decimal(o.serviceChargeAmount ?? 0))
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
}

export async function alBajarElTotalEnTx(
  tx: Prisma.TransactionClient,
  input: {
    venueId: string
    orderId: string
    cabecera: { paymentStatus: string | null; paidAmount: Monto; tipAmount: Monto }
    antesSinPropina: Prisma.Decimal | number
    nuevoSinPropina: Prisma.Decimal | number
  },
): Promise<void> {
  const nuevo = new Prisma.Decimal(input.nuevoSinPropina).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
  if (!nuevo.lessThan(new Prisma.Decimal(input.antesSinPropina).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP))) return
  const { abono, sinPropina } = await cobroDeLaCuentaEnTx(tx, input.venueId, { id: input.orderId })
  // Una cuenta vieja con el pago sólo en la cabecera (Codex r3 #5) cuenta con lo que dice la cabecera, sin la propina (Codex r6 #4).
  const cobrado = abono ? sinPropina : cobradoDeLaCabecera(input.cabecera)
  const queda = RECHAZA_QUEDAR_EN_LO_COBRADO ? nuevo.lessThanOrEqualTo(cobrado) : nuevo.lessThan(cobrado)
  if (cobrado.greaterThan(0) && queda) {
    throw new BadRequestError(abono === 'DEVUELTO_SIN_REABRIR' ? CUENTA_DEVUELTA_SIN_QUITAR : CUENTA_DEBAJO_DE_LO_COBRADO, CUENTA_CON_ABONO)
  }
  await rechazarSiHayCobroEnLaTerminal(tx, input, TOTAL_BAJARIA_CON_COBRO_EN_LA_TERMINAL)
}

/**
 * `cabecera` (Codex r7 #2 y #3): quien la pasa también rechaza la cuenta vieja con el pago sólo en el resumen, con el mismo criterio
 * que la puerta y ANTES de preguntar por la terminal: un rechazo definitivo nunca sale como el 409 que deja la cola esperando.
 *
 * `sinElAnticipo` (hz:97e5caff:D4): sólo para quitar lo AGREGADO a la cuenta de una cita. Lo «Pagado en línea» pagó la cita y la caja no
 * lo puede devolver: contarlo dejaría el producto equivocado sin salida. Cualquier otro cobro sigue frenando. El tope de no quedar en lo
 * cobrado lo pone quien llama con `alBajarElTotalEnTx`, que sí lo cuenta.
 */
export async function rechazarQuitarConAbonoEnTx(
  tx: Prisma.TransactionClient,
  input: { venueId: string; orderId: string; sinElAnticipo?: boolean },
  cabecera?: { paymentStatus: string | null; paidAmount: Monto; tipAmount: Monto },
): Promise<void> {
  const { abono } = await cobroDeLaCuentaEnTx(tx, input.venueId, { id: input.orderId }, input.sinElAnticipo)
  if (abono) {
    throw new BadRequestError(abono === 'DEVUELTO_SIN_REABRIR' ? CUENTA_DEVUELTA_SIN_QUITAR : CUENTA_CON_ABONO_SIN_QUITAR, CUENTA_CON_ABONO)
  }
  // Con `sinElAnticipo`, de la cabecera se descuenta lo que explican TODOS los cobros (el anticipo entre ellos): lo que sobre es un pago
  // anotado sólo en el resumen.
  const enLaCabecera = cabecera ? cobradoDeLaCabecera(cabecera) : new Prisma.Decimal(0)
  const explicado =
    input.sinElAnticipo && enLaCabecera.greaterThan(0)
      ? (await cobroDeLaCuentaEnTx(tx, input.venueId, { id: input.orderId })).sinPropina
      : new Prisma.Decimal(0)
  if (enLaCabecera.greaterThan(explicado)) throw new BadRequestError(CUENTA_CON_ABONO_SIN_QUITAR, CUENTA_CON_ABONO)
  await rechazarSiHayCobroEnLaTerminal(tx, input, QUITAR_CON_COBRO_EN_LA_TERMINAL)
}
