/**
 * Integración (base REAL desechable) — hz:a5bfc2b4:D1, regla 12: un pedido en línea con algo pagado con el paquete se cobra o se cancela
 * completo. En la caja, la terminal y la cola sin red nadie le quita, agrega, regala, separa ni junta renglones; los descuentos, el cupón,
 * los puntos, el premio y el cobro por servicio sí entran. El pedido se hace por la ruta de verdad de la tienda.
 *
 * La cuenta de casi todos los casos: un shake con proteína cubierto ($20) y un jugo que se paga ($80).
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
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/tpv/digitalReceipt.tpv.service', () => ({ generateDigitalReceipt: jest.fn().mockResolvedValue(null) }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn(async () => ({ notified: 0 })) }))
jest.mock('@/services/online-ordering/notifications.service', () => ({
  ...jest.requireActual('@/services/online-ordering/notifications.service'),
  notifyOrderEvent: jest.fn(async () => undefined),
}))
jest.mock('@/services/kds/kitchenTicketAuthoring.service', () => ({
  ...jest.requireActual('@/services/kds/kitchenTicketAuthoring.service'),
  armarComandasTrasCommit: jest.fn(async () => undefined),
}))
jest.mock('@/services/superadmin/platformSettings.service', () => ({
  ...jest.requireActual('@/services/superadmin/platformSettings.service'),
  getVatRateBps: jest.fn(async () => 1600),
}))
// La bitácora que se escribe sin esperarla no llega tarde a la limpieza.
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))

import express from 'express'
import request from 'supertest'
import { randomUUID } from 'node:crypto'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import onlineOrderingPublicRoutes from '@/routes/public/onlineOrdering.public.routes'
import { regresarPaqueteEnTx } from '@/services/credits/paqueteDelPedido'
import { compOrderItem, compWholeOrder } from '@/services/mobile/comp-item.mobile.service'
import { revisarCortesiaPendiente } from '@/services/mobile/cortesia-pendiente.mobile.service'
import { redeemPointsToOrder } from '@/services/mobile/loyalty.mobile.service'
import {
  applyOrderDiscount,
  cancelOrder,
  mergeOrders,
  payCashOrder,
  removeOrderDiscount,
  splitOrderBySeat,
  splitOrderItems,
  updateOrderDetails,
} from '@/services/mobile/order.mobile.service'
import { applyServiceCharge, removeServiceCharge } from '@/services/mobile/service-charge.mobile.service'
import { processIntents, type SyncIntentInput } from '@/services/mobile/sync.mobile.service'
import { moduleService } from '@/services/modules/module.service'
import { yaLlego } from '@/services/online-ordering/alLlegar/yaLlego.service'
import { SIMULACION } from '@/services/online-ordering/beneficios.service'
import { assertCardOrderMoneyFrozenInTx } from '@/services/online-ordering/card/guards'
import { createExchange } from '@/services/exchanges/exchange.service'
import { exchangeDetailFields } from '@/services/exchanges/exchangeDetail'
import { applyPromotionToOrder, removePromotionFromOrder } from '@/services/promotions/promotion.service'
import {
  applyAutomaticDiscounts,
  applyCouponCode,
  applyManualDiscount,
  applyPredefinedDiscount,
  removeDiscount,
} from '@/services/tpv/discount.tpv.service'
import {
  addItemsToOrder,
  addSerializedItemToOrder,
  applyDiscount,
  compItems,
  removeOrderItem,
  voidItems,
} from '@/services/tpv/order.tpv.service'
import { moveOrderToTable } from '@/services/tpv/table.tpv.service'
import { redeemStampReward } from '@/services/wallet/redeemStampReward.service'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { ADMITE_SALIDAS, H, a, mundoDeSalida } from './salida.mundo'

jest.setTimeout(90_000)

const CODIGO = 'ONLINE_ORDER_PAID_WITH_PACK'
const TEXTO = 'Este pedido trae algo pagado con paquete: cóbralo o cancélalo completo.'

describe('Créditos en el carrito: en la caja (integración, base real)', () => {
  const original = { ...SIMULACION, transaccion: { ...SIMULACION.transaccion } }
  // Antes de `mundoDeSalida`: los saldos apuntan a los productos y su limpieza corre después de ésta.
  afterAll(async () => {
    Object.assign(SIMULACION, original)
    if (!m.venueId) return
    const v = { where: { venueId: m.venueId } }
    await prisma.creditTransaction.deleteMany(v)
    await prisma.creditPackPurchase.deleteMany(v)
    await prisma.creditPack.deleteMany(v)
    await prisma.table.updateMany({ ...v, data: { currentOrderId: null } })
    await prisma.couponRedemption.deleteMany({ where: { order: v.where } })
    await prisma.orderDiscount.deleteMany({ where: { order: v.where } })
  })
  const m = mundoDeSalida({ clave: 'cajapaquete' })
  let ana: Awaited<ReturnType<typeof m.conTelefono>>
  let shake: string
  let jugo: string
  let proteina: string
  let packId: string
  let membresia: string
  let mesaId: string
  /** Del catálogo: 10 % de la cuenta, regalarla completa y regalarla hasta $10. Los cupones, uno del 10 % y otro que regala. */
  const catalogo = { diez: '', regala: '', regalaHasta10: '', cupon: '', cuponQueRegala: '' }
  let servicio: string

  const app = express()
  app.use(express.json())
  app.use('/venues/:venueSlug/ordering', onlineOrderingPublicRoutes)
  app.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode ?? 500).json({ code: err.code, error: err.message }))
  /** Lo que ella pide en la tienda; tiene que entrar. */
  const pedir = async (items: object[], expectedTotal: string, extra: object = {}) => {
    const res = await request(app)
      .post(`/venues/${m.slug}/ordering/orders`)
      .set('Idempotency-Key', randomUUID().replace(/-/g, ''))
      .set('Authorization', `Bearer ${ana.sesion}`)
      .send({ items, expectedTotal, paymentMode: 'PAY_AT_PICKUP', customer: { name: 'Clienta ITEST' }, ...extra })
    expect({ status: res.status, error: res.body.error }).toEqual({ status: 201, error: undefined })
  }
  const conProteina = (quantity = 1, extra: object = {}) => ({
    productId: shake,
    quantity,
    modifiers: [{ modifierId: proteina }],
    ...extra,
  })
  const unJugo = () => ({ productId: jugo, quantity: 1 })
  const compra = (cantidad: number) =>
    prisma.creditPackPurchase.create({
      data: {
        venueId: m.venueId,
        customerId: ana.id,
        creditPackId: packId,
        amountPaid: 950,
        itemBalances: { create: { productId: shake, originalQuantity: cantidad, remainingQuantity: cantidad } },
      },
      select: { id: true, itemBalances: { select: { id: true } } },
    })

  type Caso = { orderId: string; /** el del shake */ renglon: string; jugo?: string; version: number; otra: string }
  const cuenta = (orderId: string) =>
    prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      include: { items: { include: { modifiers: true }, orderBy: { externalId: 'asc' } } },
    })
  const total = async (orderId: string) => Number((await cuenta(orderId)).total)
  /** Otra cuenta abierta de la caja, normal, de $50. */
  const deLaCaja = async () =>
    (
      await prisma.order.create({
        data: {
          venueId: m.venueId,
          orderNumber: `ITEST-${randomUUID()}`,
          subtotal: 50,
          taxAmount: 0,
          total: 50,
          items: { create: { productName: 'Café', quantity: 1, unitPrice: 50, total: 50, taxAmount: 0 } },
        },
        select: { id: true },
      })
    ).id
  /** La última cuenta de la tienda que es de ella. */
  const suCaso = async (): Promise<Caso> => {
    const { id: orderId } = await prisma.order.findFirstOrThrow({
      where: { venueId: m.venueId, customerId: ana.id, onlineOrder: { isNot: null } },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    })
    const { items, version } = await cuenta(orderId)
    return {
      orderId,
      renglon: items.find(i => i.productId === shake)!.id,
      jugo: items.find(i => i.productId === jugo)?.id,
      version,
      otra: await deLaCaja(),
    }
  }
  const cubierto = async () => {
    await compra(10)
    await pedir([conProteina(1, { conPaquete: 1 }), unJugo()], '100.00')
    return suCaso()
  }
  /** Lo mismo, pagándolo todo: la caja lo trata como siempre. */
  const sinPaquete = async () => {
    await pedir([conProteina(), unJugo()], '195.00')
    return suCaso()
  }

  /** `OK`, o el código y el texto con que se rechazó, venga por excepción o por la cola. */
  const desenlace = (p: Promise<unknown>) =>
    p.then(
      r => (typeof r === 'string' ? r : 'OK'),
      (e: { statusCode?: number; code?: string; message: string }) => `${e.statusCode} ${e.code}: ${e.message}`,
    )
  const RECHAZO = `400 ${CODIGO}: ${TEXTO}`
  const enLaCola = async (type: SyncIntentInput['type'], payload: Record<string, unknown>, id: string = randomUUID()) => {
    const [ack] = await processIntents({
      venueId: m.venueId,
      staffId: m.staffId!,
      deviceId: randomUUID(),
      intents: [{ id, type, payload }],
      authorizeIntent: () => true,
    })
    return ack
  }
  const porLaCola = async (type: SyncIntentInput['type'], payload: Record<string, unknown>) => {
    const ack = await enLaCola(type, payload)
    return ack.status === 'REJECTED' ? `400 ${ack.errorCode}: ${ack.message}` : ack.status
  }
  /** Todo lo que cualquiera de esos caminos podría mover en el negocio. */
  const foto = async () => {
    const v = { venueId: m.venueId }
    return {
      cuentas: await prisma.order.findMany({
        where: v,
        include: {
          items: { include: { modifiers: true }, orderBy: { id: 'asc' } },
          onlineOrder: true,
          orderDiscounts: true,
          promotions: true,
        },
        orderBy: { id: 'asc' },
        take: 200,
      }),
      creditos: await prisma.creditTransaction.findMany({ where: v, orderBy: { id: 'asc' }, take: 200 }),
      saldos: await prisma.creditItemBalance.findMany({ where: { creditPackPurchase: v }, orderBy: { id: 'asc' }, take: 200 }),
      separaciones: await prisma.separacionDeCuenta.count({ where: v }),
      cobros: await prisma.payment.count({ where: v }),
      usos: await prisma.discount.findMany({ where: v, select: { id: true, currentUses: true }, orderBy: { id: 'asc' }, take: 20 }),
    }
  }

  beforeAll(async () => {
    await m.ponerTienda()
    const { id: categoryId } = await prisma.menuCategory.create({ data: { venueId: m.venueId, name: 'Barra', slug: `barra-${m.RUN}` } })
    const extras = await prisma.modifierGroup.create({
      data: {
        venueId: m.venueId,
        name: 'Extras',
        required: false,
        allowMultiple: true,
        modifiers: { create: { name: 'Proteína', price: 20 } },
      },
      select: { id: true, modifiers: { select: { id: true } } },
    })
    proteina = extras.modifiers[0].id
    const bebida = async (name: string, price: number, conExtras = false) =>
      (
        await prisma.product.create({
          data: {
            venueId: m.venueId,
            categoryId,
            sku: `${name}-${m.RUN}`,
            name,
            price,
            availableOnline: true,
            allowCreditRedemption: true,
            ...(conExtras && { modifierGroups: { create: { groupId: extras.id } } }),
          },
          select: { id: true },
        })
      ).id
    shake = await bebida('Shake', 95, true)
    jugo = await bebida('Jugo', 80)
    packId = (await prisma.creditPack.create({ data: { venueId: m.venueId, name: '10 shakes', price: 950 }, select: { id: true } })).id
    await prisma.loyaltyConfig.create({
      data: { venueId: m.venueId, active: true, stampsEnabled: true, stampsRequired: 7, redemptionRate: 1, minPointsRedeem: 1 },
    })
    membresia = (await prisma.staffVenue.findFirstOrThrow({ where: { venueId: m.venueId, staffId: m.staffId }, select: { id: true } })).id
    mesaId = (await prisma.table.create({ data: { venueId: m.venueId, number: '4', capacity: 4, qrCode: `ITEST-${m.RUN}` } })).id
    const descuento = async (name: string, data: Partial<Prisma.DiscountUncheckedCreateInput>, code?: string) =>
      (
        await prisma.discount.create({
          data: {
            venueId: m.venueId,
            name,
            type: 'COMP',
            value: 100,
            scope: 'ORDER',
            ...data,
            ...(code && { couponCodes: { create: { code } } }),
          },
          select: { id: true },
        })
      ).id
    const diez = { type: 'PERCENTAGE', value: 10 } as const
    catalogo.diez = await descuento('Diez por ciento', diez)
    catalogo.regala = await descuento('Cortesía de la casa', {})
    catalogo.regalaHasta10 = await descuento('Cortesía hasta $10', { maxDiscountAmount: 10 })
    await descuento('Cupón del diez', diez, (catalogo.cupon = `DIEZ${m.RUN}`.toUpperCase()))
    await descuento('Cupón que regala', {}, (catalogo.cuponQueRegala = `REGALA${m.RUN}`.toUpperCase()))
    const cargo = (name: string, autoApplyMinCovers?: number) =>
      prisma.serviceCharge.create({ data: { venueId: m.venueId, name, type: 'PERCENTAGE', value: 10, autoApplyMinCovers } })
    servicio = (await cargo('Servicio')).id
    await cargo('Grupo de 6', 6)
  })

  // Cada caso con su propia clienta, en una tienda de «Nadie» abierta a toda hora y con su caja a la vista.
  beforeEach(async () => {
    Object.assign(SIMULACION, { ...original, global: 3, transaccion: { maxWait: 10_000, timeout: 30_000 } })
    // Los de los casos anteriores ya no esperan pago: la tienda deja de recibir con muchos pendientes.
    await prisma.onlineOrder.updateMany({ where: { venueId: m.venueId }, data: { status: 'CANCELLED_BY_STAFF' } })
    const vista = new Date()
    await m.ajustar({ ...ADMITE_SALIDAS, bebidasPorSalida: 100, hours: Prisma.DbNull, lastToPayPollAt: vista, lastInboxPollAt: vista })
    ana = await m.conTelefono()
  })

  const quien = () => ({ staffId: m.staffId!, performedBy: m.staffId! })
  const manual = (type: 'PERCENTAGE' | 'FIXED_AMOUNT', value: number) => ({ type, value, name: 'Descuento manual', llave: randomUUID() })

  /** Un artículo con número de serie, desde la terminal de un negocio con el inventario serializado prendido. */
  const agregaConSerie = async (c: Caso) => {
    const prendido = jest.spyOn(moduleService, 'isModuleEnabled').mockResolvedValue(true)
    try {
      const { id: categoryId } = await prisma.itemCategory.upsert({
        where: { venueId_name: { venueId: m.venueId, name: 'Con serie' } },
        create: { venueId: m.venueId, name: 'Con serie' },
        update: {},
        select: { id: true },
      })
      return await addSerializedItemToOrder(
        m.venueId,
        c.orderId,
        { serialNumber: randomUUID(), categoryId, price: 50 },
        c.version,
        m.staffId!,
      )
    } finally {
      prendido.mockRestore()
    }
  }
  /** La cortesía que la caja dejó pendiente sin red, revisada y confirmada. */
  const cortesiaPendiente = async (c: Caso) => {
    const { externalId, items } = await cuenta(c.orderId)
    const revision = {
      originalPaymentKey: randomUUID(),
      externalId: externalId!,
      expectedAmountCents: 0 as const,
      expectedTipCents: 0 as const,
      lines: items.map(i => ({
        externalId: i.externalId!,
        productId: i.productId!,
        quantity: i.quantity,
        modifierIds: i.modifiers.map(x => x.modifierId!),
        isCortesia: true as const,
        cortesiaReason: 'Se la debíamos',
      })),
    }
    const actor = { actorId: m.staffId! }
    const { snapshot } = await revisarCortesiaPendiente(m.venueId, actor, revision)
    return revisarCortesiaPendiente(m.venueId, actor, { ...revision, confirm: true, expected: snapshot })
  }

  const FRENADOS: Array<[nombre: string, corre: (c: Caso) => Promise<unknown>]> = [
    ['quitar el renglón cubierto', c => removeOrderItem(m.venueId, c.orderId, c.renglon, c.version)],
    ['quitar el otro renglón', c => removeOrderItem(m.venueId, c.orderId, c.jugo!, c.version)],
    [
      'anular el renglón cubierto',
      c => voidItems(m.venueId, c.orderId, { itemIds: [c.renglon], reason: 'x', staffId: m.staffId!, expectedVersion: c.version }),
    ],
    [
      'anular todos',
      c => voidItems(m.venueId, c.orderId, { itemIds: [c.renglon, c.jugo!], reason: 'x', staffId: m.staffId!, expectedVersion: c.version }),
    ],
    [
      'multiplicarlo desde el carrito de la terminal',
      c => addItemsToOrder(m.venueId, c.orderId, [{ productId: shake, quantity: 3, modifierIds: [proteina] }], c.version),
    ],
    ['agregar una ronda', c => addItemsToOrder(m.venueId, c.orderId, [{ productId: jugo, quantity: 1 }], c.version, true)],
    ['agregar un artículo con número de serie', agregaConSerie],
    [
      'agregar una promoción',
      c =>
        applyPromotionToOrder({
          venueId: m.venueId,
          orderId: c.orderId,
          promotionId: 'x',
          instanceId: randomUUID(),
          selections: [],
          soldAt: new Date(),
        }),
    ],
    ['quitar una promoción', c => removePromotionFromOrder({ venueId: m.venueId, orderId: c.orderId, orderPromotionId: 'x' })],
    [
      'regalar el renglón cubierto',
      c => compOrderItem({ venueId: m.venueId, orderId: c.orderId, itemId: c.renglon, reason: 'x', staffId: m.staffId }),
    ],
    ['regalar un renglón desde la terminal', c => compItems(m.venueId, c.orderId, { itemIds: [c.renglon], reason: 'x', ...quien() })],
    ['regalar la cuenta', c => compWholeOrder({ venueId: m.venueId, orderId: c.orderId, reason: 'x', staffId: m.staffId })],
    ['regalar la cuenta desde la terminal', c => compItems(m.venueId, c.orderId, { itemIds: [], reason: 'x', ...quien() })],
    ['regalar la cuenta con la cortesía del catálogo', c => applyOrderDiscount(m.venueId, c.orderId, catalogo.regala, m.staffId, true)],
    ['regalarle hasta $10 con la del catálogo', c => applyOrderDiscount(m.venueId, c.orderId, catalogo.regalaHasta10, m.staffId, true)],
    [
      'regalar la cuenta con la del catálogo, desde la terminal',
      c => applyPredefinedDiscount(m.venueId, c.orderId, catalogo.regala, membresia, {}),
    ],
    [
      'regalar la cuenta con «Cortesía» de la terminal',
      c => applyManualDiscount(m.venueId, c.orderId, 'COMP', 100, 'x', membresia, undefined, {}),
    ],
    [
      'regalarla con el 100 % con que la mandan las terminales viejas',
      c => applyManualDiscount(m.venueId, c.orderId, 'PERCENTAGE', 100, 'x', membresia, undefined, {}),
    ],
    ['regalar la cuenta con un cupón', c => applyCouponCode(m.venueId, c.orderId, catalogo.cuponQueRegala, membresia, true)],
    // Un % o un fijo que deja los productos en $0 es una cortesía (hz:e0b12f00:D1).
    [
      'dejarla en $0 con un descuento a mano en la mesa',
      c => applyOrderDiscount(m.venueId, c.orderId, manual('PERCENTAGE', 100), m.staffId, true),
    ],
    [
      'dejarla en $0 con un fijo a mano en la terminal',
      c => applyManualDiscount(m.venueId, c.orderId, 'FIXED_AMOUNT', 500, 'x', membresia, undefined, {}),
    ],
    [
      'dejarla en $0 con un descuento libre en la terminal',
      c =>
        applyDiscount(m.venueId, c.orderId, {
          type: 'PERCENTAGE',
          value: 100,
          expectedVersion: c.version,
          puedeRegalar: true,
          ...quien(),
        }),
    ],
    ['confirmar una cortesía pendiente', cortesiaPendiente],
    ['separar el renglón cubierto', c => splitOrderItems(m.venueId, c.orderId, [c.renglon], m.staffId)],
    ['separar el otro renglón', c => splitOrderItems(m.venueId, c.orderId, [c.jugo!], m.staffId)],
    ['separar por asiento', c => splitOrderBySeat(m.venueId, c.orderId, m.staffId)],
    ['juntar otra cuenta en ésta', c => mergeOrders(m.venueId, c.orderId, c.otra, m.staffId)],
    ['juntar ésta en otra cuenta', c => mergeOrders(m.venueId, c.otra, c.orderId, m.staffId)],
    ['la cola: agregar una ronda', c => porLaCola('ADD_ITEMS', { orderId: c.orderId, items: [{ productId: jugo, quantity: 1 }] })],
    [
      'la cola: separar por producto',
      c => porLaCola('SPLIT_ORDER', { orderId: c.orderId, itemRefs: [{ id: c.renglon }], newLocalOrderId: randomUUID() }),
    ],
    ['la cola: juntar ésta en otra', c => porLaCola('MERGE_ORDERS', { orderId: c.otra, sourceOrderId: c.orderId, porCuenta: true })],
    ['la cola: regalar la cuenta', c => porLaCola('COMP_ORDER', { orderId: c.orderId, reason: 'x' })],
    [
      'la cola: regalarle hasta $10 con la del catálogo',
      c => porLaCola('APPLY_DISCOUNT', { orderId: c.orderId, discountId: catalogo.regalaHasta10 }),
    ],
  ]

  describe.each(FRENADOS)('%s', (_nombre, corre) => {
    it('🔴 con algo del paquete: 400 con su texto y nada cambia', async () => {
      const c = await cubierto()
      const antes = await foto()
      expect(await desenlace(corre(c))).toBe(RECHAZO)
      expect(await foto()).toEqual(antes)
    })

    it('el mismo pedido sin paquete: como siempre', async () => {
      expect(await desenlace(corre(await sinPaquete()))).not.toContain(CODIGO)
    })
  })

  // De los $100 (el shake ya va en $20) sale lo mismo que en cualquier cuenta de $100.
  const REBAJAN: Array<[nombre: string, corre: (c: Caso) => Promise<unknown>, queda: number]> = [
    ['un descuento del catálogo en la mesa', c => applyOrderDiscount(m.venueId, c.orderId, catalogo.diez, m.staffId), 90],
    ['un descuento a mano en la mesa', c => applyOrderDiscount(m.venueId, c.orderId, manual('FIXED_AMOUNT', 15), m.staffId), 85],
    ['un descuento del catálogo en la terminal', c => applyPredefinedDiscount(m.venueId, c.orderId, catalogo.diez, membresia), 90],
    ['un descuento a mano en la terminal', c => applyManualDiscount(m.venueId, c.orderId, 'PERCENTAGE', 25, 'x', membresia), 75],
    [
      'un descuento a un renglón en la terminal',
      c =>
        applyDiscount(m.venueId, c.orderId, {
          type: 'PERCENTAGE',
          value: 50,
          itemIds: [c.jugo!],
          expectedVersion: c.version,
          ...quien(),
        }),
      60,
    ],
    ['los descuentos automáticos', c => applyAutomaticDiscounts(m.venueId, c.orderId, membresia), 100],
    ['un cupón', c => applyCouponCode(m.venueId, c.orderId, catalogo.cupon, membresia), 90],
    ['el cobro por servicio', c => applyServiceCharge(m.venueId, c.orderId, servicio, m.staffId), 110],
    ['los comensales, con su cobro por servicio', c => updateOrderDetails(m.venueId, c.orderId, { covers: 6 }), 110],
    ['ponerlo en una mesa', c => moveOrderToTable(m.venueId, c.orderId, mesaId), 100],
    [
      'la cola: un descuento',
      c => porLaCola('APPLY_DISCOUNT', { orderId: c.orderId, discountId: catalogo.diez }).then(r => (r === 'ACKED' ? 'OK' : r)),
      90,
    ],
  ]
  it.each(REBAJAN)('🔴 %s: entra y la cuenta se recalcula', async (_nombre, corre, queda) => {
    const c = await cubierto()
    const { items } = await cuenta(c.orderId)
    expect(await desenlace(corre(c))).toBe('OK')
    const despues = await cuenta(c.orderId)
    expect(Number(despues.total)).toBe(queda)
    expect(despues.items.map(i => [i.id, i.quantity, Number(i.unitPrice), i.isCortesia])).toEqual(
      items.map(i => [i.id, i.quantity, Number(i.unitPrice), i.isCortesia]),
    )
  })

  it('quitar un descuento y un cobro por servicio: la cuenta regresa a lo que era', async () => {
    const c = await cubierto()
    const fila = () => prisma.orderDiscount.findFirstOrThrow({ where: { orderId: c.orderId }, select: { id: true } })
    await applyOrderDiscount(m.venueId, c.orderId, catalogo.diez, m.staffId)
    await removeOrderDiscount(m.venueId, c.orderId, (await fila()).id, m.staffId)
    expect(await total(c.orderId)).toBe(100)
    await applyPredefinedDiscount(m.venueId, c.orderId, catalogo.diez, membresia)
    await removeDiscount(m.venueId, c.orderId, (await fila()).id, m.staffId!)
    expect(await total(c.orderId)).toBe(100)
    await applyServiceCharge(m.venueId, c.orderId, servicio, m.staffId)
    const puesto = await prisma.orderServiceCharge.findFirstOrThrow({ where: { orderId: c.orderId }, select: { id: true } })
    await removeServiceCharge(m.venueId, c.orderId, puesto.id, m.staffId)
    expect(await total(c.orderId)).toBe(100)
  })

  it('🔴 puntos y premio: entran sobre lo que falta por pagar', async () => {
    const c = await cubierto()
    await prisma.customer.update({ where: { id: ana.id }, data: { loyaltyPoints: 1000 } })
    await redeemPointsToOrder(m.venueId, c.orderId, ana.id, 30, m.staffId)
    expect(await total(c.orderId)).toBe(70)

    await pedir([conProteina(2, { conPaquete: 1 })], '135.00')
    const conDos = await suCaso()
    const { id: stampCardId } = await prisma.stampCard.create({
      data: { customerId: ana.id, venueId: m.venueId, cycle: 1, stampsRequired: 7, stampsEarned: 7, completedAt: new Date() },
    })
    const { id: premioId } = await prisma.stampReward.create({
      data: {
        stampCardId,
        customerId: ana.id,
        venueId: m.venueId,
        rewardType: 'FREE_PRODUCT',
        rewardLabel: 'Shake gratis',
        parts: [{ tipo: 'PRODUCTO', productId: shake, nombre: 'Shake' }] as Prisma.InputJsonValue,
      },
    })
    await redeemStampReward(m.venueId, conDos.orderId, premioId, { origen: { tipo: 'PANEL' }, staffId: m.staffId })
    expect(await total(conDos.orderId)).toBe(40)
  })

  it('🔴 cobrar lo que falta en efectivo: queda pagado, y desde ahí mandan las reglas de una cuenta pagada', async () => {
    await compra(1)
    await pedir([conProteina(1, { conPaquete: 1 })], '20.00')
    const c = await suCaso()
    await payCashOrder(m.venueId, c.orderId, { amount: 2_000, tip: 0, staffId: m.staffId, idempotencyKey: randomUUID() })
    expect(await cuenta(c.orderId)).toMatchObject({ paymentStatus: 'PAID' })
    expect(await prisma.payment.count({ where: { orderId: c.orderId, status: 'COMPLETED' } })).toBe(1)
    const { version } = await cuenta(c.orderId)
    expect(await desenlace(addItemsToOrder(m.venueId, c.orderId, [{ productId: jugo, quantity: 1 }], version, true))).toContain(
      'Cannot add items to a paid order',
    )
  })

  it('🔴 cancelarlo completo no está frenado, tampoco con un descuento puesto', async () => {
    const c = await cubierto()
    await applyOrderDiscount(m.venueId, c.orderId, catalogo.diez, m.staffId)
    await cancelOrder(m.venueId, c.orderId, 'Ya no lo quiso', m.staffId)
    expect(await cuenta(c.orderId)).toMatchObject({ status: 'CANCELLED' })
  })

  it('🔴 el que se pidió para la salida de su clase se frena igual: su gasto está en el pedido guardado', async () => {
    await compra(10)
    const reserva = await m.reserva(await m.clase(a('08:00')), { customerId: ana.id })
    await m.ajustar({ hours: ADMITE_SALIDAS.hours })
    await pedir([conProteina(1, { conPaquete: 1 }), unJugo()], '100.00', {
      modalidad: 'AL_LLEGAR',
      salidaCodigo: reserva.confirmationCode,
      salidaVista: a('09:00').toISOString(),
    })
    const { id: guardadoId } = await prisma.onlineOrderGuardado.findFirstOrThrow({ where: { customerId: ana.id }, select: { id: true } })
    const now = new Date(a('09:00').getTime() - H / 12)
    await yaLlego({ venueId: m.venueId, guardadoId, staffId: m.staffId!, now })
    const c = await suCaso()
    expect(await prisma.creditTransaction.findMany({ where: { customerId: ana.id }, select: { orderId: true, guardadoId: true } })).toEqual(
      [{ orderId: null, guardadoId }],
    )
    const antes = await foto()
    expect(await desenlace(removeOrderItem(m.venueId, c.orderId, c.renglon, c.version))).toBe(RECHAZO)
    expect(await desenlace(compWholeOrder({ venueId: m.venueId, orderId: c.orderId, reason: 'x', staffId: m.staffId }))).toBe(RECHAZO)
    expect(await foto()).toEqual(antes)
    expect(await desenlace(applyOrderDiscount(m.venueId, c.orderId, catalogo.diez, m.staffId))).toBe('OK')
  })

  it('🔴 si el crédito ya regresó, o lo que se devolvió fue un paquete comprado ahí, la cuenta se mueve como siempre', async () => {
    const c = await cubierto()
    await withDeadlockRetry(tx => regresarPaqueteEnTx(tx, { venueId: m.venueId, folio: 'ITEST', orderId: c.orderId }), {
      etiqueta: 'itest.regresar',
    })
    expect(await desenlace(removeOrderItem(m.venueId, c.orderId, c.jugo!, c.version))).toBe('OK')

    const { id: creditPackPurchaseId, itemBalances } = await compra(10)
    const comprado = await sinPaquete()
    // Lo que escribe la devolución de un paquete comprado en ese pedido: un regreso en negativo, sin ningún gasto.
    const devuelto = { venueId: m.venueId, customerId: ana.id, creditPackPurchaseId, creditItemBalanceId: itemBalances[0].id }
    await prisma.creditTransaction.create({ data: { ...devuelto, type: 'REFUND', quantity: -10, orderId: comprado.orderId } })
    expect(await desenlace(removeOrderItem(m.venueId, comprado.orderId, comprado.renglon, comprado.version))).toBe('OK')
  })

  it('🔴 lo cubierto sigue frenado aunque en el mismo pedido se devolviera un paquete comprado y otro crédito ya regresara', async () => {
    const c = await cubierto()
    const { id: creditPackPurchaseId, itemBalances } = await compra(10)
    const otro = {
      venueId: m.venueId,
      customerId: ana.id,
      creditPackPurchaseId,
      creditItemBalanceId: itemBalances[0].id,
      orderId: c.orderId,
    }
    await prisma.creditTransaction.createMany({
      data: [
        { ...otro, type: 'REDEEM', quantity: -2 },
        { ...otro, type: 'REFUND', quantity: 2 },
        { ...otro, type: 'REFUND', quantity: -8 },
      ],
    })
    expect(await desenlace(removeOrderItem(m.venueId, c.orderId, c.jugo!, c.version))).toBe(RECHAZO)
  })

  it('🔴 por la cola sin red el rechazo es definitivo, y repetirlo contesta el mismo texto', async () => {
    const c = await cubierto()
    const id = randomUUID()
    const payload = { orderId: c.orderId, items: [{ productId: jugo, quantity: 1 }] }
    const primero = await enLaCola('ADD_ITEMS', payload, id)
    expect(primero).toMatchObject({ status: 'REJECTED', errorCode: CODIGO, message: TEXTO })
    expect(await enLaCola('ADD_ITEMS', payload, id)).toMatchObject({ status: 'REJECTED', errorCode: CODIGO, message: TEXTO })
  })

  it('🔴 «Cambio» en la venta ya cobrada: lo del paquete no se cambia; lo demás, como siempre', async () => {
    await prisma.venueSettings.upsert({
      where: { venueId: m.venueId },
      create: { venueId: m.venueId, exchangesEnabled: true },
      update: { exchangesEnabled: true },
    })
    // Dos shakes iguales, uno con el paquete: son dos renglones del mismo producto y sólo uno se cambia.
    await compra(10)
    await pedir([{ productId: shake, quantity: 2, conPaquete: 1 }, unJugo()], '175.00')
    const { orderId, jugo: elJugo } = await suCaso()
    await payCashOrder(m.venueId, orderId, { amount: 17_500, tip: 0, staffId: m.staffId, idempotencyKey: randomUUID() })
    const { items } = await cuenta(orderId)
    const elCubierto = items.find(i => i.productId === shake && Number(i.unitPrice) === 0)!.id
    const elPagado = items.find(i => i.productId === shake && Number(i.unitPrice) === 95)!.id
    const { id: originalPaymentId } = await prisma.payment.findFirstOrThrow({ where: { orderId }, select: { id: true } })

    const { fields, itemExtras } = await exchangeDetailFields(prisma, m.venueId, originalPaymentId)
    expect(fields).toMatchObject({ exchangeable: true, notExchangeableReason: null })
    expect([elCubierto, elPagado, elJugo!].map(id => itemExtras.get(id)!.notExchangeableReason)).toEqual([
      'NOTHING_LEFT_TO_REFUND',
      null,
      null,
    ])

    /** Por otro del mismo producto: parejo, así que hoy entraría sin cobrar nada. */
    const cambia = async (...renglones: string[]) => {
      const { items: suyos } = await cuenta(orderId)
      return createExchange({
        venueId: m.venueId,
        actorStaffId: m.staffId!,
        body: {
          idempotencyKey: randomUUID(),
          originalPaymentId,
          returned: renglones.map(orderItemId => ({ orderItemId, quantity: 1, restock: false, reason: 'TASTE' as const })),
          taken: renglones.map(id => ({ productId: suyos.find(i => i.id === id)!.productId!, quantity: 1 })),
          settlement: { kind: 'EVEN', method: null, expectedDifferenceCents: 0 },
          staffId: m.staffId!,
          deviceId: 'caja-itest',
          createdAtLocal: new Date().toISOString(),
        },
      })
    }
    const antes = [await foto(), await prisma.exchange.count({ where: { venueId: m.venueId } })]
    for (const renglones of [[elCubierto], [elJugo!, elCubierto]])
      await expect(cambia(...renglones)).rejects.toMatchObject({
        statusCode: 422,
        code: 'EXCHANGE_ITEM_NOT_RETURNABLE',
        details: { orderItemId: elCubierto, reason: 'NOTHING_LEFT_TO_REFUND' },
      })
    expect([await foto(), await prisma.exchange.count({ where: { venueId: m.venueId } })]).toEqual(antes)
    expect((await cambia(elPagado, elJugo!)).exchange.status).toBe('COMPLETED')
  })

  it('🔴 una cuenta normal de la caja no hace ninguna consulta más: sólo la de siempre', async () => {
    const pedido = jest.fn((q: Prisma.OnlineOrderFindFirstArgs) => prisma.onlineOrder.findFirst(q))
    // Cualquier otra tabla que lea la guarda truena aquí.
    const espia = { onlineOrder: { findFirst: pedido } } as unknown as Parameters<typeof assertCardOrderMoneyFrozenInTx>[0]
    await assertCardOrderMoneyFrozenInTx(espia, { venueId: m.venueId, orderId: await deLaCaja() })
    expect(pedido).toHaveBeenCalledTimes(1)
  })
})
