/**
 * Pro→Free DOWNGRADE seat reconciliation ("choose who stays").
 *
 * Mocking strategy (mirrors planState.service / seatCap.service tests):
 *   - prismaClient is fully mocked via the shared __helpers__/setup mock (prismaMock).
 *   - planState.service.cancelPlan is mocked (we assert it's called to schedule the
 *     cancel-at-period-end; we don't exercise the real Stripe flip here — that's planState's
 *     own test).
 *   - seatCap.service.getActiveSeatCount is mocked so we drive the current seat count per test
 *     without wiring counts; FREE_TIER_SEAT_CAP (2) is used as the real constant.
 *   - stripe.service.retrievePlanSubscription is mocked for the period-end fallback path.
 */
import { prismaMock } from '../../../__helpers__/setup'
import { InvitationStatus, StaffRole } from '@prisma/client'
import logger from '@/config/logger'
import { BadRequestError } from '@/errors/AppError'

// Ola r6 (K): el nombre publicado de Gratis, con el interruptor y una v2.
let mockListos = false
jest.mock('@/services/billing/planesLibresListos', () => ({
  get PLANES_LIBRES_LISTOS() {
    return mockListos
  },
}))
const mockVigenteV2 = jest.fn(async (): Promise<unknown> => null)
jest.mock('@/services/billing/nombresDeLosPlanes', () => ({
  ...jest.requireActual('@/services/billing/nombresDeLosPlanes'),
  vigenteV2ParaMostrar: () => mockVigenteV2(),
}))
jest.mock('@/services/dashboard/planState.service', () => ({
  __esModule: true,
  cancelPlan: jest.fn(),
  getPlanState: jest.fn(),
}))
jest.mock('@/services/access/seatCap.service', () => {
  const actual = jest.requireActual('@/services/access/seatCap.service')
  // getVenueSeatCap stays REAL by default (getVenueSeatStatus tests need it); the execute tests drive it.
  const getVenueSeatCap = jest.fn(actual.getVenueSeatCap)
  // Planes libres B3: the cap is now re-read INSIDE the transaction by topeDeUsuarios; with no new contracts it answers
  // getVenueSeatCap, so it delegates to the same driven mock (call shape changed, behavior did not).
  const topeDeUsuarios = jest.fn((venueId: string) => getVenueSeatCap(venueId))
  return { __esModule: true, ...actual, getActiveSeatCount: jest.fn(), getVenueSeatCap, topeDeUsuarios }
})
// Planes libres B3: no new contracts in these tests.
jest.mock('@/services/planesLibres/planQueManda', () => ({
  ...jest.requireActual('@/services/planesLibres/planQueManda'),
  contratosNuevosQueMandan: jest.fn().mockResolvedValue(new Map()),
}))
jest.mock('@/services/stripe.service', () => ({
  __esModule: true,
  retrievePlanSubscription: jest.fn(),
}))

import * as planState from '@/services/dashboard/planState.service'
import { getActiveSeatCount, getVenueSeatCap } from '@/services/access/seatCap.service'
import { contratosNuevosQueMandan } from '@/services/planesLibres/planQueManda'
import * as planQueLeSirve from '@/services/planesLibres/planQueLeSirve'
import {
  getDowngradePreview,
  scheduleDowngradeToFree,
  executeSeatReconciliation,
  reactivateSeatCapSuspended,
  previewSeatCapReactivation,
  clearPendingReconciliation,
  getVenueSeatStatus,
  assertKeepSelection,
  ajustarEquipoEn,
  guardarQuienSeQueda,
} from '@/services/dashboard/seatReconciliation.service'

const cancelPlanMock = planState.cancelPlan as jest.Mock
const activeCountMock = getActiveSeatCount as jest.Mock

const future = new Date(Date.now() + 30 * 86400000)

/** A cap-counting StaffVenue row as returned by getCapCountingStaffVenues' select. */
function sv(id: string, role: StaffRole, overrides: Record<string, unknown> = {}) {
  return {
    id,
    staffId: `staff_${id}`,
    role,
    staff: { firstName: `F${id}`, lastName: `L${id}`, email: `${id}@x.com`, lastLoginAt: null },
    ...overrides,
  }
}

/** Default plan state returned by the mocked cancelPlan. */
function planStateResult(overrides: Record<string, unknown> = {}) {
  return {
    hasPlan: true,
    state: 'canceling',
    planTier: 'PRO',
    currentPeriodEnd: future.toISOString(),
    cancelAtPeriodEnd: true,
    stripeSubscriptionId: 'sub_123',
    ...overrides,
  }
}

describe('seatReconciliation.service', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    cancelPlanMock.mockResolvedValue(planStateResult())
    prismaMock.venue.update.mockResolvedValue({})
  })

  // ── getDowngradePreview ──────────────────────────────────────────────────────────────────
  describe('getDowngradePreview', () => {
    it('required=true when active seats exceed the cap; OWNER row flagged isOwner', async () => {
      const rows = [sv('o', StaffRole.OWNER), sv('a', StaffRole.MANAGER), sv('b', StaffRole.WAITER)]
      prismaMock.staffVenue.findMany.mockResolvedValue(rows)
      prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'o', staffId: 'staff_o' }) // owner lookup
      activeCountMock.mockResolvedValue(3)

      const preview = await getDowngradePreview('venue_1')
      expect(preview.required).toBe(true)
      expect(preview.cap).toBe(2)
      expect(preview.keepMax).toBe(2)
      expect(preview.currentActive).toBe(3)
      expect(preview.staff).toHaveLength(3)
      expect(preview.staff.find(s => s.staffVenueId === 'o')?.isOwner).toBe(true)
      expect(preview.staff.find(s => s.staffVenueId === 'a')?.isOwner).toBe(false)
    })

    it('required=false when active seats are at/under the cap', async () => {
      prismaMock.staffVenue.findMany.mockResolvedValue([sv('o', StaffRole.OWNER), sv('a', StaffRole.MANAGER)])
      prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'o', staffId: 'staff_o' })
      activeCountMock.mockResolvedValue(2)

      const preview = await getDowngradePreview('venue_1')
      expect(preview.required).toBe(false)
    })

    it('B2-S2 (Codex d3 plan r2 H8): con el tope de un plan v2, contra ESE tope; sin tope (null), nunca pide elegir', async () => {
      prismaMock.staffVenue.findMany.mockResolvedValue([sv('o', StaffRole.OWNER), sv('a', StaffRole.MANAGER), sv('b', StaffRole.WAITER)])
      prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'o', staffId: 'staff_o' })
      activeCountMock.mockResolvedValue(3)
      expect(await getDowngradePreview('venue_1', 3)).toMatchObject({ required: false, cap: 3, keepMax: 3, currentActive: 3 })
      expect(await getDowngradePreview('venue_1', 2)).toMatchObject({ required: true, cap: 2, keepMax: 2 })
      expect(await getDowngradePreview('venue_1', null)).toMatchObject({ required: false, cap: 3, keepMax: 3, currentActive: 3 })
    })

    it('B2-S2 (r3 H7): guardarQuienSeQueda valida contra Gratis, guarda la selección con su fecha y, si caben todos, no guarda nada', async () => {
      prismaMock.staffVenue.findMany.mockResolvedValue([sv('o', StaffRole.OWNER), sv('a', StaffRole.MANAGER), sv('b', StaffRole.WAITER)])
      prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'o', staffId: 'staff_o' })
      const cuando = new Date('2027-01-07T18:00:00.000Z')
      activeCountMock.mockResolvedValue(2)
      await guardarQuienSeQueda(prismaMock as any, 'venue_1', ['o', 'a'], cuando, 0)
      expect(prismaMock.venue.update).not.toHaveBeenCalled()
      activeCountMock.mockResolvedValue(3)
      await expect(guardarQuienSeQueda(prismaMock as any, 'venue_1', ['a', 'b'], cuando, 0)).rejects.toMatchObject({ statusCode: 400 })
      await expect(guardarQuienSeQueda(prismaMock as any, 'venue_1', ['o', 'a', 'b'], cuando, 0)).rejects.toMatchObject({
        statusCode: 400,
      })
      expect(prismaMock.venue.update).not.toHaveBeenCalled()
      // Dirección b2-s2 r3 (Codex r6): se guarda con cuántos pagos llevaba el negocio al elegir, sin nada que deshacer después.
      await guardarQuienSeQueda(prismaMock as any, 'venue_1', ['o', 'a', 'o'], cuando, 3)
      expect(prismaMock.venue.update).toHaveBeenCalledWith({
        where: { id: 'venue_1' },
        data: {
          pendingSeatReconciliation: expect.objectContaining({
            keepStaffVenueIds: ['o', 'a'],
            scheduledFor: cuando.toISOString(),
            ligadaA: { pagos: 3 },
          }),
        },
      })
    })

    it('maps lastLoginAt → lastActiveAt ISO (null when never logged in)', async () => {
      const loggedIn = new Date('2026-01-01T00:00:00.000Z')
      prismaMock.staffVenue.findMany.mockResolvedValue([
        sv('o', StaffRole.OWNER, { staff: { firstName: 'A', lastName: 'B', email: 'o@x.com', lastLoginAt: loggedIn } }),
        sv('a', StaffRole.WAITER),
      ])
      prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'o', staffId: 'staff_o' })
      activeCountMock.mockResolvedValue(2)

      const preview = await getDowngradePreview('venue_1')
      expect(preview.staff.find(s => s.staffVenueId === 'o')?.lastActiveAt).toBe(loggedIn.toISOString())
      expect(preview.staff.find(s => s.staffVenueId === 'a')?.lastActiveAt).toBeNull()
    })
  })

  // ── scheduleDowngradeToFree ──────────────────────────────────────────────────────────────
  describe('scheduleDowngradeToFree', () => {
    function overCapSetup() {
      prismaMock.staffVenue.findMany.mockResolvedValue([sv('o', StaffRole.OWNER), sv('a', StaffRole.MANAGER), sv('b', StaffRole.WAITER)])
      prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'o', staffId: 'staff_o' }) // owner
      activeCountMock.mockResolvedValue(3) // over cap (2)
    }

    it('over cap: schedules cancel-at-period-end and persists the selection', async () => {
      overCapSetup()
      const result = await scheduleDowngradeToFree('venue_1', ['o', 'a'])

      expect(cancelPlanMock).toHaveBeenCalledWith('venue_1', {})
      // Persisted pending selection with the period end + selection.
      const updateArg = prismaMock.venue.update.mock.calls[0][0]
      expect(updateArg.where).toEqual({ id: 'venue_1' })
      const pending = updateArg.data.pendingSeatReconciliation
      expect(pending.keepStaffVenueIds).toEqual(['o', 'a'])
      expect(pending.scheduledFor).toBe(future.toISOString())
      expect(typeof pending.createdAt).toBe('string')
      expect(result.state).toBe('canceling')
    })

    it('rejects when the OWNER is not in the keep list', async () => {
      overCapSetup()
      await expect(scheduleDowngradeToFree('venue_1', ['a', 'b'])).rejects.toThrow(BadRequestError)
      await expect(scheduleDowngradeToFree('venue_1', ['a', 'b'])).rejects.toThrow('propietario debe conservar')
      expect(cancelPlanMock).not.toHaveBeenCalled()
    })

    it('rejects when more than the cap (2) are selected', async () => {
      overCapSetup()
      await expect(scheduleDowngradeToFree('venue_1', ['o', 'a', 'b'])).rejects.toThrow('Solo puedes conservar 2')
      expect(cancelPlanMock).not.toHaveBeenCalled()
    })

    it('rejects a StaffVenue id that is not an active seat of THIS venue', async () => {
      overCapSetup()
      await expect(scheduleDowngradeToFree('venue_1', ['o', 'foreign'])).rejects.toThrow('no pertenece a esta sucursal')
      expect(cancelPlanMock).not.toHaveBeenCalled()
    })

    it('rejects an empty selection while over cap (selection required)', async () => {
      overCapSetup()
      await expect(scheduleDowngradeToFree('venue_1', [])).rejects.toThrow('Debes elegir')
      expect(cancelPlanMock).not.toHaveBeenCalled()
    })

    it('under cap: empty selection allowed (skip), still schedules cancel and persists empty keep', async () => {
      prismaMock.staffVenue.findMany.mockResolvedValue([sv('o', StaffRole.OWNER), sv('a', StaffRole.WAITER)])
      prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'o', staffId: 'staff_o' })
      activeCountMock.mockResolvedValue(2) // at cap → no selection needed

      const result = await scheduleDowngradeToFree('venue_1', [])
      expect(cancelPlanMock).toHaveBeenCalledWith('venue_1', {})
      expect(prismaMock.venue.update.mock.calls[0][0].data.pendingSeatReconciliation.keepStaffVenueIds).toEqual([])
      expect(result.state).toBe('canceling')
    })

    it('rejects when over cap but the venue has no active OWNER', async () => {
      prismaMock.staffVenue.findMany.mockResolvedValue([sv('a', StaffRole.MANAGER), sv('b', StaffRole.WAITER), sv('c', StaffRole.CASHIER)])
      prismaMock.staffVenue.findFirst.mockResolvedValue(null) // no owner
      activeCountMock.mockResolvedValue(3)
      await expect(scheduleDowngradeToFree('venue_1', ['a', 'b'])).rejects.toThrow('no tiene un propietario')
      expect(cancelPlanMock).not.toHaveBeenCalled()
    })

    it('forwards the owner reason and the actor to cancelPlan', async () => {
      overCapSetup()
      await scheduleDowngradeToFree('venue_1', ['o', 'a'], { reason: 'TOO_EXPENSIVE', comment: 'Caro', staffId: 'staff_o' })
      expect(cancelPlanMock).toHaveBeenCalledWith('venue_1', { reason: 'TOO_EXPENSIVE', comment: 'Caro', staffId: 'staff_o' })
    })
  })

  describe('assertKeepSelection: a "who stays" choice carried by the hybrid checkout', () => {
    beforeEach(() => {
      prismaMock.staffVenue.findMany.mockResolvedValue([sv('o', StaffRole.OWNER), sv('a', StaffRole.MANAGER), sv('b', StaffRole.WAITER)])
      prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'o', staffId: 'staff_o' })
    })

    it('accepts the owner plus one more', async () => {
      await expect(assertKeepSelection('venue_1', ['o', 'a'])).resolves.toBeUndefined()
    })

    it.each([
      [['o', 'a', 'b'], 'Solo puedes conservar 2'],
      [['o', 'foreign'], 'no pertenece a esta sucursal'],
      [['a', 'b'], 'propietario debe conservar'],
    ])('rejects %j', async (keep, message) => {
      await expect(assertKeepSelection('venue_1', keep)).rejects.toThrow(message)
    })

    it('rejects when the venue has no owner', async () => {
      prismaMock.staffVenue.findFirst.mockResolvedValue(null)
      await expect(assertKeepSelection('venue_1', ['a'])).rejects.toThrow('no tiene un propietario')
    })

    it("(ola r7, D) against the v2 plan's cap when given: a plan of 3 keeps 3; a fourth is «tu nuevo plan»; no cap keeps all", async () => {
      await expect(assertKeepSelection('venue_1', ['o', 'a', 'b'], 3)).resolves.toBeUndefined()
      prismaMock.staffVenue.findMany.mockResolvedValue([
        sv('o', StaffRole.OWNER),
        sv('a', StaffRole.MANAGER),
        sv('b', StaffRole.WAITER),
        sv('c', StaffRole.WAITER),
      ])
      await expect(assertKeepSelection('venue_1', ['o', 'a', 'b', 'c'], 3)).rejects.toThrow(
        'Solo puedes conservar 3 usuarios en tu nuevo plan.',
      )
      await expect(assertKeepSelection('venue_1', ['o', 'a', 'b', 'c'], Infinity)).resolves.toBeUndefined()
    })

    it('(ola r7 ronda 1, M2) a paid v2 plan whose cap is 2 is «tu nuevo plan», never «el plan Gratis»; without a v2 cap, today', async () => {
      await expect(assertKeepSelection('venue_1', ['o', 'a', 'b'], 2)).rejects.toThrow('Solo puedes conservar 2 usuarios en tu nuevo plan.')
      await expect(assertKeepSelection('venue_1', ['o', 'a', 'b'])).rejects.toThrow('Solo puedes conservar 2 usuarios en el plan Gratis.')
    })

    it("(ola r6, K) names Free as the current version publishes it with the switch on and a v2; off or v1, today's text", async () => {
      const { definicionV2DePrueba } = jest.requireActual<typeof import('@tests/__helpers__/planOfferFixtures')>(
        '@tests/__helpers__/planOfferFixtures',
      )
      const d = definicionV2DePrueba()
      d.planes.find(p => p.id === 'FREE')!.displayName = 'Inicial'
      mockVigenteV2.mockResolvedValue({ number: 4, definition: d })
      try {
        await expect(assertKeepSelection('venue_1', ['o', 'a', 'b'])).rejects.toThrow('Solo puedes conservar 2 usuarios en el plan Gratis.')
        expect(mockVigenteV2).not.toHaveBeenCalled()
        mockListos = true
        await expect(assertKeepSelection('venue_1', ['o', 'a', 'b'])).rejects.toThrow(
          'Solo puedes conservar 2 usuarios en el plan Inicial.',
        )
        mockVigenteV2.mockResolvedValue(null)
        await expect(assertKeepSelection('venue_1', ['o', 'a', 'b'])).rejects.toThrow('Solo puedes conservar 2 usuarios en el plan Gratis.')
      } finally {
        mockListos = false
        mockVigenteV2.mockReset().mockResolvedValue(null)
      }
    })
  })

  // ── executeSeatReconciliation ────────────────────────────────────────────────────────────
  // Runs when the paid plan ACTUALLY ends. Rule (founder, 2026-09-27 — Shopify's model): whoever doesn't fit in the
  // Free cap is deactivated automatically, pending invitations first (most recent first), then the users inactive the
  // longest (never-logged-in first). The owner's explicit "who stays" choice goes first; the OWNER always stays.
  describe('executeSeatReconciliation', () => {
    const capMock = getVenueSeatCap as jest.Mock
    const at = (iso: string | null) => (iso ? new Date(iso) : null)
    /** A cap-counting StaffVenue row with a last-login date. */
    const seat = (id: string, role: StaffRole, lastLoginAt: string | null) =>
      sv(id, role, { staff: { firstName: `F${id}`, lastName: `L${id}`, email: `${id}@x.com`, lastLoginAt: at(lastLoginAt) } })
    const pendingWith = (keepStaffVenueIds: string[]) => ({
      pendingSeatReconciliation: { keepStaffVenueIds, scheduledFor: future.toISOString(), createdAt: '' },
    })
    const deactivatedIds = () => prismaMock.staffVenue.updateMany.mock.calls[0]?.[0]?.where?.id?.in

    /** The pending invitations the trim can take (`FOR UPDATE SKIP LOCKED`, oldest first); the other raw reads return nothing. */
    let tomables: string[] = []
    const sqlDe = (sql: unknown) => (Array.isArray(sql) ? sql.join('?') : String(sql))
    beforeEach(() => {
      capMock.mockResolvedValue(2) // dropped to Free
      prismaMock.staffVenue.updateMany.mockResolvedValue({ count: 0 })
      prismaMock.invitation.findMany.mockResolvedValue([])
      prismaMock.invitation.updateMany.mockResolvedValue({ count: 0 })
      tomables = []
      prismaMock.$queryRaw.mockImplementation((async (sql: unknown) =>
        sqlDe(sql).includes('SKIP LOCKED') ? tomables.map(id => ({ id })) : []) as never)
    })
    afterEach(() => capMock.mockImplementation(jest.requireActual('@/services/access/seatCap.service').getVenueSeatCap))

    // C12 (Codex b1b r1 #12): a courtesy saved while this waited for the locks starts AFTER a clock read before the wait; the
    // plan that governs is read with the time taken AFTER the locks.
    it('🔴 reads the cap with the time taken AFTER the locks, not before the wait', async () => {
      const antes = new Date('2026-12-08T10:00:00.000Z')
      const despues = new Date('2026-12-08T10:00:20.000Z')
      jest.useFakeTimers({ now: antes, doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] })
      try {
        prismaMock.$queryRaw.mockImplementation((async () => {
          jest.setSystemTime(despues) // the wait for the invitations / seat-cap lock
          return []
        }) as never)
        prismaMock.venue.findUnique.mockResolvedValue(pendingWith([]))
        prismaMock.staffVenue.findMany.mockResolvedValue([seat('o', StaffRole.OWNER, null)])
        // Codex b1b r25 #1: sin hora fijada; el tope lee la suya al hacerse, ya después de la espera (como develop).
        const horas: number[] = []
        capMock.mockImplementation(
          (async (_v: string, _db: unknown, ahora?: Date) => (horas.push((ahora ?? new Date()).getTime()), 2)) as never,
        )
        await executeSeatReconciliation('venue_1')
        // (venueId, tx, sin `ahora`; el lector ya es estricto por omisión: planes libres, ola 12)
        expect(capMock.mock.calls.at(-1)).toEqual(['venue_1', expect.anything()])
        expect(horas.at(-1)).toBe(despues.getTime())
      } finally {
        jest.useRealTimers()
        prismaMock.$queryRaw.mockReset()
      }
    })

    // Codex b1b r26: como develop, «Quién se queda» se lee DESPUÉS de las consultas del plan (una elección guardada mientras tanto cuenta).
    it('🔴 lee «Quién se queda» después de consultar si manda un Básico', async () => {
      prismaMock.venue.findUnique.mockResolvedValue(pendingWith([]))
      prismaMock.staffVenue.findMany.mockResolvedValue([seat('o', StaffRole.OWNER, null)])
      await executeSeatReconciliation('venue_1')
      const lecturaDeLaEleccion = prismaMock.venue.findUnique.mock.invocationCallOrder.at(-1)!
      expect(prismaMock.hybridContract.findMany.mock.invocationCallOrder.at(-1)).toBeLessThan(lecturaDeLaEleccion)
    })

    // D8 parada 10 (a): la marca del negocio viaja en esa misma lectura; sólo con «sí» se pregunta si manda un contrato nuevo.
    it('🔴 sin la marca no pregunta por contratos nuevos (como develop); con ella, el contrato que manda ignora la selección', async () => {
      const { contratosNuevosQueMandan } = jest.requireMock('@/services/planesLibres/planQueManda')
      const equipo = [
        seat('o', StaffRole.OWNER, null),
        seat('a', StaffRole.MANAGER, '2026-09-01T12:00:00Z'),
        seat('b', StaffRole.WAITER, null),
      ]
      prismaMock.staffVenue.findMany.mockResolvedValue(equipo)
      prismaMock.staffVenue.updateMany.mockResolvedValue({ count: 1 })
      prismaMock.venue.findUnique.mockResolvedValue(pendingWith(['o', 'b']))
      await executeSeatReconciliation('venue_1')
      expect(contratosNuevosQueMandan).not.toHaveBeenCalled()
      expect(deactivatedIds()).toEqual(['a']) // la selección de la dueña

      prismaMock.staffVenue.updateMany.mockClear()
      contratosNuevosQueMandan.mockResolvedValueOnce(new Map([['venue_1', { fuente: 'LOCAL', seatCap: 2 }]]))
      prismaMock.venue.findUnique.mockResolvedValue({ ...pendingWith(['o', 'b']), conContratosNuevos: true })
      await executeSeatReconciliation('venue_1')
      expect(deactivatedIds()).toEqual(['b']) // la regla automática: manda otro plan
    })

    // Codex b1b r27 #1: como develop, «Quién se queda» se limpia ANTES de la bitácora (un guardado de la dueña en ese momento espera la
    // fila y queda).
    it('🔴 limpia «Quién se queda» antes de escribir la bitácora del recorte', async () => {
      prismaMock.venue.findUnique.mockResolvedValue(pendingWith(['o', 'a']))
      prismaMock.staffVenue.findMany.mockResolvedValue([
        seat('o', StaffRole.OWNER, null),
        seat('a', StaffRole.MANAGER, null),
        seat('b', StaffRole.WAITER, null),
      ])
      prismaMock.staffVenue.updateMany.mockResolvedValue({ count: 1 })
      await executeSeatReconciliation('venue_1')
      const limpia = prismaMock.venue.update.mock.invocationCallOrder[0]
      const bitacora = prismaMock.activityLog.create.mock.invocationCallOrder[0]
      expect(limpia).toBeDefined()
      expect(bitacora).toBeDefined()
      expect(limpia).toBeLessThan(bitacora)
    })

    it('explicit selection: deactivates exactly the non-kept seats (flagged for re-upgrade), never an OWNER, then clears the field', async () => {
      prismaMock.venue.findUnique.mockResolvedValue(pendingWith(['o', 'a']))
      prismaMock.staffVenue.findMany.mockResolvedValue([
        seat('o', StaffRole.OWNER, null),
        seat('a', StaffRole.MANAGER, null),
        seat('b', StaffRole.WAITER, null),
      ])
      prismaMock.staffVenue.updateMany.mockResolvedValue({ count: 1 })

      expect(await executeSeatReconciliation('venue_1')).toBe(1)

      const { where, data } = prismaMock.staffVenue.updateMany.mock.calls[0][0]
      expect(where).toMatchObject({ venueId: 'venue_1', active: true, id: { in: ['b'] } })
      expect(where.role).toEqual({ notIn: [StaffRole.SUPERADMIN, StaffRole.OWNER] })
      expect(data.active).toBe(false)
      expect(data.endDate).toBeInstanceOf(Date)
      expect(data.deactivatedBySeatCap).toBe(true) // a later re-upgrade reactivates exactly these rows
      expect(prismaMock.venue.update).toHaveBeenCalledWith({ where: { id: 'venue_1' }, data: { pendingSeatReconciliation: null } })
    })

    describe('dirección b2-s2 r3: una elección de «Quitar tarjeta» deja de valer sólo si ella pagó otra vez', () => {
      const ligada = (pagos: number) => ({
        pendingSeatReconciliation: { keepStaffVenueIds: ['o', 'a'], scheduledFor: future.toISOString(), createdAt: '', ligadaA: { pagos } },
      })
      /** Cuántos pagos lleva el negocio: prepagos + facturas pagadas de sus suscripciones con plan (una consulta exacta, Codex r7). */
      const pagos = (prepagos: number, periodos: number) => {
        prismaMock.contratoLocal.count.mockResolvedValue(prepagos)
        prismaMock.$queryRaw.mockImplementation((async (sql: unknown) =>
          sqlDe(sql).includes('"HybridPaymentPeriod"') ? [{ n: periodos }] : []) as never)
      }
      const conteoDePeriodos = () =>
        prismaMock.$queryRaw.mock.calls.map((c: unknown[]) => sqlDe(c[0])).find((q: string) => q.includes('"HybridPaymentPeriod"'))
      beforeEach(() => {
        prismaMock.staffVenue.findMany.mockResolvedValue([
          seat('o', StaffRole.OWNER, null),
          seat('a', StaffRole.MANAGER, '2026-01-01T00:00:00.000Z'),
          seat('b', StaffRole.WAITER, '2026-12-01T00:00:00.000Z'), // la más reciente: la que deja la regla automática
        ])
        prismaMock.staffVenue.updateMany.mockResolvedValue({ count: 1 })
        pagos(1, 1)
      })

      it('ningún pago nuevo desde que eligió: se aplica su elección (se queda Ana); cuenta prepagos y facturas pagadas de un plan', async () => {
        prismaMock.venue.findUnique.mockResolvedValue(ligada(2))
        await executeSeatReconciliation('venue_1')
        expect(deactivatedIds()).toEqual(['b'])
        expect(prismaMock.contratoLocal.count).toHaveBeenCalledWith({ where: { venueId: 'venue_1', tipo: 'PREPAGO' } })
        // Codex r7: exacta y sin tope, en la base: facturas pagadas de las suscripciones que tienen un contrato con plan.
        const sql = conteoDePeriodos()!
        expect(sql).toMatch(/COUNT\(\*\)/)
        expect(sql).toMatch(/"planId" IS NOT NULL/)
        expect(sql).not.toMatch(/LIMIT/i)
      })

      it('su tarjeta se renovó o pagó otro plan, aunque lo hubiera aceptado antes (Codex r4 #1, r5 #2): se ignora y gana la regla automática', async () => {
        prismaMock.venue.findUnique.mockResolvedValue(ligada(2))
        pagos(1, 2)
        await executeSeatReconciliation('venue_1')
        expect(deactivatedIds()).toEqual(['a'])
        // Igual se limpia: no vuelve a esperar.
        expect(prismaMock.venue.update).toHaveBeenCalledWith({ where: { id: 'venue_1' }, data: { pendingSeatReconciliation: null } })
      })

      it('Codex r6 #1: un prepago acortado por el SUPERADMIN y otro pago después (aunque termine antes): se ignora', async () => {
        prismaMock.venue.findUnique.mockResolvedValue(ligada(2))
        pagos(2, 1)
        await executeSeatReconciliation('venue_1')
        expect(deactivatedIds()).toEqual(['a'])
      })

      it('Codex r5 #1: otra compra de plan rechazada (su contrato existe, pero sin factura pagada): su elección vale', async () => {
        prismaMock.venue.findUnique.mockResolvedValue(ligada(2))
        pagos(1, 1) // la rechazada no tiene factura pagada: el conteo de la base no la ve
        await executeSeatReconciliation('venue_1')
        expect(deactivatedIds()).toEqual(['b'])
      })

      it('una elección sin liga (la bajada clásica de hoy) no pregunta nada y se aplica como hoy', async () => {
        prismaMock.venue.findUnique.mockResolvedValue(pendingWith(['o', 'a']))
        await executeSeatReconciliation('venue_1')
        expect(deactivatedIds()).toEqual(['b'])
        expect(conteoDePeriodos()).toBeUndefined()
      })
    })

    it('🔴 the plan is read again under the locks: a paid plan confirmed while the downgrade waited cuts nobody (Codex p2 #4)', async () => {
      capMock.mockResolvedValueOnce(2).mockResolvedValueOnce(null) // Gratis al llegar, Pro al tomar el candado
      prismaMock.venue.findUnique.mockResolvedValue(pendingWith([]))
      prismaMock.staffVenue.findMany.mockResolvedValue([
        seat('o', StaffRole.OWNER, null),
        seat('a', StaffRole.WAITER, null),
        seat('b', StaffRole.WAITER, null),
      ])

      expect(await executeSeatReconciliation('venue_1')).toBe(0)
      expect(prismaMock.staffVenue.updateMany).not.toHaveBeenCalled()
    })

    it('🔴 no selection was needed and the team still fits → nobody is deactivated, field cleared', async () => {
      prismaMock.venue.findUnique.mockResolvedValue(pendingWith([]))
      prismaMock.staffVenue.findMany.mockResolvedValue([seat('o', StaffRole.OWNER, null), seat('a', StaffRole.WAITER, null)])

      expect(await executeSeatReconciliation('venue_1')).toBe(0)
      expect(prismaMock.staffVenue.updateMany).not.toHaveBeenCalled()
      expect(prismaMock.venue.update).toHaveBeenCalledWith({ where: { id: 'venue_1' }, data: { pendingSeatReconciliation: null } })
    })

    it('🔴 the team grew after scheduling (no selection) → keeps the owner + the most recently active; never-logged-in go first', async () => {
      prismaMock.venue.findUnique.mockResolvedValue(pendingWith([]))
      prismaMock.staffVenue.findMany.mockResolvedValue([
        seat('o', StaffRole.OWNER, '2026-09-01T12:00:00Z'),
        seat('a', StaffRole.MANAGER, '2026-09-01T12:00:00Z'),
        seat('b', StaffRole.CASHIER, '2026-09-20T12:00:00Z'),
        seat('c', StaffRole.WAITER, null),
      ])

      await executeSeatReconciliation('venue_1')

      expect(deactivatedIds()).toEqual(['a', 'c']) // b logged in most recently and keeps the one free seat
    })

    it('🔴 the team grew after scheduling WITH a selection → whoever is outside the selection is deactivated', async () => {
      prismaMock.venue.findUnique.mockResolvedValue(pendingWith(['o', 'a']))
      prismaMock.staffVenue.findMany.mockResolvedValue([
        seat('o', StaffRole.OWNER, null),
        seat('a', StaffRole.MANAGER, null),
        seat('n', StaffRole.WAITER, '2026-09-26T12:00:00Z'),
      ])

      await executeSeatReconciliation('venue_1')

      expect(deactivatedIds()).toEqual(['n'])
    })

    it('🔴 ownership moved after scheduling → the new owner stays and the cap still holds (most recent of the selection keeps the seat)', async () => {
      prismaMock.venue.findUnique.mockResolvedValue(pendingWith(['x', 'a'])) // x was the owner when choosing
      prismaMock.staffVenue.findMany.mockResolvedValue([
        seat('y', StaffRole.OWNER, '2026-09-26T12:00:00Z'),
        seat('x', StaffRole.ADMIN, '2026-09-10T12:00:00Z'),
        seat('a', StaffRole.MANAGER, '2026-09-25T12:00:00Z'),
      ])

      await executeSeatReconciliation('venue_1')

      expect(deactivatedIds()).toEqual(['x'])
    })

    it('🔴 plan ended through a plain cancel (no downgrade record) → the same rule applies', async () => {
      prismaMock.venue.findUnique.mockResolvedValue({ pendingSeatReconciliation: null })
      prismaMock.staffVenue.findMany.mockResolvedValue([
        seat('o', StaffRole.OWNER, null),
        seat('a', StaffRole.MANAGER, '2026-09-25T12:00:00Z'),
        seat('b', StaffRole.WAITER, '2026-09-02T12:00:00Z'),
      ])

      await executeSeatReconciliation('venue_1')

      expect(deactivatedIds()).toEqual(['b'])
      expect(prismaMock.venue.update).not.toHaveBeenCalled() // nothing pending to clear
    })

    it('🔴 pending invitations lose their seat first, most recent first (the oldest keeps a free seat) (cortesía: ajustarEquipoEn)', async () => {
      prismaMock.staffVenue.findMany.mockResolvedValue([seat('o', StaffRole.OWNER, null)])
      tomables = ['inv_oldest', 'inv_2', 'inv_3']
      prismaMock.invitation.updateMany.mockResolvedValue({ count: 2 })

      await ajustarEquipoEn(prismaMock as never, 'venue_1', { cap: 2 })

      // One seat left after the owner: the oldest keeps it, the rest are revoked.
      const { where, data } = prismaMock.invitation.updateMany.mock.calls[0][0]
      expect(where).toEqual({ id: { in: ['inv_2', 'inv_3'] }, status: InvitationStatus.PENDING })
      expect(data).toEqual({ status: InvitationStatus.REVOKED })
      const lectura = prismaMock.$queryRaw.mock.calls.map((c: unknown[]) => sqlDe(c[0])).find((q: string) => q.includes('SKIP LOCKED'))!
      expect(lectura).toContain('ORDER BY "createdAt" ASC, "id" ASC')
      expect(lectura).toContain(`"role" <> 'SUPERADMIN'`)
      expect(prismaMock.staffVenue.updateMany).not.toHaveBeenCalled()
    })

    it('🔴 no seat left for invitations → every pending invitation it can take is revoked (cortesía: ajustarEquipoEn)', async () => {
      prismaMock.staffVenue.findMany.mockResolvedValue([seat('o', StaffRole.OWNER, null), seat('a', StaffRole.WAITER, null)])
      tomables = ['i1', 'i2']

      await ajustarEquipoEn(prismaMock as never, 'venue_1', { cap: 2 })

      expect(prismaMock.invitation.updateMany.mock.calls[0][0].where).toEqual({
        id: { in: ['i1', 'i2'] },
        status: InvitationStatus.PENDING,
      })
    })

    // D8 (Astra #10): an invitation someone is accepting (its row locked, waiting for the seat-cap lock this trim holds) is
    // skipped, never waited for: no lock cycle. Its accept re-checks the cap under that lock.
    // Codex b1b r12 #6: a skipped invitation that would no longer fit is not left «Pending» with the cap full: the whole
    // transaction fails with a retryable 409 (the webhook replays, the vigilante's next pass, the SUPERADMIN tries again).
    it('🔴 skipped one that would no longer fit (someone is accepting it) → 409 INVITACION_EN_CURSO, revokes nothing (cortesía: ajustarEquipoEn)', async () => {
      prismaMock.staffVenue.findMany.mockResolvedValue([seat('o', StaffRole.OWNER, null), seat('a', StaffRole.WAITER, null)])
      tomables = ['i1']
      prismaMock.invitation.count.mockResolvedValueOnce(2) // one more than it could take
      await expect(ajustarEquipoEn(prismaMock as never, 'venue_1', { cap: 2 })).rejects.toMatchObject({
        statusCode: 409,
        code: 'INVITACION_EN_CURSO',
      })
      expect(prismaMock.invitation.updateMany).not.toHaveBeenCalled()
    })

    it('a skipped one that still fits (seats left for every pending) → no error, nothing to revoke (cortesía: ajustarEquipoEn)', async () => {
      prismaMock.staffVenue.findMany.mockResolvedValue([seat('o', StaffRole.OWNER, null)])
      capMock.mockResolvedValue(5)
      tomables = ['i1']
      prismaMock.invitation.count.mockResolvedValueOnce(2)
      await ajustarEquipoEn(prismaMock as never, 'venue_1', { cap: 5 })
      expect(prismaMock.invitation.updateMany).not.toHaveBeenCalled()
    })

    it('🔴 takes the invitations it revokes with FOR UPDATE SKIP LOCKED; none it can take → no revoke (cortesía: ajustarEquipoEn)', async () => {
      prismaMock.staffVenue.findMany.mockResolvedValue([seat('o', StaffRole.OWNER, null), seat('a', StaffRole.WAITER, null)])

      await ajustarEquipoEn(prismaMock as never, 'venue_1', { cap: 2 })

      expect(prismaMock.$queryRaw.mock.calls.some((c: unknown[]) => sqlDe(c[0]).includes('FOR UPDATE SKIP LOCKED'))).toBe(true)
      expect(prismaMock.invitation.updateMany).not.toHaveBeenCalled()
    })

    // D8 parada 7 «A» (Codex b1b r22 #4 y r23 #1): el recorte del fin del Pro es el de develop (con D13): invitaciones → tope, y la
    // que alguien esté aceptando se espera; ni saltar invitaciones ni 409.
    it('🔴 el recorte del fin del Pro es el de develop — con el tope, sin saltar invitaciones y sin 409', async () => {
      prismaMock.venue.findUnique.mockResolvedValue(pendingWith([]))
      prismaMock.staffVenue.findMany.mockResolvedValue([seat('o', StaffRole.OWNER, null)])
      prismaMock.invitation.findMany.mockResolvedValue([{ id: 'inv_oldest' }] as never)
      prismaMock.invitation.updateMany.mockResolvedValue({ count: 2 })
      prismaMock.invitation.count.mockClear()

      await executeSeatReconciliation('venue_1')

      const sqls = prismaMock.$queryRaw.mock.calls.map((c: unknown[]) => sqlDe(c[0]))
      expect(sqls.some((q: string) => q.includes('SKIP LOCKED'))).toBe(false)
      expect(sqls.some((q: string) => q.includes('pg_advisory_xact_lock'))).toBe(true)
      expect(prismaMock.invitation.count).not.toHaveBeenCalled()
      expect(prismaMock.invitation.findMany.mock.calls[0][0]).toMatchObject({ take: 1, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })
      expect(prismaMock.invitation.updateMany.mock.calls[0][0]).toMatchObject({
        where: { venueId: 'venue_1', status: InvitationStatus.PENDING, id: { notIn: ['inv_oldest'] } },
        data: { status: InvitationStatus.REVOKED },
      })
    })

    // 🔴 Codex (3rd audit): a late webhook of an OLD subscription must not wipe the selection of a LATER downgrade
    // while another paid plan is live. Only a real execution (or undoing the downgrade) clears it.
    it('🔴 still on a paid plan or grandfathered (unlimited) → touches nobody and keeps the pending selection', async () => {
      capMock.mockResolvedValue(null)
      prismaMock.venue.findUnique.mockResolvedValue(pendingWith(['o']))

      expect(await executeSeatReconciliation('venue_1')).toBe(0)
      expect(prismaMock.staffVenue.findMany).not.toHaveBeenCalled()
      expect(prismaMock.staffVenue.updateMany).not.toHaveBeenCalled()
      expect(prismaMock.invitation.updateMany).not.toHaveBeenCalled()
      expect(prismaMock.venue.update).not.toHaveBeenCalled()
      // Ola 3 F3 (Codex b1b r3 #3): like develop, an unlimited venue (exempt, another paid plan) leaves BEFORE the transaction:
      // no invitation FOR UPDATE nor seat-cap lock, so an accept holding its invitation can never fail the end of Pro.
      expect(prismaMock.$transaction).not.toHaveBeenCalled()
      expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
    })

    // B3 / r5 #4 stays: a number read without locks goes in; an unlimited plan that landed while it waited is re-read under them.
    it('🔴 a cap outside but unlimited under the locks (a courtesy landed while it waited) → touches nobody, keeps the selection', async () => {
      capMock.mockResolvedValueOnce(2).mockResolvedValueOnce(null)
      prismaMock.venue.findUnique.mockResolvedValue(pendingWith(['o']))

      expect(await executeSeatReconciliation('venue_1')).toBe(0)
      expect(prismaMock.$transaction).toHaveBeenCalledTimes(1)
      expect(prismaMock.staffVenue.updateMany).not.toHaveBeenCalled()
      expect(prismaMock.venue.update).not.toHaveBeenCalled()
    })

    // D8: the planes-libres watcher asks, under the locks and with the clock taken after them, whether it is still too early.
    it('🔴 `noTodavia` true under the locks → touches nobody, keeps the selection; it receives the tx, the post-lock clock, the selection and the cap', async () => {
      capMock.mockResolvedValue(2)
      prismaMock.venue.findUnique.mockResolvedValue(pendingWith(['o']))
      const noTodavia = jest.fn().mockResolvedValue(true)

      expect(await executeSeatReconciliation('venue_1', { noTodavia })).toBe(0)
      // …with the same pending selection it would apply (Codex b1b r10 #5).
      // …and the cap it would apply (hz:e0fc2249:D3, Codex r6 #2), so the caller can check it at the end of its reads.
      expect(noTodavia).toHaveBeenCalledWith(expect.anything(), expect.any(Date), expect.objectContaining({ keepStaffVenueIds: ['o'] }), {
        tope: 2,
        contratoId: null,
      })
      expect(prismaMock.staffVenue.updateMany).not.toHaveBeenCalled()
      expect(prismaMock.venue.update).not.toHaveBeenCalled()
    })

    it('idempotent: nothing pending and the team fits → no writes at all', async () => {
      prismaMock.venue.findUnique.mockResolvedValue({ pendingSeatReconciliation: null })
      prismaMock.staffVenue.findMany.mockResolvedValue([seat('o', StaffRole.OWNER, null), seat('a', StaffRole.WAITER, null)])

      expect(await executeSeatReconciliation('venue_1')).toBe(0)
      expect(prismaMock.staffVenue.updateMany).not.toHaveBeenCalled()
      expect(prismaMock.venue.update).not.toHaveBeenCalled()
    })

    it('audits what the cap turned off in ActivityLog', async () => {
      prismaMock.venue.findUnique.mockResolvedValue(pendingWith([]))
      prismaMock.staffVenue.findMany.mockResolvedValue([
        seat('o', StaffRole.OWNER, null),
        seat('a', StaffRole.MANAGER, '2026-09-25T12:00:00Z'),
        seat('b', StaffRole.WAITER, null),
      ])
      prismaMock.staffVenue.updateMany.mockResolvedValue({ count: 1 })

      await executeSeatReconciliation('venue_1')

      expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          venueId: 'venue_1',
          action: 'SEAT_CAP_ENFORCED',
          entity: 'Venue',
          entityId: 'venue_1',
          data: expect.objectContaining({ cap: 2, deactivatedStaffVenueIds: ['b'] }),
        }),
      })
    })

    // 🔴 Codex (3rd audit): deactivations, revocations, clearing the field and the audit row were separate writes. If the
    // second failed, users stayed off with no audit row and the retry had nothing left to record. One transaction.
    it('🔴 every write happens inside ONE transaction (all or nothing, audit row included)', async () => {
      prismaMock.venue.findUnique.mockResolvedValue(pendingWith([]))
      prismaMock.staffVenue.findMany.mockResolvedValue([
        seat('o', StaffRole.OWNER, null),
        seat('a', StaffRole.MANAGER, '2026-09-25T12:00:00Z'),
        seat('b', StaffRole.WAITER, null),
      ])
      let inside = false
      const outside: string[] = []
      prismaMock.$transaction.mockImplementationOnce(async (cb: (tx: unknown) => unknown) => {
        inside = true
        try {
          return await cb(prismaMock)
        } finally {
          inside = false
        }
      })
      const track = (name: string, value: unknown) => async () => {
        if (!inside) outside.push(name)
        return value
      }
      prismaMock.staffVenue.updateMany.mockImplementation(track('staffVenue.updateMany', { count: 1 }))
      prismaMock.invitation.updateMany.mockImplementation(track('invitation.updateMany', { count: 0 }))
      prismaMock.venue.update.mockImplementation(track('venue.update', {}))
      prismaMock.activityLog.create.mockImplementation(track('activityLog.create', {}))

      await executeSeatReconciliation('venue_1')

      expect(prismaMock.$transaction).toHaveBeenCalledTimes(1)
      expect(outside).toEqual([])
      expect(prismaMock.activityLog.create).toHaveBeenCalledTimes(1)
    })

    // 🔴 Codex (4th audit, reproduced): the team was read BEFORE the transaction, so an accept landing in between added a
    // seat the count never saw (3 active on Free). Now the venue's pending invitations are locked first, inside it.
    it('🔴 locks the pending invitations inside the transaction BEFORE reading the team', async () => {
      prismaMock.venue.findUnique.mockResolvedValue(pendingWith([]))
      const team = [seat('o', StaffRole.OWNER, null), seat('a', StaffRole.WAITER, null)]
      let inside = false
      const readOutside: string[] = []
      prismaMock.$transaction.mockImplementationOnce(async (cb: (tx: unknown) => unknown) => {
        inside = true
        try {
          return await cb(prismaMock)
        } finally {
          inside = false
        }
      })
      prismaMock.$queryRaw.mockImplementation(async () => {
        if (!inside) readOutside.push('lock')
        return []
      })
      prismaMock.staffVenue.findMany.mockImplementation(async () => {
        if (!inside) readOutside.push('team')
        return team
      })

      await executeSeatReconciliation('venue_1')

      expect(readOutside).toEqual([])
      const sql = (prismaMock.$queryRaw.mock.calls[0][0] as string[]).join('?')
      expect(sql).toContain('"Invitation"')
      expect(sql).toContain('FOR UPDATE')
      expect(prismaMock.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(prismaMock.staffVenue.findMany.mock.invocationCallOrder[0])
    })

    it('🔴 a failure midway propagates, so the webhook event stays FAILED and the cron replays it', async () => {
      prismaMock.venue.findUnique.mockResolvedValue(pendingWith([]))
      prismaMock.staffVenue.findMany.mockResolvedValue([seat('o', StaffRole.OWNER, null), seat('a', StaffRole.WAITER, null)])
      prismaMock.invitation.updateMany.mockRejectedValueOnce(new Error('db down'))
      tomables = ['i1']

      await expect(executeSeatReconciliation('venue_1')).rejects.toThrow('db down')
    })

    it('an explicit selection (the hybrid checkout) wins over a pending one', async () => {
      prismaMock.venue.findUnique.mockResolvedValue(pendingWith(['o', 'b']))
      prismaMock.staffVenue.findMany.mockResolvedValue([
        seat('o', StaffRole.OWNER, null),
        seat('a', StaffRole.MANAGER, null),
        seat('b', StaffRole.WAITER, null),
      ])
      prismaMock.staffVenue.updateMany.mockResolvedValue({ count: 1 })
      await executeSeatReconciliation('venue_1', { keepStaffVenueIds: ['o', 'a'] })
      expect(deactivatedIds()).toEqual(['b'])
    })

    it('an empty explicit selection falls back to the pending one', async () => {
      prismaMock.venue.findUnique.mockResolvedValue(pendingWith(['o', 'a']))
      prismaMock.staffVenue.findMany.mockResolvedValue([
        seat('o', StaffRole.OWNER, null),
        seat('a', StaffRole.MANAGER, null),
        seat('b', StaffRole.WAITER, null),
      ])
      prismaMock.staffVenue.updateMany.mockResolvedValue({ count: 1 })
      await executeSeatReconciliation('venue_1', { keepStaffVenueIds: [] })
      expect(deactivatedIds()).toEqual(['b'])
    })

    // Codex b1b r31 #5: la lista venía de «me quedo en Gratis» (2); si ya manda una PRUEBA local (3), no apaga a quien cabe en ella.
    it('🔴 with a LOCAL contract governing, the choice carried by a checkout no longer applies; nobody who fits is turned off', async () => {
      const { contratosNuevosQueMandan } = jest.requireMock('@/services/planesLibres/planQueManda')
      capMock.mockResolvedValue(3)
      prismaMock.staffVenue.findMany.mockResolvedValue([
        seat('o', StaffRole.OWNER, null),
        seat('a', StaffRole.MANAGER, null),
        seat('b', StaffRole.CASHIER, null),
      ])
      prismaMock.venue.findUnique.mockResolvedValue({ pendingSeatReconciliation: null, conContratosNuevos: true })
      contratosNuevosQueMandan.mockResolvedValueOnce(new Map([['venue_1', { fuente: 'LOCAL', seatCap: 3 }]]))
      expect(await executeSeatReconciliation('venue_1', { keepStaffVenueIds: ['o', 'a'] })).toBe(0)
      expect(prismaMock.staffVenue.updateMany).not.toHaveBeenCalled()
    })

    // Codex b1b r32: la conversión confirma su prueba (3) entre la lectura del tope (Gratis, 2) y la de qué plan manda.
    // C1 (r26 #1): esa pasada ya no recorta con el tope viejo: no suspende a nadie y sale (ni limpia la elección ni escribe bitácora);
    // la siguiente recalcula con el plan que ya manda. Así nunca se apaga a quien eligió la dueña, en ninguno de los dos órdenes.
    it.each([3, null])(
      '🔴 a contract that lands between the two reads (its cap: %s): nobody is suspended in this pass and the choice stays',
      async seatCap => {
        const { contratosNuevosQueMandan } = jest.requireMock('@/services/planesLibres/planQueManda')
        prismaMock.staffVenue.findMany.mockResolvedValue([
          seat('o', StaffRole.OWNER, null),
          seat('ana', StaffRole.CASHIER, null), // la que lleva más sin entrar, y la que eligió
          seat('berta', StaffRole.CASHIER, '2026-09-25T12:00:00Z'),
        ])
        prismaMock.staffVenue.updateMany.mockResolvedValue({ count: 1 })
        contratosNuevosQueMandan.mockResolvedValue(new Map([['venue_1', { fuente: 'LOCAL', seatCap }]]))
        try {
          prismaMock.venue.findUnique.mockResolvedValue({ ...pendingWith(['o', 'ana']), conContratosNuevos: true })
          expect(await executeSeatReconciliation('venue_1')).toBe(0)
          expect(prismaMock.staffVenue.updateMany).not.toHaveBeenCalled()
          expect(prismaMock.venue.update).not.toHaveBeenCalled() // la elección guardada se queda
          expect(prismaMock.activityLog.create).not.toHaveBeenCalled()

          prismaMock.venue.findUnique.mockResolvedValue({ pendingSeatReconciliation: null, conContratosNuevos: true })
          expect(await executeSeatReconciliation('venue_1', { keepStaffVenueIds: ['o', 'ana'] })).toBe(0)
          expect(prismaMock.staffVenue.updateMany).not.toHaveBeenCalled()
        } finally {
          contratosNuevosQueMandan.mockResolvedValue(new Map())
        }
      },
    )

    // C1 (r7 #10, r9 #6): con el contrato LOCAL que dio el tope, su «Quién se queda» se aplica UNA vez y se marca usada en la misma
    // transacción; la siguiente pasada vuelve a la regla automática. Sin la marca, ni se pregunta (como B).
    it('🔴 un contrato LOCAL con selección: recorta con ella y la marca usada; la segunda pasada ya no la aplica', async () => {
      const { contratosNuevosQueMandan } = jest.requireMock('@/services/planesLibres/planQueManda')
      prismaMock.staffVenue.findMany.mockResolvedValue([
        seat('o', StaffRole.OWNER, null),
        seat('ana', StaffRole.CASHIER, null), // la que lleva más sin entrar: la regla automática la apagaría
        seat('berta', StaffRole.CASHIER, '2026-09-25T12:00:00Z'),
      ])
      prismaMock.staffVenue.updateMany.mockResolvedValue({ count: 1 })
      prismaMock.contratoLocal.updateMany.mockResolvedValue({ count: 1 })
      prismaMock.venue.findUnique.mockResolvedValue({ pendingSeatReconciliation: null, conContratosNuevos: true })
      contratosNuevosQueMandan.mockResolvedValue(new Map([['venue_1', { fuente: 'LOCAL', contratoId: 'cprepago', seatCap: 2 }]]))
      try {
        prismaMock.contratoLocal.findFirst.mockResolvedValueOnce({ keepStaffVenueIds: ['o', 'ana'], seleccionUsadaEn: null } as never)
        await executeSeatReconciliation('venue_1')
        expect(deactivatedIds()).toEqual(['berta'])
        // Ola r10 (D): la selección sólo de un contrato de ESE negocio.
        expect(prismaMock.contratoLocal.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({ where: { id: 'cprepago', venueId: 'venue_1' } }),
        )
        expect(prismaMock.contratoLocal.updateMany).toHaveBeenCalledWith({
          where: { id: 'cprepago', seleccionUsadaEn: null },
          data: { seleccionUsadaEn: expect.any(Date) },
        })

        prismaMock.staffVenue.updateMany.mockClear()
        prismaMock.contratoLocal.updateMany.mockClear()
        prismaMock.contratoLocal.findFirst.mockResolvedValueOnce({
          keepStaffVenueIds: ['o', 'ana'],
          seleccionUsadaEn: new Date(),
        } as never)
        await executeSeatReconciliation('venue_1')
        expect(deactivatedIds()).toEqual(['ana']) // ya usada: la regla automática
        expect(prismaMock.contratoLocal.updateMany).not.toHaveBeenCalled()
      } finally {
        contratosNuevosQueMandan.mockResolvedValue(new Map())
      }
    })

    it('regresión: sin la marca, ni el contrato que manda ni su selección se leen (las consultas de B)', async () => {
      const { contratosNuevosQueMandan } = jest.requireMock('@/services/planesLibres/planQueManda')
      prismaMock.staffVenue.findMany.mockResolvedValue([seat('o', StaffRole.OWNER, null), seat('a', StaffRole.CASHIER, null)])
      prismaMock.venue.findUnique.mockResolvedValue({ pendingSeatReconciliation: null })
      await executeSeatReconciliation('venue_1')
      expect(contratosNuevosQueMandan).not.toHaveBeenCalled()
      expect(prismaMock.contratoLocal.findFirst).not.toHaveBeenCalled()
      expect(prismaMock.contratoLocal.updateMany).not.toHaveBeenCalled()
    })

    // The checkout choice is validated only at quote time and stored as sent: by the time the invoice is paid it may name
    // someone who left, repeat an id, or miss an owner who took over. None of that may fail or cost the owner the business.
    it('🔴 an explicit selection with a departed member, a repeated id and no owner → never fails, the owner stays', async () => {
      prismaMock.venue.findUnique.mockResolvedValue({ pendingSeatReconciliation: null })
      prismaMock.staffVenue.findMany.mockResolvedValue([
        seat('o', StaffRole.OWNER, null),
        seat('a', StaffRole.MANAGER, null),
        seat('b', StaffRole.WAITER, '2026-09-25T12:00:00Z'), // the automatic order would keep b and drop a
      ])
      prismaMock.staffVenue.updateMany.mockResolvedValue({ count: 1 })
      await executeSeatReconciliation('venue_1', { keepStaffVenueIds: ['a', 'a', 'gone'] })
      expect(deactivatedIds()).toEqual(['b'])
      expect(prismaMock.staffVenue.updateMany.mock.calls[0][0].where.role).toEqual({ notIn: [StaffRole.SUPERADMIN, StaffRole.OWNER] })
    })
  })

  // ── reactivateSeatCapSuspended («Volver a activarlas», hz:4f44541a:D13 rumbo B) ──────────────────────
  // Cupo, orden y bitácora: seatCap.basicPlan.test.ts (base de juguete). Aquí, a QUIÉN puede tocar el botón.
  describe('reactivateSeatCapSuspended', () => {
    const capMock = getVenueSeatCap as jest.Mock
    beforeEach(() => {
      capMock.mockResolvedValue(null) // sin tope: el espacio no decide
      prismaMock.staffVenue.findMany.mockResolvedValue([])
      prismaMock.staffVenue.count.mockResolvedValue(0)
    })
    afterEach(() => capMock.mockImplementation(jest.requireActual('@/services/access/seatCap.service').getVenueSeatCap))
    const whereDeLaLectura = () => prismaMock.staffVenue.findMany.mock.calls[0][0].where.AND

    it('sólo las que el tope apagó, con la cuenta activa y que siguen en la organización (Codex c1 #5 y p2 #1)', async () => {
      await reactivateSeatCapSuspended('venue_1', { actorStaffId: 'st', callerRole: StaffRole.SUPERADMIN, staffVenueIds: ['a'] })
      expect(whereDeLaLectura()[0]).toEqual({
        venueId: 'venue_1',
        active: false,
        deactivatedBySeatCap: true,
        staff: { active: true },
        NOT: { staff: { organizations: { some: { isActive: false, organization: { venues: { some: { id: 'venue_1' } } } } } } },
      })
      expect(whereDeLaLectura()[2]).toEqual({ id: { in: ['a'] } }) // sólo la lista que enseñó el aviso
    })

    it('🔴 un gerente no alcanza a la dueña de la organización ni a un superadmin, aunque su ficha diga «Cajera» (Codex p2 #2)', async () => {
      await reactivateSeatCapSuspended('venue_1', { actorStaffId: 'st', callerRole: StaffRole.MANAGER, staffVenueIds: ['a'] })
      const alcance = whereDeLaLectura()[1]
      expect(alcance.role.in).not.toContain(StaffRole.ADMIN)
      expect(alcance.staff.venues).toEqual({ none: { role: StaffRole.SUPERADMIN, active: true } })
      expect(alcance.staff.organizations).toEqual({
        none: { role: 'OWNER', isActive: true, organization: { venues: { some: { id: 'venue_1' } } } },
      })
    })

    it('la dueña sí alcanza a otra dueña de la organización; nadie que no sea superadmin alcanza a un superadmin', async () => {
      await reactivateSeatCapSuspended('venue_1', { actorStaffId: 'st', callerRole: StaffRole.OWNER, staffVenueIds: ['a'] })
      const alcance = whereDeLaLectura()[1]
      expect(alcance.staff.organizations).toBeUndefined()
      expect(alcance.staff.venues).toEqual({ none: { role: StaffRole.SUPERADMIN, active: true } })
    })

    it('🔴 el alcance se vuelve a exigir AL ESCRIBIR, y la bitácora queda clasificada a nombre de quien tocó (Codex c3 #3 y #7)', async () => {
      prismaMock.staffVenue.findMany.mockResolvedValue([
        { id: 'a', role: StaffRole.WAITER, endDate: null, staff: { firstName: 'Ana', lastName: 'Ruiz' } },
      ])
      prismaMock.staffVenue.updateManyAndReturn.mockResolvedValue([{ id: 'a' }])
      prismaMock.venue.findUniqueOrThrow.mockResolvedValue({ organizationId: 'org_1' })

      const r = await reactivateSeatCapSuspended('venue_1', { actorStaffId: 'st', callerRole: StaffRole.MANAGER, staffVenueIds: ['a'] })

      expect(r.restored).toEqual(['a'])
      const escritura = prismaMock.staffVenue.updateManyAndReturn.mock.calls[0][0].where.AND
      expect(escritura[1]).toEqual(whereDeLaLectura()[1]) // el mismo alcance que al leer: un ascenso a medias no se cuela
      expect(escritura[2]).toEqual({ id: { in: ['a'] } })
      expect(prismaMock.activityLog.create.mock.calls[0][0].data).toMatchObject({
        actorType: 'HUMAN',
        organizationId: 'org_1',
        staffId: 'st',
        actorStaffId: 'st',
        action: 'SEAT_CAP_RESTORED',
      })
    })

    it('sin nadie que prender no escribe nada', async () => {
      const r = await reactivateSeatCapSuspended('venue_1', { actorStaffId: 'st', callerRole: StaffRole.OWNER, staffVenueIds: ['a'] })
      expect(r).toEqual({ restored: [], cap: null, remaining: 0, notRestored: [{ id: 'a', reason: 'NOT_SUSPENDED' }] })
      expect(prismaMock.staffVenue.updateManyAndReturn).not.toHaveBeenCalled()
      expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
    })

    it('🔴 rumbo B: DESPUÉS del toque dice por qué no volvió cada una (no cabe, puesto mayor, ya no estaba apagada)', async () => {
      prismaMock.staffVenue.findMany
        .mockResolvedValueOnce([{ id: 'a', role: StaffRole.WAITER, endDate: null, staff: { firstName: 'Ana', lastName: 'Ruiz' } }])
        .mockResolvedValueOnce([{ id: 'b' }, { id: 'c' }]) // de las que faltan, siguen apagadas por el tope
        .mockResolvedValueOnce([{ id: 'b' }]) // y de ésas, al alcance de quien tocó
      prismaMock.staffVenue.updateManyAndReturn.mockResolvedValue([{ id: 'a' }])
      prismaMock.venue.findUniqueOrThrow.mockResolvedValue({ organizationId: 'org_1' })

      const r = await reactivateSeatCapSuspended('venue_1', {
        actorStaffId: 'st',
        callerRole: StaffRole.MANAGER,
        staffVenueIds: ['a', 'b', 'c', 'd', 'b'],
      })

      expect(r.restored).toEqual(['a'])
      expect(r.notRestored).toEqual([
        { id: 'b', reason: 'NO_ROOM' },
        { id: 'c', reason: 'OUT_OF_REACH' },
        { id: 'd', reason: 'NOT_SUSPENDED' },
      ])
      const [apagadas, alAlcance] = prismaMock.staffVenue.findMany.mock.calls.slice(1).map((c: any) => c[0].where.AND)
      expect(apagadas.at(-1)).toEqual({ id: { in: ['b', 'c', 'd'] } })
      expect(alAlcance[1]).toEqual(whereDeLaLectura()[1]) // el mismo alcance de quien tocó
    })

    it('🔴 no toma las fichas de la lista: se cruzaba con la reasignación del PIN de soporte (Codex c8 #3)', async () => {
      await reactivateSeatCapSuspended('venue_1', { actorStaffId: 'st', callerRole: StaffRole.OWNER, staffVenueIds: ['b', 'a'] })
      const sqls = prismaMock.$queryRaw.mock.calls.map((c: any) => (c[0] as string[]).join('?'))
      expect(sqls.some((sql: string) => sql.includes('"StaffVenue"'))).toBe(false)
    })

    it('🔴 si una elegida ya no puede volver al escribir, otra vuelta llena su lugar, hasta agotar la lista (Codex c6 #2, c7 #4 y c8 #4)', async () => {
      const ficha = (id: string) => ({ id, role: StaffRole.WAITER, endDate: null, staff: { firstName: id, lastName: 'Ruiz' } })
      prismaMock.staffVenue.findMany
        .mockResolvedValueOnce([ficha('a')]) // hay un lugar: la más reciente
        .mockResolvedValueOnce([ficha('b')]) // «a» no se prendió (soporte la ascendió): su lugar sigue libre
        .mockResolvedValueOnce([ficha('c')]) // «b» tampoco
        .mockResolvedValueOnce([{ id: 'a' }, { id: 'b' }]) // de las que faltan, siguen apagadas
        .mockResolvedValueOnce([]) // y ninguna al alcance de quien tocó
      prismaMock.staffVenue.updateManyAndReturn
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'c' }])
      prismaMock.venue.findUniqueOrThrow.mockResolvedValue({ organizationId: 'org_1' })

      const r = await reactivateSeatCapSuspended('venue_1', {
        actorStaffId: 'st',
        callerRole: StaffRole.MANAGER,
        staffVenueIds: ['a', 'b', 'c'],
      })

      expect(r.restored).toEqual(['c'])
      expect(r.notRestored).toEqual([
        { id: 'a', reason: 'OUT_OF_REACH' },
        { id: 'b', reason: 'OUT_OF_REACH' },
      ])
      expect(prismaMock.staffVenue.findMany.mock.calls[1][0].where.AND.at(-1)).toEqual({ id: { in: ['b', 'c'] } })
      expect(prismaMock.staffVenue.findMany.mock.calls[2][0].where.AND.at(-1)).toEqual({ id: { in: ['c'] } })
    })

    it('🔴 la vista previa con lista dice por qué no volvería cada una de las que nombró (Codex c7 #5)', async () => {
      prismaMock.staffVenue.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([]) // nadie volvería; «a» ya no está apagada
      const r = await previewSeatCapReactivation('venue_1', { callerRole: StaffRole.MANAGER, staffVenueIds: ['a'] })
      expect(r.wouldRestore).toEqual([])
      expect(r.wouldNotRestore).toEqual([{ id: 'a', reason: 'NOT_SUSPENDED' }])
    })

    it('🔴 la razón del puesto se lee sin exigir que siga apagada, y las dos lecturas llevan tope (Codex c6 #2 y #5)', async () => {
      prismaMock.staffVenue.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'a' }, { id: 'b' }])
        .mockResolvedValueOnce([{ id: 'a' }])
      await reactivateSeatCapSuspended('venue_1', { actorStaffId: 'st', callerRole: StaffRole.MANAGER, staffVenueIds: ['a', 'b'] })
      const [, apagadas, alcance] = prismaMock.staffVenue.findMany.mock.calls.map((c: any) => c[0])
      expect(apagadas.take).toBe(2)
      expect(alcance.take).toBe(2)
      expect(alcance.where.AND[0]).toEqual({ venueId: 'venue_1' }) // sin APAGADOS_POR_EL_TOPE: una baja entre lecturas no se lee como «puesto mayor»
    })

    it('con lugar de sobra, prende a toda la lista que vio (25), no una tanda de 20', async () => {
      const lista = Array.from({ length: 25 }, (_, i) => `sv${i}`)
      await reactivateSeatCapSuspended('venue_1', { actorStaffId: 'st', callerRole: StaffRole.OWNER, staffVenueIds: lista })
      expect(prismaMock.staffVenue.findMany.mock.calls[0][0].take).toBe(25)
    })
  })

  // ── clearPendingReconciliation ───────────────────────────────────────────────────────────
  describe('clearPendingReconciliation', () => {
    it('clears a pending reconciliation and returns true', async () => {
      prismaMock.venue.findUnique.mockResolvedValue({
        pendingSeatReconciliation: { keepStaffVenueIds: ['o'], scheduledFor: '', createdAt: '' },
      })
      const cleared = await clearPendingReconciliation('venue_1')
      expect(cleared).toBe(true)
      expect(prismaMock.venue.update).toHaveBeenCalledWith({
        where: { id: 'venue_1' },
        data: { pendingSeatReconciliation: null },
      })
    })

    it('returns false (no-op) when nothing is pending', async () => {
      prismaMock.venue.findUnique.mockResolvedValue({ pendingSeatReconciliation: null })
      const cleared = await clearPendingReconciliation('venue_1')
      expect(cleared).toBe(false)
      expect(prismaMock.venue.update).not.toHaveBeenCalled()
    })
  })

  // ── getVenueSeatStatus (active + pending breakdown) ──────────────────────────────────────────
  describe('getVenueSeatStatus', () => {
    // getActiveSeatCount is mocked (drives `active`); getPendingInvitationCount is REAL and reads
    // prismaMock.invitation.count (drives `pending`); getVenueBaseTier is REAL and reads
    // prismaMock.venueFeature.findMany (→ [] = Free tier → cap 2). seatCapExempt comes from
    // prismaMock.venue.findUnique.
    beforeEach(() => {
      prismaMock.venueFeature.findMany.mockResolvedValue([]) // no paid base plan → Free tier
      prismaMock.staffVenue.count.mockResolvedValue(0) // nadie apagado por el tope (hz:4f44541a:D13)
      prismaMock.staffVenue.findMany.mockResolvedValue([])
    })
    const nadieEspera = { suspendedByCap: { total: 0, people: [] }, readAt: expect.any(String) }

    it('🔴 dice a qué hora EMPEZÓ a leer, antes de la primera consulta: el panel se queda con la lectura más nueva (Codex c12)', async () => {
      let primeraConsulta = 0
      prismaMock.venue.findUnique.mockImplementation((async () => {
        primeraConsulta ||= Date.now()
        await new Promise(r => setTimeout(r, 30))
        return { seatCapExempt: false }
      }) as never)
      activeCountMock.mockResolvedValue(1)
      prismaMock.invitation.count.mockResolvedValue(0)
      const antes = Date.now()
      const status = await getVenueSeatStatus('venue_1')
      const leida = Date.parse(status.readAt)
      expect(leida).toBeGreaterThanOrEqual(antes)
      expect(leida).toBeLessThanOrEqual(primeraConsulta) // sin un margen en milisegundos: con la máquina cargada fallaba sola
    })

    it('Free venue: current = active + pending; blocked when current === cap', async () => {
      prismaMock.venue.findUnique.mockResolvedValue({ seatCapExempt: false })
      activeCountMock.mockResolvedValue(1)
      prismaMock.invitation.count.mockResolvedValue(1) // one outstanding invite
      const status = await getVenueSeatStatus('venue_1')
      expect(status).toEqual({ cap: 2, active: 1, pending: 1, current: 2, allowed: false, exempt: false, ...nadieEspera })
    })

    it('Free venue under cap: 1 active + 0 pending → allowed', async () => {
      prismaMock.venue.findUnique.mockResolvedValue({ seatCapExempt: false })
      activeCountMock.mockResolvedValue(1)
      prismaMock.invitation.count.mockResolvedValue(0)
      const status = await getVenueSeatStatus('venue_1')
      expect(status).toEqual({ cap: 2, active: 1, pending: 0, current: 1, allowed: true, exempt: false, ...nadieEspera })
    })

    it('exempt (grandfathered) venue: cap null, always allowed, still reports active/pending', async () => {
      prismaMock.venue.findUnique.mockResolvedValue({ seatCapExempt: true })
      activeCountMock.mockResolvedValue(5)
      prismaMock.invitation.count.mockResolvedValue(4)
      const status = await getVenueSeatStatus('venue_1')
      expect(status).toEqual({ cap: null, active: 5, pending: 4, current: 9, allowed: true, exempt: true, ...nadieEspera })
    })

    it('rumbo B: el estado del cupo ya no adivina por puesto: sólo cuántas y los nombres', async () => {
      prismaMock.venue.findUnique.mockResolvedValue({ seatCapExempt: true })
      activeCountMock.mockResolvedValue(1)
      prismaMock.invitation.count.mockResolvedValue(0)
      prismaMock.staffVenue.count.mockResolvedValue(1)
      const fila = { id: 'b', role: StaffRole.ADMIN, endDate: null, staff: { firstName: 'Beto', lastName: 'Paz' } }
      prismaMock.staffVenue.findMany.mockResolvedValue([fila])

      const status = await getVenueSeatStatus('venue_1')

      expect(status.suspendedByCap).toEqual({
        total: 1,
        people: [{ id: 'b', firstName: 'Beto', lastName: 'Paz', role: StaffRole.ADMIN, since: null }],
      })
    })

    it('pending invitation count filters PENDING, not-yet-expired, non-SUPERADMIN', async () => {
      prismaMock.venue.findUnique.mockResolvedValue({ seatCapExempt: false })
      activeCountMock.mockResolvedValue(0)
      prismaMock.invitation.count.mockResolvedValue(0)
      await getVenueSeatStatus('venue_1')
      const where = prismaMock.invitation.count.mock.calls[0][0].where
      expect(where.venueId).toBe('venue_1')
      expect(where.status).toBe(InvitationStatus.PENDING)
      expect(where.role).toEqual({ not: StaffRole.SUPERADMIN })
      expect(where.expiresAt.gt).toBeInstanceOf(Date)
    })

    // B4 P5: el tope de un plan nuevo va con su nombre y con el plan que da más lugares: el panel no dice «Gratis» ni adivina a cuál subir.
    describe('limite', () => {
      const { definicionV2DePrueba } = jest.requireActual<typeof import('@tests/__helpers__/planOfferFixtures')>(
        '@tests/__helpers__/planOfferFixtures',
      )
      const mandan = contratosNuevosQueMandan as jest.Mock
      const conV2 = (cambiar: (d: ReturnType<typeof definicionV2DePrueba>) => void = () => undefined) => {
        const definition = definicionV2DePrueba()
        cambiar(definition)
        mockVigenteV2.mockResolvedValue({ number: 4, definition })
      }
      /** El tope de `seatCap` lo da un contrato nuevo, con `activos` lugares usados. */
      const conPlanNuevo = (seatCap: number | null, activos = 1, seatCapExempt = false) => {
        prismaMock.venue.findUnique.mockResolvedValue({ seatCapExempt, conContratosNuevos: true })
        mandan.mockResolvedValue(new Map([['venue_1', { fuente: 'HIBRIDO', contratoId: 'cc', seatCap, planName: 'Esencial' }]]))
        activeCountMock.mockResolvedValue(activos)
      }
      beforeEach(() => {
        mockListos = true
        conV2()
        prismaMock.invitation.count.mockResolvedValue(0)
      })
      afterEach(() => {
        mockListos = false
        mockVigenteV2.mockReset().mockResolvedValue(null)
        mandan.mockReset().mockResolvedValue(new Map())
      })

      it('con lugares libres y al llegar al límite: el nombre de su plan y el primero que da más', async () => {
        conPlanNuevo(2)
        const limite = { plan: 'Esencial', sube: { plan: 'Básico', usuarios: 3 } }
        expect(await getVenueSeatStatus('venue_1')).toEqual({
          cap: 2,
          active: 1,
          pending: 0,
          current: 1,
          allowed: true,
          exempt: false,
          ...nadieEspera,
          limite,
        })
        conPlanNuevo(2, 2)
        expect(await getVenueSeatStatus('venue_1')).toMatchObject({ cap: 2, current: 2, allowed: false, limite })
      })

      it('el que sube puede ser sin límite (null usuarios), y sin ninguno a la venta `sube` es null: «Escríbenos»', async () => {
        conPlanNuevo(3)
        expect((await getVenueSeatStatus('venue_1')).limite).toEqual({ plan: 'Esencial', sube: { plan: 'Pro', usuarios: null } })
        conV2(d => d.planes.slice(1).forEach(p => (p.estado = 'RETIRADO')))
        expect((await getVenueSeatStatus('venue_1')).limite).toEqual({ plan: 'Esencial', sube: null })
      })

      it.each<[string, () => unknown]>([
        ['su plan nuevo no tiene límite', () => conPlanNuevo(null)],
        ['está exento', () => conPlanNuevo(2, 1, true)],
      ])('no va cuando %s, y la respuesta sale igual', async (_caso, preparar) => {
        conPlanNuevo(2)
        preparar()
        const status = await getVenueSeatStatus('venue_1')
        expect(status).not.toHaveProperty('limite')
        expect(status).toMatchObject({ active: 1, pending: 0, allowed: true })
      })

      // De quién es el tope ya se sabe; lo que falta es a cuál subir. Sin su nombre, el panel diría «tu plan Gratis».
      const SIN_SABER_A_CUAL = { cap: 2, active: 1, pending: 0, allowed: true, limite: { plan: 'Esencial', sube: null } }
      it.each<[string, () => unknown]>([
        ['el interruptor está apagado', () => (mockListos = false)],
        ['vende la v1', () => mockVigenteV2.mockResolvedValue(null)],
        ['no se pudo leer la oferta', () => mockVigenteV2.mockRejectedValue(new Error('sin base'))],
      ])('🔴 dice su plan aunque no se sepa a cuál subir porque %s: «Escríbenos»', async (_caso, preparar) => {
        conPlanNuevo(2)
        preparar()
        expect(await getVenueSeatStatus('venue_1')).toMatchObject(SIN_SABER_A_CUAL)
      })

      // Ensayo de la prueba final (H7): en Gratis se leía «Mejora a Pro» aunque Básico ya le alcanzaba.
      const enGratis = (activos: number) => {
        conPlanNuevo(2, activos)
        mandan.mockResolvedValue(new Map())
      }
      it('🔴 en Gratis: el nombre que publicó la vigente y el primero que da más, con lugares libres y al llegar al límite', async () => {
        conV2(d => (d.planes[0].displayName = 'Arranque'))
        const limite = { plan: 'Arranque', sube: { plan: 'Básico', usuarios: 3 } }
        enGratis(1)
        expect(await getVenueSeatStatus('venue_1')).toMatchObject({ cap: 2, current: 1, allowed: true, limite })
        enGratis(2)
        expect(await getVenueSeatStatus('venue_1')).toMatchObject({ cap: 2, current: 2, allowed: false, limite })
        conV2(d => d.planes.slice(1).forEach(p => (p.estado = 'RETIRADO')))
        expect((await getVenueSeatStatus('venue_1')).limite).toEqual({ plan: 'Gratis', sube: null })
      })

      it.each<[string, () => unknown]>([
        ['el interruptor está apagado', () => (mockListos = false)],
        ['vende la v1', () => mockVigenteV2.mockResolvedValue(null)],
        ['no se pudo leer la oferta', () => mockVigenteV2.mockRejectedValue(new Error('sin base'))],
        [
          'su tope es el de un Plan Básico de antes',
          () =>
            prismaMock.hybridContract.findMany.mockResolvedValueOnce([
              { venueId: 'venue_1', publication: { definition: { basicPlan: true, seatCap: 3 } } },
            ]),
        ],
      ])('en Gratis, como hoy (sin `limite`) porque %s', async (_caso, preparar) => {
        enGratis(1)
        preparar()
        const status = await getVenueSeatStatus('venue_1')
        expect(status).not.toHaveProperty('limite')
        expect(status).toMatchObject({ active: 1, pending: 0, allowed: true })
      })

      it('🔴 si truena buscar a qué plan subir, igual dice el suyo, y queda en el log con su negocio', async () => {
        conPlanNuevo(2)
        const busca = jest.spyOn(planQueLeSirve, 'primerPlanQueLeSirve').mockRejectedValueOnce(new Error('sin plan que ofrecer'))
        expect(await getVenueSeatStatus('venue_1')).toMatchObject(SIN_SABER_A_CUAL)
        expect(logger.warn).toHaveBeenCalledWith(expect.any(String), { venueId: 'venue_1', error: 'sin plan que ofrecer' })
        busca.mockRestore()
      })
    })
  })
})
