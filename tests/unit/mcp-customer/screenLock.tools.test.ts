/**
 * La tercera puerta del bloqueo de pantalla: la herramienta MCP `set_device_screen_lock` (sólo el MCP libre).
 * Catálogo real (confirmación en dos pasos y `mcp:write`) y `setScreenLock` real; se simulan la base y el rol del resolutor.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { prismaMock } from '@tests/__helpers__/setup'
import { getUserAccess } from '@/services/access/access.service'
import { configureToolCatalog } from '@/mcp/catalog'
import { DIRECTORY_TOOLS } from '@/mcp/directory/catalog'
import { registerScreenLockTools } from '@/mcp/tools/screenLock'
import type { McpScope } from '@/mcp/scope'

jest.mock('@/services/access/access.service', () => ({
  ...jest.requireActual('@/services/access/access.service'),
  getUserAccess: jest.fn(),
}))
jest.mock('@/mcp/audit', () => ({
  auditMcpWrite: jest.fn(),
  mcpProvenance: async () => ({ source: 'customer-mcp', mcpClientId: 'app-1' }),
}))

const V1 = 'cvenue00000000000000000001'
const T1 = 'cterminal0000000000000001'
const ADMIN = { role: 'ADMIN', corePermissions: ['*:*'] }
const MANAGER = { role: 'MANAGER', corePermissions: ['tpv:read', 'tpv-settings:read', 'tpv-settings:update'] }

let server: McpServer
let client: Client
let rol: string

async function connect(access: Record<string, unknown>, scopes = ['mcp:read', 'mcp:write']) {
  rol = access.role as string
  server = new McpServer({ name: 'candado', version: '1' })
  const scope = {
    staffId: 'staff-1',
    activeOrg: 'org',
    allowedVenueIds: [V1],
    scopes,
    perVenueAccess: new Map([[V1, access]]),
  } as unknown as McpScope
  configureToolCatalog(server, scope, 'manual')
  registerScreenLockTools(server, scope)
  client = new Client({ name: 't', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(a), client.connect(b)])
}
const call = async (args: Record<string, unknown>) =>
  JSON.parse(((await client.callTool({ name: 'set_device_screen_lock', arguments: args })) as any).content[0].text)
const confirmar = async (args: Record<string, unknown>) => {
  const preview = await call(args)
  expect(preview.requiresConfirmation).toBe(true)
  return call({ ...preview.confirmationArguments, confirm: true, confirmationToken: preview.confirmationToken })
}

beforeEach(() => {
  prismaMock.terminal.findFirst.mockResolvedValue({
    id: T1,
    name: 'Caja 1',
    type: 'POS_ANDROID',
    screenLockEnabled: false,
    screenLockMinutes: 2,
  } as any)
  // Sólo el candado de la fila de la terminal contesta; las filas del acceso de la persona no existen en este arnés.
  prismaMock.$queryRaw.mockImplementation((async (q: any) =>
    String(q?.join?.('?') ?? q).includes('"Terminal"') ? [{ id: T1, venueId: V1 }] : []) as any)
  prismaMock.terminal.findUnique.mockResolvedValue({ type: 'POS_ANDROID', screenLockEnabled: false, screenLockMinutes: 2 } as any)
  prismaMock.terminal.update.mockResolvedValue({} as any)
  ;(getUserAccess as jest.Mock).mockImplementation(async () => ({ role: rol, corePermissions: ['tpv-settings:update'] }))
})

afterEach(async () => {
  await client?.close()
  await server?.close()
})

it('es sólo del MCP libre: no está en el catálogo certificado', () => {
  expect(DIRECTORY_TOOLS.has('set_device_screen_lock')).toBe(false)
})

it('🔑 ADMIN: vista previa con antes → después, y al confirmar guarda con bitácora de origen MCP', async () => {
  await connect(ADMIN)
  const preview = await call({ venueId: V1, terminalId: T1, enabled: true, minutes: 5 })
  expect(preview).toMatchObject({
    ok: false,
    requiresConfirmation: true,
    preview: { device: 'Caja 1', current: { enabled: false, minutes: 2 }, new: { enabled: true, minutes: 5 } },
  })
  expect(prismaMock.terminal.update).not.toHaveBeenCalled()

  const r = await confirmar({ venueId: V1, terminalId: T1, enabled: true, minutes: 5 })
  expect(r).toMatchObject({ ok: true, screenLockEnabled: true, screenLockMinutes: 5 })
  expect(prismaMock.terminal.update).toHaveBeenCalledWith({
    where: { id: T1, venueId: V1 },
    data: { screenLockEnabled: true, screenLockMinutes: 5 },
  })
  // La bitácora va dentro de la transacción del guardado (Codex bloqueo r2 #9).
  expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
    data: expect.objectContaining({
      action: 'TERMINAL_SCREEN_LOCK_UPDATED',
      entityId: T1,
      staffId: 'staff-1',
      data: expect.objectContaining({ source: 'MCP', mcpClientId: 'app-1' }),
    }),
  })
})

it('🔴 MANAGER: lo rechaza con el mensaje, ni vista previa ni escritura', async () => {
  await connect(MANAGER)
  const r = await call({ venueId: V1, terminalId: T1, enabled: true })
  expect(r).toMatchObject({
    ok: false,
    code: 'SCREEN_LOCK_ADMIN_ONLY',
    error: 'Sólo un administrador o propietario puede cambiar el bloqueo de pantalla',
  })
  expect(prismaMock.terminal.update).not.toHaveBeenCalled()
})

it('🔴 si el rol bajó entre la vista previa y el confirm, el servicio lo vuelve a revisar: no escribe', async () => {
  await connect(ADMIN)
  const preview = await call({ venueId: V1, terminalId: T1, enabled: true })
  rol = 'MANAGER'
  const r = await call({ ...preview.confirmationArguments, confirm: true, confirmationToken: preview.confirmationToken })
  expect(r).toMatchObject({ ok: false, code: 'SCREEN_LOCK_ADMIN_ONLY' })
  expect(prismaMock.terminal.update).not.toHaveBeenCalled()
})

it('una conexión de sólo lectura no puede escribirlo', async () => {
  await connect(ADMIN, ['mcp:read'])
  const raw: any = await client.callTool({ name: 'set_device_screen_lock', arguments: { venueId: V1, terminalId: T1, enabled: true } })
  expect(raw.isError).toBe(true)
  expect(prismaMock.terminal.update).not.toHaveBeenCalled()
})

it('un aparato que no es POS de ANDROID o WINDOWS (o no es de ese local): no lo encuentra', async () => {
  await connect(ADMIN)
  prismaMock.terminal.findFirst.mockResolvedValue(null)
  const r = await call({ venueId: V1, terminalId: T1, enabled: true })
  expect(r).toMatchObject({ ok: false, code: 'TERMINAL_NOT_FOUND' })
  expect(prismaMock.terminal.findFirst).toHaveBeenCalledWith(
    expect.objectContaining({ where: { id: T1, venueId: V1, type: { in: ['POS_ANDROID', 'POS_DESKTOP'] } } }),
  )
})

it('sin nada que cambiar: lo pide', async () => {
  await connect(ADMIN)
  const r = await call({ venueId: V1, terminalId: T1 })
  expect(r.ok).toBe(false)
  expect(prismaMock.terminal.update).not.toHaveBeenCalled()
})
