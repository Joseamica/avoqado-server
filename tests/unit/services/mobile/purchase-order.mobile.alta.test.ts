import { Decimal } from '@prisma/client/runtime/library'
/**
 * hz:99a60f18:D1 + hz:db2bd45c:D1 (Task 5): la tablet guarda la orden con el alta del PANEL. Cada renglón apunta al insumo o al
 * producto que se pidió (nunca a un insumo «sombra»), con su costo; el borrador nace sin correo (founder, «b») y con la llave
 * `operationId` el reintento devuelve la misma orden sin volver a revisar el catálogo (v5 #4).
 */
import { prismaMock } from '../../../__helpers__/setup'
import { createPurchaseOrder } from '@/services/mobile/purchase-order.mobile.service'
import { createPurchaseOrder as altaDelPanel } from '@/services/dashboard/purchaseOrder.service'
import { costosSugeridosDeCompra } from '@/services/shared/costoSugeridoDeCompra'
import { CrearOrdenDeLaTabletSchema } from '@/schemas/mobile/purchaseOrder.mobile.schema'

jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/communication/sockets', () => ({ broadcastPurchaseOrder: jest.fn() }))
jest.mock('@/services/dashboard/purchaseOrder.service', () => ({
  ...jest.requireActual('@/services/dashboard/purchaseOrder.service'),
  createPurchaseOrder: jest.fn(),
}))
jest.mock('@/services/shared/costoSugeridoDeCompra', () => ({
  ...jest.requireActual('@/services/shared/costoSugeridoDeCompra'),
  costosSugeridosDeCompra: jest.fn(),
}))

// La respuesta de la orden trae lo del correo al proveedor (hz:99a60f18:D1), que lee la bitácora: sin intentos guardados.
beforeEach(() => {
  prismaMock.activityLog.findMany.mockResolvedValue([] as never)
})

const VENUE = 'venue-1'
const SUPPLIER = 'clsupplier000000000000001'
const INSUMO = 'clrawmaterial00000000001'
const PRODUCTO = 'clproducto0000000000001'
const LLAVE = '3f1c8a52-6d0e-4b8e-9a51-0c2f6a7b9d10'

const panel = altaDelPanel as jest.MockedFunction<typeof altaDelPanel>
const sugeridos = costosSugeridosDeCompra as jest.MockedFunction<typeof costosSugeridosDeCompra>
const opcionesDelPanel = () => panel.mock.calls[0][4]
const cuerpoAlPanel = () => panel.mock.calls[0][1] as any

const sugerido = (id: string, extra: Record<string, unknown> = {}) =>
  ({
    id,
    tipo: id === PRODUCTO ? 'PRODUCT' : 'RAW_MATERIAL',
    nombre: id === PRODUCTO ? 'Refresco' : 'Harina',
    unidad: id === PRODUCTO ? 'PIECE' : 'KILOGRAM',
    costo: id === PRODUCTO ? 12 : 25,
    fuente: 'ARTICULO',
    ivaCompra: id === PRODUCTO ? 'IVA_16' : 'IVA_0',
    comprable: true,
    motivo: null,
    ...extra,
  }) as any

const ordenFresca = {
  id: 'po-1',
  venueId: VENUE,
  orderNumber: 'OC-001',
  status: 'DRAFT',
  orderDate: new Date('2026-12-09T18:00:00.000Z'),
  expectedDeliveryDate: null,
  receivedDate: null,
  supplier: { id: SUPPLIER, name: 'Proveedor' },
  subtotal: 100,
  taxAmount: 16,
  total: 116,
  notes: null,
  createdBy: 'staff-1',
  items: [],
  createdAt: new Date('2026-12-09T18:00:00.000Z'),
  updatedAt: new Date('2026-12-09T18:00:00.000Z'),
}

const nueva = (items: unknown[], extra: Record<string, unknown> = {}) =>
  createPurchaseOrder({
    venueId: VENUE,
    staffId: 'staff-1',
    operationId: LLAVE,
    supplierId: SUPPLIER,
    orderDate: '2026-12-09T18:00:00.000Z',
    items: items as never,
    ...extra,
  })
const vieja = (items: unknown[]) =>
  createPurchaseOrder({ venueId: VENUE, staffId: 'staff-1', supplierName: 'Proveedor', items: items as never })

beforeEach(() => {
  jest.clearAllMocks()
  panel.mockResolvedValue({ id: 'po-1' } as never)
  prismaMock.purchaseOrder.findFirst.mockResolvedValue(ordenFresca as never)
  // El mock compartido no trae el modelo de la llave (D51): se pone aquí, como en `purchaseOrder.ivaPorRenglon.test.ts`.
  prismaMock.purchaseOrderOperation = { findUnique: jest.fn().mockResolvedValue(null) }
  prismaMock.supplier.findFirst.mockResolvedValue({ id: SUPPLIER, name: 'Proveedor' } as never)
  sugeridos.mockImplementation((async (_db: unknown, _v: unknown, _s: unknown, ids: string[]) => ids.map(id => sugerido(id))) as never)
})

describe('alta de la tablet con el alta del panel', () => {
  it('un id de insumo va como insumo y uno de producto como producto: nunca nace un insumo sombra', async () => {
    sugeridos.mockResolvedValue([sugerido(INSUMO, { unidad: 'UNIT' }), sugerido(PRODUCTO)])
    await vieja([
      { id: INSUMO, quantity: 2, unitCostPesos: 30, unit: null },
      { id: PRODUCTO, quantity: 3, unitCostPesos: 10, unit: null },
    ])

    expect(cuerpoAlPanel().items).toEqual([
      expect.objectContaining({ rawMaterialId: INSUMO, quantityOrdered: 2, unitPrice: 30 }),
      expect.objectContaining({ productId: PRODUCTO, quantityOrdered: 3, unitPrice: 10 }),
    ])
    expect(cuerpoAlPanel().items[0].productId).toBeUndefined()
    expect(cuerpoAlPanel().items[1].rawMaterialId).toBeUndefined()
    expect(prismaMock.rawMaterial.create).not.toHaveBeenCalled()
  })

  it('un producto con receta se rechaza con el texto de la receta, sin llamar al panel', async () => {
    sugeridos.mockResolvedValue([
      sugerido(PRODUCTO, { nombre: 'Pan', comprable: false, motivo: '"Pan" se prepara con receta: compra sus insumos, no el producto.' }),
    ])

    await expect(vieja([{ id: PRODUCTO, quantity: 1, unitCostPesos: 10, unit: null }])).rejects.toMatchObject({
      statusCode: 400,
      message: '"Pan" se prepara con receta: compra sus insumos, no el producto.',
    })
    expect(panel).not.toHaveBeenCalled()
  })

  it('un id que no es de la sucursal da el 400 de hoy, sin crear proveedor ni orden', async () => {
    sugeridos.mockResolvedValue([])
    prismaMock.supplier.findFirst.mockResolvedValue(null)

    await expect(vieja([{ id: 'clotro0000000000000000001', quantity: 1, unitCostPesos: 10, unit: null }])).rejects.toMatchObject({
      statusCode: 400,
    })
    expect(prismaMock.supplier.create).not.toHaveBeenCalled()
    expect(panel).not.toHaveBeenCalled()
  })

  it('contrato nuevo: llama al panel con la llave, en borrador, sin correo, rechazando unidades que no cuadran y con el IVA enviado', async () => {
    await nueva([{ id: INSUMO, tipo: 'RAW_MATERIAL', quantity: 4, unitCostPesos: 22.5, unit: 'KILOGRAM', ivaCompra: 'EXENTO' }])

    expect(panel).toHaveBeenCalledWith(
      VENUE,
      expect.objectContaining({
        operationId: LLAVE,
        status: 'DRAFT',
        supplierId: SUPPLIER,
        orderDate: '2026-12-09T18:00:00.000Z',
        items: [{ rawMaterialId: INSUMO, quantityOrdered: 4, unit: 'KILOGRAM', unitPrice: 22.5, ivaCompra: 'EXENTO' }],
      }),
      'staff-1',
      'internal',
      { rechazarUnidadIncompatible: true, correoAlProveedor: false, fuente: 'MOBILE' },
    )
  })

  it('contrato nuevo con la llave ya guardada: no revisa el catálogo (un producto ya archivado no da 400) y manda el mismo cuerpo', async () => {
    const renglon = { id: PRODUCTO, tipo: 'PRODUCT', quantity: 1, unitCostPesos: 12, unit: 'PIECE', ivaCompra: 'IVA_16' }
    await nueva([renglon])
    const primerCuerpo = cuerpoAlPanel()

    panel.mockClear()
    sugeridos.mockClear()
    sugeridos.mockResolvedValue([]) // el producto ya no está
    prismaMock.purchaseOrderOperation.findUnique.mockResolvedValue({ venueId: VENUE } as never)
    await nueva([renglon])

    expect(sugeridos).not.toHaveBeenCalled()
    expect(cuerpoAlPanel()).toEqual(primerCuerpo)
  })

  it('contrato viejo sin costo: usa el sugerido; sin sugerido, $0; la unidad que falta es la del artículo; sin correo', async () => {
    sugeridos.mockResolvedValue([sugerido(INSUMO, { unidad: 'UNIT' }), sugerido(PRODUCTO, { costo: null })])

    await vieja([
      { id: INSUMO, quantity: 1, unitCostPesos: null, unit: null },
      { id: PRODUCTO, quantity: 1, unitCostPesos: null, unit: null },
    ])

    expect(cuerpoAlPanel().items).toEqual([
      expect.objectContaining({ rawMaterialId: INSUMO, unitPrice: 25, unit: 'UNIT', ivaCompra: 'IVA_0' }),
      expect.objectContaining({ productId: PRODUCTO, unitPrice: 0, unit: 'PIECE', ivaCompra: 'IVA_16' }),
    ])
    expect(cuerpoAlPanel().operationId).toBeUndefined()
    expect(cuerpoAlPanel().status).toBe('DRAFT')
    expect(opcionesDelPanel()).toEqual({ rechazarUnidadIncompatible: true, correoAlProveedor: false, fuente: 'MOBILE' })
  })

  // La tablet vieja no enseña ni manda la unidad: «2» pensando en 2 bolsas entraba como 2 kg (Codex, antes de publicar, r2 #1).
  it.each(['KILOGRAM', 'LITER', 'METER', 'BOX', 'DOZEN'])(
    'contrato viejo sin unidad y el producto se lleva en %s: 400 con la salida, sin proveedor ni orden',
    async unidad => {
      sugeridos.mockResolvedValue([sugerido(PRODUCTO, { nombre: 'Queso', unidad })])
      prismaMock.supplier.findFirst.mockResolvedValue(null)

      await expect(vieja([{ id: PRODUCTO, quantity: 2, unitCostPesos: null, unit: null }])).rejects.toMatchObject({
        statusCode: 400,
        message: '"Queso" no se lleva por pieza y esta versión de la app no dice la unidad. Actualiza la app o haz la orden en el panel.',
      })
      expect(prismaMock.supplier.create).not.toHaveBeenCalled()
      expect(panel).not.toHaveBeenCalled()
    },
  )

  it('contrato viejo que sí dice la unidad: el producto en kilos se pide en kilos, como siempre', async () => {
    sugeridos.mockResolvedValue([sugerido(PRODUCTO, { nombre: 'Queso', unidad: 'KILOGRAM' })])

    await vieja([{ id: PRODUCTO, quantity: 2, unitCostPesos: null, unit: 'KILOGRAM' }])

    expect(cuerpoAlPanel().items).toEqual([expect.objectContaining({ productId: PRODUCTO, quantityOrdered: 2, unit: 'KILOGRAM' })])
  })

  it('contrato viejo con un proveedor nuevo: lo crea sólo después de revisar los renglones', async () => {
    prismaMock.supplier.findFirst.mockResolvedValue(null)
    prismaMock.supplier.create.mockResolvedValue({ id: 'clsuppliernuevo0000000001', name: 'Nuevo' } as never)

    await vieja([{ id: INSUMO, quantity: 1, unitCostPesos: 10, unit: 'KILOGRAM' }])

    expect(sugeridos).toHaveBeenCalledWith(expect.anything(), VENUE, null, [INSUMO])
    expect(cuerpoAlPanel().supplierId).toBe('clsuppliernuevo0000000001')
  })

  it('la respuesta sale de la orden recién leída, no del valor que devolvió el panel', async () => {
    const r = await nueva([{ id: INSUMO, tipo: 'RAW_MATERIAL', quantity: 1, unitCostPesos: 10, unit: 'KILOGRAM', ivaCompra: 'IVA_0' }])

    expect(prismaMock.purchaseOrder.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'po-1', venueId: VENUE } }))
    expect(r).toMatchObject({ id: 'po-1', orderNumber: 'OC-001', total: 11600 })
    // Codex r8 #11: la comisión viaja en centavos como los demás; sin comisión, 0.
    expect(r).toMatchObject({ commission: 0 })
    prismaMock.purchaseOrder.findFirst.mockResolvedValue({ ...ordenFresca, total: 119, commission: 3 } as never)
    const conComision = await nueva([
      { id: INSUMO, tipo: 'RAW_MATERIAL', quantity: 1, unitCostPesos: 10, unit: 'KILOGRAM', ivaCompra: 'IVA_0' },
    ])
    expect(conComision).toMatchObject({ total: 11900, commission: 300 })
  })

  it('cada renglón de la respuesta dice su presentación, su factor y su IVA de compra (null si no los tiene)', async () => {
    const renglon = (extra: Record<string, unknown>) => ({
      id: 'poi-1',
      rawMaterialId: INSUMO,
      productId: null,
      rawMaterial: { name: 'Harina', sku: null },
      quantityOrdered: 2,
      quantityReceived: 0,
      unitPrice: 10,
      total: 20,
      unit: 'KILOGRAM',
      receiveStatus: null,
      notes: null,
      ...extra,
    })
    prismaMock.purchaseOrder.findFirst.mockResolvedValue({
      ...ordenFresca,
      items: [
        renglon({ presentationName: 'Costal 25 kg', presentationFactor: new Decimal('25.000000'), ivaCompra: 'IVA_0' }),
        renglon({ id: 'poi-2', presentationName: null, presentationFactor: null, ivaCompra: null }),
      ],
    } as never)

    const r = await nueva([{ id: INSUMO, tipo: 'RAW_MATERIAL', quantity: 2, unitCostPesos: 10, unit: 'KILOGRAM', ivaCompra: 'IVA_0' }])

    expect(r.items[0]).toMatchObject({ presentationName: 'Costal 25 kg', presentationFactor: 25, ivaCompra: 'IVA_0' })
    expect(r.items[1]).toMatchObject({ presentationName: null, presentationFactor: null, ivaCompra: null })
  })
})

describe('esquema del contrato nuevo', () => {
  const base = (item: Record<string, unknown>) => ({
    operationId: LLAVE,
    supplierId: SUPPLIER,
    orderDate: '2026-12-09T18:00:00.000Z',
    items: [{ rawMaterialId: INSUMO, quantity: 1, unitCost: 10, unit: 'KILOGRAM', ivaCompra: 'IVA_16', ...item }],
  })
  const error = (item: Record<string, unknown>) => {
    const r = CrearOrdenDeLaTabletSchema.safeParse(base(item))
    return r.success ? null : r.error.issues[0].message
  }

  it.each([
    [{ quantity: 2.5 }, 'La cantidad debe ser entera.'],
    [{ quantity: 1_000_000 }, 'La cantidad es demasiado grande.'],
    [{ rawMaterialId: undefined, productId: PRODUCTO, unitCost: 0.004 }, 'El costo de un producto lleva a lo más 2 decimales.'],
    [{ unitCost: 0.123456789 }, 'El costo admite a lo más 8 decimales.'],
    [{ ivaCompra: 'IVA_8' }, 'El IVA de compra debe ser 16 %, Tasa 0 % o Exento.'],
    [{ productId: PRODUCTO }, 'Cada renglón debe indicar un insumo o un producto.'],
  ])('%j → «%s»', (item, mensaje) => {
    expect(error(item)).toBe(mensaje)
  })

  it.each([[{ unitCost: 0.004 }], [{ unitCost: 0.00000001 }], [{ quantity: 999_999 }]])('%j pasa en un insumo', item => {
    expect(error(item)).toBeNull()
  })
})
