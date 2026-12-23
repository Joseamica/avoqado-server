// Mock Stripe BEFORE any imports
const mockStripeCheckoutCreate = jest.fn()
const mockStripeCheckoutRetrieve = jest.fn()
const mockStripeProductsCreate = jest.fn()
const mockStripePricesCreate = jest.fn()

jest.mock('stripe', () => {
  return jest.fn().mockImplementation(() => ({
    checkout: {
      sessions: {
        create: mockStripeCheckoutCreate,
        retrieve: mockStripeCheckoutRetrieve,
      },
    },
    products: {
      create: mockStripeProductsCreate,
    },
    prices: {
      create: mockStripePricesCreate,
    },
  }))
})

import { prismaMock } from '../../../__helpers__/setup'

// Mock reservation service helpers used by credit-pack fulfillment.
// El candado de ventas por sucursal (hz:ddfcd1d0:D5) no es el objeto de esta suite: se prueba en cedisSinVentas.guardias.test.ts.
jest.mock('@/services/venueSalesGuard', () => ({ __esModule: true, assertVenueSalesEnabled: jest.fn() }))
jest.mock('@/services/dashboard/reservation.dashboard.service', () => ({
  generateConfirmationCode: jest.fn().mockReturnValue('RES-ABC123'),
}))

jest.mock('@/utils/serializableRetry', () => ({
  withSerializableRetry: jest.fn((fn: any) => fn(prismaMock)),
  withDeadlockRetry: jest.fn((fn: any) => fn(prismaMock)),
}))

// Deterministic VAT rate for the application-fee calc (createCheckoutSession).
jest.mock('@/services/superadmin/platformSettings.service', () => ({
  getVatRateBps: jest.fn().mockResolvedValue(1600),
}))

import {
  getAvailablePacks,
  lookupCustomerCredits,
  createCheckoutSession,
  fulfillPurchase,
  checkRedemptionEligibility,
  refundCreditsForReservation,
  versionDeLoMostrado,
} from '../../../../src/services/dashboard/creditPack.public.service'
import { BadRequestError, NotFoundError } from '../../../../src/errors/AppError'
import { UNLIMITED_LATE_CANCEL_MARK } from '../../../../src/services/credits/ilimitado'
import { CreditPurchaseStatus } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import { PAQUETE_VENDIBLE_EN_LINEA } from '../../../../src/services/credits/paqueteVendible'
import { OTRAS_CLASES } from '../../../../src/services/credits/coberturaDelSaldo'

// ==========================================
// HELPERS
// ==========================================

const VENUE_ID = 'venue-123'
const CUSTOMER_ID = 'cust-456'
const PACK_ID = 'pack-123'
const BALANCE_ID = 'balance-789'

// Future expiration date for ACTIVE purchase mocks. Computed relative to "now" so it
// never goes stale — a hardcoded absolute date becomes a time-bomb the moment it passes.
const FUTURE_EXPIRES_AT = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000)

const createMockPack = (overrides: Record<string, any> = {}) => ({
  id: PACK_ID,
  venueId: VENUE_ID,
  name: 'Pack Fitness',
  description: null,
  price: new Decimal(600),
  currency: 'MXN',
  validityDays: 90,
  maxPerCustomer: null,
  active: true,
  displayOrder: 0,
  stripeProductId: 'prod_test',
  stripePriceId: 'price_test',
  createdAt: new Date('2026-01-01'),
  updatedAt: new Date('2026-01-01'),
  items: [
    {
      id: 'item-1',
      creditPackId: PACK_ID,
      productId: 'prod-yoga',
      quantity: 10,
      product: {
        id: 'prod-yoga',
        name: 'Yoga',
        type: 'CLASS',
        price: new Decimal(100),
        imageUrl: null,
        duration: 60,
      },
    },
    {
      id: 'item-2',
      creditPackId: PACK_ID,
      productId: 'prod-shake',
      quantity: 2,
      product: {
        id: 'prod-shake',
        name: 'Shake',
        type: 'FOOD_AND_BEV',
        price: new Decimal(80),
        imageUrl: null,
        duration: null,
      },
    },
  ],
  ...overrides,
})

const createMockCustomer = (overrides: Record<string, any> = {}) => ({
  id: CUSTOMER_ID,
  venueId: VENUE_ID,
  firstName: 'Maria',
  lastName: 'Garcia',
  email: 'maria@example.com',
  phone: '+525551234567',
  totalSpent: new Decimal(1200),
  createdAt: new Date('2026-01-01'),
  updatedAt: new Date('2026-01-01'),
  ...overrides,
})

const createMockPurchase = (overrides: Record<string, any> = {}) => ({
  id: 'purchase-001',
  venueId: VENUE_ID,
  customerId: CUSTOMER_ID,
  creditPackId: PACK_ID,
  stripeCheckoutSessionId: 'cs_test_abc123',
  stripePaymentIntentId: 'pi_test_abc123',
  amountPaid: new Decimal(600),
  status: CreditPurchaseStatus.ACTIVE,
  expiresAt: FUTURE_EXPIRES_AT,
  createdAt: new Date('2026-03-01'),
  updatedAt: new Date('2026-03-01'),
  ...overrides,
})

const createMockBalance = (overrides: Record<string, any> = {}) => ({
  id: BALANCE_ID,
  creditPackPurchaseId: 'purchase-001',
  creditPackItemId: 'item-1',
  productId: 'prod-yoga',
  originalQuantity: 10,
  remainingQuantity: 8,
  ...overrides,
})

// ==========================================
// TESTS
// ==========================================

describe('CreditPack Public Service', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    // La búsqueda del teléfono guardado con otro formato no encuentra a nadie, salvo que la prueba diga otra cosa.
    prismaMock.$queryRaw.mockResolvedValue([])
  })

  // ==========================================
  // getAvailablePacks
  // ==========================================

  describe('getAvailablePacks', () => {
    it('should return active packs with items and product details', async () => {
      const pack1 = createMockPack()
      const pack2 = createMockPack({
        id: 'pack-456',
        name: 'Pack Premium',
        price: new Decimal(1200),
        displayOrder: 1,
      })

      prismaMock.creditPack.findMany.mockResolvedValue([pack1, pack2])

      const result = await getAvailablePacks(VENUE_ID)

      expect(result).toHaveLength(2)
      expect(result[0]).toEqual(pack1)
      expect(result[1]).toEqual(pack2)
      expect(result[0].items).toHaveLength(2)
      expect(result[0].items[0].product.name).toBe('Yoga')
      expect(result[0].items[1].product.name).toBe('Shake')

      expect(prismaMock.creditPack.findMany).toHaveBeenCalledWith({
        where: { venueId: VENUE_ID, active: true, ...PAQUETE_VENDIBLE_EN_LINEA },
        include: {
          items: {
            include: {
              product: {
                select: {
                  id: true,
                  name: true,
                  type: true,
                  price: true,
                  imageUrl: true,
                  duration: true,
                  allowCreditRedemption: true,
                  active: true,
                  deletedAt: true,
                },
              },
              ...OTRAS_CLASES,
            },
          },
        },
        orderBy: { displayOrder: 'asc' },
      })
    })

    it('should return empty array when no active packs exist', async () => {
      prismaMock.creditPack.findMany.mockResolvedValue([])

      const result = await getAvailablePacks(VENUE_ID)

      expect(result).toEqual([])
      expect(result).toHaveLength(0)
    })

    it('should filter packs by productId when provided', async () => {
      const packWithYoga = createMockPack()
      const packWithoutYoga = createMockPack({
        id: 'pack-no-yoga',
        name: 'Pack Sin Yoga',
        items: [
          {
            id: 'item-3',
            creditPackId: 'pack-no-yoga',
            productId: 'prod-pilates',
            quantity: 5,
            product: {
              id: 'prod-pilates',
              name: 'Pilates',
              type: 'CLASS',
              price: new Decimal(120),
              imageUrl: null,
              duration: 45,
            },
          },
        ],
      })

      prismaMock.creditPack.findMany.mockResolvedValue([packWithYoga, packWithoutYoga])

      const result = await getAvailablePacks(VENUE_ID, 'prod-yoga')

      expect(result).toHaveLength(1)
      expect(result[0].id).toBe(PACK_ID)
      expect(result[0].items.some((item: any) => item.productId === 'prod-yoga')).toBe(true)
    })

    // hz:58b8415a:D2: con el horario, cada paquete en venta dice si su vigencia (entrega ahora + días) llega a él.
    it('D2: con startsAt cada paquete dice llegaAlHorario', async () => {
      prismaMock.creditPack.findMany.mockResolvedValue([
        createMockPack({ id: 'corto', validityDays: 1 }),
        createMockPack({ id: 'largo', validityDays: 90 }),
        createMockPack({ id: 'sin-vigencia', validityDays: null }),
      ])
      const enDiezDias = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000)
      const r = (await getAvailablePacks(VENUE_ID, undefined, enDiezDias)) as any[]
      expect(r.map(p => [p.id, p.llegaAlHorario])).toEqual([
        ['corto', false],
        ['largo', true],
        ['sin-vigencia', true],
      ])
    })

    it('D2 (regresión): sin startsAt los paquetes salen como siempre', async () => {
      const pack = createMockPack()
      prismaMock.creditPack.findMany.mockResolvedValue([pack])
      expect(await getAvailablePacks(VENUE_ID)).toEqual([pack])
    })

    it('should exclude inactive packs', async () => {
      prismaMock.creditPack.findMany.mockResolvedValue([])

      const result = await getAvailablePacks(VENUE_ID)

      expect(result).toEqual([])
      // The query itself filters active: true
      expect(prismaMock.creditPack.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { venueId: VENUE_ID, active: true, ...PAQUETE_VENDIBLE_EN_LINEA },
        }),
      )
    })
  })

  // ==========================================
  // lookupCustomerCredits
  // ==========================================

  // Fase 0.B (auditoría 2, P1 "canje invitado"): el balance es dato de CUENTA. Se consulta
  // por el customerId de la sesión, nunca por email/teléfono de la query — con contacto,
  // cualquiera que supiera tu email veía tus compras y obtenía un balanceId para gastarlas.
  describe('lookupCustomerCredits (por sesión)', () => {
    it('should return customer with active purchases and balances', async () => {
      const customer = createMockCustomer()
      const purchase = createMockPurchase({
        creditPack: { name: 'Pack Fitness' },
        itemBalances: [
          {
            ...createMockBalance({ remainingQuantity: 5 }),
            product: { id: 'prod-yoga', name: 'Yoga', type: 'CLASS', imageUrl: null },
          },
        ],
      })

      prismaMock.customer.findFirst.mockResolvedValue(customer)
      prismaMock.creditPackPurchase.findMany.mockResolvedValue([purchase])

      const result = await lookupCustomerCredits(VENUE_ID, CUSTOMER_ID)

      expect(result.customer).toEqual({
        id: CUSTOMER_ID,
        firstName: 'Maria',
        lastName: 'Garcia',
        email: 'maria@example.com',
        phone: '+525551234567',
      })
      expect(result.purchases).toHaveLength(1)
      expect(result.purchases[0]).toEqual({
        ...purchase,
        itemBalances: (purchase as any).itemBalances.map((b: any) => ({ ...b, sufficient: true })),
      })
    })

    it('should return null customer when the session customer no longer exists in the venue', async () => {
      prismaMock.customer.findFirst.mockResolvedValue(null)

      const result = await lookupCustomerCredits(VENUE_ID, 'cust-borrado')

      expect(result.customer).toBeNull()
      expect(result.purchases).toEqual([])
    })

    it('🔴 sin customerId (sin sesión) → 401 CUSTOMER_AUTH_REQUIRED, sin consultar nada', async () => {
      await expect(lookupCustomerCredits(VENUE_ID, '')).rejects.toMatchObject({ statusCode: 401, code: 'CUSTOMER_AUTH_REQUIRED' })
      await expect(lookupCustomerCredits(VENUE_ID, null as any)).rejects.toMatchObject({ statusCode: 401, code: 'CUSTOMER_AUTH_REQUIRED' })
      expect(prismaMock.customer.findFirst).not.toHaveBeenCalled()
      expect(prismaMock.creditPackPurchase.findMany).not.toHaveBeenCalled()
    })

    it('🔴 busca al customer SÓLO por id + venueId — nunca por email ni teléfono', async () => {
      const customer = createMockCustomer()
      prismaMock.customer.findFirst.mockResolvedValue(customer)
      prismaMock.creditPackPurchase.findMany.mockResolvedValue([])

      await lookupCustomerCredits(VENUE_ID, CUSTOMER_ID)

      expect(prismaMock.customer.findFirst).toHaveBeenCalledTimes(1)
      expect(prismaMock.customer.findFirst).toHaveBeenCalledWith({
        where: { id: CUSTOMER_ID, venueId: VENUE_ID },
      })
    })

    it('should only return ACTIVE purchases with remaining balance', async () => {
      const customer = createMockCustomer()
      prismaMock.customer.findFirst.mockResolvedValue(customer)
      prismaMock.creditPackPurchase.findMany.mockResolvedValue([])

      await lookupCustomerCredits(VENUE_ID, CUSTOMER_ID)

      expect(prismaMock.creditPackPurchase.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            venueId: VENUE_ID,
            customerId: CUSTOMER_ID,
            status: CreditPurchaseStatus.ACTIVE,
            OR: [{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }],
          }),
          include: expect.objectContaining({
            itemBalances: expect.objectContaining({
              where: {
                remainingQuantity: { gt: 0 },
                // hz:cf6cbc51:D5: basta que acepte paquetes una de las clases del saldo.
                OR: [{ product: { allowCreditRedemption: true } }, { alsoCovers: { some: { product: { allowCreditRedemption: true } } } }],
              },
            }),
          }),
        }),
      )
    })

    it('should exclude expired purchases', async () => {
      const customer = createMockCustomer()
      prismaMock.customer.findFirst.mockResolvedValue(customer)
      prismaMock.creditPackPurchase.findMany.mockResolvedValue([])

      await lookupCustomerCredits(VENUE_ID, CUSTOMER_ID)

      // The query uses OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }]
      // which excludes purchases whose expiresAt is in the past
      const callArgs = prismaMock.creditPackPurchase.findMany.mock.calls[0][0]
      expect(callArgs.where.OR).toEqual([{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }])
    })

    // hz:58b8415a:D2: con el horario, cada saldo trae el veredicto del SERVIDOR (sirve, motivo, faltan) con los lugares pedidos.
    it('D2: con startsAt cada saldo dice si sirve y por qué no (vence antes, faltan, personal)', async () => {
      const vence = new Date('2030-01-03T06:00:00Z')
      prismaMock.customer.findFirst.mockResolvedValue(createMockCustomer())
      prismaMock.creditPackPurchase.findMany.mockResolvedValue([
        createMockPurchase({
          id: 'p-normal',
          expiresAt: vence,
          creditPack: { name: 'Pack 5' },
          itemBalances: [
            { ...createMockBalance({ id: 'b-ok', remainingQuantity: 5, unlimited: false }), product: { id: 'prod-yoga' } },
            { ...createMockBalance({ id: 'b-poco', remainingQuantity: 1, unlimited: false }), product: { id: 'prod-yoga' } },
          ],
        }),
        createMockPurchase({
          id: 'p-ilimitado',
          expiresAt: vence,
          creditPack: { name: 'Ilimitado' },
          itemBalances: [
            { ...createMockBalance({ id: 'b-pase', remainingQuantity: 99999, unlimited: true }), product: { id: 'prod-yoga' } },
          ],
        }),
      ] as any)

      const antes = await lookupCustomerCredits(VENUE_ID, CUSTOMER_ID, { seats: 2, startsAt: new Date('2030-01-02T15:00:00Z') })
      const [normal, pase] = antes.purchases as any[]
      expect(normal.itemBalances[0]).toMatchObject({ id: 'b-ok', sirve: true })
      expect(normal.itemBalances[0].motivo).toBeUndefined()
      expect(normal.itemBalances[1]).toMatchObject({ id: 'b-poco', sirve: false, motivo: 'FALTAN', faltan: 1 })
      expect(pase.itemBalances[0]).toMatchObject({ id: 'b-pase', sirve: false, motivo: 'PERSONAL' })
      expect((antes as { requestedStartsAt?: string }).requestedStartsAt).toBe('2030-01-02T15:00:00.000Z')

      const despues = await lookupCustomerCredits(VENUE_ID, CUSTOMER_ID, { seats: 1, startsAt: new Date('2030-01-04T15:00:00Z') })
      expect((despues.purchases as any[])[0].itemBalances[0]).toMatchObject({ sirve: false, motivo: 'VENCE_ANTES' })
      expect((despues.purchases as any[])[1].itemBalances[0]).toMatchObject({ sirve: false, motivo: 'VENCE_ANTES' })
    })

    it('D2 (regresión): sin startsAt la respuesta es la de siempre (sin sirve/motivo ni requestedStartsAt)', async () => {
      prismaMock.customer.findFirst.mockResolvedValue(createMockCustomer())
      prismaMock.creditPackPurchase.findMany.mockResolvedValue([
        createMockPurchase({ itemBalances: [{ ...createMockBalance(), product: { id: 'prod-yoga' } }] }),
      ] as any)
      const r = await lookupCustomerCredits(VENUE_ID, CUSTOMER_ID, { seats: 1 })
      expect((r.purchases as any[])[0].itemBalances[0]).not.toHaveProperty('sirve')
      expect(r).not.toHaveProperty('requestedStartsAt')
    })

    it('should order by expiration (soonest first)', async () => {
      const customer = createMockCustomer()
      prismaMock.customer.findFirst.mockResolvedValue(customer)
      prismaMock.creditPackPurchase.findMany.mockResolvedValue([])

      await lookupCustomerCredits(VENUE_ID, CUSTOMER_ID)

      expect(prismaMock.creditPackPurchase.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          orderBy: { expiresAt: 'asc' },
        }),
      )
    })
  })

  // ==========================================
  // createCheckoutSession
  // ==========================================

  // Fase 0.B — checkout con sesión: el customerId del token manda sobre el email del body.
  describe('createCheckoutSession — identidad de sesión (Fase 0.B)', () => {
    const successUrl = 'https://example.com/success'
    const cancelUrl = 'https://example.com/cancel'
    const merchant = () => ({
      id: 'ecm-stripe-1',
      chargesEnabled: true,
      platformFeeBps: 100,
      providerCredentials: { connectAccountId: 'acct_test_123' },
      provider: { code: 'STRIPE_CONNECT', active: true },
    })

    it('con customerId: la metadata de Stripe lleva customerId', async () => {
      prismaMock.creditPack.findFirst.mockResolvedValue(createMockPack())
      prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(merchant())
      mockStripeCheckoutCreate.mockResolvedValue({ id: 'cs_1', url: 'https://checkout.stripe.com/cs_1' })

      await createCheckoutSession(VENUE_ID, PACK_ID, 'ajeno@x.com', undefined, successUrl, cancelUrl, { customerId: 'c_sesion' })

      const [params] = mockStripeCheckoutCreate.mock.calls[0]
      expect(params.metadata).toEqual(expect.objectContaining({ customerId: 'c_sesion' }))
    })

    // D655: quien entró con Google no tiene teléfono; la tienda manda `phone: ''`. Con sesión, la compra va por su id.
    it('D655: con customerId y SIN teléfono crea el pago, sin customerPhone en la metadata', async () => {
      prismaMock.creditPack.findFirst.mockResolvedValue(createMockPack())
      prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(merchant())
      mockStripeCheckoutCreate.mockResolvedValue({ id: 'cs_1', url: 'https://checkout.stripe.com/cs_1' })

      await createCheckoutSession(VENUE_ID, PACK_ID, 'jose@x.com', '', successUrl, cancelUrl, { customerId: 'c_sesion' })

      const [params] = mockStripeCheckoutCreate.mock.calls[0]
      expect(params.metadata).toEqual(expect.objectContaining({ customerId: 'c_sesion' }))
      expect(params.metadata).not.toHaveProperty('customerPhone')
    })

    // hz:cc60a312:D1 (Codex código r6 #1): recepción movió la clase mientras la clienta pagaba; el paquete ya no llega a ella.
    it('D1: comprar para una clase que empieza en o después del vencimiento del paquete se rechaza antes de Stripe', async () => {
      prismaMock.creditPack.findFirst.mockResolvedValue(createMockPack({ validityDays: 1 }))
      prismaMock.classSession.findFirst.mockResolvedValue({ startsAt: new Date(Date.now() + 2 * 24 * 3600 * 1000) } as any)
      await expect(
        createCheckoutSession(VENUE_ID, PACK_ID, undefined, undefined, successUrl, cancelUrl, {
          customerId: 'c_sesion',
          paraLaClase: 'cs_clase',
        }),
      ).rejects.toMatchObject({ code: 'CREDIT_PACK_ENDS_BEFORE_CLASS' })
      expect(prismaMock.classSession.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'cs_clase', venueId: VENUE_ID } }),
      )
      expect(mockStripeCheckoutCreate).not.toHaveBeenCalled()
    })

    it('D1: si el paquete sí llega a la clase (o no se dice clase), se abre el pago como siempre', async () => {
      prismaMock.creditPack.findFirst.mockResolvedValue(createMockPack({ validityDays: 3 }))
      prismaMock.classSession.findFirst.mockResolvedValue({ startsAt: new Date(Date.now() + 2 * 24 * 3600 * 1000) } as any)
      prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(merchant())
      mockStripeCheckoutCreate.mockResolvedValue({ id: 'cs_1', url: 'https://checkout.stripe.com/cs_1' })
      await createCheckoutSession(VENUE_ID, PACK_ID, undefined, undefined, successUrl, cancelUrl, {
        customerId: 'c_sesion',
        paraLaClase: 'cs_clase',
      })
      await createCheckoutSession(VENUE_ID, PACK_ID, undefined, undefined, successUrl, cancelUrl, { customerId: 'c_sesion' })
      expect(mockStripeCheckoutCreate).toHaveBeenCalledTimes(2)
    })

    // hz:79185340:D6: un paquete «desde la primera clase» siempre llega a la clase para la que se compra (la estrena).
    it('D6: desde la primera clase, 3 días y una clase en 40 días → se abre el pago (no se rechaza)', async () => {
      prismaMock.creditPack.findFirst.mockResolvedValue(createMockPack({ validityDays: 3, validityStartsOnFirstClass: true }))
      prismaMock.classSession.findFirst.mockResolvedValue({ startsAt: new Date(Date.now() + 40 * 24 * 3600 * 1000) } as any)
      prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(merchant())
      mockStripeCheckoutCreate.mockResolvedValue({ id: 'cs_1', url: 'https://checkout.stripe.com/cs_1' })
      await createCheckoutSession(VENUE_ID, PACK_ID, undefined, undefined, successUrl, cancelUrl, {
        customerId: 'c_sesion',
        paraLaClase: 'cs_clase',
      })
      expect(mockStripeCheckoutCreate).toHaveBeenCalledTimes(1)
    })

    it('con customerId: maxPerCustomer cuenta por ese id, NO busca por el email del body', async () => {
      prismaMock.creditPack.findFirst.mockResolvedValue(createMockPack({ maxPerCustomer: 1 }))
      prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(merchant())
      prismaMock.creditPackPurchase.count.mockResolvedValue(1) // ya compró una

      await expect(
        createCheckoutSession(VENUE_ID, PACK_ID, 'otro@x.com', undefined, successUrl, cancelUrl, { customerId: 'c_sesion' }),
      ).rejects.toThrow(/limite/i)

      expect(prismaMock.creditPackPurchase.count).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ OR: [{ customerId: 'c_sesion' }, { customer: { juntadas: { some: { id: 'c_sesion' } } } }] }),
        }),
      )
      expect(prismaMock.customer.findFirst).not.toHaveBeenCalled()
    })

    it('sin customerId (invitado) y sin teléfono: maxPerCustomer resuelve por el correo', async () => {
      prismaMock.creditPack.findFirst.mockResolvedValue(createMockPack({ maxPerCustomer: 1 }))
      prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(merchant())
      prismaMock.customer.findUnique.mockResolvedValue({ id: 'c_por_email' })
      prismaMock.creditPackPurchase.count.mockResolvedValue(1)

      await expect(createCheckoutSession(VENUE_ID, PACK_ID, 'maria@x.com', undefined, successUrl, cancelUrl)).rejects.toThrow(/limite/i)

      expect(prismaMock.customer.findUnique).toHaveBeenCalledWith({ where: { venueId_email: { venueId: VENUE_ID, email: 'maria@x.com' } } })
    })

    it('invitado con teléfono sin ficha y correo con ficha: maxPerCustomer cuenta las compras de la ficha del correo', async () => {
      prismaMock.creditPack.findFirst.mockResolvedValue(createMockPack({ maxPerCustomer: 1 }))
      prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(merchant())
      prismaMock.customer.findUnique.mockImplementation((async ({ where }: any) =>
        where.venueId_email ? { id: 'c-correo' } : null) as any)
      prismaMock.creditPackPurchase.count.mockResolvedValue(1)

      await expect(createCheckoutSession(VENUE_ID, PACK_ID, 'maria@x.com', '+525599999999', successUrl, cancelUrl)).rejects.toThrow(
        /limite/i,
      )

      expect(prismaMock.creditPackPurchase.count).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ OR: [{ customerId: 'c-correo' }, { customer: { juntadas: { some: { id: 'c-correo' } } } }] }),
        }),
      )
    })

    // El límite cuenta por la MISMA ficha a la que irá la compra: el teléfono escrito con otro formato que el guardado no lo salta.
    it('invitado con el teléfono escrito con otro formato: maxPerCustomer cuenta por la ficha que ya existe', async () => {
      prismaMock.creditPack.findFirst.mockResolvedValue(createMockPack({ maxPerCustomer: 1 }))
      prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(merchant())
      prismaMock.customer.findUnique.mockImplementation((async ({ where }: any) =>
        where.id === 'c-viejo' ? { id: 'c-viejo' } : null) as any)
      prismaMock.$queryRaw.mockResolvedValue([{ id: 'c-viejo', phone: '5551234567' }])
      prismaMock.creditPackPurchase.count.mockResolvedValue(1)

      await expect(createCheckoutSession(VENUE_ID, PACK_ID, 'otro@x.com', '55 5123 4567', successUrl, cancelUrl)).rejects.toThrow(/limite/i)

      expect(prismaMock.creditPackPurchase.count).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ OR: [{ customerId: 'c-viejo' }, { customer: { juntadas: { some: { id: 'c-viejo' } } } }] }),
        }),
      )
    })
  })

  describe('createCheckoutSession', () => {
    const successUrl = 'https://example.com/success'
    const cancelUrl = 'https://example.com/cancel'
    const phone = '+525551234567'
    const email = 'maria@example.com'

    // A venue that CAN charge online: active Stripe Connect merchant with a
    // connected account id. The money-routing fix requires one to sell a pack.
    const createMockMerchant = (overrides: Record<string, any> = {}) => ({
      id: 'ecm-stripe-1',
      chargesEnabled: true,
      platformFeeBps: 100,
      providerCredentials: { connectAccountId: 'acct_test_123' },
      provider: { code: 'STRIPE_CONNECT', active: true },
      ...overrides,
    })

    it('should create a Checkout Session ON THE CONNECTED ACCOUNT with an application fee and return the URL', async () => {
      const pack = createMockPack()
      prismaMock.creditPack.findFirst.mockResolvedValue(pack)
      prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(createMockMerchant())
      mockStripeCheckoutCreate.mockResolvedValue({
        id: 'cs_test_session',
        url: 'https://checkout.stripe.com/session/cs_test_session',
      })

      const result = await createCheckoutSession(VENUE_ID, PACK_ID, email, phone, successUrl, cancelUrl)

      // Aditivo (kiosco, D3): ahora también trae sessionId y expiresAt; quien lee checkoutUrl no cambia.
      expect(result).toMatchObject({ checkoutUrl: 'https://checkout.stripe.com/session/cs_test_session' })

      const [params, options] = mockStripeCheckoutCreate.mock.calls[0]
      // Money routes to the venue: session scoped to its connected account.
      expect(options).toEqual(expect.objectContaining({ stripeAccount: 'acct_test_123' }))
      expect(typeof options.idempotencyKey).toBe('string')
      // Inline price_data (no pre-created platform Price), amount in cents.
      expect(params.line_items[0].price_data).toEqual(
        expect.objectContaining({
          currency: 'mxn',
          unit_amount: 60000, // Decimal(600) → 60000 cents
          product_data: expect.objectContaining({ name: 'Pack Fitness' }),
        }),
      )
      // Avoqado's cut rides along as application_fee_amount → back to the platform.
      expect(typeof params.payment_intent_data.application_fee_amount).toBe('number')
      expect(params.payment_intent_data.application_fee_amount).toBeGreaterThan(0)
      // Metadata pins the merchant for reconciliation + webhook routing.
      expect(params.metadata).toEqual(
        expect.objectContaining({
          type: 'credit_pack_purchase',
          venueId: VENUE_ID,
          packId: PACK_ID,
          ecommerceMerchantId: 'ecm-stripe-1',
          customerPhone: phone,
          customerEmail: email,
        }),
      )
      // NEW behavior: NO platform Product/Price creation anymore.
      expect(mockStripeProductsCreate).not.toHaveBeenCalled()
      expect(mockStripePricesCreate).not.toHaveBeenCalled()
    })

    it('should BLOCK the sale when the venue has no chargeable Stripe merchant', async () => {
      const pack = createMockPack()
      prismaMock.creditPack.findFirst.mockResolvedValue(pack)
      prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(null) // no online rail

      await expect(createCheckoutSession(VENUE_ID, PACK_ID, email, phone, successUrl, cancelUrl)).rejects.toThrow(BadRequestError)
      await expect(createCheckoutSession(VENUE_ID, PACK_ID, email, phone, successUrl, cancelUrl)).rejects.toThrow(
        'Este negocio aún no tiene pagos en línea configurados para vender paquetes.',
      )
      expect(mockStripeCheckoutCreate).not.toHaveBeenCalled()
    })

    it('should BLOCK the sale when the merchant has no connectAccountId', async () => {
      const pack = createMockPack()
      prismaMock.creditPack.findFirst.mockResolvedValue(pack)
      prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(createMockMerchant({ providerCredentials: {} }))

      await expect(createCheckoutSession(VENUE_ID, PACK_ID, email, phone, successUrl, cancelUrl)).rejects.toThrow(
        'La cuenta Stripe Connect del negocio no está configurada.',
      )
      expect(mockStripeCheckoutCreate).not.toHaveBeenCalled()
    })

    it('should throw NotFoundError when pack not found', async () => {
      prismaMock.creditPack.findFirst.mockResolvedValue(null)

      await expect(createCheckoutSession(VENUE_ID, 'nonexistent-pack', email, phone, successUrl, cancelUrl)).rejects.toThrow(NotFoundError)
      await expect(createCheckoutSession(VENUE_ID, 'nonexistent-pack', email, phone, successUrl, cancelUrl)).rejects.toThrow(
        'Paquete no encontrado o no disponible',
      )
    })

    // hz:3a184f5b:D5: un paquete con una clase que no acepta paquetes no se cobra en línea (reservas y kiosco).
    it('D5: sólo busca el paquete si todas sus clases aceptan paquetes, antes de Stripe', async () => {
      prismaMock.creditPack.findFirst.mockResolvedValue(null)

      await expect(createCheckoutSession(VENUE_ID, PACK_ID, email, phone, successUrl, cancelUrl)).rejects.toThrow(
        'Paquete no encontrado o no disponible',
      )
      // La consulta también trae los renglones de la foto (hz:e681e423:D1); aquí sólo importa el filtro.
      expect(prismaMock.creditPack.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: PACK_ID, venueId: VENUE_ID, active: true, ...PAQUETE_VENDIBLE_EN_LINEA } }),
      )
      expect(mockStripeCheckoutCreate).not.toHaveBeenCalled()
    })

    it('should check maxPerCustomer limit and throw BadRequestError if exceeded', async () => {
      const pack = createMockPack({ maxPerCustomer: 2 })
      prismaMock.creditPack.findFirst.mockResolvedValue(pack)
      prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(createMockMerchant())
      prismaMock.customer.findUnique.mockResolvedValue(createMockCustomer())
      prismaMock.creditPackPurchase.count.mockResolvedValue(2) // Already at limit

      await expect(createCheckoutSession(VENUE_ID, PACK_ID, email, phone, successUrl, cancelUrl)).rejects.toThrow(
        'Has alcanzado el limite de 2 compras para este paquete',
      )
    })

    it('should allow purchase when under maxPerCustomer limit', async () => {
      const pack = createMockPack({ maxPerCustomer: 3 })
      prismaMock.creditPack.findFirst.mockResolvedValue(pack)
      prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(createMockMerchant())
      prismaMock.customer.findUnique.mockResolvedValue(createMockCustomer())
      prismaMock.creditPackPurchase.count.mockResolvedValue(1) // Under limit
      mockStripeCheckoutCreate.mockResolvedValue({
        id: 'cs_test_session',
        url: 'https://checkout.stripe.com/session/cs_test_session',
      })

      const result = await createCheckoutSession(VENUE_ID, PACK_ID, email, phone, successUrl, cancelUrl)

      expect(result.checkoutUrl).toBe('https://checkout.stripe.com/session/cs_test_session')
    })

    it('should omit customerEmail from metadata when email is undefined', async () => {
      const pack = createMockPack()
      prismaMock.creditPack.findFirst.mockResolvedValue(pack)
      prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(createMockMerchant())
      mockStripeCheckoutCreate.mockResolvedValue({
        id: 'cs_test_session',
        url: 'https://checkout.stripe.com/session/cs_test_session',
      })

      await createCheckoutSession(VENUE_ID, PACK_ID, undefined, phone, successUrl, cancelUrl)

      const params = mockStripeCheckoutCreate.mock.calls[0][0]
      expect(params.metadata).toEqual(
        expect.objectContaining({
          type: 'credit_pack_purchase',
          venueId: VENUE_ID,
          packId: PACK_ID,
          customerPhone: phone,
        }),
      )
      expect(params.metadata.customerEmail).toBeUndefined()
      expect(params.customer_email).toBeUndefined()
    })
  })

  // ==========================================
  // fulfillPurchase
  // ==========================================

  describe('fulfillPurchase', () => {
    const checkoutSessionId = 'cs_test_fulfill_123'

    // Kiosco r2 #16: la foto del recibo lee los nombres de las clases dentro de la entrega (sin nombres, «Servicio»).
    beforeEach(() => prismaMock.product.findMany.mockResolvedValue([]))

    const createMockStripeSession = (overrides: Record<string, any> = {}) => ({
      id: checkoutSessionId,
      metadata: {
        type: 'credit_pack_purchase',
        venueId: VENUE_ID,
        packId: PACK_ID,
        customerPhone: '+525551234567',
        customerEmail: 'maria@example.com',
      },
      customer_email: null,
      amount_total: 60000, // $600 in cents
      payment_intent: 'pi_test_123',
      payment_status: 'paid',
      ...overrides,
    })

    it('si el panel quitó un producto mientras se pagaba, ese saldo se entrega SIN enlace al renglón (no truena con P2003)', async () => {
      mockStripeCheckoutRetrieve.mockResolvedValue(createMockStripeSession())
      prismaMock.creditPackPurchase.findUnique.mockResolvedValue(null)
      prismaMock.creditPack.findFirst.mockResolvedValue(createMockPack())
      prismaMock.customer.findUnique.mockResolvedValue(createMockCustomer())
      prismaMock.creditPackPurchase.create.mockResolvedValue(createMockPurchase({ stripeCheckoutSessionId: checkoutSessionId }))
      prismaMock.creditItemBalance.create.mockResolvedValue(createMockBalance({ id: 'bal' }))
      prismaMock.creditTransaction.create.mockResolvedValue({})
      prismaMock.customer.update.mockResolvedValue(createMockCustomer())
      // Dentro de la transacción de la entrega ya sólo existe el renglón de Yoga.
      prismaMock.creditPackItem.findMany.mockResolvedValueOnce([{ id: 'item-1' }])

      await fulfillPurchase(checkoutSessionId)

      expect(prismaMock.creditPackItem.findMany).toHaveBeenCalledWith({
        where: { id: { in: ['item-1', 'item-2'] } },
        select: { id: true },
        take: 2,
      })
      const enlaces = prismaMock.creditItemBalance.create.mock.calls.map((c: any) => [
        c[0].data.productId,
        c[0].data.creditPackItemId,
        c[0].data.originalQuantity,
      ])
      expect(enlaces).toEqual([
        ['prod-yoga', 'item-1', 10],
        ['prod-shake', null, 2],
      ])
    })

    it('should create purchase, item balances, and PURCHASE transactions', async () => {
      const session = createMockStripeSession()
      const pack = createMockPack()
      const customer = createMockCustomer()
      const newPurchase = createMockPurchase({ stripeCheckoutSessionId: checkoutSessionId })

      mockStripeCheckoutRetrieve.mockResolvedValue(session)
      prismaMock.creditPackPurchase.findUnique.mockResolvedValue(null) // Not yet processed
      prismaMock.creditPack.findFirst.mockResolvedValue(pack)
      prismaMock.creditPackItem.findMany.mockResolvedValueOnce([{ id: 'item-1' }, { id: 'item-2' }])
      prismaMock.customer.findUnique.mockResolvedValue(customer) // findOrCreateCustomer uses findUnique
      prismaMock.creditPackPurchase.create.mockResolvedValue(newPurchase)
      prismaMock.creditItemBalance.create.mockResolvedValueOnce(createMockBalance({ id: 'bal-1', productId: 'prod-yoga' }))
      prismaMock.creditItemBalance.create.mockResolvedValueOnce(createMockBalance({ id: 'bal-2', productId: 'prod-shake' }))
      prismaMock.creditTransaction.create.mockResolvedValue({})
      prismaMock.customer.update.mockResolvedValue(customer)

      const result = await fulfillPurchase(checkoutSessionId)

      expect(result).toEqual(newPurchase)

      // Purchase created
      expect(prismaMock.creditPackPurchase.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          venueId: VENUE_ID,
          customerId: CUSTOMER_ID,
          creditPackId: PACK_ID,
          stripeCheckoutSessionId: checkoutSessionId,
          stripePaymentIntentId: 'pi_test_123',
          amountPaid: new Decimal(600),
          status: CreditPurchaseStatus.ACTIVE,
          expiresAt: expect.any(Date),
        }),
      })

      // Two item balances created (one per pack item)
      expect(prismaMock.creditItemBalance.create).toHaveBeenCalledTimes(2)

      // First balance (Yoga, quantity 10)
      expect(prismaMock.creditItemBalance.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          creditPackItemId: 'item-1',
          productId: 'prod-yoga',
          originalQuantity: 10,
          remainingQuantity: 10,
        }),
      })

      // Second balance (Shake, quantity 2)
      expect(prismaMock.creditItemBalance.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          creditPackItemId: 'item-2',
          productId: 'prod-shake',
          originalQuantity: 2,
          remainingQuantity: 2,
        }),
      })

      // Two PURCHASE transactions created
      expect(prismaMock.creditTransaction.create).toHaveBeenCalledTimes(2)
      expect(prismaMock.creditTransaction.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          venueId: VENUE_ID,
          customerId: CUSTOMER_ID,
          type: 'PURCHASE',
          quantity: 10,
        }),
      })
      expect(prismaMock.creditTransaction.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          venueId: VENUE_ID,
          customerId: CUSTOMER_ID,
          type: 'PURCHASE',
          quantity: 2,
        }),
      })
    })

    it('should retrieve the session scoped to the connected account when a connectAccountId is passed', async () => {
      const session = createMockStripeSession()
      const pack = createMockPack()
      const customer = createMockCustomer()
      const newPurchase = createMockPurchase({ stripeCheckoutSessionId: checkoutSessionId })

      mockStripeCheckoutRetrieve.mockResolvedValue(session)
      prismaMock.creditPackPurchase.findUnique.mockResolvedValue(null)
      prismaMock.creditPack.findFirst.mockResolvedValue(pack)
      prismaMock.customer.findUnique.mockResolvedValue(customer)
      prismaMock.creditPackPurchase.create.mockResolvedValue(newPurchase)
      prismaMock.creditItemBalance.create.mockResolvedValue(createMockBalance())
      prismaMock.creditTransaction.create.mockResolvedValue({})
      prismaMock.customer.update.mockResolvedValue(customer)

      await fulfillPurchase(checkoutSessionId, 'acct_connected_1')

      // Connected-account webhook path: retrieve must be scoped with stripeAccount.
      expect(mockStripeCheckoutRetrieve).toHaveBeenCalledWith(checkoutSessionId, undefined, { stripeAccount: 'acct_connected_1' })
    })

    // hz:e681e423:D1: la DUEÑA edita el paquete mientras la CLIENTA paga en Stripe. Se entrega la foto que viajó en la sesión.
    describe('la foto de lo que se cobró (hz:e681e423:D1)', () => {
      const merchant = {
        id: 'ecm-stripe-1',
        chargesEnabled: true,
        platformFeeBps: 100,
        providerCredentials: { connectAccountId: 'acct_test_123' },
        provider: { code: 'STRIPE_CONNECT', active: true },
      }
      /** Abre el pago con el paquete de hoy y devuelve la metadata que se le mandó a Stripe. */
      const abrirPago = async (pack: any, identity?: Parameters<typeof createCheckoutSession>[6]) => {
        prismaMock.creditPack.findFirst.mockResolvedValueOnce(pack)
        prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(merchant)
        mockStripeCheckoutCreate.mockResolvedValue({ id: checkoutSessionId, url: 'https://checkout.stripe.com/x' })
        await createCheckoutSession(VENUE_ID, PACK_ID, 'maria@example.com', '+525551234567', 'https://s', 'https://c', identity)
        return mockStripeCheckoutCreate.mock.calls.at(-1)[0].metadata as Record<string, string>
      }
      const entregarCon = async (metadata: Record<string, string>, packAlEntregar: any, productos?: { id: string; name: string }[]) => {
        mockStripeCheckoutRetrieve.mockResolvedValue(createMockStripeSession({ metadata }))
        prismaMock.creditPackPurchase.findUnique.mockResolvedValue(null)
        prismaMock.creditPack.findFirst.mockResolvedValueOnce(packAlEntregar)
        prismaMock.customer.findUnique.mockResolvedValue(createMockCustomer())
        prismaMock.creditPackPurchase.create.mockResolvedValue(createMockPurchase({ stripeCheckoutSessionId: checkoutSessionId }))
        prismaMock.creditItemBalance.create.mockResolvedValue(createMockBalance({ id: 'bal' }))
        prismaMock.creditTransaction.create.mockResolvedValue({})
        prismaMock.customer.update.mockResolvedValue(createMockCustomer())
        prismaMock.product.findMany.mockResolvedValue(
          productos ?? [
            { id: 'prod-yoga', name: 'Yoga' },
            { id: 'prod-shake', name: 'Shake' },
          ],
        )
        const antes = Date.now()
        await fulfillPurchase(checkoutSessionId)
        return antes
      }
      const saldos = () =>
        prismaMock.creditItemBalance.create.mock.calls.map((c: any) => [
          c[0].data.productId,
          c[0].data.originalQuantity,
          c[0].data.creditPackItemId,
        ])
      // La dueña quitó Shake y bajó la vigencia de 90 a 30 días; Yoga quedó en otro renglón (el editor los rehace).
      const editado = () =>
        createMockPack({
          validityDays: 30,
          name: 'Pack Fitness (nuevo)',
          items: [{ id: 'item-9', creditPackId: PACK_ID, productId: 'prod-yoga', quantity: 4, unlimited: false }],
        })

      it('🔴 quitó un producto y cambió la vigencia mientras pagaba: recibe lo que había al abrir el pago', async () => {
        const metadata = await abrirPago(createMockPack())
        prismaMock.creditPackItem.findMany.mockResolvedValueOnce([{ id: 'item-9' }])

        const antes = await entregarCon(metadata, editado())

        expect(saldos()).toEqual([
          ['prod-yoga', 10, 'item-9'], // sigue en el paquete: se liga a su renglón de hoy
          ['prod-shake', 2, null], // ya no está en el paquete: se entrega sin enlace
        ])
        const compra = prismaMock.creditPackPurchase.create.mock.calls[0][0].data
        expect((compra.expiresAt as Date).getTime()).toBeGreaterThanOrEqual(antes + 90 * 24 * 60 * 60 * 1000)
        expect(compra.receiptSnapshot).toEqual({
          packName: 'Pack Fitness',
          items: [
            { name: 'Yoga', qty: 10, unlimited: false },
            { name: 'Shake', qty: 2, unlimited: false },
          ],
        })
      })

      it('la foto viaja en trozos de hasta 500 caracteres, sólo ASCII, aunque el paquete traiga muchos productos y acentos', async () => {
        const muchos = Array.from({ length: 40 }, (_, i) => ({
          id: `item-${i}`,
          creditPackId: PACK_ID,
          productId: `cproducto${String(i).padStart(16, '0')}`,
          quantity: i + 1,
          unlimited: false,
        }))
        const metadata = await abrirPago(createMockPack({ name: 'Paquete Básico ñandú', items: muchos }))

        const trozos = Object.keys(metadata).filter(k => k.startsWith('packFoto'))
        expect(trozos.length).toBeGreaterThan(1)
        expect(Object.keys(metadata).length).toBeLessThanOrEqual(50) // tope de llaves de Stripe
        for (const k of trozos) expect(metadata[k]).toMatch(/^[\x20-\x7e]{1,500}$/)

        // Ninguno de esos productos sigue en el paquete: todos se entregan sin enlace (no se consulta ningún renglón).
        await entregarCon(
          metadata,
          editado(),
          muchos.map(m => ({ id: m.productId, name: 'Clase' })),
        )
        expect(prismaMock.creditItemBalance.create).toHaveBeenCalledTimes(40)
        expect(prismaMock.creditItemBalance.create.mock.calls.every((c: any) => c[0].data.creditPackItemId === null)).toBe(true)
        expect(prismaMock.creditPackPurchase.create.mock.calls[0][0].data.receiptSnapshot.packName).toBe('Paquete Básico ñandú')
      })

      it('un paquete que no se podría entregar (sin productos) no abre el pago', async () => {
        prismaMock.creditPack.findFirst.mockResolvedValueOnce(createMockPack({ items: [] }))
        prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(merchant)

        await expect(
          createCheckoutSession(VENUE_ID, PACK_ID, 'maria@example.com', '+525551234567', 'https://s', 'https://c'),
        ).rejects.toThrow(BadRequestError)
        expect(mockStripeCheckoutCreate).not.toHaveBeenCalled()
      })

      it('sesión abierta ANTES de esto (sin foto): se entrega el paquete vigente, como siempre', async () => {
        prismaMock.creditPackItem.findMany.mockResolvedValueOnce([{ id: 'item-9' }])

        await entregarCon(createMockStripeSession().metadata, editado())

        expect(saldos()).toEqual([['prod-yoga', 4, 'item-9']])
      })

      it('foto de OTRO paquete o rota: no se usa; se entrega el vigente', async () => {
        const metadata = await abrirPago(createMockPack({ id: 'otro-pack' }))
        prismaMock.creditPackItem.findMany.mockResolvedValueOnce([{ id: 'item-9' }])
        await entregarCon({ ...metadata, packId: PACK_ID }, editado())
        expect(saldos()).toEqual([['prod-yoga', 4, 'item-9']])

        prismaMock.creditItemBalance.create.mockClear()
        prismaMock.creditPackItem.findMany.mockResolvedValueOnce([{ id: 'item-9' }])
        await entregarCon({ ...createMockStripeSession().metadata, packFoto0: 'no-es-una-foto' }, editado())
        expect(saldos()).toEqual([['prod-yoga', 4, 'item-9']])
      })

      // hz:79185340:D6: «Contar los días desde la primera clase reservada». La compra nace sin estrenar: sin fecha y con sus días.
      describe('vigencia desde la primera clase (hz:79185340:D6)', () => {
        const DIA = 24 * 60 * 60 * 1000
        const compraCreada = () => prismaMock.creditPackPurchase.create.mock.calls[0][0].data
        const desdeLaPrimera = (extra: Record<string, unknown> = {}) =>
          createMockPack({ validityDays: 30, validityStartsOnFirstClass: true, ...extra })

        it('paquete normal → la metadata no lleva firstClass y se entrega con fecha, como hoy', async () => {
          const metadata = await abrirPago(createMockPack({ validityDays: 30 }))
          expect(metadata).not.toHaveProperty('firstClass')
          prismaMock.creditPackItem.findMany.mockResolvedValueOnce([{ id: 'item-1' }, { id: 'item-2' }])
          const antes = await entregarCon(metadata, createMockPack({ validityDays: 30 }))
          expect(compraCreada().expiresAt.getTime()).toBeGreaterThanOrEqual(antes + 30 * DIA)
          expect(compraCreada()).not.toHaveProperty('daysFromFirstClass')
        })

        it('con el interruptor → firstClass "30" en la metadata y la compra nace sin estrenar (expiresAt null, 30 días)', async () => {
          const metadata = await abrirPago(desdeLaPrimera())
          expect(metadata.firstClass).toBe('30')
          prismaMock.creditPackItem.findMany.mockResolvedValueOnce([{ id: 'item-1' }, { id: 'item-2' }])
          await entregarCon(metadata, desdeLaPrimera())
          expect(compraCreada()).toMatchObject({ expiresAt: null, daysFromFirstClass: 30 })
        })

        it('🔴 la dueña lo APAGA y baja a 15 días mientras la clienta paga → se entrega lo de la foto (desde la primera, 30)', async () => {
          const metadata = await abrirPago(desdeLaPrimera())
          prismaMock.creditPackItem.findMany.mockResolvedValueOnce([{ id: 'item-1' }, { id: 'item-2' }])
          await entregarCon(metadata, createMockPack({ validityDays: 15, validityStartsOnFirstClass: false }))
          expect(compraCreada()).toMatchObject({ expiresAt: null, daysFromFirstClass: 30 })
        })

        it('🔴 la dueña lo PRENDE mientras la clienta paga un paquete normal → se entrega normal (lo de la foto)', async () => {
          const metadata = await abrirPago(createMockPack({ validityDays: 30 }))
          prismaMock.creditPackItem.findMany.mockResolvedValueOnce([{ id: 'item-1' }, { id: 'item-2' }])
          const antes = await entregarCon(metadata, desdeLaPrimera())
          expect(compraCreada().expiresAt.getTime()).toBeGreaterThanOrEqual(antes + 30 * DIA)
          expect(compraCreada()).not.toHaveProperty('daysFromFirstClass')
        })

        it('🔴 sin foto por el tope de llaves → decide la llave firstClass (30 vendidos), aunque la dueña los cambió a 15 y lo apagó', async () => {
          const enormes = Array.from({ length: 400 }, (_, i) => ({
            id: `item-${i}`,
            creditPackId: PACK_ID,
            productId: `cproducto${String(i).padStart(16, '0')}`,
            quantity: 1,
            unlimited: false,
          }))
          const metadata = await abrirPago(desdeLaPrimera({ items: enormes }))
          expect(Object.keys(metadata).some(k => k.startsWith('packFoto'))).toBe(false)
          expect(metadata.firstClass).toBe('30')
          prismaMock.creditPackItem.findMany.mockResolvedValueOnce([{ id: 'item-1' }, { id: 'item-2' }])
          await entregarCon(metadata, createMockPack({ validityDays: 15, validityStartsOnFirstClass: false }))
          expect(compraCreada()).toMatchObject({ expiresAt: null, daysFromFirstClass: 30 })
        })

        it('sesión sin foto y sin la llave (de antes de publicar) → normal, aunque el paquete hoy lo tenga prendido', async () => {
          prismaMock.creditPackItem.findMany.mockResolvedValueOnce([{ id: 'item-1' }, { id: 'item-2' }])
          const antes = await entregarCon(createMockStripeSession().metadata, desdeLaPrimera({ validityDays: 15 }))
          expect(compraCreada().expiresAt.getTime()).toBeGreaterThanOrEqual(antes + 15 * DIA)
          expect(compraCreada()).not.toHaveProperty('daysFromFirstClass')
        })

        it.each(['abc', '0', '-3', '2.5', ''])('una llave firstClass mal formada (%p) → normal', async valor => {
          prismaMock.creditPackItem.findMany.mockResolvedValueOnce([{ id: 'item-1' }, { id: 'item-2' }])
          await entregarCon({ ...createMockStripeSession().metadata, firstClass: valor }, createMockPack({ validityDays: 15 }))
          expect(compraCreada().expiresAt).toBeInstanceOf(Date)
          expect(compraCreada()).not.toHaveProperty('daysFromFirstClass')
        })
      })

      // Codex r1 #2: cabecera y renglones en UNA foto de la base (Prisma los lee en dos consultas).
      it('el paquete se lee en una sola foto de la base (REPEATABLE READ) al abrir el pago', async () => {
        await abrirPago(createMockPack())
        expect(prismaMock.$transaction).toHaveBeenCalledWith(expect.any(Function), {
          isolationLevel: 'RepeatableRead',
        })
      })

      // Codex r1 #3: con más de ~250 productos la foto no cabe en las 50 llaves de Stripe; el pago abre igual, sin foto.
      it('una foto que no cabe en la metadata de Stripe no frena el pago: viaja sin foto (se entrega el vigente)', async () => {
        const enormes = Array.from({ length: 400 }, (_, i) => ({
          id: `item-${i}`,
          creditPackId: PACK_ID,
          productId: `cproducto${String(i).padStart(16, '0')}`,
          quantity: 1,
          unlimited: true,
        }))
        const metadata = await abrirPago(createMockPack({ items: enormes }))
        expect(Object.keys(metadata).some(k => k.startsWith('packFoto'))).toBe(false)
        expect(Object.keys(metadata).length).toBeLessThanOrEqual(50)
      })

      // Codex r1 #4: un producto de la foto que ya no existe en el negocio no tumba la entrega (Stripe reintentaría sin fin):
      // se entrega lo demás y se abre un caso de dinero.
      it('un producto de la foto que ya no existe: se entrega lo demás y queda un caso de dinero', async () => {
        const metadata = await abrirPago(createMockPack())
        prismaMock.creditPackItem.findMany.mockResolvedValueOnce([{ id: 'item-9' }])
        prismaMock.moneyAnomaly.createMany.mockResolvedValue({ count: 1 })
        mockStripeCheckoutRetrieve.mockResolvedValue(createMockStripeSession({ metadata }))
        prismaMock.creditPackPurchase.findUnique.mockResolvedValue(null)
        prismaMock.creditPack.findFirst.mockResolvedValueOnce(editado())
        prismaMock.customer.findUnique.mockResolvedValue(createMockCustomer())
        prismaMock.creditPackPurchase.create.mockResolvedValue(createMockPurchase({ id: 'compra-1' }))
        prismaMock.creditItemBalance.create.mockResolvedValue(createMockBalance({ id: 'bal' }))
        prismaMock.creditTransaction.create.mockResolvedValue({})
        prismaMock.customer.update.mockResolvedValue(createMockCustomer())
        prismaMock.product.findMany.mockResolvedValue([{ id: 'prod-yoga', name: 'Yoga' }]) // Shake se borró

        await fulfillPurchase(checkoutSessionId)

        expect(saldos()).toEqual([['prod-yoga', 10, 'item-9']])
        expect(prismaMock.moneyAnomaly.createMany).toHaveBeenCalledWith({
          data: [
            expect.objectContaining({
              category: 'CREDIT_PACK_ONLINE_LINE_MISSING',
              stripeEventId: `checkout:${checkoutSessionId}`,
              venueId: VENUE_ID,
              observedState: expect.objectContaining({ faltan: [{ productId: 'prod-shake', quantity: 2 }] }),
            }),
          ],
          skipDuplicates: true,
        })
      })

      // Codex r3 #2: la DUEÑA cambia Yoga por Pilates en el paquete y ARCHIVA Yoga mientras la CLIENTA paga. Yoga ya no se puede
      // reservar («Este servicio ya no esta disponible»): no se entrega un crédito que no sirve; se aparta con su caso de dinero.
      it('🔴 la clase de la foto se archivó y salió del paquete: no se entrega; queda un caso de dinero', async () => {
        const metadata = await abrirPago(createMockPack())
        prismaMock.moneyAnomaly.createMany.mockResolvedValue({ count: 1 })
        const conPilates = createMockPack({
          items: [{ id: 'item-p', creditPackId: PACK_ID, productId: 'prod-pilates', quantity: 10, unlimited: false }],
        })

        await entregarCon(metadata, conPilates, [
          { id: 'prod-yoga', name: 'Yoga', active: false, deletedAt: null, _count: { creditPackItems: 0, alsoInCreditPackItems: 0 } }, // al entregar, Yoga ya no está en el paquete
          { id: 'prod-shake', name: 'Shake', active: true, deletedAt: null },
        ] as any)

        expect(saldos()).toEqual([['prod-shake', 2, null]])
        expect(prismaMock.moneyAnomaly.createMany).toHaveBeenCalledWith(
          expect.objectContaining({
            data: [
              expect.objectContaining({
                category: 'CREDIT_PACK_ONLINE_LINE_MISSING',
                observedState: expect.objectContaining({ faltan: [{ productId: 'prod-yoga', quantity: 10 }] }),
              }),
            ],
          }),
        )
      })

      it('archivada pero el paquete de hoy la sigue trayendo (así lo vende la dueña): se entrega como siempre', async () => {
        const metadata = await abrirPago(createMockPack())
        prismaMock.creditPackItem.findMany.mockResolvedValueOnce([{ id: 'item-1' }])

        await entregarCon(metadata, createMockPack(), [
          { id: 'prod-yoga', name: 'Yoga', active: false, deletedAt: null, _count: { creditPackItems: 1, alsoInCreditPackItems: 0 } }, // al entregar, sigue en el paquete
          { id: 'prod-shake', name: 'Shake', active: true, deletedAt: null },
        ] as any)

        expect(saldos().map((r: unknown[]) => r[0])).toEqual(['prod-yoga', 'prod-shake'])
        expect(prismaMock.moneyAnomaly.createMany).not.toHaveBeenCalled()
      })

      // Codex r4 #1: si la clase archivada sigue en el paquete se decide dentro de la entrega, no con la lectura del paquete de
      // antes de la transacción.
      it('🔴 la DUEÑA volvió a poner Yoga y luego la archivó mientras se pagaba: se entrega, sin caso', async () => {
        const metadata = await abrirPago(createMockPack())
        const sinYogaAlLeer = createMockPack({
          items: [{ id: 'item-p', creditPackId: PACK_ID, productId: 'prod-pilates', quantity: 10, unlimited: false }],
        })

        await entregarCon(metadata, sinYogaAlLeer, [
          { id: 'prod-yoga', name: 'Yoga', active: false, deletedAt: null, _count: { creditPackItems: 1, alsoInCreditPackItems: 0 } },
          { id: 'prod-shake', name: 'Shake', active: true, deletedAt: null },
        ] as any)

        expect(saldos().map((r: unknown[]) => r[0])).toEqual(['prod-yoga', 'prod-shake'])
        expect(prismaMock.moneyAnomaly.createMany).not.toHaveBeenCalled()
      })

      // Codex r5 #1: si está archivado y si sigue en el paquete se leen en UNA consulta (una sola foto de la base). Con dos lecturas,
      // la DUEÑA que archiva Pilates y luego saca Yoga y Pilates entre ellas dejaba Yoga apartada y Pilates entregada sin caso.
      it('🔴 archivado y «sigue en el paquete» salen de la misma lectura: no hay segunda consulta que mezclar', async () => {
        const metadata = await abrirPago(createMockPack())
        prismaMock.moneyAnomaly.createMany.mockResolvedValue({ count: 1 })

        await entregarCon(metadata, createMockPack(), [
          { id: 'prod-yoga', name: 'Yoga', active: false, deletedAt: null, _count: { creditPackItems: 0, alsoInCreditPackItems: 0 } },
          { id: 'prod-shake', name: 'Shake', active: true, deletedAt: null },
        ] as any)

        expect(prismaMock.product.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            select: expect.objectContaining({
              _count: {
                select: {
                  creditPackItems: { where: { creditPackId: PACK_ID } },
                  alsoInCreditPackItems: { where: { creditPackItem: { creditPackId: PACK_ID } } },
                },
              },
            }),
          }),
        )
        expect(prismaMock.creditPackItem.findMany).not.toHaveBeenCalledWith(
          expect.objectContaining({ where: expect.objectContaining({ productId: expect.anything() }) }),
        )
        expect(saldos().map((r: unknown[]) => r[0])).toEqual(['prod-shake'])
      })

      it('la sacó y la archivó después de leer el paquete: se aparta con su caso, como si la entrega fuera después', async () => {
        const metadata = await abrirPago(createMockPack())
        prismaMock.moneyAnomaly.createMany.mockResolvedValue({ count: 1 })

        await entregarCon(metadata, createMockPack(), [
          { id: 'prod-yoga', name: 'Yoga', active: false, deletedAt: null, _count: { creditPackItems: 0, alsoInCreditPackItems: 0 } },
          { id: 'prod-shake', name: 'Shake', active: true, deletedAt: null },
        ] as any)

        expect(saldos().map((r: unknown[]) => r[0])).toEqual(['prod-shake'])
        expect(prismaMock.moneyAnomaly.createMany).toHaveBeenCalled()
      })

      // Codex r3 #8: abrir el pago no carga renglones sin tope; un paquete con más de los que caben abre sin foto.
      it('los renglones se leen con tope al abrir el pago; si pasan del tope, el pago abre sin foto', async () => {
        const muchos = Array.from({ length: 251 }, (_, i) => ({
          id: `item-${i}`,
          creditPackId: PACK_ID,
          productId: `cproducto${String(i).padStart(16, '0')}`,
          quantity: 1,
          unlimited: false,
        }))
        const metadata = await abrirPago(createMockPack({ items: muchos }))

        expect(prismaMock.creditPack.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({ include: { items: expect.objectContaining({ take: 251, orderBy: { id: 'asc' } }) } }),
        )
        expect(Object.keys(metadata).some(k => k.startsWith('packFoto'))).toBe(false)
      })

      // hz:cf6cbc51:D5: un renglón puede servir para varias clases con un solo total; la clienta recibe UN saldo con todas.
      describe('un solo total para varias clases (hz:cf6cbc51:D5)', () => {
        const SEIS = ['prod-hatha', 'prod-ashtanga', 'prod-nidra', 'prod-restaurativo', 'prod-vinyasa', 'prod-yin']
        const cuidDe = (n: number) => `c${String(n).padStart(24, '0')}`
        const renglon = ([productId, ...otras]: string[], extra: Record<string, unknown> = {}) => ({
          id: 'item-s',
          creditPackId: PACK_ID,
          productId,
          quantity: 8,
          unlimited: false,
          alsoCovers: otras.map(id => ({ productId: id })),
          ...extra,
        })
        const compartido = (clases = SEIS) => createMockPack({ items: [renglon(clases)] })
        /** Lo que la entrega lee de cada clase. `fuera`: archivada y ya en ningún renglón del paquete. */
        const enElNegocio = (ids: string[], fuera: string[] = []) =>
          ids.map(id => ({
            id,
            name: id,
            type: 'CLASS',
            active: !fuera.includes(id),
            deletedAt: null,
            _count: { creditPackItems: 0, alsoInCreditPackItems: fuera.includes(id) ? 0 : 1 },
          }))
        /** De cada saldo: sus clases (la primera y las demás) y con cuánto nació. */
        const nacieron = () =>
          prismaMock.creditItemBalance.create.mock.calls.map(([{ data }]: any) => [
            [data.productId, ...(data.alsoCovers?.create ?? []).map((o: any) => o.productId)],
            data.originalQuantity,
          ])

        it('la metadata lleva las 6 clases y nace UN saldo de 8 con todas', async () => {
          const metadata = await abrirPago(compartido())
          expect(JSON.parse(Buffer.from(metadata.packFoto0, 'base64url').toString()).items).toEqual([
            { productId: 'prod-hatha', quantity: 8, alsoProductIds: SEIS.slice(1) },
          ])

          await entregarCon(metadata, compartido(), enElNegocio(SEIS))

          expect(nacieron()).toEqual([[SEIS, 8]])
          expect(prismaMock.creditTransaction.create).toHaveBeenCalledTimes(1)
        })

        it.each([
          ['1 renglón de 100', [100]],
          ['50 de 2', Array.from({ length: 50 }, () => 2)],
          ['98 normales y 1 de 2', [...Array.from({ length: 98 }, () => 1), 2]],
        ])('el paquete más grande cabe en Stripe: %s', async (_cual, clasesPorRenglon) => {
          const ids = Array.from({ length: 100 }, (_, n) => cuidDe(n))
          let n = 0
          const items = clasesPorRenglon.map((cuantas, i) =>
            renglon(ids.slice(n, (n += cuantas)), { id: `item-${i}`, quantity: 99_999, unlimited: true }),
          )
          // Con todas las llaves que puede llevar la sesión: con cuenta, en el kiosco, y contando desde la primera clase.
          const metadata = await abrirPago(createMockPack({ name: 'ñ'.repeat(100), validityStartsOnFirstClass: true, items }), {
            customerId: CUSTOMER_ID,
            source: 'kiosk',
          })
          expect(Object.keys(metadata).filter(k => !k.startsWith('packFoto'))).toHaveLength(9)
          expect(Object.keys(metadata).length).toBeLessThanOrEqual(50)

          // La dueña ya dejó otro paquete: lo que nace sale sólo de la foto rearmada de sus trozos.
          prismaMock.customer.findFirst.mockResolvedValueOnce(createMockCustomer())
          await entregarCon(metadata, editado(), enElNegocio(ids))
          expect(nacieron()).toEqual(items.map(i => [[i.productId, ...i.alsoCovers.map(o => o.productId)], 99_999]))
        })

        describe('la `version` que enseñó la lista', () => {
          const CAMBIO = { statusCode: 409, code: 'KIOSK_PACK_CHANGED', message: 'El paquete cambió. Revísalo antes de pagar.' }
          /** Así manda la lista cada renglón: con `alsoProductIds`, sólo si sirve para varias. */
          const enLaLista = (pack: any) => ({
            ...pack,
            items: pack.items.map(({ alsoCovers, ...i }: any) => ({
              ...i,
              ...(alsoCovers?.length ? { alsoProductIds: alsoCovers.map((o: any) => o.productId) } : {}),
            })),
          })
          const comprar = (pack: any, mostrado: { version?: string } = {}) =>
            abrirPago(pack, { shown: { priceCents: 60000, validityDays: 90, ...mostrado } })
          const deRenglones = (cuantos: number) =>
            createMockPack({ items: Array.from({ length: cuantos }, (_, i) => renglon([cuidDe(i)], { id: `item-${i}` })) })

          it('version distinta: 409 KIOSK_PACK_CHANGED; igual o ausente: abre el pago', async () => {
            // La DUEÑA quitó Yin: el precio, los días y las 8 clases siguen iguales.
            const conYin = versionDeLoMostrado(enLaLista(compartido()))
            await expect(comprar(compartido(SEIS.slice(0, 5)), { version: conYin })).rejects.toMatchObject(CAMBIO)
            expect(mockStripeCheckoutCreate).not.toHaveBeenCalled()

            await comprar(compartido(), { version: conYin })
            await comprar(createMockPack(), { version: versionDeLoMostrado(enLaLista(createMockPack())) })
            await comprar(compartido()) // la página o el kiosco de antes
            expect(mockStripeCheckoutCreate).toHaveBeenCalledTimes(3)
          })

          it('version enviada y el paquete de ahora no se puede retratar: 409, sin abrir Stripe', async () => {
            const version = versionDeLoMostrado(enLaLista(deRenglones(250)))
            expect(version).toMatch(/^[0-9a-f]{16}$/)
            await expect(comprar(deRenglones(251), { version })).rejects.toMatchObject(CAMBIO)
            expect(mockStripeCheckoutCreate).not.toHaveBeenCalled()
          })

          it('un paquete normal de 251 renglones no trae `version` y abre el pago sin foto, como hoy', async () => {
            expect(versionDeLoMostrado(enLaLista(deRenglones(251)))).toBeUndefined()
            const metadata = await comprar(deRenglones(251))
            expect(Object.keys(metadata).some(k => k.startsWith('packFoto'))).toBe(false)
          })

          it('un paquete que no se podría entregar tampoco la trae, y la lista no truena', () => {
            expect(versionDeLoMostrado(createMockPack({ items: [] }))).toBeUndefined()
          })
        })

        it('la DUEÑA quita Yin mientras paga: se entregan las 6 de la foto', async () => {
          const metadata = await abrirPago(compartido())
          await entregarCon(metadata, compartido(SEIS.slice(0, 5)), enElNegocio(SEIS))
          expect(nacieron()).toEqual([[SEIS, 8]])
        })

        it('Hatha se archivó y salió del paquete mientras pagaba: el saldo nace en otra clase, sin caso de dinero', async () => {
          const metadata = await abrirPago(compartido())
          await entregarCon(metadata, compartido(SEIS.slice(1)), enElNegocio(SEIS, ['prod-hatha']))

          const [hatha, ashtanga, ...demas] = SEIS
          expect(nacieron()).toEqual([[[ashtanga, hatha, ...demas], 8]])
          expect(prismaMock.moneyAnomaly.createMany).not.toHaveBeenCalled()
        })

        it('Hatha se archivó pero el paquete la sigue trayendo entre las otras: el saldo nace en ella, como se vendió', async () => {
          const metadata = await abrirPago(compartido())
          const productos = enElNegocio(SEIS)
          productos[0].active = false
          await entregarCon(metadata, compartido([...SEIS.slice(1), 'prod-hatha']), productos)
          expect(nacieron()).toEqual([[SEIS, 8]])
        })

        it('no queda ninguna clase: caso CREDIT_PACK_ONLINE_LINE_MISSING, como hoy', async () => {
          const shake = { id: 'item-2', creditPackId: PACK_ID, productId: 'prod-shake', quantity: 2, unlimited: false, alsoCovers: [] }
          const metadata = await abrirPago(createMockPack({ items: [renglon(SEIS), shake] }))
          prismaMock.moneyAnomaly.createMany.mockResolvedValue({ count: 1 })

          // Hatha se borró de verdad; las otras cinco se archivaron y salieron del paquete.
          await entregarCon(metadata, editado(), [...enElNegocio(SEIS.slice(1), SEIS), { id: 'prod-shake', name: 'Shake' }])

          expect(nacieron()).toEqual([[['prod-shake'], 2]])
          expect(prismaMock.moneyAnomaly.createMany.mock.calls[0][0].data).toEqual([
            expect.objectContaining({
              category: 'CREDIT_PACK_ONLINE_LINE_MISSING',
              stripeEventId: `checkout:${checkoutSessionId}`,
              observedState: expect.objectContaining({ faltan: [{ productId: 'prod-hatha', quantity: 8 }] }),
            }),
          ])
        })

        it('sólo le queda una clase: el saldo es de ella y el recibo dice lo de siempre, sin `unidad`', async () => {
          const metadata = await abrirPago(compartido())
          // Las otras cinco se borraron de verdad.
          await entregarCon(metadata, editado(), [{ ...enElNegocio(['prod-yin'])[0], name: 'Yin' }])

          expect(nacieron()).toEqual([[['prod-yin'], 8]])
          const { receiptSnapshot } = prismaMock.creditPackPurchase.create.mock.calls[0][0].data
          expect(receiptSnapshot.items).toStrictEqual([{ name: 'Yin', qty: 8, unlimited: false }])
        })

        it('(regresión) un paquete normal manda, entrega y guarda exactamente lo de siempre', async () => {
          const metadata = await abrirPago(createMockPack())
          const foto =
            '{"v":1,"creditPackId":"pack-123","name":"Pack Fitness","price":"600.00","currency":"MXN","validityDays":90,' +
            '"items":[{"productId":"prod-yoga","quantity":10},{"productId":"prod-shake","quantity":2}]}'
          expect(metadata).toStrictEqual({
            type: 'credit_pack_purchase',
            venueId: VENUE_ID,
            packId: PACK_ID,
            ecommerceMerchantId: 'ecm-stripe-1',
            customerPhone: '+525551234567',
            customerEmail: 'maria@example.com',
            packFoto0: Buffer.from(foto).toString('base64url'),
          })

          prismaMock.creditPackItem.findMany.mockResolvedValueOnce([{ id: 'item-1' }, { id: 'item-2' }])
          await entregarCon(metadata, createMockPack())

          const guardado = (escritura: jest.Mock) => escritura.mock.calls.map(([{ data }]: any) => data)
          const ids = { creditPackPurchaseId: 'purchase-001' }
          expect(guardado(prismaMock.creditItemBalance.create)).toStrictEqual([
            { ...ids, creditPackItemId: 'item-1', productId: 'prod-yoga', originalQuantity: 10, remainingQuantity: 10 },
            { ...ids, creditPackItemId: 'item-2', productId: 'prod-shake', originalQuantity: 2, remainingQuantity: 2 },
          ])
          const movimiento = { ...ids, venueId: VENUE_ID, customerId: CUSTOMER_ID, creditItemBalanceId: 'bal', type: 'PURCHASE' }
          expect(guardado(prismaMock.creditTransaction.create)).toStrictEqual([
            { ...movimiento, quantity: 10 },
            { ...movimiento, quantity: 2 },
          ])
          expect(guardado(prismaMock.creditPackPurchase.create)[0].receiptSnapshot).toStrictEqual({
            packName: 'Pack Fitness',
            items: [
              { name: 'Yoga', qty: 10, unlimited: false },
              { name: 'Shake', qty: 2, unlimited: false },
            ],
          })
        })
      })
    })

    it('should handle idempotency (skip if already processed)', async () => {
      const session = createMockStripeSession()
      const existingPurchase = createMockPurchase({ stripeCheckoutSessionId: checkoutSessionId })

      mockStripeCheckoutRetrieve.mockResolvedValue(session)
      prismaMock.creditPackPurchase.findUnique.mockResolvedValue(existingPurchase)

      const result = await fulfillPurchase(checkoutSessionId)

      expect(result).toEqual(existingPurchase)
      // Should not create anything new
      expect(prismaMock.creditPack.findUnique).not.toHaveBeenCalled()
      expect(prismaMock.creditPackPurchase.create).not.toHaveBeenCalled()
      expect(prismaMock.creditItemBalance.create).not.toHaveBeenCalled()
      expect(prismaMock.creditTransaction.create).not.toHaveBeenCalled()
    })

    it('should calculate expiresAt from validityDays', async () => {
      const session = createMockStripeSession()
      const pack = createMockPack({ validityDays: 30 })
      const customer = createMockCustomer()
      const newPurchase = createMockPurchase()

      mockStripeCheckoutRetrieve.mockResolvedValue(session)
      prismaMock.creditPackPurchase.findUnique.mockResolvedValue(null)
      prismaMock.creditPack.findFirst.mockResolvedValue(pack)
      prismaMock.customer.findUnique.mockResolvedValue(customer)
      prismaMock.creditPackPurchase.create.mockResolvedValue(newPurchase)
      prismaMock.creditItemBalance.create.mockResolvedValue(createMockBalance())
      prismaMock.creditTransaction.create.mockResolvedValue({})
      prismaMock.customer.update.mockResolvedValue(customer)

      const beforeCall = Date.now()
      await fulfillPurchase(checkoutSessionId)
      const afterCall = Date.now()

      const createCall = prismaMock.creditPackPurchase.create.mock.calls[0][0]
      const expiresAt = createCall.data.expiresAt as Date

      // expiresAt should be ~30 days from now
      const expectedMin = beforeCall + 30 * 24 * 60 * 60 * 1000
      const expectedMax = afterCall + 30 * 24 * 60 * 60 * 1000
      expect(expiresAt.getTime()).toBeGreaterThanOrEqual(expectedMin)
      expect(expiresAt.getTime()).toBeLessThanOrEqual(expectedMax)
    })

    it('should set expiresAt to null when validityDays is null', async () => {
      const session = createMockStripeSession()
      const pack = createMockPack({ validityDays: null })
      const customer = createMockCustomer()
      const newPurchase = createMockPurchase({ expiresAt: null })

      mockStripeCheckoutRetrieve.mockResolvedValue(session)
      prismaMock.creditPackPurchase.findUnique.mockResolvedValue(null)
      prismaMock.creditPack.findFirst.mockResolvedValue(pack)
      prismaMock.customer.findUnique.mockResolvedValue(customer)
      prismaMock.creditPackPurchase.create.mockResolvedValue(newPurchase)
      prismaMock.creditItemBalance.create.mockResolvedValue(createMockBalance())
      prismaMock.creditTransaction.create.mockResolvedValue({})
      prismaMock.customer.update.mockResolvedValue(customer)

      await fulfillPurchase(checkoutSessionId)

      const createCall = prismaMock.creditPackPurchase.create.mock.calls[0][0]
      expect(createCall.data.expiresAt).toBeNull()
    })

    // 🔴 Toma de cuentas (auditoría 2026-10-01): un pago de invitado no prueba que el correo y el teléfono sean de quien paga.
    // Antes se le rellenaba al cliente el contacto que le faltara: con el teléfono de la víctima y su propio correo, el comprador
    // le pegaba ese correo y entraba con código a su cuenta. Ahora: teléfono primero; el correo sólo si el teléfono no encuentra
    // ficha; y nunca se le pega nada a nadie.
    it('con teléfono y correo, manda el teléfono y no le pega el correo a nadie', async () => {
      const session = createMockStripeSession({
        metadata: {
          type: 'credit_pack_purchase',
          venueId: VENUE_ID,
          packId: PACK_ID,
          customerPhone: '+525551234567',
          customerEmail: 'maria@example.com',
        },
      })
      const pack = createMockPack()
      const customer = createMockCustomer()
      const newPurchase = createMockPurchase()

      mockStripeCheckoutRetrieve.mockResolvedValue(session)
      prismaMock.creditPackPurchase.findUnique.mockResolvedValue(null)
      prismaMock.creditPack.findFirst.mockResolvedValue(pack)
      prismaMock.customer.findUnique.mockResolvedValue(customer)
      prismaMock.creditPackPurchase.create.mockResolvedValue(newPurchase)
      prismaMock.creditItemBalance.create.mockResolvedValue(createMockBalance())
      prismaMock.creditTransaction.create.mockResolvedValue({})
      prismaMock.customer.update.mockResolvedValue(customer)

      await fulfillPurchase(checkoutSessionId)

      expect(prismaMock.customer.findUnique).toHaveBeenCalledWith({
        where: { venueId_phone: { venueId: VENUE_ID, phone: '+525551234567' } },
      })
      expect(prismaMock.customer.findUnique).not.toHaveBeenCalledWith({
        where: { venueId_email: { venueId: VENUE_ID, email: 'maria@example.com' } },
      })
      const pegoContacto = prismaMock.customer.update.mock.calls.some(
        ([arg]: any[]) => 'email' in (arg?.data ?? {}) || 'phone' in (arg?.data ?? {}),
      )
      expect(pegoContacto).toBe(false)
    })

    // Codex ronda 2 (1-oct): un teléfono nuevo o con error y el correo de una ficha que ya existe dejaban la compra pagada en una
    // ficha nueva que quizá nadie puede abrir. El correo entra sólo si el teléfono no encuentra a nadie, y tampoco se le pega nada.
    it('teléfono sin ficha y correo con ficha: la compra cae en la ficha del correo, sin pegarle el teléfono', async () => {
      const session = createMockStripeSession({
        metadata: {
          type: 'credit_pack_purchase',
          venueId: VENUE_ID,
          packId: PACK_ID,
          customerPhone: '+525599999999',
          customerEmail: 'maria@example.com',
        },
      })
      const porCorreo = createMockCustomer({ id: 'c-correo', phone: null })
      mockStripeCheckoutRetrieve.mockResolvedValue(session)
      prismaMock.creditPackPurchase.findUnique.mockResolvedValue(null)
      prismaMock.creditPack.findFirst.mockResolvedValue(createMockPack())
      prismaMock.customer.findUnique.mockImplementation((async ({ where }: any) => (where.venueId_email ? porCorreo : null)) as any)
      prismaMock.creditPackPurchase.create.mockResolvedValue(createMockPurchase({ customerId: 'c-correo' }))
      prismaMock.creditItemBalance.create.mockResolvedValue(createMockBalance())
      prismaMock.creditTransaction.create.mockResolvedValue({})
      prismaMock.customer.update.mockResolvedValue(porCorreo)

      await fulfillPurchase(checkoutSessionId)

      expect(prismaMock.customer.create).not.toHaveBeenCalled()
      expect(prismaMock.creditPackPurchase.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ customerId: 'c-correo' }) }),
      )
      const pegoContacto = prismaMock.customer.update.mock.calls.some(
        ([arg]: any[]) => 'email' in (arg?.data ?? {}) || 'phone' in (arg?.data ?? {}),
      )
      expect(pegoContacto).toBe(false)
    })

    it('sesión vieja SIN teléfono: resuelve SÓLO por correo', async () => {
      const session = createMockStripeSession({
        metadata: { type: 'credit_pack_purchase', venueId: VENUE_ID, packId: PACK_ID, customerEmail: 'maria@example.com' },
      })
      mockStripeCheckoutRetrieve.mockResolvedValue(session)
      prismaMock.creditPackPurchase.findUnique.mockResolvedValue(null)
      prismaMock.creditPack.findFirst.mockResolvedValue(createMockPack())
      prismaMock.customer.findUnique.mockResolvedValue(null)
      prismaMock.customer.create.mockResolvedValue(createMockCustomer({ id: 'nuevo' }))
      prismaMock.creditPackPurchase.create.mockResolvedValue(createMockPurchase({ customerId: 'nuevo' }))
      prismaMock.creditItemBalance.create.mockResolvedValue(createMockBalance())
      prismaMock.creditTransaction.create.mockResolvedValue({})
      prismaMock.customer.update.mockResolvedValue(createMockCustomer({ id: 'nuevo' }))

      await fulfillPurchase(checkoutSessionId)

      expect(prismaMock.customer.create).toHaveBeenCalledWith({ data: { venueId: VENUE_ID, email: 'maria@example.com' } })
    })

    // 681 de 682 clientes guardan el teléfono como lo escribió quien los dio de alta («5551234567»), y en la compra de invitado
    // se escribe a mano («55 5123 4567»): con la búsqueda exacta la compra caía en una ficha DUPLICADA y el cliente no veía sus
    // créditos al entrar. Se busca como en la entrada con código: mismos 10 dígitos y misma lada.
    it('invitado con el teléfono escrito con otro formato: la compra cae en la ficha que ya existe, sin duplicarla', async () => {
      const session = createMockStripeSession({
        metadata: { type: 'credit_pack_purchase', venueId: VENUE_ID, packId: PACK_ID, customerPhone: '55 5123 4567' },
      })
      const existente = createMockCustomer({ id: 'c-viejo', phone: '5551234567' })
      mockStripeCheckoutRetrieve.mockResolvedValue(session)
      prismaMock.creditPackPurchase.findUnique.mockResolvedValue(null)
      prismaMock.creditPack.findFirst.mockResolvedValue(createMockPack())
      prismaMock.customer.findUnique.mockImplementation((async ({ where }: any) => (where.id === 'c-viejo' ? existente : null)) as any)
      prismaMock.$queryRaw.mockResolvedValue([{ id: 'c-viejo', phone: '5551234567' }])
      prismaMock.creditPackPurchase.create.mockResolvedValue(createMockPurchase({ customerId: 'c-viejo' }))
      prismaMock.creditItemBalance.create.mockResolvedValue(createMockBalance())
      prismaMock.creditTransaction.create.mockResolvedValue({})
      prismaMock.customer.update.mockResolvedValue(existente)

      await fulfillPurchase(checkoutSessionId)

      expect(prismaMock.customer.create).not.toHaveBeenCalled()
      expect(prismaMock.creditPackPurchase.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ customerId: 'c-viejo' }) }),
      )
    })

    it('invitado cuyo teléfono sólo comparte los 10 dígitos con el de OTRO país: no se toma esa ficha, se crea una', async () => {
      const session = createMockStripeSession({
        metadata: { type: 'credit_pack_purchase', venueId: VENUE_ID, packId: PACK_ID, customerPhone: '+525551234567' },
      })
      mockStripeCheckoutRetrieve.mockResolvedValue(session)
      prismaMock.creditPackPurchase.findUnique.mockResolvedValue(null)
      prismaMock.creditPack.findFirst.mockResolvedValue(createMockPack())
      prismaMock.customer.findUnique.mockResolvedValue(null)
      prismaMock.$queryRaw.mockResolvedValue([{ id: 'c-eua', phone: '+1 555 123 4567' }])
      prismaMock.customer.create.mockResolvedValue(createMockCustomer({ id: 'nuevo' }))
      prismaMock.creditPackPurchase.create.mockResolvedValue(createMockPurchase({ customerId: 'nuevo' }))
      prismaMock.creditItemBalance.create.mockResolvedValue(createMockBalance())
      prismaMock.creditTransaction.create.mockResolvedValue({})
      prismaMock.customer.update.mockResolvedValue(createMockCustomer({ id: 'nuevo' }))

      await fulfillPurchase(checkoutSessionId)

      expect(prismaMock.customer.create).toHaveBeenCalledWith({ data: { venueId: VENUE_ID, phone: '+525551234567' } })
      expect(prismaMock.creditPackPurchase.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ customerId: 'nuevo' }) }),
      )
    })

    it('should find customer by phone', async () => {
      const session = createMockStripeSession({
        metadata: {
          type: 'credit_pack_purchase',
          venueId: VENUE_ID,
          packId: PACK_ID,
          customerPhone: '+525551234567',
          // No customerEmail
        },
        customer_email: null,
      })
      const pack = createMockPack()
      const customer = createMockCustomer()
      const newPurchase = createMockPurchase()

      mockStripeCheckoutRetrieve.mockResolvedValue(session)
      prismaMock.creditPackPurchase.findUnique.mockResolvedValue(null)
      prismaMock.creditPack.findFirst.mockResolvedValue(pack)
      // No customer found by email (email is undefined so findUnique by email is not called)
      // Found by phone
      prismaMock.customer.findUnique.mockResolvedValue(customer)
      prismaMock.creditPackPurchase.create.mockResolvedValue(newPurchase)
      prismaMock.creditItemBalance.create.mockResolvedValue(createMockBalance())
      prismaMock.creditTransaction.create.mockResolvedValue({})
      prismaMock.customer.update.mockResolvedValue(customer)

      await fulfillPurchase(checkoutSessionId)

      // When no email, findOrCreateCustomer goes straight to phone lookup
      expect(prismaMock.customer.findUnique).toHaveBeenCalledWith({
        where: { venueId_phone: { venueId: VENUE_ID, phone: '+525551234567' } },
      })
    })

    it('should create new customer if not found', async () => {
      const session = createMockStripeSession()
      const pack = createMockPack()
      const newCustomer = createMockCustomer({ id: 'new-cust-id' })
      const newPurchase = createMockPurchase({ customerId: 'new-cust-id' })

      mockStripeCheckoutRetrieve.mockResolvedValue(session)
      prismaMock.creditPackPurchase.findUnique.mockResolvedValue(null)
      prismaMock.creditPack.findFirst.mockResolvedValue(pack)
      // Not found by email or phone
      prismaMock.customer.findUnique.mockResolvedValue(null)
      prismaMock.customer.create.mockResolvedValue(newCustomer)
      prismaMock.creditPackPurchase.create.mockResolvedValue(newPurchase)
      prismaMock.creditItemBalance.create.mockResolvedValue(createMockBalance())
      prismaMock.creditTransaction.create.mockResolvedValue({})
      prismaMock.customer.update.mockResolvedValue(newCustomer)

      await fulfillPurchase(checkoutSessionId)

      expect(prismaMock.customer.create).toHaveBeenCalledWith({
        data: {
          venueId: VENUE_ID,
          phone: '+525551234567',
        },
      })
    })

    it('should increment customer totalSpent', async () => {
      const session = createMockStripeSession({ amount_total: 75000 }) // $750
      const pack = createMockPack()
      const customer = createMockCustomer()
      const newPurchase = createMockPurchase()

      mockStripeCheckoutRetrieve.mockResolvedValue(session)
      prismaMock.creditPackPurchase.findUnique.mockResolvedValue(null)
      prismaMock.creditPack.findFirst.mockResolvedValue(pack)
      prismaMock.customer.findUnique.mockResolvedValue(customer)
      prismaMock.creditPackPurchase.create.mockResolvedValue(newPurchase)
      prismaMock.creditItemBalance.create.mockResolvedValue(createMockBalance())
      prismaMock.creditTransaction.create.mockResolvedValue({})
      prismaMock.customer.update.mockResolvedValue(customer)

      await fulfillPurchase(checkoutSessionId)

      expect(prismaMock.customer.update).toHaveBeenCalledWith({
        where: { id: CUSTOMER_ID },
        data: {
          totalSpent: { increment: new Decimal(750) },
        },
      })
    })

    it('should skip non-credit-pack sessions (different metadata.type)', async () => {
      const session = createMockStripeSession({
        metadata: {
          type: 'subscription', // Not credit_pack_purchase
          venueId: VENUE_ID,
        },
      })

      mockStripeCheckoutRetrieve.mockResolvedValue(session)

      const result = await fulfillPurchase(checkoutSessionId)

      expect(result).toBeUndefined()
      expect(prismaMock.creditPackPurchase.findUnique).not.toHaveBeenCalled()
      expect(prismaMock.creditPack.findUnique).not.toHaveBeenCalled()
    })

    // ==========================================
    // Fase 0.B (auditoría 2, P1 "Stripe vuelve silenciosamente al contacto"):
    // con metadata.customerId el fulfillment es FAIL-CLOSED. Si ese customer no
    // resuelve en el venue (borrado / otro venue), NO se reasigna la compra a quien
    // coincida por email: se registra MoneyAnomaly y se lanza. Inactivo conserva
    // al dueño (el dinero es suyo; no podrá usarlo hasta reactivación).
    // ==========================================
    describe('identidad de sesión (metadata.customerId) — fail-closed', () => {
      const SESSION_CUSTOMER_ID = 'cust-sesion-777'

      const armHappyPath = (pack = createMockPack()) => {
        prismaMock.creditPackPurchase.findUnique.mockResolvedValue(null)
        prismaMock.creditPack.findFirst.mockResolvedValue(pack)
        prismaMock.creditPackPurchase.create.mockImplementation(async ({ data }: any) =>
          createMockPurchase({ ...data, id: 'purchase-new' }),
        )
        prismaMock.creditItemBalance.create.mockResolvedValue(createMockBalance())
        prismaMock.creditTransaction.create.mockResolvedValue({})
        prismaMock.customer.update.mockResolvedValue(createMockCustomer())
        prismaMock.moneyAnomaly.create.mockResolvedValue({} as any)
      }

      it('🔴 customerId válido en el venue → la compra es de ESE customer; nunca busca ni crea por email/teléfono', async () => {
        mockStripeCheckoutRetrieve.mockResolvedValue(
          createMockStripeSession({ metadata: { ...createMockStripeSession().metadata, customerId: SESSION_CUSTOMER_ID } }),
        )
        armHappyPath()
        prismaMock.customer.findFirst.mockResolvedValue(createMockCustomer({ id: SESSION_CUSTOMER_ID }))

        const result = await fulfillPurchase(checkoutSessionId)

        expect(result).toBeTruthy()
        expect(prismaMock.customer.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({ where: { id: SESSION_CUSTOMER_ID, venueId: VENUE_ID } }),
        )
        expect(prismaMock.customer.findUnique).not.toHaveBeenCalled() // findOrCreateCustomer (contacto) NO corre
        expect(prismaMock.customer.create).not.toHaveBeenCalled()
        expect(prismaMock.creditPackPurchase.create).toHaveBeenCalledWith({
          data: expect.objectContaining({ customerId: SESSION_CUSTOMER_ID, venueId: VENUE_ID }),
        })
        expect(prismaMock.moneyAnomaly.create).not.toHaveBeenCalled()
      })

      it('🔴 customerId BORRADO (no existe) → MoneyAnomaly + throw; NO crea compra ni reasigna por contacto', async () => {
        mockStripeCheckoutRetrieve.mockResolvedValue(
          createMockStripeSession({ metadata: { ...createMockStripeSession().metadata, customerId: 'cust-borrado' } }),
        )
        armHappyPath()
        prismaMock.customer.findFirst.mockResolvedValue(null)
        // Si el código cayera al contacto, este mock le daría un Customer "válido" — no debe usarlo.
        prismaMock.customer.findUnique.mockResolvedValue(createMockCustomer())

        await expect(fulfillPurchase(checkoutSessionId)).rejects.toMatchObject({ code: 'CREDIT_PACK_OWNER_UNRESOLVED' })

        expect(prismaMock.moneyAnomaly.create).toHaveBeenCalledWith({
          data: expect.objectContaining({
            category: 'CREDIT_PACK_OWNER_UNRESOLVED',
            stripeEventId: checkoutSessionId,
            expectedState: expect.objectContaining({ customerId: 'cust-borrado', venueId: VENUE_ID }),
          }),
        })
        expect(prismaMock.creditPackPurchase.create).not.toHaveBeenCalled()
        expect(prismaMock.customer.findUnique).not.toHaveBeenCalled()
        expect(prismaMock.customer.create).not.toHaveBeenCalled()
      })

      it('🔴 customerId de OTRO venue → la búsqueda va filtrada por venueId y, al no resolver, fail-closed igual', async () => {
        mockStripeCheckoutRetrieve.mockResolvedValue(
          createMockStripeSession({ metadata: { ...createMockStripeSession().metadata, customerId: 'cust-de-otro-venue' } }),
        )
        armHappyPath()
        prismaMock.customer.findFirst.mockResolvedValue(null)

        await expect(fulfillPurchase(checkoutSessionId)).rejects.toMatchObject({ code: 'CREDIT_PACK_OWNER_UNRESOLVED' })

        expect(prismaMock.customer.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({ where: { id: 'cust-de-otro-venue', venueId: VENUE_ID } }),
        )
        expect(prismaMock.creditPackPurchase.create).not.toHaveBeenCalled()
      })

      it('customerId INACTIVO → conserva al dueño (el dinero es suyo), sin reasignar por contacto', async () => {
        mockStripeCheckoutRetrieve.mockResolvedValue(
          createMockStripeSession({ metadata: { ...createMockStripeSession().metadata, customerId: SESSION_CUSTOMER_ID } }),
        )
        armHappyPath()
        prismaMock.customer.findFirst.mockResolvedValue(createMockCustomer({ id: SESSION_CUSTOMER_ID, active: false }))

        await fulfillPurchase(checkoutSessionId)

        expect(prismaMock.creditPackPurchase.create).toHaveBeenCalledWith({
          data: expect.objectContaining({ customerId: SESSION_CUSTOMER_ID }),
        })
        expect(prismaMock.customer.findUnique).not.toHaveBeenCalled()
        expect(prismaMock.moneyAnomaly.create).not.toHaveBeenCalled()
      })

      it('🔴 el pack se resuelve por {id, venueId} de la metadata, no sólo por id', async () => {
        mockStripeCheckoutRetrieve.mockResolvedValue(
          createMockStripeSession({ metadata: { ...createMockStripeSession().metadata, customerId: SESSION_CUSTOMER_ID } }),
        )
        armHappyPath()
        prismaMock.customer.findFirst.mockResolvedValue(createMockCustomer({ id: SESSION_CUSTOMER_ID }))

        await fulfillPurchase(checkoutSessionId)

        expect(prismaMock.creditPack.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: PACK_ID, venueId: VENUE_ID } }))
        expect(prismaMock.creditPack.findUnique).not.toHaveBeenCalled()
      })

      it('anomalía duplicada (reintento de Stripe, P2002 en MoneyAnomaly) → no tapa el error real; sigue lanzando OWNER_UNRESOLVED', async () => {
        mockStripeCheckoutRetrieve.mockResolvedValue(
          createMockStripeSession({ metadata: { ...createMockStripeSession().metadata, customerId: 'cust-borrado' } }),
        )
        armHappyPath()
        prismaMock.customer.findFirst.mockResolvedValue(null)
        prismaMock.moneyAnomaly.create.mockRejectedValue(Object.assign(new Error('dup'), { code: 'P2002' }))

        await expect(fulfillPurchase(checkoutSessionId)).rejects.toMatchObject({ code: 'CREDIT_PACK_OWNER_UNRESOLVED' })
      })

      it('regresión: SIN customerId (invitado) → findOrCreateCustomer por contacto como antes', async () => {
        mockStripeCheckoutRetrieve.mockResolvedValue(createMockStripeSession())
        armHappyPath()
        prismaMock.customer.findUnique.mockResolvedValue(createMockCustomer())

        await fulfillPurchase(checkoutSessionId)

        expect(prismaMock.customer.findFirst).not.toHaveBeenCalled()
        expect(prismaMock.customer.findUnique).toHaveBeenCalled()
        expect(prismaMock.creditPackPurchase.create).toHaveBeenCalledWith({
          data: expect.objectContaining({ customerId: CUSTOMER_ID }),
        })
      })
    })
  })

  // ==========================================
  // checkRedemptionEligibility
  // ==========================================

  describe('checkRedemptionEligibility', () => {
    it('should return best balance (FIFO by expiration)', async () => {
      const balance = createMockBalance({
        remainingQuantity: 5,
        creditPackPurchase: {
          id: 'purchase-001',
          expiresAt: FUTURE_EXPIRES_AT,
          creditPack: { name: 'Pack Fitness' },
        },
      })

      prismaMock.creditItemBalance.findFirst.mockResolvedValue(balance)

      const result = await checkRedemptionEligibility(VENUE_ID, CUSTOMER_ID, 'prod-yoga')

      expect(result).toEqual(balance)
      expect(result!.remainingQuantity).toBe(5)
      expect(result!.creditPackPurchase.creditPack.name).toBe('Pack Fitness')

      expect(prismaMock.creditItemBalance.findFirst).toHaveBeenCalledWith({
        where: {
          productId: 'prod-yoga',
          remainingQuantity: { gt: 0 },
          product: { allowCreditRedemption: true },
          creditPackPurchase: {
            venueId: VENUE_ID,
            customerId: CUSTOMER_ID,
            status: CreditPurchaseStatus.ACTIVE,
            OR: [{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }],
          },
        },
        include: {
          creditPackPurchase: {
            select: { id: true, expiresAt: true, creditPack: { select: { name: true } } },
          },
        },
        orderBy: {
          creditPackPurchase: { expiresAt: 'asc' },
        },
      })
    })

    it('should return null when no eligible balance exists', async () => {
      prismaMock.creditItemBalance.findFirst.mockResolvedValue(null)

      const result = await checkRedemptionEligibility(VENUE_ID, CUSTOMER_ID, 'prod-yoga')

      expect(result).toBeNull()
    })

    it('should exclude balances with remainingQuantity = 0', async () => {
      prismaMock.creditItemBalance.findFirst.mockResolvedValue(null)

      await checkRedemptionEligibility(VENUE_ID, CUSTOMER_ID, 'prod-yoga')

      // The query filters remainingQuantity > 0
      expect(prismaMock.creditItemBalance.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            remainingQuantity: { gt: 0 },
          }),
        }),
      )
    })

    it('should exclude expired purchases', async () => {
      prismaMock.creditItemBalance.findFirst.mockResolvedValue(null)

      await checkRedemptionEligibility(VENUE_ID, CUSTOMER_ID, 'prod-yoga')

      const callArgs = prismaMock.creditItemBalance.findFirst.mock.calls[0][0]
      expect(callArgs.where.creditPackPurchase.OR).toEqual([{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }])
    })

    it('should exclude non-ACTIVE purchases', async () => {
      prismaMock.creditItemBalance.findFirst.mockResolvedValue(null)

      await checkRedemptionEligibility(VENUE_ID, CUSTOMER_ID, 'prod-yoga')

      const callArgs = prismaMock.creditItemBalance.findFirst.mock.calls[0][0]
      expect(callArgs.where.creditPackPurchase.status).toBe(CreditPurchaseStatus.ACTIVE)
    })
  })

  // ==========================================
  // refundCreditsForReservation — sólo si la reserva sigue en el estado esperado (D4, Task 0)
  // ==========================================

  describe('refundCreditsForReservation con onlyIfReservationStatus', () => {
    const POLICY = { creditRefundMode: 'ALWAYS' as const, creditFreeRefundHoursBefore: 0, creditLateRefundPercent: 100 }
    const redeem = {
      id: 'ctx-1',
      venueId: VENUE_ID,
      customerId: CUSTOMER_ID,
      creditPackPurchaseId: 'purchase-001',
      creditItemBalanceId: BALANCE_ID,
      type: 'REDEEM',
      quantity: -1,
      reservationId: 'res-1',
    }
    const sqlDe = (call: unknown[]) => (Array.isArray(call[0]) ? (call[0] as string[]).join('?') : String(call[0]))
    const candadoDeLaReserva = () =>
      prismaMock.$queryRaw.mock.calls.findIndex(
        (call: unknown[]) => sqlDe(call).includes('FOR UPDATE') && sqlDe(call).includes('"Reservation"'),
      )

    beforeEach(() => {
      prismaMock.creditTransaction.findMany.mockResolvedValue([redeem] as any)
      // Las dos formas de $transaction (lista o función), para que la prueba no dependa de cuál use el servicio.
      prismaMock.$transaction.mockImplementation(async (arg: any) => (typeof arg === 'function' ? arg(prismaMock) : Promise.all(arg)))
    })

    it('no devuelve la clase si la reserva ya no está en NO_SHOW (la corrigieron antes de que llegara la devolución)', async () => {
      prismaMock.$queryRaw.mockResolvedValueOnce([{ status: 'CHECKED_IN' }])

      const r = await refundCreditsForReservation({
        venueId: VENUE_ID,
        reservationId: 'res-1',
        startsAt: new Date(),
        policy: POLICY,
        reasonPrefix: 'No-show refund',
        onlyIfReservationStatus: 'NO_SHOW',
      })

      expect(r).toMatchObject({ creditsRefunded: 0, skipped: 'STATUS_CHANGED' })
      expect(candadoDeLaReserva()).toBeGreaterThanOrEqual(0)
      expect(prismaMock.creditItemBalance.update).not.toHaveBeenCalled()
      expect(prismaMock.creditTransaction.create).not.toHaveBeenCalled()
      expect(prismaMock.creditPackPurchase.updateMany).not.toHaveBeenCalled()
    })

    it('devuelve la clase si sigue en NO_SHOW, y toma el candado de la reserva ANTES de escribir', async () => {
      prismaMock.$queryRaw.mockResolvedValueOnce([{ status: 'NO_SHOW' }])

      const r = await refundCreditsForReservation({
        venueId: VENUE_ID,
        reservationId: 'res-1',
        startsAt: new Date(),
        policy: POLICY,
        reasonPrefix: 'No-show refund',
        onlyIfReservationStatus: 'NO_SHOW',
      })

      expect(r).toMatchObject({ creditsRefunded: 1 })
      expect(r).not.toHaveProperty('skipped')
      expect(prismaMock.creditItemBalance.update).toHaveBeenCalledWith({
        where: { id: BALANCE_ID },
        data: { remainingQuantity: { increment: 1 } },
      })
      const candado = candadoDeLaReserva()
      expect(candado).toBeGreaterThanOrEqual(0)
      expect(prismaMock.$queryRaw.mock.invocationCallOrder[candado]).toBeLessThan(
        prismaMock.creditItemBalance.update.mock.invocationCallOrder[0],
      )
    })

    it('sin el parámetro (cancelación), igual que hoy: no consulta el estado y devuelve', async () => {
      const r = await refundCreditsForReservation({ venueId: VENUE_ID, reservationId: 'res-1', startsAt: new Date(), policy: POLICY })

      expect(r).toEqual({ creditsRefunded: 1, policyApplied: 'ALWAYS' })
      expect(candadoDeLaReserva()).toBe(-1)
      expect(prismaMock.creditItemBalance.update).toHaveBeenCalledTimes(1)
      expect(prismaMock.creditTransaction.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ type: 'REFUND', quantity: 1, reservationId: 'res-1' }),
      })
    })
  })

  // D687 (hz:73e6a32c:D687): un Ilimitado cancelado tarde regresa completo; la razón ya no enseña el % de la política, que es de
  // los paquetes normales y contradecía lo devuelto. La marca sigue AL FINAL, idéntica: el conteo de faltas lee `endsWith`.
  describe('razón de la devolución tardía de un Ilimitado', () => {
    const TARDE = { creditRefundMode: 'TIME_BASED' as const, creditFreeRefundHoursBefore: 24, creditLateRefundPercent: 0 }
    const canje = (unlimited: boolean) => ({
      id: 'ctx-1',
      venueId: VENUE_ID,
      customerId: CUSTOMER_ID,
      creditPackPurchaseId: 'purchase-001',
      creditItemBalanceId: BALANCE_ID,
      type: 'REDEEM',
      quantity: -1,
      reservationId: 'res-1',
      creditItemBalance: { unlimited },
    })
    const enUnaHora = () => new Date(Date.now() + 60 * 60 * 1000)
    const razon = () => (prismaMock.creditTransaction.create.mock.calls[0][0] as any).data.reason as string

    beforeEach(() => {
      prismaMock.$transaction.mockImplementation(async (arg: any) => (typeof arg === 'function' ? arg(prismaMock) : Promise.all(arg)))
    })

    it('devuelve 1 y la razón no dice «(0%)»; la marca queda al final', async () => {
      prismaMock.creditTransaction.findMany.mockResolvedValue([canje(true)] as any)

      const r = await refundCreditsForReservation({
        venueId: VENUE_ID,
        reservationId: 'res-1',
        startsAt: enUnaHora(),
        policy: TARDE,
        reasonPrefix: 'Staff cancellation',
      })

      expect(r.creditsRefunded).toBe(1)
      expect(prismaMock.creditTransaction.create).toHaveBeenCalledWith({ data: expect.objectContaining({ type: 'REFUND', quantity: 1 }) })
      expect(razon()).toBe('Staff cancellation — policy: TIME_BASED:late · ilimitado: cancelación tardía')
      expect(razon().endsWith(UNLIMITED_LATE_CANCEL_MARK)).toBe(true)
    })

    it('con un % tardío distinto de 0 tampoco lo enseña (el pase regresa completo igual)', async () => {
      prismaMock.creditTransaction.findMany.mockResolvedValue([canje(true)] as any)

      await refundCreditsForReservation({
        venueId: VENUE_ID,
        reservationId: 'res-1',
        startsAt: enUnaHora(),
        policy: { ...TARDE, creditLateRefundPercent: 50 },
      })

      expect(razon()).toBe('Cancellation refund — policy: TIME_BASED:late · ilimitado: cancelación tardía')
    })

    it('pase cuya compra ya se reembolsó: movimiento de 0, sin «%» y con la marca al final', async () => {
      prismaMock.creditTransaction.findMany.mockResolvedValue([canje(true)] as any)
      // La compra se relee bajo su candado (hz:433063d4:D18).
      prismaMock.$queryRaw.mockResolvedValue([{ id: 'purchase-001', status: CreditPurchaseStatus.REFUNDED }] as any)

      await refundCreditsForReservation({ venueId: VENUE_ID, reservationId: 'res-1', startsAt: enUnaHora(), policy: TARDE })

      expect(prismaMock.creditTransaction.create).toHaveBeenCalledWith({ data: expect.objectContaining({ type: 'REFUND', quantity: 0 }) })
      expect(razon()).toBe(
        `Cancellation refund — policy: TIME_BASED:late (compra reembolsada, sin devolución) · ${UNLIMITED_LATE_CANCEL_MARK}`,
      )
    })

    it('un paquete normal tarde conserva su % en la razón (regresión)', async () => {
      prismaMock.creditTransaction.findMany.mockResolvedValue([{ ...canje(false), quantity: -2 }] as any)

      await refundCreditsForReservation({
        venueId: VENUE_ID,
        reservationId: 'res-1',
        startsAt: enUnaHora(),
        policy: { ...TARDE, creditLateRefundPercent: 50 },
      })

      expect(prismaMock.creditTransaction.create).toHaveBeenCalledWith({ data: expect.objectContaining({ type: 'REFUND', quantity: 1 }) })
      expect(razon()).toBe('Cancellation refund — policy: TIME_BASED:late (50%)')
    })
  })

  // ==========================================
  // REGRESSION TESTS
  // ==========================================

  describe('Regression Tests', () => {
    it('Multi-tenant isolation: getAvailablePacks filters by venueId', async () => {
      prismaMock.creditPack.findMany.mockResolvedValue([])

      await getAvailablePacks('venue-ABC')

      expect(prismaMock.creditPack.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ venueId: 'venue-ABC' }),
        }),
      )
    })

    it('Multi-tenant isolation: lookupCustomerCredits filters by venueId', async () => {
      const customer = createMockCustomer({ venueId: 'venue-ABC' })
      prismaMock.customer.findFirst.mockResolvedValue(customer)
      prismaMock.creditPackPurchase.findMany.mockResolvedValue([])

      await lookupCustomerCredits('venue-ABC', 'cust-abc')

      expect(prismaMock.customer.findFirst).toHaveBeenCalledWith({
        where: expect.objectContaining({ venueId: 'venue-ABC' }),
      })
      expect(prismaMock.creditPackPurchase.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ venueId: 'venue-ABC' }),
        }),
      )
    })

    it('Multi-tenant isolation: createCheckoutSession filters by venueId', async () => {
      const pack = createMockPack({ venueId: 'venue-XYZ' })
      prismaMock.creditPack.findFirst.mockResolvedValue(pack)
      prismaMock.ecommerceMerchant.findFirst.mockResolvedValue({
        id: 'ecm-xyz',
        chargesEnabled: true,
        platformFeeBps: 100,
        providerCredentials: { connectAccountId: 'acct_xyz' },
        provider: { code: 'STRIPE_CONNECT', active: true },
      })

      mockStripeCheckoutCreate.mockResolvedValue({
        id: 'cs_test_session',
        url: 'https://checkout.stripe.com/session/cs_test_session',
      })

      await createCheckoutSession(
        'venue-XYZ',
        PACK_ID,
        'test@example.com',
        '+525551234567',
        'https://example.com/success',
        'https://example.com/cancel',
      )

      expect(prismaMock.creditPack.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ venueId: 'venue-XYZ' }) }),
      )
    })

    it('Multi-tenant isolation: checkRedemptionEligibility filters by venueId', async () => {
      prismaMock.creditItemBalance.findFirst.mockResolvedValue(null)

      await checkRedemptionEligibility('venue-MULTI', CUSTOMER_ID, 'prod-yoga')

      expect(prismaMock.creditItemBalance.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            creditPackPurchase: expect.objectContaining({ venueId: 'venue-MULTI' }),
          }),
        }),
      )
    })

    it('Idempotency: fulfillPurchase is idempotent on stripeCheckoutSessionId', async () => {
      const existingPurchase = createMockPurchase({ stripeCheckoutSessionId: 'cs_idempotent' })

      mockStripeCheckoutRetrieve.mockResolvedValue({
        id: 'cs_idempotent',
        metadata: {
          type: 'credit_pack_purchase',
          venueId: VENUE_ID,
          packId: PACK_ID,
          customerPhone: '+525551234567',
          customerEmail: 'maria@example.com',
        },
        customer_email: null,
        amount_total: 60000,
        payment_intent: 'pi_test_123',
        payment_status: 'paid',
      })

      prismaMock.creditPackPurchase.findUnique.mockResolvedValue(existingPurchase)

      // Call twice
      const result1 = await fulfillPurchase('cs_idempotent')
      const result2 = await fulfillPurchase('cs_idempotent')

      // Both return the same existing purchase
      expect(result1).toEqual(existingPurchase)
      expect(result2).toEqual(existingPurchase)

      // No new records created
      expect(prismaMock.creditPackPurchase.create).not.toHaveBeenCalled()
    })

    it('FIFO ordering: checkRedemptionEligibility returns soonest-expiring balance', async () => {
      prismaMock.creditItemBalance.findFirst.mockResolvedValue(null)

      await checkRedemptionEligibility(VENUE_ID, CUSTOMER_ID, 'prod-yoga')

      // Verify orderBy uses expiresAt ascending (soonest first)
      expect(prismaMock.creditItemBalance.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          orderBy: {
            creditPackPurchase: { expiresAt: 'asc' },
          },
        }),
      )
    })
  })
})
