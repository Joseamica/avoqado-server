import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { setupSimpleStockStep3, switchInventoryMethod } from '@/services/dashboard/productWizard.service'
import { setProductInventoryMethod } from '@/services/dashboard/productInventoryIntegration.service'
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
  if (n) await prisma.productOption.deleteMany({ where: { venueId: n.venueId } })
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
    porPut = await porPieza({ stock: 7, minimo: 10 })
    await setProductInventoryMethod(n.venueId, porPut.id, 'RECIPE') // PUT inventory-method: ya conservaba la fila
    porSwitch = await porPieza({ stock: 7, minimo: 10 })
    await switchInventoryMethod(n.venueId, porSwitch.id, 'RECIPE')
  })

  it('MCP low_stock y stock_value sólo cuentan el producto por pieza', async () => {
    expect(await call('low_stock')).toMatchObject({ total: 1, lowStock: [{ product: control.name }] })
    expect(await call('stock_value')).toMatchObject({ productsInStock: 1, totalCostValue: 20 })
  })

  it('MCP today_overview: «productos con poca existencia» = 1', async () => {
    expect((await call('today_overview')).lowStockItems).toBe(1)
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
