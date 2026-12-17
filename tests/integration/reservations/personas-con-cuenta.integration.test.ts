/**
 * Integration (REAL DB) — hz:62375354:D3: una reserva que ya tiene su cuenta no cambia de personas ni de servicio en silencio.
 *
 * Antes: CAJERA cobra una clase para 1 («Inscribir y cobrar», la reserva sigue «Confirmada») → RECEPCIÓN la edita a 2 personas → al
 * marcar la llegada se reutiliza la cuenta de 1: el negocio cobra de menos y nadie recibe un aviso. Igual tras «Deshacer llegada», que
 * deja viva la cuenta sin cobrar. Ahora la edición se niega diciendo cuál es la cuenta y qué hacer.
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test'

import '../../__helpers__/integration-setup'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { checkInReservationAndOpenOrder, undoCheckInConSello, type CheckInActor } from '@/services/reservation/checkIn.service'
import { randomUUID } from 'node:crypto'
import { updateReservation } from '@/services/dashboard/reservation.dashboard.service'
import { cancelOrder, createOrderWithItems, mergeOrders, payCashOrder } from '@/services/mobile/order.mobile.service'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { PRESUPUESTO_DEL_SELLO } from '@/services/wallet/stampLedger.service'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
}))
jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn().mockResolvedValue({ notified: 0 }),
}))

const RUN = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`

describe('hz:62375354:D3 — cambiar las personas de una reserva que ya tiene cuenta (integration, real DB)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let staffId: string | undefined
  let actor: CheckInActor
  let corteId: string
  let otroServicioId: string
  let k = 0

  const cita = () =>
    prisma.reservation.create({
      data: {
        venueId: venueId!,
        confirmationCode: `ITEST-PER-${RUN}-${++k}`,
        startsAt: new Date(Date.now() + 3600_000),
        endsAt: new Date(Date.now() + 7200_000),
        blockedEndsAt: new Date(Date.now() + 7200_000),
        duration: 60,
        status: 'CONFIRMED',
        productId: corteId,
        guestName: 'Ana',
        statusLog: [{ status: 'CONFIRMED', at: new Date().toISOString(), by: null }],
      },
    })

  /** La cuenta de una bebida de $50, abierta en la caja. */
  const cuentaDeBebida = async () => {
    const o = await prisma.order.create({
      data: {
        venueId: venueId!,
        orderNumber: `ITEST-PER-${RUN}-B${++k}`,
        subtotal: 50,
        taxAmount: 0,
        total: 50,
        remainingBalance: 50,
        paymentStatus: 'PENDING',
        status: 'CONFIRMED',
      },
    })
    await prisma.orderItem.create({ data: { orderId: o.id, productName: 'Bebida', quantity: 1, unitPrice: 50, taxAmount: 0, total: 50 } })
    return o
  }

  const llegada = (reservationId: string) =>
    checkInReservationAndOpenOrder({ reservationId, venueId: venueId!, actor, source: 'DASHBOARD', now: new Date() })

  /** «Deshacer llegada» del panel y del MCP: la misma transacción que abre el controlador. */
  const deshacer = (reservationId: string) =>
    withDeadlockRetry(tx => undoCheckInConSello(tx, { reservationId, venueId: venueId!, actor, source: 'DASHBOARD', now: new Date() }), {
      etiqueta: 'undoCheckIn',
      ...PRESUPUESTO_DEL_SELLO,
    })

  const editar = (reservationId: string, data: Parameters<typeof updateReservation>[2]) =>
    updateReservation(venueId!, reservationId, data, { writeOrigin: 'DASHBOARD' }, staffId!)

  /** La venta del carrito del POS ligada a la reserva («Inscribir y cobrar»): la reserva sigue «Confirmada». */
  const ventaDeLaCita = (reservationId: string) =>
    createOrderWithItems(venueId!, {
      staffId: staffId!,
      source: 'AVOQADO_ANDROID',
      orderType: 'TAKEOUT',
      items: [{ productId: corteId!, quantity: 1 }],
      externalId: randomUUID(),
      reservationId,
    } as any)

  const personas = async (id: string) => (await prisma.reservation.findUniqueOrThrow({ where: { id } })).partySize
  const cuentaDe = (id: string) => prisma.order.findUniqueOrThrow({ where: { id } })

  beforeAll(async () => {
    orgId = (await prisma.organization.create({ data: { name: 'ITEST PER Org', email: `itest-per-${RUN}@test.com`, phone: '5550000000' } }))
      .id
    venueId = (
      await prisma.venue.create({
        data: {
          name: 'ITEST PER Venue',
          slug: `itest-per-${RUN}`,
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
          email: `recep-per-${RUN}@test.com`,
          firstName: 'Recepción',
          lastName: 'ITEST',
          venues: { create: { venueId: venueId!, role: 'CASHIER', active: true } },
        },
      })
    ).id
    actor = { type: 'HUMAN', staffId: staffId! }
    const category = await prisma.menuCategory.create({ data: { venueId: venueId!, name: 'Servicios', slug: `serv-per-${RUN}` } })
    corteId = (
      await prisma.product.create({
        data: { venueId: venueId!, sku: `PER-${RUN}`, name: 'Corte', categoryId: category.id, price: new Prisma.Decimal(200) },
        select: { id: true },
      })
    ).id
    otroServicioId = (
      await prisma.product.create({
        data: { venueId: venueId!, sku: `PER2-${RUN}`, name: 'Tinte', categoryId: category.id, price: new Prisma.Decimal(500) },
        select: { id: true },
      })
    ).id
  })

  afterAll(async () => {
    const step = (fn: () => Promise<unknown>) => fn().catch(() => {})
    // 🔴 Sin fixture no se limpia NADA.
    if (!venueId) return
    await step(() => prisma.payment.deleteMany({ where: { venueId } }))
    await step(() => prisma.orderItemModifier.deleteMany({ where: { orderItem: { order: { venueId } } } }))
    await step(() => prisma.orderItem.deleteMany({ where: { order: { venueId } } }))
    await step(() => prisma.order.deleteMany({ where: { venueId } }))
    await step(() => prisma.activityLog.deleteMany({ where: { venueId } }))
    await step(() => prisma.moneyAnomaly.deleteMany({ where: { venueId } }))
    await step(() => prisma.reservation.deleteMany({ where: { venueId } }))
    await step(() => prisma.product.deleteMany({ where: { venueId } }))
    await step(() => prisma.menuCategory.deleteMany({ where: { venueId } }))
    await step(() => prisma.staffVenue.deleteMany({ where: { venueId } }))
    await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
    if (staffId) await step(() => prisma.staff.deleteMany({ where: { id: staffId } }))
    if (orgId) await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
    await prisma.$disconnect()
  })

  it.each([
    ['sin cobrar', 0],
    ['con un abono', 5000],
    ['cobrada', 20000],
  ])(
    '🔴 «Inscribir y cobrar» para 1 (cuenta %s) y luego editar a 2 → se niega, dice cuál es la cuenta y no cambia nada',
    async (_, pago) => {
      const r = await cita()
      const venta = await ventaDeLaCita(r.id)
      if (pago) await payCashOrder(venueId!, venta.id, { amount: pago, tip: 0, staffId: staffId!, idempotencyKey: randomUUID() })
      const cuenta = await cuentaDe(venta.id)
      expect(Number(cuenta.paidAmount)).toBe(pago / 100)

      const edicion = editar(r.id, { partySize: 2 })
      await expect(edicion).rejects.toMatchObject({ statusCode: 400, code: 'RESERVATION_HAS_ORDER_EDIT_LOCKED' })
      await expect(edicion).rejects.toThrow(cuenta.orderNumber)
      expect(await personas(r.id)).toBe(1)
      // La llegada sigue usando esa misma cuenta, por la persona que se cobró.
      expect((await llegada(r.id)).orderId).toBe(venta.id)
    },
  )

  it('🔴 «Deshacer llegada» deja viva su cuenta: editar las personas o el servicio se niega', async () => {
    const r = await cita()
    const primera = await llegada(r.id)
    await deshacer(r.id)

    await expect(editar(r.id, { partySize: 3 })).rejects.toMatchObject({ code: 'RESERVATION_HAS_ORDER_EDIT_LOCKED' })
    await expect(editar(r.id, { productId: otroServicioId })).rejects.toMatchObject({ code: 'RESERVATION_HAS_ORDER_EDIT_LOCKED' })
    expect(await personas(r.id)).toBe(1)
    expect(Number((await cuentaDe(primera.orderId!)).total)).toBe(200)
  })

  it('🔴 su cuenta se juntó con otra: se niega y nombra la cuenta donde hoy se cobra, aunque esa ya se haya cancelado', async () => {
    const r = await cita()
    const venta = await ventaDeLaCita(r.id)
    const bebida = await cuentaDeBebida()
    await mergeOrders(venueId!, bebida.id, venta.id)

    await expect(editar(r.id, { partySize: 2 })).rejects.toThrow(bebida.orderNumber)
    // Cancelada la que la recibió, la llegada ya no abre otra: dejar editar sería atender a 2 sin cobrarles.
    await cancelOrder(venueId!, bebida.id, 'QA', staffId!)
    await expect(editar(r.id, { partySize: 2 })).rejects.toThrow(bebida.orderNumber)
    expect(await personas(r.id)).toBe(1)
  })

  it('cancelada la cuenta (la cancelación real del POS), se edita a 2 y la llegada abre otra por las 2', async () => {
    const r = await cita()
    const primera = await llegada(r.id)
    await deshacer(r.id)
    await cancelOrder(venueId!, primera.orderId!, 'Se abrió por error', staffId!)

    await editar(r.id, { partySize: 2 })
    const segunda = await llegada(r.id)
    expect(segunda.orderId).not.toBe(primera.orderId)
    expect(Number((await cuentaDe(segunda.orderId!)).total)).toBe(400)
  })

  it('regresión: con cuenta, una nota (aunque el formulario reenvíe las mismas personas y servicio) se guarda', async () => {
    const r = await cita()
    await ventaDeLaCita(r.id)
    await editar(r.id, { partySize: 1, productId: corteId, internalNotes: 'Llega tarde' })
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: r.id } })).internalNotes).toBe('Llega tarde')
  })

  it('regresión: sin cuenta, cambiar las personas sigue igual', async () => {
    const r = await cita()
    await editar(r.id, { partySize: 2 })
    expect(Number((await cuentaDe((await llegada(r.id)).orderId!)).total)).toBe(400)
  })
})
