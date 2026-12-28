import { Prisma } from '@prisma/client'
import { normalizeLegacyActivityActor } from '@/lib/activityAuditActor'
import prisma from '@/utils/prismaClient'
import { ConflictError, NotFoundError } from '@/errors/AppError'
import logger from '@/config/logger'
import { logAction } from '@/services/dashboard/activity-log.service'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import { stripe, STRIPE_DENTRO_DEL_CANDADO, stripeAfirmaQueNoExiste } from '@/services/stripe.service'
import { fromStripeAmount } from '@/services/payments/providers/money'
import { subscriptionPeriod } from '@/utils/stripeSubscriptionPeriod'
import { anotarObservada, bajaAMedias, hybridHash, recordedStripeWrite } from './hybridProvider'
import { hybridFundingReader } from './hybridFundingGraph'
import { readHybridCreditSource, tarjetaQueHereda } from './hybridSources'
import type { HybridQuoteSnapshot } from './hybridPurchase.service'
import { ensureHybridSchedule } from './hybridSchedule'
import { hybridOfferDefinition } from './hybridOffer.schema'
import { executeSeatReconciliation } from '@/services/dashboard/seatReconciliation.service'
import { settleBasicSeats, settleSeatsAfterHybridDelivery, unsettledCheckoutSeatChoice } from './hybridSeats'
import { isBasicPlanDefinition } from './basicPlanAccess'
import { finDelSegundoDeLaFrontera } from './hybridPlanCatchUp'
import { cicloDeLaFactura } from './cicloDeLaFactura'
import { finDeLaConcesion, recortarConcesiones } from './hybridCoverage'
import { detectarPagadaAparteDespues } from '@/services/billing/pagadaAparteQueElPlanDa'
import { abrirCasos } from '@/services/moneyCases/abrirCasos'
import { casoDeFacturaSinEntregar, llaveDelCaso } from '@/services/moneyCases/facturaPagadaSinEntregar'
import {
  cobroEnCursoSiVencio,
  finDeLaGraciaPagada,
  GRACIA_DIAS,
  pagadoPorAdelantado,
  planQueManda,
  TIMEOUT_CON_ESPERA_DEL_CANDADO_MS,
  tomarCandadosDelPlan,
} from '@/services/planesLibres/planQueManda'
import {
  anotarPasoAGratis,
  antesDeEntregarUnPlan,
  contratosV2DeOrigenTerminados,
  entregarElCambioDePlan,
} from '@/services/planesLibres/entregaDePlan'

const idOf = (value: string | { id: string } | null | undefined) => (typeof value === 'string' ? value : value?.id)
const mismatch = () =>
  new ConflictError('No pudimos verificar la cobertura pagada. Conservamos tu compra para revisarla.', 'HYBRID_DELIVERY_UNVERIFIED')
type Composition = Array<{ contractId: string; itemId: string; featureCodes: string[]; priceId: string; amount: string }>

/**
 * The delivery's one «not paid» criterion for a period: open dispute, fully refunded, or funded below the sum of its lines
 * (`expected`). The price-gap report repeats it in SQL (`periodFundedSql`); its integration test checks both agree.
 */
export function hybridPeriodInvalid(
  funding: { funded: Prisma.Decimal.Value; refunded: Prisma.Decimal.Value; disputed: boolean },
  expected: Prisma.Decimal,
) {
  return funding.disputed || new Prisma.Decimal(funding.refunded).gte(funding.funded) || new Prisma.Decimal(funding.funded).lt(expected)
}

/**
 * Ola r10 (A2): ¿otro plan pagado cubre hoy al negocio fuera de la suscripción `suscripcion`? Un periodo con tarjeta de otra suscripción
 * (el lector común de lo pagado por delante) o un prepago que manda. Con uno, restaurar un periodo revertido daría doble cobertura.
 * ponytail: un prepago de menor rango debajo de un plan mayor que manda no se ve aquí; leer los contratos locales si llega a pasar.
 */
async function otroPlanPagadoManda(tx: Prisma.TransactionClient, venueId: string, suscripcion: string): Promise<boolean> {
  const ahora = new Date()
  if ((await pagadoPorAdelantado(venueId, ahora, tx)).some(p => p.stripeSubscriptionId !== suscripcion)) return true
  const manda = await planQueManda(venueId, ahora, tx)
  return manda.fuente === 'LOCAL' && manda.tipo === 'PREPAGO'
}

/** B4 P6: la que el crédito cubrió entera nace sin tarjeta y, al acabarse ese saldo, no habría con qué cobrarle: se queda con la que hereda. */
async function heredarTarjeta(venueId: string, purchaseId: string, suscripcion: string, origenes: HybridQuoteSnapshot['sources']) {
  const tarjeta = await tarjetaQueHereda(origenes)
  if (!tarjeta) return
  try {
    await stripe.subscriptions.update(suscripcion, { default_payment_method: tarjeta.id }, STRIPE_DENTRO_DEL_CANDADO)
  } catch (error) {
    if (!stripeAfirmaQueNoExiste(error)) throw error
    logger.warn('Compra híbrida: la tarjeta de la suscripción que reemplaza ya no existe en Stripe; la nueva se queda sin tarjeta', {
      suscripcion,
      paymentMethodId: tarjeta.id,
    })
    return
  }
  // Ante un cargo reclamado: con qué tarjeta se cobra desde entonces y de cuál venía. Al reintentar ya la trae, y no llega aquí.
  await logAction({
    venueId,
    action: 'TARJETA_DEL_PLAN_HEREDADA',
    entity: 'HybridPurchase',
    entityId: purchaseId,
    data: {
      stripePaymentMethodId: tarjeta.id,
      last4: tarjeta.last4,
      stripeSubscriptionId: suscripcion,
      deLaSuscripcion: tarjeta.deLaSuscripcion,
    },
  })
}

/**
 * B4 P6: la compra de una tarjeta guardada se devolvió, pasó su plazo sin entregarse (`motivo`) o la canceló a mano sin pagar
 * (`canceladaPor`): su apunte termina con ella. Vivo, «Tu plan» seguía diciendo que se está cobrando, no dejaba guardar otra tarjeta y
 * tapaba el «No pudimos cobrar» de su siguiente plan. Sin correo: no hubo un cobro que fallara. Cancelada a mano, un FALLO o REVISAR se
 * queda: es lo que deja «Pagar ahora» en sus 3 días. Y sólo termina el cobro de ESA compra: una cotización vieja del mismo apunte no
 * detiene el de otra.
 */
export const vencerSuApunte =
  (
    venueId: string,
    purchaseId: string,
    apunteId: string | null,
    canceladaPor?: string,
    motivo = canceladaPor ? 'COMPRA_CANCELADA' : 'COMPRA_DEVUELTA',
  ) =>
  async (tx: Prisma.TransactionClient) => {
    if (!apunteId) return
    const { count } = await tx.cobroAlVencer.updateMany({
      where: {
        id: apunteId,
        venueId,
        ...(canceladaPor ? { estado: 'COBRANDO', purchaseId } : { estado: { in: ['COBRANDO', 'FALLO', 'REVISAR'] } }),
      },
      data: { estado: 'VENCIDO', revision: { increment: 1 } },
    })
    if (count)
      await writeLegacyActivityAuditTx(tx, {
        staffId: canceladaPor ?? null,
        venueId,
        action: 'COBRO_AL_VENCER_VENCIDO',
        entity: 'CobroAlVencer',
        entityId: apunteId,
        data: { motivo, purchaseId },
      })
  }

/**
 * Una a la vez por compra: la entrega y la salida de la que no se pudo entregar (`terminarCompraSinEntregar`) comparten este candado.
 * `assertLive`: que siga tomado, antes de cada escritura. `hybrid-close` es el del cierre sin cobrar (hz:126035cb:D19): va aparte porque
 * por dentro entrega, y con la misma llave se esperaría a sí mismo.
 */
export async function conCandadoDeLaEntrega<T>(
  purchaseId: string,
  hacer: (assertLive: () => Promise<void>) => Promise<T>,
  candado: 'hybrid-delivery' | 'hybrid-close' = 'hybrid-delivery',
): Promise<T> {
  const deadline = Date.now() + 550000
  // ponytail: one connection per in-flight purchase; move to fenced leases only if this becomes material load.
  return prisma.$transaction(
    async lock => {
      await lock.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`${candado}:${purchaseId}`}))::text`
      return hacer(async () => {
        if (Date.now() >= deadline) throw mismatch()
        await lock.$queryRaw`SELECT 1`
      })
    },
    { timeout: 600000, maxWait: 5000 },
  )
}

/**
 * B4 P6: lo que se pregunta antes de cerrar una compra sin entregar: ¿todavía no? Sólo si una renovación suya que sí se entregó le sigue
 * dando plan, o si Stripe está cobrando algo ahora. Si no, lo que quedó abierto se anula (pagado con la compra ya cerrada, nadie lo
 * entregaría ni abriría su caso) y cada factura pagada que nunca se entregó queda en su caso: ese dinero lo cuida el caso, no la compra
 * abierta. `vistas`: las que quien pregunta ya juzgó.
 */
export async function quedaOtroCobro(venueId: string, purchaseId: string, suscripcion: string, vistas: string[] = []): Promise<boolean> {
  const daPlan = await prisma.hybridPaymentPeriod.findFirst({
    where: {
      venueId,
      stripeSubscriptionId: suscripcion,
      stripeInvoiceId: { notIn: vistas },
      revertidoAt: null,
      endsAt: { gt: new Date(Date.now() - GRACIA_DIAS * 86_400_000) },
    },
    select: { id: true },
  })
  if (daPlan) return true
  return quedaAlgoPorCobrar(venueId, purchaseId, suscripcion, vistas)
}

/**
 * Lo que quedó abierto en la suscripción se anula y cada factura pagada que nunca se entregó queda en su caso. `true`: Stripe está cobrando
 * algo ahora, y eso no se anula: se vuelve a preguntar en la siguiente vuelta.
 */
async function quedaAlgoPorCobrar(venueId: string, purchaseId: string, suscripcion: string, vistas: string[] = []): Promise<boolean> {
  const { cerrarFacturasSinPagar } = await import('./hybridProvision.service')
  const { abrirCasoDeFacturaSinEntregar } = await import('@/services/planesLibres/barrido.service')
  // Las que ya tienen su periodo, de una vez: sin ellas se vuelve a leer la lista de Stripe por cada mes que pagó.
  const entregadas = await prisma.hybridPaymentPeriod.findMany({
    where: { venueId, stripeSubscriptionId: suscripcion },
    select: { stripeInvoiceId: true },
    orderBy: [{ endsAt: 'desc' }, { id: 'desc' }],
    take: 100,
  })
  const revisadas = new Set([...vistas, ...entregadas.map(p => p.stripeInvoiceId)])
  for (;;) {
    const facturas = await cerrarFacturasSinPagar(suscripcion, revisadas)
    if (facturas === 'CERRADAS') return false
    // La misma dos veces (la lista de Stripe todavía la da por abierta): la relee la siguiente vuelta del conciliador.
    if (facturas === 'EN_PROCESO' || revisadas.has(facturas.pagada)) return true
    await abrirCasoDeFacturaSinEntregar(venueId, { purchaseId, stripeSubscriptionId: suscripcion }, facturas.pagada)
    revisadas.add(facturas.pagada)
  }
}

/**
 * Always reads live provider state; webhook order and browser success redirects are never payment authority.
 * B4 P6: `alCerrar` corre en la transacción que cierra una compra devuelta; sin él (un aviso de Stripe, el conciliador), vence su apunte.
 */
export async function reconcileHybridInvoice(
  venueId: string,
  purchaseId: string,
  invoiceId: string,
  alCerrar?: (tx: Prisma.TransactionClient) => Promise<void>,
) {
  return conCandadoDeLaEntrega(purchaseId, assertLive => reconcileInvoice(venueId, purchaseId, invoiceId, assertLive, alCerrar))
}

async function reconcileInvoice(
  venueId: string,
  purchaseId: string,
  invoiceId: string,
  assertLive: () => Promise<void>,
  alCerrar?: (tx: Prisma.TransactionClient) => Promise<void>,
) {
  const purchase = await prisma.hybridPurchase.findUnique({
    where: { id: purchaseId, venueId },
    include: { contracts: { include: { publication: true }, orderBy: { id: 'asc' }, take: 9 } },
  })
  if (!purchase) throw new NotFoundError('Compra no encontrada.')
  const quote = purchase.quote as unknown as HybridQuoteSnapshot
  // B4 P6: Avoqado la terminó mientras el aviso de su propia cancelación esperaba el candado: ya no hay nada que conciliar. Con un contrato
  // vivo debajo sí truena: quien lo cierra necesita ese error para abrir el caso de su cobro.
  if (purchase.status === 'CANCELLED' && quote.lines.some(line => line.planId) && purchase.contracts.every(c => c.endedAt))
    return { status: 'CANCELLED' }
  if (
    !purchase.stripeSubscriptionId ||
    !purchase.stripeCustomerId ||
    !purchase.contracts.length ||
    purchase.contracts.length > 8 ||
    ['QUOTED', 'EXPIRED', 'CANCELLED'].includes(purchase.status)
  )
    throw mismatch()
  // A Plan Básico carries its own seat cap: its team moves at the same points as a plan tier's (spec decision 3).
  const hasBasicPlan = purchase.contracts.some(contract => isBasicPlanDefinition(contract.publication.definition))
  const [sub, invoice] = await Promise.all([
    stripe.subscriptions.retrieve(purchase.stripeSubscriptionId, {}, STRIPE_DENTRO_DEL_CANDADO),
    stripe.invoices.retrieve(invoiceId, {}, STRIPE_DENTRO_DEL_CANDADO),
  ])
  if (
    sub.id !== purchase.stripeSubscriptionId ||
    idOf(sub.customer) !== purchase.stripeCustomerId ||
    sub.metadata.hybridPurchaseId !== purchaseId ||
    sub.metadata.venueId !== venueId ||
    sub.metadata.quoteHash !== purchase.quoteHash ||
    idOf(invoice.customer) !== purchase.stripeCustomerId ||
    idOf(invoice.parent?.subscription_details?.subscription) !== sub.id ||
    invoice.currency !== 'mxn'
  )
    throw mismatch()
  // Planes libres E3 (decisión 5): un plan v2 ya pagado no termina porque Stripe canceló la suscripción (la cobranza, en sus 3 días):
  // sus concesiones duran su periodo + la gracia y el corte lo hace el barrido. Con la factura pagada se entrega aunque Stripe ya la
  // haya cancelado (R21). Una compra v2 que nunca se pagó, `incomplete_expired` y todo lo clásico terminan como hoy.
  const esV2 = purchase.contracts.every(contract => contract.planId)
  const sigueEnSuGracia = sub.status === 'canceled' && esV2 && (purchase.status === 'COMPLETED' || invoice.status === 'paid')
  // B4 P6: si Stripe la canceló por algo que no es el rechazo de su cobro (una disputa, o alguien la canceló ahí), ya no cobra: se anota
  // también cuando no se entrega nada. Con el rechazo, o sin motivo, sigue siendo «No pudimos cobrar»: sus 3 días y «Pagar ahora».
  const motivo = sub.cancellation_details?.reason
  const yaNoCobra = sigueEnSuGracia && !!motivo && motivo !== 'payment_failed'
  if (sigueEnSuGracia && invoice.status !== 'paid') {
    if (yaNoCobra) await anotarObservada(prisma, purchaseId, 'CANCEL_AT_CUT', { subscriptionId: sub.id }, sub.id)
    // Ola r8 (B, Codex b1e r6 #2): la gracia la dan sus periodos pagados (el lector común), no sus concesiones: un plan que sólo sube el
    // tope de usuarios no tiene ninguna y salía ENDED sin recuperar el aviso del rechazo. Ola r9 (B, Codex r7 #2): siempre (sólo llega
    // aquí un contrato v2), con el interruptor apagado o prendido.
    const fin = await finDeLaGraciaPagada(venueId, sub.id, new Date())
    return fin ? { status: 'GRACE_PERIOD', accessUntil: fin.toISOString() } : { status: 'ENDED' }
  }
  // A plan that dies with its subscription leaves the venue on Free unless something else pays for one (spec §4.3). So
  // does a replacement that dies before delivering: its REPLACE step may already have cancelled the classic plan, whose
  // webhook left the cap to this delivery. Safe while that origin lives (the cap is null, a no-op). After the commit,
  // so the revoked grants are what the cap sees; idempotent, so a replayed webhook is harmless. A replacement that never
  // settled its team applies the owner's «who stays» choice from checkout, as the paid path does.
  // Ola r10 (C): not a plan v2 purchase. It only gets here unpaid (a paid one is still in its grace, above), so its REPLACE step never
  // ran and the plan it was replacing goes on; its choice belongs to the plan it bought, which never governed, and applying it turned
  // off people who fit in the plan that goes on. That plan's own choice still applies (`seleccionPorAplicar`). B4 P6: a refunded one
  // that never got delivered does get here paid; its choice doesn't count either: the plan it bought never governed.
  // hz:e5b93316:D6: ni con el contrato que iba a reemplazar todavía vivo: ése puede tener tope (el Básico), y abandonar el pago apagaba a
  // quien no había elegido aunque su plan seguía.
  const sinSuEleccion = async () =>
    quote.lines.some(line => line.planId) ||
    !!(await prisma.hybridContract.findFirst({
      where: { venueId, stripeSubscriptionId: { in: quote.replaces }, endedAt: null },
      select: { id: true },
    }))
  const ajustarElEquipo = async () => {
    if (quote.replaces.length > 0)
      await executeSeatReconciliation(
        venueId,
        (await sinSuEleccion()) ? {} : { keepStaffVenueIds: await unsettledCheckoutSeatChoice(purchaseId, quote) },
      )
    else if (hasBasicPlan || purchase.contracts.some(contract => contract.planTier)) await executeSeatReconciliation(venueId)
  }
  // B4 P6 (Codex, ronda 3 de P5, #3): pagada, nunca entregada y devuelto todo lo que se le cobró con tarjeta: ya no hay nada que entregar, y
  // la compra termina. Sin esto se quedaba pendiente para siempre y ella no podía volver a contratar. Si su suscripción sigue viva, Avoqado
  // la cancela (una de campaña, sólo ya cancelada, como antes). Antes de la composición: si es la que no cuadra, nunca llegaría.
  const leido =
    purchase.status !== 'COMPLETED' &&
    (esV2 || sub.status === 'canceled') &&
    invoice.status === 'paid' &&
    invoiceId === purchase.initialInvoiceId
      ? await hybridFundingReader(venueId).invoice(invoice)
      : null
  // «Algo devuelto»: una sin un peso que devolver no se cierra por aquí. El menor de los dos: `refunded` nunca pasa de `funded`, y lo cobrado
  // puede traer los menos de $10 que le faltaron en otro cobro. Sin nada cobrado con tarjeta, contra el saldo que la pagó.
  if (
    leido &&
    !leido.disputed &&
    Number(leido.refunded) > 0 &&
    new Prisma.Decimal(leido.refunded).gte(Number(leido.settled) ? Prisma.Decimal.min(leido.settled, leido.funded) : leido.funded)
  ) {
    const conCredito = new Prisma.Decimal(leido.funded).sub(leido.refunded)
    const ultima = idOf(sub.latest_invoice)
    if (!ultima || ultima === invoiceId || !(await quedaOtroCobro(venueId, purchaseId, sub.id, [invoiceId]))) {
      // Lo que pagó con el crédito de su plan anterior, o con saldo a favor: una persona revisa si ese plan sigue vivo.
      if (conCredito.gt(0))
        await abrirCasos(prisma, [
          casoDeFacturaSinEntregar({ venueId, compra: purchaseId, suscripcion: sub.id, factura: invoiceId }, conCredito),
        ])
      await assertLive()
      // Si Stripe no deja cancelarla, sigue de largo, como antes: su periodo queda sellado y la vuelta siguiente la cancela y termina. Tronar
      // aquí la dejaría sin periodo, y el detector le abriría un caso a un dinero que ya se devolvió.
      const { cancelarAlCorte } = await import('@/services/planesLibres/barrido.service')
      const cancelada =
        sub.status === 'canceled' ||
        (await cancelarAlCorte(purchaseId, sub.id, 'CANCEL_UNDELIVERED').then(
          () => true,
          error => {
            logger.warn('Compra híbrida: Stripe no dejó cancelar la suscripción de una compra ya devuelta; la siguiente vuelta lo repite', {
              venueId,
              purchaseId,
              stripeSubscriptionId: sub.id,
              error,
            })
            return false
          },
        ))
      if (cancelada) {
        // El equipo, antes de cerrar: si falla, la compra sigue abierta y se repite.
        await ajustarElEquipo()
        const { cerrarIntentoEnLaBase } = await import('./hybridLifecycle.service')
        return cerrarIntentoEnLaBase(
          venueId,
          purchaseId,
          null,
          false,
          { providerClosed: true, sinNadaEnStripe: false, devuelta: true },
          alCerrar ?? vencerSuApunte(venueId, purchaseId, purchase.cobroAlVencerId),
        )
      }
    }
    // Todavía no termina, y con crédito saldría válida: entregarla sería dar un plan cuyo cobro ya se devolvió. Una de campaña llega aquí ya
    // cancelada: abajo termina su acceso, como antes.
    if (esV2 && conCredito.gt(0)) return { status: 'PAYMENT_REVERSED', issue: 'HYBRID_PAYMENT_REVERSED' }
  }
  if (!sigueEnSuGracia && ['canceled', 'incomplete_expired'].includes(sub.status)) {
    // hz:126035cb:D21: pagar tarde no revive una función suelta, así que su factura abierta se anula ANTES de terminarla: si Stripe falla,
    // el contrato sigue abierto y la vuelta siguiente lo repite (su acceso se acaba solo, por la fecha de sus concesiones). Lo que paguen
    // con el contrato ya terminado abre su caso. Un plan nuevo no: pagar tarde sí se lo entrega (R21). La que nunca se entregó, tampoco:
    // la termina quien termina las compras sin entregar.
    if (!esV2 && purchase.status === 'COMPLETED') {
      if (purchase.contracts.some(contract => !contract.endedAt)) {
        if (await quedaAlgoPorCobrar(venueId, purchaseId, sub.id)) return { status: 'PAYMENT_PENDING' }
      } else if (invoice.status === 'paid') {
        const { abrirCasoDeFacturaSinEntregar } = await import('@/services/planesLibres/barrido.service')
        await abrirCasoDeFacturaSinEntregar(venueId, { purchaseId, stripeSubscriptionId: sub.id }, invoiceId)
      }
    }
    await assertLive()
    await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "HybridPurchase" WHERE id = ${purchaseId} FOR UPDATE`
      const changed = await tx.hybridContract.updateMany({ where: { purchaseId, venueId, endedAt: null }, data: { endedAt: new Date() } })
      await tx.capabilityGrant.updateMany({
        where: { venueId, contractId: { in: purchase.contracts.map(c => c.id) }, revokedAt: null },
        data: { revokedAt: new Date() },
      })
      if (changed.count)
        await tx.activityLog.create({
          data: {
            venueId,
            action: 'HYBRID_ACCESS_ENDED',
            entity: 'HybridPurchase',
            entityId: purchaseId,
            data: { subscriptionId: sub.id },
          },
        })
    })
    await ajustarElEquipo()
    return { status: 'ENDED' }
  }
  if (invoice.status !== 'paid') return { status: 'PAYMENT_PENDING' }
  if (invoice.lines.has_more || sub.items.has_more || invoice.amount_remaining !== 0) throw mismatch()
  const previous = await prisma.hybridPaymentPeriod.findUnique({ where: { stripeInvoiceId: invoiceId } })
  // Ola r7 (ronda 1, B): el ciclo, con el MISMO lector que el conciliador y el webhook del cobro rechazado.
  const ciclo = cicloDeLaFactura(invoice)
  if (!ciclo) throw mismatch()
  const { renglones: recurring, inicio: start, fin: end } = ciclo
  if (invoiceId === purchase.initialInvoiceId && recurring.length !== quote.lines.length) throw mismatch()
  const history = previous
    ? []
    : await prisma.hybridContract.findMany({
        where: { purchaseId, venueId },
        select: {
          id: true,
          // La última fila vigente al empezar el periodo, contando el SEGUNDO de la frontera: Stripe da segundos enteros y
          // ahí viven las ampliaciones de la puesta al día de funciones de plan (+1 ms…; hybridPlanCatchUp.ts), porque el
          // historial es inmutable por trigger. Ningún otro escritor usa fracciones de segundo.
          selections: {
            where: { effectiveAt: { lt: finDelSegundoDeLaFrontera(new Date(start * 1000)) } },
            orderBy: { effectiveAt: 'desc' },
            take: 1,
          },
        },
        orderBy: { id: 'asc' },
        take: 9,
      })
  const composition: Composition = previous
    ? (previous.composition as unknown as Composition)
    : recurring.map(line => {
        const priceId = idOf(line.pricing?.price_details?.price)
        const contract = purchase.contracts.find(
          c => c.publication.stripePriceId === priceId || c.publication.stripeRenewalPriceId === priceId,
        )
        if (!contract || contract.endedAt) throw mismatch()
        const definition = hybridOfferDefinition.parse(contract.publication.definition)
        const price =
          priceId === contract.publication.stripePriceId
            ? definition.terms.price
            : definition.terms.renewal.kind === 'REPRICE'
              ? definition.terms.renewal.price
              : null
        if (price === null || !fromStripeAmount(line.amount).eq(price)) throw mismatch()
        const featureCodes =
          contract.pendingEffectiveAt &&
          contract.pendingEffectiveAt.getTime() <= start * 1000 &&
          Array.isArray(contract.pendingFeatureCodes)
            ? (contract.pendingFeatureCodes as string[])
            : (history.find(row => row.id === contract.id)?.selections[0]?.featureCodes ??
              quote.lines.find(line => line.publicationId === contract.publicationId)!.featureCodes)
        return {
          contractId: contract.id,
          itemId: line.parent!.subscription_item_details!.subscription_item,
          featureCodes,
          priceId: priceId!,
          amount: fromStripeAmount(line.amount).toFixed(2),
        }
      })
  if (
    new Set(composition.map(c => c.contractId)).size !== composition.length ||
    composition.length !== recurring.length ||
    composition.some(
      c =>
        !recurring.some(
          line =>
            line.parent?.subscription_item_details?.subscription_item === c.itemId &&
            idOf(line.pricing?.price_details?.price) === c.priceId &&
            fromStripeAmount(line.amount).eq(c.amount),
        ),
    )
  )
    throw mismatch()
  const funding = leido ?? (await hybridFundingReader(venueId).invoice(invoice))
  const { disputed } = funding
  const expected = composition.reduce((sum, line) => sum.add(line.amount), new Prisma.Decimal(0))
  const underfunded = new Prisma.Decimal(funding.funded).lt(expected)
  if (underfunded && !funding.impaired) throw mismatch()
  const invalid = hybridPeriodInvalid(funding, expected)
  // Configure the agreed future price before activating a paid purchase; recovery repeats the same recorded operation.
  if (!invalid && invoiceId === purchase.initialInvoiceId && purchase.status !== 'COMPLETED') {
    await assertLive()
    // A una que Stripe ya canceló no se le puede cambiar: esta compra pagada se reintentaría para siempre.
    if (invoice.amount_paid === 0 && !sub.default_payment_method && sub.status !== 'canceled')
      await heredarTarjeta(venueId, purchaseId, sub.id, quote.sources)
    await ensureHybridSchedule(purchase, sub)
    for (const source of quote.sources) {
      await recordedStripeWrite(
        purchaseId,
        `REPLACE:${source.sourceSubscriptionId}`,
        { subscriptionId: source.sourceSubscriptionId, customerId: source.sourceCustomerId },
        async (saved, idempotencyKey) => {
          await assertLive()
          const funding = await readHybridCreditSource(
            venueId,
            source.sourceSubscriptionId,
            source.sourceCustomerId,
            quote.effectiveAt,
            purchaseId,
          )
          if (hybridHash(funding) !== hybridHash(source)) throw mismatch()
          const current = await stripe.subscriptions.retrieve(saved.subscriptionId, {}, STRIPE_DENTRO_DEL_CANDADO)
          if (idOf(current.customer) !== saved.customerId) throw mismatch()
          return stripe.subscriptions.cancel(
            saved.subscriptionId,
            { invoice_now: false, prorate: false },
            { ...STRIPE_DENTRO_DEL_CANDADO, idempotencyKey },
          )
        },
        async () => {
          const current = await stripe.subscriptions.retrieve(source.sourceSubscriptionId, {}, STRIPE_DENTRO_DEL_CANDADO)
          if (idOf(current.customer) !== source.sourceCustomerId) throw mismatch()
          return current.status === 'canceled' ? current : null
        },
      )
    }
  }
  // Planes libres E3: la PRIMERA entrega de un plan v2 cambia el plan del negocio (entregaDePlan.ts). Lo que pregunta a Stripe va antes
  // de la transacción; los candados del plan, antes de la fila de la compra (el orden de todos).
  const lineaV2 = quote.lines.find(line => line.planId)
  const cambioDePlan = !invalid && !!lineaV2 && invoiceId === purchase.initialInvoiceId && purchase.status !== 'COMPLETED'
  const origenes = cambioDePlan ? await contratosV2DeOrigenTerminados(venueId, purchaseId, [...quote.replaces, sub.id]) : []
  // Ola r10 (A2): un periodo v2 revertido que vuelve a ser válido (la devolución falló) decide si se restaura leyendo qué otro plan pagado
  // manda: bajo los candados del plan, como una compra, para que ninguna se cuele entre esa lectura y la restauración.
  // ponytail: se decide con una lectura previa; si el periodo se sella justo entre ella y la transacción, esa vuelta lee sin candados.
  const revisaRestauracion =
    !invalid &&
    !cambioDePlan &&
    purchase.contracts.some(contract => contract.planId) &&
    !!(await prisma.hybridPaymentPeriod.findUnique({ where: { stripeInvoiceId: invoiceId }, select: { revertidoAt: true } }))?.revertidoAt
  await assertLive()
  // Con un cambio de plan la transacción espera los candados del plan (hasta su tope): vencer es 409 COBRO_EN_CURSO y se reintenta.
  const conCandados = cambioDePlan || revisaRestauracion
  const opciones = conCandados ? { timeout: TIMEOUT_CON_ESPERA_DEL_CANDADO_MS } : undefined
  const entrega = prisma.$transaction(async tx => {
    const antes = cambioDePlan ? await antesDeEntregarUnPlan(tx, venueId) : null
    if (revisaRestauracion) await tomarCandadosDelPlan(tx, venueId, { esperar: true })
    await tx.$queryRaw`SELECT id FROM "HybridPurchase" WHERE id = ${purchaseId} FOR UPDATE`
    const current = await tx.hybridPurchase.findUniqueOrThrow({ where: { id: purchaseId, venueId } })
    if (['CANCELLED', 'EXPIRED'].includes(current.status)) throw mismatch()
    const before = await tx.hybridPaymentPeriod.findUnique({ where: { stripeInvoiceId: invoiceId } })
    const contracts = await tx.hybridContract.findMany({
      where: { purchaseId, venueId },
      include: { publication: { select: { definition: true } } },
      orderBy: { id: 'asc' },
      take: 9,
    })
    const conV2 = composition.some(line => contracts.find(c => c.id === line.contractId)?.planId)
    const terminado = composition.some(line => !contracts.some(c => c.id === line.contractId && !c.endedAt))
    // Ola r10 (A2, Codex b1e r8 #1): un periodo v2 que no cubre queda sellado aunque Stripe lo vea pagado: nunca se entregó y su contrato
    // ya terminó, o estaba revertido y no se restaura (su contrato terminó, u otro plan pagado ya manda: restaurarlo daría doble
    // cobertura). Su factura la juzga `llaveDelCaso` abajo.
    const sinCubrir =
      !invalid && conV2 && (before ? !!before.revertidoAt && (terminado || (await otroPlanPagadoManda(tx, venueId, sub.id))) : terminado)
    // Planes libres B1: el último veredicto del periodo, en la misma escritura y transacción que revoca o restaura sus
    // concesiones (aunque tenga cero). Inválido o sin cubrir = sellado con la PRIMERA fecha; válido otra vez (disputa ganada) = null.
    // Es lo único que el lector de la cobertura mira.
    const revertido = { revertidoAt: invalid || sinCubrir ? (before?.revertidoAt ?? new Date()) : null }
    const period = await tx.hybridPaymentPeriod.upsert({
      where: { stripeInvoiceId: invoiceId },
      create: {
        venueId,
        stripeSubscriptionId: sub.id,
        stripeInvoiceId: invoiceId,
        startsAt: new Date(start * 1000),
        endsAt: new Date(end * 1000),
        fundedAmount: funding.funded,
        refundedAmount: funding.refunded,
        disputed,
        composition: composition as Prisma.InputJsonValue,
        ...revertido,
      },
      update: { fundedAmount: funding.funded, refundedAmount: funding.refunded, disputed, ...revertido },
    })
    // hz:126035cb:D20: empezó otro mes: los 3 días del anterior ya no hacen falta. De TODA la compra (en la factura nueva pueden faltar
    // funciones) y antes de ver si este pago vale: con el mes nuevo devuelto, el anterior no la deja prendida.
    await recortarConcesiones(tx, venueId, contracts, period.startsAt)
    // B4 P6: la factura pagada de un contrato v2 que no respalda su plan abre aquí su caso de dinero, sea cual sea la salida de abajo. La
    // fila de la compra ya está tomada: dos entregas a la vez no ven el mismo cambio (`before`), y la misma entrega repetida no abre otro.
    const v2 = contracts.find(c => c.planId && composition.some(line => line.contractId === c.id))
    const llave = v2 ? llaveDelCaso(before, period) : null
    if (v2 && llave)
      await abrirCasos(tx, [
        casoDeFacturaSinEntregar(
          { venueId, contrato: v2.id, suscripcion: v2.stripeSubscriptionId, factura: invoiceId },
          period.fundedAmount,
          llave,
        ),
      ])
    if (yaNoCobra) await anotarObservada(tx, purchaseId, 'CANCEL_AT_CUT', { subscriptionId: sub.id }, sub.id)
    // B4 P6: la baja que alguien programa (o quita) en el panel de Stripe. Dentro del periodo que corre ya no hay otro cobro, y lo pagado se
    // respeta: su fin. Sin baja, o con una fecha más adelante, todavía le va a cobrar. «Quitar tarjeta» deja ahí la misma fecha: no se
    // reescribe. No sube `revision`: abajo se compara con la que se leyó. Sólo al corriente (`active`): con la renovación rechazada, el
    // periodo de Stripe no está pagado y todavía la reintenta; con esa fecha se irían «No pudimos cobrar» y sus botones. Con un «Quitar
    // tarjeta» suyo a medias tampoco: lo retoma el conciliador, y con la fecha ya puesta saldría sin terminarlo.
    const finDelPeriodo = esV2 && sub.status === 'active' ? subscriptionPeriod(sub).end : null
    if (finDelPeriodo) {
      const cancelAt = sub.cancel_at && sub.cancel_at * 1000 <= finDelPeriodo.getTime() ? finDelPeriodo : null
      const cambian = contracts.filter(c => !c.endedAt && c.cancelAt?.getTime() !== cancelAt?.getTime())
      if (cambian.length && !(await bajaAMedias(tx, purchaseId)))
        for (const contrato of cambian) {
          await tx.hybridContract.update({ where: { id: contrato.id, venueId }, data: { cancelAt } })
          await tx.activityLog.create({
            data: {
              venueId,
              action: cancelAt ? 'HYBRID_RENEWAL_CANCELLED' : 'HYBRID_RENEWAL_RESUMED',
              entity: 'HybridContract',
              entityId: contrato.id,
              data: { cancelAt, desde: 'STRIPE' },
            },
          })
        }
    }
    if (invalid) {
      const revoked = await tx.capabilityGrant.updateMany({
        where: { venueId, paymentPeriodId: period.id, revokedAt: null },
        data: { revokedAt: new Date() },
      })
      if (revoked.count || !before)
        await tx.activityLog.create({
          data: {
            venueId,
            action: 'HYBRID_PAYMENT_REVERSED',
            entity: 'HybridPurchase',
            entityId: purchaseId,
            data: { invoiceId, disputed, refunded: funding.refunded, transferredFundingLost: funding.creditLoss },
          },
        })
      await tx.hybridPurchase.update({
        where: { id: purchaseId },
        data: { lastIssue: funding.impaired ? 'HYBRID_TRANSFER_REVERSED' : 'HYBRID_PAYMENT_REVERSED' },
      })
      return { status: 'PAYMENT_REVERSED', issue: funding.impaired ? 'HYBRID_TRANSFER_REVERSED' : 'HYBRID_PAYMENT_REVERSED' }
    }
    if (terminado) return { status: 'ENDED' }
    if (sinCubrir) return { status: 'PAYMENT_REVERSED', issue: 'HYBRID_PAYMENT_REVERSED' }
    if (!previous && contracts.some(c => c.revision !== purchase.contracts.find(original => original.id === c.id)?.revision))
      throw mismatch()
    const inserted = await tx.capabilityGrant.createMany({
      data: composition.flatMap(line =>
        line.featureCodes.map(featureCode => ({
          venueId,
          featureCode,
          sourceId: `${period.id}:${line.contractId}`,
          contractId: line.contractId,
          paymentPeriodId: period.id,
          startsAt: period.startsAt,
          endsAt: finDeLaConcesion(contracts.find(c => c.id === line.contractId)!, period.endsAt),
        })),
      ),
      skipDuplicates: true,
    })
    // Un periodo sellado (revertidoAt) que vuelve a ser válido también restaura si la composición trae un contrato v2 (`planId`): lo
    // decide el contrato, no el interruptor (ola r9 F; Codex b1b r12 #4), porque el sello se escribe siempre y un periodo v2 pagado no
    // puede quedarse sin acceso si el interruptor se apaga tras el estreno. Ola r10 (A2): sólo llega aquí si su contrato sigue vivo y
    // ningún otro plan pagado manda (si no, salió arriba sellado). Los contratos clásicos, como develop (la devolución fallida
    // que deja revocado lo pagado es deuda de develop: docs/audit/2026-12-04-planes-libres/direccion-d8.md del workspace).
    const restored =
      before && (before.disputed || before.fundedAmount.lt(expected) || (conV2 && before.revertidoAt))
        ? await tx.capabilityGrant.updateMany({
            where: {
              venueId,
              paymentPeriodId: period.id,
              contractId: { in: composition.map(c => c.contractId) },
              revokedAt: { not: null },
            },
            data: { revokedAt: null },
          })
        : { count: 0 }
    for (const line of composition) {
      const contract = contracts.find(c => c.id === line.contractId)!
      if (contract.pendingEffectiveAt && contract.pendingEffectiveAt <= period.startsAt && Array.isArray(contract.pendingFeatureCodes)) {
        await tx.hybridContractSelection.create({
          data: { contractId: contract.id, effectiveAt: contract.pendingEffectiveAt, featureCodes: line.featureCodes },
        })
        await tx.hybridContract.update({
          where: { id: contract.id },
          data: { featureCodes: line.featureCodes, pendingFeatureCodes: Prisma.DbNull, pendingEffectiveAt: null },
        })
      }
      await tx.hybridContract.updateMany({
        where: { id: line.contractId, venueId, OR: [{ paidThrough: null }, { paidThrough: { lt: period.endsAt } }] },
        data: { paidThrough: period.endsAt, stripeItemId: line.itemId },
      })
    }
    if (invoiceId === purchase.initialInvoiceId && current.status !== 'COMPLETED') {
      const replaced = quote.replaces
      await tx.venueFeature.updateMany({
        where: { venueId, stripeSubscriptionId: { in: replaced } },
        data: { active: false, endDate: new Date() },
      })
      await tx.hybridContract.updateMany({
        where: { venueId, stripeSubscriptionId: { in: replaced }, endedAt: null },
        data: { endedAt: new Date() },
      })
      await tx.capabilityGrant.updateMany({
        where: { venueId, contract: { stripeSubscriptionId: { in: replaced } }, revokedAt: null },
        data: { revokedAt: new Date() },
      })
      await tx.hybridCreditAllocation.updateMany({ where: { purchaseId, status: 'RESERVED' }, data: { status: 'CONSUMED' } })
      const redemptions = await tx.hybridRedemption.findMany({
        where: { purchaseId, status: 'RESERVED' },
        orderBy: { campaignId: 'asc' },
        take: 9,
      })
      if (redemptions.length > 8) throw mismatch()
      for (const redemption of redemptions) {
        const campaign = await tx.hybridCampaign.updateMany({
          where: { id: redemption.campaignId, reservedCount: { gt: 0 } },
          data: { reservedCount: { decrement: 1 }, redeemedCount: { increment: 1 } },
        })
        if (!campaign.count) throw mismatch()
        await tx.hybridRedemption.update({ where: { id: redemption.id }, data: { status: 'REDEEMED' } })
      }
      if (antes && lineaV2?.planId)
        await entregarElCambioDePlan(tx, {
          venueId,
          purchaseId,
          planId: lineaV2.planId,
          staffId: purchase.quotedById,
          cobroAlVencerId: purchase.cobroAlVencerId,
          origenes,
          topeAntes: antes.topeAntes,
        })
      if (!hasBasicPlan && !quote.lines.some(line => line.planTier || line.planId)) {
        // hz:e5b93316:D6: el cobro de su plan no se hizo y ya compró funciones aparte. Ese cobro se cierra: ni «Pagar ahora» ni «No pudimos
        // cobrar»; en sus 3 días ve lo mismo que a quien no le rechazaron nada, y si quiere su plan lo paga con «Pagar con tarjeta».
        const cerrados = await tx.cobroAlVencer.updateManyAndReturn({
          where: { venueId, estado: { in: ['FALLO', 'REVISAR'] } },
          data: { estado: 'REEMPLAZADO', revision: { increment: 1 } },
          select: { id: true, importeCents: true, stripePaymentMethodId: true },
        })
        for (const { id, ...cobro } of cerrados)
          await writeLegacyActivityAuditTx(tx, {
            staffId: purchase.quotedById,
            venueId,
            action: 'COBRO_AL_VENCER_REEMPLAZADO',
            entity: 'CobroAlVencer',
            entityId: id,
            data: { purchaseId, ...cobro },
          })
        await anotarPasoAGratis(tx, {
          venueId,
          purchaseId,
          staffId: purchase.quotedById,
          aceptadaEn: purchase.acceptedAt,
          reemplaza: replaced,
        })
      }
      await tx.hybridPurchase.update({ where: { id: purchaseId }, data: { status: 'COMPLETED', lastIssue: null } })
    }
    if (inserted.count || restored.count) {
      // E5: la compra del cobro al vencer puede venir de 'SYSTEM' (sin persona). E6: un MASTER_ADMIN queda en `data.unknownStaffId`.
      const actor = normalizeLegacyActivityActor(purchase.quotedById, {
        invoiceId,
        featureCodes: [...new Set(composition.flatMap(line => line.featureCodes))],
        fundedAmount: funding.funded,
      })
      await tx.activityLog.create({
        data: {
          venueId,
          staffId: actor.staffId,
          action: 'HYBRID_ACCESS_DELIVERED',
          entity: 'HybridPurchase',
          entityId: purchaseId,
          data: actor.data,
        },
      })
    }
    if (current.lastIssue === 'HYBRID_TRANSFER_REVERSED' || current.lastIssue === 'HYBRID_PAYMENT_REVERSED')
      await tx.hybridPurchase.update({ where: { id: purchaseId }, data: { lastIssue: null } })
    // Ola r6 (B, Codex b1e r4 #1, R21): la factura pagada de una suscripción v2 que Stripe ya canceló no se renueva. Queda anotada como su
    // cancelación ya observada (el paso `CANCEL_AT_CUT` del corte, sin llamar a Stripe): el estado común la pinta «Pagado hasta … · sin
    // cobro automático» y no como tarjeta automática, y el corte ya no vuelve a cancelarla. Ola r7 (A, Codex b1e r5 #1): en esta misma
    // transacción, junto con el periodo que protege. Ola r9 (B, Codex r7 #2): siempre (sólo un contrato v2 sigue en su gracia).
    if (sigueEnSuGracia) await anotarObservada(tx, purchaseId, 'CANCEL_AT_CUT', { subscriptionId: sub.id }, sub.id)
    return { status: 'ACTIVE', paidThrough: period.endsAt.toISOString() }
  }, opciones)
  const delivered = await entrega.catch(e => {
    throw conCandados ? cobroEnCursoSiVencio(e) : e
  })
  // The team follows the FIRST paid invoice, after the commit: the new grants must be visible to the cap (spec §4.3).
  if (delivered.status === 'ACTIVE' && invoiceId === purchase.initialInvoiceId) {
    // Task 23b, la red al final: nació una obligación; ¿el negocio paga aparte algo que su plan ya da? En segundo plano.
    detectarPagadaAparteDespues(venueId, 'reconcileHybridInvoice')
    // Un plan v2 ya ajustó su equipo dentro de la entrega, con su tope y «quién se queda» (entregaDePlan.ts): aquí sólo se cierra lo de
    // un plan clásico reemplazado, sin volver a aplicar la elección.
    const sinEleccion = { ...quote, input: { ...quote.input, keepStaffVenueIds: undefined } }
    await settleSeatsAfterHybridDelivery(venueId, purchaseId, lineaV2 ? sinEleccion : quote)
  }
  // A Básico follows every paid period, after the commit so the cap sees its grants: a delivered one trims the team to its
  // cap (settleBasicSeats checks a grant covers now; nobody comes back by itself, hz:4f44541a:D13); a reversed one (refund
  // or dispute) revoked them, so Free's cap applies. Both idempotent; a failure propagates and the sweep retries the delivery.
  if (hasBasicPlan && delivered.status === 'ACTIVE') await settleBasicSeats(venueId)
  if (hasBasicPlan && delivered.status === 'PAYMENT_REVERSED') await executeSeatReconciliation(venueId)
  return delivered
}
