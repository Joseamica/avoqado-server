/**
 * hz:80ad6cb1:D1: la tool que prende «Corte que cuadra con el banco», atravesando el catálogo REAL (confirmación firmada).
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { configureToolCatalog } from '@/mcp/catalog'
import { DIRECTORY_TOOLS } from '@/mcp/directory/catalog'
import type { McpScope } from '@/mcp/scope'
import { registerCorteQueCuadraTools } from '@/mcp/tools/corteQueCuadra'

const mockSettingsUpdate = jest.fn()
const mockSettings = jest.fn()
jest.mock('@/services/dashboard/venueSettings.dashboard.service', () => ({
  updateVenueSettings: (...a: unknown[]) => mockSettingsUpdate(...a),
}))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { venueSettings: { findUnique: (...a: unknown[]) => mockSettings(...a) } },
}))
jest.mock('@/services/access/access.service', () => ({
  hasPermission: (access: { corePermissions: string[] }, permission: string) => access.corePermissions.includes(permission),
}))

const venueId = 'cm12345678901234567890123'
const staffId = 'cm42345678901234567890123'
const scopeCon = (permisos: string[], scopes = ['mcp:read', 'mcp:write']): McpScope => ({
  staffId,
  activeOrg: 'cm52345678901234567890123',
  scopes,
  allowedVenueIds: [venueId],
  perVenueAccess: new Map([[venueId, { corePermissions: permisos } as never]]),
})

let server: McpServer
let client: Client
async function abrir(scope: McpScope) {
  server = new McpServer({ name: 'corte', version: '1' })
  configureToolCatalog(server, scope)
  registerCorteQueCuadraTools(server, scope)
  client = new Client({ name: 'corte-test', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(a), client.connect(b)])
}
const call = async (name: string, args: Record<string, unknown>) => {
  const r = await client.callTool({ name, arguments: args })
  const raw = (r.content as Array<{ text: string }>)[0].text
  try {
    return { isError: r.isError, ...JSON.parse(raw) }
  } catch {
    return { isError: true, error: raw }
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockSettings.mockResolvedValue(null)
  mockSettingsUpdate.mockResolvedValue({})
})
afterEach(async () => {
  await client?.close()
  await server?.close()
})

const args = { venueId, enabled: true }

it('nace sólo en modo libre', () => {
  expect(DIRECTORY_TOOLS.has('set_corte_que_cuadra')).toBe(false)
})

it('sin el permiso de editar la sucursal no escribe, ni siquiera la vista previa', async () => {
  await abrir(scopeCon(['venues:read']))
  expect((await call('set_corte_que_cuadra', args)).isError).toBe(true)
  expect(mockSettingsUpdate).not.toHaveBeenCalled()
})

it('un token sin mcp:write no escribe', async () => {
  await abrir(scopeCon(['venues:update'], ['mcp:read']))
  expect((await call('set_corte_que_cuadra', args)).isError).toBe(true)
  expect(mockSettingsUpdate).not.toHaveBeenCalled()
})

it('la vista previa dice Apagado → Prendido (sin fila de ajustes = apagado) y confirm sin token no escribe', async () => {
  await abrir(scopeCon(['venues:update']))
  const preview = await call('set_corte_que_cuadra', args)
  expect(preview).toMatchObject({ requiresConfirmation: true, preview: { actual: false, nuevo: true } })
  expect(preview.message).toContain('Apagado → Prendido')
  expect(await call('set_corte_que_cuadra', { ...args, confirm: true })).toMatchObject({ needsInput: true, field: 'confirmationToken' })
  expect(mockSettingsUpdate).not.toHaveBeenCalled()
})

it('el token de una vista previa no sirve para el valor contrario', async () => {
  await abrir(scopeCon(['venues:update']))
  const preview = await call('set_corte_que_cuadra', args)
  const r = await call('set_corte_que_cuadra', {
    ...preview.confirmationArguments,
    enabled: false,
    confirm: true,
    confirmationToken: preview.confirmationToken,
  })
  expect(r).toMatchObject({ needsInput: true })
  expect(mockSettingsUpdate).not.toHaveBeenCalled()
})

it('con la vista previa + token guarda por el servicio del panel, con quién lo hizo', async () => {
  await abrir(scopeCon(['venues:update']))
  const preview = await call('set_corte_que_cuadra', args)
  mockSettings.mockResolvedValue({ corteQueCuadraEnabled: true })
  const r = await call('set_corte_que_cuadra', {
    ...preview.confirmationArguments,
    confirm: true,
    confirmationToken: preview.confirmationToken,
  })
  expect(r).toMatchObject({ ok: true, corteQueCuadraEnabled: true })
  // r6 #6: la misma entrada de bitácora dice que vino del MCP.
  expect(mockSettingsUpdate).toHaveBeenCalledWith(venueId, { corteQueCuadraEnabled: true }, staffId, { source: 'customer-mcp' })
})
