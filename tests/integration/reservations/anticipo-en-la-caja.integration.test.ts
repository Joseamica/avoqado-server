/**
 * Integration (REAL DB) — hz:0e9fdf20:D24: el CLIENTE deja su anticipo en la caja (efectivo o transferencia) y ahí se le devuelve. El
 * dinero entra y sale UNA vez, en la caja que lo recibió o lo entrega, y quien llega segundo se entera de que ya se hizo.
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test'

const provider = { getPaymentStatus: jest.fn(), expireAuthorizationCheckout: jest.fn(), refund: jest.fn(), listRefunds: jest.fn() }
jest.mock('@/services/payments/provider-registry', () => ({ __esModule: true, getProvider: () => provider }))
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
// El plan (Reservas) no es lo que se prueba.
jest.mock('@/middlewares/checkFeatureAccess.middleware', () => ({
  ...jest.requireActual('@/middlewares/checkFeatureAccess.middleware'),
  checkFeatureAccess: () => (_req: any, _res: any, next: any) => next(),
}))

import '../../__helpers__/integration-setup'
import { randomUUID } from 'crypto'
import type { Server } from 'http'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Prisma, type Reservation, type StaffRole } from '@prisma/client'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import app from '@/app'
import type { McpScope } from '@/mcp/scope'
import { registerReservationDepositTools } from '@/mcp/tools/reservationDeposits'
import { getOrder } from '@/services/mobile/order.mobile.service'
import { getTransactions } from '@/services/mobile/transaction.mobile.service'
import prisma from '@/utils/prismaClient'

jest.setTimeout(60_000)

const RUN = Date.now()
const HORA = 3_600_000
const pesos = (n: number) => new Prisma.Decimal(n)
const alAzar = () => Math.random().toString(36).slice(2, 9)

describe('D24 · el anticipo que se deja en la caja (integration, real DB)', () => {
  let orgId: string
  let venueId: string
  let productId: string
  let merchantId: string
  let cajaId: string
  let server: Server
  const personas = {} as Record<'DUEÑA' | 'CAJERA' | 'MESERO', { id: string; role: StaffRole }>
  type Persona = keyof typeof personas

  type Extra = Partial<Prisma.ReservationUncheckedCreateInput>
  /** Una cita de $800 que agendó el personal, sin anticipo. */
  const cita = async (extra: Extra = {}): Promise<Reservation> => {
    const { id: customerId } = await prisma.customer.create({ data: { venueId, firstName: 'Ana' } })
    const startsAt = new Date(Date.now() + HORA)
    const endsAt = new Date(Date.now() + 2 * HORA)
    return prisma.reservation.create({
      data: {
        venueId,
        customerId,
        productId,
        confirmationCode: `ITEST-D24-${RUN}-${alAzar().toUpperCase()}`,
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
  }
  /** Se le mandó la liga por $300 y no la ha pagado. */
  const conLiga = () =>
    cita({
      depositAmount: pesos(300),
      depositStatus: 'PENDING',
      depositRequestedAt: new Date(),
      checkoutSessionId: `cs_d24_${RUN}_${alAzar()}`,
      ecommerceMerchantId: merchantId,
    })

  type Opciones = { quien?: Persona; llave?: string }
  const llamar = (metodo: 'get' | 'post' | 'delete', id: string, ruta = '', cuerpo: object = {}, o: Opciones = {}) => {
    const { id: sub, role } = personas[o.quien ?? 'CAJERA']
    const token = jwt.sign({ sub, orgId, venueId, role }, process.env.ACCESS_TOKEN_SECRET as string, { expiresIn: '15m' })
    const req = request(server)[metodo](`/api/v1/dashboard/venues/${venueId}/reservations/${id}${ruta}`)
    req.set('Authorization', `Bearer ${token}`)
    if (o.llave) req.set('Idempotency-Key', o.llave)
    return req.send(cuerpo).then(r => r)
  }
  /** «Lo dejó»: $300 en efectivo, en la caja abierta y con lo que se veía en la ficha, si no se dice otra cosa. */
  const recibir = async (c: Pick<Reservation, 'id' | 'depositRequestedAt'>, cuerpo: object = {}, o: Opciones = {}) =>
    llamar(
      'post',
      c.id,
      '/deposit-request/received',
      { amount: 300, paidWith: 'CASH', cashSessionId: cajaId, expectedRequestedAt: c.depositRequestedAt, ...cuerpo },
      o,
    )
  const devolver = (id: string, cuerpo: object = {}, o: Opciones = {}) =>
    llamar('post', id, '/deposit-request/pay-back', { paidWith: 'CASH', cashSessionId: cajaId, ...cuerpo }, o)
  const conAnticipo = async (cuerpo: object = {}, extra: Extra = {}) => {
    const c = await cita(extra)
    const r = await recibir(c, cuerpo)
    expect(r.status).toBe(200)
    return c
  }
  const llego = (id: string) => llamar('post', id, '/check-in', {}, { quien: 'DUEÑA' })
  const ficha = async (id: string) => (await llamar('get', id, '', {}, { quien: 'DUEÑA' })).body

  const leer = (id: string) => prisma.reservation.findUniqueOrThrow({ where: { id } })
  /** Lo que entró y salió de las cajas por esta cita. */
  const movimientos = async (c: Pick<Reservation, 'confirmationCode'>) =>
    (
      await prisma.cashDrawerEvent.findMany({ where: { venueId, note: { contains: c.confirmationCode } }, orderBy: { createdAt: 'asc' } })
    ).map(e => ({ tipo: e.type, monto: Number(e.amount), caja: e.sessionId, quien: e.staffId }))
  const bitacora = async (id: string) =>
    (
      await prisma.activityLog.findMany({
        where: { entityId: id, action: { startsWith: 'RESERVATION_DEPOSIT' } },
        orderBy: { createdAt: 'asc' },
      })
    ).map(a => a.action)
  const cuentas = async (reservationId: string) =>
    (
      await prisma.order.findMany({
        where: { venueId, reservationId },
        include: { payments: { where: { status: 'COMPLETED' } } },
        orderBy: { createdAt: 'asc' },
      })
    ).map(o => ({
      estado: o.status,
      total: Number(o.total),
      falta: Number(o.remainingBalance),
      pagos: o.payments.map(p => [p.tenderLabel, Number(p.amount)]),
    }))
  const CON_SU_ANTICIPO = { estado: 'PENDING', total: 800, falta: 500, pagos: [['Anticipo en efectivo', 300]] }
  const alAsistente = async (c: Reservation, answer: string): Promise<string> => {
    const mcp = new McpServer({ name: 'd24', version: '1' })
    registerReservationDepositTools(mcp, {
      clientId: 'd24',
      staffId: personas['DUEÑA'].id,
      activeOrg: orgId,
      allowedVenueIds: [venueId],
      scopes: ['mcp:read', 'mcp:write'],
      perVenueAccess: new Map([[venueId, { role: 'OWNER', corePermissions: ['*:*'] }]]),
    } as unknown as McpScope)
    const cliente = new Client({ name: 'd24', version: '1' })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await Promise.all([mcp.connect(a), cliente.connect(b)])
    const r: any = await cliente.callTool({
      name: 'answer_reservation_deposit',
      arguments: { venueId, confirmationCode: c.confirmationCode, answer },
    })
    return r.content[0].text
  }
  const abrirCaja = async () => {
    await prisma.cashDrawerSession.updateMany({ where: { venueId, status: 'OPEN' }, data: { status: 'CLOSED', closedAt: new Date() } })
    const { id } = await prisma.cashDrawerSession.create({
      data: { venueId, openedByStaffId: personas.CAJERA.id, openedByName: 'Lupita', startingAmount: pesos(500), deviceName: 'Recepción' },
    })
    return id
  }

  beforeAll(async () => {
    orgId = (await prisma.organization.create({ data: { name: 'ITEST D24', email: `itest-d24-${RUN}@test.com`, phone: '5550000000' } })).id
    const lugar = { address: 'X', city: 'X', state: 'X', country: 'MX', zipCode: '00000', timezone: 'America/Mexico_City' }
    venueId = (
      await prisma.venue.create({
        data: { name: 'ITEST D24', slug: `itest-d24-${RUN}`, organizationId: orgId, seatCapExempt: true, ...lugar },
      })
    ).id
    await prisma.reservationSettings.create({ data: { venueId } })
    const puestos = [
      ['DUEÑA', 'OWNER', 'Rosa'],
      ['CAJERA', 'CASHIER', 'Lupita'],
      ['MESERO', 'WAITER', 'Beto'],
    ] as const
    for (const [persona, role, firstName] of puestos) {
      const { id } = await prisma.staff.create({
        data: {
          email: `itest-d24-${role.toLowerCase()}-${RUN}@example.test`,
          firstName,
          lastName: 'Gómez',
          organizations: {
            create: { organizationId: orgId, role: role === 'OWNER' ? 'OWNER' : 'MEMBER', isPrimary: true, isActive: true },
          },
          venues: { create: { venueId, role, active: true } },
        },
      })
      personas[persona] = { id, role }
    }
    const { id: categoryId } = await prisma.menuCategory.create({ data: { venueId, name: 'Servicios', slug: `d24-${RUN}` } })
    productId = (
      await prisma.product.create({
        data: { venueId, sku: `D24-${RUN}`, name: 'Tinte', type: 'APPOINTMENTS_SERVICE', duration: 60, categoryId, price: pesos(800) },
      })
    ).id
    const { id: providerId } = await prisma.paymentProvider.upsert({
      where: { code: 'STRIPE_CONNECT' },
      create: { code: 'STRIPE_CONNECT', name: 'Stripe Connect', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
      update: {},
    })
    merchantId = (
      await prisma.ecommerceMerchant.create({
        data: {
          venueId,
          businessName: 'Pagos en línea de prueba',
          contactEmail: `itest-d24-${RUN}@example.test`,
          publicKey: `pk_test_d24_${RUN}`,
          secretKeyHash: `hash-d24-${RUN}`,
          providerId,
          providerCredentials: {},
          chargesEnabled: true,
        },
      })
    ).id
    server = app.listen(0, '127.0.0.1')
    await new Promise<void>(listo => server.once('listening', () => listo()))
  })

  beforeEach(async () => {
    cajaId = await abrirCaja()
    provider.refund.mockReset()
    provider.expireAuthorizationCheckout.mockReset().mockResolvedValue(undefined)
    provider.getPaymentStatus.mockReset().mockResolvedValue({ status: 'EXPIRED' })
  })

  afterAll(async () => {
    if (server) await new Promise<void>(listo => server.close(() => listo()))
    const step = (fn: () => Promise<unknown>) => fn().catch(e => console.warn('no se pudo limpiar', e))
    if (orgId) await step(() => prisma.idempotencyRequest.deleteMany({ where: { organizationId: orgId } }))
    if (venueId) {
      await step(() => prisma.moneyAnomaly.deleteMany({ where: { venueId } }))
      await step(() => prisma.paymentEffect.deleteMany({ where: { venueId } }))
      await step(() => prisma.paymentAllocation.deleteMany({ where: { order: { venueId } } }))
      await step(() => prisma.payment.deleteMany({ where: { venueId } }))
      await step(() => prisma.orderItem.deleteMany({ where: { order: { venueId } } }))
      await step(() => prisma.order.deleteMany({ where: { venueId } }))
      await step(() => prisma.cashDrawerSession.deleteMany({ where: { venueId } }))
      await step(() => prisma.activityLog.deleteMany({ where: { venueId } }))
      await step(() => prisma.reservationNoShowCorrection.deleteMany({ where: { venueId } }))
      await step(() => prisma.reservation.deleteMany({ where: { venueId } }))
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
    const ids = Object.values(personas).map(p => p.id)
    await step(() => prisma.staffOrganization.deleteMany({ where: { staffId: { in: ids } } }))
    await step(() => prisma.staff.deleteMany({ where: { id: { in: ids } } }))
    if (orgId) await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
  })

  describe('recibirlo', () => {
    it('en efectivo: entra a la caja abierta, la cita queda con su anticipo y su cuenta nace con él descontado', async () => {
      const c = await cita({ status: 'PENDING' })

      const r = await recibir(c)

      expect(r.status).toBe(200)
      expect(r.body.cashEvent).toMatchObject({ type: 'PAY_IN', amount: 300 })
      expect(r.body.reservation).toMatchObject({
        status: 'CONFIRMED',
        depositStatus: 'PAID',
        depositPaidWith: 'CASH',
        depositAtRegister: { paidWith: 'CASH', receivedBy: 'Lupita Gómez', canPayBack: true, returnedBy: null, returnedAt: null },
        depositDecision: { onCancel: null, cancelOptions: [], noShowOptions: [] },
        depositRefundable: false, // «Devolver anticipo» del panel es para lo pagado en línea
      })
      expect(await movimientos(c)).toEqual([{ tipo: 'PAY_IN', monto: 300, caja: cajaId, quien: personas.CAJERA.id }])
      expect(await bitacora(c.id)).toEqual(['RESERVATION_DEPOSIT_RECEIVED'])

      expect((await llego(c.id)).status).toBe(200)
      expect(await cuentas(c.id)).toEqual([CON_SU_ANTICIPO])
    })

    it('por transferencia: no toca la caja, ni pide que haya una abierta', async () => {
      await prisma.cashDrawerSession.updateMany({ where: { venueId }, data: { status: 'CLOSED', closedAt: new Date() } })
      const c = await cita()

      const r = await recibir(c, { paidWith: 'TRANSFER', cashSessionId: undefined })

      expect(r.status).toBe(200)
      expect(r.body.cashEvent).toBeNull()
      expect(await movimientos(c)).toEqual([])
      expect(await leer(c.id)).toMatchObject({ depositStatus: 'PAID', depositPaidWith: 'TRANSFER' })
    })

    it('dos cajas a la vez: entra una sola vez y la otra lee quién lo recibió', async () => {
      const c = await cita()

      const [a, b] = await Promise.all([recibir(c, {}, { quien: 'DUEÑA' }), recibir(c, {}, { quien: 'CAJERA' })])

      expect([a.status, b.status].sort()).toEqual([200, 409])
      const tarde = a.status === 409 ? a : b
      expect(tarde.body.code).toBe('DEPOSIT_ALREADY_PAID')
      expect(tarde.body.message).toMatch(
        /^Ya dejó su anticipo: \$300(\.00)? en efectivo, (Rosa|Lupita) Gómez, .*, caja «Recepción»\. No le cobres otro\.$/,
      )
      expect(await movimientos(c)).toHaveLength(1)
      expect(await bitacora(c.id)).toHaveLength(1)
    })

    it('se perdió la respuesta y se repite con la misma llave: la misma respuesta y un solo movimiento', async () => {
      const c = await cita()
      const llave = randomUUID()

      const [primera, otra] = [await recibir(c, {}, { llave }), await recibir(c, {}, { llave })]

      expect([primera.status, otra.status]).toEqual([200, 200])
      expect(otra.body.cashEvent.id).toBe(primera.body.cashEvent.id)
      expect(await movimientos(c)).toHaveLength(1)
    })

    // Codex código r1 #1: «Revisar» lo puede tocar otra persona (cambio de turno) o al otro día, cuando esa llave ya venció en el SERVIDOR.
    it.each([
      ['otra persona', { quien: 'DUEÑA' as const }, false],
      ['al otro día', {}, true],
    ])('se perdió la respuesta y repite el mismo toque %s: contesta lo de la primera vez', async (_quien, o, venceLaLlave) => {
      const antes = async () => void (venceLaLlave && (await prisma.idempotencyRequest.deleteMany({ where: { organizationId: orgId } })))
      const c = await cita()
      const [entra, sale] = [randomUUID(), randomUUID()]
      const recibido = await recibir(c, {}, { llave: entra })
      await antes()
      const otraVez = await recibir(c, {}, { llave: entra, ...o })
      expect([otraVez.status, otraVez.body.cashEvent?.id]).toEqual([200, recibido.body.cashEvent.id])

      const devuelto = await devolver(c.id, {}, { llave: sale })
      await antes()
      const revisado = await devolver(c.id, {}, { llave: sale, ...o })
      expect([revisado.status, revisado.body.cashEvent?.id]).toEqual([200, devuelto.body.cashEvent.id])
      expect((await devolver(c.id, {}, { llave: randomUUID(), ...o })).body.code).toBe('DEPOSIT_ALREADY_REFUNDED')
      expect((await movimientos(c)).map(m => m.tipo)).toEqual(['PAY_IN', 'PAY_OUT'])
      expect(await bitacora(c.id)).toHaveLength(2)
    })

    // Codex código r2: «Revisar» pregunta; no repite. Lo puede tocar cualquiera que vea la cita.
    describe('¿cómo quedó ese toque?', () => {
      const preguntar = (id: string, movement: 'RECEIVED' | 'PAID_BACK', attemptKey: string, o: Opciones = {}) =>
        llamar('post', id, '/deposit-request/attempt-outcome', { movement, attemptKey }, o)
      const descartado = (mensaje: string | RegExp) => ({
        status: 409,
        body: expect.objectContaining({ code: 'DEPOSIT_ATTEMPT_DISCARDED', message: expect.stringMatching(mensaje) }),
      })

      it('quedó: dice con qué movimiento, también si después se devolvió', async () => {
        const c = await cita()
        const [entra, sale] = [randomUUID(), randomUUID()]
        const recibido = await recibir(c, {}, { llave: entra })
        const antes = await preguntar(c.id, 'RECEIVED', entra)
        expect([antes.status, antes.body.cashEvent?.id]).toEqual([200, recibido.body.cashEvent.id])

        const devuelto = await devolver(c.id, {}, { llave: sale })
        const [laEntrada, laSalida] = [await preguntar(c.id, 'RECEIVED', entra), await preguntar(c.id, 'PAID_BACK', sale)]
        expect([laEntrada.status, laEntrada.body.cashEvent?.id]).toEqual([200, recibido.body.cashEvent.id])
        expect([laSalida.status, laSalida.body.cashEvent?.id]).toEqual([200, devuelto.body.cashEvent.id])
        expect(await movimientos(c)).toHaveLength(2)
        expect(await bitacora(c.id)).toHaveLength(2)
      })

      it('por transferencia no hay movimiento de caja que decir', async () => {
        const c = await cita()
        const llave = randomUUID()
        await recibir(c, { paidWith: 'TRANSFER', cashSessionId: undefined }, { llave })
        const r = await preguntar(c.id, 'RECEIVED', llave)
        expect([r.status, r.body.cashEvent, r.body.reservation?.depositPaidWith]).toEqual([200, null, 'TRANSFER'])
      })

      it('no había quedado: no lo registra, y si llega tarde ya no entra', async () => {
        const c = await cita()
        const [entra, sale] = [randomUUID(), randomUUID()]
        expect(await preguntar(c.id, 'RECEIVED', entra)).toMatchObject(descartado(/^No quedó registrado\./))
        expect(await preguntar(c.id, 'RECEIVED', entra)).toMatchObject(descartado(/^No quedó registrado\./))
        expect(await recibir(c, {}, { llave: entra })).toMatchObject(descartado(/descartado/))
        expect(await movimientos(c)).toHaveLength(0)
        expect(await bitacora(c.id)).toHaveLength(1)

        expect((await recibir(c, {}, { llave: randomUUID() })).status).toBe(200)
        expect(await preguntar(c.id, 'PAID_BACK', sale)).toMatchObject(descartado(/^No quedó registrada: no le entregues nada\./))
        expect(await devolver(c.id, {}, { llave: sale })).toMatchObject(descartado(/descartado/))
        expect(await leer(c.id)).toMatchObject({ depositStatus: 'PAID', refundStatus: null })
        expect((await devolver(c.id, {}, { llave: randomUUID() })).status).toBe(200)
        expect((await movimientos(c)).map(m => m.tipo)).toEqual(['PAY_IN', 'PAY_OUT'])
      })

      it('al mismo tiempo que el toque: o quedó y lo dice, o no quedó nunca', async () => {
        for (let i = 0; i < 6; i++) {
          const c = await cita()
          const llave = randomUUID()
          const [toque, dice] = await Promise.all([recibir(c, {}, { llave }), preguntar(c.id, 'RECEIVED', llave)])
          expect(dice.status).toBe(toque.status)
          expect(await movimientos(c)).toHaveLength(toque.status === 200 ? 1 : 0)
        }
      })

      it('lo hizo otra persona: dice quién, para no cobrar ni entregar otra vez', async () => {
        const c = await conAnticipo()
        expect(await preguntar(c.id, 'RECEIVED', randomUUID())).toMatchObject(descartado(/^Ya dejó su anticipo: .*No le cobres otro\.$/))
        await devolver(c.id)
        expect(await preguntar(c.id, 'PAID_BACK', randomUUID())).toMatchObject(descartado(/^Ya se devolvió: .*No entregues otra vez\.$/))
      })

      // Codex código r3 #2: «recíbelo otra vez» de una cita que ya no lo admite.
      it.each([
        ['ganó su liga', { depositStatus: 'PAID', depositAmount: 300, depositRequestedAt: new Date() }, 'El cliente ya lo pagó.'],
        ['pagó su liga y no vino', { depositStatus: 'FORFEITED', depositAmount: 300, status: 'NO_SHOW' }, 'El cliente ya lo pagó.'],
        ['la cancelaron', { status: 'CANCELLED' }, 'No se puede pedir un anticipo: la cita ya está cancelada.'],
      ] as Array<[string, Extra, string]>)(
        'no quedó y ya no se puede recibir (%s): dice por qué y que lo regrese',
        async (_caso, extra, porque) => {
          const c = await cita(extra)
          expect(await preguntar(c.id, 'RECEIVED', randomUUID())).toMatchObject({
            status: 409,
            body: {
              code: 'DEPOSIT_ATTEMPT_DISCARDED',
              message: `No quedó registrado. ${porque} Si ya te dio el dinero y nadie se lo ha regresado, regrésaselo.`,
            },
          })
          expect(await movimientos(c)).toHaveLength(0)
        },
      )

      // Codex código r4: dos cajas anotan la misma transferencia. Con «regrésaselo», la segunda se la devolvía otra vez desde el banco.
      it('otra caja lo recibió y ya lo devolvió, o el negocio se lo quedó: dice quién, y nunca que lo reciba o lo regrese otra vez', async () => {
        const devuelta = await conAnticipo({ paidWith: 'TRANSFER', cashSessionId: undefined })
        expect((await devolver(devuelta.id, { paidWith: 'TRANSFER', cashSessionId: undefined })).status).toBe(200)
        await prisma.reservation.update({ where: { id: devuelta.id }, data: { status: 'CANCELLED' } })
        expect(await preguntar(devuelta.id, 'RECEIVED', randomUUID())).toMatchObject(
          descartado(/^Ya se devolvió: \$300 por transferencia, .*No entregues otra vez\.$/),
        )
        const quedada = await conAnticipo()
        await prisma.reservation.update({ where: { id: quedada.id }, data: { status: 'NO_SHOW', depositStatus: 'FORFEITED' } })
        expect(await preguntar(quedada.id, 'RECEIVED', randomUUID())).toMatchObject(
          descartado(/^Ya dejó su anticipo: .*No le cobres otro\.$/),
        )
      })
    })

    it('sin caja abierta, no se recibe en efectivo', async () => {
      await prisma.cashDrawerSession.updateMany({ where: { venueId }, data: { status: 'CLOSED', closedAt: new Date() } })
      const c = await cita()

      const r = await recibir(c)

      expect([r.status, r.body.code]).toEqual([409, 'CASH_DRAWER_NOT_OPEN'])
      expect(await leer(c.id)).toMatchObject({ depositStatus: null, depositPaidWith: null })
    })

    it('se cerró la caja y se abrió otra mientras tanto: no entra a la nueva', async () => {
      const c = await cita()
      const vieja = cajaId
      await abrirCaja()

      const r = await recibir(c, { cashSessionId: vieja })

      expect([r.status, r.body.code]).toEqual([409, 'CASH_SESSION_CHANGED'])
      expect(await movimientos(c)).toEqual([])
      expect((await leer(c.id)).depositStatus).toBeNull()
    })

    it('tenía la liga sin pagar: se vence y ya no se puede pagar otra vez', async () => {
      const c = await conLiga()

      const r = await recibir(c)

      expect(r.status).toBe(200)
      expect(provider.expireAuthorizationCheckout).toHaveBeenCalledTimes(1)
      expect(await leer(c.id)).toMatchObject({
        depositStatus: 'PAID',
        depositPaidWith: 'CASH',
        checkoutSessionId: null,
        ecommerceMerchantId: null,
      })
    })

    it('ya había pagado la liga: no se recibe otro', async () => {
      const c = await conLiga()
      provider.expireAuthorizationCheckout.mockRejectedValue(new Error('ya se completó'))
      provider.getPaymentStatus.mockResolvedValue({ status: 'COMPLETED', paymentStatus: 'paid' })

      const r = await recibir(c)

      expect(r.status).toBe(409)
      expect(await movimientos(c)).toEqual([])
      expect((await leer(c.id)).depositPaidWith).toBeNull()
    })

    it('tiene liga pero la caja está cerrada: la liga sigue sirviendo', async () => {
      await prisma.cashDrawerSession.updateMany({ where: { venueId }, data: { status: 'CLOSED', closedAt: new Date() } })
      const c = await conLiga()

      const r = await recibir(c)

      expect(r.body.code).toBe('CASH_DRAWER_NOT_OPEN')
      expect(provider.expireAuthorizationCheckout).not.toHaveBeenCalled()
      expect((await leer(c.id)).checkoutSessionId).toBe(c.checkoutSessionId)
    })

    it('el anticipo que veía ya es otro: no se recibe', async () => {
      const c = await conLiga()

      const r = await recibir({ id: c.id, depositRequestedAt: null })

      expect([r.status, r.body.code]).toEqual([409, 'DEPOSIT_REQUEST_CHANGED'])
      expect(provider.expireAuthorizationCheckout).not.toHaveBeenCalled()
    })

    it('la que reservó en línea y paga en el local: se recibe y se quita sólo la nota de que debe todo', async () => {
      const nota = '[PAY-AT-VENUE] Cliente debe $800.00 al llegar (no se pudo cobrar en línea)'
      const c = await cita({ channel: 'WEB', depositAmount: pesos(800), internalNotes: `Alérgica al amoniaco • ${nota}` })

      expect((await recibir(c, { amount: 200 })).status).toBe(200)

      const quedo = await leer(c.id)
      expect(quedo).toMatchObject({ depositStatus: 'PAID', internalNotes: 'Alérgica al amoniaco' })
      expect(Number(quedo.depositAmount)).toBe(200)
    })

    it.each([
      ['más de lo que cuesta', { amount: 801 }, 'DEPOSIT_ABOVE_TOTAL'],
      ['en efectivo sin decir en qué caja', { cashSessionId: undefined }, 'CASH_SESSION_REQUIRED'],
      ['cero', { amount: 0 }, undefined],
      ['con tarjeta', { paidWith: 'CARD' }, undefined],
    ])('no se recibe %s', async (_caso, cuerpo, code) => {
      const c = await cita()

      const r = await recibir(c, cuerpo)

      expect(r.status).toBe(400)
      if (code) expect(r.body.code).toBe(code)
      expect(await movimientos(c)).toEqual([])
    })
  })

  describe('devolverlo', () => {
    it('sale de la caja abierta, la cita queda devuelta y su cuenta de llegada nace completa', async () => {
      const c = await conAnticipo()

      const r = await devolver(c.id)

      expect(r.status).toBe(200)
      expect(r.body.cashEvent).toMatchObject({ type: 'PAY_OUT', amount: 300 })
      expect(r.body.reservation.depositAtRegister).toMatchObject({ canPayBack: false, returnedBy: 'Lupita Gómez' })
      expect(await leer(c.id)).toMatchObject({ depositStatus: 'REFUNDED', refundStatus: 'SUCCEEDED', status: 'CONFIRMED' })
      expect((await movimientos(c)).map(m => [m.tipo, m.monto])).toEqual([
        ['PAY_IN', 300],
        ['PAY_OUT', 300],
      ])
      expect(await bitacora(c.id)).toEqual(['RESERVATION_DEPOSIT_RECEIVED', 'RESERVATION_DEPOSIT_PAID_BACK'])
      expect(provider.refund).not.toHaveBeenCalled()

      await llego(c.id)
      expect(await cuentas(c.id)).toEqual([{ estado: 'PENDING', total: 800, falta: 800, pagos: [] }])
    })

    it('ya había llegado: la cuenta que lo descontaba se cancela', async () => {
      const c = await conAnticipo()
      await llego(c.id)

      expect((await devolver(c.id)).status).toBe(200)

      expect((await cuentas(c.id)).map(o => o.estado)).toEqual(['CANCELLED'])
      expect((await movimientos(c)).map(m => m.tipo)).toEqual(['PAY_IN', 'PAY_OUT'])
    })

    it('dos cajas a la vez, o la segunda después: sale una sola vez y a la otra se le dice que no entregue', async () => {
      const c = await conAnticipo()

      const [a, b] = await Promise.all([devolver(c.id, {}, { quien: 'DUEÑA' }), devolver(c.id)])
      const despues = await devolver(c.id)

      expect([a.status, b.status].sort()).toEqual([200, 409])
      for (const tarde of [a.status === 409 ? a : b, despues]) {
        expect([tarde.status, tarde.body.code]).toEqual([409, 'DEPOSIT_ALREADY_REFUNDED'])
        expect(tarde.body.message).toMatch(/^Ya se devolvió: .* (Rosa|Lupita) Gómez, .*, caja «Recepción»\. No entregues otra vez\.$/)
      }
      expect((await movimientos(c)).map(m => m.tipo)).toEqual(['PAY_IN', 'PAY_OUT'])
    })

    it('por transferencia: queda devuelto sin tocar la caja', async () => {
      const c = await conAnticipo({ paidWith: 'TRANSFER', cashSessionId: undefined })

      const r = await devolver(c.id, { paidWith: 'TRANSFER', cashSessionId: undefined })

      expect([r.status, r.body.cashEvent]).toEqual([200, null])
      expect(await movimientos(c)).toEqual([])
      expect((await leer(c.id)).refundStatus).toBe('SUCCEEDED')
    })

    it('se dejó por transferencia y se pide en efectivo: no sale nada', async () => {
      const c = await conAnticipo({ paidWith: 'TRANSFER', cashSessionId: undefined })

      expect((await devolver(c.id)).status).toBe(409)

      expect(await movimientos(c)).toEqual([])
      expect((await leer(c.id)).depositStatus).toBe('PAID')
    })

    it('sin caja abierta no se devuelve, y sigue pendiente', async () => {
      const c = await conAnticipo()
      await prisma.cashDrawerSession.updateMany({ where: { venueId }, data: { status: 'CLOSED', closedAt: new Date() } })

      expect((await devolver(c.id)).body.code).toBe('CASH_DRAWER_NOT_OPEN')

      expect(await leer(c.id)).toMatchObject({ depositStatus: 'PAID', refundStatus: null })
    })

    it('«Devolver» del panel no lo toca: dice que es en el punto de venta', async () => {
      const c = await conAnticipo()

      const r = await llamar('post', c.id, '/deposit-request/refund', {}, { quien: 'DUEÑA' })

      expect([r.status, r.body.code]).toEqual([409, 'DEPOSIT_PAID_AT_REGISTER'])
      expect(await leer(c.id)).toMatchObject({ depositStatus: 'PAID', refundStatus: null })
      expect(provider.refund).not.toHaveBeenCalled()
    })
  })

  describe('en su cuenta, el historial y los avisos', () => {
    it('la cuenta y el historial del punto de venta dicen «Anticipo en efectivo», no «Pagado en línea»', async () => {
      const c = await conAnticipo()
      await llego(c.id)
      const { id: orderId } = await prisma.order.findFirstOrThrow({ where: { venueId, reservationId: c.id } })
      const { id: paymentId } = await prisma.payment.findFirstOrThrow({ where: { orderId } })

      const cuenta = await getOrder(venueId, orderId)
      expect(cuenta).toMatchObject({ pagadoEnLineaCents: 30_000, pagadoEnLineaEtiqueta: 'Anticipo en efectivo' })
      const { data } = await getTransactions(venueId, 1, 20)
      expect(data.find(t => t.id === paymentId)).toMatchObject({ esPagadoEnLinea: true, tenderLabel: 'Anticipo en efectivo' })
    })

    it('se deshace la llegada y vuelve a llegar: su cuenta nace otra vez con el anticipo, y la caja no se mueve', async () => {
      const c = await conAnticipo()
      await llego(c.id)
      expect((await llamar('post', c.id, '/check-in/undo', {}, { quien: 'DUEÑA' })).status).toBe(200)
      await llego(c.id)

      expect((await cuentas(c.id)).filter(o => o.estado !== 'CANCELLED')).toEqual([CON_SU_ANTICIPO])
      expect((await movimientos(c)).map(m => m.tipo)).toEqual(['PAY_IN'])
    })
  })

  describe('cancelar, no venir y quedárselo', () => {
    it('cancelar no devuelve nada solo ni pregunta, aunque ya haya empezado; después se devuelve en la caja', async () => {
      const c = await conAnticipo({}, { startsAt: new Date(Date.now() - 60_000) })

      expect((await llamar('delete', c.id, '', {}, { quien: 'DUEÑA' })).status).toBe(200)

      expect(await leer(c.id)).toMatchObject({ status: 'CANCELLED', depositStatus: 'PAID', refundStatus: null })
      expect((await movimientos(c)).map(m => m.tipo)).toEqual(['PAY_IN'])
      expect((await ficha(c.id)).depositDecision.options).toEqual(expect.arrayContaining(['KEEP']))
      expect((await devolver(c.id)).status).toBe(200)
    })

    it('no vino y el negocio se lo quedó: todavía se le puede perdonar en la caja', async () => {
      const c = await conAnticipo()
      await llamar('post', c.id, '/no-show', {}, { quien: 'DUEÑA' })
      expect((await llamar('post', c.id, '/deposit-request/keep', {}, { quien: 'DUEÑA' })).status).toBe(200)
      expect(await leer(c.id)).toMatchObject({ status: 'NO_SHOW', depositStatus: 'FORFEITED' })

      expect((await devolver(c.id)).status).toBe(200)

      expect((await movimientos(c)).map(m => m.tipo)).toEqual(['PAY_IN', 'PAY_OUT'])
    })

    it('«Le cobramos todo»: se le devuelve en la caja y no se le abre otra cuenta', async () => {
      const c = await conAnticipo()
      await prisma.reservation.update({
        where: { id: c.id },
        data: { startsAt: new Date(Date.now() - 3 * HORA), endsAt: new Date(Date.now() - 2 * HORA) },
      })

      const r = await devolver(c.id, { answersDepositQuestion: true })

      expect([r.status, r.body.cashEvent?.type]).toEqual([200, 'PAY_OUT'])
      expect(await leer(c.id)).toMatchObject({ status: 'CHECKED_IN', refundStatus: 'SUCCEEDED' })
      expect((await leer(c.id)).depositSettledAt).not.toBeNull()
      expect(await cuentas(c.id)).toEqual([])
      // Codex código r1 #6: el asistente, preguntado otra vez, no dice que su dinero va a una tarjeta.
      const dicho = await alAsistente(c, 'charged_all')
      expect(dicho).toContain('se le devolvieron $300 en efectivo, en el punto de venta')
      expect(dicho).not.toMatch(/tarjeta|banco/)
    })
  })

  describe('permisos', () => {
    it('quien cobra lo recibe aunque no edite citas, y sólo quien reembolsa lo devuelve', async () => {
      const c = await cita()

      expect((await recibir(c, {}, { quien: 'MESERO' })).status).toBe(200)
      expect((await devolver(c.id, {}, { quien: 'MESERO' })).status).toBe(403)
      expect((await movimientos(c)).map(m => m.tipo)).toEqual(['PAY_IN'])
      expect((await devolver(c.id)).status).toBe(200)
    })
  })
})
