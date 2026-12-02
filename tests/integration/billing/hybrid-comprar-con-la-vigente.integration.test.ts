/**
 * Planes editables F2, Task 12a: lo que se vende hoy usa la vigente y nadie compra lo que ya tiene — contra Postgres REAL.
 *
 * Las versiones de la oferta, las filas de plan, las campañas híbridas y el candado `plan-offer-publish` son reales; el inventario
 * de obligaciones y la regla común (`autorizarObligacionNueva`) también. Sólo Stripe se simula en su borde (suscripciones de
 * prueba en memoria, sin escribir nada) y el crédito de la suscripción que se reemplaza.
 *
 * Versiones simuladas (directo en Postgres, como las demás suites de la oferta):
 *   v1 y v2: el reparto de hoy (sin listas).
 *   v3: Pro sin PROMOTIONS ni UPSELL, con INVENTORY_TRACKING y CFDI; Gratis sin nada.
 *   v4: la v3 con RESERVATIONS en Gratis.
 * La «publicación» de la v4 en las pruebas de orden hace lo que `moverPunterosEnUnaTransaccion`: toma el candado de la oferta y
 * mueve el puntero en la misma transacción.
 *
 *   DOTENV_CONFIG_PATH=<avoqado-server>/.env node scripts/run-with-launch-campaigns-test-db.cjs npx jest --selectProjects integration \
 *     --runInBand --runTestsByPath tests/integration/billing/hybrid-comprar-con-la-vigente.integration.test.ts
 */
import prisma from '@/utils/prismaClient'

// Stripe en memoria: cada negocio con plan clásico tiene UNA suscripción de Pro bajo su cliente.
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

import { Prisma } from '@prisma/client'
import * as productos from '@/services/launchCampaigns/hybridProduct'
import { compileHybridPublication } from '@/services/launchCampaigns/hybridOffer.service'
import { acceptHybridQuote, createHybridQuote } from '@/services/launchCampaigns/hybridPurchase.service'
import { olvidarRepartos, repartosPublicados } from '@/services/access/repartosDeLaOferta'
import { FREE_TIER_CODES } from '@/services/access/basePlan.service'
import { REPARTO_V1, codigosDelPlan } from '@/services/access/repartoDePlanes'
import { tomarCandadoDeLaOferta } from '@/services/billing/planOffer'
import { definicionDePrueba } from '@tests/__helpers__/planOfferFixtures'

const MARK = 'test:comprar-con-la-vigente'
const stamp = `${Date.now()}${process.pid}`
const DIA = 86_400_000
let n = 0
const unico = (prefijo: string) => `${prefijo}${stamp}x${++n}`
let staffId = ''
let preparada = false
const campanas: string[] = []
const filasDePlan: string[] = []
let featuresCreadas: string[] = []
let planProId = ''

const sin = (lista: readonly string[], ...fuera: string[]) => lista.filter(c => !fuera.includes(c))
const PRO_V3 = [...sin(REPARTO_V1.PRO, 'PROMOTIONS', 'UPSELL'), 'INVENTORY_TRACKING', 'CFDI']
const base = definicionDePrueba()
const conListas = (free: string[]) => ({
  ...base,
  FREE: { ...base.FREE, features: free },
  PRO: { ...base.PRO, features: PRO_V3 },
  PREMIUM: { ...base.PREMIUM, features: [...REPARTO_V1.PREMIUM] },
})
const DEFINICIONES: Record<number, object> = { 1: base, 2: base, 3: conListas([]), 4: conListas(['RESERVATIONS']) }

// ---------------------------------------------------------------------------------------------------------------------------
// La oferta: versiones publicadas y el puntero
// ---------------------------------------------------------------------------------------------------------------------------

async function borrarLaOferta() {
  // Primero el puntero: su llave impide borrar la versión a la que apunta.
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
async function conVersiones(hasta: 3 | 4) {
  await borrarLaOferta()
  let ultima = ''
  for (let numero = 1; numero <= hasta; numero++)
    ultima = (await crearVersion(prisma, numero, DEFINICIONES[numero], numero === hasta ? 'PUBLISHED' : 'SUPERSEDED')).id
  await prisma.planOfferPointer.create({ data: { id: 'vigente', currentVersionId: ultima, revision: hasta } })
  olvidarRepartos()
}

/** Lo que hace `moverPunterosEnUnaTransaccion` para pasar de la v3 a la v4: el candado de la oferta y luego el puntero. */
async function publicarV4(tx: Prisma.TransactionClient) {
  await tomarCandadoDeLaOferta(tx)
  const v4 = await crearVersion(tx, 4, DEFINICIONES[4], 'PUBLISHED')
  await tx.planOfferVersion.updateMany({ where: { number: 3, status: 'PUBLISHED' }, data: { status: 'SUPERSEDED' } })
  await tx.planOfferPointer.update({ where: { id: 'vigente' }, data: { currentVersionId: v4.id, revision: { increment: 1 } } })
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

// ---------------------------------------------------------------------------------------------------------------------------
// Negocios y ofertas
// ---------------------------------------------------------------------------------------------------------------------------

/** Un negocio; con `pro`, una suscripción de Pro en Stripe ligada a su fila `PLAN_PRO` con esa entrada (null = 1). */
async function negocio(opciones: { pro?: { entrada: number | null } } = {}) {
  const k = unico('cv')
  const org = await prisma.organization.create({ data: { name: k, email: `${k}@example.test`, phone: '5550000000' } })
  const customer = `cus_${k}`
  const venue = await prisma.venue.create({ data: { organizationId: org.id, name: k, slug: `cv-${k}`, stripeCustomerId: customer } })
  let subscriptionId: string | null = null
  if (opciones.pro) {
    subscriptionId = `sub_${k}`
    const s = {
      id: subscriptionId,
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
        data: [{ id: `si_${k}`, quantity: 1, price: { id: `price_${k}`, product: `prod_${k}`, lookup_key: 'plan_pro_monthly' } }],
      },
    }
    mockSuscripciones.set(subscriptionId, s)
    mockPorCliente.set(customer, [s])
    const fila = await prisma.venueFeature.create({
      data: {
        venueId: venue.id,
        featureId: planProId,
        active: true,
        monthlyPrice: 999,
        stripeSubscriptionId: subscriptionId,
        planOfferVersionNumber: opciones.pro.entrada,
      },
      select: { id: true },
    })
    filasDePlan.push(fila.id)
  }
  return { venueId: venue.id, subscriptionId }
}

const TERMS = {
  currency: 'MXN',
  interval: 'MONTHLY',
  price: 199,
  taxIncluded: true,
  promotionCycles: null,
  renewal: { kind: 'SAME_PRICE' },
}

/** Una promoción a la venta (ACTIVE, con su publicación compilada y sus ids de Stripe), sin pasar por las listas. */
async function oferta(offer: object, price = 199) {
  const compiled = compileHybridPublication({ schemaVersion: 1, terms: { ...TERMS, price }, ...offer })
  const key = unico('CV')
  const campaign = await prisma.hybridCampaign.create({
    data: {
      code: key,
      slug: key.toLowerCase(),
      name: key,
      draftDefinition: compiled.definition as Prisma.InputJsonValue,
      startsAt: new Date(Date.now() - DIA),
      endsAt: new Date(Date.now() + 30 * DIA),
      capacity: 100,
      audience: 'ALL',
      status: 'ACTIVE',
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
  await prisma.hybridCampaign.update({ where: { id: campaign.id }, data: { currentPublicationId: publication.id } })
  campanas.push(campaign.id)
  return publication.id
}
const suelta = (code: string) => oferta({ kind: 'FEATURES', featureCodes: [code] })

const ofertas: Record<'RESERVATIONS' | 'PROMOTIONS' | 'UPSELL_AI' | 'CFDI' | 'AGGREGATOR_PASSES' | 'PRO', string> = {} as never
const aceptar = (venueId: string, q: { id: string; quoteHash: string }) =>
  acceptHybridQuote(venueId, staffId, q.id, { quoteHash: q.quoteHash, clientKey: unico('key') })
const resultado = <T>(p: Promise<T>) =>
  p.then(
    value => ({ value, error: null as unknown }),
    error => ({ value: null as T | null, error: error as unknown }),
  )

beforeAll(async () => {
  if (!/test|hybrid/i.test(new URL(process.env.TEST_DATABASE_URL!).pathname)) throw new Error('Disposable test DB required')
  preparada = true
  process.env.HYBRID_BILLING_ENABLED = 'true'
  staffId = (await prisma.staff.create({ data: { email: `${unico('cv')}@example.test`, firstName: 'Comprar', lastName: 'Vigente' } })).id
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
  ofertas.PROMOTIONS = await suelta('PROMOTIONS')
  ofertas.UPSELL_AI = await suelta('UPSELL_AI')
  ofertas.CFDI = await suelta('CFDI')
  ofertas.AGGREGATOR_PASSES = await suelta('AGGREGATOR_PASSES')
  ofertas.PRO = await oferta({ kind: 'PLAN', planTier: 'PRO' }, 999)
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
  await paso('borrar las filas de plan', () => prisma.venueFeature.deleteMany({ where: { id: { in: filasDePlan } } }))
  await paso('borrar las funciones creadas', () => prisma.feature.deleteMany({ where: { code: { in: featuresCreadas } } }))
  delete process.env.HYBRID_BILLING_ENABLED
  if (errores.length) throw new Error(`La limpieza de comprar-con-la-vigente no quedó completa:\n- ${errores.join('\n- ')}`)
})

beforeEach(() => {
  mockCreditoDeOrigen.mockReset()
})

describe('lo que el negocio ya tiene se calcula con su entrada y con la vigente', () => {
  it('un Pro con Stripe que entró en la v1 conserva PROMOTIONS: la cotización híbrida no se la vende suelta', async () => {
    await conVersiones(3)
    const { venueId } = await negocio({ pro: { entrada: null } })
    await expect(createHybridQuote(venueId, staffId, { lines: [{ publicationId: ofertas.PROMOTIONS }] })).rejects.toThrow(/incluida/i)
  })

  it('🔴 un Pro que entró en la v3 (sin PROMOTIONS) sí la compra suelta', async () => {
    await conVersiones(3)
    const { venueId } = await negocio({ pro: { entrada: 3 } })
    const q = await createHybridQuote(venueId, staffId, { lines: [{ publicationId: ofertas.PROMOTIONS }] })
    expect(q).toMatchObject({ status: 'QUOTED', quote: { offerVersion: 3, featureCodes: ['PROMOTIONS'] } })
  })

  it('🔴 dos Pro compran UPSELL_AI: al que conserva UPSELL (v1) se le acepta; al que entró sin ella (v3) se le pide UPSELL', async () => {
    await conVersiones(3)
    const conserva = await negocio({ pro: { entrada: null } })
    const q = await createHybridQuote(conserva.venueId, staffId, { lines: [{ publicationId: ofertas.UPSELL_AI }] })
    expect(await aceptar(conserva.venueId, q)).toMatchObject({ status: 'ACCEPTED' })

    const sinElla = await negocio({ pro: { entrada: 3 } })
    await expect(createHybridQuote(sinElla.venueId, staffId, { lines: [{ publicationId: ofertas.UPSELL_AI }] })).rejects.toMatchObject({
      code: 'HYBRID_DEPENDENCY_TERM',
      details: [expect.objectContaining({ featureCode: 'UPSELL_AI', requiredFeatureCode: 'UPSELL' })],
    })
  })

  it('🔴 un Gratis con RESERVATIONS por la vigente (v4) cotiza y acepta AGGREGATOR_PASSES sin que le pidan RESERVATIONS', async () => {
    await conVersiones(4)
    const { venueId } = await negocio()
    const q = await createHybridQuote(venueId, staffId, { lines: [{ publicationId: ofertas.AGGREGATOR_PASSES }] })
    expect(q.quote).toMatchObject({ offerVersion: 4, featureCodes: ['AGGREGATOR_PASSES'] })
    expect(await aceptar(venueId, q)).toMatchObject({ status: 'ACCEPTED' })
  })

  it('un Gratis con RESERVATIONS por la vigente compra Pro híbrido sin bloqueo (una línea de plan no se frena por lo que trae)', async () => {
    await conVersiones(4)
    const { venueId } = await negocio()
    const q = await createHybridQuote(venueId, staffId, { lines: [{ publicationId: ofertas.PRO }] })
    expect(q.quote).toMatchObject({ offerVersion: 4 })
    expect((q.quote as { lines: { featureCodes: string[] }[] }).lines[0].featureCodes).toContain('RESERVATIONS')
    expect(await aceptar(venueId, q)).toMatchObject({ status: 'ACCEPTED' })
  })

  it('🔴 un Gratis cotiza la campaña Pro (sin CFDI en su composición; la vigente de Pro sí la trae) y CFDI suelta, en los dos órdenes → nunca', async () => {
    await conVersiones(3)
    const { venueId } = await negocio()
    for (const lines of [
      [{ publicationId: ofertas.PRO }, { publicationId: ofertas.CFDI }],
      [{ publicationId: ofertas.CFDI }, { publicationId: ofertas.PRO }],
    ])
      await expect(createHybridQuote(venueId, staffId, { lines })).rejects.toThrow(/incluida/i)
    expect(await prisma.hybridPurchase.count({ where: { venueId } })).toBe(0)
  })

  it('🔴 Pro → Gratis conservando RESERVATIONS suelta (Gratis no la trae): se cotiza y se acepta', async () => {
    await conVersiones(3)
    const { venueId, subscriptionId } = await negocio({ pro: { entrada: null } })
    mockCreditoDeOrigen.mockResolvedValue({ sourceSubscriptionId: subscriptionId, sourceInvoiceId: unico('in_'), amount: '0.00' })
    const r = await repartosPublicados({ sinCache: true, estricto: true })
    // Lo que el Pro saliente daba con SU entrada (la v1), menos lo que se queda: RESERVATIONS suelta y lo de Gratis.
    const sigue = new Set([...FREE_TIER_CODES, 'RESERVATIONS', ...codigosDelPlan({ legacy: [], campana: [], pagadas: [] }, r)])
    const deja = codigosDelPlan({ legacy: ['PRO'], campana: [], pagadas: [{ tier: 'PRO', entrada: 1 }] }, r).filter(c => !sigue.has(c))
    expect(deja).toEqual(expect.arrayContaining(['PROMOTIONS', 'UPSELL', 'CFDI', 'INVENTORY_TRACKING']))
    const q = await createHybridQuote(venueId, staffId, {
      lines: [{ publicationId: ofertas.RESERVATIONS }],
      replaceSubscriptionIds: [subscriptionId!],
      dropFeatureCodes: deja,
    })
    expect(q.quote).toMatchObject({ offerVersion: 3, replaces: [subscriptionId], featureCodes: ['RESERVATIONS'] })
    expect(await aceptar(venueId, q)).toMatchObject({ status: 'ACCEPTED' })
  })
})

describe('la cotización cita la vigente y la aceptación la revisa bajo el candado de la oferta', () => {
  it('🔴 cotizar sólo RESERVATIONS con la v3 guarda la versión 3; aceptarla sin publicar nada la acepta', async () => {
    await conVersiones(3)
    const { venueId } = await negocio()
    const q = await createHybridQuote(venueId, staffId, { lines: [{ publicationId: ofertas.RESERVATIONS }] })
    expect(q.quote).toMatchObject({ offerVersion: 3 })
    expect(await aceptar(venueId, q)).toMatchObject({ status: 'ACCEPTED' })
  })

  it('se cotiza RESERVATIONS suelta, se publica RESERVATIONS en Gratis y luego se acepta → rechazada y no se cobra', async () => {
    await conVersiones(3)
    const { venueId } = await negocio()
    const q = await createHybridQuote(venueId, staffId, { lines: [{ publicationId: ofertas.RESERVATIONS }] })
    await prisma.$transaction(publicarV4)
    olvidarRepartos()
    const r = await resultado(aceptar(venueId, q))
    expect(r.error).toBeTruthy()
    expect(await prisma.hybridPurchase.findUniqueOrThrow({ where: { id: q.id } })).toMatchObject({ status: 'QUOTED', acceptedAt: null })
    expect(await prisma.hybridRedemption.count({ where: { purchaseId: q.id } })).toBe(0)
  })

  it('🔴 la aceptación toma el candado y lee la v3; la publicación de la v4 espera; la aceptación guarda; la publicación termina', async () => {
    await conVersiones(3)
    const { venueId } = await negocio()
    const q = await createHybridQuote(venueId, staffId, { lines: [{ publicationId: ofertas.RESERVATIONS }] })
    let entro!: () => void
    let soltar!: () => void
    const adentro = new Promise<void>(r => (entro = r))
    const pausa = new Promise<void>(r => (soltar = r))
    const original = productos.lockProducts
    // Los candados de producto van DESPUÉS del de la oferta: aquí la aceptación ya lo tiene y ya leyó la vigente.
    const espia = jest.spyOn(productos, 'lockProducts').mockImplementationOnce(async (tx, keys) => {
      entro()
      await pausa
      return original(tx, keys)
    })
    try {
      const aceptacion = resultado(aceptar(venueId, q))
      await adentro
      let publicada = false
      const publicacion = prisma.$transaction(publicarV4, { maxWait: 20_000, timeout: 20_000 }).then(() => {
        publicada = true
      })
      let espera = false
      try {
        espera = await alguienEsperaUnCandadoAsesor()
      } finally {
        soltar()
      }
      expect(espera).toBe(true)
      const r = await aceptacion
      await publicacion
      expect(r.error).toBeNull()
      expect(r.value).toMatchObject({ status: 'ACCEPTED' })
      expect(publicada).toBe(true)
      expect((await repartosPublicados({ sinCache: true })).vigente).toBe(4)
    } finally {
      espia.mockRestore()
    }
  })

  it('🔴 al revés: la publicación tiene el candado; la aceptación espera, lee la v4 y rechaza sin cobrar', async () => {
    await conVersiones(3)
    const { venueId } = await negocio()
    const q = await createHybridQuote(venueId, staffId, { lines: [{ publicationId: ofertas.RESERVATIONS }] })
    let entro!: () => void
    let soltar!: () => void
    const adentro = new Promise<void>(r => (entro = r))
    const pausa = new Promise<void>(r => (soltar = r))
    const publicacion = prisma.$transaction(
      async tx => {
        await publicarV4(tx)
        entro()
        await pausa
      },
      { maxWait: 20_000, timeout: 20_000 },
    )
    await adentro
    let aceptacion: ReturnType<typeof resultado> | null = null
    let espera = false
    try {
      aceptacion = resultado(aceptar(venueId, q))
      espera = await alguienEsperaUnCandadoAsesor()
    } finally {
      soltar()
    }
    await publicacion
    const r = await aceptacion!
    expect(espera).toBe(true)
    expect(r.error).toMatchObject({ statusCode: 409 })
    expect(await prisma.hybridPurchase.findUniqueOrThrow({ where: { id: q.id } })).toMatchObject({ status: 'QUOTED', acceptedAt: null })
    expect(await prisma.hybridRedemption.count({ where: { purchaseId: q.id } })).toBe(0)
  })
})

describe('con la vigente dañada, cotizar y aceptar son 503 por el camino de verdad', () => {
  it('🔴 una función suelta, una línea de plan y la aceptación de una cotización hecha antes → 503 PLAN_NOT_CONFIGURED', async () => {
    await conVersiones(3)
    const { venueId } = await negocio()
    const antes = await createHybridQuote(venueId, staffId, { lines: [{ publicationId: ofertas.RESERVATIONS }] })
    // Se publica una v5 que no pasa el esquema (sólo con el trigger quitado a mano podría pasar en producción).
    const rota = await prisma.planOfferVersion.create({
      data: {
        status: 'PUBLISHED',
        number: 5,
        definition: { schemaVersion: 1 },
        createdById: staffId,
        publishedById: staffId,
        publishedAt: new Date(),
      },
      select: { id: true },
    })
    await prisma.planOfferVersion.updateMany({ where: { number: 3 }, data: { status: 'SUPERSEDED' } })
    await prisma.planOfferPointer.update({ where: { id: 'vigente' }, data: { currentVersionId: rota.id } })
    olvidarRepartos()

    const otro = await negocio()
    for (const lines of [[{ publicationId: ofertas.RESERVATIONS }], [{ publicationId: ofertas.PRO }]])
      await expect(createHybridQuote(otro.venueId, staffId, { lines })).rejects.toMatchObject({
        statusCode: 503,
        code: 'PLAN_NOT_CONFIGURED',
      })
    expect(await prisma.hybridPurchase.count({ where: { venueId: otro.venueId } })).toBe(0)

    await expect(aceptar(venueId, antes)).rejects.toMatchObject({ statusCode: 503, code: 'PLAN_NOT_CONFIGURED' })
    expect(await prisma.hybridPurchase.findUniqueOrThrow({ where: { id: antes.id } })).toMatchObject({ status: 'QUOTED', acceptedAt: null })
  })
})
