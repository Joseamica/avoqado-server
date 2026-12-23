import { prismaMock } from '../../../__helpers__/setup'
import { activeWindowWhere, organizationHasFeatureAccess } from '@/services/access/basePlan.service'
import { repartosPublicados } from '@/services/access/repartosDeLaOferta'
import { funcionesClasicas, REPARTO_V1, type Repartos } from '@/services/access/repartoDePlanes'

// Repartos simulados: el portón lee las versiones publicadas (`repartosPublicados`); sin simulación, la v1 de verdad.
let mockRepartos: Repartos | null = null
jest.mock('@/services/access/repartosDeLaOferta', () => {
  const { REPARTOS_V1 } = jest.requireActual('@/services/access/repartoDePlanes')
  return { __esModule: true, repartosPublicados: jest.fn(async () => mockRepartos ?? REPARTOS_V1), olvidarRepartos: jest.fn() }
})
const conGratis = (code: string): Repartos => ({
  vigente: 2,
  versiones: [
    { numero: 1, publicadaEn: null, ...funcionesClasicas(REPARTO_V1) },
    { numero: 2, publicadaEn: new Date('2026-12-01'), ...funcionesClasicas({ ...REPARTO_V1, FREE: [code] }) },
  ],
})
afterEach(() => {
  mockRepartos = null
})

/** La cláusula de filas de la consulta: `{ AND: [ventana, { OR: [la función, ...filas que la conceden] }] }`. */
const filasDe = (where: any) => where.OR.find((o: any) => o.features).features.some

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
    expect(filasDe(where)).toEqual({
      AND: [
        expect.objectContaining({ active: true, suspendedAt: null }),
        { OR: [{ feature: { code: 'TABLE_SERVICE' } }, { feature: { code: 'PLAN_PRO' } }, { feature: { code: 'PLAN_PREMIUM' } }] },
      ],
    })
    expect(where.OR).toContainEqual(
      expect.objectContaining({ capabilityGrants: { some: expect.objectContaining({ featureCode: 'TABLE_SERVICE', revokedAt: null }) } }),
    )
  })
  it('does not blanket-grant a Premium-only capability from Pro', async () => {
    prismaMock.venue.findFirst.mockResolvedValue(null)
    await organizationHasFeatureAccess('org-b', 'CFDI')
    expect(filasDe(prismaMock.venue.findFirst.mock.calls[0][0].where).AND[1]).toEqual({
      OR: [{ feature: { code: 'CFDI' } }, { feature: { code: 'PLAN_PREMIUM' } }],
    })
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

  it('MASTER_CATALOG (no editable) sigue concedido por PLAN_PRO y PLAN_PREMIUM (Codex r1 #2), sin leer las versiones', async () => {
    prismaMock.venue.findFirst.mockResolvedValue(null)
    await organizationHasFeatureAccess('org-a', 'MASTER_CATALOG')
    const where = prismaMock.venue.findFirst.mock.calls[0][0].where
    expect(filasDe(where).AND[1]).toEqual({
      OR: [{ feature: { code: 'MASTER_CATALOG' } }, { feature: { code: 'PLAN_PRO' } }, { feature: { code: 'PLAN_PREMIUM' } }],
    })
    // Un contrato híbrido no concede lo no editable (como `elPlanIncluye`): no hay cláusula de contratos.
    expect(where.OR.some((o: any) => o.hybridContracts)).toBe(false)
    expect(repartosPublicados).not.toHaveBeenCalled()
  })

  it('v4: CFDI de Pro sólo por la fila pagada que entró hasta la v3 y el contrato creado antes de la v4 — en AND con la ventana', async () => {
    jest.useFakeTimers({ now: new Date('2026-11-30T12:00:00Z'), doNotFake: ['nextTick', 'setImmediate'] })
    try {
      const v4 = new Date('2026-09-01T00:00:00Z')
      mockRepartos = {
        vigente: 4,
        versiones: [
          { numero: 1, publicadaEn: null, ...funcionesClasicas(REPARTO_V1) },
          {
            numero: 3,
            publicadaEn: new Date('2026-06-01T00:00:00Z'),
            ...funcionesClasicas({ ...REPARTO_V1, PRO: [...REPARTO_V1.PRO, 'CFDI'] }),
          },
          { numero: 4, publicadaEn: v4, ...funcionesClasicas(REPARTO_V1) },
        ],
      }
      prismaMock.venue.findFirst.mockResolvedValue(null)
      await organizationHasFeatureAccess('org-a', 'CFDI')
      const ahora = new Date('2026-11-30T12:00:00Z')
      const where = prismaMock.venue.findFirst.mock.calls[0][0].where
      expect(filasDe(where)).toEqual({
        AND: [
          activeWindowWhere(ahora),
          {
            OR: [
              { feature: { code: 'CFDI' } },
              {
                feature: { code: 'PLAN_PRO' },
                stripeSubscriptionId: { not: null },
                OR: [{ planOfferVersionNumber: null }, { planOfferVersionNumber: { lte: 3 } }],
              },
              { feature: { code: 'PLAN_PREMIUM' } },
            ],
          },
        ],
      })
      expect(where.OR).toContainEqual({
        hybridContracts: {
          some: {
            AND: [
              {
                endedAt: null,
                planTier: { in: ['PRO', 'PREMIUM'] },
                grants: { some: { revokedAt: null, startsAt: { lte: ahora }, endsAt: { gt: ahora } } },
              },
              { OR: [{ planTier: 'PRO', createdAt: { lt: v4 } }, { planTier: 'PREMIUM' }] },
            ],
          },
        },
      })
    } finally {
      jest.useRealTimers()
    }
  })
})
