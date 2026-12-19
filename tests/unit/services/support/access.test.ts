jest.mock('@/services/access/access.service', () => ({ getUserAccess: jest.fn() }))
jest.mock('@/services/access/basePlan.service', () => ({ venueHasFeatureAccess: jest.fn(), venueHasCommissionsAccess: jest.fn() }))
jest.mock('@/services/modules/module.service', () => ({ moduleService: { isModuleEnabled: jest.fn() } }))
jest.mock('@/mcp/scope', () => ({ isActiveSuperAdmin: jest.fn().mockResolvedValue(false) }))
jest.mock('@/services/access/repartosDeLaOferta', () => ({ repartosPublicados: jest.fn() }))
const mockV2 = jest.fn(async (): Promise<unknown> => null)
jest.mock('@/services/billing/nombresDeLosPlanes', () => ({ nombresDeLosPlanes: jest.fn(), vigenteV2ParaMostrar: () => mockV2() }))
// Ola r6 (H): con planes libres, el plan que la compra le vendería a ESTE negocio.
let mockListos = false
jest.mock('@/services/billing/planesLibresListos', () => ({
  get PLANES_LIBRES_LISTOS() {
    return mockListos
  },
}))
const mockPlanQueLaTrae = jest.fn()
jest.mock('@/mcp/planGate', () => ({ planQueLaTrae: (...a: unknown[]) => mockPlanQueLaTrae(...a) }))
import crypto from 'crypto'
import logger from '@/config/logger'
import { repartosPublicados } from '@/services/access/repartosDeLaOferta'
import { nombresDeLosPlanes } from '@/services/billing/nombresDeLosPlanes'
import prisma from '@/utils/prismaClient'
import { getUserAccess } from '@/services/access/access.service'
import { venueHasFeatureAccess } from '@/services/access/basePlan.service'
import { resolveHelpAccess, listSupportVenues } from '@/services/support/access.service'

const db = prisma as any
const context = { staffId: 'staff', orgId: 'org', venueId: 'venue' }
beforeEach(() => {
  db.staff.findUnique.mockResolvedValue({ active: true })
  db.staffOrganization.findUnique.mockResolvedValue({ isActive: true, leftAt: null })
  db.venue.findUnique.mockResolvedValue({ organizationId: 'org' })
  ;(getUserAccess as jest.Mock).mockResolvedValue({
    organizationId: 'org',
    corePermissions: ['menu:read'],
    whiteLabelEnabled: false,
    featureAccess: {},
  })
  ;(venueHasFeatureAccess as jest.Mock).mockResolvedValue(false)
  // La vigente de prueba: Reservas sólo en Premium; Pro trae reportes avanzados.
  const reparto = { FREE: [], PRO: ['ADVANCED_REPORTS'], PREMIUM: ['ADVANCED_REPORTS', 'RESERVATIONS'] }
  ;(repartosPublicados as jest.Mock).mockResolvedValue({ versiones: [{ numero: 2, publicadaEn: null, reparto }], vigente: 2 })
  ;(nombresDeLosPlanes as jest.Mock).mockResolvedValue({ FREE: 'Gratis', PRO: 'Pro', PREMIUM: 'Premium' })
})
it('public help does not manufacture account access; a paid feature is not granted by getUserAccess', async () => {
  expect(await resolveHelpAccess(null)).toBeNull()
  const access = await resolveHelpAccess(context, [{ featureCode: 'CFDI', gateKind: 'FEATURE' }])
  expect(access?.permissions).toEqual(['menu:read'])
  expect(access?.features.CFDI.included).toBe(false)
})
it('removal from the organization wins even if the venue assignment remains; foreign venue is rejected', async () => {
  db.staffOrganization.findUnique.mockResolvedValueOnce({ isActive: false, leftAt: null })
  await expect(resolveHelpAccess(context)).rejects.toMatchObject({ code: 'SUPPORT_ACCESS_REVOKED' })
  db.venue.findUnique.mockResolvedValueOnce({ organizationId: 'other' })
  await expect(resolveHelpAccess(context)).rejects.toMatchObject({ code: 'SUPPORT_ACCESS_REVOKED' })
})
it('permission changes are re-read and change the fingerprint', async () => {
  const first = await resolveHelpAccess(context)
  ;(getUserAccess as jest.Mock).mockResolvedValueOnce({
    organizationId: 'org',
    corePermissions: [],
    whiteLabelEnabled: false,
    featureAccess: {},
  })
  const second = await resolveHelpAccess(context)
  expect(first?.fingerprint).not.toBe(second?.fingerprint)
})
it('venue discovery clamps to 100, counts independently and preserves stable order', async () => {
  db.venue.findMany.mockResolvedValue([])
  db.venue.count.mockResolvedValue(357)
  const result = await listSupportVenues('staff', { limit: 10000, search: 'local' })
  expect(result).toEqual({ items: [], total: 357, nextCursor: null })
  expect(db.venue.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 101, orderBy: [{ name: 'asc' }, { id: 'asc' }] }))
})

it('core activation is independent of paid entitlement and participates in the delivery fingerprint', async () => {
  const gates = [{ activationKey: 'enableShifts' }]
  db.venueSettings.findUnique.mockResolvedValueOnce({ enableShifts: false })
  const off = await resolveHelpAccess(context, gates)
  db.venueSettings.findUnique.mockResolvedValueOnce({ enableShifts: true })
  const on = await resolveHelpAccess(context, gates)
  expect(off?.activations).toEqual({ enableShifts: false })
  expect(on?.activations).toEqual({ enableShifts: true })
  expect(off?.features).toEqual({})
  expect(off?.fingerprint).not.toBe(on?.fingerprint)
  expect(venueHasFeatureAccess).not.toHaveBeenCalled()
})
it('an undeclared or unreadable activation is unknown/disabled, never implicitly enabled', async () => {
  db.venueSettings.findUnique.mockResolvedValue({ madeUpSwitch: true })
  expect(await resolveHelpAccess(context, [{ activationKey: 'madeUpSwitch' }])).toMatchObject({ activations: { madeUpSwitch: false } })
  db.venueSettings.findUnique.mockResolvedValue(null)
  expect(await resolveHelpAccess(context, [{ activationKey: 'enableShifts' }])).toMatchObject({ activations: { enableShifts: false } })
})
it('resolveHelpAccess returns the role of that venue, and its fingerprint is the same hash as before', async () => {
  ;(getUserAccess as jest.Mock).mockResolvedValueOnce({
    organizationId: 'org',
    role: 'CASHIER',
    corePermissions: ['menu:read'],
    whiteLabelEnabled: false,
    featureAccess: {},
  })
  const access = await resolveHelpAccess(context, [{ featureCode: 'CFDI', gateKind: 'FEATURE' }])
  expect(access?.role).toBe('CASHIER')
  // sha256 del MISMO JSON de hoy, sin `role`: la fase 1 compara esta huella
  const before = { ...context, permissions: ['menu:read'], features: { CFDI: { included: false, enabled: false } }, activations: {} }
  const json = JSON.stringify({ ...before, whiteLabel: false, featureAccess: {} })
  expect(access?.fingerprint).toBe(crypto.createHash('sha256').update(json).digest('hex'))
})

describe('planMinimoPorFuncion (el plan que dice la negativa sale de la vigente)', () => {
  const gates = [
    { featureCode: 'RESERVATIONS', gateKind: 'FEATURE' as const },
    { featureCode: 'ADVANCED_REPORTS', gateKind: 'FEATURE' as const },
    { featureCode: 'GIFT_CARDS', gateKind: 'FEATURE' as const },
  ]
  it('names the minimum plan of the current version, null when no plan carries it, and skips what the venue has', async () => {
    ;(venueHasFeatureAccess as jest.Mock).mockImplementation(async (_v: string, code: string) => code === 'ADVANCED_REPORTS')
    const access = await resolveHelpAccess(context, gates)
    expect(access?.planMinimoPorFuncion).toEqual({ RESERVATIONS: 'Premium', GIFT_CARDS: null })
    expect(access?.planMinimoPorFuncion).not.toHaveProperty('ADVANCED_REPORTS')
  })
  it('uses the edited plan name', async () => {
    ;(nombresDeLosPlanes as jest.Mock).mockResolvedValue({ FREE: 'Inicio', PRO: 'Negocio', PREMIUM: 'Total' })
    const access = await resolveHelpAccess(context, [gates[0]])
    expect(access?.planMinimoPorFuncion).toEqual({ RESERVATIONS: 'Total' })
  })
  it.each([
    ['the offer', () => (repartosPublicados as jest.Mock).mockRejectedValue(new Error('db caída'))],
    ['the plan names', () => (nombresDeLosPlanes as jest.Mock).mockRejectedValue(new Error('db caída'))],
  ])('does not fail when reading %s throws: the map stays empty (fixed text) and it is logged', async (_n, romper) => {
    romper()
    const warn = jest.spyOn(logger, 'warn').mockImplementation((() => logger) as any)
    const access = await resolveHelpAccess(context, [gates[0]])
    expect(access?.features.RESERVATIONS.included).toBe(false)
    expect(access?.planMinimoPorFuncion).toEqual({})
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('plan mínimo'), expect.objectContaining({ featureCode: 'RESERVATIONS' }))
    warn.mockRestore()
  })
})

describe('(ola r6, H) con planes libres, la negativa nombra el plan que la compra le vendería a ESTE negocio', () => {
  const gate = { featureCode: 'RESERVATIONS', gateKind: 'FEATURE' as const }
  afterEach(() => {
    mockListos = false
    mockV2.mockResolvedValue(null)
  })

  it('interruptor y v2: su plan con el negocio; «Escríbenos» si ninguno que pueda comprar (ni el gratis); null si ninguno la trae', async () => {
    mockListos = true
    mockV2.mockResolvedValue({ number: 4 })
    mockPlanQueLaTrae.mockResolvedValue({ id: 'BASICO_2', nombre: 'Básico', gratis: false })
    expect((await resolveHelpAccess(context, [gate]))?.planMinimoPorFuncion).toEqual({ RESERVATIONS: 'Básico' })
    expect(mockPlanQueLaTrae).toHaveBeenLastCalledWith('RESERVATIONS', 'venue')
    for (const plan of ['ESCRIBENOS', { id: 'FREE', nombre: 'Gratis', gratis: true }]) {
      mockPlanQueLaTrae.mockResolvedValue(plan)
      expect((await resolveHelpAccess(context, [gate]))?.planMinimoPorFuncion).toEqual({ RESERVATIONS: { escribenos: true } })
    }
    mockPlanQueLaTrae.mockResolvedValue(null)
    expect((await resolveHelpAccess(context, [gate]))?.planMinimoPorFuncion).toEqual({ RESERVATIONS: null })
    expect(repartosPublicados).not.toHaveBeenCalled()
  })

  it('apagado, o prendido con la v1: lo de hoy (el reparto y los nombres de la vigente), sin preguntar por el negocio', async () => {
    for (const [listos, v2] of [
      [false, { number: 4 }],
      [true, null],
    ] as const) {
      mockListos = listos
      mockV2.mockResolvedValue(v2)
      expect((await resolveHelpAccess(context, [gate]))?.planMinimoPorFuncion).toEqual({ RESERVATIONS: 'Premium' })
    }
    expect(mockPlanQueLaTrae).not.toHaveBeenCalled()
  })
})
