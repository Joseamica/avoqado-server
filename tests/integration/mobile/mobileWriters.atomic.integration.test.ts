/**
 * Plan3b T4: mobile order-discount, split, split-by-seat, promotion, loyalty and stamp writers serialize with fiscal
 * admission on the real Order row, decide from the locked read (no version bump needed), and roll back as one unit;
 * `createOrderWithItems` writes the promotions and its reaffirmed money inside the transaction that creates the order.
 * T5: `addAreaTicketItems` decides and totals from the Order read under the same lock.
 */
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import * as orderLock from '@/services/shared/paymentShiftClaim'
import { OrderTableTopologyChanged } from '@/services/shared/tableOrderLock'
import { BadRequestError } from '@/errors/AppError'
import socketManager from '@/communication/sockets'
import { bloquearOrdenParaFacturar } from '@/services/fiscal/admisionIva'
import {
  applyOrderDiscount,
  createOrderWithItems,
  getOrder,
  mergeOrders,
  payCashOrder,
  removeOrderDiscount,
  splitOrderBySeat,
  splitOrderItems,
} from '@/services/mobile/order.mobile.service'
import { unirCuentasConRecibo } from '@/services/mobile/unirCuentas.mobile.service'
import { applyPromotionToOrder, removePromotionFromOrder } from '@/services/promotions/promotion.service'
import { redeemPointsToOrder } from '@/services/mobile/loyalty.mobile.service'
import { compWholeOrder, recalculateOrderTotals } from '@/services/mobile/comp-item.mobile.service'
import { redeemStampReward } from '@/services/wallet/redeemStampReward.service'
import { processIntents, uuidDeLaTpv } from '@/services/mobile/sync.mobile.service'
import { applyPredefinedDiscount } from '@/services/tpv/discount.tpv.service'
import { getCustomerDiscounts, getEligibleDiscounts } from '@/services/dashboard/discountEngine.service'
import { listarMisDescuentos } from '@/services/public/customerPortal.public.service'
import { applyServiceCharge, removeServiceCharge } from '@/services/mobile/service-charge.mobile.service'
import { aplicarCargoConLlave } from '@/controllers/mobile/service-charge.mobile.controller'
import { applyOrderDiscount as descuentoPorLaRuta, mergeOrders as unirEnElPos } from '@/controllers/mobile/order.mobile.controller'
import { mergeOrders as unirEnLaTpv } from '@/controllers/tpv/order-table.tpv.controller'
import { applyPredefinedDiscount as descuentoEnLaTpv } from '@/controllers/tpv/discount.tpv.controller'
import { bloquearCuentaParaEditar } from '@/services/shared/cuentaCancelada'
import { CUENTA_CON_COBRO_SIN_SEPARAR } from '@/services/shared/cuentaConAbono'
import { addAreaTicketItems, openAreaTicket } from '@/services/mobile/areaTicket.mobile.service'
import { buildAreaTicketCode } from '@/lib/areaTicketCode'
import * as featureAccess from '@/middlewares/checkFeatureAccess.middleware'
import * as basePlan from '@/services/access/basePlan.service'
import * as tableOwnership from '@/middlewares/checkTableOwnership.middleware'
import * as guardiaDeCortesia from '@/middlewares/cortesiaPidePermiso.middleware'
import { CORTESIA_EN_OTRA_CUENTA, CORTESIA_NO_CUBRE_LO_VISTO } from '@/services/shared/llaveDelDescuentoDeMesa'
import { buildItemDiscountRow } from '@/services/shared/discount.service'
import * as activityLog from '@/services/dashboard/activity-log.service'
import * as receiptService from '@/services/dashboard/receipt.dashboard.service'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn() }))

const database = new URL(process.env.TEST_DATABASE_URL ?? '')
if (
  !['localhost', '127.0.0.1'].includes(database.hostname) ||
  !/^\/(codex_testarudo_test_|avoqado_(?:[a-z0-9]+|cambio_r5)_test_)/.test(database.pathname)
) {
  throw new Error('This suite requires an explicitly selected isolated local test database.')
}
const venueId = `mobile-writers-${randomUUID()}`
// A second venue of the same organization: a route for it must never reach an Order of `venueId`.
const otherVenueId = `mobile-writers-other-${randomUUID()}`
let staffId: string, customerId: string, productA: string, productB: string
let discountId: string, fixedDiscountId: string, promotionId: string, draftPromotionId: string
let selections: Array<{ groupId: string; optionId: string }>, draftSelections: Array<{ groupId: string; optionId: string }>
let cycle = 0
// Area tickets (T5): the area terminal mints codes on partition 47; the cash register claims.
const AREA_DEVICE = `area-${randomUUID()}`
let cashTerminalId: string, modifierId: string
let ticketCounter = 0

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
function barrier() {
  let release!: () => void
  const promise = new Promise<void>(resolve => {
    release = resolve
  })
  return { promise, release }
}
// Writers return different shapes: the harness only inspects outcomes.
const resultOf = (promise: Promise<unknown>) =>
  promise.then(
    value => ({ value: value as any, error: undefined as any }),
    error => ({ value: undefined as any, error }),
  )
async function waitingOn(pattern = '%"Order"%', minimum = 1) {
  for (let attempt = 0; attempt < 150; attempt++) {
    const [{ count }] = await prisma.$queryRaw<Array<{ count: number }>>`
      SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database()
      AND wait_event_type = 'Lock' AND query ILIKE ${pattern}`
    if (count >= minimum) return
    await pause(20)
  }
  throw new Error(`No connection waited on ${pattern}`)
}
function holdFiscal(orderId: string, after: (tx: Prisma.TransactionClient) => Promise<unknown> = async () => {}, timeout = 15_000) {
  const entered = barrier(),
    finish = barrier()
  const done = prisma.$transaction(
    async tx => {
      await bloquearOrdenParaFacturar(tx, orderId)
      entered.release()
      await finish.promise
      await after(tx)
    },
    { timeout },
  )
  return { entered: entered.promise, release: finish.release, done }
}
/** The barrier belongs to the actual ordered scope claim of this fixture, never a Venue or unrelated Order. */
function pauseAfterScopeOrderLock(orderId: string, entered: (pid: number) => void, finish: Promise<void>) {
  const original = prisma.$transaction.bind(prisma)
  let paused = false
  jest.spyOn(prisma, '$transaction').mockImplementation(((callback: any, options: any) =>
    Array.isArray(callback)
      ? original(callback, options)
      : original(
          async tx =>
            callback(
              new Proxy(tx, {
                get(target, key) {
                  if (key !== '$queryRaw') return Reflect.get(target, key)
                  return async (...args: unknown[]) => {
                    const rows: unknown = await Reflect.apply(target.$queryRaw, target, args)
                    const sql = Array.isArray(args[0]) ? args[0].join('?').replace(/\s+/g, ' ').trim() : ''
                    const ids = args[2]
                    if (
                      !paused &&
                      sql ===
                        'SELECT id FROM "Order" WHERE "venueId"=? AND id=ANY(?::text[]) ORDER BY "createdAt" DESC, id DESC FOR UPDATE' &&
                      args[1] === venueId &&
                      Array.isArray(ids) &&
                      ids.includes(orderId) &&
                      Array.isArray(rows) &&
                      rows.some(row => row.id === orderId)
                    ) {
                      paused = true
                      const [{ pid }] = await target.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
                      entered(pid)
                      await finish
                    }
                    return rows
                  }
                },
              }),
            ),
          options,
        )) as any)
}
async function waitingOnBackend(pid: number) {
  for (let attempt = 0; attempt < 150; attempt++) {
    const [{ count }] = await prisma.$queryRaw<Array<{ count: number }>>`
      SELECT count(*)::int AS count FROM pg_stat_activity
      WHERE ${pid}::int = ANY(pg_blocking_pids(pid)) AND query ILIKE '%"Order"%'`
    if (count > 0) return
    await pause(20)
  }
  throw new Error(`No fiscal connection waited on writer backend ${pid}`)
}
/** Runs `run` while fiscal admission holds the Order; returns its outcome after fiscal commits. */
async function whileFiscalHolds(orderId: string, change: (tx: Prisma.TransactionClient) => Promise<unknown>, run: () => Promise<unknown>) {
  const fiscal = holdFiscal(orderId, change)
  let writer: ReturnType<typeof resultOf> | undefined
  try {
    await fiscal.entered
    writer = resultOf(run())
    await waitingOn()
  } finally {
    fiscal.release()
    await Promise.allSettled([fiscal.done, ...(writer ? [writer] : [])])
  }
  await fiscal.done
  return writer!
}
async function snapshot(orderId: string, db: Prisma.TransactionClient = prisma) {
  const o = await db.order.findUniqueOrThrow({
    where: { id: orderId },
    include: {
      items: { orderBy: { id: 'asc' } },
      orderDiscounts: { orderBy: { id: 'asc' } },
      promotions: { orderBy: { id: 'asc' } },
    },
  })
  return {
    status: o.status,
    paymentStatus: o.paymentStatus,
    version: o.version,
    subtotal: Number(o.subtotal),
    discount: Number(o.discountAmount),
    total: Number(o.total),
    // B2b (Codex r2: r1 #9): la foto ve también el impuesto de la cabecera y la reducción de cada fila — las escrituras fiscales
    // de D16 retroceden con todo lo demás.
    tax: Number(o.taxAmount),
    paid: Number(o.paidAmount),
    remaining: Number(o.remainingBalance),
    // B2 (Codex r1 #8): la foto ve el descuento propio de cada renglón y el reparto de cada fila.
    items: o.items.map(i => ({
      id: i.id,
      total: Number(i.total),
      promo: i.orderPromotionId,
      seat: i.seat,
      discount: Number(i.discountAmount),
      appliedDiscountId: i.appliedDiscountId,
    })),
    discounts: o.orderDiscounts.map(d => ({
      id: d.id,
      amount: Number(d.amount),
      taxReduction: Number(d.taxReduction),
      loyalty: d.loyaltyTransactionId,
      reparto: d.reparto,
    })),
    promotions: o.promotions.map(p => p.instanceId),
  }
}
type Fixture = Awaited<ReturnType<typeof newOrder>>
async function state(o: Fixture, db: Prisma.TransactionClient = prisma) {
  const rewards = await db.stampReward.findMany({ where: { id: { in: o.rewardIds } }, orderBy: { id: 'asc' }, take: 10 })
  return {
    order: await snapshot(o.id, db),
    points: (await db.customer.findUniqueOrThrow({ where: { id: customerId } })).loyaltyPoints,
    rewards: rewards.map(r => ({ status: r.status, orderDiscountId: r.orderDiscountId })),
    loyaltyTransactions: await db.loyaltyTransaction.count({ where: { orderId: o.id } }),
    venueOrders: await db.order.count({ where: { venueId } }),
  }
}
async function newReward(data: Partial<Prisma.StampRewardUncheckedCreateInput> = {}) {
  const card = await prisma.stampCard.create({
    data: { customerId, venueId, cycle: ++cycle, stampsRequired: 1, stampsEarned: 1, completedAt: new Date() },
  })
  return prisma.stampReward.create({
    data: { stampCardId: card.id, customerId, venueId, rewardType: 'FIXED_AMOUNT', rewardValue: 30, rewardLabel: 'Premio', ...data },
  })
}
type Kind = 'plain' | 'discount' | 'stampDiscount' | 'promotion' | 'reward'
async function newOrder(kind: Kind = 'plain') {
  const order = await prisma.order.create({
    data: {
      venueId,
      orderNumber: randomUUID(),
      customerId,
      subtotal: 150,
      discountAmount: 0,
      taxAmount: 0,
      total: 150,
      remainingBalance: 150,
      items: {
        create: [
          { productId: productA, productName: 'Plato', quantity: 1, unitPrice: 100, taxAmount: 0, total: 100, seat: 1 },
          { productId: productB, productName: 'Bebida', quantity: 1, unitPrice: 50, taxAmount: 0, total: 50, seat: 2 },
        ],
      },
    },
    include: { items: { orderBy: { total: 'desc' } } },
  })
  const fixture = {
    id: order.id,
    items: order.items.map(i => i.id),
    orderDiscountId: '',
    orderPromotionId: '',
    rewardIds: [] as string[],
  }
  if (kind === 'discount' || kind === 'stampDiscount') {
    // A redemption already on the check: removing it must give the points (or the reward) back in the same tx.
    const loyalty =
      kind === 'discount'
        ? await prisma.loyaltyTransaction.create({ data: { customerId, type: 'REDEEM', points: -1000, orderId: order.id } })
        : null
    if (loyalty) await prisma.customer.update({ where: { id: customerId }, data: { loyaltyPoints: { decrement: 1000 } } })
    fixture.orderDiscountId = (
      await prisma.orderDiscount.create({
        data: {
          orderId: order.id,
          type: 'FIXED_AMOUNT',
          name: 'Recompensa',
          value: 10,
          amount: 10,
          isManual: true,
          loyaltyTransactionId: loyalty?.id ?? null,
        },
      })
    ).id
    if (kind === 'stampDiscount') {
      fixture.rewardIds.push((await newReward({ status: 'REDEEMED', redeemedAt: new Date(), orderDiscountId: fixture.orderDiscountId })).id)
    }
    await prisma.order.update({ where: { id: order.id }, data: { discountAmount: 10, total: 140, remainingBalance: 140 } })
  }
  if (kind === 'promotion') {
    const op = await prisma.orderPromotion.create({
      data: {
        orderId: order.id,
        promotionId,
        instanceId: randomUUID(),
        snapshotJson: { name: 'Combo' },
        grossCents: 15000,
        discountCents: 6000,
        netCents: 9000,
      },
    })
    await prisma.orderItem.createMany({
      data: [
        {
          orderId: order.id,
          orderPromotionId: op.id,
          productId: productA,
          productName: 'Plato',
          quantity: 1,
          unitPrice: 100,
          discountAmount: 40,
          taxAmount: 0,
          total: 60,
        },
        {
          orderId: order.id,
          orderPromotionId: op.id,
          productId: productB,
          productName: 'Bebida',
          quantity: 1,
          unitPrice: 50,
          discountAmount: 20,
          taxAmount: 0,
          total: 30,
        },
      ],
    })
    await prisma.order.update({ where: { id: order.id }, data: { subtotal: 240, total: 240, remainingBalance: 240 } })
    fixture.orderPromotionId = op.id
  }
  if (kind === 'reward') fixture.rewardIds.push((await newReward()).id)
  return fixture
}

const writers = [
  ['applyDiscount', 'plain', (o: Fixture, v = venueId) => applyOrderDiscount(v, o.id, discountId, staffId)],
  ['removeDiscount', 'discount', (o: Fixture, v = venueId) => removeOrderDiscount(v, o.id, o.orderDiscountId, staffId)],
  ['split', 'plain', (o: Fixture, v = venueId) => splitOrderItems(v, o.id, [o.items[1]], staffId)],
  ['splitBySeat', 'plain', (o: Fixture, v = venueId) => splitOrderBySeat(v, o.id, staffId)],
  [
    'applyPromotion',
    'plain',
    (o: Fixture, v = venueId) =>
      applyPromotionToOrder({ venueId: v, orderId: o.id, promotionId, instanceId: randomUUID(), selections, soldAt: new Date() }),
  ],
  [
    'removePromotion',
    'promotion',
    (o: Fixture, v = venueId) => removePromotionFromOrder({ venueId: v, orderId: o.id, orderPromotionId: o.orderPromotionId }),
  ],
  ['redeemPoints', 'plain', (o: Fixture, v = venueId) => redeemPointsToOrder(v, o.id, customerId, 1000, staffId)],
  [
    'redeemStamp',
    'reward',
    (o: Fixture, v = venueId) => redeemStampReward(v, o.id, o.rewardIds[0], { origen: { tipo: 'PANEL' }, staffId }),
  ],
] as const
type Name = (typeof writers)[number][0]
const PAID_MESSAGE: Record<Name, string> = {
  applyDiscount: 'No se puede descontar una orden ya pagada',
  removeDiscount: 'No se puede modificar una orden ya pagada',
  split: 'No se puede separar una cuenta ya pagada',
  splitBySeat: 'No se puede dividir una cuenta ya pagada',
  applyPromotion: 'A una cuenta ya pagada no se le pueden agregar promociones.',
  removePromotion: 'Esta cuenta ya se pagó: retira la promoción con un reembolso, no borrándola.',
  redeemPoints: 'No se puede modificar una orden ya pagada',
  redeemStamp: 'No se puede aplicar un premio a una cuenta ya pagada.',
}
const NOT_FOUND_MESSAGE: Record<Name, string> = {
  applyDiscount: 'Order not found',
  removeDiscount: 'Order not found',
  split: 'Order not found',
  splitBySeat: 'Order not found',
  applyPromotion: 'No encontramos esa cuenta en esta sucursal.',
  removePromotion: 'No encontramos esa promoción en la cuenta.',
  redeemPoints: 'Orden no encontrada',
  redeemStamp: 'Orden no encontrada',
}
type State = Awaited<ReturnType<typeof state>>
/** B2: el reparto de la fila nueva YA estaba escrito (con renglones) cuando falló la escritura de totales. */
const repartida = (i: State) => Object.keys((i.order.discounts.at(-1)?.reparto as any)?.renglones ?? {}).length > 0
/** Which Order-total write fails, and what must already be written in the SAME tx when it does. */
const ROLLBACK: Record<Name, { nth: number; written: (inside: State, before: State) => boolean }> = {
  applyDiscount: { nth: 1, written: (i, b) => i.order.discounts.length === b.order.discounts.length + 1 && repartida(i) },
  removeDiscount: { nth: 1, written: (i, b) => i.points === b.points + 1000 && i.order.discounts.length === 0 },
  // The SECOND total write (the new check's) fails after the new check, the moved line and the source totals exist.
  split: { nth: 2, written: (i, b) => i.venueOrders === b.venueOrders + 1 && i.order.items.length === 1 && i.order.subtotal === 100 },
  splitBySeat: {
    nth: 2,
    written: (i, b) => i.venueOrders === b.venueOrders + 1 && i.order.items.length === 1 && i.order.subtotal === 100,
  },
  applyPromotion: { nth: 1, written: i => i.order.promotions.length === 1 && i.order.items.length === 4 },
  removePromotion: { nth: 1, written: i => i.order.promotions.length === 0 && i.order.items.length === 2 },
  redeemPoints: {
    nth: 1,
    written: (i, b) => i.points === b.points - 1000 && i.order.discounts.length === 1 && i.loyaltyTransactions === 1 && repartida(i),
  },
  redeemStamp: { nth: 1, written: i => i.rewards[0]?.status === 'REDEEMED' && i.order.discounts.length === 1 && repartida(i) },
}

/** Proxies every interactive transaction; `onOrderUpdate` / `onCreate` intercept the named calls on that tx. */
function interceptTransactions(hooks: {
  orderUpdate?: (args: any, tx: Prisma.TransactionClient, next: () => Promise<unknown>) => Promise<unknown>
  create?: { model: string; run: (args: any, tx: Prisma.TransactionClient, next: () => Promise<unknown>) => Promise<unknown> }
}) {
  const original = prisma.$transaction.bind(prisma)
  jest.spyOn(prisma, '$transaction').mockImplementation(((callback: any, options: any) =>
    Array.isArray(callback)
      ? original(callback)
      : original(
          async tx =>
            callback(
              new Proxy(tx, {
                get(target, key) {
                  if (key === 'order' && hooks.orderUpdate) {
                    return new Proxy(target.order, {
                      get(model, method) {
                        return method === 'update'
                          ? (args: any) => hooks.orderUpdate!(args, tx, () => model.update(args))
                          : Reflect.get(model, method)
                      },
                    })
                  }
                  if (hooks.create && key === hooks.create.model) {
                    const delegate = (target as any)[key]
                    return new Proxy(delegate, {
                      get(model, method) {
                        return method === 'create'
                          ? (args: any) => hooks.create!.run(args, tx, () => model.create(args))
                          : Reflect.get(model, method)
                      },
                    })
                  }
                  return Reflect.get(target, key)
                },
              }),
            ),
          options,
        )) as any)
}

beforeAll(async () => {
  await prisma.organization.create({ data: { id: venueId, name: venueId, email: `${venueId}@test.example`, phone: '5500000000' } })
  await prisma.venue.create({ data: { id: venueId, organizationId: venueId, name: venueId, slug: venueId } })
  await prisma.venue.create({ data: { id: otherVenueId, organizationId: venueId, name: otherVenueId, slug: otherVenueId } })
  staffId = (await prisma.staff.create({ data: { email: `${venueId}@staff.test`, firstName: 'Mobile', lastName: 'Writers' } })).id
  await prisma.staffVenue.create({ data: { venueId, staffId, role: 'MANAGER' } })
  const category = await prisma.menuCategory.create({ data: { venueId, name: 'Catalog', slug: 'catalog' } })
  productA = (await prisma.product.create({ data: { venueId, categoryId: category.id, name: 'Plato', sku: 'T4-A', price: 100 } })).id
  productB = (await prisma.product.create({ data: { venueId, categoryId: category.id, name: 'Bebida', sku: 'T4-B', price: 50 } })).id
  discountId = (await prisma.discount.create({ data: { venueId, name: 'Diez', type: 'PERCENTAGE', value: 10, scope: 'ORDER' } })).id
  fixedDiscountId = (
    await prisma.discount.create({ data: { venueId, name: 'Doscientos', type: 'FIXED_AMOUNT', value: 200, scope: 'ORDER' } })
  ).id
  customerId = (await prisma.customer.create({ data: { venueId, firstName: 'Cliente', loyaltyPoints: 1_000_000 } })).id
  await prisma.loyaltyConfig.create({ data: { venueId, active: true, redemptionRate: 0.01, minPointsRedeem: 100 } })
  const combo = (status: 'PUBLISHED' | 'DRAFT') =>
    prisma.promotion.create({
      data: {
        venueId,
        name: `Combo ${status}`,
        type: 'BUNDLE',
        pricingMode: 'FIXED_TOTAL',
        priceCents: 9000,
        status,
        daysOfWeek: [],
        groups: {
          create: [
            { name: 'Plato', displayOrder: 0, options: { create: [{ productId: productA }] } },
            { name: 'Bebida', displayOrder: 1, options: { create: [{ productId: productB }] } },
          ],
        },
      },
      include: { groups: { include: { options: true }, orderBy: { displayOrder: 'asc' } } },
    })
  const published = await combo('PUBLISHED')
  const draft = await combo('DRAFT')
  promotionId = published.id
  draftPromotionId = draft.id
  selections = published.groups.map(g => ({ groupId: g.id, optionId: g.options[0].id }))
  draftSelections = draft.groups.map(g => ({ groupId: g.id, optionId: g.options[0].id }))
  const area = await prisma.fulfillmentArea.create({ data: { venueId, name: 'Cremería' } })
  await prisma.terminal.create({
    data: { venueId, name: 'Cremería', type: 'POS_ANDROID', deviceUid: AREA_DEVICE, partition: 47, fulfillmentAreaId: area.id },
  })
  cashTerminalId = (
    await prisma.terminal.create({ data: { venueId, name: 'Caja', type: 'POS_ANDROID', deviceUid: `cash-${randomUUID()}`, partition: 48 } })
  ).id
  modifierId = (
    await prisma.modifierGroup.create({
      data: { venueId, name: 'Corte', modifiers: { create: [{ name: 'Rebanado fino', price: 5 }] } },
      include: { modifiers: true },
    })
  ).modifiers[0].id
})
afterEach(() => jest.restoreAllMocks())
afterAll(async () => {
  if (!venueId) return
  await prisma.posSyncIntent.deleteMany({ where: { venueId: { in: [venueId, otherVenueId] } } })
  await prisma.payment.deleteMany({ where: { venueId: { in: [venueId, otherVenueId] } } })
  await prisma.order.deleteMany({ where: { venueId: { in: [venueId, otherVenueId] } } })
  await prisma.terminal.deleteMany({ where: { venueId } })
  await prisma.fulfillmentArea.deleteMany({ where: { venueId } })
  await prisma.modifier.deleteMany({ where: { group: { venueId } } })
  await prisma.modifierGroup.deleteMany({ where: { venueId } })
  await prisma.stampReward.deleteMany({ where: { venueId } })
  await prisma.stampCard.deleteMany({ where: { venueId } })
  await prisma.loyaltyTransaction.deleteMany({ where: { customerId } })
  await prisma.customer.deleteMany({ where: { venueId } })
  await prisma.loyaltyConfig.deleteMany({ where: { venueId } })
  await prisma.promotion.deleteMany({ where: { venueId } })
  await prisma.discount.deleteMany({ where: { venueId } })
  await prisma.product.deleteMany({ where: { venueId } })
  await prisma.menuCategory.deleteMany({ where: { venueId } })
  await prisma.staffVenue.deleteMany({ where: { venueId } })
  await prisma.staff.deleteMany({ where: { id: staffId } })
  await prisma.venue.deleteMany({ where: { id: { in: [venueId, otherVenueId] } } })
  await prisma.idempotencyRequest.deleteMany({ where: { organizationId: venueId } })
  await prisma.organization.deleteMany({ where: { id: venueId } })
})

describe('locked mobile writers against real fiscal admission', () => {
  it.each(writers)('%s waits for the fiscal Order lock, then rereads PAID without a version bump', async (name, kind, run) => {
    const o = await newOrder(kind)
    const before = await state(o)
    const topologyWriter = name === 'split' || name === 'splitBySeat'
    const audit = topologyWriter ? jest.spyOn(activityLog, 'logAction') : undefined
    const publication = topologyWriter ? jest.spyOn(socketManager, 'getBroadcastingService') : undefined
    const auditCallsBefore = audit?.mock.calls.length
    const publicationCallsBefore = publication?.mock.calls.length
    const fiscal = holdFiscal(o.id, tx =>
      tx.order.update({ where: { id: o.id }, data: { paymentStatus: 'PAID', paidAmount: before.order.total } }),
    )
    let writer: ReturnType<typeof resultOf> | undefined
    try {
      await fiscal.entered
      writer = resultOf(run(o))
      await waitingOn()
      // While fiscal admission holds the Order, nothing of the writer is visible.
      expect(await state(o)).toEqual(before)
    } finally {
      fiscal.release()
      await Promise.allSettled([fiscal.done, ...(writer ? [writer] : [])])
    }
    await fiscal.done
    const paidState = { ...before, order: { ...before.order, paymentStatus: 'PAID' as const, paid: before.order.total } }
    if (topologyWriter) {
      expect((await writer!).error).toBeInstanceOf(OrderTableTopologyChanged)
      expect((await writer!).error.constructor).toBe(OrderTableTopologyChanged)
      expect((await writer!).error.message).toBe('ORDER_TABLE_TOPOLOGY_CHANGED')
    } else {
      expect((await writer!).error?.message).toBe(PAID_MESSAGE[name])
    }
    expect(await state(o)).toEqual(paidState)
    if (topologyWriter) {
      expect(audit!.mock.calls).toHaveLength(auditCallsBefore!)
      expect(publication!.mock.calls).toHaveLength(publicationCallsBefore!)
      const stable = await resultOf(run(o))
      expect(stable.error).toBeInstanceOf(BadRequestError)
      expect(stable.error).toMatchObject({ statusCode: 400, message: PAID_MESSAGE[name] })
      expect(await state(o)).toEqual(paidState)
      expect(audit!.mock.calls).toHaveLength(auditCallsBefore!)
      expect(publication!.mock.calls).toHaveLength(publicationCallsBefore!)
    }
  })

  it.each(writers)('%s holds the Order until fiscal admission can read the complete operation', async (name, kind, run) => {
    const o = await newOrder(kind)
    const entered = barrier(),
      finish = barrier()
    let writerPid: number | undefined
    const acquired = (pid: number) => {
      writerPid = pid
      entered.release()
    }
    if (name === 'split' || name === 'splitBySeat') {
      pauseAfterScopeOrderLock(o.id, acquired, finish.promise)
    } else {
      const lock = orderLock.lockExistingOrderForPayment
      jest.spyOn(orderLock, 'lockExistingOrderForPayment').mockImplementationOnce(async (...args) => {
        const value = await lock(...args)
        expect(value).toBe(true)
        expect(args[1]).toEqual({ venueId, orderId: o.id })
        const [{ pid }] = await args[0].$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
        acquired(pid)
        await finish.promise
        return value
      })
    }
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
      expect(writerPid).toEqual(expect.any(Number))
      await waitingOnBackend(writerPid!)
    } finally {
      finish.release()
      await Promise.allSettled([writer, ...(fiscal ? [fiscal] : [])])
    }
    expect((await writer).error).toBeUndefined()
    expect(await fiscal!).toEqual(await snapshot(o.id))
  })

  it.each(writers)('%s rolls back every write when a later Order-total write fails', async (name, kind, run) => {
    const o = await newOrder(kind)
    const before = await state(o)
    const { nth, written } = ROLLBACK[name]
    let totals = 0,
      observed = false
    interceptTransactions({
      orderUpdate: async (args, tx, next) => {
        if (args?.data?.total === undefined || ++totals < nth) return next()
        observed = written(await state(o, tx), before)
        throw new Error('injected failure after successful writes')
      },
    })
    await expect(run(o)).rejects.toThrow('injected failure after successful writes')
    expect(observed).toBe(true)
    expect(await state(o)).toEqual(before)
  })

  it.each(writers)('%s from another venue gets a 404 and writes nothing', async (name, kind, run) => {
    const o = await newOrder(kind)
    const before = await state(o)
    await expect(run(o, otherVenueId)).rejects.toMatchObject({ statusCode: 404, message: NOT_FOUND_MESSAGE[name] })
    expect(await state(o)).toEqual(before)
  })
})

describe('split writers take the Venue before the source Order (deleteVenue order: Venue, then its Orders)', () => {
  it.each([
    ['split', (o: Fixture) => splitOrderItems(venueId, o.id, [o.items[1]], staffId)],
    ['splitBySeat', (o: Fixture) => splitOrderBySeat(venueId, o.id, staffId)],
  ] as const)('%s waits for a deletion holding the Venue without holding the source Order, then finishes', async (_name, run) => {
    const o = await newOrder()
    const entered = barrier(),
      finish = barrier()
    const lock = jest.spyOn(orderLock, 'lockExistingOrderForPayment')
    const deleting = prisma.$transaction(
      async tx => {
        // Same ordering as deleteVenue / liveDemoCleanup: Venue FOR UPDATE, then its Orders.
        await tx.$queryRaw`SELECT id FROM "Venue" WHERE id = ${venueId} FOR UPDATE`
        entered.release()
        await finish.promise
        await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${o.id} FOR UPDATE NOWAIT`
      },
      { timeout: 15_000 },
    )
    let writer: ReturnType<typeof resultOf> | undefined
    try {
      await entered.promise
      writer = resultOf(run(o))
      let waiting = false
      for (let attempt = 0; attempt < 150 && !waiting; attempt++) {
        const [{ count }] = await prisma.$queryRaw<Array<{ count: number }>>`
          SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database()
          AND wait_event_type = 'Lock' AND (query ILIKE '%"Venue"%' OR query ILIKE '%"Order"%')`
        waiting = count > 0
        if (!waiting) await pause(20)
      }
      expect(waiting).toBe(true)
      // It waits on the Venue and has not taken the source Order: another connection can still lock it without waiting.
      expect(lock.mock.calls.length).toBe(0)
      await prisma.$transaction(tx => tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${o.id} FOR UPDATE NOWAIT`)
    } finally {
      finish.release()
      const deletion = await resultOf(deleting)
      await writer
      expect(deletion.error).toBeUndefined()
    }
    expect((await writer!).error).toBeUndefined()
    expect((await snapshot(o.id)).items).toHaveLength(1)
  })
})

// D1 (hz:f34960c5:D1): el descuento de cuenta del POS (y su replay sin red) regala con un COMP del catálogo sólo con `orders:comp`.
// D13-B (hz:a3cf9914:D13, founder 5-dic «b», como Square): sin tope es «Cortesía en la cuenta»: regala los platillos que hay, sin fila
// de descuento, gasta un uso y la ronda posterior se cobra; con tope descuenta lo que queda hasta el tope.
describe('D1 + D13-B — la cortesía del catálogo en Mesas', () => {
  let compId: string, topadaId: string
  beforeAll(async () => {
    compId = (await prisma.discount.create({ data: { venueId, name: 'Cortesía', type: 'COMP', value: 100, scope: 'ORDER' } })).id
    topadaId = (
      await prisma.discount.create({
        data: { venueId, name: 'Cortesía hasta $40', type: 'COMP', value: 100, scope: 'ORDER', maxDiscountAmount: 40 },
      })
    ).id
  })
  beforeEach(() => {
    jest.spyOn(featureAccess, 'hasFeatureAccess').mockResolvedValue({ hasAccess: true } as any)
    jest.spyOn(basePlan, 'venueHasFeatureAccess').mockResolvedValue(true)
    jest.spyOn(tableOwnership, 'isTableOwnershipEnforced').mockResolvedValue(false)
  })
  afterAll(async () => {
    await prisma.orderDiscount.deleteMany({ where: { discountId: { in: [compId, topadaId] } } })
    await prisma.discount.deleteMany({ where: { id: { in: [compId, topadaId] } } })
  })
  const usos = async (id = compId) => (await prisma.discount.findUniqueOrThrow({ where: { id } })).currentUses
  const renglones = (orderId: string) =>
    prisma.orderItem.findMany({ where: { orderId }, select: { isCortesia: true, cortesiaReason: true, total: true }, take: 10 })

  it('sin permiso responde 403 y no escribe', async () => {
    const o = await newOrder()
    const antes = await usos()
    await expect(applyOrderDiscount(venueId, o.id, compId, staffId)).rejects.toMatchObject({
      statusCode: 403,
      message: 'No tienes permiso para dar cortesías',
    })
    expect((await snapshot(o.id)).discounts).toHaveLength(0)
    expect((await renglones(o.id)).every(r => !r.isCortesia)).toBe(true)
    expect(await usos()).toBe(antes)
  })

  it('🔴 sin tope: $150 → los platillos en $0 «Cortesía» sin fila de descuento, UN uso; la ronda de $70 que llega después se cobra', async () => {
    const o = await newOrder()
    const antes = await usos()
    const r = await applyOrderDiscount(venueId, o.id, compId, staffId, true)
    expect(r).toMatchObject({ orderDiscountId: null, name: 'Cortesía', amount: 150, total: 0 })
    expect(await renglones(o.id)).toEqual([
      { isCortesia: true, cortesiaReason: 'Cortesía', total: new Prisma.Decimal(0) },
      { isCortesia: true, cortesiaReason: 'Cortesía', total: new Prisma.Decimal(0) },
    ])
    expect(await snapshot(o.id)).toMatchObject({ discounts: [], total: 0, remaining: 0 })
    expect(await usos()).toBe(antes + 1)

    await prisma.orderItem.create({
      data: { orderId: o.id, productId: productA, productName: 'Ronda', quantity: 1, unitPrice: 70, taxAmount: 0, total: 70 },
    })
    await prisma.$transaction(tx => recalculateOrderTotals(o.id, 0, 0, tx))
    expect(await snapshot(o.id)).toMatchObject({ discounts: [], total: 70, remaining: 70 })
  })

  it('🔴 sin platillos por regalar ⇒ 400 y el uso NO se gasta (la misma transacción lo revierte)', async () => {
    const o = await newOrder()
    await applyOrderDiscount(venueId, o.id, compId, staffId, true)
    const antes = await usos()
    await expect(applyOrderDiscount(venueId, o.id, compId, staffId, true)).rejects.toMatchObject({
      statusCode: 400,
      message: 'La cuenta no tiene productos por dar de cortesía',
    })
    expect(await usos()).toBe(antes)
  })

  it('🔴 con un abono (PARTIAL) ⇒ 400, ni uso ni regalo', async () => {
    const o = await newOrder()
    await prisma.order.update({ where: { id: o.id }, data: { paymentStatus: 'PARTIAL', paidAmount: 20, remainingBalance: 130 } })
    const antes = await usos()
    await expect(applyOrderDiscount(venueId, o.id, compId, staffId, true)).rejects.toMatchObject({ statusCode: 400 })
    expect((await renglones(o.id)).every(r => !r.isCortesia)).toBe(true)
    expect(await usos()).toBe(antes)
  })

  it('🔴 con tope de $40 sobre $150 ⇒ fila de $40 (no el «valor» 100), un uso; sin nada por descontar ⇒ 400 sin uso', async () => {
    const o = await newOrder()
    const antes = await usos(topadaId)
    await applyOrderDiscount(venueId, o.id, topadaId, staffId, true)
    expect(await snapshot(o.id)).toMatchObject({ discount: 40, total: 110 })
    expect((await snapshot(o.id)).discounts.map(d => d.amount)).toEqual([40])
    expect(await usos(topadaId)).toBe(antes + 1)

    const llena = await newOrder()
    await applyOrderDiscount(venueId, llena.id, compId, staffId, true)
    const antesLlena = await usos(topadaId)
    await expect(applyOrderDiscount(venueId, llena.id, topadaId, staffId, true)).rejects.toMatchObject({
      statusCode: 400,
      message: 'La cuenta ya no tiene nada por descontar',
    })
    expect(await usos(topadaId)).toBe(antesLlena)
  })

  const replay = (orderId: string, id = randomUUID(), discount = compId, baseItemIds?: string[]) =>
    processIntents({
      venueId,
      staffId,
      deviceId: 'd13b-device',
      authorizeIntent: () => true,
      intents: [{ id, type: 'APPLY_DISCOUNT', payload: { orderId, discountId: discount, ...(baseItemIds ? { baseItemIds } : {}) } }],
    })
  const ronda = async (orderId: string) => {
    await prisma.orderItem.create({
      data: { orderId, productId: productA, productName: 'Ronda', quantity: 1, unitPrice: 70, taxAmount: 0, total: 70 },
    })
    await prisma.$transaction(tx => recalculateOrderTotals(orderId, 0, 0, tx))
  }
  const constancias = (orderId: string, discount = compId) =>
    prisma.idempotencyRequest.count({
      where: { actorStaffId: 'pos-mesas', endpoint: `POST /mobile/discounts/${discount}/cortesia-de-mesa`, idempotencyKey: orderId },
    })

  // 🔴 Codex de publicación r8 #1: antes, el segundo intento quedaba REJECTED «La cuenta no tiene artículos por dar de cortesía» y
  // trababa «Pagar». Ahora la constancia de la cortesía lo da por hecho: ACKED, sin otro uso.
  it('🔴 la cola APPLY_DISCOUNT hace lo mismo y deja su constancia; el reenvío sale ACKED («ya está», nunca RETRY) sin otro uso', async () => {
    const o = await newOrder()
    const antes = await usos()
    const [primero] = await replay(o.id)
    expect(primero).toMatchObject({ status: 'ACKED' })
    expect((await renglones(o.id)).every(r => r.isCortesia)).toBe(true)
    expect(await constancias(o.id)).toBe(1)
    const [segundo] = await replay(o.id)
    expect(segundo).toMatchObject({ status: 'ACKED' })
    expect(await usos()).toBe(antes + 1)
  })

  it('🔴 Codex de publicación r8 #1: el POST entró, se perdió la respuesta y otra caja agregó una ronda; el reenvío de la cola NO la regala ni gasta otro uso', async () => {
    const o = await newOrder()
    const antes = await usos()
    await applyOrderDiscount(venueId, o.id, compId, staffId, true)
    expect(await constancias(o.id)).toBe(1)
    await ronda(o.id)
    const [reenvio] = await replay(o.id)
    expect(reenvio).toMatchObject({ status: 'ACKED' })
    expect(await renglones(o.id)).toEqual(
      expect.arrayContaining([{ isCortesia: false, cortesiaReason: null, total: new Prisma.Decimal(70) }]),
    )
    expect(await snapshot(o.id)).toMatchObject({ total: 70, remaining: 70 })
    expect(await usos()).toBe(antes + 1)
  })

  // hz:a3cf9914:D15: la caja da la cortesía sin red y manda los renglones que VEÍA; otra caja, con red, agregó una ronda antes de que suba.
  it('🔴 D15: con la lista de lo que veía la caja, la ronda de otra caja se cobra; el reenvío de ese toque es «ya está», un solo uso', async () => {
    const o = await newOrder()
    // Lo enviado sin red viaja con su `externalId` (la caja todavía no conoce el id del SERVIDOR).
    const sinRed = `sync:${randomUUID()}:0`
    await prisma.orderItem.update({ where: { id: o.items[1] }, data: { externalId: sinRed } })
    await ronda(o.id)
    const antes = await usos()
    const toque = randomUUID()
    expect((await replay(o.id, toque, compId, [o.items[0], sinRed]))[0]).toMatchObject({ status: 'ACKED' })
    expect(await renglones(o.id)).toEqual(
      expect.arrayContaining([
        { isCortesia: true, cortesiaReason: 'Cortesía', total: new Prisma.Decimal(0) },
        { isCortesia: false, cortesiaReason: null, total: new Prisma.Decimal(70) },
      ]),
    )
    expect(await snapshot(o.id)).toMatchObject({ discounts: [], total: 70, remaining: 70 })
    expect((await replay(o.id, toque, compId, [o.items[0], sinRed]))[0]).toMatchObject({ status: 'ACKED' })
    expect((await replay(o.id, randomUUID(), compId, [o.items[0], sinRed]))[0]).toMatchObject({ status: 'ACKED' })
    expect(await snapshot(o.id)).toMatchObject({ total: 70 })
    expect(await usos()).toBe(antes + 1)
  })

  it('🔴 D15: otra caja quitó todo lo que veía ésta (o no veía nada) ⇒ REJECTED visible: ni regalo, ni uso, ni constancia', async () => {
    const o = await newOrder()
    await ronda(o.id)
    await prisma.orderItem.deleteMany({ where: { id: { in: o.items } } })
    await prisma.$transaction(tx => recalculateOrderTotals(o.id, 0, 0, tx))
    const antes = await usos()
    for (const lista of [o.items, []]) {
      expect((await replay(o.id, randomUUID(), compId, lista))[0]).toMatchObject({
        status: 'REJECTED',
        message: 'Los productos de la cortesía ya no están en la cuenta',
      })
    }
    expect(await snapshot(o.id)).toMatchObject({ discounts: [], total: 70 })
    expect(await usos()).toBe(antes)
    expect(await constancias(o.id)).toBe(0)
  })

  it('🔴 D15: con tope de $40, lo que veía la caja ($30) es lo más que descuenta y no se pasa a la ronda nueva si anulan lo visto', async () => {
    const o = await newOrder()
    await prisma.orderItem.update({ where: { id: o.items[1] }, data: { unitPrice: 30, total: 30 } })
    await prisma.orderItem.delete({ where: { id: o.items[0] } })
    await ronda(o.id)
    expect((await replay(o.id, randomUUID(), topadaId, [o.items[1]]))[0]).toMatchObject({ status: 'ACKED' })
    expect(await snapshot(o.id)).toMatchObject({ discount: 30, total: 70 })
    await prisma.orderItem.delete({ where: { id: o.items[1] } })
    await prisma.$transaction(tx => recalculateOrderTotals(o.id, 0, 0, tx))
    expect(await snapshot(o.id)).toMatchObject({ total: 70 })
  })

  // Codex r3 #1: la fila guardaba lo que la caja VEÍA y no lo que la mesa DIO: al quitar otro descuento la cortesía crecía y dejaba sin
  // lugar a un fijo puesto después (la cabecera decía más descuento que la cuenta).
  it('🔴 D15: con otro descuento ya puesto, la cortesía con tope vale lo que dio; si lo quitan, no crece', async () => {
    const o = await newOrder()
    const todo = Number((await snapshot(o.id)).total)
    await prisma.discount.update({ where: { id: topadaId }, data: { maxDiscountAmount: todo } })
    try {
      const mitad = await applyOrderDiscount(venueId, o.id, { type: 'PERCENTAGE', value: 50, name: '', llave: randomUUID() }, staffId, true)
      expect((await replay(o.id, randomUUID(), topadaId, o.items))[0]).toMatchObject({ status: 'ACKED' })
      expect(await snapshot(o.id)).toMatchObject({ total: 0 })
      await removeOrderDiscount(venueId, o.id, mitad.orderDiscountId!, staffId)
      expect(await snapshot(o.id)).toMatchObject({ discount: todo / 2, total: todo / 2 })
    } finally {
      await prisma.discount.update({ where: { id: topadaId }, data: { maxDiscountAmount: 40 } })
    }
  })

  /**
   * 🔴 hz:a3cf9914:D23 · un registro por toque (founder, 21-dic: que los huecos que queden sean extremadamente raros), como el cargo por
   * servicio (hz:6d7988af:D4). La app que manda `baseItemIds` mandó en su POST `httpOperation.id` = el id del intent: el MISMO toque
   * recibe lo que ya quedó guardado; OTRO toque se decide por lo que falta regalar de lo que veía esa caja.
   */
  describe('hz:a3cf9914:D23 · una cortesía por toque', () => {
    const aparato = randomUUID()
    beforeEach(() => {
      jest.spyOn(guardiaDeCortesia, 'tieneCortesiaAutorizada').mockReturnValue(true)
    })
    /** El POST de la tablet, por el controlador real; la respuesta «se pierde» (nadie la usa). */
    const post = async (orderId: string, discount: string, id = randomUUID(), outcome: 'APPLIED' | 'REJECTED' = 'APPLIED') => {
      let status = 200
      let body: any
      const res: any = { status: (c: number) => ((status = c), res), json: (b: unknown) => ((body = b), res) }
      const req: any = {
        params: { venueId, orderId },
        authContext: { userId: staffId },
        body: { discountId: discount, httpOperation: { version: 1, id, deviceId: aparato } },
      }
      let error: unknown
      await descuentoPorLaRuta(req, res, ((e: unknown) => (error = e)) as any)
      expect(error).toBeUndefined()
      expect({ outcome: body?.httpOperation?.outcome, status }).toEqual({ outcome, status: outcome === 'APPLIED' ? 200 : 400 })
      return id
    }
    const cola = (orderId: string, id: string, discount: string, baseItemIds: string[], extra: { staffId?: string; de?: string } = {}) =>
      processIntents({
        venueId,
        staffId: extra.staffId ?? staffId,
        deviceId: aparato,
        authorizeIntent: () => true,
        intents: [
          {
            id,
            type: 'APPLY_DISCOUNT',
            ...(extra.de ? { staffId: extra.de } : {}),
            payload: { orderId, discountId: discount, baseItemIds },
          },
        ],
      }).then(acks => acks[0])
    const todos = async (orderId: string) => (await prisma.orderItem.findMany({ where: { orderId }, select: { id: true } })).map(i => i.id)
    const fila = (orderId: string, discount: string) =>
      prisma.orderDiscount.findFirstOrThrow({ where: { orderId, discountId: discount }, select: { id: true } })
    const recibos = (id: string) => prisma.posSyncIntent.count({ where: { venueId, idempotencyKey: `http:v1:${id}` } })

    it.each([
      ['10 %', () => discountId],
      ['cortesía con tope', () => topadaId],
    ])(
      '🔴 %s: el POST entró, el GERENTE lo quitó y llega el reenvío de ESE toque ⇒ ACKED y no revive; otro toque sí lo pone',
      async (_, cual) => {
        const o = await newOrder()
        const toque = await post(o.id, cual())
        await removeOrderDiscount(venueId, o.id, (await fila(o.id, cual())).id, staffId)
        const antes = await snapshot(o.id)
        const usosAntes = await usos(cual())

        expect(await cola(o.id, toque, cual(), o.items)).toMatchObject({ status: 'ACKED', result: { orderId: o.id } })
        expect(await snapshot(o.id)).toEqual(antes)
        expect(await usos(cual())).toBe(usosAntes)
        expect(await recibos(toque)).toBe(1)

        expect(await cola(o.id, randomUUID(), cual(), o.items)).toMatchObject({ status: 'ACKED' })
        expect((await snapshot(o.id)).discounts).toHaveLength(1)
        expect(await usos(cual())).toBe(usosAntes + 1)
      },
    )

    it('🔴 la cola la dio primero, la quitaron y llega tarde el POST de ese toque ⇒ no revive', async () => {
      const o = await newOrder()
      const toque = randomUUID()
      expect(await cola(o.id, toque, topadaId, o.items)).toMatchObject({ status: 'ACKED' })
      await removeOrderDiscount(venueId, o.id, (await fila(o.id, topadaId)).id, staffId)
      await post(o.id, topadaId, toque)
      expect(await snapshot(o.id)).toMatchObject({ discounts: [], total: 150 })
    })

    // hz:nube0000:na12cf2a: la ruta de la TPV guarda el MISMO recibo por toque. Sin él, mandar la lista dejaba «por revisar» una cortesía que
    // sí había entrado (la ronda de otra caja le quita parte a la fila de la TPV) y revivía la que el GERENTE ya había quitado.
    describe('hz:nube0000:na12cf2a · el toque de la TPV', () => {
      // Sin clienta: la del fixture trae un descuento suyo que no se acumula, y el motor de la TPV no deja encimarle otro.
      const mesa = async () => {
        const o = await newOrder()
        await prisma.order.update({ where: { id: o.id }, data: { customerId: null } })
        return o
      }
      const postTpv = async (orderId: string, discount: string, id = randomUUID()) => {
        let status = 200
        let body: any
        const res: any = { status: (c: number) => ((status = c), res), json: (b: unknown) => ((body = b), res) }
        const req: any = {
          params: { venueId, orderId },
          authContext: { userId: staffId },
          body: { discountId: discount, httpOperation: { version: 1, id, deviceId: aparato } },
        }
        let error: unknown
        await descuentoEnLaTpv(req, res, ((e: unknown) => (error = e)) as any)
        return { id, status, body, error }
      }

      it.each([
        ['10 %', () => discountId],
        ['cortesía sin tope', () => compId],
        ['cortesía con tope', () => topadaId],
      ])('🔴 %s: el POST entró y otra caja agregó una ronda ⇒ el reenvío es ACKED, sin tocar la cuenta ni otro uso', async (_, cual) => {
        const o = await mesa()
        const antes = await usos(cual())
        const { id, status, body, error } = await postTpv(o.id, cual())
        const { total, discount } = await snapshot(o.id)
        expect(status).toBe(200)
        expect(error).toBeUndefined()
        // La TPV publicada lee estos dos campos.
        expect(body).toMatchObject({ success: true, data: { amount: Number(discount), newOrderTotal: Number(total) } })
        await ronda(o.id)
        const quedo = await snapshot(o.id)
        expect(await cola(o.id, id, cual(), o.items)).toMatchObject({ status: 'ACKED' })
        expect(await snapshot(o.id)).toEqual(quedo)
        expect(await usos(cual())).toBe(antes + 1)
        expect(await recibos(id)).toBe(1)
      })

      it('🔴 el GERENTE la quitó antes del reenvío de ESE toque ⇒ ACKED y no revive', async () => {
        const o = await mesa()
        const { id } = await postTpv(o.id, compId)
        await removeOrderDiscount(venueId, o.id, (await fila(o.id, compId)).id, staffId)
        expect(await cola(o.id, id, compId, o.items)).toMatchObject({ status: 'ACKED' })
        expect(await snapshot(o.id)).toMatchObject({ discounts: [], total: 150 })
      })

      it('🔴 el mismo POST dos veces (la red lo repitió) ⇒ contesta lo mismo, una fila, un uso y una bitácora', async () => {
        const o = await mesa()
        const antes = await usos()
        const audit = jest.spyOn(activityLog, 'logAction')
        const desde = audit.mock.calls.length
        const primero = await postTpv(o.id, compId)
        expect(await postTpv(o.id, compId, primero.id)).toEqual(primero)
        expect((await snapshot(o.id)).discounts).toHaveLength(1)
        expect(await usos()).toBe(antes + 1)
        expect(audit.mock.calls.slice(desde).filter(([a]) => (a as any)?.action === 'DISCOUNT_APPLIED')).toHaveLength(1)
      })

      it('un descuento que el DUEÑO borró ⇒ 404 como sin llave, sin apartar nada (con 503 la terminal lo guardaría)', async () => {
        const o = await mesa()
        const { id, error } = await postTpv(o.id, 'cborrado00000000000000000')
        expect(error).toMatchObject({ statusCode: 404, message: 'Este descuento ya no está disponible' })
        expect(await recibos(id)).toBe(0)
      })

      it('el «no» sale con el texto de siempre y sin escribir; su reenvío dice lo mismo', async () => {
        const o = await mesa()
        await postTpv(o.id, compId)
        const quedo = await snapshot(o.id)
        const { id, status, body } = await postTpv(o.id, compId)
        const message = 'Este descuento no aplica a esta cuenta'
        expect({ status, body }).toMatchObject({ status: 400, body: { success: false, message } })
        expect(await cola(o.id, id, compId, o.items)).toMatchObject({ status: 'REJECTED', message })
        expect(await snapshot(o.id)).toEqual(quedo)
      })
    })

    it('🔴 el POST y el reenvío del MISMO toque llegan a la vez ⇒ una cortesía, un uso, un recibo y una bitácora', async () => {
      const o = await newOrder()
      const toque = randomUUID()
      const antes = await usos()
      const audit = jest.spyOn(activityLog, 'logAction')
      const desde = audit.mock.calls.length
      const [, ack] = await Promise.all([post(o.id, compId, toque), cola(o.id, toque, compId, o.items)])
      expect(ack).toMatchObject({ status: 'ACKED' })
      expect(await snapshot(o.id)).toMatchObject({ total: 0 })
      expect(await usos()).toBe(antes + 1)
      expect(await recibos(toque)).toBe(1)
      expect(audit.mock.calls.slice(desde).filter(([a]) => (a as any)?.action === 'ORDER_COMPED')).toHaveLength(1)
    })

    it('🔴 mismo toque: lo que llegó o volvió a la cuenta después del POST se cobra, aunque venga en la lista', async () => {
      const o = await newOrder()
      const antes = await usos()
      const toque = await post(o.id, compId)
      await ronda(o.id)
      expect(await cola(o.id, toque, compId, await todos(o.id))).toMatchObject({ status: 'ACKED' })
      expect(await snapshot(o.id)).toMatchObject({ total: 70 })
      expect(await usos()).toBe(antes + 1)
    })

    it('🔴 OTRO toque sin tope, que veía además la ronda ⇒ la regala también (como un segundo toque en línea)', async () => {
      const o = await newOrder()
      const antes = await usos()
      expect(await cola(o.id, randomUUID(), compId, o.items)).toMatchObject({ status: 'ACKED' })
      await ronda(o.id)
      const deLaOtraCaja = await todos(o.id)
      await ronda(o.id) // ésta no la vio nadie
      expect(await cola(o.id, randomUUID(), compId, deLaOtraCaja)).toMatchObject({ status: 'ACKED' })
      expect(await snapshot(o.id)).toMatchObject({ discounts: [], total: 70 })
      expect(await usos()).toBe(antes + 2)
    })

    it.each([
      ['sin tope', () => compId],
      ['con tope ya gastado', () => topadaId],
    ])(
      '🔴 OTRO toque %s que veía lo mismo (dos cajas, o el mesero tocó dos veces) ⇒ «ya está», sin aviso ni otro uso; también con un abono',
      async (_, cual) => {
        const o = await newOrder()
        const antes = await usos(cual())
        expect(await cola(o.id, randomUUID(), cual(), o.items)).toMatchObject({ status: 'ACKED' })
        const quedo = await snapshot(o.id)
        expect(await cola(o.id, randomUUID(), cual(), o.items)).toMatchObject({ status: 'ACKED' })
        await prisma.order.update({ where: { id: o.id }, data: { paymentStatus: 'PARTIAL', paidAmount: 20 } })
        expect(await cola(o.id, randomUUID(), cual(), o.items)).toMatchObject({ status: 'ACKED' })
        expect(await snapshot(o.id)).toMatchObject({ discounts: quedo.discounts, total: quedo.total })
        expect(await usos(cual())).toBe(antes + 1)
      },
    )

    it('🔴 la otra caja la dio sin ver un producto de $0 (agua de la casa) que ésta sí veía ⇒ «ya está»: no gasta otro uso por $0', async () => {
      const o = await newOrder()
      const antes = await usos()
      expect(await cola(o.id, randomUUID(), compId, o.items)).toMatchObject({ status: 'ACKED' })
      const agua = await prisma.orderItem.create({
        data: { orderId: o.id, productId: productB, productName: 'Agua de la casa', quantity: 1, unitPrice: 0, taxAmount: 0, total: 0 },
      })
      expect(await cola(o.id, randomUUID(), compId, [...o.items, agua.id])).toMatchObject({ status: 'ACKED' })
      expect(await snapshot(o.id)).toMatchObject({ discounts: [], total: 0 })
      expect(await usos()).toBe(antes + 1)
    })

    it('🔴 OTRO toque con tope que todavía alcanzaba para la ronda ⇒ REJECTED visible: nadie cree que quedó', async () => {
      const o = await newOrder()
      await prisma.discount.update({ where: { id: topadaId }, data: { maxDiscountAmount: 200 } })
      try {
        expect(await cola(o.id, randomUUID(), topadaId, o.items)).toMatchObject({ status: 'ACKED' })
        await ronda(o.id)
        const antes = await snapshot(o.id)
        const usosAntes = await usos(topadaId)
        expect(await cola(o.id, randomUUID(), topadaId, await todos(o.id))).toMatchObject({
          status: 'REJECTED',
          message: CORTESIA_NO_CUBRE_LO_VISTO,
        })
        expect(await snapshot(o.id)).toEqual(antes)
        expect(await usos(topadaId)).toBe(usosAntes)
      } finally {
        await prisma.discount.update({ where: { id: topadaId }, data: { maxDiscountAmount: 40 } })
      }
    })

    it('🔴 OTRO toque sin tope con un abono y la ronda sin regalar ⇒ REJECTED visible, no un «ya está» falso', async () => {
      const o = await newOrder()
      expect(await cola(o.id, randomUUID(), compId, [o.items[0]])).toMatchObject({ status: 'ACKED' })
      await prisma.order.update({ where: { id: o.id }, data: { paymentStatus: 'PARTIAL', paidAmount: 20 } })
      const antes = await snapshot(o.id)
      expect(await cola(o.id, randomUUID(), compId, o.items)).toMatchObject({ status: 'REJECTED' })
      expect(await snapshot(o.id)).toEqual(antes)
    })

    it('🔴 una rebaja vieja de esa cortesía (servidor anterior o TPV) no la da por hecha: REJECTED visible, sin escribir', async () => {
      const o = await newOrder()
      await prisma.orderDiscount.create({
        data: { orderId: o.id, discountId: compId, type: 'COMP', name: 'Cortesía', value: 100, amount: 10 },
      })
      await prisma.$transaction(tx => recalculateOrderTotals(o.id, 0, 0, tx))
      const antes = await snapshot(o.id)
      expect(await cola(o.id, randomUUID(), compId, o.items)).toMatchObject({ status: 'REJECTED', message: CORTESIA_NO_CUBRE_LO_VISTO })
      expect(await snapshot(o.id)).toEqual(antes)
    })

    // Codex r6 #2 y #3: un «no» que contestó el POST se dice tal cual, como si esa respuesta llegara tarde (en línea el mesero lo habría
    // leído). Volver a juzgarlo después, con lecturas sueltas, acababa en «ya está» de algo que se debía o en avisos sin sentido.
    it.each([
      ['el 10 % ya estaba', () => discountId, () => discountId, 'Ese descuento ya está aplicado a la cuenta'],
      ['todo ya era cortesía', () => compId, () => compId, 'La cuenta no tiene productos por dar de cortesía'],
      ['no había nada que rebajar', () => compId, () => discountId, 'La cuenta ya no tiene nada por descontar'],
    ])(
      '🔴 el POST contestó que no (%s) y se perdió la respuesta ⇒ el reenvío dice lo mismo, sin escribir',
      async (_, antesPuso, cual, message) => {
        const o = await newOrder()
        await post(o.id, antesPuso())
        const antes = await snapshot(o.id)
        const usosAntes = await usos(cual())
        const toque = await post(o.id, cual(), randomUUID(), 'REJECTED')
        expect(await cola(o.id, toque, cual(), o.items)).toMatchObject({ status: 'REJECTED', message })
        expect(await snapshot(o.id)).toEqual(antes)
        expect(await usos(cual())).toBe(usosAntes)
      },
    )

    it('🔴 Codex r6 #2: el POST contestó «compra mínima» y se perdió; otra caja regaló todo antes del reenvío ⇒ se dice igual, no «ya está»', async () => {
      await prisma.discount.update({ where: { id: topadaId }, data: { minPurchaseAmount: 500 } })
      try {
        const o = await newOrder()
        const toque = await post(o.id, topadaId, randomUUID(), 'REJECTED')
        await applyOrderDiscount(venueId, o.id, compId, staffId, true)
        const antes = await snapshot(o.id)
        expect(await cola(o.id, toque, topadaId, o.items)).toMatchObject({ status: 'REJECTED', errorCode: 'DESCUENTO_COMPRA_MINIMA' })
        expect(await snapshot(o.id)).toEqual(antes)
      } finally {
        await prisma.discount.update({ where: { id: topadaId }, data: { minPurchaseAmount: null } })
      }
    })

    it('Codex r6 #2: otra caja está cambiando la cuenta justo cuando llega la cola ⇒ espera y decide una sola vez, con lo que quedó', async () => {
      const o = await newOrder()
      const antes = await usos(topadaId)
      const apartada = barrier()
      const suelta = barrier()
      let pid: number | undefined
      const otraCaja = prisma.$transaction(
        async tx => {
          await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${o.id} FOR UPDATE`
          pid = (await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid
          apartada.release()
          await suelta.promise
          await tx.orderItem.updateMany({ where: { orderId: o.id }, data: { isCortesia: true, total: 0 } })
          await recalculateOrderTotals(o.id, 0, 0, tx)
        },
        { timeout: 15_000 },
      )
      await apartada.promise
      const ack = cola(o.id, randomUUID(), topadaId, o.items)
      try {
        await waitingOnBackend(pid!)
      } finally {
        suelta.release()
        await Promise.allSettled([otraCaja, ack])
      }
      expect(await ack).toMatchObject({ status: 'ACKED' })
      expect(await snapshot(o.id)).toMatchObject({ discounts: [], total: 0 })
      expect(await usos(topadaId)).toBe(antes)
    })

    it('🔴 el POST entró y la cola lo sube con OTRA persona en sesión, o con la mesa ya de otro mesero ⇒ ACKED: ya quedó', async () => {
      const o = await newOrder()
      const otra = (await prisma.staff.create({ data: { email: `${randomUUID()}@staff.test`, firstName: 'Otra', lastName: 'Sesion' } })).id
      const toque = await post(o.id, topadaId)
      const antes = await snapshot(o.id)
      expect(await cola(o.id, toque, topadaId, o.items, { staffId: otra, de: staffId })).toMatchObject({ status: 'ACKED' })
      expect(await snapshot(o.id)).toEqual(antes)
      // Lo que nunca entró sigue siendo de quien lo tocó.
      expect(await cola(o.id, randomUUID(), topadaId, o.items, { staffId: otra, de: staffId })).toMatchObject({
        errorCode: 'ACTOR_MISMATCH',
      })
    })

    it('🔴 la mesa es de otro mesero ⇒ TABLE_OWNED_BY_OTHER sin tocarla; si el POST ya había entrado, ACKED', async () => {
      const o = await newOrder()
      const toque = await post(o.id, topadaId)
      const mesa = await prisma.table.create({ data: { venueId, number: `d23-${randomUUID()}`, capacity: 4, qrCode: randomUUID() } })
      const otra = await prisma.staff.create({ data: { email: `${randomUUID()}@staff.test`, firstName: 'Otra', lastName: 'Mesera' } })
      await prisma.order.update({ where: { id: o.id }, data: { tableId: mesa.id, servedById: otra.id } })
      jest.mocked(tableOwnership.isTableOwnershipEnforced).mockResolvedValue(true)
      jest.spyOn(tableOwnership, 'staffCanManageAllTables').mockResolvedValue(false)
      try {
        const antes = await snapshot(o.id)
        expect(await cola(o.id, toque, topadaId, o.items)).toMatchObject({ status: 'ACKED' })
        expect(await cola(o.id, randomUUID(), compId, o.items)).toMatchObject({ status: 'REJECTED', errorCode: 'TABLE_OWNED_BY_OTHER' })
        expect(await snapshot(o.id)).toEqual(antes)
        // Ni aunque ya no se deba nada: quién puede tocar la mesa se dice siempre (founder, 7-dic).
        await prisma.orderItem.updateMany({ where: { orderId: o.id }, data: { isCortesia: true, total: 0 } })
        await prisma.$transaction(tx => recalculateOrderTotals(o.id, 0, 0, tx))
        expect(await cola(o.id, randomUUID(), compId, o.items)).toMatchObject({ status: 'REJECTED', errorCode: 'TABLE_OWNED_BY_OTHER' })
      } finally {
        jest.mocked(tableOwnership.staffCanManageAllTables).mockRestore()
        await prisma.order.update({ where: { id: o.id }, data: { tableId: null, servedById: null } })
        await prisma.table.delete({ where: { id: mesa.id } })
        await prisma.staff.delete({ where: { id: otra.id } })
      }
    })

    it('🔴 el SERVIDOR la dio y se reinició antes del acuse ⇒ se retoma y es ACKED, sin «necesita revisión» ni otro uso', async () => {
      const o = await newOrder()
      const antes = await usos()
      const toque = randomUUID()
      expect(await cola(o.id, toque, compId, o.items)).toMatchObject({ status: 'ACKED' })
      const reserva = await prisma.posSyncIntent.findUniqueOrThrow({
        where: { venueId_idempotencyKey: { venueId, idempotencyKey: toque } },
        select: { id: true },
      })
      await prisma.posSyncIntent.update({
        where: { id: reserva.id },
        data: {
          status: 'PROCESSING',
          errorCode: null,
          createdAt: new Date(Date.now() - 6 * 60 * 1000),
          resultJson: { protocolo: 'huella-v1', retomable: true },
        },
      })
      await ronda(o.id)
      expect(await cola(o.id, toque, compId, o.items)).toMatchObject({ status: 'ACKED' })
      expect(await snapshot(o.id)).toMatchObject({ total: 70 })
      expect(await usos()).toBe(antes + 1)
    })

    it.each([
      ['sin tope', () => compId],
      ['con tope', () => topadaId],
    ])(
      '🔴 %s: otra caja separó un platillo mientras tanto ⇒ REJECTED visible, sin regalar sólo una parte; el mismo toque ya entrado es ACKED',
      async (_, cual) => {
        const o = await newOrder()
        await splitOrderItems(venueId, o.id, [o.items[1]], staffId)
        const antes = await snapshot(o.id)
        const usosAntes = await usos(cual())
        expect(await cola(o.id, randomUUID(), cual(), o.items)).toMatchObject({ status: 'REJECTED', message: CORTESIA_EN_OTRA_CUENTA })
        expect(await snapshot(o.id)).toEqual(antes)
        expect(await usos(cual())).toBe(usosAntes)
        const toque = await post(o.id, cual())
        expect(await cola(o.id, toque, cual(), o.items)).toMatchObject({ status: 'ACKED' })
        expect(await usos(cual())).toBe(usosAntes + 1)
      },
    )

    it('🔴 mismo toque: lo que estaba en otra cuenta al darla y luego volvió (separar y juntar) se sigue cobrando', async () => {
      const o = await newOrder()
      const { created } = await splitOrderItems(venueId, o.id, [o.items[1]], staffId)
      const toque = await post(o.id, compId)
      await mergeOrders(venueId, o.id, created.id, staffId)
      const antes = await snapshot(o.id)
      expect(antes.total).toBeGreaterThan(0)
      expect(await cola(o.id, toque, compId, o.items)).toMatchObject({ status: 'ACKED' })
      expect(await snapshot(o.id)).toEqual(antes)
    })

    it('🔴 mismo toque: el DUEÑO cambió la cortesía a 10 % antes del reenvío ⇒ ACKED con lo que ya quedó, sin poner el 10 %', async () => {
      const editable = (
        await prisma.discount.create({ data: { venueId, name: 'Cortesía editada', type: 'COMP', value: 100, scope: 'ORDER' } })
      ).id
      try {
        const o = await newOrder()
        const toque = await post(o.id, editable)
        await prisma.discount.update({ where: { id: editable }, data: { type: 'PERCENTAGE', value: 10 } })
        await ronda(o.id)
        expect(await cola(o.id, toque, editable, await todos(o.id))).toMatchObject({ status: 'ACKED' })
        expect(await snapshot(o.id)).toMatchObject({ discounts: [], total: 70 })
      } finally {
        await prisma.orderDiscount.deleteMany({ where: { discountId: editable } })
        await prisma.discount.deleteMany({ where: { id: editable } })
      }
    })

    it('🔴 la cuenta ya se pagó completa: la que ya había entrado es ACKED; la que nunca entró, REJECTED visible', async () => {
      const o = await newOrder()
      const toque = await post(o.id, topadaId)
      const pagada = await prisma.order.findUniqueOrThrow({ where: { id: o.id }, select: { total: true } })
      await prisma.order.update({ where: { id: o.id }, data: { paymentStatus: 'PAID', paidAmount: pagada.total } })
      const antes = await snapshot(o.id)
      expect(await cola(o.id, toque, topadaId, o.items)).toMatchObject({ status: 'ACKED' })
      expect(await cola(o.id, randomUUID(), compId, o.items)).toMatchObject({ status: 'REJECTED' })
      expect(await snapshot(o.id)).toEqual(antes)
    })

    // Codex r4: con la lista, «ya está» sólo lo dice quien miró si lo que veía la caja se sigue debiendo.
    it('🔴 Codex r4 #1: el POST contestó «ya está aplicado» (otra caja la dio antes por menos) y se perdió la respuesta ⇒ su reenvío sale a la vista', async () => {
      const o = await newOrder()
      await prisma.discount.update({ where: { id: topadaId }, data: { maxDiscountAmount: 200 } })
      try {
        expect(await cola(o.id, randomUUID(), topadaId, [o.items[1]])).toMatchObject({ status: 'ACKED' })
        const toque = await post(o.id, topadaId, randomUUID(), 'REJECTED')
        const antes = await snapshot(o.id)
        expect(antes.total).toBe(100)
        expect(await cola(o.id, toque, topadaId, o.items)).toMatchObject({ status: 'REJECTED', errorCode: 'DESCUENTO_YA_APLICADO' })
        expect(await snapshot(o.id)).toEqual(antes)
      } finally {
        await prisma.discount.update({ where: { id: topadaId }, data: { maxDiscountAmount: 40 } })
      }
    })

    it('🔴 Codex r4 #2: con tope y un 50 % ya puesto, la cortesía vale lo que dio ($50): si quitan el 50 % no crece', async () => {
      const mitad = (await prisma.discount.create({ data: { venueId, name: 'Mitad', type: 'PERCENTAGE', value: 50, scope: 'ORDER' } })).id
      await prisma.discount.update({ where: { id: topadaId }, data: { maxDiscountAmount: 100 } })
      try {
        const o = await newOrder()
        await applyOrderDiscount(venueId, o.id, mitad, staffId)
        await ronda(o.id)
        expect(await cola(o.id, randomUUID(), topadaId, [o.items[0]])).toMatchObject({ status: 'ACKED' })
        const { id: filaDeLaCortesia } = await fila(o.id, topadaId)
        const cortesia = async () => (await snapshot(o.id)).discounts.find(d => d.id === filaDeLaCortesia)?.amount
        expect(await cortesia()).toBe(50)
        await removeOrderDiscount(venueId, o.id, (await fila(o.id, mitad)).id, staffId)
        expect(await cortesia()).toBe(50)
        expect((await snapshot(o.id)).total).toBe(170)
      } finally {
        await prisma.discount.update({ where: { id: topadaId }, data: { maxDiscountAmount: 40 } })
        await prisma.orderDiscount.deleteMany({ where: { discountId: mitad } })
        await prisma.discount.deleteMany({ where: { id: mitad } })
      }
    })

    it('🔴 Codex r4 #3: juntaron la cuenta con otra antes del reenvío ⇒ el toque que entró es ACKED; otro que veía algo que se debe sale a la vista', async () => {
      const o = await newOrder()
      const destino = await newOrder()
      const toque = randomUUID()
      expect(await cola(o.id, toque, compId, [o.items[1]])).toMatchObject({ status: 'ACKED' })
      await mergeOrders(venueId, destino.id, o.id, staffId)
      const antes = await snapshot(destino.id)
      await prisma.posSyncIntent.deleteMany({ where: { venueId, idempotencyKey: toque } }) // se perdió el acuse; queda el recibo
      expect(await cola(o.id, toque, compId, [o.items[1]])).toMatchObject({ status: 'ACKED' })
      expect(await cola(o.id, randomUUID(), compId, [o.items[1]])).toMatchObject({ status: 'ACKED' }) // veía lo mismo: ya está
      expect(await cola(o.id, randomUUID(), compId, o.items)).toMatchObject({ status: 'REJECTED', message: CORTESIA_EN_OTRA_CUENTA })
      expect(await snapshot(destino.id)).toEqual(antes)
    })

    it('🔴 Codex r4 #4: separaron lo que veía y el tope se gastó en lo que no veía ⇒ a la vista, no «ya está»', async () => {
      const o = await newOrder()
      await splitOrderItems(venueId, o.id, [o.items[1]], staffId)
      expect(await cola(o.id, randomUUID(), topadaId, [o.items[0]])).toMatchObject({ status: 'ACKED' })
      expect(await cola(o.id, randomUUID(), topadaId, [o.items[1]])).toMatchObject({
        status: 'REJECTED',
        message: CORTESIA_EN_OTRA_CUENTA,
      })
    })

    it('regresión: separaron la cuenta, pero el tope se gastó en algo que esta caja sí veía ⇒ «ya está», sin alarma falsa', async () => {
      const o = await newOrder()
      await splitOrderItems(venueId, o.id, [o.items[1]], staffId)
      expect(await cola(o.id, randomUUID(), topadaId, [o.items[0]])).toMatchObject({ status: 'ACKED' })
      const antes = await snapshot(o.id)
      expect(await cola(o.id, randomUUID(), topadaId, o.items)).toMatchObject({ status: 'ACKED' })
      expect(await snapshot(o.id)).toEqual(antes)
    })

    it('🔴 un producto con descuento propio: lo que todavía debe no cuenta como cubierto por la cortesía de otra caja ⇒ a la vista', async () => {
      const o = await newOrder()
      await prisma.orderItem.update({ where: { id: o.items[0] }, data: { discountAmount: 50 } })
      const propio = { id: null, type: 'FIXED_AMOUNT' as const, name: 'Ajuste de precio', value: 50 }
      await prisma.orderDiscount.create({
        data: buildItemDiscountRow({ orderId: o.id, itemId: o.items[0], discount: propio, discountAmountPesos: 50, appliedById: null }),
      })
      await prisma.$transaction(tx => recalculateOrderTotals(o.id, 0, 0, tx))
      await prisma.discount.update({ where: { id: topadaId }, data: { maxDiscountAmount: 200 } })
      try {
        expect(await cola(o.id, randomUUID(), topadaId, [o.items[1]])).toMatchObject({ status: 'ACKED' })
        const antes = await snapshot(o.id)
        expect(antes.total).toBe(50) // el Plato todavía debe la mitad
        expect(await cola(o.id, randomUUID(), topadaId, o.items)).toMatchObject({ status: 'REJECTED', message: CORTESIA_NO_CUBRE_LO_VISTO })
        expect(await snapshot(o.id)).toEqual(antes)
      } finally {
        await prisma.discount.update({ where: { id: topadaId }, data: { maxDiscountAmount: 40 } })
      }
    })

    it('🔴 separaron la cuenta y la otra quedó en $0 por otro descuento ⇒ se avisa igual: allá no se mide (Codex r6 #1)', async () => {
      const o = await newOrder()
      const { created } = await splitOrderItems(venueId, o.id, [o.items[1]], staffId)
      await ronda(created.id)
      const deLaRonda = (await todos(created.id)).filter(id => !o.items.includes(id))
      expect(await cola(created.id, randomUUID(), topadaId, deLaRonda)).toMatchObject({ status: 'ACKED' })
      await applyOrderDiscount(venueId, created.id, fixedDiscountId, staffId) // la otra cuenta queda en $0 por otro descuento
      expect((await snapshot(created.id)).total).toBe(0)
      const antes = await snapshot(o.id)
      expect(await cola(o.id, randomUUID(), topadaId, o.items)).toMatchObject({ status: 'REJECTED', message: CORTESIA_EN_OTRA_CUENTA })
      expect(await snapshot(o.id)).toEqual(antes)
    })

    it('🔴 Codex r6 #1: $20 dados a algo que no veía y $20 en la cuenta separada no suman el tope de $40 ⇒ a la vista, no «ya está»', async () => {
      const o = await newOrder() // A $100 y B $50
      await prisma.orderItem.update({ where: { id: o.items[1] }, data: { unitPrice: 20, total: 20 } })
      const { id: noVista } = await prisma.orderItem.create({
        data: { orderId: o.id, productId: productA, productName: 'C', quantity: 1, unitPrice: 20, taxAmount: 0, total: 20 },
      })
      await prisma.$transaction(tx => recalculateOrderTotals(o.id, 0, 0, tx))
      const { created } = await splitOrderItems(venueId, o.id, [o.items[1]], staffId)
      await applyOrderDiscount(venueId, created.id, topadaId, staffId, true)
      expect(await cola(o.id, randomUUID(), topadaId, [noVista])).toMatchObject({ status: 'ACKED' })
      const antes = await snapshot(o.id)
      expect(antes).toMatchObject({ discount: 20, total: 100 })
      expect(await cola(o.id, randomUUID(), topadaId, o.items)).toMatchObject({ status: 'REJECTED', message: CORTESIA_EN_OTRA_CUENTA })
      expect(await snapshot(o.id)).toEqual(antes)
    })

    it('🔴 el tope se gastó en ESTA cuenta en algo que esta caja no veía ⇒ a la vista, como en línea', async () => {
      const o = await newOrder()
      expect(await cola(o.id, randomUUID(), topadaId, [o.items[1]])).toMatchObject({ status: 'ACKED' })
      const antes = await snapshot(o.id)
      expect(await cola(o.id, randomUUID(), topadaId, [o.items[0]])).toMatchObject({
        status: 'REJECTED',
        message: CORTESIA_NO_CUBRE_LO_VISTO,
      })
      expect(await snapshot(o.id)).toEqual(antes)
    })

    // Codex r5: un «no» (de ahora o guardado por el POST) no decide solo; se mira si algo de lo que veía la caja se sigue debiendo.
    const conDescuento = async (data: Prisma.DiscountUncheckedCreateInput, run: (id: string) => Promise<void>) => {
      const { id } = await prisma.discount.create({ data })
      try {
        await run(id)
      } finally {
        await prisma.orderDiscount.deleteMany({ where: { discountId: id } })
        await prisma.discount.deleteMany({ where: { id } })
      }
    }
    const cobrar = (orderId: string, pesos: number) =>
      payCashOrder(venueId, orderId, { amount: pesos * 100, tip: 0, staffId, idempotencyKey: randomUUID(), isOfflineReplay: true })
    const todoGratis = { venueId: '', name: 'Todo gratis', type: 'PERCENTAGE' as const, value: 100, scope: 'ORDER' as const }

    it('un 100 % cubría lo que veía y el GERENTE lo quitó después ⇒ hecho, igual si el acuse llegó que si se perdió (Codex r5 #1, r6)', async () => {
      await conDescuento({ ...todoGratis, venueId }, async cien => {
        const o = await newOrder('promotion') // el combo ($90) no entra en el 100 %: la cuenta sí debe algo
        await applyOrderDiscount(venueId, o.id, cien, staffId)
        expect((await snapshot(o.id)).total).toBe(90)
        const toque = randomUUID()
        expect(await cola(o.id, toque, topadaId, o.items)).toMatchObject({ status: 'ACKED' }) // nada que rebajar: hecho
        await prisma.posSyncIntent.deleteMany({ where: { venueId, idempotencyKey: toque } }) // se perdió el acuse; queda el recibo
        expect(await cola(o.id, toque, topadaId, o.items)).toMatchObject({ status: 'ACKED' })
        await prisma.posSyncIntent.deleteMany({ where: { venueId, idempotencyKey: toque } })
        await removeOrderDiscount(venueId, o.id, (await fila(o.id, cien)).id, staffId)
        const antes = await snapshot(o.id)
        expect(antes.total).toBe(240)
        expect(await cola(o.id, toque, topadaId, o.items)).toMatchObject({ status: 'ACKED' })
        expect(await snapshot(o.id)).toEqual(antes)
        // Otro toque, ahora que sí se debe algo, sí la pone.
        expect(await cola(o.id, randomUUID(), topadaId, o.items)).toMatchObject({ status: 'ACKED' })
        expect((await snapshot(o.id)).total).toBe(200)
      })
    })

    it.each([
      ['sin tope', () => compId, 0],
      ['con tope', () => topadaId, 200],
    ])(
      '🔴 Codex r5 #2: %s, un combo enviado sin red en la misma ráfaga se regala con la llave de cada pieza (`…:g:<grupo>`), como la manda la tablet',
      async (_, cual, tope) => {
        if (tope) await prisma.discount.update({ where: { id: topadaId }, data: { maxDiscountAmount: tope } })
        try {
          const o = await newOrder()
          await prisma.orderItem.updateMany({ where: { orderId: o.id }, data: { isCortesia: true, total: 0 } }) // otra caja ya regaló lo demás
          await prisma.$transaction(tx => recalculateOrderTotals(o.id, 0, 0, tx))
          const envio = randomUUID()
          const [ronda1, cortesia] = await processIntents({
            venueId,
            staffId,
            deviceId: aparato,
            authorizeIntent: () => true,
            intents: [
              {
                id: envio,
                type: 'ADD_ITEMS',
                payload: {
                  orderId: o.id,
                  items: [{ quantity: 1, promotionRef: { promotionId, promotionInstanceId: randomUUID(), selections } }],
                },
              },
              {
                id: randomUUID(),
                type: 'APPLY_DISCOUNT',
                payload: {
                  orderId: o.id,
                  discountId: cual(),
                  baseItemIds: [...o.items, ...selections.map(s => `sync:${envio}:0:g:${s.groupId}`)],
                },
              },
            ],
          })
          expect([ronda1, cortesia]).toMatchObject([{ status: 'ACKED' }, { status: 'ACKED' }])
          expect((await snapshot(o.id)).total).toBe(0)
        } finally {
          await prisma.discount.update({ where: { id: topadaId }, data: { maxDiscountAmount: 40 } })
        }
      },
    )

    it.each([
      ['la cortesía con tope', () => topadaId],
      ['un 10 %', () => discountId],
    ])(
      '🔴 Codex r5 #3: otra caja ya puso %s y cobró un abono ⇒ el toque que nunca había llegado es «ya está», no «devuelve el pago»; igual pagada. El «no» que sí contestó el POST se dice',
      async (_, cual) => {
        const o = await newOrder()
        await applyOrderDiscount(venueId, o.id, cual(), staffId, true)
        await cobrar(o.id, 20)
        const conAbono = await post(o.id, cual(), randomUUID(), 'REJECTED')
        const usosAntes = await usos(cual())
        const antes = await snapshot(o.id)
        expect(antes.paymentStatus).toBe('PARTIAL')
        expect(await cola(o.id, conAbono, cual(), o.items)).toMatchObject({ status: 'REJECTED', errorCode: 'CUENTA_CON_ABONO' })
        expect(await cola(o.id, randomUUID(), cual(), o.items)).toMatchObject({ status: 'ACKED' })
        expect(await snapshot(o.id)).toEqual(antes)
        await cobrar(o.id, antes.remaining)
        expect((await snapshot(o.id)).paymentStatus).toBe('PAID')
        expect(await cola(o.id, randomUUID(), cual(), o.items)).toMatchObject({ status: 'ACKED' })
        expect(await usos(cual())).toBe(usosAntes)
      },
    )

    it('🔴 Codex r5 #3, al revés: con el abono y algo de lo que veía todavía por cobrar, el «no» guardado sigue a la vista con su texto', async () => {
      const o = await newOrder()
      await cobrar(o.id, 20)
      const toque = await post(o.id, topadaId, randomUUID(), 'REJECTED')
      const antes = await snapshot(o.id)
      expect(await cola(o.id, toque, topadaId, o.items)).toMatchObject({ status: 'REJECTED', errorCode: 'CUENTA_CON_ABONO' })
      expect(await snapshot(o.id)).toEqual(antes)
    })

    it('🔴 Codex r5 #4: dos meseros dan la misma; al anular la ronda, un fijo de $100 deja la primera en $0 ⇒ la segunda es «ya está»; si quitan el fijo, vuelve', async () => {
      await conDescuento({ venueId, name: 'Cien pesos', type: 'FIXED_AMOUNT', value: 100, scope: 'ORDER' }, async cien => {
        const o = await newOrder() // Plato $100, Bebida $50
        await applyOrderDiscount(venueId, o.id, cien, staffId)
        expect(await cola(o.id, randomUUID(), topadaId, [o.items[0]])).toMatchObject({ status: 'ACKED' })
        await prisma.orderItem.delete({ where: { id: o.items[1] } })
        await prisma.$transaction(tx => recalculateOrderTotals(o.id, 0, 0, tx))
        const antes = await snapshot(o.id)
        expect(antes.total).toBe(0)
        const usosAntes = await usos(topadaId)
        expect(await cola(o.id, randomUUID(), topadaId, [o.items[0]])).toMatchObject({ status: 'ACKED' })
        expect(await snapshot(o.id)).toEqual(antes)
        expect(await usos(topadaId)).toBe(usosAntes)
        await removeOrderDiscount(venueId, o.id, (await fila(o.id, cien)).id, staffId)
        expect((await snapshot(o.id)).discount).toBeGreaterThan(0)
      })
    })

    it.each([
      ['y la cuenta quedó en $0', 'plain', 0],
      ['y la cuenta ya tiene un abono', 'promotion', 20],
    ] as const)(
      '🔴 otro descuento ya cubría lo que veía (%s): una cortesía con tope no sale «por revisar»; no se debe nada, sin fila ni uso',
      async (_, kind, abono) => {
        await conDescuento({ ...todoGratis, venueId }, async cien => {
          const o = await newOrder(kind)
          await applyOrderDiscount(venueId, o.id, cien, staffId)
          if (abono) await cobrar(o.id, abono)
          const antes = await snapshot(o.id)
          const usosAntes = await usos(topadaId)
          expect(await cola(o.id, randomUUID(), topadaId, o.items)).toMatchObject({ status: 'ACKED' })
          expect(await snapshot(o.id)).toEqual(antes)
          expect(await usos(topadaId)).toBe(usosAntes)
        })
      },
    )

    // Codex r6 #3: «no rebaja nada» lo dice el recálculo REAL, con la cuenta apartada (D18), nunca un cálculo aparte que no conoce el valor,
    // el tope ni el redondeo.
    it.each([
      ['un 10 % con tope de $0', { type: 'PERCENTAGE' as const, value: 10, maxDiscountAmount: 0 }, 100],
      ['un fijo de $30 con tope de $0', { type: 'FIXED_AMOUNT' as const, value: 30, maxDiscountAmount: 0 }, 100],
      ['un 10 % sobre un centavo', { type: 'PERCENTAGE' as const, value: 10 }, 0.01],
      ['una cortesía con tope de $0', { type: 'COMP' as const, value: 100, maxDiscountAmount: 0 }, 100],
    ])(
      '🔴 Codex r6 #3: %s no rebajaría nada nunca ⇒ hecho, sin fila ni uso ni «por revisar»; igual si se pierde el acuse',
      async (_, data, precio) => {
        await conDescuento({ venueId, name: 'No rebaja', scope: 'ORDER', ...data }, async nada => {
          const o = await newOrder()
          await prisma.orderItem.delete({ where: { id: o.items[1] } })
          await prisma.orderItem.update({ where: { id: o.items[0] }, data: { unitPrice: precio, total: precio } })
          await prisma.$transaction(tx => recalculateOrderTotals(o.id, 0, 0, tx))
          const antes = await snapshot(o.id)
          const toque = randomUUID()
          for (let vuelta = 0; vuelta < 2; vuelta++) {
            expect(await cola(o.id, toque, nada, [o.items[0]])).toMatchObject({ status: 'ACKED' })
            await prisma.posSyncIntent.deleteMany({ where: { venueId, idempotencyKey: toque } }) // se perdió el acuse; queda el recibo
          }
          expect(await snapshot(o.id)).toEqual(antes)
          expect(await usos(nada)).toBe(0)
        })
      },
    )

    it('control de r6 #3: un 10 % que sí rebaja se pone; ya puesto y en $0 porque todo se regaló, otro toque es «ya está» (se recalcula solo)', async () => {
      const o = await newOrder()
      expect(await cola(o.id, randomUUID(), discountId, o.items)).toMatchObject({ status: 'ACKED' })
      expect(await snapshot(o.id)).toMatchObject({ discount: 15, total: 135 })
      await applyOrderDiscount(venueId, o.id, compId, staffId, true)
      const antes = await snapshot(o.id)
      expect(antes.discounts.map(d => d.amount)).toEqual([0])
      expect(await cola(o.id, randomUUID(), discountId, o.items)).toMatchObject({ status: 'ACKED' })
      expect(await snapshot(o.id)).toEqual(antes)
      await ronda(o.id)
      expect(await snapshot(o.id)).toMatchObject({ discount: 7, total: 63 })
    })

    it('🔴 un fijo que quedó en $0 (con un paquete de clases en la cuenta, anularon lo demás) no se da por hecho: otro toque es REJECTED visible, sin escribir; mientras rebaja, es «ya está»', async () => {
      const paquete = await prisma.creditPack.create({ data: { venueId, name: 'Diez clases', price: 500 } })
      await conDescuento({ venueId, name: 'Veinte pesos', type: 'FIXED_AMOUNT', value: 20, scope: 'ORDER' }, async veinte => {
        const o = await newOrder()
        await prisma.orderItem.create({
          data: {
            orderId: o.id,
            productName: 'Diez clases',
            quantity: 1,
            unitPrice: 500,
            taxAmount: 0,
            total: 500,
            creditPackId: paquete.id,
          },
        })
        await applyOrderDiscount(venueId, o.id, veinte, staffId)
        const puesto = await snapshot(o.id)
        expect(puesto).toMatchObject({ discount: 20, total: 630 })
        expect(await cola(o.id, randomUUID(), veinte, o.items)).toMatchObject({ status: 'ACKED' })
        expect(await snapshot(o.id)).toEqual(puesto)

        await prisma.orderItem.deleteMany({ where: { id: { in: o.items } } })
        await prisma.$transaction(tx => recalculateOrderTotals(o.id, 0, 0, tx))
        const antes = await snapshot(o.id)
        expect(antes).toMatchObject({ discount: 0, total: 500, discounts: [{ amount: 0 }] })
        const otro = await cola(o.id, randomUUID(), veinte, o.items)
        expect(otro).toMatchObject({ status: 'REJECTED', message: 'Ese descuento ya está aplicado a la cuenta' })
        expect(await snapshot(o.id)).toEqual(antes)
        expect(await usos(veinte)).toBe(1)
      })
    })

    it('el 10 % ya estaba cuando lo tocó (respuesta perdida) y el GERENTE lo quitó después ⇒ se dice lo que contestó el POST: no revive', async () => {
      const o = await newOrder()
      await applyOrderDiscount(venueId, o.id, discountId, staffId)
      const toque = await post(o.id, discountId, randomUUID(), 'REJECTED')
      await removeOrderDiscount(venueId, o.id, (await fila(o.id, discountId)).id, staffId)
      const antes = await snapshot(o.id)
      expect(await cola(o.id, toque, discountId, o.items)).toMatchObject({ status: 'REJECTED', errorCode: 'DESCUENTO_YA_APLICADO' })
      expect(await snapshot(o.id)).toEqual(antes)
    })

    it('🔴 sin tope, un 100 % de otra caja ya cubría lo que veía ⇒ se regala igual que en línea: si quitan el 100 %, no se cobra', async () => {
      await conDescuento({ ...todoGratis, venueId }, async cien => {
        const o = await newOrder()
        await applyOrderDiscount(venueId, o.id, cien, staffId)
        expect(await cola(o.id, randomUUID(), compId, o.items)).toMatchObject({ status: 'ACKED' })
        expect((await renglones(o.id)).every(r => r.isCortesia)).toBe(true)
        await removeOrderDiscount(venueId, o.id, (await fila(o.id, cien)).id, staffId)
        expect((await snapshot(o.id)).total).toBe(0)
      })
    })

    it('🔴 sin permiso para dar cortesías se dice siempre, también si otro descuento ya dejó todo en $0', async () => {
      await conDescuento({ ...todoGratis, venueId }, async cien => {
        const o = await newOrder()
        await applyOrderDiscount(venueId, o.id, cien, staffId)
        const antes = await snapshot(o.id)
        const [ack] = await processIntents({
          venueId,
          staffId,
          deviceId: aparato,
          authorizeIntent: () => false,
          intents: [{ id: randomUUID(), type: 'APPLY_DISCOUNT', payload: { orderId: o.id, discountId: compId, baseItemIds: o.items } }],
        })
        expect(ack).toMatchObject({ status: 'REJECTED', errorCode: 'PERMISSION_DENIED' })
        expect(await snapshot(o.id)).toEqual(antes)
      })
    })

    it('un descuento borrado del catálogo ⇒ REJECTED visible (nunca RETRY, que frenaría la cola)', async () => {
      const o = await newOrder()
      expect(await cola(o.id, randomUUID(), 'no-existe', o.items)).toMatchObject({ status: 'REJECTED', message: 'Descuento no encontrado' })
    })
  })

  it('🔴 la segunda cortesía EN LÍNEA sobre la ronda nueva sigue regalándola (como dejó #857), sin chocar con la constancia', async () => {
    const o = await newOrder()
    const antes = await usos()
    await applyOrderDiscount(venueId, o.id, compId, staffId, true)
    await ronda(o.id)
    await expect(applyOrderDiscount(venueId, o.id, compId, staffId, true)).resolves.toMatchObject({ amount: 70, total: 0 })
    expect((await renglones(o.id)).every(r => r.isCortesia)).toBe(true)
    expect(await constancias(o.id)).toBe(1)
    expect(await usos()).toBe(antes + 2)
  })

  it('🔴 hz:a3cf9914:D18 (publicación, apps viejas #2): un 10 % sin red sobre una cuenta de puros combos sale ACKED al reproducirse, sin fila ni uso; en línea, el 400 de siempre', async () => {
    const o = await newOrder('promotion')
    await prisma.orderItem.deleteMany({ where: { orderId: o.id, orderPromotionId: null } })
    await prisma.$transaction(tx => recalculateOrderTotals(o.id, 0, 0, tx))
    const antes = await usos(discountId)
    const totalAntes = (await snapshot(o.id)).total
    await expect(applyOrderDiscount(venueId, o.id, discountId, staffId)).rejects.toMatchObject({ code: 'DESCUENTO_SIN_IMPORTE' })
    expect((await replay(o.id, randomUUID(), discountId))[0]).toMatchObject({ status: 'ACKED' })
    expect(await prisma.orderDiscount.count({ where: { orderId: o.id, discountId } })).toBe(0)
    expect(await usos(discountId)).toBe(antes)
    expect((await snapshot(o.id)).total).toBe(totalAntes)
  })

  it('🔴 Codex r10 #1 / r12 #1: el POST entró y se perdió la respuesta; si cancelan la cuenta el reenvío sale ACKED; si borran el descuento, REJECTED visible', async () => {
    const o = await newOrder()
    await applyOrderDiscount(venueId, o.id, compId, staffId, true)
    await prisma.order.update({ where: { id: o.id }, data: { status: 'CANCELLED' } })
    expect((await replay(o.id))[0]).toMatchObject({ status: 'ACKED' })
    const borrable = (
      await prisma.discount.create({ data: { venueId, name: 'Cortesía de un día', type: 'COMP', value: 100, scope: 'ORDER' } })
    ).id
    const o2 = await newOrder()
    await applyOrderDiscount(venueId, o2.id, borrable, staffId, true)
    await prisma.discount.delete({ where: { id: borrable } })
    // Codex r12 #1: borrado ⇒ no se sabe qué era el toque encolado: «por revisar» visible, no un «ya está» falso.
    expect((await replay(o2.id, randomUUID(), borrable))[0]).toMatchObject({ status: 'REJECTED' })
  })

  it('🔴 Codex r10 #2: el DUEÑO cambió la cortesía a 10 %; un toque nuevo sin red del 10 % rebaja la ronda (la constancia vieja no cuenta)', async () => {
    const editable = (
      await prisma.discount.create({ data: { venueId, name: 'Cortesía editable', type: 'COMP', value: 100, scope: 'ORDER' } })
    ).id
    try {
      const o = await newOrder()
      await applyOrderDiscount(venueId, o.id, editable, staffId, true)
      await prisma.discount.update({ where: { id: editable }, data: { type: 'PERCENTAGE', value: 10 } })
      await ronda(o.id)
      expect((await replay(o.id, randomUUID(), editable))[0]).toMatchObject({ status: 'ACKED' })
      expect(await snapshot(o.id)).toMatchObject({ total: 63 })
    } finally {
      await prisma.orderDiscount.deleteMany({ where: { discountId: editable } })
      await prisma.discount.deleteMany({ where: { id: editable } })
    }
  })

  it('🔴 Codex de publicación r8 #3: con «una por cliente», la cortesía sin tope ya dada a esta clienta cuenta como su uso', async () => {
    const unaPorCliente = (
      await prisma.discount.create({
        data: { venueId, name: 'Cortesía de cumpleaños', type: 'COMP', value: 100, scope: 'ORDER', maxUsesPerCustomer: 1 },
      })
    ).id
    await prisma.customerDiscount.create({ data: { customerId, discountId: unaPorCliente, active: true } })
    try {
      const nombres = async () => ({
        elegibles: (await getEligibleDiscounts(venueId, customerId)).map(d => d.id),
        asignados: (await getCustomerDiscounts(venueId, customerId)).map(d => d.id),
        miCuenta: (await listarMisDescuentos(venueId, customerId, {})).items.map(d => d.nombre),
      })
      expect(await nombres()).toEqual({
        elegibles: expect.arrayContaining([unaPorCliente]),
        asignados: expect.arrayContaining([unaPorCliente]),
        miCuenta: expect.arrayContaining(['Cortesía de cumpleaños']),
      })
      const o = await newOrder()
      await applyOrderDiscount(venueId, o.id, unaPorCliente, staffId, true)
      const despues = await nombres()
      expect(despues.elegibles).not.toContain(unaPorCliente)
      expect(despues.asignados).not.toContain(unaPorCliente)
      expect(despues.miCuenta).not.toContain('Cortesía de cumpleaños')
      // Codex r10 #4 / r11 #1: «Fusionar cuentas» deja el origen CANCELLED; la constancia se queda en él (es de SU clienta) y el uso
      // sigue contando. El destino no hereda la constancia: su primer toque de esa cortesía, sin red, sí regala (no sale «ya está»).
      const destino = await newOrder()
      await mergeOrders(venueId, destino.id, o.id, staffId)
      expect(await constancias(o.id, unaPorCliente)).toBe(1)
      expect(await constancias(destino.id, unaPorCliente)).toBe(0)
      expect(await nombres()).toEqual(despues)
      expect((await replay(o.id, randomUUID(), unaPorCliente))[0]).toMatchObject({ status: 'ACKED' })
      expect((await replay(destino.id, randomUUID(), unaPorCliente))[0]).toMatchObject({ status: 'ACKED' })
      expect((await renglones(destino.id)).every(r => r.isCortesia)).toBe(true)
      expect(await constancias(destino.id, unaPorCliente)).toBe(1)
      // Codex r10 #5: el DUEÑO la cambia a % sin quitar «una por cliente»: «Mi cuenta» y la caja siguen diciendo lo mismo (ya usada).
      await prisma.discount.update({ where: { id: unaPorCliente }, data: { type: 'PERCENTAGE', value: 10 } })
      const trasEditar = await nombres()
      expect(trasEditar.elegibles).not.toContain(unaPorCliente)
      expect(trasEditar.miCuenta).not.toContain('Cortesía de cumpleaños')
    } finally {
      await prisma.customerDiscount.deleteMany({ where: { discountId: unaPorCliente } })
      await prisma.discount.deleteMany({ where: { id: unaPorCliente } })
    }
  })
})

describe('fresh decisions after waiting', () => {
  it('applyDiscount caps a fixed discount against the subtotal and discount read after waiting', async () => {
    const o = await newOrder()
    const writer = await whileFiscalHolds(
      o.id,
      async tx => {
        await tx.orderItem.create({
          data: { orderId: o.id, productId: productA, productName: 'Plato', quantity: 1, unitPrice: 100, taxAmount: 0, total: 100 },
        })
        await tx.order.update({ where: { id: o.id }, data: { subtotal: 250, discountAmount: 30, total: 220, remainingBalance: 220 } })
      },
      () => applyOrderDiscount(venueId, o.id, fixedDiscountId, staffId),
    )
    expect(writer.error).toBeUndefined()
    // Fresh: min(200, 250) capped at 250 − 30 = 220 → 200. From the stale photo it would have been 150.
    const after = await snapshot(o.id)
    // Codex r1 P1 (revisión final de B2): the holder's $30 lives only in the header (no row). Before the new row it is frozen
    // in its own row without reparto, so the recalculation keeps it (it used to drop it: discount 200, total 50).
    expect(after.discounts.map(d => d.amount).sort((a, b) => a - b)).toEqual([30, 200])
    expect(after.discounts.find(d => d.amount === 30)?.reparto).toBeNull()
    expect(after).toMatchObject({ subtotal: 250, discount: 230, total: 20 })
  })

  it('split rereads the source lines: the line that was to stay was removed while it waited', async () => {
    const o = await newOrder()
    const before = await state(o)
    const writer = await whileFiscalHolds(
      o.id,
      async tx => {
        await tx.orderItem.delete({ where: { id: o.items[0] } })
        await tx.order.update({ where: { id: o.id }, data: { subtotal: 50, total: 50, remainingBalance: 50 } })
      },
      () => splitOrderItems(venueId, o.id, [o.items[1]], staffId),
    )
    expect(writer.error?.message).toBe('Debe quedar al menos un producto en la cuenta original')
    const after = await state(o)
    expect(after.venueOrders).toBe(before.venueOrders)
    expect(after.order.items.map(i => i.id)).toEqual([o.items[1]])
  })

  it('split rereads a concurrent payment (PARTIAL without a version bump) and refuses', async () => {
    const o = await newOrder()
    const before = await state(o)
    const audit = jest.spyOn(activityLog, 'logAction')
    const publication = jest.spyOn(socketManager, 'getBroadcastingService')
    const auditCallsBefore = audit?.mock.calls.length
    const publicationCallsBefore = publication?.mock.calls.length
    const writer = await whileFiscalHolds(
      o.id,
      tx => tx.order.update({ where: { id: o.id }, data: { paymentStatus: 'PARTIAL', paidAmount: 20, remainingBalance: 130 } }),
      () => splitOrderItems(venueId, o.id, [o.items[1]], staffId),
    )
    expect(writer.error).toBeInstanceOf(OrderTableTopologyChanged)
    expect(writer.error.constructor).toBe(OrderTableTopologyChanged)
    expect(writer.error.message).toBe('ORDER_TABLE_TOPOLOGY_CHANGED')
    const partialState = { ...before, order: { ...before.order, paymentStatus: 'PARTIAL' as const, paid: 20, remaining: 130 } }
    expect(await state(o)).toEqual(partialState)
    expect(audit.mock.calls).toHaveLength(auditCallsBefore!)
    expect(publication.mock.calls).toHaveLength(publicationCallsBefore!)
    const stable = await resultOf(splitOrderItems(venueId, o.id, [o.items[1]], staffId))
    expect(stable.error).toBeInstanceOf(BadRequestError)
    // hz:26a49023:D7: con un abono la cuenta todavía debe: no «ya pagada».
    expect(stable.error).toMatchObject({ statusCode: 400, message: CUENTA_CON_COBRO_SIN_SEPARAR })
    expect(await state(o)).toEqual(partialState)
    expect(audit.mock.calls).toHaveLength(auditCallsBefore!)
    expect(publication.mock.calls).toHaveLength(publicationCallsBefore!)
  })

  it('split keeps a line added while it waited on the source and recalculates both checks', async () => {
    const o = await newOrder()
    const writer = await whileFiscalHolds(
      o.id,
      async tx => {
        await tx.orderItem.create({
          data: { orderId: o.id, productId: productA, productName: 'Extra', quantity: 1, unitPrice: 70, taxAmount: 0, total: 70 },
        })
        await tx.order.update({ where: { id: o.id }, data: { subtotal: 220, total: 220, remainingBalance: 220 } })
      },
      () => splitOrderItems(venueId, o.id, [o.items[1]], staffId),
    )
    expect(writer.error).toBeUndefined()
    expect(await snapshot(o.id)).toMatchObject({ subtotal: 170, total: 170, remaining: 170 })
    expect(await snapshot(writer.value.created.id)).toMatchObject({ subtotal: 50, total: 50, items: [{ id: o.items[1] }] })
  })

  it('splitBySeat groups the seats read after waiting', async () => {
    const o = await newOrder()
    const before = await state(o)
    const writer = await whileFiscalHolds(
      o.id,
      tx => tx.orderItem.update({ where: { id: o.items[1] }, data: { seat: 1 } }),
      () => splitOrderBySeat(venueId, o.id, staffId),
    )
    expect(writer.error?.message).toBe('Se necesitan al menos dos asientos con productos para dividir por puesto')
    expect((await state(o)).venueOrders).toBe(before.venueOrders)
  })

  it('applyPromotion inherits the discount read after waiting', async () => {
    const o = await newOrder()
    const writer = await whileFiscalHolds(
      o.id,
      tx => tx.order.update({ where: { id: o.id }, data: { discountAmount: 20, total: 130, remainingBalance: 130 } }),
      () => applyPromotionToOrder({ venueId, orderId: o.id, promotionId, instanceId: randomUUID(), selections, soldAt: new Date() }),
    )
    expect(writer.error).toBeUndefined()
    expect(await snapshot(o.id)).toMatchObject({ subtotal: 240, discount: 20, total: 220, remaining: 220 })
  })

  it('removePromotion inherits the discount read after waiting', async () => {
    const o = await newOrder('promotion')
    const writer = await whileFiscalHolds(
      o.id,
      tx => tx.order.update({ where: { id: o.id }, data: { discountAmount: 20, total: 220, remainingBalance: 220 } }),
      () => removePromotionFromOrder({ venueId, orderId: o.id, orderPromotionId: o.orderPromotionId }),
    )
    expect(writer.error).toBeUndefined()
    expect(await snapshot(o.id)).toMatchObject({ subtotal: 150, discount: 20, total: 130, promotions: [] })
  })

  it('two concurrent applications of the same instance create one promotion (created:false for the replay)', async () => {
    const o = await newOrder()
    const instanceId = randomUUID()
    const apply = () => applyPromotionToOrder({ venueId, orderId: o.id, promotionId, instanceId, selections, soldAt: new Date() })
    const fiscal = holdFiscal(o.id)
    let jobs: Array<ReturnType<typeof resultOf>> = []
    try {
      await fiscal.entered
      jobs = [resultOf(apply()), resultOf(apply())]
      await waitingOn('%"Order"%', 2)
    } finally {
      fiscal.release()
      await fiscal.done
      await Promise.all(jobs)
    }
    const outcomes = await Promise.all(jobs)
    expect(outcomes.map(r => r.error)).toEqual([undefined, undefined])
    expect(outcomes.map(r => r.value.created).sort()).toEqual([false, true])
    expect(await snapshot(o.id)).toMatchObject({ subtotal: 240, total: 240, promotions: [instanceId] })
    expect((await snapshot(o.id)).items).toHaveLength(4)
  })

  it('a replayed instance on an order that was paid meanwhile still answers created:false and writes nothing', async () => {
    const o = await newOrder()
    const instanceId = randomUUID()
    const apply = () => applyPromotionToOrder({ venueId, orderId: o.id, promotionId, instanceId, selections, soldAt: new Date() })
    await apply()
    await prisma.order.update({ where: { id: o.id }, data: { paymentStatus: 'PAID', paidAmount: 240, remainingBalance: 0 } })
    const before = await state(o)
    await expect(apply()).resolves.toMatchObject({ created: false })
    expect(await state(o)).toEqual(before)
  })

  it('redeemPoints caps against the base read after waiting and burns only what it gives', async () => {
    const o = await newOrder()
    const before = await state(o)
    const writer = await whileFiscalHolds(
      o.id,
      async tx => {
        await tx.orderItem.delete({ where: { id: o.items[0] } })
        await tx.order.update({ where: { id: o.id }, data: { subtotal: 50, total: 50, remainingBalance: 50 } })
      },
      () => redeemPointsToOrder(venueId, o.id, customerId, 10_000, staffId),
    )
    expect(writer.error).toBeUndefined()
    // 10 000 × 0.01 = 100, but the fresh base is 50: 50 given, 5 000 burned (from the stale photo: 100 and 10 000).
    expect(writer.value).toMatchObject({ pointsRedeemed: 5000, discountAmount: 50 })
    const after = await state(o)
    expect(before.points - after.points).toBe(5000)
    expect(after.order).toMatchObject({ discount: 50, total: 0, discounts: [{ amount: 50 }] })
  })

  it('redeemStamp FREE_PRODUCT gives the most expensive line read after waiting', async () => {
    const o = await newOrder()
    const reward = await newReward({ rewardType: 'FREE_PRODUCT', rewardValue: null })
    const writer = await whileFiscalHolds(
      o.id,
      async tx => {
        await tx.orderItem.create({
          data: { orderId: o.id, productId: productA, productName: 'Especial', quantity: 1, unitPrice: 120, taxAmount: 0, total: 120 },
        })
        await tx.order.update({ where: { id: o.id }, data: { subtotal: 270, total: 270, remainingBalance: 270 } })
      },
      () => redeemStampReward(venueId, o.id, reward.id, { origen: { tipo: 'PANEL' }, staffId }),
    )
    expect(writer.error).toBeUndefined()
    expect(writer.value.discountAmount).toBe(120)
    expect(await snapshot(o.id)).toMatchObject({ subtotal: 270, discount: 120, total: 150 })
  })

  it('two rewards on the same check serialize: the second one only takes what is left of the base', async () => {
    const o = await newOrder()
    const [r1, r2] = [await newReward({ rewardValue: 100 }), await newReward({ rewardValue: 100 })]
    const fiscal = holdFiscal(o.id)
    let jobs: Array<ReturnType<typeof resultOf>> = []
    try {
      await fiscal.entered
      jobs = [
        resultOf(redeemStampReward(venueId, o.id, r1.id, { origen: { tipo: 'PANEL' }, staffId })),
        resultOf(redeemStampReward(venueId, o.id, r2.id, { origen: { tipo: 'PANEL' }, staffId })),
      ]
      await waitingOn('%"Order"%', 2)
    } finally {
      fiscal.release()
      await fiscal.done
      await Promise.all(jobs)
    }
    const outcomes = await Promise.all(jobs)
    expect(outcomes.map(r => r.error)).toEqual([undefined, undefined])
    expect(outcomes.map(r => r.value.discountAmount).sort((a, b) => a - b)).toEqual([50, 100])
    expect(await snapshot(o.id)).toMatchObject({ subtotal: 150, discount: 150, total: 0 })
  })

  it('the same reward on two checks burns once: the second waits on the reward row and finds it redeemed', async () => {
    const reward = await newReward()
    const first = await newOrder(),
      second = await newOrder()
    const beforeSecond = await snapshot(second.id)
    const burned = barrier(),
      resume = barrier()
    let paused = false
    interceptTransactions({
      create: {
        model: 'orderDiscount',
        run: async (_args, _tx, next) => {
          if (!paused) {
            paused = true
            burned.release()
            await resume.promise
          }
          return next()
        },
      },
    })
    const one = resultOf(redeemStampReward(venueId, first.id, reward.id, { origen: { tipo: 'PANEL' }, staffId }))
    let two: ReturnType<typeof resultOf> | undefined
    try {
      await Promise.race([
        burned.promise,
        one.then(() => {
          throw new Error('first redemption never burned the reward')
        }),
      ])
      two = resultOf(redeemStampReward(venueId, second.id, reward.id, { origen: { tipo: 'PANEL' }, staffId }))
      await waitingOn('%"StampReward"%')
    } finally {
      resume.release()
      await one
      await two
    }
    expect((await one).error).toBeUndefined()
    expect((await two!).error?.message).toBe('Este premio ya fue canjeado.')
    const firstAfter = await snapshot(first.id)
    const redeemed = await prisma.stampReward.findUniqueOrThrow({ where: { id: reward.id } })
    expect(redeemed).toMatchObject({ status: 'REDEEMED', orderDiscountId: firstAfter.discounts[0].id })
    expect(await snapshot(second.id)).toEqual(beforeSecond)
  })

  it('removing a stamp-reward discount returns the reward and the money in one operation', async () => {
    const o = await newOrder('stampDiscount')
    await removeOrderDiscount(venueId, o.id, o.orderDiscountId, staffId)
    const after = await state(o)
    expect(after.rewards).toEqual([{ status: 'PENDING', orderDiscountId: null }])
    expect(after.order).toMatchObject({ discount: 0, total: 150, discounts: [] })
  })
})

describe('createOrderWithItems writes promotions and reaffirmed money in its creation transaction', () => {
  const sale = (externalId: string, promotion = promotionId, chosen = selections) => ({
    staffId,
    externalId,
    items: [
      { productId: productA, quantity: 1 },
      { promotionRef: { promotionId: promotion, promotionInstanceId: randomUUID(), selections: chosen } },
    ],
    discount: 2000,
    tip: 500,
    // D6 · B: la sesión tiene `discounts:apply` (el escritor juzga el descuento de cuenta).
    descuentoConPermisoPropio: true,
  })

  it('a promotion failure leaves no order, line or promotion behind and the externalId free for the retry', async () => {
    const externalId = `t4-${randomUUID()}`
    const before = {
      orders: await prisma.order.count({ where: { venueId } }),
      items: await prisma.orderItem.count({ where: { order: { venueId } } }),
      promotions: await prisma.orderPromotion.count({ where: { order: { venueId } } }),
    }
    await expect(createOrderWithItems(venueId, sale(externalId, draftPromotionId, draftSelections) as any)).rejects.toThrow(
      'Esa promoción no está publicada.',
    )
    expect({
      orders: await prisma.order.count({ where: { venueId } }),
      items: await prisma.orderItem.count({ where: { order: { venueId } } }),
      promotions: await prisma.orderPromotion.count({ where: { order: { venueId } } }),
    }).toEqual(before)
    expect(await prisma.order.findUnique({ where: { venueId_externalId: { venueId, externalId } } })).toBeNull()

    const retry = await createOrderWithItems(venueId, sale(externalId) as any)
    // 100 + combo 90 − order discount 20 + tip 5 — the same arithmetic as the pre-existing reaffirmation.
    expect(retry).toMatchObject({ total: 175, discountAmount: 20, subtotal: 190 })
    expect(retry.promotions).toHaveLength(1)
    expect(await prisma.order.count({ where: { venueId, externalId } })).toBe(1)
  })

  it('no concurrent reader sees the new order without its combo: plain read, fiscal admission and a retry', async () => {
    const externalId = `t4-${randomUUID()}`
    const input = sale(externalId)
    const reached = barrier(),
      resume = barrier()
    let pendingOrderId: string | undefined
    interceptTransactions({
      create: {
        model: 'orderPromotion',
        run: async (args, _tx, next) => {
          if (!pendingOrderId) {
            pendingOrderId = args.data.orderId
            reached.release()
            await resume.promise
          }
          return next()
        },
      },
    })
    const creating = resultOf(createOrderWithItems(venueId, input as any))
    let retry: ReturnType<typeof resultOf> | undefined
    try {
      await Promise.race([
        reached.promise,
        creating.then(() => {
          throw new Error('the creation never reached its promotion')
        }),
      ])
      expect(await prisma.order.findUnique({ where: { venueId_externalId: { venueId, externalId } } })).toBeNull()
      expect(await prisma.$transaction(tx => bloquearOrdenParaFacturar(tx, pendingOrderId!))).toBeNull()
      retry = resultOf(createOrderWithItems(venueId, input as any))
      // Precio que vio el cliente, Task 4: el reintento ya no espera en el índice único de la orden sino ANTES, en el
      // candado de su llave (`avoqado:order-mobile-external:v1:…`), detrás de la creación en vuelo.
      await waitingOn('%pg_advisory_xact_lock%')
    } finally {
      resume.release()
      await creating
      await retry
    }
    const [one, two] = [await creating, await retry!]
    expect(one.error).toBeUndefined()
    expect(two.error).toBeUndefined()
    expect(two.value.id).toBe(one.value.id)
    expect(two.value).toMatchObject({ total: 175, discountAmount: 20 })
    expect(two.value.promotions).toHaveLength(1)
    expect(await prisma.order.count({ where: { venueId, externalId } })).toBe(1)
  })

  it('a stamp reward is still redeemed on the committed sale through the locked service', async () => {
    const reward = await newReward()
    const result = await createOrderWithItems(venueId, {
      descuentoConPermisoPropio: true,
      staffId,
      customerId,
      stampRewardId: reward.id,
      items: [
        { productId: productA, quantity: 1 },
        { productId: productB, quantity: 1 },
      ],
    } as any)
    expect(result.stampReward).toEqual({ applied: true, discountAmount: 30, rewardLabel: 'Premio' })
    expect(result).toMatchObject({ subtotal: 150, discountAmount: 30, total: 120 })
    expect(await prisma.stampReward.findUniqueOrThrow({ where: { id: reward.id } })).toMatchObject({ status: 'REDEEMED' })
  })
})

describe('Plan7b zero payment admission uses the locked balance', () => {
  it('payCashOrder rejects debt created after the zero preflight while waiting for the actual Order holder', async () => {
    const o = await newOrder()
    await prisma.orderItem.update({ where: { id: o.items[0] }, data: { isCortesia: true, discountAmount: 100, total: 0 } })
    await prisma.orderItem.update({ where: { id: o.items[1] }, data: { isCortesia: true, discountAmount: 50, total: 0 } })
    await prisma.order.update({ where: { id: o.id }, data: { discountAmount: 150, total: 0, remainingBalance: 0 } })
    const initial = await snapshot(o.id)
    expect(initial).toMatchObject({ discount: 150, total: 0, remaining: 0, paymentStatus: 'PENDING' })
    const entered = barrier(),
      release = barrier(),
      preflight = barrier()
    let holderPid: number | undefined
    const holder = prisma.$transaction(
      async tx => {
        expect(await orderLock.lockExistingOrderForPayment(tx, { venueId, orderId: o.id })).toBe(true)
        const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
        holderPid = pid
        entered.release()
        await release.promise
        await tx.orderItem.update({ where: { id: o.items[1] }, data: { isCortesia: false, discountAmount: 0, total: 50 } })
        await tx.order.update({
          where: { id: o.id },
          data: { discountAmount: 100, total: 50, remainingBalance: 50, version: { increment: 1 } },
        })
        return snapshot(o.id, tx)
      },
      { timeout: 15_000 },
    )
    let payment: ReturnType<typeof resultOf> | undefined
    let observedZeroPreflight = false
    const receipt = jest
      .spyOn(receiptService, 'generateAndStoreReceipt')
      .mockRejectedValue(new Error('External receipt is outside admission test'))
    try {
      await entered.promise
      const readOrder = prisma.order.findUnique.bind(prisma.order)
      jest.spyOn(prisma.order, 'findUnique').mockImplementationOnce((async (args: any) => {
        const row = await readOrder(args)
        expect(row).toMatchObject({ id: o.id, total: new Prisma.Decimal(0), remainingBalance: new Prisma.Decimal(0) })
        observedZeroPreflight = true
        preflight.release()
        return row
      }) as any)
      payment = resultOf(payCashOrder(venueId, o.id, { amount: 0, tip: 0, staffId, idempotencyKey: randomUUID(), isOfflineReplay: true }))
      await Promise.race([
        preflight.promise,
        payment.then(() => {
          throw new Error('payment never read the zero preflight')
        }),
      ])
      expect(holderPid).toEqual(expect.any(Number))
      await waitingOnBackend(holderPid!)
    } finally {
      release.release()
      await Promise.allSettled([holder, ...(payment ? [payment] : [])])
    }
    const committed = await holder
    const outcome = await payment!
    expect(observedZeroPreflight).toBe(true)
    expect(committed).toMatchObject({ discount: 100, total: 50, remaining: 50, version: initial.version + 1 })
    expect(outcome.error).toBeInstanceOf(BadRequestError)
    expect(outcome.error.message).toBe('Esta cuenta debe 50.00. Un cobro en $0 sólo cierra cuentas cortesiadas al 100%.')
    expect(outcome.value).toBeUndefined()
    expect(await snapshot(o.id)).toEqual(committed)
    expect(await prisma.payment.count({ where: { venueId, orderId: o.id } })).toBe(0)
    expect(await prisma.venueTransaction.count({ where: { venueId, payment: { orderId: o.id } } })).toBe(0)
    expect(await prisma.paymentAllocation.count({ where: { orderId: o.id } })).toBe(0)
    expect(await prisma.paymentEffect.count({ where: { orderId: o.id } })).toBe(0)
    expect(receipt).not.toHaveBeenCalled()
  })

  it('payCashOrder rejects an already outstanding balance before financial effects', async () => {
    const o = await newOrder()
    const before = await snapshot(o.id)

    await expect(
      payCashOrder(venueId, o.id, { amount: 0, tip: 0, staffId, idempotencyKey: randomUUID(), isOfflineReplay: true }),
    ).rejects.toThrow('Esta cuenta debe 150.00.')

    expect(await snapshot(o.id)).toEqual(before)
    expect(await prisma.payment.count({ where: { venueId, orderId: o.id } })).toBe(0)
    expect(await prisma.paymentAllocation.count({ where: { orderId: o.id } })).toBe(0)
  })
})

describe('the sync reducer classifies the locked writers as before', () => {
  beforeEach(() => {
    jest.spyOn(featureAccess, 'hasFeatureAccess').mockResolvedValue({ hasAccess: true } as any)
    // hz:5bda0b30:D3: la ronda con combos entra a `addItemsToOrder`, que vuelve a pedir mesas y combos con la regla del plan.
    jest.spyOn(basePlan, 'venueHasFeatureAccess').mockResolvedValue(true)
    jest.spyOn(tableOwnership, 'isTableOwnershipEnforced').mockResolvedValue(false)
  })
  const replay = (intent: { id: string; seq?: number; type: any; payload: Record<string, unknown> }) =>
    processIntents({ venueId, staffId, deviceId: 't4-device', intents: [intent], authorizeIntent: () => true })
  const persisted = (id: string) => prisma.posSyncIntent.findUnique({ where: { venueId_idempotencyKey: { venueId, idempotencyKey: id } } })

  it.each([
    [
      'ADD_ITEMS promotion',
      (o: Fixture) => ({
        type: 'ADD_ITEMS' as const,
        payload: { orderId: o.id, items: [{ promotionRef: { promotionId, promotionInstanceId: randomUUID(), selections } }] },
      }),
      'A una cuenta ya pagada no se le pueden agregar promociones.',
    ],
    [
      'APPLY_DISCOUNT',
      (o: Fixture) => ({ type: 'APPLY_DISCOUNT' as const, payload: { orderId: o.id, discountId } }),
      'No se puede descontar una orden ya pagada',
    ],
    [
      'SPLIT_ORDER',
      (o: Fixture) => ({ type: 'SPLIT_ORDER' as const, payload: { orderId: o.id, itemRefs: [o.items[1]] } }),
      'No se puede separar una cuenta ya pagada',
    ],
  ] as const)('%s preserves transient FIFO and stable PAID quarantine under the lock', async (label, build, message) => {
    const o = await newOrder()
    const id = randomUUID()
    const intent = { id, ...build(o), ...(label === 'SPLIT_ORDER' ? { seq: 1 } : {}) }
    const followingOrder = label === 'SPLIT_ORDER' ? await newOrder() : undefined
    const followingBefore = followingOrder ? await state(followingOrder) : undefined
    const before = await state(o)
    const followingId = randomUUID()
    const followingIntent = followingOrder
      ? { id: followingId, seq: 2, type: 'APPLY_DISCOUNT' as const, payload: { orderId: followingOrder.id, discountId } }
      : undefined
    const audit = label === 'SPLIT_ORDER' ? jest.spyOn(activityLog, 'logAction') : undefined
    const publication = label === 'SPLIT_ORDER' ? jest.spyOn(socketManager, 'getBroadcastingService') : undefined
    const auditCallsBefore = audit?.mock.calls.length
    const publicationCallsBefore = publication?.mock.calls.length
    const outcome = await whileFiscalHolds(
      o.id,
      tx => tx.order.update({ where: { id: o.id }, data: { paymentStatus: 'PAID', paidAmount: 150, remainingBalance: 0 } }),
      () =>
        followingOrder
          ? processIntents({
              venueId,
              staffId,
              deviceId: 't4-device',
              authorizeIntent: () => true,
              intents: [intent, followingIntent!],
            })
          : replay(intent),
    )
    expect(outcome.error).toBeUndefined()
    if (followingOrder) {
      expect(outcome.value).toEqual([
        { id, status: 'RETRY', errorCode: 'ORDER_TABLE_TOPOLOGY_CHANGED', message: 'ORDER_TABLE_TOPOLOGY_CHANGED' },
      ])
      expect(await persisted(id)).toBeNull()
      expect(await persisted(followingId)).toBeNull()
      const paidState = { ...before, order: { ...before.order, paymentStatus: 'PAID' as const, paid: 150, remaining: 0 } }
      expect(await state(o)).toEqual(paidState)
      expect(await state(followingOrder)).toEqual(followingBefore)
      expect(audit!.mock.calls).toHaveLength(auditCallsBefore!)
      expect(publication!.mock.calls).toHaveLength(publicationCallsBefore!)
      const stable = await replay(intent)
      expect(stable).toEqual([{ id, status: 'REJECTED', errorCode: 'BUSINESS_RULE', message }])
      expect(await persisted(id)).toMatchObject({ status: 'REJECTED', errorCode: 'BUSINESS_RULE', resultJson: null })
      expect(await state(o)).toEqual(paidState)
      expect(await state(followingOrder)).toEqual(followingBefore)
      expect(await persisted(followingId)).toBeNull()
      expect(audit!.mock.calls).toHaveLength(auditCallsBefore!)
      expect(publication!.mock.calls).toHaveLength(publicationCallsBefore!)
      // Control proves that this follower was valid and would have an observable monetary effect if reached.
      const followingAck = await replay(followingIntent!)
      expect(followingAck).toEqual([expect.objectContaining({ id: followingId, status: 'ACKED' })])
      expect(await persisted(followingId)).toMatchObject({ status: 'ACKED' })
      expect((await state(followingOrder)).order.discounts).toHaveLength(1)
      expect((await state(followingOrder)).order.total).toBeLessThan(followingBefore!.order.total)
    } else {
      expect(outcome.value).toEqual([expect.objectContaining({ id, status: 'REJECTED', errorCode: 'BUSINESS_RULE', message })])
      expect(await persisted(id)).toMatchObject({ status: 'REJECTED' })
    }
    expect(await snapshot(o.id)).toMatchObject({ discounts: [], promotions: [], items: [{}, {}] })
  })

  // 🔴 hz:6d7988af:D3: el POST del descuento entró y la respuesta se perdió; la tablet lo reenvía por la cola. Antes: 400 «ya aplicado»
  // → REJECTED → franja «1 operación necesita revisión» que no se iba. Ahora ACKED, sin fila nueva ni uso nuevo; en línea sigue el 400.
  it('el reenvío por la cola de un descuento que YA entró es ACKED: una fila, un uso, sin bitácora nueva; un segundo toque en línea sigue en 400', async () => {
    const o = await newOrder()
    const usos = async () =>
      (await prisma.discount.findUniqueOrThrow({ where: { id: discountId }, select: { currentUses: true } })).currentUses
    const filas = () => prisma.orderDiscount.count({ where: { orderId: o.id, discountId } })
    const usosAntes = await usos()
    await applyOrderDiscount(venueId, o.id, discountId, staffId) // la respuesta "se pierde"
    expect(await filas()).toBe(1)
    expect(await usos()).toBe(usosAntes + 1)
    const despuesDelPost = await state(o)
    const audit = jest.spyOn(activityLog, 'logAction')
    const auditAntes = audit.mock.calls.length

    const id = randomUUID()
    const acks = await replay({ id, type: 'APPLY_DISCOUNT', payload: { orderId: o.id, discountId } })

    expect(acks).toEqual([{ id, status: 'ACKED', result: { orderId: o.id, version: expect.any(Number) } }])
    expect(await persisted(id)).toMatchObject({ status: 'ACKED' })
    expect(await filas()).toBe(1)
    expect(await usos()).toBe(usosAntes + 1)
    expect(await state(o)).toEqual(despuesDelPost)
    expect(audit.mock.calls).toHaveLength(auditAntes)

    await expect(applyOrderDiscount(venueId, o.id, discountId, staffId)).rejects.toMatchObject({
      statusCode: 400,
      message: 'Ese descuento ya está aplicado a la cuenta',
      code: 'DESCUENTO_YA_APLICADO',
    })
    expect(await filas()).toBe(1)
    expect(await usos()).toBe(usosAntes + 1)
  })

  // hz:95925cb6:D15: la misma respuesta perdida con «Cortesía en la cuenta». Antes: REJECTED «La cuenta no tiene productos por dar de
  // cortesía» y la franja «1 operación necesita revisión», aunque la cuenta ya estaba en $0.
  it('🔴 el reenvío por la cola de una «Cortesía en la cuenta» que YA entró es ACKED, sin escribir nada; una cuenta sin productos sigue REJECTED', async () => {
    const o = await newOrder()
    await compWholeOrder({ venueId, orderId: o.id, reason: 'Amigos y familia', staffId }) // la respuesta "se pierde"
    const despuesDelPost = await state(o)
    const audit = jest.spyOn(activityLog, 'logAction')
    const auditAntes = audit.mock.calls.length

    const id = randomUUID()
    const acks = await replay({ id, type: 'COMP_ORDER', payload: { orderId: o.id, reason: 'Amigos y familia' } })

    expect(acks).toEqual([{ id, status: 'ACKED', result: { orderId: o.id, version: expect.any(Number) } }])
    expect(await persisted(id)).toMatchObject({ status: 'ACKED' })
    expect(await state(o)).toEqual(despuesDelPost)
    expect(audit.mock.calls).toHaveLength(auditAntes)

    // En línea, quien lo toca otra vez sigue viendo el 400 con su texto.
    await expect(compWholeOrder({ venueId, orderId: o.id, reason: 'x', staffId })).rejects.toMatchObject({
      statusCode: 400,
      message: 'La cuenta no tiene productos por dar de cortesía',
    })

    const vacia = await prisma.order.create({ data: { venueId, orderNumber: randomUUID(), subtotal: 0, taxAmount: 0, total: 0 } })
    const [rechazo] = await replay({ id: randomUUID(), type: 'COMP_ORDER', payload: { orderId: vacia.id, reason: 'x' } })
    expect(rechazo).toMatchObject({ status: 'REJECTED', message: 'La cuenta no tiene productos por dar de cortesía' })
  })

  // Codex r1 #1 y r2 #3: algo ya regalado y el platillo separado a otro folio mientras la cortesía esperaba en la cola. Nunca entró.
  it.each([
    ['con otro motivo', 'Otro', false],
    ['con el mismo motivo, y a la cuenta le separaron productos', 'x', true],
  ])('🔴 una cortesía vieja %s NO hace pasar por hecha una «Cortesía en la cuenta» que nunca entró', async (_caso, motivo, separada) => {
    const o = await newOrder()
    await prisma.orderItem.updateMany({ where: { orderId: o.id }, data: { isCortesia: true, cortesiaReason: motivo, total: 0 } })
    // La bitácora se apaga en estas pruebas: es la fila que deja `splitOrderItems`.
    if (separada) await prisma.activityLog.create({ data: { venueId, action: 'ORDER_SPLIT', entity: 'Order', entityId: o.id } })
    const [ack] = await replay({ id: randomUUID(), type: 'COMP_ORDER', payload: { orderId: o.id, reason: 'x' } })
    expect(ack).toMatchObject({ status: 'REJECTED', message: 'La cuenta no tiene productos por dar de cortesía' })
  })

  // 🔴 hz:b7db38c8:D1: la misma respuesta perdida con «Fusionar cuentas». La unión deja el origen cancelado y la repetición chocaba con su
  // propio cambio (409 ORDER_MOVED → «1 operación necesita revisión»). Ahora el POST y la cola de ese toque comparten recibo.
  describe('hz:b7db38c8:D1 · una unión por toque', () => {
    const cuerpo = (origen: string) => ({
      sourceOrderId: origen,
      porCuenta: true,
      esperado: { destino: { tableId: null }, origenes: [{ orderId: origen, tableId: null }] },
    })
    // Las dos rutas reales: la del POS y la de la TPV. La cola de estas pruebas encola como la TPV (`t4-device` es su serial).
    const post = async (ruta: typeof unirEnElPos | typeof unirEnLaTpv, destino: string, origen: string, llave: string) => {
      let status = 200
      let body: any
      const res: any = { status: (c: number) => ((status = c), res), json: (b: unknown) => ((body = b), res) }
      const httpOperation = { version: 1, id: llave, deviceId: uuidDeLaTpv('t4-device') }
      const req: any = {
        params: { venueId, orderId: destino },
        body: { ...cuerpo(origen), httpOperation },
        authContext: { userId: staffId },
      }
      await ruta(req, res, (e: unknown) => {
        throw e
      })
      return { status, body }
    }
    const union = (llave: string, destino: string, origen: string) => ({
      id: llave,
      type: 'MERGE_ORDERS' as const,
      payload: { orderId: destino, ...cuerpo(origen) },
    })
    const hecha = (llave: string, destino: string, origen: string) => [
      { id: llave, status: 'ACKED', result: { orderId: destino, mergedFromOrderId: origen, version: expect.any(Number) } },
    ]
    const renglones = async (...ids: string[]) => Promise.all(ids.map(orderId => prisma.orderItem.count({ where: { orderId } })))
    const otraCajaUne = (destino: string, origen: string) => mergeOrders(venueId, destino, origen, staffId)

    it.each([
      ['POS', unirEnElPos, false],
      ['TPV', unirEnLaTpv, false],
      ['POS, los dos a la vez', unirEnElPos, true],
      ['TPV, los dos a la vez', unirEnLaTpv, true],
    ])('🔴 %s: el reenvío de una unión que YA entró es ACKED, sin escribir otra vez', async (_caso, ruta, aLaVez) => {
      const [destino, origen] = [await newOrder(), await newOrder()]
      const llave = randomUUID()
      const audit = jest.spyOn(activityLog, 'logAction')
      const desde = audit.mock.calls.length
      let acks: Awaited<ReturnType<typeof replay>>
      if (aLaVez) {
        const [r, a] = await Promise.all([post(ruta, destino.id, origen.id, llave), replay(union(llave, destino.id, origen.id))])
        expect(r.status).toBe(200)
        acks = a
      } else {
        expect(await post(ruta, destino.id, origen.id, llave)).toMatchObject({
          status: 200,
          body: { success: true, data: { merged: { id: origen.id }, tableFreed: false }, httpOperation: { outcome: 'APPLIED' } },
        })
        const antes = [await state(destino), await state(origen)]
        acks = await replay(union(llave, destino.id, origen.id))
        expect([await state(destino), await state(origen)]).toEqual(antes)
      }
      expect(acks).toEqual(hecha(llave, destino.id, origen.id))
      expect(await renglones(destino.id, origen.id)).toEqual([4, 0])
      expect(audit.mock.calls.slice(desde).filter(([a]) => a.action === 'ORDERS_MERGED')).toHaveLength(1)
    })

    it('🔴 aunque a ese aparato le hayan rechazado algo de OTRA mesa, y la cuenta destino ya se haya cobrado, el reenvío es ACKED', async () => {
      const [destino, origen, otra] = [await newOrder(), await newOrder(), await newOrder()]
      const llave = randomUUID()
      await post(unirEnElPos, destino.id, origen.id, llave)
      await prisma.order.update({ where: { id: otra.id }, data: { status: 'CANCELLED' } })
      const ronda = { type: 'ADD_ITEMS', payload: { orderId: otra.id, items: [{ productId: productA, quantity: 1 }] } }
      expect(await replay({ id: randomUUID(), ...ronda })).toMatchObject([{ status: 'REJECTED' }])
      await prisma.order.update({ where: { id: destino.id }, data: { paymentStatus: 'PAID', status: 'COMPLETED' } })
      expect(await replay(union(llave, destino.id, origen.id))).toEqual(hecha(llave, destino.id, origen.id))
    })

    // Codex r4 #3: la TPV no manda `porCuenta`; unir una ficha con dos cuentas se rechaza, y ese toque ya no vuelve a decidir.
    it('una ficha con dos cuentas, sin porCuenta: el rechazo se guarda y el reenvío dice lo mismo aunque la ficha ya tenga una', async () => {
      const ficha = await prisma.table.create({
        data: { venueId, number: randomUUID(), capacity: 1, qrCode: randomUUID(), isTabSlot: true },
      })
      const [destino, origen, otra] = [await newOrder(), await newOrder(), await newOrder()]
      await prisma.order.updateMany({ where: { id: { in: [origen.id, otra.id] } }, data: { tableId: ficha.id } })
      const llave = randomUUID()
      const operation = { version: 1 as const, id: llave, deviceId: uuidDeLaTpv('t4-device') }
      const unir = { porCuenta: false }
      const { reply } = await unirCuentasConRecibo({ venueId, orderId: destino.id, sourceOrderId: origen.id, staffId, unir, operation })
      expect(reply).toMatchObject({ envelope: { outcome: 'REJECTED', rejection: { code: 'TAB_SLOT_MERGE_NEEDS_UPDATE' } } })
      await prisma.order.update({ where: { id: otra.id }, data: { status: 'CANCELLED' } })
      const payload = { orderId: destino.id, sourceOrderId: origen.id }
      expect(await replay({ id: llave, type: 'MERGE_ORDERS', payload })).toMatchObject([
        { status: 'REJECTED', errorCode: 'TAB_SLOT_MERGE_NEEDS_UPDATE' },
      ])
      expect(await renglones(destino.id, origen.id)).toEqual([2, 2])
    })

    // Codex r3 #4: «Cambiar usuario» (o le quitaron el permiso) con la unión en duda.
    it.each([
      ['con otra persona en sesión', 'ACTOR_MISMATCH', 'otra-persona', true],
      ['sin el permiso de hoy', 'PERMISSION_DENIED', undefined, false],
    ])('🔴 la unión YA entró y la cola la reenvía %s: es ACKED; si no entró, %s', async (_caso, codigo, autor, permitido) => {
      const [destino, origen, tercera] = [await newOrder(), await newOrder(), await newOrder()]
      const llave = randomUUID()
      await post(unirEnElPos, destino.id, origen.id, llave)
      const reenviar = (id: string, source: string) =>
        processIntents({
          venueId,
          staffId,
          deviceId: 't4-device',
          intents: [{ ...union(id, destino.id, source), staffId: autor ?? staffId }],
          authorizeIntent: () => permitido,
        })
      expect(await reenviar(llave, origen.id)).toEqual(hecha(llave, destino.id, origen.id))
      expect(await reenviar(randomUUID(), tercera.id)).toMatchObject([{ status: 'REJECTED', errorCode: codigo }])
      expect(await renglones(destino.id, origen.id, tercera.id)).toEqual([4, 0, 2])
    })

    it.each(['las mismas dos cuentas las unió otra caja', 'otra caja unió el origen a OTRA cuenta', 'otra caja canceló el origen'])(
      '🔴 si %s, este toque no entró: sigue por revisar y no escribe nada',
      async caso => {
        const [destino, origen] = [await newOrder(), await newOrder()]
        if (caso.startsWith('las mismas')) await otraCajaUne(destino.id, origen.id)
        else if (caso.includes('OTRA')) await otraCajaUne((await newOrder()).id, origen.id)
        else await prisma.order.update({ where: { id: origen.id }, data: { status: 'CANCELLED' } })
        const antes = await state(destino)
        const llave = randomUUID()
        expect(await replay(union(llave, destino.id, origen.id))).toMatchObject([{ status: 'REJECTED', errorCode: 'ORDER_MOVED' }])
        expect(await state(destino)).toEqual(antes)
      },
    )

    it('🔴 el SERVIDOR guardó la unión y se reinició antes del acuse: se retoma y es ACKED (antes, OUTCOME_UNKNOWN por revisar)', async () => {
      const [destino, origen] = [await newOrder(), await newOrder()]
      const llave = randomUUID()
      jest.spyOn(prisma.posSyncIntent, 'updateMany').mockRejectedValueOnce(new Error('se cayó antes del acuse'))
      await replay(union(llave, destino.id, origen.id))
      expect(await persisted(llave)).toMatchObject({ status: 'PROCESSING' })
      await prisma.posSyncIntent.updateMany({
        where: { venueId, idempotencyKey: llave },
        data: { createdAt: new Date(Date.now() - 6 * 60 * 1000) },
      })
      expect(await replay(union(llave, destino.id, origen.id))).toMatchObject([{ status: 'ACKED' }])
      expect(await renglones(destino.id, origen.id)).toEqual([4, 0])
    })

    it('una cuenta que no existe en este negocio se rechaza (nunca RETRY, que frenaría la cola)', async () => {
      const destino = await newOrder()
      const sinEsperado = { id: randomUUID(), type: 'MERGE_ORDERS', payload: { orderId: destino.id, sourceOrderId: 'no-existe' } }
      expect(await replay(sinEsperado)).toMatchObject([{ status: 'REJECTED', message: 'Cuenta origen no encontrada' }])
    })

    it('la regla de propiedad de mesa aplica a quien encoló, sobre el origen y el destino; y no a una unión que ya entró', async () => {
      jest.spyOn(tableOwnership, 'isTableOwnershipEnforced').mockResolvedValue(true)
      jest.spyOn(tableOwnership, 'staffCanManageAllTables').mockResolvedValue(false)
      const otro = await prisma.staff.create({ data: { email: `${randomUUID()}@t.test`, firstName: 'Otro', lastName: 'Mesero' } })
      const mesa = await prisma.table.create({ data: { venueId, number: randomUUID(), capacity: 4, qrCode: randomUUID() } })
      const [destino, origen] = [await newOrder(), await newOrder()]
      const ajena = (id: string) => prisma.order.update({ where: { id }, data: { tableId: mesa.id, servedById: otro.id } })
      await ajena(origen.id)
      const sinEsperado = (id: string) => ({
        id,
        type: 'MERGE_ORDERS',
        payload: { orderId: destino.id, sourceOrderId: origen.id, porCuenta: true },
      })
      expect(await replay(sinEsperado(randomUUID()))).toMatchObject([
        { status: 'REJECTED', errorCode: 'TABLE_OWNED_BY_OTHER', message: 'Solo Otro Mesero puede modificar esta mesa' },
      ])
      expect(await renglones(destino.id, origen.id)).toEqual([2, 2])
    })

    it('🔴 D2: el detalle de la cuenta dice qué cuentas se juntaron en ella, también en cadena; las demás, vacío', async () => {
      const [a, b, c, suelta] = [await newOrder(), await newOrder(), await newOrder(), await newOrder()]
      await otraCajaUne(b.id, a.id)
      await otraCajaUne(c.id, b.id)
      expect((await getOrder(venueId, c.id)).cuentasUnidas.sort()).toEqual([a.id, b.id].sort())
      expect((await getOrder(venueId, suelta.id)).cuentasUnidas).toEqual([])
    })
  })

  // hz:6d7988af:D3 (Codex r1 #1): la TPV aplica en línea, por su propia ruta, un descuento POR PRODUCTO; se pierde la respuesta y lo
  // reenvía por la cola. Antes: rechazo del alcance («Solo descuentos de orden…») → franja. Ahora ACKED, sin fila ni bitácora nuevas.
  it('el reenvío por la cola de un descuento por producto que la TPV YA aplicó es ACKED, sin fila nueva', async () => {
    const o = await newOrder()
    const itemId = (
      await prisma.discount.create({
        data: { venueId, name: 'Diez en plato', type: 'PERCENTAGE', value: 10, scope: 'ITEM', targetItemIds: [productA] },
      })
    ).id
    const sv = await prisma.staffVenue.findFirstOrThrow({ where: { venueId, staffId }, select: { id: true } })
    const filas = () => prisma.orderDiscount.count({ where: { orderId: o.id, discountId: itemId } })
    const aplicado = await applyPredefinedDiscount(venueId, o.id, itemId, sv.id) // la respuesta "se pierde"
    expect(aplicado).toMatchObject({ success: true })
    expect(await filas()).toBe(1)
    const despuesDelPost = await state(o)
    const audit = jest.spyOn(activityLog, 'logAction')
    const auditAntes = audit.mock.calls.length

    const id = randomUUID()
    const acks = await replay({ id, type: 'APPLY_DISCOUNT', payload: { orderId: o.id, discountId: itemId } })

    expect(acks).toEqual([{ id, status: 'ACKED', result: { orderId: o.id, version: expect.any(Number) } }])
    expect(await filas()).toBe(1)
    expect(await state(o)).toEqual(despuesDelPost)
    expect(audit.mock.calls).toHaveLength(auditAntes)
  })

  // hz:6d7988af:D3 (Codex r1 #2): la fila del descuento quedó en $0 (el recálculo la dejó sin nada que descontar). Un toque más no
  // rebaja nada: el reenvío sigue en revisión, como antes del arreglo, y no escribe nada.
  it('el reenvío de un descuento cuya fila quedó en $0 sigue REJECTED («ya aplicado»), sin escribir nada', async () => {
    const o = await newOrder()
    await prisma.orderDiscount.create({ data: { orderId: o.id, discountId, type: 'PERCENTAGE', name: 'Diez', value: 10, amount: 0 } })
    const before = await state(o)

    const id = randomUUID()
    const acks = await replay({ id, type: 'APPLY_DISCOUNT', payload: { orderId: o.id, discountId } })

    expect(acks).toEqual([expect.objectContaining({ id, status: 'REJECTED', message: 'Ese descuento ya está aplicado a la cuenta' })])
    expect(await persisted(id)).toMatchObject({ status: 'REJECTED' })
    expect(await state(o)).toEqual(before)
  })

  // 🔴 hz:6d7988af:D4: el gemelo de D3 con el cargo por servicio. El MESERO lo pone, el POST entra y se pierde la respuesta; la tablet
  // lo reenvía por la cola. Antes: 400 «ya aplicado» → REJECTED → franja «1 operación necesita revisión». Ahora ACKED, sin escribir.
  describe('hz:6d7988af:D4 · reenvío por la cola de un cargo por servicio que YA entró', () => {
    let cargoId: string
    beforeAll(async () => {
      cargoId = (await prisma.serviceCharge.create({ data: { venueId, name: 'Servicio 10%', type: 'PERCENTAGE', value: 10 } })).id
    })
    const filas = (orderId: string) =>
      prisma.orderServiceCharge.findMany({ where: { orderId }, select: { id: true, amount: true, isAutomatic: true }, take: 10 })
    const cuenta = (orderId: string) =>
      prisma.order.findUniqueOrThrow({
        where: { id: orderId },
        select: { serviceChargeAmount: true, total: true, remainingBalance: true, version: true, paymentStatus: true },
      })
    const reenvio = (orderId: string) => {
      const id = randomUUID()
      return replay({ id, type: 'APPLY_SERVICE_CHARGE', payload: { orderId, serviceChargeId: cargoId } }).then(acks => ({ id, acks }))
    }

    it('el reenvío es ACKED: una fila, mismos totales, sin bitácora nueva; un segundo toque en línea sigue en 400', async () => {
      const o = await newOrder()
      await applyServiceCharge(venueId, o.id, cargoId, staffId) // la respuesta "se pierde"
      const filasAntes = await filas(o.id)
      expect(filasAntes).toEqual([expect.objectContaining({ isAutomatic: false })])
      expect(Number(filasAntes[0].amount)).toBe(15)
      const antes = await cuenta(o.id)
      const audit = jest.spyOn(activityLog, 'logAction')
      const auditAntes = audit.mock.calls.length

      const { id, acks } = await reenvio(o.id)

      expect(acks).toEqual([{ id, status: 'ACKED', result: { orderId: o.id, version: expect.any(Number) } }])
      expect(await persisted(id)).toMatchObject({ status: 'ACKED' })
      expect(await filas(o.id)).toEqual(filasAntes)
      expect(await cuenta(o.id)).toEqual(antes)
      expect(audit.mock.calls).toHaveLength(auditAntes)

      await expect(applyServiceCharge(venueId, o.id, cargoId, staffId)).rejects.toMatchObject({
        statusCode: 400,
        message: 'Ese cobro ya está aplicado a la cuenta',
      })
      expect(await filas(o.id)).toEqual(filasAntes)
    })

    it('si la cuenta se cobró antes del reenvío, sigue ACKED (el cargo quedó y se cobró); sin ese cargo, sigue en revisión', async () => {
      const o = await newOrder()
      await applyServiceCharge(venueId, o.id, cargoId, staffId)
      await prisma.order.update({ where: { id: o.id }, data: { paymentStatus: 'PAID', paidAmount: 165, remainingBalance: 0 } })
      const antes = await cuenta(o.id)

      const conCargo = await reenvio(o.id)

      expect(conCargo.acks).toEqual([{ id: conCargo.id, status: 'ACKED', result: { orderId: o.id, version: expect.any(Number) } }])
      expect(await filas(o.id)).toHaveLength(1)
      expect(await cuenta(o.id)).toEqual(antes)

      const sinCargo = await newOrder()
      await prisma.order.update({ where: { id: sinCargo.id }, data: { paymentStatus: 'PAID', paidAmount: 150, remainingBalance: 0 } })

      const rechazo = await reenvio(sinCargo.id)

      expect(rechazo.acks).toEqual([
        expect.objectContaining({ id: rechazo.id, status: 'REJECTED', message: 'No se puede modificar una orden ya pagada' }),
      ])
      expect(await filas(sinCargo.id)).toHaveLength(0)
    })

    it('una cuenta anulada sigue en revisión aunque traiga el cargo (Codex r1 #1)', async () => {
      const o = await newOrder()
      await applyServiceCharge(venueId, o.id, cargoId, staffId)
      await prisma.order.update({ where: { id: o.id }, data: { status: 'CANCELLED' } })
      const antes = await filas(o.id)

      const { id, acks } = await reenvio(o.id)

      expect(acks).toEqual([expect.objectContaining({ id, status: 'REJECTED', errorCode: 'ORDER_CANCELLED_NO_EDIT' })])
      expect(await filas(o.id)).toEqual(antes)
    })

    it('una anulación en curso, con el candado de la cuenta tomado, termina antes de la pregunta: el reenvío espera y sigue en revisión (Codex r2 #1)', async () => {
      const o = await newOrder()
      await applyServiceCharge(venueId, o.id, cargoId, staffId)
      let soltar!: () => void
      let tomado!: () => void
      const candadoTomado = new Promise<void>(r => (tomado = r))
      const anulacion = prisma.$transaction(
        async tx => {
          await bloquearCuentaParaEditar(tx, { venueId, orderId: o.id })
          await tx.order.update({ where: { id: o.id }, data: { status: 'CANCELLED' } })
          tomado()
          await new Promise<void>(r => (soltar = r))
        },
        { timeout: 20_000 },
      )
      await candadoTomado
      let terminado = false
      const enCurso = reenvio(o.id).finally(() => (terminado = true))
      await new Promise(r => setTimeout(r, 1_000))
      // Sin el candado, la pregunta leía la cuenta todavía abierta con el cargo y contestaba ACKED sin esperar.
      expect(terminado).toBe(false)
      soltar()
      await anulacion

      const { id, acks } = await enCurso

      expect(acks).toEqual([expect.objectContaining({ id, status: 'REJECTED', errorCode: 'ORDER_CANCELLED_NO_EDIT' })])
    })

    // 🔴 Un registro por toque (founder, 6-dic: «Que dice la regla del mercado» ⇒ B; como Stripe y la API de Square). El POST del cargo
    // viaja con `httpOperation.id` = el id del intent (como lo manda la tablet) y, si falla por red, la tablet encola el intent con ESE
    // id. Los dos pasan por el MISMO recibo `http:v1:<id>`: el primero que llega aplica y guarda su desenlace; el otro recibe ese mismo
    // desenlace. El POST usa el controlador real (`aplicarCargoConLlave`, el de las rutas del POS y de la TPV). La cola de estas pruebas
    // encola como la TPV (`t4-device` es su serial), así que la llave lleva el UUID de ese serial (Codex r4 #3).
    const postConLlave = async (orderId: string, opciones: { id?: string; deviceId?: string; outcome?: 'APPLIED' | 'REJECTED' } = {}) => {
      const operation = { version: 1 as const, id: opciones.id ?? randomUUID(), deviceId: opciones.deviceId ?? uuidDeLaTpv('t4-device') }
      let status = 0
      let body: any
      const res: any = {
        status: (c: number) => ((status = c), res),
        json: (b: unknown) => ((body = b), res),
      }
      await aplicarCargoConLlave(res, { venueId, orderId, serviceChargeId: cargoId, staffId, operation })
      expect({ status, outcome: body?.httpOperation?.outcome }).toEqual({
        status: (opciones.outcome ?? 'APPLIED') === 'APPLIED' ? 200 : 400,
        outcome: opciones.outcome ?? 'APPLIED',
      })
      return operation.id
    }
    const replayDesde = (deviceId: string, intent: { id: string; type: any; payload: Record<string, unknown> }) =>
      processIntents({ venueId, staffId, deviceId, intents: [intent], authorizeIntent: () => true })
    const reenvioCon = (llave: string, orderId: string) =>
      replay({ id: llave, type: 'APPLY_SERVICE_CHARGE', payload: { orderId, serviceChargeId: cargoId } })
    const recibos = (llave: string) => prisma.posSyncIntent.count({ where: { venueId, idempotencyKey: `http:v1:${llave}` } })
    const bitacorasDelCargo = (desde: number) =>
      (jest.mocked(activityLog.logAction).mock?.calls ?? [])
        .slice(desde)
        .filter(([a]) => (a as any)?.action === 'ORDER_SERVICE_CHARGE_APPLIED')

    it('🔴 ANDROID: la cola y la llave traen el MISMO UUID del aparato ⇒ el reenvío tras «Quitar» es ACKED y el cargo no regresa', async () => {
      const o = await newOrder()
      const aparato = randomUUID()
      const llave = await postConLlave(o.id, { deviceId: aparato })
      const [fila] = await filas(o.id)
      await removeServiceCharge(venueId, o.id, fila.id, staffId)
      const antes = await cuenta(o.id)

      const acks = await replayDesde(aparato, {
        id: llave,
        type: 'APPLY_SERVICE_CHARGE',
        payload: { orderId: o.id, serviceChargeId: cargoId },
      })

      expect(acks).toEqual([{ id: llave, status: 'ACKED', result: { orderId: o.id, version: antes.version } }])
      expect(await filas(o.id)).toHaveLength(0)
      expect(await recibos(llave)).toBe(1)
    })

    it('🔴 Codex r4 #1: la cola leyó «sin recibo» justo antes de que el POST entrara; el POST entra y la CAJERA lo quita ⇒ el cargo NO regresa', async () => {
      const o = await newOrder()
      const llave = randomUUID()
      // La cola se detiene después de su PRIMERA lectura del recibo, que todavía no ve nada.
      let seguir!: () => void
      let leyo!: () => void
      const yaLeyo = new Promise<void>(r => (leyo = r))
      const detenida = new Promise<void>(r => (seguir = r))
      const original = prisma.posSyncIntent.findUnique.bind(prisma.posSyncIntent)
      const espia = jest.spyOn(prisma.posSyncIntent, 'findUnique').mockImplementation((async (args: any) => {
        const fila = await original(args)
        if (args?.where?.venueId_idempotencyKey?.idempotencyKey === `http:v1:${llave}`) {
          espia.mockRestore()
          leyo()
          await detenida
        }
        return fila
      }) as any)
      const enCola = reenvioCon(llave, o.id)
      await yaLeyo
      // Mientras, el POST de ese mismo toque entra (aparta el recibo y aplica) y la CAJERA quita el cargo.
      await postConLlave(o.id, { id: llave })
      const [fila] = await filas(o.id)
      await removeServiceCharge(venueId, o.id, fila.id, staffId)
      seguir()

      const acks = await enCola

      // La cola choca con el recibo que ya apartó el POST y recibe su desenlace: no vuelve a escribir.
      expect(acks).toEqual([{ id: llave, status: 'ACKED', result: { orderId: o.id, version: expect.any(Number) } }])
      expect(await filas(o.id)).toHaveLength(0)
      expect(Number((await cuenta(o.id)).serviceChargeAmount)).toBe(0)
      expect(await recibos(llave)).toBe(1)
    })

    it('🔴 Codex r5 #1: la cola pone el cargo primero, la CAJERA lo quita y llega el POST atrasado de ese toque ⇒ el POST no lo vuelve a poner', async () => {
      const o = await newOrder()
      const llave = randomUUID()
      const acks = await reenvioCon(llave, o.id)
      expect(acks).toEqual([expect.objectContaining({ id: llave, status: 'ACKED' })])
      const [fila] = await filas(o.id)
      await removeServiceCharge(venueId, o.id, fila.id, staffId)
      const audit = jest.spyOn(activityLog, 'logAction')
      const auditAntes = audit.mock.calls.length

      await postConLlave(o.id, { id: llave }) // contesta «aplicado»: el desenlace del recibo que apartó la cola

      expect(await filas(o.id)).toHaveLength(0)
      expect(Number((await cuenta(o.id)).serviceChargeAmount)).toBe(0)
      expect(bitacorasDelCargo(auditAntes)).toHaveLength(0)
      expect(await recibos(llave)).toBe(1)
    })

    it('Codex r5 #1 (control): un POST con OTRA llave tras el retiro sí vuelve a poner el cargo (es otro toque)', async () => {
      const o = await newOrder()
      await reenvioCon(randomUUID(), o.id)
      const [fila] = await filas(o.id)
      await removeServiceCharge(venueId, o.id, fila.id, staffId)

      await postConLlave(o.id)

      expect(await filas(o.id)).toHaveLength(1)
    })

    it('🔴 B: el POST y el reenvío del MISMO toque llegan a la vez ⇒ un solo cargo, un solo recibo y una sola bitácora; los dos dicen «aplicado»', async () => {
      const o = await newOrder()
      const llave = randomUUID()
      const audit = jest.spyOn(activityLog, 'logAction')
      const auditAntes = audit.mock.calls.length

      const [, acks] = await Promise.all([postConLlave(o.id, { id: llave }), reenvioCon(llave, o.id)])

      expect(acks).toEqual([expect.objectContaining({ id: llave, status: 'ACKED' })])
      expect(await filas(o.id)).toHaveLength(1)
      expect(await recibos(llave)).toBe(1)
      expect(bitacorasDelCargo(auditAntes)).toHaveLength(1)
    })

    it('🔴 B (Codex r6 #4): la cola rechazó el toque (cuenta cobrada) y luego llega el POST atrasado con la cuenta ya abierta ⇒ el MISMO rechazo, sin cargo', async () => {
      const o = await newOrder()
      await prisma.order.update({ where: { id: o.id }, data: { paymentStatus: 'PAID', paidAmount: 150, remainingBalance: 0 } })
      const llave = randomUUID()
      const acks = await reenvioCon(llave, o.id)
      expect(acks).toEqual([
        expect.objectContaining({ id: llave, status: 'REJECTED', message: 'No se puede modificar una orden ya pagada' }),
      ])
      // Si el POST de ese toque decidiera otra vez, ahora sí lo pondría: la cuenta volvió a estar abierta.
      await prisma.order.update({ where: { id: o.id }, data: { paymentStatus: 'PENDING', paidAmount: 0, remainingBalance: 150 } })

      await postConLlave(o.id, { id: llave, outcome: 'REJECTED' })

      expect(await filas(o.id)).toHaveLength(0)
      expect(await recibos(llave)).toBe(1)
    })

    it('🔴 B (Codex r5 #3 y r6 #1): la cola puso el cargo y se cayó antes de su acuse; la CAJERA lo quita ⇒ al retomar contesta el recibo y no lo vuelve a poner', async () => {
      const o = await newOrder()
      const llave = randomUUID()
      await reenvioCon(llave, o.id)
      const fila = await persisted(llave)
      expect(fila).toMatchObject({ status: 'ACKED' })
      // Se simula la caída después del commit del cargo: la reserva de la cola quedó abierta, como nace (retomable, sin huella).
      await prisma.posSyncIntent.update({
        where: { id: fila!.id },
        data: {
          status: 'PROCESSING',
          errorCode: null,
          createdAt: new Date(Date.now() - 2 * 60 * 1000),
          resultJson: { protocolo: 'huella-v1', retomable: true },
        },
      })
      const [cargo] = await filas(o.id)
      await removeServiceCharge(venueId, o.id, cargo.id, staffId)
      const antes = await cuenta(o.id)

      const acks = await reenvioCon(llave, o.id)

      expect(acks).toEqual([{ id: llave, status: 'ACKED', result: { orderId: o.id, version: antes.version } }])
      expect(await persisted(llave)).toMatchObject({ status: 'ACKED' })
      expect(await filas(o.id)).toHaveLength(0)
      expect(await recibos(llave)).toBe(1)
    })

    it('🔴 Codex r4 #4: el POST entró y la reserva de la cola quedó huérfana (reinicio) ⇒ ACKED y la reserva se cierra, no «necesita revisión»', async () => {
      const o = await newOrder()
      const llave = await postConLlave(o.id)
      await prisma.posSyncIntent.create({
        data: {
          venueId,
          staffId,
          deviceId: 't4-device',
          idempotencyKey: llave,
          type: 'APPLY_SERVICE_CHARGE',
          status: 'PROCESSING',
          createdAt: new Date(Date.now() - 6 * 60 * 1000),
          resultJson: { protocolo: 'huella-v1', retomable: true },
        },
      })

      const acks = await reenvioCon(llave, o.id)

      expect(acks).toEqual([{ id: llave, status: 'ACKED', result: { orderId: o.id, version: expect.any(Number) } }])
      expect(await persisted(llave)).toMatchObject({ status: 'ACKED', errorCode: null })
      expect(await filas(o.id)).toHaveLength(1)
    })

    it('🔴 Codex r4 #2: el POST de ese toque fue RECHAZADO («ya está aplicado»), la CAJERA quita el cargo y llega el reenvío ⇒ el mismo rechazo, el cargo no regresa', async () => {
      const o = await newOrder()
      await applyServiceCharge(venueId, o.id, cargoId, staffId) // ya estaba puesto
      const llave = await postConLlave(o.id, { outcome: 'REJECTED' })
      const [fila] = await filas(o.id)
      await removeServiceCharge(venueId, o.id, fila.id, staffId)

      const acks = await reenvioCon(llave, o.id)

      expect(acks).toEqual([expect.objectContaining({ id: llave, status: 'REJECTED', message: 'Ese cobro ya está aplicado a la cuenta' })])
      expect(await filas(o.id)).toHaveLength(0)
    })

    it('🔴 B (Codex r4 #3): un recibo de OTRO aparato con la misma llave ⇒ rechazo «la identidad ya fue utilizada», sin poner el cargo', async () => {
      const o = await newOrder()
      const llave = await postConLlave(o.id, { deviceId: randomUUID() })
      const [fila] = await filas(o.id)
      await removeServiceCharge(venueId, o.id, fila.id, staffId)

      const acks = await reenvioCon(llave, o.id)

      expect(acks).toEqual([expect.objectContaining({ id: llave, status: 'REJECTED', errorCode: 'HTTP_OPERATION_CONFLICT' })])
      expect(await filas(o.id)).toHaveLength(0)
    })

    it('🔴 la misma llave: el POST entró, la CAJERA quitó el cargo y luego llega el reenvío ⇒ ACKED y el cargo NO regresa (Codex r2 #3)', async () => {
      const o = await newOrder()
      const llave = await postConLlave(o.id) // la respuesta "se pierde"
      const [fila] = await filas(o.id)
      await removeServiceCharge(venueId, o.id, fila.id, staffId) // la CAJERA lo quita en otra tablet
      const antes = await cuenta(o.id)
      expect(Number(antes.serviceChargeAmount)).toBe(0)

      const acks = await reenvioCon(llave, o.id)

      expect(acks).toEqual([{ id: llave, status: 'ACKED', result: { orderId: o.id, version: antes.version } }])
      expect(await filas(o.id)).toHaveLength(0)
      expect(await cuenta(o.id)).toEqual(antes)
    })

    it('🔴 Codex r13 #1: el POST entró, la CAJERA quitó el cargo y la cola lo reenvía con la sesión de OTRA persona (cambio de usuario en la terminal) ⇒ ACKED y el cargo NO regresa', async () => {
      const o = await newOrder()
      const llave = await postConLlave(o.id) // la respuesta "se pierde"
      const [fila] = await filas(o.id)
      await removeServiceCharge(venueId, o.id, fila.id, staffId) // la CAJERA lo quita en otra tablet
      const antes = await cuenta(o.id)
      const gerente = (await prisma.staff.create({ data: { email: `${randomUUID()}@staff.test`, firstName: 'Otra', lastName: 'Sesion' } }))
        .id
      await prisma.staffVenue.create({ data: { venueId, staffId: gerente, role: 'MANAGER' } })

      const acks = await processIntents({
        venueId,
        staffId: gerente, // entró con su PIN en esa misma terminal antes de que la cola subiera el toque
        deviceId: 't4-device',
        intents: [{ id: llave, type: 'APPLY_SERVICE_CHARGE', payload: { orderId: o.id, serviceChargeId: cargoId } }],
        authorizeIntent: () => true,
      })

      expect(acks).toEqual([{ id: llave, status: 'ACKED', result: { orderId: o.id, version: antes.version } }])
      expect(await filas(o.id)).toHaveLength(0)
      expect(await cuenta(o.id)).toEqual(antes)
      expect(await recibos(llave)).toBe(1)
    })

    it('la misma llave (control): un intent con OTRA llave tras el retiro sí vuelve a poner el cargo (es otro toque, como hoy)', async () => {
      const o = await newOrder()
      await postConLlave(o.id)
      const [fila] = await filas(o.id)
      await removeServiceCharge(venueId, o.id, fila.id, staffId)

      const { id, acks } = await reenvio(o.id)

      expect(acks).toEqual([expect.objectContaining({ id, status: 'ACKED' })])
      expect(await filas(o.id)).toHaveLength(1)
    })

    it('🔴 Codex r6 #2: el GERENTE pasa la mesa a otra mesera mientras la cola espera el candado ⇒ TABLE_OWNED_BY_OTHER, sin cargo', async () => {
      const o = await newOrder()
      const mesa = await prisma.table.create({ data: { venueId, number: `d4-${randomUUID()}`, capacity: 4, qrCode: randomUUID() } })
      const otra = await prisma.staff.create({ data: { email: `${randomUUID()}@staff.test`, firstName: 'Otra', lastName: 'Mesera' } })
      await prisma.order.update({ where: { id: o.id }, data: { tableId: mesa.id, servedById: staffId } })
      jest.mocked(tableOwnership.isTableOwnershipEnforced).mockResolvedValue(true)
      jest.spyOn(tableOwnership, 'staffCanManageAllTables').mockResolvedValueOnce(false)
      try {
        let soltar!: () => void
        let tomado!: () => void
        const candadoTomado = new Promise<void>(r => (tomado = r))
        const gerente = prisma.$transaction(
          async tx => {
            await bloquearCuentaParaEditar(tx, { venueId, orderId: o.id })
            await tx.order.update({ where: { id: o.id }, data: { servedById: otra.id } })
            tomado()
            await new Promise<void>(r => (soltar = r))
          },
          { timeout: 20_000 },
        )
        await candadoTomado
        const llave = randomUUID()
        const enCurso = reenvioCon(llave, o.id)
        await new Promise(r => setTimeout(r, 1_000))
        soltar()
        await gerente

        const acks = await enCurso

        // Antes la mesa se revisaba antes del candado (todavía era suya) y el cargo se ponía en la mesa de otra.
        expect(acks).toEqual([
          expect.objectContaining({
            id: llave,
            status: 'REJECTED',
            errorCode: 'TABLE_OWNED_BY_OTHER',
            message: 'Solo Otra Mesera puede modificar esta mesa',
          }),
        ])
        expect(await filas(o.id)).toHaveLength(0)
      } finally {
        await prisma.order.update({ where: { id: o.id }, data: { tableId: null, servedById: null } })
        await prisma.table.delete({ where: { id: mesa.id } })
        await prisma.staff.delete({ where: { id: otra.id } })
      }
    })

    // hz:bbceb700:D9: sin red, el MESERO sube los comensales y además lo agrega a mano. Al subir, la regla ya lo puso: lo que pidió ya es
    // cierto. Antes caía en «Acciones rechazadas» con la cuenta bien.
    it('🔴 si ya lo puso la regla de comensales, el toque a mano cuenta como hecho, sin escribir nada', async () => {
      const o = await newOrder()
      await prisma.orderServiceCharge.create({
        data: {
          orderId: o.id,
          serviceChargeId: cargoId,
          name: 'Servicio 10%',
          type: 'PERCENTAGE',
          value: 10,
          amount: 15,
          isAutomatic: true,
        },
      })
      const antes = await filas(o.id)
      const cuentaAntes = await cuenta(o.id)

      const { id, acks } = await reenvio(o.id)

      expect(acks).toEqual([{ id, status: 'ACKED', result: { orderId: o.id, version: cuentaAntes.version } }])
      expect(await filas(o.id)).toEqual(antes)
      expect(await cuenta(o.id)).toEqual(cuentaAntes)
    })
  })

  // 🔴 hz:6d7988af:D5 (founder, 7-dic, «B»): la TPV aplica en línea por su ruta (el motor no revisa el abono), se pierde la respuesta,
  // entra un abono y la TPV lo reenvía por la cola. Antes el servicio rechazaba «ya pagada» ANTES de ver que el descuento ya estaba:
  // «Acciones rechazadas» con el dinero bien. Ahora lo decide el servicio bajo su candado: ACKED, sin fila, uso ni bitácora nuevos.
  // La mesa de otro mesero se queda como antes (rechazada por su regla): así lo eligió el founder.
  // Codex r9 #4: el abono y el pago son cobros en efectivo DE VERDAD (`payCashOrder`), con su `Payment` y su saldo, no un estado escrito.
  const cobrarEnEfectivo = async (o: Fixture, pesos: number) => {
    // `payCashOrder` recibe centavos (como el PAY_CASH de la cola).
    await payCashOrder(venueId, o.id, {
      amount: Math.round(pesos * 100),
      tip: 0,
      staffId,
      idempotencyKey: randomUUID(),
      isOfflineReplay: true,
    })
  }
  const cuentaConAbono = async (o: Fixture) => {
    await cobrarEnEfectivo(o, 20)
    expect(await prisma.order.findUniqueOrThrow({ where: { id: o.id }, select: { paymentStatus: true } })).toEqual({
      paymentStatus: 'PARTIAL',
    })
  }
  const mesaDeOtroMesero = async (o: Fixture) => {
    const mesa = await prisma.table.create({ data: { venueId, number: `D5-${randomUUID()}`, capacity: 4, qrCode: randomUUID() } })
    const otro = await prisma.staff.create({ data: { email: `${randomUUID()}@d5.test`, firstName: 'Ana', lastName: 'Mesera' } })
    await prisma.order.update({ where: { id: o.id }, data: { tableId: mesa.id, servedById: otro.id } })
    jest.spyOn(tableOwnership, 'isTableOwnershipEnforced').mockResolvedValue(true)
    jest.spyOn(tableOwnership, 'staffCanManageAllTables').mockResolvedValue(false)
  }

  const cuentaPagada = async (o: Fixture) => {
    const { remainingBalance } = await prisma.order.findUniqueOrThrow({ where: { id: o.id }, select: { remainingBalance: true } })
    await cobrarEnEfectivo(o, Number(remainingBalance))
    expect(await prisma.order.findUniqueOrThrow({ where: { id: o.id }, select: { paymentStatus: true } })).toEqual({
      paymentStatus: 'PAID',
    })
  }

  it.each([
    ['una cuenta con abono', cuentaConAbono],
    ['una cuenta pagada', cuentaPagada],
  ] as const)(
    'el reenvío de un descuento que la TPV YA aplicó en %s es ACKED: una fila, un uso, sin bitácora nueva',
    async (_caso, preparar) => {
      const o = await newOrder()
      const sv = await prisma.staffVenue.findFirstOrThrow({ where: { venueId, staffId }, select: { id: true } })
      const usos = async () =>
        (await prisma.discount.findUniqueOrThrow({ where: { id: discountId }, select: { currentUses: true } })).currentUses
      const filas = () => prisma.orderDiscount.count({ where: { orderId: o.id, discountId } })
      const aplicado = await applyPredefinedDiscount(venueId, o.id, discountId, sv.id) // la respuesta "se pierde"
      expect(aplicado).toMatchObject({ success: true })
      expect(await filas()).toBe(1)
      // Codex r8 #4: el abono o el pago entran DESPUÉS del descuento, como en el caso real (el motor no descuenta una cuenta pagada).
      await preparar(o)
      const usosDespuesDelPost = await usos()
      const despuesDelPost = await state(o)
      const audit = jest.spyOn(activityLog, 'logAction')
      const auditAntes = audit.mock.calls.length

      const id = randomUUID()
      const acks = await replay({ id, type: 'APPLY_DISCOUNT', payload: { orderId: o.id, discountId } })

      expect(acks).toEqual([{ id, status: 'ACKED', result: { orderId: o.id, version: expect.any(Number) } }])
      expect(await persisted(id)).toMatchObject({ status: 'ACKED' })
      expect(await filas()).toBe(1)
      expect(await usos()).toBe(usosDespuesDelPost)
      expect(await state(o)).toEqual(despuesDelPost)
      expect(audit.mock.calls).toHaveLength(auditAntes)
    },
  )

  it('D5 (founder, «B»): el reenvío de un descuento que YA está en la mesa de otro mesero sigue REJECTED por la mesa, sin escribir', async () => {
    const o = await newOrder()
    const sv = await prisma.staffVenue.findFirstOrThrow({ where: { venueId, staffId }, select: { id: true } })
    await applyPredefinedDiscount(venueId, o.id, discountId, sv.id) // la respuesta "se pierde"
    await mesaDeOtroMesero(o)
    const before = await state(o)

    const id = randomUUID()
    const acks = await replay({ id, type: 'APPLY_DISCOUNT', payload: { orderId: o.id, discountId } })

    expect(acks).toEqual([expect.objectContaining({ id, status: 'REJECTED', message: 'Solo Ana Mesera puede modificar esta mesa' })])
    expect(await prisma.orderDiscount.count({ where: { orderId: o.id, discountId } })).toBe(1)
    expect(await state(o)).toEqual(before)
  })

  it.each([
    [
      'una cuenta con abono',
      cuentaConAbono,
      'Esta cuenta ya tiene un pago: el descuento se pone antes de cobrar. Para ponerlo ahora, primero devuelve el pago.',
    ],
    ['la mesa de otro mesero (propiedad de mesa activa)', mesaDeOtroMesero, 'Solo Ana Mesera puede modificar esta mesa'],
  ] as const)('control D5: un descuento que NO está en %s sigue REJECTED por su regla, sin escribir', async (_caso, preparar, message) => {
    const o = await newOrder()
    await preparar(o)
    const before = await state(o)

    const id = randomUUID()
    const acks = await replay({ id, type: 'APPLY_DISCOUNT', payload: { orderId: o.id, discountId } })

    expect(acks).toEqual([expect.objectContaining({ id, status: 'REJECTED', message })])
    expect(await prisma.orderDiscount.count({ where: { orderId: o.id, discountId } })).toBe(0)
    expect(await state(o)).toEqual(before)
  })

  // hz:6d7988af:D5: la fila con importe que es SÓLO la marca de reporte de un cobro de vales V7 no rebaja lo que se cobra: no cuenta
  // como «ya está» y el reenvío sigue con la regla del abono, como antes.
  it('control D5: con sólo la marca de vales V7 del descuento en una cuenta con abono, el reenvío sigue REJECTED («ya pagada»)', async () => {
    const o = await newOrder()
    await prisma.orderDiscount.create({
      data: { orderId: o.id, discountId, type: 'PERCENTAGE', name: 'Diez', value: 10, amount: 15, reparto: { v: 1, deValeV7: true } },
    })
    await cuentaConAbono(o)
    const before = await state(o)

    const id = randomUUID()
    const acks = await replay({ id, type: 'APPLY_DISCOUNT', payload: { orderId: o.id, discountId } })

    expect(acks).toEqual([
      expect.objectContaining({
        id,
        status: 'REJECTED',
        message: 'Esta cuenta ya tiene un pago: el descuento se pone antes de cobrar. Para ponerlo ahora, primero devuelve el pago.',
      }),
    ])
    expect(await state(o)).toEqual(before)
  })

  // hz:6d7988af:D5 (Codex r1 #1): la cuenta se anuló después de aplicar el descuento. Su fila queda como historial y no cuenta como
  // «ya rebaja»: el reenvío sigue con «Esta cuenta está cancelada», como antes del arreglo, sin escribir nada.
  it('control D5: el reenvío a una cuenta ANULADA que conserva la fila del descuento sigue REJECTED («cuenta cancelada»)', async () => {
    const o = await newOrder()
    await prisma.orderDiscount.create({ data: { orderId: o.id, discountId, type: 'PERCENTAGE', name: 'Diez', value: 10, amount: 15 } })
    await prisma.order.update({ where: { id: o.id }, data: { status: 'CANCELLED' } })
    const before = await state(o)

    const id = randomUUID()
    const acks = await replay({ id, type: 'APPLY_DISCOUNT', payload: { orderId: o.id, discountId } })

    expect(acks).toEqual([expect.objectContaining({ id, status: 'REJECTED', message: 'Esta cuenta está cancelada, abre una nueva.' })])
    expect(await state(o)).toEqual(before)
  })

  // 🔴 hz:6d7988af:D5: la GERENTE anula la cuenta (tiene su candado, sin guardar todavía) cuando llega el reenvío de un descuento que sí
  // había entrado. El servicio espera el candado y contesta «cuenta cancelada», nunca ACKED. La mesa de otro mesero se rechaza por su
  // regla sin esperar el candado, como antes de D5.
  it.each([
    ['una cuenta normal', async (_o: Fixture) => {}, 'Esta cuenta está cancelada, abre una nueva.', true],
    ['una cuenta con abono', cuentaConAbono, 'Esta cuenta está cancelada, abre una nueva.', true],
    ['la mesa de otro mesero (propiedad de mesa activa)', mesaDeOtroMesero, 'Solo Ana Mesera puede modificar esta mesa', false],
  ] as const)(
    'D5: el reenvío que llega mientras se anula %s sale con el rechazo de siempre, no ACKED',
    async (_caso, preparar, message, elServicioEspera) => {
      const o = await newOrder()
      const sv = await prisma.staffVenue.findFirstOrThrow({ where: { venueId, staffId }, select: { id: true } })
      await applyPredefinedDiscount(venueId, o.id, discountId, sv.id) // la respuesta "se pierde"
      await preparar(o)
      const id = randomUUID()
      const anulacion = holdFiscal(o.id, tx => tx.order.update({ where: { id: o.id }, data: { status: 'CANCELLED' } }))
      let acks: ReturnType<typeof resultOf> | undefined
      try {
        await anulacion.entered
        acks = resultOf(replay({ id, type: 'APPLY_DISCOUNT', payload: { orderId: o.id, discountId } }))
        if (elServicioEspera) await waitingOn()
        else expect(await Promise.race([acks.then(() => 'contestó'), pause(5_000).then(() => 'esperó')])).toBe('contestó')
      } finally {
        anulacion.release()
        await anulacion.done
      }
      const outcome = await acks!
      expect(outcome.error).toBeUndefined()
      expect(outcome.value).toEqual([expect.objectContaining({ id, status: 'REJECTED', message })])
      expect(await prisma.orderDiscount.count({ where: { orderId: o.id, discountId } })).toBe(1)
    },
    60_000,
  )

  it('a lock wait that outlives the writer transaction is RETRY: not persisted and nothing written', async () => {
    const o = await newOrder()
    const before = await state(o)
    const id = randomUUID()
    // The holder outlives the writer: it must hold longer than the writer's own 15 s budget.
    const fiscal = holdFiscal(o.id, undefined, 40_000)
    let acks: ReturnType<typeof resultOf> | undefined
    try {
      await fiscal.entered
      acks = resultOf(replay({ id, type: 'APPLY_DISCOUNT', payload: { orderId: o.id, discountId } }))
      await waitingOn()
      // Longer than the writer's interactive-transaction timeout (ORDER_LOCK_WAIT_BUDGET, 15 s — Ruling T8-R2): a
      // transient condition.
      await pause(16_000)
    } finally {
      fiscal.release()
      await fiscal.done
      await acks
    }
    const outcome = await acks!
    expect(outcome.error).toBeUndefined()
    expect(outcome.value).toEqual([expect.objectContaining({ id, status: 'RETRY' })])
    expect(await persisted(id)).toBeNull()
    expect(await state(o)).toEqual(before)
  }, 60_000)

  // hz:5bda0b30:D3 (antes Codex r3 N5): la ronda sin red repite un combo que YA estaba en la cuenta (mismo instanceId) y trae un
  // artículo inexistente. Antes la ronda compensaba retirando ese combo —y con él el premio de cartilla dirigido a su línea—, aunque
  // no lo había guardado ella. Ahora la ronda entera es una transacción: el rechazo no deja nada suyo y no toca lo que ya estaba.
  it('🔴 una ronda con combos rechazada no toca lo que ya estaba en la cuenta: el combo de antes y su premio siguen igual', async () => {
    // La cuenta: Plato $100 + Bebida $50 y el combo del fixture (sus líneas de $60 y $30); un premio de cartilla DIRIGIDO a la
    // línea del Plato del combo, ya canjeado.
    const o = await newOrder('promotion')
    const { instanceId } = await prisma.orderPromotion.findUniqueOrThrow({ where: { id: o.orderPromotionId } })
    const lineaDelCombo = await prisma.orderItem.findFirstOrThrow({
      where: { orderId: o.id, orderPromotionId: o.orderPromotionId, productId: productA },
    })
    const premio = await prisma.orderDiscount.create({
      data: {
        orderId: o.id,
        type: 'FIXED_AMOUNT',
        name: 'Premio',
        value: 60,
        amount: 60,
        isManual: true,
        reparto: { v: 1, alcance: 'DIRIGIDO', conPromociones: null, espejo: false, renglones: { [lineaDelCombo.id]: 6000 } },
      },
    })
    o.rewardIds.push((await newReward({ status: 'REDEEMED', redeemedAt: new Date(), orderDiscountId: premio.id })).id)
    await prisma.order.update({ where: { id: o.id }, data: { discountAmount: 60, total: 180, remainingBalance: 180 } })
    const antes = await state(o)
    const id = randomUUID()

    const [ack] = await replay({
      id,
      type: 'ADD_ITEMS' as const,
      payload: {
        orderId: o.id,
        items: [
          { promotionRef: { promotionId, promotionInstanceId: instanceId, selections } },
          { productId: `no-existe-${randomUUID()}`, quantity: 1 },
        ],
      },
    })

    expect(ack).toMatchObject({ id, status: 'REJECTED', errorCode: 'BUSINESS_RULE' })
    expect(await persisted(id)).toMatchObject({ status: 'REJECTED' })
    expect(await state(o)).toEqual(antes)
  })
})

describe('addAreaTicketItems decides and totals from the Order read under the lock (T5)', () => {
  /** A ticket opened by the area terminal through the real service: one line of 100. */
  async function openTicket() {
    const code = buildAreaTicketCode(47, ++ticketCounter)
    const ticket = await openAreaTicket(venueId, { code, deviceUid: AREA_DEVICE, staffId, items: [{ productId: productA, quantity: 1 }] })
    return { id: ticket.orderId, code }
  }
  const addLine = (code: string, items: any[] = [{ productId: productB, quantity: 1 }]) =>
    addAreaTicketItems(venueId, code, { deviceUid: AREA_DEVICE, staffId, items })
  const modifiersOf = (orderId: string, db: Prisma.TransactionClient = prisma) =>
    db.orderItemModifier.count({ where: { orderItem: { orderId } } })

  it.each([
    [
      'a live claim by another terminal',
      () => ({ claimedByTerminalId: cashTerminalId, claimedAt: new Date() }),
      'AREA_TICKET_CLAIMED_BY_OTHER',
      409,
    ],
    ['a cancellation', () => ({ status: 'CANCELLED' as const }), 'ORDER_CANCELLED_NO_EDIT', 400],
  ])(
    '%s committed while it waited (no version bump) is seen under the lock: canonical rejection and no line',
    async (_case, change, code, statusCode) => {
      const t = await openTicket()
      const before = await snapshot(t.id)

      const writer = await whileFiscalHolds(
        t.id,
        tx => tx.order.update({ where: { id: t.id }, data: change() }),
        () => addLine(t.code),
      )

      expect(writer.error).toMatchObject({ code, statusCode })
      const after = await snapshot(t.id)
      expect(after.items).toEqual(before.items)
      expect(after.version).toBe(before.version)
    },
  )

  it('a partial payment with its tip (no version bump) committed while it waited: totals use the tip and paid read under the lock', async () => {
    const t = await openTicket()

    const writer = await whileFiscalHolds(
      t.id,
      tx =>
        tx.order.update({
          where: { id: t.id },
          data: { paymentStatus: 'PARTIAL', paidAmount: 60, tipAmount: 10, total: 110, remainingBalance: 50 },
        }),
      () => addLine(t.code),
    )

    expect(writer.error).toBeUndefined()
    // 100 + 50 of lines + 10 of tip = 160; remaining 160 − 60 = 100. From the stale photo: 150 and 150.
    expect(await snapshot(t.id)).toMatchObject({ paymentStatus: 'PARTIAL', subtotal: 150, total: 160, paid: 60, remaining: 100 })
  })

  it('a service charge (no version bump) committed while it waited stays in the new total', async () => {
    const t = await openTicket()

    const writer = await whileFiscalHolds(
      t.id,
      tx => tx.order.update({ where: { id: t.id }, data: { serviceChargeAmount: 20, total: 120, remainingBalance: 120 } }),
      () => addLine(t.code),
    )

    expect(writer.error).toBeUndefined()
    // 150 of lines + 20 of charge. From the stale photo: 150.
    expect(await snapshot(t.id)).toMatchObject({ subtotal: 150, total: 170, remaining: 170 })
  })

  it('a line added from another device while it waited (version bump) is still VERSION_CONFLICT', async () => {
    const t = await openTicket()

    const writer = await whileFiscalHolds(
      t.id,
      async tx => {
        await tx.orderItem.create({
          data: { orderId: t.id, productId: productA, productName: 'Plato', quantity: 1, unitPrice: 100, taxAmount: 0, total: 100 },
        })
        await tx.order.update({
          where: { id: t.id },
          data: { subtotal: 200, total: 200, remainingBalance: 200, version: { increment: 1 } },
        })
      },
      () => addLine(t.code),
    )

    expect(writer.error).toMatchObject({ code: 'VERSION_CONFLICT', statusCode: 409 })
    expect(await snapshot(t.id)).toMatchObject({ subtotal: 200, total: 200 })
    expect((await snapshot(t.id)).items).toHaveLength(2)
  })

  it('a PAID without a version bump while it waited still answers VERSION_CONFLICT (the CAS runs first, as before)', async () => {
    const t = await openTicket()
    const before = await snapshot(t.id)

    const writer = await whileFiscalHolds(
      t.id,
      tx => tx.order.update({ where: { id: t.id }, data: { paymentStatus: 'PAID', paidAmount: 100, remainingBalance: 0 } }),
      () => addLine(t.code),
    )

    expect(writer.error).toMatchObject({ code: 'VERSION_CONFLICT' })
    expect((await snapshot(t.id)).items).toEqual(before.items)
  })

  it('writer first: fiscal admission waits, then reads the new line, its modifier and the totals together', async () => {
    const t = await openTicket()
    const reached = barrier(),
      resume = barrier()
    let paused = false
    interceptTransactions({
      create: {
        model: 'orderItem',
        run: async (_args, _tx, next) => {
          const created = await next()
          if (!paused) {
            paused = true
            reached.release()
            await resume.promise
          }
          return created
        },
      },
    })
    const writer = resultOf(addLine(t.code, [{ productId: productB, quantity: 1, modifierIds: [modifierId] }]))
    let fiscal: Promise<unknown> | undefined
    try {
      await Promise.race([
        reached.promise,
        writer.then(() => {
          throw new Error('the writer never wrote its line')
        }),
      ])
      fiscal = prisma.$transaction(async tx => {
        await bloquearOrdenParaFacturar(tx, t.id)
        return { order: await snapshot(t.id, tx), modifiers: await modifiersOf(t.id, tx) }
      })
      await waitingOn()
    } finally {
      resume.release()
      await writer
    }

    expect((await writer).error).toBeUndefined()
    expect(await fiscal!).toEqual({ order: await snapshot(t.id), modifiers: await modifiersOf(t.id) })
    // 100 + (50 + 5 of its modifier).
    expect(await snapshot(t.id)).toMatchObject({ subtotal: 155, total: 155, remaining: 155 })
    expect(await modifiersOf(t.id)).toBe(1)
  })

  it('rolls back the line and its modifier when the later totals write fails', async () => {
    const t = await openTicket()
    const before = await snapshot(t.id)
    let observed = false
    interceptTransactions({
      orderUpdate: async (args, tx, next) => {
        if (args?.data?.total === undefined) return next()
        const inside = await snapshot(t.id, tx)
        observed =
          inside.items.length === before.items.length + 1 && inside.version === before.version + 1 && (await modifiersOf(t.id, tx)) === 1
        throw new Error('injected failure after successful writes')
      },
    })

    await expect(addLine(t.code, [{ productId: productB, quantity: 1, modifierIds: [modifierId] }])).rejects.toThrow(
      'injected failure after successful writes',
    )

    expect(observed).toBe(true)
    expect(await snapshot(t.id)).toEqual(before)
    expect(await modifiersOf(t.id)).toBe(0)
  })

  // B2c F2 (Codex r1 #4; ruling «P2 R5/R15, transición»): un vale VIEJO (abierto antes de B2c) trae el descuento del plato sólo en
  // su renglón y en la cabecera, sin espejo. La cortesía del móvil congelaba esos $10 como «Descuento anterior» (no espejo) y el
  // vale los volvía a sumar con el descuento propio del plato; ahora el plato gana su espejo y el vale lo deja fuera.
  it('🔴 F2 (Codex r1 #4): vale viejo con $10 propios sin espejo → cortesía del móvil de la bebida → agregar $50: $140 (antes de F2, $130)', async () => {
    jest.spyOn(activityLog, 'logAction').mockResolvedValue(undefined) // la bitácora de la cortesía no interesa aquí
    const code = buildAreaTicketCode(47, ++ticketCounter)
    const ticket = await openAreaTicket(venueId, {
      code,
      deviceUid: AREA_DEVICE,
      staffId,
      items: [
        { productId: productA, quantity: 1 },
        { productId: productB, quantity: 1 },
      ],
    })
    const plato = await prisma.orderItem.findFirstOrThrow({ where: { orderId: ticket.orderId, productId: productA } })
    const bebida = await prisma.orderItem.findFirstOrThrow({ where: { orderId: ticket.orderId, productId: productB } })
    await prisma.orderItem.update({ where: { id: plato.id }, data: { discountAmount: 10 } })
    await prisma.order.update({ where: { id: ticket.orderId }, data: { discountAmount: 10, total: 140, remainingBalance: 140 } })
    const { compOrderItem } = await import('@/services/mobile/comp-item.mobile.service')
    await compOrderItem({ venueId, orderId: ticket.orderId, itemId: bebida.id, reason: 'Invitación', staffId })
    const tras = await prisma.order.findUniqueOrThrow({ where: { id: ticket.orderId } })
    expect([Number(tras.subtotal), Number(tras.discountAmount), Number(tras.total)]).toEqual([100, 10, 90])
    await addLine(code) // Bebida $50
    const o = await prisma.order.findUniqueOrThrow({ where: { id: ticket.orderId } })
    expect([Number(o.subtotal), Number(o.discountAmount), Number(o.total), Number(o.remainingBalance)]).toEqual([150, 10, 140, 140])
  })

  it('control — Codex r3 V7: vale → promoción → cortesía de la terminal → agregar: la promoción regalada sigue descontada ($150; la v3 de este plan, $240)', async () => {
    const t = await openTicket() // Plato $100
    // combo $90: líneas de $60 y $30
    await applyPromotionToOrder({ venueId, orderId: t.id, promotionId, instanceId: randomUUID(), selections, soldAt: new Date() })
    const lineas = await prisma.orderItem.findMany({
      where: { orderId: t.id, orderPromotionId: { not: null } },
      select: { id: true },
      take: 10,
    })
    const { compItems } = await import('@/services/tpv/order.tpv.service')
    await compItems(venueId, t.id, { itemIds: lineas.map(l => l.id), reason: 'Invitación', staffId })
    await addLine(t.code) // Bebida $50
    const o = await prisma.order.findUniqueOrThrow({ where: { id: t.id } })
    expect([Number(o.subtotal), Number(o.discountAmount), Number(o.total)]).toEqual([240, 90, 150])
  })
})
