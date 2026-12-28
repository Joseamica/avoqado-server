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
import express from 'express'
import request from 'supertest'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { isDeadlockError } from '@/utils/serializableRetry'
import {
  checkInReservation,
  checkInReservationAndOpenOrder,
  deshacerCancelaCuentaAjena,
  deshacerLlegada,
  type CheckInActor,
  type UndoCheckInCommand,
} from '@/services/reservation/checkIn.service'
import { cancelOrder, createOrderWithItems, mergeOrders, payCashOrder, splitOrderItems } from '@/services/mobile/order.mobile.service'
import { compWholeOrder } from '@/services/mobile/comp-item.mobile.service'
import { cancelClassSession } from '@/services/dashboard/classSession.dashboard.service'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { rescheduleClassReservation, updateReservation } from '@/services/dashboard/reservation.dashboard.service'
import { abrirCuentaDeLaLlegadaEnTx, cuentaUnidaDeLaLlegada } from '@/services/reservation/createOrderFromReservation'
import { traeSoloLoReservado } from '@/services/reservation/loYaPagadoDeLaReserva'
import { addItemsToOrder, removeOrderItem, voidItems } from '@/services/tpv/order.tpv.service'
import { checkInReservation as rutaDeLaLlegada } from '@/controllers/dashboard/reservation.dashboard.controller'
import { socketManager } from '@/communication/sockets/managers/socketManager'

jest.mock('@/communication/sockets/managers/socketManager', () => {
  const broadcastToVenue = jest.fn()
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => ({ broadcastToVenue })), broadcastToVenue }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))
// Los de verdad; una prueba de «dos a la vez» mete aquí a la otra persona, justo entre dos pasos.
jest.mock('@/services/reservation/createOrderFromReservation', () => {
  const real = jest.requireActual('@/services/reservation/createOrderFromReservation')
  return {
    ...real,
    cuentaUnidaDeLaLlegada: jest.fn(real.cuentaUnidaDeLaLlegada),
    abrirCuentaDeLaLlegadaEnTx: jest.fn(real.abrirCuentaDeLaLlegadaEnTx),
  }
})
jest.mock('@/services/reservation/loYaPagadoDeLaReserva', () => {
  const real = jest.requireActual('@/services/reservation/loYaPagadoDeLaReserva')
  return { ...real, traeSoloLoReservado: jest.fn(real.traeSoloLoReservado) }
})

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

  const deshacer = (reservationId: string, extra: Partial<UndoCheckInCommand> = {}) =>
    deshacerLlegada({ reservationId, venueId: venueId!, actor, source: 'DASHBOARD', now: new Date(), ...extra })

  /** Devuelve completo, con el Reembolso de siempre, todo lo que se cobró en la cuenta. */
  const reembolsarTodo = async (orderId: string) => {
    const pagos = await prisma.payment.findMany({ where: { orderId, type: { not: 'REFUND' } }, select: { id: true, amount: true } })
    for (const p of pagos)
      await issueRefund({
        venueId: venueId!,
        paymentId: p.id,
        amount: Number(p.amount) * 100,
        reason: 'RETURNED_GOODS',
        staffId: staffId!,
      } as any)
  }

  /** La base dice cuántos esperan a ESTA transacción, directo o formados detrás de otro; ni se adivina con un reloj ni cuenta esperas ajenas. */
  const esperarFormados = async (tx: Pick<Prisma.TransactionClient, '$queryRaw'>, cuantos: number) => {
    const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid()::int AS pid`
    const limite = Date.now() + 10_000
    for (;;) {
      const [{ n }] = await prisma.$queryRaw<Array<{ n: number }>>`
        WITH RECURSIVE formados(pid) AS (
          SELECT a.pid FROM pg_stat_activity a WHERE a.datname = current_database() AND ${pid}::int = ANY(pg_blocking_pids(a.pid))
          UNION
          SELECT a.pid FROM pg_stat_activity a JOIN formados f ON f.pid = ANY(pg_blocking_pids(a.pid)) WHERE a.datname = current_database()
        )
        SELECT count(*)::int AS n FROM formados`
      if (n >= cuantos) return
      if (Date.now() > limite) throw new Error(`Se esperaban ${cuantos} formados y hay ${n}`)
      await new Promise(ok => setTimeout(ok, 25))
    }
  }

  /** «deshecha», o el código (o el texto) con que se negó. */
  const comoSalio = (p: Promise<unknown>) =>
    p.then(
      () => 'deshecha',
      e => e.code ?? e.message,
    )

  /** La caja mandó el cobro de esa cuenta a la terminal y todavía no contesta. */
  const terminalCobrando = (orderId: string) =>
    prisma.terminalPaymentRequest.create({
      data: {
        requestId: randomUUID(),
        venueId: venueId!,
        terminalId: `t-${RUN}-${++k}`,
        orderId,
        amountCents: 20000,
        status: 'PENDING',
        expiresAt: new Date(Date.now() + 60_000),
        deliveryProvenance: { deliveries: [] },
      },
    })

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
    await step(() => prisma.terminalPaymentRequest.deleteMany({ where: { venueId } }))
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
    await step(() => prisma.idempotencyRequest.deleteMany({ where: { organizationId: orgId } }))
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
    // Una venta cerrada no se cancela: queda como historia, suelta de la reserva.
    expect(await cuentaDe(orderId!)).toMatchObject({ status: cerrada.status, paymentStatus: 'PAID', reservationId: null })
    // La llegada de verdad abre la suya, otra vez en $0: la clase sigue pagada con el paquete.
    const segunda = await llegada(r.id)
    expect(segunda).toMatchObject({ orderCreated: true })
    expect(Number((await cuentaDe(segunda.orderId!)).total)).toBe(0)
    // Y ésa también se puede deshacer: la que se soltó es historia de la primera, no algo que se le separó a ésta.
    expect(await deshacer(r.id)).toMatchObject({ outcome: 'UNDONE', cancelledOrder: { id: segunda.orderId } })
  })

  it('🔴 le dieron un abono y se devolvió completo: la cuenta volvió a deberse entera, así que también se cancela', async () => {
    const r = await cita()
    const { orderId } = await llegada(r.id)
    await cobrarEnEfectivo(orderId!, 50)
    await reembolsarTodo(orderId!)
    expect((await cuentaDe(orderId!)).paymentStatus).toBe('PARTIAL')

    expect(await deshacer(r.id)).toMatchObject({ outcome: 'UNDONE', cancelledOrder: { id: orderId } })
    expect((await cuentaDe(orderId!)).status).toBe('CANCELLED')
    const segunda = await llegada(r.id)
    expect(segunda.orderCreated).toBe(true)
    expect(Number((await cuentaDe(segunda.orderId!)).total)).toBe(200)
  })

  it.each([
    ['sólo lo reservado', 0],
    ['y un producto más', 150],
  ])('🔴 se cobró %s, se reembolsó como pide el aviso y se deshizo: la llegada de verdad se cobra completa', async (_, extra) => {
    const r = await cita()
    const { orderId } = await llegada(r.id)
    if (extra) await agregar(orderId!, shampooId)
    await cobrarEnEfectivo(orderId!, 200 + extra)
    await expect(deshacer(r.id)).rejects.toMatchObject({ code: 'CHECK_IN_UNDO_HAS_PAYMENT' })
    await reembolsarTodo(orderId!)
    const devuelta = await cuentaDe(orderId!)

    expect(await deshacer(r.id)).toMatchObject({ outcome: 'UNDONE', cancelledOrder: null })

    // La venta devuelta se queda en la historia tal cual (sus reportes no cambian), ya sin la reserva; y queda dicho cuál fue.
    expect(await cuentaDe(orderId!)).toMatchObject({
      status: devuelta.status,
      paymentStatus: devuelta.paymentStatus,
      reservationId: null,
    })
    const rastro = await prisma.activityLog.findFirstOrThrow({ where: { venueId, entityId: r.id, action: 'RESERVATION_CHECK_IN_UNDONE' } })
    expect(rastro.data).toMatchObject({ releasedOrderId: orderId, releasedOrderNumber: devuelta.orderNumber })
    // Antes la llegada siguiente se encontraba esa cuenta cerrada: la clienta pasaba sin pagar.
    const segunda = await llegada(r.id)
    expect(segunda.orderCreated).toBe(true)
    expect(await cuentaDe(segunda.orderId!)).toMatchObject({ paymentStatus: 'PENDING' })
    expect(Number((await cuentaDe(segunda.orderId!)).total)).toBe(200)
  })

  it.each([
    ['sin cobrar', false],
    ['ya cerrada y devuelta', true],
  ])('🔴 la terminal está cobrando su cuenta (%s): espera a que termine; si se aprueba, es de esta cuenta', async (_, devuelta) => {
    const r = await cita()
    const { orderId } = await llegada(r.id)
    if (devuelta) {
      await cobrarEnEfectivo(orderId!, 200)
      await reembolsarTodo(orderId!)
    }
    const { orderNumber } = await cuentaDe(orderId!)
    const enLaTerminal = await terminalCobrando(orderId!)

    const intento = deshacer(r.id)
    await expect(intento).rejects.toMatchObject({
      statusCode: 409,
      code: 'ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE',
      details: { requestId: enLaTerminal.requestId, orderId },
    })
    await expect(intento).rejects.toThrow(`Su cuenta ${orderNumber} tiene un cobro en la terminal que todavía no termina.`)
    expect((await reservaDe(r.id)).status).toBe('CHECKED_IN')
    expect((await cuentaDe(orderId!)).reservationId).toBe(r.id)

    await prisma.terminalPaymentRequest.delete({ where: { id: enLaTerminal.id } })
    expect((await deshacer(r.id)).outcome).toBe('UNDONE')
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

  describe('su cuenta se separó o se juntó con otra: no se deshace, quede como quede la otra, y el aviso no manda a devolver ni cancelar nada', () => {
    /** Ana reservó corte y shampoo; llegó, y la caja separó el shampoo a otra cuenta. */
    const conShampooAparte = async () => {
      const r = await cita({ productId: null, productIds: [corteId, shampooId] })
      const { orderId } = await llegada(r.id)
      const shampoo = await prisma.orderItem.findFirstOrThrow({ where: { orderId: orderId!, productId: shampooId } })
      const { created } = await splitOrderItems(venueId!, orderId!, [shampoo.id], staffId!)
      return { r, orderId: orderId!, shampooId: shampoo.id, aparte: created }
    }
    const cancelar = (orderId: string) => cancelOrder(venueId!, orderId, 'No se hizo', staffId!)
    /** «Anular producto»: borra el renglón (sin nada más, también cancela la cuenta). */
    const anular = async (orderId: string, itemIds?: string[]) => {
      const { version, items } = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } })
      await voidItems(venueId!, orderId, {
        itemIds: itemIds ?? items.map(i => i.id),
        reason: 'Otra nota',
        staffId: staffId!,
        expectedVersion: version,
      })
    }
    const regalar = async (orderId: string) => {
      await compWholeOrder({ venueId: venueId!, orderId, reason: 'Cortesía', staffId: staffId! })
      await cobrarEnEfectivo(orderId, 0)
      expect((await cuentaDe(orderId)).paymentStatus).toBe('PAID')
    }
    /** Se niega diciendo dónde quedó, sin más instrucciones, y la llegada sigue ahí. */
    const seNiega = async (reservationId: string, orderId: string) => {
      const { orderNumber } = await cuentaDe(orderId)
      const intento = deshacer(reservationId)
      await expect(intento).rejects.toMatchObject({
        statusCode: 409,
        code: 'CHECK_IN_UNDO_NOT_APPLICABLE',
        details: { orderId, orderNumber },
        message: `Su cuenta se separó o se juntó con otra (${orderNumber}): mientras siga así, la llegada no se puede deshacer.`,
      })
      expect((await reservaDe(reservationId)).status).toBe('CHECKED_IN')
    }

    it.each([
      ['sigue por cobrar', async () => {}],
      ['ya se cobró', (id: string) => cobrarEnEfectivo(id, 150)],
      [
        'se cobró y se devolvió completo',
        async (id: string) => {
          await cobrarEnEfectivo(id, 150)
          await reembolsarTodo(id)
        },
      ],
      ['se regaló y se cerró en $0', (id: string) => regalar(id)],
      ['se canceló', (id: string) => cancelar(id)],
      ['se anuló ahí mismo', (id: string) => anular(id)],
    ])('🔴 lo separado %s: se niega sin cambiar nada, también si cancelan a mano el resto', async (_, pasa) => {
      const { r, orderId, aparte } = await conShampooAparte()
      await pasa(aparte.id)
      const suya = await cuentaDe(orderId)
      avisos.mockReset()
      await seNiega(r.id, aparte.id)
      expect(await cuentaDe(orderId)).toMatchObject({ status: suya.status, version: suya.version })
      expect(avisos).not.toHaveBeenCalled()

      await cancelar(orderId)
      await seNiega(r.id, aparte.id)
    })

    it('la volvieron a juntar con la suya: otra vez trae todo lo de la reserva, y se deshace', async () => {
      const { r, orderId, aparte } = await conShampooAparte()
      await mergeOrders(venueId!, orderId, aparte.id, staffId!)
      expect(await deshacer(r.id)).toMatchObject({ outcome: 'UNDONE', cancelledOrder: { id: orderId } })
      const { orderId: nueva, orderCreated } = await llegada(r.id)
      expect({ orderCreated, total: Number((await cuentaDe(nueva!)).total) }).toEqual({ orderCreated: true, total: 350 })
    })

    it('🔴 cancelaron las dos, pero una caja sin internet ya había cobrado lo separado: ese efectivo entra a su cuenta y nadie lo cobra otra vez (Codex r6 #1, r7 #5)', async () => {
      const { r, orderId, aparte } = await conShampooAparte()
      await cancelar(aparte.id)
      await cancelar(orderId)
      await seNiega(r.id, aparte.id)

      await cobrarEnEfectivo(aparte.id, 150, { isOfflineReplay: true })
      expect((await cuentaDe(aparte.id)).paymentStatus).toBe('PAID')
      expect(await llegada(r.id)).toMatchObject({ orderId: null, orderCreated: false })
      expect(await prisma.moneyAnomaly.count({ where: { venueId, reservationId: r.id } })).toBe(0)
    })

    it('🔴 lo separado se fue a la cuenta de otra reserva y cancelaron las dos: tampoco (Codex r7 #6)', async () => {
      const { r, orderId, aparte } = await conShampooAparte()
      const laOtra = (await llegada((await cita()).id)).orderId!
      await mergeOrders(venueId!, laOtra, aparte.id, staffId!)
      await cancelar(orderId)
      await cancelar(laOtra)
      await seNiega(r.id, laOtra)
    })

    it('🔴 ahí le cambiaron el shampoo por otro igual y cancelaron las dos: el efectivo sin internet entra ahí y nadie lo cobra otra vez (Codex r8 #1)', async () => {
      const { r, orderId, shampooId: suShampoo, aparte } = await conShampooAparte()
      await agregar(aparte.id, shampooId)
      await anular(aparte.id, [suShampoo])
      await cancelar(aparte.id)
      await cancelar(orderId)
      await seNiega(r.id, aparte.id)

      await cobrarEnEfectivo(aparte.id, 150, { isOfflineReplay: true })
      expect((await cuentaDe(aparte.id)).paymentStatus).toBe('PAID')
      expect(await llegada(r.id)).toMatchObject({ orderId: null, orderCreated: false })
    })

    it('🔴 lo separado se fue a la cuenta de otra reserva y deshicieron primero ésa: a la suya le sigue contando (Codex r8 #2)', async () => {
      const { r, orderId, aparte } = await conShampooAparte()
      const otra = await cita()
      const laOtra = (await llegada(otra.id)).orderId!
      await mergeOrders(venueId!, laOtra, aparte.id, staffId!)
      await cancelar(orderId)
      await cancelar(laOtra)
      expect((await deshacer(otra.id)).outcome).toBe('UNDONE')
      await seNiega(r.id, laOtra)

      await cobrarEnEfectivo(laOtra, 350, { isOfflineReplay: true })
      await seNiega(r.id, laOtra)
    })

    it('🔴 lo separado se cobró junto con lo de otra persona: el aviso no manda a devolverle a ella, ni ya devuelto lo suyo (Codex r5 #2)', async () => {
      const { r, shampooId: suShampoo, aparte } = await conShampooAparte()
      const deOtra = await ventaEnLaCaja((await cita()).id)
      await mergeOrders(venueId!, deOtra.id, aparte.id, staffId!)
      await seNiega(r.id, deOtra.id)

      await cobrarEnEfectivo(deOtra.id, 350)
      await seNiega(r.id, deOtra.id)
      const { id: paymentId } = await prisma.payment.findFirstOrThrow({ where: { orderId: deOtra.id } })
      await issueRefund({
        venueId: venueId!,
        paymentId,
        items: [{ orderItemId: suShampoo, quantity: 1 }],
        reason: 'RETURNED_GOODS',
        staffId: staffId!,
      } as any)
      await seNiega(r.id, deOtra.id)
    })

    it('🔴 le juntaron la de otra llegada: ni aunque después quiten lo suyo se cancela el servicio de la otra (Codex r5 #1)', async () => {
      const r = await cita()
      const suya = (await llegada(r.id)).orderId!
      const laOtra = (await llegada((await cita()).id)).orderId!
      await mergeOrders(venueId!, suya, laOtra, staffId!)
      await expect(deshacer(r.id)).rejects.toMatchObject({ code: 'CHECK_IN_UNDO_ORDER_HAS_ITEMS', details: { orderId: suya } })

      const suCorte = await prisma.orderItem.findFirstOrThrow({ where: { orderId: suya, externalId: { startsWith: `reserva:${r.id}:` } } })
      const { created } = await splitOrderItems(venueId!, suya, [suCorte.id], staffId!)
      await cancelar(created.id)
      // Queda un corte, igual que en la reserva; pero es el de la otra persona.
      await seNiega(r.id, created.id)
      expect(await cuentaDe(suya)).toMatchObject({ status: expect.not.stringMatching('CANCELLED') })
    })

    it('🔴 lo demás ya se cerró en $0 por cortesía: también se niega', async () => {
      const { r, orderId, aparte } = await conShampooAparte()
      await regalar(orderId)
      await seNiega(r.id, aparte.id)
    })

    it('🔴 cancelaron la separada y le volvieron a poner el mismo servicio: las piezas cuadran, pero ésa es otra venta', async () => {
      const { r, orderId, aparte } = await conShampooAparte()
      await cancelar(aparte.id)
      await agregar(orderId, shampooId)
      await seNiega(r.id, aparte.id)
      expect((await cuentaDe(orderId)).status).not.toBe('CANCELLED')
    })

    it('regresión: se canceló sólo lo separado y la llegada sigue: ese efectivo es de siempre, sin caso', async () => {
      const { r, aparte } = await conShampooAparte()
      await cancelar(aparte.id)
      await cobrarEnEfectivo(aparte.id, 150, { isOfflineReplay: true })
      expect((await cuentaDe(aparte.id)).paymentStatus).toBe('PAID')
      expect(await prisma.moneyAnomaly.count({ where: { venueId, reservationId: r.id } })).toBe(0)
    })

    it('no pide el PIN del gerente para después negarse', async () => {
      const { r, aparte } = await conShampooAparte()
      const deOtraPersona = { venueId: venueId!, reservationId: r.id, staffId: 'otra-persona' }
      expect(await deshacerCancelaCuentaAjena(deOtraPersona)).toBe(false)
      await cancelar(aparte.id)
      expect(await deshacerCancelaCuentaAjena(deOtraPersona)).toBe(false)
    })
  })

  describe('en el panel le corrigieron el folio y la fecha a su cuenta: sigue siendo la que abrió la llegada', () => {
    const corregida = async (orderId: string) =>
      prisma.order.update({
        where: { id: orderId },
        data: { orderNumber: `MOSTRADOR-${RUN}-${++k}`, createdAt: new Date(Date.now() - 86_400_000) },
      })

    it('🔴 sin cobrar: se cancela con la llegada', async () => {
      const r = await cita()
      const { orderId } = await llegada(r.id)
      const { orderNumber } = await corregida(orderId!)
      expect(await deshacer(r.id)).toMatchObject({ outcome: 'UNDONE', cancelledOrder: { id: orderId, orderNumber } })
      expect((await cuentaDe(orderId!)).status).toBe('CANCELLED')
    })

    it('🔴 cobrada: se niega con su cobro; ya reembolsada se suelta, y la llegada de verdad se cobra', async () => {
      const r = await cita()
      const { orderId } = await llegada(r.id)
      await cobrarEnEfectivo(orderId!, 200)
      await corregida(orderId!)
      await expect(deshacer(r.id)).rejects.toMatchObject({ code: 'CHECK_IN_UNDO_HAS_PAYMENT', details: { orderId } })
      await reembolsarTodo(orderId!)

      expect(await deshacer(r.id)).toMatchObject({ outcome: 'UNDONE', cancelledOrder: null })
      const segunda = await llegada(r.id)
      expect(segunda.orderCreated).toBe(true)
      expect(await cuentaDe(segunda.orderId!)).toMatchObject({ paymentStatus: 'PENDING' })
    })
  })

  it('🔴 su cuenta se abrió antes de esta versión (sin marca en sus productos): se niega y dice cuál es; ya cancelada a mano, se deshace', async () => {
    const r = await cita()
    const { orderId } = await llegada(r.id)
    await prisma.orderItem.updateMany({ where: { orderId: orderId! }, data: { externalId: null } })

    await expect(deshacer(r.id)).rejects.toMatchObject({ code: 'CHECK_IN_UNDO_ORDER_HAS_ITEMS', details: { orderId } })
    await cancelOrder(venueId!, orderId!, 'Se abrió por error', staffId!)
    expect((await deshacer(r.id)).outcome).toBe('UNDONE')
  })

  describe('lo que se vendió en la caja ANTES de llegar («Inscribir y cobrar») no lo abrió la llegada', () => {
    it('🔴 ni aunque en el panel le pongan un folio que empiece con RES-: sigue pagada y la llegada se deshace (Codex r5 #4)', async () => {
      const r = await cita()
      const venta = await ventaEnLaCaja(r.id)
      await cobrarEnEfectivo(venta.id, 200)
      await prisma.order.update({ where: { id: venta.id }, data: { orderNumber: `RES-${RUN}` } })
      await llegada(r.id)

      expect(await deshacer(r.id)).toMatchObject({ outcome: 'UNDONE', cancelledOrder: null })
      expect(await cuentaDe(venta.id)).toMatchObject({ paymentStatus: 'PAID', reservationId: r.id })
    })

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
        const [otraVez, deshecho] = await Promise.all([llegada(r.id), comoSalio(deshacer(r.id))])
        const { status } = await reservaDe(r.id)
        expect(deshecho).toBe('deshecha') // nada lo frena: a esa cuenta nadie le cobró ni le agregó
        expect({ status, vivas: (await vivas(r.id)).map(o => o.id) }).toEqual(
          status === 'CHECKED_IN' ? { status: 'CHECKED_IN', vivas: [otraVez.orderId] } : { status: 'CONFIRMED', vivas: [] },
        )
      }
    })

    /** La cuenta de la llegada ya se escribió pero no se guarda hasta que `otra` se formó detrás de la reserva. */
    const mientrasSeAbre = async (reservationId: string, otra: () => Promise<string>) => {
      const { abrirCuentaDeLaLlegadaEnTx: real } = jest.requireActual('@/services/reservation/createOrderFromReservation')
      let resultado!: Promise<string>
      ;(abrirCuentaDeLaLlegadaEnTx as jest.Mock).mockImplementationOnce(async (...a) => {
        const cuenta = await real(...a)
        resultado = otra()
        await esperarFormados(a[0], 1)
        return cuenta
      })
      const { orderId } = await llegada(reservationId)
      return { orderId: orderId!, resultado: await resultado }
    }

    it('🔴 su cuenta se está abriendo cuando otro la deshace: espera a que nazca y se la lleva', async () => {
      const r = await cita()
      const { orderId, resultado } = await mientrasSeAbre(r.id, () => comoSalio(deshacer(r.id)))
      expect({ resultado, reserva: (await reservaDe(r.id)).status, cuenta: (await cuentaDe(orderId)).status }).toEqual({
        resultado: 'deshecha',
        reserva: 'CONFIRMED',
        cuenta: 'CANCELLED',
      })
    })

    it('🔴 se confirmó una vista previa sin cuenta y ésta nace mientras espera: no cancela lo que nadie vio, pide otra vista previa', async () => {
      const r = await cita()
      const { orderId, resultado } = await mientrasSeAbre(r.id, () => comoSalio(deshacer(r.id, { cuentaVista: null })))
      expect({ resultado, reserva: (await reservaDe(r.id)).status, cuenta: (await cuentaDe(orderId)).status }).toEqual({
        resultado: 'CHECK_IN_UNDO_NOT_APPLICABLE',
        reserva: 'CHECKED_IN',
        cuenta: 'PENDING',
      })
      expect(await comoSalio(deshacer(r.id, { cuentaVista: orderId }))).toBe('deshecha')
    })

    it('🔴 la caja cobra mientras otro deshace: gana uno, y nunca queda un cobro en una cuenta cancelada', async () => {
      for (let vuelta = 0; vuelta < 5; vuelta += 1) {
        const r = await cita()
        const { orderId } = await llegada(r.id)
        const [cobro, deshecho] = await Promise.allSettled([cobrarEnEfectivo(orderId!, 200), deshacer(r.id)])
        const cuenta = await cuentaDe(orderId!)
        const cobrado = await prisma.payment.count({ where: { orderId: orderId!, status: 'COMPLETED' } })
        expect(cobrado).toBe(cobro.status === 'fulfilled' ? 1 : 0)
        const reserva = (await reservaDe(r.id)).status
        if (cobrado) {
          expect(cuenta).toMatchObject({ paymentStatus: 'PAID', status: 'COMPLETED' })
          expect({ deshecho: (deshecho as PromiseRejectedResult).reason?.code, reserva }).toEqual({
            deshecho: 'CHECK_IN_UNDO_HAS_PAYMENT',
            reserva: 'CHECKED_IN',
          })
        } else {
          expect({ deshecho: deshecho.status, cuenta: cuenta.status, reserva }).toEqual({
            deshecho: 'fulfilled',
            cuenta: 'CANCELLED',
            reserva: 'CONFIRMED',
          })
        }
      }
    })

    it('🔴 el efectivo entra cuando ya se había visto que no había cobros: nunca ganan los dos', async () => {
      const r = await cita()
      const { orderId } = await llegada(r.id)
      const { cuentaUnidaDeLaLlegada: real } = jest.requireActual('@/services/reservation/createOrderFromReservation')
      let cobro!: Promise<unknown>
      ;(cuentaUnidaDeLaLlegada as jest.Mock).mockImplementationOnce(async (...a) => {
        cobro = cobrarEnEfectivo(orderId!, 200)
        cobro.catch(() => {})
        await esperarFormados(a[0], 1) // ya va por la cuenta y se quedó formado detrás del deshacer
        return real(...a)
      })

      const deshecho = await comoSalio(deshacer(r.id))
      // El efectivo se niega porque la cuenta ya se canceló, no por un error cualquiera.
      await expect(cobro).rejects.toMatchObject({ code: 'ORDER_CANCELLED_NO_NEW_CHARGE' })

      expect({ deshecho, reserva: (await reservaDe(r.id)).status, cuenta: (await cuentaDe(orderId!)).status }).toEqual({
        deshecho: 'deshecha',
        reserva: 'CONFIRMED',
        cuenta: 'CANCELLED',
      })
      expect(await prisma.payment.count({ where: { orderId: orderId! } })).toBe(0)
    })

    /** Con la cuenta ocupada se forma primero `antes` y detrás el deshacer; al soltarla pasan en ese orden. */
    const deshacerDetrasDe = async (reservationId: string, orderId: string, antes: () => Promise<unknown>) => {
      let primero!: Promise<unknown>
      let deshecho!: Promise<string>
      await prisma.$transaction(
        async tx => {
          await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`
          primero = antes()
          primero.catch(() => {})
          await esperarFormados(tx, 1)
          deshecho = comoSalio(deshacer(reservationId))
          await esperarFormados(tx, 2)
        },
        { timeout: 25_000 },
      )
      await primero
      return deshecho
    }

    it('🔴 el cobro va primero y el deshacer lo espera: contesta que ya tiene un cobro, no un error raro', async () => {
      const r = await cita()
      const { orderId } = await llegada(r.id)

      expect(await deshacerDetrasDe(r.id, orderId!, () => cobrarEnEfectivo(orderId!, 200))).toBe('CHECK_IN_UNDO_HAS_PAYMENT')
      expect((await reservaDe(r.id)).status).toBe('CHECKED_IN')
      expect((await cuentaDe(orderId!)).paymentStatus).toBe('PAID')
    })

    it('🔴 sin permiso de cancelar cuentas y la cuenta ajena aparece después de comprobarlo: no se cancela, se vuelve a intentar', async () => {
      const r = await cita()
      const otra = { actor: { type: 'HUMAN', staffId: 'otra-persona' } as CheckInActor, sinPermisoDeCancelar: true }
      let loVioAntes: boolean | undefined
      const { orderId, resultado } = await mientrasSeAbre(r.id, async () => {
        // Lo que hace la ruta: pregunta por el permiso (la cuenta aún no se guarda: no la ve) y sólo entonces deshace.
        loVioAntes = await deshacerCancelaCuentaAjena({ venueId: venueId!, reservationId: r.id, staffId: 'otra-persona' })
        return comoSalio(deshacer(r.id, otra))
      })

      expect({ loVioAntes, resultado }).toEqual({ loVioAntes: false, resultado: 'CHECK_IN_UNDO_NOT_APPLICABLE' })
      expect((await reservaDe(r.id)).status).toBe('CHECKED_IN')
      expect((await cuentaDe(orderId)).status).not.toBe('CANCELLED')

      // La suya, sí: corregir su propio toque no pide más.
      expect((await deshacer(r.id, { sinPermisoDeCancelar: true })).outcome).toBe('UNDONE')
    })

    it('🔴 alguien agrega un producto y el deshacer lo espera: ya trae otra cosa, no se cancela', async () => {
      const r = await cita()
      const { orderId } = await llegada(r.id)

      expect(await deshacerDetrasDe(r.id, orderId!, () => agregar(orderId!, shampooId))).toBe('CHECK_IN_UNDO_ORDER_HAS_ITEMS')
      expect((await reservaDe(r.id)).status).toBe('CHECKED_IN')
      expect(await cuentaDe(orderId!)).toMatchObject({ status: 'PENDING', total: new Prisma.Decimal(350) })
    })

    it('🔴 alguien agrega un producto cuando la cuenta ya se va: no entra, y le dice que se canceló', async () => {
      const r = await cita()
      const { orderId } = await llegada(r.id)
      const { cuentaUnidaDeLaLlegada: real } = jest.requireActual('@/services/reservation/createOrderFromReservation')
      let agregado!: Promise<unknown>
      ;(cuentaUnidaDeLaLlegada as jest.Mock).mockImplementationOnce(async (...a) => {
        agregado = agregar(orderId!, shampooId)
        agregado.catch(() => {})
        await esperarFormados(a[0], 1)
        return real(...a)
      })

      expect(await comoSalio(deshacer(r.id))).toBe('deshecha')
      await expect(agregado).rejects.toMatchObject({ code: 'ORDER_CANCELLED_NO_EDIT' })
      expect(await cuentaDe(orderId!)).toMatchObject({ status: 'CANCELLED', total: new Prisma.Decimal(200) })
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

    it.each([
      ['con su código (no hay quién)', 'KIOSK_CODE', false],
      ['tocando su nombre en una app vieja (queda a nombre de la sesión de recepción)', 'KIOSK_LIST', true],
    ] as const)('🔴 la marcó la clienta en el kiosco %s: sí, también a recepción', async (_, checkInMethod, conSesion) => {
      const r = await cita()
      await llegada(r.id)
      await prisma.reservation.update({
        where: { id: r.id },
        data: { checkInMethod, checkedInByStaffId: conSesion ? staffId! : null },
      })
      expect(await pide(r.id, staffId!)).toBe(true)
    })

    it('🔴 le dieron un abono y se devolvió completo: vuelve a deberse entera, así que también lo pide', async () => {
      const r = await cita()
      const { orderId } = await llegada(r.id)
      await cobrarEnEfectivo(orderId!, 50)
      // Con el abono adentro no se pide un permiso que no serviría: deshacer contesta que ya tiene un cobro.
      expect(await pide(r.id, 'otra-persona')).toBe(false)
      await reembolsarTodo(orderId!)
      expect((await cuentaDe(orderId!)).paymentStatus).toBe('PARTIAL')

      expect(await pide(r.id, 'otra-persona')).toBe(true)
      expect(await pide(r.id, staffId!)).toBe(false)
      const otra = { actor: { type: 'HUMAN', staffId: 'otra-persona' } as CheckInActor, sinPermisoDeCancelar: true }
      await expect(deshacer(r.id, otra)).rejects.toMatchObject({ statusCode: 409, code: 'CHECK_IN_UNDO_NOT_APPLICABLE' })
      expect((await cuentaDe(orderId!)).status).not.toBe('CANCELLED')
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

    // Se cruzan: la edición espera la cuenta que tiene el cobro, y el cobro la reserva que tiene la edición. Postgres suelta a quien vea el
    // cruce al cumplir 1 s esperando: sin pausa, a la edición; con más de 1 s de pausa, al cobro. Si la máquina va lenta puede salir el otro:
    // se repite hasta ver al que toca, y cada vuelta comprueba lo mismo.
    it.each([
      ['la edición', 0],
      ['el cobro', 1500],
    ])(
      '🔴 el efectivo entra mientras recepción guarda el cambio a dos personas y se repite %s: nunca paga dos lugares con uno',
      async (quien, ms) => {
        // Quién se repitió, por el error que dio la base (40P01): la edición corre en SERIALIZABLE y el cobro no.
        const interbloqueados: string[] = []
        const abrir = prisma.$transaction.bind(prisma) as (...a: any[]) => Promise<unknown>
        const espia = jest.spyOn(prisma, '$transaction').mockImplementation(((...a: any[]) =>
          abrir(...a).catch(e => {
            if (isDeadlockError(e)) interbloqueados.push(a[1]?.isolationLevel === 'Serializable' ? 'la edición' : 'el cobro')
            throw e
          })) as any)
        for (let vuelta = 0; vuelta < 3 && !interbloqueados.includes(quien); vuelta += 1) {
          const r = await cita()
          const { orderId } = await llegada(r.id)
          await deshacer(r.id)
          const { traeSoloLoReservado: real } = jest.requireActual('@/services/reservation/loYaPagadoDeLaReserva')
          let edicion!: Promise<string>
          ;(traeSoloLoReservado as jest.Mock).mockImplementationOnce(async (...a) => {
            const loLeyoConUna = await real(...a)
            edicion = updateReservation(venueId!, r.id, { partySize: 2 }, { writeOrigin: 'DASHBOARD' }, staffId!).then(
              () => 'guardada',
              e => e.code ?? e.message,
            )
            await esperarFormados(a[0], 1)
            await new Promise(ok => setTimeout(ok, ms))
            return loLeyoConUna
          })

          await cobrarEnEfectivo(orderId!, 200, { isOfflineReplay: true })
          const edito = await edicion

          const cuenta = await cuentaDe(orderId!)
          expect(cuenta.paymentStatus).toBe('PAID')
          const casos = await prisma.moneyAnomaly.count({ where: { venueId, reservationId: r.id } })
          expect({ edito, personas: (await reservaDe(r.id)).partySize, ligada: cuenta.reservationId === r.id, casos }).toEqual(
            edito === 'guardada'
              ? { edito, personas: 2, ligada: false, casos: 1 }
              : { edito: 'RESERVATION_HAS_ORDER_EDIT_LOCKED', personas: 1, ligada: true, casos: 0 },
          )
        }
        espia.mockRestore()
        expect(interbloqueados).toContain(quien)
      },
    )

    it('🔴 la cambiaron de clase y luego llega el efectivo: la cuenta se fue con ella, y la llegada nueva la usa ya pagada', async () => {
      const clases: string[] = []
      for (const horas of [2, 26]) {
        const startsAt = new Date(Date.now() + horas * 3600_000)
        const endsAt = new Date(startsAt.getTime() + 3600_000)
        const datos = { venueId: venueId!, productId: corteId, startsAt, endsAt, duration: 60, capacity: 10 }
        clases.push((await prisma.classSession.create({ data: datos, select: { id: true } })).id)
      }
      const r = await cita({ classSessionId: clases[0] })
      const { orderId } = await llegada(r.id)
      await deshacer(r.id)
      await rescheduleClassReservation({
        venueId: venueId!,
        reservationId: r.id,
        newClassSessionId: clases[1],
        rescheduledBy: staffId!,
        audiencia: 'PERSONAL',
      })
      const { changedToReservationId } = await reservaDe(r.id)

      await cobrarEnEfectivo(orderId!, 200, { isOfflineReplay: true })

      expect(await cuentaDe(orderId!)).toMatchObject({ paymentStatus: 'PAID', reservationId: changedToReservationId })
      expect((await llegada(changedToReservationId!)).orderId).toBe(orderId)
    })

    it('🔴 la que cancelaron sólo traía el corte de otra persona: ya pagada, no cuenta como la de Ana', async () => {
      const r = await cita()
      const suya = (await llegada(r.id)).orderId!
      await mergeOrders(venueId!, suya, (await llegada((await cita()).id)).orderId!, staffId!)
      const suCorte = await prisma.orderItem.findFirstOrThrow({ where: { orderId: suya, externalId: { startsWith: `reserva:${r.id}:` } } })
      await removeOrderItem(venueId!, suya, suCorte.id, (await cuentaDe(suya)).version)
      await cancelOrder(venueId!, suya, 'No se hizo', staffId!)
      await deshacer(r.id)

      await cobrarEnEfectivo(suya, 200, { isOfflineReplay: true })

      expect(await cuentaDe(suya)).toMatchObject({ paymentStatus: 'PAID', reservationId: null })
      expect((await llegada(r.id)).orderCreated).toBe(true)
    })

    it('🔴 la cuenta se quedó en un folio que ya se cambió de clase: pagada, no se queda ahí sin que nadie lo sepa', async () => {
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

  it('🔴 quien leyó la reserva sin llegada no deshace la que se marcó un instante después', async () => {
    const r = await cita()
    const sinLlegada = { llegadaVista: new Date(0) }
    expect((await deshacer(r.id, sinLlegada)).outcome).toBe('ALREADY_UNDONE')
    await llegada(r.id)
    await expect(deshacer(r.id, sinLlegada)).rejects.toMatchObject({ statusCode: 409, code: 'CHECK_IN_UNDO_NOT_APPLICABLE' })
    expect((await reservaDe(r.id)).status).toBe('CHECKED_IN')
  })

  describe('una tablet perdió la respuesta de esa llegada y otra persona ya la deshizo', () => {
    const app = express()
    app.use(express.json(), (req, _res, next) => {
      Object.assign(req, { authContext: { userId: staffId, orgId, venueId } })
      next()
    })
    const rutas = express.Router({ mergeParams: true })
    rutas.post('/:id/check-in', rutaDeLaLlegada)
    app.use('/api/v1/dashboard/venues/:venueId/reservations', rutas)
    app.use((e: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(e.statusCode ?? 500).json({ message: e.message, code: e.code })
    })
    const tocar = (id: string, llave: string) =>
      request(app).post(`/api/v1/dashboard/venues/${venueId}/reservations/${id}/check-in`).set('Idempotency-Key', llave).send({})
    const yaSeDeshizo = { message: 'Esa llegada ya se deshizo. Si ya llegó, márcala otra vez.', code: 'CHECK_IN_ALREADY_UNDONE' }

    it('🔴 repetir ese toque, a mano o solo, no la marca otra vez: dice que ya se deshizo; el siguiente sí la marca (Codex r5 #5)', async () => {
      const [r, otra] = [await cita(), await cita()]
      expect((await tocar(r.id, `a-${r.id}`)).status).toBe(200)
      const deOtra = (await tocar(otra.id, `a-${otra.id}`)).body
      await deshacer(r.id)

      expect(await tocar(r.id, `a-${r.id}`)).toMatchObject({ status: 409, body: yaSeDeshizo })
      expect((await reservaDe(r.id)).status).toBe('CONFIRMED')
      expect(await vivas(r.id)).toHaveLength(0)

      // La app suelta la llave con ese aviso: el toque siguiente lleva otra.
      const segunda = (await tocar(r.id, `b-${r.id}`)).body
      expect((await vivas(r.id)).map(o => o.id)).toEqual([segunda.orderId])
      // Con la llegada nueva ya puesta, el toque viejo dice «ya estaba»: no imprime otra comanda.
      expect((await tocar(r.id, `a-${r.id}`)).body).toMatchObject({ outcome: 'already', orderId: segunda.orderId })
      // La de otra reserva sigue igual que la primera vez.
      expect((await tocar(otra.id, `a-${otra.id}`)).body).toEqual({ ...deOtra, orderCreated: false })
    })

    it('🔴 la llegada quedó sin cuenta: repetir su toque la abre; ya deshecha, no la marca otra vez (Codex r6 #3)', async () => {
      const [r, sigue] = [await cita(), await cita()]
      for (const { id } of [r, sigue]) {
        ;(abrirCuentaDeLaLlegadaEnTx as jest.Mock).mockRejectedValueOnce(new Error('falló la apertura'))
        expect((await tocar(id, `c-${id}`)).body).toMatchObject({ orderId: null, orderError: 'ORDER_CREATION_FAILED' })
      }
      await deshacer(r.id)

      expect(await tocar(r.id, `c-${r.id}`)).toMatchObject({ status: 409, body: yaSeDeshizo })
      expect((await reservaDe(r.id)).status).toBe('CONFIRMED')
      expect((await tocar(sigue.id, `c-${sigue.id}`)).body).toMatchObject({ outcome: 'applied', orderCreated: true })
      expect(await vivas(sigue.id)).toHaveLength(1)
    })

    it('🔴 la deshacen justo antes de que entre un toque nuevo: repetir el nuevo sigue diciendo que quedó (Codex r6 #4)', async () => {
      const r = await cita()
      const primera = (await tocar(r.id, `d-${r.id}`)).body
      await deshacer(r.id, { now: new Date(Date.now() + 5_000) })
      const nueva = await tocar(r.id, `e-${r.id}`)
      expect(nueva.body).toMatchObject({ outcome: 'applied', orderCreated: true })
      expect(nueva.body.orderId).not.toBe(primera.orderId)

      expect(await tocar(r.id, `e-${r.id}`)).toMatchObject({ status: 200, body: { outcome: 'applied', orderId: nueva.body.orderId } })
    })

    it('otra tablet la encontró ya marcada y perdió su respuesta: ese toque no había marcado nada, así que ya deshecha la marca, una sola vez (Codex r7 #2 y #3)', async () => {
      const r = await cita()
      await tocar(r.id, `f-${r.id}`)
      expect((await tocar(r.id, `g-${r.id}`)).body).toMatchObject({ outcome: 'already' })
      await deshacer(r.id)

      expect(await tocar(r.id, `f-${r.id}`)).toMatchObject({ status: 409, body: yaSeDeshizo })
      for (const vez of ['primera', 'repetida']) expect([vez, (await tocar(r.id, `g-${r.id}`)).body.outcome]).toEqual([vez, 'applied'])
      expect(await vivas(r.id)).toHaveLength(1)
    })

    it('🔴 la cola de un kiosco viejo repite el mismo toque: no la marca otra vez; un toque nuevo sí (Codex r6 #5)', async () => {
      const r = await cita({ startsAt: new Date(Date.now() + 5 * 60_000) })
      const tocarEnElKiosco = (now: Date) =>
        checkInReservationAndOpenOrder({
          reservationId: r.id,
          venueId: venueId!,
          actor: { type: 'SERVICE', servicePrincipalId: 'kiosk' },
          source: 'KIOSK',
          method: 'KIOSK_LIST',
          now,
        })
      const toque = new Date()
      expect(await tocarEnElKiosco(toque)).toMatchObject({ outcome: 'applied', orderCreated: true })
      await deshacer(r.id)

      expect(await tocarEnElKiosco(toque)).toMatchObject({ outcome: 'already', orderId: null, status: 'CONFIRMED' })
      expect(await vivas(r.id)).toHaveLength(0)
      expect(await tocarEnElKiosco(new Date(toque.getTime() + 1_000))).toMatchObject({ outcome: 'applied', orderCreated: true })
    })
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
