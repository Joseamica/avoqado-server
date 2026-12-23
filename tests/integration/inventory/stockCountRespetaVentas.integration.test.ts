/**
 * D10 (`hz:ddfcd1d0:D10`, founder 2-dic: «opción A, como Toast»): el conteo respeta lo que pasó DESPUÉS de contar.
 *
 * 🔴 POR QUÉ EXISTE: al confirmar, el servidor ponía `currentStock = contado`. El ENCARGADO contaba 10 conchas, la
 * CAJERA vendía 3 mientras él terminaba el recorrido y, al confirmar, el sistema volvía a decir 10: las 3 vendidas
 * «regresaban» como un COUNT +3 en el kardex. Ahora cada línea cuenta desde la hora en que se contó (`countedAt`) y lo
 * que se movió después se aplica encima (`nuevo = contado + lo de después`).
 *
 * Contra PostgreSQL real: lo que se prueba es la lectura del kardex a una hora, con sus ligas a la orden y a la merma.
 */
import { randomUUID } from 'crypto'
import { Prisma, RawMaterialMovementType } from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { confirmStockCount, createStockCount, updateStockCount } from '@/services/mobile/inventory.mobile.service'
import { deductInventoryForProduct } from '@/services/dashboard/productInventoryIntegration.service'
import { deductStockFIFO } from '@/services/dashboard/fifoBatch.service'
import { logWaste, WasteInput } from '@/services/shared/inventoryWaste.service'

const D = (value: Prisma.Decimal.Value) => new Prisma.Decimal(value)
const fixture = `conteo-d10-${randomUUID()}`
const pausa = (ms = 25) => new Promise(resolve => setTimeout(resolve, ms))

let organizationId = ''
let venueId = ''
let staffId = ''
let categoryId = ''

function assertTestDatabase(): void {
  const url = process.env.DATABASE_URL ?? ''
  if (/av-db-25(?![-_])/.test(url) || /render\.com/.test(url)) {
    throw new Error('Esta prueba borra datos: nunca contra la base compartida ni producción.')
  }
}

async function clearInventory(): Promise<void> {
  if (!venueId) return
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.stockCount.deleteMany({ where: { venueId } })
  await prisma.rawMaterialMovement.deleteMany({ where: { venueId } })
  await prisma.inventoryMovement.deleteMany({ where: { inventory: { venueId } } })
  await prisma.inventoryWasteReport.deleteMany({ where: { venueId } })
  await prisma.inventoryPosting.deleteMany({ where: { venueId } })
  await prisma.payment.deleteMany({ where: { venueId } })
  await prisma.order.deleteMany({ where: { venueId } })
  await prisma.stockBatch.deleteMany({ where: { venueId } })
  await prisma.lowStockAlert.deleteMany({ where: { venueId } })
  await prisma.inventory.deleteMany({ where: { venueId } })
  await prisma.product.deleteMany({ where: { venueId } })
  await prisma.rawMaterial.deleteMany({ where: { venueId } })
}

beforeAll(async () => {
  assertTestDatabase()
  const organization = await prisma.organization.create({
    data: { name: fixture, email: `${fixture}@example.test`, phone: '5500000000' },
  })
  organizationId = organization.id
  const venue = await prisma.venue.create({
    data: { organizationId, name: fixture, slug: fixture, timezone: 'America/Mexico_City', currency: 'MXN' },
  })
  venueId = venue.id
  const staff = await prisma.staff.create({ data: { email: `staff-${fixture}@example.test`, firstName: 'Prueba', lastName: 'Conteo' } })
  staffId = staff.id
  await prisma.staffVenue.create({ data: { staffId, venueId, role: 'MANAGER', active: true } })
  const category = await prisma.menuCategory.create({ data: { venueId, name: fixture, slug: fixture } })
  categoryId = category.id
})

beforeEach(clearInventory)

afterAll(async () => {
  assertTestDatabase()
  await clearInventory()
  if (categoryId) await prisma.menuCategory.deleteMany({ where: { id: categoryId, venueId } })
  if (venueId) await prisma.staffVenue.deleteMany({ where: { venueId } })
  if (venueId) await prisma.venue.deleteMany({ where: { id: venueId, organizationId } })
  if (organizationId) await prisma.organization.deleteMany({ where: { id: organizationId } })
  if (staffId) await prisma.staff.deleteMany({ where: { id: staffId } })
  await prisma.$disconnect()
})

async function producto(stock: number) {
  return prisma.product.create({
    data: {
      venueId,
      categoryId,
      name: `Concha ${randomUUID()}`,
      sku: randomUUID(),
      price: D(20),
      cost: D(5),
      unit: 'UNIT',
      trackInventory: true,
      inventoryMethod: 'QUANTITY',
      inventory: { create: { venueId, currentStock: D(stock) } },
    },
    include: { inventory: true },
  })
}

async function insumo(stock: number) {
  const item = await prisma.rawMaterial.create({
    data: {
      venueId,
      name: `Harina ${randomUUID()}`,
      sku: randomUUID(),
      category: 'OTHER',
      unit: 'PIECE',
      unitType: 'COUNT',
      currentStock: D(stock),
      minimumStock: D(0),
      reorderPoint: D(0),
      costPerUnit: D(1),
      avgCostPerUnit: D(1),
    },
  })
  await prisma.stockBatch.create({
    data: {
      venueId,
      rawMaterialId: item.id,
      batchNumber: randomUUID(),
      initialQuantity: D(stock),
      remainingQuantity: D(stock),
      unit: 'PIECE',
      costPerUnit: D(1),
      receivedDate: new Date('2026-01-01T00:00:00.000Z'),
      status: 'ACTIVE',
    },
  })
  return item
}

const stockDe = async (productId: string) => (await prisma.inventory.findUniqueOrThrow({ where: { productId } })).currentStock.toString()
const stockInsumo = async (id: string) => (await prisma.rawMaterial.findUniqueOrThrow({ where: { id } })).currentStock.toString()

/** Abre un conteo de UN producto o insumo y devuelve el id de su línea. */
async function abrirConteo(opts: { productId?: string; rawMaterialId?: string }) {
  const conteo = await createStockCount(
    venueId,
    staffId,
    'CYCLE',
    opts.productId ? [opts.productId] : undefined,
    !!opts.rawMaterialId,
    opts.rawMaterialId ? [opts.rawMaterialId] : undefined,
  )
  return { countId: conteo.id, lineaId: conteo.items[0].id }
}

/** El PUT del conteo. `contadoHaceMs` es lo que manda una app nueva: hace cuánto contó, con su propio reloj. */
// Como el ANDROID de hoy: manda la revisión que vio (sin ella, una línea ya aplicada no se reabre; Codex esperado r4, R2).
// Una función se mide justo antes del PUT, en el mismo instante en que el servidor toma su «llegada» (hz:545006c0:D4): medida
// antes de leer la revisión, un runner cargado corría la hora de contar detrás de la venta de 25 ms después (GitHub, 9-dic).
async function contar(countId: string, lineaId: string, counted: number, haceMs?: number | (() => number)) {
  const { revision } = await prisma.stockCount.findUniqueOrThrow({ where: { id: countId }, select: { revision: true } })
  const contadoHaceMs = typeof haceMs === 'function' ? haceMs() : haceMs
  await updateStockCount(
    countId,
    venueId,
    [{ id: lineaId, counted, ...(contadoHaceMs !== undefined ? { contadoHaceMs } : {}) }],
    undefined,
    revision,
  )
  return prisma.stockCountItem.findUniqueOrThrow({ where: { id: lineaId } })
}

/**
 * Una venta de mostrador que el servidor descuenta con su vale (posting), como lo hace el cobro. `cobradaSinRedEn` es la
 * hora del aparato de un cobro en efectivo hecho sin red (`Payment.clientCreatedAt`, como lo deja el reducer de PAY_CASH).
 */
async function venta(productId: string, cantidad: number, cobradaSinRedEn?: Date) {
  const order = await prisma.order.create({
    data: {
      venueId,
      orderNumber: `D10-${randomUUID()}`,
      total: D(20 * cantidad),
      subtotal: D(20 * cantidad),
      taxAmount: D(0),
      tipAmount: D(0),
    },
  })
  await prisma.payment.create({
    data: {
      venueId,
      orderId: order.id,
      amount: D(20 * cantidad),
      tipAmount: D(0),
      netAmount: D(20 * cantidad),
      feePercentage: 0,
      feeAmount: D(0),
      method: 'CASH',
      status: 'COMPLETED',
      type: 'REGULAR',
      splitType: 'FULLPAYMENT',
      source: 'POS',
      fundsFlow: 'CASH_DRAWER',
      ...(cobradaSinRedEn ? { clientCreatedAt: cobradaSinRedEn } : {}),
    },
  })
  const posting = await prisma.inventoryPosting.create({
    data: {
      venueId,
      sourceKind: 'ORDER',
      sourceId: order.id,
      effectKind: 'SALE',
      orderId: order.id,
      status: 'APPLIED',
      appliedAt: new Date(),
    },
  })
  const linea = await prisma.inventoryPostingLine.create({
    data: { postingId: posting.id, effectKey: 'l1', productId, expectedQuantityBase: D(cantidad) },
  })
  await deductInventoryForProduct(venueId, productId, cantidad, order.id, staffId, undefined, { postingLineId: linea.id })
  return order
}

function merma(itemType: 'PRODUCT' | 'RAW_MATERIAL', itemId: string, quantity: number, overrides: Partial<WasteInput> = {}): WasteInput {
  return {
    itemType,
    itemId,
    quantity,
    unit: itemType === 'PRODUCT' ? 'UNIT' : 'PIECE',
    reasonCode: 'OTHER',
    note: 'Prueba D10',
    idempotencyKey: randomUUID(),
    source: 'POS',
    ...overrides,
  }
}

describe('D10 · el conteo respeta lo que pasó después de contar', () => {
  it('🔴 la tarjeta: contar 10 conchas, vender 3, confirmar ⇒ quedan 7', async () => {
    const p = await producto(12)
    const { countId, lineaId } = await abrirConteo({ productId: p.id })
    await contar(countId, lineaId, 10)
    await pausa()
    await venta(p.id, 3)
    expect(await stockDe(p.id)).toBe('9')

    await confirmStockCount(countId, venueId, staffId)

    expect(await stockDe(p.id)).toBe('7')
    const ajuste = await prisma.inventoryMovement.findFirstOrThrow({ where: { inventoryId: p.inventory!.id, type: 'COUNT' } })
    // Corrige lo que de verdad faltaba al contar (12 → 10), encima de lo vendido después.
    expect(ajuste.quantity.toString()).toBe('-2')
    expect(ajuste.previousStock.toString()).toBe('9')
    expect(ajuste.newStock.toString()).toBe('7')
  })

  it('una venta sin red hecha ANTES de contar, que sube después, no se resta otra vez', async () => {
    const p = await producto(12)
    const { countId, lineaId } = await abrirConteo({ productId: p.id })
    const linea = await contar(countId, lineaId, 10)
    await pausa()
    // El aparato la cobró un minuto antes de que se contara: la concha ya no estaba en el anaquel.
    await venta(p.id, 2, new Date(linea.countedAt!.getTime() - 120_000))

    await confirmStockCount(countId, venueId, staffId)

    expect(await stockDe(p.id)).toBe('10')
  })

  it('lo que pasó ANTES de contar no cuenta: manda el stock de esa hora (regresión del 12-ago)', async () => {
    const p = await producto(12)
    const { countId, lineaId } = await abrirConteo({ productId: p.id })
    await venta(p.id, 4) // antes de contar: ya no estaban
    await pausa()
    await contar(countId, lineaId, 8)

    await confirmStockCount(countId, venueId, staffId)

    expect(await stockDe(p.id)).toBe('8')
  })

  it('una merma después de contar se resta; una merma sin red de antes, no', async () => {
    const p = await producto(10)
    const { countId, lineaId } = await abrirConteo({ productId: p.id })
    const linea = await contar(countId, lineaId, 9)
    await pausa()
    await logWaste(venueId, staffId, merma('PRODUCT', p.id, 1))
    await logWaste(venueId, staffId, merma('PRODUCT', p.id, 2, { clientOccurredAt: new Date(linea.countedAt!.getTime() - 120_000) }))

    await confirmStockCount(countId, venueId, staffId)

    // 9 contadas − 1 de la merma de después; la de antes ya no estaba en el anaquel al contar.
    expect(await stockDe(p.id)).toBe('8')
  })

  it('una entrada de mercancía después de contar se suma a lo contado', async () => {
    const p = await producto(10)
    const { countId, lineaId } = await abrirConteo({ productId: p.id })
    await contar(countId, lineaId, 10)
    await pausa()
    await prisma.$transaction(async tx => {
      await tx.inventory.update({ where: { id: p.inventory!.id }, data: { currentStock: { increment: 5 } } })
      await tx.inventoryMovement.create({
        data: {
          inventoryId: p.inventory!.id,
          type: 'PURCHASE',
          quantity: D(5),
          previousStock: D(10),
          newStock: D(15),
          reason: 'Compra D10',
        },
      })
    })

    await confirmStockCount(countId, venueId, staffId)

    expect(await stockDe(p.id)).toBe('15')
  })

  it('insumo: contar 1000, la receta usa 200 después, confirmar ⇒ 800', async () => {
    const harina = await insumo(1200)
    const { countId, lineaId } = await abrirConteo({ rawMaterialId: harina.id })
    await contar(countId, lineaId, 1000)
    await pausa()
    await deductStockFIFO(venueId, harina.id, 200, RawMaterialMovementType.USAGE, { reason: 'Venta D10' })
    expect(await stockInsumo(harina.id)).toBe('1000')

    await confirmStockCount(countId, venueId, staffId)

    expect(await stockInsumo(harina.id)).toBe('800')
  })

  it('insumo sin lotes (legado): el ajuste directo también respeta lo de después', async () => {
    const harina = await prisma.rawMaterial.create({
      data: {
        venueId,
        name: `Sal ${randomUUID()}`,
        sku: randomUUID(),
        category: 'OTHER',
        unit: 'PIECE',
        unitType: 'COUNT',
        currentStock: D(50),
        minimumStock: D(0),
        reorderPoint: D(0),
        costPerUnit: D(1),
        avgCostPerUnit: D(1),
      },
    })
    const { countId, lineaId } = await abrirConteo({ rawMaterialId: harina.id })
    await contar(countId, lineaId, 40)
    await pausa()
    await prisma.$transaction(async tx => {
      await tx.rawMaterial.update({ where: { id: harina.id }, data: { currentStock: { decrement: 5 } } })
      await tx.rawMaterialMovement.create({
        data: {
          rawMaterialId: harina.id,
          venueId,
          type: 'USAGE',
          quantity: D(-5),
          unit: 'PIECE',
          previousStock: D(50),
          newStock: D(45),
          reason: 'Venta D10',
        },
      })
    })

    await confirmStockCount(countId, venueId, staffId)

    expect(await stockInsumo(harina.id)).toBe('35')
  })

  describe('la hora de cada línea', () => {
    it('app vieja: re-mandar la misma cantidad NO mueve la hora; otra cantidad sí', async () => {
      const p = await producto(10)
      const { countId, lineaId } = await abrirConteo({ productId: p.id })
      const primera = await contar(countId, lineaId, 7)
      await pausa()
      const igual = await contar(countId, lineaId, 7)
      expect(igual.countedAt!.toISOString()).toBe(primera.countedAt!.toISOString())
      await pausa()
      const otra = await contar(countId, lineaId, 6)
      expect(otra.countedAt!.getTime()).toBeGreaterThan(primera.countedAt!.getTime())
    })

    it('app nueva: la hora es «llegada − contadoHaceMs», sin acotarse a la apertura del cíclico', async () => {
      const p = await producto(10)
      const { countId, lineaId } = await abrirConteo({ productId: p.id })
      const antes = Date.now()
      const linea = await contar(countId, lineaId, 7, 10 * 60_000)
      const conteo = await prisma.stockCount.findUniqueOrThrow({ where: { id: countId } })
      // Diez minutos ANTES de que el cíclico existiera en el servidor: ANDROID lo crea hasta confirmar.
      expect(linea.countedAt!.getTime()).toBeLessThan(conteo.createdAt.getTime())
      expect(linea.countedAt!.getTime()).toBeGreaterThanOrEqual(antes - 10 * 60_000 - 5)
      expect(linea.countedAt!.getTime()).toBeLessThanOrEqual(Date.now() - 10 * 60_000 + 5)
    })

    it('una duración que no es número no tumba el PUT: se toma la regla de siempre', async () => {
      const p = await producto(10)
      const { countId, lineaId } = await abrirConteo({ productId: p.id })
      await updateStockCount(countId, venueId, [{ id: lineaId, counted: 7, contadoHaceMs: 'no-es-numero' }])
      const linea = await prisma.stockCountItem.findUniqueOrThrow({ where: { id: lineaId } })
      expect(linea.countedAt).not.toBeNull()
      expect(linea.counted.toString()).toBe('7')
    })

    it('🔴 ANDROID: contó sin que el cíclico existiera, la cajera vendió, se crea y confirma todo junto ⇒ 7', async () => {
      const p = await producto(12)
      const contadoEn = Date.now()
      await pausa()
      await venta(p.id, 3) // la cajera vende mientras el encargado termina su recorrido
      await pausa()
      // Al confirmar, ANDROID crea el cíclico, manda las líneas con su edad y confirma.
      const { countId, lineaId } = await abrirConteo({ productId: p.id })
      await contar(countId, lineaId, 10, () => Date.now() - contadoEn)

      await confirmStockCount(countId, venueId, staffId)

      expect(await stockDe(p.id)).toBe('7')
      // Prueba en la SAMSUNG (2-dic): la foto del cíclico se tomó DESPUÉS de la venta (9) y el conteo guardado decía
      // «Esperado 9 · Contado 10 · +1». Debe decir lo que había a la hora de contar: 12, y −2 como el kardex.
      const linea = await prisma.stockCountItem.findUniqueOrThrow({ where: { id: lineaId } })
      expect(linea.expected.toString()).toBe('12')
    })

    it('🔴 ANDROID, insumo: contó 1000, la receta usó 200, se crea el cíclico y se confirma ⇒ esperado 1200 y queda 800', async () => {
      const harina = await insumo(1200)
      const contadoEn = Date.now()
      await pausa()
      await deductStockFIFO(venueId, harina.id, 200, RawMaterialMovementType.USAGE, { reason: 'Venta D10' })
      await pausa()
      const { countId, lineaId } = await abrirConteo({ rawMaterialId: harina.id })
      await contar(countId, lineaId, 1000, () => Date.now() - contadoEn)

      await confirmStockCount(countId, venueId, staffId)

      expect(await stockInsumo(harina.id)).toBe('800')
      const linea = await prisma.stockCountItem.findUniqueOrThrow({ where: { id: lineaId } })
      expect(linea.expected.toString()).toBe('1200')
    })
  })

  it('otro conteo confirmado en medio: el ajuste no lo cuenta, pero el esperado de la línea sí (Codex esperado r1 #1)', async () => {
    const p = await producto(12)
    const a = await abrirConteo({ productId: p.id })
    await contar(a.countId, a.lineaId, 10) // ENCARGADA cuenta 10 con 12 en sistema
    await pausa()
    const b = await abrirConteo({ productId: p.id })
    await contar(b.countId, b.lineaId, 8)
    await confirmStockCount(b.countId, venueId, staffId) // OTRO ENCARGADO deja 8
    expect(await stockDe(p.id)).toBe('8')

    await confirmStockCount(a.countId, venueId, staffId)

    expect(await stockDe(p.id)).toBe('10') // gana el último que confirma, como antes de D10
    const linea = await prisma.stockCountItem.findUniqueOrThrow({ where: { id: a.lineaId } })
    expect(linea.expected.toString()).toBe('12') // a la hora de contar faltaban 2, no «sobraron 2»
  })

  // Codex (esperado r3 #4): una confirmación que falló a la mitad deja la línea aplicada y el conteo vuelve a «En progreso».
  // La ENCARGADA corrige esa línea: la corrección vale y se aplica una vez, con su hora nueva.
  it('corregir una línea ya aplicada de un conteo reabierto: vale la corrección, sin sumar dos veces', async () => {
    const p = await producto(12)
    const c = await abrirConteo({ productId: p.id })
    await contar(c.countId, c.lineaId, 10)
    await pausa()
    await venta(p.id, 3)
    await confirmStockCount(c.countId, venueId, staffId)
    expect(await stockDe(p.id)).toBe('7')
    // La confirmación «falló» después de aplicar la línea: el conteo vuelve a «En progreso» con la línea sellada.
    await prisma.stockCount.update({ where: { id: c.countId }, data: { status: 'IN_PROGRESS', completedAt: null } })

    await contar(c.countId, c.lineaId, 11) // la ENCARGADA encuentra 4 más en la bodega y corrige la línea
    const reabierta = await prisma.stockCountItem.findUniqueOrThrow({ where: { id: c.lineaId } })
    expect(reabierta.appliedAt).toBeNull()
    await confirmStockCount(c.countId, venueId, staffId)

    expect(await stockDe(p.id)).toBe('11') // la corrección, una vez: 7 + 4
    const conteos = await prisma.inventoryMovement.findMany({
      where: { inventory: { productId: p.id }, type: 'COUNT' },
      orderBy: { createdAt: 'asc' },
      select: { quantity: true },
      take: 5,
    })
    expect(conteos.map(m => m.quantity.toString())).toEqual(['-2', '4'])
  })

  it('🔴 una tablet vieja (sin revisión) no reabre una línea ya aplicada: lo aplicado se queda', async () => {
    const p = await producto(12)
    const c = await abrirConteo({ productId: p.id })
    await contar(c.countId, c.lineaId, 11)
    await confirmStockCount(c.countId, venueId, staffId)
    await prisma.stockCount.update({ where: { id: c.countId }, data: { status: 'IN_PROGRESS', completedAt: null } })

    await updateStockCount(c.countId, venueId, [{ id: c.lineaId, counted: 10 }]) // ANDROID 2.18.1: sin revisión
    const linea = await prisma.stockCountItem.findUniqueOrThrow({ where: { id: c.lineaId } })
    await confirmStockCount(c.countId, venueId, staffId)

    expect(linea.appliedAt).not.toBeNull()
    expect(linea.counted.toString()).toBe('11')
    expect(await stockDe(p.id)).toBe('11')
  })

  it('la misma cantidad re-mandada a una línea ya aplicada no la reabre', async () => {
    const p = await producto(12)
    const c = await abrirConteo({ productId: p.id })
    await contar(c.countId, c.lineaId, 10)
    await confirmStockCount(c.countId, venueId, staffId)
    await prisma.stockCount.update({ where: { id: c.countId }, data: { status: 'IN_PROGRESS', completedAt: null } })

    const linea = await contar(c.countId, c.lineaId, 10)

    expect(linea.appliedAt).not.toBeNull()
  })

  describe('lo que el kardex dice y no pasó, o pasó antes de lo que dice (Codex r1)', () => {
    it('un renglón informativo (saldo igual antes y después) no mueve nada: traspaso interno', async () => {
      const p = await producto(10)
      const { countId, lineaId } = await abrirConteo({ productId: p.id })
      await contar(countId, lineaId, 10)
      await pausa()
      await prisma.inventoryMovement.create({
        data: {
          inventoryId: p.inventory!.id,
          type: 'TRANSFER',
          quantity: D(3),
          previousStock: D(10),
          newStock: D(10),
          reason: 'Traspaso interno',
        },
      })

      await confirmStockCount(countId, venueId, staffId)

      expect(await stockDe(p.id)).toBe('10')
    })

    it('una devolución cuyo vale nació ANTES de contar, aunque el trabajador la escriba después, no se suma otra vez', async () => {
      const p = await producto(7)
      const order = await prisma.order.create({
        data: { venueId, orderNumber: `D10-dev-${randomUUID()}`, total: D(0), subtotal: D(0), taxAmount: D(0), tipAmount: D(0) },
      })
      // La cliente devolvió 3 y el vale de devolución nació en ese momento: las 3 ya están en el anaquel.
      const vale = await prisma.inventoryPosting.create({
        data: {
          venueId,
          sourceKind: 'REFUND_PAYMENT',
          sourceId: randomUUID(),
          effectKind: 'CUSTOMER_RETURN',
          orderId: order.id,
          status: 'PENDING',
        },
      })
      const linea = await prisma.inventoryPostingLine.create({
        data: { postingId: vale.id, effectKey: 'r1', productId: p.id, expectedQuantityBase: D(3) },
      })
      await pausa()
      const { countId, lineaId } = await abrirConteo({ productId: p.id })
      await contar(countId, lineaId, 10)
      await pausa()
      // El trabajador de inventario regresa las 3 al saldo después de que se contó.
      await prisma.$transaction(async tx => {
        await tx.inventory.update({ where: { id: p.inventory!.id }, data: { currentStock: { increment: 3 } } })
        await tx.inventoryMovement.create({
          data: {
            inventoryId: p.inventory!.id,
            type: 'ADJUSTMENT',
            quantity: D(3),
            previousStock: D(7),
            newStock: D(10),
            postingLineId: linea.id,
          },
        })
      })

      await confirmStockCount(countId, venueId, staffId)

      expect(await stockDe(p.id)).toBe('10')
    })

    it('un ajuste manual de tipo COUNT (no de un conteo) sí cuenta como «después»', async () => {
      const harina = await insumo(10)
      const { countId, lineaId } = await abrirConteo({ rawMaterialId: harina.id })
      await contar(countId, lineaId, 10)
      await pausa()
      await prisma.$transaction(async tx => {
        await tx.rawMaterial.update({ where: { id: harina.id }, data: { currentStock: { increment: 5 } } })
        await tx.rawMaterialMovement.create({
          data: {
            rawMaterialId: harina.id,
            venueId,
            type: 'COUNT',
            quantity: D(5),
            unit: 'PIECE',
            previousStock: D(10),
            newStock: D(15),
            reason: 'Ajuste manual',
          },
        })
      })

      await confirmStockCount(countId, venueId, staffId)

      expect(await stockInsumo(harina.id)).toBe('15')
    })

    it('un ajuste manual de tipo COUNT SIN motivo también cuenta como «después»', async () => {
      const harina = await insumo(10)
      const { countId, lineaId } = await abrirConteo({ rawMaterialId: harina.id })
      await contar(countId, lineaId, 10)
      await pausa()
      await deductStockFIFO(venueId, harina.id, 3, RawMaterialMovementType.COUNT, {})

      await confirmStockCount(countId, venueId, staffId)

      expect(await stockInsumo(harina.id)).toBe('7')
    })

    it('un reembolso por importe de una venta sin red de ANTES de contar no la vuelve «después»', async () => {
      const p = await producto(12)
      const { countId, lineaId } = await abrirConteo({ productId: p.id })
      const linea = await contar(countId, lineaId, 10)
      await pausa()
      const order = await venta(p.id, 2, new Date(linea.countedAt!.getTime() - 120_000))
      await prisma.payment.create({
        data: {
          venueId,
          orderId: order.id,
          amount: D(5),
          tipAmount: D(0),
          netAmount: D(5),
          feePercentage: 0,
          feeAmount: D(0),
          method: 'CASH',
          status: 'COMPLETED',
          type: 'REGULAR',
          splitType: 'FULLPAYMENT',
          source: 'POS',
          fundsFlow: 'CASH_DRAWER',
        },
      })

      await confirmStockCount(countId, venueId, staffId)

      expect(await stockDe(p.id)).toBe('10')
    })

    it('lo que escribió el espejo de Shopify no cuenta como «después» (apartadas que siguen en el anaquel)', async () => {
      const p = await producto(10)
      const { countId, lineaId } = await abrirConteo({ productId: p.id })
      await contar(countId, lineaId, 10)
      await pausa()
      await prisma.$transaction(async tx => {
        await tx.inventory.update({ where: { id: p.inventory!.id }, data: { currentStock: { decrement: 3 } } })
        await tx.inventoryMovement.create({
          data: {
            inventoryId: p.inventory!.id,
            type: 'ADJUSTMENT',
            quantity: D(-3),
            previousStock: D(10),
            newStock: D(7),
            reason: 'Shopify: pedido',
          },
        })
      })

      await confirmStockCount(countId, venueId, staffId)

      expect(await stockDe(p.id)).toBe('10')
    })

    it('insumo: lo gastado después pasa lo contado ⇒ queda en cero y sin lotes fantasma', async () => {
      const harina = await insumo(1000)
      const { countId, lineaId } = await abrirConteo({ rawMaterialId: harina.id })
      await contar(countId, lineaId, 100)
      await pausa()
      await deductStockFIFO(venueId, harina.id, 200, RawMaterialMovementType.USAGE, { reason: 'Venta D10' })

      await confirmStockCount(countId, venueId, staffId)

      // 100 contados − 200 gastados después no cuadra (receta o conteo): queda en cero, no en deuda, y los lotes no se
      // quedan con 800 «fantasma».
      expect(await stockInsumo(harina.id)).toBe('0')
      const lotes = await prisma.stockBatch.aggregate({
        where: { rawMaterialId: harina.id, status: 'ACTIVE' },
        _sum: { remainingQuantity: true },
      })
      expect(Number(lotes._sum.remainingQuantity ?? 0)).toBe(0)
    })
  })

  describe('una mesa: lo servido cuenta desde que entró a la cuenta, no desde el cobro (hz:e9a77248:D7)', () => {
    async function abrirMesa() {
      return prisma.order.create({
        data: { venueId, orderNumber: `D10-mesa-${randomUUID()}`, total: D(0), subtotal: D(0), taxAmount: D(0), tipAmount: D(0) },
      })
    }

    /** El MESERO agrega el producto a la cuenta de la mesa: sale a cocina y se sirve. El saldo no baja hasta cobrar. */
    async function ronda(orderId: string, productId: string, cantidad: number) {
      return prisma.orderItem.create({
        data: { orderId, productId, quantity: cantidad, unitPrice: D(20), taxAmount: D(0), total: D(20 * cantidad) },
      })
    }

    /** La CAJERA cobra la mesa: un pago y UN vale con un renglón por producto de la cuenta, como el cobro de la mesa. */
    async function cobrarMesa(orderId: string, productId: string) {
      const items = await prisma.orderItem.findMany({ where: { orderId }, orderBy: { createdAt: 'asc' } })
      const total = items.reduce((s, i) => s + i.quantity, 0) * 20
      await prisma.payment.create({
        data: {
          venueId,
          orderId,
          amount: D(total),
          tipAmount: D(0),
          netAmount: D(total),
          feePercentage: 0,
          feeAmount: D(0),
          method: 'CASH',
          status: 'COMPLETED',
          type: 'REGULAR',
          splitType: 'FULLPAYMENT',
          source: 'POS',
          fundsFlow: 'CASH_DRAWER',
        },
      })
      const posting = await prisma.inventoryPosting.create({
        data: { venueId, sourceKind: 'ORDER', sourceId: orderId, effectKind: 'SALE', orderId, status: 'APPLIED', appliedAt: new Date() },
      })
      for (const item of items) {
        const linea = await prisma.inventoryPostingLine.create({
          data: { postingId: posting.id, effectKey: item.id, orderItemId: item.id, productId, expectedQuantityBase: D(item.quantity) },
        })
        await deductInventoryForProduct(venueId, productId, item.quantity, orderId, staffId, undefined, { postingLineId: linea.id })
      }
    }

    it('🔴 servida ANTES de contar y cobrada después: no se resta dos veces (cuenta 7, cobran 3 ⇒ 7)', async () => {
      const p = await producto(10)
      const mesa = await abrirMesa()
      // MESERO sirve 3: en el anaquel quedan 7; el saldo sigue en 10 hasta cobrar.
      await ronda(mesa.id, p.id, 3)
      await pausa()
      const { countId, lineaId } = await abrirConteo({ productId: p.id })
      await contar(countId, lineaId, 7)
      await pausa()
      await cobrarMesa(mesa.id, p.id) // CAJERA cobra la mesa: el saldo baja a 7
      expect(await stockDe(p.id)).toBe('7')

      await confirmStockCount(countId, venueId, staffId)

      expect(await stockDe(p.id)).toBe('7')
    })

    it('una ronda que entra DESPUÉS de contar, a una mesa abierta antes, sí se resta (cuenta 10, otra ronda de 3 ⇒ 7)', async () => {
      const p = await producto(12)
      const mesa = await abrirMesa()
      await ronda(mesa.id, p.id, 2) // servidas antes de contar: en el anaquel quedan 10
      await pausa()
      const { countId, lineaId } = await abrirConteo({ productId: p.id })
      await contar(countId, lineaId, 10)
      await pausa()
      await ronda(mesa.id, p.id, 3) // otra ronda a la MISMA cuenta, ya contada: salen 3 más del anaquel
      await pausa()
      await cobrarMesa(mesa.id, p.id)
      expect(await stockDe(p.id)).toBe('7')

      await confirmStockCount(countId, venueId, staffId)

      // Las 2 primeras ya no estaban al contar; las 3 de la segunda ronda salieron después: 10 − 3 = 7. Con la hora de
      // la CUENTA (y no la del producto) quedaría en 10.
      expect(await stockDe(p.id)).toBe('7')
    })
  })
})
