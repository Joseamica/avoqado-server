import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { createExchange } from '@/services/exchanges/exchange.service'
import { recordRefund } from '@/services/tpv/refund.tpv.service'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { applySalePosting, createSalePostingInTx } from '@/services/inventory/inventoryPosting.service'
import { seedClothingSale } from '../exchanges/seedExchange'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { broadcastToUser: jest.fn(), getBroadcastingService: jest.fn(() => null) },
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn(async () => undefined) }))

// «Regresa al almacén lo que salió menos lo que ya regresó» (decisión «A» del founder, 28-oct). Los 6 casos de Codex rM4
// (docs/audit/2026-10-20-cambio-de-producto/codex-rM4.md) y las regresiones contra hoy. Promesa y plan:
// docs/audit/2026-10-28-inventario-reponer-lo-que-falta/
jest.setTimeout(90000)
type Seed = Awaited<ReturnType<typeof seedClothingSale>>
const fixtures: Seed[] = []
const seed = async (opts?: Parameters<typeof seedClothingSale>[0]) => {
  const s = await seedClothingSale(opts)
  fixtures.push(s)
  return s
}
beforeAll(() => {
  expect(new URL(process.env.TEST_DATABASE_URL!).pathname).toMatch(/^\/avoqado_(?:cambio_(?:fix_|r5_)?test_\d{8}|h1a_test_\d{8}(?:_\d+)?)$/)
})
afterAll(async () => {
  for (const s of fixtures) await s.cleanup()
  await prisma.$disconnect()
})

let ref = 0
const terminal = (s: Seed, cents: number, cobro = 0) =>
  recordRefund(
    s.venueId,
    {
      venueId: s.venueId,
      originalPaymentId: s.payments[cobro].id,
      originalOrderId: s.order.id,
      amount: cents,
      reason: 'CUSTOMER_REQUEST',
      merchantAccountId: s.payments[0].merchantAccountId,
      authorizationNumber: `AUT${++ref}`,
      referenceNumber: `REF${ref}`,
      isPartialRefund: false,
      currency: 'MXN',
      processor: 'angelpay',
      idempotencyKey: `${s.venueId}-inv-${ref}`,
    } as Parameters<typeof recordRefund>[1],
    s.staffId,
  )
const stock = async (productId: string) => Number((await prisma.inventory.findUniqueOrThrow({ where: { productId } })).currentStock)
// El aplicador corre después del commit; se espera a que no quede ningún regreso por aplicar de la venta.
const asentado = async (orderId: string) => {
  for (let i = 0; i < 40; i++) {
    const pendientes = await prisma.inventoryPosting.count({
      where: { orderId, effectKind: 'CUSTOMER_RETURN', status: { in: ['PENDING', 'APPLYING'] } },
    })
    if (pendientes === 0) return
    await new Promise(r => setTimeout(r, 100))
  }
}

describe('reponer lo que falta — los 6 casos de rM4', () => {
  it('1. cambio de 1 de 2 piezas y la TPV devuelve toda la tarjeta: entran 2, no 1', async () => {
    const s = await seed({ card: true, quantity: 2 })
    const antes = await stock(s.products[0].id)
    await createExchange(s.input())
    await terminal(s, 100000)
    await asentado(s.order.id)
    expect(await stock(s.products[0].id)).toBe(antes + 2)
  })

  it('2. la TPV devuelve una parte y después un cambio consume el resto: entran 2, no 1', async () => {
    const s = await seed({ card: true, quantity: 2 })
    const antes = await stock(s.products[0].id)
    await terminal(s, 50000)
    await asentado(s.order.id)
    expect(await stock(s.products[0].id)).toBe(antes)
    const { exchange } = await createExchange(s.input())
    expect(exchange.status).toBe('COMPLETED')
    await asentado(s.order.id)
    expect(await stock(s.products[0].id)).toBe(antes + 2)
  })

  it('3. la venta nueva de un cambio cancelado (nunca salió) no regresa nada al devolverla', async () => {
    const s = await seed({ card: true })
    const nueva = await prisma.order.create({
      data: {
        venueId: s.venueId,
        orderNumber: `NUEVA-${s.venueId}`,
        type: 'TAKEOUT',
        source: 'AVOQADO_IOS',
        status: 'COMPLETED',
        paymentStatus: 'PAID',
        contratoDePrecio: 'IVA_INCLUIDO',
        subtotal: 100,
        taxAmount: 0,
        total: 100,
        paidAmount: 100,
        remainingBalance: 0,
        items: { create: { productId: s.products[1].id, productName: 'Falda L', quantity: 1, unitPrice: 100, taxAmount: 0, total: 100 } },
      },
      include: { items: true },
    })
    const cobro = await prisma.payment.create({
      data: {
        venueId: s.venueId,
        orderId: nueva.id,
        amount: 100,
        tipAmount: 0,
        netAmount: 100,
        feeAmount: 0,
        feePercentage: 0,
        method: 'CASH',
        source: 'POS',
        fundsFlow: 'CASH_DRAWER',
        status: 'COMPLETED',
        type: 'REGULAR',
        splitType: 'FULLPAYMENT',
      },
    })
    await prisma.exchange.create({
      data: {
        venueId: s.venueId,
        idempotencyKey: `${s.venueId}-cancelado`,
        requestHash: 'x'.repeat(64),
        status: 'CANCELLED',
        originalOrderId: s.order.id,
        originalPaymentId: s.payments[0].id,
        newOrderId: nueva.id,
        returnedAmount: 0,
        takenAmount: 100,
        differenceAmount: 100,
        settlementKind: 'COLLECT',
        lines: { returned: [], taken: [] },
        staffId: s.staffId,
      },
    })
    const antes = await stock(s.products[1].id)
    await issueRefund({
      venueId: s.venueId,
      staffId: s.staffId,
      paymentId: cobro.id,
      reason: 'RETURNED_GOODS',
      items: [{ orderItemId: nueva.items[0].id, quantity: 1 }],
      restockItemIds: [nueva.items[0].id],
    })
    await asentado(nueva.id)
    expect(await stock(s.products[1].id)).toBe(antes)
  })

  it('4. una prenda de $0 ya regresada por la devolución total no vuelve a entrar con un cambio', async () => {
    const s = await seed({ card: true })
    await prisma.product.update({ where: { id: s.products[3].id }, data: { price: new Prisma.Decimal(0) } })
    const gratis = await prisma.orderItem.create({
      data: {
        orderId: s.order.id,
        productId: s.products[2].id,
        productName: 'Falda XL',
        quantity: 1,
        unitPrice: 0,
        taxAmount: 0,
        total: 0,
      },
    })
    const antes = await stock(s.products[2].id)
    await terminal(s, 50000)
    await asentado(s.order.id)
    expect(await stock(s.products[2].id)).toBe(antes + 1)
    // Codex c1: la prueba no debe tragarse un rechazo del cambio; si no termina, no demuestra nada.
    const { exchange } = await createExchange(
      s.input(
        s.body({
          returned: [{ orderItemId: gratis.id, quantity: 1, restock: true, reason: 'SIZE' }],
          taken: [{ productId: s.products[3].id, quantity: 1 }],
        }),
      ),
    )
    expect(exchange.status).toBe('COMPLETED')
    await asentado(s.order.id)
    expect(await stock(s.products[2].id)).toBe(antes + 1)
  })

  it('5. el panel repone una pieza y la TPV devuelve el resto: entran 2, no 3', async () => {
    const s = await seed({ card: true, quantity: 2 })
    const antes = await stock(s.products[0].id)
    await issueRefund({
      venueId: s.venueId,
      staffId: s.staffId,
      paymentId: s.payments[0].id,
      reason: 'RETURNED_GOODS',
      items: [{ orderItemId: s.order.items[0].id, quantity: 1 }],
      restockItemIds: [s.order.items[0].id],
    })
    await asentado(s.order.id)
    expect(await stock(s.products[0].id)).toBe(antes + 1)
    await terminal(s, 50000)
    await asentado(s.order.id)
    expect(await stock(s.products[0].id)).toBe(antes + 2)
  })

  it('6. dos devoluciones de la TPV al mismo tiempo: entran 2, no 4', async () => {
    const s = await seed({ card: true, quantity: 2 })
    const antes = await stock(s.products[0].id)
    await Promise.all([terminal(s, 50000), terminal(s, 50000)])
    await asentado(s.order.id)
    expect(await stock(s.products[0].id)).toBe(antes + 2)
  })
})

// Codex c1 (auditoría del código): los tres que rompían la promesa.
describe('reponer lo que falta — Codex c1', () => {
  const panel = (s: Seed, cantidad: number, reponer = true) =>
    issueRefund({
      venueId: s.venueId,
      staffId: s.staffId,
      paymentId: s.payments[0].id,
      reason: 'RETURNED_GOODS',
      items: [{ orderItemId: s.order.items[0].id, quantity: cantidad }],
      ...(reponer ? { restockItemIds: [s.order.items[0].id] } : {}),
    })

  it('#1 el panel devuelve 1 de 1 con reponer: entra 1 (no se cuenta a sí mismo)', async () => {
    const s = await seed({ card: true })
    const antes = await stock(s.products[0].id)
    await panel(s, 1)
    await asentado(s.order.id)
    expect(await stock(s.products[0].id)).toBe(antes + 1)
  })

  it('#1 dos devoluciones del panel sobre el mismo renglón: entran 2', async () => {
    const s = await seed({ card: true, quantity: 2 })
    const antes = await stock(s.products[0].id)
    await panel(s, 1)
    await panel(s, 1)
    await asentado(s.order.id)
    expect(await stock(s.products[0].id)).toBe(antes + 2)
  })

  it('#1 un cambio de una pieza y el panel devuelve la otra: entran 2', async () => {
    const s = await seed({ card: true, quantity: 2 })
    const antes = await stock(s.products[0].id)
    await createExchange(s.input())
    await panel(s, 1)
    await asentado(s.order.id)
    expect(await stock(s.products[0].id)).toBe(antes + 2)
  })

  it('#2 una devolución vieja que pidió reponer pero no movió el almacén no cuenta como regresada', async () => {
    const s = await seed({ card: true, quantity: 2 })
    const antes = await stock(s.products[0].id)
    const { refundId } = await panel(s, 1)
    await asentado(s.order.id)
    // Como antes del arreglo, y con la reposición fallida: sin posting y sin movimiento; el almacén no se movió.
    await prisma.inventoryPosting.deleteMany({ where: { orderId: s.order.id, effectKind: 'CUSTOMER_RETURN' } })
    await prisma.inventoryMovement.deleteMany({ where: { reference: refundId } })
    await prisma.inventory.update({ where: { productId: s.products[0].id }, data: { currentStock: antes } })
    await terminal(s, 50000)
    await asentado(s.order.id)
    expect(await stock(s.products[0].id)).toBe(antes + 2)
  })
})

describe('reponer lo que falta — igual que hoy', () => {
  it('la TPV devuelve toda una venta sin cambios: entran todas sus piezas', async () => {
    const s = await seed({ card: true, quantity: 2 })
    const antes = await stock(s.products[0].id)
    await terminal(s, 100000)
    await asentado(s.order.id)
    expect(await stock(s.products[0].id)).toBe(antes + 2)
  })

  it('el panel devuelve sin reponer: esa pieza ya está resuelta y la TPV sólo regresa la otra', async () => {
    const s = await seed({ card: true, quantity: 2 })
    const antes = await stock(s.products[0].id)
    await issueRefund({
      venueId: s.venueId,
      staffId: s.staffId,
      paymentId: s.payments[0].id,
      reason: 'RETURNED_GOODS',
      items: [{ orderItemId: s.order.items[0].id, quantity: 1 }],
    })
    await asentado(s.order.id)
    expect(await stock(s.products[0].id)).toBe(antes)
    await terminal(s, 50000)
    await asentado(s.order.id)
    expect(await stock(s.products[0].id)).toBe(antes + 1)
  })

  // Límite conocido, decisión «A» del founder (28-oct): las devoluciones de ANTES de este arreglo no dejaron anotación y no se
  // adivinan. Una vieja del panel que repuso una pieza, y después la TPV devuelve el resto: entran las dos otra vez, IGUAL QUE HOY.
  it('límite conocido: una devolución vieja sin anotación no se ve, igual que hoy', async () => {
    const s = await seed({ card: true, quantity: 2 })
    const antes = await stock(s.products[0].id)
    await issueRefund({
      venueId: s.venueId,
      staffId: s.staffId,
      paymentId: s.payments[0].id,
      reason: 'RETURNED_GOODS',
      items: [{ orderItemId: s.order.items[0].id, quantity: 1 }],
      restockItemIds: [s.order.items[0].id],
    })
    await asentado(s.order.id)
    // Como antes del arreglo: sin posting, sólo el movimiento de stock.
    await prisma.inventoryPosting.deleteMany({ where: { orderId: s.order.id, effectKind: 'CUSTOMER_RETURN' } })
    await terminal(s, 50000)
    await asentado(s.order.id)
    expect(await stock(s.products[0].id)).toBe(antes + 3)
  })
})

// hz:15ec4b14:D9: devolver el cobro que sobró no es devolver la mercancía; el cliente se la llevó.
describe('reponer lo que falta — venta cobrada dos veces', () => {
  it('🔴 la TPV devuelve uno de los dos cobros: no entra nada; al devolver el otro, entra la pieza', async () => {
    const s = await seed({ card: true, payments: [500, 500] })
    const antes = await stock(s.products[0].id)
    await terminal(s, 50000, 1)
    await asentado(s.order.id)
    expect(await stock(s.products[0].id)).toBe(antes)
    await terminal(s, 50000, 0)
    await asentado(s.order.id)
    expect(await stock(s.products[0].id)).toBe(antes + 1)
  })

  it('🔴 dos devoluciones al mismo tiempo, una por cobro: entra la pieza una sola vez', async () => {
    const s = await seed({ card: true, payments: [500, 500] })
    const antes = await stock(s.products[0].id)
    await Promise.all([terminal(s, 50000, 0), terminal(s, 50000, 1)])
    await asentado(s.order.id)
    expect(await stock(s.products[0].id)).toBe(antes + 1)
  })

  it('🔴 devuelto el cobro que sobró, el Cambio de una de dos piezas no regresa la otra', async () => {
    const s = await seed({ card: true, quantity: 2, payments: [1000, 1000] })
    const antes = await stock(s.products[0].id)
    await terminal(s, 50000, 1)
    const { exchange } = await createExchange(s.input())
    expect(exchange.status).toBe('COMPLETED')
    await asentado(s.order.id)
    expect(await stock(s.products[0].id)).toBe(antes + 1)
  })
})

// hz:7bbc2870:D2: una pesada es UN renglón con cantidad 1 y sus kilos en `weightQuantity`. La venta descuenta los kilos; el regreso
// leía la cantidad y metía «1 kg» siempre (0.4 vendidos → 0.6 de más; 2.5 vendidos → 1.5 de menos).
describe('reponer lo que falta — producto vendido por peso', () => {
  const kg = (v: number) => new Prisma.Decimal(v)
  /** La venta sembrada pasa a ser una pesada de `kilos` y se descuenta con el vale real (10 − kilos). */
  async function pesada(kilos: number, opts: Parameters<typeof seedClothingSale>[0] = {}) {
    const s = await seed(opts)
    await prisma.product.update({ where: { id: s.products[0].id }, data: { soldByWeight: true, unit: 'KILOGRAM' } })
    await prisma.orderItem.update({
      where: { id: s.order.items[0].id },
      data: { weightQuantity: kg(kilos), weightUnit: 'KILOGRAM' },
    })
    return s
  }
  async function vender(s: Seed) {
    const items = await prisma.orderItem.findMany({
      where: { orderId: s.order.id },
      include: { modifiers: { include: { modifier: true } } },
    })
    const vale = await prisma.$transaction(tx =>
      createSalePostingInTx(tx, { venueId: s.venueId, orderId: s.order.id, items: items as never, staffId: s.staffId }),
    )
    await applySalePosting(vale.id, s.staffId)
  }
  const panel = (s: Seed, reponer: boolean) =>
    issueRefund({
      venueId: s.venueId,
      staffId: s.staffId,
      paymentId: s.payments[0].id,
      reason: 'RETURNED_GOODS',
      items: [{ orderItemId: s.order.items[0].id, quantity: 1 }],
      ...(reponer ? { restockItemIds: [s.order.items[0].id] } : {}),
    })

  it.each([0.4, 2.5])('🔴 panel y POS: salen %s kg, se reembolsa con «Reabastecer» y entran esos kilos', async kilos => {
    const s = await pesada(kilos)
    await vender(s)
    expect(await stock(s.products[0].id)).toBe(10 - kilos)
    await panel(s, true)
    await asentado(s.order.id)
    expect(await stock(s.products[0].id)).toBe(10)
  })

  it.each([0.4, 2.5])('🔴 TPV: la terminal devuelve toda la venta de %s kg y entran esos kilos', async kilos => {
    const s = await pesada(kilos, { card: true })
    await vender(s)
    await terminal(s, 50000)
    await asentado(s.order.id)
    expect(await stock(s.products[0].id)).toBe(10)
  })

  it('sin «Reabastecer» no entra nada y queda resuelta completa, en kilos', async () => {
    const s = await pesada(2.5)
    await vender(s)
    await panel(s, false)
    await asentado(s.order.id)
    expect(await stock(s.products[0].id)).toBe(7.5)
    const lineas = await prisma.inventoryPostingLine.findMany({
      where: { posting: { orderId: s.order.id, effectKind: 'CUSTOMER_RETURN' } },
    })
    expect(lineas.map(l => [l.status, Number(l.expectedQuantityBase)])).toEqual([['SKIPPED', 2.5]])
  })

  it('🔴 Cambio: si con él la venta queda toda devuelta, la pesada que faltaba regresa en kilos', async () => {
    const s = await seed({ card: true })
    await prisma.orderItem.create({
      data: {
        orderId: s.order.id,
        productId: s.products[2].id,
        productName: 'Queso',
        quantity: 1,
        weightQuantity: kg(2.5),
        weightUnit: 'KILOGRAM',
        unitPrice: 0,
        taxAmount: 0,
        total: 0,
      },
    })
    await vender(s)
    expect(await stock(s.products[2].id)).toBe(7.5)
    const { exchange } = await createExchange(s.input())
    expect(exchange.status).toBe('COMPLETED')
    await asentado(s.order.id)
    expect(await stock(s.products[2].id)).toBe(10)
  })

  it('🔴 platillo con receta vendido por peso: regresan los insumos de los kilos vendidos', async () => {
    const s = await pesada(0.4)
    const insumo = await prisma.rawMaterial.create({
      data: {
        venueId: s.venueId,
        name: 'Carne',
        sku: `${s.venueId}-carne`,
        category: 'MEAT',
        unit: 'KILOGRAM',
        unitType: 'WEIGHT',
        currentStock: kg(10),
        minimumStock: kg(0),
        reorderPoint: kg(0),
        costPerUnit: kg(100),
        avgCostPerUnit: kg(100),
      },
    })
    await prisma.stockBatch.create({
      data: {
        venueId: s.venueId,
        rawMaterialId: insumo.id,
        batchNumber: 'L-1',
        initialQuantity: kg(10),
        remainingQuantity: kg(10),
        unit: 'KILOGRAM',
        costPerUnit: kg(100),
        receivedDate: new Date(),
      },
    })
    await prisma.product.update({ where: { id: s.products[0].id }, data: { inventoryMethod: 'RECIPE' } })
    await prisma.recipe.create({
      data: {
        productId: s.products[0].id,
        portionYield: 1,
        totalCost: kg(200),
        lines: { create: { rawMaterialId: insumo.id, quantity: kg(2), unit: 'KILOGRAM' } },
      },
    })
    const queda = async () => Number((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: insumo.id } })).currentStock)
    await vender(s)
    expect(await queda()).toBe(9.2)
    await panel(s, true)
    await asentado(s.order.id)
    expect(await queda()).toBe(10)
  })
})
