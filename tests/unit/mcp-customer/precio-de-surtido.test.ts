/** «Precio de surtido» de una presentación por el MCP (CEDIS fase 2, hz:5e629f81:D4): el previo enseña lo que de verdad va a quedar. */
import { registerInventoryTools } from '../../../src/mcp/tools/inventory'
import type { McpScope } from '../../../src/mcp/scope'

const mockListar = jest.fn()
const mockGuardar = jest.fn()

jest.mock('@/mcp/planGate', () => ({ planGateMessage: jest.fn().mockResolvedValue(null) }))
jest.mock('@/mcp/guard', () => ({ createGuard: () => ({ venueFilter: jest.fn(), requirePermission: jest.fn() }) }))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: jest.fn() }))
jest.mock('@/services/serialized-inventory/serializedInventory.service', () => ({ serializedInventoryService: {} }))
jest.mock('@/services/dashboard/productInventory.service', () => ({ adjustInventoryStock: jest.fn() }))
jest.mock('@/services/dashboard/rawMaterial.service', () => ({ createRawMaterial: jest.fn() }))
jest.mock('@/services/dashboard/rawMaterialPresentation.service', () => ({
  listPresentations: (...a: unknown[]) => mockListar(...a),
  setPresentations: (...a: unknown[]) => mockGuardar(...a),
}))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { rawMaterial: { findFirst: jest.fn().mockResolvedValue({ name: 'Huevo', unit: 'KILOGRAM' }) } },
}))

const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope
const llamar = async (tool: string, args: Record<string, unknown>) =>
  JSON.parse((await handlers.get(tool)!({ venueId: 'v1', rawMaterialId: 'rm1', ...args }, {})).content[0].text)
const guardada = { name: 'caja', factorToBase: 21.96, tareWeight: 1.2, transferPrice: 600, isPurchase: true, isDefaultOut: false }

beforeAll(() => {
  registerInventoryTools({ tool: (...a: unknown[]) => handlers.set(a[0] as string, a[a.length - 1] as never) } as never, scope)
})
beforeEach(() => {
  mockGuardar.mockReset().mockResolvedValue([guardada])
  mockListar.mockReset().mockResolvedValue([guardada])
})

it('la lectura dice el precio de surtido', async () => {
  const { presentaciones } = await llamar('raw_material_presentations', {})
  expect(presentaciones[0]).toMatchObject({ nombre: 'caja', precioDeSurtido: 600 })
})

it.each([
  ['cambia', { transferPrice: 900 }, '1 caja = 21.96 KILOGRAM (empaque vacío 1.2) (se surte a $900.00)'],
  ['sin mandarlo se conserva', {}, '1 caja = 21.96 KILOGRAM (empaque vacío 1.2) (se surte a $600.00)'],
  ['null lo quita', { transferPrice: null }, '1 caja = 21.96 KILOGRAM (empaque vacío 1.2)'],
])('previo: %s, y sin confirmar no guarda', async (_caso, campo, nuevo) => {
  const r = await llamar('set_raw_material_presentations', { presentations: [{ name: 'caja', factorToBase: 21.96, ...campo }] })
  expect(r.requiresConfirmation).toBe(true)
  expect(r.preview).toEqual({ actual: '1 caja = 21.96 KILOGRAM (empaque vacío 1.2) (se surte a $600.00)', nuevo })
  expect(mockGuardar).not.toHaveBeenCalled()
})

it('confirmado, manda el precio al mismo servicio que el panel', async () => {
  const presentations = [{ name: 'caja', factorToBase: 21.96, transferPrice: 900 }]
  await llamar('set_raw_material_presentations', { presentations, confirm: true })
  expect(mockGuardar).toHaveBeenCalledWith('v1', 'rm1', presentations, 's1')
})
