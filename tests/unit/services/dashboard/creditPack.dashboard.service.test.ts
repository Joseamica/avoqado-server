// Shared Stripe mock instance — must be created before imports so the service
// captures the same object when it runs `new Stripe(...)` at module load time.
const mockStripeInstance = {
  products: {
    create: jest.fn().mockResolvedValue({ id: 'prod_test123' }),
  },
  prices: {
    create: jest.fn().mockResolvedValue({ id: 'price_test123' }),
    update: jest.fn().mockResolvedValue({}),
  },
}

jest.mock('stripe', () => {
  return jest.fn().mockImplementation(() => mockStripeInstance)
})
// hz:79185340:D6: la regla de la vigencia vive en su módulo (probada contra la base real); aquí sólo se ve que el canje a mano la llama.
jest.mock('../../../../src/services/credits/vigenciaDesdePrimeraClase', () => ({ recalcularVigencia: jest.fn(async () => new Map()) }))

import { NO_IMPORTADA } from '@/services/customers/importar/marcaDeImportada'
import {
  getCreditPacks,
  getCreditPackById,
  createCreditPack,
  updateCreditPack,
  deactivateCreditPack,
  getCustomerPurchases,
  getTransactionHistory,
  redeemItemManually,
  adjustItemBalance,
  refundPurchase,
} from '../../../../src/services/dashboard/creditPack.dashboard.service'
import { prismaMock } from '../../../__helpers__/setup'
// Mocked globally in setup.ts — asserting on it verifies the audit dual-write.
import { logAction } from '../../../../src/services/dashboard/activity-log.service'
import { BadRequestError, NotFoundError } from '../../../../src/errors/AppError'
import { recalcularVigencia } from '../../../../src/services/credits/vigenciaDesdePrimeraClase'
import { OTRAS_CLASES } from '../../../../src/services/credits/coberturaDelSaldo'
import { CreditPurchaseStatus, CreditTransactionType, Prisma } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'

// ==========================================
// MOCK HELPERS
// ==========================================

// Future-proof expiration: always 1 year from "now" so tests never become
// flaky as the calendar passes the hardcoded date. Replaces the original
// new Date('2026-05-01') which silently expired on 2026-05-01.
const FUTURE_EXPIRES_AT = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000)

const createMockPack = (overrides: Record<string, any> = {}) => ({
  id: 'pack-123',
  venueId: 'venue-123',
  name: 'Pack Fitness Premium',
  description: 'Pack de clases y productos',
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
  items: [],
  ...overrides,
})

const createMockPackItem = (overrides: Record<string, any> = {}) => ({
  id: 'item-123',
  creditPackId: 'pack-123',
  productId: 'product-123',
  quantity: 10,
  ...overrides,
})

const createMockPurchase = (overrides: Record<string, any> = {}) => ({
  id: 'purchase-123',
  venueId: 'venue-123',
  customerId: 'customer-123',
  creditPackId: 'pack-123',
  purchasedAt: new Date('2026-02-01'),
  expiresAt: FUTURE_EXPIRES_AT,
  status: 'ACTIVE' as const,
  stripeCheckoutSessionId: 'cs_test_123',
  stripePaymentIntentId: 'pi_test_123',
  amountPaid: new Decimal(600),
  createdAt: new Date('2026-02-01'),
  updatedAt: new Date('2026-02-01'),
  ...overrides,
})

const createMockBalance = (overrides: Record<string, any> = {}) => ({
  id: 'balance-123',
  creditPackPurchaseId: 'purchase-123',
  creditPackItemId: 'item-123',
  productId: 'product-123',
  originalQuantity: 10,
  remainingQuantity: 7,
  ...overrides,
})

const createMockTransaction = (overrides: Record<string, any> = {}) => ({
  id: 'tx-123',
  venueId: 'venue-123',
  customerId: 'customer-123',
  creditPackPurchaseId: 'purchase-123',
  creditItemBalanceId: 'balance-123',
  type: 'REDEEM' as const,
  quantity: -1,
  reason: null,
  createdById: 'staff-123',
  createdAt: new Date('2026-02-15'),
  ...overrides,
})

const createMockCustomer = (overrides: Record<string, any> = {}) => ({
  id: 'customer-123',
  firstName: 'Juan',
  lastName: 'Garcia',
  email: 'juan@example.com',
  phone: '+5215512345678',
  ...overrides,
})

describe('Credit Pack Dashboard Service', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    // Descuentos condicionados al saldo (D4, Task 0): por default la fila sí tenía saldo.
    prismaMock.creditItemBalance.updateMany.mockResolvedValue({ count: 1 } as any)
    // clearAllMocks no vacía la fila de mockResolvedValueOnce: sin esto, una relectura que una prueba no consumió se le cuela a la siguiente.
    prismaMock.creditItemBalance.findUnique.mockReset()
    // hz:433063d4:D18: la compra releída bajo su candado; por default sigue activa.
    prismaMock.$queryRaw.mockResolvedValue([{ status: CreditPurchaseStatus.ACTIVE }] as any)
  })

  // ==========================================
  // getCreditPacks
  // ==========================================

  describe('getCreditPacks', () => {
    it('should return all packs for a venue with items and product details', async () => {
      const mockProduct = { id: 'product-123', name: 'Clase de Yoga', type: 'SERVICE', price: new Decimal(150), imageUrl: null }
      const mockPacks = [
        createMockPack({
          items: [createMockPackItem({ product: mockProduct })],
          _count: { purchases: 3 },
        }),
        createMockPack({
          id: 'pack-456',
          name: 'Pack Basico',
          displayOrder: 1,
          items: [createMockPackItem({ id: 'item-456', creditPackId: 'pack-456', product: mockProduct })],
          _count: { purchases: 0 },
        }),
      ]

      prismaMock.creditPack.findMany.mockResolvedValue(mockPacks)

      const result = await getCreditPacks('venue-123')

      expect(result).toHaveLength(2)
      expect(result[0].name).toBe('Pack Fitness Premium')
      expect(result[0].items).toHaveLength(1)
      expect(result[0].items[0].product.name).toBe('Clase de Yoga')
      expect(result[0]._count.purchases).toBe(3)
      expect(result[1].name).toBe('Pack Basico')
      expect(prismaMock.creditPack.findMany).toHaveBeenCalledWith({
        where: { venueId: 'venue-123' },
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
                  allowCreditRedemption: true,
                  deletedAt: true,
                  active: true,
                },
              },
              ...OTRAS_CLASES,
            },
          },
          _count: { select: { purchases: { where: NO_IMPORTADA } } },
        },
        orderBy: { displayOrder: 'asc' },
      })
    })

    it('should return empty array when no packs exist', async () => {
      prismaMock.creditPack.findMany.mockResolvedValue([])

      const result = await getCreditPacks('venue-123')

      expect(result).toEqual([])
      expect(prismaMock.creditPack.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { venueId: 'venue-123' },
        }),
      )
    })

    it('should order by displayOrder', async () => {
      prismaMock.creditPack.findMany.mockResolvedValue([])

      await getCreditPacks('venue-123')

      expect(prismaMock.creditPack.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          orderBy: { displayOrder: 'asc' },
        }),
      )
    })
  })

  // ==========================================
  // getCreditPackById
  // ==========================================

  describe('getCreditPackById', () => {
    it('should return pack with items and purchase count', async () => {
      const mockProduct = { id: 'product-123', name: 'Clase de Yoga', type: 'SERVICE', price: new Decimal(150), imageUrl: null }
      const mockPack = createMockPack({
        items: [createMockPackItem({ product: mockProduct })],
        _count: { purchases: 5 },
      })

      prismaMock.creditPack.findFirst.mockResolvedValue(mockPack)

      const result = await getCreditPackById('venue-123', 'pack-123')

      expect(result.id).toBe('pack-123')
      expect(result.name).toBe('Pack Fitness Premium')
      expect(result.items).toHaveLength(1)
      expect(result._count.purchases).toBe(5)
      expect(prismaMock.creditPack.findFirst).toHaveBeenCalledWith({
        where: { id: 'pack-123', venueId: 'venue-123' },
        include: {
          items: {
            include: {
              product: {
                select: { id: true, name: true, type: true, price: true, imageUrl: true },
              },
              ...OTRAS_CLASES,
            },
          },
          _count: { select: { purchases: { where: NO_IMPORTADA } } },
        },
      })
      expect(prismaMock.$transaction).toHaveBeenCalledWith(expect.any(Function), {
        isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      })
    })

    it('should throw NotFoundError when pack does not exist', async () => {
      prismaMock.creditPack.findFirst.mockResolvedValue(null)

      await expect(getCreditPackById('venue-123', 'nonexistent')).rejects.toThrow(NotFoundError)
      await expect(getCreditPackById('venue-123', 'nonexistent')).rejects.toThrow('Paquete de creditos no encontrado')
    })

    it('should throw NotFoundError when pack belongs to different venue', async () => {
      // findFirst with { id, venueId } won't find a pack that belongs to another venue
      prismaMock.creditPack.findFirst.mockResolvedValue(null)

      await expect(getCreditPackById('other-venue', 'pack-123')).rejects.toThrow(NotFoundError)
    })
  })

  // ==========================================
  // createCreditPack
  // ==========================================

  describe('createCreditPack', () => {
    const createData = {
      name: 'Pack Fitness Premium',
      description: 'Pack de clases y productos',
      price: 600,
      currency: 'MXN',
      validityDays: 90,
      items: [
        { productId: 'product-123', quantity: 10 },
        { productId: 'product-456', quantity: 5 },
      ],
    }

    it('should create pack with items and Stripe product/price', async () => {
      const mockProduct = { id: 'product-123', name: 'Clase de Yoga', type: 'SERVICE', price: new Decimal(150), imageUrl: null }
      const expectedPack = createMockPack({
        stripeProductId: 'prod_test123',
        stripePriceId: 'price_test123',
        items: [
          createMockPackItem({ product: mockProduct }),
          createMockPackItem({ id: 'item-456', productId: 'product-456', product: { ...mockProduct, id: 'product-456', name: 'Batido' } }),
        ],
      })

      prismaMock.product.findMany.mockResolvedValue([{ id: 'product-123' }, { id: 'product-456' }])
      prismaMock.creditPack.create.mockResolvedValue(expectedPack)

      const result = await createCreditPack('venue-123', { ...createData, badgeText: 'Más popular', badgeIcon: 'star' })

      expect(result.id).toBe('pack-123')
      expect(result.stripeProductId).toBe('prod_test123')
      expect(result.stripePriceId).toBe('price_test123')
      expect(result.items).toHaveLength(2)

      // Verify product validation query
      expect(prismaMock.product.findMany).toHaveBeenCalledWith({
        where: { id: { in: ['product-123', 'product-456'] }, venueId: 'venue-123' },
        select: { id: true, name: true, active: true },
        take: 2,
      })

      // Verify pack creation call
      expect(prismaMock.creditPack.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          venueId: 'venue-123',
          name: 'Pack Fitness Premium',
          badgeText: 'Más popular',
          badgeIcon: 'star',
          stripeProductId: 'prod_test123',
          stripePriceId: 'price_test123',
          items: {
            create: [
              { productId: 'product-123', quantity: 10 },
              { productId: 'product-456', quantity: 5 },
            ],
          },
        }),
        include: expect.objectContaining({
          items: expect.any(Object),
        }),
      })
    })

    // hz:00e03653:D11: con `undefined` la base pone su default (a la venta).
    it.each([
      [false, false],
      [true, true],
      [undefined, undefined],
    ])('un paquete creado con active=%s se guarda con %s', async (active, guardado) => {
      prismaMock.product.findMany.mockResolvedValue([{ id: 'product-123' }, { id: 'product-456' }])
      prismaMock.creditPack.create.mockResolvedValue(createMockPack())

      await createCreditPack('venue-123', { ...createData, active })

      expect(prismaMock.creditPack.create.mock.calls[0][0].data.active).toBe(guardado)
    })

    it('should validate all products exist in venue', async () => {
      prismaMock.product.findMany.mockResolvedValue([{ id: 'product-123' }, { id: 'product-456' }])
      prismaMock.creditPack.create.mockResolvedValue(createMockPack())

      await createCreditPack('venue-123', createData)

      expect(prismaMock.product.findMany).toHaveBeenCalledWith({
        where: { id: { in: ['product-123', 'product-456'] }, venueId: 'venue-123' },
        select: { id: true, name: true, active: true },
        take: 2,
      })
    })

    it('should throw BadRequestError if product does not exist', async () => {
      // Only one product found when two were requested
      prismaMock.product.findMany.mockResolvedValue([{ id: 'product-123' }])

      await expect(createCreditPack('venue-123', createData)).rejects.toThrow(BadRequestError)
      await expect(createCreditPack('venue-123', createData)).rejects.toThrow(
        'Uno o mas productos no existen o no estan activos en esta sucursal',
      )
    })

    it('should throw BadRequestError for duplicate product IDs in items', async () => {
      const dataWithDuplicates = {
        ...createData,
        items: [
          { productId: 'product-123', quantity: 10 },
          { productId: 'product-123', quantity: 5 },
        ],
      }

      // La base contesta una sola fila por producto: la repetida se revisa antes de leerla, o el mensaje diría que falta uno.
      prismaMock.product.findMany.mockResolvedValue([{ id: 'product-123' }])

      await expect(createCreditPack('venue-123', dataWithDuplicates)).rejects.toThrow(BadRequestError)
      await expect(createCreditPack('venue-123', dataWithDuplicates)).rejects.toThrow(
        'No se puede incluir el mismo producto mas de una vez en un paquete',
      )
    })

    it('hz:nube0000:na8d234c: Stripe se llama con tope de 5 s y sin reintentos (un Stripe lento no detiene el guardado)', async () => {
      prismaMock.product.findMany.mockResolvedValue([{ id: 'product-123' }, { id: 'product-456' }])
      prismaMock.creditPack.create.mockResolvedValue(createMockPack())
      await createCreditPack('venue-123', createData)
      const opciones = { timeout: 5000, maxNetworkRetries: 0 }
      expect(mockStripeInstance.products.create).toHaveBeenCalledWith(expect.anything(), opciones)
      expect(mockStripeInstance.prices.create).toHaveBeenCalledWith(expect.anything(), opciones)
    })

    it('should handle Stripe failure gracefully (create pack without stripe IDs)', async () => {
      // Make the Stripe product creation fail
      mockStripeInstance.products.create.mockRejectedValueOnce(new Error('Stripe API error'))

      prismaMock.product.findMany.mockResolvedValue([{ id: 'product-123' }, { id: 'product-456' }])
      const expectedPack = createMockPack({
        stripeProductId: undefined,
        stripePriceId: undefined,
      })
      prismaMock.creditPack.create.mockResolvedValue(expectedPack)

      const result = await createCreditPack('venue-123', createData)

      expect(result).toBeDefined()
      // Pack should be created even when Stripe fails
      expect(prismaMock.creditPack.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            venueId: 'venue-123',
            name: 'Pack Fitness Premium',
          }),
        }),
      )
    })

    it('should use Decimal for price', async () => {
      prismaMock.product.findMany.mockResolvedValue([{ id: 'product-123' }, { id: 'product-456' }])
      prismaMock.creditPack.create.mockResolvedValue(createMockPack())

      await createCreditPack('venue-123', createData)

      const createCall = prismaMock.creditPack.create.mock.calls[0][0]
      expect(createCall.data.price).toBeInstanceOf(Decimal)
      expect(createCall.data.price.toNumber()).toBe(600)
    })

    it('should default currency to MXN if not provided', async () => {
      const dataWithoutCurrency = { ...createData, currency: undefined }
      prismaMock.product.findMany.mockResolvedValue([{ id: 'product-123' }, { id: 'product-456' }])
      prismaMock.creditPack.create.mockResolvedValue(createMockPack())

      await createCreditPack('venue-123', dataWithoutCurrency)

      const createCall = prismaMock.creditPack.create.mock.calls[0][0]
      expect(createCall.data.currency).toBe('MXN')
    })

    it('should default displayOrder to 0 if not provided', async () => {
      const dataWithoutOrder = { ...createData, displayOrder: undefined }
      prismaMock.product.findMany.mockResolvedValue([{ id: 'product-123' }, { id: 'product-456' }])
      prismaMock.creditPack.create.mockResolvedValue(createMockPack())

      await createCreditPack('venue-123', dataWithoutOrder)

      const createCall = prismaMock.creditPack.create.mock.calls[0][0]
      expect(createCall.data.displayOrder).toBe(0)
    })
  })

  // ==========================================
  // updateCreditPack
  // ==========================================

  describe('updateCreditPack', () => {
    it('should update basic fields (name, description, price)', async () => {
      const existing = createMockPack({
        stripeProductId: 'prod_test',
        stripePriceId: 'price_test',
        price: new Decimal(600),
      })
      prismaMock.creditPack.findFirst.mockResolvedValue(existing)

      const updatedPack = createMockPack({
        name: 'Pack Premium Actualizado',
        description: 'Descripcion actualizada',
        price: new Decimal(600),
      })
      prismaMock.creditPack.update.mockResolvedValue(updatedPack)

      const result = await updateCreditPack('venue-123', 'pack-123', {
        name: 'Pack Premium Actualizado',
        description: 'Descripcion actualizada',
      })

      expect(result.name).toBe('Pack Premium Actualizado')
      expect(prismaMock.$transaction).toHaveBeenCalled()
    })

    it('quitar el texto del destacado quita también el ícono', async () => {
      prismaMock.creditPack.findFirst.mockResolvedValue(createMockPack({ price: new Decimal(600) }))
      prismaMock.creditPack.update.mockResolvedValue(createMockPack())

      await updateCreditPack('venue-123', 'pack-123', { badgeText: null })

      expect(prismaMock.creditPack.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ badgeText: null, badgeIcon: null }) }),
      )
    })

    it('guarda el destacado completo', async () => {
      prismaMock.creditPack.findFirst.mockResolvedValue(createMockPack({ price: new Decimal(600) }))
      prismaMock.creditPack.update.mockResolvedValue(createMockPack())

      await updateCreditPack('venue-123', 'pack-123', { badgeText: 'Más popular', badgeIcon: 'star' })

      expect(prismaMock.creditPack.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ badgeText: 'Más popular', badgeIcon: 'star' }) }),
      )
    })

    it('un cambio sin las llaves del destacado no las toca', async () => {
      prismaMock.creditPack.findFirst.mockResolvedValue(createMockPack({ price: new Decimal(600) }))
      prismaMock.creditPack.update.mockResolvedValue(createMockPack())

      await updateCreditPack('venue-123', 'pack-123', { name: 'Otro nombre' })

      const data = (prismaMock.creditPack.update.mock.calls[0][0] as any).data
      expect(data).not.toHaveProperty('badgeText')
      expect(data).not.toHaveProperty('badgeIcon')
    })

    it('guarda active (interruptor «A la venta»), igual que Desactivar', async () => {
      prismaMock.creditPack.findFirst.mockResolvedValue(createMockPack({ price: new Decimal(600) }))
      prismaMock.creditPack.update.mockResolvedValue(createMockPack({ active: false }))

      await updateCreditPack('venue-123', 'pack-123', { active: false })

      expect(prismaMock.creditPack.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ active: false }) }),
      )
    })

    it('should throw NotFoundError when pack does not exist', async () => {
      prismaMock.creditPack.findFirst.mockResolvedValue(null)

      await expect(updateCreditPack('venue-123', 'nonexistent', { name: 'Updated' })).rejects.toThrow(NotFoundError)
      await expect(updateCreditPack('venue-123', 'nonexistent', { name: 'Updated' })).rejects.toThrow('Paquete de creditos no encontrado')
    })

    it('should create new Stripe price when price changes', async () => {
      const existing = createMockPack({
        price: new Decimal(600),
        stripeProductId: 'prod_test',
        stripePriceId: 'price_old',
      })
      prismaMock.creditPack.findFirst.mockResolvedValue(existing)

      const updatedPack = createMockPack({ price: new Decimal(750), stripePriceId: 'price_test123' })
      prismaMock.creditPack.update.mockResolvedValue(updatedPack)

      await updateCreditPack('venue-123', 'pack-123', { price: 750 })

      // The service creates a new Stripe price
      expect(mockStripeInstance.prices.create).toHaveBeenCalledWith(
        {
          product: 'prod_test',
          unit_amount: 75000,
          currency: 'mxn',
          metadata: { type: 'credit_pack', venueId: 'venue-123' },
        },
        { timeout: 5000, maxNetworkRetries: 0 },
      )

      // The service archives the old price
      expect(mockStripeInstance.prices.update).toHaveBeenCalledWith('price_old', { active: false }, { timeout: 5000, maxNetworkRetries: 0 })
    })

    it('cambiar el producto: el renglón viejo sale (sus saldos vendidos sólo pierden el enlace) y entra el nuevo', async () => {
      const existing = createMockPack()
      prismaMock.creditPack.findFirst.mockResolvedValue(existing)
      prismaMock.creditPack.findUnique.mockResolvedValue({ items: [{ id: 'item-old', productId: 'product-456', quantity: 10 }] })

      prismaMock.product.findMany.mockResolvedValue([{ id: 'product-789' }])
      prismaMock.creditItemBalance.updateMany.mockResolvedValue({ count: 1 })
      prismaMock.creditPackItem.deleteMany.mockResolvedValue({ count: 1 })
      prismaMock.creditPackItem.create.mockResolvedValue(createMockPackItem({ productId: 'product-789', quantity: 20 }))

      const updatedPack = createMockPack()
      prismaMock.creditPack.update.mockResolvedValue(updatedPack)

      await updateCreditPack('venue-123', 'pack-123', {
        items: [{ productId: 'product-789', quantity: 20 }],
      })

      // Lo ya vendido conserva sus créditos: sólo se suelta el enlace al renglón que sale
      expect(prismaMock.creditItemBalance.updateMany).toHaveBeenCalledWith({
        where: { creditPackItemId: { in: ['item-old'] } },
        data: { creditPackItemId: null },
      })
      // Sólo se borra el renglón que sale, nunca todos los del paquete
      expect(prismaMock.creditPackItem.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ['item-old'] } } })
      expect(prismaMock.creditPackItem.create).toHaveBeenCalledWith({
        data: {
          creditPackId: 'pack-123',
          productId: 'product-789',
          quantity: 20,
        },
      })
    })

    it('🔴 guardar con los MISMOS productos no borra ni crea renglones (un paquete vendido se puede editar)', async () => {
      prismaMock.creditPack.findFirst.mockResolvedValue(createMockPack())
      prismaMock.creditPack.findUnique.mockResolvedValue({ items: [{ id: 'item-1', productId: 'product-456', quantity: 5 }] })
      prismaMock.product.findMany.mockResolvedValue([{ id: 'product-456' }])
      prismaMock.creditPack.update.mockResolvedValue(createMockPack())

      await updateCreditPack('venue-123', 'pack-123', { name: '5 Sesiones', items: [{ productId: 'product-456', quantity: 5 }] })

      expect(prismaMock.creditPackItem.deleteMany).not.toHaveBeenCalled()
      expect(prismaMock.creditPackItem.create).not.toHaveBeenCalled()
      expect(prismaMock.creditPackItem.update).not.toHaveBeenCalled()
      expect(prismaMock.creditItemBalance.updateMany).not.toHaveBeenCalled()
      expect(prismaMock.creditPackItemProduct.deleteMany).not.toHaveBeenCalled()
    })

    it('cambiar sólo la cantidad actualiza el renglón en su lugar', async () => {
      prismaMock.creditPack.findFirst.mockResolvedValue(createMockPack())
      prismaMock.creditPack.findUnique.mockResolvedValue({ items: [{ id: 'item-1', productId: 'product-456', quantity: 5 }] })
      prismaMock.product.findMany.mockResolvedValue([{ id: 'product-456' }])
      prismaMock.creditPack.update.mockResolvedValue(createMockPack())

      await updateCreditPack('venue-123', 'pack-123', { items: [{ productId: 'product-456', quantity: 8 }] })

      expect(prismaMock.creditPackItem.update).toHaveBeenCalledWith({ where: { id: 'item-1' }, data: { quantity: 8 } })
      expect(prismaMock.creditPackItem.deleteMany).not.toHaveBeenCalled()
    })

    it('should validate new items products exist', async () => {
      const existing = createMockPack()
      prismaMock.creditPack.findFirst.mockResolvedValue(existing)

      // Product not found -> length mismatch
      prismaMock.product.findMany.mockResolvedValue([])

      await expect(
        updateCreditPack('venue-123', 'pack-123', {
          items: [{ productId: 'nonexistent', quantity: 5 }],
        }),
      ).rejects.toThrow(BadRequestError)

      await expect(
        updateCreditPack('venue-123', 'pack-123', {
          items: [{ productId: 'nonexistent', quantity: 5 }],
        }),
      ).rejects.toThrow('Uno o mas productos no existen o no estan activos en esta sucursal')
    })

    it('should not create Stripe price when price does not change', async () => {
      const existing = createMockPack({ price: new Decimal(600), stripeProductId: 'prod_test', stripePriceId: 'price_test' })
      prismaMock.creditPack.findFirst.mockResolvedValue(existing)

      const updatedPack = createMockPack({ name: 'Same Price' })
      prismaMock.creditPack.update.mockResolvedValue(updatedPack)

      mockStripeInstance.prices.create.mockClear()

      await updateCreditPack('venue-123', 'pack-123', { name: 'Same Price' })

      expect(mockStripeInstance.prices.create).not.toHaveBeenCalled()
    })

    it('should use Decimal for updated price', async () => {
      const existing = createMockPack({ price: new Decimal(600), stripeProductId: 'prod_test' })
      prismaMock.creditPack.findFirst.mockResolvedValue(existing)
      prismaMock.creditPack.update.mockResolvedValue(createMockPack({ price: new Decimal(750) }))

      await updateCreditPack('venue-123', 'pack-123', { price: 750 })

      const updateCall = prismaMock.creditPack.update.mock.calls[0][0]
      expect(updateCall.data.price).toBeInstanceOf(Decimal)
      expect(updateCall.data.price.toNumber()).toBe(750)
    })
  })

  // ==========================================
  // hz:79185340:D6 · «Contar los días desde la primera clase reservada»
  // ==========================================

  describe('vigencia desde la primera clase (hz:79185340:D6)', () => {
    const alta = (extra: Record<string, unknown>) =>
      createCreditPack('venue-123', { name: '10 clases', price: 1000, items: [{ productId: 'product-123', quantity: 10 }], ...extra })
    const guardado = (fn: jest.Mock) => (fn.mock.calls[0][0] as any).data

    beforeEach(() => {
      prismaMock.product.findMany.mockResolvedValue([{ id: 'product-123' }])
      prismaMock.creditPack.create.mockResolvedValue(createMockPack())
      prismaMock.creditPack.findFirst.mockResolvedValue(createMockPack({ price: new Decimal(1000) }))
      prismaMock.creditPack.update.mockResolvedValue(createMockPack())
    })
    /** Lo que había guardado antes del cambio (lo lee bajo el candado). */
    const antes = (validityDays: number | null, validityStartsOnFirstClass: boolean) =>
      prismaMock.creditPack.findUnique.mockResolvedValue({ validityDays, validityStartsOnFirstClass, items: [] } as any)

    it('alta con el interruptor y 30 días → se guarda prendido', async () => {
      await alta({ validityDays: 30, validityStartsOnFirstClass: true })
      expect(guardado(prismaMock.creditPack.create)).toMatchObject({ validityDays: 30, validityStartsOnFirstClass: true })
    })

    it('alta con el interruptor y sin días → se guarda apagado, sin error', async () => {
      await alta({ validityStartsOnFirstClass: true })
      expect(guardado(prismaMock.creditPack.create)).toMatchObject({ validityStartsOnFirstClass: false })
    })

    it('alta sin el campo → apagado, como hoy', async () => {
      await alta({ validityDays: 30 })
      expect(guardado(prismaMock.creditPack.create)).toMatchObject({ validityDays: 30, validityStartsOnFirstClass: false })
    })

    it('edición sin el campo → no lo cambia', async () => {
      antes(30, true)
      await updateCreditPack('venue-123', 'pack-123', { name: 'Otro nombre' })
      expect(guardado(prismaMock.creditPack.update)).not.toHaveProperty('validityStartsOnFirstClass')
    })

    it('edición que sólo cambia los días (30 → 15) → sigue prendido', async () => {
      antes(30, true)
      await updateCreditPack('venue-123', 'pack-123', { validityDays: 15 })
      expect(guardado(prismaMock.creditPack.update)).toMatchObject({ validityDays: 15, validityStartsOnFirstClass: true })
    })

    it('🔴 un POS viejo manda validityDays: null sin el interruptor → queda apagado, sin error', async () => {
      antes(30, true)
      await updateCreditPack('venue-123', 'pack-123', { validityDays: null })
      expect(guardado(prismaMock.creditPack.update)).toMatchObject({ validityDays: null, validityStartsOnFirstClass: false })
    })

    it('prenderlo en un paquete que ya tiene 30 días → prendido; con validityDays: null en la misma edición → apagado', async () => {
      antes(30, false)
      await updateCreditPack('venue-123', 'pack-123', { validityStartsOnFirstClass: true })
      expect(guardado(prismaMock.creditPack.update)).toMatchObject({ validityStartsOnFirstClass: true })

      prismaMock.creditPack.update.mockClear()
      await updateCreditPack('venue-123', 'pack-123', { validityStartsOnFirstClass: true, validityDays: null })
      expect(guardado(prismaMock.creditPack.update)).toMatchObject({ validityStartsOnFirstClass: false })
    })

    it('prenderlo en un paquete sin días → apagado', async () => {
      antes(null, false)
      await updateCreditPack('venue-123', 'pack-123', { validityStartsOnFirstClass: true })
      expect(guardado(prismaMock.creditPack.update)).toMatchObject({ validityStartsOnFirstClass: false })
    })

    it('apagarlo → apagado; editar el paquete no toca las compras ya vendidas', async () => {
      antes(30, true)
      await updateCreditPack('venue-123', 'pack-123', { validityStartsOnFirstClass: false })
      expect(guardado(prismaMock.creditPack.update)).toMatchObject({ validityStartsOnFirstClass: false })
      expect(prismaMock.creditPackPurchase.update).not.toHaveBeenCalled()
      expect(prismaMock.creditPackPurchase.updateMany).not.toHaveBeenCalled()
    })
  })

  // ==========================================
  // deactivateCreditPack
  // ==========================================

  describe('deactivateCreditPack', () => {
    it('should set active=false', async () => {
      const mockPack = createMockPack()
      prismaMock.creditPack.findFirst.mockResolvedValue(mockPack)

      const deactivatedPack = createMockPack({ active: false })
      prismaMock.creditPack.update.mockResolvedValue(deactivatedPack)

      const result = await deactivateCreditPack('venue-123', 'pack-123')

      expect(result.active).toBe(false)
      expect(prismaMock.creditPack.update).toHaveBeenCalledWith({
        where: { id: 'pack-123' },
        data: { active: false },
      })
    })

    it('should throw NotFoundError when pack does not exist', async () => {
      prismaMock.creditPack.findFirst.mockResolvedValue(null)

      await expect(deactivateCreditPack('venue-123', 'nonexistent')).rejects.toThrow(NotFoundError)
      await expect(deactivateCreditPack('venue-123', 'nonexistent')).rejects.toThrow('Paquete de creditos no encontrado')
    })

    it('should scope lookup by venueId', async () => {
      prismaMock.creditPack.findFirst.mockResolvedValue(null)

      await expect(deactivateCreditPack('venue-123', 'pack-123')).rejects.toThrow(NotFoundError)

      expect(prismaMock.creditPack.findFirst).toHaveBeenCalledWith({
        where: { id: 'pack-123', venueId: 'venue-123' },
      })
    })
  })

  // ==========================================
  // getCustomerPurchases
  // ==========================================

  describe('getCustomerPurchases', () => {
    it('should return paginated purchases with customer/balance details', async () => {
      const mockPurchases = [
        createMockPurchase({
          customer: createMockCustomer(),
          creditPack: { name: 'Pack Fitness Premium' },
          itemBalances: [
            createMockBalance({
              product: { id: 'product-123', name: 'Clase de Yoga', type: 'SERVICE' },
            }),
          ],
        }),
      ]

      prismaMock.creditPackPurchase.findMany.mockResolvedValue(mockPurchases)
      prismaMock.creditPackPurchase.count.mockResolvedValue(1)

      const result = await getCustomerPurchases('venue-123', {})

      expect(result.purchases).toHaveLength(1)
      expect(result.total).toBe(1)
      expect(result.page).toBe(1)
      expect(result.limit).toBe(20)
      expect(result.totalPages).toBe(1)
      expect(result.purchases[0].customer.firstName).toBe('Juan')
      expect(result.purchases[0].creditPack.name).toBe('Pack Fitness Premium')
      expect(result.purchases[0].itemBalances).toHaveLength(1)
    })

    it('should filter by customerId', async () => {
      prismaMock.creditPackPurchase.findMany.mockResolvedValue([])
      prismaMock.creditPackPurchase.count.mockResolvedValue(0)

      await getCustomerPurchases('venue-123', { customerId: 'customer-456' })

      expect(prismaMock.creditPackPurchase.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { venueId: 'venue-123', customerId: 'customer-456' },
        }),
      )
      expect(prismaMock.creditPackPurchase.count).toHaveBeenCalledWith({
        where: { venueId: 'venue-123', customerId: 'customer-456' },
      })
    })

    it('should filter by status', async () => {
      prismaMock.creditPackPurchase.findMany.mockResolvedValue([])
      prismaMock.creditPackPurchase.count.mockResolvedValue(0)

      await getCustomerPurchases('venue-123', { status: CreditPurchaseStatus.EXHAUSTED })

      expect(prismaMock.creditPackPurchase.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { venueId: 'venue-123', OR: [{ status: CreditPurchaseStatus.EXHAUSTED }] },
        }),
      )
    })

    // hz:c417f868:D1: más clientes que el tope: se buscan los primeros 5,000 y se dice, no se recorta callado.
    it.each([
      [5000, undefined],
      [5001, true],
    ])('con %i clientes que coinciden, searchCapped es %s', async (cuantos, searchCapped) => {
      prismaMock.$queryRaw.mockResolvedValue(Array.from({ length: cuantos }, (_, i) => ({ id: `c${i}` })) as any)
      prismaMock.creditPackPurchase.findMany.mockResolvedValue([])
      prismaMock.creditPackPurchase.count.mockResolvedValue(0)

      const r = await getCustomerPurchases('venue-123', { search: 'ana' })

      expect((r as { searchCapped?: boolean }).searchCapped).toBe(searchCapped)
      const { where } = prismaMock.creditPackPurchase.findMany.mock.calls.at(-1)![0] as any
      expect(where.AND.customerId.in).toHaveLength(5000)
    })

    // hz:c222f6db:D4: filtro y etiqueta salen del mismo instante: si vence mientras la base contesta, «Activo» no trae una que diga «Expirado».
    it('decides displayStatus with the same instant as the filter', async () => {
      const vence = new Date('2030-01-01T06:00:00.000Z')
      jest.useFakeTimers({ now: vence.getTime() - 1 })
      try {
        prismaMock.creditPackPurchase.findMany.mockImplementation(async () => {
          jest.setSystemTime(vence.getTime() + 1000)
          return [createMockPurchase({ status: CreditPurchaseStatus.ACTIVE, expiresAt: vence, itemBalances: [] })]
        })
        prismaMock.creditPackPurchase.count.mockResolvedValue(1)

        const antes = await getCustomerPurchases('venue-123', { status: CreditPurchaseStatus.ACTIVE })
        expect(antes.purchases[0]).toMatchObject({ status: 'ACTIVE', displayStatus: 'ACTIVE' })

        const despues = await getCustomerPurchases('venue-123', { status: CreditPurchaseStatus.EXPIRED })
        expect(despues.purchases[0]).toMatchObject({ status: 'ACTIVE', displayStatus: 'EXPIRED' })
      } finally {
        jest.useRealTimers()
      }
    })

    it('should return correct pagination metadata', async () => {
      prismaMock.creditPackPurchase.findMany.mockResolvedValue([])
      prismaMock.creditPackPurchase.count.mockResolvedValue(45)

      const result = await getCustomerPurchases('venue-123', { page: 2, limit: 10 })

      expect(result.page).toBe(2)
      expect(result.limit).toBe(10)
      expect(result.total).toBe(45)
      expect(result.totalPages).toBe(5) // Math.ceil(45 / 10)

      expect(prismaMock.creditPackPurchase.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          skip: 10, // (2-1) * 10
          take: 10,
        }),
      )
    })

    it('should default to page 1 and limit 20', async () => {
      prismaMock.creditPackPurchase.findMany.mockResolvedValue([])
      prismaMock.creditPackPurchase.count.mockResolvedValue(0)

      const result = await getCustomerPurchases('venue-123', {})

      expect(result.page).toBe(1)
      expect(result.limit).toBe(20)
      expect(prismaMock.creditPackPurchase.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          skip: 0,
          take: 20,
        }),
      )
    })

    it('should order by purchasedAt descending', async () => {
      prismaMock.creditPackPurchase.findMany.mockResolvedValue([])
      prismaMock.creditPackPurchase.count.mockResolvedValue(0)

      await getCustomerPurchases('venue-123', {})

      expect(prismaMock.creditPackPurchase.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          orderBy: [{ purchasedAt: 'desc' }, { id: 'desc' }],
        }),
      )
    })
  })

  // ==========================================
  // getTransactionHistory
  // ==========================================

  describe('getTransactionHistory', () => {
    it('should return paginated transactions', async () => {
      const mockTransactions = [
        createMockTransaction({
          customer: createMockCustomer(),
          creditItemBalance: {
            product: { id: 'product-123', name: 'Clase de Yoga' },
          },
          creditPackPurchase: {
            creditPack: { name: 'Pack Fitness Premium' },
          },
          createdBy: {
            staff: { firstName: 'Admin', lastName: 'Staff' },
          },
        }),
      ]

      prismaMock.creditTransaction.findMany.mockResolvedValue(mockTransactions)
      prismaMock.creditTransaction.count.mockResolvedValue(1)

      const result = await getTransactionHistory('venue-123', {})

      expect(result.transactions).toHaveLength(1)
      expect(result.total).toBe(1)
      expect(result.page).toBe(1)
      expect(result.limit).toBe(20)
      expect(result.totalPages).toBe(1)
    })

    it('should filter by customerId', async () => {
      prismaMock.creditTransaction.findMany.mockResolvedValue([])
      prismaMock.creditTransaction.count.mockResolvedValue(0)

      await getTransactionHistory('venue-123', { customerId: 'customer-456' })

      expect(prismaMock.creditTransaction.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { venueId: 'venue-123', customerId: 'customer-456' },
        }),
      )
    })

    it('should filter by type', async () => {
      prismaMock.creditTransaction.findMany.mockResolvedValue([])
      prismaMock.creditTransaction.count.mockResolvedValue(0)

      await getTransactionHistory('venue-123', { type: [CreditTransactionType.REDEEM, CreditTransactionType.ADJUST] })

      expect(prismaMock.creditTransaction.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { venueId: 'venue-123', type: { in: [CreditTransactionType.REDEEM, CreditTransactionType.ADJUST] } },
        }),
      )
    })

    // hz:bc31488e:D1: como en Compras: más clientes que el tope se dice, no se recorta callado.
    it.each([
      [5000, undefined],
      [5001, true],
    ])('con %i clientes que coinciden, searchCapped es %s', async (cuantos, searchCapped) => {
      prismaMock.$queryRaw.mockResolvedValue(Array.from({ length: cuantos }, (_, i) => ({ id: `c${i}` })) as any)
      prismaMock.creditTransaction.findMany.mockResolvedValue([])
      prismaMock.creditTransaction.count.mockResolvedValue(0)

      const r = await getTransactionHistory('venue-123', { search: 'ana' })

      expect((r as { searchCapped?: boolean }).searchCapped).toBe(searchCapped)
      const { where } = prismaMock.creditTransaction.findMany.mock.calls.at(-1)![0] as any
      expect(where.AND.customerId.in).toHaveLength(5000)
    })

    it('should return correct pagination metadata', async () => {
      prismaMock.creditTransaction.findMany.mockResolvedValue([])
      prismaMock.creditTransaction.count.mockResolvedValue(55)

      const result = await getTransactionHistory('venue-123', { page: 3, limit: 15 })

      expect(result.page).toBe(3)
      expect(result.limit).toBe(15)
      expect(result.total).toBe(55)
      expect(result.totalPages).toBe(4) // Math.ceil(55 / 15)
      expect(prismaMock.creditTransaction.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          skip: 30, // (3-1) * 15
          take: 15,
        }),
      )
    })

    it('should order by createdAt descending', async () => {
      prismaMock.creditTransaction.findMany.mockResolvedValue([])
      prismaMock.creditTransaction.count.mockResolvedValue(0)

      await getTransactionHistory('venue-123', {})

      expect(prismaMock.creditTransaction.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        }),
      )
    })

    it('should include related customer, balance, purchase, and createdBy', async () => {
      prismaMock.creditTransaction.findMany.mockResolvedValue([])
      prismaMock.creditTransaction.count.mockResolvedValue(0)

      await getTransactionHistory('venue-123', {})

      expect(prismaMock.creditTransaction.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          include: {
            customer: {
              select: { id: true, firstName: true, lastName: true, email: true, phone: true },
            },
            creditItemBalance: {
              include: {
                product: { select: { id: true, name: true } },
                alsoCovers: { select: { productId: true, product: { select: { name: true, type: true } } } },
              },
            },
            creditPackPurchase: {
              select: { creditPack: { select: { name: true } } },
            },
            createdBy: {
              select: { staff: { select: { firstName: true, lastName: true } } },
            },
          },
        }),
      )
    })

    // hz:cf6cbc51:D5: qué clase o cita pagó un saldo para varias clases. Lo que dice, con la base real, en `paqueteEnTotal.movimientos`.
    it('una página de 20 hace una sola consulta más: las reservas que pagaron', async () => {
      // Cubre el masaje y no el facial: de la cita sólo nombra el masaje.
      const creditItemBalance = {
        productId: 'masaje',
        product: { id: 'masaje', name: 'Masaje' },
        alsoCovers: [{ productId: 'yin', product: { name: 'Yin' } }],
      }
      const ids = Array.from({ length: 20 }, (_, i) => `reserva-${i}`)
      const startsAt = new Date('2027-01-14T13:00:00Z')
      const enClase = { startsAt, productId: 'yin', productIds: [], classSession: { startsAt, product: { name: 'Yin' } } }
      const enCita = { startsAt, productId: 'masaje', productIds: ['masaje', 'facial'], classSession: null }
      prismaMock.creditTransaction.findMany.mockResolvedValue(
        ids.map(reservationId => createMockTransaction({ reservationId, creditItemBalance })),
      )
      prismaMock.creditTransaction.count.mockResolvedValue(20)
      prismaMock.reservation.findMany.mockResolvedValueOnce(ids.map((id, i) => ({ id, ...(i % 2 ? enClase : enCita) })))

      const { transactions } = await getTransactionHistory('venue-123', {})

      expect(transactions.map(t => t.usedFor?.name)).toEqual(ids.map((_, i) => (i % 2 ? 'Yin' : 'Masaje')))
      expect(prismaMock.reservation.findMany).toHaveBeenCalledTimes(1)
      expect(prismaMock.reservation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: { in: ids }, venueId: 'venue-123' }, take: 20 }),
      )
      expect(prismaMock.product.findMany).not.toHaveBeenCalled() // los nombres ya vienen en el saldo
    })

    it('si ninguna fila lo necesita no consulta nada más, y el saldo de una sola clase sale igual que hoy', async () => {
      const saldo = { ...createMockBalance(), product: { id: 'hatha', name: 'Hatha' } }
      const deUna = createMockTransaction({ reservationId: 'reserva-1', creditItemBalance: saldo })
      const alsoCovers = [{ productId: 'yin', product: { name: 'Yin' } }]
      prismaMock.creditTransaction.findMany.mockResolvedValue([
        { ...deUna, creditItemBalance: { ...saldo, alsoCovers: [] } },
        createMockTransaction({ reservationId: null, creditItemBalance: { ...saldo, alsoCovers } }), // canje a mano
      ])
      prismaMock.creditTransaction.count.mockResolvedValue(2)

      const { transactions } = await getTransactionHistory('venue-123', {})

      expect(JSON.stringify(transactions[0])).toBe(JSON.stringify(deUna))
      expect(prismaMock.reservation.findMany).not.toHaveBeenCalled()
      expect(prismaMock.product.findMany).not.toHaveBeenCalled()
    })
  })

  // ==========================================
  // redeemItemManually
  // ==========================================

  describe('redeemItemManually', () => {
    it('should decrement balance and create REDEEM transaction', async () => {
      const mockBalance = createMockBalance({
        creditPackPurchase: {
          id: 'purchase-123',
          venueId: 'venue-123',
          customerId: 'customer-123',
          status: CreditPurchaseStatus.ACTIVE,
          expiresAt: FUTURE_EXPIRES_AT,
        },
      })
      prismaMock.creditItemBalance.findUnique.mockResolvedValue(mockBalance)

      const mockTransaction = createMockTransaction()
      prismaMock.creditTransaction.create.mockResolvedValue(mockTransaction)
      prismaMock.creditItemBalance.update.mockResolvedValue({
        ...mockBalance,
        remainingQuantity: 6,
      })

      // Still has remaining balances
      prismaMock.creditItemBalance.findMany.mockResolvedValue([createMockBalance({ remainingQuantity: 6 })])

      const result = await redeemItemManually('venue-123', 'balance-123', 'staff-123', 'Cliente presente')

      expect(result).toEqual(mockTransaction)

      // Should decrement balance by 1 — sólo si la fila TODAVÍA tiene saldo (D4, Task 0)
      expect(prismaMock.creditItemBalance.updateMany).toHaveBeenCalledWith({
        where: { id: 'balance-123', remainingQuantity: { gte: 1 } },
        data: { remainingQuantity: { decrement: 1 } },
      })
      expect(prismaMock.creditItemBalance.update).not.toHaveBeenCalled()

      // Should create REDEEM transaction
      expect(prismaMock.creditTransaction.create).toHaveBeenCalledWith({
        data: {
          venueId: 'venue-123',
          customerId: 'customer-123',
          creditPackPurchaseId: 'purchase-123',
          creditItemBalanceId: 'balance-123',
          type: 'REDEEM',
          quantity: -1,
          reason: 'Cliente presente',
          createdById: 'staff-123',
        },
      })
      expect(recalcularVigencia).toHaveBeenCalledWith(prismaMock, ['purchase-123'])
    })

    it('should throw NotFoundError for invalid balance ID', async () => {
      prismaMock.creditItemBalance.findUnique.mockResolvedValue(null)

      await expect(redeemItemManually('venue-123', 'nonexistent', 'staff-123')).rejects.toThrow(NotFoundError)
      await expect(redeemItemManually('venue-123', 'nonexistent', 'staff-123')).rejects.toThrow('Balance de credito no encontrado')
    })

    it('should throw BadRequestError when venue does not match', async () => {
      const mockBalance = createMockBalance({
        creditPackPurchase: {
          id: 'purchase-123',
          venueId: 'other-venue',
          customerId: 'customer-123',
          status: CreditPurchaseStatus.ACTIVE,
          expiresAt: null,
        },
      })
      prismaMock.creditItemBalance.findUnique.mockResolvedValue(mockBalance)

      // The service throws NotFoundError when venueId doesn't match (to avoid leaking info)
      await expect(redeemItemManually('venue-123', 'balance-123', 'staff-123')).rejects.toThrow(NotFoundError)
      await expect(redeemItemManually('venue-123', 'balance-123', 'staff-123')).rejects.toThrow('Balance de credito no encontrado')
    })

    it('should throw BadRequestError when purchase is not ACTIVE', async () => {
      const mockBalance = createMockBalance({
        creditPackPurchase: {
          id: 'purchase-123',
          venueId: 'venue-123',
          customerId: 'customer-123',
          status: CreditPurchaseStatus.REFUNDED,
          expiresAt: null,
        },
      })
      prismaMock.creditItemBalance.findUnique.mockResolvedValue(mockBalance)

      await expect(redeemItemManually('venue-123', 'balance-123', 'staff-123')).rejects.toThrow(BadRequestError)
      await expect(redeemItemManually('venue-123', 'balance-123', 'staff-123')).rejects.toThrow('La compra de creditos ya no esta activa')
    })

    // hz:b32ef103:D1 (Codex r1 #1): otra persona usó los últimos y la compra ya pasó a «Agotado»: se dice que no quedan, no «ya no está activa».
    // r2 #3: también si el saldo se leyó un instante antes de que se agotara (3) y el estado un instante después: EXHAUSTED es «no queda nada».
    it.each([0, 3])('una compra agotada dice que no quedan (saldo leído: %i)', async leido => {
      const mockBalance = createMockBalance({
        remainingQuantity: leido,
        creditPackPurchase: {
          id: 'purchase-123',
          venueId: 'venue-123',
          customerId: 'customer-123',
          status: CreditPurchaseStatus.EXHAUSTED,
          expiresAt: null,
        },
      })
      prismaMock.creditItemBalance.findUnique.mockResolvedValue(mockBalance)
      await expect(redeemItemManually('venue-123', 'balance-123', 'staff-123', undefined, undefined, 3)).rejects.toThrow(
        new BadRequestError('No hay creditos disponibles para canjear'),
      )
    })

    it('should throw BadRequestError when credits expired', async () => {
      const mockBalance = createMockBalance({
        creditPackPurchase: {
          id: 'purchase-123',
          venueId: 'venue-123',
          customerId: 'customer-123',
          status: CreditPurchaseStatus.ACTIVE,
          expiresAt: new Date('2025-01-01'), // In the past
        },
      })
      prismaMock.creditItemBalance.findUnique.mockResolvedValue(mockBalance)

      await expect(redeemItemManually('venue-123', 'balance-123', 'staff-123')).rejects.toThrow(BadRequestError)
      await expect(redeemItemManually('venue-123', 'balance-123', 'staff-123')).rejects.toThrow('Los creditos han expirado')
    })

    it('should throw BadRequestError when remaining quantity is 0', async () => {
      const mockBalance = createMockBalance({
        remainingQuantity: 0,
        creditPackPurchase: {
          id: 'purchase-123',
          venueId: 'venue-123',
          customerId: 'customer-123',
          status: CreditPurchaseStatus.ACTIVE,
          expiresAt: FUTURE_EXPIRES_AT,
        },
      })
      prismaMock.creditItemBalance.findUnique.mockResolvedValue(mockBalance)

      await expect(redeemItemManually('venue-123', 'balance-123', 'staff-123')).rejects.toThrow(BadRequestError)
      await expect(redeemItemManually('venue-123', 'balance-123', 'staff-123')).rejects.toThrow('No hay creditos disponibles para canjear')
    })

    it('si otro consumidor se llevó la última clase entre la lectura y la escritura, falla con el error de saldo y no escribe nada', async () => {
      const mockBalance = createMockBalance({
        remainingQuantity: 1, // lo que vio la lectura de afuera
        creditPackPurchase: {
          id: 'purchase-123',
          venueId: 'venue-123',
          customerId: 'customer-123',
          status: CreditPurchaseStatus.ACTIVE,
          expiresAt: FUTURE_EXPIRES_AT,
        },
      })
      // Para cuando escribe, la fila ya está en 0: la condición no la encuentra, y al releerla se ve ese 0.
      prismaMock.creditItemBalance.findUnique
        .mockResolvedValueOnce(mockBalance)
        .mockResolvedValueOnce(createMockBalance({ remainingQuantity: 0 }))
      prismaMock.creditItemBalance.updateMany.mockResolvedValue({ count: 0 } as any)

      await expect(redeemItemManually('venue-123', 'balance-123', 'staff-123')).rejects.toThrow(
        new BadRequestError('No hay creditos disponibles para canjear'),
      )
      expect(prismaMock.creditItemBalance.update).not.toHaveBeenCalled()
      expect(prismaMock.creditTransaction.create).not.toHaveBeenCalled()
      expect(prismaMock.creditPackPurchase.update).not.toHaveBeenCalled()
    })

    // hz:b32ef103:D1 (Codex r2 #2): bajó a 1, no alcanzó, y para cuando se relee alguien ya regresó créditos. No se inventa un número.
    it('si al releer ya alcanzan otra vez, dice que cambió justo ahora, sin inventar cuántos quedan', async () => {
      const conCinco = createMockBalance({
        remainingQuantity: 5,
        creditPackPurchase: {
          id: 'purchase-123',
          venueId: 'venue-123',
          customerId: 'customer-123',
          status: CreditPurchaseStatus.ACTIVE,
          expiresAt: FUTURE_EXPIRES_AT,
        },
      })
      prismaMock.creditItemBalance.findUnique.mockResolvedValueOnce(conCinco).mockResolvedValueOnce(conCinco)
      prismaMock.creditItemBalance.updateMany.mockResolvedValue({ count: 0 } as any)
      await expect(redeemItemManually('venue-123', 'balance-123', 'staff-123', undefined, undefined, 3)).rejects.toThrow(
        new BadRequestError('Los créditos cambiaron justo ahora y no se descontó nada: vuelve a intentar'),
      )
      expect(prismaMock.creditTransaction.create).not.toHaveBeenCalled()
    })

    it('should mark purchase as EXHAUSTED when all balances reach 0', async () => {
      const mockBalance = createMockBalance({
        remainingQuantity: 1, // Last credit
        creditPackPurchase: {
          id: 'purchase-123',
          venueId: 'venue-123',
          customerId: 'customer-123',
          status: CreditPurchaseStatus.ACTIVE,
          expiresAt: FUTURE_EXPIRES_AT,
        },
      })
      prismaMock.creditItemBalance.findUnique.mockResolvedValue(mockBalance)

      prismaMock.creditItemBalance.update.mockResolvedValue({ ...mockBalance, remainingQuantity: 0 })
      prismaMock.creditTransaction.create.mockResolvedValue(createMockTransaction())

      // No remaining balances with > 0
      prismaMock.creditItemBalance.findMany.mockResolvedValue([])

      await redeemItemManually('venue-123', 'balance-123', 'staff-123')

      expect(prismaMock.creditPackPurchase.update).toHaveBeenCalledWith({
        where: { id: 'purchase-123' },
        data: { status: CreditPurchaseStatus.EXHAUSTED },
      })
    })

    it('should NOT mark purchase as EXHAUSTED when other balances have remaining', async () => {
      const mockBalance = createMockBalance({
        remainingQuantity: 1,
        creditPackPurchase: {
          id: 'purchase-123',
          venueId: 'venue-123',
          customerId: 'customer-123',
          status: CreditPurchaseStatus.ACTIVE,
          expiresAt: FUTURE_EXPIRES_AT,
        },
      })
      prismaMock.creditItemBalance.findUnique.mockResolvedValue(mockBalance)

      prismaMock.creditItemBalance.update.mockResolvedValue({ ...mockBalance, remainingQuantity: 0 })
      prismaMock.creditTransaction.create.mockResolvedValue(createMockTransaction())

      // Other balances still have remaining
      prismaMock.creditItemBalance.findMany.mockResolvedValue([createMockBalance({ id: 'balance-other', remainingQuantity: 3 })])

      await redeemItemManually('venue-123', 'balance-123', 'staff-123')

      expect(prismaMock.creditPackPurchase.update).not.toHaveBeenCalled()
    })

    it('should use $transaction for atomicity', async () => {
      const mockBalance = createMockBalance({
        creditPackPurchase: {
          id: 'purchase-123',
          venueId: 'venue-123',
          customerId: 'customer-123',
          status: CreditPurchaseStatus.ACTIVE,
          expiresAt: FUTURE_EXPIRES_AT,
        },
      })
      prismaMock.creditItemBalance.findUnique.mockResolvedValue(mockBalance)
      prismaMock.creditTransaction.create.mockResolvedValue(createMockTransaction())
      prismaMock.creditItemBalance.findMany.mockResolvedValue([createMockBalance()])

      await redeemItemManually('venue-123', 'balance-123', 'staff-123')

      expect(prismaMock.$transaction).toHaveBeenCalled()
    })

    it('should handle null expiresAt (no expiration)', async () => {
      const mockBalance = createMockBalance({
        creditPackPurchase: {
          id: 'purchase-123',
          venueId: 'venue-123',
          customerId: 'customer-123',
          status: CreditPurchaseStatus.ACTIVE,
          expiresAt: null, // No expiration
        },
      })
      prismaMock.creditItemBalance.findUnique.mockResolvedValue(mockBalance)
      prismaMock.creditTransaction.create.mockResolvedValue(createMockTransaction())
      prismaMock.creditItemBalance.findMany.mockResolvedValue([createMockBalance()])

      // Should not throw expiration error
      await expect(redeemItemManually('venue-123', 'balance-123', 'staff-123')).resolves.toBeDefined()
    })
  })

  // ==========================================
  // adjustItemBalance
  // ==========================================

  describe('adjustItemBalance', () => {
    it('should increment balance and create ADJUST transaction with positive quantity', async () => {
      const mockBalance = createMockBalance({
        remainingQuantity: 5,
        creditPackPurchase: {
          id: 'purchase-123',
          venueId: 'venue-123',
          customerId: 'customer-123',
          status: CreditPurchaseStatus.ACTIVE,
        },
      })
      prismaMock.creditItemBalance.findUnique.mockResolvedValue(mockBalance)

      const mockTransaction = createMockTransaction({ type: 'ADJUST', quantity: 3 })
      prismaMock.creditTransaction.create.mockResolvedValue(mockTransaction)
      prismaMock.creditItemBalance.update.mockResolvedValue({ ...mockBalance, remainingQuantity: 8 })

      const result = await adjustItemBalance('venue-123', 'balance-123', 3, 'Cortesia del gerente', 'staff-123')

      expect(result).toEqual(mockTransaction)

      expect(prismaMock.creditItemBalance.update).toHaveBeenCalledWith({
        where: { id: 'balance-123' },
        data: { remainingQuantity: { increment: 3 } },
      })

      expect(prismaMock.creditTransaction.create).toHaveBeenCalledWith({
        data: {
          venueId: 'venue-123',
          customerId: 'customer-123',
          creditPackPurchaseId: 'purchase-123',
          creditItemBalanceId: 'balance-123',
          type: 'ADJUST',
          quantity: 3,
          reason: 'Cortesia del gerente',
          createdById: 'staff-123',
        },
      })
    })

    it('should decrement balance and create ADJUST transaction with negative quantity', async () => {
      const mockBalance = createMockBalance({
        remainingQuantity: 7,
        creditPackPurchase: {
          id: 'purchase-123',
          venueId: 'venue-123',
          customerId: 'customer-123',
          status: CreditPurchaseStatus.ACTIVE,
        },
      })
      prismaMock.creditItemBalance.findUnique.mockResolvedValue(mockBalance)

      const mockTransaction = createMockTransaction({ type: 'ADJUST', quantity: -2 })
      prismaMock.creditTransaction.create.mockResolvedValue(mockTransaction)
      prismaMock.creditItemBalance.update.mockResolvedValue({ ...mockBalance, remainingQuantity: 5 })

      const result = await adjustItemBalance('venue-123', 'balance-123', -2, 'Correccion de error', 'staff-123')

      expect(result).toEqual(mockTransaction)

      // Ajuste negativo = descuento: condicionado a que la fila TODAVÍA tenga saldo (D4, Task 0)
      expect(prismaMock.creditItemBalance.updateMany).toHaveBeenCalledWith({
        where: { id: 'balance-123', remainingQuantity: { gte: 2 } },
        data: { remainingQuantity: { increment: -2 } },
      })
      expect(prismaMock.creditItemBalance.update).not.toHaveBeenCalled()

      expect(prismaMock.creditTransaction.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          type: 'ADJUST',
          quantity: -2,
          reason: 'Correccion de error',
        }),
      })
    })

    it('should throw NotFoundError for invalid balance ID', async () => {
      prismaMock.creditItemBalance.findUnique.mockResolvedValue(null)

      await expect(adjustItemBalance('venue-123', 'nonexistent', 1, 'reason', 'staff-123')).rejects.toThrow(NotFoundError)
      await expect(adjustItemBalance('venue-123', 'nonexistent', 1, 'reason', 'staff-123')).rejects.toThrow(
        'Balance de credito no encontrado',
      )
    })

    it('ajuste negativo: si otro consumidor bajó el saldo entre la lectura y la escritura, falla con el error de saldo y no escribe', async () => {
      const mockBalance = createMockBalance({
        remainingQuantity: 1, // lo que vio la lectura de afuera
        creditPackPurchase: {
          id: 'purchase-123',
          venueId: 'venue-123',
          customerId: 'customer-123',
          status: CreditPurchaseStatus.ACTIVE,
        },
      })
      prismaMock.creditItemBalance.findUnique
        .mockResolvedValueOnce(mockBalance)
        // relectura dentro de la transacción, ya con el saldo que dejó el otro
        .mockResolvedValueOnce({ remainingQuantity: 0 } as any)
      prismaMock.creditItemBalance.updateMany.mockResolvedValue({ count: 0 } as any)

      await expect(adjustItemBalance('venue-123', 'balance-123', -1, 'Correccion', 'staff-123')).rejects.toThrow(
        new BadRequestError('El ajuste dejaria el balance en -1, no se permite balance negativo'),
      )
      expect(prismaMock.creditItemBalance.update).not.toHaveBeenCalled()
      expect(prismaMock.creditTransaction.create).not.toHaveBeenCalled()
    })

    it('ajuste positivo: igual que hoy (sin condición de saldo)', async () => {
      const mockBalance = createMockBalance({
        remainingQuantity: 0,
        creditPackPurchase: { id: 'purchase-123', venueId: 'venue-123', customerId: 'customer-123', status: CreditPurchaseStatus.ACTIVE },
      })
      prismaMock.creditItemBalance.findUnique.mockResolvedValue(mockBalance)
      prismaMock.creditTransaction.create.mockResolvedValue(createMockTransaction({ type: 'ADJUST', quantity: 2 }))

      await adjustItemBalance('venue-123', 'balance-123', 2, 'Cortesia', 'staff-123')

      expect(prismaMock.creditItemBalance.update).toHaveBeenCalledWith({
        where: { id: 'balance-123' },
        data: { remainingQuantity: { increment: 2 } },
      })
      expect(prismaMock.creditItemBalance.updateMany).not.toHaveBeenCalled()
    })

    it('should throw BadRequestError if adjustment would make balance negative', async () => {
      const mockBalance = createMockBalance({
        remainingQuantity: 3,
        creditPackPurchase: {
          id: 'purchase-123',
          venueId: 'venue-123',
          customerId: 'customer-123',
          status: CreditPurchaseStatus.ACTIVE,
        },
      })
      prismaMock.creditItemBalance.findUnique.mockResolvedValue(mockBalance)

      await expect(adjustItemBalance('venue-123', 'balance-123', -5, 'Too much', 'staff-123')).rejects.toThrow(BadRequestError)
      await expect(adjustItemBalance('venue-123', 'balance-123', -5, 'Too much', 'staff-123')).rejects.toThrow(
        'no se permite balance negativo',
      )
    })

    it('should reactivate EXHAUSTED purchase when adding credits back', async () => {
      const mockBalance = createMockBalance({
        remainingQuantity: 0,
        creditPackPurchase: {
          id: 'purchase-123',
          venueId: 'venue-123',
          customerId: 'customer-123',
          status: CreditPurchaseStatus.EXHAUSTED,
        },
      })
      prismaMock.creditItemBalance.findUnique.mockResolvedValue(mockBalance)

      prismaMock.creditItemBalance.update.mockResolvedValue({ ...mockBalance, remainingQuantity: 5 })
      prismaMock.creditTransaction.create.mockResolvedValue(createMockTransaction({ type: 'ADJUST', quantity: 5 }))
      prismaMock.$queryRaw.mockResolvedValue([{ status: CreditPurchaseStatus.EXHAUSTED }] as any)

      await adjustItemBalance('venue-123', 'balance-123', 5, 'Devolucion de creditos', 'staff-123')

      expect(prismaMock.creditPackPurchase.update).toHaveBeenCalledWith({
        where: { id: 'purchase-123' },
        data: { status: CreditPurchaseStatus.ACTIVE },
      })
    })

    it('should NOT reactivate purchase when status is not EXHAUSTED', async () => {
      const mockBalance = createMockBalance({
        remainingQuantity: 3,
        creditPackPurchase: {
          id: 'purchase-123',
          venueId: 'venue-123',
          customerId: 'customer-123',
          status: CreditPurchaseStatus.ACTIVE,
        },
      })
      prismaMock.creditItemBalance.findUnique.mockResolvedValue(mockBalance)

      prismaMock.creditItemBalance.update.mockResolvedValue({ ...mockBalance, remainingQuantity: 6 })
      prismaMock.creditTransaction.create.mockResolvedValue(createMockTransaction({ type: 'ADJUST', quantity: 3 }))

      await adjustItemBalance('venue-123', 'balance-123', 3, 'Bonus', 'staff-123')

      expect(prismaMock.creditPackPurchase.update).not.toHaveBeenCalled()
    })

    it('should throw NotFoundError when venue does not match', async () => {
      const mockBalance = createMockBalance({
        creditPackPurchase: {
          id: 'purchase-123',
          venueId: 'other-venue',
          customerId: 'customer-123',
          status: CreditPurchaseStatus.ACTIVE,
        },
      })
      prismaMock.creditItemBalance.findUnique.mockResolvedValue(mockBalance)

      await expect(adjustItemBalance('venue-123', 'balance-123', 1, 'reason', 'staff-123')).rejects.toThrow(NotFoundError)
    })

    it('should use $transaction for atomicity', async () => {
      const mockBalance = createMockBalance({
        remainingQuantity: 5,
        creditPackPurchase: {
          id: 'purchase-123',
          venueId: 'venue-123',
          customerId: 'customer-123',
          status: CreditPurchaseStatus.ACTIVE,
        },
      })
      prismaMock.creditItemBalance.findUnique.mockResolvedValue(mockBalance)
      prismaMock.creditTransaction.create.mockResolvedValue(createMockTransaction())

      await adjustItemBalance('venue-123', 'balance-123', 1, 'reason', 'staff-123')

      expect(prismaMock.$transaction).toHaveBeenCalled()
    })

    it('should allow adjustment that brings balance exactly to 0', async () => {
      const mockBalance = createMockBalance({
        remainingQuantity: 3,
        creditPackPurchase: {
          id: 'purchase-123',
          venueId: 'venue-123',
          customerId: 'customer-123',
          status: CreditPurchaseStatus.ACTIVE,
        },
      })
      prismaMock.creditItemBalance.findUnique.mockResolvedValue(mockBalance)
      prismaMock.creditTransaction.create.mockResolvedValue(createMockTransaction({ type: 'ADJUST', quantity: -3 }))

      // Should not throw — remaining 3 + (-3) = 0, which is valid
      await expect(adjustItemBalance('venue-123', 'balance-123', -3, 'Zero out', 'staff-123')).resolves.toBeDefined()
    })

    // hz:b32ef103:D3: el estado sigue al saldo también al bajar, igual que en el canje.
    describe('ajuste a la baja y el estado de la compra', () => {
      const bajarA0 = async (estado: CreditPurchaseStatus, otrosConSaldo: unknown[]) => {
        prismaMock.creditItemBalance.findUnique.mockResolvedValue(
          createMockBalance({
            remainingQuantity: 3,
            creditPackPurchase: { id: 'purchase-123', venueId: 'venue-123', customerId: 'customer-123', status: estado },
          }),
        )
        prismaMock.creditTransaction.create.mockResolvedValue(createMockTransaction({ type: 'ADJUST', quantity: -3 }))
        prismaMock.$queryRaw.mockResolvedValue([{ status: estado }] as any)
        prismaMock.creditItemBalance.findMany.mockResolvedValue(otrosConSaldo as any)
        await adjustItemBalance('venue-123', 'balance-123', -3, 'Zero out', 'staff-123')
      }

      it('sin ningún saldo, la compra pasa a EXHAUSTED', async () => {
        await bajarA0(CreditPurchaseStatus.ACTIVE, [])
        expect(prismaMock.creditPackPurchase.update).toHaveBeenCalledWith({
          where: { id: 'purchase-123' },
          data: { status: CreditPurchaseStatus.EXHAUSTED },
        })
      })

      it('si otro renglón todavía tiene saldo, la compra sigue ACTIVE', async () => {
        await bajarA0(CreditPurchaseStatus.ACTIVE, [createMockBalance({ id: 'balance-456', remainingQuantity: 1 })])
        expect(prismaMock.creditPackPurchase.update).not.toHaveBeenCalled()
      })

      it('una compra EXPIRED no cambia de estado', async () => {
        await bajarA0(CreditPurchaseStatus.EXPIRED, [])
        expect(prismaMock.creditPackPurchase.update).not.toHaveBeenCalled()
      })
    })
  })

  // ==========================================
  // refundPurchase
  // ==========================================

  describe('refundPurchase', () => {
    it('should zero all balances and create REFUND transactions', async () => {
      const mockPurchase = createMockPurchase({
        itemBalances: [
          createMockBalance({ id: 'balance-1', remainingQuantity: 5 }),
          createMockBalance({ id: 'balance-2', remainingQuantity: 3, productId: 'product-456' }),
        ],
      })
      prismaMock.creditPackPurchase.findFirst.mockResolvedValue(mockPurchase)
      prismaMock.creditItemBalance.update.mockResolvedValue({})
      prismaMock.creditTransaction.create.mockResolvedValue({})
      prismaMock.creditPackPurchase.update.mockResolvedValue({})

      const result = await refundPurchase('venue-123', 'purchase-123', 'staff-123', 'Solicitud del cliente')

      expect(result).toEqual({ refunded: true, purchaseId: 'purchase-123' })

      // Should zero balance-1
      expect(prismaMock.creditItemBalance.update).toHaveBeenCalledWith({
        where: { id: 'balance-1' },
        data: { remainingQuantity: 0 },
      })

      // Should zero balance-2
      expect(prismaMock.creditItemBalance.update).toHaveBeenCalledWith({
        where: { id: 'balance-2' },
        data: { remainingQuantity: 0 },
      })

      // Should create REFUND transaction for balance-1
      expect(prismaMock.creditTransaction.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          venueId: 'venue-123',
          customerId: 'customer-123',
          creditPackPurchaseId: 'purchase-123',
          creditItemBalanceId: 'balance-1',
          type: 'REFUND',
          quantity: -5,
          reason: 'Solicitud del cliente',
          createdById: 'staff-123',
        }),
      })

      // Should create REFUND transaction for balance-2
      expect(prismaMock.creditTransaction.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          creditItemBalanceId: 'balance-2',
          type: 'REFUND',
          quantity: -3,
        }),
      })

      // Two balances with remaining > 0 → 2 updates and 2 transactions
      expect(prismaMock.creditItemBalance.update).toHaveBeenCalledTimes(2)
      expect(prismaMock.creditTransaction.create).toHaveBeenCalledTimes(2)
    })

    it('should mark purchase as REFUNDED', async () => {
      const mockPurchase = createMockPurchase({
        itemBalances: [createMockBalance({ remainingQuantity: 5 })],
      })
      prismaMock.creditPackPurchase.findFirst.mockResolvedValue(mockPurchase)
      prismaMock.creditItemBalance.update.mockResolvedValue({})
      prismaMock.creditTransaction.create.mockResolvedValue({})
      prismaMock.creditPackPurchase.update.mockResolvedValue({})

      await refundPurchase('venue-123', 'purchase-123', 'staff-123', 'Refund reason')

      expect(prismaMock.creditPackPurchase.update).toHaveBeenCalledWith({
        where: { id: 'purchase-123' },
        data: { status: CreditPurchaseStatus.REFUNDED },
      })
    })

    it('should dual-write to ActivityLog (owner audit screen only reads ActivityLog, not CreditTransaction)', async () => {
      const mockPurchase = createMockPurchase({
        itemBalances: [
          createMockBalance({ id: 'balance-1', remainingQuantity: 5 }),
          createMockBalance({ id: 'balance-2', remainingQuantity: 3, productId: 'product-456' }),
        ],
      })
      prismaMock.creditPackPurchase.findFirst.mockResolvedValue(mockPurchase)
      prismaMock.creditItemBalance.update.mockResolvedValue({})
      prismaMock.creditTransaction.create.mockResolvedValue({})
      prismaMock.creditPackPurchase.update.mockResolvedValue({})

      await refundPurchase('venue-123', 'purchase-123', 'staff-123', 'Solicitud del cliente')

      expect(logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'CREDIT_PACK_PURCHASE_REFUNDED',
          entity: 'CreditPackPurchase',
          entityId: 'purchase-123',
          staffId: 'staff-123',
          venueId: 'venue-123',
          data: expect.objectContaining({
            reason: 'Solicitud del cliente',
            customerId: 'customer-123',
            creditsVoided: 8,
          }),
        }),
      )
    })

    it('should NOT write ActivityLog when the refund is rejected (already refunded)', async () => {
      const mockPurchase = createMockPurchase({
        status: CreditPurchaseStatus.REFUNDED,
        itemBalances: [],
      })
      prismaMock.creditPackPurchase.findFirst.mockResolvedValue(mockPurchase)

      await expect(refundPurchase('venue-123', 'purchase-123', 'staff-123', 'reason')).rejects.toThrow(BadRequestError)

      expect(logAction).not.toHaveBeenCalled()
    })

    it('should throw NotFoundError for invalid purchase ID', async () => {
      prismaMock.creditPackPurchase.findFirst.mockResolvedValue(null)

      await expect(refundPurchase('venue-123', 'nonexistent', 'staff-123', 'reason')).rejects.toThrow(NotFoundError)
      await expect(refundPurchase('venue-123', 'nonexistent', 'staff-123', 'reason')).rejects.toThrow('Compra no encontrada')
    })

    it('should throw BadRequestError if already refunded', async () => {
      const mockPurchase = createMockPurchase({
        status: CreditPurchaseStatus.REFUNDED,
        itemBalances: [],
      })
      prismaMock.creditPackPurchase.findFirst.mockResolvedValue(mockPurchase)

      await expect(refundPurchase('venue-123', 'purchase-123', 'staff-123', 'reason')).rejects.toThrow(BadRequestError)
      await expect(refundPurchase('venue-123', 'purchase-123', 'staff-123', 'reason')).rejects.toThrow('Esta compra ya fue reembolsada')
    })

    it('should only create transactions for balances with remaining > 0', async () => {
      const mockPurchase = createMockPurchase({
        itemBalances: [
          createMockBalance({ id: 'balance-1', remainingQuantity: 5 }),
          createMockBalance({ id: 'balance-2', remainingQuantity: 0 }), // Already exhausted
          createMockBalance({ id: 'balance-3', remainingQuantity: 2 }),
        ],
      })
      prismaMock.creditPackPurchase.findFirst.mockResolvedValue(mockPurchase)
      prismaMock.creditItemBalance.update.mockResolvedValue({})
      prismaMock.creditTransaction.create.mockResolvedValue({})
      prismaMock.creditPackPurchase.update.mockResolvedValue({})

      await refundPurchase('venue-123', 'purchase-123', 'staff-123', 'Refund')

      // balance-2 has remaining 0, so no update or transaction for it
      expect(prismaMock.creditItemBalance.update).toHaveBeenCalledTimes(2)
      expect(prismaMock.creditTransaction.create).toHaveBeenCalledTimes(2)

      // Verify only balance-1 and balance-3 were processed
      const updateCalls = prismaMock.creditItemBalance.update.mock.calls.map((c: any[]) => c[0].where.id)
      expect(updateCalls).toContain('balance-1')
      expect(updateCalls).toContain('balance-3')
      expect(updateCalls).not.toContain('balance-2')
    })

    it('should use $transaction for atomicity', async () => {
      const mockPurchase = createMockPurchase({
        itemBalances: [createMockBalance({ remainingQuantity: 1 })],
      })
      prismaMock.creditPackPurchase.findFirst.mockResolvedValue(mockPurchase)
      prismaMock.creditItemBalance.update.mockResolvedValue({})
      prismaMock.creditTransaction.create.mockResolvedValue({})
      prismaMock.creditPackPurchase.update.mockResolvedValue({})

      await refundPurchase('venue-123', 'purchase-123', 'staff-123', 'reason')

      expect(prismaMock.$transaction).toHaveBeenCalled()
    })

    it('should scope purchase lookup by venueId', async () => {
      prismaMock.creditPackPurchase.findFirst.mockResolvedValue(null)

      await expect(refundPurchase('venue-123', 'purchase-123', 'staff-123', 'reason')).rejects.toThrow(NotFoundError)

      expect(prismaMock.creditPackPurchase.findFirst).toHaveBeenCalledWith({
        where: { id: 'purchase-123', venueId: 'venue-123' },
        include: { itemBalances: true, orderItem: { select: { order: { select: { orderNumber: true } } } } },
      })
    })

    it('should handle purchase with no balances (edge case)', async () => {
      const mockPurchase = createMockPurchase({
        itemBalances: [],
      })
      prismaMock.creditPackPurchase.findFirst.mockResolvedValue(mockPurchase)
      prismaMock.creditPackPurchase.update.mockResolvedValue({})

      const result = await refundPurchase('venue-123', 'purchase-123', 'staff-123', 'reason')

      expect(result).toEqual({ refunded: true, purchaseId: 'purchase-123' })
      expect(prismaMock.creditItemBalance.update).not.toHaveBeenCalled()
      expect(prismaMock.creditTransaction.create).not.toHaveBeenCalled()
      expect(prismaMock.creditPackPurchase.update).toHaveBeenCalledWith({
        where: { id: 'purchase-123' },
        data: { status: CreditPurchaseStatus.REFUNDED },
      })
    })
  })

  // ==========================================
  // REGRESSION TESTS
  // ==========================================

  describe('REGRESSION TESTS', () => {
    describe('Multi-tenant isolation: all service functions should pass venueId to queries', () => {
      it('getCreditPacks should filter by venueId', async () => {
        prismaMock.creditPack.findMany.mockResolvedValue([])

        await getCreditPacks('venue-abc')

        expect(prismaMock.creditPack.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { venueId: 'venue-abc' },
          }),
        )
      })

      it('getCreditPackById should filter by venueId', async () => {
        prismaMock.creditPack.findFirst.mockResolvedValue(null)

        await expect(getCreditPackById('venue-abc', 'pack-1')).rejects.toThrow()

        expect(prismaMock.creditPack.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { id: 'pack-1', venueId: 'venue-abc' },
          }),
        )
      })

      it('createCreditPack should scope product validation and pack creation to venueId', async () => {
        prismaMock.product.findMany.mockResolvedValue([{ id: 'p1' }])
        prismaMock.creditPack.create.mockResolvedValue(createMockPack())

        await createCreditPack('venue-abc', {
          name: 'Test',
          price: 100,
          items: [{ productId: 'p1', quantity: 1 }],
        })

        expect(prismaMock.product.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({ venueId: 'venue-abc' }),
          }),
        )

        expect(prismaMock.creditPack.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ venueId: 'venue-abc' }),
          }),
        )
      })

      it('deactivateCreditPack should filter by venueId', async () => {
        prismaMock.creditPack.findFirst.mockResolvedValue(null)

        await expect(deactivateCreditPack('venue-abc', 'pack-1')).rejects.toThrow()

        expect(prismaMock.creditPack.findFirst).toHaveBeenCalledWith({
          where: { id: 'pack-1', venueId: 'venue-abc' },
        })
      })

      it('getCustomerPurchases should filter by venueId', async () => {
        prismaMock.creditPackPurchase.findMany.mockResolvedValue([])
        prismaMock.creditPackPurchase.count.mockResolvedValue(0)

        await getCustomerPurchases('venue-abc', {})

        expect(prismaMock.creditPackPurchase.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({ venueId: 'venue-abc' }),
          }),
        )
      })

      it('getTransactionHistory should filter by venueId', async () => {
        prismaMock.creditTransaction.findMany.mockResolvedValue([])
        prismaMock.creditTransaction.count.mockResolvedValue(0)

        await getTransactionHistory('venue-abc', {})

        expect(prismaMock.creditTransaction.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({ venueId: 'venue-abc' }),
          }),
        )
      })

      it('redeemItemManually should validate venueId matches balance purchase venue', async () => {
        const mockBalance = createMockBalance({
          creditPackPurchase: {
            id: 'purchase-123',
            venueId: 'venue-OTHER',
            customerId: 'customer-123',
            status: CreditPurchaseStatus.ACTIVE,
            expiresAt: null,
          },
        })
        prismaMock.creditItemBalance.findUnique.mockResolvedValue(mockBalance)

        await expect(redeemItemManually('venue-abc', 'balance-123', 'staff-123')).rejects.toThrow(NotFoundError)
      })

      it('adjustItemBalance should validate venueId matches balance purchase venue', async () => {
        const mockBalance = createMockBalance({
          creditPackPurchase: {
            id: 'purchase-123',
            venueId: 'venue-OTHER',
            customerId: 'customer-123',
            status: CreditPurchaseStatus.ACTIVE,
          },
        })
        prismaMock.creditItemBalance.findUnique.mockResolvedValue(mockBalance)

        await expect(adjustItemBalance('venue-abc', 'balance-123', 1, 'reason', 'staff-123')).rejects.toThrow(NotFoundError)
      })

      it('refundPurchase should filter by venueId', async () => {
        prismaMock.creditPackPurchase.findFirst.mockResolvedValue(null)

        await expect(refundPurchase('venue-abc', 'purchase-1', 'staff-123', 'reason')).rejects.toThrow()

        expect(prismaMock.creditPackPurchase.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({ venueId: 'venue-abc' }),
          }),
        )
      })
    })

    describe('Money precision: verify Decimal is used for price/amountPaid', () => {
      it('createCreditPack should use Prisma.Decimal for price', async () => {
        prismaMock.product.findMany.mockResolvedValue([{ id: 'p1' }])
        prismaMock.creditPack.create.mockResolvedValue(createMockPack())

        await createCreditPack('venue-123', {
          name: 'Test',
          price: 199.99,
          items: [{ productId: 'p1', quantity: 1 }],
        })

        const createCall = prismaMock.creditPack.create.mock.calls[0][0]
        expect(createCall.data.price).toBeInstanceOf(Decimal)
        expect(createCall.data.price.toNumber()).toBe(199.99)
      })

      it('updateCreditPack should use Prisma.Decimal for updated price', async () => {
        const existing = createMockPack({ price: new Decimal(100) })
        prismaMock.creditPack.findFirst.mockResolvedValue(existing)
        prismaMock.creditPack.update.mockResolvedValue(createMockPack({ price: new Decimal(250.5) }))

        await updateCreditPack('venue-123', 'pack-123', { price: 250.5 })

        const updateCall = prismaMock.creditPack.update.mock.calls[0][0]
        expect(updateCall.data.price).toBeInstanceOf(Decimal)
        expect(updateCall.data.price.toNumber()).toBe(250.5)
      })
    })

    describe('Transaction atomicity: verify $transaction is called for balance modifications', () => {
      it('updateCreditPack should use $transaction', async () => {
        const existing = createMockPack()
        prismaMock.creditPack.findFirst.mockResolvedValue(existing)
        prismaMock.creditPack.update.mockResolvedValue(createMockPack())

        await updateCreditPack('venue-123', 'pack-123', { name: 'Updated' })

        expect(prismaMock.$transaction).toHaveBeenCalled()
      })

      it('redeemItemManually should use $transaction', async () => {
        const mockBalance = createMockBalance({
          creditPackPurchase: {
            id: 'purchase-123',
            venueId: 'venue-123',
            customerId: 'customer-123',
            status: CreditPurchaseStatus.ACTIVE,
            expiresAt: FUTURE_EXPIRES_AT,
          },
        })
        prismaMock.creditItemBalance.findUnique.mockResolvedValue(mockBalance)
        prismaMock.creditTransaction.create.mockResolvedValue(createMockTransaction())
        prismaMock.creditItemBalance.findMany.mockResolvedValue([createMockBalance()])

        await redeemItemManually('venue-123', 'balance-123', 'staff-123')

        expect(prismaMock.$transaction).toHaveBeenCalledWith(expect.any(Function))
      })

      it('adjustItemBalance should use $transaction', async () => {
        const mockBalance = createMockBalance({
          remainingQuantity: 5,
          creditPackPurchase: {
            id: 'purchase-123',
            venueId: 'venue-123',
            customerId: 'customer-123',
            status: CreditPurchaseStatus.ACTIVE,
          },
        })
        prismaMock.creditItemBalance.findUnique.mockResolvedValue(mockBalance)
        prismaMock.creditTransaction.create.mockResolvedValue(createMockTransaction())

        await adjustItemBalance('venue-123', 'balance-123', 1, 'reason', 'staff-123')

        expect(prismaMock.$transaction).toHaveBeenCalledWith(expect.any(Function))
      })

      it('refundPurchase should use $transaction', async () => {
        const mockPurchase = createMockPurchase({
          itemBalances: [createMockBalance({ remainingQuantity: 1 })],
        })
        prismaMock.creditPackPurchase.findFirst.mockResolvedValue(mockPurchase)
        prismaMock.creditItemBalance.update.mockResolvedValue({})
        prismaMock.creditTransaction.create.mockResolvedValue({})
        prismaMock.creditPackPurchase.update.mockResolvedValue({})

        await refundPurchase('venue-123', 'purchase-123', 'staff-123', 'reason')

        expect(prismaMock.$transaction).toHaveBeenCalledWith(expect.any(Function))
      })
    })
  })

  // ==========================================
  // D679 · paquete Ilimitado: la marca sólo sale del renglón (Inventario 2, W1–W5)
  // ==========================================

  describe('D679 · paquete Ilimitado: alta y edición', () => {
    const ILIMITADO = { id: 'item-ili', productId: 'prod-lagree', quantity: 99999, unlimited: true }
    const productos = (...ids: string[]) => prismaMock.product.findMany.mockResolvedValue(ids.map(id => ({ id })))
    const conPaquete = (items: Array<Record<string, unknown>>, validityDays: number | null = 30) => {
      prismaMock.creditPack.findFirst.mockResolvedValue(createMockPack({ validityDays }))
      prismaMock.creditPack.findUnique.mockResolvedValue({ validityDays, items })
      prismaMock.creditPack.update.mockResolvedValue(createMockPack())
    }
    const nadaCambio = () => {
      expect(prismaMock.creditPackItem.create).not.toHaveBeenCalled()
      expect(prismaMock.creditPackItem.update).not.toHaveBeenCalled()
      expect(prismaMock.creditPackItem.deleteMany).not.toHaveBeenCalled()
      expect(prismaMock.creditPack.update).not.toHaveBeenCalled()
    }

    describe('alta (W1)', () => {
      // `null` = sin vigencia (un `undefined` explícito tomaría el default de 30).
      const alta = (items: Array<Record<string, unknown>>, validityDays: number | null = 30) =>
        createCreditPack('venue-123', { name: 'Ilimitado', price: 2500, validityDays: validityDays ?? undefined, items: items as any })
      const itemsCreados = () => prismaMock.creditPack.create.mock.calls[0][0].data.items.create

      it('crea un Ilimitado sin cantidad: quantity 99999 y unlimited true', async () => {
        productos('prod-lagree')
        prismaMock.creditPack.create.mockResolvedValue(createMockPack())
        await alta([{ productId: 'prod-lagree', unlimited: true }])
        expect(itemsCreados()).toEqual([{ productId: 'prod-lagree', quantity: 99999, unlimited: true }])
      })

      it('aunque llegue otra cantidad, el renglón Ilimitado guarda 99999', async () => {
        productos('prod-lagree')
        prismaMock.creditPack.create.mockResolvedValue(createMockPack())
        await alta([{ productId: 'prod-lagree', quantity: 10, unlimited: true }])
        expect(itemsCreados()).toEqual([{ productId: 'prod-lagree', quantity: 99999, unlimited: true }])
      })

      it('alta sin la llave con 99999 es normal', async () => {
        productos('prod-lagree')
        prismaMock.creditPack.create.mockResolvedValue(createMockPack())
        await alta([{ productId: 'prod-lagree', quantity: 99999 }], null)
        expect(itemsCreados()).toEqual([{ productId: 'prod-lagree', quantity: 99999 }])
      })

      it('rechaza un Ilimitado sin vigencia, antes de crear nada (ni en Stripe)', async () => {
        productos('prod-lagree')
        mockStripeInstance.products.create.mockClear()
        await expect(alta([{ productId: 'prod-lagree', unlimited: true }], null)).rejects.toMatchObject({
          statusCode: 400,
          code: 'CREDIT_UNLIMITED_NEEDS_VALIDITY',
          message: 'Un paquete Ilimitado necesita días de vigencia.',
        })
        expect(prismaMock.creditPack.create).not.toHaveBeenCalled()
        expect(mockStripeInstance.products.create).not.toHaveBeenCalled()
      })

      it('renglón normal sin cantidad → 400 «La cantidad debe ser mayor a 0»', async () => {
        productos('prod-lagree')
        await expect(alta([{ productId: 'prod-lagree' }])).rejects.toMatchObject({
          statusCode: 400,
          message: 'La cantidad debe ser mayor a 0',
        })
        expect(prismaMock.creditPack.create).not.toHaveBeenCalled()
      })
    })

    describe('edición (W2–W5)', () => {
      it('toma el candado del paquete antes de leer sus renglones', async () => {
        conPaquete([ILIMITADO])
        await updateCreditPack('venue-123', 'pack-123', { name: 'Otro nombre' })
        expect(prismaMock.$queryRaw).toHaveBeenCalled()
        expect(prismaMock.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(prismaMock.creditPack.findUnique.mock.invocationCallOrder[0])
      })

      it('rechaza quitar la vigencia de un paquete con un Ilimitado', async () => {
        conPaquete([ILIMITADO])
        await expect(updateCreditPack('venue-123', 'pack-123', { validityDays: null })).rejects.toMatchObject({
          code: 'CREDIT_UNLIMITED_NEEDS_VALIDITY',
        })
        nadaCambio()
      })

      it('editor viejo reenvía el mismo producto con 99999 sin la llave: sigue Ilimitado (nada que escribir)', async () => {
        conPaquete([ILIMITADO])
        productos('prod-lagree')
        await updateCreditPack('venue-123', 'pack-123', { items: [{ productId: 'prod-lagree', quantity: 99999 }] as any })
        expect(prismaMock.creditPackItem.update).not.toHaveBeenCalled()
        expect(prismaMock.creditPackItem.create).not.toHaveBeenCalled()
      })

      it('editor viejo escribe 10 en el renglón Ilimitado: sigue Ilimitado con 99999', async () => {
        conPaquete([ILIMITADO])
        productos('prod-lagree')
        await updateCreditPack('venue-123', 'pack-123', { items: [{ productId: 'prod-lagree', quantity: 10 }] as any })
        expect(prismaMock.creditPackItem.update).not.toHaveBeenCalled()
      })

      it('renglón nuevo de 99999 sin la llave es normal', async () => {
        conPaquete([{ id: 'item-a', productId: 'prod-a', quantity: 5, unlimited: false }], null)
        productos('prod-a', 'prod-b')
        await updateCreditPack('venue-123', 'pack-123', {
          items: [
            { productId: 'prod-a', quantity: 5 },
            { productId: 'prod-b', quantity: 99999 },
          ] as any,
        })
        expect(prismaMock.creditPackItem.create).toHaveBeenCalledWith({
          data: { creditPackId: 'pack-123', productId: 'prod-b', quantity: 99999 },
        })
      })

      it('renglón nuevo con unlimited:true es Ilimitado', async () => {
        conPaquete([{ id: 'item-a', productId: 'prod-a', quantity: 5, unlimited: false }])
        productos('prod-a', 'prod-b')
        await updateCreditPack('venue-123', 'pack-123', {
          items: [
            { productId: 'prod-a', quantity: 5, unlimited: false },
            { productId: 'prod-b', unlimited: true },
          ] as any,
        })
        expect(prismaMock.creditPackItem.create).toHaveBeenCalledWith({
          data: { creditPackId: 'pack-123', productId: 'prod-b', quantity: 99999, unlimited: true },
        })
      })

      it('el panel nuevo vuelve Ilimitado un renglón que ya existía, y lo regresa a normal con su cantidad', async () => {
        conPaquete([{ id: 'item-a', productId: 'prod-a', quantity: 5, unlimited: false }])
        productos('prod-a')
        await updateCreditPack('venue-123', 'pack-123', { items: [{ productId: 'prod-a', unlimited: true }] as any })
        expect(prismaMock.creditPackItem.update).toHaveBeenCalledWith({
          where: { id: 'item-a' },
          data: { quantity: 99999, unlimited: true },
        })

        jest.clearAllMocks()
        conPaquete([{ id: 'item-a', productId: 'prod-a', quantity: 99999, unlimited: true }])
        productos('prod-a')
        await updateCreditPack('venue-123', 'pack-123', { items: [{ productId: 'prod-a', quantity: 10, unlimited: false }] as any })
        expect(prismaMock.creditPackItem.update).toHaveBeenCalledWith({ where: { id: 'item-a' }, data: { quantity: 10, unlimited: false } })
      })

      it('volverlo Ilimitado sin vigencia se rechaza; con la vigencia en la misma petición pasa', async () => {
        conPaquete([{ id: 'item-a', productId: 'prod-a', quantity: 5, unlimited: false }], null)
        productos('prod-a')
        await expect(
          updateCreditPack('venue-123', 'pack-123', { items: [{ productId: 'prod-a', unlimited: true }] as any }),
        ).rejects.toMatchObject({ code: 'CREDIT_UNLIMITED_NEEDS_VALIDITY' })
        nadaCambio()

        conPaquete([{ id: 'item-a', productId: 'prod-a', quantity: 5, unlimited: false }], null)
        productos('prod-a')
        await updateCreditPack('venue-123', 'pack-123', { validityDays: 30, items: [{ productId: 'prod-a', unlimited: true }] as any })
        expect(prismaMock.creditPackItem.update).toHaveBeenCalledWith({
          where: { id: 'item-a' },
          data: { quantity: 99999, unlimited: true },
        })
      })

      it('editor viejo cambia el producto del renglón Ilimitado → CREDIT_UNLIMITED_EDIT_IN_PANEL y nada cambia', async () => {
        conPaquete([ILIMITADO])
        productos('prod-otro')
        await expect(
          updateCreditPack('venue-123', 'pack-123', { items: [{ productId: 'prod-otro', quantity: 99999 }] as any }),
        ).rejects.toMatchObject({
          statusCode: 400,
          code: 'CREDIT_UNLIMITED_EDIT_IN_PANEL',
          message: 'Este paquete tiene un renglón Ilimitado: cambia sus productos desde el panel actualizado.',
        })
        nadaCambio()
      })

      it('en un paquete mixto, cambia el producto del renglón NORMAL → mismo rechazo', async () => {
        conPaquete([ILIMITADO, { id: 'item-shake', productId: 'prod-shake', quantity: 2, unlimited: false }])
        productos('prod-lagree', 'prod-jugo')
        await expect(
          updateCreditPack('venue-123', 'pack-123', {
            items: [
              { productId: 'prod-lagree', quantity: 99999 },
              { productId: 'prod-jugo', quantity: 2 },
            ] as any,
          }),
        ).rejects.toMatchObject({ code: 'CREDIT_UNLIMITED_EDIT_IN_PANEL' })
        nadaCambio()
      })

      it('editor viejo vuelve a guardar un paquete NORMAL de 99999 sin vigencia: sigue normal y guarda', async () => {
        conPaquete([{ id: 'item-a', productId: 'prod-a', quantity: 99999, unlimited: false }], null)
        productos('prod-a')
        await updateCreditPack('venue-123', 'pack-123', { name: 'Mucho', items: [{ productId: 'prod-a', quantity: 99999 }] as any })
        expect(prismaMock.creditPack.update).toHaveBeenCalled()
        expect(prismaMock.creditPackItem.update).not.toHaveBeenCalled()
      })
    })
  })

  // D679 (N4, N5, faltas)
  describe('D679 · Ilimitado: ajuste, reembolso y faltas', () => {
    it('adjustItemBalance en Ilimitado → NO_ADJUST, sin «dejaría el balance en 99999» y sin escribir', async () => {
      prismaMock.creditItemBalance.findUnique.mockResolvedValue(
        createMockBalance({
          unlimited: true,
          remainingQuantity: 99999,
          creditPackPurchase: { id: 'purchase-123', venueId: 'venue-123', customerId: 'customer-123', status: 'ACTIVE' },
        }),
      )
      const error = await adjustItemBalance('venue-123', 'balance-123', -100000, 'x', 'staff-123').catch(e => e)
      expect(error).toMatchObject({
        statusCode: 400,
        code: 'CREDIT_UNLIMITED_NO_ADJUST',
        message: 'Un paquete Ilimitado no tiene saldo que ajustar.',
      })
      expect(prismaMock.creditTransaction.create).not.toHaveBeenCalled()
    })

    it('reembolsar un Ilimitado sin usar: creditsVoided 0 y ilimitadosAnulados 1', async () => {
      prismaMock.creditPackPurchase.findFirst.mockResolvedValue(
        createMockPurchase({
          itemBalances: [createMockBalance({ id: 'b-ili', unlimited: true, originalQuantity: 99999, remainingQuantity: 99999 })],
        }),
      )
      prismaMock.creditItemBalance.update.mockResolvedValue({})
      prismaMock.creditTransaction.create.mockResolvedValue({})
      prismaMock.creditPackPurchase.update.mockResolvedValue({})

      await refundPurchase('venue-123', 'purchase-123', 'staff-123', 'reembolso')

      expect(logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'CREDIT_PACK_PURCHASE_REFUNDED',
          data: expect.objectContaining({ creditsVoided: 0, ilimitadosAnulados: 1 }),
        }),
      )
    })

    it('getCustomerPurchases: sólo las compras con un Ilimitado traen faltas, contadas por reserva', async () => {
      prismaMock.creditPackPurchase.findMany.mockResolvedValue([
        createMockPurchase({ id: 'p-ili', itemBalances: [createMockBalance({ unlimited: true })] }),
        createMockPurchase({ id: 'p-normal', itemBalances: [createMockBalance({ unlimited: false })] }),
      ])
      prismaMock.creditPackPurchase.count.mockResolvedValue(2)
      prismaMock.creditTransaction.groupBy
        .mockResolvedValueOnce([{ creditPackPurchaseId: 'p-ili', reservationId: 'r-1' }]) // no llegó
        .mockResolvedValueOnce([
          { creditPackPurchaseId: 'p-ili', reservationId: 'r-2' },
          { creditPackPurchaseId: 'p-ili', reservationId: 'r-3' },
        ]) // tarde

      const result = await getCustomerPurchases('venue-123', { customerId: 'customer-123' })

      expect((result.purchases[0] as any).faltas).toEqual({ noLlego: 1, cancelTarde: 2 })
      expect((result.purchases[1] as any).faltas).toBeUndefined()
      expect(prismaMock.creditTransaction.groupBy).toHaveBeenCalledWith(
        expect.objectContaining({
          by: ['creditPackPurchaseId', 'reservationId'],
          where: expect.objectContaining({ creditPackPurchaseId: { in: ['p-ili'] } }),
        }),
      )
    })

    it('getCustomerPurchases sin Ilimitados no consulta faltas (como hoy)', async () => {
      prismaMock.creditPackPurchase.findMany.mockResolvedValue([createMockPurchase({ itemBalances: [createMockBalance()] })])
      prismaMock.creditPackPurchase.count.mockResolvedValue(1)
      await getCustomerPurchases('venue-123', {})
      expect(prismaMock.creditTransaction.groupBy).not.toHaveBeenCalled()
    })
  })

  // Codex código r2 #3: la lista que lee el POS de ANDROID (y con la que se firma la foto) sale de una lectura consistente.
  it('getCreditPacks lee paquetes y renglones en una sola foto de la base (REPEATABLE READ)', async () => {
    prismaMock.creditPack.findMany.mockResolvedValue([])
    await getCreditPacks('venue-123')
    expect(prismaMock.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
    })
  })
})
