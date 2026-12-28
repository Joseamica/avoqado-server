/**
 * Integration (REAL DB) — hz:fa9494ad:D1 · el anticipo en línea de clases y mesas.
 * 1. Cancelar una reserva (o la clase entera) con su anticipo por pagar vence la liga de Stripe, sin que «Cancelar» espere a Stripe.
 * 2. Una clase con un monto que Stripe no puede cobrar se rechaza ANTES de apartar el lugar (mismo mensaje de siempre).
 * 3. hz:0e9fdf20:D3 — si Stripe falla al crear la liga de una clase, su lugar se suelta ahí mismo; y si el SERVIDOR se cae en medio,
 *    la tarea de cada hora la suelta. Con liga no se toca: ahí decide Stripe.
 * Stripe no se toca: el proveedor va simulado; la base es real.
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test'

const provider = {
  createCheckoutSession: jest.fn(),
  getPaymentStatus: jest.fn(async (..._a: unknown[]): Promise<unknown> => ({ status: 'PENDING' })),
  expireAuthorizationCheckout: jest.fn(),
  refund: jest.fn(),
  listRefunds: jest.fn(async () => [] as unknown[]),
}
jest.mock('@/services/payments/provider-registry', () => ({ __esModule: true, getProvider: () => provider }))

import '../../__helpers__/integration-setup'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { cancelReservation } from '@/services/dashboard/reservation.dashboard.service'
import { cancelClassSession } from '@/services/dashboard/classSession.dashboard.service'
import { createClassReservation, createReservation } from '@/controllers/public/reservation.public.controller'
import { reservationDepositReconciliationJob } from '@/jobs/reservation-deposit-reconciliation.job'
import { soltarClasesSinLiga } from '@/services/reservation/claseSinLiga'

const RUN = Date.now()
const HORA = 3_600_000

async function hasta(cond: () => boolean, ms = 3_000) {
  const fin = Date.now() + ms
  while (!cond()) {
    if (Date.now() > fin) throw new Error('no pasó a tiempo')
    await new Promise(r => setTimeout(r, 25))
  }
}

describe('D1 · anticipo de clases y mesas (integration, real DB)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let merchantId: string
  let categoriaId: string
  let staffId: string

  const mkReservation = (extra: Partial<Prisma.ReservationUncheckedCreateInput>) =>
    prisma.reservation.create({
      data: {
        venueId: venueId!,
        confirmationCode: `ITEST-D1-${RUN}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`,
        startsAt: new Date(Date.now() + 48 * HORA),
        endsAt: new Date(Date.now() + 49 * HORA),
        blockedEndsAt: new Date(Date.now() + 49 * HORA),
        duration: 60,
        status: 'PENDING',
        ecommerceMerchantId: merchantId,
        guestName: 'Ana',
        depositAmount: new Prisma.Decimal(200),
        depositStatus: 'PENDING',
        checkoutSessionId: `cs_d1_${RUN}_${Math.random().toString(36).slice(2, 9)}`,
        ...extra,
      },
    })

  const mkClase = async (precio: number, capacidad = 10) => {
    const producto = await prisma.product.create({
      data: {
        venueId: venueId!,
        sku: `D1-${RUN}-${Math.random().toString(36).slice(2, 7)}`,
        name: 'Yoga',
        categoryId: categoriaId,
        price: new Prisma.Decimal(precio),
        type: 'CLASS',
        upfrontPolicy: 'required',
      },
    })
    return prisma.classSession.create({
      data: {
        venueId: venueId!,
        productId: producto.id,
        startsAt: new Date(Date.now() + 48 * HORA),
        endsAt: new Date(Date.now() + 49 * HORA),
        duration: 60,
        capacity: capacidad,
      },
    })
  }

  beforeAll(async () => {
    const org = await prisma.organization.create({ data: { name: 'ITEST D1 Org', email: `itest-d1-${RUN}@test.com`, phone: '5550000000' } })
    orgId = org.id
    const venue = await prisma.venue.create({
      data: {
        name: 'ITEST D1 Venue',
        slug: `itest-d1-${RUN}`,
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
    await prisma.reservationSettings.create({ data: { venueId: venue.id, publicBookingEnabled: true } })
    // Quien cancela tiene que existir: la bitácora de la cancelación lo liga a su ficha.
    staffId = (
      await prisma.staff.create({
        data: { email: `itest-d1-staff-${RUN}@example.test`, firstName: 'Recepción', lastName: 'D1', active: true },
      })
    ).id
    categoriaId = (
      await prisma.menuCategory.create({ data: { venueId: venue.id, name: `D1-${RUN}`, slug: `d1-${RUN}`, availableDays: [] } })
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
          venueId: venue.id,
          businessName: 'Pagos en línea de prueba',
          contactEmail: `itest-d1-${RUN}@example.test`,
          publicKey: `pk_test_d1_${RUN}`,
          secretKeyHash: `hash-d1-${RUN}`,
          providerId,
          providerCredentials: {},
          chargesEnabled: true,
        },
      })
    ).id
  })

  beforeEach(() => {
    provider.expireAuthorizationCheckout.mockReset().mockResolvedValue(undefined)
    provider.refund.mockReset().mockResolvedValue({ status: 'SUCCEEDED', refundId: 're_simulado' })
  })

  afterAll(async () => {
    const step = (fn: () => Promise<unknown>) => fn().catch(() => {})
    if (venueId) {
      await step(() => prisma.reservation.deleteMany({ where: { venueId } }))
      await step(() => prisma.classSession.deleteMany({ where: { venueId } }))
      await step(() => prisma.product.deleteMany({ where: { venueId } }))
      await step(() => prisma.menuCategory.deleteMany({ where: { venueId } }))
      await step(() => prisma.reservationSettings.deleteMany({ where: { venueId } }))
      await step(() => prisma.ecommerceMerchant.deleteMany({ where: { venueId } }))
      await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
    }
    if (orgId) await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
    if (staffId) await step(() => prisma.staff.deleteMany({ where: { id: staffId } }))
  })

  it('cancelar una reserva con el anticipo por pagar vence su liga de Stripe', async () => {
    const r = await mkReservation({})

    await cancelReservation(venueId!, r.id, staffId, 'Cambio de planes')

    await hasta(() => provider.expireAuthorizationCheckout.mock.calls.length === 1)
    const [comercio, sesion] = provider.expireAuthorizationCheckout.mock.calls[0]
    expect(sesion).toBe(r.checkoutSessionId)
    expect((comercio as { id: string }).id).toBe(merchantId)
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: r.id } })).status).toBe('CANCELLED')
  })

  it('«Cancelar» no espera a Stripe: si Stripe no contesta, la cancelación responde igual', async () => {
    provider.expireAuthorizationCheckout.mockImplementation(() => new Promise(() => {}))
    const r = await mkReservation({})

    const inicio = Date.now()
    const cancelada = await cancelReservation(venueId!, r.id, staffId)

    expect(cancelada.status).toBe('CANCELLED')
    expect(Date.now() - inicio).toBeLessThan(5_000)
    // La orden a Stripe sale en segundo plano: se espera aquí para que no caiga en la prueba siguiente.
    await hasta(() => provider.expireAuthorizationCheckout.mock.calls.length === 1)
  })

  it('regresión: un anticipo ya pagado no vence ninguna liga (va por la devolución de siempre)', async () => {
    const r = await mkReservation({ depositStatus: 'PAID', depositProcessorRef: 'pi_d1', status: 'CONFIRMED' })

    await cancelReservation(venueId!, r.id, staffId)
    await new Promise(res => setTimeout(res, 200))

    expect(provider.expireAuthorizationCheckout).not.toHaveBeenCalled()
  })

  it('regresión: sin anticipo no se llama a Stripe', async () => {
    const r = await mkReservation({ depositStatus: null, depositAmount: null, checkoutSessionId: null, status: 'CONFIRMED' })

    await cancelReservation(venueId!, r.id, staffId)
    await new Promise(res => setTimeout(res, 200))

    expect(provider.expireAuthorizationCheckout).not.toHaveBeenCalled()
  })

  it('cancelar la clase entera vence la liga de cada reserva por pagar, y sólo esas', async () => {
    const clase = await mkClase(200)
    const porPagar = await mkReservation({ classSessionId: clase.id })
    await mkReservation({
      classSessionId: clase.id,
      depositStatus: null,
      depositAmount: null,
      checkoutSessionId: null,
      status: 'CONFIRMED',
    })

    await cancelClassSession(venueId!, clase.id, staffId)

    await hasta(() => provider.expireAuthorizationCheckout.mock.calls.length === 1)
    await new Promise(res => setTimeout(res, 200))
    expect(provider.expireAuthorizationCheckout).toHaveBeenCalledTimes(1)
    expect(provider.expireAuthorizationCheckout.mock.calls[0][1]).toBe(porPagar.checkoutSessionId)
  })

  it('cancelar la clase vence las ligas por pagar aunque la devolución de otra alumna tarde (Codex r1 #1)', async () => {
    let soltar!: () => void
    provider.refund.mockImplementation(
      () => new Promise(res => (soltar = () => res({ status: 'SUCCEEDED', refundId: 're_lenta' }))) as never,
    )
    const clase = await mkClase(200)
    const porPagar = await mkReservation({ classSessionId: clase.id })
    await mkReservation({ classSessionId: clase.id, status: 'CONFIRMED', depositStatus: 'PAID', depositProcessorRef: 'pi_d1_lenta' })

    const cancelando = cancelClassSession(venueId!, clase.id, staffId)

    // La liga se vence mientras la devolución sigue esperando a Stripe.
    await hasta(() => provider.expireAuthorizationCheckout.mock.calls.length === 1)
    expect(provider.expireAuthorizationCheckout.mock.calls[0][1]).toBe(porPagar.checkoutSessionId)
    await hasta(() => !!soltar)
    soltar()
    await cancelando
  })

  it('«clase llena» sale antes que el aviso del monto, para que la página recargue el horario (Codex r1 #2)', async () => {
    const clase = await mkClase(5, 1)
    await mkReservation({
      classSessionId: clase.id,
      status: 'CONFIRMED',
      depositStatus: null,
      depositAmount: null,
      checkoutSessionId: null,
    })

    await expect(
      createClassReservation(venueId!, { classSessionId: clase.id, guestName: 'Eva', guestPhone: '5512345678' }, {}, true),
    ).rejects.toMatchObject({ code: 'CLASS_FULL' })
  })

  it('una clase con un monto que Stripe no puede cobrar se rechaza sin apartar el lugar', async () => {
    const clase = await mkClase(5) // $5 < mínimo de Stripe ($10)

    await expect(
      createClassReservation(venueId!, { classSessionId: clase.id, guestName: 'Eva', guestPhone: '5512345678' }, {}, true),
    ).rejects.toMatchObject({ message: 'El monto es menor al mínimo permitido por Stripe' })

    expect(await prisma.reservation.count({ where: { classSessionId: clase.id } })).toBe(0)
  })

  it('regresión: con un monto que sí se cobra, la clase aparta el lugar pendiente de pago', async () => {
    const clase = await mkClase(200)

    const r = await createClassReservation(venueId!, { classSessionId: clase.id, guestName: 'Eva', guestPhone: '5512345678' }, {}, true)

    expect(r).toMatchObject({ status: 'PENDING', requiresUpfrontCash: true })
    expect(await prisma.reservation.count({ where: { classSessionId: clase.id, depositStatus: 'PENDING' } })).toBe(1)
  })

  describe('hz:0e9fdf20:D3 · la liga de la clase no se pudo crear', () => {
    const reservar = async (classSessionId: string, guestName = 'Eva') => {
      const res: any = { json: jest.fn(), status: jest.fn() }
      res.status.mockReturnValue(res)
      const next = jest.fn()
      await createReservation(
        { params: { venueSlug: `itest-d1-${RUN}` }, body: { classSessionId, guestName, guestPhone: '5512345678' }, query: {} } as any,
        res,
        next,
      )
      return { error: next.mock.calls[0]?.[0], cuerpo: res.json.mock.calls[0]?.[0] }
    }
    const liga = (p: { expiresAt: Date }) => ({
      id: `cs_d3_${RUN}_${Math.random().toString(36).slice(2, 9)}`,
      url: 'https://checkout.stripe.test/d3',
      expiresAt: p.expiresAt,
    })

    beforeEach(() => {
      provider.createCheckoutSession.mockReset().mockImplementation(async (_m: unknown, p: any) => liga(p))
    })

    it('Stripe falla: la clienta lee que su lugar no quedó, y otra toma la última plaza', async () => {
      const clase = await mkClase(200, 1)
      provider.createCheckoutSession.mockRejectedValueOnce(new Error('An error occurred with our connection to Stripe'))

      const { error } = await reservar(clase.id)

      expect(error).toMatchObject({ statusCode: 400, code: 'CLASS_PAYMENT_UNAVAILABLE' })
      expect(error.message).toMatch(/lugar no quedó apartado/)
      expect(await prisma.reservation.findFirstOrThrow({ where: { classSessionId: clase.id } })).toMatchObject({
        status: 'CANCELLED',
        cancelledBy: 'SYSTEM',
        depositStatus: 'EXPIRED',
        checkoutSessionId: null,
      })
      const otra = await reservar(clase.id, 'Ana')
      expect(otra.error).toBeUndefined()
      expect(otra.cuerpo).toMatchObject({ checkoutUrl: 'https://checkout.stripe.test/d3' })
    })

    it('si recepción ya la movió mientras Stripe fallaba, no se toca y sale un 503 (la página revisa si quedó)', async () => {
      const clase = await mkClase(200, 1)
      provider.createCheckoutSession.mockImplementationOnce(async () => {
        await prisma.reservation.updateMany({ where: { classSessionId: clase.id }, data: { status: 'CONFIRMED' } })
        throw new Error('Stripe no contestó')
      })

      expect((await reservar(clase.id)).error).toMatchObject({ statusCode: 503, code: 'DEPOSIT_LINK_UNAVAILABLE' })
      expect(await prisma.reservation.findFirstOrThrow({ where: { classSessionId: clase.id } })).toMatchObject({
        status: 'CONFIRMED',
        depositStatus: 'PENDING',
      })
    })

    it('Stripe no contesta: a los 10 s se suelta y se le dice, antes de que la página se rinda (20 s)', async () => {
      const clase = await mkClase(200, 1)
      provider.createCheckoutSession.mockImplementationOnce(() => new Promise(() => {}))
      const inicio = Date.now()

      expect((await reservar(clase.id)).error).toMatchObject({ statusCode: 400, code: 'CLASS_PAYMENT_UNAVAILABLE' })

      expect(Date.now() - inicio).toBeLessThan(15_000)
      expect(await prisma.reservation.count({ where: { classSessionId: clase.id, status: 'PENDING' } })).toBe(0)
    }, 25_000)

    it('el SERVIDOR se cayó antes de guardar la liga: la tarea la suelta, y no toca ninguna otra', async () => {
      const clase = await mkClase(200, 10)
      const vieja = new Date(Date.now() - 2 * HORA)
      const sinLiga = { classSessionId: clase.id, channel: 'WEB' as const, checkoutSessionId: null, createdAt: vieja }
      const olvidada = await mkReservation(sinLiga)
      const intactas = await Promise.all([
        mkReservation({ ...sinLiga, createdAt: new Date() }), // Stripe todavía puede contestar
        mkReservation({ ...sinLiga, status: 'CONFIRMED' }), // RECEPCIÓN la confirmó
        mkReservation({ ...sinLiga, status: 'CHECKED_IN' }),
        mkReservation({ ...sinLiga, depositRequestedAt: vieja }), // el anticipo lo pidió el personal
        mkReservation({ ...sinLiga, classSessionId: null }), // una cita: tiene su propio plazo
      ])

      await soltarClasesSinLiga()

      expect(await prisma.reservation.findUniqueOrThrow({ where: { id: olvidada.id } })).toMatchObject({
        status: 'CANCELLED',
        cancelledBy: 'SYSTEM',
        depositStatus: 'EXPIRED',
      })
      for (const r of intactas) {
        expect(await prisma.reservation.findUniqueOrThrow({ where: { id: r.id } })).toMatchObject({
          status: r.status,
          depositStatus: 'PENDING',
        })
      }
    })

    it('una clase PAGADA cuyo aviso se perdió: la tarea de cada hora no la cancela, la confirma (auditoría r1 #1)', async () => {
      const clase = await mkClase(200, 1)
      expect((await reservar(clase.id)).error).toBeUndefined()
      const r = await prisma.reservation.findFirstOrThrow({ where: { classSessionId: clase.id } })
      expect(r.depositExpiresAt).toBeNull()
      const { expiresAt, successUrl, cancelUrl } = provider.createCheckoutSession.mock.calls.at(-1)![1] as {
        expiresAt: Date
        successUrl: string
        cancelUrl: string
      }
      expect(expiresAt.getTime() - Date.now()).toBeGreaterThan(34 * 60_000) // Stripe pide 30 como mínimo
      // hz:0f02ba7c:D8: sin un sitio reconocido, pagar y regresar la llevan a esta reserva, no al calendario.
      for (const regreso of [successUrl, cancelUrl]) expect(new URL(regreso).searchParams.get('manage')).toBe(r.cancelSecret)
      await prisma.reservation.update({ where: { id: r.id }, data: { createdAt: new Date(Date.now() - 2 * HORA) } })
      provider.getPaymentStatus.mockImplementation(async (...a: unknown[]) =>
        a[1] === r.checkoutSessionId ? { status: 'PAID', paymentIntentId: `pi_d3_${RUN}` } : { status: 'PENDING' },
      )

      await reservationDepositReconciliationJob.reconcileNow()

      expect(await prisma.reservation.findUniqueOrThrow({ where: { id: r.id } })).toMatchObject({
        status: 'CONFIRMED',
        depositStatus: 'PAID',
      })
    })

    it('regresión: una clase que se paga en el local queda confirmada', async () => {
      const clase = await mkClase(200)
      const r = await createClassReservation(venueId!, { classSessionId: clase.id, guestName: 'Eva', guestPhone: '5512345678' }, {}, false)
      expect(r).toMatchObject({ status: 'CONFIRMED', depositStatus: null })
    })
  })
})
