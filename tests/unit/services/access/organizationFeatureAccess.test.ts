import { prismaMock } from '../../../__helpers__/setup'
import { organizationHasFeatureAccess } from '@/services/access/basePlan.service'
import { REPARTO_V1, type Repartos } from '@/services/access/repartoDePlanes'

// Repartos simulados: el portón lee `REPARTOS_V1` al momento de la consulta; sin simulación, la v1 de verdad.
let mockRepartos: Repartos | null = null
jest.mock('@/services/access/repartoDePlanes', () => {
  const real = jest.requireActual('@/services/access/repartoDePlanes')
  return {
    __esModule: true,
    ...real,
    get REPARTOS_V1() {
      return mockRepartos ?? real.REPARTOS_V1
    },
  }
})
const conGratis = (code: string): Repartos => ({
  vigente: 2,
  versiones: [
    { numero: 1, publicadaEn: null, reparto: REPARTO_V1 },
    { numero: 2, publicadaEn: new Date('2026-12-01'), reparto: { ...REPARTO_V1, FREE: [code] } },
  ],
})
afterEach(() => {
  mockRepartos = null
})

describe('organization capability access is a scoped existence query', () => {
  beforeEach(() => jest.clearAllMocks())
  it('denies an organization with no entitled venue, without hydrating its branches', async () => {
    prismaMock.venue.findFirst.mockResolvedValue(null)
    expect(await organizationHasFeatureAccess('org-a', 'TABLE_SERVICE')).toBe(false)
    expect(prismaMock.venue.findMany).not.toHaveBeenCalled()
    expect(prismaMock.venue.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ organizationId: 'org-a' }), select: { id: true } }),
    )
  })
  it('uses Pro and Premium for TABLE_SERVICE with active-window and hybrid grants', async () => {
    prismaMock.venue.findFirst.mockResolvedValue({ id: 'paid' })
    expect(await organizationHasFeatureAccess('org-a', 'TABLE_SERVICE')).toBe(true)
    const where = prismaMock.venue.findFirst.mock.calls[0][0].where
    expect(where.OR).toContainEqual(
      expect.objectContaining({
        features: {
          some: expect.objectContaining({
            feature: { code: { in: ['TABLE_SERVICE', 'PLAN_PRO', 'PLAN_PREMIUM'] } },
            active: true,
            suspendedAt: null,
          }),
        },
      }),
    )
    expect(where.OR).toContainEqual(
      expect.objectContaining({ capabilityGrants: { some: expect.objectContaining({ featureCode: 'TABLE_SERVICE', revokedAt: null }) } }),
    )
  })
  it('does not blanket-grant a Premium-only capability from Pro', async () => {
    prismaMock.venue.findFirst.mockResolvedValue(null)
    await organizationHasFeatureAccess('org-b', 'CFDI')
    expect(prismaMock.venue.findFirst.mock.calls[0][0].where.OR).toContainEqual(
      expect.objectContaining({ features: { some: expect.objectContaining({ feature: { code: { in: ['CFDI', 'PLAN_PREMIUM'] } } }) } }),
    )
  })
  it('includes organization/venue grandfathering and demo statuses in the same scoped lookup', async () => {
    prismaMock.venue.findFirst.mockResolvedValue({ id: 'grandfathered' })
    await organizationHasFeatureAccess('org-a', 'TABLE_SERVICE')
    const where = prismaMock.venue.findFirst.mock.calls[0][0].where
    expect(where.OR).toEqual(
      expect.arrayContaining([
        { seatCapExempt: true },
        { organization: { seatCapExempt: true } },
        { status: { in: ['LIVE_DEMO', 'TRIAL'] } },
      ]),
    )
  })
})

describe('the organization gate reads the same plan rule as one branch (condicionesDelPlan)', () => {
  beforeEach(() => jest.clearAllMocks())

  it('Gratis trae RESERVATIONS en el reparto vigente → true sin pedir filas, como un negocio sin plan', async () => {
    mockRepartos = conGratis('RESERVATIONS')
    // Sólo contesta un negocio si la consulta NO exige filas (cualquier sucursal de la organización sirve).
    prismaMock.venue.findFirst.mockImplementation((async ({ where }: any) => (where.OR ? null : { id: 'sin-plan' })) as any)
    expect(await organizationHasFeatureAccess('org-a', 'RESERVATIONS')).toBe(true)
    expect(prismaMock.venue.findFirst.mock.calls[0][0]).toEqual({ where: { organizationId: 'org-a' }, select: { id: true } })
  })

  it('MASTER_CATALOG (no editable) sigue concedido por PLAN_PRO y PLAN_PREMIUM (Codex r1 #2)', async () => {
    prismaMock.venue.findFirst.mockResolvedValue(null)
    await organizationHasFeatureAccess('org-a', 'MASTER_CATALOG')
    expect(prismaMock.venue.findFirst.mock.calls[0][0].where.OR).toContainEqual(
      expect.objectContaining({
        features: { some: expect.objectContaining({ feature: { code: { in: ['MASTER_CATALOG', 'PLAN_PRO', 'PLAN_PREMIUM'] } } }) },
      }),
    )
  })
})
