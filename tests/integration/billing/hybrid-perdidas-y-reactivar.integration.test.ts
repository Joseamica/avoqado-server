/**
 * Planes editables F2, Task 12b: lo que el dueño PIERDE al cambiar o dejar una suscripción, el «elige N» y reactivar una campaña de
 * plan usan el acceso real (la vigente, la entrada de cada quien y la regla 6) — contra Postgres REAL.
 *
 * Las versiones de la oferta, las filas de plan, las campañas, los contratos híbridos y el candado `plan-offer-publish` son reales;
 * el inventario de obligaciones, la regla común y la revisión del publicador (`exigirSinCampanas`) también. Sólo Stripe se simula en
 * su borde (suscripciones en memoria, sin escribir nada), el crédito de la suscripción que se reemplaza y los precios de Stripe de una
 * publicación.
 *
 * Versiones simuladas (directo en Postgres, como las demás suites de la oferta):
 *   v1 y v2: el reparto de hoy (sin listas): Pro con PROMOTIONS y UPSELL, sin CFDI.
 *   v3: Pro sin PROMOTIONS ni UPSELL, con INVENTORY_TRACKING y CFDI; Gratis sin nada.
 * «Publicar» la siguiente hace lo que `moverPunterosEnUnaTransaccion`: el candado de la oferta, la revisión de campañas del publicador
 * y mover el puntero, en una transacción.
 *
 *   DOTENV_CONFIG_PATH=<avoqado-server>/.env node scripts/run-with-launch-campaigns-test-db.cjs npx jest --selectProjects integration \
 *     --runInBand --runTestsByPath tests/integration/billing/hybrid-perdidas-y-reactivar.integration.test.ts
 */
import prisma from '@/utils/prismaClient'

const mockSuscripciones = new Map<string, Record<string, unknown>>()
const mockPorCliente = new Map<string, Record<string, unknown>[]>()
jest.mock('@/services/stripe.service', () => ({
  stripe: {
    customers: { retrieve: jest.fn(async (id: string) => ({ id, balance: 0 })) },
    checkout: { sessions: { list: jest.fn(async () => ({ data: [], has_more: false })) } },
    subscriptions: {
      retrieve: jest.fn(async (id: string) => {
        const s = mockSuscripciones.get(id)
        if (!s) throw Object.assign(new Error('No such subscription'), { code: 'resource_missing', statusCode: 404 })
        return s
      }),
      list: jest.fn(({ customer }: { customer: string }) => ({
        autoPagingEach: async (cb: (s: unknown) => unknown) => {
          for (const s of mockPorCliente.get(customer) ?? []) if ((await cb(s)) === false) return
        },
      })),
    },
  },
  stripeAfirmaQueNoExiste: (e: { code?: string }) => e?.code === 'resource_missing',
  getOrCreateStripeCustomer: jest.fn(),
  STRIPE_DENTRO_DEL_CANDADO: { timeout: 15000, maxNetworkRetries: 0 },
}))
const mockCreditoDeOrigen = jest.fn()
jest.mock('@/services/launchCampaigns/hybridSources', () => ({ readHybridCreditSource: (...a: unknown[]) => mockCreditoDeOrigen(...a) }))
jest.mock('@/services/launchCampaigns/hybridPrices', () => ({ ensureHybridPublicationPrices: jest.fn(async () => undefined) }))

import { Prisma } from '@prisma/client'
import { stripe } from '@/services/stripe.service'
import * as productos from '@/services/launchCampaigns/hybridProduct'
import { compileHybridPublication } from '@/services/launchCampaigns/hybridOffer.service'
import { acceptHybridQuote, createHybridQuote, getHybridReplacementOptions } from '@/services/launchCampaigns/hybridPurchase.service'
import { cancelHybridContract, getHybridContract, scheduleHybridSelection } from '@/services/launchCampaigns/hybridManagement.service'
import { setHybridCampaignStatus, updateHybridCampaign } from '@/services/launchCampaigns/hybridCampaign.service'
import { setPromotionGroupStatus } from '@/services/launchCampaigns/hybridPromotionGroup.service'
import { ensureHybridPublicationPrices } from '@/services/launchCampaigns/hybridPrices'
import { olvidarRepartos, repartosPublicados } from '@/services/access/repartosDeLaOferta'
import { FREE_TIER_CODES } from '@/services/access/basePlan.service'
import { REPARTO_V1, codigosDelPlan } from '@/services/access/repartoDePlanes'
import { tomarCandadoDeLaOferta } from '@/services/billing/planOffer'
import { exigirSinCampanas } from '@/services/billing/planOfferPreview'
import { definicionDePrueba } from '@tests/__helpers__/planOfferFixtures'

const MARK = 'test:perdidas-y-reactivar'
const stamp = `${Date.now()}${process.pid}`
const DIA = 86_400_000
let n = 0
const unico = (prefijo: string) => `${prefijo}${stamp}x${++n}`
let staffId = ''
let preparada = false
const campanas: string[] = []
const grupos: string[] = []
const filasDePlan: string[] = []
let featuresCreadas: string[] = []
let planProId = ''

const sin = (lista: readonly string[], ...fuera: string[]) => lista.filter(c => !fuera.includes(c))
const base = definicionDePrueba()
const DEFINICIONES: Record<number, object> = {
  1: base,
  2: base,
  3: {
    ...base,
    FREE: { ...base.FREE, features: [] },
    PRO: { ...base.PRO, features: [...sin(REPARTO_V1.PRO, 'PROMOTIONS', 'UPSELL'), 'INVENTORY_TRACKING', 'CFDI'] },
    PREMIUM: { ...base.PREMIUM, features: [...REPARTO_V1.PREMIUM] },
  },
}

// ---------------------------------------------------------------------------------------------------------------------------
// La oferta: versiones publicadas, el puntero y la publicación de la siguiente
// ---------------------------------------------------------------------------------------------------------------------------

async function borrarLaOferta() {
  await prisma.planOfferPointer.deleteMany({})
  await prisma.planOfferVersion.deleteMany({})
  olvidarRepartos()
}

async function crearVersion(db: Prisma.TransactionClient, number: number, definition: object, status: 'PUBLISHED' | 'SUPERSEDED') {
  return db.planOfferVersion.create({
    data: { status, number, definition, createdById: staffId, publishedById: staffId, publishedAt: new Date() },
    select: { id: true },
  })
}

/** Deja publicadas de la v1 a la `hasta` (la última es la vigente). */
async function conVersiones(hasta: 2 | 3) {
  await borrarLaOferta()
  let ultima = ''
  for (let numero = 1; numero <= hasta; numero++)
    ultima = (await crearVersion(prisma, numero, DEFINICIONES[numero], numero === hasta ? 'PUBLISHED' : 'SUPERSEDED')).id
  await prisma.planOfferPointer.create({ data: { id: 'vigente', currentVersionId: ultima, revision: hasta } })
  olvidarRepartos()
}

/**
 * Lo que hace `moverPunterosEnUnaTransaccion` para publicar la siguiente versión: el candado de la oferta, la revisión de campañas
 * del publicador (una promoción de plan ACTIVE que trae lo que la nueva quita la frena) y mover el puntero.
 */
async function publicarLaSiguiente(tx: Prisma.TransactionClient) {
  await tomarCandadoDeLaOferta(tx)
  const puntero = await tx.planOfferPointer.findUniqueOrThrow({ where: { id: 'vigente' }, select: { currentVersionId: true } })
  const vigente = await tx.planOfferVersion.findUniqueOrThrow({ where: { id: puntero.currentVersionId! } })
  const numero = vigente.number! + 1
  await exigirSinCampanas(tx, vigente.definition as never, DEFINICIONES[numero] as never)
  const nueva = await crearVersion(tx, numero, DEFINICIONES[numero], 'PUBLISHED')
  await tx.planOfferVersion.update({ where: { id: vigente.id }, data: { status: 'SUPERSEDED' } })
  await tx.planOfferPointer.update({ where: { id: 'vigente' }, data: { currentVersionId: nueva.id, revision: { increment: 1 } } })
}
const publicar = async () => {
  await prisma.$transaction(publicarLaSiguiente)
  olvidarRepartos()
}

/** ¿Alguna conexión está esperando un candado asesor (el de la oferta)? Espera hasta 10 s a que aparezca. */
async function alguienEsperaUnCandadoAsesor(): Promise<boolean> {
  const limite = Date.now() + 10_000
  while (Date.now() < limite) {
    const [fila] = await prisma.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock' AND wait_event = 'advisory'`
    if (Number(fila.n) > 0) return true
    await new Promise(r => setTimeout(r, 25))
  }
  return false
}

/** 🔴 El invariante: ninguna promoción de plan de la suite en venta trae algo que la vigente de su plan ya no trae. */
async function nadaEnVentaQueElPlanYaNoTrae() {
  const r = await repartosPublicados({ sinCache: true })
  const activas = await prisma.hybridCampaign.findMany({
    where: { id: { in: campanas }, status: 'ACTIVE' },
    select: { currentPublicationId: true },
  })
  const pubs = await prisma.hybridOfferPublication.findMany({
    where: { id: { in: activas.flatMap(c => c.currentPublicationId ?? []) } },
    select: { definition: true, includedFeatureCodes: true },
  })
  return pubs.flatMap(p => {
    const d = p.definition as { kind: string; planTier?: 'PRO' | 'PREMIUM' }
    if (d.kind !== 'PLAN') return []
    const trae = codigosDelPlan({ legacy: [d.planTier!], campana: [], pagadas: [] }, r)
    return p.includedFeatureCodes.filter(c => !trae.includes(c))
  })
}

// ---------------------------------------------------------------------------------------------------------------------------
// Negocios, ofertas y contratos
// ---------------------------------------------------------------------------------------------------------------------------

/** Una suscripción viva en el Stripe simulado, bajo el cliente del negocio. */
function suscripcion(customer: string, id: string, item: { id: string; price: string; product: string; lookup_key?: string | null }) {
  const s = {
    id,
    status: 'active',
    customer,
    metadata: {},
    cancel_at: null,
    cancel_at_period_end: false,
    schedule: null,
    pending_update: null,
    pause_collection: null,
    collection_method: 'charge_automatically',
    items: {
      has_more: false,
      data: [{ id: item.id, quantity: 1, price: { id: item.price, product: item.product, lookup_key: item.lookup_key ?? null } }],
    },
  }
  mockSuscripciones.set(id, s)
  mockPorCliente.set(customer, [...(mockPorCliente.get(customer) ?? []), s])
  return s
}

/**
 * Un negocio. `pro`: una fila `PLAN_PRO`; con `entrada`, ligada a una suscripción de Pro en Stripe con esa versión de entrada
 * (null = 1); con `hasta`, sin Stripe y con su fin (una prueba o una baja programada).
 */
async function negocio(opciones: { pro?: { entrada?: number | null; hasta?: Date } } = {}) {
  const k = unico('pr')
  const org = await prisma.organization.create({ data: { name: k, email: `${k}@example.test`, phone: '5550000000' } })
  const customer = `cus_${k}`
  const venue = await prisma.venue.create({ data: { organizationId: org.id, name: k, slug: `pr-${k}`, stripeCustomerId: customer } })
  let subscriptionId: string | null = null
  if (opciones.pro) {
    const conStripe = opciones.pro.entrada !== undefined
    if (conStripe) {
      subscriptionId = `sub_${k}`
      suscripcion(customer, subscriptionId, { id: `si_${k}`, price: `price_${k}`, product: `prod_${k}`, lookup_key: 'plan_pro_monthly' })
    }
    const fila = await prisma.venueFeature.create({
      data: {
        venueId: venue.id,
        featureId: planProId,
        active: true,
        monthlyPrice: 999,
        stripeSubscriptionId: subscriptionId,
        planOfferVersionNumber: conStripe ? opciones.pro.entrada : null,
        endDate: opciones.pro.hasta ?? null,
      },
      select: { id: true },
    })
    filasDePlan.push(fila.id)
  }
  return { venueId: venue.id, customer, subscriptionId }
}

const TERMS = {
  currency: 'MXN',
  interval: 'MONTHLY',
  price: 199,
  taxIncluded: true,
  promotionCycles: null,
  renewal: { kind: 'SAME_PRICE' },
}

/** Una promoción con su publicación compilada y sus ids de Stripe, sin pasar por las listas. */
async function oferta(
  offer: object,
  {
    price = 199,
    status = 'ACTIVE' as 'ACTIVE' | 'PAUSED',
    promotionGroupId = null as string | null,
    endsAt = new Date(Date.now() + 30 * DIA),
  } = {},
) {
  const compiled = compileHybridPublication({ schemaVersion: 1, terms: { ...TERMS, price }, ...offer })
  const key = unico('PR').toUpperCase()
  const campaign = await prisma.hybridCampaign.create({
    data: {
      code: key,
      slug: key.toLowerCase(),
      name: key,
      draftDefinition: compiled.definition as Prisma.InputJsonValue,
      startsAt: new Date(Date.now() - DIA),
      endsAt,
      capacity: 100,
      audience: 'ALL',
      status,
      promotionGroupId,
      createdById: MARK,
    },
  })
  const publication = await prisma.hybridOfferPublication.create({
    data: {
      campaignId: campaign.id,
      version: 1,
      name: key,
      definition: compiled.definition as Prisma.InputJsonValue,
      definitionHash: compiled.definitionHash,
      includedFeatureCodes: compiled.includedFeatureCodes,
      stripePriceId: `price_${key}`,
      stripeProductId: `prod_${key}`,
      createdById: MARK,
    },
  })
  const row = await prisma.hybridCampaign.update({ where: { id: campaign.id }, data: { currentPublicationId: publication.id } })
  campanas.push(campaign.id)
  return { campaignId: campaign.id, publicationId: publication.id, revision: row.revision }
}
const suelta = async (code: string) => (await oferta({ kind: 'FEATURES', featureCodes: [code] })).publicationId
const campanaPro = (opciones: Parameters<typeof oferta>[1] = {}) =>
  oferta({ kind: 'PLAN', planTier: 'PRO' }, { price: 99, status: 'PAUSED', ...opciones })

/**
 * Un contrato híbrido pagado, vivo en el Stripe simulado (su renglón cobra el precio de su publicación). `paidThrough` = fin del
 * periodo pagado; `cancelAt` sin poner.
 */
async function contrato(
  negocioDe: { venueId: string; customer: string },
  publicationId: string,
  {
    featureCodes,
    planTier = null,
    paidThrough = new Date(Date.now() + 20 * DIA),
  }: { featureCodes?: string[]; planTier?: 'PRO' | null; paidThrough?: Date },
) {
  const k = unico('hc')
  const pub = await prisma.hybridOfferPublication.findUniqueOrThrow({ where: { id: publicationId } })
  const subscriptionId = `sub_${k}`
  suscripcion(negocioDe.customer, subscriptionId, { id: `si_${k}`, price: pub.stripePriceId!, product: pub.stripeProductId! })
  const purchase = await prisma.hybridPurchase.create({
    data: {
      venueId: negocioDe.venueId,
      quotedById: staffId,
      quote: { schemaVersion: 1 },
      quoteHash: k,
      quoteExpiresAt: new Date(Date.now() - DIA),
      status: 'COMPLETED',
      stripeCustomerId: negocioDe.customer,
      stripeSubscriptionId: subscriptionId,
    },
  })
  const row = await prisma.hybridContract.create({
    data: {
      venueId: negocioDe.venueId,
      purchaseId: purchase.id,
      publicationId,
      stripeSubscriptionId: subscriptionId,
      stripeItemId: `si_${k}`,
      featureCodes: featureCodes ?? pub.includedFeatureCodes,
      planTier,
      startsAt: new Date(Date.now() - 10 * DIA),
      paidThrough,
    },
  })
  return { contractId: row.id, subscriptionId }
}

const ofertas: Record<'RESERVATIONS', string> = {} as never
const aceptar = (venueId: string, q: { id: string; quoteHash: string }) =>
  acceptHybridQuote(venueId, staffId, q.id, { quoteHash: q.quoteHash, clientKey: unico('key') })
const resultado = <T>(p: Promise<T>) =>
  p.then(
    value => ({ value, error: null as unknown }),
    error => ({ value: null as T | null, error: error as unknown }),
  )
const llegoAStripe = (subscriptionId: string) =>
  (stripe.subscriptions.retrieve as jest.Mock).mock.calls.some(([id]: [string]) => id === subscriptionId)

beforeAll(async () => {
  if (!/test|hybrid/i.test(new URL(process.env.TEST_DATABASE_URL!).pathname)) throw new Error('Disposable test DB required')
  preparada = true
  process.env.HYBRID_BILLING_ENABLED = 'true'
  staffId = (await prisma.staff.create({ data: { email: `${unico('pr')}@example.test`, firstName: 'Perdidas', lastName: 'Vigente' } })).id
  const existe = await prisma.feature.findUnique({ where: { code: 'PLAN_PRO' }, select: { id: true } })
  if (!existe) featuresCreadas = ['PLAN_PRO']
  planProId =
    existe?.id ??
    (
      await prisma.feature.create({
        data: { code: 'PLAN_PRO', name: 'Pro', category: 'OPERATIONS', monthlyPrice: 999 },
        select: { id: true },
      })
    ).id
  ofertas.RESERVATIONS = await suelta('RESERVATIONS')
})

afterAll(async () => {
  if (!preparada) return
  const errores: string[] = []
  const paso = async (que: string, fn: () => Promise<unknown>) => {
    try {
      await fn()
    } catch (error) {
      errores.push(`${que}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  await paso('borrar la oferta', borrarLaOferta)
  await paso('pausar las campañas de la suite', () =>
    prisma.hybridCampaign.updateMany({ where: { id: { in: campanas } }, data: { status: 'PAUSED' } }),
  )
  await paso('pausar los grupos de la suite', () =>
    prisma.hybridPromotionGroup.updateMany({ where: { id: { in: grupos } }, data: { status: 'PAUSED' } }),
  )
  await paso('borrar las filas de plan', () => prisma.venueFeature.deleteMany({ where: { id: { in: filasDePlan } } }))
  await paso('borrar las funciones creadas', () => prisma.feature.deleteMany({ where: { code: { in: featuresCreadas } } }))
  delete process.env.HYBRID_BILLING_ENABLED
  if (errores.length) throw new Error(`La limpieza de perdidas-y-reactivar no quedó completa:\n- ${errores.join('\n- ')}`)
})

beforeEach(() => {
  mockCreditoDeOrigen.mockReset()
  ;(stripe.subscriptions.retrieve as jest.Mock).mockClear()
})

// Las promociones de plan de una prueba no deben frenar la publicación de la siguiente.
afterEach(async () => {
  const deLaSuite = await prisma.hybridCampaign.findMany({
    where: { id: { in: campanas } },
    select: { id: true, currentPublicationId: true },
  })
  const pubs = await prisma.hybridOfferPublication.findMany({
    where: { id: { in: deLaSuite.flatMap(c => c.currentPublicationId ?? []) } },
    select: { campaignId: true, definition: true },
  })
  const dePlan = pubs.filter(p => (p.definition as { kind: string }).kind === 'PLAN').map(p => p.campaignId)
  await prisma.hybridCampaign.updateMany({ where: { id: { in: dePlan } }, data: { status: 'PAUSED' } })
})

// ---------------------------------------------------------------------------------------------------------------------------
// 1. Lo que se pierde al cambiar: antes y después con el acceso real
// ---------------------------------------------------------------------------------------------------------------------------

describe('lo que el dueño pierde al cambiar una suscripción se calcula con el acceso real, antes y después', () => {
  it('🔴 un Pro de campaña sin CFDI en su composición que la tiene por la vigente se cambia a una oferta sin CFDI: CFDI sale entre sus pérdidas y sin confirmarla se rechaza', async () => {
    await conVersiones(3)
    const n1 = await negocio()
    const pro = await campanaPro()
    const { subscriptionId } = await contrato(n1, pro.publicationId, { planTier: 'PRO' })
    const composicion = (await prisma.hybridOfferPublication.findUniqueOrThrow({ where: { id: pro.publicationId } })).includedFeatureCodes
    expect(composicion).not.toContain('CFDI')

    // Lo que el panel enseña de esa suscripción: lo que da, con la regla 6 (aquí entra CFDI).
    const opciones = await getHybridReplacementOptions(n1.venueId)
    const daba = opciones.items.find(i => i.subscriptionId === subscriptionId)!.featureCodes
    expect(daba).toContain('CFDI')
    const sigue = new Set([...FREE_TIER_CODES, ...opciones.standaloneFeatureCodes, 'RESERVATIONS'])
    const deja = daba.filter(c => !sigue.has(c))
    expect(deja).toEqual(expect.arrayContaining(['CFDI', 'PROMOTIONS']))

    mockCreditoDeOrigen.mockResolvedValue({ sourceSubscriptionId: subscriptionId, sourceInvoiceId: unico('in_'), amount: '0.00' })
    const cambio = (dropFeatureCodes: string[]) =>
      createHybridQuote(n1.venueId, staffId, {
        lines: [{ publicationId: ofertas.RESERVATIONS }],
        replaceSubscriptionIds: [subscriptionId],
        dropFeatureCodes,
      })
    await expect(cambio(sin(deja, 'CFDI'))).rejects.toMatchObject({
      code: 'HYBRID_PARTIAL_ABSORPTION',
      message: expect.stringMatching(/CFDI/),
    })
    expect(await prisma.hybridPurchase.count({ where: { venueId: n1.venueId, status: { not: 'COMPLETED' } } })).toBe(0)

    const q = await cambio(deja)
    expect(q.quote).toMatchObject({ replaces: [subscriptionId], droppedFeatureCodes: expect.arrayContaining(['CFDI']) })
    expect(await aceptar(n1.venueId, q)).toMatchObject({ status: 'ACCEPTED' })
  })

  it('🔴 dos Pro bajan a Gratis (conservando RESERVATIONS suelta): el que entró en la v1 confirma que deja PROMOTIONS; al que entró sin ella no se le pregunta', async () => {
    await conVersiones(3)
    const r = await repartosPublicados({ sinCache: true, estricto: true })
    const sigue = new Set([...FREE_TIER_CODES, 'RESERVATIONS', ...codigosDelPlan({ legacy: [], campana: [], pagadas: [] }, r)])
    const loQueDeja = (entrada: number) =>
      codigosDelPlan({ legacy: ['PRO'], campana: [], pagadas: [{ tier: 'PRO', entrada }] }, r).filter(c => !sigue.has(c))
    const baja = (n0: { venueId: string; subscriptionId: string | null }, dropFeatureCodes: string[]) => {
      mockCreditoDeOrigen.mockResolvedValue({ sourceSubscriptionId: n0.subscriptionId, sourceInvoiceId: unico('in_'), amount: '0.00' })
      return createHybridQuote(n0.venueId, staffId, {
        lines: [{ publicationId: ofertas.RESERVATIONS }],
        replaceSubscriptionIds: [n0.subscriptionId!],
        dropFeatureCodes,
      })
    }

    const conserva = await negocio({ pro: { entrada: null } })
    expect(loQueDeja(1)).toContain('PROMOTIONS')
    await expect(baja(conserva, sin(loQueDeja(1), 'PROMOTIONS'))).rejects.toMatchObject({
      code: 'HYBRID_PARTIAL_ABSORPTION',
      message: expect.stringMatching(/Promociones/),
    })
    expect(await aceptar(conserva.venueId, await baja(conserva, loQueDeja(1)))).toMatchObject({ status: 'ACCEPTED' })

    const sinElla = await negocio({ pro: { entrada: 3 } })
    expect(loQueDeja(3)).not.toContain('PROMOTIONS')
    await expect(baja(sinElla, [...loQueDeja(3), 'PROMOTIONS'])).rejects.toThrow(/no coincide/)
    expect(await aceptar(sinElla.venueId, await baja(sinElla, loQueDeja(3)))).toMatchObject({ status: 'ACCEPTED' })
  })
})

// ---------------------------------------------------------------------------------------------------------------------------
// 2. «Terminar mi Pro» (sin reemplazo): la confirmación recalcula lo que pierde
// ---------------------------------------------------------------------------------------------------------------------------

describe('terminar una suscripción sin reemplazo: el SERVIDOR recalcula lo que se pierde al confirmar', () => {
  it('🔴 con el diálogo abierto se publica CFDI en Pro: la confirmación se rechaza y pide revisar, antes de tocar Stripe', async () => {
    await conVersiones(2)
    const n1 = await negocio()
    const pro = await campanaPro()
    const { contractId, subscriptionId } = await contrato(n1, pro.publicationId, { planTier: 'PRO' })

    // El dueño abre «Terminar mi Pro»: ve lo que pierde.
    const vio = (await getHybridContract(n1.venueId, contractId)).featureCodesLostOnCancel!
    expect(vio).toEqual(expect.arrayContaining(['PROMOTIONS', 'RESERVATIONS']))
    expect(vio).not.toContain('CFDI')

    await publicar() // la v3: CFDI entra a Pro; el contrato (regla 6) ahora la da, y al terminar también la pierde

    await expect(
      cancelHybridContract(n1.venueId, contractId, staffId, { expectedRevision: 1, dropFeatureCodes: vio }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'HYBRID_LOSSES_CHANGED', message: expect.stringMatching(/Cambió lo que pierdes/) })
    expect(llegoAStripe(subscriptionId)).toBe(false)
    expect(await prisma.hybridContract.findUniqueOrThrow({ where: { id: contractId } })).toMatchObject({ cancelAt: null, revision: 1 })

    // Revisa de nuevo: ahora ve CFDI; con esa lista la confirmación pasa la revisión y sigue a Stripe.
    const ahora = (await getHybridContract(n1.venueId, contractId)).featureCodesLostOnCancel!
    expect(ahora).toEqual(expect.arrayContaining(['CFDI', 'INVENTORY_TRACKING']))
    const sigue = await resultado(cancelHybridContract(n1.venueId, contractId, staffId, { expectedRevision: 1, dropFeatureCodes: ahora }))
    expect(sigue.error).not.toMatchObject({ code: 'HYBRID_LOSSES_CHANGED' })
    expect(llegoAStripe(subscriptionId)).toBe(true)
  })

  it('sin la lista (el panel y el MCP de hoy) se comporta como siempre: no se revisa y sigue a Stripe', async () => {
    await conVersiones(3)
    const n1 = await negocio()
    const pro = await campanaPro()
    const { contractId, subscriptionId } = await contrato(n1, pro.publicationId, { planTier: 'PRO' })
    await resultado(cancelHybridContract(n1.venueId, contractId, staffId, { expectedRevision: 1 }))
    expect(llegoAStripe(subscriptionId)).toBe(true)
  })
})

// ---------------------------------------------------------------------------------------------------------------------------
// 3. «Elige N»: «ya está incluida» con el acceso real a la fecha en que empieza la selección
// ---------------------------------------------------------------------------------------------------------------------------

describe('cambiar la selección de un paquete «elige N» usa el acceso real a la fecha en que empieza', () => {
  const paquete = () => oferta({ kind: 'CHOICE_BUNDLE', choiceCount: 1, eligibleFeatureCodes: ['PROMOTIONS', 'CFDI'] }, { price: 299 })
  const elegir = (venueId: string, contractId: string, featureCodes: string[]) =>
    scheduleHybridSelection(venueId, contractId, staffId, { expectedRevision: 1, featureCodes })

  it('🔴 la selección empieza después de la baja programada de Pro: elegir Promociones se acepta aunque hoy Pro aún la dé', async () => {
    await conVersiones(2)
    const termina = await negocio({ pro: { hasta: new Date(Date.now() + 2 * DIA) } })
    const { contractId } = await contrato(termina, (await paquete()).publicationId, { featureCodes: ['CFDI'] })
    expect(await elegir(termina.venueId, contractId, ['PROMOTIONS'])).toMatchObject({ pendingFeatureCodes: ['PROMOTIONS'] })

    // Control: el mismo Pro sin fin sigue dándola cuando empieza la selección: ya está incluida.
    const sigue = await negocio({ pro: { hasta: undefined } })
    const otro = await contrato(sigue, (await paquete()).publicationId, { featureCodes: ['CFDI'] })
    await expect(elegir(sigue.venueId, otro.contractId, ['PROMOTIONS'])).rejects.toMatchObject({ code: 'HYBRID_OFFER_COMPOSITION' })
  })

  it('🔴 un Pro que entró cuando Promociones ya era sólo de Premium elige Promociones: se acepta y consume el lugar', async () => {
    await conVersiones(3)
    const nuevo = await negocio({ pro: { entrada: 3 } })
    const { contractId } = await contrato(nuevo, (await paquete()).publicationId, { featureCodes: ['CFDI'] })
    expect(await elegir(nuevo.venueId, contractId, ['PROMOTIONS'])).toMatchObject({ pendingFeatureCodes: ['PROMOTIONS'] })

    // Control: el Pro que entró en la v1 conserva Promociones: para él ya está incluida.
    const viejo = await negocio({ pro: { entrada: null } })
    const otro = await contrato(viejo, (await paquete()).publicationId, { featureCodes: ['CFDI'] })
    await expect(elegir(viejo.venueId, otro.contractId, ['PROMOTIONS'])).rejects.toMatchObject({ code: 'HYBRID_OFFER_COMPOSITION' })
  })
})

// ---------------------------------------------------------------------------------------------------------------------------
// 4. Reactivar una campaña de plan: nunca vuelve a la venta con algo que el plan vigente ya no trae
// ---------------------------------------------------------------------------------------------------------------------------

describe('reactivar una campaña de plan se revisa contra la vigente, bajo el candado de la oferta', () => {
  const activar = (c: { campaignId: string; publicationId: string }, expectedRevision: number) =>
    setHybridCampaignStatus(c.campaignId, { status: 'ACTIVE', expectedRevision, publicationId: c.publicationId }, staffId)
  const estado = async (campaignId: string) => (await prisma.hybridCampaign.findUniqueOrThrow({ where: { id: campaignId } })).status

  it('🔴 reactivar una campaña Pro con PROMOTIONS después de quitarla de Pro → rechazada; con la vigente que la trae, se activa', async () => {
    await conVersiones(3)
    const pro = await campanaPro()
    jest.mocked(ensureHybridPublicationPrices).mockClear()
    await expect(activar(pro, pro.revision)).rejects.toMatchObject({
      statusCode: 409,
      code: 'HYBRID_PLAN_COMPOSITION_STALE',
      message: expect.stringMatching(/Promociones/),
    })
    expect(await estado(pro.campaignId)).toBe('PAUSED')
    // Codex b23 #7: el rechazo sale antes de preparar precios: nada llega a Stripe.
    expect(ensureHybridPublicationPrices).not.toHaveBeenCalled()

    await conVersiones(2)
    expect(await activar(pro, pro.revision)).toMatchObject({ status: 'ACTIVE' })
  })

  it('🔴 alargar la vigencia de una campaña Pro activa que ya había terminado, después de quitar PROMOTIONS de Pro → rechazado', async () => {
    await conVersiones(3)
    const pro = await campanaPro({ status: 'ACTIVE', endsAt: new Date(Date.now() - 1000) })
    const ficha = await prisma.hybridCampaign.findUniqueOrThrow({ where: { id: pro.campaignId } })
    await expect(
      updateHybridCampaign(
        pro.campaignId,
        {
          code: ficha.code,
          slug: ficha.slug,
          name: ficha.name,
          definition: ficha.draftDefinition,
          startsAt: ficha.startsAt.toISOString(),
          endsAt: new Date(Date.now() + 30 * DIA).toISOString(),
          capacity: ficha.capacity,
          audience: 'ALL',
          eligibleOrganizationIds: [],
          expectedRevision: ficha.revision,
        },
        staffId,
      ),
    ).rejects.toMatchObject({ code: 'HYBRID_PLAN_COMPOSITION_STALE' })
    expect((await prisma.hybridCampaign.findUniqueOrThrow({ where: { id: pro.campaignId } })).endsAt!.getTime()).toBeLessThan(Date.now())
  })

  describe('reactivar y publicar la oferta a la vez, en los dos órdenes', () => {
    /** Pausa la operación dentro de su transacción justo en sus candados de producto (después del de la oferta). */
    function pausarEnLosCandadosDeProducto() {
      let entro!: () => void
      let soltar!: () => void
      const adentro = new Promise<void>(r => (entro = r))
      const pausa = new Promise<void>(r => (soltar = r))
      const original = productos.lockProducts
      const espia = jest.spyOn(productos, 'lockProducts').mockImplementationOnce(async (tx, keys) => {
        entro()
        await pausa
        return original(tx, keys)
      })
      return { adentro, soltar: () => soltar(), restaurar: () => espia.mockRestore() }
    }

    /** La operación toma el candado y se pausa; la publicación espera; se suelta; la operación termina y luego la publicación. */
    async function operacionPrimero<T>(operacion: () => Promise<T>) {
      const p = pausarEnLosCandadosDeProducto()
      try {
        const op = resultado(operacion())
        await p.adentro
        const publicacion = resultado(prisma.$transaction(publicarLaSiguiente, { maxWait: 20_000, timeout: 20_000 }))
        let espera = false
        try {
          espera = await alguienEsperaUnCandadoAsesor()
        } finally {
          p.soltar()
        }
        const r = await op
        const pub = await publicacion
        olvidarRepartos()
        return { espera, op: r, publicacion: pub }
      } finally {
        p.restaurar()
      }
    }

    /** La publicación tiene el candado (ya movió el puntero); la operación espera; se suelta; la operación lee la nueva. */
    async function publicacionPrimero<T>(operacion: () => Promise<T>) {
      let entro!: () => void
      let soltar!: () => void
      const adentro = new Promise<void>(r => (entro = r))
      const pausa = new Promise<void>(r => (soltar = r))
      const publicacion = resultado(
        prisma.$transaction(
          async tx => {
            await publicarLaSiguiente(tx)
            entro()
            await pausa
          },
          { maxWait: 20_000, timeout: 20_000 },
        ),
      )
      await adentro
      let op: ReturnType<typeof resultado<T>> | null = null
      let espera = false
      try {
        op = resultado(operacion())
        espera = await alguienEsperaUnCandadoAsesor()
      } finally {
        soltar()
      }
      const pub = await publicacion
      olvidarRepartos()
      return { espera, op: await op!, publicacion: pub }
    }

    it('🔴 campaña sola, la reactivación primero: la publicación (que quita PROMOTIONS de Pro) espera y luego se frena', async () => {
      await conVersiones(2)
      const pro = await campanaPro()
      const r = await operacionPrimero(() => activar(pro, pro.revision))
      expect(r.espera).toBe(true)
      expect(r.op.error).toBeNull()
      expect(await estado(pro.campaignId)).toBe('ACTIVE')
      expect(r.publicacion.error).toMatchObject({ code: 'PLAN_PRICE_BLOCKED_BY_CAMPAIGNS' })
      expect((await repartosPublicados({ sinCache: true })).vigente).toBe(2)
      expect(await nadaEnVentaQueElPlanYaNoTrae()).toEqual([])
    })

    it('🔴 campaña sola, la publicación primero: la reactivación espera, lee la nueva y se rechaza', async () => {
      await conVersiones(2)
      const pro = await campanaPro()
      const r = await publicacionPrimero(() => activar(pro, pro.revision))
      expect(r.espera).toBe(true)
      expect(r.publicacion.error).toBeNull()
      expect(r.op.error).toMatchObject({ code: 'HYBRID_PLAN_COMPOSITION_STALE' })
      expect(await estado(pro.campaignId)).toBe('PAUSED')
      expect((await repartosPublicados({ sinCache: true })).vigente).toBe(3)
      expect(await nadaEnVentaQueElPlanYaNoTrae()).toEqual([])
    })

    /** Un descuento % con una promoción de una función, en pausa y publicada. */
    async function grupo() {
      const k = unico('PG')
      const g = await prisma.hybridPromotionGroup.create({
        data: {
          name: `${MARK} ${k}`,
          percentOff: 10,
          target: { featureCodes: ['GIFT_CARDS'] },
          startsAt: new Date(Date.now() - DIA),
          endsAt: new Date(Date.now() + 30 * DIA),
          capacityPerFeature: 10,
          status: 'PAUSED',
          createdById: MARK,
        },
      })
      grupos.push(g.id)
      await oferta({ kind: 'FEATURES', featureCodes: ['GIFT_CARDS'] }, { price: 19, status: 'PAUSED', promotionGroupId: g.id })
      return g
    }
    const activarGrupo = (g: { id: string; revision: number }) =>
      setPromotionGroupStatus(g.id, { status: 'ACTIVE', expectedRevision: g.revision }, staffId)

    it('🔴 grupo, la activación primero: la publicación espera; los dos terminan y nada en venta contradice la vigente', async () => {
      await conVersiones(2)
      const g = await grupo()
      const r = await operacionPrimero(() => activarGrupo(g))
      expect(r.espera).toBe(true)
      expect(r.op.error).toBeNull()
      expect(r.publicacion.error).toBeNull()
      expect((await prisma.hybridPromotionGroup.findUniqueOrThrow({ where: { id: g.id } })).status).toBe('ACTIVE')
      expect(await nadaEnVentaQueElPlanYaNoTrae()).toEqual([])
    })

    it('🔴 grupo, la publicación primero: la activación espera, lee la nueva y termina sin nada que contradiga la vigente', async () => {
      await conVersiones(2)
      const g = await grupo()
      const r = await publicacionPrimero(() => activarGrupo(g))
      expect(r.espera).toBe(true)
      expect(r.publicacion.error).toBeNull()
      expect(r.op.error).toBeNull()
      expect((await repartosPublicados({ sinCache: true })).vigente).toBe(3)
      expect(await nadaEnVentaQueElPlanYaNoTrae()).toEqual([])
    })
  })
})
