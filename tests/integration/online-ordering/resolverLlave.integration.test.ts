// tests/integration/online-ordering/resolverLlave.integration.test.ts
/**
 * Integration (REAL DB) — «¿cómo terminó este pedido?» (hz:16b4e757:D4): `POST /orders/resolve` por su controlador. Lo que los simulacros no
 * prueban: el candado real de la llave contra los TRES creadores (la cuenta, el guardado y el borrador de tarjeta) en los dos órdenes, y que
 * una llave cerrada nunca crea nada después.
 */
import express from 'express'
import request from 'supertest'
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import prisma from '@/utils/prismaClient'
import * as ctrl from '@/controllers/public/onlineOrdering.public.controller'
import { validateRequest } from '@/middlewares/validation'
import { createOrderSchema } from '@/schemas/public/onlineOrdering.schema'
import { createOnlineOrder } from '@/services/online-ordering/order.service'
import { yaLlego } from '@/services/online-ordering/alLlegar/yaLlego.service'
import { createCardOnlineDraft } from '@/services/online-ordering/card/draft.service'
import { clearPublicMenuCache } from '@/services/online-ordering/menu.service'
import { StripeConnectProvider } from '@/services/payments/providers/stripe-connect.provider'

// El guardia global rechaza `av-db-25` y hosts remotos; esta suite exige además una base desechable en localhost.
const database = new URL(process.env.TEST_DATABASE_URL ?? '')
if (
  !['localhost', '127.0.0.1'].includes(database.hostname) ||
  !/^\/(avoqado_[a-z0-9_]+_test_[a-z0-9_]+|av-db-25-[a-z0-9-]+)$/.test(database.pathname)
) {
  throw new Error('Esta suite sólo corre contra una base desechable (avoqado_<tarea>_test_<fecha> o av-db-25-<fase>) en localhost.')
}

jest.mock('@/communication/sockets/managers/socketManager', () => ({
  __esModule: true,
  socketManager: { broadcastToVenue: jest.fn(), getBroadcastingService: jest.fn(() => null) },
}))
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
}))
jest.mock('@/middlewares/requirePublicVenueFeatureStrict.middleware', () => ({
  ...jest.requireActual('@/middlewares/requirePublicVenueFeatureStrict.middleware'),
  assertOrderingPlan: jest.fn(async () => undefined),
}))
jest.mock('@/middlewares/resolveOperationalVenueBySlug.middleware', () => ({
  ...jest.requireActual('@/middlewares/resolveOperationalVenueBySlug.middleware'),
  assertOperationalVenue: jest.fn(async () => undefined),
}))

const RUN = Date.now()
const TZ = 'America/Mexico_City'
const dia = { enabled: true, ranges: [{ open: '09:00', close: '21:00' }] }
const HORARIO = { monday: dia, tuesday: dia, wednesday: dia, thursday: dia, friday: dia, saturday: dia, sunday: dia }
/** Hoy a las 12:00 en CDMX: en horario, con la caja viva de esa hora. */
const MEDIODIA = fromZonedTime(`${formatInTimeZone(new Date(), TZ, 'yyyy-MM-dd')}T12:00:00`, TZ)

describe('resolver una llave: ¿cómo terminó este pedido? (integration, real DB)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let otroVenueId: string | undefined
  let productId: string
  let clienta: { id: string; tel: string }
  let stripe: jest.SpyInstance
  let seq = 0
  const llave = () => `resolver-${RUN}-${++seq}-`.padEnd(40, 'x')

  const app = express()
  app.use(express.json())
  app.use('/v/:venueSlug', (req: any, _res, next) => {
    req.publicVenue = { id: req.params.venueSlug === 'otro' ? otroVenueId : venueId, slug: `itest-resolver-${RUN}` }
    const c = req.header('x-test-customer')
    req.customerAuth = c ? { customerId: c, contactos: [{ tipo: 'PHONE' }], verifiedPhone: clienta.tel } : null
    next()
  })
  app.get('/v/:venueSlug/info', ctrl.getInfo)
  app.post('/v/:venueSlug/orders/resolve', ctrl.postResolve)
  app.post('/v/:venueSlug/orders', validateRequest(createOrderSchema), ctrl.postOrder)

  const resolver = (key: string, cual = 'este') => request(app).post(`/v/${cual}/orders/resolve`).set('Idempotency-Key', key)
  /**
   * `tarjeta` pide a las 12:00 (MEDIODIA) y su página de pago vence a las 12:35, pero quien pregunta usa la hora de verdad: se alarga, para que
   * el resultado no dependa de la hora en que corra la prueba.
   */
  const resolverTarjeta = async (key: string) => {
    await prisma.onlineOrderCharge.updateMany({
      where: { venueId: venueId!, idempotencyKey: key },
      data: { checkoutExpiresAt: new Date(Date.now() + 35 * 60_000) },
    })
    return resolver(key)
  }
  const base = (key: string) => ({
    venueId: venueId!,
    idempotencyKey: key,
    items: [{ productId, quantity: 2 }],
    expectedTotal: '200.00',
    customer: { name: 'Clienta ITEST' },
    now: MEDIODIA,
  })
  type Puede = { assertCanCreate: () => Promise<void> }
  const LIBRE: Puede = { assertCanCreate: async () => {} }
  const cuenta = (key: string, puede = LIBRE) =>
    createOnlineOrder({ ...base(key), paymentMode: 'PAY_AT_PICKUP', customerId: null, verifiedPhone: null }, puede)
  const tarjeta = (key: string, puede = LIBRE) =>
    createCardOnlineDraft({ ...base(key), venueSlug: `itest-resolver-${RUN}`, customerId: clienta.id, verifiedPhone: clienta.tel }, puede)
  /** «Al llegar» sólo se ofrece sin caja viva: por el POST público, con la ventana que dice `/info`. */
  const alLlegar = async (key: string) => {
    await prisma.onlineOrderingSettings.update({ where: { venueId: venueId! }, data: { lastToPayPollAt: null } })
    const v = (await request(app).get('/v/este/info')).body.data.alLlegar
    return request(app)
      .post('/v/este/orders')
      .set('Idempotency-Key', key)
      .set('x-test-customer', clienta.id)
      .send({
        items: [{ productId, quantity: 2 }],
        paymentMode: 'PAY_AT_PICKUP',
        expectedTotal: '200.00',
        customer: { name: 'Clienta ITEST' },
        modalidad: 'AL_LLEGAR',
        abrimosVisto: v.abrimos,
        valeHastaVisto: v.valeHasta,
      })
  }
  /** Todo lo que un pedido puede dejar con esa llave. */
  const creados = async (key: string) => {
    const w = { venueId: venueId!, idempotencyKey: key }
    return (
      (await prisma.order.count({ where: { venueId: venueId!, externalId: `web:${key}` } })) +
      (await prisma.onlineOrderGuardado.count({ where: w })) +
      (await prisma.onlineOrderCharge.count({ where: w }))
    )
  }
  const CERRADO = { success: true, data: { estado: 'CERRADO' } }

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: 'ITEST Resolver', slug: `itest-resolver-org-${RUN}`, email: `itest-resolver-${RUN}@test.com`, phone: '5550000000' },
    })
    orgId = org.id
    const negocio = (slug: string) =>
      prisma.venue.create({ data: { name: 'ITEST Resolver', slug, organizationId: org.id, timezone: TZ }, select: { id: true } })
    venueId = (await negocio(`itest-resolver-${RUN}`)).id
    otroVenueId = (await negocio(`itest-resolver-otro-${RUN}`)).id
    const category = await prisma.menuCategory.create({ data: { venueId, name: 'Comida', slug: `comida-resolver-${RUN}` } })
    productId = (
      await prisma.product.create({
        data: { venueId, name: 'Platillo', sku: `RESOLVER-${RUN}`, price: 100, categoryId: category.id, availableOnline: true },
      })
    ).id
    const tel = `+5255${String(RUN).slice(-8)}`
    clienta = { id: (await prisma.customer.create({ data: { venueId, phone: tel, firstName: 'Clienta' } })).id, tel }
    const provider = await prisma.paymentProvider.upsert({
      where: { code: 'STRIPE_CONNECT' },
      update: {},
      create: { code: 'STRIPE_CONNECT', name: 'Stripe Connect', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
    })
    await prisma.ecommerceMerchant.create({
      data: {
        venueId,
        businessName: 'ITEST Resolver',
        contactEmail: `itest-resolver-merchant-${RUN}@test.com`,
        publicKey: `pk_test_itest_resolver_${RUN}`,
        secretKeyHash: `itest-resolver-hash-${RUN}`,
        providerId: provider.id,
        providerCredentials: { connectAccountId: 'acct_itest_resolver' },
        chargesEnabled: true,
        platformFeeBps: 100,
        sandboxMode: true,
      },
    })
    await prisma.onlineOrderingSettings.create({
      data: {
        venueId,
        enabled: true,
        requiresAcceptance: false,
        acceptsPayAtPickup: true,
        acceptsCardOnline: false,
        prepareOnArrival: true,
        cardOnlineNadie: true,
        hours: HORARIO,
      },
    })
    await prisma.onlineOrderingCajaSignal.create({
      data: { venueId, deviceKey: `tpv-itest-${RUN}`, staffId: `staff-itest-${RUN}`, ultimaCapazAt: new Date(), lastSeenAt: new Date() },
    })
    stripe = jest.spyOn(StripeConnectProvider.prototype, 'createAuthorizationCheckout')
    clearPublicMenuCache()
  })

  beforeEach(async () => {
    stripe.mockReset()
    stripe.mockImplementation(async (_m: any, p: any) => ({
      id: `cs_itest_${p.idempotencyKey}`,
      url: `https://checkout.stripe.test/${p.idempotencyKey}`,
    }))
    // Lo de la prueba anterior ya no ocupa cupo; la caja viva de mediodía y la que avisa las tarjetas.
    await prisma.onlineOrderCharge.updateMany({ where: { venueId: venueId!, status: 'PENDING_AUTH' }, data: { status: 'ABANDONED' } })
    await prisma.onlineOrderingSettings.update({
      where: { venueId: venueId! },
      data: { lastToPayPollAt: MEDIODIA, cardAlertFastPollAt: new Date(), lastCardAlertPollAt: new Date() },
    })
  })

  afterAll(async () => {
    stripe?.mockRestore()
    // Limpieza acotada: sin venueId NO se borra nada.
    if (!venueId) return
    const v = { venueId }
    await prisma.idempotencyRequest.deleteMany({ where: { organizationId: { in: [`venue:${venueId}`, `venue:${otroVenueId}`] } } })
    await prisma.onlineOrderGuardado.deleteMany({ where: v })
    await prisma.onlineOrderingCajaSignal.deleteMany({ where: v })
    await prisma.activityLog.deleteMany({ where: v })
    await prisma.onlineOrderCharge.deleteMany({ where: v })
    await prisma.ecommerceMerchant.deleteMany({ where: v })
    await prisma.onlineOrder.deleteMany({ where: v })
    await prisma.order.deleteMany({ where: v })
    await prisma.product.deleteMany({ where: v })
    await prisma.menuCategory.deleteMany({ where: v })
    await prisma.customer.deleteMany({ where: v })
    await prisma.onlineOrderingSettings.deleteMany({ where: v })
    await prisma.venue.deleteMany({ where: { id: { in: [venueId, otroVenueId!] } } })
    if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
  })

  it('una llave que nadie usó se cierra; repetirlo contesta lo mismo', async () => {
    const key = llave()
    for (let i = 0; i < 2; i++) {
      const r = await resolver(key)
      expect(r.status).toBe(200)
      expect(r.body).toEqual(CERRADO)
    }
  })

  it('sin una llave válida: 400, y no se escribe nada', async () => {
    const antes = await prisma.idempotencyRequest.count({ where: { organizationId: `venue:${venueId}` } })
    for (const mala of ['', 'corta', 'x'.repeat(65)]) {
      const r = await resolver(mala)
      expect(r.status).toBe(400)
      expect(r.body).toMatchObject({ code: 'IDEMPOTENCY_KEY_REQUIRED' })
    }
    expect(await prisma.idempotencyRequest.count({ where: { organizationId: `venue:${venueId}` } })).toBe(antes)
  })

  describe('cerrada primero: el envío que llega tarde ya no crea nada, por ninguno de los tres caminos', () => {
    it.each([
      ['la cuenta', (k: string) => cuenta(k)],
      ['el borrador de tarjeta', (k: string) => tarjeta(k)],
    ])('%s', async (_n, crear) => {
      const key = llave()
      expect((await resolver(key)).body).toEqual(CERRADO)
      await expect(crear(key)).rejects.toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_CONFLICT', final: true })
      expect(await creados(key)).toBe(0)
      expect(stripe).not.toHaveBeenCalled()
      expect((await resolver(key)).body).toEqual(CERRADO)
    })

    it('el guardado («al llegar»)', async () => {
      const key = llave()
      expect((await resolver(key)).body).toEqual(CERRADO)
      const r = await alLlegar(key)
      expect(r.status).toBe(409)
      expect(r.body).toMatchObject({ code: 'IDEMPOTENCY_KEY_CONFLICT', final: true })
      expect(await creados(key)).toBe(0)
    })

    it.each([
      ['la cuenta', cuenta],
      ['el borrador de tarjeta', tarjeta],
    ])('%s ya había leído la llave libre y se quedó validando: al terminar tampoco crea', async (_n, crear) => {
      const key = llave()
      let soltar!: () => void
      const suelto = new Promise<void>(r => (soltar = r))
      let avisar!: () => void
      const detenido = new Promise<void>(r => (avisar = r))
      const envio = crear(key, {
        assertCanCreate: async () => {
          avisar()
          await suelto
        },
      }).then(
        () => 'creó',
        e => e.code,
      )
      await detenido
      expect((await resolver(key)).body).toEqual(CERRADO)
      soltar()
      expect(await envio).toBe('IDEMPOTENCY_KEY_CONFLICT')
      expect(await creados(key)).toBe(0)
    })
  })

  describe('creado primero: dice cuál es y no lo cierra', () => {
    it('la cuenta: su seguimiento y su folio; el reenvío sigue recibiendo SU pedido', async () => {
      const key = llave()
      const pedido = await cuenta(key)
      const r = await resolver(key)
      expect(r.status).toBe(200)
      expect(r.body.data).toEqual({
        estado: 'EXISTE',
        trackingToken: pedido.trackingToken,
        orderNumber: pedido.orderNumber,
        status: 'PENDING_ACCEPTANCE',
      })
      await expect(cuenta(key)).resolves.toMatchObject({ replay: true, trackingToken: pedido.trackingToken })
      expect(await creados(key)).toBe(1)
    })

    it('el guardado: su seguimiento, su folio y que está guardado', async () => {
      const key = llave()
      const g = await alLlegar(key)
      expect(g.status).toBe(201)
      expect((await resolver(key)).body.data).toEqual({
        estado: 'EXISTE',
        trackingToken: g.body.data.trackingToken,
        orderNumber: g.body.data.orderNumber,
        guardado: true,
      })
      expect(await creados(key)).toBe(1)
    })

    it('si ya se canceló, lo dice (la tienda no le quita su carrito): la cuenta, y el guardado también al repetirlo', async () => {
      const deCuenta = llave()
      const pedido = await cuenta(deCuenta)
      await prisma.onlineOrder.updateMany({ where: { trackingToken: pedido.trackingToken }, data: { status: 'CANCELLED_BY_STAFF' } })
      expect((await resolver(deCuenta)).body.data).toMatchObject({ estado: 'EXISTE', status: 'CANCELLED_BY_STAFF' })
      for (const [estado, dice] of [
        ['CANCELADO', 'CANCELLED_BY_STAFF'],
        ['CANCELADO_POR_CLIENTA', 'CANCELLED_BY_CUSTOMER'],
      ] as const) {
        const key = llave()
        const g = (await alLlegar(key)).body.data
        expect(g.status).toBeUndefined()
        await prisma.onlineOrderGuardado.updateMany({
          where: { trackingToken: g.trackingToken },
          data: { status: estado, cerradoAt: new Date() },
        })
        expect((await resolver(key)).body.data).toMatchObject({ estado: 'EXISTE', guardado: true, status: dice })
        expect((await alLlegar(key)).body.data).toMatchObject({ replay: true, status: dice })
      }
    })

    it('el guardado que venció, y el que ya llegó y luego se canceló, también dicen que terminaron; esperando o recién llegado, no', async () => {
      const guardar = async () => {
        const key = llave()
        const { trackingToken } = (await alLlegar(key)).body.data
        const { id } = await prisma.onlineOrderGuardado.findUniqueOrThrow({ where: { trackingToken }, select: { id: true } })
        return { key, trackingToken, id }
      }
      const vencido = await guardar()
      await prisma.onlineOrderGuardado.update({ where: { id: vencido.id }, data: { valeHasta: new Date(Date.now() - 1000) } })
      expect((await resolver(vencido.key)).body.data).toMatchObject({ estado: 'EXISTE', guardado: true, status: 'EXPIRED' })
      expect((await alLlegar(vencido.key)).body.data).toMatchObject({ replay: true, status: 'EXPIRED' })

      const llego = await guardar()
      expect(await yaLlego({ venueId: venueId!, guardadoId: llego.id, staffId: null })).toMatchObject({ outcome: 'OK' })
      expect((await resolver(llego.key)).body.data).toMatchObject({
        estado: 'EXISTE',
        trackingToken: llego.trackingToken,
        status: 'PENDING_ACCEPTANCE',
      })
      await prisma.onlineOrder.update({ where: { trackingToken: llego.trackingToken }, data: { status: 'AWAITING_ARRIVAL' } })
      expect((await resolver(llego.key)).body.data).toMatchObject({ status: 'ACCEPTED' }) // el estado interno nunca sale crudo
      await prisma.onlineOrder.update({ where: { trackingToken: llego.trackingToken }, data: { status: 'CANCELLED_BY_STAFF' } })
      expect((await resolver(llego.key)).body.data).toMatchObject({ estado: 'EXISTE', status: 'CANCELLED_BY_STAFF' })
      expect((await alLlegar(llego.key)).body.data).toMatchObject({ replay: true, status: 'CANCELLED_BY_STAFF' })
    })

    it('hz:be9ff982:D1: el que ya pagó con tarjeta y espera a que llegue: lo dice, y el estado interno nunca sale crudo', async () => {
      const espera = { status: 'AWAITING_ARRIVAL', pickupDeadlineAt: new Date(Date.now() + 3_600_000) } as const
      const alLlegarCon = (pagado: boolean) => ({ pagado, valeHasta: espera.pickupDeadlineAt.toISOString(), vencido: false })
      const key = llave()
      const { trackingToken } = await cuenta(key)
      const { id } = await prisma.onlineOrder.update({ where: { trackingToken }, data: espera })
      const d = await tarjeta(llave())
      const ligar = (status: 'AUTHORIZED' | 'CAPTURED') =>
        prisma.onlineOrderCharge.update({ where: { trackingToken: d.trackingToken }, data: { onlineOrderId: id, status } })
      for (const [status, pagado] of [
        ['AUTHORIZED', false],
        ['CAPTURED', true],
      ] as const) {
        const { idempotencyKey } = await ligar(status)
        expect((await resolver(key)).body.data).toMatchObject({ estado: 'EXISTE', status: 'ACCEPTED', alLlegar: alLlegarCon(pagado) })
        // Preguntado por la llave de su borrador, lo mismo.
        expect((await resolver(idempotencyKey)).body.data).toMatchObject({
          estado: 'EXISTE',
          status: 'ACCEPTED',
          alLlegar: alLlegarCon(pagado),
        })
      }
    })

    it('el borrador de tarjeta: su seguimiento y SU página de pago, sin abrir otra', async () => {
      const key = llave()
      const d = await tarjeta(key)
      expect((await resolverTarjeta(key)).body.data).toEqual({
        estado: 'EXISTE',
        trackingToken: d.trackingToken,
        orderNumber: '',
        status: 'AWAITING_PAYMENT',
        checkoutUrl: d.checkoutUrl,
      })
      expect(stripe).toHaveBeenCalledTimes(1)
      expect(await creados(key)).toBe(1)
    })

    it('el borrador que se quedó sin página (Stripe no contestó): la pide otra vez con la misma clave; si vuelve a fallar, 502 y sigue sin cerrarse', async () => {
      const key = llave()
      stripe.mockRejectedValueOnce(new Error('sin respuesta')).mockRejectedValueOnce(new Error('sin respuesta'))
      await expect(tarjeta(key)).rejects.toMatchObject({ code: 'CARD_PROVIDER_UNAVAILABLE' })
      const r = await resolver(key)
      expect(r.status).toBe(502)
      expect(r.body).toMatchObject({ code: 'CARD_PROVIDER_UNAVAILABLE' })
      const bien = (await resolverTarjeta(key)).body.data
      expect(bien).toMatchObject({ estado: 'EXISTE', status: 'AWAITING_PAYMENT', checkoutUrl: expect.stringMatching(/^https:/) })
      expect(new Set(stripe.mock.calls.map(c => c[1].idempotencyKey)).size).toBe(1)
      expect(await creados(key)).toBe(1)
    })

    describe('el banco lleva más de 30 s sin dar la página: nadie la ha visto, así que se cierra', () => {
      const w = (key: string) => ({ venueId_idempotencyKey: { venueId: venueId!, idempotencyKey: key } })
      const hace31s = (key: string) =>
        prisma.onlineOrderCharge.update({ where: w(key), data: { createdAt: new Date(Date.now() - 31_000) } })
      const SIN_PAGINA = { checkoutUrl: '', status: 'PAYMENT_NOT_COMPLETED' }

      it('CERRADO, también al repetirlo (sin volver a pedirla); el reenvío de esa llave ya no recibe página ni crea otra cosa', async () => {
        const key = llave()
        stripe.mockRejectedValue(new Error('sin respuesta'))
        await expect(tarjeta(key)).rejects.toMatchObject({ code: 'CARD_PROVIDER_UNAVAILABLE' })
        await hace31s(key)
        expect((await resolver(key)).body).toEqual(CERRADO)
        const llamadas = stripe.mock.calls.length
        expect((await resolver(key)).body).toEqual(CERRADO)
        expect(await tarjeta(key)).toMatchObject({ replay: true, ...SIN_PAGINA })
        expect(stripe).toHaveBeenCalledTimes(llamadas)
        expect(await creados(key)).toBe(1)
      })

      /** Un envío detenido esperando a Stripe, mientras alguien pregunta por su llave y a ése Stripe le falla. */
      const enElBanco = async (key: string, alPreguntar: (soltar: () => Promise<unknown>) => Promise<never>) => {
        let contestar!: (s: { id: string; url: string }) => void
        let avisar!: () => void
        const detenido = new Promise<void>(r => (avisar = r))
        stripe.mockImplementationOnce(() => {
          avisar()
          return new Promise(r => (contestar = r))
        })
        const envio = tarjeta(key)
        const soltar = () => {
          contestar({ id: `cs_tarde_${key}`, url: 'https://checkout.stripe.test/tarde' })
          return envio
        }
        await detenido
        await hace31s(key)
        stripe.mockImplementationOnce(() => alPreguntar(soltar))
        const pregunta = (await resolverTarjeta(key)).body
        return { pregunta, envio: await soltar() }
      }

      it('el envío que la consigue DESPUÉS de cerrarse no la entrega: nadie puede pagar lo que se dijo que no llegó', async () => {
        const key = llave()
        const r = await enElBanco(key, () => Promise.reject(new Error('sin respuesta')))
        expect(r.pregunta).toEqual(CERRADO)
        expect(r.envio).toMatchObject(SIN_PAGINA)
        expect(await prisma.onlineOrderCharge.findUnique({ where: w(key) })).toMatchObject({ status: 'ABANDONED', checkoutUrl: null })
      })

      it('…y si la consigue ANTES, no se cierra: contesta esa misma página', async () => {
        const key = llave()
        const r = await enElBanco(key, async soltar => {
          await soltar()
          throw new Error('sin respuesta')
        })
        expect(r.pregunta.data).toMatchObject({
          estado: 'EXISTE',
          status: 'AWAITING_PAYMENT',
          checkoutUrl: 'https://checkout.stripe.test/tarde',
        })
        expect(r.envio).toMatchObject({ checkoutUrl: 'https://checkout.stripe.test/tarde' })
      })
    })

    it('el borrador que ya no se pagó: existe, sin página que abrir', async () => {
      const key = llave()
      const d = await tarjeta(key)
      await prisma.onlineOrderCharge.updateMany({ where: { venueId: venueId!, idempotencyKey: key }, data: { status: 'ABANDONED' } })
      const r = (await resolver(key)).body.data
      expect(r).toMatchObject({ estado: 'EXISTE', trackingToken: d.trackingToken, status: 'PAYMENT_NOT_COMPLETED' })
    })
  })

  it('al mismo tiempo que la creación: o existe o no existe, nunca las dos cosas', async () => {
    for (let i = 0; i < 8; i++) {
      const key = llave()
      const [c, r] = await Promise.allSettled([cuenta(key), resolver(key).then(x => x.body.data.estado)])
      const estado = (r as PromiseFulfilledResult<string>).value
      expect([estado, await creados(key), c.status]).toEqual(estado === 'EXISTE' ? ['EXISTE', 1, 'fulfilled'] : ['CERRADO', 0, 'rejected'])
    }
  })

  it('una llave con un rechazo ya guardado (cambió el precio) está cerrada: contesta CERRADO sin pisar ese rechazo', async () => {
    const key = llave()
    const cara = () =>
      createOnlineOrder(
        { ...base(key), expectedTotal: '150.00', paymentMode: 'PAY_AT_PICKUP', customerId: null, verifiedPhone: null },
        LIBRE,
      )
    await expect(cara()).rejects.toMatchObject({ code: 'PRICE_CHANGED', final: true })
    expect((await resolver(key)).body).toEqual(CERRADO)
    await expect(cara()).rejects.toMatchObject({ code: 'PRICE_CHANGED', final: true })
    expect(await creados(key)).toBe(0)
  })

  it('la llave es de cada negocio: otro no ve el pedido ni lo cierra', async () => {
    const key = llave()
    const pedido = await cuenta(key)
    expect((await resolver(key, 'otro')).body).toEqual(CERRADO)
    expect((await resolver(key)).body.data).toMatchObject({ estado: 'EXISTE', trackingToken: pedido.trackingToken })
  })
})
