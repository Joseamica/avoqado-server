/**
 * hz:7b93121d:D2: el servidor no guarda en un renglón de compra una unidad que después no se puede recibir.
 *
 * Recibir exige que la unidad del renglón sea del mismo tipo que la del insumo (kilos con gramos) o IGUAL a la del producto. El
 * asistente del panel mandaba siempre KILOGRAM, así que la orden de un insumo en litros o piezas sin caja nacía imposible de
 * recibir («La unidad KILOGRAM de la orden es incompatible con la unidad LITER del insumo…»). Ahora, sin presentación, una unidad
 * incompatible se guarda como la del artículo; una compatible pero distinta (gramos de un insumo en kilos) se respeta.
 */

import { prismaMock } from '../../../__helpers__/setup'
import { createPurchaseOrder, updatePurchaseOrder } from '@/services/dashboard/purchaseOrder.service'
import { createPurchaseOrder as createPurchaseOrderMovil } from '@/services/mobile/purchase-order.mobile.service'
import { TEMPERATURA_NO_ES_CANTIDAD, unidadDelRenglonAGuardar } from '@/services/shared/renglonDeCompra'

jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/services/email.service', () => ({ sendEmail: jest.fn() }))

const VENUE = 'clvenue000000000000000001'
const SUPPLIER = 'clsupplier000000000000001'
const RM = 'clrawmaterial000000000001'
const PROD = 'clproduct0000000000000001'
const PO = 'clpurchaseorder0000000001'

describe('unidadDelRenglonAGuardar', () => {
  it.each([
    // [renglón, artículo, esProducto, se guarda]
    ['KILOGRAM', 'LITER', false, 'LITER'], // la orden de la mayonesa que no se podía recibir
    ['KILOGRAM', 'PIECE', false, 'PIECE'],
    ['GRAM', 'KILOGRAM', false, 'GRAM'], // compatible pero distinta: se respeta
    ['MILLILITER', 'LITER', false, 'MILLILITER'],
    ['LITER', 'LITER', false, 'LITER'],
    ['KILOGRAM', 'PIECE', true, 'PIECE'], // producto por pieza mandado en kilos
    ['GRAM', 'KILOGRAM', true, 'KILOGRAM'], // un producto se recibe sólo en SU unidad
    ['PIECE', 'PIECE', true, 'PIECE'],
    [undefined, 'LITER', false, 'LITER'], // el chatbot sin unidad
    [null, 'PIECE', true, 'PIECE'],
    ['kg', 'KILOGRAM', false, 'KILOGRAM'], // texto que no es unidad
  ])('renglón %p de un artículo en %p (producto: %p) se guarda en %p', (renglon, articulo, esProducto, esperado) => {
    expect(unidadDelRenglonAGuardar(renglon as never, articulo as never, esProducto as boolean)).toBe(esperado)
  })

  it('sin unidad del artículo para comparar, deja la del renglón como antes', () => {
    expect(unidadDelRenglonAGuardar('KILOGRAM', undefined, false)).toBe('KILOGRAM')
  })
})

const orden = (item: Record<string, unknown>) => ({
  supplierId: SUPPLIER,
  orderDate: new Date().toISOString(),
  taxRate: 0.16,
  items: [{ quantityOrdered: 2, unitPrice: 50, ...item }],
})

const renglonGuardado = (mock: jest.Mock) => mock.mock.calls[0][0].data.items.create[0]

describe('panel (y chatbot): crear', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.supplier.findFirst.mockResolvedValue({ id: SUPPLIER, name: 'Proveedor', minimumOrder: null, active: true, deletedAt: null })
    prismaMock.rawMaterial.findMany.mockResolvedValue([{ id: RM, unit: 'LITER' }])
    prismaMock.product.findMany.mockResolvedValue([{ id: PROD, name: 'Refresco', trackInventory: true, unit: 'PIECE' }])
    prismaMock.$queryRaw.mockResolvedValue([])
    prismaMock.purchaseOrder.count.mockResolvedValue(0)
    prismaMock.purchaseOrder.create.mockResolvedValue({ id: 'po-1', orderNumber: 'OC-001', supplierId: SUPPLIER, items: [] })
  })

  it('un insumo en LITROS pedido en KILOGRAM se guarda en LITER', async () => {
    await createPurchaseOrder(VENUE, orden({ rawMaterialId: RM, unit: 'KILOGRAM' }) as never)
    expect(renglonGuardado(prismaMock.purchaseOrder.create).unit).toBe('LITER')
  })

  it('regresión: gramos de un insumo en kilos se respetan', async () => {
    prismaMock.rawMaterial.findMany.mockResolvedValue([{ id: RM, unit: 'KILOGRAM' }])
    await createPurchaseOrder(VENUE, orden({ rawMaterialId: RM, unit: 'GRAM' }) as never)
    expect(renglonGuardado(prismaMock.purchaseOrder.create).unit).toBe('GRAM')
  })

  it('un producto por PIEZA pedido en KILOGRAM se guarda en PIECE', async () => {
    await createPurchaseOrder(VENUE, orden({ productId: PROD, unit: 'KILOGRAM' }) as never)
    expect(renglonGuardado(prismaMock.purchaseOrder.create).unit).toBe('PIECE')
  })

  it('el chatbot sin unidad guarda la del insumo', async () => {
    await createPurchaseOrder(VENUE, orden({ rawMaterialId: RM }) as never)
    expect(renglonGuardado(prismaMock.purchaseOrder.create).unit).toBe('LITER')
  })

  it('regresión: °C de un insumo en litros sigue dando 400 sin crear la orden', async () => {
    await expect(createPurchaseOrder(VENUE, orden({ rawMaterialId: RM, unit: 'CELSIUS' }) as never)).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining(TEMPERATURA_NO_ES_CANTIDAD),
    })
    expect(prismaMock.purchaseOrder.create).not.toHaveBeenCalled()
  })
})

/**
 * Al EDITAR no se distingue el defecto viejo (un producto por pieza guardado «en KILOGRAM») de un artículo que cambió de unidad
 * DESPUÉS de la orden (un producto que pasó de pieza a «por peso»): normalizar este último convertiría «2 piezas» en «2 kg» sin
 * avisar. Decisión: un renglón que conserva la unidad con que YA estaba guardado en esta orden se deja como está (si no se puede
 * recibir, recibir lo frena con aviso, como hoy); lo demás (artículo nuevo en la orden, o unidad distinta a la guardada) se guarda
 * como al crear.
 */
describe('panel: editar', () => {
  const ordenGuardada = (items: Array<Record<string, unknown>>) =>
    prismaMock.purchaseOrder.findFirst.mockResolvedValue({
      id: PO,
      venueId: VENUE,
      status: 'DRAFT',
      taxRate: 0.16,
      commissionRate: 0,
      items: items.map(i => ({ rawMaterialId: null, productId: null, quantityReceived: 0, ...i })),
    })

  beforeEach(() => {
    jest.clearAllMocks()
    ordenGuardada([])
    prismaMock.rawMaterial.findMany.mockResolvedValue([{ id: RM, unit: 'LITER' }])
    prismaMock.product.findMany.mockResolvedValue([{ id: PROD, name: 'Refresco', trackInventory: true, unit: 'PIECE' }])
    prismaMock.$queryRaw.mockResolvedValue([])
    prismaMock.purchaseOrderItem.count.mockResolvedValue(0)
    prismaMock.purchaseOrderItem.deleteMany.mockResolvedValue({ count: 1 })
    prismaMock.purchaseOrder.update.mockResolvedValue({ id: PO, orderNumber: 'OC-001', status: 'DRAFT', items: [] })
  })

  const editar = (item: Record<string, unknown>) => updatePurchaseOrder(VENUE, PO, { items: orden(item).items } as never)

  it('un insumo en LITROS que se AGREGA a la orden en KILOGRAM se guarda en LITER', async () => {
    await editar({ rawMaterialId: RM, unit: 'KILOGRAM' })
    expect(renglonGuardado(prismaMock.purchaseOrder.update).unit).toBe('LITER')
  })

  it('un producto por PIEZA que se AGREGA a la orden en KILOGRAM se guarda en PIECE', async () => {
    await editar({ productId: PROD, unit: 'KILOGRAM' })
    expect(renglonGuardado(prismaMock.purchaseOrder.update).unit).toBe('PIECE')
  })

  it('un renglón que ya estaba y llega con OTRA unidad incompatible se guarda como al crear', async () => {
    ordenGuardada([{ productId: PROD, unit: 'PIECE' }])
    await editar({ productId: PROD, unit: 'KILOGRAM' })
    expect(renglonGuardado(prismaMock.purchaseOrder.update).unit).toBe('PIECE')
  })

  it('🔴 «2 piezas» no se vuelven «2 kg»: el producto pasó a venderse por peso después de la orden y se edita la nota', async () => {
    ordenGuardada([{ productId: PROD, unit: 'PIECE' }])
    prismaMock.product.findMany.mockResolvedValue([{ id: PROD, name: 'Queso', trackInventory: true, unit: 'KILOGRAM' }])
    await editar({ productId: PROD, unit: 'PIECE' })
    expect(renglonGuardado(prismaMock.purchaseOrder.update).unit).toBe('PIECE')
  })

  it('decisión: un renglón viejo guardado en KILOGRAM de un producto por pieza se deja como estaba (lo corrige la consulta del reporte)', async () => {
    ordenGuardada([{ productId: PROD, unit: 'KILOGRAM' }])
    await editar({ productId: PROD, unit: 'KILOGRAM' })
    expect(renglonGuardado(prismaMock.purchaseOrder.update).unit).toBe('KILOGRAM')
  })

  it('regresión: gramos de un insumo en kilos que ya estaban se respetan', async () => {
    ordenGuardada([{ rawMaterialId: RM, unit: 'GRAM' }])
    prismaMock.rawMaterial.findMany.mockResolvedValue([{ id: RM, unit: 'KILOGRAM' }])
    await editar({ rawMaterialId: RM, unit: 'GRAM' })
    expect(renglonGuardado(prismaMock.purchaseOrder.update).unit).toBe('GRAM')
  })
})

describe('POS (móvil)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.supplier.findFirst.mockResolvedValue({ id: SUPPLIER, name: 'Proveedor' })
    prismaMock.purchaseOrder.create.mockResolvedValue({
      id: 'po-1',
      orderNumber: 'PO-1',
      orderDate: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
      subtotal: 0,
      taxAmount: 0,
      total: 0,
      items: [],
    })
  })

  const crearMovil = (item: Record<string, unknown>) =>
    createPurchaseOrderMovil({
      venueId: VENUE,
      staffId: 'clstaff000000000000000001',
      supplierName: 'Proveedor',
      items: [{ rawMaterialId: RM, quantity: 2, unitPrice: 5000, ...item }],
    } as never)

  it('un insumo en LITROS pedido en KILOGRAM se guarda en LITER', async () => {
    prismaMock.rawMaterial.findFirst.mockResolvedValue({ id: RM, unit: 'LITER' })
    await crearMovil({ unit: 'KILOGRAM' })
    expect(renglonGuardado(prismaMock.purchaseOrder.create).unit).toBe('LITER')
  })

  it('sin unidad guarda la del insumo (antes PIECE, que no se podía recibir en kilos)', async () => {
    prismaMock.rawMaterial.findFirst.mockResolvedValue({ id: RM, unit: 'KILOGRAM' })
    await crearMovil({})
    expect(renglonGuardado(prismaMock.purchaseOrder.create).unit).toBe('KILOGRAM')
  })

  it('regresión: gramos de un insumo en kilos se respetan', async () => {
    prismaMock.rawMaterial.findFirst.mockResolvedValue({ id: RM, unit: 'KILOGRAM' })
    await crearMovil({ unit: 'GRAM' })
    expect(renglonGuardado(prismaMock.purchaseOrder.create).unit).toBe('GRAM')
  })

  it('el insumo que nace del producto (en piezas) pedido en KILOGRAM se guarda en PIECE', async () => {
    prismaMock.rawMaterial.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(null)
    prismaMock.product.findFirst.mockResolvedValue({ id: RM, name: 'Refresco', sku: 'REF-1' })
    prismaMock.rawMaterial.create.mockResolvedValue({ id: 'clrawmaterialnuevo0000001' })
    await crearMovil({ unit: 'KILOGRAM' })
    expect(renglonGuardado(prismaMock.purchaseOrder.create).unit).toBe('PIECE')
  })
})
