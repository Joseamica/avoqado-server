/**
 * La tool que lee y cambia la pregunta del dueño y su liga de Google, atravesando el catálogo REAL (confirmación firmada).
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { configureToolCatalog } from '@/mcp/catalog'
import { DIRECTORY_TOOLS } from '@/mcp/directory/catalog'
import type { McpScope } from '@/mcp/scope'
import { registerReviewSettingsTools } from '@/mcp/tools/reviewSettings'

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
  server = new McpServer({ name: 'resenas', version: '1' })
  configureToolCatalog(server, scope)
  registerReviewSettingsTools(server, scope)
  client = new Client({ name: 'resenas-test', version: '1' })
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

const TOOL = 'configure_reviews'

it('nace sólo en modo libre', () => {
  expect(DIRECTORY_TOOLS.has(TOOL)).toBe(false)
})

it('sin nada que cambiar, sólo lee', async () => {
  mockSettings.mockResolvedValue({ reviewQuestion: '¿Qué tal?', reviewExtraQuestions: ['¿La comida?'], googleReviewLink: null })
  await abrir(scopeCon(['venues:update']))
  expect(await call(TOOL, { venueId })).toMatchObject({
    ok: true,
    question: '¿Qué tal?',
    extraQuestions: ['¿La comida?'],
    googleReviewLink: null,
  })
  expect(mockSettingsUpdate).not.toHaveBeenCalled()
})

it('sin el permiso de editar la sucursal, o sin mcp:write, no escribe', async () => {
  await abrir(scopeCon(['venues:read']))
  expect((await call(TOOL, { venueId, question: 'Hola' })).isError).toBe(true)
  await client.close()
  await abrir(scopeCon(['venues:update'], ['mcp:read']))
  expect((await call(TOOL, { venueId, question: 'Hola' })).isError).toBe(true)
  expect(mockSettingsUpdate).not.toHaveBeenCalled()
})

it('una pregunta larguísima o una liga que no es de Google se rechazan antes de la vista previa', async () => {
  await abrir(scopeCon(['venues:update']))
  expect((await call(TOOL, { venueId, question: 'a'.repeat(61) })).isError).toBe(true)
  expect((await call(TOOL, { venueId, googleReviewLink: 'https://facebook.com/x' })).isError).toBe(true)
  expect(mockSettingsUpdate).not.toHaveBeenCalled()
})

it('vista previa, y con su token guarda por el servicio del panel sólo lo que se pidió', async () => {
  await abrir(scopeCon(['venues:update']))
  const preview = await call(TOOL, { venueId, question: '  ¿Qué tal  tu corte? ' })
  expect(preview).toMatchObject({ requiresConfirmation: true, preview: { nuevo: { reviewQuestion: '¿Qué tal tu corte?' } } })
  expect(mockSettingsUpdate).not.toHaveBeenCalled()
  const r = await call(TOOL, { ...preview.confirmationArguments, confirm: true, confirmationToken: preview.confirmationToken })
  expect(r).toMatchObject({ ok: true })
  expect(mockSettingsUpdate).toHaveBeenCalledWith(venueId, { reviewQuestion: '¿Qué tal tu corte?' }, staffId, { source: 'customer-mcp' })
})

it('con texto vacío quita la pregunta y vuelve la de fábrica', async () => {
  await abrir(scopeCon(['venues:update']))
  const preview = await call(TOOL, { venueId, question: '' })
  await call(TOOL, { ...preview.confirmationArguments, confirm: true, confirmationToken: preview.confirmationToken })
  expect(mockSettingsUpdate).toHaveBeenCalledWith(venueId, { reviewQuestion: null }, staffId, { source: 'customer-mcp' })
})

it('las otras preguntas: con las mismas reglas del panel, y la lista entera reemplaza a la de antes', async () => {
  await abrir(scopeCon(['venues:update']))
  expect((await call(TOOL, { venueId, extraQuestions: ['a', 'b', 'c'] })).isError).toBe(true)
  const preview = await call(TOOL, { venueId, extraQuestions: [' ¿La  comida? '] })
  await call(TOOL, { ...preview.confirmationArguments, confirm: true, confirmationToken: preview.confirmationToken })
  expect(mockSettingsUpdate).toHaveBeenCalledWith(venueId, { reviewExtraQuestions: ['¿La comida?'] }, staffId, { source: 'customer-mcp' })
})
