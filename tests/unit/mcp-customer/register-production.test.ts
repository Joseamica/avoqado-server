/**
 * hz:ddfcd1d0:D4 (dirección B), regla 5 del spec: `register_production` en dos pasos sobre ids (Codex r4 #5: se confirma lo
 * que se VIO, nunca un nombre re-resuelto) y con una clave que se puede volver a pedir para recuperar lo ya registrado aunque
 * el permiso de confirmar haya vencido (Codex r4 #6).
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Decimal } from '@prisma/client/runtime/library'
import { configureToolCatalog } from '@/mcp/catalog'
import { registerProductionTools } from '@/mcp/tools/produccion'
import type { McpScope } from '@/mcp/scope'

const mockFindMany = jest.fn()
const mockFindRun = jest.fn()
const mockRegistrar = jest.fn()
const mockPlan = jest.fn()
const mockAudit = jest.fn()
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    rawMaterial: { findMany: (...a: unknown[]) => mockFindMany(...a) },
    inventoryProductionRun: { findUnique: (...a: unknown[]) => mockFindRun(...a) },
  },
}))
jest.mock('@/services/inventory/produccion.service', () => ({
  ...jest.requireActual('@/services/inventory/produccion.service'),
  registrarProduccion: (...a: unknown[]) => mockRegistrar(...a),
}))
jest.mock('@/services/access/access.service', () => ({
  hasPermission: (a: { corePermissions: string[] }, p: string) => a.corePermissions.includes(p),
}))
jest.mock('@/mcp/planGate', () => ({ planGateMessage: (...a: unknown[]) => mockPlan(...a) }))
jest.mock('@/mcp/audit', () => ({
  auditMcpWrite: (...a: unknown[]) => mockAudit(...a),
  mcpProvenance: async () => ({ source: 'customer-mcp', mcpClientId: 'cli-1' }),
}))

const { huellaDeProduccion } = jest.requireActual('@/services/inventory/produccion.service')

const tool = 'register_production'
const CONCHA = 'craw0000000000000000000cc'
const HARINA = 'craw0000000000000000000hh'
const concha = {
  id: CONCHA,
  name: 'Concha horneada',
  sku: 'CONCHA-H',
  unit: 'PIECE',
  currentStock: new Decimal(-2),
  active: true,
  producedInHouse: true,
}
const args = { venueId: 'A', items: [{ rawMaterialId: CONCHA, quantity: 40 }] }

async function connected() {
  const scope: McpScope = {
    staffId: 'daniel',
    activeOrg: 'org',
    scopes: ['mcp:read', 'mcp:write'],
    allowedVenueIds: ['A', 'B'],
    perVenueAccess: new Map([
      ['A', { role: 'OWNER', corePermissions: ['inventory:read', 'inventory:adjust'] } as never],
      ['B', { role: 'CASHIER', corePermissions: ['inventory:read'] } as never],
    ]),
  }
  const server = new McpServer({ name: 'produccion-test', version: '1' })
  configureToolCatalog(server, scope)
  registerProductionTools(server, scope)
  const client = new Client({ name: 'test', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(a), client.connect(b)])
  return {
    call: async (input: Record<string, unknown>) => {
      const result = await client.callTool({ name: tool, arguments: input })
      return { result, data: (result.structuredContent as { data?: Record<string, any> } | undefined)?.data }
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
  mockFindMany.mockResolvedValue([concha])
  mockFindRun.mockResolvedValue(null)
  mockPlan.mockResolvedValue(null)
  mockRegistrar.mockImplementation(async (_v, _s, { idempotencyKey }) => ({
    runId: 'crun1',
    replayed: false,
    items: [{ rawMaterialId: CONCHA, name: 'Concha horneada', unit: 'PIECE', quantity: '40', newStock: '38' }],
    idempotencyKey,
  }))
  c = await connected()
})
afterEach(async () => c.close())

describe('register_production (hz:ddfcd1d0:D4)', () => {
  it('vista previa: enseña «antes → después» y una clave, sin escribir', async () => {
    const { data } = await c.call(args)
    expect(data).toMatchObject({
      requiresConfirmation: true,
      idempotencyKey: expect.stringMatching(/^[A-Za-z0-9_-]{8,100}$/),
      items: [{ rawMaterialId: CONCHA, name: 'Concha horneada', sku: 'CONCHA-H', unit: 'PIECE', from: -2, quantity: 40, to: 38 }],
    })
    // Dos insumos con el mismo nombre se distinguen por su SKU en el texto que ve el operador (Codex código r1 #9).
    expect(data?.message).toContain('(SKU CONCHA-H)')
    expect(data?.confirmationArguments).toMatchObject({ idempotencyKey: data?.idempotencyKey, items: args.items })
    expect(mockFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: { venueId: 'A', id: { in: [CONCHA] }, deletedAt: null } }))
    expect(mockRegistrar).not.toHaveBeenCalled()
  })

  it('confirma con la clave y los ids que se vieron, por el servicio compartido y con el origen MCP', async () => {
    const { data } = await c.call(args)
    const ok = await c.call({ ...data?.confirmationArguments, confirm: true, confirmationToken: data?.confirmationToken })
    expect(ok.data).toMatchObject({ ok: true, runId: 'crun1', replayed: false })
    // Con la procedencia del MCP (qué app lo pidió) para la bitácora del servicio.
    expect(mockRegistrar).toHaveBeenCalledWith('A', 'daniel', { idempotencyKey: data?.idempotencyKey, items: args.items }, 'MCP', {
      source: 'customer-mcp',
      mcpClientId: 'cli-1',
    })
    // El servicio ya escribe su ActivityLog con origen MCP: no se duplica.
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it('no confirma sin token, ni con otra cantidad u otro insumo', async () => {
    expect((await c.call({ ...args, confirm: true })).data?.needsInput).toBe(true)
    const { data } = await c.call(args)
    const otra = { ...data?.confirmationArguments, items: [{ rawMaterialId: CONCHA, quantity: 80 }] }
    expect((await c.call({ ...otra, confirm: true, confirmationToken: data?.confirmationToken })).data?.needsInput).toBe(true)
    expect(mockRegistrar).not.toHaveBeenCalled()
  })

  it('con una clave ya registrada y el mismo contenido: devuelve lo guardado sin pedir confirmar ni escribir', async () => {
    mockFindRun.mockResolvedValue({
      requestHash: huellaDeProduccion(args.items),
      result: { runId: 'crun-viejo', items: [{ rawMaterialId: CONCHA, quantity: '40', newStock: '38' }] },
    })
    const { data } = await c.call({ ...args, idempotencyKey: 'prod-clave-vieja' })
    expect(data).toMatchObject({ ok: true, alreadyRegistered: true, runId: 'crun-viejo' })
    expect(data?.requiresConfirmation).not.toBe(true)
    expect(mockRegistrar).not.toHaveBeenCalled()
  })

  it('confirmación repetida tras perder la respuesta, con el insumo ya desmarcado: devuelve lo guardado (Codex código r1 #5)', async () => {
    const { data } = await c.call(args)
    mockFindRun.mockResolvedValue({ requestHash: huellaDeProduccion(args.items), result: { runId: 'crun1', items: [] } })
    mockFindMany.mockResolvedValue([{ ...concha, producedInHouse: false }])
    const otra = await c.call({ ...data?.confirmationArguments, confirm: true, confirmationToken: data?.confirmationToken })
    expect(otra.data).toMatchObject({ ok: true, alreadyRegistered: true, runId: 'crun1' })
    expect(mockRegistrar).not.toHaveBeenCalled()
  })

  it('con una clave ya registrada y otro contenido: lo rechaza', async () => {
    mockFindRun.mockResolvedValue({ requestHash: 'otra', result: {} })
    const { data } = await c.call({ ...args, idempotencyKey: 'prod-clave-vieja' })
    expect(data).toMatchObject({ ok: false })
    expect(mockRegistrar).not.toHaveBeenCalled()
  })

  it.each([
    ['sin «Lo hacemos aquí»', { producedInHouse: false }, /Lo hacemos aquí/],
    ['inactivo', { active: false }, /inactivo/],
  ])('un insumo %s: no ofrece confirmar', async (_n, cambios, mensaje) => {
    mockFindMany.mockResolvedValue([{ ...concha, ...cambios }])
    const { data } = await c.call(args)
    expect(data?.ok).toBe(false)
    expect(String(data?.error)).toMatch(mensaje)
    expect(data?.requiresConfirmation).not.toBe(true)
  })

  it('un id que no es de esta sucursal: pide revisar, no adivina', async () => {
    const { data } = await c.call({ venueId: 'A', items: [...args.items, { rawMaterialId: HARINA, quantity: 1 }] })
    expect(data).toMatchObject({ ok: false, needsInput: true })
    expect(mockRegistrar).not.toHaveBeenCalled()
  })

  it('sin el permiso de ajustar existencias en esa sucursal: no hace nada', async () => {
    const { result } = await c.call({ ...args, venueId: 'B' })
    expect(result.isError).toBe(true)
    expect(mockFindMany).not.toHaveBeenCalled()
  })

  it('sin el plan de inventario: lo dice y no hace nada', async () => {
    mockPlan.mockResolvedValue('El control de inventario es de Premium')
    const { data } = await c.call(args)
    expect(data).toMatchObject({ ok: false, planRequired: true })
    expect(mockFindMany).not.toHaveBeenCalled()
  })

  it('el mismo insumo dos veces: lo rechaza el esquema', async () => {
    const { result } = await c.call({ venueId: 'A', items: [args.items[0], args.items[0]] })
    expect(result.isError).toBe(true)
  })
})
