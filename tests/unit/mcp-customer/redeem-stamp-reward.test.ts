/**
 * Canjear el premio de la tarjeta de sellos desde el MCP. Tarjeta de sellos fase 1: ya no regala «lo más caro» a secas: regala la parte
 * que el premio congeló, y la vista previa dice QUÉ artículo recibe y por cuánto (la misma cuenta que hará el canje, sólo leyendo).
 */
import { registerLoyaltyTools } from '../../../src/mcp/tools/loyalty'
import type { McpScope } from '../../../src/mcp/scope'

const mockRedeem = jest.fn()
const mockPieza = jest.fn()
const mockAudit = jest.fn()
const mockPremio = jest.fn()
const mockCuenta = jest.fn()
const mockRenglon = jest.fn()

jest.mock('@/mcp/planGate', () => ({ planGateMessage: jest.fn().mockResolvedValue(null) }))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (v: string) => {
      if (v === 'foreign') throw new Error('ScopeError: venue out of scope')
      return { venueId: v }
    },
    requirePermission: jest.fn(),
  }),
}))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: (...a: unknown[]) => mockAudit(...(a as [])) }))
jest.mock('@/services/wallet/redeemStampReward.service', () => ({
  redeemStampReward: (...a: unknown[]) => mockRedeem(...(a as [])),
  piezaDelPremioEnTx: (...a: unknown[]) => mockPieza(...(a as [])),
}))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    stampReward: { findFirst: (...a: unknown[]) => mockPremio(...(a as [])) },
    order: { findFirst: (...a: unknown[]) => mockCuenta(...(a as [])) },
    orderItem: { findFirst: (...a: unknown[]) => mockRenglon(...(a as [])) },
  },
}))

const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const descriptions = new Map<string, string>()
const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope
const call = (args: Record<string, unknown>) => handlers.get('redeem_stamp_reward')!(args, {})
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text)

const PREMIO = { rewardLabel: 'Un café gratis', status: 'PENDING', expiresAt: null, rewardType: 'FREE_PRODUCT', rewardValue: null }
const CUENTA = { orderNumber: 'A-101', total: 165, paymentStatus: 'PENDING' }
const ARGS = { venueId: 'v1', orderId: 'o1', rewardId: 'rw1' }

beforeAll(() => {
  registerLoyaltyTools(
    {
      tool: (...a: unknown[]) => {
        handlers.set(a[0] as string, a[a.length - 1] as never)
        descriptions.set(a[0] as string, a[1] as string)
      },
    } as never,
    scope,
  )
})
beforeEach(() => {
  jest.clearAllMocks()
  mockPremio.mockResolvedValue(PREMIO)
  mockCuenta.mockResolvedValue(CUENTA)
})

describe('redeem_stamp_reward', () => {
  it('la descripción ya no promete «el más caro»: dice que el premio va a su artículo y que la vista previa lo dice', () => {
    const d = descriptions.get('redeem_stamp_reward')!
    expect(d).not.toMatch(/most expensive|priciest|el más caro/i)
    expect(d).toMatch(/preview/i)
    expect(d).toMatch(/item/i)
  })

  it('la vista previa del canje del MCP dice qué artículo recibe el premio y por cuánto', async () => {
    mockPieza.mockResolvedValue({ renglonId: 'oi-pan', faltante: null, monto: 45 })
    mockRenglon.mockResolvedValue({ productName: 'Pan dulce' })

    const out = parse(await call(ARGS))

    expect(out.requiresConfirmation).toBe(true)
    expect(out.lands).toEqual({ item: 'Pan dulce', discount: 45 })
    expect(out.message).toContain('Pan dulce')
    expect(out.message).toContain('$45.00')
    expect(out.message).toContain('$120.00') // la cuenta de $165 quedaría en $120
    // Lo calcula la misma regla del canje, sólo leyendo, y el renglón se busca en ESA cuenta.
    expect(mockPieza).toHaveBeenCalledWith(expect.anything(), 'v1', 'o1', 'rw1')
    expect(mockRenglon.mock.calls[0][0]).toMatchObject({ where: { id: 'oi-pan', orderId: 'o1' } })
    expect(mockRedeem).not.toHaveBeenCalled()
  })

  it('la vista previa no ofrece quemar un premio al que le falta su pieza: dice qué agregar', async () => {
    mockPieza.mockResolvedValue({ renglonId: null, faltante: 'Agrega Café para usar el premio' })

    const out = parse(await call(ARGS))

    expect(out).toEqual({ ok: false, error: 'Agrega Café para usar el premio' })
    expect(mockRedeem).not.toHaveBeenCalled()
  })

  it('sin pieza ni texto (cuenta en cero o premio dañado) la vista previa tampoco ofrece confirmar', async () => {
    mockPieza.mockResolvedValue({ renglonId: null, faltante: null })

    const out = parse(await call(ARGS))

    expect(out.ok).toBe(false)
    expect(out.requiresConfirmation).toBeUndefined()
    expect(out.error).toMatch(/nada sobre lo que aplicar|soporte/i)
  })

  it('un premio de porcentaje o de monto va a la cuenta entera: lo dice sin buscar pieza', async () => {
    mockPremio.mockResolvedValue({ ...PREMIO, rewardLabel: '20 % de descuento', rewardType: 'PERCENTAGE', rewardValue: 20 })

    const out = parse(await call(ARGS))

    expect(out.requiresConfirmation).toBe(true)
    expect(out.lands).toEqual({ wholeBill: true, type: 'PERCENTAGE', value: 20 })
    expect(out.message).toContain('20%')
    expect(mockPieza).not.toHaveBeenCalled()
  })

  it('un premio o una cuenta que no son de este negocio se dicen igual que antes', async () => {
    mockPremio.mockResolvedValue(null)
    expect(parse(await call(ARGS))).toEqual({ ok: false, error: 'Ese premio no existe en este negocio.' })
    mockPremio.mockResolvedValue(PREMIO)
    mockCuenta.mockResolvedValue(null)
    expect(parse(await call(ARGS))).toEqual({ ok: false, error: 'Esa cuenta no existe en este negocio.' })
  })

  it('con confirm:true canjea con quién lo hizo y deja su rastro', async () => {
    mockRedeem.mockResolvedValue({ discountAmount: 45, rewardLabel: 'Un café gratis' })

    const out = parse(await call({ ...ARGS, confirm: true }))

    expect(mockRedeem).toHaveBeenCalledWith('v1', 'o1', 'rw1', { staffId: 's1' })
    expect(out).toEqual({ ok: true, applied: 'Un café gratis', discountAmount: 45 })
    expect(mockAudit.mock.calls[0][1]).toMatchObject({ action: 'STAMP_REWARD_REDEEMED', data: { orderId: 'o1', discountAmount: 45 } })
  })
})
