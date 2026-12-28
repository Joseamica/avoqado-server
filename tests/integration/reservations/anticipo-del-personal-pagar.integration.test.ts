/**
 * Integration (REAL DB) — hz:0e9fdf20:D1 · la CLIENTA paga, desde la página de su cita, el anticipo que le pidió el personal; RECEPCIÓN
 * le manda la liga por WhatsApp. R5: nunca dos ligas que se puedan pagar, ni una viva que su reserva no conozca. Stripe va simulado
 * (`ligas`) y WhatsApp también (`fetch`); la base es real.
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test'
process.env.BOOKING_PUBLIC_URL = 'https://book.avoqado.io'

const provider = {
  createCheckoutSession: jest.fn(),
  getPaymentStatus: jest.fn(),
  expireAuthorizationCheckout: jest.fn(),
  refund: jest.fn(),
  listRefunds: jest.fn(async () => [] as unknown[]),
}
const avisarCitaConfirmada = jest.fn()
/** Los topes que se pidieron; con `apurar`, se cumplen al instante (la prueba no espera 5 s de verdad). */
const plazos: number[] = []
let apurar = false
jest.mock('@/services/payments/provider-registry', () => ({ __esModule: true, getProvider: () => provider }))
jest.mock('@/services/reservation/avisoDeCitaConfirmada', () => ({
  avisarCitaConfirmada: (...a: unknown[]) => avisarCitaConfirmada(...a),
}))
jest.mock('@/utils/conPlazo', () => {
  const real = jest.requireActual('@/utils/conPlazo')
  return { ...real, conPlazo: (p: Promise<unknown>, ms: number) => (plazos.push(ms), real.conPlazo(p, apurar ? 1 : ms)) }
})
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
import { aparcarLaSiguienteTransaccion, aTiempo, esperarBloqueado } from '../../__helpers__/candadosDePostgres'
import { randomUUID } from 'crypto'
import type { Server } from 'http'
import { Prisma } from '@prisma/client'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import app from '@/app'
import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import { logAction } from '@/services/dashboard/activity-log.service'
import { updateCustomer } from '@/services/dashboard/customer.dashboard.service'
import * as reservas from '@/services/dashboard/reservation.dashboard.service'
import { processStripeConnectWebhookEvent } from '@/services/payments/reservation-deposit-webhook.service'
import { ligarContacto } from '@/services/public/sesionDeCliente.service'
import { mandarLigaDelAnticipo } from '@/services/reservation/anticipoDelPersonal.service'
import { checkInReservationAndOpenOrder } from '@/services/reservation/checkIn.service'
import { olvidarLigasEnviadas } from '@/services/reservation/contactoDeLaReserva'
import { withDeadlockRetry } from '@/utils/serializableRetry'

jest.setTimeout(60_000)

const RUN = Date.now()
const HORA = 3_600_000
const pesos = (n: number | string) => new Prisma.Decimal(n)
const alAzar = () => Math.random().toString(36).slice(2, 9)

/** Stripe: cada liga con su estado. Como el de verdad, la misma llave devuelve la misma liga. */
const ligas = new Map<string, { status: 'PENDING' | 'PAID' | 'EXPIRED'; llave: string }>()
let seq = 0
const direccion = (id: string) => `https://pago.test/${id}`
const nuevaLiga = (llave = `llave-${alAzar()}`) => {
  const id = `cs_d1g_${RUN}_${++seq}`
  ligas.set(id, { status: 'PENDING', llave })
  return id
}
const crearLiga = async (_comercio: unknown, p: { idempotencyKey: string; expiresAt: Date }) => {
  const id = [...ligas].find(([, l]) => l.llave === p.idempotencyKey)?.[0] ?? nuevaLiga(p.idempotencyKey)
  return { id, url: direccion(id), expiresAt: p.expiresAt }
}
const vivas = () => [...ligas].filter(([, l]) => l.status === 'PENDING').map(([id]) => id)

/** Meta: lo que se le pidió mandar. Nada sale: `fetch` va simulado en todo el archivo. */
const meta = jest.fn()
const aceptada = async () => ({ ok: true, json: async () => ({ messages: [{ id: 'wamid.D1' }] }) })
const mensajes = () =>
  meta.mock.calls.map(([, o]) => JSON.parse(o.body)).map(m => ({ a: m.to, plantilla: m.template.name, dice: textos(m) }))
const textos = (m: any) => m.template.components[0].parameters.map((x: { text: string }) => x.text)
/** Teléfonos de prueba, uno por clienta. */
let tel = 0
const telefono = () => `55123400${String(++tel).padStart(2, '0')}`

describe('D1 · pagar el anticipo que pidió el personal (integration, real DB)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let staffId: string | undefined
  let customerId: string
  let corteId: string
  let merchantId: string
  let server: Server
  const slug = `itest-d1g-${RUN}`

  const cita = (extra: Partial<Prisma.ReservationUncheckedCreateInput> = {}) =>
    prisma.reservation.create({
      data: {
        venueId: venueId!,
        customerId,
        confirmationCode: `ITEST-D1G-${RUN}-${alAzar().toUpperCase()}`,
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
  const pedida = (extra: Partial<Prisma.ReservationUncheckedCreateInput> = {}) =>
    cita({ depositAmount: pesos(300), depositStatus: 'PENDING', depositRequestedAt: new Date(), ...extra })
  const conLiga = (status: 'PENDING' | 'PAID' | 'EXPIRED' = 'PENDING') => {
    const checkoutSessionId = nuevaLiga()
    ligas.get(checkoutSessionId)!.status = status
    return { checkoutSessionId, ecommerceMerchantId: merchantId }
  }
  const leer = (id: string) => prisma.reservation.findUniqueOrThrow({ where: { id } })
  const otroImporte = async (id: string) => {
    const otra = { depositAmount: pesos(200), depositRequestedAt: new Date(Date.now() + 1), checkoutSessionId: null }
    await prisma.reservation.update({ where: { id }, data: otra })
  }
  const abrirCuenta = (reservationId: string, db: Prisma.TransactionClient = prisma) =>
    db.order.create({
      data: {
        venueId: venueId!,
        reservationId,
        orderNumber: `D1G-${alAzar()}`,
        subtotal: pesos(350),
        taxAmount: pesos(0),
        total: pesos(350),
      },
    })

  /** Cada petición, de una visitante distinta: el tope de intentos por IP no es lo que se prueba. */
  const ruta = (cancelSecret: string) => `/api/v1/public/venues/${slug}/reservations/${cancelSecret}`
  let visitante = 0
  const ip = () => `10.${++visitante >> 8}.${visitante & 255}.1`
  const pagar = async (cancelSecret: string, cuerpo: object = {}) => {
    const r = await request(server)
      .post(`${ruta(cancelSecret)}/deposit/checkout`)
      .set('CF-Connecting-IP', ip())
      .send(cuerpo)
    return { status: r.status, body: r.body }
  }
  /** Por la ruta real, como el panel. */
  const panel = (metodo: 'post' | 'put' | 'delete', ruta: string, o: { cuerpo?: object; llave?: string } = {}) => {
    const token = jwt.sign({ sub: staffId, orgId, venueId, role: 'OWNER' }, process.env.ACCESS_TOKEN_SECRET as string, {
      expiresIn: '15m',
    })
    const req = request(server)[metodo](`/api/v1/dashboard/venues/${venueId}/reservations/${ruta}`).set('Authorization', `Bearer ${token}`)
    if (o.llave) req.set('Idempotency-Key', o.llave)
    return req.send(o.cuerpo)
  }
  const ficha = async (phone: string | null = telefono()) => (await prisma.customer.create({ data: { venueId: venueId!, phone } })).id
  /** La bitácora va simulada en toda integración: se cuentan sus llamadas para esta cita. */
  const rastros = (id: string, action: string) =>
    (logAction as jest.Mock).mock.calls.map(c => c[0]).filter(r => r.entityId === id && r.action === action)
  const laPagina = async (cancelSecret: string) =>
    (await request(server).get(ruta(cancelSecret)).set('CF-Connecting-IP', ip()).expect(200)).body
  const llegada = (reservationId: string) =>
    checkInReservationAndOpenOrder({
      reservationId,
      venueId: venueId!,
      actor: { type: 'HUMAN', staffId: staffId! },
      source: 'DASHBOARD',
      now: new Date(),
    })

  /** Stripe tarda en hacer la liga: `llego` avisa que ya se le pidió y `soltar` la entrega. */
  const stripeTarda = () => {
    let soltar!: () => void
    const suelta = new Promise<void>(r => (soltar = r))
    let avisar!: () => void
    const llego = new Promise<void>(r => (avisar = r))
    provider.createCheckoutSession.mockImplementationOnce(async (comercio, p) => {
      avisar()
      await suelta
      return crearLiga(comercio, p)
    })
    return { llego: aTiempo(llego, 10_000, 'no se le pidió la liga a Stripe'), soltar }
  }

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: 'ITEST D1G Org', email: `itest-d1g-${RUN}@test.com`, phone: '5550000000' },
    })
    orgId = org.id
    venueId = (
      await prisma.venue.create({
        data: {
          name: 'ITEST D1G Venue',
          slug,
          organizationId: org.id,
          address: 'X',
          city: 'X',
          state: 'X',
          country: 'MX',
          zipCode: '00000',
          timezone: 'America/Cancun', // no la de la máquina ni la de siempre
        },
      })
    ).id
    // Las reservas en línea, apagadas: su página y su pago abren igual (R4).
    await prisma.reservationSettings.create({ data: { venueId, publicBookingEnabled: false } })
    staffId = (
      await prisma.staff.create({
        data: {
          email: `itest-d1g-${RUN}@example.test`,
          firstName: 'Recepción',
          lastName: 'D1',
          organizations: { create: { organizationId: org.id, role: 'OWNER', isPrimary: true, isActive: true } },
          venues: { create: { venueId, role: 'OWNER' } },
        },
      })
    ).id
    const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Servicios', slug: `d1g-${RUN}` } })
    corteId = (
      await prisma.product.create({
        data: {
          venueId,
          sku: `D1G-${RUN}`,
          name: 'Corte',
          type: 'APPOINTMENTS_SERVICE',
          duration: 60,
          categoryId: categoria.id,
          price: pesos(350),
        },
      })
    ).id
    customerId = (await prisma.customer.create({ data: { venueId, firstName: 'Ana', email: `ana-${RUN}@example.test` } })).id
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
          contactEmail: `itest-d1g-${RUN}@example.test`,
          publicKey: `pk_test_d1g_${RUN}`,
          secretKeyHash: `hash-d1g-${RUN}`,
          providerId,
          providerCredentials: {},
          chargesEnabled: true,
          platformFeeBps: 100,
        },
      })
    ).id
    process.env.WHATSAPP_PHONE_NUMBER_ID = 'id-de-prueba'
    process.env.WHATSAPP_ACCESS_TOKEN = 'llave-de-prueba'
    jest.spyOn(global, 'fetch').mockImplementation(meta)
    server = app.listen(0, '127.0.0.1')
    await new Promise<void>(listo => server.once('listening', () => listo()))
  })

  beforeEach(() => {
    ligas.clear()
    plazos.length = 0
    apurar = false
    avisarCitaConfirmada.mockReset()
    meta.mockReset().mockImplementation(aceptada)
    provider.createCheckoutSession.mockReset().mockImplementation(crearLiga)
    provider.getPaymentStatus.mockReset().mockImplementation(async (_comercio, id: string) => {
      const { status } = ligas.get(id)!
      const pagado = status === 'PAID'
      return { status, pagado, paymentIntentId: pagado ? `pi_${id}` : undefined, url: status === 'PENDING' ? direccion(id) : undefined }
    })
    provider.expireAuthorizationCheckout.mockReset().mockImplementation(async (_comercio, id: string) => {
      ligas.get(id)!.status = 'EXPIRED'
    })
  })

  afterAll(async () => {
    if (server) await new Promise<void>(listo => server.close(() => listo()))
    const step = (fn: () => Promise<unknown>) => fn().catch(e => console.warn('no se pudo limpiar', e))
    if (orgId) await step(() => prisma.idempotencyRequest.deleteMany({ where: { organizationId: orgId } }))
    if (venueId) {
      await step(() => prisma.orderItem.deleteMany({ where: { order: { venueId } } }))
      await step(() => prisma.payment.deleteMany({ where: { venueId } }))
      await step(() => prisma.order.deleteMany({ where: { venueId } }))
      await step(() => prisma.activityLog.deleteMany({ where: { venueId } }))
      await step(() => prisma.reservation.deleteMany({ where: { venueId } }))
      await step(() => prisma.classSession.deleteMany({ where: { venueId } }))
      await step(() => prisma.ecommerceMerchant.deleteMany({ where: { venueId } }))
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

  describe('pagar', () => {
    it('sin liga: hace una de 60 minutos con la comisión y los datos de siempre, y la guarda con su comercio', async () => {
      const { id, cancelSecret, confirmationCode } = await pedida({ guestEmail: 'otra@example.test' })

      const r = await pagar(cancelSecret, {
        successUrl: 'https://book.avoqado.io/negocio?manage=abc',
        cancelUrl: 'https://sitio-ajeno.example/robar',
      })

      const guardada = await leer(id)
      expect(r).toEqual({ status: 200, body: { checkoutUrl: direccion(guardada.checkoutSessionId!) } })
      expect(guardada).toMatchObject({ ecommerceMerchantId: merchantId, depositStatus: 'PENDING', status: 'CONFIRMED' })
      expect(provider.createCheckoutSession).toHaveBeenCalledTimes(1)
      const [comercio, p] = provider.createCheckoutSession.mock.calls[0]
      expect(comercio.id).toBe(merchantId)
      expect(p).toMatchObject({
        amount: 30_000,
        currency: 'mxn',
        applicationFeeAmount: 348, // 1 % + IVA
        customerEmail: `ana-${RUN}@example.test`, // el de su ficha, no el de la cita (R12)
        metadata: { type: 'reservation_deposit', reservationId: id, venueId, confirmationCode },
        paymentMethodTypes: ['card'],
      })
      expect(p.successUrl).toMatch(/^https:\/\/book\.avoqado\.io\/negocio\?manage=abc&payment=success/)
      expect(p.cancelUrl).toMatch(/^https:\/\/book\.avoqado\.io\/negocio\?manage=abc&payment=cancelled/)
      const minutos = (p.expiresAt.getTime() - Date.now()) / 60_000
      expect(minutos).toBeGreaterThan(58)
      expect(minutos).toBeLessThanOrEqual(60)
    })

    it.each([
      ['sin dirección de regreso', {}],
      ['con una vacía', { successUrl: '', cancelUrl: '' }],
      ['con una de un sitio ajeno', { successUrl: 'https://sitio-ajeno.example/robar' }],
    ])('%s vuelve a su cita, y un correo mal escrito no impide pagar', async (_caso, cuerpo) => {
      const { cancelSecret } = await pedida({ customerId: null, guestEmail: 'no es un correo' })
      expect((await pagar(cancelSecret, cuerpo)).status).toBe(200)
      const p = provider.createCheckoutSession.mock.calls[0][1]
      for (const regreso of [p.successUrl, p.cancelUrl]) expect(new URL(regreso).searchParams.get('manage')).toBe(cancelSecret)
      expect(p.customerEmail).toBeUndefined()
    })

    it('con la liga todavía abierta: entrega la misma, preguntándole al comercio que la hizo, y no crea otra', async () => {
      const liga = conLiga()
      const { id, cancelSecret } = await pedida(liga)

      expect(await pagar(cancelSecret)).toEqual({ status: 200, body: { checkoutUrl: direccion(liga.checkoutSessionId) } })
      expect(provider.getPaymentStatus.mock.calls[0][0].id).toBe(merchantId)
      expect(plazos).toEqual([5_000])
      expect(provider.createCheckoutSession).not.toHaveBeenCalled()
      expect((await leer(id)).checkoutSessionId).toBe(liga.checkoutSessionId)
    })

    it('vencida, dos veces: cada intento hace otra liga con otra llave', async () => {
      const { id, cancelSecret } = await pedida()
      const direcciones = new Set<string>()
      for (let i = 0; i < 3; i++) {
        const { body } = await pagar(cancelSecret)
        direcciones.add(body.checkoutUrl)
        const { checkoutSessionId } = await leer(id)
        expect(body.checkoutUrl).toBe(direccion(checkoutSessionId!))
        expect(vivas()).toEqual([checkoutSessionId])
        ligas.get(checkoutSessionId!)!.status = 'EXPIRED' // dos horas después
      }
      expect(direcciones.size).toBe(3)
      expect(new Set(provider.createCheckoutSession.mock.calls.map(([, p]) => p.idempotencyKey)).size).toBe(3)
    })

    it('ya pagada y sin registrar: queda pagada y confirmada, avisa una vez y no crea; el aviso repetido no cambia nada', async () => {
      const liga = conLiga('PAID')
      const { id, cancelSecret } = await pedida({ ...liga, status: 'PENDING' })

      expect(await pagar(cancelSecret)).toEqual({ status: 200, body: { paid: true } })
      const pagada = await leer(id)
      expect(pagada).toMatchObject({ status: 'CONFIRMED', depositStatus: 'PAID', depositProcessorRef: `pi_${liga.checkoutSessionId}` })

      // El aviso de Stripe llega después, y ella vuelve a tocar «Pagar».
      await processStripeConnectWebhookEvent({
        id: `evt_d1g_${RUN}_${alAzar()}`,
        type: 'checkout.session.completed',
        livemode: false,
        data: { id: liga.checkoutSessionId, payment_status: 'paid', payment_intent: `pi_${liga.checkoutSessionId}` },
      })
      expect(await pagar(cancelSecret)).toEqual({ status: 200, body: { paid: true } })
      expect(await leer(id)).toEqual(pagada)
      expect(avisarCitaConfirmada).toHaveBeenCalledTimes(1)
      expect(provider.createCheckoutSession).not.toHaveBeenCalled()
    })

    describe('Stripe no dice cómo va la liga guardada: «Intenta de nuevo», sin crear ni escribir nada', () => {
      it.each<[string, () => void]>([
        ['no contesta', () => ((apurar = true), provider.getPaymentStatus.mockReturnValue(new Promise(() => undefined)))],
        ['contesta un error', () => provider.getPaymentStatus.mockRejectedValue(new Error('caído'))],
        ['completa pero sin pagar', () => provider.getPaymentStatus.mockResolvedValue({ status: 'PAID', pagado: false })],
        ['abierta pero sin dirección', () => provider.getPaymentStatus.mockResolvedValue({ status: 'PENDING', pagado: false })],
      ])('%s', async (_caso, preparar) => {
        const { id, cancelSecret } = await pedida(conLiga())
        const antes = await leer(id)
        preparar()

        const r = await pagar(cancelSecret)

        expect(r.status).toBe(503)
        expect(r.body).toMatchObject({
          message: 'No pudimos abrir el pago. Intenta de nuevo en un momento.',
          code: 'DEPOSIT_LINK_UNAVAILABLE',
        })
        expect(provider.createCheckoutSession).not.toHaveBeenCalled()
        expect(await leer(id)).toEqual(antes)
      })
    })

    it('con liga guardada y su comercio borrado: «Intenta de nuevo», y queda en el log para que alguien lo vea', async () => {
      const { id, cancelSecret } = await pedida({ checkoutSessionId: nuevaLiga() })
      expect((await pagar(cancelSecret)).body.code).toBe('DEPOSIT_LINK_UNAVAILABLE')
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('sin comercio'), expect.objectContaining({ reservationId: id }))
      expect(provider.createCheckoutSession).not.toHaveBeenCalled()
    })

    it('Stripe falla al hacer la liga: «Intenta de nuevo», no guarda nada, y el siguiente toque la hace', async () => {
      const { id, cancelSecret } = await pedida()
      provider.createCheckoutSession.mockRejectedValueOnce(new Error('caído'))
      expect((await pagar(cancelSecret)).body.code).toBe('DEPOSIT_LINK_UNAVAILABLE')
      expect((await leer(id)).checkoutSessionId).toBeNull()
      expect((await pagar(cancelSecret)).status).toBe(200)
    })

    it('Stripe tarda más que el tope y la liga nace después: se vence en cuanto llega, y nadie la recibió', async () => {
      const { id, cancelSecret } = await pedida()
      const stripe = stripeTarda()
      const vencida = new Promise<string>(listo =>
        provider.expireAuthorizationCheckout.mockImplementationOnce(async (_comercio, sesion: string) => {
          ligas.get(sesion)!.status = 'EXPIRED'
          listo(sesion)
        }),
      )
      apurar = true
      expect((await pagar(cancelSecret)).body.code).toBe('DEPOSIT_LINK_UNAVAILABLE')
      expect(plazos).toEqual([10_000])
      stripe.soltar()

      expect(ligas.has(await aTiempo(vencida, 5_000, 'la liga tardía se quedó viva'))).toBe(true)
      expect(vivas()).toEqual([])
      expect((await leer(id)).checkoutSessionId).toBeNull()
    })

    it('la base falla al guardar la liga: se vence, y el siguiente toque hace otra', async () => {
      const { id, cancelSecret } = await pedida()
      const falla = jest.spyOn(prisma, '$transaction').mockRejectedValueOnce(new Error('caída'))
      const r = await pagar(cancelSecret).finally(() => falla.mockRestore())
      expect(r).toMatchObject({ status: 503, body: { code: 'DEPOSIT_LINK_UNAVAILABLE' } })
      expect(ligas.size).toBe(1)
      expect(vivas()).toEqual([])
      expect((await leer(id)).checkoutSessionId).toBeNull()
      expect((await pagar(cancelSecret)).status).toBe(200)
    })

    it.each<[string, string, () => Promise<{ cancelSecret: string }>]>([
      ['CANCELLED', 'cancelada', () => pedida({ ...conLiga(), status: 'CANCELLED' })],
      ['ENDED', 'ya terminó', () => pedida({ ...conLiga(), endsAt: new Date(Date.now() - 1000) })],
      ['NOT_REQUESTED', 'el depósito es de una reserva en línea', () => pedida({ ...conLiga(), depositRequestedAt: null })],
      ['ABOVE_TOTAL', 'el importe ya no cabe', () => pedida({ ...conLiga(), depositAmount: pesos('350.01') })],
    ])('%s: %s: lo rechaza con el motivo de la página y no toca Stripe', async (motivo, _caso, crear) => {
      const { cancelSecret } = await crear()
      const r = await pagar(cancelSecret)
      expect(r.status).toBe(409)
      expect(r.body).toMatchObject({ code: 'DEPOSIT_NOT_PAYABLE', details: { motivo } })
      expect(r.body.message).not.toMatch(/stripe/i)
      expect((await laPagina(cancelSecret)).depositPayable).toEqual({ ok: false, motivo })
      expect(provider.getPaymentStatus).not.toHaveBeenCalled()
      expect(provider.createCheckoutSession).not.toHaveBeenCalled()
    })

    it('ONLINE_CHARGES_OFF: con los cobros en línea apagados no entrega ni la liga que seguía abierta', async () => {
      const { cancelSecret } = await pedida(conLiga())
      await prisma.ecommerceMerchant.update({ where: { id: merchantId }, data: { chargesEnabled: false } })
      try {
        expect((await pagar(cancelSecret)).body).toMatchObject({ details: { motivo: 'ONLINE_CHARGES_OFF' } })
      } finally {
        await prisma.ecommerceMerchant.update({ where: { id: merchantId }, data: { chargesEnabled: true } })
      }
    })

    it('con su cuenta ya abierta o ya cobrada: le dice que la tiene el negocio', async () => {
      const { id, cancelSecret } = await pedida()
      await abrirCuenta(id)
      expect((await pagar(cancelSecret)).body).toMatchObject({
        message: 'El negocio ya tiene la cuenta de tu cita: si falta algo, lo pagas ahí.',
        details: { motivo: 'HAS_BILL' },
      })
    })

    it('una cita que no existe: 404', async () => {
      expect(await pagar(randomUUID())).toMatchObject({ status: 404, body: { message: 'Reservación no encontrada' } })
    })
  })

  describe('mandar la liga por WhatsApp', () => {
    // Sábado 5 de enero de 2030, 17:00 en el negocio.
    const SABADO = { startsAt: new Date('2030-01-05T22:00:00Z'), endsAt: new Date('2030-01-05T23:00:00Z') }

    it('al pedir: sale después de guardar, al teléfono de su ficha, con la hora del negocio, y queda cuándo salió y quién la mandó', async () => {
      const tope = jest.spyOn(AbortSignal, 'timeout')
      const phone = telefono()
      const { id, cancelSecret, confirmationCode } = await cita({ ...SABADO, customerId: await ficha(phone), guestPhone: telefono() })
      let alMandar: unknown
      meta.mockImplementation(async () => {
        alMandar = (await leer(id)).depositStatus
        return aceptada()
      })

      const r = await panel('post', `${id}/deposit-request`, { cuerpo: { amount: 300, sendWhatsApp: true } }).expect(200)

      expect(alMandar).toBe('PENDING')
      expect(mensajes()).toEqual([
        {
          a: `52${phone}`,
          plantilla: 'payment_link_share',
          dice: [
            'ITEST D1G Venue',
            'Anticipo de tu cita del sáb 5 ene, 17:00 — $300',
            `https://book.avoqado.io/${slug}?manage=${cancelSecret}`,
          ],
        },
      ])
      expect(tope.mock.calls).toEqual([[10_000]])
      tope.mockRestore()
      const { depositLinkSentAt } = await leer(id)
      expect(depositLinkSentAt).toBeInstanceOf(Date)
      expect(r.body).toMatchObject({ whatsapp: 'SENT', reservation: { id, depositLinkSentAt: depositLinkSentAt!.toISOString() } })
      expect(rastros(id, 'RESERVATION_DEPOSIT_LINK_SENT')).toEqual([
        { staffId, venueId, action: 'RESERVATION_DEPOSIT_LINK_SENT', entity: 'Reservation', entityId: id, data: { confirmationCode } },
      ])
    })

    /** Meta no contesta y se cumple el tope: el reloj es `AbortSignal.timeout`, y aquí se adelanta. */
    const seCumpleElTope = () => {
      const reloj = new AbortController()
      jest.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(reloj.signal)
      meta.mockImplementation(
        (_url, { signal }) =>
          new Promise((_, no) => {
            signal.addEventListener('abort', () => no(signal.reason))
            reloj.abort(new DOMException('pasaron 10 s', 'TimeoutError'))
          }),
      )
    }
    it.each<[string, () => void]>([
      ['Meta la rechaza', () => meta.mockResolvedValue({ ok: false, status: 400, json: async () => ({ error: { message: 'no' } }) })],
      ['Meta no contesta en 10 s', seCumpleElTope],
      ['no hay red', () => meta.mockRejectedValue(new Error('sin red'))],
    ])('%s: el anticipo queda pedido y dice que no salió', async (_caso, preparar) => {
      const { id } = await cita({ customerId: await ficha() })
      preparar()

      const r = await panel('post', `${id}/deposit-request`, { cuerpo: { amount: 300, sendWhatsApp: true } }).expect(200)

      expect(r.body.whatsapp).toBe('FAILED')
      expect(await leer(id)).toMatchObject({ depositStatus: 'PENDING', depositLinkSentAt: null })
      expect(rastros(id, 'RESERVATION_DEPOSIT_LINK_SENT')).toEqual([])
    })

    it('sin teléfono en su ficha usa el que dio en la cita; sin ninguno, no hay a quién', async () => {
      const guestPhone = telefono()
      const conUno = await pedida({ customerId: await ficha(null), guestPhone })
      const sinNinguno = await pedida({ customerId: await ficha(null) })

      expect((await panel('post', `${conUno.id}/deposit-request/send`).expect(200)).body.whatsapp).toBe('SENT')
      expect((await panel('post', `${sinNinguno.id}/deposit-request/send`).expect(200)).body.whatsapp).toBe('NO_PHONE')

      expect(mensajes().map(m => m.a)).toEqual([`52${guestPhone}`])
      expect((await leer(sinNinguno.id)).depositLinkSentAt).toBeNull()
    })

    it('la misma Idempotency-Key dos veces, al pedir y al reenviar: un solo mensaje cada vez', async () => {
      const { id } = await cita({ customerId: await ficha() })
      const dosVeces = async (ruta: string, cuerpo?: object) => {
        const una = await panel('post', ruta, { cuerpo, llave: `k-${id}` }).expect(200)
        const otra = await panel('post', ruta, { cuerpo, llave: `k-${id}` }).expect(200)
        expect(otra.body).toEqual(una.body)
        expect(una.body.whatsapp).toBe('SENT')
      }

      await dosVeces(`${id}/deposit-request`, { amount: 300, sendWhatsApp: true })
      expect(meta).toHaveBeenCalledTimes(1)
      pasaUnMinuto()
      await dosVeces(`${id}/deposit-request/send`)
      expect(meta).toHaveBeenCalledTimes(2)
    })

    /** Pasa el minuto en que no sale otra igual. */
    let relojes: jest.SpyInstance
    beforeEach(() => (relojes = jest.spyOn(global, 'setTimeout')))
    afterEach(() => relojes.mockRestore())
    const pasaUnMinuto = () => relojes.mock.calls.filter(([, ms]) => ms === 60_000).forEach(([olvidar]) => olvidar())

    it.each<[string, () => unknown, string]>([
      ['sale', aceptada, 'SENT'],
      ['la rechaza', () => ({ ok: false, status: 400, json: async () => ({ error: { message: 'no' } }) }), 'FAILED'],
    ])(
      'D23 · vuelven a entrar a la cita y la mandan mientras WhatsApp contesta, y %s: un solo mensaje y el mismo resultado',
      async (_caso, contesta, dice) => {
        const { id } = await cita({ customerId: await ficha() })
        const mandar = () => panel('post', `${id}/deposit-request/send`).expect(200)
        let otras!: Promise<unknown[]>
        meta.mockImplementationOnce(async () => {
          otras = Promise.all([mandar(), mandar()])
          await new Promise(listo => setTimeout(listo, 400))
          expect((await leer(id)).depositLinkSentAt).toBeNull() // «Enviada» sólo cuando WhatsApp la aceptó
          return contesta()
        })

        const r = await panel('post', `${id}/deposit-request`, { cuerpo: { amount: 300, sendWhatsApp: true } }).expect(200)

        expect(r.body.whatsapp).toBe(dice)
        expect((await otras).map((o: any) => o.body.whatsapp)).toEqual([dice, dice])
        expect(meta).toHaveBeenCalledTimes(1)
        expect(rastros(id, 'RESERVATION_DEPOSIT_LINK_SENT')).toHaveLength(dice === 'SENT' ? 1 : 0)
        expect((await leer(id)).depositLinkSentAt === null).toBe(dice === 'FAILED')
      },
    )

    it('D23 · ya salió: antes de un minuto no sale otra; después, sí. Si no salió, el siguiente toque la manda', async () => {
      const { id } = await pedida({ customerId: await ficha() })
      const mandar = async () => (await panel('post', `${id}/deposit-request/send`).expect(200)).body.whatsapp
      meta.mockRejectedValueOnce(new Error('sin red'))
      expect(await mandar()).toBe('FAILED')
      expect(await Promise.all([mandar(), mandar(), mandar()])).toEqual(['SENT', 'SENT', 'SENT'])
      expect(await mandar()).toBe('SENT')
      expect(meta).toHaveBeenCalledTimes(2)
      pasaUnMinuto()
      expect(await mandar()).toBe('SENT')
      expect(meta).toHaveBeenCalledTimes(3)
    })

    it('D23 · otra caja leyó la cita antes de que saliera, y esa lectura contesta después: un solo mensaje', async () => {
      const { id: reservationId } = await pedida({ customerId: await ficha() })
      const manda = () => mandarLigaDelAnticipo({ venueId: venueId!, reservationId, staffId: staffId! })
      const deVerdad = prisma.reservation.findFirst.bind(prisma.reservation)
      let otra!: ReturnType<typeof manda>
      meta.mockImplementationOnce(async () => {
        const lectura = jest
          .spyOn(prisma.reservation, 'findFirst')
          .mockImplementationOnce(((q: any) => deVerdad(q).then(vieja => una.then(() => vieja))) as any)
        otra = manda()
        lectura.mockRestore()
        return aceptada()
      })
      const una = manda()
      expect([await una, await otra]).toEqual(['SENT', 'SENT'])
      expect(meta).toHaveBeenCalledTimes(1)
    })

    it('D23 · le agregan la lada al mismo teléfono: sigue siendo el mismo, y no sale otra', async () => {
      const guestPhone = telefono()
      const { id } = await pedida({ customerId: null, guestPhone })
      const mandar = () => panel('post', `${id}/deposit-request/send`).expect(200)
      await mandar()
      await panel('put', id, { cuerpo: { guestPhone: `+52 1 ${guestPhone}` } }).expect(200)
      expect((await mandar()).body.whatsapp).toBe('SENT')
      expect(meta).toHaveBeenCalledTimes(1)
    })

    it('D23 · le agregan la lada mientras sale: la liga llegó a ese teléfono, y la cita dice que se envió', async () => {
      const guestPhone = telefono()
      const { id } = await pedida({ customerId: null, guestPhone })
      meta.mockImplementationOnce(async () => {
        await panel('put', id, { cuerpo: { guestPhone: `+52${guestPhone}` } }).expect(200)
        return aceptada()
      })
      const { body } = await panel('post', `${id}/deposit-request/send`).expect(200)
      expect(body).toMatchObject({
        whatsapp: 'SENT',
        reservation: { guestPhone: `+52${guestPhone}`, depositLinkSentAt: expect.any(String) },
      })
    })

    it('D23 · el minuto cuenta desde que WhatsApp la aceptó, no desde que se terminó de anotar', async () => {
      const { id } = await pedida({ customerId: await ficha() })
      const mandar = () => mandarLigaDelAnticipo({ venueId: venueId!, reservationId: id, staffId: staffId! })
      const guarda = prisma.$transaction.bind(prisma)
      let termina!: () => void
      const tarda = new Promise<void>(listo => (termina = listo))
      let empezo!: () => void
      const anotando = new Promise<void>(listo => (empezo = listo))
      const base = jest.spyOn(prisma, '$transaction').mockImplementationOnce(((f: any) => (empezo(), tarda.then(() => guarda(f)))) as any)
      const una = mandar()
      await anotando
      base.mockRestore()
      pasaUnMinuto()
      expect(await mandar()).toBe('SENT')
      expect(meta).toHaveBeenCalledTimes(2)
      termina()
      expect(await una).toBe('SENT')
    })

    it('D23 · contesta cómo quedó la cita: con su hora si ese teléfono la recibió, y sin ella si lo corrigieron mientras salía', async () => {
      const { id, customerId: suFicha } = await pedida({ customerId: await ficha() })
      const nuevo = telefono()
      meta.mockImplementationOnce(async () => {
        await updateCustomer(venueId!, suFicha!, { phone: nuevo }, staffId)
        return aceptada()
      })
      const mandar = async () => (await panel('post', `${id}/deposit-request/send`).expect(200)).body
      expect(await mandar()).toMatchObject({ whatsapp: 'SENT', reservation: { depositLinkSentAt: null, customer: { phone: nuevo } } })
      expect((await mandar()).reservation).toMatchObject({ id, depositLinkSentAt: expect.any(String), updatedAt: expect.any(String) })
    })

    it('reenviar y que esta vez no salga no borra cuándo salió la anterior', async () => {
      const antes = new Date(Date.now() - HORA)
      const { id } = await pedida({ customerId: await ficha(), depositLinkSentAt: antes })
      meta.mockRejectedValue(new Error('sin red'))
      expect((await panel('post', `${id}/deposit-request/send`).expect(200)).body.whatsapp).toBe('FAILED')
      expect((await leer(id)).depositLinkSentAt).toEqual(antes)
    })

    it('Meta la aceptó y la base no guardó la hora: dice que salió', async () => {
      const { id } = await pedida({ customerId: await ficha() })
      const falla = jest.spyOn(prisma, '$transaction').mockRejectedValueOnce(new Error('la base no contestó'))
      const r = await panel('post', `${id}/deposit-request/send`)
      falla.mockRestore()
      expect(r).toMatchObject({ status: 200, body: { whatsapp: 'SENT' } })
    })

    it.each<[string, (id: string) => Promise<unknown>]>([
      ['piden otro importe', id => otroImporte(id)],
      ['lo paga', id => prisma.reservation.update({ where: { id }, data: { depositStatus: 'PAID' } })],
    ])('D23 · %s entre que se revisa y se manda: 409, sin mandar lo que nadie vio', async (_caso, cambia) => {
      const { id } = await pedida({ customerId: await ficha() })
      // La cuenta se busca al revisar si todavía se puede pagar: ahí, en medio, cambia.
      const deVerdad = prisma.order.findFirst.bind(prisma.order)
      const enMedio = jest.spyOn(prisma.order, 'findFirst').mockImplementationOnce(((q: any) => cambia(id).then(() => deVerdad(q))) as any)
      const r = await panel('post', `${id}/deposit-request/send`)
      expect(enMedio).toHaveBeenCalled()
      enMedio.mockRestore()
      expect(r).toMatchObject({ status: 409, body: { code: 'DEPOSIT_REQUEST_CHANGED' } })
      expect(meta).not.toHaveBeenCalled()
    })

    it('D23 · la pantalla enseñaba otro anticipo: 409 y no manda nada; con el suyo, sí', async () => {
      const { id, depositRequestedAt } = await pedida({ customerId: await ficha() })
      await otroImporte(id)
      const mandar = (expectedRequestedAt: unknown) => panel('post', `${id}/deposit-request/send`, { cuerpo: { expectedRequestedAt } })
      expect((await mandar(depositRequestedAt).expect(409)).body).toMatchObject({
        code: 'DEPOSIT_REQUEST_CHANGED',
        message: 'El anticipo cambió. Revísalo antes de seguir.',
      })
      await mandar('ayer').expect(400)
      expect(meta).not.toHaveBeenCalled()
      expect((await mandar((await leer(id)).depositRequestedAt).expect(200)).body.whatsapp).toBe('SENT')
    })

    it.each<[string, Partial<Prisma.ReservationUncheckedCreateInput>, string, string]>([
      ['cancelada', { status: 'CANCELLED' }, 'CANCELLED', 'la cita ya está cancelada'],
      ['con «Llegó»', { status: 'CHECKED_IN' }, 'ARRIVED', 'la cita ya está marcada como «Llegó»'],
      ['ya pagado', { depositStatus: 'PAID' }, 'ALREADY_PAID', 'el cliente ya lo pagó'],
      ['mayor que la cita', { depositAmount: pesos(351) }, 'ABOVE_TOTAL', 'el anticipo es mayor que lo que cobra la cita'],
      ['depósito de una reserva en línea', { depositRequestedAt: null }, 'NOT_REQUESTED', 'no tiene un anticipo por pagar'],
    ])('reenviar uno que ya no se puede pagar (%s): 409 con su motivo, dicho para el personal', async (_caso, extra, motivo, porque) => {
      const { id } = await pedida({ customerId: await ficha(), ...extra })
      const r = await panel('post', `${id}/deposit-request/send`).expect(409)
      expect(r.body).toMatchObject({ code: 'DEPOSIT_NOT_PAYABLE', details: { motivo }, message: `No se puede mandar la liga: ${porque}.` })
      expect(meta).not.toHaveBeenCalled()
      expect((await leer(id)).depositLinkSentAt).toBeNull()
    })

    it('una cita que no es de este negocio: 404 y no manda nada', async () => {
      await panel('post', 'no-existe/deposit-request/send').expect(404)
      expect(meta).not.toHaveBeenCalled()
    })

    describe('«Enviada» nunca habla de otro número ni de otro anticipo', () => {
      const conOtroTelefono = (id: string, guestPhone: string) => panel('put', id, { cuerpo: { guestPhone } }).expect(200)
      const otraFicha = async (id: string, phone: string) => updateCustomer(venueId!, (await leer(id)).customerId!, { phone }, staffId)

      it.each<[string, (id: string) => Promise<unknown>]>([
        ['corrigen el teléfono de la cita', id => conOtroTelefono(id, telefono())], // sin ficha: con ella, manda el de la ficha
        ['corrigen el teléfono de su ficha', id => otraFicha(id, telefono())],
        ['piden otro importe', id => otroImporte(id)],
      ])('%s mientras Meta contesta: no guarda que salió', async (caso, accion) => {
        const { id } = await pedida(
          caso.endsWith('de la cita') ? { customerId: null, guestPhone: telefono() } : { customerId: await ficha() },
        )
        meta.mockImplementation(async () => {
          await accion(id)
          return aceptada()
        })
        expect((await panel('post', `${id}/deposit-request/send`).expect(200)).body.whatsapp).toBe('SENT')
        expect((await leer(id)).depositLinkSentAt).toBeNull()
      })

      it('D23 · sale mientras se guarda el teléfono corregido: no guarda que salió, y volver a mandarla sí llega al nuevo', async () => {
        const [viejo, nuevo] = [telefono(), telefono()]
        const { id, customerId: suFicha } = await pedida({ customerId: await ficha(viejo) })
        let corrige!: Promise<unknown>
        meta.mockImplementationOnce(async () => {
          // `updateCustomer` ya buscó qué ligas olvidar y todavía no termina.
          await new Promise<void>(yaBusco => {
            corrige = prisma.$transaction(async tx => {
              await tx.$queryRaw`SELECT 1 FROM "Customer" WHERE "id" = ${suFicha} FOR NO KEY UPDATE`
              await olvidarLigasEnviadas(tx, { venueId: venueId!, customerId: suFicha! })
              yaBusco()
              await new Promise(listo => setTimeout(listo, 400))
              await tx.customer.update({ where: { id: suFicha! }, data: { phone: nuevo } })
            })
          })
          return aceptada()
        })
        await panel('post', `${id}/deposit-request/send`).expect(200)
        await corrige
        expect((await leer(id)).depositLinkSentAt).toBeNull()
        await panel('post', `${id}/deposit-request/send`).expect(200)
        expect(mensajes().map(m => m.a)).toEqual([`52${viejo}`, `52${nuevo}`])
        expect((await leer(id)).depositLinkSentAt).not.toBeNull()
      })

      it('D23 · dos personas corrigen su ficha a la vez y la liga sale entre las dos: gana el último teléfono, y a ése no se le envió', async () => {
        const [viejo, nuevo] = [telefono(), telefono()]
        const { id, customerId: suFicha } = await pedida({ customerId: await ficha(viejo) })
        const guarda = prisma.$transaction.bind(prisma)
        let sigue!: () => void
        const espera = new Promise<void>(listo => (sigue = listo))
        let leyo!: () => void
        const yaLeyo = new Promise<void>(listo => (leyo = listo))
        const base = jest
          .spyOn(prisma, '$transaction')
          .mockImplementationOnce(((f: any, o: any) => (leyo(), espera.then(() => guarda(f, o)))) as any)
        const una = updateCustomer(venueId!, suFicha!, { phone: `+52${viejo}` }, staffId)
        await yaLeyo
        base.mockRestore()
        await updateCustomer(venueId!, suFicha!, { phone: nuevo }, staffId)
        await panel('post', `${id}/deposit-request/send`).expect(200)
        expect((await leer(id)).depositLinkSentAt).not.toBeNull()
        sigue()
        await una
        expect((await leer(id)).depositLinkSentAt).toBeNull()
      })

      // hz:01434b10:D5: el cuerpo de «Continuar como invitado» en las apps ya instaladas: su JSON omite los nulos, no manda `customerId`.
      it('la app vieja la pasa a invitado con otra persona: no se guarda, y su liga sigue siendo de ella', async () => {
        const depositLinkSentAt = new Date(Date.now() - HORA)
        const { id } = await pedida({ customerId: await ficha(), depositLinkSentAt })
        const antes = await leer(id)
        const { body } = await panel('put', id, {
          cuerpo: { guestName: 'Beto', guestPhone: telefono(), partySize: antes.partySize },
        }).expect(400)
        expect(body.code).toBe('RESERVATION_CUSTOMER_LOCKED')
        expect(await leer(id)).toEqual(antes)
      })

      it('le ligan su ficha, con otro teléfono, mientras Meta contesta: no guarda que salió', async () => {
        const { id } = await pedida({ customerId: null, guestPhone: telefono() })
        const suFicha = await ficha()
        meta.mockImplementation(async () => {
          await prisma.reservation.update({ where: { id }, data: { customerId: suFicha } })
          return aceptada()
        })
        await panel('post', `${id}/deposit-request/send`).expect(200)
        expect((await leer(id)).depositLinkSentAt).toBeNull()
      })

      it.each<[string, (id: string, numero: string) => Promise<unknown>, boolean]>([
        ['otro teléfono en la cita', id => conOtroTelefono(id, telefono()), false],
        ['el mismo escrito distinto', (id, numero) => conOtroTelefono(id, `+52 1 ${numero}`), true],
        ['otro correo en la cita', id => panel('put', id, { cuerpo: { guestEmail: 'otra@example.test' } }).expect(200), true],
        ['otro teléfono en su ficha', id => otraFicha(id, telefono()), false],
        ['el de su ficha escrito distinto', (id, numero) => otraFicha(id, `+52 ${numero}`), true],
      ])('ya enviada y después %s', async (_caso, accion, sigue) => {
        const depositLinkSentAt = new Date(Date.now() - HORA)
        const numero = telefono()
        const { id } = await pedida({ customerId: await ficha(numero), guestPhone: numero, depositLinkSentAt })
        await accion(id, numero)
        expect((await leer(id)).depositLinkSentAt).toEqual(sigue ? depositLinkSentAt : null)
      })

      it.each<['PHONE' | 'EMAIL', boolean]>([
        ['PHONE', false],
        ['EMAIL', true],
      ])('ya enviada al teléfono de la cita, y ella entra con otro contacto que su ficha no tenía (%s)', async (tipo, sigue) => {
        const depositLinkSentAt = new Date(Date.now() - HORA)
        const { id, customerId: suFicha } = await pedida({ customerId: await ficha(null), guestPhone: telefono(), depositLinkSentAt })
        const probado =
          tipo === 'PHONE'
            ? ({ tipo, valor: `+52${telefono()}`, metodo: 'WHATSAPP', probadoEn: 1 } as const)
            : ({ tipo, valor: `d1g-${alAzar()}@example.test`, metodo: 'EMAIL_CODE', probadoEn: 1 } as const)
        await withDeadlockRetry(
          async tx => ligarContacto(tx, venueId!, await tx.customer.findUniqueOrThrow({ where: { id: suFicha! } }), probado),
          { etiqueta: 'prueba' },
        )
        expect((await leer(id)).depositLinkSentAt).toEqual(sigue ? depositLinkSentAt : null)
      })
    })
  })

  describe('quitar el anticipo', () => {
    const quitar = (id: string) => panel('delete', `${id}/deposit-request`)
    const SIN_ANTICIPO = {
      depositAmount: null,
      depositStatus: null,
      checkoutSessionId: null,
      ecommerceMerchantId: null,
      depositRequestedAt: null,
      depositLinkSentAt: null,
    }
    /** Stripe ya no la vence: la pagó, ya venció o no se sabe. */
    const noSeDejaVencer = () => provider.expireAuthorizationCheckout.mockRejectedValue(new Error('no se pudo vencer'))
    const avisoDeVencida = (id: string) =>
      processStripeConnectWebhookEvent({
        id: `evt_${id}_${alAzar()}`,
        type: 'checkout.session.expired',
        account: undefined,
        livemode: false,
        data: { id, metadata: { type: 'reservation_deposit' } },
      })

    it('sin liga: la cita sigue igual, sin rastro del anticipo, y queda quién lo quitó y de cuánto era', async () => {
      const { id, cancelSecret, confirmationCode } = await pedida({ depositLinkSentAt: new Date() })

      const r = await quitar(id).expect(200)

      expect(r.body.reservation).toMatchObject({ id, status: 'CONFIRMED', ...SIN_ANTICIPO, depositRequestable: { ok: true } })
      expect(await leer(id)).toMatchObject({ status: 'CONFIRMED', ...SIN_ANTICIPO })
      expect(provider.expireAuthorizationCheckout).not.toHaveBeenCalled()
      expect(rastros(id, 'RESERVATION_DEPOSIT_REQUEST_REMOVED')).toEqual([
        {
          staffId,
          venueId,
          action: 'RESERVATION_DEPOSIT_REQUEST_REMOVED',
          entity: 'Reservation',
          entityId: id,
          data: { confirmationCode, amount: '300.00' },
        },
      ])
      expect((await pagar(cancelSecret)).body).toMatchObject({ details: { motivo: 'NOT_REQUESTED' } })
    })

    it('con la liga abierta: primero la vence, con el comercio que la hizo; el aviso de que venció ya no cambia nada', async () => {
      const liga = conLiga()
      const { id } = await pedida(liga)
      let alVencer: unknown
      provider.expireAuthorizationCheckout.mockImplementationOnce(async (comercio, sesion: string) => {
        alVencer = { comercio: comercio.id, sesion, guardada: (await leer(id)).checkoutSessionId }
        ligas.get(sesion)!.status = 'EXPIRED'
      })

      await quitar(id).expect(200)

      expect(alVencer).toEqual({ comercio: merchantId, sesion: liga.checkoutSessionId, guardada: liga.checkoutSessionId })
      expect(vivas()).toEqual([])
      await avisoDeVencida(liga.checkoutSessionId)
      expect(await leer(id)).toMatchObject({ status: 'CONFIRMED', ...SIN_ANTICIPO })
    })

    it('D23 · la pantalla enseñaba $300 y alguien ya pidió otro de $200: 409 y los $200 siguen, con su liga viva', async () => {
      const { id, depositRequestedAt } = await pedida(conLiga())
      await otroImporte(id)
      const quitarElDe = (cuando: unknown) => panel('delete', `${id}/deposit-request`, { cuerpo: { expectedRequestedAt: cuando } })

      expect((await quitarElDe(depositRequestedAt).expect(409)).body).toMatchObject({ code: 'DEPOSIT_REQUEST_CHANGED' })

      expect(await leer(id)).toMatchObject({ depositStatus: 'PENDING', depositAmount: pesos(200) })
      expect(provider.expireAuthorizationCheckout).not.toHaveBeenCalled()
      await quitarElDe('ayer').expect(400)
      await quitarElDe((await leer(id)).depositRequestedAt).expect(200)
      expect(await leer(id)).toMatchObject(SIN_ANTICIPO)
    })

    it('con la liga ya vencida se quita, aunque Stripe no deje vencerla otra vez', async () => {
      const { id } = await pedida(conLiga('EXPIRED'))
      noSeDejaVencer()
      await quitar(id).expect(200)
      expect(await leer(id)).toMatchObject(SIN_ANTICIPO)
    })

    it('ya pagada y sin registrar: la registra y no lo quita', async () => {
      const liga = conLiga('PAID')
      const { id } = await pedida({ ...liga, status: 'PENDING' })
      noSeDejaVencer()

      const r = await quitar(id).expect(409)

      expect(r.body).toMatchObject({ code: 'DEPOSIT_ALREADY_PAID', message: 'El cliente ya lo pagó.' })
      expect(await leer(id)).toMatchObject({ ...liga, status: 'CONFIRMED', depositStatus: 'PAID', depositAmount: pesos(300) })
      expect(rastros(id, 'RESERVATION_DEPOSIT_REQUEST_REMOVED')).toEqual([])
    })

    it.each<[string, () => void]>([
      ['no contesta', () => ((apurar = true), provider.getPaymentStatus.mockReturnValue(new Promise(() => undefined)))],
      ['contesta un error', () => provider.getPaymentStatus.mockRejectedValue(new Error('caído'))],
      ['dice que sigue abierta', () => undefined],
    ])('no se pudo vencer y Stripe %s: no lo quita, y la cita sigue conociendo su liga', async (_caso, preparar) => {
      const liga = conLiga()
      const { id } = await pedida(liga)
      noSeDejaVencer()
      preparar()

      const r = await quitar(id).expect(409)

      expect(r.body).toMatchObject({ code: 'DEPOSIT_LINK_NOT_CLOSED', message: 'No pudimos cerrar la liga. Intenta de nuevo.' })
      expect(await leer(id)).toMatchObject({ ...liga, depositStatus: 'PENDING', depositAmount: pesos(300) })
    })

    it('con liga guardada y su comercio borrado: no lo quita, y queda en el log para que alguien lo vea', async () => {
      const checkoutSessionId = nuevaLiga()
      const { id } = await pedida({ checkoutSessionId })
      expect((await quitar(id).expect(409)).body.code).toBe('DEPOSIT_LINK_NOT_CLOSED')
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('sin comercio'), expect.objectContaining({ reservationId: id }))
      expect(await leer(id)).toMatchObject({ checkoutSessionId, depositStatus: 'PENDING' })
    })

    const NO = 'No se puede quitar el anticipo: '
    const NADA_QUE_QUITAR = 'Esta cita no tiene un anticipo pedido por el negocio que se pueda quitar.'
    it.each<[string, Partial<Prisma.ReservationUncheckedCreateInput>, string, string]>([
      ['depósito de una reserva en línea', { depositRequestedAt: null }, 'DEPOSIT_NOT_REMOVABLE', NADA_QUE_QUITAR],
      ['ya pagado', { depositStatus: 'PAID' }, 'DEPOSIT_ALREADY_PAID', 'El cliente ya lo pagó.'],
      ['pagado y perdido', { depositStatus: 'FORFEITED' }, 'DEPOSIT_ALREADY_PAID', 'El cliente ya lo pagó.'],
      ['ya devuelto', { depositStatus: 'REFUNDED' }, 'DEPOSIT_NOT_REMOVABLE', NADA_QUE_QUITAR],
      ['cita cancelada', { status: 'CANCELLED' }, 'DEPOSIT_NOT_REMOVABLE', `${NO}la cita ya está cancelada.`],
      ['no asistió', { status: 'NO_SHOW' }, 'DEPOSIT_NOT_REMOVABLE', `${NO}la cita está marcada como «No se presentó».`],
      ['cita completada', { status: 'COMPLETED' }, 'DEPOSIT_NOT_REMOVABLE', `${NO}la cita ya está completada.`],
      [
        'la hora ya pasó',
        { startsAt: new Date(Date.now() - 2 * HORA), endsAt: new Date(Date.now() - HORA) },
        'DEPOSIT_NOT_REMOVABLE',
        `${NO}la cita ya terminó.`,
      ],
    ])('%s: lo rechaza con su razón y no toca nada', async (_caso, extra, code, message) => {
      const { id } = await pedida({ ...conLiga(), ...extra })
      const antes = await leer(id)
      expect((await quitar(id).expect(409)).body).toMatchObject({ code, message })
      expect(await leer(id)).toEqual(antes)
      expect(provider.expireAuthorizationCheckout).not.toHaveBeenCalled()
    })

    it('sin anticipo, o una cita que no es de este negocio', async () => {
      const { id } = await cita()
      expect((await quitar(id).expect(409)).body).toMatchObject({
        code: 'DEPOSIT_NOT_REMOVABLE',
        message: NADA_QUE_QUITAR,
      })
      await quitar('no-existe').expect(404)
    })

    it('con «Llegó» todavía se puede quitar', async () => {
      const { id } = await pedida({ ...conLiga(), status: 'CHECKED_IN' })
      await quitar(id).expect(200)
      expect(await leer(id)).toMatchObject({ status: 'CHECKED_IN', ...SIN_ANTICIPO })
      expect(vivas()).toEqual([])
    })

    it('quitado y guardado, pero la ficha no se pudo releer: contesta bien, sin el anticipo', async () => {
      const { id } = await pedida()
      const falla = jest.spyOn(reservas, 'getReservationById').mockRejectedValueOnce(new Error('la base no contestó'))
      const r = await quitar(id)
      falla.mockRestore()
      expect(r).toMatchObject({ status: 200, body: { reservation: { id, ...SIN_ANTICIPO } } })
    })

    it('quitar y pedir otro importe: la liga nueva cobra el nuevo', async () => {
      const { id, cancelSecret } = await pedida(conLiga())
      await quitar(id).expect(200)
      await panel('post', `${id}/deposit-request`, { cuerpo: { amount: 200 } }).expect(200)

      expect((await pagar(cancelSecret)).status).toBe(200)

      expect(provider.createCheckoutSession.mock.calls.map(([, p]) => p.amount)).toEqual([20_000])
      expect(vivas()).toEqual([(await leer(id)).checkoutSessionId])
    })

    describe('dos a la vez: nunca queda una liga viva que la cita no conozca', () => {
      /** Al vencer cada liga guardada, antes de que «Quitar» escriba, pasa `algo`. */
      const alVencer = (algo: (sesion: string) => Promise<unknown>, veces = 1) => {
        for (let i = 0; i < veces; i++)
          provider.expireAuthorizationCheckout.mockImplementationOnce(async (_comercio, sesion: string) => {
            ligas.get(sesion)!.status = 'EXPIRED'
            await algo(sesion)
          })
      }

      it('la CLIENTA abre otra liga mientras se vence la suya: también se vence, y se quita', async () => {
        const { id, cancelSecret } = await pedida(conLiga())
        let suyo: Awaited<ReturnType<typeof pagar>> | undefined
        alVencer(async () => (suyo = await pagar(cancelSecret)))

        await quitar(id).expect(200)

        expect(suyo!.status).toBe(200)
        expect(ligas.size).toBe(2)
        expect(vivas()).toEqual([])
        expect(await leer(id)).toMatchObject(SIN_ANTICIPO)
        expect(rastros(id, 'RESERVATION_DEPOSIT_REQUEST_REMOVED')).toHaveLength(1)
      })

      it('la CLIENTA abre otra cada vez: a la tercera se rinde, y la cita conoce la única viva', async () => {
        const { id, cancelSecret } = await pedida(conLiga())
        alVencer(() => pagar(cancelSecret), 3)

        expect((await quitar(id).expect(409)).body).toMatchObject({
          code: 'DEPOSIT_LINK_NOT_CLOSED',
          message: 'La cita cambió mientras lo quitabas. Intenta de nuevo.',
        })

        expect(provider.expireAuthorizationCheckout).toHaveBeenCalledTimes(3)
        expect(vivas()).toEqual([(await leer(id)).checkoutSessionId])
        expect((await leer(id)).depositStatus).toBe('PENDING')
      })

      it('Stripe le hacía su liga a la CLIENTA y ya se pidió otro importe: la vieja se vence y sólo se paga el nuevo', async () => {
        const { id, cancelSecret } = await pedida()
        const stripe = stripeTarda()
        const toque = pagar(cancelSecret)
        await stripe.llego
        await quitar(id).expect(200)
        await panel('post', `${id}/deposit-request`, { cuerpo: { amount: 200 } }).expect(200)
        stripe.soltar()

        expect((await toque).status).not.toBe(200)
        expect(vivas()).toEqual([])
        expect((await pagar(cancelSecret)).status).toBe(200)
        expect(provider.createCheckoutSession.mock.calls.map(([, p]) => p.amount)).toEqual([30_000, 20_000])
        expect(vivas()).toEqual([(await leer(id)).checkoutSessionId])
      })

      it('el aviso de que venció llega antes que «Quitar»: se quita igual y la cita no se cancela', async () => {
        const { id } = await pedida(conLiga())
        alVencer(avisoDeVencida)
        await quitar(id).expect(200)
        expect(await leer(id)).toMatchObject({ status: 'CONFIRMED', ...SIN_ANTICIPO })
      })

      it('otra persona pide otro importe mientras se vence la liga: vuelve a empezar y quita el que hay', async () => {
        const { id } = await pedida(conLiga())
        alVencer(() => otroImporte(id))
        await quitar(id).expect(200)
        expect(await leer(id)).toMatchObject(SIN_ANTICIPO)
        expect(rastros(id, 'RESERVATION_DEPOSIT_REQUEST_REMOVED')).toEqual([
          expect.objectContaining({ data: expect.objectContaining({ amount: '200.00' }) }),
        ])
      })

      it('sin liga, y otra persona pide otro importe justo antes de escribir: en la bitácora queda el que se quitó', async () => {
        const { id } = await pedida()
        const escribir = prisma.reservation.updateMany
        const espia = jest.spyOn(prisma.reservation, 'updateMany').mockImplementationOnce((async (
          args: Prisma.ReservationUpdateManyArgs,
        ) => {
          await otroImporte(id)
          return escribir(args)
        }) as any)
        const r = await quitar(id)
        espia.mockRestore()
        expect(r.status).toBe(200)
        expect(rastros(id, 'RESERVATION_DEPOSIT_REQUEST_REMOVED').map(x => x.data.amount)).toEqual(['200.00'])
      })

      it('«Cancelar» mientras se vence la liga: contesta que ya está cancelada', async () => {
        const { id } = await pedida(conLiga())
        alVencer(() => reservas.cancelReservation(venueId!, id, staffId!))
        expect((await quitar(id).expect(409)).body.message).toBe(`${NO}la cita ya está cancelada.`)
        expect(vivas()).toEqual([])
      })
    })
  })

  describe('dos a la vez: nunca dos ligas que se puedan pagar', () => {
    it('dos toques: una liga guardada, la otra vencida, y las dos respuestas llevan a la misma', async () => {
      const { id, cancelSecret } = await pedida()
      // Las dos ya le pidieron su liga a Stripe cuando éste contesta: ninguna vio la de la otra.
      const una = stripeTarda()
      const otra = stripeTarda()
      const toques = [pagar(cancelSecret), pagar(cancelSecret)]
      await Promise.all([una.llego, otra.llego])
      una.soltar()
      otra.soltar()
      const respuestas = await Promise.all(toques)

      const { checkoutSessionId } = await leer(id)
      expect(ligas.size).toBe(2)
      expect(vivas()).toEqual([checkoutSessionId])
      for (const r of respuestas) expect(r).toEqual({ status: 200, body: { checkoutUrl: direccion(checkoutSessionId!) } })
    })

    it.each<[string, (id: string) => Promise<unknown>, object]>([
      ['«Llegó»', llegada, { code: 'DEPOSIT_NOT_PAYABLE', details: { motivo: 'ARRIVED' } }],
      ['«Cancelar»', id => reservas.cancelReservation(venueId!, id, staffId!), { details: { motivo: 'CANCELLED' } }],
      ['abrirle su cuenta', abrirCuenta, { details: { motivo: 'HAS_BILL' } }],
      ['«Quitar» y pedir otro importe', otroImporte, { code: 'DEPOSIT_LINK_UNAVAILABLE' }],
    ])('%s mientras Stripe hace la liga: la nueva se vence y no se guarda', async (_caso, accion, esperado) => {
      const { id, cancelSecret } = await pedida()
      const stripe = stripeTarda()
      const toque = pagar(cancelSecret)
      await stripe.llego
      await accion(id)
      stripe.soltar()

      const r = await toque
      expect(r.body).toMatchObject(esperado)
      expect(ligas.size).toBe(1)
      expect(vivas()).toEqual([])
      expect((await leer(id)).checkoutSessionId).toBeNull()
    })

    // Lo mismo, pero lo otro va a medias: ya escribió y todavía no confirma cuando la liga se quiere guardar.
    it.each<[string, (id: string) => Promise<unknown>, string]>([
      ['«Llegó»', llegada, 'ARRIVED'],
      ['su cuenta', id => prisma.$transaction(tx => abrirCuenta(id, tx)), 'HAS_BILL'],
    ])('%s a medias al guardar la liga: espera a que termine y no la guarda', async (_caso, accion, motivo) => {
      const { id, cancelSecret } = await pedida()
      const stripe = stripeTarda()
      const toque = pagar(cancelSecret)
      await stripe.llego
      const aparcada = aparcarLaSiguienteTransaccion(prisma)
      const enCurso = accion(id)
      try {
        const pid = await aTiempo(aparcada.pid, 15_000, 'la otra transacción no llegó a su commit')
        stripe.soltar()
        expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /"Reservation"/ })).not.toBeNull()
      } finally {
        aparcada.soltar()
        aparcada.restaurar()
        await enCurso
      }

      expect((await toque).body).toMatchObject({ details: { motivo } })
      expect(vivas()).toEqual([])
      expect((await leer(id)).checkoutSessionId).toBeNull()
    })
  })
})
