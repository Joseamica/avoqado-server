import { FEATURE_CATALOG, RETIRADAS_DE_LA_VENTA } from '@/config/featureCatalog'
import {
  CODIGOS_DE_PILOTO,
  CODIGOS_EDITABLES,
  FREE_TIER_CODES,
  LEGACY_PLAN_CODES,
  PAID_PLAN_TIER_CODES,
  PREMIUM_ONLY_SIN_CATALOGO,
  REPARTOS_V1,
  REPARTO_V1,
  elPlanConcede,
  elPlanIncluye,
  planMinimoDe,
  repartoVigente,
  ultimaQueLoTrae,
  type BaseTier,
  type PlanDelNegocio,
  type Repartos,
} from '@/services/access/repartoDePlanes'

const TODOS = [
  ...new Set([
    ...LEGACY_PLAN_CODES,
    ...FEATURE_CATALOG.flatMap(e => (e.featureCode ? [e.featureCode] : [])),
    ...PAID_PLAN_TIER_CODES,
    ...CODIGOS_DE_PILOTO,
    'CODIGO_QUE_NO_EXISTE',
  ]),
]
const conPlan = (t?: BaseTier): PlanDelNegocio => ({ legacy: t ? [t] : [], campana: [], pagadas: [] })

describe('repartoDePlanes', () => {
  it('lo gratis para todos (FREE_TIER_CODES) no es editable: ninguna versión puede quitarlo', () => {
    expect(CODIGOS_EDITABLES.filter(c => (FREE_TIER_CODES as readonly string[]).includes(c))).toEqual([])
  })

  it('la v1 está congelada hasta adentro', () => {
    expect(Object.isFrozen(REPARTO_V1)).toBe(true)
    for (const t of ['FREE', 'PRO', 'PREMIUM'] as const) expect(Object.isFrozen(REPARTO_V1[t])).toBe(true)
    expect(Object.isFrozen(REPARTOS_V1)).toBe(true)
    expect(Object.isFrozen(REPARTOS_V1.versiones)).toBe(true)
    for (const v of REPARTOS_V1.versiones) expect(Object.isFrozen(v)).toBe(true)
  })

  it('con la v1 contesta exactamente lo de hoy, código por código', () => {
    for (const code of TODOS) {
      expect(elPlanIncluye(conPlan('PRO'), code, REPARTOS_V1)).toBe(elPlanConcede('PRO', code))
      expect(elPlanIncluye(conPlan('PREMIUM'), code, REPARTOS_V1)).toBe(elPlanConcede('PREMIUM', code))
      expect(elPlanIncluye(conPlan(), code, REPARTOS_V1)).toBe((FREE_TIER_CODES as readonly string[]).includes(code))
    }
  })

  it('el reparto v1 es el de hoy y no trae lo retirado', () => {
    expect(REPARTO_V1.FREE).toEqual([])
    expect(REPARTO_V1.PRO).toEqual(expect.arrayContaining(['PROMOTIONS', 'RESERVATIONS', 'AREA_TICKETS', 'KITCHEN_DISPLAY']))
    expect(REPARTO_V1.PRO).not.toContain('CFDI')
    expect(REPARTO_V1.PREMIUM).toEqual(expect.arrayContaining(['CFDI', 'INVENTORY_TRACKING', ...REPARTO_V1.PRO]))
    for (const c of [
      'PLAN_PRO',
      'MESAS_SIN_RED',
      'SHOPIFY_INTEGRATION',
      'CHATBOT',
      'WHITE_LABEL_DASHBOARD',
      'MASTER_CATALOG',
      'BANKING_HUB',
    ])
      expect(CODIGOS_EDITABLES).not.toContain(c)
  })

  it('los editables salen del catálogo, sin lo excluido, ordenados; la v1 escrita a mano coincide con el cálculo', () => {
    const excluidos = new Set<string>([
      ...PAID_PLAN_TIER_CODES,
      ...CODIGOS_DE_PILOTO,
      ...PREMIUM_ONLY_SIN_CATALOGO,
      ...RETIRADAS_DE_LA_VENTA,
    ])
    const esperados = [
      ...new Set(
        FEATURE_CATALOG.filter(e => e.offering === 'CONFIGURABLE' && e.featureCode && !excluidos.has(e.featureCode)).map(
          e => e.featureCode as string,
        ),
      ),
    ].sort()
    expect(CODIGOS_EDITABLES).toEqual(esperados)
    expect(REPARTO_V1.FREE).toEqual([])
    expect(REPARTO_V1.PRO).toEqual(CODIGOS_EDITABLES.filter(c => elPlanConcede('PRO', c)))
    expect(REPARTO_V1.PREMIUM).toEqual(CODIGOS_EDITABLES.filter(c => elPlanConcede('PREMIUM', c)))
  })

  it('conservan los que pagan: agregar en v3 y quitar en v4', () => {
    const conCfdi = { ...REPARTO_V1, PRO: [...REPARTO_V1.PRO, 'CFDI'].sort() }
    const r: Repartos = {
      vigente: 4,
      versiones: [
        { numero: 1, publicadaEn: null, reparto: REPARTO_V1 },
        { numero: 3, publicadaEn: new Date('2026-12-01'), reparto: conCfdi },
        { numero: 4, publicadaEn: new Date('2026-12-05'), reparto: REPARTO_V1 },
      ],
    }
    const pagaDesdeV1 = { legacy: ['PRO'], campana: [], pagadas: [{ tier: 'PRO', entrada: 1 }] } as PlanDelNegocio
    const pagaDesdeV4 = { legacy: ['PRO'], campana: [], pagadas: [{ tier: 'PRO', entrada: 4 }] } as PlanDelNegocio
    expect(ultimaQueLoTrae(r, 'PRO', 'CFDI')).toBe(3)
    expect(ultimaQueLoTrae(r, 'PRO', 'CHATBOT')).toBe(0)
    expect(elPlanIncluye(pagaDesdeV1, 'CFDI', r)).toBe(true)
    expect(elPlanIncluye(pagaDesdeV4, 'CFDI', r)).toBe(false)
    expect(elPlanIncluye(conPlan('PRO'), 'CFDI', r)).toBe(false) // cortesía: sigue la vigente
  })

  it('un contrato de campaña recibe lo que la vigente agrega, pero nunca lo no editable', () => {
    const r: Repartos = {
      vigente: 3,
      versiones: [{ numero: 3, publicadaEn: new Date('2026-12-01'), reparto: { ...REPARTO_V1, PRO: [...REPARTO_V1.PRO, 'CFDI'].sort() } }],
    }
    const campana = { legacy: [], campana: ['PRO'], pagadas: [] } as PlanDelNegocio
    expect(repartoVigente(r).PRO).toContain('CFDI')
    expect(elPlanIncluye(campana, 'CFDI', r)).toBe(true)
    expect(elPlanIncluye(campana, 'MASTER_CATALOG', r)).toBe(false)
  })

  it('planMinimoDe', () => {
    expect(planMinimoDe(REPARTO_V1, 'RESERVATIONS')).toBe('PRO')
    expect(planMinimoDe(REPARTO_V1, 'CFDI')).toBe('PREMIUM')
    expect(planMinimoDe({ ...REPARTO_V1, FREE: ['RESERVATIONS'] }, 'RESERVATIONS')).toBe('FREE')
    expect(planMinimoDe(REPARTO_V1, 'CHATBOT')).toBeNull()
  })
})
