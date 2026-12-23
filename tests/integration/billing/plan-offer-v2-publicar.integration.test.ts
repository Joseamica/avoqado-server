/**
 * Planes libres A6: publicar una oferta v2 (todos los planes) contra Postgres REAL.
 *
 * Mide lo que la suite unitaria no puede: que las seis listas de Gratis + BASICO_2 + Pro + Premium (3 de pago × mensual y anual)
 * nacen con su código y su slug sin chocar con los índices únicos de la base, que el puntero y las seis listas se mueven en UNA
 * transacción, y que el catálogo (`bestOffersByProduct`, el SQL de verdad) deja de vender Pro al ocultarlo y lo vuelve a vender al
 * regresarlo a la venta (`listed`).
 *
 * Stripe se simula entero (`jest.mock('stripe')`, con `product_data` para el plan nuevo) y la preparación de las listas híbridas
 * sólo estampa ids falsos. Los dos interruptores de código se simulan listos (el de Planes libres se puede apagar por caso). Las
 * listas de los planes de otras suites se aparcan y se restauran; las filas de la oferta se borran antes y después.
 */

const mockStripe = {
  precios: new Map<string, Record<string, any>>(),
  productosNuevos: 0,
}
const mockNoExiste = (que: string) =>
  Object.assign(new Error(`No such ${que}`), { type: 'StripeInvalidRequestError', statusCode: 404, code: 'resource_missing' })
const mockCliente = {
  prices: {
    list: async (params: { lookup_keys: string[] }) => ({
      object: 'list',
      has_more: false,
      data: [...mockStripe.precios.values()].filter(p => params.lookup_keys.includes(p.lookup_key)).map(p => ({ ...p })),
    }),
    retrieve: async (id: string) => {
      const p = mockStripe.precios.get(id)
      if (!p) throw mockNoExiste('price')
      return { ...p }
    },
    create: async (body: Record<string, any>) => {
      const product = body.product ?? `prod_nuevo_${++mockStripe.productosNuevos}`
      const price = {
        id: `price_${body.lookup_key}`,
        object: 'price',
        active: true,
        product,
        currency: body.currency,
        unit_amount: body.unit_amount,
        tax_behavior: body.tax_behavior,
        recurring: { ...body.recurring },
        lookup_key: body.lookup_key,
        metadata: { ...body.metadata },
        productData: body.product_data ?? null,
      }
      mockStripe.precios.set(price.id, price)
      return { ...price }
    },
  },
}
jest.mock('stripe', () => jest.fn().mockImplementation(() => mockCliente))
jest.mock('@/services/launchCampaigns/hybridPrices', () => ({
  ensureHybridPublicationPrices: jest.fn(async (id: string) =>
    require('@/utils/prismaClient').default.hybridOfferPublication.update({
      where: { id },
      data: { stripeProductId: `prod_a6_${id}`, stripePriceId: `price_a6_${id}` },
    }),
  ),
}))
jest.mock('@/services/billing/planesEditablesListos', () => ({
  SERVIDOR_LISTO_PARA_PLANES_EDITABLES: true,
  cuponDeIntroduccionExcluidoConVersion: () => true,
}))
const mockPlanesLibres = { listos: true, transferencia: false }
jest.mock('@/services/billing/planesLibresListos', () => ({
  get PLANES_LIBRES_LISTOS() {
    return mockPlanesLibres.listos
  },
  // Codex C r3 #2 y #3 (Astra): la primera v2 estrena el registro de depósitos, que espera la corrección de capturas. B (founder,
  // 20-dic): sólo con la transferencia prendida.
  CORREGIR_CAPTURAS_SPEI_LISTO: true,
  get TRANSFERENCIA_DEL_PLAN_LISTA() {
    return mockPlanesLibres.transferencia
  },
}))

import prisma from '@/utils/prismaClient'
import { publicarVersion } from '@/services/billing/planOfferPublisher'
import { ofertaDeRespaldo } from '@/services/billing/planOffer'
import { __resetInterruptorPlanesParaPruebas } from '@/services/billing/interruptorPlanesEditables'
import { bestOffersByProduct } from '@/services/launchCampaigns/hybridBestOffer'
import { getPublicHybridOffer, listPublicHybridOffers } from '@/services/launchCampaigns/hybridCampaign.service'
import { compileHybridPublication } from '@/services/launchCampaigns/hybridOffer.service'
import { entradaV2Valida } from '@tests/__helpers__/planOfferFixtures'
import type { PlanOfferInputV2 } from '@/services/billing/problemasDeLaOfertaV2'
import { estreno, habiaEstreno } from '../depositos/depositos.fixture'

const stamp = `${Date.now().toString(36)}${process.pid}`.toUpperCase()
const PLANES_DE_PAGO = ['BASICO_2', 'PRO', 'PREMIUM']
const KEYS = PLANES_DE_PAGO.flatMap(id => [`PLAN:${id}`, `PLAN:${id}:YEARLY`])
const CODIGOS = PLANES_DE_PAGO.flatMap(id => [`L_PLAN_${id}`, `LA_PLAN_${id}`])
const SLUGS = PLANES_DE_PAGO.flatMap(id => {
  const s = id.toLowerCase().replace(/_/g, '-')
  return [`lista-plan-${s}`, `lista-anual-plan-${s}`]
})
const productos = { PRO: `prod_a6_pro_${stamp}`, PREMIUM: `prod_a6_premium_${stamp}` }

let staffId: string
let preparada = false
const featuresOriginales: Array<{ code: string; existia: boolean; stripeProductId: string | null; active: boolean }> = []
let listasAparcadas: { id: string; listProductKey: string | null; code: string; slug: string }[] = []
let campanasAparcadas: string[] = []

const lasListasDeLosPlanes = () =>
  prisma.hybridCampaign.findMany({
    where: { purpose: 'LIST', OR: [{ listProductKey: { in: KEYS } }, { code: { in: CODIGOS } }, { slug: { in: SLUGS } }] },
    select: { id: true, listProductKey: true, code: true, slug: true },
    take: 20,
  })
const borrarLaOferta = async () => {
  await prisma.planOfferPointer.deleteMany({})
  await prisma.planOfferVersion.deleteMany({})
  await prisma.interruptorDePlataforma.deleteMany({ where: { clave: 'PLANES_EDITABLES' } })
}
const revision = async () => (await prisma.planOfferPointer.findUniqueOrThrow({ where: { id: 'vigente' } })).revision
const publicar = async (entrada: PlanOfferInputV2) => publicarVersion(entrada, await revision(), staffId)
const conEstado = (id: string, estado: 'EN_VENTA' | 'OCULTO' | 'RETIRADO'): PlanOfferInputV2 => {
  const e = entradaV2Valida()
  e.planes = e.planes.map(p => (p.id === id ? { ...p, estado } : p))
  return e
}
const listaDe = (key: string) => prisma.hybridCampaign.findFirstOrThrow({ where: { purpose: 'LIST', listProductKey: key } })
const elCatalogo = () => bestOffersByProduct({ id: `org_a6_${stamp}`, createdAt: new Date() }, new Date(Date.now() + 1000))
const promocionesCreadas: string[] = []
/** Una promoción clásica de Pro (`planTier`), a la mitad del precio de la lista de Pro que la v2 publicó, vigente y listada. */
const promocionClasicaDePro = async () => {
  const lista = await listaDe('PLAN:PRO')
  const listPrice = (
    (await prisma.hybridOfferPublication.findUniqueOrThrow({ where: { id: lista.currentPublicationId! } })).definition as any
  ).terms.price as number
  const compilada = compileHybridPublication({
    schemaVersion: 1,
    kind: 'PLAN',
    planTier: 'PRO',
    terms: {
      currency: 'MXN',
      interval: 'MONTHLY',
      price: Math.round(listPrice * 50) / 100,
      taxIncluded: true,
      promotionCycles: 3,
      renewal: { kind: 'SAME_PRICE' },
    },
  })
  const name = `Promo Pro ${stamp}`
  const slug = `promo-pro-${stamp.toLowerCase()}`
  const campana = await prisma.hybridCampaign.create({
    data: {
      code: `PROMO_PRO_${stamp}`.slice(0, 32),
      slug,
      name,
      draftDefinition: compilada.definition as never,
      status: 'ACTIVE',
      purpose: 'PROMOTION',
      startsAt: new Date(Date.now() - 60_000),
      endsAt: new Date(Date.now() + 86_400_000),
      capacity: 10,
      audience: 'ALL',
      listed: true,
      createdById: staffId,
    },
  })
  promocionesCreadas.push(campana.id)
  const publicacion = await prisma.hybridOfferPublication.create({
    data: {
      campaignId: campana.id,
      version: 1,
      name,
      definition: compilada.definition as never,
      definitionHash: compilada.definitionHash,
      includedFeatureCodes: compilada.includedFeatureCodes,
      stripeProductId: `prod_a6_promo_${stamp}`,
      stripePriceId: `price_a6_promo_${stamp}`,
      createdById: staffId,
    },
  })
  await prisma.hybridCampaign.update({ where: { id: campana.id }, data: { currentPublicationId: publicacion.id } })
  return { publicationId: publicacion.id, listPrice, name, slug }
}

beforeAll(async () => {
  if (!/test|hybrid/i.test(new URL(process.env.TEST_DATABASE_URL!).pathname)) throw new Error('Disposable DB required')
  preparada = true
  await borrarLaOferta()
  staffId = (
    await prisma.staff.create({ data: { email: `plan-offer-v2-${stamp.toLowerCase()}@example.com`, firstName: 'Oferta', lastName: 'V2' } })
  ).id
  for (const [code, product] of [
    ['PLAN_PRO', productos.PRO],
    ['PLAN_PREMIUM', productos.PREMIUM],
  ] as const) {
    const antes = await prisma.feature.findUnique({ where: { code } })
    featuresOriginales.push({ code, existia: !!antes, stripeProductId: antes?.stripeProductId ?? null, active: antes?.active ?? true })
    await prisma.feature.upsert({
      where: { code },
      create: {
        code,
        name: code === 'PLAN_PRO' ? 'Plan Pro' : 'Plan Premium',
        category: 'OPERATIONS',
        monthlyPrice: 999,
        stripeProductId: product,
      },
      update: { stripeProductId: product, active: true },
    })
  }
  listasAparcadas = await lasListasDeLosPlanes()
  for (const { id } of listasAparcadas)
    await prisma.hybridCampaign.update({
      where: { id },
      data: { listProductKey: `FEATURE:PARKED_${id}`, code: `PARKED_${id}`, slug: `parked-${id}` },
    })
  campanasAparcadas = (await prisma.launchCampaign.findMany({ where: { status: 'ACTIVE' }, select: { id: true }, take: 100 })).map(
    c => c.id,
  )
  if (campanasAparcadas.length)
    await prisma.launchCampaign.updateMany({ where: { id: { in: campanasAparcadas } }, data: { status: 'PAUSED' } })

  // La v1 de hoy, con los precios de las llaves en Stripe, y el interruptor de planes editables prendido.
  const d = ofertaDeRespaldo()
  const llave = (id: string, product: string, unit: number, interval: 'month' | 'year') =>
    mockStripe.precios.set(id, {
      id,
      object: 'price',
      active: true,
      product,
      currency: 'mxn',
      unit_amount: unit,
      tax_behavior: 'inclusive',
      recurring: { interval, interval_count: 1 },
      lookup_key: id,
      metadata: {},
    })
  for (const tier of ['PRO', 'PREMIUM'] as const)
    for (const periodo of ['monthly', 'annual'] as const) {
      const id = `price_key_${tier.toLowerCase()}_${periodo}`
      d[tier][periodo].stripePriceId = id
      llave(id, productos[tier], d[tier][periodo].grossCents, periodo === 'monthly' ? 'month' : 'year')
    }
  const v1 = await prisma.planOfferVersion.create({
    data: { status: 'PUBLISHED', number: 1, definition: d as never, createdById: staffId, publishedById: staffId, publishedAt: new Date() },
  })
  await prisma.planOfferPointer.create({ data: { id: 'vigente', currentVersionId: v1.id, revision: 1 } })
  await prisma.interruptorDePlataforma.create({ data: { clave: 'PLANES_EDITABLES', desde: new Date(), actualizadoPor: staffId } })
  __resetInterruptorPlanesParaPruebas()
})

afterAll(async () => {
  if (!preparada) return
  await borrarLaOferta()
  __resetInterruptorPlanesParaPruebas()
  if (campanasAparcadas.length)
    await prisma.launchCampaign.updateMany({ where: { id: { in: campanasAparcadas } }, data: { status: 'ACTIVE' } })
  // Las listas de esta suite no se pueden borrar (sus publicaciones tampoco): se retiran y se devuelven las aparcadas.
  for (const { id } of await lasListasDeLosPlanes())
    await prisma.hybridCampaign.update({
      where: { id },
      data: {
        listProductKey: `FEATURE:RETIRED_${id}`,
        code: `RETIRED_${id}`,
        slug: `retired-${id}`,
        status: 'PAUSED',
        pendingPublicationId: null,
      },
    })
  // La promoción de esta suite tampoco se puede borrar (su publicación no): se termina y se saca de «Ver ofertas».
  if (promocionesCreadas.length)
    await prisma.hybridCampaign.updateMany({ where: { id: { in: promocionesCreadas } }, data: { status: 'ENDED', listed: false } })
  for (const { id, listProductKey, code, slug } of listasAparcadas)
    await prisma.hybridCampaign.update({ where: { id }, data: { listProductKey, code, slug } })
  for (const f of featuresOriginales) {
    if (f.existia) await prisma.feature.update({ where: { code: f.code }, data: { stripeProductId: f.stripeProductId, active: f.active } })
    else await prisma.feature.deleteMany({ where: { code: f.code } })
  }
  if (staffId) await prisma.staff.deleteMany({ where: { id: staffId } })
})

describe('Planes libres A6: publicar una v2 contra Postgres real', () => {
  it('con el interruptor de Planes libres apagado, la PRIMERA v2 responde 409 PLANES_LIBRES_APAGADO y no escribe nada', async () => {
    mockPlanesLibres.listos = false
    try {
      await expect(publicar(entradaV2Valida())).rejects.toMatchObject({ statusCode: 409, code: 'PLANES_LIBRES_APAGADO' })
    } finally {
      mockPlanesLibres.listos = true
    }
    expect(await prisma.planOfferVersion.count()).toBe(1)
    expect(mockStripe.precios.size).toBe(4)
    expect(await lasListasDeLosPlanes()).toHaveLength(0)
  })

  it('publica las seis listas con su código y su slug, y mueve el puntero y las listas juntos', async () => {
    await expect(publicar(entradaV2Valida())).resolves.toMatchObject({ number: 2 })

    const puntero = await prisma.planOfferPointer.findUniqueOrThrow({ where: { id: 'vigente' } })
    expect(puntero.pendingVersionId).toBeNull()
    const version = await prisma.planOfferVersion.findUniqueOrThrow({ where: { id: puntero.currentVersionId! } })
    expect(version.status).toBe('PUBLISHED')
    const def = version.definition as any
    expect(def.planes.map((p: any) => p.id)).toEqual(['FREE', 'BASICO_2', 'PRO', 'PREMIUM'])
    // Pro y Premium conservan los precios de hoy; BASICO_2 nace con su producto (creado con su primer precio) y lo reusa en el anual.
    expect(def.planes[2].monthly.stripePriceId).toBe('price_key_pro_monthly')
    const basico = def.planes[1]
    const mensual = mockStripe.precios.get(basico.monthly.stripePriceId)!
    const anual = mockStripe.precios.get(basico.annual.stripePriceId)!
    expect(mensual.lookup_key).toBe(`po_${version.id}_basico_2_monthly`)
    expect(mensual.productData).toMatchObject({ name: 'Plan Avoqado Básico', metadata: { kind: 'PLAN_OFFER_PRODUCT', planId: 'BASICO_2' } })
    expect(anual).toMatchObject({ lookup_key: `po_${version.id}_basico_2_annual`, product: mensual.product, productData: null })

    const ids = version.hybridPublicationIds as Record<string, string>
    const listas = await Promise.all(KEYS.map(listaDe))
    expect(listas.map(l => [l.listProductKey, l.code, l.slug])).toEqual(KEYS.map((k, i) => [k, CODIGOS[i], SLUGS[i]]))
    for (const l of listas) {
      const clave = l.listProductKey!.slice('PLAN:'.length)
      expect(l).toMatchObject({ status: 'ACTIVE', listed: true, currentPublicationId: ids[clave], pendingPublicationId: null })
    }
    const anualDePro = await prisma.hybridOfferPublication.findUniqueOrThrow({ where: { id: ids['PRO:YEARLY'] } })
    expect(anualDePro.definition).toMatchObject({ kind: 'PLAN', planId: 'PRO', terms: { interval: 'YEARLY' } })
  })

  // Codex código r2 #1 y #2, con coherencia B1 r1 #7: con el interruptor prendido, la compra de plan vende los planes de la v2 por su
  // id, así que el catálogo ofrece la lista que la v2 republica por su id mientras el plan esté EN_VENTA (antes no salía). La promoción
  // clásica de Pro, más barata, sigue siendo la mejor, con el precio de esa lista como precio de lista; con Pro oculto se va del catálogo,
  // de «Ver ofertas» (el total lo dice) y de su ficha.
  it('ocultar Pro lo saca del catálogo y de «Ver ofertas» en el mismo movimiento; volverlo a la venta lo regresa', async () => {
    const promo = await promocionClasicaDePro()
    const ventaHibridaAntes = process.env.HYBRID_BILLING_ENABLED
    process.env.HYBRID_BILLING_ENABLED = 'true'
    try {
      const verOfertas = () => listPublicHybridOffers({ q: promo.name })
      const antes = await elCatalogo()
      expect(antes.list.has('PLAN:PRO')).toBe(true)
      expect(antes.best.get('PLAN:PRO')).toMatchObject({ publicationId: promo.publicationId, planTier: 'PRO', listPrice: promo.listPrice })
      expect(await verOfertas()).toMatchObject({ total: 1, items: [{ id: promo.publicationId, purchaseAvailable: true }] })
      expect((await getPublicHybridOffer(promo.slug)).purchaseAvailable).toBe(true)

      await publicar(conEstado('PRO', 'OCULTO'))
      expect((await listaDe('PLAN:PRO')).listed).toBe(false)
      expect((await listaDe('PLAN:PRO:YEARLY')).listed).toBe(false)
      expect((await listaDe('PLAN:PREMIUM')).listed).toBe(true)
      const oculto = await elCatalogo()
      expect(oculto.list.has('PLAN:PRO')).toBe(false)
      expect(oculto.best.has('PLAN:PRO')).toBe(false)
      expect(oculto.list.has('PLAN:PREMIUM')).toBe(true)
      expect(await verOfertas()).toMatchObject({ total: 0, items: [] })
      expect((await getPublicHybridOffer(promo.slug)).purchaseAvailable).toBe(false)
      // La liga del plan oculto la genera el servidor.
      const version = await prisma.planOfferVersion.findFirstOrThrow({ where: { status: 'PUBLISHED' }, orderBy: { number: 'desc' } })
      expect((version.definition as any).planes.find((p: any) => p.id === 'PRO').ligaToken).toMatch(/^[A-Za-z0-9_-]{22}$/)

      await publicar(entradaV2Valida())
      expect((await listaDe('PLAN:PRO')).listed).toBe(true)
      const deVuelta = await elCatalogo()
      expect(deVuelta.list.has('PLAN:PRO')).toBe(true)
      expect(deVuelta.best.get('PLAN:PRO')).toMatchObject({ publicationId: promo.publicationId })
      expect(await verOfertas()).toMatchObject({ total: 1 })
    } finally {
      if (ventaHibridaAntes === undefined) delete process.env.HYBRID_BILLING_ENABLED
      else process.env.HYBRID_BILLING_ENABLED = ventaHibridaAntes
    }
  })

  // B (founder, 20-dic, «b»: al prender, sólo tarjeta; Codex b2-s3 r1 #2): la v2 se publica sin estrenar el registro de depósitos.
  it('B: con la transferencia apagada, publicar una v2 no pone la marca del estreno', async () => {
    const habia = await habiaEstreno()
    await estreno(false)
    try {
      await expect(publicar(conEstado('PRO', 'OCULTO'))).resolves.toMatchObject({ number: expect.any(Number) })
      expect(await prisma.estrenoDelRegistroSpei.count()).toBe(0)
      await publicar(entradaV2Valida())
    } finally {
      await estreno(habia)
    }
  })
})
