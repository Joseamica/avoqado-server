import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { updateProduct } from '@/services/dashboard/product.dashboard.service'
import { setupSimpleStockStep3 } from '@/services/dashboard/productWizard.service'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: () => null } }))

// PR #273 del DASHBOARD, ronda 5, contra Postgres real:
// - Codex r4 #1: una activación de inventario atrasada no vuelve a prender lo que otra ventana ya apagó (versión esperada → 409).
// - El paso 3 acepta mínimo y costo SIN existencias: el saldo queda como esté, sin movimiento.
const fixture = `wiz-version-${randomUUID()}`
const actor = { type: 'SERVICE' as const, servicePrincipalId: 'DEMO_VENUE_SEED' }
const ids = { org: '', venue: '', category: '', product: '' }

function assertTestDatabase(): void {
  const declared = new URL(process.env.TEST_DATABASE_URL ?? '')
  const effective = new URL(process.env.DATABASE_URL ?? '')
  expect(['localhost', '127.0.0.1']).toContain(declared.hostname)
  expect(declared.pathname.toLowerCase()).toContain('test')
  expect(effective.toString()).toBe(declared.toString())
}

const producto = () => prisma.product.findUniqueOrThrow({ where: { id: ids.product } })
const inventario = () => prisma.inventory.findUniqueOrThrow({ where: { productId: ids.product } })
const movimientos = () => prisma.inventoryMovement.count({ where: { inventory: { productId: ids.product } } })

beforeAll(async () => {
  assertTestDatabase()
  const org = await prisma.organization.create({ data: { name: fixture, email: `${fixture}@example.test`, phone: '5500000000' } })
  const venue = await prisma.venue.create({
    data: { organizationId: org.id, name: fixture, slug: fixture, timezone: 'America/Mexico_City' },
  })
  Object.assign(ids, { org: org.id, venue: venue.id })
  ids.category = (await prisma.menuCategory.create({ data: { venueId: ids.venue, name: fixture, slug: fixture } })).id
})

beforeEach(async () => {
  if (!ids.venue) return
  await prisma.inventoryMovement.deleteMany({ where: { inventory: { venueId: ids.venue } } })
  await prisma.inventory.deleteMany({ where: { venueId: ids.venue } })
  await prisma.product.deleteMany({ where: { venueId: ids.venue } })
  ids.product = (
    await prisma.product.create({ data: { venueId: ids.venue, categoryId: ids.category, name: 'Libreta', sku: randomUUID(), price: 85 } })
  ).id
  // Por cantidad con 7 en existencia, como lo deja el asistente.
  await setupSimpleStockStep3(ids.venue, ids.product, { initialStock: 7, reorderPoint: 3, costPerUnit: 20 })
})

afterAll(async () => {
  assertTestDatabase()
  if (!ids.venue) return
  await prisma.inventoryMovement.deleteMany({ where: { inventory: { venueId: ids.venue } } })
  await prisma.inventory.deleteMany({ where: { venueId: ids.venue } })
  await prisma.product.deleteMany({ where: { venueId: ids.venue } })
  await prisma.activityLog.deleteMany({ where: { venueId: ids.venue } })
  await prisma.menuCategory.deleteMany({ where: { venueId: ids.venue } })
  await prisma.venue.deleteMany({ where: { id: ids.venue } })
  await prisma.organization.deleteMany({ where: { id: ids.org } })
})

describe('paso 3 sin existencias', () => {
  it('guarda mínimo y costo y deja el saldo (con lo vendido) como está, sin movimiento', async () => {
    await prisma.inventory.update({ where: { productId: ids.product }, data: { currentStock: 5 } }) // se vendieron 2
    const antes = await movimientos()

    const r = await setupSimpleStockStep3(ids.venue, ids.product, { reorderPoint: 4, costPerUnit: 12 })

    const inv = await inventario()
    expect(inv.currentStock.toString()).toBe('5')
    expect(inv.minimumStock.toString()).toBe('4')
    expect((await producto()).cost?.toString()).toBe('12')
    expect(await movimientos()).toBe(antes)
    expect(r.initialStock).toBe(5)
  })

  // hz:2cf27d4c:D3 (Codex r1 #2): el panel manda sólo el dato que la persona tocó; el otro es el que haya puesto quien lo cambió en medio.
  it('🔴 sólo el costo deja el mínimo de otra persona, y sólo el mínimo deja su costo (también si lo quitó)', async () => {
    await setupSimpleStockStep3(ids.venue, ids.product, { reorderPoint: 8 })
    await setupSimpleStockStep3(ids.venue, ids.product, { costPerUnit: 30 })
    expect([(await inventario()).minimumStock.toString(), (await producto()).cost?.toString()]).toEqual(['8', '30'])

    await updateProduct(ids.venue, ids.product, { cost: null }, actor)
    const r = await setupSimpleStockStep3(ids.venue, ids.product, { reorderPoint: 4 })
    expect([(await inventario()).minimumStock.toString(), (await producto()).cost]).toEqual(['4', null])
    expect([r.initialStock, r.minimumStock]).toEqual([7, 4])
  })

  // Codex r3 #1: «Agregar Receta» guarda una receta sin cambiar cómo se lleva el producto. Quien ya lo llevaba por cantidad y cambia el
  // mínimo no la borra; pasar de receta a cantidad (sin `keepRecipe`, como mandan los paneles de hoy) sí, como siempre.
  it('🔴 con keepRecipe la receta guardada se queda; sin él se quita, como siempre', async () => {
    await prisma.recipe.create({ data: { productId: ids.product, portionYield: 1, totalCost: 0 } })
    const recetas = () => prisma.recipe.count({ where: { productId: ids.product } })
    await setupSimpleStockStep3(ids.venue, ids.product, { reorderPoint: 5, keepRecipe: true })
    expect([await recetas(), (await inventario()).minimumStock.toString(), (await producto()).inventoryMethod]).toEqual([
      1,
      '5',
      'QUANTITY',
    ])
    await setupSimpleStockStep3(ids.venue, ids.product, { reorderPoint: 6 })
    expect(await recetas()).toBe(0)
  })
})

describe('versión esperada (Codex r4 #1)', () => {
  it('🔴 una activación atrasada no vuelve a prender el inventario que otra ventana apagó', async () => {
    const vistaPorElGuardadoViejo = (await updateProduct(ids.venue, ids.product, { name: 'Libreta A5' }, actor)).updatedAt
    await updateProduct(ids.venue, ids.product, { trackInventory: false }, actor) // la otra ventana apaga

    await expect(
      updateProduct(
        ids.venue,
        ids.product,
        { trackInventory: true, inventoryMethod: 'QUANTITY', expectedUpdatedAt: vistaPorElGuardadoViejo.toISOString() } as any,
        actor,
      ),
    ).rejects.toMatchObject({ statusCode: 409, code: 'PRODUCT_CHANGED' })
    const p = await producto()
    expect(p.trackInventory).toBe(false)
    expect(p.inventoryMethod).toBeNull()
  })

  it('🔴 el paso 3 con versión vieja no toca existencias, mínimo ni seguimiento', async () => {
    const vieja = (await producto()).updatedAt
    await updateProduct(ids.venue, ids.product, { trackInventory: false }, actor)

    await expect(
      setupSimpleStockStep3(ids.venue, ids.product, {
        initialStock: 33,
        reorderPoint: 6,
        costPerUnit: 20,
        expectedUpdatedAt: vieja.toISOString(),
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'PRODUCT_CHANGED' })
    const inv = await inventario()
    expect(inv.currentStock.toString()).toBe('7')
    expect(inv.minimumStock.toString()).toBe('3')
    expect((await producto()).trackInventory).toBe(false)
  })

  it('la cadena del asistente no da un 409 falso: cada paso usa la versión que contestó el anterior', async () => {
    const v1 = (await updateProduct(ids.venue, ids.product, { name: 'Libreta A4' }, actor)).updatedAt
    const v2 = (
      await updateProduct(
        ids.venue,
        ids.product,
        { trackInventory: true, inventoryMethod: 'QUANTITY', expectedUpdatedAt: v1.toISOString() } as any,
        actor,
      )
    ).updatedAt
    // La respuesta trae la versión FINAL: nada vuelve a escribir el producto después dentro de la transacción.
    expect(v2.getTime()).toBe((await producto()).updatedAt.getTime())

    await setupSimpleStockStep3(ids.venue, ids.product, {
      initialStock: 9,
      reorderPoint: 3,
      costPerUnit: 20,
      expectedUpdatedAt: v2.toISOString(),
    })
    expect((await inventario()).currentStock.toString()).toBe('9')
  })

  // Codex r2 de la ronda 5: otra ventana guardó costo y mínimo con el inventario prendido. La activación vieja coincide en
  // `trackInventory`/`inventoryMethod`, pero no es una repetición: 409, y lo de la otra ventana se queda.
  it('🔴 una activación atrasada no pisa costo y mínimo que otra ventana guardó en medio', async () => {
    const v1 = (await updateProduct(ids.venue, ids.product, { name: 'Libreta B4' }, actor)).updatedAt.toISOString()
    const otra = (await producto()).updatedAt.toISOString()
    await setupSimpleStockStep3(ids.venue, ids.product, { reorderPoint: 6, costPerUnit: 30, expectedUpdatedAt: otra })

    const activar = { trackInventory: true, inventoryMethod: 'QUANTITY', expectedUpdatedAt: v1 } as any
    await expect(updateProduct(ids.venue, ids.product, activar, actor)).rejects.toMatchObject({ statusCode: 409, code: 'PRODUCT_CHANGED' })
    expect((await producto()).cost?.toString()).toBe('30')
    expect((await inventario()).minimumStock.toString()).toBe('6')
  })

  it('una repetición NO pasa si otra ventana ya apagó el inventario en medio', async () => {
    const v1 = (await updateProduct(ids.venue, ids.product, { name: 'Libreta B6' }, actor)).updatedAt.toISOString()
    const activar = { trackInventory: true, inventoryMethod: 'QUANTITY', expectedUpdatedAt: v1 } as any
    await updateProduct(ids.venue, ids.product, activar, actor)
    await updateProduct(ids.venue, ids.product, { trackInventory: false }, actor)
    await expect(updateProduct(ids.venue, ids.product, activar, actor)).rejects.toMatchObject({ statusCode: 409, code: 'PRODUCT_CHANGED' })
    expect((await producto()).trackInventory).toBe(false)
  })

  it('sin versión (ANDROID, MCP, paneles viejos): se comporta como hoy', async () => {
    await updateProduct(ids.venue, ids.product, { trackInventory: false }, actor)
    await updateProduct(ids.venue, ids.product, { trackInventory: true, inventoryMethod: 'QUANTITY' }, actor)
    expect((await producto()).trackInventory).toBe(true)
  })
})

// hz:2cf27d4c:D3: el panel manda sólo lo que cambió la persona. Un precio escrito «por pieza» no puede caer en un producto que otro ya
// pasó a «por kilo»: el panel dice con qué forma de venta lo vio y el SERVIDOR lo comprueba en la misma escritura.
describe('forma de venta con la que la persona vio el precio (expectedSoldByWeight)', () => {
  it('🔴 $25 por pieza no queda como $25 por kilo: 409 y no se escribe nada', async () => {
    await updateProduct(ids.venue, ids.product, { soldByWeight: true, price: 400, cost: 90 }, actor) // el gerente lo pasó a kilo

    await expect(updateProduct(ids.venue, ids.product, { price: 25, expectedSoldByWeight: false }, actor)).rejects.toMatchObject({
      statusCode: 409,
      code: 'PRODUCT_CHANGED',
    })
    const p = await producto()
    expect([p.price.toString(), p.cost?.toString(), p.soldByWeight]).toEqual(['400', '90', true])
  })

  it('🔴 si otro ya lo pasó a receta (o le prendió inventario), quien lo vio de otra forma no lo regresa (expectedInventoryMethod)', async () => {
    await updateProduct(ids.venue, ids.product, { inventoryMethod: 'RECIPE' }, actor) // la gerente lo convirtió
    const conMinimo = { name: 'Libreta B', expectedInventoryMethod: 'QUANTITY' as const }
    await expect(updateProduct(ids.venue, ids.product, conMinimo, actor)).rejects.toMatchObject({
      statusCode: 409,
      code: 'PRODUCT_CHANGED',
    })
    await expect(updateProduct(ids.venue, ids.product, { expectedInventoryMethod: null }, actor)).rejects.toMatchObject({ statusCode: 409 })
    expect([(await producto()).inventoryMethod, (await producto()).name]).toEqual(['RECIPE', 'Libreta'])
    await updateProduct(ids.venue, ids.product, { ...conMinimo, expectedInventoryMethod: 'RECIPE' }, actor)
    expect((await producto()).name).toBe('Libreta B')
  })

  it('🔴 «con cantidades» es llevarlas: si ANDROID apagó el seguimiento (deja el método puesto), quien lo vio prendido no lo prende (Codex r2 #5)', async () => {
    await prisma.product.update({ where: { id: ids.product }, data: { trackInventory: false, inventoryMethod: 'QUANTITY' } })
    const prender = { trackInventory: true, inventoryMethod: 'QUANTITY' as const }
    await expect(updateProduct(ids.venue, ids.product, { ...prender, expectedInventoryMethod: 'QUANTITY' }, actor)).rejects.toMatchObject({
      statusCode: 409,
      code: 'PRODUCT_CHANGED',
    })
    expect((await producto()).trackInventory).toBe(false)
    await updateProduct(ids.venue, ids.product, { ...prender, expectedInventoryMethod: null }, actor) // quien lo vio apagado sí puede
    expect((await producto()).trackInventory).toBe(true)
  })

  it('si sigue igual, guarda el precio y no toca lo demás que otro cambió', async () => {
    await updateProduct(ids.venue, ids.product, { name: 'Libreta A5', cost: 22 }, actor)
    await updateProduct(ids.venue, ids.product, { price: 25, expectedSoldByWeight: false }, actor)
    const p = await producto()
    expect([p.price.toString(), p.cost?.toString(), p.name]).toEqual(['25', '22', 'Libreta A5'])
  })

  it('un servicio viejo (SERVICE) no se puede poner con existencias aunque no viaje el tipo', async () => {
    await prisma.product.update({ where: { id: ids.product }, data: { type: 'SERVICE', trackInventory: false, inventoryMethod: null } })
    await expect(updateProduct(ids.venue, ids.product, { trackInventory: true, inventoryMethod: 'QUANTITY' }, actor)).rejects.toMatchObject(
      { statusCode: 400 },
    )
    expect((await producto()).trackInventory).toBe(false)
  })
})
