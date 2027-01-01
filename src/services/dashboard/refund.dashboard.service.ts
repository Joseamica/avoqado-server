import { operationHash } from '@/utils/operationHash'
/**
 * Dashboard Refund Service
 *
 * Issues a refund from the dashboard against an existing Payment.
 * Creates a new Payment with type=REFUND and a negative amount, tracking the
 * cumulative refunded total on the original payment's `processorData`.
 *
 * Simpler than the TPV flow (which needs terminal SDK data) — works for cash
 * and "manual" refunds entered by staff from the web dashboard.
 */

import {
  CardBrand,
  PaymentFundsFlow,
  PaymentMethod,
  PaymentSource,
  PaymentType,
  Prisma,
  type PrismaClient,
  TransactionStatus,
} from '@prisma/client'
import logger from '../../config/logger'
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../../errors/AppError'
import prisma from '../../utils/prismaClient'
import { withDeadlockRetry, type TxConReintento } from '../../utils/serializableRetry'
import { restockOrderItems } from './inventoryRestock.service'
import { generateAndStoreReceipt } from './receipt.dashboard.service'
import { enqueueRefundPaymentEffectsInTx } from '../tpv/paymentEffects.service'
import { asegurarObligacionDeCostoNegativo, costearYProyectarReembolso } from '../payments/deferredTransactionCost.service'
import { logAction } from './activity-log.service'
import { avisarQueCambioLaCuenta } from '@/services/shared/avisoDeCuentaCambiada'
import { fijarSaldoReabiertoEnTx, subirVersionDeValesTrasCommit, type SaldoReabierto } from '@/services/shared/saldoReabiertoAlReembolsar'
import type { FiscalCongelado } from '../fiscal/deliveryFiscalDelta'
import { devolverConEfectivo, sePuedeEscogerComoDevolver, type DevolverEnDinero } from '../tpv/terminalRefundTarget'
import { DE_QUE_ENCARGO, encargoDelCobro } from '../shared/cuentaDeEncargo'
import { decidirDestinoDelReembolso, errorDeNoAdmitido, type PermisoDeReembolso } from '../shared/destinoDelReembolso'
import { cajaDelCobroDeLaPeticion, prepararCajaDelCobro } from '../shared/cajaDelCobro'
import { type Caja, cajaDelPago } from '../shared/cajaDelAparato'
import { paymentIsAvoqadoSettled } from '../shared/tenderSemantics'
import { assertCardRefundGoesThroughOnlineOrders } from '../online-ordering/card/guards'
import { GiftCardError } from '../giftCards/giftCardErrors'
import {
  MENSAJE_SALDO_SOLO_A_SALDO,
  alRegistrarReembolsoEnTx,
  avisarVentaDeTarjetasCanceladaPorReembolso,
  bloquearSobresDelReembolsoEnTx,
} from '../giftCards/giftCardCancel.service'
import { isGiftCardTenderKind } from '../giftCards/giftCardTender'
import { cajaParaDevolverEnTx, marcaDeLaCajaAlGuardar, postCashRefundToDrawer, salidaDelReembolsoEnTx } from '../shared/cashDrawerPosting'
import { reverseStampForOrder } from '../wallet/stampLedger.service'
import { devueltoDeLasPiezas } from '../shared/parteDeUnidades'
import { NO_SE_PUEDE_POR_ARTICULOS, leerDevolvibleDeLaOrden } from '../fiscal/cobradoDeLaOrden'
import { TOPES_POR_ORDEN } from '../fiscal/librosDeOrdenes'
import { comisionQueRegresaCents } from '../mercado-pago/comisionQueRegresa'
import { computeTenderCommission } from './tenderType.dashboard.service'
import {
  ORDER_LOCK_WAIT_BUDGET,
  claimShiftForRefund,
  lockExistingOrderForPayment,
  marcasDeLaCorreccion,
  recordRefundAuthorityReconciliation,
  recordPendingPaymentShiftReconciliation,
  refundAuthorityReassignmentWasRecorded,
  resolvePaymentShiftReconciliationEnabled,
} from '../shared/paymentShiftClaim'
import type { Correccion } from '../workOrders/dinero'
import {
  acumuladoPersistido,
  ajustarRepartoAComponentesRestantes,
  centavosDevueltosPorComponente,
  centavosYaDevueltos,
  esCantidadNoNegativaEnCentavos,
  esCantidadPositivaEnCentavos,
} from '../shared/devueltoDeUnCobro'
import {
  EXCHANGE_REFUND_ROLE,
  type ExchangeRefundRole,
  cuentasDeLaCompra,
  cuentasDeLaCompraBloqueadaEnTx,
  WHERE_PAYMENT_IS_NOT_EXCHANGE_CREDIT,
} from '../exchanges/exchangeMarks'
import { anotarRegresoDeArticulosEnTx, type Regreso } from '../inventory/reponerLoQueFalta'
import { applyCustomerReturnPosting } from '../inventory/inventoryPosting.service'
import { isExchangeCreditTenderKind } from '../exchanges/exchangePredicates'
import { isReservationPrepaymentTenderKind } from '../reservation/reservationPrepaymentPredicates'
import { chainRefundSemanticsInTx } from '../exchanges/exchangeTx'
import { prepararSobreDeSaldoAFavorEnTx, type AbonoDeSaldoAFavor, type SobrePreparado } from '../giftCards/giftCardLedger'
import { tomarCandadoPrimerSobreSiHaceFaltaEnTx } from '../storeCredit/primerSobreLock'
import { resolveStoreCreditTenderInTx } from '../storeCredit/storeCreditTender'
import { raizYaDevuelta, respaldoVigenteDeLaRaiz } from '../storeCredit/respaldoDeLaRaiz'
import { estadoDelPaqueteEnTx, pasaDelTope, recalcularCasoDelPaqueteEnTx } from '../creditPacks/paqueteEnElFolio'
import { errorDePaquete, pesosSinSigno } from '../creditPacks/erroresDelPaquete'

export type RefundReason =
  | 'RETURNED_GOODS'
  | 'ACCIDENTAL_CHARGE'
  | 'CANCELLED_ORDER'
  | 'FRAUDULENT_CHARGE'
  | 'OTHER'
  // Ajuste compensatorio cuando la app de reparto retira un renglón (spec KDS Uber §3.1).
  | 'DELIVERY_ITEM_REMOVED'

/**
 * El motivo, en español, para la nota del movimiento de caja: ese texto lo IMPRIME el
 * ticket del corte del POS. Un "Reembolso: RETURNED_GOODS" en el papel que le queda al
 * dueño para cuadrar su caja no le dice nada.
 */
const REFUND_REASON_LABEL_ES: Record<RefundReason, string> = {
  RETURNED_GOODS: 'Devolución de producto',
  ACCIDENTAL_CHARGE: 'Cobro por error',
  CANCELLED_ORDER: 'Pedido cancelado',
  FRAUDULENT_CHARGE: 'Cargo fraudulento',
  OTHER: 'Otro motivo',
  DELIVERY_ITEM_REMOVED: 'Producto retirado por la app de reparto',
}

/**
 * D5 (Codex servidor r3 #12): la entrada con que decide este núcleo. Lo llaman el POS, el panel, el MCP y el Cambio, nunca la TPV (que
 * tiene su escritor, `refund.tpv.service.ts`); fuera de la TPV la entrada no cambia la decisión, porque `medio` ya es lo que de verdad
 * llega aquí.
 */
const ENTRADA_DEL_NUCLEO = 'PANEL' as const

export interface RefundItemInput {
  orderItemId: string
  quantity?: number // defaults to full original quantity
}

/**
 * hz:433063d4:D18 (v42): «Devolver paquete», el contrato interno de la puerta. 🔴 NUNCA llega del cuerpo HTTP: los controladores del
 * panel, del POS y del MCP arman su entrada campo por campo y no lo copian (y `bajoCandado` es una función: un JSON no la trae).
 * Con él: el importe es `amountCents`, todo venta y sin propina, por el renglón del paquete; si las devoluciones de la cuenta ya no
 * son `devolucionesDelFolioVistas`, `PACK_NEW_REFUND`; lo que no cabe, `PACK_OVER_LINE`; y `bajoCandado` corre en la misma
 * transacción, con la cuenta y el cobro bloqueados, justo antes del turno.
 */
export interface DevolucionDelPaquete {
  orderItemId: string
  amountCents: number
  devolucionesDelFolioVistas: string[]
  bajoCandado: (tx: Prisma.TransactionClient, cobro: CobroBloqueado) => Promise<void>
}

/**
 * `alTerminar` corre al final de la transacción de una devolución nueva. `reabrio`: lo devuelto vuelve a deberse. `correccion`: no salió dinero,
 * el abono se anotó de más; se resta de la caja y del turno donde entró, nunca de los de hoy.
 */
export interface DevolucionDeEncargo {
  alTerminar: (tx: TxConReintento, r: { refundPaymentId: string; reabrio: boolean }) => Promise<void>
  correccion?: Correccion
}

export interface IssueRefundInput {
  /**
   * Máquina de efectivo (Codex r2, familia B): el permiso que concedió la autorización de ESTA entrada (`permisoDeReembolsoSegunElCobro`
   * o el MCP). Si el escritor va a sacar billetes de la gaveta y el concedido no es `payments:refund-to-cash`, 403 y no se escribe nada.
   * Ausente (las llamadas internas): sin esa comprobación.
   */
  permisoConcedido?: PermisoDeReembolso
  idempotencyKey?: string
  venueId: string
  paymentId: string
  // Either `amount` (amount refund) or `items` (item refund) — if `items` is
  // provided, amount is computed server-side as sum(item.total).
  amount?: number // in cents — positive
  items?: RefundItemInput[] // item-level refund
  /** Order item ids to restock (subset of refunded items with QUANTITY inventory) */
  restockItemIds?: string[]
  reason: RefundReason
  staffId?: string | null
  note?: string | null
  /**
   * Explicit tip-side of the refund, in cents. When omitted, amount-only
   * refunds split proportionally to the original's sale/tip ratio. When set,
   * the full `amount` is split as: tipRefund = tipRefundCents,
   * salesRefund = amount - tipRefundCents. Must be >= 0 and within the original
   * payment. Under the original-payment lock, the requested/default split is
   * rebalanced to the remaining sale/tip components. Item-refunds are 100% sale
   * plus the tip the caller chose (`tipRefundCents`, validated against the
   * remaining tip): the tip is ADDED on top of the items, never carved out of them.
   *
   * Use cases:
   *   - `tipRefundCents = 0`: refund only the sale portion, leave the staff tip intact.
   *   - `tipRefundCents = amount`: refund only the tip (accidental tip charge, etc.).
   *   - `tipRefundCents = X`: custom split (e.g. partial tip return).
   */
  tipRefundCents?: number
  /**
   * Con qué se devolvió el dinero, si NO fue por el mismo medio (30-sep-2026). Ausente = como siempre.
   * Sólo se acepta donde `sePuedeEscogerComoDevolver` es verdadero; si no, 400.
   */
  refundMethod?: DevolverEnDinero
  /**
   * Saldo a favor (spec 2026-10-30-saldo-a-favor §5.3): lo devuelto se abona al sobre de la clienta en la MISMA transacción que la
   * devolución, con el medio de sistema `STORE_CREDIT` como destino. Excluyente con `refundMethod`. Quien llama ya preparó los medios
   * fuera de la transacción (`prepararMediosDeSaldoAFavor`).
   */
  aSaldoAFavor?: { customerId: string; abonar: AbonarSaldoAFavor }
  /**
   * S10 (I1): las reglas que pueden cambiar entre el envío y el reenvío (la marca de la terminal, «Sólo saldo a favor», las llaves).
   * Corren con el cobro ya bloqueado y DESPUÉS de reconocer la llave: una repetición siempre contesta lo escrito, nunca un rechazo
   * que la primera petición —todavía esperando el candado— ya no vio. Lanzar aquí no escribe nada. No entra en la huella (es función).
   */
  reglasBajoCandado?: (tx: Prisma.TransactionClient, cobro: CobroBloqueado) => Promise<void>
  /**
   * Pedidos en línea fase 2: sólo lo pone el reembolso de Pedidos en línea (que devuelve a la tarjeta con Stripe). Sin él, el cobro de
   * Stripe de un pedido con tarjeta no se devuelve por aquí (409 `ONLINE_ORDER_REFUND_VIA_ONLINE_ORDERS`).
   */
  viaOnlineOrders?: true
  /**
   * Pedidos en línea fase 2 (T10): la comisión de Avoqado que Stripe devolvió con ESTA devolución, en centavos (leída de Stripe).
   * El REFUND y su `VenueTransaction` nacen con `feeAmount = −comisión` y `netAmount = −(monto − comisión)`. Ausente = fee 0, salvo un
   * cobro de Mercado Pago devuelto por el mismo medio: ahí se calcula (`comisionQueRegresaCents`, hz:42319dbd:D2).
   */
  platformFeeRefundCents?: number
  /**
   * Pedidos en línea fase 2 (T10 fix r1): la devolución a la tarjeta que se está anotando. Su monto ya está reservado contra el
   * cobro de Stripe (ver `bloquearCobroParaReembolso`); sin esto la devolución se rechazaría a sí misma.
   */
  excludeCardRefundId?: string
  /** hz:433063d4:D18: sólo lo arma la puerta del paquete (ver `DevolucionDelPaquete`). */
  paquete?: DevolucionDelPaquete
  /** Sólo Encargos (`regresarDinero`). Trae funciones a propósito: un cuerpo HTTP nunca las trae (como `paquete`). */
  encargo?: DevolucionDeEncargo
  /** hz:866db0a4:D5: sólo lo pone `ensayarReembolso`: corre completo, con todas sus reglas, y deshace la transacción al final. */
  ensayo?: true
}

export interface IssueRefundResult {
  refundId: string
  originalPaymentId: string
  amount: number // decimal (positive)
  remainingRefundable: number
  status: string
  /** Saldo a favor: lo que se abonó al sobre de la clienta (sólo con `aSaldoAFavor`, y no en una repetición por llave). */
  abono?: AbonoDeSaldoAFavor
}

/**
 * El abono del saldo a favor, que el núcleo llama en SU transacción justo después de escribir la fila REFUND (quien llama pone el
 * folio, el personal y el tipo de `abonarSaldoAFavorEnTx`). `fila` es lo que la fila devolvió: su orden y su monto (venta + propina).
 */
export type AbonarSaldoAFavor = (
  tx: TxConReintento,
  refundPaymentId: string,
  preparado: SobrePreparado,
  fila: { orderId: string; montoCents: number },
) => Promise<AbonoDeSaldoAFavor>

/**
 * Todo código `STORE_CREDIT_` es un 4xx sin escritura: las apps lo toman como rechazo definitivo. Al revés también vale para el POS
 * (S10, I2): con destino saldo a favor, `issuePosRefund` y `createExchange` sacan todo 4xx sin ese prefijo como `STORE_CREDIT_REJECTED`
 * (`comoRechazoDeSaldo`), salvo los que pueden salir aunque ya se haya escrito (IDEMPOTENCY_KEY_REUSED, ACTOR_MISMATCH, REFUND_AUTHORITY_*, ORDER_LOCK_SCOPE_TOO_LARGE) y 401/403/408/429.
 */
function destinoEnConflicto(): BadRequestError {
  return new BadRequestError(
    'Un reembolso a saldo a favor no admite escoger otro medio para devolver.',
    'STORE_CREDIT_REFUND_METHOD_CONFLICT',
  )
}

/**
 * D2: ¿la tarjeta del cobro era internacional? Con la misma regla que el reporte de ventas (`IS_INTERNATIONAL_SQL`, la veracidad de
 * JavaScript sobre `processorData.isInternational`), para que la devolución quede en el mismo renglón que su cobro.
 */
function esInternacional(processorData: Prisma.JsonValue | null): boolean {
  return !!asRecord(processorData).isInternational
}

interface LockedPaymentRow {
  id: string
  venueId: string
  status: string
  type: PaymentType
  method: string
  source: string | null
  amount: unknown
  tipAmount: unknown
  orderId: string | null
  shiftId: string | null
  merchantAccountId: string | null
  processorData: Prisma.JsonValue | null
  /** T10 fix r1: el PaymentIntent de Stripe (u otra referencia del procesador); con él se ven las devoluciones a tarjeta en curso. */
  processorId: string | null
  /** hz:42319dbd:D2: con `mercadopago`, la devolución lleva la parte de `feeAmount` que Mercado Pago regresa. */
  processor: string | null
  feeAmount: unknown
  /** D2: la marca de la tarjeta (AMEX, Visa…); la devolución por el mismo medio la hereda para que el reporte la ponga en su renglón. */
  cardBrand: string | null
  // Proyección de `tenderSemantics`: la ÚNICA autoridad sobre "¿este dinero estaba
  // en el cajón?". Se leen del pago ORIGINAL: el reembolso hereda su método salvo que el
  // cajero escoja con qué devolver (`devolverCon`), y aun entonces deciden si puede escoger.
  fundsFlow: string | null
  externalSource: string | null
  tenderTypeId: string | null
  tenderCountsAsCash: boolean | null
  // Identidad del tipo del catálogo. El reembolso la HEREDA: el desglose del corte
  // agrupa por `tenderLabel`, así que sin esto la venta salía bajo "Uber Eats" y su
  // devolución en el genérico — el neto POR TIPO mentía.
  tenderRevision: number | null
  tenderLabel: string | null
  tenderCaptureTip: boolean | null
  tenderSatFormaPago: string | null
  /** % de comisión CONGELADO en el cobro: el núcleo lo usa para revertirla en proporción. */
  tenderCommissionPercent: Prisma.Decimal | null
  /** Máquina de efectivo (A6): el folio de la QuickPay. Con él, devolver en efectivo sale del cajón (`devuelveEfectivoDeLaMaquina`). */
  cashMachineRef?: string | null
}

interface RefundPaymentRow {
  id: string
  /** Venta devuelta, en PESOS y en negativo. */
  amount: unknown
  /**
   * 🔴 Propina devuelta, en PESOS y en negativo. Hasta el 3-sep-2026 el `SELECT` NI SIQUIERA
   * la pedía, así que lo ya devuelto se medía sólo sobre la venta mientras el remanente se
   * medía sobre `amount + tipAmount`: dos bases distintas para el mismo cobro, y por ahí
   * salían $130 sobre un cobro de $120. Quien la quite del `SELECT` no rompe el compilador
   * —el tipo de un `$queryRaw` se declara a mano— pero `centavosDevueltosDeFilas` revienta
   * al no encontrar la llave, que es lo que impide que vuelva a pasar en silencio.
   */
  tipAmount: unknown
  /** hz:42319dbd:D2: por dónde salió el dinero y qué comisión regresó (en negativo). Sólo los pide `bloquearCobroParaReembolso`. */
  fundsFlow?: string | null
  feeAmount?: unknown
  processorData: Prisma.JsonValue | null
  createdAt: Date
  status: string
  /** Lo que esta devolución volvió a deber (D19): con algo aquí no fue «por un producto», fue un abono que se deshizo. */
  reopenedAmount?: unknown
}

export interface ExistingRefundedItem {
  orderItemId: string
  quantity: number
  /** Lo del producto. Su parte del servicio va aparte (`serviceChargeCents`, hz:28d26371:D3). */
  amountCents: number
  serviceChargeCents: number
  /** Alguna devolución guardada trae una fracción de pieza. Se marca por devolución: 0.1 + 0.05 + 0.05 + 0.8 suman 1 exacto. */
  traeFraccion?: true
}

/** Una devolución que salió de varios cobros de la misma cuenta, como la guarda cada una de sus filas (hz:801a9cf9:D2). */
export interface RefundGroup {
  /** El cobro desde el que se pidió: con él y la llave se reconoce el reenvío. */
  routePaymentId: string
  totalCents: number
  /** Lo que le quedó por devolver al cobro de la ruta (lo que contesta el reenvío). */
  routeRemainingAfterCents: number
  parts: Array<{ paymentId: string; saleCents: number; tipCents: number }>
  /** Las devoluciones de la terminal (sus filas REFUND) que ya habían regresado parte de estos productos. Cada una sirve UNA vez. */
  covers?: string[]
}

export interface RefundedItemSnapshot {
  orderItemId: string
  quantity: number
  /** Lo del PRODUCTO, sin su parte del servicio: lo que comparan la factura, la comisión y los reportes contra lo que cobró el producto. */
  amountCents: number
  amount: number
  /** hz:28d26371:D3: lo que regresó de su parte de los cobros por servicio en %. La venta devuelta = Σ (`amountCents` + `serviceChargeCents`). */
  serviceChargeCents?: number
  /** Lo que de este renglón ya había regresado la terminal por importe (`RefundGroup.covers`): cuenta como devuelto, pero no salió en esta fila. */
  coveredCents?: number
  coveredServiceCents?: number
  productName: string | null
  productId: string | null
  /** Lo que cobraba el renglón entero, y sus piezas, en el momento de devolver. Sólo una devolución por piezas lo dice. */
  lineChargedCents?: number
  lineQuantity?: number
}

export interface RefundTransactionResult {
  /** «Regresa lo que salió menos lo que ya regresó» (28-oct): lo anotado en la transacción; se aplica después del commit. */
  regreso: Regreso | null
  refundPaymentId: string
  /** D19: lo que este reembolso volvió a deber (sólo si la cuenta todavía debía); se audita después del commit. */
  saldoReabierto?: SaldoReabierto
  originalPaymentId: string
  originalOrderId: string
  refundedItems: RefundedItemSnapshot[]
  remainingAfterCents: number
  refundAmountCents: number
  originalMethod: string
  rootPaymentId?: string
  refundTender: {
    method: string
    fundsFlow: string | null
    tenderTypeId: string | null
    tenderCountsAsCash: boolean | null
  }
  /** Tarjetas de regalo (B1 r1): este reembolso dejó en $0 una venta de tarjetas sin pagar y la canceló en la misma tx. */
  cuentaDeTarjetasCancelada: boolean
  abono?: AbonoDeSaldoAFavor
  /** Máquina de efectivo (A6): el `PAY_OUT` ya se escribió en la transacción, en la caja que autorizó la devolución. */
  salidaDeCajaEnTx?: true
  /** Varias cajas (D-M15): la caja guardada en el reembolso; de su cajón sale el efectivo. */
  caja: Caja
}

function toCents(value: unknown): number {
  return Math.round(Number(value || 0) * 100)
}

function centsToNumber(cents: number): number {
  return cents / 100
}

function centsToDecimal(cents: number): Prisma.Decimal {
  return new Prisma.Decimal(cents).div(100)
}

function asRecord(value: Prisma.JsonValue | Record<string, unknown> | null | undefined): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

export function collectExistingRefundedItems(
  refundRows: Array<{ processorData: Prisma.JsonValue | null }>,
): Map<string, ExistingRefundedItem> {
  const byOrderItemId = new Map<string, ExistingRefundedItem>()

  for (const refund of refundRows) {
    const processorData = asRecord(refund.processorData)
    const refundedItemsRaw = Array.isArray(processorData.refundedItems) ? processorData.refundedItems : []

    for (const itemRaw of refundedItemsRaw) {
      if (!itemRaw || typeof itemRaw !== 'object' || Array.isArray(itemRaw)) continue
      const item = itemRaw as Record<string, unknown>
      const orderItemId = typeof item.orderItemId === 'string' ? item.orderItemId : null
      if (!orderItemId) continue

      const quantity = Number(item.quantity || 0)
      const amountCents =
        typeof item.amountCents === 'number' ? item.amountCents : typeof item.amount === 'number' ? Math.round(item.amount * 100) : 0

      const current = byOrderItemId.get(orderItemId) || { orderItemId, quantity: 0, amountCents: 0, serviceChargeCents: 0 }
      const cubierto = (cents: unknown) => (typeof cents === 'number' ? cents : 0)
      current.quantity += quantity
      current.amountCents += amountCents + cubierto(item.coveredCents)
      current.serviceChargeCents += cubierto(item.serviceChargeCents) + cubierto(item.coveredServiceCents)
      if (!Number.isInteger(quantity)) current.traeFraccion = true
      byOrderItemId.set(orderItemId, current)
    }
  }

  return byOrderItemId
}

/**
 * Lo ya devuelto de cada renglón en TODA la orden —todas las devoluciones de todos sus cobros—, no sólo en un cobro: en una
 * cuenta dividida un artículo se devolvería una vez por cobro. Se llama con la orden ya bloqueada (`lockExistingOrderForPayment`),
 * así que ningún cobro de la cuenta devuelve en medio. Sólo la proyección de `refundedItems`, con tope
 * (`TOPES_POR_ORDEN.movimientos`): pasado el tope no se adivina, se pide la devolución por importe.
 * ⚠️ SIN filtro de `status` a propósito, como la lectura por cobro (`bloquearCobroParaReembolso`): son CANTIDADES devueltas;
 * filtrar dejaría volver a devolver por otro cobro el artículo de una devolución no completada.
 */
export async function refundedItemsOfOrder(
  tx: Prisma.TransactionClient | PrismaClient,
  venueId: string,
  orderId: string,
): Promise<Map<string, ExistingRefundedItem>> {
  const devolucionesDeLaOrden = await tx.$queryRaw<Array<{ id: string; processorData: Prisma.JsonValue }>>(Prisma.sql`
    SELECT id, jsonb_build_object('refundedItems', "processorData"->'refundedItems') AS "processorData"
    FROM "Payment"
    WHERE "venueId" = ${venueId}
      AND "orderId" = ${orderId}
      AND type = CAST(${PaymentType.REFUND} AS "PaymentType")
    ORDER BY "createdAt" ASC, id ASC
    LIMIT ${TOPES_POR_ORDEN.movimientos + 1}
  `)
  if (devolucionesDeLaOrden.length > TOPES_POR_ORDEN.movimientos) {
    throw new BadRequestError(NO_SE_PUEDE_POR_ARTICULOS.TOPE, 'REFUND_ITEMS_NOT_ATTRIBUTABLE')
  }
  return collectExistingRefundedItems(devolucionesDeLaOrden)
}

/**
 * Lo mismo, para PINTAR el detalle de un cobro (hz:801a9cf9:D2): en una cuenta pagada con varios cobros, lo devuelto desde otro también
 * cuenta. Pasado el tope no hay lectura de toda la cuenta: quedan las devoluciones de ese cobro, y el escritor las rechaza por artículos.
 */
export async function devueltoParaElDetalle(
  venueId: string,
  orderId: string | null,
  delCobro: () => Promise<Array<{ processorData: Prisma.JsonValue | null }>>,
): Promise<Map<string, ExistingRefundedItem>> {
  if (!orderId) return new Map()
  try {
    return await refundedItemsOfOrder(prisma, venueId, orderId)
  } catch (error) {
    if (!(error instanceof BadRequestError)) throw error
    return collectExistingRefundedItems(await delCobro())
  }
}

/**
 * hz:433063d4:D18: los ids de las devoluciones de TODA la cuenta (de todos sus cobros y de cualquier pantalla), con la cuenta ya
 * bloqueada. Es lo que la hoja de la puerta vio (`devolucionesDelFolioVistas`).
 */
export async function devolucionesDeLaCuentaEnTx(
  tx: Prisma.TransactionClient,
  venueId: string,
  orderId: string | string[],
): Promise<string[]> {
  const filas = await tx.payment.findMany({
    where: { venueId, type: PaymentType.REFUND, orderId: Array.isArray(orderId) ? { in: orderId } : orderId },
    select: { id: true },
    orderBy: { id: 'asc' },
    take: TOPES_POR_ORDEN.movimientos + 1,
  })
  return filas.map(f => f.id)
}

/** hz:801a9cf9:D2: las de la cuenta de este cobro, para que el panel se quede con ellas al abrir «Emitir reembolso» y las mande al confirmar. */
export async function devolucionesDelFolioDelCobro(venueId: string, paymentId: string): Promise<string[]> {
  const cobro = await prisma.payment.findFirst({ where: { id: paymentId, venueId }, select: { orderId: true } })
  return cobro?.orderId ? devolucionesDeLaCompraEnTx(prisma, venueId, cobro.orderId) : []
}

/** hz:801a9cf9:D2: las de la cuenta y, si hubo un Cambio, las de todas las cuentas de esa compra. Es lo que ven y mandan el POS, el panel y el asistente. */
export async function devolucionesDeLaCompraEnTx(tx: Prisma.TransactionClient, venueId: string, orderId: string): Promise<string[]> {
  return devolucionesDeLaCuentaEnTx(tx, venueId, await cuentasDeLaCompra(tx, venueId, orderId))
}

const RECIENTE_MS = 3 * 60_000

/**
 * hz:801a9cf9:D2: pasar a saldo a favor desde una app que no dice qué devoluciones vio (las publicadas, y todo Cambio) espera 3 minutos si
 * de esa compra acaba de salir dinero: la hoja pudo abrirse antes y lo daría otra vez. No importa quién lo devolvió ni desde qué cuenta: quien
 * confirma el envío de otra persona puede ser el mismo que ya lo rehízo. Se llama con la cuenta ya bloqueada y la llave ya reconocida.
 */
export async function rechazarSiAcabaDeDevolverseEnTx(tx: Prisma.TransactionClient, venueId: string, orderId: string): Promise<void> {
  const recientes = await tx.payment.count({
    where: {
      venueId,
      type: PaymentType.REFUND,
      orderId: { in: await cuentasDeLaCompraBloqueadaEnTx(tx, venueId, orderId) },
      createdAt: { gt: new Date(Date.now() - RECIENTE_MS) },
      // El gemelo del crédito de un Cambio no saca dinero: sólo lo pasa a la venta nueva.
      AND: [WHERE_PAYMENT_IS_NOT_EXCHANGE_CREDIT],
    },
  })
  if (recientes > 0)
    throw new ConflictError(
      'Acaba de registrarse otra devolución de esta compra. Revisa cuánto queda por devolver; si aún falta, inténtalo en 3 minutos.',
      'STORE_CREDIT_RECENT_REFUND',
    )
}

/**
 * hz:433063d4:D18: quien confirma en la puerta tiene que haber visto las devoluciones de la cuenta tal como están. Si otro gerente, la TPV o
 * el POS devolvió algo mientras la hoja estaba abierta, se revisa antes de seguir.
 */
export async function exigirDevolucionesVistasEnTx(
  tx: Prisma.TransactionClient,
  p: { venueId: string; orderId: string; compra?: true; devolucionesDelFolioVistas: string[] },
): Promise<void> {
  const actuales = p.compra
    ? await devolucionesDeLaCuentaEnTx(tx, p.venueId, await cuentasDeLaCompraBloqueadaEnTx(tx, p.venueId, p.orderId))
    : await devolucionesDeLaCuentaEnTx(tx, p.venueId, p.orderId)
  const vistas = new Set(p.devolucionesDelFolioVistas)
  // Pasado el tope la lista viene cortada y una nueva podría quedar fuera: no se adivina. La puerta del paquete sigue como estaba.
  const cortada = p.compra && actuales.length > TOPES_POR_ORDEN.movimientos
  if (cortada || actuales.length !== vistas.size || actuales.some(id => !vistas.has(id))) throw errorDePaquete('PACK_NEW_REFUND')
}

export interface RefundableLine {
  id: string
  orderPromotionId: string | null
  total: number | { toString(): string }
}

/**
 * Una promoción se reembolsa COMPLETA o no se reembolsa.
 *
 * 🔴 Devolver un componente suelto dejaría el resto cobrado a precio de
 * promoción —hamburguesa + papas por $99— y no hay regla escrita de cómo se
 * reprecia lo que queda. Peor: el reembolso por artículo usa `OrderItem.total`
 * y no sabría si la unidad devuelta era la pagada o la regalada de un 2x1.
 */
/**
 * 🔴 Una línea de promoción se reembolsa con su cantidad COMPLETA: en un 2x1 la
 * línea (quantity 2) mezcla una unidad pagada y una regalada; reembolsar 1
 * prorratearía neto/2 sin saber CUÁL unidad regresó — la ambigüedad
 * pagada-vs-regalada que el todo-o-nada de la promoción existe para bloquear.
 */
export function assertPromotionLineFullQuantity(line: { orderPromotionId?: string | null; quantity: number }, refundQty: number): void {
  if (line.orderPromotionId && refundQty !== line.quantity) {
    throw new BadRequestError('Las líneas de una promoción se reembolsan completas: devuelve la promoción entera, no una parte.')
  }
}

export function assertRefundableLines(lines: RefundableLine[], selectedIds: string[]): void {
  const selected = new Set(selectedIds)
  const porPromocion = new Map<string, RefundableLine[]>()

  for (const line of lines) {
    if (!line.orderPromotionId) continue
    const grupo = porPromocion.get(line.orderPromotionId) ?? []
    grupo.push(line)
    porPromocion.set(line.orderPromotionId, grupo)
  }

  for (const [, grupo] of porPromocion) {
    const elegidas = grupo.filter(l => selected.has(l.id)).length
    if (elegidas > 0 && elegidas < grupo.length) {
      throw new BadRequestError('Una promoción se reembolsa completa. Selecciona todos sus productos o ninguno.')
    }
  }
}

function refundAuthorityUnavailable(): ConflictError {
  return new ConflictError(
    'El cobro cambió mientras iniciaba el reembolso. Verifica su asignación antes de continuar.',
    'REFUND_AUTHORITY_UNAVAILABLE',
  )
}

/** El cobro original bloqueado y lo ya devuelto de él, leído dentro del tx del reembolso. */
export interface CobroBloqueado {
  /** `tenderSystemKind` (tarjetas de regalo, 1a): la marca del tender de sistema, leída bajo el candado. */
  original: LockedPaymentRow & { orderId: string; tenderSystemKind: string | null }
  existingRefunds: RefundPaymentRow[]
  alreadyRefundedCents: number
  refundedSalesCents: number
  refundedTipsCents: number
  unclassifiedPriorRefundCents: number
  /** T10 fix r1: lo apartado por devoluciones a tarjeta de pedidos en línea que Stripe aún no confirma (sin renglón todavía). */
  reservedByCardRefundsCents: number
  /**
   * hz:866db0a4:D5: el reembolso a la tarjeta de ESTE cobro de liga que Stripe todavía no confirma. El candado sólo informa; contesta cada
   * quien (`issueRefund` tras reconocer la repetición; el «Cambio» ya cobrado, sin tronar). Un pedido en línea no viene aquí: sólo aparta.
   */
  enCaminoALaTarjeta: { amountCents: number } | null
  remainingBeforeCents: number
}

/** hz:866db0a4:D5: con un reembolso de la liga en camino a la tarjeta nadie registra otro: al cliente le llegaría dos veces. */
export const reembolsoEnCaminoALaTarjeta = ({ amountCents }: { amountCents: number }) =>
  new ConflictError(
    `Ya hay un reembolso de $${(amountCents / 100).toFixed(2)} en camino a su tarjeta. No se lo des por otro lado: le llegaría dos veces. Stripe lo está procesando; si a tu cuenta de Stripe le falta saldo, sale solo cuando entren más ventas. Si no sale, te avisamos y podrás devolverlo de otra forma.`,
    'CARD_REFUND_IN_PROGRESS',
  )

/** hz:866db0a4:D5: quien confirma tiene que haber visto los reembolsos de ESTE cobro como están ahora (la misma regla que «Devolver paquete»). */
export function devolucionesVistasEnElCobro(cobro: Pick<CobroBloqueado, 'existingRefunds'>, vistas: string[]): void {
  const lista = new Set(vistas)
  if (cobro.existingRefunds.length !== lista.size || cobro.existingRefunds.some(r => !lista.has(r.id)))
    throw errorDePaquete('PACK_NEW_REFUND')
}

/**
 * Bloquea el cobro original en el orden de siempre (`Order → Payment`; el `Shift` lo toma
 * después el reclamo) y lee cuánto se ha devuelto ya. Es el tramo que comparten el reembolso
 * del dashboard y el núcleo `writeRefundInTx`.
 */
export async function bloquearCobroParaReembolso(
  tx: Prisma.TransactionClient,
  input: { venueId: string; paymentId: string; expectedOrderId: string | null; excludeCardRefundId?: string },
): Promise<CobroBloqueado> {
  if (input.expectedOrderId) {
    const orderStillBelongsToVenue = await lockExistingOrderForPayment(tx, {
      venueId: input.venueId,
      orderId: input.expectedOrderId,
    })
    if (!orderStillBelongsToVenue) throw refundAuthorityUnavailable()
  }
  const expectedOrder = input.expectedOrderId ? Prisma.sql`"orderId" = ${input.expectedOrderId}` : Prisma.sql`"orderId" IS NULL`
  const lockedOriginalRows = await tx.$queryRaw<LockedPaymentRow[]>(Prisma.sql`
    SELECT
      id,
      "venueId",
      status,
      type,
      method,
      source,
      amount,
      "tipAmount",
      "orderId",
      "shiftId",
      "merchantAccountId",
      "processorData",
      "processorId",
      processor,
      "feeAmount",
      "cardBrand",
      "fundsFlow",
      "externalSource",
      "tenderTypeId",
      "tenderCountsAsCash",
      "tenderRevision",
      "tenderLabel",
      "tenderCaptureTip",
      "tenderSatFormaPago",
      "tenderCommissionPercent",
      "cashMachineRef"
    FROM "Payment"
    WHERE id = ${input.paymentId}
      AND "venueId" = ${input.venueId}
      AND ${expectedOrder}
    FOR UPDATE
  `)

  const original = lockedOriginalRows[0]
  if (!original) {
    throw refundAuthorityUnavailable()
  }
  if (original.venueId !== input.venueId || original.orderId !== input.expectedOrderId) {
    throw refundAuthorityUnavailable()
  }
  if (original.status !== 'COMPLETED') {
    throw new BadRequestError(`Cannot refund payment with status: ${original.status}`)
  }
  if (original.type === PaymentType.REFUND) {
    throw new BadRequestError('Cannot refund a refund')
  }
  if (!original.orderId) {
    throw new BadRequestError('Original payment is missing an associated order')
  }

  const existingRefunds = await tx.$queryRaw<RefundPaymentRow[]>(Prisma.sql`
    SELECT id, amount, "tipAmount", "fundsFlow", "feeAmount", "processorData", "createdAt", status, "reopenedAmount"
    FROM "Payment"
    WHERE
      "venueId" = ${input.venueId}
      AND type = CAST(${PaymentType.REFUND} AS "PaymentType")
      AND "processorData"->>'originalPaymentId' = ${input.paymentId}
    ORDER BY "createdAt" ASC, id ASC
  `)

  // ¿Cuánto se ha devuelto ya de este cobro? La definición vive UNA sola vez, en
  // `shared/devueltoDeUnCobro.ts`, y es la misma que usa el riel de la terminal:
  // **venta + propina**. Aquí se le pasan las DOS evidencias —el acumulado persistido y
  // las filas de reembolso, que este camino ya tenía a la mano— y gana la mayor; el
  // porqué está en la cabecera de ese archivo. La cuenta se hace en CENTAVOS enteros.
  //
  // ⚠️ El `SELECT` de arriba NO filtra por `status` a propósito, y no es un descuido: sus
  // filas alimentan también a `collectExistingRefundedItems`, que lleva las CANTIDADES ya
  // devueltas por artículo. Restringirlo ahí dejaría re-reembolsar los artículos de un
  // reembolso no completado — un aflojamiento, y en la dirección que cuesta dinero. Del
  // lado del DINERO el filtro sí aplica, y vive dentro de `centavosDevueltosDeFilas`: sólo
  // cuentan los `COMPLETED`, igual que `summarizeRefunds`.
  //
  // 🔴 Esto sustituye a un `reduce` que sumaba sólo `Math.abs(refund.amount)`: la propina
  // ya devuelta no contaba, así que un cobro de $100 + $20 admitía dos reembolsos de $60
  // ($120 entregados) y todavía declaraba $10 reembolsables. Prueba:
  // `tests/unit/services/dashboard/refund.propinaEnElAcumulado.test.ts`, donde el cobro
  // lleva propina a propósito — con `tipAmount = 0` las dos semánticas coinciden y una
  // prueba así pasaría con el defecto vivo.
  const alreadyRefundedCents = centavosYaDevueltos({ processorData: original.processorData, filas: existingRefunds })
  const { salesCents: refundedSalesCents, tipCents: refundedTipsCents } = centavosDevueltosPorComponente(existingRefunds)
  const unclassifiedPriorRefundCents = Math.max(0, alreadyRefundedCents - (refundedSalesCents + refundedTipsCents))
  const totalOriginalCents = toCents(original.amount) + toCents(original.tipAmount)
  // T10 fix r1: una devolución a la tarjeta en curso (Stripe PENDING puede durar días) ya apartó su monto aunque no tenga renglón;
  // sin restarla, un «Cambio» o cualquier otro reembolso se lo come, Stripe devuelve después y `issueRefund` rechaza: el cliente
  // recibiría las dos. Bajo el MISMO candado del cobro, que es el que toma la devolución a la tarjeta al nacer.
  const { apartadoCents: reservedByCardRefundsCents, enCaminoALaTarjeta } = original.processorId
    ? await devolucionesATarjetaSinRenglon(tx, {
        venueId: input.venueId,
        paymentId: original.id,
        paymentIntentId: original.processorId,
        excludeCardRefundId: input.excludeCardRefundId,
      })
    : { apartadoCents: 0, enCaminoALaTarjeta: null }

  // Tarjetas de regalo (B1): la marca del tender de sistema viaja con el cobro bloqueado. Se lee aparte y NO como JOIN en el
  // `FOR UPDATE` (bloquearía también la fila del tender, que comparten todos los cobros del negocio). Sin tender, ninguna consulta.
  const tenderSystemKind = original.tenderTypeId
    ? ((
        await tx.venueTenderType.findFirst({
          where: { venueId: input.venueId, id: original.tenderTypeId },
          select: { systemKind: true },
        })
      )?.systemKind ?? null)
    : null

  return {
    original: { ...original, orderId: original.orderId, tenderSystemKind },
    existingRefunds,
    alreadyRefundedCents,
    refundedSalesCents,
    refundedTipsCents,
    unclassifiedPriorRefundCents,
    reservedByCardRefundsCents,
    enCaminoALaTarjeta,
    remainingBeforeCents: Math.max(0, totalOriginalCents - alreadyRefundedCents - reservedByCardRefundsCents),
  }
}

/**
 * hz:3a184f5b:D4: lo que le queda por devolver a un cobro, con la MISMA cuenta que `bloquearCobroParaReembolso` (venta + propina,
 * menos lo devuelto y lo apartado para la tarjeta) pero SIN candado: es para las vistas previas, que sólo leen. La decisión que
 * escribe sigue siendo la del candado. `null` si el cobro no es del negocio o no tiene orden. Las devoluciones se buscan igual que en
 * la confirmación, en cualquier orden del negocio (Codex r3 #1: filtrarlas por la orden del cobro dejaba fuera las de un Cambio, que
 * viven en otra orden, y la vista previa anunciaba de más). Cuesta lo mismo que la confirmación.
 */
export async function centavosQueLeQuedanAlCobro(
  db: Prisma.TransactionClient,
  i: { venueId: string; paymentId: string },
): Promise<number | null> {
  const original = await db.payment.findFirst({
    where: { id: i.paymentId, venueId: i.venueId },
    select: { amount: true, tipAmount: true, processorData: true, processorId: true, orderId: true },
  })
  // Sin orden la confirmación lo rechaza (`bloquearCobroParaReembolso`): aquí no hay saldo que anunciar.
  if (!original?.orderId) return null
  const filas = await db.$queryRaw<RefundPaymentRow[]>(Prisma.sql`
    SELECT id, amount, "tipAmount", "processorData", "createdAt", status
    FROM "Payment"
    WHERE "venueId" = ${i.venueId}
      AND type = CAST(${PaymentType.REFUND} AS "PaymentType")
      AND "processorData"->>'originalPaymentId' = ${i.paymentId}
  `)
  const { apartadoCents: apartado } = original.processorId
    ? await devolucionesATarjetaSinRenglon(db, { ...i, paymentIntentId: original.processorId })
    : { apartadoCents: 0 }
  const total = toCents(original.amount) + toCents(original.tipAmount)
  return Math.max(0, total - centavosYaDevueltos({ processorData: original.processorData, filas }) - apartado)
}

/** Cuánto se espera el ajuste de la app antes de dejar que una persona lo registre: lo mismo que tarda el aviso del barrido. */
const ESPERA_DEL_AJUSTE_MS = 24 * 3_600_000

/**
 * hz:4e5813dd:D4: los productos de un pedido de app de reparto cuyo retiro ya descontó la conciliación (`REFUNDED`) o va a descontar sola
 * (`PENDING`/`ACCREDITED`, mientras el pedido no esté trabado). La señal es la acción de línea y no `removedAt`: con el pedido trabado
 * (`deliveryReconcileBlocked`) o el retiro en `FISCAL_PENDING`/`NO_DELTA` nadie más lo va a registrar, y negarlo dejaría el descuento
 * sin salida (Codex r1 #1); ahí decide una persona, como siempre. Igual si el ajuste no llegó en 24 h (Uber dejó de contestar por ese
 * pedido): es cuando el barrido avisa, y si el ajuste llega después, la conciliación avisa del posible doble registro (N-6).
 */
async function retirosQueRegistraLaApp(
  db: Pick<Prisma.TransactionClient, 'order' | 'deliveryLineAction'>,
  i: { venueId: string; orderId: string | null; source: string | null },
): Promise<Set<string>> {
  if (i.source !== PaymentSource.DELIVERY_PLATFORM || !i.orderId) return new Set()
  const retiros = await db.deliveryLineAction.findMany({
    where: {
      venueId: i.venueId,
      orderId: i.orderId,
      action: 'REMOVE_ITEM',
      status: 'CONFIRMED',
      settlement: { in: ['PENDING', 'ACCREDITED', 'REFUNDED'] },
    },
    select: { orderItemId: true, settlement: true, resolvedAt: true },
    take: 500, // uno por renglón; la conciliación tampoco procesa pedidos con más renglones (`LIMITE_FILAS`)
  })
  if (retiros.length === 0) return new Set()
  const pedido = await db.order.findUnique({
    where: { id: i.orderId, venueId: i.venueId },
    select: { deliveryReconcileBlocked: true },
  })
  const enCamino = (r: (typeof retiros)[number]) =>
    !pedido?.deliveryReconcileBlocked && r.resolvedAt !== null && r.resolvedAt.getTime() > Date.now() - ESPERA_DEL_AJUSTE_MS
  return new Set(retiros.filter(r => r.settlement === 'REFUNDED' || enCamino(r)).map(r => r.orderItemId))
}

/**
 * hz:4e5813dd:D4: si la app ya ajustó el pedido, o su ajuste viene en camino, una devolución «por importe» no dice de qué producto es y
 * registraría dos veces el mismo dinero: se niega. La usan la confirmación (con el pedido apartado, el mismo candado del ajuste y del
 * retiro) y la vista previa del asistente (sin candado). Al revés, devolver a mano ANTES del ajuste, se deja pasar a propósito y se avisa
 * (`deliveryReconciliation`, N-6).
 */
export async function exigirImporteSinAjusteDeLaApp(
  db: Pick<Prisma.TransactionClient, 'payment' | 'order' | 'deliveryLineAction'>,
  i: { venueId: string; orderId: string; source: string | null },
): Promise<void> {
  if (i.source !== PaymentSource.DELIVERY_PLATFORM) return
  const ajustado =
    (await retirosQueRegistraLaApp(db, i)).size > 0 ||
    (await db.payment.findFirst({
      where: {
        venueId: i.venueId,
        orderId: i.orderId,
        type: PaymentType.REFUND,
        processorData: { path: ['provenance'], equals: 'PROVIDER_ADJUSTMENT' },
      },
      select: { id: true },
    }))
  if (ajustado) {
    throw new BadRequestError(
      'La app ya ajustó este pedido y ese descuento se registra solo. Si te descontó otro producto, elígelo en «Reembolsar productos».',
    )
  }
}

/** Estados de una devolución a la tarjeta que todavía pueden no tener renglón REFUND (espejo de `refund.service.ts`). */
const DEVOLUCION_A_TARJETA_SIN_RENGLON = ['REQUESTED', 'SENDING', 'PENDING', 'SUCCEEDED'] as const

/**
 * Lo apartado por las devoluciones a la tarjeta de ese cobro (el PaymentIntent de un pedido en línea, o el cobro de una liga,
 * hz:866db0a4:D5) que todavía no tienen su renglón en el libro (no existe el `Payment` con la llave `oocr_<id>`; una SUCCEEDED que ya
 * lo escribió lo cuenta `alreadyRefundedCents`), y la de la liga en camino. Un cargo real trae un puñado: tope 50.
 */
async function devolucionesATarjetaSinRenglon(
  tx: Prisma.TransactionClient,
  i: { venueId: string; paymentId: string; paymentIntentId: string; excludeCardRefundId?: string },
): Promise<{ apartadoCents: number; enCaminoALaTarjeta: CobroBloqueado['enCaminoALaTarjeta'] }> {
  const filas = await tx.onlineOrderCardRefund.findMany({
    where: {
      venueId: i.venueId,
      status: { in: [...DEVOLUCION_A_TARJETA_SIN_RENGLON] },
      OR: [{ charge: { paymentIntentId: i.paymentIntentId } }, { paymentId: i.paymentId }],
      ...(i.excludeCardRefundId ? { id: { not: i.excludeCardRefundId } } : {}),
    },
    select: { id: true, amountCents: true, paymentId: true },
    take: 50,
  })
  if (filas.length === 0) return { apartadoCents: 0, enCaminoALaTarjeta: null }
  const llaves = filas.map(f => `oocr_${f.id}`)
  const conRenglon = new Set(
    (
      await tx.payment.findMany({
        where: { venueId: i.venueId, idempotencyKey: { in: llaves } },
        select: { idempotencyKey: true },
        take: llaves.length,
      })
    ).map(p => p.idempotencyKey),
  )
  return {
    apartadoCents: filas.filter(f => !conRenglon.has(`oocr_${f.id}`)).reduce((suma, f) => suma + f.amountCents, 0),
    enCaminoALaTarjeta: filas.find(f => f.paymentId) ?? null,
  }
}

/**
 * La semántica de dinero de una fila REFUND cuando NO es la del cobro devuelto: con qué medio salió (o no salió) el dinero.
 * Los mismos campos que la fila hereda del cobro, menos la comisión del tipo de pago, que con esta semántica nunca se lleva.
 */
export interface RefundMoneySemantics {
  method: PaymentMethod
  fundsFlow: PaymentFundsFlow
  merchantAccountId: string | null
  source: PaymentSource | null
  tenderTypeId: string | null
  tenderRevision: number | null
  tenderLabel: string | null
  tenderCountsAsCash: boolean | null
  tenderCaptureTip: boolean | null
  tenderSatFormaPago: string | null
  /**
   * Máquina de efectivo (Codex r1 #2): lo que sale del dinero de una raíz cobrada en la QuickPay se entrega en billetes de la GAVETA.
   * Con esta marca el núcleo pide la caja abierta y escribe su `PAY_OUT` en la misma transacción, como la devolución directa.
   */
  salidaDeGaveta?: true
}

/**
 * Los campos de dinero de la fila cuando los dicta `moneyAs` (lo que la base guarda como NULL va como `undefined`, igual que lo
 * heredado). La comisión del tipo de pago queda sin definir: ni se hereda ni se revierte.
 */
function camposDeSemanticaDada(m: RefundMoneySemantics) {
  return {
    method: m.method,
    fundsFlow: m.fundsFlow,
    merchantAccountId: m.merchantAccountId ?? undefined,
    source: m.source ?? undefined,
    tenderTypeId: m.tenderTypeId ?? undefined,
    tenderRevision: m.tenderRevision ?? undefined,
    tenderLabel: m.tenderLabel ?? undefined,
    tenderCountsAsCash: m.tenderCountsAsCash ?? undefined,
    tenderCaptureTip: m.tenderCaptureTip ?? undefined,
    tenderSatFormaPago: m.tenderSatFormaPago ?? undefined,
    tenderCommissionPercent: undefined,
    tenderCommissionAmount: undefined,
  } satisfies Partial<Prisma.PaymentUncheckedCreateInput>
}

/**
 * Contrato del núcleo de reembolso (spec KDS Uber §3.1). Todo en CENTAVOS enteros ≥ 0.
 * `issueRefund` lo llama con los defaults de siempre (`NONE` · `CLAIM_LIVE` · `MANUAL`).
 */
interface WriteRefundBase {
  /** hz:801a9cf9:D2: la devolución repartida de la que esta fila es una parte. */
  refundGroup?: RefundGroup
  /** Lo que concedió la autorización de la entrada (`IssueRefundInput.permisoConcedido`). */
  permisoConcedido?: PermisoDeReembolso
  /** Fecha contable de una operación compuesta; ausente conserva el reloj del reembolso ordinario. */
  createdAt?: Date
  originalPaymentId: string
  venueId: string
  salesRefundCents: number
  tipRefundCents: number
  /** Viaja tal cual a `processorData.refundedItems` (el dashboard añade nombre y producto). */
  refundedItems: Array<{ orderItemId: string; quantity: number; amountCents: number; serviceChargeCents?: number }>
  reason: RefundReason
  note?: string | null
  staffId?: string | null
  idempotencyKey?: string
  idempotencyRequestHash?: string
  remainingAfterCents?: number
  tenderCommission: 'NONE' | 'REVERSE_PROPORTIONAL'
  shift: 'CLAIM_LIVE' | 'INHERIT_ORIGINAL'
  /** @internal `issueRefund` ya bloqueó y leyó el cobro en ESTE tx: no se repite. */
  bloqueado?: CobroBloqueado
  /** Con qué se devolvió, si NO fue por el mismo medio (spec 2026-09-30). Ausente = como siempre. */
  devolverCon?: DevolverEnDinero
  /**
   * La semántica de dinero de la fila, cuando no es la del cobro devuelto: el gemelo del crédito de un cambio (no regresó por la
   * tarjeta ni por la caja) o lo que sale del dinero de una raíz. Reemplaza método, flujo, comercio, origen y tipo de pago
   * heredados, sin comisión del tipo de pago. Ausente = la fila hereda como siempre. Excluyente con `devolverCon`.
   */
  moneyAs?: RefundMoneySemantics
  /** La fila no abre la obligación de costo negativo del cobro: no regresó dinero por el procesador (el crédito de un cambio). */
  skipNegativeCostObligation?: boolean
  /**
   * D19 (founder 10-nov «A»): si la cuenta todavía debía, lo devuelto vuelve a deberse (`fijarSaldoReabiertoEnTx`). Default `true`.
   * Un reembolso con `refundedItems` nunca reabre (devolución de producto, revisión de la Mac del 12-nov), aunque esto diga `true`.
   * `false` sólo donde el reembolso NO es un abono que se regresa: el reverso del saldo de regalo que cancela la cuenta en la misma
   * transacción, y el ajuste de precio del proveedor de reparto (la plataforma bajó lo que cobra; nadie va a pagar la diferencia).
   * hz:fa9494ad:D14 (Codex c4 #1): el reverso del anticipo de «Deshacer llegada» SÍ reabre: un efectivo tardío no la cierra contándolo.
   */
  reabreSaldo?: boolean
  /** Pedidos en línea fase 2 (T10): comisión de la plataforma devuelta por Stripe, en centavos (ver `IssueRefundInput`). */
  platformFeeRefundCents?: number
  /**
   * La marca del cambio, que la fila lleva en `processorData.exchange`. El gemelo del crédito (`CREDIT`) lleva la raíz SÓLO aquí.
   * Cualquier otro papel con `moneyAs` y `rootPaymentId` sale del dinero de esa raíz: la fila la nombra también en
   * `processorData.rootPaymentId` (su origen económico) y lleva su método en `originalMethod` (el alcance fiscal sigue a la venta
   * de donde salió el dinero). `originalPaymentId` sigue siendo el cobro devuelto, que da los topes.
   */
  exchangeMark?: { exchangeId: string | null; role: ExchangeRefundRole; rootPaymentId?: string }
  /**
   * Saldo a favor (spec 2026-10-30-saldo-a-favor §5.3): lo devuelto se abona al sobre de la clienta. La fila lleva como DESTINO el medio
   * de sistema `STORE_CREDIT` (`tender`, resuelto en esta transacción con `resolveStoreCreditTenderInTx`, sin comercio) y como ORIGEN
   * fiscal el método del cobro devuelto o de su raíz (`exchangeMark.rootPaymentId` de un papel que no es `CREDIT`); el comercio lo
   * resuelve el cargador de libros por ese mismo cobro. El sobre se aparta después del cobro y ANTES del turno (Codex plan r1, h2), y
   * `abonar` corre en ESTA transacción tras escribir la fila (h1): si lanza, no queda nada. Nunca abre la obligación de costo negativo
   * (el banco no devolvió). Excluyente con `moneyAs` y `devolverCon`.
   */
  /** `bloquearFicha` (D661, ronda 2 de codex-r3): la devolución de «Nadie», que exige el mismo teléfono, toma la ficha antes del sobre. */
  aSaldoAFavor?: { tender: RefundMoneySemantics; customerId: string; abonar: AbonarSaldoAFavor; bloquearFicha?: true }
  /** hz:433063d4:D18: «Devolver paquete» (lo baja `issueRefund`); su gancho corre justo antes del turno y el tope lo mide él. */
  paquete?: DevolucionDelPaquete
  /** hz:433063d4:D18: un asiento de la puerta sin `paquete` («Ya se devolvió por fuera»): no lo topa el paquete (lleva su propio tope). */
  dePuerta?: true
  /** hz:433063d4:D18: no recalcular aquí el caso de la cuenta (quien llama lo recalcula una vez, al final de su operación). */
  sinRecalcularPaquete?: true
  /**
   * @internal hz:fa9494ad:D14: sólo «Deshacer llegada» (`checkIn.service.ts`). Anula el anticipo «Pagado en línea» aplicado a la cuenta de
   * la llegada, que ninguna otra entrada devuelve: el dinero no sale, se queda en la reserva (su cancelación lo devuelve como hoy).
   */
  viaReserva?: boolean
  /** Encargos, «Lo anoté mal» de más (lo baja `issueRefund`). */
  correccion?: Correccion
}

/**
 * Un ajuste del proveedor SIN su generación o su reparto fiscal no compila: sin ellos la póliza
 * caería a la mezcla de la orden y la llave `dlr:` no tendría con qué numerarse.
 */
export type WriteRefundInput = WriteRefundBase &
  (
    | { provenance?: 'MANUAL'; generation?: undefined; fiscalByRateCents?: undefined }
    | {
        provenance: 'PROVIDER_ADJUSTMENT'
        /** La generación del ajuste, que estampa el reconciliador. */
        generation: number
        fiscalByRateCents: FiscalCongelado
      }
  )

/**
 * El núcleo del reembolso: replay por llave → bloquear el cobro original → validar → reclamar
 * (o heredar) el turno → crear la fila REFUND con su `processorData` → acumulado en el original.
 *
 * 🔴 Vive en este archivo, no en `shared/`, a propósito: el guardia AST de turnos
 * (`tests/unit/services/shared/paymentShiftClaim.callers.guard.test.ts`) exige que el `create`
 * del Payment, su reclamo de turno y su auditoría se rastreen hasta un `prisma.$transaction` del
 * MISMO archivo — y ése es el de `issueRefund`. `shared/writeRefundInTx.ts` sólo lo re-exporta.
 */
export async function writeRefundInTx(
  tx: TxConReintento,
  input: WriteRefundInput,
): Promise<{
  refundPaymentId: string
  replay: boolean
  abono?: AbonoDeSaldoAFavor
  saldoReabierto?: SaldoReabierto
  /** Máquina de efectivo (A6): el `PAY_OUT` ya quedó en esta transacción; el enganche post-commit no lo repite. */
  salidaDeCajaEnTx?: true
  /** Varias cajas (D-M15): la caja guardada en la fila del reembolso. */
  caja: Caja
}> {
  // El replay va PRIMERO, antes de validar saldo o cantidades: un reintento de algo que ya se
  // devolvió no puede morir en la validación (spec [N-11]).
  if (input.idempotencyKey) {
    const previo = await tx.payment.findUnique({
      where: { venueId_idempotencyKey: { venueId: input.venueId, idempotencyKey: input.idempotencyKey } },
      select: { id: true, type: true, processorData: true, cashRegisterId: true, sinCaja: true },
    })
    if (previo) {
      // Una llave que ya pertenece a OTRO movimiento —un cobro, o el reembolso de otro cobro— no
      // es un replay: devolverla le diría al llamador «ya quedó» sobre un cobro intacto.
      if (previo.type !== PaymentType.REFUND || asRecord(previo.processorData).originalPaymentId !== input.originalPaymentId) {
        throw new ConflictError('La llave de idempotencia ya pertenece a otro movimiento', 'IDEMPOTENCY_KEY_REUSED')
      }
      return { refundPaymentId: previo.id, replay: true, caja: cajaDelPago(previo) }
    }
  }

  // Un ajuste de signos mixtos no existe como REFUND (spec [N-25]).
  if (!esCantidadNoNegativaEnCentavos(input.salesRefundCents) || !esCantidadNoNegativaEnCentavos(input.tipRefundCents)) {
    throw new BadRequestError('Los componentes del reembolso deben ser enteros no negativos expresados en centavos')
  }
  // Dos respuestas a «¿con qué salió el dinero?»: una semántica dada no se mezcla con lo que escogió el cajero.
  if (input.moneyAs && input.devolverCon) {
    throw new BadRequestError('Un reembolso con la semántica de dinero dada no admite escoger con qué se devuelve.')
  }
  // El saldo a favor ya ES la respuesta a «¿con qué salió el dinero?».
  if (input.aSaldoAFavor && (input.moneyAs || input.devolverCon)) throw destinoEnConflicto()
  const refundCents = input.salesRefundCents + input.tipRefundCents
  let feeRefundCents = input.platformFeeRefundCents ?? 0
  if (!esCantidadNoNegativaEnCentavos(feeRefundCents) || feeRefundCents > refundCents) {
    throw new BadRequestError('La comisión devuelta debe ser un entero de centavos entre cero y el monto devuelto')
  }
  // La única fila de $0 es el gemelo del crédito de un cambio de piezas que cobraron $0: el ancla de las cantidades devueltas y
  // del regreso al inventario. Cualquier otro reembolso de $0 se rechaza como siempre.
  const esAnclaDelCredito = input.exchangeMark?.role === EXCHANGE_REFUND_ROLE.CREDIT && input.moneyAs !== undefined
  if (refundCents <= 0 && !esAnclaDelCredito) {
    throw new BadRequestError('El monto a devolver debe ser mayor que cero.')
  }
  // Lo que sale del dinero de una raíz (no el gemelo del crédito): la fila apunta a ella y conserva su método fiscal.
  const raizDelDinero =
    input.moneyAs && input.exchangeMark?.rootPaymentId && input.exchangeMark.role !== EXCHANGE_REFUND_ROLE.CREDIT
      ? { rootPaymentId: input.exchangeMark.rootPaymentId, originalMethod: input.moneyAs.method }
      : null

  let cobro = input.bloqueado
  if (!cobro) {
    const previo = await tx.payment.findFirst({
      where: { id: input.originalPaymentId, venueId: input.venueId },
      select: { orderId: true },
    })
    if (!previo) throw new NotFoundError('Payment not found')
    cobro = await bloquearCobroParaReembolso(tx, {
      venueId: input.venueId,
      paymentId: input.originalPaymentId,
      expectedOrderId: previo.orderId,
    })
  }
  const { original, alreadyRefundedCents, unclassifiedPriorRefundCents, remainingBeforeCents } = cobro
  // «Por el mismo medio» (ausente, igual al del cobro, o efectivo sobre algo que ya entra al cajón) = como siempre.
  const devolverCon = devolverConEfectivo(original, input.devolverCon)
  // Tarjetas de regalo (spec §5.5, Review Focus 2): lo pagado con saldo sólo regresa al saldo, aunque una app vieja pida efectivo o
  // transferencia. Va ANTES de la regla general para que el rechazo lleve el código de las tarjetas.
  if ((devolverCon || input.aSaldoAFavor) && isGiftCardTenderKind(original.tenderSystemKind)) {
    throw new GiftCardError('GIFT_CARD_REFUND_TO_BALANCE_ONLY', MENSAJE_SALDO_SOLO_A_SALDO, 400)
  }
  // 🔴 Máquina de efectivo (A6, R4-7 #4): devolver en efectivo una venta de la máquina saca billetes de la GAVETA, aunque la venta nunca
  // entró ahí. Con una semántica dada (el crédito de un cambio, la cadena, el saldo a favor) el dinero no sale de la caja; Codex r1 #2:
  // también lo que sale del dinero de una raíz de la máquina (`moneyAs.salidaDeGaveta`, la cadena de un cambio).
  // Codex r2 (familia B) y D5 (r3 #12): el destino, y si este escritor lo admite, lo decide `decidirDestinoDelReembolso`, la MISMA
  // función que autorizó la entrada: lo pagado con crédito de un Cambio con «Efectivo» o transferencia escogidos se rechaza con el
  // mismo 400 y a dónde ir que contestó la autorización.
  const destino = decidirDestinoDelReembolso({
    entrada: ENTRADA_DEL_NUCLEO,
    origen: input.moneyAs
      ? input.moneyAs.salidaDeGaveta === true
        ? 'CADENA_DE_MAQUINA'
        : 'ORDINARIO'
      : original.cashMachineRef
        ? 'MAQUINA'
        : 'ORDINARIO',
    medio: input.aSaldoAFavor ? 'STORE_CREDIT' : input.devolverCon,
    esCreditoDeCambio: isExchangeCreditTenderKind(original.tenderSystemKind),
    // hz:fa9494ad:D14: el anticipo pagado en línea no lo devuelve la caja por ningún medio, tampoco «por el mismo medio».
    esPagadoEnLinea: isReservationPrepaymentTenderKind(original.tenderSystemKind) && !input.viaReserva,
  })
  if (!destino.admitido) throw errorDeNoAdmitido(destino)
  if (devolverCon && !sePuedeEscogerComoDevolver(original)) {
    throw new BadRequestError('Este cobro sólo se devuelve por el mismo medio con que se pagó.')
  }
  if (refundCents > remainingBeforeCents) {
    throw new BadRequestError(
      `No se puede devolver $${centsToNumber(refundCents).toFixed(2)}: de este cobro sólo quedan $${centsToNumber(remainingBeforeCents).toFixed(2)} por devolver.`,
    )
  }
  // Saldo a favor: el ORIGEN fiscal. Lo devuelto de algo pagado con crédito de cambio sale de la raíz: la fila la nombra y lleva su
  // método. Sin raíz, un crédito de cambio no se manda a saldo (su método `OTHER` no dice de qué venta salió el dinero).
  const raizDelSaldo =
    input.aSaldoAFavor && input.exchangeMark?.rootPaymentId && input.exchangeMark.role !== EXCHANGE_REFUND_ROLE.CREDIT
      ? input.exchangeMark.rootPaymentId
      : null
  if (input.aSaldoAFavor && isExchangeCreditTenderKind(original.tenderSystemKind) && !raizDelSaldo) {
    throw new BadRequestError('Este crédito de cambio no dice de qué venta salió el dinero.', 'STORE_CREDIT_CHAIN_ROOT_REQUIRED')
  }
  let origenDelSaldo: { rootPaymentId: string; originalMethod: string } | null = null
  if (raizDelSaldo && raizDelSaldo !== original.id) {
    const raiz = await tx.payment.findFirst({ where: { id: raizDelSaldo, venueId: input.venueId }, select: { method: true } })
    if (!raiz) throw refundAuthorityUnavailable()
    origenDelSaldo = { rootPaymentId: raizDelSaldo, originalMethod: raiz.method }
  }
  // hz:433063d4:D18 (diseño §3.3): el dinero del paquete está apartado. Sólo en una cuenta con renglón de paquete (`null` = como hoy),
  // leída con la cuenta y el cobro ya bloqueados y antes de escribir nada. ⚠️ Rechazar aquí deshace el asiento, no el dinero: es seguro
  // para quien devuelve después de este sí (el panel, el POS y el MCP); en cuatro caminos el dinero YA se movió al llegar aquí:
  //   · la tarjeta en línea (`online-ordering/card/refund.service.ts`, Stripe ya devolvió): su folio no puede traer paquete, se paga en la
  //     caja (`PACK_PAY_AT_COUNTER`);
  //   · la plataforma de entregas (`deliveryReconciliation.service.ts`, el proveedor ya lo descontó): su pedido nunca trae paquete;
  //   · el cierre de un Cambio (`exchanges/exchangeSettle.ts`, la terminal ya cobró la diferencia): ése sí puede traer uno, y este
  //     rechazo deshace todo su cierre con ese cobro ya hecho; medir el tope antes le toca a él;
  //   · «Ya se devolvió por fuera» (`creditPacks/devolucionPorFuera.ts`, salió por el banco o por otra terminal): llega con `dePuerta`, así
  //     que este tope no la rechaza; los suyos los mide antes de retirar y de asentar.
  const paqueteDeLaCuenta = await estadoDelPaqueteEnTx(tx, { venueId: input.venueId, orderId: original.orderId })
  const renglonesDePaquete = new Set(paqueteDeLaCuenta?.renglones.map(r => r.orderItemId) ?? [])
  const nombraPaquete = input.refundedItems.some(i => renglonesDePaquete.has(i.orderItemId))
  if (input.paquete && !renglonesDePaquete.has(input.paquete.orderItemId))
    throw new NotFoundError('Este cobro no es de la cuenta del paquete')
  // Con `paquete` el tope lo mide su gancho; con `dePuerta`, quien llama (lo que le queda al renglón).
  if (paqueteDeLaCuenta && !input.paquete && !input.dePuerta && (pasaDelTope(paqueteDeLaCuenta, input.salesRefundCents) || nombraPaquete)) {
    throw errorDePaquete('PACK_MONEY_RESERVED')
  }
  // La regla de la unidad: un asiento de la puerta que nombra un renglón de paquete por importe lleva cantidad 1 si ese renglón todavía
  // no tiene unidades devueltas y 0 si ya tiene (leído bajo el candado de la cuenta): el paquete cuenta una sola vez en los reportes.
  const yaDevuelto =
    (input.paquete || input.dePuerta) && nombraPaquete ? await refundedItemsOfOrder(tx, input.venueId, original.orderId) : null
  const refundedItems = yaDevuelto
    ? input.refundedItems.map(i =>
        renglonesDePaquete.has(i.orderItemId) ? { ...i, quantity: (yaDevuelto.get(i.orderItemId)?.quantity ?? 0) > 0 ? 0 : 1 } : i,
      )
    : input.refundedItems
  // Saldo a favor (Codex plan r1, hallazgo 2): el sobre de la clienta se aparta DESPUÉS del cobro y ANTES del turno, como el gasto con
  // saldo (`order.mobile.service.ts`): Order → Payments → clienta + sobre → Shift.
  const sobre = input.aSaldoAFavor
    ? await prepararSobreDeSaldoAFavorEnTx(tx, {
        venueId: input.venueId,
        customerId: input.aSaldoAFavor.customerId,
        ...(input.aSaldoAFavor.bloquearFicha ? { bloquearFicha: true } : {}),
      })
    : null
  const provenance = input.provenance ?? 'MANUAL'
  const sinClasificar = input.shift === 'CLAIM_LIVE' && unclassifiedPriorRefundCents > 0
  // ── ¿DE QUÉ TURNO SALE ESTE REEMBOLSO? ────────────────────────────────────────────────
  //
  // `claimedAt`/CLOSING es el corte. Se observa el candidato más reciente del NEGOCIO,
  // aunque ya esté CLOSING, dentro de la misma transacción. Sólo OPEN puede ganar el CAS
  // tenant-safe que decrementa venta/propina y autoriza `shiftId`; nunca se cae al turno
  // histórico de `original`, ni se espera/reintenta para reescribir un cierre firmado.
  // CLOSING y claim-lost quedan sin turno y se explican con una conciliación atómica creada
  // después del Payment real. Sin candidato se conserva por ahora el comportamiento previo,
  // salvo que el total histórico tenga un delta venta/propina sin clasificar: esa anomalía
  // exige conciliación aun sin candidato y nunca puede tocar un Shift.
  //
  // El efectivo físico no se pierde en ningún caso: el `PAY_OUT` al cajón se publica post-commit
  // contra la `CashDrawerSession` abierta del venue, que no depende del `Shift`.
  const salesRefundPesos = centsToDecimal(input.salesRefundCents)
  const tipRefundPesos = centsToDecimal(input.tipRefundCents)
  // La caja abierta de la GAVETA (`destino`, decidido arriba) se bloquea AQUÍ, antes del turno (el mismo orden que el cierre de caja:
  // caja → turno); sin ella, 409 y no se confirma nada. Con el permiso que concedió la entrada, el escritor nunca saca de la gaveta lo que
  // se autorizó como otra cosa.
  const sacaDeLaGaveta = destino.destinoEfectivo === 'GAVETA'
  if (sacaDeLaGaveta && input.permisoConcedido && input.permisoConcedido !== destino.permisoRequerido) {
    throw new ForbiddenError(
      'Devolver en efectivo una venta de la máquina saca billetes de la caja: necesita el permiso de devolver en efectivo.',
      'REFUND_NEEDS_REFUND_TO_CASH',
    )
  }
  const cajaQueAutoriza = sacaDeLaGaveta
    ? await cajaParaDevolverEnTx(tx, input.venueId, await cajaDelCobroDeLaPeticion(tx, input.venueId, { pagoOriginalId: original.id }))
    : null
  // hz:433063d4:D18 (e): lo del paquete (saldos de clases, compra, caso) va después del sobre y de la gaveta y justo antes del turno, en
  // ESTA transacción: si lanza, o algo de después, no queda nada escrito.
  if (input.paquete) await input.paquete.bajoCandado(tx, cobro)
  const shiftClaim = await claimShiftForRefund(tx, {
    venueId: input.venueId,
    salesRefundPesos,
    tipRefundPesos,
    forcePendingReason: sinClasificar ? ('UNCLASSIFIED_REFUND_COMPONENT_HISTORY' as const) : undefined,
    // `INHERIT_ORIGINAL`: el turno del cobro original, sin reclamar ni descontar ninguno.
    inherit: input.shift === 'INHERIT_ORIGINAL' ? { shiftId: original.shiftId } : undefined,
    delCobro: input.correccion,
    pagoOriginalId: original.id,
  })
  const shiftId = shiftClaim.shiftId

  // `REVERSE_PROPORTIONAL`: la comisión del tipo de pago se devuelve con el % CONGELADO en el cobro
  // original, sobre la VENTA devuelta en PESOS (`computeTenderCommission` recibe Decimal en pesos;
  // con los centavos crudos, $50 al 30 % revertirían $1,500). `NONE` = el dashboard de siempre.
  const comisionRevertida =
    input.tenderCommission === 'REVERSE_PROPORTIONAL' ? computeTenderCommission(original.tenderCommissionPercent, salesRefundPesos) : null

  // Con `moneyAs` la fila NO hereda el medio del cobro: lo dicta quien llama (el crédito de un cambio no regresó por la tarjeta
  // ni por la caja). Cada campo de dinero de abajo toma `dada` primero; sin ella, la expresión de siempre.
  // Saldo a favor: la semántica es la del medio `STORE_CREDIT` (fuera del cajón y del banco, forma 17, sin comercio).
  const semanticaDada = input.moneyAs ?? input.aSaldoAFavor?.tender
  const dada = semanticaDada ? camposDeSemanticaDada(semanticaDada) : null

  const originalProcessorData = asRecord(original.processorData)
  const mismoMedio = !dada && !devolverCon
  // hz:42319dbd:D2: Mercado Pago regresa la comisión en proporción. Sólo si el dinero salió por ahí: a saldo a favor no regresa nada.
  if (mismoMedio && original.processor === 'mercadopago' && input.platformFeeRefundCents === undefined) {
    const antes = cobro.existingRefunds.filter(r => r.status === TransactionStatus.COMPLETED && r.fundsFlow === original.fundsFlow)
    feeRefundCents = comisionQueRegresaCents({
      comisionCents: toCents(original.feeAmount),
      cobradoCents: toCents(original.amount) + toCents(original.tipAmount),
      devueltoCents: refundCents,
      devueltoAntesCents: antes.reduce((suma, r) => suma - toCents(r.amount) - toCents(r.tipAmount), 0),
      regresadoAntesCents: antes.reduce((suma, r) => suma - toCents(r.feeAmount), 0),
    })
  }
  // Varias cajas (D-M4, D-M15): el reembolso sale de la caja del aparato que lo hace; sin aparato (el panel), de la del cobro original.
  const caja = await prepararCajaDelCobro(tx, input.venueId, { pagoOriginalId: original.id, clientCreatedAt: null })
  // hz:de3ca3e4:D1 (v12.1 B2): la gaveta abierta de su caja AL GUARDAR, o NINGUNA (= regla de hoy, con su venta).
  const cajaAlGuardar = await marcaDeLaCajaAlGuardar(tx, input.venueId, caja)
  // La de una corrección, si entró a una, es la de su abono: el corte de hoy adoptaría la que diga `cajaAlGuardar`.
  const posRawData = input.correccion
    ? {
        ...(input.correccion.sesionId ? {} : cajaAlGuardar),
        ...(await marcasDeLaCorreccion(tx, input.venueId, input.correccion, shiftId, id => ({ cajaAlGuardar: id }))),
      }
    : cajaAlGuardar
  const refundPayment = await tx.payment.create({
    data: {
      venueId: input.venueId,
      createdAt: input.createdAt,
      posRawData,
      orderId: original.orderId,
      shiftId: shiftId || undefined,
      processedById: input.staffId || undefined,
      idempotencyKey: input.idempotencyKey,
      merchantAccountId: dada ? dada.merchantAccountId : original.merchantAccountId || undefined,

      // Negative amount/tip so that sum(refunds) mirrors the original split.
      amount: centsToDecimal(-input.salesRefundCents),
      tipAmount: centsToDecimal(-input.tipRefundCents),
      netAmount: centsToDecimal(-(refundCents - feeRefundCents)),
      feeAmount: feeRefundCents > 0 ? centsToDecimal(-feeRefundCents) : new Prisma.Decimal(0),
      feePercentage: 0,

      method: dada ? dada.method : ((devolverCon ?? original.method) as PaymentMethod),
      // D2: por el mismo medio, la devolución es de la MISMA tarjeta: hereda su marca (el reporte la pone en AMEX, no en «crédito»). Si el
      // dinero salió por otro medio (`devolverCon`, el crédito de un cambio) no hay tarjeta que heredar.
      cardBrand: mismoMedio && original.cardBrand ? (original.cardBrand as CardBrand) : undefined,
      // 🔴 El reembolso hereda la IDENTIDAD y la SEMÁNTICA del tipo original, no sólo el
      // `method`. Sin esto, devolver un vale que SÍ entraba al cajón caía al fallback
      // legacy (`method === 'CASH'` = false) y el arqueo seguía exigiendo un efectivo que
      // YA salió — un faltante inventado, en la dirección que acusa al cajero.
      //
      // Con `tenderCommission: 'NONE'` (el dashboard) la COMISIÓN no se hereda a propósito: que
      // Uber devuelva su 30% cuando el cliente cancela es un acuerdo comercial que no conocemos,
      // e inventarlo daría un costo o un ingreso falso. Sólo el ajuste del proveedor la revierte
      // (`REVERSE_PROPORTIONAL`, abajo): ahí Uber SÍ recalcula su comisión sobre lo que cobró.
      // 🔴 Si el cajero escogió con qué devolver, la fila NO hereda el tipo del cobro: el dinero salió por OTRO
      // medio y el corte, la póliza y la nota de crédito tienen que verlo así (spec 2026-09-30).
      tenderTypeId: dada ? dada.tenderTypeId : devolverCon ? undefined : original.tenderTypeId || undefined,
      tenderRevision: dada
        ? dada.tenderRevision
        : devolverCon
          ? undefined
          : original.tenderTypeId && original.tenderRevision != null
            ? original.tenderRevision
            : undefined,
      tenderLabel: dada
        ? dada.tenderLabel
        : devolverCon
          ? undefined
          : original.tenderTypeId && original.tenderLabel != null
            ? original.tenderLabel
            : undefined,
      tenderCountsAsCash: dada
        ? dada.tenderCountsAsCash
        : devolverCon
          ? undefined
          : original.tenderTypeId && original.tenderCountsAsCash != null
            ? original.tenderCountsAsCash
            : undefined,
      tenderCaptureTip: dada
        ? dada.tenderCaptureTip
        : devolverCon
          ? undefined
          : original.tenderTypeId && original.tenderCaptureTip != null
            ? original.tenderCaptureTip
            : undefined,
      tenderSatFormaPago: dada
        ? dada.tenderSatFormaPago
        : devolverCon
          ? undefined
          : original.tenderTypeId && original.tenderSatFormaPago != null
            ? original.tenderSatFormaPago
            : undefined,
      // Con `moneyAs` la comisión del tipo de pago ni se hereda ni se revierte.
      tenderCommissionPercent: dada
        ? dada.tenderCommissionPercent
        : devolverCon
          ? undefined
          : comisionRevertida
            ? (original.tenderCommissionPercent ?? undefined)
            : undefined,
      tenderCommissionAmount: dada
        ? dada.tenderCommissionAmount
        : devolverCon
          ? undefined
          : comisionRevertida
            ? comisionRevertida.negated()
            : undefined,
      // `fundsFlow` va aparte del bloque de arriba: un pago SIN tender también lo tiene
      // (lo estampa su punto de entrada), y es la autoridad de "¿esto estaba en el cajón?".
      fundsFlow: dada
        ? dada.fundsFlow
        : devolverCon
          ? devolverCon === 'CASH'
            ? PaymentFundsFlow.CASH_DRAWER
            : PaymentFundsFlow.EXTERNAL_RECORDED
          : original.fundsFlow
            ? (original.fundsFlow as PaymentFundsFlow)
            : undefined,
      source: dada ? dada.source : original.source ? (original.source as PaymentSource) : undefined,
      status: 'COMPLETED',
      type: PaymentType.REFUND,

      processor: 'dashboard',
      processorData: {
        originalPaymentId: original.id,
        ...(input.idempotencyRequestHash
          ? { idempotencyRequestHash: input.idempotencyRequestHash, remainingAfterCents: input.remainingAfterCents }
          : {}),
        originalMethod: original.method,
        // D2: y si la tarjeta era internacional (el reporte lo lee de aquí), también.
        ...(mismoMedio && esInternacional(original.processorData) ? { isInternational: true } : {}),
        refundReason: input.reason,
        note: input.note ?? null,
        amountCents: refundCents,
        amount: centsToNumber(refundCents),
        // El dashboard la omite si va vacía (así ha sido siempre); el ajuste del proveedor la lleva
        // SIEMPRE, aunque vaya vacía (spec [N-24]: sólo bajó la propina, o el retiro no está acreditado).
        refundedItems: refundedItems.length > 0 || provenance === 'PROVIDER_ADJUSTMENT' ? refundedItems : undefined,
        ...(input.refundGroup ? { refundGroup: { ...input.refundGroup } } : {}),
        // hz:433063d4:D18: la marca de los asientos de la puerta (la lee `devolucionesDelFolio[].deLaPuerta`). Sólo estos dos la ponen.
        ...(input.paquete ? { dePaquete: 'PUERTA' } : input.dePuerta ? { dePaquete: 'POR_FUERA' } : {}),
        ...(input.correccion ? { correccion: true, before: input.correccion.before, after: input.correccion.after } : {}),
        // Sólo `true` cuando el decremento inline realmente ganó el claim. El backfill
        // exige además `shiftId`, así que un pendiente sin turno no puede atribuirse dos veces.
        // Con `INHERIT_ORIGINAL` y turno heredado también es `true`: así el backfill jamás
        // descuenta de ese turno un reembolso que a propósito no pertenece a su corte.
        shiftBackfilled: shiftId !== null,
        ...(sinClasificar
          ? {
              shiftAttributionStatus: 'PENDING',
              shiftAttributionPendingReason: 'UNCLASSIFIED_REFUND_COMPONENT_HISTORY',
            }
          : {}),
        // Toda fila dice de dónde salió; las marcas del ajuste del proveedor sólo las lleva ése
        // (spec [N-24]): el reporte de comisiones y la póliza las leen para no mezclarlas.
        provenance,
        ...(provenance === 'PROVIDER_ADJUSTMENT'
          ? { providerAdjustment: true, generation: input.generation, fiscalByRateCents: input.fiscalByRateCents }
          : {}),
        // La marca del cambio (`WHERE_DEVOLUCION_NO_ES_DEL_CAMBIO`, `exchangeProtectedPayments`): de qué cambio es y qué papel juega.
        ...(input.exchangeMark
          ? {
              exchange: {
                exchangeId: input.exchangeMark.exchangeId,
                role: input.exchangeMark.role,
                ...(input.exchangeMark.rootPaymentId ? { rootPaymentId: input.exchangeMark.rootPaymentId } : {}),
              },
            }
          : {}),
        // Reemplaza el `originalMethod` de arriba: el origen económico (`origenEconomicoDeDevolucion`) y el alcance fiscal
        // (`metodoParaAlcanceFiscal`) son los de la raíz.
        ...(raizDelDinero ?? origenDelSaldo ?? {}),
      } as Prisma.InputJsonValue,
    },
  })

  // … y su `PAY_OUT`, en ESA caja y en esta misma transacción: no hay reembolso confirmado sin su salida de caja.
  if (cajaQueAutoriza) {
    await salidaDelReembolsoEnTx(tx, {
      venueId: input.venueId,
      sessionId: cajaQueAutoriza,
      refundPaymentId: refundPayment.id,
      amount: centsToDecimal(refundCents),
      staffId: input.staffId,
      orderId: original.orderId,
      reason: REFUND_REASON_LABEL_ES[input.reason] ?? input.reason,
    })
  }

  if (shiftClaim.pendingReason) {
    // Se lee aquí, con `tx`, y no se recibe del llamador: el guardia AST de turnos exige que el gate
    // de la conciliación salga de una llamada canónica a `resolvePaymentShiftReconciliationEnabled`.
    // (Antes del refactor el dashboard lo leía ANTES de abrir su transacción; mismo valor.)
    const reconciliationEnabled = await resolvePaymentShiftReconciliationEnabled(tx, input.venueId)
    await recordPendingPaymentShiftReconciliation(tx, {
      reconciliationEnabled,
      claim: shiftClaim,
      venueId: input.venueId,
      paymentId: refundPayment.id,
      orderId: original.orderId,
      staffId: input.staffId ?? null,
      channel: 'issueRefund',
      amountPesos: salesRefundPesos.negated(),
      tipPesos: tipRefundPesos.negated(),
      unclassifiedPriorRefundPesos: unclassifiedPriorRefundCents > 0 ? centsToDecimal(unclassifiedPriorRefundCents) : undefined,
    })
  }

  // 🔴 D19 (founder 10-nov «A»): si la cuenta todavía debía, el abono devuelto vuelve a deberse. Se decide AQUÍ, una vez, con la
  // cuenta ya bloqueada (`bloquearCobroParaReembolso`) y sus cobros de este momento; reescribe lo guardado de la cuenta en esta
  // misma transacción. Una venta cerrada o cubierta no cambia (18-ago). Un replay por llave ya regresó arriba: no corre dos veces.
  // 🔴 Revisión de la Mac (12-nov): un reembolso POR ARTÍCULOS es devolución de producto, no de un abono. El subtotal de la cuenta
  // no baja, así que reabrir volvería a cobrar el producto devuelto (cuenta $100 con un abono de $50: devolver un artículo de $30
  // pedía $80 por $70 de productos; sin reabrir faltan $50, lo correcto). Con artículos nunca se reabre.
  // hz:57ef22f9: salvo en un encargo. Lo acordado sólo cambia al aprobar, así que devolver su abono vuelve a deberse, se escoja como se escoja.
  const deProducto =
    refundedItems.length > 0 &&
    !(await tx.order.findFirst({ where: { id: original.orderId, venueId: input.venueId }, select: { workOrderId: true } }))?.workOrderId
  const saldoReabierto =
    input.reabreSaldo === false || deProducto
      ? undefined
      : await fijarSaldoReabiertoEnTx(tx, {
          venueId: input.venueId,
          orderId: original.orderId,
          refundPaymentId: refundPayment.id,
          devueltoImporte: salesRefundPesos,
          devueltoPropina: tipRefundPesos,
        })

  // Bump refundedAmount on the original payment's processorData.
  // Los dos campos salen del MISMO entero de centavos (`acumuladoPersistido`): derivarlos
  // por separado es cómo empiezan a divergir. Semántica: venta + propina.
  const updatedProcessorData = {
    ...originalProcessorData,
    ...acumuladoPersistido(alreadyRefundedCents + refundCents),
    refunds: [
      ...((Array.isArray(originalProcessorData.refunds) ? originalProcessorData.refunds : []) as any[]),
      {
        refundPaymentId: refundPayment.id,
        amount: centsToNumber(refundCents),
        amountCents: refundCents,
        reason: input.reason,
        // Encargos, «Lo anoté mal»: el reverso de la comisión de importe fijo la lee de aquí, sin otra consulta.
        ...(input.correccion ? { correccion: true } : {}),
        at: new Date().toISOString(),
      },
    ],
  }
  await tx.payment.update({
    where: {
      id: original.id,
      venueId: input.venueId,
      orderId: original.orderId,
      status: TransactionStatus.COMPLETED,
      type: original.type,
    },
    data: { processorData: updatedProcessorData as any },
  })

  // Venue transaction for financial tracking — sólo si el cobro original tiene la suya (Codex r3 #2 de pedidos fase 2). Un cobro
  // sin VenueTransaction (Stripe de pedidos en línea, ligas de pago) vive en «Pendiente» del saldo 7 días y luego en «Disponible»; una devolución SETTLED restaba de
  // «Disponible» lo que nunca entró ahí y dejaba el cobro en «Pendiente» para siempre. Sin fila, la devolución cae en el mismo lado
  // que su cobro y se anulan. El costo diferido no la extraña: un cobro con costo siempre tiene VenueTransaction (R6 i).
  // El crédito de un cambio sí la lleva siempre: no revierte al original, se netea con el cobro de crédito de la venta nueva.
  const netaConElCobroDeCredito = input.exchangeMark?.role === EXCHANGE_REFUND_ROLE.CREDIT
  const movimientoDelOriginal = await tx.venueTransaction.findUnique({
    where: { paymentId: original.id },
    select: { status: true, estimatedSettlementDate: true },
  })
  // Los cobros viejos con tarjeta ajena se guardaron «depositados» y sin fecha: su devolución queda del mismo lado.
  const originalSinDeposito = movimientoDelOriginal?.status === 'SETTLED' && !movimientoDelOriginal.estimatedSettlementDate
  if (netaConElCobroDeCredito || movimientoDelOriginal) {
    await tx.venueTransaction.create({
      data: {
        venueId: input.venueId,
        paymentId: refundPayment.id,
        type: 'REFUND',
        grossAmount: centsToDecimal(-refundCents),
        feeAmount: feeRefundCents > 0 ? centsToDecimal(-feeRefundCents) : new Prisma.Decimal(0),
        netAmount: centsToDecimal(-(refundCents - feeRefundCents)),
        // La misma regla que el cobro (hz:52f90cc6:D12): si la deposita Avoqado, todavía no se descuenta de ningún depósito.
        status: paymentIsAvoqadoSettled(refundPayment) && !originalSinDeposito ? 'PENDING' : 'SETTLED',
      },
    })
  }

  // El decremento del turno YA ocurrió arriba: el claim ES el decremento, y sellar el `Payment`
  // después es lo que garantiza que nunca haya un REFUND en un turno al que no se le restó.

  // Codex R12-15: el costo negativo del reembolso es una obligación DURABLE (misma transacción, mutex del original).
  // Una fila que no regresó dinero por el procesador (el crédito de un cambio) no tiene comisión que revertir: no la abre.
  // El saldo a favor tampoco: el dinero quedó en el sobre de la clienta, el banco no devolvió nada.
  if (!input.skipNegativeCostObligation && !input.aSaldoAFavor) {
    await asegurarObligacionDeCostoNegativo(tx, original.id, refundPayment.id)
  }

  // Saldo a favor (Codex plan r1, hallazgo 1): el abono en la MISMA transacción que la fila. Si lanza (tope, sobre bloqueado, sin
  // teléfono), la transacción se cae entera: ni devolución, ni acumulado del cobro, ni movimiento de turno.
  const abono =
    input.aSaldoAFavor && sobre
      ? await input.aSaldoAFavor.abonar(tx, refundPayment.id, sobre, { orderId: original.orderId, montoCents: refundCents })
      : undefined

  // hz:433063d4:D18 (f): el caso de la cuenta sale de los números de ahora, con el asiento ya escrito (una vez por asiento, salvo que
  // quien llama lo recalcule al final de su operación).
  if (paqueteDeLaCuenta && !input.sinRecalcularPaquete) {
    await recalcularCasoDelPaqueteEnTx(tx, {
      venueId: input.venueId,
      orderId: original.orderId,
      motivo: `Devolución ${refundPayment.id}`,
      staffId: input.staffId ?? null,
    })
  }

  return {
    refundPaymentId: refundPayment.id,
    replay: false,
    caja,
    ...(abono ? { abono } : {}),
    ...(saldoReabierto?.reabre ? { saldoReabierto } : {}),
    ...(cajaQueAutoriza ? { salidaDeCajaEnTx: true as const } : {}),
  }
}

/**
 * Qué productos se devuelven y cuánto cobró cada uno, bajo el candado de la cuenta. La venta devuelta es Σ (`amountCents` +
 * `serviceChargeCents`). `ventaCents` es la venta contra la que se mide el servicio en %: la del cobro, o la de todos los cobros de la
 * cuenta en una devolución repartida (hz:801a9cf9:D2). `enEsteCobro` sólo afina el texto de «ya se devolvió en otro cobro».
 */
export async function articulosADevolverEnTx(
  tx: Prisma.TransactionClient,
  p: {
    venueId: string
    original: { venueId: string; orderId: string; source: string | null }
    items: RefundItemInput[]
    ventaCents: number
    enEsteCobro?: Map<string, ExistingRefundedItem>
  },
): Promise<RefundedItemSnapshot[]> {
  const refundedItems: RefundedItemSnapshot[] = []
  const orderItemIds = p.items.map(i => i.orderItemId)
  const orderItems = await tx.orderItem.findMany({
    where: { id: { in: orderItemIds }, orderId: p.original.orderId },
    select: {
      id: true,
      productId: true,
      productName: true,
      quantity: true,
      orderPromotionId: true,
      creditPackId: true,
    },
  })

  if (orderItems.length !== orderItemIds.length) {
    throw new BadRequestError('One or more orderItemIds do not belong to this payment order')
  }
  // hz:433063d4:D18: el renglón de un paquete sólo sale por «Devolver paquete». Va antes de las demás revisiones (promoción,
  // atribución, cantidades) para que el texto sea siempre el de la puerta.
  if (orderItems.some(o => o.creditPackId)) throw errorDePaquete('PACK_MONEY_RESERVED')
  // hz:4e5813dd:D4: lo que retiró la app lo registra su ajuste, también si todavía viene en camino.
  const retirosDeLaApp = await retirosQueRegistraLaApp(tx, p.original)
  if (orderItems.some(o => retirosDeLaApp.has(o.id))) {
    throw new BadRequestError('Ese producto ya lo retiró la app: su descuento se registra solo.')
  }

  // C2 A-R1/A-R2: lo que cobró cada renglón (el mismo cargador que usan las pantallas), leído bajo el candado del cobro.
  const cobrado = await leerDevolvibleDeLaOrden(tx, p.original.orderId, p.ventaCents)
  // Una promoción se reembolsa completa o nada: se evalúa contra TODAS las
  // líneas de la orden, no sólo las seleccionadas.
  assertRefundableLines(cobrado.renglones, orderItemIds)
  // A-R3: si no se puede decir cuánto cobró cada artículo, no se adivina: se devuelve por importe. Nunca de más.
  if (!cobrado.atribuible || orderItems.some(o => !cobrado.cobradoCents.has(o.id))) {
    throw new BadRequestError(cobrado.motivo ?? NO_SE_PUEDE_POR_ARTICULOS.SIN_ARTICULO, 'REFUND_ITEMS_NOT_ATTRIBUTABLE')
  }
  // Ronda 1 (I1): lo ya devuelto de cada artículo se cuenta sobre TODA la orden —todas las devoluciones de todos sus cobros—, no
  // sólo las de este cobro: en una cuenta dividida un artículo se devolvía una vez por COBRO. Sin candado nuevo: la Orden ya está
  // bloqueada FOR UPDATE antes que el cobro (`bloquearCobroParaReembolso` → `lockExistingOrderForPayment`), así que ningún otro cobro
  // de esta cuenta devuelve en medio. La lectura (con tope y sin filtro de `status`) es `refundedItemsOfOrder`; lo fija una prueba.
  const devueltoEnLaOrden = await refundedItemsOfOrder(tx, p.venueId, p.original.orderId)

  for (const req of p.items) {
    const orderItem = orderItems.find(o => o.id === req.orderItemId)!
    const refundQty = req.quantity ?? orderItem.quantity
    const yaEnLaOrden = devueltoEnLaOrden.get(orderItem.id)
    const alreadyRefundedQty = yaEnLaOrden?.quantity ?? 0
    const enEsteCobro = p.enEsteCobro?.get(orderItem.id)

    if (refundQty <= 0) {
      throw new BadRequestError(`Invalid refund quantity ${refundQty} for item ${orderItem.id}`)
    }
    // D6 (hz:b315a89d:D6): piezas completas, porque `OrderItem.quantity` es entera. Con 0.5 se devolvía media pieza y quedaba media por
    // devolver. Un artículo que ya traía una fracción guardada se devuelve como siempre: por importe volvería a deberse (D19).
    if (!Number.isSafeInteger(refundQty) && !yaEnLaOrden?.traeFraccion && !enEsteCobro?.traeFraccion) {
      throw new BadRequestError('Los productos se devuelven por piezas completas. Para devolver sólo una parte, hazlo por importe.')
    }
    if (refundQty > orderItem.quantity) {
      throw new BadRequestError(`Invalid refund quantity ${refundQty} for item ${orderItem.id} (ordered ${orderItem.quantity})`)
    }
    assertPromotionLineFullQuantity(orderItem as any, refundQty)
    if (alreadyRefundedQty + refundQty > orderItem.quantity) {
      // Ronda 1 (I1): si lo que falta lo devolvió OTRO cobro de la misma cuenta, se dice así.
      if (alreadyRefundedQty > (enEsteCobro?.quantity ?? 0)) {
        const nombre = orderItem.productName ? ` («${orderItem.productName}»)` : ''
        const quedan = Math.max(0, orderItem.quantity - alreadyRefundedQty)
        throw new BadRequestError(
          `Este producto${nombre} ya se devolvió en otro cobro de la misma cuenta; quedan ${quedan} de ${orderItem.quantity} por devolver.`,
        )
      }
      const nombre = orderItem.productName ? ` («${orderItem.productName}»)` : ''
      throw new BadRequestError(
        `No se pueden devolver ${refundQty} de este producto${nombre}: sólo quedan ${orderItem.quantity - alreadyRefundedQty} de ${orderItem.quantity} por devolver.`,
      )
    }

    // A-R2: lo que cobraron las unidades devueltas (neto de su descuento y de su parte de los de la cuenta), no el bruto.
    const lineChargedCents = cobrado.cobradoCents.get(orderItem.id)!
    // Ronda 1 (I1, M3): y nunca más que lo cobrado del renglón menos lo ya devuelto de él en la orden (otro cobro, o una devolución
    // bruta de antes de A, ya se llevó su parte). hz:28d26371:D3: con su parte del servicio en %.
    const { productoCents: lineRefundCents, servicioCents } = devueltoDeLasPiezas({
      cobradoCents: lineChargedCents,
      servicioCents: cobrado.servicioCents.get(orderItem.id) ?? 0,
      cantidad: orderItem.quantity,
      desde: alreadyRefundedQty,
      piezas: refundQty,
      yaProductoCents: yaEnLaOrden?.amountCents ?? 0,
      yaServicioCents: yaEnLaOrden?.serviceChargeCents ?? 0,
    })
    refundedItems.push({
      orderItemId: orderItem.id,
      quantity: refundQty,
      amountCents: lineRefundCents,
      amount: centsToNumber(lineRefundCents),
      ...(servicioCents > 0 ? { serviceChargeCents: servicioCents } : {}),
      productName: orderItem.productName,
      productId: orderItem.productId,
      // A cuánto estaba el renglón al devolver: la comisión necesita saber si subió de precio después del cobro (`comisionPorRenglon.ts`).
      lineChargedCents,
      lineQuantity: orderItem.quantity,
    })
  }
  return refundedItems
}

const sigueEnElPersonal = async (tx: Prisma.TransactionClient, staffId?: string | null) =>
  !!staffId && !!(await tx.staff.findUnique({ where: { id: staffId }, select: { id: true } }))

/** Lo que `issueRefund` lanza al terminar un ensayo: deshace su transacción y sale antes de cualquier efecto posterior. */
class EnsayoTerminado extends Error {
  constructor(readonly refundCents: number) {
    super('Ensayo de reembolso: no se escribió nada')
  }
}

/**
 * hz:866db0a4:D5: `issueRefund` completo con la misma solicitud y sin escribir nada: todas sus reglas (paquetes, promociones, cantidades,
 * propina, máximo) se revisan ANTES de mover dinero en Stripe, sin copiarlas. Devuelve cuánto saldría, en centavos.
 */
export async function ensayarReembolso(input: Omit<IssueRefundInput, 'idempotencyKey' | 'ensayo'>): Promise<number> {
  try {
    await issueRefund({ ...input, ensayo: true })
  } catch (error) {
    if (error instanceof EnsayoTerminado) return error.refundCents
    throw error
  }
  throw new Error('El ensayo del reembolso no se detuvo')
}

/** Lo que `issueRefund` leyó y comprobó ANTES de la transacción, para devolver un cobro dentro de ella. */
export interface AntesDeDevolver {
  hasItems: boolean
  requestHash: string | null
  originalOrder: { orderId: string | null; processorId: string | null }
  raizPrevista: string | null
  existingAttempt: (db: Pick<Prisma.TransactionClient, 'payment'>) => Promise<IssueRefundResult | null>
  /** hz:801a9cf9:D2: este cobro es UNA parte de una devolución repartida: sus renglones ya vienen calculados sobre toda la cuenta. */
  parte?: { refundedItems: RefundedItemSnapshot[]; refundGroup: RefundGroup }
}

/** Devuelve UN cobro: candados → llave → reglas → importe → turno, fila y efectos encolados, todo en la transacción de quien llama. */
export async function devolverUnCobroEnTx(
  tx: TxConReintento,
  input: IssueRefundInput,
  { hasItems, requestHash, originalOrder, raizPrevista, existingAttempt, parte }: AntesDeDevolver,
): Promise<RefundTransactionResult | { replayResult: IssueRefundResult }> {
  // Saldo a favor: «primer-sobre» es SIEMPRE el primer candado de su transacción (S2), antes de Orders, Payments, sobres y turno.
  if (input.aSaldoAFavor) await tomarCandadoPrimerSobreSiHaceFaltaEnTx(tx, input.venueId)
  // … y la raíz (Codex plan r4 h2): tras las Orders (la del crédito trae su ascendencia, la de la raíz) y antes del cobro con crédito.
  // Su respaldo vigente se mide bajo ese candado: lo que la raíz cobró menos lo que de verdad ya salió de ella.
  let respaldo: { rootPaymentId: string; cents: number } | null = null
  if (raizPrevista && originalOrder.orderId && raizPrevista < input.paymentId) {
    if (!(await lockExistingOrderForPayment(tx, { venueId: input.venueId, orderId: originalOrder.orderId })))
      throw refundAuthorityUnavailable()
    respaldo = { rootPaymentId: raizPrevista, cents: await respaldoVigenteDeLaRaiz(tx, raizPrevista, input.venueId) }
  }
  const cobro = await bloquearCobroParaReembolso(tx, {
    venueId: input.venueId,
    paymentId: input.paymentId,
    expectedOrderId: originalOrder.orderId,
    // M3: sólo la devolución a la tarjeta de Pedidos en línea se excluye a sí misma; nadie más se salta lo que ella apartó.
    excludeCardRefundId: input.viaOnlineOrders ? input.excludeCardRefundId : undefined,
  })
  // Same original-payment lock as every refund channel: the second caller sees the first commit.
  const replayResult = await existingAttempt(tx)
  if (replayResult) return { replayResult }
  // hz:866db0a4:D5: después de reconocer la repetición, para que un reembolso ya hecho siempre conteste lo suyo.
  if (cobro.enCaminoALaTarjeta) throw reembolsoEnCaminoALaTarjeta(cobro.enCaminoALaTarjeta)
  // hz:433063d4:D18: antes que cualquier otra regla (así una segunda confirmación nunca entra como «Devolver más»).
  if (input.paquete)
    await exigirDevolucionesVistasEnTx(tx, {
      venueId: input.venueId,
      orderId: cobro.original.orderId,
      devolucionesDelFolioVistas: input.paquete.devolucionesDelFolioVistas,
    })
  // S10 (I1): lo que cambia entre el envío y el reenvío, ya con el cobro bloqueado y la llave reconocida.
  await input.reglasBajoCandado?.(tx, cobro)
  // Pedidos en línea fase 2: bajo el candado del cobro, el de Stripe de un pedido con tarjeta sólo sale por Pedidos en línea.
  await assertCardRefundGoesThroughOnlineOrders(tx, {
    venueId: input.venueId,
    paymentId: input.paymentId,
    viaOnlineOrders: input.viaOnlineOrders,
    payment: { orderId: originalOrder.orderId, processorId: originalOrder.processorId ?? null },
  })
  const esCreditoDeCambio = isExchangeCreditTenderKind(cobro.original.tenderSystemKind)
  // Saldo a favor: lo devuelto se abona al sobre, así que una raíz en tarjeta bancaria ya no bloquea (sí la de tarjeta de regalo).
  const chain = esCreditoDeCambio
    ? await chainRefundSemanticsInTx(tx, input.venueId, cobro.original.id, input.aSaldoAFavor ? 'STORE_CREDIT' : undefined)
    : null
  const { orderId } = originalOrder
  const cuenta = orderId ? await tx.order.findFirst({ where: { id: orderId, venueId: input.venueId }, select: DE_QUE_ENCARGO }) : null
  // D5 (Codex servidor r3 #12): lo que esta entrada no admite se contesta con LA decisión que usó la autorización (mismo 400, mismo
  // código y a dónde ir), con el medio tal como llegó y antes de cualquier otro rechazo de la cadena. Lo admitido lo decide el
  // escritor (`writeRefundInTx`) con su propia llamada.
  const decision = decidirDestinoDelReembolso({
    entrada: ENTRADA_DEL_NUCLEO,
    origen:
      chain?.kind === 'INHERIT' && chain.money.salidaDeGaveta === true
        ? 'CADENA_DE_MAQUINA'
        : cobro.original.cashMachineRef
          ? 'MAQUINA'
          : 'ORDINARIO',
    medio: input.aSaldoAFavor ? 'STORE_CREDIT' : input.refundMethod,
    esCreditoDeCambio,
    esPagadoEnLinea: isReservationPrepaymentTenderKind(cobro.original.tenderSystemKind),
    esDeEncargo: encargoDelCobro(cuenta).workOrder?.folio,
    viaEncargo: typeof input.encargo?.alTerminar === 'function',
  })
  if (!decision.admitido) throw errorDeNoAdmitido(decision)
  if (chain?.kind === 'BLOCKED') throw chain.error
  // También la raíz va ANTES del turno: el reverso de comisión la vuelve a tomar al congelarse.
  if (chain?.kind === 'INHERIT') {
    const root = await tx.payment.findFirst({
      where: { venueId: input.venueId, id: chain.rootPaymentId },
      select: { orderId: true },
    })
    if (!root?.orderId || !(await lockExistingOrderForPayment(tx, { venueId: input.venueId, orderId: root.orderId })))
      throw refundAuthorityUnavailable()
    if (input.aSaldoAFavor) {
      // La raíz bajo los candados es la de la pista; si no hubo pista en orden (id mayor), se aparta aquí, tras el crédito.
      if (respaldo && respaldo.rootPaymentId !== chain.rootPaymentId) throw refundAuthorityUnavailable()
      respaldo ??= {
        rootPaymentId: chain.rootPaymentId,
        cents: await respaldoVigenteDeLaRaiz(tx, chain.rootPaymentId, input.venueId),
      }
    }
  }
  // Tarjetas de regalo (B1): los sobres del cobro se bloquean AQUÍ —Order → Payment → sobres → Shift—, antes de que el núcleo
  // reclame el turno. Un canje en otra caja toma Order → sobres → Shift; al revés se abrazarían (40P01).
  await bloquearSobresDelReembolsoEnTx(tx, {
    venueId: input.venueId,
    originalPaymentId: cobro.original.id,
    original: { orderId: cobro.original.orderId, tenderSystemKind: cobro.original.tenderSystemKind },
  })
  const {
    original,
    existingRefunds,
    alreadyRefundedCents,
    refundedSalesCents,
    refundedTipsCents,
    unclassifiedPriorRefundCents,
    remainingBeforeCents,
  } = cobro
  const classifiedRefundedCents = refundedSalesCents + refundedTipsCents
  const totalOriginalCents = toCents(original.amount) + toCents(original.tipAmount)
  const refundedItemsByOrderItemId = collectExistingRefundedItems(existingRefunds)
  let refundCents = 0
  const refundedItems: RefundedItemSnapshot[] = []

  if (hasItems) {
    refundedItems.push(
      ...(parte?.refundedItems ??
        (await articulosADevolverEnTx(tx, {
          venueId: input.venueId,
          original,
          items: input.items!,
          ventaCents: toCents(original.amount),
          enEsteCobro: refundedItemsByOrderItemId,
        }))),
    )
    refundCents = refundedItems.reduce((suma, item) => suma + item.amountCents + (item.serviceChargeCents ?? 0), 0)

    // 🔴 La propina que el cajero eligió devolver («Incluir propina») va ENCIMA de los
    // artículos: los artículos son venta y la propina va aparte, como en Square y Toast.
    // Sin el campo, o con 0, el reembolso por artículos sigue siendo 100 % venta.
    const propinaElegidaCents = input.tipRefundCents ?? 0
    // Techo: la propina original menos la que YA CONSTA devuelta. Aplica siempre, también con
    // históricos sin clasificar: ésos quizá fueron propina, pero la que consta seguro lo fue.
    // La pantalla prometió un total: si ya no alcanza (otro reembolso en medio) se rechaza y se
    // dice cuánta queda; recortarla en silencio cambiaría lo que el cajero autorizó.
    const propinaRestanteCents = Math.max(0, toCents(original.tipAmount) - refundedTipsCents)
    if (propinaElegidaCents > propinaRestanteCents) {
      throw new BadRequestError(
        `De este cobro quedan $${(propinaRestanteCents / 100).toFixed(2)} de propina por devolver; ` +
          `se pidieron $${(propinaElegidaCents / 100).toFixed(2)}. Vuelve a abrir el reembolso.`,
      )
    }
    refundCents += propinaElegidaCents
    // hz:866db0a4:D5: al anotar lo que Stripe ya devolvió, el renglón dice eso y ninguna otra cantidad (la fila avisa que se atoró).
    if (input.excludeCardRefundId && refundCents !== input.amount) {
      throw new ConflictError('Los productos ya no suman lo que Stripe devolvió', 'CARD_REFUND_AMOUNT_CHANGED')
    }
  } else if (input.paquete) {
    // hz:433063d4:D18 (c): por centavos, no por unidades. Cabe lo que le queda al renglón (su total menos lo ya devuelto de él en
    // la cuenta), al cobro y a su venta; lo que no cabe, PACK_OVER_LINE con lo que sí.
    const linea = await tx.orderItem.findFirst({
      where: { id: input.paquete.orderItemId, orderId: original.orderId, creditPackId: { not: null } },
      select: { id: true, total: true, productId: true, productName: true },
    })
    if (!linea) throw new NotFoundError('Este cobro no es de la cuenta del paquete')
    const devueltoDelRenglon = (await refundedItemsOfOrder(tx, input.venueId, original.orderId)).get(linea.id)?.amountCents ?? 0
    const quedaAlRenglon = toCents(linea.total) - devueltoDelRenglon
    if (quedaAlRenglon <= 0) throw errorDePaquete('PACK_ALREADY_REFUNDED')
    const quedaDeVenta = unclassifiedPriorRefundCents === 0 ? Math.max(0, toCents(original.amount) - refundedSalesCents) : Infinity
    const cabe = Math.min(quedaAlRenglon, remainingBeforeCents, quedaDeVenta)
    if (input.paquete.amountCents > cabe) throw errorDePaquete('PACK_OVER_LINE', { n: pesosSinSigno(cabe) })
    refundCents = input.paquete.amountCents
    // La cantidad la decide `writeRefundInTx` (la regla de la unidad).
    refundedItems.push({
      orderItemId: linea.id,
      quantity: 1,
      amountCents: refundCents,
      amount: centsToNumber(refundCents),
      productName: linea.productName,
      productId: linea.productId,
    })
  } else {
    await exigirImporteSinAjusteDeLaApp(tx, original)
    refundCents = input.amount!
  }

  if (refundCents <= 0) {
    throw new BadRequestError('El monto a devolver debe ser mayor que cero.')
  }
  if (refundCents > remainingBeforeCents) {
    throw new BadRequestError(
      `No se puede devolver $${centsToNumber(refundCents).toFixed(2)}: de este cobro sólo quedan $${centsToNumber(remainingBeforeCents).toFixed(2)} por devolver.`,
    )
  }
  // Saldo a favor desde la cadena (Codex plan r4 h2, r5 h1): si la terminal ya le devolvió la compra original a la tarjeta, dar saldo
  // encima sería devolver dos veces. Nada se escribe: el rechazo va antes del turno, de la fila y del abono.
  if (chain?.kind === 'INHERIT' && respaldo && refundCents > respaldo.cents) throw raizYaDevuelta(respaldo.cents)
  // Saldo a favor: el medio de sistema resuelto con su revisión vigente; fuera del cajón y del banco, sin comercio.
  const saldo: { tender: RefundMoneySemantics; customerId: string; abonar: AbonarSaldoAFavor } | null = input.aSaldoAFavor
    ? {
        tender: { ...(await resolveStoreCreditTenderInTx(tx, input.venueId)), merchantAccountId: null, source: PaymentSource.OTHER },
        customerId: input.aSaldoAFavor.customerId,
        abonar: input.aSaldoAFavor.abonar,
      }
    : null

  // Split the refund between the original's sale portion (amount) and tip
  // (tipAmount).
  //   - Item-refunds are 100% sale plus the tip the caller chose (`tipRefundCents`,
  //     validated against the remaining tip above).
  //   - Amount-refunds with an explicit `tipRefundCents` start from the caller's
  //     split (e.g. caller wants "refund only the sale, keep staff tip") and then
  //     fit it into the components still available under this row lock.
  //   - Otherwise, split proportionally to the original's sale/tip ratio so
  //     shift reports and staff-tip balances stay consistent by default.
  const originalAmountCents = toCents(original.amount)
  const originalTipCents = toCents(original.tipAmount)
  let tipRefundCents = 0
  let salesRefundCents = refundCents

  if (hasItems) {
    tipRefundCents = input.tipRefundCents ?? 0
    salesRefundCents = refundCents - tipRefundCents
    if (unclassifiedPriorRefundCents === 0) {
      const remainingSalesCents = Math.max(0, originalAmountCents - refundedSalesCents)
      if (salesRefundCents > remainingSalesCents) {
        throw new BadRequestError(
          `No se puede devolver $${centsToNumber(salesRefundCents).toFixed(2)} de venta: de este cobro sólo quedan $${centsToNumber(remainingSalesCents).toFixed(2)} de venta por devolver.`,
        )
      }
    }
  } else if (!input.paquete) {
    if (typeof input.tipRefundCents === 'number') {
      // Explicit caller override.
      if (input.tipRefundCents < 0) {
        throw new BadRequestError('tipRefundCents must be >= 0')
      }
      if (input.tipRefundCents > refundCents) {
        throw new BadRequestError(`tipRefundCents (${input.tipRefundCents}) exceeds total refund (${refundCents})`)
      }
      if (input.tipRefundCents > originalTipCents) {
        throw new BadRequestError(`tipRefundCents (${input.tipRefundCents}) exceeds original tip (${originalTipCents})`)
      }
      tipRefundCents = input.tipRefundCents
      salesRefundCents = refundCents - tipRefundCents
      if (salesRefundCents > originalAmountCents) {
        throw new BadRequestError(`Sale portion of refund (${salesRefundCents}) exceeds original sale amount (${originalAmountCents})`)
      }
    } else if (originalTipCents > 0 && totalOriginalCents > 0) {
      // Default: proportional split.
      tipRefundCents = Math.round((refundCents * originalTipCents) / totalOriginalCents)
      tipRefundCents = Math.min(tipRefundCents, originalTipCents)
      salesRefundCents = refundCents - tipRefundCents
    }
  }

  // Defensive (proportional path): sales side must also not exceed the
  // original amount portion. Re-balance by pushing the excess to tip.
  if (salesRefundCents > originalAmountCents && typeof input.tipRefundCents !== 'number' && !input.paquete) {
    const excess = salesRefundCents - originalAmountCents
    salesRefundCents -= excess
    tipRefundCents += excess
  }

  if (!hasItems && !input.paquete && unclassifiedPriorRefundCents === 0) {
    const requestedTipCents = tipRefundCents
    // hz:433063d4:D18: en el reparto proporcional (sin propina pedida a mano) la venta restante es, a lo más, el tope del paquete;
    // lo que no cabe sale como propina. Un reparto pedido a mano no se reacomoda: si pasa del tope lo rechaza `writeRefundInTx`.
    const paqueteDeLaCuenta =
      typeof input.tipRefundCents === 'number'
        ? null
        : await estadoDelPaqueteEnTx(tx, { venueId: input.venueId, orderId: original.orderId })
    const reparto = ajustarRepartoAComponentesRestantes({
      originalSalesCents: originalAmountCents,
      originalTipsCents: originalTipCents,
      refundedSalesCents,
      refundedTipsCents,
      refundCents,
      requestedTipCents,
      ...(paqueteDeLaCuenta ? { topeVentaCents: paqueteDeLaCuenta.topeCents } : {}),
    })

    // 🔴 UN REPARTO EXPLÍCITO ES UNA RESTRICCIÓN, NO UNA SUGERENCIA.
    //
    // Cuando el cajero desmarca «Incluir propina», Android e iOS mandan
    // `tipRefundCents: 0` y la pantalla le promete que la propina del mesero queda
    // intacta. Hasta el 2026-09-12 esa promesa se podía incumplir en silencio: el
    // override se validaba contra el cobro ORIGINAL y luego se re-encajaba contra los
    // componentes RESTANTES, que es lo correcto para el reparto proporcional y NO para
    // uno pedido a mano. Con $100 + $20 de propina y $90 de venta ya devueltos, pedir
    // $20 «sin tocar la propina» devolvía $10 de venta y **$10 de propina**, dejando
    // sólo un `warn` que nadie lee. Lo encontró una auditoría (Codex gpt-6-astra).
    //
    // Ahora se rechaza y se dice cuánto SÍ cabe. Rechazar es ruidoso y se arregla en
    // el mostrador; consumir una propina que alguien pidió respetar es silencioso y se
    // descubre en la nómina del mesero.
    //
    // 🔴 EL RECHAZO ES DE LOS DOS LADOS — decisión del founder (2026-09-12) con la
    // recomendación de una auditoría independiente (Codex gpt-6-astra) enfrente.
    //
    // La primera versión rechazaba sólo cuando el reparto factible tomaría MÁS propina de
    // la pedida. El razonamiento era «tomar MENOS propina no puede perjudicar al mesero»,
    // y era cierto — pero incompleto: perjudica al NEGOCIO. «Devuelve $20, todo de la
    // propina» es una instrucción exacta, y sustituirla por consumo cambia en silencio lo
    // que el cajero autorizó. El caso real es un reintento (pantalla lenta, red
    // intermitente): el cliente se lleva $40 y el negocio pierde $20 sin que nadie lo vea.
    //
    // ⚠️ Lo que este guard NO cierra, para no prometer de más: si todavía queda propina
    // suficiente, ese mismo reintento cabe y devuelve dos veces. Eso es falta de
    // IDEMPOTENCIA —una llave por operación, como la que ya tiene el riel de la terminal—
    // y es trabajo aparte. Aquí se cierra que el servidor mienta sobre el concepto.
    if (typeof input.tipRefundCents === 'number' && reparto.tipRefundCents !== requestedTipCents) {
      const enPesos = (centavos: number) => `$${(centavos / 100).toFixed(2)}`
      // El mensaje termina en un toast de la tablet y lo acciona un cajero con el cliente
      // enfrente: un «error» genérico lo único que consigue es que lo intente otra vez.
      // Por eso dice qué se devolvió ya, cuándo, y qué SÍ cabe ahora.
      const ultimo = existingRefunds.filter(r => r.status === TransactionStatus.COMPLETED).at(-1)
      const cuando = ultimo ? ` (el último, el ${ultimo.createdAt.toLocaleDateString('es-MX')})` : ''
      const yaDevuelto =
        refundedSalesCents + refundedTipsCents > 0
          ? `De este cobro ya se devolvieron ${enPesos(refundedSalesCents)} de consumo y ` +
            `${enPesos(refundedTipsCents)} de propina${cuando}. `
          : ''
      throw new BadRequestError(
        yaDevuelto +
          `Quedan ${enPesos(reparto.remainingSalesCents)} de consumo y ` +
          `${enPesos(reparto.remainingTipsCents)} de propina sin devolver, así que no se ` +
          `puede reembolsar ${enPesos(refundCents)} tomando ${enPesos(requestedTipCents)} ` +
          `de propina. Revisa si ya lo devolviste antes; si no, ajusta el reparto.`,
      )
    }

    if (reparto.tipRefundCents !== requestedTipCents) {
      logger.warn('[REFUND.DASHBOARD] Refund split adjusted to remaining sale/tip components', {
        venueId: input.venueId,
        originalPaymentId: input.paymentId,
        requestedTipCents,
        feasibleTipCents: reparto.tipRefundCents,
        remainingSalesCents: reparto.remainingSalesCents,
        remainingTipsCents: reparto.remainingTipsCents,
        refundCents,
      })
    }

    salesRefundCents = reparto.salesRefundCents
    tipRefundCents = reparto.tipRefundCents
  }

  if (unclassifiedPriorRefundCents > 0) {
    logger.warn('[REFUND.DASHBOARD] Prior refund total has an unclassified sale/tip component; Shift attribution is pending', {
      venueId: input.venueId,
      originalPaymentId: input.paymentId,
      alreadyRefundedCents,
      classifiedRefundedCents,
      unclassifiedPriorRefundCents,
      refundCents,
    })
  }

  // El tramo que ESCRIBE —turno, fila REFUND, acumulado del original, VenueTransaction y
  // obligación de costo— es el núcleo compartido con el ajuste de reparto. El dashboard lo
  // llama con los defaults de siempre: no revierte la comisión del TIPO DE PAGO, reclama el turno vivo, MANUAL.
  const { refundPaymentId, replay, abono, saldoReabierto, salidaDeCajaEnTx, caja } = await writeRefundInTx(tx, {
    ...(input.permisoConcedido ? { permisoConcedido: input.permisoConcedido } : {}),
    originalPaymentId: original.id,
    venueId: input.venueId,
    salesRefundCents,
    tipRefundCents,
    refundedItems,
    reason: input.reason,
    note: input.note,
    // hz:866db0a4:D5: lo que Stripe ya devolvió se anota aunque a quien lo pidió ya lo hayan borrado: sin persona, como la bitácora. Aquí
    // y no en quien llama: la huella de la repetición lleva a la persona que lo pidió.
    staffId: input.excludeCardRefundId && !(await sigueEnElPersonal(tx, input.staffId)) ? null : input.staffId,
    ...(input.idempotencyKey
      ? {
          idempotencyKey: input.idempotencyKey,
          idempotencyRequestHash: requestHash!,
          remainingAfterCents: Math.max(0, remainingBeforeCents - refundCents),
        }
      : {}),
    tenderCommission: 'NONE',
    // T10: la devolución de un pedido en línea no le resta al turno vivo (el cobro de Stripe nunca entró a uno).
    // hz:866db0a4:D4 y D8: tampoco la de una liga, otro cobro en línea o un pedido de Uber/Rappi que nunca tuvo turno. Sólo aquí, NO en
    // `writeRefundInTx` ni en `claimShiftForRefund`: por ahí pasa «Cambio», que resta la venta vieja y suma la nueva en el mismo
    // turno; sin la resta, el corte quedaría inflado.
    shift:
      input.viaOnlineOrders || ((original.source === 'WEB' || original.source === 'DELIVERY_PLATFORM') && !original.shiftId)
        ? 'INHERIT_ORIGINAL'
        : 'CLAIM_LIVE',
    provenance: 'MANUAL',
    bloqueado: cobro,
    ...(input.paquete ? { paquete: input.paquete } : {}),
    correccion: input.encargo?.correccion,
    ...(parte ? { refundGroup: parte.refundGroup } : {}),
    ...(input.platformFeeRefundCents !== undefined ? { platformFeeRefundCents: input.platformFeeRefundCents } : {}),
    // Con saldo a favor el destino ya está dicho: la venta de la máquina «sin escoger» no se vuelve efectivo del cajón.
    devolverCon: saldo ? undefined : devolverConEfectivo(original, input.refundMethod),
    ...(saldo ? { aSaldoAFavor: saldo } : {}),
    // Con saldo a favor, la cadena sólo da la raíz (el origen fiscal); el dinero no sale con la semántica de la raíz.
    ...(chain
      ? {
          ...(saldo ? {} : { moneyAs: chain.money }),
          exchangeMark: { exchangeId: chain.exchangeId, role: EXCHANGE_REFUND_ROLE.CHAIN, rootPaymentId: chain.rootPaymentId },
        }
      : {}),
  })
  // Fase 3 (A2, Codex r1-2): el reverso de la comisión del personal y la reconciliación del referido se ENCOLAN en esta
  // misma transacción, como en la terminal. Antes se disparaban después del commit sin esperarlos: si el proceso moría
  // ahí, la devolución quedaba sin reverso para siempre y el sobre de pago al personal pagaría la comisión de una venta
  // devuelta. Cubre también la devolución ligada de las apps (`refund.mobile.controller.ts`), que llega aquí.
  await enqueueRefundPaymentEffectsInTx(tx, refundPaymentId, chain?.rootPaymentId ?? original.id)
  // Tarjetas de regalo (B1/B2, R2): el gancho único, en la MISMA transacción que el REFUND y sus reversas. Un cobro con saldo
  // vuelve al saldo; la venta de tarjetas exige la cancelación iniciada. Un replay ya lo corrió cuando se escribió la fila.
  const tarjetas = replay
    ? { cuentaCancelada: false }
    : await alRegistrarReembolsoEnTx(tx, {
        venueId: input.venueId,
        originalPaymentId: original.id,
        refundPaymentId,
        amount: centsToDecimal(refundCents),
        staffId: input.staffId ?? null,
        // A1 (cierre): lo que queda por devolver de este cobro tras ESTE reembolso (la misma cifra que la respuesta).
        devuelveTodoElCobro: remainingBeforeCents - refundCents <= 0,
        original: { orderId: original.orderId, tenderSystemKind: original.tenderSystemKind },
      })
  const devolverCon = devolverConEfectivo(original, input.refundMethod)
  // «Regresa lo que salió menos lo que ya regresó» (28-oct): cada artículo devuelto queda RESUELTO en la misma transacción,
  // bajo el candado de la orden; el elegido para reponer vuelve al estante (topado por lo que falta) y el otro no. Antes se
  // reponía fuera de la transacción sin mirar lo que ya había regresado por la terminal o por un cambio.
  const regreso =
    replay || !original.orderId || refundedItems.length === 0
      ? null
      : await anotarRegresoDeArticulosEnTx(tx, {
          venueId: input.venueId,
          orderId: original.orderId,
          refundPaymentId,
          staffId: input.staffId ?? null,
          articulos: refundedItems,
          reponerIds: new Set(input.restockItemIds ?? []),
        })

  if (!replay) await input.encargo?.alTerminar(tx, { refundPaymentId, reabrio: !!saldoReabierto?.reopenedAmount.greaterThan(0) })

  if (input.ensayo) throw new EnsayoTerminado(refundCents)
  return {
    regreso,
    refundPaymentId,
    saldoReabierto,
    originalPaymentId: original.id,
    originalOrderId: original.orderId,
    refundedItems,
    remainingAfterCents: Math.max(0, remainingBeforeCents - refundCents),
    refundAmountCents: refundCents,
    originalMethod: chain?.money.method ?? original.method,
    ...(chain ? { rootPaymentId: chain.rootPaymentId } : {}),
    // Semántica con que SALIÓ el dinero, para el movimiento de caja de abajo. Saldo a favor: `EXTERNAL_RECORDED`, el cajón no se mueve.
    refundTender: saldo
      ? saldo.tender
      : chain
        ? chain.money
        : devolverCon
          ? {
              method: devolverCon,
              fundsFlow: devolverCon === 'CASH' ? 'CASH_DRAWER' : 'EXTERNAL_RECORDED',
              tenderTypeId: null,
              tenderCountsAsCash: null,
            }
          : {
              method: original.method,
              fundsFlow: original.fundsFlow,
              tenderTypeId: original.tenderTypeId,
              tenderCountsAsCash: original.tenderCountsAsCash,
            },
    cuentaDeTarjetasCancelada: tarjetas.cuentaCancelada,
    ...(abono ? { abono } : {}),
    ...(salidaDeCajaEnTx ? { salidaDeCajaEnTx } : {}),
    caja,
  }
}

/** Lo que sigue a una devolución ya guardada: caja, sello, inventario, recibo, costo, bitácora. Nada de esto puede revertirla. */
export async function trasDevolverUnCobro(
  input: IssueRefundInput,
  result: RefundTransactionResult,
  /** De una devolución repartida: su primera fila la anota completa en la bitácora; las demás no la repiten. */
  grupo?: { totalCents: number; parts: RefundGroup['parts']; covers?: string[]; renglones: number; anota: boolean },
): Promise<IssueRefundResult> {
  // D649 segunda vuelta: la sesión de vales estaba tomada por otra caja al reabrir el saldo; se sube ahora, ya sin la cuenta. Sin
  // `await`: espera a que esa otra transacción termine. No lanza.
  if (result.saldoReabierto?.sesionDeValesOcupada)
    void subirVersionDeValesTrasCommit({ venueId: input.venueId, sessionId: result.saldoReabierto.sesionDeValesOcupada })

  // 🔴 EL CAJÓN RESTA EL REEMBOLSO (el defecto medido en hardware el 2026-08-16).
  //
  // Este servicio es el que la app usa DE VERDAD (`POST /mobile/venues/:venueId/
  // payments/:paymentId/refund`) y no tocaba la caja: el arqueo marcaba $50,380 con
  // $50,230 físicos — un sobrante inventado exactamente del tamaño de lo devuelto,
  // que el cierre convierte en una acusación silenciosa contra el cajero.
  //
  // Va DESPUÉS del commit y FUERA de la transacción, igual que los demás enganches:
  // una falla del cajón jamás puede revertir una devolución ya hecha.
  // `postCashRefundToDrawer` no lanza —devuelve el resultado— y es idempotente por
  // `localId` derivado del id del reembolso, así que un reintento no resta dos veces.
  //
  // 🔴 Se resta IGUAL cuando la orden viene del dashboard web o del MCP, donde no hay
  // cajón enfrente: el evento mide dinero FÍSICO del local, no desde qué pantalla se
  // tecleó. El razonamiento completo y lo que se acepta a cambio están en
  // `services/shared/cashDrawerPosting.ts` (`postCashRefundToDrawer`).
  //
  // ⚠️ CROSS-REPO: mientras Android siga mandando su propio PAY_OUT
  // (`IssueRefundSheet.kt`) tras un reembolso, el cajón restaría DOS veces — la llave
  // del cliente es un UUID local y no colisiona con la nuestra. Ese parche se retira
  // en el mismo trabajo; iOS hace lo propio con su escritura local.
  //
  // La devolución de una venta de la máquina ya dejó su `PAY_OUT` en la transacción (`salidaDeCajaEnTx`): aquí no se repite.
  try {
    if (!result.salidaDeCajaEnTx)
      await postCashRefundToDrawer({
        venueId: input.venueId,
        refundPaymentId: result.refundPaymentId,
        caja: result.caja,
        ...result.refundTender,
        // El efectivo que sale es el TOTAL devuelto (venta + propina): el split
        // interno es contable, el cajón sólo ve billetes.
        amount: centsToNumber(result.refundAmountCents),
        staffId: input.staffId ?? null,
        orderId: result.originalOrderId,
        reason: REFUND_REASON_LABEL_ES[input.reason] ?? input.reason,
      })
  } catch (err) {
    logger.error('[REFUND.DASHBOARD] Cash drawer posting failed (refund unaffected)', {
      refundPaymentId: result.refundPaymentId,
      error: err instanceof Error ? err.message : String(err),
    })
  }

  // 🔴 D1 (24-oct): revierte el sello que la venta otorgó, igual que la terminal (`refund.tpv.service.ts`, STEP 6). Sin esto
  // una devolución desde el POS o el panel dejaba el sello vivo: el reconciliador de lealtad sólo mira ventas sin cerrar
  // (`loyaltyProcessedAt: null`) y nunca lo recogía. Fuera de la transacción y sin lanzar: el dinero ya salió; la reversa es
  // idempotente (una venta se revierte una sola vez, aunque se devuelva en partes).
  // 🔴 Sin `await` (Codex D1-r1 #1): la reversa espera el candado del cliente hasta 3 × 15 s; esperarla aquí pasaba de los 30 s
  // del POS, que mostraba error de una devolución YA hecha y dejaba reintentarla.
  // ponytail: no es durable; si el proceso muere aquí el sello queda vivo, igual que en la terminal. Efecto encolado si pasa.
  reverseStampForOrder(input.venueId, result.originalOrderId).catch(err => {
    logger.error('[REFUND.DASHBOARD] No se pudo revertir el sello de una venta reembolsada', {
      venueId: input.venueId,
      orderId: result.originalOrderId,
      refundPaymentId: result.refundPaymentId,
      error: err instanceof Error ? err.message : String(err),
    })
  })

  // El referido NO se revierte aquí: su obligación (`referral-refund:<devolución>`) ya quedó encolada en la transacción de la
  // devolución (`enqueueRefundPaymentEffectsInTx`) y la cumple el worker. El enganche post-commit que vivía aquí era
  // redundante y no durable (A6 F4, Codex bloque A r1).

  // Restock inventory for selected items (best-effort, outside the payment tx
  // because it touches multiple Inventory rows and a partial failure shouldn't
  // roll back the refund itself).
  if (result.regreso && result.originalOrderId) {
    try {
      if (result.regreso.postingId) await applyCustomerReturnPosting(result.regreso.postingId, input.staffId ?? null)
      if (result.regreso.recetas.length)
        await restockOrderItems({
          venueId: input.venueId,
          orderId: result.originalOrderId,
          items: result.regreso.recetas,
          refundPaymentId: result.refundPaymentId,
          staffId: input.staffId ?? undefined,
        })
    } catch (err: any) {
      // El barrido aplica el posting; el dinero ya salió.
      logger.warn('[REFUND.DASHBOARD] Failed to restock refunded items', {
        refundPaymentId: result.refundPaymentId,
        error: err?.message ?? err,
      })
    }
  }

  // Auto-generate DigitalReceipt for the REFUND so the customer gets a
  // comprobante just like the original payment does. Fire-and-forget:
  // receipt failures must not fail the refund itself.
  generateAndStoreReceipt(input.venueId, result.refundPaymentId).catch(err => {
    logger.error('[REFUND.DASHBOARD] Failed to auto-generate refund receipt', {
      refundPaymentId: result.refundPaymentId,
      error: err instanceof Error ? err.message : String(err),
    })
  })

  // Create negative TransactionCost so settlement / profit reports see the
  // refund. TPV refunds already do this — mirror the pattern here so dashboard-
  // originated refunds aren't invisible to settlement and other reports that
  // INNER JOIN Payment with TransactionCost.
  // Codex R13-5: crea el costo negativo si falta y PROYECTA el reembolso (Payment y VenueTransaction) desde el costo persistido.
  costearYProyectarReembolso(result.refundPaymentId, result.originalPaymentId).catch(err => {
    logger.error('[REFUND.DASHBOARD] Failed to create refund TransactionCost', {
      refundPaymentId: result.refundPaymentId,
      originalPaymentId: result.originalPaymentId,
      error: err instanceof Error ? err.message : String(err),
    })
  })

  logger.info('[REFUND.DASHBOARD] Refund issued', {
    refundId: result.refundPaymentId,
    originalPaymentId: result.originalPaymentId,
    amount: centsToNumber(result.refundAmountCents),
    remainingRefundable: centsToNumber(result.remainingAfterCents),
  })

  // Audit trail: a refund is a money op, so dual-write to ActivityLog (the owner
  // audit screen reads ONLY ActivityLog). Fire-and-forget, OUTSIDE the tx — a
  // logging failure must never roll back or fail the refund itself. Mirrors the
  // REFUND_CREATED action written by the TPV + mobile refund services.
  if (grupo?.anota !== false)
    void logAction({
      staffId: input.staffId ?? null,
      venueId: input.venueId,
      action: 'REFUND_CREATED',
      entity: 'Payment',
      entityId: result.refundPaymentId,
      data: {
        amount: centsToNumber(grupo?.totalCents ?? result.refundAmountCents), // pesos (major units), NOT cents
        ...(grupo ? { parts: grupo.parts, ...(grupo.covers ? { covers: grupo.covers } : {}) } : {}),
        reason: input.reason,
        originalPaymentId: result.originalPaymentId,
        note: input.note ?? null,
        refundedItemCount: grupo?.renglones ?? result.refundedItems.length,
        refundMethod: input.aSaldoAFavor ? 'STORE_CREDIT' : (input.refundMethod ?? null),
        originalMethod: result.originalMethod,
        ...(result.rootPaymentId ? { rootPaymentId: result.rootPaymentId } : {}),
        source: 'DASHBOARD',
      },
    })

  // D19: la cuenta todavía debía y este reembolso devolvió un abono: vuelve a deberse. Se audita aparte (el dueño lo busca así).
  if (result.saldoReabierto?.reabre) {
    avisarQueCambioLaCuenta(input.venueId, result.originalOrderId) // hz:d9cc7052:D2: el plano de mesas dice lo que falta
    void logAction({
      staffId: input.staffId ?? null,
      venueId: input.venueId,
      action: 'ORDER_BALANCE_REOPENED_BY_REFUND',
      entity: 'Order',
      entityId: result.originalOrderId,
      data: {
        refundPaymentId: result.refundPaymentId,
        reopenedAmount: result.saldoReabierto.reopenedAmount.toNumber(), // pesos
        reopenedTipAmount: result.saldoReabierto.reopenedTipAmount.toNumber(),
        source: 'DASHBOARD',
        // D649: la sesión de vales que se puso al día (versión, y PARTIALLY_PAID si seguía MATERIALIZED).
        ...(result.saldoReabierto.sesionDeVales ? { sesionDeVales: result.saldoReabierto.sesionDeVales } : {}),
        ...(result.saldoReabierto.sesionDeValesOcupada
          ? { sesionDeValesSubidaTrasCommit: result.saldoReabierto.sesionDeValesOcupada }
          : {}),
      },
    })
  }

  // Tarjetas de regalo (B1 r1, fix 1): si este reembolso cerró una venta de tarjetas sin pagar, se avisa como `deleteOrder`.
  if (result.cuentaDeTarjetasCancelada) {
    await avisarVentaDeTarjetasCanceladaPorReembolso({
      venueId: input.venueId,
      orderId: result.originalOrderId,
      refundPaymentId: result.refundPaymentId,
      staffId: input.staffId ?? null,
    })
  }

  return {
    refundId: result.refundPaymentId,
    originalPaymentId: result.originalPaymentId,
    amount: centsToNumber(result.refundAmountCents),
    remainingRefundable: centsToNumber(result.remainingAfterCents),
    status: 'COMPLETED',
    ...(result.abono ? { abono: result.abono } : {}),
  }
}

export async function issueRefund(input: IssueRefundInput): Promise<IssueRefundResult> {
  if (input.idempotencyKey !== undefined && !/^[A-Za-z0-9_-]{8,64}$/.test(input.idempotencyKey)) {
    throw new BadRequestError('La llave de idempotencia debe tener de 8 a 64 caracteres alfanuméricos, guiones o guiones bajos')
  }
  // hz:433063d4:D18: «Devolver paquete» va por su importe, todo venta, por el renglón del paquete. Sin función no es la puerta: un cuerpo
  // HTTP copiado nunca la trae.
  if (input.paquete) {
    const p = input.paquete
    if (
      typeof p.bajoCandado !== 'function' ||
      !esCantidadPositivaEnCentavos(p.amountCents) ||
      !Array.isArray(p.devolucionesDelFolioVistas) ||
      (input.items?.length ?? 0) > 0 ||
      input.tipRefundCents !== undefined ||
      (input.amount !== undefined && input.amount !== p.amountCents)
    ) {
      throw new BadRequestError('«Devolver paquete» va por su importe, sin productos ni propina.')
    }
  }
  // Saldo a favor (spec §5.5, Codex r2 h1) y, desde hz:801a9cf9:D2, todo reembolso: la huella NO lleva a la cajera. El POS guarda el envío
  // y, si se perdió la respuesta, lo confirma quien esté: se reconoce el reembolso original (que conserva a quien lo hizo) en vez de
  // responder IDEMPOTENCY_KEY_REUSED. `abonar` (una función) no entra al JSON; `customerId` sí: otra clienta no es repetición.
  // 🔴 D5 (Codex servidor r3 #4): tampoco `permisoConcedido`. Lo añade la autorización (no es la operación): con él en la huella, una
  // devolución guardada antes de que existiera perdía su acuse al reintentarse (409 en vez del reembolso ya hecho).
  const huella = (staffId?: string | null) => operationHash({ ...input, idempotencyKey: undefined, permisoConcedido: undefined, staffId })
  const requestHash = input.idempotencyKey ? huella() : null
  const existingAttempt = async (db: Pick<Prisma.TransactionClient, 'payment'>): Promise<IssueRefundResult | null> => {
    if (!input.idempotencyKey) return null
    const previous = await db.payment.findUnique({
      where: { venueId_idempotencyKey: { venueId: input.venueId, idempotencyKey: input.idempotencyKey } },
      select: { id: true, type: true, amount: true, tipAmount: true, processorData: true },
    })
    if (!previous) return null
    const data = asRecord(previous.processorData)
    if (
      previous.type !== PaymentType.REFUND ||
      data.originalPaymentId !== input.paymentId ||
      // La segunda es la de antes del 26-dic-2026, con la cajera: un registro de la TPV o de un pedido en línea puede cruzar la publicación.
      ![requestHash, huella(input.staffId)].includes(data.idempotencyRequestHash as string) ||
      !Number.isSafeInteger(data.remainingAfterCents)
    ) {
      throw new ConflictError('La llave de idempotencia ya pertenece a otra operación', 'IDEMPOTENCY_KEY_REUSED')
    }
    return {
      refundId: previous.id,
      originalPaymentId: input.paymentId,
      amount: centsToNumber(-toCents(previous.amount) - toCents(previous.tipAmount)),
      remainingRefundable: centsToNumber(data.remainingAfterCents as number),
      status: 'COMPLETED',
    }
  }
  const previous = await existingAttempt(prisma)
  if (previous) return previous

  if (input.amount !== undefined && !esCantidadPositivaEnCentavos(input.amount)) {
    throw new BadRequestError('amount debe ser un entero seguro positivo expresado en centavos')
  }
  if (input.tipRefundCents !== undefined && !esCantidadNoNegativaEnCentavos(input.tipRefundCents)) {
    throw new BadRequestError('tipRefundCents debe ser un entero seguro no negativo expresado en centavos')
  }

  if (input.refundMethod !== undefined && input.refundMethod !== 'CASH' && input.refundMethod !== 'BANK_TRANSFER') {
    throw new BadRequestError('refundMethod debe ser CASH o BANK_TRANSFER')
  }
  if (input.aSaldoAFavor && input.refundMethod !== undefined) throw destinoEnConflicto()

  logger.info('[REFUND.DASHBOARD] Issuing refund', {
    venueId: input.venueId,
    paymentId: input.paymentId,
    amount: input.amount,
    itemCount: input.items?.length ?? 0,
    restockCount: input.restockItemIds?.length ?? 0,
    reason: input.reason,
  })

  if (!input.reason) {
    throw new BadRequestError('Refund reason is required')
  }

  // Mutually-exclusive guard: either amount or items.
  const hasItems = Array.isArray(input.items) && input.items.length > 0
  if (!hasItems && !input.paquete && (!input.amount || input.amount <= 0)) {
    throw new BadRequestError('Either amount (cents) or items[] is required')
  }

  // El pago original sólo revela la Order que debe tomar el primer candado. La
  // fila Payment se vuelve a leer y valida bajo FOR UPDATE dentro de la tx.
  const originalOrder = await prisma.payment.findFirst({
    where: { id: input.paymentId, venueId: input.venueId },
    select: { orderId: true, processorId: true, order: { select: { updatedAt: true } } },
  })
  if (!originalOrder) throw new NotFoundError('Payment not found')
  // Saldo a favor desde un crédito de cambio: su raíz se aparta ANTES que el cobro con crédito (Payments por id; el crédito nace después
  // que su raíz). La pista se lee aquí y se vuelve a comprobar bajo los candados; el vínculo no cambia una vez escrito.
  const raizPrevista = input.aSaldoAFavor
    ? ((
        await prisma.exchangeCreditLink.findFirst({
          where: { venueId: input.venueId, creditPaymentId: input.paymentId },
          select: { originPaymentId: true },
        })
      )?.originPaymentId ?? null)
    : null

  let result: RefundTransactionResult | { replayResult: IssueRefundResult }
  try {
    result = await withDeadlockRetry(
      async tx => await devolverUnCobroEnTx(tx, input, { hasItems, requestHash, originalOrder, raizPrevista, existingAttempt }),
      { etiqueta: 'issueRefund', ...ORDER_LOCK_WAIT_BUDGET },
    )
  } catch (error) {
    if (input.idempotencyKey && (error as { code?: string })?.code === 'P2002') {
      const winner = await existingAttempt(prisma)
      if (winner) return winner
    }
    if (error instanceof ConflictError && error.code === 'REFUND_AUTHORITY_UNAVAILABLE') {
      const reassignmentWasRecorded = await refundAuthorityReassignmentWasRecorded(prisma, {
        venueId: input.venueId,
        orderId: originalOrder.orderId,
        sourceOrderUpdatedAt: originalOrder.order?.updatedAt ?? null,
      })
      if (reassignmentWasRecorded) {
        await recordRefundAuthorityReconciliation(prisma, {
          venueId: input.venueId,
          paymentId: input.paymentId,
          expectedOrderId: originalOrder.orderId,
          staffId: input.staffId ?? null,
          channel: 'issueRefund',
        })
        throw new ConflictError(
          'El cobro cambió mientras iniciaba el reembolso. Verifica su asignación antes de continuar.',
          'REFUND_AUTHORITY_CHANGED',
        )
      }
    }
    throw error
  }

  if ('replayResult' in result) return result.replayResult
  return trasDevolverUnCobro(input, result)
}

/**
 * C2 · OF-2 (M2): tope de devoluciones que se leen de UN cobro. Un cobro real tiene un puñado; si se llena, se avisa en el log.
 */
export const TOPE_DEVOLUCIONES_POR_COBRO = 500

/**
 * Return the set of REFUND payments that reference a given original payment.
 */
export async function listRefundsForPayment(venueId: string, originalPaymentId: string) {
  // C2 · OF-2 (M2): el filtro por `processorData.originalPaymentId` va en SQL (ruta JSON), con tope. Antes se leían TODAS las devoluciones
  // del negocio, con su JSON, y se filtraba aquí; lo llama el detalle de cobro del POS en cada apertura.
  const refunds = await prisma.payment.findMany({
    where: {
      venueId,
      type: PaymentType.REFUND,
      processorData: { path: ['originalPaymentId'], equals: originalPaymentId },
    },
    orderBy: { createdAt: 'desc' },
    take: TOPE_DEVOLUCIONES_POR_COBRO,
    select: {
      id: true,
      amount: true,
      tipAmount: true,
      status: true,
      method: true,
      createdAt: true,
      processedBy: { select: { firstName: true, lastName: true } },
      processorData: true,
    },
  })

  if (refunds.length === TOPE_DEVOLUCIONES_POR_COBRO) {
    logger.warn('[REFUND.DASHBOARD] listRefundsForPayment llegó al tope de devoluciones de un cobro', {
      venueId,
      originalPaymentId,
      tope: TOPE_DEVOLUCIONES_POR_COBRO,
    })
  }

  // Since 2026-04-19 refunds split the refund across Payment.amount (sale) and
  // Payment.tipAmount (tip). Consumers built before that split only read `amount`
  // and would under-report the total refund by the tip portion. Return `amount`
  // as the NEGATIVE TOTAL so those consumers keep working, and expose the
  // split in separate fields for anyone that cares.
  return refunds.map(r => {
    const sale = Number(r.amount)
    const tip = Number(r.tipAmount ?? 0)
    const total = sale + tip // both are negative for refunds
    return {
      id: r.id,
      amount: total,
      saleAmount: sale,
      tipAmount: tip,
      status: r.status,
      method: r.method,
      createdAt: r.createdAt,
      processedBy: r.processedBy,
      processorData: r.processorData,
    }
  })
}
