/**
 * Integration (REAL DB) — hz:0e9fdf20:D1 · el anticipo que pidió el personal (`depositRequestedAt`) nunca cancela la cita solo.
 * Cuando la liga vence sin pago, la cita sigue como estaba, el anticipo sigue pendiente y sólo se suelta la liga. Sin esa fecha todo
 * sigue como siempre. Aquí la fecha se siembra a mano: quien la escribe son otros caminos.
 * Stripe no se toca: el proveedor va simulado; la base es real.
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test'

const merchant: { id: string; platformFeeBps: number } = { id: '', platformFeeBps: 0 }
const provider = {
  getPaymentStatus: jest.fn(),
  createCheckoutSession: jest.fn(),
  expireAuthorizationCheckout: jest.fn(),
  refund: jest.fn(),
  listRefunds: jest.fn(async () => [] as unknown[]),
}
jest.mock('@/services/payments/provider-registry', () => ({ __esModule: true, getProvider: () => provider }))
jest.mock('@/services/payments/ecommerceCapability', () => ({
  __esModule: true,
  resolveChargeableStripeMerchant: jest.fn(async () => merchant),
}))
jest.mock('@/services/superadmin/platformSettings.service', () => ({ __esModule: true, getVatRateBps: jest.fn(async () => 1600) }))

import '../../__helpers__/integration-setup'
import { Prisma, Reservation, ReservationStatus } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { reservationDepositReconciliationJob as tarea } from '@/jobs/reservation-deposit-reconciliation.job'
import { createDepositCheckoutForConsumer } from '@/services/consumer/reservation.consumer.service'
import { rescheduleClassReservation } from '@/services/dashboard/reservation.dashboard.service'
import { processStripeConnectWebhookEvent } from '@/services/payments/reservation-deposit-webhook.service'

const RUN = Date.now()
const MIN = 60_000
const HORA = 60 * MIN
const alAzar = () => Math.random().toString(36).slice(2, 9)

describe('D1 · el anticipo que pidió el personal no cancela la cita (integration, real DB)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let consumerId: string | undefined
  let customerId: string
  const venueSlug = `itest-d1nc-${RUN}`

  /** Cita Confirmada con un anticipo por pagar y su liga abierta. Con `depositRequestedAt`, la pidió el personal. */
  const cita = (extra: Partial<Prisma.ReservationUncheckedCreateInput>) =>
    prisma.reservation.create({
      data: {
        venueId: venueId!,
        customerId,
        confirmationCode: `ITEST-D1NC-${RUN}-${alAzar().toUpperCase()}`,
        startsAt: new Date(Date.now() + 48 * HORA),
        endsAt: new Date(Date.now() + 49 * HORA),
        blockedEndsAt: new Date(Date.now() + 49 * HORA),
        duration: 60,
        status: 'CONFIRMED',
        channel: 'DASHBOARD',
        guestName: 'Ana',
        ecommerceMerchantId: merchant.id,
        depositAmount: new Prisma.Decimal(200),
        depositStatus: 'PENDING',
        checkoutSessionId: `cs_d1nc_${RUN}_${alAzar()}`,
        ...extra,
      },
    })
  const pedida = (extra: Partial<Prisma.ReservationUncheckedCreateInput> = {}) => cita({ depositRequestedAt: new Date(), ...extra })
  const leer = (id: string) => prisma.reservation.findUniqueOrThrow({ where: { id } })
  const avisoVencida = (sessionId: string, id = `evt_d1nc_${alAzar()}`) => ({
    id,
    type: 'checkout.session.expired',
    account: `acct_d1nc_${RUN}`,
    livemode: false,
    data: { id: sessionId, metadata: { type: 'reservation_deposit' } },
  })
  /** Stripe dice «vencida» sólo de estas ligas; de cualquier otra, que sigue abierta. */
  const venceEnStripe = (...ligas: Array<string | null>) =>
    provider.getPaymentStatus.mockImplementation(async (_m: unknown, id: string) => ({
      status: ligas.includes(id) ? 'EXPIRED' : 'PENDING',
    }))

  const sigueEnPie = async (id: string, status: ReservationStatus = 'CONFIRMED') => {
    const fila = await leer(id)
    expect(fila).toMatchObject({ status, depositStatus: 'PENDING', checkoutSessionId: null, cancelledAt: null, cancelledBy: null })
    expect(Number(fila.depositAmount)).toBe(200)
  }

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: 'ITEST D1NC Org', email: `itest-d1nc-${RUN}@test.com`, phone: '5550000000' },
    })
    orgId = org.id
    const venue = await prisma.venue.create({
      data: {
        name: 'ITEST D1NC Venue',
        slug: venueSlug,
        organizationId: org.id,
        address: 'X',
        city: 'X',
        state: 'X',
        country: 'MX',
        zipCode: '00000',
        timezone: 'America/Mexico_City',
      },
    })
    venueId = venue.id
    await prisma.reservationSettings.create({ data: { venueId: venue.id } })
    consumerId = (await prisma.consumer.create({ data: { email: `ana-d1nc-${RUN}@test.com` }, select: { id: true } })).id
    customerId = (await prisma.customer.create({ data: { venueId: venue.id, consumerId, firstName: 'Ana' }, select: { id: true } })).id
    const providerId = (
      await prisma.paymentProvider.upsert({
        where: { code: 'STRIPE_CONNECT' },
        create: { code: 'STRIPE_CONNECT', name: 'Stripe Connect', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
        update: {},
      })
    ).id
    merchant.id = (
      await prisma.ecommerceMerchant.create({
        data: {
          venueId: venue.id,
          businessName: 'Pagos en línea de prueba',
          contactEmail: `itest-d1nc-${RUN}@example.test`,
          publicKey: `pk_test_d1nc_${RUN}`,
          secretKeyHash: `hash-d1nc-${RUN}`,
          providerId,
          providerCredentials: {},
        },
      })
    ).id
  })

  beforeEach(() => {
    provider.getPaymentStatus.mockReset().mockResolvedValue({ status: 'PENDING' })
    provider.createCheckoutSession.mockReset().mockImplementation(async () => ({
      id: `cs_nueva_${alAzar()}`,
      url: 'https://pago.simulado/nueva',
      expiresAt: new Date(Date.now() + HORA),
    }))
    provider.expireAuthorizationCheckout.mockReset().mockResolvedValue(undefined)
  })

  afterEach(() => prisma.reservation.deleteMany({ where: { venueId: venueId ?? 'ninguno' } }))

  afterAll(async () => {
    const step = (fn: () => Promise<unknown>) => fn().catch(e => console.warn('no se pudo limpiar', e))
    await step(() => prisma.processedStripeEvent.deleteMany({ where: { account: `acct_d1nc_${RUN}` } }))
    await step(() => prisma.processedStripeEvent.deleteMany({ where: { stripeEventId: { startsWith: `reconciliation:cs_d1nc_${RUN}` } } }))
    if (venueId) {
      await step(() => prisma.reservation.deleteMany({ where: { venueId } }))
      await step(() => prisma.classSession.deleteMany({ where: { venueId } }))
      await step(() => prisma.product.deleteMany({ where: { venueId } }))
      await step(() => prisma.menuCategory.deleteMany({ where: { venueId } }))
      await step(() => prisma.reservationSettings.deleteMany({ where: { venueId } }))
      await step(() => prisma.customer.deleteMany({ where: { venueId } }))
      await step(() => prisma.ecommerceMerchant.deleteMany({ where: { venueId } }))
      await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
    }
    if (consumerId) await step(() => prisma.consumer.deleteMany({ where: { id: consumerId } }))
    if (orgId) await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
  })

  describe('la liga vence sin pago', () => {
    it.each<ReservationStatus>(['PENDING', 'CONFIRMED', 'CHECKED_IN', 'COMPLETED', 'NO_SHOW'])(
      'por el aviso, dos veces: la cita %s sigue igual, el anticipo sigue pendiente y sólo se suelta la liga',
      async status => {
        const r = await pedida({ status })
        const aviso = avisoVencida(r.checkoutSessionId!)

        await processStripeConnectWebhookEvent(aviso) // el mismo aviso entregado dos veces…
        await processStripeConnectWebhookEvent(aviso)
        await sigueEnPie(r.id, status)
        await processStripeConnectWebhookEvent(avisoVencida(r.checkoutSessionId!)) // …y otro distinto de la misma liga
        await sigueEnPie(r.id, status)
      },
    )

    it('por la tarea completa, dos veces: la cita sigue Confirmada y pendiente', async () => {
      const r = await pedida()
      venceEnStripe(r.checkoutSessionId)

      await tarea.reconcileNow()
      await sigueEnPie(r.id)
      await tarea.reconcileNow()
      await sigueEnPie(r.id)
    })

    it('el aviso de una liga anterior no suelta la nueva', async () => {
      const r = await pedida()
      await processStripeConnectWebhookEvent(avisoVencida(r.checkoutSessionId!))
      const nueva = `cs_d1nc_${RUN}_nueva`
      await prisma.reservation.update({ where: { id: r.id }, data: { checkoutSessionId: nueva } })

      await processStripeConnectWebhookEvent(avisoVencida(r.checkoutSessionId!))

      expect(await leer(r.id)).toMatchObject({ status: 'CONFIRMED', depositStatus: 'PENDING', checkoutSessionId: nueva })
    })

    it('ya pagado: un «vencida» que llega tarde no le quita su liga', async () => {
      const r = await pedida({ depositStatus: 'PAID', depositPaidAt: new Date() })

      await processStripeConnectWebhookEvent(avisoVencida(r.checkoutSessionId!))

      expect(await leer(r.id)).toMatchObject({ status: 'CONFIRMED', depositStatus: 'PAID', checkoutSessionId: r.checkoutSessionId })
    })

    it('cancelada por una persona con la liga viva: al vencer queda EXPIRED y conserva quién la canceló', async () => {
      const cancelledAt = new Date(Date.now() - HORA)
      const r = await pedida({ status: 'CANCELLED', cancelledBy: 'recepcion-1', cancelledAt, cancellationReason: 'Ya no viene' })

      await processStripeConnectWebhookEvent(avisoVencida(r.checkoutSessionId!))

      expect(await leer(r.id)).toMatchObject({
        status: 'CANCELLED',
        depositStatus: 'EXPIRED',
        cancelledBy: 'recepcion-1',
        cancelledAt,
        cancellationReason: 'Ya no viene',
      })
    })
  })

  describe('aunque alguien le ponga un plazo, la tarea no la toca', () => {
    it('plazo vencido: no cancela la cita', async () => {
      const r = await pedida({ checkoutSessionId: null, depositExpiresAt: new Date(Date.now() - HORA) })

      await tarea.reconcileNow()

      await sigueEnPie(r.id)
    })

    it('plazo vencido y cancelada por una persona: el anticipo lo vence su liga, no el plazo', async () => {
      const r = await pedida({ status: 'CANCELLED', cancelledBy: 'recepcion-1', depositExpiresAt: new Date(Date.now() - HORA) })

      await tarea.reconcileNow()

      expect(await leer(r.id)).toMatchObject({
        depositStatus: 'PENDING',
        checkoutSessionId: r.checkoutSessionId,
        cancelledBy: 'recepcion-1',
      })
    })

    it('sin liga y con plazo por delante (cita de la página): no le abre otra liga por su cuenta', async () => {
      const r = await pedida({
        channel: 'WEB',
        checkoutSessionId: null,
        idempotencyKey: `d1nc-${RUN}-${alAzar()}`,
        createdAt: new Date(Date.now() - HORA),
        depositExpiresAt: new Date(Date.now() + 2 * HORA),
      })

      await tarea.reconcileNow()

      expect(provider.createCheckoutSession).not.toHaveBeenCalled()
      await sigueEnPie(r.id)
    })

    // La tarea leyó la cita como huérfana y RECEPCIÓN pidió el anticipo antes de que la venciera.
    it.each<ReservationStatus>(['CONFIRMED', 'CANCELLED'])(
      'pedido mientras la tarea la vencía por no tener liga (%s): no se vence',
      async status => {
        const r = await pedida({ status, channel: 'WEB', checkoutSessionId: null })

        await (tarea as unknown as { vencerSinLiga(id: string): Promise<void> }).vencerSinLiga(r.id)

        expect(await leer(r.id)).toMatchObject({ status, depositStatus: 'PENDING', cancelledBy: null })
      },
    )
  })

  describe('la app de clientes vieja', () => {
    it('no abre su propia liga ni le pone plazo', async () => {
      const r = await pedida()

      await expect(createDepositCheckoutForConsumer(consumerId!, venueSlug, r.cancelSecret)).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining('no desde la app'),
      })

      expect(provider.createCheckoutSession).not.toHaveBeenCalled()
      expect(await leer(r.id)).toMatchObject({ checkoutSessionId: r.checkoutSessionId, depositExpiresAt: null, depositStatus: 'PENDING' })
    })

    it('si el personal lo pide mientras la app prepara su liga, la de la app se vence y no se guarda', async () => {
      const r = await cita({ depositStatus: null, checkoutSessionId: null })
      provider.createCheckoutSession.mockImplementation(async () => {
        await prisma.reservation.update({ where: { id: r.id }, data: { depositStatus: 'PENDING', depositRequestedAt: new Date() } })
        return { id: 'cs_de_la_app', url: 'https://pago.simulado/app', expiresAt: new Date(Date.now() + HORA) }
      })

      await expect(createDepositCheckoutForConsumer(consumerId!, venueSlug, r.cancelSecret)).rejects.toMatchObject({ statusCode: 409 })

      expect(provider.expireAuthorizationCheckout).toHaveBeenCalledWith(expect.anything(), 'cs_de_la_app')
      expect(await leer(r.id)).toMatchObject({ checkoutSessionId: null, depositExpiresAt: null, depositStatus: 'PENDING' })
    })
  })

  describe('al cambiar de clase', () => {
    type Extra = Partial<Prisma.ReservationUncheckedCreateInput>
    let productId: string
    let unaId: string
    let otraId: string
    const enSuClase = (extra: Extra) => cita({ classSessionId: unaId, productId, ...extra })
    const cambiar = (reservationId: string, rescheduledBy = 'CUSTOMER') =>
      rescheduleClassReservation({ venueId: venueId!, reservationId, newClassSessionId: otraId, rescheduledBy })
    const pagado: Extra = { depositStatus: 'PAID', depositPaidAt: new Date() }

    beforeAll(async () => {
      const categoria = await prisma.menuCategory.create({
        data: { venueId: venueId!, name: `D1NC-${RUN}`, slug: `d1nc-${RUN}`, availableDays: [] },
      })
      productId = (
        await prisma.product.create({
          data: {
            venueId: venueId!,
            sku: `D1NC-${RUN}`,
            name: 'Yoga',
            categoryId: categoria.id,
            price: new Prisma.Decimal(200),
            type: 'CLASS',
          },
        })
      ).id
      const clase = (dias: number) =>
        prisma.classSession.create({
          data: {
            venueId: venueId!,
            productId,
            startsAt: new Date(Date.now() + dias * 24 * HORA),
            endsAt: new Date(Date.now() + (dias * 24 + 1) * HORA),
            duration: 60,
            capacity: 10,
          },
        })
      unaId = (await clase(2)).id
      otraId = (await clase(3)).id
    })

    it('ya pagado: las tres fechas del anticipo pasan a la reserva nueva y salen de la vieja', async () => {
      const fechas = {
        depositRequestedAt: new Date('2026-12-20T10:00:00.000Z'),
        depositLinkSentAt: new Date('2026-12-20T10:01:00.000Z'),
        depositSettledAt: new Date('2026-12-20T10:02:00.000Z'),
      }
      const vieja = await enSuClase({ ...fechas, ...pagado })

      await cambiar(vieja.id)

      const { changedToReservationId, ...antes } = await leer(vieja.id)
      expect(antes).toMatchObject({ depositRequestedAt: null, depositLinkSentAt: null, depositSettledAt: null })
      expect(await leer(changedToReservationId!)).toMatchObject({ ...fechas, depositStatus: 'PAID', classSessionId: otraId })
    })

    describe.each(['CUSTOMER', 'staff'])('con una devolución, lo pide %s', quien => {
      it.each<[string, Extra]>([
        ['en curso', { refundStatus: 'PENDING' }],
        ['hecha', { refundStatus: 'SUCCEEDED', depositStatus: 'REFUNDED' }],
        ['que no se pudo hacer', { refundStatus: 'FAILED' }],
      ])('%s: 409, y sigue en su clase', async (_caso, devolucion) => {
        const antes = await enSuClase({ depositRequestedAt: new Date(), ...pagado, ...devolucion })

        await expect(cambiar(antes.id, quien)).rejects.toMatchObject({
          statusCode: 409,
          code: 'DEPOSIT_NOT_SETTLED',
          message: 'Esta reserva ya tiene una devolución. Cancélala y reserva la otra clase.',
        })

        expect(await leer(antes.id)).toEqual(antes)
        expect(await prisma.reservation.count({ where: { venueId, classSessionId: otraId } })).toBe(0)
      })
    })

    const ESPERA = 'Esta reserva todavía espera su pago en línea: cámbiala de clase cuando esté pagada'
    it.each<[string, Extra, string, string]>([
      ['por pagar, a RECEPCIÓN le dice que también puede quitarlo', { depositRequestedAt: new Date() }, 'staff', ' o quita el anticipo.'],
      ['por pagar, a la CLIENTA no: ella no puede', { depositRequestedAt: new Date() }, 'CUSTOMER', '.'],
      ['de su reserva en línea por pagar: el texto de siempre', { channel: 'WEB', status: 'PENDING' }, 'staff', '.'],
    ])('%s', async (_caso, extra, quien, final) => {
      const antes = await enSuClase(extra)

      await expect(cambiar(antes.id, quien)).rejects.toMatchObject({
        statusCode: 409,
        code: 'DEPOSIT_NOT_SETTLED',
        message: ESPERA + final,
      })

      expect(await leer(antes.id)).toEqual(antes)
    })

    // hz:0e9fdf20:D4: lo que se le devuelve no puede viajar a otra reserva, lo haya pedido quien lo haya pedido.
    it('el depósito de su reserva en línea, con una devolución que no se pudo hacer: tampoco se cambia', async () => {
      const antes = await enSuClase({ channel: 'WEB', ...pagado, refundStatus: 'FAILED' })

      await expect(cambiar(antes.id)).rejects.toMatchObject({ statusCode: 409, code: 'DEPOSIT_NOT_SETTLED' })

      expect(await leer(antes.id)).toEqual(antes)
    })
  })

  // hz:0e9fdf20:D15: reservó en línea, no terminó el pago, llegó y pagó en la caja. Al vencer su pago se le cancelaba la reserva con la
  // persona adentro: salía de la lista de la clase y soltaba su lugar.
  describe('el depósito de su reserva en línea vence y ella ya no lo espera: sólo vence el depósito', () => {
    const sinLiga = (id: string) => (tarea as unknown as { vencerSinLiga(id: string): Promise<void> }).vencerSinLiga(id)
    const puertas: Array<[string, Partial<Prisma.ReservationUncheckedCreateInput>, (r: Reservation) => Promise<unknown>]> = [
      ['el aviso de Stripe', {}, r => processStripeConnectWebhookEvent(avisoVencida(r.checkoutSessionId!))],
      ['el plazo', { depositExpiresAt: new Date(Date.now() - HORA), checkoutSessionId: null }, () => tarea.reconcileNow()],
      ['la cita que nunca tuvo liga', { checkoutSessionId: null }, r => sinLiga(r.id)],
    ]

    describe.each(puertas)('por %s', (_puerta, extra, vencer) => {
      it.each<ReservationStatus>(['CHECKED_IN', 'COMPLETED', 'NO_SHOW', 'CANCELLED'])('%s: sigue igual', async status => {
        // La cancelada, por ella misma: conserva quién la canceló.
        const cancelada = status === 'CANCELLED' ? { cancelledBy: 'CUSTOMER', cancelledAt: new Date(Date.now() - HORA) } : {}
        const antes = await cita({ channel: 'WEB', status, ...cancelada, ...extra })

        await vencer(antes)
        await vencer(antes) // repetirlo no cambia nada

        expect(await leer(antes.id)).toEqual({ ...antes, depositStatus: 'EXPIRED', updatedAt: expect.any(Date) })
        expect(await prisma.moneyAnomaly.count({ where: { reservationId: antes.id } })).toBe(0)
      })

      it.each<ReservationStatus>(['PENDING', 'CONFIRMED'])('%s: se cancela, como siempre', async status => {
        const r = await cita({ channel: 'WEB', status, ...extra })
        await vencer(r)
        expect(await leer(r.id)).toMatchObject({ status: 'CANCELLED', cancelledBy: 'SYSTEM', depositStatus: 'EXPIRED' })
      })
    })

    it('si el pago entra tarde, se registra y su llegada no se mueve', async () => {
      const r = await cita({ channel: 'WEB', status: 'CHECKED_IN' })
      await processStripeConnectWebhookEvent(avisoVencida(r.checkoutSessionId!))

      await processStripeConnectWebhookEvent({
        ...avisoVencida(r.checkoutSessionId!),
        type: 'checkout.session.completed',
        data: { id: r.checkoutSessionId, payment_status: 'paid', payment_intent: 'pi_tarde', metadata: { type: 'reservation_deposit' } },
      })

      expect(await leer(r.id)).toMatchObject({ status: 'CHECKED_IN', depositStatus: 'PAID', depositProcessorRef: 'pi_tarde' })
    })
  })

  describe('regresión: sin la fecha del personal todo sigue como hoy', () => {
    const canceladaPorElSistema = { status: 'CANCELLED', cancelledBy: 'SYSTEM', depositStatus: 'EXPIRED' }

    it('por el aviso: se cancela', async () => {
      const r = await cita({})
      await processStripeConnectWebhookEvent(avisoVencida(r.checkoutSessionId!))
      expect(await leer(r.id)).toMatchObject(canceladaPorElSistema)
    })

    it('por la tarea, con la liga vencida en Stripe: se cancela', async () => {
      const r = await cita({})
      venceEnStripe(r.checkoutSessionId)
      await tarea.reconcileNow()
      expect(await leer(r.id)).toMatchObject(canceladaPorElSistema)
    })

    it('por la tarea, con el plazo vencido y sin liga: se cancela', async () => {
      const r = await cita({ depositExpiresAt: new Date(Date.now() - HORA), checkoutSessionId: null })
      await tarea.reconcileNow()
      expect(await leer(r.id)).toMatchObject(canceladaPorElSistema)
    })
  })
})
