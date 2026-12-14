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
const LECTURA = 'raw_material_purchase_iva'
const mockFind = jest.fn()
const mockUpdate = jest.fn()
const mockPermiso = jest.fn()
const mockGate = jest.fn()
const mockAudit = jest.fn()
const mockVenueFilter = jest.fn()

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
    venueFilter: (v?: string) => {
      mockVenueFilter(v)
      return { venueId: { in: [v ?? 'v1'] } }
    },
    requirePermission: (...a: unknown[]) => mockPermiso(...a),
  }),
}))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: (...a: unknown[]) => mockAudit(...a) }))

const handlers: Record<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>> = {}
const scope = {
  staffId: 's1',
  activeOrg: 'o1',
  allowedVenueIds: ['v1'],
  perVenueAccess: new Map(),
  scopes: ['mcp:read', 'mcp:write'],
} as unknown as McpScope
const call = (a: Record<string, unknown>) => handlers[NOMBRE](a, {})
const leer = (a: Record<string, unknown>) => handlers[LECTURA](a, {})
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
    // S4 (c): el aviso dice lo que de verdad pasa con lo ya guardado y con lo que se vuelve a abrir
    expect(out.message).toContain(
      'Las órdenes ya guardadas conservan su IVA y sus importes. Un borrador o una orden rechazada con IVA por renglón que se vuelva a abrir con «Editar» toma el IVA nuevo, y el panel lo enseña antes de guardar.',
    )
    expect(out.message).not.toMatch(/Sólo afecta las órdenes de compra nuevas/)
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

  it('S2 (c): al confirmar deja el rastro del MCP con el antes y el después; la vista previa no', async () => {
    await call({ venueId: 'v1', rawMaterialId: 'rm1', ivaCompra: 'EXENTO' })
    expect(mockAudit).not.toHaveBeenCalled()
    mockUpdate.mockResolvedValue({ ...harina, ivaCompra: 'EXENTO' })
    await call({ venueId: 'v1', rawMaterialId: 'rm1', ivaCompra: 'EXENTO', confirm: true, expectedUpdatedAt: UPDATED })
    expect(mockAudit).toHaveBeenCalledTimes(1)
    expect(mockAudit).toHaveBeenCalledWith(scope, {
      action: 'RAW_MATERIAL_UPDATED',
      entity: 'RawMaterial',
      entityId: 'rm1',
      venueId: 'v1',
      data: { name: 'Harina', ivaCompraChanged: true, oldIvaCompra: 'IVA_16', newIvaCompra: 'EXENTO' },
    })
  })

  it('S2 (c): si la escritura falla no deja rastro del MCP', async () => {
    mockUpdate.mockRejectedValueOnce(new Error('El insumo cambió. Solicita una nueva vista previa antes de editarlo.'))
    await expect(
      call({ venueId: 'v1', rawMaterialId: 'rm1', ivaCompra: 'EXENTO', confirm: true, expectedUpdatedAt: UPDATED }),
    ).rejects.toThrow(/cambió/)
    expect(mockAudit).not.toHaveBeenCalled()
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

describe(LECTURA, () => {
  it('lee el IVA de compra de hoy en español, con su sucursal, permiso de lectura y sin escribir', async () => {
    const out = parse(await leer({ venueId: 'v1', rawMaterialId: 'rm1' }))
    expect(out).toEqual({
      ok: true,
      venueId: 'v1',
      rawMaterialId: 'rm1',
      ingredient: 'Harina',
      ivaCompra: 'IVA_16',
      ivaCompraTexto: '16 %',
      message: '"Harina" se compra con IVA 16 %.',
    })
    expect(mockVenueFilter).toHaveBeenCalledWith('v1')
    expect(mockPermiso).toHaveBeenCalledWith('inventory:read', 'v1')
    expect(mockPermiso).not.toHaveBeenCalledWith('inventory:update', 'v1')
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(mockAudit).not.toHaveBeenCalled()
    // sólo un insumo activo de ESTA sucursal
    expect(mockFind.mock.calls[0][0].where).toMatchObject({ id: 'rm1', venueId: 'v1', active: true, deletedAt: null })
  })

  it('devuelve lo mismo que la consulta sin ivaCompra de la tool de cambio', async () => {
    const deLectura = parse(await leer({ venueId: 'v1', rawMaterialId: 'rm1' }))
    const deCambio = parse(await call({ venueId: 'v1', rawMaterialId: 'rm1' }))
    expect(deLectura).toEqual(deCambio)
  })

  it('sin plan de inventario: planRequired y no lee', async () => {
    mockGate.mockResolvedValue('Requiere PREMIUM')
    const out = parse(await leer({ venueId: 'v1', rawMaterialId: 'rm1' }))
    expect(out).toMatchObject({ ok: false, planRequired: true })
    expect(mockFind).not.toHaveBeenCalled()
  })

  it('un insumo que no es de la sucursal: error claro', async () => {
    mockFind.mockResolvedValue(null)
    const out = parse(await leer({ venueId: 'v1', rawMaterialId: 'otro' }))
    expect(out).toMatchObject({ ok: false, needsInput: true })
  })
})

describe('textos de las tools', () => {
  const descripciones: Record<string, string> = {}
  beforeAll(() => {
    registerPurchaseIvaTools({ tool: (...a: unknown[]) => (descripciones[a[0] as string] = a[1] as string) } as unknown as McpServer, scope)
  })

  it('la de cambio manda a la de lectura para sólo leer y dice qué pide cambiar', () => {
    const d = descripciones[NOMBRE]
    expect(d).toContain(LECTURA)
    expect(d).not.toMatch(/Reading requires inventory:read/)
    expect(d).toMatch(/inventory:update/)
    expect(d).toMatch(/mcp:write/)
    // lo mismo que la vista previa: lo guardado se conserva; un borrador o rechazada reabierta con «Editar» toma el nuevo
    expect(d).toMatch(/draft or rejected/i)
    expect(d).not.toMatch(/Changing it never touches purchase orders already saved/)
  })

  it('la de lectura dice que es de sólo lectura y pide inventory:read', () => {
    expect(descripciones[LECTURA]).toMatch(/read-only/i)
    expect(descripciones[LECTURA]).toMatch(/inventory:read/)
  })
})

describe('catálogo', () => {
  it('la lectura es read, existe en el MCP libre y NO está en el certificado', async () => {
    expect(TOOL_EFFECTS[LECTURA]).toBe('read')
    expect(DIRECTORY_TOOLS.has(LECTURA)).toBe(false)
    expect(DIRECTORY_TOOLS.has('list_raw_materials')).toBe(true)
  })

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
      const nombres = (await client.listTools()).tools.map(t => t.name)
      expect(nombres).toContain(NOMBRE)
      expect(nombres).toContain(LECTURA)
    } finally {
      await client.close()
      await server.close()
    }
  })
})
