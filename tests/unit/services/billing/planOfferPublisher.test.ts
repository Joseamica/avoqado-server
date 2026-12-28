/**
 * Planes editables B1, Task 6: vista previa, publicar, reintentar y descartar una versión de la oferta.
 *
 * Corre sobre una base EN MEMORIA (`planOfferFakeDb`) con transacciones que se deshacen, candados que esperan y `jsonb_set` que sólo se
 * aplica con el `WHERE` que escribe el servicio: así las carreras (dos reintentos, un rechazo tardío, descartar o apagar a media
 * publicación) se prueban de verdad. Stripe es un almacén simulado como el de Task 5 (guarda la respuesta de cada llave de
 * idempotencia). Las listas híbridas `PLAN:*` corren con el código real (`prepararListaDelPlan`, `finalizarListaDelPlanEn`,
 * `soltarListaPendienteDelPlanEn`); sólo `ensureHybridPublicationPrices`, la regla de precio de lista y el interruptor se simulan.
 *
 * 🔴 En TODAS las pruebas: ninguna llamada a Stripe (ni `ensureHybridPublicationPrices`) ocurre con `plan-offer-publish` tomado.
 */
type PrecioDeStripe = Record<string, any>
const precios: PrecioDeStripe[] = []
const idem = new Map<string, { ok: boolean; value: any }>()
/** Las siguientes llamadas a `prices.create` fallan así (`guardar`: Stripe guarda la respuesta para esa llave, como un 500 real). */
const fallasDeCrear: Array<{ statusCode?: number; guardar: boolean }> = []
/** Las siguientes llamadas a `prices.create` se detienen aquí antes de hacer nada (la primera toma la primera). */
const pausasDeCrear: Array<Promise<void>> = []
/** Llamadas a Stripe o a `ensureHybridPublicationPrices` hechas con `plan-offer-publish` tomado. */
const violaciones: string[] = []
const stripeList = jest.fn()
const stripeCreate = jest.fn()
const stripeRetrieve = jest.fn()
const mockEnsure = jest.fn()
const mockRotas = jest.fn()
const mockRegla = jest.fn()

class ErrorDeStripe extends Error {
  type = 'StripeAPIError'
  requestId = 'req_prueba'
  constructor(public statusCode?: number) {
    super(`stripe ${statusCode ?? 'sin respuesta'}`)
  }
}

jest.mock('@/services/stripe.service', () => ({
  stripe: {
    prices: {
      list: (...a: unknown[]) => stripeList(...a),
      create: (...a: unknown[]) => stripeCreate(...a),
      retrieve: (...a: unknown[]) => stripeRetrieve(...a),
    },
  },
}))
jest.mock('@/services/launchCampaigns/hybridPrices', () => ({ ensureHybridPublicationPrices: (...a: unknown[]) => mockEnsure(...a) }))
jest.mock('@/services/launchCampaigns/hybridPriceRule', () => ({
  promotionsBrokenByList: (...a: unknown[]) => mockRotas(...a),
  assertPriceRuleForList: (...a: unknown[]) => mockRegla(...a),
}))
// Task 7: las funciones editables, prendidas sólo en esta suite.
const mockFuncionesListas = { FUNCIONES_EDITABLES_LISTAS: true }
jest.mock('@/services/billing/funcionesListas', () => mockFuncionesListas)
// Planes libres A6: el interruptor de código de las v2, prendido en esta suite salvo donde una prueba lo apaga.
const mockPlanesLibres = { PLANES_LIBRES_LISTOS: true, TRANSFERENCIA_DEL_PLAN_LISTA: true }
jest.mock('@/services/billing/planesLibresListos', () => mockPlanesLibres)
/** `cache`: lo que contesta la lectura con caché; `real`: la fila (lo que lee una transacción). */
const interruptor = { cache: true, real: true }
const lecturasDelInterruptor: Array<{ opciones: Record<string, unknown>; candados: string[] }> = []
jest.mock('@/services/billing/interruptorPlanesEditables', () => ({
  planesEditablesPrendidos: async (opciones: { sinCache?: boolean; db?: object } = {}) => {
    lecturasDelInterruptor.push({ opciones: { ...opciones, db: opciones.db ? 'tx' : undefined }, candados: [] })
    if (opciones.db) lecturasDelInterruptor[lecturasDelInterruptor.length - 1].candados = mockCandadosDe(opciones.db)
    return opciones.db || opciones.sinCache ? interruptor.real : interruptor.cache
  },
  estadoDelInterruptor: async () => ({ prendido: interruptor.real, desde: null, actualizadoPor: null, faltan: [] }),
}))
let mockCandadosDe: (tx: object) => string[] = () => []
// Task 8: el intento inmediato del renombre en Stripe (el job propio se prueba en su suite).
const mockRunNow = jest.fn()
jest.mock('@/jobs/plan-offer-rename.job', () => ({ planOfferRenameJob: { runNow: (...a: unknown[]) => mockRunNow(...a) } }))
// F2 Task 8: la caché de los repartos del acceso se tira al publicar (después del commit).
const mockOlvidar = jest.fn()
jest.mock('@/services/access/repartosDeLaOferta', () => ({
  ...jest.requireActual('@/services/access/repartosDeLaOferta'),
  olvidarRepartos: (...a: unknown[]) => mockOlvidar(...a),
}))
// F2 Task 13: lo que lee negocios (acceso efectivo y Stripe) tiene su prueba contra Postgres
// (plan-offer.vista-previa-funciones.integration); aquí se simula y se prueba el cableado de la vista previa.
const mockImpacto = jest.fn()
const mockTitulares = jest.fn(async (..._a: unknown[]) => new Map<string, number>())
jest.mock('@/services/billing/planOfferImpacto', () => ({
  ...jest.requireActual('@/services/billing/planOfferImpacto'),
  impactoEnLosNegocios: (...a: unknown[]) => mockImpacto(...a),
  titularesPorPlan: (...a: unknown[]) => mockTitulares(...a),
}))

// Planes libres C2 (Fallo #10): el estreno del registro de depósitos va en la transacción que publica la v2. Su lógica (candado,
// conteo, marca) se prueba en su suite y contra Postgres; aquí sólo el cableado.
const mockEstrenar = jest.fn()
jest.mock('@/services/depositos/depositos.service', () => ({
  estrenarRegistroDeDepositos: (...a: unknown[]) => mockEstrenar(...a),
}))

import { FRONTEND_URL } from '@/config/env'
import logger from '@/config/logger'
import { ofertaVigente, repartoDeDefinicion, soloV1, tomarCandadoDeLaOferta } from '@/services/billing/planOffer'
import {
  descartarPublicacion,
  estadoDeLaOferta,
  estadoDespuesDeConfirmar,
  publicarVersion,
  reintentarPublicacion,
  vistaPreviaDeLaOferta,
} from '@/services/billing/planOfferPublisher'
import { CUESTAN_A_AVOQADO, TOPE_DE_PROMOCIONES } from '@/services/billing/planOfferPreview'
import { CODIGOS_EDITABLES, REPARTO_V1 } from '@/services/access/repartoDePlanes'
import { TOPE_DE_VERSIONES } from '@/services/access/repartosDeLaOferta'
import { prismaMock } from '@tests/__helpers__/setup'
import { crearBaseDePrueba, pausa, vueltas, type BaseDePrueba } from '@tests/__helpers__/planOfferFakeDb'
import { compileHybridPublication } from '@/services/launchCampaigns/hybridOffer.service'
import { aV2 } from '@/services/billing/planOfferV2'
import {
  conCampo,
  definicionDeLaListaDelPlan,
  definicionV2DePrueba,
  entradaV2Valida,
  idsDeLaVersion,
  versionUno,
} from '@tests/__helpers__/planOfferFixtures'

let base: BaseDePrueba
const STAFF = 'staff_super'

type EntradaDelPlan = {
  displayName: string
  onSale: boolean
  requiresCard: boolean
  trialDays: number
  monthlyNetCents: number
  annualNetCents: number
}
/** La entrada de hoy (la v1), escrita a mano, con los cambios pedidos por plan. */
function entrada(cambios: { FREE?: { displayName: string }; PRO?: Partial<EntradaDelPlan>; PREMIUM?: Partial<EntradaDelPlan> } = {}) {
  const plan = (displayName: string, monthlyNetCents: number, annualNetCents: number) => ({
    displayName,
    onSale: true,
    requiresCard: true,
    trialDays: 30,
    monthlyNetCents,
    annualNetCents,
  })
  return {
    FREE: { displayName: 'Gratis', ...cambios.FREE },
    PRO: { ...plan('Pro', 99900, 999000), ...cambios.PRO },
    PREMIUM: { ...plan('Premium', 169900, 1699000), ...cambios.PREMIUM },
  }
}
/** Pro mensual de $799 + IVA: $926.84 con IVA. */
const PRO_MENSUAL_NUEVO = { monthlyNetCents: 79900 }

const version = (id: string) => base.fila('planOfferVersion', id)!
const puntero = () => base.fila('planOfferPointer', 'vigente')!
const lista = (tier: 'PRO' | 'PREMIUM') => base.fila('hybridCampaign', tier === 'PRO' ? 'list_pro' : 'list_premium')!
const pendienteId = () => puntero().pendingVersionId as string
const llamadasAStripe = () => stripeList.mock.calls.length + stripeCreate.mock.calls.length + stripeRetrieve.mock.calls.length
/** Las escrituras de `preparacion.ultimoError`, en orden. */
const notasDeUltimoError = () => base.historial.filter(h => h.columna === 'preparacion' && h.ruta[0] === 'ultimoError')
const ultimaNota = () => notasDeUltimoError()[notasDeUltimoError().length - 1]

function sembrarHoy() {
  base.sembrar('planOfferVersion', {
    id: 'cv1',
    number: 1,
    status: 'PUBLISHED',
    definition: versionUno(),
    hybridPublicationIds: { PRO: 'pub_pro', PREMIUM: 'pub_premium' },
    publishedAt: new Date('2026-11-25T12:00:00Z'),
    publishedById: 'staff_semilla',
  })
  base.sembrar('planOfferPointer', { id: 'vigente', currentVersionId: 'cv1', pendingVersionId: null, revision: 1, nombresEnStripe: null })
  for (const [tier, precio] of [
    ['PRO', 1158.84],
    ['PREMIUM', 1970.84],
  ] as const) {
    const sufijo = tier.toLowerCase()
    base.sembrar('hybridCampaign', {
      id: `list_${sufijo}`,
      purpose: 'LIST',
      listProductKey: `PLAN:${tier}`,
      code: `L_PLAN_${tier}`,
      slug: `lista-plan-${sufijo}`,
      name: `Plan ${tier === 'PRO' ? 'Pro' : 'Premium'}`,
      status: 'ACTIVE',
      // Como en la base: `createPendingIn` crea cada lista de un plan con `listed: true`.
      listed: true,
      revision: 3,
      currentPublicationId: `pub_${sufijo}`,
      pendingPublicationId: null,
    })
    base.sembrar('hybridOfferPublication', {
      id: `pub_${sufijo}`,
      campaignId: `list_${sufijo}`,
      version: 2,
      name: `Plan ${tier === 'PRO' ? 'Pro' : 'Premium'}`,
      definition: definicionDeLaListaDelPlan(tier, precio),
      // La composición que congeló la siembra (la regla de la v1), como la de una lista real.
      includedFeatureCodes: compileHybridPublication(definicionDeLaListaDelPlan(tier, precio)).includedFeatureCodes,
      stripePriceId: `price_h_${sufijo}`,
      stripeProductId: `prod_h_${sufijo}`,
    })
  }
  base.sembrar('feature', { id: 'f_pro', code: 'PLAN_PRO', active: true, stripeProductId: 'prod_pro' })
  base.sembrar('feature', { id: 'f_premium', code: 'PLAN_PREMIUM', active: true, stripeProductId: 'prod_premium' })
}

const campanaActiva = (planTier: 'PRO' | 'PREMIUM', id = 'lc_pos22') =>
  base.sembrar('launchCampaign', {
    id,
    code: 'POS22',
    name: 'Campaña de prueba',
    status: 'ACTIVE',
    planTier,
    bullets: [], // como la base real (default []): usa las viñetas de Avoqado
    createdAt: new Date('2026-11-01T00:00:00Z'),
  })

/** Una publicación que se quedó PREPARING: la primera creación de Stripe no llegó (sin respuesta, nada guardado). */
async function publicacionAtorada(cambios: Parameters<typeof entrada>[0] = { PRO: PRO_MENSUAL_NUEVO }) {
  fallasDeCrear.push({ statusCode: undefined, guardar: false })
  await expect(publicarVersion(entrada(cambios), 1, STAFF)).rejects.toMatchObject({ code: 'PLAN_OFFER_PREPARING' })
  return pendienteId()
}

beforeEach(() => {
  base = crearBaseDePrueba(prismaMock)
  mockCandadosDe = tx => base.candadosDe(tx)
  sembrarHoy()
  interruptor.cache = true
  interruptor.real = true
  mockPlanesLibres.PLANES_LIBRES_LISTOS = true
  mockPlanesLibres.TRANSFERENCIA_DEL_PLAN_LISTA = true
  lecturasDelInterruptor.length = 0
  precios.length = 0
  idem.clear()
  fallasDeCrear.length = 0
  pausasDeCrear.length = 0
  violaciones.length = 0
  const vigilar = (que: string) => {
    if (base.candadoTomado('plan-offer-publish')) violaciones.push(que)
  }
  stripeList.mockReset().mockImplementation(async (params: { lookup_keys: string[]; limit: number }) => {
    vigilar('prices.list')
    const data = precios.filter(p => params.lookup_keys.includes(p.lookup_key))
    return { object: 'list', data: data.slice(0, params.limit), has_more: data.length > params.limit }
  })
  stripeCreate.mockReset().mockImplementation(async (params: PrecioDeStripe, opciones: { idempotencyKey: string }) => {
    vigilar('prices.create')
    const detenida = pausasDeCrear.shift()
    if (detenida) await detenida
    const guardada = idem.get(opciones.idempotencyKey)
    if (guardada) {
      if (guardada.ok) return guardada.value
      throw guardada.value
    }
    const falla = fallasDeCrear.shift()
    if (falla) {
      const error = new ErrorDeStripe(falla.statusCode)
      if (falla.guardar) idem.set(opciones.idempotencyKey, { ok: false, value: error })
      throw error
    }
    // Con `product_data` (un plan nuevo), Stripe crea el producto junto con el precio.
    const n = precios.length + 1
    const precio = {
      id: `price_n${n}`,
      object: 'price',
      active: true,
      ...params,
      ...(params.product_data ? { product: `prod_n${n}` } : {}),
    }
    precios.push(precio)
    idem.set(opciones.idempotencyKey, { ok: true, value: precio })
    return precio
  })
  stripeRetrieve.mockReset().mockImplementation(async (id: string) => {
    vigilar('prices.retrieve')
    const precio = precios.find(p => p.id === id)
    if (!precio) throw Object.assign(new ErrorDeStripe(404), { code: 'resource_missing' })
    return precio
  })
  mockEnsure.mockReset().mockImplementation(async (publicationId: string) => {
    vigilar('ensureHybridPublicationPrices')
    base.tablas.hybridOfferPublication.set(publicationId, {
      ...base.tablas.hybridOfferPublication.get(publicationId)!,
      stripePriceId: `price_h_${publicationId}`,
      stripeProductId: `prod_h_${publicationId}`,
    })
  })
  mockRotas.mockReset().mockResolvedValue([])
  mockRegla.mockReset().mockResolvedValue(undefined)
  mockRunNow.mockReset().mockResolvedValue(null)
  mockImpacto.mockReset().mockResolvedValue({ conservan: [], pierden: [], pagadasAparte: [] })
  mockTitulares.mockReset().mockResolvedValue(new Map())
})

afterEach(() => {
  expect(violaciones).toEqual([])
})

describe('el interruptor', () => {
  it('apagado: publicarVersion y reintentarPublicacion → 409 PLAN_EDIT_DISABLED; descartar sí funciona', async () => {
    const atorada = await publicacionAtorada()
    interruptor.cache = false
    interruptor.real = false
    stripeList.mockClear()
    stripeCreate.mockClear()

    await expect(publicarVersion(entrada({ PREMIUM: { trialDays: 14 } }), 2, STAFF)).rejects.toMatchObject({
      statusCode: 409,
      code: 'PLAN_EDIT_DISABLED',
    })
    await expect(reintentarPublicacion(atorada, STAFF)).rejects.toMatchObject({ statusCode: 409, code: 'PLAN_EDIT_DISABLED' })
    expect(llamadasAStripe()).toBe(0)
    expect(base.tablas.planOfferVersion.size).toBe(2)

    const estado = await descartarPublicacion(atorada, STAFF)
    expect(version(atorada)).toMatchObject({ status: 'DISCARDED', number: null, discardedById: STAFF })
    expect(estado.pendiente).toBeNull()
    expect(puntero()).toMatchObject({ currentVersionId: 'cv1', pendingVersionId: null })
  })

  it('🔴 apagar confirma mientras la publicación espera el candado: el inicio lee el interruptor con su tx y responde PLAN_EDIT_DISABLED sin crear la versión', async () => {
    const apagar = pausa()
    // «Apagar» ya tomó plan-offer-publish y está por confirmar.
    const apagado = prismaMock.$transaction(async (tx: any) => {
      await tomarCandadoDeLaOferta(tx)
      await apagar.promesa
      interruptor.real = false
    })
    await vueltas()

    const publicacion = publicarVersion(entrada({ PRO: PRO_MENSUAL_NUEVO }), 1, STAFF).catch(e => e)
    await vueltas()
    // Pasó la revisión rápida (caché: prendido) y espera el candado.
    expect(base.llamadasA('planOfferVersion', 'create')).toHaveLength(0)

    apagar.soltar()
    await apagado
    expect(await publicacion).toMatchObject({ statusCode: 409, code: 'PLAN_EDIT_DISABLED' })
    const enLaTransaccion = lecturasDelInterruptor.filter(l => l.opciones.db)
    expect(enLaTransaccion).toEqual([{ opciones: { sinCache: true, db: 'tx' }, candados: ['plan-offer-publish'] }])
    expect(base.llamadasA('planOfferVersion', 'create')).toHaveLength(0)
    expect(puntero()).toMatchObject({ currentVersionId: 'cv1', pendingVersionId: null, revision: 1 })
    expect(llamadasAStripe()).toBe(0)
  })
})

describe('validar', () => {
  it('Planes libres A6: con una v2 vigente el GET responde (con entradaV2) y sólo el cuerpo clásico rebota 409 EDITOR_DESACTUALIZADO, sin escribir', async () => {
    base.sembrar('planOfferVersion', {
      id: 'cv2',
      number: 2,
      status: 'PUBLISHED',
      definition: definicionV2DePrueba(),
      hybridPublicationIds: { PRO: 'pub_pro', PREMIUM: 'pub_premium' },
      publishedAt: new Date('2026-12-01T12:00:00Z'),
      publishedById: STAFF,
    })
    base.sembrar('planOfferPointer', { id: 'vigente', currentVersionId: 'cv2', pendingVersionId: null, revision: 2, nombresEnStripe: null })
    const desactualizado = {
      statusCode: 409,
      code: 'EDITOR_DESACTUALIZADO',
      message: 'La oferta ya tiene planes nuevos. Recarga la página para editarla',
    }
    await expect(vistaPreviaDeLaOferta(entrada({ PRO: PRO_MENSUAL_NUEVO }))).rejects.toMatchObject(desactualizado)
    await expect(publicarVersion(entrada({ PRO: PRO_MENSUAL_NUEVO }), 2, STAFF)).rejects.toMatchObject(desactualizado)
    expect(base.fila('planOfferPointer', 'vigente')).toMatchObject({ currentVersionId: 'cv2', pendingVersionId: null, revision: 2 })
    expect(base.llamadasA('planOfferVersion', 'create')).toHaveLength(0)
    // El GET (A6) sí responde: la definición v2, la entrada del editor nuevo (sin ligas) y el interruptor de las v2.
    const estado = await estadoDeLaOferta()
    expect(estado.vigente).toMatchObject({
      number: 2,
      versionId: 'cv2',
      definition: definicionV2DePrueba(),
      ligasDeOcultos: {},
      ligasDelAlta: {},
    })
    expect(estado.vigente.entradaV2).toEqual(entradaV2Valida())
    expect(estado.planesLibresListos).toBe(true)
    // Los lectores de venta sí la leen.
    expect(aV2((await ofertaVigente()).definition).planes.map(p => p.id)).toEqual(['FREE', 'BASICO_2', 'PRO', 'PREMIUM'])
  })

  it('publicarVersion y vistaPreviaDeLaOferta validan esquema y reglas (400 PLAN_OFFER_INVALID con details.issues); la vista previa no escribe', async () => {
    const enTexto = { ...entrada(), PRO: { ...entrada().PRO, monthlyNetCents: '79900' } }
    const pruebaCorta = entrada({ PRO: { trialDays: 5 } })
    for (const llamar of [(e: unknown) => publicarVersion(e, 1, STAFF), (e: unknown) => vistaPreviaDeLaOferta(e)]) {
      await expect(llamar(enTexto)).rejects.toMatchObject({
        statusCode: 400,
        code: 'PLAN_OFFER_INVALID',
        details: { issues: [{ path: 'PRO.monthlyNetCents', message: expect.any(String) }] },
      })
      await expect(llamar(pruebaCorta)).rejects.toMatchObject({
        statusCode: 400,
        code: 'PLAN_OFFER_INVALID',
        details: { issues: [{ path: 'PRO.trialDays', message: 'Con tarjeta, la prueba es de 0 días (paga hoy) o de 10 a 90 días.' }] },
      })
    }

    base.gruposDeSuscripciones.push({ stripePriceId: 'price_v1_pro_m', _count: { _all: 7 } })
    const vista = await vistaPreviaDeLaOferta(entrada({ PRO: PRO_MENSUAL_NUEVO }))
    expect(vista).toEqual({
      cambios: [{ plan: 'PRO', campo: 'monthlyNetCents', antes: 99900, despues: 79900 }],
      preciosNuevos: ['PRO:monthly'],
      bloqueos: { campanas: [], promociones: [] },
      conservanSuPrecio: { 'PRO:monthly': 7, 'PRO:annual': 0, 'PREMIUM:monthly': 0, 'PREMIUM:annual': 0 },
      problemas: [],
    })
    // La consulta de quién conserva su precio va acotada a los cuatro precios vigentes.
    const [grupos] = base.llamadasA('venueFeature', 'groupBy')
    expect(grupos.args.where).toEqual({
      active: true,
      stripeSubscriptionId: { not: null },
      stripePriceId: { in: Object.values(idsDeLaVersion('v1')) },
    })
    expect(mockRotas).toHaveBeenCalledWith(expect.anything(), 'PLAN:PRO', 926.84)
    // Nada se escribió.
    const escrituras = base.llamadas.filter(l => ['create', 'update', 'updateMany'].includes(l.metodo))
    expect(escrituras).toEqual([])
    expect(base.historial).toEqual([])
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
    expect(llamadasAStripe()).toBe(0)
  })

  it('publicar sin cambios → 400 PLAN_OFFER_UNCHANGED', async () => {
    await expect(publicarVersion(entrada(), 1, STAFF)).rejects.toMatchObject({ statusCode: 400, code: 'PLAN_OFFER_UNCHANGED' })
    // Un espacio de más en el nombre tampoco es un cambio.
    await expect(publicarVersion(entrada({ PRO: { displayName: ' Pro ' } }), 1, STAFF)).rejects.toMatchObject({
      code: 'PLAN_OFFER_UNCHANGED',
    })
    expect(base.tablas.planOfferVersion.size).toBe(1)
  })
})

describe('campañas y promociones', () => {
  it('con una campaña ACTIVE de Pro y el mensual de Pro cambiando → 409 PLAN_PRICE_BLOCKED_BY_CAMPAIGNS con la campaña y sin crear nada en Stripe', async () => {
    campanaActiva('PRO')
    const campana = { id: 'lc_pos22', code: 'POS22', name: 'Campaña de prueba', planTier: 'PRO' }

    await expect(publicarVersion(entrada({ PRO: PRO_MENSUAL_NUEVO }), 1, STAFF)).rejects.toMatchObject({
      statusCode: 409,
      code: 'PLAN_PRICE_BLOCKED_BY_CAMPAIGNS',
      details: { motivo: 'PRECIO', campaigns: [{ ...campana, motivo: 'PRECIO' }] },
    })
    expect(llamadasAStripe()).toBe(0)
    expect(base.tablas.planOfferVersion.size).toBe(1)
    expect(puntero().revision).toBe(1)
    expect((await vistaPreviaDeLaOferta(entrada({ PRO: PRO_MENSUAL_NUEVO }))).bloqueos.campanas).toEqual([campana])
  })

  describe('quitar funciones (Task 7)', () => {
    const sinPromotions = async () => {
      const v = await ofertaVigente()
      const pro = repartoDeDefinicion(v.definition).PRO
      expect(pro).toContain('PROMOTIONS')
      return entrada({ PRO: { features: pro.filter(c => c !== 'PROMOTIONS') } as any })
    }

    it('quitar PROMOTIONS de Pro trae el cambio features y se publica (no es PLAN_OFFER_UNCHANGED)', async () => {
      const e = await sinPromotions()
      const cambios = (await vistaPreviaDeLaOferta(e)).cambios
      expect(cambios).toEqual([
        expect.objectContaining({ plan: 'PRO', campo: 'features', despues: expect.not.arrayContaining(['PROMOTIONS']) }),
      ])
      await expect(publicarVersion(e, 1, STAFF)).resolves.toMatchObject({ number: 2 })
    })

    const promocionDePlan = (tier: 'PRO' | 'PREMIUM', incluye: string[], id = 'promo_pro', extra: Record<string, unknown> = {}) => {
      base.sembrar('hybridCampaign', {
        id,
        purpose: 'PROMOTION',
        code: `C_${id}`,
        slug: id,
        name: `Promo ${id}`,
        status: 'ACTIVE',
        endsAt: new Date(Date.now() + 86400000),
        currentPublicationId: `pub_${id}`,
        ...extra,
      })
      base.sembrar('hybridOfferPublication', {
        id: `pub_${id}`,
        campaignId: id,
        version: 1,
        name: `Promo ${id}`,
        definition: { kind: 'PLAN', planTier: tier },
        includedFeatureCodes: incluye,
      })
    }

    it('una promoción híbrida ACTIVE de Pro cuya composición trae PROMOTIONS → bloquea con FUNCIONES_QUITADAS', async () => {
      promocionDePlan('PRO', ['PROMOTIONS', 'RESERVATIONS'])
      const e = await sinPromotions()
      expect((await vistaPreviaDeLaOferta(e)).bloqueos.campanas).toEqual([
        { id: 'promo_pro', code: 'C_promo_pro', name: 'Promo promo_pro', planTier: 'PRO' },
      ])
      await expect(publicarVersion(e, 1, STAFF)).rejects.toMatchObject({
        statusCode: 409,
        code: 'PLAN_PRICE_BLOCKED_BY_CAMPAIGNS',
        details: { motivo: 'FUNCIONES_QUITADAS', campaigns: [expect.objectContaining({ id: 'promo_pro', motivo: 'FUNCIONES_QUITADAS' })] },
      })
      expect(llamadasAStripe()).toBe(0)
    })

    it('una promoción de Pro cuya composición no trae lo quitado, una de Premium, una vencida o pausada → no bloquean', async () => {
      promocionDePlan('PRO', ['RESERVATIONS'], 'promo_otra')
      promocionDePlan('PREMIUM', ['PROMOTIONS'], 'promo_premium')
      promocionDePlan('PRO', ['PROMOTIONS'], 'promo_vencida', { endsAt: new Date(Date.now() - 1000) })
      promocionDePlan('PRO', ['PROMOTIONS'], 'promo_pausada', { status: 'PAUSED' })
      expect((await vistaPreviaDeLaOferta(await sinPromotions())).bloqueos.campanas).toEqual([])
    })

    it('con más promociones activas que el tope, quitar funciones se rechaza (no se trunca en silencio)', async () => {
      for (let i = 0; i <= TOPE_DE_PROMOCIONES; i++) promocionDePlan('PREMIUM', [], `promo_n${i}`)
      await expect(vistaPreviaDeLaOferta(await sinPromotions())).rejects.toMatchObject({
        statusCode: 409,
        code: 'PLAN_OFFER_TOO_MANY_PROMOTIONS',
      })
      await expect(publicarVersion(await sinPromotions(), 1, STAFF)).rejects.toMatchObject({ code: 'PLAN_OFFER_TOO_MANY_PROMOTIONS' })
      expect(llamadasAStripe()).toBe(0)
    })

    it('una LaunchCampaign de Pro no frena una publicación que sólo quita funciones', async () => {
      campanaActiva('PRO')
      const e = await sinPromotions()
      expect((await vistaPreviaDeLaOferta(e)).bloqueos.campanas).toEqual([])
      await expect(publicarVersion(e, 1, STAFF)).resolves.toMatchObject({ number: 2 })
    })

    it('agregar una función no bloquea aunque haya promoción', async () => {
      promocionDePlan('PRO', ['PROMOTIONS'])
      const v = await ofertaVigente()
      const pro = repartoDeDefinicion(v.definition).PRO
      const libre = repartoDeDefinicion(v.definition).PREMIUM.find(c => !pro.includes(c))!
      const e = entrada({ PRO: { features: [...pro, libre] } as any })
      expect((await vistaPreviaDeLaOferta(e)).bloqueos.campanas).toEqual([])
    })
  })

  describe('Task 12c: la lista PLAN:* se compila con el reparto de la versión y sus precios se anuncian (Ruling 6)', () => {
    /** La v3 de la prueba: INVENTORY_TRACKING entra a Pro y PROMOTIONS sale de Pro; Premium igual. */
    const v3 = async () => {
      const pro = repartoDeDefinicion((await ofertaVigente()).definition).PRO
      return entrada({ PRO: { features: [...pro.filter(c => c !== 'PROMOTIONS'), 'INVENTORY_TRACKING'] } as any })
    }

    it('🔴 PLAN:PRO de la v3 trae INVENTORY_TRACKING y no PROMOTIONS; la publicada no se edita y Premium se reusa', async () => {
      const antes = { ...base.fila('hybridOfferPublication', 'pub_pro')! }
      const r = await publicarVersion(await v3(), 1, STAFF)

      const ligadas = version(r.versionId).hybridPublicationIds
      expect(ligadas.PREMIUM).toBe('pub_premium')
      expect(ligadas.PRO).not.toBe('pub_pro')
      const nueva = base.fila('hybridOfferPublication', ligadas.PRO)!
      expect(nueva.includedFeatureCodes).toContain('INVENTORY_TRACKING')
      expect(nueva.includedFeatureCodes).not.toContain('PROMOTIONS')
      expect(nueva.includedFeatureCodes).toEqual([...nueva.includedFeatureCodes].sort())
      // Recompilar es crear otra publicación y apuntar a ella: la que estaba en venta queda idéntica.
      expect(base.fila('hybridOfferPublication', 'pub_pro')).toEqual(antes)
      expect(lista('PRO')).toMatchObject({ currentPublicationId: ligadas.PRO, pendingPublicationId: null })
      expect(lista('PREMIUM')).toMatchObject({ currentPublicationId: 'pub_premium', pendingPublicationId: null })
      // Ninguna ranura del plan cambió de precio; sólo la lista recompilada pidió su precio a Stripe (fuera del candado).
      expect(stripeCreate).not.toHaveBeenCalled()
      expect(mockEnsure.mock.calls.map(([id]) => id)).toEqual([ligadas.PRO])
    })

    it('🔴 Ruling 6: preciosNuevos anuncia el precio de la lista que se recompila y coincide con lo que publicar crea', async () => {
      expect((await vistaPreviaDeLaOferta(await v3())).preciosNuevos).toEqual(['PRO:monthly'])
      // Sin cambios que toquen las listas (sólo días de prueba): nada que anunciar.
      expect((await vistaPreviaDeLaOferta(entrada({ PRO: { trialDays: 14 } }))).preciosNuevos).toEqual([])
      // El nombre del plan también recompila su lista (`Plan <nombre>`): se anuncia.
      expect((await vistaPreviaDeLaOferta(entrada({ PREMIUM: { displayName: 'Premium Plus' } }))).preciosNuevos).toEqual([
        'PREMIUM:monthly',
      ])

      const r = await publicarVersion(await v3(), 1, STAFF)
      // Lo que se creó en Stripe: el precio de UNA lista, la de Pro; ninguna ranura del plan.
      expect(stripeCreate).not.toHaveBeenCalled()
      expect(mockEnsure.mock.calls.map(([id]) => id)).toEqual([version(r.versionId).hybridPublicationIds.PRO])
    })
  })

  it('cambiar sólo el anual de Pro con una campaña ACTIVE de Pro sí se publica', async () => {
    campanaActiva('PRO')
    const r = await publicarVersion(entrada({ PRO: { annualNetCents: 899000 } }), 1, STAFF)

    expect(r.number).toBe(2)
    expect(stripeCreate).toHaveBeenCalledTimes(1)
    expect(stripeCreate.mock.calls[0][0]).toMatchObject({ lookup_key: `po_${r.versionId}_pro_annual`, unit_amount: 1042840 })
  })

  it('sacar Pro de venta con una campaña ACTIVE de Pro → 409 motivo FUERA_DE_VENTA', async () => {
    campanaActiva('PRO')
    await expect(publicarVersion(entrada({ PRO: { onSale: false } }), 1, STAFF)).rejects.toMatchObject({
      statusCode: 409,
      code: 'PLAN_PRICE_BLOCKED_BY_CAMPAIGNS',
      details: { motivo: 'FUERA_DE_VENTA', campaigns: [expect.objectContaining({ id: 'lc_pos22', motivo: 'FUERA_DE_VENTA' })] },
    })
    // Una campaña de Premium no frena sacar Pro de venta.
    base.tablas.launchCampaign.clear()
    campanaActiva('PREMIUM', 'lc_premium')
    await expect(publicarVersion(entrada({ PRO: { onSale: false } }), 1, STAFF)).resolves.toMatchObject({ number: 2 })
  })

  it('una promoción que el mensual nuevo rompería → 409 HYBRID_LIST_BREAKS_PROMOTIONS sin crear nada', async () => {
    const rota = { campaignId: 'promo1', campaignName: 'Promo', price: 999, renewalPrice: null, listPrice: 926.84, revision: 1 }
    mockRotas.mockImplementation(async (_tx: unknown, key: string) => (key === 'PLAN:PRO' ? [rota] : []))
    await expect(publicarVersion(entrada({ PRO: PRO_MENSUAL_NUEVO }), 1, STAFF)).rejects.toMatchObject({
      statusCode: 409,
      code: 'HYBRID_LIST_BREAKS_PROMOTIONS',
      details: [rota],
    })
    expect(base.tablas.planOfferVersion.size).toBe(1)
    expect(llamadasAStripe()).toBe(0)
  })
})

describe('preparar los precios', () => {
  it('🔴 sólo se crean los precios que cambiaron: cambia Pro mensual → un prices.create; los otros tres priceId se copian', async () => {
    const r = await publicarVersion(entrada({ PRO: PRO_MENSUAL_NUEVO }), 1, STAFF)

    expect(stripeCreate).toHaveBeenCalledTimes(1)
    const [params, opciones] = stripeCreate.mock.calls[0]
    expect(params).toEqual({
      product: 'prod_pro',
      lookup_key: `po_${r.versionId}_pro_monthly`,
      currency: 'mxn',
      unit_amount: 92684,
      tax_behavior: 'inclusive',
      recurring: { interval: 'month', interval_count: 1 },
      metadata: { kind: 'PLAN_OFFER_PRICE', planOfferVersionId: r.versionId, tier: 'PRO', interval: 'monthly' },
    })
    expect(opciones).toMatchObject({ idempotencyKey: `plan-offer-price:${r.versionId}:PRO:monthly:0` })
    const v1 = idsDeLaVersion('v1')
    const def = version(r.versionId).definition
    expect(def.PRO.monthly).toEqual({ netCents: 79900, grossCents: 92684, stripePriceId: precios[0].id })
    expect([def.PRO.annual.stripePriceId, def.PREMIUM.monthly.stripePriceId, def.PREMIUM.annual.stripePriceId]).toEqual([
      v1['PRO:annual'],
      v1['PREMIUM:monthly'],
      v1['PREMIUM:annual'],
    ])
    // 🔴 Cada priceId se escribió con jsonb_set sobre su ranura, nunca reescribiendo el JSON entero.
    expect(base.llamadasA('planOfferVersion', 'update')).toHaveLength(0)
    expect(base.historial.filter(h => h.columna === 'definition')).toEqual([
      expect.objectContaining({ ruta: ['PRO', 'monthly', 'stripePriceId'], valor: precios[0].id, aplicada: true }),
    ])
  })

  it('cambiar sólo días de prueba o la tarjeta: cero precios y la lista híbrida reusada', async () => {
    const r = await publicarVersion(entrada({ PRO: { trialDays: 14 }, PREMIUM: { requiresCard: false, trialDays: 14 } }), 1, STAFF)

    expect(r.number).toBe(2)
    expect(llamadasAStripe()).toBe(0)
    expect(mockEnsure).not.toHaveBeenCalled()
    expect(version(r.versionId)).toMatchObject({
      status: 'PUBLISHED',
      hybridPublicationIds: { PRO: 'pub_pro', PREMIUM: 'pub_premium' },
      definition: { PRO: { trialDays: 14 }, PREMIUM: { requiresCard: false, trialDays: 14 } },
    })
    expect(lista('PRO')).toMatchObject({ currentPublicationId: 'pub_pro', pendingPublicationId: null, revision: 3 })
    expect(lista('PREMIUM')).toMatchObject({ currentPublicationId: 'pub_premium', pendingPublicationId: null, revision: 3 })
    expect(base.tablas.hybridOfferPublication.size).toBe(2)
  })

  it('la versión nace con preparacion.intentos en 0 para las cuatro ranuras y hybridPublicationIds { PRO: null, PREMIUM: null }', async () => {
    const atorada = await publicacionAtorada()

    const [creada] = base.llamadasA('planOfferVersion', 'create')
    expect(creada.args.data).toMatchObject({
      status: 'PREPARING',
      basedOnVersionId: 'cv1',
      createdById: STAFF,
      preparacion: { intentos: { PRO_monthly: 0, PRO_annual: 0, PREMIUM_monthly: 0, PREMIUM_annual: 0 }, ultimoError: null },
      hybridPublicationIds: { PRO: null, PREMIUM: null },
    })
    expect(creada.args.data.definition.PRO.monthly.stripePriceId).toBeNull()
    expect(puntero()).toMatchObject({ currentVersionId: 'cv1', pendingVersionId: atorada, revision: 2 })
  })

  it('🔴 Stripe falla en Pro mensual: 409 PLAN_OFFER_PREPARING, el puntero sigue en v1 y la pendiente queda; la vigente se sigue vendiendo', async () => {
    fallasDeCrear.push({ statusCode: 500, guardar: true })
    const err = await publicarVersion(entrada({ PRO: PRO_MENSUAL_NUEVO }), 1, STAFF).catch(e => e)
    const atorada = pendienteId()

    expect(err).toMatchObject({
      statusCode: 409,
      code: 'PLAN_OFFER_PREPARING',
      details: { versionId: atorada, etapa: 'PRECIO', ranura: 'PRO:monthly', motivo: 'INCIERTO' },
    })
    expect(err.message.endsWith('Si se repite, descarta esta versión y vuelve a publicarla.')).toBe(true)
    // La causa de Stripe va al log, nunca a la respuesta.
    expect(JSON.stringify(err.details)).not.toContain('stripe 500')
    expect(logger.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        causa: expect.objectContaining({ message: 'stripe 500', type: 'StripeAPIError', requestId: 'req_prueba' }),
      }),
    )
    expect(puntero()).toMatchObject({ currentVersionId: 'cv1', pendingVersionId: atorada, revision: 2 })
    expect(version(atorada)).toMatchObject({
      status: 'PREPARING',
      preparacion: {
        intentos: { PRO_monthly: 0 },
        ultimoError: { etapa: 'PRECIO', ranura: 'PRO:monthly', motivo: 'INCIERTO', at: expect.any(String) },
      },
    })
    expect(new Date(version(atorada).preparacion.ultimoError.at).toISOString()).toBe(version(atorada).preparacion.ultimoError.at)
    const vigente = await ofertaVigente()
    expect(vigente).toMatchObject({ number: 1, versionId: 'cv1' })
    expect(soloV1(vigente.definition).PRO.monthly.stripePriceId).toBe(idsDeLaVersion('v1')['PRO:monthly'])
    expect(lista('PRO')).toMatchObject({ currentPublicationId: 'pub_pro', pendingPublicationId: null })
  })

  it('una segunda publicación mientras hay una PREPARING → 409 PLAN_OFFER_PENDING', async () => {
    const atorada = await publicacionAtorada()

    await expect(publicarVersion(entrada({ PREMIUM: { trialDays: 14 } }), 2, STAFF)).rejects.toMatchObject({
      statusCode: 409,
      code: 'PLAN_OFFER_PENDING',
      details: { pendingVersionId: atorada },
    })
    // Con la revisión de antes de la pendiente, la oferta ya cambió.
    await expect(publicarVersion(entrada({ PREMIUM: { trialDays: 14 } }), 1, STAFF)).rejects.toMatchObject({ code: 'PLAN_OFFER_STALE' })
    expect(base.tablas.planOfferVersion.size).toBe(2)
  })

  it('RECHAZADO guarda intento 1 antes de responder; INCIERTO deja intento 0', async () => {
    fallasDeCrear.push({ statusCode: 400, guardar: true })
    const rechazo = await publicarVersion(entrada({ PRO: PRO_MENSUAL_NUEVO }), 1, STAFF).catch(e => e)
    const atorada = pendienteId()
    expect(rechazo).toMatchObject({ code: 'PLAN_OFFER_PREPARING', details: { motivo: 'RECHAZADO', ranura: 'PRO:monthly' } })
    expect(version(atorada).preparacion.intentos.PRO_monthly).toBe(1)

    // El reintento usa una llave nueva (intento 1) y ya no repite el 400 guardado.
    await expect(reintentarPublicacion(atorada, STAFF)).resolves.toMatchObject({ number: 2, versionId: atorada })
    expect(stripeCreate.mock.calls.map(c => c[1].idempotencyKey)).toEqual([
      `plan-offer-price:${atorada}:PRO:monthly:0`,
      `plan-offer-price:${atorada}:PRO:monthly:1`,
    ])

    // INCIERTO: el contador no se mueve y el reintento repite la misma llave.
    sembrarHoyDeNuevo()
    fallasDeCrear.push({ statusCode: 503, guardar: false })
    await expect(publicarVersion(entrada({ PREMIUM: { monthlyNetCents: 149900 } }), 1, STAFF)).rejects.toMatchObject({
      details: { motivo: 'INCIERTO', ranura: 'PREMIUM:monthly' },
    })
    const otra = pendienteId()
    expect(version(otra).preparacion.intentos.PREMIUM_monthly).toBe(0)
    stripeCreate.mockClear()
    await reintentarPublicacion(otra, STAFF)
    expect(stripeCreate.mock.calls.map(c => c[1].idempotencyKey)).toEqual([`plan-offer-price:${otra}:PREMIUM:monthly:0`])
  })

  it('reintentar una pendiente que trae una función ya retirada de la venta se detiene antes de Stripe, con un aviso claro', async () => {
    const atorada = await publicacionAtorada()
    // Simula la retirada después de crearse la pendiente: su lista de Pro trae un código que ya no es editable.
    const def = base.tablas.planOfferVersion.get(atorada)!.definition as any
    def.PRO.features = [...(def.PRO.features ?? []), 'BANKING_HUB']
    def.PREMIUM.features = [...(def.PREMIUM.features ?? []), 'BANKING_HUB']
    stripeCreate.mockClear()
    stripeList.mockClear()
    await expect(reintentarPublicacion(atorada, STAFF)).rejects.toMatchObject({
      statusCode: 400,
      code: 'PLAN_OFFER_INVALID',
      message:
        'No se puede terminar de publicar: esta versión trae «Centro bancario» en Pro, y esa función ya se retiró de la venta. ' +
        'Descártala; si la versión actual también la trae, pídele a ingeniería que la saque de los planes.',
      details: { issues: [{ path: 'PRO.features' }] },
    })
    expect(llamadasAStripe()).toBe(0)
    expect(pendienteId()).toBe(atorada)
  })

  it('reintentar una pendiente sin la función retirada también se detiene si la vigente todavía la trae', async () => {
    const atorada = await publicacionAtorada()
    const vigenteId = puntero().currentVersionId as string
    const def = base.tablas.planOfferVersion.get(vigenteId)!.definition as any
    def.PRO.features = [...(def.PRO.features ?? []), 'BANKING_HUB']
    def.PREMIUM.features = [...(def.PREMIUM.features ?? []), 'BANKING_HUB']
    stripeCreate.mockClear()
    stripeList.mockClear()
    await expect(reintentarPublicacion(atorada, STAFF)).rejects.toMatchObject({
      statusCode: 400,
      code: 'PLAN_OFFER_INVALID',
      message: expect.stringMatching(/^No se puede publicar: la versión actual de los planes trae «Centro bancario» en Pro,/),
    })
    expect(llamadasAStripe()).toBe(0)
    expect(pendienteId()).toBe(atorada)
  })

  it('🔴 un rechazo del intento 0 que llega después de que otro reintento abrió el 1 no sube el contador a 2', async () => {
    const atorada = await publicacionAtorada()
    // A lee el intento 0 y se detiene antes de que Stripe conteste.
    const detenida = pausa()
    pausasDeCrear.push(detenida.promesa)
    const a = reintentarPublicacion(atorada, STAFF).catch(e => e)
    await vueltas()
    expect(stripeCreate).toHaveBeenCalledTimes(2)

    // B usa el mismo intento 0, Stripe lo rechaza (y guarda el 400 para esa llave) y B abre el 1.
    fallasDeCrear.push({ statusCode: 400, guardar: true })
    await expect(reintentarPublicacion(atorada, STAFF)).rejects.toMatchObject({ details: { motivo: 'RECHAZADO' } })
    expect(version(atorada).preparacion.intentos.PRO_monthly).toBe(1)

    // A vuelve con el mismo 400 (el guardado de su llave): su CAS ve el 1, no el 0, y no lo sube.
    detenida.soltar()
    expect(await a).toMatchObject({ code: 'PLAN_OFFER_PREPARING', details: { motivo: 'RECHAZADO' } })
    expect(version(atorada).preparacion.intentos.PRO_monthly).toBe(1)
    const subidas = base.historial.filter(h => h.columna === 'preparacion' && h.ruta[0] === 'intentos')
    expect(subidas.map(h => h.aplicada)).toEqual([true, false])
  })

  it('🔴 dos reintentos encimados: B guarda mensual y anual mientras A espera a Stripe en el mensual; al volver, A escribe sólo su ranura y el anual de B sigue ahí', async () => {
    const atorada = await publicacionAtorada({ PRO: { monthlyNetCents: 79900, annualNetCents: 799000 } })
    const detenida = pausa()
    pausasDeCrear.push(detenida.promesa)
    const a = reintentarPublicacion(atorada, STAFF)
    await vueltas()

    // B crea los dos precios y se queda en la lista híbrida (Stripe de la lista falla).
    mockEnsure.mockImplementationOnce(async () => {
      throw new Error('Stripe no contestó')
    })
    await expect(reintentarPublicacion(atorada, STAFF)).rejects.toMatchObject({ details: { etapa: 'LISTA' } })
    const [mensual, anual] = precios
    expect(version(atorada).definition.PRO.monthly.stripePriceId).toBe(mensual.id)
    expect(version(atorada).definition.PRO.annual.stripePriceId).toBe(anual.id)

    detenida.soltar()
    await expect(a).resolves.toMatchObject({ number: 2, versionId: atorada })

    // La escritura de A tocó sólo el mensual: en ese momento el anual de B seguía ahí.
    const escriturasDeA = base.historial.filter(h => h.columna === 'definition')
    expect(escriturasDeA.map(h => h.ruta.join('.'))).toEqual([
      'PRO.monthly.stripePriceId',
      'PRO.annual.stripePriceId',
      'PRO.monthly.stripePriceId',
    ])
    expect(escriturasDeA[2].fila!.definition.PRO.annual.stripePriceId).toBe(anual.id)
    // A no volvió a pedir el anual a Stripe y no hay duplicados.
    expect(precios).toHaveLength(2)
    expect(version(atorada)).toMatchObject({ status: 'PUBLISHED', number: 2 })
    expect(version(atorada).definition.PRO.annual.stripePriceId).toBe(anual.id)
  })
})

describe('las listas híbridas y el movimiento', () => {
  it('🔴 una lista ligada sin stripePriceId o sin stripeProductId frena el movimiento con PLAN_OFFER_PREPARING etapa LISTA', async () => {
    for (const falta of ['stripePriceId', 'stripeProductId'] as const) {
      sembrarHoyDeNuevo()
      mockEnsure.mockImplementationOnce(async (publicationId: string) => {
        const pub = base.tablas.hybridOfferPublication.get(publicationId)!
        base.tablas.hybridOfferPublication.set(publicationId, {
          ...pub,
          stripePriceId: 'price_x',
          stripeProductId: 'prod_x',
          [falta]: null,
        })
      })
      const err = await publicarVersion(entrada({ PRO: PRO_MENSUAL_NUEVO }), 1, STAFF).catch(e => e)
      const atorada = pendienteId()

      expect(err).toMatchObject({ statusCode: 409, code: 'PLAN_OFFER_PREPARING', details: { versionId: atorada, etapa: 'LISTA' } })
      const ligada = version(atorada).hybridPublicationIds.PRO
      expect(lista('PRO')).toMatchObject({ currentPublicationId: 'pub_pro', pendingPublicationId: ligada, revision: 4 })
      expect(puntero()).toMatchObject({ currentVersionId: 'cv1', pendingVersionId: atorada })
      expect(version(atorada).status).toBe('PREPARING')
      expect(base.bitacora.map(l => l.action)).not.toContain('HYBRID_LIST_PRICE_SAVED')
      // M2: la negativa del movimiento queda en ultimoError, escrita después de la transacción y sin candados.
      expect(version(atorada).preparacion.ultimoError).toEqual({
        etapa: 'LISTA',
        ranura: null,
        motivo: 'PLAN_OFFER_PREPARING',
        at: expect.any(String),
      })
      expect(ultimaNota()).toMatchObject({ tx: null, candadosTomados: [], aplicada: true })
    }
  })

  it('el movimiento pone número 2, PUBLISHED, la anterior SUPERSEDED y deja bitácora con las dos versiones', async () => {
    const r = await publicarVersion(entrada({ PRO: PRO_MENSUAL_NUEVO, PREMIUM: { monthlyNetCents: 149900 } }), 1, STAFF)

    expect(r).toEqual({ number: 2, versionId: expect.any(String) })
    expect(version(r.versionId)).toMatchObject({ status: 'PUBLISHED', number: 2, publishedById: STAFF, publishedAt: expect.any(Date) })
    expect(version('cv1')).toMatchObject({ status: 'SUPERSEDED', number: 1 })
    expect(puntero()).toMatchObject({ currentVersionId: r.versionId, pendingVersionId: null, revision: 3 })
    const ligadas = version(r.versionId).hybridPublicationIds
    expect(lista('PRO')).toMatchObject({ currentPublicationId: ligadas.PRO, pendingPublicationId: null })
    expect(lista('PREMIUM')).toMatchObject({ currentPublicationId: ligadas.PREMIUM, pendingPublicationId: null })
    expect(base.fila('hybridOfferPublication', ligadas.PRO)!.definition).toEqual(definicionDeLaListaDelPlan('PRO', 926.84))
    expect(base.fila('hybridOfferPublication', ligadas.PREMIUM)!.definition).toEqual(definicionDeLaListaDelPlan('PREMIUM', 1738.84))

    // PREMIUM se finaliza antes que PRO, y la bitácora de la oferta cierra con las dos versiones.
    expect(base.bitacora.map(l => [l.action, l.data?.productKey ?? null])).toEqual([
      ['PLAN_OFFER_PUBLISH_STARTED', null],
      ['HYBRID_LIST_PRICE_SAVED', 'PLAN:PREMIUM'],
      ['HYBRID_LIST_PRICE_SAVED', 'PLAN:PRO'],
      ['PLAN_OFFER_PUBLISHED', null],
    ])
    expect(base.bitacora[3]).toEqual({
      staffId: STAFF,
      action: 'PLAN_OFFER_PUBLISHED',
      entity: 'PlanOfferVersion',
      entityId: r.versionId,
      data: {
        desde: { versionId: 'cv1', number: 1 },
        hasta: { versionId: r.versionId, number: 2 },
        cambios: [
          { plan: 'PRO', campo: 'monthlyNetCents', antes: 99900, despues: 79900 },
          { plan: 'PREMIUM', campo: 'monthlyNetCents', antes: 169900, despues: 149900 },
        ],
      },
    })
    // El movimiento: candado de la oferta y luego los de producto, ordenados; el interruptor, con esa transacción.
    const movimiento = base.candados.filter(c => c.tx === base.candados[base.candados.length - 1].tx).map(c => c.llave)
    expect(movimiento).toEqual(['plan-offer-publish', 'precio:PLAN:PREMIUM', 'precio:PLAN:PRO'])
    const ultima = lecturasDelInterruptor[lecturasDelInterruptor.length - 1]
    expect(ultima).toEqual({ opciones: { sinCache: true, db: 'tx' }, candados: movimiento })
  })

  describe('Codex b23 #8: el tope de versiones que el acceso puede leer', () => {
    const numerar = (number: number) => base.tablas.planOfferVersion.set('cv1', { ...base.tablas.planOfferVersion.get('cv1')!, number })

    it('🔴 con la 1,000 vigente, publicar la 1,001 → 409 PLAN_OFFER_VERSION_LIMIT sin crear la versión ni tocar Stripe', async () => {
      numerar(TOPE_DE_VERSIONES)
      await expect(publicarVersion(entrada({ PRO: PRO_MENSUAL_NUEVO }), 1, STAFF)).rejects.toMatchObject({
        statusCode: 409,
        code: 'PLAN_OFFER_VERSION_LIMIT',
      })
      expect(base.tablas.planOfferVersion.size).toBe(1)
      expect(puntero()).toMatchObject({ currentVersionId: 'cv1', pendingVersionId: null })
      expect(stripeCreate).not.toHaveBeenCalled()
      expect(mockEnsure).not.toHaveBeenCalled()
    })

    it('🔴 el movimiento también lo niega (en la transacción que numera): la pendiente sigue PREPARING y la vigente no cambia', async () => {
      numerar(TOPE_DE_VERSIONES - 1)
      const pendiente = await publicacionAtorada()
      numerar(TOPE_DE_VERSIONES)
      await expect(reintentarPublicacion(pendiente, STAFF)).rejects.toMatchObject({ statusCode: 409, code: 'PLAN_OFFER_VERSION_LIMIT' })
      expect(version(pendiente)).toMatchObject({ status: 'PREPARING', number: null })
      expect(puntero()).toMatchObject({ currentVersionId: 'cv1', pendingVersionId: pendiente })
    })
  })

  it('F2 Task 8: al publicar se olvidan los repartos del acceso, con el puntero ya en la versión nueva', async () => {
    const vistos: string[] = []
    mockOlvidar.mockImplementation(() => vistos.push(puntero().currentVersionId))
    const r = await publicarVersion(entrada({ PRO: PRO_MENSUAL_NUEVO }), 1, STAFF)
    expect(vistos).toEqual([r.versionId])
  })

  it('🔴 el movimiento lee el interruptor con la transacción que tomó plan-offer-publish (no con la caché)', async () => {
    // La caché dice «apagado» desde que empieza a preparar; la fila (lo que lee una transacción) sigue prendida.
    stripeCreate.mockImplementationOnce(async (params: PrecioDeStripe, opciones: { idempotencyKey: string }) => {
      interruptor.cache = false
      const precio = { id: 'price_cache', object: 'price', active: true, ...params }
      precios.push(precio)
      idem.set(opciones.idempotencyKey, { ok: true, value: precio })
      return precio
    })
    await expect(publicarVersion(entrada({ PRO: PRO_MENSUAL_NUEVO }), 1, STAFF)).resolves.toMatchObject({ number: 2 })
    const despuesDePreparar = lecturasDelInterruptor.slice(2)
    expect(despuesDePreparar).toEqual([
      { opciones: { sinCache: true, db: 'tx' }, candados: ['plan-offer-publish', 'precio:PLAN:PREMIUM', 'precio:PLAN:PRO'] },
    ])
  })

  it('🔴 apagar el interruptor a media publicación: el movimiento se niega con PLAN_EDIT_DISABLED y la versión sigue PREPARING', async () => {
    // Se apaga (bajo su candado) mientras se prepara la lista híbrida, ya con el precio guardado.
    mockEnsure.mockImplementationOnce(async (publicationId: string) => {
      await prismaMock.$transaction(async (tx: any) => {
        await tomarCandadoDeLaOferta(tx)
        interruptor.real = false
      })
      base.tablas.hybridOfferPublication.set(publicationId, {
        ...base.tablas.hybridOfferPublication.get(publicationId)!,
        stripePriceId: 'price_h',
        stripeProductId: 'prod_h',
      })
    })
    const err = await publicarVersion(entrada({ PRO: PRO_MENSUAL_NUEVO }), 1, STAFF).catch(e => e)
    const atorada = pendienteId()

    expect(err).toMatchObject({ statusCode: 409, code: 'PLAN_EDIT_DISABLED' })
    expect(version(atorada)).toMatchObject({ status: 'PREPARING', number: null })
    expect(version(atorada).definition.PRO.monthly.stripePriceId).toBe(precios[0].id)
    expect(puntero()).toMatchObject({ currentVersionId: 'cv1', pendingVersionId: atorada })
    expect(lista('PRO')).toMatchObject({ currentPublicationId: 'pub_pro', pendingPublicationId: version(atorada).hybridPublicationIds.PRO })
    expect(base.bitacora.map(l => l.action)).toEqual(['PLAN_OFFER_PUBLISH_STARTED'])
    expect(version(atorada).preparacion.ultimoError).toEqual({
      etapa: 'MOVIMIENTO',
      ranura: null,
      motivo: 'PLAN_EDIT_DISABLED',
      at: expect.any(String),
    })
    expect(ultimaNota()).toMatchObject({ tx: null, candadosTomados: [], aplicada: true })
  })

  it('el movimiento desfasado con la versión todavía PREPARING anota MOVIMIENTO / PLAN_OFFER_STALE en ultimoError', async () => {
    // Algo movió la vigente mientras se preparaba la lista: el movimiento ya no está sobre la base de la versión.
    mockEnsure.mockImplementationOnce(async (publicationId: string) => {
      base.tablas.hybridOfferPublication.set(publicationId, {
        ...base.tablas.hybridOfferPublication.get(publicationId)!,
        stripePriceId: 'price_h',
        stripeProductId: 'prod_h',
      })
      base.tablas.planOfferPointer.set('vigente', { ...puntero(), currentVersionId: 'cv_otra' })
    })
    const err = await publicarVersion(entrada({ PRO: PRO_MENSUAL_NUEVO }), 1, STAFF).catch(e => e)
    const atorada = pendienteId()

    expect(err).toMatchObject({ statusCode: 409, code: 'PLAN_OFFER_STALE' })
    expect(version(atorada).status).toBe('PREPARING')
    expect(version(atorada).preparacion.ultimoError).toEqual({
      etapa: 'MOVIMIENTO',
      ranura: null,
      motivo: 'PLAN_OFFER_STALE',
      at: expect.any(String),
    })
    expect(ultimaNota()).toMatchObject({ tx: null, candadosTomados: [], aplicada: true })
  })

  it('un paso que sale bien después de una falla limpia ultimoError (y la versión publicada no lo arrastra)', async () => {
    const atorada = await publicacionAtorada()
    expect(version(atorada).preparacion.ultimoError).toMatchObject({ etapa: 'PRECIO' })

    // El precio sale bien (limpia) y la lista falla (anota la suya).
    mockEnsure.mockImplementationOnce(async () => {
      throw new Error('Stripe no contestó')
    })
    await expect(reintentarPublicacion(atorada, STAFF)).rejects.toMatchObject({ details: { etapa: 'LISTA' } })
    expect(notasDeUltimoError().map(h => (h.valor as { etapa?: string } | null)?.etapa ?? null)).toEqual(['PRECIO', null, 'LISTA'])

    // El siguiente reintento: la lista sale bien (limpia) y se publica sin el error viejo.
    await expect(reintentarPublicacion(atorada, STAFF)).resolves.toMatchObject({ number: 2, versionId: atorada })
    expect(notasDeUltimoError().map(h => (h.valor as { etapa?: string } | null)?.etapa ?? null)).toEqual(['PRECIO', null, 'LISTA', null])
    expect(version(atorada)).toMatchObject({ status: 'PUBLISHED', preparacion: { ultimoError: null } })
  })
})

describe('reintentar y descartar', () => {
  it('el reintento de otra versión que ya no es la pendiente → 409 PLAN_OFFER_STALE', async () => {
    await publicacionAtorada()
    base.sembrar('planOfferVersion', { id: 'cv_vieja', status: 'DISCARDED', definition: versionUno() })
    stripeList.mockClear()
    stripeCreate.mockClear()

    await expect(reintentarPublicacion('cv_otra', STAFF)).rejects.toMatchObject({ statusCode: 409, code: 'PLAN_OFFER_STALE' })
    await expect(reintentarPublicacion('cv_vieja', STAFF)).rejects.toMatchObject({ statusCode: 409, code: 'PLAN_OFFER_STALE' })
    // M1: la versión que ya está en venta no es «otra»: reintentarla responde con ella, sin tocar nada.
    await expect(reintentarPublicacion('cv1', STAFF)).resolves.toEqual({ number: 1, versionId: 'cv1' })
    expect(llamadasAStripe()).toBe(0)
  })

  it('🔴 doble clic: dos reintentos encimados de la misma versión terminan los dos con la misma versión publicada y una sola bitácora', async () => {
    const atorada = await publicacionAtorada()
    // A se detiene en Stripe; B termina y publica.
    const detenida = pausa()
    pausasDeCrear.push(detenida.promesa)
    const a = reintentarPublicacion(atorada, STAFF)
    await vueltas()
    const b = await reintentarPublicacion(atorada, STAFF)
    expect(b).toEqual({ number: 2, versionId: atorada })

    // A vuelve: su escritura ya no aplica (la versión está PUBLISHED) y su STALE es el éxito de B.
    detenida.soltar()
    await expect(a).resolves.toEqual({ number: 2, versionId: atorada })
    const escrituras = base.historial.filter(h => h.columna === 'definition')
    expect(escrituras.map(h => h.aplicada)).toEqual([true, false])
    // Un tercer clic, después: la revisión corta ya ve la versión publicada.
    stripeList.mockClear()
    stripeCreate.mockClear()
    await expect(reintentarPublicacion(atorada, STAFF)).resolves.toEqual({ number: 2, versionId: atorada })
    expect(llamadasAStripe()).toBe(0)
    expect(base.bitacora.filter(l => l.action === 'PLAN_OFFER_PUBLISHED')).toHaveLength(1)
    expect(precios).toHaveLength(1)
  })

  it('M4: descartar una versión que renombró la lista y publicar una que reusa la vigente devuelve el nombre de la lista', async () => {
    mockEnsure.mockImplementationOnce(async () => {
      throw new Error('Stripe no contestó')
    })
    await expect(publicarVersion(entrada({ PRO: { displayName: 'Pro Plus' } }), 1, STAFF)).rejects.toMatchObject({
      details: { etapa: 'LISTA' },
    })
    expect(lista('PRO').name).toBe('Plan Pro Plus')
    await descartarPublicacion(pendienteId(), STAFF)
    // Soltar sólo limpia la pendiente: el nombre del descarte se queda.
    expect(lista('PRO')).toMatchObject({ name: 'Plan Pro Plus', pendingPublicationId: null, revision: 5 })

    const r = await publicarVersion(entrada({ PRO: { trialDays: 14 } }), 3, STAFF)
    expect(r.number).toBe(2)
    expect(version(r.versionId).hybridPublicationIds.PRO).toBe('pub_pro')
    expect(lista('PRO')).toMatchObject({ name: 'Plan Pro', currentPublicationId: 'pub_pro', pendingPublicationId: null, revision: 6 })
    expect(lista('PRO').name).toBe(base.fila('hybridOfferPublication', 'pub_pro')!.name)
  })

  it('🔴 un reintento con el interruptor ya apagado → 409 PLAN_EDIT_DISABLED con cero llamadas a Stripe (ni prices.list, ni prices.create, ni ensureHybridPublicationPrices) y la versión, sus ranuras y sus listas sin cambio', async () => {
    // Se queda después de ligar las listas: falló la preparación de Stripe de PLAN:PRO.
    mockEnsure.mockImplementationOnce(async () => {
      throw new Error('Stripe no contestó')
    })
    await expect(publicarVersion(entrada({ PRO: PRO_MENSUAL_NUEVO }), 1, STAFF)).rejects.toMatchObject({ details: { etapa: 'LISTA' } })
    const atorada = pendienteId()
    const antes = { version: version(atorada), listas: [lista('PRO'), lista('PREMIUM')], pubs: base.tablas.hybridOfferPublication.size }
    expect(antes.listas[0].pendingPublicationId).toBe(antes.version.hybridPublicationIds.PRO)
    stripeList.mockClear()
    stripeCreate.mockClear()
    mockEnsure.mockClear()

    interruptor.real = false
    await expect(reintentarPublicacion(atorada, STAFF)).rejects.toMatchObject({ statusCode: 409, code: 'PLAN_EDIT_DISABLED' })
    expect(llamadasAStripe()).toBe(0)
    expect(mockEnsure).not.toHaveBeenCalled()
    expect(version(atorada)).toEqual(antes.version)
    expect([lista('PRO'), lista('PREMIUM')]).toEqual(antes.listas)
    expect(base.tablas.hybridOfferPublication.size).toBe(antes.pubs)
  })

  it('🔴 descartar deja la vigente y suelta la lista híbrida pendiente de esa versión; no llama a Stripe', async () => {
    mockEnsure.mockImplementationOnce(async () => {
      throw new Error('Stripe no contestó')
    })
    await expect(publicarVersion(entrada({ PRO: PRO_MENSUAL_NUEVO }), 1, STAFF)).rejects.toMatchObject({ details: { etapa: 'LISTA' } })
    const atorada = pendienteId()
    const ligadas = version(atorada).hybridPublicationIds
    expect(ligadas.PREMIUM).toBe('pub_premium')
    expect(lista('PRO').pendingPublicationId).toBe(ligadas.PRO)
    stripeList.mockClear()
    stripeCreate.mockClear()
    mockEnsure.mockClear()
    const candadosAntes = base.candados.length

    const estado = await descartarPublicacion(atorada, STAFF)

    expect(llamadasAStripe()).toBe(0)
    expect(mockEnsure).not.toHaveBeenCalled()
    expect(version(atorada)).toMatchObject({ status: 'DISCARDED', number: null, discardedById: STAFF, discardedAt: expect.any(Date) })
    expect(puntero()).toMatchObject({ currentVersionId: 'cv1', pendingVersionId: null, revision: 3 })
    expect(lista('PRO')).toMatchObject({ currentPublicationId: 'pub_pro', pendingPublicationId: null, revision: 5 })
    expect(lista('PREMIUM')).toMatchObject({ currentPublicationId: 'pub_premium', pendingPublicationId: null, revision: 3 })
    expect(version('cv1')).toMatchObject({ status: 'PUBLISHED', number: 1 })
    expect(base.candados.slice(candadosAntes).map(c => c.llave)).toEqual(['plan-offer-publish', 'precio:PLAN:PREMIUM', 'precio:PLAN:PRO'])
    expect(base.bitacora[base.bitacora.length - 1]).toEqual({
      staffId: STAFF,
      action: 'PLAN_OFFER_DISCARDED',
      entity: 'PlanOfferVersion',
      entityId: atorada,
      data: { versionId: atorada, hybridPublicationIds: ligadas },
    })
    expect(estado).toMatchObject({ revision: 3, pendiente: null, vigente: { number: 1, versionId: 'cv1' } })
    // Descartar otra vez: ya no es la pendiente.
    await expect(descartarPublicacion(atorada, STAFF)).rejects.toMatchObject({ code: 'PLAN_OFFER_STALE' })
  })

  it('M7: si el estado no se puede leer después de descartar, el descarte responde con un estado mínimo (no un error)', async () => {
    const atorada = await publicacionAtorada()
    // La vigente guardada está rota: `estadoDeLaOferta` respondería 503.
    base.tablas.planOfferVersion.set('cv1', { ...version('cv1'), definition: { schemaVersion: 1 } })

    await expect(descartarPublicacion(atorada, STAFF)).resolves.toEqual({ revision: 3, pendiente: null, parcial: true })
    expect(version(atorada)).toMatchObject({ status: 'DISCARDED' })
    expect(puntero()).toMatchObject({ pendingVersionId: null, revision: 3 })
    expect(logger.warn).toHaveBeenCalledWith(
      '[PlanOffer] se descartó la versión, pero no se pudo leer el estado de la oferta',
      expect.objectContaining({ versionId: atorada }),
    )
  })

  it('🔴 una preparación que corría cuando se descartó no escribe su priceId (CAS PREPARING) ni mueve nada', async () => {
    const detenida = pausa()
    pausasDeCrear.push(detenida.promesa)
    const publicacion = publicarVersion(entrada({ PRO: PRO_MENSUAL_NUEVO }), 1, STAFF).catch(e => e)
    await vueltas()
    const atorada = pendienteId()
    expect(stripeCreate).toHaveBeenCalledTimes(1)

    await descartarPublicacion(atorada, STAFF)
    detenida.soltar()

    expect(await publicacion).toMatchObject({ statusCode: 409, code: 'PLAN_OFFER_STALE' })
    expect(version(atorada)).toMatchObject({ status: 'DISCARDED' })
    expect(version(atorada).definition.PRO.monthly.stripePriceId).toBeNull()
    expect(base.historial.filter(h => h.columna === 'definition')).toEqual([expect.objectContaining({ aplicada: false })])
    expect(puntero()).toMatchObject({ currentVersionId: 'cv1', pendingVersionId: null })
    expect(lista('PRO')).toMatchObject({ currentPublicationId: 'pub_pro', pendingPublicationId: null, revision: 3 })
    expect(base.tablas.hybridOfferPublication.size).toBe(2)
    expect(mockEnsure).not.toHaveBeenCalled()
  })
})

describe('el nombre en Stripe (Task 8)', () => {
  it('publicar con nombre nuevo llama a planOfferRenameJob.runNow() al terminar; si rechaza, igual responde la versión publicada', async () => {
    const alLlamar: Array<{ vigente: unknown; candados: boolean }> = []
    mockRunNow.mockImplementation(async () => {
      alLlamar.push({ vigente: puntero().currentVersionId, candados: base.candadoTomado('plan-offer-publish') })
      throw new Error('Stripe no contesta')
    })

    const r = await publicarVersion(entrada({ PRO: { displayName: 'Pro Plus' } }), 1, STAFF)
    await vueltas()

    expect(r).toEqual({ number: 2, versionId: expect.any(String) })
    expect(version(r.versionId).definition.PRO.stripeProductName).toBe('Plan Avoqado Pro Plus')
    expect(mockRunNow).toHaveBeenCalledTimes(1)
    // Después del movimiento (la vigente ya es la nueva) y con plan-offer-publish suelto.
    expect(alLlamar).toEqual([{ vigente: r.versionId, candados: false }])
    expect(logger.warn).toHaveBeenCalledWith('[PlanOffer] el renombre inmediato en Stripe falló; el job lo reintenta', {
      versionId: r.versionId,
      error: 'Stripe no contesta',
    })
  })

  it('M2: el reintento que encuentra la versión ya publicada (yaPublicada) también pide el renombre, sin esperarlo; si rechaza, igual responde el éxito', async () => {
    const atorada = await publicacionAtorada({ PRO: { displayName: 'Pro Plus', ...PRO_MENSUAL_NUEVO } })
    await expect(reintentarPublicacion(atorada, STAFF)).resolves.toEqual({ number: 2, versionId: atorada })
    await vueltas()
    expect(mockRunNow).toHaveBeenCalledTimes(1)

    // Otro clic después (su respuesta se perdió, o un doble clic): la versión ya es la vigente y se responde como éxito.
    const alLlamar: boolean[] = []
    mockRunNow.mockImplementation(async () => {
      alLlamar.push(base.candadoTomado('plan-offer-publish'))
      throw new Error('Stripe no contesta')
    })
    await expect(reintentarPublicacion(atorada, STAFF)).resolves.toEqual({ number: 2, versionId: atorada })
    await vueltas()
    expect(mockRunNow).toHaveBeenCalledTimes(2)
    expect(alLlamar).toEqual([false])
    expect(logger.warn).toHaveBeenCalledWith('[PlanOffer] el renombre inmediato en Stripe falló; el job lo reintenta', {
      versionId: atorada,
      error: 'Stripe no contesta',
    })
    expect(base.bitacora.filter(l => l.action === 'PLAN_OFFER_PUBLISHED')).toHaveLength(1)
  })

  it('una publicación que no llega al movimiento no llama al renombre', async () => {
    await publicacionAtorada({ PRO: { displayName: 'Pro Plus', ...PRO_MENSUAL_NUEVO } })
    await vueltas()
    expect(mockRunNow).not.toHaveBeenCalled()
  })
})

describe('estadoDeLaOferta', () => {
  it('trae la vigente con su entrada, la pendiente con su preparación, el interruptor, nombresEnStripe tal cual y destinatarios vacíos', async () => {
    base.tablas.planOfferPointer.set('vigente', { ...puntero(), nombresEnStripe: { PRO: 'pendiente' } })
    const atorada = await publicacionAtorada()

    const estado = await estadoDeLaOferta()
    expect(estado).toEqual({
      revision: 2,
      vigente: {
        number: 1,
        versionId: 'cv1',
        definition: versionUno(),
        entrada: entrada(),
        reparto: repartoDeDefinicion(versionUno()),
        publishedAt: new Date('2026-11-25T12:00:00Z'),
        publishedById: 'staff_semilla',
      },
      pendiente: {
        versionId: atorada,
        definition: expect.objectContaining({
          PRO: expect.objectContaining({ monthly: { netCents: 79900, grossCents: 92684, stripePriceId: null } }),
        }),
        reparto: expect.objectContaining({ FREE: expect.any(Array), PRO: expect.any(Array), PREMIUM: expect.any(Array) }),
        creadaAt: expect.any(Date),
        preparacion: expect.objectContaining({ ultimoError: expect.objectContaining({ etapa: 'PRECIO' }) }),
      },
      interruptor: { prendido: true, desde: null, actualizadoPor: null, faltan: [] },
      nombresEnStripe: { PRO: 'pendiente' },
      destinatarios: [],
      funcionesEditables: expect.any(Array),
      funcionesEditablesListas: true,
      planesLibresListos: true,
    })
    // Codex código r1 #7: con la v1 (o sin versión del editor) la respuesta es la de siempre: sin los campos de planes libres
    // (ni `undefined`, ni `{}`). Con una v2 vigente sí van (la prueba de A6, arriba).
    expect(estado.vigente).not.toHaveProperty('entradaV2')
    expect(estado.vigente).not.toHaveProperty('ligasDeOcultos')
    expect(estado.vigente).not.toHaveProperty('ligasDelAlta')
  })

  it('funcionesEditablesListas copia la constante: false mientras no se prende, true cuando se prende', async () => {
    try {
      mockFuncionesListas.FUNCIONES_EDITABLES_LISTAS = false
      expect((await estadoDeLaOferta()).funcionesEditablesListas).toBe(false)
      mockFuncionesListas.FUNCIONES_EDITABLES_LISTAS = true
      expect((await estadoDeLaOferta()).funcionesEditablesListas).toBe(true)
    } finally {
      mockFuncionesListas.FUNCIONES_EDITABLES_LISTAS = true
    }
  })

  it('F2 Task 13: funcionesEditables trae cada editable con nombre, categoría, si le cuesta a Avoqado, precio suelto y dependencias', async () => {
    base.sembrar('hybridCampaign', {
      id: 'list_reservas',
      purpose: 'LIST',
      listProductKey: 'FEATURE:RESERVATIONS',
      status: 'ACTIVE',
      currentPublicationId: 'pub_reservas',
    })
    base.sembrar('hybridCampaign', {
      id: 'list_lealtad',
      purpose: 'LIST',
      listProductKey: 'FEATURE:LOYALTY_PROGRAM',
      status: 'PAUSED',
      currentPublicationId: 'pub_lealtad',
    })
    const { funcionesEditables } = await estadoDeLaOferta()
    expect(funcionesEditables.map(f => f.code)).toEqual([...CODIGOS_EDITABLES])
    const de = (code: string) => funcionesEditables.find(f => f.code === code)!
    expect(de('RESERVATIONS')).toMatchObject({ precioSuelto: true, leCuestaAAvoqado: false, dependeDe: [] })
    // Pausada no está en venta.
    expect(de('LOYALTY_PROGRAM').precioSuelto).toBe(false)
    expect(de('AGGREGATOR_PASSES').dependeDe).toEqual(['RESERVATIONS'])
    // La lista explícita y la categoría `ai`.
    for (const code of CUESTAN_A_AVOQADO) expect(de(code).leCuestaAAvoqado).toBe(true)
    for (const f of funcionesEditables.filter(x => x.category === 'ai')) expect(f.leCuestaAAvoqado).toBe(true)
    expect(de('CFDI')).toMatchObject({ name: expect.any(String), category: expect.any(String) })
  })

  it('M7: la pendiente se lee en la misma consulta del puntero; una que ya no está PREPARING sale como null', async () => {
    const atorada = await publicacionAtorada()
    const antes = base.llamadasA('planOfferVersion', 'findUnique').length
    expect((await estadoDeLaOferta()).pendiente).toMatchObject({ versionId: atorada })
    // Ninguna lectura aparte de la versión pendiente.
    expect(base.llamadasA('planOfferVersion', 'findUnique')).toHaveLength(antes)

    // El puntero todavía la nombra, pero ya se descartó (la carrera que antes devolvía una descartada).
    base.tablas.planOfferVersion.set(atorada, { ...version(atorada), status: 'DISCARDED' })
    expect((await estadoDeLaOferta()).pendiente).toBeNull()
  })

  it('Task 9: trae los destinatarios de los avisos internos guardados en PlatformSettings', async () => {
    prismaMock.platformSettings.findUnique.mockResolvedValueOnce({ avisosDelAltaCorreos: ['ops@example.com', 'ventas@example.com'] })
    await expect(estadoDeLaOferta()).resolves.toMatchObject({ destinatarios: ['ops@example.com', 'ventas@example.com'] })
    expect(prismaMock.platformSettings.findUnique).toHaveBeenCalledWith({
      where: { id: 'default' },
      select: { avisosDelAltaCorreos: true },
    })
  })

  it('reparto: sin listas guardadas es la lista de fábrica y la entrada no lleva features; con listas guardadas son esas listas', async () => {
    const sin = await estadoDeLaOferta()
    expect(sin.vigente.reparto).toEqual(REPARTO_V1)
    expect((sin.vigente.entrada.PRO as { features?: unknown }).features).toBeUndefined()

    const propias = { FREE: ['CHATBOT'], PRO: ['CHATBOT', 'INVENTORY_TRACKING'], PREMIUM: ['CHATBOT', 'INVENTORY_TRACKING', 'CFDI'] }
    const v1 = versionUno()
    const guardada = {
      ...v1,
      FREE: { ...v1.FREE, features: propias.FREE },
      PRO: { ...v1.PRO, features: propias.PRO },
      PREMIUM: { ...v1.PREMIUM, features: propias.PREMIUM },
    } as any
    base.tablas.planOfferVersion.set('cv1', { ...base.tablas.planOfferVersion.get('cv1'), definition: guardada })
    expect((await estadoDeLaOferta()).vigente.reparto).toEqual(propias)
  })

  it('sin versiones: el respaldo con número 1 y revisión 0', async () => {
    base.tablas.planOfferPointer.clear()
    base.tablas.planOfferVersion.clear()
    const estado = await estadoDeLaOferta()
    expect(estado).toMatchObject({
      revision: 0,
      vigente: { number: 1, versionId: null, publishedAt: null },
      pendiente: null,
      nombresEnStripe: null,
    })
    expect(estado.vigente.entrada).toEqual(entrada())
  })
})

describe('estadoDespuesDeConfirmar (Task 9: lo que responden publicar, reintentar y descartar)', () => {
  it('con el estado legible, lo devuelve completo', async () => {
    await expect(estadoDespuesDeConfirmar('se publicó la versión', 'cv1')).resolves.toMatchObject({
      revision: 1,
      vigente: { number: 1, versionId: 'cv1' },
      pendiente: null,
    })
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('no se pudo leer el estado'), expect.anything())
  })

  it('si el estado ya no se puede leer, el mínimo con la revisión del puntero y un aviso en el log (nunca un error)', async () => {
    // La vigente guardada está rota: `estadoDeLaOferta` respondería 503.
    base.tablas.planOfferVersion.set('cv1', { ...version('cv1'), definition: { schemaVersion: 1 } })

    await expect(estadoDespuesDeConfirmar('se publicó la versión', 'cv2')).resolves.toEqual({ revision: 1, pendiente: null, parcial: true })
    expect(logger.warn).toHaveBeenCalledWith(
      '[PlanOffer] se publicó la versión, pero no se pudo leer el estado de la oferta',
      expect.objectContaining({ versionId: 'cv2' }),
    )
  })

  /** La base deja de contestar: toda lectura del puntero fuera de una transacción falla (las de la transacción, no). */
  const laBaseNoContesta = () => {
    prismaMock.planOfferPointer.findUnique = async () => {
      throw new Error('la base no contesta')
    }
  }

  it('M1: si tampoco se puede leer la revisión del puntero, null y dos avisos (nunca un error)', async () => {
    laBaseNoContesta()

    await expect(estadoDespuesDeConfirmar('se publicó la versión', 'cv2')).resolves.toBeNull()
    expect(logger.warn).toHaveBeenCalledWith(
      '[PlanOffer] se publicó la versión, pero no se pudo leer el estado de la oferta',
      expect.objectContaining({ versionId: 'cv2', error: 'la base no contesta' }),
    )
    expect(logger.warn).toHaveBeenCalledWith(
      '[PlanOffer] se publicó la versión; tampoco se pudo leer la revisión de la oferta',
      expect.objectContaining({ versionId: 'cv2', error: 'la base no contesta' }),
    )
  })

  it('M1: descartar ya confirmado con la base caída después responde el parcial con revision -1', async () => {
    const atorada = await publicacionAtorada()
    laBaseNoContesta()

    await expect(descartarPublicacion(atorada, STAFF)).resolves.toEqual({ revision: -1, pendiente: null, parcial: true })
    // El descarte sí quedó (se escribió dentro de su transacción).
    expect(version(atorada)).toMatchObject({ status: 'DISCARDED' })
    expect(base.tablas.planOfferPointer.get('vigente')).toMatchObject({ pendingVersionId: null, revision: 3 })
  })
})

/** Vuelve a la v1 sin pendiente (para una segunda publicación dentro de la misma prueba). */
function sembrarHoyDeNuevo() {
  for (const tabla of Object.values(base.tablas)) tabla.clear()
  sembrarHoy()
}

describe('F2 Task 13: la vista previa de las funciones', () => {
  /** INVENTORY_TRACKING entra a Pro y PROMOTIONS sale de Pro (sólo funciones). */
  const soloFunciones = () =>
    entrada({ PRO: { features: [...REPARTO_V1.PRO.filter(c => c !== 'PROMOTIONS'), 'INVENTORY_TRACKING'] } as any })
  /** RESERVATIONS y GOOGLE_REVIEW_REDIRECT a Gratis (ya están en Pro y Premium). */
  const aGratis = (...codes: string[]) => entrada({ FREE: { displayName: 'Gratis', features: codes } as any })

  it('sin cambios o sólo de precio: ni `funciones` ni `listasQueSeRecompilan`, y no se leen negocios', async () => {
    for (const e of [entrada(), entrada({ PRO: PRO_MENSUAL_NUEVO })]) {
      const vista = await vistaPreviaDeLaOferta(e)
      expect(vista).not.toHaveProperty('funciones')
      expect(vista).not.toHaveProperty('listasQueSeRecompilan')
    }
    // El precio de Pro sí recompila su lista: se sigue anunciando en preciosNuevos, como antes.
    expect((await vistaPreviaDeLaOferta(entrada({ PRO: PRO_MENSUAL_NUEVO }))).preciosNuevos).toEqual(['PRO:monthly'])
    expect(mockImpacto).not.toHaveBeenCalled()
  })

  it('🔴 Codex r1 de las viñetas del alta: una campaña ACTIVE con viñetas propias cuyo plan pierde funciones se avisa y no frena', async () => {
    const campana = (id: string, extra: Record<string, unknown>) =>
      base.sembrar('launchCampaign', {
        id,
        code: id.toUpperCase(),
        name: `Campaña ${id}`,
        status: 'ACTIVE',
        planTier: 'PRO',
        bullets: ['Lealtad, promociones y reservas'],
        createdAt: new Date('2026-11-01T00:00:00Z'),
        ...extra,
      })
    campana('lc_vinetas', {})
    campana('lc_sin_vinetas', { bullets: [] }) // usa las viñetas de Avoqado: el alta ya las recorta
    campana('lc_premium', { planTier: 'PREMIUM' }) // Premium no pierde nada
    campana('lc_terminada', { status: 'ENDED' })

    const vista = await vistaPreviaDeLaOferta(soloFunciones())
    expect(vista.funciones?.campanasConVinetasPropias).toEqual([
      { id: 'lc_vinetas', code: 'LC_VINETAS', name: 'Campaña lc_vinetas', planTier: 'PRO', pierde: ['PROMOTIONS'] },
    ])
    expect(vista.bloqueos.campanas).toEqual([])
    // Lo que sólo ENTRA a un plan no deja viejas sus viñetas: no hay aviso.
    expect((await vistaPreviaDeLaOferta(aGratis('RESERVATIONS'))).funciones).not.toHaveProperty('campanasConVinetasPropias')
  })

  it('🔴 Ruling de 12c: sólo funciones → una lista que se recompila con lo que entra y sale; preciosNuevos igual que antes', async () => {
    const vista = await vistaPreviaDeLaOferta(soloFunciones())
    expect(vista.listasQueSeRecompilan).toEqual([{ plan: 'PRO', motivo: { entran: ['INVENTORY_TRACKING'], salen: ['PROMOTIONS'] } }])
    expect(vista.preciosNuevos).toEqual(['PRO:monthly'])
    // Precio y funciones a la vez: la lista sale con su motivo y el precio del plan sigue en preciosNuevos.
    const ambos = await vistaPreviaDeLaOferta(
      entrada({ PRO: { ...PRO_MENSUAL_NUEVO, features: [...REPARTO_V1.PRO, 'INVENTORY_TRACKING'] } as any }),
    )
    expect(ambos.listasQueSeRecompilan).toEqual([{ plan: 'PRO', motivo: { entran: ['INVENTORY_TRACKING'], salen: [] } }])
    expect(ambos.preciosNuevos).toEqual(['PRO:monthly'])
  })

  it('con funciones que cambian: porPlan, sinPlan, destacadas que se mueven y lo que leyó de los negocios', async () => {
    mockImpacto.mockResolvedValue({
      conservan: [{ plan: 'PRO', code: 'PROMOTIONS', negocios: 12 }],
      pierden: [{ plan: 'PRO', code: 'PROMOTIONS', negocios: 3 }],
      pagadasAparte: [{ code: 'INVENTORY_TRACKING', plan: 'PRO', total: 1, negocios: [{ venueId: 'v1', nombre: 'Un negocio' }] }],
    })
    const vista = await vistaPreviaDeLaOferta(soloFunciones())
    const porPlan = [{ plan: 'PRO', gana: ['INVENTORY_TRACKING'], pierde: ['PROMOTIONS'] }]
    expect(vista.funciones).toMatchObject({
      porPlan,
      conservan: [{ plan: 'PRO', code: 'PROMOTIONS', negocios: 12 }],
      pierden: [{ plan: 'PRO', code: 'PROMOTIONS', negocios: 3 }],
      pagadasAparte: [{ code: 'INVENTORY_TRACKING', plan: 'PRO', total: 1 }],
      sinPlan: [],
    })
    expect(vista.funciones?.destacadasQueSeMueven).toEqual(
      expect.arrayContaining([
        { giro: 'restaurants', code: 'PROMOTIONS', de: 'PRO', a: 'PREMIUM' },
        { giro: 'restaurants', code: 'INVENTORY_TRACKING', de: 'PREMIUM', a: 'PRO' },
      ]),
    )
    expect(vista.funciones).not.toHaveProperty('basicoDejaDeVenderse')
    // Recibe sólo los planes que cambian y el reparto de la entrada.
    expect(mockImpacto).toHaveBeenCalledWith(porPlan, expect.objectContaining({ PRO: expect.arrayContaining(['INVENTORY_TRACKING']) }))
    // Nada se escribió.
    expect(base.llamadas.filter(l => ['create', 'update', 'updateMany'].includes(l.metodo))).toEqual([])
  })

  it('🔴 Ruling de 12a: lo que entra a Gratis y trae el Básico en venta avisa que el Básico ya no se podrá vender a un Gratis', async () => {
    // Sin Básico en venta: no hay aviso.
    expect((await vistaPreviaDeLaOferta(aGratis('RESERVATIONS'))).funciones).not.toHaveProperty('basicoDejaDeVenderse')

    base.sembrar('hybridCampaign', {
      id: 'list_basico',
      purpose: 'LIST',
      listProductKey: 'PLAN:BASICO',
      slug: 'plan-basico',
      status: 'ACTIVE',
      currentPublicationId: 'pub_basico',
    })
    base.sembrar('hybridOfferPublication', {
      id: 'pub_basico',
      campaignId: 'list_basico',
      name: 'Plan Básico',
      definition: {
        schemaVersion: 1,
        kind: 'FEATURES',
        basicPlan: true,
        featureCodes: ['LOYALTY_PROGRAM', 'RESERVATIONS'],
        terms: {
          currency: 'MXN',
          interval: 'MONTHLY',
          price: 499,
          taxIncluded: true,
          promotionCycles: null,
          renewal: { kind: 'SAME_PRICE' },
        },
      },
      includedFeatureCodes: ['LOYALTY_PROGRAM', 'RESERVATIONS'],
    })
    const vista = await vistaPreviaDeLaOferta(aGratis('GOOGLE_REVIEW_REDIRECT', 'RESERVATIONS'))
    expect(vista.funciones?.porPlan).toEqual([{ plan: 'FREE', gana: ['GOOGLE_REVIEW_REDIRECT', 'RESERVATIONS'], pierde: [] }])
    expect(vista.funciones?.basicoDejaDeVenderse).toEqual({ codes: ['RESERVATIONS'] })
    // Lo que entra a Gratis y el Básico no trae: sin aviso.
    expect((await vistaPreviaDeLaOferta(aGratis('GOOGLE_REVIEW_REDIRECT'))).funciones).not.toHaveProperty('basicoDejaDeVenderse')
  })
})

describe('Planes libres A6: publicar una v2 (todo o nada) y la liga de un plan oculto', () => {
  /** Las seis listas de Gratis + BASICO_2 + Pro + Premium (3 pagados × mensual y anual), en el orden de sus candados. */
  const LLAVES = ['PLAN:BASICO_2', 'PLAN:BASICO_2:YEARLY', 'PLAN:PREMIUM', 'PLAN:PREMIUM:YEARLY', 'PLAN:PRO', 'PLAN:PRO:YEARLY']
  const CLAVES = ['BASICO_2', 'BASICO_2:YEARLY', 'PREMIUM', 'PREMIUM:YEARLY', 'PRO', 'PRO:YEARLY']
  const listaDe = (llave: string) => [...base.tablas.hybridCampaign.values()].find(c => c.listProductKey === llave)
  const publicacion = (id: string) => base.fila('hybridOfferPublication', id)!
  const accionesDeLaOferta = () => base.bitacora.map(l => l.action).filter(a => String(a).startsWith('PLAN_OFFER_'))
  const planDeLaVersion = (versionId: string, id: string) => version(versionId).definition.planes.find((p: any) => p.id === id)
  /** Los candados de la ÚLTIMA transacción que tomó `plan-offer-publish`. */
  const candadosDelUltimoMovimiento = () => {
    const tx = [...base.candados].reverse().find(c => c.llave === 'plan-offer-publish')!.tx
    return base.candados.filter(c => c.tx === tx).map(c => c.llave)
  }
  /** Una v2 vigente (la de `definicionV2DePrueba`, o la que se pase) en lugar de la v1. */
  function sembrarV2(definition: unknown = definicionV2DePrueba()) {
    base.sembrar('planOfferVersion', { ...version('cv1'), status: 'SUPERSEDED' })
    base.sembrar('planOfferVersion', {
      id: 'cv2',
      number: 2,
      status: 'PUBLISHED',
      definition,
      hybridPublicationIds: { PRO: 'pub_pro', PREMIUM: 'pub_premium' },
      publishedAt: new Date('2026-12-01T12:00:00Z'),
      publishedById: STAFF,
    })
    base.sembrar('planOfferPointer', { id: 'vigente', currentVersionId: 'cv2', pendingVersionId: null, revision: 2, nombresEnStripe: null })
  }
  /** `prices.create` falla sin respuesta para esa ranura (`po_<v>_<plan>_<periodo>`), y sólo para ésa. */
  function falla(sufijo: string) {
    const crear = stripeCreate.getMockImplementation()!
    stripeCreate.mockImplementation(async (params: PrecioDeStripe, opciones: { idempotencyKey: string }) => {
      if (String(params.lookup_key).endsWith(sufijo)) throw new ErrorDeStripe(undefined)
      return crear(params, opciones)
    })
    return () => stripeCreate.mockImplementation(crear)
  }

  describe('el interruptor de las v2 (PLANES_LIBRES_LISTOS)', () => {
    it('🔴 apagado y sin v2 vigente: la PRIMERA v2 → 409 PLANES_LIBRES_APAGADO, sin versión ni Stripe', async () => {
      mockPlanesLibres.PLANES_LIBRES_LISTOS = false
      await expect(publicarVersion(entradaV2Valida(), 1, STAFF)).rejects.toMatchObject({
        statusCode: 409,
        code: 'PLANES_LIBRES_APAGADO',
      })
      expect(base.llamadasA('planOfferVersion', 'create')).toHaveLength(0)
      expect(llamadasAStripe()).toBe(0)
      expect(puntero()).toMatchObject({ currentVersionId: 'cv1', pendingVersionId: null, revision: 1 })
      // La v1 (cuerpo clásico) sigue igual con el interruptor apagado.
      await expect(publicarVersion(entrada({ PRO: PRO_MENSUAL_NUEVO }), 1, STAFF)).resolves.toMatchObject({ number: 2 })
    })

    it('🔴 apagar con una v2 PREPARING (sin v2 vigente) y reintentar → 409 PLANES_LIBRES_APAGADO; no se mueve nada', async () => {
      fallasDeCrear.push({ statusCode: undefined, guardar: false })
      await expect(publicarVersion(entradaV2Valida(), 1, STAFF)).rejects.toMatchObject({ code: 'PLAN_OFFER_PREPARING' })
      const atorada = pendienteId()
      const antes = { version: version(atorada), puntero: puntero(), listas: base.tablas.hybridCampaign.size }
      mockPlanesLibres.PLANES_LIBRES_LISTOS = false
      stripeList.mockClear()
      stripeCreate.mockClear()

      await expect(reintentarPublicacion(atorada, STAFF)).rejects.toMatchObject({ statusCode: 409, code: 'PLANES_LIBRES_APAGADO' })
      expect(llamadasAStripe()).toBe(0)
      expect(version(atorada)).toEqual(antes.version)
      expect(puntero()).toEqual(antes.puntero)
      expect(base.tablas.hybridCampaign.size).toBe(antes.listas)
      // Descartar sí funciona.
      await descartarPublicacion(atorada, STAFF)
      expect(version(atorada)).toMatchObject({ status: 'DISCARDED' })
    })

    it('🔴 apagar a media preparación de la PRIMERA v2: el movimiento lo relee bajo su candado y se niega; la versión sigue PREPARING', async () => {
      let n = 0
      const ensure = mockEnsure.getMockImplementation()!
      mockEnsure.mockImplementation(async (id: string) => {
        if (++n === 6) mockPlanesLibres.PLANES_LIBRES_LISTOS = false
        return ensure(id)
      })
      await expect(publicarVersion(entradaV2Valida(), 1, STAFF)).rejects.toMatchObject({ statusCode: 409, code: 'PLANES_LIBRES_APAGADO' })
      const atorada = pendienteId()
      expect(version(atorada)).toMatchObject({ status: 'PREPARING', number: null })
      expect(puntero()).toMatchObject({ currentVersionId: 'cv1', pendingVersionId: atorada })
      expect(lista('PRO')).toMatchObject({
        currentPublicationId: 'pub_pro',
        pendingPublicationId: version(atorada).hybridPublicationIds.PRO,
      })
      expect(accionesDeLaOferta()).toEqual(['PLAN_OFFER_PUBLISH_STARTED'])
    })

    it('Planes libres C2: publicar la PRIMERA v2 estrena el registro de depósitos con la transacción que tomó plan-offer-publish', async () => {
      mockEstrenar.mockClear()
      let candadosAlEstrenar: string[] = []
      mockEstrenar.mockImplementation(async (tx: object) => {
        candadosAlEstrenar = mockCandadosDe(tx)
      })
      await expect(publicarVersion(entradaV2Valida(), 1, STAFF)).resolves.toMatchObject({ number: 2 })
      expect(mockEstrenar).toHaveBeenCalledTimes(1)
      expect(mockEstrenar).toHaveBeenCalledWith(expect.anything(), STAFF)
      expect(candadosAlEstrenar).toContain('plan-offer-publish')
    })

    it('Planes libres C2: si el estreno se niega (pedidos SPEI de antes), la v2 no se activa y nada se mueve', async () => {
      mockEstrenar.mockClear()
      mockEstrenar.mockRejectedValueOnce(
        Object.assign(new Error('Hay 1 pedido de terminal por transferencia: el estreno espera su migración'), {
          statusCode: 409,
          code: 'PEDIDOS_SPEI_ANTES_DEL_ESTRENO',
        }),
      )
      await expect(publicarVersion(entradaV2Valida(), 1, STAFF)).rejects.toMatchObject({ code: 'PEDIDOS_SPEI_ANTES_DEL_ESTRENO' })
      expect(puntero()).toMatchObject({ currentVersionId: 'cv1', pendingVersionId: pendienteId() })
      expect(version(pendienteId())).toMatchObject({ status: 'PREPARING', number: null })
    })

    // Planes libres B (founder, 20-dic, «b»: al prender, sólo tarjeta): sin la transferencia, la primera v2 se publica sin estrenar.
    it('B: con la transferencia apagada, la PRIMERA v2 se publica sin estrenar el registro de depósitos', async () => {
      mockPlanesLibres.TRANSFERENCIA_DEL_PLAN_LISTA = false
      mockEstrenar.mockClear()
      mockEstrenar.mockRejectedValue(
        Object.assign(new Error('falta corregir capturas'), { statusCode: 409, code: 'FALTA_CORREGIR_CAPTURAS' }),
      )
      try {
        await expect(publicarVersion(entradaV2Valida(), 1, STAFF)).resolves.toMatchObject({ number: 2 })
        expect(mockEstrenar).not.toHaveBeenCalled()
      } finally {
        mockEstrenar.mockReset()
      }
    })

    it('B (Codex b2-s3 r1 #2): con una v2 vigente publicada sin estreno, al prender la transferencia la siguiente publicación estrena', async () => {
      sembrarV2()
      mockEstrenar.mockReset()
      await expect(publicarVersion(conCampo('BASICO_2', 'estado', 'OCULTO'), 2, STAFF)).resolves.toMatchObject({ number: 3 })
      expect(mockEstrenar).toHaveBeenCalledTimes(1)
      expect(mockEstrenar).toHaveBeenCalledWith(expect.anything(), STAFF)
    })

    it('Planes libres C2 (regresión): publicar una v1 no estrena nada', async () => {
      mockEstrenar.mockClear()
      await expect(publicarVersion(entrada({ PRO: PRO_MENSUAL_NUEVO }), 1, STAFF)).resolves.toMatchObject({ number: 2 })
      expect(mockEstrenar).not.toHaveBeenCalled()
    })

    it('con una v2 YA vigente e interruptor apagado, publicar otra v2 sí activa (retirar u ocultar no se queda sin editor)', async () => {
      sembrarV2()
      mockPlanesLibres.PLANES_LIBRES_LISTOS = false
      await expect(publicarVersion(conCampo('BASICO_2', 'estado', 'OCULTO'), 2, STAFF)).resolves.toMatchObject({ number: 3 })
      expect(puntero()).toMatchObject({ pendingVersionId: null })
      expect(version(puntero().currentVersionId)).toMatchObject({ status: 'PUBLISHED', number: 3 })
      expect(planDeLaVersion(puntero().currentVersionId, 'BASICO_2')).toMatchObject({ estado: 'OCULTO', ligaToken: expect.any(String) })
    })

    it('🔴 una v2 que se vuelve vigente mientras un cuerpo CLÁSICO espera el candado → 409 EDITOR_DESACTUALIZADO bajo el candado, sin escribir', async () => {
      const soltar = pausa()
      // Otra publicación ya tomó plan-offer-publish y está por dejar vigente una v2.
      const otra = prismaMock.$transaction(async (tx: any) => {
        await tomarCandadoDeLaOferta(tx)
        await soltar.promesa
        sembrarV2()
        base.sembrar('planOfferPointer', { ...puntero(), revision: 1 })
      })
      await vueltas()
      const clasica = publicarVersion(entrada({ PRO: PRO_MENSUAL_NUEVO }), 1, STAFF).catch(e => e)
      await vueltas()
      expect(base.llamadasA('planOfferVersion', 'create')).toHaveLength(0)

      soltar.soltar()
      await otra
      expect(await clasica).toMatchObject({
        statusCode: 409,
        code: 'EDITOR_DESACTUALIZADO',
        message: 'La oferta ya tiene planes nuevos. Recarga la página para editarla',
      })
      expect(base.llamadasA('planOfferVersion', 'create')).toHaveLength(0)
      expect(puntero()).toMatchObject({ currentVersionId: 'cv2', pendingVersionId: null })
      expect(llamadasAStripe()).toBe(0)
    })
  })

  it('🔴 prepara las 6 ranuras de FREE+BASICO_2+PRO+PREMIUM y mueve punteros y listas juntos, en UNA transacción', async () => {
    const estado = await publicarVersion(entradaV2Valida(), 1, STAFF)
    const v = puntero().currentVersionId

    expect(estado).toMatchObject({ number: 2 })
    expect(puntero()).toMatchObject({ currentVersionId: v, pendingVersionId: null })
    expect(version(v)).toMatchObject({ status: 'PUBLISHED', number: 2 })
    expect(version('cv1')).toMatchObject({ status: 'SUPERSEDED' })
    // Precios: sólo BASICO_2 es nuevo (Pro y Premium conservan el de la v1). El producto nace con el primero y el anual lo reusa.
    expect(stripeCreate.mock.calls.map(([p]) => p.lookup_key)).toEqual([`po_${v}_basico_2_monthly`, `po_${v}_basico_2_annual`])
    expect(stripeCreate.mock.calls[0][0]).toMatchObject({
      product_data: { name: 'Plan Avoqado Básico', metadata: { kind: 'PLAN_OFFER_PRODUCT', planId: 'BASICO_2' } },
      unit_amount: 57884,
      recurring: { interval: 'month', interval_count: 1 },
    })
    expect(stripeCreate.mock.calls[0][0]).not.toHaveProperty('product')
    expect(stripeCreate.mock.calls[1][0]).toMatchObject({ product: 'prod_n1', unit_amount: 578840, recurring: { interval: 'year' } })
    expect(planDeLaVersion(v, 'BASICO_2')).toMatchObject({ monthly: { stripePriceId: 'price_n1' }, annual: { stripePriceId: 'price_n2' } })
    expect(planDeLaVersion(v, 'PRO')).toMatchObject({
      monthly: { stripePriceId: 'price_v1_pro_m' },
      annual: { stripePriceId: 'price_v1_pro_a' },
    })
    expect(Object.keys(version(v).preparacion.intentos).sort()).toEqual([
      'BASICO_2_annual',
      'BASICO_2_monthly',
      'PREMIUM_annual',
      'PREMIUM_monthly',
      'PRO_annual',
      'PRO_monthly',
    ])
    // Las seis listas, todas en venta con la publicación de ESTA versión, en el mismo movimiento.
    const ids = version(v).hybridPublicationIds
    expect(Object.keys(ids).sort()).toEqual([...CLAVES].sort())
    LLAVES.forEach((llave, i) => {
      expect(listaDe(llave)).toMatchObject({
        currentPublicationId: ids[CLAVES[i]],
        pendingPublicationId: null,
        status: 'ACTIVE',
        listed: true,
      })
    })
    expect(LLAVES.map(l => [listaDe(l)!.code, listaDe(l)!.slug])).toEqual([
      ['L_PLAN_BASICO_2', 'lista-plan-basico-2'],
      ['LA_PLAN_BASICO_2', 'lista-anual-plan-basico-2'],
      ['L_PLAN_PREMIUM', 'lista-plan-premium'],
      ['LA_PLAN_PREMIUM', 'lista-anual-plan-premium'],
      ['L_PLAN_PRO', 'lista-plan-pro'],
      ['LA_PLAN_PRO', 'lista-anual-plan-pro'],
    ])
    expect(candadosDelUltimoMovimiento()).toEqual(['plan-offer-publish', ...LLAVES.map(l => `precio:${l}`)])
    expect(accionesDeLaOferta()).toEqual(['PLAN_OFFER_PUBLISH_STARTED', 'PLAN_OFFER_PUBLISHED'])
  })

  it('🔴 la mensual de Pro por su id nace como publicación NUEVA; la clásica por tier se queda para lo ya aceptado', async () => {
    await publicarVersion(entradaV2Valida(), 1, STAFF)
    const ids = version(puntero().currentVersionId).hybridPublicationIds
    expect(ids.PRO).not.toBe('pub_pro')
    expect(publicacion(ids.PRO).definition).toMatchObject({
      kind: 'PLAN',
      planId: 'PRO',
      usuarios: null,
      terms: { interval: 'MONTHLY', price: 1158.84 },
    })
    expect(publicacion(ids.PRO).definition).not.toHaveProperty('planTier')
    expect(publicacion(ids['PRO:YEARLY']).definition).toMatchObject({ planId: 'PRO', terms: { interval: 'YEARLY', price: 11588.4 } })
    expect(publicacion(ids.BASICO_2).definition).toMatchObject({ planId: 'BASICO_2', usuarios: 3, terms: { price: 578.84 } })
    expect(publicacion('pub_pro').definition).toMatchObject({ planTier: 'PRO' })
  })

  it('🔴 si la ranura 5 (la mensual de Pro) falla, la versión queda PREPARING con lo ya preparado y el puntero no se movió; reintentar termina', async () => {
    const restaurar = falla('_pro_monthly')
    await expect(publicarVersion(conCampo('PRO', 'monthlyNetCents', 79900), 1, STAFF)).rejects.toMatchObject({
      code: 'PLAN_OFFER_PREPARING',
    })
    const atorada = pendienteId()
    expect(version(atorada)).toMatchObject({ status: 'PREPARING', number: null })
    expect(planDeLaVersion(atorada, 'BASICO_2')).toMatchObject({
      monthly: { stripePriceId: 'price_n1' },
      annual: { stripePriceId: 'price_n2' },
    })
    expect(planDeLaVersion(atorada, 'PRO').monthly.stripePriceId).toBeNull()
    expect(version(atorada).preparacion.ultimoError).toMatchObject({ etapa: 'PRECIO', ranura: 'PRO:monthly' })
    expect(puntero()).toMatchObject({ currentVersionId: 'cv1', pendingVersionId: atorada })
    expect(lista('PRO')).toMatchObject({ currentPublicationId: 'pub_pro', pendingPublicationId: null })
    expect(listaDe('PLAN:BASICO_2')).toBeUndefined()

    restaurar()
    await expect(reintentarPublicacion(atorada, STAFF)).resolves.toMatchObject({ number: 2 })
    expect(puntero()).toMatchObject({ currentVersionId: atorada, pendingVersionId: null })
    expect(planDeLaVersion(atorada, 'PRO').monthly.stripePriceId).toEqual(expect.stringMatching(/^price_n/))
    LLAVES.forEach((llave, i) =>
      expect(listaDe(llave)).toMatchObject({
        currentPublicationId: version(atorada).hybridPublicationIds[CLAVES[i]],
        pendingPublicationId: null,
      }),
    )
  })

  it('🔴 si el movimiento falla en la ÚLTIMA lista, no se mueve NINGUNA (ni el puntero): todo o nada', async () => {
    mockRegla.mockImplementation(async (_tx: unknown, key: string) => {
      if (key === 'PLAN:PRO:YEARLY' && base.candadoTomado('plan-offer-publish'))
        throw Object.assign(new Error('rompe una promoción'), { statusCode: 409, code: 'HYBRID_LIST_BREAKS_PROMOTIONS' })
    })
    await expect(publicarVersion(entradaV2Valida(), 1, STAFF)).rejects.toMatchObject({ code: 'HYBRID_LIST_BREAKS_PROMOTIONS' })
    const atorada = pendienteId()
    const ids = version(atorada).hybridPublicationIds
    expect(version(atorada)).toMatchObject({ status: 'PREPARING', number: null })
    expect(puntero()).toMatchObject({ currentVersionId: 'cv1', pendingVersionId: atorada })
    expect(lista('PRO')).toMatchObject({ currentPublicationId: 'pub_pro', pendingPublicationId: ids.PRO })
    expect(listaDe('PLAN:BASICO_2')).toMatchObject({ currentPublicationId: null, pendingPublicationId: ids.BASICO_2 })
    expect(LLAVES.map(l => listaDe(l)!.pendingPublicationId)).toEqual(CLAVES.map(c => ids[c]))
    expect(accionesDeLaOferta()).toEqual(['PLAN_OFFER_PUBLISH_STARTED'])
  })

  it('🔴 descartar una v2 pendiente que ligó las 6 listas (también la anual de BASICO_2) suelta las 6', async () => {
    let n = 0
    const ensure = mockEnsure.getMockImplementation()!
    mockEnsure.mockImplementation(async (id: string) => {
      if (++n === 6) throw new Error('Stripe no contestó')
      return ensure(id)
    })
    await expect(publicarVersion(entradaV2Valida(), 1, STAFF)).rejects.toMatchObject({ details: { etapa: 'LISTA' } })
    const atorada = pendienteId()
    const ligadas = version(atorada).hybridPublicationIds
    expect(listaDe('PLAN:BASICO_2:YEARLY')!.pendingPublicationId).toBe(ligadas['BASICO_2:YEARLY'])
    expect(CLAVES.every(c => typeof ligadas[c] === 'string')).toBe(true)
    const candadosAntes = base.candados.length

    await descartarPublicacion(atorada, STAFF)

    expect(LLAVES.map(l => listaDe(l)!.pendingPublicationId)).toEqual([null, null, null, null, null, null])
    expect(lista('PRO')).toMatchObject({ currentPublicationId: 'pub_pro' })
    expect(base.candados.slice(candadosAntes).map(c => c.llave)).toEqual(['plan-offer-publish', ...LLAVES.map(l => `precio:${l}`)])
    expect(base.bitacora[base.bitacora.length - 1]).toMatchObject({
      action: 'PLAN_OFFER_DISCARDED',
      data: { versionId: atorada, hybridPublicationIds: ligadas },
    })
  })

  it('🔴 un plan OCULTO o RETIRADO sale del catálogo (listed: false) en el mismo movimiento; al volver a la venta regresa', async () => {
    const oculta = conCampo('BASICO_2', 'estado', 'OCULTO')
    oculta.planes = oculta.planes.map(p => (p.id === 'PRO' ? { ...p, estado: 'RETIRADO' as const } : p))
    await publicarVersion(oculta, 1, STAFF)
    expect(LLAVES.map(l => listaDe(l)!.listed)).toEqual([false, false, true, true, false, false])

    const deVuelta = conCampo('BASICO_2', 'estado', 'OCULTO')
    await publicarVersion(deVuelta, 3, STAFF)
    expect(LLAVES.map(l => listaDe(l)!.listed)).toEqual([false, false, true, true, true, true])
  })

  it('un plan OCULTO nuevo recibe su liga; el que ya la tenía la conserva; va en ligasDeOcultos, nunca en entradaV2', async () => {
    await publicarVersion(conCampo('BASICO_2', 'estado', 'OCULTO'), 1, STAFF)
    const liga = planDeLaVersion(puntero().currentVersionId, 'BASICO_2').ligaToken
    expect(liga).toEqual(expect.stringMatching(/^[A-Za-z0-9_-]{22}$/))

    const otra = conCampo('BASICO_2', 'estado', 'OCULTO')
    otra.planes = otra.planes.map(p => (p.id === 'BASICO_2' ? { ...p, usuarios: 5 } : p))
    await publicarVersion(otra, 3, STAFF)
    expect(planDeLaVersion(puntero().currentVersionId, 'BASICO_2')).toMatchObject({ usuarios: 5, ligaToken: liga })

    const estado = await estadoDeLaOferta()
    expect(estado.vigente.ligasDeOcultos).toEqual({ BASICO_2: liga })
    // La dirección completa que se comparte (el default de FRONTEND_URL en pruebas, o el del .env).
    expect(estado.vigente.ligasDelAlta).toEqual({ BASICO_2: `${FRONTEND_URL}/signup?plan=${liga}` })
    expect(JSON.stringify(estado.vigente.entradaV2)).not.toContain('ligaToken')
    // Con una v2 vigente, `entradaV2` siempre viaja (con la v1 no: Codex código r1 #7).
    expect(estado.vigente.entradaV2!.planes.find(p => p.id === 'BASICO_2')).toMatchObject({ estado: 'OCULTO', usuarios: 5 })
  })

  it('una v2 cuyo único cambio es agregar BASICO_2 publica (sin PLAN_OFFER_UNCHANGED); también una que sólo sube el tope de usuarios', async () => {
    const sinBasico = definicionV2DePrueba()
    sinBasico.planes = sinBasico.planes.filter(p => p.id !== 'BASICO_2')
    sembrarV2(sinBasico)
    await expect(publicarVersion(entradaV2Valida(), 2, STAFF)).resolves.toMatchObject({ number: 3 })
    expect(version(puntero().currentVersionId).definition.planes.map((p: any) => p.id)).toEqual(['FREE', 'BASICO_2', 'PRO', 'PREMIUM'])

    await expect(publicarVersion(entradaV2Valida(), 4, STAFF)).rejects.toMatchObject({ statusCode: 400, code: 'PLAN_OFFER_UNCHANGED' })
    await expect(publicarVersion(conCampo('BASICO_2', 'usuarios', 4), 4, STAFF)).resolves.toMatchObject({ number: 4 })
  })

  it('validarEntrada: un error de forma de la v2 sale por el id del plan (planes.<id>.<campo>); con un id inválido, por su índice', async () => {
    const enTexto = conCampo('BASICO_2', 'monthlyNetCents', '49900' as unknown as number)
    await expect(publicarVersion(enTexto, 1, STAFF)).rejects.toMatchObject({
      statusCode: 400,
      code: 'PLAN_OFFER_INVALID',
      details: { issues: [{ path: 'planes.BASICO_2.monthlyNetCents', message: expect.any(String) }] },
    })
    const sinId = conCampo('BASICO_2', 'id', 7 as unknown as string)
    sinId.planes = sinId.planes.map(p => (p.rango === 1 ? { ...p, monthlyNetCents: '1' as unknown as number } : p))
    const err = await publicarVersion(sinId, 1, STAFF).catch(e => e)
    expect(err.details.issues.map((i: { path: string }) => i.path).sort()).toEqual(['planes.1.id', 'planes.1.monthlyNetCents'])
    // Una regla de negocio ya sale por el id.
    // Sin tarjeta, la prueba es de 1 a 90 días: 0 no vale.
    await expect(publicarVersion(conCampo('BASICO_2', 'trialDays', 0), 1, STAFF)).rejects.toMatchObject({
      details: { issues: [{ path: 'planes.BASICO_2.trialDays', message: expect.any(String) }] },
    })
    expect(base.llamadasA('planOfferVersion', 'create')).toHaveLength(0)
  })

  it('P3b: con funciones distintas en un plan nuevo, la vista previa dice qué gana y cuántos lo tienen (y conservan su lista)', async () => {
    sembrarV2()
    mockTitulares.mockResolvedValueOnce(new Map([['BASICO_2', 3]]))
    // De un plan publicado no se quita nada (regla del editor): sólo gana.
    const vista = await vistaPreviaDeLaOferta(conCampo('BASICO_2', 'features', ['ADVANCED_REPORTS', 'LOYALTY_PROGRAM', 'RESERVATIONS']))
    expect(vista.funciones?.planesConTitulares).toEqual([{ plan: 'BASICO_2', gana: ['ADVANCED_REPORTS'], pierde: [], titulares: 3 }])
    expect(mockTitulares).toHaveBeenCalledWith(['BASICO_2'])
    // Gratis, Pro y Premium no cambian: su parte de siempre sale vacía.
    expect(vista.funciones?.porPlan).toEqual([])
    expect(base.llamadasA('planOfferVersion', 'create')).toHaveLength(0)
  })

  it('P3b: sin cambios de funciones en los planes nuevos, ni `planesConTitulares` ni lectura de titulares', async () => {
    sembrarV2()
    const vista = await vistaPreviaDeLaOferta(conCampo('BASICO_2', 'usuarios', 4))
    expect(vista.funciones).toBeUndefined()
    expect(mockTitulares).not.toHaveBeenCalled()
  })

  it('vista previa de una v2: compara todos los planes (agregados y quitados, estado, usuarios, precios) y no escribe', async () => {
    const vista = await vistaPreviaDeLaOferta(entradaV2Valida())
    expect(vista.cambios).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ plan: 'BASICO_2', campo: 'plan', antes: null }),
        { plan: 'PRO', campo: 'rango', antes: 1, despues: 2 },
        { plan: 'PREMIUM', campo: 'rango', antes: 2, despues: 3 },
      ]),
    )
    expect(vista.preciosNuevos).toEqual(expect.arrayContaining(['BASICO_2:monthly', 'BASICO_2:annual']))
    expect(vista.problemas).toEqual([])
    expect(base.llamadasA('planOfferVersion', 'create')).toHaveLength(0)
    expect(llamadasAStripe()).toBe(0)
  })
})
