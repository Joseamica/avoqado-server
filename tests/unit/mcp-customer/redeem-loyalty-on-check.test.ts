/**
 * hz:39ee10e9:D3 (y D18, 12-nov): el MCP `redeem_loyalty_on_check` es «previa → confirm:true». La previa entrega la llave y lo que se
 * vio; al confirmar va todo al canje con llave, el mismo de la caja. El recorrido contra Postgres y con el catálogo real:
 * tests/integration/mcp/canjeDePuntosUnaVez.integration.test.ts.
 */
import { registerLoyaltyTools } from '../../../src/mcp/tools/loyalty'
import type { McpScope } from '../../../src/mcp/scope'

const mockCustomerFind = jest.fn()
const mockPrevia = jest.fn()
const mockCanje = jest.fn()
const mockAnterior = jest.fn()
const mockAudit = jest.fn()

jest.mock('@/mcp/planGate', () => ({ planGateMessage: jest.fn().mockResolvedValue(null) }))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    tienePermiso: () => true,
    venueFilter: (v: string) => ({ venueId: { in: [v] } }),
    requirePermission: () => undefined,
  }),
}))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: (...a: unknown[]) => mockAudit(...(a as [])) }))
jest.mock('@/services/mobile/loyalty.mobile.service', () => {
  const real = jest.requireActual('@/services/mobile/loyalty.mobile.service')
  return {
    ...real,
    previaDelCanjeEnCuenta: (...a: unknown[]) => mockPrevia(...(a as [])),
  }
})
jest.mock('@/services/mobile/canjeDePuntosConLlave', () => ({ canjearPuntosConLlave: (...a: unknown[]) => mockCanje(...(a as [])) }))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    loyaltyConfig: { findFirst: jest.fn() },
    customer: { findMany: (...a: unknown[]) => mockCustomerFind(...(a as [])), findFirst: async () => ana },
    orderDiscount: { findFirst: (...a: unknown[]) => mockAnterior(...(a as [])) },
    staffVenue: { findFirst: jest.fn() },
  },
}))

const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope
const call = (args: Record<string, unknown>) => handlers.get('redeem_loyalty_on_check')!(args, {})
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text)
const ana = { id: 'c1', firstName: 'Ana', lastName: 'López', loyaltyPoints: 500 }

beforeAll(() => {
  registerLoyaltyTools({ tool: (...a: unknown[]) => handlers.set(a[0] as string, a[a.length - 1] as never) } as never, scope)
})
beforeEach(() => {
  jest.clearAllMocks()
  mockAnterior.mockResolvedValue(null)
  mockCustomerFind.mockResolvedValue([ana])
})

const pedido = { venueId: 'v1', orderId: 'o1', search: 'ana', points: 1000 }
const visto = {
  expectedCustomerId: 'c1',
  expectedDiscount: 0.14,
  expectedPoints: 28,
  idempotencyKey: '7f0c1d1e-0000-4000-8000-000000000001',
}
const aplicado = (appliedNow: boolean) => ({
  kind: 'TERMINAL',
  appliedNow,
  envelope: {
    outcome: 'APPLIED',
    action: 'redeemLoyaltyPoints',
    originalResponse: { body: { data: { pointsRedeemed: 28, discountAmount: 0.14, newBalance: 972, order: { total: 99.86 } } } },
  },
})

describe('redeem_loyalty_on_check', () => {
  it('la previa entrega lo que se vio y una llave nueva cada vez, y no canjea', async () => {
    mockPrevia.mockResolvedValue({ ok: true, puntos: 28, monto: 0.14, vista: { balance: 1000, minPointsRedeem: 10 } })
    const [a, b] = [parse(await call(pedido)), parse(await call(pedido))]
    expect(a).toMatchObject({ requiresConfirmation: true, expectedCustomerId: 'c1', expectedDiscount: 0.14, expectedPoints: 28 })
    expect(a.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/)
    expect(b.idempotencyKey).not.toBe(a.idempotencyKey)
    expect(mockCanje).not.toHaveBeenCalled()
  })

  it('al confirmar manda la llave, la clienta que se vio y el candado de la oferta con los puntos que se queman (pide 1,000, se queman 28)', async () => {
    mockCanje.mockResolvedValue(aplicado(true))
    const out = parse(await call({ ...pedido, ...visto, confirm: true }))
    expect(mockCustomerFind).not.toHaveBeenCalled() // no se vuelve a buscar: es la que se vio
    expect(mockCanje).toHaveBeenCalledWith(
      expect.objectContaining({
        venueId: 'v1',
        actorId: 's1',
        operation: expect.objectContaining({ id: visto.idempotencyKey }),
        manifest: {
          action: 'redeemLoyaltyPoints',
          refs: { orderId: 'o1', customerId: 'c1' },
          payload: { points: 1000, expectedDiscountAmount: 0.14 },
        },
        esperado: { monto: 0.14, puntos: 28 },
      }),
    )
    expect(out).toMatchObject({ ok: true, customer: 'Ana López', pointsRedeemed: 28, orderTotal: 99.86 })
    expect(out.alreadyRedeemed).toBeUndefined()
    expect(mockAudit).toHaveBeenCalledTimes(1)
  })

  it('si ya estaba hecho lo dice y no firma otra vez la bitácora', async () => {
    mockCanje.mockResolvedValue(aplicado(false))
    expect(parse(await call({ ...pedido, ...visto, confirm: true }))).toMatchObject({ ok: true, alreadyRedeemed: true })
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it('un rechazo sale con su código y su texto', async () => {
    mockCanje.mockResolvedValue({
      kind: 'TERMINAL',
      envelope: { outcome: 'REJECTED', rejection: { code: 'LOYALTY_OFFER_CHANGED', message: 'La cuenta cambió: 10 puntos por $1.00' } },
    })
    const out = parse(await call({ ...pedido, ...visto, confirm: true }))
    expect(out).toMatchObject({ ok: false, code: 'LOYALTY_OFFER_CHANGED', error: expect.stringContaining('10 puntos por $1.00') })
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it('no se sabe si quedó: pide repetir ESTA confirmación, no otra', async () => {
    mockCanje.mockResolvedValue({ kind: 'RETRY', code: 'OPERATION_OUTCOME_PENDING' })
    expect(parse(await call({ ...pedido, ...visto, confirm: true }))).toMatchObject({
      ok: false,
      retry: true,
      error: expect.stringContaining('Repite esta misma confirmación'),
    })
  })

  it.each(Object.keys(visto))('sin `%s` no canjea: pide la vista previa otra vez', async campo => {
    const out = parse(await call({ ...pedido, ...visto, [campo]: undefined, confirm: true }))
    expect(out).toMatchObject({ ok: false, needsInput: true })
    expect(mockCanje).not.toHaveBeenCalled()
  })
})
