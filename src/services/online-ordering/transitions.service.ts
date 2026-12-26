import {
  OnlineOrderChargeStatus,
  OnlineOrderPaymentMode,
  OnlineOrderStatus,
  OrderStatus,
  PaymentStatus,
  Prisma,
  TransactionStatus,
  type OnlineOrderRejectReason,
} from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { withDeadlockRetry, type TxConReintento } from '@/utils/serializableRetry'
import { exigirPinDeOperacionEnTx, pinGastadoEnSuLlave, type AutorizacionAtada } from '@/services/mobile/permission-override.mobile.service'
import { BadRequestError, NotFoundError } from '@/errors/AppError'
import { regresarPaqueteEnTx } from '@/services/credits/paqueteDelPedido'
import { logAction } from '@/services/dashboard/activity-log.service'
import { debeMarcarCocina } from '@/services/kds/kitchenDisplayStations'
import { armarComandasTrasCommit } from '@/services/kds/kitchenTicketAuthoring.service'
import { devolverCanjesDeVentaAnuladaEnTx, findLiveTerminalCharge } from '@/services/shared/orderCancelGuard'
import { ORDER_LOCK_WAIT_BUDGET, lockExistingOrderForPayment } from '@/services/shared/paymentShiftClaim'
import { releaseCharge } from './card/release.service'
import { announceCancelledElsewhere, syncOnlineOrdersOfCancelledOrders, type CancelledElsewhere } from './cancelledOrderSync'
import { despertarPasesTrasCommit } from './cortesiaDeFolio'
import { esVentaCerrada } from '@/services/shared/orderBalance'
import { esperaLlegada } from './alLlegar/visibilidad'
import { MAX_CART_LINES, OPEN_ORDER_STATUSES, PREPAID_MODES, estadoDeFolioPagado, haciaAfuera } from './constants'
import { notifyOrderEvent } from './notifications.service'
import { esperasDeSalida, tocaAlPagar, tocaPreparar } from './salida/tocaPreparar'
import { getSettings } from './settings.service'
import { emitOnlineOrderUpdated } from './traySocket'
import type { Reloj } from './types'

/**
 * D661 (Task 4): el estado real que «Entregado» no pisa: «No lo recogió» (`notPickedUpAt`, lo pone el corte del día), «Devolviendo…»
 * (`refundRequestedAt`) y «Devuelto» (`refundedAt`). Sólo viajan las puestas, y sólo en la respuesta de entregar y (Task 5) de «Listo».
 * hz:be9ff982:D1: con la del corte viaja `arrivedAt`, si llegó: se lee «Llegó · nadie marcó Entregado» (`marcaDelCorte`).
 * No excluye los de salida (ahí `arrivedAt` es cuando se soltaron a la barra): no llegan aquí, porque el corte sólo pone `notPickedUpAt` con la
 * tarjeta ya capturada y ésos se pagan en caja.
 */
type MarcasDeCierre<T> = { notPickedUpAt?: T; arrivedAt?: T; refundRequestedAt?: T; refundedAt?: T }
type MarcasLeidas = MarcasDeCierre<Date | null>
const marcasDeCierre = <T>(m: MarcasDeCierre<Date | null>, f: (d: Date) => T): MarcasDeCierre<T> => ({
  ...(m.notPickedUpAt ? { notPickedUpAt: f(m.notPickedUpAt), ...(m.arrivedAt ? { arrivedAt: f(m.arrivedAt) } : {}) } : {}),
  ...(m.refundRequestedAt ? { refundRequestedAt: f(m.refundRequestedAt) } : {}),
  ...(m.refundedAt ? { refundedAt: f(m.refundedAt) } : {}),
})
const MARCAS_SELECT = { notPickedUpAt: true, arrivedAt: true, refundRequestedAt: true, refundedAt: true } as const

export type TransitionResult =
  /** `unchanged`: ya estaba en ese estado y no se escribió nada (A12: entregar lo ya entregado). */
  /** `aplicadoAqui` (permisos 4d-2): el reenvío del MISMO PIN tras una respuesta perdida; ese PIN ya lo había hecho. */
  /** `sale` (hz:a5bfc2b4:D1): ya pagado, espera a esa hora para prepararse; por eso no trae `estimatedReadyAt`. */
  /** `refundedAt` (hz:a5bfc2b4:D1): se lo devolvieron completo antes de prepararlo; su `COMPLETED` es «Devuelto», no «Entregado». */
  | {
      outcome: 'OK'
      status: OnlineOrderStatus
      estimatedReadyAt?: string | null
      sale?: string
      refundedAt?: string
      unchanged?: true
      aplicadoAqui?: true
    }
  /** D661 (Task 4): al entregar, las marcas ISO del estado real (opcionales: una app vieja sólo lee `status`). */
  | ({ outcome: 'STALE'; status: OnlineOrderStatus | null } & MarcasDeCierre<string>)
  | { outcome: 'NOT_FOUND' }
  | { outcome: 'PAYMENT_REQUIRED' }
  | { outcome: 'HAS_PAYMENTS' }
  /** Fase 2: el banco está cobrando la tarjeta del pedido; nada lo mueve hasta saber el desenlace. */
  | { outcome: 'CONFIRMING_PAYMENT' }
  /** D661: un apartado de tarjeta de «Nadie» se abre (= se cobra) sólo desde una caja actualizada; nada se escribió ni se cobró. */
  | { outcome: 'OPEN_FROM_CAJA' }
  /** hz:be9ff982:D1: la captura registró el cobro de uno que espera a que ella llegue: pagado, sin aceptar. Nunca llega a una caja. */
  | { outcome: 'AWAITING_ARRIVAL' }

export type TransitionKind = 'ACCEPT' | 'REJECT' | 'EXPIRE' | 'CUSTOMER_CANCEL' | 'READY' | 'DELIVER' | 'ARRIVE' | 'DELIVER_LATE'

const OPEN_ORDER = [...OPEN_ORDER_STATUSES] as OrderStatus[]

/**
 * R1: cada transición del pedido en línea y lo que le hace a su `Order`.
 * - `from` → `to`: el CAS del `OnlineOrder`.
 * - `order.when` → `order.to`: la `Order` sólo se mueve desde esos estados. Aceptar sólo confirma una `PENDING` (nunca reabre
 *   una cobrada); «listo» sólo desde `CONFIRMED`/`PREPARING` (una cobrada no regresa a abierta); nada revive una cancelada.
 * - `cancels`: la transición cancela la cuenta; exige que no tenga dinero ni un cobro de terminal vivo (§C.6).
 */
const RULES: Record<
  TransitionKind,
  { from: OnlineOrderStatus[]; to: OnlineOrderStatus; order: { when: OrderStatus[]; to: OrderStatus }; cancels: boolean }
> = {
  ACCEPT: {
    from: [OnlineOrderStatus.PENDING_ACCEPTANCE],
    to: OnlineOrderStatus.ACCEPTED,
    order: { when: [OrderStatus.PENDING], to: OrderStatus.CONFIRMED },
    cancels: false,
  },
  REJECT: {
    from: [OnlineOrderStatus.PENDING_ACCEPTANCE],
    to: OnlineOrderStatus.REJECTED,
    order: { when: OPEN_ORDER, to: OrderStatus.CANCELLED },
    cancels: true,
  },
  EXPIRE: {
    from: [OnlineOrderStatus.PENDING_ACCEPTANCE],
    to: OnlineOrderStatus.EXPIRED,
    order: { when: OPEN_ORDER, to: OrderStatus.CANCELLED },
    cancels: true,
  },
  CUSTOMER_CANCEL: {
    from: [OnlineOrderStatus.PENDING_ACCEPTANCE],
    to: OnlineOrderStatus.CANCELLED_BY_CUSTOMER,
    order: { when: OPEN_ORDER, to: OrderStatus.CANCELLED },
    cancels: true,
  },
  READY: {
    from: [OnlineOrderStatus.ACCEPTED],
    to: OnlineOrderStatus.READY,
    order: { when: [OrderStatus.CONFIRMED, OrderStatus.PREPARING], to: OrderStatus.READY },
    cancels: false,
  },
  DELIVER: {
    from: [OnlineOrderStatus.READY, OnlineOrderStatus.ACCEPTED],
    to: OnlineOrderStatus.COMPLETED,
    order: { when: OPEN_ORDER, to: OrderStatus.COMPLETED },
    cancels: false,
  },
  // hz:be9ff982:D1: «Ya llegó» de uno ya pagado con tarjeta. Su venta quedó COMPLETED al cobrarse: se escribe igual para llevar la marca de
  // cocina, y si el panel la reabrió en «Editar» vuelve a cerrarse (si no, la cocina se quedaría sin comanda).
  ARRIVE: {
    from: [OnlineOrderStatus.AWAITING_ARRIVAL],
    to: OnlineOrderStatus.ACCEPTED,
    order: { when: [OrderStatus.COMPLETED, ...OPEN_ORDER], to: OrderStatus.COMPLETED },
    cancels: false,
  },
  // hz:be9ff982:D1: «Ya se entregó» del panel, de uno pagado con tarjeta que venció sin que nadie marcara la llegada.
  DELIVER_LATE: {
    from: [OnlineOrderStatus.AWAITING_ARRIVAL],
    to: OnlineOrderStatus.COMPLETED,
    order: { when: OPEN_ORDER, to: OrderStatus.COMPLETED },
    cancels: false,
  },
}

export type CasResult =
  | {
      r: 'OK'
      now: Date
      onlineOrderId: string
      orderNumber: string
      orderWritten: boolean
      /** M-7: el estado al que esta transición movió la cuenta, o `null` si no la escribió. */
      orderStatus: OrderStatus | null
      /**
       * hz:433063d4:D18: el estado del pedido en línea que dejó la transición. Casi siempre es el de su regla; sólo la aceptación de un
       * folio sin nada que preparar (sólo paquetes) lo deja «Entregado» en vez de «Por entregar». Uno de salida (hz:a5bfc2b4:D1) puede
       * quedar esperando su hora (`AWAITING_ARRIVAL`, con `sale`) o «Devuelto» (`COMPLETED`, con `devueltoDesde`).
       */
      onlineStatus: OnlineOrderStatus
      sale?: Date
      devueltoDesde?: OnlineOrderStatus
      /**
       * Fase 2: esta transición canceló (o, D661, aceptó una cuenta ya pagada por otro camino) y pasó el cargo AUTHORIZED → RELEASING;
       * el llamador libera la tarjeta tras el commit (si no, el conciliador libera todo cargo RELEASING).
       */
      releaseChargeId?: string
      /** S9: clientas con premio regresado; tras el commit se despierta su pase de Wallet (si no, lo manda el barrido). */
      clientasConPremio?: string[]
    }
  | ({
      r: 'STALE'
      now: Date
      status: OnlineOrderStatus | null
      deadlinePassed: boolean
      /** R2: lo que la sincronización cerró en esta transacción; se anuncia después del commit (I-1). */
      cancelledElsewhere?: CancelledElsewhere[]
      /** Fase 2: el cargo de tarjeta está en `CAPTURING`; no se escribió nada. */
      confirmingPayment?: true
    } & MarcasDeCierre<Date>)
  | { r: 'NOT_FOUND' }
  | { r: 'HAS_PAYMENTS' }
  | { r: 'PAYMENT_REQUIRED' }

/** M-1: la transición cancela pero la cuenta no se escribió: se lanza para que Postgres revierta también el CAS en línea. */
class OrderNotWritten extends Error {
  constructor(readonly now: Date) {
    super('la cuenta no se canceló')
  }
}

export interface CasArgs {
  kind: TransitionKind
  venueId: string
  orderId: string
  /** Una hora fija (pruebas, o quien ya la leyó bajo SU candado). Sin ella se lee `reloj` (o el reloj del sistema) bajo el candado. */
  now?: Date
  /** R52: el reloj del trabajo; se lee aquí, DESPUÉS del candado. */
  reloj?: Reloj
  onlineData: (now: Date) => Prisma.OnlineOrderUncheckedUpdateManyInput
  /**
   * Campos extra de la `Order` (marca de cocina, `completedAt`); van en la MISMA escritura que mueve su estado. Al aceptar una cuenta que
   * ya se cerró pagada, que no se reabre, van en una escritura aparte.
   */
  orderExtra?: (now: Date) => Prisma.OrderUncheckedUpdateManyInput
  /** Condición extra del CAS; recibe si la cuenta ya tiene dinero (un pedido cobrado no vence). */
  extraWhere?: (now: Date, hasMoney: boolean) => Prisma.OnlineOrderWhereInput
  /**
   * Shake al salir (hz:a5bfc2b4:D1): el plazo de HOY del pedido, leído (sólo leído) bajo el candado de la orden. Si no ha llegado, STALE y
   * no se escribe nada; si la transición gana, queda en su columna.
   */
  plazoDeHoy?: (tx: Prisma.TransactionClient) => Promise<Date>
  /** Fase 2: sólo la captura misma, que termina su propia aceptación o rechazo, corre con el cargo en `CAPTURING`. */
  allowCapturing?: true
  /**
   * D661 (R46): el rechazo `PAYMENT_FAILED` que pide un escritor INTERNO del cargo de tarjeta (cobro fallido, aviso de Stripe de
   * «cancelado»), que sella el cargo en la MISMA transacción. Sólo así se rechaza un apartado `CARD_ONLINE` sin aceptación.
   */
  porFalloDeCobro?: true
  /**
   * D662 parte 2 (v3): la transición la tocó una PERSONA. Si gana el CAS, guarda `staffAnsweredAt` con su `now`, en esta misma
   * transacción y SÓLO si estaba vacío: la primera respuesta nunca se pisa (Codex p2-r2 #4: el segundo «Aceptar» de una cuenta que
   * ya se pagó no mueve la hora del primero).
   */
  toquePersona?: true
  /** hz:00e03653:D9: quién rechazó; firma en la Bitácora los canjes que regresan. Sin él (venció, canceló la clienta) es del sistema. */
  staffId?: string | null
  /** Shake al salir (hz:a5bfc2b4:D1): «prepararlo ya»: un pagado de salida se suelta sin esperar su hora. */
  yaMismo?: true
}

/**
 * Un solo cambio de estado, bajo el candado de la orden, en la transacción que recibe: candado → reloj → relectura de
 * `OnlineOrder`, su cargo de tarjeta y la `Order` → reglas de la tabla `RULES` → CAS (`updateMany` con el estado esperado) → la
 * `Order` desde los estados permitidos. Si otro actor ganó, el CAS da 0 y no se toca nada más. M-1: lanza `OrderNotWritten`
 * cuando cancela sin poder cancelar la cuenta, para que quien abrió la transacción la revierta entera.
 */
export async function casTransitionInTx(tx: TxConReintento, a: CasArgs): Promise<CasResult> {
  const rule = RULES[a.kind]
  if (!(await lockExistingOrderForPayment(tx, { venueId: a.venueId, orderId: a.orderId }))) return { r: 'NOT_FOUND' }
  // R1: el reloj se toma DESPUÉS del candado: esperar la orden no puede convertir una aceptación vencida en válida. R52: también el
  // del trabajo (`reloj`), así lo escrito (`expiredAt`, `acceptedAt`…) es la hora de la escritura y no la del inicio de la pasada.
  const now = a.now ?? a.reloj?.() ?? new Date()
  const row = await tx.onlineOrder.findFirst({
    where: { orderId: a.orderId, venueId: a.venueId },
    select: {
      id: true,
      status: true,
      paymentMode: true,
      requiresAcceptance: true,
      acceptDeadlineAt: true,
      salidaDeReservaId: true,
      pickupDeadlineAt: true,
      noArrivalAt: true,
      ...MARCAS_SELECT,
      order: { select: { orderNumber: true, status: true, paymentStatus: true, paidAmount: true } },
    },
  })
  if (!row) return { r: 'NOT_FOUND' }
  const stale = (
    current: OnlineOrderStatus | null,
    deadlinePassed = false,
    marcas: MarcasLeidas = row,
  ): Extract<CasResult, { r: 'STALE' }> => ({
    r: 'STALE',
    now,
    status: current,
    deadlinePassed,
    ...(a.kind === 'DELIVER' || a.kind === 'READY' || a.kind === 'DELIVER_LATE' ? marcasDeCierre(marcas, d => d) : {}),
  })

  // Fase 2: mientras el banco cobra la tarjeta, nada mueve el pedido (ni lo sincroniza con una cancelación de otra vía): el
  // desenlace lo decide la captura, que corre con `allowCapturing`. Pagar al recoger no tiene cargo.
  const charge = await tx.onlineOrderCharge.findUnique({ where: { onlineOrderId: row.id }, select: { id: true, status: true } })
  if (charge?.status === OnlineOrderChargeStatus.CAPTURING && a.allowCapturing !== true) {
    return { ...stale(row.status), confirmingPayment: true }
  }

  // R2: la Order se canceló por otra vía (POS, panel, anular): el pedido se cierra con ella y nada lo revive ni lo «vence».
  if (row.order.status === OrderStatus.CANCELLED || row.order.status === OrderStatus.DELETED) {
    const cancelledElsewhere = await syncOnlineOrdersOfCancelledOrders(tx, { venueId: a.venueId, orderId: a.orderId }, now)
    const after = await tx.onlineOrder.findFirst({ where: { id: row.id }, select: { status: true } })
    return { ...stale(after?.status ?? null), cancelledElsewhere }
  }
  // Shake al salir (hz:a5bfc2b4:D1): aceptar es también lo único que saca de la espera a uno de salida. Uno con tarjeta en línea que
  // espera a que ella llegue tiene el mismo estado y no es de aquí.
  const deSalida = a.kind === 'ACCEPT' && row.salidaDeReservaId != null
  const esperaba = deSalida && row.status === OnlineOrderStatus.AWAITING_ARRIVAL
  // R46: un folio no se rechaza: se quita con «Cancelar folio» (§12, `orders:cancel-unpaid`). Un REJECTED de folio queda sólo por
  // datos que lo traigan. D661: la única excepción es el cobro fallido de un apartado de tarjeta, que lo pide el escritor del cargo.
  const rechazoPorCobro = a.porFalloDeCobro === true && row.paymentMode === OnlineOrderPaymentMode.CARD_ONLINE
  // hz:be9ff982:D1: el que espera a que ella llegue nació sin cobrar; sólo ese mismo cobro fallido lo cierra.
  const falloEnEspera = a.kind === 'REJECT' && rechazoPorCobro && esperaLlegada(row)
  if (!rule.from.includes(row.status) && !esperaba && !falloEnEspera) return stale(row.status)
  if (a.kind === 'REJECT' && row.requiresAcceptance === false && !rechazoPorCobro) return stale(row.status)
  // hz:be9ff982:D1: «Ya llegó» es sólo del que pagó con tarjeta, y antes de su plazo; al de salida, con el mismo estado, lo suelta su clase.
  if (a.kind === 'ARRIVE' && !(esperaLlegada(row) && row.pickupDeadlineAt && row.pickupDeadlineAt > now)) return stale(row.status)
  // «Ya se entregó» es de ese mismo pedido cuando su plazo ya pasó y quedó marcado: antes, lo suelta «Ya llegó».
  if (a.kind === 'DELIVER_LATE' && !(esperaLlegada(row) && row.noArrivalAt)) return stale(row.status)

  const hasMoney = row.order.paymentStatus !== PaymentStatus.PENDING || new Prisma.Decimal(row.order.paidAmount).gt(0)
  // R44: un folio cuyo abono se reembolsó completo (cuenta PARTIAL con dinero neto 0, leído aquí bajo el candado que también toman
  // los cobros y los reembolsos) se trata como «sin dinero» SÓLO para vencer: queda EXPIRED SIN cancelar su cuenta (la guarda
  // compartida no cancela una PARTIAL) y sale de «Por pagar». Si después llega dinero, `syncPaidClosedFolios` lo revive.
  const venceSinCancelar =
    a.kind === 'EXPIRE' &&
    row.requiresAcceptance === false &&
    row.order.paymentStatus === PaymentStatus.PARTIAL &&
    !(await netoCobradoPorCuenta(tx, [a.orderId])).get(a.orderId)?.gt(0)
  const cancela = rule.cancels && !venceSinCancelar
  if (rule.cancels) {
    // Ninguna cuenta con dinero —ni con un cobro de terminal en curso— se cancela desde aquí: misma regla que
    // `assertOrderCancellableUnderLock`, sin lanzar (el job y la bandeja necesitan un desenlace, no un error).
    if (hasMoney && !venceSinCancelar) return { r: 'HAS_PAYMENTS' }
    if (await findLiveTerminalCharge(tx, { venueId: a.venueId, orderId: a.orderId })) return { r: 'HAS_PAYMENTS' }
  }
  // D661 (Task 4 y 5): con la devolución reservada o hecha no se entrega (ni tarde), ni se marca «Listo», ni «Ya llegó»: responde su estado
  // real. Las escribe la devolución bajo ESTE candado de la orden, así que lo leído aquí vale hasta el CAS (el corte del día, que no lo
  // toma, cambia el estado y el CAS lo ve).
  const entregaOSuelta = a.kind === 'DELIVER' || a.kind === 'READY' || a.kind === 'ARRIVE' || a.kind === 'DELIVER_LATE'
  if (entregaOSuelta && (row.refundRequestedAt || row.refundedAt)) return stale(row.status)
  // Se entrega cuando YA se cobró, leído bajo el candado (el cobro lo hace el flujo normal de caja). M-2: falla CERRADO: sólo
  // un modo ya cobrado de antemano (`PREPAID_MODES`: la tarjeta en línea, que se captura al aceptar) se libra de exigirlo.
  // D661 (Ruling 25): la excepción es sólo de «Mi equipo»; un pedido con tarjeta de «Nadie» pasa por la MISMA regla de los folios.
  const yaCobradoDeAntemano = PREPAID_MODES.includes(row.paymentMode) && row.requiresAcceptance !== false
  if (a.kind === 'DELIVER' && !yaCobradoDeAntemano && row.order.paymentStatus !== PaymentStatus.PAID) {
    return { r: 'PAYMENT_REQUIRED' }
  }
  if ((a.kind === 'ARRIVE' || a.kind === 'DELIVER_LATE') && row.order.paymentStatus !== PaymentStatus.PAID) return { r: 'PAYMENT_REQUIRED' }

  // Un folio (`requiresAcceptance:false`, QR o liga) no se prepara sin pago: aceptar exige la venta cobrada (`esVentaCerrada`).
  if (a.kind === 'ACCEPT' && row.requiresAcceptance === false && !esVentaCerrada(row.order.paymentStatus)) {
    return { r: 'PAYMENT_REQUIRED' }
  }

  // hz:433063d4:D18: aceptar un folio sólo de paquetes lo deja «Entregado» (no hay nada que preparar): se lee bajo el candado. Una
  // cuenta sin renglón de paquete (todas las demás) da la `to` de la regla, como siempre.
  const items =
    a.kind === 'ACCEPT' && row.requiresAcceptance === false
      ? ((
          await tx.order.findFirst({
            where: { id: a.orderId, venueId: a.venueId },
            select: { items: { take: 2 * MAX_CART_LINES, select: { creditPackId: true } } },
          })
        )?.items ?? [])
      : null
  const pagado = items ? estadoDeFolioPagado(items) : rule.to
  const entregadoSinPreparar = pagado !== rule.to
  // Shake al salir (hz:a5bfc2b4:D1): el pagado espera su hora sin tocar la cuenta ni la cocina, y el devuelto completo se cierra sin
  // prepararse. La reserva sólo se lee: quien tiene la cuenta nunca espera por ella.
  const espera =
    deSalida && !entregadoSinPreparar
      ? (await esperasDeSalida(tx, [{ id: row.id, venueId: a.venueId, orderId: a.orderId, salidaDeReservaId: row.salidaDeReservaId }])).get(
          row.id,
        )
      : undefined
  const devuelto = espera?.devuelta === true
  const sigueEsperando = !!espera && !devuelto && a.yaMismo !== true && !(esperaba ? tocaPreparar(espera, now) : tocaAlPagar(espera, now))
  if (esperaba && sigueEsperando) return stale(row.status)
  const seAcepta = !devuelto && !sigueEsperando
  const to = devuelto ? OnlineOrderStatus.COMPLETED : sigueEsperando ? OnlineOrderStatus.AWAITING_ARRIVAL : pagado
  const plazo = await a.plazoDeHoy?.(tx)
  if (plazo && plazo > now) return stale(row.status)
  const cas = await tx.onlineOrder.updateMany({
    where: {
      id: row.id,
      status: esperaba || falloEnEspera ? row.status : { in: rule.from },
      ...(a.extraWhere?.(now, hasMoney) ?? {}),
      ...(venceSinCancelar ? { requiresAcceptance: false } : {}),
    },
    data: {
      status: to,
      ...(seAcepta ? a.onlineData(now) : {}),
      ...(espera && seAcepta ? { arrivedAt: now } : {}),
      ...(devuelto ? { completedAt: now, refundedAt: now } : {}),
      ...(entregadoSinPreparar ? { completedAt: now } : {}),
      ...(plazo ? { acceptDeadlineAt: plazo } : {}),
    },
  })
  if (cas.count !== 1) {
    // D661 (Task 4): con sus marcas: si el corte del día ganó, «Entregado» responde «No lo recogió», no éxito.
    const current = await tx.onlineOrder.findFirst({
      where: { id: row.id },
      select: { status: true, acceptDeadlineAt: true, ...MARCAS_SELECT },
    })
    return stale(current?.status ?? null, !!current && current.acceptDeadlineAt.getTime() <= now.getTime(), current ?? {})
  }
  if (a.toquePersona) {
    await tx.onlineOrder.updateMany({ where: { id: row.id, staffAnsweredAt: null }, data: { staffAnsweredAt: now } })
  }

  // 🔴 LEALTAD (hz:a8104ac8:D1): rechazar, vencer o cancelar el pedido anula su venta, y sus canjes vuelven al cliente como al
  // quitar el descuento. Después de ganar el CAS de la fila y antes de escribir la Order: si la Order no se escribe,
  // `OrderNotWritten` revierte también esta devolución (Codex r2).
  // S9 (P2-5): la cuenta es de folio, así que sus beneficios regresan y su fila se queda como cortesía. También con R44 (vence sin
  // cancelar su cuenta, decisión 15): la clienta no espera a que alguien la anule para recuperar su premio.
  const canjes = rule.cancels
    ? await devolverCanjesDeVentaAnuladaEnTx(tx, {
        venueId: a.venueId,
        orderId: a.orderId,
        staffId: a.staffId,
        camino: `pedidoEnLinea:${a.kind}`,
      })
    : null
  // hz:a5bfc2b4:D1: la salida pagada en la barra y devuelta completa se cierra sin prepararse: nunca la recibió, su crédito regresa.
  if (devuelto) {
    const { venueId, orderId } = a
    await regresarPaqueteEnTx(tx, { venueId, orderId, folio: row.order.orderNumber, porque: 'se devolvió' })
  }
  const extra: Prisma.OrderUncheckedUpdateManyInput = { ...(a.orderExtra?.(now) ?? {}) }
  const orderData: Prisma.OrderUncheckedUpdateManyInput = { status: rule.order.to, ...extra }
  // R44: vencer sin cancelar no escribe la cuenta (queda como la dejó el reembolso). Uno de salida que espera o que se devolvió, tampoco.
  const written =
    venceSinCancelar || !seAcepta
      ? { count: 0 }
      : await tx.order.updateMany({
          where: { id: a.orderId, venueId: a.venueId, status: { in: rule.order.when } },
          data: orderData,
        })
  // M-1: rechazar, vencer o cancelar sin cancelar la cuenta le diría al comensal «rechazado» o «vencido» con la venta viva
  // (p. ej. una cortesía ya cerrada sin dinero). Se revierte todo y se responde el estado vigente.
  if (cancela && written.count !== 1) throw new OrderNotWritten(now)
  const orderWritten = written.count === 1
  // La cuenta que ya se cerró pagada (la cobró la TPV, la liquidó el panel) no se reabre, pero el pedido aceptado sí se prepara: su marca
  // de cocina va aparte (hz:15ec4b14:D2). Nunca duplica: el armado sólo toma renglones sin comanda (`kitchenTicketAuthoring`).
  if (!orderWritten && to === OnlineOrderStatus.ACCEPTED && Object.keys(extra).length > 0) {
    await tx.order.updateMany({
      where: { id: a.orderId, venueId: a.venueId, status: { notIn: [OrderStatus.CANCELLED, OrderStatus.DELETED] } },
      data: extra,
    })
  }

  // Fase 2: cancelar suelta la tarjeta apartada. Se marca aquí, en la MISMA transacción; la liberación con el banco la hace el
  // llamador después del commit, y sólo si esta transición fue la que movió el cargo. D661 (3A, fix 1): aceptar SIN cobrarla una cuenta
  // que ya se pagó por otro camino también la suelta (como el `hasMoney` de la captura): un pedido aceptado nunca se queda con su
  // tarjeta apartada. La captura acepta con el cargo ya CAPTURED, así que este paso no la toca.
  let releaseChargeId: string | undefined
  const sueltaLaTarjeta = cancela || (a.kind === 'ACCEPT' && hasMoney)
  if (sueltaLaTarjeta && charge?.status === OnlineOrderChargeStatus.AUTHORIZED) {
    const released = await tx.onlineOrderCharge.updateMany({
      where: { id: charge.id, status: OnlineOrderChargeStatus.AUTHORIZED },
      data: { status: OnlineOrderChargeStatus.RELEASING },
    })
    if (released.count === 1) releaseChargeId = charge.id
  }
  return {
    r: 'OK',
    now,
    onlineOrderId: row.id,
    orderNumber: row.order.orderNumber,
    orderWritten,
    orderStatus: orderWritten ? rule.order.to : null,
    onlineStatus: to,
    ...(sigueEsperando && espera?.sale ? { sale: espera.sale } : {}),
    ...(devuelto ? { devueltoDesde: row.status } : {}),
    ...(releaseChargeId ? { releaseChargeId } : {}),
    ...(canjes?.clientasConPremio.length ? { clientasConPremio: canjes.clientasConPremio } : {}),
  }
}

/**
 * R44: dinero NETO de cada cuenta = Σ (amount + tipAmount) de sus `Payment` COMPLETED. Los reembolsos son filas NEGATIVAS (importe y
 * propina), así que restan solos: es lo cobrado menos lo devuelto de `summarizeRefunds`. Una consulta por lote (sin N+1); una
 * cuenta sin cobros no sale en el mapa (neto 0).
 */
export async function netoCobradoPorCuenta(
  db: Pick<Prisma.TransactionClient, 'payment'>,
  orderIds: string[],
): Promise<Map<string, Prisma.Decimal>> {
  if (orderIds.length === 0) return new Map()
  const filas = await db.payment.groupBy({
    by: ['orderId'],
    where: { orderId: { in: orderIds }, status: TransactionStatus.COMPLETED },
    _sum: { amount: true, tipAmount: true },
  })
  return new Map(filas.map(f => [f.orderId, new Prisma.Decimal(f._sum.amount ?? 0).plus(f._sum.tipAmount ?? 0)]))
}

/**
 * Escritura extra en la MISMA transacción, después del CAS (fase 2: el estado del cargo de tarjeta). Lanzar revierte todo. Lo que
 * devuelve sale (por `alConfirmar`) SÓLO del intento que hizo commit: nada se asigna afuera desde el cuerpo reintentable (R65 b).
 */
export type AfterCasInTx = (tx: TxConReintento, r: CasResult) => Promise<unknown>

/** `casTransitionInTx` en su propia transacción, con el presupuesto del candado de la orden. */
async function casTransition(a: CasArgs, afterCas?: AfterCasInTx, alConfirmar?: (valor: unknown) => void): Promise<CasResult> {
  let result: CasResult
  try {
    const hecho = await withDeadlockRetry(
      async tx => {
        const r = await casTransitionInTx(tx, a)
        const valor = afterCas ? await afterCas(tx, r) : undefined
        return { r, valor }
      },
      { etiqueta: 'casTransition', ...ORDER_LOCK_WAIT_BUDGET },
    )
    result = hecho.r
    // Ya con la transacción confirmada: el valor es el del intento ganador (un intento abortado por 40P01 no deja nada).
    alConfirmar?.(hecho.valor)
  } catch (error) {
    if (!(error instanceof OrderNotWritten)) throw error
    const current = await prisma.onlineOrder.findFirst({ where: { orderId: a.orderId, venueId: a.venueId }, select: { status: true } })
    return { r: 'STALE', now: error.now, status: current?.status ?? null, deadlinePassed: false }
  }

  // I-1: lo que cerró la sincronización de R2 se anuncia aquí, ya con la transacción confirmada y sólo si ganó el CAS de la fila.
  if (result.r === 'STALE' && result.cancelledElsewhere) announceCancelledElsewhere(result.cancelledElsewhere, result.now)
  if (result.r === 'OK') despertarPasesTrasCommit(a.venueId, result.clientasConPremio)
  return result
}

/**
 * Lo que anota una aceptación: la que queda esperando dice a qué hora sale; «Preparar ya», que alguien no esperó esa hora; y la que encontró
 * la venta devuelta, desde dónde se cerró.
 */
export const bitacoraDeAceptar = (r: Extract<CasResult, { r: 'OK' }>, minutes: number, yaMismo?: true) =>
  r.devueltoDesde
    ? { action: 'ONLINE_ORDER_CLOSED_AS_REFUNDED', data: { orderNumber: r.orderNumber, desde: r.devueltoDesde } }
    : {
        action: 'ONLINE_ORDER_ACCEPTED',
        data: {
          orderNumber: r.orderNumber,
          estimatedMinutes: minutes,
          ...(r.sale ? { sale: r.sale.toISOString() } : {}),
          ...(yaMismo ? { yaMismo } : {}),
        },
      }

export function settled(r: Exclude<CasResult, { r: 'OK' }>): TransitionResult {
  switch (r.r) {
    case 'STALE':
      return r.confirmingPayment
        ? { outcome: 'CONFIRMING_PAYMENT' }
        : { outcome: 'STALE', status: r.status && haciaAfuera(r.status), ...marcasDeCierre(r, d => d.toISOString()) }
    case 'NOT_FOUND':
      return { outcome: 'NOT_FOUND' }
    case 'HAS_PAYMENTS':
      return { outcome: 'HAS_PAYMENTS' }
    default:
      return { outcome: 'PAYMENT_REQUIRED' }
  }
}

export interface AcceptInput {
  venueId: string
  orderId: string
  staffId: string | null
  estimatedMinutes?: number
  now?: Date
  /** D661: una caja actualizada (rutas de la TPV y del POS, cuerpo explícito) abre un apartado de «Nadie». Abrirlo = cobrarlo. */
  abrirPagadoEnLinea?: true
  /**
   * D662 parte 2: la aceptación la tocó una PERSONA (las puertas de la caja, del panel y del MCP). Su transición ganadora guarda
   * `staffAnsweredAt` (la pausa sola la lee). Los caminos del sistema (conciliador, aviso de Stripe, folios) no la ponen.
   */
  porPersona?: true
  /**
   * Permisos 4e-1 (hz:1c2e2347:D7): el PIN de un gerente atado a «aceptar» ESTE pedido (ruta del POS). Con `requerido`, se gasta en la
   * transacción que acepta (o, con tarjeta, en la que pasa el cargo a cobrando) y la bitácora dice quién autorizó.
   */
  autorizacion?: AutorizacionAtada
}

/**
 * D662 parte 2 (v3): después del commit de la respuesta de una persona, el corte de la pausa sola sube (sólo si no hay pausa). Nunca
 * lanza ni se espera. Dinámico: la lectura de la tienda vive en `presence.service`, que no debe cargarse con esta máquina de estados.
 */
export function avanzarCorteTrasCommit(venueId: string): void {
  void import('./presence.service').then(m => m.avanzarCortePausaSola(venueId)).catch(() => undefined)
}

export async function prepMinutes(venueId: string, estimatedMinutes?: number): Promise<number> {
  const { defaultPrepMinutes } = await getSettings(venueId)
  return Math.min(240, Math.max(1, Math.round(estimatedMinutes ?? defaultPrepMinutes)))
}

/** Fase 2: un pedido pagado con tarjeta en línea se acepta cobrando la tarjeta (`acceptCardOnlineOrder`); pagar al recoger, igual que hoy. */
export async function acceptOnlineOrder(i: AcceptInput): Promise<TransitionResult> {
  // Permisos 4e-1 (hz:1c2e2347:D7): por cualquiera de los tres caminos, el reenvío del MISMO PIN tras una respuesta perdida.
  return siYaLoAplicoReleyendo(i, await aceptarPorSuCamino(i), ESTADOS_DE_ACEPTADO)
}

/** Shake al salir (hz:a5bfc2b4:D1): «Preparar ya»: aceptar uno de salida sin esperar su hora. Uno que no es de salida no existe aquí. */
export async function prepararYaMismo(i: AccionDePersona): Promise<TransitionResult> {
  const deSalida = await prisma.onlineOrder.count({ where: { orderId: i.orderId, venueId: i.venueId, salidaDeReservaId: { not: null } } })
  if (deSalida === 0) return { outcome: 'NOT_FOUND' }
  // Dinámico: `folios.service` importa esta máquina de estados.
  const { prepararFolioPagado } = await import('./folios.service')
  return siYaLoAplicoReleyendo(i, await prepararFolioPagado({ ...i, yaMismo: true }), ESTADOS_DE_ACEPTADO)
}

async function aceptarPorSuCamino(i: AcceptInput): Promise<TransitionResult> {
  // Permisos 4e-1 (hz:1c2e2347:D7): «abrirPagadoEnLinea» con PIN lo rechaza el esquema de la ruta del POS (acceptConPinSchema), la única
  // puerta que trae «autorizacion»; un PIN de aceptar nunca abre ni cobra.
  const card = await prisma.onlineOrder.count({
    where: { orderId: i.orderId, venueId: i.venueId, paymentMode: OnlineOrderPaymentMode.CARD_ONLINE },
  })
  if (card > 0) {
    // D661: el modo es el del pedido (se copió del borrador al confirmar). Un apartado de «Nadie» no se «acepta»: lo abre una caja.
    const nadie =
      (await prisma.onlineOrder.count({
        where: { orderId: i.orderId, venueId: i.venueId, paymentMode: OnlineOrderPaymentMode.CARD_ONLINE, requiresAcceptance: false },
      })) > 0
    if (nadie && i.abrirPagadoEnLinea !== true) return { outcome: 'OPEN_FROM_CAJA' }
    // Dinámico: el módulo de la captura importa esta máquina de estados.
    const { acceptCardOnlineOrder } = await import('./card/capture.service')
    // D661 + D662: abrir un apartado de «Nadie» no es «el personal contestó»: esa marca y la pausa sola son sólo de «Mi equipo».
    const { porPersona: _toque, ...sinToque } = i
    const r = await acceptCardOnlineOrder(nadie ? sinToque : i)
    return r.outcome === 'STALE' && r.status ? { ...r, status: haciaAfuera(r.status) } : r
  }
  // Tienda híbrida (decisión 18): aceptar un folio es pasarlo a «Por entregar» por el único camino (`prepararFolioPagado`).
  const folio = await prisma.onlineOrder.count({ where: { orderId: i.orderId, venueId: i.venueId, requiresAcceptance: false } })
  if (folio > 0) {
    // Dinámico: `folios.service` importa esta máquina de estados.
    const { prepararFolioPagado } = await import('./folios.service')
    return prepararFolioPagado(i)
  }
  return acceptWithoutCapture(i)
}

/** La aceptación de siempre, sin tocar ninguna tarjeta (pagar al recoger, o una cuenta que ya trae dinero de otro camino). */
export async function acceptWithoutCapture(i: AcceptInput): Promise<TransitionResult> {
  const minutes = await prepMinutes(i.venueId, i.estimatedMinutes)
  // Igual que el cobro: la marca de comanda sólo si hace falta (nunca lanza).
  const marcarCocina = await debeMarcarCocina(i.venueId, { orderId: i.orderId })
  // S11 (P2-4, R6): un pedido de «Mi equipo» que un beneficio dejó en $0 se cierra pagado en la MISMA transacción que lo acepta (no en
  // la que lo creó). Para cualquier otra cuenta, su CAS (`total = 0` y por pagar) no toca nada. Dinámico: `folios.service` importa esta
  // máquina de estados.
  const { cerrarFolioEnCeroEnTx, trasCerrarFolioEnCero } = await import('./folios.service')
  const confirmado: { cierre: Awaited<ReturnType<typeof cerrarFolioEnCeroEnTx>> | null } = { cierre: null }

  const r = await casTransition(
    {
      kind: 'ACCEPT',
      venueId: i.venueId,
      orderId: i.orderId,
      now: i.now,
      // Sin dinero, sólo antes de la hora límite (compite con el vencimiento por el mismo CAS). Un pedido ya cobrado no vence:
      // el job no lo toca (R1) y queda en la bandeja para aceptarlo.
      extraWhere: (now, hasMoney) => (hasMoney ? {} : { acceptDeadlineAt: { gt: now } }),
      onlineData: now => ({ acceptedAt: now, estimatedReadyAt: new Date(now.getTime() + minutes * 60_000) }),
      toquePersona: i.porPersona,
      // `kitchenPendingAt` es la marca que el barrido de comandas retoma si el armado de abajo falla; la pone la MISMA
      // escritura que confirma la orden (contrato de la columna).
      orderExtra: now => (marcarCocina ? { kitchenPendingAt: now } : {}),
    },
    async (tx, cas) => {
      if (cas.r !== 'OK') return null
      // Permisos 4e-1 (hz:1c2e2347:D7): el PIN se gasta con la aceptación, antes de cerrar en $0 (todo o nada en esta transacción).
      await pinYBitacoraEnTx(tx, i, 'ONLINE_ORDER_ACCEPTED', cas, { estimatedMinutes: minutes })
      return cerrarFolioEnCeroEnTx(tx, { venueId: i.venueId, orderId: i.orderId, marcarCocina, minutes, reloj: () => i.now ?? new Date() })
    },
    // Sólo el valor del intento que hizo commit (R65 b).
    valor => {
      confirmado.cierre = valor as typeof confirmado.cierre
    },
  )
  if (r.r === 'STALE' && r.status === OnlineOrderStatus.PENDING_ACCEPTANCE && r.deadlinePassed) {
    // R1: aceptar perdió por la hora. Se vence aquí mismo y se responde el estado real, no un confuso «por aceptar».
    const expired = await expireOnlineOrder({ venueId: i.venueId, orderId: i.orderId, now: r.now })
    return {
      outcome: 'STALE',
      status: expired.outcome === 'OK' ? OnlineOrderStatus.EXPIRED : 'status' in expired ? expired.status : r.status,
    }
  }
  if (r.r !== 'OK') return settled(r)
  if (i.porPersona) avanzarCorteTrasCommit(i.venueId)
  const aceptado = announceAccepted(
    { venueId: i.venueId, orderId: i.orderId, staffId: i.staffId, minutes, marcarCocina, bitacoraEnTx: i.autorizacion?.requerido },
    r,
  )
  if (confirmado.cierre) {
    trasCerrarFolioEnCero({ venueId: i.venueId, orderId: i.orderId, staffId: i.staffId, marcarCocina, minutes }, confirmado.cierre)
  }
  return aceptado
}

/** Lo de después del commit de una aceptación (comandas, bandeja, aviso al comensal, bitácora); la comparte la captura. */
export function announceAccepted(
  i: {
    venueId: string
    orderId: string
    staffId: string | null
    minutes: number
    marcarCocina: boolean
    /** Permisos 4e-1 (hz:1c2e2347:D7): con el PIN de un gerente la bitácora ya se escribió en la transacción (con quién autorizó). */
    bitacoraEnTx?: boolean
    /** Shake al salir (hz:a5bfc2b4:D1): fue «Preparar ya». */
    yaMismo?: true
  },
  r: Extract<CasResult, { r: 'OK' }>,
): TransitionResult {
  // hz:433063d4:D18: un folio sólo de paquetes ya quedó «Entregado» (`r.onlineStatus`): sin comanda y sin el aviso de «Aceptado, lo
  // estamos preparando» (mentiría; y su plantilla de WhatsApp necesitaría la aprobación de Meta). Igual el que espera su hora: sólo el
  // evento, para que las cajas relean.
  const estado = r.onlineStatus ?? OnlineOrderStatus.ACCEPTED
  const sinPreparar = estado !== OnlineOrderStatus.ACCEPTED
  if (i.marcarCocina && !sinPreparar) void armarComandasTrasCommit(i.venueId, i.orderId, 'ROUND')
  emitOnlineOrderUpdated({
    venueId: i.venueId,
    orderId: i.orderId,
    orderNumber: r.orderNumber,
    onlineStatus: haciaAfuera(estado),
    orderStatus: r.orderStatus,
    now: r.now,
  })
  if (!sinPreparar) void notifyOrderEvent(i.orderId, 'ACCEPTED')
  if (!i.bitacoraEnTx)
    void logAction({
      staffId: i.staffId,
      venueId: i.venueId,
      entity: 'OnlineOrder',
      entityId: r.onlineOrderId,
      ...bitacoraDeAceptar(r, i.minutes, i.yaMismo),
    })
  if (r.sale) return { outcome: 'OK', status: haciaAfuera(estado), sale: r.sale.toISOString() }
  if (r.devueltoDesde) return { outcome: 'OK', status: estado, refundedAt: r.now.toISOString() }
  return {
    outcome: 'OK',
    status: estado,
    estimatedReadyAt: new Date(r.now.getTime() + i.minutes * 60_000).toISOString(),
  }
}

export async function rejectOnlineOrder(i: {
  venueId: string
  orderId: string
  staffId: string | null
  reason: OnlineOrderRejectReason
  note?: string | null
  now?: Date
  /** Fase 2, sólo la captura fallida: rechaza con el cargo en `CAPTURING`. */
  allowCapturing?: true
  /** Fase 2: lo que el cargo escribe en la MISMA transacción (captura fallida, aviso de Stripe de «cancelado»). */
  afterCas?: AfterCasInTx
  /** Después del commit: recibe lo que devolvió `afterCas` en el intento que confirmó. */
  alConfirmar?: (valor: unknown) => void
  /** D661 (R46): sólo los escritores internos del cargo; vale con `PAYMENT_FAILED` y con `afterCas` (el sello en la misma tx). */
  porFalloDeCobro?: true
  /** D662 parte 2: lo rechazó una PERSONA (caja, panel, TPV, MCP): su transición ganadora guarda `staffAnsweredAt` (una vez). */
  porPersona?: true
  /** Permisos 4e-1 (hz:1c2e2347:D7): el PIN de un gerente atado a «rechazar» ESTE pedido (ruta del POS); nunca lo traen los internos. */
  autorizacion?: AutorizacionAtada
}): Promise<TransitionResult> {
  const porFalloDeCobro = i.porFalloDeCobro === true && i.reason === 'PAYMENT_FAILED' && !!i.afterCas
  // Si falló la tarjeta, lo rechazó el cobro y no quien tocó «Aceptar».
  const staffId = i.reason === 'PAYMENT_FAILED' ? null : i.staffId
  // Permisos 4e-1 (hz:1c2e2347:D7): con el PIN, se gasta (con su bitácora) en la MISMA transacción del rechazo, antes de lo que escriba el
  // cargo; lo que éste devuelve sigue llegando igual a `alConfirmar`.
  const conPin = i.autorizacion?.requerido === true
  const afterCas: AfterCasInTx | undefined = conPin
    ? async (tx, cas) => {
        if (cas.r === 'OK') await pinYBitacoraEnTx(tx, i, 'ONLINE_ORDER_REJECTED', cas, { reason: i.reason, note: i.note ?? null })
        return i.afterCas ? i.afterCas(tx, cas) : undefined
      }
    : i.afterCas
  const r = await casTransition(
    {
      kind: 'REJECT',
      venueId: i.venueId,
      orderId: i.orderId,
      now: i.now,
      allowCapturing: i.allowCapturing,
      ...(porFalloDeCobro ? { porFalloDeCobro: true as const } : {}),
      onlineData: now => ({ rejectedAt: now, rejectReason: i.reason, rejectNote: i.note ?? null }),
      toquePersona: i.porPersona,
      staffId,
    },
    afterCas,
    i.alConfirmar,
  )
  if (r.r !== 'OK') return siYaLoAplicoReleyendo(i, settled(r), [OnlineOrderStatus.REJECTED])
  if (i.porPersona) avanzarCorteTrasCommit(i.venueId)
  if (r.releaseChargeId) await releaseCharge(r.releaseChargeId)

  emitOnlineOrderUpdated({
    venueId: i.venueId,
    orderId: i.orderId,
    orderNumber: r.orderNumber,
    onlineStatus: OnlineOrderStatus.REJECTED,
    orderStatus: r.orderStatus,
    now: r.now,
  })
  void notifyOrderEvent(i.orderId, 'REJECTED')
  if (!conPin)
    void logAction({
      staffId,
      venueId: i.venueId,
      action: 'ONLINE_ORDER_REJECTED',
      entity: 'OnlineOrder',
      entityId: r.onlineOrderId,
      data: { orderNumber: r.orderNumber, reason: i.reason, note: i.note ?? null },
    })
  return { outcome: 'OK', status: OnlineOrderStatus.REJECTED }
}

export async function expireOnlineOrder(i: {
  venueId: string
  orderId: string
  now?: Date
  reloj?: Reloj
  /** Shake al salir (hz:a5bfc2b4:D1): sólo `ajustarSalidas`. Manda sobre la columna, que puede ser de una clase que ya cambió de hora. */
  plazoDeHoy?: CasArgs['plazoDeHoy']
}): Promise<TransitionResult> {
  const r = await casTransition({
    kind: 'EXPIRE',
    venueId: i.venueId,
    orderId: i.orderId,
    now: i.now,
    reloj: i.reloj,
    extraWhere: now => (i.plazoDeHoy ? {} : { acceptDeadlineAt: { lte: now } }),
    plazoDeHoy: i.plazoDeHoy,
    onlineData: now => ({ expiredAt: now }),
  })
  if (r.r !== 'OK') return settled(r)
  if (r.releaseChargeId) await releaseCharge(r.releaseChargeId)

  emitOnlineOrderUpdated({
    venueId: i.venueId,
    orderId: i.orderId,
    orderNumber: r.orderNumber,
    onlineStatus: OnlineOrderStatus.EXPIRED,
    orderStatus: r.orderStatus,
    now: r.now,
  })
  void notifyOrderEvent(i.orderId, 'EXPIRED')
  void logAction({
    staffId: null,
    venueId: i.venueId,
    action: 'ONLINE_ORDER_EXPIRED',
    entity: 'OnlineOrder',
    entityId: r.onlineOrderId,
    data: { orderNumber: r.orderNumber },
  })
  // D662 parte 2: si con este vencimiento la tienda quedó pausada sola, queda en la bitácora (sólo registro; nunca lanza). Dinámico:
  // la lectura de la tienda vive en `presence.service`, que no debe cargarse con esta máquina de estados.
  void import('./presence.service').then(m => m.registrarSiLaPausoSola(i.venueId, r.onlineOrderId)).catch(() => undefined)
  return { outcome: 'OK', status: OnlineOrderStatus.EXPIRED }
}

/** Permisos 4d-2: una acción de la caja, con el PIN de un gerente si quien la hace no tiene el permiso. */
export type AccionDePersona = { venueId: string; orderId: string; staffId: string | null; now?: Date; autorizacion?: AutorizacionAtada }

/**
 * Permisos 4d-2 (hz:a3cf9914:D28): con el PIN de un gerente (`requerido`), en la MISMA transacción que cambia el pedido: se gasta el PIN
 * y se escribe la bitácora de siempre con quién autorizó. Si el PIN no sirve, lanza y no queda nada. Sin PIN, la bitácora sigue siendo
 * la de después del commit (`logAction`). Permisos 4e-1 (hz:1c2e2347:D7): `extra` = lo que la bitácora de esa acción ya lleva hoy
 * (minutos al aceptar; motivo y nota al rechazar); la usan también la aceptación con tarjeta y la de un folio.
 */
export async function pinYBitacoraEnTx(
  tx: Prisma.TransactionClient,
  i: AccionDePersona,
  action: string,
  cambio: { onlineOrderId: string; orderNumber: string },
  extra: Prisma.InputJsonObject = {},
): Promise<void> {
  if (!i.autorizacion?.requerido) return
  const autorizadoPor = await exigirPinDeOperacionEnTx(tx, i.venueId, i.autorizacion)
  await tx.activityLog.create({
    data: {
      action,
      entity: 'OnlineOrder',
      entityId: cambio.onlineOrderId,
      staffId: i.staffId,
      venueId: i.venueId,
      data: { orderNumber: cambio.orderNumber, ...extra, autorizadoPor },
    },
  })
}

/**
 * El MISMO PIN ya hizo esta acción (respuesta perdida): el éxito de la primera vez, con el estado de hoy. Si después se devolvió o quedó
 * «No lo recogió», manda el aviso de hoy («No lo entregues»), no el éxito viejo (Codex plan r3 nuevo #3).
 */
async function siYaLoAplicoConElResultado(i: AccionDePersona, r: TransitionResult): Promise<TransitionResult> {
  if (r.outcome === 'STALE' && (r.notPickedUpAt || r.refundRequestedAt || r.refundedAt)) return r
  const sinCambio = r.outcome === 'STALE' || (r.outcome === 'OK' && r.unchanged)
  if (!sinCambio || !r.status || !i.autorizacion || !(await pinGastadoEnSuLlave(prisma, i.venueId, i.autorizacion))) return r
  return { outcome: 'OK', status: r.status, aplicadoAqui: true }
}

/** Permisos 4e-1 (hz:1c2e2347:D7): lo que «aceptar» deja (o a donde sigue después sin dejar de haber sido aceptado). */
const ESTADOS_DE_ACEPTADO: OnlineOrderStatus[] = [
  OnlineOrderStatus.AWAITING_ARRIVAL,
  OnlineOrderStatus.ACCEPTED,
  OnlineOrderStatus.READY,
  OnlineOrderStatus.COMPLETED,
]

/**
 * Permisos 4e-1 (hz:1c2e2347:D7): «Aceptar» (también «Preparar ya») y «Rechazar». No cambió nada (STALE) y el MISMO PIN ya gastó su llave:
 * el éxito de la primera vez, pero SÓLO si el pedido sigue en un estado de esa acción y sin «No lo recogió» ni devolución (se relee: con
 * tarjeta la respuesta no trae las marcas). Si no (la captura falló después, se venció, se devolvió), el 409 de hoy.
 */
async function siYaLoAplicoReleyendo(i: AccionDePersona, r: TransitionResult, estados: OnlineOrderStatus[]): Promise<TransitionResult> {
  if (r.outcome !== 'STALE' || !i.autorizacion) return r
  const hoy = await prisma.onlineOrder.findFirst({
    where: { orderId: i.orderId, venueId: i.venueId },
    select: { status: true, ...MARCAS_SELECT },
  })
  if (!hoy || !estados.includes(hoy.status) || hoy.notPickedUpAt || hoy.refundRequestedAt || hoy.refundedAt) return r
  if (!(await pinGastadoEnSuLlave(prisma, i.venueId, i.autorizacion))) return r
  return { outcome: 'OK', status: haciaAfuera(hoy.status), aplicadoAqui: true }
}

export async function markOnlineOrderReady(i: AccionDePersona): Promise<TransitionResult> {
  const r = await casTransition(
    {
      kind: 'READY',
      venueId: i.venueId,
      orderId: i.orderId,
      now: i.now,
      onlineData: now => ({ readyAt: now }),
    },
    async (tx, c) => (c.r === 'OK' ? pinYBitacoraEnTx(tx, i, 'ONLINE_ORDER_READY', c) : undefined),
  )
  if (r.r !== 'OK') return siYaLoAplicoConElResultado(i, settled(r))

  emitOnlineOrderUpdated({
    venueId: i.venueId,
    orderId: i.orderId,
    orderNumber: r.orderNumber,
    onlineStatus: OnlineOrderStatus.READY,
    orderStatus: r.orderStatus,
    now: r.now,
  })
  void notifyOrderEvent(i.orderId, 'READY')
  if (!i.autorizacion?.requerido)
    void logAction({
      staffId: i.staffId,
      venueId: i.venueId,
      action: 'ONLINE_ORDER_READY',
      entity: 'OnlineOrder',
      entityId: r.onlineOrderId,
      data: { orderNumber: r.orderNumber },
    })
  return { outcome: 'OK', status: OnlineOrderStatus.READY }
}

export async function markOnlineOrderDelivered(i: AccionDePersona): Promise<TransitionResult> {
  const r = await casTransition(
    {
      kind: 'DELIVER',
      venueId: i.venueId,
      orderId: i.orderId,
      now: i.now,
      onlineData: now => ({ completedAt: now }),
      // El cobro normalmente ya dejó la Order completada con su `completedAt` real: sólo se completa la que siga abierta.
      orderExtra: now => ({ completedAt: now }),
    },
    async (tx, c) => (c.r === 'OK' ? pinYBitacoraEnTx(tx, i, 'ONLINE_ORDER_COLLECTED', c) : undefined),
  )
  // A12: «entregado» sobre lo que ya se entregó (la bandeja o el job lo cerraron al quedar pagado, o fue un doble toque) es
  // éxito: la caja pidió justo ese estado. Nada se escribe ni se audita otra vez. D661 (Task 4): un cierre que NO fue entrega
  // («No lo recogió», «Devuelto») no es éxito: va como STALE con sus marcas (409 con el estado real).
  if (r.r === 'STALE' && r.status === OnlineOrderStatus.COMPLETED && !r.notPickedUpAt && !r.refundRequestedAt && !r.refundedAt) {
    return siYaLoAplicoConElResultado(i, { outcome: 'OK', status: OnlineOrderStatus.COMPLETED, unchanged: true })
  }
  if (r.r !== 'OK') return siYaLoAplicoConElResultado(i, settled(r))

  emitOnlineOrderUpdated({
    venueId: i.venueId,
    orderId: i.orderId,
    orderNumber: r.orderNumber,
    onlineStatus: OnlineOrderStatus.COMPLETED,
    orderStatus: r.orderStatus,
    now: r.now,
  })
  if (!i.autorizacion?.requerido)
    void logAction({
      staffId: i.staffId,
      venueId: i.venueId,
      action: 'ONLINE_ORDER_COLLECTED',
      entity: 'OnlineOrder',
      entityId: r.onlineOrderId,
      data: { orderNumber: r.orderNumber },
    })
  return { outcome: 'OK', status: OnlineOrderStatus.COMPLETED }
}

export async function cancelOnlineOrderByCustomer(i: { venueId: string; trackingToken: string; now?: Date }): Promise<TransitionResult> {
  const found = await prisma.onlineOrder.findUnique({
    where: { trackingToken: i.trackingToken },
    select: { orderId: true, venueId: true },
  })
  // El token vale sólo dentro del venue de la URL.
  if (!found || found.venueId !== i.venueId) return { outcome: 'NOT_FOUND' }

  const r = await casTransition({
    kind: 'CUSTOMER_CANCEL',
    venueId: i.venueId,
    orderId: found.orderId,
    now: i.now,
    onlineData: now => ({ cancelledAt: now, cancelledBy: 'CUSTOMER' }),
  })
  if (r.r !== 'OK') return settled(r)
  if (r.releaseChargeId) await releaseCharge(r.releaseChargeId)

  emitOnlineOrderUpdated({
    venueId: i.venueId,
    orderId: found.orderId,
    orderNumber: r.orderNumber,
    onlineStatus: OnlineOrderStatus.CANCELLED_BY_CUSTOMER,
    orderStatus: r.orderStatus,
    now: r.now,
  })
  // H9 (r2): sólo el ganador de la transición avisa; la página de seguimiento ya lo muestra, el correo lo confirma.
  void notifyOrderEvent(found.orderId, 'CANCELLED')
  void logAction({
    staffId: null,
    venueId: i.venueId,
    action: 'ONLINE_ORDER_CANCELLED_BY_CUSTOMER',
    entity: 'OnlineOrder',
    entityId: r.onlineOrderId,
    data: { orderNumber: r.orderNumber },
  })
  return { outcome: 'OK', status: OnlineOrderStatus.CANCELLED_BY_CUSTOMER }
}

/** El CAS del pedido perdió dentro de la cancelación existente: se lanza para que ESA transacción se revierta entera. */
class OnlineOrderChangedDuringCancel extends Error {}

const STAFF_CANCELLABLE: OnlineOrderStatus[] = [OnlineOrderStatus.ACCEPTED, OnlineOrderStatus.READY]

/**
 * T13: además, un FOLIO por pagar (`PENDING_ACCEPTANCE` con `requiresAcceptance === false`, la clienta pidió y paga en caja) se
 * puede cancelar por personal. Un pedido de «Mi equipo» por aceptar no: ése se acepta o se rechaza. Una sola condición, la
 * misma en la lectura y en el CAS de dentro de la transacción.
 */
const STAFF_CANCELLABLE_WHERE = {
  OR: [{ status: { in: STAFF_CANCELLABLE } }, { status: OnlineOrderStatus.PENDING_ACCEPTANCE, requiresAcceptance: false }],
}

/**
 * R1: cancelar por personal NO escribe la `Order` a mano. Reutiliza `cancelOrder` de `order.mobile.service.ts` —candado de
 * cocina → orden (`lockTableOrderScope`), retiro de comandas, `assertOrderCancellableUnderLock` (sin dinero ni cobro vivo) y
 * los avisos de después del commit— y hace el CAS del pedido en línea con su gancho `dentroDeLaTx`, en la MISMA transacción.
 * Se pasa `reason` vacío a propósito: con motivo, la cancelación existente sobrescribe `specialRequests`, que aquí es la nota
 * del comensal. En 1a la cancelación por personal no lleva motivo (el `ActivityLog` de abajo sólo registra el folio).
 */
export async function cancelOnlineOrderByStaff(i: AccionDePersona): Promise<TransitionResult> {
  const row = await prisma.onlineOrder.findFirst({
    where: { orderId: i.orderId, venueId: i.venueId },
    select: { id: true, status: true, requiresAcceptance: true, salidaDeReservaId: true, order: { select: { orderNumber: true } } },
  })
  if (!row) return { outcome: 'NOT_FOUND' }
  // Shake al salir (hz:a5bfc2b4:D1): el que espera su hora ya se pagó: se reembolsa, no se cancela.
  if (row.status === OnlineOrderStatus.AWAITING_ARRIVAL && row.salidaDeReservaId) return { outcome: 'HAS_PAYMENTS' }
  const cancellable =
    STAFF_CANCELLABLE.includes(row.status) || (row.status === OnlineOrderStatus.PENDING_ACCEPTANCE && row.requiresAcceptance === false)
  if (!cancellable) return siYaLoAplicoConElResultado(i, { outcome: 'STALE', status: haciaAfuera(row.status) })

  const { cancelOrder } = await import('@/services/mobile/order.mobile.service')
  let cancelledAt = i.now ?? new Date()
  try {
    await cancelOrder(i.venueId, i.orderId, undefined, i.staffId ?? undefined, async tx => {
      cancelledAt = i.now ?? new Date() // ya con el candado de la orden
      const cas = await tx.onlineOrder.updateMany({
        where: { id: row.id, ...STAFF_CANCELLABLE_WHERE },
        data: { status: OnlineOrderStatus.CANCELLED_BY_STAFF, cancelledAt, cancelledBy: i.staffId ?? 'STAFF' },
      })
      if (cas.count !== 1) throw new OnlineOrderChangedDuringCancel()
      // Después de las guardas de la cancelación (dinero, cobro vivo): un folio que no se puede cancelar nunca gasta el PIN.
      await pinYBitacoraEnTx(tx, i, 'ONLINE_ORDER_CANCELLED_BY_STAFF', { onlineOrderId: row.id, orderNumber: row.order.orderNumber })
    })
  } catch (error) {
    if (error instanceof OnlineOrderChangedDuringCancel) {
      const current = await prisma.onlineOrder.findFirst({ where: { id: row.id }, select: { status: true } })
      return siYaLoAplicoConElResultado(i, { outcome: 'STALE', status: current && haciaAfuera(current.status) })
    }
    // La guarda existente responde 400 cuando la cuenta ya tiene dinero: el camino es reembolsar y luego cancelar.
    if (error instanceof BadRequestError) return { outcome: 'HAS_PAYMENTS' }
    if (error instanceof NotFoundError) return { outcome: 'NOT_FOUND' }
    throw error // p. ej. 409 ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE: las apps ya lo conocen
  }

  emitOnlineOrderUpdated({
    venueId: i.venueId,
    orderId: i.orderId,
    orderNumber: row.order.orderNumber,
    onlineStatus: OnlineOrderStatus.CANCELLED_BY_STAFF,
    // Sin `orderStatus`: la cuenta la canceló `cancelOrder`, que ya publica su propio aviso de cancelación.
    now: cancelledAt,
  })
  void notifyOrderEvent(i.orderId, 'CANCELLED')
  if (!i.autorizacion?.requerido)
    void logAction({
      staffId: i.staffId,
      venueId: i.venueId,
      action: 'ONLINE_ORDER_CANCELLED_BY_STAFF',
      entity: 'OnlineOrder',
      entityId: row.id,
      data: { orderNumber: row.order.orderNumber },
    })
  return { outcome: 'OK', status: OnlineOrderStatus.CANCELLED_BY_STAFF }
}
