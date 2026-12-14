/**
 * D8 (hz:b269897f:D8): el asistente del panel (chatbot) sigue creando órdenes de compra EN CABECERA.
 *
 * El chatbot es legacy y su confirmación no enseña el IVA de cada renglón: manda una sola tasa (16 % si no dicen otra) y
 * ningún `ivaCompra` en los renglones. Si un día se le agregara `ivaCompra`, la orden pasaría a «por renglón» sin que la
 * persona viera esa cuenta. Esta prueba lo fija: con la tasa de cabecera y sin IVA por renglón, la orden se guarda como antes.
 */

import { prismaMock } from '../../../../__helpers__/setup'
import * as purchaseOrderService from '@/services/dashboard/purchaseOrder.service'
import { purchaseOrderActions } from '@/services/dashboard/chatbot-actions/definitions/purchase-order.actions'

jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/services/email.service', () => ({ sendEmail: jest.fn() }))

const VENUE = 'clvenue000000000000000001'
const SUPPLIER = 'clsupplier000000000000001'
const RM = 'clrawmaterial000000000001'

const accion = purchaseOrderActions.find(a => a.actionType === 'inventory.purchaseOrder.create')!
const contexto = { venueId: VENUE, userId: 'clstaff000000000000000001' } as never

// 10 × 25 = 250 de mercancía
const pedir = (taxRate?: number) =>
  accion.serviceAdapter!(
    { supplierName: 'Proveedor', taxRate, items: [{ rawMaterialName: 'Detergente', quantity: 10, unit: 'KILOGRAM', unitPrice: 25 }] },
    contexto,
  )

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.supplier.findFirst.mockResolvedValue({ id: SUPPLIER, name: 'Proveedor', minimumOrder: null, active: true, deletedAt: null })
  // Un insumo en 0 % no cambia nada: el chatbot no lee `ivaCompra`.
  prismaMock.rawMaterial.findFirst.mockResolvedValue({ id: RM, costPerUnit: 25 })
  prismaMock.rawMaterial.findMany.mockResolvedValue([{ id: RM, name: 'Detergente', unit: 'KILOGRAM', ivaCompra: 'IVA_0' }])
  prismaMock.$queryRaw.mockResolvedValue([])
  prismaMock.purchaseOrder.count.mockResolvedValue(0)
  prismaMock.purchaseOrder.create.mockResolvedValue({ id: 'po-1', orderNumber: 'OC-001', supplierId: SUPPLIER, items: [] })
})

describe('asistente del panel: «crea una orden de compra» sigue en cabecera (D8)', () => {
  it('🔴 le pasa al servicio 16 % y renglones SIN ivaCompra', async () => {
    const crear = jest.spyOn(purchaseOrderService, 'createPurchaseOrder').mockResolvedValue({ id: 'po-1' } as never)
    try {
      await pedir(undefined)
      const datos = crear.mock.calls[0][1] as { taxRate: number; items: Array<Record<string, unknown>> }
      expect(datos.taxRate).toBe(0.16)
      expect(datos.items).toHaveLength(1)
      for (const renglon of datos.items) expect(renglon).not.toHaveProperty('ivaCompra')
    } finally {
      crear.mockRestore()
    }
  })

  it('🔴 y el servicio la guarda en cabecera: 16 % a todo, renglón sin ivaCompra (aunque el insumo esté en Tasa 0 %)', async () => {
    await pedir(undefined)

    const data = prismaMock.purchaseOrder.create.mock.calls[0][0].data as any
    expect(Number(data.taxRate)).toBe(0.16)
    expect(data.taxAmount.toString()).toBe('40')
    expect(data.total.toString()).toBe('290')
    expect(data.items.create[0]).not.toHaveProperty('ivaCompra')
  })

  it('una tasa que dijo la persona (8 %) también va en cabecera, sin ivaCompra', async () => {
    await pedir(0.08)

    const data = prismaMock.purchaseOrder.create.mock.calls[0][0].data as any
    expect(Number(data.taxRate)).toBe(0.08)
    expect(data.total.toString()).toBe('270')
    expect(data.items.create[0]).not.toHaveProperty('ivaCompra')
  })
})
