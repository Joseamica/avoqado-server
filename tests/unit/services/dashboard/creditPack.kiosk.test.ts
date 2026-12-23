/**
 * Compra de paquete en el kiosco (D3 del pizarrón, Fase 0.a del modo autoservicio).
 *
 * Antes el endpoint contestaba siempre `url: null` (leía un campo que no existe) y, aunque se
 * corrigiera el nombre, la sesión de Stripe salía SIN contacto: Stripe cobraba y el webhook
 * reventaba en `findOrCreateCustomer` — dinero cobrado, clases nunca entregadas.
 */

// Mock Stripe BEFORE any imports
const mockStripeCheckoutCreate = jest.fn()
const mockStripeCheckoutRetrieve = jest.fn()

jest.mock('stripe', () => {
  return jest.fn().mockImplementation(() => ({
    checkout: { sessions: { create: mockStripeCheckoutCreate, retrieve: mockStripeCheckoutRetrieve } },
  }))
})

import { prismaMock } from '../../../__helpers__/setup'

// El candado de ventas por sucursal (hz:ddfcd1d0:D5) no es el objeto de esta suite: se prueba en cedisSinVentas.guardias.test.ts.
jest.mock('@/services/venueSalesGuard', () => ({
  __esModule: true,
  assertVenueSalesEnabled: jest.fn(),
  assertVenueTakesOnlinePayments: jest.fn(),
}))
jest.mock('@/utils/serializableRetry', () => ({
  withSerializableRetry: jest.fn((fn: any) => fn(prismaMock)),
  withDeadlockRetry: jest.fn((fn: any) => fn(prismaMock)),
}))

jest.mock('@/services/superadmin/platformSettings.service', () => ({
  getVatRateBps: jest.fn().mockResolvedValue(1600),
}))

jest.mock('@/services/public/customerPhoneLookup', () => ({ findCustomerIdByPhone: jest.fn() }))

jest.mock('@/services/payments/ecommerceCapability', () => ({
  resolveChargeableStripeMerchant: jest.fn(),
}))

import {
  createCheckoutSession,
  createKioskPackCheckout,
  getKioskPackCheckoutStatus,
} from '../../../../src/services/dashboard/creditPack.public.service'
import { BadRequestError, ForbiddenError, NotFoundError } from '../../../../src/errors/AppError'
import { findCustomerIdByPhone as findCustomerIdByPhoneReal } from '@/services/public/customerPhoneLookup'
import { resolveChargeableStripeMerchant as resolveMerchantReal } from '@/services/payments/ecommerceCapability'
import { Decimal } from '@prisma/client/runtime/library'

const findCustomerIdByPhone = findCustomerIdByPhoneReal as jest.Mock
const resolveChargeableStripeMerchant = resolveMerchantReal as jest.Mock

const VENUE_ID = 'venue-123'
const CUSTOMER_ID = 'cust-456'
const PACK_ID = 'pack-123'
const PHONE = '+525512345678'
const MERCHANT = { id: 'm1', platformFeeBps: 100, providerCredentials: { connectAccountId: 'acct_1' } }
const STRIPE_SESSION = { id: 'cs_test_1', url: 'https://checkout.stripe.com/c/cs_test_1', expires_at: 1793200000 }

const createMockPack = () => ({
  id: PACK_ID,
  venueId: VENUE_ID,
  name: '10 clases',
  description: null,
  price: new Decimal(1500),
  currency: 'MXN',
  validityDays: 30,
  maxPerCustomer: null,
  active: true,
  // hz:e681e423:D1: la foto de lo que se cobra viaja en la sesión; un paquete sin productos no abre el pago.
  items: [{ id: 'item-1', creditPackId: PACK_ID, productId: 'prod-clase', quantity: 10, unlimited: false }],
})

/** Una compra guardada como la lee el recibo (lo que guardó + el nombre del paquete y de cada clase). */
const compraGuardada = (extra: Record<string, unknown> = {}) => ({
  id: 'cmpra000000000000a1b2c3d4',
  amountPaid: new Decimal(1250),
  currency: 'USD',
  expiresAt: new Date('2026-12-30T15:00:00.000Z'),
  purchasedAt: new Date('2026-11-30T15:00:00.000Z'),
  receiptSnapshot: null,
  creditPack: { name: 'Paquete 20', currency: 'MXN' },
  venue: { name: 'Un negocio', timezone: 'America/Mexico_City' },
  itemBalances: [
    { originalQuantity: 20, unlimited: false, product: { name: 'Clase de yoga', type: 'CLASS' }, alsoCovers: [] },
    { originalQuantity: 99999, unlimited: true, product: { name: 'Pilates', type: 'CLASS' }, alsoCovers: [] },
  ],
  ...extra,
})

function mocksDeVenta() {
  resolveChargeableStripeMerchant.mockResolvedValue(MERCHANT)
  prismaMock.venue.findUnique.mockResolvedValue({ slug: 'estudio-demo' } as any)
  prismaMock.creditPack.findFirst.mockResolvedValue(createMockPack() as any)
  mockStripeCheckoutCreate.mockResolvedValue(STRIPE_SESSION)
}

beforeEach(() => {
  // clearAllMocks no borra los mockResolvedValue: sin esto, el switch de aprobación de una prueba
  // se quedaría prendido en las siguientes.
  prismaMock.reservationSettings.findUnique.mockResolvedValue(null)
})

describe('createKioskPackCheckout', () => {
  it('teléfono de una clienta existente → la sesión lleva su customerId y el teléfono', async () => {
    mocksDeVenta()
    findCustomerIdByPhone.mockResolvedValue(CUSTOMER_ID)
    prismaMock.customer.findFirst.mockResolvedValue({ id: CUSTOMER_ID } as any)

    const out = await createKioskPackCheckout({ venueId: VENUE_ID, packId: PACK_ID, phone: PHONE })

    expect(out).toEqual({ url: STRIPE_SESSION.url, sessionId: 'cs_test_1', expiresAt: new Date(1793200000 * 1000).toISOString() })
    expect(prismaMock.customer.findFirst).toHaveBeenCalledWith({ where: { id: CUSTOMER_ID, venueId: VENUE_ID }, select: { id: true } })
    const [params, options] = mockStripeCheckoutCreate.mock.calls[0]
    expect(params.metadata).toMatchObject({
      type: 'credit_pack_purchase',
      venueId: VENUE_ID,
      packId: PACK_ID,
      customerId: CUSTOMER_ID,
      customerPhone: PHONE,
    })
    expect(options).toEqual(expect.objectContaining({ stripeAccount: 'acct_1' }))
    // 30-nov: la alumna regresa a la página que confirma SU compra; Stripe pone el id literal. La cancelación, como antes.
    expect(params.success_url).toMatch(/\/estudio-demo\/compra\?s=\{CHECKOUT_SESSION_ID\}$/)
    expect(params.cancel_url).toMatch(/\/estudio-demo\?packs=1$/)
    expect(params.metadata.source).toBe('kiosk')
  })

  it('🔒 nunca le enseña a quien escanea el correo de la ficha que encontró por teléfono', async () => {
    // El kiosco está en la entrada: cualquiera teclea cualquier número. Si la sesión llevara el
    // correo de esa ficha, la página de Stripe lo pintaría en el teléfono de quien escanea.
    mocksDeVenta()
    findCustomerIdByPhone.mockResolvedValue(CUSTOMER_ID)
    prismaMock.customer.findFirst.mockResolvedValue({ id: CUSTOMER_ID, email: 'ana@x.mx' } as any)

    await createKioskPackCheckout({ venueId: VENUE_ID, packId: PACK_ID, phone: PHONE })

    const [params] = mockStripeCheckoutCreate.mock.calls[0]
    expect(params).not.toHaveProperty('customer_email')
    expect(params.metadata).not.toHaveProperty('customerEmail')
  })

  it('🔴 la sesión sólo acepta TARJETA: un pago diferido (OXXO) se cobraría sin entregar las clases', async () => {
    // Codex r1 (D3): con OXXO prendido en la cuenta Connect, `checkout.session.completed` llega sin pagar,
    // el webhook no entrega y nadie atiende `async_payment_succeeded`.
    mocksDeVenta()
    findCustomerIdByPhone.mockResolvedValue(null)

    await createKioskPackCheckout({ venueId: VENUE_ID, packId: PACK_ID, phone: PHONE })

    expect(mockStripeCheckoutCreate.mock.calls[0][0].payment_method_types).toEqual(['card'])
  })

  it('teléfono que no está en el negocio → sesión de invitada: customerPhone y SIN customerId', async () => {
    mocksDeVenta()
    findCustomerIdByPhone.mockResolvedValue(null)

    await createKioskPackCheckout({ venueId: VENUE_ID, packId: PACK_ID, phone: PHONE })

    const meta = mockStripeCheckoutCreate.mock.calls[0][0].metadata
    expect(meta.customerPhone).toBe(PHONE)
    expect(meta).not.toHaveProperty('customerId')
    expect(prismaMock.customer.findFirst).not.toHaveBeenCalled()
  })

  it('Stripe sin url → BadRequestError; nunca contesta { url: null }', async () => {
    mocksDeVenta()
    findCustomerIdByPhone.mockResolvedValue(null)
    mockStripeCheckoutCreate.mockResolvedValue({ ...STRIPE_SESSION, url: null })

    await expect(createKioskPackCheckout({ venueId: VENUE_ID, packId: PACK_ID, phone: PHONE })).rejects.toBeInstanceOf(BadRequestError)
  })

  it('local inexistente → NotFoundError y no se toca Stripe', async () => {
    prismaMock.venue.findUnique.mockResolvedValue(null)

    await expect(createKioskPackCheckout({ venueId: VENUE_ID, packId: PACK_ID, phone: PHONE })).rejects.toBeInstanceOf(NotFoundError)
    expect(mockStripeCheckoutCreate).not.toHaveBeenCalled()
  })

  it('🔴 negocio que exige cuenta aprobada y teléfono nuevo → 403, NUNCA 401 (un 401 le cierra la sesión al aparato)', async () => {
    mocksDeVenta()
    findCustomerIdByPhone.mockResolvedValue(null)
    prismaMock.reservationSettings.findUnique.mockResolvedValue({ requireCustomerApproval: true } as any)

    const err = await createKioskPackCheckout({ venueId: VENUE_ID, packId: PACK_ID, phone: PHONE }).catch(e => e)

    expect(err).toBeInstanceOf(ForbiddenError)
    expect(err.statusCode).toBe(403)
    expect(mockStripeCheckoutCreate).not.toHaveBeenCalled()
  })
})

describe('createCheckoutSession (regresión: widget y app de clientes siguen leyendo checkoutUrl)', () => {
  it('sigue devolviendo checkoutUrl y ahora también sessionId y expiresAt', async () => {
    mocksDeVenta()
    mockStripeCheckoutCreate.mockResolvedValue({ id: 'cs_w', url: 'https://checkout.stripe.com/c/cs_w' })

    const out = await createCheckoutSession(VENUE_ID, PACK_ID, 'maria@x.mx', PHONE, 'https://ok', 'https://cancel')

    expect(out).toEqual({ checkoutUrl: 'https://checkout.stripe.com/c/cs_w', sessionId: 'cs_w', expiresAt: null })
    // El widget sí manda el correo que escribió quien compra: eso no cambia.
    expect(mockStripeCheckoutCreate.mock.calls[0][0].customer_email).toBe('maria@x.mx')
  })

  it('🔴 el widget también: sólo tarjeta (mismo hueco del pago diferido)', async () => {
    mocksDeVenta()
    mockStripeCheckoutCreate.mockResolvedValue({ id: 'cs_w', url: 'https://checkout.stripe.com/c/cs_w' })

    await createCheckoutSession(VENUE_ID, PACK_ID, 'maria@x.mx', PHONE, 'https://ok', 'https://cancel')

    expect(mockStripeCheckoutCreate.mock.calls[0][0].payment_method_types).toEqual(['card'])
  })
})

describe('createCheckoutSession · el WIDGET manda lo que enseñó (hz:79185340:D6)', () => {
  const widget = (shown?: { priceCents: number; validityDays: number | null; startsOnFirstClass?: boolean }) =>
    createCheckoutSession(VENUE_ID, PACK_ID, 'ana@x.mx', PHONE, 'https://s', 'https://c', { customerId: null, shown })

  it('«desde la primera clase» distinto al paquete → 409 KIOSK_PACK_CHANGED sin abrir Stripe', async () => {
    mocksDeVenta()
    prismaMock.creditPack.findFirst.mockResolvedValue({ ...createMockPack(), validityStartsOnFirstClass: true } as any)
    await expect(widget({ priceCents: 150000, validityDays: 30, startsOnFirstClass: false })).rejects.toMatchObject({
      statusCode: 409,
      code: 'KIOSK_PACK_CHANGED',
    })
    expect(mockStripeCheckoutCreate).not.toHaveBeenCalled()
  })

  it('sin shown (widget anterior) o con lo mismo → compra como hoy', async () => {
    mocksDeVenta()
    await widget()
    await widget({ priceCents: 150000, validityDays: 30, startsOnFirstClass: false })
    expect(mockStripeCheckoutCreate).toHaveBeenCalledTimes(2)
  })
})

describe('getKioskPackCheckoutStatus', () => {
  it('PAID cuando ya existe la compra de esa sesión EN ESTE negocio, sin preguntarle a Stripe', async () => {
    prismaMock.creditPackPurchase.findFirst.mockResolvedValue(compraGuardada() as any)

    await expect(getKioskPackCheckoutStatus({ venueId: VENUE_ID, sessionId: 'cs_test_1' })).resolves.toMatchObject({ status: 'PAID' })
    expect(prismaMock.creditPackPurchase.findFirst).toHaveBeenCalledWith({
      where: { stripeCheckoutSessionId: 'cs_test_1', venueId: VENUE_ID },
      select: expect.objectContaining({ id: true, amountPaid: true, currency: true }),
    })
    expect(mockStripeCheckoutRetrieve).not.toHaveBeenCalled()
  })

  it('con PAID va el recibo (contrato §2), de lo que GUARDÓ la compra y SIN nombre ni correo de la alumna', async () => {
    prismaMock.creditPackPurchase.findFirst.mockResolvedValue(compraGuardada() as any)

    const out = await getKioskPackCheckoutStatus({ venueId: VENUE_ID, sessionId: 'cs_test_1' })

    expect(out).toEqual({
      status: 'PAID',
      purchase: {
        ref: 'A1B2C3D4',
        packName: 'Paquete 20',
        items: [
          { name: 'Clase de yoga', qty: 20, unlimited: false },
          { name: 'Pilates', qty: 99999, unlimited: true },
        ],
        // r1 #15: el total lo cuenta el SERVIDOR; con un Ilimitado no hay total.
        totalClasses: null,
        unlimited: true,
        amountPaidCents: 125000,
        // La moneda del COBRO, no la del paquete (que la dueña pudo cambiar después).
        currency: 'USD',
        expiresAt: '2026-12-30T15:00:00.000Z',
        // hz:05efe1a4:D2: con esto la pantalla dice «clases» o «créditos», y «primera clase» o «primera cita».
        productTypes: ['CLASS'],
        purchasedAt: '2026-11-30T15:00:00.000Z',
        venueName: 'Un negocio',
        // r1 #14: la zona de la sucursal, para que el celular formatee las fechas como la D3.
        timeZone: 'America/Mexico_City',
      },
    })
    expect(JSON.stringify(out)).not.toMatch(/firstName|email|Ana/)
  })

  // hz:79185340:D6: una compra sin estrenar no tiene fecha; el recibo lleva sus días para decir «Empieza en tu primera clase».
  it('🔴 D6: una compra sin estrenar lleva daysFromFirstClass y su expiresAt null; la normal no trae el campo', async () => {
    prismaMock.creditPackPurchase.findFirst.mockResolvedValue(compraGuardada({ expiresAt: null, daysFromFirstClass: 30 }) as any)
    const sinEstrenar = await getKioskPackCheckoutStatus({ venueId: VENUE_ID, sessionId: 'cs_test_1' })
    expect(sinEstrenar.purchase).toMatchObject({ expiresAt: null, daysFromFirstClass: 30 })
    expect(prismaMock.creditPackPurchase.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ select: expect.objectContaining({ daysFromFirstClass: true }) }),
    )

    prismaMock.creditPackPurchase.findFirst.mockResolvedValue(compraGuardada({ daysFromFirstClass: null }) as any)
    const normal = await getKioskPackCheckoutStatus({ venueId: VENUE_ID, sessionId: 'cs_test_1' })
    expect(normal.purchase).not.toHaveProperty('daysFromFirstClass')
  })

  it('hz:05efe1a4:D2 · el recibo dice los tipos de TODO lo que cubre cada renglón, y los lee de la base', async () => {
    const facial = { originalQuantity: 8, unlimited: false, product: { name: 'Facial', type: 'APPOINTMENTS_SERVICE' }, alsoCovers: [] }
    const conYoga = { ...facial, alsoCovers: [{ productId: 'yoga', product: { name: 'Yoga', type: 'CLASS' } }] }
    for (const [itemBalances, tipos] of [
      [[facial], ['APPOINTMENTS_SERVICE']],
      [
        [conYoga, facial],
        ['APPOINTMENTS_SERVICE', 'CLASS'],
      ],
    ]) {
      prismaMock.creditPackPurchase.findFirst.mockResolvedValue(compraGuardada({ itemBalances }) as any)
      const out = await getKioskPackCheckoutStatus({ venueId: VENUE_ID, sessionId: 'cs_test_1' })
      expect(out.purchase?.productTypes).toEqual(tipos)
    }
    const { select } = prismaMock.creditPackPurchase.findFirst.mock.calls[0][0] as any
    expect(select.itemBalances.select).toMatchObject({
      product: { select: { type: true } },
      alsoCovers: { select: { product: { select: { type: true } } } },
    })
  })

  it('compra de antes del 30-nov (sin moneda guardada) → la del paquete', async () => {
    prismaMock.creditPackPurchase.findFirst.mockResolvedValue(compraGuardada({ currency: null }) as any)

    const out = await getKioskPackCheckoutStatus({ venueId: VENUE_ID, sessionId: 'cs_test_1' })
    expect(out.purchase?.currency).toBe('MXN')
  })

  it('EXPIRED cuando Stripe dice expired', async () => {
    prismaMock.creditPackPurchase.findFirst.mockResolvedValue(null)
    resolveChargeableStripeMerchant.mockResolvedValue(MERCHANT)
    mockStripeCheckoutRetrieve.mockResolvedValue({ status: 'expired', metadata: { type: 'credit_pack_purchase', venueId: VENUE_ID } })

    await expect(getKioskPackCheckoutStatus({ venueId: VENUE_ID, sessionId: 'cs_test_1' })).resolves.toEqual({ status: 'EXPIRED' })
  })

  it('OPEN cuando Stripe ya cobró pero el webhook todavía no entrega (las clases aún no son suyas)', async () => {
    prismaMock.creditPackPurchase.findFirst.mockResolvedValue(null)
    resolveChargeableStripeMerchant.mockResolvedValue(MERCHANT)
    mockStripeCheckoutRetrieve.mockResolvedValue({
      status: 'complete',
      payment_status: 'paid',
      metadata: { type: 'credit_pack_purchase', venueId: VENUE_ID },
    })

    await expect(getKioskPackCheckoutStatus({ venueId: VENUE_ID, sessionId: 'cs_test_1' })).resolves.toEqual({ status: 'OPEN' })
  })

  it('sesión de otro negocio → NotFoundError', async () => {
    prismaMock.creditPackPurchase.findFirst.mockResolvedValue(null)
    resolveChargeableStripeMerchant.mockResolvedValue(MERCHANT)
    mockStripeCheckoutRetrieve.mockResolvedValue({ status: 'expired', metadata: { type: 'credit_pack_purchase', venueId: 'otro' } })

    await expect(getKioskPackCheckoutStatus({ venueId: VENUE_ID, sessionId: 'cs_test_1' })).rejects.toBeInstanceOf(NotFoundError)
  })

  it('sesión que no es de paquete (p. ej. un depósito de reserva) → NotFoundError', async () => {
    prismaMock.creditPackPurchase.findFirst.mockResolvedValue(null)
    resolveChargeableStripeMerchant.mockResolvedValue(MERCHANT)
    mockStripeCheckoutRetrieve.mockResolvedValue({ status: 'open', metadata: { type: 'reservation_deposit', venueId: VENUE_ID } })

    await expect(getKioskPackCheckoutStatus({ venueId: VENUE_ID, sessionId: 'cs_test_1' })).rejects.toBeInstanceOf(NotFoundError)
  })

  it('Stripe no la conoce → NotFoundError', async () => {
    prismaMock.creditPackPurchase.findFirst.mockResolvedValue(null)
    resolveChargeableStripeMerchant.mockResolvedValue(MERCHANT)
    mockStripeCheckoutRetrieve.mockRejectedValue(Object.assign(new Error('No such checkout.session'), { code: 'resource_missing' }))

    await expect(getKioskPackCheckoutStatus({ venueId: VENUE_ID, sessionId: 'cs_test_1' })).rejects.toBeInstanceOf(NotFoundError)
  })

  it('sin cuenta Connect del negocio → OPEN (no inventa un desenlace)', async () => {
    prismaMock.creditPackPurchase.findFirst.mockResolvedValue(null)
    resolveChargeableStripeMerchant.mockResolvedValue(null)

    await expect(getKioskPackCheckoutStatus({ venueId: VENUE_ID, sessionId: 'cs_test_1' })).resolves.toEqual({ status: 'OPEN' })
    expect(mockStripeCheckoutRetrieve).not.toHaveBeenCalled()
  })

  it('consulta a Stripe en la cuenta Connect del negocio', async () => {
    prismaMock.creditPackPurchase.findFirst.mockResolvedValue(null)
    resolveChargeableStripeMerchant.mockResolvedValue(MERCHANT)
    mockStripeCheckoutRetrieve.mockResolvedValue({ status: 'open', metadata: { type: 'credit_pack_purchase', venueId: VENUE_ID } })

    await getKioskPackCheckoutStatus({ venueId: VENUE_ID, sessionId: 'cs_test_1' })

    expect(mockStripeCheckoutRetrieve).toHaveBeenCalledWith('cs_test_1', undefined, { stripeAccount: 'acct_1' })
  })
})

describe('createKioskPackCheckout · «El paquete cambió» (cotejo en la misma lectura que alimenta a Stripe)', () => {
  const preparar = (pack: Record<string, unknown> = {}) => {
    mocksDeVenta()
    prismaMock.creditPack.findFirst.mockResolvedValue({ ...createMockPack(), ...pack } as any)
    findCustomerIdByPhone.mockResolvedValue(null)
  }
  const kiosko = (shown?: { priceCents: number; validityDays: number | null; startsOnFirstClass?: boolean }) =>
    createKioskPackCheckout({ venueId: VENUE_ID, packId: PACK_ID, phone: PHONE, shown })

  it('lo que enseñó coincide → crea la sesión y Stripe cobra shown.priceCents', async () => {
    preparar()
    await kiosko({ priceCents: 150000, validityDays: 30 })
    expect(mockStripeCheckoutCreate.mock.calls[0][0].line_items[0].price_data.unit_amount).toBe(150000)
  })

  it('el precio cambió entre la lista y el pago → 409 KIOSK_PACK_CHANGED y Stripe no se llama', async () => {
    preparar({ price: new Decimal(1800) })
    await expect(kiosko({ priceCents: 150000, validityDays: 30 })).rejects.toMatchObject({
      statusCode: 409,
      code: 'KIOSK_PACK_CHANGED',
      message: 'El paquete cambió. Revísalo antes de pagar.',
    })
    expect(mockStripeCheckoutCreate).not.toHaveBeenCalled()
  })

  it('la vigencia cambió de 30 a 7 → 409 y Stripe no se llama', async () => {
    preparar({ validityDays: 7 })
    await expect(kiosko({ priceCents: 150000, validityDays: 30 })).rejects.toMatchObject({ statusCode: 409, code: 'KIOSK_PACK_CHANGED' })
    expect(mockStripeCheckoutCreate).not.toHaveBeenCalled()
  })

  it('sin vigencia (null) contra null → pasa', async () => {
    preparar({ validityDays: null })
    await kiosko({ priceCents: 150000, validityDays: null })
    expect(mockStripeCheckoutCreate).toHaveBeenCalledTimes(1)
  })

  it('app vieja sin `shown` → como hoy', async () => {
    preparar({ price: new Decimal(1800), validityDays: 7 })
    await kiosko()
    expect(mockStripeCheckoutCreate).toHaveBeenCalledTimes(1)
  })

  // hz:79185340:D6: «Contar los días desde la primera clase reservada» también es parte de lo que la alumna vio.
  it('D6: la lista decía con fecha y hoy es «desde la primera clase» → 409 y Stripe no se llama', async () => {
    preparar({ validityStartsOnFirstClass: true })
    await expect(kiosko({ priceCents: 150000, validityDays: 30, startsOnFirstClass: false })).rejects.toMatchObject({
      statusCode: 409,
      code: 'KIOSK_PACK_CHANGED',
      message: 'El paquete cambió. Revísalo antes de pagar.',
    })
    expect(mockStripeCheckoutCreate).not.toHaveBeenCalled()
  })

  it('D6: al revés (la dueña lo apagó) → 409 y Stripe no se llama', async () => {
    preparar({ validityStartsOnFirstClass: false })
    await expect(kiosko({ priceCents: 150000, validityDays: 30, startsOnFirstClass: true })).rejects.toMatchObject({
      statusCode: 409,
      code: 'KIOSK_PACK_CHANGED',
    })
    expect(mockStripeCheckoutCreate).not.toHaveBeenCalled()
  })

  it('D6: coincide → crea la sesión, con firstClass en la metadata', async () => {
    preparar({ validityStartsOnFirstClass: true })
    await kiosko({ priceCents: 150000, validityDays: 30, startsOnFirstClass: true })
    expect(mockStripeCheckoutCreate).toHaveBeenCalledTimes(1)
    expect(mockStripeCheckoutCreate.mock.calls[0][0].metadata.firstClass).toBe('30')
  })

  it('D6: kiosco anterior sin startsOnFirstClass → compra como hoy aunque el paquete lo tenga', async () => {
    preparar({ validityStartsOnFirstClass: true })
    await kiosko({ priceCents: 150000, validityDays: 30 })
    expect(mockStripeCheckoutCreate).toHaveBeenCalledTimes(1)
  })

  it('el paquete se lee UNA sola vez en el camino del kiosco', async () => {
    preparar()
    await kiosko({ priceCents: 150000, validityDays: 30 })
    expect(prismaMock.creditPack.findFirst).toHaveBeenCalledTimes(1)
  })
})
