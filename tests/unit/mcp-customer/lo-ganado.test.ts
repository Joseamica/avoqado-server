/** hz:39ee10e9:D2 (founder, 25-dic, «A»): por el MCP, usar o apagar lo YA ganado no pide el plan; configurar o usar sin haber ganado, sí. */
import { registerLoyaltyTools } from '../../../src/mcp/tools/loyalty'
import { ConflictError } from '../../../src/errors/AppError'
import type { McpScope } from '../../../src/mcp/scope'

const mockGano = jest.fn()
const mockApagados = jest.fn()
const mockCanje = jest.fn()
const mockPremio = jest.fn()
const mockVista = jest.fn()
const mockGuardar = jest.fn()
const mockLeer = jest.fn()
const mockCambiar = jest.fn()

jest.mock('@/mcp/planGate', () => ({ planGateMessage: jest.fn().mockResolvedValue('Tu plan no incluye el programa de lealtad') }))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({ venueFilter: (v: string) => ({ venueId: v }), requirePermission: () => undefined }),
}))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: jest.fn() }))
jest.mock('@/services/loyalty/loGanado.service', () => ({
  tieneLealtadGanada: (...a: unknown[]) => mockGano(...(a as [])),
  premiosApagadosSinPlan: (...a: unknown[]) => mockApagados(...(a as [])),
  loGanadoPorCambiar: (...a: unknown[]) => mockLeer(...(a as [])),
  cambiarLoGanado: (...a: unknown[]) => mockCambiar(...(a as [])),
}))
jest.mock('@/services/mobile/canjeDePuntosConLlave', () => ({ canjearPuntosConLlave: (...a: unknown[]) => mockCanje(...(a as [])) }))
jest.mock('@/services/wallet/redeemStampReward.service', () => ({
  redeemStampReward: jest.fn(),
  vistaPreviaDelCanje: (...a: unknown[]) => mockVista(...(a as [])),
}))
jest.mock('@/services/dashboard/loyalty.dashboard.service', () => ({
  ...jest.requireActual('@/services/dashboard/loyalty.dashboard.service'),
  updateLoyaltyConfig: (...a: unknown[]) => mockGuardar(...(a as [])),
}))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    customer: { findFirst: jest.fn().mockResolvedValue({ firstName: 'Ana', lastName: null }) },
    stampReward: { findFirst: (...a: unknown[]) => mockPremio(...(a as [])) },
  },
}))

const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const llamar = async (tool: string, args: Record<string, unknown>) =>
  JSON.parse((await handlers.get(tool)!({ venueId: 'v1', ...args }, {})).content[0].text)

beforeAll(() => {
  const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope
  registerLoyaltyTools({ tool: (...a: unknown[]) => handlers.set(a[0] as string, a[a.length - 1] as never) } as never, scope)
})
beforeEach(() => {
  for (const m of [mockGano, mockApagados, mockCanje, mockPremio, mockVista, mockGuardar, mockLeer, mockCambiar]) m.mockReset()
  // Con impedimento, el canje con llave guarda un rechazo y no toca los puntos (hz:39ee10e9:D3).
  mockCanje.mockImplementation(async ({ impedimento }) => ({
    kind: 'TERMINAL',
    appliedNow: true,
    envelope: impedimento
      ? { outcome: 'REJECTED', rejection: impedimento }
      : {
          outcome: 'APPLIED',
          action: 'redeemLoyaltyPoints',
          originalResponse: { body: { data: { pointsRedeemed: 500, discountAmount: 5, newBalance: 0, order: { total: 95 } } } },
        },
  }))
  mockVista.mockResolvedValue({ ok: false, error: 'llegó al canje' })
})

describe('sin plan', () => {
  const puntos = {
    orderId: 'o1',
    search: 'ana',
    points: 500,
    confirm: true,
    expectedCustomerId: 'c1',
    expectedPoints: 500,
    expectedDiscount: 5,
    idempotencyKey: 'a51573e7-0000-4000-8000-0000000000aa',
  }

  it('canjea los puntos de quien ya ganó', async () => {
    mockGano.mockResolvedValue(true)
    expect(await llamar('redeem_loyalty_on_check', puntos)).toMatchObject({ ok: true, pointsRedeemed: 500 })
    expect(mockGano).toHaveBeenCalledWith('v1', 'c1')
  })

  it('quien nunca ganó: pide el plan y no canjea', async () => {
    mockGano.mockResolvedValue(false)
    expect(await llamar('redeem_loyalty_on_check', puntos)).toMatchObject({ ok: false, planRequired: true })
    expect(mockCanje).toHaveBeenCalledWith(expect.objectContaining({ impedimento: expect.objectContaining({ status: 403 }) }))
  })

  it.each([
    ['un premio ganado llega al canje', { id: 'r1' }, false, { error: 'llegó al canje' }],
    ['con los premios apagados por el dueño, no', { id: 'r1' }, true, { error: 'El negocio apagó los premios de la tarjeta de sellos.' }],
    ['sin ese premio en el negocio, pide el plan', null, false, { planRequired: true }],
  ])('%s', async (_n, premio, apagados, esperado) => {
    mockPremio.mockResolvedValue(premio)
    mockApagados.mockResolvedValue(apagados)
    expect(await llamar('redeem_stamp_reward', { orderId: 'o1', rewardId: 'r1' })).toMatchObject({ ok: false, ...esperado })
  })

  it('configurar algo más que los dos interruptores pide el plan', async () => {
    const r = await llamar('configure_loyalty', { active: true, redemptionRate: 5, confirm: true })
    expect(r).toMatchObject({ ok: false, planRequired: true })
    expect(mockGuardar).not.toHaveBeenCalled()
  })

  // Auditoría r1 #2 y r3 #1: los interruptores del programa nunca quieren decir «lo ya ganado»; eso es `set_earned_loyalty_use`.
  it.each([{ active: true }, { stampsEnabled: false }])('configure_loyalty %j pide el plan y no guarda', async cambio => {
    expect(await llamar('configure_loyalty', { ...cambio, confirm: true })).toMatchObject({ ok: false, planRequired: true })
    expect(mockGuardar).not.toHaveBeenCalled()
    expect(mockCambiar).not.toHaveBeenCalled()
  })

  it('set_earned_loyalty_use: primero enseña cómo queda, sin guardar; al confirmar cambia sólo lo pedido', async () => {
    mockLeer.mockResolvedValue({ customersWithPoints: 2, pendingRewards: 1 })
    mockCambiar.mockResolvedValue({ stampsActive: false })
    const previa = await llamar('set_earned_loyalty_use', { acceptStampRewards: false })
    expect(previa).toMatchObject({ requiresConfirmation: true, earned: { pendingRewards: 1 } }) // sin esto el catálogo no da la llave
    expect(previa.message).toMatch(/premios de sellos ya ganados ya no se aceptan.*nadie gana puntos ni sellos nuevos/)
    expect(mockCambiar).not.toHaveBeenCalled()

    expect(mockLeer).toHaveBeenCalledWith('v1', { pointsActive: undefined, stampsActive: false }) // la vista previa pone las mismas negativas
    expect((await llamar('set_earned_loyalty_use', { acceptPoints: true })).message).toMatch(/el programa de puntos queda prendido/)

    const r = await llamar('set_earned_loyalty_use', { acceptStampRewards: false, confirm: true })
    expect(r).toMatchObject({ ok: true, earned: { stampsActive: false } })
    expect(mockCambiar).toHaveBeenCalledWith('v1', { pointsActive: undefined, stampsActive: false }, 's1')
  })

  it('set_earned_loyalty_use: si el plan volvió antes de confirmar, se rechaza; sin decir qué, también', async () => {
    mockCambiar.mockRejectedValue(new ConflictError('Tu plan ya incluye la lealtad'))
    expect(await llamar('set_earned_loyalty_use', { acceptPoints: false, confirm: true })).toMatchObject({
      ok: false,
      error: expect.stringContaining('Tu plan ya incluye la lealtad'),
    })
    expect((await llamar('set_earned_loyalty_use', { confirm: true })).ok).toBe(false)
  })
})
