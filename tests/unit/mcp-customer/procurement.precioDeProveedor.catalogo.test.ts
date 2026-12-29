/**
 * `set_supplier_price` atravesando el catálogo REAL (Codex r1 #1, hz:b3f543f2:D2): la confirmación habitual —los
 * `confirmationArguments` y el token de la vista previa— tiene que aplicarse, atando la tarifa que se VIO (`expectedPricingId`).
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { configureToolCatalog } from '@/mcp/catalog'
import type { McpScope } from '@/mcp/scope'
import { registerProcurementTools } from '@/mcp/tools/procurement'

const mockCreate = jest.fn()
const tarifa = jest.fn()
const guardo = jest.fn()
jest.mock('@/services/dashboard/supplier.service', () => ({
  ...jest.requireActual('@/services/dashboard/supplier.service'),
  createSupplierPricing: (...a: unknown[]) => mockCreate(...a),
  tarifaVigente: () => ({ active: true }),
  createSupplier: jest.fn(),
  getSuppliersPage: jest.fn(),
  updateSupplier: jest.fn(),
}))
jest.mock('@/mcp/planGate', () => ({ planGateMessage: jest.fn().mockResolvedValue(null) }))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: jest.fn(), mcpProvenance: async () => ({ source: 'customer-mcp' }) }))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    supplier: { findFirst: jest.fn().mockResolvedValue({ name: 'Proveedor B' }) },
    rawMaterial: { findFirst: jest.fn().mockResolvedValue({ name: 'Harina', unit: 'KILOGRAM' }) },
    venue: { findUnique: jest.fn().mockResolvedValue({ timezone: 'America/Mexico_City' }) },
    supplierPricing: { findFirst: (...a: unknown[]) => tarifa(...a) },
  },
}))
jest.mock('@/services/access/access.service', () => ({
  hasPermission: (access: { corePermissions: string[] }, permission: string) => access.corePermissions.includes(permission),
}))

const venueId = 'cm12345678901234567890123'
const scope: McpScope = {
  staffId: 'cm32345678901234567890123',
  activeOrg: 'cm42345678901234567890123',
  scopes: ['mcp:read', 'mcp:write'],
  allowedVenueIds: [venueId],
  perVenueAccess: new Map([[venueId, { corePermissions: ['inventory:read', 'inventory:create'] } as never]]),
}

let server: McpServer
let client: Client
const call = async (a: Record<string, unknown>) => {
  const r = await client.callTool({ name: 'set_supplier_price', arguments: a })
  return JSON.parse((r.content as Array<{ text: string }>)[0].text)
}

beforeEach(async () => {
  jest.clearAllMocks()
  const antes = { ...{ id: 'tB', pricePerUnit: 25.5, unit: 'KILOGRAM' }, ...{ minimumQuantity: 1, bulkDiscount: null, effectiveTo: null } }
  tarifa.mockResolvedValue(antes)
  mockCreate.mockImplementation(async (...a: any[]) => {
    a[3].revisar({ antes, queda: { ...antes, id: 'tB2', pricePerUnit: 28 }, siguiente: null })
    guardo(...a)
  })
  server = new McpServer({ name: 'compras', version: '1' })
  configureToolCatalog(server, scope)
  registerProcurementTools(server, scope)
  client = new Client({ name: 'precio-dos-pasos', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(a), client.connect(b)])
})
afterEach(async () => {
  await client.close()
  await server.close()
})

describe('set_supplier_price con el catálogo real', () => {
  it('🔴 #1: vista previa $25.50 → $28 y la confirmación con lo firmado cambia la tarifa que se vio', async () => {
    const preview = await call({ venueId, supplierId: 'sup1', rawMaterialId: 'rm1', pricePerUnit: 28 })
    expect(preview.requiresConfirmation).toBe(true)
    expect(preview.confirmationArguments).toMatchObject({ expectedPricingId: 'tB' })

    const out = await call({ ...preview.confirmationArguments, confirm: true, confirmationToken: preview.confirmationToken })

    expect(out.ok).toBe(true)
    expect(guardo).toHaveBeenCalledWith(venueId, 'sup1', expect.objectContaining({ replacesPricingId: 'tB', pricePerUnit: 28 }), {
      staffId: scope.staffId,
      source: 'customer-mcp',
      revisar: expect.any(Function),
    })
  })

  it('la confirmación con otra versión que la firmada no pasa', async () => {
    const preview = await call({ venueId, supplierId: 'sup1', rawMaterialId: 'rm1', pricePerUnit: 28 })
    const out = await call({
      ...preview.confirmationArguments,
      expectedPricingId: 'otra',
      confirm: true,
      confirmationToken: preview.confirmationToken,
    })
    expect(out.needsInput).toBe(true)
    expect(guardo).not.toHaveBeenCalled()
  })
})
