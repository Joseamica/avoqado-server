import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { registerInventoryTools } from '../../../src/mcp/tools/inventory'
import type { McpScope } from '../../../src/mcp/scope'
import prisma from '@/utils/prismaClient'

jest.mock('@/mcp/planGate', () => ({ planGateMessage: jest.fn().mockResolvedValue(null) }))
jest.mock('@/mcp/guard', () => ({ createGuard: () => ({ venueFilter: jest.fn(), requirePermission: jest.fn() }) }))
jest.mock('@/services/serialized-inventory/serializedInventory.service', () => ({ serializedInventoryService: {} }))
jest.mock('@/services/dashboard/productInventory.service', () => ({ exigirQueAlcance: jest.fn(), adjustInventoryStock: jest.fn() }))
jest.mock('@/services/dashboard/rawMaterial.service', () => ({ exigirCostoSiSeCompra: jest.fn(), createRawMaterial: jest.fn() }))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: jest.fn() }))
jest.mock('@/utils/prismaClient', () => ({ __esModule: true, default: { rawMaterial: { findFirst: jest.fn() } } }))

// El portal del directorio de Claude marca «Add a type to these parameters» cuando un parámetro sale como
// `{"$ref": "#/properties/otro"}`: pasa al reutilizar la MISMA instancia de Zod en dos campos de una herramienta.
it('cada parámetro de las herramientas de inventario declara su tipo, sin $ref a otro parámetro', async () => {
  const server = new McpServer({ name: 'inventory-schema', version: '1' })
  const client = new Client({ name: 'test', version: '1' })
  registerInventoryTools(server, { staffId: 's', activeOrg: 'o', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope)
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(a), client.connect(b)])
  try {
    const { tools } = await client.listTools()
    const sinTipo: string[] = []
    for (const t of tools) {
      for (const [k, v] of Object.entries((t.inputSchema.properties ?? {}) as Record<string, Record<string, unknown>>)) {
        if ('$ref' in v || !(v.type || v.anyOf || v.enum)) sinTipo.push(`${t.name}.${k}`)
      }
    }
    expect(tools.map(t => t.name)).toEqual(expect.arrayContaining(['create_raw_material', 'update_raw_material']))
    expect(sinTipo).toEqual([])
  } finally {
    await client.close()
    await server.close()
  }
})

// hz:ca369b5a:D1: el costo por unidad de un insumo admite 8 decimales ($0.00004 por mg); lo que antes mandaba 4 sigue pasando.
it.each([
  ['20.1234', true],
  ['0.00004', true],
  ['0.12345678', true],
  ['0.123456789', false],
  // El tope es el de la columna (menos de un millón, 8 decimales), el mismo que el panel (Codex D1 código r3 #7).
  ['999999.99999999', true],
  ['1000000', false],
])('update_raw_material: un costo de %s %s', async (costo, pasa) => {
  const server = new McpServer({ name: 'inventory-cost', version: '1' })
  const client = new Client({ name: 'test', version: '1' })
  registerInventoryTools(server, { staffId: 's', activeOrg: 'o', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope)
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(a), client.connect(b)])
  // Codex D1 código r3 #8: con Prisma vacío la herramienta tronaba al buscar el insumo y la prueba pasaba igual; ahora encuentra
  // uno y lo que pasa debe devolver la vista previa con el costo pedido.
  ;(prisma.rawMaterial.findFirst as jest.Mock).mockResolvedValue({
    id: 'rm',
    name: 'Azafrán',
    unit: 'MILLIGRAM',
    costPerUnit: 0.00005,
    minimumStock: 0,
    reorderPoint: 0,
    maximumStock: null,
    updatedAt: new Date('2026-12-05T12:00:00.000Z'),
  })
  try {
    const texto = await client
      .callTool({ name: 'update_raw_material', arguments: { venueId: 'v1', rawMaterialId: 'rm', costPerUnit: Number(costo) } })
      .then(
        r => JSON.stringify(r.content),
        (e: Error) => e.message,
      )
    // Codex D1 código r2 #9: lo que pasa no puede rebotar en la validación por OTRO motivo (antes sólo se buscaba un mensaje).
    if (pasa) {
      const vista = JSON.parse(JSON.parse(texto)[0].text)
      expect(vista).toEqual(expect.objectContaining({ ok: true, requiresConfirmation: true, rawMaterialId: 'rm' }))
      expect(vista.change.to).toEqual({ costPerUnit: Number(costo) })
    } else expect(texto).toMatch(/El costo admite hasta 8 decimales|El costo por unidad debe ser menor a \$1,000,000/)
  } finally {
    await client.close()
    await server.close()
  }
})
