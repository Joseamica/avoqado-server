// src/services/online-ordering/card/refund.service.ts
/**
 * Fase 2 (T10) — devolver a la tarjeta un pedido en línea cobrado, desde el panel. Cada devolución es una fila
 * (`OnlineOrderCardRefund`) cuyos estados sólo avanzan, con CAS sobre el estado leído:
 *
 *   REQUESTED ─► SENDING ─► PENDING ─► SUCCEEDED ─► RECORDED ─► REVERSED ─► RESOLVED
 *                   │          │
 *                   └──────────┴─► FAILED | CANCELED      (sólo con evidencia de Stripe)
 *
 * Stripe es la fuente de verdad: se le pregunta, nunca se adivina (un aviso sólo dispara una relectura). El renglón REFUND del libro
 * nace sólo con `succeeded`, por `issueRefund` (llave `oocr_<id>`, para conservar sus efectos), y nunca se edita. Un fallo tardío
 * (`RECORDED` → Stripe dice failed/canceled) se anota en `OnlineOrderCardRefundReversal` (sólo agregar) y el negocio lo resuelve
 * pagándole al cliente por otro medio (`resolveReversedCardRefund`). `advanceCardRefund` es el ÚNICO paso que habla con Stripe y
 * nunca corre con una transacción abierta (r4 #5). Siempre la cuenta Stripe de la foto del cargo (`chargeMerchant`).
 *
 * D661 (Task 5) — en «Nadie» (`requiresAcceptance === false`) se devuelve el 100 % o nada (`FULL_REFUND_ONLY`): bajo el candado de la
 * orden, ANTES de hablar con Stripe, la devolución reserva el pedido por entregar (`refundRequestedAt`: ya no se entrega, no lo marca
 * el cierre del día, no se arma comanda ni se reclama papel ni se marca «Listo»). Anotada, el pedido se cierra «Devuelto»
 * (`cerrarComoDevueltoEnTx`); si el proceso muere antes, el barrido de cierres lo hace. Si Stripe no devuelve, el desenlace y el retiro
 * de la reserva de ESE intento van en una sola transacción y la cocina retoma. «Mi equipo» sigue igual: parciales, sin reserva ni cierre.
 *
 * D661 (Task 6) — el otro destino: el 100 % como saldo a favor en el negocio (`devolverASaldoAFavor`). Nada va a Stripe y todo va en
 * UNA transacción (reserva, fila `RESOLVED` a saldo, renglón REFUND con su abono, efectos y cierre «Devuelto»). Antes de devolver un
 * pedido «Nadie» a cualquiera de los dos destinos se lee el cargo en Stripe: una devolución hecha por fuera de Avoqado lo frena (409
 * `EXTERNAL_REFUND_DETECTED`, Ruling 28) y, si Stripe no contesta, no se devuelve a ciegas (503).
 */
import {
  OnlineOrderCardRefundStatus as R,
  OnlineOrderChargeStatus,
  OnlineOrderPaymentMode,
  OnlineOrderStatus,
  PaymentSource,
  PaymentType,
  Prisma,
  type OnlineOrderCardRefund,
  type OnlineOrderCharge,
} from '@prisma/client'
import logger from '@/config/logger'
import AppError, { BadRequestError, ConflictError, NotFoundError, ServiceUnavailableError } from '@/errors/AppError'
import prisma from '@/utils/prismaClient'
import { operationHash } from '@/utils/operationHash'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { logAction } from '@/services/dashboard/activity-log.service'
import { sendVenueNotification } from '@/services/dashboard/notification.dashboard.service'
import {
  bloquearCobroParaReembolso,
  issueRefund,
  writeRefundInTx,
  type CobroBloqueado,
  type IssueRefundInput,
  type RefundReason,
} from '@/services/dashboard/refund.dashboard.service'
import { abonarSaldoAFavorEnTx } from '@/services/giftCards/giftCardLedger'
import { GiftCardError } from '@/services/giftCards/giftCardErrors'
import { abrirCasos } from '@/services/moneyCases/abrirCasos'
import { casoCerrado } from '@/services/payments/reclamoDeVenta'
import { EL_CLIENTE_RECLAMO, errorPermanenteDelIntento } from '@/services/payments/errorPermanenteDeStripe'
import { getProvider } from '@/services/payments/provider-registry'
import { fromStripeAmount, toStripeAmount } from '@/services/payments/providers/money'
import type {
  ChargeRefunds,
  ProviderRequestLimits,
  RefundState,
  VerifiedWebhookEvent,
} from '@/services/payments/providers/provider.interface'
import { cajaAbiertaBloqueadaEnTx, postPayOutInTx, sinCajaParaDevolver } from '@/services/shared/cashDrawerPosting'
import { sesionAbiertaDeLaCaja } from '@/services/shared/cajaDelAparato'
import { cajaDelCobroDeLaPeticion } from '@/services/shared/cajaDelCobro'
import { ajustarRepartoAComponentesRestantes, centavosDevueltosDeclarados } from '@/services/shared/devueltoDeUnCobro'
import { ORDER_LOCK_WAIT_BUDGET, lockExistingOrderForPayment } from '@/services/shared/paymentShiftClaim'
import { tomarCandadoPrimerSobreSiHaceFaltaEnTx } from '@/services/storeCredit/primerSobreLock'
import { prepararMediosDeSaldoAFavor, resolveStoreCreditTenderInTx, storeCreditAvailable } from '@/services/storeCredit/storeCreditTender'
import { enqueueRefundPaymentEffectsInTx } from '@/services/tpv/paymentEffects.service'
import { reverseStampForOrder } from '@/services/wallet/stampLedger.service'
import {
  CARD_REFUND_KEY_PATTERN,
  CARD_REFUND_REASONS,
  MAX_CART_LINES,
  PRINT_CLAIM_TTL_MS,
  tienePreparables,
  type EfectoDeDevolucion,
} from '../constants'
import { comandaAdmitida } from '../printClaim.service'
import { emitOnlineOrderUpdated } from '../traySocket'
import { marcaDelCorte } from './guards'
import type { CardDraftRequest } from './draft.service'
import {
  DEVOLUCION_ANOTADA,
  EFECTO_SELECT,
  ENTREGABLE,
  EN_ESPERA,
  EN_ESPERA_WHERE,
  YA_ENTREGADO,
  cerrarComoDevueltoEnTx,
  creditoAlDevolver,
  efectoDeDevolucion,
  quedaDevuelto,
  regresarPaqueteAntesDeDevolverEnTx,
} from './devuelto'
import { leerCargoDeLiga, porFueraSegunStripe } from './leerPorFuera'
import { chargeMerchant, isForeignStripeEvent } from './merchant'
import { devueltoPorFueraCents } from './porFuera'

export { hayDevolucionPorFuera } from './porFuera'

/** Sin renglón del libro todavía: su monto sigue reservado y bloquea otra devolución del mismo cargo. */
const NO_LEDGER_YET: R[] = [R.REQUESTED, R.SENDING, R.PENDING, R.SUCCEEDED]
/** Lo que el recorrido vuelve a mirar. */
export const SWEPT_CARD_REFUND_STATUSES: R[] = [...NO_LEDGER_YET, R.RECORDED]
/** Ya con renglón: su comisión devuelta ya la contó Stripe. */
const WITH_LEDGER: R[] = DEVOLUCION_ANOTADA

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const FAST_WINDOW_MS = 15 * MIN
/** Stripe: el fallo de una devolución puede llegar hasta 30 días después. */
const LATE_CHECKS_MS = [HOUR, DAY, 3 * DAY, 7 * DAY, 30 * DAY]
/** «Ya no se revisa»: fuera de toda pasada del recorrido. */
export const NEVER_AGAIN = new Date('9999-12-31T00:00:00.000Z')
const PAYOUT_REASON = 'Reembolso de pedido en línea (falló la tarjeta)'
const PAYOUT_REASON_LIGA = 'Reembolso de liga de pago (falló la tarjeta)'

/** `SENDING`/`PENDING`: cada minuto los primeros 15, luego cada 15. */
const nextPendingCheck = (createdAt: Date, now: Date) =>
  new Date(now.getTime() + (now.getTime() - createdAt.getTime() < FAST_WINDOW_MS ? MIN : FAST_WINDOW_MS))
/** `RECORDED`: a 1 h, 1 día, 3, 7 y 30 días desde que quedó anotada (fix r1 M3); luego nunca. */
const nextLateCheck = (recordedAt: Date, now: Date) => {
  const due = LATE_CHECKS_MS.map(ms => recordedAt.getTime() + ms).find(t => t > now.getTime())
  return due === undefined ? NEVER_AGAIN : new Date(due)
}
/** Desde cuándo cuenta la revisión tardía: el renglón del libro (filas viejas sin la marca: su creación). */
const ledgerBase = (row: Row) => row.recordedAt ?? row.createdAt
/** Margen tras los 30 días durante el que un error todavía se reintenta (después, la fila se deja). */
const LATE_GRACE_MS = DAY
/** Un SENDING que Stripe confirma que no tiene se re-envía con la MISMA clave si su último envío pasó de esto (ruling r1). */
const RESEND_AFTER_MS = 5 * MIN

/** Cuándo se vuelve a mirar una fila tras un error: nunca más tarde que su calendario ni que 15 min (fix r1 M3). */
function nextCheckAfterError(row: Row, now: Date): Date {
  if (!WITH_LEDGER.includes(row.status)) return nextPendingCheck(row.createdAt, now)
  if (now.getTime() >= ledgerBase(row).getTime() + LATE_CHECKS_MS[LATE_CHECKS_MS.length - 1] + LATE_GRACE_MS) return NEVER_AGAIN
  const soon = new Date(now.getTime() + FAST_WINDOW_MS)
  if (row.status !== R.RECORDED) return soon // REVERSED/RESOLVED: sólo queda el sello
  const late = nextLateCheck(ledgerBase(row), now)
  return late < soon ? late : soon
}
export const pesos = (cents: number) => fromStripeAmount(cents).toFixed(2)
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 500)
/**
 * Stripe contestó «no» a la solicitud: la devolución NO existe (evidencia, no silencio). Sólo un 400/404: un 409
 * (`idempotency_key_in_use` tras los reintentos del SDK) dice «hay otra con esta clave en vuelo», no «no existe» (fix r1 M1).
 */
const stripeRejected = (error: unknown) => {
  const e = error as { type?: string; statusCode?: number } | null
  return e?.type === 'StripeInvalidRequestError' && (e.statusCode === 400 || e.statusCode === 404)
}

/** hz:866db0a4:D5: lo que quien reembolsó una liga escogió además del importe; se anota igual cuando Stripe confirma. */
export type DetalleDeLiga = Pick<IssueRefundInput, 'items' | 'restockItemIds' | 'tipRefundCents'>

type Row = OnlineOrderCardRefund
/** `enLaPeticion`: quien lo pidió está esperando la respuesta y lee ahí mismo si no salió; si no, se le avisa al negocio. */
type Cur = { row: Row; alerted: boolean; enLaPeticion?: boolean }

const load = (id: string) => prisma.onlineOrderCardRefund.findUnique({ where: { id } })

/**
 * hz:866db0a4:D5: las filas del MISMO cobro: el cargo de un pedido o el cobro de una liga. Nunca se filtra con `chargeId` suelto: en una
 * liga es null y juntaría las de todas.
 */
const delMismoCobro = (row: Pick<Row, 'id' | 'chargeId' | 'paymentId'>): { chargeId: string } | { paymentId: string } => {
  if (row.paymentId) return { paymentId: row.paymentId }
  if (row.chargeId) return { chargeId: row.chargeId }
  throw new Error(`devolución ${row.id} sin cargo ni cobro`)
}

type CobroOriginal = { id: string; feeAmount: Prisma.Decimal }

/**
 * De quién es la fila: su orden, su PaymentIntent, la cuenta de Stripe que cobró (la foto del cargo, o la de la fila en una liga), si el
 * pedido es de «Nadie» (D661) y su cobro en el libro. El de una liga se busca por su id: una de monto se guarda `FAST`, no `REGULAR`.
 */
async function chargeOf(row: Row) {
  if (row.paymentId) {
    const pago = await prisma.payment.findUnique({
      where: { id: row.paymentId },
      select: { id: true, orderId: true, processorId: true, ecommerceMerchantId: true, feeAmount: true },
    })
    if (!pago?.orderId || !pago.processorId) throw new Error(`cobro ${row.paymentId} sin orden o sin PaymentIntent`)
    return {
      orderId: pago.orderId,
      nadie: false,
      paymentIntentId: pago.processorId,
      merchant: chargeMerchant({ ecommerceMerchantId: pago.ecommerceMerchantId ?? '', merchantSnapshot: row.merchantSnapshot }),
      cobro: async (): Promise<CobroOriginal | null> => pago,
    }
  }
  const charge = await prisma.onlineOrderCharge.findUnique({
    where: { id: row.chargeId! },
    include: { onlineOrder: { select: { orderId: true, requiresAcceptance: true } } },
  })
  if (!charge?.onlineOrder || !charge.paymentIntentId) throw new Error(`cargo ${row.chargeId} sin pedido o sin PaymentIntent`)
  const { orderId, requiresAcceptance } = charge.onlineOrder
  const { paymentIntentId } = charge
  return {
    orderId,
    nadie: requiresAcceptance === false,
    paymentIntentId,
    merchant: chargeMerchant(charge),
    cobro: (): Promise<CobroOriginal | null> =>
      prisma.payment.findFirst({
        where: { venueId: row.venueId, orderId, processorId: paymentIntentId, type: PaymentType.REGULAR },
        select: { id: true, feeAmount: true },
      }),
  }
}

/**
 * CAS al estado siguiente. Relee la fila; `true` si ESTE llamador ganó el CAS. Los desenlaces sin renglón (`FAILED`/`CANCELED`) van
 * por `terminarSinDevolver` (con `now`: la hora en que la cocina retoma).
 */
async function moveTo(
  cur: Cur,
  to: R,
  data: Prisma.OnlineOrderCardRefundUpdateManyMutationInput = {},
  now: Date = new Date(),
): Promise<boolean> {
  if (to === R.FAILED || to === R.CANCELED) return terminarSinDevolver(cur, to, data, now)
  const from = cur.row.status
  const won = await prisma.onlineOrderCardRefund.updateMany({ where: { id: cur.row.id, status: from }, data: { ...data, status: to } })
  cur.row = (await load(cur.row.id))!
  return won.count === 1
}

/**
 * Stripe no devolvió (`FAILED`/`CANCELED`, sólo con su evidencia). D661 (Task 5, r5 #4): el desenlace y, en «Nadie», el retiro de la
 * reserva de ESTE intento van bajo el candado de la orden y en la MISMA transacción: si el proceso muere después, el pedido no se queda
 * «Devolviendo…» para siempre. Con la reserva retirada vuelve a ser entregable y la cocina retoma. Fuera de la transacción: bitácora y,
 * si había reserva, aviso al negocio. Una liga (hz:866db0a4:D5) avisa siempre que el fallo no salga en la misma petición.
 */
async function terminarSinDevolver(
  cur: Cur,
  to: R,
  data: Prisma.OnlineOrderCardRefundUpdateManyMutationInput,
  now: Date,
): Promise<boolean> {
  const { orderId } = await chargeOf(cur.row)
  const row = cur.row
  const out = await prisma.$transaction(async tx => {
    if (!(await lockExistingOrderForPayment(tx, { venueId: row.venueId, orderId }))) {
      throw new Error(`la orden ${orderId} ya no es de este negocio`)
    }
    const cas = await tx.onlineOrderCardRefund.updateMany({ where: { id: row.id, status: row.status }, data: { ...data, status: to } })
    if (cas.count !== 1) return { won: false as const }
    if (row.alertedAt) await cerrarCasoAtorado(tx, row, now, 'Stripe confirmó que ese reembolso no salió; el negocio ya fue avisado.')
    // Una liga no aparta ningún pedido por entregar.
    const retirada = row.chargeId
      ? await retirarReservaEnTx(tx, { venueId: row.venueId, orderId, chargeId: row.chargeId, cardRefundId: row.id, now })
      : null
    return { won: true as const, retirada }
  }, ORDER_LOCK_WAIT_BUDGET)
  cur.row = (await load(row.id))!
  if (!out.won) return false
  logger.warn('⚠️ [OnlineOrderCardRefund] Stripe no devolvió: ningún renglón', { cardRefundId: row.id, status: to })
  void logAction({
    staffId: row.staffId,
    venueId: row.venueId,
    action: 'ONLINE_ORDER_CARD_REFUND_FAILED',
    entity: 'OnlineOrderCardRefund',
    entityId: row.id,
    data: {
      status: to,
      amount: pesos(row.amountCents),
      stripeRefundId: data.stripeRefundId ?? row.stripeRefundId,
      why: data.lastError,
      ...(out.retirada ? { reservaRetirada: true } : {}),
    },
  })
  if (out.retirada) {
    emitOnlineOrderUpdated({
      venueId: row.venueId,
      orderId,
      orderNumber: out.retirada.orderNumber,
      onlineStatus: out.retirada.status,
      now,
    })
    avisarAlNegocio(
      row,
      'No se pudo reembolsar un pedido a la tarjeta',
      `El banco no aceptó el reembolso de $${pesos(row.amountCents)} del pedido ${out.retirada.orderNumber}: no se devolvió nada. El pedido ${comoQueda(out.retirada)}, devuélvelo otra vez.`,
      orderId,
    )
  }
  if (row.paymentId && !cur.enLaPeticion) {
    avisarAlNegocio(
      row,
      'No salió un reembolso a la tarjeta',
      data.lastError === YA_HECHO_EN_STRIPE
        ? `Ese cobro ya tiene un reembolso hecho directo en tu Stripe: para no devolverlo dos veces, estos $${pesos(row.amountCents)} no se mandaron. Abre el pago y anota ahí el que hiciste; no le regreses el dinero otra vez.`
        : data.lastError === EL_CLIENTE_RECLAMO
          ? `El cliente reclamó este cobro a su banco y Stripe detuvo el reembolso de $${pesos(row.amountCents)}: no se movió dinero ni se anotó nada. No se lo des por otro lado, le podría llegar dos veces: contesta el reclamo en tu Stripe.`
          : to === 'FAILED' && cur.row.stripeRefundId
            ? `Stripe no pudo regresar $${pesos(row.amountCents)} a la tarjeta del cliente y ya no deja mandar otro a esa tarjeta: no se movió dinero ni se anotó nada. Devuélveselo de otra forma y anótalo en el pago.`
            : `Stripe no pudo regresar $${pesos(row.amountCents)} a la tarjeta del cliente: no se movió dinero ni se anotó nada. Abre el pago para intentarlo otra vez o devolverlo de otra forma.`,
      orderId,
    )
  }
  return true
}

/** `lastError` de una liga que no se re-envió porque el negocio ya la había reembolsado en su Stripe. */
const YA_HECHO_EN_STRIPE = 'reembolsado directo en Stripe mientras no llegaba'

/** Campana al dueño y a los gerentes, sin esperarla y sin tumbar nada si falla. Con enlace al pago (una liga) o al pedido. */
function avisarAlNegocio(row: Row, title: string, message: string, orderId?: string): void {
  void sendVenueNotification(
    row.venueId,
    {
      type: 'PAYMENT_FAILED',
      title,
      message,
      entityType: 'OnlineOrderCardRefund',
      entityId: row.id,
      priority: 'HIGH',
      metadata: { orderId, cardRefundId: row.id },
      ...(row.paymentId
        ? { actionUrl: `payments/${row.paymentId}`, actionLabel: 'Ver pago' }
        : orderId
          ? { actionUrl: `orders/${orderId}`, actionLabel: 'Ver pedido' }
          : {}),
    },
    ['OWNER', 'ADMIN', 'MANAGER'],
  ).catch(error => logger.error('[OnlineOrderCardRefund] no se pudo avisar al negocio', { cardRefundId: row.id, error: errorText(error) }))
}

type Retirada = { orderNumber: string; status: OnlineOrderStatus; arrivedAt: Date | null; efecto: EfectoDeDevolucion | null }

/** Cómo queda el pedido si el banco no aceptó devolverlo. D661 (B3): un «No lo recogió» reservado por el papel sigue cerrado. */
function comoQueda(r: Retirada): string {
  if (r.efecto === 'EN_ESPERA') return 'sigue esperando a que llegue; si el cliente no lo quiere'
  if (r.efecto === 'SIN_LLEGADA') return 'sigue como «Pagado · sin llegada registrada»; si el cliente lo reclama'
  if (r.efecto === 'POR_ENTREGAR') return 'vuelve a «Por entregar»; si el cliente no lo quiere'
  return `sigue como «${marcaDelCorte(r)}»; si el cliente lo reclama`
}

/**
 * En la transacción del desenlace: quita la reserva si es de ESTE intento (una sola devolución en curso por cargo: si otra del cargo
 * sigue viva o ya quedó anotada, la reserva no es suya). Vuelve a dejar escrita la marca de cocina (`kitchenPendingAt`): mientras la
 * reserva vivió no se armó comanda nueva y el barrido de cocina pudo rendirse (r6 #3); el armado sólo agrega lo que falte.
 * D661 (B3): la reserva de un «No lo recogió» (la puso el papel) también se quita: vuelve a pedir su comanda si sigue en su ventana.
 * Su cocina no se rearma: nadie lo va a recoger. hz:be9ff982:D1: ni la de quien todavía no llega, que vuelve a esperar.
 */
async function retirarReservaEnTx(
  tx: Prisma.TransactionClient,
  i: { venueId: string; orderId: string; chargeId: string; cardRefundId: string; now: Date },
): Promise<Retirada | null> {
  const pedido = await tx.onlineOrder.findFirst({
    where: { orderId: i.orderId, venueId: i.venueId },
    select: {
      ...EFECTO_SELECT,
      id: true,
      refundRequestedAt: true,
      arrivedAt: true,
      order: { select: { orderNumber: true } },
    },
  })
  if (pedido?.requiresAcceptance !== false || !pedido.refundRequestedAt) return null
  const otra = await tx.onlineOrderCardRefund.findFirst({
    where: { chargeId: i.chargeId, id: { not: i.cardRefundId }, status: { in: [...NO_LEDGER_YET, ...WITH_LEDGER] } },
    select: { id: true },
  })
  if (otra) return null
  const retirada = await tx.onlineOrder.updateMany({
    where: {
      id: pedido.id,
      orderId: i.orderId,
      venueId: i.venueId,
      requiresAcceptance: false,
      ...(EN_ESPERA.includes(pedido.status) ? EN_ESPERA_WHERE : { status: { in: [...ENTREGABLE, ...YA_ENTREGADO] } }),
      refundRequestedAt: { not: null },
      refundedAt: null,
    },
    data: { refundRequestedAt: null },
  })
  if (retirada.count !== 1) return null
  if (ENTREGABLE.includes(pedido.status)) {
    await tx.order.updateMany({ where: { id: i.orderId, venueId: i.venueId }, data: { kitchenPendingAt: i.now } })
  }
  // `arrivedAt` sin excluir los de salida (ahí es otra hora): éstos se pagan en caja y nunca llegan a una devolución a la tarjeta.
  return {
    orderNumber: pedido.order.orderNumber,
    status: pedido.status,
    arrivedAt: pedido.arrivedAt,
    efecto: efectoDeDevolucion(pedido, i.now),
  }
}

/**
 * El cierre «Devuelto» en su propia transacción (con el presupuesto del candado de la orden; se repite si se traba, porque puede regresar el
 * crédito de un paquete) y, ya confirmado, el aviso a la bandeja.
 * `true` si ESTA llamada lo cerró. Lo usan la devolución al anotarse y el barrido de cierres.
 */
export async function cerrarComoDevuelto(i: { venueId: string; orderId: string; now: Date; staffId: string | null }): Promise<boolean> {
  const cierre = await withDeadlockRetry(tx => cerrarComoDevueltoEnTx(tx, i), {
    etiqueta: 'cerrarComoDevuelto',
    ...ORDER_LOCK_WAIT_BUDGET,
  })
  if (!cierre.cerrado) return false
  emitOnlineOrderUpdated({
    venueId: i.venueId,
    orderId: i.orderId,
    orderNumber: cierre.orderNumber,
    onlineStatus: OnlineOrderStatus.COMPLETED,
    now: i.now,
  })
  return true
}

/** La fila no cambió de estado: se mueve su próxima revisión (así una que no cambia no tapa a las de atrás). */
async function touch(cur: Cur, nextCheckAt: Date): Promise<void> {
  await prisma.onlineOrderCardRefund.updateMany({ where: { id: cur.row.id, status: cur.row.status }, data: { nextCheckAt } })
  cur.row = { ...cur.row, nextCheckAt }
}

const llaveDelAtorado = (row: Row) => `oocr:STUCK:${row.id}`

/** Se destrabó solo: su caso ya no necesita a nadie. El que ya cerró una persona se queda como ella lo dejó. */
const cerrarCasoAtorado = (db: Prisma.TransactionClient, row: Row, now: Date, resolution: string) =>
  db.moneyAnomaly.updateMany({
    where: { category: 'PAYMENT_LINK_CARD_REFUND_STUCK', stripeEventId: llaveDelAtorado(row), resolvedAt: null },
    data: casoCerrado(now, resolution),
  })

/**
 * 🚨 una sola vez: un envío sin id o un `succeeded` sin renglón de más de 15 min necesita a una persona. Su monto sigue reservado.
 * hz:866db0a4:D5: en una liga abre además un caso de dinero y avisa al negocio, también si va en camino y el `error` de Stripe es
 * definitivo (la cuenta se desconectó). Un `pending` sin ese error sólo espera a que a la cuenta le entre saldo; y el primer tropiezo al
 * anotar uno que Stripe apenas completó no cuenta (`primerTropiezo`): casi siempre se anota al siguiente.
 */
async function maybeAlertStuck(cur: Cur, now: Date, why: string, error?: unknown, primerTropiezo = false): Promise<void> {
  const { row } = cur
  if (primerTropiezo && row.paymentId && row.status === R.SUCCEEDED) return
  const sinRemedio = !!row.paymentId && row.status === R.PENDING && errorPermanenteDelIntento(error)
  if (row.status !== R.SENDING && row.status !== R.SUCCEEDED && !sinRemedio) return
  if (row.alertedAt || now.getTime() - row.createdAt.getTime() < FAST_WINDOW_MS) return
  const amount = pesos(row.amountCents)
  const won = await prisma.$transaction(async tx => {
    const cas = await tx.onlineOrderCardRefund.updateMany({
      where: { id: row.id, status: row.status, alertedAt: null },
      data: { alertedAt: now },
    })
    if (cas.count !== 1) return false
    if (row.paymentId)
      await abrirCasos(tx, [
        {
          category: 'PAYMENT_LINK_CARD_REFUND_STUCK',
          key: llaveDelAtorado(row),
          venueId: row.venueId,
          amount,
          expectedState: { paymentId: row.paymentId, cardRefundId: row.id },
          observedState: { status: row.status, stripeRefundId: row.stripeRefundId, amount, error: why },
        },
      ])
    return true
  })
  if (!won) return
  cur.row = { ...cur.row, alertedAt: now }
  cur.alerted = true
  logger.error('🚨 [OnlineOrderCardRefund] devolución atorada: necesita a una persona', {
    cardRefundId: row.id,
    venueId: row.venueId,
    status: row.status,
    why,
  })
  await logAction({
    staffId: row.staffId,
    venueId: row.venueId,
    action: 'ONLINE_ORDER_CARD_REFUND_STUCK',
    entity: 'OnlineOrderCardRefund',
    entityId: row.id,
    data: { status: row.status, why, amount, stripeRefundId: row.stripeRefundId },
  })
  if (!row.paymentId) return
  avisarAlNegocio(
    row,
    'Un reembolso a la tarjeta necesita revisión',
    row.status === R.SUCCEEDED
      ? `Stripe ya regresó $${amount} a la tarjeta del cliente, pero no pudimos anotarlo en la venta. No se lo des por otro lado: Avoqado ya lo está revisando.`
      : row.status === R.SENDING
        ? `Todavía no sabemos si salió el reembolso de $${amount} a la tarjeta del cliente. No se lo des por otro lado: Avoqado lo sigue intentando y le podría llegar dos veces. En el pago verás en qué queda.`
        : `No pudimos confirmar con Stripe el reembolso de $${amount} a la tarjeta del cliente. Búscalo en tu Stripe antes de dárselo por otro lado: le podría llegar dos veces.`,
  )
}

const STATUS_OF: Record<RefundState['status'], R> = {
  PENDING: R.PENDING,
  SUCCEEDED: R.SUCCEEDED,
  FAILED: R.FAILED,
  CANCELED: R.CANCELED,
}
/** Tras saber el estado de Stripe: `succeeded` sigue de inmediato; `pending` espera; los fallos terminan. */
const afterStripe = (to: R, row: Row, now: Date) => ({ nextCheckAt: to === R.PENDING ? nextPendingCheck(row.createdAt, now) : now })

/**
 * `REQUESTED` → `SENDING` (sólo quien gana el CAS llama a Stripe) → lo que Stripe conteste. hz:866db0a4:D5: si el proceso murió antes de
 * mandar la de una liga, el negocio la pudo hacer en su Stripe mientras tanto: pasado ese rato va por `findSent`, con su misma revisión.
 */
async function send(cur: Cur, now: Date, limites?: ProviderRequestLimits): Promise<void> {
  const tarde = !!cur.row.paymentId && now.getTime() - cur.row.createdAt.getTime() > RESEND_AFTER_MS
  const data = { status: R.SENDING, nextCheckAt: nextPendingCheck(cur.row.createdAt, now), lastSentAt: tarde ? null : now }
  const won = await prisma.onlineOrderCardRefund.updateMany({ where: { id: cur.row.id, status: R.REQUESTED }, data })
  if (won.count !== 1) {
    cur.row = (await load(cur.row.id))!
    return
  }
  cur.row = { ...cur.row, ...data }
  await (tarde ? findSent : callStripeRefund)(cur, now, limites)
}

/**
 * El envío a Stripe de una fila ya `SENDING`, con la MISMA clave siempre (Stripe repite o crea exactamente una). D661 (ronda 2 de
 * codex-r3, Ruling 73): con `limites` (el recorrido), su plazo duro: si se cumple, la fila sigue `SENDING` y se busca/reenvía igual.
 */
async function callStripeRefund(cur: Cur, now: Date, limites?: ProviderRequestLimits): Promise<void> {
  const { orderId, paymentIntentId, merchant, cobro: elCobro } = await chargeOf(cur.row)
  // Codex r3 #3: un cobro hecho a mano en Stripe no trae comisión de la plataforma; no se pide devolver una que no existe.
  const cobro = await elCobro()
  const params = {
    paymentIntentId,
    amount: cur.row.amountCents,
    refundApplicationFee: !cobro?.feeAmount || new Prisma.Decimal(cobro.feeAmount).gt(0),
    idempotencyKey: `online-order:${orderId}:refund:${cur.row.id}`,
    metadata: { type: 'online_order_refund', cardRefundId: cur.row.id, orderId, venueId: cur.row.venueId },
  }
  const provider = getProvider(merchant)
  let result
  try {
    result = await (limites ? provider.refund(merchant, params, limites) : provider.refund(merchant, params))
  } catch (error) {
    // Stripe rechazó la solicitud (p. ej. un cobro en disputa): la devolución no existe; nada se movió.
    if (stripeRejected(error)) {
      await moveTo(cur, R.FAILED, { lastError: errorText(error) }, now)
      return
    }
    throw error // respuesta perdida: queda SENDING (desconocido) y se busca por metadata
  }
  const to = STATUS_OF[result.status]
  await moveTo(cur, to, { stripeRefundId: result.refundId, lastError: null, ...afterStripe(to, cur.row, now) }, now)
}

/** `SENDING` sin id = desconocido: se busca en Stripe por `metadata.cardRefundId`; si no aparece, sigue SENDING (nunca FAILED por tiempo). */
async function findSent(cur: Cur, now: Date, limites?: ProviderRequestLimits): Promise<void> {
  const { paymentIntentId, merchant } = await chargeOf(cur.row)
  const provider = getProvider(merchant)
  const refunds = await (limites
    ? provider.listRefunds(merchant, paymentIntentId, limites)
    : provider.listRefunds(merchant, paymentIntentId))
  const found = refunds.find(r => r.metadata?.cardRefundId === cur.row.id)
  if (found) {
    const to = STATUS_OF[found.status]
    await moveTo(cur, to, { stripeRefundId: found.refundId, lastError: null, ...afterStripe(to, cur.row, now) }, now)
    return
  }
  // Ruling r1: Stripe confirmó (todas las páginas) que no la tiene y el último envío ya tiene más de 5 min → se re-envía con la
  // MISMA clave. El CAS sobre `lastSentAt` deja un solo re-envío por pasada aunque dos ejecutores lleguen a la vez.
  const lastSent = cur.row.lastSentAt ?? cur.row.createdAt
  if (now.getTime() - lastSent.getTime() > RESEND_AFTER_MS) {
    // hz:866db0a4:D5: una liga la pudo reembolsar el negocio en su Stripe mientras la nuestra no llegaba: mandarla ahora la devolvería dos
    // veces. Se termina sin mover dinero y se avisa que falta anotar aquélla.
    if (cur.row.paymentId) {
      const pago = await prisma.payment.findUniqueOrThrow({
        where: { id: cur.row.paymentId },
        select: { id: true, processorData: true },
      })
      const { sinAnotarCents } = await porFueraSegunStripe(pago, { amountRefundedCents: 0, refunds })
      if (sinAnotarCents > 0) {
        await moveTo(cur, R.FAILED, { lastError: YA_HECHO_EN_STRIPE }, now)
        return
      }
    }
    const won = await prisma.onlineOrderCardRefund.updateMany({
      where: { id: cur.row.id, status: R.SENDING, stripeRefundId: null, lastSentAt: cur.row.lastSentAt },
      data: { lastSentAt: now, nextCheckAt: nextPendingCheck(cur.row.createdAt, now) },
    })
    if (won.count === 1) {
      cur.row = { ...cur.row, lastSentAt: now, nextCheckAt: nextPendingCheck(cur.row.createdAt, now) }
      logger.warn('⚠️ [OnlineOrderCardRefund] Stripe no tiene la devolución: se re-envía con la misma clave', { cardRefundId: cur.row.id })
      await callStripeRefund(cur, now, limites)
      if (cur.row.status === R.SENDING) await maybeAlertStuck(cur, now, 'SENDING_RESENT')
      return
    }
    cur.row = (await load(cur.row.id))!
    return
  }
  await touch(cur, nextPendingCheck(cur.row.createdAt, now))
  await maybeAlertStuck(cur, now, 'SENDING_NOT_FOUND_IN_STRIPE')
}

/** `PENDING` → lo que diga Stripe. */
async function poll(cur: Cur, now: Date, limites?: ProviderRequestLimits): Promise<void> {
  const { merchant } = await chargeOf(cur.row)
  const provider = getProvider(merchant)
  const state = await (limites
    ? provider.getRefund(merchant, cur.row.stripeRefundId!, limites)
    : provider.getRefund(merchant, cur.row.stripeRefundId!))
  if (state.status === 'PENDING') return touch(cur, nextPendingCheck(cur.row.createdAt, now))
  const to = STATUS_OF[state.status]
  await moveTo(cur, to, { lastError: state.failureReason, ...afterStripe(to, cur.row, now) }, now)
}

/**
 * `SUCCEEDED` → el renglón del libro. La comisión devuelta se LEE de Stripe (no documenta el redondeo; r4 #3) y se guarda antes de
 * escribir: con una sola devolución activa por cargo, el total devuelto menos lo ya guardado es exactamente la de ésta. Luego
 * `issueRefund` (el envoltorio completo: sello, comisiones y referidos encolados; r5 #3) con la llave `oocr_<id>`: si el proceso
 * muere antes del CAS, la siguiente pasada recupera el MISMO renglón.
 */
async function record(cur: Cur, now: Date, limites?: ProviderRequestLimits): Promise<void> {
  const { orderId, nadie, paymentIntentId, merchant, cobro } = await chargeOf(cur.row)
  if (cur.row.feeRefundedCents == null) {
    const provider = getProvider(merchant)
    const total = await (limites
      ? provider.getApplicationFeeRefundedCents(merchant, paymentIntentId, limites)
      : provider.getApplicationFeeRefundedCents(merchant, paymentIntentId))
    const prior = await prisma.onlineOrderCardRefund.aggregate({
      where: { ...delMismoCobro(cur.row), status: { in: WITH_LEDGER }, id: { not: cur.row.id } },
      _sum: { feeRefundedCents: true },
    })
    let fee = total - (prior._sum.feeRefundedCents ?? 0)
    if (fee < 0 || fee > cur.row.amountCents) {
      logger.error('🚨 [OnlineOrderCardRefund] la comisión devuelta por Stripe no cuadra con lo ya anotado', {
        cardRefundId: cur.row.id,
        total,
        prior: prior._sum.feeRefundedCents ?? 0,
      })
      fee = Math.min(Math.max(fee, 0), cur.row.amountCents)
    }
    await prisma.onlineOrderCardRefund.updateMany({
      where: { id: cur.row.id, status: R.SUCCEEDED, feeRefundedCents: null },
      data: { feeRefundedCents: fee },
    })
    cur.row = (await load(cur.row.id))!
    if (cur.row.status !== R.SUCCEEDED) return
  }
  const payment = await cobro()
  if (!payment) throw new Error(`no se encontró el cobro de Stripe ${paymentIntentId} de la orden ${orderId}`)
  const ledger = await issueRefund({
    venueId: cur.row.venueId,
    paymentId: payment.id,
    amount: cur.row.amountCents,
    ...(cur.row.detalle as DetalleDeLiga | null),
    reason: cur.row.reason as RefundReason,
    staffId: cur.row.staffId,
    note: `Stripe ${cur.row.stripeRefundId}`,
    idempotencyKey: `oocr_${cur.row.id}`,
    viaOnlineOrders: true,
    platformFeeRefundCents: cur.row.feeRefundedCents!,
    // Fix r1: su propio monto ya está apartado en el candado compartido; sin esto se rechazaría a sí misma.
    excludeCardRefundId: cur.row.id,
  })
  // Corto: la reversa del sello va enseguida; si falla, el recorrido la retoma al minuto. Sólo quien gana el CAS anota (el otro
  // ejecutor recibió el MISMO renglón por la llave).
  const won = await moveTo(cur, R.RECORDED, {
    refundPaymentId: ledger.refundId,
    recordedAt: now,
    lastError: null,
    nextCheckAt: new Date(now.getTime() + MIN),
  })
  if (won) {
    // Si el proceso muere aquí, el caso se queda abierto y lo cierra una persona.
    if (cur.row.paymentId && cur.row.alertedAt)
      await cerrarCasoAtorado(prisma, cur.row, now, 'Ya quedó anotado solo.').catch(error =>
        logger.warn('⚠️ [OnlineOrderCardRefund] su caso «se atoró» no se cerró', { cardRefundId: cur.row.id, error: errorText(error) }),
      )
    void logAction({
      staffId: cur.row.staffId,
      venueId: cur.row.venueId,
      action: 'ONLINE_ORDER_CARD_REFUNDED',
      entity: 'OnlineOrderCardRefund',
      entityId: cur.row.id,
      data: {
        orderId,
        amount: pesos(cur.row.amountCents),
        feeRefunded: pesos(cur.row.feeRefundedCents ?? 0),
        stripeRefundId: cur.row.stripeRefundId,
        refundPaymentId: ledger.refundId,
        reason: cur.row.reason,
      },
    })
    // D661 (Task 5): anotada, el pedido de «Nadie» se cierra «Devuelto». Si esto falla o el proceso muere aquí, el barrido de cierres
    // lo cierra; mientras, la reserva impide entregarlo y que el cierre del día lo marque. Nunca tumba lo ya anotado.
    if (nadie) {
      await cerrarComoDevuelto({ venueId: cur.row.venueId, orderId, now, staffId: cur.row.staffId }).catch(error =>
        logger.warn('⚠️ [OnlineOrderCardRefund] el pedido no se cerró «Devuelto»; el barrido lo cierra', {
          cardRefundId: cur.row.id,
          orderId,
          error: errorText(error),
        }),
      )
    }
  }
}

/** El sello no confía en `issueRefund` (su repetición regresa antes del sello y su llamada no es durable; Codex r6). */
async function reverseStamp(cur: Cur, now: Date): Promise<void> {
  const { orderId } = await chargeOf(cur.row)
  await reverseStampForOrder(cur.row.venueId, orderId)
  // También en REVERSED/RESOLVED: la venta sigue devuelta. Ésas ya no se revisan después.
  await prisma.onlineOrderCardRefund.updateMany({
    where: { id: cur.row.id, status: cur.row.status, stampReversedAt: null },
    data: {
      stampReversedAt: now,
      nextCheckAt: cur.row.status === R.RECORDED ? nextLateCheck(ledgerBase(cur.row), now) : NEVER_AGAIN,
      lastError: null,
    },
  })
  cur.row = (await load(cur.row.id))!
}

/** `RECORDED` (revisión tardía): si Stripe dice failed o canceled (el negocio puede cancelarla desde su Stripe; r5 #1) → reversa. */
async function reviewLate(cur: Cur, now: Date, limites?: ProviderRequestLimits): Promise<void> {
  const { orderId, paymentIntentId, merchant } = await chargeOf(cur.row)
  const provider = getProvider(merchant)
  const state = await (limites
    ? provider.getRefund(merchant, cur.row.stripeRefundId!, limites)
    : provider.getRefund(merchant, cur.row.stripeRefundId!))
  if (state.status !== 'FAILED' && state.status !== 'CANCELED') return touch(cur, nextLateCheck(ledgerBase(cur.row), now))
  await reverseRecordedRefund(cur, { orderId, paymentIntentId, failureReason: state.failureReason ?? state.status.toLowerCase() }, now)
}

/**
 * La reversa, en UNA transacción: CAS `RECORDED → REVERSED`, la fila de reversa (única por `stripeRefundId`), `refundReversals[]`
 * en la caché del cobro original (mismo patrón que `refunds[]`) y la `MoneyAnomaly`. El renglón REFUND NO se toca y la orden no se
 * reabre: el cliente recibirá su dinero por otro medio. Fuera: bitácora y aviso al negocio.
 */
async function reverseRecordedRefund(cur: Cur, s: { orderId: string; paymentIntentId: string; failureReason: string | null }, now: Date) {
  const row = cur.row
  const amount = pesos(row.amountCents)
  const won = await prisma.$transaction(async tx => {
    if (!(await lockExistingOrderForPayment(tx, { venueId: row.venueId, orderId: s.orderId }))) {
      throw new Error(`la orden ${s.orderId} ya no es de este negocio`)
    }
    const moved = await tx.onlineOrderCardRefund.updateMany({
      where: { id: row.id, status: R.RECORDED },
      data: { status: R.REVERSED, lastError: s.failureReason, nextCheckAt: row.stampReversedAt ? NEVER_AGAIN : now },
    })
    if (moved.count !== 1) return null
    const pedido = row.paymentId ? null : await tx.order.findUniqueOrThrow({ where: { id: s.orderId }, select: { orderNumber: true } })
    await tx.onlineOrderCardRefundReversal.create({
      data: {
        venueId: row.venueId,
        cardRefundId: row.id,
        stripeRefundId: row.stripeRefundId!,
        amountCents: row.amountCents,
        feeCents: row.feeRefundedCents ?? 0,
        failureReason: s.failureReason,
        detectedAt: now,
      },
    })
    const suCobro = row.paymentId
      ? Prisma.sql`id = ${row.paymentId}`
      : Prisma.sql`"orderId" = ${s.orderId} AND "processorId" = ${s.paymentIntentId} AND type = CAST(${PaymentType.REGULAR} AS "PaymentType")`
    const [original] = await tx.$queryRaw<Array<{ id: string; processorData: Prisma.JsonValue }>>(
      Prisma.sql`SELECT id, "processorData" FROM "Payment" WHERE "venueId" = ${row.venueId} AND ${suCobro} FOR UPDATE`,
    )
    if (original) {
      const data = (
        original.processorData && typeof original.processorData === 'object' && !Array.isArray(original.processorData)
          ? original.processorData
          : {}
      ) as Record<string, unknown>
      const previas = Array.isArray(data.refundReversals) ? data.refundReversals : []
      await tx.payment.update({
        where: { id: original.id },
        data: {
          processorData: {
            ...data,
            refundReversals: [
              ...previas,
              {
                cardRefundId: row.id,
                refundPaymentId: row.refundPaymentId,
                stripeRefundId: row.stripeRefundId,
                amountCents: row.amountCents,
                amount: row.amountCents / 100,
                failureReason: s.failureReason,
                at: now.toISOString(),
              },
            ],
          } as Prisma.InputJsonValue,
        },
      })
    }
    await abrirCasos(tx, [
      {
        category: 'ONLINE_ORDER_CARD_REFUND_REVERSED',
        key: `oocr:REVERSED:${row.stripeRefundId}`,
        venueId: row.venueId,
        amount,
        expectedState: { venueId: row.venueId, orderId: s.orderId, cardRefundId: row.id, refundPaymentId: row.refundPaymentId },
        observedState: { stripeRefundId: row.stripeRefundId, amount, failureReason: s.failureReason },
      },
    ])
    return { pedido }
  }, ORDER_LOCK_WAIT_BUDGET)
  cur.row = (await load(row.id))!
  if (!won) return
  logger.error('🚨 [OnlineOrderCardRefund] la devolución a la tarjeta falló después de anotarla: hay que devolver por otro medio', {
    cardRefundId: row.id,
    venueId: row.venueId,
    orderId: s.orderId,
    amount,
  })
  void logAction({
    staffId: row.staffId,
    venueId: row.venueId,
    action: 'ONLINE_ORDER_CARD_REFUND_REVERSED',
    entity: 'OnlineOrderCardRefund',
    entityId: row.id,
    data: {
      orderId: s.orderId,
      amount,
      stripeRefundId: row.stripeRefundId,
      refundPaymentId: row.refundPaymentId,
      failureReason: s.failureReason,
    },
  })
  avisarAlNegocio(
    row,
    'Falló un reembolso a tarjeta',
    `El reembolso de $${amount}${won.pedido ? ` del pedido ${won.pedido.orderNumber}` : ''} a la tarjeta del cliente falló en el banco. El dinero regresó a tu cuenta de Stripe. Antes de devolvérselo de otra forma, abre el ${won.pedido ? 'pedido' : 'pago'} y registra cómo.`,
    s.orderId,
  )
}

/**
 * El ÚNICO paso que habla con Stripe (la petición, el aviso de Stripe y el recorrido). Nunca con una transacción abierta. Cualquier
 * error no cambia el estado financiero: anota `lastError`, mueve `nextCheckAt` (r5 #4) y se re-lanza. D661 (ronda 2 de codex-r3,
 * Ruling 73): `limites` sólo los pasa el recorrido (corre bajo la bandera del job del conciliador): cada llamada a Stripe, con su plazo.
 */
async function advance(
  id: string,
  now: Date,
  limites?: ProviderRequestLimits,
  enLaPeticion = false,
): Promise<{ status: R; alerted: boolean }> {
  const row = await load(id)
  if (!row) throw new NotFoundError('Reembolso no encontrado')
  const cur: Cur = { row, alerted: false, enLaPeticion }
  try {
    switch (cur.row.status) {
      case R.REQUESTED:
        await send(cur, now, limites)
        break
      case R.SENDING:
        await findSent(cur, now, limites)
        break
      case R.PENDING:
        await poll(cur, now, limites)
        break
      case R.SUCCEEDED:
        break
      case R.RECORDED:
        // Fix r1 M2: la revisión tardía PRIMERO; un sello que falla siempre nunca tapa la detección de un fallo de Stripe.
        await reviewLate(cur, now, limites)
        break
      case R.REVERSED:
      case R.RESOLVED:
        if (cur.row.stampReversedAt) return { status: cur.row.status, alerted: false }
        break // sólo queda la reversa del sello
      default:
        return { status: cur.row.status, alerted: false } // FAILED, CANCELED: ya terminó
    }
    if (cur.row.status === R.SUCCEEDED) await record(cur, now, limites)
    if (WITH_LEDGER.includes(cur.row.status) && !cur.row.stampReversedAt) await reverseStamp(cur, now)
    return { status: cur.row.status, alerted: cur.alerted }
  } catch (error) {
    const lastError = errorText(error)
    const nextCheckAt = nextCheckAfterError(cur.row, now)
    await prisma.onlineOrderCardRefund
      .updateMany({ where: { id: cur.row.id, status: cur.row.status }, data: { lastError, nextCheckAt } })
      .catch(() => undefined)
    const primerTropiezo = cur.row.lastError === null
    cur.row = { ...cur.row, lastError }
    await maybeAlertStuck(cur, now, lastError, error, primerTropiezo).catch(() => undefined)
    if (nextCheckAt === NEVER_AGAIN && WITH_LEDGER.includes(cur.row.status) && !cur.row.stampReversedAt) {
      await alertStampGivenUp(cur, lastError).catch(() => undefined)
    }
    throw error
  }
}

/**
 * M4: la reversa del sello de la venta devuelta falló todos los días hasta el final de la revisión (30 días + margen): ya no se
 * reintenta. `MoneyAnomaly`, 🚨 y bitácora UNA vez para que alguien quite el sello a mano.
 */
async function alertStampGivenUp(cur: Cur, why: string): Promise<void> {
  const { row } = cur
  // La anomalía (llave única por devolución) es la marca de «una sola vez», también con dos ejecutores a la vez.
  const inserted = await prisma.moneyAnomaly.createMany({
    data: [
      {
        category: 'ONLINE_ORDER_CARD_REFUND_STAMP_STUCK',
        stripeEventId: `oocr:STAMP_STUCK:${row.id}`,
        expectedState: { venueId: row.venueId, cardRefundId: row.id, stampReversed: true },
        observedState: { status: row.status, stampReversedAt: null, why },
      },
    ],
    skipDuplicates: true,
  })
  if (inserted.count === 0) return
  logger.error('🚨 [OnlineOrderCardRefund] la reversa del sello de una venta devuelta no se pudo hacer: quítalo a mano', {
    cardRefundId: row.id,
    venueId: row.venueId,
    status: row.status,
    why,
  })
  await logAction({
    staffId: row.staffId,
    venueId: row.venueId,
    action: 'ONLINE_ORDER_CARD_REFUND_STAMP_STUCK',
    entity: 'OnlineOrderCardRefund',
    entityId: row.id,
    data: { status: row.status, why, amount: pesos(row.amountCents) },
  })
}

export async function advanceCardRefund(id: string, now: Date = new Date()): Promise<R> {
  return (await advance(id, now)).status
}

/** Para el recorrido: además del estado, si esta pasada levantó la alerta. Ronda 2 de codex-r3: con el plazo de la pasada. */
export async function advanceCardRefundForSweep(id: string, now: Date, limites?: ProviderRequestLimits) {
  return advance(id, now, limites)
}

/** Ruling 9: un reclamo de papel vigente (sin confirmar y de menos de 90 s): la comanda puede estar saliendo. */
const papelEnVuelo = (p: { printClaimedAt: Date | null; printedAt: Date | null }, now: Date) =>
  p.printClaimedAt != null && p.printedAt == null && p.printClaimedAt.getTime() >= now.getTime() - PRINT_CLAIM_TTL_MS
const papelEnVueloError = () => new ConflictError('Se está imprimiendo la comanda; intenta en un momento', 'PRINT_IN_FLIGHT')

export type CardRefundOutcome = 'RECORDED' | 'PENDING' | 'FAILED' | 'UNKNOWN'
/** D661: a dónde va el dinero. `CARD` (por omisión) a la tarjeta; `STORE_CREDIT`, saldo a favor en el negocio (sólo «Nadie»). */
export type CardRefundDestino = 'CARD' | 'STORE_CREDIT'
const OUTCOME_OF: Record<R, CardRefundOutcome> = {
  REQUESTED: 'UNKNOWN',
  SENDING: 'UNKNOWN',
  SUCCEEDED: 'UNKNOWN',
  PENDING: 'PENDING',
  RECORDED: 'RECORDED',
  REVERSED: 'RECORDED',
  RESOLVED: 'RECORDED',
  FAILED: 'FAILED',
  CANCELED: 'FAILED',
}

export interface CardRefundRequest {
  venueId: string
  orderId: string
  amount: Prisma.Decimal
  reason: RefundReason
  staffId: string
  idempotencyKey: string
  note?: string | null
  /** La última devolución que vio quien decide (`null`: ninguna). Se congela al ver la lista; nunca se relee para mandarla. */
  expectedLatestRefundId: string | null
  /** D661: `CARD` por omisión. */
  destino?: CardRefundDestino
  /**
   * Lo que vio quien confirma; se revalida bajo el candado. D661 (MCP): si el pedido se cierra «Devuelto». hz:be9ff982:D1: el efecto con
   * su nombre, obligatorio en un pedido «al llegar».
   */
  efectoEsperado?: { cierraComoDevuelto?: boolean; efecto?: EfectoDeDevolucion }
}
export interface CardRefundResult {
  status: CardRefundOutcome
  cardRefundStatus: R
  cardRefundId: string
  refundId: string | null
  replay: boolean
}
/** La solicitud ya validada (centavos, nota limpia, huella y destino), la que reciben los pasos de abajo. */
type Solicitud = CardRefundRequest & { amountCents: number; note: string | null; requestHash: string; destino: CardRefundDestino }

/** Una devolución que Stripe todavía cuenta: viva o hecha (una fallida o cancelada no devolvió nada). */
type CargoEnStripe = { paymentIntentId: string; merchant: ReturnType<typeof chargeMerchant> }

const MENSAJE_POR_FUERA =
  'Este cobro ya tiene un reembolso hecho fuera de Avoqado, directo en Stripe: termínalo desde Stripe. Aquí no se devolvió ni se abonó nada.'

/**
 * D661 (Task 6, Ruling 28): fuera de toda transacción, antes de devolver un pedido «Nadie» a cualquier destino, se lee el cargo en
 * Stripe. Con una devolución hecha por fuera → 409 y nada se reserva, abona ni manda. Si Stripe no contesta, falla cerrado con un error
 * que se puede reintentar: nunca se abona sobre una lectura que no contestó. D668: también antes de «Devolver por otro medio»
 * (`mensaje` recibe lo devuelto por fuera, en pesos).
 */
async function exigirSinDevolucionPorFuera(
  { chargeId, venueId, paymentIntentId, merchant }: CargoEnStripe & { chargeId: string; venueId: string },
  mensaje: (porFuera: string) => string = () => MENSAJE_POR_FUERA,
): Promise<void> {
  let estado: ChargeRefunds
  try {
    estado = await getProvider(merchant).getChargeRefunds(merchant, paymentIntentId)
  } catch (error) {
    logger.warn('⚠️ [OnlineOrderCardRefund] no se pudo leer el cargo en Stripe: no se devuelve sin saberlo', {
      chargeId,
      error: errorText(error),
    })
    throw new ServiceUnavailableError(
      'No pudimos revisar en Stripe si este cobro ya se devolvió por fuera de Avoqado. Intenta de nuevo en un momento; no se aplicó nada.',
      'STRIPE_REFUND_CHECK_UNAVAILABLE',
    )
  }
  // D668 (Codex r1 #4): sólo las filas que la metadata de Stripe nombra, todas (antes, las primeras 50 del cargo: un «Mi equipo» con
  // más parciales leía una propia como de fuera). La lista de Stripe ya viene acotada (el adaptador falla al llegar a su tope).
  const nombradas = [
    ...new Set(
      estado.refunds.flatMap(r => (r.metadata?.type === 'online_order_refund' && r.metadata.cardRefundId ? [r.metadata.cardRefundId] : [])),
    ),
  ]
  const nuestras = nombradas.length
    ? await prisma.onlineOrderCardRefund.findMany({
        where: { venueId, chargeId, id: { in: nombradas } },
        select: { id: true, stripeRefundId: true },
        take: nombradas.length,
      })
    : []
  const porFuera = devueltoPorFueraCents(estado, new Map(nuestras.map(r => [r.id, r.stripeRefundId])))
  if (!porFuera) return
  logger.error('🚨 [OnlineOrderCardRefund] el cargo ya tiene una devolución hecha fuera de Avoqado: no se devuelve otra vez', {
    chargeId,
    venueId,
    amountRefunded: pesos(estado.amountRefundedCents),
    porFuera: pesos(porFuera),
  })
  throw new ConflictError(mensaje(pesos(porFuera)), 'EXTERNAL_REFUND_DETECTED')
}

/**
 * D661 (Task 6): lo que va FUERA de toda transacción y antes de los candados, sólo para un pedido «Nadie» y una llave nueva (una
 * repetición o una llave ajena la contesta la transacción, sin Stripe): saldo a favor sin las llaves del servidor → 422; el cargo en
 * Stripe (Ruling 28); y los medios de sistema del saldo (con el cliente global: un P2002 dentro abortaría la transacción de dinero).
 * «Mi equipo» no lee nada de más. Sin cargo de tarjeta, la transacción contesta como siempre (`NOT_A_CARD_ONLINE_ORDER`).
 */
async function antesDeLosCandados(s: Solicitud): Promise<void> {
  const cargo = await prisma.onlineOrderCharge.findFirst({
    where: {
      venueId: s.venueId,
      onlineOrder: { is: { orderId: s.orderId, venueId: s.venueId, paymentMode: OnlineOrderPaymentMode.CARD_ONLINE } },
    },
    select: {
      id: true,
      venueId: true,
      status: true,
      paymentIntentId: true,
      ecommerceMerchantId: true,
      merchantSnapshot: true,
      onlineOrder: { select: { requiresAcceptance: true } },
    },
  })
  if (cargo?.onlineOrder?.requiresAcceptance !== false) return
  const previa = await prisma.onlineOrderCardRefund.findUnique({
    where: { chargeId_key: { chargeId: cargo.id, key: s.idempotencyKey } },
    select: { id: true },
  })
  if (previa) return
  if (s.destino === 'STORE_CREDIT' && !storeCreditAvailable()) {
    throw new AppError(
      'El saldo a favor no está activo en Avoqado para este negocio. Puedes devolverlo a su tarjeta; no se aplicó nada.',
      422,
      true,
      'STORE_CREDIT_UNAVAILABLE',
    )
  }
  if (cargo.status === OnlineOrderChargeStatus.CAPTURED && cargo.paymentIntentId) {
    await exigirSinDevolucionPorFuera({
      chargeId: cargo.id,
      venueId: cargo.venueId,
      paymentIntentId: cargo.paymentIntentId,
      merchant: chargeMerchant(cargo),
    })
  }
  if (s.destino === 'STORE_CREDIT') await prepararMediosDeSaldoAFavor(s.venueId)
}

type SaldoDelPago = { customerId: string; telefonoVerificado: string | null; folio: string }
type Decision =
  | { replay: true; id: string }
  | {
      replay: false
      charge: OnlineOrderCharge
      cobro: CobroBloqueado
      /** El pedido que esta solicitud reservó (sólo «Nadie» por entregar o en espera). */
      reservado: { orderNumber: string; status: OnlineOrderStatus; at: Date } | null
      /** La hora de la decisión (la de la reserva, la del renglón y la del cierre). */
      ahora: Date
      /** Sólo con `STORE_CREDIT`: la clienta del pago, el teléfono que verificó al pagar (Task 2, del borrador) y el folio. */
      saldo: SaldoDelPago | null
    }

/**
 * Bajo el candado de la orden, lo que comparten los dos destinos (sin escribir nada salvo la reserva): 1) la repetición primero (misma
 * llave del cliente en este cargo; otra solicitud con la misma llave → 409, sin avanzar nada); 2) otra devolución en curso del cargo →
 * 409, y con uno que el banco regresó sin cerrar, también; 3) cargo `CAPTURED` y el importe cabe en lo que queda por devolver del cobro de Stripe según el cálculo de siempre (cuenta todo
 * REFUND del libro, también un «Cambio» con saldo a favor) menos lo reservado por las filas sin renglón (ruling 2). En «Nadie»: 100 %
 * (`FULL_REFUND_ONLY`), el efecto que vio quien confirma se revalida (`REFUND_EFFECT_CHANGED`) y, si el pedido está por entregar o
 * espera a que lleguen por él, se reserva aquí mismo — con el papel de la comanda saliendo no (`PRINT_IN_FLIGHT`, Ruling 9; también
 * fuera de la ventana, Ruling 44). Candados: Order → Payment → OnlineOrder.
 * D661 (Task 6): el saldo a favor sólo es de «Nadie» (`REFUND_DESTINATION_NOT_AVAILABLE` en «Mi equipo») y pide la clienta del pago.
 */
async function decidirDevolucionEnTx(tx: Prisma.TransactionClient, s: Solicitud): Promise<Decision> {
  if (!(await lockExistingOrderForPayment(tx, { venueId: s.venueId, orderId: s.orderId }))) {
    throw new NotFoundError('Pedido no encontrado')
  }
  const online = await tx.onlineOrder.findFirst({
    where: { orderId: s.orderId, venueId: s.venueId },
    select: {
      ...EFECTO_SELECT,
      id: true,
      paymentMode: true,
      printClaimedAt: true,
      printedAt: true,
      notPickedUpAt: true,
      refundRequestedAt: true,
      refundedAt: true,
      // hz:433063d4:D18: la regla del papel mira si algo del folio se prepara (un folio de paquetes no va a cocina).
      order: { select: { orderNumber: true, items: { take: 2 * MAX_CART_LINES, select: { creditPackId: true } } } },
      charge: true,
    },
  })
  const charge = online?.paymentMode === OnlineOrderPaymentMode.CARD_ONLINE ? online.charge : null
  if (!online || !charge) throw new BadRequestError('Este pedido no se pagó con tarjeta en línea.', 'NOT_A_CARD_ONLINE_ORDER')

  const previa = await tx.onlineOrderCardRefund.findUnique({
    where: { chargeId_key: { chargeId: charge.id, key: s.idempotencyKey } },
  })
  if (previa) {
    if (previa.requestHash !== s.requestHash) {
      throw new ConflictError('La llave de idempotencia ya pertenece a otro reembolso', 'IDEMPOTENCY_KEY_REUSED')
    }
    return { replay: true, id: previa.id }
  }
  // hz:be9ff982:D1: un pedido «al llegar» cambia de efecto solo (llega, vence): quien no lo vio (un panel viejo) no puede confirmarlo.
  if (online.pickupDeadlineAt && !s.efectoEsperado?.efecto) {
    throw new BadRequestError('Actualiza la página para devolver este pedido', 'REFUND_EFFECT_REQUIRED')
  }
  // D661: en «Nadie» la tienda promete el saldo a favor; «Mi equipo» sigue sólo a la tarjeta (con parciales, sin reserva ni cierre).
  const nadie = online.requiresAcceptance === false
  let saldo: SaldoDelPago | null = null
  if (s.destino === 'STORE_CREDIT') {
    if (!nadie) {
      throw new BadRequestError(
        'Este pedido sólo se devuelve a la tarjeta: el saldo a favor es para los pedidos que entran solos. No se aplicó nada.',
        'REFUND_DESTINATION_NOT_AVAILABLE',
      )
    }
    const borrador = (charge.request ?? {}) as unknown as Partial<CardDraftRequest>
    if (!borrador.customerId) {
      throw new GiftCardError(
        'STORE_CREDIT_CUSTOMER_REQUIRED',
        'Este pedido no tiene un cliente con cuenta: no hay a quién abonarle el saldo a favor. Puedes devolverlo a su tarjeta; no se aplicó nada.',
        400,
      )
    }
    saldo = {
      customerId: borrador.customerId,
      telefonoVerificado: borrador.telefonoVerificado ?? null,
      folio: online.order.orderNumber,
    }
  }
  // La protección contra devolver dos veces (Codex panel r4): dos solicitudes con la misma vista no pueden pasar las dos, sin
  // importar el orden, la demora, las pestañas, las personas ni el destino. Cuenta toda fila, también FAILED: el mismo orden que
  // `listCardRefunds`.
  const ultima = await tx.onlineOrderCardRefund.findFirst({
    where: { chargeId: charge.id },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true },
  })
  if ((ultima?.id ?? null) !== s.expectedLatestRefundId) {
    throw new ConflictError('Hubo otro reembolso de este pedido. Revisa la lista antes de reembolsar.', 'CARD_REFUND_STALE_VIEW')
  }
  const enCurso = await tx.onlineOrderCardRefund.findFirst({
    where: { chargeId: charge.id, status: { in: NO_LEDGER_YET } },
    select: { id: true },
  })
  if (enCurso) {
    throw new ConflictError('Ya hay un reembolso en curso de este pedido; espera a que termine.', 'CARD_REFUND_IN_PROGRESS')
  }
  // hz:866db0a4:D9: primero se cierra el que el banco regresó. A esa tarjeta Stripe ya no deja mandar otro (medido el 28-oct y el 25-dic).
  const rebote = await tx.onlineOrderCardRefund.findFirst({
    where: { chargeId: charge.id, status: R.REVERSED },
    select: { amountCents: true },
  })
  if (rebote) {
    throw new ConflictError(
      `El banco regresó un reembolso de $${pesos(rebote.amountCents)} de este pedido. Registra primero, en «Reembolsar por otro medio», cómo se lo vas a devolver al cliente.`,
      'CARD_REFUND_REVERSAL_OPEN',
    )
  }
  if (charge.status !== OnlineOrderChargeStatus.CAPTURED || !charge.paymentIntentId) {
    throw new BadRequestError('Este pedido todavía no se cobró con tarjeta; no hay nada que devolver.', 'CARD_NOT_CAPTURED')
  }
  const payment = await tx.payment.findFirst({
    where: { venueId: s.venueId, orderId: s.orderId, processorId: charge.paymentIntentId, type: PaymentType.REGULAR },
    select: { id: true },
  })
  if (!payment) throw new ConflictError('No se encontró el cobro de la tarjeta de este pedido.', 'CARD_PAYMENT_NOT_FOUND')
  // Ruling 2 + fix r1: lo que queda por devolver del cobro de Stripe YA descuenta todo REFUND del libro (también un «Cambio») y
  // lo apartado por devoluciones a la tarjeta sin renglón todavía: el candado compartido lo calcula para todos los caminos.
  const cobro = await bloquearCobroParaReembolso(tx, { venueId: s.venueId, paymentId: payment.id, expectedOrderId: s.orderId })
  const disponible = cobro.remainingBeforeCents
  if (s.amountCents > disponible) {
    throw new BadRequestError(
      `No se puede devolver $${pesos(s.amountCents)}: de este pedido sólo quedan $${pesos(Math.max(0, disponible))} por devolver.`,
      'CARD_REFUND_EXCEEDS_REMAINING',
    )
  }
  // D661 (Task 5): en «Nadie» la clienta recibe siempre el 100 %: lo que queda por devolver del cobro, completo.
  if (nadie && s.amountCents < disponible) {
    throw new BadRequestError(`Este pedido se devuelve completo: $${pesos(disponible)}. No se aplicó nada.`, 'FULL_REFUND_ONLY')
  }
  // Se reserva (y, anotada, se cierra «Devuelto» desde la reserva) el que todavía está por entregar o espera a que lleguen por él.
  const reservadaEn = new Date()
  const efecto = efectoDeDevolucion(online, reservadaEn)
  const reserva = quedaDevuelto(efecto)
  const visto = s.efectoEsperado
  if ((visto?.efecto ?? efecto) !== efecto || (visto?.cierraComoDevuelto ?? reserva) !== reserva) {
    throw new ConflictError(
      'El pedido cambió desde que lo revisaste (llegó, venció, se entregó o se cerró). Revísalo otra vez y confirma de nuevo; no se aplicó nada.',
      'REFUND_EFFECT_CHANGED',
      { efecto, cierraComoDevuelto: reserva },
    )
  }
  // Ruling 9: con un reclamo de papel en vuelo no se devuelve (la comanda puede estar saliendo ahora). D661 (D, Ruling 44): en «Nadie»,
  // a cualquier destino y aunque la regla del papel ya no admita reclamos NUEVOS: el fin de la ventana de 2 h de un «No lo recogió»
  // sólo frena los nuevos; el que ganó justo antes sigue imprimiendo hasta 90 s.
  if (nadie && papelEnVuelo(online, reservadaEn)) throw papelEnVueloError()
  // D661 (B3): si la regla del papel todavía admite su comanda (por entregar, o un «No lo recogió» dentro de su ventana), mientras se
  // devuelve tampoco debe salir: también se reserva, a cualquier destino (el saldo cierra en esta misma transacción con `refundedAt`).
  const pidePapel = nadie && comandaAdmitida({ ...online, tienePreparables: tienePreparables(online.order.items) }, reservadaEn)
  if (reserva || pidePapel) {
    // La reserva ANTES de mover dinero, bajo este candado (el que también toma «Entregado»: su CAS no repite las marcas). El
    // reclamo de papel y el cierre del día NO toman el candado: el CAS repite sus condiciones y cada uno repite las suyas
    // (`refundRequestedAt: null`), así que de los dos gana uno solo.
    const reservada = await tx.onlineOrder.updateMany({
      where: {
        id: online.id,
        requiresAcceptance: false,
        paymentMode: OnlineOrderPaymentMode.CARD_ONLINE,
        ...(EN_ESPERA.includes(online.status) ? EN_ESPERA_WHERE : { status: { in: reserva ? ENTREGABLE : YA_ENTREGADO } }),
        refundRequestedAt: null,
        refundedAt: null,
        OR: [
          { printClaimedAt: null },
          { printedAt: { not: null } },
          { printClaimedAt: { lt: new Date(reservadaEn.getTime() - PRINT_CLAIM_TTL_MS) } },
        ],
      },
      data: { refundRequestedAt: reservadaEn },
    })
    if (reservada.count !== 1) {
      const ahora = await tx.onlineOrder.findFirst({ where: { id: online.id }, select: { printClaimedAt: true, printedAt: true } })
      if (ahora && papelEnVuelo(ahora, reservadaEn)) throw papelEnVueloError()
      throw new ConflictError(
        'El pedido cambió mientras se reservaba el reembolso (por ejemplo, lo cerró el fin del día). Vuelve a intentarlo; no se aplicó nada.',
        'ORDER_STATE_CHANGED',
      )
    }
  }
  return {
    replay: false,
    charge,
    cobro,
    reservado: reserva || pidePapel ? { orderNumber: online.order.orderNumber, status: online.status, at: reservadaEn } : null,
    ahora: reservadaEn,
    saldo,
  }
}

/**
 * Devolver un pedido cobrado con tarjeta en línea. A la tarjeta: la decisión (`decidirDevolucionEnTx`) y la fila `REQUESTED` en una
 * transacción; commit y DESPUÉS avanza (r4 #5). Si avanzar truena, la fila queda para el recorrido y se contesta `UNKNOWN`.
 *
 * D661 (Task 5): el destino entra a la huella SÓLO si es `STORE_CREDIT` (la repetición de una fila escrita antes de D661 sigue siendo
 * repetición). D661 (Task 6): a saldo a favor va por `devolverASaldoAFavor` (local, sin Stripe, todo en una transacción); y antes de
 * devolver un pedido «Nadie» a cualquier destino se revisa en Stripe que nadie lo haya devuelto por fuera (Ruling 28).
 */
export async function refundCardOnlineOrder(i: CardRefundRequest): Promise<CardRefundResult> {
  if (!CARD_REFUND_KEY_PATTERN.test(i.idempotencyKey)) {
    throw new BadRequestError('La llave de idempotencia debe tener de 8 a 64 caracteres alfanuméricos, guiones o guiones bajos')
  }
  if (!(CARD_REFUND_REASONS as readonly string[]).includes(i.reason)) throw new BadRequestError('Motivo inválido')
  const amount = new Prisma.Decimal(i.amount)
  if (!amount.isFinite() || amount.lte(0) || amount.decimalPlaces() > 2) {
    throw new BadRequestError('El monto a devolver debe ser mayor que cero, en pesos con hasta dos decimales')
  }
  const amountCents = toStripeAmount(amount)
  const note = i.note?.trim() || null
  const destino: CardRefundDestino = i.destino ?? 'CARD'
  const requestHash = operationHash({ amountCents, reason: i.reason, note, ...(destino === 'STORE_CREDIT' ? { destino } : {}) })
  const s: Solicitud = { ...i, amountCents, note, requestHash, destino }

  await antesDeLosCandados(s)
  if (destino === 'STORE_CREDIT') return devolverASaldoAFavor(s)

  const decided = await prisma.$transaction(async tx => {
    const d = await decidirDevolucionEnTx(tx, s)
    if (d.replay) return { id: d.id, replay: true, reservado: null }
    const row = await tx.onlineOrderCardRefund.create({
      data: {
        venueId: i.venueId,
        chargeId: d.charge.id,
        key: i.idempotencyKey,
        amountCents,
        reason: i.reason,
        staffId: i.staffId,
        note,
        requestHash,
      },
      select: { id: true },
    })
    return { id: row.id, replay: false, reservado: d.reservado }
  }, ORDER_LOCK_WAIT_BUDGET)

  // D661: «Devolviendo…» se ve en la bandeja (después del commit).
  if (decided.reservado) {
    emitOnlineOrderUpdated({
      venueId: i.venueId,
      orderId: i.orderId,
      orderNumber: decided.reservado.orderNumber,
      onlineStatus: decided.reservado.status,
      now: decided.reservado.at,
    })
  }

  return avanzarYContestar(decided.id, decided.replay)
}

/** Con la fila ya guardada: habla con Stripe y contesta cómo va. Si avanzar truena, la termina el recorrido y se contesta `UNKNOWN`. */
export async function avanzarYContestar(id: string, replay: boolean): Promise<CardRefundResult> {
  try {
    await advance(id, new Date(), undefined, true)
  } catch (error) {
    logger.warn('⚠️ [OnlineOrderCardRefund] la devolución quedó en duda; el recorrido la termina', {
      cardRefundId: id,
      error: errorText(error),
    })
  }
  return comoVaLaDevolucion(id, replay)
}

/** Cómo va una devolución a la tarjeta. Sólo lee: no habla con Stripe ni la mueve. */
export async function comoVaLaDevolucion(id: string, replay: boolean): Promise<CardRefundResult> {
  const row = (await load(id))!
  return {
    status: OUTCOME_OF[row.status],
    cardRefundStatus: row.status,
    cardRefundId: row.id,
    refundId: row.refundPaymentId,
    replay,
  }
}

/** hz:be9ff982:D1: qué le haría la devolución a este pedido ahora, para enseñarlo antes de confirmar. `null`: «Mi equipo», no lo cierra. */
export async function efectoDeDevolverUnPedido(venueId: string, orderId: string): Promise<EfectoDeDevolucion | null> {
  const online = await prisma.onlineOrder.findFirst({
    where: { venueId, orderId, paymentMode: OnlineOrderPaymentMode.CARD_ONLINE },
    select: EFECTO_SELECT,
  })
  return online && efectoDeDevolucion(online, new Date())
}

/** hz:24d26862:D8: y con el crédito de su paquete, si algo se pagó con él. */
export const creditoDeDevolverUnPedido = (venueId: string, orderId: string) => creditoAlDevolver(prisma, { venueId, orderId })

const NOTA_SALDO_A_FAVOR = 'Saldo a favor (pedido en línea)'

/**
 * D661 (C1): lo que queda por devolver del cobro con tarjeta de un pedido, en pesos, con el MISMO cálculo que exige la devolución
 * (`bloquearCobroParaReembolso`: lo ya devuelto en el libro y lo apartado por devoluciones a la tarjeta todavía sin renglón). Lo usa
 * la vista previa del MCP para no prometer lo que se rechazaría al confirmar. Una transacción corta que sólo lee (toma el candado
 * del cobro un instante, como cualquier devolución). Sin cobro con tarjeta: 0.
 */
export async function porDevolverDeUnPedido(venueId: string, orderId: string): Promise<Prisma.Decimal> {
  return prisma.$transaction(async tx => {
    const charge = await tx.onlineOrderCharge.findFirst({
      where: { venueId, onlineOrder: { is: { orderId, venueId } } },
      select: { status: true, paymentIntentId: true },
    })
    if (charge?.status !== OnlineOrderChargeStatus.CAPTURED || !charge.paymentIntentId) return new Prisma.Decimal(0)
    const payment = await tx.payment.findFirst({
      where: { venueId, orderId, processorId: charge.paymentIntentId, type: PaymentType.REGULAR },
      select: { id: true },
    })
    if (!payment) return new Prisma.Decimal(0)
    const cobro = await bloquearCobroParaReembolso(tx, { venueId, paymentId: payment.id, expectedOrderId: orderId })
    return new Prisma.Decimal(cobro.remainingBeforeCents).div(100)
  }, ORDER_LOCK_WAIT_BUDGET)
}

/**
 * D661 (Task 6): devolver el 100 % de un pedido «Nadie» como saldo a favor en el negocio. Local y atómico: nada va a Stripe (el
 * negocio conserva el cobro) y en UNA transacción —la reserva si estaba por entregar, la fila `RESOLVED` con `toStoreCredit` (nunca
 * `REQUESTED`: el recorrido de Stripe no la toma), el renglón REFUND por `writeRefundInTx` (medio de sistema «Saldo a favor»: fuera
 * del cajón y del banco) con su abono al sobre de la clienta, sus efectos y el cierre «Devuelto»—. Si cualquier escritura falla, no
 * queda nada. Candados: «primer-sobre» primero (como exige `writeRefundInTx` con saldo a favor), después Order → Payment →
 * OnlineOrder (`decidirDevolucionEnTx`) → los créditos de su paquete (`regresarPaqueteAntesDeDevolverEnTx`) → la clienta y su sobre
 * (`prepararSobreDeSaldoAFavorEnTx`, dentro del núcleo).
 *
 * D661 (C4): va por el núcleo (`writeRefundInTx`), no por `issueRefund`, y se salta A PROPÓSITO tres cosas de `issueRefund`:
 * - el gancho de tarjetas de regalo (`alRegistrarReembolsoEnTx`): el cobro de un pedido en línea es un cargo de Stripe, nunca un pago
 *   con saldo, y la tienda en línea no vende tarjetas; el único sobre que se toca es el de la clienta, y lo abona aquí mismo el núcleo;
 * - la obligación de costo negativo: Stripe no devolvió nada (el negocio conserva el cobro y su comisión), igual que `issueRefund`
 *   la salta con saldo a favor;
 * - el recibo digital de la devolución, que `issueRefund` genera después del commit: no lo pidió el plan; lo que la clienta recibe es
 *   saldo en su sobre, y el seguimiento del pedido dice «Devuelto».
 * Lo que sí hace igual: el sello y los puntos se revierten por los efectos durables encolados en esta transacción.
 */
async function devolverASaldoAFavor(s: Solicitud): Promise<CardRefundResult> {
  const out = await withDeadlockRetry(
    async tx => {
      // «primer-sobre» es SIEMPRE el primer candado de su transacción (S2), antes de Orders, Payments, sobres y turno.
      await tomarCandadoPrimerSobreSiHaceFaltaEnTx(tx, s.venueId)
      const d = await decidirDevolucionEnTx(tx, s)
      if (d.replay) return { replay: true as const, id: d.id }
      const clienta = d.saldo! // `decidirDevolucionEnTx` la exige con STORE_CREDIT
      await regresarPaqueteAntesDeDevolverEnTx(tx, { venueId: s.venueId, orderId: s.orderId })
      const fila = await tx.onlineOrderCardRefund.create({
        data: {
          venueId: s.venueId,
          chargeId: d.charge.id,
          key: s.idempotencyKey,
          amountCents: s.amountCents,
          reason: s.reason,
          staffId: s.staffId,
          note: s.note,
          requestHash: s.requestHash,
          status: R.RESOLVED,
          toStoreCredit: true,
          feeRefundedCents: 0, // Stripe no devolvió nada: la comisión de la plataforma se queda
          recordedAt: d.ahora,
          nextCheckAt: NEVER_AGAIN,
          // D661 (C3): la reversa del sello es un efecto que ya queda encolado en ESTA transacción (`enqueueRefundPaymentEffectsInTx`);
          // sellada desde que nace, la rama de las selladas del recorrido de Stripe nunca la toma (ni con otra `nextCheckAt`).
          stampReversedAt: d.ahora,
        },
        select: { id: true },
      })
      const { original } = d.cobro
      // Lo que queda del cobro, completo (FULL_REFUND_ONLY): la venta y la propina que quedan, como reparte `issueRefund`.
      const reparto = ajustarRepartoAComponentesRestantes({
        originalSalesCents: toStripeAmount(new Prisma.Decimal(String(original.amount ?? 0))),
        originalTipsCents: toStripeAmount(new Prisma.Decimal(String(original.tipAmount ?? 0))),
        refundedSalesCents: d.cobro.refundedSalesCents,
        refundedTipsCents: d.cobro.refundedTipsCents,
        refundCents: s.amountCents,
        requestedTipCents: 0,
      })
      const tender = { ...(await resolveStoreCreditTenderInTx(tx, s.venueId)), merchantAccountId: null, source: PaymentSource.OTHER }
      const { refundPaymentId, abono } = await writeRefundInTx(tx, {
        originalPaymentId: original.id,
        venueId: s.venueId,
        salesRefundCents: reparto.salesRefundCents,
        tipRefundCents: reparto.tipRefundCents,
        refundedItems: [],
        reason: s.reason,
        note: NOTA_SALDO_A_FAVOR,
        staffId: s.staffId,
        idempotencyKey: `oocr_${fila.id}`,
        tenderCommission: 'NONE',
        // El cobro de Stripe nunca entró a un turno: la devolución tampoco le resta al vivo.
        shift: 'INHERIT_ORIGINAL',
        provenance: 'MANUAL',
        bloqueado: d.cobro,
        aSaldoAFavor: {
          tender,
          customerId: clienta.customerId,
          // Ronda 2 de codex-r3 (Ruling 75): exige el mismo teléfono, así que la ficha se toma ANTES del sobre (Customer → saldo y GiftCard).
          bloquearFicha: true,
          abonar: (t, refundPaymentId, preparado, renglon) =>
            abonarSaldoAFavorEnTx(t, {
              preparado,
              monto: new Prisma.Decimal(renglon.montoCents).div(100),
              staffId: s.staffId,
              origen: { orderId: renglon.orderId, refundPaymentId },
              folio: clienta.folio,
              tipo: 'REEMBOLSO',
              // r1 #6 y r3 #6: el teléfono que manda es el que verificó al pagar, nunca el de la ficha de hoy.
              exigirMismoTelefono: { telefonoVerificado: clienta.telefonoVerificado },
            }),
        },
      })
      await tx.onlineOrderCardRefund.update({ where: { id: fila.id }, data: { refundPaymentId } })
      await enqueueRefundPaymentEffectsInTx(tx, refundPaymentId, original.id)
      const cierre = await cerrarComoDevueltoEnTx(tx, { venueId: s.venueId, orderId: s.orderId, now: d.ahora, staffId: s.staffId })
      // Todo o nada: un saldo abonado sin el pedido cerrado «Devuelto» no se queda (hoy ningún estado lo alcanza).
      if (!cierre.cerrado) {
        throw new ConflictError('El pedido cambió mientras se devolvía. Vuelve a intentarlo; no se aplicó nada.', 'ORDER_STATE_CHANGED')
      }
      return {
        replay: false as const,
        id: fila.id,
        refundPaymentId,
        abono,
        orderNumber: cierre.orderNumber,
        originalPaymentId: original.id,
        ahora: d.ahora,
      }
    },
    { etiqueta: 'devolverASaldoAFavor', ...ORDER_LOCK_WAIT_BUDGET },
  )

  if (out.replay) {
    const row = (await load(out.id))!
    return {
      status: OUTCOME_OF[row.status],
      cardRefundStatus: row.status,
      cardRefundId: row.id,
      refundId: row.refundPaymentId,
      replay: true,
    }
  }
  emitOnlineOrderUpdated({
    venueId: s.venueId,
    orderId: s.orderId,
    orderNumber: out.orderNumber,
    onlineStatus: OnlineOrderStatus.COMPLETED,
    now: out.ahora,
  })
  void logAction({
    staffId: s.staffId,
    venueId: s.venueId,
    action: 'ONLINE_ORDER_REFUNDED_TO_STORE_CREDIT',
    entity: 'OnlineOrderCardRefund',
    entityId: out.id,
    data: {
      orderId: s.orderId,
      amount: pesos(s.amountCents),
      refundPaymentId: out.refundPaymentId,
      giftCardId: out.abono?.giftCardId ?? null,
      newBalance: out.abono?.saldoNuevo.toFixed(2) ?? null,
      reason: s.reason,
    },
  })
  // Como toda devolución (el dueño las busca así): el renglón REFUND, a saldo a favor.
  void logAction({
    staffId: s.staffId,
    venueId: s.venueId,
    action: 'REFUND_CREATED',
    entity: 'Payment',
    entityId: out.refundPaymentId,
    data: {
      amount: s.amountCents / 100, // pesos
      reason: s.reason,
      originalPaymentId: out.originalPaymentId,
      note: s.note,
      refundMethod: 'STORE_CREDIT',
      source: 'ONLINE_ORDERS',
    },
  })
  return { status: 'RECORDED', cardRefundStatus: R.RESOLVED, cardRefundId: out.id, refundId: out.refundPaymentId, replay: false }
}

/** `STRIPE`: el negocio lo repitió directo en su Stripe. Sólo en una liga; se guarda `CREDIT_CARD` (regresó a la tarjeta). */
type MedioDelRebote = 'CASH' | 'BANK_TRANSFER' | 'STRIPE'
/** De qué cobro es el rebote: el de un pedido en línea, o el de una liga (hz:866db0a4:D5). */
type RebotePorCerrar = { venueId: string; cardRefundId: string } & ({ orderId: string } | { paymentId: string; method: MedioDelRebote })

const filaDeOtroMedio = (i: RebotePorCerrar) => ({
  id: i.cardRefundId,
  venueId: i.venueId,
  ...('paymentId' in i ? { paymentId: i.paymentId } : { charge: { onlineOrder: { orderId: i.orderId } } }),
})

/**
 * hz:866db0a4:D5 (punto 8): con qué se puede cerrar el rebote de una liga, según lo que Stripe enseña por fuera que ningún renglón explica.
 * Si ya lo repitió en su Stripe, no se registra que además se lo dio por otro lado; y «directo en mi Stripe» sólo si de verdad está ahí.
 */
async function exigirMedioDelRebote(db: Prisma.TransactionClient, row: Row, method: MedioDelRebote, estado: ChargeRefunds): Promise<void> {
  const cobro = await db.payment.findUniqueOrThrow({
    where: { id: row.paymentId! },
    select: { id: true, processorData: true, amount: true, tipAmount: true },
  })
  const { libreCents } = await porFueraSegunStripe(cobro, estado, db)
  const loCubre = libreCents >= row.amountCents
  if (method === 'STRIPE') {
    if (loCubre) return
    throw new ConflictError(
      `No encontramos en tu Stripe un reembolso de $${pesos(row.amountCents)} de este cobro que falte anotar. Di por dónde se lo devolviste.`,
      'NOT_FOUND_IN_STRIPE',
    )
  }
  if (libreCents > 0) {
    const porAnotarCents = toStripeAmount(cobro.amount.add(cobro.tipAmount)) - centavosDevueltosDeclarados(cobro.processorData)
    const queHacer = loCubre
      ? 'Si es éste, elige «Ya lo hice en mi Stripe»; si es otro, anótalo primero en el pago.'
      : libreCents <= porAnotarCents
        ? 'Anota primero ésos en el pago.'
        : `Completa ahí los $${pesos(row.amountCents - libreCents)} que faltan y elige «Ya lo hice en mi Stripe».`
    throw new ConflictError(
      `Este cobro ya tiene $${pesos(libreCents)} reembolsados directo en tu Stripe: no le des los $${pesos(row.amountCents)} otra vez. ${queHacer}`,
      'REVERSAL_ALREADY_IN_STRIPE',
    )
  }
}

/**
 * D668: lo que se le pregunta a Stripe ANTES de pagarle otra vez al cliente por otro medio, fuera de toda transacción. Sólo si la
 * devolución está `REVERSED`: con una devolución hecha por fuera de Avoqado → 409 `EXTERNAL_REFUND_DETECTED`; sin respuesta → 503.
 * `null` si no se le preguntó (bajo el candado, una `REVERSED` que no se preguntó no se paga). La usan la resolución y la vista previa
 * del MCP. De una liga regresa lo que Stripe contestó, para decidir con eso otra vez bajo el candado; `estado: null` si la cuenta que
 * cobró ya no está conectada: no hay a quién preguntarle, y quien dice que lo dio en efectivo o por transferencia sí puede cerrarlo.
 */
export async function revisarStripeAntesDeOtroMedio(i: RebotePorCerrar): Promise<{ estado: ChargeRefunds | null } | null> {
  const fila = await prisma.onlineOrderCardRefund.findFirst({ where: filaDeOtroMedio(i) })
  if (fila?.status !== R.REVERSED) return null
  const cargo = await chargeOf(fila)
  if ('paymentId' in i) {
    const estado = await leerCargoDeLiga({ ...cargo, paymentId: i.paymentId }).catch(error => {
      if (i.method !== 'STRIPE' && (error as AppError).code === 'CHARGED_WITH_OTHER_STRIPE_ACCOUNT') return null
      throw error
    })
    if (estado) await exigirMedioDelRebote(prisma, fila, i.method, estado)
    return { estado }
  }
  await exigirSinDevolucionPorFuera(
    { ...cargo, chargeId: fila.chargeId!, venueId: fila.venueId },
    porFuera =>
      `Este cobro ya tiene $${porFuera} devueltos directo en Stripe, por fuera de Avoqado: no le des los $${pesos(fila.amountCents)} otra vez. Revisa en Stripe si al cliente ya le llegó. Aquí no se pagó ni se registró nada.`,
  )
  return { estado: null }
}

/** En efectivo sale de la caja abierta: el asistente lo revisa antes de pedir el «sí»; al registrarlo decide `postPayOutInTx`, con la caja tomada. */
export async function exigirCajaParaDevolver(venueId: string): Promise<void> {
  const caja = await cajaDelCobroDeLaPeticion(prisma, venueId)
  if (!(await sesionAbiertaDeLaCaja(prisma, venueId, caja))) throw sinCajaParaDevolver()
}

/**
 * «Devolver por otro medio» (decisión del founder «a»): sólo una devolución `REVERSED` con su reversa sin resolver; repetir es
 * idempotente por `cardRefundId`. En efectivo, la salida de caja va en la MISMA transacción (r5 #2): sin caja abierta, 409 y no se
 * resuelve nada. El REFUND de Stripe no se toca. Ningún otro camino devuelve en efectivo un cobro de tarjeta.
 * D668: antes, fuera de la transacción, se le pregunta a Stripe (la misma lectura que Ruling 28): si el cargo ya tiene una devolución
 * hecha por fuera de Avoqado, completa o parcial, no se paga ni se registra nada (409 `EXTERNAL_REFUND_DETECTED`; sin respuesta, 503).
 * No se cierra sola: Avoqado no sabe si esa devolución es la de esta reversa. Una repetición no le pregunta a Stripe.
 * hz:866db0a4:D5: en una liga también vale «directo en mi Stripe» (`exigirMedioDelRebote`), y en efectivo sin caja abierta se registra
 * sin salida de caja: un negocio que sólo vende por liga no tiene caja.
 */
export async function resolveReversedCardRefund(
  i: { venueId: string; cardRefundId: string; staffId: string; note?: string | null } & (
    | { orderId: string; method: 'CASH' | 'BANK_TRANSFER' }
    | { paymentId: string; method: MedioDelRebote }
  ),
): Promise<{ status: 'RESOLVED'; replay: boolean }> {
  const deLiga = 'paymentId' in i
  if (i.method !== 'CASH' && i.method !== 'BANK_TRANSFER' && !(deLiga && i.method === 'STRIPE'))
    throw new BadRequestError('El método debe ser CASH o BANK_TRANSFER')
  const note = i.note?.trim() || null
  const now = new Date()
  const filaDeLaDevolucion = filaDeOtroMedio(i)
  const orderId = deLiga
    ? (await prisma.payment.findFirst({ where: { id: i.paymentId, venueId: i.venueId }, select: { orderId: true } }))?.orderId
    : i.orderId
  if (!orderId) throw new NotFoundError('Pago no encontrado')
  let stripe: Awaited<ReturnType<typeof revisarStripeAntesDeOtroMedio>>
  try {
    stripe = await revisarStripeAntesDeOtroMedio(i)
  } catch (error) {
    // Codex r1 #5: otra solicitud la resolvió mientras se le preguntaba a Stripe; eso es una repetición, no «no se aplicó nada».
    const ahora = await prisma.onlineOrderCardRefund.findFirst({ where: filaDeLaDevolucion, select: { status: true } })
    if (ahora?.status === R.RESOLVED) return { status: 'RESOLVED', replay: true }
    throw error
  }
  const out = await prisma.$transaction(async tx => {
    if (!(await lockExistingOrderForPayment(tx, { venueId: i.venueId, orderId }))) {
      throw new NotFoundError('Pedido no encontrado')
    }
    const row = await tx.onlineOrderCardRefund.findFirst({ where: filaDeLaDevolucion })
    if (!row) throw new NotFoundError('Reembolso no encontrado')
    if (row.status === R.RESOLVED) return { replay: true, row }
    const reversa = await tx.onlineOrderCardRefundReversal.findUnique({ where: { cardRefundId: row.id } })
    if (row.status !== R.REVERSED || !reversa || reversa.resolvedAt) {
      throw new ConflictError('Este reembolso no está pendiente de pagarse por otro medio.', 'CARD_REFUND_NOT_REVERSED')
    }
    // D668: se volvió REVERSED después de la lectura de arriba, sin preguntarle a Stripe: no se paga a ciegas.
    if (!stripe) {
      throw new ConflictError('El reembolso cambió mientras se resolvía. Intenta de nuevo.', 'CARD_REFUND_CHANGED')
    }
    // Otra vez con lo que Stripe contestó, ya bajo el candado: un reembolso suyo no cierra dos rebotes, ni uno que ya se anotó a mano.
    if (stripe.estado) await exigirMedioDelRebote(tx, row, i.method, stripe.estado)
    let cashDrawerEventId: string | null = null
    if (i.method === 'CASH') {
      // Varias cajas (D-M15): de la caja del aparato que paga; sin aparato (el panel), de la principal.
      const caja = await cajaDelCobroDeLaPeticion(tx, i.venueId)
      if (!deLiga || (await cajaAbiertaBloqueadaEnTx(tx, i.venueId, caja))) {
        cashDrawerEventId = await postPayOutInTx(tx, {
          venueId: i.venueId,
          caja,
          amount: fromStripeAmount(row.amountCents),
          reason: deLiga ? PAYOUT_REASON_LIGA : PAYOUT_REASON,
          idempotencyKey: `oocr-payout:${row.id}`,
          staffId: i.staffId,
          orderId,
        })
      }
    }
    const moved = await tx.onlineOrderCardRefund.updateMany({ where: { id: row.id, status: R.REVERSED }, data: { status: R.RESOLVED } })
    const resolved = await tx.onlineOrderCardRefundReversal.updateMany({
      where: { cardRefundId: row.id, resolvedAt: null },
      data: {
        resolvedMethod: i.method === 'STRIPE' ? 'CREDIT_CARD' : i.method,
        resolvedByStaffId: i.staffId,
        resolvedAt: now,
        resolvedNote: note,
        cashDrawerEventId,
      },
    })
    // Bajo el candado de la orden nadie más resuelve; si aun así cambió, se revierte todo (también la salida de caja).
    if (moved.count !== 1 || resolved.count !== 1)
      throw new ConflictError('El reembolso cambió mientras se resolvía.', 'CARD_REFUND_CHANGED')
    return { replay: false, row, cashDrawerEventId }
  }, ORDER_LOCK_WAIT_BUDGET)

  if (!out.replay) {
    void logAction({
      staffId: i.staffId,
      venueId: i.venueId,
      action: 'ONLINE_ORDER_CARD_REFUND_RESOLVED',
      entity: 'OnlineOrderCardRefund',
      entityId: i.cardRefundId,
      data: {
        orderId,
        method: i.method,
        amount: pesos(out.row.amountCents),
        note,
        cashDrawerEventId: 'cashDrawerEventId' in out ? out.cashDrawerEventId : null,
      },
    })
  }
  return { status: 'RESOLVED', replay: out.replay }
}

/** Las devoluciones a la tarjeta de un pedido (para el panel y el MCP), la más reciente primero; un pedido real trae un puñado. */
export const listCardRefunds = (venueId: string, orderId: string) => listar({ venueId, charge: { onlineOrder: { orderId } } })
/** hz:866db0a4:D5: las del cobro de una liga. */
export const listLigaCardRefunds = (venueId: string, paymentId: string) => listar({ venueId, paymentId })

async function listar(where: Prisma.OnlineOrderCardRefundWhereInput) {
  const rows = await prisma.onlineOrderCardRefund.findMany({
    where,
    include: { reversal: true },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: 50,
  })
  return rows.map(r => ({
    id: r.id,
    status: r.status,
    amount: pesos(r.amountCents),
    reason: r.reason,
    note: r.note,
    stripeRefundId: r.stripeRefundId,
    refundPaymentId: r.refundPaymentId,
    feeRefunded: r.feeRefundedCents == null ? null : pesos(r.feeRefundedCents),
    /** D661 (Task 6): `true` = se devolvió como saldo a favor en el negocio (nace RESOLVED, sin Stripe ni reversa), no a la tarjeta. */
    toStoreCredit: r.toStoreCredit,
    createdAt: r.createdAt.toISOString(),
    /** Sólo con `REVERSED`/`RESOLVED`: el panel ofrece «Devolver por otro medio» mientras `resolvedAt` sea null. */
    reversal: r.reversal
      ? {
          failureReason: r.reversal.failureReason,
          detectedAt: r.reversal.detectedAt.toISOString(),
          // Una liga que el negocio repitió directo en su Stripe se guarda «regresó a la tarjeta».
          resolvedMethod: r.reversal.resolvedMethod === 'CREDIT_CARD' ? ('STRIPE' as const) : r.reversal.resolvedMethod,
          resolvedAt: r.reversal.resolvedAt?.toISOString() ?? null,
          resolvedNote: r.reversal.resolvedNote,
        }
      : null,
  }))
}

/**
 * Aviso del endpoint Connect (`refund.created|updated|failed`). Nunca se confía en su contenido: con nuestra metadata sólo dispara
 * `advanceCardRefund` (que relee Stripe). Sin ella, si el PaymentIntent es de un cargo de pedido en línea y la devolución no es
 * nuestra, se hizo a mano en el Stripe del negocio: `MoneyAnomaly` y 🚨, sin escribir dinero.
 */
export async function handleStripeRefundEvent(event: VerifiedWebhookEvent): Promise<void> {
  const refund = (event.data ?? {}) as {
    id?: string
    amount?: number
    status?: string
    payment_intent?: string | { id?: string } | null
    metadata?: Record<string, string> | null
  }
  if (!refund.id) return
  if (refund.metadata?.type === 'online_order_refund') {
    const id = refund.metadata.cardRefundId
    const row = id
      ? await prisma.onlineOrderCardRefund.findUnique({
          where: { id },
          select: {
            id: true,
            venueId: true,
            merchantSnapshot: true,
            charge: { select: { id: true, venueId: true, merchantSnapshot: true } },
          },
        })
      : null
    if (!row) {
      logger.warn('⚠️ [OnlineOrderCardRefund] aviso de una devolución que no está aquí', { eventId: event.id, refundId: refund.id, id })
      return
    }
    // Codex r1 C2: de otra cuenta o de otro modo no se avanza nada; `advanceCardRefund` relee Stripe con los ids de la FILA.
    if (await isForeignStripeEvent(event, row.charge ?? row)) return
    await advanceCardRefund(row.id)
    return
  }
  const paymentIntentId = typeof refund.payment_intent === 'string' ? refund.payment_intent : (refund.payment_intent?.id ?? null)
  if (!paymentIntentId) return
  const charge = await prisma.onlineOrderCharge.findUnique({
    where: { paymentIntentId },
    select: { id: true, venueId: true, onlineOrderId: true, merchantSnapshot: true },
  })
  if (!charge) return
  if (await isForeignStripeEvent(event, charge)) return
  const ours = await prisma.onlineOrderCardRefund.findUnique({ where: { stripeRefundId: refund.id }, select: { id: true } })
  if (ours) return
  const inserted = await prisma.moneyAnomaly.createMany({
    data: [
      {
        category: 'ONLINE_ORDER_REFUND_OUTSIDE_AVOQADO',
        stripeEventId: `oocr:OUTSIDE:${refund.id}`,
        expectedState: { venueId: charge.venueId, chargeId: charge.id, onlineOrderId: charge.onlineOrderId },
        observedState: {
          refundId: refund.id,
          paymentIntentId,
          amount: typeof refund.amount === 'number' ? pesos(refund.amount) : null,
          status: refund.status ?? null,
          eventType: event.type,
        },
      },
    ],
    skipDuplicates: true,
  })
  if (inserted.count > 0) {
    logger.error('🚨 [OnlineOrderCardRefund] devolución hecha fuera de Avoqado sobre un pedido en línea', {
      venueId: charge.venueId,
      chargeId: charge.id,
      refundId: refund.id,
    })
  }
}
