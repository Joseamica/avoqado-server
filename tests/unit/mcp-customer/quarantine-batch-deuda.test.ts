/**
 * D14 (hz:ddfcd1d0:D14), Codex r1 #11: con el insumo en negativo (una venta por receta restó sin existencia), liberar un lote
 * retenido paga primero esa deuda. La herramienta no puede anunciar que «regresan 5 al disponible» si 2 se van a cubrir lo vendido:
 * lo dice en la vista previa y, al confirmar, reporta lo que de verdad quedó en el lote.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Decimal } from '@prisma/client/runtime/library'
import { configureToolCatalog } from '@/mcp/catalog'
import { registerInventoryTools } from '@/mcp/tools/inventory'
import type { McpScope } from '@/mcp/scope'

const mockFindBatch = jest.fn()
const mockRelease = jest.fn()
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { stockBatch: { findFirst: (...a: unknown[]) => mockFindBatch(...a) } },
}))
jest.mock('@/services/dashboard/fifoBatch.service', () => ({
  getBatchesForRawMaterial: jest.fn(),
  quarantineBatch: jest.fn(),
  releaseBatchFromQuarantine: (...a: unknown[]) => mockRelease(...a),
}))
jest.mock('@/services/dashboard/rawMaterial.service', () => ({ adjustStock: jest.fn() }))
jest.mock('@/services/dashboard/productInventory.service', () => ({ adjustInventoryStock: jest.fn() }))
jest.mock('@/services/serialized-inventory/serializedInventory.service', () => ({ serializedInventoryService: {} }))
jest.mock('@/services/access/access.service', () => ({
  hasPermission: (a: { corePermissions: string[] }, p: string) => a.corePermissions.includes(p),
}))
jest.mock('@/mcp/planGate', () => ({ planGateMessage: async () => null }))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: jest.fn() }))

const lote = {
  id: 'lote-1',
  batchNumber: 'BATCH-20261202-001',
  status: 'QUARANTINED',
  remainingQuantity: new Decimal(5),
  unit: 'KILOGRAM',
  rawMaterial: { name: 'Queso', currentStock: new Decimal(-2) },
}
const args = { venueId: 'A', batchId: 'lote-1', accion: 'liberar', motivo: 'Pasó la revisión' }

async function connected() {
  const scope: McpScope = {
    staffId: 'daniel',
    activeOrg: 'org',
    scopes: ['mcp:read', 'mcp:write'],
    allowedVenueIds: ['A'],
    perVenueAccess: new Map([['A', { role: 'OWNER', corePermissions: ['inventory:read', 'inventory:adjust'] } as never]]),
  }
  const server = new McpServer({ name: 'quarantine-test', version: '1' })
  configureToolCatalog(server, scope)
  registerInventoryTools(server, scope)
  const client = new Client({ name: 'test', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(a), client.connect(b)])
  return {
    call: async (input: Record<string, unknown>) => {
      const result = await client.callTool({ name: 'quarantine_batch', arguments: input })
      return (result.structuredContent as { data?: Record<string, any> } | undefined)?.data
    },
    close: async () => {
      await client.close()
      await server.close()
    },
  }
}

let c: Awaited<ReturnType<typeof connected>>
beforeEach(async () => {
  jest.clearAllMocks()
  mockFindBatch.mockResolvedValue(lote)
  // Lo que devuelve el servicio: el lote liberado YA con la deuda pagada (5 − 2 = 3).
  mockRelease.mockResolvedValue({ ...lote, status: 'ACTIVE', remainingQuantity: new Decimal(3) })
  c = await connected()
})
afterEach(async () => c.close())

describe('quarantine_batch · liberar con el insumo en negativo (D14)', () => {
  it('la vista previa dice cuánto cubre lo vendido sin existencia y cuánto queda disponible', async () => {
    const data = await c.call(args)
    expect(data?.requiresConfirmation).toBe(true)
    expect(data?.message).toContain('2 KILOGRAM cubren lo que se vendió sin existencia')
    expect(data?.message).toContain('3 KILOGRAM quedan disponibles')
    expect(mockRelease).not.toHaveBeenCalled()
  })

  it('al confirmar, reporta lo que de verdad quedó en el lote', async () => {
    const preview = await c.call(args)
    const data = await c.call({ ...args, confirm: true, confirmationToken: preview?.confirmationToken })
    expect(mockRelease).toHaveBeenCalledTimes(1)
    expect(data).toMatchObject({ ok: true, disponible: 3, cubrioDeuda: 2 })
  })

  it('sin deuda, la vista previa queda como antes', async () => {
    mockFindBatch.mockResolvedValue({ ...lote, rawMaterial: { name: 'Queso', currentStock: new Decimal(4) } })
    const data = await c.call(args)
    expect(data?.message).toContain('regresa 5 KILOGRAM al disponible')
  })
})
