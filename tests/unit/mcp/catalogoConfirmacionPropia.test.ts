/**
 * hz:db2bd45c:D5 · «Reenviar correo» de una orden del reorden automático, por el catálogo REAL. Antes la herramienta llamaba a su
 * token propio `confirmationToken`: el catálogo le ponía su confirmación encima (cambiaba ese token en la vista previa y se lo quitaba
 * al confirmar), así que pedía confirmar otra vez y nunca mandaba. Ahora se llama `previewToken`, que el catálogo deja pasar.
 * Las pruebas de procurement.test.ts llaman a la herramienta directo, sin catálogo: por eso no lo veían.
 */
import { z } from 'zod'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { configureToolCatalog } from '@/mcp/catalog'
import { registerProcurementTools } from '@/mcp/tools/procurement'
import type { McpScope } from '@/mcp/scope'

const mockEmailReview = jest.fn()
const mockResend = jest.fn()
jest.mock('@/services/dashboard/autoReorderDispatch.service', () => ({
  getPurchaseOrderWithReview: (...args: unknown[]) => mockEmailReview(...args),
  resendBlockMessages: { ORDER_NOT_SENT: 'La orden debe seguir Enviada.', NO_SUMMARY: 'Falta el resumen.' },
  resendAutoReorderEmail: (...args: unknown[]) => mockResend(...args),
}))
jest.mock('@/mcp/planGate', () => ({ planGateMessage: async () => null }))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: jest.fn(), mcpProvenance: async () => ({ source: 'customer-mcp' }) }))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({ venueFilter: () => ({ venueId: { in: ['cvenue00000000000000000001'] } }), requirePermission: jest.fn() }),
}))

const V1 = 'cvenue00000000000000000001'
const PO = 'cpurchaseorder00000000001'
const scope = {
  staffId: 'staff-1',
  activeOrg: 'org',
  allowedVenueIds: [V1],
  scopes: ['mcp:read', 'mcp:write'],
  perVenueAccess: new Map(),
} as unknown as McpScope

let server: McpServer
let client: Client
async function connect(register: (s: McpServer) => void) {
  server = new McpServer({ name: 'catalogo', version: '1' })
  configureToolCatalog(server, scope, 'manual')
  register(server)
  client = new Client({ name: 't', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(a), client.connect(b)])
}
const call = async (name: string, args: Record<string, unknown>) =>
  JSON.parse(((await client.callTool({ name, arguments: args })) as any).content[0].text)

afterEach(async () => {
  jest.clearAllMocks()
  await client?.close()
  await server?.close()
})

it('«Reenviar correo» por el catálogo real: vista previa → confirmar manda UNA vez con la llave de la vista previa', async () => {
  await connect(s => registerProcurementTools(s, scope))
  mockEmailReview.mockResolvedValue({ orderNumber: 'OC-7', autoReorderResend: { blockedReason: null, supplierName: 'Lácteos' } })
  mockResend.mockResolvedValue({ state: 'SENT' })

  const preview = await call('resend_purchase_order_email', { venueId: V1, purchaseOrderId: PO })
  expect(preview).toMatchObject({ requiresConfirmation: true, preview: expect.stringContaining('OC-7') })
  expect(mockResend).not.toHaveBeenCalled()

  const r = await call('resend_purchase_order_email', {
    venueId: V1,
    purchaseOrderId: PO,
    confirm: true,
    confirmationKey: preview.confirmationKey,
    previewToken: preview.previewToken,
  })
  expect(r).toMatchObject({ ok: true, emailState: 'SENT' })
  expect(mockResend).toHaveBeenCalledTimes(1)
  expect(mockResend).toHaveBeenCalledWith(V1, PO, 'staff-1', preview.confirmationKey, { source: 'customer-mcp' })
})

it('«Reenviar correo» sigue negando la confirmación sin la vista previa (sin token, o de otra orden)', async () => {
  await connect(s => registerProcurementTools(s, scope))
  mockEmailReview.mockResolvedValue({ orderNumber: 'OC-7', autoReorderResend: { blockedReason: null, supplierName: 'Lácteos' } })
  const preview = await call('resend_purchase_order_email', { venueId: V1, purchaseOrderId: PO })

  const otra = await call('resend_purchase_order_email', {
    venueId: V1,
    purchaseOrderId: 'cpurchaseorder00000000002',
    confirm: true,
    confirmationKey: preview.confirmationKey,
    previewToken: preview.previewToken,
  })
  expect(otra).toMatchObject({ ok: false })
  const sinToken = await call('resend_purchase_order_email', { venueId: V1, purchaseOrderId: PO, confirm: true })
  expect(sinToken).toMatchObject({ ok: false })
  expect(mockResend).not.toHaveBeenCalled()
})

it('una herramienta de escritura SIN confirmación propia sigue con la del catálogo (regresión)', async () => {
  const ejecutadas: unknown[] = []
  await connect(s =>
    s.tool('online_saved_order_cancel', 'prueba', { venueId: z.string(), confirm: z.boolean().optional() }, async a => {
      if (a.confirm) ejecutadas.push(a)
      return {
        content: [{ type: 'text', text: JSON.stringify(a.confirm ? { ok: true } : { ok: false, requiresConfirmation: true }) }],
      }
    }),
  )
  expect(await call('online_saved_order_cancel', { venueId: V1, confirm: true })).toMatchObject({ needsInput: true })
  expect(ejecutadas).toHaveLength(0)
  const preview = await call('online_saved_order_cancel', { venueId: V1 })
  expect(preview.confirmationToken).toEqual(expect.any(String))
  expect(
    await call('online_saved_order_cancel', {
      ...preview.confirmationArguments,
      confirm: true,
      confirmationToken: preview.confirmationToken,
    }),
  ).toMatchObject({ ok: true })
  expect(ejecutadas).toHaveLength(1)
})
