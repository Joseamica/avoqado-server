/**
 * Integration (REAL DB) — hz:0e9fdf20:D1 · R3: por cualquier puerta que llegue la CLIENTA que ya pagó el anticipo que le pidió el personal,
 * su cuenta se abre con él descontado, y su liga deja de poder pagarse. Quien no trae ese anticipo llega igual que antes.
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test'

const provider = {
  getPaymentStatus: jest.fn(),
  expireAuthorizationCheckout: jest.fn(),
  refund: jest.fn(async () => ({ refundId: 're_d1l', status: 'SUCCEEDED' })),
  listRefunds: jest.fn(async () => [] as unknown[]),
}
/** La llegada se guarda pero su cuenta no se pudo abrir. */
let noAbreLaCuenta = false
jest.mock('@/services/payments/provider-registry', () => ({ __esModule: true, getProvider: () => provider }))
jest.mock('@/services/reservation/avisoDeCitaConfirmada', () => ({ avisarCitaConfirmada: jest.fn() }))
jest.mock('@/services/reservation/reservationPrepaymentTender', () => {
  const real = jest.requireActual('@/services/reservation/reservationPrepaymentTender')
  const ensureReservationPrepaymentTender = async (...a: unknown[]) => {
    if (noAbreLaCuenta) throw new Error('la base no contestó')
    return real.ensureReservationPrepaymentTender(...a)
  }
  return { ...real, ensureReservationPrepaymentTender }
})
jest.mock('@/services/reservation/noShowNotices.service', () => ({
  ...jest.requireActual('@/services/reservation/noShowNotices.service'),
  afterNoShowCorrection: jest.fn(async () => undefined),
  notifyNoShowNeedsReview: jest.fn(async () => undefined),
}))
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
}))
jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/communication/rabbitmq/gcal-push-consumer', () => ({
  __esModule: true,
  publishPushNotification: jest.fn(async () => undefined),
}))

import '../../__helpers__/integration-setup'
import { randomUUID } from 'crypto'
import type { Server } from 'http'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Prisma, type Reservation } from '@prisma/client'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import app from '@/app'
import logger from '@/config/logger'
import type { McpScope } from '@/mcp/scope'
import { registerReservationTools } from '@/mcp/tools/reservations'
import { venueEndOfDay } from '@/utils/datetime'
import prisma from '@/utils/prismaClient'
import { sqlLateralDeLaCuenta } from '@/services/dashboard/salesSummaryPoblacion'
import { getReservationSettings } from '@/services/dashboard/reservationSettings.service'
import { createOrderWithItems } from '@/services/mobile/order.mobile.service'
import { undoCheckInConSello } from '@/services/reservation/checkIn.service'
import {
  checkInByIdentifier,
  consumeKioskCheckInChallenge,
  createKioskCheckInChallenge,
  kioskCheckInReservation,
} from '@/services/reservation/kioskCheckIn.service'
import { codigoDeLaReserva, confirmKioskCode, huellaDeDestinos } from '@/services/reservation/kioskCheckInCode.service'
import { consumeKioskQr, issueKioskQrKey, kioskQrSecret, signKioskQr } from '@/services/reservation/kioskQr.service'
import { PRESUPUESTO_DEL_SELLO } from '@/services/wallet/stampLedger.service'
import { withDeadlockRetry } from '@/utils/serializableRetry'

jest.setTimeout(60_000)

const RUN = Date.now()
const MIN = 60_000
const pesos = (n: number) => new Prisma.Decimal(n)
const alAzar = () => Math.random().toString(36).slice(2, 9)

/** Stripe: cada liga con su estado. Una pagada no se deja vencer, como en el de verdad. */
const ligas = new Map<string, 'PENDING' | 'PAID' | 'EXPIRED'>()
let seq = 0
const nuncaContesta = () => new Promise<never>(() => undefined)

describe('D1 · la llegada con el anticipo que pidió el personal (integration, real DB)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let staffId: string | undefined
  let productId: string
  let classSessionId: string
  let merchantId: string
  let server: Server
  let mcp: Client
  let qr: { keyId: string }

  type Extra = Partial<Prisma.ReservationUncheckedCreateInput>
  type Cita = Reservation & { telefono: string }
  const cita = async (extra: Extra = {}): Promise<Cita> => {
    const telefono = `+52551234${String(++seq).padStart(4, '0')}`
    const { id: customerId } = await prisma.customer.create({ data: { venueId: venueId!, firstName: 'Ana', phone: telefono } })
    // Hoy mismo, aunque la prueba corra casi a medianoche: la pregunta no se contesta antes del día de la cita.
    const startsAt = new Date(Math.min(Date.now() + 5 * MIN, venueEndOfDay('America/Mexico_City').getTime()))
    const endsAt = new Date(startsAt.getTime() + 60 * MIN)
    const r = await prisma.reservation.create({
      data: {
        venueId: venueId!,
        customerId,
        productId,
        classSessionId,
        confirmationCode: `ITEST-D1L-${RUN}-${alAzar().toUpperCase()}`,
        startsAt,
        endsAt,
        blockedEndsAt: endsAt,
        duration: 60,
        status: 'CONFIRMED',
        channel: 'DASHBOARD',
        guestName: 'Ana',
        statusLog: [{ status: 'CONFIRMED', at: new Date().toISOString(), by: null }],
        ...extra,
      },
    })
    return { ...r, telefono }
  }
  const conLiga = (estado: 'PENDING' | 'PAID' | 'EXPIRED') => {
    const checkoutSessionId = `cs_d1l_${RUN}_${++seq}`
    ligas.set(checkoutSessionId, estado)
    return { checkoutSessionId, ecommerceMerchantId: merchantId }
  }
  const pedido = (): Extra => ({ depositAmount: pesos(300), depositStatus: 'PENDING', depositRequestedAt: new Date() })
  const cobrado = (): Extra => ({ depositStatus: 'PAID', depositPaidAt: new Date(), depositProcessorRef: `pi_${alAzar()}` })
  const leer = (id: string) => prisma.reservation.findUniqueOrThrow({ where: { id } })

  /** Sus cuentas: cuánto valen, qué se pagó en línea y qué le falta cobrar a la caja. */
  const cuentas = async (reservationId: string) => {
    const filas = await prisma.order.findMany({
      where: { venueId, reservationId, status: { not: 'CANCELLED' } },
      include: { payments: { include: { tenderType: { select: { systemKind: true } } } } },
    })
    return Promise.all(
      filas.map(async o => {
        const [{ falta }] = await prisma.$queryRawUnsafe<Array<{ falta: Prisma.Decimal }>>(
          `SELECT cuenta.falta FROM "Order" o ${sqlLateralDeLaCuenta('o')} WHERE o.id = $1`,
          o.id,
        )
        const enLinea = o.payments.filter(p => p.tenderType?.systemKind === 'RESERVATION_PREPAYMENT').map(p => Number(p.amount))
        return { id: o.id, total: Number(o.total), enLinea, falta: Number(falta) }
      }),
    )
  }

  const sesion = () => {
    const token = jwt.sign({ sub: staffId, orgId, venueId, role: 'OWNER' }, process.env.ACCESS_TOKEN_SECRET as string, {
      expiresIn: '15m',
    })
    return { Authorization: `Bearer ${token}` }
  }
  const panel = (c: Cita, ruta: string, encabezados: Record<string, string> = {}, cuerpo: object = {}) =>
    request(server)
      .post(`/api/v1/dashboard/venues/${venueId}/reservations/${c.id}/${ruta}`)
      .set({ ...sesion(), ...encabezados })
      .send(cuerpo)
      .expect(200)
      .then(r => r.body)
  const porMcp = async (name: string, args: Record<string, unknown>) => {
    const r = await mcp.callTool({ name, arguments: { venueId, ...args } })
    return JSON.parse((r.content as Array<{ text: string }>)[0].text)
  }
  const sesionDe = (c: Cita) => ({
    tipo: 'SESION',
    contactos: [{ tipo: 'PHONE' as const, valor: c.telefono, metodo: 'WHATSAPP' as const, probadoEn: Date.now() }],
  })

  /** Lo que la puerta contesta al tocarla; tocarla otra vez es repetir lo mismo (doble toque, respuesta perdida). */
  type Toque = () => Promise<any>
  type Puerta = { abreSiempre?: true; noAsistio?: true; callaElError?: true; tocar: (c: Cita) => Toque | Promise<Toque> }
  const PUERTAS: Record<string, Puerta> = {
    '«Llegó» del panel': { abreSiempre: true, tocar: c => () => panel(c, 'check-in') },
    '«Llegó» del POS': {
      abreSiempre: true,
      tocar: c => {
        const llave = randomUUID()
        return () => panel(c, 'check-in', { 'X-Device-Platform': 'ANDROID', 'Idempotency-Key': llave })
      },
    },
    '«Llegó» del MCP': {
      abreSiempre: true,
      tocar: c => async () =>
        (await porMcp('set_reservation_status', { confirmationCode: c.confirmationCode, status: 'checked_in' })).reservation,
    },
    'la lista del kiosco': {
      abreSiempre: true,
      callaElError: true,
      tocar: c => () => kioskCheckInReservation({ venueId: venueId!, reservationId: c.id, now: new Date() }),
    },
    'el código del kiosco': {
      abreSiempre: true,
      callaElError: true,
      tocar: async c => {
        await prisma.kioskCheckInCode.create({
          data: {
            venueId: venueId!,
            reservationId: c.id,
            classSessionId,
            deliveries: 1,
            lastDeliveryAt: new Date(),
            contactFingerprint: huellaDeDestinos(c.telefono, null),
          },
        })
        const code = codigoDeLaReserva(c.id, classSessionId)
        const attemptId = randomUUID()
        return () => confirmKioskCode({ venueId: venueId!, reservationId: c.id, classSessionId, code, attemptId, now: new Date() })
      },
    },
    'el QR fijo': {
      tocar: c => {
        const ts = Math.floor(Date.now() / 1000)
        const sig = signKioskQr(kioskQrSecret(qr.keyId), venueId!, qr.keyId, ts)
        return () => consumeKioskQr({ venueId: venueId!, ...qr, ts, sig, customerId: c.customerId!, sesion: sesionDe(c), now: new Date() })
      },
    },
    'el QR de un solo uso': {
      tocar: async c => {
        const estacion = { terminalId: null, stationKey: alAzar(), kioskSessionId: alAzar() }
        const { id: challengeId, secret } = await createKioskCheckInChallenge({ venueId: venueId!, ...estacion, now: new Date() })
        const suya = { customerId: c.customerId!, sesion: sesionDe(c) }
        return () => consumeKioskCheckInChallenge({ venueId: venueId!, challengeId, secret, ...suya, now: new Date() })
      },
    },
    'su teléfono': {
      tocar: c => () =>
        checkInByIdentifier({
          venueId: venueId!,
          terminalId: null,
          stationKey: alAzar(),
          identifier: c.telefono,
          now: new Date(),
        }),
    },
    'su teléfono, guardado sin red': {
      noAsistio: true,
      tocar: c => {
        const guardado = { occurredAt: new Date(), opId: randomUUID() }
        const estacion = { terminalId: null, stationKey: alAzar() }
        return () => checkInByIdentifier({ venueId: venueId!, ...estacion, identifier: c.telefono, now: new Date(), ...guardado })
      },
    },
    '«Sí llegó» del panel': { noAsistio: true, tocar: c => () => panel(c, 'no-show/undo') },
    '«Sí llegó» del MCP': {
      noAsistio: true,
      // hz:39ee10e9:D9: el «sí» es de lo que se leyó justo antes; repetirlo lleva el mismo.
      tocar: ({ confirmationCode }) => {
        let visto: Promise<{ confirmationToken?: string }> | undefined
        return async () => {
          const { confirmationToken } = await (visto ??= porMcp('undo_no_show', { confirmationCode }))
          return porMcp('undo_no_show', { confirmationCode, confirmationToken })
        }
      },
    },
    'la lista del kiosco al corregir': {
      noAsistio: true,
      callaElError: true,
      tocar: async c => {
        const grace = (await getReservationSettings(venueId!)).scheduling.noShowGraceMin
        const closesAt = new Date(c.startsAt.getTime() + grace * MIN)
        const tapped = { closesAt, msBeforeClose: closesAt.getTime() - Date.now() + 1000 }
        return () => kioskCheckInReservation({ venueId: venueId!, reservationId: c.id, now: new Date(), tapped })
      },
    },
    'el QR fijo al corregir': { noAsistio: true, tocar: c => PUERTAS['el QR fijo'].tocar(c) },
  }
  const TODAS = Object.entries(PUERTAS)
  /** Con «No asistió», lo pagado quedó retenido. */
  const llegaPor = async ({ noAsistio, tocar }: Puerta, extra: Extra) => {
    const c = await cita({
      ...extra,
      ...(noAsistio && { status: 'NO_SHOW', noShowAt: new Date() }),
      ...(noAsistio && extra.depositStatus === 'PAID' && { depositStatus: 'FORFEITED' }),
    })
    return { c, tocar: await tocar(c) }
  }

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: 'ITEST D1L Org', email: `itest-d1l-${RUN}@test.com`, phone: '5550000000' },
    })
    orgId = org.id
    venueId = (
      await prisma.venue.create({
        data: {
          name: 'ITEST D1L Venue',
          slug: `itest-d1l-${RUN}`,
          organizationId: org.id,
          address: 'X',
          city: 'X',
          state: 'X',
          country: 'MX',
          zipCode: '00000',
          timezone: 'America/Mexico_City',
          seatCapExempt: true, // el plan no es lo que se prueba
        },
      })
    ).id
    staffId = (
      await prisma.staff.create({
        data: {
          email: `itest-d1l-${RUN}@example.test`,
          firstName: 'Recepción',
          lastName: 'D1',
          organizations: { create: { organizationId: org.id, role: 'OWNER', isPrimary: true, isActive: true } },
          venues: { create: { venueId, role: 'OWNER' } },
        },
      })
    ).id
    const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Clases', slug: `d1l-${RUN}` } })
    productId = (
      await prisma.product.create({
        data: {
          venueId,
          sku: `D1L-${RUN}`,
          name: 'Clase',
          type: 'CLASS',
          duration: 60,
          maxParticipants: 500,
          categoryId: categoria.id,
          price: pesos(350),
        },
      })
    ).id
    const startsAt = new Date(Date.now() + 5 * MIN)
    const endsAt = new Date(startsAt.getTime() + 60 * MIN)
    classSessionId = (await prisma.classSession.create({ data: { venueId, productId, startsAt, endsAt, duration: 60, capacity: 500 } })).id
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
          contactEmail: `itest-d1l-${RUN}@example.test`,
          publicKey: `pk_test_d1l_${RUN}`,
          secretKeyHash: `hash-d1l-${RUN}`,
          providerId,
          providerCredentials: {},
          chargesEnabled: true,
        },
      })
    ).id
    const { keyId } = await issueKioskQrKey({ venueId, deviceKey: 'kiosco', staffId: null, now: new Date() })
    qr = { keyId }

    const mcpServer = new McpServer({ name: 'd1l', version: '1' })
    registerReservationTools(mcpServer, {
      staffId,
      activeOrg: orgId,
      allowedVenueIds: [venueId],
      scopes: ['mcp:read', 'mcp:write'],
      perVenueAccess: new Map([[venueId, { role: 'OWNER', corePermissions: ['*:*'] }]]),
    } as unknown as McpScope)
    mcp = new Client({ name: 'd1l', version: '1' })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await Promise.all([mcpServer.connect(a), mcp.connect(b)])
    server = app.listen(0, '127.0.0.1')
    await new Promise<void>(listo => server.once('listening', () => listo()))
  })

  beforeEach(() => {
    ligas.clear()
    noAbreLaCuenta = false
    provider.getPaymentStatus.mockReset().mockImplementation(async (_comercio, id: string) => {
      const status = ligas.get(id)!
      return { status, pagado: status === 'PAID', paymentIntentId: status === 'PAID' ? `pi_${id}` : undefined }
    })
    provider.expireAuthorizationCheckout.mockReset().mockImplementation(async (_comercio, id: string) => {
      if (ligas.get(id) !== 'PENDING') throw new Error('esa liga ya no está abierta')
      ligas.set(id, 'EXPIRED')
    })
  })
  const nadieLlamoAStripe = () => {
    expect(provider.expireAuthorizationCheckout).not.toHaveBeenCalled()
    expect(provider.getPaymentStatus).not.toHaveBeenCalled()
  }

  afterAll(async () => {
    await mcp?.close()
    if (server) await new Promise<void>(listo => server.close(() => listo()))
    const step = (fn: () => Promise<unknown>) => fn().catch(e => console.warn('no se pudo limpiar', e))
    if (venueId) {
      await step(() => prisma.moneyAnomaly.deleteMany({ where: { venueId } }))
      await step(() => prisma.paymentEffect.deleteMany({ where: { venueId } }))
      await step(() => prisma.paymentAllocation.deleteMany({ where: { order: { venueId } } }))
      await step(() => prisma.payment.deleteMany({ where: { venueId } }))
      await step(() => prisma.orderItem.deleteMany({ where: { order: { venueId } } }))
      await step(() => prisma.order.deleteMany({ where: { venueId } }))
      await step(() => prisma.activityLog.deleteMany({ where: { venueId } }))
      await step(() => prisma.kioskCheckInOp.deleteMany({ where: { venueId } }))
      await step(() => prisma.kioskCheckInAttempt.deleteMany({ where: { venueId } }))
      await step(() => prisma.kioskCheckInChallenge.deleteMany({ where: { venueId } }))
      await step(() => prisma.kioskCheckInCodeAttempt.deleteMany({ where: { venueId } }))
      await step(() => prisma.kioskCheckInCode.deleteMany({ where: { venueId } }))
      await step(() => prisma.kioskQrKey.deleteMany({ where: { venueId } }))
      await step(() => prisma.reservationNoShowCorrection.deleteMany({ where: { venueId } }))
      await step(() => prisma.reservation.deleteMany({ where: { venueId } }))
      await step(() => prisma.classSession.deleteMany({ where: { venueId } }))
      await step(() => prisma.ecommerceMerchant.deleteMany({ where: { venueId } }))
      await step(() => prisma.venueTenderTypeRevision.deleteMany({ where: { tenderType: { venueId } } }))
      await step(() => prisma.venueTenderType.deleteMany({ where: { venueId } }))
      await step(() => prisma.customer.deleteMany({ where: { venueId } }))
      await step(() => prisma.product.deleteMany({ where: { venueId } }))
      await step(() => prisma.menuCategory.deleteMany({ where: { venueId } }))
      await step(() => prisma.reservationSettings.deleteMany({ where: { venueId } }))
      await step(() => prisma.staffVenue.deleteMany({ where: { venueId } }))
      await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
    }
    if (staffId) await step(() => prisma.staffOrganization.deleteMany({ where: { staffId } }))
    if (staffId) await step(() => prisma.staff.deleteMany({ where: { id: staffId } }))
    if (orgId) await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
  })

  const DESCONTADO = { total: 350, enLinea: [300], falta: 50 }

  describe.each(TODAS)('por %s', (_puerta, puerta) => {
    it.each<[string, () => Extra]>([
      ['con su anticipo pagado', () => ({ ...pedido(), ...cobrado() })],
      [
        'con el depósito que pagó al reservar en línea (hz:0e9fdf20:D4)',
        () => ({ depositAmount: pesos(300), ...cobrado(), ...conLiga('PAID') }),
      ],
    ])('%s: UNA cuenta con «Pagado en línea» y por cobrar el resto; repetir el toque no abre otra', async (_caso, extra) => {
      const { c, tocar } = await llegaPor(puerta, extra())

      const r = await tocar()
      const otraVez = await tocar()

      const [cuenta, ...mas] = await cuentas(c.id)
      expect(cuenta).toEqual({ id: expect.any(String), ...DESCONTADO })
      expect(mas).toEqual([])
      expect([r.orderId, otraVez.orderId]).toEqual([cuenta.id, cuenta.id])
      expect(await leer(c.id)).toMatchObject({ status: 'CHECKED_IN', depositStatus: 'PAID' })
      nadieLlamoAStripe()
    })

    it('pagó un segundo antes y el aviso de Stripe no ha llegado: su cuenta sale con el descuento', async () => {
      const { c, tocar } = await llegaPor(puerta, { ...pedido(), ...conLiga('PAID') })

      const r = await tocar()

      if ('depositStatus' in r) expect(r.depositStatus).toBe('PAID') // las que contestan la reserva entera dicen lo de ahora
      expect(await cuentas(c.id)).toEqual([{ id: r.orderId, ...DESCONTADO }])
      expect(await leer(c.id)).toMatchObject({ status: 'CHECKED_IN', depositStatus: 'PAID' })
    })

    it('la llegada quedó y su cuenta no se pudo abrir: lo dice, y repetir el toque la abre', async () => {
      const { c, tocar } = await llegaPor(puerta, { ...pedido(), ...cobrado() })
      noAbreLaCuenta = true
      expect((await tocar()).orderError).toBe(puerta.callaElError ? undefined : 'ORDER_CREATION_FAILED')
      expect(await leer(c.id)).toMatchObject({ status: 'CHECKED_IN' })
      expect(await cuentas(c.id)).toEqual([])
      noAbreLaCuenta = false

      const r = await tocar()

      expect(await cuentas(c.id)).toEqual([{ id: r.orderId, ...DESCONTADO }])
      expect(r).not.toHaveProperty('orderError')
    })

    it('el negocio anuló su cuenta: repetir el toque no abre otra', async () => {
      const { c, tocar } = await llegaPor(puerta, { ...pedido(), ...cobrado() })
      await tocar()
      await prisma.order.updateMany({ where: { venueId, reservationId: c.id }, data: { status: 'CANCELLED' } })

      const r = await tocar()

      expect(r.orderId ?? null).toBeNull()
      expect(await cuentas(c.id)).toEqual([])
    })

    it.each([
      ['Le cobramos sólo lo que faltaba', 'settled', 'PAID'],
      ['Le cobramos todo', 'refund', 'REFUNDED'],
    ])('ya contestaron «%s»: la puerta no abre ninguna cuenta', async (_dicho, ruta, depositStatus) => {
      const c = await cita({ ...pedido(), ...cobrado() })
      const tocar = await puerta.tocar(c)
      await panel(c, `deposit-request/${ruta}`, {}, { answersDepositQuestion: true })

      for (const vez of [1, 2]) {
        const r = await tocar().catch(() => null) // «Sí llegó» contesta que no aplica
        expect([vez, r?.orderId ?? null, r?.orderError]).toEqual([vez, null, undefined])
        expect(await cuentas(c.id)).toEqual([])
      }
      expect(await leer(c.id)).toMatchObject({ status: 'CHECKED_IN', depositStatus, depositSettledAt: expect.any(Date) })
    })

    it('sin pagarlo: su liga ya no se puede pagar, y llega igual que antes', async () => {
      const { c, tocar } = await llegaPor(puerta, { ...pedido(), ...conLiga('PENDING') })

      const r = await tocar()

      expect(ligas.get(c.checkoutSessionId!)).toBe('EXPIRED')
      expect(await leer(c.id)).toMatchObject({ status: 'CHECKED_IN', depositStatus: 'PENDING' })
      expect(await cuentas(c.id)).toEqual(puerta.abreSiempre ? [{ id: r.orderId, total: 350, enLinea: [], falta: 350 }] : [])
      if (!puerta.abreSiempre) expect(r.orderId ?? null).toBeNull()
    })

    describe('con el anticipo devuelto', () => {
      const devolver = async (c: Cita) =>
        expect((await panel(c, 'deposit-request/refund')).reservation).toMatchObject({ depositStatus: 'REFUNDED' })
      /** Con «No asistió», sin retenerlo: lo retenido no se devuelve por aquí. */
      const pagada = async () => {
        const { c, tocar } = await llegaPor(puerta, pedido())
        await prisma.reservation.update({ where: { id: c.id }, data: cobrado() })
        return { c, tocar }
      }

      it('antes de llegar: llega como si no hubiera anticipo, y su cuenta, si la abre, es por el total', async () => {
        const { c, tocar } = await pagada()
        await devolver(c)

        const r = await tocar()
        await tocar()

        expect(await leer(c.id)).toMatchObject({ status: 'CHECKED_IN', depositStatus: 'REFUNDED' })
        expect(await cuentas(c.id)).toEqual(puerta.abreSiempre ? [{ id: r.orderId, total: 350, enLinea: [], falta: 350 }] : [])
      })

      it('ya con su cuenta: se anuló, y repetir el toque no abre otra', async () => {
        const { c, tocar } = await pagada()
        const { orderId } = await tocar()
        expect(await cuentas(c.id)).toEqual([{ id: orderId, ...DESCONTADO }])
        await devolver(c)

        expect((await tocar()).orderId ?? null).toBeNull()

        expect(await leer(c.id)).toMatchObject({ status: 'CHECKED_IN', depositStatus: 'REFUNDED' })
        expect(await prisma.order.findMany({ where: { venueId, reservationId: c.id }, select: { id: true, status: true } })).toEqual([
          { id: orderId, status: 'CANCELLED' },
        ])
      })
    })

    it.each([
      ['sin anticipo', () => ({})],
      [
        'con el depósito de su reserva en línea por pagar',
        () => ({ depositAmount: pesos(300), depositStatus: 'PENDING', ...conLiga('PENDING') }),
      ],
    ] as Array<[string, () => Extra]>)('%s: igual que antes', async (_caso, extra) => {
      const { c, tocar } = await llegaPor(puerta, extra())

      const r = await tocar()
      await tocar()

      expect(await cuentas(c.id)).toEqual(puerta.abreSiempre ? [{ id: r.orderId, total: 350, enLinea: [], falta: 350 }] : [])
      if (!puerta.abreSiempre) expect(r.orderId ?? null).toBeNull()
      expect(await leer(c.id)).toMatchObject({ status: 'CHECKED_IN' })
      nadieLlamoAStripe()
    })
  })

  it('dos puertas a la vez (RECEPCIÓN y su celular): una sola cuenta', async () => {
    const c = await cita({ ...pedido(), ...cobrado() })
    const [enPanel, conQr] = [await PUERTAS['«Llegó» del panel'].tocar(c), await PUERTAS['el QR fijo'].tocar(c)]

    const contestan = await Promise.all([enPanel(), conQr()])

    const [cuenta, ...mas] = await cuentas(c.id)
    expect(cuenta).toMatchObject(DESCONTADO)
    expect(mas).toEqual([])
    expect(contestan.map(r => r.orderId)).toEqual([cuenta.id, cuenta.id])
  })

  it('RECEPCIÓN deshizo la llegada y ella vuelve a enseñar el mismo QR: ni llegada ni cuenta', async () => {
    const c = await cita({ ...pedido(), ...cobrado() })
    const conQr = await PUERTAS['el QR fijo'].tocar(c)
    await conQr()
    const actor = { type: 'HUMAN' as const, staffId: staffId! }
    await withDeadlockRetry(
      tx => undoCheckInConSello(tx, { reservationId: c.id, venueId: venueId!, actor, source: 'DASHBOARD', now: new Date() }),
      { etiqueta: 'undoCheckIn', ...PRESUPUESTO_DEL_SELLO },
    )

    const r = await conQr()

    expect(r).not.toHaveProperty('orderId')
    expect(await leer(c.id)).toMatchObject({ status: 'CONFIRMED', depositStatus: 'PAID' })
    expect(await cuentas(c.id)).toEqual([])
  })

  /** El carrito del POS ligado a su cita («Inscribir y cobrar»). */
  const vender = (c: Cita, extra: object = {}) =>
    createOrderWithItems(venueId!, {
      staffId: staffId!,
      source: 'AVOQADO_ANDROID',
      orderType: 'TAKEOUT',
      items: [{ productId, quantity: 1 }],
      externalId: randomUUID(),
      reservationId: c.id,
      ...extra,
    } as any)

  /** Lo que el POS pregunta al abrir el cobro, antes de recibir el dinero. */
  const preguntar = (c: Cita) =>
    request(server)
      .get(`/api/v1/mobile/venues/${venueId}/orders/reservation-check/${c.id}`)
      .set(sesion())
      .expect(200)
      .then(r => r.body)

  it('Stripe no contesta: se le espera menos de 5 s, y la llegada, la pregunta del POS y la venta quedan, sin la cuenta que no toca', async () => {
    const [muda, enCarrito] = [await cita({ ...pedido(), ...conLiga('PENDING') }), await cita({ ...pedido(), ...conLiga('PENDING') })]
    const [enPregunta, tarda] = [await cita({ ...pedido(), ...conLiga('PENDING') }), await cita({ ...pedido(), ...conLiga('PAID') })]
    // Sólo lo que se espera a Stripe (de la primera llamada al último aviso de que no contestó): la base puede ir lenta.
    const [empezo, dejo] = [new Map<string, number>(), new Map<string, number>()]
    const avisos = jest.spyOn(logger, 'warn').mockImplementation(((_texto: string, d: any) => {
      if (d?.venueId === venueId) dejo.set(d.reservationId ?? d.checkoutId, Date.now())
    }) as any)
    provider.expireAuthorizationCheckout.mockImplementation(async (_comercio, id: string) => {
      if (!empezo.has(id)) empezo.set(id, Date.now())
      if (id !== tarda.checkoutSessionId) return nuncaContesta()
      await new Promise(r => setTimeout(r, 2_000))
      throw new Error('esa liga ya no está abierta')
    })
    provider.getPaymentStatus.mockImplementation(nuncaContesta)
    const [enPanel, conQr] = [await PUERTAS['«Llegó» del panel'].tocar(muda), await PUERTAS['el QR fijo'].tocar(tarda)]
    const desde = Date.now()

    let contesta: unknown
    const pregunta = async () => (contesta = await preguntar(enPregunta))
    const tardo = await Promise.all(
      [enPanel, conQr, pregunta, () => vender(enCarrito)].map(tocar => tocar().then(() => Date.now() - desde)),
    )

    avisos.mockRestore()
    expect(contesta).toEqual({ success: true, chargeable: true })
    for (const c of [muda, enCarrito, enPregunta, tarda]) expect(dejo.get(c.id)! - empezo.get(c.checkoutSessionId!)!).toBeLessThan(5_000)
    expect(Math.max(...tardo)).toBeLessThan(10_000) // lo que espera el POS
    expect((await Promise.all([leer(muda.id), leer(tarda.id)])).map(r => r.status)).toEqual(['CHECKED_IN', 'CHECKED_IN'])
    expect(await cuentas(muda.id)).toMatchObject([{ enLinea: [], falta: 350 }])
    expect(await cuentas(enCarrito.id)).toMatchObject([{ enLinea: [], falta: 350 }])
    expect(await cuentas(tarda.id)).toEqual([])
  })

  it('la base falla al buscar con quién cerrar la liga: la llegada y la venta siguen', async () => {
    const liga = () => ({ ...pedido(), ...conLiga('PENDING') })
    const [enRecepcion, conCelular, enCarrito] = [await cita(liga()), await cita(liga()), await cita(liga())]
    const conQr = await PUERTAS['el QR fijo'].tocar(conCelular)
    const comercio = jest.spyOn(prisma.ecommerceMerchant, 'findFirst').mockRejectedValue(new Error('la base no contestó'))
    try {
      await panel(enRecepcion, 'check-in')
      await conQr()
      await vender(enCarrito)
    } finally {
      comercio.mockRestore()
    }

    expect((await leer(enRecepcion.id)).status).toBe('CHECKED_IN')
    expect((await leer(conCelular.id)).status).toBe('CHECKED_IN')
    expect(await cuentas(enCarrito.id)).toMatchObject([{ falta: 350 }])
  })

  describe('cobrar la cita desde el carrito, sin marcar su llegada', () => {
    it('con su liga abierta: queda vencida y la venta nace', async () => {
      const c = await cita({ ...pedido(), ...conLiga('PENDING') })

      const venta = await vender(c)

      expect(ligas.get(c.checkoutSessionId!)).toBe('EXPIRED')
      expect(await cuentas(c.id)).toEqual([{ id: venta.id, total: 350, enLinea: [], falta: 350 }])
    })

    it('con su liga recién pagada: 409 con «Llegó», sin venta, y el pago queda registrado', async () => {
      const c = await cita({ ...pedido(), ...conLiga('PAID') })

      await expect(vender(c)).rejects.toMatchObject({ statusCode: 409, code: 'RESERVATION_PREPAYMENT_NEEDS_CHECK_IN' })

      expect(await leer(c.id)).toMatchObject({ depositStatus: 'PAID', depositProcessorRef: `pi_${c.checkoutSessionId}` })
      expect(await cuentas(c.id)).toEqual([])
    })

    it('el carrito es de antes de cambiarla de clase: vence la liga de su reserva de hoy, y la venta queda ahí', async () => {
      const deHoy = await cita({ ...pedido(), ...conLiga('PENDING') })
      const deAntes = await cita({ status: 'CANCELLED', changedToReservationId: deHoy.id })

      const venta = await vender(deAntes)

      expect(ligas.get(deHoy.checkoutSessionId!)).toBe('EXPIRED')
      expect(await cuentas(deHoy.id)).toEqual([{ id: venta.id, total: 350, enLinea: [], falta: 350 }])
    })

    it.each([
      ['de la cola sin red', { isOfflineReplay: true }, pedido],
      ['con el depósito de su reserva en línea por pagar', {}, () => ({ depositAmount: pesos(300), depositStatus: 'PENDING' })],
    ] as Array<[string, object, () => Extra]>)('%s: igual que antes, sin tocar su liga', async (_caso, extra, deposito) => {
      const c = await cita({ ...deposito(), ...conLiga('PENDING') })

      const venta = await vender(c, extra)

      expect(ligas.get(c.checkoutSessionId!)).toBe('PENDING')
      expect(await cuentas(c.id)).toMatchObject([{ id: venta.id, falta: 350 }])
      nadieLlamoAStripe()
    })

    describe('el POS pregunta antes de recibir el dinero', () => {
      const MANDA_A_LLEGO = { success: true, chargeable: false, code: 'RESERVATION_PREPAYMENT_NEEDS_CHECK_IN', message: expect.any(String) }

      it('con su liga abierta: se puede cobrar, y ya quedó vencida', async () => {
        const c = await cita({ ...pedido(), ...conLiga('PENDING') })

        expect(await preguntar(c)).toEqual({ success: true, chargeable: true })

        expect(ligas.get(c.checkoutSessionId!)).toBe('EXPIRED')
      })

      it('con su liga recién pagada: no se cobra, manda a «Llegó» y el pago queda registrado', async () => {
        const c = await cita({ ...pedido(), ...conLiga('PAID') })

        expect(await preguntar(c)).toEqual(MANDA_A_LLEGO)

        expect(await leer(c.id)).toMatchObject({ depositStatus: 'PAID', depositProcessorRef: `pi_${c.checkoutSessionId}` })
      })

      it('el carrito es de antes de cambiarla de clase: mira la liga de su reserva de hoy', async () => {
        const deHoy = await cita({ ...pedido(), ...conLiga('PAID') })
        const deAntes = await cita({ status: 'CANCELLED', changedToReservationId: deHoy.id })

        expect(await preguntar(deAntes)).toEqual(MANDA_A_LLEGO)

        expect((await leer(deHoy.id)).depositStatus).toBe('PAID')
      })

      it.each([
        ['sin anticipo', () => ({})],
        [
          'con el depósito de su reserva en línea por pagar',
          () => ({ depositAmount: pesos(300), depositStatus: 'PENDING', ...conLiga('PENDING') }),
        ],
      ] as Array<[string, () => Extra]>)('%s: igual que antes, sin llamar a Stripe', async (_caso, extra) => {
        expect(await preguntar(await cita(extra()))).toEqual({ success: true, chargeable: true })
        nadieLlamoAStripe()
      })
    })
  })

  // hz:0e9fdf20:D15 (auditoría r2 #1): apartó en línea sin pagar y RECEPCIÓN le dio otro lugar. Si el kiosco marcaba el que no pagó, ya no
  // se soltaba al vencer su pago y ella ocupaba dos.
  it.each(['el QR fijo', 'el QR de un solo uso'])('con dos lugares a la misma hora, %s marca el confirmado', async puerta => {
    const sinPagar = await cita({
      status: 'PENDING',
      channel: 'WEB',
      depositAmount: pesos(350),
      depositStatus: 'PENDING',
      ...conLiga('PENDING'),
    })
    const { customerId, startsAt } = sinPagar
    const suLugar = await cita({ customerId, startsAt })
    await (
      await PUERTAS[puerta].tocar(sinPagar)
    )()
    expect([(await leer(suLugar.id)).status, (await leer(sinPagar.id)).status]).toEqual(['CHECKED_IN', 'PENDING'])
  })
})
