/** Funciones compradas aparte, con su primer mes pagado y entregado por la entrega de siempre (hz:126035cb:D19 y D20). */
import prisma from '@/utils/prismaClient'
import { reconcileHybridInvoice } from '@/services/launchCampaigns/hybridDelivery.service'
import { cancelHybridContract } from '@/services/launchCampaigns/hybridManagement.service'
import { calendarios, cargos, facturas, pedido, suscripciones } from './hybrid-suelta.stripe'

const sello = `${Date.now()}${process.pid}`
export const DIA = 86400
let n = 0
let organizationId: string
export let staffId: string

beforeAll(async () => {
  if (!/^\/(avq_hybrid_|avoqado_h1a_test_)/.test(new URL(process.env.TEST_DATABASE_URL!).pathname))
    throw new Error('Disposable DB required')
  organizationId = (await prisma.organization.create({ data: { name: sello, email: `${sello}@example.test`, phone: '5550000000' } })).id
  staffId = (await prisma.staff.create({ data: { email: `${sello}@example.test`, firstName: 'Dueña', lastName: 'Prueba' } })).id
})
// Fuera de la cola: en el CI otra suite sigue con esta misma base, y su conciliador visitaría estas compras.
afterAll(() =>
  prisma.hybridPurchase.updateMany({ where: { venue: { organizationId } }, data: { nextAttemptAt: new Date('2100-01-01T00:00:00Z') } }),
)
beforeEach(() => {
  pedido.falla = null
  pedido.alTerminar = {}
  cargos.length = 0
})

/** `soloMeses`: promoción de esos meses. Luego termina o, con `luego`, sigue a ese precio. */
export type Funcion = { name: string; code: string; price: number; soloMeses?: number; luego?: number }
/** Con su lugar en la compra: de ahí salen sus ids de Stripe, aunque una factura no las traiga todas. `priceId`: el que cobra este mes. */
type Comprada = Funcion & { i: number; priceId: string }
export const COMISIONES: Funcion = { name: 'Comisiones', code: 'COMMISSIONS', price: 230 }
export const LEALTAD: Funcion = { name: 'Lealtad', code: 'LOYALTY_PROGRAM', price: 290 }

const renglones = (key: string, funciones: Comprada[], desde: number, hasta: number) =>
  funciones.map(f => ({
    id: `il_${key}_${f.i}_${desde}`,
    amount: f.price * 100,
    quantity: 1,
    pricing: { price_details: { price: f.priceId } },
    parent: { subscription_item_details: { subscription_item: `si_${key}_${f.i}`, proration: false } },
    period: { start: desde, end: hasta },
  }))

/** Una factura de Stripe por esas funciones y ese periodo. */
function facturar(key: string, subId: string, metadata: object, funciones: Comprada[], desde: number, hasta: number, status: string) {
  const total = funciones.reduce((s, f) => s + f.price * 100, 0)
  const factura = {
    id: `in_${key}_${desde}`,
    customer: `cus_${key}`,
    parent: { type: 'subscription_details', subscription_details: { subscription: subId, metadata } },
    status,
    billing_reason: 'subscription_cycle',
    attempted: status !== 'draft',
    attempt_count: status === 'draft' ? 0 : 1,
    auto_advance: status !== 'paid',
    currency: 'mxn',
    total,
    amount_due: total,
    amount_paid: status === 'paid' ? total : 0,
    amount_remaining: status === 'paid' ? 0 : total,
    starting_balance: 0,
    ending_balance: 0,
    post_payment_credit_notes_amount: 0,
    lines: { has_more: false, data: renglones(key, funciones, desde, hasta) },
  }
  facturas.set(factura.id, factura)
  return factura
}

/**
 * Funciones compradas juntas (una suscripción), con su primer mes pagado y ENTREGADO por la entrega de siempre, y su renovación en
 * `renovacion` (`ninguna`: Stripe todavía no la abre). Lo pagado terminó hace una hora; con `vigente`, le queda una.
 */
export async function compra(
  funciones: Funcion[],
  renovacion: 'open' | 'draft' | 'paid' | 'vigente' | 'ninguna' = 'open',
  /**
   * `venueId`: otra compra del mismo negocio. `haceSegundos`: cuándo terminó lo pagado. `planCotizado`: por la cotización distingue el
   * conciliador un plan nuevo, y la base no deja cambiarla después.
   */
  o: { venueId?: string; haceSegundos?: number; planCotizado?: string } = {},
) {
  const key = `d19${sello}n${++n}`
  const fin = Math.floor(Date.now() / 1000) + (renovacion === 'vigente' ? 3600 : -(o.haceSegundos ?? 3600))
  // 31 días: el mes más largo, para que una promoción de un mes siempre acabe aquí, caiga cuando caiga la corrida.
  const inicio = fin - 31 * DIA
  const venueId = o.venueId ?? (await prisma.venue.create({ data: { name: key, slug: key, organizationId } })).id
  const lines = []
  for (const [i, f] of funciones.entries()) {
    const definition = {
      schemaVersion: 1,
      kind: 'FEATURES',
      featureCodes: [f.code],
      terms: {
        currency: 'MXN',
        interval: 'MONTHLY',
        price: f.price,
        taxIncluded: true,
        promotionCycles: f.soloMeses ?? null,
        renewal: f.luego ? { kind: 'REPRICE', price: f.luego } : { kind: f.soloMeses ? 'END' : 'SAME_PRICE' },
      },
    }
    const campaign = await prisma.hybridCampaign.create({
      data: {
        code: `${key}${i}`,
        slug: `${key}${i}`,
        name: f.name,
        draftDefinition: definition,
        startsAt: new Date(),
        endsAt: new Date(Date.now() + 86400000),
        capacity: 1,
        audience: 'ALL',
        createdById: staffId,
      },
    })
    const publication = await prisma.hybridOfferPublication.create({
      data: {
        campaignId: campaign.id,
        version: 1,
        name: f.name,
        definition,
        definitionHash: 'a'.repeat(64),
        includedFeatureCodes: [f.code],
        createdById: staffId,
        stripePriceId: `price_${key}_${i}`,
        stripeRenewalPriceId: f.luego ? `price_${key}_${i}_luego` : null,
        stripeProductId: `prod_${key}_${i}`,
      },
    })
    lines.push({
      publicationId: publication.id,
      name: f.name,
      definitionHash: 'a'.repeat(64),
      kind: 'FEATURES',
      planTier: null,
      featureCodes: [f.code],
      terms: definition.terms,
      ...(o.planCotizado ? { planId: o.planCotizado } : {}),
    })
  }
  const total = funciones.reduce((s, f) => s + f.price, 0).toFixed(2)
  const purchase = await prisma.hybridPurchase.create({
    data: {
      venueId,
      quotedById: staffId,
      quote: {
        schemaVersion: 1,
        lines,
        featureCodes: funciones.map(f => f.code),
        total,
        credit: '0.00',
        dueNow: total,
        sources: [],
        replaces: [],
        effectiveAt: inicio,
      },
      quoteHash: key,
      quoteExpiresAt: new Date(Date.now() + 300000),
      status: 'PAYMENT_PENDING',
      stripeCustomerId: `cus_${key}`,
      stripeSubscriptionId: `sub_${key}`,
      initialInvoiceId: `in_${key}_${inicio}`,
    },
  })
  const contratos: Array<{ id: string }> = []
  for (const [i, f] of funciones.entries())
    contratos.push(
      await prisma.hybridContract.create({
        data: {
          venueId,
          purchaseId: purchase.id,
          publicationId: lines[i].publicationId,
          stripeSubscriptionId: `sub_${key}`,
          stripeItemId: `si_${key}_${i}`,
          featureCodes: [f.code],
          startsAt: new Date(inicio * 1000),
        },
      }),
    )
  const metadata = { kind: 'HYBRID_PURCHASE', hybridPurchaseId: purchase.id, venueId, quoteHash: key }
  const compradas: Comprada[] = funciones.map((f, i) => ({ ...f, i, priceId: `price_${key}_${i}` }))
  const items = (desde: number, hasta: number, de = compradas) => ({
    has_more: false,
    data: de.map(({ i, priceId }) => ({
      id: `si_${key}_${i}`,
      price: { id: priceId },
      quantity: 1,
      current_period_start: desde,
      current_period_end: hasta,
    })),
  })
  const sub: any = {
    id: `sub_${key}`,
    customer: `cus_${key}`,
    status: 'active',
    metadata,
    schedule: null,
    pending_update: null,
    cancel_at: null,
    default_payment_method: null,
    items: items(inicio, fin),
    latest_invoice: `in_${key}_${inicio}`,
  }
  suscripciones.set(sub.id, sub)
  facturar(key, sub.id, metadata, compradas, inicio, fin, 'paid')
  await reconcileHybridInvoice(venueId, purchase.id, sub.latest_invoice)
  /** Stripe empieza otro mes y abre su factura. */
  const renueva = (status: string, solo = funciones) => {
    const de = compradas.filter(c => solo.some(f => f.code === c.code))
    const desde = sub.items.data[0].current_period_end
    const calendario = sub.schedule && calendarios.get(sub.schedule)
    const fase = calendario?.phases.find((f: any) => f.start_date <= desde && desde < f.end_date)
    for (const c of de)
      if (fase?.items.some((i: any) => i.price === `price_${key}_${c.i}_luego`))
        Object.assign(c, { price: c.luego, priceId: `price_${key}_${c.i}_luego` })
    const factura = facturar(key, sub.id, metadata, de, desde, desde + 30 * DIA, status)
    sub.items = items(desde, desde + 30 * DIA, de)
    sub.latest_invoice = factura.id
    sub.status = status === 'open' ? 'past_due' : 'active'
    // Terminada su última fase, Stripe suelta el calendario: ya no es de la suscripción ni se puede cambiar.
    if (calendario?.phases.at(-1).end_date <= desde) {
      Object.assign(calendario, { status: 'released', subscription: null, released_subscription: sub.id })
      sub.schedule = null
    }
    return factura
  }
  const factura: any = renovacion === 'vigente' || renovacion === 'ninguna' ? null : renueva(renovacion)
  if (renovacion === 'paid') cargos.push(factura.id)
  pedido.llamadas.length = 0
  const ids = contratos.map(c => c.id)
  return {
    venueId,
    purchaseId: purchase.id,
    ids,
    sub,
    factura,
    fin: new Date(fin * 1000),
    finSiguiente: new Date((fin + 30 * DIA) * 1000),
    renueva,
    pasos: () => prisma.hybridBillingOperation.findMany({ where: { purchaseId: purchase.id, step: { startsWith: 'CLOSE_UNPAID:' } } }),
    /** Como se compraron. No por `createdAt`: 1 de cada 10 pares nace en el mismo milisegundo y la base los devuelve en cualquier orden. */
    contratos: () => prisma.hybridContract.findMany({ where: { purchaseId: purchase.id }, orderBy: { stripeItemId: 'asc' } }),
    bajas: () => prisma.activityLog.findMany({ where: { venueId, action: 'HYBRID_RENEWAL_CANCELLED' }, orderBy: { createdAt: 'asc' } }),
    /** El banco cobra la renovación que estaba rechazada. */
    elBancoCobra: () => {
      if (factura.status !== 'open') throw new Error(`Una factura ${factura.status} no se cobra`)
      cargos.push(factura.id)
      Object.assign(factura, { status: 'paid', amount_paid: factura.total, amount_remaining: 0, auto_advance: false })
      sub.status = 'active'
    },
    /** Lo que Stripe cobraría al terminar el mes que corre: los precios de esa hora según su calendario. */
    cobroSiguiente: (): string[] => {
      if (sub.status === 'canceled') return []
      const corte = sub.items.data[0].current_period_end
      const calendario = sub.schedule && calendarios.get(sub.schedule)
      if (!calendario) return sub.items.data.map((i: any) => i.price.id)
      const fase = calendario.phases.find((f: any) => f.start_date <= corte && corte < f.end_date)
      if (!fase) return calendario.end_behavior === 'cancel' ? [] : calendario.phases.at(-1).items.map((i: any) => i.price)
      return fase.items.map((i: any) => i.price)
    },
  }
}
export type Compra = Awaited<ReturnType<typeof compra>>
export const cancelar = (c: Compra, i = 0, mas: object = {}) =>
  cancelHybridContract(c.venueId, c.ids[i], staffId, { expectedRevision: 1, ...mas })
export const juntas = (c: Compra) => ({ alsoCancelContractIds: c.ids.slice(1) })
