import {
  getOrCreateLoyaltyConfig,
  getLoyaltyConfig,
  updateLoyaltyConfig,
  calculatePointsForAmount,
  calculateDiscountFromPoints,
  getCustomerPointsBalance,
  canRedeemPoints,
  earnPoints,
  redeemPoints,
  adjustPoints,
  getLoyaltyTransactions,
  expireOldPoints,
} from '../../../../src/services/dashboard/loyalty.dashboard.service'
import { prismaMock } from '../../../__helpers__/setup'
import * as loyaltyMobileService from '../../../../src/services/mobile/loyalty.mobile.service'
import * as stampLedger from '../../../../src/services/wallet/stampLedger.service'
import { venueHasFeatureAccess } from '../../../../src/services/access/basePlan.service'
import * as vencimiento from '../../../../src/services/loyalty/vencimientoDePuntos'

jest.mock('../../../../src/services/access/basePlan.service', () => ({
  venueHasFeatureAccess: jest.fn().mockResolvedValue(true),
}))

// El sellado se engancha DENTRO de earnPoints; aquí sólo se prueba que se llama
// bien y, sobre todo, que no puede romper la acumulación de puntos.
jest.mock('../../../../src/services/wallet/stampLedger.service', () => ({
  grantStamp: jest.fn().mockResolvedValue({ granted: false, reason: 'STAMPS_DISABLED' }),
}))

// El canje seguro vive en el servicio del POS; aquí sólo se prueba que el del panel delega.
jest.mock('../../../../src/services/mobile/loyalty.mobile.service', () => ({
  redeemPointsToOrder: jest.fn(),
}))
import { BadRequestError, NotFoundError } from '../../../../src/errors/AppError'
import { LoyaltyTransactionType, Prisma } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'

// Helper to create mock loyalty config
const createMockLoyaltyConfig = (overrides: Record<string, any> = {}) => ({
  id: 'config-123',
  venueId: 'venue-123',
  pointsPerDollar: new Decimal(1),
  pointsPerVisit: new Decimal(0),
  redemptionRate: new Decimal(0.01), // 100 points = $1
  minPointsRedeem: 100,
  pointsExpireDays: 365,
  active: true,
  createdAt: new Date(),
  updatedAt: new Date(),
  ...overrides,
})

// Helper to create mock customer with loyalty points
const createMockCustomer = (overrides: Record<string, any> = {}) => ({
  id: 'customer-123',
  venueId: 'venue-123',
  loyaltyPoints: 500,
  ...overrides,
})

// Helper to create mock loyalty transaction
const createMockTransaction = (overrides: Record<string, any> = {}) => ({
  id: 'tx-123',
  customerId: 'customer-123',
  type: LoyaltyTransactionType.EARN,
  points: 50,
  reason: 'Earned 50 points for purchase',
  orderId: 'order-123',
  createdById: null,
  createdAt: new Date(),
  ...overrides,
})

describe('Loyalty Dashboard Service', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(venueHasFeatureAccess as jest.Mock).mockResolvedValue(true)
    // D27: `updateLoyaltyConfig` guarda dentro de una transacción (decide el reloj del vencimiento con la fila tomada).
    prismaMock.$transaction.mockImplementation(((cb: any) => (typeof cb === 'function' ? cb(prismaMock) : Promise.all(cb))) as any)
  })

  describe('getOrCreateLoyaltyConfig', () => {
    it('should return existing loyalty config with Decimal conversion', async () => {
      const mockConfig = createMockLoyaltyConfig()

      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(mockConfig as any)

      const result = await getOrCreateLoyaltyConfig('venue-123')

      expect(result.venueId).toBe('venue-123')
      expect(result.pointsPerDollar).toBe(1) // Decimal → Number
      expect(result.redemptionRate).toBe(0.01) // Decimal → Number
      expect(prismaMock.loyaltyConfig.findUnique).toHaveBeenCalledWith({
        where: { venueId: 'venue-123' },
      })
    })

    it('should create default config if none exists', async () => {
      const mockDefaultConfig = createMockLoyaltyConfig()

      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(null)
      prismaMock.loyaltyConfig.create.mockResolvedValue(mockDefaultConfig as any)

      const result = await getOrCreateLoyaltyConfig('venue-123')

      expect(prismaMock.loyaltyConfig.create).toHaveBeenCalledWith({
        data: {
          venueId: 'venue-123',
          pointsPerDollar: 1,
          pointsPerVisit: 0,
          redemptionRate: 0.01,
          minPointsRedeem: 100,
          // D27 (Codex r7 #2): la expiración nace APAGADA, como en Square. Antes nacía en 365 sin que nadie la eligiera; ahora que los
          // puntos sí vencen, prender el programa por el MCP sin decir días no debe prender también el vencimiento.
          pointsExpireDays: null,
          active: false,
        },
      })
      expect(result.pointsPerDollar).toBe(1)
      expect(result.redemptionRate).toBe(0.01)
    })
  })

  describe('getLoyaltyConfig', () => {
    it('should call getOrCreateLoyaltyConfig', async () => {
      const mockConfig = createMockLoyaltyConfig()

      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(mockConfig as any)

      const result = await getLoyaltyConfig('venue-123')

      expect(result.venueId).toBe('venue-123')
      expect(prismaMock.loyaltyConfig.findUnique).toHaveBeenCalledWith({
        where: { venueId: 'venue-123' },
      })
    })
  })

  describe('updateLoyaltyConfig', () => {
    it('should update loyalty config successfully', async () => {
      const existingConfig = createMockLoyaltyConfig()
      const updatedConfig = createMockLoyaltyConfig({ pointsPerDollar: new Decimal(2) })

      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(existingConfig as any)
      prismaMock.loyaltyConfig.update.mockResolvedValue(updatedConfig as any)

      const result = await updateLoyaltyConfig('venue-123', {
        pointsPerDollar: 2,
      })

      expect(result.pointsPerDollar).toBe(2)
      expect(prismaMock.loyaltyConfig.update).toHaveBeenCalledWith({
        where: { venueId: 'venue-123' },
        data: { pointsPerDollar: 2 },
      })
    })

    it('should throw BadRequestError if pointsPerDollar is negative', async () => {
      await expect(
        updateLoyaltyConfig('venue-123', {
          pointsPerDollar: -1,
        }),
      ).rejects.toThrow(BadRequestError)

      await expect(
        updateLoyaltyConfig('venue-123', {
          pointsPerDollar: -1,
        }),
      ).rejects.toThrow('Los puntos por peso no pueden ser negativos')
    })

    it('should throw BadRequestError if pointsPerVisit is negative', async () => {
      await expect(
        updateLoyaltyConfig('venue-123', {
          pointsPerVisit: -5,
        }),
      ).rejects.toThrow(BadRequestError)

      await expect(
        updateLoyaltyConfig('venue-123', {
          pointsPerVisit: -5,
        }),
      ).rejects.toThrow('Los puntos por visita no pueden ser negativos')
    })

    it('should throw BadRequestError if redemptionRate is negative', async () => {
      await expect(
        updateLoyaltyConfig('venue-123', {
          redemptionRate: -0.01,
        }),
      ).rejects.toThrow(BadRequestError)

      await expect(
        updateLoyaltyConfig('venue-123', {
          redemptionRate: -0.01,
        }),
      ).rejects.toThrow('El valor de canje no puede ser negativo')
    })

    it('should throw BadRequestError if minPointsRedeem is negative', async () => {
      await expect(
        updateLoyaltyConfig('venue-123', {
          minPointsRedeem: -100,
        }),
      ).rejects.toThrow(BadRequestError)

      await expect(
        updateLoyaltyConfig('venue-123', {
          minPointsRedeem: -100,
        }),
      ).rejects.toThrow('El mínimo de puntos para canjear no puede ser negativo')
    })

    it('should throw BadRequestError if pointsExpireDays is negative (not null)', async () => {
      await expect(
        updateLoyaltyConfig('venue-123', {
          pointsExpireDays: -30,
        }),
      ).rejects.toThrow(BadRequestError)

      await expect(
        updateLoyaltyConfig('venue-123', {
          pointsExpireDays: -30,
        }),
      ).rejects.toThrow('Los días para que venzan los puntos no pueden ser negativos')
    })

    it('should allow pointsExpireDays to be null (no expiration)', async () => {
      const existingConfig = createMockLoyaltyConfig()
      const updatedConfig = createMockLoyaltyConfig({ pointsExpireDays: null })

      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(existingConfig as any)
      prismaMock.loyaltyConfig.update.mockResolvedValue(updatedConfig as any)

      const result = await updateLoyaltyConfig('venue-123', {
        pointsExpireDays: null,
      })

      expect(result.pointsExpireDays).toBeNull()
    })

    it('should create config if it does not exist before updating', async () => {
      const mockDefaultConfig = createMockLoyaltyConfig()
      const updatedConfig = createMockLoyaltyConfig({ active: false })

      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(null)
      prismaMock.loyaltyConfig.create.mockResolvedValue(mockDefaultConfig as any)
      prismaMock.loyaltyConfig.update.mockResolvedValue(updatedConfig as any)

      await updateLoyaltyConfig('venue-123', {
        active: false,
      })

      expect(prismaMock.loyaltyConfig.create).toHaveBeenCalled()
      expect(prismaMock.loyaltyConfig.update).toHaveBeenCalled()
    })
  })

  describe('calculatePointsForAmount', () => {
    it('should calculate points correctly (floor rounding)', async () => {
      const mockConfig = createMockLoyaltyConfig({ pointsPerDollar: new Decimal(1.5) })

      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(mockConfig as any)

      const points = await calculatePointsForAmount('venue-123', 100)

      expect(points).toBe(150) // 100 * 1.5 = 150
    })

    it('should floor fractional points', async () => {
      const mockConfig = createMockLoyaltyConfig({ pointsPerDollar: new Decimal(1) })

      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(mockConfig as any)

      const points = await calculatePointsForAmount('venue-123', 50.75)

      expect(points).toBe(50) // floor(50.75 * 1) = 50
    })

    // D7 (5-nov): el bono por visita se configuraba y nunca se entregaba.
    it('D7: suma el bono por visita una vez a lo que da el gasto', async () => {
      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(createMockLoyaltyConfig({ pointsPerVisit: 10 }) as any)
      expect(await calculatePointsForAmount('venue-123', 50.75)).toBe(60)
    })

    it('D7: sin gasto por peso, la venta da sólo el bono', async () => {
      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(
        createMockLoyaltyConfig({ pointsPerDollar: new Decimal(0), pointsPerVisit: 10 }) as any,
      )
      expect(await calculatePointsForAmount('venue-123', 80)).toBe(10)
    })

    it('D7: una venta en $0 no da bono', async () => {
      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(createMockLoyaltyConfig({ pointsPerVisit: 10 }) as any)
      expect(await calculatePointsForAmount('venue-123', 0)).toBe(0)
    })

    it('D7: con el programa apagado no da bono', async () => {
      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(createMockLoyaltyConfig({ active: false, pointsPerVisit: 10 }) as any)
      expect(await calculatePointsForAmount('venue-123', 100)).toBe(0)
    })

    it('should return 0 if loyalty config is inactive', async () => {
      const mockConfig = createMockLoyaltyConfig({ active: false })

      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(mockConfig as any)

      const points = await calculatePointsForAmount('venue-123', 100)

      expect(points).toBe(0)
    })

    it('should return 0 for zero amount', async () => {
      const mockConfig = createMockLoyaltyConfig()

      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(mockConfig as any)

      const points = await calculatePointsForAmount('venue-123', 0)

      expect(points).toBe(0)
    })
  })

  describe('calculateDiscountFromPoints', () => {
    it('should calculate discount correctly', async () => {
      const mockConfig = createMockLoyaltyConfig({ redemptionRate: new Decimal(0.01) })

      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(mockConfig as any)

      const discount = await calculateDiscountFromPoints('venue-123', 500, 100)

      expect(discount).toBe(5) // 500 * 0.01 = 5
    })

    it('should cap discount at order total', async () => {
      const mockConfig = createMockLoyaltyConfig({ redemptionRate: new Decimal(0.01) })

      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(mockConfig as any)

      const discount = await calculateDiscountFromPoints('venue-123', 2000, 15)

      expect(discount).toBe(15) // 2000 * 0.01 = 20, but capped at orderTotal (15)
    })

    it('should return 0 if points < minPointsRedeem', async () => {
      const mockConfig = createMockLoyaltyConfig({ minPointsRedeem: 100 })

      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(mockConfig as any)

      const discount = await calculateDiscountFromPoints('venue-123', 50, 100)

      expect(discount).toBe(0)
    })

    it('should return 0 if loyalty config is inactive', async () => {
      const mockConfig = createMockLoyaltyConfig({ active: false })

      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(mockConfig as any)

      const discount = await calculateDiscountFromPoints('venue-123', 500, 100)

      expect(discount).toBe(0)
    })

    it('should round discount to 2 decimal places', async () => {
      const mockConfig = createMockLoyaltyConfig({ redemptionRate: new Decimal(0.01234) })

      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(mockConfig as any)

      const discount = await calculateDiscountFromPoints('venue-123', 100, 50)

      expect(discount).toBe(1.23) // 100 * 0.01234 = 1.234 → 1.23
    })
  })

  describe('getCustomerPointsBalance', () => {
    it('should return customer loyalty points', async () => {
      const mockCustomer = createMockCustomer({ loyaltyPoints: 750 })

      prismaMock.customer.findFirst.mockResolvedValue(mockCustomer as any)

      const balance = await getCustomerPointsBalance('venue-123', 'customer-123')

      expect(balance).toBe(750)
      expect(prismaMock.customer.findFirst).toHaveBeenCalledWith({
        where: { id: 'customer-123', venueId: 'venue-123' },
        select: { loyaltyPoints: true },
      })
    })

    it('should throw NotFoundError if customer not found', async () => {
      prismaMock.customer.findFirst.mockResolvedValue(null)

      await expect(getCustomerPointsBalance('venue-123', 'nonexistent')).rejects.toThrow(NotFoundError)
      await expect(getCustomerPointsBalance('venue-123', 'nonexistent')).rejects.toThrow('Cliente no encontrado')
    })

    it('should enforce multi-tenant isolation (venueId filter)', async () => {
      prismaMock.customer.findFirst.mockResolvedValue(null)

      await expect(getCustomerPointsBalance('venue-123', 'customer-456')).rejects.toThrow(NotFoundError)

      expect(prismaMock.customer.findFirst).toHaveBeenCalledWith({
        where: { id: 'customer-456', venueId: 'venue-123' },
        select: { loyaltyPoints: true },
      })
    })
  })

  describe('canRedeemPoints', () => {
    it('should return true if customer can redeem points', async () => {
      const mockConfig = createMockLoyaltyConfig({ minPointsRedeem: 100 })
      const mockCustomer = createMockCustomer({ loyaltyPoints: 500 })

      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(mockConfig as any)
      prismaMock.customer.findFirst.mockResolvedValue(mockCustomer as any)

      const canRedeem = await canRedeemPoints('venue-123', 'customer-123', 200)

      expect(canRedeem).toBe(true)
    })

    it('should return false if loyalty config is inactive', async () => {
      const mockConfig = createMockLoyaltyConfig({ active: false })
      const mockCustomer = createMockCustomer({ loyaltyPoints: 500 })

      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(mockConfig as any)
      prismaMock.customer.findFirst.mockResolvedValue(mockCustomer as any)

      const canRedeem = await canRedeemPoints('venue-123', 'customer-123', 200)

      expect(canRedeem).toBe(false)
    })

    it('should return false if points < minPointsRedeem', async () => {
      const mockConfig = createMockLoyaltyConfig({ minPointsRedeem: 100 })
      const mockCustomer = createMockCustomer({ loyaltyPoints: 500 })

      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(mockConfig as any)
      prismaMock.customer.findFirst.mockResolvedValue(mockCustomer as any)

      const canRedeem = await canRedeemPoints('venue-123', 'customer-123', 50)

      expect(canRedeem).toBe(false)
    })

    it('should return false if customer has insufficient balance', async () => {
      const mockConfig = createMockLoyaltyConfig({ minPointsRedeem: 100 })
      const mockCustomer = createMockCustomer({ loyaltyPoints: 150 })

      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(mockConfig as any)
      prismaMock.customer.findFirst.mockResolvedValue(mockCustomer as any)

      const canRedeem = await canRedeemPoints('venue-123', 'customer-123', 200)

      expect(canRedeem).toBe(false) // Trying to redeem 200, but only has 150
    })
  })

  describe('earnPoints', () => {
    // Tercera ola (H4, recheck 2 de Codex): los puntos se escriben en una transacción interactiva con el candado por VENTA.
    beforeEach(() => {
      // Sin colas «Once» sobrantes (los rechazos P2028 de una prueba no pueden caer en la siguiente).
      prismaMock.$transaction.mockReset()
      prismaMock.$transaction.mockImplementation((async (cb: any) => (typeof cb === 'function' ? cb(prismaMock) : cb)) as never)
      prismaMock.loyaltyTransaction.findFirst.mockResolvedValue(null)
      prismaMock.stampEvent.findFirst.mockResolvedValue(null)
      prismaMock.$executeRaw.mockResolvedValue(0 as never)
      ;(stampLedger.grantStamp as jest.Mock).mockResolvedValue({ granted: false, reason: 'STAMPS_DISABLED' })
    })

    it('does not create config or rewards when the venue has no paid loyalty access', async () => {
      ;(venueHasFeatureAccess as jest.Mock).mockResolvedValue(false)

      const result = await earnPoints('venue-123', 'customer-123', 100, 'order-123')

      expect(result).toEqual({ pointsEarned: 0, newBalance: 0 })
      expect(prismaMock.loyaltyConfig.findUnique).not.toHaveBeenCalled()
      expect(prismaMock.loyaltyConfig.create).not.toHaveBeenCalled()
      expect(stampLedger.grantStamp).not.toHaveBeenCalled()
    })

    it('should earn points and update balance atomically', async () => {
      const mockConfig = createMockLoyaltyConfig({ pointsPerDollar: new Decimal(1) })
      const mockTransaction = createMockTransaction({ points: 100 })
      const mockCustomer = { loyaltyPoints: 600 }

      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(mockConfig as any)
      prismaMock.loyaltyTransaction.create.mockResolvedValue(mockTransaction as any)
      prismaMock.customer.update.mockResolvedValue(mockCustomer as any)

      const result = await earnPoints('venue-123', 'customer-123', 100, 'order-123', 'staff-123')

      expect(result.pointsEarned).toBe(100)
      expect(result.newBalance).toBe(600)
      expect(prismaMock.$transaction).toHaveBeenCalled()
    })

    it('should return 0 if loyalty config is inactive', async () => {
      const mockConfig = createMockLoyaltyConfig({ active: false })

      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(mockConfig as any)

      const result = await earnPoints('venue-123', 'customer-123', 100, 'order-123')

      expect(result.pointsEarned).toBe(0)
      expect(result.newBalance).toBe(0)
      expect(prismaMock.$transaction).not.toHaveBeenCalled()
    })

    it('should return 0 if calculated points are 0', async () => {
      const mockConfig = createMockLoyaltyConfig({ pointsPerDollar: new Decimal(1) })

      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(mockConfig as any)

      const result = await earnPoints('venue-123', 'customer-123', 0, 'order-123')

      expect(result.pointsEarned).toBe(0)
      expect(result.newBalance).toBe(0)
      expect(prismaMock.$transaction).not.toHaveBeenCalled()
    })

    it('should create transaction with correct data', async () => {
      const mockConfig = createMockLoyaltyConfig()
      const mockTransaction = createMockTransaction({ points: 50 })
      const mockCustomer = { loyaltyPoints: 550 }

      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(mockConfig as any)
      prismaMock.loyaltyTransaction.create.mockResolvedValue(mockTransaction as any)
      prismaMock.customer.update.mockResolvedValue(mockCustomer as any)

      const result = await earnPoints('venue-123', 'customer-123', 50, 'order-123', 'staff-123')

      // Verify transaction was created and balance updated
      expect(result.pointsEarned).toBe(50)
      expect(result.newBalance).toBe(550)
      expect(prismaMock.$transaction).toHaveBeenCalled()
      expect(prismaMock.loyaltyTransaction.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          customerId: 'customer-123',
          orderId: 'order-123',
          points: 50,
          type: 'EARN',
          reason: 'Ganó 50 puntos por compra de $50.00',
          createdById: 'staff-123',
        }),
      })
      expect(prismaMock.customer.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'customer-123' }, data: { loyaltyPoints: { increment: 50 } } }),
      )
    })

    it('D7: guarda el bono en el EARN y lo suma una sola vez', async () => {
      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(createMockLoyaltyConfig({ pointsPerVisit: 10 }) as any)
      prismaMock.loyaltyTransaction.create.mockResolvedValue(createMockTransaction() as any)
      prismaMock.customer.update.mockResolvedValue({ loyaltyPoints: 60 } as any)

      const r = await earnPoints('venue-123', 'customer-123', 50, 'order-123')

      expect(r.pointsEarned).toBe(60)
      expect(prismaMock.loyaltyTransaction.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          points: 60,
          visitBonusPoints: 10,
          baseAmount: new Prisma.Decimal('50.00'),
          reason: expect.stringContaining('bono por visita'),
        }),
      })
    })

    it('D6: una venta ya devuelta no da puntos: lo decide bajo el candado de la venta', async () => {
      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(createMockLoyaltyConfig() as any)
      prismaMock.payment.count.mockResolvedValueOnce(1 as never)
      prismaMock.customer.findUnique.mockResolvedValue({ loyaltyPoints: 7 } as any)

      const r = await earnPoints('venue-123', 'customer-123', 50, 'order-123')

      expect(r).toEqual({ pointsEarned: 0, newBalance: 7 })
      expect(prismaMock.loyaltyTransaction.create).not.toHaveBeenCalled()
      expect(prismaMock.customer.update).not.toHaveBeenCalled()
    })

    // ── H4, tercera ola (recheck 2 de Codex, 15-oct-2026): UN cliente por venta, también con dos intentos a la vez ─────────
    describe('🔴 H4: los puntos de una venta son de UN solo cliente', () => {
      beforeEach(() => {
        prismaMock.loyaltyConfig.findUnique.mockResolvedValue(createMockLoyaltyConfig() as any)
        prismaMock.loyaltyTransaction.create.mockResolvedValue(createMockTransaction() as any)
        prismaMock.customer.update.mockResolvedValue({ loyaltyPoints: 550 } as any)
        prismaMock.customer.findUnique.mockResolvedValue({ loyaltyPoints: 7 } as any)
      })

      it('🔴 candado de la CLIENTA y luego el de la VENTA, primeras sentencias de la transacción de los puntos (orden global, promo §4.3 regla 14); dentro se mira si OTRO cliente ya cobró algo', async () => {
        const orden: string[] = []
        let dentro = false
        prismaMock.$transaction.mockImplementation((async (cb: any) => {
          orden.push('BEGIN')
          dentro = true
          try {
            return await cb(prismaMock)
          } finally {
            dentro = false
          }
        }) as never)
        prismaMock.$executeRaw.mockImplementation((async () => {
          orden.push('candado')
          return 0
        }) as never)
        prismaMock.loyaltyTransaction.findFirst.mockImplementation((async (a: any) => {
          if (dentro) orden.push(a.where.customerId?.not ? 'puntos de otro' : 'puntos propios')
          return null
        }) as never)
        prismaMock.stampEvent.findFirst.mockImplementation((async () => {
          if (dentro) orden.push('sello de otro')
          return null
        }) as never)
        prismaMock.loyaltyTransaction.create.mockImplementation((async () => {
          orden.push('EARN')
          return createMockTransaction()
        }) as never)

        const r = await earnPoints('venue-123', 'customer-123', 50, 'order-123')

        expect(r).toEqual({ pointsEarned: 50, newBalance: 550, otorgado: { sello: false, puntos: true } })
        expect(orden).toEqual(['BEGIN', 'candado', 'candado', 'puntos de otro', 'sello de otro', 'puntos propios', 'EARN'])
        // Mismo orden que `grantStamp`: clienta → venta. Nadie toma el inverso.
        const candados = prismaMock.$executeRaw.mock.calls.slice(0, 2) as unknown as [TemplateStringsArray, ...unknown[]][]
        for (const [plantilla] of candados) expect(plantilla.join('?')).toContain('pg_advisory_xact_lock(hashtext(?), hashtext(?))')
        expect(candados.map(([, ...valores]) => valores)).toEqual([
          ['venue-123', 'customer-123'],
          ['venue-123', 'order-123'],
        ])
      })

      it('🔴 OTRO cliente ya tiene los PUNTOS de esta venta (ganó el otro intento): no acredita y lo dice (otroCliente)', async () => {
        prismaMock.loyaltyTransaction.findFirst.mockImplementation((async (a: any) =>
          a.where.customerId?.not ? { customerId: 'ana' } : null) as never)
        const r = await earnPoints('venue-123', 'customer-123', 50, 'order-123')
        expect(r).toEqual({ pointsEarned: 0, newBalance: 7, otroCliente: true })
        expect(prismaMock.loyaltyTransaction.create).not.toHaveBeenCalled()
        expect(prismaMock.customer.update).not.toHaveBeenCalled()
      })

      it('🔴 OTRO cliente ya tiene el SELLO de esta venta: tampoco acredita puntos', async () => {
        prismaMock.stampEvent.findFirst.mockResolvedValue({ id: 'se-ana' } as any)
        const r = await earnPoints('venue-123', 'customer-123', 50, 'order-123')
        expect(r).toMatchObject({ pointsEarned: 0, otroCliente: true })
        expect(prismaMock.loyaltyTransaction.create).not.toHaveBeenCalled()
        expect(prismaMock.stampEvent.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { venueId: 'venue-123', orderId: 'order-123', type: 'EARN', stampCard: { customerId: { not: 'customer-123' } } },
          }),
        )
      })

      it('🔴 el sellado ya dijo OTHER_CUSTOMER: ni siquiera abre la transacción de puntos', async () => {
        ;(stampLedger.grantStamp as jest.Mock).mockResolvedValue({ granted: false, reason: 'OTHER_CUSTOMER' })
        const r = await earnPoints('venue-123', 'customer-123', 50, 'order-123')
        expect(r).toMatchObject({ pointsEarned: 0, otroCliente: true })
        expect(prismaMock.$transaction).not.toHaveBeenCalled()
      })

      it('🔴 negocio de SÓLO sellos (0 puntos): «ya sellada» con el sello de OTRO cliente ⇒ otroCliente (no se le cuenta la visita)', async () => {
        prismaMock.loyaltyConfig.findUnique.mockResolvedValue(createMockLoyaltyConfig({ pointsPerDollar: new Decimal(0) }) as any)
        ;(stampLedger.grantStamp as jest.Mock).mockResolvedValue({ granted: false, reason: 'ALREADY_STAMPED' })
        prismaMock.stampEvent.findFirst.mockResolvedValue({ stampCard: { customerId: 'ana' } } as any)
        const r = await earnPoints('venue-123', 'customer-123', 50, 'order-123')
        expect(r).toMatchObject({ pointsEarned: 0, otroCliente: true })
      })

      it('regresión: «ya sellada» con SU propio sello (reintento del cobro) ⇒ puntos como siempre', async () => {
        ;(stampLedger.grantStamp as jest.Mock).mockResolvedValue({ granted: false, reason: 'ALREADY_STAMPED', stampCardId: 'sc1' })
        prismaMock.stampEvent.findFirst.mockImplementation((async (a: any) =>
          a.where.stampCard?.customerId?.not ? null : { stampCard: { customerId: 'customer-123' } }) as never)
        const r = await earnPoints('venue-123', 'customer-123', 50, 'order-123')
        expect(r).toEqual({ pointsEarned: 50, newBalance: 550, otorgado: { sello: false, puntos: true } })
      })

      it('regresión: el MISMO cliente ya tenía sus puntos (reintento): idempotente, sin candado ni escritura', async () => {
        prismaMock.loyaltyTransaction.findFirst.mockResolvedValue(createMockTransaction({ points: 50 }) as any)
        const r = await earnPoints('venue-123', 'customer-123', 50, 'order-123')
        expect(r).toEqual({ pointsEarned: 50, newBalance: 7 })
        expect(prismaMock.$transaction).not.toHaveBeenCalled()
      })

      // ── Cuarta ola (recheck 3 de Codex + re-revisión, 15-oct-2026): presupuesto explícito y reintento sólo por P2028 ─────
      const p2028 = () =>
        new Prisma.PrismaClientKnownRequestError('Transaction already closed: the timeout for this transaction was exceeded', {
          code: 'P2028',
          clientVersion: 'test',
        })

      it('🔴 la transacción de los puntos lleva un presupuesto EXPLÍCITO (maxWait 10 s como pool_timeout, timeout 15 s)', async () => {
        await earnPoints('venue-123', 'customer-123', 50, 'order-123')
        expect(prismaMock.$transaction).toHaveBeenCalledWith(expect.any(Function), { maxWait: 10_000, timeout: 15_000 })
      })

      it('🔴 un P2028 (se venció la transacción esperando un candado o una fila) se REINTENTA y acredita UNA sola vez', async () => {
        prismaMock.$transaction.mockRejectedValueOnce(p2028())
        const r = await earnPoints('venue-123', 'customer-123', 50, 'order-123')
        expect(r).toEqual({ pointsEarned: 50, newBalance: 550, otorgado: { sello: false, puntos: true } })
        expect(prismaMock.$transaction).toHaveBeenCalledTimes(2)
        expect(prismaMock.loyaltyTransaction.create).toHaveBeenCalledTimes(1)
      })

      it('🔴 el reintento es idempotente: si el intento vencido SÍ alcanzó a escribir, el siguiente lo lee dentro del candado y no acredita otra vez', async () => {
        let intentos = 0
        prismaMock.$transaction.mockImplementation((async (cb: any) => {
          intentos += 1
          const r = await cb(prismaMock)
          if (intentos === 1) throw p2028() // escribió, pero Prisma reporta el vencimiento
          return r
        }) as never)
        let escrito = false
        prismaMock.loyaltyTransaction.create.mockImplementation((async () => {
          escrito = true
          return createMockTransaction()
        }) as never)
        prismaMock.loyaltyTransaction.findFirst.mockImplementation((async (a: any) =>
          a.where.customerId?.not ? null : escrito ? createMockTransaction({ points: 50 }) : null) as never)
        const r = await earnPoints('venue-123', 'customer-123', 50, 'order-123')
        expect(r).toEqual({ pointsEarned: 50, newBalance: 7 })
        expect(prismaMock.loyaltyTransaction.create).toHaveBeenCalledTimes(1)
      })

      it('acotado: tres P2028 seguidos ⇒ sube el error (quien llama lo registra), sin más intentos', async () => {
        prismaMock.$transaction.mockRejectedValueOnce(p2028()).mockRejectedValueOnce(p2028()).mockRejectedValueOnce(p2028())
        await expect(earnPoints('venue-123', 'customer-123', 50, 'order-123')).rejects.toMatchObject({ code: 'P2028' })
        expect(prismaMock.$transaction).toHaveBeenCalledTimes(3)
      })

      it('otro error NO se reintenta (sólo el vencimiento de la transacción)', async () => {
        prismaMock.$transaction.mockRejectedValueOnce(new Error('connection reset'))
        await expect(earnPoints('venue-123', 'customer-123', 50, 'order-123')).rejects.toThrow('connection reset')
        expect(prismaMock.$transaction).toHaveBeenCalledTimes(1)
      })

      it('un reintento del MISMO cliente que ganó dentro del candado (la otra llamada escribió mientras ésta esperaba): idempotente', async () => {
        let llamadas = 0
        prismaMock.loyaltyTransaction.findFirst.mockImplementation((async (a: any) => {
          if (a.where.customerId?.not) return null
          llamadas += 1
          return llamadas === 1 ? null : createMockTransaction({ points: 50 }) // afuera no había; adentro, ya
        }) as never)
        const r = await earnPoints('venue-123', 'customer-123', 50, 'order-123')
        expect(r).toEqual({ pointsEarned: 50, newBalance: 7 })
        expect(prismaMock.loyaltyTransaction.create).not.toHaveBeenCalled()
      })
    })

    // hz:be99f328:D42 (founder, «A», 25-nov): los sellos tienen su propio interruptor (`stampsEnabled`); el de PUNTOS (`active`) ya
    // no los apaga. Antes `earnPoints` salía con `!active` ANTES de pedir el sello, y un negocio que sólo prendió la tarjeta de sellos
    // (la config nace con `active: false`) nunca sellaba, mientras el aviso del escaneo le prometía «esta compra le suma otro».
    describe('D42: los sellos no dependen del interruptor de puntos', () => {
      const soloSellos = () => createMockLoyaltyConfig({ active: false, stampsEnabled: true })
      // Sin colas «Once» de la tarjeta de regalo sobrantes de otra prueba.
      beforeEach(() => prismaMock.orderItem.findFirst.mockReset())

      it('puntos apagados + sellos prendidos ⇒ pide el sello y NO escribe puntos', async () => {
        prismaMock.loyaltyConfig.findUnique.mockResolvedValue(soloSellos() as any)
        ;(stampLedger.grantStamp as jest.Mock).mockResolvedValue({ granted: true, stampsEarned: 1, stampsRequired: 6 })

        const r = await earnPoints('venue-123', 'customer-123', 100, 'order-123', 'staff-123')

        expect(stampLedger.grantStamp).toHaveBeenCalledWith(
          'venue-123',
          'customer-123',
          'order-123',
          expect.objectContaining({ staffVenueId: 'staff-123', amount: 100 }),
        )
        expect(r).toEqual({ pointsEarned: 0, newBalance: 0, otorgado: { sello: true, puntos: false } })
        expect(prismaMock.loyaltyTransaction.create).not.toHaveBeenCalled()
        expect(prismaMock.customer.update).not.toHaveBeenCalled()
        expect(prismaMock.$transaction).not.toHaveBeenCalled()
        // Leer la config nunca la crea ni la prende.
        expect(prismaMock.loyaltyConfig.create).not.toHaveBeenCalled()
      })

      it('🔴 Codex r1 #2: si otro administrador prende los puntos a media venta, esta venta NO escribe puntos (una sola lectura)', async () => {
        // La primera lectura (la que decide) ve los puntos apagados; cualquier relectura posterior los vería prendidos.
        prismaMock.loyaltyConfig.findUnique
          .mockResolvedValueOnce(soloSellos() as any)
          .mockResolvedValue(createMockLoyaltyConfig({ active: true, stampsEnabled: true }) as any)
        ;(stampLedger.grantStamp as jest.Mock).mockResolvedValue({ granted: true })

        const r = await earnPoints('venue-123', 'customer-123', 100, 'order-123')

        expect(r).toEqual({ pointsEarned: 0, newBalance: 0, otorgado: { sello: true, puntos: false } })
        expect(prismaMock.loyaltyTransaction.create).not.toHaveBeenCalled()
        expect(prismaMock.customer.update).not.toHaveBeenCalled()
      })

      it('puntos Y sellos apagados ⇒ ni sello ni puntos (como siempre)', async () => {
        prismaMock.loyaltyConfig.findUnique.mockResolvedValue(createMockLoyaltyConfig({ active: false, stampsEnabled: false }) as any)

        await expect(earnPoints('venue-123', 'customer-123', 100, 'order-123')).resolves.toEqual({ pointsEarned: 0, newBalance: 0 })
        expect(stampLedger.grantStamp).not.toHaveBeenCalled()
        expect(prismaMock.$transaction).not.toHaveBeenCalled()
      })

      it('sin el plan de lealtad ⇒ ni sello ni puntos, aunque los sellos estén prendidos', async () => {
        ;(venueHasFeatureAccess as jest.Mock).mockResolvedValue(false)
        prismaMock.loyaltyConfig.findUnique.mockResolvedValue(soloSellos() as any)

        await expect(earnPoints('venue-123', 'customer-123', 100, 'order-123')).resolves.toEqual({ pointsEarned: 0, newBalance: 0 })
        expect(stampLedger.grantStamp).not.toHaveBeenCalled()
      })

      it('🔴 comprar una tarjeta de regalo sigue sin sellar con los puntos apagados', async () => {
        prismaMock.loyaltyConfig.findUnique.mockResolvedValue(soloSellos() as any)
        prismaMock.orderItem.findFirst.mockResolvedValueOnce({ id: 'oi-gc' } as any).mockResolvedValueOnce(null)

        await expect(earnPoints('venue-123', 'customer-123', 500, 'order-gc')).resolves.toEqual({ pointsEarned: 0, newBalance: 0 })
        expect(stampLedger.grantStamp).not.toHaveBeenCalled()
      })

      it('la venta nueva de un cambio (`skipStamp`) sigue sin sello con los puntos apagados', async () => {
        prismaMock.loyaltyConfig.findUnique.mockResolvedValue(soloSellos() as any)

        await expect(earnPoints('venue-123', 'customer-123', 100, 'order-123', undefined, { skipStamp: true })).resolves.toEqual({
          pointsEarned: 0,
          newBalance: 0,
        })
        expect(stampLedger.grantStamp).not.toHaveBeenCalled()
        expect(prismaMock.loyaltyTransaction.create).not.toHaveBeenCalled()
      })

      it('regresión: con los puntos prendidos se sigue pidiendo el sello y escribiendo los puntos', async () => {
        prismaMock.loyaltyConfig.findUnique.mockResolvedValue(createMockLoyaltyConfig({ active: true, stampsEnabled: true }) as any)
        ;(stampLedger.grantStamp as jest.Mock).mockResolvedValue({ granted: true })
        prismaMock.loyaltyTransaction.create.mockResolvedValue(createMockTransaction({ points: 100 }) as any)
        prismaMock.customer.update.mockResolvedValue({ loyaltyPoints: 600 } as any)

        const r = await earnPoints('venue-123', 'customer-123', 100, 'order-123')

        expect(stampLedger.grantStamp).toHaveBeenCalled()
        expect(r).toMatchObject({ pointsEarned: 100, otorgado: { sello: true, puntos: true } })
      })
    })
  })

  // 🔴 DINERO. `redeemPoints` quemaba los puntos y sólo DEVOLVÍA el monto del
  // descuento: nadie creaba el OrderDiscount, así que el cliente perdía su saldo
  // y la cuenta no bajaba un peso. El endpoint
  // `POST /api/v1/dashboard/venues/:venueId/customers/:customerId/loyalty/redeem`
  // está vivo en producción con permiso `loyalty:redeem`; hoy ninguna pantalla lo
  // dispara, pero el método ya existe en el dashboard (`loyalty.service.ts`)
  // esperando a que alguien lo conecte.
  //
  // Ahora delega en `redeemPointsToOrder`, que quema los puntos y crea el
  // OrderDiscount en la MISMA transacción, topa contra la base (subtotal −
  // descuentos, no total) y usa decremento condicional contra el doble canje
  // concurrente. Las validaciones (programa activo, saldo, mínimo, orden ya
  // pagada) viven allá y NO se duplican aquí — un segundo juego de reglas es
  // exactamente cómo nacieron los dos caminos divergentes.
  describe('redeemPoints', () => {
    const mockedRedeemToOrder = loyaltyMobileService.redeemPointsToOrder as jest.Mock

    beforeEach(() => {
      mockedRedeemToOrder.mockReset()
    })

    it('delega en el camino transaccional que SÍ crea el OrderDiscount', async () => {
      mockedRedeemToOrder.mockResolvedValue({
        pointsRedeemed: 200,
        discountAmount: 2,
        newBalance: 300,
        order: { total: 98 },
      })

      await redeemPoints('venue-123', 'customer-123', 200, 'order-123', 'staff-123')

      // Ojo con el orden: allá es (venueId, orderId, customerId, points, staffId),
      // aquí es (venueId, customerId, points, orderId, staffId). Invertirlos canjea
      // los puntos de la orden equivocada.
      expect(mockedRedeemToOrder).toHaveBeenCalledWith('venue-123', 'order-123', 'customer-123', 200, 'staff-123')
    })

    it('conserva los tres campos del contrato de la API', async () => {
      mockedRedeemToOrder.mockResolvedValue({
        pointsRedeemed: 200,
        discountAmount: 2,
        newBalance: 300,
        order: { total: 98 },
      })

      const result = await redeemPoints('venue-123', 'customer-123', 200, 'order-123', 'staff-123')

      // Clientes viejos siguen leyendo estos tres. `order` se agrega, no reemplaza.
      expect(result.pointsRedeemed).toBe(200)
      expect(result.discountAmount).toBe(2)
      expect(result.newBalance).toBe(300)
    })

    it('propaga el error del camino transaccional sin quemar puntos por su cuenta', async () => {
      mockedRedeemToOrder.mockRejectedValue(new BadRequestError('Puntos insuficientes: el cliente tiene 150'))

      // El mensaje EXACTO del delegado. El camino viejo tenía el suyo propio en
      // inglés ('Insufficient points. Customer has ...'), así que esta aserción es
      // lo que distingue delegar de volver a validar aquí: con el código anterior
      // el test pasaba igual, y por eso no probaba nada.
      await expect(redeemPoints('venue-123', 'customer-123', 200, 'order-123')).rejects.toThrow(
        'Puntos insuficientes: el cliente tiene 150',
      )

      // Y este servicio ya no abre ninguna transacción propia contra Postgres.
      expect(prismaMock.$transaction).not.toHaveBeenCalled()
    })
  })

  describe('adjustPoints', () => {
    beforeEach(() => {
      prismaMock.$transaction.mockImplementation((callback: any) => callback(prismaMock))
      prismaMock.customer.updateMany.mockResolvedValue({ count: 1 } as any)
      prismaMock.loyaltyTransaction.create.mockResolvedValue(createMockTransaction({ type: LoyaltyTransactionType.ADJUST }) as any)
    })

    it('should adjust points (positive) and update balance atomically', async () => {
      prismaMock.customer.findFirst.mockResolvedValue(createMockCustomer({ loyaltyPoints: 500 }) as any)
      prismaMock.customer.findUniqueOrThrow.mockResolvedValue({ loyaltyPoints: 600 } as any)

      const result = await adjustPoints('venue-123', 'customer-123', 100, 'Bonus points', 'staff-123')

      expect(result.newBalance).toBe(600)
      expect(prismaMock.customer.updateMany).toHaveBeenCalledWith({
        where: { id: 'customer-123', venueId: 'venue-123', loyaltyPoints: { gte: -100 } },
        data: { loyaltyPoints: { increment: 100 } },
      })
    })

    it('should adjust points (negative penalty) successfully', async () => {
      prismaMock.customer.findFirst.mockResolvedValue(createMockCustomer({ loyaltyPoints: 500 }) as any)
      prismaMock.customer.findUniqueOrThrow.mockResolvedValue({ loyaltyPoints: 450 } as any)

      const result = await adjustPoints('venue-123', 'customer-123', -50, 'Penalty', 'staff-123')

      expect(result.newBalance).toBe(450)
      expect(prismaMock.customer.updateMany).toHaveBeenCalledWith({
        where: { id: 'customer-123', venueId: 'venue-123', loyaltyPoints: { gte: 50 } },
        data: { loyaltyPoints: { increment: -50 } },
      })
    })

    it('🔴 D1: si otro ajuste ya restó (la resta condicional no mueve nada), rechaza y no registra el movimiento', async () => {
      // Los dos gerentes leyeron 10 y quitan 6; el otro ya restó, así que aquí quedan 4 y quitar 6 ya no cabe.
      prismaMock.customer.findFirst.mockResolvedValue(createMockCustomer({ loyaltyPoints: 10 }) as any)
      prismaMock.customer.updateMany.mockResolvedValue({ count: 0 } as any)

      await expect(adjustPoints('venue-123', 'customer-123', -6, 'Penalty', 'staff-123')).rejects.toThrow(BadRequestError)
      expect(prismaMock.loyaltyTransaction.create).not.toHaveBeenCalled()
    })

    it('should throw NotFoundError if customer not found', async () => {
      prismaMock.customer.findFirst.mockResolvedValue(null)

      await expect(adjustPoints('venue-123', 'nonexistent', 100, 'Bonus', 'staff-123')).rejects.toThrow(NotFoundError)

      await expect(adjustPoints('venue-123', 'nonexistent', 100, 'Bonus', 'staff-123')).rejects.toThrow('Cliente no encontrado')
    })

    it('should throw BadRequestError if adjustment would result in negative balance', async () => {
      const mockCustomer = createMockCustomer({ loyaltyPoints: 100 })

      prismaMock.customer.findFirst.mockResolvedValue(mockCustomer as any)

      await expect(adjustPoints('venue-123', 'customer-123', -150, 'Penalty', 'staff-123')).rejects.toThrow(BadRequestError)

      await expect(adjustPoints('venue-123', 'customer-123', -150, 'Penalty', 'staff-123')).rejects.toThrow(
        'No se pueden ajustar los puntos: el saldo quedaría negativo (-50)',
      )
    })

    it('should enforce multi-tenant isolation (venueId filter)', async () => {
      prismaMock.customer.findFirst.mockResolvedValue(null)

      await expect(adjustPoints('venue-123', 'customer-456', 100, 'Bonus', 'staff-123')).rejects.toThrow(NotFoundError)

      expect(prismaMock.customer.findFirst).toHaveBeenCalledWith({
        where: { id: 'customer-456', venueId: 'venue-123' },
      })
    })
  })

  describe('getLoyaltyTransactions', () => {
    it('should return paginated loyalty transactions with Decimal conversion', async () => {
      const mockCustomer = createMockCustomer()
      const mockTransactions = [
        {
          ...createMockTransaction({ id: 'tx-1', points: 50 }),
          order: { id: 'order-1', orderNumber: 'ORD-001', total: new Decimal(50), createdAt: new Date() },
          createdBy: { staff: { id: 'staff-1', firstName: 'John', lastName: 'Doe' } },
        },
      ]

      prismaMock.customer.findFirst.mockResolvedValue(mockCustomer as any)
      prismaMock.$transaction.mockResolvedValue([mockTransactions, 1] as any)

      const result = await getLoyaltyTransactions('venue-123', 'customer-123', { page: 1, pageSize: 20 })

      expect(result.data).toHaveLength(1)
      expect(result.data[0].order?.total).toBe(50) // Decimal → Number
      expect(result.data[0].createdBy?.name).toBe('John Doe')
      expect(result.meta.totalCount).toBe(1)
      expect(result.currentBalance).toBe(500)
    })

    it('should filter by transaction type', async () => {
      const mockCustomer = createMockCustomer()

      prismaMock.customer.findFirst.mockResolvedValue(mockCustomer as any)
      prismaMock.$transaction.mockResolvedValue([[], 0] as any)

      await getLoyaltyTransactions('venue-123', 'customer-123', { type: LoyaltyTransactionType.REDEEM })

      // Verify $transaction was called (type filter logic is tested by integration tests)
      expect(prismaMock.$transaction).toHaveBeenCalled()
    })

    it('should throw NotFoundError if customer not found', async () => {
      prismaMock.customer.findFirst.mockResolvedValue(null)

      await expect(getLoyaltyTransactions('venue-123', 'nonexistent')).rejects.toThrow(NotFoundError)
      await expect(getLoyaltyTransactions('venue-123', 'nonexistent')).rejects.toThrow('Cliente no encontrado')
    })

    it('should enforce multi-tenant isolation (customer belongs to venue)', async () => {
      prismaMock.customer.findFirst.mockResolvedValue(null)

      await expect(getLoyaltyTransactions('venue-123', 'customer-456')).rejects.toThrow(NotFoundError)

      expect(prismaMock.customer.findFirst).toHaveBeenCalledWith({
        where: { id: 'customer-456', venueId: 'venue-123' },
      })
    })

    it('should use default pagination values (page=1, pageSize=20)', async () => {
      const mockCustomer = createMockCustomer()

      prismaMock.customer.findFirst.mockResolvedValue(mockCustomer as any)
      prismaMock.$transaction.mockResolvedValue([[], 0] as any)

      const result = await getLoyaltyTransactions('venue-123', 'customer-123')

      // Verify default pagination metadata
      expect(result.meta.currentPage).toBe(1)
      expect(result.meta.pageSize).toBe(20)
    })
  })

  describe('expireOldPoints (D27: delega en el vencimiento por inactividad)', () => {
    it('corre el vencimiento del negocio y responde con la forma de siempre', async () => {
      const spy = jest
        .spyOn(vencimiento, 'vencerPuntosDelNegocio')
        .mockResolvedValue({ customersAffected: 3, pointsExpired: 420, fallidos: 1, anclaFijada: false, sinPlan: false })

      await expect(expireOldPoints('venue-123')).resolves.toEqual({ customersAffected: 3, pointsExpired: 420, fallidos: 1 })
      expect(spy).toHaveBeenCalledWith('venue-123')
      // Ya no vence por su cuenta (la función vieja vencía otra vez lo ya vencido).
      expect(prismaMock.loyaltyTransaction.findMany).not.toHaveBeenCalled()
      expect(prismaMock.loyaltyTransaction.create).not.toHaveBeenCalled()
    })
  })

  describe('updateLoyaltyConfig · el reloj del vencimiento (D27)', () => {
    const fila = (o: { active: boolean; pointsExpireDays: number | null }) => [{ active: o.active, pointsExpireDays: o.pointsExpireDays }]
    const guardar = async (antes: { active: boolean; pointsExpireDays: number | null }, data: Record<string, unknown>) => {
      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(createMockLoyaltyConfig(antes) as any)
      prismaMock.$transaction.mockImplementation(((cb: any) => cb(prismaMock)) as any)
      prismaMock.$queryRaw.mockResolvedValue(fila(antes) as any)
      prismaMock.loyaltyConfig.update.mockResolvedValue(createMockLoyaltyConfig() as any)
      await updateLoyaltyConfig('venue-123', data as any)
      return (prismaMock.loyaltyConfig.update.mock.calls[0][0] as any).data
    }

    it.each([
      ['prender la expiración', { active: true, pointsExpireDays: null }, { pointsExpireDays: 365 }],
      ['reactivar el programa con expiración', { active: false, pointsExpireDays: 365 }, { active: true }],
      ['acortar los días', { active: true, pointsExpireDays: 365 }, { pointsExpireDays: 30 }],
    ])('%s arranca el reloj hoy: nadie pierde puntos de golpe', async (_caso, antes, data) => {
      const escrito = await guardar(antes, data)
      expect(escrito.pointsExpireSince).toBeInstanceOf(Date)
    })

    it.each([
      ['alargar los días', { active: true, pointsExpireDays: 30 }, { pointsExpireDays: 365 }],
      ['cambiar otra cosa', { active: true, pointsExpireDays: 365 }, { pointsPerDollar: 2 }],
      ['apagar la expiración', { active: true, pointsExpireDays: 365 }, { pointsExpireDays: null }],
      ['apagar el programa', { active: true, pointsExpireDays: 365 }, { active: false }],
    ])('%s no toca el reloj', async (_caso, antes, data) => {
      const escrito = await guardar(antes, data)
      expect(escrito).not.toHaveProperty('pointsExpireSince')
    })

    it('decide con la fila tomada (FOR UPDATE), no con la lectura de afuera', async () => {
      // Afuera parecía prendida; con la fila tomada, otro administrador ya la había apagado: guardar «365» la vuelve a prender ⇒ reloj nuevo.
      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(createMockLoyaltyConfig({ active: true, pointsExpireDays: 365 }) as any)
      prismaMock.$transaction.mockImplementation(((cb: any) => cb(prismaMock)) as any)
      prismaMock.$queryRaw.mockResolvedValue(fila({ active: true, pointsExpireDays: null }) as any)
      prismaMock.loyaltyConfig.update.mockResolvedValue(createMockLoyaltyConfig() as any)

      await updateLoyaltyConfig('venue-123', { pointsExpireDays: 365 })

      const sql = (prismaMock.$queryRaw.mock.calls[0][0] as unknown as TemplateStringsArray).join('?')
      expect(sql).toMatch(/FROM "LoyaltyConfig".*FOR UPDATE/s)
      expect((prismaMock.loyaltyConfig.update.mock.calls[0][0] as any).data.pointsExpireSince).toBeInstanceOf(Date)
    })
  })
})

/**
 * 🔴 REGRESIÓN. `earnPoints` corre en CADA cobro de CADA negocio: es la función
 * más caliente del sistema de lealtad. Enganchar los sellos aquí sólo es aceptable
 * si no puede alterar en nada lo que ya hace.
 */
describe('earnPoints + sellos (Plan B)', () => {
  const mockedGrantStamp = stampLedger.grantStamp as jest.Mock

  beforeEach(() => {
    jest.clearAllMocks()
    mockedGrantStamp.mockResolvedValue({ granted: false, reason: 'STAMPS_DISABLED' })
  })

  it('🔴 un negocio SIN sellos se comporta EXACTAMENTE como antes', async () => {
    const mockConfig = createMockLoyaltyConfig({ pointsPerDollar: new Decimal(1) })
    const mockTransaction = createMockTransaction({ points: 50 })

    prismaMock.loyaltyConfig.findUnique.mockResolvedValue(mockConfig as any)
    prismaMock.loyaltyTransaction.findFirst.mockResolvedValue(null)
    prismaMock.stampEvent.findFirst.mockResolvedValue(null)
    // H4, tercera ola: los puntos se escriben en una transacción INTERACTIVA (con el candado de la venta).
    prismaMock.$transaction.mockImplementation((async (cb: any) => cb(prismaMock)) as never)
    prismaMock.loyaltyTransaction.create.mockResolvedValue(mockTransaction as any)
    prismaMock.customer.update.mockResolvedValue({ loyaltyPoints: 550 } as any)

    const result = await earnPoints('venue-123', 'customer-123', 50, 'order-123')

    // Los puntos siguen su curso, intactos.
    expect(result).toEqual({ pointsEarned: 50, newBalance: 550, otorgado: { sello: false, puntos: true } })
  })

  it('🔴 un negocio con sellos y CERO puntos SÍ sella', async () => {
    // Este es el test que justifica el diseño entero. `earnPoints` sale temprano
    // cuando los puntos calculados son 0 — y un negocio que usa SELLOS y no puntos
    // tiene pointsPerDollar en 0. Si el sellado fuera después de ese return, ese
    // negocio nunca sellaría nada y el defecto sería invisible.
    const mockConfig = createMockLoyaltyConfig({ pointsPerDollar: new Decimal(0), pointsPerVisit: 0 })
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue(mockConfig as any)
    prismaMock.loyaltyTransaction.findFirst.mockResolvedValue(null)
    mockedGrantStamp.mockResolvedValue({ granted: true, stampsEarned: 3, stampsRequired: 7 })

    const result = await earnPoints('venue-123', 'customer-123', 50, 'order-123')

    expect(mockedGrantStamp).toHaveBeenCalledWith('venue-123', 'customer-123', 'order-123', expect.any(Object))
    // Y aun así devuelve 0 puntos, que es lo correcto: ese negocio no da puntos.
    expect(result.pointsEarned).toBe(0)
  })

  it('🔴 si el sellado TRUENA, conserva los puntos pero propaga el fallo para que el reconciliador reintente el sello', async () => {
    // El cobro ya está confirmado y el llamador captura este error. Silenciarlo
    // aquí marcaría la orden como procesada y el sello faltante jamás se
    // recuperaría. Los puntos sí deben persistir antes de propagarlo.
    const mockConfig = createMockLoyaltyConfig({ pointsPerDollar: new Decimal(1) })
    const mockTransaction = createMockTransaction({ points: 50 })

    prismaMock.loyaltyConfig.findUnique.mockResolvedValue(mockConfig as any)
    prismaMock.loyaltyTransaction.findFirst.mockResolvedValue(null)
    prismaMock.$transaction.mockResolvedValue([mockTransaction, { loyaltyPoints: 550 }] as any)
    mockedGrantStamp.mockRejectedValue(new Error('la base se cayó'))

    await expect(earnPoints('venue-123', 'customer-123', 50, 'order-123')).rejects.toThrow('la base se cayó')

    expect(prismaMock.$transaction).toHaveBeenCalled()
  })

  // ── F2 (ronda 1 post-QA, 15-oct-2026): ¿ESTA llamada otorgó algo? La auditoría de una re-liga depende de eso ──────────────
  it('🔴 F2: dice si ESTA llamada creó el sello (negocio de sólo sellos)', async () => {
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue(
      createMockLoyaltyConfig({ pointsPerDollar: new Decimal(0), pointsPerVisit: 0 }) as any,
    )
    prismaMock.loyaltyTransaction.findFirst.mockResolvedValue(null)
    mockedGrantStamp.mockResolvedValue({ granted: true, stampsEarned: 3, stampsRequired: 7 })
    const r = await earnPoints('venue-123', 'customer-123', 50, 'order-123')
    expect(r).toEqual({ pointsEarned: 0, newBalance: 0, otorgado: { sello: true, puntos: false } })
  })

  it('🔴 F2: sello y puntos creados por ESTA llamada', async () => {
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue(createMockLoyaltyConfig({ pointsPerDollar: new Decimal(1) }) as any)
    prismaMock.loyaltyTransaction.findFirst.mockResolvedValue(null)
    prismaMock.stampEvent.findFirst.mockResolvedValue(null)
    prismaMock.$transaction.mockImplementation((async (cb: any) => cb(prismaMock)) as never)
    prismaMock.loyaltyTransaction.create.mockResolvedValue(createMockTransaction({ points: 50 }) as any)
    prismaMock.customer.update.mockResolvedValue({ loyaltyPoints: 550 } as any)
    mockedGrantStamp.mockResolvedValue({ granted: true, stampsEarned: 1, stampsRequired: 7 })
    const r = await earnPoints('venue-123', 'customer-123', 50, 'order-123')
    expect(r).toEqual({ pointsEarned: 50, newBalance: 550, otorgado: { sello: true, puntos: true } })
  })

  it('F2: un reintento idempotente (ya sellada y con sus puntos) NO dice que otorgó nada', async () => {
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue(createMockLoyaltyConfig({ pointsPerDollar: new Decimal(1) }) as any)
    prismaMock.loyaltyTransaction.findFirst.mockResolvedValue(createMockTransaction({ points: 50 }) as any)
    prismaMock.customer.findUnique.mockResolvedValue({ loyaltyPoints: 7 } as any)
    mockedGrantStamp.mockResolvedValue({ granted: false, reason: 'ALREADY_STAMPED' })
    const r = await earnPoints('venue-123', 'customer-123', 50, 'order-123')
    expect(r).toEqual({ pointsEarned: 50, newBalance: 7 })
  })

  // ── R3-1 (ronda 3): lo que ESTA llamada otorgó viaja también cuando la función termina en error ─────────────────────────────
  it('🔴 R3-1: el sello TRUENA pero los puntos SÍ se escribieron: el error que sube lleva el hecho «puntos otorgados»', async () => {
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue(createMockLoyaltyConfig({ pointsPerDollar: new Decimal(1) }) as any)
    prismaMock.loyaltyTransaction.findFirst.mockResolvedValue(null)
    prismaMock.stampEvent.findFirst.mockResolvedValue(null)
    prismaMock.$transaction.mockImplementation((async (cb: any) => cb(prismaMock)) as never)
    prismaMock.loyaltyTransaction.create.mockResolvedValue(createMockTransaction({ points: 50 }) as any)
    prismaMock.customer.update.mockResolvedValue({ loyaltyPoints: 550 } as any)
    mockedGrantStamp.mockRejectedValue(new Error('la base se cayó'))
    await expect(earnPoints('venue-123', 'customer-123', 50, 'order-123')).rejects.toMatchObject({
      message: 'la base se cayó',
      otorgadoAntesDelFallo: { sello: false, puntos: true },
    })
  })

  it('🔴 R3-1: el sello SÍ se otorgó y la escritura de puntos truena: el error lleva el hecho «sello otorgado»', async () => {
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue(createMockLoyaltyConfig({ pointsPerDollar: new Decimal(1) }) as any)
    prismaMock.loyaltyTransaction.findFirst.mockResolvedValue(null)
    mockedGrantStamp.mockResolvedValue({ granted: true, stampsEarned: 1, stampsRequired: 7 })
    prismaMock.$transaction.mockRejectedValueOnce(new Error('connection reset'))
    await expect(earnPoints('venue-123', 'customer-123', 50, 'order-123')).rejects.toMatchObject({
      message: 'connection reset',
      otorgadoAntesDelFallo: { sello: true, puntos: false },
    })
  })

  it('pasa el autor del sello, para que quede atribuible', async () => {
    const mockConfig = createMockLoyaltyConfig({ pointsPerDollar: new Decimal(1) })
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue(mockConfig as any)
    prismaMock.loyaltyTransaction.findFirst.mockResolvedValue(null)
    prismaMock.$transaction.mockResolvedValue([createMockTransaction(), { loyaltyPoints: 1 }] as any)

    await earnPoints('venue-123', 'customer-123', 50, 'order-123', 'staffvenue-9')

    expect(mockedGrantStamp).toHaveBeenCalledWith(
      'venue-123',
      'customer-123',
      'order-123',
      expect.objectContaining({ staffVenueId: 'staffvenue-9' }),
    )
  })
})

/**
 * H11 (coordinador, Codex código r1): el GET de la configuración trae los NOMBRES de lo elegido (qué da sello y qué se regala). La
 * pantalla del DASHBOARD pedía `GET /products/:id` uno por uno (hasta 201 al abrir). Campos nuevos y opcionales; los de siempre, igual.
 */
describe('H11 · getLoyaltyConfig trae los nombres de lo elegido', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.product.findMany.mockReset()
    prismaMock.menuCategory.findMany.mockReset()
  })

  it('🔴 la respuesta trae los nombres; lo archivado con archived: true; un id inexistente sale «Ya no existe»', async () => {
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue(
      createMockLoyaltyConfig({
        stampEarnProductIds: ['p-pan', 'p-borrado'],
        stampEarnCategoryIds: ['c-cafes'],
        stampRewardProductId: 'p-viejo',
        stampRewardCategoryId: null,
      }) as any,
    )
    prismaMock.product.findMany.mockResolvedValue([
      { id: 'p-pan', name: 'Pan', deletedAt: null },
      { id: 'p-viejo', name: 'Café de olla', deletedAt: new Date('2026-11-01') },
    ] as any)
    prismaMock.menuCategory.findMany.mockResolvedValue([{ id: 'c-cafes', name: 'Cafés', deletedAt: null }] as any)

    const r = await getLoyaltyConfig('venue-123')

    expect(r.stampEarnProducts).toEqual([
      { id: 'p-pan', name: 'Pan', archived: false },
      { id: 'p-borrado', name: 'Ya no existe', archived: true },
    ])
    expect(r.stampEarnCategories).toEqual([{ id: 'c-cafes', name: 'Cafés', archived: false }])
    expect(r.stampRewardProduct).toEqual({ id: 'p-viejo', name: 'Café de olla', archived: true })
    expect(r.stampRewardCategory).toBeNull()
    // Los campos de siempre siguen ahí.
    expect(r.stampEarnProductIds).toEqual(['p-pan', 'p-borrado'])
    expect(r.pointsPerDollar).toBe(1)
    // Sólo de ESTE negocio.
    expect((prismaMock.product.findMany.mock.calls[0][0] as any).where).toMatchObject({ venueId: 'venue-123' })
    expect((prismaMock.menuCategory.findMany.mock.calls[0][0] as any).where).toMatchObject({ venueId: 'venue-123' })
  })

  it('🔴 con 200 ids hay sólo 2 lecturas de nombres (una de productos y una de categorías), con tope igual al número de ids', async () => {
    const productos = Array.from({ length: 200 }, (_, i) => `p-${i}`)
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue(
      createMockLoyaltyConfig({
        stampEarnProductIds: productos,
        stampEarnCategoryIds: ['c-1'],
        stampRewardProductId: null,
        stampRewardCategoryId: 'c-2',
      }) as any,
    )
    prismaMock.product.findMany.mockResolvedValue(productos.map(id => ({ id, name: id, deletedAt: null })) as any)
    prismaMock.menuCategory.findMany.mockResolvedValue([] as any)

    const r = await getLoyaltyConfig('venue-123')

    expect(prismaMock.product.findMany).toHaveBeenCalledTimes(1)
    expect(prismaMock.menuCategory.findMany).toHaveBeenCalledTimes(1)
    expect((prismaMock.product.findMany.mock.calls[0][0] as any).take).toBe(200)
    expect((prismaMock.menuCategory.findMany.mock.calls[0][0] as any).take).toBe(2)
    expect(r.stampEarnProducts).toHaveLength(200)
    expect(r.stampRewardCategory).toEqual({ id: 'c-2', name: 'Ya no existe', archived: true })
  })

  it('sin nada elegido no lee nombres: listas vacías y premio null', async () => {
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue(createMockLoyaltyConfig() as any)

    const r = await getLoyaltyConfig('venue-123')

    expect(r).toMatchObject({ stampEarnProducts: [], stampEarnCategories: [], stampRewardProduct: null, stampRewardCategory: null })
    expect(prismaMock.product.findMany).not.toHaveBeenCalled()
    expect(prismaMock.menuCategory.findMany).not.toHaveBeenCalled()
  })
})

/**
 * D1b (hz:ca384958:D2): el GET de la configuración dice qué cajas del negocio todavía no aplican las reglas nuevas de la tarjeta de
 * sellos, para que el DASHBOARD las liste junto al selector. Campo nuevo y opcional.
 */
describe('D1b · getLoyaltyConfig trae las cajas que no aplican la tarjeta de sellos', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.terminal.findMany.mockReset()
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue(createMockLoyaltyConfig() as any)
  })

  it('🔴 la respuesta trae las cajas viejas del negocio', async () => {
    prismaMock.terminal.findMany.mockResolvedValue([
      { name: 'Barra', type: 'POS_ANDROID', version: '2.25.60' },
      { name: 'Caja 1', type: 'POS_DESKTOP', version: '2.25.70-escritorio' },
    ] as any)

    const r = await getLoyaltyConfig('venue-123')

    expect(r.stampRulesOutdatedDevices).toEqual([{ name: 'Barra', platform: 'POS_ANDROID', appVersion: '2.25.60' }])
    expect((prismaMock.terminal.findMany.mock.calls[0][0] as any).where).toMatchObject({ venueId: 'venue-123' })
  })

  it('🔴 si la lectura de cajas falla, la configuración igual se abre y el campo dice null (no se sabe)', async () => {
    prismaMock.terminal.findMany.mockRejectedValue(new Error('se cayó la lectura'))

    const r = await getLoyaltyConfig('venue-123')

    expect(r.venueId).toBe('venue-123')
    expect(r.stampRulesOutdatedDevices).toBeNull()
  })
})

/**
 * Tarjeta de sellos, fase 3 (hz:ca384958:D4): el panel explica bajo «¿Qué da sello?» que las clases con paquete suman al llegar,
 * sólo si el negocio vende paquetes. Lo lee de `sellsCreditPacks` (campo nuevo y opcional, en la misma respuesta).
 */
describe('S8 · getLoyaltyConfig dice si el negocio vende paquetes', () => {
  beforeEach(() => {
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue(createMockLoyaltyConfig() as any)
  })

  it('con un paquete activo → sellsCreditPacks true, con una sola lectura acotada', async () => {
    prismaMock.creditPack.findFirst.mockResolvedValue({ id: 'pack-1' } as any)
    const result = await getLoyaltyConfig('venue-123')
    expect(result.sellsCreditPacks).toBe(true)
    expect(prismaMock.creditPack.findFirst).toHaveBeenCalledWith({ where: { venueId: 'venue-123', active: true }, select: { id: true } })
  })

  it('sin paquetes, o sólo con paquetes inactivos (el filtro `active` no los trae) → false', async () => {
    prismaMock.creditPack.findFirst.mockResolvedValue(null)
    expect((await getLoyaltyConfig('venue-123')).sellsCreditPacks).toBe(false)
  })
})
