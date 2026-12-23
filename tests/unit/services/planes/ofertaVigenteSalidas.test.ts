/**
 * Planes editables F2 (Task 11): la oferta pública, el catálogo, la lista de precios, la cuadrícula y la foto de las apps leen
 * las funciones de la versión vigente. Con una v3 simulada: RESERVATIONS en Gratis, PROMOTIONS sólo en Premium y DEVICE_MENUS
 * en ningún plan.
 */
let repartoActual: any
jest.mock('@/services/access/repartosDeLaOferta', () => ({
  ...jest.requireActual('@/services/access/repartosDeLaOferta'),
  repartoDeLaVigente: async () => repartoActual,
  repartosPublicados: async () => ({ vigente: 3, versiones: [{ numero: 3, publicadaEn: null, reparto: repartoActual }] }),
}))
jest.mock('@/services/launchCampaigns/hybridListPrice.service', () => ({ listPriceBoard: jest.fn() }))
import { prismaMock } from '@tests/__helpers__/setup'
import { definicionDePrueba, idsDeLaVersion, punteroA } from '@tests/__helpers__/planOfferFixtures'
import { REPARTO_V1, planMinimoDeCadaEditable } from '@/services/access/repartoDePlanes'
import { DESTACADAS_POR_GIRO } from '@/config/destacadasPorGiro'
import { CODIGOS_EDITABLES } from '@/services/access/repartoDePlanes'
import { planesPublicos } from '@/services/billing/planesPublicos'
import { listFeatureCatalog } from '@/services/launchCampaigns/featureCatalog.service'
import { getPublicPriceList } from '@/services/launchCampaigns/publicPriceList.service'
import { listPriceBoard } from '@/services/launchCampaigns/hybridListPrice.service'
import { planFingerprintPart } from '@/services/customer-display/venuePlanSnapshot'

const sin = (lista: readonly string[], ...codigos: string[]) => lista.filter(c => !codigos.includes(c))
const V3 = {
  FREE: ['RESERVATIONS'],
  PRO: sin(REPARTO_V1.PRO, 'PROMOTIONS', 'DEVICE_MENUS'),
  PREMIUM: sin(REPARTO_V1.PREMIUM, 'DEVICE_MENUS'),
}

beforeEach(() => {
  repartoActual = V3
  ;(prismaMock.planOfferPointer.findUnique as jest.Mock).mockReset().mockResolvedValue(
    punteroA('ver_v3', 3, {
      ...definicionDePrueba({ ids: idsDeLaVersion('v3') }),
      FREE: { displayName: 'Gratis', features: V3.FREE },
      PRO: { ...definicionDePrueba({ ids: idsDeLaVersion('v3') }).PRO, features: V3.PRO },
      PREMIUM: { ...definicionDePrueba({ ids: idsDeLaVersion('v3') }).PREMIUM, features: V3.PREMIUM },
    }),
  )
})

describe('Task 11 · salidas de la vigente', () => {
  it('/public/plan-offer trae las listas, los nombres y las destacadas', async () => {
    const r = await planesPublicos()
    expect(r.FREE.features).toEqual(['RESERVATIONS'])
    expect(r.PRO.features).not.toContain('PROMOTIONS')
    expect(r.PREMIUM.features).toContain('PROMOTIONS')
    expect(r.featureNames!.RESERVATIONS).toEqual(
      expect.objectContaining({ es: expect.any(String), en: expect.any(String), fr: expect.any(String) }),
    )
    expect(Object.keys(r.destacadasPorGiro!).sort()).toEqual(['beauty', 'restaurants', 'retail', 'services'])
    expect(JSON.stringify(r)).not.toMatch(/stripe/i)
  })

  it('las destacadas son todas códigos editables con nombre', async () => {
    const r = await planesPublicos()
    for (const codigos of Object.values(DESTACADAS_POR_GIRO))
      for (const c of codigos) {
        expect(CODIGOS_EDITABLES).toContain(c)
        expect(r.featureNames![c]).toBeDefined()
      }
  })

  it('el catálogo da FREE a RESERVATIONS, PREMIUM a PROMOTIONS y null a DEVICE_MENUS; catalogVersion no cambia', () => {
    const con = listFeatureCatalog({ pageSize: 100 }, undefined, V3 as any)
    const sinR = listFeatureCatalog({ pageSize: 100 })
    const tier = (c: string) => con.items.find(e => e.featureCode === c)!.minimumTier
    expect(tier('RESERVATIONS')).toBe('FREE')
    expect(tier('PROMOTIONS')).toBe('PREMIUM')
    expect(tier('DEVICE_MENUS')).toBeNull()
    expect(con.catalogVersion).toBe(sinR.catalogVersion)
  })

  it('con el reparto de hoy el catálogo no cambia', () => {
    expect(listFeatureCatalog({ pageSize: 100 }, undefined, REPARTO_V1).items).toEqual(listFeatureCatalog({ pageSize: 100 }).items)
  })

  it('/price-list marca RESERVATIONS como INCLUIDO y includedIn son los pagados que lo traen', async () => {
    ;(listPriceBoard as jest.Mock).mockResolvedValue([
      ...CODIGOS_EDITABLES.map(c => ({ productKey: `FEATURE:${c}`, price: 100, status: 'ACTIVE' })),
      { productKey: 'PLAN:PRO', price: 1158.84, status: 'ACTIVE' },
      { productKey: 'PLAN:PREMIUM', price: 1970.84, status: 'ACTIVE' },
    ])
    prismaMock.hybridCampaign.findMany.mockResolvedValue([])
    ;(prismaMock.planOfferVersion.findUnique as jest.Mock).mockResolvedValue({ hybridPublicationIds: { PRO: 'p1', PREMIUM: 'p2' } })
    ;(prismaMock.hybridOfferPublication.findMany as jest.Mock).mockResolvedValue([
      { id: 'p1', includedFeatureCodes: V3.PRO },
      { id: 'p2', includedFeatureCodes: V3.PREMIUM },
    ])
    const list = await getPublicPriceList()
    const f = (id: string) => list.features.find(x => x.id === id)
    expect(f('RESERVATIONS')).toMatchObject({ kind: 'INCLUIDO', includedIn: ['PRO', 'PREMIUM'] })
    expect(f('PROMOTIONS')).toMatchObject({ kind: 'SUELTA', includedIn: ['PREMIUM'] })
  })

  // Task 12a (ruling de la revisión de Task 11): precios e inclusión salen de la MISMA definición, no de la caché de 30 s.
  it('🔴 /price-list toma la inclusión de la misma versión que los precios aunque la caché del acceso traiga otra', async () => {
    repartoActual = REPARTO_V1 // la caché todavía ve la v1; la definición vigente ya es la v3
    ;(listPriceBoard as jest.Mock).mockResolvedValue([
      ...CODIGOS_EDITABLES.map(c => ({ productKey: `FEATURE:${c}`, price: 100, status: 'ACTIVE' })),
      { productKey: 'PLAN:PRO', price: 1158.84, status: 'ACTIVE' },
      { productKey: 'PLAN:PREMIUM', price: 1970.84, status: 'ACTIVE' },
    ])
    prismaMock.hybridCampaign.findMany.mockResolvedValue([])
    ;(prismaMock.planOfferVersion.findUnique as jest.Mock).mockResolvedValue({ hybridPublicationIds: { PRO: 'p1', PREMIUM: 'p2' } })
    ;(prismaMock.hybridOfferPublication.findMany as jest.Mock).mockResolvedValue([
      { id: 'p1', includedFeatureCodes: V3.PRO },
      { id: 'p2', includedFeatureCodes: V3.PREMIUM },
    ])
    const list = await getPublicPriceList()
    const f = (id: string) => list.features.find(x => x.id === id)
    expect(f('RESERVATIONS')).toMatchObject({ kind: 'INCLUIDO', includedIn: ['PRO', 'PREMIUM'] })
    expect(f('PROMOTIONS')).toMatchObject({ kind: 'SUELTA', includedIn: ['PREMIUM'] })
  })

  it('planFeatureTiers: DEVICE_MENUS es NONE', () => {
    const t = planMinimoDeCadaEditable(V3 as any)
    expect(t.DEVICE_MENUS).toBe('NONE')
    expect(t.RESERVATIONS).toBe('FREE')
    expect(t.PROMOTIONS).toBe('PREMIUM')
    expect(Object.keys(t).sort()).toEqual([...CODIGOS_EDITABLES])
  })

  it('la huella cambia si cambia planNames.PRO o un plan mínimo', () => {
    const snap = (planNames: any, tiers: any) =>
      ({
        planInfo: { tier: 'PRO', grandfathered: false, exempt: false, planNames, planFeatureTiers: tiers },
        grants: {},
        entitlements: {},
        calculadoEn: 0,
      }) as any
    const nombres = { FREE: 'Gratis', PRO: 'Pro', PREMIUM: 'Premium' }
    const base = JSON.stringify(planFingerprintPart(snap(nombres, { A: 'PRO' })))
    expect(JSON.stringify(planFingerprintPart(snap({ ...nombres, PRO: 'Plus' }, { A: 'PRO' })))).not.toBe(base)
    expect(JSON.stringify(planFingerprintPart(snap(nombres, { A: 'PREMIUM' })))).not.toBe(base)
    expect(JSON.stringify(planFingerprintPart(snap(nombres, { A: 'PRO' })))).toBe(base)
  })
})
