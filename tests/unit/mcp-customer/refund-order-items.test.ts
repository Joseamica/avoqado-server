/** hz:801a9cf9:D2 · `refund_order_items`: la vista previa enseña de qué cobro sale cada peso y sólo se confirma eso mismo. */
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { configureToolCatalog } from '../../../src/mcp/catalog'
import { cambioPedido, conVista } from '../../../src/mcp/loQueSeVio'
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
    tienePermiso: () => true,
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
    payment: {
      findFirst: (...a: unknown[]) => mockFindFirst(...a),
      findUnique: (...a: unknown[]) => mockFindUnique(...a),
      findMany: async () => [],
    },
    orderItem: { findMany: async () => [{ id: 'i1', productName: 'Vela', weightQuantity: null, weightUnit: null }] },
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
    coveredCents: 0,
    terminalCards: [],
    parts: parts.map((p, i) => ({
      ...p,
      method: ['CASH', 'BANK_TRANSFER'][i],
      label: null,
      refundToGiftCardBalance: false,
      fromDrawer: i === 0,
    })),
  })
  mockRefund.mockResolvedValue({ refundId: 'r1', originalPaymentId: 'p1', amount: 800, status: 'COMPLETED', refunds: [] })
})

it('sin confirmar enseña las partes y no escribe', async () => {
  const r = await correr({})
  expect(r).toMatchObject({ requiresConfirmation: true, preview: { total: 800, parts } })
  // Un vale que el negocio cuenta como efectivo también sale de la gaveta: lo dice el SERVIDOR, no el nombre del medio.
  expect(r.preview.detail.map((d: any) => [d.method, d.amount, d.saleDeCajonDeEfectivo])).toEqual([
    ['CASH', 300, true],
    ['BANK_TRANSFER', 500, false],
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

it('🔴 por el catálogo se devuelve el reparto que se VIO, no uno anterior que siga en los argumentos (hz:39ee10e9:D4, Codex r9 #1)', async () => {
  const scope = { staffId: 'dueño', activeOrg: 'org', scopes: ['mcp:read', 'mcp:write'] } as unknown as McpScope
  const server = new McpServer({ name: 'd4', version: '1' })
  configureToolCatalog(server, scope)
  registerPaymentTools(server, scope)
  const client = new Client({ name: 'd4', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(a), client.connect(b)])
  const llamar = async (args: Record<string, unknown>) =>
    JSON.parse(((await client.callTool({ name: 'refund_order_items', arguments: { ...base, ...args } })) as any).content[0].text)
  // Antes había visto el reparto con propina ($880) y ahora la quita: la vista previa dice $800.
  const conPropina = parts.map(p => ({ ...p, tipCents: 4000 }))
  for (const args of [{ includeTip: false, parts: conPropina }, {}]) {
    const vista = await llamar(args)
    expect(vista.message).toContain('$800.00')
    const { confirmationArguments, confirmationToken } = vista
    expect(await llamar({ ...confirmationArguments, confirm: true, confirmationToken })).toMatchObject({ ok: true })
    expect(mockRefund).toHaveBeenLastCalledWith(expect.objectContaining({ parts }))
  }
  await Promise.all([client.close(), server.close()])
})

it('🔴 devolver $120 con propina y después $100 sin ella son dos cambios; el mismo total otra vez, el mismo (hz:39ee10e9:D4, Codex r10 #4)', async () => {
  const pedido = { includeTip: true }
  const cambio = async (args: Record<string, unknown>, totalCents: number) => {
    mockPreview.mockResolvedValueOnce({
      totalCents,
      tipAvailableCents: 0,
      tipDefault: false,
      coveredCents: 0,
      terminalCards: [],
      parts: [{ paymentId: 'p1', saleCents: totalCents, tipCents: 0, method: 'CASH', label: null, refundToGiftCardBalance: false }],
    })
    const vista: Parameters<typeof conVista>[0] = {}
    expect(await conVista(vista, () => correr(args))).toMatchObject({ requiresConfirmation: true })
    return cambioPedido(vista, { ...base, ...args })
  }
  const primera = await cambio(pedido, 12000)
  expect(primera).toBeDefined()
  expect(await cambio(pedido, 10000)).not.toBe(primera)
  // Con otra llave, otro motivo o un reparto anterior en los argumentos sigue siendo el mismo.
  expect(await cambio({ ...pedido, parts, reason: 'other', idempotencyKey: 'llave-mcp-0002' }, 12000)).toBe(primera)
})

it('🔴 devolver $100 en efectivo y después $50 en efectivo y $50 por transferencia son dos devoluciones (hz:39ee10e9:D4, Codex r11 #5)', async () => {
  const cambio = async (partes: Array<[string, number]>, args = {}) => {
    mockPreview.mockResolvedValueOnce({
      totalCents: 10000,
      tipAvailableCents: 0,
      tipDefault: false,
      coveredCents: 0,
      terminalCards: [],
      parts: partes.map(([paymentId, saleCents]) => ({
        paymentId,
        saleCents,
        tipCents: 0,
        method: 'CASH',
        label: null,
        refundToGiftCardBalance: false,
      })),
    })
    const vista: Parameters<typeof conVista>[0] = {}
    expect(await conVista(vista, () => correr(args))).toMatchObject({ requiresConfirmation: true })
    return cambioPedido(vista, { ...base, ...args })
  }
  const primera = await cambio([['p1', 10000]])
  expect(await cambio([['p1', 10000]], { parts })).toBe(primera)
  expect(
    await cambio([
      ['p1', 5000],
      ['p2', 5000],
    ]),
  ).not.toBe(primera)
})

const tarjeta = (id: string, state: string, cents: number, fits: boolean) => ({
  paymentId: id,
  state,
  saleCents: cents,
  tipCents: 0,
  fits,
  covered: false,
  last4: '4242',
  ...(state === 'RETURNED' ? { refundPaymentId: `r-${id}` } : {}),
})
const faltaTerminal = (missingCents: number, terminalCards: object[]) => ({
  totalCents: 70000,
  coveredCents: 0,
  missingCents,
  terminalCards,
  tipAvailableCents: 0,
  tipDefault: false,
  parts: null,
  reason: 'NEEDS_TERMINAL',
})

it('🔴 lo que falta se pagó con tarjeta: dice cuánto y manda a abrir UNA sola, aunque quepan dos', async () => {
  mockPreview.mockResolvedValue(faltaTerminal(30000, [tarjeta('t1', 'OPEN', 40000, true), tarjeta('t2', 'OPEN', 40000, true)]))
  const r = await correr({})
  expect(r).toMatchObject({ ok: false, code: 'NEEDS_TERMINAL', useInstead: 'refund_card_on_terminal', openFirst: 't1', missing: 300 })
  expect(r.error).toContain('$300.00')
  expect(r.error).toContain('UNA')
})

it('🔴 si ninguna tarjeta cabe, no manda a la terminal: devolvería de más', async () => {
  mockPreview.mockResolvedValue(faltaTerminal(10000, []))
  const r = await correr({})
  expect(r).toMatchObject({ ok: false, code: 'NEEDS_TERMINAL', missing: 100 })
  expect(r.useInstead).toBeUndefined()
  expect(r.error).toContain('Quita productos')
})

it('🔴 con una tarjeta ya devuelta y otra por abrir, primero pregunta: abrir la segunda devolvería de más', async () => {
  mockPreview.mockResolvedValue(faltaTerminal(30000, [tarjeta('t1', 'RETURNED', 40000, true), tarjeta('t2', 'OPEN', 40000, true)]))
  const r = await correr({})
  expect(r).toMatchObject({ ok: false, code: 'NEEDS_TERMINAL' })
  expect(r.useInstead).toBeUndefined()
  expect(r.openFirst).toBeUndefined()
  expect(r.error).toMatch(/pregunta si fue por estos productos\. Si sí, .*r-t1.*no abras otra tarjeta.* Si no, abre UNA/)
})

it('🔴 lo ya devuelto que no cabe: con partes, «NO confirmes»; sin partes, que lo descuente', async () => {
  const vista = await mockPreview()
  mockPreview.mockResolvedValue({ ...vista, terminalCards: [tarjeta('t1', 'RETURNED', 80000, false)] })
  const r = await correr({})
  expect(r.requiresConfirmation).toBe(true)
  expect(r.instruction).toContain('Si sí, NO confirmes')
  expect(r.instruction).not.toContain('`covers`')
  expect(r.message).toContain('Si fue por estos productos, no confirmes: ese dinero ya se devolvió.')

  mockPreview.mockResolvedValue(faltaTerminal(80000, [tarjeta('t1', 'RETURNED', 50000, false)]))
  expect((await correr({})).error).toMatch(/descuéntalo.* Si no, quita productos/)
})

it('un `covers` que no se usó se dice con su razón, sin tapar lo que ya quedó registrado', async () => {
  const vista = await mockPreview()
  mockPreview.mockResolvedValue({ ...vista, terminalCards: [tarjeta('t1', 'RETURNED', 80000, false)] })
  expect(await correr({ covers: ['r-t1'] })).toMatchObject({
    ok: false,
    code: 'COVERS_DO_NOT_FIT',
    error: expect.stringContaining('descuéntalo'),
  })
  const ajeno = await correr({ covers: ['t1'] })
  expect(ajeno).toMatchObject({ ok: false, code: 'COVERS_UNKNOWN', error: expect.stringContaining('refundPaymentId') })
  expect(ajeno.error).not.toContain('ya quedó registrado')

  mockPreview.mockResolvedValue({ ...faltaTerminal(0, []), reason: 'ALL_RETURNED' })
  expect(await correr({ covers: ['r-t1'] })).toMatchObject({ code: 'ALL_RETURNED' })
  mockFindUnique.mockResolvedValue({ id: 'r1' })
  expect(await correr({ covers: ['r-t1'] })).toMatchObject({ alreadyRecorded: true })
})

it('un `covers` repetido cuenta una vez, en la vista previa y al confirmar', async () => {
  const vista = await mockPreview()
  mockPreview.mockResolvedValue({ ...vista, terminalCards: [{ ...tarjeta('t1', 'RETURNED', 50000, true), covered: true }] })
  await correr({ covers: ['r-t1', 'r-t1'] })
  expect(mockPreview).toHaveBeenLastCalledWith(expect.objectContaining({ covers: ['r-t1'] }))
  await correr({ confirm: true, parts, covers: ['r-t1', 'r-t1'] })
  expect(mockRefund).toHaveBeenCalledWith(expect.objectContaining({ covers: ['r-t1'] }))
})

it('🔴 si la terminal ya devolvió algo de la cuenta, lo enseña en pesos y pide preguntar; sólo entonces viaja en `covers`', async () => {
  const vista = await mockPreview()
  const devuelta = {
    paymentId: 'p2',
    state: 'RETURNED',
    saleCents: 50000,
    tipCents: 5000,
    fits: true,
    refundPaymentId: 'r2',
    last4: '4242',
  }
  mockPreview.mockResolvedValue({ ...vista, terminalCards: [{ ...devuelta, covered: false }] })
  const r = await correr({})
  expect(r.preview.terminalCards).toEqual([expect.objectContaining({ refundPaymentId: 'r2', amount: 550, covered: false })])
  expect(r.instruction).toMatch(/pregunta si fue por estos productos\. Si sí, .*r2 en `covers`/)
  // Lo que lee la persona no trae claves ni nombres de campos.
  expect(r.message).toContain('de una tarjeta de esta cuenta. Si fue por estos productos, no confirmes: dilo y se descuenta.')
  expect(r.message).not.toMatch(/covers|parts|confirm:true|r2/)

  mockPreview.mockResolvedValue({ ...vista, coveredCents: 50000, terminalCards: [{ ...devuelta, covered: true }] })
  const conSi = await correr({ covers: ['r2'] })
  expect(mockPreview).toHaveBeenLastCalledWith(expect.objectContaining({ covers: ['r2'] }))
  expect(conSi.preview.alreadyReturnedOnTerminal).toBe(500)
  expect(conSi.message).not.toContain('OJO')
  expect(conSi.instruction).toBeUndefined()

  await correr({ confirm: true, parts, covers: ['r2'] })
  expect(mockRefund).toHaveBeenCalledWith(expect.objectContaining({ covers: ['r2'], parts }))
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
