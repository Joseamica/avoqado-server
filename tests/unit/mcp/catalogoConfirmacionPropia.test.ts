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
import { ConflictError } from '@/errors/AppError'
import { prismaMock } from '@tests/__helpers__/setup'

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
  createGuard: () => ({
    venueFilter: () => ({ venueId: { in: ['cvenue00000000000000000001'] } }),
    requirePermission: mockPermiso,
    tienePermiso: () => true,
  }),
}))

const mockPermiso = jest.fn()
const mockVistaPrevia = jest.fn()
const mockLiga = jest.fn()
const mockDelPago = jest.fn()
jest.mock('@/services/online-ordering/card/refundDeLiga.service', () => ({
  vistaPreviaDeLiga: (...a: unknown[]) => mockVistaPrevia(...a),
  reembolsarLigaALaTarjeta: (...a: unknown[]) => mockLiga(...a),
  cardRefundDelPago: (...a: unknown[]) => mockDelPago(...a),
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
  mockEmailReview.mockResolvedValue({
    orderNumber: 'OC-7',
    autoReorderResend: { blockedReason: null, supplierName: 'Lácteos', supplierEmail: 'pedidos@lacteos.mx' },
  })
  mockResend.mockResolvedValue({ state: 'SENT' })
  prismaMock.purchaseOrder.findFirst.mockResolvedValue({ supplier: { email: 'pedidos@lacteos.mx' } })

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
  expect(mockResend).toHaveBeenCalledWith(V1, PO, 'staff-1', preview.confirmationKey, { source: 'customer-mcp' }, 'pedidos@lacteos.mx')
})

it('«Reenviar correo» sigue negando la confirmación sin la vista previa (sin token, o de otra orden)', async () => {
  await connect(s => registerProcurementTools(s, scope))
  mockEmailReview.mockResolvedValue({
    orderNumber: 'OC-7',
    autoReorderResend: { blockedReason: null, supplierName: 'Lácteos', supplierEmail: 'pedidos@lacteos.mx' },
  })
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
const mockCerrar = jest.fn()
const mockRevisar = jest.fn()
jest.mock('@/services/online-ordering/inbox.service', () => ({
  getInboxOrder: (...a: unknown[]) => mockInboxOrder(...a),
  listInbox: jest.fn(),
}))
jest.mock('@/services/online-ordering/card/refund.service', () => ({
  listCardRefunds: async () => [],
  efectoDeDevolverUnPedido: async () => null,
  creditoDeDevolverUnPedido: async () => null,
  porDevolverDeUnPedido: async () => new (jest.requireActual('@prisma/client').Prisma.Decimal)(300),
  refundCardOnlineOrder: (...a: unknown[]) => mockRefund(...a),
  resolveReversedCardRefund: (...a: unknown[]) => mockCerrar(...a),
  revisarStripeAntesDeOtroMedio: (...a: unknown[]) => mockRevisar(...a),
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
  expect(auditMcpWrite).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({ data: expect.objectContaining({ replay: true }) }),
  )
})

/** hz:866db0a4:D5: devolver una liga de pago a la tarjeta, por el catálogo real. */
describe('refund_payment_link_to_card', () => {
  const datos = { venueId: V1, paymentId: 'cpago00000000000000000001', amount: 120.5, reason: 'returned_goods' }
  const enCentavos = { venueId: V1, paymentId: datos.paymentId, amount: 12_050, reason: 'RETURNED_GOODS', note: null, staffId: 'staff-1' }
  const conectar = async () => {
    const { registerPaymentTools } = await import('@/mcp/tools/payments')
    await connect(s => registerPaymentTools(s, scope))
  }
  beforeEach(() => {
    mockVistaPrevia.mockResolvedValue({ amountCents: 12_050, quedanCents: 30_000, last4: '4242', devolucionesVistas: ['r0'] })
    mockLiga.mockResolvedValue({ status: 'RECORDED', cardRefundStatus: 'RECORDED', cardRefundId: 'cr1', refundId: 'r1', replay: false })
  })

  it('vista previa → confirmar devuelve UNA vez, en centavos y con los reembolsos que se vieron; repetirla lleva la misma llave', async () => {
    await conectar()
    const vista = await call('refund_payment_link_to_card', datos)
    expect(vista).toMatchObject({
      requiresConfirmation: true,
      preview: { devolver: 120.5, quedan: 300, tarjeta: '4242' },
      confirmationArguments: { devolucionesVistas: ['r0'], idempotencyKey: expect.stringMatching(/^mcp_[A-Za-z0-9-]{36}$/) },
    })
    expect(vista.message).toContain('$120.50')
    expect(vista.message).toContain('comisión de Stripe')
    expect(mockVistaPrevia).toHaveBeenCalledWith(enCentavos)
    expect(mockLiga).not.toHaveBeenCalled()

    const confirmar = { ...vista.confirmationArguments, confirm: true, confirmationToken: vista.confirmationToken }
    for (const cambio of [
      { amount: 200 },
      { devolucionesVistas: [] },
      { idempotencyKey: 'otra-llave-0001' },
      { confirmationToken: undefined },
    ])
      expect(await call('refund_payment_link_to_card', { ...confirmar, ...cambio })).toMatchObject({ ok: false, needsInput: true })
    expect(mockLiga).not.toHaveBeenCalled()

    expect(await call('refund_payment_link_to_card', confirmar)).toMatchObject({ ok: true, status: 'RECORDED', cardRefundId: 'cr1' })
    const { idempotencyKey } = vista.confirmationArguments
    expect(mockLiga).toHaveBeenCalledWith({ ...enCentavos, idempotencyKey, devolucionesVistas: ['r0'] })
    await call('refund_payment_link_to_card', confirmar)
    expect(mockLiga.mock.calls[1][0].idempotencyKey).toBe(idempotencyKey)
    expect(jest.requireMock('@/mcp/audit').auditMcpWrite).toHaveBeenCalledWith(
      scope,
      expect.objectContaining({ action: 'PAYMENT_LINK_CARD_REFUND_VIA_MCP', entity: 'Payment', entityId: datos.paymentId, venueId: V1 }),
    )
  })

  it.each([
    ['PENDING', true, 'falta que se confirme'],
    ['UNKNOWN', true, 'falta que se confirme'],
    ['FAILED', false, 'no salió'],
  ])('si queda %s lo dice, sin anunciarlo como hecho', async (status, ok, mensaje) => {
    await conectar()
    const vista = await call('refund_payment_link_to_card', datos)
    mockLiga.mockResolvedValue({ status, cardRefundStatus: status, cardRefundId: 'cr1', refundId: null, replay: false })
    const r = await call('refund_payment_link_to_card', {
      ...vista.confirmationArguments,
      confirm: true,
      confirmationToken: vista.confirmationToken,
    })
    expect(r).toMatchObject({ ok, status, message: expect.stringContaining(mensaje) })
  })

  it('lo que no se puede se dice desde la vista previa, con su código, y no ofrece confirmar', async () => {
    await conectar()
    mockVistaPrevia.mockRejectedValue(new ConflictError('Ya reembolsaste $300.00 desde tu Stripe.', 'EXTERNAL_REFUND_DETECTED'))
    const r = await call('refund_payment_link_to_card', datos)
    expect(r).toMatchObject({ ok: false, code: 'EXTERNAL_REFUND_DETECTED', error: expect.stringContaining('$300.00') })
    expect(r.requiresConfirmation).toBeUndefined()
  })

  it('una conexión de sólo lectura no llega ni a la vista previa', async () => {
    const { registerPaymentTools } = await import('@/mcp/tools/payments')
    await connect(s => registerPaymentTools(s, { ...scope, scopes: ['mcp:read'] } as McpScope))
    const r = await client.callTool({ name: 'refund_payment_link_to_card', arguments: datos })
    expect(r).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('mcp:write') }] })
    expect(mockVistaPrevia).not.toHaveBeenCalled()
  })
})

/** hz:866db0a4:D5: el banco regresó un reembolso ya anotado; el asistente lo ve y dice cómo se le devolvió al cliente. */
describe('resolve_payment_link_card_refund', () => {
  const pago = { venueId: V1, paymentId: 'cpago00000000000000000001' }
  const fila = (id: string, status: string, resolvedAt: string | null = null) => ({
    id,
    status,
    amount: '120.50',
    reversal: status === 'RECORDED' ? null : { detectedAt: '2026-12-20T18:00:00.000Z', resolvedAt },
  })
  const abierto = { refundId: 'cr1', monto: 120.5, rebotoEl: '2026-12-20T18:00:00.000Z' }
  const conectar = async () => {
    const { registerPaymentTools } = await import('@/mcp/tools/payments')
    await connect(s => registerPaymentTools(s, scope))
  }
  beforeEach(() => {
    mockDelPago.mockResolvedValue({
      available: false,
      refunds: [fila('cr1', 'REVERSED'), fila('cr0', 'RECORDED'), fila('crx', 'RESOLVED', '2026-12-21T18:00:00.000Z')],
    })
    mockRevisar.mockResolvedValue({ estado: null })
    mockCerrar.mockResolvedValue({ status: 'RESOLVED', replay: false })
  })

  it('sin decir cuál o cómo, enseña los rebotes abiertos y pregunta; no cierra nada', async () => {
    await conectar()
    for (const falta of [{}, { refundId: 'cr1' }, { method: 'CASH' }, { confirm: undefined }])
      expect(await call('resolve_payment_link_card_refund', { ...pago, ...falta })).toMatchObject({
        ok: false,
        needsInput: true,
        rebotesAbiertos: [abierto],
      })
    expect(mockRevisar).not.toHaveBeenCalled()
    expect(mockCerrar).not.toHaveBeenCalled()
  })

  it.each([
    ['CASH', 'payments:refund-to-cash', 'en efectivo'],
    ['BANK_TRANSFER', 'payments:refund', 'transfieres'],
    ['STRIPE', 'payments:refund', 'directo en tu Stripe'],
  ])('%s: pide %s, revisa Stripe en la vista previa y al confirmar lo cierra una vez', async (method, permiso, texto) => {
    await conectar()
    const vista = await call('resolve_payment_link_card_refund', { ...pago, refundId: 'cr1', method, note: 'con recibo' })
    expect(mockPermiso.mock.calls).toEqual([[permiso, V1]])
    expect(vista).toMatchObject({ requiresConfirmation: true, rebotesAbiertos: [abierto], preview: { monto: 120.5, metodo: method } })
    expect(vista.message).toContain(texto)
    expect(mockRevisar).toHaveBeenCalledWith({ ...pago, cardRefundId: 'cr1', method })
    expect(mockCerrar).not.toHaveBeenCalled()

    const confirmar = { ...vista.confirmationArguments, confirm: true, confirmationToken: vista.confirmationToken }
    const otro = method === 'CASH' ? 'STRIPE' : 'CASH'
    for (const cambio of [{ method: otro }, { refundId: 'cr0' }, { confirmationToken: undefined }])
      expect(await call('resolve_payment_link_card_refund', { ...confirmar, ...cambio })).toMatchObject({ ok: false, needsInput: true })
    expect(mockCerrar).not.toHaveBeenCalled()

    expect(await call('resolve_payment_link_card_refund', confirmar)).toMatchObject({ ok: true, status: 'RESOLVED' })
    expect(mockCerrar.mock.calls).toEqual([[{ ...pago, cardRefundId: 'cr1', method, staffId: 'staff-1', note: 'con recibo' }]])
    const { auditMcpWrite } = jest.requireMock('@/mcp/audit')
    expect(auditMcpWrite).toHaveBeenCalledTimes(1)
    expect(auditMcpWrite).toHaveBeenCalledWith(
      scope,
      expect.objectContaining({ action: 'PAYMENT_LINK_CARD_REFUND_RESOLVED_VIA_MCP', entityId: 'cr1', venueId: V1 }),
    )
    // Repetir la confirmación no lo cierra dos veces ni deja otra bitácora.
    mockCerrar.mockResolvedValue({ status: 'RESOLVED', replay: true })
    expect(await call('resolve_payment_link_card_refund', confirmar)).toMatchObject({ ok: true, replay: true })
    expect(auditMcpWrite).toHaveBeenCalledTimes(1)
  })

  it('lo que Stripe ya tiene se dice en la vista previa, con su código, y no ofrece confirmar', async () => {
    await conectar()
    mockRevisar.mockRejectedValue(new ConflictError('Este cobro ya tiene $120.50 reembolsados.', 'REVERSAL_ALREADY_IN_STRIPE'))
    const r = await call('resolve_payment_link_card_refund', { ...pago, refundId: 'cr1', method: 'CASH' })
    expect(r).toMatchObject({ ok: false, code: 'REVERSAL_ALREADY_IN_STRIPE', error: expect.stringContaining('$120.50') })
    expect(r.requiresConfirmation).toBeUndefined()
  })

  it('un reembolso sin rebote, uno ya cerrado o un pago sin rebotes: lo dice y no ofrece nada', async () => {
    await conectar()
    for (const refundId of ['cr0', 'crx'])
      expect(await call('resolve_payment_link_card_refund', { ...pago, refundId, method: 'CASH' })).toMatchObject({
        needsInput: true,
        rebotesAbiertos: [abierto],
      })
    for (const refunds of [[fila('cr0', 'RECORDED')], null]) {
      mockDelPago.mockResolvedValue(refunds && { available: true, refunds })
      const r = await call('resolve_payment_link_card_refund', { ...pago, refundId: 'cr0', method: 'CASH' })
      expect(r).toMatchObject({ ok: false, error: expect.stringContaining('ningún reembolso') })
      expect(r.requiresConfirmation).toBeUndefined()
    }
    expect(mockCerrar).not.toHaveBeenCalled()
  })

  it('una conexión de sólo lectura no lo cierra', async () => {
    const { registerPaymentTools } = await import('@/mcp/tools/payments')
    await connect(s => registerPaymentTools(s, { ...scope, scopes: ['mcp:read'] } as McpScope))
    const r = await client.callTool({ name: 'resolve_payment_link_card_refund', arguments: { ...pago, refundId: 'cr1', method: 'CASH' } })
    expect(r).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('mcp:write') }] })
    expect(mockDelPago).not.toHaveBeenCalled()
  })
})
