// src/services/online-ordering/card/confirm.service.ts
/**
 * Fase 2 — la tarjeta quedó apartada: el borrador (`OnlineOrderCharge`) se vuelve pedido (`Order` + `OnlineOrder`) con los
 * precios congelados del borrador. Idempotente: la llaman el aviso de Stripe, la página de seguimiento y el conciliador; el CAS
 * `PENDING_AUTH → AUTHORIZED` decide al único ganador. Nunca queda una tarjeta apartada sin pedido ni liberación (Codex r2 #5).
 * hz:be9ff982:D1: el que se paga al pedir con la caja apagada («al llegar») nace pagado en espera con su cargo ya `CAPTURING`, y se
 * cobra aquí mismo después del commit; si el proceso muere antes, el conciliador lo cobra.
 */
import { OnlineOrderChargeStatus, OnlineOrderPaymentMode, OnlineOrderStatus, Prisma, type OnlineOrderCharge } from '@prisma/client'
import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import AppError from '@/errors/AppError'
import { VENUE_SALES_DISABLED } from '@/utils/ventasApagadas'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { ORDER_LOCK_WAIT_BUDGET } from '@/services/shared/paymentShiftClaim'
import { PaqueteNoAlcanza } from '@/services/credits/paqueteDelPedido'
import { logAction } from '@/services/dashboard/activity-log.service'
import { getProvider } from '@/services/payments/provider-registry'
import type { AuthorizationState, ProviderRequestLimits } from '@/services/payments/providers/provider.interface'
import { fromStripeAmount, toStripeAmount } from '@/services/payments/providers/money'
import type { HorarioSemanal } from '@/services/delivery-channels/core/deliveryHours.service'
import { ACCEPT_TIMEOUT_MINUTES, cargoDeNadie } from '../constants'
import { closesAt } from '../hours'
import { emitOnlineOrderCreated, fromQuoteSnapshot, lockAdmission, pickOrderNumber, writeOnlineOrderInTx } from '../order.service'
import { BENEFIT_UNAVAILABLE, simularBeneficios, type BeneficioElegido } from '../beneficios.service'
import { despertarPasesTrasCommit } from '../cortesiaDeFolio'
import { prepMinutes } from '../transitions.service'
import { CAPTURA_DE_QUIEN_ABRE, captureCharge } from './capture.service'
import type { CardDraftRequest } from './draft.service'
import { rechazarSiTraePaquete } from '../paqueteDeLaTienda'
import { chargeMerchant } from './merchant'
import { CAPTURED_OUTSIDE, releaseCharge } from './release.service'

export type ConfirmOutcome = 'CREATED' | 'ALREADY' | 'NOT_YET' | 'ABANDONED' | 'RELEASED_LATE' | 'CAPTURED_OUTSIDE'

/** Codex r1 C3: `lastError` de un borrador cuyo PaymentIntent ya se cobró fuera de Avoqado (lo ve una persona; nadie lo reintenta). */
export { CAPTURED_OUTSIDE }

/** S11 (R4): la acción de bitácora del cargo con el motivo de NEGOCIO de su liberación y el precio nuevo (lo lee el seguimiento). */
export const PRECIO_CAMBIO_AL_CONFIRMAR = 'ONLINE_ORDER_CARD_PRICE_CHANGED'

/** S11 (R2', R4'): por qué un apartado con beneficios no se volvió pedido, y el precio nuevo que la tienda vuelve a autorizar. */
interface PrecioCambiado {
  motivo: 'BENEFIT_GONE' | 'PRICE_CHANGED'
  cual: BeneficioElegido | null
  totalEstricto: Prisma.Decimal | null
  descartados: BeneficioElegido[]
}

/** R2': el total estricto del folio no es lo autorizado; viaja como error para revertir el intento entero, con el total de la cuenta. */
class TotalDistintoDelAutorizado extends Error {
  constructor(readonly total: Prisma.Decimal) {
    super('el total estricto no es lo autorizado')
  }
}

/**
 * Apartado que no puede volverse pedido (monto distinto, o la llave ya tiene cuenta): se libera. CAS a `RELEASING` primero (un
 * solo liberador); si Stripe falla, el cargo queda `RELEASING` y el conciliador lo retoma.
 * S11 (R4): con un motivo de negocio (`precio`), se guarda en la bitácora del cargo en la MISMA transacción del CAS: la liberación
 * (`releaseCharge`, que limpia `lastError`) y la conciliación no lo tocan.
 * D661 (B, Ruling 51): `limites` (los de quien confirma: la visita temprana) acota también la liberación y su relectura.
 */
async function releaseLate(
  charge: OnlineOrderCharge,
  auth: AuthorizationState,
  why: string,
  { precio, limites }: { precio?: PrecioCambiado; limites?: ProviderRequestLimits } = {},
): Promise<ConfirmOutcome> {
  const won = await prisma.$transaction(async tx => {
    const cas = await tx.onlineOrderCharge.updateMany({
      where: { id: charge.id, status: OnlineOrderChargeStatus.PENDING_AUTH },
      // Sale de PENDING_AUTH: un episodio nuevo para la alerta del conciliador.
      data: { status: OnlineOrderChargeStatus.RELEASING, paymentIntentId: auth.paymentIntentId, lastError: why, stuckAlertedAt: null },
    })
    if (cas.count === 1 && precio) {
      await tx.activityLog.create({
        data: {
          venueId: charge.venueId,
          action: PRECIO_CAMBIO_AL_CONFIRMAR,
          entity: 'OnlineOrderCharge',
          entityId: charge.id,
          data: {
            motivo: precio.motivo,
            cual: precio.cual,
            totalEstricto: precio.totalEstricto?.toFixed(2) ?? null,
            descartados: precio.descartados,
            amount: new Prisma.Decimal(charge.amount).toFixed(2),
          },
        },
      })
    }
    return cas
  })
  if (won.count === 0) return 'ALREADY'
  const detalle = {
    chargeId: charge.id,
    venueId: charge.venueId,
    why,
    amountCapturableCents: auth.amountCapturableCents,
    expectedCents: toStripeAmount(new Prisma.Decimal(charge.amount)),
  }
  // D661 (A5): en «Nadie» que la clienta termine de pagar después del plazo o del cierre es un desenlace esperado, no una anomalía.
  if (why === 'NADIE_DEADLINE_PASSED') {
    logger.warn('⚠️ [OnlineOrderCard] la tarjeta se apartó después de su plazo de «Nadie»: se libera sin pedido', detalle)
  } else {
    logger.error('🚨 [OnlineOrderCard] tarjeta apartada que no se vuelve pedido: se libera', detalle)
  }
  // r2 R1: la misma liberación que los demás caminos (misma clave del cargo, su bitácora y, si ya la cobraron a mano en Stripe,
  // el registro del cobro con su anomalía). Si Stripe no contesta, el cargo queda RELEASING para el conciliador y aquí se lanza.
  const r = await (limites ? releaseCharge(charge.id, limites) : releaseCharge(charge.id))
  if (r === 'STUCK') throw new Error('No se pudo liberar la tarjeta apartada; el conciliador la retoma')
  return r === 'CAPTURED_OUTSIDE' ? 'CAPTURED_OUTSIDE' : 'RELEASED_LATE'
}

/**
 * Codex r1 C3: el negocio capturó a mano en su Stripe una tarjeta que todavía no era pedido. No se inventa el pedido (el comensal no
 * lo confirmó por Avoqado y la cuenta del cargo no existe): el borrador sigue `PENDING_AUTH` marcado `CAPTURED_OUTSIDE` (nadie lo
 * abandona ni libera dinero ya cobrado), con `MoneyAnomaly` y 🚨 + bitácora UNA sola vez. El comensal sigue viendo «esperando el
 * pago» (no hay un estado «en revisión»); el negocio devuelve el cobro desde su Stripe.
 */
async function capturedOutside(charge: OnlineOrderCharge, auth: AuthorizationState, now: Date): Promise<ConfirmOutcome> {
  const amount = fromStripeAmount(auth.amountReceivedCents).toFixed(2)
  const won = await prisma.$transaction(async tx => {
    const marked = await tx.onlineOrderCharge.updateMany({
      where: {
        id: charge.id,
        status: OnlineOrderChargeStatus.PENDING_AUTH,
        OR: [{ lastError: null }, { lastError: { not: CAPTURED_OUTSIDE } }],
      },
      data: { lastError: CAPTURED_OUTSIDE, paymentIntentId: auth.paymentIntentId, stuckAlertedAt: now },
    })
    if (marked.count !== 1) return false
    // La anomalía (llave única por cargo) es la marca de «una sola vez»: aunque la marca del cargo se pierda y se vuelva a poner.
    const inserted = await tx.moneyAnomaly.createMany({
      data: [
        {
          category: 'ONLINE_ORDER_CARD_CAPTURED_OUTSIDE',
          stripeEventId: `ooc:CAPTURED_OUTSIDE:${charge.id}`,
          expectedState: {
            venueId: charge.venueId,
            chargeId: charge.id,
            status: 'PENDING_AUTH',
            amount: new Prisma.Decimal(charge.amount).toFixed(2),
          },
          observedState: { paymentIntentId: auth.paymentIntentId, piStatus: auth.piStatus, amountReceived: amount },
        },
      ],
      skipDuplicates: true,
    })
    return inserted.count > 0
  })
  if (!won) return 'CAPTURED_OUTSIDE'
  logger.error('🚨 [OnlineOrderCard] tarjeta capturada fuera de Avoqado antes de ser pedido: no se crea el pedido, devuélvela en Stripe', {
    chargeId: charge.id,
    venueId: charge.venueId,
    paymentIntentId: auth.paymentIntentId,
    amount,
  })
  void logAction({
    venueId: charge.venueId,
    action: 'ONLINE_ORDER_CARD_CAPTURED_OUTSIDE',
    entity: 'OnlineOrderCharge',
    entityId: charge.id,
    data: { chargeId: charge.id, paymentIntentId: auth.paymentIntentId, amount },
  })
  return 'CAPTURED_OUTSIDE'
}

/**
 * D661 (Ruling 10): Stripe autorizó, pero cuando Avoqado lo supo ya había pasado el plazo del apartado, o la hora hasta la que valía el
 * «al llegar» (hz:be9ff982:D1): se libera sin pedido.
 */
class AutorizacionTardia extends Error {
  constructor() {
    super('la autorización llegó después del plazo del apartado')
  }
}

/**
 * D661 (Ruling 10): el cierre de la franja en que empezó el borrador. Lo guarda el borrador (`null` = sin horario); uno de antes del
 * campo lo deriva del horario de HOY a la hora en que nació (el horario pudo cambiar: mejor esfuerzo). Sin cierre, sin tope de franja.
 */
async function cierreDelBorrador(charge: OnlineOrderCharge, request: CardDraftRequest): Promise<Date | null> {
  if (request.cierreDeFranja !== undefined) return request.cierreDeFranja ? new Date(request.cierreDeFranja) : null
  const [settings, venue] = await Promise.all([
    prisma.onlineOrderingSettings.findUnique({ where: { venueId: charge.venueId }, select: { hours: true } }),
    prisma.venue.findUnique({ where: { id: charge.venueId }, select: { timezone: true } }),
  ])
  return closesAt((settings?.hours ?? null) as unknown as HorarioSemanal | null, charge.createdAt, venue?.timezone || 'America/Mexico_City')
}

/**
 * Idempotente. `now` fija la hora sólo en las pruebas (3C: el conciliador ya no pasa la de su pasada); sin ella, la hora con que se
 * decide si el plazo de un apartado de «Nadie» ya pasó se lee DESPUÉS del candado de admisión.
 * D661 (B, Rulings 42 y 51): `limites` acota TODA llamada a Stripe de esta confirmación (la lectura y, si no se vuelve pedido, la
 * liberación con su relectura); sólo la pasa el conciliador (la visita temprana, sus límites; la pasada, sólo el plazo duro del Ruling 73).
 * También acota la captura de un «al llegar» (hz:be9ff982:D1), que sale de aquí; sin él, ésa lleva los de `CAPTURA_DE_QUIEN_ABRE`.
 * La clienta que regresa, el aviso de Stripe y lo demás, como siempre.
 */
export async function confirmCardAuthorization(chargeId: string, now?: Date, limites?: ProviderRequestLimits): Promise<ConfirmOutcome> {
  const reloj = () => now ?? new Date()
  const t = reloj() // la hora de esta confirmación, como siempre (la de «Mi equipo» y la bitácora del cargo)
  const charge = await prisma.onlineOrderCharge.findUnique({ where: { id: chargeId } })
  if (!charge || charge.status !== OnlineOrderChargeStatus.PENDING_AUTH) return 'ALREADY'
  // Ya se vio cobrada fuera de Avoqado: no hay nada más que preguntarle a Stripe (lo resuelve una persona).
  if (charge.lastError === CAPTURED_OUTSIDE) return 'CAPTURED_OUTSIDE'
  // Sin sesión guardada todavía no hay qué leer; el conciliador repite la sesión (tarea 7).
  if (!charge.checkoutSessionId) return 'NOT_YET'

  const merchant = chargeMerchant(charge)
  const provider = getProvider(merchant)
  const sesion = { checkoutSessionId: charge.checkoutSessionId }
  const auth = await (limites ? provider.getAuthorization(merchant, sesion, limites) : provider.getAuthorization(merchant, sesion))
  if (auth.piStatus === 'succeeded') return capturedOutside(charge, auth, t)

  if (auth.piStatus === 'requires_capture' && auth.paymentIntentId) {
    if (auth.amountCapturableCents !== toStripeAmount(new Prisma.Decimal(charge.amount))) {
      return releaseLate(charge, auth, 'AMOUNT_MISMATCH', { limites })
    }
    const request = charge.request as unknown as CardDraftRequest
    // S11: un borrador de antes no trae clienta (C9) y nace como hoy; con ella, el pedido nace con su elección canjeada.
    const customerId = request.customerId ?? null
    // D661: el modo es el del borrador (su marca), nunca el de hoy de la tienda.
    const nadie = cargoDeNadie(charge)
    // hz:be9ff982:D1: el «al llegar» vale hasta la hora que vio la clienta; el cierre de la franja no cuenta (la tienda puede estar cerrada).
    const valeHasta = request.alLlegar ? new Date(request.alLlegar.valeHasta) : undefined
    const deAhora = nadie && !valeHasta // el apartado que una caja abre
    const apartadoDesde = (valeHasta && auth.authorizedAt) || t
    // «Mi equipo»: 10 min desde que se confirma, como siempre. «Nadie» (Ruling 10): min(Stripe autorizó + 10 min, cierre de la franja
    // del borrador).
    const diezMin = (desde: Date) => new Date(desde.getTime() + ACCEPT_TIMEOUT_MINUTES * 60_000)
    let acceptDeadlineAt = diezMin(t)
    if (deAhora) {
      // 3C: sin la hora de Stripe (el adaptador siempre la trae del cargo; faltarla es un defecto), la de esta confirmación. Lo más que
      // se alarga es lo que Avoqado tardó en enterarse (aviso: segundos; el conciliador visita cada minuto desde los 2 min del borrador),
      // y el cierre de la franja la sigue topando. Contar desde la hora más temprana que hay (la del borrador, hasta 30 min antes)
      // liberaría pedidos pagados a tiempo.
      if (!auth.authorizedAt) {
        logger.warn('⚠️ [OnlineOrderCard] Stripe no trajo la hora de autorización: el plazo de «Nadie» cuenta desde la confirmación', {
          chargeId: charge.id,
          venueId: charge.venueId,
        })
      }
      const cierre = await cierreDelBorrador(charge, request)
      const porStripe = diezMin(auth.authorizedAt ?? t)
      acceptDeadlineAt = cierre && cierre < porStripe ? cierre : porStripe
    }
    // Antes de la transacción: entre su commit y la captura no se lee nada de la base.
    const estimatedMinutes = valeHasta ? await prepMinutes(charge.venueId) : 0
    let created: { orderId: string; onlineOrderId: string; orderNumber: string; premio: boolean; cargo: OnlineOrderCharge } | null
    try {
      // Paquete en el folio (hz:433063d4:D18): un borrador nunca trae paquete (el borrador lo rechaza); si uno lo trajera, no nace un
      // folio con tarjeta: se libera (abajo), como todo apartado que no se vuelve pedido.
      rechazarSiTraePaquete(request.quote.packs ?? [])
      created = await withDeadlockRetry(
        async tx => {
          await lockAdmission(tx, charge.venueId)
          // Ruling 10: bajo el candado y con la hora de ESTE momento: lo que se supo después del plazo no nace abrible.
          if (nadie && (valeHasta ?? acceptDeadlineAt).getTime() <= reloj().getTime()) throw new AutorizacionTardia()
          const won = await tx.onlineOrderCharge.updateMany({
            where: { id: charge.id, status: OnlineOrderChargeStatus.PENDING_AUTH },
            data: {
              // «Al llegar» nadie lo abre después: nace cobrándose, en esta misma transacción.
              status: valeHasta ? OnlineOrderChargeStatus.CAPTURING : OnlineOrderChargeStatus.AUTHORIZED,
              paymentIntentId: auth.paymentIntentId,
              authorizedAt: t,
              captureBefore: auth.captureBefore,
              lastError: null,
              stuckAlertedAt: null, // sale de PENDING_AUTH: la alerta del conciliador empieza de cero
            },
          })
          if (won.count === 0) return null
          const orderNumber = await pickOrderNumber(tx, charge.venueId)
          const r = await writeOnlineOrderInTx(tx, {
            venueId: charge.venueId,
            externalId: request.externalId,
            orderNumber,
            quote: request.quote,
            customer: request.customer,
            customerId,
            note: request.note,
            paymentMode: OnlineOrderPaymentMode.CARD_ONLINE,
            trackingToken: charge.trackingToken,
            requestHash: charge.requestHash,
            // «Nadie»: el plazo del Ruling 10 (Stripe + 10 min, topado por el cierre). «Mi equipo» — D662 parte 2 (v3, Codex p2-r3 #1): la
            // hora límite cuenta desde que el pedido de verdad nace (nunca antes que el reloj de esta escritura): si la lectura de Stripe
            // se atrasó, un pedido no puede nacer con su hora límite ya cerca o en el pasado; eso rompería «la línea de tiempo sólo crece
            // hacia adelante» de la pausa sola (que sólo cuenta «Mi equipo»).
            // «Al llegar»: 10 min para cobrar desde que nace (o desde que Stripe autorizó, si su reloj va adelante), sin tope de franja.
            acceptDeadlineAt: deAhora ? acceptDeadlineAt : diezMin(new Date(Math.max(apartadoDesde.getTime(), reloj().getTime()))),
            ...(valeHasta ? { status: OnlineOrderStatus.AWAITING_ARRIVAL, pickupDeadlineAt: valeHasta } : {}),
            whatsappConsent: request.whatsappConsent,
            // D661: «Nadie» nace sin aceptación (lo abre una caja); «Mi equipo», por aceptar, como siempre.
            requiresAcceptance: !nadie,
            channel: null,
            beneficios: customerId ? { customerId, eleccion: request.beneficios ?? null, cuponYaPuesto: true } : null,
            // Créditos en el carrito (hz:a5bfc2b4:D1): lo que la foto traiga cubierto se gasta al confirmarse la tarjeta.
            paquete: 'GASTAR',
            ahora: reloj(),
          })
          // R2': con tarjeta el folio nace SÓLO si el total estricto = lo AUTORIZADO (la captura exige esa igualdad); si no, se revierte.
          if (customerId && !r.total.equals(new Prisma.Decimal(charge.amount))) throw new TotalDistintoDelAutorizado(r.total)
          const cargo = await tx.onlineOrderCharge.update({ where: { id: charge.id }, data: { onlineOrderId: r.onlineOrderId } })
          return {
            orderId: r.orderId,
            onlineOrderId: r.onlineOrderId,
            orderNumber,
            premio: r.premio,
            cargo,
          }
        },
        // S11: canjea en la cuenta nueva: el presupuesto único del candado de la orden (los mismos 15 s / 5 s de antes).
        { etiqueta: 'confirmCardAuthorization', ...ORDER_LOCK_WAIT_BUDGET },
      )
    } catch (error) {
      // D661 (Ruling 10): nada se creó y el cargo sigue PENDING_AUTH; se libera como cualquier apartado que no se vuelve pedido.
      if (error instanceof AutorizacionTardia) return releaseLate(charge, auth, 'NADIE_DEADLINE_PASSED', { limites })
      if (error instanceof AppError && error.code === 'PACK_PAY_AT_COUNTER') return releaseLate(charge, auth, error.code, { limites })
      // hz:ddfcd1d0:D5 (B): la sucursal apagó sus ventas entre el apartado y el pedido; la base no lo deja nacer. Es un apartado, no un
      // cobro: se libera, nunca se queda la tarjeta apartada sin pedido.
      if (error instanceof AppError && error.code === VENUE_SALES_DISABLED)
        return releaseLate(charge, auth, VENUE_SALES_DISABLED, { limites })
      // La llave ya tiene cuenta (no debería: la guarda de llaves de la tarea 4). Nada se creó: se libera la tarjeta.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        return releaseLate(charge, auth, 'EXTERNAL_ID_TAKEN', { limites })
      }
      // S11 (R2', R4'): no nace el pedido; se libera con el motivo y el precio nuevo, durables para el seguimiento.
      if (error instanceof TotalDistintoDelAutorizado) {
        return releaseLate(charge, auth, 'PRICE_CHANGED', {
          precio: { motivo: 'PRICE_CHANGED', cual: null, totalEstricto: error.total, descartados: [] },
          limites,
        })
      }
      // hz:a5bfc2b4:D1: mientras pagaba se gastaron los créditos que vio. Sin total: el que vale es el de volver a cotizar. Suelto (no es
      // un `AppError`), Stripe y el conciliador lo repetirían sin fin con la tarjeta apartada.
      if (error instanceof PaqueteNoAlcanza) {
        return releaseLate(charge, auth, 'PRICE_CHANGED', {
          precio: { motivo: 'PRICE_CHANGED', cual: null, totalEstricto: null, descartados: [] },
          limites,
        })
      }
      if (customerId && error instanceof AppError && error.code === BENEFIT_UNAVAILABLE) {
        const cual = (error.details as { cual?: BeneficioElegido } | undefined)?.cual ?? null
        return releaseLate(charge, auth, 'BENEFIT_GONE', {
          precio: await precioSinElBeneficio(charge, request, customerId, cual),
          limites,
        })
      }
      throw error
    }
    if (!created) return 'ALREADY'
    if (created.premio && customerId) despertarPasesTrasCommit(charge.venueId, [customerId])

    // «Al llegar» no se anuncia: ninguna caja lo prepara hasta que la clienta llegue.
    if (!valeHasta) {
      emitOnlineOrderCreated(
        charge.venueId,
        { orderId: created.orderId, orderNumber: created.orderNumber, externalId: request.externalId },
        t,
      )
    }
    void logAction({
      venueId: charge.venueId,
      action: 'ONLINE_ORDER_CARD_AUTHORIZED',
      entity: 'OnlineOrder',
      entityId: created.onlineOrderId,
      data: {
        orderNumber: created.orderNumber,
        chargeId: charge.id,
        amount: new Prisma.Decimal(charge.amount).toFixed(2),
        card: auth.card ? { brand: auth.card.brand, last4: auth.card.last4 } : null,
      },
    })
    if (valeHasta) {
      // Ya confirmado en la base: si esto truena o el proceso muere, el conciliador lo cobra con la misma clave.
      await captureCharge(created.cargo, created.orderId, {
        staffId: null,
        estimatedMinutes,
        now,
        limites: limites ?? CAPTURA_DE_QUIEN_ABRE,
      })
    }
    return 'CREATED'
  }

  // r2 R2: la sesión vencida, o un PaymentIntent cancelado (aunque la sesión diga «complete»), ya no aparta nada: abandonado.
  if (auth.sessionStatus === 'expired' || auth.piStatus === 'canceled') {
    const r = await prisma.onlineOrderCharge.updateMany({
      where: { id: charge.id, status: OnlineOrderChargeStatus.PENDING_AUTH },
      data: { status: OnlineOrderChargeStatus.ABANDONED },
    })
    return r.count === 1 ? 'ABANDONED' : 'ALREADY'
  }
  return 'NOT_YET'
}

/**
 * S11 (R4'): el beneficio ya no estaba al confirmar. El precio nuevo sale de la MISMA simulación del borrador (con su lugar del
 * semáforo, R2'''), ya fuera de la transacción revertida. Sin lugar o con la base saturada, `totalEstricto: null`: la tienda recotiza.
 */
async function precioSinElBeneficio(
  charge: OnlineOrderCharge,
  request: CardDraftRequest,
  customerId: string,
  cual: BeneficioElegido | null,
): Promise<PrecioCambiado> {
  let total: Prisma.Decimal | null = null
  let descartados: BeneficioElegido[] = cual ? [cual] : []
  try {
    const sim = await simularBeneficios(charge.venueId, fromQuoteSnapshot(request.quote), customerId, request.beneficios ?? {})
    if (sim) {
      total = sim.total
      descartados = [...new Set([...descartados, ...sim.descartados])]
    }
  } catch (error) {
    logger.warn('[OnlineOrderCard] no se pudo calcular el precio nuevo del beneficio perdido (la tienda recotiza)', {
      chargeId: charge.id,
      error: error instanceof Error ? error.message : String(error),
    })
  }
  return { motivo: 'BENEFIT_GONE', cual, totalEstricto: total, descartados }
}
