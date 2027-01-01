import {
  getEligibleDiscounts,
  getCustomerDiscounts,
  calculateDiscountAmount,
  evaluateAutomaticDiscounts,
  applyDiscountToOrder,
  removeDiscountFromOrder,
  applyManualDiscount,
  getOrderDiscountsSummary,
  applyAutomaticDiscounts,
  aplicarDescuentosDelMotorEnTx,
  cotizarLaLista,
} from '../../../../src/services/dashboard/discountEngine.service'
import { filaDelAutomatico } from '../../../../src/services/shared/decidirAutomatico'
import logger from '../../../../src/config/logger'
import { prismaMock } from '../../../__helpers__/setup'
import { NotFoundError } from '../../../../src/errors/AppError'
import { Decimal } from '@prisma/client/runtime/library'
import { DiscountType, DiscountScope, Prisma } from '@prisma/client'

// D1 (hz:bfdfe409:D1): el motor pregunta por el abono leyendo los cobros (`payment.groupBy`); en estas pruebas la cuenta no tiene ninguno.
beforeEach(() => {
  prismaMock.payment.groupBy.mockResolvedValue([] as any)
})

// Helper to create mock discount for engine
const createMockEngineDiscount = (overrides: Record<string, any> = {}) => ({
  id: 'discount-123',
  name: 'Test Discount',
  type: 'PERCENTAGE' as DiscountType,
  value: 10,
  scope: 'ORDER' as DiscountScope,
  targetItemIds: [],
  targetCategoryIds: [],
  targetModifierIds: [],
  targetModifierGroupIds: [],
  customerGroupId: null,
  isAutomatic: true,
  priority: 0,
  minPurchaseAmount: null,
  maxDiscountAmount: null,
  minQuantity: null,
  buyQuantity: null,
  getQuantity: null,
  getDiscountPercent: null,
  buyItemIds: [],
  getItemIds: [],
  validFrom: null,
  validUntil: null,
  daysOfWeek: [],
  timeFrom: null,
  timeUntil: null,
  maxTotalUses: null,
  maxUsesPerCustomer: null,
  currentUses: 0,
  isStackable: false,
  stackPriority: 0,
  requiresApproval: false,
  applyBeforeTax: true,
  ...overrides,
})

// Helper to create order context
const createMockOrderContext = (overrides: Record<string, any> = {}) => ({
  orderId: 'order-123',
  venueId: 'venue-123',
  customerId: undefined,
  subtotal: 100,
  items: [
    {
      id: 'item-1',
      productId: 'product-1',
      categoryId: 'category-1',
      quantity: 2,
      unitPrice: 25,
      total: 50,
      modifiers: [],
    },
    {
      id: 'item-2',
      productId: 'product-2',
      categoryId: 'category-2',
      quantity: 1,
      unitPrice: 50,
      total: 50,
      modifiers: [],
    },
  ],
  appliedDiscounts: [],
  ...overrides,
})

// 🔴 El día de la semana se evalúa en la zona del VENUE, no en la del proceso
// (`isWithinVenueSchedule`). Leerlo con `new Date().getDay()` pasa en una Mac en
// CST y truena en CI, que corre en UTC: de 18:00 a medianoche en México ya es el
// día siguiente en UTC y el descuento "de hoy" deja de aplicar.
const venueDayOfWeek = (timezone = 'America/Mexico_City') => {
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone: timezone, weekday: 'short' }).format(new Date())
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(weekday)
}

// Helper to create mock database discount
const createMockDbDiscount = (overrides: Record<string, any> = {}) => ({
  id: 'discount-123',
  venueId: 'venue-123',
  name: 'Test Discount',
  description: null,
  type: 'PERCENTAGE' as const,
  value: new Decimal(10),
  scope: 'ORDER' as const,
  targetItemIds: [],
  targetCategoryIds: [],
  targetModifierIds: [],
  targetModifierGroupIds: [],
  customerGroupId: null,
  isAutomatic: true,
  priority: 0,
  minPurchaseAmount: null,
  maxDiscountAmount: null,
  minQuantity: null,
  buyQuantity: null,
  getQuantity: null,
  getDiscountPercent: null,
  buyItemIds: [],
  getItemIds: [],
  validFrom: null,
  validUntil: null,
  daysOfWeek: [],
  timeFrom: null,
  timeUntil: null,
  maxTotalUses: null,
  maxUsesPerCustomer: null,
  currentUses: 0,
  requiresApproval: false,
  compReason: null,
  applyBeforeTax: true,
  modifyTaxBasis: true,
  isStackable: false,
  stackPriority: 0,
  active: true,
  createdById: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  ...overrides,
})

describe('Discount Engine Service', () => {
  beforeEach(() => {
    // Los caminos de descuento ahora recalculan los cargos por servicio: sin filas, 0.
    prismaMock.orderServiceCharge.findMany.mockResolvedValue([])
    // Every writer takes the canonical Order lock (SELECT … FOR UPDATE): the existing row answers it.
    prismaMock.$queryRaw.mockResolvedValue([{ id: 'order-123' }])
    jest.clearAllMocks()
  })

  // ==========================================
  // DISCOUNT ELIGIBILITY
  // ==========================================

  describe('getEligibleDiscounts', () => {
    it('should return active discounts for venue', async () => {
      const mockDiscounts = [createMockDbDiscount({ id: 'd1' }), createMockDbDiscount({ id: 'd2' })]

      prismaMock.discount.findMany.mockResolvedValue(mockDiscounts)

      const result = await getEligibleDiscounts('venue-123')

      expect(result).toHaveLength(2)
      expect(result[0].id).toBe('d1')
      expect(result[0].value).toBe(10) // Decimal → Number conversion
    })

    it('should filter by minimum purchase amount', async () => {
      const mockDiscounts = [
        createMockDbDiscount({
          id: 'd1',
          minPurchaseAmount: new Decimal(50),
        }),
      ]

      prismaMock.discount.findMany.mockResolvedValue(mockDiscounts)

      // Order total = 40, below minimum
      const result = await getEligibleDiscounts('venue-123', undefined, 40)

      expect(result).toHaveLength(0)
    })

    it('should include discount when order meets minimum purchase', async () => {
      const mockDiscounts = [
        createMockDbDiscount({
          id: 'd1',
          minPurchaseAmount: new Decimal(50),
        }),
      ]

      prismaMock.discount.findMany.mockResolvedValue(mockDiscounts)

      // Order total = 60, above minimum
      const result = await getEligibleDiscounts('venue-123', undefined, 60)

      expect(result).toHaveLength(1)
    })

    it('should filter by usage limits', async () => {
      const mockDiscounts = [
        createMockDbDiscount({
          id: 'd1',
          maxTotalUses: 100,
          currentUses: 100, // Limit reached
        }),
      ]

      prismaMock.discount.findMany.mockResolvedValue(mockDiscounts)

      const result = await getEligibleDiscounts('venue-123')

      expect(result).toHaveLength(0)
    })

    // hz:6d7988af:D9: el tope cuenta los usos que un cupón del mismo descuento apartó en una venta sin pagar, leídos en UNA consulta.
    it('D9: deja fuera el automático cuyo último uso ya apartó un cupón; con el uso libre, lo deja', async () => {
      prismaMock.discount.findMany.mockResolvedValue([
        createMockDbDiscount({ id: 'd1', maxTotalUses: 1, currentUses: 0 }),
        createMockDbDiscount({ id: 'd2', maxTotalUses: 2, currentUses: 0 }),
      ])
      prismaMock.$queryRaw.mockResolvedValueOnce([
        { id: 'd1', ocupados: 1, tope: 1 },
        { id: 'd2', ocupados: 1, tope: 2 },
      ])

      expect((await getEligibleDiscounts('venue-123')).map(d => d.id)).toEqual(['d2'])
      expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1)
      const [sql, ...valores] = prismaMock.$queryRaw.mock.calls[0]
      // T-S (hz:cf2c4372:D4): el «sin canje» y «la parte cuenta» van como fragmentos; se lee la consulta ya armada.
      const armada = Prisma.sql(sql as unknown as string[], ...valores)
      expect(armada.sql).toMatch(/"CouponRedemption"/)
      expect(armada.sql).toMatch(/count\(DISTINCT COALESCE\(od\."aplicacionId", od\.id\)\)/)
      expect(armada.values).toContainEqual(['d1', 'd2'])
    })

    it('D9 (Codex r3 #2): compara contra el tope del mismo instante en que contó, no contra el del catálogo leído antes', async () => {
      prismaMock.discount.findMany.mockResolvedValue([createMockDbDiscount({ id: 'd1', maxTotalUses: 1, currentUses: 0 })])
      // El dueño subió el tope a 2 y otra venta apartó uno: 1 ocupado de 2 ⇒ queda uno.
      prismaMock.$queryRaw.mockResolvedValueOnce([{ id: 'd1', ocupados: 1, tope: 2 }])

      expect((await getEligibleDiscounts('venue-123')).map(d => d.id)).toEqual(['d1'])
    })

    it('should filter by customer usage limit', async () => {
      const mockDiscounts = [
        createMockDbDiscount({
          id: 'd1',
          maxUsesPerCustomer: 3,
        }),
      ]

      prismaMock.discount.findMany.mockResolvedValue(mockDiscounts)
      // Customer used 3 times (na24531d: el conteo va en SQL y deja fuera las filas marcadas de un cobro de vales).
      prismaMock.$queryRaw.mockResolvedValueOnce([{ n: 3 }])

      const result = await getEligibleDiscounts('venue-123', 'customer-123')

      expect(result).toHaveLength(0)
    })

    it('should filter by customer group', async () => {
      const mockDiscounts = [
        createMockDbDiscount({
          id: 'd1',
          customerGroupId: 'vip-group',
        }),
      ]

      prismaMock.discount.findMany.mockResolvedValue(mockDiscounts)
      prismaMock.customer.findUnique.mockResolvedValue({
        id: 'customer-123',
        customerGroupId: 'regular-group', // Different group
      })

      const result = await getEligibleDiscounts('venue-123', 'customer-123')

      expect(result).toHaveLength(0)
    })

    it('should include discount when customer is in correct group', async () => {
      const mockDiscounts = [
        createMockDbDiscount({
          id: 'd1',
          customerGroupId: 'vip-group',
        }),
      ]

      prismaMock.discount.findMany.mockResolvedValue(mockDiscounts)
      prismaMock.customer.findUnique.mockResolvedValue({
        id: 'customer-123',
        customerGroupId: 'vip-group', // Same group
      })

      const result = await getEligibleDiscounts('venue-123', 'customer-123')

      expect(result).toHaveLength(1)
    })

    it('should filter by day of week', async () => {
      const today = venueDayOfWeek()
      const mockDiscounts = [
        createMockDbDiscount({
          id: 'd1',
          daysOfWeek: [(today + 1) % 7], // Not today
        }),
      ]

      prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' } as any)
      prismaMock.discount.findMany.mockResolvedValue(mockDiscounts)

      const result = await getEligibleDiscounts('venue-123')

      expect(result).toHaveLength(0)
    })

    it('should include discount when valid on current day', async () => {
      const today = venueDayOfWeek()
      const mockDiscounts = [
        createMockDbDiscount({
          id: 'd1',
          daysOfWeek: [today], // Today
        }),
      ]

      prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' } as any)
      prismaMock.discount.findMany.mockResolvedValue(mockDiscounts)

      const result = await getEligibleDiscounts('venue-123')

      expect(result).toHaveLength(1)
    })
  })

  describe('getCustomerDiscounts', () => {
    it('should return customer-assigned discounts', async () => {
      const mockAssignments = [
        {
          id: 'cd-1',
          customerId: 'customer-123',
          discountId: 'discount-1',
          active: true,
          validFrom: null,
          validUntil: null,
          maxUses: null,
          usageCount: 0,
          discount: createMockDbDiscount({ id: 'discount-1', name: 'Customer Discount' }),
        },
      ]

      prismaMock.customerDiscount.findMany.mockResolvedValue(mockAssignments)

      const result = await getCustomerDiscounts('venue-123', 'customer-123')

      expect(result).toHaveLength(1)
      expect(result[0].name).toBe('Customer Discount')
      expect(result[0].isAutomatic).toBe(true) // Customer discounts are auto-applied
      expect(result[0].priority).toBe(100) // Higher priority than regular discounts
    })

    it('should filter by usage limit on assignment', async () => {
      const mockAssignments = [
        {
          id: 'cd-1',
          customerId: 'customer-123',
          discountId: 'discount-1',
          active: true,
          validFrom: null,
          validUntil: null,
          maxUses: 3,
          usageCount: 3, // Limit reached
          discount: createMockDbDiscount({ id: 'discount-1' }),
        },
      ]

      prismaMock.customerDiscount.findMany.mockResolvedValue(mockAssignments)

      const result = await getCustomerDiscounts('venue-123', 'customer-123')

      expect(result).toHaveLength(0)
    })

    // hz:dcc49fe5:D3 — los tres huecos del lector en caja (y el contador de la asignación que nadie sube).
    const asignacion = (discount: Record<string, any>, extra: Record<string, any> = {}) => ({
      id: 'cd-1',
      customerId: 'customer-123',
      discountId: 'discount-1',
      active: true,
      validFrom: null,
      validUntil: null,
      maxUses: null,
      usageCount: 0,
      discount: createMockDbDiscount({ id: 'discount-1', ...discount }),
      ...extra,
    })

    it('D3 (1): pide a la base que el CATÁLOGO también esté vigente, no sólo la asignación', async () => {
      prismaMock.customerDiscount.findMany.mockResolvedValue([])

      await getCustomerDiscounts('venue-123', 'customer-123')

      const where = prismaMock.customerDiscount.findMany.mock.calls[0][0].where
      const vigencia = expect.objectContaining({
        AND: [
          { OR: [{ validFrom: null }, { validFrom: { lte: expect.any(Date) } }] },
          { OR: [{ validUntil: null }, { validUntil: { gte: expect.any(Date) } }] },
        ],
      })
      expect(where).toEqual(vigencia) // la asignación
      expect(where.discount).toEqual(vigencia) // el catálogo
      expect(where.discount).toMatchObject({ venueId: 'venue-123', active: true })
    })

    it('D3 (2): excluye el catálogo agotado (currentUses ≥ maxTotalUses)', async () => {
      prismaMock.customerDiscount.findMany.mockResolvedValue([asignacion({ maxTotalUses: 5, currentUses: 5 })])

      expect(await getCustomerDiscounts('venue-123', 'customer-123')).toHaveLength(0)
    })

    it('D3 (3): sin tope propio hereda maxUsesPerCustomer del catálogo y cuenta sus ventas en esta sucursal', async () => {
      prismaMock.customerDiscount.findMany.mockResolvedValue([asignacion({ maxUsesPerCustomer: 1 })])
      prismaMock.$queryRaw.mockResolvedValueOnce([{ discountId: 'discount-1', ventas: 1 }])

      expect(await getCustomerDiscounts('venue-123', 'customer-123')).toHaveLength(0)
      const [sql, ...valores] = prismaMock.$queryRaw.mock.calls[0]
      const armada = Prisma.sql(sql as unknown as string[], ...valores)
      // Una por venta y sin las anuladas: el conteo real lo prueba la integración contra PostgreSQL.
      expect(armada.sql).toMatch(/count\(DISTINCT o\.id\)[\s\S]*NOT IN \('CANCELLED', 'DELETED'\)/)
      // Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): sus cuentas sin separar y, aparte, las aplicaciones
      // separadas cuya beneficiaria congelada es ella.
      // D13-B (Codex de publicación r8 #3): también la constancia de la cortesía sin tope de Mesas (negocio, actor y texto por descuento).
      // Codex r12 / CI R5': la constancia se busca desde las del negocio (una lista de textos), no una por cuenta × descuento.
      expect(armada.values).toEqual([
        ['discount-1'],
        'customer-123',
        'venue-123',
        'customer-123',
        'venue-123',
        ['discount-1'],
        'venue-123',
        'pos-mesas',
        ['POST /mobile/discounts/discount-1/cortesia-de-mesa'],
        'customer-123',
        'venue-123',
      ])
    })

    it('D3: el tope propio de la asignación se cumple con sus usos reales (usageCount nunca sube) y manda sobre el catálogo', async () => {
      prismaMock.customerDiscount.findMany.mockResolvedValue([
        asignacion({ id: 'd-agotado', maxUsesPerCustomer: null }, { discountId: 'd-agotado', maxUses: 2 }),
        asignacion({ id: 'd-extendido', maxUsesPerCustomer: 1 }, { discountId: 'd-extendido', maxUses: 3 }),
      ])
      prismaMock.$queryRaw.mockResolvedValueOnce([
        { discountId: 'd-agotado', ventas: 2 },
        { discountId: 'd-extendido', ventas: 2 },
      ])

      expect((await getCustomerDiscounts('venue-123', 'customer-123')).map(d => d.id)).toEqual(['d-extendido'])
    })

    it('D3: sin ningún tope no consulta usos y deja pasar el vigente', async () => {
      prismaMock.customerDiscount.findMany.mockResolvedValue([asignacion({ maxTotalUses: 5, currentUses: 4 })])

      expect(await getCustomerDiscounts('venue-123', 'customer-123')).toHaveLength(1)
      // Sin tope por clienta no cuenta sus ventas; sólo lee los usos ocupados del tope global (D9).
      for (const [sql] of prismaMock.$queryRaw.mock.calls) expect((sql as unknown as string[]).join('?')).not.toMatch(/ventas/)
    })

    it('D9: el asignado queda fuera si su último uso global ya lo apartó un cupón', async () => {
      prismaMock.customerDiscount.findMany.mockResolvedValue([asignacion({ maxTotalUses: 1, currentUses: 0 })])
      prismaMock.$queryRaw.mockResolvedValueOnce([{ id: 'discount-1', ocupados: 1, tope: 1 }])

      expect(await getCustomerDiscounts('venue-123', 'customer-123')).toHaveLength(0)
    })

    // hz:a3cf9914:D22: el asignado respeta la «Compra mínima» igual que el mismo descuento sin asignar (`getEligibleDiscounts`).
    it('D22: con el subtotal de la cuenta, deja fuera el asignado que no llega a su compra mínima', async () => {
      prismaMock.customerDiscount.findMany.mockResolvedValue([asignacion({ minPurchaseAmount: new Decimal(500) })])

      expect(await getCustomerDiscounts('venue-123', 'customer-123', 200)).toHaveLength(0)
      expect(await getCustomerDiscounts('venue-123', 'customer-123', 499.99)).toHaveLength(0)
      expect(await getCustomerDiscounts('venue-123', 'customer-123', 500)).toHaveLength(1)
    })

    it('D22: sin cuenta (la ficha de la clienta) sigue listando el asignado con mínimo', async () => {
      prismaMock.customerDiscount.findMany.mockResolvedValue([asignacion({ minPurchaseAmount: new Decimal(500) })])

      expect(await getCustomerDiscounts('venue-123', 'customer-123')).toHaveLength(1)
    })
  })

  // ==========================================
  // DISCOUNT CALCULATION
  // ==========================================

  describe('calculateDiscountAmount', () => {
    it('should calculate percentage discount on ORDER scope', () => {
      const discount = createMockEngineDiscount({
        type: 'PERCENTAGE',
        value: 10,
        scope: 'ORDER',
      })
      const context = createMockOrderContext({ subtotal: 100 })

      const result = calculateDiscountAmount(discount, context)

      expect(result.amount).toBe(10) // 10% of 100
      expect(result.applicableItems).toHaveLength(2) // All items
    })

    it('should calculate fixed amount discount', () => {
      const discount = createMockEngineDiscount({
        type: 'FIXED_AMOUNT',
        value: 15,
        scope: 'ORDER',
      })
      const context = createMockOrderContext({ subtotal: 100 })

      const result = calculateDiscountAmount(discount, context)

      expect(result.amount).toBe(15)
    })

    it('should not exceed order subtotal for fixed amount', () => {
      const discount = createMockEngineDiscount({
        type: 'FIXED_AMOUNT',
        value: 150, // More than subtotal
        scope: 'ORDER',
      })
      const context = createMockOrderContext({ subtotal: 100 })

      const result = calculateDiscountAmount(discount, context)

      expect(result.amount).toBe(100) // Capped at subtotal
    })

    it('should calculate COMP (100%) discount', () => {
      const discount = createMockEngineDiscount({
        type: 'COMP',
        value: 100,
        scope: 'ORDER',
      })
      const context = createMockOrderContext({ subtotal: 100 })

      const result = calculateDiscountAmount(discount, context)

      expect(result.amount).toBe(100) // Full amount
    })

    it('should apply max discount cap', () => {
      const discount = createMockEngineDiscount({
        type: 'PERCENTAGE',
        value: 50, // 50%
        maxDiscountAmount: 20, // Cap at $20
        scope: 'ORDER',
      })
      const context = createMockOrderContext({ subtotal: 100 })

      const result = calculateDiscountAmount(discount, context)

      expect(result.amount).toBe(20) // Capped, not 50
    })

    it('should calculate discount for ITEM scope', () => {
      const discount = createMockEngineDiscount({
        type: 'PERCENTAGE',
        value: 20,
        scope: 'ITEM',
        targetItemIds: ['product-1'], // Only first item
      })
      const context = createMockOrderContext()

      const result = calculateDiscountAmount(discount, context)

      expect(result.amount).toBe(10) // 20% of $50 (item-1 total)
      expect(result.applicableItems).toEqual(['item-1'])
    })

    // hz:2eb4740a:D6: el panel dice «Deja vacío para aplicar a todos los productos» y la caja ya lo lee así.
    it('🔴 por producto sin productos elegidos: aplica a TODOS (la tienda y la terminal daban $0)', () => {
      const vacio = { scope: 'ITEM', targetItemIds: [] }
      expect(calculateDiscountAmount(createMockEngineDiscount({ ...vacio, value: 20 }), createMockOrderContext())).toMatchObject({
        amount: 20,
        applicableItems: ['item-1', 'item-2'],
        alcance: 'DIRIGIDO',
        pesosPorRenglon: { 'item-1': 50, 'item-2': 50 },
        ambito: { productos: [], categorias: [], todos: true },
      })
      expect(
        calculateDiscountAmount(createMockEngineDiscount({ ...vacio, type: 'FIXED_AMOUNT', value: 15 }), createMockOrderContext()).amount,
      ).toBe(15)
    })

    it('control — sin productos elegidos no toca un combo, y una categoría vacía sigue sin aplicar', () => {
      const context = createMockOrderContext()
      const conCombo = { ...context, items: [{ ...context.items[0], orderPromotionId: 'combo' }, context.items[1]] }
      expect(calculateDiscountAmount(createMockEngineDiscount({ scope: 'ITEM', value: 20 }), conCombo)).toMatchObject({
        amount: 10,
        applicableItems: ['item-2'],
      })
      expect(calculateDiscountAmount(createMockEngineDiscount({ scope: 'CATEGORY', value: 20 }), context).amount).toBe(0)
    })

    it('should calculate discount for CATEGORY scope', () => {
      const discount = createMockEngineDiscount({
        type: 'PERCENTAGE',
        value: 15,
        scope: 'CATEGORY',
        targetCategoryIds: ['category-1'], // Only first category
      })
      const context = createMockOrderContext()

      const result = calculateDiscountAmount(discount, context)

      expect(result.amount).toBe(7.5) // 15% of $50 (category-1 items)
      expect(result.applicableItems).toEqual(['item-1'])
    })

    it('should return 0 for ITEM scope with no matching items', () => {
      const discount = createMockEngineDiscount({
        type: 'PERCENTAGE',
        value: 20,
        scope: 'ITEM',
        targetItemIds: ['nonexistent-product'],
      })
      const context = createMockOrderContext()

      const result = calculateDiscountAmount(discount, context)

      expect(result.amount).toBe(0)
      expect(result.applicableItems).toHaveLength(0)
    })

    it('should calculate MODIFIER scope discount', () => {
      const discount = createMockEngineDiscount({
        type: 'PERCENTAGE',
        value: 100, // Free modifier
        scope: 'MODIFIER',
        targetModifierIds: ['mod-1'],
      })
      const context = createMockOrderContext({
        items: [
          {
            id: 'item-1',
            productId: 'product-1',
            categoryId: 'category-1',
            quantity: 1,
            unitPrice: 25,
            total: 30,
            modifiers: [{ id: 'mod-1', modifierGroupId: 'group-1', price: 5 }],
          },
        ],
        subtotal: 30,
      })

      const result = calculateDiscountAmount(discount, context)

      expect(result.amount).toBe(5) // 100% of modifier price
    })
  })

  describe('R8 acotado (Codex r3 V6): sólo la base del % deja fuera lo regalado', () => {
    const conRegalo = () =>
      createMockOrderContext({
        items: [
          { id: 'cafe', productId: 'p1', categoryId: 'c1', quantity: 1, unitPrice: 100, total: 100, modifiers: [] },
          { id: 'pan', productId: 'p2', categoryId: 'c1', quantity: 1, unitPrice: 50, total: 50, regalado: true, modifiers: [] },
        ],
        subtotal: 150,
        subtotalRegalado: 50,
      })
    it('🔴 % de cuenta: $10 (hoy $15)', () => {
      expect(calculateDiscountAmount(createMockEngineDiscount({ scope: 'ORDER', value: 10 }), conRegalo()).amount).toBe(10)
    })
    it('🔴 % de categoría: $10 (hoy $15)', () => {
      expect(
        calculateDiscountAmount(createMockEngineDiscount({ scope: 'CATEGORY', targetCategoryIds: ['c1'], value: 10 }), conRegalo()).amount,
      ).toBe(10)
    })
    it('control — un FIJO conserva la base de hoy ($120 sobre $150, no topado a los $100 cobrables)', () => {
      expect(
        calculateDiscountAmount(createMockEngineDiscount({ scope: 'ORDER', type: 'FIXED_AMOUNT', value: 120 }), conRegalo()).amount,
      ).toBe(120)
    })
    it('control — sin la marca nada cambia (un contexto armado a mano)', () => {
      expect(
        calculateDiscountAmount(createMockEngineDiscount({ scope: 'ORDER', value: 10 }), createMockOrderContext({ subtotal: 150 })).amount,
      ).toBe(15)
    })
  })

  // hz:dffff673:D1: el arreglo del reporte (2 piezas regaladas con extra dejan $0) no mueve el motor. Lo esperado es lo que daba antes de él.
  describe('renglón regalado desde el POS con un extra: el motor cotiza igual que antes del arreglo del reporte', () => {
    const renglon = (id: string, quantity: number, unitPrice: number) => ({
      id,
      productId: id.replace('-regalado', ''),
      product: { id: id.replace('-regalado', ''), categoryId: 'c1' },
      quantity,
      unitPrice,
      total: quantity * unitPrice,
      discountAmount: 0,
      orderPromotionId: null as string | null,
      taxAmount: 0,
      isCortesia: false,
      modifiers: [] as any[],
    })
    /** 2 flanes de $50 con su extra, ya regalados: total $0 y lo regalado en su descuento. */
    const regalados = (extra: number) => ({
      ...renglon('flan-regalado', 2, 50),
      total: 0,
      discountAmount: (50 + extra) * 2,
      isCortesia: true,
      modifiers: [{ price: extra, quantity: 1, modifier: { id: 'cajeta', groupId: 'extras' } }],
    })
    /** Un automático sobre el extra, con prioridad, y otro que elige la cajera; ninguno se acumula. */
    const cotizar = (porCobrar: ReturnType<typeof renglon>[], extra: number, delExtra: number, elegido: Record<string, any>) => {
      const subtotal = porCobrar.reduce((s, i) => s + i.total, 0)
      const cuenta = {
        id: 'o',
        venueId: 'v',
        customerId: null,
        contratoDePrecio: 'IVA_INCLUIDO',
        taxAmount: 0,
        subtotal,
        discountAmount: 0,
        items: [regalados(extra), ...porCobrar],
        orderDiscounts: [],
      }
      const reglas = [
        createMockEngineDiscount({ id: 'del-extra', value: delExtra, scope: 'MODIFIER', targetModifierIds: ['cajeta'], priority: 9 }),
        createMockEngineDiscount({ id: 'elegido', isAutomatic: false, priority: 1, ...elegido }),
      ]
      return subtotal - cotizarLaLista(cuenta as any, reglas as any, [])('elegido')
    }

    it('1 % sobre un extra de $0.40 y se elige $10 a la cuenta: entra y se cobran $90', () => {
      expect(cotizar([renglon('otro', 1, 100)], 0.4, 1, { type: 'FIXED_AMOUNT', value: 10 })).toBe(90)
    })

    it('50 % sobre un extra de $20 y se elige un 2×1 de flanes: no entra y se cobran $200', () => {
      const dosPorUno = { type: 'COMP', scope: 'QUANTITY', buyQuantity: 1, getQuantity: 1, buyItemIds: ['flan'], getItemIds: ['flan'] }
      expect(cotizar([renglon('otro', 1, 200)], 20, 50, dosPorUno)).toBe(200)
    })

    it('50 % sobre un extra de $20 y se elige la cortesía de flanes, con un tercero sin regalar: no entra y se cobran $250', () => {
      const cortesia = { type: 'COMP', scope: 'ITEM', targetItemIds: ['flan'] }
      expect(cotizar([renglon('flan', 1, 50), renglon('otro', 1, 200)], 20, 50, cortesia)).toBe(250)
    })
  })

  describe('🔴 hz:feb65e93:D1: un % de CUENTA va sobre lo ya rebajado de cada renglón (la regla del recálculo)', () => {
    const pizza = { id: 'pizza', productId: 'p1', categoryId: 'c1', quantity: 1, unitPrice: 189, total: 189, modifiers: [] }
    const cafe = { id: 'cafe', productId: 'p2', categoryId: 'c2', quantity: 1, unitPrice: 30, total: 30, modifiers: [] }
    const conRebaja = (extra: Record<string, any>[] = []) =>
      createMockOrderContext({
        items: [{ ...pizza, fueraDeCuentaPesos: 151.2 }, { ...cafe, fueraDeCuentaPesos: 0 }, ...extra],
        subtotal: 219 + extra.reduce((s, i) => s + i.total, 0),
        subtotalFueraDeCuenta: 151.2,
      })
    it('🔴 antes/después: pizza con 80 % + café, 50 % de la cuenta ⇒ $33.90 (hoy $109.50)', () => {
      expect(calculateDiscountAmount(createMockEngineDiscount({ scope: 'ORDER', value: 50 }), conRebaja()).amount).toBe(33.9)
    })
    it('🔴 con una línea de promoción la base se rearma con lo de cada renglón sin promoción: también $33.90', () => {
      const combo = {
        id: 'combo',
        productId: 'p3',
        categoryId: 'c1',
        quantity: 1,
        unitPrice: 99,
        total: 99,
        orderPromotionId: 'op',
        modifiers: [],
      }
      expect(calculateDiscountAmount(createMockEngineDiscount({ scope: 'ORDER', value: 50 }), conRebaja([combo])).amount).toBe(33.9)
    })
    it('control — un % de artículo conserva su base (sólo sin lo regalado): 80 % de $189 = $151.20', () => {
      expect(
        calculateDiscountAmount(createMockEngineDiscount({ scope: 'ITEM', targetItemIds: ['p1'], value: 80 }), conRebaja()).amount,
      ).toBe(151.2)
    })
    it('control — un FIJO de cuenta no cambia: $50', () => {
      expect(
        calculateDiscountAmount(createMockEngineDiscount({ scope: 'ORDER', type: 'FIXED_AMOUNT', value: 50 }), conRebaja()).amount,
      ).toBe(50)
    })
  })

  // ==========================================
  // BOGO CALCULATION
  // ==========================================

  describe('calculateDiscountAmount - BOGO', () => {
    it('should calculate Buy 2 Get 1 Free', () => {
      const discount = createMockEngineDiscount({
        type: 'PERCENTAGE',
        scope: 'QUANTITY',
        buyQuantity: 2,
        getQuantity: 1,
        getDiscountPercent: 100, // Free
      })
      const context = createMockOrderContext({
        items: [{ id: 'item-1', productId: 'p1', categoryId: 'c1', quantity: 3, unitPrice: 10, total: 30, modifiers: [] }],
        subtotal: 30,
      })

      const result = calculateDiscountAmount(discount, context)

      expect(result.amount).toBe(10) // 1 free item at $10
    })

    it('should calculate Buy 1 Get 1 50% off', () => {
      // La config decía buyQuantity: 2 mientras el nombre dice "Buy 1 Get 1", y
      // el número esperado sólo cuadraba porque el cálculo contaba la unidad
      // regalada como comprada. Con buy=1/get=1 y 2 unidades sí hay una
      // promoción completa, que es lo que este test siempre quiso probar.
      const discount = createMockEngineDiscount({
        type: 'PERCENTAGE',
        scope: 'QUANTITY',
        buyQuantity: 1, // Buy 1 item...
        getQuantity: 1, // ...get 1 at discount
        getDiscountPercent: 50, // 50% off
      })
      const context = createMockOrderContext({
        items: [{ id: 'item-1', productId: 'p1', categoryId: 'c1', quantity: 2, unitPrice: 20, total: 40, modifiers: [] }],
        subtotal: 40,
      })

      const result = calculateDiscountAmount(discount, context)

      expect(result.amount).toBe(10) // Buy 2 get 1 at 50% off: 1 * $20 * 50% = $10
    })

    it('should apply BOGO to cheapest items', () => {
      const discount = createMockEngineDiscount({
        type: 'PERCENTAGE',
        scope: 'QUANTITY',
        buyQuantity: 2,
        getQuantity: 1,
        getDiscountPercent: 100,
      })
      const context = createMockOrderContext({
        items: [
          { id: 'item-1', productId: 'p1', categoryId: 'c1', quantity: 1, unitPrice: 30, total: 30, modifiers: [] },
          { id: 'item-2', productId: 'p2', categoryId: 'c1', quantity: 1, unitPrice: 20, total: 20, modifiers: [] },
          { id: 'item-3', productId: 'p3', categoryId: 'c1', quantity: 1, unitPrice: 10, total: 10, modifiers: [] },
        ],
        subtotal: 60,
      })

      const result = calculateDiscountAmount(discount, context)

      expect(result.amount).toBe(10) // Cheapest item is free
    })

    it('should filter BOGO by buyItemIds and getItemIds', () => {
      const discount = createMockEngineDiscount({
        type: 'PERCENTAGE',
        scope: 'QUANTITY',
        buyQuantity: 1,
        getQuantity: 1,
        getDiscountPercent: 100,
        buyItemIds: ['pizza'],
        getItemIds: ['drink'],
      })
      const context = createMockOrderContext({
        items: [
          { id: 'item-1', productId: 'pizza', categoryId: 'c1', quantity: 1, unitPrice: 15, total: 15, modifiers: [] },
          { id: 'item-2', productId: 'drink', categoryId: 'c2', quantity: 1, unitPrice: 5, total: 5, modifiers: [] },
        ],
        subtotal: 20,
      })

      const result = calculateDiscountAmount(discount, context)

      expect(result.amount).toBe(5) // Free drink
    })

    /**
     * 🔴 Las unidades REGALADAS también ocupan lugar en el carrito.
     *
     * `floor(totalBuyQty / buyQty)` contaba como "compradas" TODAS las unidades,
     * incluidas las que iba a regalar. Con conjuntos que se traslapan —el caso
     * normal de un 2x1 sobre el mismo producto— eso deja salir mercancía gratis
     * que nadie pagó. Cuando los conjuntos son DISJUNTOS (compra pizzas, llevas
     * refresco) la cuenta vieja sí era correcta y no cambia.
     */
    describe('las unidades regaladas no se cuentan como compradas', () => {
      const bogo = (overrides: Record<string, any> = {}) =>
        createMockEngineDiscount({
          type: 'PERCENTAGE',
          scope: 'QUANTITY',
          buyQuantity: 1,
          getQuantity: 1,
          getDiscountPercent: 100,
          ...overrides,
        })

      it('🔴 UNA cerveza con 2x1 no se regala sola', () => {
        // El bug: floor(1/1) = 1 set → la única unidad salía gratis.
        // Un 2x1 necesita DOS en el carrito para regalar una.
        const context = createMockOrderContext({
          items: [{ id: 'i1', productId: 'cerveza', categoryId: 'c1', quantity: 1, unitPrice: 50, total: 50, modifiers: [] }],
          subtotal: 50,
        })

        expect(calculateDiscountAmount(bogo({ buyItemIds: ['cerveza'], getItemIds: ['cerveza'] }), context).amount).toBe(0)
      })

      it('dos cervezas con 2x1 regalan una', () => {
        const context = createMockOrderContext({
          items: [{ id: 'i1', productId: 'cerveza', categoryId: 'c1', quantity: 2, unitPrice: 50, total: 100, modifiers: [] }],
          subtotal: 100,
        })

        expect(calculateDiscountAmount(bogo({ buyItemIds: ['cerveza'], getItemIds: ['cerveza'] }), context).amount).toBe(50)
      })

      it('tres cervezas con 2x1 siguen regalando UNA, no dos', () => {
        // floor(3/2) = 1 promoción completa; la tercera se paga.
        const context = createMockOrderContext({
          items: [{ id: 'i1', productId: 'cerveza', categoryId: 'c1', quantity: 3, unitPrice: 50, total: 150, modifiers: [] }],
          subtotal: 150,
        })

        expect(calculateDiscountAmount(bogo({ buyItemIds: ['cerveza'], getItemIds: ['cerveza'] }), context).amount).toBe(50)
      })

      it('cuatro cervezas con 2x1 regalan dos', () => {
        const context = createMockOrderContext({
          items: [{ id: 'i1', productId: 'cerveza', categoryId: 'c1', quantity: 4, unitPrice: 50, total: 200, modifiers: [] }],
          subtotal: 200,
        })

        expect(calculateDiscountAmount(bogo({ buyItemIds: ['cerveza'], getItemIds: ['cerveza'] }), context).amount).toBe(100)
      })

      it('en un 2x1 se regala la MÁS BARATA, no la cara', () => {
        // Regla de Square (exclude_strategy: LEAST_EXPENSIVE). Regalar la de
        // $120 en vez de la de $50 son $70 perdidos por transacción.
        const context = createMockOrderContext({
          items: [
            { id: 'i1', productId: 'cerveza', categoryId: 'c1', quantity: 1, unitPrice: 120, total: 120, modifiers: [] },
            { id: 'i2', productId: 'cerveza', categoryId: 'c1', quantity: 1, unitPrice: 50, total: 50, modifiers: [] },
          ],
          subtotal: 170,
        })

        expect(calculateDiscountAmount(bogo({ buyItemIds: ['cerveza'], getItemIds: ['cerveza'] }), context).amount).toBe(50)
      })

      it('un 3x2 sobre el mismo producto necesita TRES unidades', () => {
        const dos = bogo({ buyQuantity: 2, getQuantity: 1, buyItemIds: ['cerveza'], getItemIds: ['cerveza'] })
        const conDos = createMockOrderContext({
          items: [{ id: 'i1', productId: 'cerveza', categoryId: 'c1', quantity: 2, unitPrice: 50, total: 100, modifiers: [] }],
          subtotal: 100,
        })
        const conTres = createMockOrderContext({
          items: [{ id: 'i1', productId: 'cerveza', categoryId: 'c1', quantity: 3, unitPrice: 50, total: 150, modifiers: [] }],
          subtotal: 150,
        })

        expect(calculateDiscountAmount(dos, conDos).amount).toBe(0)
        expect(calculateDiscountAmount(dos, conTres).amount).toBe(50)
      })

      it('con conjuntos DISJUNTOS la cuenta no cambia: 1 pizza da 1 refresco', () => {
        // Aquí el refresco no es del pool de compradas, así que una pizza basta.
        const context = createMockOrderContext({
          items: [
            { id: 'i1', productId: 'pizza', categoryId: 'c1', quantity: 1, unitPrice: 150, total: 150, modifiers: [] },
            { id: 'i2', productId: 'refresco', categoryId: 'c2', quantity: 1, unitPrice: 30, total: 30, modifiers: [] },
          ],
          subtotal: 180,
        })

        expect(calculateDiscountAmount(bogo({ buyItemIds: ['pizza'], getItemIds: ['refresco'] }), context).amount).toBe(30)
      })

      it('conjuntos disjuntos: no se regalan más refrescos de los que hay', () => {
        const context = createMockOrderContext({
          items: [
            { id: 'i1', productId: 'pizza', categoryId: 'c1', quantity: 5, unitPrice: 150, total: 750, modifiers: [] },
            { id: 'i2', productId: 'refresco', categoryId: 'c2', quantity: 1, unitPrice: 30, total: 30, modifiers: [] },
          ],
          subtotal: 780,
        })

        expect(calculateDiscountAmount(bogo({ buyItemIds: ['pizza'], getItemIds: ['refresco'] }), context).amount).toBe(30)
      })

      it('sin filtros (todo el catálogo califica) los conjuntos se traslapan', () => {
        // buyItemIds/getItemIds vacíos = ambos pools son TODAS las líneas.
        const context = createMockOrderContext({
          items: [{ id: 'i1', productId: 'p1', categoryId: 'c1', quantity: 1, unitPrice: 80, total: 80, modifiers: [] }],
          subtotal: 80,
        })

        expect(calculateDiscountAmount(bogo(), context).amount).toBe(0)
      })
    })

    it('should return 0 when BOGO quantity not met', () => {
      const discount = createMockEngineDiscount({
        type: 'PERCENTAGE',
        scope: 'QUANTITY',
        buyQuantity: 3,
        getQuantity: 1,
        getDiscountPercent: 100,
      })
      const context = createMockOrderContext({
        items: [
          { id: 'item-1', productId: 'p1', categoryId: 'c1', quantity: 2, unitPrice: 10, total: 20, modifiers: [] }, // Only 2, need 3
        ],
        subtotal: 20,
      })

      const result = calculateDiscountAmount(discount, context)

      expect(result.amount).toBe(0)
    })
  })

  describe('B2 — a qué renglones aplicó (spec §4.1, D7; Codex r1 #4)', () => {
    it('2×1: guarda lo regalado POR ARTÍCULO', () => {
      const result = calculateDiscountAmount(
        createMockEngineDiscount({ type: 'PERCENTAGE', scope: 'QUANTITY', buyQuantity: 2, getQuantity: 1, getDiscountPercent: 100 }),
        createMockOrderContext({
          items: [
            { id: 'item-1', productId: 'p1', categoryId: 'c1', quantity: 1, unitPrice: 30, total: 30, modifiers: [] },
            { id: 'item-2', productId: 'p2', categoryId: 'c1', quantity: 1, unitPrice: 20, total: 20, modifiers: [] },
            { id: 'item-3', productId: 'p3', categoryId: 'c1', quantity: 1, unitPrice: 10, total: 10, modifiers: [] },
          ],
          subtotal: 60,
        }),
      )
      expect(result).toMatchObject({ amount: 10, alcance: 'DIRIGIDO', pesosPorRenglon: { 'item-3': 10 } })
    })
    it('categoría: DIRIGIDO con la base de cada renglón y su ámbito (P1 acotado)', () => {
      expect(
        calculateDiscountAmount(
          createMockEngineDiscount({ scope: 'CATEGORY', targetCategoryIds: ['category-1'], value: 10 }),
          createMockOrderContext(),
        ),
      ).toMatchObject({
        amount: 5,
        alcance: 'DIRIGIDO',
        pesosPorRenglon: { 'item-1': 50 },
        ambito: { productos: [], categorias: ['category-1'] },
      })
    })
    // Revisión de T5: `toEqual` (no `toMatchObject`) — un renglón de más o de menos en los pesos cambia a quién le toca.
    it('extras (MODIFIER): los pesos son lo de los extras elegidos de CADA renglón, ni más ni menos', () => {
      const result = calculateDiscountAmount(
        createMockEngineDiscount({ scope: 'MODIFIER', targetModifierIds: ['m1', 'm3'], value: 10 }),
        createMockOrderContext({
          items: [
            {
              id: 'item-1',
              productId: 'p1',
              categoryId: 'c1',
              quantity: 1,
              unitPrice: 50,
              total: 68,
              modifiers: [
                { id: 'm1', modifierGroupId: 'g1', price: 10 },
                { id: 'm2', modifierGroupId: 'g1', price: 5 },
                { id: 'm3', modifierGroupId: 'g2', price: 3 },
              ],
            },
            {
              id: 'item-2',
              productId: 'p2',
              categoryId: 'c1',
              quantity: 1,
              unitPrice: 40,
              total: 50,
              modifiers: [{ id: 'm1', modifierGroupId: 'g1', price: 10 }],
            },
            { id: 'item-3', productId: 'p3', categoryId: 'c1', quantity: 1, unitPrice: 20, total: 20, modifiers: [] },
          ],
          subtotal: 138,
        }),
      )
      expect(result.amount).toBe(2.3) // 10 % de (13 + 10)
      expect(result.alcance).toBe('DIRIGIDO')
      expect(result.pesosPorRenglon).toEqual({ 'item-1': 13, 'item-2': 10 })
    })
    it('artículo (ITEM): los pesos son el total de cada renglón del producto, y sólo de ésos', () => {
      const result = calculateDiscountAmount(
        createMockEngineDiscount({ scope: 'ITEM', targetItemIds: ['product-1'], type: 'FIXED_AMOUNT', value: 5 }),
        createMockOrderContext({
          items: [
            { id: 'item-1', productId: 'product-1', categoryId: 'c1', quantity: 1, unitPrice: 50, total: 50, modifiers: [] },
            { id: 'item-2', productId: 'product-2', categoryId: 'c1', quantity: 1, unitPrice: 40, total: 40, modifiers: [] },
            { id: 'item-3', productId: 'product-1', categoryId: 'c1', quantity: 1, unitPrice: 30, total: 30, modifiers: [] },
          ],
          subtotal: 120,
        }),
      )
      expect(result.amount).toBe(5)
      expect(result.pesosPorRenglon).toEqual({ 'item-1': 50, 'item-3': 30 })
    })
    it('artículo %: su ámbito son los productos; un fijo, un 2×1 o un % de extras no llevan ámbito', () => {
      expect(
        calculateDiscountAmount(
          createMockEngineDiscount({ scope: 'ITEM', targetItemIds: ['product-1'], value: 10, maxDiscountAmount: 3 }),
          createMockOrderContext(),
        ),
      ).toMatchObject({ ambito: { productos: ['product-1'], categorias: [] }, tope: 3 })
      expect(
        calculateDiscountAmount(createMockEngineDiscount({ scope: 'ORDER', value: 10, maxDiscountAmount: 12 }), createMockOrderContext())
          .tope,
      ).toBe(12)
      expect(
        calculateDiscountAmount(
          createMockEngineDiscount({ scope: 'CATEGORY', targetCategoryIds: ['category-1'], type: 'FIXED_AMOUNT', value: 5 }),
          createMockOrderContext(),
        ).ambito,
      ).toBeNull()
      expect(
        calculateDiscountAmount(
          createMockEngineDiscount({ scope: 'MODIFIER', targetModifierIds: ['m1'], value: 10 }),
          createMockOrderContext(),
        ).ambito,
      ).toBeNull()
    })
    it('orden sin promociones: CUENTA sin base (toda la cuenta)', () => {
      expect(calculateDiscountAmount(createMockEngineDiscount({ scope: 'ORDER', value: 10 }), createMockOrderContext())).toMatchObject({
        amount: 10,
        alcance: 'CUENTA',
        idsBase: null,
      })
    })
    it('🔴 C1: orden CON promoción: la base exacta es la que usó el evaluador (sin promociones)', () => {
      const result = calculateDiscountAmount(
        createMockEngineDiscount({ scope: 'ORDER', value: 10 }),
        createMockOrderContext({
          items: [
            { id: 'cafe', productId: 'p1', categoryId: 'c1', quantity: 1, unitPrice: 100, total: 100, modifiers: [] },
            {
              id: 'combo',
              productId: 'p2',
              categoryId: 'c1',
              quantity: 1,
              unitPrice: 90,
              total: 90,
              orderPromotionId: 'op',
              modifiers: [],
            },
          ],
          subtotal: 290,
        }),
      )
      expect(result).toMatchObject({ amount: 10, alcance: 'CUENTA', idsBase: ['cafe'] })
    })
    // Ruling (progress.md): la rama 2×1 devuelve los cinco campos (B2b consume `pesosPorRenglon`).
    it('2×1: los cinco campos, sin base ni ámbito; su tope viaja', () => {
      expect(
        calculateDiscountAmount(
          createMockEngineDiscount({ scope: 'QUANTITY', buyQuantity: 1, getQuantity: 1, getDiscountPercent: 100, maxDiscountAmount: 7 }),
          createMockOrderContext(),
        ),
      ).toMatchObject({ amount: 7, alcance: 'DIRIGIDO', pesosPorRenglon: { 'item-1': 25 }, idsBase: null, ambito: null, tope: 7 })
    })
    // Codex r1 (corrige el ruling anterior): un tope que no es nulo cuenta, incluido 0 — el importe ya salía en 0 al aplicar;
    // ahora el tope 0 viaja en el reparto y el recálculo también lo respeta.
    it('🔴 R6: un % sin tope no lleva tope; con tope 0 lleva tope 0 (importe 0, como hoy); un fijo no lleva', () => {
      expect(calculateDiscountAmount(createMockEngineDiscount({ scope: 'ORDER', value: 10 }), createMockOrderContext()).tope).toBeNull()
      const conTopeCero = calculateDiscountAmount(
        createMockEngineDiscount({ scope: 'ORDER', value: 10, maxDiscountAmount: 0 }),
        createMockOrderContext(),
      )
      expect({ amount: conTopeCero.amount, tope: conTopeCero.tope }).toEqual({ amount: 0, tope: 0 })
      expect(
        calculateDiscountAmount(
          createMockEngineDiscount({ scope: 'ORDER', type: 'FIXED_AMOUNT', value: 5, maxDiscountAmount: 3 }),
          createMockOrderContext(),
        ).tope,
      ).toBeNull()
    })
  })

  describe('D16 — el descuento sólo baja el impuesto que de verdad se cobró aparte (spec §4.8)', () => {
    const conImpuesto = (contratoDePrecio: string | undefined) =>
      createMockOrderContext({
        contratoDePrecio,
        items: [
          {
            id: 'item-1',
            productId: 'product-1',
            categoryId: 'category-1',
            quantity: 2,
            unitPrice: 25,
            total: 50,
            taxAmount: 8,
            modifiers: [],
          },
          {
            id: 'item-2',
            productId: 'product-2',
            categoryId: 'category-2',
            quantity: 1,
            unitPrice: 50,
            total: 50,
            taxAmount: 8,
            modifiers: [],
          },
        ],
      })

    it.each([['IVA_INCLUIDO'], ['DESCONOCIDO'], [undefined]])('🔴 %s ⇒ taxReduction 0; el importe comercial no cambia', contrato => {
      const result = calculateDiscountAmount(
        createMockEngineDiscount({ scope: 'ORDER', value: 10, applyBeforeTax: true }),
        conImpuesto(contrato),
      )
      expect(result).toMatchObject({ amount: 10, taxReduction: 0, reduceImpuesto: true })
    })
    // Preflight R-1: hoy pasa (10 × 0.16 = 1.60); cae con el sabotaje «reducción siempre 0». El rojo lo dan el 2×1 y la cabecera.
    it('control — IVA_APARTE de cuenta: lo cobrado en cada renglón por su parte (0.80 + 0.80)', () => {
      expect(calculateDiscountAmount(createMockEngineDiscount({ scope: 'ORDER', value: 10 }), conImpuesto('IVA_APARTE'))).toMatchObject({
        amount: 10,
        taxReduction: 1.6,
      })
    })
    // Preflight R-1: hoy pasa (5 × 0.16 = 0.80); cae con el sabotaje «reducción siempre 0».
    it('control — IVA_APARTE de categoría: sólo el renglón del alcance (5 × 8/50 = 0.80)', () => {
      expect(
        calculateDiscountAmount(
          createMockEngineDiscount({ scope: 'CATEGORY', targetCategoryIds: ['category-1'], value: 10 }),
          conImpuesto('IVA_APARTE'),
        ),
      ).toMatchObject({ amount: 5, taxReduction: 0.8 })
    })
    it('🔴 IVA_APARTE 2×1 con tasas distintas: el impuesto de lo regalado en cada renglón ($1.60)', () => {
      const result = calculateDiscountAmount(
        createMockEngineDiscount({ scope: 'QUANTITY', buyQuantity: 1, getQuantity: 1, getDiscountPercent: 100 }),
        createMockOrderContext({
          contratoDePrecio: 'IVA_APARTE',
          items: [
            { id: 'A', productId: 'pA', categoryId: 'c1', quantity: 1, unitPrice: 10, total: 10, taxAmount: 1.6, modifiers: [] },
            { id: 'B', productId: 'pB', categoryId: 'c1', quantity: 3, unitPrice: 20, total: 60, taxAmount: 0, modifiers: [] },
          ],
          subtotal: 70,
        }),
      )
      expect(result).toMatchObject({ amount: 30, pesosPorRenglon: { A: 10, B: 20 }, taxReduction: 1.6 })
    })
    it('IVA_APARTE con la cabecera en impuesto 0 (cuenta separada) ⇒ 0', () => {
      expect(
        calculateDiscountAmount(createMockEngineDiscount({ scope: 'ORDER', value: 10 }), { ...conImpuesto('IVA_APARTE'), taxAmount: 0 })
          .taxReduction,
      ).toBe(0)
    })
    it('applyBeforeTax = false ⇒ 0 aunque haya impuesto aparte (como hoy)', () => {
      expect(
        calculateDiscountAmount(createMockEngineDiscount({ scope: 'ORDER', value: 10, applyBeforeTax: false }), conImpuesto('IVA_APARTE')),
      ).toMatchObject({
        taxReduction: 0,
        reduceImpuesto: false,
      })
    })
    it('control — Codex r3 V2: el resultado final CONSERVA el ámbito y el tope que puso B2 (son opcionales: el compilador no avisa)', () => {
      expect(
        calculateDiscountAmount(
          createMockEngineDiscount({ scope: 'ITEM', targetItemIds: ['product-1'], value: 10, maxDiscountAmount: 3 }),
          conImpuesto('IVA_APARTE'),
        ),
      ).toMatchObject({ alcance: 'DIRIGIDO', ambito: { productos: ['product-1'], categorias: [] }, tope: 3, reduceImpuesto: true })
      expect(
        calculateDiscountAmount(createMockEngineDiscount({ scope: 'ORDER', value: 10, maxDiscountAmount: 12 }), conImpuesto('IVA_APARTE')),
      ).toMatchObject({
        alcance: 'CUENTA',
        tope: 12,
      })
      expect(
        calculateDiscountAmount(
          createMockEngineDiscount({ scope: 'CATEGORY', targetCategoryIds: ['category-1'], value: 10 }),
          conImpuesto('IVA_APARTE'),
        ).ambito,
      ).toEqual({
        productos: [],
        categorias: ['category-1'],
      })
    })
  })

  // ==========================================
  // AUTOMATIC DISCOUNT APPLICATION
  // ==========================================

  describe('evaluateAutomaticDiscounts', () => {
    it('should return applicable automatic discounts', async () => {
      const mockOrder = {
        id: 'order-123',
        venueId: 'venue-123',
        customerId: null,
        subtotal: new Decimal(100),
        items: [
          {
            id: 'item-1',
            productId: 'p1',
            quantity: 2,
            unitPrice: new Decimal(50),
            total: new Decimal(100),
            product: { id: 'p1', categoryId: 'c1', taxRate: new Decimal(0.16) },
            modifiers: [],
          },
        ],
        orderDiscounts: [],
      }

      prismaMock.order.findUnique.mockResolvedValue(mockOrder)
      prismaMock.discount.findMany.mockResolvedValue([createMockDbDiscount({ id: 'd1', isAutomatic: true })])

      const result = await evaluateAutomaticDiscounts('order-123')

      expect(result).toHaveLength(1)
      expect(result[0].discountId).toBe('d1')
      expect(result[0].amount).toBe(10) // 10% of 100
    })

    // hz:a9657299:D2: «50 % en leches» sobre 2 cafés con leche bajaba una sola leche. Cuántas veces se cobró el extra lo dice el renglón.
    describe('un descuento dirigido a un extra cuenta lo que el renglón cobró por él', () => {
      const leche = (price: number, quantity = 1, id: string | null = 'leche') => ({
        price: new Decimal(price),
        quantity,
        modifier: id ? { id, groupId: 'leches' } : null,
      })
      const evaluar = async (renglon: Record<string, any>, regla: Record<string, any> = {}) => {
        prismaMock.order.findUnique.mockResolvedValue({
          id: 'order-123',
          venueId: 'venue-123',
          customerId: null,
          subtotal: new Decimal(renglon.total),
          items: [
            {
              id: 'item-1',
              productId: 'p1',
              originSystem: 'AVOQADO',
              unitPrice: new Decimal(15),
              product: { id: 'p1', categoryId: 'c1', taxRate: new Decimal(0.16) },
              ...renglon,
              total: new Decimal(renglon.total),
            },
          ],
          orderDiscounts: [],
        } as any)
        prismaMock.discount.findMany.mockResolvedValue([
          createMockDbDiscount({ value: new Decimal(50), scope: 'MODIFIER', targetModifierIds: ['leche'], ...regla }),
        ])
        const [r] = await evaluateAutomaticDiscounts('order-123')
        return { baja: r?.amount, pesos: r?.pesosPorRenglon }
      }
      const porGrupo = { scope: 'MODIFIER_GROUP', targetModifierIds: [], targetModifierGroupIds: ['leches'] }

      it.each([
        ['1 pieza', { quantity: 1, total: 30, modifiers: [leche(15)] }, {}, 7.5, 15],
        ['2 piezas', { quantity: 2, total: 60, modifiers: [leche(15)] }, {}, 15, 30],
        ['2 piezas, por grupo', { quantity: 2, total: 80, modifiers: [leche(15), leche(10, 1, 'coco')] }, porGrupo, 25, 50],
        ['el extra guardado con cantidad 2, en 2 piezas', { quantity: 2, total: 90, modifiers: [leche(15, 2)] }, {}, 30, 60],
        // El extra borrado del menú no lleva descuento, pero sí cuenta para saber que el renglón se cobró por pieza.
        ['junto a un extra ya borrado', { quantity: 2, total: 70, modifiers: [leche(15), leche(5, 1, null)] }, {}, 15, 30],
        ['delivery: por renglón', { quantity: 2, total: 60, originSystem: 'DELIVERY_PLATFORM', modifiers: [leche(15)] }, {}, 7.5, 15],
        ['reserva: por renglón', { quantity: 2, total: 60, modifiers: [leche(30)] }, {}, 15, 30],
        ['por peso', { quantity: 1, weightQuantity: new Decimal(0.5), total: 22.5, modifiers: [leche(15)] }, {}, 7.5, 15],
      ])('%s', async (_caso, renglon, regla, baja, cobrado) => {
        expect(await evaluar(renglon, regla)).toEqual({ baja, pesos: { 'item-1': cobrado } })
      })
    })

    describe('hz:a5bfc2b4:D1: en un 2×1, lo que pagó un paquete cuenta como comprado y nunca es lo regalado', () => {
      type Renglon = { externalId: string | null; sequence: number; quantity: number; unitPrice: number }
      const evaluar = async (externalId: string | null, renglones: Renglon[]) => {
        const items = renglones.map((r, i) => ({
          ...r,
          id: `item-${i}`,
          productId: 'shake',
          unitPrice: new Decimal(r.unitPrice),
          total: new Decimal(r.unitPrice * r.quantity),
          product: { id: 'shake', categoryId: 'c1', taxRate: new Decimal(0.16) },
          modifiers: [],
        }))
        prismaMock.order.findUnique.mockResolvedValue({
          id: 'order-123',
          venueId: 'venue-123',
          customerId: null,
          externalId,
          subtotal: new Decimal(renglones.reduce((s, r) => s + r.unitPrice * r.quantity, 0)),
          items,
          orderDiscounts: [],
        } as any)
        prismaMock.discount.findMany.mockResolvedValue([
          createMockDbDiscount({ scope: 'QUANTITY', buyQuantity: 1, getQuantity: 1, getDiscountPercent: new Decimal(100) }),
        ])
        const [r] = await evaluateAutomaticDiscounts('order-123')
        return { baja: r?.amount ?? 0, pesos: r?.pesosPorRenglon ?? {} }
      }
      const enCero = (externalId: string | null, quantity = 1): Renglon => ({ externalId, sequence: 0, quantity, unitPrice: 0 })
      const de95 = (externalId: string | null, quantity = 1): Renglon => ({ externalId, sequence: 0, quantity, unitPrice: 95 })

      it.each([
        ['1 cubierto y 1 pagado: regala el pagado', 1, 1, 95],
        ['2 y 2: regala los dos pagados', 2, 2, 190],
        ['1 y 2: regala uno', 1, 2, 95],
        ['3 cubiertos y 1 pagado: nunca más de los que paga', 3, 1, 95],
      ])('%s', async (_caso, cubiertos, pagados, baja) => {
        expect(await evaluar('web-1', [enCero('web-1-0p', cubiertos), de95('web-1-0', pagados)])).toEqual({
          baja,
          pesos: { 'item-1': baja },
        })
      })

      it('todo cubierto: nada que regalar', async () => {
        expect((await evaluar('web-1', [enCero('web-1-0p', 2)])).baja).toBe(0)
      })

      it.each([
        ['de la caja', null, null],
        ['de un pedido en línea, sin paquete', 'web-1', 'web-1-0'],
        ['con la marca de otra cuenta', 'web-1', 'web-2-0p'],
      ])('un producto normal de $0 sigue siendo el más barato, el que se regala · %s', async (_caso, cuenta, renglon) => {
        expect((await evaluar(cuenta, [enCero(renglon), de95(null)])).baja).toBe(0)
      })
    })

    it('should throw NotFoundError for non-existent order', async () => {
      prismaMock.order.findUnique.mockResolvedValue(null)

      await expect(evaluateAutomaticDiscounts('nonexistent')).rejects.toThrow(NotFoundError)
    })

    // hz:a3cf9914:D22: la CAJERA elige en la TPV el descuento asignado ($20, mínimo $500) en una cuenta de $200: antes salía aplicado.
    it('D22: el asignado no se evalúa bajo su compra mínima, ni elegido a mano; sí al llegar', async () => {
      const vip = createMockDbDiscount({
        id: 'd-vip',
        type: 'FIXED_AMOUNT',
        value: new Decimal(20),
        isAutomatic: false,
        minPurchaseAmount: new Decimal(500),
      })
      const orden = (subtotal: number) => ({
        id: 'order-123',
        venueId: 'venue-123',
        customerId: 'customer-123',
        subtotal: new Decimal(subtotal),
        items: [
          {
            id: 'item-1',
            productId: 'p1',
            quantity: 1,
            unitPrice: new Decimal(subtotal),
            total: new Decimal(subtotal),
            product: { id: 'p1', categoryId: 'c1', taxRate: new Decimal(0.16) },
            modifiers: [],
          },
        ],
        orderDiscounts: [],
      })
      // Activo en el catálogo del negocio (lo lee `getEligibleDiscounts`) Y asignado a la clienta (`getCustomerDiscounts`).
      prismaMock.discount.findMany.mockResolvedValue([vip])
      prismaMock.customerDiscount.findMany.mockResolvedValue([
        {
          id: 'cd-1',
          customerId: 'customer-123',
          discountId: 'd-vip',
          active: true,
          validFrom: null,
          validUntil: null,
          maxUses: null,
          usageCount: 0,
          discount: vip,
        },
      ])

      prismaMock.order.findUnique.mockResolvedValue(orden(200))
      expect(await evaluateAutomaticDiscounts('order-123')).toEqual([])
      expect(await evaluateAutomaticDiscounts('order-123', 'd-vip')).toEqual([])

      prismaMock.order.findUnique.mockResolvedValue(orden(600))
      expect((await evaluateAutomaticDiscounts('order-123', 'd-vip')).map(d => [d.discountId, d.amount])).toEqual([['d-vip', 20]])
    })

    // hz:b269897f:D16: la CAJERA de la TPV ya puso $100 de otro descuento a una cuenta de $500; uno de $50 con mínimo $500 se medía
    // contra los $500 del subtotal y entraba, mientras Mesas del POS lo rechaza («la cuenta va en $400.00»). Base: lo que queda.
    it('D16: el mínimo se mide contra lo que queda tras los descuentos ya puestos, como Mesas', async () => {
      prismaMock.discount.findMany.mockResolvedValue([
        createMockDbDiscount({
          id: 'd-min',
          type: 'FIXED_AMOUNT',
          value: new Decimal(50),
          isAutomatic: false,
          minPurchaseAmount: new Decimal(500),
        }),
      ])
      prismaMock.customerDiscount.findMany.mockResolvedValue([])
      const orden = (subtotal: number, yaDescontado: number) => ({
        id: 'order-123',
        venueId: 'venue-123',
        customerId: null,
        subtotal: new Decimal(subtotal),
        discountAmount: new Decimal(yaDescontado),
        items: [
          {
            id: 'item-1',
            productId: 'p1',
            quantity: 1,
            unitPrice: new Decimal(subtotal),
            total: new Decimal(subtotal),
            product: { id: 'p1', categoryId: 'c1', taxRate: new Decimal(0.16) },
            modifiers: [],
          },
        ],
        orderDiscounts:
          yaDescontado > 0
            ? [
                {
                  id: 'od-1',
                  discountId: null,
                  type: 'FIXED_AMOUNT',
                  value: new Decimal(yaDescontado),
                  amount: new Decimal(yaDescontado),
                  isAutomatic: false,
                },
              ]
            : [],
      })

      prismaMock.order.findUnique.mockResolvedValue(orden(500, 100)) // quedan $400
      expect(await evaluateAutomaticDiscounts('order-123', 'd-min')).toEqual([])

      prismaMock.order.findUnique.mockResolvedValue(orden(600, 100)) // quedan $500: justo llega
      expect((await evaluateAutomaticDiscounts('order-123', 'd-min')).map(d => [d.discountId, d.amount])).toEqual([['d-min', 50]])

      prismaMock.order.findUnique.mockResolvedValue(orden(500, 0)) // regresión: sin otro descuento, $500 llega
      expect((await evaluateAutomaticDiscounts('order-123', 'd-min')).map(d => d.discountId)).toEqual(['d-min'])
    })

    // hz:b269897f:D16 (Codex r1 #1): la cabecera NO es la medida. Un 10 % de cuenta guardado en $10 sobre $500 (el motor suma sin
    // re-derivar) deja la cabecera en $490, pero Mesas lo recalcula a $50 y mide $450: con mínimo $480 la TPV debe decir lo mismo.
    it('D16: mide con el % re-derivado como Mesas, no con la cabecera', async () => {
      prismaMock.discount.findMany.mockResolvedValue([
        createMockDbDiscount({
          id: 'd-480',
          type: 'FIXED_AMOUNT',
          value: new Decimal(20),
          isAutomatic: false,
          minPurchaseAmount: new Decimal(480),
        }),
      ])
      prismaMock.customerDiscount.findMany.mockResolvedValue([])
      const renglon = {
        id: 'item-1',
        productId: 'p1',
        quantity: 1,
        unitPrice: new Decimal(500),
        total: new Decimal(500),
        product: { id: 'p1', categoryId: 'c1', taxRate: new Decimal(0.16) },
        modifiers: [],
      }
      const porcentaje = {
        id: 'od-pct',
        discountId: 'd-pct',
        type: 'PERCENTAGE',
        value: new Decimal(10),
        amount: new Decimal(10),
        isAutomatic: false,
        reparto: { v: 1, alcance: 'CUENTA', conPromociones: false },
      }
      prismaMock.order.findUnique.mockResolvedValue({
        id: 'order-123',
        venueId: 'venue-123',
        customerId: null,
        subtotal: new Decimal(500),
        discountAmount: new Decimal(10), // la cabecera dice $490
        items: [renglon],
        orderDiscounts: [porcentaje],
      })
      expect(await evaluateAutomaticDiscounts('order-123', 'd-480')).toEqual([])
    })

    it('D16 (Codex r2 #1): cuenta el descuento viejo que sólo vive en la cabecera, como Mesas', async () => {
      const conMinimo = createMockDbDiscount({
        id: 'd-500',
        type: 'FIXED_AMOUNT',
        value: new Decimal(50),
        isAutomatic: false,
        minPurchaseAmount: new Decimal(500),
      })
      prismaMock.discount.findMany.mockResolvedValue([conMinimo])
      prismaMock.customerDiscount.findMany.mockResolvedValue([])
      const renglon = {
        id: 'item-1',
        productId: 'p1',
        quantity: 1,
        unitPrice: new Decimal(500),
        total: new Decimal(500),
        product: { id: 'p1', categoryId: 'c1', taxRate: new Decimal(0.16) },
        modifiers: [],
      }
      const cuenta = (cabecera: number) => ({
        id: 'order-123',
        venueId: 'venue-123',
        customerId: null,
        subtotal: new Decimal(500),
        discountAmount: new Decimal(cabecera), // forma vieja: el descuento sin fila
        items: [renglon],
        orderDiscounts: [],
      })
      prismaMock.order.findUnique.mockResolvedValue(cuenta(100))
      expect(await evaluateAutomaticDiscounts('order-123', 'd-500')).toEqual([])
      // Control: sin el descuento viejo, sí entra.
      prismaMock.order.findUnique.mockResolvedValue(cuenta(0))
      expect((await evaluateAutomaticDiscounts('order-123', 'd-500')).map(d => d.discountId)).toEqual(['d-500'])
    })

    /**
     * 🔴 Audit max 2026-08-13: el guard anti doble-descuento de
     * calculateDiscountAmount filtra por `orderPromotionId`, pero ESTE mapeo
     * (el único constructor de OrderContext en producción) no lo copiaba — el
     * guard era código muerto y el 20% se calculaba sobre subtotal CON el
     * combo ($39.80 en vez de $20) mientras el unit test armado a mano pasaba.
     */
    it('🔴 el contexto de producción excluye las líneas de promoción del descuento automático', async () => {
      const mockOrder = {
        id: 'order-123',
        venueId: 'venue-123',
        customerId: null,
        subtotal: new Decimal(199), // $100 normales + $99 de combo
        items: [
          {
            id: 'item-1',
            productId: 'p1',
            quantity: 1,
            unitPrice: new Decimal(100),
            total: new Decimal(100),
            orderPromotionId: null,
            product: { id: 'p1', categoryId: 'c1', taxRate: new Decimal(0.16) },
            modifiers: [],
          },
          {
            id: 'item-promo',
            productId: 'p2',
            quantity: 1,
            unitPrice: new Decimal(99),
            total: new Decimal(99),
            orderPromotionId: 'op-1', // línea nacida de una promoción
            product: { id: 'p2', categoryId: 'c1', taxRate: new Decimal(0.16) },
            modifiers: [],
          },
        ],
        orderDiscounts: [],
      }

      prismaMock.order.findUnique.mockResolvedValue(mockOrder)
      prismaMock.discount.findMany.mockResolvedValue([createMockDbDiscount({ id: 'd1', isAutomatic: true })])

      const result = await evaluateAutomaticDiscounts('order-123')

      expect(result).toHaveLength(1)
      // 10% de los $100 elegibles — NUNCA de los $199 con el combo adentro.
      expect(result[0].amount).toBe(10)
    })

    /**
     * Regression — reproduced on hardware (NEXGO, 2026-08-06): applying ANY catalog
     * discount from the TPV picker always failed with "This discount cannot be
     * applied to this order".
     *
     * `applyPredefinedDiscount` calls this function to price the discount the WAITER
     * picked by hand. Without `forceDiscountId` the engine only returned discounts
     * flagged `isAutomatic`, so a hand-picked one was never in the list and the
     * caller always rejected. Nothing covered `applyPredefinedDiscount`, which is
     * why it survived.
     */
    it('prices a hand-picked NON-automatic discount only when it is forced', async () => {
      const mockOrder = {
        id: 'order-123',
        venueId: 'venue-123',
        customerId: null,
        subtotal: new Decimal(100),
        items: [],
        orderDiscounts: [],
      }
      const handPicked = createMockDbDiscount({ id: 'manual-1', isAutomatic: false })

      prismaMock.order.findUnique.mockResolvedValue(mockOrder)
      prismaMock.discount.findMany.mockResolvedValue([handPicked])

      // Without forcing: invisible — this is the bug the TPV hit on every attempt.
      const notForced = await evaluateAutomaticDiscounts('order-123')
      expect(notForced).toHaveLength(0)

      prismaMock.order.findUnique.mockResolvedValue(mockOrder)
      prismaMock.discount.findMany.mockResolvedValue([handPicked])

      // Forced: priced normally.
      const forced = await evaluateAutomaticDiscounts('order-123', 'manual-1')
      expect(forced).toHaveLength(1)
      expect(forced[0].discountId).toBe('manual-1')
    })

    it('forcing an id that is NOT eligible still yields nothing', async () => {
      const mockOrder = {
        id: 'order-123',
        venueId: 'venue-123',
        customerId: null,
        subtotal: new Decimal(100),
        items: [],
        orderDiscounts: [],
      }

      prismaMock.order.findUnique.mockResolvedValue(mockOrder)
      prismaMock.discount.findMany.mockResolvedValue([]) // eligibility filtered it out

      const result = await evaluateAutomaticDiscounts('order-123', 'does-not-qualify')

      // forceDiscountId lifts ONLY the isAutomatic filter — it is not a bypass.
      expect(result).toHaveLength(0)
    })

    it('should skip already applied discounts', async () => {
      const mockOrder = {
        id: 'order-123',
        venueId: 'venue-123',
        customerId: null,
        subtotal: new Decimal(100),
        items: [],
        orderDiscounts: [{ discountId: 'd1', amount: new Decimal(10), isAutomatic: true }], // Already applied
      }

      prismaMock.order.findUnique.mockResolvedValue(mockOrder)
      prismaMock.discount.findMany.mockResolvedValue([createMockDbDiscount({ id: 'd1', isAutomatic: true })])

      const result = await evaluateAutomaticDiscounts('order-123')

      expect(result).toHaveLength(0)
    })

    /**
     * S9 · Codex r1 P1 (regresión): la anulación de un folio convierte su descuento limitado en cortesía SIN `discountId` y devuelve su
     * uso. El motor ya no lo reconocía como aplicado y una cuenta revivida de $219 terminaba con DOS rebajas de $85. Ruling del
     * controlador: una cuenta con esa cortesía conserva el precio que vio la clienta; sólo entra lo que el personal elige a mano.
     */
    describe('S9: una cuenta con la cortesía de un folio anulado conserva su precio', () => {
      const MOTIVO = 'Beneficio regresado a la clienta al anular el folio'
      const folioRevivido = (compReason = MOTIVO) => ({
        id: 'order-123',
        venueId: 'venue-123',
        customerId: 'customer-123',
        subtotal: new Decimal(219),
        items: [],
        orderDiscounts: [{ discountId: null, amount: new Decimal(85), isAutomatic: true, isComp: true, compReason }],
      })
      const limitado = createMockDbDiscount({ id: 'd-limitado', type: 'FIXED_AMOUNT', value: new Decimal(85), maxTotalUses: 1 })
      const deLaClienta = {
        id: 'cd-1',
        customerId: 'customer-123',
        discountId: 'd-clienta',
        active: true,
        validFrom: null,
        validUntil: null,
        maxUses: null,
        usageCount: 0,
        discount: createMockDbDiscount({ id: 'd-clienta', isAutomatic: false }),
      }

      it('no recibe descuentos automáticos ni los asignados a la clienta (el caso de Codex: sigue con UNA rebaja)', async () => {
        prismaMock.order.findUnique.mockResolvedValue(folioRevivido())
        prismaMock.discount.findMany.mockResolvedValue([limitado])
        prismaMock.customerDiscount.findMany.mockResolvedValue([deLaClienta])

        await expect(evaluateAutomaticDiscounts('order-123')).resolves.toEqual([])
      })

      it('el que el personal elige a mano (forceDiscountId) sí se evalúa: es una decisión en caja', async () => {
        prismaMock.order.findUnique.mockResolvedValue(folioRevivido())
        prismaMock.discount.findMany.mockResolvedValue([limitado])
        prismaMock.customerDiscount.findMany.mockResolvedValue([deLaClienta])

        const r = await evaluateAutomaticDiscounts('order-123', 'd-limitado')

        expect(r.map(d => d.discountId)).toEqual(['d-limitado'])
      })

      it('regresión: una cortesía a mano con otro motivo no frena los automáticos (como hoy)', async () => {
        prismaMock.order.findUnique.mockResolvedValue(folioRevivido('Cortesía de la casa'))
        prismaMock.discount.findMany.mockResolvedValue([limitado])
        prismaMock.customerDiscount.findMany.mockResolvedValue([])

        const r = await evaluateAutomaticDiscounts('order-123')

        expect(r.map(d => d.discountId)).toEqual(['d-limitado'])
      })
    })

    it('should respect stacking rules (non-stackable blocks others)', async () => {
      const mockOrder = {
        id: 'order-123',
        venueId: 'venue-123',
        customerId: null,
        subtotal: new Decimal(100),
        items: [],
        orderDiscounts: [],
      }

      prismaMock.order.findUnique.mockResolvedValue(mockOrder)
      prismaMock.discount.findMany.mockResolvedValue([
        createMockDbDiscount({ id: 'd1', isAutomatic: true, isStackable: false, priority: 10 }),
        createMockDbDiscount({ id: 'd2', isAutomatic: true, isStackable: false, priority: 5 }),
      ])

      const result = await evaluateAutomaticDiscounts('order-123')

      // Only highest priority non-stackable should apply
      expect(result).toHaveLength(1)
      expect(result[0].discountId).toBe('d1')
    })
  })

  describe('applyDiscountToOrder', () => {
    // The writer re-evaluates under its Order lock, so each case seeds the catalog rule its calculation came from.
    it('should apply discount and update order totals', async () => {
      const mockOrder = {
        id: 'order-123',
        venueId: 'venue-123',
        customerId: null,
        subtotal: new Decimal(100),
        taxAmount: new Decimal(16),
        discountAmount: new Decimal(0),
        tipAmount: new Decimal(0),
        total: new Decimal(116),
        paidAmount: new Decimal(0),
        items: [],
        orderDiscounts: [],
      }
      prismaMock.discount.findMany.mockResolvedValue([createMockDbDiscount({ id: 'd1', name: 'Test Discount' })])

      const discount = {
        discountId: 'd1',
        name: 'Test Discount',
        type: 'PERCENTAGE' as DiscountType,
        value: 10,
        amount: 10,
        taxReduction: 1.6,
        applicableItems: ['item-1'],
        isAutomatic: true,
        requiresApproval: false,
      }

      prismaMock.$transaction.mockImplementation(async (callback: (tx: typeof prismaMock) => Promise<any>) => callback(prismaMock))
      prismaMock.order.findUnique.mockResolvedValue(mockOrder)
      prismaMock.orderDiscount.create.mockResolvedValue({ id: 'od-1', ...discount })
      prismaMock.order.update.mockResolvedValue(mockOrder)
      prismaMock.discount.update.mockResolvedValue({})

      const result = await applyDiscountToOrder('order-123', discount)

      expect(result.success).toBe(true)
      expect(result.amount).toBe(10)
      expect(prismaMock.orderDiscount.create).toHaveBeenCalled()
      expect(prismaMock.discount.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { currentUses: { increment: 1 } },
        }),
      )
    })

    it('should return error for already applied discount', async () => {
      const mockOrder = {
        id: 'order-123',
        venueId: 'venue-123',
        total: new Decimal(100),
        orderDiscounts: [{ discountId: 'd1' }], // Already applied
      }

      prismaMock.$transaction.mockImplementation(async (callback: (tx: typeof prismaMock) => Promise<any>) => callback(prismaMock))
      prismaMock.order.findUnique.mockResolvedValue(mockOrder)

      const discount = {
        discountId: 'd1',
        name: 'Test',
        type: 'PERCENTAGE' as DiscountType,
        value: 10,
        amount: 10,
        taxReduction: 0,
        applicableItems: [],
        isAutomatic: true,
        requiresApproval: false,
      }

      const result = await applyDiscountToOrder('order-123', discount)

      expect(result.success).toBe(false)
      expect(result.error).toBe('Este descuento ya está en la cuenta')
    })

    it('should require authorization for approval-required discounts', async () => {
      const mockOrder = {
        id: 'order-123',
        venueId: 'venue-123',
        customerId: null,
        subtotal: new Decimal(100),
        total: new Decimal(100),
        items: [],
        orderDiscounts: [],
      }

      prismaMock.$transaction.mockImplementation(async (callback: (tx: typeof prismaMock) => Promise<any>) => callback(prismaMock))
      prismaMock.order.findUnique.mockResolvedValue(mockOrder)
      prismaMock.discount.findMany.mockResolvedValue([
        createMockDbDiscount({ id: 'd1', name: 'Diez', type: 'PERCENTAGE', value: new Decimal(10), requiresApproval: true }),
      ])

      const discount = {
        discountId: 'd1',
        name: 'Diez',
        type: 'PERCENTAGE' as DiscountType,
        value: 10,
        amount: 10,
        taxReduction: 0,
        applicableItems: [],
        isAutomatic: false,
        requiresApproval: true, // Requires approval
      }

      // D2: un % que pide aprobación no tiene aprobador todavía: se rechaza aunque llegue uno.
      const result = await applyDiscountToOrder('order-123', discount, 'staff-1', 'manager-1')

      expect(result.success).toBe(false)
      expect(result.error).toBe('Este descuento requiere aprobación: no se puede aplicar desde la terminal')
    })

    it('should apply with authorization when provided', async () => {
      const mockOrder = {
        id: 'order-123',
        venueId: 'venue-123',
        customerId: null,
        subtotal: new Decimal(100),
        taxAmount: new Decimal(16),
        discountAmount: new Decimal(0),
        tipAmount: new Decimal(0),
        total: new Decimal(116),
        paidAmount: new Decimal(0),
        items: [],
        orderDiscounts: [],
      }

      prismaMock.$transaction.mockImplementation(async (callback: (tx: typeof prismaMock) => Promise<any>) => callback(prismaMock))
      prismaMock.order.findUnique.mockResolvedValue(mockOrder)
      prismaMock.discount.findMany.mockResolvedValue([
        createMockDbDiscount({ id: 'd1', name: 'Comp', type: 'COMP', value: new Decimal(100), requiresApproval: true }),
      ])
      prismaMock.orderDiscount.create.mockResolvedValue({ id: 'od-1' })
      prismaMock.order.update.mockResolvedValue(mockOrder)
      prismaMock.discount.update.mockResolvedValue({})

      const discount = {
        discountId: 'd1',
        name: 'Comp',
        type: 'COMP' as DiscountType,
        value: 100,
        amount: 100,
        taxReduction: 0,
        applicableItems: [],
        isAutomatic: false,
        requiresApproval: true,
      }

      const result = await applyDiscountToOrder('order-123', discount, 'staff-1', 'manager-1', undefined, true) // With authorization (+ D1: permiso de cortesía)

      expect(result.success).toBe(true)
    })
  })

  describe('removeDiscountFromOrder', () => {
    it('should remove discount and restore order totals', async () => {
      const mockOrderDiscount = {
        id: 'od-1',
        orderId: 'order-123',
        discountId: 'd1',
        amount: new Decimal(10),
        taxReduction: new Decimal(1.6),
        name: 'Test Discount',
      }
      const mockOrder = {
        id: 'order-123',
        venueId: 'venue-123',
        subtotal: new Decimal(100),
        taxAmount: new Decimal(14.4), // After discount
        discountAmount: new Decimal(10),
        tipAmount: new Decimal(0),
        total: new Decimal(104.4),
        paidAmount: new Decimal(0),
      }

      prismaMock.$transaction.mockImplementation(async (callback: (tx: typeof prismaMock) => Promise<any>) => callback(prismaMock))
      prismaMock.orderDiscount.findFirst.mockResolvedValue(mockOrderDiscount)
      prismaMock.order.findUnique.mockResolvedValue(mockOrder)
      prismaMock.orderDiscount.delete.mockResolvedValue(mockOrderDiscount)
      prismaMock.order.update.mockResolvedValue(mockOrder)
      prismaMock.discount.update.mockResolvedValue({})

      const result = await removeDiscountFromOrder('order-123', 'od-1')

      expect(result.success).toBe(true)
      expect(result.amount).toBe(10)
      // hz:e82938e1:D31 (nae1cfa6 #1): devuelve el uso sin bajar nunca de 0 (antes un `decrement` sin piso podía dejar −1).
      expect(prismaMock.discount.updateMany).toHaveBeenCalledWith({
        where: { id: 'd1', venueId: 'venue-123', currentUses: { gt: 0 } },
        data: { currentUses: { decrement: 1 } },
      })
      expect(prismaMock.discount.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: { currentUses: { decrement: 1 } } }))
    })

    /**
     * 🔴 MONEY regression — reproduced on hardware (NEXGO, 2026-08-06).
     *
     * The old formula was `subtotal - discount + tax + tip`, silently dropping
     * `serviceChargeAmount`. Removing a discount from a check that ALSO carried a
     * service charge wiped the charge from the stored total and the customer
     * underpaid. Live repro: expected $35 -> $55, landed at $35.
     *
     * The pre-existing test above never caught it because its mock order has no
     * `serviceChargeAmount` field at all — the bug only shows when one is present.
     */
    it('keeps the service charge in the total when a discount is removed', async () => {
      const mockOrderDiscount = {
        id: 'od-1',
        orderId: 'order-123',
        discountId: null,
        amount: new Decimal(20),
        taxReduction: new Decimal(0),
        name: 'Descuento',
      }
      const mockOrder = {
        id: 'order-123',
        venueId: 'venue-123',
        subtotal: new Decimal(35),
        taxAmount: new Decimal(0),
        discountAmount: new Decimal(20),
        serviceChargeAmount: new Decimal(20), // <- the field the old formula ignored
        tipAmount: new Decimal(0),
        total: new Decimal(35),
        paidAmount: new Decimal(0),
      }

      prismaMock.$transaction.mockImplementation(async (callback: (tx: typeof prismaMock) => Promise<any>) => callback(prismaMock))
      prismaMock.orderDiscount.findFirst.mockResolvedValue(mockOrderDiscount)
      prismaMock.order.findUnique.mockResolvedValue(mockOrder)
      // El cargo de $20 de esta orden existe como FILA: las filas son la verdad del cargo,
      // y el snapshot de la orden es la copia derivada que este camino recalcula y persiste.
      prismaMock.orderServiceCharge.findMany.mockResolvedValue([
        { id: 'sc-1', orderId: mockOrder.id, name: 'Servicio', type: 'FIXED_AMOUNT', value: new Decimal(20), amount: new Decimal(20) },
      ])
      prismaMock.orderDiscount.delete.mockResolvedValue(mockOrderDiscount)
      prismaMock.order.update.mockResolvedValue(mockOrder)

      const result = await removeDiscountFromOrder('order-123', 'od-1')

      expect(result.success).toBe(true)
      // subtotal 35 - discount 0 + tax 0 + serviceCharge 20 + tip 0 = 55
      expect(prismaMock.order.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ total: 55 }) }))
      expect(result.newOrderTotal).toBe(55)
    })

    it('🔴 hz:2eb4740a:D14 · «Quitar» en la terminal uno que se puso solo: su producto se acuerda de cuál', async () => {
      const fila = filaDelAutomatico({
        orderId: 'order-123',
        itemId: 'cafe',
        decision: {
          entra: true,
          discountId: 'd1',
          name: 'Tardes',
          rebaja: { value: 20 },
          sinComprobar: null,
          rastro: { discountId: 'd1' },
        },
        pesos: 10,
      })
      const order = { id: 'order-123', venueId: 'venue-123', subtotal: 50, discountAmount: 10, taxAmount: 0, tipAmount: 0, total: 40 }
      prismaMock.$transaction.mockImplementation(async (callback: (tx: typeof prismaMock) => Promise<any>) => callback(prismaMock))
      prismaMock.orderDiscount.findFirst.mockResolvedValue({ id: 'od-1', ...fila } as any)
      prismaMock.order.findUnique.mockResolvedValue({ ...order, paidAmount: 0 } as any)

      expect(await removeDiscountFromOrder('order-123', 'od-1')).toMatchObject({ success: true })
      expect(prismaMock.orderItem.updateMany.mock.calls.map(([c]: any) => [c.where.id, c.data])).toEqual([
        ['cafe', { automaticosQuitados: { push: 'd1' } }],
      ])
    })

    it('should return error for non-existent discount', async () => {
      prismaMock.$transaction.mockImplementation(async (callback: (tx: typeof prismaMock) => Promise<any>) => callback(prismaMock))
      prismaMock.order.findUnique.mockResolvedValue({ id: 'order-123', venueId: 'venue-123' })
      prismaMock.orderDiscount.findFirst.mockResolvedValue(null)

      const result = await removeDiscountFromOrder('order-123', 'nonexistent')

      expect(result.success).toBe(false)
      expect(result.error).toBe('Ese descuento ya no está en la cuenta')
    })
  })

  // ==========================================
  // MANUAL DISCOUNT APPLICATION
  // ==========================================

  describe('applyManualDiscount', () => {
    it('should apply percentage manual discount', async () => {
      const mockOrder = {
        id: 'order-123',
        venueId: 'venue-123',
        subtotal: new Decimal(100),
        taxAmount: new Decimal(16),
        discountAmount: new Decimal(0),
        tipAmount: new Decimal(0),
        total: new Decimal(116),
        paidAmount: new Decimal(0),
      }

      prismaMock.$transaction.mockImplementation(async (callback: (tx: typeof prismaMock) => Promise<any>) => callback(prismaMock))
      prismaMock.order.findUnique.mockResolvedValue(mockOrder)
      prismaMock.orderDiscount.create.mockResolvedValue({ id: 'od-1', amount: new Decimal(15) })
      prismaMock.order.update.mockResolvedValue(mockOrder)

      const result = await applyManualDiscount('order-123', 'PERCENTAGE', 15, 'Employee discount', 'staff-1')

      expect(result.success).toBe(true)
      expect(result.amount).toBe(15) // 15% of 100
      expect(prismaMock.orderDiscount.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            isManual: true,
            // D28: el motivo del personal nunca es el nombre que lee el cliente.
            name: 'Descuento',
            reason: 'Employee discount',
          }),
        }),
      )

      // Codex r3: el texto que la TPV vieja pone sola al dejar vacía «Razón» no es un motivo.
      await applyManualDiscount('order-123', 'PERCENTAGE', 15, 'Descuento manual', 'staff-1')
      expect(prismaMock.orderDiscount.create).toHaveBeenLastCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ name: 'Descuento', reason: null }) }),
      )
    })

    it('should apply fixed amount manual discount', async () => {
      const mockOrder = {
        id: 'order-123',
        venueId: 'venue-123',
        subtotal: new Decimal(100),
        taxAmount: new Decimal(16),
        discountAmount: new Decimal(0),
        tipAmount: new Decimal(0),
        total: new Decimal(116),
        paidAmount: new Decimal(0),
      }

      prismaMock.$transaction.mockImplementation(async (callback: (tx: typeof prismaMock) => Promise<any>) => callback(prismaMock))
      prismaMock.order.findUnique.mockResolvedValue(mockOrder)
      prismaMock.orderDiscount.create.mockResolvedValue({ id: 'od-1' })
      prismaMock.order.update.mockResolvedValue(mockOrder)

      const result = await applyManualDiscount('order-123', 'FIXED_AMOUNT', 10, '$10 off', 'staff-1')

      expect(result.success).toBe(true)
      expect(result.amount).toBe(10)
    })

    it('should require authorization for COMP', async () => {
      const mockOrder = {
        id: 'order-123',
        venueId: 'venue-123',
        subtotal: new Decimal(100),
        taxAmount: new Decimal(16),
        discountAmount: new Decimal(0),
        total: new Decimal(116),
        paidAmount: new Decimal(0),
      }

      prismaMock.$transaction.mockImplementation(async (callback: (tx: typeof prismaMock) => Promise<any>) => callback(prismaMock))
      prismaMock.order.findUnique.mockResolvedValue(mockOrder)

      // D1: sin el permiso de cortesía verificado es 403, aunque venga un autorizador.
      await expect(applyManualDiscount('order-123', 'COMP', 0, 'Full comp', 'staff-1', 'manager-1')).rejects.toMatchObject({
        statusCode: 403,
        message: 'No tienes permiso para dar cortesías',
      })
    })

    it('should apply COMP with authorization', async () => {
      const mockOrder = {
        id: 'order-123',
        venueId: 'venue-123',
        subtotal: new Decimal(100),
        taxAmount: new Decimal(16),
        discountAmount: new Decimal(0),
        tipAmount: new Decimal(0),
        total: new Decimal(116),
        paidAmount: new Decimal(0),
      }

      prismaMock.$transaction.mockImplementation(async (callback: (tx: typeof prismaMock) => Promise<any>) => callback(prismaMock))
      prismaMock.order.findUnique.mockResolvedValue(mockOrder)
      prismaMock.orderDiscount.create.mockResolvedValue({ id: 'od-1' })
      prismaMock.order.update.mockResolvedValue(mockOrder)

      const result = await applyManualDiscount(
        'order-123',
        'COMP',
        0,
        'Customer complaint',
        'staff-1',
        'manager-1', // With authorization
        'Cold food',
        undefined,
        true, // D1: permiso de cortesía verificado
      )

      expect(result.success).toBe(true)
      expect(result.amount).toBe(100) // Full subtotal
      expect(prismaMock.orderDiscount.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            isComp: true,
            compReason: 'Cold food',
          }),
        }),
      )
      // hz:f0b1dac7:D3: el autorizador se escribe después del recálculo (en un regalo nunca queda el del cliente).
      expect(prismaMock.orderDiscount.update).toHaveBeenCalledWith(expect.objectContaining({ data: { authorizedById: 'manager-1' } }))
    })

    it('should reject invalid percentage (> 100)', async () => {
      const mockOrder = {
        id: 'order-123',
        venueId: 'venue-123',
        subtotal: new Decimal(100),
        total: new Decimal(116),
        paidAmount: new Decimal(0),
      }

      prismaMock.$transaction.mockImplementation(async (callback: (tx: typeof prismaMock) => Promise<any>) => callback(prismaMock))
      prismaMock.order.findUnique.mockResolvedValue(mockOrder)

      const result = await applyManualDiscount('order-123', 'PERCENTAGE', 150, 'Invalid', 'staff-1')

      expect(result.success).toBe(false)
      expect(result.error).toBe('El porcentaje debe estar entre 0 y 100')
    })
  })

  // ==========================================
  // ORDER DISCOUNTS SUMMARY
  // ==========================================

  describe('getOrderDiscountsSummary', () => {
    it('should return formatted discount summary', async () => {
      const mockOrderDiscounts = [
        {
          id: 'od-1',
          name: 'Summer Sale',
          type: 'PERCENTAGE',
          value: new Decimal(10),
          amount: new Decimal(10),
          taxReduction: new Decimal(1.6),
          isAutomatic: true,
          isManual: false,
          isComp: false,
          compReason: null,
          createdAt: new Date(),
          discount: { id: 'd1', name: 'Summer Sale', type: 'PERCENTAGE', scope: 'ORDER' },
          couponCode: null,
          appliedBy: { staff: { firstName: 'John', lastName: 'Doe' } },
          authorizedBy: null,
        },
      ]

      prismaMock.orderDiscount.findMany.mockResolvedValue(mockOrderDiscounts)

      const result = await getOrderDiscountsSummary('order-123')

      expect(result).toHaveLength(1)
      expect(result[0].name).toBe('Summer Sale')
      expect(result[0].value).toBe(10)
      expect(result[0].amount).toBe(10)
      expect(result[0].appliedBy).toBe('John Doe')
    })

    it('should handle coupon code discounts', async () => {
      const mockOrderDiscounts = [
        {
          id: 'od-1',
          name: 'Coupon Discount',
          type: 'PERCENTAGE',
          value: new Decimal(15),
          amount: new Decimal(15),
          taxReduction: new Decimal(0),
          isAutomatic: false,
          isManual: false,
          isComp: false,
          compReason: null,
          createdAt: new Date(),
          discount: null,
          couponCode: { id: 'cc-1', code: 'SAVE15' },
          appliedBy: null,
          authorizedBy: null,
        },
      ]

      prismaMock.orderDiscount.findMany.mockResolvedValue(mockOrderDiscounts)

      const result = await getOrderDiscountsSummary('order-123')

      expect(result[0].couponCode?.code).toBe('SAVE15')
    })
  })
})

/**
 * 🔴 MONEY — descuentos que se acumulan sin tope (bug REAL en prod, 2026-08-01).
 *
 * Encontrado auditando la clase de error de Odoo (#69807 "promotion applied several times on the
 * same order" / #20432 descuento que deja el total negativo). Dos órdenes de producción con total
 * NEGATIVO; la peor (2026-07-30): subtotal $888 con TRES descuentos manuales —$888 fijo, 100% y
 * otra vez 100%— = $2,664 descontados → total −$1,776. Y como `remainingBalance` usa
 * `Math.max(0, …)`, la cuenta se mostraba PAGADA sin haber cobrado un peso.
 *
 * Causa: PERCENTAGE y FIXED_AMOUNT se calculaban contra el subtotal COMPLETO, ignorando
 * `order.discountAmount`. La rama COMP sí lo restaba — el patrón se conocía y no se aplicó a las
 * otras dos. El mismo defecto estaba DUPLICADO en `tpv/discount.tpv.service.ts`.
 */
describe('Discount Engine — 🔴 acumulación sin tope (regresión del bug de prod)', () => {
  const orderAt = (subtotal: number, discountAmount: number, extra: Record<string, any> = {}) => ({
    id: 'order-neg',
    venueId: 'venue-1',
    customerId: null,
    subtotal: new Decimal(subtotal),
    taxAmount: new Decimal(0),
    discountAmount: new Decimal(discountAmount),
    tipAmount: new Decimal(0),
    total: new Decimal(subtotal - discountAmount),
    paidAmount: new Decimal(0),
    items: [],
    orderDiscounts: [],
    ...extra,
  })

  const lastOrderUpdate = () => {
    const calls = prismaMock.order.update.mock.calls
    return calls[calls.length - 1][0].data
  }

  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.$transaction.mockImplementation(async (cb: (tx: typeof prismaMock) => Promise<any>) => cb(prismaMock))
    prismaMock.$queryRaw.mockResolvedValue([{ id: 'order-neg' }])
    prismaMock.orderDiscount.create.mockResolvedValue({ id: 'od-x', amount: new Decimal(0) })
    prismaMock.order.update.mockResolvedValue({} as never)
    prismaMock.discount.update.mockResolvedValue({} as never)
  })

  // ── 1. EL CASO EXACTO DE PRODUCCIÓN ──────────────────────────────────────
  it('el 2º 100% sobre una cuenta ya al 100% NO deja el total negativo (caso prod 2026-07-30)', async () => {
    // Estado tras el 1er descuento de $888 sobre subtotal $888: ya no queda nada por descontar.
    prismaMock.order.findUnique.mockResolvedValue(orderAt(888, 888) as never)

    const result = await applyManualDiscount('order-neg', 'PERCENTAGE', 100, 'bday', 'staff-1')

    expect(result.success).toBe(false)
    expect(result.error).toMatch(/completamente descontada/i)
    expect(prismaMock.order.update).not.toHaveBeenCalled()
  })

  it('un 100% sobre una cuenta a medio descontar solo consume el REMANENTE', async () => {
    // subtotal 1000, ya descontados 400 → quedan 600. Un 100% debe descontar 600, no 1000.
    prismaMock.order.findUnique.mockResolvedValue(orderAt(1000, 400) as never)

    // hz:e0b12f00:D1: dejar en $0 lo que queda es una cortesía; con su permiso (9º argumento) el cálculo es el de siempre.
    const result = await applyManualDiscount('order-neg', 'PERCENTAGE', 100, 'comp total', 'staff-1', undefined, undefined, undefined, true)

    expect(result.amount).toBe(600)
    expect(Number(lastOrderUpdate().discountAmount)).toBe(1000) // nunca > subtotal
    expect(Number(lastOrderUpdate().total)).toBe(0) // nunca negativo
  })

  it('50% + 50% descuenta 75% del subtotal (secuencial sobre el remanente), no 100%', async () => {
    prismaMock.order.findUnique.mockResolvedValue(orderAt(1000, 500) as never)

    const result = await applyManualDiscount('order-neg', 'PERCENTAGE', 50, '2do 50', 'staff-1')

    expect(result.amount).toBe(250) // 50% de los 500 restantes
    expect(Number(lastOrderUpdate().total)).toBe(250)
  })

  it('FIXED_AMOUNT mayor al remanente se recorta al remanente', async () => {
    prismaMock.order.findUnique.mockResolvedValue(orderAt(888, 500) as never)

    // hz:e0b12f00:D1: agota lo que queda, así que va con permiso de cortesía (9º argumento).
    const result = await applyManualDiscount(
      'order-neg',
      'FIXED_AMOUNT',
      888,
      'birthdayexperience',
      'staff-1',
      undefined,
      undefined,
      undefined,
      true,
    )

    expect(result.amount).toBe(388) // no 888
    expect(Number(lastOrderUpdate().total)).toBe(0)
  })

  it('descuento de CATÁLOGO también se recorta al remanente (no solo el manual)', async () => {
    prismaMock.order.findUnique.mockResolvedValue(orderAt(1000, 800) as never)
    prismaMock.discount.findMany.mockResolvedValue([
      createMockDbDiscount({ id: 'd-1', name: 'Promo', value: new Decimal(100), applyBeforeTax: false }),
    ] as never)

    const result = await applyDiscountToOrder('order-neg', {
      discountId: 'd-1',
      name: 'Promo',
      type: 'PERCENTAGE' as DiscountType,
      value: 100,
      amount: 1000, // calculado contra el subtotal completo, ignora los 800 ya aplicados
      taxReduction: 0,
      applicableItems: [],
      isAutomatic: true,
      requiresApproval: false,
    })

    expect(result.success).toBe(true)
    expect(result.amount).toBe(200) // recortado al remanente
    expect(Number(lastOrderUpdate().total)).toBe(0)
  })

  // ── 2. REGRESIÓN: lo que NO debe cambiar ────────────────────────────────
  it('el primer descuento de una cuenta limpia se comporta EXACTAMENTE igual que antes', async () => {
    prismaMock.order.findUnique.mockResolvedValue(orderAt(1000, 0) as never)

    const result = await applyManualDiscount('order-neg', 'PERCENTAGE', 15, 'Empleado', 'staff-1')

    expect(result.amount).toBe(150)
    expect(Number(lastOrderUpdate().total)).toBe(850)
  })

  it('COMP sigue descontando el remanente y sigue exigiendo autorización', async () => {
    prismaMock.order.findUnique.mockResolvedValue(orderAt(1000, 300) as never)

    // D1: sin el permiso de cortesía verificado es 403, aunque traiga autorizador.
    await expect(applyManualDiscount('order-neg', 'COMP', 0, 'Cortesía', 'staff-1', 'manager-1')).rejects.toMatchObject({ statusCode: 403 })

    const autorizado = await applyManualDiscount('order-neg', 'COMP', 0, 'Cortesía', 'staff-1', 'manager-1', undefined, undefined, true)
    expect(autorizado.amount).toBe(700)
    expect(Number(lastOrderUpdate().total)).toBe(0)
  })

  it('propina e impuesto siguen entrando al total como antes (no cambiamos esa semántica)', async () => {
    prismaMock.order.findUnique.mockResolvedValue({
      ...orderAt(1000, 0),
      taxAmount: new Decimal(50),
      tipAmount: new Decimal(80),
    } as never)

    await applyManualDiscount('order-neg', 'PERCENTAGE', 10, 'Promo', 'staff-1')

    // 1000 − 100 + 50 + 80
    expect(Number(lastOrderUpdate().total)).toBe(1030)
  })
})

/**
 * S10 (P2-4): el cuerpo de `applyAutomaticDiscounts` se extrajo SIN el candado de la cuenta (`aplicarDescuentosDelMotorEnTx`) para que
 * la cotización y el folio lo reusen dentro de SU transacción. Su pasada de contadores toma las filas `Discount` en UNA pasada
 * ascendente, la del cupón incluida (prevención). En simulación (cotizar, R9) no toca `Discount`. Y no emite nada (R4).
 */
describe('S10 · aplicarDescuentosDelMotorEnTx', () => {
  const pedido = {
    id: 'o-1',
    venueId: 'v1',
    customerId: null,
    subtotal: new Decimal(100),
    taxAmount: new Decimal(0),
    discountAmount: new Decimal(0),
    tipAmount: new Decimal(0),
    total: new Decimal(100),
    paidAmount: new Decimal(0),
    status: 'PENDING',
    paymentStatus: 'PENDING',
    originSystem: 'AVOQADO',
    contratoDePrecio: 'IVA_INCLUIDO',
    items: [
      {
        id: 'i1',
        productId: 'p1',
        product: { id: 'p1', categoryId: 'c1', taxRate: null },
        quantity: 1,
        unitPrice: new Decimal(100),
        total: new Decimal(100),
        taxAmount: new Decimal(0),
        orderPromotionId: null,
        modifiers: [],
      },
    ],
    orderDiscounts: [],
  }
  let trazo: Array<[string, unknown]>
  const sql = (s: unknown) => (Array.isArray(s) ? s.join('?') : String((s as any)?.sql ?? s))

  beforeEach(() => {
    jest.clearAllMocks()
    trazo = []
    prismaMock.$transaction.mockImplementation(async (cb: (tx: typeof prismaMock) => Promise<any>) => cb(prismaMock))
    prismaMock.order.findUnique.mockResolvedValue(pedido as never)
    prismaMock.order.update.mockResolvedValue({} as never)
    prismaMock.orderDiscount.create.mockResolvedValue({ id: 'od-x' } as never)
    // Sin renglones ni filas releídas, salvo la prueba que las arma: una prueba no le hereda las de la anterior.
    prismaMock.orderItem.findMany.mockResolvedValue([])
    prismaMock.orderDiscount.findMany.mockResolvedValue([])
    prismaMock.orderServiceCharge.findMany.mockResolvedValue([])
    prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' } as never)
    prismaMock.customerDiscount.findMany.mockResolvedValue([])
    prismaMock.discount.findMany.mockResolvedValue([
      createMockDbDiscount({ id: 'z-auto', name: 'Z', type: 'FIXED_AMOUNT', value: new Decimal(5), isStackable: true }),
      createMockDbDiscount({ id: 'a-auto', name: 'A', type: 'FIXED_AMOUNT', value: new Decimal(5), isStackable: true }),
    ] as never)
    prismaMock.$queryRaw.mockImplementation((async (s: unknown, ...v: unknown[]) => {
      if (sql(s).includes('"Discount"')) {
        trazo.push(['bloqueo', { texto: sql(s), ids: v[1] }])
        return []
      }
      return [{ id: 'o-1' }]
    }) as never)
    prismaMock.discount.update.mockImplementation((async (a: any) => {
      trazo.push(['contador', a.where.id])
      return {}
    }) as never)
  })

  it('con el descuento de un cupón: bloquearDescuentosEnOrdenEnTx recibe motor ∪ cupón, ordenados, y es la primera escritura de Discount', async () => {
    const r = await aplicarDescuentosDelMotorEnTx(prismaMock as never, { venueId: 'v1', orderId: 'o-1', bloquearTambien: ['m-cupon'] })

    expect(r.applied.map(d => d.discountId)).toEqual(['z-auto', 'a-auto'])
    expect(trazo[0][0]).toBe('bloqueo')
    expect(trazo[0][1]).toMatchObject({ ids: ['a-auto', 'm-cupon', 'z-auto'] })
    expect((trazo[0][1] as any).texto).toMatch(/FOR NO KEY UPDATE/)
    // Sólo los del motor suben su contador (el cupón se cuenta al pagar), en orden ascendente.
    expect(trazo.slice(1)).toEqual([
      ['contador', 'a-auto'],
      ['contador', 'z-auto'],
    ])
    // R65 b: las bitácoras salen en el retorno (nacen dentro), una por descuento aplicado.
    expect(r.audits.map(a => a.action)).toEqual(['DISCOUNT_APPLIED', 'DISCOUNT_APPLIED'])
  })

  it('R9: en simulación (cotizar) no hay pasada de contadores: ni FOR UPDATE/NO KEY UPDATE ni UPDATE sobre Discount', async () => {
    const r = await aplicarDescuentosDelMotorEnTx(prismaMock as never, {
      venueId: 'v1',
      orderId: 'o-1',
      bloquearTambien: ['m-cupon'],
      simulacion: true,
    })

    expect(r.applied).toHaveLength(2)
    expect(trazo).toEqual([])
    expect(prismaMock.discount.update).not.toHaveBeenCalled()
    expect(prismaMock.discount.updateMany).not.toHaveBeenCalled()
    for (const [s] of prismaMock.$queryRaw.mock.calls) expect(sql(s)).not.toMatch(/"Discount"[\s\S]*FOR (NO KEY )?UPDATE/)
  })

  it('R4: no emite «Discount applied» dentro de la transacción; applyAutomaticDiscounts lo emite DESPUÉS del commit', async () => {
    await aplicarDescuentosDelMotorEnTx(prismaMock as never, { venueId: 'v1', orderId: 'o-1' })
    expect((logger.info as jest.Mock).mock.calls.filter(c => String(c[0]).includes('Discount applied'))).toHaveLength(0)

    // La transacción corre el cuerpo y NO confirma: nada se anuncia.
    prismaMock.$transaction.mockImplementationOnce(async (cb: any) => {
      await cb(prismaMock)
      throw new Error('commit falló')
    })
    await expect(applyAutomaticDiscounts('o-1', undefined, 'v1')).rejects.toThrow('commit falló')
    expect((logger.info as jest.Mock).mock.calls.filter(c => String(c[0]).includes('Discount applied'))).toHaveLength(0)

    const r = await applyAutomaticDiscounts('o-1', undefined, 'v1')
    expect(r).toEqual({ applied: expect.any(Array), total: 10 })
    expect((logger.info as jest.Mock).mock.calls.filter(c => String(c[0]).includes('Discount applied'))).toHaveLength(2)
  })

  // hz:b269897f:D16: el lote mide el mínimo de cada uno contra lo que dejó el anterior, como si la CAJERA los pusiera uno por uno.
  it('D16: el de mínimo $500 no entra si el anterior del lote dejó la cuenta de $500 en $450; con $600 sí', async () => {
    const lote = async (subtotal: number) => {
      // Lo que el lote escribe, releído bajo el candado antes de cada descuento: la cabecera y las filas que va creando.
      let descontado = 0
      const filas: any[] = []
      const renglon = { ...pedido.items[0], unitPrice: new Decimal(subtotal), total: new Decimal(subtotal) }
      prismaMock.order.findUnique.mockImplementation((async () => ({
        ...pedido,
        subtotal: new Decimal(subtotal),
        total: new Decimal(subtotal - descontado),
        discountAmount: new Decimal(descontado),
        items: [renglon],
        orderDiscounts: [...filas],
      })) as never)
      prismaMock.orderItem.findMany.mockResolvedValue([renglon] as never)
      prismaMock.orderDiscount.findMany.mockImplementation((async () => [...filas]) as never)
      prismaMock.orderDiscount.create.mockImplementation((async (a: any) => {
        const fila = { id: `od-${filas.length + 1}`, ...a.data }
        filas.push(fila)
        return fila
      }) as never)
      prismaMock.order.update.mockImplementation((async (a: any) => {
        if (a.data?.discountAmount != null) descontado = Number(a.data.discountAmount)
        return {}
      }) as never)
      prismaMock.discount.findMany.mockResolvedValue([
        createMockDbDiscount({ id: 'a-primero', name: 'A', type: 'FIXED_AMOUNT', value: new Decimal(50), priority: 10, isStackable: true }),
        createMockDbDiscount({
          id: 'b-minimo',
          name: 'B',
          type: 'FIXED_AMOUNT',
          value: new Decimal(50),
          priority: 1,
          isStackable: true,
          minPurchaseAmount: new Decimal(500),
        }),
      ] as never)
      return (await aplicarDescuentosDelMotorEnTx(prismaMock as never, { venueId: 'v1', orderId: 'o-1' })).applied.map(d => d.discountId)
    }

    expect(await lote(500)).toEqual(['a-primero'])
    expect(await lote(600)).toEqual(['a-primero', 'b-minimo'])
  })

  it('applyAutomaticDiscounts sigue igual: candado de la cuenta, el mismo retorno y los mismos UPDATE ascendentes (sin SELECT nuevo)', async () => {
    const r = await applyAutomaticDiscounts('o-1', undefined, 'v1')

    expect(r.total).toBe(10)
    expect(r.applied.map(d => d.discountId)).toEqual(['z-auto', 'a-auto'])
    expect(trazo).toEqual([
      ['contador', 'a-auto'],
      ['contador', 'z-auto'],
    ])
  })
})
