/**
 * hz:99e60f58:D1 — una venta de $0 de la terminal («Cobrar» con cortesía o descuento total) nace pagada en su propia transacción.
 * Descontaba su inventario DESPUÉS de guardar, sin crear su vale: el vigilante abría un caso falso por cada una y, si el proceso
 * moría en medio, nadie terminaba de descontar. Contra PostgreSQL real.
 */
import { randomUUID } from 'crypto'
import { Prisma, Unit, UnitType } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { createOrderWithItems } from '@/services/tpv/order.tpv.service'
import * as vales from '@/services/inventory/inventoryPosting.service'
import * as entrega from '@/services/creditPacks/entregaDelFolio'
import { InventoryPostingSweeperJob } from '@/jobs/inventory-posting-sweeper.job'

jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
}))

const database = new URL(process.env.TEST_DATABASE_URL ?? '')
if (!['localhost', '127.0.0.1'].includes(database.hostname) || !/^\/avoqado_[a-z0-9_]+_test/.test(database.pathname)) {
  throw new Error('Esta suite exige una base local aislada (avoqado_<x>_test…), nunca av-db-25.')
}

const N = (v: string | number) => new Prisma.Decimal(v)
const venueId = `cero-${randomUUID()}`
let staffId: string
let pieza: string, bebida: string, sinInventario: string, polvo: string, crema: string, conCrema: string, conPieza: string

/** Una venta de «Cobrar» como la manda la terminal: con precio, con todo en cortesía o con un descuento por el total. */
const vender = (
  renglones: Array<{ productId: string; modifierIds?: string[]; quantity?: number }>,
  modo: 'con precio' | 'cortesía' | 'descuento total',
  externalId?: string,
) => {
  const subtotal = renglones.reduce((suma, r) => suma + 100 * (r.quantity ?? 1), 0)
  return createOrderWithItems(venueId, {
    items: renglones.map(r => ({ quantity: 1, ...r, ...(modo === 'cortesía' ? { isCortesia: true, cortesiaReason: 'Invitación' } : {}) })),
    staffId,
    performedBy: staffId,
    canCompItems: true,
    taxAmount: 0,
    subtotal,
    discount: modo === 'descuento total' ? subtotal : 0,
    total: modo === 'con precio' ? subtotal : 0,
    tip: 0,
    ...(externalId ? { externalId } : {}),
  } as any)
}

const valesDe = (orderId: string) => prisma.inventoryPosting.findMany({ where: { orderId, effectKind: 'SALE' }, include: { lines: true } })
const existencias = async () => ({
  pieza: Number((await prisma.inventory.findUniqueOrThrow({ where: { productId: pieza } })).currentStock),
  polvo: Number((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: polvo } })).currentStock),
  crema: Number((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: crema } })).currentStock),
})

async function insumo(name: string) {
  const mp = await prisma.rawMaterial.create({
    data: {
      venueId,
      name,
      sku: `MP-${randomUUID()}`,
      currentStock: N(10),
      unit: Unit.KILOGRAM,
      unitType: UnitType.WEIGHT,
      minimumStock: N(0),
      reorderPoint: N(0),
      costPerUnit: N(10),
      avgCostPerUnit: N(10),
    },
  })
  await prisma.stockBatch.create({
    data: {
      rawMaterialId: mp.id,
      venueId,
      batchNumber: `B-${randomUUID()}`,
      initialQuantity: N(10),
      remainingQuantity: N(10),
      unit: Unit.KILOGRAM,
      costPerUnit: N(10),
      receivedDate: new Date('2026-11-01'),
      status: 'ACTIVE',
    },
  })
  return mp.id
}

beforeAll(async () => {
  await prisma.organization.create({ data: { id: venueId, name: venueId, email: `${venueId}@test.example`, phone: '5500000000' } })
  await prisma.venue.create({ data: { id: venueId, organizationId: venueId, name: venueId, slug: venueId } })
  staffId = (await prisma.staff.create({ data: { email: `${venueId}@staff.test`, firstName: 'Caja', lastName: 'Cero' } })).id
  await prisma.staffVenue.create({ data: { venueId, staffId, role: 'MANAGER' } })
  const categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Barra', slug: `barra-${venueId}` } })).id
  const producto = async (name: string, inventoryMethod: 'QUANTITY' | 'RECIPE' | null) =>
    (
      await prisma.product.create({
        data: { venueId, categoryId, name, sku: `${name}-${venueId}`, price: 100, trackInventory: !!inventoryMethod, inventoryMethod },
      })
    ).id
  pieza = await producto('Pieza', 'QUANTITY')
  bebida = await producto('Bebida', 'RECIPE')
  sinInventario = await producto('Servicio', null)
  await prisma.inventory.create({ data: { productId: pieza, venueId, currentStock: N(10) } })
  polvo = await insumo('Polvo')
  crema = await insumo('Crema')
  await prisma.recipe.create({
    data: {
      productId: bebida,
      portionYield: 1,
      totalCost: N(1),
      lines: { create: [{ rawMaterialId: polvo, quantity: N('0.2'), unit: Unit.KILOGRAM }] },
    },
  })
  const grupo = await prisma.modifierGroup.create({ data: { venueId, name: 'Extras' } })
  conCrema = (
    await prisma.modifier.create({
      data: {
        groupId: grupo.id,
        name: 'Con crema',
        price: N(0),
        rawMaterialId: crema,
        quantityPerUnit: N('0.1'),
        unit: Unit.KILOGRAM,
        inventoryMode: 'ADDITION',
      },
    })
  ).id
  conPieza = (await prisma.modifier.create({ data: { groupId: grupo.id, name: 'Con pieza', price: N(0), linkedProductId: pieza } })).id
})

afterEach(() => jest.restoreAllMocks())

afterAll(async () => {
  if (!venueId) return
  await prisma.rawMaterialMovement.deleteMany({ where: { venueId } })
  await prisma.inventoryMovement.deleteMany({ where: { inventory: { venueId } } })
  await prisma.inventoryPostingLine.deleteMany({ where: { posting: { venueId } } })
  await prisma.inventoryPosting.deleteMany({ where: { venueId } })
  await prisma.paymentAllocation.deleteMany({ where: { order: { venueId } } })
  await prisma.payment.deleteMany({ where: { venueId } })
  await prisma.orderAction.deleteMany({ where: { order: { venueId } } })
  await prisma.orderDiscount.deleteMany({ where: { order: { venueId } } })
  await prisma.orderItemModifier.deleteMany({ where: { orderItem: { order: { venueId } } } })
  await prisma.orderItem.deleteMany({ where: { order: { venueId } } })
  await prisma.order.deleteMany({ where: { venueId } })
  await prisma.recipeLine.deleteMany({ where: { recipe: { product: { venueId } } } })
  await prisma.recipe.deleteMany({ where: { product: { venueId } } })
  await prisma.modifier.deleteMany({ where: { group: { venueId } } })
  await prisma.modifierGroup.deleteMany({ where: { venueId } })
  await prisma.lowStockAlert.deleteMany({ where: { venueId } })
  await prisma.stockBatch.deleteMany({ where: { venueId } })
  await prisma.rawMaterial.deleteMany({ where: { venueId } })
  await prisma.inventory.deleteMany({ where: { venueId } })
  await prisma.product.deleteMany({ where: { venueId } })
  await prisma.menuCategory.deleteMany({ where: { venueId } })
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.staffVenue.deleteMany({ where: { venueId } })
  if (staffId) await prisma.staff.deleteMany({ where: { id: staffId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: venueId } })
})

describe('venta de $0 de la terminal: su vale de inventario', () => {
  it('receta con extra y pieza: un vale APPLIED, cada cosa descontada una vez y sus movimientos ligados al vale', async () => {
    const antes = await existencias()
    const orden = await vender(
      [
        { productId: bebida, modifierIds: [conCrema] },
        { productId: pieza, quantity: 3 },
      ],
      'cortesía',
    )
    expect(orden).toMatchObject({ status: 'COMPLETED', paymentStatus: 'PAID' })

    const [vale, ...otros] = await valesDe(orden.id)
    expect(otros).toHaveLength(0)
    expect(vale.status).toBe('APPLIED')
    expect(vale.lines.map(l => l.status)).toEqual(['APPLIED', 'APPLIED'])

    const despues = await existencias()
    expect(despues.pieza).toBeCloseTo(antes.pieza - 3, 3)
    expect(despues.polvo).toBeCloseTo(antes.polvo - 0.2, 3)
    expect(despues.crema).toBeCloseTo(antes.crema - 0.1, 3)
    const lineas = vale.lines.map(l => l.id)
    expect(await prisma.rawMaterialMovement.count({ where: { reference: orden.id } })).toBe(2)
    expect(await prisma.rawMaterialMovement.count({ where: { reference: orden.id, postingLineId: { in: lineas } } })).toBe(2)
    expect(await prisma.inventoryMovement.count({ where: { postingLineId: { in: lineas } } })).toBe(1)
  })

  it('en $0 por un descuento total, no por cortesía: el mismo vale y el mismo descuento', async () => {
    const antes = await existencias()
    const orden = await vender([{ productId: bebida, quantity: 2 }], 'descuento total')
    expect(orden).toMatchObject({ status: 'COMPLETED', paymentStatus: 'PAID' })
    expect(await valesDe(orden.id)).toMatchObject([{ status: 'APPLIED', lines: [{ status: 'APPLIED' }] }])
    expect((await existencias()).polvo).toBeCloseTo(antes.polvo - 0.4, 3)
  })

  it('la misma llave otra vez: la misma venta, un solo vale y ni un descuento más', async () => {
    const externalId = `llave-${randomUUID()}`
    const a = await vender([{ productId: bebida }], 'cortesía', externalId)
    const antes = await existencias()
    const b = await vender([{ productId: bebida }], 'cortesía', externalId)
    expect(b.id).toBe(a.id)
    expect(await valesDe(a.id)).toHaveLength(1)
    expect(await existencias()).toEqual(antes)
  })

  it('el descuento truena después de guardar: la venta sale bien, el vale queda PENDING y el barredor lo termina una sola vez', async () => {
    const antes = await existencias()
    const aplicar = jest.spyOn(vales, 'applySalePosting').mockRejectedValueOnce(new Error('se cayó el proceso'))
    const orden = await vender([{ productId: bebida }], 'cortesía')
    expect(orden).toMatchObject({ status: 'COMPLETED', paymentStatus: 'PAID' })
    const [vale] = await valesDe(orden.id)
    expect(vale.status).toBe('PENDING')
    expect(await existencias()).toEqual(antes)

    aplicar.mockRestore()
    // El barredor de verdad, 4 min después (a los 3 retoma un vale pendiente), hasta que llegue a éste, y otra pasada que ya no lo
    // encuentra. Toma 25, los más viejos primero: con 50 pendientes de otras suites en la misma base, dos pasadas no llegaban.
    const barredor = new InventoryPostingSweeperJob({
      cron: { start: jest.fn(), stop: jest.fn() },
      now: () => new Date(Date.now() + 4 * 60_000),
      apply: vales.applySalePosting,
    })
    for (let i = 0; i < 20 && (await valesDe(orden.id))[0].status !== 'APPLIED'; i++) await barredor.runNow()
    await barredor.runNow()
    expect((await valesDe(orden.id))[0].status).toBe('APPLIED')
    expect((await existencias()).polvo).toBeCloseTo(antes.polvo - 0.2, 3)
  })

  it('si su vale no se puede guardar, la venta tampoco: nacen en la misma transacción', async () => {
    const externalId = `sin-vale-${randomUUID()}`
    const antes = await existencias()
    jest.spyOn(vales, 'createSalePostingInTx').mockRejectedValueOnce(new Error('no se pudo guardar el vale'))
    await expect(vender([{ productId: bebida }], 'cortesía', externalId)).rejects.toThrow('no se pudo guardar el vale')
    expect(await prisma.order.count({ where: { venueId, externalId } })).toBe(0)
    expect(await existencias()).toEqual(antes)

    // El reintento de la terminal, con la misma llave, sí entra y descuenta una vez.
    const orden = await vender([{ productId: bebida }], 'cortesía', externalId)
    expect(await valesDe(orden.id)).toMatchObject([{ status: 'APPLIED' }])
    expect((await existencias()).polvo).toBeCloseTo(antes.polvo - 0.2, 3)
  })

  it('si la venta se deshace después de crear el vale, el vale tampoco queda', async () => {
    const externalId = `deshecha-${randomUUID()}`
    const antes = await prisma.inventoryPosting.count({ where: { venueId } })
    jest.spyOn(entrega, 'alQuedarPagadaEnTx').mockRejectedValueOnce(new Error('falló después del vale'))
    await expect(vender([{ productId: bebida }], 'cortesía', externalId)).rejects.toThrow('falló después del vale')
    expect(await prisma.order.count({ where: { venueId, externalId } })).toBe(0)
    expect(await prisma.inventoryPosting.count({ where: { venueId } })).toBe(antes)
  })

  it('un platillo sin inventario con extras (un insumo y otro platillo): descuenta los dos extras', async () => {
    const antes = await existencias()
    const orden = await vender([{ productId: sinInventario, modifierIds: [conCrema, conPieza] }], 'cortesía')
    expect(await valesDe(orden.id)).toMatchObject([{ status: 'APPLIED', lines: [{ status: 'APPLIED' }] }])
    const despues = await existencias()
    expect(despues.crema).toBeCloseTo(antes.crema - 0.1, 3)
    expect(despues.pieza).toBeCloseTo(antes.pieza - 1, 3)
  })

  it('sin nada que descontar: el vale nace SKIPPED con su motivo', async () => {
    const orden = await vender([{ productId: sinInventario }], 'cortesía')
    expect(await valesDe(orden.id)).toMatchObject([{ status: 'SKIPPED', skipReason: 'NO_TRACKED_ITEMS' }])
  })

  it('con precio: al crearla no hay vale ni descuento, los pone su cobro', async () => {
    const antes = await existencias()
    const orden = await vender([{ productId: bebida }], 'con precio')
    expect(orden.paymentStatus).toBe('PENDING')
    expect(await valesDe(orden.id)).toHaveLength(0)
    expect(await existencias()).toEqual(antes)
  })
})
