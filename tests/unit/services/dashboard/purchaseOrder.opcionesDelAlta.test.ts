/**
 * hz:99a60f18:D1 (founder, «b» y «A», 9-dic): la tablet crea un BORRADOR sin correo; el correo al proveedor es un paso aparte
 * («Mandar por correo»). El alta compartida del panel acepta `correoAlProveedor: false` y marca su fuente en la auditoría.
 */
import { Decimal } from '@prisma/client/runtime/library'
import { prismaMock } from '../../../__helpers__/setup'
import { createPurchaseOrder } from '@/services/dashboard/purchaseOrder.service'
import { logAction } from '@/services/dashboard/activity-log.service'

jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/services/email.service', () => ({ sendEmail: jest.fn() }))

const VENUE = 'venue-1'
const SUPPLIER = 'clsupplier000000000000001'
const RM = 'clrawmaterial00000000001'

const order = {
  supplierId: SUPPLIER,
  orderDate: new Date().toISOString(),
  taxRate: 0.16,
  commissionRate: 0,
  shippingAddressType: 'VENUE' as const,
  items: [{ rawMaterialId: RM, quantityOrdered: 10, unitPrice: 25 }],
}

const esperarCorreo = () => new Promise(resolve => setImmediate(resolve))

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.supplier.findFirst.mockResolvedValue({
    id: SUPPLIER,
    name: 'Proveedor',
    minimumOrder: null,
    active: true,
    deletedAt: null,
  } as never)
  prismaMock.rawMaterial.findMany.mockResolvedValue([{ id: RM, unit: 'PIECE' }] as never)
  prismaMock.$queryRaw.mockResolvedValue([])
  prismaMock.purchaseOrder.count.mockResolvedValue(0)
  prismaMock.purchaseOrder.create.mockResolvedValue({
    id: 'po-1',
    orderNumber: 'OC-001',
    supplierId: SUPPLIER,
    total: new Decimal(290),
    items: [{ id: 'it-1' }],
  } as never)
  // El correo empieza leyendo la orden completa: si no se lee, no sale.
  prismaMock.purchaseOrder.findUnique.mockResolvedValue(null)
})

describe('alta compartida: opciones de la tablet', () => {
  it('con correoAlProveedor: false no intenta el correo', async () => {
    await createPurchaseOrder(VENUE, order as never, 'staff-1', 'internal', { correoAlProveedor: false })
    await esperarCorreo()

    expect(prismaMock.purchaseOrder.create).toHaveBeenCalled()
    expect(prismaMock.purchaseOrder.findUnique).not.toHaveBeenCalled()
  })

  it('regresión del panel: sin la opción sí intenta el correo', async () => {
    await createPurchaseOrder(VENUE, order as never, 'staff-1', 'dashboard')
    await esperarCorreo()

    expect(prismaMock.purchaseOrder.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'po-1' } }))
  })

  it('con fuente MOBILE la auditoría dice de dónde vino, cuántos renglones y el total en pesos', async () => {
    await createPurchaseOrder(VENUE, order as never, 'staff-1', 'internal', { correoAlProveedor: false, fuente: 'MOBILE' })

    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'PURCHASE_ORDER_CREATED',
        staffId: 'staff-1',
        data: { orderNumber: expect.any(String), supplierId: SUPPLIER, source: 'MOBILE', renglones: 1, total: 290 },
      }),
    )
  })

  it('regresión del panel: sin fuente la auditoría queda como hoy', async () => {
    await createPurchaseOrder(VENUE, order as never, 'staff-1', 'dashboard')

    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'PURCHASE_ORDER_CREATED', data: { orderNumber: expect.any(String), supplierId: SUPPLIER } }),
    )
  })
})
