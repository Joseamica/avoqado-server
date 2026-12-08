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
import { createPurchaseOrder as createPurchaseOrderMovilHttp } from '@/controllers/mobile/purchase-order.mobile.controller'
import { purchaseOrderActions } from '@/services/dashboard/chatbot-actions/definitions/purchase-order.actions'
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

  // Codex D2 r2 #2: nunca HACIA grados. «2 piezas» de un artículo en °C se guardaban como 2 °C y entraban al inventario.
  it.each([
    ['PIECE', 'CELSIUS', true],
    ['KILOGRAM', 'FAHRENHEIT', false],
  ])(
    'renglón %p de un artículo en %p (producto: %p) se queda como llegó: recibir lo frena con su aviso',
    (renglon, articulo, esProducto) => {
      expect(unidadDelRenglonAGuardar(renglon as never, articulo as never, esProducto as boolean)).toBe(renglon)
    },
  )

  it('al editar, conserva cualquiera de las unidades con que el artículo ya estaba en la orden (Codex D2 r1 #2)', () => {
    const yaGuardadas = new Set(['LITER', 'KILOGRAM'] as const)
    expect(unidadDelRenglonAGuardar('KILOGRAM', 'LITER', false, yaGuardadas)).toBe('KILOGRAM')
    expect(unidadDelRenglonAGuardar('PIECE', 'LITER', false, yaGuardadas)).toBe('LITER')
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

  it('🔴 un producto en CELSIUS pedido en PIECE se guarda en PIECE, no en grados (Codex D2 r2 #2)', async () => {
    prismaMock.product.findMany.mockResolvedValue([{ id: PROD, name: 'Termómetro', trackInventory: true, unit: 'CELSIUS' }])
    await createPurchaseOrder(VENUE, orden({ productId: PROD, unit: 'PIECE' }) as never)
    expect(renglonGuardado(prismaMock.purchaseOrder.create).unit).toBe('PIECE')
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

  // Codex D2 r1 #2: un borrador viejo con el mismo insumo en dos renglones (kilos y litros); se quita el de litros y se reenvía
  // el de kilos tal cual. Con un mapa «el último gana» se volvía litros.
  it.each([[['KILOGRAM', 'LITER']], [['LITER', 'KILOGRAM']]])(
    '🔴 borrador viejo con el insumo dos veces (%p): el renglón que conserva sus kilos no se toca',
    async unidades => {
      ordenGuardada(unidades.map(unit => ({ rawMaterialId: RM, unit })))
      await editar({ rawMaterialId: RM, unit: 'KILOGRAM' })
      expect(renglonGuardado(prismaMock.purchaseOrder.update).unit).toBe('KILOGRAM')
    },
  )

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
    prismaMock.rawMaterial.create.mockResolvedValue({ id: 'clrawmaterialnuevo0000001', unit: 'PIECE' })
    await crearMovil({ unit: 'KILOGRAM' })
    expect(renglonGuardado(prismaMock.purchaseOrder.create).unit).toBe('PIECE')
  })

  // Codex D2 r1 #1: otra persona da de alta el insumo del mismo SKU (en litros) mientras llega la orden; la segunda búsqueda lo
  // encuentra. Se usa SU unidad, no «piezas».
  it('🔴 el insumo que otra alta creó en ese instante (en LITROS) pedido en LITER se guarda en LITER', async () => {
    prismaMock.rawMaterial.findFirst
      .mockResolvedValueOnce(null) // por id
      .mockResolvedValueOnce(null) // por el SKU del producto, al resolver
      .mockResolvedValueOnce({ id: 'clrawmaterialajeno0000001', unit: 'LITER' }) // ya existe al crear
    prismaMock.product.findFirst.mockResolvedValue({ id: RM, name: 'Aceite', sku: 'ACE-1' })
    await crearMovil({ unit: 'LITER' })
    expect(prismaMock.rawMaterial.create).not.toHaveBeenCalled()
    expect(renglonGuardado(prismaMock.purchaseOrder.create).unit).toBe('LITER')
  })

  // ANDROID (2.25.75) no manda `unit` y quien compra piensa en piezas: el controlador pone PIECE, como en develop (Codex D2 r2
  // #1: con «sin unidad» un insumo en CASE guardaba «2» como 2 cajas). El servicio sólo corrige lo incompatible.
  const crearDesdeAndroid = async () => {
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
    expect(res.status).toHaveBeenCalledWith(201)
    expect(Object.keys(res.json.mock.calls[0][0])).toEqual(['success', 'data'])
  }

  it('🔴 ANDROID sin unidad, insumo en CASE: se guarda en PIECE (2 piezas, no 2 cajas), como en develop', async () => {
    prismaMock.rawMaterial.findFirst.mockResolvedValue({ id: RM, unit: 'CASE' })
    await crearDesdeAndroid()
    expect(renglonGuardado(prismaMock.purchaseOrder.create).unit).toBe('PIECE')
  })

  it('ANDROID sin unidad, insumo en KILOGRAM: PIECE no se podría recibir y se guarda en KILOGRAM', async () => {
    prismaMock.rawMaterial.findFirst.mockResolvedValue({ id: RM, unit: 'KILOGRAM' })
    await crearDesdeAndroid()
    expect(renglonGuardado(prismaMock.purchaseOrder.create).unit).toBe('KILOGRAM')
  })

  it('regresión: ANDROID con unidad compatible (PIECE de un insumo en CASE) la respeta, como antes', async () => {
    prismaMock.rawMaterial.findFirst.mockResolvedValue({ id: RM, unit: 'CASE' })
    await crearMovil({ unit: 'PIECE' })
    expect(renglonGuardado(prismaMock.purchaseOrder.create).unit).toBe('PIECE')
  })
})

/**
 * Codex D2 r1 #3: en el asistente la unidad la DIJO una persona («2 kg a $50 el kilo»): no se corrige sola. Si no sirve para el
 * artículo, el servidor lo rechaza con un 400 claro para que el asistente pregunte. Panel y POS sí usan la del artículo: su
 * unidad es de relleno (el panel viejo mandaba KILOGRAM; ANDROID no manda unidad).
 */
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

  it('🔴 2 KILOGRAM de mayonesa (en litros) da 400 «no sirve» y no crea la orden', async () => {
    await expect(pedir('KILOGRAM')).rejects.toMatchObject({
      statusCode: 400,
      message: 'La unidad KILOGRAM no sirve para Mayonesa: se lleva en LITER',
    })
    expect(prismaMock.purchaseOrder.create).not.toHaveBeenCalled()
  })

  it('regresión: en la unidad del insumo, o en una compatible (MILLILITER), se crea tal cual', async () => {
    await pedir('LITER')
    await pedir('MILLILITER')
    expect(prismaMock.purchaseOrder.create.mock.calls.map((c: any) => c[0].data.items.create[0].unit)).toEqual(['LITER', 'MILLILITER'])
  })
})
