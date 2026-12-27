/**
 * hz:39ee10e9:D7 · Lo que una herramienta exige al confirmar tiene que viajar en `confirmationArguments`. `rappi_disconnect` exige el
 * `conexionId` de su vista previa y `refund_order_items` sus `parts`; el catálogo no los copiaba y, con la confirmación tal cual, volvían a
 * pedir la vista previa, sin fin. Se prueba por el catálogo real, porque llamando directo a la herramienta no se ve.
 */
import { registerDeliveryChannelTools } from '../../../src/mcp/tools/deliveryChannels'
import { registerPaymentTools } from '../../../src/mcp/tools/payments'
import type { McpScope } from '../../../src/mcp/scope'
import { conectarPorElCatalogo } from '../../__helpers__/mcp-por-el-catalogo'

const mockDesconectar = jest.fn()
const mockLink = jest.fn()
const mockPreview = jest.fn()
const mockRefund = jest.fn()

jest.mock('@/services/access/basePlan.service', () => ({ venueHasFeatureAccess: async () => true }))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({ venueFilter: (v: string) => ({ venueId: { in: [v] } }), requirePermission: () => undefined }),
}))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: jest.fn() }))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    deliveryChannelLink: { findFirst: (...a: unknown[]) => mockLink(...a) },
    payment: {
      findFirst: async () => ({ id: 'p1', orderId: 'o1', method: 'CASH', cashMachineRef: null }),
      findUnique: async () => null,
      findMany: async () => [{ id: 'r9' }],
    },
    orderItem: { findMany: async () => [{ id: 'i1', productName: 'Vela', weightQuantity: null, weightUnit: null }] },
    exchangeCreditLink: { findFirst: async () => null },
    venueSettings: { findUnique: async () => null },
  },
}))
jest.mock('@/services/dashboard/reembolsoEnVariosCobros.service', () => ({
  previewRefund: (...a: unknown[]) => mockPreview(...a),
  refundPayment: (...a: unknown[]) => mockRefund(...a),
}))
jest.mock('@/services/delivery-channels/providers/rappi/rappi.desconectar', () => ({
  conexionIdDe: (l: { externalLocationId: string }) => `i1:${l.externalLocationId}`,
  contarPedidosEnCurso: async () => new Map([['l1', 0]]),
  desconectarTiendaRappi: (...a: unknown[]) => mockDesconectar(...a),
}))

const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope
const LINK = { id: 'l1', provider: 'RAPPI', status: 'ACTIVE', externalLocationId: '900', externalAccountId: 'Tacos QA', config: {} }

describe('rappi_disconnect por el catálogo real', () => {
  let c: Awaited<ReturnType<typeof conectarPorElCatalogo>>
  beforeEach(async () => {
    jest.clearAllMocks()
    mockLink.mockResolvedValue(LINK)
    mockDesconectar.mockResolvedValue({ link: { ...LINK, status: 'DISABLED' }, yaEstaba: false, forzada: false })
    c = await conectarPorElCatalogo(s => registerDeliveryChannelTools(s, scope), scope)
  })
  afterEach(() => c.close())

  it.each([
    ['normal', {}, undefined],
    ['forzada', { forzar: true }, true],
  ])('🔴 %s: confirmar tal cual lo que devolvió la vista previa desconecta la tienda', async (_n, extra, forzar) => {
    const vista = await c.call('rappi_disconnect', { venueId: 'v1', linkId: 'l1', ...extra })
    expect(vista.confirmationArguments).toEqual({ venueId: 'v1', linkId: 'l1', conexionId: 'i1:900', ...extra })
    expect(mockDesconectar).not.toHaveBeenCalled()

    const r = await c.call('rappi_disconnect', {
      ...vista.confirmationArguments,
      confirm: true,
      confirmationToken: vista.confirmationToken,
    })

    expect(r).toMatchObject({ ok: true, estado: 'DISABLED' })
    expect(mockDesconectar).toHaveBeenCalledTimes(1)
    expect(mockDesconectar).toHaveBeenCalledWith(expect.objectContaining({ conexionId: 'i1:900', forzar }))
  })

  it('con el conexionId de otra conexión la firma ya no vale y no se desconecta nada', async () => {
    const vista = await c.call('rappi_disconnect', { venueId: 'v1', linkId: 'l1' })
    const r = await c.call('rappi_disconnect', {
      ...vista.confirmationArguments,
      conexionId: 'i1:901',
      confirm: true,
      confirmationToken: vista.confirmationToken,
    })
    expect(r).toMatchObject({ ok: false, needsInput: true })
    expect(mockDesconectar).not.toHaveBeenCalled()
  })
})

describe('refund_order_items por el catálogo real', () => {
  const pedido = {
    venueId: 'v1',
    paymentId: 'p1',
    idempotencyKey: 'llave-mcp-0001',
    items: [{ orderItemId: 'i1', quantity: 1 }],
    reason: 'returned_goods',
  }
  const TERMINAL = { refundPaymentId: 'r9', state: 'RETURNED', covered: true, fits: true, saleCents: 10000, tipCents: 0 }
  let c: Awaited<ReturnType<typeof conectarPorElCatalogo>>
  beforeEach(async () => {
    jest.clearAllMocks()
    mockRefund.mockResolvedValue({ refundId: 'r1', originalPaymentId: 'p1', amount: 800, status: 'COMPLETED', refunds: [] })
    c = await conectarPorElCatalogo(s => registerPaymentTools(s, scope), scope)
  })
  afterEach(() => c.close())

  it.each([
    ['sin propina', {}, 0, []],
    ['con propina', { includeTip: true }, 1500, []],
    ['con lo ya devuelto en la terminal', { covers: ['r9'] }, 0, [TERMINAL]],
  ])('🔴 %s: confirmar tal cual devuelve exactamente las partes que se vieron, una vez', async (_n, extra, tipCents, terminalCards) => {
    const parts = [
      { paymentId: 'p1', saleCents: 30000, tipCents },
      { paymentId: 'p2', saleCents: 50000, tipCents: 0 },
    ]
    mockPreview.mockResolvedValue({
      totalCents: 80000 + tipCents,
      tipAvailableCents: tipCents,
      coveredCents: terminalCards.length ? 10000 : 0,
      terminalCards,
      parts: parts.map(p => ({ ...p, method: 'CASH', label: null, refundToGiftCardBalance: false })),
    })
    const vista = await c.call('refund_order_items', { ...pedido, ...extra })
    expect(vista.requiresConfirmation).toBe(true)
    expect(vista.preview.parts).toEqual(parts)
    expect(vista.confirmationArguments).toEqual({
      ...pedido,
      ...extra,
      parts,
      devolucionesVistas: ['r9'],
    })
    expect(mockRefund).not.toHaveBeenCalled()

    const r = await c.call('refund_order_items', {
      ...vista.confirmationArguments,
      confirm: true,
      confirmationToken: vista.confirmationToken,
    })

    expect(r.ok).toBe(true)
    expect(mockRefund).toHaveBeenCalledTimes(1)
    expect(mockRefund).toHaveBeenCalledWith(
      expect.objectContaining({
        parts,
        covers: (extra as { covers?: string[] }).covers,
        idempotencyKey: pedido.idempotencyKey,
      }),
    )
  })

  it('con partes distintas de las que se vieron no devuelve nada', async () => {
    mockPreview.mockResolvedValue({
      totalCents: 30000,
      tipAvailableCents: 0,
      coveredCents: 0,
      terminalCards: [],
      parts: [{ paymentId: 'p1', saleCents: 30000, tipCents: 0, method: 'CASH', label: null, refundToGiftCardBalance: false }],
    })
    const vista = await c.call('refund_order_items', pedido)
    const r = await c.call('refund_order_items', {
      ...vista.confirmationArguments,
      parts: [{ paymentId: 'p1', saleCents: 90000, tipCents: 0 }],
      confirm: true,
      confirmationToken: vista.confirmationToken,
    })
    expect(r).toMatchObject({ ok: false, needsInput: true })
    expect(mockRefund).not.toHaveBeenCalled()
  })
})
