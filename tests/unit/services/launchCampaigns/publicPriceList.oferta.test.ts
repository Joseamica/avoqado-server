/**
 * Planes editables B2, Task 10 (§11 D, b2-r1 #12): la lista de precios de /presentacion/precios con la versión del editor.
 *
 * - Sin versión del editor, todo del tablero de «Precios», como hoy: sin `offerVersion`, y la selección ignora el que llegue.
 * - Con ella, los planes salen de UNA foto reconstruida desde la versión: el precio mensual con IVA de su definición (en pesos), la
 *   composición de las publicaciones de su `hybridPublicationIds`, y un plan fuera de venta no sale ni se recomienda. Las funciones
 *   sueltas siguen saliendo del tablero. La lista dice su `offerVersion` y la selección de una pestaña con otra (o sin ella) → 409
 *   `PRICE_LIST_CHANGED`, que la página ya maneja recargando.
 *
 * La base es `prismaMock`; el tablero de «Precios» se simula en su borde.
 */
jest.mock('@/services/launchCampaigns/hybridListPrice.service', () => ({ listPriceBoard: jest.fn() }))
let mockListos = false
jest.mock('@/services/billing/planesLibresListos', () => ({
  get PLANES_LIBRES_LISTOS() {
    return mockListos
  },
}))
import { prismaMock } from '../../../__helpers__/setup'
import { listPriceBoard } from '@/services/launchCampaigns/hybridListPrice.service'
import {
  getPublicPriceList,
  priceSelection,
  PriceListVersionChangedError,
  type PublicPriceList,
} from '@/services/launchCampaigns/publicPriceList.service'
import { definicionDePrueba, definicionV2DePrueba, idsDeLaVersion, punteroA, versionUno } from '@tests/__helpers__/planOfferFixtures'

const board = listPriceBoard as jest.Mock
const pointer = prismaMock.planOfferPointer.findUnique as jest.Mock
const version = prismaMock.planOfferVersion.findUnique as jest.Mock

// Precios del tablero (pesos, IVA incluido).
const PRICES: Record<string, number> = {
  LOYALTY_PROGRAM: 349,
  RESERVATIONS: 449,
  ADVANCED_REPORTS: 99,
  AGGREGATOR_PASSES: 199,
  TABLE_SERVICE: 99,
  ONLINE_ORDERING: 199,
  CFDI: 229,
  INVENTORY_TRACKING: 399,
}
/** Sueltas suman $1,394.00: con Pro a $1,158.84 en venta, Pro es lo que se recomienda. */
const PRO = ['LOYALTY_PROGRAM', 'RESERVATIONS', 'ADVANCED_REPORTS', 'AGGREGATOR_PASSES', 'TABLE_SERVICE', 'ONLINE_ORDERING']
const PREMIUM = [...PRO, 'CFDI', 'INVENTORY_TRACKING']
const row = (productKey: string, price: number | null, status: 'ACTIVE' | 'PAUSED' | null = 'ACTIVE') => ({
  productKey,
  price,
  status,
  campaignId: 'camp_x',
  revision: 3,
  pendingPrice: null,
  activeGroups: [],
})

/** Las publicaciones que existen: las de las listas del tablero (`pub_*_lista`) y las que cita cada versión. */
let publicaciones: Record<string, string[]> = {}

beforeEach(() => {
  board
    .mockReset()
    .mockResolvedValue([
      ...Object.entries(PRICES).map(([code, price]) => row(`FEATURE:${code}`, price)),
      row('PLAN:PRO', 1158.84),
      row('PLAN:PREMIUM', 1970.84),
    ])
  publicaciones = { pub_pro_lista: PRO, pub_premium_lista: PREMIUM }
  prismaMock.hybridCampaign.findMany.mockReset().mockResolvedValue([
    { listProductKey: 'PLAN:PRO', currentPublicationId: 'pub_pro_lista' },
    { listProductKey: 'PLAN:PREMIUM', currentPublicationId: 'pub_premium_lista' },
  ])
  prismaMock.hybridOfferPublication.findMany
    .mockReset()
    .mockImplementation(async ({ where }: any) =>
      (where.id.in as string[]).flatMap(id => (publicaciones[id] ? [{ id, includedFeatureCodes: publicaciones[id] }] : [])),
    )
  pointer.mockReset().mockResolvedValue(null)
  version.mockReset().mockResolvedValue(null)
})

/** Publica `definition` con ese número y sus dos listas híbridas (`PRO`, `PREMIUM`) con su composición. */
function vigente(number: number, definition: unknown, composicion: { PRO: string[]; PREMIUM: string[] }) {
  const ids = { PRO: `pub_pro_v${number}`, PREMIUM: `pub_premium_v${number}` }
  publicaciones[ids.PRO] = composicion.PRO
  publicaciones[ids.PREMIUM] = composicion.PREMIUM
  pointer.mockResolvedValue(punteroA(`ver_v${number}`, number, definition))
  version.mockImplementation(async ({ where }: any) => (where.id === `ver_v${number}` ? { hybridPublicationIds: ids } : null))
}

const byId = (list: PublicPriceList, id: string) => list.features.find(f => f.id === id)

describe('B2 Task 10 · la lista de precios lee una sola foto de la versión', () => {
  it('sin versión del editor: la lista de hoy (sin offerVersion) y la selección ignora offerVersion', async () => {
    for (const puntero of [null, punteroA('ver_v1', 1, versionUno())]) {
      pointer.mockResolvedValue(puntero)
      const list = await getPublicPriceList()
      expect(list).not.toHaveProperty('offerVersion')
      expect(list.plans).toEqual([
        { tier: 'PRO', name: 'Pro', price: 1158.84 },
        { tier: 'PREMIUM', name: 'Premium', price: 1970.84 },
      ])
      expect(byId(list, 'LOYALTY_PROGRAM')).toMatchObject({ price: 349, includedIn: ['PRO', 'PREMIUM'] })
      // Las listas de los planes se leen del tablero, como hoy; ninguna versión.
      expect(version).not.toHaveBeenCalled()
      const hoy = priceSelection(list, PRO)
      expect(hoy.best.kind).toBe('PRO')
      for (const cualquiera of [undefined, 1, 2.5, Number.NaN]) expect(priceSelection(list, PRO, cualquiera)).toEqual(hoy)
      // Codex b5b-r2 #2: una pestaña que cita una versión del editor (entero ≥ 2) cuando ya no hay ninguna (se dañó, o se apagó)
      // vio otros planes: 409 y recarga, en vez de mandar a ventas una recomendación de una versión que ya no se vende.
      for (const vieja of [2, 7]) expect(() => priceSelection(list, PRO, vieja)).toThrow(PriceListVersionChangedError)
    }
  })

  it('con la v2: offerVersion 2; la selección con 1 o sin offerVersion → 409 PRICE_LIST_CHANGED; con 2, la de siempre', async () => {
    const hoy = priceSelection(await getPublicPriceList(), PRO)
    // La v2 con los precios de hoy y las mismas composiciones: lo que se ve es lo mismo, pero ahora cita su versión.
    vigente(2, definicionDePrueba({ ids: idsDeLaVersion('v2') }), { PRO, PREMIUM })
    const list = await getPublicPriceList()
    expect(list.offerVersion).toBe(2)
    expect(list.plans).toMatchObject([
      { tier: 'PRO', name: 'Pro', price: 1158.84 },
      { tier: 'PREMIUM', name: 'Premium', price: 1970.84 },
    ])
    for (const vieja of [1, undefined, 2.5, 3]) {
      let error: unknown
      try {
        priceSelection(list, PRO, vieja)
      } catch (e) {
        error = e
      }
      expect(error).toBeInstanceOf(PriceListVersionChangedError)
      expect(error).toMatchObject({
        statusCode: 409,
        code: 'PRICE_LIST_CHANGED',
        message: 'Un módulo cambió o ya no está disponible. Recarga la página.',
      })
    }
    expect(priceSelection(list, PRO, 2)).toEqual(hoy)
  })

  it('B4 T1: con la v2 cada plan trae además sus términos (nombre, mensual y anual en centavos, prueba, tarjeta, venta), name y price como hoy', async () => {
    vigente(
      2,
      definicionDePrueba({
        ids: idsDeLaVersion('v2'),
        nombres: { PRO: 'Plus' },
        netos: { 'PRO:monthly': 79900, 'PRO:annual': 850000 },
        planes: { PRO: { trialDays: 14, requiresCard: false } },
      }),
      { PRO, PREMIUM },
    )
    const list = await getPublicPriceList()
    expect(list.plans[0]).toEqual({
      tier: 'PRO',
      name: 'Plus',
      price: 926.84,
      displayName: 'Plus',
      monthly: { netCents: 79900, grossCents: 92684 },
      annual: { netCents: 850000, grossCents: 986000 },
      trialDays: 14,
      requiresCard: false,
      onSale: true,
    })
    expect(JSON.stringify(list)).not.toContain('stripePriceId')
  })

  it('Planes libres: con una v2 publicada lee Pro y Premium por aV2; Pro OCULTO no se ofrece', async () => {
    const d = definicionV2DePrueba()
    d.planes[2].estado = 'OCULTO'
    vigente(4, d, { PRO, PREMIUM })
    const list = await getPublicPriceList()
    expect(list.offerVersion).toBe(4)
    expect(list.plans).toEqual([
      {
        tier: 'PREMIUM',
        name: 'Premium',
        price: 1970.84,
        displayName: 'Premium',
        monthly: { netCents: 169900, grossCents: 197084 },
        annual: { netCents: 1699000, grossCents: 1970840 },
        trialDays: 30,
        requiresCard: true,
        onSale: true,
      },
    ])
  })

  it('Planes libres A8: con una v2 que renombra Pro, el nombre visible (y los de la selección) son los de la versión', async () => {
    const d = definicionV2DePrueba()
    d.planes.find(p => p.id === 'PRO')!.displayName = 'Pro Plus'
    vigente(4, d, { PRO, PREMIUM })
    const list = await getPublicPriceList()
    expect(list.plans.map(p => p.name)).toEqual(['Pro Plus', 'Premium'])
    expect(priceSelection(list, PRO, 4).planNames).toEqual({ PRO: 'Pro Plus', PREMIUM: 'Premium' })
  })

  it('B4 T1: sin versión del editor los planes son EXACTAMENTE los de hoy, sin campos nuevos', async () => {
    const list = await getPublicPriceList()
    expect(list.plans).toStrictEqual([
      { tier: 'PRO', name: 'Pro', price: 1158.84 },
      { tier: 'PREMIUM', name: 'Premium', price: 1970.84 },
    ])
  })

  it('🔴 b2-r1 #12: con la v3 vigente y el tablero híbrido todavía con el precio de la v2, el GET da el precio de la v3 con offerVersion 3 y la composición de sus publicaciones', async () => {
    // El tablero sigue en $1,158.84 (la v2); la v3 baja Pro a $899 + IVA = $1,042.84 y las funciones salen del reparto de la vigente (Task 11).
    vigente(3, definicionDePrueba({ ids: idsDeLaVersion('v3'), netos: { 'PRO:monthly': 89900 } }), {
      PRO,
      PREMIUM,
    })
    const list = await getPublicPriceList()
    expect(list.offerVersion).toBe(3)
    expect(list.plans).toMatchObject([
      { tier: 'PRO', name: 'Pro', price: 1042.84 },
      { tier: 'PREMIUM', name: 'Premium', price: 1970.84 },
    ])
    // Task 11: un editable sigue el reparto de la vigente (CFDI es de Premium), no la publicación de la v3.
    expect(byId(list, 'CFDI')).toMatchObject({ price: 229, includedIn: ['PREMIUM'] })
    // Los planes no se leen de las listas del tablero: sólo de las publicaciones que cita la v3.
    expect(prismaMock.hybridCampaign.findMany).not.toHaveBeenCalled()
    expect(prismaMock.hybridOfferPublication.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: ['pub_pro_v3', 'pub_premium_v3'] } } }),
    )
    // La selección hace la cuenta con la misma foto: Pro a $1,042.84 + CFDI suelto ($229).
    const selection = priceSelection(list, ['CFDI', 'LOYALTY_PROGRAM', 'RESERVATIONS'], 3)
    expect(selection.options.find(o => o.kind === 'PRO')).toEqual({ kind: 'PRO', totalCents: 127184, extras: ['CFDI'] })
  })

  it('🔴 b2-r1 #12: la v3 saca Pro de venta y reusa su lista híbrida ACTIVE → Pro no sale en plans y la selección nunca lo recomienda', async () => {
    // El tablero todavía ofrece PLAN:PRO activo (la lista se reusó); la v3 dice que Pro ya no está a la venta.
    vigente(3, definicionDePrueba({ ids: idsDeLaVersion('v3'), planes: { PRO: { onSale: false } } }), { PRO, PREMIUM })
    const list = await getPublicPriceList()
    expect(list.offerVersion).toBe(3)
    expect(list.plans.map(p => p.tier)).toEqual(['PREMIUM'])
    expect(list.features.every(f => !f.includedIn.includes('PRO'))).toBe(true)
    // Lo que con Pro en venta sería «Pro» (sueltas $1,394.00 contra $1,158.84) nunca se recomienda: sólo suelto o Premium.
    const selection = priceSelection(list, PRO, 3)
    expect(selection.options.map(o => o.kind)).toEqual(['SUELTO', 'PREMIUM'])
    expect(selection.best).toEqual({ kind: 'SUELTO', totalCents: 139400, extras: [] })
  })
})

describe('(ola r6, J) con planes libres, la mejor opción cuenta también los planes de la v2 en venta', () => {
  afterEach(() => {
    mockListos = false
  })
  /** La v2 de prueba (Gratis, Básico $499 + IVA con Lealtad y Reservas, Pro, Premium) con las listas de sus tres planes de pago. */
  function vigenteConBasico(cambiar: (d: ReturnType<typeof definicionV2DePrueba>) => void = () => {}) {
    const d = definicionV2DePrueba()
    cambiar(d)
    const ids = { PRO: 'pub_pro_v4', PREMIUM: 'pub_premium_v4', BASICO_2: 'pub_basico_v4' }
    Object.assign(publicaciones, { pub_pro_v4: PRO, pub_premium_v4: PREMIUM, pub_basico_v4: ['LOYALTY_PROGRAM', 'RESERVATIONS'] })
    pointer.mockResolvedValue(punteroA('ver_v4', 4, d))
    version.mockImplementation(async ({ where }: any) => (where.id === 'ver_v4' ? { hybridPublicationIds: ids } : null))
  }

  it('prendido y con la v2: Básico, más barato que las sueltas, es la mejor opción; la lista de Pro y Premium no cambia', async () => {
    mockListos = true
    vigenteConBasico()
    const list = await getPublicPriceList()
    expect(list.plans.map(p => p.tier)).toEqual(['PRO', 'PREMIUM'])
    expect(list.planesLibres).toHaveLength(1)
    expect(list.planesLibres![0]).toMatchObject({ id: 'BASICO_2', name: 'Básico', price: 578.84 })
    expect([...list.planesLibres![0].includes].sort()).toEqual(['LOYALTY_PROGRAM', 'RESERVATIONS'])
    // Sueltas $798.00 (Lealtad $349 + Reservas $449) contra Básico $578.84: gana Básico.
    const s = priceSelection(list, ['LOYALTY_PROGRAM', 'RESERVATIONS'], 4)
    expect(s.best).toEqual({ kind: 'BASICO_2', totalCents: 57884, extras: [] })
    expect(s.savingsCents).toBe(79800 - 57884)
    expect(s.planNames).toMatchObject({ BASICO_2: 'Básico', PRO: 'Pro', PREMIUM: 'Premium' })
    // Lo que Básico no trae se suma suelto.
    expect(priceSelection(list, ['LOYALTY_PROGRAM', 'RESERVATIONS', 'ADVANCED_REPORTS'], 4).options).toContainEqual({
      kind: 'BASICO_2',
      totalCents: 57884 + 9900,
      extras: ['ADVANCED_REPORTS'],
    })
  })

  it('prendido y con la v2: un plan fuera de venta no cuenta (ni Gratis, que no tiene precio)', async () => {
    mockListos = true
    vigenteConBasico(d => {
      d.planes.find(p => p.id === 'BASICO_2')!.estado = 'OCULTO'
    })
    const list = await getPublicPriceList()
    expect(list).not.toHaveProperty('planesLibres')
    expect(priceSelection(list, ['LOYALTY_PROGRAM', 'RESERVATIONS'], 4).best.kind).toBe('SUELTO')
  })

  it('apagado con la v2: lo de develop (Pro y Premium; sin planesLibres)', async () => {
    vigenteConBasico()
    const list = await getPublicPriceList()
    expect(list).not.toHaveProperty('planesLibres')
    expect(priceSelection(list, ['LOYALTY_PROGRAM', 'RESERVATIONS'], 4).options.map(o => o.kind)).toEqual(['SUELTO', 'PRO', 'PREMIUM'])
  })
})
