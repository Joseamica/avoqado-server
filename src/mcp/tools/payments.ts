import { randomUUID } from 'crypto'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { type OnlineOrderStatus, type Payment, PaymentMethod, PaymentSource, PaymentType, Prisma, TransactionStatus } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { cuantos } from '@/utils/cuantos'
import { parseDbDateRange } from '@/utils/datetime'
import { HORA_DE_CORTE, finDelDiaDeNegocio, hoyDeNegocio, inicioDelDiaDeNegocio } from '@/utils/diaDeNegocio'
import { findPaymentsByAmount, invoiceStateOfOrders } from '@/services/dashboard/paymentByAmount.dashboard.service'
import { sumsLegacyQrPayments } from '@/services/legacy/qrPayments.legacy.service'
import { paymentsSqlScope } from '@/services/dashboard/paymentSummary.dashboard.service'
import { aparatoVisto } from '@/services/dashboard/payment.dashboard.service'
import { fmtTime } from '@/services/support/data/format'
import { planGateMessage } from '../planGate'
import type { McpScope } from '../scope'
import { createGuard } from '../guard'
import { nombreVisible } from '../contactoOculto'
import { cayoEnOtro, porQueNo, siSeRepite } from '../loQueSeVio'
import { text } from '../respond'
import { auditMcpWrite } from '../audit'
import { requireWriteScopeAlways } from '../requireWriteScopeAlways'
import { errorDePaquete } from '@/services/creditPacks/erroresDelPaquete'
import { reembolsoTocaElPaquete } from '@/services/creditPacks/paqueteEnElFolio'
import {
  centavosQueLeQuedanAlCobro,
  exigirImporteSinAjusteDeLaApp,
  issueRefund,
  reembolsoEnCaminoALaTarjeta,
  type RefundReason,
  devolucionesDeLaCompraEnTx,
  exigirDevolucionesVistasEnTx,
} from '@/services/dashboard/refund.dashboard.service'
import { exigirSoloSaldoFueraDelPos } from '@/services/storeCredit/storeCreditRefund.service'
import { rechazarSiLaTerminalEstaDevolviendo } from '@/services/storeCredit/terminalRefundMarker'
import { TOPES_POR_ORDEN } from '@/services/fiscal/librosDeOrdenes'
import { exigirCancelacionParaDevolverEnTerminal, sobresDeLaCuenta } from '@/services/giftCards/giftCardCancel.service'
import {
  createManualPayment,
  cuentaConEstePago,
  MENSAJE_CUENTA_ANULADA,
  MENSAJE_VENTA_YA_COBRADA,
  pagoYaRegistrado,
} from '@/services/dashboard/manualPayment.service'
import { revisarAbono } from '@/services/workOrders/contenido'
import { FOLIO_CERRADO, textoDeCuentaAnulada } from '@/services/shared/cuentaCancelada'
import { DE_QUE_ENCARGO, encargoDelCobro } from '@/services/shared/cuentaDeEncargo'
import {
  comoQuedaronLasExistencias,
  existenciasPorRevisar,
  type RenglonConExistencias,
} from '@/services/inventory/inventoryPosting.service'
import { nombreEnCocina } from '@/services/kds/nombreEnCocina'
import { porQueNoSirve } from '@/services/giftCards/giftCardLookup.service'
import { calculatePointsForAmount } from '@/services/dashboard/loyalty.dashboard.service'
import { premioDeLaVenta } from '@/services/shared/loyaltyOnPaidOrder'
import { venueHasFeatureAccess } from '@/services/access/basePlan.service'
import { paymentCountsAsDrawerCash, TENDER_SEMANTICS_SELECT } from '@/services/shared/tenderSemantics'
import { devolverConEfectivo, sePuedeEscogerComoDevolver } from '@/services/tpv/terminalRefundTarget'
import {
  decidirDestinoDelReembolso,
  destinoDeLosCobros,
  medioQueLlegaAlEscritor,
  origenDelDinero,
} from '@/services/shared/destinoDelReembolso'
import {
  previewRefund,
  refundPayment,
  type SinReparto,
  type VistaPreviaDelReembolso,
} from '@/services/dashboard/reembolsoEnVariosCobros.service'
import { cubiertasDeLaPeticion } from '@/services/shared/repartirDevolucion'
import { isGiftCardTenderKind } from '@/services/giftCards/giftCardTender'
import { decidesMoney } from '@/services/payments/cardInternationality.service'
import { utcTs } from '@/utils/sqlDates'
import { isExchangeCreditTenderKind } from '@/services/exchanges/exchangePredicates'
import {
  sqlPaymentIsNotReservationPrepayment,
  WHERE_PAYMENT_IS_NOT_RESERVATION_PREPAYMENT,
} from '@/services/reservation/reservationPrepaymentMarks'
import { isReservationPrepaymentTenderKind } from '@/services/reservation/reservationPrepaymentPredicates'
import { chainRefundSemanticsInTx } from '@/services/exchanges/exchangeTx'
import { WHERE_ORDEN_DE_TARJETAS } from '@/services/giftCards/giftCardMarks'
import { formatoPesos } from '@/services/giftCards/giftCardLimits'
import { idVigente } from '@/services/customer/fichaVigente'
import AppError from '@/errors/AppError'
import { assertCardRefundGoesThroughOnlineOrders, assertNotCardOnlineOrderInTx } from '@/services/online-ordering/card/guards'
import {
  resolveReversedCardRefund,
  revisarStripeAntesDeOtroMedio,
  type CardRefundResult,
} from '@/services/online-ordering/card/refund.service'
import { cardRefundDelPago, reembolsarLigaALaTarjeta, vistaPreviaDeLiga } from '@/services/online-ordering/card/refundDeLiga.service'
import type { CreditoAlDevolver } from '@/services/online-ordering/constants'
import { creditoAlDevolverEnCaja } from '@/services/online-ordering/salida/enEspera'
// El carril del reembolso: la MISMA definición que usan los cuatro canales de
// cobro, para que el MCP no pueda contradecir al saldo persistido.
import { beneficiarioDeLaVenta } from '@/services/shared/beneficiarioDeLaVenta'
import {
  computeOrderBalance,
  esVentaCerrada,
  PAGO_PARA_SALDO_SELECT,
  saldoDeCobroDeReparto,
  summarizeRefunds,
} from '@/services/shared/orderBalance'
import { saldoQueReabreElReembolso } from '@/services/shared/saldoReabiertoAlReembolsar'
import { cashRefundDrawerLocalId } from '@/services/shared/cashDrawerPosting'
import { nombreDeLaClienta } from '@/utils/nombreDeLaClienta'
import { conNombreDelCobro, mesesEnElRecibo, nombreEnElRecibo } from '@/services/shared/nombreDelPago'
import { getCashPaymentByKey } from '@/services/mobile/order.mobile.service'
import { enLista } from '@/services/credits/coberturaDelSaldo'
import { leLlegariaSuTarjeta } from '@/services/wallet/firstStampEmail.service'
import { ventaCalificaParaSello } from '@/services/wallet/stampLedger.service'
import { cantidadLegible } from './existencias'

// Maps the tool's friendly reasons to the service's RefundReason values.
const REFUND_REASON_MAP: Record<string, RefundReason> = {
  returned_goods: 'RETURNED_GOODS',
  accidental_charge: 'ACCIDENTAL_CHARGE',
  cancelled_order: 'CANCELLED_ORDER',
  fraudulent_charge: 'FRAUDULENT_CHARGE',
  other: 'OTHER',
}

const SIN_REPARTO: Record<SinReparto, string> = {
  NOT_PAID: 'Esa cuenta todavía debe: devuelve por importe el cobro que quieras (issue_refund).',
  NEEDS_TERMINAL: 'Parte de esos productos se pagó con TARJETA en la terminal y esa parte sólo se devuelve ahí. No se registró nada.',
  NOT_ENOUGH: 'Lo que queda por devolver en los cobros de esa cuenta no alcanza para esos productos.',
  ALL_RETURNED: 'Toda esa venta ya se devolvió: no queda nada por devolver.',
}

const enPesos = (cents: number) => formatoPesos(cents / 100)

/**
 * hz:39ee10e9:D9: lo que se ajusta solo después de una devolución. Es una regla y no una cifra: cuánto baja se calcula al hacerse, y la comisión
 * es de otra persona, que quien devuelve no tiene por qué ver.
 */
export const BAJA_CON_LA_DEVOLUCION =
  'Lo que esa venta haya dado de comisión, puntos, sellos o referidos se ajusta después y aparte, en la parte que le toque.'

const SALE_DE_LA_CAJA =
  'Alguien tiene que entregarle los billetes al cliente; si el local tiene la caja abierta, la salida del cajón queda anotada.'

/**
 * Devolver la venta de una tarjeta de regalo también la apaga (`devolverVentaDeTarjetasEnTx`), y eso es dinero del cliente (Codex dinero r1 B1).
 * `null`: esa cuenta no es de tarjetas o no hay nada que apagar. Si falta iniciar la cancelación, lanza: esa venta todavía no se devuelve.
 */
export async function tarjetasQueSeApagan(venueId: string, orderId: string | null | undefined): Promise<string | null> {
  if (!orderId || (await exigirCancelacionParaDevolverEnTerminal(venueId, orderId)) !== 'IN_PROGRESS') return null
  const { _count, _sum } = await prisma.giftCard.aggregate({
    where: { id: { in: await sobresDeLaCuenta(prisma, orderId) } },
    _count: true,
    _sum: { balance: true },
  })
  return `${_count === 1 ? 'La tarjeta de regalo de esa venta queda desactivada y pierde' : `Las ${_count} tarjetas de regalo de esa venta quedan desactivadas y pierden`} su saldo de ${formatoPesos(_sum.balance ?? 0)}.`
}

const NOMBRE = { select: { firstName: true, lastName: true } } as const
export const CUENTA_CON_DUENA = {
  orderNumber: true,
  customer: NOMBRE,
  orderCustomers: { where: { isPrimary: true }, select: { customer: NOMBRE }, take: 1 },
} satisfies Prisma.OrderSelect
type CuentaConDuena = Prisma.OrderGetPayload<{ select: typeof CUENTA_CON_DUENA }>
/** De quién es la cuenta de la que se devuelve y qué le falta por pagar. */
const CUENTA_QUE_DEVUELVE = {
  ...CUENTA_CON_DUENA,
  status: true,
  paymentStatus: true,
  subtotal: true,
  discountAmount: true,
  serviceChargeAmount: true,
  taxAmount: true,
  contratoDePrecio: true,
  thirdPartyCashDue: true,
  cashTipDue: true,
  payments: { where: { status: TransactionStatus.COMPLETED }, select: { ...PAGO_PARA_SALDO_SELECT, thirdPartyCashAmount: true } },
} satisfies Prisma.OrderSelect

/** Por dónde sale el dinero, dicho como lo dice la persona. */
const comoSeDevuelve = (p: { method: string; tenderLabel?: string | null; externalSource?: string | null }) => {
  const { tenderLabel } = nombreEnElRecibo(p)
  if (tenderLabel) return `por ${tenderLabel}`
  return (p.method !== 'OTHER' && FORMA_DEL_PAGO[p.method.toLowerCase()]) || 'por el mismo medio con que se pagó'
}

/** «$40.00 en efectivo», o «$80.00: $30.00 en efectivo y $50.00 por transferencia» si sale por varios medios. */
function enFormas(
  total: Prisma.Decimal,
  partes: Array<Parameters<typeof comoSeDevuelve>[0] & { monto: Prisma.Decimal; aSaldo?: boolean; como?: string }>,
) {
  const formas = new Map<string, Prisma.Decimal>()
  for (const p of partes) {
    const como = p.como ?? (p.aSaldo ? 'al saldo con que se pagó' : comoSeDevuelve(p))
    formas.set(como, p.monto.plus(formas.get(como) ?? 0))
  }
  if (formas.size === 1) return `${formatoPesos(total)} ${[...formas.keys()][0]}`
  return `${formatoPesos(total)}: ${enLista([...formas].map(([como, monto]) => `${formatoPesos(monto)} ${como}`))}`
}

/** La devolución ya quedó: que falle leer cómo quedó no la vuelve un error, porque la harían dos veces. */
const sinPoderLeerla = (venueId: string) => (err: Error) => {
  logger.warn('[MCP] La devolución quedó y no se pudo leer cómo quedó', { venueId, error: err.message })
  return { message: 'La devolución quedó registrada, pero no pude leer cómo quedó la cuenta. No la repitas: búscala para ver su saldo.' }
}
/** Se encarga con la devolución y corre después: puede tardar, o quedar para que alguien lo revise (Codex dinero r1 B6). */
export const SE_AJUSTA_APARTE = 'Lo que haya dado de comisión, puntos, sellos o referidos se ajusta aparte, y aquí todavía no se confirma.'

/** Lo que quedó después de una devolución, leído de lo guardado y en una sola foto. `aLaTarjeta`: la mandó Stripe, nadie tiene que entregarla. */
type ComoSeDevolvio = { quedan?: number; repone?: boolean; aLaTarjeta?: boolean; yaEstaba?: boolean }
const comoQuedoLaDevolucion = async (venueId: string, refundIds: string[], como: ComoSeDevolvio) =>
  prisma.$transaction(tx => loQueDejoLaDevolucion(tx, venueId, refundIds, como), {
    isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
  })
async function loQueDejoLaDevolucion(
  db: Prisma.TransactionClient,
  venueId: string,
  refundIds: string[],
  { quedan, repone, aLaTarjeta, yaEstaba }: ComoSeDevolvio,
) {
  const filas = await db.payment.findMany({
    where: { venueId, id: { in: refundIds } },
    select: {
      id: true,
      type: true,
      tenderLabel: true,
      tenderType: { select: { systemKind: true } },
      amount: true,
      tipAmount: true,
      reopenedAmount: true,
      ...TENDER_SEMANTICS_SELECT,
      externalSource: true,
      order: { select: { orderNumber: true, remainingBalance: true } },
    },
    take: refundIds.length,
  })
  const devueltas = await conNombreDelCobro(db, venueId, filas)
  const regreso = repone ? await comoQuedaronLasExistencias(db, venueId, { devoluciones: refundIds }) : null
  const volvieron = enCantidades(regreso?.seMovieron ?? [])
  const sinVolver = enRenglones([...(regreso?.porConfirmar ?? []), ...(regreso?.conError ?? [])])
  const total = filas.reduce((s, f) => s.minus(f.amount).minus(f.tipAmount), new Prisma.Decimal(0))
  const enEfectivo = filas.filter(f => paymentCountsAsDrawerCash(f))
  // ve-posteriores: por su llave, si la salida de ESTA devolución quedó anotada, también en una caja ya cerrada.
  const anotadas = enEfectivo.length
    ? await db.cashDrawerEvent.count({ where: { venueId, localId: { in: refundIds.map(cashRefundDrawerLocalId) } } })
    : 0
  const apagadas = await db.giftCardActivity.aggregate({
    where: { type: 'DEACTIVATE', refundPaymentId: { in: refundIds }, giftCard: { venueId } },
    _count: true,
    _sum: { amount: true },
  })
  const message = [
    yaEstaba && YA_ESTABA_DEVUELTO,
    `Devolución registrada: ${enFormas(
      total,
      devueltas.map(f => ({
        ...f,
        como: aLaTarjeta ? 'a la tarjeta del cliente' : undefined,
        monto: f.amount.plus(f.tipAmount).negated(),
      })),
    )}.`,
    // Al repetirla, lo que quedaba es de cuando se hizo: después pudo haber otra (Codex dinero r2 B5).
    quedan
      ? yaEstaba
        ? `Cuando se hizo, quedaban ${formatoPesos(quedan)} de ese pago por devolver.`
        : `De ese pago quedan ${formatoPesos(quedan)} por devolver.`
      : null,
    ...filas
      .filter(f => num(f.reopenedAmount) > 0 && f.order)
      .map(f => `Ahora la cuenta ${f.order!.orderNumber} debe ${formatoPesos(f.order!.remainingBalance)}.`),
    apagadas._count > 0 &&
      `${apagadas._count === 1 ? 'La tarjeta de regalo de esa venta quedó desactivada y perdió' : `Las ${apagadas._count} tarjetas de regalo de esa venta quedaron desactivadas y perdieron`} su saldo de ${formatoPesos(apagadas._sum.amount ?? 0)}.`,
    enEfectivo.length &&
      `La salida ${anotadas === enEfectivo.length ? 'quedó anotada' : `no quedó anotada${anotadas ? ' completa' : ''}`} en la caja. Si todavía no se le da el dinero al cliente, falta entregárselo.`,
    !aLaTarjeta &&
      filas.some(f => !paymentCountsAsDrawerCash(f) && !isGiftCardTenderKind(f.tenderType?.systemKind)) &&
      'Si todavía no se le devuelve al cliente, falta hacerlo.',
    !!volvieron.length && `Regresó a existencias ${nombradas(volvieron)}.`,
    !!sinVolver.length && `Todavía no se confirma que haya regresado a existencias ${nombradas(sinVolver)}.`,
    repone && !volvieron.length && !sinVolver.length && 'No regresó nada a existencias.',
    SE_AJUSTA_APARTE,
  ]
    .filter(Boolean)
    .join(' ')
  // Completos: el mensaje sólo nombra unos (Codex dinero r2 B3).
  return { ...(volvieron.length ? { stock: volvieron } : {}), ...(sinVolver.length ? { stockPending: sinVolver } : {}), message }
}

/** Cómo terminó una devolución que Stripe manda a la tarjeta: sólo lo que ya consta. */
export const comoTerminoEnLaTarjeta = async (venueId: string, r: CardRefundResult) =>
  `${r.replay ? 'Esa devolución ya se había pedido: no se hace otra. ' : ''}${await enQueVaLaDeLaTarjeta(venueId, r)}`
async function enQueVaLaDeLaTarjeta(venueId: string, r: CardRefundResult) {
  if (r.status === 'FAILED') return 'El reembolso no salió: no se movió dinero ni se anotó nada.'
  if (r.cardRefundStatus === 'REVERSED')
    return 'El banco regresó este reembolso: el dinero volvió al Stripe del negocio y al cliente no le llegó. Falta registrar cómo se le devuelve.'
  if (r.cardRefundStatus === 'RESOLVED') return 'El banco regresó este reembolso y ya está registrado cómo se le devolvió al cliente.'
  // Lo pendiente es de Avoqado, no del dinero: quien atiende al cliente necesita saber que ya salió (Codex dinero r1 B7).
  if (r.cardRefundStatus === 'SUCCEEDED')
    return 'Stripe ya le mandó el dinero a la tarjeta del cliente: no se lo des por otro lado. Falta anotarlo en la venta, y se vuelve a intentar solo.'
  if (r.status !== 'RECORDED' || !r.refundId)
    return 'El reembolso a la tarjeta ya está pedido y falta que se confirme que salió. No se lo des por otro lado: le puede llegar dos veces. La venta se ajusta cuando se confirme; si no sale, se avisa al negocio.'
  return (await comoQuedoLaDevolucion(venueId, [r.refundId], { aLaTarjeta: true }).catch(sinPoderLeerla(venueId))).message
}
/** «la cuenta 12 de Ana Prueba»; el nombre, sólo a quien puede ver clientes. */
export function laCuenta(guard: ReturnType<typeof createGuard>, venueId: string, cuenta: CuentaConDuena | null) {
  if (!cuenta) return 'una venta sin cuenta'
  const duena =
    guard.tienePermiso('customers:read', venueId) &&
    nombreVisible(guard, venueId, nombreDeLaClienta(beneficiarioDeLaVenta(cuenta.orderCustomers[0]?.customer, cuenta.customer)))
  return `la cuenta ${cuenta.orderNumber}${duena ? ` de ${duena}` : ''}`
}

/**
 * Qué hacer con las tarjetas de la terminal, en este orden: lo ya devuelto y sin contestar se pregunta ANTES de abrir otra o de confirmar.
 * Al revés, con dos tarjetas de las que basta una, el asistente abriría la segunda y saldría dinero de más.
 */
function queHacerConLasTarjetas(vista: VistaPreviaDelReembolso): { texto: string; paraLaPersona?: string; abrir?: string } {
  const preguntas = vista.terminalCards
    .filter(t => t.state === 'RETURNED' && !t.covered)
    .map(t => {
      const siFue = t.fits
        ? `pide otra vez la vista previa con ${t.refundPaymentId} en \`covers\`${vista.parts ? '; estas `parts` ya no sirven' : ' y no abras otra tarjeta todavía'}`
        : vista.parts
          ? 'NO confirmes: ese dinero ya se devolvió'
          : 'ese dinero ya quedó registrado: descuéntalo y no lo devuelvas otra vez'
      return ` OJO: ya se devolvieron ${enPesos(t.saleCents + t.tipCents)} de una tarjeta de esta cuenta: pregunta si fue por estos productos. Si sí, ${siFue}.`
    })
    .join('')
  const paraLaPersona = vista.terminalCards
    .filter(t => t.state === 'RETURNED' && !t.covered)
    .map(
      t =>
        `OJO: ya se devolvieron ${enPesos(t.saleCents + t.tipCents)} de una tarjeta de esta cuenta. Si fue por estos productos, no confirmes: ${t.fits ? 'dilo y se descuenta' : 'ese dinero ya se devolvió'}.`,
    )
    .join(' ')
  if (vista.reason !== 'NEEDS_TERMINAL') return { texto: preguntas, paraLaPersona }
  const abierta = vista.terminalCards.find(t => t.state === 'OPEN')
  const seguir = abierta
    ? `abre UNA sola tarjeta con refund_card_on_terminal (la del cobro ${abierta.paymentId}, ${enPesos(abierta.saleCents + abierta.tipCents)}; la terminal la devuelve completa) y pide otra vez la vista previa antes de abrir otra`
    : 'quita productos, o devuélvelo por importe: ninguna tarjeta cabe completa en lo elegido'
  return {
    texto: ` Faltan ${enPesos(vista.missingCents ?? 0)}.${preguntas} ${preguntas ? `Si no, ${seguir}` : seguir[0].toUpperCase() + seguir.slice(1)}.`,
    ...(abierta && !preguntas ? { abrir: abierta.paymentId } : {}),
  }
}

/** hz:f240839f:D1: lo pagado con un paquete en un pedido en línea que se cobró en la caja: ¿vuelve solo? */
export const QUE_PASA_CON_EL_CREDITO: Record<CreditoAlDevolver, string> = {
  REGRESA:
    'Cuando toda la venta quede reembolsada antes de que se prepare, lo que pagó con su paquete regresa solo a su paquete; si falta una parte, no regresa. Un reembolso por importe se reparte entre la venta y la propina: para que la venta quede completa, reembolsa completos todos sus cobros.',
  NO_REGRESA: 'Lo que pagó con su paquete NO regresa solo: si se le quiere devolver, se ajusta a mano su saldo en Paquetes de Créditos.',
}

// Friendly tool enums → Prisma enums for manual payments.
const MANUAL_METHOD_MAP: Record<string, PaymentMethod> = {
  cash: PaymentMethod.CASH,
  credit_card: PaymentMethod.CREDIT_CARD,
  debit_card: PaymentMethod.DEBIT_CARD,
  bank_transfer: PaymentMethod.BANK_TRANSFER,
  digital_wallet: PaymentMethod.DIGITAL_WALLET,
  other: PaymentMethod.OTHER,
}
const MANUAL_SOURCE_MAP: Record<string, PaymentSource> = {
  pos: PaymentSource.POS,
  phone: PaymentSource.PHONE,
  web: PaymentSource.WEB,
  app: PaymentSource.APP,
  other: PaymentSource.OTHER,
}
const FORMA_DEL_PAGO: Record<string, string> = {
  cash: 'en efectivo',
  credit_card: 'con tarjeta de crédito',
  debit_card: 'con tarjeta de débito',
  bank_transfer: 'por transferencia',
  digital_wallet: 'con cartera digital',
  other: 'por otro medio',
}
type ConNombre = { firstName: string | null; lastName: string | null } | null | undefined
/** Cómo le dicen a cada estado del pedido en la bandeja. */
const ESTADO_DEL_PEDIDO: Record<OnlineOrderStatus, string> = {
  PENDING_ACCEPTANCE: 'por aceptar',
  AWAITING_ARRIVAL: 'pagado, en espera de que lleguen por él',
  ACCEPTED: 'por entregar',
  READY: 'listo para recoger',
  COMPLETED: 'entregado',
  REJECTED: 'rechazado',
  EXPIRED: 'vencido',
  CANCELLED_BY_CUSTOMER: 'cancelado',
  CANCELLED_BY_STAFF: 'cancelado',
}
type PedidoDeLaCuenta = {
  status: OnlineOrderStatus
  requiresAcceptance: boolean
  salidaDeReservaId: string | null
  arrivedAt: Date | null
}
/**
 * A dónde va el pedido en línea de la cuenta con este dinero (`conciliarPedidoEnLinea` y `revivirFolioSaldadoEnTx`); `null`: no lo mueve. El
 * que nadie tiene que aceptar no cambia con el pago mismo: lo pasa el barrido, en segundos.
 */
function aDondeVaElPedido(
  p: PedidoDeLaCuenta | null | undefined,
  { anulada, pagada, preparables }: { anulada: boolean; pagada: boolean; preparables: boolean },
): string | null {
  if (!p || p.status === 'COMPLETED') return null
  const cerrado = FOLIO_CERRADO.includes(p.status)
  if (!pagada) {
    if (!cerrado) return anulada ? 'Su pedido en línea queda cancelado.' : null
    return `Su pedido en línea sigue ${ESTADO_DEL_PEDIDO[p.status]}${p.requiresAcceptance ? '' : ' mientras la cuenta deba'}.`
  }
  if (p.requiresAcceptance) {
    if (anulada) return 'Su pedido en línea queda como entregado.'
    return cerrado ? `Su pedido en línea sigue ${ESTADO_DEL_PEDIDO[p.status]}.` : null
  }
  if (!cerrado && (p.status !== 'PENDING_ACCEPTANCE' || p.salidaDeReservaId)) return null
  const destino = p.salidaDeReservaId && !p.arrivedAt ? 'por aceptar' : preparables ? 'por entregar' : 'entregado'
  return `En unos segundos, su pedido en línea ${cerrado ? 'vuelve a la bandeja como' : 'pasa a'} «${destino}».`
}

/** «2 Vela», «0.25 L de Leche de almendra». */
export const enCantidades = (cosas: Array<{ name: string; cantidad: Prisma.Decimal; unidad: string | null }>) =>
  cosas.map(c => (c.unidad ? `${cantidadLegible(c.cantidad, c.unidad)} de ${c.name}` : `${c.cantidad} ${c.name}`))
/** «2 Vela», «1 Latte con Almendra», «Queso (0.750 kg)»: juntos los renglones de lo mismo. */
function enRenglones(renglones: RenglonConExistencias[]): string[] {
  const juntos = new Map<string, RenglonConExistencias>()
  for (const r of renglones) {
    const de = [r.producto, r.peso, ...r.extras].join('|')
    juntos.set(de, { ...r, cantidad: r.cantidad.plus(juntos.get(de)?.cantidad ?? 0) })
  }
  return [...juntos.values()].map(
    r =>
      (r.peso ? nombreEnCocina(r.producto, r.cantidad, r.peso) : `${r.cantidad} ${r.producto}`) +
      (r.extras.length ? ` con ${enLista(r.extras)}` : ''),
  )
}

/**
 * Los puntos que daría hoy una venta, y si trae algo que dé sello. Sin programa prendido, nada; y no lo crea (`calculatePointsForAmount` a
 * secas, sí). Sin `orderId`, un cobro suelto: no trae productos, así que con lista de «qué da sello» no da.
 */
export async function loQueGanaHoy(venueId: string, { base, sinSello }: { base: number; sinSello: boolean }, orderId?: string | null) {
  const programa = await prisma.loyaltyConfig.findUnique({
    where: { venueId },
    select: {
      ...{ active: true, stampsEnabled: true },
      ...{ stampEarnProductIds: true, stampEarnCategoryIds: true, stampEarnCategoryProductIds: true },
    },
  })
  if (!programa || base <= 0 || !(await venueHasFeatureAccess(venueId, 'LOYALTY_PROGRAM'))) return { puntos: 0, sello: false }
  const daSello = () =>
    orderId
      ? // `null`: que sí cobra algo ya lo dice `base`; en un pedido de plataforma sus cobros todavía no están.
        ventaCalificaParaSello(prisma, venueId, orderId, programa, undefined, null)
      : !programa.stampEarnProductIds.length && !programa.stampEarnCategoryIds.length
  return {
    puntos: programa.active ? await calculatePointsForAmount(venueId, base) : 0,
    sello: programa.stampsEnabled && !sinSello && (await daSello()),
  }
}
/** Los puntos y sellos que de verdad dio una venta: «605 puntos», «1 sello». */
export async function loQueGano(db: Pick<Prisma.TransactionClient, 'loyaltyTransaction' | 'stampEvent'>, venueId: string, orderId: string) {
  // Una por una: dentro de una transacción van por la misma conexión.
  const puntos = await db.loyaltyTransaction.aggregate({ where: { orderId, type: 'EARN' }, _sum: { points: true } })
  const sellos = await db.stampEvent.aggregate({ where: { venueId, orderId, type: 'EARN' }, _sum: { quantity: true } })
  return [
    puntos._sum.points && cuantos(puntos._sum.points, 'punto', 'puntos'),
    sellos._sum.quantity && cuantos(sellos._sum.quantity, 'sello', 'sellos'),
  ].filter(x => !!x) as string[]
}
/** Cuántos productos se nombran en el mensaje; todos van en `stock` (antes de confirmar, en `preview.stockToReview`). */
const MAX_EXISTENCIAS_EN_EL_MENSAJE = 5
export const nombradas = (todas: string[]) =>
  enLista([
    ...todas.slice(0, MAX_EXISTENCIAS_EN_EL_MENSAJE),
    ...(todas.length > MAX_EXISTENCIAS_EN_EL_MENSAJE ? [`${todas.length - MAX_EXISTENCIAS_EN_EL_MENSAJE} más`] : []),
  ])

/** Cómo quedó la cuenta después del pago, de quién, y qué movió de verdad: lo que la vista previa sólo podía decir «hoy» (hz:39ee10e9:D9).
 * Todo se lee de lo guardado y en una sola foto: con otro pago cayendo en medio, el saldo de antes y las existencias de después contarían
 * algo que nunca pasó. */
const comoQuedo = async (venueId: string, pago: { orderId: string; createdAt: Date }, como: ComoSeDice) =>
  prisma.$transaction(tx => loQueDejoElPago(tx, venueId, pago, como), {
    isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
  })
type ComoSeDice = { quien: (p: ConNombre) => string; esCuenta: boolean; yaEstaba: boolean }
async function loQueDejoElPago(
  db: Prisma.TransactionClient,
  venueId: string,
  { orderId, createdAt }: { orderId: string; createdAt: Date },
  { quien, esCuenta, yaEstaba }: ComoSeDice,
) {
  const nombre = { select: { firstName: true, lastName: true } }
  const cuenta = await db.order.findFirstOrThrow({
    where: { id: orderId, venueId },
    select: {
      orderNumber: true,
      paymentStatus: true,
      remainingBalance: true,
      loyaltyEligibleAt: true,
      loyaltyProcessedAt: true,
      customer: nombre,
      orderCustomers: { where: { isPrimary: true }, select: { customer: nombre }, take: 1 },
      onlineOrder: { select: { status: true, requiresAcceptance: true, salidaDeReservaId: true, arrivedAt: true } },
      _count: { select: { items: { where: { creditPackId: null } } } },
      items: {
        where: { OR: [{ creditPackId: { not: null } }, { giftCardId: { not: null } }] },
        select: {
          productName: true,
          creditPackId: true,
          creditPackPurchase: { select: { id: true } },
          giftCard: { select: { status: true, balance: true, expiresAt: true } },
        },
      },
    },
  })
  const paid = cuenta.paymentStatus === 'PAID'
  const de = beneficiarioDeLaVenta(cuenta.orderCustomers[0]?.customer, cuenta.customer)
  const ganado = await loQueGano(db, venueId, orderId)
  const existencias = await comoQuedaronLasExistencias(db, venueId, { venta: orderId })
  const recomendada = await db.referral.findFirst({
    where: { qualifyingOrderId: orderId, venueId, status: { not: 'VOID' } },
    select: { id: true, status: true, referrerCustomer: nombre },
  })
  // El premio que de verdad se le dio: subir de nivel no siempre trae uno.
  const premio =
    recomendada?.status === 'QUALIFIED' &&
    (await db.referralRewardGrant.count({ where: { venueId, referralId: recomendada.id, status: { not: 'REVOKED' } } })) > 0
  const paquetes = paid && cuenta.onlineOrder?.requiresAcceptance === false ? cuenta.items.filter(i => i.creditPackId) : []
  // Al repetir la confirmación más tarde puede haberse apagado una, gastado o devuelto la venta: se dice como está hoy.
  const sobres = paid ? cuenta.items.flatMap(i => (i.giftCard ? [porQueNoSirve(i.giftCard, new Date())] : [])) : []
  const sinActivar = sobres.filter(motivo => motivo === 'PENDING').length
  const noSirven = sobres.filter(motivo => motivo && motivo !== 'PENDING').length
  const pedido = cuenta.onlineOrder
  // Lo que la cuenta descontó cuando se pagó antes de este pago no es de éste.
  const hoy = existencias && existencias.desde >= createdAt ? existencias : null
  const stock = enCantidades(hoy?.seMovieron ?? [])
  return {
    ...(stock.length ? { stock } : {}),
    account: { orderNumber: cuenta.orderNumber, paid, remaining: num(cuenta.remainingBalance) },
    message: [
      `${yaEstaba ? 'Ese pago ya estaba registrado: no se registra otra vez.' : 'Pago registrado.'} La ${esCuenta ? 'cuenta' : 'venta'} ${cuenta.orderNumber}${de ? ` de ${quien(de)}` : ''} ${paid ? 'quedó pagada' : cuenta.paymentStatus === 'REFUNDED' ? 'hoy está reembolsada' : `todavía debe ${formatoPesos(cuenta.remainingBalance)}`}.`,
      ...paquetes.map(i =>
        i.creditPackPurchase
          ? `Se entregó el paquete «${i.productName}».`
          : `El paquete «${i.productName}» no se entregó: quedó por revisar.`,
      ),
      sinActivar > 0 &&
        (sinActivar > 1
          ? `${sinActivar} tarjetas de regalo no se activaron: quedaron por revisar.`
          : 'Una tarjeta de regalo no se activó: quedó por revisar.'),
      noSirven > 0 &&
        (noSirven > 1 ? `${noSirven} tarjetas de regalo hoy no se pueden usar.` : 'Una tarjeta de regalo hoy no se puede usar.'),
      sobres.length > 0 &&
        !sinActivar &&
        !noSirven &&
        (sobres.length > 1 ? 'Las tarjetas de regalo ya se pueden usar.' : 'La tarjeta de regalo ya se puede usar.'),
      pedido &&
        (aDondeVaElPedido(pedido, { anulada: false, pagada: paid, preparables: !cuenta.items.length || cuenta._count.items > 0 }) ??
          `Su pedido en línea está «${ESTADO_DEL_PEDIDO[pedido.status]}».`),
      ganado.length > 0 && `Ganó ${enLista(ganado)}.`,
      de &&
        paid &&
        cuenta.loyaltyEligibleAt &&
        !cuenta.loyaltyProcessedAt &&
        (ganado.length
          ? 'Lo demás que gane se acredita solo en unos minutos.'
          : 'Su visita y lo que gane se acreditan solos en unos minutos.'),
      stock.length > 0 && `Salieron de existencias ${nombradas(stock)}.`,
      hoy?.nada && 'No salió nada de existencias.',
      !!hoy?.porConfirmar.length && `Todavía no se confirma el descuento completo de ${nombradas(enRenglones(hoy.porConfirmar))}.`,
      !!hoy?.conError.length &&
        `Hubo un error al descontar ${nombradas(enRenglones(hoy.conError))}: hay que revisar en el inventario si salió completo.`,
      paid &&
        recomendada &&
        (recomendada.status === 'QUALIFIED'
          ? `Se cumplió la recomendación de ${quien(recomendada.referrerCustomer)}${premio ? ', que ganó un premio' : ''}.`
          : `La recomendación de ${quien(recomendada.referrerCustomer)} no se cumplió: quedó pendiente.`),
    ]
      .filter(Boolean)
      .join(' '),
  }
}
/** Personas y no nombres: dos fichas que se llaman igual son dos visitas. */
const contados = (nombres: string[]) =>
  [...new Set(nombres)].map(n => {
    const fichas = nombres.filter(x => x === n).length
    return fichas > 1 ? `${n} (${fichas} fichas)` : n
  })
const money2 = (n: number): string => n.toFixed(2) // service expects Decimal-as-string, pesos 1:1

const num = (d: { toString(): string } | null): number => (d == null ? 0 : Number(d))
const round2 = (n: number): number => Math.round(n * 100) / 100

export interface PaymentStatusGroup {
  status: string
  // WHY: refunds are NOT a distinct status — they are Payment rows with status=COMPLETED
  // and type=REFUND (negative amounts). Grouping by status alone hides them inside COMPLETED,
  // so we must also carry `type` to split them out.
  type: string | null
  _count: { _all: number }
  _sum: {
    amount: { toString(): string } | null
    tipAmount: { toString(): string } | null
    /** Redondeo de efectivo (pesos con signo). Opcional: lo trae `list_payments`, no todo lector del resumen. */
    cashRoundingAmount?: { toString(): string } | null
    feeAmount: { toString(): string } | null
    netAmount: { toString(): string } | null
  }
}

export interface PaymentsSummary {
  count: number
  byStatus: Record<string, { count: number; amount: number; tips: number }>
  completed: {
    count: number
    gross: number
    tips: number
    processorFees: number
    net: number
    /** Cobros COMPLETED cuyo costo aún no se calcula (nacidos del webhook, S2): su comisión y su neto son PROVISIONALES. */
    costPendingCount?: number
    netProvisional?: boolean
  }
  // WHY: separate refund line so "¿qué se reembolsó?" is answerable and `completed.gross` is
  // TRUE sales revenue. `amount`/`tips` stay NEGATIVE (money out), as stored on the refund rows.
  refunds: { count: number; amount: number; tips: number }
  /** Cobros COMPLETED de cuentas de tarjetas de regalo dentro de `completed.gross` (abonos incluidos, antes de sus devoluciones): dinero que entró, no venta. */
  giftCardLoads?: { count: number; amount: number }
  /** Sólo cuando `giftCardLoads.count > 0`. */
  note?: string
  /**
   * Redondeo de efectivo (pesos con signo) de TODOS los cobros y reembolsos del filtro, no sólo de las filas listadas: está en el cajón
   * y no es venta ni propina. Sólo existe en efectivo (Codex código r3 #2 y r4 #1).
   */
  cashRounding: number
  /** Sólo cuando `cashRounding ≠ 0`: qué es el ajuste y cómo leer el efectivo sin mezclar medios (la descripción certificada no lo dice). */
  cashRoundingNote?: string
}

/**
 * Pure: shape a Prisma `groupBy(['status','type'])` result into a readable payments summary.
 * `completed` is TRUE sales revenue (type != REFUND); `refunds` is the split-out money-back line;
 * `byStatus` keeps the full breakdown with a synthetic 'REFUND' bucket carved out of COMPLETED.
 *
 * WHY accumulate (not assign): with `type` in the groupBy, one status yields MULTIPLE rows
 * (e.g. COMPLETED×REGULAR, COMPLETED×FAST, COMPLETED×REFUND), so each bucket must sum its rows.
 * The old code assumed one row per status and overwrote — that breaks the moment type is added.
 */
export function buildPaymentsSummary(groups: PaymentStatusGroup[]): PaymentsSummary {
  const out: PaymentsSummary = {
    count: 0,
    byStatus: {},
    completed: { count: 0, gross: 0, tips: 0, processorFees: 0, net: 0 },
    refunds: { count: 0, amount: 0, tips: 0 },
    cashRounding: 0,
  }
  const bump = (key: string, count: number, amount: number, tips: number) => {
    const b = out.byStatus[key] ?? { count: 0, amount: 0, tips: 0 }
    out.byStatus[key] = { count: b.count + count, amount: round2(b.amount + amount), tips: round2(b.tips + tips) }
  }
  for (const g of groups) {
    const amount = round2(num(g._sum.amount))
    const tips = round2(num(g._sum.tipAmount))
    out.count += g._count._all
    // Modern refunds: status=COMPLETED + type=REFUND, negative amount. Route them to their OWN
    // line and a synthetic 'REFUND' byStatus bucket — never into `completed` (that was the bug).
    // El redondeo cuenta en los mismos renglones que la fórmula del efectivo (cobros completados y reembolsos), nunca en un fallido.
    const esReembolso = g.type === PaymentType.REFUND || g.status === TransactionStatus.REFUNDED
    // Un reembolso que falló o sigue en proceso no devolvió nada: su propio renglón, sin restarle a los cobros fallidos (hz:2949dded:D3).
    if (g.type === PaymentType.REFUND && g.status !== TransactionStatus.COMPLETED && g.status !== TransactionStatus.REFUNDED) {
      bump(`REFUND_${g.status}`, g._count._all, amount, tips)
      continue
    }
    if (esReembolso || g.status === TransactionStatus.COMPLETED) {
      out.cashRounding = round2(out.cashRounding + num(g._sum.cashRoundingAmount ?? null))
    }
    if (esReembolso) {
      out.refunds.count += g._count._all
      out.refunds.amount = round2(out.refunds.amount + amount)
      out.refunds.tips = round2(out.refunds.tips + tips)
      bump('REFUND', g._count._all, amount, tips)
      continue
    }
    bump(g.status, g._count._all, amount, tips)
    if (g.status === 'COMPLETED') {
      out.completed = {
        count: out.completed.count + g._count._all,
        gross: round2(out.completed.gross + amount),
        tips: round2(out.completed.tips + tips),
        processorFees: round2(out.completed.processorFees + num(g._sum.feeAmount)),
        net: round2(out.completed.net + num(g._sum.netAmount)),
      }
    }
  }
  if (out.cashRounding !== 0) {
    // Codex código r4 #1: el resumen agrupa TODOS los medios del filtro; una fórmula «del efectivo» sobre completed/refunds sumaría la
    // tarjeta ($40.00 en efectivo + $100 con tarjeta daba $140). La nota sólo dice qué es el ajuste y cómo leer el efectivo sin mezclar.
    // Codex código r5 #1: tampoco «filtra por method=cash para el total del cajón»: la máquina de efectivo también es CASH y su dinero
    // no está en el cajón ($40.00 de cajón + $100 de máquina daba $140). Lo del cajón lo contestan las herramientas de caja.
    out.cashRoundingNote = `cashRounding = ${formatoPesos(out.cashRounding)} es el total del ajuste de redondeo de efectivo (con signo) de estos cobros; no es venta ni propina. completed y refunds incluyen todos los medios del filtro, y method CASH incluye también la máquina de efectivo, cuyo dinero no está en el cajón. El efectivo de un cobro es amount + tip + cashRounding de su fila. Lo que hay en el cajón lo dan get_cash_drawer_status y cash_closeout, no esta lista.`
  }
  return out
}

/**
 * Codex R1 (P2): `feeAmount`/`netAmount` de un cobro con el costo PENDIENTE son 0 / bruto y se publicaban como definitivos.
 * Se declara cuántos hay y que el neto es provisional mientras alguno espere su costo.
 */
export function conCostoPendiente(summary: PaymentsSummary, costPendingCount: number): PaymentsSummary {
  const pendientes = Number.isFinite(costPendingCount) ? Math.max(0, Math.trunc(costPendingCount)) : 0
  return { ...summary, completed: { ...summary.completed, costPendingCount: pendientes, netProvisional: pendientes > 0 } }
}

/**
 * La lista de cobros es DINERO: el cobro de una venta de tarjetas de regalo se queda en ella. Pero `completed.gross` lo incluye y no es
 * venta, así que el resumen dice cuánto es (y, si hay alguna, lo aclara en la nota) para que el asistente no lo cuente como lo vendido.
 */
export function conCargasDeTarjetas(summary: PaymentsSummary, cargas: { count: number; amount: number }): PaymentsSummary {
  const count = Number.isFinite(cargas.count) ? Math.max(0, Math.trunc(cargas.count)) : 0
  const amount = count > 0 && Number.isFinite(cargas.amount) ? round2(cargas.amount) : 0
  return {
    ...summary,
    giftCardLoads: { count, amount },
    ...(count > 0
      ? {
          note: `completed.gross incluye ${formatoPesos(amount)} cobrados en cuentas de tarjetas de regalo (abonos incluidos; sus devoluciones van en refunds); eso no es venta.`,
        }
      : {}),
  }
}

const STATUS_MAP: Record<string, TransactionStatus> = {
  completed: TransactionStatus.COMPLETED,
  refunded: TransactionStatus.REFUNDED,
  failed: TransactionStatus.FAILED,
  pending: TransactionStatus.PENDING,
  processing: TransactionStatus.PROCESSING,
}

/** Los cobros que suma `summary.completed`. `type` puede ser NULL en uno viejo y un `not` a secas lo escondía (hz:2949dded:D5). */
const COBRO_COMPLETADO = {
  status: TransactionStatus.COMPLETED,
  OR: [{ type: null }, { type: { not: PaymentType.REFUND } }],
} satisfies Prisma.PaymentWhereInput

function statusWhere(status?: string) {
  if (!status || status === 'all') return {}
  // Two refund representations coexist in production:
  // - current: status=COMPLETED + type=REFUND
  // - legacy/mobile: status=REFUNDED + type=REGULAR
  // Un reembolso que falló no reembolsó nada: sale con `failed` y con `all`, no aquí (hz:2949dded:D3).
  if (status === 'refunded') {
    return { OR: [{ type: PaymentType.REFUND, status: TransactionStatus.COMPLETED }, { status: TransactionStatus.REFUNDED }] }
  }
  // A current refund is technically COMPLETED, but callers asking for completed payments mean sales.
  if (status === 'completed') return COBRO_COMPLETADO
  return { status: STATUS_MAP[status] }
}
const METHOD_MAP: Record<string, PaymentMethod> = {
  cash: PaymentMethod.CASH,
  credit_card: PaymentMethod.CREDIT_CARD,
  debit_card: PaymentMethod.DEBIT_CARD,
  digital_wallet: PaymentMethod.DIGITAL_WALLET,
  bank_transfer: PaymentMethod.BANK_TRANSFER,
  crypto: PaymentMethod.CRYPTOCURRENCY,
  other: PaymentMethod.OTHER,
}

/** Codex R12-16: la marca por pago, leída del JSON del procesador (sólo la marca sale del MCP; nunca el JSON entero). */
export function costoPendienteDe(processorData: unknown): boolean {
  return (
    !!processorData &&
    typeof processorData === 'object' &&
    !Array.isArray(processorData) &&
    (processorData as { costPending?: unknown }).costPending === true
  )
}

/**
 * hz:39ee10e9:D6. La llave es única en la base: si ya tiene su movimiento, el servicio lo reconoce y lo contesta sin devolver otra vez, y se
 * dice que ya estaba. El catálogo deja pasar una confirmación YA VENCIDA (`confirmacionVencida`) sólo para eso; sin movimiento, aquí se corta.
 */
const yaDejoSuMovimiento = async (venueId: string, idempotencyKey: string) =>
  !!(await prisma.payment.findUnique({ where: { venueId_idempotencyKey: { venueId, idempotencyKey } }, select: { id: true } }))
const VENCIO_SIN_DEVOLVER = () =>
  text({
    ok: false,
    needsInput: true,
    code: 'CONFIRMATION_EXPIRED',
    error: 'Esta confirmación ya venció y no hay ninguna devolución registrada con ella: pide otra vista previa.',
  })
/** Quien repite perdió la respuesta: se le dice que ya estaba y, además, todo lo que decía la primera (Codex dinero r1 B5). */
const YA_ESTABA_DEVUELTO = 'Esta devolución ya estaba registrada: no la registres otra vez.'

export function registerPaymentTools(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)

  server.tool(
    'get_cash_payment_by_key',
    'Read the recorded cash payment for an exact payment reference in a venue you can access. Returns null when no completed eligible payment is found. Amounts and current remaining balance are in pesos. This lookup does not collect money or create a receipt.',
    {
      venueId: z.string().describe('Venue whose payment to read (must be in your scope)'),
      idempotencyKey: z
        .string({ invalid_type_error: 'El folio del cobro debe ser un texto' })
        .min(1, 'El folio del cobro es requerido')
        .max(64, 'El folio del cobro admite hasta 64 caracteres')
        .describe('Exact original payment reference'),
    },
    async ({ venueId, idempotencyKey }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('payments:read', venueId)
      const proof = await getCashPaymentByKey(venueId, idempotencyKey)
      if (!proof) return text({ ok: true, payment: null })
      const { amountCents, tipCents, cashRetainedCents, cashRoundingCents, remainingBalanceCents, deliveryCashAllocation, ...identity } =
        proof
      return text({
        ok: true,
        payment: {
          ...identity,
          amount: amountCents / 100,
          tipAmount: tipCents / 100,
          cashRetained: cashRetainedCents / 100,
          // Redondeo de efectivo: el ajuste del cajón (pesos con signo), ya incluido en `cashRetained`.
          cashRounding: cashRoundingCents / 100,
          remainingBalance: remainingBalanceCents / 100,
          ...(deliveryCashAllocation
            ? {
                deliveryCashAllocation: {
                  sale: deliveryCashAllocation.saleCents / 100,
                  tip: deliveryCashAllocation.tipCents / 100,
                  thirdParty: deliveryCashAllocation.thirdPartyCents / 100,
                },
              }
            : {}),
        },
      })
    },
  )

  server.tool(
    'payments_by_device',
    'How much each device took in a venue you can access, over a date range (default last 7 days): one row per payment terminal (TPV) or POS tablet/PC, plus `noDevice` for payments that did not come through a device of this venue (payment links, the dashboard, POS sales recorded before the device field existed, a deleted device). A card charge sent from the POS to a terminal counts on the TERMINAL that read the card; a refund counts on the device where it was recorded (a dashboard refund in `noDevice`). Per device, `byTab` gives the SAME figures as the dashboard Payments page cards for that date range filtered ONLY by «Aparato» (no method, source, waiter, account, search or amount filters), one entry per tab: `all`, `completed`, `pending`, `refunded`, each with `count`, `totalCollected` (amount + tips; modern refunds are negative rows) and `netSales` (amount only). A failed payment or refund is included in `count` but adds no money. A device moved to another venue comes back with `name: null` and `movedToAnotherVenue: true`. The legacy QR bridge is not included, nor is «Pagado en línea» (a reservation deposit paid online and applied to its account at check-in): no device took that money. Answers "¿cuánto vendió la terminal 2?", "¿qué caja cobró más?". Pass venueId; optionally fromDate/toDate (YYYY-MM-DD, venue-local, toDate inclusive).',
    {
      venueId: z.string().describe('Venue whose payments to read (must be in your scope)'),
      fromDate: z.string().optional().describe('Start date YYYY-MM-DD (default: 7 days ago)'),
      toDate: z.string().optional().describe('End date YYYY-MM-DD, inclusive (default: today)'),
    },
    async ({ venueId, fromDate, toDate }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('payments:read', venueId) // la misma puerta que la página Pagos
      const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
      const tz = venue?.timezone || 'America/Mexico_City'
      // Días de NEGOCIO (4:00 a. m. a 3:59:59.999, hz:117e7d39:D6) en la zona del negocio (y 400 para una fecha irreal): el mismo
      // ayudante que las demás herramientas.
      const { from: start, to: end } = parseDbDateRange(fromDate, toDate, tz, 7, HORA_DE_CORTE)

      // El aparato de un cobro: el de la TPV (`terminalId`) o el del POS por su uid EN ESTE negocio; si no, ninguno. Es la
      // misma regla que el filtro «Aparato» de Pagos (`aparatosWhere`). Mismo alcance base que la página (`paymentsSqlScope`),
      // y las pestañas con la misma regla que el DASHBOARD (`paymentTabOfRow`).
      const rows = await prisma.$queryRaw<Array<{ deviceId: string | null; tab: string; count: number; amount: unknown; tips: unknown }>>`
        SELECT COALESCE(p."terminalId", t."id") AS "deviceId",
               CASE WHEN p."type"::text = 'REFUND' OR p."status"::text = 'REFUNDED' THEN 'refunded'
                    WHEN p."status"::text = 'COMPLETED' THEN 'completed'
                    WHEN p."status"::text IN ('PENDING', 'PROCESSING') THEN 'pending'
                    ELSE 'other' END AS "tab",
               COUNT(*)::int AS "count",
               -- Lo que falló se cuenta, pero no suma ni resta: no se completó (hz:2949dded:D4; igual en paymentCardsForTab del DASHBOARD).
               COALESCE(SUM(p."amount") FILTER (WHERE p."status"::text <> 'FAILED'), 0) AS "amount",
               COALESCE(SUM(p."tipAmount") FILTER (WHERE p."status"::text <> 'FAILED'), 0) AS "tips"
        FROM "Payment" p
        LEFT JOIN "Terminal" t ON t."venueId" = p."venueId" AND t."deviceUid" = p."createdByDeviceUid"
        WHERE ${paymentsSqlScope(venueId, { startDate: start.toISOString(), endDate: end.toISOString() })}
          -- hz:fa9494ad:D14 (#10): el check-in desde la tablet le estampa su aparato, pero ese dinero se pagó al reservar.
          AND ${sqlPaymentIsNotReservationPrepayment('p')}
        GROUP BY 1, 2
      `
      const ids = Array.from(new Set(rows.map(r => r.deviceId).filter((id): id is string => Boolean(id))))
      const terminales =
        ids.length > 0
          ? await prisma.terminal.findMany({
              where: { id: { in: ids } },
              select: { id: true, name: true, type: true, venueId: true },
              take: ids.length,
            })
          : []
      const porId = new Map(terminales.map(t => [t.id, t]))

      type Cifras = { count: number; totalCollected: number; netSales: number }
      type PorPestana = Record<'all' | 'completed' | 'pending' | 'refunded', Cifras>
      const vacia = (): PorPestana => ({
        all: { count: 0, totalCollected: 0, netSales: 0 },
        completed: { count: 0, totalCollected: 0, netSales: 0 },
        pending: { count: 0, totalCollected: 0, netSales: 0 },
        refunded: { count: 0, totalCollected: 0, netSales: 0 },
      })
      const sumar = (c: Cifras, count: number, amount: number, tips: number): Cifras => ({
        count: c.count + count,
        totalCollected: round2(c.totalCollected + amount + tips),
        netSales: round2(c.netSales + amount),
      })
      const porAparato = new Map<string | null, PorPestana>()
      for (const r of rows) {
        const f = porAparato.get(r.deviceId) ?? vacia()
        const amount = Number(r.amount) || 0
        const tips = Number(r.tips) || 0
        f.all = sumar(f.all, r.count, amount, tips) // «Todos» lo cuenta todo, como la pestaña (lo FAILED, sin importe)
        if (r.tab !== 'other') f[r.tab as keyof PorPestana] = sumar(f[r.tab as keyof PorPestana], r.count, amount, tips)
        porAparato.set(r.deviceId, f)
      }
      const devices = Array.from(porAparato.entries())
        .filter(([id]) => id !== null)
        .map(([id, byTab]) => {
          const t = porId.get(id as string)
          // Una terminal ya trasladada a otro negocio sale sin nombre (`movedToAnotherVenue`): no se enseña el de allá.
          const visto = t ? aparatoVisto(venueId, t) : { id: id as string, name: null }
          return {
            deviceId: id,
            name: visto.name,
            type: t?.type ?? null,
            ...(t && t.venueId !== venueId ? { movedToAnotherVenue: true } : {}),
            byTab,
          }
        })
        .sort((a, b) => b.byTab.completed.totalCollected - a.byTab.completed.totalCollected)

      return text({
        venueId,
        window: { from: start.toISOString(), to: end.toISOString(), timezone: tz },
        devices,
        noDevice: porAparato.get(null) ?? vacia(),
      })
    },
  )

  server.tool(
    'list_payments',
    'Individual payments/transactions for a venue you can access, over a date range (default last 7 days): each payment\'s amount, tip, method (cash/card/…), type (REGULAR/FAST/REFUND/…), card brand, status (completed/refunded/failed/…), processor fee & net deposited, who processed it, terminal, and order number. Each row carries `costPending` / `feeProvisional`: a card payment whose transaction cost has not converged yet (its fee is still being accredited) shows `processorFee` 0 and `net` = gross PROVISIONALLY — do not read those two figures as final until `costPending` is false; the summary\'s `costPendingCount`/`netProvisional` say how many, the rows say WHICH. New card payments may include `internationalityShadow`: the issuer-country result for the card; its `authoritativeForMoney` says whether that result decided the card-type rate of THIS payment (true when the card chip or an issuer-verified BIN gave the issuing country — DOMESTIC or INTERNATIONAL — on payments classified since 2026-11; false = observational only: older rows, UNKNOWN, or a country reported only by the processor, where the flag sent by the terminal applied). The summary splits money three ways: `completed` = TRUE sales revenue (refunds excluded), `refunds` = money returned to customers (amount/tips are NEGATIVE), and `byStatus` (with a normalized REFUND bucket). Modern refunds carry status=COMPLETED + type=REFUND; legacy refunds carry status=REFUNDED. For total cash movement before processor fees, sum completed.gross + completed.tips + refunds.amount + refunds.tips. Answers "¿qué pagos se reembolsaron?", "¿hubo cobros fallidos hoy?", "¿cuánto pagué de comisión al procesador?". Pass venueId; optionally status, method, fromDate/toDate (YYYY-MM-DD).',
    {
      venueId: z.string().describe('Venue whose payments to read (must be in your scope)'),
      status: z
        .enum(['completed', 'refunded', 'failed', 'pending', 'processing', 'all'])
        .optional()
        .describe("Filter by status (default 'all' — the summary always breaks down every status)"),
      method: z
        .enum(['cash', 'credit_card', 'debit_card', 'digital_wallet', 'bank_transfer', 'crypto', 'other'])
        .optional()
        .describe('Filter by payment method'),
      fromDate: z.string().optional().describe('Start date YYYY-MM-DD (default: 7 days ago)'),
      toDate: z.string().optional().describe('End date YYYY-MM-DD (default: today)'),
      limit: z.number().int().positive().max(100).optional().describe('Max payments to list (default 25, newest first)'),
    },
    async ({ venueId, status, method, fromDate, toDate, limit }) => {
      const base = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('payments:read', venueId) // read gate — mirror the dashboard's checkPermission
      const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
      const tz = venue?.timezone || 'America/Mexico_City'
      // Días de NEGOCIO (hz:117e7d39:D6): de las 4:00 a. m. a 3:59:59.999 a. m. del día siguiente; el cobro de la 1:30 a. m. es del día anterior.
      const { from: start, to: end } = parseDbDateRange(fromDate, toDate, tz, 7, HORA_DE_CORTE)
      const where = {
        ...base,
        createdAt: { gte: start, lte: end },
        ...statusWhere(status),
        ...(method ? { method: METHOD_MAP[method] } : {}),
      }
      // hz:fa9494ad:D14: «Pagado en línea» (el anticipo de una reserva aplicado a su cuenta) y su reverso no movieron dinero ese día:
      // fuera del resumen, dentro de la lista (marcados). En `AND`: `statusWhere` ya puede traer un `OR`.
      const whereDinero = { ...where, AND: [WHERE_PAYMENT_IS_NOT_RESERVATION_PREPAYMENT] }
      // Fuera del `count({…})` y con su tipo: escrito adentro, TypeScript 5.8 (el del build) no lo acepta aunque el 7 sí.
      const cobrosEnEspera: Prisma.PaymentWhereInput = {
        AND: [whereDinero, COBRO_COMPLETADO, { processorData: { path: ['costPending'], equals: true } }],
      }

      const [groups, payments, costPendingCount, cargasDeTarjetas] = await Promise.all([
        prisma.payment.groupBy({
          // WHY by status AND type: refunds are type=REFUND under status=COMPLETED — grouping by
          // status alone folded them into `completed` invisibly. `type` lets us split them out.
          by: ['status', 'type'],
          where: whereDinero,
          _count: { _all: true },
          _sum: { amount: true, tipAmount: true, cashRoundingAmount: true, feeAmount: true, netAmount: true },
        }),
        prisma.payment.findMany({
          where,
          select: {
            id: true,
            status: true,
            type: true,
            method: true,
            tenderLabel: true,
            externalSource: true,
            source: true,
            amount: true,
            tipAmount: true,
            cashRoundingAmount: true,
            feeAmount: true,
            netAmount: true,
            cardBrand: true,
            internationalityStatus: true,
            internationalitySource: true,
            internationalityClassificationVersion: true,
            issuerCountryCode: true,
            processor: true,
            createdAt: true,
            // Codex R12-16: la marca `costPending` viaja POR PAGO (sale de aquí; el JSON entero no se expone).
            processorData: true,
            processedBy: { select: { firstName: true, lastName: true } },
            terminal: { select: { name: true } },
            order: { select: { orderNumber: true, ...DE_QUE_ENCARGO } },
            tenderType: { select: { systemKind: true } },
          },
          orderBy: { createdAt: 'desc' },
          take: limit ?? 25,
        }),
        // Codex R1 (P2): un Payment nacido del webhook lleva el costo PENDIENTE (S2). Su comisión 0 / neto bruto son
        // PROVISIONALES y así se dice: se cuentan aparte para no publicarlos como definitivos. Los mismos cobros que `completed` y el MISMO
        // filtro del listado (AND, no un spread: con `status=failed` el resumen no trae cobros completados y éste tampoco).
        prisma.payment.count({
          where: cobrosEnEspera,
        }),
        // Lo que hay de venta de tarjetas de regalo en `completed.gross`: igual, los mismos cobros que ese renglón.
        prisma.payment.aggregate({
          where: { AND: [whereDinero, COBRO_COMPLETADO, { order: WHERE_ORDEN_DE_TARJETAS }] },
          _sum: { amount: true },
          _count: { _all: true },
        }),
      ])

      return text({
        venueId,
        window: { start: start.toISOString(), end: end.toISOString() },
        timezone: tz,
        summary: {
          ...conCargasDeTarjetas(conCostoPendiente(buildPaymentsSummary(groups as PaymentStatusGroup[]), costPendingCount), {
            count: cargasDeTarjetas._count._all,
            amount: num(cargasDeTarjetas._sum.amount),
          }),
          // La descripción certificada no lo dice: la nota explica la marca de los renglones que el resumen no suma.
          ...(payments.some(p => isReservationPrepaymentTenderKind(p.tenderType?.systemKind))
            ? {
                prepaidOnlineNote:
                  'Los renglones con prepaidOnline son «Pagado en línea»: el anticipo de una reserva aplicado a su cuenta al llegar, o su reverso al deshacer la llegada. El cliente lo pagó en línea al reservar; no entró ni salió dinero aquí y no está en los totales de summary.',
              }
            : {}),
        },
        count: payments.length,
        payments: (await conNombreDelCobro(prisma, venueId, payments)).map(p => ({
          id: p.id,
          ...(isReservationPrepaymentTenderKind(p.tenderType?.systemKind) ? { prepaidOnline: true } : {}),
          status: p.status, // COMPLETED | REFUNDED | FAILED | PENDING | PROCESSING
          type: p.type, // REGULAR | FAST | REFUND | ... (modern refunds are COMPLETED+REFUND)
          method: p.method,
          ...nombreEnElRecibo(p), // `tenderLabel`: con qué se pagó un OTHER («Tarjeta de regalo»)
          ...mesesEnElRecibo(p.processorData), // `installments`: a cuántos meses sin intereses; de contado no viene
          source: p.source,
          amount: num(p.amount),
          tip: num(p.tipAmount),
          // Redondeo de efectivo (pesos con signo): el cajón recibió amount + tip + cashRounding. No es venta.
          cashRounding: num(p.cashRoundingAmount),
          processorFee: num(p.feeAmount),
          net: num(p.netAmount), // what actually lands after the processor fee
          // Codex R12-16: POR PAGO — `true` = el costo todavía no converge: `processorFee` y `net` son PROVISIONALES.
          costPending: costoPendienteDe(p.processorData),
          feeProvisional: costoPendienteDe(p.processorData),
          cardBrand: p.cardBrand ?? null, // brand only — maskedPan/authorizationNumber are redacted (SENSITIVE_PAYMENT_FIELDS)
          internationalityShadow: p.internationalityStatus
            ? {
                status: p.internationalityStatus,
                source: p.internationalitySource,
                issuerCountryCode: p.issuerCountryCode,
                // v2 (D3, 10-nov-2026): el país del chip o un BIN verificado decidió la tarifa de este cobro; v1, UNKNOWN y lo que
                // sólo reportó el procesador son observación.
                authoritativeForMoney:
                  (p.internationalityClassificationVersion ?? 1) >= 2 &&
                  decidesMoney({ status: p.internationalityStatus, source: p.internationalitySource ?? 'NONE' }),
              }
            : null,
          processor: p.processor,
          processedBy: p.processedBy ? `${p.processedBy.firstName} ${p.processedBy.lastName}`.trim() : null,
          terminal: p.terminal?.name ?? null,
          orderNumber: p.order?.orderNumber ?? null,
          ...encargoDelCobro(p.order), // `workOrder`: de qué encargo es el abono; sólo viene si es de uno
          at: p.createdAt.toISOString(),
        })),
      })
    },
  )

  // Task 12 de la B (MCP en sync): C2 «buscar un cobro por su monto» + C7 «si la venta de ese cobro tiene factura». Sólo modo libre.
  server.tool(
    'find_payment_by_amount',
    'Find the payments of an exact amount in one day for a venue you can access: it matches the sale amount, or the sale plus tip, to the cent. Returns time, amount, tip, method, card brand and status, and whether the sale of each payment is invoiced when you can see invoices; never references or card digits. Answers "¿entró un cobro de $850 hoy?" and "¿ya tiene factura?". Pass venueId and amount; optionally date (YYYY-MM-DD, default today in the venue timezone).',
    {
      venueId: z.string().describe('Venue whose payments to search (must be in your scope)'),
      amount: z
        .number()
        .positive()
        .multipleOf(0.01)
        .max(9_999_999.99)
        .describe('Exact amount in pesos, up to 2 decimals: the sale, or the sale plus tip (e.g. 850 or 850.50)'),
      date: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/, 'Usa el formato AAAA-MM-DD')
        // 2026-02-30 pasa el patrón y no es un día (se correría a marzo).
        .refine(d => {
          const t = new Date(`${d}T00:00:00Z`)
          return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d
        }, 'Esa fecha no existe')
        .optional()
        .describe('Day YYYY-MM-DD (default: today in the venue timezone)'),
    },
    async ({ venueId, amount, date }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('payments:read', venueId) // the panel's Pagos gate
      const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
      const tz = venue?.timezone || 'America/Mexico_City'
      // El día de NEGOCIO de la sucursal (hz:117e7d39:D6), de las 4:00 a. m. a 3:59:59.999 a. m. del día siguiente, en su zona: nunca la
      // zona del proceso, y 23 o 25 h la noche que cambia la hora. Sin fecha, el de hoy (a la 1:30 a. m. todavía es ayer).
      const day = date ?? hoyDeNegocio(tz)
      const exact = new Prisma.Decimal(amount).toDecimalPlaces(2)
      const found = await findPaymentsByAmount(venueId, {
        amount: exact,
        windows: [{ from: inicioDelDiaDeNegocio(day, tz), to: finDelDiaDeNegocio(day, tz) }],
        take: 5,
      })
      // La factura, sólo con los candados de la lista de ventas del panel (`orders:read`, `cfdi:view`, la función CFDI) y con 5 cobros
      // o menos (C7). Sin alguno, el campo no viene y no se lee ninguna factura. Si el plan no se puede resolver, falla cerrado como el
      // panel (`puedeVerFacturas`): los cobros salen sin la factura, y el log lleva sólo el nombre del error.
      const cfdiEntitled = async () => {
        try {
          return (await planGateMessage(venueId, 'CFDI', 'La facturación (CFDI)')) === null
        } catch (error) {
          logger.warn('[MCP] find_payment_by_amount: no se pudo resolver la función CFDI; los cobros salen sin la factura', {
            errorName: error instanceof Error ? error.name : typeof error,
          })
          return false
        }
      }
      const invoices =
        found.total <= 5 && guard.tienePermiso('orders:read', venueId) && guard.tienePermiso('cfdi:view', venueId) && (await cfdiEntitled())
          ? await invoiceStateOfOrders(venueId, [...new Set(found.rows.flatMap(r => (r.orderId ? [r.orderId] : [])))])
          : null
      return text({
        amount: exact.toNumber(),
        date: day,
        total: found.total,
        payments: found.rows.map(r => ({
          time: fmtTime(r.createdAt, tz), // HH:mm in the venue timezone
          amount: num(r.amount),
          tip: num(r.tipAmount),
          method: r.method,
          cardBrand: r.cardBrand, // la marca sí, ningún dígito de la tarjeta: como `list_payments` (maskedPan va en SENSITIVE_PAYMENT_FIELDS)
          status: r.status,
          // NONE = la venta no tiene factura que cuente (`Payment.orderId` es obligatorio; el `?` sólo es del tipo de la lectura).
          ...(invoices ? { invoice: (r.orderId && invoices.get(r.orderId)) || 'NONE' } : {}),
        })),
        // La lectura no ve los cobros QR del sistema anterior (`findPaymentsByAmount`: quien llama lo dice), como C2 y C7.
        ...(sumsLegacyQrPayments(venueId) ? { note: 'No incluye los cobros QR del sistema anterior.' } : {}),
      })
    },
  )

  server.tool(
    'list_refunds',
    'Refunds ISSUED for a venue you can access, over a date range (default last 7 days). Mirrors the dashboard "Reembolsos" report. Each refund: amount given back (sale + tip, as positive magnitudes), payment method, reason (RETURNED_GOODS/ACCIDENTAL_CHARGE/CANCELLED_ORDER/FRAUDULENT_CHARGE/OTHER), free-text note, the original order number, who processed it, and when. Plus totals (count + total refunded) and a breakdown BY REASON. Use this for "¿cuánto devolvimos esta semana?", "¿por qué se hicieron los reembolsos?", "¿quién procesó los reembolsos?". Each row also carries `refundState` (NONE/PARTIAL/FULL) for the WHOLE original sale — the sale itself is never rewritten (it stays COMPLETED/PAID; the Mexican CFDI de Egreso requires preserving the original sale), so refundState is how you tell a fully-returned sale from a partial one. `list_payments` with status=refunded surfaces both modern and legacy refund rows; use this tool when reason/note/original-payment metadata is required. Pass venueId; optionally fromDate/toDate (YYYY-MM-DD).',
    {
      venueId: z.string().describe('Venue whose refunds to read (must be in your scope)'),
      fromDate: z.string().optional().describe('Start date YYYY-MM-DD (default: 7 days ago)'),
      toDate: z.string().optional().describe('End date YYYY-MM-DD (default: today)'),
      limit: z.number().int().positive().max(100).optional().describe('Max refunds to list (default 25, newest first)'),
    },
    async ({ venueId, fromDate, toDate, limit }) => {
      const base = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('payments:read', venueId) // read gate — mirror the dashboard's checkPermission
      const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
      const tz = venue?.timezone || 'America/Mexico_City'
      // Días de NEGOCIO (hz:117e7d39:D6), como `list_payments`.
      const { from: start, to: end } = parseDbDateRange(fromDate, toDate, tz, 7, HORA_DE_CORTE)
      const where = {
        ...base,
        type: PaymentType.REFUND,
        status: TransactionStatus.COMPLETED, // como el reporte «Reembolsos»: el que falló no devolvió nada (hz:2949dded:D3)
        createdAt: { gte: start, lte: end },
        // hz:fa9494ad:D14: como el reporte «Reembolsos», sin el reverso del anticipo «Pagado en línea» («Deshacer llegada»): no le
        // devolvió nada al cliente (el dinero sigue en la reserva).
        AND: [WHERE_PAYMENT_IS_NOT_RESERVATION_PREPAYMENT],
      }

      const [rows, porMotivo] = await Promise.all([
        prisma.payment.findMany({
          where,
          take: limit ?? 25,
          select: {
            id: true,
            amount: true,
            tipAmount: true,
            status: true,
            method: true,
            createdAt: true,
            processorData: true,
            processedBy: { select: { firstName: true, lastName: true } },
            order: {
              select: {
                ...DE_QUE_ENCARGO,
                orderNumber: true,
                // Needed by summarizeRefunds below to report the SALE's refund state.
                // 🔴 Sólo los COMPLETED: un cobro o un reembolso PENDING/FAILED no movió dinero,
                // y contarlo desplaza el estado (diría PARTIAL una venta ya devuelta por completo).
                // Mismo filtro y mismos campos que order.mobile.service.ts — si divergen, el MCP
                // y la app reportan estados distintos para la misma venta.
                payments: {
                  where: { status: TransactionStatus.COMPLETED },
                  select: { amount: true, tipAmount: true, type: true, reopenedAmount: true, reopenedTipAmount: true },
                },
              },
            },
          },
          orderBy: { createdAt: 'desc' },
        }),
        // El resumen es de TODO el periodo, no de los renglones listados: con 40 reembolsos y 25 en la lista, el asistente contestaba la
        // suma de 25 como si fuera lo devuelto (hz:2949dded:D5). Mismo filtro que `where`; en SQL porque Prisma no agrupa por un campo JSON.
        prisma.$queryRaw<Array<{ reason: string; count: number; amount: unknown }>>`
          SELECT CASE WHEN jsonb_typeof(p."processorData"->'refundReason') = 'string' THEN p."processorData"->>'refundReason' ELSE 'UNKNOWN' END AS "reason",
                 COUNT(*)::int AS "count",
                 SUM(ABS(p."amount") + ABS(COALESCE(p."tipAmount", 0))) AS "amount"
          FROM "Payment" p
          WHERE p."venueId" = ${venueId} AND p."type" = 'REFUND' AND p."status" = 'COMPLETED'
            AND p."createdAt" >= ${utcTs(start)} AND p."createdAt" <= ${utcTs(end)}
            AND ${sqlPaymentIsNotReservationPrepayment('p')}
          GROUP BY 1 ORDER BY 3 DESC`,
      ])

      const refunds = rows.map(r => {
        const pd = (r.processorData as Record<string, unknown> | null) || {}
        const sale = Math.abs(num(r.amount))
        const tip = Math.abs(num(r.tipAmount))
        return {
          id: r.id,
          at: r.createdAt.toISOString(),
          orderNumber: r.order?.orderNumber ?? null,
          ...encargoDelCobro(r.order),
          method: r.method,
          reason: typeof pd.refundReason === 'string' ? pd.refundReason : null,
          note: typeof pd.note === 'string' ? pd.note : null,
          saleAmount: sale,
          tipAmount: tip,
          totalAmount: round2(sale + tip),
          status: r.status,
          processedBy: r.processedBy ? `${r.processedBy.firstName} ${r.processedBy.lastName}`.trim() : null,
          // 🔴 Estado de la VENTA completa, no de esta línea: una orden puede
          // llevar varios reembolsos parciales. La venta original NO se modifica
          // (queda COMPLETED/PAID) — es el modelo de Toast/Square y lo que exige
          // el CFDI de Egreso en México —, así que sin esto no hay forma de
          // saber si ya se devolvió todo. `null` si el reembolso no cuelga de
          // ninguna orden (devolución suelta desde el POS).
          refundState: r.order ? summarizeRefunds(r.order.payments).refundState : null,
        }
      })

      const byReason = Object.fromEntries(porMotivo.map(m => [m.reason, { count: m.count, amount: round2(Number(m.amount)) }]))
      const total = porMotivo.reduce((n, m) => n + m.count, 0)
      const totalRefunded = round2(porMotivo.reduce((suma, m) => suma + Number(m.amount), 0))

      return text({
        venueId,
        window: { start: start.toISOString(), end: end.toISOString() },
        timezone: tz,
        summary: {
          count: total,
          totalRefunded,
          byReason,
          // La descripción certificada no lo dice: la nota explica por qué `count` (los renglones) es menor que `summary.count`.
          ...(total > refunds.length
            ? {
                note: `La lista trae los ${refunds.length} más recientes de ${total} reembolsos; summary ya cuenta los ${total}. Para ver los demás, pide un rango de fechas más corto${refunds.length < 100 ? ' o un limit mayor (hasta 100)' : ''}.`,
              }
            : {}),
        },
        count: refunds.length,
        refunds,
      })
    },
  )

  server.tool(
    'issue_refund',
    '🔴 CRITICAL. If the venue has «Sólo saldo a favor» on, returned goods and «other» are rejected with STORE_CREDIT_ONLY: those go through the POS. Refund a COMPLETED payment of a venue you can access — ONLY for CASH / non-card payments (the cash you hand back is recorded as a refund). CARD payments (credit/debit) are BLOCKED here: a Blumon/terminal card refund must be done PHYSICALLY on the terminal with the card present — it cannot be processed by API. A Stripe payment-link / online charge (liga de pago) is only RECORDED here: the customer gets NOTHING back on their card. To really send that money back to the card use refund_payment_link_to_card. Identify the payment by its id (from list_payments), give the amount in pesos (partial allowed; the service enforces the remaining refundable) and a reason. By DEFAULT this only PREVIEWS; call again with confirm:true to execute. If anything of that sale was refunded after the preview you get PACK_NEW_REFUND and NOTHING was refunded: show the user a new preview. This WRITES MONEY — requires payments:refund (handing out drawer cash for money that never entered the drawer — a cash-machine sale, or CASH for a non-cash payment — also requires payments:refund-to-cash).',
    {
      venueId: z.string().describe('Venue that owns the payment (must be in your scope)'),
      idempotencyKey: z
        .string()
        .regex(/^[A-Za-z0-9_-]{8,64}$/)
        .optional()
        .describe('Llave única por operación; genera una vez y reutiliza en preview, confirmación y reintentos'),
      paymentId: z.string().min(1).describe('The payment id (from list_payments)'),
      amount: z
        .number()
        .positive()
        .finite()
        .multipleOf(0.01)
        .max(9_999_999_999.99)
        .describe('Amount to refund in pesos (major units), e.g. 150.50'),
      reason: z
        .enum(['returned_goods', 'accidental_charge', 'cancelled_order', 'fraudulent_charge', 'other'])
        .describe('Why the refund is issued'),
      note: z.string().optional().describe('Free-text note for the audit trail'),
      refundMethod: z
        .enum(['CASH', 'BANK_TRANSFER'])
        .nullish()
        .describe(
          'How the money is handed back when the payment was NOT a card: CASH = from the cash drawer, BANK_TRANSFER = by transfer. Omit to refund through the same method.',
        ),
      devolucionesVistas: z
        .array(z.string().max(64))
        .max(TOPES_POR_ORDEN.movimientos + 1) // lo más que devuelve `devolucionesDeLaCompraEnTx`
        .optional()
        .describe('Refunds the sale already had in the preview; with confirm:true send it exactly as returned'),
      confirm: z.boolean().optional().describe('Must be true to actually issue the refund; without it you get a preview'),
    },
    async ({
      venueId,
      paymentId,
      amount,
      reason,
      note,
      refundMethod: refundMethodRaw,
      devolucionesVistas,
      confirm,
      idempotencyKey,
      ...delCatalogo
    }) => {
      const refundMethod = refundMethodRaw ?? undefined // null = ausente
      const base = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('payments:refund', venueId) // write gate (per-venue role)

      if (!idempotencyKey)
        return text({
          ok: false,
          needsInput: true,
          field: 'idempotencyKey',
          instruction:
            'Genera una llave única (UUID) para esta devolución y consérvala en la vista previa, confirmación y todos sus reintentos. No hace falta pedirla al usuario.',
        })
      const yaEstaba = confirm === true && (await yaDejoSuMovimiento(venueId, idempotencyKey))
      if ('confirmacionVencida' in delCatalogo && !yaEstaba) return VENCIO_SIN_DEVOLVER()

      // Resolve the payment WITHIN scope for the preview (the service re-validates everything under a row lock).
      const payment = await prisma.payment.findFirst({
        where: { id: paymentId, ...base },
        select: {
          amount: true,
          tipAmount: true,
          // `TENDER_SEMANTICS_SELECT`: para saber si el dinero salía del CAJÓN del local
          // (`method` solo no basta — un vale puede contar como efectivo físico).
          ...TENDER_SEMANTICS_SELECT,
          externalSource: true,
          tenderSatFormaPago: true,
          source: true,
          status: true,
          type: true,
          createdAt: true,
          orderId: true,
          processorId: true,
          processorData: true,
          tenderLabel: true,
          order: { select: CUENTA_QUE_DEVUELVE },
          tenderType: { select: { systemKind: true } },
          // Máquina de efectivo (A6): su devolución en efectivo sale del cajón aunque la venta no entró ahí.
          cashMachineRef: true,
        },
      })
      if (!payment) return text({ ok: false, error: 'No encontré ese pago en tus locales.' })
      // Codex r2 (familia B): LA decisión de destino y permiso, la misma del POS, el panel, la terminal y el escritor. Escoger «Efectivo»
      // pide su permiso propio (MANAGER+), igual que la ruta móvil; devolver una venta de la máquina —directa o por la cadena de un
      // Cambio, r2 #2— saca billetes de la caja en la que nunca entraron: también.
      // D5 (r6 caso 7): el permiso especial se pide DESPUÉS de la matriz y sólo si la operación se admite; lo que no se admite (lo pagado
      // con crédito de Cambio con «Efectivo» o transferencia) se contesta con a dónde ir, sin pedir un permiso que no serviría.
      // F10 (r4): lo pagado con saldo (tarjeta de regalo o saldo a favor) con un medio escogido tampoco pide ese permiso: no se admite.
      // H7 (Codex servidor r5): con el cobro tal cual, lo admitido sale de las funciones de ruteo del escritor: una tarjeta de la
      // terminal se contesta «a la TPV» y un medio que no se puede escoger, «por el mismo medio», ANTES de pedir el permiso especial
      // (antes la cajera recibía primero el 403 de refund-to-cash). Y «Efectivo» sobre dinero que ya entró a la gaveta pide sólo
      // payments:refund: el permiso especial es para sacar de la gaveta dinero que nunca entró ahí (la venta de la máquina).
      const { origen, esCreditoDeCambio, esSaldo, esDeEncargo } = await origenDelDinero(prisma, venueId, paymentId)
      const cobroParaDevolver = { ...payment, tenderSystemKind: payment.tenderType?.systemKind ?? null }
      const destino = decidirDestinoDelReembolso({
        entrada: 'MCP',
        origen,
        medio: medioQueLlegaAlEscritor('MCP', refundMethod),
        esCreditoDeCambio,
        esSaldo,
        cobro: cobroParaDevolver,
        esDeEncargo,
      })
      // CARD refunds CANNOT be processed here. A Blumon/TPV card refund needs the physical card on the
      // terminal; this path only RECORDS a bookkeeping refund (no money moves via API). Block it for the
      // MCP so an AI never records a card "refund" that was never physically processed (the founder's rule:
      // "blumon/tpv no hacemos reembolsos por API, solo poniendo la tarjeta físicamente").
      if (!destino.admitido && destino.dondeIr.includes('TPV')) {
        return text({
          ok: false,
          code: destino.codigo,
          cardRefundNotSupported: true,
          method: payment.method,
          error: `Este pago es con TARJETA (${payment.method}). Los reembolsos de tarjeta NO se registran por aquí: el dinero se devuelve FÍSICAMENTE en la terminal, con alguien presente. Lo que SÍ puedes hacer es ABRIR esa devolución en la terminal con la herramienta 'refund_card_on_terminal' — deja la pantalla lista y una persona la confirma en el aparato; la TPV registra el reembolso sola cuando el dinero se mueve. Por el MCP solo puedes reembolsar directo pagos en EFECTIVO/transferencia.`,
          dondeIr: destino.dondeIr,
          useInstead: 'refund_card_on_terminal',
        })
      }
      if (!destino.admitido) return text({ ok: false, code: destino.codigo, error: destino.mensaje, dondeIr: destino.dondeIr })
      guard.requirePermission(destino.permisoRequerido, venueId)
      if (payment.status !== TransactionStatus.COMPLETED) {
        return text({ ok: false, error: `Solo se puede reembolsar un pago COMPLETED (este está ${payment.status}).` })
      }
      // Tarjetas de regalo (spec §5.5): lo pagado con saldo sólo regresa al saldo; con refundMethod ya lo contestó la matriz (F10).
      const esSaldoDeRegalo = isGiftCardTenderKind(cobroParaDevolver.tenderSystemKind)
      // Escoger con qué se devuelve sólo aplica a lo que no fue tarjeta ni liquida un procesador (misma regla del servicio).
      if (
        refundMethod &&
        devolverConEfectivo(cobroParaDevolver, refundMethod) !== undefined &&
        !sePuedeEscogerComoDevolver(cobroParaDevolver)
      ) {
        return text({ ok: false, error: 'Este cobro sólo se devuelve por el mismo medio con que se pagó.' })
      }
      try {
        // Pedidos en línea fase 2 (F3): el cobro de Stripe de un pedido con tarjeta se devuelve a la tarjeta con su herramienta;
        // se dice desde la vista previa (el servicio lo vuelve a revisar bajo su candado).
        if (payment.orderId && payment.processorId) {
          await assertCardRefundGoesThroughOnlineOrders(prisma, {
            venueId,
            paymentId,
            payment: { orderId: payment.orderId, processorId: payment.processorId },
          })
        }
        // hz:866db0a4:D5: en una liga de Stripe esto sólo anota (el dinero regresa con `refund_payment_link_to_card`), y la vista previa lo dice.
        // Con uno en camino a la tarjeta, el mismo 409 de la confirmación: nadie se lo da otra vez por otro lado.
        const liga = !confirm && payment.processorId ? await cardRefundDelPago(venueId, paymentId) : undefined
        const rebote = liga?.refunds.find(r => r.status === 'REVERSED')
        const enCamino = liga?.refunds.find(r => ['REQUESTED', 'SENDING', 'PENDING', 'SUCCEEDED'].includes(r.status))
        if (enCamino) throw reembolsoEnCaminoALaTarjeta({ amountCents: Math.round(Number(enCamino.amount) * 100) })
        // «Sólo saldo a favor» se dice desde la vista previa. Al confirmar lo revisa sólo el servicio, con el cobro bloqueado y después de
        // reconocer la llave: una repetición debe contestar lo que ya se escribió, nunca un rechazo (Codex r1 #1).
        if (!confirm) {
          await exigirSoloSaldoFueraDelPos(prisma, {
            venueId,
            reason: REFUND_REASON_MAP[reason],
            ...(refundMethod ? { refundMethod } : {}),
            pagadoConSaldo: esSaldoDeRegalo,
          })
        }
        const chain = isExchangeCreditTenderKind(cobroParaDevolver.tenderSystemKind)
          ? await chainRefundSemanticsInTx(prisma, venueId, paymentId)
          : null
        if (chain?.kind === 'BLOCKED') throw chain.error
        const originalTotal = round2(num(payment.amount) + num(payment.tipAmount))
        if (amount > originalTotal) {
          return text({ ok: false, error: `El reembolso ($${amount}) excede el total original del pago ($${originalTotal}).` })
        }
        // ANTES de medir: una devolución que entre en medio se queda fuera de la lista y al confirmar no pasa.
        const yaDevueltas = !confirm && payment.orderId ? await devolucionesDeLaCompraEnTx(prisma, venueId, payment.orderId) : []
        // 🔴 hz:3a184f5b:D4: la vista previa mide lo que LE QUEDA al cobro (lo ya devuelto y lo apartado para la tarjeta), con la misma
        // cuenta y el mismo texto que la confirmación, y lo dice. Sin esto decía «Esto DEVOLVERÁ $100» de un cobro al que sólo le
        // quedaban $50, y con efectivo alguien podía entregar los billetes antes del rechazo. Sólo lee (sin candado): al confirmar lo
        // vuelve a medir el servicio bajo su candado. La llave se mira DESPUÉS de medir: si su confirmación se escribe mientras medíamos,
        // la encontramos; si se escribe después, lo medido era cierto en su momento.
        const quedanCents = confirm ? null : await centavosQueLeQuedanAlCobro(prisma, { venueId, paymentId })
        // Codex r2 #1: si la llave ya tiene su movimiento (la confirmación ya se escribió, también mientras medíamos), la vista previa
        // NUNCA vuelve a anunciar la devolución: alguien podría entregar el efectivo otra vez.
        if (
          !confirm &&
          (await prisma.payment.findUnique({ where: { venueId_idempotencyKey: { venueId, idempotencyKey } }, select: { id: true } }))
        ) {
          return text({
            ok: false,
            alreadyRecorded: true,
            error:
              'Con esta llave ya quedó registrado un movimiento. Si era esta devolución, ya está hecha: no entregues el dinero otra vez; para ver su registro repite su confirmación tal cual, aunque ya haya vencido. Si es otra devolución, usa una llave nueva.',
          })
        }
        // hz:4e5813dd:D4: un pedido que la app de reparto ya ajustó no se devuelve por importe; el mismo freno y texto de la confirmación.
        if (!confirm && payment.orderId) {
          await exigirImporteSinAjusteDeLaApp(prisma, { venueId, orderId: payment.orderId, source: payment.source })
        }
        if (quedanCents !== null && Math.round(amount * 100) > quedanCents) {
          return text({
            ok: false,
            error: `No se puede devolver $${amount.toFixed(2)}: de este cobro sólo quedan $${(quedanCents / 100).toFixed(2)} por devolver.`,
          })
        }

        // 🔴 hz:eb3cbbf7:D2: devolver la venta de una tarjeta de regalo PAGADA exige su cancelación iniciada, y ya iniciada, el cobro
        // completo. La confirmación lo rechaza; la vista previa lo dice antes, con el mismo texto, para que nadie entregue el efectivo de
        // algo que no se va a registrar. La misma regla que la terminal (`exigirCancelacionParaDevolverEnTerminal`, sin candados). Lo
        // pagado CON saldo no pasa por aquí: regresa al saldo, no sale efectivo.
        let apagan: string | null = null
        if (!confirm && !esSaldoDeRegalo) {
          apagan = await tarjetasQueSeApagan(venueId, payment.orderId)
          if (apagan && quedanCents !== null && Math.round(amount * 100) < quedanCents) {
            return text({
              ok: false,
              code: 'GIFT_CARD_SALE_REFUND_MUST_BE_FULL',
              error: 'La venta de tarjetas se devuelve completa: reembolsa el cobro entero.',
            })
          }
        }

        // 🔴 Desde 2026-08-16 el reembolso en efectivo RESTA del cajón del local
        // (`postCashRefundToDrawer`). Quien opera por MCP no está frente a esa caja, así
        // que la vista previa tiene que decirlo: está autorizando que alguien saque
        // billetes de un cajón físico, no sólo un apunte contable. La pregunta la
        // contesta `tenderSemantics`, nunca un `method === 'CASH'` local.
        const saleDeCajonDeEfectivo = refundMethod
          ? refundMethod === 'CASH'
          : destino.destinoEfectivo === 'GAVETA' || paymentCountsAsDrawerCash(chain?.money ?? payment)

        if (!confirm) {
          // hz:433063d4:D18: lo apartado para un paquete se dice desde la vista previa: nadie entrega billetes por un reembolso que el servicio
          // va a rechazar. Al confirmar lo decide el servicio, después de reconocer la llave.
          if (
            payment.orderId &&
            (await reembolsoTocaElPaquete(prisma, {
              venueId,
              orderId: payment.orderId,
              paymentId,
              propinaCents: Math.round(num(payment.tipAmount) * 100),
              refundCents: Math.round(amount * 100),
            }))
          )
            throw errorDePaquete('PACK_MONEY_RESERVED')
          const credito = await creditoAlDevolverEnCaja(prisma, { venueId, paymentId })
          const cuenta = payment.order
          // Devolver un abono de una cuenta que todavía debe la deja debiendo otra vez ese dinero.
          const vuelveADeber =
            cuenta &&
            saldoQueReabreElReembolso({ order: cuenta, pagosAntes: cuenta.payments, devueltoImporte: amount, devueltoPropina: 0 }).reabre
          const debe =
            cuenta &&
            (saldoDeCobroDeReparto(cuenta, cuenta.payments)?.totalACobrar ?? computeOrderBalance(cuenta, cuenta.payments).remainingBalance)
          const sale =
            !liga && !esSaldoDeRegalo && comoSeDevuelve(refundMethod ? { method: refundMethod } : { ...payment, ...chain?.money })
          siSeRepite({ sin: ['devolucionesVistas'], con: amount }) // esa lista (hz:9bf53679:D4) dice qué se vio; el cobro y el importe, qué se pide
          return text({
            ok: false,
            requiresConfirmation: true,
            devolucionesVistas: yaDevueltas, // arriba: el catálogo sólo copia a la confirmación lo de primer nivel
            preview: {
              payment: {
                id: paymentId,
                orderNumber: payment.order?.orderNumber ?? null,
                method: payment.method,
                originalTotal,
                paidAt: payment.createdAt.toISOString(),
                ...(quedanCents !== null ? { remainingRefundable: quedanCents / 100 } : {}),
              },
              refundAmount: amount,
              reason: REFUND_REASON_MAP[reason],
              note: note ?? null,
              saleDeCajonDeEfectivo,
              refundMethod: chain?.money.method ?? refundMethod ?? null,
              ...(esSaldoDeRegalo ? { regresaAlSaldoDeRegalo: true } : {}),
            },
            ...(liga ? { soloSeAnota: true, ...(liga.available ? { toReturnMoneyUse: 'refund_payment_link_to_card' } : {}) } : {}),
            ...(rebote ? { toCloseReturnedRefundUse: 'resolve_payment_link_card_refund' } : {}),
            message: [
              `Esto ${liga ? 'ANOTARÁ' : 'DEVOLVERÁ'} ${formatoPesos(amount)}${sale ? ` ${sale}` : ''} del pago de ${formatoPesos(originalTotal)} de ${laCuenta(guard, venueId, cuenta)}.`,
              liga &&
                `Sólo lo anota: NO le regresa el dinero al cliente. ${liga.available ? 'Si quieres que le llegue a su tarjeta, pídelo así y se hace de la otra forma.' : 'Hay que devolvérselo aparte.'}`,
              rebote &&
                `El banco regresó otro reembolso de $${rebote.amount} de este pago y falta registrar cómo se le devuelve: ése se cierra aparte, no anotando uno nuevo.`,
              quedanCents !== null &&
                quedanCents < Math.round(originalTotal * 100) &&
                `De este cobro quedan ${formatoPesos(quedanCents / 100)} por devolver.`,
              vuelveADeber && `Hoy la cuenta debe ${formatoPesos(debe)}: lo que se devuelva de la venta vuelve a deberse.`,
              esSaldoDeRegalo
                ? 'Regresa al saldo de donde se pagó (tarjeta de regalo o saldo a favor del cliente).'
                : saleDeCajonDeEfectivo
                  ? SALE_DE_LA_CAJA
                  : !liga && 'Aquí sólo queda registrado: alguien tiene que hacerle la devolución al cliente.',
              apagan,
              BAJA_CON_LA_DEVOLUCION,
              credito && QUE_PASA_CON_EL_CREDITO[credito],
            ]
              .filter(Boolean)
              .join(' '),
          })
        }

        const result = await issueRefund({
          permisoConcedido: destino.permisoRequerido,
          venueId,
          paymentId,
          idempotencyKey,
          amount: Math.round(amount * 100), // service expects cents
          reason: REFUND_REASON_MAP[reason],
          staffId: scope.staffId,
          ...(note ? { note } : {}),
          ...(refundMethod ? { refundMethod } : {}),
          reglasBajoCandado: async (tx, { original }) => {
            const { orderId } = original
            // Otra persona pudo devolver ese mismo dinero después de la vista previa (hz:9bf53679:D4). Sin la lista es como no haber visto
            // ninguna: ante la duda no devuelve.
            await exigirDevolucionesVistasEnTx(tx, { venueId, orderId, compra: true, devolucionesDelFolioVistas: devolucionesVistas ?? [] })
            // La terminal devuelve al banco ANTES de avisar: en ese rato la lista todavía sale igual.
            await rechazarSiLaTerminalEstaDevolviendo(venueId, { orderId }, tx)
            await exigirSoloSaldoFueraDelPos(tx, {
              venueId,
              reason: REFUND_REASON_MAP[reason],
              ...(refundMethod ? { refundMethod } : {}),
              pagadoConSaldo: original.tenderSystemKind === 'GIFT_CARD',
            })
          },
        })
        await auditMcpWrite(scope, {
          action: 'REFUND_ISSUED',
          entity: 'Payment',
          entityId: result.refundId,
          venueId,
          data: {
            originalPaymentId: paymentId,
            amount: result.amount,
            reason: REFUND_REASON_MAP[reason],
            note: note ?? null,
            refundMethod: refundMethod ?? null,
            ...(yaEstaba ? { replay: true } : {}),
          },
        })
        return text({
          ok: true,
          refund: {
            refundId: result.refundId,
            amount: result.amount,
            remainingRefundable: result.remainingRefundable,
            status: result.status,
          },
          ...(yaEstaba ? { alreadyRecorded: true } : {}),
          ...(await comoQuedoLaDevolucion(venueId, [result.refundId], { quedan: result.remainingRefundable, yaEstaba }).catch(
            sinPoderLeerla(venueId),
          )),
        })
      } catch (err) {
        if (err instanceof AppError && err.code === 'ONLINE_ORDER_REFUND_VIA_ONLINE_ORDERS') {
          return text({
            ok: false,
            code: err.code,
            error:
              "Este cobro es de un pedido en línea pagado con tarjeta al pedir: no se reembolsa por aquí. Usa la herramienta 'online_order_card_refund' con el orderId del pedido, que regresa el dinero a la tarjeta del cliente.",
            useInstead: 'online_order_card_refund',
            ...(payment.orderId ? { orderId: payment.orderId } : {}),
          })
        }
        // Tarjetas de regalo (B1 r1): el `code` y los `details` de un rechazo de negocio viajan al agente, para que distinga
        // `GIFT_CARD_CANCEL_NOT_STARTED` de `SOBRE_DESACTIVADO` (y cualquier otro AppError) sin leer el texto.
        return text({
          ok: false,
          error: (err as Error).message,
          ...(err instanceof AppError && err.code ? { code: err.code } : {}),
          ...(err instanceof AppError && err.details !== undefined ? { details: err.details } : {}),
        })
      }
    },
  )

  server.tool(
    'refund_order_items',
    '🔴 CRITICAL. Refund PRODUCTS of a paid sale (devolver productos), also when the sale was paid with SEVERAL payments: one refund, split across them, each part back through its own method. Marks the products as returned and, with restockOrderItemIds, puts them back in stock. Two steps: without confirm you get which payment each peso comes from (`parts`); show it to the user, then call again with confirm:true, the same idempotencyKey and those exact `parts`. Cards charged on an Avoqado terminal are NOT refunded here: return the card first with refund_card_on_terminal, then ask for the preview again. `terminalCards` lists cards to return on the terminal (state OPEN: open ONE, then preview again) and card money already returned (state RETURNED): ask the user whether it was for these products. If it was and `fits` is true, preview again with its refundPaymentId in `covers`; if `fits` is false, do NOT refund that money again. Ask BEFORE opening another card. To refund a plain amount use issue_refund. Requires payments:refund.',
    {
      venueId: z.string().describe('Venue that owns the sale (must be in your scope)'),
      idempotencyKey: z
        .string()
        .regex(/^[A-Za-z0-9_-]{8,64}$/)
        .describe('Llave única por operación; genera una vez y reutiliza en preview, confirmación y reintentos'),
      paymentId: z.string().min(1).describe('Any payment of the sale (from list_payments); the refund starts from this one'),
      items: z
        .array(z.object({ orderItemId: z.string().min(1), quantity: z.number().int().positive() }))
        .min(1)
        .max(100)
        .describe('Products to refund: the order item id and how many units'),
      includeTip: z.boolean().optional().describe('Also refund the tip left in the payments involved (default false)'),
      restockOrderItemIds: z.array(z.string().min(1)).max(100).optional().describe('Which of those order items go back to stock'),
      reason: z
        .enum(['returned_goods', 'accidental_charge', 'cancelled_order', 'fraudulent_charge', 'other'])
        .describe('Why the refund is issued'),
      note: z.string().optional().describe('Free-text note for the audit trail'),
      parts: z
        .array(z.object({ paymentId: z.string().min(1), saleCents: z.number().int().positive(), tipCents: z.number().int().nonnegative() }))
        .min(1)
        .max(50)
        .optional()
        .describe('Exactly the `parts` returned by the preview; required with confirm:true'),
      covers: z
        .array(z.string().min(1))
        .max(50)
        .optional()
        .describe('refundPaymentId of the terminal refunds the user CONFIRMED were for these products (from `terminalCards`). Never guess'),
      devolucionesVistas: z
        .array(z.string().max(64))
        .max(TOPES_POR_ORDEN.movimientos + 1) // lo más que devuelve `devolucionesDeLaCompraEnTx`
        .optional()
        .describe('Refunds the sale already had in the preview; with confirm:true send it exactly as returned'),
      confirm: z.boolean().optional().describe('Must be true to actually issue the refund; without it you get a preview'),
    },
    async ({
      venueId,
      idempotencyKey,
      paymentId,
      items,
      includeTip,
      restockOrderItemIds,
      reason,
      note,
      parts,
      covers,
      devolucionesVistas,
      confirm,
      ...delCatalogo
    }) => {
      const base = guard.venueFilter(venueId)
      guard.requirePermission('payments:refund', venueId)
      const motivo = REFUND_REASON_MAP[reason]
      try {
        const yaEstaba = confirm === true && (await yaDejoSuMovimiento(venueId, idempotencyKey))
        if ('confirmacionVencida' in delCatalogo && !yaEstaba) return VENCIO_SIN_DEVOLVER()
        const cobro = await prisma.payment.findFirst({
          where: { id: paymentId, ...base },
          select: {
            id: true,
            orderId: true,
            order: {
              select: {
                orderNumber: true,
                customer: NOMBRE,
                orderCustomers: { where: { isPrimary: true }, select: { customer: NOMBRE }, take: 1 },
              },
            },
          },
        })
        if (!cobro) return text({ ok: false, error: 'No encontré ese pago en tus locales.' })
        if (confirm && !parts)
          return text({ ok: false, needsInput: true, field: 'parts', instruction: 'Pide primero la vista previa y manda sus `parts`.' })

        // Con la llave ya usada, la vista previa nunca vuelve a anunciar la devolución: alguien podría entregar el efectivo otra vez.
        if (
          !confirm &&
          (await prisma.payment.findUnique({ where: { venueId_idempotencyKey: { venueId, idempotencyKey } }, select: { id: true } }))
        )
          return text({
            ok: false,
            alreadyRecorded: true,
            error:
              'Con esta llave ya quedó registrado un movimiento: no entregues el dinero otra vez. Para ver su resultado repite su confirmación tal cual, aunque ya haya vencido.',
          })

        const cubiertas = cubiertasDeLaPeticion(covers)
        // ANTES de la vista previa: una devolución que entre en medio se queda fuera de la lista y al confirmar no pasa.
        const yaDevueltas = !confirm && cobro.orderId ? await devolucionesDeLaCompraEnTx(prisma, venueId, cobro.orderId) : []
        const vista = confirm ? null : await previewRefund({ venueId, paymentId, items, includeTip, covers: cubiertas })
        const terminalCards = vista?.terminalCards.map(({ saleCents, tipCents, ...tarjeta }) => ({
          ...tarjeta,
          amount: (saleCents + tipCents) / 100,
        }))
        const tarjetas = vista ? queHacerConLasTarjetas(vista) : { texto: '' }
        // Dijo que sí fue por estos productos y no se pudo usar: sin decirlo, la vista previa anunciaría el importe completo.
        const sinUsar = (cubiertas ?? []).filter(id => !vista?.terminalCards.some(t => t.refundPaymentId === id && t.covered))
        if (vista && vista.reason !== 'ALL_RETURNED' && sinUsar.length > 0) {
          const noCabe = vista.terminalCards.some(t => t.refundPaymentId && sinUsar.includes(t.refundPaymentId))
          return text({
            ok: false,
            code: noCabe ? 'COVERS_DO_NOT_FIT' : 'COVERS_UNKNOWN',
            error: noCabe
              ? 'Lo que mandaste en `covers` no cabe en estos productos. Si fue por ellos, ese dinero ya quedó registrado: descuéntalo y no lo devuelvas otra vez.'
              : 'Lo que mandaste en `covers` no es una devolución de la terminal por usar en esta cuenta: manda el refundPaymentId que viene en `terminalCards`.',
            ...(terminalCards?.length ? { terminalCards } : {}),
          })
        }
        if (vista && !vista.parts) {
          return text({
            ok: false,
            code: vista.reason,
            error: SIN_REPARTO[vista.reason!] + tarjetas.texto,
            ...(vista.reason === 'NEEDS_TERMINAL' ? { missing: (vista.missingCents ?? 0) / 100 } : {}),
            ...(tarjetas.abrir ? { useInstead: 'refund_card_on_terminal', openFirst: tarjetas.abrir } : {}),
            ...(terminalCards?.length ? { terminalCards } : {}),
          })
        }
        const partes = (confirm ? parts : vista!.parts)!
        const destino = await destinoDeLosCobros(prisma, {
          venueId,
          entrada: 'MCP',
          paymentIds: partes.map(parte => parte.paymentId),
          medio: undefined,
          repartida: true,
        })
        if (!destino.admitido) return text({ ok: false, code: destino.codigo, error: destino.mensaje, dondeIr: destino.dondeIr })
        guard.requirePermission(destino.permisoRequerido, venueId)

        if (vista) {
          await exigirSoloSaldoFueraDelPos(prisma, {
            venueId,
            reason: motivo,
            pagadoConSaldo: vista.parts!.every(parte => parte.refundToGiftCardBalance),
          })
          const credito = await creditoAlDevolverEnCaja(prisma, { venueId, paymentId })
          const apagan = await tarjetasQueSeApagan(venueId, cobro.orderId)
          const vistas = vista.parts!.map(({ paymentId: id, saleCents, tipCents }) => ({ paymentId: id, saleCents, tipCents }))
          const renglones = await prisma.orderItem.findMany({
            where: { id: { in: items.map(i => i.orderItemId) }, order: { venueId } },
            select: {
              ...{ id: true, productName: true, weightQuantity: true, weightUnit: true },
              modifiers: { select: { name: true, quantity: true, modifier: { select: { name: true } } }, orderBy: { id: 'asc' } },
            },
            take: items.length,
          })
          // Una pieza que se pesó se devuelve entera: «1» son todos sus kilos.
          const nombrar = (cuales: typeof items) =>
            enRenglones(
              cuales.map(({ orderItemId, quantity }) => {
                const i = renglones.find(x => x.id === orderItemId)
                return {
                  producto: i?.productName ?? 'un producto sin nombre',
                  cantidad: i?.weightQuantity ?? new Prisma.Decimal(quantity),
                  peso: i?.weightQuantity ? (i.weightUnit ?? 'KILOGRAM') : null,
                  // Con sus extras: dos cafés iguales con leche distinta son dos cosas distintas (Codex dinero r1 B3).
                  extras: (i?.modifiers ?? []).map(
                    m => `${m.quantity > 1 ? `${m.quantity} ` : ''}${m.name ?? m.modifier?.name ?? 'un extra'}`,
                  ),
                }
              }),
            )
          const todos = nombrar(items)
          const vuelven = nombrar(items.filter(i => restockOrderItemIds?.includes(i.orderItemId)))
          const noVuelven = nombrar(items.filter(i => !restockOrderItemIds?.includes(i.orderItemId)))
          const partesQueSalen = vista.parts!.map(parte => ({
            method: parte.method,
            tenderLabel: parte.label,
            aSaldo: parte.refundToGiftCardBalance,
            monto: new Prisma.Decimal(parte.saleCents + parte.tipCents).div(100),
            enCaja: parte.fromDrawer,
          }))
          const propina = vista.parts!.reduce((suma, parte) => suma + parte.tipCents, 0)
          siSeRepite({ sin: ['parts', 'devolucionesVistas'], con: vistas })
          return text({
            ok: false,
            requiresConfirmation: true,
            parts: vistas, // arriba: el catálogo sólo copia a la confirmación lo de primer nivel (hz:39ee10e9:D7)
            devolucionesVistas: yaDevueltas,
            preview: {
              total: vista.totalCents / 100,
              // Todos, también los que no caben en el mensaje.
              products: todos,
              returnsToStock: vuelven,
              parts: vistas,
              detail: vista.parts!.map(parte => ({
                paymentId: parte.paymentId,
                method: parte.label ?? parte.method,
                amount: (parte.saleCents + parte.tipCents) / 100,
                saleDeCajonDeEfectivo: parte.fromDrawer,
                ...(parte.refundToGiftCardBalance ? { regresaAlSaldoDeRegalo: true } : {}),
              })),
              tipAvailable: vista.tipAvailableCents / 100,
              ...(vista.coveredCents > 0 ? { alreadyReturnedOnTerminal: vista.coveredCents / 100 } : {}),
              ...(terminalCards?.length ? { terminalCards } : {}),
            },
            ...(tarjetas.texto ? { instruction: tarjetas.texto.trim() } : {}),
            message: [
              `Esto DEVOLVERÁ ${nombradas(todos)}${cobro.order ? ` de ${laCuenta(guard, venueId, cobro.order)}` : ''}, por ${enFormas(new Prisma.Decimal(vista.totalCents).div(100), partesQueSalen)}.`,
              todos.length > MAX_EXISTENCIAS_EN_EL_MENSAJE &&
                `Son ${todos.length} en total: antes de confirmar te puedo decir la lista completa.`,
              propina > 0 && `Incluye ${enPesos(propina)} de propina.`,
              vista.coveredCents > 0 && `Otros ${enPesos(vista.coveredCents)} ya los devolvió la terminal y no salen otra vez.`,
              tarjetas.paraLaPersona,
              partesQueSalen.some(p => p.enCaja) && SALE_DE_LA_CAJA,
              partesQueSalen.some(p => !p.enCaja && !p.aSaldo) &&
                'Lo que no es efectivo sólo queda registrado: alguien tiene que hacerle la devolución al cliente.',
              vuelven.length
                ? `Regresa a existencias ${nombradas(vuelven)}, si las lleva y no había regresado antes.${noVuelven.length ? ` No regresa ${nombradas(noVuelven)}.` : ''} Al terminar te digo qué regresó.`
                : 'Nada regresa a existencias.',
              apagan,
              BAJA_CON_LA_DEVOLUCION,
              credito && QUE_PASA_CON_EL_CREDITO[credito],
            ]
              .filter(Boolean)
              .join(' '),
          })
        }

        const { abono: _abono, ...result } = await refundPayment({
          permisoConcedido: destino.permisoRequerido,
          venueId,
          paymentId,
          idempotencyKey,
          items,
          parts: partes,
          covers: cubiertas,
          restockItemIds: restockOrderItemIds,
          reason: motivo,
          staffId: scope.staffId,
          ...(note ? { note } : {}),
          reglasBajoCandado: async (tx, { original }) => {
            // Las partes pueden salir iguales aunque alguien acabe de devolver ese dinero (hz:39ee10e9:D7). Entra una vez por cobro: se mira en
            // el primero, antes de escribir. Sin la lista es como no haber visto ninguna: ante la duda no devuelve.
            if (original.id === partes[0].paymentId && original.orderId) {
              const { orderId } = original
              await exigirDevolucionesVistasEnTx(tx, {
                venueId,
                orderId,
                compra: true,
                devolucionesDelFolioVistas: devolucionesVistas ?? [],
              })
              // La terminal devuelve al banco ANTES de avisar: en ese rato la lista todavía sale igual.
              await rechazarSiLaTerminalEstaDevolviendo(venueId, { orderId }, tx)
            }
            await exigirSoloSaldoFueraDelPos(tx, {
              venueId,
              reason: motivo,
              pagadoConSaldo: original.tenderSystemKind === 'GIFT_CARD',
            })
          },
        })
        await auditMcpWrite(scope, {
          action: 'REFUND_ISSUED',
          entity: 'Payment',
          entityId: result.refundId,
          venueId,
          data: {
            originalPaymentId: paymentId,
            amount: result.amount,
            reason: motivo,
            note: note ?? null,
            refunds: result.refunds,
            ...(yaEstaba ? { replay: true } : {}),
          },
        })
        return text({
          ok: true,
          refund: result,
          ...(yaEstaba ? { alreadyRecorded: true } : {}),
          ...(await comoQuedoLaDevolucion(venueId, [...new Set([result.refundId, ...(result.refunds ?? []).map(d => d.refundId)])], {
            repone: items.some(i => restockOrderItemIds?.includes(i.orderItemId)),
            yaEstaba,
          }).catch(sinPoderLeerla(venueId))),
        })
      } catch (err) {
        return text({
          ok: false,
          error: (err as Error).message,
          ...(err instanceof AppError && err.code ? { code: err.code } : {}),
          ...(err instanceof AppError && err.details !== undefined ? { details: err.details } : {}),
        })
      }
    },
  )

  server.tool(
    'refund_payment_link_to_card',
    'Devuelve de verdad a la tarjeta del cliente, total o parcial, lo que pagó con una liga de pago o en línea con el Stripe del negocio, y lo anota en la venta. El monto va en pesos (por ejemplo 120.50), incluye la propina si se devuelve, y no puede pasar de lo que queda por devolver. Dos pasos: sin confirm:true sólo muestra la vista previa (cuánto, a qué tarjeta y cuánto queda); para devolver, repite los datos de la vista previa con confirm:true. Repetir la misma confirmación no devuelve dos veces. Si el dinero ya se devolvió directo en Stripe contesta EXTERNAL_REFUND_DETECTED (sólo falta anotarlo, con issue_refund); si hay uno en camino, CARD_REFUND_IN_PROGRESS (no se lo des por otro lado); si hubo otro reembolso desde la vista previa, PACK_NEW_REFUND (pide otra vista previa); si el banco regresó uno anterior, CARD_REFUND_REVERSAL_OPEN (ciérralo primero con resolve_payment_link_card_refund); y si el pago no es de tarjeta con Stripe, o el banco ya regresó uno (Stripe no deja mandar otro a esa tarjeta), NOT_REFUNDABLE_TO_CARD. Un pedido en línea va con online_order_card_refund, y una tarjeta de la terminal con refund_card_on_terminal. El negocio no recupera la comisión de Stripe del cobro. Pide permiso para reembolsar.',
    {
      venueId: z.string().describe('Venue del pago (debe estar en tu scope)'),
      paymentId: z.string().min(1).describe('Id del pago (de list_payments)'),
      amount: z.number().positive().finite().multipleOf(0.01).max(9_999_999.99).describe('Monto a devolver en PESOS, por ejemplo 120.50'),
      reason: z
        .enum(['returned_goods', 'accidental_charge', 'cancelled_order', 'fraudulent_charge', 'other'])
        .describe('Motivo de la devolución'),
      note: z.string().trim().max(200).optional().describe('Nota para la bitácora'),
      idempotencyKey: z
        .string()
        .regex(/^[A-Za-z0-9_-]{8,64}$/)
        .optional()
        .describe('La da la vista previa; al confirmar va tal cual'),
      devolucionesVistas: z
        .array(z.string().max(64))
        .max(200)
        .optional()
        .describe('Los reembolsos que ya tenía el pago en la vista previa; al confirmar va tal cual'),
      confirm: z.boolean().optional().describe('true para devolver de verdad'),
    },
    async ({ venueId, paymentId, amount, reason, note, idempotencyKey, devolucionesVistas, confirm }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('payments:refund', venueId)
      requireWriteScopeAlways(scope, 'payments:refund', 'devuelve dinero a la tarjeta del cliente')
      const solicitud = {
        venueId,
        paymentId,
        amount: Math.round(amount * 100), // el servicio espera centavos
        reason: REFUND_REASON_MAP[reason],
        note: note || null,
        staffId: scope.staffId,
      }
      try {
        if (!confirm) {
          const v = await vistaPreviaDeLiga(solicitud)
          const quedaran = v.quedanCents - v.amountCents
          const cobro = await prisma.payment.findFirst({
            where: { id: paymentId, venueId },
            select: { order: { select: CUENTA_CON_DUENA } },
          })
          siSeRepite()
          return text({
            ok: false,
            requiresConfirmation: true,
            idempotencyKey: `mcp_${randomUUID()}`, // siempre nueva: con una ya usada se confirmaría la devolución anterior, no ésta
            devolucionesVistas: v.devolucionesVistas,
            preview: {
              pago: paymentId,
              devolver: v.amountCents / 100,
              quedan: v.quedanCents / 100,
              tarjeta: v.last4,
              motivo: solicitud.reason,
              nota: solicitud.note,
            },
            message: [
              `Se devuelven ${enPesos(v.amountCents)} de ${laCuenta(guard, venueId, cobro?.order ?? null)} a la tarjeta con que se pagó${v.last4 ? `, terminación ${v.last4}` : ''}.`,
              quedaran > 0
                ? `De ese pago quedarían ${enPesos(quedaran)} por devolver.`
                : 'Es todo lo que quedaba por devolver de ese pago.',
              'El negocio no recupera la comisión de Stripe de este cobro.',
              BAJA_CON_LA_DEVOLUCION,
            ].join(' '),
          })
        }
        if (!idempotencyKey || !devolucionesVistas) {
          return text({ ok: false, needsInput: true, error: 'Pide primero la vista previa y confírmala tal cual.' })
        }
        const r = await reembolsarLigaALaTarjeta({ ...solicitud, idempotencyKey, devolucionesVistas })
        await auditMcpWrite(scope, {
          action: 'PAYMENT_LINK_CARD_REFUND_VIA_MCP',
          entity: 'Payment',
          entityId: paymentId,
          venueId,
          data: {
            cardRefundId: r.cardRefundId,
            amount: amount.toFixed(2),
            reason: solicitud.reason,
            note: solicitud.note,
            status: r.status,
            replay: r.replay,
          },
        })
        return text({
          ok: r.status !== 'FAILED',
          ...r,
          message: await comoTerminoEnLaTarjeta(venueId, r),
        })
      } catch (err) {
        if (!(err instanceof AppError)) throw err
        return text({ ok: false, error: err.message, ...(err.code ? { code: err.code } : {}) })
      }
    },
  )

  server.tool(
    'resolve_payment_link_card_refund',
    'Cuando el banco regresa un reembolso que ya se había mandado a la tarjeta de una liga de pago o de un pago en línea, ese dinero vuelve al Stripe del negocio y el cliente no lo recibió: aquí se ve cuáles están así y se registra cómo se le devolvió. Con sólo venueId y paymentId enseña los que faltan por cerrar. En efectivo o por transferencia se registra ANTES de entregarlo; si el negocio lo repitió directo en su Stripe, va STRIPE. Dos pasos: sin confirm:true sólo muestra la vista previa. No manda dinero a la tarjeta. Si ya se reembolsó en Stripe contesta REVERSAL_ALREADY_IN_STRIPE (no se lo des otra vez); con STRIPE y nada hecho allá, NOT_FOUND_IN_STRIPE. El de un pedido en línea va con online_order_card_refund_resolve. En efectivo pide el permiso de devolver en efectivo; lo demás, el de reembolsar.',
    {
      venueId: z.string().describe('Venue del pago (debe estar en tu scope)'),
      paymentId: z.string().min(1).describe('Id del pago original (de list_payments)'),
      refundId: z.string().optional().describe('Cuál reembolso; sin él, enseña los que faltan por cerrar'),
      method: z
        .enum(['CASH', 'BANK_TRANSFER', 'STRIPE'])
        .optional()
        .describe('CASH = efectivo · BANK_TRANSFER = transferencia · STRIPE = el negocio ya lo repitió directo en su Stripe'),
      note: z.string().trim().max(200).optional().describe('Nota para la bitácora'),
      confirm: z.boolean().optional().describe('true para registrarlo de verdad'),
    },
    async ({ venueId, paymentId, refundId, method, note, confirm }) => {
      guard.venueFilter(venueId)
      const permiso = method === 'CASH' ? 'payments:refund-to-cash' : 'payments:refund'
      guard.requirePermission(permiso, venueId)
      requireWriteScopeAlways(scope, permiso, 'registra cómo se le devolvió el dinero al cliente')
      try {
        if (confirm && refundId && method) {
          const r = await resolveReversedCardRefund({
            venueId,
            paymentId,
            cardRefundId: refundId,
            method,
            staffId: scope.staffId,
            note: note || null,
          })
          if (!r.replay) {
            await auditMcpWrite(scope, {
              action: 'PAYMENT_LINK_CARD_REFUND_RESOLVED_VIA_MCP',
              entity: 'OnlineOrderCardRefund',
              entityId: refundId,
              venueId,
              data: { paymentId, method, note: note || null },
            })
          }
          return text({
            ok: true,
            ...r,
            ...(r.replay
              ? { message: 'Ya estaba registrado cómo se le devuelve. Revisen si ya se le entregó el dinero: no se lo den otra vez.' }
              : {}),
          })
        }

        const abiertos = ((await cardRefundDelPago(venueId, paymentId))?.refunds ?? []).filter(f => f.status === 'REVERSED')
        if (!abiertos.length)
          return text({ ok: false, error: 'Este pago no tiene ningún reembolso que el banco haya regresado y falte cerrar.' })
        const rebotesAbiertos = abiertos.map(f => ({ refundId: f.id, monto: Number(f.amount), rebotoEl: f.reversal?.detectedAt ?? null }))
        const fila = abiertos.find(f => f.id === refundId)
        if (!fila || !method) {
          return text({
            ok: false,
            needsInput: true,
            field: fila ? 'method' : 'refundId',
            question:
              'Pregunta cómo se le devolvió o se le va a devolver al cliente: en efectivo, por transferencia o directo en su Stripe.',
            rebotesAbiertos,
          })
        }
        // Stripe se revisa aquí, ANTES de que alguien le dé el dinero al cliente, y otra vez al confirmar.
        await revisarStripeAntesDeOtroMedio({ venueId, paymentId, cardRefundId: fila.id, method })
        return text({
          ok: false,
          requiresConfirmation: true,
          rebotesAbiertos,
          preview: { pago: paymentId, reembolso: fila.id, monto: Number(fila.amount), metodo: method, nota: note || null },
          message: {
            CASH: `Queda registrado que le devuelves $${fila.amount} en efectivo al cliente; si hay una caja abierta, salen de ahí. Que se los entregue después de registrarlo.`,
            BANK_TRANSFER: `Queda registrado que le transfieres $${fila.amount} al cliente. Que haga la transferencia después de registrarlo.`,
            STRIPE: `Queda registrado que los $${fila.amount} se le devolvieron directo en tu Stripe. No se manda nada más.`,
          }[method],
        })
      } catch (err) {
        if (!(err instanceof AppError)) throw err
        return text({ ok: false, error: err.message, ...(err.code ? { code: err.code } : {}) })
      }
    },
  )

  server.tool(
    'record_manual_payment',
    'Record a payment manually (registrar un pago a mano) in a venue you can access — cash, transfer, card-on-file, or money that came through an external channel (delivery app, etc.). Two modes: pass orderId to attach it to an existing order (cannot exceed the order total), or omit orderId for a bookkeeping entry that never passed through Avoqado (a shadow MANUAL_ENTRY order is created so revenue reports still count it). Amounts in pesos (1 = 1 peso, e.g. 150.50). By DEFAULT this only PREVIEWS what will be recorded; call again with confirm:true to actually write it. If that idempotencyKey already recorded this same payment, it answers alreadyRecorded:true with how the account stands: it is done, do not ask to confirm again. This WRITES — requires the payment:create-manual permission. Una venta ya cobrada no admite más pagos; lo extra se registra como venta nueva.',
    {
      venueId: z.string().describe('Venue to record the payment in (must be in your scope)'),
      idempotencyKey: z
        .string()
        .regex(/^[A-Za-z0-9_-]{8,64}$/)
        .optional()
        .describe('Llave única por operación; genera una vez y reutiliza en preview, confirmación y reintentos'),
      amount: z
        .number()
        .positive()
        .finite()
        .multipleOf(0.01)
        .max(9_999_999_999.99)
        .describe('Payment amount in pesos (major units), e.g. 150.50'),
      method: z.enum(['cash', 'credit_card', 'debit_card', 'bank_transfer', 'digital_wallet', 'other']).describe('How it was paid'),
      source: z
        .enum(['pos', 'phone', 'web', 'app', 'other'])
        .optional()
        .describe("Where the payment originated. Default 'pos'. Use 'other' for an external channel (then set externalSource)."),
      tipAmount: z.number().min(0).finite().multipleOf(0.01).max(9_999_999_999.99).optional().describe('Tip in pesos (default 0)'),
      orderId: z.string().optional().describe('Attach to this existing order; omit for a standalone bookkeeping entry'),
      customerId: z.string().optional().describe('Attribute to this customer (triggers loyalty points if enabled)'),
      waiterId: z
        .string()
        .optional()
        .describe('Who served it (tip/commission). Only for a standalone entry: on an existing order it does not change who served'),
      externalSource: z.string().max(50).optional().describe("Name of the external provider — REQUIRED when source='other' (e.g. 'Rappi')"),
      reason: z.string().max(500).optional().describe('Free-text note for the audit trail'),
      confirm: z
        .boolean()
        .optional()
        .describe(
          'Must be true to actually record the payment; without it you get a preview, or alreadyRecorded:true if this idempotencyKey already recorded it',
        ),
    },
    async ({
      venueId,
      amount,
      method,
      source,
      tipAmount,
      orderId,
      customerId: pedida,
      waiterId,
      externalSource,
      reason,
      confirm,
      idempotencyKey,
    }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('payment:create-manual', venueId) // write gate — same permission as the dashboard endpoint
      // Si su ficha se juntó con otra, la que quedó: ahí la guarda la base, y ésa es la que se enseña. Al servicio le va la pedida: con ella
      // reconoce que ya lo guardó, aunque las fichas se junten después.
      const customerId = await idVigente(venueId, pedida)

      if (!idempotencyKey)
        return text({
          ok: false,
          needsInput: true,
          field: 'idempotencyKey',
          instruction:
            'Genera una llave única (UUID) para este pago y consérvala en la vista previa, confirmación y todos sus reintentos. No hace falta pedirla al usuario.',
        })
      const src = source ?? 'pos'
      // Mirror the schema's superRefine so the LLM gets a clear message instead of a 500.
      if (src === 'other' && !externalSource) {
        return text({ ok: false, error: "Cuando source='other' debes indicar externalSource (el nombre del proveedor externo)." })
      }
      if (src !== 'other' && externalSource) {
        return text({ ok: false, error: "externalSource solo aplica cuando source='other'." })
      }

      // hz:39ee10e9:D9: lo que se enseña sale de la cuenta como está, no de lo que se pidió: si ya tiene clienta, el servicio la conserva.
      const nombre = { select: { firstName: true, lastName: true } }
      // Con otro puesto se dice qué pasa con el cliente, sin decir quién es (el equipo sí: este mismo permiso ya lo enlista en el panel).
      const verClientes = guard.tienePermiso('customers:read', venueId)
      const quien = (p: ConNombre) =>
        verClientes
          ? (nombreVisible(guard, venueId, nombreDeLaClienta(p)) ?? 'una ficha sin nombre')
          : 'un cliente (tu puesto no puede ver quién)'
      const [cuenta, cliente, atendio, recomendado] = await Promise.all([
        orderId
          ? prisma.order.findFirst({
              where: { id: orderId, venueId },
              select: {
                orderNumber: true,
                paymentStatus: true,
                status: true,
                originSystem: true,
                source: true,
                mergedIntoOrderId: true,
                subtotal: true,
                discountAmount: true,
                serviceChargeAmount: true,
                taxAmount: true,
                contratoDePrecio: true,
                workOrderId: true,
                terminalRequestedAt: true,
                payments: { where: { status: TransactionStatus.COMPLETED }, select: PAGO_PARA_SALDO_SELECT },
                customerId: true,
                customer: nombre,
                orderCustomers: { select: { customerId: true, isPrimary: true, customer: nombre }, orderBy: { addedAt: 'asc' } },
                // Lo que una cuenta entrega al quedar pagada (`alQuedarPagadaEnTx`).
                onlineOrder: { select: { requiresAcceptance: true, status: true, salidaDeReservaId: true, arrivedAt: true } },
                _count: { select: { items: { where: { creditPackId: null } } } },
                items: {
                  where: { OR: [{ creditPackId: { not: null } }, { giftCardId: { not: null } }] },
                  select: {
                    productName: true,
                    total: true,
                    creditPackId: true,
                    creditPackPurchase: { select: { id: true } },
                    creditPackLineTitular: { select: { customerId: true } },
                    giftCard: { select: { status: true } },
                  },
                },
              },
            })
          : null,
        customerId ? prisma.customer.findFirst({ where: { id: customerId, venueId }, ...nombre }) : null,
        waiterId ? prisma.staffVenue.findFirst({ where: { staffId: waiterId, venueId, active: true }, select: { staff: nombre } }) : null,
        orderId
          ? prisma.referral.findFirst({
              where: { qualifyingOrderId: orderId, venueId, status: 'PENDING' },
              select: { id: true, referrerCustomer: nombre },
            })
          : null,
      ])
      const titular = cuenta?.orderCustomers.find(c => c.isPrimary)
      const duenaId = beneficiarioDeLaVenta(titular?.customerId, cuenta?.customerId)
      const duena = beneficiarioDeLaVenta(titular?.customer, cuenta?.customer)
      const { anulada, debe, conEste, visto }: Partial<ReturnType<typeof cuentaConEstePago>> = cuenta
        ? cuentaConEstePago(cuenta, { amount, tipAmount: tipAmount ?? 0 })
        : {}

      const pago = {
        idempotencyKey,
        amount: money2(amount),
        tipAmount: money2(tipAmount ?? 0),
        method: MANUAL_METHOD_MAP[method],
        source: MANUAL_SOURCE_MAP[src],
        ...(orderId ? { orderId } : {}),
        ...(pedida ? { customerId: pedida } : {}),
        ...(waiterId ? { waiterId } : {}),
        ...(externalSource ? { externalSource } : {}),
        ...(reason ? { reason } : {}),
      }
      const registrado = async (p: Payment, yaEstaba = false) =>
        text({
          ok: true,
          ...(yaEstaba ? { alreadyRecorded: true } : {}),
          payment: { id: p.id, amount: num(p.amount), tip: num(p.tipAmount), method: p.method, status: p.status, orderId: p.orderId },
          // El pago ya quedó: que falle esta lectura no lo vuelve un error.
          ...(p.orderId &&
            (await comoQuedo(venueId, { orderId: p.orderId, createdAt: p.createdAt }, { quien, esCuenta: !!orderId, yaEstaba }).catch(
              err => {
                logger.warn('[MCP] El pago manual quedó y no se pudo leer su cuenta', {
                  venueId,
                  orderId: p.orderId,
                  error: (err as Error).message,
                })
                return { message: 'El pago quedó registrado, pero no pude leer cómo quedó la cuenta: búscala para ver su saldo.' }
              },
            ))),
        })

      // Con la llave ya usada el servicio contesta lo que hizo: que después cambie la clienta no lo vuelve «ya cambió». Y si se perdió la
      // respuesta y piden otra vista previa, no se anuncia un segundo pago que nunca se va a guardar.
      let yaSeHizo: Payment | null
      try {
        yaSeHizo = await pagoYaRegistrado(prisma, venueId, scope.staffId, pago)
      } catch (err) {
        return text(porQueNo(err))
      }
      if (yaSeHizo && !confirm) return registrado(yaSeHizo, true)
      if (!yaSeHizo) {
        // Con la recomendación que se cumpliría: capturada después de la vista previa, premiaría a alguien sin haberlo dicho.
        const cumple = (conEste?.isFullyPaid && recomendado?.id) || null
        const otra = cayoEnOtro([orderId ?? null, duenaId ?? customerId ?? null, visto ?? null, cumple])
        if (otra) return otra
      }

      if (!confirm) {
        // 🔴 R8-3b (Codex recheck-12 P3): una venta YA cobrada (PAID/REFUNDED) se rechaza desde la vista previa, con el mismo mensaje
        // que la confirmación (R7-1): no se le pide al humano confirmar algo que se va a rechazar. La confirmación la sigue decidiendo
        // el servicio bajo su candado.
        if (cuenta && esVentaCerrada(cuenta.paymentStatus)) return text({ ok: false, error: MENSAJE_VENTA_YA_COBRADA })
        if (orderId && !cuenta) return text({ ok: false, error: 'No encuentro esa cuenta en esta sucursal.' })
        // Sólo la de un pedido en línea se reabre con dinero, y nunca si se pagó con tarjeta en línea (lo mismo que contesta el servicio).
        if (cuenta && anulada && !cuenta.onlineOrder)
          return text({ ok: false, error: textoDeCuentaAnulada(cuenta.mergedIntoOrderId, MENSAJE_CUENTA_ANULADA) })
        if (orderId && cuenta?.onlineOrder)
          try {
            await assertNotCardOnlineOrderInTx(prisma, { venueId, orderId })
          } catch (err) {
            if (!(err instanceof AppError)) throw err
            return text({ ok: false, error: err.message })
          }
        if (customerId && !cliente) return text({ ok: false, error: 'El cliente seleccionado no pertenece a esta sucursal' })
        if (waiterId && !atendio) return text({ ok: false, error: 'La persona que atendió no pertenece a esta sucursal' })

        const pedido = customerId ? quien(cliente) : null
        const queda = duenaId ? quien(duena) : pedido
        const mesero = nombreDeLaClienta(atendio?.staff)
        // Una venta aparte sin nadie más queda como atendida por quien la registra.
        const atiende =
          mesero ??
          (orderId ? null : nombreDeLaClienta(await prisma.staff.findUnique({ where: { id: scope.staffId }, ...nombre }))) ??
          'quien la registra'
        // La de un encargo, con los mismos frenos que al registrarlo.
        if (cuenta?.workOrderId && debe)
          try {
            revisarAbono(cuenta, new Prisma.Decimal(money2(amount)), debe)
          } catch (err) {
            return text(porQueNo(err))
          }
        if (debe && conEste && conEste.paidAmount.greaterThan(conEste.total))
          return text({ ok: false, error: `El pago excede el saldo pendiente. Pendiente: ${debe.toFixed(2)}` })

        // Sólo al quedar pagada entrega, premia y descuenta.
        const salda = !orderId || !!conEste?.isFullyPaid
        const paquetes =
          cuenta?.onlineOrder?.requiresAcceptance === false ? cuenta.items.filter(i => i.creditPackId && !i.creditPackPurchase) : []
        const titularDe = (i: (typeof paquetes)[number]) => i.creditPackLineTitular?.customerId ?? cuenta?.customerId ?? ''
        const titulares = paquetes.length
          ? await prisma.customer.findMany({
              where: { venueId, id: { in: paquetes.map(titularDe) } },
              select: { id: true, firstName: true, lastName: true },
              take: paquetes.length,
            })
          : []
        const sobres = cuenta?.items.filter(i => i.giftCard?.status === 'PENDING') ?? []
        const entrega = [
          ...paquetes.map(i => {
            const para = titulares.find(t => t.id === titularDe(i))
            return `se entrega el paquete «${i.productName}»${para ? ` a ${quien(para)}` : ''}`
          }),
          sobres.length &&
            `${sobres.length > 1 ? `se activan ${sobres.length} tarjetas de regalo` : 'se activa una tarjeta de regalo'} por ${formatoPesos(sobres.reduce((t, i) => t.plus(i.total), new Prisma.Decimal(0)))}`,
        ].filter(x => !!x) as string[]
        // Los acompañantes cuentan su visita sólo si la cuenta tiene (o va a tener) un titular (`awardLoyaltyForPaidOrder`).
        const acompanan = titular || (customerId && !duenaId) ? (cuenta?.orderCustomers.filter(c => c.customerId !== duenaId) ?? []) : []
        const deTarjetas = !!cuenta?.items.some(i => i.giftCard)
        const conVisita = salda && !!queda && !deTarjetas
        const cuentaPara = [
          conVisita &&
            (acompanan.length && !verClientes
              ? `la visita de ${acompanan.length + 1} clientes`
              : `la visita de ${enLista(contados([queda, ...acompanan.map(c => quien(c.customer))]))}`),
          'el corte',
          !deTarjetas && 'las comisiones', // vender tarjetas de regalo no comisiona
        ].filter(x => !!x) as string[]
        // Los puntos, sobre la venta sin propina y con la misma regla que al acreditar.
        const sinPropina = conEste ? conEste.total.minus(conEste.tipAmount).toNumber() : amount
        const conPaquete = !!cuenta?.items.some(i => i.creditPackId)
        const gana = conVisita
          ? await loQueGanaHoy(
              venueId,
              orderId ? await premioDeLaVenta(venueId, orderId, sinPropina, conPaquete) : { base: sinPropina, sinSello: false },
              orderId,
            )
          : { puntos: 0, sello: false }
        const suTitular = duenaId ?? customerId
        const avisaSuTarjeta = gana.sello && !!suTitular && (await leLlegariaSuTarjeta(venueId, suTitular))
        // Qué sale lo decide el descuento al correr, después del pago: aquí va la regla y qué renglones revisa hoy; al terminar, lo que salió.
        const existencias = orderId && salda ? await existenciasPorRevisar(venueId, orderId) : null
        const porRevisar = enRenglones(existencias?.renglones ?? [])
        const titularDice = verClientes && queda ? queda[0].toUpperCase() + queda.slice(1) : 'El cliente'
        const pedidoEnLinea = aDondeVaElPedido(cuenta?.onlineOrder, {
          anulada: !!anulada,
          pagada: salda,
          preparables: !conPaquete || !!cuenta?._count.items,
        })

        // Que este abono la salde ya va en `cayoEnOtro`: con eso, el segundo abono igual no se vería repetido.
        siSeRepite({ en: [orderId ?? null, duenaId ?? customerId ?? null] })
        return text({
          ok: false,
          requiresConfirmation: true,
          preview: {
            amount: round2(amount),
            tip: round2(tipAmount ?? 0),
            method: MANUAL_METHOD_MAP[method],
            source: MANUAL_SOURCE_MAP[src],
            mode: orderId ? 'attach-to-order' : 'standalone-bookkeeping-entry',
            orderId: orderId ?? null,
            orderNumber: cuenta?.orderNumber ?? null,
            externalSource: externalSource ?? null,
            customer: queda,
            // En una cuenta que ya existe, quien atendió no se toca.
            servedBy: orderId ? null : atiende,
            ...(reason ? { reason } : {}),
            ...(duenaId && customerId && duenaId !== customerId ? { requestedCustomer: pedido } : {}),
            ...(orderId && mesero ? { requestedServedBy: mesero } : {}),
            // Las que no caben en el mensaje, completas.
            ...(porRevisar.length > MAX_EXISTENCIAS_EN_EL_MENSAJE ? { stockToReview: porRevisar } : {}),
          },
          message: [
            `Se registra un pago de ${formatoPesos(amount)}${tipAmount ? ` más ${formatoPesos(tipAmount)} de propina` : ''} ${FORMA_DEL_PAGO[method]}` +
              (externalSource ? `, que entró por ${externalSource},` : '') +
              (cuenta
                ? ` en la cuenta ${cuenta.orderNumber}${duenaId ? ` de ${queda}` : queda ? `, que queda a nombre de ${queda}` : ''}.`
                : ` como venta aparte${queda ? `, a nombre de ${queda} y` : ','} atendida por ${atiende}.`),
            reason && `Motivo: «${reason}».`,
            duenaId &&
              customerId &&
              duenaId !== customerId &&
              `Pediste ponerlo a nombre de ${pedido}${pedido === queda && verClientes ? ' (otra ficha con el mismo nombre)' : ''}, pero la cuenta ya es de ${queda} y así se queda.`,
            orderId && mesero && `Pediste anotar que atendió ${mesero}, pero en una cuenta que ya existe eso no cambia.`,
            anulada && 'La cuenta está cancelada: con este pago se reabre.',
            pedidoEnLinea,
            debe &&
              conEste &&
              `Hoy debe ${formatoPesos(debe)}: con este pago ${conEste.isFullyPaid ? 'queda pagada' : `quedarían por pagar ${formatoPesos(conEste.remainingBalance)}`}.`,
            entrega.length &&
              salda &&
              `Al quedar pagada, ${enLista(entrega)}; si algo no cuadra, queda por revisar y te lo digo al terminar.`,
            salda &&
              recomendado &&
              `También se cumple la recomendación de ${quien(recomendado.referrerCustomer)}, que puede ganar un premio.`,
            `Cuenta para ${enLista(cuentaPara)}.`,
            gana.puntos
              ? `${titularDice} gana puntos: hoy serían al menos ${gana.puntos}${gana.sello ? ', y puede ganar un sello' : ''}.`
              : gana.sello && `${titularDice} puede ganar un sello.`,
            avisaSuTarjeta && 'Si gana su primer sello, se le manda un correo con su tarjeta: aquí no se confirma que le llegue.',
            existencias?.yaPaso && 'Volver a pagarla no descuenta existencias otra vez.',
            existencias?.conProductos &&
              // Un renglón que se revisa puede no llevar nada (su extra está ligado a un producto sin existencias).
              `Al quedar pagada se descuenta de existencias lo que lleven sus productos y extras${porRevisar.length ? `: hoy se revisaría lo de ${nombradas(porRevisar)}, y al terminar te digo qué salió` : '; hoy, nada'}.`,
          ]
            .filter(Boolean)
            .join(' '),
        })
      }

      try {
        const payment = await createManualPayment(venueId, scope.staffId, { ...pago, visto })
        await auditMcpWrite(scope, {
          action: 'MANUAL_PAYMENT_RECORDED',
          entity: 'Payment',
          entityId: payment.id,
          venueId,
          data: {
            amount: num(payment.amount),
            tip: num(payment.tipAmount),
            method: payment.method,
            orderId: payment.orderId,
            source: MANUAL_SOURCE_MAP[src],
          },
        })
        return registrado(payment)
      } catch (err) {
        return text(porQueNo(err))
      }
    },
  )
}
