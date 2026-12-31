/**
 * Integration (REAL DB) — hz:db4e970e:D1: la clienta ya llegó y la atendió otra persona.
 *
 * Antes: RECEPCIÓN marcaba «Llegó» a la cita de Ana → nacía su cuenta a nombre de Ana → la atendía Bea → la cita ya no se podía cambiar y,
 * al cobrar, la comisión era de Ana. Ahora se cambia a la persona de la cita y su cuenta sin cobrar se va con ella.
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test'

import '../../__helpers__/integration-setup'
import { randomUUID } from 'node:crypto'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { checkInReservationAndOpenOrder } from '@/services/reservation/checkIn.service'
import { getReservationById, updateReservation } from '@/services/dashboard/reservation.dashboard.service'
import { logAction } from '@/services/dashboard/activity-log.service'
import { mergeOrders, payCashOrder, splitOrderItems } from '@/services/mobile/order.mobile.service'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { deshacerLlegada } from '@/services/reservation/checkIn.service'
import { socketManager } from '@/communication/sockets/managers/socketManager'
import {
  asegurarBaseDePrueba,
  borrarMundoComisiones,
  categoria,
  crearMundoComisiones,
  procesarEfectos,
  type MundoComisiones,
} from '../commission/_mundoComisiones'

jest.mock('@/communication/sockets/managers/socketManager', () => {
  const broadcastToVenue = jest.fn()
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => ({ broadcastToVenue })), broadcastToVenue }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))

const avisos = (socketManager as unknown as { broadcastToVenue: jest.Mock }).broadcastToVenue
const pesos = (n: number) => new Prisma.Decimal(n)

describe('hz:db4e970e:D1 — la clienta ya llegó y la atendió otra persona (integration, real DB)', () => {
  let m: MundoComisiones
  let corteId: string
  let tinteId: string
  let k = 0

  beforeAll(async () => {
    asegurarBaseDePrueba()
    m = await crearMundoComisiones('atendio', { recipient: 'SERVER' })
    const categoryId = await categoria(m)
    const servicio = async (name: string, price: number) =>
      (await prisma.product.create({ data: { venueId: m.venueId, sku: `${m.key}-${name}`, name, categoryId, price: pesos(price) } })).id
    corteId = await servicio('Corte', 1000)
    tinteId = await servicio('Tinte', 500)
  })
  beforeEach(() => avisos.mockReset())
  afterAll(async () => {
    if (!m?.venueId) return
    await prisma.reservation.updateMany({ where: { venueId: m.venueId }, data: { changedToReservationId: null } })
    await prisma.paymentAllocation.deleteMany({ where: { order: { venueId: m.venueId } } })
    await prisma.payment.deleteMany({ where: { venueId: m.venueId } }).catch(() => {})
    await prisma.venueTenderTypeRevision.deleteMany({ where: { tenderType: { venueId: m.venueId } } }).catch(() => {})
    await borrarMundoComisiones(m)
    await prisma.$disconnect()
  })

  const cita = (extra: Partial<Prisma.ReservationUncheckedCreateInput> = {}) => {
    const startsAt = new Date(Date.now() + 3600_000 * ++k)
    const endsAt = new Date(startsAt.getTime() + 1800_000)
    return prisma.reservation.create({
      data: {
        venueId: m.venueId,
        confirmationCode: `${m.key}-${k}`,
        startsAt,
        endsAt,
        blockedEndsAt: endsAt,
        duration: 30,
        status: 'CONFIRMED',
        productId: corteId,
        assignedStaffId: m.ana,
        guestName: 'Clienta',
        statusLog: [{ status: 'CONFIRMED', at: new Date().toISOString(), by: null }],
        ...extra,
      },
    })
  }
  const llega = async (extra: Partial<Prisma.ReservationUncheckedCreateInput> = {}) => {
    const r = await cita(extra)
    const { orderId } = await checkInReservationAndOpenOrder({
      reservationId: r.id,
      venueId: m.venueId,
      actor: { type: 'HUMAN', staffId: m.owner },
      source: 'DASHBOARD',
      now: new Date(),
    })
    return { r, orderId: orderId! }
  }
  const cambiar = (reservationId: string, data: Parameters<typeof updateReservation>[2], citaVista = {}) =>
    updateReservation(m.venueId, reservationId, data, { writeOrigin: 'DASHBOARD' }, m.owner, { desdeLaApp: true, citaVista })
  const cobrar = (orderId: string, monto: number) =>
    payCashOrder(m.venueId, orderId, { amount: monto * 100, tip: 0, staffId: m.owner, idempotencyKey: randomUUID() } as any)
  const quien = async (reservationId: string, orderId: string) => {
    const [r, o] = await Promise.all([
      prisma.reservation.findUniqueOrThrow({ where: { id: reservationId } }),
      prisma.order.findUniqueOrThrow({ where: { id: orderId } }),
    ])
    return { cita: r.assignedStaffId, cuenta: o.servedById }
  }
  const comisiones = async (orderId: string) => {
    await procesarEfectos(m)
    const filas = await prisma.commissionCalculation.findMany({ where: { venueId: m.venueId, orderId }, orderBy: { baseAmount: 'asc' } })
    return filas.map(f => [f.staffId === m.ana ? 'Ana' : f.staffId === m.bea ? 'Bea' : f.staffId, f.netCommission.toFixed(2)])
  }
  const comoSalio = (p: Promise<unknown>) =>
    p.then(
      () => 'cambiada',
      e => `${e.statusCode} ${e.code}`,
    )

  it('🔴 la cita y su cuenta pasan a Bea, y al cobrar la comisión es suya', async () => {
    const { r, orderId } = await llega()
    expect(await quien(r.id, orderId)).toEqual({ cita: m.ana, cuenta: m.ana })

    const quedo = await cambiar(r.id, { assignedStaffId: m.bea }, { expectedStaffId: m.ana, expectedStartsAt: r.startsAt })

    expect(quedo).toMatchObject({ status: 'CHECKED_IN', assignedStaff: { id: m.bea } })
    expect(await quien(r.id, orderId)).toEqual({ cita: m.bea, cuenta: m.bea })
    expect(avisos).toHaveBeenCalledWith(m.venueId, expect.any(String), { orderId })
    await cobrar(orderId, 1000)
    expect(await comisiones(orderId)).toEqual([['Bea', '100.00']])
  })

  it('🔴 también con la cita ya completada, mientras su cuenta siga sin cobrar', async () => {
    const { r, orderId } = await llega()
    await prisma.reservation.update({ where: { id: r.id }, data: { status: 'COMPLETED' } })
    await cambiar(r.id, { assignedStaffId: m.bea })
    expect(await quien(r.id, orderId)).toEqual({ cita: m.bea, cuenta: m.bea })
  })

  it('la cita que no tenía a nadie: su cuenta también queda a nombre de quien la atendió', async () => {
    const { r, orderId } = await llega({ assignedStaffId: null })
    await cambiar(r.id, { assignedStaffId: m.bea }, { expectedStaffId: null })
    expect(await quien(r.id, orderId)).toEqual({ cita: m.bea, cuenta: m.bea })
  })

  it('🔴 Bea tenía otra cita a esa hora: se dice qué hacer, y ya completada sí queda a su nombre', async () => {
    const { r, orderId } = await llega()
    const suya = await cita({ startsAt: r.startsAt, endsAt: r.endsAt, blockedEndsAt: r.endsAt, assignedStaffId: m.bea })
    await expect(cambiar(r.id, { assignedStaffId: m.bea })).rejects.toMatchObject({
      statusCode: 409,
      message: `Esa persona tiene otra cita a esa hora: ${suya.confirmationCode}. Marca ésta como completada y vuelve a cambiarla.`,
    })
    expect(await quien(r.id, orderId)).toEqual({ cita: m.ana, cuenta: m.ana })
    await prisma.reservation.update({ where: { id: r.id }, data: { status: 'COMPLETED' } })
    await cambiar(r.id, { assignedStaffId: m.bea })
    expect(await quien(r.id, orderId)).toEqual({ cita: m.bea, cuenta: m.bea })
  })

  it('una llegada que no abrió cuenta (la cubre su paquete, o es gratis): se cambia sólo la cita', async () => {
    const gratis = await prisma.product.create({
      data: {
        venueId: m.venueId,
        sku: `${m.key}-gratis`,
        name: 'Valoración',
        categoryId: (await prisma.product.findUniqueOrThrow({ where: { id: corteId } })).categoryId,
        price: pesos(0),
      },
    })
    const { r, orderId } = await llega({ productId: gratis.id })
    expect(orderId).toBeFalsy()
    expect(await getReservationById(m.venueId, r.id)).toMatchObject({ staffLocked: null })
    await cambiar(r.id, { assignedStaffId: m.bea })
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: r.id } })).assignedStaffId).toBe(m.bea)
  })

  it('🔴 ya cobrada: no se cambia, la comisión sigue con Ana y se dice por qué', async () => {
    const { r, orderId } = await llega()
    await cobrar(orderId, 1000)
    const { orderNumber } = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })

    await expect(cambiar(r.id, { assignedStaffId: m.bea })).rejects.toMatchObject({
      statusCode: 400,
      code: 'RESERVATION_STAFF_ORDER_CLOSED',
      message: `La cuenta ${orderNumber} de esta cita ya se cerró: por eso ya no se cambia quién la atendió.`,
    })
    expect(await quien(r.id, orderId)).toEqual({ cita: m.ana, cuenta: m.ana })
    expect(await comisiones(orderId)).toEqual([['Ana', '100.00']])
    expect(await getReservationById(m.venueId, r.id)).toMatchObject({ staffLocked: { code: 'ORDER_CLOSED', orderNumber } })
  })

  it('con un abono: lo que ya pagó se queda con Ana, lo que falta es de Bea, y la ficha dice cuánto pagó', async () => {
    const { r, orderId } = await llega()
    await cobrar(orderId, 300)
    expect(await getReservationById(m.venueId, r.id)).toMatchObject({
      staffLocked: null,
      unpaidOrder: { id: orderId, amountDueCents: 70000, paidCents: 30000 },
    })
    await cambiar(r.id, { assignedStaffId: m.bea })
    await cobrar(orderId, 700)
    expect(await comisiones(orderId)).toEqual([
      ['Ana', '30.00'],
      ['Bea', '70.00'],
    ])
  })

  it('🔴 repetir el guardado (respuesta perdida) contesta lo mismo, también si en medio ya se cobró', async () => {
    const { r, orderId } = await llega()
    const vista = { expectedStaffId: m.ana, expectedStartsAt: r.startsAt }
    await cambiar(r.id, { assignedStaffId: m.bea }, vista)
    await cambiar(r.id, { assignedStaffId: m.bea }, vista)
    await cobrar(orderId, 1000)
    await cambiar(r.id, { assignedStaffId: m.bea }, vista)
    expect(await quien(r.id, orderId)).toEqual({ cita: m.bea, cuenta: m.bea })
  })

  it('🔴 dos personas lo cambian: la segunda no pisa a la primera', async () => {
    const { r, orderId } = await llega()
    const vista = { expectedStaffId: m.ana, expectedStartsAt: r.startsAt }
    await cambiar(r.id, { assignedStaffId: m.bea }, vista)
    expect(await comoSalio(cambiar(r.id, { assignedStaffId: m.owner }, vista))).toBe('409 APPOINTMENT_CHANGED')
    expect(await quien(r.id, orderId)).toEqual({ cita: m.bea, cuenta: m.bea })
  })

  it('🔴 la caja cobra en ese mismo momento: gane quien gane, la comisión es de quien quedó en la cuenta', async () => {
    for (let vuelta = 0; vuelta < 6; vuelta++) {
      const { r, orderId } = await llega()
      const [cambio] = await Promise.all([comoSalio(cambiar(r.id, { assignedStaffId: m.bea })), cobrar(orderId, 1000)])
      expect(['cambiada', '400 RESERVATION_STAFF_ORDER_CLOSED']).toContain(cambio)
      const [nombre, id] = cambio === 'cambiada' ? ['Bea', m.bea] : ['Ana', m.ana]
      expect(await quien(r.id, orderId)).toEqual({ cita: id, cuenta: id })
      expect(await comisiones(orderId)).toEqual([[nombre, '100.00']])
    }
  })

  it('🔴 parte de la cuenta se separó o se juntó con otra: no se cambia a medias, y se dice con cuál', async () => {
    const porCompartida = (orderNumber: string) => ({
      statusCode: 400,
      code: 'RESERVATION_STAFF_ORDER_SHARED',
      message: `Lo de esta cita se separó o se juntó en la cuenta ${orderNumber}: por eso ya no se cambia quién la atendió.`,
    })
    const dos = await llega({ productIds: [corteId, tinteId] })
    const tinte = await prisma.orderItem.findFirstOrThrow({ where: { orderId: dos.orderId, productId: tinteId } })
    await splitOrderItems(m.venueId, dos.orderId, [tinte.id], m.owner)
    const separada = await prisma.order.findFirstOrThrow({
      where: { venueId: m.venueId, id: { not: dos.orderId }, items: { some: { externalId: tinte.externalId! } } },
    })
    await expect(cambiar(dos.r.id, { assignedStaffId: m.bea })).rejects.toMatchObject(porCompartida(separada.orderNumber))
    expect(await quien(dos.r.id, dos.orderId)).toEqual({ cita: m.ana, cuenta: m.ana })

    const [una, otra] = [await llega(), await llega()]
    await mergeOrders(m.venueId, otra.orderId, una.orderId, m.owner)
    const { orderNumber } = await prisma.order.findUniqueOrThrow({ where: { id: otra.orderId } })
    for (const { r } of [una, otra]) {
      await expect(cambiar(r.id, { assignedStaffId: m.bea })).rejects.toMatchObject(porCompartida(orderNumber))
      expect(await getReservationById(m.venueId, r.id)).toMatchObject({ staffLocked: { code: 'ORDER_SHARED', orderNumber } })
      expect(await quien(r.id, otra.orderId)).toEqual({ cita: m.ana, cuenta: m.ana })
    }
  })

  it('🔴 una cuenta que «Deshacer llegada» ya soltó es historia: en la llegada de ahora sí se cambia', async () => {
    const { r, orderId } = await llega()
    await cobrar(orderId, 1000)
    const { id: paymentId } = await prisma.payment.findFirstOrThrow({ where: { orderId } })
    await issueRefund({ venueId: m.venueId, paymentId, amount: 100000, reason: 'RETURNED_GOODS', staffId: m.owner } as any)
    const actor = { type: 'HUMAN' as const, staffId: m.owner }
    await deshacerLlegada({ reservationId: r.id, venueId: m.venueId, actor, source: 'DASHBOARD', now: new Date() })
    const otraVez = await checkInReservationAndOpenOrder({
      reservationId: r.id,
      venueId: m.venueId,
      actor,
      source: 'DASHBOARD',
      now: new Date(),
    })
    expect(otraVez.orderId).not.toBe(orderId)
    expect(await getReservationById(m.venueId, r.id)).toMatchObject({ staffLocked: null })
    await cambiar(r.id, { assignedStaffId: m.bea })
    expect(await quien(r.id, otraVez.orderId!)).toEqual({ cita: m.bea, cuenta: m.bea })
  })

  it('🔴 juntada con una venta suelta: si la recibió, todo pasa a Bea; si se fue a la otra, no se cambia a medias', async () => {
    const suelta = () =>
      prisma.order.create({
        data: {
          venueId: m.venueId,
          orderNumber: `SUELTA-${randomUUID().slice(0, 8)}`,
          subtotal: pesos(500),
          total: pesos(500),
          remainingBalance: pesos(500),
          taxAmount: pesos(0),
          servedById: m.ana,
          createdById: m.ana,
          items: {
            create: {
              productId: tinteId,
              productName: 'Tinte',
              quantity: 1,
              unitPrice: pesos(500),
              total: pesos(500),
              taxAmount: pesos(0),
            },
          },
        },
      })
    const [recibe, seVa, a, b] = [await llega(), await llega({ productIds: [corteId, tinteId] }), await suelta(), await suelta()]
    await mergeOrders(m.venueId, recibe.orderId, a.id, m.owner)
    expect(await getReservationById(m.venueId, recibe.r.id)).toMatchObject({ staffLocked: null })
    await cambiar(recibe.r.id, { assignedStaffId: m.bea })
    expect(await quien(recibe.r.id, recibe.orderId)).toEqual({ cita: m.bea, cuenta: m.bea })

    // Se va a la otra cuando ya no le quedaba ningún renglón de los suyos.
    await prisma.orderItem.updateMany({ where: { orderId: seVa.orderId }, data: { externalId: null } })
    await mergeOrders(m.venueId, b.id, seVa.orderId, m.owner)
    expect(await getReservationById(m.venueId, seVa.r.id)).toMatchObject({
      staffLocked: { code: 'ORDER_SHARED', orderNumber: b.orderNumber },
    })
    await expect(cambiar(seVa.r.id, { assignedStaffId: m.bea })).rejects.toMatchObject({ code: 'RESERVATION_STAFF_ORDER_SHARED' })
    expect(await quien(seVa.r.id, b.id)).toEqual({ cita: m.ana, cuenta: m.ana })
  })

  it.each([
    ['«Deshacer separación»', { porCuenta: true, deshacerSeparacion: true }],
    ['«Fusionar cuentas»', undefined],
  ] as const)('🔴 se separó por error y se regresó con %s: vuelve a ser una sola cuenta y sí se cambia', async (_como, opciones) => {
    const { r, orderId } = await llega({ productIds: [corteId, tinteId] })
    const tinte = await prisma.orderItem.findFirstOrThrow({ where: { orderId, productId: tinteId } })
    await splitOrderItems(m.venueId, orderId, [tinte.id], m.owner)
    const separada = await prisma.order.findFirstOrThrow({
      where: { venueId: m.venueId, id: { not: orderId }, items: { some: { externalId: tinte.externalId! } } },
    })
    expect(await getReservationById(m.venueId, r.id)).toMatchObject({ staffLocked: { code: 'ORDER_SHARED' } })
    await mergeOrders(m.venueId, orderId, separada.id, m.owner, opciones)
    expect(await getReservationById(m.venueId, r.id)).toMatchObject({ staffLocked: null })
    await cambiar(r.id, { assignedStaffId: m.bea })
    expect(await quien(r.id, orderId)).toEqual({ cita: m.bea, cuenta: m.bea })
  })

  it('🔴 sólo a alguien activo de este negocio', async () => {
    const { r, orderId } = await llega()
    const ajena = await prisma.staff.create({ data: { email: `${m.key}-ajena@example.test`, firstName: 'Ajena', lastName: 'QA' } })
    await expect(cambiar(r.id, { assignedStaffId: ajena.id })).rejects.toMatchObject({ statusCode: 400 })
    const baja = await prisma.staff.create({
      data: {
        email: `${m.key}-baja@example.test`,
        firstName: 'Baja',
        lastName: 'QA',
        venues: { create: { venueId: m.venueId, role: 'WAITER', active: false } },
      },
    })
    await expect(cambiar(r.id, { assignedStaffId: baja.id })).rejects.toMatchObject({ statusCode: 400 })
    expect(await quien(r.id, orderId)).toEqual({ cita: m.ana, cuenta: m.ana })
  })

  it('queda en la bitácora quién la atendía, quién la atendió y en qué cuenta', async () => {
    const { r, orderId } = await llega()
    await cambiar(r.id, { assignedStaffId: m.bea })
    expect(logAction).toHaveBeenCalledWith({
      staffId: m.owner,
      venueId: m.venueId,
      action: 'RESERVATION_UPDATED',
      entity: 'Reservation',
      entityId: r.id,
      data: { confirmationCode: r.confirmationCode, staff: { from: m.ana, to: m.bea }, orderId },
    })
  })

  describe('regresión: lo demás se sigue negando igual', () => {
    it.each([
      ['otro dato junto con la persona', () => ({ assignedStaffId: m.bea, internalNotes: 'x' })],
      ['sólo otro dato', () => ({ guestName: 'Otra' })],
      ['quitarle a la persona', () => ({ assignedStaffId: null })],
    ])('%s, ya llegada', async (_caso, data) => {
      const { r, orderId } = await llega()
      await expect(cambiar(r.id, data())).rejects.toMatchObject({
        statusCode: 400,
        message: 'No se puede cambiar: la cita ya está marcada como «Llegó».',
      })
      expect(await quien(r.id, orderId)).toEqual({ cita: m.ana, cuenta: m.ana })
    })

    it.each(['CANCELLED', 'NO_SHOW'] as const)('una %s no cambia de persona', async status => {
      const r = await cita({ status })
      expect(await comoSalio(cambiar(r.id, { assignedStaffId: m.bea }))).toMatch(/^400/)
      expect(await getReservationById(m.venueId, r.id)).toMatchObject({ staffLocked: null })
    })

    it('antes de llegar todo sigue como estaba: con otra cita a esa hora, no', async () => {
      const r = await cita()
      await cita({ startsAt: r.startsAt, endsAt: r.endsAt, blockedEndsAt: r.endsAt, assignedStaffId: m.bea })
      await expect(cambiar(r.id, { assignedStaffId: m.bea })).rejects.toMatchObject({ statusCode: 409 })
      expect(await getReservationById(m.venueId, r.id)).toMatchObject({ staffLocked: null })
    })
  })
})
