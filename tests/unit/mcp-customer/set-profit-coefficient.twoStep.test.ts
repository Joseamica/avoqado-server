/**
 * hz:7dc9092c:D18 (D18b) · `set_profit_coefficient` atravesando el catálogo REAL (Codex plan r1 #10, r2 #8): la vista previa ata la
 * huella del estado VIGENTE del mes (`expectedSourceFingerprint`) al token; el confirm la entrega al servicio, que la compara dentro
 * de su transacción. Cambiar el coeficiente con el mismo token no pasa.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { configureToolCatalog } from '@/mcp/catalog'
import type { McpScope } from '@/mcp/scope'
import { registerAccountingTools } from '@/mcp/tools/accounting'

const mockGet = jest.fn()
const mockSet = jest.fn()
jest.mock('@/services/fiscal/profitCoefficient.service', () => ({
  getProfitCoefficient: (...a: unknown[]) => mockGet(...a),
  setProfitCoefficient: (...a: unknown[]) => mockSet(...a),
  huellaDelCoeficiente: () => 'huella-vigente',
  validarCoeficiente: () => undefined,
}))
jest.mock('@/mcp/planGate', () => ({ planGateMessage: jest.fn().mockResolvedValue(null) }))
jest.mock('@/services/access/access.service', () => ({
  hasPermission: (access: { corePermissions: string[] }, permission: string) => access.corePermissions.includes(permission),
}))

const venueId = 'cm12345678901234567890123'
const scope: McpScope = {
  staffId: 'cm32345678901234567890123',
  activeOrg: 'cm42345678901234567890123',
  scopes: ['mcp:read', 'mcp:write'],
  allowedVenueIds: [venueId],
  perVenueAccess: new Map([[venueId, { corePermissions: ['accounting:read', 'accounting:manage'] } as never]]),
}

let server: McpServer
let client: Client
const call = async (a: Record<string, unknown>) => {
  const r = await client.callTool({ name: 'set_profit_coefficient', arguments: a })
  return JSON.parse((r.content as Array<{ text: string }>)[0].text)
}

beforeEach(async () => {
  jest.clearAllMocks()
  mockGet.mockResolvedValue({
    needsFiscalSetup: false,
    personaMoral: true,
    rfc: 'EKU9003173C9',
    period: '2026-03',
    coeficiente: 0.3,
    desde: '2026-01',
    ptuPagadaCents: 0,
    capturadoEnEsteMes: false,
  })
  mockSet.mockResolvedValue({ coeficiente: 0.1234, desde: '2026-03', ptuPagadaCents: 0 })
  server = new McpServer({ name: 'accounting', version: '1' })
  configureToolCatalog(server, scope)
  registerAccountingTools(server, scope)
  client = new Client({ name: 'coeficiente-two-step', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(a), client.connect(b)])
})
afterEach(async () => {
  await client.close()
  await server.close()
})

it('🔴 la vista previa no escribe y ata la huella vigente; el confirm la entrega al servicio', async () => {
  const vista = await call({ venueId, desde: '2026-03', coeficiente: 0.1234 })
  expect(vista).toMatchObject({
    requiresConfirmation: true,
    actual: { coeficiente: 0.3, desde: '2026-01' },
    nuevo: { coeficiente: 0.1234 },
  })
  expect(vista.confirmationArguments).toMatchObject({ desde: '2026-03', coeficiente: 0.1234, expectedSourceFingerprint: 'huella-vigente' })
  expect(mockSet).not.toHaveBeenCalled()

  const hecho = await call({ ...vista.confirmationArguments, confirm: true, confirmationToken: vista.confirmationToken })
  expect(hecho).toMatchObject({ ok: true, coeficiente: 0.1234, desde: '2026-03' })
  expect(mockSet).toHaveBeenCalledWith(
    venueId,
    '2026-03',
    { coeficiente: 0.1234, ptuPagadaCents: undefined },
    scope.staffId,
    'MCP',
    'huella-vigente',
  )
})

it('🔴 con el token de la vista previa no se puede guardar OTRO coeficiente', async () => {
  const vista = await call({ venueId, desde: '2026-03', coeficiente: 0.1234 })
  const r = await client.callTool({
    name: 'set_profit_coefficient',
    arguments: { ...vista.confirmationArguments, coeficiente: 0.2, confirm: true, confirmationToken: vista.confirmationToken },
  })
  expect(JSON.stringify(r.content)).toContain('confirmationToken')
  expect(mockSet).not.toHaveBeenCalled()
})
