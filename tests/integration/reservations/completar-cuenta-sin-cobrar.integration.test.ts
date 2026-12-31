/**
 * Integration (REAL DB) — hz:97e5caff:D1: «Completar» dice si la cuenta de la cita sigue sin cobrar.
 *
 * Antes: RECEPCIÓN marca la llegada (nace su cuenta de $200) → termina el servicio → «Completar» → «Reservación completada», y la
 * cuenta se quedaba abierta sin que nadie se enterara. Ahora la respuesta y la ficha traen `unpaidOrder`; completar nunca se frena.
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test'

import '../../__helpers__/integration-setup'
import { randomUUID } from 'node:crypto'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { checkInReservationAndOpenOrder } from '@/services/reservation/checkIn.service'
import { cancelOrder, createOrderWithItems, listOrders, mergeOrders, payCashOrder } from '@/services/mobile/order.mobile.service'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { completeReservation, getReservationById } from '@/services/dashboard/reservation.dashboard.service'

jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))

const RUN = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`

describe('hz:97e5caff:D1 — completar una cita dice si su cuenta sigue sin cobrar (integration, real DB)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let staffId: string | undefined
  let corteId: string
  let gratisId: string
  let k = 0

  const cita = (extra: Partial<Prisma.ReservationUncheckedCreateInput> = {}) =>
    prisma.reservation.create({
      data: {
        venueId: venueId!,
        confirmationCode: `ITEST-COM-${RUN}-${++k}`,
        startsAt: new Date(Date.now() + 3600_000),
        endsAt: new Date(Date.now() + 7200_000),
        blockedEndsAt: new Date(Date.now() + 7200_000),
        duration: 60,
        status: 'CONFIRMED',
        productId: corteId,
        guestName: 'Ana',
        statusLog: [{ status: 'CONFIRMED', at: new Date(Date.now() - 60_000).toISOString(), by: null }],
        ...extra,
      },
    })
  const marcarLlegada = (reservationId: string) =>
    checkInReservationAndOpenOrder({
      reservationId,
      venueId: venueId!,
      actor: { type: 'HUMAN', staffId: staffId! },
      source: 'DASHBOARD',
      now: new Date(),
    })
  const llegar = async (extra: Partial<Prisma.ReservationUncheckedCreateInput> = {}) => {
    const r = await cita(extra)
    const { orderId } = await marcarLlegada(r.id)
    const orden = await prisma.order.findUniqueOrThrow({ where: { id: orderId! }, select: { id: true, orderNumber: true } })
    return { id: r.id, orden }
  }
  const cobrar = (orderId: string, pesos: number, propina = 0) =>
    payCashOrder(venueId!, orderId, { amount: pesos * 100, tip: propina * 100, staffId: staffId!, idempotencyKey: randomUUID() } as any)
  const completar = (id: string) => completeReservation(venueId!, id, staffId!) as Promise<any>
  const ficha = (id: string) => getReservationById(venueId!, id) as Promise<any>

  beforeAll(async () => {
    orgId = (await prisma.organization.create({ data: { name: 'ITEST COM Org', email: `itest-com-${RUN}@test.com`, phone: '5550000000' } }))
      .id
    venueId = (
      await prisma.venue.create({
        data: {
          name: 'ITEST COM Venue',
          slug: `itest-com-${RUN}`,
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
          email: `recep-com-${RUN}@test.com`,
          firstName: 'Recepción',
          lastName: 'ITEST',
          venues: { create: { venueId, role: 'CASHIER', active: true } },
        },
      })
    ).id
    const category = await prisma.menuCategory.create({ data: { venueId, name: 'Servicios', slug: `serv-com-${RUN}` } })
    const producto = async (name: string, price: number) =>
      (
        await prisma.product.create({
          data: { venueId: venueId!, sku: `COM-${name}-${RUN}`, name, categoryId: category.id, price: new Prisma.Decimal(price) },
          select: { id: true },
        })
      ).id
    corteId = await producto('Corte', 200)
    gratisId = await producto('Valoracion', 0)
  })

  afterAll(async () => {
    const step = (fn: () => Promise<unknown>) => fn().catch(() => {})
    // 🔴 Sin fixture no se limpia NADA.
    if (!venueId) return
    await step(() => prisma.paymentEffect.deleteMany({ where: { venueId } }))
    await step(() => prisma.paymentAllocation.deleteMany({ where: { order: { venueId } } }))
    await step(() => prisma.payment.deleteMany({ where: { venueId } }))
    await step(() => prisma.orderItem.deleteMany({ where: { order: { venueId } } }))
    await step(() => prisma.order.deleteMany({ where: { venueId } }))
    await step(() => prisma.activityLog.deleteMany({ where: { venueId } }))
    await step(() => prisma.idempotencyRequest.deleteMany({ where: { organizationId: orgId } }))
    await step(() => prisma.reservation.deleteMany({ where: { venueId } }))
    await step(() => prisma.table.deleteMany({ where: { venueId } }))
    await step(() => prisma.venueTenderTypeRevision.deleteMany({ where: { tenderType: { venueId } } }))
    await step(() => prisma.venueTenderType.deleteMany({ where: { venueId } }))
    await step(() => prisma.product.deleteMany({ where: { venueId } }))
    await step(() => prisma.menuCategory.deleteMany({ where: { venueId } }))
    await step(() => prisma.staffVenue.deleteMany({ where: { venueId } }))
    await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
    if (staffId) await step(() => prisma.staff.deleteMany({ where: { id: staffId } }))
    if (orgId) await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
    await prisma.$disconnect()
  })

  it('🔴 sin cobrar: se completa y dice cuál es y cuánto falta; la ficha lo sigue diciendo hasta que se cobra', async () => {
    const { id, orden } = await llegar()
    const falta = { ...orden, amountDueCents: 20000, paidCents: 0, isTableOrder: false }

    expect((await ficha(id)).unpaidOrder).toEqual(falta) // también en curso
    expect(await completar(id)).toMatchObject({ status: 'COMPLETED', unpaidOrder: falta })
    expect((await ficha(id)).unpaidOrder).toEqual(falta)

    await cobrar(orden.id, 200)
    expect((await ficha(id)).unpaidOrder).toBeNull()
  })

  it('ya cobrada antes de completar: no avisa de nada', async () => {
    const { id, orden } = await llegar()
    await cobrar(orden.id, 200)
    expect(await completar(id)).toMatchObject({ status: 'COMPLETED', unpaidOrder: null })
  })

  it('🔴 con un abono y su propina, dice sólo lo que falta: lo mismo que «Cuentas» del POS', async () => {
    const { id, orden } = await llegar()
    await cobrar(orden.id, 50, 10)
    const { unpaidOrder } = await completar(id)
    expect(unpaidOrder).toEqual({ ...orden, amountDueCents: 15000, paidCents: 5000, isTableOrder: false })
    const lista: any = await listOrders(venueId!, { page: 1, pageSize: 50, search: orden.orderNumber } as any)
    const fila = (lista.orders ?? lista.data).find((o: any) => o.id === orden.id)
    expect(fila.saldoPendienteCents).toBe(unpaidOrder.amountDueCents)
  })

  it('con el anticipo pagado en línea, sólo lo que falta; si lo cubre todo, nada', async () => {
    const anticipo = (pesos: number) =>
      ({
        depositAmount: new Prisma.Decimal(pesos),
        depositStatus: 'PAID',
        depositPaidAt: new Date(),
        depositProcessorRef: `pi_itest_${RUN}_${++k}`,
      }) as const
    const parte = await llegar(anticipo(80))
    expect((await completar(parte.id)).unpaidOrder).toEqual({ ...parte.orden, amountDueCents: 12000, paidCents: 8000, isTableOrder: false })
    const todo = await llegar(anticipo(200))
    expect((await completar(todo.id)).unpaidOrder).toBeNull()
  })

  it('un servicio de $0 no está «sin cobrar»: ni siquiera abre cuenta (hz:99e19f75:D2)', async () => {
    const { id } = await cita({ productId: gratisId })
    expect((await marcarLlegada(id)).orderId).toBeNull()
    expect((await completar(id)).unpaidOrder).toBeNull()
  })

  it('cancelada o reembolsada completa: no se pide cobrarla otra vez', async () => {
    const a = await llegar()
    await cancelOrder(venueId!, a.orden.id, 'prueba', staffId!)
    expect((await completar(a.id)).unpaidOrder).toBeNull()

    const b = await llegar()
    await cobrar(b.orden.id, 200)
    const pago = await prisma.payment.findFirstOrThrow({ where: { orderId: b.orden.id } })
    await issueRefund({ venueId: venueId!, paymentId: pago.id, amount: 20000, reason: 'RETURNED_GOODS', staffId: staffId! } as any)
    expect((await completar(b.id)).unpaidOrder).toBeNull()
  })

  it('🔴 juntada con otra cuenta: señala la que la recibió, con todo lo que ésa debe', async () => {
    const { id, orden } = await llegar()
    const otra: any = await createOrderWithItems(venueId!, {
      staffId: staffId!,
      source: 'AVOQADO_ANDROID',
      orderType: 'TAKEOUT',
      items: [{ productId: corteId, quantity: 1 }],
      externalId: randomUUID(),
    } as any)
    await mergeOrders(venueId!, otra.id, orden.id)
    const { orderNumber } = await prisma.order.findUniqueOrThrow({ where: { id: otra.id }, select: { orderNumber: true } })
    expect((await completar(id)).unpaidOrder).toEqual({
      id: otra.id,
      orderNumber,
      amountDueCents: 40000,
      paidCents: 0,
      isTableOrder: false,
    })
  })

  it('la de una mesa lo dice: el POS la cobra en «Mesas», no en su ventana de cobro', async () => {
    const mesa = await prisma.table.create({ data: { venueId: venueId!, number: `M${++k}`, capacity: 2, qrCode: `qr-${RUN}-${k}` } })
    const { id, orden } = await llegar({ tableId: mesa.id })
    expect((await completar(id)).unpaidOrder).toEqual({ ...orden, amountDueCents: 20000, paidCents: 0, isTableOrder: true })
  })

  it('una cita sin cuenta dice null', async () => {
    const r = await cita({ status: 'CHECKED_IN', checkedInAt: new Date() })
    expect((await completar(r.id)).unpaidOrder).toBeNull()
  })

  it('🔴 si leer la cuenta falla, la cita queda completada y no se inventa que «no debe nada»', async () => {
    const { id } = await llegar()
    const espia = jest.spyOn(prisma.order, 'findFirst').mockRejectedValueOnce(new Error('sin base'))
    const res = await completar(id)
    espia.mockRestore()
    expect(res.status).toBe('COMPLETED')
    expect(res).not.toHaveProperty('unpaidOrder')
  })
})
