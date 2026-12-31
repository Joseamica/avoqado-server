/**
 * `close_purchase_order_remaining` (hz:5e629f81:D1): dos pasos. La vista previa dice qué se cierra y cómo queda el total; la
 * confirmación cierra EXACTAMENTE eso (renglones, versión y número de la vista previa, firmados), nunca vuelve a resolver «todos»
 * (Codex r1 #12).
 */
import { registerProcurementTools } from '../../../src/mcp/tools/procurement'
import type { McpScope } from '../../../src/mcp/scope'

const mockGetPurchaseOrder = jest.fn()
const mockCerrar = jest.fn()
const mockPlanGate = jest.fn()
const mockAudit = jest.fn()
const mockRequirePermission = jest.fn()

jest.mock('@/services/dashboard/supplier.service', () => ({}))
jest.mock('@/services/dashboard/purchaseOrder.service', () => ({
  getPurchaseOrders: jest.fn(),
  getPurchaseOrder: (...a: unknown[]) => mockGetPurchaseOrder(...(a as [])),
  cerrarLoQueFalta: (...a: unknown[]) => mockCerrar(...(a as [])),
}))
jest.mock('@/services/dashboard/autoReorderDispatch.service', () => ({ resendBlockMessages: {} }))
jest.mock('@/mcp/planGate', () => ({ planGateMessage: (...a: unknown[]) => mockPlanGate(...(a as [])) }))
jest.mock('@/mcp/audit', () => ({
  auditMcpWrite: (...a: unknown[]) => mockAudit(...(a as [])),
  mcpProvenance: async () => ({ source: 'customer-mcp' }),
}))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (v?: string) => {
      if (v && v !== 'cv1aaaaaaaaaaaaaaaaaaaaaaa') throw new Error('ScopeError: venue out of scope')
      return {}
    },
    requirePermission: (...a: unknown[]) => mockRequirePermission(...(a as [])),
  }),
}))

const VENUE = 'cv1aaaaaaaaaaaaaaaaaaaaaaa'
const PO = 'cpo1aaaaaaaaaaaaaaaaaaaaaa'
const HARINA = 'charinaaaaaaaaaaaaaaaaaaa'
const AZUCAR = 'cazucaraaaaaaaaaaaaaaaaaa'
const VERSION = '2026-12-14T18:00:00.000Z'

const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: [VENUE], perVenueAccess: new Map() } as McpScope
const call = (args: Record<string, unknown>) => handlers.get('close_purchase_order_remaining')!(args, {})
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text)

const orden = {
  id: PO,
  orderNumber: 'OC-7',
  updatedAt: new Date(VERSION),
  items: [
    { id: HARINA, quantityOrdered: 10, quantityReceived: 9, receiveStatus: 'RECEIVED' },
    { id: AZUCAR, quantityOrdered: 5, quantityReceived: 0, receiveStatus: 'PENDING' },
  ],
}
const vistaPrevia = {
  version: VERSION,
  itemIds: [AZUCAR, HARINA],
  renglones: [
    {
      id: HARINA,
      nombre: 'Harina',
      unidad: 'kg',
      tipo: 'pendiente',
      pedido: 10,
      recibido: 9,
      cerrado: 1,
      importeAntes: 340,
      importeDespues: 306,
    },
    {
      id: AZUCAR,
      nombre: 'Azúcar',
      unidad: 'kg',
      tipo: 'pendiente',
      pedido: 5,
      recibido: 0,
      cerrado: 5,
      importeAntes: 100,
      importeDespues: 0,
    },
  ],
  totalAntes: 510.4,
  totalDespues: 354.96,
}

beforeAll(() => {
  process.env.ACCESS_TOKEN_SECRET ||= 'secreto-de-prueba'
  registerProcurementTools({ tool: (...a: unknown[]) => handlers.set(a[0] as string, a[a.length - 1] as never) } as never, scope)
})
beforeEach(() => {
  jest.clearAllMocks()
  mockPlanGate.mockResolvedValue(null)
  mockGetPurchaseOrder.mockResolvedValue(orden)
  mockCerrar.mockImplementation(async (_v: string, _p: string, data: { dryRun?: boolean }) =>
    data.dryRun ? { vistaPrevia } : { id: PO, orderNumber: 'OC-7', status: 'RECEIVED', total: 354.96 },
  )
})

describe('close_purchase_order_remaining (hz:5e629f81:D1)', () => {
  it('sin confirm: vista previa de todos los pendientes, sin cerrar nada', async () => {
    const out = parse(await call({ venueId: VENUE, purchaseOrderId: PO }))

    expect(out).toMatchObject({ ok: false, requiresConfirmation: true, itemIds: [AZUCAR, HARINA], version: VERSION })
    expect(out.operationId).toEqual(expect.any(String))
    expect(out.previewToken).toEqual(expect.any(String))
    expect(out.preview).toContain('Total: $510.40 → $354.96')
    expect(mockCerrar).toHaveBeenCalledTimes(1)
    expect(mockCerrar.mock.calls[0][2]).toMatchObject({ dryRun: true, version: VERSION })
  })

  it('con confirm y lo de la vista previa: cierra eso mismo, sin dryRun, con el origen del MCP en la bitácora', async () => {
    const preview = parse(await call({ venueId: VENUE, purchaseOrderId: PO }))
    mockCerrar.mockClear()

    const out = parse(
      await call({
        venueId: VENUE,
        purchaseOrderId: PO,
        itemIds: preview.itemIds,
        version: preview.version,
        operationId: preview.operationId,
        previewToken: preview.previewToken,
        confirm: true,
      }),
    )

    expect(out).toMatchObject({ ok: true, status: 'RECEIVED', total: 354.96 })
    // La bitácora la escribe el servicio, con el origen del MCP; la herramienta no agrega otra fila (Codex r3 #6).
    expect(mockCerrar).toHaveBeenCalledWith(
      VENUE,
      PO,
      { itemIds: preview.itemIds, version: VERSION, operationId: preview.operationId },
      's1',
      { source: 'customer-mcp' },
    )
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it('con confirm pero otros renglones que los de la vista previa: no cierra', async () => {
    const preview = parse(await call({ venueId: VENUE, purchaseOrderId: PO }))
    mockCerrar.mockClear()

    const out = parse(
      await call({
        venueId: VENUE,
        purchaseOrderId: PO,
        itemIds: [HARINA],
        version: preview.version,
        operationId: preview.operationId,
        previewToken: preview.previewToken,
        confirm: true,
      }),
    )

    expect(out.ok).toBe(false)
    expect(mockCerrar).not.toHaveBeenCalled()
  })

  it('pide inventory:update, y respeta el candado de plan', async () => {
    mockPlanGate.mockResolvedValueOnce('El control de inventario requiere PREMIUM')
    const out = parse(await call({ venueId: VENUE, purchaseOrderId: PO }))
    expect(out.planRequired).toBe(true)
    expect(mockRequirePermission).toHaveBeenCalledWith('inventory:update', VENUE)
    expect(mockRequirePermission).not.toHaveBeenCalledWith('mcp:write', VENUE) // es de la conexión, ningún puesto lo trae (hz:20bf198f:D13)
    expect(mockCerrar).not.toHaveBeenCalled()
  })
})
