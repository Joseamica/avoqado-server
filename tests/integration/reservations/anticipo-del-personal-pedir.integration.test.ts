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
import { formadasEnLaCita } from '../../__helpers__/candadosDePostgres'
import { conectarPorElCatalogo } from '../../__helpers__/mcp-por-el-catalogo'
import type { Server } from 'http'
import { Prisma } from '@prisma/client'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import app from '@/app'
import type { McpScope } from '@/mcp/scope'
import { registerReservationTools } from '@/mcp/tools/reservations'
import prisma from '@/utils/prismaClient'
import { logAction } from '@/services/dashboard/activity-log.service'
import { addAttendee, cancelClassSession } from '@/services/dashboard/classSession.dashboard.service'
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
  let valoracionId: string
  let merchantId: string
  let miradorId: string
  let server: Server
  let mcp: Awaited<ReturnType<typeof conectarPorElCatalogo>> | undefined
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
    metodo: 'post' | 'get' | 'put' | 'delete',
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

  const formadas = <A, B>(id: string, primera: () => Promise<A>, segunda: () => Promise<B>) =>
    formadasEnLaCita(prisma, id, primera, segunda)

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
          seatCapExempt: true, // el MCP también revisa el plan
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
    valoracionId = await servicio('Valoración', 0)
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
    const scope = {
      staffId,
      activeOrg: orgId,
      allowedVenueIds: [venueId],
      scopes: ['mcp:read', 'mcp:write'],
      perVenueAccess: new Map([[venueId, { role: 'OWNER', corePermissions: ['*:*'] }]]),
    } as unknown as McpScope
    mcp = await conectarPorElCatalogo(s => registerReservationTools(s, scope), scope)
    server = app.listen(0, '127.0.0.1')
    await new Promise<void>(listo => server.once('listening', () => listo()))
  })

  afterAll(async () => {
    await mcp?.close()
    if (server) await new Promise<void>(listo => server.close(() => listo()))
    const step = (fn: () => Promise<unknown>) => fn().catch(e => console.warn('no se pudo limpiar', e))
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

    it('un servicio gratis: su llegada no abre cuenta, así que no se le puede pedir (hz:99e19f75:D2)', async () => {
      const r = await cita({ productId: valoracionId })

      expect((await total(r.id))?.toFixed(2)).toBe('0.00')
      await expect(pedir(r.id)).rejects.toMatchObject({
        code: 'DEPOSIT_NOT_DEDUCTIBLE',
        message: 'Agrega un servicio con precio a la cita para poder descontarle el anticipo.',
      })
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
      ['devolver', 'post', 'deposit-request/refund'],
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

    it('inscrita a mano: con su paquete ya no debe nada y no se le pide; sin usarlo, sí (hz:99e19f75:D3)', async () => {
      const startsAt = new Date(Date.now() + 48 * HORA)
      const clase = await prisma.classSession.create({
        data: { venueId: venueId!, productId: corteId, startsAt, endsAt: new Date(+startsAt + HORA), duration: 60, capacity: 5 },
      })
      await prisma.creditPackPurchase.create({
        data: {
          venueId: venueId!,
          customerId,
          creditPackId: packId,
          amountPaid: 1000,
          itemBalances: { create: { productId: corteId, originalQuantity: 5, remainingQuantity: 5 } },
        },
      })
      const inscribir = async (usePackage: boolean) =>
        (
          await addAttendee(
            venueId!,
            clase.id,
            { customerId, partySize: 1, checkInImmediately: false, usePackage, addAnother: true },
            staffId!,
          )
        ).reservation

      const conPaquete = await inscribir(true)
      await expect(pedir(conPaquete.id)).rejects.toMatchObject({
        code: 'DEPOSIT_NOT_DEDUCTIBLE',
        message: 'Esta cita ya está pagada con su paquete.',
      })
      const sinPaquete = await inscribir(false)
      await pedir(sinPaquete.id)
      expect((await leer(sinPaquete.id)).depositStatus).toBe('PENDING')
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

  describe('cambiar la cita con un anticipo que pidió el personal', () => {
    type Extra = Partial<Prisma.ReservationUncheckedCreateInput>
    const PENDIENTE = (): Extra => ({
      depositStatus: 'PENDING',
      channel: 'WEB',
      checkoutSessionId: `cs_d1p_${RUN}_${alAzar()}`,
      ecommerceMerchantId: merchantId,
    })
    const PAGADO = (): Extra => ({ depositStatus: 'PAID', depositPaidAt: new Date(), depositProcessorRef: `pi_${alAzar()}` })
    const conAnticipo = (importe: number, extra: Extra) =>
      cita({ depositAmount: new Prisma.Decimal(importe), depositRequestedAt: new Date(), ...extra })
    const editar = (id: string, cuerpo: object) => llamar('put', id, { cuerpo })
    let turno = 0
    const servicios = { corte: () => corteId, tinte: () => tinteId, nada: () => null }
    /** Corte $350, tinte $1,200.50: con cuántas personas queda y qué servicio. */
    type Cambio = { partySize?: number; productId?: keyof typeof servicios }
    const cuerpoDe = ({ productId, ...resto }: Cambio) => ({ ...resto, ...(productId && { productId: servicios[productId]() }) })

    describe.each([
      ['pendiente, con su liga abierta', PENDIENTE, 'Quita el anticipo y vuelve a pedirlo.'],
      ['ya pagado', PAGADO, 'Devuelve el anticipo y después cambia la cita.'],
    ])('%s', (_estado, anticipo, salida) => {
      const extras = (): Extra => ({
        partySize: 2,
        modifiers: { create: { productId: corteId, name: 'Esmalte', quantity: 2, price: new Prisma.Decimal(15.25) } },
      })

      it.each<[string, number, () => Extra, Cambio, string]>([
        ['a un servicio más caro', 350, () => ({}), { productId: 'tinte' }, '1200.50'],
        ['a uno más barato que cobra justo el anticipo', 350, () => ({ productId: tinteId }), { productId: 'corte' }, '350.00'],
        ['a menos personas que cobran justo el anticipo', 700, () => ({ partySize: 3 }), { partySize: 2 }, '700.00'],
        ['a menos personas: sus extras también cuentan', 380.5, extras, { partySize: 1 }, '380.50'],
        ['a más personas', 350, () => ({}), { partySize: 2 }, '700.00'],
      ])('%s: se cambia y el anticipo sigue igual', async (_caso, importe, extra, cambio, queda) => {
        const antes = await conAnticipo(importe, { ...anticipo(), ...extra() })

        await editar(antes.id, cuerpoDe(cambio)).expect(200)

        expect((await total(antes.id))?.toFixed(2)).toBe(queda)
        const { depositAmount, depositStatus, depositRequestedAt, checkoutSessionId } = antes
        expect(await leer(antes.id)).toMatchObject({ depositAmount, depositStatus, depositRequestedAt, checkoutSessionId })
      })

      it.each<[string, number, () => Extra, Cambio, string]>([
        [
          'un centavo abajo por el servicio',
          350.01,
          () => ({ productId: tinteId }),
          { productId: 'corte' },
          '$350.01 y la cita quedaría en $350',
        ],
        ['un centavo abajo por las personas', 700.01, () => ({ partySize: 3 }), { partySize: 2 }, '$700.01 y la cita quedaría en $700'],
        ['un centavo abajo con sus extras', 380.51, extras, { partySize: 1 }, '$380.51 y la cita quedaría en $380.50'],
        ['sin servicio', 300, () => ({}), { productId: 'nada' }, '$300 y la cita quedaría en $0'],
      ])('%s: 409, dice qué hacer y no se cambia nada', async (_caso, importe, extra, cambio, texto) => {
        const antes = await conAnticipo(importe, { ...anticipo(), ...extra() })

        const { body } = await editar(antes.id, { ...cuerpoDe(cambio), internalNotes: 'otra nota' }).expect(409)

        expect(body).toMatchObject({ code: 'DEPOSIT_ABOVE_NEW_TOTAL', message: `El anticipo es de ${texto}. ${salida}` })
        expect(await leer(antes.id)).toEqual(antes)
      })

      it('por el MCP, igual: menos personas que no alcanzan se rechaza, y si alcanzan se cambia', async () => {
        const { id, confirmationCode } = await conAnticipo(700, { ...anticipo(), partySize: 3 })
        const cambiar = (partySize: number) => mcp!.call('update_reservation', { venueId, confirmationCode, partySize })

        expect(await cambiar(1)).toMatchObject({ ok: false, error: `El anticipo es de $700 y la cita quedaría en $350. ${salida}` })
        expect((await leer(id)).partySize).toBe(3)

        expect(await cambiar(2)).toMatchObject({ ok: true })
        expect((await leer(id)).partySize).toBe(2)
      })

      it('la hora, las notas o quién atiende se cambian siempre, aunque el servicio haya bajado de precio y ya no alcance', async () => {
        const antes = await conAnticipo(900, { ...anticipo(), partySize: 2 })
        const mas = ++turno * 2 * HORA // quien atiende no puede tener dos a la vez
        const [startsAt, endsAt] = [antes.startsAt, antes.endsAt].map(d => new Date(d.getTime() + mas))
        // La ficha del panel manda también lo que no cambió.
        const igual = { partySize: 2, productId: corteId }

        await editar(antes.id, { ...igual, startsAt, endsAt, duration: 60 }).expect(200)
        await editar(antes.id, { ...igual, internalNotes: 'llega tarde', assignedStaffId: staffId }).expect(200)

        expect(await leer(antes.id)).toMatchObject({ startsAt, internalNotes: 'llega tarde', assignedStaffId: staffId, partySize: 2 })
      })
    })

    it('ya con su devolución: no hay nada que descontar y se cambia', async () => {
      const { id } = await conAnticipo(700, { ...PAGADO(), partySize: 2, refundStatus: 'PENDING', refundRequestedAt: new Date() })
      await editar(id, { partySize: 1 }).expect(200)
      expect((await leer(id)).partySize).toBe(1)
    })

    it('a la vez que otra persona pide el anticipo, pedir primero: la cita no se cambia', async () => {
      const { id } = await cita({ partySize: 3 })
      const r = await formadas(
        id,
        () => pedir(id, 1050),
        () => editar(id, { partySize: 1 }).then(x => x),
      )
      expect(r[0].status).toBe('fulfilled')
      expect(r[1]).toMatchObject({ value: { status: 409, body: { code: 'DEPOSIT_ABOVE_NEW_TOTAL' } } })
      const fila = await leer(id)
      expect([fila.partySize, fila.depositAmount?.toFixed(2)]).toEqual([3, '1050.00'])
    })

    it('a la vez que otra persona pide el anticipo, cambiar primero: ya no se pide más de lo que cobra', async () => {
      const { id } = await cita({ partySize: 3 })
      const r = await formadas(
        id,
        () => editar(id, { partySize: 1 }).then(x => x),
        () => pedir(id, 1050),
      )
      expect(r[0]).toMatchObject({ value: { status: 200 } })
      expect(r[1]).toMatchObject({ status: 'rejected', reason: { code: 'DEPOSIT_ABOVE_TOTAL' } })
      expect(await leer(id)).toMatchObject({ partySize: 1, depositAmount: null, depositStatus: null })
    })

    describe('el depósito que se paga al reservar en línea: igual que hoy', () => {
      const enLinea = (extra: Extra) => conAnticipo(700, { partySize: 2, ...extra, depositRequestedAt: null })

      it('pendiente: no se cambian las personas ni el servicio, aunque alcance', async () => {
        const antes = await enLinea(PENDIENTE())
        for (const cambio of [{ partySize: 1 }, { partySize: 3 }, { productId: tinteId }]) {
          const { body } = await editar(antes.id, cambio).expect(400)
          expect(body.code).toBe('DEPOSIT_PENDING_EDIT_LOCKED')
        }
        expect(await leer(antes.id)).toEqual(antes)
      })

      it('pagado: se cambia, aunque la cita quede en menos', async () => {
        const { id } = await enLinea(PAGADO())
        await editar(id, { partySize: 1 }).expect(200)
        expect(await leer(id)).toMatchObject({ partySize: 1, depositStatus: 'PAID' })
      })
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
        depositRequestable: { ok: true, motivo: null, code: null, min: '10', max: '1550.5' },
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

    describe('si se cancela, ¿el negocio se queda con el anticipo?', () => {
      const politica = (data: { forfeitDeposit: boolean; minHoursBeforeCancel: number | null }) =>
        prisma.reservationSettings.update({ where: { venueId }, data })
      afterEach(() => politica({ forfeitDeposit: false, minHoursBeforeCancel: 2 }))

      it.each<[string, boolean, number | null, Partial<Prisma.ReservationUncheckedCreateInput>, number | null]>([
        ['sí, desde 24 h antes', true, 24, {}, 24],
        ['sí, pero sin plazo: sólo si ya empezó', true, null, {}, 0],
        ['no: se devuelve', false, 24, {}, null],
        ['el estudio movió la clase: cancelar no le cuesta, pero no asistir sí', true, 24, { classTimeChangedAt: new Date() }, 0],
        ['el estudio movió la clase y el negocio no se queda con nada', false, 24, { classTimeChangedAt: new Date() }, null],
      ])('%s', async (_caso, forfeitDeposit, minHoursBeforeCancel, extra, esperado) => {
        await politica({ forfeitDeposit, minHoursBeforeCancel })
        expect((await laPagina((await pedida(extra)).cancelSecret)).depositForfeitHours).toBe(esperado)
      })

      // hz:0e9fdf20:D4: también lo que se paga al reservar en línea.
      it('viaja con cualquier depósito; sin depósito, no', async () => {
        await politica({ forfeitDeposit: true, minHoursBeforeCancel: 24 })
        expect(await laPagina((await pedida({ depositRequestedAt: null })).cancelSecret)).toMatchObject({ depositForfeitHours: 24 })
        const sin = await pedida({ depositRequestedAt: null, depositAmount: null, depositStatus: null })
        expect(await laPagina(sin.cancelSecret)).not.toHaveProperty('depositForfeitHours')
      })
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

      it.each([
        ['pendiente', {}, 'DEPOSIT_PENDING'],
        // hz:0f02ba7c:D9: también lo que se paga al reservar en línea: cambiarla ya se negaba.
        ['pendiente de una reserva en línea', { depositRequestedAt: null }, 'DEPOSIT_PENDING'],
        ['en disputa', { depositStatus: 'DISPUTED' as const }, 'DEPOSIT_DISPUTED'],
      ])('con el anticipo %s no se ofrece, y dice por qué', async (_caso, extra, reason) => {
        expect(await enUnaClase(extra)).toMatchObject({ allowed: false, reason, kind: 'class' })
      })

      it.each([
        ['devuelto', { depositStatus: 'REFUNDED', refundStatus: 'SUCCEEDED' }],
        ['en devolución', { depositStatus: 'PAID', refundStatus: 'PENDING' }],
        ['con la devolución rechazada', { depositStatus: 'PAID', refundStatus: 'FAILED' }],
        // hz:0e9fdf20:D4: ni con el depósito de una reserva en línea: cambiarla ya se negaba, y ahora su página lo dice antes.
        ['devuelto, de una reserva en línea,', { depositRequestedAt: null, depositStatus: 'REFUNDED', refundStatus: 'SUCCEEDED' }],
      ] as const)('con el anticipo %s tampoco se ofrece', async (_caso, extra) => {
        expect(await enUnaClase(extra)).toMatchObject({ allowed: false, reason: 'DEPOSIT_REFUNDED', kind: 'class' })
      })

      it('ya pagado: como siempre', async () => {
        const reschedule = await enUnaClase({ depositStatus: 'PAID' })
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
