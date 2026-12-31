/**
 * ¿Se puede mandar este cobro a la terminal para devolverlo?
 *
 * Decisión PURA — sin Prisma, sin red — para que la parte que decide sobre
 * dinero se pueda probar sola. Espeja el patrón de `fastPaymentTarget.ts`.
 *
 * 🔑 Esto es un PRE-VUELO, no la autorización. Quien valida de verdad —con
 * candado de fila y contra los reembolsos ya registrados— sigue siendo
 * `refund.tpv.service.ts` cuando la terminal registra la devolución. Aquí sólo
 * se evita abrirle al cajero una pantalla que no puede terminar: mandar a la
 * terminal un cobro en efectivo, uno que nunca se completó o uno ya devuelto
 * es hacerlo caminar hasta el aparato para nada.
 */

import { TenderSystemKind } from '@prisma/client'
import AppError, { BadRequestError } from '../../errors/AppError'
import { formatMoney } from '../shared/receiptLayout/format'
import { paymentCountsAsDrawerCash, paymentIsAvoqadoSettled } from '../shared/tenderSemantics'

/** Lo que la regla necesita del cobro original. */
export interface CobroParaDevolver {
  method: string
  source: string | null
  externalSource: string | null
  tenderSatFormaPago: string | null
  fundsFlow: string | null
  tenderTypeId: string | null
  tenderCountsAsCash: boolean | null
  /**
   * Tarjetas de regalo (1a): la marca del tender de sistema. Opcional para no romper a quien no la lee; ausente = como siempre.
   * Se compara contra el enum de Prisma (sin consulta): este archivo sigue siendo PURO.
   */
  tenderSystemKind?: string | null
  /** Máquina de efectivo (A6): el folio de la QuickPay. Opcional y ausente = como siempre. Ver `devuelveEfectivoDeLaMaquina`. */
  cashMachineRef?: string | null
  /** Del anticipo de una reserva: quién lo pidió decide a dónde se manda a devolverlo (`mensajeDelPagoEnLinea`). */
  processorData?: unknown
}

/**
 * Con qué devuelve la cajera si no es «por el mismo medio». `STORE_CREDIT` = saldo a favor (spec 2026-10-30-saldo-a-favor §5.5): no
 * sale dinero, lo devuelto se abona al sobre de una clienta. Las rutas lo convierten en el destino `aSaldoAFavor` del núcleo; nunca
 * llega al núcleo como método de la fila.
 */
export type DevolverCon = 'CASH' | 'BANK_TRANSFER' | 'STORE_CREDIT'
/** Lo que SÍ sale como dinero por otro medio: el núcleo lo escribe como método de la devolución. */
export type DevolverEnDinero = Exclude<DevolverCon, 'STORE_CREDIT'>

/** Lo único que la decisión necesita saber del cobro original. */
export interface RefundablePaymentSnapshot {
  id: string
  venueId: string
  /** TransactionStatus como string: sólo COMPLETED movió dinero. */
  status: string
  /** PaymentMethod como string. */
  method: string
  /** PaymentSource como string: `TPV` = lo cobró nuestra terminal. */
  source: string | null
  /** Monto de la venta, en PESOS (Decimal de Prisma ya convertido a número). */
  amount: number
  /** Propina, en PESOS. Es parte de lo que el cliente pagó. */
  tipAmount: number
  /** Lo ya devuelto de este cobro, en PESOS (`processorData.refundedAmount`). */
  refundedAmount: number
}

export type TerminalRefundTarget =
  | { eligible: true; remainingRefundableCents: number }
  | { eligible: false; reason: TerminalRefundRejection; message: string }

export type TerminalRefundRejection = 'NOT_FOUND' | 'WRONG_VENUE' | 'NOT_COMPLETED' | 'NOT_A_CARD_PAYMENT' | 'ALREADY_REFUNDED'

const CARD_METHODS = new Set(['CREDIT_CARD', 'DEBIT_CARD'])

/** Métodos que sólo existen por un procesador (o no son pesos): nunca se devuelven por otro medio. */
const METODOS_DE_PROCESADOR = new Set(['DIGITAL_WALLET', 'CRYPTOCURRENCY'])

/** Formas de pago SAT que son tarjeta: 04 crédito, 28 débito. */
const FORMAS_SAT_DE_TARJETA = new Set(['04', '28'])

/**
 * ¿Este cobro se devuelve en la terminal? Sólo si fue con tarjeta presente en NUESTRA terminal.
 *
 * 🔴 Regla del founder (30-sep-2026): todo lo demás —transferencia, tipos de pago que crea el
 * negocio, «Tarjeta (terminal externa)», una «Tarjeta de crédito» registrada a mano, historial
 * importado— se reembolsa como el efectivo: aquí se registra y el dinero se entrega por fuera.
 * El `method` solo no basta: en prod hay CREDIT_CARD con `source` APP/POS/OTHER que la terminal
 * nunca cobró. La app lee este mismo veredicto (`refundOnTerminal` del detalle del cobro).
 */
export function seDevuelveEnTerminal(payment: { method: string; source: string | null }): boolean {
  return CARD_METHODS.has(payment.method) && payment.source === 'TPV'
}

/** ¿Se pagó con tarjeta, la cobrara quien la cobrara: nuestra terminal, otra («Tarjeta (terminal externa)», forma SAT 04/28) o en línea? */
export function esCobroConTarjeta(payment: Pick<CobroParaDevolver, 'method' | 'tenderSatFormaPago' | 'externalSource'>): boolean {
  if (CARD_METHODS.has(payment.method)) return true
  if (payment.tenderSatFormaPago && FORMAS_SAT_DE_TARJETA.has(payment.tenderSatFormaPago)) return true
  return /^tarjeta/i.test(payment.externalSource ?? '')
}

/**
 * Pesos → centavos sin arrastrar el error de punto flotante.
 * Redondear CADA monto antes de restar evita que `0.1 + 0.2` se convierta en
 * 30.000000000000004 centavos y viaje un centavo fantasma a la terminal.
 */
function toCents(pesos: number): number {
  return Math.round((Number.isFinite(pesos) ? pesos : 0) * 100)
}

export function resolveTerminalRefundTarget(payment: RefundablePaymentSnapshot | null, venueId: string): TerminalRefundTarget {
  if (!payment) {
    return { eligible: false, reason: 'NOT_FOUND', message: 'No se encontró el cobro que quieres reembolsar.' }
  }

  // Aislamiento por tenant antes que nada: nunca se abre en una terminal el
  // cobro de otro negocio, aunque quien pregunta tenga el id.
  if (payment.venueId !== venueId) {
    return { eligible: false, reason: 'WRONG_VENUE', message: 'Ese cobro no pertenece a esta sucursal.' }
  }

  if (payment.status !== 'COMPLETED') {
    return {
      eligible: false,
      reason: 'NOT_COMPLETED',
      message: 'Ese cobro no está completado, así que no hay nada que devolver por la terminal.',
    }
  }

  if (!seDevuelveEnTerminal(payment)) {
    return {
      eligible: false,
      reason: 'NOT_A_CARD_PAYMENT',
      message: 'La terminal sólo puede devolver cobros con tarjeta hechos en la terminal.',
    }
  }

  // La propina es parte de lo que el cliente pagó: si se devuelve la venta, se
  // devuelve el total que aceptó en la pantalla de la terminal.
  const remainingRefundableCents = toCents(payment.amount) + toCents(payment.tipAmount) - toCents(payment.refundedAmount)

  if (remainingRefundableCents <= 0) {
    return { eligible: false, reason: 'ALREADY_REFUNDED', message: 'Ese cobro ya se devolvió completo.' }
  }

  return { eligible: true, remainingRefundableCents }
}

/**
 * ¿El cajero puede escoger con qué devuelve el dinero (efectivo de la caja o transferencia)?
 *
 * 🔴 Regla del founder (30-sep-2026): sí en todo lo que no fue tarjeta. Nunca en una tarjeta —de nuestra
 * terminal, de otra o registrada a mano—: el mercado entero la devuelve sólo a la tarjeta y Clip lo prohíbe
 * por contrato. Tampoco en lo que liquida un procesador por nosotros (`paymentIsAvoqadoSettled`): devolverlo en
 * efectivo registraría una devolución de comisión que el procesador nunca hizo. Ni en un pedido de plataforma
 * de reparto: ese dinero nunca estuvo en el local.
 *
 * Fila SIN `fundsFlow` (anterior al sello, o del cobro rápido, que no lo estampa sin tipo del catálogo): el fallback
 * de `paymentIsAvoqadoSettled` la cuenta como de Avoqado sólo porque no es efectivo, y eso es falso en el mostrador
 * (QA en la CPad, 1-oct: la «Transferencia» de fábrica quedaba sin «Devolver con»). Aquí sólo es de procesador lo que
 * entró EN LÍNEA. No cambia el saldo: el reembolso escribe su `VenueTransaction` y su costo igual con cualquier método.
 */
const CANALES_EN_LINEA = new Set(['WEB', 'QR', 'SDK', 'DASHBOARD_TEST'])

/** Lo cobrado con una liga o un checkout: su dinero lo tiene el procesador en línea, nunca estuvo en el local. */
export const seCobroEnLinea = (payment: { method: string; source: string | null }): boolean =>
  payment.method !== 'CASH' && CANALES_EN_LINEA.has(payment.source ?? '')

export function sePuedeEscogerComoDevolver(payment: CobroParaDevolver): boolean {
  // Tarjetas de regalo (spec §5.5): lo pagado con saldo sólo regresa al saldo. Nunca efectivo ni transferencia, aunque lo pida una app vieja.
  if (payment.tenderSystemKind === TenderSystemKind.GIFT_CARD) return false
  // Cambio de producto (spec 2026-10-20 §6.7): lo pagado con crédito de cambio sale por el medio de su cobro RAÍZ, nunca por uno escogido.
  if (payment.tenderSystemKind === TenderSystemKind.EXCHANGE_CREDIT) return false
  // Saldo a favor (spec 2026-10-30; S8b): lo que es de saldo a favor sólo regresa a saldo a favor, nunca efectivo, transferencia ni tarjeta.
  // Ese medio sólo vive en la fila de una devolución a saldo: sin esto, el detalle la ofrecía para «Devolver con».
  if (payment.tenderSystemKind === TenderSystemKind.STORE_CREDIT) return false
  // «Pagado en línea» (hz:fa9494ad:D14): el anticipo de una reserva se cobró en línea; ese dinero nunca estuvo en la caja y sólo
  // regresa a la tarjeta por la reserva. Sin esto, su fila (`OTHER` + `EXTERNAL_RECORDED`) dejaba escoger «Efectivo».
  if (payment.tenderSystemKind === TenderSystemKind.RESERVATION_PREPAYMENT) return false
  if (esCobroConTarjeta(payment) || METODOS_DE_PROCESADOR.has(payment.method)) return false
  if (payment.source === 'DELIVERY_PLATFORM') return false
  if (payment.fundsFlow == null) return !CANALES_EN_LINEA.has(payment.source ?? '')
  return !paymentIsAvoqadoSettled(payment)
}

/**
 * 🔴 Máquina de efectivo (A6, R4-7 #4; Codex R1 #7, R2 #13): LA decisión de «¿esta devolución sale del cajón?» para una venta de la
 * QuickPay. Su cobro es efectivo que se quedó en la MÁQUINA (`EXTERNAL_RECORDED`), pero la máquina no devuelve billetes: lo que se le
 * devuelve al cliente sale de la GAVETA del mostrador. Sin escoger (el `null` del POS, `RefundSubmitRules.kt`, que su controlador
 * vuelve ausente; la TPV nunca escoge) o con «Efectivo», es efectivo del cajón: la fila va `CASH_DRAWER` y lleva UN `PAY_OUT` en la
 * caja abierta, en la misma transacción (sin caja, 409). Por transferencia, como cualquier otro cobro.
 * La usan todas las entradas: `devolverConEfectivo` (panel, POS, MCP y el Cambio, vía `writeRefundInTx`) y la TPV.
 */
export function devuelveEfectivoDeLaMaquina(
  original: Pick<CobroParaDevolver, 'cashMachineRef'>,
  refundMethod: DevolverEnDinero | null | undefined,
): boolean {
  return !!original.cashMachineRef && (refundMethod == null || refundMethod === 'CASH')
}

/**
 * Lo escogido, normalizado: `undefined` = «por el mismo medio» (el reembolso hereda todo, como siempre).
 * Igual al método del cobro, o efectivo sobre algo que YA entra al cajón (un vale), es el mismo medio.
 * La única excepción es la venta de la máquina (`devuelveEfectivoDeLaMaquina`): sin escoger o con efectivo, es `CASH` del cajón.
 * NO valida si se puede escoger: eso lo hace quien llama con `sePuedeEscogerComoDevolver`.
 */
export function devolverConEfectivo(original: CobroParaDevolver, refundMethod: DevolverEnDinero | undefined): DevolverEnDinero | undefined {
  if (devuelveEfectivoDeLaMaquina(original, refundMethod)) return 'CASH'
  if (!refundMethod || refundMethod === original.method) return undefined
  if (refundMethod === 'CASH' && paymentCountsAsDrawerCash(original)) return undefined
  return refundMethod
}

/**
 * ¿Por qué este cobro NO se puede devolver a saldo a favor? `null` = sí se puede (spec 2026-10-30-saldo-a-favor §3, §5.5): efectivo,
 * transferencia, tarjeta de nuestra terminal o de otra, un vale, un crédito de cambio (su raíz la revisa el núcleo). A diferencia de
 * `sePuedeEscogerComoDevolver`, la tarjeta SÍ: el saldo a favor no le devuelve nada a la tarjeta ni al procesador.
 */
export function sinSaldoAFavorPorque(payment: CobroParaDevolver): string | null {
  // Lo pagado con saldo regresa a su sobre (`refundToGiftCardBalance`), nunca a un saldo nuevo.
  if (payment.tenderSystemKind === TenderSystemKind.GIFT_CARD) return 'Lo pagado con tarjeta de regalo regresa a su misma tarjeta.'
  if (payment.tenderSystemKind === TenderSystemKind.STORE_CREDIT) return 'Esto ya es un saldo a favor.'
  // hz:fa9494ad:D14: el anticipo sigue en el procesador en línea; un saldo a favor aquí lo duplicaría cuando la reserva lo devuelva.
  if (payment.tenderSystemKind === TenderSystemKind.RESERVATION_PREPAYMENT)
    return 'Lo pagado en línea al reservar se devuelve desde la reservación.'
  // El cobro de una app de reparto lo devuelve la app: ese dinero nunca estuvo en el local.
  if (payment.source === 'DELIVERY_PLATFORM') return 'Lo cobrado por una app de reparto se devuelve desde la app.'
  return null
}

/**
 * hz:801a9cf9:D5 · ¿Quién le regresa el dinero al cliente, si no es la cajera por fuera? Viaja en el detalle del cobro (`refundReturnedBy`)
 * para que la caja no le pida entregar un dinero que devuelve otro:
 *  · `ONLINE_ORDERS`: la tarjeta de un pedido en línea; la caja no lo puede reembolsar (`esTarjetaDePedidoEnLinea`);
 *  · `CASH_DRAWER`: sale de la gaveta y el corte lo descuenta solo;
 *  · `DELIVERY_APP`: lo cobró la app de reparto, y ella lo devuelve.
 * `null` = lo de siempre. El panel sigue el mismo criterio (hz:866db0a4:D2).
 */
export type QuienDevuelve = 'DELIVERY_APP' | 'ONLINE_ORDERS' | 'CASH_DRAWER'

export function quienDevuelve(payment: CobroParaDevolver, esTarjetaDePedido: boolean): QuienDevuelve | null {
  if (esTarjetaDePedido) return 'ONLINE_ORDERS'
  if (paymentCountsAsDrawerCash(payment)) return 'CASH_DRAWER'
  return payment.source === 'DELIVERY_PLATFORM' ? 'DELIVERY_APP' : null
}

/** El rechazo de «Sólo saldo a favor» al devolver a la tarjeta (código STORE_CREDIT_ONLY). */
export const MENSAJE_SOLO_SALDO =
  'Este negocio devuelve sólo como saldo a favor. Usa Reembolso → Saldo a favor, o marca que es por defecto o cobro por error.'

/**
 * «Sólo saldo a favor» (spec §5.5, Codex plan r2 h6): las excepciones que dejan abrir la devolución en la terminal con el interruptor
 * prendido (LFPC art. 92: defecto, cobro por error, cobro fraudulento, cuenta cancelada).
 */
export const EXCEPCIONES_DE_SOLO_SALDO: ReadonlySet<string> = new Set([
  'DEFECTIVE',
  'ACCIDENTAL_CHARGE',
  'FRAUDULENT_CHARGE',
  'CANCELLED_ORDER',
])

/**
 * El importe que eligió la caja (hz:15ec4b14:D7; sin él, todo lo que queda) cabe y esa terminal lo puede devolver. Una que sólo devuelve completo
 * NO se abre: con el total enfrente, alguien lo confirma; y si ya se devolvió una parte, al confirmar se niega. La PAX con el motor propio
 * tampoco devuelve partes; eso lo contesta ella («rejected»).
 */
export function exigirImporteQueRespete(
  { amountCents, quedanCents, yaDevolvioUnaParte }: { amountCents?: number; quedanCents: number; yaDevolvioUnaParte: boolean },
  marca: string | null | undefined,
): void {
  const importe = amountCents ?? quedanCents
  if (importe > quedanCents)
    throw new BadRequestError(`A este cobro le quedan ${formatMoney(quedanCents)} por reembolsar. Revisa el importe.`)
  if ((importe === quedanCents && !yaDevolvioUnaParte) || !marca?.toUpperCase().includes('NEXGO')) return
  throw new AppError(
    yaDevolvioUnaParte
      ? `Esta terminal sólo reembolsa cobros completos y de éste ya se devolvió una parte: no se abrió. Devuelve los ${formatMoney(importe)} de otra forma.`
      : `Esta terminal sólo reembolsa el cobro completo (${formatMoney(quedanCents)}) y no se abrió. Devuelve los ${formatMoney(importe)} de otra forma, o reembolsa todo y vuelve a cobrar la diferencia.`,
    422,
    true,
    'TERMINAL_FULL_REFUND_ONLY',
  )
}
