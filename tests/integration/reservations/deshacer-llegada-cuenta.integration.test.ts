/**
 * Integration (REAL DB) — hz:nube0000:na59c6c6: «Deshacer llegada» regresa todo a como estaba antes de llegar, también la cuenta.
 *
 * Antes: RECEPCIÓN marcaba la llegada de la Ana equivocada → nacía su cuenta de $200 → al deshacerla, la reserva volvía a
 * «Confirmada» y la cuenta se quedaba abierta en la caja, por cobrar, de alguien que no llegó. Ahora se cancela en el mismo paso;
 * si ya se cobró, se está cobrando o trae otros productos, no se deshace nada.
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test'

import '../../__helpers__/integration-setup'
import { randomUUID } from 'node:crypto'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import {
  checkInReservation,
  checkInReservationAndOpenOrder,
  deshacerCancelaCuentaAjena,
  deshacerLlegada,
  type CheckInActor,
} from '@/services/reservation/checkIn.service'
import { cancelOrder, createOrderWithItems, payCashOrder, splitOrderItems } from '@/services/mobile/order.mobile.service'
import { cancelClassSession } from '@/services/dashboard/classSession.dashboard.service'
import { addItemsToOrder } from '@/services/tpv/order.tpv.service'
import { socketManager } from '@/communication/sockets/managers/socketManager'

jest.mock('@/communication/sockets/managers/socketManager', () => {
  const broadcastToVenue = jest.fn()
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => ({ broadcastToVenue })), broadcastToVenue }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))

const RUN = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`
const avisos = (socketManager as unknown as { broadcastToVenue: jest.Mock }).broadcastToVenue

describe('hz:nube0000:na59c6c6 — deshacer la llegada cancela la cuenta que abrió (integration, real DB)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let staffId: string | undefined
  let actor: CheckInActor
  let corteId: string
  let shampooId: string
  let customerId: string
  let packId: string
  let k = 0

  const cita = (extra: Partial<Prisma.ReservationUncheckedCreateInput> = {}) =>
    prisma.reservation.create({
      data: {
        venueId: venueId!,
        confirmationCode: `ITEST-DES-${RUN}-${++k}`,
        startsAt: new Date(Date.now() + 3600_000),
        endsAt: new Date(Date.now() + 7200_000),
        blockedEndsAt: new Date(Date.now() + 7200_000),
        duration: 60,
        status: 'CONFIRMED',
        productId: corteId,
        customerId,
        guestName: 'Ana',
        statusLog: [{ status: 'CONFIRMED', at: new Date(Date.now() - 60_000).toISOString(), by: null }],
        ...extra,
      },
    })

  const conAnticipo = (importe: number) =>
    cita({
      depositAmount: new Prisma.Decimal(importe),
      depositStatus: 'PAID',
      depositPaidAt: new Date(),
      depositProcessorRef: `pi_itest_${RUN}_${++k}`,
    })

  const llegada = (reservationId: string) =>
    checkInReservationAndOpenOrder({ reservationId, venueId: venueId!, actor, source: 'DASHBOARD', now: new Date() })

  /** La llegada se guarda y su cuenta NO se abre (lo que deja una apertura que falló). */
  const llegadaSinCuenta = (reservationId: string) =>
    prisma.$transaction(tx => checkInReservation(tx, { reservationId, venueId: venueId!, actor, source: 'DASHBOARD', now: new Date() }))

  const deshacer = (reservationId: string, extra: { llegadaVista?: Date } = {}) =>
    deshacerLlegada({ reservationId, venueId: venueId!, actor, source: 'DASHBOARD', now: new Date(), ...extra })

  /** «Inscribir y cobrar» en la caja: la venta queda ligada a la reserva, que sigue «Confirmada». */
  const ventaEnLaCaja = (reservationId: string) =>
    createOrderWithItems(venueId!, {
      staffId: staffId!,
      source: 'AVOQADO_ANDROID',
      orderType: 'TAKEOUT',
      items: [{ productId: corteId, quantity: 1 }],
      externalId: randomUUID(),
      reservationId,
    } as any)

  const cobrarEnEfectivo = (orderId: string, pesos: number, extra: Record<string, unknown> = {}) =>
    payCashOrder(venueId!, orderId, { amount: pesos * 100, tip: 0, staffId: staffId!, idempotencyKey: randomUUID(), ...extra } as any)

  const agregar = async (orderId: string, productId: string, quantity = 1) => {
    const { version } = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { version: true } })
    return addItemsToOrder(venueId!, orderId, [{ productId, quantity }] as any, version, true)
  }

  /** Una reserva cuya clase se pagó con un paquete de 5: su cuenta nace en $0. */
  const citaDePaquete = async () => {
    const r = await cita()
    const compra = await prisma.creditPackPurchase.create({
      data: { venueId: venueId!, customerId, creditPackId: packId, amountPaid: new Prisma.Decimal(1000), status: 'ACTIVE' },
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
    return { r, saldoId: saldo.id }
  }

  const reservaDe = (id: string) => prisma.reservation.findUniqueOrThrow({ where: { id } })
  const cuentaDe = (id: string) => prisma.order.findUniqueOrThrow({ where: { id } })
  const vivas = (reservationId: string) =>
    prisma.order.findMany({ where: { venueId, reservationId, status: { notIn: ['CANCELLED', 'DELETED'] } } })

  beforeAll(async () => {
    orgId = (await prisma.organization.create({ data: { name: 'ITEST DES Org', email: `itest-des-${RUN}@test.com`, phone: '5550000000' } }))
      .id
    venueId = (
      await prisma.venue.create({
        data: {
          name: 'ITEST DES Venue',
          slug: `itest-des-${RUN}`,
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
          email: `recep-des-${RUN}@test.com`,
          firstName: 'Recepción',
          lastName: 'ITEST',
          venues: { create: { venueId, role: 'CASHIER', active: true } },
        },
      })
    ).id
    actor = { type: 'HUMAN', staffId }
    const category = await prisma.menuCategory.create({ data: { venueId, name: 'Servicios', slug: `serv-des-${RUN}` } })
    const producto = async (name: string, price: number) =>
      (
        await prisma.product.create({
          data: { venueId: venueId!, sku: `DES-${name}-${RUN}`, name, categoryId: category.id, price: new Prisma.Decimal(price) },
          select: { id: true },
        })
      ).id
    corteId = await producto('Corte', 200)
    shampooId = await producto('Shampoo', 150)
    customerId = (await prisma.customer.create({ data: { venueId, firstName: 'Ana' }, select: { id: true } })).id
    packId = (
      await prisma.creditPack.create({ data: { venueId, name: `Paquete ${RUN}`, price: new Prisma.Decimal(1000) }, select: { id: true } })
    ).id
  })

  beforeEach(() => avisos.mockReset())

  afterAll(async () => {
    const step = (fn: () => Promise<unknown>) => fn().catch(() => {})
    // 🔴 Sin fixture no se limpia NADA.
    if (!venueId) return
    await step(() => prisma.moneyAnomaly.deleteMany({ where: { venueId } }))
    await step(() => prisma.paymentEffect.deleteMany({ where: { venueId } }))
    await step(() => prisma.paymentAllocation.deleteMany({ where: { order: { venueId } } }))
    await step(() => prisma.payment.deleteMany({ where: { venueId } }))
    await step(() => prisma.orderItemModifier.deleteMany({ where: { orderItem: { order: { venueId } } } }))
    await step(() => prisma.orderItem.deleteMany({ where: { order: { venueId } } }))
    await step(() => prisma.order.deleteMany({ where: { venueId } }))
    await step(() => prisma.creditTransaction.deleteMany({ where: { venueId } }))
    await step(() => prisma.creditItemBalance.deleteMany({ where: { creditPackPurchase: { venueId } } }))
    await step(() => prisma.creditPackPurchase.deleteMany({ where: { venueId } }))
    await step(() => prisma.creditPack.deleteMany({ where: { venueId } }))
    await step(() => prisma.activityLog.deleteMany({ where: { venueId } }))
    await step(() => prisma.aggregatorBooking.deleteMany({ where: { venueId } }))
    await step(() => prisma.reservation.deleteMany({ where: { venueId } }))
    await step(() => prisma.classSession.deleteMany({ where: { venueId } }))
    await step(() => prisma.aggregatorConnection.deleteMany({ where: { venueId } }))
    await step(() => prisma.venueTenderTypeRevision.deleteMany({ where: { tenderType: { venueId } } }))
    await step(() => prisma.venueTenderType.deleteMany({ where: { venueId } }))
    await step(() => prisma.customer.deleteMany({ where: { venueId } }))
    await step(() => prisma.product.deleteMany({ where: { venueId } }))
    await step(() => prisma.menuCategory.deleteMany({ where: { venueId } }))
    await step(() => prisma.staffVenue.deleteMany({ where: { venueId } }))
    await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
    if (staffId) await step(() => prisma.staff.deleteMany({ where: { id: staffId } }))
    if (orgId) await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
    await prisma.$disconnect()
  })

  it('🔴 la cuenta sin cobrar que abrió la llegada se cancela en el mismo paso, se dice cuál fue y se avisa a las cajas', async () => {
    const r = await cita()
    const { orderId } = await llegada(r.id)
    const antes = await cuentaDe(orderId!)
    avisos.mockReset()

    const res = await deshacer(r.id)

    expect(res).toMatchObject({ outcome: 'UNDONE', cancelledOrder: { id: orderId, orderNumber: antes.orderNumber } })
    expect(await reservaDe(r.id)).toMatchObject({ status: 'CONFIRMED', checkedInAt: null })
    expect(await cuentaDe(orderId!)).toMatchObject({
      status: 'CANCELLED',
      reservationId: r.id,
      specialRequests: 'Cancelada: Se deshizo la llegada',
    })
    expect(await vivas(r.id)).toHaveLength(0)
    expect(avisos).toHaveBeenCalledWith(venueId, expect.anything(), expect.objectContaining({ orderId, status: 'CANCELLED' }))
    // Quién canceló la cuenta queda en la misma transacción que deshizo la llegada.
    const rastro = await prisma.activityLog.findFirstOrThrow({ where: { venueId, entityId: r.id, action: 'RESERVATION_CHECK_IN_UNDONE' } })
    expect(rastro).toMatchObject({ staffId, data: expect.objectContaining({ cancelledOrderId: orderId }) })
  })

  it('repetirlo (doble toque o respuesta perdida) contesta «ya estaba» y no cancela nada más', async () => {
    const r = await cita()
    await llegada(r.id)
    await deshacer(r.id)
    avisos.mockReset()

    expect(await deshacer(r.id)).toMatchObject({ outcome: 'ALREADY_UNDONE', cancelledOrder: null })
    expect(avisos).not.toHaveBeenCalled()
    expect(await prisma.activityLog.count({ where: { venueId, entityId: r.id, action: 'RESERVATION_CHECK_IN_UNDONE' } })).toBe(1)
  })

  it('🔴 la llegada siguiente abre su propia cuenta: una sola viva, por lo de la cita', async () => {
    const r = await cita()
    const primera = await llegada(r.id)
    await deshacer(r.id)
    const segunda = await llegada(r.id)

    expect(segunda.orderCreated).toBe(true)
    expect(segunda.orderId).not.toBe(primera.orderId)
    const [viva, ...otras] = await vivas(r.id)
    expect(otras).toHaveLength(0)
    expect(viva).toMatchObject({ id: segunda.orderId, paymentStatus: 'PENDING' })
    expect(Number(viva.total)).toBe(200)
  })

  it('🔴 si esa llegada no pudo abrir su cuenta, el reintento la abre: la cancelada por el deshacer no cuenta como «ya hubo»', async () => {
    const r = await cita()
    await llegada(r.id)
    await deshacer(r.id)
    expect((await llegadaSinCuenta(r.id)).outcome).toBe('CHECKED_IN')

    const reintento = await llegada(r.id)

    expect(reintento).toMatchObject({ outcome: 'already', orderCreated: true })
    expect((await vivas(r.id)).map(o => o.id)).toEqual([reintento.orderId])
  })

  it('regresión: si una persona canceló la cuenta de la llegada vigente, el reintento NO abre otra', async () => {
    const r = await cita()
    const { orderId } = await llegada(r.id)
    await cancelOrder(venueId!, orderId!, 'Se abrió por error', staffId!)

    expect(await llegada(r.id)).toMatchObject({ outcome: 'already', orderId: null, orderCreated: false })
    expect(await vivas(r.id)).toHaveLength(0)
  })

  it('🔴 clase pagada con paquete: su cuenta de $0 también se va, y la clase sigue apartada en la reserva', async () => {
    const { r, saldoId } = await citaDePaquete()
    const { orderId } = await llegada(r.id)
    expect(Number((await cuentaDe(orderId!)).total)).toBe(0)

    await deshacer(r.id)

    expect((await cuentaDe(orderId!)).status).toBe('CANCELLED')
    expect((await prisma.creditItemBalance.findUniqueOrThrow({ where: { id: saldoId } })).remainingQuantity).toBe(4)
  })

  it('🔴 esa cuenta ya la cerraron en $0 («Cerrar cuenta ($0.00)»): no hay nada que reembolsar, así que no frena', async () => {
    const { r } = await citaDePaquete()
    const { orderId } = await llegada(r.id)
    await cobrarEnEfectivo(orderId!, 0)
    const cerrada = await cuentaDe(orderId!)
    expect(cerrada).toMatchObject({ paymentStatus: 'PAID' })

    expect(await deshacer(r.id)).toMatchObject({ outcome: 'UNDONE', cancelledOrder: null })
    expect(await cuentaDe(orderId!)).toMatchObject({ status: cerrada.status, paymentStatus: 'PAID', version: cerrada.version })
    // La llegada de verdad usa la misma: la clase no se vuelve a cobrar.
    expect((await llegada(r.id)).orderId).toBe(orderId)
  })

  it('un abono devuelto completo: la cuenta volvió a deberse entera, así que también se cancela', async () => {
    const r = await cita()
    const { orderId } = await llegada(r.id)
    const pago = await prisma.payment.create({
      data: {
        venueId: venueId!,
        orderId: orderId!,
        amount: 50,
        tipAmount: 0,
        method: 'CASH',
        status: 'COMPLETED',
        type: 'REGULAR',
        feePercentage: 0,
        feeAmount: 0,
        netAmount: 50,
      },
    })
    await prisma.payment.create({
      data: {
        venueId: venueId!,
        orderId: orderId!,
        amount: -50,
        tipAmount: 0,
        method: 'CASH',
        status: 'COMPLETED',
        type: 'REFUND',
        feePercentage: 0,
        feeAmount: 0,
        netAmount: -50,
        processorData: { originalPaymentId: pago.id },
      },
    })

    await deshacer(r.id)
    expect((await cuentaDe(orderId!)).status).toBe('CANCELLED')
  })

  describe('lo que lo frena: no cambia NADA', () => {
    const nadaCambio = async (reservationId: string, orderId: string, antes: { status: string; version: number }) => {
      expect(await reservaDe(reservationId)).toMatchObject({ status: 'CHECKED_IN' })
      expect(await cuentaDe(orderId)).toMatchObject({ status: antes.status, version: antes.version })
      expect(avisos).not.toHaveBeenCalled()
    }

    it.each([
      ['sin anticipo', () => cita()],
      ['con anticipo pagado en línea', () => conAnticipo(80)],
    ])('🔴 su cuenta ya trae otro producto (%s): se niega, dice cuál cuenta y el producto sigue ahí', async (_, sembrar) => {
      const r = await sembrar()
      const { orderId } = await llegada(r.id)
      await agregar(orderId!, shampooId)
      const antes = await cuentaDe(orderId!)
      avisos.mockReset()

      const intento = deshacer(r.id)
      await expect(intento).rejects.toMatchObject({ statusCode: 409, code: 'CHECK_IN_UNDO_ORDER_HAS_ITEMS', details: { orderId } })
      await expect(intento).rejects.toThrow(antes.orderNumber)
      await nadaCambio(r.id, orderId!, antes)
      expect(Number(antes.total)).toBe(350)
    })

    it('🔴 más piezas del mismo servicio de las que se reservaron también cuentan como otro producto', async () => {
      const r = await cita()
      const { orderId } = await llegada(r.id)
      await agregar(orderId!, corteId)
      const antes = await cuentaDe(orderId!)
      avisos.mockReset()

      await expect(deshacer(r.id)).rejects.toMatchObject({ code: 'CHECK_IN_UNDO_ORDER_HAS_ITEMS' })
      await nadaCambio(r.id, orderId!, antes)
    })

    it('🔴 le separaron un servicio a otra cuenta, que se cobra aparte: ya no trae lo reservado, lo revisa una persona', async () => {
      const r = await cita({ productId: null, productIds: [corteId, shampooId] })
      const { orderId } = await llegada(r.id)
      const shampoo = await prisma.orderItem.findFirstOrThrow({ where: { orderId: orderId!, productId: shampooId } })
      await splitOrderItems(venueId!, orderId!, [shampoo.id], staffId!)
      const antes = await cuentaDe(orderId!)
      avisos.mockReset()

      await expect(deshacer(r.id)).rejects.toMatchObject({ statusCode: 409, code: 'CHECK_IN_UNDO_ORDER_HAS_ITEMS', details: { orderId } })
      await nadaCambio(r.id, orderId!, antes)
    })

    it('una cita de 3 lugares y dos veces el mismo servicio no es «otro producto»: se deshace', async () => {
      const r = await cita({ partySize: 3, productId: null, productIds: [corteId, corteId] })
      const { orderId } = await llegada(r.id)
      expect(Number((await cuentaDe(orderId!)).total)).toBe(1200)

      await deshacer(r.id)
      expect((await cuentaDe(orderId!)).status).toBe('CANCELLED')
    })

    it.each([
      ['cobrada', 200],
      ['con un abono', 50],
    ])('🔴 su cuenta ya está %s: se niega con el cobro y no lo toca', async (_, pesos) => {
      const r = await cita()
      const { orderId } = await llegada(r.id)
      await cobrarEnEfectivo(orderId!, pesos)
      const antes = await cuentaDe(orderId!)
      avisos.mockReset()

      await expect(deshacer(r.id)).rejects.toMatchObject({
        statusCode: 409,
        code: 'CHECK_IN_UNDO_HAS_PAYMENT',
        details: { orderId },
      })
      await nadaCambio(r.id, orderId!, antes)
    })
  })

  describe('lo que se vendió en la caja ANTES de llegar («Inscribir y cobrar») no lo abrió la llegada', () => {
    it('🔴 ya pagada: la llegada se deshace, esa venta sigue pagada y la llegada siguiente usa la misma', async () => {
      const r = await cita()
      const venta = await ventaEnLaCaja(r.id)
      await cobrarEnEfectivo(venta.id, 200)
      expect((await llegada(r.id)).orderId).toBe(venta.id)

      expect(await deshacer(r.id)).toMatchObject({ outcome: 'UNDONE', cancelledOrder: null })
      expect(await cuentaDe(venta.id)).toMatchObject({ paymentStatus: 'PAID', reservationId: r.id })
      expect((await llegada(r.id)).orderId).toBe(venta.id)
      expect(await vivas(r.id)).toHaveLength(1)
    })

    it('sin cobrar: la llegada se deshace y esa venta se queda como estaba, por cobrar', async () => {
      const r = await cita()
      const venta = await ventaEnLaCaja(r.id)
      const antes = await cuentaDe(venta.id)
      await llegada(r.id)

      expect(await deshacer(r.id)).toMatchObject({ outcome: 'UNDONE', cancelledOrder: null })
      expect(await cuentaDe(venta.id)).toMatchObject({ status: antes.status, paymentStatus: 'PENDING', version: antes.version })
    })
  })

  describe('dos a la vez', () => {
    it('🔴 la llegada abre su cuenta mientras otro la deshace: o sigue llegada con su cuenta, o confirmada sin ninguna', async () => {
      for (let vuelta = 0; vuelta < 5; vuelta += 1) {
        const r = await cita()
        await llegadaSinCuenta(r.id)
        await Promise.allSettled([llegada(r.id), deshacer(r.id)])
        const { status } = await reservaDe(r.id)
        expect({ status, vivas: (await vivas(r.id)).length }).toEqual(
          status === 'CHECKED_IN' ? { status: 'CHECKED_IN', vivas: 1 } : { status: 'CONFIRMED', vivas: 0 },
        )
      }
    })

    it('🔴 la caja cobra mientras otro deshace: gana uno, y nunca queda un cobro en una cuenta cancelada', async () => {
      for (let vuelta = 0; vuelta < 5; vuelta += 1) {
        const r = await cita()
        const { orderId } = await llegada(r.id)
        const [cobro, deshecho] = await Promise.allSettled([cobrarEnEfectivo(orderId!, 200), deshacer(r.id)])
        const cuenta = await cuentaDe(orderId!)
        const cobrado = await prisma.payment.count({ where: { orderId: orderId!, status: 'COMPLETED' } })
        expect(cobrado).toBe(cobro.status === 'fulfilled' ? 1 : 0)
        if (cobrado) expect(cuenta).toMatchObject({ paymentStatus: 'PAID', status: 'COMPLETED' })
        else expect({ deshecho: deshecho.status, cuenta: cuenta.status }).toEqual({ deshecho: 'fulfilled', cuenta: 'CANCELLED' })
      }
    })

    it('🔴 alguien agrega un producto mientras otro deshace: nunca se cancela una cuenta con otros productos', async () => {
      for (let vuelta = 0; vuelta < 5; vuelta += 1) {
        const r = await cita()
        const { orderId } = await llegada(r.id)
        const [agregado, deshecho] = await Promise.allSettled([agregar(orderId!, shampooId), deshacer(r.id)])
        const cuenta = await cuentaDe(orderId!)
        if (agregado.status === 'fulfilled') {
          expect(cuenta.status).not.toBe('CANCELLED')
          expect(deshecho.status).toBe('rejected')
        } else {
          expect(cuenta.status).toBe('CANCELLED')
        }
      }
    })
  })

  describe('a qué estado regresa y cuál llegada es', () => {
    it('🔴 pagó en línea y su historial sólo dice «Pendiente»: al deshacer vuelve a «Confirmada»', async () => {
      const r = await cita({
        confirmedAt: new Date(),
        statusLog: [{ status: 'PENDING', at: new Date(Date.now() - 60_000).toISOString(), by: null }],
      })
      await llegada(r.id)
      await deshacer(r.id)
      expect((await reservaDe(r.id)).status).toBe('CONFIRMED')
    })

    it('regresión: la que nadie había confirmado vuelve a «Pendiente»', async () => {
      const r = await cita({
        status: 'PENDING',
        statusLog: [{ status: 'PENDING', at: new Date(Date.now() - 60_000).toISOString(), by: null }],
      })
      await llegada(r.id)
      await deshacer(r.id)
      expect((await reservaDe(r.id)).status).toBe('PENDING')
    })

    it('🔴 la pantalla enseñaba una llegada que ya se deshizo y la clienta volvió a llegar: no se borra la nueva ni su cuenta', async () => {
      const r = await cita()
      await llegada(r.id)
      const laDeLaPantalla = (await reservaDe(r.id)).checkedInAt!
      await deshacer(r.id)
      await llegada(r.id)
      const nueva = (await reservaDe(r.id)).checkedInAt!

      await expect(deshacer(r.id, { llegadaVista: laDeLaPantalla })).rejects.toMatchObject({
        statusCode: 409,
        code: 'CHECK_IN_UNDO_NOT_APPLICABLE',
      })
      expect(await reservaDe(r.id)).toMatchObject({ status: 'CHECKED_IN', checkedInAt: nueva })
      expect(await vivas(r.id)).toHaveLength(1)

      expect((await deshacer(r.id, { llegadaVista: nueva })).outcome).toBe('UNDONE')
    })

    it('🔴 la clase se canceló con ella ya adentro: no regresa «Confirmada» a una clase que no va a haber', async () => {
      const clase = await prisma.classSession.create({
        data: {
          venueId: venueId!,
          productId: corteId,
          startsAt: new Date(Date.now() + 3600_000),
          endsAt: new Date(Date.now() + 7200_000),
          duration: 60,
          capacity: 10,
        },
      })
      const r = await cita({ classSessionId: clase.id })
      const { orderId } = await llegada(r.id)
      await cancelClassSession(venueId!, clase.id, staffId)

      await expect(deshacer(r.id)).rejects.toMatchObject({ statusCode: 409, code: 'CHECK_IN_UNDO_NOT_APPLICABLE' })
      expect((await reservaDe(r.id)).status).toBe('CHECKED_IN')
      expect((await cuentaDe(orderId!)).status).not.toBe('CANCELLED')
    })

    it('🔴 la reserva es de un pase (TotalPass/Wellhub): su llegada no se deshace desde aquí', async () => {
      const conexion = await prisma.aggregatorConnection.upsert({
        where: { webhookToken: `tok-des-${RUN}` },
        update: {},
        create: {
          venueId: venueId!,
          provider: 'TOTALPASS',
          externalPlaceId: `place-des-${RUN}`,
          webhookToken: `tok-des-${RUN}`,
          status: 'ACTIVE',
        },
      })
      const r = await cita()
      await prisma.aggregatorBooking.create({
        data: {
          venueId: venueId!,
          connectionId: conexion.id,
          provider: 'TOTALPASS',
          reservationId: r.id,
          externalBookingId: `bk-des-${RUN}`,
          externalUserId: 'socia-1',
          decision: 'ACCEPTED',
        },
      })
      await llegada(r.id)

      await expect(deshacer(r.id)).rejects.toMatchObject({ statusCode: 409, code: 'CHECK_IN_UNDO_NOT_APPLICABLE' })
      expect((await reservaDe(r.id)).status).toBe('CHECKED_IN')
    })
  })

  it('🔴 alguien canceló a mano la cuenta y luego se deshizo la llegada: la siguiente sí abre la suya aunque falle al primer intento', async () => {
    const r = await cita()
    const { orderId } = await llegada(r.id)
    await cancelOrder(venueId!, orderId!, 'Se abrió por error', staffId!)
    await deshacer(r.id)
    await llegadaSinCuenta(r.id)

    const reintento = await llegada(r.id)
    expect(reintento).toMatchObject({ outcome: 'already', orderCreated: true })
    expect((await vivas(r.id)).map(o => o.id)).toEqual([reintento.orderId])
  })

  describe('¿pide además el permiso de cancelar cuentas?', () => {
    const pide = (reservationId: string, quien: string) => deshacerCancelaCuentaAjena({ venueId: venueId!, reservationId, staffId: quien })

    it('🔴 la marcó otra persona y su cuenta está por cobrar: sí; quien la marcó corrige su propio toque: no', async () => {
      const r = await cita()
      await llegada(r.id)
      expect(await pide(r.id, 'otra-persona')).toBe(true)
      expect(await pide(r.id, staffId!)).toBe(false)
    })

    it('🔴 la marcó la clienta en el kiosco (no hay quién): sí', async () => {
      const r = await cita()
      await llegada(r.id)
      await prisma.reservation.update({ where: { id: r.id }, data: { checkedInByStaffId: null, checkInMethod: 'KIOSK_CODE' } })
      expect(await pide(r.id, staffId!)).toBe(true)
    })

    it('sin nada por cobrar no lo pide: clase de paquete, anticipo en línea (D14), llegada sin cuenta o ya deshecha', async () => {
      const { r: dePaquete } = await citaDePaquete()
      const deAnticipo = await conAnticipo(80)
      const deshecha = await cita()
      for (const { id } of [dePaquete, deAnticipo, deshecha]) await llegada(id)
      await deshacer(deshecha.id)
      const sinCuenta = await cita()
      await llegadaSinCuenta(sinCuenta.id)

      for (const { id } of [dePaquete, deAnticipo, deshecha, sinCuenta]) expect(await pide(id, 'otra-persona')).toBe(false)
    })
  })

  describe('dinero que llega cuando la reserva ya es otra', () => {
    const cobroTardio = async (cambio: Prisma.ReservationUncheckedUpdateInput) => {
      const r = await cita()
      const { orderId } = await llegada(r.id)
      await deshacer(r.id)
      await prisma.reservation.update({ where: { id: r.id }, data: cambio })
      await cobrarEnEfectivo(orderId!, 200, { isOfflineReplay: true })
      return { r, orderId: orderId! }
    }

    it('🔴 cobraron sin red a una persona y la reserva ya es de dos: la llegada cobra a las dos y queda un caso por revisar', async () => {
      const { r, orderId } = await cobroTardio({ partySize: 2 })

      expect(await cuentaDe(orderId)).toMatchObject({ paymentStatus: 'PAID', reservationId: null })
      const caso = await prisma.moneyAnomaly.findFirstOrThrow({ where: { venueId, reservationId: r.id } })
      expect(caso.category).toBe('MONEY_ON_APPOINTMENT_WITH_ANOTHER_ORDER')
      expect(Number(caso.amount)).toBe(200)

      const segunda = await llegada(r.id)
      expect(segunda.orderCreated).toBe(true)
      expect(Number((await cuentaDe(segunda.orderId!)).total)).toBe(400)
    })

    it('🔴 la reserva se cambió a otra clase: la cuenta pagada no se queda en el folio viejo sin que nadie lo sepa', async () => {
      const otra = await cita()
      const { r, orderId } = await cobroTardio({ status: 'CANCELLED', changedToReservationId: otra.id })

      expect(await cuentaDe(orderId)).toMatchObject({ paymentStatus: 'PAID', reservationId: null })
      expect(await prisma.moneyAnomaly.count({ where: { venueId, reservationId: r.id } })).toBe(1)
    })
  })

  it('efectivo de la caja sin red que llega después: la cuenta cancelada vive otra vez con su cobro, ligada a su cita', async () => {
    const r = await cita()
    const { orderId } = await llegada(r.id)
    await deshacer(r.id)

    await cobrarEnEfectivo(orderId!, 200, { isOfflineReplay: true })

    expect(await cuentaDe(orderId!)).toMatchObject({ paymentStatus: 'PAID', reservationId: r.id })
    // Ya pagada, la llegada de verdad usa esa cuenta: no se cobra dos veces.
    expect((await llegada(r.id)).orderId).toBe(orderId)
  })

  it('si el aviso en vivo falla, la llegada ya quedó deshecha y así se contesta', async () => {
    const r = await cita()
    const { orderId } = await llegada(r.id)
    avisos.mockImplementation(() => {
      throw new Error('socket caído')
    })

    expect(await deshacer(r.id)).toMatchObject({ outcome: 'UNDONE', cancelledOrder: { id: orderId } })
    expect((await cuentaDe(orderId!)).status).toBe('CANCELLED')
  })
})
