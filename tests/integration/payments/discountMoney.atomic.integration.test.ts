/** Plan3b T3: real discount writers and fiscal admission serialize on the same Order. */
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import * as lock from '@/services/shared/paymentShiftClaim'
import { bloquearOrdenParaFacturar } from '@/services/fiscal/admisionIva'
import * as tpv from '@/services/tpv/discount.tpv.service'
import * as controller from '@/controllers/tpv/discount.tpv.controller'
import { applyDiscountToOrder, evaluateAutomaticDiscounts } from '@/services/dashboard/discountEngine.service'
import { recalculateOrderTotals } from '@/services/mobile/comp-item.mobile.service'
import { comoJson, nuevoRepartoDeCuenta } from '@/services/shared/repartoDescuento'
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
import { logAction } from '@/services/dashboard/activity-log.service'
const database = new URL(process.env.TEST_DATABASE_URL ?? '')
if (
  !['localhost', '127.0.0.1'].includes(database.hostname) ||
  !/^\/(codex_testarudo_test_|avoqado_(?:[a-z0-9]+|cambio_r5)_test_)/.test(database.pathname)
) {
  throw new Error('This suite requires an explicitly selected isolated local test database.')
}
const venueId = `discount-money-${randomUUID()}`
// A second venue of the same organization: a TPV route for it must never reach an Order of `venueId`.
const otherVenueId = `discount-money-other-${randomUUID()}`
let staffId: string, staffVenueId: string, productId: string, chargeId: string, discountId: string, couponId: string, customerId: string
let otherProductId: string, secondDiscountId: string, groupId: string
const couponCode = `T3-${randomUUID()}`.toUpperCase()
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
function barrier() {
  let release!: () => void
  const promise = new Promise<void>(resolve => {
    release = resolve
  })
  return { promise, release }
}
// Writers return different shapes (TPV auto vs the rest): the harness only inspects outcomes, so it takes any promise.
const resultOf = (promise: Promise<unknown>) =>
  promise.then(
    value => ({ value, error: undefined }),
    error => ({ value: undefined, error }),
  )
async function waitingOnOrder(minimum = 1) {
  for (let i = 0; i < 100; i++) {
    const [{ count }] = await prisma.$queryRaw<Array<{ count: number }>>`SELECT count(*)::int AS count FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%"Order"%'`
    if (count >= minimum) return
    await pause(20)
  }
  throw new Error('No connection waited on Order')
}
async function newOrder(remove = false, contrato?: 'IVA_APARTE') {
  return prisma.order.create({
    data: {
      venueId,
      ...(contrato ? { contratoDePrecio: contrato } : {}),
      orderNumber: randomUUID(),
      subtotal: 100,
      taxAmount: 16,
      total: 126,
      remainingBalance: 126,
      serviceChargeAmount: remove ? 9 : 10,
      discountAmount: remove ? 10 : 0,
      items: { create: { productId, productName: 'Product', quantity: 1, unitPrice: 100, total: 100, taxAmount: 16 } },
      serviceCharges: { create: { serviceChargeId: chargeId, name: 'Service', type: 'PERCENTAGE', value: 10, amount: remove ? 9 : 10 } },
      ...(remove
        ? { orderDiscounts: { create: { name: 'Remove', type: 'FIXED_AMOUNT', value: 10, amount: 10, taxReduction: 0, isManual: true } } }
        : {}),
    },
    include: { items: true, orderDiscounts: true },
  })
}
async function snapshot(orderId: string, db: Prisma.TransactionClient = prisma) {
  const o = await db.order.findUniqueOrThrow({
    where: { id: orderId },
    include: { orderDiscounts: { orderBy: { id: 'asc' } }, serviceCharges: { orderBy: { id: 'asc' } } },
  })
  return {
    subtotal: Number(o.subtotal),
    discount: Number(o.discountAmount),
    tax: Number(o.taxAmount),
    total: Number(o.total),
    charge: Number(o.serviceChargeAmount),
    remaining: Number(o.remainingBalance),
    version: o.version,
    discounts: o.orderDiscounts.map(d => ({
      id: d.id,
      amount: Number(d.amount),
      tax: Number(d.taxReduction),
      coupon: d.couponCodeId,
      reparto: d.reparto,
    })),
    charges: o.serviceCharges.map(c => ({ id: c.id, amount: Number(c.amount) })),
  }
}
function holdFiscal(orderId: string, after: (tx: Prisma.TransactionClient) => Promise<unknown> = async () => {}) {
  const entered = barrier(),
    finish = barrier()
  const done = prisma.$transaction(
    async tx => {
      await bloquearOrdenParaFacturar(tx, orderId)
      entered.release()
      await finish.promise
      await after(tx)
    },
    { timeout: 15000 },
  )
  return { entered: entered.promise, release: finish.release, done }
}
type Fixture = Awaited<ReturnType<typeof newOrder>>
const prenderCupon = () => prisma.couponCode.update({ where: { id: couponId }, data: { active: true } })
const conCupon = async (...args: Parameters<typeof tpv.applyCouponCode>) => {
  await prenderCupon()
  return tpv.applyCouponCode(...args)
}
const writers = [
  ['predefined', (o: Fixture, venue = venueId) => tpv.applyPredefinedDiscount(venue, o.id, discountId, staffVenueId)],
  ['manual', (o: Fixture, venue = venueId) => tpv.applyManualDiscount(venue, o.id, 'PERCENTAGE', 10, 'Manual', staffVenueId)],
  ['auto', (o: Fixture, venue = venueId) => tpv.applyAutomaticDiscounts(venue, o.id, staffVenueId)],
  ['remove', (o: Fixture, venue = venueId) => tpv.removeDiscount(venue, o.id, o.orderDiscounts[0].id, staffId)],
  ['coupon', (o: Fixture, venue = venueId) => conCupon(venue, o.id, couponCode, staffVenueId)],
] as const
beforeAll(async () => {
  await prisma.organization.create({ data: { id: venueId, name: venueId, email: `${venueId}@test.example`, phone: '5500000000' } })
  await prisma.venue.create({ data: { id: venueId, organizationId: venueId, name: venueId, slug: venueId } })
  await prisma.venue.create({ data: { id: otherVenueId, organizationId: venueId, name: otherVenueId, slug: otherVenueId } })
  staffId = (await prisma.staff.create({ data: { email: `${venueId}@staff.test`, firstName: 'Discount', lastName: 'Atomic' } })).id
  staffVenueId = (await prisma.staffVenue.create({ data: { venueId, staffId, role: 'MANAGER' } })).id
  const category = await prisma.menuCategory.create({ data: { venueId, name: 'Catalog', slug: 'catalog' } })
  productId = (await prisma.product.create({ data: { venueId, categoryId: category.id, name: 'Product', sku: 'T3', price: 100 } })).id
  chargeId = (await prisma.serviceCharge.create({ data: { venueId, name: 'Service', type: 'PERCENTAGE', value: 10 } })).id
  discountId = (
    await prisma.discount.create({
      data: { venueId, name: 'Ten', type: 'PERCENTAGE', value: 10, scope: 'ORDER', isAutomatic: true, isStackable: true },
    })
  ).id
  couponId = (await prisma.couponCode.create({ data: { discountId, code: couponCode } })).id
  customerId = (await prisma.customer.create({ data: { venueId, firstName: 'Customer' } })).id
  otherProductId = (await prisma.product.create({ data: { venueId, categoryId: category.id, name: 'Other', sku: 'T3-OTHER', price: 150 } }))
    .id
  // Second automatic rule for batch tests; inactive unless a test turns it on.
  secondDiscountId = (
    await prisma.discount.create({
      data: {
        venueId,
        name: 'Fixed',
        type: 'FIXED_AMOUNT',
        value: 20,
        scope: 'ORDER',
        isAutomatic: true,
        isStackable: true,
        active: false,
      },
    })
  ).id
  groupId = (await prisma.customerGroup.create({ data: { venueId, name: 'VIP' } })).id
})
beforeEach(async () => {
  await prisma.discount.update({
    where: { id: discountId },
    data: {
      type: 'PERCENTAGE',
      value: 10,
      active: true,
      requiresApproval: false,
      maxDiscountAmount: null,
      minPurchaseAmount: null,
      customerGroupId: null,
      currentUses: 0,
      priority: 0,
      scope: 'ORDER',
      targetItemIds: [],
      buyQuantity: null,
      getQuantity: null,
      getDiscountPercent: null,
    },
  })
  await prisma.discount.update({ where: { id: secondDiscountId }, data: { active: false, value: 20, priority: 0, currentUses: 0 } })
  await prisma.customer.update({ where: { id: customerId }, data: { customerGroupId: null } })
  // hz:2a215c44:D4: con un cupón activo el descuento ya no se pone por su id; el cupón se prende sólo donde se usa (`conCupon`).
  await prisma.couponCode.update({ where: { id: couponId }, data: { active: false, minPurchaseAmount: null, maxUsesPerCustomer: null } })
})
afterEach(() => jest.restoreAllMocks())
afterAll(async () => {
  await prisma.couponRedemption.deleteMany({ where: { couponCodeId: couponId } })
  await prisma.orderDiscount.deleteMany({ where: { order: { venueId } } })
  await prisma.orderServiceCharge.deleteMany({ where: { order: { venueId } } })
  await prisma.orderItem.deleteMany({ where: { order: { venueId } } })
  await prisma.orderPromotion.deleteMany({ where: { order: { venueId } } })
  await prisma.promotion.deleteMany({ where: { venueId } })
  await prisma.payment.deleteMany({ where: { venueId } })
  await prisma.order.deleteMany({ where: { venueId } })
  await prisma.couponCode.deleteMany({ where: { discount: { venueId } } })
  await prisma.discount.deleteMany({ where: { venueId } })
  await prisma.customer.deleteMany({ where: { venueId } })
  await prisma.customerGroup.deleteMany({ where: { venueId } })
  await prisma.serviceCharge.deleteMany({ where: { venueId } })
  await prisma.product.deleteMany({ where: { venueId } })
  await prisma.menuCategory.deleteMany({ where: { venueId } })
  await prisma.staffVenue.deleteMany({ where: { venueId } })
  await prisma.staff.deleteMany({ where: { id: staffId } })
  await prisma.venue.deleteMany({ where: { id: { in: [venueId, otherVenueId] } } })
  await prisma.organization.deleteMany({ where: { id: venueId } })
})

describe('new serialized discount behavior', () => {
  it.each(writers)('%s waits for fiscal admission and rereads PAID without a version bump', async (name, run) => {
    const o = await newOrder(name === 'remove'),
      before = await snapshot(o.id)
    const fiscal = holdFiscal(o.id, tx => tx.order.update({ where: { id: o.id }, data: { paymentStatus: 'PAID', paidAmount: 126 } }))
    let writer: ReturnType<typeof resultOf> | undefined
    try {
      await fiscal.entered
      writer = resultOf(run(o))
      await waitingOnOrder()
      expect(await snapshot(o.id)).toEqual(before)
    } finally {
      fiscal.release()
      await fiscal.done
      await writer
    }
    // D18: el texto exacto que lee la cajera.
    if (name === 'coupon')
      expect((await writer!).value).toMatchObject({
        success: false,
        error: 'Esta cuenta ya está pagada y ya no admite cupones. Si cobraste de más, reembolsa la diferencia.',
      })
    else
      expect((await writer!).error?.message).toBe(
        name === 'remove'
          ? 'Esta cuenta ya está pagada: su descuento ya no se puede quitar.'
          : 'Esta cuenta ya está pagada y ya no admite descuentos. Si cobraste de más, reembolsa la diferencia.',
      )
    expect(await snapshot(o.id)).toEqual(before)
  })
  it.each(writers)('%s from another venue gets 404 and writes nothing', async (name, run) => {
    const o = await newOrder(name === 'remove'),
      before = await snapshot(o.id)
    await expect(run(o, otherVenueId)).rejects.toMatchObject({ statusCode: 404, message: 'Order not found' })
    expect(await snapshot(o.id)).toEqual(before)
    expect((await prisma.discount.findUniqueOrThrow({ where: { id: discountId } })).currentUses).toBe(0)
    expect(await prisma.couponRedemption.count({ where: { orderId: o.id } })).toBe(0)
  })
  it.each(writers)('%s holds Order until fiscal reads the entire committed operation', async (name, run) => {
    const o = await newOrder(name === 'remove'),
      entered = barrier(),
      finish = barrier()
    const original = lock.lockExistingOrderForPayment
    jest.spyOn(lock, 'lockExistingOrderForPayment').mockImplementationOnce(async (...args) => {
      const value = await original(...args)
      entered.release()
      await finish.promise
      return value
    })
    const writer = resultOf(run(o))
    let fiscal: Promise<Awaited<ReturnType<typeof snapshot>>> | undefined
    try {
      await Promise.race([
        entered.promise,
        writer.then(() => {
          throw new Error('writer never acquired Order lock')
        }),
      ])
      fiscal = prisma.$transaction(async tx => {
        await bloquearOrdenParaFacturar(tx, o.id)
        return snapshot(o.id, tx)
      })
      await waitingOnOrder()
    } finally {
      finish.release()
      await writer
    }
    expect((await writer).error).toBeUndefined()
    expect(await fiscal!).toEqual(await snapshot(o.id))
  })
  it.each(writers)('%s rolls back successful discount AND charge writes after a total fault', async (name, run) => {
    const o = await newOrder(name === 'remove'),
      before = await snapshot(o.id)
    const original = prisma.$transaction.bind(prisma)
    let childWritten = false,
      chargeWritten = false
    jest.spyOn(prisma, '$transaction').mockImplementation(((cb: any, opts: any) =>
      original(
        async tx =>
          cb(
            new Proxy(tx, {
              get(target, key) {
                return key === 'order'
                  ? new Proxy(target.order, {
                      get(model, method) {
                        return method === 'update'
                          ? async () => {
                              const after = await snapshot(o.id, tx)
                              childWritten = JSON.stringify(after.discounts) !== JSON.stringify(before.discounts)
                              chargeWritten = JSON.stringify(after.charges) !== JSON.stringify(before.charges)
                              throw new Error('after successful writes')
                            }
                          : Reflect.get(model, method)
                      },
                    })
                  : Reflect.get(target, key)
              },
            }),
          ),
        opts,
      )) as any)
    await expect(run(o)).rejects.toThrow('after successful writes')
    expect(childWritten).toBe(true)
    expect(chargeWritten).toBe(true)
    expect(await snapshot(o.id)).toEqual(before)
    expect((await prisma.discount.findUniqueOrThrow({ where: { id: discountId } })).currentUses).toBe(0)
  })
  it.each(['predefined', 'manual', 'auto', 'coupon'] as const)(
    '%s rereads subtotal and discount amount after fiscal releases',
    async name => {
      const o = await newOrder()
      const fiscal = holdFiscal(o.id, async tx => {
        await tx.order.update({ where: { id: o.id }, data: { subtotal: 200, discountAmount: 50 } })
        await tx.orderItem.update({ where: { id: o.items[0].id }, data: { total: 200, unitPrice: 200 } })
      })
      let writer: ReturnType<typeof resultOf> | undefined
      try {
        await fiscal.entered
        writer = resultOf(writers.find(w => w[0] === name)![1](o))
        await waitingOnOrder()
      } finally {
        fiscal.release()
        await fiscal.done
        await writer
      }
      expect((await writer!).error).toBeUndefined()
      const after = await snapshot(o.id)
      // hz:9520ac8a:D2 y hz:f0b1dac7:D3: el cupón y el manual recalculan como el motor (D5): miden igual que el predefinido y el
      // automático (10 % de los $200 de renglones + los $50 de la cabecera). Antes el manual medía sobre lo que quedaba: $65.
      expect(after.discount).toBe(70)
      expect(after.version).toBe(o.version)
    },
  )
  it('rejects a previously calculated discount whose rules changed without touching the Order version', async () => {
    const o = await newOrder(),
      [cached] = await evaluateAutomaticDiscounts(o.id)
    const fiscal = holdFiscal(o.id, tx => tx.discount.update({ where: { id: discountId }, data: { minPurchaseAmount: 500 } }))
    let writer: ReturnType<typeof resultOf> | undefined
    try {
      await fiscal.entered
      writer = resultOf(applyDiscountToOrder(o.id, cached))
      await waitingOnOrder()
    } finally {
      fiscal.release()
      await fiscal.done
      await writer
    }
    expect((await writer!).value).toMatchObject({ success: false })
    expect((await snapshot(o.id)).discounts).toHaveLength(0)
  })
  it.each(['predefined', 'auto'] as const)('%s recomputes fresh catalog value and tax reduction', async name => {
    const o = await newOrder()
    const fiscal = holdFiscal(o.id, tx => tx.discount.update({ where: { id: discountId }, data: { value: 30 } }))
    let writer: ReturnType<typeof resultOf> | undefined
    try {
      await fiscal.entered
      writer = resultOf(writers.find(w => w[0] === name)![1](o))
      await waitingOnOrder()
    } finally {
      fiscal.release()
      await fiscal.done
      await writer
    }
    expect((await writer!).error).toBeUndefined()
    // D16: sin contrato declarado el descuento no baja el impuesto.
    expect((await snapshot(o.id)).discounts[0]).toMatchObject({ amount: 30, tax: 0 })
  })
  it.each(['predefined', 'auto'] as const)('%s con impuesto aparte reduce lo cobrado en su reparto (30 × 16/100 = 4.80)', async name => {
    const o = await newOrder(false, 'IVA_APARTE')
    const fiscal = holdFiscal(o.id, tx => tx.discount.update({ where: { id: discountId }, data: { value: 30 } }))
    let writer: ReturnType<typeof resultOf> | undefined
    try {
      await fiscal.entered
      writer = resultOf(writers.find(w => w[0] === name)![1](o))
      await waitingOnOrder()
    } finally {
      fiscal.release()
      await fiscal.done
      await writer
    }
    expect((await writer!).error).toBeUndefined()
    const after = await snapshot(o.id)
    expect(after.discounts[0]).toMatchObject({ amount: 30, tax: 4.8 })
    expect(after.tax).toBe(11.2)
  })
  it.each(['predefined', 'coupon'] as const)('%s serializes duplicate concurrent application', async name => {
    const o = await newOrder(),
      fiscal = holdFiscal(o.id)
    let jobs: Array<ReturnType<typeof resultOf>> = []
    try {
      await fiscal.entered
      const run = writers.find(w => w[0] === name)![1]
      jobs = [resultOf(run(o)), resultOf(run(o))]
      await waitingOnOrder(2)
    } finally {
      fiscal.release()
      await fiscal.done
      await Promise.all(jobs)
    }
    const after = await snapshot(o.id)
    expect(after.discounts).toHaveLength(1)
    expect(after.discount).toBe(10)
    expect(await prisma.couponRedemption.count({ where: { orderId: o.id } })).toBe(0)
    expect((await prisma.couponCode.findUniqueOrThrow({ where: { id: couponId } })).currentUses).toBe(0)
  })
  it('coupon revalidates the minimum against the fresh subtotal', async () => {
    await prisma.couponCode.update({ where: { id: couponId }, data: { minPurchaseAmount: 80 } })
    // hz:b269897f:D16: el mínimo se mide con los renglones (como Mesas), así que el cambio que llega mientras el cupón espera baja
    // el renglón y la cabecera juntos, como lo haría otra cajera al cambiar el producto.
    const o = await newOrder(),
      fiscal = holdFiscal(o.id, async tx => {
        await tx.orderItem.updateMany({ where: { orderId: o.id }, data: { unitPrice: 40, total: 40 } })
        await tx.order.update({ where: { id: o.id }, data: { subtotal: 40 } })
      })
    let writer: ReturnType<typeof resultOf> | undefined
    try {
      await fiscal.entered
      writer = resultOf(conCupon(venueId, o.id, couponCode, staffVenueId))
      await waitingOnOrder()
    } finally {
      fiscal.release()
      await fiscal.done
      await writer
    }
    expect((await writer!).value).toMatchObject({ success: false, error: 'Este cupón pide una compra mínima de $80.00.' })
    expect((await snapshot(o.id)).discounts).toHaveLength(0)
  })
  it('coupon revalidates the changed customer and their paid redemption', async () => {
    const paid = await newOrder()
    await prisma.couponRedemption.create({ data: { couponCodeId: couponId, customerId, orderId: paid.id, amountSaved: 10 } })
    await prisma.couponCode.update({ where: { id: couponId }, data: { maxUsesPerCustomer: 1 } })
    const o = await newOrder(),
      fiscal = holdFiscal(o.id, tx => tx.order.update({ where: { id: o.id }, data: { customerId } }))
    let writer: ReturnType<typeof resultOf> | undefined
    try {
      await fiscal.entered
      writer = resultOf(conCupon(venueId, o.id, couponCode, staffVenueId))
      await waitingOnOrder()
    } finally {
      fiscal.release()
      await fiscal.done
      await writer
    }
    expect((await writer!).value).toMatchObject({ success: false, error: 'Este cliente ya usó este cupón 1 vez.' })
    expect((await snapshot(o.id)).discounts).toHaveLength(0)
  })
  // Item-specific bases: ITEM reads the fresh targeted line (not the subtotal), BOGO the fresh quantity.
  const itemScenarios = {
    ITEM: {
      rule: () => ({ scope: 'ITEM' as const, targetItemIds: [productId] }),
      change: async (tx: Prisma.TransactionClient, o: Fixture) => {
        await tx.orderItem.update({ where: { id: o.items[0].id }, data: { unitPrice: 250, total: 250 } })
        await tx.orderItem.create({
          data: { orderId: o.id, productId: otherProductId, productName: 'Other', quantity: 1, unitPrice: 150, total: 150, taxAmount: 24 },
        })
        await tx.order.update({ where: { id: o.id }, data: { subtotal: 400 } })
      },
      // D16: sin contrato declarado el descuento no baja el impuesto.
      expected: { amount: 25, tax: 0 },
      // IVA_APARTE: el renglón queda en $250 con impuesto 16 ⇒ 25 × 16/250.
      expectedAparte: { amount: 25, tax: 1.6 },
      impuestoAparte: 14.4, // 16 − 1.60
    },
    BOGO: {
      rule: () => ({ scope: 'QUANTITY' as const, buyQuantity: 1, getQuantity: 1, getDiscountPercent: 100 }),
      change: async (tx: Prisma.TransactionClient, o: Fixture) => {
        await tx.orderItem.update({ where: { id: o.items[0].id }, data: { quantity: 2, total: 200 } })
        await tx.order.update({ where: { id: o.id }, data: { subtotal: 200 } })
      },
      // D16: sin contrato declarado el descuento no baja el impuesto.
      expected: { amount: 100, tax: 0 },
      // IVA_APARTE: 2 piezas, $200 con impuesto 16 ⇒ 100 × 16/200.
      expectedAparte: { amount: 100, tax: 8 },
      impuestoAparte: 8, // 16 − 8
    },
  }
  it.each([
    ['ITEM', 'predefined'],
    ['ITEM', 'auto'],
    ['BOGO', 'predefined'],
    ['BOGO', 'auto'],
  ] as const)('%s base is recomputed from the fresh lines for %s', async (scenario, name) => {
    const { rule, change, expected } = itemScenarios[scenario]
    await prisma.discount.update({ where: { id: discountId }, data: rule() })
    const o = await newOrder(),
      fiscal = holdFiscal(o.id, tx => change(tx, o))
    let writer: ReturnType<typeof resultOf> | undefined
    try {
      await fiscal.entered
      writer = resultOf(writers.find(w => w[0] === name)![1](o))
      await waitingOnOrder()
    } finally {
      fiscal.release()
      await fiscal.done
      await writer
    }
    expect((await writer!).error).toBeUndefined()
    const after = await snapshot(o.id)
    expect(after.discounts).toHaveLength(1)
    expect(after.discounts[0]).toMatchObject(expected)
  })
  it.each([
    ['ITEM', 'predefined'],
    ['ITEM', 'auto'],
    ['BOGO', 'predefined'],
    ['BOGO', 'auto'],
  ] as const)('%s con impuesto aparte reduce sobre los renglones frescos para %s', async (scenario, name) => {
    const { rule, change, expectedAparte, impuestoAparte } = itemScenarios[scenario]
    await prisma.discount.update({ where: { id: discountId }, data: rule() })
    const o = await newOrder(false, 'IVA_APARTE'),
      fiscal = holdFiscal(o.id, tx => change(tx, o))
    let writer: ReturnType<typeof resultOf> | undefined
    try {
      await fiscal.entered
      writer = resultOf(writers.find(w => w[0] === name)![1](o))
      await waitingOnOrder()
    } finally {
      fiscal.release()
      await fiscal.done
      await writer
    }
    expect((await writer!).error).toBeUndefined()
    const after = await snapshot(o.id)
    expect(after.discounts).toHaveLength(1)
    expect(after.discounts[0]).toMatchObject(expectedAparte)
    expect(after.tax).toBe(impuestoAparte)
  })
  it.each(['predefined', 'auto'] as const)('%s rereads customer-group eligibility after fiscal releases', async name => {
    await prisma.discount.update({ where: { id: discountId }, data: { customerGroupId: groupId } })
    await prisma.customer.update({ where: { id: customerId }, data: { customerGroupId: groupId } })
    const o = await newOrder()
    await prisma.order.update({ where: { id: o.id }, data: { customerId } })
    const fiscal = holdFiscal(o.id, tx => tx.customer.update({ where: { id: customerId }, data: { customerGroupId: null } }))
    let writer: ReturnType<typeof resultOf> | undefined
    try {
      await fiscal.entered
      writer = resultOf(writers.find(w => w[0] === name)![1](o))
      await waitingOnOrder()
    } finally {
      fiscal.release()
      await fiscal.done
      await writer
    }
    if (name === 'predefined') expect((await writer!).error?.message).toBe('Este descuento no aplica a esta cuenta')
    else expect((await writer!).value).toMatchObject({ applied: 0, totalSavings: 0 })
    expect((await snapshot(o.id)).discounts).toHaveLength(0)
  })
  const deactivate = {
    coupon: (tx: Prisma.TransactionClient) => tx.couponCode.update({ where: { id: couponId }, data: { active: false } }),
    discount: (tx: Prisma.TransactionClient) => tx.discount.update({ where: { id: discountId }, data: { active: false } }),
  }
  it.each([
    ['coupon', 'Este cupón está inactivo.'],
    ['discount', 'Este cupón está inactivo.'],
  ] as const)('coupon rereads a %s deactivated while it waited', async (which, error) => {
    await prenderCupon()
    const o = await newOrder(),
      fiscal = holdFiscal(o.id, deactivate[which])
    // Prendido ANTES de que el fiscal lo apague: `conCupon` esperaría su candado y lo volvería a prender.
    let writer: ReturnType<typeof resultOf> | undefined
    try {
      await fiscal.entered
      writer = resultOf(tpv.applyCouponCode(venueId, o.id, couponCode, staffVenueId))
      await waitingOnOrder()
    } finally {
      fiscal.release()
      await fiscal.done
      await writer
    }
    expect((await writer!).value).toMatchObject({ success: false, error })
    expect((await snapshot(o.id)).discounts).toHaveLength(0)
  })
  it('auto rolls back the whole batch when the SECOND discount fails after its writes', async () => {
    await prisma.discount.update({ where: { id: discountId }, data: { priority: 10 } })
    await prisma.discount.update({ where: { id: secondDiscountId }, data: { active: true, priority: 5 } })
    const o = await newOrder(),
      before = await snapshot(o.id)
    const original = prisma.$transaction.bind(prisma)
    let updates = 0
    let insideSecond: Awaited<ReturnType<typeof snapshot>> | undefined
    jest.spyOn(prisma, '$transaction').mockImplementation(((cb: any, opts: any) =>
      original(
        async tx =>
          cb(
            new Proxy(tx, {
              get(target, key) {
                return key === 'order'
                  ? new Proxy(target.order, {
                      get(model, method) {
                        return method === 'update'
                          ? async (args: any) => {
                              if (++updates < 2) return target.order.update(args)
                              insideSecond = await snapshot(o.id, tx)
                              throw new Error('after second discount')
                            }
                          : Reflect.get(model, method)
                      },
                    })
                  : Reflect.get(target, key)
              },
            }),
          ),
        opts,
      )) as any)
    await expect(tpv.applyAutomaticDiscounts(venueId, o.id, staffVenueId)).rejects.toThrow('after second discount')
    // The first discount was fully written (child, charge, totals) and the second child existed when it failed.
    expect(insideSecond?.discounts).toHaveLength(2)
    expect(insideSecond?.discount).toBe(10)
    expect(await snapshot(o.id)).toEqual(before)
    for (const id of [discountId, secondDiscountId])
      expect((await prisma.discount.findUniqueOrThrow({ where: { id } })).currentUses).toBe(0)
  })
  /** A ($100, IVA 16) y B (exento, $100); una fila previa de cuenta de $10 sobre A con 1.60 de reducción y la marca de D16. */
  async function escenarioIvaAparte() {
    const o = await newOrder(false, 'IVA_APARTE')
    const a = o.items[0]
    await prisma.orderItem.create({
      data: { orderId: o.id, productId: otherProductId, productName: 'Other', quantity: 1, unitPrice: 100, total: 100, taxAmount: 0 },
    })
    await prisma.orderDiscount.create({
      data: {
        orderId: o.id,
        name: 'Previa',
        type: 'FIXED_AMOUNT',
        value: 10,
        amount: 10,
        taxReduction: 1.6,
        isManual: true,
        reparto: { v: 1, alcance: 'CUENTA', conPromociones: false, espejo: false, reduceImpuesto: true, renglones: { [a.id]: 1000 } },
      },
    })
    await prisma.order.update({ where: { id: o.id }, data: { subtotal: 200, discountAmount: 10, taxAmount: 14.4 } })
    // La regla: 100 % del producto de A, antes de impuestos ⇒ toma toda la capacidad de A y la previa se va a B.
    await prisma.discount.update({
      where: { id: discountId },
      data: { scope: 'ITEM', targetItemIds: [productId], value: 100, applyBeforeTax: true },
    })
    return o
  }

  it('IVA_APARTE: reparto, reducción e impuesto devuelto retroceden juntos si falla la escritura de los totales', async () => {
    const o = await escenarioIvaAparte()
    const before = await snapshot(o.id)
    const original = prisma.$transaction.bind(prisma)
    let visto: Awaited<ReturnType<typeof snapshot>> | undefined
    jest.spyOn(prisma, '$transaction').mockImplementation(((cb: any, opts: any) =>
      original(
        async tx =>
          cb(
            new Proxy(tx, {
              get(target, key) {
                if (key !== 'order') return Reflect.get(target, key)
                return new Proxy(target.order, {
                  get(model, method) {
                    if (method !== 'update') return Reflect.get(model, method)
                    return async (args: any) => {
                      if (args?.data?.total === undefined) return Reflect.get(model, method).call(model, args) // el incremento del IVA pasa
                      visto = await snapshot(o.id, tx)
                      throw new Error('falla al escribir los totales')
                    }
                  },
                })
              },
            }),
          ),
        opts,
      )) as any)
    await expect(writers.find(w => w[0] === 'predefined')![1](o)).rejects.toThrow('falla al escribir los totales')
    // La sincronización ya había movido el impuesto (+1.60 de la previa − 16 de la nueva, su único escritor: Codex r3 V3).
    expect(visto!.tax).toBe(0)
    expect(visto!.discounts.map(x => x.tax).sort((x, y) => x - y)).toEqual([0, 16]) // la previa recalculada y la nueva
    expect(await snapshot(o.id)).toEqual(before) // y todo retrocedió
  })

  it('IVA_APARTE: el lector fiscal espera y ve la operación completa (reparto, reducciones e impuesto final 0)', async () => {
    const o = await escenarioIvaAparte()
    const entered = barrier(),
      finish = barrier()
    const original = lock.lockExistingOrderForPayment
    jest.spyOn(lock, 'lockExistingOrderForPayment').mockImplementationOnce(async (...args) => {
      const value = await original(...args)
      entered.release()
      await finish.promise
      return value
    })
    const writer = resultOf(writers.find(w => w[0] === 'predefined')![1](o))
    let fiscal: Promise<Awaited<ReturnType<typeof snapshot>>> | undefined
    try {
      await entered.promise
      fiscal = prisma.$transaction(async tx => {
        await bloquearOrdenParaFacturar(tx, o.id)
        return snapshot(o.id, tx)
      })
      await waitingOnOrder()
    } finally {
      finish.release()
      await writer
    }
    expect((await writer).error).toBeUndefined()
    const final = await snapshot(o.id)
    expect(await fiscal!).toEqual(final)
    expect(final.tax).toBe(0) // 14.40 + 1.60 devueltos − 16 de la nueva
  })
})

describe('existing discount policies', () => {
  // D14: el cupón de cortesía regala la cuenta; por la ruta vieja de la TPV pide `orders:comp`, igual que la venta de D5.
  it('D14: un cupón de cortesía sin permiso de cortesía responde 403 y no escribe ni aparta nada', async () => {
    await prisma.discount.update({ where: { id: discountId }, data: { type: 'COMP', value: 100 } })
    const o = await newOrder()
    await expect(conCupon(venueId, o.id, couponCode, staffVenueId)).rejects.toMatchObject({
      statusCode: 403,
      message: 'No tienes permiso para dar cortesías',
    })
    const after = await snapshot(o.id)
    expect(after.discounts).toHaveLength(0)
    expect(await prisma.couponRedemption.count({ where: { orderId: o.id } })).toBe(0)
  })
  it('D14: con permiso de cortesía el cupón COMP descuenta todo lo que queda', async () => {
    await prisma.discount.update({ where: { id: discountId }, data: { type: 'COMP', value: 100 } })
    const o = await newOrder()
    expect(await conCupon(venueId, o.id, couponCode, staffVenueId, true)).toMatchObject({ success: true, amount: 100 })
  })
  // D1 (hz:f34960c5:D1): las hermanas de D14 — descuento de catálogo COMP y cortesía manual — piden `orders:comp`.
  it('D1: un descuento de catálogo COMP sin permiso de cortesía responde 403 y no escribe', async () => {
    await prisma.discount.update({ where: { id: discountId }, data: { type: 'COMP', value: 100 } })
    const o = await newOrder()
    await expect(tpv.applyPredefinedDiscount(venueId, o.id, discountId, staffVenueId)).rejects.toMatchObject({
      statusCode: 403,
      message: 'No tienes permiso para dar cortesías',
    })
    expect((await snapshot(o.id)).discounts).toHaveLength(0)
  })
  it('D1: con permiso de cortesía el COMP del catálogo descuenta todo lo que queda', async () => {
    await prisma.discount.update({ where: { id: discountId }, data: { type: 'COMP', value: 100 } })
    const o = await newOrder()
    expect(await tpv.applyPredefinedDiscount(venueId, o.id, discountId, staffVenueId, {})).toMatchObject({
      success: true,
      amount: 100,
    })
  })
  it('D1: una cortesía manual sin permiso responde 403 aunque traiga un authorizedById', async () => {
    const o = await newOrder()
    await expect(tpv.applyManualDiscount(venueId, o.id, 'COMP', 100, 'Invitación', staffVenueId, staffVenueId)).rejects.toMatchObject({
      statusCode: 403,
      message: 'No tienes permiso para dar cortesías',
    })
    expect((await snapshot(o.id)).discounts).toHaveLength(0)
  })
  // La sesión de la TPV no trae `staffVenueId` (Codex D1 r1 #1): el controlador resuelve la membresía (D3, abajo).
  it('D1: con permiso, la cortesía manual la autoriza quien la aplica, no el id que manda el cliente', async () => {
    const o = await newOrder()
    expect(await tpv.applyManualDiscount(venueId, o.id, 'COMP', 100, 'Invitación', staffVenueId, 'id-inventado', {})).toMatchObject({
      success: true,
      amount: 100,
    })
    expect(await prisma.orderDiscount.findFirst({ where: { orderId: o.id }, select: { authorizedById: true } })).toEqual({
      authorizedById: staffVenueId,
    })
  })
  it('D1: con PIN de gerente, la cortesía manual la autoriza quien tecleó el PIN', async () => {
    const o = await newOrder()
    await tpv.applyManualDiscount(venueId, o.id, 'COMP', 100, 'Invitación', undefined as any, undefined, { porPin: staffVenueId })
    expect(await prisma.orderDiscount.findFirst({ where: { orderId: o.id }, select: { authorizedById: true } })).toEqual({
      authorizedById: staffVenueId,
    })
  })
  // Codex D1 r2 #2: el dueño de la organización tiene el permiso aunque no tenga membresía en la sucursal.
  it('D1: con permiso y sin membresía en el negocio, la cortesía manual se aplica sin autorizador registrado', async () => {
    const o = await newOrder()
    expect(await tpv.applyManualDiscount(venueId, o.id, 'COMP', 100, 'Invitación', undefined, undefined, {})).toMatchObject({
      success: true,
      amount: 100,
    })
    expect(await prisma.orderDiscount.findFirst({ where: { orderId: o.id }, select: { authorizedById: true } })).toEqual({
      authorizedById: null,
    })
  })
  // D3 (hz:f34960c5:D3): la sesión de la TPV no trae `staffVenueId`; el controlador resuelve la membresía de quien llama.
  describe('D3: el descuento de la TPV queda a nombre de quien lo aplicó', () => {
    async function porLaRuta(handler: (req: any, res: any, next: any) => Promise<void>, orderId: string, body: object, userId = staffId) {
      const req = { params: { venueId, orderId }, body, query: {}, headers: {}, authContext: { userId, venueId, role: 'MANAGER' } }
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() }
      const next = jest.fn()
      await handler(req, res, next)
      expect(next).not.toHaveBeenCalled()
      return prisma.orderDiscount.findMany({ where: { orderId }, select: { appliedById: true } })
    }
    it.each([
      ['manual', controller.applyManualDiscount, () => ({ type: 'PERCENTAGE', value: 10, reason: 'Manual' })],
      ['predefinido', controller.applyPredefinedDiscount, () => ({ discountId })],
      ['cupón', controller.applyCouponCode, () => ({ couponCode })],
      ['automático', controller.applyAutomaticDiscounts, () => ({})],
    ] as const)('%s: appliedById = la membresía de quien llama', async (_nombre, handler, body) => {
      if (_nombre === 'cupón') await prenderCupon()
      const o = await newOrder()
      expect(await porLaRuta(handler, o.id, body())).toEqual([{ appliedById: staffVenueId }])
    })
    // Codex D1 r3 #2: la bitácora guarda a la PERSONA (Staff.id), no la membresía (violaba la FK de ActivityLog).
    it('predefinido: la bitácora DISCOUNT_APPLIED lleva el Staff de quien llama', async () => {
      ;(logAction as jest.Mock).mockClear()
      const o = await newOrder()
      await porLaRuta(controller.applyPredefinedDiscount, o.id, { discountId })
      expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'DISCOUNT_APPLIED', staffId }))
    })
    it('sin membresía en este negocio (superadmin): se aplica igual y queda sin autor, como hoy', async () => {
      const o = await newOrder()
      expect(
        await porLaRuta(controller.applyManualDiscount, o.id, { type: 'PERCENTAGE', value: 10, reason: 'x' }, 'sin-membresia'),
      ).toEqual([{ appliedById: null }])
    })
  })
  // hz:e0b12f00:D1 (founder, 6-nov): un descuento manual que deja en $0 lo que queda de la cuenta es una cortesía.
  describe('D1·$0: descuento manual que deja la cuenta en $0', () => {
    it.each([
      ['100 %', 'PERCENTAGE', 100],
      ['fijo igual a lo que queda', 'FIXED_AMOUNT', 100],
      ['fijo mayor que lo que queda', 'FIXED_AMOUNT', 500],
    ] as const)('%s sin permiso de cortesía: 403 y no escribe', async (_n, type, value) => {
      const o = await newOrder()
      await expect(tpv.applyManualDiscount(venueId, o.id, type, value, 'Regalo', staffVenueId)).rejects.toMatchObject({
        statusCode: 403,
        message: 'No tienes permiso para dar cortesías',
      })
      expect((await snapshot(o.id)).discounts).toHaveLength(0)
    })
    it('50 % y luego 100 % de lo que queda sin permiso: el segundo es 403', async () => {
      const o = await newOrder()
      expect(await tpv.applyManualDiscount(venueId, o.id, 'PERCENTAGE', 50, 'Mitad', staffVenueId)).toMatchObject({
        success: true,
        amount: 50,
      })
      await expect(tpv.applyManualDiscount(venueId, o.id, 'PERCENTAGE', 100, 'Resto', staffVenueId)).rejects.toMatchObject({
        statusCode: 403,
      })
      expect((await snapshot(o.id)).discounts).toHaveLength(1)
    })
    it.each([
      ['99 %', 'PERCENTAGE', 99, 99],
      ['fijo un centavo menor', 'FIXED_AMOUNT', 99.99, 99.99],
    ] as const)('%s sin permiso de cortesía: pasa como hoy', async (_n, type, value, amount) => {
      const o = await newOrder()
      expect(await tpv.applyManualDiscount(venueId, o.id, type, value, 'Casi', staffVenueId)).toMatchObject({ success: true, amount })
    })
    // hz:f0b1dac7:D3 (Codex r1 #1): el 100 % de toda la cuenta se guarda como la cortesía que es (el botón «Cortesía» de la TPV vieja).
    it('con permiso de cortesía: pasa, la autoriza quien la aplica y queda como cortesía', async () => {
      const o = await newOrder()
      expect(await tpv.applyManualDiscount(venueId, o.id, 'PERCENTAGE', 100, 'Regalo', staffVenueId, 'id-inventado', {})).toMatchObject({
        success: true,
        amount: 100,
      })
      expect(await prisma.orderDiscount.findFirst({ where: { orderId: o.id }, select: { authorizedById: true, isComp: true } })).toEqual({
        authorizedById: staffVenueId,
        isComp: true,
      })
    })
    // Codex r2 #2: el dueño de la organización sin membresía puede regalar con su permiso, pero no elige el nombre del autorizador.
    it('con permiso y sin membresía: el authorizedById del cliente no queda', async () => {
      const o = await newOrder()
      await tpv.applyManualDiscount(venueId, o.id, 'PERCENTAGE', 100, 'Regalo', undefined, staffVenueId, {})
      expect(await prisma.orderDiscount.findFirst({ where: { orderId: o.id }, select: { authorizedById: true } })).toEqual({
        authorizedById: null,
      })
    })
    it('con PIN de gerente: la autoriza quien tecleó el PIN', async () => {
      const o = await newOrder()
      await tpv.applyManualDiscount(venueId, o.id, 'FIXED_AMOUNT', 100, 'Regalo', undefined, undefined, { porPin: staffVenueId })
      expect(await prisma.orderDiscount.findFirst({ where: { orderId: o.id }, select: { authorizedById: true } })).toEqual({
        authorizedById: staffVenueId,
      })
    })
  })
  // hz:f0b1dac7:D3: el % manual de toda la cuenta por la ruta vieja de la TPV guarda lo que le deja la ronda (sin el combo, founder
  // 8-dic «A»), como el cupón (hz:9520ac8a:D2) y el POS. Antes guardaba el % con el combo y el siguiente recálculo lo bajaba: la cuenta SUBÍA.
  describe('D3: % manual de toda la cuenta con un combo en la cuenta', () => {
    // Platillo $100 + combo $100 (su renglón trae su promoción), sin IVA aparte ni cargos.
    async function cuentaConCombo(soloCombo = false) {
      const o = await prisma.order.create({
        data: {
          venueId,
          orderNumber: randomUUID(),
          subtotal: soloCombo ? 100 : 200,
          taxAmount: 0,
          total: soloCombo ? 100 : 200,
          remainingBalance: soloCombo ? 100 : 200,
          items: {
            create: [
              ...(soloCombo ? [] : [{ productId, productName: 'Platillo', quantity: 1, unitPrice: 100, total: 100, taxAmount: 0 }]),
              { productId: otherProductId, productName: 'Combo', quantity: 1, unitPrice: 100, total: 100, taxAmount: 0 },
            ],
          },
        },
        include: { items: true },
      })
      const promo = await prisma.promotion.create({ data: { venueId, name: 'Combo', type: 'BUNDLE', pricingMode: 'FIXED_TOTAL' } })
      const op = await prisma.orderPromotion.create({
        data: {
          orderId: o.id,
          promotionId: promo.id,
          instanceId: randomUUID(),
          snapshotJson: { name: 'Combo' },
          grossCents: 10000,
          discountCents: 0,
          netCents: 10000,
        },
      })
      await prisma.orderItem.update({ where: { id: o.items.find(i => i.productName === 'Combo')!.id }, data: { orderPromotionId: op.id } })
      return o
    }
    const recalcular = (orderId: string) => prisma.$transaction(tx => recalculateOrderTotals(orderId, 0, 0, tx))

    it('🔴 50 % guarda $50 (sólo el platillo) y el siguiente recálculo no sube la cuenta', async () => {
      const o = await cuentaConCombo()
      expect(await tpv.applyManualDiscount(venueId, o.id, 'PERCENTAGE', 50, 'Mitad', staffVenueId)).toMatchObject({
        success: true,
        amount: 50,
        newOrderTotal: 150,
      })
      const alAplicar = await snapshot(o.id)
      expect(alAplicar).toMatchObject({ discount: 50, total: 150, remaining: 150 })
      expect(alAplicar.discounts.map(d => d.amount)).toEqual([50])
      await recalcular(o.id)
      expect(await snapshot(o.id)).toMatchObject({ discount: 50, total: 150 })
    })
    it('🔴 50 % y luego cortesía de toda la cuenta: queda en $0 y el recálculo no la mueve', async () => {
      const o = await cuentaConCombo()
      await tpv.applyManualDiscount(venueId, o.id, 'PERCENTAGE', 50, 'Mitad', staffVenueId)
      expect(await tpv.applyManualDiscount(venueId, o.id, 'COMP', 0, 'Cortesía', staffVenueId, undefined, {})).toMatchObject({
        success: true,
        amount: 150,
        newOrderTotal: 0,
      })
      await recalcular(o.id)
      expect(await snapshot(o.id)).toMatchObject({ discount: 200, total: 0 })
    })
    // Codex r1 #1: el botón «Cortesía» de «Órdenes» (TPV 2.12–2.20) manda 100 %: es la cortesía de toda la cuenta, regala el combo.
    it('🔴 100 % (la «Cortesía» de la TPV vieja) regala toda la cuenta con el combo, pide permiso y el recálculo no la mueve', async () => {
      const o = await cuentaConCombo()
      await expect(tpv.applyManualDiscount(venueId, o.id, 'PERCENTAGE', 100, 'Cortesia', staffVenueId)).rejects.toMatchObject({
        statusCode: 403,
      })
      expect(await snapshot(o.id)).toMatchObject({ discount: 0, total: 200, discounts: [] })
      expect(await tpv.applyManualDiscount(venueId, o.id, 'PERCENTAGE', 100, 'Cortesia', staffVenueId, undefined, {})).toMatchObject({
        success: true,
        amount: 200,
        newOrderTotal: 0,
      })
      expect(
        await prisma.orderDiscount.findFirst({ where: { orderId: o.id }, select: { type: true, isComp: true, authorizedById: true } }),
      ).toEqual({ type: 'COMP', isComp: true, authorizedById: staffVenueId })
      await recalcular(o.id)
      expect(await snapshot(o.id)).toMatchObject({ discount: 200, total: 0 })
    })
    it('🔴 50 % y luego la «Cortesía» de la TPV vieja (100 %): queda en $0 y el recálculo no la mueve', async () => {
      const o = await cuentaConCombo()
      await tpv.applyManualDiscount(venueId, o.id, 'PERCENTAGE', 50, 'Mitad', staffVenueId)
      expect(await tpv.applyManualDiscount(venueId, o.id, 'PERCENTAGE', 100, 'Cortesia', staffVenueId, undefined, {})).toMatchObject({
        success: true,
        amount: 150,
        newOrderTotal: 0,
      })
      await recalcular(o.id)
      expect(await snapshot(o.id)).toMatchObject({ discount: 200, total: 0 })
    })
    // Codex r1 #2: una cuenta abierta con un % guardado ANTES del arreglo (con el combo: $100 de $200).
    async function conPorcentajeViejo() {
      const o = await cuentaConCombo()
      await prisma.orderDiscount.create({
        data: {
          orderId: o.id,
          type: 'PERCENTAGE',
          name: 'Mitad vieja',
          value: 50,
          amount: 100,
          isManual: true,
          reparto: comoJson(nuevoRepartoDeCuenta({ conPromociones: true })),
        },
      })
      await prisma.order.update({ where: { id: o.id }, data: { discountAmount: 100, total: 100, remainingBalance: 100 } })
      return o
    }
    it('🔴 con un % guardado antes del arreglo, la cortesía deja $0 al aplicarse y después del recálculo', async () => {
      const o = await conPorcentajeViejo()
      expect(await tpv.applyManualDiscount(venueId, o.id, 'COMP', 0, 'Cortesía', staffVenueId, undefined, {})).toMatchObject({
        success: true,
        newOrderTotal: 0,
      })
      expect(await snapshot(o.id)).toMatchObject({ discount: 200, total: 0, remaining: 0 })
      await recalcular(o.id)
      expect(await snapshot(o.id)).toMatchObject({ discount: 200, total: 0 })
    })
    it('con un % guardado antes del arreglo, el fijo hace lo de siempre: no toca las demás filas', async () => {
      const o = await conPorcentajeViejo()
      expect(await tpv.applyManualDiscount(venueId, o.id, 'FIXED_AMOUNT', 5, 'Cinco', staffVenueId)).toMatchObject({
        success: true,
        amount: 5,
        newOrderTotal: 95,
      })
      expect((await snapshot(o.id)).discounts.map(d => d.amount).sort((a, b) => a - b)).toEqual([5, 100])
    })
    // Codex r1 #3: un descuento que no rebaja ni un centavo no se guarda (antes respondía 200 con $0 y dejaba la fila).
    it('🔴 un % o un fijo que no rebaja ni un centavo: 400 y no escribe', async () => {
      const o = await cuentaConCombo()
      for (const [type, value] of [
        ['PERCENTAGE', 0.00001],
        ['FIXED_AMOUNT', 0.001],
      ] as const) {
        await expect(tpv.applyManualDiscount(venueId, o.id, type, value, 'Nada', staffVenueId)).rejects.toMatchObject({ statusCode: 400 })
      }
      expect(await snapshot(o.id)).toMatchObject({ discount: 0, total: 200, discounts: [] })
    })
    it('un % sobre una cuenta que sólo trae el combo no rebaja nada: 400 y no escribe', async () => {
      const o = await cuentaConCombo(true)
      await expect(tpv.applyManualDiscount(venueId, o.id, 'PERCENTAGE', 50, 'Mitad', staffVenueId)).rejects.toMatchObject({
        statusCode: 400,
      })
      expect(await snapshot(o.id)).toMatchObject({ discount: 0, total: 100, discounts: [] })
    })
    it('regresión: el fijo de toda la cuenta sí rebaja el combo (founder 11-dic «B»)', async () => {
      const o = await cuentaConCombo()
      expect(await tpv.applyManualDiscount(venueId, o.id, 'FIXED_AMOUNT', 150, 'Fijo', staffVenueId)).toMatchObject({
        success: true,
        amount: 150,
        newOrderTotal: 50,
      })
      await recalcular(o.id)
      expect(await snapshot(o.id)).toMatchObject({ discount: 150, total: 50 })
    })
  })
  it('D1: un descuento manual de % sigue sin pedir permiso de cortesía', async () => {
    const o = await newOrder()
    expect(await tpv.applyManualDiscount(venueId, o.id, 'PERCENTAGE', 10, 'Manual', staffVenueId)).toMatchObject({
      success: true,
      amount: 10,
    })
  })
  // Codex D1 r3 #1: el cupón tampoco se salta la «aprobación de gerente» de su descuento (D2).
  it('D2: un cupón de un % que pide aprobación se rechaza y no escribe', async () => {
    await prisma.discount.update({ where: { id: discountId }, data: { requiresApproval: true } })
    const o = await newOrder()
    // El camino del CUPÓN (applyCouponCode) conserva su texto en inglés: no es de D2-rechazo-en-español (hz:feb65e93:D2).
    expect(await conCupon(venueId, o.id, couponCode, staffVenueId, true)).toMatchObject({
      success: false,
      error: 'Este cupón pide la aprobación de un gerente y todavía no se puede usar en caja.',
    })
    expect((await snapshot(o.id)).discounts).toHaveLength(0)
  })
  it('D14: un cupón de % sigue sin pedir permiso de cortesía', async () => {
    const o = await newOrder()
    expect(await conCupon(venueId, o.id, couponCode, staffVenueId)).toMatchObject({ success: true, amount: 10 })
  })
  it('automatic discounts needing approval remain skipped', async () => {
    await prisma.discount.update({ where: { id: discountId }, data: { requiresApproval: true } })
    const o = await newOrder()
    expect(await tpv.applyAutomaticDiscounts(venueId, o.id, staffVenueId)).toMatchObject({ applied: 0, totalSavings: 0 })
    expect(await tpv.applyPredefinedDiscount(venueId, o.id, discountId, staffVenueId)).toMatchObject({
      success: false,
      error: 'Este descuento requiere aprobación: no se puede aplicar desde la terminal',
    })
  })
  // D2 (hz:f34960c5:D2): «requiere aprobación de gerente» ya no se cumple con cualquier id que mande la app. La cortesía que la
  // pide la aprueba quien tiene `orders:comp` (el gerente del PIN o, sin PIN, la membresía de quien la aplica, como D1).
  it('D2: una cortesía que pide aprobación, con permiso de cortesía, la autoriza quien la aplica', async () => {
    await prisma.discount.update({ where: { id: discountId }, data: { type: 'COMP', value: 100, requiresApproval: true } })
    const o = await newOrder()
    expect(await tpv.applyPredefinedDiscount(venueId, o.id, discountId, staffVenueId, {})).toMatchObject({
      success: true,
      amount: 100,
    })
    expect(await prisma.orderDiscount.findFirst({ where: { orderId: o.id }, select: { authorizedById: true } })).toEqual({
      authorizedById: staffVenueId,
    })
  })
  it('D2: con PIN de gerente, la cortesía que pide aprobación la autoriza quien tecleó el PIN', async () => {
    await prisma.discount.update({ where: { id: discountId }, data: { type: 'COMP', value: 100, requiresApproval: true } })
    const o = await newOrder()
    await tpv.applyPredefinedDiscount(venueId, o.id, discountId, undefined, { porPin: staffVenueId })
    expect(await prisma.orderDiscount.findFirst({ where: { orderId: o.id }, select: { authorizedById: true } })).toEqual({
      authorizedById: staffVenueId,
    })
  })
  it('D2: con permiso de cortesía y sin membresía en el negocio, la cortesía que pide aprobación se aplica', async () => {
    await prisma.discount.update({ where: { id: discountId }, data: { type: 'COMP', value: 100, requiresApproval: true } })
    const o = await newOrder()
    expect(await tpv.applyPredefinedDiscount(venueId, o.id, discountId, undefined, {})).toMatchObject({ success: true, amount: 100 })
  })
  // Fuera de la cortesía no hay todavía un permiso que apruebe: bajo el candado se rechaza aunque llegue un autorizador.
  it('D2: un % que pide aprobación se rechaza bajo el candado aunque llegue un autorizador, y no escribe', async () => {
    await prisma.discount.update({ where: { id: discountId }, data: { requiresApproval: true } })
    const o = await newOrder()
    expect(await applyDiscountToOrder(o.id, discountId, staffVenueId, staffVenueId, venueId, true)).toMatchObject({
      success: false,
      error: 'Este descuento requiere aprobación: no se puede aplicar desde la terminal',
    })
    expect((await snapshot(o.id)).discounts).toHaveLength(0)
  })
  it('🔴 D4: con el cupón prendido el descuento no se pone por su id (pide el código) y no escribe; con el código sí', async () => {
    await prenderCupon()
    const o = await newOrder(),
      antes = await snapshot(o.id)
    expect(await tpv.applyPredefinedDiscount(venueId, o.id, discountId, staffVenueId)).toMatchObject({
      success: false,
      error: 'Este descuento es de un cupón: pide el código al cliente y ponlo en «Cupón».',
    })
    expect(await snapshot(o.id)).toEqual(antes)
    expect(await tpv.applyCouponCode(venueId, o.id, couponCode, staffVenueId)).toMatchObject({ success: true })
  })
  it('predefined keeps its public errors: inactive rule 404, ineligible rule 400', async () => {
    const o = await newOrder()
    await prisma.discount.update({ where: { id: discountId }, data: { active: false } })
    await expect(tpv.applyPredefinedDiscount(venueId, o.id, discountId, staffVenueId)).rejects.toMatchObject({
      statusCode: 404,
      message: 'Este descuento ya no está disponible',
    })
    await prisma.discount.update({ where: { id: discountId }, data: { active: true, minPurchaseAmount: 500 } })
    await expect(tpv.applyPredefinedDiscount(venueId, o.id, discountId, staffVenueId)).rejects.toMatchObject({
      statusCode: 400,
      message: 'Este descuento no aplica a esta cuenta',
    })
    expect((await snapshot(o.id)).discounts).toHaveLength(0)
  })
  // D1 «como Square» (founder, 7-dic, hz:bfdfe409:D1): antes «PARTIAL remains allowed» (el descuento entraba sobre la cuenta con abono y
  // podía dejarla debajo de lo cobrado). Ahora ningún descuento nuevo entra con abono, por ninguno de los cuatro caminos de la TPV, y la
  // cuenta queda intacta; los automáticos no ponen nada y no truenan.
  it('🔴 D1: PARTIAL rechaza el manual, el del catálogo y el cupón, y los automáticos no ponen nada; la cuenta queda intacta', async () => {
    const o = await newOrder()
    // Deciden los cobros registrados, no la cabecera (Codex r7): el abono de $5 es un Payment COMPLETED de verdad.
    await prisma.payment.create({
      data: {
        venueId,
        orderId: o.id,
        amount: new Prisma.Decimal(5),
        method: 'CASH',
        status: 'COMPLETED',
        feePercentage: new Prisma.Decimal(0),
        feeAmount: new Prisma.Decimal(0),
        netAmount: new Prisma.Decimal(5),
      } as Prisma.PaymentUncheckedCreateInput,
    })
    await prisma.order.update({ where: { id: o.id }, data: { paymentStatus: 'PARTIAL', discountAmount: 95, paidAmount: 5 } })
    const antes = await snapshot(o.id)
    const texto = 'Esta cuenta ya tiene un pago: el descuento se pone antes de cobrar. Para ponerlo ahora, primero devuelve el pago.'
    await expect(tpv.applyManualDiscount(venueId, o.id, 'FIXED_AMOUNT', 20, 'Cap', staffVenueId, undefined, {})).rejects.toMatchObject({
      statusCode: 400,
      message: texto,
    })
    await expect(tpv.applyPredefinedDiscount(venueId, o.id, discountId, staffVenueId)).rejects.toMatchObject({
      statusCode: 400,
      message: texto,
    })
    expect(await conCupon(venueId, o.id, couponCode, staffVenueId)).toMatchObject({
      success: false,
      error: 'Esta cuenta ya tiene un pago: el cupón se pone antes de cobrar. Para ponerlo ahora, primero devuelve el pago.',
    })
    expect(await tpv.applyAutomaticDiscounts(venueId, o.id, staffVenueId)).toMatchObject({ applied: 0, totalSavings: 0 })
    expect(await snapshot(o.id)).toEqual(antes)
  })
  // hz:feb65e93:D1 (Codex r4): la respuesta dice lo que cada fila guardó, no lo pedido. Antes sumaba lo pedido ($10 + $95 = $105) aunque
  // el fijo apilado sólo cupo en lo que quedaba ($90); ningún cliente pinta `totalSavings`, pero no debe decir más de lo que se rebajó.
  it('auto responde lo guardado: el fijo apilado se recorta a lo que queda y el total dice $100, no $105', async () => {
    await prisma.discount.update({ where: { id: discountId }, data: { priority: 10 } })
    await prisma.discount.update({ where: { id: secondDiscountId }, data: { active: true, value: 95, priority: 5 } })
    const o = await newOrder()
    expect(await tpv.applyAutomaticDiscounts(venueId, o.id, staffVenueId)).toMatchObject({ applied: 2, totalSavings: 100 })
    const after = await snapshot(o.id)
    expect(after.discounts.map(d => d.amount).sort((a, b) => a - b)).toEqual([10, 90])
    expect(after.discount).toBe(100)
  })
})
