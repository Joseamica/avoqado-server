import { registerMenuTools } from '@/mcp/tools/menu'
import type { McpScope } from '@/mcp/scope'

// hz:99e19f75:D2: por la IA también se puede dejar gratis una clase o una cita; un producto normal se rechaza desde la vista previa.
const mockProducts = jest.fn()
const mockUpdate = jest.fn()
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { product: { findMany: (...a: unknown[]) => mockProducts(...a) } },
}))
jest.mock('@/services/dashboard/product.dashboard.service', () => ({
  createProduct: jest.fn(),
  getProduct: jest.fn(),
  updateProduct: (...a: unknown[]) => mockUpdate(...a),
}))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: jest.fn() }))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({ venueFilter: (v: string) => ({ venueId: { in: [v] } }), requirePermission: jest.fn() }),
}))

type Tool = { esquema: { price: { safeParse: (v: unknown) => { success: boolean } } }; correr: (a: object, e: unknown) => Promise<any> }
const tools = new Map<string, Tool>()
beforeAll(() => {
  registerMenuTools(
    { tool: (...a: any[]) => tools.set(a[0], { esquema: a[2], correr: a[a.length - 1] }) } as never,
    { staffId: 's', activeOrg: 'o', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as unknown as McpScope,
  )
})
beforeEach(() => jest.clearAllMocks())

const pedir = async (args: object) =>
  JSON.parse((await tools.get('set_menu_item_price')!.correr({ venueId: 'v1', name: 'Yoga', price: 0, ...args }, {})).content[0].text)

it('acepta $0 y rechaza un negativo', () => {
  const { price } = tools.get('set_menu_item_price')!.esquema
  expect(price.safeParse(0).success).toBe(true)
  expect(price.safeParse(-1).success).toBe(false)
})

it.each(['CLASS', 'APPOINTMENTS_SERVICE'])('%s: vista previa y confirmación a $0', async type => {
  mockProducts.mockResolvedValue([{ id: 'p1', name: 'Yoga', price: 1, active: true, type }])
  mockUpdate.mockResolvedValue({ id: 'p1', name: 'Yoga', price: 0 })
  const vista = await pedir({})
  expect(vista).toMatchObject({ requiresConfirmation: true, change: { from: 1, to: 0 } })
  await pedir({ confirm: true, resolvedProductId: vista.resolvedProductId, expectedSourceFingerprint: vista.expectedSourceFingerprint })
  expect(mockUpdate.mock.calls[0][2]).toEqual({ price: 0 })
})

it('un producto normal a $0 se rechaza sin ofrecer confirmar', async () => {
  mockProducts.mockResolvedValue([{ id: 'p1', name: 'Agua', price: 30, active: true, type: 'BEVERAGE' }])
  const r = await pedir({})
  expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/clase o un servicio con cita/i) })
  expect(r.requiresConfirmation).toBeUndefined()
  expect(mockUpdate).not.toHaveBeenCalled()
})
