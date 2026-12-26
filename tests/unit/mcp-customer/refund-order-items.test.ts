/** hz:801a9cf9:D2 · `refund_order_items`: la vista previa enseña de qué cobro sale cada peso y sólo se confirma eso mismo. */
import { registerPaymentTools } from '../../../src/mcp/tools/payments'
import type { McpScope } from '../../../src/mcp/scope'
import { ConflictError } from '../../../src/errors/AppError'

const mockPreview = jest.fn()
const mockRefund = jest.fn()
const mockFindFirst = jest.fn()
const mockFindUnique = jest.fn()
const mockAudit = jest.fn()
const mockAjustes = jest.fn()

jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (v: string) => ({ venueId: { in: [v] } }),
    requirePermission: (perm: string, v: string) => {
      if (v === 'sin-efectivo' && perm === 'payments:refund-to-cash') throw new Error('Forbidden: missing payments:refund-to-cash')
    },
  }),
}))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: (...a: unknown[]) => mockAudit(...a) }))
jest.mock('@/services/dashboard/reembolsoEnVariosCobros.service', () => ({
  previewRefund: (...a: unknown[]) => mockPreview(...a),
  refundPayment: (...a: unknown[]) => mockRefund(...a),
}))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    payment: { findFirst: (...a: unknown[]) => mockFindFirst(...a), findUnique: (...a: unknown[]) => mockFindUnique(...a) },
    exchangeCreditLink: { findFirst: async () => null },
    venueSettings: { findUnique: (...a: unknown[]) => mockAjustes(...a) },
  },
}))

let correr: (args: Record<string, unknown>) => Promise<any>
beforeAll(() => {
  const server = { tool: jest.fn() }
  registerPaymentTools(server as never, { staffId: 'dueño' } as unknown as McpScope)
  const handler = server.tool.mock.calls.find(([nombre]) => nombre === 'refund_order_items')!.at(-1)
  correr = async args => JSON.parse((await handler({ ...base, ...args })).content[0].text)
})

const base = {
  venueId: 'v1',
  paymentId: 'p1',
  idempotencyKey: 'llave-mcp-0001',
  items: [{ orderItemId: 'i1', quantity: 1 }],
  reason: 'returned_goods',
}
const parts = [
  { paymentId: 'p1', saleCents: 30000, tipCents: 0 },
  { paymentId: 'p2', saleCents: 50000, tipCents: 0 },
]
beforeEach(() => {
  jest.clearAllMocks()
  mockFindFirst.mockResolvedValue({ id: 'p1', method: 'CASH', cashMachineRef: null })
  mockFindUnique.mockResolvedValue(null)
  mockAjustes.mockResolvedValue(null)
  mockPreview.mockResolvedValue({
    totalCents: 80000,
    tipAvailableCents: 0,
    tipDefault: false,
    parts: parts.map((p, i) => ({ ...p, method: ['CASH', 'BANK_TRANSFER'][i], label: null, refundToGiftCardBalance: false })),
  })
  mockRefund.mockResolvedValue({ refundId: 'r1', originalPaymentId: 'p1', amount: 800, status: 'COMPLETED', refunds: [] })
})

it('sin confirmar enseña las partes y no escribe', async () => {
  const r = await correr({})
  expect(r).toMatchObject({ requiresConfirmation: true, preview: { total: 800, parts } })
  expect(r.preview.detail.map((d: any) => [d.method, d.amount])).toEqual([
    ['CASH', 300],
    ['BANK_TRANSFER', 500],
  ])
  expect(mockRefund).not.toHaveBeenCalled()
})

it('confirmar sin las partes de la vista previa no escribe', async () => {
  expect(await correr({ confirm: true })).toMatchObject({ needsInput: true, field: 'parts' })
  expect(mockRefund).not.toHaveBeenCalled()
})

it('confirmar manda exactamente esas partes, con su llave, y queda en la auditoría', async () => {
  expect(await correr({ confirm: true, parts, restockOrderItemIds: ['i1'] })).toMatchObject({ ok: true, refund: { amount: 800 } })
  expect(mockRefund).toHaveBeenCalledWith(
    expect.objectContaining({
      parts,
      idempotencyKey: base.idempotencyKey,
      restockItemIds: ['i1'],
      reason: 'RETURNED_GOODS',
      staffId: 'dueño',
    }),
  )
  expect(mockAudit).toHaveBeenCalledTimes(1)
})

it('lo que falta se pagó con tarjeta en la terminal: manda a la terminal', async () => {
  mockPreview.mockResolvedValue({ totalCents: 80000, tipAvailableCents: 0, tipDefault: false, parts: null, reason: 'NEEDS_TERMINAL' })
  expect(await correr({})).toMatchObject({ ok: false, code: 'NEEDS_TERMINAL', useInstead: 'refund_card_on_terminal' })
})

it('🔴 con la llave ya usada, la vista previa no vuelve a anunciar la devolución', async () => {
  mockFindUnique.mockResolvedValue({ id: 'r1' })
  expect(await correr({})).toMatchObject({ ok: false, alreadyRecorded: true })
})

it('una parte de la máquina de efectivo pide el permiso de sacar efectivo', async () => {
  mockFindFirst.mockResolvedValue({ id: 'p1', method: 'CASH', cashMachineRef: 'QP-1' })
  expect(await correr({ venueId: 'sin-efectivo', confirm: true, parts })).toMatchObject({
    ok: false,
    error: expect.stringContaining('refund-to-cash'),
  })
  expect(mockRefund).not.toHaveBeenCalled()
})

it('el rechazo del servicio viaja con su código', async () => {
  mockRefund.mockRejectedValue(new ConflictError('Lo que queda por devolver cambió.', 'REFUND_SPLIT_CHANGED'))
  expect(await correr({ confirm: true, parts })).toMatchObject({ ok: false, code: 'REFUND_SPLIT_CHANGED' })
})
