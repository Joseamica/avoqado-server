import { prismaMock } from '../../../__helpers__/setup'
// Coherencia #7: el interruptor de planes libres (apagado como en develop, salvo donde la prueba lo prende).
let mockListos = false
jest.mock('@/services/billing/planesLibresListos', () => ({
  ...jest.requireActual('@/services/billing/planesLibresListos'),
  get PLANES_LIBRES_LISTOS() {
    return mockListos
  },
}))
import { FEATURE_CATALOG } from '@/config/featureCatalog'
import type { BestOffers } from '@/services/launchCampaigns/hybridBestOffer'
import type { FeatureGridOffer } from '@/services/launchCampaigns/hybridFeatureGrid.service'
const tier = jest.fn()
const granted = jest.fn()
const bestOffers = jest.fn()
let repartosDePrueba: unknown = null
jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  // `tier` simula el plan legacy del negocio (PRO, PREMIUM o null) como una fila PLAN_* activa.
  planDelNegocio: async (...args: unknown[]) => {
    const t = await tier(...args)
    return {
      plan: { legacy: t ? [t] : [], campana: [], pagadas: [] },
      repartos: repartosDePrueba ?? jest.requireActual('@/services/access/repartoDePlanes').REPARTOS_V1,
    }
  },
  getVenueGrantedFeatureCodes: (...args: unknown[]) => granted(...args),
}))
jest.mock('@/services/launchCampaigns/hybridBestOffer', () => ({
  ...jest.requireActual('@/services/launchCampaigns/hybridBestOffer'),
  bestOffersByProduct: (...args: unknown[]) => bestOffers(...args),
}))
// Ola r5 (E, coherencia r3 #6): el precio de la versión de su contrato, el que la compra de plan le cotiza a la titular.
const mockTitular = jest.fn()
const mockEnGracia = jest.fn()
jest.mock('@/services/planesLibres/pagoManual/cotizacion', () => ({
  ofertaDeLaTitular: (_db: unknown, _venueId: string, planId: string) => mockTitular(planId),
  planesConGraciaHibrida: (...a: unknown[]) => mockEnGracia(...a),
}))
const mockEstado = jest.fn()
jest.mock('@/services/planesLibres/planQueManda', () => ({
  ...jest.requireActual('@/services/planesLibres/planQueManda'),
  estadoDelPlan: (...a: unknown[]) => mockEstado(...a),
}))
const mockListas = jest.fn()
jest.mock('@/services/planesLibres/compraDePlan.service', () => ({
  listasDeLaVersion: (_db: unknown, numero: number) => mockListas(numero),
}))
/** La oferta vigente: de ella sale si un plan que ya no se vende está oculto o retirado (H6). */
const mockVigente = jest.fn()
jest.mock('@/services/billing/nombresDeLosPlanes', () => ({
  ...jest.requireActual('@/services/billing/nombresDeLosPlanes'),
  vigenteV2ParaMostrar: () => mockVigente(),
}))
// P1: el estado de una titular de BASICO_2 (su contrato manda).
const titularDe = (planId: string) => ({ manda: { fuente: 'HIBRIDO', planId, contratoId: 'hc_1' }, alFin: null, obligacion: null })
import { getHybridFeatureGrid } from '@/services/launchCampaigns/hybridFeatureGrid.service'
import logger from '@/config/logger'

const now = Date.now()
const orgCreatedAt = new Date(now - 86400000)
const view = (publicationId: string, price: number, overrides: Partial<FeatureGridOffer> = {}): FeatureGridOffer => ({
  publicationId,
  campaignId: `c_${publicationId}`,
  name: `Oferta ${publicationId}`,
  kind: 'FEATURES',
  planTier: null,
  price,
  listPrice: null,
  renewal: 'SAME_PRICE',
  renewalPrice: null,
  promotionCycles: null,
  includedFeatureCodes: [],
  ...overrides,
})
const offers = (best: [string, FeatureGridOffer][], list: [string, FeatureGridOffer][] = []): BestOffers => ({
  best: new Map(best) as BestOffers['best'],
  list: new Map(list) as BestOffers['list'],
})
const entry = (grid: Awaited<ReturnType<typeof getHybridFeatureGrid>>, code: string) =>
  grid.entries.find(e => e.featureCode === code || e.id === code)!

beforeEach(() => {
  process.env.HYBRID_BILLING_ENABLED = 'true'
  prismaMock.venue.findUnique.mockResolvedValue({
    seatCapExempt: false,
    organization: { id: 'org', createdAt: orgCreatedAt, seatCapExempt: false },
  })
  prismaMock.capabilityGrant.findMany.mockResolvedValue([])
  repartosDePrueba = null
  tier.mockReset().mockResolvedValue(null)
  granted.mockReset().mockResolvedValue([])
  bestOffers.mockReset().mockResolvedValue(offers([]))
  mockTitular.mockReset().mockResolvedValue(null)
  mockEstado.mockReset().mockResolvedValue({ manda: { fuente: 'NINGUNO' }, obligacion: null })
  mockListas.mockReset().mockResolvedValue(null)
  // P1: sin contratos con tarjeta terminados (los candidatos de la gracia).
  mockEnGracia.mockReset().mockResolvedValue([])
  mockVigente.mockReset().mockResolvedValue(null)
})
afterEach(() => {
  delete process.env.HYBRID_BILLING_ENABLED
})

describe('feature grid', () => {
  it('Task 11: el minimumTier de un editable sale de la vigente (null si ningún plan lo trae)', async () => {
    const v1 = jest.requireActual('@/services/access/repartoDePlanes').REPARTO_V1
    const sin = (l: readonly string[], ...c: string[]) => l.filter(x => !c.includes(x))
    const v3 = { FREE: ['RESERVATIONS'], PRO: sin(v1.PRO, 'PROMOTIONS', 'DEVICE_MENUS'), PREMIUM: sin(v1.PREMIUM, 'DEVICE_MENUS') }
    repartosDePrueba = { vigente: 3, versiones: [{ numero: 3, publicadaEn: null, reparto: v3 }] }
    const grid = await getHybridFeatureGrid('venue')
    expect(entry(grid, 'RESERVATIONS').minimumTier).toBe('FREE')
    expect(entry(grid, 'PROMOTIONS').minimumTier).toBe('PREMIUM')
    expect(entry(grid, 'DEVICE_MENUS').minimumTier).toBeNull()
    expect(entry(grid, 'CFDI').minimumTier).toBe('PREMIUM')
  })

  it('lists the 46 catalog entries still on sale, in catalog order', async () => {
    const grid = await getHybridFeatureGrid('venue')
    expect(grid.entries.map(e => e.id)).toEqual(FEATURE_CATALOG.map(e => e.id).filter(id => id !== 'BANKING_HUB'))
    expect(grid.entries).toHaveLength(46)
  })

  it('«Centro bancario» (BANKING_HUB) es legacy: no sale en la cuadrícula aunque el plan lo dé (D37, 15-nov)', async () => {
    tier.mockResolvedValue('PREMIUM')
    granted.mockResolvedValue(['BANKING_HUB'])
    bestOffers.mockResolvedValue(offers([['FEATURE:BANKING_HUB', view('pub_bank', 49, { includedFeatureCodes: ['BANKING_HUB'] })]]))
    const grid = await getHybridFeatureGrid('venue')
    expect(grid.entries.find(e => e.featureCode === 'BANKING_HUB' || e.id === 'BANKING_HUB')).toBeUndefined()
    expect(entry(grid, 'AVAILABLE_BALANCE')).toBeDefined()
  })

  it('with sales off shows every function without prices and never reads offers', async () => {
    delete process.env.HYBRID_BILLING_ENABLED
    const grid = await getHybridFeatureGrid('venue')
    expect(grid.purchasesEnabled).toBe(false)
    expect(grid.plans).toEqual({ PRO: null, PREMIUM: null })
    expect(grid.planListOffers).toEqual({ PRO: null, PREMIUM: null })
    expect(grid.entries.every(e => e.offer === null && e.listOffer === null)).toBe(true)
    expect(bestOffers).not.toHaveBeenCalled()
  })

  it('asks for the best offers of this organization once, at one instant', async () => {
    await getHybridFeatureGrid('venue')
    expect(bestOffers).toHaveBeenCalledTimes(1)
    expect(bestOffers).toHaveBeenCalledWith(expect.objectContaining({ id: 'org', createdAt: orgCreatedAt }), expect.any(Date))
  })

  it('attaches the best offer of each product to its function and to its plan tier', async () => {
    bestOffers.mockResolvedValue(
      offers([
        ['FEATURE:RESERVATIONS', view('pub_b', 149)],
        ['PLAN:PRO', view('pub_e', 999, { kind: 'PLAN', planTier: 'PRO' })],
        ['PLAN:PREMIUM', view('pub_f', 1999, { kind: 'PLAN', planTier: 'PREMIUM' })],
      ]),
    )
    const grid = await getHybridFeatureGrid('venue')
    expect(entry(grid, 'RESERVATIONS').offer).toMatchObject({ publicationId: 'pub_b', price: 149, kind: 'FEATURES' })
    expect(entry(grid, 'LOYALTY_PROGRAM').offer).toBeNull()
    expect(entry(grid, 'CFDI').offer).toBeNull()
    expect(grid.plans.PRO).toMatchObject({ publicationId: 'pub_e', price: 999, planTier: 'PRO' })
    expect(grid.plans.PREMIUM).toMatchObject({ publicationId: 'pub_f', price: 1999 })
  })

  it('exposes the list as the alternative of a promotion, its price on the offer, and the plan lists', async () => {
    const promotion = view('pub_promo', 479.2, { listPrice: 599, renewal: 'REPRICE', renewalPrice: 599, promotionCycles: 3 })
    const list = view('pub_list', 599, { listPrice: 599 })
    const proList = view('pub_pro_list', 1158.84, { kind: 'PLAN', planTier: 'PRO', listPrice: 1158.84 })
    bestOffers.mockResolvedValue(
      offers(
        [
          ['FEATURE:CFDI', promotion],
          ['PLAN:PRO', proList],
        ],
        [
          ['FEATURE:CFDI', list],
          ['PLAN:PRO', proList],
        ],
      ),
    )
    const grid = await getHybridFeatureGrid('venue')
    expect(entry(grid, 'CFDI').offer).toEqual(promotion)
    expect(entry(grid, 'CFDI').offer!.listPrice).toBe(599)
    expect(entry(grid, 'CFDI').listOffer).toEqual(list)
    expect(grid.planListOffers).toEqual({ PRO: proList, PREMIUM: null })
    expect(grid.plans.PRO).toEqual(proList)
  })

  it('a list that is already the best offer is not repeated as its own alternative', async () => {
    const list = view('pub_list', 599, { listPrice: 599 })
    bestOffers.mockResolvedValue(offers([['FEATURE:CFDI', list]], [['FEATURE:CFDI', list]]))
    const grid = await getHybridFeatureGrid('venue')
    expect(entry(grid, 'CFDI').offer).toEqual(list)
    expect(entry(grid, 'CFDI').listOffer).toBeNull()
    expect(entry(grid, 'RESERVATIONS').listOffer).toBeNull()
  })

  it('says where each function comes from', async () => {
    tier.mockResolvedValue('PRO')
    granted.mockResolvedValue(['INVENTORY_TRACKING'])
    prismaMock.capabilityGrant.findMany.mockResolvedValue([
      { featureCode: 'CFDI', contract: { id: 'hc_fn', planTier: null, cancelAt: null, paidThrough: new Date(now + 86400000) } },
      { featureCode: 'AUTO_REORDER', contract: { id: 'hc_plan', planTier: 'PREMIUM', cancelAt: null, paidThrough: null } },
    ])
    const grid = await getHybridFeatureGrid('venue')
    expect(entry(grid, 'BASE_POS').access.source).toBe('FREE')
    expect(entry(grid, 'CHATBOT').access.source).toBe('FREE')
    expect(entry(grid, 'LOYALTY_PROGRAM').access.source).toBe('PLAN')
    expect(entry(grid, 'AUTO_REORDER').access).toMatchObject({ source: 'PLAN', contractId: 'hc_plan' })
    expect(entry(grid, 'CFDI').access).toMatchObject({ source: 'CONTRACT', contractId: 'hc_fn' })
    expect(entry(grid, 'INVENTORY_TRACKING').access.source).toBe('STANDALONE')
    expect(entry(grid, 'COMMISSIONS').access.source).toBe('NONE')
    expect(entry(grid, 'ENTERPRISE_API').access.source).toBe('NONE')
  })

  it('a contact-only function is never granted by a plan: quoted unless a contract covers it', async () => {
    tier.mockResolvedValue('PRO')
    const grid = await getHybridFeatureGrid('venue')
    expect(entry(grid, 'WHITE_LABEL_DASHBOARD').access.source).toBe('NONE')
    expect(entry(grid, 'MASTER_CATALOG').access.source).toBe('NONE')

    prismaMock.capabilityGrant.findMany.mockResolvedValue([
      { featureCode: 'WHITE_LABEL_DASHBOARD', contract: { id: 'hc_wl', planTier: 'PREMIUM', cancelAt: null, paidThrough: null } },
    ])
    const covered = await getHybridFeatureGrid('venue')
    expect(entry(covered, 'WHITE_LABEL_DASHBOARD').access).toMatchObject({ source: 'CONTRACT', contractId: 'hc_wl' })
  })

  it('a founder venue has everything', async () => {
    prismaMock.venue.findUnique.mockResolvedValue({
      seatCapExempt: true,
      organization: { id: 'org', createdAt: new Date(now), seatCapExempt: false },
    })
    const grid = await getHybridFeatureGrid('venue')
    expect(grid.entries.every(e => e.access.source === 'GRANDFATHERED')).toBe(true)
  })
})

// Ola r3 #7 (coherencia r2 #8): una función que da un contrato local (prueba, prepago o cortesía) viene del plan, no «comprada aparte».
describe('ola r3 #7: lo que da un plan local', () => {
  const conLocal = () =>
    prismaMock.capabilityGrant.findMany.mockImplementation((async (a: { where?: { localContractId?: unknown } }) =>
      a.where?.localContractId ? [{ featureCode: 'INVENTORY_TRACKING' }] : []) as never)
  afterEach(() => {
    mockListos = false
  })

  it('con el interruptor prendido, la función de una prueba local sale del PLAN', async () => {
    mockListos = true
    granted.mockResolvedValue(['INVENTORY_TRACKING'])
    conLocal()
    const grid = await getHybridFeatureGrid('venue')
    expect(entry(grid, 'INVENTORY_TRACKING').access).toEqual({ source: 'PLAN', contractId: null, paidThrough: null, cancelAt: null })
    expect(prismaMock.capabilityGrant.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ venueId: 'venue', revokedAt: null, localContractId: { not: null } }) }),
    )
  })

  it('REGRESIÓN: apagado, lo de hoy (STANDALONE) y sin leer las concesiones locales', async () => {
    granted.mockResolvedValue(['INVENTORY_TRACKING'])
    conLocal()
    const grid = await getHybridFeatureGrid('venue')
    expect(entry(grid, 'INVENTORY_TRACKING').access.source).toBe('STANDALONE')
    expect(prismaMock.capabilityGrant.findMany).toHaveBeenCalledTimes(1)
  })
})

describe('coherencia #7: la cuadrícula con los planes de la v2', () => {
  it('con `planes` (interruptor prendido y v2): planesDeLaOferta por id de plan; sin él, la llave no viene', async () => {
    const basico = view('pub_basico', 578.84, { kind: 'PLAN' })
    const anual = view('pub_pro_anual', 11588.4, { kind: 'PLAN', planTier: 'PRO' })
    bestOffers.mockResolvedValue({
      ...offers([['PLAN:BASICO_2', basico]]),
      planes: new Map([
        ['PLAN:BASICO_2', basico],
        ['PLAN:PRO:YEARLY', anual],
      ]),
    })
    const grid = await getHybridFeatureGrid('venue')
    expect(grid.planesDeLaOferta).toEqual({ BASICO_2: basico, 'PRO:YEARLY': anual })
    bestOffers.mockResolvedValue(offers([]))
    expect(await getHybridFeatureGrid('venue')).not.toHaveProperty('planesDeLaOferta')
  })

  it('(ola r5, coherencia r3 #6) la titular de su plan en otra versión: junto al precio público, el de su versión (lo que cotiza E2)', async () => {
    const basico = view('pub_basico_v9', 578.84, { kind: 'PLAN' })
    const anual = view('pub_basico_anual_v9', 5788.4, { kind: 'PLAN' })
    const pro = view('pub_pro_v9', 999, { kind: 'PLAN', planTier: 'PRO' })
    bestOffers.mockResolvedValue({
      ...offers([]),
      planes: new Map([
        ['PLAN:BASICO_2', basico],
        ['PLAN:BASICO_2:YEARLY', anual],
        ['PLAN:PRO', pro],
      ]),
    })
    mockEstado.mockResolvedValue(titularDe('BASICO_2'))
    mockTitular.mockImplementation(async (planId: string) => (planId === 'BASICO_2' ? 3 : null))
    mockListas.mockImplementation(async (n: number) =>
      n === 3 ? { BASICO_2: 'pub_basico_v3', 'BASICO_2:YEARLY': 'pub_basico_anual_v3' } : null,
    )
    const precioDe: Record<string, number> = { pub_basico_v3: 499, pub_basico_anual_v3: 4990 }
    // Ola r6 (I): la composición de SU versión (las funciones de su contrato), junto a su precio.
    const funcionesDe: Record<string, string[]> = { pub_basico_v3: ['LOYALTY_PROGRAM'], pub_basico_anual_v3: ['LOYALTY_PROGRAM'] }
    prismaMock.hybridOfferPublication.findFirst.mockImplementation((async (a: { where: { id: string } }) => ({
      includedFeatureCodes: funcionesDe[a.where.id],
      definition: {
        schemaVersion: 1,
        kind: 'PLAN',
        planId: 'BASICO_2',
        usuarios: 3,
        terms: {
          currency: 'MXN',
          interval: 'MONTHLY',
          price: precioDe[a.where.id],
          taxIncluded: true,
          promotionCycles: null,
          renewal: { kind: 'SAME_PRICE' },
        },
      },
    })) as never)
    mockListos = true
    try {
      const grid = await getHybridFeatureGrid('venue')
      expect(grid.planesDeLaOferta).toEqual({
        BASICO_2: {
          ...basico,
          suVersion: {
            ofertaNumero: 3,
            publicationId: 'pub_basico_v3',
            price: 499,
            includedFeatureCodes: ['LOYALTY_PROGRAM'],
            usuarios: 3,
          },
        },
        'BASICO_2:YEARLY': {
          ...anual,
          suVersion: {
            ofertaNumero: 3,
            publicationId: 'pub_basico_anual_v3',
            price: 4990,
            includedFeatureCodes: ['LOYALTY_PROGRAM'],
            usuarios: 3,
          },
        },
        PRO: pro,
      })
      expect(grid).not.toHaveProperty('versionesCompletas')
      // B2-S2 (Codex d3 plan r3 H5): su versión sin la lista anual (o que no se lee) no se calla: `versionesCompletas: false`.
      mockListas.mockImplementation(async (n: number) => (n === 3 ? { BASICO_2: 'pub_basico_v3' } : null))
      const sinAnual = await getHybridFeatureGrid('venue')
      expect(sinAnual.versionesCompletas).toBe(false)
      expect(sinAnual.planesDeLaOferta?.['BASICO_2:YEARLY']).toEqual(anual)
      mockListas.mockResolvedValue(null)
      expect((await getHybridFeatureGrid('venue')).versionesCompletas).toBe(false)
      // Si el estado no se puede leer, el precio público, sin `suVersion` (sólo se muestra), y lo dice.
      mockEstado.mockRejectedValue(new Error('LECTURA_INCOMPLETA'))
      const sinEstado = await getHybridFeatureGrid('venue')
      expect(sinEstado.planesDeLaOferta).toEqual({ BASICO_2: basico, 'BASICO_2:YEARLY': anual, PRO: pro })
      expect(sinEstado.versionesCompletas).toBe(false)
    } finally {
      mockListos = false
    }
  })

  describe('P1: la titular de un plan que ya no se vende (retirado u oculto) ve su versión; nadie más', () => {
    const pro = view('pub_pro_v9', 999, { kind: 'PLAN', planTier: 'PRO' })
    // Su versión (la 3): BASICO_2 a $499 al mes y $4,990 al año, tope de 3 usuarios.
    const filas: Record<string, { price: number; interval: 'MONTHLY' | 'YEARLY' }> = {
      pub_basico_v3: { price: 499, interval: 'MONTHLY' },
      pub_basico_anual_v3: { price: 4990, interval: 'YEARLY' },
    }
    beforeEach(() => {
      // La vigente (9) ya no vende BASICO_2: `planes` sólo trae a Pro.
      bestOffers.mockResolvedValue({ ...offers([]), planes: new Map([['PLAN:PRO', pro]]) })
      mockListas.mockImplementation(async (n: number) =>
        n === 3 ? { BASICO_2: 'pub_basico_v3', 'BASICO_2:YEARLY': 'pub_basico_anual_v3' } : null,
      )
      prismaMock.hybridOfferPublication.findFirst.mockImplementation((async (a: { where: { id: string } }) => ({
        campaignId: `c_${a.where.id}`,
        name: 'Básico',
        includedFeatureCodes: ['LOYALTY_PROGRAM'],
        definition: {
          schemaVersion: 1,
          kind: 'PLAN',
          planId: 'BASICO_2',
          usuarios: 3,
          terms: {
            currency: 'MXN',
            interval: filas[a.where.id].interval,
            price: filas[a.where.id].price,
            taxIncluded: true,
            promotionCycles: null,
            renewal: { kind: 'SAME_PRICE' },
          },
        },
      })) as never)
      mockListos = true
    })
    afterEach(() => {
      mockListos = false
    })

    const suya = (publicationId: string, price: number) => ({
      // H6: su precio es el de la lista de su versión; `listPrice` lo dice, y el panel lo pinta «+ IVA» como los demás.
      ...view(publicationId, price, { kind: 'PLAN', name: 'Básico', includedFeatureCodes: ['LOYALTY_PROGRAM'], listPrice: price }),
      fueraDeVenta: true,
      // B2-S2: su lista también dice su tope (el de su publicación).
      usuarios: 3,
      suVersion: { ofertaNumero: 3, publicationId, price, includedFeatureCodes: ['LOYALTY_PROGRAM'], usuarios: 3 },
    })

    it('la titular: su plan aparece con precio, intervalo (la llave), funciones y tope de su versión, marcado fuera de venta', async () => {
      mockEstado.mockResolvedValue(titularDe('BASICO_2'))
      mockTitular.mockImplementation(async (planId: string) => (planId === 'BASICO_2' ? 3 : null))
      const grid = await getHybridFeatureGrid('venue')
      expect(grid.planesDeLaOferta).toEqual({
        PRO: pro,
        BASICO_2: suya('pub_basico_v3', 499),
        'BASICO_2:YEARLY': suya('pub_basico_anual_v3', 4990),
      })
      // Codex P1 r1 #2: sólo los planes que pueden ser suyos, no el catálogo entero.
      expect(mockTitular).toHaveBeenCalledTimes(1)
    })

    // Ensayo de la prueba final (H6): quien entró con la liga de un plan oculto leía «Ya no se vende» desde el primer día.
    it('🔴 un plan oculto no es un plan retirado: `oculto` sólo en el suyo, y `fueraDeVenta` se queda', async () => {
      mockEstado.mockResolvedValue(titularDe('BASICO_2'))
      mockTitular.mockImplementation(async (planId: string) => (planId === 'BASICO_2' ? 3 : null))
      const definicion = jest.requireActual('@tests/__helpers__/planOfferFixtures').definicionV2DePrueba()
      const basico = definicion.planes.find((p: { id: string }) => p.id === 'BASICO_2')
      mockVigente.mockResolvedValue({ number: 9, definition: definicion })
      basico.estado = 'OCULTO'
      expect((await getHybridFeatureGrid('venue')).planesDeLaOferta).toEqual({
        PRO: pro,
        BASICO_2: { ...suya('pub_basico_v3', 499), oculto: true },
        'BASICO_2:YEARLY': { ...suya('pub_basico_anual_v3', 4990), oculto: true },
      })
      basico.estado = 'RETIRADO'
      expect((await getHybridFeatureGrid('venue')).planesDeLaOferta).toEqual({
        PRO: pro,
        BASICO_2: suya('pub_basico_v3', 499),
        'BASICO_2:YEARLY': suya('pub_basico_anual_v3', 4990),
      })
    })

    it('la titular en su gracia (su contrato con tarjeta ya terminó y su estado no lo nombra) también la ve', async () => {
      mockEnGracia.mockResolvedValue(['BASICO_2'])
      mockTitular.mockImplementation(async (planId: string) => (planId === 'BASICO_2' ? 3 : null))
      expect((await getHybridFeatureGrid('venue')).planesDeLaOferta).toEqual({
        PRO: pro,
        BASICO_2: suya('pub_basico_v3', 499),
        'BASICO_2:YEARLY': suya('pub_basico_anual_v3', 4990),
      })
      // Codex P1 r2: los candidatos de la gracia los filtra la base (sin tope que esconda al plan que sí es suyo).
      expect(mockEnGracia).toHaveBeenCalledWith(expect.anything(), 'venue', expect.any(Date))
    })

    it('(Codex P1 r1 #1) su publicación es la que se vende (sólo cambió el precio anual): igual recibe su versión con su tope', async () => {
      const mismaQueLaSuya = view('pub_basico_v3', 499, { kind: 'PLAN' })
      bestOffers.mockResolvedValue({
        ...offers([]),
        planes: new Map([
          ['PLAN:PRO', pro],
          ['PLAN:BASICO_2', mismaQueLaSuya],
        ]),
      })
      mockEstado.mockResolvedValue(titularDe('BASICO_2'))
      mockTitular.mockImplementation(async (planId: string) => (planId === 'BASICO_2' ? 3 : null))
      mockListas.mockImplementation(async (n: number) => (n === 3 ? { BASICO_2: 'pub_basico_v3' } : null))
      expect((await getHybridFeatureGrid('venue')).planesDeLaOferta).toEqual({
        PRO: pro,
        BASICO_2: {
          ...mismaQueLaSuya,
          suVersion: {
            ofertaNumero: 3,
            publicationId: 'pub_basico_v3',
            price: 499,
            includedFeatureCodes: ['LOYALTY_PROGRAM'],
            usuarios: 3,
          },
        },
      })
    })

    it('otro negocio (no es titular): el plan que ya no se vende no aparece', async () => {
      mockTitular.mockResolvedValue(null)
      expect((await getHybridFeatureGrid('venue')).planesDeLaOferta).toEqual({ PRO: pro })
      expect(mockTitular).not.toHaveBeenCalled()
      expect(prismaMock.hybridOfferPublication.findFirst).not.toHaveBeenCalled()
    })

    it('si no se pueden leer sus contratos: sólo lo que se vende, sin su versión (sólo se muestra)', async () => {
      mockEstado.mockResolvedValue(titularDe('BASICO_2'))
      mockTitular.mockImplementation(async (planId: string) => (planId === 'BASICO_2' ? 3 : null))
      mockEnGracia.mockRejectedValue(new Error('DB'))
      expect((await getHybridFeatureGrid('venue')).planesDeLaOferta).toEqual({ PRO: pro })
    })
  })

  it('(ola r5, coherencia r3 #7) un plan v2 pagado con tarjeta (contrato con `planId`, sin `planTier`) da sus funciones como PLAN', async () => {
    granted.mockResolvedValue(['INVENTORY_TRACKING'])
    prismaMock.capabilityGrant.findMany.mockResolvedValue([
      {
        featureCode: 'INVENTORY_TRACKING',
        contract: { id: 'hc_v2', planTier: null, planId: 'BASICO_2', paidThrough: null, cancelAt: null },
      },
    ] as never)
    mockListos = true
    try {
      expect(entry(await getHybridFeatureGrid('venue'), 'INVENTORY_TRACKING').access).toMatchObject({ source: 'PLAN', contractId: 'hc_v2' })
    } finally {
      mockListos = false
    }
    // Apagado, como develop: un contrato genérico.
    expect(entry(await getHybridFeatureGrid('venue'), 'INVENTORY_TRACKING').access).toMatchObject({
      source: 'CONTRACT',
      contractId: 'hc_v2',
    })
  })
})

describe('bestOffersByProduct', () => {
  const { bestOffersByProduct } = jest.requireActual<typeof import('@/services/launchCampaigns/hybridBestOffer')>(
    '@/services/launchCampaigns/hybridBestOffer',
  )
  const terms = (price: number) => ({
    currency: 'MXN',
    interval: 'MONTHLY',
    price,
    taxIncluded: true,
    promotionCycles: null,
    renewal: { kind: 'SAME_PRICE' },
  })
  /** El texto de la consulta `n` con sus fragmentos anidados (`Prisma.sql` dentro de otro). */
  const textoDeLaConsulta = (n: number) => {
    const [cadenas, ...valores] = (prismaMock.$queryRaw as jest.Mock).mock.calls[n] as [string[], ...unknown[]]
    return [cadenas.join('?'), ...valores.map(v => (v as { sql?: unknown } | null)?.sql ?? '')].join(' ')
  }
  const row = (publicationId: string, productKey: string, definition: Record<string, unknown>) => ({
    campaignId: `c_${publicationId}`,
    publicationId,
    name: `Oferta ${publicationId}`,
    definition: { schemaVersion: 1, ...definition },
    includedFeatureCodes: [],
    productKey,
  })

  it('maps each row to its product, prices every offer against the active list, and skips what no longer parses', async () => {
    ;(logger.warn as jest.Mock).mockClear()
    prismaMock.$queryRaw
      .mockResolvedValueOnce([
        row('pub_promo', 'FEATURE:CFDI', { kind: 'FEATURES', featureCodes: ['CFDI'], terms: terms(479.2) }),
        row('pub_plan', 'PLAN:PRO', { kind: 'PLAN', planTier: 'PRO', terms: terms(999) }),
        row('pub_bad', 'FEATURE:RESERVATIONS', { kind: 'FEATURES', featureCodes: ['RESERVATIONS'], terms: terms(1) }),
      ])
      .mockResolvedValueOnce([row('pub_list', 'FEATURE:CFDI', { kind: 'FEATURES', featureCodes: ['CFDI'], terms: terms(599) })])
    const { best, list } = await bestOffersByProduct({ id: 'org', createdAt: orgCreatedAt }, new Date(now))
    expect(best.get('FEATURE:CFDI')).toMatchObject({ publicationId: 'pub_promo', campaignId: 'c_pub_promo', price: 479.2, listPrice: 599 })
    expect(best.get('PLAN:PRO')).toMatchObject({ kind: 'PLAN', planTier: 'PRO', price: 999, listPrice: null })
    expect(best.has('FEATURE:RESERVATIONS')).toBe(false)
    expect(list.get('FEATURE:CFDI')).toMatchObject({ publicationId: 'pub_list', price: 599, listPrice: 599 })
    expect(logger.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ campaignId: 'c_pub_bad', publicationId: 'pub_bad' }),
    )
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(2)
  })

  // Codex código r2 #1: en el bloque A la compra híbrida no vende planes de la v2 (la cotización los rechaza; los vende E2). Antes (A6)
  // el catálogo ofrecía la lista de Pro por su id como `planTier: PRO` y la de un plan nuevo con `planTier: null`.
  it('🔴 r2 #1: las listas de plan por su id (Pro y uno nuevo) no salen; la de Pro sigue dando el precio de lista de su promoción clásica', async () => {
    const { definicionV2DePrueba, punteroA } = jest.requireActual<typeof import('@tests/__helpers__/planOfferFixtures')>(
      '@tests/__helpers__/planOfferFixtures',
    )
    prismaMock.planOfferPointer.findUnique.mockResolvedValue(punteroA('ver_v4', 4, definicionV2DePrueba()) as never)
    const porId = (publicationId: string, planId: string) =>
      row(publicationId, `PLAN:${planId}`, { kind: 'PLAN', planId, usuarios: null, terms: terms(1158.84) })
    prismaMock.$queryRaw
      .mockReset()
      // La mejor por producto: el SQL ya no trae las listas por su id (sólo la promoción clásica de Pro).
      .mockResolvedValueOnce([row('pub_promo_pro', 'PLAN:PRO', { kind: 'PLAN', planTier: 'PRO', terms: terms(799) })])
      .mockResolvedValueOnce([porId('pub_pro_v2', 'PRO'), porId('pub_basico', 'BASICO_2')])
    const { best, list } = await bestOffersByProduct({ id: 'org', createdAt: orgCreatedAt }, new Date(now))
    expect(best.get('PLAN:PRO')).toMatchObject({ publicationId: 'pub_promo_pro', planTier: 'PRO', price: 799, listPrice: 1158.84 })
    expect(best.has('PLAN:BASICO_2')).toBe(false)
    expect(list.has('PLAN:PRO')).toBe(false)
    expect(list.has('PLAN:BASICO_2')).toBe(false)
    // La consulta de la mejor oferta excluye todo plan por su id antes de elegir por producto (DISTINCT ON).
    expect(textoDeLaConsulta(0)).toContain("p.definition->>'planId' IS NULL")
    expect(textoDeLaConsulta(1)).not.toContain("'planId' IS NULL")
    prismaMock.planOfferPointer.findUnique.mockReset()
  })

  // Coherencia B1 r1 #7: con el interruptor prendido y una v2, la compra de plan (E2) vende los planes de la v2 por su id; el catálogo
  // ofrece exactamente lo que `planDisponibleParaVender` deja pasar (sin liga: lo EN_VENTA), también los planes nuevos y los anuales.
  describe('coherencia #7: con el interruptor prendido, los planes de la v2 por su id', () => {
    const { definicionV2DePrueba, punteroA } = jest.requireActual<typeof import('@tests/__helpers__/planOfferFixtures')>(
      '@tests/__helpers__/planOfferFixtures',
    )
    const porId = (publicationId: string, planId: string, price: number, interval = 'MONTHLY') =>
      row(publicationId, `PLAN:${planId}${interval === 'YEARLY' ? ':YEARLY' : ''}`, {
        kind: 'PLAN',
        planId,
        usuarios: null,
        terms: { ...terms(price), interval },
      })
    /** Los valores que la consulta `n` manda a la base, con los de sus fragmentos anidados. */
    const valoresDeLaConsulta = (n: number) => {
      const [, ...valores] = (prismaMock.$queryRaw as jest.Mock).mock.calls[n] as [string[], ...unknown[]]
      return valores.flatMap(v => ((v as { values?: unknown[] } | null)?.values ?? [v]) as unknown[])
    }
    beforeEach(() => {
      const d = definicionV2DePrueba()
      d.planes[3].estado = 'RETIRADO' // Premium
      prismaMock.planOfferPointer.findUnique.mockResolvedValue(punteroA('ver_v4', 4, d) as never)
      const filasDePlan = [
        porId('pub_pro_v2', 'PRO', 1158.84),
        porId('pub_pro_anual', 'PRO', 11588.4, 'YEARLY'),
        porId('pub_basico', 'BASICO_2', 578.84),
        porId('pub_premium_v2', 'PREMIUM', 1970.84),
      ]
      prismaMock.$queryRaw.mockReset().mockResolvedValueOnce(filasDePlan).mockResolvedValueOnce(filasDePlan)
    })
    afterEach(() => {
      mockListos = false
      prismaMock.planOfferPointer.findUnique.mockReset()
    })

    it('prendido: Pro por su id, su anual y un plan nuevo salen; el retirado no; la consulta pide sus productos', async () => {
      mockListos = true
      const r = await bestOffersByProduct({ id: 'org', createdAt: orgCreatedAt }, new Date(now))
      expect(r.best.get('PLAN:PRO')).toMatchObject({ publicationId: 'pub_pro_v2', planTier: 'PRO', price: 1158.84, listPrice: 1158.84 })
      expect(r.list.get('PLAN:PRO')).toMatchObject({ publicationId: 'pub_pro_v2' })
      expect(r.best.has('PLAN:PREMIUM')).toBe(false)
      expect([...r.planes!.keys()].sort()).toEqual(['PLAN:BASICO_2', 'PLAN:PRO', 'PLAN:PRO:YEARLY'])
      // B2-S2 (Codex d3 plan r2 H5): el tope público, el mismo que da la compra (`topeDelPlanV2`: null = sin tope).
      expect(r.planes!.get('PLAN:BASICO_2')).toMatchObject({ usuarios: null })
      expect(textoDeLaConsulta(0)).not.toContain("'planId' IS NULL")
      const productos = valoresDeLaConsulta(0).find(v => Array.isArray(v)) as string[]
      expect(productos).toEqual(expect.arrayContaining(['PLAN:BASICO_2', 'PLAN:BASICO_2:YEARLY', 'PLAN:PRO:YEARLY']))
      expect(productos).not.toContain('PLAN:PREMIUM:YEARLY')
      expect(productos).not.toContain('PLAN:FREE')
    })

    // Codex D1 plan r1 #9: «Tu plan» enseña `planes`, y la compra de plan cobra la LISTA de la versión (`cotizarPlan`). Antes `planes`
    // salía de la mejor oferta (una promoción clásica más barata de Pro) y de cualquier producto cuyo segundo segmento fuera el id.
    it('🔴 D1 plan r1 #9: `planes` trae sólo productos PLAN:, al precio de su lista, aunque haya una promoción más barata', async () => {
      mockListos = true
      prismaMock.$queryRaw
        .mockReset()
        .mockResolvedValueOnce([
          row('pub_promo_pro', 'PLAN:PRO', { kind: 'PLAN', planTier: 'PRO', terms: terms(799) }),
          porId('pub_basico', 'BASICO_2', 578.84),
          row('pub_choca', 'FEATURE:BASICO_2', { kind: 'FEATURES', featureCodes: ['RESERVATIONS'], terms: terms(99) }),
        ])
        .mockResolvedValueOnce([
          porId('pub_pro_v2', 'PRO', 1158.84),
          porId('pub_basico', 'BASICO_2', 578.84),
          // Codex B2-S1b r1: también en la LISTA, para que la prueba falle si se quita el filtro de `PLAN:`.
          row('pub_choca_lista', 'FEATURE:BASICO_2', { kind: 'FEATURES', featureCodes: ['RESERVATIONS'], terms: terms(99) }),
        ])
      const r = await bestOffersByProduct({ id: 'org', createdAt: orgCreatedAt }, new Date(now))
      expect(r.planes!.get('PLAN:PRO')).toMatchObject({ publicationId: 'pub_pro_v2', price: 1158.84, listPrice: 1158.84 })
      expect([...r.planes!.keys()].sort()).toEqual(['PLAN:BASICO_2', 'PLAN:PRO'])
      // La compra híbrida de siempre no cambia: su mejor oferta de Pro sigue siendo la promoción.
      expect(r.best.get('PLAN:PRO')).toMatchObject({ publicationId: 'pub_promo_pro', price: 799 })
    })

    it('apagado: lo de hoy (sin los planes por su id, sin `planes`, los productos de siempre)', async () => {
      const r = await bestOffersByProduct({ id: 'org', createdAt: orgCreatedAt }, new Date(now))
      expect(r).not.toHaveProperty('planes')
      expect(textoDeLaConsulta(0)).toContain("p.definition->>'planId' IS NULL")
      expect(valoresDeLaConsulta(0).find(v => Array.isArray(v))).not.toContain('PLAN:BASICO_2')
    })
  })

  describe('A7: con una v2 vigente, el catálogo lee el mismo estado de venta que la compra', () => {
    const { definicionV2DePrueba, punteroA } = jest.requireActual<typeof import('@tests/__helpers__/planOfferFixtures')>(
      '@tests/__helpers__/planOfferFixtures',
    )
    const conPro = (estado: 'EN_VENTA' | 'OCULTO' | 'RETIRADO') => {
      const d = definicionV2DePrueba()
      d.planes[2].estado = estado
      if (estado === 'OCULTO') d.planes[2].ligaToken = 'liga_de_prueba_123456'
      prismaMock.planOfferPointer.findUnique.mockResolvedValue(punteroA('ver_v4', 4, d) as never)
    }
    const filas = () => {
      prismaMock.$queryRaw
        .mockReset()
        .mockResolvedValueOnce([
          row('pub_promo_pro', 'PLAN:PRO', { kind: 'PLAN', planTier: 'PRO', terms: terms(799) }),
          row('pub_cfdi', 'FEATURE:CFDI', { kind: 'FEATURES', featureCodes: ['CFDI'], terms: terms(599) }),
        ])
        .mockResolvedValueOnce([
          row('pub_list_pro', 'PLAN:PRO', { kind: 'PLAN', planTier: 'PRO', terms: terms(1158.84) }),
          row('pub_cfdi', 'FEATURE:CFDI', { kind: 'FEATURES', featureCodes: ['CFDI'], terms: terms(599) }),
        ])
    }
    afterEach(() => prismaMock.planOfferPointer.findUnique.mockReset())

    it.each(['OCULTO', 'RETIRADO'] as const)('Pro %s: su promoción y su lista no salen; lo demás, igual', async estado => {
      conPro(estado)
      filas()
      const { best, list } = await bestOffersByProduct({ id: 'org', createdAt: orgCreatedAt }, new Date(now))
      expect(best.has('PLAN:PRO')).toBe(false)
      expect(list.has('PLAN:PRO')).toBe(false)
      expect(best.get('FEATURE:CFDI')).toMatchObject({ publicationId: 'pub_cfdi', price: 599 })
    })

    it('Pro de vuelta EN_VENTA: su promoción vuelve a salir (con el precio de su lista)', async () => {
      conPro('EN_VENTA')
      filas()
      const { best, list } = await bestOffersByProduct({ id: 'org', createdAt: orgCreatedAt }, new Date(now))
      expect(best.get('PLAN:PRO')).toMatchObject({ publicationId: 'pub_promo_pro', price: 799, listPrice: 1158.84 })
      expect(list.get('PLAN:PRO')).toMatchObject({ publicationId: 'pub_list_pro' })
    })

    it('con la v1 (sin puntero o en forma v1) no se filtra nada, aunque su Pro esté fuera de venta', async () => {
      const { definicionDePrueba } = jest.requireActual<typeof import('@tests/__helpers__/planOfferFixtures')>(
        '@tests/__helpers__/planOfferFixtures',
      )
      prismaMock.planOfferPointer.findUnique.mockResolvedValue(
        punteroA('ver_v2', 2, definicionDePrueba({ planes: { PRO: { onSale: false } } })) as never,
      )
      filas()
      const { best } = await bestOffersByProduct({ id: 'org', createdAt: orgCreatedAt }, new Date(now))
      expect(best.get('PLAN:PRO')).toMatchObject({ publicationId: 'pub_promo_pro' })
      // r2 #1: con la v1, la consulta de siempre (no quita los planes por su id).
      expect(textoDeLaConsulta(0)).not.toContain("'planId' IS NULL")
    })
  })
})
