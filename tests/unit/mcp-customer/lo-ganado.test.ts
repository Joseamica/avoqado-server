/** hz:39ee10e9:D2 (founder, 25-dic, «A»): por el MCP, usar o apagar lo YA ganado no pide el plan; configurar o usar sin haber ganado, sí. */
import { registerLoyaltyTools } from '../../../src/mcp/tools/loyalty'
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
  leerLoGanado: (...a: unknown[]) => mockLeer(...(a as [])),
  cambiarLoGanado: (...a: unknown[]) => mockCambiar(...(a as [])),
}))
jest.mock('@/services/mobile/loyalty.mobile.service', () => ({
  ...jest.requireActual('@/services/mobile/loyalty.mobile.service'),
  redeemPointsToOrder: (...a: unknown[]) => mockCanje(...(a as [])),
}))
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
    customer: { findMany: jest.fn().mockResolvedValue([{ id: 'c1', firstName: 'Ana', lastName: null, loyaltyPoints: 500 }]) },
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
  mockCanje.mockResolvedValue({ pointsRedeemed: 500, discountAmount: 5, newBalance: 0, order: { total: 95 } })
  mockVista.mockResolvedValue({ ok: false, error: 'llegó al canje' })
})

describe('sin plan', () => {
  const puntos = { orderId: 'o1', search: 'ana', points: 500, confirm: true }

  it('canjea los puntos de quien ya ganó', async () => {
    mockGano.mockResolvedValue(true)
    expect(await llamar('redeem_loyalty_on_check', puntos)).toMatchObject({ ok: true, pointsRedeemed: 500 })
    expect(mockGano).toHaveBeenCalledWith('v1', 'c1')
  })

  it('quien nunca ganó: pide el plan y no canjea', async () => {
    mockGano.mockResolvedValue(false)
    expect(await llamar('redeem_loyalty_on_check', puntos)).toMatchObject({ ok: false, planRequired: true })
    expect(mockCanje).not.toHaveBeenCalled()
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

  // Auditoría r1 #2: antes contestaba «ok» y dejaba un programa «activo» que nunca da puntos.
  it('«prende mi programa» sin nada ganado pide el plan y no guarda', async () => {
    mockLeer.mockResolvedValue({ customersWithPoints: 0, pendingRewards: 0 })
    expect(await llamar('configure_loyalty', { active: true, confirm: true })).toMatchObject({ ok: false, planRequired: true })
    expect(mockGuardar).not.toHaveBeenCalled()
    expect(mockCambiar).not.toHaveBeenCalled()
  })

  it('con algo ganado, los interruptores sólo cambian lo ya ganado y lo dicen; sin confirmar no guarda', async () => {
    mockLeer.mockResolvedValue({ customersWithPoints: 2, pendingRewards: 1 })
    mockCambiar.mockResolvedValue({ stampsActive: false })
    expect(await llamar('configure_loyalty', { stampsEnabled: false })).toMatchObject({
      requiresConfirmation: true, // sin esto el catálogo no da la llave y nunca se puede confirmar
      planRequired: true,
    })
    expect(mockCambiar).not.toHaveBeenCalled()

    const r = await llamar('configure_loyalty', { stampsEnabled: false, confirm: true })
    expect(r).toMatchObject({ ok: true, earned: { stampsActive: false } })
    expect(r.message).toMatch(/nadie gana puntos ni sellos nuevos/)
    expect(mockCambiar).toHaveBeenCalledWith('v1', { pointsActive: undefined, stampsActive: false }, 's1')
    expect(mockGuardar).not.toHaveBeenCalled()
  })
})
