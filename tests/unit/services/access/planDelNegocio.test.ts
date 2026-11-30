/**
 * `planDelNegocio` (bloque 1): las filas PLAN_* del negocio en ventana de acceso, TODAS, sin campaña ni versiones pagadas.
 * Usa la misma consulta y la misma ventana que `getVenueBaseTier`, así que los mocks de siempre la alimentan igual.
 */
jest.mock('../../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: { venueFeature: { findMany: jest.fn() } },
}))
import prisma from '../../../../src/utils/prismaClient'
import { planDelNegocio } from '../../../../src/services/access/basePlan.service'
import {
  CODIGOS_DE_PILOTO,
  CODIGOS_EDITABLES,
  FREE_TIER_CODES,
  LEGACY_PLAN_CODES,
  PAID_PLAN_TIER_CODES,
  REPARTOS_V1,
  elPlanConcede,
  elPlanIncluye,
} from '../../../../src/services/access/repartoDePlanes'

const findMany = (prisma as any).venueFeature.findMany as jest.Mock
type Ventana = { active: boolean; suspendedAt: Date | null; endDate: Date | null; gracePeriodEndsAt: Date | null }
const ACTIVA: Ventana = { active: true, suspendedAt: null, endDate: null, gracePeriodEndsAt: null }
const VENCIDA: Ventana = { active: true, suspendedAt: null, endDate: new Date(Date.now() - 86_400_000), gracePeriodEndsAt: null }
const fila = (code: string, ventana: Ventana = ACTIVA) => ({ ...ventana, feature: { code } })

beforeEach(() => jest.clearAllMocks())

describe('planDelNegocio', () => {
  it('sin filas → legacy vacío, sin campaña ni pagadas, con la v1', async () => {
    findMany.mockResolvedValue([])
    const { plan, repartos } = await planDelNegocio('v')
    expect(plan).toEqual({ legacy: [], campana: [], pagadas: [] })
    expect(repartos).toBe(REPARTOS_V1)
  })

  it('PLAN_PRO activo → PRO', async () => {
    findMany.mockResolvedValue([fila('PLAN_PRO')])
    expect((await planDelNegocio('v')).plan.legacy).toEqual(['PRO'])
  })

  it('PLAN_PRO y PLAN_PREMIUM activos → los dos', async () => {
    findMany.mockResolvedValue([fila('PLAN_PRO'), fila('PLAN_PREMIUM')])
    expect([...(await planDelNegocio('v')).plan.legacy].sort()).toEqual(['PREMIUM', 'PRO'])
  })

  it('PLAN_PREMIUM vencido no cuenta', async () => {
    findMany.mockResolvedValue([fila('PLAN_PREMIUM', VENCIDA), fila('PLAN_PRO')])
    expect((await planDelNegocio('v')).plan.legacy).toEqual(['PRO'])
  })

  it('consulta sólo las filas de plan del negocio, como getVenueBaseTier', async () => {
    findMany.mockResolvedValue([])
    await planDelNegocio('v')
    expect(findMany).toHaveBeenCalledTimes(1)
    expect(findMany.mock.calls[0][0].where).toEqual({ venueId: 'v', feature: { code: { in: [...PAID_PLAN_TIER_CODES] } } })
  })
})

describe('sumar todas las filas con la v1 da lo mismo que el tier más alto de hoy', () => {
  const TODOS = [
    ...new Set([
      ...LEGACY_PLAN_CODES,
      ...CODIGOS_EDITABLES,
      ...FREE_TIER_CODES,
      ...PAID_PLAN_TIER_CODES,
      ...CODIGOS_DE_PILOTO,
      'NO_EXISTE',
    ]),
  ]
  const hoy = (tier: 'PRO' | 'PREMIUM' | null, code: string) =>
    (FREE_TIER_CODES as readonly string[]).includes(code) || (tier != null && elPlanConcede(tier, code))

  it.each([
    [[], null],
    [['PRO'], 'PRO'],
    [['PREMIUM'], 'PREMIUM'],
    [['PRO', 'PREMIUM'], 'PREMIUM'],
    [['PRO', 'PRO'], 'PRO'],
  ] as const)('legacy %j ≡ tier %s', (legacy, tier) => {
    for (const code of TODOS) {
      expect([code, elPlanIncluye({ legacy, campana: [], pagadas: [] }, code, REPARTOS_V1)]).toEqual([code, hoy(tier, code)])
    }
  })
})
