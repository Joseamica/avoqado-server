/**
 * Planes libres E3, contra Postgres: entregar un plan v2 comprado con tarjeta por la compra híbrida de hoy. Se corren el
 * aprovisionador (`provisionHybridPurchase`: crea el contrato) y la entrega (`reconcileHybridInvoice`) reales; sólo Stripe se simula.
 *
 * - El contrato copia `planId`, `ofertaNumero` y `seatCap`; sus concesiones duran el periodo + 3 días y pasan el trigger
 *   `hybrid_grant_origin_guard` (mensual y anual).
 * - La primera entrega termina la PRUEBA (no una CORTESIA), termina el contrato v2 cuya suscripción Stripe ya canceló, reemplaza el
 *   apunte de otro plan o deja HECHO el suyo, sube `revisionDeTarjeta`, escribe `Venue.planTier` y recorta con «quién se queda».
 * - Stripe cancela en sus 3 días: el acceso sigue hasta el fin de la gracia. Factura pagada de una suscripción ya cancelada: se entrega.
 * - E9: tras «Quitar tarjeta» en los 3 días (renovación anulada, suscripción cancelada), el aviso `customer.subscription.deleted` no
 *   termina el plan: sigue hasta el fin de la gracia (lo corta el barrido).
 * - El webhook repetido no entrega dos veces.
 */
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
const subscriptions = new Map<string, any>()
const invoices = new Map<string, any>()
const payments = new Map<string, any[]>()
const schedules = new Map<string, any>()
/** Los movimientos del saldo del cliente, del más nuevo al más viejo (como los da Stripe). */
let mockMovimientos: object[] = []
let mockSiguiente: string | undefined
/** Las tarjetas que ella ya confirmó con su banco, por su SetupIntent. */
const mockConfirmadas = new Map<string, any>()
jest.mock('@/services/stripe.service', () => ({
  stripe: {
    products: { create: jest.fn(async (producto: { id: string }) => producto) },
    subscriptions: {
      retrieve: jest.fn(async (id: string) => {
        const sub = subscriptions.get(id)
        if (!sub) throw Object.assign(new Error('No such subscription'), { code: 'resource_missing' })
        return sub
      }),
      list: jest.fn(async () => ({ data: [], has_more: false })),
      create: jest.fn(async () => subscriptions.get(mockSiguiente!)),
    },
    // B4 P6: el programa de «Quitar tarjeta». Al configurarlo, Stripe deja su fin en `cancel_at` de la suscripción (medido con Stripe de prueba).
    subscriptionSchedules: {
      retrieve: jest.fn(async (id: string) => schedules.get(id)),
      create: jest.fn(async ({ from_subscription }: { from_subscription: string }) => {
        const { id, customer, items } = subscriptions.get(from_subscription)
        const [item] = items.data
        const fase = {
          start_date: item.current_period_start,
          end_date: item.current_period_end,
          items: [{ price: item.price.id, quantity: item.quantity }],
        }
        const programa = { id: `sched_${id}`, customer, subscription: id, end_behavior: 'release', phases: [fase] }
        schedules.set(programa.id, programa)
        subscriptions.get(id).schedule = programa.id
        return programa
      }),
      update: jest.fn(async (id: string, params: any) => {
        const programa = Object.assign(schedules.get(id), params)
        Object.assign(subscriptions.get(programa.subscription), {
          cancel_at: programa.end_behavior === 'cancel' ? programa.phases.at(-1).end_date : null,
          cancel_at_period_end: false,
        })
        return programa
      }),
    },
    invoices: { retrieve: jest.fn(async (id: string) => invoices.get(id)) },
    // La factura, su cobro y su pago comparten la llave: `in_X`, `ch_X` y `pi_X`.
    invoicePayments: {
      list: jest.fn(async ({ invoice, payment }: { invoice?: string; payment?: { payment_intent: string } }) => ({
        has_more: false,
        data: payment ? [{ invoice: payment.payment_intent.replace('pi_', 'in_') }] : (payments.get(invoice!) ?? []),
      })),
    },
    charges: { retrieve: jest.fn(async (id: string) => ({ id, payment_intent: id.replace('ch_', 'pi_') })) },
    disputes: { list: jest.fn(async () => ({ data: [], has_more: false })) },
    creditNotes: { list: jest.fn(async () => ({ has_more: false, data: [] })) },
    customers: { listBalanceTransactions: jest.fn(async () => ({ has_more: false, data: mockMovimientos })) },
    setupIntents: { retrieve: jest.fn(async (id: string) => mockConfirmadas.get(id)) },
    paymentMethods: {
      retrieve: jest.fn(async (id: string) => ({ id, card: null })),
      list: jest.fn(async () => ({ data: [...mockConfirmadas.values()].map(si => ({ id: si.payment_method, card: null })) })),
    },
  },
  createPlanSetupIntent: jest.fn(async () => 'seti_secret'),
  guardarLaTarjetaConQuePague: jest.fn(async () => undefined),
  STRIPE_DENTRO_DEL_CANDADO: { timeout: 15000, maxNetworkRetries: 0 },
  stripeAfirmaQueNoExiste: (e: { code?: string } | null) => e?.code === 'resource_missing',
}))
// La bitácora de verdad (el arranque de las integraciones la simula): aquí se lee lo que quedó escrito.
jest.mock('@/services/dashboard/activity-log.service', () => jest.requireActual('@/services/dashboard/activity-log.service'))
/** La tarjeta que cada cliente marcó «Predeterminado» (su id). */
const mockPredeterminadas = new Map<string, string>()
jest.mock('@/services/billing/tarjetaQueCobraria', () => ({
  ...jest.requireActual('@/services/billing/tarjetaQueCobraria'),
  clienteDeStripeVivo: async (id: string) => {
    const pm = mockPredeterminadas.get(id)
    return {
      id,
      invoice_settings: { default_payment_method: pm ? { id: pm, type: 'card', card: { brand: 'visa', last4: pm.slice(-4) } } : null },
    }
  },
}))
// Ola r6 (B): la marca de «Stripe ya la canceló» sólo con planes libres prendido; el resto del archivo corre apagado, como antes.
let mockListos = false
jest.mock('@/services/billing/planesLibresListos', () => ({
  ...jest.requireActual('@/services/billing/planesLibresListos'),
  get PLANES_LIBRES_LISTOS() {
    return mockListos
  },
}))
// Ola r10 (B): con el interruptor prendido, la v2 vigente (la de la compra); si no, la oferta de verdad (el resto del archivo).
let mockVigente: unknown = null
jest.mock('@/services/billing/planOffer', () => {
  const actual = jest.requireActual('@/services/billing/planOffer')
  return {
    ...actual,
    ofertaVigente: (...a: unknown[]) => (mockVigente ? Promise.resolve(mockVigente) : actual.ofertaVigente(...a)),
    versionQueCobra: (...a: unknown[]) => (mockVigente ? Promise.resolve(mockVigente) : actual.versionQueCobra(...a)),
  }
})
import { conCandadoDeLaEntrega, reconcileHybridInvoice } from '@/services/launchCampaigns/hybridDelivery.service'
import emailService from '@/services/email.service'
import { getPlanState } from '@/services/dashboard/planState.service'
import { fechaCorta } from '@/services/depositos/depositos.service'
import { cobrarApuntesVencidos } from '@/services/planesLibres/cobroAlVencer/cobrar.service'
import { pagarAhora } from '@/services/planesLibres/cobroAlVencer/pagarAhora.service'
import { aplicarTarjeta, prepararTarjeta, quitarTarjeta } from '@/services/planesLibres/cobroAlVencer/tarjeta.service'
import * as inventario from '@/services/access/inventarioDeObligaciones'
import { detectarPagadaAparte } from '@/services/billing/pagadaAparteQueElPlanDa'
import * as fundingGraph from '@/services/launchCampaigns/hybridFundingGraph'
import {
  cancelHybridPurchase,
  cerrarIntentoEnLaBase,
  handleHybridStripeEvent,
  reconcileHybridBatch,
  reconcileHybridPurchase,
} from '@/services/launchCampaigns/hybridLifecycle.service'
import * as avisosDelPlan from '@/services/planesLibres/avisosDelPlan.service'
import { estadoDelPlan } from '@/services/planesLibres/planQueManda'
import { vigilarNegocio } from '@/services/planesLibres/vigilante.service'
import { executeSeatReconciliation } from '@/services/dashboard/seatReconciliation.service'
import {
  cerrarCompraDeApunte,
  cerrarCompraVencidaDeApunte,
  provisionHybridPurchase,
} from '@/services/launchCampaigns/hybridProvision.service'
import { acceptHybridQuote, createHybridQuote, hybridPurchaseView } from '@/services/launchCampaigns/hybridPurchase.service'
import { REPARTO_V1 } from '@/services/access/repartoDePlanes'
import { olvidarRepartos } from '@/services/access/repartosDeLaOferta'
import { cotizarPlan } from '@/services/planesLibres/compraDePlan.service'
import { crearContratoLocal, sincronizarTierDelNegocio, type NuevoContratoLocal } from '@/services/planesLibres/contratoLocal.service'
import { definicionV2DePrueba } from '../../__helpers__/planOfferFixtures'
import { abrirCasoDeCompraPagadaSinEntregar, barrerNegocio, terminarCompraSinEntregar } from '@/services/planesLibres/barrido.service'
import { closeMoneyCase } from '@/services/superadmin/moneyCases.service'
import { getVenueSubscriptions } from '@/services/superadmin/subscription.service'
import { handleStripeWebhookEvent, replayStripeWebhookEvent } from '@/services/stripe.webhook.service'

const stamp = `${Date.now()}${process.pid}`
const DIA = 86_400_000
const BASE = 700_000 + ((Date.now() + 23_000) % 90_000)
const BASICO = ['LOYALTY_PROGRAM', 'RESERVATIONS']
let n = 0
const unico = (p: string) => `${p}-e3${stamp}-${++n}`
const ids = {
  orgs: [] as string[],
  venues: [] as string[],
  staff: [] as string[],
  versiones: [] as string[],
  campaigns: [] as string[],
  publications: [] as string[],
  purchases: [] as string[],
  eventos: [] as string[],
}
let quien: string

beforeAll(async () => {
  quien = (await prisma.staff.create({ data: { email: `${unico('qa')}@example.test`, firstName: 'Dueña', lastName: 'E3' } })).id
  ids.staff.push(quien)
})

afterAll(async () => {
  // La compra, la publicación, el periodo y las concesiones híbridas son inmutables por trigger: se borran con los triggers apagados
  // SÓLO aquí y SÓLO por lo sembrado.
  await prisma.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL session_replication_role = replica`
    await tx.capabilityGrant.deleteMany({ where: { venueId: { in: ids.venues } } })
    await tx.hybridContractSelection.deleteMany({ where: { contract: { venueId: { in: ids.venues } } } })
    await tx.hybridPaymentPeriod.deleteMany({ where: { venueId: { in: ids.venues } } })
    await tx.hybridBillingOperation.deleteMany({ where: { purchaseId: { in: ids.purchases } } })
    await tx.hybridCreditAllocation.deleteMany({ where: { purchaseId: { in: ids.purchases } } })
    await tx.hybridRedemption.deleteMany({ where: { purchaseId: { in: ids.purchases } } })
    await tx.hybridContract.deleteMany({ where: { venueId: { in: ids.venues } } })
    await tx.hybridPurchase.deleteMany({ where: { id: { in: ids.purchases } } })
    await tx.hybridOfferPublication.deleteMany({ where: { id: { in: ids.publications } } })
    await tx.hybridCampaign.deleteMany({ where: { id: { in: ids.campaigns } } })
  })
  await prisma.activityLog.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.webhookEvent.deleteMany({ where: { stripeEventId: { in: ids.eventos } } })
  await prisma.avisoDelPlan.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.notification.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.moneyAnomaly.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.cobroAlVencer.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.contratoLocal.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.staffVenue.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.venue.deleteMany({ where: { id: { in: ids.venues } } })
  await prisma.organization.deleteMany({ where: { id: { in: ids.orgs } } })
  await prisma.staff.deleteMany({ where: { id: { in: ids.staff } } })
  await prisma.planOfferVersion.deleteMany({ where: { id: { in: ids.versiones } } })
  await prisma.$disconnect()
})

async function negocio() {
  const id = unico('neg')
  const org = await prisma.organization.create({ data: { name: `Org ${id}`, email: `${id}@example.test`, phone: '5550000000' } })
  const venue = await prisma.venue.create({ data: { organizationId: org.id, name: `Negocio ${id}`, slug: id } })
  ids.orgs.push(org.id)
  ids.venues.push(venue.id)
  return venue.id
}

/** Una dueña y tres meseros activos; devuelve sus StaffVenue. */
async function equipo(venueId: string) {
  const filas: Record<string, string> = {}
  for (const [nombre, role] of [
    ['owner', 'OWNER'],
    ['ana', 'WAITER'],
    ['beto', 'WAITER'],
    ['carlos', 'WAITER'],
  ] as const) {
    const s = await prisma.staff.create({ data: { email: `${unico(nombre)}@example.test`, firstName: nombre, lastName: 'E3' } })
    ids.staff.push(s.id)
    filas[nombre] = (await prisma.staffVenue.create({ data: { venueId, staffId: s.id, role } })).id
  }
  return filas
}

const local = (venueId: string, ofertaNumero: number, o: Partial<NuevoContratoLocal>): NuevoContratoLocal => ({
  venueId,
  tipo: 'PRUEBA',
  planId: 'PRO',
  ofertaNumero,
  featureCodes: [...REPARTO_V1.PRO],
  seatCap: null,
  startsAt: new Date(Date.now() - 60_000),
  endsAt: new Date(Date.now() + 20 * DIA),
  ...o,
})
const darLocal = (c: NuevoContratoLocal) =>
  prisma.$transaction(async tx => {
    const contrato = await crearContratoLocal(tx, c)
    await sincronizarTierDelNegocio(tx, c.venueId, new Date(), { conContratoNuevo: true })
    return contrato
  })

const apunte = (venueId: string, o: { estado: string; planId: string; publicationId: string }) =>
  prisma.cobroAlVencer.create({
    data: {
      venueId,
      estado: o.estado,
      planId: o.planId,
      publicationId: o.publicationId,
      intervalo: 'MONTHLY',
      importeCents: 57884,
      stripePaymentMethodId: 'pm_test',
      tarjetaMarca: 'visa',
      tarjetaUltimos4: '4242',
      setupIntentId: unico('seti'),
      revisionDeTarjeta: 0,
    },
  })

/**
 * Una compra ACEPTADA de BASICO_2 (`PLAN:BASICO_2`, o anual) con su versión de la oferta, y su suscripción y primera factura en el
 * Stripe simulado (pagada o no). Periodo [inicio, fin) en segundos.
 */
async function compraDeBasico(
  venueId: string,
  o: {
    anual?: boolean
    inicio?: number
    fin?: number
    pagada?: boolean
    cobroAlVencerId?: string
    keep?: string[]
    /** Ola r8 (B): las funciones del plan (un plan que sólo sube el tope de usuarios no trae ninguna). */
    funciones?: string[]
    /** Ola r10 (C): el tope de usuarios del plan (3 por omisión) y las suscripciones que la compra reemplaza. */
    usuarios?: number
    replaces?: string[]
    /** Ola r13 (A): una compra híbrida CLÁSICA (funciones sueltas, sin plan): su contrato no trae `planId`. */
    clasica?: boolean
    centavos?: number
  } = {},
) {
  const funciones = o.funciones ?? BASICO
  const key = unico('hy').replace(/-/g, '')
  const ahora = Math.floor(Date.now() / 1000)
  const inicio = o.inicio ?? ahora
  const fin = o.fin ?? inicio + (o.anual ? 365 : 30) * 86400
  const centavos = o.centavos ?? (o.anual ? 578840 : 57884)
  const terms = {
    currency: 'MXN',
    interval: o.anual ? 'YEARLY' : 'MONTHLY',
    price: centavos / 100,
    taxIncluded: true,
    promotionCycles: null,
    renewal: { kind: 'SAME_PRICE' },
  }
  const definition = o.clasica
    ? { schemaVersion: 1, kind: 'FEATURES', featureCodes: funciones, terms }
    : { schemaVersion: 1, kind: 'PLAN', planId: 'BASICO_2', usuarios: o.usuarios ?? 3, terms }
  const campaign = await prisma.hybridCampaign.create({
    data: {
      code: key,
      slug: key,
      name: key,
      draftDefinition: definition,
      startsAt: new Date(Date.now() - 90 * DIA),
      endsAt: new Date(Date.now() + 90 * DIA),
      capacity: 5,
      audience: 'ALL',
      createdById: quien,
    },
  })
  ids.campaigns.push(campaign.id)
  const publication = await prisma.hybridOfferPublication.create({
    data: {
      campaignId: campaign.id,
      version: 1,
      name: key,
      definition,
      definitionHash: 'e'.repeat(64),
      includedFeatureCodes: funciones,
      createdById: quien,
      stripePriceId: `price_${key}`,
      stripeProductId: `prod_${key}`,
    },
  })
  ids.publications.push(publication.id)
  const numero = BASE + n
  const version = await prisma.planOfferVersion.create({
    data: {
      status: 'SUPERSEDED',
      number: numero,
      definition: definicionV2DePrueba() as object,
      createdById: 'e3-test',
      hybridPublicationIds: { [o.anual ? 'BASICO_2:YEARLY' : 'BASICO_2']: publication.id },
    },
  })
  ids.versiones.push(version.id)
  const line = {
    publicationId: publication.id,
    name: key,
    definitionHash: 'e'.repeat(64),
    planTier: null,
    ...(o.clasica ? { kind: 'FEATURES' } : { kind: 'PLAN', planId: 'BASICO_2' }),
    interval: terms.interval,
    featureCodes: funciones,
    terms,
  }
  const pesos = (centavos / 100).toFixed(2)
  const purchase = await prisma.hybridPurchase.create({
    data: {
      venueId,
      quotedById: quien,
      quote: {
        schemaVersion: 1,
        lines: [line],
        featureCodes: funciones,
        total: pesos,
        credit: '0.00',
        dueNow: pesos,
        sources: [],
        replaces: o.replaces ?? [],
        effectiveAt: ahora,
        ...(o.keep ? { input: { keepStaffVenueIds: o.keep } } : {}),
      },
      quoteHash: key,
      quoteExpiresAt: new Date(Date.now() + DIA),
      status: 'ACCEPTED',
      acceptedAt: new Date(),
      stripeCustomerId: `cus_${key}`,
      ...(o.cobroAlVencerId ? { cobroAlVencerId: o.cobroAlVencerId } : {}),
    },
  })
  ids.purchases.push(purchase.id)
  const pagada = o.pagada ?? true
  const invoice = {
    id: `in_${key}`,
    customer: `cus_${key}`,
    parent: { subscription_details: { subscription: `sub_${key}` } },
    status: pagada ? 'paid' : 'open',
    currency: 'mxn',
    total: centavos,
    amount_due: centavos,
    amount_remaining: pagada ? 0 : centavos,
    starting_balance: 0,
    ending_balance: 0,
    post_payment_credit_notes_amount: 0,
    hosted_invoice_url: 'https://invoice.stripe.com/i/test',
    lines: {
      has_more: false,
      data: [
        {
          id: `il_${key}`,
          amount: centavos,
          quantity: 1,
          pricing: { price_details: { price: `price_${key}` } },
          parent: { subscription_item_details: { subscription_item: `si_${key}`, proration: false } },
          period: { start: inicio, end: fin },
        },
      ],
    },
  }
  const sub = {
    id: `sub_${key}`,
    customer: `cus_${key}`,
    status: pagada ? 'active' : 'incomplete',
    metadata: { kind: 'HYBRID_PURCHASE', hybridPurchaseId: purchase.id, venueId, quoteHash: key },
    schedule: null,
    items: {
      has_more: false,
      data: [{ id: `si_${key}`, price: { id: `price_${key}` }, quantity: 1, current_period_start: inicio, current_period_end: fin }],
    },
    latest_invoice: invoice,
  }
  subscriptions.set(sub.id, sub)
  invoices.set(invoice.id, invoice)
  payments.set(invoice.id, [
    {
      status: 'paid',
      currency: 'mxn',
      amount_paid: centavos,
      payment: {
        type: 'charge',
        charge: { id: `ch_${key}`, amount: centavos, amount_refunded: 0, currency: 'mxn', paid: true, disputed: false },
      },
    },
  ])
  mockSiguiente = sub.id
  return { purchaseId: purchase.id, publicationId: publication.id, numero, invoiceId: invoice.id, sub, fin }
}

/** El contrato que deja el aprovisionador real. */
async function aprovisionar(venueId: string, purchaseId: string) {
  await provisionHybridPurchase(venueId, purchaseId)
  return prisma.hybridContract.findFirstOrThrow({ where: { purchaseId, venueId } })
}
const concesiones = (contractId: string) =>
  prisma.capabilityGrant.findMany({ where: { contractId }, orderBy: { featureCode: 'asc' }, take: 10 })
const venue = (id: string) =>
  prisma.venue.findUniqueOrThrow({ where: { id }, select: { planTier: true, conContratosNuevos: true, revisionDeTarjeta: true } })

describe('E3 · la entrega de BASICO_2', () => {
  it('mensual, desde una prueba de Pro: contrato con planId/oferta/tope, concesiones hasta el fin + 3 d, la prueba termina, el apunte de otro plan queda REEMPLAZADO, sube la revisión, planTier GRATIS, recorta con «quién se queda»; el webhook repetido no entrega dos veces', async () => {
    const venueId = await negocio()
    const team = await equipo(venueId)
    const c = await compraDeBasico(venueId, { keep: [team.ana, team.beto] })
    const prueba = await darLocal(local(venueId, c.numero, { tipo: 'PRUEBA', planId: 'PRO' }))
    const otro = await apunte(venueId, { estado: 'PENDIENTE', planId: 'PRO', publicationId: 'pub_de_otro_plan' })
    expect((await venue(venueId)).planTier).toBe('PRO')
    const revisionAntes = (await venue(venueId)).revisionDeTarjeta

    const contrato = await aprovisionar(venueId, c.purchaseId)
    expect(contrato).toMatchObject({ planId: 'BASICO_2', ofertaNumero: c.numero, seatCap: 3, planTier: null })

    await expect(reconcileHybridInvoice(venueId, c.purchaseId, c.invoiceId)).resolves.toMatchObject({ status: 'ACTIVE' })
    const grants = await concesiones(contrato.id)
    expect(grants.map(g => g.featureCode)).toEqual(BASICO)
    for (const g of grants) expect(g.endsAt).toEqual(new Date(c.fin * 1000 + 3 * DIA))
    expect((await prisma.contratoLocal.findUniqueOrThrow({ where: { id: prueba.id } })).endedAt).not.toBeNull()
    expect(await prisma.cobroAlVencer.findUniqueOrThrow({ where: { id: otro.id } })).toMatchObject({
      estado: 'REEMPLAZADO',
      revision: 2,
    })
    const despues = await venue(venueId)
    expect(despues.planTier).toBe('GRATIS')
    expect(despues.revisionDeTarjeta).toBe(revisionAntes + 1)
    const activos = await prisma.staffVenue.findMany({ where: { venueId, active: true }, select: { id: true }, take: 10 })
    expect(activos.map(a => a.id).sort()).toEqual([team.owner, team.ana, team.beto].sort())
    expect(await prisma.hybridPurchase.findUniqueOrThrow({ where: { id: c.purchaseId } })).toMatchObject({ status: 'COMPLETED' })

    // El mismo webhook otra vez: nada nuevo.
    await expect(reconcileHybridInvoice(venueId, c.purchaseId, c.invoiceId)).resolves.toMatchObject({ status: 'ACTIVE' })
    expect(await concesiones(contrato.id)).toHaveLength(2)
    expect((await venue(venueId)).revisionDeTarjeta).toBe(revisionAntes + 1)
    expect(await prisma.activityLog.count({ where: { venueId, action: 'PLAN_V2_ENTREGADO' } })).toBe(1)
  })

  it('anual, desde su apunte: pasa el trigger con el fin + 3 d y el apunte de esta compra queda HECHO', async () => {
    const venueId = await negocio()
    // El apunte que lanzó esta compra (E12, con su id).
    const suyo = await apunte(venueId, { estado: 'COBRANDO', planId: 'BASICO_2', publicationId: 'pub_que_vio' })
    const precompra = await compraDeBasico(venueId, { anual: true, cobroAlVencerId: suyo.id })
    const contrato = await aprovisionar(venueId, precompra.purchaseId)
    expect(contrato).toMatchObject({ planId: 'BASICO_2', ofertaNumero: precompra.numero, seatCap: 3 })
    await expect(reconcileHybridInvoice(venueId, precompra.purchaseId, precompra.invoiceId)).resolves.toMatchObject({
      status: 'ACTIVE',
    })
    for (const g of await concesiones(contrato.id)) expect(g.endsAt).toEqual(new Date(precompra.fin * 1000 + 3 * DIA))
    expect(await prisma.cobroAlVencer.findUniqueOrThrow({ where: { id: suyo.id } })).toMatchObject({ estado: 'HECHO', revision: 2 })
  })

  it('E6 ⚠️1 (R35): «Pagar ahora» paga la factura abierta tras el rechazo del banco: el apunte en FALLO de esta compra queda HECHO', async () => {
    const venueId = await negocio()
    const suyo = await apunte(venueId, { estado: 'FALLO', planId: 'BASICO_2', publicationId: 'pub_que_vio' })
    const precompra = await compraDeBasico(venueId, { cobroAlVencerId: suyo.id })
    await aprovisionar(venueId, precompra.purchaseId)
    await expect(reconcileHybridInvoice(venueId, precompra.purchaseId, precompra.invoiceId)).resolves.toMatchObject({
      status: 'ACTIVE',
    })
    expect(await prisma.cobroAlVencer.findUniqueOrThrow({ where: { id: suyo.id } })).toMatchObject({ estado: 'HECHO', revision: 2 })
  })

  it('Stripe cancela en el día 2 de los 3: el contrato no termina y el acceso sigue hasta el fin de la gracia', async () => {
    const venueId = await negocio()
    const ahora = Math.floor(Date.now() / 1000)
    const c = await compraDeBasico(venueId, { inicio: ahora - 32 * 86400, fin: ahora - 2 * 86400 })
    const contrato = await aprovisionar(venueId, c.purchaseId)
    await reconcileHybridInvoice(venueId, c.purchaseId, c.invoiceId)

    // La renovación no se cobró y la cobranza de Stripe canceló la suscripción.
    const renovacion = { ...invoices.get(c.invoiceId), id: `${c.invoiceId}_r`, status: 'open', amount_remaining: 57884 }
    invoices.set(renovacion.id, renovacion)
    Object.assign(c.sub, { status: 'canceled', latest_invoice: renovacion })
    // Sus concesiones siguen hasta el fin de la gracia: la respuesta lo dice (no ENDED).
    await expect(reconcileHybridInvoice(venueId, c.purchaseId, renovacion.id)).resolves.toEqual({
      status: 'GRACE_PERIOD',
      accessUntil: new Date(c.fin * 1000 + 3 * DIA).toISOString(),
    })

    expect((await prisma.hybridContract.findUniqueOrThrow({ where: { id: contrato.id } })).endedAt).toBeNull()
    const vivas = await prisma.capabilityGrant.count({
      where: { contractId: contrato.id, revokedAt: null, startsAt: { lte: new Date() }, endsAt: { gt: new Date() } },
    })
    expect(vivas).toBe(2)
  })

  // Ola r8 (B, Codex b1e r6 #2): un plan v2 que sólo sube el tope de usuarios (sin funciones: sin concesiones). Su renovación se rechaza,
  // la cobranza de Stripe la cancela en sus 3 días y el aviso `invoice.payment_failed` se pierde. El conciliador completo (el lote) decide
  // la gracia con sus periodos pagados (el lector común) y recupera el aviso del rechazo. Ola r9 (B): con el interruptor apagado, igual
  // (hay contrato v2).
  it('(ola r8, B) plan sin funciones, renovación rechazada y cancelada con el aviso perdido: el conciliador completo recupera el aviso', async () => {
    const venueId = await negocio()
    const ahora = Math.floor(Date.now() / 1000)
    const c = await compraDeBasico(venueId, { inicio: ahora - 32 * 86400, fin: ahora - 2 * 86400, funciones: [] })
    const contrato = await aprovisionar(venueId, c.purchaseId)
    await reconcileHybridInvoice(venueId, c.purchaseId, c.invoiceId)
    expect(await concesiones(contrato.id)).toEqual([])
    const base = invoices.get(c.invoiceId)
    const renovacion = {
      ...base,
      id: `${c.invoiceId}_r`,
      status: 'uncollectible',
      amount_remaining: 57884,
      billing_reason: 'subscription_cycle',
      attempted: true,
      attempt_count: 4,
      lines: { has_more: false, data: [{ ...base.lines.data[0], period: { start: c.fin, end: c.fin + 30 * 86400 } }] },
    }
    invoices.set(renovacion.id, renovacion)
    Object.assign(c.sub, { status: 'canceled', latest_invoice: renovacion })
    await prisma.hybridPurchase.updateMany({
      where: { id: { in: ids.purchases.filter(id => id !== c.purchaseId) } },
      data: { nextAttemptAt: new Date(Date.now() + DIA) },
    })
    const vencer = () =>
      prisma.hybridPurchase.update({ where: { id: c.purchaseId }, data: { nextAttemptAt: new Date('2000-01-01T00:00:00Z') } })
    const aviso = jest.spyOn(avisosDelPlan, 'avisarRenovacionFallida').mockResolvedValue(true)
    try {
      await expect(reconcileHybridInvoice(venueId, c.purchaseId, renovacion.id)).resolves.toEqual({
        status: 'GRACE_PERIOD',
        accessUntil: new Date(c.fin * 1000 + 3 * DIA).toISOString(),
      })
      await vencer()
      await reconcileHybridBatch()
      expect(aviso).toHaveBeenCalledTimes(1)
      expect(aviso).toHaveBeenCalledWith(c.sub.id, expect.any(Date), new Date(c.fin * 1000))
      // El contrato no termina: lo corta el barrido al fin de la gracia.
      expect((await prisma.hybridContract.findUniqueOrThrow({ where: { id: contrato.id } })).endedAt).toBeNull()
    } finally {
      aviso.mockRestore()
      mockListos = false
    }
  })

  it('E9: tras «Quitar tarjeta» en los 3 días, el aviso de la suscripción borrada no termina el plan: sigue hasta el fin de la gracia', async () => {
    const venueId = await negocio()
    const ahora = Math.floor(Date.now() / 1000)
    const c = await compraDeBasico(venueId, { inicio: ahora - 32 * 86400, fin: ahora - 2 * 86400 })
    const contrato = await aprovisionar(venueId, c.purchaseId)
    await reconcileHybridInvoice(venueId, c.purchaseId, c.invoiceId)

    // Lo que deja «Quitar tarjeta» en la gracia: la renovación anulada y la suscripción cancelada (`cerrarLaSuscripcion`).
    const renovacion = { ...invoices.get(c.invoiceId), id: `${c.invoiceId}_r`, status: 'void', amount_remaining: 0 }
    invoices.set(renovacion.id, renovacion)
    Object.assign(c.sub, { status: 'canceled', latest_invoice: renovacion })
    const evento = { id: unico('evt'), type: 'customer.subscription.deleted', data: { object: c.sub } }
    await expect(handleHybridStripeEvent(evento as never)).resolves.toBe(true)
    // Repetido (Stripe reintenta) tampoco.
    await expect(handleHybridStripeEvent(evento as never)).resolves.toBe(true)

    expect((await prisma.hybridContract.findUniqueOrThrow({ where: { id: contrato.id } })).endedAt).toBeNull()
    const finDeLaGracia = new Date(c.fin * 1000 + 3 * DIA)
    const vivas = await prisma.capabilityGrant.findMany({
      where: { contractId: contrato.id, revokedAt: null, startsAt: { lte: new Date() }, endsAt: { gt: new Date() } },
      select: { endsAt: true },
      take: 10,
    })
    expect(vivas).toHaveLength(2)
    expect(vivas.every(g => g.endsAt.getTime() === finDeLaGracia.getTime())).toBe(true)
    expect(await prisma.activityLog.count({ where: { venueId, action: 'HYBRID_ACCESS_ENDED' } })).toBe(0)
  })

  it('P5: la función pagada aparte que su lista congelada trae abre su conflicto al entregar el plan (con la factura pendiente, no)', async () => {
    const venueId = await negocio()
    const c = await compraDeBasico(venueId)
    const contrato = await aprovisionar(venueId, c.purchaseId)
    const aparte = `sub_aparte_${venueId}`
    const detalle = { customerId: 'cus_p5', status: 'active', terminaEn: null }
    const deStripe = jest.spyOn(inventario, 'inventarioDeObligaciones').mockResolvedValue({
      vivas: [
        {
          subscriptionId: contrato.stripeSubscriptionId,
          proyecciones: [{ tipo: 'PLAN', tier: null, planId: 'BASICO_2', featureCodes: contrato.featureCodes }],
        },
        { subscriptionId: aparte, proyecciones: [{ tipo: 'PAQUETE', featureCodes: ['CFDI', 'RESERVATIONS'] }] },
      ],
      detalle: { [contrato.stripeSubscriptionId]: detalle, [aparte]: detalle },
    } as never)
    const conflicto = () => prisma.billingObligationConflict.findUnique({ where: { subscriptionId: aparte } })
    try {
      await expect(detectarPagadaAparte(venueId)).resolves.toEqual([])
      expect(deStripe).not.toHaveBeenCalled()

      await expect(reconcileHybridInvoice(venueId, c.purchaseId, c.invoiceId)).resolves.toMatchObject({ status: 'ACTIVE' })
      // Lo revisa la propia entrega, en segundo plano: se espera su fila. CFDI no está en la lista, y sería el primero en orden.
      for (let i = 0; i < 50 && !(await conflicto()); i++) await new Promise(listo => setTimeout(listo, 100))
      expect(await conflicto()).toMatchObject({
        venueId,
        status: 'PENDING',
        kind: 'DUPLICATE_FEATURE',
        featureCode: 'RESERVATIONS',
        conflictsWith: [contrato.stripeSubscriptionId],
      })
    } finally {
      deStripe.mockRestore()
      await prisma.billingObligationConflict.deleteMany({ where: { venueId } })
    }
  })

  it('R21: factura pagada de una suscripción que Stripe ya canceló: se entrega', async () => {
    const venueId = await negocio()
    const c = await compraDeBasico(venueId)
    expect((await venue(venueId)).conContratosNuevos).toBe(false)
    const contrato = await aprovisionar(venueId, c.purchaseId)
    // Lo marca quien crea el contrato v2, en su misma transacción.
    expect((await venue(venueId)).conContratosNuevos).toBe(true)
    c.sub.status = 'canceled'
    await expect(reconcileHybridInvoice(venueId, c.purchaseId, c.invoiceId)).resolves.toMatchObject({ status: 'ACTIVE' })
    expect(await concesiones(contrato.id)).toHaveLength(2)
    expect((await prisma.hybridContract.findUniqueOrThrow({ where: { id: contrato.id } })).endedAt).toBeNull()
    expect(await prisma.hybridPurchase.findUniqueOrThrow({ where: { id: c.purchaseId } })).toMatchObject({ status: 'COMPLETED' })
    // Ola r9 (B): con el interruptor apagado también queda anotada (es un contrato v2).
    expect(await prisma.hybridBillingOperation.count({ where: { purchaseId: c.purchaseId, step: 'CANCEL_AT_CUT' } })).toBe(1)
  })

  it('(ola r6, B) R21 con planes libres: la entrega anota que Stripe ya la canceló (su CANCEL_AT_CUT observado), sin llamar a cancelar', async () => {
    mockListos = true
    try {
      const venueId = await negocio()
      const c = await compraDeBasico(venueId)
      await aprovisionar(venueId, c.purchaseId)
      c.sub.status = 'canceled'
      await expect(reconcileHybridInvoice(venueId, c.purchaseId, c.invoiceId)).resolves.toMatchObject({ status: 'ACTIVE' })
      expect(
        await prisma.hybridBillingOperation.findMany({
          where: { purchaseId: c.purchaseId, step: 'CANCEL_AT_CUT' },
          select: { status: true, providerId: true },
          take: 2,
        }),
      ).toEqual([{ status: 'OBSERVED', providerId: c.sub.id }])
      // Repetida (otro aviso de Stripe), la misma fila.
      await reconcileHybridInvoice(venueId, c.purchaseId, c.invoiceId)
      expect(await prisma.hybridBillingOperation.count({ where: { purchaseId: c.purchaseId, step: 'CANCEL_AT_CUT' } })).toBe(1)
    } finally {
      mockListos = false
    }
  })

  it('(ola r7, A) R21: la marca nace en la transacción de la entrega; si lo que sigue falla, el periodo no queda sin ella', async () => {
    mockListos = true
    // Lo que se escribía DESPUÉS de guardar la entrega (fuera de su transacción) se cae justo ahí.
    const real = prisma.hybridBillingOperation.upsert.bind(prisma.hybridBillingOperation)
    const caida = jest
      .spyOn(prisma.hybridBillingOperation, 'upsert')
      .mockImplementation(((args: any) =>
        args?.where?.purchaseId_step?.step === 'CANCEL_AT_CUT' ? Promise.reject(new Error('caída')) : real(args)) as any)
    try {
      const venueId = await negocio()
      const c = await compraDeBasico(venueId)
      await aprovisionar(venueId, c.purchaseId)
      c.sub.status = 'canceled'
      await expect(reconcileHybridInvoice(venueId, c.purchaseId, c.invoiceId)).resolves.toMatchObject({ status: 'ACTIVE' })
      expect(await prisma.hybridPaymentPeriod.count({ where: { stripeInvoiceId: c.invoiceId } })).toBe(1)
      expect(
        await prisma.hybridBillingOperation.findMany({
          where: { purchaseId: c.purchaseId, step: 'CANCEL_AT_CUT' },
          select: { status: true, providerId: true },
          take: 2,
        }),
      ).toEqual([{ status: 'OBSERVED', providerId: c.sub.id }])
    } finally {
      caida.mockRestore()
      mockListos = false
    }
  })

  it('(ola r6, B) REGRESIÓN: una suscripción viva no se anota como cancelada', async () => {
    mockListos = true
    try {
      const venueId = await negocio()
      const c = await compraDeBasico(venueId)
      await aprovisionar(venueId, c.purchaseId)
      await expect(reconcileHybridInvoice(venueId, c.purchaseId, c.invoiceId)).resolves.toMatchObject({ status: 'ACTIVE' })
      expect(await prisma.hybridBillingOperation.count({ where: { purchaseId: c.purchaseId, step: 'CANCEL_AT_CUT' } })).toBe(0)
    } finally {
      mockListos = false
    }
  })

  it('el contrato v2 cuya suscripción Stripe ya canceló (en sus 3 días) termina al entregar: el plan pagado manda desde ya', async () => {
    const venueId = await negocio()
    const c = await compraDeBasico(venueId)
    // Un Pro v2 anterior, entregado y vigente, cuya suscripción la cobranza de Stripe ya canceló.
    const key = unico('viejo').replace(/-/g, '')
    const vieja = await prisma.hybridPurchase.create({
      data: {
        venueId,
        quotedById: quien,
        quote: { schemaVersion: 1, featureCodes: [] },
        quoteHash: key,
        quoteExpiresAt: new Date(Date.now() + DIA),
        status: 'COMPLETED',
        stripeSubscriptionId: `sub_${key}`,
      },
    })
    ids.purchases.push(vieja.id)
    subscriptions.set(`sub_${key}`, { id: `sub_${key}`, status: 'canceled' })
    const pro = await prisma.hybridContract.create({
      data: {
        venueId,
        purchaseId: vieja.id,
        publicationId: c.publicationId,
        stripeSubscriptionId: `sub_${key}`,
        stripeItemId: `si_${key}`,
        featureCodes: [...REPARTO_V1.PRO],
        planId: 'PRO',
        ofertaNumero: c.numero,
        startsAt: new Date(Date.now() - 10 * DIA),
        paidThrough: new Date(Date.now() + 20 * DIA),
      },
    })
    await prisma.hybridPaymentPeriod.create({
      data: {
        venueId,
        stripeSubscriptionId: `sub_${key}`,
        stripeInvoiceId: `in_${key}`,
        startsAt: new Date(Date.now() - 10 * DIA),
        endsAt: new Date(Date.now() + 20 * DIA),
        fundedAmount: '999.00',
        composition: [{ contractId: pro.id, itemId: `si_${key}`, featureCodes: [], amount: '999.00' }],
      },
    })
    await prisma.$transaction(tx => sincronizarTierDelNegocio(tx, venueId, new Date(), { conContratoNuevo: true }))
    expect((await venue(venueId)).planTier).toBe('PRO')

    await aprovisionar(venueId, c.purchaseId)
    await expect(reconcileHybridInvoice(venueId, c.purchaseId, c.invoiceId)).resolves.toMatchObject({ status: 'ACTIVE' })
    expect((await prisma.hybridContract.findUniqueOrThrow({ where: { id: pro.id } })).endedAt).not.toBeNull()
    expect((await venue(venueId)).planTier).toBe('GRATIS')
  })

  // Ola r8 (A, Codex b1e r6 #1): Stripe cobró la renovación del Básico con el aviso perdido, la cobranza ya canceló la suscripción y,
  // en esa ventana, otro plan terminó el contrato. La entrega de siempre ya no la entrega (el contrato terminó) y el conciliador, que
  // antes ya no elegía esa compra, abre su caso de dinero (la llave de la factura). Ola r9 (B): con el interruptor apagado, igual.
  it('(ola r8, A) la renovación cobrada con el aviso perdido de un contrato que otro plan terminó: el conciliador abre su caso de dinero', async () => {
    const venueId = await negocio()
    const ahora = Math.floor(Date.now() / 1000)
    const vieja = await compraDeBasico(venueId, { inicio: ahora - 30 * 86400, fin: ahora - 3600 })
    const contrato = await aprovisionar(venueId, vieja.purchaseId)
    await reconcileHybridInvoice(venueId, vieja.purchaseId, vieja.invoiceId)
    // Stripe cobra la renovación hace 2 h (su aviso se pierde) y la suscripción queda cancelada.
    const base = invoices.get(vieja.invoiceId)
    const renovacion = {
      ...base,
      id: `${vieja.invoiceId}_r`,
      status: 'paid',
      amount_paid: 57884,
      status_transitions: { paid_at: ahora - 7200 },
      lines: { has_more: false, data: [{ ...base.lines.data[0], period: { start: vieja.fin, end: vieja.fin + 30 * 86400 } }] },
    }
    invoices.set(renovacion.id, renovacion)
    Object.assign(vieja.sub, { status: 'canceled', latest_invoice: renovacion })
    // En esa ventana la DUEÑA compra otro plan: su entrega termina el contrato cuya suscripción ya canceló Stripe.
    const nueva = await compraDeBasico(venueId)
    await aprovisionar(venueId, nueva.purchaseId)
    await reconcileHybridInvoice(venueId, nueva.purchaseId, nueva.invoiceId)
    expect((await prisma.hybridContract.findUniqueOrThrow({ where: { id: contrato.id } })).endedAt).not.toBeNull()
    // El conciliador sólo con la compra vieja vencida (las demás de este archivo, después).
    await prisma.hybridPurchase.updateMany({
      where: { id: { in: ids.purchases.filter(id => id !== vieja.purchaseId) } },
      data: { nextAttemptAt: new Date(Date.now() + DIA) },
    })
    const vencer = () =>
      prisma.hybridPurchase.update({ where: { id: vieja.purchaseId }, data: { nextAttemptAt: new Date('2000-01-01T00:00:00Z') } })
    const casos = () =>
      prisma.moneyAnomaly.findMany({ where: { venueId }, select: { category: true, stripeEventId: true, amount: true }, take: 5 })

    // Ola r9 (B): con el interruptor apagado también (hay contrato v2).
    await vencer()
    await reconcileHybridBatch()
    expect(await casos()).toEqual([
      {
        category: 'PLAN_FACTURA_PAGADA_SIN_ENTREGAR',
        stripeEventId: `factura-pagada-sin-entregar:${renovacion.id}`,
        amount: new Prisma.Decimal('578.84'),
      },
    ])
    // La renovación no se entregó a un contrato terminado.
    expect(await prisma.hybridPaymentPeriod.count({ where: { stripeInvoiceId: renovacion.id } })).toBe(0)
    expect((await prisma.hybridPurchase.findUniqueOrThrow({ where: { id: vieja.purchaseId } })).lastIssue).toBe(
      'HYBRID_DELIVERY_UNVERIFIED',
    )
    // Otra vuelta: el mismo caso, ninguno de más.
    await vencer()
    await reconcileHybridBatch()
    expect(await casos()).toHaveLength(1)
  })

  // Ola r9 (A, Codex b1e r7 #1): Stripe cobra la renovación del Básico y su entrega coincide con otra compra que termina el contrato
  // (entre la lectura de la entrega y su transacción). La entrega guarda el periodo pagado y sale ENDED sin dar cobertura: en esa misma
  // transacción abre el caso de dinero de la factura (la llave y la categoría del detector), y uno solo aunque se repita.
  it('(ola r9, F) con el interruptor apagado, el periodo de un contrato v2 sellado por una devolución que falló vuelve a ser válido y restaura su acceso', async () => {
    const venueId = await negocio()
    const c = await compraDeBasico(venueId)
    const contrato = await aprovisionar(venueId, c.purchaseId)
    await expect(reconcileHybridInvoice(venueId, c.purchaseId, c.invoiceId)).resolves.toMatchObject({ status: 'ACTIVE' })
    const vivas = async () => (await concesiones(contrato.id)).filter(g => !g.revokedAt).map(g => g.featureCode)
    const sello = async () => (await prisma.hybridPaymentPeriod.findUniqueOrThrow({ where: { stripeInvoiceId: c.invoiceId } })).revertidoAt
    expect(await vivas()).toEqual(BASICO)
    // La devolución total revoca y sella el periodo.
    const cargo = payments.get(c.invoiceId)![0].payment.charge
    cargo.amount_refunded = cargo.amount
    await expect(reconcileHybridInvoice(venueId, c.purchaseId, c.invoiceId)).resolves.toMatchObject({ status: 'PAYMENT_REVERSED' })
    expect(await vivas()).toEqual([])
    expect(await sello()).toBeInstanceOf(Date)
    // La devolución falló: Stripe vuelve a ver el pago entero, sin disputa. El periodo es válido otra vez y la dueña recupera lo que pagó.
    cargo.amount_refunded = 0
    await expect(reconcileHybridInvoice(venueId, c.purchaseId, c.invoiceId)).resolves.toMatchObject({ status: 'ACTIVE' })
    expect(await sello()).toBeNull()
    expect(await vivas()).toEqual(BASICO)
  })

  it('(ola r9, A) la renovación cobrada que la entrega guarda sin cobertura (su contrato terminó en medio) abre su caso de dinero', async () => {
    const venueId = await negocio()
    const ahora = Math.floor(Date.now() / 1000)
    const c = await compraDeBasico(venueId, { inicio: ahora - 30 * 86400, fin: ahora - 3600 })
    const contrato = await aprovisionar(venueId, c.purchaseId)
    await reconcileHybridInvoice(venueId, c.purchaseId, c.invoiceId)
    const base = invoices.get(c.invoiceId)
    const renovacion = {
      ...base,
      id: `${c.invoiceId}_r`,
      amount_paid: 57884,
      lines: { has_more: false, data: [{ ...base.lines.data[0], period: { start: c.fin, end: c.fin + 30 * 86400 } }] },
    }
    invoices.set(renovacion.id, renovacion)
    const cobro = payments.get(c.invoiceId)![0]
    payments.set(renovacion.id, [
      { ...cobro, payment: { ...cobro.payment, charge: { ...cobro.payment.charge, id: `${cobro.payment.charge.id}_r` } } },
    ])
    c.sub.latest_invoice = renovacion
    // Entre la lectura de la entrega y su transacción, otra compra termina el contrato.
    const real = fundingGraph.hybridFundingReader
    const lector = jest.spyOn(fundingGraph, 'hybridFundingReader').mockImplementation(v => {
      const r = real(v)
      return {
        ...r,
        invoice: async (i: any) => {
          if (i.id === renovacion.id) await prisma.hybridContract.update({ where: { id: contrato.id }, data: { endedAt: new Date() } })
          return r.invoice(i)
        },
      }
    })
    try {
      await expect(reconcileHybridInvoice(venueId, c.purchaseId, renovacion.id)).resolves.toEqual({ status: 'ENDED' })
    } finally {
      lector.mockRestore()
    }
    expect(await prisma.hybridPaymentPeriod.count({ where: { stripeInvoiceId: renovacion.id } })).toBe(1)
    const casos = () =>
      prisma.moneyAnomaly.findMany({ where: { venueId }, select: { category: true, stripeEventId: true, amount: true }, take: 5 })
    expect(await casos()).toEqual([
      {
        category: 'PLAN_FACTURA_PAGADA_SIN_ENTREGAR',
        stripeEventId: `factura-pagada-sin-entregar:${renovacion.id}`,
        amount: new Prisma.Decimal('578.84'),
      },
    ])
    // Repetida (el periodo ya existe), el mismo caso; la factura inicial, entregada de verdad, no abre ninguno.
    await expect(reconcileHybridInvoice(venueId, c.purchaseId, renovacion.id)).resolves.toEqual({ status: 'ENDED' })
    await expect(reconcileHybridInvoice(venueId, c.purchaseId, c.invoiceId)).resolves.toEqual({ status: 'ENDED' })
    expect(await casos()).toHaveLength(1)
  })

  // Ola r8 (C, Codex coherencia r6 #1): el FOUNDER regala Premium (sin límite de usuarios) y la DUEÑA compra un Básico de 3 eligiendo
  // quién se queda. La entrega no recorta (manda la cortesía). Cuando la cortesía vence, el vigilante recorta al tope del Básico con la
  // elección de esa compra, una vez. Ola r9 (B): con el interruptor apagado o prendido (hay contrato v2).
  it('(ola r8, C) Básico comprado bajo una cortesía Premium con «quién se queda»: al vencer la cortesía se quedan los que eligió', async () => {
    const escenario = async () => {
      const venueId = await negocio()
      const team = await equipo(venueId)
      // La regla automática se quedaría con ana y beto (nadie ha entrado: el orden es el de alta); ella eligió a beto y carlos.
      const c = await compraDeBasico(venueId, { keep: [team.beto, team.carlos] })
      const cortesia = await darLocal(
        local(venueId, c.numero, {
          tipo: 'CORTESIA',
          planId: 'PREMIUM',
          featureCodes: [...REPARTO_V1.PREMIUM],
          startsAt: new Date(Date.now() - 40 * DIA),
        }),
      )
      await aprovisionar(venueId, c.purchaseId)
      await expect(reconcileHybridInvoice(venueId, c.purchaseId, c.invoiceId)).resolves.toMatchObject({ status: 'ACTIVE' })
      expect(await prisma.staffVenue.count({ where: { venueId, active: true } })).toBe(4)
      // La cortesía venció hace 10 días (su gracia y el día de espera del vigilante ya pasaron).
      const vencio = new Date(Date.now() - 10 * DIA)
      await prisma.contratoLocal.update({ where: { id: cortesia.id }, data: { endsAt: vencio } })
      await prisma.capabilityGrant.updateMany({ where: { localContractId: cortesia.id }, data: { endsAt: vencio } })
      return { venueId, team, c }
    }
    const activos = async (venueId: string) =>
      (await prisma.staffVenue.findMany({ where: { venueId, active: true }, select: { id: true }, take: 10 })).map(a => a.id).sort()
    const usada = (purchaseId: string) => prisma.hybridBillingOperation.count({ where: { purchaseId, step: 'SELECCION_USADA' } })

    for (const listos of [false, true]) {
      mockListos = listos
      try {
        const on = await escenario()
        expect(await vigilarNegocio(on.venueId)).toBe(true)
        expect(await activos(on.venueId)).toEqual([on.team.owner, on.team.beto, on.team.carlos].sort())
        expect(await usada(on.c.purchaseId)).toBe(1)
        // Una vez: la DUEÑA vuelve a activar a ana en lugar de carlos y la siguiente pasada no le vuelve a aplicar la elección vieja.
        await prisma.staffVenue.update({ where: { id: on.team.carlos }, data: { active: false } })
        await prisma.staffVenue.update({ where: { id: on.team.ana }, data: { active: true } })
        expect(await vigilarNegocio(on.venueId)).toBe(false)
        expect(await activos(on.venueId)).toEqual([on.team.owner, on.team.ana, on.team.beto].sort())
      } finally {
        mockListos = false
      }
    }
  })

  it('(ola r8, C) la entrega que recorta con «quién se queda» la deja usada (el recorte de después no la vuelve a aplicar)', async () => {
    mockListos = true
    try {
      const venueId = await negocio()
      const team = await equipo(venueId)
      const c = await compraDeBasico(venueId, { keep: [team.ana, team.beto] })
      // Desde una prueba de Pro (sin límite): la entrega baja el tope a 3 y recorta con la elección.
      await darLocal(local(venueId, c.numero, { tipo: 'PRUEBA', planId: 'PRO' }))
      await aprovisionar(venueId, c.purchaseId)
      await expect(reconcileHybridInvoice(venueId, c.purchaseId, c.invoiceId)).resolves.toMatchObject({ status: 'ACTIVE' })
      expect(await prisma.staffVenue.count({ where: { venueId, active: true } })).toBe(3)
      expect(await prisma.hybridBillingOperation.count({ where: { purchaseId: c.purchaseId, step: 'SELECCION_USADA' } })).toBe(1)
    } finally {
      mockListos = false
    }
  })

  // Ola r9 (C, Codex coherencia r7 #1): la DUEÑA está en una prueba Premium (sin límite), el FOUNDER le regaló una cortesía Pro de 5 y
  // ella compra un Básico de 3 eligiendo a 3. Al entregar termina la prueba y manda la cortesía (5): nadie sale y su elección sigue sin
  // usar. Al vencer la cortesía manda el Básico y el vigilante deja a los 3 que eligió. Con el interruptor apagado, igual (hay contrato v2).
  it('(ola r9, C) «quién se queda» se aplica cuando manda el contrato para el que se eligió, no el tope de otro', async () => {
    const venueId = await negocio()
    const team = await equipo(venueId)
    const dani = await prisma.staff.create({ data: { email: `${unico('dani')}@example.test`, firstName: 'dani', lastName: 'E3' } })
    ids.staff.push(dani.id)
    await prisma.staffVenue.create({ data: { venueId, staffId: dani.id, role: 'WAITER' } })
    const c = await compraDeBasico(venueId, { keep: [team.owner, team.beto, team.carlos] })
    const prueba = await darLocal(
      local(venueId, c.numero, {
        tipo: 'PRUEBA',
        planId: 'PREMIUM',
        featureCodes: [...REPARTO_V1.PREMIUM],
        startsAt: new Date(Date.now() - 40 * DIA),
      }),
    )
    const cortesia = await darLocal(local(venueId, c.numero, { tipo: 'CORTESIA', seatCap: 5, startsAt: new Date(Date.now() - 40 * DIA) }))
    const activos = () => prisma.staffVenue.count({ where: { venueId, active: true } })
    const usada = () => prisma.hybridBillingOperation.count({ where: { purchaseId: c.purchaseId, step: 'SELECCION_USADA' } })
    await aprovisionar(venueId, c.purchaseId)
    await expect(reconcileHybridInvoice(venueId, c.purchaseId, c.invoiceId)).resolves.toMatchObject({ status: 'ACTIVE' })
    expect(await activos()).toBe(5)
    expect(await usada()).toBe(0)
    // La cortesía venció hace 10 días, y la prueba terminó entonces (la espera del vigilante ya pasó).
    const vencio = new Date(Date.now() - 10 * DIA)
    for (const id of [cortesia.id, prueba.id]) {
      await prisma.contratoLocal.update({ where: { id }, data: { endsAt: vencio, ...(id === prueba.id ? { endedAt: vencio } : {}) } })
      await prisma.capabilityGrant.updateMany({ where: { localContractId: id }, data: { endsAt: vencio } })
    }
    expect(await vigilarNegocio(venueId)).toBe(true)
    const quedan = await prisma.staffVenue.findMany({ where: { venueId, active: true }, select: { id: true }, take: 10 })
    expect(quedan.map(q => q.id).sort()).toEqual([team.owner, team.beto, team.carlos].sort())
    expect(await usada()).toBe(1)
  })

  // Ola r9 (Minor 2 de la revisión r8): bajo el Básico con tarjeta, una elección explícita («quién se queda» que llega con la llamada)
  // gana a la de la compra y también la deja resuelta: un recorte de después sin elección no le aplica la vieja encima.
  it('(ola r9, C) una elección explícita bajo el plan con tarjeta deja usada la de su compra', async () => {
    const venueId = await negocio()
    const team = await equipo(venueId)
    const c = await compraDeBasico(venueId, { keep: [team.beto, team.carlos] })
    const cortesia = await darLocal(
      local(venueId, c.numero, {
        tipo: 'CORTESIA',
        planId: 'PREMIUM',
        featureCodes: [...REPARTO_V1.PREMIUM],
        startsAt: new Date(Date.now() - 40 * DIA),
      }),
    )
    await aprovisionar(venueId, c.purchaseId)
    await expect(reconcileHybridInvoice(venueId, c.purchaseId, c.invoiceId)).resolves.toMatchObject({ status: 'ACTIVE' })
    const vencio = new Date(Date.now() - 10 * DIA)
    await prisma.contratoLocal.update({ where: { id: cortesia.id }, data: { endsAt: vencio } })
    await prisma.capabilityGrant.updateMany({ where: { localContractId: cortesia.id }, data: { endsAt: vencio } })
    const activos = async () =>
      (await prisma.staffVenue.findMany({ where: { venueId, active: true }, select: { id: true }, take: 10 })).map(a => a.id).sort()

    expect(await executeSeatReconciliation(venueId, { keepStaffVenueIds: [team.ana, team.beto] })).toBe(1)
    expect(await activos()).toEqual([team.owner, team.ana, team.beto].sort())
    expect(await prisma.hybridBillingOperation.count({ where: { purchaseId: c.purchaseId, step: 'SELECCION_USADA' } })).toBe(1)
    // Entra alguien más (4 en un tope de 3): el recorte de después usa la regla de siempre, no la elección vieja (que apagaría a ana).
    const eva = await prisma.staff.create({ data: { email: `${unico('eva')}@example.test`, firstName: 'eva', lastName: 'E3' } })
    ids.staff.push(eva.id)
    await prisma.staffVenue.create({ data: { venueId, staffId: eva.id, role: 'WAITER' } })
    expect(await vigilarNegocio(venueId)).toBe(true)
    expect(await activos()).toEqual([team.owner, team.ana, team.beto].sort())
  })

  it('una CORTESIA de un plan mayor NO termina al entregar: sigue ganando por rango', async () => {
    const venueId = await negocio()
    const c = await compraDeBasico(venueId)
    const cortesia = await darLocal(
      local(venueId, c.numero, { tipo: 'CORTESIA', planId: 'PREMIUM', featureCodes: [...REPARTO_V1.PREMIUM] }),
    )
    await aprovisionar(venueId, c.purchaseId)
    await expect(reconcileHybridInvoice(venueId, c.purchaseId, c.invoiceId)).resolves.toMatchObject({ status: 'ACTIVE' })
    expect((await prisma.contratoLocal.findUniqueOrThrow({ where: { id: cortesia.id } })).endedAt).toBeNull()
    expect((await venue(venueId)).planTier).toBe('PREMIUM')
  })

  // El correo «No pudimos cobrar tu tarjeta» siempre abre «Tu plan» (B4 P5 T5: no decide si se puede pagar), con el interruptor apagado o
  // prendido. La renovación abierta (la suscripción sigue viva, su factura abierta) o cerrada (la cobranza de Stripe la canceló). El
  // conciliador es el de verdad: ninguna de las dos lo hace fallar. Y lo que acepta «Pagar ahora», que ella toca en «Tu plan».
  it.each([
    [false, 'abierta'],
    [false, 'cerrada'],
    [true, 'abierta'],
    [true, 'cerrada'],
  ])(
    'interruptor %s, renovación %s: el correo sale con «Ver mi plan»',
    async (prendido, renovacion) => {
      const venueId = await negocio()
      const ahora = Math.floor(Date.now() / 1000)
      const c = await compraDeBasico(venueId, { inicio: ahora - 32 * 86400, fin: ahora - 2 * 86400 })
      const versionId = ids.versiones[ids.versiones.length - 1]
      await aprovisionar(venueId, c.purchaseId)
      await reconcileHybridInvoice(venueId, c.purchaseId, c.invoiceId)
      const abierta = renovacion === 'abierta'
      const base = invoices.get(c.invoiceId)
      const factura = {
        ...base,
        id: `${c.invoiceId}_r`,
        status: abierta ? 'open' : 'uncollectible',
        amount_remaining: 57884,
        billing_reason: 'subscription_cycle',
        attempted: true,
        attempt_count: abierta ? 1 : 4,
        hosted_invoice_url: 'https://invoice.stripe.com/i/renovacion',
        lines: { has_more: false, data: [{ ...base.lines.data[0], period: { start: c.fin, end: c.fin + 30 * 86400 } }] },
      }
      invoices.set(factura.id, factura)
      payments.set(factura.id, [])
      Object.assign(c.sub, { status: abierta ? 'past_due' : 'canceled', latest_invoice: factura })
      await reconcileHybridInvoice(venueId, c.purchaseId, factura.id)
      // Ola r12 (A): el webhook sólo manda este aviso si la compra híbrida manejó la factura; la de un contrato v2 siempre la maneja.
      await expect(handleHybridStripeEvent({ type: 'invoice.payment_failed', data: { object: factura } } as never)).resolves.toBe(true)

      mockListos = prendido
      mockVigente = prendido ? { number: c.numero, versionId, definition: definicionV2DePrueba(), respaldo: false } : null
      const correo = jest.spyOn(emailService, 'sendAvisoDelPlanEmail').mockResolvedValue(true)
      try {
        expect(await avisosDelPlan.avisarRenovacionFallida(c.sub.id, new Date(), new Date(c.fin * 1000))).toBe(true)
        expect(correo).toHaveBeenCalledTimes(1)
        expect((correo.mock.calls[0][1] as { botones: unknown[] }).botones).toEqual([
          { label: 'Ver mi plan', url: expect.stringMatching(/\/subscriptions$/) },
        ])
        // «Pagar ahora», en «Tu plan»: la factura de la renovación, o el 409.
        const tocar = pagarAhora(venueId, quien, unico('llave'))
        if (abierta) await expect(tocar).resolves.toEqual({ tipo: 'FACTURA', url: factura.hosted_invoice_url })
        else await expect(tocar).rejects.toMatchObject({ code: 'SIN_COBRO_PENDIENTE' })
      } finally {
        correo.mockRestore()
        mockListos = false
        mockVigente = null
      }
    },
    60_000,
  )

  // Ola r10 (C): la DUEÑA tiene un plan de 5 usuarios, compra otro de 3 que lo reemplaza y elige quién se queda; el banco rechaza la
  // tarjeta y Stripe deja vencer la compra. Esa elección es de la compra que no se entregó: el plan de 5 sigue y nadie se apaga. (Una
  // compra entregada sí recorta con su elección: la primera prueba de este bloque.)
  it('(ola r10, C) una compra v2 que reemplazaba el plan y nunca se pagó no aplica su «quién se queda» al plan que sigue', async () => {
    const venueId = await negocio()
    const team = await equipo(venueId)
    const manda = await compraDeBasico(venueId, { usuarios: 5 })
    expect(await aprovisionar(venueId, manda.purchaseId)).toMatchObject({ seatCap: 5 })
    await expect(reconcileHybridInvoice(venueId, manda.purchaseId, manda.invoiceId)).resolves.toMatchObject({ status: 'ACTIVE' })
    const todos = [team.owner, team.ana, team.beto, team.carlos].sort()
    const activos = async () =>
      (await prisma.staffVenue.findMany({ where: { venueId, active: true }, select: { id: true }, take: 10 })).map(a => a.id).sort()
    expect(await activos()).toEqual(todos)

    const otra = await compraDeBasico(venueId, { pagada: false, keep: [team.owner, team.ana], replaces: [manda.sub.id] })
    await aprovisionar(venueId, otra.purchaseId)
    Object.assign(otra.sub, { status: 'incomplete_expired' })
    await expect(reconcileHybridInvoice(venueId, otra.purchaseId, otra.invoiceId)).resolves.toEqual({ status: 'ENDED' })

    expect(await activos()).toEqual(todos)
    expect(await prisma.staffVenue.count({ where: { venueId, deactivatedBySeatCap: true } })).toBe(0)
  }, 60_000)
})

/**
 * Ola r10 (A2, Codex b1e r8 #1) y B4 P6: UNA regla (`llaveDelCaso`) dice cuándo una factura pagada de un plan v2 no respalda un plan, y
 * cada evidencia es su propio caso de dinero: nunca se entregó (la llave de la factura, la misma del detector del barrido), acaba de perder
 * su plan, o lo había perdido y volvió dinero a Avoqado (la llave con la hora de esa escritura). Válida o devuelta entera, ninguno. Un
 * periodo revertido que vuelve a ser válido (la devolución falló, la disputa se ganó) sólo se restaura si su contrato sigue vivo y ningún
 * otro plan pagado manda; si no, se queda revertido y su dinero abre otro caso.
 */
describe('(ola r10, A2) la factura pagada sin cubrir: una sola regla', () => {
  const casos = (venueId: string) =>
    prisma.moneyAnomaly.findMany({ where: { venueId }, select: { category: true, stripeEventId: true, amount: true }, take: 5 })
  const casoDe = (invoiceId: string) => ({
    category: 'PLAN_FACTURA_PAGADA_SIN_ENTREGAR',
    stripeEventId: `factura-pagada-sin-entregar:${invoiceId}`,
    amount: new Prisma.Decimal('578.84'),
  })
  /** El de una evidencia nueva de una factura ya entregada: su llave lleva la hora de la última escritura de su periodo. */
  const casoConHora = async (invoiceId: string, monto = '578.84') => {
    const { updatedAt } = await prisma.hybridPaymentPeriod.findUniqueOrThrow({ where: { stripeInvoiceId: invoiceId } })
    return {
      ...casoDe(invoiceId),
      stripeEventId: `${casoDe(invoiceId).stripeEventId}:${updatedAt.toISOString()}`,
      amount: new Prisma.Decimal(monto),
    }
  }
  /** Stripe la cobró hace 2 h: pasa el margen del detector, que sólo abre el caso de una factura pagada hace más de 1 h. */
  const cobradaHaceDosHoras = (invoiceId: string) =>
    Object.assign(invoices.get(invoiceId), { amount_paid: 57884, status_transitions: { paid_at: Math.floor(Date.now() / 1000) - 7200 } })
  /** Un Básico pagado y entregado (con `clasica`, una compra de campaña). `entregar` es otro aviso de su misma factura. */
  async function basicoEntregado(venueId: string, o: { clasica?: boolean; inicio?: number; fin?: number } = {}) {
    const c = await compraDeBasico(venueId, o)
    cobradaHaceDosHoras(c.invoiceId)
    const contrato = await aprovisionar(venueId, c.purchaseId)
    expect((await venue(venueId)).conContratosNuevos).toBe(!o.clasica) // La marca la pone el aprovisionador, y sólo con un plan nuevo.
    const entregar = () => reconcileHybridInvoice(venueId, c.purchaseId, c.invoiceId)
    await expect(entregar()).resolves.toMatchObject({ status: 'ACTIVE' })
    const cargo = payments.get(c.invoiceId)![0].payment.charge
    const vivas = async () => (await concesiones(contrato.id)).filter(g => !g.revokedAt).map(g => g.featureCode)
    const sello = async () => (await prisma.hybridPaymentPeriod.findUniqueOrThrow({ where: { stripeInvoiceId: c.invoiceId } })).revertidoAt
    return { c, contrato, entregar, cargo, vivas, sello }
  }
  /** Un Básico entregado y luego devuelto entero: su periodo queda sellado y sin concesiones. */
  async function basicoDevuelto(venueId: string) {
    const basico = await basicoEntregado(venueId)
    basico.cargo.amount_refunded = basico.cargo.amount
    await expect(basico.entregar()).resolves.toMatchObject({ status: 'PAYMENT_REVERSED' })
    return basico
  }
  /** Lo que el lector del dinero (tiene sus propias pruebas) dice de una factura; sin nada aquí, lo que cobró el Stripe simulado. */
  const dinero = new Map<string, object>()
  const CREDITO_PERDIDO = { funded: '378.84', impaired: true, creditLoss: '200.00' }
  const EN_DISPUTA = { disputed: true }
  let lector: jest.SpyInstance
  beforeEach(() => {
    dinero.clear()
    const real = fundingGraph.hybridFundingReader
    lector = jest.spyOn(fundingGraph, 'hybridFundingReader').mockImplementation(v => {
      const r = real(v)
      return { ...r, invoice: async (i: any) => ({ ...(await r.invoice(i)), ...dinero.get(i.id) }) }
    })
  })
  afterEach(() => lector.mockRestore())

  it('camino 1: devolución → otro plan que lo reemplaza → la devolución falla: se queda revertido y abre UN caso', async () => {
    const venueId = await negocio()
    const { c, contrato, cargo, vivas, sello } = await basicoDevuelto(venueId)
    const otro = await compraDeBasico(venueId, { replaces: [c.sub.id] })
    await aprovisionar(venueId, otro.purchaseId)
    await expect(reconcileHybridInvoice(venueId, otro.purchaseId, otro.invoiceId)).resolves.toMatchObject({ status: 'ACTIVE' })
    Object.assign(c.sub, { status: 'canceled' })
    expect((await prisma.hybridContract.findUniqueOrThrow({ where: { id: contrato.id } })).endedAt).not.toBeNull()

    cargo.amount_refunded = 0
    await expect(reconcileHybridInvoice(venueId, c.purchaseId, c.invoiceId)).resolves.toEqual({ status: 'ENDED' })
    expect(await sello()).toBeInstanceOf(Date)
    expect(await vivas()).toEqual([])
    expect(await casos(venueId)).toEqual([await casoConHora(c.invoiceId)])
    // Otra vuelta (el conciliador la vuelve a visitar): el mismo caso, ninguno de más. Ni del detector: con periodo, ya la juzgó la entrega.
    await expect(reconcileHybridInvoice(venueId, c.purchaseId, c.invoiceId)).resolves.toEqual({ status: 'ENDED' })
    await abrirCasoDeCompraPagadaSinEntregar(venueId, c.purchaseId, 'PRUEBA')
    expect(await casos(venueId)).toHaveLength(1)
  }, 60_000)

  it('camino 2: devolución → otro plan pagado SIN reemplazarlo → la devolución falla: no se restaura (no hay doble cobertura) y abre UN caso', async () => {
    const venueId = await negocio()
    const { c, contrato, cargo, vivas, sello } = await basicoDevuelto(venueId)
    const otro = await compraDeBasico(venueId)
    const suyo = await aprovisionar(venueId, otro.purchaseId)
    await expect(reconcileHybridInvoice(venueId, otro.purchaseId, otro.invoiceId)).resolves.toMatchObject({ status: 'ACTIVE' })
    expect((await prisma.hybridContract.findUniqueOrThrow({ where: { id: contrato.id } })).endedAt).toBeNull()

    cargo.amount_refunded = 0
    await expect(reconcileHybridInvoice(venueId, c.purchaseId, c.invoiceId)).resolves.toMatchObject({ status: 'PAYMENT_REVERSED' })
    expect(await sello()).toBeInstanceOf(Date)
    expect(await vivas()).toEqual([])
    expect(await casos(venueId)).toEqual([await casoConHora(c.invoiceId)])
    // El otro plan sigue como estaba.
    expect((await concesiones(suyo.id)).filter(g => !g.revokedAt).map(g => g.featureCode)).toEqual(BASICO)
    await expect(reconcileHybridInvoice(venueId, c.purchaseId, c.invoiceId)).resolves.toMatchObject({ status: 'PAYMENT_REVERSED' })
    await abrirCasoDeCompraPagadaSinEntregar(venueId, c.purchaseId, 'PRUEBA')
    expect(await casos(venueId)).toHaveLength(1)
  }, 60_000)

  it('camino 3 (REGRESIÓN): cambio de plan normal, el Básico entregado y luego reemplazado: su factura está cubierta y no abre nada', async () => {
    const venueId = await negocio()
    const c = await compraDeBasico(venueId)
    cobradaHaceDosHoras(c.invoiceId)
    await aprovisionar(venueId, c.purchaseId)
    await expect(reconcileHybridInvoice(venueId, c.purchaseId, c.invoiceId)).resolves.toMatchObject({ status: 'ACTIVE' })
    const otro = await compraDeBasico(venueId, { replaces: [c.sub.id] })
    await aprovisionar(venueId, otro.purchaseId)
    await expect(reconcileHybridInvoice(venueId, otro.purchaseId, otro.invoiceId)).resolves.toMatchObject({ status: 'ACTIVE' })
    Object.assign(c.sub, { status: 'canceled' })

    await expect(reconcileHybridInvoice(venueId, c.purchaseId, c.invoiceId)).resolves.toEqual({ status: 'ENDED' })
    expect((await prisma.hybridPaymentPeriod.findUniqueOrThrow({ where: { stripeInvoiceId: c.invoiceId } })).revertidoAt).toBeNull()
    await abrirCasoDeCompraPagadaSinEntregar(venueId, c.purchaseId, 'PRUEBA')
    expect(await casos(venueId)).toEqual([])
  }, 60_000)

  it('(REGRESIÓN) una devolución confirmada no abre nada: ni la entrega tras el reemplazo ni el detector', async () => {
    const venueId = await negocio()
    const { c } = await basicoDevuelto(venueId)
    const otro = await compraDeBasico(venueId, { replaces: [c.sub.id] })
    await aprovisionar(venueId, otro.purchaseId)
    await expect(reconcileHybridInvoice(venueId, otro.purchaseId, otro.invoiceId)).resolves.toMatchObject({ status: 'ACTIVE' })
    Object.assign(c.sub, { status: 'canceled' })

    await expect(reconcileHybridInvoice(venueId, c.purchaseId, c.invoiceId)).resolves.toMatchObject({ status: 'PAYMENT_REVERSED' })
    await abrirCasoDeCompraPagadaSinEntregar(venueId, c.purchaseId, 'PRUEBA')
    expect(await casos(venueId)).toEqual([])
  }, 60_000)

  it('el detector usa la misma regla: la primera factura devuelta entera de una compra que nunca se entregó no abre caso', async () => {
    const venueId = await negocio()
    const c = await compraDeBasico(venueId)
    invoices.get(c.invoiceId).amount_paid = 57884
    await aprovisionar(venueId, c.purchaseId)
    const cargo = payments.get(c.invoiceId)![0].payment.charge
    cargo.amount_refunded = cargo.amount
    await expect(reconcileHybridInvoice(venueId, c.purchaseId, c.invoiceId)).resolves.toMatchObject({ status: 'PAYMENT_REVERSED' })
    await prisma.hybridPurchase.update({
      where: { id: c.purchaseId },
      data: { initialInvoiceId: c.invoiceId, paymentExpiresAt: new Date(Date.now() - 2 * DIA) },
    })
    await abrirCasoDeCompraPagadaSinEntregar(venueId, c.purchaseId, 'PRUEBA')
    expect(await casos(venueId)).toEqual([])

    // (B4 P6) Hasta aquí Stripe no la dejaba cancelar: cuando ya deja, la vuelta siguiente la cancela una vez y la termina, sin caso.
    const { subscriptions: enStripe } = jest.requireMock('@/services/stripe.service').stripe
    const cancel = jest.fn(async () => Object.assign(c.sub, { status: 'canceled' }))
    enStripe.cancel = cancel
    const vuelta = await reconcileHybridInvoice(venueId, c.purchaseId, c.invoiceId)
    delete enStripe.cancel
    expect(vuelta).toEqual({ status: 'CANCELLED' })
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(await casos(venueId)).toEqual([])
  }, 60_000)

  it('(B4 P6) pierde el crédito con que se pagó una parte: UN caso por lo que sigue pagado; el mismo aviso otra vez, ninguno más', async () => {
    const venueId = await negocio()
    const { c, contrato, entregar, vivas } = await basicoEntregado(venueId)
    dinero.set(c.invoiceId, CREDITO_PERDIDO)
    await expect(entregar()).resolves.toEqual({ status: 'PAYMENT_REVERSED', issue: 'HYBRID_TRANSFER_REVERSED' })
    expect(await vivas()).toEqual([])
    expect(await casos(venueId)).toEqual([await casoConHora(c.invoiceId, '378.84')])
    expect(await prisma.moneyAnomaly.findFirstOrThrow({ where: { venueId } })).toMatchObject({
      expectedState: { contrato: contrato.id, suscripcion: c.sub.id },
      observedState: { factura: c.invoiceId },
    })
    await expect(entregar()).resolves.toMatchObject({ status: 'PAYMENT_REVERSED' })
    expect(await casos(venueId)).toHaveLength(1)
  }, 60_000)

  it('(B4 P6) una disputa abre UN caso; perdida, ninguno más; ganada con el contrato vivo, el plan vuelve y sigue siendo uno', async () => {
    const venueId = await negocio()
    const { c, entregar, vivas, sello } = await basicoEntregado(venueId)
    dinero.set(c.invoiceId, EN_DISPUTA)
    await expect(entregar()).resolves.toMatchObject({ status: 'PAYMENT_REVERSED' })
    expect(await casos(venueId)).toEqual([await casoConHora(c.invoiceId)])
    // Perdida: Stripe la sigue dando por disputada (el dinero lo tiene el banco).
    await expect(entregar()).resolves.toMatchObject({ status: 'PAYMENT_REVERSED' })
    expect(await casos(venueId)).toHaveLength(1)

    dinero.delete(c.invoiceId)
    await expect(entregar()).resolves.toMatchObject({ status: 'ACTIVE' })
    expect(await sello()).toBeNull()
    expect(await vivas()).toEqual(BASICO)
    expect(await casos(venueId)).toHaveLength(1)
  }, 60_000)

  it('(B4 P6) la disputa se gana con el contrato ya terminado y su caso ya cerrado: OTRO caso, y el cerrado no se toca', async () => {
    const venueId = await negocio()
    const { c, contrato, entregar } = await basicoEntregado(venueId)
    dinero.set(c.invoiceId, EN_DISPUTA)
    await entregar()
    const { id } = await prisma.moneyAnomaly.findFirstOrThrow({ where: { venueId } })
    await closeMoneyCase({ id, tipo: 'EXPLICADO', texto: 'El banco tiene el dinero', montoVisto: '578.84', staffId: quien })
    const cerrado = await prisma.moneyAnomaly.findUniqueOrThrow({ where: { id } })
    expect(cerrado.resolvedAt).toBeInstanceOf(Date)

    await prisma.hybridContract.update({ where: { id: contrato.id }, data: { endedAt: new Date() } })
    Object.assign(c.sub, { status: 'canceled' })
    dinero.delete(c.invoiceId)
    await expect(entregar()).resolves.toEqual({ status: 'ENDED' })
    expect(await prisma.moneyAnomaly.findMany({ where: { venueId, resolvedAt: null }, take: 5 })).toEqual([
      expect.objectContaining(await casoConHora(c.invoiceId)),
    ])
    expect(await prisma.moneyAnomaly.findUniqueOrThrow({ where: { id } })).toEqual(cerrado)
    expect(await casos(venueId)).toHaveLength(2)
  }, 60_000)

  it('(B4 P6) pierde su plan, se recupera y lo vuelve a perder: dos casos con llaves distintas', async () => {
    const venueId = await negocio()
    const { c, entregar } = await basicoEntregado(venueId)
    dinero.set(c.invoiceId, EN_DISPUTA)
    await entregar()
    const primero = await casoConHora(c.invoiceId)
    dinero.delete(c.invoiceId)
    await expect(entregar()).resolves.toMatchObject({ status: 'ACTIVE' })
    dinero.set(c.invoiceId, CREDITO_PERDIDO)
    await entregar()
    const segundo = await casoConHora(c.invoiceId, '378.84')
    expect(segundo.stripeEventId).not.toBe(primero.stripeEventId)
    expect(await casos(venueId)).toEqual(expect.arrayContaining([primero, segundo]))
    expect(await casos(venueId)).toHaveLength(2)
  }, 60_000)

  it.each(['antes', 'después'])(
    '(B4 P6) en disputa desde antes de su primera entrega, con el detector %s de la entrega: UN caso, el de la factura',
    async cuando => {
      const venueId = await negocio()
      const c = await compraDeBasico(venueId)
      cobradaHaceDosHoras(c.invoiceId)
      await aprovisionar(venueId, c.purchaseId)
      await prisma.hybridPurchase.update({
        where: { id: c.purchaseId },
        data: { initialInvoiceId: c.invoiceId, paymentExpiresAt: new Date(Date.now() - 2 * DIA) },
      })
      dinero.set(c.invoiceId, EN_DISPUTA)
      if (cuando === 'antes') await abrirCasoDeCompraPagadaSinEntregar(venueId, c.purchaseId, 'PRUEBA')
      await expect(reconcileHybridInvoice(venueId, c.purchaseId, c.invoiceId)).resolves.toMatchObject({ status: 'PAYMENT_REVERSED' })
      if (cuando === 'después') await abrirCasoDeCompraPagadaSinEntregar(venueId, c.purchaseId, 'PRUEBA')
      expect(await casos(venueId)).toEqual([casoDe(c.invoiceId)])
    },
    60_000,
  )

  it.each([
    ['el crédito perdido', CREDITO_PERDIDO],
    ['una disputa', EN_DISPUTA],
  ])(
    '(B4 P6, REGRESIÓN) una compra de campaña con %s: ningún caso, como hoy',
    async (_caso, lectura) => {
      const venueId = await negocio()
      const { c, entregar } = await basicoEntregado(venueId, { clasica: true })
      dinero.set(c.invoiceId, lectura)
      await expect(entregar()).resolves.toMatchObject({ status: 'PAYMENT_REVERSED' })
      expect(await casos(venueId)).toEqual([])
    },
    60_000,
  )

  /** Stripe avisa que el banco no completó una devolución de esa factura. */
  const devolucionFallida = (invoiceId: string, amount: number) => {
    const object = {
      id: invoiceId.replace('in_', 're_'),
      amount,
      status: 'failed',
      payment_intent: null,
      charge: invoiceId.replace('in_', 'ch_'),
    }
    return { type: 'refund.failed', data: { object } } as any
  }

  it('(B4 P6) refund.failed con el contrato vivo: el plan vuelve y queda UN caso por la devolución; repetido, ninguno más', async () => {
    const venueId = await negocio()
    const { c, cargo, vivas, sello } = await basicoDevuelto(venueId)
    expect(await casos(venueId)).toEqual([])

    cargo.amount_refunded = 0
    const aviso = devolucionFallida(c.invoiceId, cargo.amount)
    await expect(handleHybridStripeEvent(aviso)).resolves.toBe(true)
    expect(await sello()).toBeNull()
    expect(await vivas()).toEqual(BASICO)
    const caso = { ...casoDe(c.invoiceId), stripeEventId: `devolucion-fallida:${aviso.data.object.id}` }
    expect(await casos(venueId)).toEqual([caso])
    await expect(handleHybridStripeEvent(aviso)).resolves.toBe(true)
    expect(await casos(venueId)).toEqual([caso])
  }, 60_000)

  it('(B4 P6) refund.failed con el contrato ya terminado: dos casos por los mismos pesos, a propósito (cada uno dice qué pasó)', async () => {
    const venueId = await negocio()
    const { c, contrato, cargo, vivas } = await basicoDevuelto(venueId)
    await prisma.hybridContract.update({ where: { id: contrato.id }, data: { endedAt: new Date() } })
    Object.assign(c.sub, { status: 'canceled' })
    cargo.amount_refunded = 0
    const aviso = devolucionFallida(c.invoiceId, cargo.amount)
    await expect(handleHybridStripeEvent(aviso)).resolves.toBe(true)
    expect(await vivas()).toEqual([])
    const deLaDevolucion = { ...casoDe(c.invoiceId), stripeEventId: `devolucion-fallida:${aviso.data.object.id}` }
    expect(await casos(venueId)).toEqual(expect.arrayContaining([deLaDevolucion, await casoConHora(c.invoiceId)]))
    await expect(handleHybridStripeEvent(aviso)).resolves.toBe(true)
    expect(await casos(venueId)).toHaveLength(2)
  }, 60_000)

  it('(B4 P6) refund.failed con otro caso de esa factura ya abierto: son dos, y cerrar uno no toca el otro', async () => {
    const venueId = await negocio()
    const { c, entregar } = await basicoEntregado(venueId)
    dinero.set(c.invoiceId, EN_DISPUTA)
    await entregar()
    const deLaDisputa = await casoConHora(c.invoiceId)
    const aviso = devolucionFallida(c.invoiceId, 20_000)
    await expect(handleHybridStripeEvent(aviso)).resolves.toBe(true)
    const deLaDevolucion = {
      ...casoDe(c.invoiceId),
      stripeEventId: `devolucion-fallida:${aviso.data.object.id}`,
      amount: new Prisma.Decimal('200.00'),
    }
    expect(await casos(venueId)).toEqual(expect.arrayContaining([deLaDisputa, deLaDevolucion]))
    expect(await casos(venueId)).toHaveLength(2)

    const fila = (llave: string) => prisma.moneyAnomaly.findFirstOrThrow({ where: { venueId, stripeEventId: llave } })
    const otro = await fila(deLaDisputa.stripeEventId)
    const { id } = await fila(deLaDevolucion.stripeEventId)
    await closeMoneyCase({ id, tipo: 'DEVUELTO', texto: 'Se devolvió por transferencia', montoVisto: '200.00', staffId: quien })
    expect((await fila(deLaDevolucion.stripeEventId)).resolvedAt).toBeInstanceOf(Date)
    expect(await fila(deLaDisputa.stripeEventId)).toEqual(otro)
    expect(otro.resolvedAt).toBeNull()
  }, 60_000)

  // B4 P6: tal cual se midió en Stripe de prueba. Faltan $3.84 (menos de $10): no los cobra, da la factura por pagada y los pasa al siguiente
  // cobro, y lo apunta ANTES de aplicar el saldo a favor.
  it('(B4 P6) la renovación que su saldo a favor cubre casi entera se entrega, y su periodo queda válido', async () => {
    const venueId = await negocio()
    const ahora = Math.floor(Date.now() / 1000)
    const { c, contrato } = await basicoEntregado(venueId, { inicio: ahora - 31 * 86400, fin: ahora - 86400 })
    const base = invoices.get(c.invoiceId)
    const fin = c.fin + 30 * 86400
    const renovacion = {
      ...base,
      id: `${c.invoiceId}_r`,
      amount_due: 0,
      amount_paid: 0,
      starting_balance: -57500,
      ending_balance: 384,
      lines: { has_more: false, data: [{ ...base.lines.data[0], period: { start: c.fin, end: fin } }] },
    }
    invoices.set(renovacion.id, renovacion)
    payments.set(renovacion.id, [])
    Object.assign(c.sub.items.data[0], { current_period_start: c.fin, current_period_end: fin })
    const movimiento = (type: string, amount: number, ending_balance: number, invoice: string | null) => ({
      type,
      amount,
      ending_balance,
      invoice,
      customer: c.sub.customer,
      currency: 'mxn',
    })
    mockMovimientos = [
      movimiento('applied_to_invoice', 57500, 384, renovacion.id),
      movimiento('invoice_too_small', 384, -57116, renovacion.id),
      movimiento('adjustment', -57500, -57500, null),
    ]
    try {
      await expect(reconcileHybridInvoice(venueId, c.purchaseId, renovacion.id)).resolves.toMatchObject({ status: 'ACTIVE' })
    } finally {
      mockMovimientos = []
    }
    expect(await prisma.hybridPaymentPeriod.findUniqueOrThrow({ where: { stripeInvoiceId: renovacion.id } })).toMatchObject({
      fundedAmount: new Prisma.Decimal('578.84'),
      revertidoAt: null,
    })
    expect((await prisma.hybridContract.findUniqueOrThrow({ where: { id: contrato.id } })).paidThrough).toEqual(new Date(fin * 1000))
    expect((await estadoDelPlan(venueId, new Date())).obligacion).toMatchObject({ estado: 'AL_DIA', seCobraEl: new Date(fin * 1000) })
  }, 60_000)

  // B4 P6 (T3): Avoqado tiene prendido en Stripe «si hay una disputa, cancela la suscripción». La que Stripe ya canceló por algo que no es
  // el rechazo de su cobro ya no cobra: se anota también en las tres salidas que no entregan nada. Con el rechazo (`payment_failed`), o sin
  // motivo, todo sigue como hoy: «No pudimos cobrar», sus 3 días y «Pagar ahora».
  describe('(B4 P6) una suscripción que Stripe ya canceló deja de contar como cobro', () => {
    /** Stripe la canceló y lo avisa: se concilia con su última factura, como en la vida real. */
    const stripeLaCancela = async (sub: object, reason: string | null) => {
      Object.assign(sub, { status: 'canceled', cancellation_details: { reason } })
      const aviso = { type: 'customer.subscription.deleted', data: { object: sub } }
      await expect(handleHybridStripeEvent(aviso as never)).resolves.toBe(true)
    }
    const anotadas = (purchaseId: string) =>
      prisma.hybridBillingOperation.count({ where: { purchaseId, step: 'CANCEL_AT_CUT', status: 'OBSERVED' } })
    /** Lo que se le cobra según el lector, lo que suma al ingreso de «Suscripciones» del SUPERADMIN y si quedó anotada. */
    const cobro = async (venueId: string, purchaseId: string) => [
      (await estadoDelPlan(venueId, new Date())).obligacion?.estado ?? null,
      (await getVenueSubscriptions([venueId]))[0].mrr,
      await anotadas(purchaseId),
    ]
    const YA_NO_COBRA = [null, 0, 1]
    const MOTIVOS: Array<[string | null, 'ya no cobra' | 'sigue como hoy']> = [
      ['payment_disputed', 'ya no cobra'],
      ['cancellation_requested', 'ya no cobra'],
      ['payment_failed', 'sigue como hoy'],
      [null, 'sigue como hoy'],
    ]

    it.each(MOTIVOS)(
      'con su factura en disputa y el motivo «%s»: %s',
      async (motivo, queda) => {
        const venueId = await negocio()
        const { c, entregar } = await basicoEntregado(venueId)
        dinero.set(c.invoiceId, EN_DISPUTA)
        await entregar()
        const viva = ['AL_DIA', 578.84, 0]
        expect(await cobro(venueId, c.purchaseId)).toEqual(viva)
        await stripeLaCancela(c.sub, motivo)
        expect(await cobro(venueId, c.purchaseId)).toEqual(queda === 'ya no cobra' ? YA_NO_COBRA : viva)
      },
      60_000,
    )

    it.each(MOTIVOS)(
      'con la siguiente factura sin pagar y el motivo «%s»: %s',
      async (motivo, queda) => {
        const venueId = await negocio()
        const ahora = Math.floor(Date.now() / 1000)
        const { c, vivas } = await basicoEntregado(venueId, { inicio: ahora - 32 * 86400, fin: ahora - 2 * 86400 })
        const renovacion = { ...invoices.get(c.invoiceId), id: `${c.invoiceId}_r`, status: 'open', amount_remaining: 57884 }
        invoices.set(renovacion.id, renovacion)
        c.sub.latest_invoice = renovacion
        const viva = ['COBRANDO', 578.84, 0]
        expect(await cobro(venueId, c.purchaseId)).toEqual(viva)
        await stripeLaCancela(c.sub, motivo)
        expect(await cobro(venueId, c.purchaseId)).toEqual(queda === 'ya no cobra' ? YA_NO_COBRA : viva)
        // Su acceso no cambia: sigue hasta el fin de sus 3 días.
        expect(await vivas()).toEqual(BASICO)
      },
      60_000,
    )

    it('sin cubrir (la devolución falló, pero ya manda otro plan que pagó): también se anota', async () => {
      const venueId = await negocio()
      const { c, cargo } = await basicoDevuelto(venueId)
      const otro = await compraDeBasico(venueId)
      await aprovisionar(venueId, otro.purchaseId)
      await expect(reconcileHybridInvoice(venueId, otro.purchaseId, otro.invoiceId)).resolves.toMatchObject({ status: 'ACTIVE' })
      cargo.amount_refunded = 0
      await stripeLaCancela(c.sub, 'payment_disputed')
      expect(await prisma.hybridPaymentPeriod.findUniqueOrThrow({ where: { stripeInvoiceId: c.invoiceId } })).toMatchObject({
        revertidoAt: expect.any(Date),
      })
      expect([await anotadas(c.purchaseId), await anotadas(otro.purchaseId)]).toEqual([1, 0])
    }, 60_000)
  })

  // B4 P6 (T3 e): Avoqado también programa la baja, o la quita, en el panel de Stripe. `cancelAt` sólo lo escribía «Quitar tarjeta»: «Tu plan»
  // seguía diciendo que se cobra ese día, le llegaba «Tu tarjeta se cobrará el…», no se cobraba nada y a los 3 días estaba en Gratis.
  describe('(B4 P6) la baja que alguien programa (o quita) en el panel de Stripe', () => {
    /** Alguien la cambia en Stripe, y Stripe lo avisa. */
    const enStripe = async (sub: object, cambio: object = {}) => {
      Object.assign(sub, cambio)
      const aviso = { type: 'customer.subscription.updated', data: { object: sub } }
      await expect(handleHybridStripeEvent(aviso as never)).resolves.toBe(true)
    }
    const contratoDe = (id: string) => prisma.hybridContract.findUniqueOrThrow({ where: { id } })
    const bitacora = (contractId: string) =>
      prisma.activityLog.findMany({
        where: { entity: 'HybridContract', entityId: contractId },
        select: { action: true, venueId: true, staffId: true, data: true },
        orderBy: { createdAt: 'asc' },
        take: 9,
      })
    const cobro = async (venueId: string) => (await estadoDelPlan(venueId, new Date())).obligacion
    const cambios = (venueId: string, fin: Date) => ({
      PROGRAMADA: {
        action: 'HYBRID_RENEWAL_CANCELLED',
        venueId,
        staffId: null,
        data: { cancelAt: fin.toISOString(), desde: 'STRIPE' },
      },
      REANUDADA: { action: 'HYBRID_RENEWAL_RESUMED', venueId, staffId: null, data: { cancelAt: null, desde: 'STRIPE' } },
    })

    it('se programa: ya no hay cobro y «Tu plan» lo dice; repetido, ni una escritura; se reanuda: vuelve su cobro con su fecha', async () => {
      const venueId = await negocio()
      const { c, contrato } = await basicoEntregado(venueId)
      const fin = new Date(c.fin * 1000)
      const { PROGRAMADA, REANUDADA } = cambios(venueId, fin)
      const SE_COBRA = { tipo: 'SUSCRIPCION', estado: 'AL_DIA', seCobraEl: fin }
      expect(await cobro(venueId)).toMatchObject(SE_COBRA)

      // Sigue viva y ya trae motivo (medido con Stripe de prueba): no es una cancelada, y al reanudarla su cobro tiene que volver.
      const motivo = { cancellation_details: { reason: 'cancellation_requested' } }
      await enStripe(c.sub, { cancel_at: c.fin, cancel_at_period_end: true, ...motivo })
      const baja = await contratoDe(contrato.id)
      expect(baja).toMatchObject({ cancelAt: fin, endedAt: null, revision: contrato.revision })
      expect(await cobro(venueId)).toBeNull()
      expect(await bitacora(contrato.id)).toEqual([PROGRAMADA])
      // «Tu plan», con planes libres prendido.
      mockListos = true
      mockVigente = { number: c.numero, definition: definicionV2DePrueba(), respaldo: false }
      try {
        const { mensajeDelCobro, botones } = await getPlanState(venueId, { degradar: true, conBotones: true })
        expect(mensajeDelCobro).toContain(`Pagado hasta el ${fechaCorta(fin, 'America/Mexico_City')} · sin cobro automático`)
        expect(botones).toContain('GUARDAR_TARJETA')
        expect(botones).not.toContain('QUITAR_TARJETA')
      } finally {
        mockListos = false
        mockVigente = null
      }

      await enStripe(c.sub)
      expect(await contratoDe(contrato.id)).toEqual(baja)
      expect(await bitacora(contrato.id)).toEqual([PROGRAMADA])

      await enStripe(c.sub, { cancel_at: null, cancel_at_period_end: false })
      expect(await contratoDe(contrato.id)).toMatchObject({ cancelAt: null, revision: contrato.revision })
      expect(await cobro(venueId)).toMatchObject(SE_COBRA)
      expect(await bitacora(contrato.id)).toEqual([PROGRAMADA, REANUDADA])
    }, 60_000)

    it('con una fecha más allá del periodo todavía le falta un cobro; a media, ya no, y lo pagado se respeta', async () => {
      const venueId = await negocio()
      const { c, contrato } = await basicoEntregado(venueId)
      const fin = new Date(c.fin * 1000)
      const { PROGRAMADA, REANUDADA } = cambios(venueId, fin)

      await enStripe(c.sub, { cancel_at: c.fin + 1 })
      expect((await contratoDe(contrato.id)).cancelAt).toBeNull()
      expect(await bitacora(contrato.id)).toEqual([])

      await enStripe(c.sub, { cancel_at: c.fin - 10 * 86400 })
      expect((await contratoDe(contrato.id)).cancelAt).toEqual(fin)
      expect(await bitacora(contrato.id)).toEqual([PROGRAMADA])

      await enStripe(c.sub, { cancel_at: c.fin + 30 * 86400 })
      expect((await contratoDe(contrato.id)).cancelAt).toBeNull()
      expect(await bitacora(contrato.id)).toEqual([PROGRAMADA, REANUDADA])
    }, 60_000)

    it('después de «Quitar tarjeta», Stripe trae la misma fecha: ni una escritura', async () => {
      const venueId = await negocio()
      const { c, contrato } = await basicoEntregado(venueId)
      await expect(quitarTarjeta(venueId, quien)).resolves.toMatchObject({ quitada: true })
      expect(c.sub).toMatchObject({ cancel_at: c.fin, cancel_at_period_end: false })
      const quitada = await contratoDe(contrato.id)
      expect(quitada).toMatchObject({ cancelAt: new Date(c.fin * 1000), revision: contrato.revision + 1 })
      const suya = await bitacora(contrato.id)
      expect(suya).toMatchObject([{ action: 'HYBRID_RENEWAL_CANCELLED', staffId: quien }])

      await enStripe(c.sub)
      expect(await contratoDe(contrato.id)).toEqual(quitada)
      expect(await bitacora(contrato.id)).toEqual(suya)
    }, 60_000)

    // Al reanudarla, el programa de Stripe ya no es el que dejó «Quitar tarjeta»: otro toque daba 409 siempre y dejaba la compra a medias.
    it.each<[string, (programa: any) => string | null]>([
      ['ya soltado', () => null],
      ['todavía puesto', programa => Object.assign(programa, { end_behavior: 'release' }).id],
    ])(
      '«Quitar tarjeta», reanudada con su programa %s, y otra vez «Quitar tarjeta»: se quita, y su compra se sigue entregando',
      async (_caso, programa) => {
        const venueId = await negocio()
        const { c, contrato } = await basicoEntregado(venueId)
        const fin = new Date(c.fin * 1000)
        await expect(quitarTarjeta(venueId, quien)).resolves.toMatchObject({ quitada: true })
        await enStripe(c.sub, { cancel_at: null, schedule: programa(schedules.get(`sched_${c.sub.id}`)) })
        const laQueVe = await cobro(venueId)
        expect(laQueVe).toMatchObject({ tipo: 'SUSCRIPCION', id: contrato.id, estado: 'AL_DIA', seCobraEl: fin })

        await expect(quitarTarjeta(venueId, quien, { obligacionId: laQueVe!.id, revision: laQueVe!.revision })).resolves.toMatchObject({
          quitada: true,
        })
        expect(c.sub).toMatchObject({ cancel_at: c.fin })
        const quitada = await contratoDe(contrato.id)
        expect(quitada).toMatchObject({ cancelAt: fin, revision: contrato.revision + 2 })
        expect(await cobro(venueId)).toBeNull()
        const programas = { purchaseId: c.purchaseId, step: { startsWith: 'SCHEDULE_' } }
        expect(await prisma.hybridBillingOperation.count({ where: { ...programas, resultHash: null } })).toBe(0)
        await enStripe(c.sub)
        expect(await contratoDe(contrato.id)).toEqual(quitada)
      },
      60_000,
    )

    it('reanudada cuando ya había guardado otra tarjeta: «Quitar tarjeta» quita la suscripción que ve, y la guardada se queda', async () => {
      const venueId = await negocio()
      const { c, contrato } = await basicoEntregado(venueId)
      await enStripe(c.sub, { cancel_at: c.fin, cancel_at_period_end: true })
      const guardada = await apunte(venueId, { estado: 'PENDIENTE', planId: 'BASICO_2', publicationId: c.publicationId })
      expect(await cobro(venueId)).toMatchObject({ tipo: 'APUNTE', id: guardada.id })
      await enStripe(c.sub, { cancel_at: null, cancel_at_period_end: false })
      const laQueVe = await cobro(venueId)
      expect(laQueVe).toMatchObject({ tipo: 'SUSCRIPCION', id: contrato.id })

      await expect(quitarTarjeta(venueId, quien, { obligacionId: laQueVe!.id, revision: laQueVe!.revision })).resolves.toMatchObject({
        quitada: true,
      })
      expect((await contratoDe(contrato.id)).cancelAt).toEqual(new Date(c.fin * 1000))
      expect(await prisma.cobroAlVencer.findUniqueOrThrow({ where: { id: guardada.id } })).toEqual(guardada)
      expect(await prisma.activityLog.findFirstOrThrow({ where: { venueId, action: 'TARJETA_DEL_PLAN_QUITADA' } })).toMatchObject({
        entity: 'Venue',
        entityId: venueId,
        data: { camino: 'CONTRATO' },
      })
      // Y ahora ve la guardada, que es la que se cobrará ese día.
      expect(await cobro(venueId)).toMatchObject({ tipo: 'APUNTE', id: guardada.id })
    }, 60_000)

    it('devuelta y con la baja programada: también se guarda, y ya no hay cobro', async () => {
      const venueId = await negocio()
      const { c, contrato } = await basicoDevuelto(venueId)
      const fin = new Date(c.fin * 1000)
      expect(await cobro(venueId)).toMatchObject({ estado: 'AL_DIA', seCobraEl: fin })
      await enStripe(c.sub, { cancel_at: c.fin, cancel_at_period_end: true })
      expect((await contratoDe(contrato.id)).cancelAt).toEqual(fin)
      expect(await cobro(venueId)).toBeNull()
      expect(await bitacora(contrato.id)).toEqual([cambios(venueId, fin).PROGRAMADA])
    }, 60_000)

    // Sin una suscripción viva, o sin saber cuándo termina su periodo, lo que ya decía el contrato se queda.
    it.each<[string, (sub: any) => object]>([
      ['Stripe ya la canceló', () => ({ status: 'canceled', cancel_at: null })],
      [
        'sin un fin de periodo legible',
        sub => ({ cancel_at: null, items: { data: [{ ...sub.items.data[0], current_period_end: undefined }] } }),
      ],
    ])(
      'no se toca: %s',
      async (_caso, cambio) => {
        const venueId = await negocio()
        const { c, contrato } = await basicoEntregado(venueId)
        await enStripe(c.sub, { cancel_at: c.fin, cancel_at_period_end: true })
        const baja = await contratoDe(contrato.id)
        expect(baja.cancelAt).toEqual(new Date(c.fin * 1000))
        await enStripe(c.sub, cambio(c.sub))
        expect(await contratoDe(contrato.id)).toEqual(baja)
        expect(await bitacora(contrato.id)).toHaveLength(1)
      },
      60_000,
    )

    // Con la fecha ya escrita, retomarla sale antes de terminar: su operación se quedaba abierta y la siguiente compra, frenada.
    it('con un «Quitar tarjeta» suyo a medias, un aviso de su factura no la anota: el conciliador la retoma y la termina', async () => {
      const venueId = await negocio()
      const { c, contrato } = await basicoEntregado(venueId)
      const { update } = jest.requireMock('@/services/stripe.service').stripe.subscriptionSchedules
      const guardar = update.getMockImplementation()
      update.mockImplementationOnce(async (...a: unknown[]) => {
        await guardar(...a)
        throw new Error('Stripe la guardó y su respuesta se perdió')
      })
      await expect(quitarTarjeta(venueId, quien)).rejects.toMatchObject({ code: 'HYBRID_PROVIDER_UNKNOWN' })
      expect(c.sub).toMatchObject({ cancel_at: c.fin })
      const aMedias = () =>
        prisma.hybridBillingOperation.count({
          where: { purchaseId: c.purchaseId, step: { startsWith: 'SCHEDULE_' }, resultHash: null },
        })
      expect(await aMedias()).toBe(2)

      const aviso = { type: 'invoice.paid', data: { object: invoices.get(c.invoiceId) } }
      await expect(handleHybridStripeEvent(aviso as never)).resolves.toBe(true)
      expect(await contratoDe(contrato.id)).toMatchObject({ cancelAt: null, revision: contrato.revision })
      expect(await bitacora(contrato.id)).toEqual([])

      await expect(reconcileHybridPurchase(venueId, c.purchaseId)).resolves.toMatchObject({ status: 'ACTIVE' })
      expect(await contratoDe(contrato.id)).toMatchObject({ cancelAt: new Date(c.fin * 1000), revision: contrato.revision + 1 })
      expect(await aMedias()).toBe(0)
      expect(await bitacora(contrato.id)).toMatchObject([{ action: 'HYBRID_RENEWAL_CANCELLED', staffId: quien }])
    }, 60_000)

    it('un contrato que ya terminó no se toca', async () => {
      const venueId = await negocio()
      const { c, contrato } = await basicoEntregado(venueId)
      const terminado = await prisma.hybridContract.update({ where: { id: contrato.id }, data: { endedAt: new Date() } })
      await enStripe(c.sub, { cancel_at: c.fin, cancel_at_period_end: true })
      expect(await contratoDe(contrato.id)).toEqual(terminado)
      expect(await bitacora(contrato.id)).toEqual([])
    }, 60_000)

    // Su periodo de ahora está sin pagar y Stripe la sigue reintentando: con esa fecha se le irían «Pagar ahora» y «Quitar tarjeta».
    it('con la renovación rechazada no se toca: un aviso de la factura que sí pagó no le quita «No pudimos cobrar»', async () => {
      const venueId = await negocio()
      const ahora = Math.floor(Date.now() / 1000)
      const { c, contrato, entregar } = await basicoEntregado(venueId, { inicio: ahora - 32 * 86400, fin: ahora - 2 * 86400 })
      const [fin, finSinPagar] = [new Date(c.fin * 1000), c.fin + 30 * 86400]
      const renovacion = { ...invoices.get(c.invoiceId), id: `${c.invoiceId}_r`, status: 'open', amount_remaining: 57884 }
      invoices.set(renovacion.id, renovacion)
      Object.assign(c.sub.items.data[0], { current_period_start: c.fin, current_period_end: finSinPagar })
      await enStripe(c.sub, { status: 'past_due', latest_invoice: renovacion, cancel_at: finSinPagar, cancel_at_period_end: true })
      const correo = jest.spyOn(emailService, 'sendAvisoDelPlanEmail').mockResolvedValue(true)
      expect(await avisosDelPlan.avisarRenovacionFallida(c.sub.id, new Date(), fin)).toBe(true)
      correo.mockRestore()
      const NO_PUDIMOS_COBRAR = { tipo: 'SUSCRIPCION', estado: 'FALLO', seCobraEl: fin }
      expect(await cobro(venueId)).toMatchObject(NO_PUDIMOS_COBRAR)

      await expect(entregar()).resolves.toMatchObject({ status: 'ACTIVE' })
      expect((await contratoDe(contrato.id)).cancelAt).toBeNull()
      expect(await bitacora(contrato.id)).toEqual([])
      expect(await cobro(venueId)).toMatchObject(NO_PUDIMOS_COBRAR)
    }, 60_000)

    it('(REGRESIÓN) un contrato de campaña o de función suelta sigue como hoy: no se escribe nada', async () => {
      const venueId = await negocio()
      const { c, contrato } = await basicoEntregado(venueId, { clasica: true })
      const antes = await contratoDe(contrato.id)
      await enStripe(c.sub, { cancel_at: c.fin, cancel_at_period_end: true })
      expect(await contratoDe(contrato.id)).toEqual(antes)
      expect(await bitacora(contrato.id)).toEqual([])
    }, 60_000)
  })
})

// B4 P6 (T3 f): comprar encima de lo que ya se paga, con la cotización, la aceptación, el aprovisionador y la entrega de verdad. Stripe se
// simula con lo que se midió en Stripe de prueba: lo que falta por menos de $10 no lo cobra (la factura queda pagada, con `amount_due` 0, y lo
// que faltó pasa al saldo del cliente), y sólo le guarda la tarjeta a una suscripción cuando le cobra.
describe('(B4 P6) comprar encima de lo que ya paga: de la cotización a la entrega', () => {
  // Dos planes por su id que sólo existen aquí: sus listas no chocan con las de otra prueba (hay una por producto).
  const BASICO_P6 = `P6B${Date.now() % 1_000_000_000}`
  const GRANDE_P6 = `P6G${Date.now() % 1_000_000_000}`
  const { stripe } = jest.requireMock('@/services/stripe.service')
  const deAntes = { ...stripe }
  /** El libro del saldo de cada cliente, del movimiento más nuevo al más viejo, como lo da Stripe. En centavos: negativo, a su favor. */
  const libros = new Map<string, any[]>()
  const leerLibro = jest.fn(async (customer: string) => ({ has_more: false, data: libros.get(customer) ?? [] }))
  const saldo = (customer: string): number => libros.get(customer)?.[0].ending_balance ?? 0
  const apuntar = (customer: string, type: string, amount: number, invoice: string | null = null) => {
    const movimiento = { id: unico('cbtxn'), customer, currency: 'mxn', type, amount, ending_balance: saldo(customer) + amount, invoice }
    libros.set(customer, [movimiento, ...(libros.get(customer) ?? [])])
  }
  /**
   * Stripe cobra una factura y apunta lo que le movió al saldo (medido en Stripe de prueba: c21, c22 y c31). La primera de una compra deja
   * UN movimiento por todo: `applied_to_invoice`, también cuando a ella le sobra (negativo), o `invoice_too_small` si queda debiendo. En
   * una renovación, lo que le falta va aparte y antes de gastar su saldo.
   */
  const cobrar = (customer: string, invoice: string, total: number, esRenovacion = false) => {
    const habia = saldo(customer)
    const cobro = habia + total >= 1000 ? habia + total : 0
    const queda = habia + total - cobro
    if (esRenovacion && habia < 0 && queda > 0) {
      apuntar(customer, 'invoice_too_small', queda, invoice)
      apuntar(customer, 'applied_to_invoice', -habia, invoice)
    } else if (queda !== habia) apuntar(customer, queda > 0 ? 'invoice_too_small' : 'applied_to_invoice', queda - habia, invoice)
    return { total, amount_due: cobro, amount_paid: cobro, starting_balance: habia, ending_balance: queda }
  }
  /** Lo que esa factura le cobró a la tarjeta; con $0, ningún cargo. */
  const conTarjeta = (key: string, amount: number) => {
    const charge = { id: `ch_${key}`, amount, amount_refunded: 0, currency: 'mxn', paid: true, disputed: false }
    payments.set(`in_${key}`, amount ? [{ status: 'paid', currency: 'mxn', amount_paid: amount, payment: { type: 'charge', charge } }] : [])
    return charge
  }
  const precios = new Map<string, { centavos: number; dias: number }>()
  const actualizar = jest.fn(async (id: string, cambio: object) => Object.assign(subscriptions.get(id), cambio))
  const cancelar = jest.fn(async (id: string) => Object.assign(subscriptions.get(id), { status: 'canceled' }))
  /** Lo que ella ve de una tarjeta: cada una termina distinto. */
  const visible = (pm: string) => ({ brand: 'visa', last4: pm.slice(-4) })
  let punteroDeAntes: { currentVersionId: string | null } | null
  let vigente: string
  let premium: string
  let premiumCreado = false

  /** Abre la suscripción y su primera factura; empezó hace 5 s, para que comprar otra vez ya no encuentre el segundo exacto del pago. */
  const abrir = async (params: any) => {
    const key = unico('st').replace(/-/g, '')
    const { price } = params.items[0]
    const { centavos, dias } = precios.get(price)!
    const start = Math.floor(Date.now() / 1000) - 5
    const period = { start, end: start + dias * 86400 }
    const credito = params.add_invoice_items?.[0].price_data.unit_amount ?? 0
    const montos = cobrar(params.customer, `in_${key}`, centavos + credito)
    const renglon = (id: string, amount: number, parent: object) => ({
      id,
      amount,
      quantity: 1,
      pricing: { price_details: { price } },
      parent,
      period,
    })
    const factura = {
      id: `in_${key}`,
      customer: params.customer,
      parent: { subscription_details: { subscription: `sub_${key}` } },
      status: 'paid',
      currency: 'mxn',
      ...montos,
      amount_remaining: 0,
      post_payment_credit_notes_amount: 0,
      lines: {
        has_more: false,
        data: [
          renglon(`il_${key}`, centavos, { subscription_item_details: { subscription_item: `si_${key}`, proration: false } }),
          ...(credito ? [renglon(`ii_${key}`, credito, { invoice_item_details: {}, subscription_item_details: null })] : []),
        ],
      },
    }
    const sub = {
      id: `sub_${key}`,
      customer: params.customer,
      status: 'active',
      created: start,
      metadata: params.metadata,
      schedule: null,
      cancel_at: null,
      default_payment_method: montos.amount_paid ? `pm_${key}` : null,
      items: {
        has_more: false,
        data: [{ id: `si_${key}`, price: { id: price }, quantity: 1, current_period_start: period.start, current_period_end: period.end }],
      },
      latest_invoice: factura,
    }
    subscriptions.set(sub.id, sub)
    invoices.set(factura.id, factura)
    conTarjeta(key, montos.amount_paid)
    return sub
  }

  beforeAll(async () => {
    const [gratis, basico, pro, grandote] = definicionV2DePrueba().planes
    const planes = [
      gratis,
      { ...basico, id: BASICO_P6 },
      { ...basico, id: GRANDE_P6, displayName: 'Grande', monthly: pro.monthly, annual: pro.annual },
      pro,
      grandote,
    ].map((plan, rango) => ({ ...plan, rango }))
    const definition = { schemaVersion: 2, planes }
    const listas: Record<string, string> = {}
    for (const [llave, planId, interval, centavos, dias] of [
      [BASICO_P6, BASICO_P6, 'MONTHLY', 57884, 30],
      [`${BASICO_P6}:YEARLY`, BASICO_P6, 'YEARLY', 578840, 365],
      [GRANDE_P6, GRANDE_P6, 'MONTHLY', 115884, 30],
    ] as const) {
      const key = unico('lista').replace(/-/g, '')
      const terms = {
        currency: 'MXN',
        interval,
        price: centavos / 100,
        taxIncluded: true,
        promotionCycles: null,
        renewal: { kind: 'SAME_PRICE' },
      }
      const definicion = { schemaVersion: 1, kind: 'PLAN', planId, usuarios: 3, terms }
      const campaign = await prisma.hybridCampaign.create({
        data: {
          code: key,
          slug: key,
          name: key,
          draftDefinition: definicion,
          startsAt: new Date(Date.now() - DIA),
          purpose: 'LIST',
          listProductKey: `PLAN:${llave}`,
          audience: 'ALL',
          status: 'ACTIVE',
          createdById: quien,
        },
      })
      ids.campaigns.push(campaign.id)
      const publication = await prisma.hybridOfferPublication.create({
        data: {
          campaignId: campaign.id,
          version: 1,
          name: key,
          definition: definicion,
          definitionHash: 'e'.repeat(64),
          includedFeatureCodes: BASICO,
          createdById: quien,
          stripePriceId: `price_${key}`,
          stripeProductId: `prod_${key}`,
        },
      })
      ids.publications.push(publication.id)
      await prisma.hybridCampaign.update({ where: { id: campaign.id }, data: { currentPublicationId: publication.id } })
      precios.set(`price_${key}`, { centavos, dias })
      listas[llave] = publication.id
    }
    const number = BASE + n
    vigente = (
      await prisma.planOfferVersion.create({
        data: {
          status: 'PUBLISHED',
          number,
          definition: definition as object,
          createdById: 'e3-test',
          publishedAt: new Date(),
          hybridPublicationIds: listas,
        },
      })
    ).id
    ids.versiones.push(vigente)
    punteroDeAntes = await prisma.planOfferPointer.findUnique({ where: { id: 'vigente' }, select: { currentVersionId: true } })
    await prisma.planOfferPointer.upsert({
      where: { id: 'vigente' },
      create: { currentVersionId: vigente, revision: 1 },
      update: { currentVersionId: vigente },
    })
    olvidarRepartos()
    const code = 'PLAN_PREMIUM'
    const fila = await prisma.feature.findUnique({ where: { code }, select: { id: true } })
    premiumCreado = !fila
    premium = (fila ?? (await prisma.feature.create({ data: { code, name: code, category: 'OPERATIONS', monthlyPrice: 1699 } }))).id

    const deCliente = (customer: string) => [...subscriptions.values()].filter(sub => sub.customer === customer)
    Object.assign(stripe, {
      subscriptions: {
        ...deAntes.subscriptions,
        // Con `expand`, Stripe contesta la tarjeta entera; sin él, sólo su id.
        retrieve: async (id: string, params?: { expand?: string[] }) => {
          const sub = await deAntes.subscriptions.retrieve(id)
          const pm = sub.default_payment_method
          return pm && params?.expand?.includes('default_payment_method')
            ? { ...sub, default_payment_method: { id: pm, customer: sub.customer, type: 'card', card: visible(pm) } }
            : sub
        },
        create: abrir,
        update: actualizar,
        cancel: cancelar,
        list: ({ customer }: { customer: string }) =>
          Object.assign(Promise.resolve({ data: deCliente(customer), has_more: false }), {
            autoPagingEach: async (cada: (sub: unknown) => unknown) => {
              for (const sub of deCliente(customer)) if ((await cada(sub)) === false) return
            },
          }),
      },
      customers: {
        ...deAntes.customers,
        retrieve: async (id: string) => ({ id, balance: saldo(id) }),
        listBalanceTransactions: leerLibro,
      },
      checkout: { sessions: { list: async () => ({ data: [], has_more: false }) } },
    })
    process.env.HYBRID_BILLING_ENABLED = 'true'
    mockListos = true
    mockVigente = { number, versionId: vigente, definition, respaldo: false }
  }, 60_000)

  afterAll(async () => {
    mockListos = false
    mockVigente = null
    delete process.env.HYBRID_BILLING_ENABLED
    Object.assign(stripe, deAntes)
    if (punteroDeAntes) await prisma.planOfferPointer.update({ where: { id: 'vigente' }, data: punteroDeAntes })
    else await prisma.planOfferPointer.delete({ where: { id: 'vigente' } })
    await prisma.planOfferVersion.update({ where: { id: vigente }, data: { status: 'SUPERSEDED' } })
    olvidarRepartos()
    await prisma.venueFeature.deleteMany({ where: { featureId: premium, venueId: { in: ids.venues } } })
    if (premiumCreado) await prisma.feature.delete({ where: { id: premium } })
  }, 60_000)

  beforeEach(() => {
    actualizar.mockClear()
    cancelar.mockClear()
    leerLibro.mockClear()
  })

  /** Un negocio con su cliente en Stripe. */
  const conCliente = async () => {
    const venueId = await negocio()
    const customer = `cus_${unico('p6').replace(/-/g, '')}`
    await prisma.venue.update({ where: { id: venueId }, data: { stripeCustomerId: customer } })
    const vivas = () => [...subscriptions.values()].filter(s => s.customer === customer && s.status === 'active').map(s => s.id)
    return { venueId, customer, vivas }
  }
  /** Acepta su cotización y abre su suscripción en Stripe; la entrega se pide aparte. */
  const aceptar = async (venueId: string, { id, quoteHash, quote, aviso, paymentCard }: Awaited<ReturnType<typeof cotizarPlan>>) => {
    ids.purchases.push(id)
    await acceptHybridQuote(venueId, quien, id, { quoteHash, clientKey: id })
    await provisionHybridPurchase(venueId, id)
    const compra = await prisma.hybridPurchase.findUniqueOrThrow({ where: { id } })
    const [sub, factura] = [subscriptions.get(compra.stripeSubscriptionId!), invoices.get(compra.initialInvoiceId!)]
    const entregar = () => reconcileHybridInvoice(venueId, id, factura.id)
    return { id, quote: quote as unknown as { credit: string }, aviso, paymentCard, sub, factura, entregar }
  }
  /** «Pagar con tarjeta»: su cotización, y la acepta. */
  const comprar = async (venueId: string, planId: string, intervalo: 'MONTHLY' | 'YEARLY' = 'MONTHLY') =>
    aceptar(venueId, await cotizarPlan(venueId, quien, { planId, intervalo }))
  const pagoDe = (factura: { id: string }) => prisma.hybridPaymentPeriod.findUniqueOrThrow({ where: { stripeInvoiceId: factura.id } })
  const casos = (venueId: string) =>
    prisma.moneyAnomaly.findMany({
      where: { venueId },
      select: { category: true, stripeEventId: true, amount: true },
      orderBy: { detectedAt: 'asc' },
      take: 5,
    })
  const MINUTO = 60_000
  const HORA = 60 * MINUTO
  /** Una vuelta del conciliador sólo con estas compras, en orden y vencidas hace `vencioHace` (las demás de este archivo, después). */
  const otraVuelta = async (vencioHace: number, ...compras: string[]) => {
    const manana = new Date(Date.now() + DIA)
    await prisma.hybridPurchase.updateMany({ where: { id: { in: ids.purchases } }, data: { nextAttemptAt: manana } })
    for (const [orden, id] of compras.entries()) {
      const data = { paymentExpiresAt: new Date(Date.now() - vencioHace), nextAttemptAt: new Date(orden) }
      await prisma.hybridPurchase.update({ where: { id }, data })
    }
    await reconcileHybridBatch()
    return prisma.hybridPurchase.findUniqueOrThrow({ where: { id: compras.at(-1) } })
  }

  // B4 P6 (founder, 22-dic): con la sucursal suspendida su plan no se renueva; tampoco se le promete ese cobro.
  it('«Tu tarjeta se cobrará…» 7 días antes de renovarse: suspendida no sale; operativa, sí', async () => {
    const { venueId } = await conCliente()
    const compra = await comprar(venueId, BASICO_P6)
    await expect(compra.entregar()).resolves.toMatchObject({ status: 'ACTIVE' })
    const { endsAt } = await pagoDe(compra.factura)
    const sieteAntes = new Date(endsAt.getTime() - 7 * DIA)
    const dia = avisosDelPlan.diaLocal(endsAt, 'America/Mexico_City')
    const filas = () => prisma.avisoDelPlan.findMany({ where: { venueId }, select: { tipo: true, estado: true }, take: 5 })
    const correo = jest.spyOn(emailService, 'sendAvisoDelPlanEmail').mockResolvedValue(true)
    try {
      await prisma.venue.update({ where: { id: venueId }, data: { status: 'SUSPENDED' } })
      await avisosDelPlan.registrarAvisoDelDia(venueId, sieteAntes)
      expect(await filas()).toEqual([])
      await expect(avisosDelPlan.mandarAviso(venueId, 'VENCE_7D', dia, undefined, sieteAntes)).resolves.toBe(false)
      expect(await filas()).toEqual([{ tipo: 'VENCE_7D', estado: 'DESCARTADO' }])
      expect(correo).not.toHaveBeenCalled()

      await prisma.venue.update({ where: { id: venueId }, data: { status: 'ACTIVE' } })
      await avisosDelPlan.registrarAvisoDelDia(venueId, sieteAntes)
      await expect(avisosDelPlan.mandarAviso(venueId, 'VENCE_7D', dia, undefined, sieteAntes)).resolves.toBe(true)
      expect(correo.mock.calls.map(([, c]) => c.subject)).toEqual([expect.stringMatching(/^Tu tarjeta se cobrará el /)])
    } finally {
      correo.mockRestore()
    }
  }, 60_000)

  it('el mismo día, con su tarjeta quitada y una cortesía de hoy encima: faltan $0.01, se entrega completa y queda una sola suscripción viva', async () => {
    const { venueId, vivas } = await conCliente()
    const endDate = new Date(Date.now() + 13 * DIA)
    await prisma.venueFeature.create({ data: { venueId, featureId: premium, active: true, monthlyPrice: 0, endDate } })
    const primera = await comprar(venueId, BASICO_P6)
    await expect(primera.entregar()).resolves.toMatchObject({ status: 'ACTIVE' })
    await expect(quitarTarjeta(venueId, quien)).resolves.toMatchObject({ quitada: true })
    expect(primera.sub).toMatchObject({ status: 'active', schedule: `sched_${primera.sub.id}`, cancel_at: expect.any(Number) })

    const otra = await comprar(venueId, BASICO_P6)
    expect(otra.quote).toMatchObject({ credit: '578.83', dueNow: '0.00', seSumaAlSiguiente: '0.01', replaces: [primera.sub.id] })
    expect(otra.aviso).toBe(
      `Tu Premium de hoy sigue hasta el ${fechaCorta(endDate, 'America/Mexico_City')}; Básico empieza hoy. Los $0.01 que faltan se suman a tu siguiente cobro`,
    )
    expect(otra.factura).toMatchObject({ status: 'paid', total: 1, amount_due: 0, ending_balance: 1 })
    await expect(otra.entregar()).resolves.toMatchObject({ status: 'ACTIVE' })
    expect(vivas()).toEqual([otra.sub.id])
    expect(await pagoDe(otra.factura)).toMatchObject({ fundedAmount: new Prisma.Decimal('578.84'), revertidoAt: null })
    expect((await estadoDelPlan(venueId, new Date())).obligacion).toMatchObject({ estado: 'AL_DIA', stripeSubscriptionId: otra.sub.id })
  }, 60_000)

  // Quedaba pagada en $0 y sin entregar, con «Ya hay una compra pendiente».
  it('baja de plan, se arrepiente y regresa: su crédito y su saldo cubren todo menos unos centavos; se entrega y queda una sola suscripción viva', async () => {
    const { venueId, vivas } = await conCliente()
    const grande = await comprar(venueId, GRANDE_P6)
    await expect(grande.entregar()).resolves.toMatchObject({ status: 'ACTIVE' })
    const basico = await comprar(venueId, BASICO_P6)
    await expect(basico.entregar()).resolves.toMatchObject({ status: 'ACTIVE' })

    const otra = await comprar(venueId, GRANDE_P6)
    const falta = (otra.factura.ending_balance / 100).toFixed(2)
    expect(otra.quote).toMatchObject({ dueNow: '0.00', seSumaAlSiguiente: falta, replaces: [basico.sub.id] })
    expect(otra.factura).toMatchObject({ status: 'paid', amount_paid: 0, starting_balance: basico.factura.ending_balance })
    await expect(otra.entregar()).resolves.toMatchObject({ status: 'ACTIVE' })
    expect((await prisma.hybridPurchase.findUniqueOrThrow({ where: { id: otra.id } })).status).toBe('COMPLETED')
    expect(vivas()).toEqual([otra.sub.id])
    expect(await pagoDe(otra.factura)).toMatchObject({ fundedAmount: new Prisma.Decimal('1158.84'), revertidoAt: null })
  }, 60_000)

  it('devuelto entero y con la baja programada: lo compra completo, sin crédito, y queda una sola suscripción viva', async () => {
    const { venueId, vivas } = await conCliente()
    const primera = await comprar(venueId, BASICO_P6)
    await primera.entregar()
    await expect(quitarTarjeta(venueId, quien)).resolves.toMatchObject({ quitada: true })
    const { charge } = payments.get(primera.factura.id)![0].payment
    charge.amount_refunded = charge.amount
    await expect(primera.entregar()).resolves.toMatchObject({ status: 'PAYMENT_REVERSED' })

    const otra = await comprar(venueId, BASICO_P6)
    expect(otra.quote).toMatchObject({ credit: '0.00', dueNow: '578.84', replaces: [primera.sub.id] })
    expect(otra.aviso).toBeUndefined()
    await expect(otra.entregar()).resolves.toMatchObject({ status: 'ACTIVE' })
    expect(vivas()).toEqual([otra.sub.id])
  }, 60_000)

  /** Stripe creó la suscripción y la cobró, pero no es la que ella aceptó: el paso queda sin su id, y nadie se enteraba. */
  const noReconocida = async () => {
    const { venueId, customer, vivas } = await conCliente()
    const { id, quoteHash } = await cotizarPlan(venueId, quien, { planId: BASICO_P6, intervalo: 'MONTHLY' })
    ids.purchases.push(id)
    await acceptHybridQuote(venueId, quien, id, { quoteHash, clientKey: id })
    apuntar(customer, 'adjustment', 1) // Alguien le movió el saldo en Stripe justo entonces.
    await expect(provisionHybridPurchase(venueId, id)).rejects.toMatchObject({ code: 'HYBRID_PROVIDER_UNKNOWN' })
    expect(
      await prisma.hybridBillingOperation.findUniqueOrThrow({ where: { purchaseId_step: { purchaseId: id, step: 'SUBSCRIPTION' } } }),
    ).toMatchObject({ status: 'UNKNOWN', providerId: null })
    const sub = subscriptions.get(vivas()[0])
    expect(sub.latest_invoice).toMatchObject({ status: 'paid', amount_paid: 57885 })
    return { venueId, vivas, id, sub, factura: sub.latest_invoice }
  }

  it('una compra que Stripe sí creó y Avoqado no reconoce: pasado su plazo + 1 h, el conciliador abre UN caso', async () => {
    const { venueId, vivas, id, factura } = await noReconocida()
    const casosTrasOtraVuelta = async (vencioHace: number) => {
      expect((await otraVuelta(vencioHace, id)).lastIssue).toBe('HYBRID_PROVIDER_UNKNOWN')
      return casos(venueId)
    }
    expect(await casosTrasOtraVuelta(HORA / 2)).toEqual([])
    factura.status = 'open'
    expect(await casosTrasOtraVuelta(2 * HORA)).toEqual([])
    factura.status = 'paid'
    const caso = {
      category: 'PLAN_FACTURA_PAGADA_SIN_ENTREGAR',
      stripeEventId: `factura-pagada-sin-entregar:${factura.id}`,
      amount: new Prisma.Decimal('578.85'),
    }
    expect(await casosTrasOtraVuelta(2 * HORA)).toEqual([caso])
    expect(await casosTrasOtraVuelta(2 * HORA)).toEqual([caso])
    // Dice cuál suscripción hay que cancelar, aunque la compra no la tenga anotada.
    expect(await prisma.moneyAnomaly.findFirstOrThrow({ where: { venueId } })).toMatchObject({ expectedState: { suscripcion: vivas()[0] } })
    // Ni la cancela ni la entrega sola.
    expect(vivas()).toHaveLength(1)
    expect(await prisma.hybridContract.count({ where: { venueId } })).toBe(0)
  }, 60_000)

  // B4 P6 (T4 b; Codex, ronda 3 de P5, #3): SOPORTE devuelve la compra que no se pudo entregar y cancela su suscripción, como le pide su caso
  // de dinero. Se quedaba pendiente para siempre, y a la dueña le salía «Ya hay una compra pendiente» al volver a contratar.
  describe('devuelta antes de entregarse: la compra termina y puede volver a contratar', () => {
    type Compra = Awaited<ReturnType<typeof comprar>>
    /** SOPORTE en Stripe: devuelve el cobro (entero, o esos centavos) y cancela la suscripción. */
    const devolver = ({ factura }: Compra, centavos?: number) => {
      const { charge } = payments.get(factura.id)![0].payment
      charge.amount_refunded = centavos ?? charge.amount
    }
    const cancelada = ({ sub }: Pick<Compra, 'sub'>) =>
      Object.assign(sub, { status: 'canceled', cancellation_details: { reason: 'cancellation_requested' } })
    /** La cancela Avoqado: una sola vez y sin cobrar nada más. */
    const laCanceloAvoqado = ({ sub }: Pick<Compra, 'sub'>) =>
      expect(cancelar.mock.calls).toEqual([[sub.id, { invoice_now: false, prorate: false }, expect.anything()]])
    /** La entrega truena: su composición no cuadra. */
    const noCuadra = ({ factura }: Compra) => {
      factura.lines.data[0].amount += 100
    }
    /** Su primer periodo, de 30 días, empezó hace `dias`. */
    const empezoHace = ({ factura, sub }: Compra, dias: number) => {
      const start = Math.floor(Date.now() / 1000) - dias * 86400
      const end = start + 30 * 86400
      factura.lines.data[0].period = { start, end }
      Object.assign(sub.items.data[0], { current_period_start: start, current_period_end: end })
    }
    const avisoDeCancelada = ({ sub }: Compra) =>
      handleHybridStripeEvent({ type: 'customer.subscription.deleted', data: { object: sub } } as never)
    const estadoDe = async (id: string) => (await prisma.hybridPurchase.findUniqueOrThrow({ where: { id } })).status
    const contratoDe = (purchaseId: string) => prisma.hybridContract.findFirstOrThrow({ where: { purchaseId } })
    const cierres = (purchaseId: string) =>
      prisma.activityLog.findMany({
        where: { entity: 'HybridPurchase', entityId: purchaseId, action: 'HYBRID_PURCHASE_CANCELLED' },
        select: { action: true, staffId: true, data: true },
        take: 5,
      })
    const CERRADA = [{ action: 'HYBRID_PURCHASE_CANCELLED', staffId: null, data: { providerClosed: true, devuelta: true } }]
    const PASADO_SU_PLAZO = [{ ...CERRADA[0], data: { providerClosed: true, devuelta: false } }]

    it.each(['la entrega nunca corrió', 'la entrega fallaba: su composición no cuadra'])(
      '%s: CANCELLED, sin plan y con su renglón; el mismo aviso otra vez no escribe nada, y otra compra se acepta',
      async caso => {
        const { venueId, vivas } = await conCliente()
        const compra = await comprar(venueId, BASICO_P6)
        if (caso.includes('no cuadra')) {
          compra.factura.lines.data[0].amount += 100
          await expect(compra.entregar()).rejects.toMatchObject({ code: 'HYBRID_DELIVERY_UNVERIFIED' })
        }
        await expect(comprar(venueId, GRANDE_P6)).rejects.toThrow('Ya hay una compra pendiente')
        devolver(compra)
        cancelada(compra)

        await expect(reconcileHybridPurchase(venueId, compra.id)).resolves.toEqual({ status: 'CANCELLED' })
        expect(await estadoDe(compra.id)).toBe('CANCELLED')
        const contrato = await contratoDe(compra.id)
        expect(contrato.endedAt).toBeInstanceOf(Date)
        expect(await concesiones(contrato.id)).toEqual([])
        expect(await cierres(compra.id)).toEqual(CERRADA)

        await expect(reconcileHybridPurchase(venueId, compra.id)).resolves.toEqual({ status: 'CANCELLED' })
        await expect(avisoDeCancelada(compra)).resolves.toBe(true)
        expect(await cierres(compra.id)).toEqual(CERRADA)

        const otra = await comprar(venueId, BASICO_P6)
        await expect(otra.entregar()).resolves.toMatchObject({ status: 'ACTIVE' })
        expect(vivas()).toEqual([otra.sub.id])
      },
      60_000,
    )

    it('con la suscripción viva: Avoqado la cancela y termina a la primera; el aviso de esa cancelación no escribe nada', async () => {
      const { venueId } = await conCliente()
      const compra = await comprar(venueId, BASICO_P6)
      devolver(compra)
      await expect(compra.entregar()).resolves.toEqual({ status: 'CANCELLED' })
      laCanceloAvoqado(compra)
      const pasos = await prisma.hybridBillingOperation.findMany({ where: { purchaseId: compra.id }, select: { step: true }, take: 5 })
      expect(pasos).toContainEqual({ step: 'CANCEL_UNDELIVERED' })
      expect(pasos).not.toContainEqual({ step: 'CANCEL_AT_CUT' })
      await expect(avisoDeCancelada(compra)).resolves.toBe(true)
      // El que llegó antes y esperaba el candado la encuentra ya terminada: no truena.
      await expect(compra.entregar()).resolves.toEqual({ status: 'CANCELLED' })
      expect(await cierres(compra.id)).toEqual(CERRADA)
      expect(await casos(venueId)).toEqual([])
      // Con un contrato vivo debajo, sí: quien lo cierra necesita ese error para abrir el caso de su cobro.
      await prisma.hybridContract.updateMany({ where: { purchaseId: compra.id }, data: { endedAt: null } })
      await expect(compra.entregar()).rejects.toMatchObject({ code: 'HYBRID_DELIVERY_UNVERIFIED' })
    }, 60_000)

    it('si la cancela ella y ya estaba devuelta: se le dice que quedó cancelada, no que se le están entregando sus accesos', async () => {
      const { venueId } = await conCliente()
      const compra = await comprar(venueId, BASICO_P6)
      devolver(compra)
      // Pagada en Stripe, y Avoqado todavía no se entera.
      await prisma.hybridPurchase.update({ where: { id: compra.id }, data: { status: 'PAYMENT_PENDING' } })
      await expect(cancelHybridPurchase(venueId, compra.id, quien)).resolves.toEqual({ status: 'CANCELLED' })
      laCanceloAvoqado(compra)
      expect(await cierres(compra.id)).toEqual(CERRADA)
    }, 60_000)

    it('le cobraron también lo poco que debía, y se le devolvió todo: termina, sin caso', async () => {
      const { venueId, customer } = await conCliente()
      apuntar(customer, 'adjustment', 500)
      const compra = await comprar(venueId, BASICO_P6)
      expect(compra.factura).toMatchObject({ total: 57884, amount_paid: 58384 })
      devolver(compra)
      await expect(compra.entregar()).resolves.toEqual({ status: 'CANCELLED' })
      expect(await casos(venueId)).toEqual([])
    }, 60_000)

    it('una de campaña devuelta entera y con su suscripción viva: se queda como hoy', async () => {
      const venueId = await negocio()
      const { purchaseId, invoiceId } = await compraDeBasico(venueId, { clasica: true })
      await aprovisionar(venueId, purchaseId)
      const { charge } = payments.get(invoiceId)![0].payment
      charge.amount_refunded = charge.amount
      await expect(reconcileHybridInvoice(venueId, purchaseId, invoiceId)).resolves.toMatchObject({ status: 'PAYMENT_REVERSED' })
      expect(await estadoDe(purchaseId)).toBe('PAID')
      expect(cancelar).not.toHaveBeenCalled()
    }, 60_000)

    it('devuelta sólo una parte y cancelada: se entrega, como hoy', async () => {
      const { venueId } = await conCliente()
      const compra = await comprar(venueId, BASICO_P6)
      devolver(compra, 20_000)
      cancelada(compra)
      await expect(compra.entregar()).resolves.toMatchObject({ status: 'ACTIVE' })
      expect(await estadoDe(compra.id)).toBe('COMPLETED')
    }, 60_000)

    it('con una disputa abierta y cancelada: sigue pendiente, como hoy (si se gana, se entrega)', async () => {
      const { venueId } = await conCliente()
      const compra = await comprar(venueId, BASICO_P6)
      devolver(compra)
      cancelada(compra)
      payments.get(compra.factura.id)![0].payment.charge.disputed = true
      stripe.disputes.list.mockResolvedValueOnce({ data: [{ status: 'needs_response' }], has_more: false })
      await expect(compra.entregar()).resolves.toMatchObject({ status: 'PAYMENT_REVERSED' })
      expect(await estadoDe(compra.id)).toBe('PAID')
      expect(await cierres(compra.id)).toEqual([])
    }, 60_000)

    // Sin un cobro de tarjeta, «todo lo devuelto» se mide contra el saldo que la pagó: nada devuelto (R21), o sólo una parte, no la cierra.
    it.each([0, 10_000])(
      'cubierta entera con su saldo a favor, devueltos %s centavos y cancelada: se entrega, como hoy',
      async nota => {
        const { venueId, customer } = await conCliente()
        apuntar(customer, 'adjustment', -57884)
        const compra = await comprar(venueId, BASICO_P6)
        expect(compra.factura).toMatchObject({ amount_paid: 0, starting_balance: -57884, ending_balance: 0 })
        cancelada(compra)
        compra.factura.post_payment_credit_notes_amount = nota
        const notas = stripe.creditNotes.list
        if (nota) {
          const data = [{ status: 'issued', post_payment_amount: nota, refunds: [] }]
          stripe.creditNotes.list = jest.fn(async () => ({ has_more: false, data }))
        }
        try {
          await expect(compra.entregar()).resolves.toMatchObject({ status: 'ACTIVE' })
        } finally {
          stripe.creditNotes.list = notas
        }
        expect(await estadoDe(compra.id)).toBe('COMPLETED')
      },
      60_000,
    )

    it('pagada entera con un crédito que después se devolvió (queda en $0, nada devuelto de ella): sigue pendiente, como hoy', async () => {
      const { venueId } = await conCliente()
      const vieja = await comprar(venueId, BASICO_P6, 'YEARLY')
      await vieja.entregar()
      const nueva = await comprar(venueId, GRANDE_P6)
      expect(nueva.factura.amount_paid).toBe(0)
      devolver(vieja)
      cancelada(nueva)
      await expect(nueva.entregar()).resolves.toMatchObject({ status: 'PAYMENT_REVERSED', issue: 'HYBRID_TRANSFER_REVERSED' })
      expect(await estadoDe(nueva.id)).toBe('PAID')
    }, 60_000)

    it('YA entregada, devuelta y cancelada en Stripe: sin cobro pendiente, le llega «Tu negocio pasó a…» y la contrata otra vez ese día', async () => {
      const { venueId, vivas } = await conCliente()
      await equipo(venueId)
      const compra = await comprar(venueId, BASICO_P6)
      await expect(compra.entregar()).resolves.toMatchObject({ status: 'ACTIVE' })
      devolver(compra)
      cancelada(compra)
      await expect(avisoDeCancelada(compra)).resolves.toBe(true)
      expect(await estadoDe(compra.id)).toBe('COMPLETED')
      expect(await cierres(compra.id)).toEqual([])
      const ahora = new Date()
      expect(await estadoDelPlan(venueId, ahora)).toMatchObject({ manda: { fuente: 'NINGUNO' }, obligacion: null })

      const correo = jest.spyOn(emailService, 'sendAvisoDelPlanEmail').mockResolvedValue(true)
      try {
        const dia = avisosDelPlan.diaLocal(ahora, 'America/Mexico_City')
        for (const tipo of ['PASO_A_GRATIS', 'GRATIS_7D'] as const) {
          await avisosDelPlan.registrarAviso(venueId, tipo, dia)
          await expect(avisosDelPlan.mandarAviso(venueId, tipo, dia)).resolves.toBe(true)
        }
        expect(correo).toHaveBeenCalledTimes(2)
      } finally {
        correo.mockRestore()
      }

      const otra = await comprar(venueId, BASICO_P6)
      await expect(otra.entregar()).resolves.toMatchObject({ status: 'ACTIVE' })
      expect(vivas()).toEqual([otra.sub.id])
    }, 60_000)

    /** Las facturas de su suscripción, como las lista y las anula Stripe. */
    const conFacturas = ({ sub }: Pick<Compra, 'sub'>) => {
      stripe.invoices.list = jest.fn(async () => ({
        data: [...invoices.values()].filter(f => f.parent.subscription_details.subscription === sub.id).reverse(),
        has_more: false,
      }))
      stripe.invoices.voidInvoice = jest.fn(async (id: string) => Object.assign(invoices.get(id), { status: 'void' }))
    }
    /** La compra de su tarjeta guardada, ya pagada; su apunte, en `estado`. */
    const deApunte = async (venueId: string, estado = 'COBRANDO') => {
      const compra = await comprar(venueId, BASICO_P6)
      const { publicationId } = await contratoDe(compra.id)
      const { id: apunteId } = await apunte(venueId, { estado, planId: BASICO_P6, publicationId })
      await prisma.cobroAlVencer.update({ where: { id: apunteId }, data: { purchaseId: compra.id } })
      const data = { cobroAlVencerId: apunteId, cobroSinLaDuena: true, importeMaximoCents: 57884 }
      await prisma.hybridPurchase.update({ where: { id: compra.id }, data })
      return { ...compra, apunteId }
    }
    const apunteDe = (id: string) =>
      prisma.cobroAlVencer.findUniqueOrThrow({ where: { id }, select: { estado: true, revision: true, purchaseId: true } })
    const renglones = (entityId: string) =>
      prisma.activityLog.findMany({
        where: { entity: 'CobroAlVencer', entityId },
        select: { action: true, staffId: true, data: true },
        take: 5,
      })
    const vencido = (motivo: string, purchaseId: string) => [
      { action: 'COBRO_AL_VENCER_VENCIDO', staffId: null, data: { motivo, purchaseId } },
    ]

    it.each(['PAID', 'PAYMENT_PENDING'])(
      'la de una tarjeta guardada (%s): cerrarCompraDeApunte contesta CERRADA y el apunte se lo deja a quien la llamó',
      async status => {
        const { venueId } = await conCliente()
        const compra = await deApunte(venueId)
        const { id, apunteId } = compra
        await prisma.hybridPurchase.update({ where: { id }, data: { status: status as 'PAID' } })
        stripe.invoices.list = jest.fn(async () => ({ data: [compra.factura], has_more: false }))
        devolver(compra)
        cancelada(compra)
        await expect(cerrarCompraDeApunte(venueId, id, null)).resolves.toBe('CERRADA')
        expect(await estadoDe(id)).toBe('CANCELLED')
        expect(await cierres(id)).toEqual(CERRADA)
        expect(await apunteDe(apunteId)).toEqual({ estado: 'COBRANDO', revision: 1, purchaseId: id })
        expect(await renglones(apunteId)).toEqual([])
      },
      60_000,
    )

    // Se quedaba COBRANDO: «Tu plan» decía que se estaba cobrando, y ni «Pagar ahora» ni otra tarjeta entraban.
    it.each(['COBRANDO', 'FALLO', 'REVISAR'])(
      'la cierra el aviso de Stripe con su apunte en %s: queda VENCIDO, con un solo renglón y sin correo',
      async estado => {
        const { venueId } = await conCliente()
        const compra = await deApunte(venueId, estado)
        devolver(compra)
        cancelada(compra)
        const quedo = { estado: 'VENCIDO', revision: 2, purchaseId: compra.id }
        for (let aviso = 0; aviso < 2; aviso++) {
          await expect(avisoDeCancelada(compra)).resolves.toBe(true)
          expect(await estadoDe(compra.id)).toBe('CANCELLED')
          expect(await apunteDe(compra.apunteId)).toEqual(quedo)
          expect(await renglones(compra.apunteId)).toEqual(vencido('COMPRA_DEVUELTA', compra.id))
        }
        expect(await prisma.avisoDelPlan.count({ where: { venueId } })).toBe(0)
      },
      60_000,
    )

    // El barrido cierra la compra, pero sin corte (una cortesía ya la cubre) nadie más vence su apunte. Sin pagar no es una devuelta.
    it.each([
      ['devuelta', { estado: 'VENCIDO', revision: 2 }],
      ['sin pagar', { estado: 'FALLO', revision: 1 }],
    ])(
      'la cierra el barrido con una cortesía que ya la cubre (%s)',
      async (como, queda) => {
        const { venueId } = await conCliente()
        const compra = await deApunte(venueId, como === 'devuelta' ? 'COBRANDO' : 'FALLO')
        const { number } = mockVigente as { number: number }
        const fin = new Date(Date.now() - 4 * DIA)
        await darLocal(local(venueId, number, { planId: BASICO_P6, startsAt: new Date(fin.getTime() - 14 * DIA), endsAt: fin }))
        await darLocal(local(venueId, number, { tipo: 'CORTESIA' }))
        if (como === 'devuelta') devolver(compra)
        else {
          await prisma.hybridPurchase.update({ where: { id: compra.id }, data: { status: 'PAYMENT_PENDING' } })
          Object.assign(compra.factura, { status: 'open', amount_paid: 0, amount_remaining: 57884 })
        }
        cancelada(compra)
        conFacturas(compra)
        await expect(barrerNegocio(venueId, new Date())).resolves.toBe('SIGUE')
        expect(await estadoDe(compra.id)).toBe('CANCELLED')
        expect(await apunteDe(compra.apunteId)).toEqual({ ...queda, purchaseId: compra.id })
        expect(await renglones(compra.apunteId)).toEqual(como === 'devuelta' ? vencido('COMPRA_DEVUELTA', compra.id) : [])
      },
      60_000,
    )

    it('y ya puede guardar otra tarjeta', async () => {
      const { venueId, customer } = await conCliente()
      const compra = await deApunte(venueId)
      devolver(compra)
      cancelada(compra)
      await avisoDeCancelada(compra)
      await darLocal(local(venueId, (mockVigente as { number: number }).number, { tipo: 'CORTESIA', planId: BASICO_P6 }))
      const { revisionDeTarjeta, importeCents } = await prepararTarjeta(venueId, quien, { planId: BASICO_P6, intervalo: 'MONTHLY' })
      const { publicationId } = await contratoDe(compra.id)
      const metadata = {
        kind: 'COBRO_AL_VENCER',
        venueId,
        staffId: quien,
        planId: BASICO_P6,
        publicationId,
        intervalo: 'MONTHLY',
        importeCents: String(importeCents),
        revisionDeTarjeta: String(revisionDeTarjeta),
      }
      const id = unico('seti')
      mockConfirmadas.set(id, { id, status: 'succeeded', customer, payment_method: 'pm_otra', metadata })
      await expect(aplicarTarjeta(id, venueId)).resolves.toMatchObject({ aplicada: true, apunte: { estado: 'PENDIENTE' } })
    }, 60_000)

    it('con un plan nuevo encima cuya renovación se rechaza: lo que se cobra es la suscripción, y sale «No pudimos cobrar»', async () => {
      const { venueId } = await conCliente()
      await equipo(venueId)
      const devuelta = await deApunte(venueId)
      devolver(devuelta)
      cancelada(devuelta)
      await avisoDeCancelada(devuelta)
      const nueva = await comprar(venueId, BASICO_P6)
      // La compró hace un mes: su periodo terminó hace una hora.
      const end = Math.floor(Date.now() / 1000) - 3600
      const start = end - 30 * 86400
      nueva.factura.lines.data[0].period = { start, end }
      Object.assign(nueva.sub.items.data[0], { current_period_start: start, current_period_end: end })
      await expect(nueva.entregar()).resolves.toMatchObject({ status: 'ACTIVE' })
      const ahora = new Date()
      const correo = jest.spyOn(emailService, 'sendEmail').mockResolvedValue(true)
      try {
        await expect(avisosDelPlan.avisarRenovacionFallida(nueva.sub.id, ahora, new Date(end * 1000))).resolves.toBe(true)
        expect(correo.mock.calls.map(([c]) => String(c.text))).toEqual([expect.stringContaining('No pudimos cobrar tu tarjeta')])
      } finally {
        correo.mockRestore()
      }
      expect((await estadoDelPlan(venueId, ahora)).obligacion).toMatchObject({
        tipo: 'SUSCRIPCION',
        stripeSubscriptionId: nueva.sub.id,
        estado: 'FALLO',
      })
    }, 60_000)

    it('si la cierra el camino del apunte, el apunte lo deja él: su motivo y un solo renglón', async () => {
      const { venueId } = await conCliente()
      const compra = await deApunte(venueId)
      devolver(compra)
      cancelada(compra)
      await expect(cerrarCompraVencidaDeApunte(venueId, compra.id)).resolves.toEqual({ status: 'CANCELLED' })
      expect(await apunteDe(compra.apunteId)).toEqual({ estado: 'VENCIDO', revision: 2, purchaseId: compra.id })
      expect(await renglones(compra.apunteId)).toEqual(vencido('FUERA_DEL_PLAZO', compra.id))
    }, 60_000)

    // El plan que reemplazaba ya se canceló y su aviso le dejó el tope del equipo a esta compra: si nadie lo ajusta aquí, nadie más lo hace.
    it('una compra de campaña que reemplazaba otro plan también termina, y el equipo queda dentro de su tope', async () => {
      const venueId = await negocio()
      await equipo(venueId)
      const c = await compraDeBasico(venueId, { clasica: true, replaces: ['sub_vieja'] })
      await aprovisionar(venueId, c.purchaseId)
      const { charge } = payments.get(c.invoiceId)![0].payment
      charge.amount_refunded = charge.amount
      Object.assign(c.sub, { status: 'canceled' })
      await expect(reconcileHybridInvoice(venueId, c.purchaseId, c.invoiceId)).resolves.toEqual({ status: 'CANCELLED' })
      expect(await cierres(c.purchaseId)).toEqual(CERRADA)
      expect(await prisma.staffVenue.count({ where: { venueId, deactivatedBySeatCap: true } })).toBeGreaterThan(0)
    }, 60_000)

    const casoDe = (llave: string) => ({
      category: 'PLAN_FACTURA_PAGADA_SIN_ENTREGAR',
      stripeEventId: llave,
      amount: new Prisma.Decimal('578.84'),
    })

    it.each(['sin otro cobro', 'con otro cobro en proceso'])(
      'una de campaña ya cancelada, con $100 pagados con su saldo y lo de la tarjeta devuelto (%s)',
      async como => {
        const venueId = await negocio()
        const c = await compraDeBasico(venueId, { clasica: true })
        await aprovisionar(venueId, c.purchaseId)
        const factura = invoices.get(c.invoiceId)
        apuntar(factura.customer, 'adjustment', -10_000)
        Object.assign(factura, cobrar(factura.customer, c.invoiceId, factura.total))
        const cargo = conTarjeta(c.invoiceId.replace('in_', ''), factura.amount_paid)
        cargo.amount_refunded = cargo.amount
        const conOtro = como.startsWith('con otro')
        if (conOtro) renovar({ factura, sub: c.sub } as Compra, 'open')
        cancelada(c)
        conFacturas(c)
        if (conOtro)
          stripe.invoices.voidInvoice = jest
            .fn()
            .mockRejectedValue(Object.assign(new Error('cobrando'), { type: 'StripeInvalidRequestError' }))
        const conciliar = () => reconcileHybridInvoice(venueId, c.purchaseId, c.invoiceId)
        await expect(conciliar()).resolves.toMatchObject({ status: conOtro ? 'ENDED' : 'CANCELLED' })
        expect((await contratoDe(c.purchaseId)).endedAt).toBeInstanceOf(Date)
        // Con el otro cobro en proceso, como hoy: termina su acceso y la compra sigue abierta.
        expect(await estadoDe(c.purchaseId)).toBe(conOtro ? 'PAID' : 'CANCELLED')
        expect(await casos(venueId)).toEqual(
          conOtro ? [] : [{ ...casoDe(`factura-pagada-sin-entregar:${c.invoiceId}`), amount: new Prisma.Decimal('100') }],
        )
        if (!conOtro) await expect(conciliar()).rejects.toMatchObject({ code: 'HYBRID_DELIVERY_UNVERIFIED' })
      },
      60_000,
    )

    it('refund.failed con la compra ya terminada por esa devolución: abre su caso, uno solo, y sigue terminada', async () => {
      const { venueId } = await conCliente()
      await prisma.venue.update({ where: { id: venueId }, data: { conContratosNuevos: true } })
      const compra = await comprar(venueId, BASICO_P6)
      devolver(compra)
      cancelada(compra)
      await expect(avisoDeCancelada(compra)).resolves.toBe(true)
      const { charge } = payments.get(compra.factura.id)![0].payment
      charge.amount_refunded = 0
      const object = { id: unico('re'), amount: charge.amount, status: 'failed', payment_intent: null, charge: charge.id }
      for (let aviso = 0; aviso < 2; aviso++) {
        await expect(handleHybridStripeEvent({ type: 'refund.failed', data: { object } } as never)).resolves.toBe(true)
        expect(await casos(venueId)).toEqual([casoDe(`devolucion-fallida:${object.id}`)])
        expect(await estadoDe(compra.id)).toBe('CANCELLED')
      }
    }, 60_000)

    /** La renovación de esa compra, como la deja Stripe: la última factura de su suscripción. */
    const renovar = ({ factura, sub }: Pick<Compra, 'factura' | 'sub'>, status = 'paid') => {
      const key = unico('st').replace(/-/g, '')
      const [linea] = factura.lines.data
      const { end } = linea.period
      const renovacion = {
        ...factura,
        id: `in_${key}`,
        status,
        ...(status === 'paid' ? cobrar(factura.customer, `in_${key}`, linea.amount, true) : {}),
        lines: { has_more: false, data: [{ ...linea, id: `il_${key}`, period: { start: end, end: end + 30 * 86400 } }] },
      }
      invoices.set(renovacion.id, renovacion)
      const cargo = conTarjeta(key, status === 'paid' ? renovacion.amount_paid : 0)
      sub.latest_invoice = renovacion
      return { factura: renovacion, cargo }
    }

    /** Sus 12 meses de Básico, ya entregados, y encima el Grande al mes: $0 hoy, y lo que le sobra se queda a su favor en Stripe. */
    const conSobrante = async () => {
      const cliente = await conCliente()
      const vieja = await comprar(cliente.venueId, BASICO_P6, 'YEARLY')
      await vieja.entregar()
      const nueva = await comprar(cliente.venueId, GRANDE_P6)
      expect(nueva.factura).toMatchObject({ amount_paid: 0, ending_balance: -462_955 })
      return { ...cliente, vieja, nueva }
    }
    /** El caso de su saldo como está ahora en Stripe (uno por cada estado), por lo que ya no tiene respaldo. */
    const casoDelSaldo = (customer: string, pesos: string) => ({
      ...casoDe(`saldo-sin-respaldo:${libros.get(customer)![0].id}`),
      amount: new Prisma.Decimal(pesos),
    })

    // Codex, ronda 3 de P6, #1 y #2: ese saldo se quedaba en Stripe pagándole sus siguientes meses, y nadie se enteraba.
    describe('se devolvió el pago de donde salió su saldo a favor', () => {
      /** Va en su segundo mes, pagado con ese saldo, cuando se le devuelve lo que quedaba de los 12 meses. */
      const enSuSegundoMes = async () => {
        const compra = await conSobrante()
        const { venueId, customer, vieja, nueva } = compra
        empezoHace(nueva, 31)
        await expect(nueva.entregar()).resolves.toMatchObject({ status: 'ACTIVE' })
        const { factura: segunda } = renovar(nueva)
        expect(segunda).toMatchObject({ amount_paid: 0, ending_balance: -347_071 })
        const vuelta = () => otraVuelta(HORA, vieja.id, nueva.id)
        expect(await vuelta()).toMatchObject({ status: 'COMPLETED', lastIssue: null })
        expect(await casos(venueId)).toEqual([])

        devolver(vieja, 347_071)
        expect(await vuelta()).toMatchObject({ status: 'COMPLETED', lastIssue: null })
        const suCaso = casoDelSaldo(customer, '3470.71')
        expect(await casos(venueId)).toEqual([suCaso])
        return { ...compra, segunda, suCaso, vuelta }
      }

      it('ya entregada: la siguiente vuelta deja UN caso con lo que hay que quitar, su plan sigue, y otra vuelta no abre otro', async () => {
        const { venueId, customer, vivas, nueva, suCaso, vuelta } = await enSuSegundoMes()
        const { observedState } = await prisma.moneyAnomaly.findFirstOrThrow({ where: { venueId } })
        expect(observedState).toMatchObject({ cliente: customer, saldoAFavor: '3470.71' })
        expect(vivas()).toEqual([nueva.sub.id])
        expect(await estadoDelPlan(venueId, new Date())).toMatchObject({ manda: { planId: GRANDE_P6 } })
        await vuelta()
        expect(await casos(venueId)).toEqual([suCaso])
      }, 60_000)

      it.each(['nadie se lo quita: no le da plan', 'se lo quitan a tiempo: lo cobra su tarjeta y su plan sigue'])(
        'su siguiente mes, si %s',
        async como => {
          const { venueId, customer, nueva, segunda, suCaso, vuelta } = await enSuSegundoMes()
          const quitado = como.startsWith('se lo quitan')
          if (quitado) apuntar(customer, 'adjustment', 347_071)
          const { factura: tercera } = renovar({ factura: segunda, sub: nueva.sub })
          expect(tercera.amount_paid).toBe(quitado ? 115_884 : 0)
          expect(await vuelta()).toMatchObject({ status: 'COMPLETED', lastIssue: quitado ? null : 'HYBRID_TRANSFER_REVERSED' })
          // Stripe gastó una parte y lo demás sigue sin respaldo: otro estado de su saldo, otro caso.
          expect(await casos(venueId)).toEqual(quitado ? [suCaso] : [suCaso, casoDelSaldo(customer, '2311.87')])
          const eseMes = new Date(tercera.lines.data[0].period.start * 1000 + 10 * DIA)
          expect(await estadoDelPlan(venueId, eseMes)).toMatchObject({ manda: quitado ? { planId: GRANDE_P6 } : { fuente: 'NINGUNO' } })
        },
        60_000,
      )

      it('sin ninguna compra viva, vuelve meses después: al negarle otra compra nace su caso, una sola vez', async () => {
        const { venueId, customer, vieja, nueva } = await conSobrante()
        empezoHace(nueva, 120)
        await expect(nueva.entregar()).resolves.toMatchObject({ status: 'ACTIVE' })
        cancelada(nueva)
        await prisma.hybridContract.updateMany({ where: { venueId }, data: { endedAt: new Date(Date.now() - 90 * DIA) } })
        devolver(vieja)
        // El conciliador ya no la visita.
        await otraVuelta(HORA, vieja.id, nueva.id)
        expect(leerLibro).not.toHaveBeenCalled()
        for (let intento = 0; intento < 2; intento++) {
          await expect(comprar(venueId, BASICO_P6)).rejects.toMatchObject({ code: 'HYBRID_TRANSFER_REVERSED' })
          expect(await casos(venueId)).toEqual([casoDelSaldo(customer, '4629.55')])
        }
      }, 60_000)

      /** Contrata al mes una campaña de funciones sueltas, sin ningún plan (aquí se publica), en lugar de las que `reemplaza`. */
      const comprarCampana = async (venueId: string, centavos: number, ...reemplaza: string[]) => {
        const { publicationId, sub } = await compraDeBasico(await negocio(), { clasica: true, centavos })
        precios.set(sub.items.data[0].price.id, { centavos, dias: 30 })
        await prisma.hybridCampaign.updateMany({
          where: { publications: { some: { id: publicationId } } },
          data: { status: 'ACTIVE', currentPublicationId: publicationId },
        })
        const pedido = { lines: [{ publicationId }], replaceSubscriptionIds: reemplaza }
        return aceptar(venueId, hybridPurchaseView(await createHybridQuote(venueId, quien, pedido)))
      }

      // La regla es una sola para toda compra híbrida: sin su caso, Avoqado se enteraba hasta que ella quisiera contratar otra cosa.
      it('la de una campaña: el mes que ya pagó ese saldo deja de contar, y la siguiente vuelta deja UN caso', async () => {
        const { venueId, customer } = await conCliente()
        const vieja = await comprarCampana(venueId, 10_000)
        await vieja.entregar()
        const nueva = await comprarCampana(venueId, 2_000, vieja.sub.id)
        empezoHace(nueva, 31)
        await expect(nueva.entregar()).resolves.toMatchObject({ status: 'ACTIVE' })
        const { factura: segunda } = renovar(nueva)
        expect(segunda).toMatchObject({ amount_paid: 0, ending_balance: -5_999 })
        const vuelta = () => otraVuelta(HORA, nueva.id)
        const funcionesDeHoy = () => prisma.capabilityGrant.count({ where: { venueId, revokedAt: null, endsAt: { gt: new Date() } } })
        expect(await vuelta()).toMatchObject({ status: 'COMPLETED', lastIssue: null })
        expect(await funcionesDeHoy()).toBe(BASICO.length)
        expect(await casos(venueId)).toEqual([])

        devolver(vieja)
        for (let otra = 0; otra < 2; otra++) {
          expect(await vuelta()).toMatchObject({ status: 'COMPLETED', lastIssue: 'HYBRID_TRANSFER_REVERSED' })
          expect(await funcionesDeHoy()).toBe(0)
          expect(await casos(venueId)).toEqual([casoDelSaldo(customer, '59.99')])
        }
      }, 60_000)
    })

    // La entrega falló un mes y Stripe cobró la renovación: devolver sólo la primera dejaba ese dinero en Avoqado sin nadie que lo mirara.
    describe('si Stripe también le cobró una renovación', () => {
      it('termina, y ese dinero queda en UN caso con su factura', async () => {
        const { venueId } = await conCliente()
        const compra = await comprar(venueId, BASICO_P6)
        const { factura } = renovar(compra)
        devolver(compra)
        cancelada(compra)
        conFacturas(compra)
        for (let vuelta = 0; vuelta < 2; vuelta++) {
          await expect(reconcileHybridPurchase(venueId, compra.id)).resolves.toEqual({ status: 'CANCELLED' })
          expect(await cierres(compra.id)).toEqual(CERRADA)
          expect(await casos(venueId)).toEqual([casoDe(`factura-pagada-sin-entregar:${factura.id}`)])
        }
      }, 60_000)

      // Stripe no anula la factura abierta al cancelar la suscripción: pagada después, su aviso llega a una compra ya cerrada, que no
      // entrega ni abre caso.
      it('la renovación quedó abierta: se anula antes de terminar, y ya nadie la puede pagar', async () => {
        const { venueId } = await conCliente()
        const compra = await comprar(venueId, BASICO_P6)
        const { factura } = renovar(compra, 'open')
        devolver(compra)
        cancelada(compra)
        conFacturas(compra)
        await expect(reconcileHybridPurchase(venueId, compra.id)).resolves.toEqual({ status: 'CANCELLED' })
        expect(factura.status).toBe('void')
        expect(stripe.invoices.voidInvoice).toHaveBeenCalledTimes(1)
        expect(await casos(venueId)).toEqual([])
      }, 60_000)

      it.each(['al momento', 'después'])(
        'la paga justo mientras se anula: termina, y ese dinero queda en su caso (la lista de Stripe lo sabe %s)',
        async cuando => {
          const { venueId } = await conCliente()
          const compra = await comprar(venueId, BASICO_P6)
          const { factura } = renovar(compra, 'open')
          const [pago] = payments.get(compra.factura.id)!
          devolver(compra)
          cancelada(compra)
          conFacturas(compra)
          stripe.invoices.voidInvoice = jest.fn(async () => {
            Object.assign(factura, { status: 'paid' })
            const cargo = { ...pago.payment.charge, id: `${pago.payment.charge.id}r`, amount_refunded: 0 }
            payments.set(factura.id, [{ ...pago, payment: { ...pago.payment, charge: cargo } }])
            throw Object.assign(new Error('ya pagada'), { type: 'StripeInvalidRequestError' })
          })
          if (cuando === 'después') {
            const listar = stripe.invoices.list
            const vieja = { data: [{ ...factura }, compra.factura], has_more: false }
            stripe.invoices.list = jest.fn(async () => vieja)
            await expect(reconcileHybridPurchase(venueId, compra.id)).resolves.toMatchObject({ status: 'PAYMENT_REVERSED' })
            stripe.invoices.list = listar
          }
          await expect(reconcileHybridPurchase(venueId, compra.id)).resolves.toEqual({ status: 'CANCELLED' })
          expect(await casos(venueId)).toEqual([casoDe(`factura-pagada-sin-entregar:${factura.id}`)])
        },
        60_000,
      )

      it.each(['cancelada', 'viva'])(
        'la renovación sí se entregó (%s): no se cierra por aquí, conserva su plan y no hay caso',
        async como => {
          const { venueId } = await conCliente()
          const compra = await comprar(venueId, BASICO_P6)
          const renovacion = renovar(compra)
          await expect(reconcileHybridInvoice(venueId, compra.id, renovacion.factura.id)).resolves.toMatchObject({ status: 'ACTIVE' })
          devolver(compra)
          if (como === 'cancelada') cancelada(compra)
          await expect(reconcileHybridPurchase(venueId, compra.id)).resolves.toMatchObject({ status: 'PAYMENT_REVERSED' })
          expect(cancelar).not.toHaveBeenCalled()
          expect(await estadoDe(compra.id)).toBe('PAID')
          const contrato = await contratoDe(compra.id)
          expect(contrato.endedAt).toBeNull()
          const suyas = await concesiones(contrato.id)
          expect(suyas.length).toBeGreaterThan(0)
          expect(suyas.every(g => !g.revokedAt)).toBe(true)
          expect(await casos(venueId)).toEqual([])
        },
        60_000,
      )

      // Haberse entregado alguna vez no es tener su dinero: se quedaba abierta para siempre, y ella no podía volver a contratar.
      it('la renovación se entregó y después se devolvieron las dos: termina, sin plan y sin caso, y la contrata otra vez', async () => {
        const { venueId, vivas } = await conCliente()
        const compra = await comprar(venueId, BASICO_P6)
        const { factura, cargo } = renovar(compra)
        const avisoDeLaRenovacion = () => reconcileHybridInvoice(venueId, compra.id, factura.id)
        await expect(avisoDeLaRenovacion()).resolves.toMatchObject({ status: 'ACTIVE' })
        devolver(compra)
        cargo.amount_refunded = cargo.amount
        cancelada(compra)
        conFacturas(compra)
        await expect(avisoDeLaRenovacion()).resolves.toMatchObject({ status: 'PAYMENT_REVERSED' })
        await expect(reconcileHybridPurchase(venueId, compra.id)).resolves.toEqual({ status: 'CANCELLED' })
        expect(await estadoDe(compra.id)).toBe('CANCELLED')
        expect(await cierres(compra.id)).toEqual(CERRADA)
        const contrato = await contratoDe(compra.id)
        expect(contrato.endedAt).toBeInstanceOf(Date)
        const suyas = await concesiones(contrato.id)
        expect(suyas.length).toBeGreaterThan(0)
        expect(suyas.every(g => g.revokedAt)).toBe(true)
        expect(await casos(venueId)).toEqual([])

        const otra = await comprar(venueId, BASICO_P6)
        await expect(otra.entregar()).resolves.toMatchObject({ status: 'ACTIVE' })
        expect(vivas()).toEqual([otra.sub.id])
      }, 60_000)

      it('la renovación se entregó y está en disputa: termina, con el caso que abrió la entrega y ninguno más', async () => {
        const { venueId } = await conCliente()
        const compra = await comprar(venueId, BASICO_P6)
        const { factura, cargo } = renovar(compra)
        const avisoDeLaRenovacion = () => reconcileHybridInvoice(venueId, compra.id, factura.id)
        await expect(avisoDeLaRenovacion()).resolves.toMatchObject({ status: 'ACTIVE' })
        cargo.disputed = true
        stripe.disputes.list.mockResolvedValue({ data: [{ status: 'needs_response' }], has_more: false })
        try {
          await expect(avisoDeLaRenovacion()).resolves.toMatchObject({ status: 'PAYMENT_REVERSED' })
          const { updatedAt } = await pagoDe(factura)
          const elDeLaEntrega = [casoDe(`factura-pagada-sin-entregar:${factura.id}:${updatedAt.toISOString()}`)]
          expect(await casos(venueId)).toEqual(elDeLaEntrega)
          devolver(compra)
          cancelada(compra)
          conFacturas(compra)
          await expect(reconcileHybridPurchase(venueId, compra.id)).resolves.toEqual({ status: 'CANCELLED' })
          expect(await casos(venueId)).toEqual(elDeLaEntrega)
        } finally {
          stripe.disputes.list.mockResolvedValue({ data: [], has_more: false })
        }
      }, 60_000)

      // El banco preguntó por el primer cobro: la entrega guardó su periodo sin nada devuelto. Devolverlo cierra esa consulta.
      it('el periodo guardado de la primera es de antes de su devolución: no cuenta, y termina en esa misma vuelta', async () => {
        const { venueId } = await conCliente()
        const compra = await comprar(venueId, BASICO_P6)
        const { cargo } = renovar(compra)
        payments.get(compra.factura.id)![0].payment.charge.disputed = true
        stripe.disputes.list.mockResolvedValueOnce({ data: [{ status: 'warning_needs_response' }], has_more: false })
        await expect(compra.entregar()).resolves.toMatchObject({ status: 'PAYMENT_REVERSED' })
        expect(Number((await pagoDe(compra.factura)).refundedAmount)).toBe(0)
        devolver(compra)
        cargo.amount_refunded = cargo.amount
        cancelada(compra)
        conFacturas(compra)
        stripe.disputes.list.mockResolvedValueOnce({ data: [{ status: 'warning_closed' }], has_more: false })
        await expect(reconcileHybridPurchase(venueId, compra.id)).resolves.toEqual({ status: 'CANCELLED' })
      }, 60_000)
    })

    // Comparado con todo lo pagado, crédito incluido, nunca salía «devuelta entera»: se entregaba un plan cuyo cobro ya no estaba.
    describe('si una parte la pagó con el crédito de su plan', () => {
      /** Su Básico va a media vigencia y compra el grande: con tarjeta, sólo la diferencia. */
      const conCredito = async () => {
        const { venueId, vivas } = await conCliente()
        const basico = await comprar(venueId, BASICO_P6)
        empezoHace(basico, 15)
        await expect(basico.entregar()).resolves.toMatchObject({ status: 'ACTIVE' })
        const compra = await comprar(venueId, GRANDE_P6)
        expect(Number(compra.quote.credit)).toBeCloseTo(289.42, 1)
        expect(compra.factura.amount_paid).toBe(115884 - Math.round(Number(compra.quote.credit) * 100))
        return { venueId, vivas, basico, compra }
      }

      it.each(['cancelada', 'viva', 'cancelada, y su composición no cuadra', 'viva, y su composición no cuadra'])(
        'devuelto lo de la tarjeta (%s): termina sin entregarse, su crédito queda en UN caso, sigue su Básico y lo compra otra vez',
        async como => {
          const { venueId, vivas, basico, compra } = await conCredito()
          if (como.includes('no cuadra')) {
            noCuadra(compra)
            await expect(compra.entregar()).rejects.toMatchObject({ code: 'HYBRID_DELIVERY_UNVERIFIED' })
          }
          devolver(compra)
          if (como.startsWith('cancelada')) cancelada(compra)
          await expect(compra.entregar()).resolves.toEqual({ status: 'CANCELLED' })
          if (como.startsWith('viva')) laCanceloAvoqado(compra)
          else expect(cancelar).not.toHaveBeenCalled()
          expect(await cierres(compra.id)).toEqual(CERRADA)
          expect(await prisma.hybridPaymentPeriod.count({ where: { stripeInvoiceId: compra.factura.id } })).toBe(0)
          expect(await casos(venueId)).toEqual([
            { ...casoDe(`factura-pagada-sin-entregar:${compra.factura.id}`), amount: new Prisma.Decimal(compra.quote.credit) },
          ])
          expect(vivas()).toEqual([basico.sub.id])
          expect((await contratoDe(basico.id)).endedAt).toBeNull()
          expect(await estadoDelPlan(venueId, new Date())).toMatchObject({ manda: { planId: BASICO_P6 } })

          const otra = await comprar(venueId, GRANDE_P6)
          expect(otra.quote).toMatchObject({ sources: [{ alreadyCredited: '0.00' }] })
          expect(Number(otra.quote.credit)).toBeCloseTo(Number(compra.quote.credit), 1)
          await expect(otra.entregar()).resolves.toMatchObject({ status: 'ACTIVE' })
          expect(vivas()).toEqual([otra.sub.id])
        },
        60_000,
      )

      it('con otro cobro en proceso en Stripe: ni se entrega ni termina; cuando ya se puede anular, termina, aunque la primera cancelación falle', async () => {
        const { venueId, compra } = await conCredito()
        const { factura } = renovar(compra, 'open')
        devolver(compra)
        conFacturas(compra)
        const anular = stripe.invoices.voidInvoice
        stripe.invoices.voidInvoice = jest
          .fn()
          .mockRejectedValue(Object.assign(new Error('cobrando'), { type: 'StripeInvalidRequestError' }))
        await expect(compra.entregar()).resolves.toEqual({ status: 'PAYMENT_REVERSED', issue: 'HYBRID_PAYMENT_REVERSED' })
        expect(await estadoDe(compra.id)).toBe('PAID')
        expect(await concesiones((await contratoDe(compra.id)).id)).toEqual([])
        expect(await casos(venueId)).toEqual([])
        expect(cancelar).not.toHaveBeenCalled()

        stripe.invoices.voidInvoice = anular
        cancelar.mockRejectedValueOnce(new Error('Stripe no contesta'))
        await expect(compra.entregar()).resolves.toMatchObject({ status: 'PAYMENT_REVERSED' })
        expect(factura.status).toBe('void')
        expect(await concesiones((await contratoDe(compra.id)).id)).toEqual([])
        expect(await casos(venueId)).toHaveLength(1)
        await expect(compra.entregar()).resolves.toEqual({ status: 'CANCELLED' })
        expect(await casos(venueId)).toHaveLength(1)
      }, 60_000)
    })

    it.each([
      ['devuelta entera', HORA + MINUTO, 0],
      ['3 días después de su plazo', HORA + 3 * DIA + MINUTO, 1],
    ])(
      'si Stripe falla al cancelarla (%s): sigue abierta, y cuando contesta, aunque sea un día después, termina',
      async (_, vencioHace, suCaso) => {
        const { venueId } = await conCliente()
        const compra = await comprar(venueId, BASICO_P6)
        if (suCaso) noCuadra(compra)
        else devolver(compra)
        conFacturas(compra)
        cancelar.mockRejectedValueOnce(new Error('Stripe no contesta'))
        expect(await otraVuelta(vencioHace, compra.id)).toMatchObject({ status: 'PAID' })
        expect(jest.requireMock('@/config/logger').default.warn).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({ purchaseId: compra.id, ...(suCaso ? {} : { stripeSubscriptionId: compra.sub.id }) }),
        )
        expect(await casos(venueId)).toHaveLength(suCaso)
        // Stripe tardó un día en contestar: ya no recuerda la llave de aquel intento, y cancelar se repite igual.
        const reloj = Date.now
        jest.spyOn(Date, 'now').mockImplementation(() => reloj() + DIA)
        try {
          expect(await otraVuelta(vencioHace, compra.id)).toMatchObject({ status: 'CANCELLED', lastIssue: null })
        } finally {
          jest.mocked(Date.now).mockRestore()
        }
        expect(cancelar).toHaveBeenCalledTimes(2)
        expect(await casos(venueId)).toHaveLength(suCaso)
      },
      60_000,
    )

    // Sin devolverla se quedaba abierta para siempre: ella leía «Ya hay una compra pendiente» y sólo se destrababa editando la base.
    describe('si nadie la devolvió: termina pasado su plazo, y su dinero se queda en su caso', () => {
      const escritos = (venueId: string) => prisma.activityLog.count({ where: { venueId } })

      it('cancelada en Stripe: un minuto antes sigue abierta; después termina, otra vuelta no escribe nada y otra compra se acepta', async () => {
        const { venueId, vivas } = await conCliente()
        const compra = await comprar(venueId, BASICO_P6)
        noCuadra(compra)
        cancelada(compra)
        conFacturas(compra)
        expect(await otraVuelta(HORA - MINUTO, compra.id)).toMatchObject({ status: 'PAID', lastIssue: 'HYBRID_DELIVERY_UNVERIFIED' })
        expect(await casos(venueId)).toEqual([])

        const suCaso = [casoDe(`factura-pagada-sin-entregar:${compra.factura.id}`)]
        expect(await otraVuelta(HORA + MINUTO, compra.id)).toMatchObject({ status: 'CANCELLED', lastIssue: null })
        expect(await cierres(compra.id)).toEqual(PASADO_SU_PLAZO)
        expect(await casos(venueId)).toEqual(suCaso)

        const antes = await escritos(venueId)
        await terminarCompraSinEntregar(venueId, compra.id)
        await otraVuelta(HORA + MINUTO, compra.id)
        expect(await escritos(venueId)).toBe(antes)
        expect(await casos(venueId)).toEqual(suCaso)
        expect(cancelar).not.toHaveBeenCalled()

        const otra = await comprar(venueId, BASICO_P6)
        await expect(otra.entregar()).resolves.toMatchObject({ status: 'ACTIVE' })
        expect(vivas()).toEqual([otra.sub.id])
      }, 60_000)

      it('viva en Stripe: nadie la toca hasta 3 días después; entonces Avoqado anula lo abierto, la cancela una vez y termina', async () => {
        const { venueId, vivas } = await conCliente()
        const compra = await comprar(venueId, BASICO_P6)
        const { factura: abierta } = renovar(compra, 'open')
        noCuadra(compra)
        conFacturas(compra)
        const suCaso = [casoDe(`factura-pagada-sin-entregar:${compra.factura.id}`)]
        expect(await otraVuelta(HORA + 3 * DIA - MINUTO, compra.id)).toMatchObject({ status: 'PAID' })
        expect(await casos(venueId)).toEqual(suCaso)
        expect(stripe.invoices.voidInvoice).not.toHaveBeenCalled()
        expect(cancelar).not.toHaveBeenCalled()

        for (let vuelta = 0; vuelta < 2; vuelta++) {
          expect(await otraVuelta(HORA + 3 * DIA + MINUTO, compra.id)).toMatchObject({ status: 'CANCELLED' })
          expect(abierta.status).toBe('void')
          laCanceloAvoqado(compra)
          expect(await cierres(compra.id)).toEqual(PASADO_SU_PLAZO)
          expect(await casos(venueId)).toEqual(suCaso)
        }

        const otra = await comprar(venueId, BASICO_P6)
        await expect(otra.entregar()).resolves.toMatchObject({ status: 'ACTIVE' })
        expect(vivas()).toEqual([otra.sub.id])
      }, 60_000)

      it.each(['cancelada', 'viva'])(
        'la de $0 cuyo crédito se perdió (%s): termina, con lo que le sobró en su caso; quitado ese saldo, la contrata otra vez',
        async como => {
          const { venueId, customer, vivas, vieja, nueva } = await conSobrante()
          devolver(vieja)
          conFacturas(nueva)
          const plazo = como === 'viva' ? HORA + 3 * DIA : HORA
          if (como === 'cancelada') cancelada(nueva)
          expect(await otraVuelta(plazo - MINUTO, nueva.id)).toMatchObject({ status: 'PAID', lastIssue: 'HYBRID_TRANSFER_REVERSED' })
          expect(cancelar).not.toHaveBeenCalled()
          const suCaso = [casoDelSaldo(customer, '4629.55')]
          expect(await casos(venueId)).toEqual(suCaso)
          expect(await otraVuelta(plazo + MINUTO, nueva.id)).toMatchObject({ status: 'CANCELLED' })
          if (como === 'viva') {
            laCanceloAvoqado(nueva)
            // Su saldo se revisa antes de terminarla: ya cerrada, nadie vuelve a visitarla.
            expect(leerLibro.mock.invocationCallOrder.at(-1)).toBeLessThan(cancelar.mock.invocationCallOrder[0])
          }
          expect(await cierres(nueva.id)).toEqual(PASADO_SU_PLAZO)

          const suyas = () => [...subscriptions.values()].filter(s => s.customer === customer).length
          const antes = suyas()
          await expect(comprar(venueId, GRANDE_P6)).rejects.toThrow('Un reembolso afectó el saldo transferido.')
          expect(suyas()).toBe(antes)
          expect(await casos(venueId)).toEqual(suCaso)
          apuntar(customer, 'adjustment', 462_955)
          const otra = await comprar(venueId, GRANDE_P6)
          await expect(otra.entregar()).resolves.toMatchObject({ status: 'ACTIVE' })
          expect(vivas()).toEqual([otra.sub.id])
        },
        60_000,
      )

      it('la que Avoqado no reconoció, ya cancelada: queda ligada a su suscripción, y una devolución suya que falle después abre su caso', async () => {
        const { venueId, id, sub, factura } = await noReconocida()
        await prisma.venue.update({ where: { id: venueId }, data: { conContratosNuevos: true } })
        cancelada({ sub })
        conFacturas({ sub })
        expect(await otraVuelta(HORA - MINUTO, id)).toMatchObject({ stripeSubscriptionId: null, lastIssue: 'HYBRID_PROVIDER_UNKNOWN' })
        expect(await otraVuelta(HORA + MINUTO, id)).toMatchObject({ status: 'CANCELLED', stripeSubscriptionId: sub.id })
        const amount = new Prisma.Decimal('578.85')
        const suCaso = { ...casoDe(`factura-pagada-sin-entregar:${factura.id}`), amount }
        expect(await casos(venueId)).toEqual([suCaso])

        const { charge } = payments.get(factura.id)![0].payment
        const object = { id: unico('re'), amount: charge.amount, status: 'failed', payment_intent: null, charge: charge.id }
        await expect(handleHybridStripeEvent({ type: 'refund.failed', data: { object } } as never)).resolves.toBe(true)
        expect(await casos(venueId)).toEqual([suCaso, { ...casoDe(`devolucion-fallida:${object.id}`), amount }])
      }, 60_000)

      it('la que Avoqado no reconoció y nadie pagó (`incomplete_expired`): termina sin ningún caso', async () => {
        const { venueId, id, sub, factura } = await noReconocida()
        Object.assign(sub, { status: 'incomplete_expired' })
        Object.assign(factura, { status: 'void', amount_paid: 0 })
        conFacturas({ sub })
        expect(await otraVuelta(HORA + MINUTO, id)).toMatchObject({ status: 'CANCELLED', stripeSubscriptionId: sub.id })
        expect(await cierres(id)).toEqual(PASADO_SU_PLAZO)
        expect(await casos(venueId)).toEqual([])
      }, 60_000)

      // 🔴 Viva y con su plan corriendo: es la que nunca se debe cancelar.
      it.each([
        ['terminó hace 2 días: todavía le da plan y no se cierra', 62, 'PAID'],
        ['terminó hace 4 días, con el aviso de su devolución perdido: termina', 64, 'CANCELLED'],
      ])(
        'su renovación se entregó y %s',
        async (_, empezo, queda) => {
          const { venueId } = await conCliente()
          const compra = await comprar(venueId, BASICO_P6)
          empezoHace(compra, empezo)
          const { factura, cargo } = renovar(compra)
          await expect(reconcileHybridInvoice(venueId, compra.id, factura.id)).resolves.toMatchObject({ status: 'ACTIVE' })
          cargo.amount_refunded = queda === 'CANCELLED' ? cargo.amount : 0
          noCuadra(compra)
          conFacturas(compra)
          expect(await otraVuelta(HORA + 3 * DIA + MINUTO, compra.id)).toMatchObject({ status: queda })
          expect(await casos(venueId)).toEqual([casoDe(`factura-pagada-sin-entregar:${compra.factura.id}`)])
          if (queda === 'CANCELLED') return laCanceloAvoqado(compra)
          expect(cancelar).not.toHaveBeenCalled()
          const contrato = await contratoDe(compra.id)
          expect(contrato.endedAt).toBeNull()
          const suyas = await concesiones(contrato.id)
          expect(suyas.length).toBeGreaterThan(0)
          expect(suyas.every(g => !g.revokedAt && g.endsAt! > new Date())).toBe(true)
        },
        60_000,
      )

      it.each(['cancelada', 'viva'])(
        'una de campaña (%s) se queda como hoy: sólo se lee su saldo',
        async como => {
          const venueId = await negocio()
          const c = await compraDeBasico(venueId, { clasica: true })
          await aprovisionar(venueId, c.purchaseId)
          const factura = invoices.get(c.invoiceId)
          factura.amount_paid = factura.total
          factura.lines.data[0].amount += 100
          if (como === 'cancelada') cancelada(c)
          conFacturas(c)
          expect(await otraVuelta(HORA + 3 * DIA + MINUTO, c.purchaseId)).toMatchObject({ status: 'PAID' })
          expect(leerLibro.mock.calls.map(([de]) => de)).toEqual([factura.customer])
          expect(cancelar).not.toHaveBeenCalled()
          expect(await cierres(c.purchaseId)).toEqual([])
          expect(await casos(venueId)).toEqual([])
        },
        60_000,
      )

      it('la de una tarjeta guardada: vence su apunte, el equipo queda dentro de su tope y su primera factura tiene caso aunque nadie lo abriera', async () => {
        const { venueId } = await conCliente()
        await equipo(venueId)
        const compra = await deApunte(venueId)
        cancelada(compra)
        conFacturas(compra)
        await prisma.hybridPurchase.update({ where: { id: compra.id }, data: { paymentExpiresAt: new Date(Date.now() - 2 * HORA) } })
        await terminarCompraSinEntregar(venueId, compra.id)
        expect(await cierres(compra.id)).toEqual(PASADO_SU_PLAZO)
        expect(await casos(venueId)).toEqual([casoDe(`factura-pagada-sin-entregar:${compra.factura.id}`)])
        expect(await apunteDe(compra.apunteId)).toEqual({ estado: 'VENCIDO', revision: 2, purchaseId: compra.id })
        expect(await renglones(compra.apunteId)).toEqual(vencido('COMPRA_SIN_ENTREGAR', compra.id))
        expect(await prisma.staffVenue.count({ where: { venueId, deactivatedBySeatCap: true } })).toBeGreaterThan(0)
      }, 60_000)

      it('si una truena, la siguiente del lote también termina', async () => {
        const [una, otra] = [await conCliente(), await conCliente()]
        const [laQueTruena, laSiguiente] = [await comprar(una.venueId, BASICO_P6), await comprar(otra.venueId, BASICO_P6)]
        for (const compra of [laQueTruena, laSiguiente]) {
          noCuadra(compra)
          cancelada(compra)
        }
        conFacturas(laSiguiente)
        const listar = stripe.invoices.list
        stripe.invoices.list = jest.fn(async (params: { subscription: string }) => {
          if (params.subscription === laQueTruena.sub.id) throw new Error('Stripe no contesta')
          return listar(params)
        })
        expect(await otraVuelta(HORA + MINUTO, laQueTruena.id, laSiguiente.id)).toMatchObject({ status: 'CANCELLED' })
        expect(await estadoDe(laQueTruena.id)).toBe('PAID')
      }, 60_000)

      it('si no se puede leer el saldo de una: igual termina, y la siguiente del lote deja su caso', async () => {
        const { customer, venueId } = await conCliente()
        const compra = await comprar(venueId, BASICO_P6)
        noCuadra(compra)
        cancelada(compra)
        conFacturas(compra)
        const otra = await conSobrante()
        await otra.nueva.entregar()
        devolver(otra.vieja)
        leerLibro.mockClear()
        leerLibro.mockRejectedValueOnce(new Error('Stripe no contesta'))
        await otraVuelta(HORA + MINUTO, compra.id, otra.nueva.id)
        expect(leerLibro.mock.calls.map(([de]) => de)).toEqual([customer, otra.customer])
        expect(jest.requireMock('@/config/logger').default.warn).toHaveBeenCalledWith(
          expect.stringContaining('saldo a favor'),
          expect.objectContaining({ venueId, purchaseId: compra.id }),
        )
        expect(await estadoDe(compra.id)).toBe('CANCELLED')
        expect(await casos(otra.venueId)).toEqual([casoDelSaldo(otra.customer, '4629.55')])
      }, 60_000)

      it.each(['de campaña', 'que todavía no cumple su plazo'])(
        'una %s no espera a nadie: ni pide el candado',
        async cual => {
          const { venueId } = await conCliente()
          const deCampana = cual === 'de campaña'
          const id = deCampana ? (await compraDeBasico(venueId, { clasica: true })).purchaseId : (await comprar(venueId, BASICO_P6)).id
          if (deCampana) await prisma.hybridPurchase.update({ where: { id }, data: { paymentExpiresAt: new Date(Date.now() - 9 * DIA) } })
          await conCandadoDeLaEntrega(id, () =>
            Promise.race([
              terminarCompraSinEntregar(venueId, id),
              new Promise((_, no) => setTimeout(() => no(new Error('esperó el candado de la entrega')), 5_000).unref()),
            ]),
          )
        },
        60_000,
      )

      /** Hasta que `algo` se quede esperando un candado (o termine). */
      const queEspere = async (algo: Promise<unknown>) => {
        let termino = false
        const fin = () => (termino = true)
        algo.then(fin, fin)
        const esperando = () => prisma.$queryRaw<object[]>`
          SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
            AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`
        while (!termino && !(await esperando()).length) await new Promise(ya => setTimeout(ya, 50))
      }

      it('mientras una entrega corre, esta salida la espera: se entrega, y no la cierra', async () => {
        const { venueId } = await conCliente()
        const compra = await comprar(venueId, BASICO_P6)
        cancelada(compra)
        conFacturas(compra)
        await prisma.hybridPurchase.update({ where: { id: compra.id }, data: { paymentExpiresAt: new Date(Date.now() - 2 * HORA) } })
        const listar = stripe.invoicePayments.list
        let seguir = () => {}
        const leyendo = new Promise<void>(empezo => {
          stripe.invoicePayments.list = jest.fn(async (...params: unknown[]) => {
            stripe.invoicePayments.list = listar
            empezo()
            await new Promise<void>(ya => (seguir = ya))
            return listar(...params)
          })
        })
        const entrega = compra.entregar()
        await leyendo
        const salida = terminarCompraSinEntregar(venueId, compra.id)
        await queEspere(salida)
        seguir()
        await expect(entrega).resolves.toMatchObject({ status: 'ACTIVE' })
        await salida
        expect(await estadoDe(compra.id)).toBe('COMPLETED')
        expect(await casos(venueId)).toEqual([])
      }, 60_000)

      describe('con una disputa', () => {
        const conDisputa = async (status: string, hacer: () => Promise<void>) => {
          stripe.disputes.list.mockResolvedValue({ data: [{ status }], has_more: false })
          try {
            await hacer()
          } finally {
            stripe.disputes.list.mockResolvedValue({ data: [], has_more: false })
          }
        }
        /** Stripe avisa cómo se cerró la disputa de ese cobro (la misma, siempre). */
        const seCierra = (charge: { id: string; amount: number }, status: string) =>
          handleHybridStripeEvent({
            type: 'charge.dispute.closed',
            data: { object: { id: `dp_${charge.id}`, amount: charge.amount, status, charge: charge.id } },
          } as never)

        it.each([
          ['needs_response', 'abierto'],
          ['lost', 'ya cerrado por una persona'],
        ])(
          '%s: termina con el único caso que abrió la entrega; si después se gana, abre otro (el primero, %s)',
          async (status, primero) => {
            const { venueId } = await conCliente()
            const compra = await comprar(venueId, BASICO_P6)
            const { charge } = payments.get(compra.factura.id)![0].payment
            charge.disputed = true
            cancelada(compra)
            conFacturas(compra)
            await conDisputa(status, async () => {
              await expect(compra.entregar()).resolves.toMatchObject({ status: 'PAYMENT_REVERSED' })
              const suCaso = await casos(venueId)
              expect(suCaso).toHaveLength(1)
              await expect(seCierra(charge, 'won')).resolves.toBe(true)
              expect(await casos(venueId)).toEqual(suCaso)
              expect(await otraVuelta(HORA - MINUTO, compra.id)).toMatchObject({ status: 'PAID' })
              expect(await otraVuelta(HORA + MINUTO, compra.id)).toMatchObject({ status: 'CANCELLED' })
              expect(await cierres(compra.id)).toEqual(PASADO_SU_PLAZO)
              expect(await casos(venueId)).toEqual(suCaso)

              for (const nada of ['lost', 'warning_closed']) {
                await expect(seCierra(charge, nada)).resolves.toBe(true)
                expect(await casos(venueId)).toEqual(suCaso)
              }
              const { id, amount } = await prisma.moneyAnomaly.findFirstOrThrow({ where: { venueId } })
              if (primero !== 'abierto')
                await closeMoneyCase({ id, tipo: 'EXPLICADO', texto: 'Se perdió', montoVisto: amount!.toFixed(2), staffId: quien })
              const antes = await escritos(venueId)
              for (let aviso = 0; aviso < 2; aviso++) {
                await expect(seCierra(charge, 'won')).resolves.toBe(true)
                expect(await casos(venueId)).toEqual([...suCaso, casoDe(`disputa-ganada:dp_${charge.id}`)])
              }
              expect(await estadoDe(compra.id)).toBe('CANCELLED')
              expect(await escritos(venueId)).toBe(antes)
            })
          },
          60_000,
        )

        it('la que se gana mientras la compra termina: su aviso esperaba el candado, y su caso nace una sola vez', async () => {
          const { venueId } = await conCliente()
          const compra = await comprar(venueId, BASICO_P6)
          const { charge } = payments.get(compra.factura.id)![0].payment
          const { aviso } = await conCandadoDeLaEntrega(compra.id, async () => {
            const aviso = seCierra(charge, 'won')
            await queEspere(aviso)
            await cerrarIntentoEnLaBase(venueId, compra.id, null, false, { providerClosed: true, sinNadaEnStripe: false, devuelta: false })
            return { aviso }
          })
          await expect(aviso).resolves.toBe(true)
          const suCaso = [casoDe(`disputa-ganada:dp_${charge.id}`)]
          expect(await casos(venueId)).toEqual(suCaso)
          await expect(seCierra(charge, 'won')).resolves.toBe(true)
          expect(await casos(venueId)).toEqual(suCaso)
        }, 60_000)

        it('la que se gana de una compra de campaña ya terminada, o de un plan clásico: ningún caso', async () => {
          const venueId = await negocio()
          const c = await compraDeBasico(venueId, { clasica: true })
          await aprovisionar(venueId, c.purchaseId)
          const { charge } = payments.get(c.invoiceId)![0].payment
          charge.amount_refunded = charge.amount
          cancelada(c)
          await expect(reconcileHybridInvoice(venueId, c.purchaseId, c.invoiceId)).resolves.toEqual({ status: 'CANCELLED' })
          await expect(seCierra(charge, 'won')).resolves.toBe(true)
          invoices.get(c.invoiceId).parent = { subscription_details: { subscription: 'sub_clasica' } }
          await expect(seCierra(charge, 'won')).resolves.toBe(false)
          expect(await casos(venueId)).toEqual([])
        }, 60_000)
      })
    })

    // «El pago ya fue confirmado» protege el dinero que Avoqado tiene. Sólo la cierran sus dos salidas (devuelta, o pasado su plazo), y
    // nunca una entregada.
    it.each(['PAID', 'DELIVERING', 'COMPLETED'] as const)('el candado de una compra %s', async status => {
      for (const devuelta of [true, false]) {
        const { venueId } = await conCliente()
        const { id } = await comprar(venueId, BASICO_P6)
        await prisma.hybridPurchase.update({ where: { id }, data: { status } })
        const cerrar = (salida?: boolean) =>
          cerrarIntentoEnLaBase(venueId, id, null, false, { providerClosed: true, sinNadaEnStripe: false, devuelta: salida })
        const YA_PAGADA = { code: 'HYBRID_ALREADY_PAID' }
        await expect(cerrar()).rejects.toMatchObject(YA_PAGADA)
        if (status === 'COMPLETED') await expect(cerrar(devuelta)).rejects.toMatchObject(YA_PAGADA)
        else await expect(cerrar(devuelta)).resolves.toEqual({ status: 'CANCELLED' })
        expect(await estadoDe(id)).toBe(status === 'COMPLETED' ? status : 'CANCELLED')
      }
    })
  })

  // B4 P6: `cancelHybridPurchase` (la API y el MCP) sobre la compra que cobra una tarjeta guardada.
  describe('cancelar a mano la compra sin pagar de una tarjeta guardada', () => {
    /** Su plan terminó hace 4 min (`fin`) y su tarjeta guardada quedó en `estado`, con la factura de su compra sin pagar. */
    const sinPagar = async (estado: string) => {
      const { venueId, customer, vivas } = await conCliente()
      const compra = await comprar(venueId, BASICO_P6)
      const fin = new Date(Date.now() - 4 * 60_000)
      const { number } = mockVigente as { number: number }
      await darLocal(local(venueId, number, { planId: BASICO_P6, startsAt: new Date(fin.getTime() - 30 * DIA), endsAt: fin }))
      const { publicationId } = await prisma.hybridContract.findFirstOrThrow({ where: { purchaseId: compra.id } })
      const { id: apunteId } = await apunte(venueId, { estado, planId: BASICO_P6, publicationId })
      await prisma.cobroAlVencer.update({ where: { id: apunteId }, data: { purchaseId: compra.id, ofertaNumero: number } })
      await prisma.hybridPurchase.update({
        where: { id: compra.id },
        data: { status: 'PAYMENT_PENDING', cobroAlVencerId: apunteId, cobroSinLaDuena: true, importeMaximoCents: 57884 },
      })
      Object.assign(compra.factura, {
        status: 'open',
        amount_paid: 0,
        amount_remaining: 57884,
        hosted_invoice_url: 'https://stripe.test/i',
      })
      Object.assign(compra.sub, { status: 'incomplete' })
      stripe.invoices.voidInvoice = jest.fn(async (id: string) => Object.assign(invoices.get(id), { status: 'void' }))
      await expect(cancelHybridPurchase(venueId, compra.id, quien)).resolves.toEqual({ status: 'CANCELLED' })
      return { venueId, customer, vivas, compra, fin, apunteId }
    }
    const apunteDe = (id: string) => prisma.cobroAlVencer.findUniqueOrThrow({ where: { id }, select: { estado: true, purchaseId: true } })
    const compras = (venueId: string) => prisma.hybridPurchase.count({ where: { venueId, status: { not: 'QUOTED' } } })

    it.each([
      ['COBRANDO', 'VENCIDO'],
      ['FALLO', 'FALLO'],
      ['REVISAR', 'REVISAR'],
    ])(
      '%s: nadie le vuelve a cobrar solo, y a los 3 días queda VENCIDO y en Gratis',
      async (estado, queda) => {
        const { venueId, vivas, compra, fin, apunteId } = await sinPagar(estado)
        expect(await apunteDe(apunteId)).toEqual({ estado: queda, purchaseId: compra.id })
        for (const cuando of [new Date(), new Date(fin.getTime() + DIA)]) {
          await cobrarApuntesVencidos(cuando)
          await reconcileHybridPurchase(venueId, compra.id)
          await barrerNegocio(venueId, cuando)
          expect(await compras(venueId)).toBe(1)
          expect(await apunteDe(apunteId)).toEqual({ estado: queda, purchaseId: compra.id })
        }
        const corte = new Date(fin.getTime() + 3 * DIA + 60_000)
        await expect(barrerNegocio(venueId, corte)).resolves.toBe('A_GRATIS')
        await cobrarApuntesVencidos(corte)
        expect(await apunteDe(apunteId)).toEqual({ estado: 'VENCIDO', purchaseId: compra.id })
        expect(await compras(venueId)).toBe(1)
        expect(vivas()).toEqual([])
      },
      60_000,
    )

    it.each(['FALLO', 'REVISAR'])(
      '%s: «Pagar ahora» le abre otra compra',
      async estado => {
        const { venueId } = await sinPagar(estado)
        const pago = await pagarAhora(venueId, quien, unico('llave'))
        expect(pago).toMatchObject({ tipo: 'COMPRA' })
        if (pago.tipo === 'COMPRA') ids.purchases.push(pago.quoteId)
      },
      60_000,
    )

    it('COBRANDO: «Pagar ahora» ya no dice que se está cobrando, y no queda nada por cobrar', async () => {
      const { venueId, apunteId, compra } = await sinPagar('COBRANDO')
      await expect(pagarAhora(venueId, quien, unico('llave'))).rejects.toMatchObject({ code: 'SIN_COBRO_PENDIENTE' })
      expect((await estadoDelPlan(venueId, new Date())).obligacion).toBeNull()
      expect(
        await prisma.activityLog.findMany({
          where: { entity: 'CobroAlVencer', entityId: apunteId },
          select: { action: true, staffId: true, data: true },
          take: 5,
        }),
      ).toEqual([{ action: 'COBRO_AL_VENCER_VENCIDO', staffId: quien, data: { motivo: 'COMPRA_CANCELADA', purchaseId: compra.id } }])
    }, 60_000)

    // La pasada que la cobra cotizó dos veces: la primera cotización no se pudo aceptar y quedó viva.
    it('COBRANDO: cancelar una cotización vieja de esa tarjeta no termina el cobro de otra compra', async () => {
      const { venueId } = await conCliente()
      const vieja = await cotizarPlan(venueId, quien, { planId: BASICO_P6, intervalo: 'MONTHLY' })
      ids.purchases.push(vieja.id)
      const { id: purchaseId } = await comprar(venueId, BASICO_P6)
      const { publicationId } = await prisma.hybridContract.findFirstOrThrow({ where: { purchaseId } })
      const { id: apunteId } = await apunte(venueId, { estado: 'COBRANDO', planId: BASICO_P6, publicationId })
      await prisma.cobroAlVencer.update({ where: { id: apunteId }, data: { purchaseId } })
      await prisma.hybridPurchase.update({ where: { id: purchaseId }, data: { cobroAlVencerId: apunteId } })
      await prisma.hybridPurchase.update({ where: { id: vieja.id, status: 'QUOTED' }, data: { cobroAlVencerId: apunteId } })
      await expect(cancelHybridPurchase(venueId, vieja.id, quien)).resolves.toEqual({ status: 'CANCELLED' })
      expect(await apunteDe(apunteId)).toEqual({ estado: 'COBRANDO', purchaseId })
      expect(await prisma.activityLog.count({ where: { venueId, action: 'COBRO_AL_VENCER_VENCIDO' } })).toBe(0)
    }, 60_000)

    it.each(['COBRANDO', 'FALLO', 'REVISAR'])(
      '%s: «Quitar tarjeta» contesta y deja contratar',
      async estado => {
        const { venueId } = await sinPagar(estado)
        await expect(quitarTarjeta(venueId, quien)).resolves.toMatchObject({ quitada: estado !== 'COBRANDO' })
        await expect((await comprar(venueId, BASICO_P6)).entregar()).resolves.toMatchObject({ status: 'ACTIVE' })
      },
      60_000,
    )

    it.each(['COBRANDO', 'FALLO', 'REVISAR'])(
      '%s: contratar otro plan se entrega, sin quitar la tarjeta antes',
      async estado => {
        const { venueId, vivas } = await sinPagar(estado)
        const otra = await comprar(venueId, GRANDE_P6)
        await expect(otra.entregar()).resolves.toMatchObject({ status: 'ACTIVE' })
        expect(vivas()).toEqual([otra.sub.id])
      },
      60_000,
    )
  })

  // Medido: de 12 meses de Básico a Pro al mes, $0 hoy y la suscripción nueva nace sin tarjeta. Al acabarse su saldo a favor, «No pudimos
  // cobrar», con una tarjeta buena que ya nos había dado.
  describe('la que el crédito cubre entera se queda con la tarjeta de la que reemplaza', () => {
    /** Su Básico de 12 meses ya entregado y la compra del Grande en $0, todavía sin entregar. */
    const enCeros = async (antes: (venueId: string) => Promise<unknown> = async () => undefined) => {
      const { venueId, vivas } = await conCliente()
      const vieja = await comprar(venueId, BASICO_P6, 'YEARLY')
      await vieja.entregar()
      await antes(venueId)
      const nueva = await comprar(venueId, GRANDE_P6)
      expect(nueva.quote).toMatchObject({ credit: '5788.39', dueNow: '0.00', creditBalanceAfter: '4629.55' })
      expect(nueva.aviso).toBe('Te quedan $4,629.55 a favor: se descuentan de tus siguientes cobros')
      expect(nueva.sub.default_payment_method).toBeNull()
      const suya = vieja.sub.default_payment_method
      expect(suya).toMatch(/^pm_/)
      return { venueId, vivas, vieja, nueva, suya }
    }
    /** Lo que quedó en la bitácora de la tarjeta que se le puso. */
    const enBitacora = (venueId: string) =>
      prisma.activityLog.findMany({
        where: { venueId, action: 'TARJETA_DEL_PLAN_HEREDADA' },
        select: { staffId: true, entity: true, entityId: true, data: true },
        take: 5,
      })
    type EnCeros = Awaited<ReturnType<typeof enCeros>>
    const suRenglon = ({ vieja, nueva, suya }: EnCeros) => ({
      staffId: null,
      entity: 'HybridPurchase',
      entityId: nueva.id,
      data: {
        stripePaymentMethodId: suya,
        last4: visible(suya).last4,
        stripeSubscriptionId: nueva.sub.id,
        deLaSuscripcion: vieja.sub.id,
      },
    })

    it('se la pone ANTES de cancelar la vieja, una sola vez, y queda en la bitácora de cuál viene', async () => {
      const compra = await enCeros()
      const { venueId, vivas, nueva, suya } = compra
      await expect(nueva.entregar()).resolves.toMatchObject({ status: 'ACTIVE' })
      expect(nueva.sub.default_payment_method).toBe(suya)
      expect(vivas()).toEqual([nueva.sub.id])
      expect(actualizar.mock.invocationCallOrder[0]).toBeLessThan(cancelar.mock.invocationCallOrder[0])
      await expect(nueva.entregar()).resolves.toMatchObject({ status: 'ACTIVE' })
      expect(actualizar).toHaveBeenCalledTimes(1)
      expect(await enBitacora(venueId)).toEqual([suRenglon(compra)])
    }, 60_000)

    it('también si la había quitado: se la dice antes de confirmar, y es la misma que queda puesta', async () => {
      const { vivas, nueva, suya } = await enCeros(async venueId =>
        expect(await quitarTarjeta(venueId, quien)).toMatchObject({ quitada: true }),
      )
      expect(nueva.paymentCard).toEqual(visible(suya))
      await expect(nueva.entregar()).resolves.toMatchObject({ status: 'ACTIVE' })
      expect(visible(nueva.sub.default_payment_method)).toEqual(nueva.paymentCard)
      expect(vivas()).toEqual([nueva.sub.id])
    }, 60_000)

    it('marcó otra «Predeterminado» antes de comprar: se le dice ésa, y la entrega no la fija (Stripe la usa sola)', async () => {
      const { venueId, customer, vivas } = await conCliente()
      const vieja = await comprar(venueId, BASICO_P6, 'YEARLY')
      await vieja.entregar()
      vieja.sub.default_payment_method = null
      mockPredeterminadas.set(customer, 'pm_marcada_4444')
      const nueva = await comprar(venueId, GRANDE_P6)
      expect(nueva).toMatchObject({ quote: { dueNow: '0.00' }, paymentCard: visible('pm_marcada_4444') })
      await expect(nueva.entregar()).resolves.toMatchObject({ status: 'ACTIVE' })
      expect(vivas()).toEqual([nueva.sub.id])
      expect(nueva.sub.default_payment_method).toBeNull()
      expect(actualizar).not.toHaveBeenCalled()
      expect(await enBitacora(venueId)).toEqual([])
    }, 60_000)

    it('si ya trae una, no se toca', async () => {
      const { venueId, nueva } = await enCeros()
      nueva.sub.default_payment_method = 'pm_otra'
      await expect(nueva.entregar()).resolves.toMatchObject({ status: 'ACTIVE' })
      expect(nueva.sub.default_payment_method).toBe('pm_otra')
      expect(actualizar).not.toHaveBeenCalled()
      expect(await enBitacora(venueId)).toEqual([])
    }, 60_000)

    // Stripe no deja cambiarle la tarjeta a una ya cancelada: la compra pagada se reintentaría para siempre.
    it('si Stripe ya la canceló, no se le pone: se entrega igual', async () => {
      const { venueId, nueva } = await enCeros()
      nueva.sub.status = 'canceled'
      await expect(nueva.entregar()).resolves.toMatchObject({ status: 'ACTIVE' })
      expect(actualizar).not.toHaveBeenCalled()
      expect(await enBitacora(venueId)).toEqual([])
    }, 60_000)

    it('con un cobro hecho no se toca, aunque Stripe todavía no le guarde la tarjeta', async () => {
      const { venueId } = await conCliente()
      await (await comprar(venueId, BASICO_P6)).entregar()
      const nueva = await comprar(venueId, GRANDE_P6)
      expect(nueva).toMatchObject({ factura: { amount_paid: 58001 }, paymentCard: undefined })
      nueva.sub.default_payment_method = null
      await expect(nueva.entregar()).resolves.toMatchObject({ status: 'ACTIVE' })
      expect(actualizar).not.toHaveBeenCalled()
    }, 60_000)

    it('si esa tarjeta ya no existe en Stripe, se registra y la entrega sigue', async () => {
      const { warn } = jest.requireMock('@/config/logger').default
      const { venueId, vivas, nueva, suya } = await enCeros()
      actualizar.mockRejectedValueOnce(Object.assign(new Error('No such PaymentMethod'), { code: 'resource_missing' }))
      await expect(nueva.entregar()).resolves.toMatchObject({ status: 'ACTIVE' })
      expect(nueva.sub.default_payment_method).toBeNull()
      expect(vivas()).toEqual([nueva.sub.id])
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('ya no existe'), expect.objectContaining({ paymentMethodId: suya }))
      expect(await enBitacora(venueId)).toEqual([])
    }, 60_000)

    it('con cualquier otro error no se cancela la vieja; al reintentar, la hereda y se entrega', async () => {
      const compra = await enCeros()
      const { venueId, vivas, vieja, nueva, suya } = compra
      actualizar.mockRejectedValueOnce(new Error('Stripe no contesta'))
      await expect(nueva.entregar()).rejects.toThrow('Stripe no contesta')
      expect(vivas()).toEqual([vieja.sub.id, nueva.sub.id])
      expect(await enBitacora(venueId)).toEqual([])
      await expect(nueva.entregar()).resolves.toMatchObject({ status: 'ACTIVE' })
      expect(nueva.sub.default_payment_method).toBe(suya)
      expect(vivas()).toEqual([nueva.sub.id])
      expect(await enBitacora(venueId)).toEqual([suRenglon(compra)])
    }, 60_000)

    it('si lo que falla es cancelar la vieja, al repetir no la vuelve a escribir', async () => {
      const compra = await enCeros()
      const { venueId, vivas, nueva, suya } = compra
      cancelar.mockRejectedValueOnce(new Error('Stripe no contesta'))
      await expect(nueva.entregar()).rejects.toMatchObject({ code: 'HYBRID_PROVIDER_UNKNOWN' })
      await expect(nueva.entregar()).resolves.toMatchObject({ status: 'ACTIVE' })
      expect(nueva.sub.default_payment_method).toBe(suya)
      expect(actualizar).toHaveBeenCalledTimes(1)
      expect(vivas()).toEqual([nueva.sub.id])
      expect(await enBitacora(venueId)).toEqual([suRenglon(compra)])
    }, 60_000)
  })
})

// Ola r13 (A, Paso 1 de `direccion.md` «Tras la r11»): el webhook del endpoint de planes llega en 2020-03-02 (sin `parent`) y la
// compra híbrida sólo lee `parent`. El aviso v2 se decide por el `hybridPurchaseId` de la metadata de la factura, sin consultar la base.
// Si la consulta v2 cae, el evento queda FAILED y lo vuelve a correr `stripe-webhook-reconciliation`: nada se duplica.
describe('ola r13 (A) · el aviso v2 del webhook en las dos formas de Stripe y el reintento de un evento FAILED', () => {
  /** La renovación rechazada (factura abierta, primer intento) de una compra de hace un mes, en el Stripe simulado. */
  async function renovacionRechazada(venueId: string, clasica: boolean) {
    const ahora = Math.floor(Date.now() / 1000)
    const c = await compraDeBasico(venueId, { inicio: ahora - 32 * 86400, fin: ahora - 2 * 86400, clasica })
    expect((await aprovisionar(venueId, c.purchaseId)).planId).toBe(clasica ? null : 'BASICO_2')
    await reconcileHybridInvoice(venueId, c.purchaseId, c.invoiceId)
    const base = invoices.get(c.invoiceId)
    const factura = {
      ...base,
      id: `${c.invoiceId}_r`,
      status: 'open',
      amount_remaining: 57884,
      billing_reason: 'subscription_cycle',
      attempted: true,
      attempt_count: 1,
      hosted_invoice_url: 'https://invoice.stripe.com/i/renovacion',
      lines: { has_more: false, data: [{ ...base.lines.data[0], period: { start: c.fin, end: c.fin + 30 * 86400 } }] },
    }
    invoices.set(factura.id, factura)
    payments.set(factura.id, [])
    Object.assign(c.sub, { status: 'past_due', latest_invoice: factura })
    return { c, factura }
  }
  /** La misma factura como la manda el endpoint de planes (2020-03-02): sin `parent`, con `subscription` y la foto de su metadata. */
  const enFormaVieja = (factura: any, sub: { id: string; metadata: Record<string, string> }) => {
    const { lines, ...resto } = factura
    delete resto.parent
    return {
      ...resto,
      subscription: sub.id,
      subscription_details: { metadata: { ...sub.metadata } },
      lines: {
        has_more: false,
        data: lines.data.map((l: any) => ({
          subscription_item: l.parent.subscription_item_details.subscription_item,
          proration: false,
          period: l.period,
          quantity: l.quantity,
          amount: l.amount,
        })),
      },
    }
  }
  const evento = (object: unknown) => {
    const id = unico('evt').replace(/-/g, '')
    ids.eventos.push(id)
    return { id, type: 'invoice.payment_failed', data: { object } } as never
  }
  const estado = (stripeEventId: string) => prisma.webhookEvent.findUniqueOrThrow({ where: { stripeEventId } })
  /** Lo que el negocio recibe: la campana (Notification) y el correo (cualquier envío del servicio de correo). */
  const avisos = async (venueId: string, correos: jest.SpyInstance[]) => ({
    campana: await prisma.notification.count({ where: { venueId } }),
    correo: correos.reduce((suma, espia) => suma + espia.mock.calls.length, 0),
    filas: await prisma.avisoDelPlan.count({ where: { venueId } }),
  })

  let caida = false
  let consultasV2 = 0
  let espias: jest.SpyInstance[] = []
  beforeEach(() => {
    caida = false
    consultasV2 = 0
    const leer = prisma.hybridContract.findFirst.bind(prisma.hybridContract)
    // La consulta v2 del aviso: el contrato v2 vivo de la suscripción (`avisarRenovacionFallida`).
    const esLaV2 = (a: any) => a?.where?.stripeSubscriptionId && a?.where?.planId?.not === null
    espias = [
      jest.spyOn(prisma.hybridContract, 'findFirst').mockImplementation((async (a: any) => {
        if (esLaV2(a)) {
          consultasV2 += 1
          if (caida) throw new Error('la consulta v2 cayó')
        }
        return leer(a)
      }) as never),
      jest.spyOn(emailService, 'sendAvisoDelPlanEmail').mockResolvedValue(true),
    ]
  })
  afterEach(() => espias.forEach(e => e.mockRestore()))
  const correos = () => espias.slice(1)

  it.each(['vieja (2020-03-02)', 'nueva (basil)'])(
    'compra híbrida CLÁSICA, forma %s: la consulta v2 cae → FAILED; el reintento sale SUCCESS y no hay ningún aviso de más (como develop)',
    async forma => {
      const venueId = await negocio()
      await equipo(venueId)
      const { c, factura } = await renovacionRechazada(venueId, true)
      const objeto = forma.startsWith('vieja') ? enFormaVieja(factura, c.sub) : factura
      const antes = await avisos(venueId, correos())

      caida = true
      const ev = evento(objeto) as unknown as { id: string }
      await expect(handleStripeWebhookEvent(ev as never)).rejects.toThrow('la consulta v2 cayó')
      expect(await estado(ev.id)).toMatchObject({ status: 'FAILED', retryCount: 1 })

      caida = false
      await expect(replayStripeWebhookEvent((await estado(ev.id)).id)).resolves.toEqual({ replayed: true })
      expect(await estado(ev.id)).toMatchObject({ status: 'SUCCESS' })
      expect(consultasV2).toBe(2)
      // Develop no manda ningún aviso por el rechazo de una compra híbrida clásica (la compra híbrida maneja el evento sin avisar, y en la
      // forma vieja el manejador clásico sale en «Subscription not found»): después de correr dos veces, tampoco aquí.
      expect(await avisos(venueId, correos())).toEqual(antes)
      expect(antes).toEqual({ campana: 0, correo: 0, filas: 0 })
    },
    60_000,
  )

  it.each(['vieja (2020-03-02)', 'nueva (basil)'])(
    'contrato v2 (interruptor apagado), forma %s: la consulta v2 cae → FAILED; el reintento manda UN correo «No pudimos cobrar», y Stripe repitiéndolo no manda otro',
    async forma => {
      const venueId = await negocio()
      await equipo(venueId)
      const { c, factura } = await renovacionRechazada(venueId, false)
      const objeto = forma.startsWith('vieja') ? enFormaVieja(factura, c.sub) : factura

      caida = true
      const ev = evento(objeto) as unknown as { id: string }
      await expect(handleStripeWebhookEvent(ev as never)).rejects.toThrow('la consulta v2 cayó')
      expect(await estado(ev.id)).toMatchObject({ status: 'FAILED' })
      expect(await avisos(venueId, correos())).toEqual({ campana: 0, correo: 0, filas: 0 })

      caida = false
      await replayStripeWebhookEvent((await estado(ev.id)).id)
      expect(await estado(ev.id)).toMatchObject({ status: 'SUCCESS' })
      // El aviso v2 es sólo correo (no lleva campana): uno, con su fila ENVIADO.
      expect(await avisos(venueId, correos())).toEqual({ campana: 0, correo: 1, filas: 1 })
      expect(await prisma.avisoDelPlan.findFirstOrThrow({ where: { venueId } })).toMatchObject({ tipo: 'COBRO_FALLIDO', estado: 'ENVIADO' })

      // Stripe entrega «al menos una vez»: el mismo rechazo con otro id de evento no manda otro correo (la llave del aviso).
      await handleStripeWebhookEvent(evento(objeto))
      expect(await avisos(venueId, correos())).toEqual({ campana: 0, correo: 1, filas: 1 })
    },
    60_000,
  )
})
