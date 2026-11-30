/**
 * Compra confirmada del kiosco (30-nov, diseño r3/r4 y contratos §3 y §4):
 *  - `fulfillPurchase` separa el correo del RECIBO de la identidad de la beneficiaria (una mamá paga por su hija);
 *  - la moneda del cobro se guarda en la compra;
 *  - el WhatsApp sólo sale del kiosco y si el teléfono ya era de una ficha del negocio;
 *  - la página pública del celular sólo contesta compras del kiosco de esa sucursal, 48 h, y nunca afirma un pago por tiempo.
 */
const mockStripeCheckoutCreate = jest.fn()
const mockStripeCheckoutRetrieve = jest.fn()

jest.mock('stripe', () =>
  jest.fn().mockImplementation(() => ({
    checkout: { sessions: { create: mockStripeCheckoutCreate, retrieve: mockStripeCheckoutRetrieve } },
  })),
)

import { prismaMock } from '../../../__helpers__/setup'

jest.mock('@/utils/serializableRetry', () => ({
  withSerializableRetry: jest.fn((fn: any) => fn(prismaMock)),
  withDeadlockRetry: jest.fn((fn: any) => fn(prismaMock)),
}))
jest.mock('@/services/superadmin/platformSettings.service', () => ({ getVatRateBps: jest.fn().mockResolvedValue(1600) }))
jest.mock('@/services/public/customerPhoneLookup', () => ({ findCustomerIdByPhone: jest.fn().mockResolvedValue(null) }))
jest.mock('@/services/payments/ecommerceCapability', () => ({ resolveChargeableStripeMerchant: jest.fn() }))
jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: { sendCreditPackPurchaseEmail: jest.fn().mockResolvedValue(true) },
}))
jest.mock('@/services/whatsapp.service', () => ({ sendPurchaseConfirmationWhatsApp: jest.fn().mockResolvedValue(true) }))

import { Decimal } from '@prisma/client/runtime/library'
import emailService from '@/services/email.service'
import { sendPurchaseConfirmationWhatsApp } from '@/services/whatsapp.service'
import { resolveChargeableStripeMerchant as resolveMerchantReal } from '@/services/payments/ecommerceCapability'
import { createCheckoutSession, fulfillPurchase, getKioskPurchaseForPhone } from '@/services/dashboard/creditPack.public.service'

const sendEmail = emailService.sendCreditPackPurchaseEmail as jest.Mock
const sendWhatsApp = sendPurchaseConfirmationWhatsApp as jest.Mock
const resolveMerchant = resolveMerchantReal as jest.Mock

const VENUE = 'venue-1'
const SESSION = 'cs_live_a1b2c3d4e5f6g7h8'
const HIJA = 'cust-hija'
const MERCHANT = { id: 'ecm-1', platformFeeBps: 100, providerCredentials: { connectAccountId: 'acct_1' } }
const PACK = {
  id: 'pack-1',
  venueId: VENUE,
  name: 'Paquete 20',
  description: null,
  price: new Decimal(1250),
  currency: 'MXN',
  validityDays: 30,
  maxPerCustomer: null,
  active: true,
  items: [{ id: 'item-1', productId: 'prod-1', quantity: 20, unlimited: false }],
}

const sesionPagada = (metadata: Record<string, string>, extra: Record<string, unknown> = {}) => ({
  id: SESSION,
  metadata: { type: 'credit_pack_purchase', venueId: VENUE, packId: PACK.id, ecommerceMerchantId: MERCHANT.id, ...metadata },
  customer_email: null,
  customer_details: { email: 'mama@x.mx' },
  amount_total: 125000,
  currency: 'usd',
  payment_intent: 'pi_1',
  payment_status: 'paid',
  ...extra,
})

function armarEntrega() {
  prismaMock.creditPackPurchase.findUnique.mockResolvedValue(null)
  prismaMock.creditPack.findFirst.mockResolvedValue(PACK as any)
  prismaMock.creditPackItem.findMany.mockResolvedValue([{ id: 'item-1' }] as any)
  prismaMock.creditPackPurchase.create.mockImplementation((async ({ data }: any) => ({ ...data, id: 'compra00000000000a1b2c3d4' })) as any)
  prismaMock.creditItemBalance.create.mockResolvedValue({ id: 'bal-1' } as any)
  prismaMock.creditTransaction.create.mockResolvedValue({} as any)
  prismaMock.customer.update.mockResolvedValue({} as any)
  prismaMock.venue.findUnique.mockResolvedValue({ name: 'Un negocio', slug: 'un-negocio' } as any)
  prismaMock.product.findMany.mockResolvedValue([{ id: 'prod-1', name: 'Clase de yoga' }] as any)
}

describe('fulfillPurchase · recibo aparte de la identidad', () => {
  beforeEach(() => armarEntrega())

  it('🔴 kiosco con ficha: las clases son de la HIJA (customerId) y el recibo va al correo de quien pagó en Stripe', async () => {
    mockStripeCheckoutRetrieve.mockResolvedValue(sesionPagada({ source: 'kiosk', customerId: HIJA, customerPhone: '+525512345678' }))
    prismaMock.customer.findFirst.mockResolvedValue({ id: HIJA, firstName: 'Ana' } as any)

    await fulfillPurchase(SESSION, 'acct_1')

    expect(prismaMock.creditPackPurchase.create).toHaveBeenCalledWith({ data: expect.objectContaining({ customerId: HIJA }) })
    // La identidad nunca se busca por el correo de quien pagó.
    expect(prismaMock.customer.findUnique).not.toHaveBeenCalled()
    expect(prismaMock.customer.create).not.toHaveBeenCalled()
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(sendEmail).toHaveBeenCalledWith(
      'mama@x.mx',
      expect.objectContaining({
        customerName: 'Ana',
        purchaseRef: 'A1B2C3D4',
        currency: 'USD',
        idempotencyKey: 'creditpack-receipt:compra00000000000a1b2c3d4',
      }),
    )
  })

  it('🔴 kiosco invitada (teléfono nuevo): la ficha sale del TELÉFONO, nunca del correo de quien pagó', async () => {
    mockStripeCheckoutRetrieve.mockResolvedValue(sesionPagada({ source: 'kiosk', customerPhone: '+525598765432' }))
    prismaMock.customer.findUnique.mockResolvedValue(null)
    prismaMock.customer.create.mockResolvedValue({ id: 'cust-nueva', firstName: null } as any)

    await fulfillPurchase(SESSION, 'acct_1')

    expect(prismaMock.customer.create).toHaveBeenCalledWith({ data: { venueId: VENUE, phone: '+525598765432' } })
    const busquedas = prismaMock.customer.findUnique.mock.calls.map((c: any[]) => c[0].where)
    expect(busquedas).not.toContainEqual(expect.objectContaining({ venueId_email: expect.anything() }))
    expect(sendEmail).toHaveBeenCalledWith('mama@x.mx', expect.objectContaining({ customerName: 'Cliente' }))
  })

  it('guarda la moneda del COBRO (la de la sesión), en mayúsculas', async () => {
    mockStripeCheckoutRetrieve.mockResolvedValue(sesionPagada({ source: 'kiosk', customerId: HIJA, customerPhone: '+525512345678' }))
    prismaMock.customer.findFirst.mockResolvedValue({ id: HIJA, firstName: 'Ana' } as any)

    await fulfillPurchase(SESSION, 'acct_1')

    expect(prismaMock.creditPackPurchase.create).toHaveBeenCalledWith({ data: expect.objectContaining({ currency: 'USD' }) })
  })

  it('regresión web: el correo de la metadata sigue siendo identidad Y recibo, con su clave de Resend', async () => {
    mockStripeCheckoutRetrieve.mockResolvedValue(
      sesionPagada({ customerEmail: 'maria@x.mx', customerPhone: '+525511112222' }, { customer_details: { email: 'otra@x.mx' } }),
    )
    prismaMock.customer.findUnique.mockResolvedValue({ id: 'cust-maria', firstName: 'María' } as any)

    await fulfillPurchase(SESSION)

    expect(sendEmail).toHaveBeenCalledWith(
      'maria@x.mx',
      expect.objectContaining({ idempotencyKey: expect.stringMatching(/^creditpack-receipt:/) }),
    )
    expect(sendWhatsApp).not.toHaveBeenCalled()
  })

  it('sin ningún correo: no hay recibo y la compra se entrega igual', async () => {
    mockStripeCheckoutRetrieve.mockResolvedValue(
      sesionPagada({ source: 'kiosk', customerId: HIJA, customerPhone: '+525512345678' }, { customer_details: null }),
    )
    prismaMock.customer.findFirst.mockResolvedValue({ id: HIJA, firstName: 'Ana' } as any)

    await expect(fulfillPurchase(SESSION, 'acct_1')).resolves.toBeTruthy()
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('un correo que falla no tumba la compra', async () => {
    mockStripeCheckoutRetrieve.mockResolvedValue(sesionPagada({ source: 'kiosk', customerId: HIJA, customerPhone: '+525512345678' }))
    prismaMock.customer.findFirst.mockResolvedValue({ id: HIJA, firstName: 'Ana' } as any)
    sendEmail.mockRejectedValueOnce(new Error('Resend caído'))

    await expect(fulfillPurchase(SESSION, 'acct_1')).resolves.toBeTruthy()
  })
})

describe('fulfillPurchase · WhatsApp purchase_confirmation', () => {
  beforeEach(() => armarEntrega())

  it('kiosco + el teléfono ya era de una ficha → UN WhatsApp al teléfono tecleado: nombre de pila, negocio y monto con su moneda', async () => {
    mockStripeCheckoutRetrieve.mockResolvedValue(
      sesionPagada({ source: 'kiosk', customerId: HIJA, customerPhone: '+525512345678' }, { currency: 'mxn' }),
    )
    prismaMock.customer.findFirst.mockResolvedValue({ id: HIJA, firstName: 'Ana' } as any)

    await fulfillPurchase(SESSION, 'acct_1')

    expect(sendWhatsApp).toHaveBeenCalledTimes(1)
    expect(sendWhatsApp).toHaveBeenCalledWith('+525512345678', { customerName: 'Ana', venueName: 'Un negocio', amount: '$1,250.00' })
  })

  it('🔴 teléfono nuevo (sin ficha: sesión sin customerId) → sin WhatsApp', async () => {
    mockStripeCheckoutRetrieve.mockResolvedValue(sesionPagada({ source: 'kiosk', customerPhone: '+525598765432' }))
    prismaMock.customer.findUnique.mockResolvedValue(null)
    prismaMock.customer.create.mockResolvedValue({ id: 'cust-nueva' } as any)

    await fulfillPurchase(SESSION, 'acct_1')

    expect(sendWhatsApp).not.toHaveBeenCalled()
  })

  it('🔴 compra de la WEB con sesión de clienta → sin WhatsApp (la web no cambia)', async () => {
    mockStripeCheckoutRetrieve.mockResolvedValue(sesionPagada({ customerId: HIJA, customerPhone: '+525512345678' }))
    prismaMock.customer.findFirst.mockResolvedValue({ id: HIJA, firstName: 'Ana' } as any)

    await fulfillPurchase(SESSION, 'acct_1')

    expect(sendWhatsApp).not.toHaveBeenCalled()
  })

  it('un WhatsApp que falla no tumba la compra ni se reintenta', async () => {
    mockStripeCheckoutRetrieve.mockResolvedValue(sesionPagada({ source: 'kiosk', customerId: HIJA, customerPhone: '+525512345678' }))
    prismaMock.customer.findFirst.mockResolvedValue({ id: HIJA, firstName: 'Ana' } as any)
    sendWhatsApp.mockRejectedValueOnce(new Error('Meta caído'))

    await expect(fulfillPurchase(SESSION, 'acct_1')).resolves.toBeTruthy()
    await new Promise(r => setImmediate(r))
    expect(sendWhatsApp).toHaveBeenCalledTimes(1)
  })

  it('la compra ya entregada (reintento de Stripe) no manda otro correo ni otro WhatsApp', async () => {
    mockStripeCheckoutRetrieve.mockResolvedValue(sesionPagada({ source: 'kiosk', customerId: HIJA, customerPhone: '+525512345678' }))
    prismaMock.creditPackPurchase.findUnique.mockResolvedValue({ id: 'ya' } as any)

    await fulfillPurchase(SESSION, 'acct_1')

    expect(sendEmail).not.toHaveBeenCalled()
    expect(sendWhatsApp).not.toHaveBeenCalled()
  })
})

describe('createCheckoutSession · source', () => {
  it('regresión: la web no lleva `source` en la metadata', async () => {
    resolveMerchant.mockResolvedValue(MERCHANT)
    prismaMock.reservationSettings.findUnique.mockResolvedValue(null)
    prismaMock.creditPack.findFirst.mockResolvedValue(PACK as any)
    mockStripeCheckoutCreate.mockResolvedValue({ id: 'cs_w', url: 'https://checkout.stripe.com/c/cs_w' })

    await createCheckoutSession(VENUE, PACK.id, 'maria@x.mx', undefined, 'https://ok', 'https://cancel')

    expect(mockStripeCheckoutCreate.mock.calls[0][0].metadata).not.toHaveProperty('source')
  })
})

describe('getKioskPurchaseForPhone (página del celular, contrato §3)', () => {
  const AHORA = new Date('2026-11-30T15:00:00.000Z')
  const seg = (d: Date) => Math.floor(d.getTime() / 1000)
  const hace = (min: number) => new Date(AHORA.getTime() - min * 60_000)
  const consultar = () => getKioskPurchaseForPhone({ venueSlug: 'un-negocio', sessionId: SESSION, ahora: AHORA })
  const compraLocal = (extra: Record<string, unknown> = {}) => ({
    id: 'compra00000000000a1b2c3d4',
    amountPaid: new Decimal(1250),
    currency: 'MXN',
    expiresAt: null,
    purchasedAt: hace(5),
    creditPack: { name: 'Paquete 20', currency: 'MXN' },
    venue: { name: 'Un negocio' },
    customer: { firstName: 'Ana' },
    itemBalances: [{ originalQuantity: 20, unlimited: false, product: { name: 'Clase de yoga' } }],
    ...extra,
  })
  const sesion = (extra: Record<string, unknown> = {}, metadata: Record<string, string> = {}) => ({
    id: SESSION,
    created: seg(hace(10)),
    status: 'complete',
    payment_status: 'paid',
    payment_intent: { created: seg(hace(9)), latest_charge: { created: seg(hace(8)) } },
    metadata: { type: 'credit_pack_purchase', venueId: VENUE, source: 'kiosk', ecommerceMerchantId: MERCHANT.id, ...metadata },
    ...extra,
  })

  beforeEach(() => {
    prismaMock.venue.findFirst.mockResolvedValue({ id: VENUE } as any)
    prismaMock.creditPackPurchase.findFirst.mockResolvedValue(null)
    resolveMerchant.mockResolvedValue(MERCHANT)
  })

  it('sucursal inexistente → 404 sin tocar Stripe', async () => {
    prismaMock.venue.findFirst.mockResolvedValue(null)
    await expect(consultar()).rejects.toMatchObject({ statusCode: 404 })
    expect(mockStripeCheckoutRetrieve).not.toHaveBeenCalled()
  })

  it('PAID con la compra local: el recibo con el nombre de pila y SIN correo', async () => {
    prismaMock.creditPackPurchase.findFirst.mockResolvedValue(compraLocal() as any)
    mockStripeCheckoutRetrieve.mockResolvedValue(sesion())

    const out = await consultar()

    expect(out).toEqual({
      status: 'PAID',
      purchase: {
        ref: 'A1B2C3D4',
        firstName: 'Ana',
        packName: 'Paquete 20',
        items: [{ name: 'Clase de yoga', qty: 20, unlimited: false }],
        amountPaidCents: 125000,
        currency: 'MXN',
        expiresAt: null,
        purchasedAt: hace(5).toISOString(),
        venueName: 'Un negocio',
      },
    })
    expect(prismaMock.creditPackPurchase.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { stripeCheckoutSessionId: SESSION, venueId: VENUE } }),
    )
    // Lee en la cuenta Connect del negocio.
    expect(mockStripeCheckoutRetrieve).toHaveBeenCalledWith(
      SESSION,
      { expand: ['payment_intent.latest_charge'] },
      { stripeAccount: 'acct_1' },
    )
  })

  it('🔴 sesión de la WEB (sin source kiosk) → 404 aunque exista la compra local', async () => {
    prismaMock.creditPackPurchase.findFirst.mockResolvedValue(compraLocal() as any)
    mockStripeCheckoutRetrieve.mockResolvedValue(sesion({}, { source: '' }))
    await expect(consultar()).rejects.toMatchObject({ statusCode: 404 })
  })

  it('🔴 sesión de OTRA sucursal → 404', async () => {
    mockStripeCheckoutRetrieve.mockResolvedValue(sesion({}, { venueId: 'otra' }))
    await expect(consultar()).rejects.toMatchObject({ statusCode: 404 })
  })

  it('🔴 sesión que no es de paquete → 404', async () => {
    mockStripeCheckoutRetrieve.mockResolvedValue(sesion({}, { type: 'reservation_deposit' }))
    await expect(consultar()).rejects.toMatchObject({ statusCode: 404 })
  })

  it('🔴 más de 48 h después de la compra → 404', async () => {
    prismaMock.creditPackPurchase.findFirst.mockResolvedValue(compraLocal({ purchasedAt: hace(48 * 60 + 1) }) as any)
    mockStripeCheckoutRetrieve.mockResolvedValue(sesion())
    await expect(consultar()).rejects.toMatchObject({ statusCode: 404 })
  })

  it('sin compra local y sesión de hace más de 48 h → 404', async () => {
    mockStripeCheckoutRetrieve.mockResolvedValue(sesion({ created: seg(hace(48 * 60 + 1)), payment_status: 'unpaid', status: 'open' }))
    await expect(consultar()).rejects.toMatchObject({ statusCode: 404 })
  })

  it('🔴 pagada en Stripe y sin compra local 2+ min después del cobro → PAID_EN_REVISION con ref = últimos 8 de la sesión', async () => {
    mockStripeCheckoutRetrieve.mockResolvedValue(sesion())
    await expect(consultar()).resolves.toEqual({ status: 'PAID_EN_REVISION', ref: 'E5F6G7H8' })
  })

  it('pagada hace menos de 2 min (el aviso de Stripe va en camino) → OPEN, nunca «en revisión» antes de tiempo', async () => {
    mockStripeCheckoutRetrieve.mockResolvedValue(
      sesion({ payment_intent: { created: seg(hace(2)), latest_charge: { created: seg(hace(1)) } } }),
    )
    await expect(consultar()).resolves.toEqual({ status: 'OPEN' })
  })

  it('pagada pero la sesión dice que cobró OTRO comercio que el que se leyó → DESCONOCIDO', async () => {
    mockStripeCheckoutRetrieve.mockResolvedValue(sesion({}, { ecommerceMerchantId: 'ecm-viejo' }))
    await expect(consultar()).resolves.toEqual({ status: 'DESCONOCIDO' })
  })

  it('vencida → EXPIRED; abierta sin pagar → OPEN', async () => {
    mockStripeCheckoutRetrieve.mockResolvedValueOnce(sesion({ status: 'expired', payment_status: 'unpaid' }))
    await expect(consultar()).resolves.toEqual({ status: 'EXPIRED' })
    mockStripeCheckoutRetrieve.mockResolvedValueOnce(sesion({ status: 'open', payment_status: 'unpaid' }))
    await expect(consultar()).resolves.toEqual({ status: 'OPEN' })
  })

  it('🔴 Stripe no contesta (red, 429) → DESCONOCIDO, aunque exista la compra local (no se puede comprobar el origen)', async () => {
    prismaMock.creditPackPurchase.findFirst.mockResolvedValue(compraLocal() as any)
    mockStripeCheckoutRetrieve.mockRejectedValue(Object.assign(new Error('Too many requests'), { code: 'rate_limit' }))
    await expect(consultar()).resolves.toEqual({ status: 'DESCONOCIDO' })
  })

  it('Stripe no la conoce: sin compra local → 404; con compra local (cuenta cambiada) → DESCONOCIDO', async () => {
    mockStripeCheckoutRetrieve.mockRejectedValue(Object.assign(new Error('No such checkout.session'), { code: 'resource_missing' }))
    await expect(consultar()).rejects.toMatchObject({ statusCode: 404 })
    prismaMock.creditPackPurchase.findFirst.mockResolvedValue(compraLocal() as any)
    await expect(consultar()).resolves.toEqual({ status: 'DESCONOCIDO' })
  })

  it('el negocio ya no tiene cuenta Connect → DESCONOCIDO sin tocar Stripe', async () => {
    resolveMerchant.mockResolvedValue(null)
    await expect(consultar()).resolves.toEqual({ status: 'DESCONOCIDO' })
    expect(mockStripeCheckoutRetrieve).not.toHaveBeenCalled()
  })
})
