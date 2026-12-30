/**
 * hz:77a30fe8:D1 · Una sucursal suspendida (SUSPENDED, ADMIN_SUSPENDED o CLOSED) seguía cobrando en línea: ninguna de las 11 entradas
 * que abren o cobran un pago miraba su estado. Aquí corre el candado DE VERDAD (no se simula `venueSalesGuard`): cada entrada contesta
 * 400 VENUE_NOT_OPERATIONAL sin tocar al procesador, y una sucursal en demo, en prueba o en alta sigue cobrando igual que hoy.
 *
 * hz:5889992b:D1 · Lo mismo con el CANAL que el dueño desactivó: sus ligas (y las sesiones que ya estaban abiertas) seguían cobrando.
 */
const stripePi = jest.fn()
const stripeHospedado = jest.fn()
jest.mock('stripe', () => ({
  __esModule: true,
  default: jest
    .fn()
    .mockImplementation(() => ({ paymentIntents: { create: stripePi }, checkout: { sessions: { create: stripeHospedado } } })),
}))
const proveedorHospedado = jest.fn()
const proveedorTokeniza = jest.fn()
const proveedorAutoriza = jest.fn()
jest.mock('@/services/payments/provider-registry', () => ({
  getProvider: () => ({
    createCheckoutSession: proveedorHospedado,
    tokenizeCard: proveedorTokeniza,
    authorizeCardPayment: proveedorAutoriza,
  }),
}))
const mpCredenciales = jest.fn()
jest.mock('@/services/mercado-pago/connection.service', () => ({ loadCredentials: mpCredenciales }))
const mpCobra = jest.fn()
jest.mock('@/services/mercado-pago/payment.service', () => ({
  ...jest.requireActual('@/services/mercado-pago/payment.service'),
  createPayment: mpCobra,
}))
const blumonAutoriza = jest.fn()
jest.mock('@/services/sdk/blumon-ecommerce.service', () => ({ getBlumonEcommerceService: () => ({ authorizePayment: blumonAutoriza }) }))
jest.mock('@/services/blumon/blumonAuth.service', () => ({ blumonAuthService: { isTokenExpired: () => false } }))
jest.mock('@/services/superadmin/platformSettings.service', () => ({ getVatRateBps: jest.fn().mockResolvedValue(1600) }))
jest.mock('@/services/payments/ecommerceCapability', () => ({ resolveChargeableStripeMerchant: jest.fn() }))
const mandaWhatsapp = jest.fn()
jest.mock('@/services/whatsapp.service', () => ({ sendReceiptWhatsApp: jest.fn(), sendPaymentLinkShareWhatsApp: mandaWhatsapp }))

import { VenueStatus } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import { prismaMock } from '@tests/__helpers__/setup'
import { ligaTomadaPorDefault } from '@tests/__helpers__/ligaTomada'
import { chargeWithToken } from '@/controllers/sdk/tokenize.sdk.controller'
import { resolveChargeableStripeMerchant } from '@/services/payments/ecommerceCapability'
import { createCheckoutSession as comprarPaquete } from '@/services/dashboard/creditPack.public.service'
import {
  completeCharge,
  createCheckoutSession,
  createMercadoPagoPaymentIntentForPaymentLink,
  createStripeCheckoutForPaymentLink,
  createStripePaymentIntentForPaymentLink,
  executeMercadoPagoPaymentForPaymentLink,
  finalizeMercadoPagoCheckout,
  finalizePaymentLinkCheckout,
  getPaymentLinkByShortCode,
  sharePaymentLinkViaWhatsapp,
} from '@/services/dashboard/paymentLink.service'
import {
  createMercadoPagoPaymentIntentForVenue,
  createStripePaymentIntentForVenue,
  executeMercadoPagoPaymentForVenue,
  finalizeVenueCheckout,
  getVenueCheckoutInfo,
} from '@/services/dashboard/venueCheckout.service'

ligaTomadaPorDefault()

const MENSAJE = 'Este negocio no está recibiendo pagos en línea por ahora. Comunícate con el negocio.'
const FRENADO = { statusCode: 400, code: 'VENUE_NOT_OPERATIONAL', message: MENSAJE }
const NO_COBRAN: VenueStatus[] = ['SUSPENDED', 'ADMIN_SUSPENDED', 'CLOSED']
const COBRAN: VenueStatus[] = ['ACTIVE', 'LIVE_DEMO', 'TRIAL', 'ONBOARDING', 'PENDING_ACTIVATION']

const TARJETA = { pan: '4242424242424242', cvv: '123', expMonth: '12', expYear: '2030', holderName: 'Ana' } as any
const PAGO_MP = { token: 'tok', paymentMethodId: 'visa', installments: 1, payer: { email: 'ana@example.com' } }
type Procesador = 'STRIPE_CONNECT' | 'BLUMON' | 'MERCADO_PAGO'

const comercio = (code: Procesador) => ({
  id: 'em-1',
  venueId: 'v1',
  provider: { code },
  sandboxMode: true,
  chargesEnabled: true,
  platformFeeBps: 100,
  providerCredentials: { connectAccountId: 'acct_1', accessToken: 'fixture' },
})

const liga = (code: Procesador, over: Record<string, unknown> = {}) =>
  ({
    id: 'pl-1',
    shortCode: 'abc12345',
    venueId: 'v1',
    purpose: 'PAYMENT',
    title: 'Clase',
    amountType: 'FIXED',
    amount: new Decimal(100),
    currency: 'MXN',
    status: 'ACTIVE',
    isReusable: true,
    paymentCount: 0,
    expiresAt: null,
    items: [],
    ecommerceMerchant: comercio(code),
    ...over,
  }) as any

const sesion = (code: Procesador, status: string, over: Record<string, unknown> = {}) =>
  ({
    id: 's-1',
    sessionId: 'cs-1',
    status,
    amount: new Decimal(100),
    currency: 'MXN',
    applicationFeeCents: 0,
    expiresAt: new Date(Date.now() + 3_600_000),
    metadata: { cardToken: 'tok_1', cvv: '123' },
    customerEmail: null,
    customerPhone: null,
    ecommerceMerchantId: 'em-1',
    ecommerceMerchant: comercio(code),
    paymentLinkId: 'pl-1',
    paymentLink: { id: 'pl-1', shortCode: 'abc12345', venueId: 'v1', purpose: 'PAYMENT', createdById: 'st-1', attributions: [] },
    ...over,
  }) as any

const ponLiga = (code: Procesador) => prismaMock.paymentLink.findUnique.mockResolvedValue(liga(code))
const ponSesion = (code: Procesador, status: string, over = {}) =>
  prismaMock.checkoutSession.findUnique.mockResolvedValue(sesion(code, status, over))
const ponComercio = (code: Procesador) =>
  prismaMock.ecommerceMerchant.findFirst.mockImplementation(async ({ where }: any) =>
    where.provider.code === code ? comercio(code) : null,
  )
const ponSucursal = (status: VenueStatus) =>
  prismaMock.venue.findUnique.mockResolvedValue({
    id: 'v1',
    name: 'Centro',
    slug: 'centro',
    logo: null,
    timezone: 'America/Mexico_City',
    salesEnabled: true,
    status,
  } as any)

/** `/sdk/charge` contesta directo en vez de lanzar: se convierte en el mismo error para medirlo con la misma vara. */
async function cobrarConSdk() {
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() }
  await chargeWithToken({ body: { sessionId: 'cs-1', cvv: '123', cardToken: 'tok_1' } } as any, res)
  const cuerpo = res.json.mock.calls[0][0]
  if (!cuerpo.success) {
    throw Object.assign(new Error(cuerpo.error), { statusCode: res.status.mock.calls[0][0], code: cuerpo.code, canRetry: cuerpo.canRetry })
  }
}

/** Las 11 entradas: cómo se prepara, cómo se llama y qué función del procesador se alcanzaría. */
const ENTRADAS: [string, () => unknown, () => Promise<unknown>, jest.Mock][] = [
  ['liga · tarjeta con Stripe', () => ponLiga('STRIPE_CONNECT'), () => createStripePaymentIntentForPaymentLink('abc12345', {}), stripePi],
  [
    'liga · página de Stripe',
    () => ponLiga('STRIPE_CONNECT'),
    () => createStripeCheckoutForPaymentLink('abc12345', {}),
    proveedorHospedado,
  ],
  ['liga · Blumon guarda la tarjeta', () => ponLiga('BLUMON'), () => createCheckoutSession('abc12345', TARJETA), proveedorTokeniza],
  ['liga · Blumon cobra', () => ponSesion('BLUMON', 'PROCESSING'), () => completeCharge('abc12345', 'cs-1'), proveedorAutoriza],
  [
    'liga · Mercado Pago abre',
    () => ponLiga('MERCADO_PAGO'),
    () => createMercadoPagoPaymentIntentForPaymentLink('abc12345', {}),
    mpCredenciales,
  ],
  [
    'liga · Mercado Pago cobra',
    () => ponSesion('MERCADO_PAGO', 'PENDING'),
    () => executeMercadoPagoPaymentForPaymentLink('abc12345', 'cs-1', PAGO_MP),
    mpCobra,
  ],
  [
    'botón de pago · tarjeta con Stripe',
    () => ponComercio('STRIPE_CONNECT'),
    () => createStripePaymentIntentForVenue('centro', { amount: 100 }),
    stripePi,
  ],
  [
    'botón de pago · Mercado Pago abre',
    () => ponComercio('MERCADO_PAGO'),
    () => createMercadoPagoPaymentIntentForVenue('centro', { amount: 100 }),
    mpCredenciales,
  ],
  [
    'botón de pago · Mercado Pago cobra',
    () => ponSesion('MERCADO_PAGO', 'PENDING', { paymentLinkId: null, paymentLink: null }),
    () => executeMercadoPagoPaymentForVenue('centro', 'cs-1', PAGO_MP),
    mpCobra,
  ],
  [
    'paquete en línea (página de reservas y KIOSCO)',
    () => {
      jest.mocked(resolveChargeableStripeMerchant).mockResolvedValue(comercio('STRIPE_CONNECT') as any)
      prismaMock.creditPack.findFirst.mockResolvedValue({
        id: 'pk-1',
        name: 'Paquete 8',
        price: new Decimal(100),
        currency: 'MXN',
        validityDays: 30,
        maxPerCustomer: null,
        items: [{ id: 'it-1', productId: 'p-1', quantity: 8, unlimited: false }],
      } as any)
    },
    () => comprarPaquete('v1', 'pk-1', 'ana@example.com', undefined, 'https://ok', 'https://cancel'),
    stripeHospedado,
  ],
  ['cobro con el SDK', () => ponSesion('BLUMON', 'PROCESSING', { paymentLinkId: null, paymentLink: null }), cobrarConSdk, blumonAutoriza],
]

beforeEach(() => {
  process.env.STRIPE_PUBLISHABLE_KEY = 'fixture-public-key'
  stripePi.mockReset().mockResolvedValue({ id: 'pi_1', client_secret: 'secreto' })
  stripeHospedado.mockReset().mockResolvedValue({ id: 'cs_1', url: 'https://example.test' })
  proveedorHospedado.mockReset().mockResolvedValue({ id: 'cs_1', url: 'https://example.test', expiresAt: new Date() })
  proveedorTokeniza.mockReset().mockResolvedValue({ token: 'tok', maskedPan: '4242', cardBrand: 'VISA' })
  // El cobro que sí llega al banco sale rechazado: aquí sólo importa si se llegó a él.
  proveedorAutoriza.mockReset().mockRejectedValue(new Error('declinada'))
  blumonAutoriza.mockReset().mockRejectedValue(new Error('declinada'))
  mpCobra.mockReset().mockResolvedValue({ id: 777, status: 'in_process', status_detail: 'x' })
  mpCredenciales.mockReset().mockResolvedValue({ accessToken: 'a', publicKey: 'pk', mpUserId: '1', expiresAt: new Date('2099-01-01') })
  prismaMock.checkoutSession.create.mockResolvedValue({ id: 's-1', sessionId: 'cs-1' } as any)
  prismaMock.checkoutSession.updateMany.mockResolvedValue({ count: 1 } as any)
})

describe.each(ENTRADAS)('%s', (_nombre, preparar, llamar, procesador) => {
  beforeEach(() => {
    preparar()
  })

  it.each(NO_COBRAN)('🔴 %s: 400 VENUE_NOT_OPERATIONAL y no se llega al procesador ni se reclama la sesión', async status => {
    ponSucursal(status)
    await expect(llamar()).rejects.toMatchObject(FRENADO)
    expect(procesador).not.toHaveBeenCalled()
    expect(prismaMock.checkoutSession.create).not.toHaveBeenCalled()
    expect(prismaMock.checkoutSession.updateMany).not.toHaveBeenCalled()
  })

  it.each(COBRAN)('regresión · %s sigue cobrando', async status => {
    ponSucursal(status)
    await llamar().catch(() => undefined)
    expect(procesador).toHaveBeenCalledTimes(1)
  })

  it('al reactivarla vuelve a cobrar sin tocar nada más', async () => {
    ponSucursal('SUSPENDED')
    await expect(llamar()).rejects.toMatchObject(FRENADO)
    ponSucursal('ACTIVE')
    await llamar().catch(() => undefined)
    expect(procesador).toHaveBeenCalledTimes(1)
  })

  it('regresión · con las ventas apagadas sigue el 403 de siempre', async () => {
    prismaMock.venue.findUnique.mockResolvedValue({
      id: 'v1',
      name: 'Almacén',
      slug: 'almacen',
      salesEnabled: false,
      status: 'SUSPENDED',
    } as any)
    await expect(llamar()).rejects.toMatchObject({ statusCode: 403, code: 'VENUE_SALES_DISABLED' })
    expect(procesador).not.toHaveBeenCalled()
  })
})

/** hz:5889992b:D1 · Las entradas que cobran con un canal YA guardado (en la liga o en la sesión). Las otras 3 buscan uno activo. */
const LIGA_NO_DISPONIBLE = 'Esta liga de pago no está disponible'
const PAGO_NO_DISPONIBLE = 'Este pago ya no está disponible. Vuelve a empezarlo o comunícate con el negocio.'
const CANAL_GUARDADO = ENTRADAS.filter(([nombre]) => nombre.startsWith('liga') || /Mercado Pago cobra|SDK/.test(nombre))

describe.each(CANAL_GUARDADO)('canal desactivado · %s', (nombre, preparar, llamar, procesador) => {
  // Preguntar por otro canal contesta lo contrario: la prueba también comprueba POR CUÁL se pregunta.
  const ponCanal = (active: boolean) =>
    prismaMock.ecommerceMerchant.findUnique.mockImplementation(async ({ where }: any) => ({
      active: where.id === 'em-1' ? active : !active,
    }))
  beforeEach(() => {
    ponSucursal('ACTIVE')
    preparar()
  })

  it('🔴 no llega al procesador ni reclama la sesión, y la página sabe que no se cobró', async () => {
    ponCanal(false)
    await expect(llamar()).rejects.toMatchObject({
      statusCode: 400,
      code: 'VENUE_NOT_OPERATIONAL',
      message: nombre.startsWith('liga') ? LIGA_NO_DISPONIBLE : PAGO_NO_DISPONIBLE,
    })
    expect(procesador).not.toHaveBeenCalled()
    expect(prismaMock.checkoutSession.create).not.toHaveBeenCalled()
    expect(prismaMock.checkoutSession.updateMany).not.toHaveBeenCalled()
  })

  it('al reactivarlo vuelve a cobrar sin tocar la liga', async () => {
    ponCanal(false)
    await llamar().catch(() => undefined)
    ponCanal(true)
    await llamar().catch(() => undefined)
    expect(procesador).toHaveBeenCalledTimes(1)
  })
})

it('son 8 las entradas que cobran con un canal ya guardado', () => expect(CANAL_GUARDADO).toHaveLength(8))

describe('un pago ya cobrado de una sucursal suspendida contesta que ya se procesó, no que el negocio no recibe pagos', () => {
  const sinLiga = { paymentLinkId: null, paymentLink: null }
  it.each([
    ['liga · Blumon', () => ponSesion('BLUMON', 'COMPLETED'), () => completeCharge('abc12345', 'cs-1'), 'Este pago ya fue procesado'],
    [
      'liga · Mercado Pago',
      () => ponSesion('MERCADO_PAGO', 'COMPLETED'),
      () => executeMercadoPagoPaymentForPaymentLink('abc12345', 'cs-1', PAGO_MP),
      'Esta sesión ya fue procesada (status=COMPLETED)',
    ],
    [
      'botón de pago · Mercado Pago',
      () => ponSesion('MERCADO_PAGO', 'COMPLETED', sinLiga),
      () => executeMercadoPagoPaymentForVenue('centro', 'cs-1', PAGO_MP),
      'Esta sesión ya fue procesada (status=COMPLETED)',
    ],
  ])('%s', async (_n, preparar, llamar, mensaje) => {
    ponSucursal('SUSPENDED')
    preparar()
    await expect(llamar()).rejects.toMatchObject({ message: mensaje })
  })

  it('cobro con el SDK: dice que no se reintente, sin el código de sucursal', async () => {
    ponSucursal('SUSPENDED')
    ponSesion('BLUMON', 'COMPLETED', sinLiga)
    const error = await cobrarConSdk().catch(e => e)
    expect(error.canRetry).toBe(false)
    expect(error.code).not.toBe('VENUE_NOT_OPERATIONAL')
  })
})

describe('lo que el cliente ya pagó se registra aunque la sucursal esté suspendida y el canal desactivado', () => {
  beforeEach(() => {
    ponSucursal('SUSPENDED')
    prismaMock.ecommerceMerchant.findUnique.mockResolvedValue({ active: false } as any)
    prismaMock.order.create.mockResolvedValue({ id: 'o-1', items: [] } as any)
    prismaMock.payment.create.mockResolvedValue({ id: 'p-1' } as any)
  })

  it('aviso de Stripe de una liga', async () => {
    ponSesion('STRIPE_CONNECT', 'PENDING')
    await finalizePaymentLinkCheckout({ stripeSessionId: 'cs-1', paymentIntentId: 'pi_1', stripePaymentMethodType: 'card' })
    expect(prismaMock.payment.create).toHaveBeenCalledTimes(1)
  })

  it('aviso de Stripe del botón de pago', async () => {
    ponSesion('STRIPE_CONNECT', 'PENDING', { paymentLinkId: null, paymentLink: null, metadata: {} })
    await finalizeVenueCheckout({ stripeSessionId: 'cs-1', paymentIntentId: 'pi_1', stripePaymentMethodType: 'card' })
    expect(prismaMock.payment.create).toHaveBeenCalledTimes(1)
  })

  it('aviso de Mercado Pago de una liga', async () => {
    ponSesion('MERCADO_PAGO', 'PENDING')
    await finalizeMercadoPagoCheckout({ sessionId: 'cs-1', mpPaymentId: 777, paymentTypeId: 'credit_card' })
    expect(prismaMock.payment.create).toHaveBeenCalledTimes(1)
  })
})

describe('abrir la liga', () => {
  const abrir = (status: VenueStatus, over: Record<string, unknown> = {}) => {
    prismaMock.paymentLink.findUnique.mockResolvedValue(
      liga('STRIPE_CONNECT', { venue: { id: 'v1', name: 'Centro', slug: 'centro', logo: null, status }, ...over }),
    )
    return getPaymentLinkByShortCode('abc12345') as Promise<any>
  }

  it.each(NO_COBRAN)('🔴 %s: «Liga no disponible» con el aviso del negocio, sin enseñar el formulario', async status => {
    await expect(abrir(status)).rejects.toMatchObject(FRENADO)
  })

  it.each(COBRAN)('regresión · %s: abre, y el estado de la sucursal no se publica', async status => {
    const r = await abrir(status)
    expect(r.shortCode).toBe('abc12345')
    expect(r.venue).not.toHaveProperty('status')
  })

  it('una liga de un solo uso ya pagada sigue enseñando su pago', async () => {
    await expect(abrir('SUSPENDED', { isReusable: false, paymentCount: 1 })).rejects.toMatchObject({ code: 'PAYMENT_LINK_ALREADY_PAID' })
  })

  const apagado = { ecommerceMerchant: { ...comercio('STRIPE_CONNECT'), active: false } }
  it('🔴 hz:5889992b:D1 · con su canal desactivado dice «Esta liga de pago no está disponible»', async () => {
    await expect(abrir('ACTIVE', apagado)).rejects.toMatchObject({ statusCode: 400, message: LIGA_NO_DISPONIBLE })
  })

  it('con su canal desactivado, la ya pagada enseña su pago y la vencida dice que expiró', async () => {
    await expect(abrir('ACTIVE', { ...apagado, isReusable: false, paymentCount: 1 })).rejects.toMatchObject({
      code: 'PAYMENT_LINK_ALREADY_PAID',
    })
    await expect(abrir('ACTIVE', { ...apagado, status: 'EXPIRED' })).rejects.toMatchObject({ message: 'Esta liga de pago ha expirado' })
  })
})

describe('hz:5889992b:D1 · mandar la liga por WhatsApp', () => {
  const mandar = (active: boolean) => {
    prismaMock.paymentLink.findFirst.mockResolvedValue({
      ...liga('STRIPE_CONNECT'),
      venue: { name: 'Centro' },
      ecommerceMerchant: { active },
    } as any)
    return sharePaymentLinkViaWhatsapp('v1', 'pl-1', '5500000000')
  }
  beforeEach(() => mandaWhatsapp.mockReset().mockResolvedValue(undefined))

  it('🔴 con su canal desactivado no se manda: el cliente no podría pagarla', async () => {
    await expect(mandar(false)).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('canal de cobro') })
    expect(mandaWhatsapp).not.toHaveBeenCalled()
  })

  it('regresión · con su canal activo se manda', async () => {
    await expect(mandar(true)).resolves.toEqual({ sent: true })
    expect(mandaWhatsapp).toHaveBeenCalledTimes(1)
  })
})

describe('abrir el botón de pago', () => {
  it.each(NO_COBRAN)('🔴 %s: canTransact false con su razón', async status => {
    ponSucursal(status)
    ponComercio('STRIPE_CONNECT')
    const info: any = await getVenueCheckoutInfo('centro')
    expect(info).toMatchObject({ canTransact: false, reason: 'VENUE_NOT_OPERATIONAL', venue: { name: 'Centro', slug: 'centro' } })
    expect(info.venue).not.toHaveProperty('status')
  })

  it.each(COBRAN)('regresión · %s: se puede pagar', async status => {
    ponSucursal(status)
    ponComercio('STRIPE_CONNECT')
    await expect(getVenueCheckoutInfo('centro')).resolves.toMatchObject({ canTransact: true, paymentMethod: 'STRIPE_HOSTED' })
  })
})
