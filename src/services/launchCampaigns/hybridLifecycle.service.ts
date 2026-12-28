import type Stripe from 'stripe'
import type { Prisma } from '@prisma/client'
import { normalizeLegacyActivityActor } from '@/lib/activityAuditActor'
import prisma from '@/utils/prismaClient'
import { ConflictError, NotFoundError } from '@/errors/AppError'
import { GRACIA_DIAS, masGracia } from '@/services/planesLibres/planQueManda'
import { abrirCasos } from '@/services/moneyCases/abrirCasos'
import { casoDeDevolucionFallida, casoDeDisputaGanada } from '@/services/moneyCases/facturaPagadaSinEntregar'
import { stripe, STRIPE_DENTRO_DEL_CANDADO as options } from '@/services/stripe.service'
import { bajaAMedias, operacionSinNadaEnStripe, recordedStripeWrite } from './hybridProvider'
import { cerrarCompraVencidaDeApunte, provisionHybridPurchase } from './hybridProvision.service'
import { reconcileHybridInvoice, vencerSuApunte } from './hybridDelivery.service'
import { revisarSaldoAFavor } from './hybridFundingGraph'
import { cicloDeLaFactura } from './cicloDeLaFactura'
import { DE_LA_COMPRA, funcionesVivas, pagadoHasta } from './hybridCoverage'
import { endLapsedHybridContracts } from './hybridSeats'
import { COMPRA_SIN_TERMINAR, problemaDePago } from './launchCampaignEnums'

const idOf = (value: string | { id: string } | null | undefined) => (typeof value === 'string' ? value : value?.id)
const unknown = () =>
  new ConflictError('Aún estamos verificando el resultado del pago. Conservamos el mismo intento y tu lugar.', 'HYBRID_PROVIDER_UNKNOWN')

export async function exigirCompraSinPagar(venueId: string, purchaseId: string) {
  const purchase = await prisma.hybridPurchase.findUnique({ where: { id: purchaseId, venueId } })
  if (!purchase) throw new NotFoundError('Compra no encontrada.')
  if (['COMPLETED', 'PAID', 'DELIVERING'].includes(purchase.status))
    throw new ConflictError('El pago ya fue confirmado. Puedes gestionar la renovación desde tus suscripciones.', 'HYBRID_ALREADY_PAID')
  return purchase
}

export async function cancelHybridPurchase(venueId: string, purchaseId: string, staffId: string, expired = false) {
  const purchase = await exigirCompraSinPagar(venueId, purchaseId)
  if (['CANCELLED', 'EXPIRED'].includes(purchase.status)) return { status: purchase.status }
  const operation = await prisma.hybridBillingOperation.findUnique({ where: { purchaseId_step: { purchaseId, step: 'SUBSCRIPTION' } } })
  const subscriptionId = purchase.stripeSubscriptionId ?? operation?.providerId
  let providerClosed = false
  let sinNadaEnStripe = false
  if (subscriptionId) {
    const sub = await stripe.subscriptions.retrieve(subscriptionId, {}, options)
    if (
      idOf(sub.customer) !== purchase.stripeCustomerId ||
      sub.metadata.hybridPurchaseId !== purchaseId ||
      sub.metadata.venueId !== venueId
    )
      throw unknown()
    const invoiceId = purchase.initialInvoiceId ?? idOf(sub.latest_invoice)
    if (!invoiceId) throw unknown()
    const readInvoice = async () => {
      const invoice = await stripe.invoices.retrieve(invoiceId, {}, options)
      if (idOf(invoice.customer) !== purchase.stripeCustomerId || idOf(invoice.parent?.subscription_details?.subscription) !== sub.id)
        throw unknown()
      return invoice
    }
    const invoice = await readInvoice()
    if (invoice.status === 'paid') {
      const { status } = await reconcileHybridInvoice(venueId, purchaseId, invoiceId)
      if (status === 'CANCELLED') return { status }
      throw new ConflictError('El pago ya fue confirmado. Estamos entregando tus accesos.', 'HYBRID_ALREADY_PAID')
    }
    await recordedStripeWrite(
      purchaseId,
      'VOID_INITIAL_INVOICE',
      { invoiceId },
      async (saved, idempotencyKey) => {
        const current = await readInvoice()
        if (current.status !== 'open') throw unknown()
        const closed = await stripe.invoices.voidInvoice(saved.invoiceId, {}, { ...options, idempotencyKey })
        if (closed.status !== 'void') throw unknown()
        return closed
      },
      async () => {
        const current = await readInvoice()
        return current.status === 'void' ? current : null
      },
    )
    await recordedStripeWrite(
      purchaseId,
      'CANCEL_UNPAID_SUBSCRIPTION',
      { subscriptionId },
      async (saved, idempotencyKey) => {
        const canceled = await stripe.subscriptions.cancel(
          saved.subscriptionId,
          { invoice_now: false, prorate: false },
          { ...options, idempotencyKey },
        )
        if (canceled.status !== 'canceled') throw unknown()
        return canceled
      },
      async () => {
        const current = await stripe.subscriptions.retrieve(subscriptionId, {}, options)
        if (idOf(current.customer) !== purchase.stripeCustomerId) throw unknown()
        return ['canceled', 'incomplete_expired'].includes(current.status) ? current : null
      },
    )
    providerClosed = true
  } else if (operation) {
    // Task 24: una operación anotada que nunca dejó nada en Stripe y ya pasó su ventana no puede crear nada: se cierra sin tocarlo.
    if (!(await operacionSinNadaEnStripe(purchase.stripeCustomerId, purchaseId, operation))) throw unknown()
    sinNadaEnStripe = true
  }
  return cerrarIntentoEnLaBase(
    venueId,
    purchaseId,
    staffId,
    expired,
    { providerClosed, sinNadaEnStripe },
    vencerSuApunte(venueId, purchaseId, purchase.cobroAlVencerId, staffId),
  )
}

/**
 * El cierre en la base de un intento ya cerrado en Stripe (o que nunca dejó nada ahí): libera lugares de campaña y créditos, termina
 * sus contratos y lo deja EXPIRED o CANCELLED. E6: `alCerrar` corre en la MISMA transacción (el apunte de la compra de un apunte).
 * 🔴 B4 P6: una compra pagada no se cierra (Avoqado tiene su dinero), salvo la que no se entregó, por una de sus dos salidas: `devuelta: true`,
 * se le devolvió todo lo cobrado con tarjeta (la entrega); `false`, pasó su plazo y ese dinero quedó en su caso (`terminarCompraSinEntregar`).
 * Las dos lo comprobaron con Stripe. Una entregada, nunca.
 */
export async function cerrarIntentoEnLaBase(
  venueId: string,
  purchaseId: string,
  staffId: string | null,
  expired: boolean,
  { providerClosed, sinNadaEnStripe, devuelta }: { providerClosed: boolean; sinNadaEnStripe: boolean; devuelta?: boolean },
  alCerrar?: (tx: Prisma.TransactionClient) => Promise<void>,
): Promise<{ status: string }> {
  return prisma.$transaction(async tx => {
    // Same row lock taken by the operation INSERT trigger: no create may start after this releases the place.
    await tx.$queryRaw`SELECT id FROM "HybridPurchase" WHERE id = ${purchaseId} FOR UPDATE`
    const current = await tx.hybridPurchase.findUniqueOrThrow({ where: { id: purchaseId, venueId } })
    if (['CANCELLED', 'EXPIRED'].includes(current.status)) return { status: current.status }
    if (current.status === 'COMPLETED' || (devuelta === undefined && ['PAID', 'DELIVERING'].includes(current.status)))
      throw new ConflictError('El pago ya fue confirmado.', 'HYBRID_ALREADY_PAID')
    const prepared = await tx.hybridBillingOperation.findUnique({ where: { purchaseId_step: { purchaseId, step: 'SUBSCRIPTION' } } })
    // Codex r2 #1: lo que se revisó en Stripe vale sólo si, bajo el candado, nadie guardó todavía una suscripción del intento.
    const sigueSinNada = sinNadaEnStripe && !current.stripeSubscriptionId && !prepared?.providerId
    if (!providerClosed && !sigueSinNada && (prepared || current.stripeSubscriptionId)) throw unknown()
    const redemptions = await tx.hybridRedemption.findMany({
      where: { purchaseId, status: 'RESERVED' },
      orderBy: { campaignId: 'asc' },
      take: 9,
    })
    if (redemptions.length > 8) throw unknown()
    for (const redemption of redemptions) {
      const changed = await tx.hybridCampaign.updateMany({
        where: { id: redemption.campaignId, reservedCount: { gt: 0 } },
        data: { reservedCount: { decrement: 1 } },
      })
      if (!changed.count) throw unknown()
    }
    await tx.hybridRedemption.updateMany({ where: { purchaseId, status: 'RESERVED' }, data: { status: 'RELEASED' } })
    await tx.hybridCreditAllocation.updateMany({ where: { purchaseId, status: 'RESERVED' }, data: { status: 'RELEASED' } })
    await tx.hybridContract.updateMany({ where: { purchaseId, venueId, endedAt: null }, data: { endedAt: new Date() } })
    const status = expired ? 'EXPIRED' : 'CANCELLED'
    await tx.hybridPurchase.update({ where: { id: purchaseId }, data: { status, lastIssue: null } })
    // E5: el conciliador cierra con `quotedById`, que en el cobro al vencer puede ser 'SYSTEM' (sin persona); E6: un MASTER_ADMIN
    // queda en `data.unknownStaffId`, no se pierde.
    const actor = normalizeLegacyActivityActor(staffId, {
      providerClosed,
      ...(sinNadaEnStripe ? { sinNadaEnStripe } : {}),
      ...(devuelta === undefined ? {} : { devuelta }),
    })
    await tx.activityLog.create({
      data: {
        venueId,
        staffId: actor.staffId,
        entity: 'HybridPurchase',
        entityId: purchaseId,
        action: `HYBRID_PURCHASE_${status}`,
        data: actor.data,
      },
    })
    if (alCerrar) await alCerrar(tx)
    return { status }
  })
}

/**
 * ¿La compra es de un plan nuevo? Lo decide su cotización (inmutable): un contrato sólo copia `planId` de su línea (`hybridProvision`), así
 * que sin una línea con `planId` (una compra clásica o de campaña) no puede tener contratos v2.
 */
export const llevaPlanNuevo = (quote: Prisma.JsonValue) =>
  ((quote as { lines?: Array<{ planId?: string | null }> } | null)?.lines ?? []).some(linea => linea.planId)

/** Un corte de Stripe trae `code` indefinido: sin código, como cuando no existe. */
const codigoDeLaFalla = (error: unknown) =>
  error instanceof Error && 'code' in error && error.code ? String(error.code) : 'HYBRID_RECONCILIATION_PENDING'

export async function reconcileHybridPurchase(venueId: string, purchaseId: string) {
  let purchase = await prisma.hybridPurchase.findUnique({ where: { id: purchaseId, venueId } })
  if (!purchase) throw new NotFoundError('Compra no encontrada.')
  // Ola r13 (C, coherencia r11 #3): una compra clásica cerrada contesta como develop, sin abrir nada.
  if (['EXPIRED', 'CANCELLED'].includes(purchase.status) && llevaPlanNuevo(purchase.quote)) {
    // Ola r5 (C, Codex b1e r3 #4): un contrato que quedó vivo bajo una compra ya cerrada (el cruce de aprovisionar con cancelar, antes
    // del candado de la ola r5) se termina aquí. El estado final de la compra no cambia (lo garantiza su disparador). Sólo los v2
    // (`planId`): los v1, como develop. Ola r9 (B, Codex r7 #2): lo decide el contrato v2, no el interruptor.
    // Ola r6 (L): el cierre correctivo deja su rastro en la bitácora, en la misma transacción.
    const estadoDeLaCompra = purchase.status
    const terminados = await prisma.$transaction(async tx => {
      const { count } = await tx.hybridContract.updateMany({
        where: { purchaseId, venueId, endedAt: null, planId: { not: null } },
        data: { endedAt: new Date() },
      })
      if (count)
        await tx.activityLog.create({
          data: {
            venueId,
            action: 'HYBRID_CONTRACT_ENDED_UNDER_CLOSED_PURCHASE',
            entity: 'HybridPurchase',
            entityId: purchaseId,
            data: { contratos: count, estadoDeLaCompra },
          },
        })
      return count
    })
    if (terminados) logger.warn('🚨 Conciliador híbrido: contratos vivos bajo una compra cerrada; terminados', { venueId, purchaseId })
    return { status: purchase.status }
  }
  if (['QUOTED', 'EXPIRED', 'CANCELLED'].includes(purchase.status)) return { status: purchase.status }
  if (!purchase.initialInvoiceId) {
    const provisioned = await provisionHybridPurchase(venueId, purchaseId)
    if (provisioned.status === 'EXPIRED' || provisioned.status === 'CANCELLED') return { status: provisioned.status }
    purchase = await prisma.hybridPurchase.findUniqueOrThrow({ where: { id: purchaseId, venueId } })
    // E6: la compra de un apunte con su cobro en proceso todavía no tiene factura anotada: se espera.
    if (!purchase.initialInvoiceId) return { status: provisioned.status }
  }
  let invoiceId = purchase.initialInvoiceId!
  // La vuelta entregó el mes pero dejó una baja sin terminar: su causa queda en `lastIssue` (sólo la ve operación), no como si nada.
  const bajaSinTerminar: { issue?: string } = {}
  if (purchase.status === 'COMPLETED' && purchase.stripeSubscriptionId) {
    const { cancelHybridContract, retomarCierreSinCobrar } = await import('./hybridManagement.service')
    await retomarCierreSinCobrar(venueId, purchaseId)
    const unfinished = await bajaAMedias(prisma, purchaseId)
    if (unfinished) {
      const [, contractId, revision] = unfinished.step.split(':')
      const baja = cancelHybridContract(venueId, contractId, purchase.quotedById, { expectedRevision: Number(revision) })
      // hz:126035cb:D19: una función comprada aparte cuya baja no se pudo terminar no se queda sin el mes que el banco sí cobró: se
      // entrega y la vuelta siguiente repite la baja. La de un plan nuevo frena la vuelta, como siempre.
      if (llevaPlanNuevo(purchase.quote)) await baja
      else
        await baja.catch(error => {
          bajaSinTerminar.issue = codigoDeLaFalla(error)
          logger.warn('Conciliador híbrido: no se pudo terminar una cancelación a medias; la siguiente vuelta la repite', {
            venueId,
            purchaseId,
            contractId,
            error,
          })
        })
    }
    const sub = await stripe.subscriptions.retrieve(purchase.stripeSubscriptionId, {}, options)
    invoiceId = idOf(sub.latest_invoice) ?? invoiceId
  }
  const result = await reconcileHybridInvoice(venueId, purchaseId, invoiceId)
  // A contract whose cancellation took effect ends here even when its subscription lives on (spec §4.3). After the
  // delivery, so a seat failure never delays paid access; a failure propagates and the sweep retries.
  if (purchase.status === 'COMPLETED') await endLapsedHybridContracts(venueId, purchaseId)
  if (purchase.status === 'COMPLETED' && result.status === 'PAYMENT_PENDING') return { status: 'RENEWAL_PENDING', ...bajaSinTerminar }
  if (
    ['PAYMENT_PENDING', 'ENDED'].includes(result.status) &&
    purchase.status !== 'COMPLETED' &&
    purchase.paymentExpiresAt &&
    purchase.paymentExpiresAt <= new Date()
  )
    // E6: la de un apunte se cierra con sus facturas y deja el apunte en FALLO (en el plazo) o VENCIDO; las demás, como antes.
    return purchase.cobroSinLaDuena
      ? cerrarCompraVencidaDeApunte(venueId, purchaseId)
      : cancelHybridPurchase(venueId, purchaseId, purchase.quotedById, true)
  // Una devolución o disputa trae su `issue` y manda.
  return { ...bajaSinTerminar, ...result }
}

/** A refunded legacy invoice may have funded several later purchases or customer-balance uses. */
async function queueCustomerFundingReview(invoice: Stripe.Invoice) {
  const customerId = idOf(invoice.customer)
  if (!customerId) return
  // The existing worker claims ten at a time; no unbounded webhook fan-out or new recurring job.
  await prisma.hybridPurchase.updateMany({
    where: { stripeCustomerId: customerId, status: 'COMPLETED', contracts: { some: { endedAt: null } } },
    data: { nextAttemptAt: new Date() },
  })
}

/** Returns true only for saved hybrid purchases; the common webhook wrapper retains its success/failure journal. */
export async function handleHybridStripeEvent(event: Stripe.Event): Promise<boolean> {
  // B4 P6: una devolución que no se completó llega a su compra por el mismo camino, desde su pago o su cobro (nunca desde su `re_…`).
  const devolucion = event.type === 'refund.failed' ? event.data.object : null
  const ganada = event.type === 'charge.dispute.closed' && event.data.object.status === 'won' ? event.data.object : null
  // Sin ningún negocio con la marca (la misma del lote) no hay plan nuevo que revisar: `false` como en develop, sin leer Stripe.
  // Techo aceptado (extremadamente raro): si la primera compra de todas se devuelve sin contrato aún y esa devolución falla, no abre caso.
  if (devolucion && !(await prisma.venue.findFirst({ where: { conContratosNuevos: true }, select: { id: true } }))) return false
  if (devolucion || event.type === 'charge.refunded' || event.type.startsWith('charge.dispute.')) {
    const chargeId =
      event.type === 'charge.refunded'
        ? (event.data.object as Stripe.Charge).id
        : idOf((event.data.object as Stripe.Dispute | Stripe.Refund).charge)
    let intentId = idOf(devolucion?.payment_intent)
    if (!intentId && chargeId) intentId = idOf((await stripe.charges.retrieve(chargeId, {}, options)).payment_intent)
    if (!intentId) {
      if (devolucion && !chargeId)
        logger.error('🚨 Una devolución no se completó y Stripe no dice de qué cobro era: búscala en Stripe', { devolucion: devolucion.id })
      return false
    }
    const payments = await stripe.invoicePayments.list(
      { payment: { type: 'payment_intent', payment_intent: intentId }, limit: 100 },
      options,
    )
    if (payments.has_more) throw unknown()
    let handled = false
    for (const invoiceId of new Set(payments.data.map(p => idOf(p.invoice)).filter((id): id is string => Boolean(id)))) {
      const invoice = await stripe.invoices.retrieve(invoiceId, {}, options)
      const subscriptionId = idOf(invoice.parent?.subscription_details?.subscription)
      const purchase = subscriptionId ? await prisma.hybridPurchase.findUnique({ where: { stripeSubscriptionId: subscriptionId } }) : null
      if (devolucion) {
        // 🔴 Antes de cualquier efecto: la de un plan clásico o de una campaña se queda como en develop, sin escribir nada.
        if (!purchase || !llevaPlanNuevo(purchase.quote)) continue
        // El caso, antes de conciliar: si conciliar falla, el aviso se repite y el caso ya está. Se abre aunque el plan vuelva.
        const { venueId, id: compra, stripeSubscriptionId: suscripcion } = purchase
        await abrirCasos(prisma, [casoDeDevolucionFallida({ venueId, compra, suscripcion, factura: invoiceId }, devolucion)])
      }
      await queueCustomerFundingReview(invoice)
      if (!purchase) continue
      const quedo = ['QUOTED', 'CANCELLED', 'EXPIRED'].includes(purchase.status)
        ? purchase
        : await reconcileHybridInvoice(purchase.venueId, purchase.id, invoiceId)
      // La disputa ganada con la compra ya terminada, aunque fuera mientras este aviso esperaba su candado: ese dinero volvió y nadie más
      // lo mira. Con la compra viva, la atiende la entrega.
      if (ganada && ['CANCELLED', 'EXPIRED'].includes(quedo.status) && llevaPlanNuevo(purchase.quote)) {
        const { venueId, id: compra, stripeSubscriptionId: suscripcion } = purchase
        await abrirCasos(prisma, [casoDeDisputaGanada({ venueId, compra, suscripcion, factura: invoiceId }, ganada)])
      }
      handled = true
    }
    return handled
  }
  let invoiceId: string | undefined
  let subscriptionId: string | undefined
  let purchaseId: string | undefined
  if (event.type.startsWith('invoice.')) {
    const invoice = event.data.object as Stripe.Invoice
    invoiceId = invoice.id
    subscriptionId = idOf(invoice.parent?.subscription_details?.subscription)
    purchaseId = invoice.parent?.subscription_details?.metadata?.hybridPurchaseId
  } else if (event.type.startsWith('customer.subscription.')) {
    const sub = event.data.object as Stripe.Subscription
    subscriptionId = sub.id
    purchaseId = sub.metadata?.hybridPurchaseId
  } else if (event.type.startsWith('credit_note.')) {
    const note = event.data.object as Stripe.CreditNote
    invoiceId = idOf(note.invoice)
    if (invoiceId) {
      const invoice = await stripe.invoices.retrieve(invoiceId, {}, options)
      await queueCustomerFundingReview(invoice)
      subscriptionId = idOf(invoice.parent?.subscription_details?.subscription)
    }
  } else return false
  if (!subscriptionId && !purchaseId) return false
  const purchase = await prisma.hybridPurchase.findUnique({
    where: purchaseId ? { id: purchaseId } : { stripeSubscriptionId: subscriptionId! },
  })
  if (!purchase) return false
  if (['CANCELLED', 'EXPIRED', 'QUOTED'].includes(purchase.status)) return true
  if (!purchase.initialInvoiceId) await provisionHybridPurchase(purchase.venueId, purchase.id)
  if (invoiceId) await reconcileHybridInvoice(purchase.venueId, purchase.id, invoiceId)
  else await reconcileHybridPurchase(purchase.venueId, purchase.id)
  return true
}

import { retry, shouldRetryDbConnectionError } from '@/utils/retry'
import logger from '@/config/logger'

/** Shares the platform reconciliation clock; a venue's pending attempt survives paused sales and process restarts. */
export async function reconcileHybridBatch() {
  // Ola r5 (C): una compra cerrada con un contrato v2 vivo (el conciliador lo termina). Ola r8 (A, Codex b1e r6 #1): y una entregada cuyo
  // contrato v2 terminó hace menos que la gracia: una renovación que Stripe cobró con el aviso perdido se entrega por la entrega de
  // siempre o, si ya no se puede, abre su caso de dinero. Ola r9 (B, Codex r7 #2): sólo compras con un contrato v2, con el interruptor
  // apagado o prendido; sin contratos v2 no hay ninguna y el lote es el de develop.
  // Ola r13 (B, Codex r11 #2): un contrato v2 sólo existe en un negocio con la marca (la pone su escritor en la misma transacción); sin
  // ninguno, ni se buscan: el lote es el de develop más esta lectura (la misma de la r12 C en el vigilante y el barrido).
  const conMarca = await retry(() => prisma.venue.findFirst({ where: { conContratosNuevos: true }, select: { id: true } }), {
    retries: 2,
    initialDelay: 1500,
    shouldRetry: shouldRetryDbConnectionError,
    context: 'hybrid-reconciliation.marca',
  })
  const deV2: Prisma.HybridPurchaseWhereInput[] = !conMarca
    ? []
    : [
        { status: { in: ['CANCELLED', 'EXPIRED'] }, contracts: { some: { endedAt: null, planId: { not: null } } } },
        {
          status: 'COMPLETED',
          contracts: { some: { planId: { not: null }, endedAt: { gte: new Date(Date.now() - GRACIA_DIAS * 86_400_000) } } },
        },
      ]
  const rows = await retry(
    () =>
      prisma.hybridPurchase.findMany({
        where: {
          nextAttemptAt: { lte: new Date() },
          OR: [{ status: { in: COMPRA_SIN_TERMINAR } }, { status: 'COMPLETED', contracts: { some: { endedAt: null } } }, ...deV2],
        },
        select: { id: true, venueId: true, status: true, nextAttemptAt: true, attemptCount: true, stripeCustomerId: true },
        orderBy: [{ nextAttemptAt: 'asc' }, { id: 'asc' }],
        take: 10,
      }),
    { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'hybrid-reconciliation.findDue' },
  )
  const deadline = Date.now() + 55000
  for (const row of rows) {
    if (Date.now() >= deadline) break
    const claimed = await prisma.hybridPurchase.updateMany({
      where: { id: row.id, nextAttemptAt: row.nextAttemptAt, status: row.status },
      data: { nextAttemptAt: new Date(Date.now() + 300000), attemptCount: { increment: 1 } },
    })
    if (!claimed.count) continue
    try {
      const result = await reconcileHybridPurchase(row.venueId, row.id)
      // Ola r6 (A): si el aviso de Stripe del rechazo se perdió, el conciliador deja la misma evidencia (nunca tumba la conciliación).
      // Ola r7 (B, Codex b1e r5 #2): también si la cobranza de Stripe ya canceló la suscripción en sus 3 días (GRACE_PERIOD).
      // hz:126035cb:D20: con la marca o sin ella: la de una función comprada aparte también se avisa.
      if (result.status === 'RENEWAL_PENDING' || result.status === 'GRACE_PERIOD')
        await avisarSiStripeLaRechazo(row.venueId, row.id).catch(error =>
          logger.warn('Conciliador híbrido: no se pudo revisar si la renovación se rechazó', {
            venueId: row.venueId,
            purchaseId: row.id,
            error,
          }),
        )
      await prisma.hybridPurchase.update({
        where: { id: row.id },
        data: {
          lastIssue: 'issue' in result && typeof result.issue === 'string' ? result.issue : null,
          nextAttemptAt: new Date(Date.now() + 15 * 60000),
        },
      })
    } catch (error) {
      const code = codigoDeLaFalla(error)
      // Una devolución o disputa sigue abierta aunque la vuelta truene: no se pisa con el código de la falla.
      const actual = await prisma.hybridPurchase.findUnique({ where: { id: row.id }, select: { lastIssue: true } })
      await prisma.hybridPurchase.update({
        where: { id: row.id },
        data: {
          lastIssue: problemaDePago(actual?.lastIssue) ?? code,
          nextAttemptAt: new Date(Date.now() + Math.min(60, 2 ** Math.min(row.attemptCount, 6)) * 60000),
        },
      })
      logger.warn('Hybrid purchase awaiting reconciliation', {
        venueId: row.venueId,
        purchaseId: row.id,
        code,
        attempt: row.attemptCount + 1,
      })
      // Codex b1e r1 #4: la primera factura de un plan v2 pagada y sin entregar pasado su plazo abre su caso de dinero. Su falla no frena
      // el lote: la siguiente vuelta lo repite. Ola r13 (B): la de una compra ya entregada pide un contrato v2 (y la marca); sin ella no
      // se busca. La primera factura sí: el primer plan v2 que se compra todavía no tiene contrato ni marca.
      if (conMarca || row.status !== 'COMPLETED')
        await import('@/services/planesLibres/barrido.service')
          .then(m => m.abrirCasoDeCompraPagadaSinEntregar(row.venueId, row.id, code))
          .catch(detectorError => logger.warn('Hybrid purchase money-case check failed', { purchaseId: row.id, error: detectorError }))
    }
    // B4 P6: su saldo a favor, si el pago de donde salió ya no lo tiene Avoqado, deja su caso, sea de un plan o de una campaña. Antes de
    // terminarla: ya cerrada, nadie la vuelve a visitar. Aparte de lo demás: un saldo que no se pudo leer no la deja abierta.
    if (row.stripeCustomerId)
      await revisarSaldoAFavor(row.venueId, row.stripeCustomerId).catch(error =>
        logger.warn('Conciliador híbrido: no se pudo revisar su saldo a favor', {
          venueId: row.venueId,
          purchaseId: row.id,
          error,
        }),
      )
    // B4 P6: haya contestado o tronado la entrega, y ya con su caso: la que no se pudo entregar termina pasado su plazo.
    if (row.status !== 'COMPLETED')
      await import('@/services/planesLibres/barrido.service')
        .then(m => m.terminarCompraSinEntregar(row.venueId, row.id))
        .catch(error =>
          logger.warn('Conciliador híbrido: no se pudo terminar la compra sin entregar; la siguiente vuelta lo repite', {
            venueId: row.venueId,
            purchaseId: row.id,
            error,
          }),
        )
  }
}

/**
 * Ola r6 (A, revisión r5 Important = Codex b1e r4 #2): la renovación de un plan v2 que Stripe ya intentó cobrar y rechazó (su factura de
 * ciclo sigue abierta con `attempt_count > 0`) deja el MISMO aviso COBRO_FALLIDO que el webhook `invoice.payment_failed`
 * (`avisarRenovacionFallida`, idempotente). Sin él, si ese webhook se perdía, la obligación se quedaba «cobrándose» sus 3 días sin
 * «Pagar ahora». `true` sólo si esta llamada lo mandó. El caso general del webhook perdido es otra tarjeta (hz:e5b93316:D4).
 *
 * hz:126035cb:D20: la de una función comprada aparte, igual, y sin leer Stripe de más: sólo en sus 3 días, si algo se renueva y si nadie la
 * ha avisado.
 */
export async function avisarSiStripeLaRechazo(venueId: string, purchaseId: string) {
  const contrato = await prisma.hybridContract.findFirst({
    where: { purchaseId, venueId, endedAt: null },
    select: { stripeSubscriptionId: true, planId: true, purchase: { select: { contracts: DE_LA_COMPRA } } },
    orderBy: { id: 'asc' },
  })
  if (!contrato) return false
  if (!contrato.planId) {
    const paraFecha = pagadoHasta(contrato.purchase.contracts)
    const ahora = new Date()
    if (!paraFecha || paraFecha > ahora || ahora >= masGracia(paraFecha) || !funcionesVivas(contrato.purchase.contracts).length)
      return false
    if (await prisma.avisoDelPlan.findFirst({ where: { venueId, tipo: 'COBRO_FALLIDO_SUELTA', paraFecha }, select: { id: true } }))
      return false
  }
  const sub = await stripe.subscriptions.retrieve(contrato.stripeSubscriptionId, { expand: ['latest_invoice'] }, options)
  const factura = typeof sub.latest_invoice === 'object' ? sub.latest_invoice : null
  // Ola r7 (B): abierta, o incobrable si la cobranza de Stripe ya canceló la suscripción en sus 3 días.
  const sigueSinPagar = factura?.status === 'open' || factura?.status === 'uncollectible'
  if (!factura || factura.billing_reason !== 'subscription_cycle' || !sigueSinPagar || !factura.attempted) return false
  if (!(factura.attempt_count > 0)) return false
  // Ola r7 (B, Astra; ronda 1): el ciclo de ESA factura con el MISMO lector que la entrega y el webhook (`cicloDeLaFactura`). El aviso
  // sólo sale si es la renovación que la obligación espera; sin esa evidencia, nada (la falta de evidencia nunca ofrece otro cargo).
  const ciclo = cicloDeLaFactura(factura)
  if (!ciclo) return false
  const { avisarRenovacionFallida } = await import('@/services/planesLibres/avisosDelPlan.service')
  return avisarRenovacionFallida(sub.id, new Date(), new Date(ciclo.inicio * 1000))
}
