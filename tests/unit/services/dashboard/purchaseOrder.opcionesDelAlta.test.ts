/**
 * El alta compartida de órdenes de compra: un BORRADOR (del panel, de la tablet o del asistente) nunca le manda correo al proveedor;
 * «Crear Orden» del panel, que nace Confirmada, sí (hz:77bc0e80:D45). La tablet marca su fuente en la auditoría (hz:99a60f18:D1).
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

describe('alta compartida', () => {
  it.each([
    ['«Guardar como Borrador» del panel (sin estado)', undefined, 'dashboard'],
    ['el borrador de la tablet', 'DRAFT', 'internal'],
  ] as const)('%s no intenta el correo', async (_caso, status, origen) => {
    await createPurchaseOrder(VENUE, { ...order, status } as never, 'staff-1', origen)
    await esperarCorreo()

    expect(prismaMock.purchaseOrder.create).toHaveBeenCalled()
    expect(prismaMock.purchaseOrder.findUnique).not.toHaveBeenCalled()
  })

  it('«Crear Orden» del panel (Confirmada) sí intenta el correo', async () => {
    await createPurchaseOrder(VENUE, { ...order, status: 'CONFIRMED' } as never, 'staff-1', 'dashboard')
    await esperarCorreo()

    expect(prismaMock.purchaseOrder.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'po-1' } }))
  })

  it('con fuente MOBILE la auditoría dice de dónde vino, cuántos renglones y el total en pesos', async () => {
    await createPurchaseOrder(VENUE, order as never, 'staff-1', 'internal', { fuente: 'MOBILE' })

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
