import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { setupSimpleStockStep3, switchInventoryMethod } from '@/services/dashboard/productWizard.service'
import { deductInventoryForProduct, setProductInventoryMethod } from '@/services/dashboard/productInventoryIntegration.service'
import { getProduct, getProducts } from '@/services/dashboard/product.dashboard.service'
import { restockItem } from '@/services/dashboard/inventoryRestock.service'
import { updatePurchaseOrderItemStatus } from '@/services/dashboard/purchaseOrder.service'
import * as conteoShopify from '@/services/commerce-channels/shopify/shopify.count.service'
import { adjustInventoryStock } from '@/services/dashboard/productInventory.service'
import { computePeriodCogsCents } from '@/services/fiscal/cogs.service'
import { confirmStockCount, createStockCount, getStockOverview, updateStockCount } from '@/services/mobile/inventory.mobile.service'
import { createProductWithVariants, getProductGroup } from '@/services/product-variants/productGroup.service'
import { registerInventoryTools } from '@/mcp/tools/inventory'
import { registerOverviewTools } from '@/mcp/tools/overview'
import type { McpScope } from '@/mcp/scope'
import { crearNegocio, NegocioDePrueba } from '../product-variants/fixtures'

// hz:7dc9092c:D13 · Pasar un producto de «por pieza» a «por receta» borraba su fila de Inventory y, en cascada, TODO su
// historial (ventas, entradas, ajustes) y su costo de ventas del mes. Ahora la fila se conserva sin tocarla y, mientras sea
// receta, nadie la lee como existencia. Contra Postgres real: la cascada y el `ON CONFLICT` no se ven con mocks.
jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: () => null } }))
jest.mock('@/mcp/planGate', () => ({ planGateMessage: jest.fn().mockResolvedValue(null) }))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: jest.fn() }))
jest.setTimeout(60_000)

const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v)
let n: NegocioDePrueba
let cuenta = 0
const ayer = () => new Date(Date.now() - 86_400_000)
const manana = () => new Date(Date.now() + 86_400_000)

beforeAll(async () => {
  n = await crearNegocio('d13')
})
afterAll(async () => {
  if (n) {
    await prisma.inventoryMovement.deleteMany({ where: { inventory: { venueId: n.venueId } } })
    await prisma.purchaseOrder.deleteMany({ where: { venueId: n.venueId } })
    await prisma.supplier.deleteMany({ where: { venueId: n.venueId } })
    await prisma.productOption.deleteMany({ where: { venueId: n.venueId } })
  }
  await n?.limpiar()
})

async function porPieza(o: { stock: number; minimo?: number; costo?: number }) {
  cuenta++
  return prisma.product.create({
    data: {
      venueId: n.venueId,
      categoryId: n.categoryId,
      name: `D13 producto ${cuenta}`,
      sku: `D13-${cuenta}-${Date.now()}`,
      price: D(50),
      cost: D(o.costo ?? 20),
      unit: 'UNIT',
      type: 'REGULAR',
      trackInventory: true,
      inventoryMethod: 'QUANTITY',
      inventory: { create: { venueId: n.venueId, currentStock: D(o.stock), minimumStock: D(o.minimo ?? 0) } },
    },
  })
}
const fila = (productId: string) => prisma.inventory.findUniqueOrThrow({ where: { productId } })
const movimientos = (inventoryId: string) => prisma.inventoryMovement.count({ where: { inventoryId } })
const costoDelPeriodo = () => computePeriodCogsCents(n.venueId, ayer(), manana())

/** Un producto por pieza que vendió 3 a $20 (salida valuada, la API de ajuste la admite) y recibió 5. */
async function conHistorial() {
  const p = await porPieza({ stock: 10, costo: 20 })
  await adjustInventoryStock(n.venueId, p.id, { quantity: 5, type: 'PURCHASE', unitCost: 20, reason: 'Entrada' } as never, n.staffId)
  await adjustInventoryStock(n.venueId, p.id, { quantity: -3, type: 'SALE', unitCost: 20, reason: 'Venta' } as never, n.staffId)
  return p
}

it('🔴 pasar a receta conserva la fila, sus movimientos y el costo de ventas del mes; repetirlo tampoco borra nada', async () => {
  const costoAntes = await costoDelPeriodo()
  const p = await conHistorial()
  expect((await costoDelPeriodo()) - costoAntes).toBe(6000) // 3 × $20 en centavos
  const antes = await fila(p.id)
  expect(await movimientos(antes.id)).toBe(2)

  await switchInventoryMethod(n.venueId, p.id, 'RECIPE')
  await switchInventoryMethod(n.venueId, p.id, 'RECIPE') // un doble toque o un reintento

  expect((await prisma.product.findUniqueOrThrow({ where: { id: p.id } })).inventoryMethod).toBe('RECIPE')
  const despues = await fila(p.id)
  expect(despues.id).toBe(antes.id)
  expect(despues.currentStock.toString()).toBe('12')
  // Ni un UPDATE: el guardia de Shopify (AFTER UPDATE OF "currentStock") no se entera.
  expect(despues.updatedAt.getTime()).toBe(antes.updatedAt.getTime())
  expect(await movimientos(antes.id)).toBe(2)
  expect((await costoDelPeriodo()) - costoAntes).toBe(6000)
})

it('volver a piezas: regresa el último saldo con su historial, y el conteo del asistente deja el número contado con un ajuste', async () => {
  const p = await conHistorial()
  const id = (await fila(p.id)).id
  await switchInventoryMethod(n.venueId, p.id, 'RECIPE')

  await switchInventoryMethod(n.venueId, p.id, 'QUANTITY')
  const vuelta = await fila(p.id)
  expect([vuelta.id, vuelta.currentStock.toString()]).toEqual([id, '12'])
  expect(await movimientos(id)).toBe(2)

  // El asistente del DASHBOARD pide el conteo al volver a piezas.
  await setupSimpleStockStep3(n.venueId, p.id, { initialStock: 4, reorderPoint: 1, costPerUnit: 20 })
  expect((await fila(p.id)).currentStock.toString()).toBe('4')
  const ultimo = await prisma.inventoryMovement.findFirstOrThrow({ where: { inventoryId: id }, orderBy: { createdAt: 'desc' } })
  expect([ultimo.type, ...[ultimo.quantity, ultimo.previousStock, ultimo.newStock].map(String)]).toEqual(['ADJUSTMENT', '-8', '12', '4'])
  expect(await movimientos(id)).toBe(3)
})

it('un conteo abierto antes de pasar a receta no le escribe a la fila conservada (la línea se salta, como cuando se borraba)', async () => {
  const p = await porPieza({ stock: 6 })
  const conteo = await createStockCount(n.venueId, n.staffId, 'CYCLE', [p.id])
  const { revision } = await prisma.stockCount.findUniqueOrThrow({ where: { id: conteo.id }, select: { revision: true } })
  await updateStockCount(conteo.id, n.venueId, [{ id: conteo.items[0].id, counted: 2 }], undefined, revision)
  await switchInventoryMethod(n.venueId, p.id, 'RECIPE')

  const { revision: r2 } = await prisma.stockCount.findUniqueOrThrow({ where: { id: conteo.id }, select: { revision: true } })
  await confirmStockCount(conteo.id, n.venueId, n.staffId, r2)
  const f = await fila(p.id)
  expect(f.currentStock.toString()).toBe('6')
  expect(await prisma.inventoryMovement.count({ where: { inventoryId: f.id, type: 'COUNT' } })).toBe(0)
})

describe('mientras es receta, nadie lee su fila como existencia (por los dos caminos que la conservan)', () => {
  const handlers = new Map<string, (args: Record<string, unknown>) => Promise<any>>()
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    JSON.parse((await handlers.get(name)!({ venueId: n.venueId, ...args })).content[0].text)
  let control: { id: string; name: string }
  let legado: { id: string; name: string }
  let porPut: { id: string; sku: string }
  let porSwitch: { id: string; sku: string }

  beforeAll(async () => {
    const scope = {
      staffId: n.staffId,
      activeOrg: n.organizationId,
      allowedVenueIds: [n.venueId],
      scopes: ['mcp:read'],
      perVenueAccess: new Map([[n.venueId, { role: 'OWNER', corePermissions: ['*:*'], isSuperAdmin: false }]]),
    } as unknown as McpScope
    const server = { tool: (...a: any[]) => handlers.set(a[0], a.at(-1)) } as never
    registerInventoryTools(server, scope)
    registerOverviewTools(server, scope)
    // Las existencias de este bloque son sólo de estos tres: los productos de las pruebas de arriba se apartan.
    await prisma.product.updateMany({ where: { venueId: n.venueId }, data: { trackInventory: false, inventoryMethod: null } })
    await prisma.inventory.updateMany({ where: { venueId: n.venueId }, data: { currentStock: D(0), minimumStock: D(0) } })
    control = await porPieza({ stock: 1, minimo: 5 })
    // Un producto viejo sin método guardado (NULL): los filtros nuevos no lo dejan fuera (Codex r1).
    legado = await porPieza({ stock: 2, minimo: 5 })
    await prisma.product.update({ where: { id: legado.id }, data: { inventoryMethod: null } })
    porPut = await porPieza({ stock: 7, minimo: 10 })
    await setProductInventoryMethod(n.venueId, porPut.id, 'RECIPE') // PUT inventory-method: ya conservaba la fila
    porSwitch = await porPieza({ stock: 7, minimo: 10 })
    await switchInventoryMethod(n.venueId, porSwitch.id, 'RECIPE')
  })

  it('MCP low_stock y stock_value sólo cuentan los productos por pieza (y el viejo sin método)', async () => {
    const bajos = await call('low_stock')
    expect(bajos.total).toBe(2)
    expect(bajos.lowStock.map((r: { product: string }) => r.product).sort()).toEqual([control.name, legado.name].sort())
    expect(await call('stock_value')).toMatchObject({ productsInStock: 2, totalCostValue: 60 })
  })

  it('MCP today_overview: «productos con poca existencia» = 2', async () => {
    expect((await call('today_overview')).lowStockItems).toBe(2)
  })

  it('DASHBOARD («Resumen de existencias», la ficha, el CSV del menú) y la terminal: la receta llega sin su fila vieja', async () => {
    // Antes del arreglo, por el POST la fila no existía: «Stock Bajo» comparaba las porciones contra 0 y el CSV salía vacío.
    const lista = await getProducts(n.venueId)
    const de = (id: string) => lista.find(p => p.id === id)
    expect(de(control.id)?.inventory?.minimumStock?.toString()).toBe('5')
    expect(de(legado.id)?.inventory?.currentStock?.toString()).toBe('2')
    expect(de(porPut.id)?.inventory).toBeNull()
    expect(de(porSwitch.id)?.inventory).toBeNull()
    expect((await getProduct(n.venueId, porSwitch.id)).inventory).toBeNull()
    expect((await getProduct(n.venueId, control.id)).inventory?.currentStock?.toString()).toBe('1')
  })

  it('«Inventario» del POS: una receta todavía sin receta sale en 0, no con el saldo viejo', async () => {
    for (const p of [porPut, porSwitch]) {
      const r = await getStockOverview(n.venueId, 1, 10, { search: p.sku })
      expect(r.items.map(i => [i.id, i.onHand])).toEqual([[p.id, 0]])
    }
  })

  it('variantes: una talla que pasó a receta no muestra existencia', async () => {
    const r = await createProductWithVariants(
      n.venueId,
      {
        name: 'D13 Playera',
        categoryId: n.categoryId,
        satProductKey: '53101600',
        satUnitKey: 'H87',
        trackInventory: true,
        options: [{ name: 'Talla', values: ['S', 'M', 'L'] }],
        variants: [
          { values: ['S'], price: 300, initialStock: 5 },
          { values: ['M'], price: 300, initialStock: 5 },
          { values: ['L'], price: 300, initialStock: 5 },
        ],
      },
      n.actor,
    )
    await setProductInventoryMethod(n.venueId, r.productIds[1], 'RECIPE')
    await switchInventoryMethod(n.venueId, r.productIds[2], 'RECIPE')
    expect((await getProductGroup(n.venueId, r.groupId)).variants.map(v => v.stock)).toEqual([5, null, null])
  })
})

describe('una escritura que leyó «por pieza» justo ANTES del cambio no toca la fila conservada (como cuando no existía)', () => {
  afterEach(() => jest.restoreAllMocks())
  // El método se leyó antes del cambio a receta; la escritura llega después.
  const leyoPorPieza = (p: { id: string; name: string }) =>
    jest.spyOn(prisma.product, 'findUnique').mockResolvedValueOnce({
      id: p.id,
      name: p.name,
      trackInventory: true,
      inventoryMethod: 'QUANTITY',
      recipe: null,
      venue: { features: [] },
    } as never)

  it('venta: el descuento por pieza no se aplica (falla como antes y la venta se reintenta ya como receta)', async () => {
    const p = await porPieza({ stock: 9 })
    await switchInventoryMethod(n.venueId, p.id, 'RECIPE')
    leyoPorPieza(p)
    await expect(deductInventoryForProduct(n.venueId, p.id, 2, 'orden-d13')).rejects.toThrow()
    const f = await fila(p.id)
    expect([f.currentStock.toString(), await movimientos(f.id)]).toEqual(['9', 0])
  })

  it('reembolso: no le suma piezas a la fila de una receta', async () => {
    const p = await porPieza({ stock: 9 })
    await switchInventoryMethod(n.venueId, p.id, 'RECIPE')
    leyoPorPieza(p)
    await restockItem({ venueId: n.venueId, productId: p.id, quantity: 2, refundPaymentId: 'reembolso-d13' })
    const f = await fila(p.id)
    expect([f.currentStock.toString(), await movimientos(f.id)]).toEqual(['9', 0])
  })

  it('conteo: el cambio a receta cae entre la foto del conteo y su escritura; la línea no se aplica ni se sella', async () => {
    const p = await porPieza({ stock: 6 })
    const conteo = await createStockCount(n.venueId, n.staffId, 'CYCLE', [p.id])
    const { revision } = await prisma.stockCount.findUniqueOrThrow({ where: { id: conteo.id }, select: { revision: true } })
    await updateStockCount(conteo.id, n.venueId, [{ id: conteo.items[0].id, counted: 2 }], undefined, revision)
    const real = conteoShopify.apartadasBajoCandado
    jest.spyOn(conteoShopify, 'apartadasBajoCandado').mockImplementationOnce(async (...a: Parameters<typeof real>) => {
      await switchInventoryMethod(n.venueId, p.id, 'RECIPE') // otra conexión: el DUEÑO lo cambia en ese momento
      return real(...a)
    })
    const { revision: r2 } = await prisma.stockCount.findUniqueOrThrow({ where: { id: conteo.id }, select: { revision: true } })
    await confirmStockCount(conteo.id, n.venueId, n.staffId, r2)
    const f = await fila(p.id)
    expect(f.currentStock.toString()).toBe('6')
    expect(await prisma.inventoryMovement.count({ where: { inventoryId: f.id, type: 'COUNT' } })).toBe(0)
    expect((await prisma.stockCountItem.findUniqueOrThrow({ where: { id: conteo.items[0].id } })).appliedAt).toBeNull()
  })

  it('orden de compra: recibir mercancía de un producto que ya es receta se rechaza como antes, sin sumarle', async () => {
    const p = await porPieza({ stock: 3 })
    await switchInventoryMethod(n.venueId, p.id, 'RECIPE')
    const supplier = await prisma.supplier.create({ data: { venueId: n.venueId, name: 'Proveedor D13' } })
    const po = await prisma.purchaseOrder.create({
      data: {
        venueId: n.venueId,
        supplierId: supplier.id,
        orderNumber: `PO-D13-${Date.now()}`,
        status: 'CONFIRMED',
        orderDate: new Date(),
        subtotal: D(50),
        total: D(50),
        items: { create: { productId: p.id, quantityOrdered: D(5), quantityReceived: D(0), unit: 'UNIT', unitPrice: D(10), total: D(50) } },
      },
      include: { items: true },
    })
    await expect(
      updatePurchaseOrderItemStatus(n.venueId, po.id, po.items[0].id, { receiveStatus: 'RECEIVED', quantityReceived: 4 }, n.staffId),
    ).rejects.toThrow(/inventario inicializado/)
    const f = await fila(p.id)
    expect([f.currentStock.toString(), await movimientos(f.id)]).toEqual(['3', 0])
  })
})
