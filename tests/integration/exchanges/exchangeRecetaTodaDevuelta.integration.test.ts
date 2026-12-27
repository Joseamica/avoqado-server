import prisma from '@/utils/prismaClient'
import { createExchange } from '@/services/exchanges/exchange.service'
import { recordRefund } from '@/services/tpv/refund.tpv.service'
import { Prisma } from '@prisma/client'
import { REPARTO_VERSION } from '@/services/shared/repartoDescuento'
import { seedClothingSale } from './seedExchange'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { broadcastToUser: jest.fn(), getBroadcastingService: jest.fn(() => null) },
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn(async () => undefined) }))

// hz:79185340:D2: si el Cambio deja la venta original toda devuelta, regresa también lo que faltaba de los demás renglones (28-oct).
// Las piezas regresaban, pero los ingredientes de un platillo con RECETA se quedaban descontados: el Cambio tiraba `regreso.recetas`,
// que el reembolso del panel y el de la terminal sí reponen (`restockOrderItems`).
jest.setTimeout(60000)
type Seed = Awaited<ReturnType<typeof seedClothingSale>>
const fixtures: Seed[] = []
const D = (n: number | string) => new Prisma.Decimal(n)
beforeAll(() => {
  expect(new URL(process.env.TEST_DATABASE_URL!).pathname).toMatch(/^\/avoqado_(?:cambio_(?:fix_|r5_)?test_\d{8}|h1a_test_\d{8}(?:_\d+)?)$/)
})
afterAll(async () => {
  for (const s of fixtures) {
    await prisma.rawMaterialMovement.deleteMany({ where: { venueId: s.venueId } })
    await prisma.recipe.deleteMany({ where: { product: { venueId: s.venueId } } })
    await s.cleanup()
    await prisma.rawMaterial.deleteMany({ where: { venueId: s.venueId } })
  }
  await prisma.$disconnect()
})

/**
 * Una falda de $500 (por pieza) y café con receta (0.2 kg de café molido por pieza), pagados con tarjeta. `rebaja`: descuento de todo el
 * renglón del café. `otro`: un renglón sin producto.
 */
async function ventaConCafe({ cafe: precioCafe = 50, cafes = 1, rebaja = 0, otro = 0, faltaAlCobrar = 0 } = {}) {
  const s = await seedClothingSale({ card: true })
  fixtures.push(s)
  const raw = await prisma.rawMaterial.create({
    data: {
      venueId: s.venueId,
      sku: `${s.venueId}-cafe`,
      name: 'Café molido',
      currentStock: D(10),
      unit: 'KILOGRAM',
      unitType: 'WEIGHT',
      minimumStock: D(0),
      reorderPoint: D(0),
      costPerUnit: D(1),
      avgCostPerUnit: D(1),
    },
  })
  const cafe = await prisma.product.create({
    data: {
      venueId: s.venueId,
      categoryId: s.products[0].categoryId,
      sku: `${s.venueId}-cafe`,
      name: 'Café',
      price: D(precioCafe),
      trackInventory: true,
      inventoryMethod: 'RECIPE',
    },
  })
  await prisma.recipe.create({
    data: {
      productId: cafe.id,
      portionYield: 1,
      totalCost: D(1),
      lines: { create: [{ rawMaterialId: raw.id, quantity: D('0.2'), unit: 'KILOGRAM' }] },
    },
  })
  const renglonCafe = await prisma.orderItem.create({
    data: {
      orderId: s.order.id,
      productId: cafe.id,
      productName: 'Café',
      quantity: cafes,
      unitPrice: precioCafe,
      discountAmount: rebaja,
      taxAmount: 0,
      total: D(precioCafe).times(cafes),
    },
  })
  if (rebaja > 0)
    await prisma.orderDiscount.create({
      data: {
        orderId: s.order.id,
        type: 'FIXED_AMOUNT',
        name: 'Rebaja',
        value: rebaja,
        amount: rebaja,
        appliedToItemIds: [renglonCafe.id],
        // La fila espejo de un descuento de renglón, como la guarda la caja.
        reparto: {
          v: REPARTO_VERSION,
          alcance: 'DIRIGIDO',
          conPromociones: null,
          espejo: true,
          renglones: { [renglonCafe.id]: Math.round(rebaja * 100) },
        },
      },
    })
  if (otro > 0)
    await prisma.orderItem.create({
      data: { orderId: s.order.id, productName: 'Otro', quantity: 1, unitPrice: otro, discountAmount: 0, taxAmount: 0, total: otro },
    })
  const subtotal = D(500).plus(D(precioCafe).times(cafes)).plus(otro)
  const total = subtotal.minus(rebaja)
  const cobrado = total.minus(faltaAlCobrar)
  await prisma.order.update({ where: { id: s.order.id }, data: { subtotal, discountAmount: rebaja, total, paidAmount: cobrado } })
  await prisma.payment.update({ where: { id: s.payments[0].id }, data: { amount: cobrado, netAmount: cobrado } })
  const cafeMolido = async () => (await prisma.rawMaterial.findUniqueOrThrow({ where: { id: raw.id } })).currentStock.toString()
  const faldas = async () => Number((await prisma.inventory.findUniqueOrThrow({ where: { productId: s.products[0].id } })).currentStock)
  return { s, raw, renglonCafe, cafeMolido, faldas }
}

let ref = 0
const devolucionDeLaTerminal = (s: Seed, cents: number) =>
  recordRefund(
    s.venueId,
    {
      venueId: s.venueId,
      originalPaymentId: s.payments[0].id,
      originalOrderId: s.order.id,
      amount: cents,
      reason: 'CUSTOMER_REQUEST',
      merchantAccountId: s.payments[0].merchantAccountId,
      authorizationNumber: `AUTR${++ref}`,
      referenceNumber: `REFR${ref}`,
      isPartialRefund: true,
      currency: 'MXN',
      processor: 'angelpay',
      idempotencyKey: `${s.venueId}-devolucion-receta-${ref}`,
    } as Parameters<typeof recordRefund>[1],
    s.staffId,
  )

describe('Cambio que deja la venta toda devuelta con un platillo de receta (hz:79185340:D2)', () => {
  it('regresa los ingredientes del platillo una sola vez, ligados a la devolución del Cambio', async () => {
    const { s, raw, renglonCafe, cafeMolido, faldas } = await ventaConCafe()
    const antes = await faldas()
    await devolucionDeLaTerminal(s, 5000) // $50 por importe: la venta todavía no queda toda devuelta
    expect(await cafeMolido()).toBe('10')

    const cuerpo = s.body()
    const { exchange } = await createExchange(s.input(cuerpo))
    expect(exchange.status).toBe('COMPLETED')
    expect(await faldas()).toBe(antes + 1)
    expect(await cafeMolido()).toBe('10.2')
    const movimientos = await prisma.rawMaterialMovement.findMany({
      where: { rawMaterialId: raw.id },
      select: { quantity: true, reference: true, reason: true, postingLine: { select: { orderItemId: true, posting: true } } },
    })
    expect(movimientos).toHaveLength(1)
    // hz:79185340:D4: el Historial del panel lo enseña tal cual, en español y sin ids.
    expect(movimientos[0].reason).toBe('Cambio de producto: Café regresa al inventario')
    // Ligado a la devolución que hizo ESTE Cambio (no a la de $50 de antes) y a la línea de regreso del renglón del café.
    expect(movimientos[0].reference).toBe(exchange.refundPaymentIds[0])
    expect(movimientos[0].postingLine).toMatchObject({
      orderItemId: renglonCafe.id,
      posting: { venueId: s.venueId, effectKind: 'CUSTOMER_RETURN', sourceId: exchange.refundPaymentIds[0] },
    })

    // La repetición por llave responde lo mismo y no vuelve a regresar nada.
    expect((await createExchange(s.input(cuerpo))).replay).toBe(true)
    expect(await cafeMolido()).toBe('10.2')
    expect(await prisma.rawMaterialMovement.count({ where: { rawMaterialId: raw.id } })).toBe(1)
  })

  it('sin devolución previa, el Cambio de la falda no toca los ingredientes del café (la venta no queda toda devuelta)', async () => {
    const { s, cafeMolido, faldas } = await ventaConCafe()
    const antes = await faldas()
    const { exchange } = await createExchange(s.input())
    expect(exchange.status).toBe('COMPLETED')
    expect(await faldas()).toBe(antes + 1)
    expect(await cafeMolido()).toBe('10')
  })

  // hz:f90179f7:D1: la venta se cobró con un centavo de menos, así que todo lo devuelto también suma un centavo de menos. Con todo lo cobrado
  // ya devuelto regresa todo, igual que en una devolución normal, también la pieza que costó ese centavo (decisión del founder, 27-dic-2026).
  it.each([
    ['un café de $50', { cafe: 50, otro: 0 }, 4999, '10.2'],
    ['un café de un centavo', { cafe: 0.01, otro: 50 }, 5000, '10.2'],
    ['un café de $1.00 rebajado a un centavo', { cafe: 1, rebaja: 0.99, otro: 50 }, 5000, '10.2'],
    ['un café de $1.00 rebajado a dos centavos', { cafe: 1, rebaja: 0.98, otro: 50 }, 5001, '10.2'],
    ['dos cafés que juntos costaron un centavo', { cafe: 1, cafes: 2, rebaja: 1.99, otro: 50 }, 5000, '10.4'],
    ['dos cafés que juntos costaron tres centavos', { cafe: 1, cafes: 2, rebaja: 1.97, otro: 50 }, 5002, '10.4'],
  ])('venta cobrada con un centavo de menos, devolución por importe y Cambio: regresa %s', async (_caso, precios, antes, quedaDeCafe) => {
    const { s, cafeMolido } = await ventaConCafe({ ...precios, faltaAlCobrar: 0.01 })
    await devolucionDeLaTerminal(s, antes)
    const { exchange } = await createExchange(s.input())
    expect(exchange.status).toBe('COMPLETED')
    expect(await cafeMolido()).toBe(quedaDeCafe)
  })

  it('venta cobrada completa: si falta devolver un centavo, el café que lo costó sigue vendido', async () => {
    const { s, cafeMolido } = await ventaConCafe({ cafe: 0.01, otro: 50 })
    await devolucionDeLaTerminal(s, 5000)
    const { exchange } = await createExchange(s.input())
    expect(exchange.status).toBe('COMPLETED')
    expect(await cafeMolido()).toBe('10')
  })

  it('la terminal que deja la venta toda devuelta regresa el café con su motivo en español (hz:79185340:D4)', async () => {
    const { s, raw, cafeMolido } = await ventaConCafe()
    await devolucionDeLaTerminal(s, 5000)
    await devolucionDeLaTerminal(s, 50000) // con esta, la venta de $550 queda toda devuelta
    expect(await cafeMolido()).toBe('10.2')
    const regreso = await prisma.rawMaterialMovement.findFirstOrThrow({ where: { rawMaterialId: raw.id }, select: { reason: true } })
    expect(regreso.reason).toBe('Devolución: Café regresa al inventario')
  })
})
