/**
 * D46 (hz:77bc0e80:D46): la «Orden Mínima» del proveedor ya se captura en el panel, así que el rechazo de una compra manual bajo ese
 * mínimo lo lee un gerente: sale en español, con los dos importes y qué hacer. Y un mínimo en 0 (el panel lo manda al borrar el
 * campo) es «sin mínimo».
 */
import { Prisma } from '@prisma/client'

import { prismaMock } from '../../../__helpers__/setup'
import * as purchaseOrderService from '@/services/dashboard/purchaseOrder.service'

jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/services/email.service', () => ({ sendEmail: jest.fn() }))

const SUPPLIER = 'clsupplier000000000000001'
const RM = 'clrawmaterial00000000001'

// 10 × 9 = $90 de mercancía; con IVA, $104.40
const orden = () => ({
  supplierId: SUPPLIER,
  orderDate: new Date().toISOString(),
  commissionRate: 0,
  shippingAddressType: 'VENUE' as const,
  items: [{ rawMaterialId: RM, quantityOrdered: 10, unitPrice: 9 }],
})

const conMinimo = (minimumOrder: Prisma.Decimal | null) =>
  prismaMock.supplier.findFirst.mockResolvedValue({ id: SUPPLIER, name: 'Proveedor', minimumOrder, active: true, deletedAt: null })

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.rawMaterial.findMany.mockResolvedValue([{ id: RM, unit: 'PIECE' }])
  prismaMock.$queryRaw.mockResolvedValue([])
  prismaMock.purchaseOrder.count.mockResolvedValue(0)
  prismaMock.purchaseOrder.create.mockResolvedValue({ id: 'po-1', orderNumber: 'OC-001', supplierId: SUPPLIER, items: [] })
})

describe('crear orden de compra: orden mínima del proveedor', () => {
  it('🔴 bajo la orden mínima se rechaza en español, con el total, el mínimo y qué hacer', async () => {
    conMinimo(new Prisma.Decimal(500))
    await expect(purchaseOrderService.createPurchaseOrder('venue-1', orden() as never)).rejects.toMatchObject({
      statusCode: 400,
      message:
        'El total de la orden ($104.40) queda bajo la Orden Mínima de este proveedor ($500.00). Agrega más producto o cambia su Orden Mínima en Inventario > Proveedores.',
    })
    expect(prismaMock.purchaseOrder.create).not.toHaveBeenCalled()
  })

  it('justo en la orden mínima sí se crea', async () => {
    conMinimo(new Prisma.Decimal(104.4))
    await purchaseOrderService.createPurchaseOrder('venue-1', orden() as never)
    expect(prismaMock.purchaseOrder.create).toHaveBeenCalled()
  })

  it('sin mínimo, o con el mínimo en 0, se crea como siempre', async () => {
    for (const minimo of [null, new Prisma.Decimal(0)]) {
      conMinimo(minimo)
      await purchaseOrderService.createPurchaseOrder('venue-1', orden() as never)
    }
    expect(prismaMock.purchaseOrder.create).toHaveBeenCalledTimes(2)
  })
})
