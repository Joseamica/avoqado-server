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

/**
 * hz:02084675:D1 · Tres herramientas traen su PROPIA confirmación con un campo `confirmationToken` + `confirm`. El catálogo les ponía la
 * suya encima (cambiaba el token en la vista previa y se lo quitaba al confirmar): pedían confirmar otra vez y nunca se ejecutaban.
 * Ahora el catálogo no envuelve a una herramienta que ya declara su `confirmationToken`.
 */
it.each(['online_order_card_refund', 'online_saved_order_cancel', 'supplier_invoice_inventory'])(
  '%s con confirmación propia: el catálogo no le cambia ni le quita su token, y confirmar la ejecuta UNA vez',
  async name => {
    const ejecutadas: unknown[] = []
    await connect(s =>
      s.tool(
        name,
        'prueba',
        { venueId: z.string(), confirm: z.boolean().optional(), confirmationToken: z.string().optional() },
        async a => {
          const ok = a.confirm === true && a.confirmationToken === 'propio-123'
          if (ok) ejecutadas.push(a)
          const body = ok ? { ok: true } : { ok: false, requiresConfirmation: true, confirmationToken: 'propio-123' }
          return { content: [{ type: 'text', text: JSON.stringify(body) }] }
        },
      ),
    )
    const preview = await call(name, { venueId: V1 })
    expect(preview.confirmationToken).toBe('propio-123')
    expect(ejecutadas).toHaveLength(0)
    expect(await call(name, { venueId: V1, confirm: true, confirmationToken: preview.confirmationToken })).toMatchObject({ ok: true })
    expect(ejecutadas).toHaveLength(1)
  },
)

const mockInboxOrder = jest.fn()
const mockRefund = jest.fn()
jest.mock('@/services/online-ordering/inbox.service', () => ({
  getInboxOrder: (...a: unknown[]) => mockInboxOrder(...a),
  listInbox: jest.fn(),
}))
jest.mock('@/services/online-ordering/card/refund.service', () => ({
  listCardRefunds: async () => [],
  porDevolverDeUnPedido: async () => new (jest.requireActual('@prisma/client').Prisma.Decimal)(300),
  refundCardOnlineOrder: (...a: unknown[]) => mockRefund(...a),
  resolveReversedCardRefund: jest.fn(),
  revisarStripeAntesDeOtroMedio: jest.fn(),
}))

it('«Devolver a la tarjeta» (dinero) por el catálogo real: vista previa → confirmar devuelve UNA vez; con otro monto, nada', async () => {
  const { registerOnlineOrderingTools } = await import('@/mcp/tools/onlineOrdering')
  await connect(s => registerOnlineOrderingTools(s, scope))
  mockInboxOrder.mockResolvedValue({
    orderNumber: 'W-12',
    customerName: 'Ana',
    paymentMode: 'CARD_ONLINE',
    requiresAcceptance: true,
    status: 'ACCEPTED',
    card: { status: 'CAPTURED', capturedAmount: 300 },
  })
  mockRefund.mockResolvedValue({ cardRefundId: 'r1', status: 'SUCCEEDED', replay: false })
  const datos = { venueId: V1, orderId: 'corder000000000000000001', amount: 120.5, reason: 'OTHER' }

  const preview = await call('online_order_card_refund', datos)
  expect(preview).toMatchObject({ requiresConfirmation: true, preview: expect.objectContaining({ devolver: 120.5 }) })
  expect(mockRefund).not.toHaveBeenCalled()

  const confirmar = { ...datos, confirm: true, confirmationToken: preview.confirmationToken, expectedLatestRefundId: null }
  expect(await call('online_order_card_refund', { ...confirmar, amount: 200 })).toMatchObject({ ok: false })
  expect(mockRefund).not.toHaveBeenCalled()

  expect(await call('online_order_card_refund', confirmar)).toMatchObject({ ok: true, status: 'SUCCEEDED' })
  expect(mockRefund).toHaveBeenCalledTimes(1)
  expect(mockRefund.mock.calls[0][0]).toMatchObject({ venueId: V1, destino: 'CARD', idempotencyKey: expect.stringMatching(/^mcp_/) })

  // Repetir la MISMA confirmación lleva la MISMA llave: el servicio la reconoce y no devuelve dos veces. La bitácora del MCP se
  // escribe también en el replay (Codex r2 #1: si el primer intento murió antes de escribirla, es la única).
  const { auditMcpWrite } = jest.requireMock('@/mcp/audit')
  mockRefund.mockResolvedValueOnce({ cardRefundId: 'r1', status: 'SUCCEEDED', replay: true })
  await call('online_order_card_refund', confirmar)
  expect(mockRefund.mock.calls[1][0].idempotencyKey).toBe(mockRefund.mock.calls[0][0].idempotencyKey)
  expect(auditMcpWrite).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ data: expect.objectContaining({ replay: true }) }))
})
  await call('online_order_card_refund', confirmar)
  expect(mockRefund.mock.calls[1][0].idempotencyKey).toBe(mockRefund.mock.calls[0][0].idempotencyKey)
  expect(auditMcpWrite).toHaveBeenCalledTimes(1)
})
