/**
 * Integration (REAL DB) — hz:ca62cbc2:D1: el carrito de una clase que se cambió de horario no la cobra dos veces.
 *
 * Antes: CAJERA toca «Inscribir y cobrar» (el carrito guarda el folio de la reserva) → RECEPCIÓN o la clienta cambian la clase: nace otra
 * reserva y las cuentas de la vieja pasan a ella → CAJERA cobra: la venta se ligaba al folio viejo, donde el índice de «una cuenta por
 * reserva» ya no choca con nada → al llegar la clienta se abría OTRA cuenta por la misma clase.
 *
 * Ahora la venta sigue el cambio y queda en la reserva de hoy, igual que si se hubiera cobrado antes de cambiarla.
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test'

import '../../__helpers__/integration-setup'
import { randomUUID } from 'node:crypto'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { checkInReservationAndOpenOrder, undoCheckInConSello, type CheckInActor } from '@/services/reservation/checkIn.service'
import { rescheduleClassReservation } from '@/services/dashboard/reservation.dashboard.service'
import {
  crearVentaDeMostradorEnTx,
  createOrderWithItems,
  mergeOrders,
  payCashOrder,
  prepararVentaDeMostrador,
} from '@/services/mobile/order.mobile.service'
import { CATEGORIA_DINERO_DE_CITA_CON_CUENTA } from '@/services/shared/cuentaCancelada'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { PRESUPUESTO_DEL_SELLO } from '@/services/wallet/stampLedger.service'
import { leerReservaDeHoy } from '@/services/reservation/createOrderFromReservation'

// La de verdad, pero una prueba puede meter otro cambio de clase justo después de que conteste.
jest.mock('@/services/reservation/createOrderFromReservation', () => {
  const real = jest.requireActual('@/services/reservation/createOrderFromReservation')
  return { ...real, leerReservaDeHoy: jest.fn(real.leerReservaDeHoy) }
})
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

describe('hz:ca62cbc2:D1 — la venta de una clase cambiada queda en la reserva de hoy (integration, real DB)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let staffId: string
  let actor: CheckInActor
  let yogaId: string
  let clases: string[]
  let k = 0

  /** Una reserva de la clase de las 9 («Inscribir y cobrar» la crea confirmada y sin cuenta). */
  const reserva = async (extra: Record<string, unknown> = {}) => {
    const clase = await prisma.classSession.findUniqueOrThrow({ where: { id: clases[0] } })
    return prisma.reservation.create({
      data: {
        venueId: venueId!,
        confirmationCode: `ITEST-CAM-${RUN}-${++k}`,
        startsAt: clase.startsAt,
        endsAt: clase.endsAt,
        blockedEndsAt: clase.endsAt,
        duration: 60,
        status: 'CONFIRMED',
        productId: yogaId,
        classSessionId: clase.id,
        guestName: 'Ana',
        statusLog: [{ status: 'CONFIRMED', at: new Date().toISOString(), by: null }],
        ...extra,
      },
    })
  }

  const cambiar = (reservationId: string, clase = 1) =>
    rescheduleClassReservation({
      venueId: venueId!,
      reservationId,
      newClassSessionId: clases[clase],
      rescheduledBy: staffId,
      audiencia: 'PERSONAL',
    })

  /** El carrito del POS sembrado con el folio de la reserva. */
  const carrito = (reservationId: string, extra: Record<string, unknown> = {}) =>
    ({
      staffId,
      source: 'AVOQADO_ANDROID',
      orderType: 'TAKEOUT',
      items: [{ productId: yogaId, quantity: 1 }],
      externalId: randomUUID(),
      reservationId,
      ...extra,
    }) as any
  const vender = (reservationId: string, extra: Record<string, unknown> = {}) =>
    createOrderWithItems(venueId!, carrito(reservationId, extra))
  const SIN_RED = { isOfflineReplay: true, payLater: false, metodoDePago: 'CASH' }

  const cobrar = (orderId: string) => payCashOrder(venueId!, orderId, { amount: 20000, tip: 0, staffId, idempotencyKey: randomUUID() })
  const llegada = (reservationId: string) =>
    checkInReservationAndOpenOrder({ reservationId, venueId: venueId!, actor, source: 'DASHBOARD', now: new Date() })

  /** Todas las cuentas vivas con la clase de ESTA clienta, estén en el folio que estén. */
  const cuentas = (folios: string[]) =>
    prisma.order.findMany({
      where: { venueId, reservationId: { in: folios }, status: { notIn: ['CANCELLED', 'DELETED'] } },
      select: { id: true, reservationId: true, paymentStatus: true },
    })
  const casos = (folios: string[]) =>
    prisma.moneyAnomaly.findMany({
      where: { venueId, reservationId: { in: folios }, category: CATEGORIA_DINERO_DE_CITA_CON_CUENTA },
      take: 5,
    })

  /** Espera a que un cambio de clase quede esperando la fila de una reserva que otra transacción tiene. */
  const esperarCandado = async (siNo: string) => {
    const limite = Date.now() + 10_000
    for (;;) {
      const [{ n }] = await prisma.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE NOT l.granted AND l.locktype = 'transactionid' AND a.datname = current_database()
          AND a.query ILIKE '%"Reservation"%' AND a.query NOT ILIKE '%pg_locks%'`
      if (n > 0) return
      if (Date.now() > limite) throw new Error(siNo)
      await new Promise(res => setTimeout(res, 50))
    }
  }

  beforeAll(async () => {
    orgId = (await prisma.organization.create({ data: { name: 'ITEST CAM Org', email: `itest-cam-${RUN}@test.com`, phone: '5550000000' } }))
      .id
    venueId = (
      await prisma.venue.create({
        data: {
          name: 'ITEST CAM Venue',
          slug: `itest-cam-${RUN}`,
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
          email: `recep-cam-${RUN}@test.com`,
          firstName: 'Recepción',
          lastName: 'ITEST',
          venues: { create: { venueId: venueId!, role: 'CASHIER', active: true } },
        },
      })
    ).id
    actor = { type: 'HUMAN', staffId }
    const category = await prisma.menuCategory.create({ data: { venueId: venueId!, name: 'Clases', slug: `clases-cam-${RUN}` } })
    yogaId = (
      await prisma.product.create({
        data: {
          venueId: venueId!,
          sku: `CAM-${RUN}`,
          name: 'Yoga',
          type: 'CLASS',
          categoryId: category.id,
          price: new Prisma.Decimal(200),
        },
        select: { id: true },
      })
    ).id
    clases = []
    for (const horas of [1, 2, 3]) {
      const startsAt = new Date(Date.now() + horas * 3600_000)
      const { id } = await prisma.classSession.create({
        data: {
          venueId: venueId!,
          productId: yogaId,
          startsAt,
          endsAt: new Date(startsAt.getTime() + 3600_000),
          duration: 60,
          capacity: 50,
        },
        select: { id: true },
      })
      clases.push(id)
    }
  })

  afterAll(async () => {
    const step = (fn: () => Promise<unknown>) => fn().catch(() => {})
    // 🔴 Sin fixture no se limpia NADA.
    if (!venueId) return
    await step(() => prisma.payment.deleteMany({ where: { venueId } }))
    await step(() => prisma.orderItem.deleteMany({ where: { order: { venueId } } }))
    await step(() => prisma.order.deleteMany({ where: { venueId } }))
    await step(() => prisma.activityLog.deleteMany({ where: { venueId } }))
    await step(() => prisma.moneyAnomaly.deleteMany({ where: { venueId } }))
    await step(() => prisma.reservation.deleteMany({ where: { venueId } }))
    await step(() => prisma.classSession.deleteMany({ where: { venueId } }))
    await step(() => prisma.product.deleteMany({ where: { venueId } }))
    await step(() => prisma.menuCategory.deleteMany({ where: { venueId } }))
    await step(() => prisma.staffVenue.deleteMany({ where: { venueId } }))
    await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
    if (staffId) await step(() => prisma.staff.deleteMany({ where: { id: staffId } }))
    if (orgId) await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
    await prisma.$disconnect()
  })

  it.each([
    ['en línea', {}],
    ['en efectivo sin red que sube después', SIN_RED],
  ])('🔴 el carrito con el folio viejo se cobra %s: queda en la reserva de hoy y la llegada no abre otra cuenta', async (_, extra) => {
    const vieja = await reserva()
    const nueva = await cambiar(vieja.id)

    const venta = await vender(vieja.id, extra)
    await cobrar(venta.id)
    const llego = await llegada(nueva.id)

    expect(llego.orderId).toBe(venta.id)
    expect(llego.orderCreated).toBe(false)
    expect(await cuentas([vieja.id, nueva.id])).toEqual([{ id: venta.id, reservationId: nueva.id, paymentStatus: 'PAID' }])
    expect(await casos([vieja.id, nueva.id])).toHaveLength(0)
  })

  it('🔴 dos cambios seguidos: sigue hasta la reserva de hoy', async () => {
    const primera = await reserva()
    const segunda = await cambiar(primera.id, 1)
    const tercera = await cambiar(segunda.id, 2)

    const venta = await vender(primera.id)

    expect(await cuentas([primera.id, segunda.id, tercera.id])).toEqual([
      { id: venta.id, reservationId: tercera.id, paymentStatus: 'PENDING' },
    ])
  })

  it('🔴 si la clienta ya llegó a la clase nueva, sale su cuenta: en línea un aviso, sin red un rechazo con UN caso de dinero', async () => {
    const vieja = await reserva()
    const nueva = await cambiar(vieja.id)
    const suya = (await llegada(nueva.id)).orderId!
    const { orderNumber } = await prisma.order.findUniqueOrThrow({ where: { id: suya }, select: { orderNumber: true } })

    const enLinea = vender(vieja.id)
    await expect(enLinea).rejects.toMatchObject({ statusCode: 409, code: 'RESERVATION_ORDER_EXISTS' })
    await expect(enLinea).rejects.toThrow(`ya tiene su cuenta ${orderNumber}: cóbrala ahí.`)
    expect(await casos([vieja.id, nueva.id])).toHaveLength(0)

    const externalId = randomUUID()
    await expect(vender(vieja.id, { externalId, ...SIN_RED })).rejects.toMatchObject({ statusCode: 400, code: 'RESERVATION_ORDER_EXISTS' })
    await expect(vender(vieja.id, { externalId, ...SIN_RED })).rejects.toMatchObject({ statusCode: 400 })
    expect(await casos([vieja.id, nueva.id])).toMatchObject([{ reservationId: nueva.id }])
    expect((await cuentas([vieja.id, nueva.id])).map(o => o.id)).toEqual([suya])
  })

  it('🔴 Codex r1 #2: la clase cambia OTRA vez mientras se arma el aviso: sale la cuenta y su caso, no un error del servidor', async () => {
    const vieja = await reserva()
    const nueva = await cambiar(vieja.id)
    const suya = await vender(nueva.id)
    const real = jest.requireActual('@/services/reservation/createOrderFromReservation').leerReservaDeHoy
    let tercera = ''
    jest.mocked(leerReservaDeHoy).mockImplementationOnce(async (db, args) => {
      const hoy = await real(db, args)
      tercera = (await cambiar(nueva.id, 2)).id
      return hoy
    })

    await expect(vender(vieja.id, SIN_RED)).rejects.toMatchObject({ statusCode: 400, code: 'RESERVATION_ORDER_EXISTS' })
    expect(await casos([vieja.id, nueva.id, tercera])).toHaveLength(1)
    expect(await cuentas([vieja.id, nueva.id, tercera])).toEqual([{ id: suya.id, reservationId: tercera, paymentStatus: 'PENDING' }])
  })

  it('🔴 Codex r1 #3: una venta sin llave que se reenvía tras otro cambio de clase deja UN caso de dinero, no dos', async () => {
    const vieja = await reserva()
    const nueva = await cambiar(vieja.id)
    await vender(nueva.id)
    const sinLlave = { externalId: undefined, ...SIN_RED }

    await expect(vender(vieja.id, sinLlave)).rejects.toMatchObject({ statusCode: 400 })
    const tercera = await cambiar(nueva.id, 2)
    await expect(vender(vieja.id, sinLlave)).rejects.toMatchObject({ statusCode: 400 })

    expect(await casos([vieja.id, nueva.id, tercera.id])).toHaveLength(1)
  })

  it('🔴 Codex r2 #2 de hz:e1c9f36f:D3: la cuenta de la llegada deshecha se juntó con otra y luego se cambió la clase', async () => {
    const vieja = await reserva()
    const suya = (await llegada(vieja.id)).orderId!
    await withDeadlockRetry(
      tx => undoCheckInConSello(tx, { reservationId: vieja.id, venueId: venueId!, actor, source: 'DASHBOARD', now: new Date() }),
      { etiqueta: 'undoCheckIn', ...PRESUPUESTO_DEL_SELLO },
    )
    const bebida = await prisma.order.create({
      data: {
        venueId: venueId!,
        orderNumber: `ITEST-CAM-${RUN}-B${++k}`,
        subtotal: 50,
        taxAmount: 0,
        total: 50,
        remainingBalance: 50,
        paymentStatus: 'PENDING',
        status: 'CONFIRMED',
      },
    })
    const viva = await prisma.order.findFirst({ where: { id: suya, status: { notIn: ['CANCELLED', 'DELETED'] } } })
    if (!viva) await prisma.order.update({ where: { id: suya }, data: { status: 'CONFIRMED' } }) // la que dejaba abierta un deshacer viejo
    await mergeOrders(venueId!, bebida.id, suya)
    const nueva = await cambiar(vieja.id)

    await expect(vender(vieja.id)).rejects.toMatchObject({ statusCode: 409, code: 'RESERVATION_ORDER_MERGED' })
    expect(await cuentas([vieja.id, nueva.id])).toHaveLength(0)
  })

  it('🔴 el anticipo pagado en línea pasó a la reserva nueva: el carrito viejo no cobra el total completo', async () => {
    const vieja = await reserva({ depositStatus: 'PAID', depositAmount: 100, depositPaidAt: new Date() })
    const nueva = await cambiar(vieja.id)

    await expect(vender(vieja.id)).rejects.toMatchObject({ statusCode: 409, code: 'RESERVATION_PREPAYMENT_NEEDS_CHECK_IN' })
    expect(await cuentas([vieja.id, nueva.id])).toHaveLength(0)
  })

  it('🔴 Codex r2 #2: con la base sin conexiones libres, un rechazo que ya se conoce sale tal cual en línea, no como un 500', async () => {
    const vieja = await reserva({ depositStatus: 'PAID', depositAmount: 100, depositPaidAt: new Date() })
    await cambiar(vieja.id)
    const abrir = prisma.$transaction.bind(prisma) as any
    const espia = jest.spyOn(prisma, '$transaction').mockImplementation(((cuerpo: any, opciones: any) => {
      if (opciones?.isolationLevel !== 'RepeatableRead') return abrir(cuerpo, opciones)
      return Promise.reject(
        new Prisma.PrismaClientKnownRequestError('Unable to start a transaction', { code: 'P2028', clientVersion: 'x' }),
      )
    }) as any)
    const error: any = await vender(vieja.id).catch(e => e)
    espia.mockRestore()
    expect(error).toMatchObject({ statusCode: 409, code: 'RESERVATION_PREPAYMENT_NEEDS_CHECK_IN' })
  })

  it('🔴 la venta y el cambio en el mismo segundo: la venta todavía no confirma cuando se pide el cambio', async () => {
    const vieja = await reserva()
    let soltar!: () => void
    const puerta = new Promise<void>(res => (soltar = res))
    let avisarHecha!: () => void
    const hecha = new Promise<void>(res => (avisarHecha = res))
    const input = carrito(vieja.id)
    const prep = await prepararVentaDeMostrador(venueId!, input)
    const venta = withDeadlockRetry(
      async tx => {
        const creada = await crearVentaDeMostradorEnTx(tx, venueId!, input, prep)
        avisarHecha()
        await puerta
        return creada
      },
      { etiqueta: 'itest-venta', timeout: 30_000, maxWait: 5_000 },
    )
    await hecha
    const cambio = cambiar(vieja.id)
    await esperarCandado('el cambio nunca llegó a esperar a la venta')
    soltar()
    await venta
    const nueva = await cambio

    expect((await cuentas([vieja.id, nueva.id])).map(o => o.reservationId)).toEqual([nueva.id])
    expect((await llegada(nueva.id)).orderCreated).toBe(false)
    expect(await cuentas([vieja.id, nueva.id])).toHaveLength(1)
  })

  it('regresión: sin cambio de clase, la venta queda en su reserva y el reenvío devuelve la misma', async () => {
    const r = await reserva()
    const externalId = randomUUID()
    const { id } = await vender(r.id, { externalId, ...SIN_RED })
    expect((await vender(r.id, { externalId, ...SIN_RED })).id).toBe(id)
    expect(await cuentas([r.id])).toEqual([{ id, reservationId: r.id, paymentStatus: 'PENDING' }])
  })

  it('regresión: la venta hecha ANTES del cambio se va con él, y su reenvío la sigue devolviendo', async () => {
    const vieja = await reserva()
    const externalId = randomUUID()
    const { id } = await vender(vieja.id, { externalId, ...SIN_RED })
    const nueva = await cambiar(vieja.id)
    expect((await vender(vieja.id, { externalId, ...SIN_RED })).id).toBe(id)
    expect(await cuentas([vieja.id, nueva.id])).toEqual([{ id, reservationId: nueva.id, paymentStatus: 'PENDING' }])
  })

  it('hz:0e9fdf20:D6: el depósito que el negocio ya devolvió desde su Stripe llega devuelto a la reserva nueva, con su fecha', async () => {
    const DEVUELTO = {
      depositAmount: new Prisma.Decimal(300),
      depositStatus: 'REFUNDED' as const,
      depositProcessorRef: `pi_cam_${RUN}`,
      depositPaidAt: new Date('2026-12-18T18:00:00.000Z'),
      depositRefundedAt: new Date('2026-12-20T18:00:00.000Z'),
      refundStatus: 'SUCCEEDED' as const,
      refundRequestedAt: new Date('2026-12-20T18:00:00.000Z'),
      refundProcessorRef: `re_cam_${RUN}`,
    }
    const vieja = await reserva(DEVUELTO)
    await cambiar(vieja.id)
    const antes = await prisma.reservation.findUniqueOrThrow({ where: { id: vieja.id } })
    expect(antes).toMatchObject({ depositStatus: null, refundStatus: null, depositRefundedAt: null })
    expect(await prisma.reservation.findUniqueOrThrow({ where: { id: antes.changedToReservationId! } })).toMatchObject(DEVUELTO)
  })
})
