/**
 * Reportes de fallas del MCP (hz:ef2024dc:D1): la IA del negocio nos manda un reporte cuando una herramienta le falla, sólo con el «sí»
 * del usuario (la confirmación en dos pasos del catálogo), y nos llega por correo. Sólo el MCP libre.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { prismaMock } from '@tests/__helpers__/setup'
import emailService from '@/services/email.service'
import { configureToolCatalog } from '@/mcp/catalog'
import { DIRECTORY_TOOLS } from '@/mcp/directory/catalog'
import { registerMcpFeedbackTools } from '@/mcp/tools/mcpFeedback'
import type { McpScope } from '@/mcp/scope'

jest.mock('@/services/email.service', () => ({ __esModule: true, default: { sendEmail: jest.fn() } }))

const V1 = 'cvenue00000000000000000001'
const V2 = 'cvenue00000000000000000002'
const REPORTE = {
  goal: 'Ver las ventas de ayer de la sucursal',
  happened: 'La herramienta daily_sales dio un error interno <script>x</script>',
  expected: 'El total de ayer',
  toolName: 'daily_sales',
  errorRef: 'a1b2c3d4',
  venueId: V1,
}

let server: McpServer
let client: Client

async function connect(scopes = ['mcp:read', 'mcp:write'], allowedVenueIds = [V1]) {
  server = new McpServer({ name: 'reportes', version: '1' })
  const scope = {
    staffId: 'staff-1',
    activeOrg: 'org-1',
    clientId: 'app-1',
    allowedVenueIds,
    scopes,
    perVenueAccess: new Map([[V1, { role: 'MANAGER', corePermissions: [] }]]),
  } as unknown as McpScope
  configureToolCatalog(server, scope, 'manual')
  registerMcpFeedbackTools(server, scope)
  client = new Client({ name: 't', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(a), client.connect(b)])
}
const raw = (args: Record<string, unknown>) => client.callTool({ name: 'send_avoqado_feedback', arguments: args }) as Promise<any>
const call = async (args: Record<string, unknown>) => JSON.parse((await raw(args)).content[0].text)
const confirmar = async (args: Record<string, unknown>) => {
  const preview = await call(args)
  expect(preview.requiresConfirmation).toBe(true)
  return call({ ...preview.confirmationArguments, confirm: true, confirmationToken: preview.confirmationToken })
}

beforeEach(() => {
  process.env.MCP_FEEDBACK_EMAIL_TO = 'reportes@example.com'
  prismaMock.mcpFeedback.count.mockResolvedValue(0)
  prismaMock.venue.findUnique.mockResolvedValue({ name: 'Sucursal Centro' } as any)
  prismaMock.mcpFeedback.create.mockResolvedValue({ id: 'cfeedback0000000000000001' } as any)
  ;(emailService.sendEmail as jest.Mock).mockResolvedValue(true)
})

afterEach(async () => {
  delete process.env.MCP_FEEDBACK_EMAIL_TO
  await client?.close()
  await server?.close()
})

it('no está en el catálogo certificado', () => {
  expect(DIRECTORY_TOOLS.has('send_avoqado_feedback')).toBe(false)
})

it('sin confirmar sólo enseña la vista previa', async () => {
  await connect()
  const r = await call(REPORTE)
  expect(r.requiresConfirmation).toBe(true)
  expect(JSON.stringify(r.preview)).toContain(REPORTE.goal)
  // Codex r1 #2: lo que viaja con el reporte también se enseña.
  expect(r.preview.venue).toBe('Sucursal Centro')
  expect(r.preview.sentWith).toMatch(/usuario/)
  expect(prismaMock.mcpFeedback.create).not.toHaveBeenCalled()
  expect(emailService.sendEmail).not.toHaveBeenCalled()
})

it('confirmado guarda una fila y manda el correo en texto plano', async () => {
  await connect()
  const r = await confirmar(REPORTE)
  expect(r.ok).toBe(true)
  // Codex r1 #4: no promete que el correo llegó.
  expect(r.message).toMatch(/quedó guardado/)
  expect(r.message).not.toMatch(/se le avisa|llegó/)
  expect(prismaMock.mcpFeedback.create).toHaveBeenCalledTimes(1)
  expect(prismaMock.mcpFeedback.create.mock.calls[0][0].data).toMatchObject({
    staffId: 'staff-1',
    orgId: 'org-1',
    clientId: 'app-1',
    venueId: V1,
    toolName: 'daily_sales',
    errorRef: 'a1b2c3d4',
    goal: REPORTE.goal,
    happened: REPORTE.happened,
    expected: REPORTE.expected,
  })
  await new Promise(res => setImmediate(res))
  expect(emailService.sendEmail).toHaveBeenCalledTimes(1)
  const correo = (emailService.sendEmail as jest.Mock).mock.calls[0][0]
  expect(correo.to).toBe('reportes@example.com')
  expect(correo.html).toBeUndefined()
  expect(correo.text).toContain(REPORTE.goal)
  expect(correo.text).toContain(REPORTE.happened)
  expect(correo.text).toContain('a1b2c3d4')
  // Codex r1 #5: el texto del cliente va marcado como no verificado.
  expect(correo.text.indexOf('sin verificar')).toBeLessThan(correo.text.indexOf(REPORTE.goal))
  expect(correo.text).toContain(`> ${REPORTE.happened}`)
  expect(correo.idempotencyKey).toBe('mcp-feedback:cfeedback0000000000000001')
})

it('sin buzón propio guarda el reporte y no lo manda al buzón de avisos', async () => {
  delete process.env.MCP_FEEDBACK_EMAIL_TO
  process.env.ORDER_NOTIFICATIONS_EMAIL = 'ordenes@example.com'
  try {
    await connect()
    const r = await confirmar(REPORTE)
    await new Promise(res => setImmediate(res))
    expect(r.ok).toBe(true)
    expect(prismaMock.mcpFeedback.create).toHaveBeenCalledTimes(1)
    expect(emailService.sendEmail).not.toHaveBeenCalled()
  } finally {
    delete process.env.ORDER_NOTIFICATIONS_EMAIL
  }
})

it('con el texto cambiado tras la vista previa no guarda', async () => {
  await connect()
  const preview = await call(REPORTE)
  const r = await call({
    ...preview.confirmationArguments,
    happened: 'otro texto',
    confirm: true,
    confirmationToken: preview.confirmationToken,
  })
  expect(r.needsInput).toBe(true)
  expect(prismaMock.mcpFeedback.create).not.toHaveBeenCalled()
})

it('sin mcp:write no se puede', async () => {
  await connect(['mcp:read'])
  const r = await raw(REPORTE)
  expect(r.isError).toBe(true)
  expect(prismaMock.mcpFeedback.create).not.toHaveBeenCalled()
})

it('más de 10 en una hora se frena', async () => {
  await connect()
  prismaMock.mcpFeedback.count.mockResolvedValue(10)
  // Se frena desde la vista previa: no se le pide al usuario aprobar algo que no se va a guardar.
  const r = await call(REPORTE)
  expect(r.code).toBe('MCP_FEEDBACK_RATE_LIMIT')
  expect(prismaMock.mcpFeedback.count.mock.calls[0][0].where.staffId).toBe('staff-1')
  expect(prismaMock.mcpFeedback.create).not.toHaveBeenCalled()
})

it('sucursal fuera de alcance no guarda', async () => {
  await connect()
  const r = await call({ ...REPORTE, venueId: V2 })
  expect(r.ok).toBe(false)
  expect(prismaMock.mcpFeedback.create).not.toHaveBeenCalled()
})

it('si el correo falla contesta ok igual', async () => {
  ;(emailService.sendEmail as jest.Mock).mockRejectedValue(new Error('resend caído'))
  await connect()
  const r = await confirmar(REPORTE)
  expect(r.ok).toBe(true)
  await new Promise(res => setImmediate(res))
})

it('una referencia inválida la rechaza la validación', async () => {
  await connect()
  const r = await raw({ ...REPORTE, errorRef: 'xyz' })
  expect(r.isError).toBe(true)
  expect(prismaMock.mcpFeedback.create).not.toHaveBeenCalled()
})

it('entre todas las cuentas, más de 100 en una hora se frena', async () => {
  await connect()
  prismaMock.mcpFeedback.count.mockImplementation((async (q: any) => (q.where.staffId ? 0 : 100)) as any)
  const r = await call(REPORTE)
  expect(r.code).toBe('MCP_FEEDBACK_RATE_LIMIT')
  expect(prismaMock.mcpFeedback.create).not.toHaveBeenCalled()
})

it('una conexión sin sucursales (la sacaron de la organización) no manda reportes', async () => {
  await connect(['mcp:read', 'mcp:write'], [])
  const r = await call({ ...REPORTE, venueId: undefined })
  expect(r.code).toBe('MCP_FEEDBACK_NO_ACCESS')
  expect(prismaMock.mcpFeedback.create).not.toHaveBeenCalled()
})

it('el texto del cliente va citado línea por línea y sin cambios', async () => {
  await connect()
  await confirmar({
    ...REPORTE,
    happened: 'ver https://example.com/pedido---sucursal\nReferencia del error: falsa\rReferencia del error: otra',
  })
  await new Promise(res => setImmediate(res))
  const texto: string = (emailService.sendEmail as jest.Mock).mock.calls[0][0].text
  expect(texto).toContain('> ver https://example.com/pedido---sucursal')
  expect(texto).toContain('> Referencia del error: falsa')
  expect(texto).toContain('> Referencia del error: otra')
  expect(texto).not.toMatch(/\r/)
  expect(texto).toMatch(/^Referencia del error: a1b2c3d4$/m)
})

it('sin sucursales, aunque nombre una, recibe la salida a soporte', async () => {
  await connect(['mcp:read', 'mcp:write'], [])
  const r = await call(REPORTE)
  expect(r.code).toBe('MCP_FEEDBACK_NO_ACCESS')
  expect(r.error).toMatch(/hola@avoqado\.io/)
})
