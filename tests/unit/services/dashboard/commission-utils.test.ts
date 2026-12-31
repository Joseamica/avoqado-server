/**
 * Commission Utils Tests
 *
 * Tests for pure utility functions in commission-utils.ts:
 * - validateRate
 * - decimalToNumber
 * - getRecipientStaffId
 * - calculateFinalRate
 * - applyCommissionBounds
 * - calculateBaseAmount
 * - calculateCategoryFilteredAmount
 * - getPeriodDateRange
 */

import { Decimal } from '@prisma/client/runtime/library'
import { CommissionRecipient, CommissionCalcType, StaffRole, TierPeriod } from '@prisma/client'
import {
  validateRate,
  decimalToNumber,
  getRecipientStaffId,
  calculateFinalRate,
  applyCommissionBounds,
  calculateBaseAmount,
  calculateCategoryFilteredAmount,
  calculateLeftoverAmount,
  findActiveCommissionConfigs,
  getPeriodDateRange,
  reintentarSiHayBloqueoMutuo,
  CommissionConfigWithRelations,
  CommissionOverrideData,
} from '../../../../src/services/dashboard/commission/commission-utils'
import { prismaMock } from '../../../__helpers__/setup'

// ============================================
// validateRate
// ============================================

describe('validateRate', () => {
  it('should accept valid rates between 0 and 1', () => {
    expect(() => validateRate(0)).not.toThrow()
    expect(() => validateRate(0.03)).not.toThrow()
    expect(() => validateRate(0.5)).not.toThrow()
    expect(() => validateRate(1)).not.toThrow()
  })

  it('should reject negative rates', () => {
    expect(() => validateRate(-0.01)).toThrow('va de 0 % a 100 %')
  })

  it('should reject rates above 1', () => {
    expect(() => validateRate(1.01)).toThrow('va de 0 % a 100 %')
    expect(() => validateRate(100)).toThrow('va de 0 % a 100 %')
  })

  it('should reject NaN', () => {
    expect(() => validateRate(NaN)).toThrow('debe ser un número')
  })

  it('should reject non-numbers', () => {
    expect(() => validateRate('0.03' as any)).toThrow('debe ser un número')
  })
})

// ============================================
// decimalToNumber
// ============================================

describe('decimalToNumber', () => {
  it('should convert Decimal to number', () => {
    expect(decimalToNumber(new Decimal(100.5))).toBe(100.5)
    expect(decimalToNumber(new Decimal(0))).toBe(0)
    expect(decimalToNumber(new Decimal(0.03))).toBeCloseTo(0.03)
  })

  it('should return 0 for null/undefined', () => {
    expect(decimalToNumber(null)).toBe(0)
    expect(decimalToNumber(undefined)).toBe(0)
  })
})

// ============================================
// getRecipientStaffId
// ============================================

describe('getRecipientStaffId', () => {
  const payment = { processedById: 'processor-1' }
  const order = { createdById: 'creator-1', servedById: 'server-1' }

  it('should return server for SERVER recipient', () => {
    expect(getRecipientStaffId(payment, order, CommissionRecipient.SERVER)).toBe('server-1')
  })

  it('should fallback to creator when no server', () => {
    const orderNoServer = { createdById: 'creator-1', servedById: null }
    expect(getRecipientStaffId(payment, orderNoServer, CommissionRecipient.SERVER)).toBe('creator-1')
  })

  it('should fallback to processor (kiosk mode) when no server or creator', () => {
    const orderKiosk = { createdById: null, servedById: null }
    expect(getRecipientStaffId(payment, orderKiosk, CommissionRecipient.SERVER)).toBe('processor-1')
  })

  it('should return creator for CREATOR recipient', () => {
    expect(getRecipientStaffId(payment, order, CommissionRecipient.CREATOR)).toBe('creator-1')
  })

  it('should return processor for PROCESSOR recipient', () => {
    expect(getRecipientStaffId(payment, order, CommissionRecipient.PROCESSOR)).toBe('processor-1')
  })

  it('should return null when no order and no processor', () => {
    const noPayment = { processedById: null }
    expect(getRecipientStaffId(noPayment, null, CommissionRecipient.SERVER)).toBeNull()
  })
})

// ============================================
// calculateFinalRate — Rate Cascade
// ============================================

describe('calculateFinalRate', () => {
  const baseConfig: CommissionConfigWithRelations = {
    id: 'config-1',
    attendanceLinked: false,
    attendanceLatePenaltyRate: null,
    venueId: 'venue-1',
    name: 'Test Config',
    priority: 1,
    recipient: CommissionRecipient.SERVER,
    calcType: CommissionCalcType.PERCENTAGE,
    defaultRate: new Decimal(0.03),
    minAmount: null,
    maxAmount: null,
    includeTips: false,
    includeDiscount: false,
    includeTax: false,
    roleRates: { WAITER: 0.04, CASHIER: 0.02 },
    filterByCategories: false,
    categoryIds: [],
    useGoalAsTier: false,
    goalBonusRate: null,
    effectiveFrom: new Date(),
    effectiveTo: null,
    tiers: [],
  }

  it('should use override rate (highest priority)', () => {
    const override: CommissionOverrideData = {
      id: 'override-1',
      staffId: 'staff-1',
      customRate: new Decimal(0.05),
      excludeFromCommissions: false,
      effectiveFrom: new Date(),
      effectiveTo: null,
    }
    expect(calculateFinalRate(baseConfig, override, StaffRole.WAITER, null)).toBe(0.05)
  })

  it('should use tier rate when calcType is TIERED and no override', () => {
    const tieredConfig = { ...baseConfig, calcType: CommissionCalcType.TIERED }
    expect(calculateFinalRate(tieredConfig, null, StaffRole.WAITER, 0.06)).toBe(0.06)
  })

  it('should use role rate when no override or tier', () => {
    expect(calculateFinalRate(baseConfig, null, StaffRole.WAITER, null)).toBe(0.04)
    expect(calculateFinalRate(baseConfig, null, StaffRole.CASHIER, null)).toBe(0.02)
  })

  it('should use default rate when no override, tier, or role rate', () => {
    expect(calculateFinalRate(baseConfig, null, StaffRole.KITCHEN, null)).toBe(0.03)
    expect(calculateFinalRate(baseConfig, null, null, null)).toBe(0.03)
  })

  it('should ignore tier rate for PERCENTAGE calcType', () => {
    expect(calculateFinalRate(baseConfig, null, StaffRole.WAITER, 0.1)).toBe(0.04) // role rate, not tier
  })

  it('should skip override with null customRate', () => {
    const overrideNoRate: CommissionOverrideData = {
      id: 'override-2',
      staffId: 'staff-1',
      customRate: null,
      excludeFromCommissions: false,
      effectiveFrom: new Date(),
      effectiveTo: null,
    }
    expect(calculateFinalRate(baseConfig, overrideNoRate, StaffRole.WAITER, null)).toBe(0.04) // falls to role rate
  })
})

// ============================================
// applyCommissionBounds
// ============================================

describe('applyCommissionBounds', () => {
  it('should return amount unchanged when within bounds', () => {
    expect(applyCommissionBounds(50, { minAmount: new Decimal(10), maxAmount: new Decimal(100) })).toBe(50)
  })

  it('should clamp to minimum', () => {
    expect(applyCommissionBounds(5, { minAmount: new Decimal(10), maxAmount: new Decimal(100) })).toBe(10)
  })

  it('should clamp to maximum', () => {
    expect(applyCommissionBounds(150, { minAmount: new Decimal(10), maxAmount: new Decimal(100) })).toBe(100)
  })

  it('should ignore null bounds', () => {
    expect(applyCommissionBounds(50, { minAmount: null, maxAmount: null })).toBe(50)
  })

  it('should handle zero bounds (no clamping)', () => {
    expect(applyCommissionBounds(50, { minAmount: new Decimal(0), maxAmount: new Decimal(0) })).toBe(50)
  })
})

// ============================================
// calculateBaseAmount (D5 + reparto por cobro, fase 3)
// ============================================

describe('calculateBaseAmount', () => {
  // Un cobro de $1,160 que trae $160 de IVA (su parte) y $50 de descuento (su parte); $100 de propina aparte.
  const payment = {
    amount: new Decimal(1160),
    tipAmount: new Decimal(100),
    taxAmount: new Decimal(160),
    discountAmount: new Decimal(50),
  }
  const cfg = (o: Partial<{ includeTips: boolean; includeDiscount: boolean; includeTax: boolean }> = {}) => ({
    includeTips: false,
    includeDiscount: false,
    includeTax: true,
    ...o,
  })

  it('«con IVA» (default): lo que pagó el cliente, sin sumar el IVA otra vez', () => {
    const result = calculateBaseAmount(payment, cfg())
    expect(result.baseAmount).toBe(1160)
    expect(result.taxAmount).toBe(160)
    expect(result.tipAmount).toBe(100)
  })

  it('🔴 «sin IVA»: lo pagado menos su IVA', () => {
    expect(calculateBaseAmount(payment, cfg({ includeTax: false })).baseAmount).toBe(1000)
  })

  it('«precio de lista»: lo pagado más su parte del descuento', () => {
    expect(calculateBaseAmount(payment, cfg({ includeDiscount: true })).baseAmount).toBe(1210)
  })

  it('«precio de lista» sin IVA: más el descuento, menos el IVA', () => {
    expect(calculateBaseAmount(payment, cfg({ includeDiscount: true, includeTax: false })).baseAmount).toBe(1050)
  })

  it('la propina sólo entra con includeTips', () => {
    expect(calculateBaseAmount(payment, cfg({ includeTips: true })).baseAmount).toBe(1260)
  })

  it('los nulos cuentan como 0', () => {
    const minimo = { amount: new Decimal(500), tipAmount: null, taxAmount: null, discountAmount: null }
    expect(calculateBaseAmount(minimo, cfg({ includeTips: true, includeDiscount: true })).baseAmount).toBe(500)
  })
})

// ============================================
// calculateCategoryFilteredAmount
// ============================================

describe('calculateCategoryFilteredAmount', () => {
  // La consulta lee la orden COMPLETA y la selección por categoría se hace en
  // memoria (antes filtraba en SQL, lo que borraba los renglones de importe
  // libre sin `productId`), así que cada línea mockeada trae su `product`.
  beforeEach(() => {
    prismaMock.order.findUnique.mockResolvedValue({ discountAmount: new Decimal(0) })
  })

  it('should sum only items in allowed categories', async () => {
    prismaMock.orderItem.findMany.mockResolvedValue([
      {
        quantity: 2,
        unitPrice: new Decimal(100),
        taxAmount: new Decimal(32),
        discountAmount: new Decimal(0),
        product: { categoryId: 'cat-crioterapia' },
      },
      {
        quantity: 1,
        unitPrice: new Decimal(200),
        taxAmount: new Decimal(32),
        discountAmount: new Decimal(10),
        product: { categoryId: 'cat-iyashi' },
      },
      // Fuera del esquema: no debe sumar.
      {
        quantity: 1,
        unitPrice: new Decimal(999),
        taxAmount: new Decimal(0),
        discountAmount: new Decimal(0),
        product: { categoryId: 'cat-otra' },
      },
    ])
    prismaMock.order.findUnique.mockResolvedValue({ discountAmount: new Decimal(10) })

    const result = await calculateCategoryFilteredAmount('order-1', ['cat-crioterapia', 'cat-iyashi'], {
      includeTax: false,
      includeDiscount: false,
    })

    // 2×100 + (200 − 10 de descuento) = 390. Antes esperaba 400: el default
    // comisionaba el BRUTO, dinero que el negocio nunca recibió. Corregido
    // 2026-08-17 para espejar `calculateBaseAmount` (default = neto) — era
    // invisible mientras el POS mandaba `discountAmount = 0` siempre.
    expect(result).toBe(390)

    // La consulta trae la orden entera, en orden de id: cada línea con sus kilos, sus extras, su categoría y su tasa (A1e), que es
    // la de la póliza: el sello del renglón y el tratamiento de su producto (final-fix I1).
    expect(prismaMock.orderItem.findMany).toHaveBeenCalledWith({
      where: { orderId: 'order-1' },
      orderBy: { id: 'asc' },
      select: {
        // D1 (hz:ab1ad31d): el reparto guardado nombra cada renglón por su id.
        id: true,
        quantity: true,
        unitPrice: true,
        weightQuantity: true,
        // Parte 2 (1-nov): el renglón por peso se lee con la cuenta que prueba lo guardado.
        total: true,
        taxAmount: true,
        discountAmount: true,
        // na741eab: la cortesía comisiona lo que cobró (`total − discountAmount`).
        isCortesia: true,
        // D4 (hz:b315a89d): una pieza de combo guarda su `total` neto.
        orderPromotionId: true,
        ivaTratamiento: true,
        modifiers: { select: { price: true, quantity: true } },
        product: { select: { categoryId: true, taxRate: true, ivaTratamiento: true } },
      },
    })
  })

  it('should include tax when configured', async () => {
    prismaMock.orderItem.findMany.mockResolvedValue([
      {
        quantity: 1,
        unitPrice: new Decimal(1000),
        taxAmount: new Decimal(160),
        discountAmount: new Decimal(0),
        product: { categoryId: 'cat-1' },
      },
    ])

    const result = await calculateCategoryFilteredAmount('order-1', ['cat-1'], {
      includeTax: true,
      includeDiscount: false,
    })

    expect(result).toBe(1160) // 1000 + 160
  })

  it('should include discount when configured', async () => {
    prismaMock.orderItem.findMany.mockResolvedValue([
      {
        quantity: 1,
        unitPrice: new Decimal(1000),
        taxAmount: new Decimal(0),
        discountAmount: new Decimal(100),
        product: { categoryId: 'cat-1' },
      },
    ])
    prismaMock.order.findUnique.mockResolvedValue({ discountAmount: new Decimal(100) })

    const result = await calculateCategoryFilteredAmount('order-1', ['cat-1'], {
      includeTax: false,
      includeDiscount: true,
    })

    // `includeDiscount=true` significa "comisiona sobre el valor PRE-descuento"
    // (1000), igual que en `calculateBaseAmount`. Antes esperaba 1100 —bruto MÁS
    // el descuento— o sea el descuento contado dos veces. Corregido 2026-08-17.
    expect(result).toBe(1000)
  })

  it('should return 0 when no items match categories', async () => {
    prismaMock.orderItem.findMany.mockResolvedValue([])

    const result = await calculateCategoryFilteredAmount('order-1', ['cat-nonexistent'], {
      includeTax: false,
      includeDiscount: false,
    })

    expect(result).toBe(0)
  })

  it('should handle multiple items with quantities', async () => {
    prismaMock.orderItem.findMany.mockResolvedValue([
      {
        quantity: 3,
        unitPrice: new Decimal(50),
        taxAmount: new Decimal(24),
        discountAmount: new Decimal(0),
        product: { categoryId: 'cat-1' },
      },
      {
        quantity: 1,
        unitPrice: new Decimal(300),
        taxAmount: new Decimal(48),
        discountAmount: new Decimal(0),
        product: { categoryId: 'cat-1' },
      },
    ])

    const result = await calculateCategoryFilteredAmount('order-1', ['cat-1'], {
      includeTax: false,
      includeDiscount: false,
    })

    // 3*50 + 1*300 = 450
    expect(result).toBe(450)
  })
})

// ============================================
// getPeriodDateRange
// ============================================

describe('getPeriodDateRange', () => {
  // Use a fixed reference date: March 15, 2026 12:00:00 UTC
  const referenceDate = new Date('2026-03-15T18:00:00Z') // noon Mexico time

  it('should return monthly range', () => {
    const { start, end } = getPeriodDateRange(TierPeriod.MONTHLY, referenceDate, 'America/Mexico_City')
    // March 1 midnight Mexico = March 1 06:00 UTC
    expect(start.getUTCMonth()).toBe(2) // March (0-indexed)
    expect(start.getUTCDate()).toBeLessThanOrEqual(2) // 1st or 2nd depending on UTC offset
    // March 31 end of day Mexico
    expect(end.getUTCMonth()).toBe(3) // March end → could be April 1 in UTC
  })

  it('should return daily range', () => {
    const { start, end } = getPeriodDateRange(TierPeriod.DAILY, referenceDate, 'America/Mexico_City')
    // Same day start and end
    const diffMs = end.getTime() - start.getTime()
    const diffHours = diffMs / (1000 * 60 * 60)
    expect(diffHours).toBeCloseTo(24, 0) // Approximately 24 hours
  })

  it('should return weekly range starting Monday', () => {
    const { start, end } = getPeriodDateRange(TierPeriod.WEEKLY, referenceDate, 'America/Mexico_City')
    const diffDays = (end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24)
    expect(diffDays).toBeCloseTo(7, 0) // Approximately 7 days
  })

  // hz:6f171c72:D1: contaba bloques de 14 días desde el 1 de enero; el panel y Pago al personal cortan el 15 y a fin de mes.
  it.each([
    // [caso, instante, inicio, fin], en Ciudad de México (UTC−6)
    ['15-oct, 11:59 p. m.', '2026-10-16T05:59:59.999Z', '2026-10-01T06:00:00.000Z', '2026-10-16T05:59:59.999Z'],
    ['16-oct, 12:00 a. m.', '2026-10-16T06:00:00.000Z', '2026-10-16T06:00:00.000Z', '2026-11-01T05:59:59.999Z'],
    ['28-feb', '2026-02-28T18:00:00.000Z', '2026-02-16T06:00:00.000Z', '2026-03-01T05:59:59.999Z'],
    ['29-feb de un bisiesto', '2028-02-29T18:00:00.000Z', '2028-02-16T06:00:00.000Z', '2028-03-01T05:59:59.999Z'],
    ['31-dic, 11:30 p. m.', '2027-01-01T05:30:00.000Z', '2026-12-16T06:00:00.000Z', '2027-01-01T05:59:59.999Z'],
    ['1-ene', '2027-01-01T06:00:00.000Z', '2027-01-01T06:00:00.000Z', '2027-01-16T05:59:59.999Z'],
  ])('🔴 quincenal: del 1 al 15 y del 16 a fin de mes (%s)', (_caso, instante, inicio, fin) => {
    const { start, end } = getPeriodDateRange(TierPeriod.BIWEEKLY, new Date(instante), 'America/Mexico_City')
    expect([start.toISOString(), end.toISOString()]).toEqual([inicio, fin])
  })

  it('quincenal con cambio de horario a la mitad (Tijuana, 1-nov): cada orilla con la hora de ese día', () => {
    const { start, end } = getPeriodDateRange(TierPeriod.BIWEEKLY, new Date('2026-11-10T20:00:00Z'), 'America/Tijuana')
    expect([start.toISOString(), end.toISOString()]).toEqual(['2026-11-01T07:00:00.000Z', '2026-11-16T07:59:59.999Z'])
  })
})

// ============================================
// calculateLeftoverAmount
// ============================================

describe('calculateLeftoverAmount', () => {
  it('sums only items whose category is NOT in the claimed set (incl. uncategorized)', async () => {
    prismaMock.order.findUnique.mockResolvedValue({ discountAmount: new Decimal(0) })
    prismaMock.orderItem.findMany.mockResolvedValue([
      {
        quantity: 2,
        unitPrice: new Decimal(100),
        taxAmount: new Decimal(0),
        discountAmount: new Decimal(0),
        product: { categoryId: 'cat-otra' },
      },
      // Sin producto = "Otro importe". Antes se caía del `notIn` de SQL y no
      // generaba comisión para nadie; ahora entra en el sobrante.
      { quantity: 1, unitPrice: new Decimal(50), taxAmount: new Decimal(0), discountAmount: new Decimal(0), product: null },
      // Reclamada por otro esquema: fuera del sobrante.
      {
        quantity: 1,
        unitPrice: new Decimal(400),
        taxAmount: new Decimal(0),
        discountAmount: new Decimal(0),
        product: { categoryId: 'cat-claimed' },
      },
    ])
    const total = await calculateLeftoverAmount('order-1', ['cat-claimed'], { includeTax: false, includeDiscount: false })
    expect(total).toBe(250)
  })
})

// ============================================
// findActiveCommissionConfigs
// ============================================

describe('findActiveCommissionConfigs', () => {
  it('returns all venue configs (priority desc) without hitting org fallback', async () => {
    prismaMock.commissionConfig.findMany.mockResolvedValue([
      { id: 'a', priority: 100, roleRates: null, tiers: [] },
      { id: 'b', priority: 50, roleRates: null, tiers: [] },
    ])
    const configs = await findActiveCommissionConfigs('venue-1')
    expect(configs.map(c => c.id)).toEqual(['a', 'b'])
    expect(prismaMock.venue.findUnique).not.toHaveBeenCalled()
  })

  it('falls back to org configs when no venue configs exist', async () => {
    prismaMock.commissionConfig.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'org-1', priority: 0, roleRates: null, tiers: [] }])
    prismaMock.venue.findUnique.mockResolvedValue({ organizationId: 'org' })
    const configs = await findActiveCommissionConfigs('venue-1')
    expect(configs.map(c => c.id)).toEqual(['org-1'])
  })
})

describe('reintentarSiHayBloqueoMutuo (Codex plan r1-5)', () => {
  const bloqueo = Object.assign(new Error('deadlock detected'), { code: '40P01' })

  it('repite la operación completa tras un bloqueo mutuo', async () => {
    const operacion = jest.fn().mockRejectedValueOnce(bloqueo).mockResolvedValueOnce('listo')
    await expect(reintentarSiHayBloqueoMutuo('prueba', operacion)).resolves.toBe('listo')
    expect(operacion).toHaveBeenCalledTimes(2)
  })

  it('a lo más tres intentos; cualquier otro error sale a la primera', async () => {
    const siempre = jest.fn().mockRejectedValue(bloqueo)
    await expect(reintentarSiHayBloqueoMutuo('prueba', siempre)).rejects.toBe(bloqueo)
    expect(siempre).toHaveBeenCalledTimes(3)
    const otro = jest.fn().mockRejectedValue(new Error('otro'))
    await expect(reintentarSiHayBloqueoMutuo('prueba', otro)).rejects.toThrow('otro')
    expect(otro).toHaveBeenCalledTimes(1)
  })
})
