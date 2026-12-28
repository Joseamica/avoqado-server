/**
 * Planes libres E2: comprar un plan v2 con tarjeta por la compra híbrida de hoy (`cotizarPlan` → `createHybridQuote` →
 * `acceptHybridQuote`), y las opciones que usarán E5 (el cobro al vencer) y E8 («Pagar ahora»).
 *
 * - La titular (su contrato del mismo plan, vigente o en sus 3 días) compra la publicación de SU contrato aunque su lista ya apunte a
 *   otra y aunque el plan se haya retirado (R19, R26, §3.9); cualquier otro negocio sigue exigiendo la vigente (el rechazo de hoy).
 * - Con tarjeta se cobra hoy (R31): desde la prueba de otro plan, sin crédito y con el aviso; la prueba del MISMO plan → 409
 *   GUARDA_LA_TARJETA (R34).
 * - Con un apunte de cobro (`cobroAlVencerId`) no se mira el interruptor (R8, R36) y la aceptación guarda lo que el cobro no puede
 *   pasar; `alAceptar` corre dentro de la transacción de la aceptación.
 *
 * Stripe, el inventario, la regla común (que corre su callback con `prismaMock` como `tx`), el crédito de origen y `planQueManda` se
 * simulan en su borde; la base es `prismaMock`.
 */
import { prismaMock } from '../../../__helpers__/setup'

let mockListos = true
jest.mock('@/services/billing/planesLibresListos', () => ({
  ...jest.requireActual('@/services/billing/planesLibresListos'),
  get PLANES_LIBRES_LISTOS() {
    return mockListos
  },
}))
const mockManda = jest.fn()
/** Ola E r4: lo que ella autorizó pagar en el estado común (null = nada); su cálculo se prueba en `planQueManda`. */
const mockObligacion = jest.fn()
jest.mock('@/services/planesLibres/planQueManda', () => ({
  ...jest.requireActual('@/services/planesLibres/planQueManda'),
  planQueManda: (...a: unknown[]) => mockManda(...a),
  estadoDelPlan: async (...a: unknown[]) => ({ manda: await mockManda(...a), obligacion: (await mockObligacion(...a)) ?? null }),
}))
const inventory = jest.fn()
const customers = jest.fn()
const subsList = jest.fn()
const subsRetrieve = jest.fn()
jest.mock('@/services/access/inventarioDeObligaciones', () => ({ inventarioDeObligaciones: (...a: unknown[]) => inventory(...a) }))
jest.mock('@/services/stripe.service', () => ({
  stripe: {
    customers: {
      retrieve: (...a: unknown[]) => customers(...a),
      listBalanceTransactions: jest.fn().mockResolvedValue({ data: [], has_more: true }),
    },
    subscriptions: { list: (...a: unknown[]) => subsList(...a), retrieve: (...a: unknown[]) => subsRetrieve(...a) },
    paymentMethods: { retrieve: jest.fn() },
  },
  getOrCreateStripeCustomer: jest.fn(),
  STRIPE_DENTRO_DEL_CANDADO: { timeout: 15000, maxNetworkRetries: 0 },
  stripeAfirmaQueNoExiste: (e: { code?: string } | null) => e?.code === 'resource_missing',
}))
// Con su propio cliente de Stripe: `tarjetaQueCobraria`, la que lee la tarjeta predeterminada.
jest.mock('stripe', () => jest.fn(() => ({ customers: { retrieve: (...a: unknown[]) => customers(...a) } })))
const autorizar = jest.fn()
jest.mock('@/services/access/autorizarObligacionNueva', () => ({ autorizarObligacionNueva: (...a: unknown[]) => autorizar(...a) }))
const keepCheck = jest.fn()
const mockVistaDeAsientos = jest.fn()
jest.mock('@/services/dashboard/seatReconciliation.service', () => ({
  assertKeepSelection: (...a: unknown[]) => keepCheck(...a),
  getDowngradePreview: (...a: unknown[]) => mockVistaDeAsientos(...a),
}))
const creditSource = jest.fn()
jest.mock('@/services/launchCampaigns/hybridSources', () => ({
  ...jest.requireActual('@/services/launchCampaigns/hybridSources'),
  readHybridCreditSource: (...a: unknown[]) => creditSource(...a),
}))
const mockVigente = jest.fn()
jest.mock('@/services/access/repartosDeLaOferta', () => ({
  repartosPublicados: (...a: unknown[]) => mockVigente(...a),
  olvidarRepartos: () => undefined,
}))
import { Prisma } from '@prisma/client'
import { REPARTO_V1 } from '@/services/access/repartoDePlanes'
import { acceptHybridQuote, createHybridQuote } from '@/services/launchCampaigns/hybridPurchase.service'
import * as fundingGraph from '@/services/launchCampaigns/hybridFundingGraph'
import { compileHybridPublication } from '@/services/launchCampaigns/hybridOffer.service'
import { hybridHash } from '@/services/launchCampaigns/hybridProvider'
import { cotizarPlan, quienSeQuedaAlComprar } from '@/services/planesLibres/compraDePlan.service'
import { definicionV2DePrueba, punteroA } from '@tests/__helpers__/planOfferFixtures'

const now = Date.now()
const terms = (price: number, interval: 'MONTHLY' | 'YEARLY' = 'MONTHLY') => ({
  currency: 'MXN',
  interval,
  price,
  taxIncluded: true,
  promotionCycles: null,
  renewal: { kind: 'SAME_PRICE' },
})
const lista = (currentPublicationId: string, campaignId: string, listProductKey: string) => ({
  id: campaignId,
  code: `L_${campaignId}`,
  slug: `lista-${campaignId}`,
  purpose: 'LIST',
  listProductKey,
  status: 'ACTIVE',
  revision: 3,
  startsAt: new Date(now - 10_000),
  endsAt: null,
  capacity: null,
  reservedCount: 0,
  redeemedCount: 0,
  audience: 'ALL',
  eligibleOrganizationIds: [],
  currentPublicationId,
  promotionGroupId: null,
})
const PORPLAN = { ...REPARTO_V1, BASICO_2: ['LOYALTY_PROGRAM', 'RESERVATIONS'] }
/** La publicación de un plan por su id (A5) en la lista `PLAN:<id>[:YEARLY]`, cuya campaña apunta a `current`. */
function publicacion(id: string, campaignId: string, planId: string, price: number, interval: 'MONTHLY' | 'YEARLY', current = id) {
  const c = compileHybridPublication(
    { schemaVersion: 1, kind: 'PLAN', planId, usuarios: planId === 'BASICO_2' ? 3 : null, terms: terms(price, interval) },
    { reparto: REPARTO_V1, porPlan: PORPLAN },
  )
  return {
    id,
    campaignId,
    name: `Plan ${planId}`,
    version: 1,
    definitionHash: c.definitionHash,
    includedFeatureCodes: c.includedFeatureCodes,
    stripePriceId: `price_${id}`,
    stripeRenewalPriceId: null,
    stripeProductId: `prod_${campaignId}`,
    definition: c.definition,
    campaign: lista(current, campaignId, `PLAN:${planId}${interval === 'YEARLY' ? ':YEARLY' : ''}`),
  }
}

// Las listas de BASICO_2 y Pro. La de BASICO_2 es UNA campaña: la v3 publicó B2_V3 y la v5 la movió a B2_V5.
const B2_CAMPAIGN = 'cm700000000000000000000002'
const B2_V3 = 'cm700000000000000000000003'
const B2_V5 = 'cm700000000000000000000005'
const B2_V6 = 'cm700000000000000000000006'
const PRO_M = 'cm710000000000000000000001'
const PRO_Y = 'cm720000000000000000000001'
const b2v3 = publicacion(B2_V3, B2_CAMPAIGN, 'BASICO_2', 499, 'MONTHLY', B2_V5)
const b2v5 = publicacion(B2_V5, B2_CAMPAIGN, 'BASICO_2', 578.84, 'MONTHLY', B2_V5)
const proM = publicacion(PRO_M, 'cm710000000000000000000002', 'PRO', 1158.84, 'MONTHLY')
const proY = publicacion(PRO_Y, 'cm720000000000000000000002', 'PRO', 11588.4, 'YEARLY')
const PUBLICACIONES = [b2v3, b2v5, proM, proY]
/** `hybridPublicationIds` de cada versión publicada. */
const LISTAS: Record<number, Record<string, string>> = {
  3: { BASICO_2: B2_V3, PRO: 'cm799999999999999999999991' },
  5: { BASICO_2: B2_V5, 'BASICO_2:YEARLY': 'cm799999999999999999999992', PRO: PRO_M, 'PRO:YEARLY': PRO_Y },
  6: { BASICO_2: B2_V6, PRO: PRO_M, 'PRO:YEARLY': PRO_Y },
}
/** Las campañas como las lee la aceptación (`findUniqueOrThrow`): se pueden mover en una prueba. */
let campanas: Record<string, ReturnType<typeof lista>> = {}

const BASICO_2 = 1
const PRO = 2
const conPlan = (indice: number, estado: 'EN_VENTA' | 'OCULTO' | 'RETIRADO', numero = 5) => {
  const d = definicionV2DePrueba()
  d.planes[indice].estado = estado
  if (estado === 'OCULTO') d.planes[indice].ligaToken = 'liga_de_prueba_123456'
  return punteroA(`ver_v${numero}`, numero, d)
}
const pointer = prismaMock.planOfferPointer.findUnique as jest.Mock
const noDisponible = { statusCode: 409, code: 'PLAN_FUERA_DE_VENTA', message: 'Este plan no está disponible por ahora. Escríbenos' }

const NINGUNO = {
  fuente: 'NINGUNO',
  tipo: null,
  contratoId: null,
  planId: 'FREE',
  planName: 'Gratis',
  rango: 0,
  baseTier: 'FREE',
  featureCodes: null,
  seatCap: null,
  finDeCobertura: null,
  finDeGracia: null,
}
/** Lo que manda: un contrato local de `planId` (con su versión `ofertaNumero`). */
function mandaLocal(tipo: 'PRUEBA' | 'PREPAGO' | 'CORTESIA', planId: string, planName: string, ofertaNumero: number) {
  mockManda.mockResolvedValue({ ...NINGUNO, fuente: 'LOCAL', tipo, contratoId: 'cl_contrato', planId, planName, rango: 1 })
  prismaMock.contratoLocal.findUnique.mockImplementation(async ({ where }: any) => (where.id === 'cl_contrato' ? { ofertaNumero } : null))
  // La versión del contrato se lee con su negocio (`ofertaDelContrato`, ola r9 D).
  prismaMock.contratoLocal.findFirst.mockImplementation((async ({ where }: any) =>
    where.id === 'cl_contrato' && where.venueId === 'venue' ? { ofertaNumero } : null) as never)
}
/** Los contratos locales vivos (lo que lee la regla de «se cobra hoy»). */
const vivos = (filas: Array<{ tipo: string; planId: string }>) => prismaMock.contratoLocal.findMany.mockResolvedValue(filas)
const sinObligaciones = { vivas: [], detalle: {}, conCambiosProgramados: [] }

beforeEach(() => {
  mockListos = true
  mockVigente.mockReset().mockImplementation(async () => {
    const leer = pointer.getMockImplementation()
    const numero: number = (leer ? await leer({ where: { id: 'vigente' } }) : null)?.currentVersion?.number ?? 1
    return {
      vigente: numero,
      versiones: Array.from({ length: numero }, (_, i) => ({ numero: i + 1, publicadaEn: null, reparto: REPARTO_V1 })),
    }
  })
  process.env.HYBRID_BILLING_ENABLED = 'true'
  pointer.mockReset().mockResolvedValue(conPlan(PRO, 'EN_VENTA'))
  mockManda.mockReset().mockResolvedValue(NINGUNO)
  mockObligacion.mockReset()
  customers.mockReset().mockResolvedValue({ id: 'cus_test', balance: 0, invoice_settings: { default_payment_method: null } })
  subsList.mockReset().mockResolvedValue({ data: [], has_more: false })
  subsRetrieve.mockReset().mockResolvedValue({ id: 'sub_h', status: 'active' })
  creditSource.mockReset().mockResolvedValue({ sourceSubscriptionId: 'sub_h', amount: new Prisma.Decimal('0') })
  inventory.mockReset().mockResolvedValue(sinObligaciones)
  autorizar.mockReset()
  campanas = Object.fromEntries(PUBLICACIONES.map(p => [p.campaignId, { ...p.campaign }]))
  prismaMock.venue.findUnique.mockResolvedValue({
    id: 'venue',
    organizationId: 'org',
    stripeCustomerId: 'cus_test',
    timezone: 'America/Mexico_City',
    organization: { id: 'org', createdAt: new Date(now), email: 'test@example.test', name: 'Test' },
  })
  prismaMock.hybridOfferPublication.findMany.mockImplementation(async ({ where }: any) =>
    PUBLICACIONES.filter(p => where.id.in.includes(p.id)),
  )
  prismaMock.planOfferVersion.findFirst.mockImplementation(async ({ where }: any) =>
    LISTAS[where.number] ? { hybridPublicationIds: LISTAS[where.number] } : null,
  )
  prismaMock.contratoLocal.findUnique.mockReset().mockResolvedValue(null)
  prismaMock.contratoLocal.findFirst.mockReset().mockResolvedValue(null)
  vivos([])
  prismaMock.cobroAlVencer.findFirst.mockReset().mockResolvedValue(null)
  prismaMock.hybridCampaign.count.mockResolvedValue(0)
  prismaMock.venueFeature.findMany.mockResolvedValue([])
  prismaMock.venueFeature.findFirst.mockReset().mockResolvedValue(null)
  prismaMock.capabilityGrant.findMany.mockResolvedValue([])
  prismaMock.hybridContract.findMany.mockResolvedValue([])
  prismaMock.hybridContract.findFirst.mockResolvedValue(null)
  prismaMock.hybridRedemption.findMany.mockResolvedValue([])
  prismaMock.hybridPaymentPeriod.findFirst.mockResolvedValue(null)
  prismaMock.hybridPurchase.create.mockImplementation(async ({ data }: any) => ({ id: 'quote', ...data }))
  prismaMock.hybridPurchase.updateMany.mockReset().mockResolvedValue({ count: 1 })
  prismaMock.hybridCampaign.findUniqueOrThrow.mockReset().mockImplementation(async ({ where }: any) => campanas[where.id])
  prismaMock.hybridCampaign.updateMany.mockReset().mockResolvedValue({ count: 1 })
  prismaMock.hybridPurchase.findUniqueOrThrow.mockResolvedValue({ id: 'quote', status: 'ACCEPTED' })
  prismaMock.activityLog.create.mockResolvedValue({})
})
afterEach(() => {
  delete process.env.HYBRID_BILLING_ENABLED
})

/** La última cotización creada, lista para aceptarse (`hybridPurchase.findUnique` la devuelve). */
async function laCotizada() {
  const results = (prismaMock.hybridPurchase.create as jest.Mock).mock.results
  const row = await results[results.length - 1].value
  const purchase = { ...row, id: 'quote', venueId: 'venue', quoteExpiresAt: new Date(now + 60_000) }
  prismaMock.hybridPurchase.findUnique.mockImplementation(async ({ where }: any) => (where.id === 'quote' ? purchase : null))
  return purchase
}
/** La regla común corre el callback con `prismaMock` como `tx`; antes, `entre` cambia lo que haga falta (después de re-observar). */
function bajoLaRegla(entre: () => void = () => undefined) {
  autorizar.mockImplementation(async (_venue: string, _customer: string, _intent: unknown, crear: any) => {
    entre()
    return crear(prismaMock, await inventory())
  })
}
const aceptar = (purchase: { quoteHash: string }, opciones?: Parameters<typeof acceptHybridQuote>[4], clientKey = 'clave-intento-1') =>
  acceptHybridQuote('venue', 'staff', 'quote', { quoteHash: purchase.quoteHash, clientKey }, opciones)
const lineaCotizada = (quote: any) => quote.quote.lines[0].publicationId
/** B4 P6: `sub_h`, una suscripción viva de Básico, con lo que la compra le acredita por lo que no usó. */
function pagaBasico(credito = '200') {
  mockManda.mockResolvedValue({
    ...NINGUNO,
    fuente: 'HIBRIDO',
    tipo: 'SUSCRIPCION',
    contratoId: 'hc_1',
    planId: 'BASICO_2',
    planName: 'Básico',
    rango: 1,
  })
  prismaMock.hybridContract.findFirst.mockImplementation(async ({ where }: any) =>
    where.id === 'hc_1' && where.venueId === 'venue' ? { stripeSubscriptionId: 'sub_h' } : null,
  )
  inventory.mockResolvedValue({
    vivas: [{ subscriptionId: 'sub_h', proyecciones: [{ tipo: 'PLAN', tier: null, planId: 'BASICO_2', featureCodes: PORPLAN.BASICO_2 }] }],
    detalle: {
      sub_h: {
        status: 'active',
        customerId: 'cus_test',
        variosItems: false,
        pausaDeCobranza: false,
        metodoDeCobro: 'charge_automatically',
        terminaEn: null,
      },
    },
    conCambiosProgramados: [],
  })
  creditSource.mockResolvedValue({ sourceSubscriptionId: 'sub_h', sourceInvoiceId: 'in_1', amount: new Prisma.Decimal(credito) })
}

describe('B2-S2 · quién se queda al comprar un plan v2 (Codex d3 plan r2 H8)', () => {
  it('la titular de BASICO_2 v3 ve el tope de SU publicación (3), no el de la vigente (5); un plan sin tope no pide elegir', async () => {
    pointer.mockResolvedValue(conPlan(BASICO_2, 'EN_VENTA', 5))
    mandaLocal('PREPAGO', 'BASICO_2', 'Básico', 3)
    // La v5 subió Básico a 5 usuarios; la v3 de su contrato sigue en 3.
    prismaMock.hybridOfferPublication.findMany.mockImplementation(async ({ where }: any) =>
      PUBLICACIONES.filter(p => where.id.in.includes(p.id)).map(p =>
        p.id === B2_V5 ? { ...p, definition: { ...(p.definition as object), usuarios: 5 } } : p,
      ),
    )
    const vista = mockVistaDeAsientos.mockResolvedValue({ required: false, cap: 0, currentActive: 0, keepMax: 0, staff: [] })
    await quienSeQuedaAlComprar('venue', { planId: 'BASICO_2', intervalo: 'MONTHLY' })
    expect(vista).toHaveBeenLastCalledWith('venue', 3)
    mockManda.mockResolvedValue(NINGUNO)
    await quienSeQuedaAlComprar('venue', { planId: 'BASICO_2', intervalo: 'MONTHLY' })
    expect(vista).toHaveBeenLastCalledWith('venue', 5)
    await quienSeQuedaAlComprar('venue', { planId: 'PRO', intervalo: 'MONTHLY' })
    expect(vista).toHaveBeenLastCalledWith('venue', null)
  })
})

describe('E2 · cotizar un plan v2 con tarjeta', () => {
  // H4: de aquí sale que «Elegir» no abra la compra mientras siga viva su renovación rechazada (`puedeElegirOtroPlan`).
  it('otro plan con su renovación rechazada: 409 mientras su factura siga abierta; si Stripe ya canceló esa suscripción, se vende', async () => {
    pagaBasico()
    creditSource.mockImplementation(jest.requireActual('@/services/launchCampaigns/hybridSources').readHybridCreditSource)
    const factura = { customer: 'cus_test', status: 'open' }
    subsRetrieve.mockResolvedValue({ id: 'sub_h', customer: 'cus_test', status: 'past_due', latest_invoice: factura })
    const cotizar = () => cotizarPlan('venue', 'staff', { planId: 'PRO', intervalo: 'MONTHLY' })
    await expect(cotizar()).rejects.toMatchObject({ statusCode: 409, code: 'HYBRID_SOURCE_UNPAID' })
    subsRetrieve.mockResolvedValue({ id: 'sub_h', status: 'canceled' })
    inventory.mockResolvedValue(sinObligaciones)
    await expect(cotizar()).resolves.toMatchObject({ status: 'QUOTED' })
  })

  it('titular de BASICO_2 v3 cotiza la publicación de la v3 aunque la vigente sea la v5', async () => {
    pointer.mockResolvedValue(conPlan(BASICO_2, 'EN_VENTA', 5))
    // Su prepago de la v3 terminó hace un día: está en sus 3 días.
    mandaLocal('PREPAGO', 'BASICO_2', 'Básico', 3)
    const quote = await cotizarPlan('venue', 'staff', { planId: 'BASICO_2', intervalo: 'MONTHLY' })
    expect(quote).toMatchObject({ status: 'QUOTED' })
    expect(lineaCotizada(quote)).toBe(B2_V3)
    expect(quote.quote).toMatchObject({ lines: [{ planId: 'BASICO_2', terms: { price: 499 } }] })
    // Su precio es el de su contrato: la cotización no cita la vigente (la aceptación no la compara).
    expect(quote.quote).not.toHaveProperty('offerVersion')
    expect(quote).not.toHaveProperty('aviso')

    // Otro negocio (sin contrato de BASICO_2) cotiza la vigente.
    mockManda.mockResolvedValue(NINGUNO)
    const otro = await cotizarPlan('venue', 'staff', { planId: 'BASICO_2', intervalo: 'MONTHLY' })
    expect(lineaCotizada(otro)).toBe(B2_V5)
    expect(otro.quote).toMatchObject({ offerVersion: 5 })
  })

  it('Gratis cotiza Pro anual con la publicación PLAN:PRO:YEARLY de la vigente', async () => {
    const quote = await cotizarPlan('venue', 'staff', { planId: 'PRO', intervalo: 'YEARLY' })
    expect(lineaCotizada(quote)).toBe(PRO_Y)
    expect(quote.quote).toMatchObject({
      lines: [{ planId: 'PRO', interval: 'YEARLY' }],
      replaces: [],
      credit: '0.00',
      dueNow: '11588.40',
      offerVersion: 5,
    })
    expect(proY.campaign.listProductKey).toBe('PLAN:PRO:YEARLY')
    expect(quote).not.toHaveProperty('aviso')
    // Sin tarjeta guardada ni apunte: la dueña paga presente (el flujo de hoy).
    expect(quote.quote).not.toHaveProperty('paymentMethodId')
  })

  it('desde la prueba: sin crédito y con el aviso «Pro empieza hoy y se cobra hoy: $X. Tu prueba de Básico termina.»', async () => {
    mandaLocal('PRUEBA', 'BASICO_2', 'Básico', 5)
    vivos([{ tipo: 'PRUEBA', planId: 'BASICO_2' }])
    const quote = await cotizarPlan('venue', 'staff', { planId: 'PRO', intervalo: 'MONTHLY' })
    expect(lineaCotizada(quote)).toBe(PRO_M)
    expect(quote.quote).toMatchObject({ replaces: [], credit: '0.00', dueNow: '1158.84' })
    expect(creditSource).not.toHaveBeenCalled()
    expect(quote.aviso).toBe('Pro empieza hoy y se cobra hoy: $1,158.84. Tu prueba de Básico termina.')
  })

  it('en los 3 días de su prueba, el mismo plan: sin ese aviso (no lo deja, sigue con él)', async () => {
    mandaLocal('PRUEBA', 'PRO', 'Pro', 5)
    vivos([])
    expect(await cotizarPlan('venue', 'staff', { planId: 'PRO', intervalo: 'MONTHLY' })).not.toHaveProperty('aviso')
  })

  // E2 (fallo del revisor, nota para E9): con una cortesía de un plan mayor, la dueña paga hoy el menor y la cortesía sigue mandando.
  it.each([
    // El fin guardado es el primer instante SIN acceso: «hasta el 4» se guarda como el 5 a las 0:00, hora del negocio.
    ['el 5 a las 0:00', '2027-01-05T06:00:00.000Z'],
    ['el 4 a media tarde', '2027-01-04T21:00:00.000Z'],
  ])('desde una cortesía de un plan mayor que termina %s: sigue hasta el 4-ene, y Pro se cobra hoy', async (_fin, endsAt) => {
    mockManda.mockResolvedValue({
      ...NINGUNO,
      fuente: 'LOCAL',
      tipo: 'CORTESIA',
      contratoId: 'cl_contrato',
      planId: 'PREMIUM',
      planName: 'Premium',
      rango: 3,
      finDelContrato: new Date(Date.now() + 24 * 60 * 60 * 1000),
      // La cobertura sigue después con un prepago: la fecha del aviso es la de la cortesía.
      finDeCobertura: new Date('2027-01-21T05:59:00.000Z'),
    })
    prismaMock.contratoLocal.findUnique.mockImplementation((async ({ where }: any) =>
      where.id === 'cl_contrato' ? { endsAt: new Date(endsAt) } : null) as never)
    vivos([{ tipo: 'CORTESIA', planId: 'PREMIUM' }])
    const quote = await cotizarPlan('venue', 'staff', { planId: 'PRO', intervalo: 'MONTHLY' })
    expect(quote.quote).toMatchObject({ replaces: [], dueNow: '1158.84' })
    expect(quote.aviso).toBe('Tu cortesía de Premium sigue hasta el 4-ene; Pro se cobra hoy.')
  })

  // R4-1: ya terminada (en sus 3 días) no «sigue»: decir su fecha haría creer que sigue cubierta.
  it.each([
    ['el mismo plan', 'PRO', 'Pro', 2],
    ['uno mayor', 'BASICO_2', 'Básico', 1],
    ['uno menor', 'PREMIUM', 'Premium', 3],
  ])('con su cortesía terminada ayer, comprar %s: sin aviso de que sigue', async (_caso, planId, planName, rango) => {
    const ayer = new Date(Date.now() - 24 * 60 * 60 * 1000)
    mockManda.mockResolvedValue({
      ...NINGUNO,
      fuente: 'LOCAL',
      tipo: 'CORTESIA',
      contratoId: 'cl_contrato',
      planId,
      planName,
      rango,
      finDelContrato: ayer,
    })
    prismaMock.contratoLocal.findUnique.mockImplementation((async ({ where }: any) =>
      where.id === 'cl_contrato' ? { endsAt: ayer } : null) as never)
    vivos([])
    expect(await cotizarPlan('venue', 'staff', { planId: 'PRO', intervalo: 'MONTHLY' })).not.toHaveProperty('aviso')
  })

  // R3-3: su regalo menor sigue corriendo debajo y no le descuenta nada: se le dice antes de pagar.
  it('desde una cortesía de un plan menor: también dice hasta cuándo sigue, y que Pro se cobra hoy', async () => {
    mockManda.mockResolvedValue({
      ...NINGUNO,
      fuente: 'LOCAL',
      tipo: 'CORTESIA',
      contratoId: 'cl_contrato',
      planId: 'BASICO_2',
      planName: 'Básico',
      rango: 1,
      finDeCobertura: new Date('2027-01-05T05:59:00.000Z'),
    })
    prismaMock.contratoLocal.findUnique.mockImplementation((async ({ where }: any) =>
      where.id === 'cl_contrato' ? { endsAt: new Date('2027-01-05T06:00:00.000Z') } : null) as never)
    vivos([{ tipo: 'CORTESIA', planId: 'BASICO_2' }])
    const quote = await cotizarPlan('venue', 'staff', { planId: 'PRO', intervalo: 'MONTHLY' })
    expect(quote.aviso).toBe('Tu cortesía de Básico sigue hasta el 4-ene; Pro se cobra hoy.')
  })

  it('con prueba vigente del mismo plan: 409 GUARDA_LA_TARJETA', async () => {
    mandaLocal('PRUEBA', 'PRO', 'Pro', 5)
    vivos([{ tipo: 'PRUEBA', planId: 'PRO' }])
    await expect(cotizarPlan('venue', 'staff', { planId: 'PRO', intervalo: 'MONTHLY' })).rejects.toMatchObject({
      statusCode: 409,
      code: 'GUARDA_LA_TARJETA',
    })
    // Antes de leer Stripe y sin cotización.
    expect(customers).not.toHaveBeenCalled()
    expect(prismaMock.hybridPurchase.create).not.toHaveBeenCalled()
  })

  it('desde un prepago de otro plan: 409 PREPAGO_VIGENTE (§3.3)', async () => {
    mandaLocal('PREPAGO', 'BASICO_2', 'Básico', 5)
    vivos([{ tipo: 'PREPAGO', planId: 'BASICO_2' }])
    await expect(cotizarPlan('venue', 'staff', { planId: 'PRO', intervalo: 'MONTHLY' })).rejects.toMatchObject({
      statusCode: 409,
      code: 'PREPAGO_VIGENTE',
    })
    expect(prismaMock.hybridPurchase.create).not.toHaveBeenCalled()
  })

  it('desde un contrato híbrido de otro plan: reemplaza su suscripción, con crédito por lo no usado (R31)', async () => {
    mockManda.mockResolvedValue({ ...NINGUNO, fuente: 'HIBRIDO', tipo: 'SUSCRIPCION', contratoId: 'hc_1', planId: 'BASICO_2' })
    prismaMock.hybridContract.findFirst.mockImplementation(async ({ where }: any) =>
      where.id === 'hc_1' && where.venueId === 'venue' ? { stripeSubscriptionId: 'sub_h' } : null,
    )
    inventory.mockResolvedValue({
      vivas: [
        { subscriptionId: 'sub_h', proyecciones: [{ tipo: 'PLAN', tier: null, planId: 'BASICO_2', featureCodes: PORPLAN.BASICO_2 }] },
      ],
      detalle: {
        sub_h: {
          status: 'active',
          customerId: 'cus_test',
          variosItems: false,
          pausaDeCobranza: false,
          metodoDeCobro: 'charge_automatically',
          terminaEn: null,
        },
      },
      conCambiosProgramados: [],
    })
    creditSource.mockResolvedValue({ sourceSubscriptionId: 'sub_h', sourceInvoiceId: 'in_1', amount: new Prisma.Decimal('200') })
    const quote = await cotizarPlan('venue', 'staff', { planId: 'PRO', intervalo: 'MONTHLY' })
    expect(quote.quote).toMatchObject({ replaces: ['sub_h'], credit: '200.00', dueNow: '958.84' })
    expect(quote).not.toHaveProperty('aviso')
  })

  it('ola E r4 (coherencia r2 #9): con una cortesía Premium ENCIMA, cambiar el plan que de verdad cobra reemplaza SU suscripción', async () => {
    mandaLocal('CORTESIA', 'PREMIUM', 'Premium', 3)
    vivos([{ tipo: 'CORTESIA', planId: 'PREMIUM' }])
    // Lo que cobra: la suscripción Básico (la del estado común), aunque la cortesía mande hoy.
    mockObligacion.mockResolvedValue({ tipo: 'SUSCRIPCION', id: 'hc_1', planId: 'BASICO_2', stripeSubscriptionId: 'sub_h' })
    inventory.mockResolvedValue({
      vivas: [
        { subscriptionId: 'sub_h', proyecciones: [{ tipo: 'PLAN', tier: null, planId: 'BASICO_2', featureCodes: PORPLAN.BASICO_2 }] },
      ],
      detalle: {
        sub_h: {
          status: 'active',
          customerId: 'cus_test',
          variosItems: false,
          pausaDeCobranza: false,
          metodoDeCobro: 'charge_automatically',
          terminaEn: null,
        },
      },
      conCambiosProgramados: [],
    })
    creditSource.mockResolvedValue({ sourceSubscriptionId: 'sub_h', sourceInvoiceId: 'in_1', amount: new Prisma.Decimal('200') })
    const quote = await cotizarPlan('venue', 'staff', { planId: 'PRO', intervalo: 'MONTHLY' })
    expect(quote.quote).toMatchObject({ replaces: ['sub_h'], credit: '200.00', dueNow: '958.84' })
  })

  it('ola E r4: sin reemplazarla, la compra dejaría DOS planes cobrando y se rechaza antes de cobrar (como hoy)', async () => {
    mandaLocal('CORTESIA', 'PREMIUM', 'Premium', 3)
    vivos([{ tipo: 'CORTESIA', planId: 'PREMIUM' }])
    // Stripe ya no la tiene viva (la cobranza la canceló): no hay qué reemplazar, y el inventario sigue viendo un plan que cobra.
    mockObligacion.mockResolvedValue({ tipo: 'SUSCRIPCION', id: 'hc_1', planId: 'BASICO_2', stripeSubscriptionId: 'sub_h' })
    subsRetrieve.mockResolvedValue({ id: 'sub_h', status: 'canceled' })
    inventory.mockResolvedValue({
      vivas: [
        { subscriptionId: 'sub_otro', proyecciones: [{ tipo: 'PLAN', tier: null, planId: 'BASICO_2', featureCodes: PORPLAN.BASICO_2 }] },
      ],
      detalle: {
        sub_otro: {
          status: 'active',
          customerId: 'cus_test',
          variosItems: false,
          pausaDeCobranza: false,
          metodoDeCobro: 'charge_automatically',
          terminaEn: null,
        },
      },
      conCambiosProgramados: [],
    })
    await expect(cotizarPlan('venue', 'staff', { planId: 'PRO', intervalo: 'MONTHLY' })).rejects.toMatchObject({
      statusCode: 409,
      code: 'OBLIGACIONES_INCOMPATIBLES',
    })
    expect(prismaMock.hybridPurchase.create).not.toHaveBeenCalled()
  })

  // Coherencia B1 r1 #5: bajar a un plan menor por la compra de plan (B2 dibuja la pantalla). Sin la confirmación de lo que deja, el
  // 400 HYBRID_PARTIAL_ABSORPTION de siempre (con la lista); con ella, la misma validación de la compra híbrida la acepta.
  describe('coherencia #5: bajar de plan confirmando lo que deja', () => {
    const desdePro = () => {
      mockManda.mockResolvedValue({ ...NINGUNO, fuente: 'HIBRIDO', tipo: 'SUSCRIPCION', contratoId: 'hc_1', planId: 'PRO' })
      prismaMock.hybridContract.findFirst.mockImplementation(async ({ where }: any) =>
        where.id === 'hc_1' && where.venueId === 'venue' ? { stripeSubscriptionId: 'sub_h' } : null,
      )
      inventory.mockResolvedValue({
        vivas: [{ subscriptionId: 'sub_h', proyecciones: [{ tipo: 'PLAN', tier: null, planId: 'PRO', featureCodes: REPARTO_V1.PRO }] }],
        detalle: {
          sub_h: {
            status: 'active',
            customerId: 'cus_test',
            variosItems: false,
            pausaDeCobranza: false,
            metodoDeCobro: 'charge_automatically',
            terminaEn: null,
          },
        },
        conCambiosProgramados: [],
      })
      pointer.mockResolvedValue(conPlan(BASICO_2, 'EN_VENTA'))
    }
    const deja = () => REPARTO_V1.PRO.filter(c => !PORPLAN.BASICO_2.includes(c))

    it('sin confirmar: 400 HYBRID_PARTIAL_ABSORPTION, como hoy, con los códigos que dejaría (B2-S2) para confirmarlos', async () => {
      desdePro()
      await expect(cotizarPlan('venue', 'staff', { planId: 'BASICO_2', intervalo: 'MONTHLY' })).rejects.toMatchObject({
        statusCode: 400,
        code: 'HYBRID_PARTIAL_ABSORPTION',
        details: { featureCodes: [...deja()].sort() },
      })
      // Con esos mismos códigos, la cotización pasa (el DASHBOARD recotiza con ellos tras «Dejarás: …»).
      const quote = await cotizarPlan('venue', 'staff', { planId: 'BASICO_2', intervalo: 'MONTHLY', dropFeatureCodes: [...deja()].sort() })
      expect(quote.quote).toMatchObject({ droppedFeatureCodes: [...deja()].sort() })
    })

    it('confirmando lo que deja: se cotiza, reemplaza su suscripción y guarda lo que deja', async () => {
      desdePro()
      const quote = await cotizarPlan('venue', 'staff', { planId: 'BASICO_2', intervalo: 'MONTHLY', dropFeatureCodes: deja() })
      expect(quote.quote).toMatchObject({ replaces: ['sub_h'], droppedFeatureCodes: [...deja()].sort() })
    })

    it('una lista que no coincide con el cambio: el 400 de la compra híbrida', async () => {
      desdePro()
      await expect(
        cotizarPlan('venue', 'staff', { planId: 'BASICO_2', intervalo: 'MONTHLY', dropFeatureCodes: ['LOYALTY_PROGRAM'] }),
      ).rejects.toMatchObject({ statusCode: 400, message: 'La lista de funciones que dejarás no coincide con el cambio.' })
    })
  })

  it('E9 «Paga 12 meses» con la mensual viva: el mismo plan en anual reemplaza su suscripción, con crédito (spec r10 #3)', async () => {
    mockManda.mockResolvedValue({ ...NINGUNO, fuente: 'HIBRIDO', tipo: 'SUSCRIPCION', contratoId: 'hc_1', planId: 'PRO' })
    prismaMock.hybridContract.findFirst.mockImplementation(async ({ where }: any) =>
      where.id === 'hc_1' && where.venueId === 'venue' ? { stripeSubscriptionId: 'sub_h' } : null,
    )
    inventory.mockResolvedValue({
      vivas: [
        {
          subscriptionId: 'sub_h',
          proyecciones: [{ tipo: 'PLAN', tier: null, planId: 'PRO', featureCodes: [...proM.includedFeatureCodes] }],
        },
      ],
      detalle: {
        sub_h: {
          status: 'active',
          customerId: 'cus_test',
          variosItems: false,
          pausaDeCobranza: false,
          metodoDeCobro: 'charge_automatically',
          terminaEn: null,
        },
      },
      conCambiosProgramados: [],
    })
    creditSource.mockResolvedValue({ sourceSubscriptionId: 'sub_h', sourceInvoiceId: 'in_1', amount: new Prisma.Decimal('500') })
    const quote = await cotizarPlan('venue', 'staff', { planId: 'PRO', intervalo: 'YEARLY' })
    expect(lineaCotizada(quote)).toBe(PRO_Y)
    expect(quote.quote).toMatchObject({ replaces: ['sub_h'], credit: '500.00', dueNow: '11088.40' })
  })

  it('E9 (E2 menor #2): con una suelta viva que el plan ya trae, la reemplaza con crédito en vez de rechazar; las demás se quedan', async () => {
    const detalle = {
      status: 'active',
      customerId: 'cus_test',
      variosItems: false,
      pausaDeCobranza: false,
      metodoDeCobro: 'charge_automatically',
      terminaEn: null,
    }
    inventory.mockResolvedValue({
      vivas: [
        { subscriptionId: 'sub_suelta', proyecciones: [{ tipo: 'FUNCION', featureCode: 'LOYALTY_PROGRAM' }] },
        { subscriptionId: 'sub_otra', proyecciones: [{ tipo: 'FUNCION', featureCode: 'CFDI' }] },
      ],
      detalle: { sub_suelta: detalle, sub_otra: detalle },
      conCambiosProgramados: [],
    })
    creditSource.mockResolvedValue({ sourceSubscriptionId: 'sub_suelta', amount: new Prisma.Decimal('100') })
    const quote = await cotizarPlan('venue', 'staff', { planId: 'PRO', intervalo: 'MONTHLY' })
    expect(quote.quote).toMatchObject({ replaces: ['sub_suelta'], credit: '100.00', dueNow: '1058.84' })
    // La aceptación re-observa con lo cotizado (las suscripciones van en el `input`): el mismo hash.
    const purchase = await laCotizada()
    bajoLaRegla()
    await expect(aceptar(purchase)).resolves.toMatchObject({ id: 'quote', status: 'ACCEPTED' })
  })

  it('E9 (menor #8): más de 8 sueltas vivas que el plan ya trae: 400 con su código, sin cotizar', async () => {
    const detalle = {
      status: 'active',
      customerId: 'cus_test',
      variosItems: false,
      pausaDeCobranza: false,
      metodoDeCobro: 'charge_automatically',
      terminaEn: null,
    }
    const vivas = Array.from({ length: 9 }, (_, i) => ({
      subscriptionId: `sub_suelta_${i}`,
      proyecciones: [{ tipo: 'FUNCION', featureCode: 'LOYALTY_PROGRAM' }],
    }))
    inventory.mockResolvedValue({
      vivas,
      detalle: Object.fromEntries(vivas.map(v => [v.subscriptionId, detalle])),
      conCambiosProgramados: [],
    })
    await expect(cotizarPlan('venue', 'staff', { planId: 'PRO', intervalo: 'MONTHLY' })).rejects.toMatchObject({
      statusCode: 400,
      code: 'DEMASIADAS_SUELTAS',
    })
  })

  it('su suscripción ya la canceló Stripe (la cobranza, en sus 3 días): se cotiza sin reemplazo y la dueña puede pagar', async () => {
    mockManda.mockResolvedValue({ ...NINGUNO, fuente: 'HIBRIDO', tipo: 'SUSCRIPCION', contratoId: 'hc_1', planId: 'BASICO_2' })
    prismaMock.hybridContract.findFirst.mockImplementation(async ({ where }: any) =>
      where.id === 'hc_1' && where.venueId === 'venue' ? { stripeSubscriptionId: 'sub_h' } : null,
    )
    // Terminal en Stripe: el inventario ya no la trae entre las vivas.
    subsRetrieve.mockResolvedValue({ id: 'sub_h', status: 'canceled' })
    const quote = await cotizarPlan('venue', 'staff', { planId: 'PRO', intervalo: 'MONTHLY' })
    // E3 (re-revisión de E2): con la misma lectura acotada que el inventario.
    expect(subsRetrieve).toHaveBeenCalledWith('sub_h', {}, { timeout: 15000, maxNetworkRetries: 0 })
    expect(quote.quote).toMatchObject({ replaces: [], credit: '0.00' })
    // Y la aceptación también pasa (no busca una suscripción de origen que ya no está).
    const purchase = await laCotizada()
    bajoLaRegla()
    await expect(aceptar(purchase)).resolves.toMatchObject({ id: 'quote', status: 'ACCEPTED' })
  })

  it('E3: Stripe dice que su suscripción ya no existe: se cotiza sin reemplazo', async () => {
    mockManda.mockResolvedValue({ ...NINGUNO, fuente: 'HIBRIDO', tipo: 'SUSCRIPCION', contratoId: 'hc_1', planId: 'BASICO_2' })
    prismaMock.hybridContract.findFirst.mockImplementation(async ({ where }: any) =>
      where.id === 'hc_1' && where.venueId === 'venue' ? { stripeSubscriptionId: 'sub_h' } : null,
    )
    subsRetrieve.mockRejectedValue(Object.assign(new Error('No such subscription'), { code: 'resource_missing' }))
    const quote = await cotizarPlan('venue', 'staff', { planId: 'PRO', intervalo: 'MONTHLY' })
    expect(quote.quote).toMatchObject({ replaces: [], credit: '0.00' })
  })

  it('E3: otro error de Stripe al revisar el origen: 503 OBLIGATIONS_UNVERIFIED, como el inventario, sin cotizar', async () => {
    mockManda.mockResolvedValue({ ...NINGUNO, fuente: 'HIBRIDO', tipo: 'SUSCRIPCION', contratoId: 'hc_1', planId: 'BASICO_2' })
    prismaMock.hybridContract.findFirst.mockImplementation(async ({ where }: any) =>
      where.id === 'hc_1' && where.venueId === 'venue' ? { stripeSubscriptionId: 'sub_h' } : null,
    )
    subsRetrieve.mockRejectedValue(Object.assign(new Error('timeout'), { type: 'StripeConnectionError' }))
    await expect(cotizarPlan('venue', 'staff', { planId: 'PRO', intervalo: 'MONTHLY' })).rejects.toMatchObject({
      statusCode: 503,
      code: 'OBLIGATIONS_UNVERIFIED',
    })
    expect(prismaMock.hybridPurchase.create).not.toHaveBeenCalled()
  })

  it('un plan OCULTO se cotiza sólo con su liga, que viaja en la cotización y se revisa al aceptar', async () => {
    pointer.mockResolvedValue(conPlan(PRO, 'OCULTO'))
    await expect(cotizarPlan('venue', 'staff', { planId: 'PRO', intervalo: 'MONTHLY' })).rejects.toMatchObject(noDisponible)
    await expect(
      cotizarPlan('venue', 'staff', { planId: 'PRO', intervalo: 'MONTHLY', ligaToken: 'otra_liga_000000000' }),
    ).rejects.toMatchObject(noDisponible)
    const quote = await cotizarPlan('venue', 'staff', { planId: 'PRO', intervalo: 'MONTHLY', ligaToken: 'liga_de_prueba_123456' })
    // La liga viaja en la fila (la aceptación la lee de ahí), nunca en lo que devuelve la compra a quien la lee.
    expect(quote.quote).not.toHaveProperty('ligaToken')
    expect((await laCotizada()).quote).toMatchObject({ ligaToken: 'liga_de_prueba_123456' })
    // La aceptación revisa la liga con la tx: el founder la rotó (otra liga) → A7, sin claim.
    const purchase = await laCotizada()
    bajoLaRegla(() => {
      const rotada = conPlan(PRO, 'OCULTO')
      ;(rotada.currentVersion.definition as any).planes[PRO].ligaToken = 'liga_rotada_9999999'
      pointer.mockResolvedValue(rotada)
    })
    await expect(aceptar(purchase)).rejects.toMatchObject(noDisponible)
    expect(prismaMock.hybridPurchase.updateMany).not.toHaveBeenCalled()
    // Con su liga de hoy, se acepta.
    bajoLaRegla()
    pointer.mockResolvedValue(conPlan(PRO, 'OCULTO'))
    await expect(aceptar(purchase)).resolves.toMatchObject({ id: 'quote', status: 'ACCEPTED' })
  })

  it('con el interruptor apagado: 409 PLANES_LIBRES_APAGADO; Gratis no se paga', async () => {
    mockListos = false
    await expect(cotizarPlan('venue', 'staff', { planId: 'PRO', intervalo: 'MONTHLY' })).rejects.toMatchObject({
      statusCode: 409,
      code: 'PLANES_LIBRES_APAGADO',
    })
    mockListos = true
    await expect(cotizarPlan('venue', 'staff', { planId: 'FREE', intervalo: 'MONTHLY' })).rejects.toMatchObject({
      statusCode: 400,
      code: 'PLAN_GRATIS',
    })
    expect(prismaMock.hybridPurchase.create).not.toHaveBeenCalled()
  })
})

describe('B4 P6 · lo que Stripe no cobra hoy y el choque de dos planes', () => {
  const aPro = () => cotizarPlan('venue', 'staff', { planId: 'PRO', intervalo: 'MONTHLY' })

  // Medido en Stripe de prueba: una factura de menos de $10 nace pagada, sin cargo, y lo que faltó se suma al siguiente cobro.
  it.each([
    ['1158.83', '0.01'],
    ['1148.85', '9.99'],
  ])('Pro ($1,158.84) con $%s de crédito: faltan $%s; hoy no se cobra nada y se suma al siguiente', async (credito, falta) => {
    pagaBasico(credito)
    const quote = await aPro()
    expect(quote.quote).toMatchObject({ credit: credito, dueNow: '0.00', creditBalanceAfter: '0.00', seSumaAlSiguiente: falta })
    // Va en el hash, y la aceptación, que vuelve a calcular todo, lo encuentra igual.
    const purchase = await laCotizada()
    expect(purchase.quoteHash).toBe(hybridHash(purchase.quote))
    bajoLaRegla()
    await expect(aceptar(purchase)).resolves.toMatchObject({ status: 'ACCEPTED' })
  })

  it.each([
    ['1148.84', '10.00', '0.00'],
    ['1158.84', '0.00', '0.00'],
    ['200', '958.84', '0.00'],
    ['5000', '0.00', '3841.16'],
  ])('con $%s de crédito se cobran $%s y quedan $%s a favor: ni un campo de más (el hash de siempre)', async (credito, hoy, aFavor) => {
    pagaBasico(credito)
    const quote = await aPro()
    expect(quote.quote).toMatchObject({ dueNow: hoy, creditBalanceAfter: aFavor })
    expect(quote.quote).not.toHaveProperty('seSumaAlSiguiente')
  })

  it('dos planes a la vez, comprando uno por su id: se explica en llano (el código no cambia)', async () => {
    pagaBasico()
    // Lo que manda ya no trae contrato, y su Básico sigue cobrándose en Stripe.
    mockManda.mockResolvedValue(NINGUNO)
    await expect(aPro()).rejects.toMatchObject({
      statusCode: 409,
      code: 'OBLIGACIONES_INCOMPATIBLES',
      message: 'Tu negocio ya tiene un cobro automático que choca con este plan. Escríbenos y hacemos el cambio contigo; no se cobró nada.',
    })
    expect(prismaMock.hybridPurchase.create).not.toHaveBeenCalled()
  })
})

describe('B4 P6 · lo mismo que ya paga no se compra otra vez', () => {
  /** Lo que paga con tarjeta: Pro cada mes (`sub_h`), salvo que la prueba diga otra cosa. */
  const paga = (cambio: Record<string, unknown> = {}) => {
    pagaBasico()
    mockObligacion.mockResolvedValue({
      tipo: 'SUSCRIPCION',
      id: 'hc_1',
      planId: 'PRO',
      intervalo: 'MONTHLY',
      estado: 'AL_DIA',
      stripeSubscriptionId: 'sub_h',
      ...cambio,
    })
  }
  const premiumDeHoy = {
    ...NINGUNO,
    fuente: 'CLASICO',
    planId: 'PREMIUM',
    planName: 'Premium',
    rango: 3,
    baseTier: 'PREMIUM',
  }

  it.each([
    ['es lo que manda', undefined],
    ['tiene una cortesía Premium de hoy encima', premiumDeHoy],
  ])('%s: 409 PLAN_YA_CONTRATADO con el nombre de su plan, sin cotizar', async (_caso, manda) => {
    paga()
    if (manda) mockManda.mockResolvedValue(manda)
    inventory.mockClear()
    await expect(cotizarPlan('venue', 'staff', { planId: 'PRO', intervalo: 'MONTHLY' })).rejects.toMatchObject({
      statusCode: 409,
      code: 'PLAN_YA_CONTRATADO',
      message: 'Ya pagas Pro con tu tarjeta y se renueva solo. Míralo en «Tu plan».',
    })
    expect(inventory).not.toHaveBeenCalled()
    expect(prismaMock.hybridPurchase.create).not.toHaveBeenCalled()
  })

  it.each([
    ['en 12 meses', 'YEARLY' as const, {}],
    ['otro plan', 'MONTHLY' as const, { planId: 'BASICO_2' }],
    ['su renovación no pasó', 'MONTHLY' as const, { estado: 'FALLO' }],
    ['lo que paga es otra suscripción', 'MONTHLY' as const, { stripeSubscriptionId: 'sub_otra' }],
  ])('%s: se cotiza, reemplazando la suya', async (_caso, intervalo, cambio) => {
    paga(cambio)
    expect((await cotizarPlan('venue', 'staff', { planId: 'PRO', intervalo })).quote).toMatchObject({ replaces: ['sub_h'] })
  })

  it('Stripe ya la canceló: se cotiza sin reemplazar nada', async () => {
    paga()
    subsRetrieve.mockResolvedValue({ id: 'sub_h', status: 'canceled' })
    inventory.mockResolvedValue(sinObligaciones)
    expect((await cotizarPlan('venue', 'staff', { planId: 'PRO', intervalo: 'MONTHLY' })).quote).toMatchObject({ replaces: [] })
  })

  // Con la tarjeta quitada ya no hay obligación, y con una cortesía encima tampoco manda ella: sigue viva en Stripe hasta su último día.
  it('con la baja ya programada también compra: su contrato sin terminar se reemplaza, con crédito', async () => {
    pagaBasico()
    mockManda.mockResolvedValue(premiumDeHoy)
    prismaMock.hybridContract.findFirst.mockImplementation(async ({ where, orderBy }: any) =>
      where.venueId === 'venue' && where.planId?.not === null && where.endedAt === null && orderBy?.id === 'desc'
        ? { stripeSubscriptionId: 'sub_h' }
        : null,
    )
    expect((await cotizarPlan('venue', 'staff', { planId: 'PRO', intervalo: 'MONTHLY' })).quote).toMatchObject({
      replaces: ['sub_h'],
      credit: '200.00',
      dueNow: '958.84',
    })
  })
})

describe('B4 P6 · lo que se le dice antes de confirmar', () => {
  const aPro = async () => (await cotizarPlan('venue', 'staff', { planId: 'PRO', intervalo: 'MONTHLY' })).aviso
  /** El plan de hoy (sin contrato nuevo) que manda encima, con el último día de su fila. */
  const deHoy = (tier: 'PREMIUM' | 'PRO', endDate: Date | null = null) => {
    mockManda.mockResolvedValue({
      ...NINGUNO,
      fuente: 'CLASICO',
      planId: tier,
      planName: tier === 'PREMIUM' ? 'Premium' : 'Pro',
      rango: tier === 'PREMIUM' ? 3 : 2,
      baseTier: tier,
    })
    prismaMock.venueFeature.findFirst.mockImplementation((async ({ where }: any) =>
      where.venueId === 'venue' && where.feature.code === `PLAN_${tier}` && where.active && where.suspendedAt === null
        ? { endDate }
        : null) as never)
  }
  const SUYO = 'Tu Premium de hoy sigue hasta el 4-ene; Pro se cobra hoy.'
  const A_FAVOR = 'Te quedan $3,841.16 a favor: se descuentan de tus siguientes cobros.'
  const EL_CENTAVO = 'Los $0.01 que faltan se suman a tu siguiente cobro.'
  /** Su fin guardado: el primer instante SIN acceso, el 5 a las 0:00 en la hora del negocio. */
  const cuatroDeEnero = new Date('2027-01-05T06:00:00.000Z')

  it('una cortesía o una prueba de hoy de un plan mayor sigue: con su último día en la hora del negocio, o sin fecha si no lo tiene', async () => {
    deHoy('PREMIUM', cuatroDeEnero)
    expect(await aPro()).toBe(SUYO)
    deHoy('PREMIUM', new Date('2027-01-04T21:00:00.000Z'))
    expect(await aPro()).toBe(SUYO)
    deHoy('PREMIUM')
    expect(await aPro()).toBe('Tu Premium de hoy sigue; Pro se cobra hoy.')
    // Uno que no es mayor no lleva aviso: el plan nuevo manda desde hoy.
    deHoy('PRO', cuatroDeEnero)
    expect(await aPro()).toBeUndefined()
  })

  it('el saldo que le queda a favor, y lo que falta y se suma al siguiente cobro', async () => {
    pagaBasico('5000')
    expect(await aPro()).toBe(A_FAVOR)
    pagaBasico('1158.83')
    expect(await aPro()).toBe(EL_CENTAVO)
  })

  it('si tocan dos, van los dos', async () => {
    pagaBasico('5000')
    mockObligacion.mockResolvedValue({ tipo: 'SUSCRIPCION', id: 'hc_1', planId: 'BASICO_2', stripeSubscriptionId: 'sub_h' })
    deHoy('PREMIUM', cuatroDeEnero)
    // Hoy no se cobra nada: ninguno dice que sí.
    expect(await aPro()).toBe(`Tu Premium de hoy sigue hasta el 4-ene; Pro empieza hoy. ${A_FAVOR}`)
    // Con una prueba, el de siempre primero.
    pagaBasico('1158.83')
    mandaLocal('PRUEBA', 'BASICO_2', 'Básico', 5)
    expect(await aPro()).toBe(`Pro empieza hoy. Tu prueba de Básico termina. ${EL_CENTAVO}`)
  })
})

// Con $0 no se abre la página de Stripe: sin esto, quien quitó su tarjeta no sabría que sus siguientes cobros van a ella.
describe('B4 P6 · si hoy no se cobra nada, la cotización dice a qué tarjeta irán los siguientes cobros', () => {
  const aPro = () => cotizarPlan('venue', 'staff', { planId: 'PRO', intervalo: 'MONTHLY' })
  const suya = { id: 'pm_suya', customer: 'cus_test', type: 'card', card: { last4: '4242', brand: 'visa' } }
  /** `sub_h` con esa tarjeta: Stripe contesta sólo su id, o entera con `expand`. */
  const conTarjeta = (tarjeta: typeof suya | null) =>
    subsRetrieve.mockImplementation(async (id: string, params: { expand?: string[] }) => ({
      id,
      status: 'active',
      default_payment_method: params.expand?.includes('default_payment_method') ? tarjeta : (tarjeta?.id ?? null),
    }))
  const marcada = { id: 'pm_marcada', customer: 'cus_test', type: 'card', card: { last4: '4444', brand: 'mastercard' } }
  /** La que marcó «Predeterminado» en sus métodos de pago. */
  const conPredeterminada = (balance = 0) =>
    customers.mockImplementation(async (id: string, params: { expand?: string[] }) => ({
      id,
      balance,
      invoice_settings: {
        default_payment_method: params.expand?.includes('invoice_settings.default_payment_method') ? marcada : marcada.id,
      },
    }))

  it.each([
    ['le queda saldo a favor', '5000'],
    ['falta un centavo, que se suma al siguiente', '1158.83'],
  ])('%s: la de la suscripción que reemplaza, sólo en la respuesta; lo que se guarda y su hash no cambian', async (_caso, credito) => {
    pagaBasico(credito)
    conTarjeta(suya)
    const quote = await aPro()
    expect(quote.paymentCard).toEqual({ last4: '4242', brand: 'visa' })
    // `paymentMethodId` en la cotización quiere decir «se cobra hoy a ésta»: ahí no va, ni en lo guardado ni en la respuesta.
    const { quote: guardada } = await laCotizada()
    expect(guardada).not.toHaveProperty('paymentMethodId')
    expect(quote.quoteHash).toBe(hybridHash(guardada))
    expect(quote.quote).toEqual(guardada)

    // La misma compra sin tarjeta que heredar: ni el campo, ni otra diferencia (el segundo en que se cotizó, aparte).
    conTarjeta(null)
    expect(await aPro()).not.toHaveProperty('paymentCard')
    expect({ ...(await laCotizada()).quote, effectiveAt: guardada.effectiveAt }).toEqual(guardada)
  })

  // «Predeterminado» le quita la tarjeta propia a la suscripción de su plan: Stripe cobra desde entonces con la del cliente.
  it('marcó otra «Predeterminado»: ésa, que es la que Stripe usaría; tampoco va en lo guardado', async () => {
    pagaBasico('5000')
    conTarjeta(null)
    conPredeterminada()
    const quote = await aPro()
    expect(quote.paymentCard).toEqual({ last4: '4444', brand: 'mastercard' })
    const { quote: guardada } = await laCotizada()
    expect(guardada).not.toHaveProperty('paymentMethodId')
    expect(quote.quoteHash).toBe(hybridHash(guardada))
    expect(quote.quote).toEqual(guardada)
  })

  it('volvió a Gratis con saldo a favor (no reemplaza nada): también la predeterminada', async () => {
    const saldo = jest.spyOn(fundingGraph, 'assertHybridBalanceUsable').mockResolvedValue()
    conPredeterminada(-500000)
    const quote = await aPro()
    saldo.mockRestore()
    expect(quote.quote).toMatchObject({ replaces: [], dueNow: '0.00' })
    expect(quote.paymentCard).toEqual({ last4: '4444', brand: 'mastercard' })
  })

  it('la propia de la que reemplaza gana a la predeterminada, y ésta ni se lee', async () => {
    pagaBasico('5000')
    conTarjeta(suya)
    conPredeterminada()
    expect((await aPro()).paymentCard).toEqual({ last4: '4242', brand: 'visa' })
    expect(customers).toHaveBeenCalledTimes(1) // La de su saldo, la de siempre.
  })

  it('con algo que cobrar hoy no viene, ni se le pregunta a Stripe por ella', async () => {
    pagaBasico('200')
    conTarjeta(suya)
    conPredeterminada()
    expect(await aPro()).not.toHaveProperty('paymentCard')
    // Sólo las lecturas de siempre: si la que reemplaza sigue viva y su saldo.
    expect(subsRetrieve.mock.calls).toEqual([['sub_h', {}, { timeout: 15000, maxNetworkRetries: 0 }]])
    expect(customers.mock.calls).toEqual([['cus_test', {}, { timeout: 15000, maxNetworkRetries: 0 }]])
  })

  it('si Stripe no contesta al leerla, falla como la otra lectura: no se confirma sin decirle con qué se cobra', async () => {
    pagaBasico('5000')
    subsRetrieve
      .mockResolvedValueOnce({ id: 'sub_h', status: 'active' })
      .mockRejectedValueOnce(Object.assign(new Error('timeout'), { type: 'StripeConnectionError' }))
    await expect(aPro()).rejects.toMatchObject({ statusCode: 503, code: 'OBLIGATIONS_UNVERIFIED' })
  })

  it('y si no contesta al leer la predeterminada, igual', async () => {
    pagaBasico('5000')
    conTarjeta(null)
    customers
      .mockResolvedValueOnce({ id: 'cus_test', balance: 0 })
      .mockRejectedValueOnce(Object.assign(new Error('timeout'), { type: 'StripeConnectionError' }))
    await expect(aPro()).rejects.toMatchObject({ statusCode: 503, code: 'OBLIGATIONS_UNVERIFIED' })
  })
})

describe('ola r7 (D) · «quién se queda» al comprar un plan v2 con tarjeta: contra SU tope, el mismo que aplica la entrega', () => {
  it('Básico (3 usuarios) se revisa contra 3, como la transferencia; Pro (sin tope) contra ninguno', async () => {
    keepCheck.mockReset()
    pointer.mockResolvedValue(conPlan(BASICO_2, 'EN_VENTA', 5))
    await cotizarPlan('venue', 'staff', { planId: 'BASICO_2', intervalo: 'MONTHLY', keepStaffVenueIds: ['sv_o', 'sv_a', 'sv_b'] })
    expect(keepCheck).toHaveBeenLastCalledWith('venue', ['sv_o', 'sv_a', 'sv_b'], 3)
    await cotizarPlan('venue', 'staff', { planId: 'PRO', intervalo: 'MONTHLY', keepStaffVenueIds: ['sv_o'] })
    expect(keepCheck).toHaveBeenLastCalledWith('venue', ['sv_o'], Infinity)
  })
})

describe('E2 · aceptar: el apunte de cobro, alAceptar y la publicación histórica', () => {
  it('(Codex b1e r1 #6) la cotización del apunte con una suelta que su plan trae: sin la opción choca; con ella la reemplaza', async () => {
    delete process.env.HYBRID_BILLING_ENABLED
    pointer.mockResolvedValue(conPlan(BASICO_2, 'RETIRADO'))
    prismaMock.cobroAlVencer.findFirst.mockImplementation(async ({ where }: any) =>
      where.id === 'cav_1' && where.venueId === 'venue' ? { publicationId: B2_V3 } : null,
    )
    // Paga suelta una función que BASICO_2 trae (una cortesía que la incluía la dejó convivir con el plan).
    inventory.mockResolvedValue({
      vivas: [{ subscriptionId: 'sub_suelta', proyecciones: [{ tipo: 'FUNCION', featureCode: 'LOYALTY_PROGRAM' }] }],
      detalle: {
        sub_suelta: {
          status: 'active',
          customerId: 'cus_test',
          variosItems: false,
          pausaDeCobranza: false,
          metodoDeCobro: 'charge_automatically',
          terminaEn: null,
        },
      },
      conCambiosProgramados: [],
    })
    const cotizar = (reemplazarSueltasQueTrae?: boolean) =>
      createHybridQuote(
        'venue',
        'staff',
        { lines: [{ publicationId: B2_V3 }] },
        { cobroAlVencerId: 'cav_1', paymentMethodId: 'pm_guardada', ...(reemplazarSueltasQueTrae ? { reemplazarSueltasQueTrae } : {}) },
      )
    await expect(cotizar()).rejects.toMatchObject({ statusCode: 409 })
    const row = await cotizar(true)
    expect(row.quote).toMatchObject({ replaces: ['sub_suelta'], input: { replaceSubscriptionIds: ['sub_suelta'] } })
  })

  it('con cobroAlVencerId no exige HYBRID_BILLING_ENABLED y guarda importeMaximoCents', async () => {
    delete process.env.HYBRID_BILLING_ENABLED
    // El apunte guardó la publicación de la v3 (la de su contrato) y el plan ya se retiró: se cobra lo que vio la dueña.
    pointer.mockResolvedValue(conPlan(BASICO_2, 'RETIRADO'))
    prismaMock.cobroAlVencer.findFirst.mockImplementation(async ({ where }: any) =>
      where.id === 'cav_1' && where.venueId === 'venue' ? { publicationId: B2_V3 } : null,
    )
    const row = await createHybridQuote(
      'venue',
      'staff',
      { lines: [{ publicationId: B2_V3 }] },
      { cobroAlVencerId: 'cav_1', paymentMethodId: 'pm_guardada' },
    )
    expect(row.quote).toMatchObject({ paymentMethodId: 'pm_guardada', lines: [{ publicationId: B2_V3 }] })
    expect(prismaMock.hybridPurchase.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ cobroAlVencerId: 'cav_1', status: 'QUOTED' }),
    })
    // El índice de «un cobro automático por apunte» sólo lo ocupa una compra ACEPTADA.
    expect((prismaMock.hybridPurchase.create as jest.Mock).mock.calls[0][0].data).not.toHaveProperty('cobroSinLaDuena')
    // Ni la regla de «se cobra hoy» ni el derecho de titular: el apunte ya lo decidió.
    expect(prismaMock.contratoLocal.findMany).not.toHaveBeenCalled()
    expect(mockManda).not.toHaveBeenCalled()

    const purchase = await laCotizada()
    bajoLaRegla()
    await expect(
      aceptar(purchase, { cobroAlVencerId: 'cav_1', cobroSinLaDuena: true, importeMaximoCents: 49900 }, 'cobro-cav_1'),
    ).resolves.toMatchObject({ id: 'quote', status: 'ACCEPTED' })
    expect(prismaMock.hybridPurchase.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: 'quote', status: 'QUOTED' }),
      data: expect.objectContaining({
        status: 'ACCEPTED',
        clientKey: 'cobro-cav_1',
        cobroSinLaDuena: true,
        importeMaximoCents: 49900,
      }),
    })
    // La lista ya apunta a la v5: el CAS de la lista no exige el puntero para la compra del apunte.
    expect(prismaMock.hybridCampaign.updateMany).toHaveBeenCalledWith({
      where: { id: B2_CAMPAIGN, revision: 3, status: 'ACTIVE' },
      data: expect.any(Object),
    })

    // REGRESIÓN: sin apunte, el interruptor sigue cerrando la venta.
    await expect(createHybridQuote('venue', 'staff', { lines: [{ publicationId: PRO_M }] })).rejects.toMatchObject({
      code: 'HYBRID_SALES_CLOSED',
    })
  })

  it('el apunte es del negocio y de ESA publicación; las opciones del cobro no se usan sin él', async () => {
    prismaMock.cobroAlVencer.findFirst.mockResolvedValue({ publicationId: B2_V5 })
    await expect(
      createHybridQuote('venue', 'staff', { lines: [{ publicationId: B2_V3 }] }, { cobroAlVencerId: 'cav_1' }),
    ).rejects.toMatchObject({ code: 'HYBRID_QUOTE_STALE' })
    prismaMock.cobroAlVencer.findFirst.mockResolvedValue(null)
    await expect(
      createHybridQuote('venue', 'staff', { lines: [{ publicationId: B2_V3 }] }, { cobroAlVencerId: 'cav_otro' }),
    ).rejects.toMatchObject({ code: 'HYBRID_QUOTE_STALE' })
    await expect(createHybridQuote('venue', 'staff', { lines: [{ publicationId: PRO_M }] }, { paymentMethodId: 'pm_x' })).rejects.toThrow()
    expect(prismaMock.hybridPurchase.create).not.toHaveBeenCalled()

    // Una cotización sin apunte no se acepta como cobro sin la dueña.
    await cotizarPlan('venue', 'staff', { planId: 'PRO', intervalo: 'MONTHLY' })
    const purchase = await laCotizada()
    bajoLaRegla()
    await expect(aceptar(purchase, { cobroSinLaDuena: true, importeMaximoCents: 1 })).rejects.toThrow()
    await expect(aceptar(purchase, { cobroAlVencerId: 'cav_1' })).rejects.toMatchObject({ code: 'HYBRID_QUOTE_STALE' })
    expect(prismaMock.hybridPurchase.updateMany).not.toHaveBeenCalled()
  })

  it('si alAceptar lanza, no queda compra aceptada', async () => {
    await cotizarPlan('venue', 'staff', { planId: 'PRO', intervalo: 'MONTHLY' })
    const purchase = await laCotizada()
    let tx: unknown
    autorizar.mockImplementation(async (_v: string, _c: string, _i: unknown, crear: any) => {
      tx = prismaMock
      return crear(tx, await inventory())
    })
    const alAceptar = jest.fn().mockRejectedValue(new Error('no se pudo pasar el apunte a COBRANDO'))
    await expect(aceptar(purchase, { alAceptar })).rejects.toThrow('no se pudo pasar el apunte a COBRANDO')
    // Corre con la MISMA tx de la aceptación (su error deshace el claim, la reserva y la bitácora) y después del claim.
    expect(alAceptar).toHaveBeenCalledWith(tx, { id: 'quote', status: 'ACCEPTED' })
    const claim = (prismaMock.hybridPurchase.updateMany as jest.Mock).mock.invocationCallOrder[0]
    const bitacora = (prismaMock.activityLog.create as jest.Mock).mock.invocationCallOrder[0]
    expect(alAceptar.mock.invocationCallOrder[0]).toBeGreaterThan(claim)
    expect(alAceptar.mock.invocationCallOrder[0]).toBeGreaterThan(bitacora)
    // Y el error sale de la regla común, que es la transacción: nada queda aceptado.
    expect(autorizar).toHaveBeenCalledTimes(1)
    await expect(autorizar.mock.results[0].value).rejects.toThrow('no se pudo pasar el apunte a COBRANDO')
  })

  it('cotizó BASICO_2 y el founder lo retiró antes de aceptar: se rechaza al aceptar; a su titular no', async () => {
    pointer.mockResolvedValue(conPlan(BASICO_2, 'EN_VENTA', 5))
    const otro = await cotizarPlan('venue', 'staff', { planId: 'BASICO_2', intervalo: 'MONTHLY' })
    expect(lineaCotizada(otro)).toBe(B2_V5)
    const purchase = await laCotizada()
    // La v6 lo retira después de la re-observación: lo ve la revisión con la tx, bajo el candado, con el mensaje de A7 y sin claim.
    bajoLaRegla(() => {
      pointer.mockResolvedValue(conPlan(BASICO_2, 'RETIRADO', 6))
      campanas[B2_CAMPAIGN] = { ...campanas[B2_CAMPAIGN], currentPublicationId: B2_V6 }
    })
    await expect(aceptar(purchase)).rejects.toMatchObject({ ...noDisponible, details: { planId: 'BASICO_2' } })
    expect(prismaMock.hybridPurchase.updateMany).not.toHaveBeenCalled()

    // La titular (su prepago de la v5 en sus 3 días) cotiza lo mismo y, retirado ya, lo acepta (§3.9).
    pointer.mockResolvedValue(conPlan(BASICO_2, 'EN_VENTA', 5))
    campanas[B2_CAMPAIGN] = { ...campanas[B2_CAMPAIGN], currentPublicationId: B2_V5 }
    mandaLocal('PREPAGO', 'BASICO_2', 'Básico', 5)
    const titular = await cotizarPlan('venue', 'staff', { planId: 'BASICO_2', intervalo: 'MONTHLY' })
    expect(lineaCotizada(titular)).toBe(B2_V5)
    const suya = await laCotizada()
    bajoLaRegla(() => {
      pointer.mockResolvedValue(conPlan(BASICO_2, 'RETIRADO', 6))
      campanas[B2_CAMPAIGN] = { ...campanas[B2_CAMPAIGN], currentPublicationId: B2_V6 }
    })
    await expect(aceptar(suya)).resolves.toMatchObject({ id: 'quote', status: 'ACCEPTED' })
    expect(prismaMock.hybridPurchase.updateMany).toHaveBeenCalledTimes(1)
  })

  it('publicación histórica cuyo puntero cambió: la titular cotiza y acepta; otro negocio recibe el rechazo de hoy', async () => {
    pointer.mockResolvedValue(conPlan(BASICO_2, 'EN_VENTA', 5))
    mandaLocal('PREPAGO', 'BASICO_2', 'Básico', 3)
    const quote = await cotizarPlan('venue', 'staff', { planId: 'BASICO_2', intervalo: 'MONTHLY' })
    expect(lineaCotizada(quote)).toBe(B2_V3)
    const purchase = await laCotizada()
    bajoLaRegla()
    await expect(aceptar(purchase)).resolves.toMatchObject({ id: 'quote', status: 'ACCEPTED' })
    // Su derecho se volvió a leer con la tx (bajo el candado) y el CAS de la lista no exige el puntero.
    expect(prismaMock.hybridCampaign.updateMany).toHaveBeenCalledWith({
      where: { id: B2_CAMPAIGN, revision: 3, status: 'ACTIVE' },
      data: expect.any(Object),
    })

    // Otro negocio con la misma publicación histórica: el rechazo de hoy, sin cotizar.
    mockManda.mockResolvedValue(NINGUNO)
    prismaMock.hybridPurchase.create.mockClear()
    await expect(createHybridQuote('venue', 'staff', { lines: [{ publicationId: B2_V3 }] })).rejects.toMatchObject({
      code: 'HYBRID_OFFER_UNAVAILABLE',
    })
    expect(prismaMock.hybridPurchase.create).not.toHaveBeenCalled()
  })

  // Ola r3 #1 (Codex b1e r2): el founder sólo cambió el anual; la v4 reusa la publicación mensual de la v3. La titular de la v3 que
  // vuelve a comprar el mensual conserva SU versión: la cotización la lleva hasta su contrato nuevo (no «la más nueva que la lista»).
  it('(ola r3 #1) la titular de la v3 recompra el mensual que la v4 reusó: la cotización lleva SU versión, y si cambia bajo el candado, la oferta cambió', async () => {
    LISTAS[4] = { BASICO_2: B2_V3, 'BASICO_2:YEARLY': 'cm799999999999999999999993' }
    try {
      pointer.mockResolvedValue(conPlan(BASICO_2, 'EN_VENTA', 5))
      mandaLocal('PREPAGO', 'BASICO_2', 'Básico', 3)
      const quote = await cotizarPlan('venue', 'staff', { planId: 'BASICO_2', intervalo: 'MONTHLY' })
      expect(lineaCotizada(quote)).toBe(B2_V3)
      expect(quote.quote).toMatchObject({ versionDeLaTitular: 3 })
      expect(quote.quote).not.toHaveProperty('offerVersion')
      // Bajo el candado su contrato ya es de la v4 (que también lista B2_V3): la versión que viajaría ya no es la cotizada.
      const purchase = await laCotizada()
      bajoLaRegla(() => mandaLocal('PREPAGO', 'BASICO_2', 'Básico', 4))
      await expect(aceptar(purchase)).rejects.toMatchObject({ code: 'HYBRID_OFFER_UNAVAILABLE' })
      expect(prismaMock.hybridPurchase.updateMany).not.toHaveBeenCalled()

      // Otro negocio (sin contrato): la vigente, sin versión de titular (la forma de hoy).
      mockManda.mockResolvedValue(NINGUNO)
      const otro = await cotizarPlan('venue', 'staff', { planId: 'BASICO_2', intervalo: 'MONTHLY' })
      expect(otro.quote).not.toHaveProperty('versionDeLaTitular')
    } finally {
      delete LISTAS[4]
    }
  })

  it('la titular deja de serlo entre cotizar y aceptar: la oferta cambió, sin claim', async () => {
    pointer.mockResolvedValue(conPlan(BASICO_2, 'EN_VENTA', 5))
    mandaLocal('PREPAGO', 'BASICO_2', 'Básico', 3)
    await cotizarPlan('venue', 'staff', { planId: 'BASICO_2', intervalo: 'MONTHLY' })
    const purchase = await laCotizada()
    // Se le acabaron los 3 días después de la re-observación: bajo el candado ya no es titular.
    bajoLaRegla(() => mockManda.mockResolvedValue(NINGUNO))
    await expect(aceptar(purchase)).rejects.toMatchObject({ code: 'HYBRID_OFFER_UNAVAILABLE' })
    expect(prismaMock.hybridPurchase.updateMany).not.toHaveBeenCalled()
  })
})

describe('E3 · un plan v2 va solo en su compra (como el Básico)', () => {
  /** Una función suelta de la lista de hoy (CFDI). */
  const suelta = compileHybridPublication({ schemaVersion: 1, kind: 'FEATURES', featureCodes: ['CFDI'], terms: terms(199) })
  const SUELTA = 'cm740000000000000000000001'
  const cfdi = {
    ...proM,
    id: SUELTA,
    campaignId: 'cm740000000000000000000002',
    name: 'CFDI suelto',
    definitionHash: suelta.definitionHash,
    includedFeatureCodes: suelta.includedFeatureCodes,
    definition: suelta.definition,
    campaign: lista(SUELTA, 'cm740000000000000000000002', 'FEATURE:CFDI'),
  }
  const clasico = compileHybridPublication({ schemaVersion: 1, kind: 'PLAN', planTier: 'PRO', terms: terms(1158.84) })
  const CLASICO = 'cm750000000000000000000001'
  const proClasico = {
    ...proM,
    id: CLASICO,
    campaignId: 'cm750000000000000000000002',
    definitionHash: clasico.definitionHash,
    includedFeatureCodes: clasico.includedFeatureCodes,
    definition: clasico.definition,
    campaign: lista(CLASICO, 'cm750000000000000000000002', 'PLAN:PRO'),
  }
  const solo = { statusCode: 400, code: 'PLAN_SE_COMPRA_SOLO', message: expect.stringContaining('se compra solo') }
  beforeEach(() => {
    prismaMock.hybridOfferPublication.findMany.mockImplementation(async ({ where }: any) =>
      [...PUBLICACIONES, cfdi, proClasico].filter(p => where.id.in.includes(p.id)),
    )
    for (const p of [cfdi, proClasico]) campanas[p.campaignId] = { ...p.campaign }
  })

  it('plan v2 + una función suelta: 400 PLAN_SE_COMPRA_SOLO (la misma función que usan la ruta del panel y el MCP), sin cotizar', async () => {
    for (const lines of [
      [{ publicationId: PRO_M }, { publicationId: SUELTA }],
      [{ publicationId: SUELTA }, { publicationId: B2_V5 }],
    ])
      await expect(createHybridQuote('venue', 'staff', { lines })).rejects.toMatchObject(solo)
    expect(prismaMock.hybridPurchase.create).not.toHaveBeenCalled()
    expect(mockManda).not.toHaveBeenCalled()
  })

  it('dos planes v2 en la misma compra: el mismo 400', async () => {
    await expect(
      createHybridQuote('venue', 'staff', { lines: [{ publicationId: PRO_M }, { publicationId: B2_V5 }] }),
    ).rejects.toMatchObject(solo)
    expect(prismaMock.hybridPurchase.create).not.toHaveBeenCalled()
  })

  it('el plan v2 solo se sigue cotizando', async () => {
    await expect(createHybridQuote('venue', 'staff', { lines: [{ publicationId: PRO_M }] })).resolves.toMatchObject({ status: 'QUOTED' })
  })

  it('REGRESIÓN: un carrito clásico (Pro por su tier + una función suelta) no lo frena esta regla', async () => {
    await expect(
      createHybridQuote('venue', 'staff', { lines: [{ publicationId: CLASICO }, { publicationId: SUELTA }] }),
    ).resolves.toMatchObject({ status: 'QUOTED' })
  })
})

describe('E2 · REGRESIÓN: la compra clásica, igual que antes', () => {
  /** La lista de Pro por su tier (la de hoy). */
  const clasico = compileHybridPublication({ schemaVersion: 1, kind: 'PLAN', planTier: 'PRO', terms: terms(1158.84) })
  const CLASICO = 'cm730000000000000000000001'
  const proClasico = {
    ...proM,
    id: CLASICO,
    campaignId: 'cm730000000000000000000002',
    definitionHash: clasico.definitionHash,
    includedFeatureCodes: clasico.includedFeatureCodes,
    definition: clasico.definition,
    campaign: lista(CLASICO, 'cm730000000000000000000002', 'PLAN:PRO'),
  }

  it('una línea de Pro por su tier no lee nada nuevo ni guarda campos nuevos', async () => {
    prismaMock.hybridOfferPublication.findMany.mockImplementation(async ({ where }: any) =>
      [proClasico].filter(p => where.id.in.includes(p.id)),
    )
    campanas[proClasico.campaignId] = { ...proClasico.campaign }
    const row = await createHybridQuote('venue', 'staff', { lines: [{ publicationId: CLASICO }] })
    expect(row.quote).toMatchObject({ offerVersion: 5 })
    expect(row.quote).not.toHaveProperty('ligaToken')
    expect(row.quote).not.toHaveProperty('paymentMethodId')
    expect((prismaMock.hybridPurchase.create as jest.Mock).mock.calls[0][0].data).not.toHaveProperty('cobroAlVencerId')
    const purchase = await laCotizada()
    bajoLaRegla()
    await expect(aceptar(purchase)).resolves.toMatchObject({ id: 'quote', status: 'ACCEPTED' })
    const claim = (prismaMock.hybridPurchase.updateMany as jest.Mock).mock.calls[0][0].data
    expect(claim).not.toHaveProperty('cobroSinLaDuena')
    expect(claim).not.toHaveProperty('importeMaximoCents')
    // El CAS de la lista sigue exigiendo el puntero.
    expect(prismaMock.hybridCampaign.updateMany).toHaveBeenCalledWith({
      where: { id: proClasico.campaignId, revision: 3, status: 'ACTIVE', currentPublicationId: CLASICO },
      data: expect.any(Object),
    })
    // Ni el derecho de titular, ni la regla de «se cobra hoy», ni el apunte.
    expect(mockManda).not.toHaveBeenCalled()
    expect(prismaMock.contratoLocal.findMany).not.toHaveBeenCalled()
    expect(prismaMock.cobroAlVencer.findFirst).not.toHaveBeenCalled()
    expect(prismaMock.planOfferVersion.findFirst).not.toHaveBeenCalled()
  })

  it('con el interruptor apagado, una línea de plan por su id sigue negada (A7) y no se lee el derecho', async () => {
    mockListos = false
    for (const publicationId of [B2_V5, PRO_M]) {
      await expect(createHybridQuote('venue', 'staff', { lines: [{ publicationId }] })).rejects.toMatchObject(noDisponible)
    }
    expect(mockManda).not.toHaveBeenCalled()
    expect(prismaMock.contratoLocal.findMany).not.toHaveBeenCalled()
    expect(prismaMock.hybridPurchase.create).not.toHaveBeenCalled()
  })
})
