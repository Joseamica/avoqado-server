/**
 * `set_raw_material_purchase_iva` (hz:b269897f:D8 · T11): sin `ivaCompra` lee; con él, vista previa «actual → nuevo» y, al
 * confirmar, escribe por el MISMO servicio que el panel (`updateRawMaterial`). Mock-first, sin base.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { configureToolCatalog, TOOL_EFFECTS } from '@/mcp/catalog'
import { DIRECTORY_TOOLS } from '@/mcp/directory/catalog'
import { registerAllTools } from '@/mcp/server'
import type { McpScope } from '@/mcp/scope'
import { registerPurchaseIvaTools } from '@/mcp/tools/purchaseIva'

const NOMBRE = 'set_raw_material_purchase_iva'
const mockFind = jest.fn()
const mockUpdate = jest.fn()
const mockPermiso = jest.fn()
const mockGate = jest.fn()

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { rawMaterial: { findFirst: (...a: unknown[]) => mockFind(...a) } },
}))
jest.mock('@/services/dashboard/rawMaterial.service', () => ({
  updateRawMaterial: (...a: unknown[]) => mockUpdate(...a),
}))
jest.mock('@/mcp/planGate', () => ({
  planGateMessage: (...a: unknown[]) => mockGate(...a),
  textoDePlanRequerido: jest.fn(),
}))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (v?: string) => ({ venueId: { in: [v ?? 'v1'] } }),
    requirePermission: (...a: unknown[]) => mockPermiso(...a),
  }),
}))

const handlers: Record<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>> = {}
const scope = {
  staffId: 's1',
  activeOrg: 'o1',
  allowedVenueIds: ['v1'],
  perVenueAccess: new Map(),
  scopes: ['mcp:read', 'mcp:write'],
} as unknown as McpScope
const call = (a: Record<string, unknown>) => handlers[NOMBRE](a, {})
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text)
const UPDATED = '2026-12-08T10:00:00.000Z'
const harina = { id: 'rm1', name: 'Harina', unit: 'KILOGRAM', ivaCompra: 'IVA_16', updatedAt: new Date(UPDATED) }

beforeAll(() => {
  registerPurchaseIvaTools(
    { tool: (...a: unknown[]) => (handlers[a[0] as string] = a[a.length - 1] as never) } as unknown as McpServer,
    scope,
  )
})
beforeEach(() => {
  jest.clearAllMocks()
  mockGate.mockResolvedValue(null)
  mockFind.mockResolvedValue(harina)
})

describe(NOMBRE, () => {
  it('sin ivaCompra sólo lee: el valor de hoy en español, permiso de lectura, sin escribir', async () => {
    const out = parse(await call({ venueId: 'v1', rawMaterialId: 'rm1' }))
    expect(out).toMatchObject({ ok: true, rawMaterialId: 'rm1', ivaCompra: 'IVA_16', ivaCompraTexto: '16 %' })
    expect(mockPermiso).toHaveBeenCalledWith('inventory:read', 'v1')
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('sin permiso: el error de permiso sale tal cual y no se escribe nada', async () => {
    mockPermiso.mockImplementation(() => {
      throw new Error('Permission denied: inventory:update')
    })
    await expect(
      call({ venueId: 'v1', rawMaterialId: 'rm1', ivaCompra: 'IVA_0', confirm: true, expectedUpdatedAt: UPDATED }),
    ).rejects.toThrow(/Permission denied/)
    expect(mockUpdate).not.toHaveBeenCalled()
    mockPermiso.mockReset()
  })

  it('con ivaCompra y sin confirmar: vista previa «16 % → Tasa 0 %», pide inventory:update y no escribe', async () => {
    const out = parse(await call({ venueId: 'v1', rawMaterialId: 'rm1', ivaCompra: 'IVA_0' }))
    expect(out).toMatchObject({
      ok: true,
      requiresConfirmation: true,
      expectedUpdatedAt: UPDATED,
      change: { from: { ivaCompra: 'IVA_16', texto: '16 %' }, to: { ivaCompra: 'IVA_0', texto: 'Tasa 0 %' } },
    })
    expect(out.message).toContain('16 %')
    expect(out.message).toContain('Tasa 0 %')
    expect(out.message).toMatch(/órdenes ya guardadas/)
    expect(mockPermiso).toHaveBeenCalledWith('inventory:update', 'v1')
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('al confirmar escribe por updateRawMaterial (el del panel) con el actor y la versión que se vio', async () => {
    mockUpdate.mockResolvedValue({ ...harina, ivaCompra: 'EXENTO' })
    const out = parse(await call({ venueId: 'v1', rawMaterialId: 'rm1', ivaCompra: 'EXENTO', confirm: true, expectedUpdatedAt: UPDATED }))
    expect(mockUpdate).toHaveBeenCalledWith('v1', 'rm1', { ivaCompra: 'EXENTO' }, 's1', UPDATED)
    expect(out).toMatchObject({
      ok: true,
      anterior: { ivaCompra: 'IVA_16', texto: '16 %' },
      nuevo: { ivaCompra: 'EXENTO', texto: 'Exento' },
    })
  })

  it('confirmar sin expectedUpdatedAt pide otra vista previa y no escribe', async () => {
    const out = parse(await call({ venueId: 'v1', rawMaterialId: 'rm1', ivaCompra: 'IVA_0', confirm: true }))
    expect(out).toMatchObject({ ok: false, needsInput: true })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it.each(['IVA_8', 'NO_OBJETO', ''])('un valor inválido (%p) da un error claro y no escribe', async valor => {
    const out = parse(await call({ venueId: 'v1', rawMaterialId: 'rm1', ivaCompra: valor, confirm: true, expectedUpdatedAt: UPDATED }))
    expect(out).toMatchObject({ ok: false, needsInput: true })
    expect(out.error).toMatch(/16 %.*Tasa 0 %.*Exento/)
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('el mismo valor de hoy no escribe', async () => {
    const out = parse(await call({ venueId: 'v1', rawMaterialId: 'rm1', ivaCompra: 'IVA_16', confirm: true, expectedUpdatedAt: UPDATED }))
    expect(out).toMatchObject({ ok: true, sinCambio: true })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('sin plan de inventario: planRequired y no lee ni escribe', async () => {
    mockGate.mockResolvedValue('Requiere PREMIUM')
    const out = parse(await call({ venueId: 'v1', rawMaterialId: 'rm1', ivaCompra: 'IVA_0' }))
    expect(out).toMatchObject({ ok: false, planRequired: true })
    expect(mockFind).not.toHaveBeenCalled()
  })

  it('un insumo que no es de la sucursal: error claro', async () => {
    mockFind.mockResolvedValue(null)
    const out = parse(await call({ venueId: 'v1', rawMaterialId: 'otro' }))
    expect(out).toMatchObject({ ok: false, needsInput: true })
  })
})

describe('catálogo', () => {
  it('es write, existe en el MCP libre y NO está en el certificado', async () => {
    expect(TOOL_EFFECTS[NOMBRE]).toBe('write')
    expect(DIRECTORY_TOOLS.has(NOMBRE)).toBe(false)
    const server = new McpServer({ name: 'iva', version: '1' })
    configureToolCatalog(server, scope)
    registerAllTools(server, scope, { serializedEnabled: true, whiteLabelEnabled: true, catalogEnabled: true })
    const client = new Client({ name: 'prueba', version: '1' })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(a), client.connect(b)])
    try {
      expect((await client.listTools()).tools.map(t => t.name)).toContain(NOMBRE)
    } finally {
      await client.close()
      await server.close()
    }
  })
})
