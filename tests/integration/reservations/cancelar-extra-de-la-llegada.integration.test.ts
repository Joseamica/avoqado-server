/**
 * Integration (REAL DB) — hz:97e5caff:D4: cancelar un producto que se agregó por error a la cuenta que abrió la llegada de una cita.
 *
 * Antes: la CAJERA le agregaba un shampoo de $150 a la cuenta equivocada y ya no había cómo quitarlo: ni «Cancelar producto» (sólo Mesas),
 * ni «Deshacer llegada» (la cuenta trae algo de más), ni cancelar la cuenta si traía anticipo. Aquí se prueba lo que sostiene el SERVIDOR:
 * sale sólo lo agregado, una vez, con motivo, y la cuenta nunca queda en lo cobrado o por debajo.
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test'

import '../../__helpers__/integration-setup'
import { randomUUID } from 'node:crypto'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { checkInReservationAndOpenOrder, deshacerLlegada } from '@/services/reservation/checkIn.service'
import { createOrderWithItems, getOrder, payCashOrder } from '@/services/mobile/order.mobile.service'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { voidOrderItem } from '@/services/mobile/void-item.mobile.service'
import { addItemsToOrder } from '@/services/tpv/order.tpv.service'

jest.mock('@/communication/sockets/managers/socketManager', () => {
  const broadcastToVenue = jest.fn()
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => ({ broadcastToVenue })), broadcastToVenue }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))

const RUN = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`

describe('hz:97e5caff:D4 — cancelar lo agregado a la cuenta que abrió la llegada (integration, real DB)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let staffId: string
  let corteId: string
  let shampooId: string
  let gelId: string
  let customerId: string
  let packId: string
  let k = 0

  /** La clienta llega a su corte de $200 (con [anticipo] pagado en línea, si lo hay): nace su cuenta RES-…. */
  const llegada = async (anticipo = 0, conPaquete = false) => {
    const r = await prisma.reservation.create({
      data: {
        venueId: venueId!,
        confirmationCode: `ITEST-CEX-${RUN}-${++k}`,
        startsAt: new Date(Date.now() + 3600_000),
        endsAt: new Date(Date.now() + 7200_000),
        blockedEndsAt: new Date(Date.now() + 7200_000),
        duration: 60,
        status: 'CONFIRMED',
        productId: corteId,
        customerId,
        guestName: 'Ana',
        statusLog: [{ status: 'CONFIRMED', at: new Date(Date.now() - 60_000).toISOString(), by: null }],
        ...(anticipo > 0 && {
          depositAmount: new Prisma.Decimal(anticipo),
          depositStatus: 'PAID' as const,
          depositPaidAt: new Date(),
          depositProcessorRef: `pi_cex_${RUN}_${k}`,
        }),
      },
    })
    if (conPaquete) {
      const compra = await prisma.creditPackPurchase.create({
        data: { venueId: venueId!, customerId, creditPackId: packId, amountPaid: new Prisma.Decimal(900), status: 'ACTIVE' },
      })
      const saldo = await prisma.creditItemBalance.create({
        data: { creditPackPurchaseId: compra.id, productId: corteId, originalQuantity: 5, remainingQuantity: 4 },
      })
      await prisma.creditTransaction.create({
        data: {
          venueId: venueId!,
          customerId,
          creditPackPurchaseId: compra.id,
          creditItemBalanceId: saldo.id,
          type: 'REDEEM',
          quantity: -1,
          reservationId: r.id,
        },
      })
    }
    const { orderId } = await checkInReservationAndOpenOrder({
      reservationId: r.id,
      venueId: venueId!,
      actor: { type: 'HUMAN', staffId },
      source: 'DASHBOARD',
      now: new Date(),
    })
    return { reservationId: r.id, orderId: orderId! }
  }

  /** Lo que manda el POS al agregar: con su llave, sobre la cuenta como está. Devuelve el id del renglón que nació. */
  const agregar = async (orderId: string, productId = shampooId, llave: string = randomUUID()) => {
    await addItemsToOrder(
      venueId!,
      orderId,
      [{ productId, quantity: 1, externalId: `sync:${llave}:0` }] as any,
      await version(orderId),
      true,
    )
    return (await prisma.orderItem.findFirstOrThrow({ where: { orderId, externalId: `sync:${llave}:0` }, select: { id: true } })).id
  }

  const version = async (orderId: string) =>
    (await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { version: true } })).version
  /** Cancela con la cuenta recién leída, como el POS; [vista] = la versión que la CAJERA tenía en pantalla. */
  const cancelar = async (orderId: string, itemId: string, vista?: number) =>
    voidOrderItem({
      venueId: venueId!,
      orderId,
      itemId,
      reason: 'Error de entrada',
      actorId: staffId,
      expectedVersion: vista ?? (await version(orderId)),
    })

  const cobrar = (orderId: string, pesos: number) =>
    payCashOrder(venueId!, orderId, { amount: pesos * 100, tip: 0, staffId, idempotencyKey: randomUUID() } as any)

  /** Folio de lo que queda: nombres de los productos y lo que se debe. */
  const queda = async (orderId: string) => {
    const o = await getOrder(venueId!, orderId)
    return { productos: o.items.map(i => i.productName).sort(), debe: o.preBillBalance!.remainingBalanceCents, total: o.total }
  }
  const reservado = async (orderId: string) =>
    (await prisma.orderItem.findFirstOrThrow({ where: { orderId, productId: corteId }, select: { id: true } })).id

  beforeAll(async () => {
    orgId = (await prisma.organization.create({ data: { name: 'ITEST CEX Org', email: `itest-cex-${RUN}@test.com`, phone: '5550000000' } }))
      .id
    venueId = (
      await prisma.venue.create({
        data: {
          name: 'ITEST CEX Venue',
          slug: `itest-cex-${RUN}`,
          organizationId: orgId,
          address: 'X',
          city: 'X',
          state: 'X',
          country: 'MX',
          zipCode: '00000',
          timezone: 'America/Mexico_City',
        },
      })
    ).id
    staffId = (
      await prisma.staff.create({
        data: {
          email: `caja-cex-${RUN}@test.com`,
          firstName: 'Caja',
          lastName: 'ITEST',
          venues: { create: { venueId, role: 'CASHIER', active: true } },
        },
      })
    ).id
    const category = await prisma.menuCategory.create({ data: { venueId, name: 'Servicios', slug: `serv-cex-${RUN}` } })
    const producto = async (name: string, price: number) =>
      (
        await prisma.product.create({
          data: { venueId: venueId!, sku: `CEX-${name}-${RUN}`, name, categoryId: category.id, price: new Prisma.Decimal(price) },
          select: { id: true },
        })
      ).id
    corteId = await producto('Corte', 200)
    shampooId = await producto('Shampoo', 150)
    gelId = await producto('Gel', 90)
    customerId = (await prisma.customer.create({ data: { venueId, firstName: 'Ana' }, select: { id: true } })).id
    packId = (
      await prisma.creditPack.create({
        data: { venueId, name: '5 cortes', price: 900, validityDays: 30, items: { create: [{ productId: corteId, quantity: 5 }] } },
        select: { id: true },
      })
    ).id
  })

  afterAll(async () => {
    const step = (fn: () => Promise<unknown>) => fn().catch(() => {})
    // 🔴 Sin fixture no se limpia NADA.
    if (!venueId) return
    await step(() => prisma.terminalPaymentRequest.deleteMany({ where: { venueId } }))
    await step(() => prisma.creditTransaction.deleteMany({ where: { venueId } }))
    await step(() => prisma.creditItemBalance.deleteMany({ where: { creditPackPurchase: { venueId } } }))
    await step(() => prisma.creditPackPurchase.deleteMany({ where: { venueId } }))
    await step(() => prisma.paymentEffect.deleteMany({ where: { venueId } }))
    await step(() => prisma.paymentAllocation.deleteMany({ where: { order: { venueId } } }))
    await step(() => prisma.payment.deleteMany({ where: { venueId } }))
    await step(() => prisma.orderDiscount.deleteMany({ where: { order: { venueId } } }))
    await step(() => prisma.orderAction.deleteMany({ where: { order: { venueId } } }))
    await step(() => prisma.orderItem.deleteMany({ where: { order: { venueId } } }))
    await step(() => prisma.order.deleteMany({ where: { venueId } }))
    await step(() => prisma.activityLog.deleteMany({ where: { venueId } }))
    await step(() => prisma.reservation.deleteMany({ where: { venueId } }))
    await step(() => prisma.creditPackItem.deleteMany({ where: { creditPack: { venueId } } }))
    await step(() => prisma.creditPack.deleteMany({ where: { venueId } }))
    await step(() => prisma.customer.deleteMany({ where: { venueId } }))
    await step(() => prisma.product.deleteMany({ where: { venueId } }))
    await step(() => prisma.menuCategory.deleteMany({ where: { venueId } }))
    await step(() => prisma.staffVenue.deleteMany({ where: { venueId } }))
    await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
    if (staffId) await step(() => prisma.staff.deleteMany({ where: { id: staffId } }))
    if (orgId) await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
    await prisma.$disconnect()
  })

  it('🔴 sale lo agregado, la cuenta vuelve a deber lo de la cita y queda quién, qué y por qué', async () => {
    const { orderId } = await llegada()
    const shampoo = await agregar(orderId)
    expect(await queda(orderId)).toEqual({ productos: ['Corte', 'Shampoo'], debe: 35000, total: 350 })

    expect(await cancelar(orderId, shampoo)).toMatchObject({ itemId: shampoo, total: 200, remainingBalance: 200 })

    expect(await queda(orderId)).toEqual({ productos: ['Corte'], debe: 20000, total: 200 })
    const accion = await prisma.orderAction.findFirstOrThrow({ where: { orderId, actionType: 'VOID' } })
    expect(accion).toMatchObject({ performedById: staffId, reason: 'Error de entrada' })
    expect(await prisma.activityLog.count({ where: { venueId, entityId: orderId, action: 'ITEM_VOIDED' } })).toBe(1)
    await cobrar(orderId, 200)
    expect(await getOrder(venueId!, orderId)).toMatchObject({ paymentStatus: 'PAID' })
  })

  it('la cuenta dice cuáles se pueden cancelar: lo agregado sí, lo reservado no; ya cobrada, ninguno', async () => {
    const { orderId } = await llegada()
    await agregar(orderId)
    const cuales = async () =>
      Object.fromEntries((await getOrder(venueId!, orderId)).items.map(i => [i.productName, (i as any).sePuedeCancelar]))
    expect(await cuales()).toEqual({ Corte: false, Shampoo: true })
    await cobrar(orderId, 350)
    expect(await cuales()).toEqual({ Corte: false, Shampoo: false })
  })

  it('🔴 lo que se reservó no sale por aquí, aunque haya algo agregado', async () => {
    const { orderId } = await llegada()
    await agregar(orderId)
    await expect(cancelar(orderId, await reservado(orderId))).rejects.toMatchObject({
      statusCode: 400,
      code: 'ORDER_ITEM_VOID_RESERVED',
    })
    expect((await queda(orderId)).productos).toEqual(['Corte', 'Shampoo'])
  })

  it('🔴 lo agregado por otro camino sin la llave del POS (la API de la terminal) ni se ofrece ni sale', async () => {
    const { orderId } = await llegada()
    await addItemsToOrder(venueId!, orderId, [{ productId: gelId, quantity: 1 }] as any, await version(orderId), true)
    const gel = (await getOrder(venueId!, orderId)).items.find(i => i.productId === gelId)!
    expect((gel as any).sePuedeCancelar).toBe(false)
    await expect(cancelar(orderId, gel.id)).rejects.toMatchObject({ code: 'ORDER_ITEM_VOID_RESERVED' })
  })

  it('🔴 alguien la cambió mientras la CAJERA elegía el motivo: no sale nada y se le dice', async () => {
    const { orderId } = await llegada()
    const shampoo = await agregar(orderId)
    const vista = await version(orderId)
    await agregar(orderId, gelId)
    await expect(cancelar(orderId, shampoo, vista)).rejects.toMatchObject({ statusCode: 409, code: 'VERSION_CONFLICT' })
    // Sin decir qué cuenta vio, tampoco: aquí la versión es obligatoria (Mesas sigue como estaba).
    await expect(
      voidOrderItem({ venueId: venueId!, orderId, itemId: shampoo, reason: 'Error de entrada', actorId: staffId }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'VERSION_CONFLICT' })
    expect((await queda(orderId)).productos).toEqual(['Corte', 'Gel', 'Shampoo'])
  })

  it('🔴 la cita se pagó con un paquete ($0): lo agregado sale, la cuenta vuelve a $0 y se puede deshacer la llegada', async () => {
    const { reservationId, orderId } = await llegada(0, true)
    expect(await queda(orderId)).toEqual({ productos: ['Corte'], debe: 0, total: 0 })
    const shampoo = await agregar(orderId)
    expect((await queda(orderId)).debe).toBe(15000)
    await cancelar(orderId, shampoo)
    expect(await queda(orderId)).toEqual({ productos: ['Corte'], debe: 0, total: 0 })
    const { cancelledOrder } = await deshacerLlegada({
      reservationId,
      venueId: venueId!,
      actor: { type: 'HUMAN', staffId },
      source: 'DASHBOARD',
      now: new Date(),
    })
    expect(cancelledOrder).toMatchObject({ id: orderId })
  })

  it('una venta de la caja sin mesa sigue sin dejarse, también con una ronda agregada', async () => {
    const venta = await createOrderWithItems(venueId!, {
      staffId,
      source: 'AVOQADO_ANDROID',
      orderType: 'TAKEOUT',
      items: [{ productId: corteId, quantity: 1 }],
      externalId: randomUUID(),
      payLater: true,
    } as any)
    const shampoo = await agregar(venta.id)
    await expect(cancelar(venta.id, shampoo)).rejects.toMatchObject({ code: 'ORDER_ITEM_VOID_NOT_TABLE' })
    expect((await getOrder(venueId!, venta.id)).items.every(i => (i as any).sePuedeCancelar === false)).toBe(true)
  })

  describe('con dinero ya puesto', () => {
    it('🔴 con el anticipo pagado en línea sí sale: la cuenta vuelve a deber lo que debía al llegar', async () => {
      const { orderId } = await llegada(80)
      expect((await queda(orderId)).debe).toBe(12000)
      const shampoo = await agregar(orderId)
      expect((await queda(orderId)).debe).toBe(27000)
      await cancelar(orderId, shampoo)
      expect(await queda(orderId)).toEqual({ productos: ['Corte'], debe: 12000, total: 200 })
      await cobrar(orderId, 120)
      expect(await getOrder(venueId!, orderId)).toMatchObject({ paymentStatus: 'PAID' })
    })

    it('🔴 con un abono hecho en la caja no, solo o junto al anticipo: primero se devuelve; devuelto, ya sale', async () => {
      for (const anticipo of [0, 80]) {
        const { orderId } = await llegada(anticipo)
        const shampoo = await agregar(orderId)
        await cobrar(orderId, 50)
        await expect(cancelar(orderId, shampoo)).rejects.toMatchObject({ statusCode: 400, code: 'CUENTA_CON_ABONO' })
        expect((await queda(orderId)).productos).toEqual(['Corte', 'Shampoo'])

        const abono = await prisma.payment.findFirstOrThrow({ where: { orderId, method: 'CASH', type: { not: 'REFUND' } } })
        await issueRefund({ venueId: venueId!, paymentId: abono.id, amount: 5000, reason: 'RETURNED_GOODS', staffId } as any)
        await cancelar(orderId, shampoo)
        expect(await queda(orderId)).toEqual({ productos: ['Corte'], debe: 20000 - anticipo * 100, total: 200 })
      }
    })

    it('🔴 un descuento dejaría la cuenta en lo ya pagado en línea o por debajo: no sale', async () => {
      const { orderId } = await llegada(180)
      const shampoo = await agregar(orderId)
      // $20 menos en toda la cuenta: $330 con el shampoo; sin él, $180 = lo que ya pagó en línea.
      await prisma.orderDiscount.create({ data: { orderId, type: 'FIXED_AMOUNT', name: 'ITEST', value: 20, amount: 20 } as any })
      await prisma.order.update({ where: { id: orderId }, data: { discountAmount: 20, total: 330, remainingBalance: 150 } })
      await expect(cancelar(orderId, shampoo)).rejects.toMatchObject({ statusCode: 400, code: 'CUENTA_CON_ABONO' })
      expect((await queda(orderId)).productos).toEqual(['Corte', 'Shampoo'])
    })

    it('🔴 la terminal la está cobrando: no sale hasta que termine', async () => {
      const { orderId } = await llegada()
      const shampoo = await agregar(orderId)
      await prisma.terminalPaymentRequest.create({
        data: {
          requestId: randomUUID(),
          venueId: venueId!,
          terminalId: `t-${RUN}`,
          orderId,
          amountCents: 35000,
          status: 'PENDING',
          expiresAt: new Date(Date.now() + 60_000),
          deliveryProvenance: { deliveries: [] },
        },
      })
      await expect(cancelar(orderId, shampoo)).rejects.toMatchObject({ statusCode: 409 })
      expect((await queda(orderId)).productos).toEqual(['Corte', 'Shampoo'])
    })
  })

  describe('dos a la vez', () => {
    it('🔴 el mismo producto desde dos cajas (o dos toques): sale una vez y nunca otro', async () => {
      const { orderId } = await llegada()
      const shampoo = await agregar(orderId)
      await agregar(orderId, shampooId) // otro shampoo igual, que sí es de ella
      const salidas = await Promise.allSettled([cancelar(orderId, shampoo), cancelar(orderId, shampoo)])
      expect(salidas.filter(s => s.status === 'fulfilled')).toHaveLength(1)
      expect(await queda(orderId)).toEqual({ productos: ['Corte', 'Shampoo'], debe: 35000, total: 350 })
      await expect(cancelar(orderId, shampoo)).rejects.toMatchObject({ statusCode: 404 })
    })

    it('🔴 dos productos distintos desde dos cajas: lo que salga cuadra con lo que se debe', async () => {
      const { orderId } = await llegada()
      const [shampoo, gel] = [await agregar(orderId), await agregar(orderId, gelId)]
      const salidas = await Promise.allSettled([cancelar(orderId, shampoo), cancelar(orderId, gel)])
      expect(salidas.some(s => s.status === 'fulfilled')).toBe(true)
      for (const [i, id] of [shampoo, gel].entries()) if (salidas[i].status === 'rejected') await cancelar(orderId, id)
      expect(await queda(orderId)).toEqual({ productos: ['Corte'], debe: 20000, total: 200 })
    })

    it('🔴 otra caja la cobra completa mientras: o se cobró con el shampoo, o salió y no quedó pagada de más sin decirlo', async () => {
      const { orderId } = await llegada()
      const shampoo = await agregar(orderId)
      const [quitado] = await Promise.allSettled([cancelar(orderId, shampoo), cobrar(orderId, 350)])
      const o = await getOrder(venueId!, orderId)
      expect(o.paymentStatus).toBe('PAID')
      const cobrado = await prisma.payment.aggregate({ where: { orderId, status: 'COMPLETED' }, _sum: { amount: true } })
      // `payCash` registra lo que la cuenta debe y el resto es cambio: lo cobrado siempre es lo que vale la cuenta.
      expect(Number(cobrado._sum.amount)).toBe(quitado.status === 'fulfilled' ? 200 : 350)
      expect(o.total).toBe(Number(cobrado._sum.amount))
    })
  })

  it('🔴 la misma ronda que llega otra vez (venía atrasada en la red) no revive lo cancelado', async () => {
    const { orderId } = await llegada()
    const llave = randomUUID()
    await cancelar(orderId, await agregar(orderId, shampooId, llave))
    await addItemsToOrder(
      venueId!,
      orderId,
      [{ productId: shampooId, quantity: 1, externalId: `sync:${llave}:0` }] as any,
      await version(orderId),
      true,
    )
    expect(await queda(orderId)).toEqual({ productos: ['Corte'], debe: 20000, total: 200 })
  })

  it('🔴 «Deshacer llegada» se negaba por el shampoo; ya cancelado, se deshace y se lleva la cuenta', async () => {
    const { reservationId, orderId } = await llegada()
    const deshacer = () =>
      deshacerLlegada({ reservationId, venueId: venueId!, actor: { type: 'HUMAN', staffId }, source: 'DASHBOARD', now: new Date() })
    const shampoo = await agregar(orderId)
    await expect(deshacer()).rejects.toMatchObject({ code: 'CHECK_IN_UNDO_ORDER_HAS_ITEMS' })
    await cancelar(orderId, shampoo)
    expect((await deshacer()).cancelledOrder).toMatchObject({ id: orderId })
  })
})
