import { prismaMock } from '@tests/__helpers__/setup'
import {
  isItemLevelDiscount,
  isItemLevelDiscountSql,
  lineBase,
  lineGross,
  lineGrossSql,
  lineModifiersSql,
  lineRevenue,
  lineOrderDiscountSql,
  lineRevenueSql,
  lineUnits,
  lineUnitsSql,
} from '@/services/dashboard/lineRevenue'
import { getShiftById } from '@/services/dashboard/shift.dashboard.service'

/**
 * Seven reports summed `unitPrice * quantity` and ignored
 * `OrderItem.discountAmount`, so a combo line was billed at LIST price
 * (89 instead of 77.29). The SQL sites are proven end-to-end against a real
 * database — mocking `$queryRaw` would only echo the mock back:
 *  - tests/integration/dashboard/sales-report-accuracy.integration.test.ts
 *  - tests/integration/dashboard/generalStats-sql-aggregation.integration.test.ts
 *    (product-profitability moved there on 2026-09-01, when its aggregation
 *    moved from JavaScript-over-findMany to `SUM(lineRevenueSql())` in Postgres)
 *
 * The shift site below still does the arithmetic in JavaScript over rows Prisma
 * already returned, so a mocked client DOES exercise the real code path.
 */

// The line the whole bug report is about.
const COMBO_LINE = { quantity: 1, unitPrice: 89, discountAmount: 11.71, total: 77.29 }

describe('lineRevenue — one definition of what a line earned', () => {
  it('subtracts the line discount (the combo line: 77.29, not 89)', () => {
    expect(lineRevenue(COMBO_LINE)).toBeCloseTo(77.29, 2)
  })

  it('multiplies by quantity before subtracting', () => {
    expect(lineRevenue({ quantity: 3, unitPrice: 10, discountAmount: 5 })).toBe(25)
  })

  it('leaves an undiscounted line at list price', () => {
    expect(lineRevenue({ quantity: 2, unitPrice: 45, discountAmount: 0 })).toBe(90)
  })

  it('treats a missing discount as zero', () => {
    expect(lineRevenue({ quantity: 1, unitPrice: 40 })).toBe(40)
  })

  it('accepts Prisma Decimals (they arrive as objects, not numbers)', () => {
    expect(
      lineRevenue({ quantity: 1, unitPrice: { toString: () => '89' } as any, discountAmount: { toString: () => '11.71' } as any }),
    ).toBeCloseTo(77.29, 2)
  })

  // ── MODIFIERS (683 lines, $33,811 of real revenue) ────────────────────────
  // They live in their own table and `unitPrice` never contains them, so the
  // base formula simply lost this money.

  it("adds the line's modifiers — the 169 + 280 line really earned 449", () => {
    expect(
      lineRevenue({
        quantity: 1,
        unitPrice: 169,
        discountAmount: 0,
        modifiers: [
          { price: 250, quantity: 1 },
          { price: 30, quantity: 1 },
        ],
      }),
    ).toBe(449)
  })

  it('respects a modifier that was ordered more than once', () => {
    expect(lineRevenue({ quantity: 1, unitPrice: 100, modifiers: [{ price: 15, quantity: 3 }] })).toBe(145)
  })

  it('defaults a modifier without an explicit quantity to one', () => {
    expect(lineRevenue({ quantity: 1, unitPrice: 100, modifiers: [{ price: 15 }] })).toBe(115)
  })

  it('cannot double-count modifiers: the base is built from unitPrice, which never holds them', () => {
    // `OrderItem.total` is inconsistent here (502 lines exclude the modifiers,
    // 36 include them), which is exactly why revenue is NOT read from `total`.
    const line = { quantity: 1, unitPrice: 169, discountAmount: 0, modifiers: [{ price: 280, quantity: 1 }] }
    expect(lineBase(line)).toBe(169) // base never contains them
    expect(lineRevenue(line)).toBe(449) // added exactly once
  })

  // ── SOLD BY WEIGHT (16 lines, was over-reporting +117%) ───────────────────
  // `quantity` stays 1 and the kilos live in `weightQuantity`, so the old
  // formula charged a FULL kilo per weighing.

  it('charges kilos, not a whole unit — 240/kg × 0.435 kg = 104.40, not 240', () => {
    expect(lineRevenue({ quantity: 1, unitPrice: 240, discountAmount: 0, weightQuantity: 0.435 })).toBeCloseTo(104.4, 2)
  })

  it('keeps a non-weighted line on its quantity', () => {
    expect(lineUnits({ quantity: 3, weightQuantity: null })).toBe(3)
    expect(lineUnits({ quantity: 1, weightQuantity: 0.435 })).toBe(0.435)
  })

  it('emits SQL carrying all three terms, for the alias every report uses', () => {
    const sql = lineRevenueSql()

    expect(sql).toContain('COALESCE(oi."weightQuantity", oi."quantity")') // weight
    expect(sql).toContain('FROM "OrderItemModifier"') // modifiers
    expect(sql).toContain('- oi."discountAmount"') // discount
    expect(lineRevenueSql('x')).toContain('x."unitPrice"')
    // A line the delivery provider removed (`removedAt`) sold nothing: units, gross and net are 0.
    expect(lineUnitsSql()).toBe('(CASE WHEN oi."removedAt" IS NULL THEN COALESCE(oi."weightQuantity", oi."quantity") ELSE 0 END)')
  })

  it('SQL and JS agree — gross minus the discount, both including modifiers', () => {
    // The two implementations drift apart silently; pin the shape that makes
    // `net = gross − discounts` hold in the reports that show both.
    // (Same gross expression, minus the discount, inside the same `removedAt` guard.)
    // net = gross − descuento del renglón − su parte de los descuentos de cuenta (reparto, sin espejos).
    const cuenta = lineOrderDiscountSql().replace('(CASE WHEN oi."removedAt" IS NULL THEN ', '').replace(' ELSE 0 END)', '')
    expect(cuenta).toContain(`od."reparto"->'renglones'->>oi."id"`)
    expect(cuenta).toContain(`'espejo')::boolean, false) = false`)
    expect(lineRevenueSql()).toBe(lineGrossSql().replace(' ELSE 0 END)', ` - oi."discountAmount" - ${cuenta} ELSE 0 END)`))
    const line = { quantity: 1, unitPrice: 169, discountAmount: 20, modifiers: [{ price: 280, quantity: 1 }] }
    expect(lineGross(line)).toBe(449)
    expect(lineRevenue(line)).toBe(429)
  })
})

describe('lineRevenue — descuentos de CUENTA repartidos (gemelo de lineRevenueSql)', () => {
  const linea = { id: 'oi-1', quantity: 1, unitPrice: 600, discountAmount: 0 }
  it('resta su parte de las filas NO espejo (centavos ÷ 100) y no la de un espejo ni la de otro renglón', () => {
    const filas = [
      { reparto: { espejo: false, renglones: { 'oi-1': 9000, 'oi-2': 6000 } } },
      { reparto: { espejo: true, renglones: { 'oi-1': 2000 } } },
      { reparto: null },
      { reparto: { renglones: { 'oi-1': 500 } } }, // sin bandera: como el SQL (COALESCE(espejo, false))
    ]
    expect(lineRevenue(linea, filas)).toBeCloseTo(600 - 90 - 5, 2)
  })
  it('sin filas de descuento queda como antes', () => {
    expect(lineRevenue(linea, [])).toBe(600)
    expect(lineRevenue(linea)).toBe(600)
  })
})

describe('isItemLevelDiscount — only count a giveaway once', () => {
  it('counts a combo line, whose total is already net', () => {
    expect(isItemLevelDiscount(COMBO_LINE)).toBe(true)
  })

  it('counts a mobile cortesía (total 0, discount = the full list price)', () => {
    expect(isItemLevelDiscount({ quantity: 1, unitPrice: 280, discountAmount: 280, total: 0 })).toBe(true)
  })

  it('does NOT count a "Cobrar" cortesía whose line is still GROSS', () => {
    // total === unitPrice * quantity ⇒ the giveaway was booked on
    // Order.discountAmount instead. Counting it here would double it.
    expect(isItemLevelDiscount({ quantity: 1, unitPrice: 280, discountAmount: 280, total: 280 })).toBe(false)
  })

  it('ignores a line with no discount at all', () => {
    expect(isItemLevelDiscount({ quantity: 1, unitPrice: 50, discountAmount: 0, total: 50 })).toBe(false)
  })

  it('counts a combo piece with paid extras (total = list - share + extras)', () => {
    const pieza = { quantity: 1, unitPrice: 120, discountAmount: 12, total: 123, modifiers: [{ price: 15 }] }
    expect(isItemLevelDiscount({ ...pieza, orderPromotionId: 'p1' })).toBe(true)
  })

  it('does NOT count the same numbers on a normal line (no promotion)', () => {
    const linea = { quantity: 1, unitPrice: 120, discountAmount: 12, total: 123, modifiers: [{ price: 15 }] }
    expect(isItemLevelDiscount(linea)).toBe(false)
    expect(isItemLevelDiscount({ ...linea, orderPromotionId: null })).toBe(false)
  })

  it('ignores a promotion line with no discount', () => {
    expect(isItemLevelDiscount({ quantity: 1, unitPrice: 50, discountAmount: 0, total: 50, orderPromotionId: 'p1' })).toBe(false)
  })

  it('does NOT count a combo piece with a TPV cortesía (mirrored on the header)', () => {
    expect(
      isItemLevelDiscount({ quantity: 1, unitPrice: 120, discountAmount: 120, total: 108, orderPromotionId: 'p1', modifiers: [] }),
    ).toBe(false)
  })

  it('SQL twin: a promotion line also matches total = lineBase + modifiers', () => {
    const sql = isItemLevelDiscountSql('oi')
    expect(sql).toContain('oi."orderPromotionId" IS NOT NULL AND ABS(')
  })
})

describe('extras de un renglón con 2 o más piezas (hz:e1c9f36f:D2)', () => {
  // POS, TPV, kiosco, ligas y tienda en línea guardan el extra UNA vez con el precio de UNA pieza:
  // 2 hamburguesas de $50 con queso de $20 = $140 cobrados. Reservas y delivery lo guardan ya por todo el renglón.
  const pos = { quantity: 2, unitPrice: 50, total: 140, modifiers: [{ price: 20, quantity: 1 }] }

  it('POS: el extra se cobra por pieza — 2 × ($50 + $20) = $140, no $120', () => {
    expect(lineGross(pos)).toBe(140)
    expect(lineRevenue(pos)).toBe(140)
  })

  it('reserva (desde hz:e0a0a18d:D2): el extra ya viene por los 3 lugares — $300 + $30 = $330', () => {
    expect(lineGross({ quantity: 3, unitPrice: 100, total: 330, modifiers: [{ price: 30, quantity: 1 }] })).toBe(330)
  })

  it('reserva vieja (total sin el extra): también una sola vez — $330', () => {
    expect(lineGross({ quantity: 3, unitPrice: 100, total: 300, modifiers: [{ price: 30, quantity: 1 }] })).toBe(330)
  })

  it('el renglón de una reserva que la cajera juntó o separó a otra cuenta sigue en $330 (Codex r1)', () => {
    // Al juntar o separar, el renglón cambia de orden y la nueva no trae reserva: lo que decide es su propio total.
    expect(lineGross({ quantity: 3, unitPrice: 100, total: 330, modifiers: [{ price: 30, quantity: 1 }] })).toBe(330)
  })

  it('total en 0 sin un descuento que lo explique: el extra se cuenta una vez, como antes', () => {
    expect(lineGross({ quantity: 2, unitPrice: 50, total: 0, modifiers: [{ price: 20, quantity: 1 }] })).toBe(120)
  })

  it('delivery: el extra ya viene por el renglón — $100 + $40 = $140', () => {
    const rappi = { quantity: 2, unitPrice: 50, total: 140, originSystem: 'DELIVERY_PLATFORM', modifiers: [{ price: 40, quantity: 1 }] }
    expect(lineGross(rappi)).toBe(140)
  })

  it('un renglón que el POS agregó a la cuenta de una reserva sigue siendo por pieza — $140', () => {
    expect(lineGross(pos)).toBe(140)
  })

  it('una pieza: nada cambia ($50 + $20 = $70)', () => {
    expect(lineGross({ quantity: 1, unitPrice: 50, total: 70, modifiers: [{ price: 20, quantity: 1 }] })).toBe(70)
  })

  it('gemelo SQL: multiplica por la cantidad sólo si el total del renglón es por pieza, y nunca en delivery', () => {
    const sql = lineModifiersSql()
    expect(sql).toContain(`oi."originSystem" <> 'DELIVERY_PLATFORM'`)
    expect(sql).toContain(`CASE WHEN oi."total" = 0 THEN oi."discountAmount" ELSE oi."total" END`) // regalado: manda su descuento
    expect(sql).toContain(`THEN oi."quantity" ELSE 1 END`)
    expect(sql).not.toContain('reservationId')
    expect(lineGrossSql()).toContain(sql)
  })
})

describe('renglón regalado: el total quedó en $0 y lo regalado en su descuento (hz:dffff673:D1)', () => {
  const extra = [{ price: 20, quantity: 1 }]
  const regalado = { unitPrice: 50, total: 0, modifiers: extra }

  it.each([
    ['1 flan con extra', { ...regalado, quantity: 1, discountAmount: 70 }, 70],
    ['2 flanes con extra (dejaba −$20)', { ...regalado, quantity: 2, discountAmount: 140 }, 140],
    ['3 flanes con extra (dejaba −$40)', { ...regalado, quantity: 3, discountAmount: 210 }, 210],
    ['2 flanes sin extra', { ...regalado, quantity: 2, discountAmount: 100, modifiers: [] }, 100],
    ['2 flanes con el extra 3 veces', { ...regalado, quantity: 2, discountAmount: 220, modifiers: [{ price: 20, quantity: 3 }] }, 220],
    [
      'al centavo: 3 × ($33.33 + $6.67)',
      { quantity: 3, unitPrice: 33.33, total: 0, discountAmount: 120, modifiers: [{ price: 6.67 }] },
      120,
    ],
  ])('%s: bruto = lo regalado y deja $0 de venta', (_caso, renglon, bruto) => {
    expect(lineGross(renglon)).toBeCloseTo(bruto, 2)
    expect(lineRevenue(renglon)).toBeCloseTo(0, 2)
  })

  it.each([
    [
      'cortesía de la terminal: conserva su total',
      { quantity: 2, unitPrice: 50, total: 140, discountAmount: 140, modifiers: extra },
      140,
      0,
    ],
    ['descuento parcial', { quantity: 2, unitPrice: 50, total: 140, discountAmount: 40, modifiers: extra }, 140, 100],
    [
      'reserva regalada: el extra ya venía por renglón',
      { quantity: 3, unitPrice: 100, total: 0, discountAmount: 330, modifiers: [{ price: 30 }] },
      330,
      0,
    ],
    [
      'venta vieja regalada, cobrada con el extra una vez',
      { quantity: 2, unitPrice: 50, total: 0, discountAmount: 120, modifiers: extra },
      120,
      0,
    ],
    [
      'delivery: nunca por pieza, tampoco en $0',
      { quantity: 2, unitPrice: 50, total: 0, discountAmount: 180, originSystem: 'DELIVERY_PLATFORM', modifiers: [{ price: 40 }] },
      140,
      -40,
    ],
    [
      // Extra que resta: 2 × $50 − $10 = $90 por renglón. Su descuento de $80 coincide con 2 × ($50 − $10), pero el total no es 0.
      'el descuento sólo decide si el total quedó en 0',
      { quantity: 2, unitPrice: 50, total: 90, discountAmount: 80, modifiers: [{ price: -10 }] },
      90,
      10,
    ],
  ])('sin cambio — %s', (_caso, renglon, bruto, neto) => {
    expect(lineGross(renglon)).toBe(bruto)
    expect(lineRevenue(renglon)).toBe(neto)
  })
})

describe('shift top products — revenue is net of the line discount', () => {
  // La orden del único cobro del turno, como la regresa la base (el detalle la pide por id).
  const orderRow = (items: any[]) => ({
    id: 'order-1',
    orderNumber: 'A-1',
    total: 77.29,
    subtotal: 89,
    createdAt: new Date(),
    payments: [],
    items,
  })
  const shiftRow = (items: any[]) => {
    prismaMock.order.findMany.mockResolvedValue([orderRow(items)] as any)
    return {
      id: 'shift-1',
      venueId: 'venue-1',
      staffId: 'staff-1',
      startTime: new Date('2025-03-11T14:00:00.000Z'),
      endTime: new Date('2025-03-11T22:00:00.000Z'),
      startingCash: 0,
      endingCash: 0,
      staff: { id: 'staff-1', firstName: 'Ana', lastName: 'López', email: 'ana@example.test' },
      venue: { id: 'venue-1', name: 'Venue', timezone: 'America/Mexico_City' },
      // El detalle toma las órdenes de los cobros del turno (las cuentas cobradas), no de `Order.shiftId`;
      // `orders` sólo trae las del turno con un cobro sin turno (turnos sincronizados).
      orders: [],
      payments: [
        {
          id: 'pay-1',
          amount: 77.29,
          tipAmount: 0,
          method: 'CASH',
          type: 'REGULAR',
          processedById: null,
          orderId: 'order-1',
          createdAt: new Date(),
        },
      ],
    }
  }

  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('reports the discounted combo line at 77.29, not 89', async () => {
    prismaMock.shift.findFirst.mockResolvedValue(
      shiftRow([{ id: 'oi-1', ...COMBO_LINE, product: { id: 'p1', name: 'Tacos al Pastor' } }]) as any,
    )

    const shift = await getShiftById('venue-1', 'shift-1')
    const tacos = shift.topProducts.find((p: any) => p.name === 'Tacos al Pastor')

    expect(tacos.revenue).toBeCloseTo(77.29, 2)
    expect(tacos.quantity).toBe(1)
  })

  it('resta el descuento de CUENTA repartido al renglón (igual que lineRevenueSql)', async () => {
    const pizza = { id: 'oi-1', quantity: 1, unitPrice: 600, discountAmount: 0, total: 600, product: { id: 'p9', name: 'Pizza' } }
    const row = shiftRow([pizza])
    prismaMock.order.findMany.mockResolvedValue([
      { ...orderRow([pizza]), orderDiscounts: [{ reparto: { espejo: false, renglones: { 'oi-1': 9000 } } }] },
    ] as any)
    prismaMock.shift.findFirst.mockResolvedValue(row as any)
    const shift = await getShiftById('venue-1', 'shift-1')
    expect(shift.topProducts.find((p: any) => p.name === 'Pizza').revenue).toBe(510)
    expect((prismaMock.order.findMany.mock.calls[0][0] as any).select.orderDiscounts).toEqual({ select: { reparto: true } })
  })

  it('still reports an undiscounted line at full price (regression)', async () => {
    prismaMock.shift.findFirst.mockResolvedValue(
      shiftRow([{ id: 'oi-1', quantity: 2, unitPrice: 45, discountAmount: 0, total: 90, product: { id: 'p2', name: 'Cerveza' } }]) as any,
    )

    const shift = await getShiftById('venue-1', 'shift-1')
    const cerveza = shift.topProducts.find((p: any) => p.name === 'Cerveza')

    expect(cerveza.revenue).toBe(90)
    expect(cerveza.quantity).toBe(2)
  })

  it('counts the modifiers the customer paid for (169 + 280 = 449)', async () => {
    prismaMock.shift.findFirst.mockResolvedValue(
      shiftRow([
        {
          id: 'oi-1',
          quantity: 1,
          unitPrice: 169,
          discountAmount: 0,
          total: 449,
          modifiers: [
            { price: 250, quantity: 1 },
            { price: 30, quantity: 1 },
          ],
          product: { id: 'p3', name: 'Hamburguesa Doble' },
        },
      ]) as any,
    )

    const shift = await getShiftById('venue-1', 'shift-1')
    expect(shift.topProducts.find((p: any) => p.name === 'Hamburguesa Doble').revenue).toBe(449)
  })

  it('cobra el extra por pieza en el turno: 2 × ($50 + $20) = $140 (hz:e1c9f36f:D2)', async () => {
    prismaMock.shift.findFirst.mockResolvedValue(
      shiftRow([
        {
          id: 'item-x2',
          productName: 'Hamburguesa',
          quantity: 2,
          unitPrice: 50,
          discountAmount: 0,
          total: 140,
          originSystem: 'AVOQADO',
          modifiers: [{ price: 20, quantity: 1 }],
          product: { id: 'p-x2', name: 'Hamburguesa' },
        },
      ]) as any,
    )

    const shift = await getShiftById('venue-1', 'shift-1')

    expect(shift.topProducts.find((p: any) => p.name === 'Hamburguesa').revenue).toBe(140)
  })

  it('2 flanes con extra regalados dejan $0 y no le quitan venta al otro: $50, no $30 (hz:dffff673:D1)', async () => {
    const flan = { unitPrice: 50, originSystem: 'AVOQADO', product: { id: 'p-flan', name: 'Flan' } }
    prismaMock.shift.findFirst.mockResolvedValue(
      shiftRow([
        { ...flan, id: 'regalados', quantity: 2, total: 0, discountAmount: 140, modifiers: [{ price: 20, quantity: 1 }] },
        { ...flan, id: 'vendido', quantity: 1, total: 50, discountAmount: 0, modifiers: [] },
      ]) as any,
    )

    const shift = await getShiftById('venue-1', 'shift-1')

    expect(shift.topProducts.find((p: any) => p.name === 'Flan').revenue).toBe(50)
  })

  it('el renglón de una reserva cuenta el extra una vez: $300 + $30 = $330 (hz:e1c9f36f:D2)', async () => {
    const clase = {
      id: 'item-res',
      productName: 'Manicure',
      quantity: 3,
      unitPrice: 100,
      discountAmount: 0,
      total: 330,
      originSystem: 'AVOQADO',
      modifiers: [{ price: 30, quantity: 1 }],
      product: { id: 'p-res', name: 'Manicure' },
    }
    prismaMock.shift.findFirst.mockResolvedValue(shiftRow([clase]) as any)

    const shift = await getShiftById('venue-1', 'shift-1')

    expect(shift.topProducts.find((p: any) => p.name === 'Manicure').revenue).toBe(330)
  })

  it('charges a weighed item by the kilo (240/kg × 0.435 = 104.40, not 240)', async () => {
    prismaMock.shift.findFirst.mockResolvedValue(
      shiftRow([
        {
          id: 'oi-1',
          quantity: 1,
          unitPrice: 240,
          discountAmount: 0,
          weightQuantity: 0.435,
          total: 104.4,
          product: { id: 'p4', name: 'QA Jamón por kg' },
        },
      ]) as any,
    )

    const shift = await getShiftById('venue-1', 'shift-1')
    expect(shift.topProducts.find((p: any) => p.name === 'QA Jamón por kg').revenue).toBeCloseTo(104.4, 2)
  })

  it('keeps the per-line `price` column showing the UNIT price, not the net line', async () => {
    prismaMock.shift.findFirst.mockResolvedValue(
      shiftRow([{ id: 'oi-1', ...COMBO_LINE, product: { id: 'p1', name: 'Tacos al Pastor' } }]) as any,
    )

    const shift = await getShiftById('venue-1', 'shift-1')
    expect(shift.orders[0].items[0].price).toBe(89)
  })
})

describe('lineGross / lineRevenue — extras de un combo (hamburguesa $120 + papas $80 de lista, combo $180, queso $15)', () => {
  // Lo que el motor deja: cada pieza con su parte del combo en `unitPrice`/`discountAmount` y el extra como modificador.
  // Hamburguesa: lista 120, combo la deja en 108 (descuento 12) + queso 15. Papas: lista 80, combo 72 (descuento 8).
  const lineas = [
    { quantity: 1, unitPrice: 120, discountAmount: 12, modifiers: [{ price: 15, quantity: 1 }] },
    { quantity: 1, unitPrice: 80, discountAmount: 8, modifiers: [] },
  ]

  it('Σ lineGross = 215 (lista $200 + extra $15)', () => {
    expect(lineas.reduce((a, l) => a + lineGross(l), 0)).toBe(215)
  })

  it('Σ lineRevenue = 195 (combo $180 + extra $15)', () => {
    expect(lineas.reduce((a, l) => a + lineRevenue(l), 0)).toBe(195)
  })
})
