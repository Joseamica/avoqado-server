import type Stripe from 'stripe'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { ConflictError, NotFoundError } from '@/errors/AppError'
import { stripe, STRIPE_DENTRO_DEL_CANDADO } from '@/services/stripe.service'
import { toStripeAmount } from '@/services/payments/providers/money'
import { hybridHash, operacionSinNadaEnStripe, recordedStripeWrite, suscripcionesDelIntento } from './hybridProvider'
import { readHybridCreditSource } from './hybridSources'
import { repartosPublicados } from '@/services/access/repartosDeLaOferta'
import { FUNCIONES_EDITABLES_LISTAS } from '@/services/billing/funcionesListas'
import type { HybridQuoteSnapshot } from './hybridPurchase.service'
import { hybridOfferDefinition } from './hybridOffer.schema'
import { reconcileHybridInvoice } from './hybridDelivery.service'
import logger from '@/config/logger'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import { diaLocal, mandarAviso, registrarAviso } from '@/services/planesLibres/avisosDelPlan.service'
import {
  cobroEnCursoSiVencio,
  loQueVence,
  masGracia,
  TIMEOUT_CON_ESPERA_DEL_CANDADO_MS,
  tomarCandadosDelPlan,
} from '@/services/planesLibres/planQueManda'
import { zonaValida } from '@/utils/datetime'

const idOf = (value: string | { id: string } | null | undefined) => (typeof value === 'string' ? value : value?.id)
const desconocido = () =>
  new ConflictError('Aún no pudimos confirmar el resultado en Stripe. Conservamos el mismo intento.', 'HYBRID_PROVIDER_UNKNOWN')
const NO_CUADRA = 'HYBRID_INVOICE_MISMATCH'

/**
 * hz:e5b93316:D6: el renglón de lo que se descuenta en la factura. Con el producto de una de las funciones compradas decía «Programa de
 * lealtad −$598.08». El id es nuestro, así que hay uno por cuenta de Stripe y crearlo dos veces no hace otro.
 */
const PRODUCTO_DEL_DESCUENTO = { id: 'avoqado_descuento_no_usado', name: 'Descuento por lo que ya habías pagado y no usaste' }
const asegurarProductoDelDescuento = () =>
  stripe.products.create(PRODUCTO_DEL_DESCUENTO, STRIPE_DENTRO_DEL_CANDADO).catch(error => {
    if ((error as { code?: string }).code !== 'resource_already_exists') throw error
  })

/** E6 (R41, R43, R45): el plazo de un apunte es el fin de su cobertura más los 3 días; sin cobertura ya pasó. */
const dentroDelPlazo = (fin: Date | null, reloj = Date.now()) => !!fin && reloj < masGracia(fin).getTime()
/**
 * E6 (⚠️3): un paso que cobra sólo corre si la cobertura de verdad terminó. Si un prepago confirmado mientras la compra esperaba
 * (reinicio, conciliador) la alargó, es `CUBIERTO`: no se cobra y el apunte vuelve a PENDIENTE para cobrarse al nuevo fin.
 */
type ComoVa = 'COBRA' | 'VENCIDO' | 'CUBIERTO'
const comoVaElPlazo = (fin: Date | null, reloj: number): ComoVa =>
  !dentroDelPlazo(fin, reloj) ? 'VENCIDO' : fin!.getTime() > reloj ? 'CUBIERTO' : 'COBRA'
/** Lo que deja el apunte cuando un paso no corre: fuera del plazo, VENCIDO; con la cobertura alargada, PENDIENTE. */
const apunteSinCobrar = (como: Exclude<ComoVa, 'COBRA'>) => (como === 'CUBIERTO' ? 'PENDIENTE' : 'VENCIDO')
type Cierre = 'CERRADA' | 'ENTREGADA' | 'EN_PROCESO'
const ESTADO_DEL_CIERRE = { CERRADA: 'CANCELLED', ENTREGADA: 'ACTIVATION_PENDING', EN_PROCESO: 'PAYMENT_PENDING' } as const

/**
 * Creates no access. The payment link is exposed only after its exact amount and ownership are verified.
 * Planes libres E6: una compra de apunte (`cobroSinLaDuena`) cobra sólo dentro del plazo y del tope (`importeMaximoCents`); pasado el
 * plazo sólo se lee (R45). `soloLeer` (interno, de `cerrarCompraDeApunte`) termina una compra ya pagada sin escribir nada en Stripe.
 */
export async function provisionHybridPurchase(venueId: string, purchaseId: string, opciones: { soloLeer?: boolean } = {}) {
  const purchase = await prisma.hybridPurchase.findUnique({ where: { id: purchaseId, venueId } })
  if (!purchase) throw new NotFoundError('Intento no encontrado.')
  if (!['ACCEPTED', 'PROVISIONING', 'PAYMENT_PENDING', 'PAID', 'DELIVERING'].includes(purchase.status) || !purchase.stripeCustomerId)
    throw new ConflictError('Este intento no está disponible para abrir un pago.', 'HYBRID_PURCHASE_NOT_ACCEPTED')
  const quote = purchase.quote as unknown as HybridQuoteSnapshot
  // E6: sólo las compras de un apunte cambian; las demás (incluida «Pagar ahora») siguen exactamente como antes.
  const deApunte = purchase.cobroSinLaDuena && !opciones.soloLeer
  const terminar = (cierre: Cierre) => ({ purchaseId, status: ESTADO_DEL_CIERRE[cierre], paymentUrl: null })
  // R45: pasado el plazo sólo se lee: pagada → se entrega; en proceso → espera; abierta → se cierra y el apunte queda VENCIDO.
  if (deApunte && !dentroDelPlazo((await loQueVence(venueId, new Date())).fin)) return terminar(await cerrarYApuntar(purchase, 'VENCIDO'))
  // Codex b23 r2 #2 y r3: un carrito con PLAN aceptado en una versión de la oferta no abre su PRIMER cobro si después se publicó otra
  // que cambia las funciones de ese plan (la ventana es de 23 h). Su contrato se fecha con la aceptación (regla 6) y ganaría lo que
  // agregó una versión intermedia, que el mismo carrito pudo traer como función aparte: se cotiza de nuevo. Una publicación que deja
  // igual las funciones del plan (precio, días de prueba) no lo toca.
  // 🔴 Dormida hasta la Task 24 (r4): con `FUNCIONES_EDITABLES_LISTAS` apagado ninguna versión puede cambiar funciones, así que no se
  // lee nada de más y este camino queda exactamente como antes (también el Básico y los carritos sin plan, siempre).
  const tier = FUNCIONES_EDITABLES_LISTAS
    ? quote.lines.map(line => line.planTier).find((t): t is 'PRO' | 'PREMIUM' => t === 'PRO' || t === 'PREMIUM')
    : undefined
  const cambioElPlan = async () => {
    if (!tier) return false
    const { versiones } = await repartosPublicados({ sinCache: true })
    const aceptada = quote.offerVersion ?? 1
    const base = versiones.find(v => v.numero === aceptada)?.reparto[tier]
    const distinta = (lista: readonly string[]) => !base || lista.length !== base.length || lista.some(code => !base.includes(code))
    return !base || versiones.some(v => v.numero > aceptada && distinta(v.reparto[tier]))
  }
  const vencida = !!purchase.paymentExpiresAt && purchase.paymentExpiresAt <= new Date()
  if (!purchase.stripeSubscriptionId && (vencida || tier)) {
    // Primero la operación anotada: con un intento en Stripe (quizá ya pagado) se recupera sin leer versiones (r3).
    const operation = await prisma.hybridBillingOperation.findUnique({ where: { purchaseId_step: { purchaseId, step: 'SUBSCRIPTION' } } })
    if (
      (!operation && (vencida || (await cambioElPlan()))) ||
      (vencida && (await operacionSinNadaEnStripe(purchase.stripeCustomerId, purchaseId, operation)))
    ) {
      // E6: la de un apunte nunca llegó a cobrarse en sus 23 h: se cierra y, dentro del plazo, el apunte queda en FALLO con su correo.
      if (purchase.cobroSinLaDuena) {
        if (opciones.soloLeer) throw desconocido()
        return terminar(await cerrarYApuntar(purchase, 'FALLO'))
      }
      // Cancellation rechecks under the row lock shared by provider-operation insertion.
      const { cancelHybridPurchase } = await import('./hybridLifecycle.service')
      return { purchaseId, ...(await cancelHybridPurchase(venueId, purchaseId, purchase.quotedById, true)), paymentUrl: null }
    }
  }
  const publications = await prisma.hybridOfferPublication.findMany({
    where: { id: { in: quote.lines.map(line => line.publicationId) } },
    orderBy: { id: 'asc' },
    take: 8,
  })
  if (
    publications.length !== quote.lines.length ||
    publications.some(
      pub =>
        !pub.stripePriceId ||
        !pub.stripeProductId ||
        pub.definitionHash !== quote.lines.find(line => line.publicationId === pub.id)?.definitionHash,
    )
  )
    throw new ConflictError('No pudimos verificar los precios aceptados.', 'HYBRID_PRICE_MISMATCH')
  // Codex b1e r1 #3: la compra de un apunte (sin `offerVersion` en su cotización) usa la versión que guardó el apunte (del MISMO
  // negocio: revisión de la ola r1, M5).
  const delApunte = purchase.cobroAlVencerId
    ? await prisma.cobroAlVencer.findFirst({ where: { id: purchase.cobroAlVencerId, venueId }, select: { ofertaNumero: true } })
    : null
  // Ola r3 #1: la de la titular que recompra sin apunte, la de su contrato (viaja en la cotización).
  const v2 = await identidadesV2(
    quote,
    publications,
    quote.offerVersion ?? quote.versionDeLaTitular ?? delApunte?.ofertaNumero ?? undefined,
  )
  const metadata = { kind: 'HYBRID_PURCHASE', hybridPurchaseId: purchaseId, venueId, quoteHash: purchase.quoteHash }
  const credit = toStripeAmount(new Prisma.Decimal(quote.credit))
  // Una compra que ya empezó manda el mismo producto que la primera vez: con otro, `recordedStripeWrite` la rechaza.
  const empezada = credit
    ? await prisma.hybridBillingOperation.findUnique({
        where: { purchaseId_step: { purchaseId, step: 'SUBSCRIPTION' } },
        select: { request: true },
      })
    : null
  const productoDelDescuento =
    (empezada?.request as { add_invoice_items?: { price_data: { product: string } }[] } | null)?.add_invoice_items?.[0]?.price_data
      .product ?? PRODUCTO_DEL_DESCUENTO.id
  // The one-click Básico (Codex r4 #2): the card frozen in the stored snapshot, never re-read from the customer, so a
  // retry after a lost response builds the SAME request and `recordedStripeWrite` recovers the earlier charge.
  // 🔴 Creating the subscription never charges (final review #1): the invoice is certified against the accepted quote
  // first, and only then paid with that card as its own journaled step (`PAY_INVOICE`).
  const card = quote.lines.length === 1 ? quote.paymentMethodId : undefined
  const params: Stripe.SubscriptionCreateParams = {
    customer: purchase.stripeCustomerId,
    items: quote.lines.map(line => ({ price: publications.find(pub => pub.id === line.publicationId)!.stripePriceId!, quantity: 1 })),
    metadata,
    ...(card ? { default_payment_method: card } : {}),
    payment_behavior: 'default_incomplete',
    payment_settings: { save_default_payment_method: 'on_subscription', payment_method_types: ['card'] },
    automatic_tax: { enabled: false },
    default_tax_rates: [],
    discounts: '',
    ...(credit
      ? {
          add_invoice_items: [
            {
              price_data: { product: productoDelDescuento, currency: 'mxn', unit_amount: -credit, tax_behavior: 'inclusive' },
              quantity: 1,
            },
          ],
        }
      : {}),
    expand: ['latest_invoice'],
  }
  const certify = (sub: Stripe.Subscription): Stripe.Subscription => {
    const invoice = sub.latest_invoice
    const matchesItems =
      !sub.items.has_more &&
      sub.items.data.length === params.items!.length &&
      params.items!.every(wanted => sub.items.data.filter(item => item.quantity === 1 && wanted.price === item.price.id).length === 1)
    if (
      idOf(sub.customer) !== purchase.stripeCustomerId ||
      Object.entries(metadata).some(([key, value]) => sub.metadata[key] !== value) ||
      sub.items.has_more ||
      !matchesItems ||
      !invoice ||
      typeof invoice === 'string' ||
      idOf(invoice.customer) !== purchase.stripeCustomerId ||
      invoice.currency !== 'mxn' ||
      invoice.total !== toStripeAmount(new Prisma.Decimal(quote.total)) - credit ||
      invoice.amount_due !== toStripeAmount(new Prisma.Decimal(quote.dueNow))
    )
      throw new ConflictError(
        'La factura no coincide con la compra aceptada; conservamos el intento para revisarlo.',
        'HYBRID_INVOICE_MISMATCH',
      )
    return sub
  }
  // E6: en la compra de un apunte, el vínculo se guarda en cuanto Stripe devuelve la suscripción y la certificación va DESPUÉS, fuera
  // del paso: así cerrar la compra siempre la encuentra, y una factura que no cuadra es REVISAR, no «Aún no pudimos confirmar».
  const ligar = async (sub: Stripe.Subscription) => {
    if (idOf(sub.customer) !== purchase.stripeCustomerId || sub.metadata?.hybridPurchaseId !== purchaseId) throw desconocido()
    await prisma.hybridPurchase.updateMany({
      where: { id: purchaseId, venueId, stripeSubscriptionId: null },
      data: { stripeSubscriptionId: sub.id },
    })
    return sub
  }
  const observar = (sub: Stripe.Subscription) => (purchase.cobroSinLaDuena ? ligar(sub) : certify(sub))
  const read = async (id: string) =>
    observar(await stripe.subscriptions.retrieve(id, { expand: ['latest_invoice'] }, STRIPE_DENTRO_DEL_CANDADO))
  await prisma.hybridPurchase.updateMany({ where: { id: purchaseId, venueId, status: 'ACCEPTED' }, data: { status: 'PROVISIONING' } })
  // R41: antes de crear la suscripción, bajo los candados del plan, el plazo otra vez; fuera de él (o con la cobertura alargada por un
  // prepago) no se toca Stripe.
  if (deApunte) {
    const plazo = await anotarEnElPlazo(venueId, purchaseId, 'SUBSCRIPTION', params)
    if (!(plazo instanceof Date)) return terminar(await cerrarYApuntar(purchase, apunteSinCobrar(plazo)))
  }
  const subscription = await recordedStripeWrite(
    purchaseId,
    'SUBSCRIPTION',
    params,
    async (saved, idempotencyKey, limite) => {
      if (opciones.soloLeer) throw desconocido()
      // Once journaled, recovery may replay the SAME key within its 23h retention guard.
      for (const source of quote.sources) {
        const current = await readHybridCreditSource(
          venueId,
          source.sourceSubscriptionId,
          source.sourceCustomerId,
          quote.effectiveAt,
          purchaseId,
        )
        if (hybridHash(current) !== hybridHash(source))
          throw new ConflictError('El pago de origen cambió. No abrimos otro cobro.', 'HYBRID_QUOTE_STALE')
      }
      // r3: también con una operación anotada que nunca llegó a crear nada en Stripe (una consulta fallida).
      if (await cambioElPlan()) throw new ConflictError('La oferta cambió. No abrimos otro cobro.', 'HYBRID_QUOTE_STALE')
      if (credit && productoDelDescuento === PRODUCTO_DEL_DESCUENTO.id) await asegurarProductoDelDescuento()
      // Codex r1 #1: lo de arriba pudo tardar; pasado el límite de la llave, el barrido ya pudo soltar el lugar.
      if (Date.now() >= limite) throw new ConflictError('Se acabó el tiempo para abrir el cobro.', 'HYBRID_QUOTE_STALE')
      return observar(await stripe.subscriptions.create(saved, { ...STRIPE_DENTRO_DEL_CANDADO, idempotencyKey }))
    },
    async providerId => {
      if (providerId || purchase.stripeSubscriptionId) return read(providerId ?? purchase.stripeSubscriptionId!)
      const matches = await suscripcionesDelIntento(purchase.stripeCustomerId!, purchaseId)
      return matches[0] ? read(matches[0]) : null
    },
  )
  let invoice = subscription.latest_invoice as Stripe.Invoice
  if (purchase.cobroSinLaDuena) {
    try {
      certify(subscription)
    } catch (error) {
      if (
        !deApunte ||
        (error as { code?: string }).code !== NO_CUADRA ||
        (invoice && typeof invoice === 'object' && invoice.status === 'paid')
      )
        throw error
      return terminar(await cerrarYApuntar(purchase, 'REVISAR', importeDe(invoice)))
    }
  }
  if (deApunte && invoice.status === 'open') {
    // R43: el paso que cobra se anota bajo los candados y dentro del plazo; `perform` vuelve a mirar el reloj, la cobertura, el tope y
    // la factura.
    const plazo = await anotarEnElPlazo(venueId, purchaseId, 'PAY_INVOICE', pedidoDelCobro(invoice.id, card))
    if (!(plazo instanceof Date)) return terminar(await cerrarYApuntar(purchase, apunteSinCobrar(plazo)))
    const fin = plazo
    const comoVaAhora = async () => {
      const reloj = Date.now()
      return comoVaElPlazo((await loQueVence(venueId, new Date(reloj))).fin, reloj)
    }
    const cuadra = (current: Stripe.Invoice) =>
      idOf(current.customer) === purchase.stripeCustomerId &&
      current.currency === 'mxn' &&
      current.total === toStripeAmount(new Prisma.Decimal(quote.total)) - credit &&
      current.amount_due === toStripeAmount(new Prisma.Decimal(quote.dueNow))
    const sobraElTope = (current: Stripe.Invoice) =>
      purchase.importeMaximoCents === null || current.amount_due > purchase.importeMaximoCents
    invoice = await pagarElApunte(
      purchaseId,
      invoice.id,
      card,
      async current => (await comoVaAhora()) === 'COBRA' && dentroDelPlazo(fin) && cuadra(current) && !sobraElTope(current),
    )
    if (invoice.status !== 'paid') {
      const como = await comoVaAhora()
      if (como === 'CUBIERTO') return terminar(await cerrarYApuntar(purchase, 'PENDIENTE'))
      if (como === 'VENCIDO' || !dentroDelPlazo(fin)) return terminar(await cerrarYApuntar(purchase, 'VENCIDO'))
      if (invoice.status === 'open' && (!cuadra(invoice) || sobraElTope(invoice)))
        return terminar(await cerrarYApuntar(purchase, 'REVISAR', invoice.amount_due))
      // Un rechazo del banco deja la factura abierta, como hoy: el apunte queda en FALLO y la dueña recibe su correo.
      if (invoice.status === 'open' && invoice.attempted) await apuntarCobro(purchase, 'FALLO', 'RECHAZO_DEL_BANCO', fin)
    }
  } else if (!purchase.cobroSinLaDuena && card && invoice.status === 'open') invoice = await payWithFrozenCard(purchaseId, invoice.id, card)
  const status = invoice.status === 'paid' ? 'PAID' : 'PAYMENT_PENDING'
  const abierta = await prisma.$transaction(async tx => {
    // Ola r5 (C, Codex b1e r3 #4): los contratos se escriben sólo si la compra sigue abierta. El mismo candado de fila que toma
    // `cerrarIntentoEnLaBase` (y el disparador de las operaciones), primero: una compra que ya se canceló o venció no recibe contratos.
    // hz:e5b93316:D3: en toda compra (también la v1 del Plan Básico y con el interruptor apagado); sin esto, cancelar mientras se
    // preparaba dejaba un contrato vivo sin concesión que bloqueaba recomprar («Ya tienes el Básico»).
    const [fila] = await tx.$queryRaw<
      Array<{ status: string }>
    >`SELECT "status" FROM "HybridPurchase" WHERE "id" = ${purchaseId} AND "venueId" = ${venueId} FOR UPDATE`
    if (!fila || ['QUOTED', 'CANCELLED', 'EXPIRED'].includes(fila.status)) return false
    await tx.hybridContract.createMany({
      data: quote.lines.map(line => {
        const publication = publications.find(pub => pub.id === line.publicationId)!
        const item = subscription.items.data.find(item => item.price.id === publication.stripePriceId)!
        return {
          venueId,
          purchaseId,
          publicationId: publication.id,
          stripeSubscriptionId: subscription.id,
          stripeItemId: item.id,
          featureCodes: line.featureCodes,
          planTier: line.planTier,
          ...v2.get(line.publicationId),
          startsAt: new Date(item.current_period_start * 1000),
          // Codex b23 #4: la regla 6 (`versionEn(createdAt)`) toma la versión que se revisó al ACEPTAR bajo el candado de la oferta, no
          // la de este insert (una publicación entre aceptar y pagar no cambia lo que el contrato da). Sin fecha, la del insert.
          ...(purchase.acceptedAt ? { createdAt: purchase.acceptedAt } : {}),
        }
      }),
      skipDuplicates: true,
    })
    // Planes libres E3: el negocio ya tiene contratos v2; quien lo marca lo hace en la misma transacción y nunca vuelve a false.
    if (v2.size) await tx.venue.updateMany({ where: { id: venueId, conContratosNuevos: false }, data: { conContratosNuevos: true } })
    const contracts = await tx.hybridContract.findMany({ where: { purchaseId, venueId }, orderBy: { id: 'asc' }, take: 9 })
    if (
      contracts.length !== quote.lines.length ||
      quote.lines.some(line => {
        const publication = publications.find(pub => pub.id === line.publicationId)!
        const item = subscription.items.data.find(item => item.price.id === publication.stripePriceId)!
        const contract = contracts.find(contract => contract.publicationId === line.publicationId)
        const ident = v2.get(line.publicationId)
        return (
          !contract ||
          contract.stripeItemId !== item.id ||
          contract.planTier !== line.planTier ||
          (contract.planId ?? null) !== (ident?.planId ?? null) ||
          (contract.ofertaNumero ?? null) !== (ident?.ofertaNumero ?? null) ||
          (contract.seatCap ?? null) !== (ident?.seatCap ?? null) ||
          hybridHash(contract.featureCodes) !== hybridHash(line.featureCodes)
        )
      })
    )
      throw new ConflictError('Los contratos guardados no coinciden con la compra.', 'HYBRID_CONTRACT_MISMATCH')
    const updated = await tx.hybridPurchase.updateMany({
      where: { id: purchaseId, venueId, status: { in: ['ACCEPTED', 'PROVISIONING', 'PAYMENT_PENDING'] } },
      data: { stripeSubscriptionId: subscription.id, initialInvoiceId: invoice.id, status },
    })
    if (
      updated.count &&
      (purchase.status !== status || purchase.stripeSubscriptionId !== subscription.id || purchase.initialInvoiceId !== invoice.id)
    )
      await tx.activityLog.create({
        data: {
          venueId,
          action: 'HYBRID_PAYMENT_READY',
          entity: 'HybridPurchase',
          entityId: purchaseId,
          data: { subscriptionId: subscription.id, invoiceId: invoice.id },
        },
      })
    return updated.count > 0
  })
  return {
    purchaseId,
    status: status === 'PAID' ? 'ACTIVATION_PENDING' : 'PAYMENT_PENDING',
    // Codex r2 #1: un intento que se cerró mientras tanto (vencido o cancelado) no enseña una liga que cobraría sin dar acceso.
    paymentUrl: abierta && invoice.status === 'open' ? invoice.hosted_invoice_url : null,
  }
}

/**
 * Planes libres E3: lo que cada contrato de un plan v2 (línea `PLAN:<id>`) copia de su publicación: el plan, la versión de la oferta
 * que la lista y el tope de usuarios. Con la `preferida` (la aceptada, la de la titular —ola r3 #1— o la que guardó el apunte), ésa, si
 * lista la publicación; sin ella, la más nueva que la lista (una publicación que no cambió se reusa de una versión a otra). Sin versión
 * que la liste, o de otro plan, no se abre ningún cobro.
 */
async function identidadesV2(
  quote: HybridQuoteSnapshot,
  publications: Array<{ id: string; definition: Prisma.JsonValue }>,
  preferida: number | undefined,
): Promise<Map<string, { planId: string; ofertaNumero: number; seatCap: number | null }>> {
  const result = new Map<string, { planId: string; ofertaNumero: number; seatCap: number | null }>()
  for (const line of quote.lines) {
    if (!line.planId) continue
    const definition = hybridOfferDefinition.parse(publications.find(pub => pub.id === line.publicationId)!.definition)
    if (definition.kind !== 'PLAN' || definition.planId !== line.planId)
      throw new ConflictError('No pudimos verificar los precios aceptados.', 'HYBRID_PRICE_MISMATCH')
    const clave = definition.terms.interval === 'YEARLY' ? `${line.planId}:YEARLY` : line.planId
    // Ola r3 #1: con la versión conocida (la aceptada, la de la titular o la del apunte), sólo ésa; nunca «la más nueva que la lista».
    const versiones = await prisma.planOfferVersion.findMany({
      where: {
        status: { in: ['PUBLISHED', 'SUPERSEDED'] },
        number: preferida ?? { not: null },
        hybridPublicationIds: { path: [clave], equals: line.publicationId },
      },
      select: { number: true },
      orderBy: { number: 'desc' },
      take: 50,
    })
    const numeros = versiones.flatMap(v => (v.number === null ? [] : [v.number]))
    const ofertaNumero = preferida === undefined ? numeros[0] : numeros.find(numero => numero === preferida)
    if (ofertaNumero === undefined) throw new ConflictError('No pudimos verificar los precios aceptados.', 'HYBRID_PRICE_MISMATCH')
    result.set(line.publicationId, { planId: line.planId, ofertaNumero, seatCap: definition.usuarios ?? null })
  }
  return result
}

/** One charge attempt with the frozen card, after the invoice was certified. A decline or 3DS leaves the invoice open:
 * the purchase falls back to today's «Pagar» link. The same key on retries; a recovered attempt is never repeated. */
function payWithFrozenCard(purchaseId: string, invoiceId: string, card: string): Promise<Stripe.Invoice> {
  const retrieve = () => stripe.invoices.retrieve(invoiceId, {}, STRIPE_DENTRO_DEL_CANDADO)
  return recordedStripeWrite(
    purchaseId,
    'PAY_INVOICE',
    { invoice: invoiceId, payment_method: card },
    async (saved, idempotencyKey) => {
      try {
        return await stripe.invoices.pay(
          saved.invoice,
          { payment_method: saved.payment_method },
          { ...STRIPE_DENTRO_DEL_CANDADO, idempotencyKey },
        )
      } catch (error) {
        const type = (error as { type?: string } | null)?.type
        if (type !== 'StripeCardError' && type !== 'card_error') throw error
        return retrieve()
      }
    },
    async () => {
      const current = await retrieve()
      return current.status === 'paid' || current.attempted ? current : null
    },
  )
}

// ── Planes libres E6: la compra de un apunte (`cobroSinLaDuena`) ─────────────────────────────────────────────────────────────

type CompraDeApunte = { id: string; venueId: string; stripeCustomerId: string | null; cobroAlVencerId: string | null }
type EstadoDelApunte = 'VENCIDO' | 'REVISAR' | 'FALLO' | 'PENDIENTE'
const AVISO_DEL_ESTADO = { FALLO: 'COBRO_FALLIDO', REVISAR: 'IMPORTE_CAMBIO' } as const
/** El correo del estado: sólo FALLO y REVISAR llevan uno. */
const avisoDe = (estado: EstadoDelApunte) => (estado === 'FALLO' || estado === 'REVISAR' ? AVISO_DEL_ESTADO[estado] : null)

/** El importe de una factura expandida (el que guarda la fila de IMPORTE_CAMBIO). */
const importeDe = (invoice: Stripe.Invoice | string | null) => (invoice && typeof invoice === 'object' ? invoice.amount_due : undefined)

/** Lo que se anota del paso que cobra: siempre con la tarjeta del apunte y `off_session` (la dueña no está). */
const pedidoDelCobro = (invoiceId: string, card: string | undefined) => {
  if (!card) throw new ConflictError('La compra del apunte no trae su tarjeta.', 'HYBRID_INVOICE_MISMATCH')
  return { invoice: invoiceId, payment_method: card, off_session: true }
}

/**
 * R41, R43: anota el paso (`SUBSCRIPTION` o `PAY_INVOICE`) bajo los candados del plan, sólo dentro del plazo y con la cobertura de
 * verdad terminada (⚠️3); si no, no anota nada y devuelve por qué (`VENCIDO` o `CUBIERTO`). El INSERT del paso toma la fila de la
 * compra (disparador), el mismo candado que el cierre: un paso no se anota después de cerrar. Ninguna llamada a Stripe ocurre dentro
 * de esta transacción.
 */
async function anotarEnElPlazo(
  venueId: string,
  purchaseId: string,
  step: string,
  request: object,
): Promise<Date | Exclude<ComoVa, 'COBRA'>> {
  try {
    return await prisma.$transaction(
      async tx => {
        await tomarCandadosDelPlan(tx, venueId, { esperar: true })
        const reloj = new Date()
        const { fin } = await loQueVence(venueId, reloj, tx)
        const como = comoVaElPlazo(fin, reloj.getTime())
        if (como !== 'COBRA') return como
        await tx.hybridBillingOperation.upsert({
          where: { purchaseId_step: { purchaseId, step } },
          create: {
            purchaseId,
            step,
            request: JSON.parse(JSON.stringify(request)) as Prisma.InputJsonValue,
            requestHash: hybridHash(request),
          },
          update: {},
        })
        return fin!
      },
      { timeout: TIMEOUT_CON_ESPERA_DEL_CANDADO_MS },
    )
  } catch (error) {
    throw cobroEnCursoSiVencio(error)
  }
}

/**
 * R43: el cobro de la factura de un apunte. `perform` relee la factura justo antes de `invoices.pay` y no paga si ya no está abierta,
 * si pasó la ventana de la llave, o si `debePagar` la rechaza (plazo, cobertura alargada, tope, o ya no es la cotizada): la devuelve
 * tal cual y quien llama decide. Un rechazo del banco también devuelve la factura (abierta e intentada). Anotado el resultado, nunca se
 * repite.
 */
function pagarElApunte(
  purchaseId: string,
  invoiceId: string,
  card: string | undefined,
  debePagar: (invoice: Stripe.Invoice) => Promise<boolean>,
) {
  const retrieve = () => stripe.invoices.retrieve(invoiceId, {}, STRIPE_DENTRO_DEL_CANDADO)
  return recordedStripeWrite(
    purchaseId,
    'PAY_INVOICE',
    pedidoDelCobro(invoiceId, card),
    async (saved, idempotencyKey, limite) => {
      const current = await retrieve()
      if (current.status !== 'open' || !(await debePagar(current)) || Date.now() >= limite) return current
      try {
        return await stripe.invoices.pay(
          saved.invoice,
          { payment_method: saved.payment_method, off_session: true },
          { ...STRIPE_DENTRO_DEL_CANDADO, idempotencyKey },
        )
      } catch (error) {
        const type = (error as { type?: string } | null)?.type
        if (type !== 'StripeCardError' && type !== 'card_error') throw error
        return retrieve()
      }
    },
    async providerId => {
      const current = await retrieve()
      return providerId || current.status !== 'open' || current.attempted ? current : null
    },
  )
}

/** La fecha del correo del apunte: el día local del fin de su cobertura, como E5. VENCIDO y PENDIENTE no llevan correo. */
async function paraFechaDelAviso(venueId: string, estado: EstadoDelApunte, fin: Date | null): Promise<Date | null> {
  if (!avisoDe(estado) || !fin) return null
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
  return diaLocal(fin, zonaValida(venue?.timezone))
}

/**
 * COBRANDO → estado con CAS; en la misma transacción, el correo registrado (FALLO, REVISAR) y la bitácora. VENCIDO también sale de
 * FALLO (⚠️2: su compra cerró después del corte). PENDIENTE (⚠️3: la cobertura se alargó) suelta la compra: E5 cobra al nuevo fin
 * con otra.
 */
const anotarElApunte =
  (compra: CompraDeApunte, estado: EstadoDelApunte, motivo: string, paraFecha: Date | null, importeCents?: number) =>
  async (tx: Prisma.TransactionClient): Promise<boolean> => {
    const cambio = await tx.cobroAlVencer.updateMany({
      where: {
        venueId: compra.venueId,
        purchaseId: compra.id,
        estado: estado === 'VENCIDO' ? { in: ['COBRANDO', 'FALLO'] } : 'COBRANDO',
      },
      data: { estado, revision: { increment: 1 }, ...(estado === 'PENDIENTE' ? { purchaseId: null } : {}) },
    })
    if (cambio.count !== 1) return false
    const aviso = avisoDe(estado)
    if (paraFecha && aviso) await registrarAviso(compra.venueId, aviso, paraFecha, tx, importeCents)
    await writeLegacyActivityAuditTx(tx, {
      staffId: null,
      venueId: compra.venueId,
      action: `COBRO_AL_VENCER_${estado}`,
      entity: 'CobroAlVencer',
      entityId: compra.cobroAlVencerId ?? compra.id,
      data: { motivo, purchaseId: compra.id, ...(importeCents === undefined ? {} : { importeCents }) },
    })
    return true
  }

/** Después del commit: el correo ya quedó registrado; si este envío falla, el reintento de avisos lo manda. */
async function mandarElAviso(compra: CompraDeApunte, estado: EstadoDelApunte, paraFecha: Date | null, importeCents?: number) {
  const aviso = avisoDe(estado)
  if (!paraFecha || !aviso) return
  await mandarAviso(compra.venueId, aviso, paraFecha, { importeCents }).catch(error =>
    logger.warn('Planes libres: el aviso del cobro no salió; lo reintenta el barrido', {
      venueId: compra.venueId,
      purchaseId: compra.id,
      estado,
      error: error instanceof Error ? error.message : String(error),
    }),
  )
}

/** El apunte de una compra que sigue viva (el rechazo del banco): FALLO y su correo. */
async function apuntarCobro(compra: CompraDeApunte, estado: EstadoDelApunte, motivo: string, fin: Date | null) {
  const paraFecha = await paraFechaDelAviso(compra.venueId, estado, fin)
  if (await prisma.$transaction(anotarElApunte(compra, estado, motivo, paraFecha))) await mandarElAviso(compra, estado, paraFecha)
}

/**
 * Cierra la compra del apunte y, si quedó cerrada, deja el apunte en `estado` en la MISMA transacción del cierre (o en una propia si
 * ya estaba cerrada). Un FALLO o un REVISAR fuera del plazo es VENCIDO, sin correo; con la cobertura alargada (⚠️3), PENDIENTE.
 * Entregada o con el cobro en proceso, el apunte no cambia.
 */
async function cerrarYApuntar(compra: CompraDeApunte, estado: EstadoDelApunte, importeCents?: number): Promise<Cierre> {
  const fin = avisoDe(estado) ? (await loQueVence(compra.venueId, new Date())).fin : null
  if (avisoDe(estado)) {
    const como = comoVaElPlazo(fin, Date.now())
    if (como !== 'COBRA') estado = apunteSinCobrar(como)
  }
  const motivo = {
    VENCIDO: 'FUERA_DEL_PLAZO',
    REVISAR: 'IMPORTE_DISTINTO',
    FALLO: 'SIN_COBRAR_EN_SU_VENTANA',
    PENDIENTE: 'COBERTURA_ALARGADA',
  }[estado]
  const paraFecha = await paraFechaDelAviso(compra.venueId, estado, fin)
  const anotar = anotarElApunte(compra, estado, motivo, paraFecha, importeCents)
  let anotado = false
  const cierre = await cerrarLaCompra(compra.venueId, compra.id, null, async tx => {
    anotado = await anotar(tx)
  })
  if (cierre === 'CERRADA' && !anotado) anotado = await prisma.$transaction(anotar)
  if (anotado) await mandarElAviso(compra, estado, paraFecha, importeCents)
  return cierre
}

/** E6: la compra de un apunte que venció sus 23 h sin cobrarse (el conciliador): se cierra; el apunte, FALLO en el plazo y VENCIDO fuera. */
export async function cerrarCompraVencidaDeApunte(venueId: string, purchaseId: string) {
  const compra = await prisma.hybridPurchase.findUniqueOrThrow({ where: { id: purchaseId, venueId } })
  return { status: ESTADO_DEL_CIERRE[await cerrarYApuntar(compra, 'FALLO')] }
}

/**
 * R13, R30: deja sin cobro posible todas las facturas de la suscripción. Una pagada gana: se devuelve su id y no se anula nada. Un
 * borrador se apaga (`auto_advance=false`), se finaliza sin avanzar y se anula; una abierta o incobrable se anula. Cada paso se salta
 * si ya está hecho; sin llave de idempotencia (cada paso se decide releyendo el estado). Si Stripe no deja anular porque el cobro está
 * en proceso, `EN_PROCESO`: se espera. E7: `entregadas` son las facturas pagadas que ya tienen su periodo (las renovaciones de un contrato
 * que el barrido corta): ésas no cuentan como «pagada»; las demás se tratan igual.
 */
export async function cerrarFacturasSinPagar(
  subscriptionId: string,
  entregadas: ReadonlySet<string> = new Set(),
): Promise<'CERRADAS' | { pagada: string } | 'EN_PROCESO'> {
  // ponytail: basta la primera página. Stripe la da de la más nueva a la más vieja y una renovación sin pagar se corta a los 3 días: una
  // que quede fuera (más de 8 años de meses) ya no puede estar pendiente. Pararse ahí dejaba al negocio sin cortar para siempre.
  const page = await stripe.invoices.list({ subscription: subscriptionId, limit: 100 }, STRIPE_DENTRO_DEL_CANDADO)
  const pagada = page.data.find(invoice => invoice.status === 'paid' && !entregadas.has(invoice.id))
  if (pagada) return { pagada: pagada.id }
  for (const invoice of page.data) {
    if (invoice.status === 'void' || invoice.status === 'paid') continue
    if (invoice.status === 'draft') {
      if (invoice.auto_advance !== false) await stripe.invoices.update(invoice.id, { auto_advance: false }, STRIPE_DENTRO_DEL_CANDADO)
      await stripe.invoices.finalizeInvoice(invoice.id, { auto_advance: false }, STRIPE_DENTRO_DEL_CANDADO)
    }
    try {
      await stripe.invoices.voidInvoice(invoice.id, {}, STRIPE_DENTRO_DEL_CANDADO)
    } catch (error) {
      if ((error as { type?: string } | null)?.type !== 'StripeInvalidRequestError') throw error
      const current = await stripe.invoices.retrieve(invoice.id, {}, STRIPE_DENTRO_DEL_CANDADO)
      if (current.status === 'paid') return { pagada: current.id }
      if (current.status !== 'void') return 'EN_PROCESO'
    }
  }
  return 'CERRADAS'
}

/**
 * Planes libres E6 (R13, R36, R45): cierra la compra de un apunte de cobro (`CobroAlVencer`): encuentra su suscripción (el vínculo, el
 * id anotado de su paso o la búsqueda del intento), cierra sus facturas sin pagar y, con una pagada, termina por el camino normal
 * (`ENTREGADA`; `CERRADA` si ya se devolvió entera y su suscripción se canceló); si no, cancela la suscripción y la compra queda CANCELLED
 * (`CERRADA`). Con el cobro en proceso en Stripe, o un intento que aún podría crear algo, `EN_PROCESO` (se espera). 🔴 Una compra que YA
 * estaba cerrada (EXPIRED, CANCELLED) contesta `CERRADA` sin tocar Stripe: la ventana de gracia de E4 (`quitarTarjeta`) cuenta con eso. No
 * toca el apunte: eso es de quien llama. Con `venceSiDevuelta` (el barrido, que sin corte no lo vence), una compra que cierra por devuelta
 * vence el suyo, como cuando la cierra el aviso de Stripe; una sin pagar, no.
 */
export function cerrarCompraDeApunte(
  venueId: string,
  purchaseId: string,
  staffId: string | null,
  { venceSiDevuelta = false } = {},
): Promise<Cierre> {
  return cerrarLaCompra(venueId, purchaseId, staffId, undefined, venceSiDevuelta)
}

/** La que se devolvió entera sin entregarse terminó al conciliarla; cualquier otra pagada es suya. */
const conciliada = ({ status }: { status: string }): Cierre => (status === 'CANCELLED' ? 'CERRADA' : 'ENTREGADA')

async function cerrarLaCompra(
  venueId: string,
  purchaseId: string,
  staffId: string | null,
  // Sin uno, el cierre no toca el apunte (se dice, porque la entrega por su cuenta lo vence): `quitarTarjeta` lo deja QUITADO y «Pagar
  // ahora» lo sigue usando.
  alCerrar: (tx: Prisma.TransactionClient) => Promise<void> = async () => {},
  venceSiDevuelta = false,
): Promise<Cierre> {
  const alDevolver = venceSiDevuelta ? undefined : alCerrar
  const purchase = await prisma.hybridPurchase.findUnique({ where: { id: purchaseId, venueId } })
  if (!purchase) throw new NotFoundError('Compra no encontrada.')
  if (['CANCELLED', 'EXPIRED'].includes(purchase.status)) return 'CERRADA'
  if (purchase.status === 'COMPLETED') return 'ENTREGADA'
  if (['PAID', 'DELIVERING'].includes(purchase.status) && purchase.initialInvoiceId) {
    return conciliada(await reconcileHybridInvoice(venueId, purchaseId, purchase.initialInvoiceId, alDevolver))
  }
  const operation = await prisma.hybridBillingOperation.findUnique({ where: { purchaseId_step: { purchaseId, step: 'SUBSCRIPTION' } } })
  const subscriptionId =
    purchase.stripeSubscriptionId ??
    operation?.providerId ??
    (operation && purchase.stripeCustomerId ? (await suscripcionesDelIntento(purchase.stripeCustomerId, purchaseId))[0] : undefined)
  const { cerrarIntentoEnLaBase } = await import('./hybridLifecycle.service')
  if (!subscriptionId) {
    // Sin nada en Stripe: sin paso anotado se cierra; con un paso anotado, sólo cuando su llave ya no puede crear nada.
    const sinNadaEnStripe = !!operation && (await operacionSinNadaEnStripe(purchase.stripeCustomerId, purchaseId, operation))
    if (operation && !sinNadaEnStripe) return 'EN_PROCESO'
    const { status } = await cerrarIntentoEnLaBase(
      venueId,
      purchaseId,
      staffId,
      false,
      { providerClosed: false, sinNadaEnStripe },
      alCerrar,
    )
    return status === 'CANCELLED' || status === 'EXPIRED' ? 'CERRADA' : 'EN_PROCESO'
  }
  const sub = await stripe.subscriptions.retrieve(subscriptionId, {}, STRIPE_DENTRO_DEL_CANDADO)
  if (
    idOf(sub.customer) !== purchase.stripeCustomerId ||
    sub.metadata?.hybridPurchaseId !== purchaseId ||
    sub.metadata?.venueId !== venueId
  )
    throw desconocido()
  const facturas = await cerrarFacturasSinPagar(subscriptionId)
  if (facturas === 'EN_PROCESO') return 'EN_PROCESO'
  if (typeof facturas === 'object') {
    // Pagada (también la que se cobró justo antes del corte): se entrega por el camino normal, sin escribir nada en Stripe.
    await provisionHybridPurchase(venueId, purchaseId, { soloLeer: true })
    return conciliada(await reconcileHybridInvoice(venueId, purchaseId, facturas.pagada, alDevolver))
  }
  await recordedStripeWrite(
    purchaseId,
    'CANCEL_UNPAID_SUBSCRIPTION',
    { subscriptionId },
    async (saved, idempotencyKey) => {
      const canceled = await stripe.subscriptions.cancel(
        saved.subscriptionId,
        { invoice_now: false, prorate: false },
        { ...STRIPE_DENTRO_DEL_CANDADO, idempotencyKey },
      )
      if (canceled.status !== 'canceled') throw desconocido()
      return canceled
    },
    async () => {
      const current = await stripe.subscriptions.retrieve(subscriptionId, {}, STRIPE_DENTRO_DEL_CANDADO)
      if (idOf(current.customer) !== purchase.stripeCustomerId) throw desconocido()
      return ['canceled', 'incomplete_expired'].includes(current.status) ? current : null
    },
  )
  const { status } = await cerrarIntentoEnLaBase(
    venueId,
    purchaseId,
    staffId,
    false,
    { providerClosed: true, sinNadaEnStripe: false },
    alCerrar,
  )
  return status === 'CANCELLED' || status === 'EXPIRED' ? 'CERRADA' : 'EN_PROCESO'
}
