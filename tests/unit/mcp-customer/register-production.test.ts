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
const mockFindRuns = jest.fn()
const mockStaff = jest.fn()
const mockRegistrar = jest.fn()
const mockDeshacer = jest.fn()
const mockListar = jest.fn()
const mockPlan = jest.fn()
const mockAudit = jest.fn()
const mockEntra = jest.fn()
const mockSale = jest.fn()
/** La zona guardada de la sucursal (las altas viejas traen «GMT-6», que no es IANA). */
let mockZona = 'America/Mexico_City'
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    rawMaterial: { findMany: (...a: unknown[]) => mockFindMany(...a) },
    inventoryProductionRun: {
      findUnique: (...a: unknown[]) => mockFindRun(...a),
      findMany: (...a: unknown[]) => mockFindRuns(...a),
    },
    staff: { findMany: (...a: unknown[]) => mockStaff(...a) },
    venue: { findUnique: async () => ({ timezone: mockZona }) },
  },
}))
jest.mock('@/services/inventory/produccion.service', () => ({
  ...jest.requireActual('@/services/inventory/produccion.service'),
  // Como el servicio: ya con todo escrito, enseña lo que hizo; si ahí se detiene (el ensayo de la vista previa), no se guardó nada.
  registrarProduccion: async (...a: unknown[]) => {
    ;(a[5] as undefined | ((entra: unknown) => void))?.(mockEntra())
    return mockRegistrar(...a.slice(0, 5))
  },
  deshacerProduccion: async (...a: unknown[]) => {
    ;(a[5] as undefined | ((sale: unknown) => void))?.(mockSale())
    return mockDeshacer(...a.slice(0, 5))
  },
  listarProducciones: (...a: unknown[]) => mockListar(...a),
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
  lastProductionRunId: 'crun-ultima',
}
const ultima = {
  id: 'crun-ultima',
  createdAt: new Date('2026-12-07T16:32:00Z'),
  createdById: 'cstaff-ana',
  undoneAt: null,
  undoneById: null,
  result: { runId: 'crun-ultima', items: [{ rawMaterialId: CONCHA, name: 'Concha horneada', unit: 'PIECE', quantity: '40' }] },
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
    call: async (input: Record<string, unknown>, nombre = tool) => {
      const result = await client.callTool({ name: nombre, arguments: input })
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
  mockZona = 'America/Mexico_City'
  mockFindMany.mockResolvedValue([concha])
  mockFindRun.mockResolvedValue(null)
  mockFindRuns.mockResolvedValue([ultima])
  mockStaff.mockResolvedValue([{ id: 'cstaff-ana', firstName: 'Ana', lastName: 'López' }])
  mockPlan.mockResolvedValue(null)
  mockRegistrar.mockImplementation(async (_v, _s, { idempotencyKey }) => ({
    runId: 'crun1',
    replayed: false,
    items: [{ rawMaterialId: CONCHA, name: 'Concha horneada', unit: 'PIECE', quantity: '40', newStock: '38' }],
    idempotencyKey,
  }))
  mockEntra.mockReturnValue([
    { rawMaterialId: CONCHA, name: 'Concha horneada', unit: 'PIECE', entra: 40, quedan: 38, cubre: 2, costo: 160, caduca: null },
  ])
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
      // Dirección A: enseña la última producción y la firma (si al confirmar ya hay otra, pregunta «¿Es otra tanda?»).
      expectedLastProductions: { [CONCHA]: 'crun-ultima' },
    })
    expect(data?.items[0].lastProduction).toEqual({
      quantity: '40',
      createdAt: '2026-12-07T16:32:00.000Z',
      createdByName: 'Ana López',
      undoneAt: null,
    })
    expect(data?.message).toContain(
      'Entran 40 piezas de «Concha horneada» (SKU CONCHA-H): hoy hay -2 y quedarían 38. 2 piezas cubren lo que ya había salido sin existencia. Su costo es de $160.00.',
    )
    expect(data?.message).toContain('La última producción fue de 40 piezas (')
    expect(data?.message).toMatch(/No se descuentan los ingredientes con que se hizo\.$/)
    // La hora de la sucursal (16:32 UTC = 10:32 en la Ciudad de México), no la del proceso (Codex código r3 #10).
    expect(data?.message).toMatch(/10:32/)
    // Dos insumos con el mismo nombre se distinguen por su SKU en el texto que ve el operador (Codex código r1 #9).
    expect(data?.message).toContain('(SKU CONCHA-H)')
    expect(data?.confirmationArguments).toMatchObject({
      idempotencyKey: data?.idempotencyKey,
      items: args.items,
      expectedLastProductions: { [CONCHA]: 'crun-ultima' },
    })
    expect(mockFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: { venueId: 'A', id: { in: [CONCHA] }, deletedAt: null } }))
    expect(mockRegistrar).not.toHaveBeenCalled()
  })

  it.each([
    ['GMT-6', /10:32/], // heredada, no IANA: cae a la Ciudad de México en vez de reventar la vista previa (Codex confirmación #2)
    ['America/Tijuana', /8:32/], // válida: su propia hora
  ])('con la zona «%s» la vista previa sale y dice la hora de la sucursal', async (zona, horaEsperada) => {
    mockZona = zona
    const { data } = await c.call(args)
    expect(data).toMatchObject({ requiresConfirmation: true })
    expect(data?.message).toMatch(horaEsperada)
  })

  it('confirma con la clave y los ids que se vieron, por el servicio compartido y con el origen MCP', async () => {
    const { data } = await c.call(args)
    const ok = await c.call({ ...data?.confirmationArguments, confirm: true, confirmationToken: data?.confirmationToken })
    expect(ok.data).toMatchObject({ ok: true, runId: 'crun1', replayed: false })
    // Con la procedencia del MCP (qué app lo pidió) para la bitácora del servicio.
    expect(mockRegistrar).toHaveBeenCalledWith(
      'A',
      'daniel',
      { idempotencyKey: data?.idempotencyKey, items: [{ ...args.items[0], lastSeenProductionRunId: 'crun-ultima' }] },
      'MCP',
      {
        source: 'customer-mcp',
        mcpClientId: 'cli-1',
      },
    )
    // El servicio ya escribe su ActivityLog con origen MCP: no se duplica.
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it('🔴 si entretanto cambió su costo, se detiene sin registrar; si sólo se vendió, no', async () => {
    const [e] = mockEntra()
    const pedir = async (entra: object) => {
      mockEntra.mockReturnValue([e])
      const { data } = await c.call(args)
      mockEntra.mockReturnValue([{ ...e, ...entra }])
      return (await c.call({ ...data?.confirmationArguments, confirm: true, confirmationToken: data?.confirmationToken })).data
    }
    expect(await pedir({ costo: 200 })).toMatchObject({ ok: false, stale: true })
    expect(mockRegistrar).not.toHaveBeenCalled()
    expect(await pedir({ quedan: 30 })).toMatchObject({ ok: true })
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

  it('no confirma con otra «última producción» que la que se vio (Codex r5 #9)', async () => {
    const { data } = await c.call(args)
    const otra = { ...data?.confirmationArguments, expectedLastProductions: { [CONCHA]: 'crun-otra' } }
    expect((await c.call({ ...otra, confirm: true, confirmationToken: data?.confirmationToken })).data?.needsInput).toBe(true)
    expect(mockRegistrar).not.toHaveBeenCalled()
  })

  it('ya hay otra que la vista previa no enseñaba: no suma, enseña cuáles y pide la vista previa nueva con la MISMA clave', async () => {
    const { ConflictError } = jest.requireActual('@/errors/AppError')
    const found = [
      { rawMaterialId: CONCHA, lastProductionRunId: 'crun-nueva', unseen: [{ runId: 'crun-nueva', quantity: '40' }], moreUnseen: false },
    ]
    mockRegistrar.mockRejectedValue(new ConflictError('Ya se registró…', 'PRODUCTION_NEWER_EXISTS', { found }))
    const { data } = await c.call(args)
    const r = await c.call({ ...data?.confirmationArguments, confirm: true, confirmationToken: data?.confirmationToken })
    expect(r.data).toMatchObject({ ok: false, code: 'PRODUCTION_NEWER_EXISTS', idempotencyKey: data?.idempotencyKey, found })
    expect(String(r.data?.question)).toMatch(/MISMA idempotencyKey/)
  })

  it('con la clave de una producción que ya deshicieron: lo dice (Codex r5 #3)', async () => {
    mockFindRun.mockResolvedValue({
      requestHash: huellaDeProduccion(args.items),
      result: { runId: 'crun-viejo', items: [] },
      undoneAt: new Date('2026-12-07T16:40:00Z'),
      undoneById: 'cstaff-ana',
    })
    const { data } = await c.call({ ...args, idempotencyKey: 'prod-clave-vieja' })
    expect(data).toMatchObject({ ok: true, alreadyRegistered: true, undoneAt: '2026-12-07T16:40:00.000Z', undoneByName: 'Ana López' })
    expect(String(data?.message)).toMatch(/la deshizo/)
  })

  it('el mismo insumo dos veces: lo rechaza el esquema', async () => {
    const { result } = await c.call({ venueId: 'A', items: [args.items[0], args.items[0]] })
    expect(result.isError).toBe(true)
  })
})

describe('undo_production (founder, 7-dic)', () => {
  const corrida = { ...ultima, id: 'crun-1', result: { runId: 'crun-1', items: ultima.result.items } }

  beforeEach(() => {
    mockFindRuns.mockResolvedValue([corrida])
    mockSale.mockReturnValue([{ rawMaterialId: CONCHA, name: 'Concha horneada', unit: 'PIECE', producido: 40, sale: 40, habia: 45 }])
    mockDeshacer.mockResolvedValue({ runId: 'crun-1', alreadyUndone: false, undoneAt: '2026-12-07T16:45:00.000Z', items: [] })
    mockListar.mockResolvedValue({ items: [{ runId: 'crun-1' }], total: 1, hasMore: false, nextOffset: null })
  })

  it('sin runId: lista las últimas para que el operador elija', async () => {
    const { data } = await c.call({ venueId: 'A' }, 'undo_production')
    expect(data).toMatchObject({ ok: true, items: [{ runId: 'crun-1' }] })
    expect(mockListar).toHaveBeenCalledWith('A', { limit: 20 })
  })

  it('vista previa: dice cuánto quita, cuánto hay hoy y cuánto quedaría, sin escribir', async () => {
    const { data } = await c.call({ venueId: 'A', runId: 'crun-1' }, 'undo_production')
    expect(data).toMatchObject({
      requiresConfirmation: true,
      runId: 'crun-1',
      items: [expect.objectContaining({ quantity: '40', stockNow: 45 })],
    })
    expect(String(data?.message)).toContain('Se quitan 40 piezas de «Concha horneada»: hoy hay 45 y quedarían 5.')
    expect(data?.confirmationArguments).toEqual({ venueId: 'A', runId: 'crun-1' })
    expect(mockDeshacer).not.toHaveBeenCalled()
  })

  it('con la zona heredada «GMT-6» la vista previa de deshacer sale con la hora de la Ciudad de México (Codex confirmación #2)', async () => {
    mockZona = 'GMT-6'
    const { data } = await c.call({ venueId: 'A', runId: 'crun-1' }, 'undo_production')
    expect(data).toMatchObject({ requiresConfirmation: true, runId: 'crun-1' })
    expect(String(data?.message)).toMatch(/Se deshace la producción del .*10:32/)
  })

  it('confirma con el token, por el servicio y con el origen MCP', async () => {
    const { data } = await c.call({ venueId: 'A', runId: 'crun-1' }, 'undo_production')
    const r = await c.call({ ...data?.confirmationArguments, confirm: true, confirmationToken: data?.confirmationToken }, 'undo_production')
    expect(r.data).toMatchObject({ ok: true, alreadyUndone: false })
    expect(mockDeshacer).toHaveBeenCalledWith('A', 'daniel', 'crun-1', 'MCP', { source: 'customer-mcp', mcpClientId: 'cli-1' })
  })

  it('🔴 si entretanto caducó una parte, se detiene: ya no quitaría lo mismo', async () => {
    const { data } = await c.call({ venueId: 'A', runId: 'crun-1' }, 'undo_production')
    mockSale.mockReturnValue([{ ...mockSale()[0], sale: 30 }])
    const r = await c.call({ ...data?.confirmationArguments, confirm: true, confirmationToken: data?.confirmationToken }, 'undo_production')
    expect(r.data).toMatchObject({ ok: false, stale: true })
    expect(mockDeshacer).not.toHaveBeenCalled()
  })

  it('no confirma sin token ni con otra producción', async () => {
    expect((await c.call({ venueId: 'A', runId: 'crun-1', confirm: true }, 'undo_production')).data?.needsInput).toBe(true)
    const { data } = await c.call({ venueId: 'A', runId: 'crun-1' }, 'undo_production')
    const otra = await c.call(
      { venueId: 'A', runId: 'crun-2', confirm: true, confirmationToken: data?.confirmationToken },
      'undo_production',
    )
    expect(otra.data?.needsInput).toBe(true)
    expect(mockDeshacer).not.toHaveBeenCalled()
  })

  it('una ya deshecha: lo dice sin pedir confirmar', async () => {
    mockFindRuns.mockResolvedValue([{ ...corrida, undoneAt: new Date('2026-12-07T16:40:00Z'), undoneById: 'cstaff-ana' }])
    const { data } = await c.call({ venueId: 'A', runId: 'crun-1' }, 'undo_production')
    expect(data).toMatchObject({ ok: true, alreadyUndone: true, undoneByName: 'Ana López' })
    expect(data?.requiresConfirmation).not.toBe(true)
  })

  it('una de otra sucursal o que no existe: pide revisar', async () => {
    mockFindRuns.mockResolvedValue([])
    const { data } = await c.call({ venueId: 'A', runId: 'crun-x' }, 'undo_production')
    expect(data).toMatchObject({ ok: false, needsInput: true })
  })

  it('sin el permiso de ajustar existencias: no hace nada', async () => {
    const { result } = await c.call({ venueId: 'B', runId: 'crun-1' }, 'undo_production')
    expect(result.isError).toBe(true)
    expect(mockDeshacer).not.toHaveBeenCalled()
  })
})
