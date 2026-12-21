/**
 * D41 · T0b (hz:77bc0e80:D41): una temperatura no es una cantidad de compra y un precio no es negativo.
 *
 * Hoy un renglón en °C de un insumo en °F pasa (las dos son temperaturas) y se convierte con desplazamiento: recibir 10 °C
 * sube 50 °F y «No recibido» baja a 0 °C = 32 °F, así que quedan 32 unidades que nadie consumió. Y el móvil guarda un
 * precio negativo (`total = precio × cantidad`), que después una recepción valoraría en negativo.
 *
 * Se cierra en cada puerta por donde nace un renglón: el esquema del panel (crear y editar), el servicio del panel (por
 * donde entra también el chatbot, que no pasa por el esquema) y la creación del móvil. La recepción, en sus dos
 * conversiones, tiene su prueba junto a las demás de recepción.
 */

import { Decimal } from '@prisma/client/runtime/library'
import { prismaMock } from '../../../__helpers__/setup'
import { CreatePurchaseOrderSchema, UpdatePurchaseOrderSchema } from '@/schemas/dashboard/inventory.schema'
import { createPurchaseOrder } from '@/services/dashboard/purchaseOrder.service'
import { createPurchaseOrder as createPurchaseOrderMovil } from '@/services/mobile/purchase-order.mobile.service'
import {
  createPurchaseOrder as createPurchaseOrderMovilHttp,
  receiveStock as receiveStockMovilHttp,
} from '@/controllers/mobile/purchase-order.mobile.controller'
import * as poMovil from '@/services/mobile/purchase-order.mobile.service'
import { createRawMaterial } from '@/services/dashboard/rawMaterial.service'
import {
  CANTIDAD_INVALIDA,
  CANTIDAD_NEGATIVA,
  PRECIO_INVALIDO,
  PRECIO_NEGATIVO,
  TEMPERATURA_NO_ES_CANTIDAD,
  TEMPERATURA_NO_ES_UNIDAD_DE_INSUMO,
} from '@/services/shared/renglonDeCompra'

jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/services/email.service', () => ({ sendEmail: jest.fn() }))

// La respuesta de la orden trae lo del correo al proveedor (hz:99a60f18:D1), que lee la bitácora: sin intentos guardados.
beforeEach(() => {
  prismaMock.activityLog.findMany.mockResolvedValue([] as never)
})

const VENUE = 'clvenue000000000000000001'
const SUPPLIER = 'clsupplier000000000000001'
const RM = 'clrawmaterial000000000001'
const PO = 'clpurchaseorder0000000001'

const renglon = (over: Record<string, unknown> = {}) => ({
  rawMaterialId: RM,
  quantityOrdered: 10,
  unit: 'KILOGRAM',
  unitPrice: 25,
  ...over,
})

describe('esquema del panel: el renglón de compra', () => {
  const crear = (item: Record<string, unknown>) =>
    CreatePurchaseOrderSchema.safeParse({ body: { supplierId: SUPPLIER, orderDate: new Date().toISOString(), items: [item] } })
  const editar = (item: Record<string, unknown>) =>
    UpdatePurchaseOrderSchema.safeParse({ params: { venueId: VENUE, purchaseOrderId: PO }, body: { items: [item] } })

  // Codex t0b-r4 #4: el esquema no conoce el insumo; rechazar °C aquí impedía editar (aunque sólo fuera la nota) una compra vieja
  // de un insumo en °C. La regla la aplica el servicio, contra la unidad del insumo.
  it.each(['CELSIUS', 'FAHRENHEIT'])('crear y editar dejan pasar %s al servicio, que lo compara con el insumo', unit => {
    expect(crear(renglon({ unit })).success).toBe(true)
    expect(editar(renglon({ unit })).success).toBe(true)
  })

  it('regresión: un renglón en kilos sigue pasando al crear y al editar', () => {
    expect(crear(renglon()).success).toBe(true)
    expect(editar(renglon()).success).toBe(true)
  })

  it('regresión: el precio negativo ya lo rechazaba el panel (debe ser mayor a cero)', () => {
    expect(crear(renglon({ unitPrice: -10 })).success).toBe(false)
  })
})

describe('servicio del panel (también el chatbot, que no pasa por el esquema)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.supplier.findFirst.mockResolvedValue({ id: SUPPLIER, name: 'Proveedor', minimumOrder: null, active: true, deletedAt: null })
    prismaMock.rawMaterial.findMany.mockResolvedValue([{ id: RM, unit: 'KILOGRAM' }])
    prismaMock.$queryRaw.mockResolvedValue([])
    prismaMock.purchaseOrder.count.mockResolvedValue(0)
    prismaMock.purchaseOrder.create.mockResolvedValue({ id: 'po-1', orderNumber: 'OC-001', supplierId: SUPPLIER, items: [] })
  })

  const orden = (item: Record<string, unknown>) => ({
    supplierId: SUPPLIER,
    orderDate: new Date().toISOString(),
    taxRate: 0.16,
    items: [item],
  })

  it.each([
    ['CELSIUS', 'KILOGRAM'],
    ['FAHRENHEIT', 'KILOGRAM'],
    ['CELSIUS', 'FAHRENHEIT'],
  ])('un renglón en %s de un insumo en %s da 400 y no crea la orden', async (unit, unidadDelInsumo) => {
    prismaMock.rawMaterial.findMany.mockResolvedValue([{ id: RM, unit: unidadDelInsumo }])
    await expect(createPurchaseOrder(VENUE, orden(renglon({ unit })) as never)).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining(TEMPERATURA_NO_ES_CANTIDAD),
    })
    expect(prismaMock.purchaseOrder.create).not.toHaveBeenCalled()
  })

  it('regresión (Codex t0b-r4 #4): un renglón en °C de un insumo viejo en °C se guarda como antes (no hay conversión)', async () => {
    prismaMock.rawMaterial.findMany.mockResolvedValue([{ id: RM, unit: 'CELSIUS' }])
    await expect(createPurchaseOrder(VENUE, orden(renglon({ unit: 'CELSIUS' })) as never)).resolves.toBeDefined()
    expect(prismaMock.purchaseOrder.create).toHaveBeenCalledTimes(1)
  })

  it('un precio de −$10 da 400 y no crea la orden', async () => {
    await expect(createPurchaseOrder(VENUE, orden(renglon({ unitPrice: -10 })) as never)).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining(PRECIO_NEGATIVO),
    })
    expect(prismaMock.purchaseOrder.create).not.toHaveBeenCalled()
  })

  // Codex t0b-r2 #3: el chatbot crea por aquí sin el esquema del panel (que exige cantidad positiva).
  it('una cantidad de −2 da 400 y no crea la orden', async () => {
    await expect(createPurchaseOrder(VENUE, orden(renglon({ quantityOrdered: -2 })) as never)).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining(CANTIDAD_NEGATIVA),
    })
    expect(prismaMock.purchaseOrder.create).not.toHaveBeenCalled()
  })

  it('regresión: el precio 0 del chatbot (sin costo del insumo) sigue entrando', async () => {
    await expect(createPurchaseOrder(VENUE, orden(renglon({ unitPrice: 0 })) as never)).resolves.toBeDefined()
    expect(prismaMock.purchaseOrder.create).toHaveBeenCalledTimes(1)
  })
})

// hz:99a60f18:D1: el alta del móvil guarda con el alta del PANEL (nunca crea un insumo «sombra»). Estas pruebas cuidan lo que ya se
// cuidaba en develop por esta ruta (formatos, negativos, grados, nada suelto si se rechaza) sobre el camino nuevo.
describe('creación del móvil (no pasa por el esquema del panel)', () => {
  const ordenLeida = {
    id: 'po-1',
    venueId: VENUE,
    orderNumber: 'OC-001',
    status: 'DRAFT',
    orderDate: new Date(),
    expectedDeliveryDate: null,
    receivedDate: null,
    supplier: { id: SUPPLIER, name: 'Proveedor' },
    subtotal: 0,
    taxAmount: 0,
    total: 0,
    items: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  }
  const insumo = (over: Record<string, unknown> = {}) => ({
    id: RM,
    name: 'Harina',
    unit: 'KILOGRAM',
    costPerUnit: new Decimal(25),
    ivaCompra: 'IVA_16',
    ...over,
  })
  const producto = (over: Record<string, unknown> = {}) => ({
    id: RM,
    name: 'Hielo',
    unit: 'PIECE',
    cost: new Decimal(10),
    ivaTratamiento: 'IVA_16',
    trackInventory: true,
    inventoryMethod: 'QUANTITY',
    recipe: null,
    inventory: { id: 'clinventory00000000000001' },
    ...over,
  })

  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.supplier.findFirst.mockResolvedValue({ id: SUPPLIER, name: 'Proveedor', minimumOrder: null, active: true, deletedAt: null })
    prismaMock.rawMaterial.findMany.mockResolvedValue([insumo()])
    prismaMock.product.findMany.mockResolvedValue([])
    prismaMock.$queryRaw.mockResolvedValue([])
    prismaMock.purchaseOrder.count.mockResolvedValue(0)
    prismaMock.purchaseOrder.create.mockResolvedValue({ id: 'po-1', orderNumber: 'OC-001', supplierId: SUPPLIER, items: [] })
    prismaMock.purchaseOrder.findFirst.mockResolvedValue(ordenLeida)
  })

  const crearMovil = (item: Record<string, unknown>) =>
    createPurchaseOrderMovil({
      venueId: VENUE,
      staffId: 'clstaff000000000000000001',
      supplierName: 'Proveedor',
      items: [{ id: RM, quantity: 10, unitCostPesos: 25, unit: 'KILOGRAM', ...item }],
    } as never)
  const renglonGuardado = () => prismaMock.purchaseOrder.create.mock.calls[0][0].data.items.create[0]
  const http = async (item: Record<string, unknown>) => {
    const next = jest.fn()
    const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() }
    await createPurchaseOrderMovilHttp(
      {
        params: { venueId: VENUE },
        authContext: { userId: 'clstaff000000000000000001' },
        body: { supplierName: 'Proveedor', items: [{ productId: RM, orderedQuantity: 2, unit: 'KILOGRAM', ...item }] },
      } as any,
      res,
      next,
    )
    return next
  }

  it.each(['CELSIUS', 'FAHRENHEIT'])('un renglón en %s de un insumo que no está en esos grados da 400 sin crear nada', async unit => {
    prismaMock.supplier.findFirst.mockResolvedValue(null)
    await expect(crearMovil({ unit })).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining(TEMPERATURA_NO_ES_CANTIDAD),
    })
    expect(prismaMock.supplier.create).not.toHaveBeenCalled()
    expect(prismaMock.rawMaterial.create).not.toHaveBeenCalled()
    expect(prismaMock.purchaseOrder.create).not.toHaveBeenCalled()
  })

  it('regresión: un renglón en °C de un insumo viejo en °C se crea como antes (no hay conversión)', async () => {
    prismaMock.rawMaterial.findMany.mockResolvedValue([insumo({ unit: 'CELSIUS' })])
    await crearMovil({ unit: 'CELSIUS' })
    expect(prismaMock.purchaseOrder.create).toHaveBeenCalledTimes(1)
  })

  it('un precio de −$10 da 400 y no crea nada', async () => {
    await expect(crearMovil({ unitCostPesos: -10 })).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining(PRECIO_NEGATIVO),
    })
    expect(prismaMock.purchaseOrder.create).not.toHaveBeenCalled()
  })

  // Codex t0b-r2 #3: −2 kg a $10 creaba un renglón de −$20 y una orden de −$23.20; recibirla bajaría la existencia sin merma.
  it.each([-2, -0.001])('una cantidad de %s da 400 antes de crear proveedor u orden', async quantity => {
    prismaMock.supplier.findFirst.mockResolvedValue(null)
    await expect(crearMovil({ quantity, unitCostPesos: 10 })).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining(CANTIDAD_NEGATIVA),
    })
    expect(prismaMock.supplier.create).not.toHaveBeenCalled()
    expect(prismaMock.purchaseOrder.create).not.toHaveBeenCalled()
  })

  // Codex t0b-r3 #3: lo que Prisma no puede guardar como número daba 500 («» y « 2 ») o un texto equivocado («1,5»).
  it.each(['', ' 2 ', '1,5', 'abc', '1_000', '0x10', '1e3', '-1e-400', Number.NaN, Number.POSITIVE_INFINITY])(
    'una cantidad mal escrita (%p) da 400 «debe ser un número» y no crea nada',
    async quantity => {
      await expect(crearMovil({ quantity })).rejects.toMatchObject({ statusCode: 400, message: CANTIDAD_INVALIDA })
      expect(prismaMock.purchaseOrder.create).not.toHaveBeenCalled()
    },
  )

  it('un precio mal escrito da 400 «debe ser un número» y no crea nada', async () => {
    await expect(crearMovil({ unitCostPesos: '25,50' })).rejects.toMatchObject({ statusCode: 400, message: PRECIO_INVALIDO })
    expect(prismaMock.purchaseOrder.create).not.toHaveBeenCalled()
  })

  it('regresión: las cantidades en texto con el formato de siempre siguen entrando', async () => {
    for (const quantity of ['2', '0', '1.5', '.5', '+2']) await crearMovil({ quantity })
    expect(prismaMock.purchaseOrder.create).toHaveBeenCalledTimes(5)
  })

  // Codex t0b-r6 #2 (REGRESIÓN de r5): «1.00049999999999999» kg se guardaba en develop como 1.000 (la base guarda 3 decimales);
  // leerlo con JavaScript lo volvía 1.0005 → 1.001.
  it('regresión: una cantidad en texto con más decimales de los que guarda la base queda como la guarda la base (3 decimales), igual que en develop', async () => {
    const next = await http({ orderedQuantity: '1.00049999999999999', unitCost: 10 })
    expect(next).not.toHaveBeenCalled()
    expect(new Decimal(renglonGuardado().quantityOrdered).toFixed(3)).toBe('1.000')
  })

  it('regresión: la cantidad 0 del móvil sigue entrando como antes', async () => {
    await crearMovil({ quantity: 0 })
    expect(prismaMock.purchaseOrder.create).toHaveBeenCalledTimes(1)
  })

  it('regresión: un renglón en kilos a $25 se crea con su total de $250', async () => {
    await crearMovil({})
    const item = renglonGuardado()
    expect(item.unit).toBe('KILOGRAM')
    expect(new Decimal(item.total).toString()).toBe('250')
  })

  it('regresión: con $0 escrito el móvil sigue creando la orden en $0 (no pone el sugerido)', async () => {
    await crearMovil({ unitCostPesos: 0 })
    expect(Number(renglonGuardado().unitPrice)).toBe(0)
  })

  // Codex t0b-r1 #6: ANDROID manda `unitCost` en pesos; −$0.004 no se redondea a $0.
  it('ANDROID: un costo de −$0.004 da 400 (no se redondea a $0), y $0 explícito sigue entrando', async () => {
    const negativo = await http({ unitCost: -0.004 })
    expect(negativo).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400, message: PRECIO_NEGATIVO }))
    expect(prismaMock.purchaseOrder.create).not.toHaveBeenCalled()

    const cero = await http({ unitCost: 0 })
    expect(cero).not.toHaveBeenCalled()
    expect(prismaMock.purchaseOrder.create).toHaveBeenCalledTimes(1)
  })

  // Codex t0b-r4 #2 y #3: el controlador volvía «» un $0 antes de revisarlo, y «1_000» llegaba al total como NaN.
  it.each([
    [{ unitCost: '' }, PRECIO_INVALIDO],
    [{ unitPrice: '' }, PRECIO_INVALIDO],
    [{ orderedQuantity: '1_000', unitCost: 10 }, CANTIDAD_INVALIDA],
  ])('ANDROID: %p da 400 con su motivo y no crea nada', async (campos, mensaje) => {
    const next = await http(campos)
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400, message: mensaje }))
    expect(prismaMock.purchaseOrder.create).not.toHaveBeenCalled()
  })

  // Codex t0b-r5 #2 (REGRESIÓN de r4): en develop « 12.50 » en texto se guardaba como $12.50; r4 lo rechazaba.
  it('regresión: un precio y una cantidad en texto con espacios se leen como número y la orden se crea igual que en develop', async () => {
    const next = await http({ orderedQuantity: ' 2 ', unitCost: ' 12.50 ' })
    expect(next).not.toHaveBeenCalled()
    const renglon = renglonGuardado()
    expect(Number(renglon.unitPrice)).toBe(12.5)
    expect(Number(renglon.quantityOrdered)).toBe(2)
    expect(Number(renglon.total)).toBe(25)
  })

  it('iOS viejo: `unitPrice` en centavos (1250) se guarda como $12.50', async () => {
    const next = await http({ unitPrice: 1250 })
    expect(next).not.toHaveBeenCalled()
    expect(Number(renglonGuardado().unitPrice)).toBe(12.5)
  })

  // Codex t0b-r5 #4: el id de un insumo de OTRA sucursal se ligaba a la orden (y al recibir sumaba existencias allá).
  // r6 #4: y con un proveedor nuevo, el rechazo llegaba DESPUÉS de crearlo: ahora no se escribe nada antes de revisar.
  it('un id que no es insumo ni producto de ESTA sucursal da 400 y no crea proveedor, insumo ni orden', async () => {
    prismaMock.supplier.findFirst.mockResolvedValue(null)
    prismaMock.rawMaterial.findMany.mockResolvedValue([])
    await expect(crearMovil({})).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('de esta sucursal'),
    })
    // D8: un insumo borrado tampoco cuenta (cae al 400 antes de escribir nada).
    expect(prismaMock.rawMaterial.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: [RM] }, venueId: VENUE, deletedAt: null } }),
    )
    expect(prismaMock.product.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: [RM] }, venueId: VENUE, deletedAt: null } }),
    )
    expect(prismaMock.supplier.create).not.toHaveBeenCalled()
    expect(prismaMock.rawMaterial.create).not.toHaveBeenCalled()
    expect(prismaMock.purchaseOrder.create).not.toHaveBeenCalled()
  })

  // hz:99a60f18:D1: el id de un producto se compra como PRODUCTO (antes se buscaba o se creaba un insumo «sombra» por su SKU).
  it('el id de un producto comprable se guarda como renglón de producto y no crea ningún insumo', async () => {
    prismaMock.rawMaterial.findMany.mockResolvedValue([])
    prismaMock.product.findMany.mockResolvedValue([producto()])
    await crearMovil({ unit: null })
    expect(prismaMock.rawMaterial.create).not.toHaveBeenCalled()
    expect(renglonGuardado()).toMatchObject({ product: { connect: { id: RM } }, unit: 'PIECE' })
    expect(renglonGuardado().rawMaterial).toBeUndefined()
  })

  it('un producto en piezas no se compra en °C: 400 y no crea proveedor ni orden', async () => {
    prismaMock.supplier.findFirst.mockResolvedValue(null)
    prismaMock.rawMaterial.findMany.mockResolvedValue([])
    prismaMock.product.findMany.mockResolvedValue([producto()])
    await expect(crearMovil({ unit: 'CELSIUS' })).rejects.toMatchObject({ statusCode: 400, message: TEMPERATURA_NO_ES_CANTIDAD })
    expect(prismaMock.supplier.create).not.toHaveBeenCalled()
    expect(prismaMock.purchaseOrder.create).not.toHaveBeenCalled()
  })

  it('dos renglones del mismo artículo con un proveedor nuevo: 400 y no crea el proveedor', async () => {
    prismaMock.supplier.findFirst.mockResolvedValue(null)
    await expect(
      createPurchaseOrderMovil({
        venueId: VENUE,
        staffId: 'clstaff000000000000000001',
        supplierName: 'Nuevo',
        items: [
          { id: RM, quantity: 1, unitCostPesos: 25, unit: 'KILOGRAM' },
          { id: RM, quantity: 2, unitCostPesos: 25, unit: 'KILOGRAM' },
        ],
      }),
    ).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('repetidos') })
    expect(prismaMock.supplier.create).not.toHaveBeenCalled()
  })

  // Codex t0b-r7 #4: un id con forma de objeto era un filtro de Prisma y podía ligar el primer artículo que coincidiera.
  it('un id que no es texto (un filtro) no se busca: 400 «de esta sucursal» y no crea nada', async () => {
    await expect(crearMovil({ id: { not: 'x' } })).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('de esta sucursal'),
    })
    expect(prismaMock.rawMaterial.findMany).not.toHaveBeenCalled()
    expect(prismaMock.product.findMany).not.toHaveBeenCalled()
    expect(prismaMock.purchaseOrder.create).not.toHaveBeenCalled()
  })

  it('el alta del móvil usa una sola transacción para apartar el folio y guardar la orden', async () => {
    await crearMovil({})
    expect(prismaMock.$executeRaw).toHaveBeenCalledWith(expect.objectContaining({ values: [`purchase-order-number:${VENUE}`] }))
    expect(prismaMock.purchaseOrder.create).toHaveBeenCalledTimes(1)
    const folio = prismaMock.$executeRaw.mock.calls.findIndex((c: any[]) => c[0]?.values?.[0] === `purchase-order-number:${VENUE}`)
    expect(prismaMock.$executeRaw.mock.invocationCallOrder[folio]).toBeLessThan(prismaMock.purchaseOrder.create.mock.invocationCallOrder[0])
  })

  // Codex t0b-r8 #1 (REGRESIÓN de r7): si otra orden crea el mismo proveedor en ese instante, el alta choca con la llave única; se usa
  // el que creó la otra orden en vez de contestar 500.
  it('si otra orden creó el mismo proveedor en ese instante, se usa el suyo y la orden se crea', async () => {
    const choque = Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
    const otro = { id: 'clsupotro00000000000000001', name: 'Proveedor', minimumOrder: null, active: true, deletedAt: null }
    prismaMock.supplier.findFirst
      .mockResolvedValueOnce(null) // ¿existe? (para su tarifa)
      .mockResolvedValueOnce(null) // ¿existe? justo antes de crearlo
      .mockResolvedValueOnce(otro) // el que creó la otra orden
      .mockResolvedValue(otro) // el alta del panel lo revisa
    prismaMock.supplier.create.mockRejectedValueOnce(choque)
    await crearMovil({})
    expect(prismaMock.purchaseOrder.create.mock.calls[0][0].data.supplierId).toBe('clsupotro00000000000000001')
  })

  it('un error de la base que no es choque de llave única se propaga y no crea la orden', async () => {
    prismaMock.supplier.findFirst.mockResolvedValue(null)
    prismaMock.supplier.create.mockRejectedValueOnce(Object.assign(new Error('timeout'), { code: 'P1008' }))
    await expect(crearMovil({})).rejects.toMatchObject({ code: 'P1008' })
    expect(prismaMock.purchaseOrder.create).not.toHaveBeenCalled()
  })
})

// Codex t0b-r7 #3: la recepción (móvil y «Recibir artículo» del panel) volvía «2,5» en 0, saltaba el renglón y contestaba éxito.
describe('recepción por API: la cantidad recibida', () => {
  const recibir = async (receivedQuantity: unknown) => {
    const next = jest.fn()
    const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn(), locals: {} }
    await receiveStockMovilHttp(
      {
        params: { venueId: VENUE, poId: PO },
        authContext: { userId: 'clstaff000000000000000001' },
        body: { items: [{ purchaseOrderItemId: 'clpoitem00000000000000001', receivedQuantity }] },
        get: () => undefined,
      } as any,
      res,
      next,
    )
    return next
  }
  let servicio: jest.SpyInstance
  beforeEach(() => {
    servicio = jest.spyOn(poMovil, 'receiveStock').mockResolvedValue({} as never)
  })
  afterEach(() => servicio.mockRestore())

  it.each([
    ['2,5', CANTIDAD_INVALIDA],
    ['abc', CANTIDAD_INVALIDA],
    [-1, CANTIDAD_NEGATIVA],
  ])('%p da 400 con su motivo y no recibe nada', async (cantidad, mensaje) => {
    const next = await recibir(cantidad)
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400, message: mensaje }))
    expect(servicio).not.toHaveBeenCalled()
  })

  it.each([
    [2.5, 2.5],
    [' 2.5 ', 2.5],
    [undefined, 0],
    [0, 0],
  ])('regresión: %p llega al servicio como %p, como en develop', async (cantidad, esperado) => {
    const next = await recibir(cantidad)
    expect(next).not.toHaveBeenCalled()
    expect(servicio.mock.calls[0][2]).toEqual([{ itemId: 'clpoitem00000000000000001', receivedQuantity: esperado }])
  })
})

// Codex t0b-r1 #1, #2 y #3: el reorden automático, la factura XML con presentación y el panel con presentación toman la unidad
// del INSUMO. La raíz es una sola: un insumo no nace en una temperatura (y su unidad ya no cambia después, D40).
describe('alta de un insumo', () => {
  it.each(['CELSIUS', 'FAHRENHEIT'])('un insumo en %s da 400 y no se crea', async unit => {
    prismaMock.rawMaterial.findFirst.mockResolvedValue(null)
    await expect(
      createRawMaterial(VENUE, {
        name: 'Agua',
        sku: 'AGUA-1',
        unit,
        category: 'OTHER',
        currentStock: 0,
        costPerUnit: 1,
        reorderPoint: 0,
      } as never),
    ).rejects.toMatchObject({ statusCode: 400, message: TEMPERATURA_NO_ES_UNIDAD_DE_INSUMO })
    expect(prismaMock.rawMaterial.create).not.toHaveBeenCalled()
  })
})
