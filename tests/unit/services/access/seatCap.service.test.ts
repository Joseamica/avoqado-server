/**
 * Free-plan seat cap (max 2 users per venue = active seats + pending invitations), with
 * grandfathering.
 *
 * Mocking strategy (mirrors the access test style):
 *   - prismaClient is fully mocked: venue.findUnique + staffVenue.count + invitation.count
 *     are the only reads seatCap.service makes directly.
 *   - basePlan.service is mocked so we can drive the venue's tier per test without
 *     wiring up venueFeature rows.
 */
// Planes libres (B4): sin contratos nuevos, el lector de hoy (el mock de prisma de este archivo no trae sus tablas).
const mockEstado = jest.fn(async (..._a: unknown[]) => ({ manda: { fuente: 'NINGUNO' }, obligacion: null }))
jest.mock('@/services/planesLibres/planQueManda', () => ({
  ...jest.requireActual('@/services/planesLibres/planQueManda'),
  contratosNuevosQueMandan: jest.fn(async () => new Map()),
  // Ola E r4: el estado común se lee UNA vez para todos los planes (la versión de cada uno sale de `ofertaDeLaTitular`, simulada).
  estadoDelPlan: (...a: unknown[]) => mockEstado(...a),
}))
// Coherencia #10: el interruptor de planes libres y la oferta vigente que lee el texto del tope (apagado y sin v2, como en develop).
let mockListos = false
jest.mock('@/services/billing/planesLibresListos', () => ({
  ...jest.requireActual('@/services/billing/planesLibresListos'),
  get PLANES_LIBRES_LISTOS() {
    return mockListos
  },
}))
const mockVigenteV2 = jest.fn(async (): Promise<unknown> => null)
jest.mock('@/services/billing/nombresDeLosPlanes', () => ({
  ...jest.requireActual('@/services/billing/nombresDeLosPlanes'),
  vigenteV2ParaMostrar: () => mockVigenteV2(),
}))
// Ola r3 #10: la versión con que la compra le vende a la titular su plan (`ofertaDeLaTitular`) y esa versión (`ofertaPorNumero`).
const mockTitular = jest.fn(async (_planId: string): Promise<number | null> => null)
jest.mock('@/services/planesLibres/pagoManual/cotizacion', () => ({
  ofertaDeLaTitular: (_db: unknown, _venueId: string, planId: string) => mockTitular(planId),
}))
const mockPorNumero = jest.fn()
jest.mock('@/services/billing/planOffer', () => ({
  ...jest.requireActual('@/services/billing/planOffer'),
  ofertaPorNumero: (n: number) => mockPorNumero(n),
}))
jest.mock('../../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    venue: { findUnique: jest.fn() },
    staffVenue: { count: jest.fn() },
    invitation: { count: jest.fn() },
    // Plan Básico (Task 3): ningún Básico vigente por default → el tope de Gratis.
    hybridContract: { findMany: jest.fn().mockResolvedValue([]) },
  },
}))
jest.mock('../../../../src/services/access/basePlan.service', () => ({
  __esModule: true,
  getVenueBaseTier: jest.fn(),
}))

import { InvitationStatus, StaffRole } from '@prisma/client'
import prisma from '../../../../src/utils/prismaClient'
import { getVenueBaseTier } from '../../../../src/services/access/basePlan.service'
import {
  getVenueSeatCap,
  topeYContrato,
  getActiveSeatCount,
  getPendingInvitationCount,
  canAddSeat,
  assertCanAddSeat,
  FREE_TIER_SEAT_CAP,
  SEAT_CAP_REACHED_CODE,
} from '../../../../src/services/access/seatCap.service'
import { ForbiddenError } from '../../../../src/errors/AppError'
import { contratosNuevosQueMandan } from '@/services/planesLibres/planQueManda'

const findUnique = (prisma as any).venue.findUnique as jest.Mock
const count = (prisma as any).staffVenue.count as jest.Mock
const inviteCount = (prisma as any).invitation.count as jest.Mock
const baseTier = getVenueBaseTier as jest.Mock

beforeEach(() => {
  jest.clearAllMocks()
  // Default: no pending invitations. Individual tests override via `pending`.
  inviteCount.mockResolvedValue(0)
})

/**
 * Configure the venue's exempt flag + entitled tier + ACTIVE seat count + PENDING invite count.
 * `seats` = active StaffVenue rows; `pending` = outstanding invitations (defaults to 0 so the
 * existing assertions that pass `seats` as the full usage keep their meaning).
 */
function setup(opts: { exempt: boolean; tier: 'PRO' | 'PREMIUM' | null; seats: number; pending?: number }) {
  findUnique.mockResolvedValue({ seatCapExempt: opts.exempt })
  baseTier.mockResolvedValue(opts.tier)
  count.mockResolvedValue(opts.seats)
  inviteCount.mockResolvedValue(opts.pending ?? 0)
}

describe('getVenueSeatCap', () => {
  it('exempt (grandfathered) venue → null (unlimited), tier never consulted', async () => {
    setup({ exempt: true, tier: null, seats: 99 })
    expect(await getVenueSeatCap('v')).toBeNull()
    expect(baseTier).not.toHaveBeenCalled()
  })

  it('Free non-exempt venue → cap = FREE_TIER_SEAT_CAP (2)', async () => {
    setup({ exempt: false, tier: null, seats: 0 })
    expect(await getVenueSeatCap('v')).toBe(FREE_TIER_SEAT_CAP)
    expect(FREE_TIER_SEAT_CAP).toBe(2)
  })

  it('Pro venue → null (unlimited)', async () => {
    setup({ exempt: false, tier: 'PRO', seats: 50 })
    expect(await getVenueSeatCap('v')).toBeNull()
  })

  it('Premium venue → null (unlimited)', async () => {
    setup({ exempt: false, tier: 'PREMIUM', seats: 50 })
    expect(await getVenueSeatCap('v')).toBeNull()
  })

  it('unknown venue → null (fail open), tier never consulted', async () => {
    findUnique.mockResolvedValue(null)
    expect(await getVenueSeatCap('missing')).toBeNull()
    expect(baseTier).not.toHaveBeenCalled()
  })
})

describe('getActiveSeatCount', () => {
  it('counts active, non-SUPERADMIN StaffVenue rows for the venue', async () => {
    count.mockResolvedValue(3)
    const n = await getActiveSeatCount('v')
    expect(n).toBe(3)
    expect(count).toHaveBeenCalledWith({
      where: { venueId: 'v', active: true, role: { not: StaffRole.SUPERADMIN } },
    })
  })

  it('SUPERADMIN rows are excluded from the cap count (where filter proves it)', async () => {
    // The count query filters role != SUPERADMIN, so support seats never count.
    count.mockResolvedValue(2)
    await getActiveSeatCount('v')
    const where = count.mock.calls[0][0].where
    expect(where.role).toEqual({ not: StaffRole.SUPERADMIN })
    expect(where.active).toBe(true)
  })
})

describe('getPendingInvitationCount', () => {
  it('counts PENDING, not-yet-expired, non-SUPERADMIN invites for the venue', async () => {
    inviteCount.mockResolvedValue(3)
    const n = await getPendingInvitationCount('v')
    expect(n).toBe(3)
    const where = inviteCount.mock.calls[0][0].where
    expect(where.venueId).toBe('v')
    expect(where.status).toBe(InvitationStatus.PENDING)
    expect(where.role).toEqual({ not: StaffRole.SUPERADMIN })
    // expired-but-pending must not count → filters expiresAt > now
    expect(where.expiresAt.gt).toBeInstanceOf(Date)
    // no exclusion by default
    expect(where.id).toBeUndefined()
  })

  it('excludeInvitationId drops one specific invite from the count (off-by-one guard for accept)', async () => {
    inviteCount.mockResolvedValue(0)
    await getPendingInvitationCount('v', { excludeInvitationId: 'inv-being-accepted' })
    const where = inviteCount.mock.calls[0][0].where
    expect(where.id).toEqual({ not: 'inv-being-accepted' })
  })
})

describe('canAddSeat', () => {
  it('exempt venue → always allowed (cap null), reports active+pending breakdown', async () => {
    setup({ exempt: true, tier: null, seats: 47, pending: 3 })
    expect(await canAddSeat('v')).toEqual({ allowed: true, cap: null, current: 50, active: 47, pending: 3 })
  })

  it('Free venue at 1 active + 0 pending → allowed (1 < 2)', async () => {
    setup({ exempt: false, tier: null, seats: 1, pending: 0 })
    expect(await canAddSeat('v')).toEqual({ allowed: true, cap: 2, current: 1, active: 1, pending: 0 })
  })

  it('Free venue at 1 active + 1 pending → blocked (1+1 = cap)', async () => {
    setup({ exempt: false, tier: null, seats: 1, pending: 1 })
    expect(await canAddSeat('v')).toEqual({ allowed: false, cap: 2, current: 2, active: 1, pending: 1 })
  })

  it('Free venue at 2 active + 0 pending → blocked (2 is the cap)', async () => {
    setup({ exempt: false, tier: null, seats: 2, pending: 0 })
    expect(await canAddSeat('v')).toEqual({ allowed: false, cap: 2, current: 2, active: 2, pending: 0 })
  })

  it('Free venue over cap (2 active + 2 pending) → blocked', async () => {
    setup({ exempt: false, tier: null, seats: 2, pending: 2 })
    expect(await canAddSeat('v')).toEqual({ allowed: false, cap: 2, current: 4, active: 2, pending: 2 })
  })

  it('excludeInvitationId is threaded into the pending count (accept-time path)', async () => {
    setup({ exempt: false, tier: null, seats: 1, pending: 0 })
    await canAddSeat('v', { excludeInvitationId: 'inv-1' })
    expect(inviteCount.mock.calls[0][0].where.id).toEqual({ not: 'inv-1' })
  })

  it('Pro venue → unlimited, allowed regardless of seat + pending count', async () => {
    setup({ exempt: false, tier: 'PRO', seats: 100, pending: 5 })
    expect(await canAddSeat('v')).toEqual({ allowed: true, cap: null, current: 105, active: 100, pending: 5 })
  })
})

describe('assertCanAddSeat', () => {
  it('no-op for exempt venue, even with many pending invites', async () => {
    setup({ exempt: true, tier: null, seats: 99, pending: 99 })
    await expect(assertCanAddSeat('v', { db: prisma })).resolves.toBeUndefined()
  })

  it('no-op for Pro/Premium venue, even with many pending invites', async () => {
    setup({ exempt: false, tier: 'PREMIUM', seats: 99, pending: 99 })
    await expect(assertCanAddSeat('v', { db: prisma })).resolves.toBeUndefined()
  })

  it('no-op for Free venue under the cap (1 active + 0 pending)', async () => {
    setup({ exempt: false, tier: null, seats: 1, pending: 0 })
    await expect(assertCanAddSeat('v', { db: prisma })).resolves.toBeUndefined()
  })

  it("THROWS for a Free venue at 1 active + 1 pending (the founder bug: can't send a 2nd invite)", async () => {
    setup({ exempt: false, tier: null, seats: 1, pending: 1 })
    await expect(assertCanAddSeat('v', { db: prisma })).rejects.toMatchObject({
      statusCode: 403,
      code: SEAT_CAP_REACHED_CODE,
    })
  })

  it('throws SEAT_CAP_REACHED (403) for a Free venue at 2 active + 0 pending', async () => {
    setup({ exempt: false, tier: null, seats: 2, pending: 0 })
    await expect(assertCanAddSeat('v', { db: prisma })).rejects.toMatchObject({
      statusCode: 403,
      code: SEAT_CAP_REACHED_CODE,
    })
  })

  it('off-by-one guard: at accept, excluding the invite being accepted keeps a legit accept allowed', async () => {
    // 1 active (the OWNER) + the single invite this person is accepting (still PENDING right now).
    // Without the exclusion this would be 1 + 1 = cap → wrongly blocked. With excludeInvitationId
    // the pending count drops to 0 → 1 < 2 → allowed.
    setup({ exempt: false, tier: null, seats: 1, pending: 0 }) // inviteCount mocked to honor the exclusion → 0
    await expect(assertCanAddSeat('v', { db: prisma, excludeInvitationId: 'inv-being-accepted' })).resolves.toBeUndefined()
    expect(inviteCount.mock.calls[0][0].where.id).toEqual({ not: 'inv-being-accepted' })
  })

  it('thrown error is a ForbiddenError with a Spanish, user-facing message naming the cap + pending invites', async () => {
    setup({ exempt: false, tier: null, seats: 1, pending: 1 })
    let err: any
    try {
      await assertCanAddSeat('v', { db: prisma })
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(ForbiddenError)
    expect(err.message).toContain('límite de 2 usuarios del plan Gratis')
    expect(err.message).toContain('invitaciones pendientes')
    expect(err.message).toContain('Mejora a Pro')
  })
})

// Codex P5 r2 #4: quien da acceso a todas las sucursales a la vez necesita saber CUÁL está llena.
describe('assertCanAddSeat con el nombre de la sucursal: el mensaje la nombra; sin él, el de hoy letra por letra', () => {
  const mandan = contratosNuevosQueMandan as jest.Mock
  const basicos = (prisma as any).hybridContract.findMany as jest.Mock
  afterEach(() => {
    mandan.mockReset().mockResolvedValue(new Map())
    basicos.mockReset().mockResolvedValue([])
  })

  it.each([
    [
      'Gratis',
      2,
      () => undefined,
      'Llegaste al límite de 2 usuarios del plan Gratis (incluye invitaciones pendientes). Mejora a Pro para agregar usuarios ilimitados.',
      '«Centro» llegó al límite de 2 usuarios del plan Gratis (incluye invitaciones pendientes). Mejora a Pro para agregar usuarios ilimitados.',
    ],
    [
      'el Plan Básico de hoy',
      5,
      () => basicos.mockResolvedValue([{ venueId: 'v', publication: { definition: { basicPlan: true, seatCap: 5 } } }]),
      'Llegaste al límite de 5 usuarios de tu Plan Básico (incluye invitaciones pendientes). Mejora a Pro para agregar usuarios ilimitados.',
      '«Centro» llegó al límite de 5 usuarios de su Plan Básico (incluye invitaciones pendientes). Mejora a Pro para agregar usuarios ilimitados.',
    ],
    [
      'un contrato nuevo',
      3,
      () => {
        findUnique.mockResolvedValue({ seatCapExempt: false, conContratosNuevos: true })
        mandan.mockResolvedValue(new Map([['v', { fuente: 'HIBRIDO', contratoId: 'cc', seatCap: 3, planName: 'Crece' }]]))
      },
      'Llegaste al límite de 3 usuarios de tu plan Crece (incluye invitaciones pendientes). Mejora tu plan para agregar más usuarios.',
      '«Centro» llegó al límite de 3 usuarios de su plan Crece (incluye invitaciones pendientes). Mejora tu plan para agregar más usuarios.',
    ],
  ])('%s', async (_plan, seats, preparar, deHoy, conNombre) => {
    setup({ exempt: false, tier: null, seats })
    preparar()
    const lleno = { statusCode: 403, code: SEAT_CAP_REACHED_CODE }
    await expect(assertCanAddSeat('v', { db: prisma })).rejects.toMatchObject({ ...lleno, message: deHoy })
    await expect(assertCanAddSeat('v', { db: prisma, sucursal: 'Centro' })).rejects.toMatchObject({ ...lleno, message: conNombre })
  })
})

describe('topeYContrato (C1, r9 #6): el tope y el contrato nuevo que lo dio, sin otra consulta', () => {
  const nuevo = { fuente: 'LOCAL', contratoId: 'ccontrato', seatCap: 3, planName: 'Crece' }
  const mandan = contratosNuevosQueMandan as jest.Mock

  it('con un contrato nuevo que manda: su tope y el contrato, con las mismas lecturas que getVenueSeatCap', async () => {
    findUnique.mockResolvedValue({ seatCapExempt: false, conContratosNuevos: true })
    mandan.mockResolvedValue(new Map([['v', nuevo]]))
    expect(await topeYContrato('v', prisma as never)).toEqual({ cap: 3, nuevo })
    const lecturas = [findUnique.mock.calls.length, mandan.mock.calls.length]
    expect(await getVenueSeatCap('v')).toBe(3)
    expect([findUnique.mock.calls.length, mandan.mock.calls.length]).toEqual(lecturas.map(n => n * 2))
    expect(baseTier).not.toHaveBeenCalled()
  })

  it('regresión: sin la marca, el tope de hoy y sin contrato (ni se pregunta por él)', async () => {
    mandan.mockClear()
    setup({ exempt: false, tier: null, seats: 0 })
    expect(await topeYContrato('v', prisma as never)).toEqual({ cap: FREE_TIER_SEAT_CAP })
    expect(mandan).not.toHaveBeenCalled()
  })
})

// Coherencia B1 r1 #10: con una v2 y el interruptor prendido, el texto del tope nombra el primer plan a la venta (por rango) que da
// más usuarios, con la oferta que ya lee `src/mcp/planGate.ts`; apagado o con la v1, el texto de hoy.
describe('coherencia #10: el plan que sube el tope', () => {
  const { definicionV2DePrueba } = jest.requireActual<typeof import('@tests/__helpers__/planOfferFixtures')>(
    '@tests/__helpers__/planOfferFixtures',
  )
  const DE_HOY =
    'Llegaste al límite de 2 usuarios del plan Gratis (incluye invitaciones pendientes). Mejora a Pro para agregar usuarios ilimitados.'
  const conV2 = (cambiar: (d: ReturnType<typeof definicionV2DePrueba>) => void = () => undefined) => {
    const d = definicionV2DePrueba()
    cambiar(d)
    mockVigenteV2.mockResolvedValue({ number: 4, definition: d })
  }
  const mensaje = async () => {
    setup({ exempt: false, tier: null, seats: 2, pending: 0 })
    return (await assertCanAddSeat('v', { db: prisma }).catch((e: Error) => e))!.message
  }
  afterEach(() => {
    mockListos = false
    mockVigenteV2.mockReset().mockResolvedValue(null)
  })

  it('prendido: el primer plan a la venta con más usuarios (Básico, hasta 3)', async () => {
    mockListos = true
    conV2()
    expect(await mensaje()).toBe(
      'Llegaste al límite de 2 usuarios del plan Gratis (incluye invitaciones pendientes). Mejora a Básico para tener hasta 3 usuarios.',
    )
  })

  it('(ola r6, K) prendido con Gratis renombrado: el tope dice el nombre publicado; apagado, el de hoy', async () => {
    conV2(d => {
      d.planes[0].displayName = 'Inicial'
    })
    expect(await mensaje()).toBe(DE_HOY)
    mockListos = true
    expect(await mensaje()).toBe(
      'Llegaste al límite de 2 usuarios del plan Inicial (incluye invitaciones pendientes). Mejora a Básico para tener hasta 3 usuarios.',
    )
  })

  it('prendido con Básico retirado y Pro renombrado: el nombre de la vigente, sin tope', async () => {
    mockListos = true
    conV2(d => {
      d.planes[1].estado = 'RETIRADO'
      d.planes[2].displayName = 'Pro Max'
    })
    expect(await mensaje()).toBe(
      'Llegaste al límite de 2 usuarios del plan Gratis (incluye invitaciones pendientes). Mejora a Pro Max para agregar usuarios ilimitados.',
    )
  })

  it('prendido sin ningún plan a la venta que suba el tope: «Escríbenos»', async () => {
    mockListos = true
    conV2(d => d.planes.slice(1).forEach(p => (p.estado = 'RETIRADO')))
    expect(await mensaje()).toBe(
      'Llegaste al límite de 2 usuarios del plan Gratis (incluye invitaciones pendientes). Escríbenos para agregar más usuarios.',
    )
  })

  it('apagado (aunque haya una v2) o con la v1: el texto de hoy, byte por byte', async () => {
    conV2(d => (d.planes[2].estado = 'RETIRADO'))
    expect(await mensaje()).toBe(DE_HOY)
    expect(mockVigenteV2).not.toHaveBeenCalled()
    mockListos = true
    mockVigenteV2.mockResolvedValue(null)
    expect(await mensaje()).toBe(DE_HOY)
    expect(mockTitular).not.toHaveBeenCalled()
  })

  // Ola r3 #10 (coherencia r2 #6): la titular de un Básico de 3 usuarios (su versión 3) cuando la vigente lo amplió a 5. La compra le
  // vende SU versión (3), así que «Mejora a Básico para tener hasta 5» no le sube nada: se le recomienda el siguiente que sí.
  describe('(ola r3 #10) como la compra se lo vendería a ELLA', () => {
    const SU_BASICO = { fuente: 'HIBRIDO', contratoId: 'cc', seatCap: 3, planName: 'Básico' }
    const mandan = contratosNuevosQueMandan as jest.Mock
    const suMensaje = async () => {
      setup({ exempt: false, tier: null, seats: 3, pending: 0 })
      findUnique.mockResolvedValue({ seatCapExempt: false, conContratosNuevos: true })
      mandan.mockResolvedValue(new Map([['v', SU_BASICO]]))
      return (await assertCanAddSeat('v', { db: prisma }).catch((e: Error) => e))!.message
    }
    beforeEach(() => {
      mockListos = true
      conV2(d => (d.planes[1].usuarios = 5))
      mockTitular.mockReset().mockImplementation(async planId => (planId === 'BASICO_2' ? 3 : null))
      mockPorNumero.mockReset().mockImplementation(async (n: number) => ({ number: n, definition: definicionV2DePrueba() }))
    })
    afterEach(() => mandan.mockReset().mockResolvedValue(new Map()))

    it('nunca su mismo plan si su versión no le sube el tope: el siguiente (Pro, sin límite)', async () => {
      expect(await suMensaje()).toBe(
        'Llegaste al límite de 3 usuarios de tu plan Básico (incluye invitaciones pendientes). Mejora a Pro para agregar usuarios ilimitados.',
      )
      expect(mockPorNumero).toHaveBeenCalledWith(3)
      expect(mockEstado).toHaveBeenCalledTimes(1)
    })

    it('sin otro plan a la venta que le suba: «Escríbenos», nunca Gratis ni su mismo plan', async () => {
      conV2(d => {
        d.planes[0].usuarios = 10
        d.planes[1].usuarios = 5
        d.planes.slice(2).forEach(p => (p.estado = 'RETIRADO'))
      })
      expect(await suMensaje()).toBe(
        'Llegaste al límite de 3 usuarios de tu plan Básico (incluye invitaciones pendientes). Escríbenos para agregar más usuarios.',
      )
    })

    it('si no es titular de ese plan, la vigente como hasta hoy (Básico, hasta 5)', async () => {
      mockTitular.mockResolvedValue(null)
      expect(await suMensaje()).toBe(
        'Llegaste al límite de 3 usuarios de tu plan Básico (incluye invitaciones pendientes). Mejora a Básico para tener hasta 5 usuarios.',
      )
    })
  })
})
