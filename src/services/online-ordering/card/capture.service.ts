// src/services/online-ordering/card/capture.service.ts
/**
 * Fase 2 — aceptar un pedido pagado con tarjeta en línea COBRA la tarjeta apartada, una sola vez:
 *   1. transacción corta bajo el candado de la orden: cargo `AUTHORIZED → CAPTURING` (sólo uno gana);
 *   2. `capture` con Stripe FUERA de toda transacción, con la clave `online-order:<orderId>:capture` y la comisión congelada;
 *   3. `finishCapture`: en UNA transacción el cargo `CAPTURED`, el `Payment`, la cuenta pagada y la aceptación. El que espera a que ella
 *      llegue (hz:be9ff982:D1) se cobró al pedir: queda pagado y cerrado, sin aceptar; su comanda y su inventario salen en «Ya llegó».
 * Si la respuesta se pierde, el cargo se queda `CAPTURING` («Confirmando el pago») y nada más mueve el pedido hasta que esto o el
 * conciliador (tarea 7) sepan el desenlace. Nunca hay un `Payment` sobre un pedido que no quedó aceptado o esperándola.
 */
import {
  OnlineOrderChargeStatus,
  OnlineOrderRejectReason,
  OnlineOrderStatus,
  OrderStatus,
  PaymentStatus,
  Prisma,
  type OnlineOrderCharge,
} from '@prisma/client'
import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { logAction } from '@/services/dashboard/activity-log.service'
import { alQuedarPagadaEnTx } from '@/services/creditPacks/entregaDelFolio'
import { applySalePosting, createSalePostingInTx } from '@/services/inventory/inventoryPosting.service'
import { debeMarcarCocina } from '@/services/kds/kitchenDisplayStations'
import { getProvider } from '@/services/payments/provider-registry'
import type { AuthorizationState, ProviderRequestLimits } from '@/services/payments/providers/provider.interface'
import { fromStripeAmount, toStripeAmount } from '@/services/payments/providers/money'
import { ORDER_LOCK_WAIT_BUDGET, lockExistingOrderForPayment } from '@/services/shared/paymentShiftClaim'
import { avisarDineroEnSucursalSinVentas, declararSinVentaNuevaEnTx } from '@/services/shared/dineroYaRecibido'
import { assertVenueSalesEnabledInTx } from '@/utils/ventasApagadas'
import {
  acceptWithoutCapture,
  announceAccepted,
  avanzarCorteTrasCommit,
  casTransitionInTx,
  expireOnlineOrder,
  pinYBitacoraEnTx,
  prepMinutes,
  rejectOnlineOrder,
  type AcceptInput,
  type CasResult,
  type TransitionResult,
} from '../transitions.service'
import { esperaLlegada } from '../alLlegar/visibilidad'
import { haciaAfuera } from '../constants'
import { captureKey, cardPaymentData } from './capturedPayment'
import { chargeMerchant } from './merchant'
import { releaseCharge } from './release.service'

type Plan =
  | { do: 'ANSWER'; result: TransitionResult }
  | { do: 'ACCEPT_WITHOUT_CAPTURE'; releaseChargeId?: string }
  | { do: 'REJECT_PAYMENT_FAILED'; releaseChargeId?: string }
  | { do: 'EXPIRE'; now: Date }
  | { do: 'CAPTURE'; charge: OnlineOrderCharge }

const rejectedForPayment = async (i: AcceptInput): Promise<TransitionResult> => {
  // Permisos 4e-1 (hz:1c2e2347:D7): este rechazo lo decide el cobro, no la persona: el PIN de «aceptar» no se gasta aquí (queda libre).
  const { autorizacion: _pin, ...sinPin } = i
  const r = await rejectOnlineOrder({ ...sinPin, reason: OnlineOrderRejectReason.PAYMENT_FAILED })
  return r.outcome === 'OK' ? { outcome: 'STALE', status: OnlineOrderStatus.REJECTED } : r
}

export async function acceptCardOnlineOrder(i: AcceptInput): Promise<TransitionResult> {
  const minutes = await prepMinutes(i.venueId, i.estimatedMinutes)

  const plan = await prisma.$transaction(async (tx): Promise<Plan> => {
    if (!(await lockExistingOrderForPayment(tx, { venueId: i.venueId, orderId: i.orderId }))) {
      return { do: 'ANSWER', result: { outcome: 'NOT_FOUND' } }
    }
    const now = i.now ?? new Date() // R1: el reloj, después del candado
    const row = await tx.onlineOrder.findFirst({
      where: { orderId: i.orderId, venueId: i.venueId },
      select: {
        id: true,
        status: true,
        acceptDeadlineAt: true,
        charge: true,
        order: { select: { status: true, total: true, paymentStatus: true, paidAmount: true, orderNumber: true } },
      },
    })
    if (!row) return { do: 'ANSWER', result: { outcome: 'NOT_FOUND' } }
    const charge = row.charge
    if (charge?.status === OnlineOrderChargeStatus.CAPTURING) return { do: 'ANSWER', result: { outcome: 'CONFIRMING_PAYMENT' } }
    if (row.status !== OnlineOrderStatus.PENDING_ACCEPTANCE)
      return { do: 'ANSWER', result: { outcome: 'STALE', status: haciaAfuera(row.status) } }
    // La cuenta cancelada por otra vía (R2): la aceptación de siempre lo sincroniza (no acepta nada).
    if (row.order.status === OrderStatus.CANCELLED || row.order.status === OrderStatus.DELETED) return { do: 'ACCEPT_WITHOUT_CAPTURE' }
    // Fix r1 I1: un pedido de tarjeta nunca se acepta sin cobrar (entregarlo no pide cobro). Sin cargo no hay con qué cobrar.
    if (!charge) {
      logger.error('🚨 [OnlineOrderCard] pedido con tarjeta sin cargo: se rechaza', { venueId: i.venueId, orderId: i.orderId })
      return { do: 'REJECT_PAYMENT_FAILED' }
    }

    // La cuenta ya trae dinero de otro camino: no se cobra la tarjeta otra vez; se suelta. Sólo si ya está PAGADA se acepta como
    // hoy; con un pago parcial no se acepta (quedaría sin cobrar el resto): se rechaza.
    const hasMoney = row.order.paymentStatus !== PaymentStatus.PENDING || new Prisma.Decimal(row.order.paidAmount).gt(0)
    if (hasMoney) {
      const moved = await tx.onlineOrderCharge.updateMany({
        where: { id: charge.id, status: OnlineOrderChargeStatus.AUTHORIZED },
        data: { status: OnlineOrderChargeStatus.RELEASING },
      })
      const release = moved.count === 1 ? { releaseChargeId: charge.id } : {}
      if (row.order.paymentStatus === PaymentStatus.PAID) return { do: 'ACCEPT_WITHOUT_CAPTURE', ...release }
      logger.error('🚨 [OnlineOrderCard] pedido con tarjeta con un pago parcial de otro camino: no se cobra ni se acepta', {
        chargeId: charge.id,
        venueId: i.venueId,
        orderId: i.orderId,
        paidAmount: new Prisma.Decimal(row.order.paidAmount).toFixed(2),
      })
      return { do: 'REJECT_PAYMENT_FAILED', ...release }
    }
    // Ruling T6: sin tarjeta apartada (Stripe la soltó o el cobro ya falló) no hay con qué cobrar.
    if (charge.status !== OnlineOrderChargeStatus.AUTHORIZED) return { do: 'REJECT_PAYMENT_FAILED' }
    if (row.acceptDeadlineAt.getTime() <= now.getTime()) return { do: 'EXPIRE', now }
    // Codex r1 #2: el total de la cuenta es el del cargo; si alguien lo cambió, no se cobra otra cosa.
    if (!new Prisma.Decimal(row.order.total).equals(new Prisma.Decimal(charge.amount))) {
      logger.error('🚨 [OnlineOrderCard] el total de la cuenta no es el de la tarjeta apartada: se rechaza y se libera', {
        chargeId: charge.id,
        venueId: i.venueId,
        orderId: i.orderId,
        orderTotal: new Prisma.Decimal(row.order.total).toFixed(2),
        chargeAmount: new Prisma.Decimal(charge.amount).toFixed(2),
      })
      return { do: 'REJECT_PAYMENT_FAILED' }
    }

    // hz:ddfcd1d0:D5: una sucursal con las ventas apagadas no cobra la tarjeta apartada (403); el pedido vence solo y la suelta.
    await assertVenueSalesEnabledInTx(tx, i.venueId)
    const won = await tx.onlineOrderCharge.updateMany({
      where: { id: charge.id, status: OnlineOrderChargeStatus.AUTHORIZED },
      data: { status: OnlineOrderChargeStatus.CAPTURING, attempts: { increment: 1 } },
    })
    if (won.count !== 1) return { do: 'ANSWER', result: { outcome: 'CONFIRMING_PAYMENT' } }
    // D662 parte 2: una persona aceptó a tiempo (la hora límite se comprobó arriba, bajo el candado). Es SU toque: se guarda aquí y
    // no al terminar la captura, que el conciliador puede cerrar mucho después con su propia hora. Una sola vez (`null` en el where):
    // un segundo «Aceptar» de la misma cuenta (ya pagada a mano tras una captura fallida) no lo pisa (Codex p2-r2 #4).
    if (i.porPersona) {
      await tx.onlineOrder.updateMany({
        where: { orderId: i.orderId, venueId: i.venueId, staffAnsweredAt: null },
        data: { staffAnsweredAt: now },
      })
    }
    // Permisos 4e-1 (hz:1c2e2347:D7): con el PIN de un gerente, se gasta AQUÍ, en la transacción que pasa el cargo a cobrando (si no sirve,
    // lanza y el cargo vuelve a quedar apartado). La aceptación se sigue anunciando al terminar la captura, como hoy.
    await pinYBitacoraEnTx(
      tx,
      i,
      'ONLINE_ORDER_CAPTURE_AUTHORIZED',
      { onlineOrderId: row.id, orderNumber: row.order.orderNumber },
      { estimatedMinutes: minutes },
    )
    return { do: 'CAPTURE', charge }
  }, ORDER_LOCK_WAIT_BUDGET)

  switch (plan.do) {
    case 'ANSWER':
      return plan.result
    case 'ACCEPT_WITHOUT_CAPTURE': {
      const r = await acceptWithoutCapture(i)
      if (plan.releaseChargeId) await releaseCharge(plan.releaseChargeId)
      return r
    }
    case 'REJECT_PAYMENT_FAILED': {
      const r = await rejectedForPayment(i)
      if (plan.releaseChargeId) await releaseCharge(plan.releaseChargeId)
      return r
    }
    case 'EXPIRE': {
      // El camino de hoy: aceptar tarde vence aquí mismo (y la transición del vencimiento suelta la tarjeta).
      const expired = await expireOnlineOrder({ venueId: i.venueId, orderId: i.orderId, now: plan.now })
      if (expired.outcome === 'OK') return { outcome: 'STALE', status: OnlineOrderStatus.EXPIRED }
      return expired
    }
    case 'CAPTURE':
      // D662 parte 2 (v3): el toque de la persona ya quedó guardado; el corte de la pausa sola sube aunque Stripe tarde.
      if (i.porPersona) avanzarCorteTrasCommit(i.venueId)
      // D661 (3A): la hora de lo que escribe la captura (`acceptedAt`, la marca de cocina) se lee al escribir, después de Stripe; sólo
      // las pruebas la fijan (`i.now`).
      return captureCharge(plan.charge, i.orderId, {
        staffId: i.staffId,
        estimatedMinutes: minutes,
        now: i.now,
        limites: CAPTURA_DE_QUIEN_ABRE,
      })
  }
}

/** D661 (A1): el reintento de una captura de «Nadie» llegó a Stripe después de su gracia; no se mandó nada (el llamador libera). */
export class GraceEndedBeforeDispatch extends Error {}

/**
 * D661 (C, Ruling 43): el reintento con límite sale sin los reintentos de red del SDK: uno suyo, tras un envío que nunca llegó, podía
 * salir ya fuera de la gracia y ser el primer cobro efectivo. Si se pierde la respuesta, la siguiente pasada lo resuelve leyendo
 * Stripe. Límite del SDK: tras una conexión CERRADA en el primer envío todavía reenvía una vez, 0.5 s después (`opcionesDeLimite`).
 * Ruling 52 (enmienda): y 40 s por intento: el envío (≤ 40 s) más ese reenvío (≤ 40 s) tienen efecto a lo más ~80.5 s después del
 * despacho, dentro de los 90 s de gracia que el conciliador deja por delante (`NADIE_RETRY_MARGIN_MS`). Ruling 73: y nuestro plazo duro,
 * 40 + 5 s: el conciliador deja de esperar (el envío ya salió; lo que llegue, la siguiente pasada lo lee en Stripe).
 */
const UN_SOLO_ENVIO: ProviderRequestLimits = { timeoutMs: 40_000, maxNetworkRetries: 0, plazoMs: 45_000 }
/**
 * D661 (C, Ruling 52): la captura de quien abre o acepta el pedido (caja, panel o MCP): 60 s por intento y UN reintento del SDK. Su peor
 * caso (≈ 60 s + hasta 60 s de `Retry-After` + 60 s) queda dentro de la gracia de 5 min de «Nadie»; con los valores del cliente (80 s
 * por intento, dos reintentos y `Retry-After`) llegaba hasta ~360 s. Si no alcanza, la caja ve «Confirmando…» y el conciliador lo termina.
 * hz:be9ff982:D1: también la de un pedido «al llegar», que se cobra al confirmarlo (`confirm.service`), si quien confirma no trae límites.
 */
export const CAPTURA_DE_QUIEN_ABRE: ProviderRequestLimits = { timeoutMs: 60_000, maxNetworkRetries: 1 }

/**
 * Cobra con Stripe (fuera de toda transacción) un cargo que ya está en `CAPTURING`, y termina según el desenlace. La usa también el
 * conciliador (tarea 7) para reintentar con la MISMA clave.
 * D661 (A1): `captureBefore` (ms) es el límite de un REINTENTO de «Nadie»: el conciliador lo decide bajo el candado, pero el commit o
 * una pausa pueden cruzarlo antes de llegar aquí, así que se revisa con el reloj real justo antes de la llamada. `limites`: los de quien
 * abre (Ruling 52). Sin ninguno de los dos (el reintento de «Mi equipo»), como siempre.
 */
export async function captureCharge(
  charge: OnlineOrderCharge,
  orderId: string,
  meta: { staffId: string | null; estimatedMinutes: number; now?: Date; captureBefore?: number; limites?: ProviderRequestLimits },
): Promise<TransitionResult> {
  const merchant = chargeMerchant(charge) // Codex r2 #3: la cuenta Stripe de la foto, nunca el comercio vivo
  const provider = getProvider(merchant)
  if (meta.captureBefore != null && Date.now() >= meta.captureBefore) throw new GraceEndedBeforeDispatch()
  let state: AuthorizationState | null = null
  let failure: unknown = null
  const params = {
    paymentIntentId: charge.paymentIntentId!,
    amountCents: toStripeAmount(new Prisma.Decimal(charge.amount)),
    applicationFeeCents: charge.applicationFeeCents, // Codex r1 #8: congelada en el borrador, nunca se recalcula
    idempotencyKey: captureKey(orderId),
  }
  // El reintento de «Nadie», UN envío (Ruling 43); quien abre, sus límites (Ruling 52); el de «Mi equipo», la llamada de siempre.
  const limites = meta.captureBefore != null ? UN_SOLO_ENVIO : meta.limites
  try {
    state = await (limites ? provider.capture(merchant, params, limites) : provider.capture(merchant, params))
  } catch (error) {
    failure = error
    try {
      // D661 (addendum r3): la relectura de rescate lleva los MISMOS límites que la captura que sigue: la caja ya no espera los ~241 s
      // del cliente por una respuesta. Sin límites (el reintento de «Mi equipo»), la de siempre.
      const ref = { paymentIntentId: charge.paymentIntentId! }
      state = await (limites ? provider.getAuthorization(merchant, ref, limites) : provider.getAuthorization(merchant, ref))
    } catch {
      state = null // Stripe no contesta: queda en duda
    }
  }

  if (state?.piStatus === 'succeeded') return finishCapture(charge.id, state, meta)
  if (state?.piStatus === 'canceled' || state?.piStatus === 'requires_payment_method') {
    return failCapture(charge.id, { staffId: meta.staffId, now: meta.now })
  }

  // Fix r1 M5: cualquier error de `capture` (de Stripe o no) queda escrito para la alerta del conciliador.
  const why =
    failure != null
      ? failure instanceof Error
        ? failure.message
        : String(failure)
      : `Stripe dejó el PaymentIntent en ${state?.piStatus ?? 'desconocido'}`
  await prisma.onlineOrderCharge.updateMany({
    where: { id: charge.id, status: OnlineOrderChargeStatus.CAPTURING },
    data: { lastError: why.slice(0, 500) },
  })
  logger.warn('⚠️ [OnlineOrderCard] cobro en duda: queda CAPTURING para el conciliador', { chargeId: charge.id, orderId, why })
  return { outcome: 'CONFIRMING_PAYMENT' }
}

/** El cobro con la tarjeta ya se hizo, pero la cuenta no se pudo aceptar: se revierte TODO y el cargo queda `CAPTURING`. */
class CaptureNotAccepted extends Error {}

/**
 * Stripe ya cobró: en UNA transacción, cargo `CAPTURED`, el `Payment`, la cuenta pagada, su vale de inventario y la aceptación.
 * Salvo el que espera a que ella llegue (hz:be9ff982:D1): pagado y cerrado, sin vale ni aceptación.
 * La aceptación DEBE ganar; si no, se lanza para revertir todo (nunca un `Payment` sobre un pedido no aceptado) y el cargo queda
 * `CAPTURING`: el conciliador alerta 🚨 a los 15 min. La usa también el conciliador (tarea 7).
 */
export async function finishCapture(
  chargeId: string,
  state: AuthorizationState,
  meta: { staffId: string | null; estimatedMinutes: number; now?: Date },
): Promise<TransitionResult> {
  const charge = await prisma.onlineOrderCharge.findUnique({
    where: { id: chargeId },
    include: { onlineOrder: { select: { orderId: true } } },
  })
  if (!charge?.onlineOrder) return { outcome: 'NOT_FOUND' }
  const { venueId } = charge
  const orderId = charge.onlineOrder.orderId
  const capturedAmount = fromStripeAmount(state.amountReceivedCents)
  if (!capturedAmount.equals(new Prisma.Decimal(charge.amount))) {
    // Otro cobro con otro monto no es el nuestro: no se registra nada; lo ve una persona por la alerta del conciliador.
    logger.error('🚨 [OnlineOrderCard] Stripe cobró un monto distinto al del cargo: queda CAPTURING', {
      chargeId,
      venueId,
      capturedCents: state.amountReceivedCents,
      expected: new Prisma.Decimal(charge.amount).toFixed(2),
    })
    await prisma.onlineOrderCharge.updateMany({
      where: { id: chargeId, status: OnlineOrderChargeStatus.CAPTURING },
      data: { lastError: 'CAPTURED_AMOUNT_MISMATCH' },
    })
    return { outcome: 'CONFIRMING_PAYMENT' }
  }

  const marcarCocina = await debeMarcarCocina(venueId, { orderId })
  const minutes = meta.estimatedMinutes
  // r2 R1: el mismo armado que la liberación que encuentra el cobro hecho a mano (`capturedPayment.ts`).
  const paymentData = cardPaymentData(charge, state, orderId, capturedAmount)
  const feeAmount = new Prisma.Decimal(paymentData.feeAmount as Prisma.Decimal)

  let done: {
    /** La aceptación; `null` si el pedido espera a que ella llegue (hz:be9ff982:D1): no se acepta, sólo queda pagado. */
    r: Extract<CasResult, { r: 'OK' }> | null
    onlineOrderId: string
    orderNumber: string
    paymentId: string
    postingId: string | null
    cobroDoble: boolean
    sinVentas: boolean
  } | null
  try {
    done = await withDeadlockRetry(
      async tx => {
        if (!(await lockExistingOrderForPayment(tx, { venueId, orderId }))) throw new CaptureNotAccepted('ORDER_NOT_FOUND')
        // D661 (3A): la hora de la escritura, ya con el candado (`meta.now` sólo la fijan las pruebas; 3C: el conciliador tampoco).
        const escritura = meta.now ?? new Date()
        const won = await tx.onlineOrderCharge.updateMany({
          where: { id: chargeId, status: OnlineOrderChargeStatus.CAPTURING },
          data: { status: OnlineOrderChargeStatus.CAPTURED, capturedAt: escritura, capturedAmount, lastError: null },
        })
        if (won.count !== 1) return null // alguien ya terminó este cobro

        const order = await tx.order.findUniqueOrThrow({
          where: { id: orderId },
          select: {
            orderNumber: true,
            status: true,
            total: true,
            paidAmount: true,
            paymentStatus: true,
            completedAt: true,
            onlineOrder: { select: { status: true, salidaDeReservaId: true } },
            items: { include: { modifiers: { include: { modifier: true } } } },
          },
        })
        // Fix r1 I2: bajo el candado, la cuenta debe valer lo cobrado; si cambió desde la primera transacción, se revierte todo.
        if (!new Prisma.Decimal(order.total).equals(capturedAmount)) throw new CaptureNotAccepted('TOTAL_CHANGED')
        // hz:be9ff982:D1: el que espera a que ella llegue es venta desde el pago, pero nada se prepara ni se descuenta hasta «Ya llegó».
        // Una cuenta ya cancelada no se cierra: sigue el camino de hoy (la aceptación la rechaza y se revierte todo).
        const enEspera = esperaLlegada(order.onlineOrder) && order.status !== OrderStatus.CANCELLED && order.status !== OrderStatus.DELETED
        // T8 fix r1 (ruling): otro camino ya metió dinero (p. ej. la TPV registró un cobro hecho) mientras Stripe cobraba. Stripe ya
        // cobró, así que no se rechaza: se registra el de tarjeta, lo cobrado suma los dos y, tras el commit, 🚨 + bitácora para que
        // el negocio devuelva uno.
        const yaCobrado = new Prisma.Decimal(order.paidAmount)
        const cobroDoble = yaCobrado.gt(0)
        // hz:ddfcd1d0:D5 (B del cobro): Stripe ya cobró; la base no niega este cobro aunque la sucursal haya apagado sus ventas.
        const sinVentas = await declararSinVentaNuevaEnTx(tx, venueId, orderId, 'dinero-capturado')
        const payment = await tx.payment.create({
          data: paymentData,
          select: { id: true },
        })
        await tx.order.update({
          where: { id: orderId },
          data: {
            paymentStatus: PaymentStatus.PAID,
            paidAmount: yaCobrado.plus(capturedAmount),
            remainingBalance: 0,
            ...(enEspera ? { status: OrderStatus.COMPLETED, completedAt: order.completedAt ?? escritura } : {}),
            ...(order.paymentStatus !== PaymentStatus.PAID && new Prisma.Decimal(order.total).gt(0)
              ? { loyaltyEligibleAt: new Date(), loyaltyStaffId: meta.staffId }
              : {}),
          },
        })
        const posting = enEspera
          ? null
          : await createSalePostingInTx(tx, { venueId, orderId, items: order.items as any, staffId: meta.staffId })
        // R8: como cada vale de una venta saldada (la tienda en línea hoy no vende tarjetas de regalo: no encuentra sobres).
        await alQuedarPagadaEnTx(tx, { venueId, orderId, staffId: meta.staffId, items: order.items })

        const hecho = { paymentId: payment.id, postingId: posting?.id ?? null, cobroDoble, sinVentas }
        if (enEspera) return { r: null, onlineOrderId: charge.onlineOrderId!, orderNumber: order.orderNumber, ...hecho }

        // La cuenta ya está pagada, así que la aceptación no mira la hora límite: el cobro empezó a tiempo.
        const r = await casTransitionInTx(tx, {
          kind: 'ACCEPT',
          venueId,
          orderId,
          now: escritura,
          allowCapturing: true,
          onlineData: now => ({ acceptedAt: now, estimatedReadyAt: new Date(now.getTime() + minutes * 60_000) }),
          orderExtra: now => (marcarCocina ? { kitchenPendingAt: now } : {}),
        })
        // Nunca un Payment sobre un pedido no aceptado: se revierte todo.
        if (r.r !== 'OK') throw new CaptureNotAccepted(`ACCEPT_${r.r}`)
        return { r, onlineOrderId: r.onlineOrderId, orderNumber: r.orderNumber, ...hecho }
      },
      { etiqueta: 'finishCapture', ...ORDER_LOCK_WAIT_BUDGET },
    )
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error)
    logger.error('🚨 [OnlineOrderCard] Stripe cobró pero la cuenta no quedó aceptada: queda CAPTURING', { chargeId, venueId, why })
    await prisma.onlineOrderCharge
      .updateMany({ where: { id: chargeId, status: OnlineOrderChargeStatus.CAPTURING }, data: { lastError: why.slice(0, 500) } })
      .catch(() => undefined)
    return { outcome: 'CONFIRMING_PAYMENT' }
  }

  if (!done) {
    const current = await prisma.onlineOrder.findFirst({ where: { orderId, venueId }, select: { status: true } })
    return { outcome: 'STALE', status: current && haciaAfuera(current.status) }
  }

  // Ya cobrado y comprometido: el vale de inventario es reintentable y su barrido lo retoma si esto falla.
  if (done.postingId) {
    void applySalePosting(done.postingId, meta.staffId).catch(error =>
      logger.error('Failed to apply inventory posting for online order card capture', {
        postingId: done!.postingId,
        error: error instanceof Error ? error.message : String(error),
      }),
    )
  }
  if (done.cobroDoble) {
    logger.error('🚨 [OnlineOrderCard] la tarjeta se cobró sobre una cuenta que ya tenía dinero: el cliente pagó dos veces', {
      venueId,
      orderId,
      paymentId: done.paymentId,
      chargeId,
    })
    void logAction({
      staffId: meta.staffId,
      venueId,
      action: 'ONLINE_ORDER_CARD_DOUBLE_PAYMENT',
      entity: 'Order',
      entityId: orderId,
      data: { paymentId: done.paymentId, chargeId, source: 'ONLINE_CAPTURE' },
    })
  }
  // hz:ddfcd1d0:D5 (Codex r9 #4): Stripe cobró con la sucursal ya apagada: se registró igual y queda el aviso.
  void avisarDineroEnSucursalSinVentas(
    venueId,
    { via: 'online-ordering-card', chargeId, orderId, paymentId: done.paymentId },
    done.sinVentas,
  )
  const result: TransitionResult = done.r
    ? announceAccepted({ venueId, orderId, staffId: meta.staffId, minutes, marcarCocina }, done.r)
    : { outcome: 'AWAITING_ARRIVAL' }
  void logAction({
    staffId: meta.staffId,
    venueId,
    action: 'ONLINE_ORDER_CARD_CAPTURED',
    entity: 'OnlineOrder',
    entityId: done.onlineOrderId,
    data: {
      orderNumber: done.orderNumber,
      chargeId,
      paymentId: done.paymentId,
      amount: capturedAmount.toFixed(2),
      feeAmount: feeAmount.toFixed(2),
    },
  })
  return result
}

/** El rechazo de la captura no debe correr si el cargo ya no está `CAPTURING`: se revierte. */
class ChargeNoLongerCapturing extends Error {}

/**
 * Stripe no cobró (el PaymentIntent quedó cancelado o sin tarjeta): el cargo `CAPTURE_FAILED` y el pedido rechazado con
 * `PAYMENT_FAILED`, en la MISMA transacción. La usa también el conciliador (tarea 7).
 * D661 (A4): `reason: 'RELEASED_AFTER_GRACE'` = no fue la tarjeta: Avoqado soltó el apartado porque el cobro no se completó a tiempo.
 * Misma acción de bitácora (sin nombres nuevos); el motivo viaja en sus datos y el log dice la verdad.
 */
export async function failCapture(
  chargeId: string,
  meta: { staffId: string | null; now?: Date; reason?: 'RELEASED_AFTER_GRACE' },
): Promise<TransitionResult> {
  const charge = await prisma.onlineOrderCharge.findUnique({
    where: { id: chargeId },
    select: { venueId: true, onlineOrderId: true, onlineOrder: { select: { orderId: true } } },
  })
  const markFailed = (db: Prisma.TransactionClient) =>
    db.onlineOrderCharge.updateMany({
      where: { id: chargeId, status: OnlineOrderChargeStatus.CAPTURING },
      data: { status: OnlineOrderChargeStatus.CAPTURE_FAILED, lastError: 'CAPTURE_FAILED' },
    })

  let result: TransitionResult = { outcome: 'NOT_FOUND' }
  if (charge?.onlineOrder) {
    try {
      const r = await rejectOnlineOrder({
        venueId: charge.venueId,
        orderId: charge.onlineOrder.orderId,
        staffId: meta.staffId,
        reason: OnlineOrderRejectReason.PAYMENT_FAILED,
        now: meta.now,
        allowCapturing: true,
        // D661 (R46): el escritor del cargo es el único que rechaza un apartado de «Nadie»; sella el cargo en esta misma transacción.
        porFalloDeCobro: true,
        afterCas: async (tx, cas) => {
          const failed = await markFailed(tx)
          if (cas.r === 'OK' && failed.count !== 1) throw new ChargeNoLongerCapturing()
        },
      })
      result = r.outcome === 'OK' ? { outcome: 'STALE', status: OnlineOrderStatus.REJECTED } : r
    } catch (error) {
      if (!(error instanceof ChargeNoLongerCapturing)) throw error
      const current = await prisma.onlineOrder.findFirst({ where: { id: charge.onlineOrderId! }, select: { status: true } })
      return { outcome: 'STALE', status: current && haciaAfuera(current.status) }
    }
  }
  // Si la cuenta no se pudo cancelar (la transición se revirtió entera), el cargo igual dice la verdad: no se cobró.
  await markFailed(prisma)
  logger.warn(
    meta.reason === 'RELEASED_AFTER_GRACE'
      ? '⚠️ [OnlineOrderCard] el cobro no se completó a tiempo: Avoqado soltó la tarjeta apartada y el pedido se cerró sin cobrar'
      : '⚠️ [OnlineOrderCard] Stripe no cobró la tarjeta: pedido rechazado',
    { chargeId, outcome: result.outcome },
  )
  if (charge) {
    void logAction({
      staffId: meta.staffId,
      venueId: charge.venueId,
      action: 'ONLINE_ORDER_CARD_CAPTURE_FAILED',
      entity: charge.onlineOrderId ? 'OnlineOrder' : 'OnlineOrderCharge',
      entityId: charge.onlineOrderId ?? chargeId,
      data: { chargeId, outcome: result.outcome, ...(meta.reason ? { reason: meta.reason } : {}) },
    })
  }
  return result
}
