/**
 * `planDelNegocio`: el plan de UN negocio para `elPlanIncluye`, con las versiones publicadas de verdad (Task 10).
 *   - `legacy`: las filas PLAN_* en ventana de acceso, TODAS;
 *   - `campana`: los planes de los contratos híbridos con concesión vigente (la condición de `getContractBaseTier`);
 *   - `pagadas`: las filas PLAN_* en ventana con suscripción de Stripe (entrada = `planOfferVersionNumber ?? 1`) y los
 *     contratos de `campana` (entrada = la versión que regía al crearse el contrato).
 * Regla del founder: conservan los que pagan; Gratis, cortesías y demos siguen la vigente.
 */
jest.mock('../../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: { venueFeature: { findMany: jest.fn() }, hybridContract: { groupBy: jest.fn() } },
}))
let mockRepartos: any = null
jest.mock('../../../../src/services/access/repartosDeLaOferta', () => {
  const { REPARTOS_V1 } = jest.requireActual('../../../../src/services/access/repartoDePlanes')
  return { __esModule: true, repartosPublicados: jest.fn(async () => mockRepartos ?? REPARTOS_V1), olvidarRepartos: jest.fn() }
})
import prisma from '../../../../src/utils/prismaClient'
import { planDelNegocio } from '../../../../src/services/access/basePlan.service'
import { repartosPublicados } from '../../../../src/services/access/repartosDeLaOferta'
import {
  funcionesClasicas,
  CODIGOS_DE_PILOTO,
  CODIGOS_EDITABLES,
  FREE_TIER_CODES,
  LEGACY_PLAN_CODES,
  PAID_PLAN_TIER_CODES,
  REPARTOS_V1,
  REPARTO_V1,
  elPlanConcede,
  elPlanIncluye,
  type Repartos,
} from '../../../../src/services/access/repartoDePlanes'

const findMany = (prisma as any).venueFeature.findMany as jest.Mock
const groupBy = (prisma as any).hybridContract.groupBy as jest.Mock
type Ventana = { active: boolean; suspendedAt: Date | null; endDate: Date | null; gracePeriodEndsAt: Date | null }
const ACTIVA: Ventana = { active: true, suspendedAt: null, endDate: null, gracePeriodEndsAt: null }
const VENCIDA: Ventana = { active: true, suspendedAt: null, endDate: new Date(Date.now() - 86_400_000), gracePeriodEndsAt: null }
const fila = (code: string, o: { ventana?: Ventana; stripe?: boolean; entrada?: number | null } = {}): Record<string, unknown> => ({
  ...(o.ventana ?? ACTIVA),
  stripeSubscriptionId: o.stripe ? 'sub_x' : null,
  planOfferVersionNumber: o.entrada ?? null,
  feature: { code },
})
/** Lo que contesta `hybridContract.groupBy`: el contrato más viejo por plan, entre los que tienen concesión vigente. */
const contrato = (planTier: string, creado: Date) => ({ planTier, _min: { createdAt: creado } })

// Repartos simulados (brief de Task 10): v1; v3 con CFDI en Pro y RESERVATIONS en Gratis; v4 sin las dos. La v4 tampoco
// trae PROMOTIONS en ningún plan, para que «PRO entrada 1 + PREMIUM entrada 4» sólo lo tenga si se suman las dos filas.
const sin = (lista: readonly string[], ...fuera: string[]) => lista.filter(c => !fuera.includes(c))
const V3 = { FREE: ['RESERVATIONS'], PRO: [...REPARTO_V1.PRO, 'CFDI'], PREMIUM: REPARTO_V1.PREMIUM }
const V4 = { FREE: [], PRO: sin(REPARTO_V1.PRO, 'PROMOTIONS'), PREMIUM: sin(REPARTO_V1.PREMIUM, 'PROMOTIONS') }
const PUBLICADA_V2 = new Date('2026-03-01T00:00:00Z')
const PUBLICADA_V3 = new Date('2026-06-01T00:00:00Z')
const PUBLICADA_V4 = new Date('2026-09-01T00:00:00Z')
const conVigente = (vigente: 3 | 4): Repartos => ({
  vigente,
  versiones: [
    { numero: 1, publicadaEn: null, ...funcionesClasicas(REPARTO_V1) },
    { numero: 2, publicadaEn: PUBLICADA_V2, ...funcionesClasicas(REPARTO_V1) },
    { numero: 3, publicadaEn: PUBLICADA_V3, ...funcionesClasicas(V3) },
    ...(vigente === 4 ? [{ numero: 4, publicadaEn: PUBLICADA_V4, ...funcionesClasicas(V4) }] : []),
  ],
})

/** El negocio con estas filas y estos contratos, ¿tiene `code` por su plan? */
async function incluye(code: string, filas: Record<string, unknown>[], contratos: unknown[] = []) {
  findMany.mockResolvedValue(filas)
  groupBy.mockResolvedValue(contratos)
  const { plan, repartos } = await planDelNegocio('v')
  return elPlanIncluye(plan, code, repartos)
}

beforeEach(() => {
  jest.clearAllMocks()
  mockRepartos = null
  findMany.mockResolvedValue([])
  groupBy.mockResolvedValue([])
})

describe('planDelNegocio', () => {
  it('sin filas ni contratos → todo vacío, con los repartos PUBLICADOS (no la v1 fija)', async () => {
    mockRepartos = conVigente(4)
    const { plan, repartos } = await planDelNegocio('v')
    expect(plan).toEqual({ legacy: [], campana: [], pagadas: [] })
    expect(repartos).toBe(mockRepartos)
    expect(repartosPublicados).toHaveBeenCalledWith() // el acceso nunca lee `estricto`: una versión dañada no lo tumba
  })

  it('PLAN_PRO activo → PRO', async () => {
    findMany.mockResolvedValue([fila('PLAN_PRO')])
    expect((await planDelNegocio('v')).plan.legacy).toEqual(['PRO'])
  })

  it('PLAN_PRO y PLAN_PREMIUM activos → los dos', async () => {
    findMany.mockResolvedValue([fila('PLAN_PRO'), fila('PLAN_PREMIUM')])
    expect([...(await planDelNegocio('v')).plan.legacy].sort()).toEqual(['PREMIUM', 'PRO'])
  })

  it('PLAN_PREMIUM vencido no cuenta (tampoco como pagada)', async () => {
    findMany.mockResolvedValue([fila('PLAN_PREMIUM', { ventana: VENCIDA, stripe: true }), fila('PLAN_PRO')])
    const { plan } = await planDelNegocio('v')
    expect(plan.legacy).toEqual(['PRO'])
    expect(plan.pagadas).toEqual([])
  })

  it('consulta sólo las filas de plan del negocio, como getVenueBaseTier', async () => {
    await planDelNegocio('v')
    expect(findMany).toHaveBeenCalledTimes(1)
    expect(findMany.mock.calls[0][0].where).toEqual({ venueId: 'v', feature: { code: { in: [...PAID_PLAN_TIER_CODES] } } })
  })

  it('pagadas: las filas en ventana CON Stripe, entrada = planOfferVersionNumber ?? 1; la cortesía no paga', async () => {
    findMany.mockResolvedValue([fila('PLAN_PRO', { stripe: true }), fila('PLAN_PREMIUM', { stripe: true, entrada: 4 })])
    expect((await planDelNegocio('v')).plan.pagadas).toEqual([
      { tier: 'PRO', entrada: 1 },
      { tier: 'PREMIUM', entrada: 4 },
    ])
    findMany.mockResolvedValue([fila('PLAN_PRO', { entrada: 3 })])
    expect((await planDelNegocio('v')).plan.pagadas).toEqual([])
  })

  it('campana y pagadas: el contrato híbrido con concesión vigente entra con la versión que regía al crearse', async () => {
    mockRepartos = conVigente(4)
    groupBy.mockResolvedValue([contrato('PRO', new Date('2026-07-15T00:00:00Z')), contrato('PREMIUM', new Date('2026-10-01T00:00:00Z'))])
    const { plan } = await planDelNegocio('v')
    expect(plan.legacy).toEqual([])
    expect([...plan.campana].sort()).toEqual(['PREMIUM', 'PRO'])
    expect(plan.pagadas).toEqual([
      { tier: 'PRO', entrada: 3 },
      { tier: 'PREMIUM', entrada: 4 },
    ])
  })

  it('la concesión vigente es la MISMA condición de getContractBaseTier (nunca la mera existencia del contrato)', async () => {
    // getContractBaseTier la dice desde la concesión; aquí desde el contrato. Son la misma porque un trigger obliga a que la
    // concesión sea del mismo negocio que su contrato (migración 20260927170000_hybrid_paid_period_origins).
    const antes = Date.now()
    await planDelNegocio('v')
    const { by, where, _min } = groupBy.mock.calls[0][0]
    expect(by).toEqual(['planTier'])
    expect(_min).toEqual({ createdAt: true })
    expect(where).toEqual({
      venueId: 'v',
      endedAt: null,
      planTier: { in: ['PRO', 'PREMIUM'] },
      grants: { some: { revokedAt: null, startsAt: { lte: expect.any(Date) }, endsAt: { gt: expect.any(Date) } } },
    })
    expect(where.grants.some.startsAt.lte.getTime()).toBeGreaterThanOrEqual(antes)
  })

  it('un contrato de otro plan (Básico) no entra', async () => {
    groupBy.mockResolvedValue([contrato('BASIC', new Date('2026-07-15T00:00:00Z'))])
    expect((await planDelNegocio('v')).plan).toEqual({ legacy: [], campana: [], pagadas: [] })
  })
})

describe('conservan los que pagan; los demás siguen la vigente (repartos simulados v1, v3, v4)', () => {
  it('v4: Pro con Stripe y fila null tiene CFDI (v3 lo traía); con fila 4 no; Pro de cortesía no', async () => {
    mockRepartos = conVigente(4)
    expect(await incluye('CFDI', [fila('PLAN_PRO', { stripe: true })])).toBe(true)
    expect(await incluye('CFDI', [fila('PLAN_PRO', { stripe: true, entrada: 4 })])).toBe(false)
    expect(await incluye('CFDI', [fila('PLAN_PRO')])).toBe(false)
    // La fila pagada tiene que estar en ventana: vencida no conserva nada.
    expect(await incluye('CFDI', [fila('PLAN_PRO', { stripe: true, ventana: VENCIDA })])).toBe(false)
  })

  it('v3: Gratis trae RESERVATIONS para todos; v4: Gratis ya no (Gratis sigue la vigente)', async () => {
    mockRepartos = conVigente(3)
    expect(await incluye('RESERVATIONS', [])).toBe(true)
    mockRepartos = conVigente(4)
    expect(await incluye('RESERVATIONS', [])).toBe(false)
  })

  it('contrato híbrido PRO con concesión vigente: CFDI en v3, y lo conserva en v4 si se creó antes de v4', async () => {
    const antesDeV4 = [contrato('PRO', new Date('2026-07-15T00:00:00Z'))]
    mockRepartos = conVigente(3)
    expect(await incluye('CFDI', [], antesDeV4)).toBe(true)
    mockRepartos = conVigente(4)
    expect(await incluye('CFDI', [], antesDeV4)).toBe(true)
  })

  it('el mismo contrato con la factura pendiente (sin concesión vigente: la consulta no lo trae) no lo tiene', async () => {
    mockRepartos = conVigente(3)
    expect(await incluye('CFDI', [], [])).toBe(false)
    mockRepartos = conVigente(4)
    expect(await incluye('CFDI', [], [])).toBe(false)
  })

  it('un contrato creado después de v4 no lo tiene', async () => {
    mockRepartos = conVigente(4)
    expect(await incluye('CFDI', [], [contrato('PRO', new Date('2026-10-01T00:00:00Z'))])).toBe(false)
  })

  it('PLAN_PRO (Stripe, entrada 1) y PLAN_PREMIUM (entrada 4) activos tienen PROMOTIONS porque v3 la traía en Pro', async () => {
    mockRepartos = conVigente(4)
    const filas = [fila('PLAN_PRO', { stripe: true }), fila('PLAN_PREMIUM', { stripe: true, entrada: 4 })]
    expect(await incluye('PROMOTIONS', filas)).toBe(true)
    // Control: sólo el Premium que entró en la v4 no la tiene.
    expect(await incluye('PROMOTIONS', [fila('PLAN_PREMIUM', { stripe: true, entrada: 4 })])).toBe(false)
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
