/**
 * Integración (base REAL desechable) — hz:433063d4:D18, Task 7: crear el folio con el renglón del paquete.
 *
 * Por las rutas públicas de verdad (`POST /orders`, con su validador y la sesión de la clienta firmada como la da «Entrar»), la
 * confirmación del borrador de tarjeta (`confirmCardAuthorization`, Stripe es un doble) y «Ya llegó» (`yaLlego`). El renglón del
 * paquete nace con su foto y su titular en la misma transacción; todos los renglones toman su lugar del carrito; un folio sin
 * paquetes nace exactamente como antes.
 */
import express from 'express'
import request from 'supertest'
import { randomUUID } from 'node:crypto'
import { OnlineOrderPaymentMode, Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { generateCustomerSession } from '@/jwt.service'
import onlineOrderingPublicRoutes from '@/routes/public/onlineOrdering.public.routes'
import { StripeConnectProvider } from '@/services/payments/providers/stripe-connect.provider'
import { confirmCardAuthorization } from '@/services/online-ordering/card/confirm.service'
import { yaLlego } from '@/services/online-ordering/alLlegar/yaLlego.service'
import { crearCuentaDelPedidoEnTx, toQuoteSnapshot } from '@/services/online-ordering/order.service'
import * as cotizador from '@/services/online-ordering/quote.service'
import { clearPublicMenuCache } from '@/services/online-ordering/menu.service'
import type { TxConReintento } from '@/utils/serializableRetry'

const { quoteCart } = cotizador

// Aquí se piden más de 5 folios por minuto desde la misma IP: el tope de la ruta no es lo que se prueba.
jest.mock('express-rate-limit', () => ({
  __esModule: true,
  default: () => (_req: any, _res: any, next: any) => next(),
  rateLimit: () => (_req: any, _res: any, next: any) => next(),
}))
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
}))
jest.mock('@/communication/sockets/managers/socketManager', () => ({
  __esModule: true,
  socketManager: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() },
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() },
}))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn(async () => ({ notified: 0 })),
  reintentarAvisosDeTarjeta: jest.fn().mockResolvedValue({ avisados: 0, fallidos: 0, ocupados: 0 }),
}))
jest.mock('@/services/wallet/firstStampEmail.service', () => ({ sendFirstStampEmailIfDue: jest.fn() }))
jest.mock('@/services/kds/kitchenTicketAuthoring.service', () => ({
  ...jest.requireActual('@/services/kds/kitchenTicketAuthoring.service'),
  armarComandasTrasCommit: jest.fn(),
}))
jest.mock('@/services/online-ordering/notifications.service', () => ({
  ...jest.requireActual('@/services/online-ordering/notifications.service'),
  notifyOrderEvent: jest.fn(),
}))
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))
jest.mock('@/services/superadmin/platformSettings.service', () => ({
  ...jest.requireActual('@/services/superadmin/platformSettings.service'),
  getVatRateBps: jest.fn(async () => 1600),
}))
// El plan del negocio no es lo que se prueba aquí: la puerta de la ruta y la del pedido nuevo pasan.
jest.mock('@/middlewares/requirePublicVenueFeatureStrict.middleware', () => ({
  ...jest.requireActual('@/middlewares/requirePublicVenueFeatureStrict.middleware'),
  requirePublicVenueFeatureStrict: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  assertOrderingPlan: jest.fn(async () => undefined),
}))

jest.setTimeout(90_000)

const RUN = Date.now()
const SLUG = `itest-paquete-crear-${RUN}`
const TELEFONO = `+5255${String(RUN).slice(-8)}`
const CUENTA_STRIPE = `acct_itest_paquete_crear_${RUN}`

describe('Paquete en el folio: crear el folio con el renglón del paquete (integración, base real)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let shakeId: string
  let customerId: string
  let packId: string
  let otroPackId: string
  let merchantId: string
  let sesion: string
  let authSpy: jest.SpyInstance
  let voidSpy: jest.SpyInstance

  const app = express()
  app.use(express.json())
  app.use('/venues/:venueSlug/ordering', onlineOrderingPublicRoutes)
  app.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode ?? 500).json({ code: err.code, error: err.message }))

  const shake = { productId: '', quantity: 1 }
  const paquete = { creditPackId: '', quantity: 1 }
  const llave = () => randomUUID().replace(/-/g, '')
  /** «Nadie» con una caja que cobra folios vista hace un momento (la tienda abierta para pedir). */
  const cajaViva = (data: Prisma.OnlineOrderingSettingsUpdateInput = {}) =>
    prisma.onlineOrderingSettings.update({ where: { venueId: venueId! }, data: { lastToPayPollAt: new Date(), ...data } })
  const cotizar = async (items: unknown[]) =>
    (await request(app).post(`/venues/${SLUG}/ordering/quote`).set('Authorization', `Bearer ${sesion}`).send({ items })).body.data
  /** El carrito como lo manda la tienda: cada paquete con el `packVersion` de la cotización que la clienta tiene en pantalla. */
  const visto = async (items: Array<Record<string, unknown>>) => {
    const { packs = [] } = await cotizar(items)
    return items.map(i =>
      i.creditPackId ? { ...i, packVersion: packs.find((p: any) => p.creditPackId === i.creditPackId)?.packVersion } : i,
    )
  }
  const pedir = async (
    body: Record<string, unknown>,
    o: { conSesion?: boolean; key?: string } = {},
  ): Promise<request.Response & { key: string }> => {
    const key = o.key ?? llave()
    const r = request(app).post(`/venues/${SLUG}/ordering/orders`).set('Idempotency-Key', key)
    const res = await ((o.conSesion ?? true) ? r.set('Authorization', `Bearer ${sesion}`) : r).send({
      paymentMode: 'PAY_AT_PICKUP',
      customer: { name: 'Ana' },
      ...body,
    })
    return Object.assign(res, { key })
  }
  const renglones = (orderId: string) => prisma.orderItem.findMany({ where: { orderId }, orderBy: { sequence: 'asc' }, take: 10 })
  const cuentasDelNegocio = () => prisma.order.count({ where: { venueId: venueId! } })

  /** Un borrador de tarjeta sembrado como lo guarda `createCardOnlineDraft`, con la sesión de Stripe ya abierta. */
  const borradorSembrado = (quote: Prisma.InputJsonObject, amount: string) => {
    const key = llave()
    return prisma.onlineOrderCharge.create({
      data: {
        venueId: venueId!,
        ecommerceMerchantId: merchantId,
        idempotencyKey: key,
        trackingToken: `itest-crear-${key}`,
        customerPhone: TELEFONO,
        request: {
          quote,
          customer: { name: 'Ana', phone: TELEFONO, email: null },
          note: null,
          whatsappConsent: false,
          externalId: `web:${key}`,
          successUrl: 'https://tienda.test/ok',
          cancelUrl: 'https://tienda.test/no',
        },
        requestHash: `itest-${key}`,
        checkoutSessionId: `cs_itest_crear_${key}`,
        checkoutUrl: `https://checkout.stripe.test/${key}`,
        checkoutExpiresAt: new Date(Date.now() + 35 * 60_000),
        amount: new Prisma.Decimal(amount),
        platformFeeBps: 100,
        applicationFeeCents: 100,
        merchantSnapshot: { connectAccountId: CUENTA_STRIPE, sandboxMode: true, providerCode: 'STRIPE_CONNECT' },
      },
    })
  }
  /** Lo que Stripe contesta con la tarjeta apartada por `cents`. */
  const autorizada = (cents: number) => ({
    sessionStatus: 'complete',
    paymentIntentId: `pi_itest_crear_${llave()}`,
    piStatus: 'requires_capture',
    amountCapturableCents: cents,
    amountReceivedCents: 0,
    captureBefore: new Date(Date.now() + 7 * 24 * 3600_000),
    card: { brand: 'visa', last4: '4242', funding: 'credit' },
    paymentMethodType: 'card',
    authorizedAt: new Date(),
  })

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: 'ITEST Paquete crear', email: `itest-paquete-crear-${RUN}@test.com`, phone: '5550000000' },
    })
    orgId = org.id
    venueId = (
      await prisma.venue.create({
        data: { name: 'ITEST Paquete crear', slug: SLUG, organizationId: org.id, timezone: 'America/Mexico_City', status: 'TRIAL' },
        select: { id: true },
      })
    ).id
    const category = await prisma.menuCategory.create({ data: { venueId, name: 'Bebidas', slug: `bebidas-crear-${RUN}` } })
    shakeId = (
      await prisma.product.create({
        data: {
          venueId,
          sku: `SH-C-${RUN}`,
          name: 'Shake',
          categoryId: category.id,
          price: new Prisma.Decimal(100),
          availableOnline: true,
        },
        select: { id: true },
      })
    ).id
    shake.productId = shakeId
    const clase = (n: string) =>
      prisma.product
        .create({
          data: {
            venueId: venueId!,
            sku: `CL-C-${n}-${RUN}`,
            name: `Clase ${n}`,
            type: 'CLASS',
            categoryId: category.id,
            price: new Prisma.Decimal(200),
            satProductKey: '86132000',
            satUnitKey: 'E48',
          },
          select: { id: true },
        })
        .then(p => p.id)
    const yoga = await clase('yoga')
    const pilates = await clase('pilates')
    const crearPaquete = (name: string, productos: string[]) =>
      prisma.creditPack
        .create({
          data: {
            venueId: venueId!,
            name,
            price: new Prisma.Decimal(1000),
            validityDays: 30,
            items: { create: productos.map(productId => ({ productId, quantity: 10 })) },
          },
          select: { id: true },
        })
        .then(p => p.id)
    packId = await crearPaquete('10 clases', [yoga, pilates])
    otroPackId = await crearPaquete('10 clases de yoga', [yoga])
    paquete.creditPackId = packId

    customerId = (await prisma.customer.create({ data: { venueId, phone: TELEFONO, firstName: 'Ana' }, select: { id: true } })).id
    // La sesión que deja «Entrar» con el teléfono probado por WhatsApp.
    sesion = generateCustomerSession({
      sub: customerId,
      venueId,
      v: 0,
      contactos: [{ tipo: 'PHONE', valor: TELEFONO, metodo: 'WHATSAPP', probadoEn: Date.now() }],
    })
    // «Nadie», encendida y sin horario (siempre abierta).
    await prisma.onlineOrderingSettings.create({
      data: {
        venueId,
        enabled: true,
        requiresAcceptance: false,
        acceptsPayAtPickup: true,
        acceptsCardOnline: true,
        cardOnlineNadie: true,
        cardAlertFastPollAt: new Date(),
        lastToPayPollAt: new Date(),
      },
    })
    const provider = await prisma.paymentProvider.upsert({
      where: { code: 'STRIPE_CONNECT' },
      update: {},
      create: { code: 'STRIPE_CONNECT', name: 'Stripe Connect', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
    })
    merchantId = (
      await prisma.ecommerceMerchant.create({
        data: {
          venueId,
          businessName: 'ITEST Paquete crear',
          contactEmail: `itest-paquete-crear-merchant-${RUN}@test.com`,
          publicKey: `pk_test_itest_paquete_crear_${RUN}`,
          secretKeyHash: `itest-paquete-crear-hash-${RUN}`,
          providerId: provider.id,
          providerCredentials: { connectAccountId: CUENTA_STRIPE },
          chargesEnabled: true,
          platformFeeBps: 100,
          sandboxMode: true,
        },
        select: { id: true },
      })
    ).id
    authSpy = jest.spyOn(StripeConnectProvider.prototype, 'getAuthorization')
    voidSpy = jest.spyOn(StripeConnectProvider.prototype, 'voidAuthorization')
    clearPublicMenuCache()
  })

  beforeEach(async () => {
    authSpy.mockReset()
    voidSpy.mockReset()
    voidSpy.mockImplementation(async (_m: any, p: any) => ({ ...autorizada(0), paymentIntentId: p.paymentIntentId, piStatus: 'canceled' }))
    await cajaViva()
  })

  afterAll(async () => {
    authSpy?.mockRestore()
    voidSpy?.mockRestore()
    if (!venueId) return
    const step = (fn: () => Promise<unknown>) => fn().catch(() => {})
    const delNegocio = { venueId: venueId! }
    await step(() => prisma.idempotencyRequest.deleteMany({ where: { organizationId: `venue:${venueId}` } }))
    await step(() => prisma.activityLog.deleteMany({ where: delNegocio }))
    await step(() => prisma.moneyAnomaly.deleteMany({ where: { stripeEventId: { contains: venueId! } } }))
    await step(() => prisma.onlineOrderCharge.deleteMany({ where: delNegocio }))
    await step(() => prisma.onlineOrderGuardado.deleteMany({ where: delNegocio }))
    await step(() => prisma.onlineOrder.deleteMany({ where: delNegocio }))
    // Antes que los paquetes: un renglón lo referencia con RESTRICT (la titular se va con su renglón).
    await step(() => prisma.orderItem.deleteMany({ where: { order: delNegocio } }))
    await step(() => prisma.order.deleteMany({ where: delNegocio }))
    await step(() => prisma.ecommerceMerchant.deleteMany({ where: delNegocio }))
    await step(() => prisma.creditPackItem.deleteMany({ where: { creditPack: delNegocio } }))
    await step(() => prisma.creditPack.deleteMany({ where: delNegocio }))
    await step(() => prisma.product.deleteMany({ where: delNegocio }))
    await step(() => prisma.menuCategory.deleteMany({ where: delNegocio }))
    await step(() => prisma.customer.deleteMany({ where: delNegocio }))
    await step(() => prisma.onlineOrderingSettings.deleteMany({ where: delNegocio }))
    await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
    if (orgId) await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
  })

  it('folio con shake + paquete: el renglón del paquete nace con su foto firmada por la sesión', async () => {
    const r = await pedir({ items: await visto([shake, paquete]), expectedTotal: '1100.00' })
    expect(r.status).toBe(201)
    expect(r.body.data).toMatchObject({ replay: false, total: '1100.00' })
    const orderId = r.body.data.orderId
    const p = await prisma.orderItem.findFirstOrThrow({ where: { orderId, creditPackId: packId } })
    expect(p).toMatchObject({
      productId: null,
      productName: '10 clases',
      quantity: 1,
      ivaTratamiento: 'IVA_16',
      sequence: 1,
      externalId: `web:${r.key}-1`,
    })
    expect(p.unitPrice.toFixed(2)).toBe('1000.00')
    expect(p.total.toFixed(2)).toBe('1000.00')
    expect(p.discountAmount.toFixed(2)).toBe('0.00')
    expect(p.taxAmount.toFixed(2)).toBe('0.00')
    expect((await prisma.creditPackLineTitular.findUniqueOrThrow({ where: { orderItemId: p.id } })).customerId).toBe(customerId)
    expect(p.creditPackSnapshot as any).not.toHaveProperty('titularCustomerId')
    // La foto es la de la cotización: la factura de cada producto, sin titular.
    const q = await quoteCart(venueId!, [shake, paquete], { customerId })
    expect(p.creditPackSnapshot).toEqual(JSON.parse(JSON.stringify(q.packs[0].snapshot)))
    expect(JSON.stringify(p.creditPackSnapshot)).not.toMatch(/titular|customerId/)
    // El shake, como hoy (su lugar del carrito).
    const s = await prisma.orderItem.findFirstOrThrow({ where: { orderId, productId: shakeId } })
    expect(s).toMatchObject({ sequence: 0, externalId: `web:${r.key}-0`, creditPackId: null })
    expect(await prisma.creditPackLineTitular.count({ where: { orderItemId: s.id } })).toBe(0)
  })

  it('carrito [paquete, shake]: el paquete nace con sequence 0 y el shake con 1; [shake, paquete] al revés', async () => {
    const a = await pedir({ items: await visto([paquete, shake]), expectedTotal: '1100.00' })
    expect(a.status).toBe(201)
    expect((await renglones(a.body.data.orderId)).map(l => [l.sequence, l.creditPackId ? 'paquete' : 'shake', l.externalId])).toEqual([
      [0, 'paquete', `web:${a.key}-0`],
      [1, 'shake', `web:${a.key}-1`],
    ])
    await cajaViva()
    const b = await pedir({ items: await visto([shake, paquete]), expectedTotal: '1100.00' })
    expect(b.status).toBe(201)
    expect((await renglones(b.body.data.orderId)).map(l => [l.sequence, l.creditPackId ? 'paquete' : 'shake', l.externalId])).toEqual([
      [0, 'shake', `web:${b.key}-0`],
      [1, 'paquete', `web:${b.key}-1`],
    ])
  })

  it('un borrador de tarjeta guardado antes de publicar (cotización sin lineIndex, dos productos) se confirma sin chocar', async () => {
    const linea = (quantity: number) => ({
      productId: shakeId,
      productName: 'Shake',
      productSku: `SH-C-${RUN}`,
      categoryName: 'Bebidas',
      quantity,
      unitPrice: '100',
      modifiers: [],
      note: null,
      lineTotal: String(100 * quantity),
    })
    const c = await borradorSembrado({ subtotal: '300', total: '300', lines: [linea(1), linea(2)] }, '300.00')
    authSpy.mockResolvedValueOnce(autorizada(30_000))
    expect(await confirmCardAuthorization(c.id)).toBe('CREATED')
    const req = c.request as { externalId: string }
    const order = await prisma.order.findFirstOrThrow({ where: { venueId: venueId!, externalId: req.externalId } })
    expect(order.total.toFixed(2)).toBe('300.00')
    expect((await renglones(order.id)).map(l => [l.sequence, l.quantity, l.externalId])).toEqual([
      [0, 1, `${req.externalId}-0`],
      [1, 2, `${req.externalId}-1`],
    ])
  })

  it('sin sesión → 400 PACK_NEEDS_SESSION y no escribe Order', async () => {
    const antes = await cuentasDelNegocio()
    const r = await pedir({ items: [shake, paquete], expectedTotal: '1100.00' }, { conSesion: false })
    expect(r.status).toBe(400)
    expect(r.body).toMatchObject({ code: 'PACK_NEEDS_SESSION', error: 'Para comprar un paquete, entra a tu cuenta.' })
    expect(await cuentasDelNegocio()).toBe(antes)
    // El escritor común también la exige, venga de donde venga.
    const q = await quoteCart(venueId!, [paquete], { customerId })
    await expect(
      prisma.$transaction(tx =>
        crearCuentaDelPedidoEnTx(tx as unknown as TxConReintento, {
          venueId: venueId!,
          externalId: `web:${llave()}`,
          orderNumber: 'SIN-SESION',
          quote: toQuoteSnapshot(q),
          customer: { name: 'Ana', phone: null, email: null },
          customerId: null,
          note: null,
          paymentMode: OnlineOrderPaymentMode.PAY_AT_PICKUP,
        }),
      ),
    ).rejects.toMatchObject({ code: 'PACK_NEEDS_SESSION', statusCode: 400 })
    expect(await cuentasDelNegocio()).toBe(antes)
  })

  it('tienda en «Mi equipo» → PACK_NADIE_ONLY', async () => {
    await cajaViva({ requiresAcceptance: true })
    try {
      const antes = await cuentasDelNegocio()
      // «Mi equipo» exige el teléfono probado de la sesión en el pedido.
      const r = await pedir({ items: [shake, paquete], expectedTotal: '1100.00', customer: { name: 'Ana', phone: TELEFONO } })
      expect(r.status).toBe(400)
      expect(r.body).toMatchObject({ code: 'PACK_NADIE_ONLY', error: 'Esta tienda todavía no vende paquetes.' })
      expect(await cuentasDelNegocio()).toBe(antes)
    } finally {
      await cajaViva({ requiresAcceptance: false })
    }
  })

  it('precio del shake cambiado entre cotizar y pedir, con el paquete igual → PRICE_CHANGED, como siempre', async () => {
    const items = await visto([shake, paquete])
    await prisma.product.update({ where: { id: shakeId }, data: { price: new Prisma.Decimal(120) } })
    try {
      const antes = await cuentasDelNegocio()
      const r = await pedir({ items, expectedTotal: '1100.00' })
      expect(r.status).toBe(409)
      expect(r.body).toMatchObject({ code: 'PRICE_CHANGED', final: true, details: { quote: { total: 1120 } } })
      expect(await cuentasDelNegocio()).toBe(antes)
    } finally {
      await prisma.product.update({ where: { id: shakeId }, data: { price: new Prisma.Decimal(100) } })
    }
  })

  it('reintento con la misma llave y el mismo carrito → el mismo folio; otro paquete con esa llave → choca', async () => {
    const items = await visto([shake, paquete])
    const primero = await pedir({ items, expectedTotal: '1100.00' })
    expect(primero.status).toBe(201)
    await cajaViva()
    const otraVez = await pedir({ items, expectedTotal: '1100.00' }, { key: primero.key })
    expect(otraVez.status).toBe(200)
    expect(otraVez.body.data).toMatchObject({ replay: true, orderId: primero.body.data.orderId })
    await cajaViva()
    const otro = await pedir(
      { items: await visto([shake, { creditPackId: otroPackId, quantity: 1 }]), expectedTotal: '1100.00' },
      { key: primero.key },
    )
    expect(otro.status).toBe(409)
    expect(otro.body).toMatchObject({ code: 'IDEMPOTENCY_KEY_CONFLICT' })
    expect(await prisma.order.count({ where: { venueId: venueId!, externalId: `web:${primero.key}` } })).toBe(1)
    expect(await prisma.creditPackLineTitular.count({ where: { orderItem: { orderId: primero.body.data.orderId } } })).toBe(1)
  })

  describe('la clienta confirma el paquete que recibe (packVersion)', () => {
    const TEXTO = 'El paquete de tu pedido cambió. Revísalo antes de confirmar.'
    /** El dueño deja el paquete en `clases` de cada producto, al mismo precio. */
    const dejarEn = (clases: number) => prisma.creditPackItem.updateMany({ where: { creditPackId: packId }, data: { quantity: clases } })
    const clasesDelFolio = async (orderId: string) =>
      ((await prisma.orderItem.findFirstOrThrow({ where: { orderId, creditPackId: packId } })).creditPackSnapshot as any).items.map(
        (i: any) => i.quantity,
      )
    const decisiones = (key: string) =>
      prisma.idempotencyRequest.findMany({ where: { organizationId: `venue:${venueId}`, idempotencyKey: key }, take: 5 })

    afterEach(async () => {
      await dejarEn(10)
      await prisma.creditPack.update({ where: { id: packId }, data: { price: new Prisma.Decimal(1000), name: '10 clases' } })
      await prisma.product.update({ where: { id: shakeId }, data: { price: new Prisma.Decimal(100) } })
    })

    it('10 clases → 5 al mismo precio: PACK_CHANGED con la cotización nueva y nada escrito; al confirmar lo nuevo, recibe 5', async () => {
      const items = await visto([shake, paquete])
      await dejarEn(5)
      const antes = await cuentasDelNegocio()
      const r = await pedir({ items, expectedTotal: '1100.00' })
      expect(r.status).toBe(409)
      const quote = await cotizar([shake, paquete])
      expect(r.body).toEqual({ success: false, code: 'PACK_CHANGED', error: TEXTO, final: true, details: { quote } })
      expect(quote).toMatchObject({ ok: true, total: 1100 })
      expect(quote.packs[0].packContents).toEqual({ sessions: 10, unlimited: false, validityDays: 30 })
      expect(quote.packs[0].packVersion).not.toBe(items[1].packVersion)
      expect(await cuentasDelNegocio()).toBe(antes)

      const confirmado = await pedir({
        items: [shake, { ...paquete, packVersion: r.body.details.quote.packs[0].packVersion }],
        expectedTotal: '1100.00',
      })
      expect(confirmado.status).toBe(201)
      expect(await clasesDelFolio(confirmado.body.data.orderId)).toEqual([5, 5])
    })

    it('el paquete sube $50 y el shake baja $50 (mismo total) → PACK_CHANGED', async () => {
      const items = await visto([shake, paquete])
      await prisma.creditPack.update({ where: { id: packId }, data: { price: new Prisma.Decimal(1050) } })
      await prisma.product.update({ where: { id: shakeId }, data: { price: new Prisma.Decimal(50) } })
      const antes = await cuentasDelNegocio()
      const r = await pedir({ items, expectedTotal: '1100.00' })
      expect(r.status).toBe(409)
      expect(r.body).toMatchObject({ code: 'PACK_CHANGED', details: { quote: { total: 1100, packs: [{ lineTotal: 1050 }] } } })
      expect(await cuentasDelNegocio()).toBe(antes)
    })

    it('cambió el precio del paquete y con él el total → PACK_CHANGED (la versión se compara antes que el total)', async () => {
      const items = await visto([shake, paquete])
      await prisma.creditPack.update({ where: { id: packId }, data: { price: new Prisma.Decimal(1200) } })
      const r = await pedir({ items, expectedTotal: '1100.00' })
      expect(r.status).toBe(409)
      expect(r.body).toMatchObject({ code: 'PACK_CHANGED', error: TEXTO, details: { quote: { total: 1300 } } })
    })

    it('sólo cambió el nombre → pasa', async () => {
      const items = await visto([shake, paquete])
      await prisma.creditPack.update({ where: { id: packId }, data: { name: 'Diez clases' } })
      expect((await pedir({ items, expectedTotal: '1100.00' })).status).toBe(201)
    })

    it('sin packVersion → PACK_CHANGED; con uno que no es texto → 400 del validador', async () => {
      const antes = await cuentasDelNegocio()
      const r = await pedir({ items: [shake, paquete], expectedTotal: '1100.00' })
      expect(r.status).toBe(409)
      expect(r.body).toMatchObject({ code: 'PACK_CHANGED', error: TEXTO, details: { quote: { ok: true, total: 1100 } } })
      expect((await pedir({ items: [shake, { ...paquete, packVersion: 7 }], expectedTotal: '1100.00' })).status).toBe(400)
      expect(await cuentasDelNegocio()).toBe(antes)
    })

    it('el pedido ya se creó y el paquete cambió después: el reintento con la misma llave recibe SU folio', async () => {
      const items = await visto([shake, paquete])
      const primero = await pedir({ items, expectedTotal: '1100.00' })
      expect(primero.status).toBe(201)
      await dejarEn(5)
      const otraVez = await pedir({ items, expectedTotal: '1100.00' }, { key: primero.key })
      expect(otraVez.status).toBe(200)
      expect(otraVez.body.data).toMatchObject({ replay: true, orderId: primero.body.data.orderId })
      expect(await clasesDelFolio(primero.body.data.orderId)).toEqual([10, 10])
      expect(await decisiones(primero.key)).toEqual([])
    })

    it('el rechazo es LA decisión de la llave, como PRICE_CHANGED: aunque el paquete regrese a lo de antes, esa llave nunca crea', async () => {
      const items = await visto([shake, paquete])
      await dejarEn(5)
      const antes = await cuentasDelNegocio()
      const r = await pedir({ items, expectedTotal: '1100.00' })
      expect(r.body).toMatchObject({ code: 'PACK_CHANGED', final: true })
      await dejarEn(10)
      const otraVez = await pedir({ items, expectedTotal: '1100.00' }, { key: r.key })
      expect(otraVez.status).toBe(409)
      expect(otraVez.body).toEqual(r.body)
      expect(await decisiones(r.key)).toEqual([
        expect.objectContaining({ actorStaffId: 'llave', endpoint: 'POST /public/ordering/orders#precio', responseStatus: 409 }),
      ])
      // Otra versión, u otra persona (sin sesión), con esa llave: es otra solicitud.
      for (const otra of [
        await pedir({ items: [shake, { ...paquete, packVersion: 'otra' }], expectedTotal: '1100.00' }, { key: r.key }),
        await pedir({ items, expectedTotal: '1100.00' }, { key: r.key, conSesion: false }),
      ]) {
        expect(otra.status).toBe(409)
        expect(otra.body).toMatchObject({ code: 'IDEMPOTENCY_KEY_CONFLICT' })
      }
      expect(await cuentasDelNegocio()).toBe(antes)
    })

    it('el dueño lo cambia justo después de comparar: el folio guarda la foto comparada (no se lee otra vez)', async () => {
      const items = await visto([shake, paquete])
      const real = cotizador.quoteCart
      const espia = jest.spyOn(cotizador, 'quoteCart').mockImplementationOnce(async (...args) => {
        const q = await real(...args)
        await dejarEn(5)
        return q
      })
      try {
        const r = await pedir({ items, expectedTotal: '1100.00' })
        expect(r.status).toBe(201)
        expect(espia).toHaveBeenCalledTimes(1)
        expect(await clasesDelFolio(r.body.data.orderId)).toEqual([10, 10])
      } finally {
        espia.mockRestore()
      }
    })
  })

  it('borrador de tarjeta, confirmar y «Pagar en línea» con paquete → PACK_PAY_AT_COUNTER', async () => {
    const texto = 'Este pedido trae un paquete: se paga en la caja.'
    const antes = await cuentasDelNegocio()
    // «Pagar en línea» de «Nadie» (D661), con sesión.
    const enLinea = await pedir({ items: [shake, paquete], expectedTotal: '1100.00', paymentMode: 'CARD_ONLINE' })
    expect(enLinea.status).toBe(400)
    expect(enLinea.body).toMatchObject({ code: 'PACK_PAY_AT_COUNTER', error: texto })
    const llaves = [enLinea.key]
    // El borrador de tarjeta de «Mi equipo».
    await cajaViva({ requiresAcceptance: true })
    try {
      const borrador = await pedir({
        items: [shake, paquete],
        expectedTotal: '1100.00',
        paymentMode: 'CARD_ONLINE',
        customer: { name: 'Ana', phone: TELEFONO },
      })
      expect(borrador.status).toBe(400)
      expect(borrador.body).toMatchObject({ code: 'PACK_PAY_AT_COUNTER', error: texto })
      llaves.push(borrador.key)
    } finally {
      await cajaViva({ requiresAcceptance: false })
    }
    expect(await prisma.onlineOrderCharge.count({ where: { venueId: venueId!, idempotencyKey: { in: llaves } } })).toBe(0)
    // Un borrador que trajera un paquete (no se puede crear; sembrado) no nace folio con tarjeta: la tarjeta apartada se libera.
    const q = await quoteCart(venueId!, [shake, paquete], { customerId })
    const c = await borradorSembrado(JSON.parse(JSON.stringify(toQuoteSnapshot(q))), '1100.00')
    authSpy.mockResolvedValueOnce(autorizada(110_000))
    const error = jest.spyOn(logger, 'error')
    try {
      expect(await confirmCardAuthorization(c.id)).toBe('RELEASED_LATE')
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining('no se vuelve pedido'),
        expect.objectContaining({ why: 'PACK_PAY_AT_COUNTER' }),
      )
    } finally {
      error.mockRestore()
    }
    expect(voidSpy).toHaveBeenCalledTimes(1)
    expect(await prisma.onlineOrderCharge.findUniqueOrThrow({ where: { id: c.id } })).toMatchObject({
      status: 'RELEASED',
      onlineOrderId: null,
    })
    expect(await cuentasDelNegocio()).toBe(antes)
  })

  it('«Al llegar» con paquete → PACK_NOT_FOR_LATER al guardar; un guardado sembrado con paquete → PACK_NOT_FOR_LATER al convertir', async () => {
    const texto = 'Un pedido con paquete no se guarda para después: pídelo ahora y paga en la caja.'
    const r = await pedir({
      items: [shake, paquete],
      expectedTotal: '1100.00',
      modalidad: 'AL_LLEGAR',
      abrimosVisto: null,
      valeHastaVisto: new Date(Date.now() + 3600_000).toISOString(),
    })
    expect(r.status).toBe(400)
    expect(r.body).toMatchObject({ code: 'PACK_NOT_FOR_LATER', error: texto })
    expect(await prisma.onlineOrderGuardado.count({ where: { venueId: venueId! } })).toBe(0)

    const key = llave()
    const guardado = await prisma.onlineOrderGuardado.create({
      data: {
        venueId: venueId!,
        folio: `G${String(RUN).slice(-4)}`,
        trackingToken: `itest-guardado-${key}`,
        idempotencyKey: key,
        requestHash: `itest-${key}`,
        request: {
          items: [shake, paquete],
          expectedTotal: '1100.00',
          customer: { name: 'Ana', phone: TELEFONO, email: null },
          note: null,
          channel: null,
          whatsappConsent: false,
          beneficios: null,
        },
        total: new Prisma.Decimal(1100),
        verifiedPhone: TELEFONO,
        customerId,
        valeHasta: new Date(Date.now() + 3600_000),
        abrimos: null,
      },
    })
    const antes = await cuentasDelNegocio()
    await expect(yaLlego({ venueId: venueId!, guardadoId: guardado.id, staffId: null })).rejects.toMatchObject({
      code: 'PACK_NOT_FOR_LATER',
      statusCode: 400,
      message: texto,
    })
    expect(await cuentasDelNegocio()).toBe(antes)
    expect(await prisma.onlineOrderGuardado.findUniqueOrThrow({ where: { id: guardado.id } })).toMatchObject({
      status: 'GUARDADO',
      orderId: null,
    })
  })

  it('un folio sin paquetes se crea exactamente como hoy (mismos sequence y externalId)', async () => {
    // Sin sesión: el folio anónimo de «Nadie».
    const r = await pedir(
      { items: [shake, { productId: shakeId, quantity: 2, note: 'sin hielo' }], expectedTotal: '300.00' },
      { conSesion: false },
    )
    expect(r.status).toBe(201)
    const lineas = await renglones(r.body.data.orderId)
    expect(lineas.map(l => [l.sequence, l.quantity, l.externalId, l.notes, l.creditPackId, l.creditPackSnapshot])).toEqual([
      [0, 1, `web:${r.key}-0`, null, null, null],
      [1, 2, `web:${r.key}-1`, 'sin hielo', null, null],
    ])
    expect(await prisma.creditPackLineTitular.count({ where: { orderItemId: { in: lineas.map(l => l.id) } } })).toBe(0)
  })
})
