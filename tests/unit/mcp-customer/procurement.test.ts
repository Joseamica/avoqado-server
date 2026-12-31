/**
 * Procurement read tools (coverage-gap sweep, 2026-06-29): suppliers + purchase orders
 * shipped on the dashboard (inventory.routes) but had no MCP coverage.
 *
 *   - list_suppliers        — proveedores (contact, rating, lead time, min order)
 *   - list_purchase_orders  — órdenes de compra (status, supplier, total, item count)
 *   - purchase_order_detail — line items of one order (qty ordered vs received, prices)
 *
 * All reads, venue-scoped, PREMIUM-gated (INVENTORY_TRACKING) — same gate as every other
 * inventory read tool (low_stock / stock_value / kardex). Money in PESOS, 1:1.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { configureToolCatalog } from '../../../src/mcp/catalog'
import { issueConfirmation } from '../../../src/mcp/confirmation'
import { registerProcurementTools } from '../../../src/mcp/tools/procurement'
import type { McpScope } from '../../../src/mcp/scope'
import { prismaMock } from '../../__helpers__/setup'
import { ConflictError } from '../../../src/errors/AppError'

const mockGetSuppliers = jest.fn()
const mockGetPurchaseOrders = jest.fn()
const mockGetPurchaseOrder = jest.fn()
const mockPlanGate = jest.fn()

jest.mock('@/services/dashboard/supplier.service', () => ({
  getSuppliersPage: async (...a: unknown[]) => {
    const rows = await mockGetSuppliers(...(a as []))
    return { rows, total: rows.length }
  },
}))
const mockDatosDelCorreo = jest.fn()
jest.mock('@/services/dashboard/purchaseOrder.service', () => ({
  getPurchaseOrders: (...a: unknown[]) => mockGetPurchaseOrders(...(a as [])),
  getPurchaseOrder: (...a: unknown[]) => mockGetPurchaseOrder(...(a as [])),
  incluirParaElCorreo: { supplier: true, items: true },
  datosDelCorreoDeLaOrden: (...a: unknown[]) => mockDatosDelCorreo(...a),
}))
const mockCorreoDeLaOrden = jest.fn()
const mockMandarCorreo = jest.fn()
const mockYaEmpezo = jest.fn()
jest.mock('@/services/dashboard/correoDeLaOrden.service', () => ({
  correoDeLaOrden: (...a: unknown[]) => mockCorreoDeLaOrden(...a),
  mandarCorreoDeLaOrden: (...a: unknown[]) => mockMandarCorreo(...a),
}))
jest.mock('@/services/dashboard/envioDelCorreoDeLaOrden', () => ({
  envioDeEstaConfirmacion: (_db: unknown, c: unknown) => mockYaEmpezo(c),
}))
const mockEmailReview = jest.fn()
const mockResend = jest.fn()
jest.mock('@/services/dashboard/autoReorderDispatch.service', () => ({
  getPurchaseOrderWithReview: (...args: unknown[]) => mockEmailReview(...args),
  resendBlockMessages: { ORDER_NOT_SENT: 'La orden debe seguir Enviada.', NO_SUMMARY: 'Falta el resumen.' },
  resendAutoReorderEmail: (...args: unknown[]) => mockResend(...args),
}))
jest.mock('@/mcp/planGate', () => ({ planGateMessage: (...a: unknown[]) => mockPlanGate(...(a as [])) }))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    tienePermiso: () => true,
    venueFilter: (v?: string) => {
      if (v && !['v1', 'v2', mockVenueCuid].includes(v)) throw new Error('ScopeError: venue out of scope')
      return { venueId: { in: ['v1'] } }
    },
    requirePermission: (...a: unknown[]) => mockRequirePermission(...a),
  }),
}))
const mockRequirePermission = jest.fn()
// El catálogo real valida el esquema: ahí los ids son cuid.
const mockVenueCuid = 'cvenue0000000000000000001'
const PO_CUID = 'cpurchase000000000000001'
const mockCostos = jest.fn()
jest.mock('@/services/shared/costoSugeridoDeCompra', () => ({
  MAX_ARTICULOS_POR_CONSULTA: 100,
  costosSugeridosDeCompra: (...a: unknown[]) => mockCostos(...a),
}))

const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope
const call = (n: string, args: Record<string, unknown>) => handlers.get(n)!(args, {})
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text)

beforeAll(() => {
  registerProcurementTools({ tool: (...a: unknown[]) => handlers.set(a[0] as string, a[a.length - 1] as never) } as never, scope)
})
beforeEach(() => {
  jest.clearAllMocks()
  mockPlanGate.mockResolvedValue(null) // entitled (PREMIUM) by default
})

describe('list_suppliers (read, PREMIUM-gated)', () => {
  it('rejects an out-of-scope venue', async () => {
    await expect(call('list_suppliers', { venueId: 'foreign' })).rejects.toThrow('out of scope')
  })

  it('fires the PREMIUM gate when the venue lacks INVENTORY_TRACKING', async () => {
    mockPlanGate.mockResolvedValueOnce('El control de inventario requiere PREMIUM')
    const out = parse(await call('list_suppliers', { venueId: 'v1' }))
    expect(out.planRequired).toBe(true)
    expect(mockGetSuppliers).not.toHaveBeenCalled()
  })

  it('defaults to active suppliers and maps Decimal fields to numbers', async () => {
    mockGetSuppliers.mockResolvedValueOnce([
      {
        id: 'sup1',
        name: 'Bimbo',
        contactName: 'Juan',
        email: 'j@b.com',
        phone: '55',
        rating: 4.5,
        leadTimeDays: 2,
        minimumOrder: 500,
        active: true,
      },
    ])
    const out = parse(await call('list_suppliers', { venueId: 'v1' }))
    expect(mockGetSuppliers).toHaveBeenCalledWith('v1', { active: true }, { limit: 50, offset: 0 })
    expect(out.suppliers[0]).toMatchObject({ id: 'sup1', name: 'Bimbo', rating: 4.5, leadTimeDays: 2, minimumOrder: 500, active: true })
  })

  it('includeInactive drops the active filter; search is forwarded', async () => {
    mockGetSuppliers.mockResolvedValueOnce([])
    await call('list_suppliers', { venueId: 'v1', includeInactive: true, search: 'bim' })
    expect(mockGetSuppliers).toHaveBeenCalledWith('v1', { search: 'bim' }, { limit: 50, offset: 0 })
  })
})

describe('list_purchase_orders (read, PREMIUM-gated)', () => {
  it('maps orders (total as number, item count, autoGenerated) and forwards status', async () => {
    mockGetPurchaseOrders.mockResolvedValueOnce([
      {
        id: 'po1',
        orderNumber: 'OC-001',
        supplier: { name: 'Bimbo' },
        status: 'PENDING_APPROVAL',
        orderDate: new Date('2026-06-20T10:00:00Z'),
        expectedDeliveryDate: new Date('2026-06-25T10:00:00Z'),
        receivedDate: null,
        total: 1160,
        items: [{}, {}],
        autoGenerated: true,
      },
    ])
    const out = parse(await call('list_purchase_orders', { venueId: 'v1', status: 'pending_approval' }))
    expect(mockGetPurchaseOrders).toHaveBeenCalledWith('v1', { status: ['PENDING_APPROVAL'] })
    expect(out.purchaseOrders[0]).toMatchObject({
      orderNumber: 'OC-001',
      supplier: 'Bimbo',
      status: 'PENDING_APPROVAL',
      total: 1160,
      itemCount: 2,
      autoGenerated: true,
    })
  })

  it('omits the status filter when not given', async () => {
    mockGetPurchaseOrders.mockResolvedValueOnce([])
    await call('list_purchase_orders', { venueId: 'v1' })
    expect(mockGetPurchaseOrders).toHaveBeenCalledWith('v1', {})
  })
})

describe('purchase_order_detail (read, PREMIUM-gated)', () => {
  it('returns the line items with qty ordered vs received and prices', async () => {
    mockGetPurchaseOrder.mockResolvedValueOnce({
      id: 'po1',
      orderNumber: 'OC-001',
      status: 'PARTIAL',
      supplier: { name: 'Bimbo', contactName: 'Juan', email: 'j@b.com', phone: '55' },
      orderDate: new Date('2026-06-20T10:00:00Z'),
      expectedDeliveryDate: null,
      receivedDate: null,
      subtotal: 1000,
      taxAmount: 160,
      total: 1160,
      autoGenerated: false,
      approvedAt: null,
      rejectionReason: null,
      notes: 'urgente',
      items: [
        {
          rawMaterial: { name: 'Harina', sku: 'HAR-1', unit: 'KG' },
          unit: 'KG',
          quantityOrdered: 50,
          quantityReceived: 20,
          receiveStatus: 'PARTIAL',
          unitPrice: 20,
          total: 1000,
        },
      ],
    })
    const out = parse(await call('purchase_order_detail', { venueId: 'v1', purchaseOrderId: 'po1' }))
    expect(out.found).toBe(true)
    expect(out.purchaseOrder).toMatchObject({ orderNumber: 'OC-001', subtotal: 1000, taxAmount: 160, total: 1160, notes: 'urgente' })
    expect(out.purchaseOrder.supplier).toMatchObject({ name: 'Bimbo', phone: '55' })
    expect(out.purchaseOrder.items[0]).toEqual({
      material: 'Harina',
      sku: 'HAR-1',
      // Insumo de cocina vs mercancía para revender: sin esto el agente no puede
      // distinguir "compré harina" de "compré refrescos".
      tipo: 'INSUMO',
      unit: 'KG',
      // sin presentación: null, y el renglón se lee igual que siempre
      purchaseUnit: null,
      baseUnitsPerPurchaseUnit: null,
      // no se recibió pesando en cajas
      weighedAt: null,
      quantityOrdered: 50,
      quantityReceived: 20,
      // nunca se cerró con «Cerrar lo que falta» (hz:5e629f81:D1)
      quantityOrderedOriginal: null,
      quantityClosed: 0,
      receiveStatus: 'PARTIAL',
      unitPrice: 20,
      total: 1000,
    })
  })

  it('nombra la MERCANCÍA DE REVENTA en vez de devolver un renglón anónimo', async () => {
    // Un renglón de tienda de conveniencia apunta a `product`, no a `rawMaterial`.
    // Leyendo sólo `rawMaterial`, el operador recibía un renglón con precio pero sin
    // nombre ni sku: la orden parecía vacía cuando no lo estaba.
    mockGetPurchaseOrder.mockResolvedValueOnce({
      id: 'po3',
      orderNumber: 'OC-TIENDA-001',
      status: 'CONFIRMED',
      supplier: { name: 'Coca-Cola', contactName: null, email: null, phone: null },
      orderDate: new Date('2026-08-05T10:00:00Z'),
      expectedDeliveryDate: null,
      receivedDate: null,
      subtotal: 250,
      taxAmount: 40,
      total: 290,
      autoGenerated: false,
      approvedAt: null,
      rejectionReason: null,
      notes: null,
      items: [
        {
          rawMaterial: null,
          product: { name: 'Refresco 600ml', sku: 'REF-600', unit: 'PIECE' },
          unit: 'PIECE',
          quantityOrdered: 20,
          quantityReceived: 0,
          receiveStatus: 'PENDING',
          unitPrice: 12.5,
          total: 250,
        },
      ],
    })
    const out = parse(await call('purchase_order_detail', { venueId: 'v1', purchaseOrderId: 'po3' }))
    expect(out.purchaseOrder.items[0]).toMatchObject({
      material: 'Refresco 600ml',
      sku: 'REF-600',
      tipo: 'MERCANCIA_DE_REVENTA',
      quantityOrdered: 20,
      unitPrice: 12.5, // pesos, 1:1
    })
  })

  it('expone la unidad de compra cuando se compró en presentación ("50 cajas")', async () => {
    // Sin estos campos el agente reporta "50" sin saber 50 de QUÉ, y el precio
    // de $360 parece ser por pieza cuando es por caja de 360.
    mockGetPurchaseOrder.mockResolvedValueOnce({
      id: 'po2',
      orderNumber: 'OC-002',
      status: 'RECEIVED',
      supplier: { name: 'Huevos SA', contactName: null, email: null, phone: null },
      orderDate: new Date('2026-07-27T10:00:00Z'),
      expectedDeliveryDate: null,
      receivedDate: null,
      subtotal: 18000,
      taxAmount: 2880,
      total: 20880,
      autoGenerated: false,
      approvedAt: null,
      rejectionReason: null,
      notes: null,
      items: [
        {
          rawMaterial: { name: 'Huevo', sku: 'HUE-1', unit: 'PIECE' },
          unit: 'PIECE',
          presentationName: 'caja',
          presentationFactor: 360,
          quantityOrdered: 50,
          quantityReceived: 50,
          receiveStatus: 'RECEIVED',
          unitPrice: 360,
          total: 18000,
        },
      ],
    })
    const out = parse(await call('purchase_order_detail', { venueId: 'v1', purchaseOrderId: 'po2' }))
    expect(out.purchaseOrder.items[0]).toMatchObject({
      material: 'Huevo',
      purchaseUnit: 'caja',
      baseUnitsPerPurchaseUnit: 360,
      quantityOrdered: 50, // 50 CAJAS = 18 000 piezas en inventario
      unitPrice: 360, // por CAJA, no por pieza
    })
  })

  it('returns found:false when the order is not in this venue', async () => {
    mockGetPurchaseOrder.mockResolvedValueOnce(null)
    const out = parse(await call('purchase_order_detail', { venueId: 'v1', purchaseOrderId: 'nope' }))
    expect(out.found).toBe(false)
    expect(mockGetPurchaseOrder).toHaveBeenCalledWith('v1', 'nope')
  })

  it('fires the PREMIUM gate before reading', async () => {
    mockPlanGate.mockResolvedValueOnce('El control de inventario requiere PREMIUM')
    const out = parse(await call('purchase_order_detail', { venueId: 'v1', purchaseOrderId: 'po1' }))
    expect(out.planRequired).toBe(true)
    expect(mockGetPurchaseOrder).not.toHaveBeenCalled()
  })
})

it.each(['SENDING', 'SENT', 'FAILED'])('previews and confirms a deliberate resend from %s', async state => {
  const args = { venueId: 'v1', purchaseOrderId: 'po1' }
  mockEmailReview.mockResolvedValue({
    orderNumber: 'OC-123',
    autoReorderResend: { blockedReason: null, supplierName: 'Proveedor', supplierEmail: 'pedidos@proveedor.mx' },
    autoReorderReview: { state },
  })
  const preview = parse(await call('resend_purchase_order_email', { ...args, confirm: true }))
  expect(preview).toMatchObject({
    requiresConfirmation: true,
    confirmationKey: expect.any(String),
    supplierEmail: 'pedidos@proveedor.mx',
    preview: 'OC-123 · ¿Reenviar el pedido a Proveedor, al correo pedidos@proveedor.mx? Si ya lo recibió, le llegará otra vez.',
  })
  expect(mockResend).not.toHaveBeenCalled()
  prismaMock.purchaseOrder.findFirst.mockResolvedValue({ supplier: { email: ' pedidos@proveedor.mx ' } })
  mockResend.mockResolvedValueOnce({ state: 'FAILED', uncertain: true }).mockResolvedValueOnce({ state: 'SENT' })
  const confirmation = { ...args, confirm: true, confirmationKey: preview.confirmationKey, previewToken: preview.previewToken }
  expect(parse(await call('resend_purchase_order_email', confirmation))).toMatchObject({
    ok: false,
    emailState: 'FAILED',
    uncertain: true,
  })
  expect(parse(await call('resend_purchase_order_email', confirmation))).toMatchObject({ ok: true, emailState: 'SENT' })
  expect(mockResend).toHaveBeenCalledTimes(2)
  expect(mockResend).toHaveBeenCalledWith('v1', 'po1', 's1', preview.confirmationKey, { source: 'customer-mcp' }, preview.supplierEmail)
})

it('hz:3d4be3d8:D2: si el correo del proveedor cambió después de la vista previa, no se manda a la dirección nueva', async () => {
  const args = { venueId: 'v1', purchaseOrderId: 'po1' }
  mockEmailReview.mockResolvedValue({
    orderNumber: 'OC-1',
    autoReorderResend: { blockedReason: null, supplierName: 'P', supplierEmail: 'viejo@proveedor.mx' },
  })
  const { confirmationKey, previewToken } = parse(await call('resend_purchase_order_email', args))
  prismaMock.purchaseOrder.findFirst.mockResolvedValue({ supplier: { email: 'nuevo@proveedor.mx' } })
  expect(parse(await call('resend_purchase_order_email', { ...args, confirm: true, confirmationKey, previewToken })).ok).toBe(false)
  expect(mockResend).not.toHaveBeenCalled()
})

it('hz:3d4be3d8:D2: una vista previa que no dijo el correo no manda nada: pide otra', async () => {
  const args = { venueId: 'v1', purchaseOrderId: 'po1' }
  const confirmationKey = 'd1f0c0de-0000-4000-8000-000000000001'
  const previewToken = issueConfirmation(scope, 'resend_purchase_order_email', { ...args, confirmationKey })
  prismaMock.purchaseOrder.findFirst.mockResolvedValue({ supplier: { email: 'pedidos@proveedor.mx' } })
  expect(parse(await call('resend_purchase_order_email', { ...args, confirm: true, confirmationKey, previewToken })).ok).toBe(false)
  expect(mockResend).not.toHaveBeenCalled()
})

it('shows why a cancelled order cannot be resent', async () => {
  mockEmailReview.mockResolvedValueOnce({ autoReorderResend: { blockedReason: 'ORDER_NOT_SENT' } })
  expect(parse(await call('resend_purchase_order_email', { venueId: 'v1', purchaseOrderId: 'po1' }))).toEqual({
    ok: false,
    error: 'La orden debe seguir Enviada.',
  })
  expect(mockResend).not.toHaveBeenCalled()
})

it.each([
  { venueId: 'v1', purchaseOrderId: 'po2' },
  { venueId: 'v2', purchaseOrderId: 'po1' },
])('r31-3: refuses to execute a confirmation for another destination %j', async other => {
  mockEmailReview.mockResolvedValue({
    orderNumber: 'OC-A',
    autoReorderResend: { blockedReason: null, supplierName: 'Proveedor', supplierEmail: 'pedidos@proveedor.mx' },
  })
  const preview = parse(await call('resend_purchase_order_email', { venueId: 'v1', purchaseOrderId: 'po1' }))
  const result = parse(
    await call('resend_purchase_order_email', {
      ...other,
      confirm: true,
      confirmationKey: preview.confirmationKey,
      previewToken: preview.previewToken,
    }),
  )
  expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/confirmación.*folio.*sucursal/i) })
  expect(mockResend).not.toHaveBeenCalled()
})

describe('costo_sugerido_de_compra (hz:99a60f18:D1)', () => {
  it('P1 devuelve los costos en pesos con el proveedor y los ids pedidos', async () => {
    mockCostos.mockResolvedValueOnce([{ id: 'rm1', costo: 17.25, fuente: 'PROVEEDOR', ivaCompra: 'EXENTO', comprable: true, motivo: null }])
    const out = parse(await call('costo_sugerido_de_compra', { venueId: 'v1', ids: ['rm1'], supplierId: 'sup1' }))
    expect(out).toMatchObject({ ok: true, supplierId: 'sup1', articulos: [{ id: 'rm1', costo: 17.25, fuente: 'PROVEEDOR' }] })
    expect(mockCostos).toHaveBeenCalledWith(expect.anything(), 'v1', 'sup1', ['rm1'])
    expect(mockRequirePermission).toHaveBeenCalledWith('inventory:read', 'v1')
  })
  it('P1 rechaza una sucursal fuera de alcance', async () => {
    await expect(call('costo_sugerido_de_compra', { venueId: 'foreign', ids: ['rm1'] })).rejects.toThrow('out of scope')
    expect(mockCostos).not.toHaveBeenCalled()
  })
  it('P1 sin el permiso de inventario no consulta nada', async () => {
    mockRequirePermission.mockImplementationOnce(() => {
      throw new Error('Sin permiso: inventory:read')
    })
    await expect(call('costo_sugerido_de_compra', { venueId: 'v1', ids: ['rm1'] })).rejects.toThrow('inventory:read')
    expect(mockCostos).not.toHaveBeenCalled()
  })
  it('P2 sin el plan de inventario no consulta nada', async () => {
    mockPlanGate.mockResolvedValueOnce('El control de inventario requiere PREMIUM')
    const out = parse(await call('costo_sugerido_de_compra', { venueId: 'v1', ids: ['rm1'] }))
    expect(out.planRequired).toBe(true)
    expect(mockCostos).not.toHaveBeenCalled()
  })
})

describe('send_purchase_order_email (hz:99a60f18:D1, founder «A»: el correo es un paso aparte y confirmado)', () => {
  const VERSION = '2026-12-09T20:00:00.000Z'
  const orden = {
    id: 'po1',
    venueId: 'v1',
    autoGenerated: false,
    status: 'SENT',
    orderNumber: 'OC-7',
    updatedAt: new Date(VERSION),
    supplier: { name: 'Harinas del Centro', email: 'compras@harinas.mx', active: true },
  }
  const puede = { correo: 'compras@harinas.mx', puedeMandar: true, motivo: null, revision: 3, ultimo: null, pudoLlegar: null }
  // Lo mismo que lleva el correo (`datosDelCorreoDeLaOrden`): la vista previa lo enseña para que se confirme lo que se va a mandar.
  const pedido = {
    items: [
      { name: 'Harina de trigo', quantity: 5, unit: 'kg', unitPrice: '30.00', total: '150.00' },
      { name: 'Refresco 600 ml', quantity: 24, unit: 'ud', unitPrice: '18.50', total: '444.00' },
    ],
    subtotal: '594.00',
    taxAmount: '95.04',
    total: '689.04',
  }
  beforeEach(() => mockDatosDelCorreo.mockReturnValue(pedido))
  const PREGUNTA =
    'OC-7 · ¿Mandar el pedido a Harinas del Centro por correo (compras@harinas.mx)? Lleva: 5 kg · Harina de trigo a $30.00 = $150.00; ' +
    '24 ud · Refresco 600 ml a $18.50 = $444.00. Total $689.04 (IVA $95.04).'

  it('la vista previa dice a dónde va, ata la versión de la orden y no manda nada', async () => {
    prismaMock.purchaseOrder.findFirst.mockResolvedValueOnce(orden as never)
    mockCorreoDeLaOrden.mockResolvedValueOnce(puede)

    const preview = parse(await call('send_purchase_order_email', { venueId: 'v1', purchaseOrderId: 'po1' }))

    expect(preview).toMatchObject({
      ok: false,
      requiresConfirmation: true,
      orderVersion: VERSION,
      supplierEmail: puede.correo,
      emailRevision: 3,
      preview: PREGUNTA,
    })
    expect(prismaMock.purchaseOrder.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'po1', venueId: 'v1' } }))
    // Codex r15 #1: lo enseñado y la versión firmada salen de la MISMA lectura de la orden.
    expect(prismaMock.purchaseOrder.findFirst).toHaveBeenCalledTimes(1)
    expect(mockDatosDelCorreo).toHaveBeenCalledWith(orden, null)
    expect(mockRequirePermission).toHaveBeenCalledWith('inventory:update', 'v1')
    expect(mockRequirePermission).not.toHaveBeenCalledWith('mcp:write', 'v1') // es de la conexión, ningún puesto lo trae (hz:20bf198f:D13)
    expect(mockMandarCorreo).not.toHaveBeenCalled()
  })

  it('founder 10-dic «B», como Square: la vista previa no avisa de un correo anterior; lo trae como dato, igual que la ficha', async () => {
    const salio = { estado: 'ENVIADO', correo: puede.correo, fecha: VERSION }
    const enDuda = { estado: 'EN_DUDA', correo: puede.correo, fecha: VERSION }
    const noSalio = { estado: 'NO_SALIO', correo: puede.correo, fecha: '2026-12-09T21:00:00.000Z' }
    for (const [ultimo, llego] of [
      [salio, salio],
      [enDuda, enDuda],
      [noSalio, salio],
      [noSalio, enDuda],
    ]) {
      prismaMock.purchaseOrder.findFirst.mockResolvedValueOnce(orden as never)
      mockCorreoDeLaOrden.mockResolvedValueOnce({ ...puede, ultimo, pudoLlegar: llego })

      const preview = parse(await call('send_purchase_order_email', { venueId: 'v1', purchaseOrderId: 'po1' }))

      expect(preview.preview).toBe(PREGUNTA)
      expect(preview).toMatchObject({ ultimoCorreo: ultimo, pudoLlegar: llego })
    }
  })

  it('confirmar manda lo que se vio en la vista previa (versión, dirección y revisión del correo); repetir es lo mismo', async () => {
    prismaMock.purchaseOrder.findFirst.mockResolvedValueOnce(orden as never)
    mockCorreoDeLaOrden.mockResolvedValueOnce(puede)
    const preview = parse(await call('send_purchase_order_email', { venueId: 'v1', purchaseOrderId: 'po1' }))
    const confirmacion = {
      venueId: 'v1',
      purchaseOrderId: 'po1',
      confirm: true,
      previewToken: preview.previewToken,
      orderVersion: preview.orderVersion,
      supplierEmail: preview.supplierEmail,
      emailRevision: preview.emailRevision,
    }
    expect(preview.supplierEmail).toBe('compras@harinas.mx')
    mockMandarCorreo
      .mockResolvedValueOnce({ estado: 'EN_DUDA', correo: puede.correo, mensaje: 'No sabemos si el correo salió.' })
      .mockResolvedValueOnce({ estado: 'ENVIADO', correo: puede.correo })

    expect(parse(await call('send_purchase_order_email', confirmacion))).toMatchObject({ ok: false, estado: 'EN_DUDA' })
    expect(parse(await call('send_purchase_order_email', confirmacion))).toMatchObject({ ok: true, estado: 'ENVIADO' })
    expect(mockMandarCorreo).toHaveBeenCalledTimes(2)
    expect(mockMandarCorreo).toHaveBeenCalledWith({
      venueId: 'v1',
      purchaseOrderId: 'po1',
      staffId: 's1',
      vista: VERSION,
      correo: 'compras@harinas.mx',
      revision: 3,
      provenance: { source: 'customer-mcp' },
    })
  })

  it.each([
    { purchaseOrderId: 'po2' },
    { venueId: 'v2' },
    { orderVersion: '2026-12-09T21:00:00.000Z' },
    { supplierEmail: 'ventas@otro.mx' },
    { supplierEmail: undefined },
    { emailRevision: 4 },
    { emailRevision: undefined },
  ])('no ejecuta una confirmación con otro destino, versión o revisión %j', async otro => {
    prismaMock.purchaseOrder.findFirst.mockResolvedValueOnce(orden as never)
    mockCorreoDeLaOrden.mockResolvedValueOnce(puede)
    const preview = parse(await call('send_purchase_order_email', { venueId: 'v1', purchaseOrderId: 'po1' }))

    const result = parse(
      await call('send_purchase_order_email', {
        venueId: 'v1',
        purchaseOrderId: 'po1',
        confirm: true,
        previewToken: preview.previewToken,
        orderVersion: preview.orderVersion,
        supplierEmail: preview.supplierEmail,
        emailRevision: preview.emailRevision,
        ...otro,
      }),
    )
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/confirmación.*orden.*sucursal/i) })
    expect(mockMandarCorreo).not.toHaveBeenCalled()
  })

  it.each([
    ['ya empezó (se perdió la respuesta): se termina el mismo envío', { id: 'envio-1' }, { ok: true, estado: 'ENVIADO' }, 1],
    ['nunca empezó: pide otra vista previa', null, { ok: false, error: expect.stringMatching(/ya venció/) }, 0],
  ])('Codex r15 #5: la vista previa venció y la confirmación %s', async (_caso, yaEmpezo, esperado, envios) => {
    const ahora = Date.now()
    const reloj = jest.spyOn(Date, 'now')
    try {
      prismaMock.purchaseOrder.findFirst.mockResolvedValueOnce(orden as never)
      mockCorreoDeLaOrden.mockResolvedValueOnce(puede)
      const { previewToken, orderVersion, supplierEmail, emailRevision } = parse(
        await call('send_purchase_order_email', { venueId: 'v1', purchaseOrderId: 'po1' }),
      )
      mockMandarCorreo.mockClear().mockResolvedValue({ estado: 'ENVIADO', correo: puede.correo })
      mockYaEmpezo.mockResolvedValue(yaEmpezo)
      reloj.mockReturnValue(ahora + 11 * 60_000)
      const args = { venueId: 'v1', purchaseOrderId: 'po1', confirm: true, previewToken, orderVersion, supplierEmail, emailRevision }

      expect(parse(await call('send_purchase_order_email', args))).toMatchObject(esperado)
      expect(mockMandarCorreo).toHaveBeenCalledTimes(envios)
      expect(mockYaEmpezo).toHaveBeenCalledWith({
        purchaseOrderId: 'po1',
        staffId: 's1',
        vista: VERSION,
        correo: puede.correo,
        revision: 3,
      })
      // Vencida o no, la firma sigue siendo de ESTE destino.
      const otro = parse(await call('send_purchase_order_email', { ...args, supplierEmail: 'ventas@otro.mx' }))
      expect(otro).toMatchObject({ ok: false, error: expect.stringMatching(/ya venció/) })
      expect(mockMandarCorreo).toHaveBeenCalledTimes(envios)
    } finally {
      reloj.mockRestore()
    }
  })

  it('una orden que no se puede mandar dice por qué, sin vista previa', async () => {
    prismaMock.purchaseOrder.findFirst.mockResolvedValueOnce({ ...orden, status: 'DRAFT' } as never)
    mockCorreoDeLaOrden.mockResolvedValueOnce({ ...puede, puedeMandar: false, motivo: 'Primero toca «Enviar orden».' })

    expect(parse(await call('send_purchase_order_email', { venueId: 'v1', purchaseOrderId: 'po1' }))).toEqual({
      ok: false,
      error: 'Primero toca «Enviar orden».',
    })
  })

  it('si la orden cambió entre la vista previa y la confirmación, contesta el 409 en llano', async () => {
    prismaMock.purchaseOrder.findFirst.mockResolvedValueOnce(orden as never)
    mockCorreoDeLaOrden.mockResolvedValueOnce(puede)
    const preview = parse(await call('send_purchase_order_email', { venueId: 'v1', purchaseOrderId: 'po1' }))
    mockMandarCorreo.mockRejectedValueOnce(new ConflictError('La orden cambió desde que la abriste. Ábrela de nuevo antes de mandarla.'))

    const result = parse(
      await call('send_purchase_order_email', {
        venueId: 'v1',
        purchaseOrderId: 'po1',
        confirm: true,
        previewToken: preview.previewToken,
        orderVersion: preview.orderVersion,
        supplierEmail: preview.supplierEmail,
        emailRevision: preview.emailRevision,
      }),
    )
    expect(result).toEqual({ ok: false, error: 'La orden cambió desde que la abriste. Ábrela de nuevo antes de mandarla.' })
  })

  it('respeta el candado PREMIUM antes de leer la orden', async () => {
    mockPlanGate.mockResolvedValueOnce('El control de inventario requiere PREMIUM')
    expect(parse(await call('send_purchase_order_email', { venueId: 'v1', purchaseOrderId: 'po1' })).planRequired).toBe(true)
    expect(prismaMock.purchaseOrder.findFirst).not.toHaveBeenCalled()
  })
  it('Codex r14 #1: a través del catálogo real del MCP, confirmar sí manda el correo, una sola vez', async () => {
    // El catálogo pone su propia confirmación a las herramientas con `confirm`; la de ésta firma versión, destino y revisión y se
    // llama `previewToken` para que el catálogo la deje pasar (como las que atan su vista previa en su servicio).
    const conPermiso = { ...scope, allowedVenueIds: [mockVenueCuid], scopes: ['mcp:read', 'mcp:write'] } as McpScope
    const server = new McpServer({ name: 'compras', version: '1' })
    configureToolCatalog(server, conPermiso)
    registerProcurementTools(server, conPermiso)
    const client = new Client({ name: 'prueba', version: '1' })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(a), client.connect(b)])
    const llamar = async (args: Record<string, unknown>) =>
      JSON.parse(
        ((await client.callTool({ name: 'send_purchase_order_email', arguments: args })).content as Array<{ text: string }>)[0].text,
      )
    try {
      prismaMock.purchaseOrder.findFirst.mockResolvedValueOnce({ ...orden, id: PO_CUID, venueId: mockVenueCuid } as never)
      mockCorreoDeLaOrden.mockResolvedValueOnce(puede)
      const preview = await llamar({ venueId: mockVenueCuid, purchaseOrderId: PO_CUID })
      expect(preview).toMatchObject({ requiresConfirmation: true, previewToken: expect.any(String) })
      mockMandarCorreo.mockResolvedValueOnce({ estado: 'ENVIADO', correo: puede.correo })

      const hecho = await llamar({
        venueId: mockVenueCuid,
        purchaseOrderId: PO_CUID,
        confirm: true,
        previewToken: preview.previewToken,
        orderVersion: preview.orderVersion,
        supplierEmail: preview.supplierEmail,
        emailRevision: preview.emailRevision,
      })

      expect(hecho).toMatchObject({ ok: true, estado: 'ENVIADO' })
      expect(mockMandarCorreo).toHaveBeenCalledTimes(1)
      expect(mockMandarCorreo).toHaveBeenCalledWith(expect.objectContaining({ revision: 3, correo: puede.correo }))
    } finally {
      await client.close()
      await server.close()
    }
  })
})
