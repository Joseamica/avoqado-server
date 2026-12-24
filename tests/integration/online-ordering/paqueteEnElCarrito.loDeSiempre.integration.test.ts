/**
 * Integración (base REAL desechable) — hz:a5bfc2b4:D1: lo que pagó con su paquete es una venta como cualquiera para la cocina, el inventario,
 * los sellos, los puntos y la comisión. El pedido entra por la ruta de verdad y se cobra en la caja; nada de esto se programó aparte.
 *
 * Shake de $95 con proteína de $20 y jugo de $80; el shake lleva su existencia y la proteína gasta un insumo.
 */
jest.mock('express-rate-limit', () => ({ __esModule: true, default: () => (_req: any, _res: any, next: any) => next() }))
jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() },
}))
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn(async () => undefined) }))
jest.mock('@/services/tpv/digitalReceipt.tpv.service', () => ({ generateDigitalReceipt: jest.fn(async () => null) }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn(async () => ({ notified: 0 })),
  reintentarAvisosDeTarjeta: jest.fn(async () => ({ avisados: 0, fallidos: 0, ocupados: 0 })),
}))
jest.mock('@/services/wallet/firstStampEmail.service', () => ({ sendFirstStampEmailIfDue: jest.fn(async () => undefined) }))
jest.mock('@/services/online-ordering/notifications.service', () => ({
  ...jest.requireActual('@/services/online-ordering/notifications.service'),
  notifyOrderEvent: jest.fn(async () => undefined),
}))
// El armado tras el commit no se espera: la prueba lo hace ella, con el de verdad (`authorKitchenTickets`).
jest.mock('@/services/kds/kitchenTicketAuthoring.service', () => ({
  ...jest.requireActual('@/services/kds/kitchenTicketAuthoring.service'),
  armarComandasTrasCommit: jest.fn(async () => undefined),
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))

import express from 'express'
import request from 'supertest'
import { randomUUID } from 'node:crypto'
import { Prisma, Unit } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import onlineOrderingPublicRoutes from '@/routes/public/onlineOrdering.public.routes'
import { authorKitchenTickets } from '@/services/kds/kitchenTicketAuthoring.service'
import { payCashOrder } from '@/services/mobile/order.mobile.service'
import { ADMITE_SALIDAS, mundoDeSalida } from './salida.mundo'

jest.setTimeout(90_000)

const D = (n: number | string) => new Prisma.Decimal(n)

describe('Créditos en el carrito: lo de siempre (integración, base real)', () => {
  // Antes de `mundoDeSalida`: lo de aquí apunta a los productos y a la sucursal, y su limpieza corre después de ésta.
  afterAll(async () => {
    if (!m.venueId) return
    const v = { where: { venueId: m.venueId } }
    await prisma.commissionConfig.deleteMany(v)
    await prisma.creditTransaction.deleteMany(v)
    await prisma.creditPackPurchase.deleteMany(v)
    await prisma.creditPack.deleteMany(v)
    await prisma.rawMaterialMovement.deleteMany(v)
    await prisma.inventoryMovement.deleteMany({ where: { inventory: v.where } })
    await prisma.stockBatch.deleteMany(v)
    await prisma.inventory.deleteMany(v)
    await prisma.modifier.deleteMany({ where: { group: v.where } })
    await prisma.rawMaterial.deleteMany(v)
  })
  const m = mundoDeSalida({ clave: 'siempre' })
  let ana: Awaited<ReturnType<typeof m.conTelefono>>
  let barraId: string
  let shake: string
  let jugo: string
  let proteina: string
  let polvo: string
  let packId: string

  const app = express()
  app.use(express.json())
  app.use('/venues/:venueSlug/ordering', onlineOrderingPublicRoutes)
  app.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode ?? 500).json({ code: err.code, error: err.message }))

  /** Pide y paga en la caja lo que falta (en $0 no hay cobro). Devuelve la cuenta. */
  async function pideYPaga(items: object[], pesos: number) {
    const res = await request(app)
      .post(`/venues/${m.slug}/ordering/orders`)
      .set('Idempotency-Key', randomUUID().replace(/-/g, ''))
      .set('Authorization', `Bearer ${ana.sesion}`)
      .send({ items, expectedTotal: pesos.toFixed(2), paymentMode: 'PAY_AT_PICKUP', customer: { name: 'Clienta ITEST' } })
    expect({ status: res.status, error: res.body.error }).toEqual({ status: 201, error: undefined })
    const { id } = await prisma.order.findFirstOrThrow({ where: { venueId: m.venueId, customerId: ana.id }, select: { id: true } })
    if (pesos > 0) {
      await payCashOrder(m.venueId, id, { amount: pesos * 100, tip: 0, staffId: m.staffId!, idempotencyKey: randomUUID() })
    }
    expect(await prisma.order.findUniqueOrThrow({ where: { id }, select: { paymentStatus: true, status: true } })).toEqual({
      paymentStatus: 'PAID',
      status: 'COMPLETED',
    })
    return id
  }
  const enCocina = async (orderId: string) => {
    await authorKitchenTickets({ venueId: m.venueId, orderId, trigger: 'PAID' })
    return prisma.kdsOrderItem.findMany({
      where: { kdsOrder: { venueId: m.venueId, orderId } },
      select: { productName: true, quantity: true, notes: true, modifiers: true },
      orderBy: { quantity: 'asc' },
    })
  }
  /** Lo que queda: shakes y kilos de proteína en polvo, cuando el vale de esa venta ya se aplicó (corre sin que nadie lo espere). */
  const quedan = async (orderId: string) => {
    let vale: { status: string } | null = null
    for (let i = 0; i < 200 && vale?.status !== 'APPLIED'; i++) {
      vale = await prisma.inventoryPosting.findFirst({
        where: { venueId: m.venueId, sourceId: orderId, effectKind: 'SALE' },
        select: { status: true },
      })
      if (vale?.status !== 'APPLIED') await new Promise(r => setTimeout(r, 50))
    }
    expect(vale).toEqual({ status: 'APPLIED' })
    const { currentStock } = await prisma.inventory.findFirstOrThrow({ where: { venueId: m.venueId, productId: shake } })
    const insumo = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: polvo }, select: { currentStock: true } })
    return [Number(currentStock), Number(insumo.currentStock)]
  }
  const lealtad = async (orderId: string) => ({
    sellos: await prisma.stampEvent.count({ where: { venueId: m.venueId, orderId, type: 'EARN' } }),
    puntos: (await prisma.customer.findUniqueOrThrow({ where: { id: ana.id }, select: { loyaltyPoints: true } })).loyaltyPoints,
  })

  beforeAll(async () => {
    const { venueId } = m
    await m.ponerTienda()
    await prisma.printStation.create({
      data: {
        venueId,
        name: 'Barra',
        isDefault: true,
        hasKitchenDisplay: true,
        kitchenDisplaySince: new Date(Date.now() - 24 * 3_600_000),
      },
    })
    barraId = (await prisma.menuCategory.create({ data: { venueId, name: 'Barra', slug: `barra-${m.RUN}` } })).id
    polvo = (
      await prisma.rawMaterial.create({
        data: {
          venueId,
          name: 'Proteína en polvo',
          sku: `POLVO-${m.RUN}`,
          category: 'OTHER',
          unit: Unit.KILOGRAM,
          unitType: 'WEIGHT',
          currentStock: D(10),
          minimumStock: D(0),
          reorderPoint: D(0),
          costPerUnit: D(10),
          avgCostPerUnit: D(10),
        },
      })
    ).id
    const extras = await prisma.modifierGroup.create({
      data: {
        venueId,
        name: 'Extras',
        required: false,
        allowMultiple: true,
        modifiers: {
          create: {
            name: 'Proteína',
            price: 20,
            rawMaterialId: polvo,
            quantityPerUnit: D('0.1'),
            unit: Unit.KILOGRAM,
            inventoryMode: 'ADDITION',
          },
        },
      },
      select: { id: true, modifiers: { select: { id: true } } },
    })
    proteina = extras.modifiers[0].id
    const bebida = async (name: string, price: number, mas: Partial<Prisma.ProductUncheckedCreateInput> = {}) =>
      (
        await prisma.product.create({
          data: {
            venueId,
            categoryId: barraId,
            sku: `${name}-${m.RUN}`,
            name,
            price,
            availableOnline: true,
            allowCreditRedemption: true,
            ...mas,
          },
          select: { id: true },
        })
      ).id
    shake = await bebida('Shake', 95, {
      trackInventory: true,
      inventoryMethod: 'QUANTITY',
      inventory: { create: { venueId, currentStock: 10 } },
      modifierGroups: { create: { groupId: extras.id } },
    })
    jugo = await bebida('Jugo', 80)
    packId = (await prisma.creditPack.create({ data: { venueId, name: '10 shakes', price: 950 }, select: { id: true } })).id
    await prisma.loyaltyConfig.create({
      data: { venueId, active: true, pointsPerDollar: 1, stampsEnabled: true, stampsRequired: 7, maxStampsPerDay: 9 },
    })
  })

  // Cada caso con su propia clienta, sus 10 shakes pagados, y la existencia llena.
  beforeEach(async () => {
    const vista = new Date()
    const v = { where: { venueId: m.venueId } }
    await m.ajustar({ ...ADMITE_SALIDAS, hours: Prisma.DbNull, lastToPayPollAt: vista, lastInboxPollAt: vista })
    await prisma.loyaltyConfig.updateMany({ ...v, data: { stampEarnProductIds: [] } })
    await prisma.commissionConfig.deleteMany(v)
    await prisma.inventory.updateMany({ ...v, data: { currentStock: 10 } })
    await prisma.stockBatch.deleteMany(v)
    await prisma.rawMaterial.updateMany({ ...v, data: { currentStock: 10 } })
    await prisma.stockBatch.create({
      data: {
        venueId: m.venueId,
        rawMaterialId: polvo,
        batchNumber: `L-${randomUUID()}`,
        initialQuantity: D(10),
        remainingQuantity: D(10),
        unit: Unit.KILOGRAM,
        costPerUnit: D(10),
        receivedDate: new Date('2026-11-01'),
        status: 'ACTIVE',
      },
    })
    ana = await m.conTelefono()
    await prisma.creditPackPurchase.create({
      data: {
        venueId: m.venueId,
        customerId: ana.id,
        creditPackId: packId,
        amountPaid: 950,
        itemBalances: { create: { productId: shake, originalQuantity: 10, remainingQuantity: 10 } },
      },
    })
  })

  const ponerComision = (mas: Partial<Prisma.CommissionConfigUncheckedCreateInput> = {}) =>
    prisma.commissionConfig.create({
      data: {
        venueId: m.venueId,
        name: 'Comisión 10 %',
        createdById: m.staffId!,
        recipient: 'PROCESSOR',
        defaultRate: D('0.1'),
        includeTax: true,
        effectiveFrom: new Date('2020-01-01T00:00:00Z'),
        ...mas,
      },
    })
  const comisiones = async (orderId: string) =>
    (await prisma.paymentEffect.findMany({ where: { orderId, kind: 'COMMISSION' }, select: { payload: true } })).map(c => c.payload)

  const conProteina = (quantity: number, conPaquete: number, note?: string) => ({
    productId: shake,
    quantity,
    modifiers: [{ modifierId: proteina }],
    conPaquete,
    note,
  })

  it('🔴 la comanda trae los shakes con su extra y su nota, y baja la existencia de los tres y de la proteína de los tres', async () => {
    const id = await pideYPaga([conProteina(3, 2, 'sin hielo')], 155)
    expect((await enCocina(id)).map(i => ({ ...i, modifiers: JSON.parse(i.modifiers ?? '[]') }))).toEqual([
      { productName: 'Shake', quantity: 1, notes: 'sin hielo', modifiers: ['Proteína'] },
      { productName: 'Shake', quantity: 2, notes: 'Pagado con paquete · sin hielo', modifiers: ['Proteína'] },
    ])
    expect(await quedan(id)).toEqual([7, 9.7])
  })

  it('🔴 el pedido de $0 también sale en la comanda y baja su existencia; sin sello, sin puntos y sin comisión', async () => {
    await ponerComision()
    const id = await pideYPaga([{ productId: shake, quantity: 1, conPaquete: 1 }], 0)
    expect(await enCocina(id)).toEqual([{ productName: 'Shake', quantity: 1, notes: 'Pagado con paquete', modifiers: null }])
    expect(await quedan(id)).toEqual([9, 10])
    expect(await lealtad(id)).toEqual({ sellos: 0, puntos: 0 })
    expect(await prisma.payment.count({ where: { orderId: id } })).toBe(0)
    expect(await comisiones(id)).toEqual([])
    expect(await prisma.commissionCalculation.count({ where: { orderId: id } })).toBe(0)
  })

  it.each<[string, () => object[], number, { sellos: number; puntos: number }]>([
    ['cubierto con su proteína pagada: su sello, y puntos por los $20', () => [conProteina(1, 1)], 20, { sellos: 1, puntos: 20 }],
    [
      'cubierto sin extras y un jugo pagado: el jugo no da sello y el shake no se pagó; puntos sólo por los $80',
      () => [
        { productId: shake, quantity: 1, conPaquete: 1 },
        { productId: jugo, quantity: 1 },
      ],
      80,
      { sellos: 0, puntos: 80 },
    ],
  ])('🔴 si sólo el shake da sello, %s', async (_caso, items, pesos, espera) => {
    await prisma.loyaltyConfig.updateMany({ where: { venueId: m.venueId }, data: { stampEarnProductIds: [shake] } })
    expect(await lealtad(await pideYPaga(items(), pesos))).toEqual(espera)
  })

  it.each<[string, () => Partial<Prisma.CommissionConfigUncheckedCreateInput>]>([
    ['sobre lo cobrado', () => ({})],
    ['a precio de lista', () => ({ includeDiscount: true })],
    ['de la categoría de la barra', () => ({ filterByCategories: true, categoryIds: [barraId] })],
  ])('🔴 la comisión de 10 %% %s sale sobre los $20 que pagó, no sobre el shake', async (_caso, esquema) => {
    await ponerComision(esquema())
    const id = await pideYPaga([conProteina(1, 1)], 20)
    // El cobro la congela en su cola, en la misma transacción; el trabajo que la pasa a su tabla no corre aquí.
    expect(await comisiones(id)).toEqual([expect.objectContaining({ baseAmount: 20, netCommission: 2 })])
  })
})
