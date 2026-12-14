/**
 * D8 (hz:b269897f:D8, spec §5.1 y §5.2): el alta de la tablet va SIEMPRE por renglón. La tablet no manda IVA: cada renglón toma el
 * `ivaCompra` del insumo al que apunta, y el insumo sombra que nace de un producto toma el IVA de venta del producto, traducido.
 */
import { prismaMock } from '../../../__helpers__/setup'
import { createPurchaseOrder } from '@/services/mobile/purchase-order.mobile.service'
import { logAction } from '@/services/dashboard/activity-log.service'

jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/communication/sockets', () => ({ broadcastPurchaseOrder: jest.fn() }))

const VENUE = 'venue-1'
const PRODUCTO = 'clproducto0000000000001'
const SOMBRA = 'clrawmaterial00000000001'

// 1 pieza × $100 (la tablet manda centavos).
const renglon = (extra: Record<string, unknown> = {}) => ({
  rawMaterialId: PRODUCTO,
  quantity: 1,
  unitPrice: 10000,
  unit: 'PIECE',
  ...extra,
})
const crear = (items: unknown[]) =>
  createPurchaseOrder({ venueId: VENUE, staffId: 'staff-1', supplierName: 'Proveedor', items: items as never })
const crearConExtras = () =>
  createPurchaseOrder({
    venueId: VENUE,
    staffId: 'staff-1',
    supplierName: 'Proveedor',
    items: [renglon()],
    taxRate: 0,
    ivaCompra: 'EXENTO',
  } as never)
const dato = () => prismaMock.purchaseOrder.create.mock.calls[0][0].data as any
const renglonesGuardados = () => (dato().items.create as any[]).map(i => i.ivaCompra)

// El producto sin sombra todavía (`sombraDeAntes` = ya existe una ligada por SKU).
function producto(ivaTratamiento: string, sombraDeAntes: { ivaCompra: string } | null = null) {
  prismaMock.rawMaterial.findFirst.mockImplementation((async (args: any) => {
    if (args.where.id) return null // no es un insumo: es un producto
    return sombraDeAntes ? { id: SOMBRA, unit: 'PIECE' } : null // la búsqueda por SKU
  }) as never)
  prismaMock.product.findFirst.mockResolvedValue({ id: PRODUCTO, name: 'Refresco', sku: 'REF-1', ivaTratamiento } as never)
  prismaMock.rawMaterial.create.mockResolvedValue({ id: SOMBRA } as never)
  // `ivaDeCompraDe` lee el IVA del insumo ya resuelto (una sombra recién creada lleva el suyo).
  prismaMock.rawMaterial.findMany.mockImplementation((async () => [
    { id: SOMBRA, ivaCompra: sombraDeAntes?.ivaCompra ?? prismaMock.rawMaterial.create.mock.calls[0]?.[0]?.data?.ivaCompra },
  ]) as never)
}

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.supplier.findFirst.mockResolvedValue({ id: 'sup-1', name: 'Proveedor' } as never)
  prismaMock.$executeRaw.mockResolvedValue(0 as never)
  prismaMock.purchaseOrder.create.mockResolvedValue({
    id: 'po-1',
    orderNumber: 'PO-1',
    orderDate: new Date(),
    createdAt: new Date(),
    updatedAt: new Date(),
    items: [],
  } as never)
})

describe('D8 · alta de la tablet por renglón', () => {
  it('producto IVA_0 ya ligado a una sombra IVA_16 de antes: el renglón es IVA_16 (el del insumo al que apunta), IVA $16', async () => {
    producto('IVA_0', { ivaCompra: 'IVA_16' })
    await crear([renglon()])
    expect(prismaMock.rawMaterial.create).not.toHaveBeenCalled()
    expect(renglonesGuardados()).toEqual(['IVA_16'])
    expect(dato().taxAmount.toFixed(2)).toBe('16.00')
  })

  it('sombra nueva de un producto IVA_0 a $100: nace IVA_0, IVA $0, total $100', async () => {
    producto('IVA_0')
    await crear([renglon()])
    expect(prismaMock.rawMaterial.create.mock.calls[0][0].data).toMatchObject({ ivaCompra: 'IVA_0' })
    expect(renglonesGuardados()).toEqual(['IVA_0'])
    expect([dato().subtotal, dato().taxAmount, dato().total].map(v => v.toFixed(2))).toEqual(['100.00', '0.00', '100.00'])
  })

  it('sombra nueva de un producto IVA_16 a $100: IVA $16 exacto en Decimal, total $116, tasa 0.16', async () => {
    producto('IVA_16')
    await crear([renglon()])
    expect(prismaMock.rawMaterial.create.mock.calls[0][0].data).toMatchObject({ ivaCompra: 'IVA_16' })
    expect(dato().taxAmount.toFixed(2)).toBe('16.00')
    expect(dato().total.toFixed(2)).toBe('116.00')
    expect(dato().taxRate.toFixed(4)).toBe('0.1600')
  })

  it('S2: la sombra nueva deja RAW_MATERIAL_CREATED con quién, el IVA con que nació y su origen', async () => {
    producto('IVA_0')
    prismaMock.rawMaterial.create.mockResolvedValue({ id: SOMBRA, ivaCompra: 'IVA_0' } as never)
    await crear([renglon()])
    const ev = (logAction as jest.Mock).mock.calls.map(c => c[0]).find(e => e.action === 'RAW_MATERIAL_CREATED')
    expect(ev).toMatchObject({
      venueId: VENUE,
      staffId: 'staff-1',
      entity: 'RawMaterial',
      entityId: SOMBRA,
      data: { name: 'Refresco', ivaCompra: 'IVA_0', source: 'mobile-purchase-order' },
    })
  })

  it('S2: una sombra que ya existía (se reusa) no deja RAW_MATERIAL_CREATED', async () => {
    producto('IVA_0', { ivaCompra: 'IVA_16' })
    await crear([renglon()])
    const acciones = (logAction as jest.Mock).mock.calls.map(c => c[0].action)
    expect(acciones).not.toContain('RAW_MATERIAL_CREATED')
  })

  it('sombra nueva de un producto EXENTO: nace EXENTO', async () => {
    producto('EXENTO')
    await crear([renglon()])
    expect(prismaMock.rawMaterial.create.mock.calls[0][0].data).toMatchObject({ ivaCompra: 'EXENTO' })
    expect(renglonesGuardados()).toEqual(['EXENTO'])
    expect(dato().taxAmount.toFixed(2)).toBe('0.00')
  })

  it('renglones a $0: IVA $0 y tasa de cabecera 0.16 (la mayor presente)', async () => {
    producto('IVA_16')
    await crear([renglon({ unitPrice: 0 })])
    expect(dato().taxAmount.toFixed(2)).toBe('0.00')
    expect(dato().taxRate.toFixed(4)).toBe('0.1600')
  })

  it('un insumo borrado (deletedAt) no se resuelve: 400 «sin destino» y no se crea proveedor, insumo ni orden', async () => {
    prismaMock.supplier.findFirst.mockResolvedValue(null)
    // Con el filtro `deletedAt: null` el insumo borrado no aparece; el id tampoco es un producto de la sucursal.
    prismaMock.rawMaterial.findFirst.mockImplementation((async (args: any) =>
      args.where.deletedAt === null ? null : { id: SOMBRA, unit: 'PIECE' }) as never)
    prismaMock.product.findFirst.mockResolvedValue(null)
    await expect(crear([renglon({ rawMaterialId: SOMBRA })])).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('no corresponden a ningún insumo ni producto de esta sucursal'),
    })
    expect(prismaMock.supplier.create).not.toHaveBeenCalled()
    expect(prismaMock.rawMaterial.create).not.toHaveBeenCalled()
    expect(prismaMock.purchaseOrder.create).not.toHaveBeenCalled()
  })

  // Un solo alta por prueba: `dato()` lee la primera (y única) llamada a `purchaseOrder.create`.
  it('un ivaCompra en el renglón que mande la tablet se ignora: toma el IVA de su insumo', async () => {
    producto('IVA_0', { ivaCompra: 'IVA_16' })
    await crear([renglon({ ivaCompra: 'EXENTO' })])
    expect(renglonesGuardados()).toEqual(['IVA_16'])
    expect(dato().taxAmount.toFixed(2)).toBe('16.00')
  })

  it('un taxRate o un ivaCompra en los parámetros que mande la tablet se ignora: IVA del insumo y tasa derivada', async () => {
    producto('IVA_0', { ivaCompra: 'IVA_16' })
    await crearConExtras()
    expect(prismaMock.purchaseOrder.create).toHaveBeenCalledTimes(1)
    expect(renglonesGuardados()).toEqual(['IVA_16'])
    expect(dato().taxAmount.toFixed(2)).toBe('16.00')
    expect(dato().taxRate.toFixed(4)).toBe('0.1600')
  })
})
