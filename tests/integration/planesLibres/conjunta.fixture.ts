/**
 * Planes libres B4 (P6): los negocios, la oferta y la compra de la prueba conjunta, por el camino de verdad. Se publica con las reglas y las
 * listas del editor; se compra cotizando, aceptando, pagando la factura y con el aviso de Stripe. Sólo Stripe es de mentira
 * (`conjunta.stripe.ts`), y cada archivo lo monta en lugar del paquete.
 */
import type { Prisma, StaffRole } from '@prisma/client'
import type Stripe from 'stripe'
import prisma from '@/utils/prismaClient'
import { venueHasFeatureAccess } from '@/services/access/basePlan.service'
import { STANDARD_PLAN_GROSS_CENTS } from '@/services/access/planPricing.constants'
import { REPARTO_V1 } from '@/services/access/repartoDePlanes'
import { olvidarRepartos } from '@/services/access/repartosDeLaOferta'
import { ofertaVigente } from '@/services/billing/planOffer'
import { datosDeLaLista, idsQueYaExistieron, listasDe } from '@/services/billing/planOfferPreview'
import { sembrarVersionUno } from '@/services/billing/planOfferSeed'
import type { PlanOfferDefinitionV2 } from '@/services/billing/planOfferV2'
import { definicionDesdeEntradaV2, problemasDeLaOfertaV2, type PlanOfferInputV2 } from '@/services/billing/problemasDeLaOfertaV2'
import { createHybridCampaign, publishHybridCampaign, setHybridCampaignStatus } from '@/services/launchCampaigns/hybridCampaign.service'
import {
  finalizarListaDelPlanEn,
  prepararListaDelPlan,
  saveListPrice,
  seedPlanList,
} from '@/services/launchCampaigns/hybridListPrice.service'
import { provisionHybridPurchase } from '@/services/launchCampaigns/hybridProvision.service'
import { acceptHybridQuote, createHybridQuote } from '@/services/launchCampaigns/hybridPurchase.service'
import { cotizarPlan } from '@/services/planesLibres/compraDePlan.service'
import { handleStripeWebhookEvent } from '@/services/stripe.webhook.service'
import { cobrar, facturas, stripe, suscripciones } from './conjunta.stripe'

process.env.HYBRID_BILLING_ENABLED = 'true'

export const TARJETA = 'pm_conjunta4242'
export const DIA = 86_400_000
export const MINUTO = 60_000
const sello = `cj${Date.now()}${process.pid}`
let n = 0
export const unico = (p: string) => `${p}-${sello}-${++n}`
const NUMERO = 800_000 + (Date.now() % 90_000)

const ids = { orgs: [] as string[], venues: [] as string[], versiones: [] as string[], eventos: [] as string[] }
/** Quien publica las ofertas. */
let quien: string
let punteroDeAntes: { currentVersionId: string | null } | null
/** Los planes de hoy como estaban en el catálogo antes de ponerles su producto de Stripe (`null` = no estaban). */
const planesDeAntes: Array<{ code: string; antes: Prisma.FeatureUpdateInput | null }> = []
/** Las listas de planes que ya había: se apartan mientras corre la suite, que pone las suyas. */
let listasDeAntes: Array<{ id: string; listProductKey: string | null; code: string; slug: string }> = []

export async function abrir() {
  punteroDeAntes = await prisma.planOfferPointer.findUnique({ where: { id: 'vigente' }, select: { currentVersionId: true } })
  listasDeAntes = await prisma.hybridCampaign.findMany({
    where: { listProductKey: { startsWith: 'PLAN:' } },
    select: { id: true, listProductKey: true, code: true, slug: true },
    take: 100,
  })
  for (const { id } of listasDeAntes)
    await prisma.hybridCampaign.update({
      where: { id },
      data: { listProductKey: `FEATURE:PARKED_${id}`, code: `PARKED_${id}`, slug: `parked-${id}` },
    })
  quien = await persona()
}

/** Borra sólo lo sembrado. La compra, la publicación y los periodos son inmutables por trigger: se borran con los triggers apagados. */
export async function limpiar() {
  if (!quien) return
  const venueId = { in: ids.venues }
  const organizationId = { in: ids.orgs }
  await prisma.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL session_replication_role = replica`
    await tx.capabilityGrant.deleteMany({ where: { venueId } })
    await tx.hybridContractSelection.deleteMany({ where: { contract: { venueId } } })
    await tx.hybridPaymentPeriod.deleteMany({ where: { venueId } })
    await tx.hybridBillingOperation.deleteMany({ where: { purchase: { venueId } } })
    await tx.hybridCreditAllocation.deleteMany({ where: { purchase: { venueId } } })
    await tx.hybridRedemption.deleteMany({ where: { purchase: { venueId } } })
    await tx.hybridContract.deleteMany({ where: { venueId } })
    await tx.hybridPurchase.deleteMany({ where: { venueId } })
    await tx.hybridOfferPublication.deleteMany({ where: { createdById: quien } })
    await tx.hybridCampaign.deleteMany({ where: { createdById: quien } })
  })
  for (const { id, ...antes } of listasDeAntes) await prisma.hybridCampaign.update({ where: { id }, data: antes })
  if (punteroDeAntes) await prisma.planOfferPointer.update({ where: { id: 'vigente' }, data: punteroDeAntes })
  else await prisma.planOfferPointer.deleteMany({ where: { currentVersionId: { in: ids.versiones } } })
  await prisma.planOfferVersion.deleteMany({ where: { id: { in: ids.versiones } } })
  const staff = (await prisma.staff.findMany({ where: { email: { contains: sello } }, select: { id: true }, take: 200 })).map(s => s.id)
  await prisma.activityLog.deleteMany({ where: { OR: [{ venueId }, { staffId: { in: staff } }] } })
  await prisma.webhookEvent.deleteMany({ where: { stripeEventId: { in: ids.eventos } } })
  await prisma.avisoDelPlan.deleteMany({ where: { venueId } })
  await prisma.notification.deleteMany({ where: { venueId } })
  await prisma.moneyAnomaly.deleteMany({ where: { venueId } })
  await prisma.billingObligationConflict.deleteMany({ where: { venueId } })
  await prisma.cobroAlVencer.deleteMany({ where: { venueId } })
  await prisma.contratoLocal.deleteMany({ where: { venueId } })
  await prisma.venueFeature.deleteMany({ where: { venueId } })
  for (const { code, antes } of planesDeAntes)
    await (antes ? prisma.feature.update({ where: { code }, data: antes }) : prisma.feature.delete({ where: { code } }))
  await prisma.payment.deleteMany({ where: { venueId } })
  await prisma.order.deleteMany({ where: { venueId } })
  await prisma.invitation.deleteMany({ where: { organizationId } })
  await prisma.staffVenue.deleteMany({ where: { venueId } })
  await prisma.staffOrganization.deleteMany({ where: { organizationId } })
  await prisma.onboardingProgress.deleteMany({ where: { organizationId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: organizationId } })
  await prisma.staff.deleteMany({ where: { id: { in: staff } } })
  await prisma.$disconnect()
}

async function persona() {
  return (await prisma.staff.create({ data: { email: `${unico('p')}@correo.mx`, firstName: 'P', lastName: 'X' } })).id
}

export interface Negocio {
  venueId: string
  organizationId: string
  duena: string
}

/** Una venta en efectivo: sin ella, un negocio en Gratis no es cliente y no sale en «Clientes». */
async function vender(venueId: string) {
  const { id: orderId } = await prisma.order.create({
    data: { venueId, orderNumber: unico('ORD'), paymentStatus: 'PAID', subtotal: '100.00', taxAmount: '0.00', total: '100.00' },
  })
  await prisma.payment.create({
    data: {
      venueId,
      orderId,
      amount: '100.00',
      method: 'CASH',
      source: 'OTHER',
      status: 'COMPLETED',
      feePercentage: '0',
      feeAmount: '0',
      netAmount: '100.00',
    },
  })
}

/** Un negocio que llegó por la landing y ya vende, con su equipo; la primera es la dueña. Su alta terminó, o le falta elegir plan. */
export async function negocio(equipo: StaffRole[] = ['OWNER', 'WAITER', 'WAITER'], { enElAlta = false } = {}): Promise<Negocio> {
  const clave = unico('neg')
  const org = await prisma.organization.create({
    data: { name: `Org ${clave}`, email: `${clave}@correo.mx`, phone: '5550000000', onboardingCompletedAt: enElAlta ? null : new Date() },
  })
  ids.orgs.push(org.id)
  await prisma.onboardingProgress.create({
    data: {
      organizationId: org.id,
      completedSteps: [],
      acquisitionSource: 'landing_oferta',
      startedAt: org.createdAt,
      termsAcceptedAt: org.createdAt,
      completedAt: enElAlta ? null : org.createdAt,
      wizardVersion: 2,
      v2SetupData: {},
    },
  })
  const venue = await prisma.venue.create({
    data: { organizationId: org.id, name: `Negocio ${clave}`, slug: clave, status: enElAlta ? 'ONBOARDING' : 'ACTIVE' },
  })
  ids.venues.push(venue.id)
  const staff: string[] = []
  for (const role of equipo) {
    const staffId = await persona()
    staff.push(staffId)
    await prisma.staffVenue.create({ data: { venueId: venue.id, staffId, role } })
  }
  await prisma.staffOrganization.create({ data: { organizationId: org.id, staffId: staff[0], role: 'OWNER', isPrimary: true } })
  await vender(venue.id)
  return { venueId: venue.id, organizationId: org.id, duena: staff[0] }
}

/** Publica una oferta como el editor: con sus reglas, sus listas (con precio en Stripe) a la venta y el puntero en ella. */
export async function publicar(entrada: PlanOfferInputV2): Promise<{ numero: number; oferta: PlanOfferDefinitionV2 }> {
  const antes = await ofertaVigente()
  expect(problemasDeLaOfertaV2(entrada, antes.definition, await idsQueYaExistieron())).toEqual([])
  const oferta = definicionDesdeEntradaV2(entrada, antes.definition)
  for (const plan of oferta.planes)
    for (const precio of [plan.monthly, plan.annual]) if (precio) precio.stripePriceId ??= unico('price').replace(/-/g, '_')
  const listas = listasDe(oferta)
  const hybridPublicationIds: Record<string, string> = {}
  for (const l of listas) {
    const nueva = { ligada: async () => null, ligar: async () => {} }
    const { publicationId } = await prepararListaDelPlan(l.planId, datosDeLaLista(oferta, l), quien, nueva, l.interval)
    hybridPublicationIds[l.clave] = publicationId
  }
  const numero = NUMERO + ids.versiones.length
  await prisma.$transaction(async tx => {
    for (const l of listas) {
      await finalizarListaDelPlanEn(tx, l.planId, hybridPublicationIds[l.clave], quien, l.interval)
      const listed = oferta.planes.find(p => p.id === l.planId)!.estado === 'EN_VENTA'
      await tx.hybridCampaign.updateMany({ where: { listProductKey: l.llave }, data: { listed } })
    }
    await tx.planOfferVersion.updateMany({ where: { id: { in: ids.versiones } }, data: { status: 'SUPERSEDED' } })
    const { id } = await tx.planOfferVersion.create({
      data: {
        number: numero,
        status: 'PUBLISHED',
        definition: oferta as object,
        hybridPublicationIds,
        createdById: quien,
        publishedById: quien,
        publishedAt: new Date(),
      },
    })
    ids.versiones.push(id)
    await tx.planOfferPointer.upsert({
      where: { id: 'vigente' },
      create: { currentVersionId: id, revision: 1 },
      update: { currentVersionId: id, revision: { increment: 1 } },
    })
  })
  olvidarRepartos()
  return { numero, oferta }
}

/** Pone la oferta de hoy como el script que la sembró en producción: los precios de Stripe por su llave, las dos listas y la versión 1. */
export async function publicarLaDeHoy() {
  for (const [tier, name, monthlyPrice] of [
    ['PRO', 'Pro', 999],
    ['PREMIUM', 'Premium', 1699],
  ] as const) {
    const code = `PLAN_${tier}`
    const stripeProductId = unico('prod')
    planesDeAntes.push({
      code,
      antes: await prisma.feature.findUnique({ where: { code }, select: { stripeProductId: true, monthlyPrice: true } }),
    })
    await prisma.feature.upsert({
      where: { code },
      create: { code, name, category: 'OPERATIONS', monthlyPrice, stripeProductId },
      update: { monthlyPrice, stripeProductId },
    })
    for (const [periodicidad, interval] of [
      ['monthly', 'month'],
      ['annual', 'year'],
    ] as const)
      await stripe.prices.create({
        product: stripeProductId,
        lookup_key: `plan_${tier.toLowerCase()}_${periodicidad}`,
        unit_amount: STANDARD_PLAN_GROSS_CENTS[tier][periodicidad],
        currency: 'mxn',
        tax_behavior: 'inclusive',
        recurring: { interval },
      })
    expect(await seedPlanList(tier, STANDARD_PLAN_GROSS_CENTS[tier].monthly / 100, quien)).toMatchObject({ outcome: 'CREATE' })
  }
  const { resultado, versionId } = await sembrarVersionUno(quien)
  expect(resultado).toBe('CREATE')
  ids.versiones.push(versionId!)
}

/** Stripe avisa por su webhook. Con el mismo `id`, es el mismo aviso otra vez. */
export async function avisar(type: string, object: unknown, id = unico('evt')) {
  ids.eventos.push(id)
  await handleStripeWebhookEvent({ id, type, created: Math.floor(Date.now() / 1000), data: { object } } as unknown as Stripe.Event)
  return id
}

type Cotizacion = Awaited<ReturnType<typeof cotizarPlan>>

/** La dueña acepta la cotización que vio. */
export const aceptar = ({ venueId, duena }: Negocio, { id, quoteHash }: Pick<Cotizacion, 'id' | 'quoteHash'>) =>
  acceptHybridQuote(venueId, duena, id, { quoteHash, clientKey: id })

/**
 * La dueña acepta su cotización, la paga con tarjeta y Stripe avisa. Devuelve su suscripción de Stripe. La que su plan anterior cubre entera
 * nace pagada: no hay tarjeta que cobrar.
 */
export async function pagar(quienCompra: Negocio, cotizacion: Pick<Cotizacion, 'id' | 'quoteHash'>): Promise<string> {
  const { venueId } = quienCompra
  await aceptar(quienCompra, cotizacion)
  const abierta = await provisionHybridPurchase(venueId, cotizacion.id)
  const { stripeSubscriptionId } = await prisma.hybridPurchase.findUniqueOrThrow({ where: { id: cotizacion.id } })
  const factura = suscripciones.get(stripeSubscriptionId!).latest_invoice
  const nacioPagada = facturas.get(factura).status === 'paid'
  expect(abierta).toMatchObject({ status: nacioPagada ? 'ACTIVATION_PENDING' : 'PAYMENT_PENDING' })
  await avisar('invoice.paid', nacioPagada ? facturas.get(factura) : cobrar(factura, TARJETA))
  return stripeSubscriptionId!
}

/** Compra un plan con tarjeta, de principio a fin. */
export const comprar = async (quienCompra: Negocio, plan: Parameters<typeof cotizarPlan>[2]) =>
  pagar(quienCompra, await cotizarPlan(quienCompra.venueId, quienCompra.duena, plan))

/** Pone a la venta una función suelta con su precio de lista (con IVA), como el SUPERADMIN. Devuelve su publicación. */
export async function ponerEnLista(code: string, precio: number): Promise<string> {
  const { campaignId } = await saveListPrice({ productKey: `FEATURE:${code}`, price: precio, expectedRevision: null }, quien)
  return (await prisma.hybridCampaign.findUniqueOrThrow({ where: { id: campaignId! } })).currentPublicationId!
}

/** Pone a la venta una campaña de un plan de hoy, más barata que su lista, como el SUPERADMIN. Devuelve su publicación. */
export async function ponerEnCampana(planTier: 'PRO' | 'PREMIUM', precio: number): Promise<string> {
  const clave = unico('camp')
  const { id } = await createHybridCampaign(
    {
      code: clave,
      slug: clave,
      name: `Campaña ${clave}`,
      startsAt: new Date(Date.now() - DIA).toISOString(),
      endsAt: new Date(Date.now() + DIA).toISOString(),
      capacity: 10,
      audience: 'ALL',
      definition: {
        schemaVersion: 1,
        kind: 'PLAN',
        planTier,
        terms: {
          currency: 'MXN',
          interval: 'MONTHLY',
          price: precio,
          taxIncluded: true,
          promotionCycles: null,
          renewal: { kind: 'SAME_PRICE' },
        },
      },
    },
    quien,
  )
  const { id: publicationId } = await publishHybridCampaign(id, 1, quien)
  await setHybridCampaignStatus(id, { status: 'ACTIVE', expectedRevision: 2, publicationId }, quien)
  return publicationId
}

/** Compra con tarjeta lo que está a la venta en esa publicación: una función suelta o una campaña. */
export const comprarPublicacion = async (quienCompra: Negocio, publicationId: string) =>
  pagar(
    quienCompra,
    await createHybridQuote(quienCompra.venueId, quienCompra.duena, { lines: [{ publicationId, selectedFeatureCodes: [] }] }),
  )

/** El fin del periodo que corre en Stripe. */
export const finDe = (suscripcion: string) => new Date(suscripciones.get(suscripcion).items.data[0].current_period_end * 1000)

/** Las funciones de pago que puede usar hoy, de todas las que hay (las de Premium), en orden. */
export async function funcionesDe(venueId: string): Promise<string[]> {
  const puede = await Promise.all(REPARTO_V1.PREMIUM.map(code => venueHasFeatureAccess(venueId, code)))
  return REPARTO_V1.PREMIUM.filter((_, i) => puede[i]).sort()
}

/** Corre `f` como si fuera ese momento (sólo cambia el reloj: los temporizadores siguen de verdad). */
export async function enElMomento<T>(momento: number, f: () => Promise<T>): Promise<T> {
  jest.useFakeTimers({
    now: momento,
    doNotFake: [
      'hrtime',
      'nextTick',
      'performance',
      'queueMicrotask',
      'setImmediate',
      'clearImmediate',
      'setInterval',
      'clearInterval',
      'setTimeout',
      'clearTimeout',
    ],
  })
  try {
    return await f()
  } finally {
    jest.useRealTimers()
  }
}
