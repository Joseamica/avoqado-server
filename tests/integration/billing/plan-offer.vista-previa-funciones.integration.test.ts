/**
 * Planes editables F2, Task 13 — la vista previa dice quién gana, quién conserva y quién pierde, contra Postgres REAL.
 *
 * Las versiones, el puntero, las filas de plan, las sueltas, el contrato híbrido de una función y el módulo de comisiones de una
 * organización son reales: el acceso de «antes» y «después» lo deciden los resolvedores por lote de las rutas. Stripe se simula
 * (`stripe.subscriptions.retrieve`): nunca se llama de verdad.
 *
 * La vista previa cuenta TODOS los negocios de la base, así que cada número se mide como diferencia contra una vista previa tomada
 * antes de sembrar (en el CI otras suites pueden dejar negocios en la misma base).
 *
 *   DOTENV_CONFIG_PATH=<avoqado-server>/.env node scripts/run-with-launch-campaigns-test-db.cjs npx jest --selectProjects integration \
 *     --runInBand --runTestsByPath tests/integration/billing/plan-offer.vista-previa-funciones.integration.test.ts
 */
import prisma from '@/utils/prismaClient'

jest.mock('@/services/billing/funcionesListas', () => ({ FUNCIONES_EDITABLES_LISTAS: true }))

import { stripe } from '@/services/stripe.service'
import { olvidarRepartos } from '@/services/access/repartosDeLaOferta'
import { REPARTO_V1 } from '@/services/access/repartoDePlanes'
import { definicionDesdeEntrada, entradaDesdeDefinicion, type PlanOfferDefinition } from '@/services/billing/planOffer'
import { vistaPreviaDeLaOferta, type VistaPrevia } from '@/services/billing/planOfferPreview'
import { pagadasAparteDeLaVersion, pagadasAparteTrasPublicar } from '@/services/billing/planOfferImpacto'
import { definicionDePrueba } from '@tests/__helpers__/planOfferFixtures'

jest.setTimeout(60_000)

const stamp = `${Date.now()}${process.pid}`
const DIA = 86_400_000
const en = (dias: number) => new Date(Date.now() + dias * DIA)
let n = 0
const unico = (prefijo: string) => `${prefijo}_vpf${stamp}_${++n}`

// ---------------------------------------------------------------------------------------------------------------------------
// Stripe simulado: el estado de cada suscripción; una que no está aquí «no existe».
// ---------------------------------------------------------------------------------------------------------------------------
const estadosEnStripe = new Map<string, string>()
let retrieve: jest.SpyInstance

// ---------------------------------------------------------------------------------------------------------------------------
// La oferta: v1 (sin listas) y las dos entradas que se revisan
// ---------------------------------------------------------------------------------------------------------------------------
const V1 = definicionDePrueba() as unknown as PlanOfferDefinition
const sin = (lista: readonly string[], ...fuera: string[]) => lista.filter(c => !fuera.includes(c))
const conFunciones = (FREE: string[], PRO: string[], PREMIUM: string[]) => {
  const e = entradaDesdeDefinicion(V1)
  return { FREE: { ...e.FREE, features: FREE }, PRO: { ...e.PRO, features: PRO }, PREMIUM: { ...e.PREMIUM, features: PREMIUM } }
}
/** RESERVATIONS a Gratis, PROMOTIONS sale de Pro y DEVICE_MENUS sale de todos. */
const ENTRADA_A = conFunciones(['RESERVATIONS'], sin(REPARTO_V1.PRO, 'PROMOTIONS', 'DEVICE_MENUS'), sin(REPARTO_V1.PREMIUM, 'DEVICE_MENUS'))
/** COMMISSIONS sale de Premium. */
const ENTRADA_B = conFunciones([], [...REPARTO_V1.PRO], sin(REPARTO_V1.PREMIUM, 'COMMISSIONS'))

async function borrarLaOferta() {
  await prisma.planOfferPointer.deleteMany({})
  await prisma.planOfferVersion.deleteMany({})
  olvidarRepartos()
}

async function sembrarV1() {
  await borrarLaOferta()
  const v1 = await prisma.planOfferVersion.create({
    data: { status: 'PUBLISHED', number: 1, definition: V1 as object, createdById: 'qa', publishedById: 'qa', publishedAt: en(-30) },
  })
  await prisma.planOfferPointer.create({ data: { id: 'vigente', currentVersionId: v1.id, revision: 1 } })
  olvidarRepartos()
  return v1.id
}

/** Lo que hace publicar al final: la v2 con la entrada A queda vigente y la v1 pasa a SUPERSEDED. */
async function publicarEntradaA(v1Id: string) {
  const definition = definicionDesdeEntrada(ENTRADA_A, V1)
  await prisma.$transaction(async tx => {
    const v2 = await tx.planOfferVersion.create({
      data: {
        status: 'PUBLISHED',
        number: 2,
        definition: definition as object,
        createdById: 'qa',
        publishedById: 'qa',
        publishedAt: new Date(),
      },
    })
    await tx.planOfferVersion.update({ where: { id: v1Id }, data: { status: 'SUPERSEDED' } })
    await tx.planOfferPointer.update({ where: { id: 'vigente' }, data: { currentVersionId: v2.id, revision: 2 } })
  })
  olvidarRepartos()
}

// ---------------------------------------------------------------------------------------------------------------------------
// Los negocios
// ---------------------------------------------------------------------------------------------------------------------------
interface Fila {
  code: string
  stripe?: string
  entrada?: number
  endDate?: Date
  suspendida?: boolean
  apagada?: boolean
}
interface Caso {
  nombre: string
  filas?: Fila[]
  /** Contrato híbrido de UNA función con su suscripción. */
  contratoDeUnaFuncion?: { code: string; stripe: string }
  /** Contrato híbrido de un paquete («elige N») con su selección actual (Codex b23 #6). */
  contratoDePaquete?: { codes: string[]; stripe: string }
  /** P3 (planes libres): un plan v2 pagado con tarjeta (`planId`, `planTier: null`), que trae esas funciones. */
  contratoDePlanV2?: { codes: string[]; stripe: string }
  /** El módulo de comisiones prendido en su organización. */
  moduloDeComisiones?: boolean
  /** Por default el de la base (ONBOARDING, un negocio real). */
  status?: 'CLOSED' | 'LIVE_DEMO'
}

const CASOS: Caso[] = [
  // Gratis que ya pagan RESERVATIONS aparte (entra a Gratis).
  { nombre: 'Gratis con suelta suspendida', filas: [{ code: 'RESERVATIONS', stripe: 'sub_atrasada', suspendida: true }] },
  { nombre: 'Gratis con contrato de una función', contratoDeUnaFuncion: { code: 'RESERVATIONS', stripe: 'sub_contrato' } },
  { nombre: 'Gratis con suelta cancelada', filas: [{ code: 'RESERVATIONS', stripe: 'sub_cancelada', apagada: true }] },
  {
    nombre: 'Gratis con paquete que trae RESERVATIONS',
    contratoDePaquete: { codes: ['PROMOTIONS', 'RESERVATIONS'], stripe: 'sub_paquete' },
  },
  { nombre: 'Con un plan v2 que trae RESERVATIONS', contratoDePlanV2: { codes: ['PROMOTIONS', 'RESERVATIONS'], stripe: 'sub_plan_v2' } },
  // Pro
  { nombre: 'Pro de cortesía con PROMOTIONS propia', filas: [{ code: 'PLAN_PRO' }, { code: 'PROMOTIONS' }] },
  { nombre: 'Pro con Stripe (a)', filas: [{ code: 'PLAN_PRO', stripe: 'sub_pro_a' }] },
  { nombre: 'Pro con Stripe (b)', filas: [{ code: 'PLAN_PRO', stripe: 'sub_pro_b', entrada: 1 }] },
  { nombre: 'Pro de cortesía', filas: [{ code: 'PLAN_PRO' }] },
  // Premium
  { nombre: 'Premium con Stripe', filas: [{ code: 'PLAN_PREMIUM', stripe: 'sub_premium' }] },
  { nombre: 'Premium de cortesía con el módulo de comisiones', filas: [{ code: 'PLAN_PREMIUM' }], moduloDeComisiones: true },
  { nombre: 'Premium de prueba con suscripción', filas: [{ code: 'PLAN_PREMIUM', stripe: 'sub_prueba', endDate: en(20) }] },
  { nombre: 'Premium de prueba sin suscripción', filas: [{ code: 'PLAN_PREMIUM', endDate: en(20) }] },
  // Dos planes a la vez: cuenta UNA vez por función, en el más alto (Premium); su Pro pagado de la v1 es otra vía.
  {
    nombre: 'Premium de cortesía y Pro con Stripe',
    filas: [{ code: 'PLAN_PREMIUM' }, { code: 'PLAN_PRO', stripe: 'sub_pro_doble', entrada: 1 }],
  },
]
const CODIGOS = ['PLAN_PRO', 'PLAN_PREMIUM', 'RESERVATIONS', 'PROMOTIONS', 'DEVICE_MENUS', 'COMMISSIONS']

const sembrados = new Map<string, { venueId: string; organizationId: string }>()
const featurePorCodigo = new Map<string, string>()
let featuresCreadas: string[] = []
let moduloCreado: string | null = null
const hibridos: { campaign: string; publication: string; purchase: string; contract: string }[] = []
let v1Id = ''
let base: { a: VistaPrevia; b: VistaPrevia }

/** El nombre de cada negocio lleva el sello: se encuentra entre los de otras suites. */
const nombreDe = (caso: string) => `${caso} ${stamp}`

async function contratoDeUnaFuncion(venueId: string, code: string | string[], subscriptionId: string, planId?: string) {
  const codes = typeof code === 'string' ? [code] : code
  const key = unico('hc')
  const definition = {
    schemaVersion: 1,
    kind: 'FEATURES',
    featureCodes: codes,
    terms: { currency: 'MXN', interval: 'MONTHLY', price: 199, taxIncluded: true, promotionCycles: null, renewal: { kind: 'SAME_PRICE' } },
  }
  const campaign = await prisma.hybridCampaign.create({
    data: {
      code: key,
      slug: key,
      name: key,
      draftDefinition: definition,
      startsAt: en(-30),
      endsAt: en(30),
      capacity: 5,
      audience: 'ALL',
      createdById: 'qa',
    },
  })
  const publication = await prisma.hybridOfferPublication.create({
    data: {
      campaignId: campaign.id,
      version: 1,
      name: key,
      definition,
      definitionHash: 'd'.repeat(64),
      includedFeatureCodes: codes,
      createdById: 'qa',
    },
  })
  const purchase = await prisma.hybridPurchase.create({
    data: {
      venueId,
      quotedById: 'qa',
      quote: { schemaVersion: 1, featureCodes: codes },
      quoteHash: key,
      quoteExpiresAt: en(1),
      status: 'COMPLETED',
      stripeSubscriptionId: subscriptionId,
    },
  })
  const contract = await prisma.hybridContract.create({
    data: {
      venueId,
      purchaseId: purchase.id,
      publicationId: publication.id,
      stripeSubscriptionId: subscriptionId,
      stripeItemId: `si_${key}`,
      featureCodes: codes,
      planTier: null,
      ...(planId ? { planId } : {}),
      startsAt: en(-10),
      paidThrough: en(20),
    },
  })
  hibridos.push({ campaign: campaign.id, publication: publication.id, purchase: purchase.id, contract: contract.id })
}

async function sembrarNegocio(caso: Caso) {
  const organizationId = (
    await prisma.organization.create({ data: { name: unico('org'), email: `${unico('org')}@example.test`, phone: '5550000000' } })
  ).id
  const venueId = (
    await prisma.venue.create({
      data: {
        name: nombreDe(caso.nombre),
        slug: unico('v').toLowerCase(),
        organizationId,
        ...(caso.status ? { status: caso.status } : {}),
      },
    })
  ).id
  for (const fila of caso.filas ?? []) {
    await prisma.venueFeature.create({
      data: {
        venueId,
        featureId: featurePorCodigo.get(fila.code)!,
        active: !fila.apagada,
        monthlyPrice: 199,
        stripeSubscriptionId: fila.stripe ?? null,
        planOfferVersionNumber: fila.entrada ?? null,
        endDate: fila.endDate ?? null,
        suspendedAt: fila.suspendida ? en(-2) : null,
      },
    })
  }
  if (caso.contratoDeUnaFuncion) await contratoDeUnaFuncion(venueId, caso.contratoDeUnaFuncion.code, caso.contratoDeUnaFuncion.stripe)
  if (caso.contratoDePaquete) await contratoDeUnaFuncion(venueId, caso.contratoDePaquete.codes, caso.contratoDePaquete.stripe)
  if (caso.contratoDePlanV2) await contratoDeUnaFuncion(venueId, caso.contratoDePlanV2.codes, caso.contratoDePlanV2.stripe, 'BASICO_2')
  if (caso.moduloDeComisiones) {
    await prisma.organizationModule.create({
      data: { organizationId, moduleId: moduloCreado ?? (await moduloDeComisiones()), enabledBy: 'qa' },
    })
  }
  sembrados.set(caso.nombre, { venueId, organizationId })
}

async function moduloDeComisiones(): Promise<string> {
  const existente = await prisma.module.findUnique({ where: { code: 'COMMISSIONS' }, select: { id: true, active: true } })
  if (existente?.active) return existente.id
  if (existente) throw new Error('El módulo COMMISSIONS existe apagado en esta base: la prueba no lo toca')
  const creado = await prisma.module.create({ data: { code: 'COMMISSIONS', name: 'Comisiones', defaultConfig: {} } })
  moduloCreado = creado.id
  return creado.id
}

beforeAll(async () => {
  retrieve = jest.spyOn(stripe.subscriptions, 'retrieve').mockImplementation((async (id: string) => {
    const status = estadosEnStripe.get(id)
    if (!status) throw Object.assign(new Error('No such subscription'), { code: 'resource_missing', statusCode: 404 })
    return { id, status, items: { data: [], has_more: false }, metadata: {} }
  }) as never)
  estadosEnStripe.set('sub_atrasada', 'past_due')
  estadosEnStripe.set('sub_contrato', 'active')
  estadosEnStripe.set('sub_paquete', 'active')
  estadosEnStripe.set('sub_plan_v2', 'active')
  estadosEnStripe.set('sub_cancelada', 'canceled')

  v1Id = await sembrarV1()
  // La foto de ANTES de sembrar: lo que dejen otras suites en la misma base.
  base = { a: await vistaPreviaDeLaOferta(ENTRADA_A), b: await vistaPreviaDeLaOferta(ENTRADA_B) }

  const existentes = await prisma.feature.findMany({ where: { code: { in: CODIGOS } }, select: { code: true }, take: CODIGOS.length })
  const yaEstan = new Set(existentes.map(f => f.code))
  featuresCreadas = CODIGOS.filter(c => !yaEstan.has(c))
  await prisma.feature.createMany({
    data: featuresCreadas.map(code => ({ code, name: code, category: 'OPERATIONS' as const, monthlyPrice: 199 })),
  })
  for (const f of await prisma.feature.findMany({
    where: { code: { in: CODIGOS } },
    select: { id: true, code: true },
    take: CODIGOS.length,
  }))
    featurePorCodigo.set(f.code, f.id)
  for (const caso of CASOS) await sembrarNegocio(caso)
})

afterAll(async () => {
  retrieve?.mockRestore()
  const venueIds = [...sembrados.values()].map(s => s.venueId)
  const organizationIds = [...sembrados.values()].map(s => s.organizationId)
  if (hibridos.length) {
    const de = (k: 'campaign' | 'publication' | 'purchase' | 'contract') => hibridos.map(h => h[k])
    // La compra y la publicación son inmutables por trigger: se borran con los triggers apagados SÓLO aquí y SÓLO por sus ids.
    await prisma.$transaction(async tx => {
      await tx.$executeRaw`SET LOCAL session_replication_role = replica`
      await tx.hybridContract.deleteMany({ where: { id: { in: de('contract') } } })
      await tx.hybridPurchase.deleteMany({ where: { id: { in: de('purchase') } } })
      await tx.hybridOfferPublication.deleteMany({ where: { id: { in: de('publication') } } })
      await tx.hybridCampaign.deleteMany({ where: { id: { in: de('campaign') } } })
    })
  }
  await prisma.organizationModule.deleteMany({ where: { organizationId: { in: organizationIds } } })
  await prisma.venueFeature.deleteMany({ where: { venueId: { in: venueIds } } })
  await prisma.venue.deleteMany({ where: { id: { in: venueIds } } })
  await prisma.organization.deleteMany({ where: { id: { in: organizationIds } } })
  if (moduloCreado) await prisma.module.deleteMany({ where: { id: moduloCreado } })
  await prisma.feature.deleteMany({ where: { code: { in: featuresCreadas } } })
  await borrarLaOferta()
})

// ---------------------------------------------------------------------------------------------------------------------------
// Lectura de la vista previa
// ---------------------------------------------------------------------------------------------------------------------------
type Lado = 'conservan' | 'pierden'
const cuantos = (v: VistaPrevia, lado: Lado, plan: string, code: string) =>
  v.funciones?.[lado].find(x => x.plan === plan && x.code === code)?.negocios ?? 0
/** Cuántos de MIS negocios: lo de la vista previa menos lo que ya había antes de sembrar. */
const delta = (v: VistaPrevia, b: VistaPrevia, lado: Lado, plan: string, code: string) =>
  cuantos(v, lado, plan, code) - cuantos(b, lado, plan, code)
const pagadas = (v: VistaPrevia, plan: string, code: string) => v.funciones?.pagadasAparte.find(p => p.plan === plan && p.code === code)

describe('vista previa: RESERVATIONS a Gratis, PROMOTIONS sale de Pro, DEVICE_MENUS sale de todos', () => {
  let vista: VistaPrevia
  beforeAll(async () => {
    vista = await vistaPreviaDeLaOferta(ENTRADA_A)
  })

  it('por plan: qué gana y qué deja de traer cada uno', () => {
    expect(vista.funciones?.porPlan).toEqual([
      { plan: 'FREE', gana: ['RESERVATIONS'], pierde: [] },
      { plan: 'PRO', gana: [], pierde: ['DEVICE_MENUS', 'PROMOTIONS'] },
      { plan: 'PREMIUM', gana: [], pierde: ['DEVICE_MENUS'] },
    ])
  })

  it('Pro/PROMOTIONS: conservan los 2 con Stripe y la cortesía con concesión propia; la pierde la cortesía sin otra vía', () => {
    expect(delta(vista, base.a, 'conservan', 'PRO', 'PROMOTIONS')).toBe(3)
    expect(delta(vista, base.a, 'pierden', 'PRO', 'PROMOTIONS')).toBe(1)
  })

  it('DEVICE_MENUS: cada negocio cuenta una vez, en su plan más alto, con su vía', () => {
    // Pro: los 2 con Stripe la conservan; las dos cortesías la pierden (la concesión propia es de PROMOTIONS).
    expect(delta(vista, base.a, 'conservan', 'PRO', 'DEVICE_MENUS')).toBe(2)
    expect(delta(vista, base.a, 'pierden', 'PRO', 'DEVICE_MENUS')).toBe(2)
    // Premium: la conservan el de Stripe, la prueba con suscripción y el de dos planes (por su Pro pagado de la v1); la pierden la
    // cortesía (su módulo es de comisiones) y la prueba sin suscripción. El de dos planes no cuenta en Pro.
    expect(delta(vista, base.a, 'conservan', 'PREMIUM', 'DEVICE_MENUS')).toBe(3)
    expect(delta(vista, base.a, 'pierden', 'PREMIUM', 'DEVICE_MENUS')).toBe(2)
  })

  it('pagadas aparte: RESERVATIONS con el Gratis atrasado (past_due), el del contrato y el del paquete (marcado); el cancelado no sale', () => {
    const r = pagadas(vista, 'FREE', 'RESERVATIONS')!
    expect(r.total - (pagadas(base.a, 'FREE', 'RESERVATIONS')?.total ?? 0)).toBe(3)
    const nombres = r.negocios.map(x => x.nombre)
    expect(nombres).toEqual(
      expect.arrayContaining([
        nombreDe('Gratis con suelta suspendida'),
        nombreDe('Gratis con contrato de una función'),
        nombreDe('Gratis con paquete que trae RESERVATIONS'),
      ]),
    )
    expect(nombres).not.toContain(nombreDe('Gratis con suelta cancelada'))
    // P3 (planes libres): un plan v2 no es una función pagada aparte, aunque su contrato vaya sin tier.
    expect(nombres).not.toContain(nombreDe('Con un plan v2 que trae RESERVATIONS'))
    // Codex b23 #6: el SUPERADMIN distingue el paquete del contrato de una función.
    expect(r.negocios.find(x => x.nombre === nombreDe('Gratis con paquete que trae RESERVATIONS'))).toMatchObject({ enPaquete: true })
    expect(r.negocios.find(x => x.nombre === nombreDe('Gratis con contrato de una función'))).not.toHaveProperty('enPaquete')
    // Ningún Pro ni Premium sale por RESERVATIONS: su plan ya la traía.
    expect(vista.funciones?.pagadasAparte.every(p => p.plan === 'FREE' && p.code === 'RESERVATIONS')).toBe(true)
  })

  it('sinPlan y las destacadas que se mueven', () => {
    expect(vista.funciones?.sinPlan).toEqual(['DEVICE_MENUS'])
    expect(vista.funciones?.destacadasQueSeMueven).toContainEqual({ giro: 'services', code: 'RESERVATIONS', de: 'PRO', a: 'FREE' })
    expect(vista.funciones?.destacadasQueSeMueven).toContainEqual({ giro: 'restaurants', code: 'PROMOTIONS', de: 'PRO', a: 'PREMIUM' })
  })
})

describe('vista previa: COMMISSIONS sale de Premium', () => {
  it('conservan el de Stripe, la cortesía con el módulo de su organización y la prueba con suscripción; la pierden la prueba sin ella y el de dos planes', async () => {
    const vista = await vistaPreviaDeLaOferta(ENTRADA_B)
    expect(vista.funciones?.porPlan).toEqual([{ plan: 'PREMIUM', gana: [], pierde: ['COMMISSIONS'] }])
    expect(delta(vista, base.b, 'conservan', 'PREMIUM', 'COMMISSIONS')).toBe(3)
    // El de dos planes: su Premium es cortesía y su Pro nunca trajo COMMISSIONS.
    expect(delta(vista, base.b, 'pierden', 'PREMIUM', 'COMMISSIONS')).toBe(2)
    expect(vista.funciones?.sinPlan).toEqual(['COMMISSIONS'])
  })
})

describe('después de publicar: el conteo se vuelve a calcular con la versión que quedó vigente', () => {
  it('plan_offer_paid_apart (página 1, con y sin versión) y el aviso de éxito cuentan también al que compró después de la vista previa', async () => {
    const antes = (await pagadasAparteDeLaVersion({ version: 1, page: 1 })).total
    expect(antes).toBe(0) // la v1 no metió nada a ningún plan
    // Alguien compró RESERVATIONS suelta entre la vista previa y publicar.
    estadosEnStripe.set('sub_tardia', 'active')
    await sembrarNegocio({ nombre: 'Gratis que compró después', filas: [{ code: 'RESERVATIONS', stripe: 'sub_tardia' }] })
    await publicarEntradaA(v1Id)

    const pagina = await pagadasAparteDeLaVersion({ version: 2, page: 1 })
    expect(pagina.version).toBe(2)
    expect(pagina.page).toBe(1)
    const reservas = pagina.porFuncion.find(p => p.plan === 'FREE' && p.code === 'RESERVATIONS')!
    expect(reservas.total - (pagadas(base.a, 'FREE', 'RESERVATIONS')?.total ?? 0)).toBe(4)
    const mios = pagina.negocios.filter(x => x.nombre.endsWith(stamp)).map(x => x.nombre)
    expect(mios.sort()).toEqual(
      [
        nombreDe('Gratis con contrato de una función'),
        nombreDe('Gratis con paquete que trae RESERVATIONS'),
        nombreDe('Gratis con suelta suspendida'),
        nombreDe('Gratis que compró después'),
      ].sort(),
    )
    expect(pagina.negocios.every(x => x.code === 'RESERVATIONS' && x.plan === 'FREE')).toBe(true)

    // Sin versión: la vigente (la v2).
    expect((await pagadasAparteDeLaVersion({ page: 1 })).version).toBe(2)
    // El aviso de éxito de publicar.
    const aviso = await pagadasAparteTrasPublicar(2)
    expect(aviso?.find(p => p.plan === 'FREE' && p.code === 'RESERVATIONS')?.total).toBe(reservas.total)
  })

  it('I2: Gratis deja de traer RESERVATIONS: un negocio CERRADO o de demo no cuenta en conservan ni en pierden', async () => {
    // Con la v2 vigente (RESERVATIONS en Gratis, de la prueba anterior), la entrada C la regresa a Pro.
    const ENTRADA_C = conFunciones([], sin(REPARTO_V1.PRO, 'PROMOTIONS', 'DEVICE_MENUS'), sin(REPARTO_V1.PREMIUM, 'DEVICE_MENUS'))
    await sembrarNegocio({ nombre: 'Gratis cerrado', status: 'CLOSED' })
    await sembrarNegocio({ nombre: 'Gratis de demo', status: 'LIVE_DEMO' })
    const antes = await vistaPreviaDeLaOferta(ENTRADA_C)
    expect(antes.funciones?.porPlan).toEqual([{ plan: 'FREE', gana: [], pierde: ['RESERVATIONS'] }])

    // Los mismos dos negocios, ya reales: el cerrado (sin otra vía) la pierde y el de demo, sin su exención, también.
    await prisma.venue.updateMany({
      where: { id: { in: [sembrados.get('Gratis cerrado')!.venueId, sembrados.get('Gratis de demo')!.venueId] } },
      data: { status: 'ONBOARDING' },
    })
    const reales = await vistaPreviaDeLaOferta(ENTRADA_C)
    // Antes no estaban en «pierden» (+2 ahora) ni el de demo en «conservan» (no baja).
    expect(cuantos(reales, 'pierden', 'FREE', 'RESERVATIONS') - cuantos(antes, 'pierden', 'FREE', 'RESERVATIONS')).toBe(2)
    expect(cuantos(reales, 'conservan', 'FREE', 'RESERVATIONS')).toBe(cuantos(antes, 'conservan', 'FREE', 'RESERVATIONS'))
  })

  it('una versión que no existe → 404', async () => {
    await expect(pagadasAparteDeLaVersion({ version: 99, page: 1 })).rejects.toMatchObject({ statusCode: 404 })
  })
})
