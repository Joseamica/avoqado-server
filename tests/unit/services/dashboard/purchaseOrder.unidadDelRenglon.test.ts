/**
 * hz:7b93121d:D2: el asistente (chatbot) rechaza una unidad que no cuadra con el artículo.
 *
 * En el asistente la unidad la dice una persona («2 kg de mayonesa»). Si no se podría recibir —insumo: otro tipo de unidad
 * (kilos contra litros); producto: otra unidad— el servidor responde 400 para que el asistente pregunte, y no crea la orden.
 * El SERVIDOR no corrige unidades a propósito (decisión A del founder, 8-dic): cambiar la unidad sin avisar cambia lo que se le
 * pide al proveedor. El panel guarda la unidad que llega, igual que develop. La tablet (hz:99a60f18:D1) la rechaza como el
 * asistente, y si no manda unidad (ANDROID e iOS viejos) se usa la del artículo.
 */

import { prismaMock } from '../../../__helpers__/setup'
import { createPurchaseOrder } from '@/services/dashboard/purchaseOrder.service'
import { createPurchaseOrder as createPurchaseOrderMovil } from '@/services/mobile/purchase-order.mobile.service'
import { createPurchaseOrder as createPurchaseOrderMovilHttp } from '@/controllers/mobile/purchase-order.mobile.controller'
import { purchaseOrderActions } from '@/services/dashboard/chatbot-actions/definitions/purchase-order.actions'
import { actionEngine } from '@/services/dashboard/chatbot-actions/action-engine.service'
import { motivoDeUnidadQueNoCuadra } from '@/services/shared/renglonDeCompra'

jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/services/email.service', () => ({ sendEmail: jest.fn() }))

// La respuesta de la orden trae lo del correo al proveedor (hz:99a60f18:D1), que lee la bitácora: sin intentos guardados.
beforeEach(() => {
  prismaMock.activityLog.findMany.mockResolvedValue([] as never)
})

const VENUE = 'clvenue000000000000000001'
const SUPPLIER = 'clsupplier000000000000001'
const RM = 'clrawmaterial000000000001'
const PROD = 'clproduct0000000000000001'

const renglonGuardado = (mock: jest.Mock) => mock.mock.calls[0][0].data.items.create[0]

describe('motivoDeUnidadQueNoCuadra', () => {
  it.each([
    // [renglón, artículo, esProducto, no cuadra]
    ['KILOGRAM', 'LITER', false, true],
    ['KILOGRAM', 'PIECE', false, true],
    ['kg', 'KILOGRAM', false, true], // texto que no es unidad
    ['KILOGRAM', 'PIECE', true, true],
    ['GRAM', 'KILOGRAM', true, true], // un producto se recibe sólo en SU unidad
    ['MILLILITER', 'LITER', false, false], // compatible
    ['GRAM', 'KILOGRAM', false, false],
    ['LITER', 'LITER', false, false],
    ['PIECE', 'PIECE', true, false],
    [undefined, 'LITER', false, false], // sin unidad no hay nada que comparar
  ])('renglón %p de un artículo en %p (producto: %p): no cuadra = %p', (renglon, unidad, esProducto, noCuadra) => {
    const motivo = motivoDeUnidadQueNoCuadra(renglon as never, { name: 'Mayonesa', unit: unidad as never }, esProducto as boolean)
    expect(motivo !== null).toBe(noCuadra)
  })

  it('dice qué unidad no cuadra y en cuál se lleva, antes del nombre del artículo', () => {
    expect(motivoDeUnidadQueNoCuadra('KILOGRAM', { name: 'Mayonesa', unit: 'LITER' }, false)).toBe(
      'Unidad KILOGRAM no cuadra: el insumo o producto se lleva en LITER (Mayonesa)',
    )
  })
})

describe('asistente del panel (chatbot): la unidad que dijo la persona', () => {
  const accion = purchaseOrderActions.find(a => a.actionType === 'inventory.purchaseOrder.create')!
  const contexto = { venueId: VENUE, userId: 'clstaff000000000000000001' } as never

  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.supplier.findFirst.mockResolvedValue({ id: SUPPLIER, name: 'Proveedor', minimumOrder: null, active: true, deletedAt: null })
    prismaMock.rawMaterial.findFirst.mockResolvedValue({ id: RM, costPerUnit: 50 })
    prismaMock.rawMaterial.findMany.mockResolvedValue([{ id: RM, name: 'Mayonesa', unit: 'LITER' }])
    prismaMock.$queryRaw.mockResolvedValue([])
    prismaMock.purchaseOrder.count.mockResolvedValue(0)
    prismaMock.purchaseOrder.create.mockResolvedValue({ id: 'po-1', orderNumber: 'OC-001', supplierId: SUPPLIER, items: [] })
  })

  const pedir = (unit: string) =>
    accion.serviceAdapter!(
      { supplierName: 'Proveedor', items: [{ rawMaterialName: 'Mayonesa', quantity: 2, unit, unitPrice: 50 }] },
      contexto,
    )

  it('🔴 2 KILOGRAM de mayonesa (en litros) da 400 «no cuadra» y no crea la orden', async () => {
    await expect(pedir('KILOGRAM')).rejects.toMatchObject({
      statusCode: 400,
      message: 'Unidad KILOGRAM no cuadra: el insumo o producto se lleva en LITER (Mayonesa)',
    })
    expect(prismaMock.purchaseOrder.create).not.toHaveBeenCalled()
  })

  // Codex D2 r4 #1: el asistente recorta el error a 200 caracteres; con un nombre largo se perdía «se lleva en LITER».
  it('con un nombre de 201 caracteres, lo que le llega a la persona trae las dos unidades', async () => {
    prismaMock.rawMaterial.findMany.mockResolvedValue([{ id: RM, name: 'M'.repeat(201), unit: 'LITER' }])
    const error = await pedir('KILOGRAM').catch(e => e)
    const loQueVe = (actionEngine as any).getSafeExecutionErrorMessage(error) as string
    expect(loQueVe).toContain('KILOGRAM')
    expect(loQueVe).toContain('se lleva en LITER')
  })

  it('regresión: en la unidad del insumo, o en una compatible (MILLILITER), se crea tal cual', async () => {
    await pedir('LITER')
    await pedir('MILLILITER')
    expect(prismaMock.purchaseOrder.create.mock.calls.map((c: any) => c[0].data.items.create[0].unit)).toEqual(['LITER', 'MILLILITER'])
  })
})

describe('panel y POS: guardan la unidad que llega, igual que develop (el SERVIDOR no corrige unidades)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.supplier.findFirst.mockResolvedValue({ id: SUPPLIER, name: 'Proveedor', minimumOrder: null, active: true, deletedAt: null })
    // `ivaCompra`: el alta del móvil (D8) lee el IVA de compra del insumo de cada renglón.
    prismaMock.rawMaterial.findMany.mockResolvedValue([{ id: RM, name: 'Mayonesa', unit: 'LITER', ivaCompra: 'IVA_16' }])
    prismaMock.product.findMany.mockResolvedValue([{ id: PROD, name: 'Refresco', trackInventory: true, unit: 'PIECE' }])
    prismaMock.rawMaterial.findFirst.mockResolvedValue({ id: RM, unit: 'LITER' })
    prismaMock.$queryRaw.mockResolvedValue([])
    prismaMock.purchaseOrder.count.mockResolvedValue(0)
    prismaMock.purchaseOrder.create.mockResolvedValue({
      id: 'po-1',
      orderNumber: 'OC-001',
      supplierId: SUPPLIER,
      orderDate: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
      subtotal: 0,
      taxAmount: 0,
      total: 0,
      items: [],
    })
  })

  const orden = (item: Record<string, unknown>) => ({
    supplierId: SUPPLIER,
    orderDate: new Date().toISOString(),
    taxRate: 0.16,
    items: [{ quantityOrdered: 2, unitPrice: 50, ...item }],
  })

  it('panel: KILOGRAM de un insumo en litros se guarda en KILOGRAM', async () => {
    await createPurchaseOrder(VENUE, orden({ rawMaterialId: RM, unit: 'KILOGRAM' }) as never)
    expect(renglonGuardado(prismaMock.purchaseOrder.create).unit).toBe('KILOGRAM')
  })

  it('panel: KILOGRAM de un producto por pieza se guarda en KILOGRAM', async () => {
    await createPurchaseOrder(VENUE, orden({ productId: PROD, unit: 'KILOGRAM' }) as never)
    expect(renglonGuardado(prismaMock.purchaseOrder.create).unit).toBe('KILOGRAM')
  })

  it('POS: KILOGRAM de un insumo en litros da 400 «no cuadra» y no crea la orden (hz:99a60f18:D1)', async () => {
    await expect(
      createPurchaseOrderMovil({
        venueId: VENUE,
        staffId: 'clstaff000000000000000001',
        supplierName: 'Proveedor',
        items: [{ id: RM, quantity: 2, unitCostPesos: 50, unit: 'KILOGRAM' }],
      }),
    ).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('Unidad KILOGRAM no cuadra') })
    expect(prismaMock.purchaseOrder.create).not.toHaveBeenCalled()
  })

  it('ANDROID sin unidad: se guarda en la unidad del artículo (antes PIECE, que no se podía recibir en litros)', async () => {
    prismaMock.purchaseOrder.findFirst.mockResolvedValue({
      id: 'po-1',
      venueId: VENUE,
      orderNumber: 'OC-001',
      status: 'DRAFT',
      orderDate: new Date(),
      supplier: { id: SUPPLIER, name: 'Proveedor' },
      subtotal: 0,
      taxAmount: 0,
      total: 0,
      items: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    const next = jest.fn()
    const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() }
    await createPurchaseOrderMovilHttp(
      {
        params: { venueId: VENUE },
        authContext: { userId: 'clstaff000000000000000001' },
        body: { supplierName: 'Proveedor', items: [{ productId: RM, orderedQuantity: 2, unitCost: 10 }] },
      } as any,
      res,
      next,
    )
    expect(next).not.toHaveBeenCalled()
    expect(renglonGuardado(prismaMock.purchaseOrder.create).unit).toBe('LITER')
  })
})
