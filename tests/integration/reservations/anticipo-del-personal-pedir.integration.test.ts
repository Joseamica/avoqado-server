/**
 * Integration (REAL DB) — hz:0e9fdf20:D1 · RECEPCIÓN pide un anticipo en una cita ya agendada.
 * Sólo se pide lo que se le va a poder descontar: el tope es el total de la cuenta que de verdad abre la llegada (R1).
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test'

const provider = {
  expireAuthorizationCheckout: jest.fn(async () => undefined),
  refund: jest.fn(),
  listRefunds: jest.fn(async () => [] as unknown[]),
}
jest.mock('@/services/payments/provider-registry', () => ({ __esModule: true, getProvider: () => provider }))
jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))
jest.mock('@/communication/rabbitmq/gcal-push-consumer', () => ({
  __esModule: true,
  publishPushNotification: jest.fn(async () => undefined),
}))
// El plan (Reservas) no es lo que se prueba.
jest.mock('@/middlewares/checkFeatureAccess.middleware', () => ({
  ...jest.requireActual('@/middlewares/checkFeatureAccess.middleware'),
  checkFeatureAccess: () => (_req: any, _res: any, next: any) => next(),
}))

import '../../__helpers__/integration-setup'
import { aTiempo, esperarBloqueado } from '../../__helpers__/candadosDePostgres'
import type { Server } from 'http'
import { Prisma } from '@prisma/client'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import { logAction } from '@/services/dashboard/activity-log.service'
import { cancelClassSession } from '@/services/dashboard/classSession.dashboard.service'
import * as reservas from '@/services/dashboard/reservation.dashboard.service'
import { pedirAnticipo } from '@/services/reservation/anticipoDelPersonal.service'
import { checkInReservationAndOpenOrder } from '@/services/reservation/checkIn.service'
import { totalDeLaLlegada } from '@/services/reservation/cuentaDeLaLlegada'

jest.setTimeout(60_000)

const RUN = Date.now()
const HORA = 3_600_000
const alAzar = () => Math.random().toString(36).slice(2, 9)

describe('D1 · pedir un anticipo (integration, real DB)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let staffId: string | undefined
  let customerId: string
  let packId: string
  let corteId: string
  let tinteId: string
  let merchantId: string
  let miradorId: string
  let server: Server
  const slug = `itest-d1p-${RUN}`

  const cita = (extra: Partial<Prisma.ReservationUncheckedCreateInput> = {}) =>
    prisma.reservation.create({
      data: {
        venueId: venueId!,
        customerId,
        confirmationCode: `ITEST-D1P-${RUN}-${alAzar().toUpperCase()}`,
        startsAt: new Date(Date.now() + 48 * HORA),
        endsAt: new Date(Date.now() + 49 * HORA),
        blockedEndsAt: new Date(Date.now() + 49 * HORA),
        duration: 60,
        status: 'CONFIRMED',
        channel: 'DASHBOARD',
        guestName: 'Ana',
        productId: corteId,
        ...extra,
      },
    })

  /** `creditos` lugares del corte pagados con un paquete, canjeados en esta reserva. */
  const pagarConPaquete = async (reservationId: string, creditos: number) => {
    const compra = await prisma.creditPackPurchase.create({
      data: { venueId: venueId!, customerId, creditPackId: packId, amountPaid: new Prisma.Decimal(1000), status: 'ACTIVE' },
    })
    const saldo = await prisma.creditItemBalance.create({
      data: { creditPackPurchaseId: compra.id, productId: corteId, originalQuantity: 5, remainingQuantity: 5 - creditos },
    })
    await prisma.creditTransaction.create({
      data: {
        venueId: venueId!,
        customerId,
        creditPackPurchaseId: compra.id,
        creditItemBalanceId: saldo.id,
        type: 'REDEEM',
        quantity: -creditos,
        reservationId,
      },
    })
  }

  const llegada = (reservationId: string) =>
    checkInReservationAndOpenOrder({
      reservationId,
      venueId: venueId!,
      actor: { type: 'HUMAN', staffId: staffId! },
      source: 'DASHBOARD',
      now: new Date(),
    })
  const pedir = (reservationId: string, amount = 300) =>
    pedirAnticipo({ venueId: venueId!, reservationId, amount: new Prisma.Decimal(amount), staffId: staffId! })
  const cancelar = (reservationId: string) => reservas.cancelReservation(venueId!, reservationId, staffId!)
  const leer = (id: string) => prisma.reservation.findUniqueOrThrow({ where: { id } })
  /** La bitácora va simulada en toda integración: se cuentan sus llamadas para esta cita. */
  const rastros = (id: string) =>
    (logAction as jest.Mock).mock.calls.map(c => c[0]).filter(r => r.entityId === id && r.action === 'RESERVATION_DEPOSIT_REQUESTED')

  /** Por la ruta real, como el panel. */
  const llamar = (
    metodo: 'post' | 'get' | 'delete',
    ruta: string,
    o: { cuerpo?: object; llave?: string; quien?: string; role?: string } = {},
  ) => {
    const token = jwt.sign(
      { sub: o.quien ?? staffId, orgId, venueId, role: o.role ?? 'OWNER' },
      process.env.ACCESS_TOKEN_SECRET as string,
      { expiresIn: '15m' },
    )
    const url = `/api/v1/dashboard/venues/${venueId}/reservations/${ruta}`
    const req = request(server)[metodo](url).set('Authorization', `Bearer ${token}`)
    if (o.llave) req.set('Idempotency-Key', o.llave)
    return req.send(o.cuerpo)
  }
  const laPagina = async (cancelSecret: string) =>
    (await request(server).get(`/api/v1/public/venues/${slug}/reservations/${cancelSecret}`).expect(200)).body

  /** Las dos llegan con la fila ocupada y pasan en el orden en que se formaron: cada una ya está detenida en Postgres cuando sigue la otra. */
  const formadas = async <A, B>(id: string, primera: () => Promise<A>, segunda: () => Promise<B>) => {
    let soltar!: () => void
    const suelta = new Promise<void>(r => (soltar = r))
    let avisar!: (pid: number) => void
    const tomada = new Promise<number>(r => (avisar = r))
    const tapon = prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT id FROM "Reservation" WHERE id = ${id} FOR UPDATE`
        const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
        avisar(pid)
        await suelta
      },
      { timeout: 30_000 },
    )
    const corriendo: Promise<unknown>[] = []
    const enFila: number[] = []
    const formar = async (p: Promise<unknown>) => {
      corriendo.push(p.catch(() => undefined))
      const espera = await esperarBloqueado(prisma, { bloqueadoPor: [...enFila], excepto: [...enFila], consulta: /./ })
      if (!espera) throw new Error('no se detuvo en el candado de la cita')
      enFila.push(espera.pid)
    }
    let a!: Promise<A>
    let b!: Promise<B>
    try {
      enFila.push(await aTiempo(tomada, 10_000, 'nadie tomó la fila'))
      await formar((a = primera()))
      await formar((b = segunda()))
    } finally {
      soltar()
      await Promise.all([...corriendo, tapon])
    }
    return Promise.allSettled([a, b])
  }

  const total = (reservationId: string) => prisma.$transaction(tx => totalDeLaLlegada(tx, { venueId: venueId!, reservationId }))

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: 'ITEST D1P Org', email: `itest-d1p-${RUN}@test.com`, phone: '5550000000' },
    })
    orgId = org.id
    venueId = (
      await prisma.venue.create({
        data: {
          name: 'ITEST D1P Venue',
          slug,
          organizationId: org.id,
          address: 'X',
          city: 'X',
          state: 'X',
          country: 'MX',
          zipCode: '00000',
          timezone: 'America/Mexico_City',
        },
      })
    ).id
    await prisma.reservationSettings.create({ data: { venueId } })
    staffId = (
      await prisma.staff.create({
        data: {
          email: `itest-d1p-staff-${RUN}@example.test`,
          firstName: 'Recepción',
          lastName: 'D1',
          organizations: { create: { organizationId: org.id, role: 'OWNER', isPrimary: true, isActive: true } },
          venues: { create: { venueId, role: 'OWNER', active: true } },
        },
      })
    ).id
    const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Servicios', slug: `d1p-${RUN}` } })
    const servicio = async (name: string, price: number) =>
      (
        await prisma.product.create({
          data: {
            venueId: venueId!,
            sku: `D1P-${name}-${RUN}`,
            name,
            type: 'APPOINTMENTS_SERVICE',
            duration: 60,
            categoryId: categoria.id,
            price: new Prisma.Decimal(price),
          },
        })
      ).id
    corteId = await servicio('Corte', 350)
    tinteId = await servicio('Tinte', 1200.5)
    customerId = (await prisma.customer.create({ data: { venueId, firstName: 'Ana' }, select: { id: true } })).id
    packId = (
      await prisma.creditPack.create({
        data: {
          venueId,
          name: '5 cortes',
          price: new Prisma.Decimal(1000),
          validityDays: 30,
          items: { create: [{ productId: corteId, quantity: 5 }] },
        },
        select: { id: true },
      })
    ).id
    miradorId = (
      await prisma.staff.create({
        data: {
          email: `itest-d1p-mira-${RUN}@example.test`,
          firstName: 'Mira',
          lastName: 'D1',
          organizations: { create: { organizationId: org.id, role: 'MEMBER', isPrimary: true, isActive: true } },
          venues: { create: { venueId, role: 'VIEWER', active: true } },
        },
      })
    ).id
    const providerId = (
      await prisma.paymentProvider.upsert({
        where: { code: 'STRIPE_CONNECT' },
        create: { code: 'STRIPE_CONNECT', name: 'Stripe Connect', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
        update: {},
      })
    ).id
    merchantId = (
      await prisma.ecommerceMerchant.create({
        data: {
          venueId,
          businessName: 'Pagos en línea de prueba',
          contactEmail: `itest-d1p-${RUN}@example.test`,
          publicKey: `pk_test_d1p_${RUN}`,
          secretKeyHash: `hash-d1p-${RUN}`,
          providerId,
          providerCredentials: {},
          chargesEnabled: true,
        },
      })
    ).id
    server = app.listen(0, '127.0.0.1')
    await new Promise<void>(listo => server.once('listening', () => listo()))
  })

  afterAll(async () => {
    if (server) await new Promise<void>(listo => server.close(() => listo()))
    const step = (fn: () => Promise<unknown>) => fn().catch(() => {})
    if (orgId) await step(() => prisma.idempotencyRequest.deleteMany({ where: { organizationId: orgId } }))
    if (venueId) {
      await step(() => prisma.creditTransaction.deleteMany({ where: { venueId } }))
      await step(() => prisma.creditItemBalance.deleteMany({ where: { creditPackPurchase: { venueId } } }))
      await step(() => prisma.creditPackPurchase.deleteMany({ where: { venueId } }))
      await step(() => prisma.orderItemModifier.deleteMany({ where: { orderItem: { order: { venueId } } } }))
      await step(() => prisma.orderItem.deleteMany({ where: { order: { venueId } } }))
      await step(() => prisma.order.deleteMany({ where: { venueId } }))
      await step(() => prisma.activityLog.deleteMany({ where: { venueId } }))
      await step(() => prisma.aggregatorBooking.deleteMany({ where: { venueId } }))
      await step(() => prisma.aggregatorConnection.deleteMany({ where: { venueId } }))
      await step(() => prisma.reservationModifier.deleteMany({ where: { reservation: { venueId } } }))
      await step(() => prisma.reservation.deleteMany({ where: { venueId } }))
      await step(() => prisma.classSession.deleteMany({ where: { venueId } }))
      await step(() => prisma.ecommerceMerchant.deleteMany({ where: { venueId } }))
      await step(() => prisma.creditPackItem.deleteMany({ where: { creditPack: { venueId } } }))
      await step(() => prisma.creditPack.deleteMany({ where: { venueId } }))
      await step(() => prisma.customer.deleteMany({ where: { venueId } }))
      await step(() => prisma.product.deleteMany({ where: { venueId } }))
      await step(() => prisma.menuCategory.deleteMany({ where: { venueId } }))
      await step(() => prisma.reservationSettings.deleteMany({ where: { venueId } }))
      await step(() => prisma.staffVenue.deleteMany({ where: { venueId } }))
      await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
    }
    const personas = [staffId, miradorId].filter((id): id is string => !!id)
    await step(() => prisma.staffOrganization.deleteMany({ where: { staffId: { in: personas } } }))
    await step(() => prisma.staff.deleteMany({ where: { id: { in: personas } } }))
    if (orgId) await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
  })

  describe('totalDeLaLlegada es el total de la cuenta que abre la llegada', () => {
    const esmalte = (productId: string) => ({ create: { productId, name: 'Esmalte', quantity: 2, price: new Prisma.Decimal(15.25) } })

    it.each<[string, () => Partial<Prisma.ReservationUncheckedCreateInput>, number, string]>([
      ['un servicio', () => ({}), 0, '350.00'],
      ['varios servicios', () => ({ productIds: [corteId, tinteId] }), 0, '1550.50'],
      ['3 personas con extras', () => ({ partySize: 3, modifiers: esmalte(corteId) }), 0, '1141.50'],
      ['una parte pagada con paquete', () => ({ partySize: 3 }), 1, '700.00'],
      ['todo pagado con paquete', () => ({}), 1, '0.00'],
    ])('%s', async (_caso, extra, creditos, esperado) => {
      const r = await cita(extra())
      if (creditos) await pagarConPaquete(r.id, creditos)

      const calculado = await total(r.id)
      const { orderId } = await llegada(r.id)
      const cuenta = await prisma.order.findUniqueOrThrow({ where: { id: orderId! } })

      expect(calculado?.toFixed(2)).toBe(esperado)
      expect(cuenta.total.toFixed(2)).toBe(esperado)
    })

    it('sin servicio: la llegada no abre cuenta y no hay total', async () => {
      const r = await cita({ productId: null })

      expect(await total(r.id)).toBeNull()
      expect((await llegada(r.id)).orderId).toBeNull()
    })

    it('la reserva de un pase no abre cuenta aunque tenga servicio', async () => {
      const r = await cita()
      const conexion = await prisma.aggregatorConnection.create({
        data: {
          venueId: venueId!,
          provider: 'TOTALPASS',
          externalPlaceId: `place-d1p-${RUN}`,
          webhookToken: `tok-d1p-${RUN}`,
          status: 'ACTIVE',
        },
      })
      await prisma.aggregatorBooking.create({
        data: {
          venueId: venueId!,
          connectionId: conexion.id,
          provider: 'TOTALPASS',
          reservationId: r.id,
          externalBookingId: `bk-d1p-${RUN}`,
          externalUserId: 'socia-1',
          decision: 'ACCEPTED',
        },
      })

      expect(await total(r.id)).toBeNull()
      expect((await llegada(r.id)).orderId).toBeNull()
    })
  })

  describe('pedir', () => {
    it('por la ruta: queda pendiente con su fecha, la cita sigue igual y contesta la ficha con la liga de la clienta', async () => {
      const antes = await cita()

      const r = await llamar('post', `${antes.id}/deposit-request`, { cuerpo: { amount: 300 } }).expect(200)

      const fila = await leer(antes.id)
      expect(fila).toMatchObject({
        status: 'CONFIRMED',
        depositStatus: 'PENDING',
        depositRequestedAt: expect.any(Date),
        depositExpiresAt: null,
        checkoutSessionId: null,
        startsAt: antes.startsAt,
      })
      expect(fila.depositAmount?.toFixed(2)).toBe('300.00')
      expect(r.body.whatsapp).toBe('NOT_SENT')
      expect(r.body.payUrl).toMatch(new RegExp(`/${slug}\\?manage=${antes.cancelSecret}$`))
      expect(r.body.reservation).toMatchObject({
        id: antes.id,
        depositPayUrl: r.body.payUrl,
        depositRequestable: { ok: false, motivo: 'Ya se pidió un anticipo de $300 para esta cita.', max: null },
      })
      expect(rastros(antes.id)).toEqual([
        expect.objectContaining({ staffId, venueId, data: { confirmationCode: antes.confirmationCode, amount: '300.00' } }),
      ])
    })

    it('la misma Idempotency-Key dos veces: una escritura y la misma respuesta', async () => {
      const { id } = await cita()
      const cuerpo = { amount: 120.5 }

      const una = await llamar('post', `${id}/deposit-request`, { cuerpo, llave: `k-${id}` }).expect(200)
      const pedidoEn = (await leer(id)).depositRequestedAt
      const otra = await llamar('post', `${id}/deposit-request`, { cuerpo, llave: `k-${id}` }).expect(200)

      expect(otra.body).toEqual(una.body)
      expect((await leer(id)).depositRequestedAt).toEqual(pedidoEn)
      expect(rastros(id)).toHaveLength(1)
      // Otro toque (otra llave) ya no pide otro.
      const tercera = await llamar('post', `${id}/deposit-request`, { cuerpo, llave: `k2-${id}` }).expect(409)
      expect(tercera.body.code).toBe('DEPOSIT_ALREADY_REQUESTED')
    })

    it.each([
      [{}, 'Falta el importe'],
      [{ amount: '300' }, 'El importe debe ser un número'],
      [{ amount: 0 }, 'El importe debe ser mayor a $0'],
      [{ amount: 10.005 }, 'El importe debe ser un monto en pesos con hasta 2 decimales'],
      [{ amount: 100, sendWhatsApp: 'sí' }, 'Indica si quieres mandarlo por WhatsApp'],
    ])('un cuerpo mal hecho %j se dice en español y no escribe', async (cuerpo, texto) => {
      const { id } = await cita()
      const r = await llamar('post', `${id}/deposit-request`, { cuerpo }).expect(400)
      expect(r.body.message).toContain(texto)
      expect((await leer(id)).depositStatus).toBeNull()
    })

    it('si la relectura falla después de guardar, contesta con lo guardado', async () => {
      const { id, cancelSecret } = await cita()
      const relectura = jest.spyOn(reservas, 'getReservationById').mockRejectedValueOnce(new Error('la base no contestó'))

      const r = await llamar('post', `${id}/deposit-request`, { cuerpo: { amount: 300 } }).expect(200)

      expect(relectura).toHaveBeenCalledTimes(1)
      relectura.mockRestore()
      const liga = expect.stringMatching(new RegExp(`/${slug}\\?manage=${cancelSecret}$`))
      expect(r.body).toMatchObject({
        reservation: { id, depositStatus: 'PENDING', depositAmount: '300', depositPayUrl: liga },
        payUrl: liga,
        whatsapp: 'NOT_SENT',
      })
      expect(rastros(id)).toHaveLength(1)
    })

    it('una cita que ya tiene su cuenta abierta: se cobra ahí', async () => {
      const { id } = await cita()
      const cuenta = await prisma.order.create({
        data: { venueId: venueId!, reservationId: id, orderNumber: `D1P-${alAzar()}`, subtotal: 350, taxAmount: 0, total: 350 },
      })
      await expect(pedir(id)).rejects.toMatchObject({ code: 'RESERVATION_ORDER_EXISTS', statusCode: 409 })
      expect((await leer(id)).depositStatus).toBeNull()

      // Cancelada, ya no estorba.
      await prisma.order.update({ where: { id: cuenta.id }, data: { status: 'CANCELLED' } })
      await pedir(id)
      expect((await leer(id)).depositStatus).toBe('PENDING')
    })

    it.each([
      ['pedir', 'post', 'deposit-request'],
      ['mandar la liga', 'post', 'deposit-request/send'],
      ['quitar', 'delete', 'deposit-request'],
    ] as const)('sin permiso de editar reservas, %s: 403 y no escribe', async (_caso, metodo, ruta) => {
      const { id } = await cita()
      const quien = { quien: miradorId, role: 'VIEWER' }
      await llamar(metodo, `${id}/${ruta}`, { cuerpo: { amount: 100 }, llave: `k-${id}`, ...quien }).expect(403)
      expect((await leer(id)).depositStatus).toBeNull()
    })

    it('una cita de otro negocio no se encuentra', async () => {
      const { id } = await cita()
      await expect(
        pedirAnticipo({ venueId: 'otro', reservationId: id, amount: new Prisma.Decimal(100), staffId: staffId! }),
      ).rejects.toMatchObject({ statusCode: 404 })
      expect((await leer(id)).depositStatus).toBeNull()
    })

    it('el tope es el de la cuenta de la llegada: lo pagado con paquete no se puede pedir', async () => {
      const { id } = await cita({ partySize: 3 })
      await pagarConPaquete(id, 1)
      await expect(pedir(id, 700.01)).rejects.toMatchObject({ code: 'DEPOSIT_ABOVE_TOTAL' })
      await pedir(id, 700)
      expect((await leer(id)).depositAmount?.toFixed(2)).toBe('700.00')
    })

    it('dos a la vez: una gana y la otra dice que ya se pidió', async () => {
      const { id } = await cita()

      const r = await formadas(
        id,
        () => pedir(id, 100),
        () => pedir(id, 200),
      )

      expect(r[0].status).toBe('fulfilled')
      expect(r[1]).toMatchObject({ status: 'rejected', reason: { code: 'DEPOSIT_ALREADY_REQUESTED' } })
      expect((await leer(id)).depositAmount?.toFixed(2)).toBe('100.00')
      expect(rastros(id)).toHaveLength(1)
    })

    it('a la vez que cancelar, pedir primero: la cita cancelada no se queda con un anticipo pendiente', async () => {
      const { id } = await cita()
      const r = await formadas(
        id,
        () => pedir(id),
        () => cancelar(id),
      )
      expect(r.map(x => x.status)).toEqual(['fulfilled', 'fulfilled'])
      expect(await leer(id)).toMatchObject({ status: 'CANCELLED', depositStatus: 'EXPIRED' })
    })

    it('a la vez que cancelar, cancelar primero: ya no se pide', async () => {
      const { id } = await cita()
      const r = await formadas(
        id,
        () => cancelar(id),
        () => pedir(id),
      )
      expect(r[0].status).toBe('fulfilled')
      expect(r[1]).toMatchObject({
        status: 'rejected',
        reason: { code: 'RESERVATION_INVALID_TRANSITION', details: { status: 'CANCELLED' } },
      })
      expect(await leer(id)).toMatchObject({ status: 'CANCELLED', depositStatus: null, depositAmount: null, depositRequestedAt: null })
    })

    it('a la vez que «Llegó», pedir primero: quedan las dos cosas y la cuenta nace completa', async () => {
      const { id } = await cita()
      const r = await formadas(
        id,
        () => pedir(id),
        () => llegada(id),
      )
      expect(r.map(x => x.status)).toEqual(['fulfilled', 'fulfilled'])
      expect(await leer(id)).toMatchObject({ status: 'CHECKED_IN', depositStatus: 'PENDING' })
      const cuentas = await prisma.order.findMany({ where: { reservationId: id } })
      expect(cuentas.map(c => c.remainingBalance.toFixed(2))).toEqual(['350.00'])
    })

    it('a la vez que «Llegó», la llegada primero: ya no se pide', async () => {
      const { id } = await cita()
      const r = await formadas(
        id,
        () => llegada(id),
        () => pedir(id),
      )
      expect(r[0].status).toBe('fulfilled')
      expect(r[1]).toMatchObject({ status: 'rejected', reason: { code: 'RESERVATION_INVALID_TRANSITION' } })
      expect(await leer(id)).toMatchObject({ status: 'CHECKED_IN', depositStatus: null, depositAmount: null })
    })
  })

  describe('la ficha', () => {
    it('una cita a la que se le puede pedir: hasta cuánto, sin liga', async () => {
      const { id } = await cita({ productIds: [corteId, tinteId] })
      const { body } = await llamar('get', id).expect(200)
      expect(body).toMatchObject({
        depositRequestedAt: null,
        depositLinkSentAt: null,
        depositPayUrl: null,
        depositRequestable: { ok: true, motivo: null, max: '1550.5' },
      })
    })

    it('un depósito que se paga al reservar en línea no trae liga del personal', async () => {
      const { id } = await cita({ depositAmount: new Prisma.Decimal(200), depositStatus: 'PENDING', channel: 'WEB', status: 'PENDING' })
      const { body } = await llamar('get', id).expect(200)
      expect(body.depositPayUrl).toBeNull()
      expect(body.depositRequestable.ok).toBe(false)
    })

    it('el listado no la trae: sería una consulta por renglón', async () => {
      const { id } = await cita()
      const { data } = await reservas.getReservations(venueId!, {}, 1, 100)
      const renglon = data.find((r: { id: string }) => r.id === id)
      expect(renglon).toBeDefined()
      expect(renglon).not.toHaveProperty('depositRequestable')
      expect(renglon).not.toHaveProperty('depositPayUrl')
    })
  })

  describe('la página de la cita', () => {
    const pedida = (extra: Partial<Prisma.ReservationUncheckedCreateInput> = {}) =>
      cita({ depositAmount: new Prisma.Decimal(300), depositStatus: 'PENDING', depositRequestedAt: new Date(), ...extra })
    const cobroAceptado = { v: 1, total: '350.00', hoy: '0.00', enLaCita: '350.00', precioVariable: false }

    it('pedido y pendiente: se puede pagar, y dice que lo pidió el personal', async () => {
      const { cancelSecret } = await pedida({ cobroAceptado })
      expect(await laPagina(cancelSecret)).toMatchObject({
        depositRequestedByStaff: true,
        depositPayable: { ok: true, motivo: null },
        aPagarEnLaCita: 350,
      })
    })

    it('ya pagado: no se vuelve a ofrecer, y lo que falta ya lo trae descontado', async () => {
      const { cancelSecret } = await pedida({ cobroAceptado, depositStatus: 'PAID' })
      expect(await laPagina(cancelSecret)).toMatchObject({
        depositRequestedByStaff: true,
        depositPayable: { ok: false, motivo: 'ALREADY_PAID' },
        aPagarEnLaCita: 50,
      })
    })

    it('el depósito que se paga al reservar en línea: lo de siempre, sin ofrecer el pago aquí', async () => {
      const { cancelSecret } = await pedida({ cobroAceptado, depositRequestedAt: null, status: 'PENDING', channel: 'WEB' })
      const pagina = await laPagina(cancelSecret)
      expect(pagina).toMatchObject({
        depositRequestedByStaff: false,
        depositPayable: { ok: false, motivo: 'NOT_REQUESTED' },
        depositStatus: 'PENDING',
        aPagarEnLaCita: 350,
      })
      expect(pagina.reschedule).toMatchObject({ allowed: true })
      expect(pagina.reschedule).not.toHaveProperty('reason')
    })

    describe('«Cambiar horario» en una clase', () => {
      const enUnaClase = async (extra: Partial<Prisma.ReservationUncheckedCreateInput>) => {
        const clase = await prisma.classSession.create({
          data: {
            venueId: venueId!,
            productId: corteId,
            startsAt: new Date(Date.now() + 48 * HORA),
            endsAt: new Date(Date.now() + 49 * HORA),
            duration: 60,
            capacity: 10,
          },
        })
        return (await laPagina((await pedida({ classSessionId: clase.id, ...extra })).cancelSecret)).reschedule
      }

      it('con el anticipo pendiente no se ofrece, y dice por qué', async () => {
        expect(await enUnaClase({})).toMatchObject({ allowed: false, reason: 'DEPOSIT_PENDING', kind: 'class' })
      })

      it.each([
        ['ya pagado', { depositStatus: 'PAID' as const }],
        ['pendiente de una reserva en línea', { depositRequestedAt: null }],
      ])('%s: como siempre', async (_caso, extra) => {
        const reschedule = await enUnaClase(extra)
        expect(reschedule.allowed).toBe(true)
        expect(reschedule).not.toHaveProperty('reason')
      })

      it('una cita (no clase) con el anticipo pendiente sí se cambia', async () => {
        expect((await laPagina((await pedida()).cancelSecret)).reschedule.allowed).toBe(true)
      })
    })
  })

  describe('cancelar cierra el anticipo que nadie pagó', () => {
    const sinPagar = { depositAmount: new Prisma.Decimal(200), depositStatus: 'PENDING' as const }
    const conLiga = () => ({ ecommerceMerchantId: merchantId, checkoutSessionId: `cs_d1p_${RUN}_${alAzar()}` })

    it.each<[string, () => Partial<Prisma.ReservationUncheckedCreateInput>, string]>([
      ['pedido por el personal y sin liga: vencido', () => ({ depositRequestedAt: new Date() }), 'EXPIRED'],
      ['pedido por el personal y con liga viva: lo vence su camino', () => ({ depositRequestedAt: new Date(), ...conLiga() }), 'PENDING'],
      ['de una reserva en línea: igual que siempre', () => ({ channel: 'WEB' as const }), 'PENDING'],
    ])('una cita con el anticipo %s', async (_caso, extra, esperado) => {
      const { id, cancelSecret } = await cita({ ...sinPagar, ...extra() })

      const respuesta = await cancelar(id)

      expect(respuesta.depositStatus).toBe(esperado)
      expect(await leer(id)).toMatchObject({ status: 'CANCELLED', depositStatus: esperado })
      if (esperado === 'EXPIRED') expect((await laPagina(cancelSecret)).depositStatus).toBeNull()
    })

    it('una clase entera: sólo vence el pedido por el personal que no tiene liga', async () => {
      const clase = await prisma.classSession.create({
        data: {
          venueId: venueId!,
          productId: corteId,
          startsAt: new Date(Date.now() + 48 * HORA),
          endsAt: new Date(Date.now() + 49 * HORA),
          duration: 60,
          capacity: 10,
        },
      })
      const enLaClase = (extra: Partial<Prisma.ReservationUncheckedCreateInput>) =>
        cita({ ...sinPagar, classSessionId: clase.id, ...extra })
      const pedida = await enLaClase({ depositRequestedAt: new Date() })
      const conSuLiga = await enLaClase({ depositRequestedAt: new Date(), ...conLiga() })
      const enLinea = await enLaClase({ channel: 'WEB' })
      const pagada = await enLaClase({ depositRequestedAt: new Date(), depositStatus: 'FORFEITED' })

      await cancelClassSession(venueId!, clase.id, staffId!)

      expect(await leer(pedida.id)).toMatchObject({ status: 'CANCELLED', depositStatus: 'EXPIRED' })
      expect((await laPagina(pedida.cancelSecret)).depositStatus).toBeNull()
      expect((await leer(conSuLiga.id)).depositStatus).toBe('PENDING')
      expect((await leer(enLinea.id)).depositStatus).toBe('PENDING')
      expect((await leer(pagada.id)).depositStatus).toBe('FORFEITED')
    })
  })
})
