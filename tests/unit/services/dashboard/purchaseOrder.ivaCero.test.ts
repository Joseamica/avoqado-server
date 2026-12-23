/**
 * Orden de compra con el IVA apagado (hz:b269897f:D3).
 *
 * El panel manda `taxRate: 0` cuando el IVA está apagado, y el servidor la guardaba con 16 %:
 * `data.taxRate || 0.16` trata el 0 como «no vino». El proveedor recibía una orden con un IVA que
 * nadie pidió y un total mayor al pactado. El asistente del panel tenía el mismo hueco
 * (`taxRate ? … : 0.16`). Sólo la AUSENCIA de tasa cae al 16 %.
 */

import { prismaMock } from '../../../__helpers__/setup'
import * as purchaseOrderService from '@/services/dashboard/purchaseOrder.service'
import { purchaseOrderActions } from '@/services/dashboard/chatbot-actions/definitions/purchase-order.actions'

jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/services/email.service', () => ({ sendEmail: jest.fn() }))

const VENUE = 'venue-1'
const SUPPLIER = 'clsupplier000000000000001'
const RM = 'clrawmaterial00000000001'

// 10 × 25 = 250 de mercancía
const orden = (over: Record<string, unknown> = {}) => ({
  supplierId: SUPPLIER,
  orderDate: new Date().toISOString(),
  commissionRate: 0,
  shippingAddressType: 'VENUE' as const,
  items: [{ rawMaterialId: RM, quantityOrdered: 10, unitPrice: 25 }],
  ...over,
})

function lacreada() {
  return prismaMock.purchaseOrder.create.mock.calls[0][0].data
}

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.supplier.findFirst.mockResolvedValue({ id: SUPPLIER, name: 'Proveedor', minimumOrder: null, active: true, deletedAt: null })
  prismaMock.rawMaterial.findMany.mockResolvedValue([{ id: RM, unit: 'PIECE' }])
  prismaMock.$queryRaw.mockResolvedValue([])
  prismaMock.purchaseOrder.count.mockResolvedValue(0)
  prismaMock.purchaseOrder.create.mockResolvedValue({ id: 'po-1', orderNumber: 'OC-001', supplierId: SUPPLIER, items: [] })
})

describe('crear orden de compra: la tasa de IVA que se pidió', () => {
  it('🔴 con el IVA apagado (taxRate 0) se guarda 0 %, sin impuesto, y el total es la mercancía', async () => {
    await purchaseOrderService.createPurchaseOrder(VENUE, orden({ taxRate: 0 }) as never)

    const data = lacreada()
    expect(Number(data.taxRate)).toBe(0)
    expect(data.taxAmount.toString()).toBe('0')
    expect(data.total.toString()).toBe('250')
  })

  it('sin tasa en la petición sigue cayendo al 16 %', async () => {
    await purchaseOrderService.createPurchaseOrder(VENUE, orden() as never)

    const data = lacreada()
    expect(Number(data.taxRate)).toBe(0.16)
    expect(data.total.toString()).toBe('290')
  })

  it('REGRESIÓN: una tasa distinta (8 %) se respeta como antes', async () => {
    await purchaseOrderService.createPurchaseOrder(VENUE, orden({ taxRate: 0.08 }) as never)

    const data = lacreada()
    expect(Number(data.taxRate)).toBe(0.08)
    expect(data.total.toString()).toBe('270')
  })
})

describe('asistente del panel: «crea una orden de compra»', () => {
  const accion = purchaseOrderActions.find(a => a.actionType === 'inventory.purchaseOrder.create')!
  const contexto = { venueId: VENUE, userId: 'staff-1' } as never
  let crear: jest.SpyInstance

  beforeEach(() => {
    prismaMock.rawMaterial.findFirst.mockResolvedValue({ id: RM, costPerUnit: 25 })
    crear = jest.spyOn(purchaseOrderService, 'createPurchaseOrder').mockResolvedValue({ id: 'po-1' } as never)
  })
  afterEach(() => crear.mockRestore())

  const pedir = (taxRate?: number) =>
    accion.serviceAdapter!(
      { supplierName: 'Proveedor', taxRate, items: [{ rawMaterialName: 'Pollo', quantity: 10, unit: 'KILOGRAM', unitPrice: 25 }] },
      contexto,
    )

  it('🔴 «sin IVA» (taxRate 0) llega al servicio como 0, no como 16 %', async () => {
    await pedir(0)
    expect(crear.mock.calls[0][1].taxRate).toBe(0)
  })

  it('sin tasa sigue pidiendo 16 %', async () => {
    await pedir(undefined)
    expect(crear.mock.calls[0][1].taxRate).toBe(0.16)
  })
})
