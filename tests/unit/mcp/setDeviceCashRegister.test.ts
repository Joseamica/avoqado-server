/**
 * Varias cajas (hz:de3ca3e4:D1, Task 11): la herramienta MCP `set_device_cash_register` (sólo el MCP libre). Catálogo real
 * (confirmación en dos pasos y `mcp:write`) y el escritor único `setCajaDelAparato` real: el MCP regresa el MISMO error que la ruta.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { prismaMock } from '@tests/__helpers__/setup'
import { getUserAccess } from '@/services/access/access.service'
import { configureToolCatalog } from '@/mcp/catalog'
import { DIRECTORY_TOOLS } from '@/mcp/directory/catalog'
import { VERSION_MINIMA_VARIAS_CAJAS } from '@/services/shared/cajaDelAparato'
import { registerSetDeviceCashRegisterTools } from '@/mcp/tools/setDeviceCashRegister'
import type { McpScope } from '@/mcp/scope'

jest.mock('@/services/access/access.service', () => ({
  ...jest.requireActual('@/services/access/access.service'),
  getUserAccess: jest.fn(),
}))
jest.mock('@/mcp/audit', () => ({
  auditMcpWrite: jest.fn(),
  mcpProvenance: async () => ({ source: 'customer-mcp', mcpClientId: 'app-1' }),
}))
jest.mock('@/services/shared/cajasAbiertasEnMemoria', () => ({ olvidarCajasAbiertas: jest.fn() }))

const V1 = 'cvenue00000000000000000001'
const T1 = 'cterminal0000000000000001'
const BARRA = 'cbarra0000000000000000001'
const MANAGER = { role: 'MANAGER', corePermissions: ['cash-registers:manage', 'tpv:read'] }
const CAJERO = { role: 'CASHIER', corePermissions: ['shifts:read', 'shifts:update'] }

let server: McpServer
let client: Client
let versionCode = 200
let tipo = 'POS_ANDROID'

async function connect(access: Record<string, unknown>, scopes = ['mcp:read', 'mcp:write']) {
  server = new McpServer({ name: 'cajas', version: '1' })
  const scope = {
    staffId: 'staff-1',
    activeOrg: 'org',
    allowedVenueIds: [V1],
    scopes,
    perVenueAccess: new Map([[V1, access]]),
  } as unknown as McpScope
  configureToolCatalog(server, scope, 'manual')
  registerSetDeviceCashRegisterTools(server, scope)
  client = new Client({ name: 't', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(a), client.connect(b)])
}
const call = async (args: Record<string, unknown>) =>
  JSON.parse(((await client.callTool({ name: 'set_device_cash_register', arguments: args })) as any).content[0].text)
const confirmar = async (args: Record<string, unknown>) => {
  const preview = await call(args)
  expect(preview.requiresConfirmation).toBe(true)
  return call({ ...preview.confirmationArguments, confirm: true, confirmationToken: preview.confirmationToken })
}

const original = { ...VERSION_MINIMA_VARIAS_CAJAS }
beforeAll(() => Object.assign(VERSION_MINIMA_VARIAS_CAJAS, { POS_ANDROID: 100 }))
afterAll(() => Object.assign(VERSION_MINIMA_VARIAS_CAJAS, original))

beforeEach(() => {
  versionCode = 200
  tipo = 'POS_ANDROID'
  prismaMock.terminal.findFirst.mockImplementation((async () => ({
    id: T1,
    name: 'Tablet 2',
    type: tipo,
    systemInfo: { versionCode },
    cashRegisterId: null,
    sinCaja: false,
    cashRegister: null,
  })) as any)
  prismaMock.$queryRaw.mockImplementation((async (q: any) => {
    const sql = String(q?.join?.('?') ?? q)
    if (sql.includes('FOR UPDATE')) return [{ id: T1, venueId: V1 }]
    if (sql.includes('SUM(')) return [{ total: 0 }]
    return []
  }) as any)
  prismaMock.terminal.findUnique.mockImplementation((async () => ({
    id: T1,
    name: 'Tablet 2',
    type: tipo,
    deviceUid: 'uid-1',
    cashRegisterId: null,
    sinCaja: false,
    systemInfo: { versionCode },
  })) as any)
  prismaMock.cashRegister.findFirst.mockImplementation((async (a: any) =>
    a?.where?.id === BARRA && a?.where?.venueId === V1 ? { id: BARRA, name: 'Barra', archivedAt: null } : null) as any)
  prismaMock.terminal.update.mockResolvedValue({} as any)
  prismaMock.activityLog.create.mockResolvedValue({} as any)
  prismaMock.cashDrawerSession.findFirst.mockResolvedValue(null)
  ;(getUserAccess as jest.Mock).mockResolvedValue({ role: 'MANAGER', corePermissions: ['cash-registers:manage'] })
})

afterEach(async () => {
  await client?.close()
  await server?.close()
})

it('es sólo del MCP libre: no está en el catálogo certificado', () => {
  expect(DIRECTORY_TOOLS.has('set_device_cash_register')).toBe(false)
})

it('🔑 GERENTE: vista previa antes → después, y al confirmar pasa por el escritor único con bitácora de origen MCP', async () => {
  await connect(MANAGER)
  const preview = await call({ venueId: V1, terminalId: T1, cashRegisterId: BARRA })
  expect(preview).toMatchObject({
    ok: false,
    requiresConfirmation: true,
    preview: { device: 'Tablet 2', current: 'Caja principal', new: 'Barra' },
  })
  expect(prismaMock.terminal.update).not.toHaveBeenCalled()

  const r = await confirmar({ venueId: V1, terminalId: T1, cashRegisterId: BARRA })
  expect(r).toMatchObject({ ok: true, changed: true, cashRegisterId: BARRA, cashRegisterName: 'Barra', none: false, appliesNow: true })
  expect(prismaMock.terminal.update).toHaveBeenCalledWith({
    where: { id: T1, venueId: V1 },
    data: { cashRegisterId: BARRA, sinCaja: false },
  })
  expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
    data: expect.objectContaining({
      action: 'TERMINAL_CASH_REGISTER_CHANGED',
      entityId: T1,
      data: expect.objectContaining({ source: 'MCP', mcpClientId: 'app-1' }),
    }),
  })
})

it('🔴 app vieja → otra caja: la VISTA PREVIA ya regresa el MISMO error y texto que el escritor (M1), sin escribir', async () => {
  versionCode = 50
  await connect(MANAGER)
  const r = await call({ venueId: V1, terminalId: T1, cashRegisterId: BARRA })
  expect(r).toMatchObject({ ok: false, code: 'APP_VIEJA_PARA_OTRA_CAJA', error: 'Actualiza la app de Tablet 2 para pasarla a Barra' })
  expect(r.requiresConfirmation).toBeUndefined()
  expect(prismaMock.terminal.update).not.toHaveBeenCalled()
})

it('🔴 la vista previa anticipa los rechazos del escritor: archivada, TPV → «Ninguna», impresora (M1, M4)', async () => {
  await connect(MANAGER)
  prismaMock.cashRegister.findFirst.mockResolvedValue({ id: BARRA, name: 'Barra', archivedAt: new Date() } as any)
  expect(await call({ venueId: V1, terminalId: T1, cashRegisterId: BARRA })).toMatchObject({ ok: false, code: 'CAJA_ARCHIVADA' })

  tipo = 'TPV_ANDROID'
  expect(await call({ venueId: V1, terminalId: T1, none: true })).toMatchObject({ ok: false, code: 'CAJA_NINGUNA_NO_EN_TPV' })

  tipo = 'PRINTER_KITCHEN'
  expect(await call({ venueId: V1, terminalId: T1 })).toMatchObject({
    ok: false,
    code: 'APARATO_SIN_CAJA',
    error: 'Este aparato no cobra: no tiene caja.',
  })
  expect(prismaMock.terminal.update).not.toHaveBeenCalled()
})

it('app vieja → «Ninguna»: la vista previa ya dice que se aplica cuando actualice (M1)', async () => {
  versionCode = 50
  await connect(MANAGER)
  const preview = await call({ venueId: V1, terminalId: T1, none: true })
  expect(preview).toMatchObject({ requiresConfirmation: true, preview: { new: 'Ninguna', appliesNow: false } })
  expect(preview.message).toContain('Se aplica cuando actualice la app')
})

it('🔴 sin cash-registers:manage (sólo «Editar turnos») no hay ni vista previa', async () => {
  await connect(CAJERO)
  const raw: any = await client.callTool({
    name: 'set_device_cash_register',
    arguments: { venueId: V1, terminalId: T1, cashRegisterId: BARRA },
  })
  const body = JSON.parse(raw.content[0].text)
  expect(body.ok).toBe(false)
  expect(body.requiresConfirmation).toBeUndefined()
  expect(prismaMock.terminal.update).not.toHaveBeenCalled()
})

it('una conexión de sólo lectura no puede escribirla', async () => {
  await connect(MANAGER, ['mcp:read'])
  const raw: any = await client.callTool({ name: 'set_device_cash_register', arguments: { venueId: V1, terminalId: T1, none: true } })
  expect(raw.isError).toBe(true)
  expect(prismaMock.terminal.update).not.toHaveBeenCalled()
})
