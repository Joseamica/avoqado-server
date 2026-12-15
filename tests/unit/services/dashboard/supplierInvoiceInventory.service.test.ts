import { Decimal } from '@prisma/client/runtime/library'
import { prismaMock } from '@tests/__helpers__/setup'

const applyReceive = jest.fn()
jest.mock('@/services/dashboard/purchaseOrder.service', () => ({
  ...jest.requireActual('@/services/dashboard/purchaseOrder.service'),
  applyItemReceiveStatusInTx: (...args: unknown[]) => applyReceive(...args),
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

import { previewSupplierInvoiceInventory, confirmSupplierInvoiceInventory } from '@/services/dashboard/supplierInvoiceInventory.service'

const dec = (n: number) => new Decimal(n)
const invoice = () => ({
  id: 'inv',
  venueId: 'venue',
  uuid: 'UUID-1',
  supplierId: 'supplier',
  emisorRfc: 'AAA010101AAA',
  emisorNombre: 'Proveedor',
  currency: 'MXN',
  cfdiType: 'I' as string | null,
  subtotalCents: 100000,
  descuentoCents: 10000,
  ivaCents: 14400,
  iepsCents: 0,
  totalCents: 104400,
  inventoryPreparedAt: null,
  inventoryReceivedAt: null,
  purchaseOrderId: null,
  purchaseOrder: null,
  supplier: { id: 'supplier', venueId: 'venue', name: 'Proveedor', taxId: 'AAA010101AAA', active: true, deletedAt: null },
  lines: [
    {
      id: 'line',
      cantidad: dec(3),
      importeCents: 100000,
      descuentoCents: 10000,
      iepsCents: 0,
      rawMaterialId: 'raw',
      productId: null,
      purchaseUnit: 'KILOGRAM',
      presentationName: null,
      claveUnidad: 'KGM',
      descripcion: 'Harina',
      rawMaterial: { id: 'raw', venueId: 'venue', name: 'Harina', unit: 'GRAM', active: true, currentStock: dec(0) },
      product: null,
    },
  ],
})

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.purchaseOrderInvoice.findFirst.mockResolvedValue(invoice())
  prismaMock.purchaseOrderInvoice.updateMany.mockResolvedValue({ count: 1 })
  prismaMock.purchaseOrder.updateMany.mockResolvedValue({ count: 1 })
  prismaMock.rawMaterialPresentation.findMany.mockResolvedValue([])
  prismaMock.supplier.findMany.mockResolvedValue([])
  prismaMock.supplier.findFirst.mockResolvedValue(null)
  prismaMock.supplier.create.mockImplementation(async ({ data }: any) => ({ id: 'auto-supplier', ...data }))
  prismaMock.purchaseOrder.create.mockImplementation(async ({ data }: any) => ({
    id: 'po',
    ...data,
    items: [{ id: 'item', ...data.items.create[0] }],
  }))
  prismaMock.purchaseOrderInvoiceLine.update.mockResolvedValue({})
  applyReceive.mockResolvedValue(undefined)
})

describe('XML a inventario: nueva recepción', () => {
  it('convierte kilos a gramos y calcula el costo neto, descontando el descuento y dejando fuera IVA', async () => {
    const p = await previewSupplierInvoiceInventory('venue', 'inv')
    expect(p.action).toBe('PREPARE')
    expect(p.lines[0]).toMatchObject({ quantity: '3', baseQuantity: '3000', netAmount: '900', baseUnitCost: '0.3' })
    expect(p.total).toBe('1044')
  })

  // hz:ca369b5a:D1: el costo por unidad se guarda con 8 decimales; con 4, $1,000 ÷ 3 kg en gramos quedaba en $0.3333/g.
  it('💰 $1,000 por 3 kg: $333.33333333 el kilo y $0.33333333 el gramo (8 decimales, no 4)', async () => {
    const inv = invoice()
    Object.assign(inv, { subtotalCents: 110000, ivaCents: 16000, totalCents: 116000 })
    inv.lines[0].importeCents = 110000
    prismaMock.purchaseOrderInvoice.findFirst.mockResolvedValue(inv)
    const p = await previewSupplierInvoiceInventory('venue', 'inv')
    expect(p.lines[0]).toMatchObject({ costAmount: '1000', unitPrice: '333.33333333', baseUnitCost: '0.33333333' })
  })

  it('usa el factor de la presentación, no toma una caja como un kilo', async () => {
    const inv = invoice()
    inv.lines[0].presentationName = 'caja' as any
    prismaMock.purchaseOrderInvoice.findFirst.mockResolvedValue(inv)
    prismaMock.rawMaterialPresentation.findMany.mockResolvedValue([{ rawMaterialId: 'raw', name: 'caja', factorToBase: dec(12000) }])
    const p = await previewSupplierInvoiceInventory('venue', 'inv')
    expect(p.lines[0].baseQuantity).toBe('36000')
    expect(p.lines[0].presentationFactor).toBe('12000')
  })

  it.each([
    [
      'sin identificar',
      (i: any) => {
        i.lines[0].rawMaterialId = null
        i.lines[0].rawMaterial = null
      },
    ],
    [
      'sin unidad',
      (i: any) => {
        i.lines[0].purchaseUnit = null
        i.lines[0].claveUnidad = 'XBX'
      },
    ],
    [
      'cantidad cero',
      (i: any) => {
        i.lines[0].cantidad = dec(0)
      },
    ],
    [
      'descuento excesivo',
      (i: any) => {
        i.lines[0].descuentoCents = 100001
      },
    ],
    [
      'moneda extranjera',
      (i: any) => {
        i.currency = 'USD'
      },
    ],
    [
      'renglones que no cuadran',
      (i: any) => {
        i.subtotalCents++
      },
    ],
  ])('bloquea %s antes de escribir', async (_name, mutate) => {
    const inv = invoice()
    mutate(inv)
    prismaMock.purchaseOrderInvoice.findFirst.mockResolvedValue(inv)
    await expect(previewSupplierInvoiceInventory('venue', 'inv')).rejects.toThrow()
    expect(prismaMock.purchaseOrder.create).not.toHaveBeenCalled()
  })

  it('prepara UNA orden pendiente de autorización, sin sumar inventario', async () => {
    const p = await previewSupplierInvoiceInventory('venue', 'inv')
    const result = await confirmSupplierInvoiceInventory('venue', 'inv', p.confirmationToken, 'staff')
    expect(result.status).toBe('PENDING_APPROVAL')
    expect(prismaMock.purchaseOrder.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'PENDING_APPROVAL', subtotal: dec(900), taxAmount: dec(144), total: dec(1044) }),
      }),
    )
    expect(applyReceive).not.toHaveBeenCalled()
  })

  it('rechaza una confirmación obsoleta si alguien cambió la unidad o presentación', async () => {
    const p = await previewSupplierInvoiceInventory('venue', 'inv')
    const inv = invoice()
    inv.lines[0].purchaseUnit = 'GRAM'
    prismaMock.purchaseOrderInvoice.findFirst.mockResolvedValue(inv)
    await expect(confirmSupplierInvoiceInventory('venue', 'inv', p.confirmationToken, 'staff')).rejects.toThrow(/revis|unidad/i)
    expect(prismaMock.purchaseOrder.create).not.toHaveBeenCalled()
  })

  it('una confirmación concurrente que pierde el reclamo no crea otra orden', async () => {
    const p = await previewSupplierInvoiceInventory('venue', 'inv')
    prismaMock.purchaseOrderInvoice.updateMany.mockResolvedValue({ count: 0 })
    await expect(confirmSupplierInvoiceInventory('venue', 'inv', p.confirmationToken, 'staff')).rejects.toThrow()
    expect(prismaMock.purchaseOrder.create).not.toHaveBeenCalled()
  })
})

describe('regresiones: orden y recepción existentes', () => {
  const prepared = (status: string) => {
    const inv: any = invoice()
    inv.inventoryPreparedAt = new Date('2026-10-05T18:00:00Z')
    inv.purchaseOrderId = 'po'
    inv.purchaseOrder = {
      id: 'po',
      status,
      orderNumber: 'XML-UUID-1',
      supplierId: 'supplier',
      subtotal: dec(900),
      total: dec(1044),
      taxAmount: dec(144),
      items: [
        {
          id: 'item',
          rawMaterialId: 'raw',
          productId: null,
          quantityOrdered: dec(3),
          quantityReceived: dec(0),
          unit: 'KILOGRAM',
          unitPrice: dec(300),
          total: dec(900),
          presentationName: null,
          presentationFactor: null,
        },
      ],
    }
    inv.lines[0].purchaseOrderItemId = 'item'
    return inv
  }

  it('una factura de una orden ordinaria, incluso parcial, nunca crea una entrada adicional', async () => {
    const inv = prepared('PARTIAL')
    inv.inventoryPreparedAt = null
    prismaMock.purchaseOrderInvoice.findFirst.mockResolvedValue(inv)
    await expect(previewSupplierInvoiceInventory('venue', 'inv')).rejects.toThrow(/orden/i)
  })

  it('una orden pendiente no se recibe por tener un XML', async () => {
    prismaMock.purchaseOrderInvoice.findFirst.mockResolvedValue(prepared('PENDING_APPROVAL'))
    await expect(previewSupplierInvoiceInventory('venue', 'inv')).rejects.toThrow(/autoriz/i)
    expect(applyReceive).not.toHaveBeenCalled()
  })

  it('recibe una orden autorizada mediante el mismo núcleo de inventario y la misma transacción', async () => {
    prismaMock.purchaseOrderInvoice.findFirst.mockResolvedValue(prepared('APPROVED'))
    const p = await previewSupplierInvoiceInventory('venue', 'inv')
    expect(p.action).toBe('RECEIVE')
    await confirmSupplierInvoiceInventory('venue', 'inv', p.confirmationToken, 'staff')
    expect(applyReceive).toHaveBeenCalledWith(
      prismaMock,
      'venue',
      'po',
      'item',
      expect.objectContaining({ receiveStatus: 'RECEIVED', quantityReceived: 3 }),
      'staff',
      expect.any(Array), // los asientos de la bitácora, que se escriben al confirmar (Codex D14 r6)
      expect.any(Set), // los insumos cuyo costo se movió: sus recetas se recalculan al confirmar (hz:a66e7173:D10)
      false, // el interruptor de los lotes con importe, leído una vez para la factura (hz:77bc0e80:D41)
    )
    expect(prismaMock.purchaseOrder.create).not.toHaveBeenCalled()
  })

  it('una factura ya recibida nunca vuelve a sumar', async () => {
    const inv = prepared('RECEIVED')
    inv.inventoryReceivedAt = new Date()
    prismaMock.purchaseOrderInvoice.findFirst.mockResolvedValue(inv)
    await expect(previewSupplierInvoiceInventory('venue', 'inv')).rejects.toThrow(/recibid/i)
    expect(applyReceive).not.toHaveBeenCalled()
  })

  // hz:ca369b5a:D1: una orden preparada antes del cambio guardó $333.3333 (4 decimales); el XML hoy da $333.33333333. Es la misma
  // orden: se recibe, no se rechaza como «modificada».
  it('una orden preparada con el precio a 4 decimales (antes de los 8) se sigue recibiendo', async () => {
    const inv = prepared('APPROVED')
    Object.assign(inv, { subtotalCents: 110000, ivaCents: 16000, totalCents: 116000 })
    inv.lines[0].importeCents = 110000
    Object.assign(inv.purchaseOrder, { subtotal: dec(1000), total: dec(1160), taxAmount: dec(160) })
    Object.assign(inv.purchaseOrder.items[0], { unitPrice: new Decimal('333.3333'), total: dec(1000) })
    prismaMock.purchaseOrderInvoice.findFirst.mockResolvedValue(inv)
    const p = await previewSupplierInvoiceInventory('venue', 'inv')
    expect(p.action).toBe('RECEIVE')
    // …pero no una que difiere más que ese redondeo
    inv.purchaseOrder.items[0].unitPrice = new Decimal('333.3334')
    await expect(previewSupplierInvoiceInventory('venue', 'inv')).rejects.toThrow(/modific/i)
  })

  // Codex D41 plan r5 #8: el lote nace del precio del renglón. Si se recibiera con el de 4 decimales, 200 kg de un CFDI a $0.0x/g
  // diferirían hasta $10 del importe del XML. Al recibirla, el renglón toma el precio de 8 decimales ANTES de sumar inventario.
  it('al recibir una orden preparada con 4 decimales, el renglón pasa al precio de 8 antes de sumar inventario', async () => {
    const inv = prepared('APPROVED')
    Object.assign(inv, { subtotalCents: 110000, ivaCents: 16000, totalCents: 116000 })
    inv.lines[0].importeCents = 110000
    Object.assign(inv.purchaseOrder, { subtotal: dec(1000), total: dec(1160), taxAmount: dec(160) })
    Object.assign(inv.purchaseOrder.items[0], { unitPrice: new Decimal('333.3333'), total: dec(1000) })
    prismaMock.purchaseOrderInvoice.findFirst.mockResolvedValue(inv)
    const orden: string[] = []
    prismaMock.purchaseOrderItem.updateMany.mockImplementation((async () => {
      orden.push('precio')
      return { count: 1 }
    }) as any)
    applyReceive.mockImplementation(async () => {
      orden.push('recibir')
    })

    const p = await previewSupplierInvoiceInventory('venue', 'inv')
    await confirmSupplierInvoiceInventory('venue', 'inv', p.confirmationToken, 'staff')

    expect(prismaMock.purchaseOrderItem.updateMany).toHaveBeenCalledWith({
      where: { id: 'item', purchaseOrderId: 'po', quantityReceived: 0, unitPrice: new Decimal('333.3333') },
      data: { unitPrice: new Decimal('333.33333333') },
    })
    expect(orden).toEqual(['precio', 'recibir'])
  })

  it('una orden que ya trae el precio de 8 decimales se recibe sin reescribir su renglón', async () => {
    prismaMock.purchaseOrderInvoice.findFirst.mockResolvedValue(prepared('APPROVED'))
    const p = await previewSupplierInvoiceInventory('venue', 'inv')
    await confirmSupplierInvoiceInventory('venue', 'inv', p.confirmationToken, 'staff')
    expect(prismaMock.purchaseOrderItem.updateMany).not.toHaveBeenCalled()
    expect(applyReceive).toHaveBeenCalledTimes(1)
  })

  // Codex D1 código r2 #1: el precio viejo se redondeaba a 4 desde el cociente EXACTO. $150.98 ÷ 10,099 = 0.014949995… daba
  // 0.0149; redondeado desde el de 8 (0.01495000) daría 0.0150 y la orden intacta saldría «modificada».
  it('una orden de 4 decimales cuyo precio está en el borde del redondeo también se recibe', async () => {
    const inv = prepared('APPROVED')
    Object.assign(inv, { subtotalCents: 15098, descuentoCents: 0, ivaCents: 0, totalCents: 15098 })
    Object.assign(inv.lines[0], { importeCents: 15098, descuentoCents: 0, cantidad: dec(10099) })
    Object.assign(inv.purchaseOrder, { subtotal: dec(150.98), total: dec(150.98), taxAmount: dec(0) })
    Object.assign(inv.purchaseOrder.items[0], { unitPrice: new Decimal('0.0149'), total: dec(150.98), quantityOrdered: dec(10099) })
    prismaMock.purchaseOrderInvoice.findFirst.mockResolvedValue(inv)
    const p = await previewSupplierInvoiceInventory('venue', 'inv')
    expect(p.action).toBe('RECEIVE')
  })

  it('no recibe una orden modificada después de preparar el XML', async () => {
    const inv = prepared('APPROVED')
    inv.purchaseOrder.items[0].unitPrice = dec(301)
    prismaMock.purchaseOrderInvoice.findFirst.mockResolvedValue(inv)
    await expect(previewSupplierInvoiceInventory('venue', 'inv')).rejects.toThrow(/modific/i)
  })

  it.each([
    ['supplierId', 'otro-proveedor'],
    ['subtotal', dec(901)],
    ['total', dec(1045)],
    ['taxAmount', dec(145)],
  ])('bloquea una orden si cambió %s, incluso con un token de revisión anterior', async (field, value) => {
    const inv = prepared('APPROVED')
    prismaMock.purchaseOrderInvoice.findFirst.mockResolvedValue(inv)
    const review = await previewSupplierInvoiceInventory('venue', 'inv')
    inv.purchaseOrder[field as string] = value
    await expect(previewSupplierInvoiceInventory('venue', 'inv')).rejects.toThrow(/modific/i)
    await expect(confirmSupplierInvoiceInventory('venue', 'inv', review.confirmationToken, 'staff')).rejects.toThrow(/modific/i)
    expect(applyReceive).not.toHaveBeenCalled()
    expect(prismaMock.purchaseOrderInvoice.updateMany).not.toHaveBeenCalled()
  })
})

describe('unidades y dinero inválidos', () => {
  it('una unidad conocida del XML no puede cambiarse sin presentación explícita', async () => {
    const inv = invoice()
    inv.lines[0].purchaseUnit = 'GRAM'
    prismaMock.purchaseOrderInvoice.findFirst.mockResolvedValue(inv)
    await expect(previewSupplierInvoiceInventory('venue', 'inv')).rejects.toThrow(/unidad/i)
  })
  it('valida el total del XML antes de crear una compra', async () => {
    const inv = invoice()
    inv.totalCents = -1
    prismaMock.purchaseOrderInvoice.findFirst.mockResolvedValue(inv)
    await expect(previewSupplierInvoiceInventory('venue', 'inv')).rejects.toThrow(/importe|total/i)
  })
  it('incluye IEPS sólo cuando se elige y exige el desglose completo', async () => {
    const inv = invoice()
    inv.iepsCents = 8000
    inv.lines[0].iepsCents = 8000
    inv.totalCents += 8000
    prismaMock.purchaseOrderInvoice.findFirst.mockResolvedValue(inv)
    expect((await previewSupplierInvoiceInventory('venue', 'inv')).subtotal).toBe('900')
    expect((await previewSupplierInvoiceInventory('venue', 'inv', true)).subtotal).toBe('980')
    inv.lines[0].iepsCents = 0
    await expect(previewSupplierInvoiceInventory('venue', 'inv', true)).rejects.toThrow(/IEPS/i)
  })
  it('no toma un artículo de otro negocio aunque la relación exista', async () => {
    const inv: any = invoice()
    inv.lines[0].rawMaterial.venueId = 'other'
    prismaMock.purchaseOrderInvoice.findFirst.mockResolvedValue(inv)
    await expect(previewSupplierInvoiceInventory('venue', 'inv')).rejects.toThrow(/negocio/i)
  })
})

it('cajas sin una presentación explícita nunca se convierten por una unidad elegida a mano', async () => {
  const inv = invoice()
  inv.lines[0].claveUnidad = 'XBX'
  inv.lines[0].purchaseUnit = 'GRAM'
  prismaMock.purchaseOrderInvoice.findFirst.mockResolvedValue(inv)
  await expect(previewSupplierInvoiceInventory('venue', 'inv')).rejects.toThrow(/presentación/i)
})

// Las notas de crédito también tienen cantidades positivas: eso no es una entrada de mercancía.
it.each(['E', 'P', 'T', 'N', '', null])('no prepara inventario para CFDI tipo %s', async cfdiType => {
  const inv = invoice()
  inv.cfdiType = cfdiType
  prismaMock.purchaseOrderInvoice.findFirst.mockResolvedValue(inv)
  await expect(previewSupplierInvoiceInventory('venue', 'inv')).rejects.toThrow(/tipo I|ingreso/i)
  expect(prismaMock.purchaseOrder.create).not.toHaveBeenCalled()
  expect(applyReceive).not.toHaveBeenCalled()
})

it('no prepara una compra con una relación de proveedor de otro negocio', async () => {
  const inv = invoice()
  inv.supplier.venueId = 'otro-negocio'
  prismaMock.purchaseOrderInvoice.findFirst.mockResolvedValue(inv)
  await expect(previewSupplierInvoiceInventory('venue', 'inv')).rejects.toThrow(/proveedor/)
  expect(prismaMock.purchaseOrder.create).not.toHaveBeenCalled()
})

describe('proveedor automático desde el XML', () => {
  const unknown = () => ({ ...invoice(), supplierId: null, supplier: null })

  it('la revisión anuncia el alta sin escribir; confirmar crea proveedor y compra juntos, sin stock', async () => {
    prismaMock.purchaseOrderInvoice.findFirst.mockResolvedValue(unknown())
    const review = await previewSupplierInvoiceInventory('venue', 'inv')
    expect(review).toMatchObject({ supplier: 'Proveedor', supplierId: null, supplierRfc: 'AAA010101AAA', supplierWillBeCreated: true })
    expect(prismaMock.supplier.create).not.toHaveBeenCalled()
    await confirmSupplierInvoiceInventory('venue', 'inv', review.confirmationToken, 'staff')
    expect(prismaMock.supplier.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ venueId: 'venue', name: 'Proveedor', taxId: 'AAA010101AAA' }),
    })
    expect(prismaMock.purchaseOrder.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ supplierId: 'auto-supplier', status: 'PENDING_APPROVAL' }) }),
    )
    expect(applyReceive).not.toHaveBeenCalled()
  })

  it('reutiliza el proveedor por RFC, aunque su nombre comercial difiera del XML', async () => {
    prismaMock.purchaseOrderInvoice.findFirst.mockResolvedValue(unknown())
    prismaMock.supplier.findMany.mockResolvedValue([{ ...invoice().supplier, name: 'Nombre comercial' }])
    const review = await previewSupplierInvoiceInventory('venue', 'inv')
    expect(review).toMatchObject({ supplierId: 'supplier', supplier: 'Nombre comercial', supplierWillBeCreated: false })
    await confirmSupplierInvoiceInventory('venue', 'inv', review.confirmationToken, 'staff')
    expect(prismaMock.supplier.create).not.toHaveBeenCalled()
  })

  it.each([null, 'BBB010101BBB'])('no sobrescribe a un proveedor del mismo nombre con RFC %s', async taxId => {
    prismaMock.purchaseOrderInvoice.findFirst.mockResolvedValue(unknown())
    prismaMock.supplier.findFirst.mockImplementation(async ({ where }: any) =>
      where.name?.equals === 'Proveedor' ? { ...invoice().supplier, taxId } : null,
    )
    const review = await previewSupplierInvoiceInventory('venue', 'inv')
    expect(review.supplier).toBe('Proveedor (AAA010101AAA)')
    await confirmSupplierInvoiceInventory('venue', 'inv', review.confirmationToken, 'staff')
    expect(prismaMock.supplier.update).not.toHaveBeenCalled()
    expect(prismaMock.supplier.create).toHaveBeenCalledWith({ data: expect.objectContaining({ name: 'Proveedor (AAA010101AAA)' }) })
  })

  it.each([{ active: false }, { deletedAt: new Date() }])('no reactiva automáticamente a un proveedor dado de baja: %j', async fields => {
    prismaMock.purchaseOrderInvoice.findFirst.mockResolvedValue(unknown())
    prismaMock.supplier.findMany.mockResolvedValue([{ ...invoice().supplier, ...fields }])
    await expect(previewSupplierInvoiceInventory('venue', 'inv')).rejects.toThrow(/baja|Reactívalo/i)
    expect(prismaMock.supplier.create).not.toHaveBeenCalled()
  })

  it('un RFC ambiguo exige revisión y nunca elige un proveedor arbitrariamente', async () => {
    prismaMock.purchaseOrderInvoice.findFirst.mockResolvedValue(unknown())
    prismaMock.supplier.findMany.mockResolvedValue([invoice().supplier, { ...invoice().supplier, id: 'duplicate' }])
    await expect(previewSupplierInvoiceInventory('venue', 'inv')).rejects.toThrow(/varios|más de un/i)
    expect(prismaMock.supplier.create).not.toHaveBeenCalled()
  })

  it('otro XML que crea el proveedor entre revisión y confirmación obliga a revisar, sin duplicarlo', async () => {
    prismaMock.purchaseOrderInvoice.findFirst.mockResolvedValue(unknown())
    const review = await previewSupplierInvoiceInventory('venue', 'inv')
    prismaMock.supplier.findMany.mockResolvedValue([invoice().supplier])
    await expect(confirmSupplierInvoiceInventory('venue', 'inv', review.confirmationToken, 'staff')).rejects.toMatchObject({
      statusCode: 409,
    })
    expect(prismaMock.supplier.create).not.toHaveBeenCalled()
    expect(prismaMock.purchaseOrder.create).not.toHaveBeenCalled()
  })

  it.each([
    ['LTR', 'LITER', 'MILLILITER', '3000'],
    ['H87', 'PIECE', 'PIECE', '3'],
  ])('con proveedor nuevo conserva %s → %s y su cantidad base', async (sat, purchase, base, expected) => {
    const inv = unknown()
    inv.lines[0].claveUnidad = sat
    inv.lines[0].purchaseUnit = purchase
    inv.lines[0].rawMaterial.unit = base
    prismaMock.purchaseOrderInvoice.findFirst.mockResolvedValue(inv)
    const review = await previewSupplierInvoiceInventory('venue', 'inv')
    expect(review.lines[0]).toMatchObject({ baseQuantity: expected, baseUnit: base })
  })

  it.each(['XBX', 'XBG', 'ZZ', null])('no da de alta al proveedor si falta equivalencia explícita para %s', async claveUnidad => {
    const inv = unknown()
    inv.lines[0].claveUnidad = claveUnidad as any
    prismaMock.purchaseOrderInvoice.findFirst.mockResolvedValue(inv)
    await expect(confirmSupplierInvoiceInventory('venue', 'inv', 'a'.repeat(64), 'staff')).rejects.toThrow(/presentación/i)
    expect(prismaMock.supplier.create).not.toHaveBeenCalled()
    expect(prismaMock.purchaseOrderInvoice.updateMany).not.toHaveBeenCalled()
  })
})

// hz:b269897f:D1 · El XML timbrado del proveedor no se puede corregir: la conversión de unidad se redondea a los 3 decimales del
// inventario y el renglón vale exacto el importe del CFDI (nunca se recalcula con la cantidad redondeada). La cantidad del XML ya llega
// con 3 decimales (la carga y la columna no admiten más).
describe('XML cuya conversión da más de 3 decimales (hz:b269897f:D1)', () => {
  const conRenglon = (cambios: Record<string, unknown>, importeCents: number) => {
    const inv: any = invoice()
    Object.assign(inv.lines[0], cambios, { importeCents, descuentoCents: 0 })
    inv.subtotalCents = importeCents
    inv.descuentoCents = 0
    inv.ivaCents = 0
    inv.totalCents = importeCents
    prismaMock.purchaseOrderInvoice.findFirst.mockResolvedValue(inv)
  }
  const enKilos = { id: 'raw', venueId: 'venue', name: 'Harina', unit: 'KILOGRAM', active: true, currentStock: dec(0) }
  // La factura ya preparada y autorizada: la revisión es la de RECIBIR (antes de confirmar mete mercancía), no la de PREPARAR.
  const ligarAOrden = (inv: any) => {
    const costo = (l: any) => new Decimal(l.importeCents - l.descuentoCents).div(100)
    inv.inventoryPreparedAt = new Date('2026-12-07T18:00:00Z')
    inv.purchaseOrderId = 'po'
    const subtotal = inv.lines.reduce((acc: Decimal, l: any) => acc.add(costo(l)), new Decimal(0))
    const total = new Decimal(inv.totalCents).div(100)
    inv.purchaseOrder = {
      id: 'po',
      status: 'APPROVED',
      orderNumber: 'XML-UUID-1',
      supplierId: 'supplier',
      subtotal,
      total,
      taxAmount: total.sub(subtotal),
      items: inv.lines.map((l: any, i: number) => {
        l.purchaseOrderItemId = `item-${i + 1}`
        return {
          id: `item-${i + 1}`,
          rawMaterialId: l.rawMaterialId,
          productId: l.productId,
          quantityOrdered: l.cantidad,
          quantityReceived: dec(0),
          unit: l.purchaseUnit,
          unitPrice: costo(l).div(l.cantidad).toDecimalPlaces(8),
          total: costo(l),
          presentationName: null,
          presentationFactor: null,
        }
      }),
    }
    prismaMock.purchaseOrderInvoice.findFirst.mockResolvedValue(inv)
    return inv
  }

  it('125.5 g de un insumo en kilos: la conversión queda en 0.126 kg y el renglón vale lo del CFDI', async () => {
    conRenglon({ cantidad: dec(125.5), purchaseUnit: 'GRAM', claveUnidad: 'GRM', rawMaterial: enKilos }, 12550)
    const p = await previewSupplierInvoiceInventory('venue', 'inv')
    expect(p.lines[0]).toMatchObject({ quantity: '125.5', baseQuantity: '0.126', costAmount: '125.5', unitPrice: '1' })
    expect(new Decimal(p.lines[0].baseUnitCost).mul(p.lines[0].baseQuantity).toDecimalPlaces(2).toString()).toBe('125.5')
  })

  it('💰 1,000.4 g (1.0004 kg) a $1 el gramo: quedan 1.000 kg por $1,000.40, no por $1,000.00', async () => {
    conRenglon({ cantidad: dec(1000.4), purchaseUnit: 'GRAM', claveUnidad: 'GRM', rawMaterial: enKilos }, 100040)
    const p = await previewSupplierInvoiceInventory('venue', 'inv')
    expect(p.lines[0]).toMatchObject({ quantity: '1000.4', baseQuantity: '1', costAmount: '1000.4', baseUnitCost: '1000.4' })

    await confirmSupplierInvoiceInventory('venue', 'inv', p.confirmationToken, 'staff')
    const renglon = prismaMock.purchaseOrder.create.mock.calls[0][0].data.items.create[0]
    expect(renglon.quantityOrdered.toString()).toBe('1000.4')
    expect(renglon.total.toString()).toBe('1000.4')
  })

  it('🔴 0.5 g a $600 en un insumo en kilos se frena en la revisión: al confirmar serían $1,200,000 el kilo (Codex r2 #3)', async () => {
    conRenglon({ cantidad: dec(0.5), purchaseUnit: 'GRAM', claveUnidad: 'GRM', rawMaterial: enKilos }, 60000)
    await expect(previewSupplierInvoiceInventory('venue', 'inv')).rejects.toThrow(/El costo de "Harina" excede la precisión del inventario/)
  })

  it('🔴 una caja de 0.0005 kg a $600 se sigue frenando en la revisión, por su costo: serían $1,200,000 el kilo (Codex r1 #3)', async () => {
    conRenglon({ cantidad: dec(1), presentationName: 'caja', rawMaterial: enKilos }, 60000)
    prismaMock.rawMaterialPresentation.findMany.mockResolvedValue([{ rawMaterialId: 'raw', name: 'caja', factorToBase: dec(0.0005) }])
    await expect(previewSupplierInvoiceInventory('venue', 'inv')).rejects.toThrow(/El costo de "Harina" excede la precisión del inventario/)
  })

  // hz:2f62da98:D1: antes se rechazaba aquí, y la orden hecha a mano con la misma caja sí se recibía.
  it('💰 3 cajas de 21.9044 kg por $1,500: entran 65.713 kg y el renglón vale $1,500', async () => {
    conRenglon({ cantidad: dec(3), presentationName: 'caja', purchaseUnit: 'KILOGRAM', claveUnidad: 'XBX', rawMaterial: enKilos }, 150000)
    prismaMock.rawMaterialPresentation.findMany.mockResolvedValue([{ rawMaterialId: 'raw', name: 'caja', factorToBase: dec(21.9044) }])
    const p = await previewSupplierInvoiceInventory('venue', 'inv')
    expect(p.lines[0]).toMatchObject({
      quantity: '3',
      baseQuantity: '65.713',
      costAmount: '1500',
      unitPrice: '500',
      presentationFactor: '21.9044',
    })
  })

  // Codex r1 #6: el precio redondeado daba $999,999.9999 y pasaba; con lotes con importe, la entrada guarda el millón exacto y no cabe.
  it('🔴 un renglón de $1,000,000 se frena en la revisión aunque su precio redondeado dé un poco menos', async () => {
    conRenglon({ cantidad: dec(10089), presentationName: 'caja', rawMaterial: enKilos }, 100000000)
    prismaMock.rawMaterialPresentation.findMany.mockResolvedValue([{ rawMaterialId: 'raw', name: 'caja', factorToBase: dec(0.5004) }])
    await expect(previewSupplierInvoiceInventory('venue', 'inv')).rejects.toThrow(/El costo de "Harina" excede la precisión del inventario/)
  })

  it('una caja que al convertir queda en 0 se rechaza: no hay nada que meter', async () => {
    conRenglon({ cantidad: dec(1), presentationName: 'caja', rawMaterial: enKilos }, 100)
    prismaMock.rawMaterialPresentation.findMany.mockResolvedValue([{ rawMaterialId: 'raw', name: 'caja', factorToBase: dec(0.0004) }])
    await expect(previewSupplierInvoiceInventory('venue', 'inv')).rejects.toThrow(/La cantidad convertida de "Harina"/)
  })

  it('una conversión que redondea a 0 se sigue rechazando con «excede la precisión del inventario»', async () => {
    conRenglon({ cantidad: dec(0.4), purchaseUnit: 'GRAM', claveUnidad: 'GRM', rawMaterial: enKilos }, 100)
    await expect(previewSupplierInvoiceInventory('venue', 'inv')).rejects.toThrow(/excede la precisión del inventario/)
  })

  // r3 #6 y #7, r4 #8: «Revisar» calcula con la MISMA cuenta que el escritor al confirmar (`costosDeLaEntrada`): lo que pasa la revisión
  // no truena al confirmar con un 500 que revierte la entrada.
  it('🔴 300,500.001 g por $300,500 en un insumo en toneladas se frena: al confirmar el costo de compra sería $1,000,000 la tonelada', async () => {
    const enToneladas = { ...enKilos, unit: 'TON' }
    conRenglon({ cantidad: dec(300500.001), purchaseUnit: 'GRAM', claveUnidad: 'GRM', rawMaterial: enToneladas }, 30050000)
    await expect(previewSupplierInvoiceInventory('venue', 'inv')).rejects.toThrow(/El costo de "Harina" excede la precisión del inventario/)
  })

  it('💰 1,000,000.4 g a $1 el gramo en kilos se frena: el movimiento valdría $1,000,000.40 y su columna llega a $999,999.9999', async () => {
    conRenglon({ cantidad: dec(1000000.4), purchaseUnit: 'GRAM', claveUnidad: 'GRM', rawMaterial: enKilos }, 100000040)
    await expect(previewSupplierInvoiceInventory('venue', 'inv')).rejects.toThrow(/El costo de "Harina" excede la precisión del inventario/)
  })

  it('control: 999,999.9 g a $1 el gramo en kilos sí pasa la revisión', async () => {
    conRenglon({ cantidad: dec(999999.9), purchaseUnit: 'GRAM', claveUnidad: 'GRM', rawMaterial: enKilos }, 99999990)
    const p = await previewSupplierInvoiceInventory('venue', 'inv')
    expect(p.lines[0]).toMatchObject({ baseQuantity: '1000', costAmount: '999999.9' })
  })

  // Codex r6 #8: el tope del saldo es de RECIBIR. Preparar la compra no mete mercancía: se puede preparar hoy y recibir cuando quepa.
  it('🔴 dos conceptos de 600 g al mismo insumo con 999,000,000 mg: se pueden PREPARAR, y al RECIBIR se frena (r4 #8, r6 #8)', async () => {
    const enMiligramos = { ...enKilos, unit: 'MILLIGRAM', currentStock: dec(999000000) }
    conRenglon({ cantidad: dec(600), purchaseUnit: 'GRAM', claveUnidad: 'GRM', rawMaterial: enMiligramos }, 60000)
    await expect(previewSupplierInvoiceInventory('venue', 'inv')).resolves.toBeDefined()

    const inv: any = invoice()
    const concepto = { ...inv.lines[0], cantidad: dec(600), purchaseUnit: 'GRAM', claveUnidad: 'GRM', rawMaterial: enMiligramos }
    inv.lines = [
      { ...concepto, id: 'line-1', importeCents: 60000, descuentoCents: 0 },
      { ...concepto, id: 'line-2', importeCents: 60000, descuentoCents: 0 },
    ]
    Object.assign(inv, { subtotalCents: 120000, descuentoCents: 0, ivaCents: 0, totalCents: 120000 })
    prismaMock.purchaseOrderInvoice.findFirst.mockResolvedValue(inv)
    await expect(previewSupplierInvoiceInventory('venue', 'inv')).resolves.toMatchObject({ action: 'PREPARE' })

    ligarAOrden(inv)
    await expect(previewSupplierInvoiceInventory('venue', 'inv')).rejects.toThrow(/"Harina" excede la precisión del inventario/)
  })

  // Codex r5 #8: la mercancía de reventa suma al saldo de su `Inventory` con la cuenta de su escritor (lo recibido entra tal cual: la
  // unidad del XML es la del producto). Con 999,999,998 piezas, un concepto de 1 cabe; dos conceptos de 1 desbordarían la columna al
  // confirmar, así que la revisión los frena antes.
  it('🔴 reventa: dos conceptos de 1 pieza con 999,999,998 en el saldo se pueden PREPARAR, y al RECIBIR se frenan (r5 #8, r6 #8)', async () => {
    const producto = {
      id: 'prod',
      venueId: 'venue',
      name: 'Refresco',
      unit: 'PIECE',
      active: true,
      trackInventory: true,
      inventory: { currentStock: dec(999999998) },
    }
    const concepto = {
      ...invoice().lines[0],
      cantidad: dec(1),
      importeCents: 1000,
      descuentoCents: 0,
      rawMaterialId: null,
      rawMaterial: null,
      productId: 'prod',
      product: producto,
      purchaseUnit: 'PIECE',
      claveUnidad: 'H87',
      descripcion: 'Refresco',
    }
    const conConceptos = (n: number) => {
      const inv: any = invoice()
      inv.lines = Array.from({ length: n }, (_, i) => ({ ...concepto, id: `line-${i + 1}` }))
      Object.assign(inv, { subtotalCents: 1000 * n, descuentoCents: 0, ivaCents: 0, totalCents: 1000 * n })
      prismaMock.purchaseOrderInvoice.findFirst.mockResolvedValue(inv)
      return inv
    }

    conConceptos(1)
    await expect(previewSupplierInvoiceInventory('venue', 'inv')).resolves.toBeDefined()

    conConceptos(2)
    await expect(previewSupplierInvoiceInventory('venue', 'inv')).resolves.toMatchObject({ action: 'PREPARE' })

    ligarAOrden(conConceptos(2))
    await expect(previewSupplierInvoiceInventory('venue', 'inv')).rejects.toThrow(/"Refresco" excede la precisión del inventario/)
  })

  // Codex r6 #7: el escritor de reventa sólo recibe a un producto con su fila de inventario y que no lleva receta
  // (`applyProductItemReceiveStatusInTx`). La revisión de RECIBIR aplica el mismo filtro y el mismo texto: lo que pasa «Revisar» no
  // truena al confirmar.
  const reventaLigada = (cambios: Record<string, unknown>) => {
    const inv: any = invoice()
    inv.lines = [
      {
        ...inv.lines[0],
        cantidad: dec(2),
        importeCents: 2000,
        descuentoCents: 0,
        rawMaterialId: null,
        rawMaterial: null,
        productId: 'prod',
        product: {
          id: 'prod',
          venueId: 'venue',
          name: 'Refresco',
          unit: 'PIECE',
          active: true,
          trackInventory: true,
          inventoryMethod: null,
          inventory: { currentStock: dec(4) },
          ...cambios,
        },
        purchaseUnit: 'PIECE',
        claveUnidad: 'H87',
        descripcion: 'Refresco',
      },
    ]
    Object.assign(inv, { subtotalCents: 2000, descuentoCents: 0, ivaCents: 0, totalCents: 2000 })
    return ligarAOrden(inv)
  }

  it.each([
    ['pasó a inventario por receta', { inventoryMethod: 'RECIPE' }],
    ['no tiene su fila de inventario', { inventory: null }],
  ])('🔴 reventa: un producto que %s no pasa «Revisar» al recibir (r6 #7)', async (_caso, cambios) => {
    reventaLigada(cambios)
    await expect(previewSupplierInvoiceInventory('venue', 'inv')).rejects.toThrow(
      'El producto "Refresco" no tiene inventario inicializado en esta sucursal.',
    )
  })

  it('control: el mismo producto por pieza, con su fila, sí pasa «Revisar» al recibir', async () => {
    reventaLigada({})
    await expect(previewSupplierInvoiceInventory('venue', 'inv')).resolves.toMatchObject({ action: 'RECEIVE' })
  })
})
