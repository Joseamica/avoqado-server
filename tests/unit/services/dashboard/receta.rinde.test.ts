/**
 * D13 (hz:ddfcd1d0:D13): las cantidades de una receta son de la TANDA, y la tanda rinde `portionYield` porciones
 * («Porciones por receta» en el DASHBOARD, que promete «el sistema prorratea los ingredientes al vender 1 taco»).
 * El costo ya dividía; la venta y la disponibilidad no: con «rinde 24», vender 1 concha descontaba la harina de las 24.
 *
 * Una prueba por cada camino que mueve o mide existencias con la receta, y la regresión de rinde 1 en cada uno.
 */
import { Prisma } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'

import { prismaMock } from '../../../__helpers__/setup'
import { paraElAlmacen, porPorcion } from '../../../../src/services/dashboard/recipe-cost-calculator'
import { getProductInventoryStatus } from '../../../../src/services/dashboard/productInventoryIntegration.service'
import { computeInventoryAvailability } from '../../../../src/services/dashboard/product.dashboard.service'
import { restockItem } from '../../../../src/services/dashboard/inventoryRestock.service'
import { buildReservationSpecs, finalizeAreaTicketPaymentInTransaction } from '../../../../src/services/mobile/areaTicketV7.mobile.service'
import { deductStockForRecipe } from '../../../../src/services/dashboard/rawMaterial.service'
import * as fifo from '../../../../src/services/dashboard/fifoBatch.service'
import * as rawMaterialService from '../../../../src/services/dashboard/rawMaterial.service'

const venueId = 'venue-1'

describe('porPorcion', () => {
  it('divide la cantidad de la tanda entre lo que rinde', () => {
    expect(porPorcion(new Decimal(1000), 24).toFixed(3)).toBe('41.667')
    expect(porPorcion(new Decimal(90), 3).toString()).toBe('30')
  })
  it('rinde 1, vacío o inválido = la cantidad tal cual (nunca frena una venta)', () => {
    for (const rinde of [1, 0, -2, 1.5, null, undefined]) expect(porPorcion(new Decimal(90), rinde as any).toString()).toBe('90')
  })
})

describe('paraElAlmacen (3 decimales, como la existencia y los movimientos)', () => {
  it('redondea a 3 decimales y nunca deja en 0 lo que la receta pide', () => {
    expect(paraElAlmacen('0.0015').toFixed(3)).toBe('0.002')
    expect(paraElAlmacen('41.6666666').toFixed(3)).toBe('41.667')
    expect(paraElAlmacen('0.0004').toFixed(3)).toBe('0.001') // Codex #1: un apartado de 0 frenaba el vale
    expect(paraElAlmacen(0).toFixed(3)).toBe('0.000')
  })
})

describe('venta por receta (deductStockForRecipe)', () => {
  let deducido: Array<{ rawMaterialId: string; qty: string }>
  beforeEach(() => {
    jest.clearAllMocks()
    deducido = []
    jest.spyOn(fifo, 'deductStockFIFOInTx').mockImplementation(async (_tx: any, _v: any, rawMaterialId: string, qty: any) => {
      deducido.push({ rawMaterialId, qty: new Decimal(qty).toFixed(3) })
      return [] as any
    })
    prismaMock.$transaction.mockImplementation(async (arg: any) => (typeof arg === 'function' ? arg(prismaMock) : Promise.all(arg)))
    prismaMock.rawMaterial.findUnique.mockResolvedValue(null as any)
  })
  afterEach(() => jest.restoreAllMocks())

  const receta = (portionYield: number) =>
    prismaMock.recipe.findUnique.mockResolvedValue({
      id: 'r1',
      productId: 'p-concha',
      portionYield,
      product: { id: 'p-concha', name: 'Concha' },
      lines: [
        {
          id: 'l1',
          rawMaterialId: 'rm-harina',
          quantity: new Decimal(1),
          unit: 'KILOGRAM',
          isOptional: false,
          isVariable: false,
          linkedModifierGroupId: null,
          rawMaterial: { id: 'rm-harina', name: 'Harina', unit: 'GRAM' },
        },
      ],
    } as any)

  it('rinde 24: vender 2 conchas descuenta 2/24 de la harina (83.333 g), no la tanda doble', async () => {
    receta(24)
    await deductStockForRecipe(venueId, 'p-concha', 2, 'o1')
    expect(deducido).toEqual([{ rawMaterialId: 'rm-harina', qty: '83.333' }])
  })

  it('Codex #6: 0.006 kg que rinde 4 descuenta 0.002 kg exactos (movimiento y existencia con los mismos 3 decimales)', async () => {
    prismaMock.recipe.findUnique.mockResolvedValue({
      id: 'r1',
      productId: 'p-concha',
      portionYield: 4,
      product: { id: 'p-concha', name: 'Concha' },
      lines: [
        {
          id: 'l1',
          rawMaterialId: 'rm-sal',
          quantity: new Decimal('0.006'),
          unit: 'KILOGRAM',
          isOptional: false,
          isVariable: false,
          linkedModifierGroupId: null,
          rawMaterial: { id: 'rm-sal', name: 'Sal', unit: 'KILOGRAM' },
        },
      ],
    } as any)
    await deductStockForRecipe(venueId, 'p-concha', 1, 'o1')
    expect(deducido).toEqual([{ rawMaterialId: 'rm-sal', qty: '0.002' }])
  })

  it('regresión rinde 1: vender 2 descuenta 2 kg', async () => {
    receta(1)
    await deductStockForRecipe(venueId, 'p-concha', 2, 'o1')
    expect(deducido).toEqual([{ rawMaterialId: 'rm-harina', qty: '2000.000' }])
  })
})

describe('devolución que repone (restockItem, RECIPE)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.spyOn(rawMaterialService, 'adjustStock').mockResolvedValue({} as any)
    prismaMock.product.findUnique.mockResolvedValue({ id: 'p2', name: 'Taco', inventoryMethod: 'RECIPE', trackInventory: true } as any)
  })
  afterEach(() => jest.restoreAllMocks())

  it.each([
    [3, 20],
    [1, 60],
  ])('rinde %s: devolver 2 regresa %s g (lo mismo que se descontó)', async (portionYield, esperado) => {
    prismaMock.recipe.findUnique.mockResolvedValue({
      id: 'r1',
      portionYield,
      lines: [
        {
          rawMaterialId: 'rm1',
          quantity: new Decimal(30),
          unit: 'GRAM',
          isOptional: false,
          isVariable: false,
          rawMaterial: { id: 'rm1', name: 'Harina', unit: 'GRAM' },
        },
      ],
    } as any)
    await restockItem({ venueId, productId: 'p2', quantity: 2, refundPaymentId: 'rf1' })
    // `null`: lo regresó un reembolso, no es un ajuste a mano (hz:5b427945:D1)
    expect(rawMaterialService.adjustStock).toHaveBeenCalledWith(
      venueId,
      'rm1',
      expect.objectContaining({ quantity: esperado }),
      undefined,
      null,
    )
  })

  it('Codex #4: renglón en kg e insumo en g ⇒ regresa los mismos 83.333 g que descontó la venta (antes 1 kg volvía como 1 g)', async () => {
    prismaMock.recipe.findUnique.mockResolvedValue({
      id: 'r1',
      portionYield: 24,
      lines: [
        {
          rawMaterialId: 'rm1',
          quantity: new Decimal(1),
          unit: 'KILOGRAM',
          isOptional: false,
          isVariable: false,
          rawMaterial: { id: 'rm1', name: 'Harina', unit: 'GRAM' },
        },
      ],
    } as any)
    await restockItem({ venueId, productId: 'p2', quantity: 2, refundPaymentId: 'rf1' })
    expect(rawMaterialService.adjustStock).toHaveBeenCalledWith(
      venueId,
      'rm1',
      expect.objectContaining({ quantity: 83.333 }),
      undefined,
      null,
    )
  })
})

describe('disponibilidad en el panel y en el POS (computeInventoryAvailability)', () => {
  const producto = (portionYield: number) => ({
    trackInventory: true,
    inventoryMethod: 'RECIPE',
    recipe: {
      portionYield,
      lines: [{ quantity: 1000, unit: 'GRAM', rawMaterial: { id: 'rm', name: 'Harina', unit: 'GRAM', currentStock: 1500 } }],
    },
  })
  it('rinde 24 con 1.5 kg de harina: alcanzan 36 conchas, no 1', () => {
    const r = computeInventoryAvailability(producto(24))
    expect(r.availableQuantity).toBe(36)
    expect(r.limitingIngredient?.maxPortions).toBe(36)
    expect(r.insufficientIngredients).toEqual([])
  })
  it('regresión rinde 1: alcanza 1', () => {
    expect(computeInventoryAvailability(producto(1)).availableQuantity).toBe(1)
  })
  it('Codex #7: 0.100 kg que rinde 2 con 0.150 kg alcanzan 3 (en JS 0.15/0.05 da 2.999…)', () => {
    const r = computeInventoryAvailability({
      trackInventory: true,
      inventoryMethod: 'RECIPE',
      recipe: {
        portionYield: 2,
        lines: [{ quantity: 0.1, unit: 'KILOGRAM', rawMaterial: { id: 'rm', name: 'Harina', unit: 'KILOGRAM', currentStock: 0.15 } }],
      },
    })
    expect(r.availableQuantity).toBe(3)
    expect(r.limitingIngredient?.maxPortions).toBe(3)
  })
})

describe('D2 · ingrediente opcional agotado (hz:67ccb3a5:D2)', () => {
  // La venta (deductStockForRecipe), la caja de la TPV y Uber/Rappi saltan los opcionales: el panel y el POS también.
  const producto = (lines: any[]) => ({ trackInventory: true, inventoryMethod: 'RECIPE', recipe: { portionYield: 1, lines } })
  const pan = (stock: number) => ({
    quantity: 1,
    unit: 'UNIT',
    isOptional: false,
    rawMaterial: { id: 'rm-pan', name: 'Pan', unit: 'UNIT', currentStock: stock },
  })
  const aguacate = {
    quantity: 1,
    unit: 'UNIT',
    isOptional: true,
    rawMaterial: { id: 'rm-aguacate', name: 'Aguacate', unit: 'UNIT', currentStock: 0 },
  }

  it('opcional en 0 y obligatorio con 5: alcanzan 5, y el opcional no sale como faltante ni cuello de botella', () => {
    const r = computeInventoryAvailability(producto([pan(5), aguacate]))
    expect(r.availableQuantity).toBe(5)
    expect(r.limitingIngredient?.rawMaterialId).toBe('rm-pan')
    expect(r.insufficientIngredients).toEqual([])
  })
  it('regresión: obligatorio agotado ⇒ 0 y sale como faltante', () => {
    const r = computeInventoryAvailability(producto([pan(0), aguacate]))
    expect(r.availableQuantity).toBe(0)
    expect(r.limitingIngredient?.rawMaterialId).toBe('rm-pan')
    expect(r.insufficientIngredients?.map(i => i.rawMaterialId)).toEqual(['rm-pan'])
  })
  it('sólo opcionales: cuentan todos, como antes de D2 (si no, la TPV decía «No disponible» con insumos de sobra; Codex compat #3)', () => {
    const conAguacate = { ...aguacate, rawMaterial: { ...aguacate.rawMaterial, currentStock: 4 } }
    const r = computeInventoryAvailability(producto([conAguacate]))
    expect(r.availableQuantity).toBe(4)
    expect(r.limitingIngredient?.rawMaterialId).toBe('rm-aguacate')
    expect(r.insufficientIngredients).toEqual([])
  })
})

describe('piezas exactas al límite (Codex r2 #3)', () => {
  it('tanda de 0.020 kg que rinde 3 con 0.020 kg: alcanzan 3 en el panel', () => {
    const r = computeInventoryAvailability({
      trackInventory: true,
      inventoryMethod: 'RECIPE',
      recipe: {
        portionYield: 3,
        lines: [{ quantity: 0.02, unit: 'KILOGRAM', rawMaterial: { id: 'rm', name: 'Sal', unit: 'KILOGRAM', currentStock: 0.02 } }],
      },
    })
    expect(r.availableQuantity).toBe(3)
  })
})

describe('revisión de la caja antes de cobrar (getProductInventoryStatus)', () => {
  beforeEach(() => jest.clearAllMocks())
  it('Codex #5: receta de 1,000 g que rinde 24 con 0.100 kg de harina ⇒ alcanzan 2, no «agotado»', async () => {
    prismaMock.product.findUnique.mockResolvedValue({
      id: 'p-concha',
      trackInventory: true,
      inventoryMethod: 'RECIPE',
      recipe: {
        portionYield: 24,
        totalCost: new Decimal(10),
        lines: [
          {
            quantity: new Decimal(1000),
            unit: 'GRAM',
            isOptional: false,
            rawMaterial: { id: 'rm', name: 'Harina', unit: 'KILOGRAM', currentStock: new Decimal('0.100'), reorderPoint: new Decimal(0) },
          },
        ],
      },
    } as any)
    const r: any = await getProductInventoryStatus(venueId, 'p-concha')
    expect(r.maxPortions).toBe(2)
    expect(r.available).toBe(true)
  })

  const conHarina = (portionYield: number, tanda: string, unit: string, stock: string) =>
    prismaMock.product.findUnique.mockResolvedValue({
      id: 'p-concha',
      trackInventory: true,
      inventoryMethod: 'RECIPE',
      recipe: {
        portionYield,
        totalCost: new Decimal(10),
        lines: [
          {
            quantity: new Decimal(tanda),
            unit,
            isOptional: false,
            rawMaterial: { id: 'rm', name: 'Harina', unit: 'KILOGRAM', currentStock: new Decimal(stock), reorderPoint: new Decimal(0) },
          },
        ],
      },
    } as any)

  it('Codex r2 #3: tanda de 0.100 kg que rinde 6 con 0.100 kg ⇒ alcanzan 6, no 5', async () => {
    conHarina(6, '0.100', 'KILOGRAM', '0.100')
    expect(((await getProductInventoryStatus(venueId, 'p-concha')) as any).maxPortions).toBe(6)
  })

  it('Codex r2 #5: el faltante dice lo requerido en la unidad del insumo (0.0417 kg, no 41.67)', async () => {
    conHarina(24, '1000', 'GRAM', '0.010')
    const r: any = await getProductInventoryStatus(venueId, 'p-concha')
    expect(r.maxPortions).toBe(0)
    expect(r.insufficientIngredients).toHaveLength(1)
    expect(r.insufficientIngredients[0].required).toBeCloseTo(0.041667, 5)
    expect(r.insufficientIngredients[0].unit).toBe('KILOGRAM')
  })
})

describe('vale por área al emitir (buildReservationSpecs)', () => {
  beforeEach(() => jest.clearAllMocks())

  const armar = (portionYield: number, linkedYield: number) => {
    prismaMock.product.findMany.mockResolvedValue([
      {
        id: 'p-concha',
        name: 'Concha',
        trackInventory: true,
        inventoryMethod: 'RECIPE',
        inventory: null,
        recipe: {
          portionYield,
          lines: [
            {
              quantity: new Prisma.Decimal(1200),
              unit: 'GRAM',
              isOptional: false,
              rawMaterial: { id: 'rm-harina', name: 'Harina', unit: 'GRAM' },
            },
          ],
        },
      },
    ] as any)
    prismaMock.modifier.findMany.mockResolvedValue([
      {
        id: 'mod-salsa',
        groupId: 'g1',
        inventoryMode: 'ADDITION',
        rawMaterial: null,
        quantityPerUnit: null,
        unit: null,
        linkedProduct: {
          id: 'p-salsa',
          name: 'Salsa',
          venueId,
          trackInventory: true,
          inventoryMethod: 'RECIPE',
          soldByWeight: false,
          inventory: null,
          recipe: {
            portionYield: linkedYield,
            lines: [
              {
                quantity: new Prisma.Decimal(500),
                unit: 'GRAM',
                isOptional: false,
                rawMaterial: { id: 'rm-chile', name: 'Chile', unit: 'GRAM' },
              },
            ],
          },
        },
      },
    ] as any)
  }

  it('rinde 12 (y la salsa ligada rinde 10): 2 conchas apartan 200 g de harina y 100 g de chile', async () => {
    armar(12, 10)
    const specs = await buildReservationSpecs(
      venueId,
      [{ clientLineId: 'l1', modifierIds: ['mod-salsa'] }] as any,
      [{ productId: 'p-concha', quantity: '2', weightKg: null }] as any,
    )
    const porDestino = Object.fromEntries(specs.map((s: any) => [s.inventoryId, new Decimal(s.quantityBaseUnits).toFixed(3)]))
    expect(porDestino).toEqual({ 'rm-harina': '200.000', 'rm-chile': '100.000' })
  })

  it('regresión rinde 1: aparta la tanda por pieza', async () => {
    armar(1, 1)
    const specs = await buildReservationSpecs(
      venueId,
      [{ clientLineId: 'l1', modifierIds: ['mod-salsa'] }] as any,
      [{ productId: 'p-concha', quantity: '2', weightKg: null }] as any,
    )
    const porDestino = Object.fromEntries(specs.map((s: any) => [s.inventoryId, new Decimal(s.quantityBaseUnits).toFixed(3)]))
    expect(porDestino).toEqual({ 'rm-harina': '2400.000', 'rm-chile': '1000.000' })
  })
})

describe('vale cobrado sin reserva (finalizeAreaTicketPaymentInTransaction)', () => {
  const orderId = 'order-vale'
  const sessionId = 'session-vale'
  const sqlText = (q: any) => (q && typeof q === 'object' && 'strings' in q ? Array.from(q.strings as string[]).join(' ') : String(q))
  let restado: string[]

  beforeEach(() => {
    jest.clearAllMocks()
    restado = []
    prismaMock.areaTicketCheckoutSession.findFirst.mockResolvedValue({ id: sessionId, orderId, status: 'PAYMENT_PENDING' } as any)
    prismaMock.areaTicket.findMany.mockResolvedValue([])
    prismaMock.order.findFirst.mockResolvedValue({ paymentStatus: 'PAID', status: 'COMPLETED' } as any)
    prismaMock.areaTicketPaymentAttempt.findFirst.mockResolvedValue({ id: 'att', status: 'PENDING', paymentId: null } as any)
    prismaMock.areaTicketInventoryReservation.findMany.mockResolvedValue([])
    prismaMock.areaTicketInventoryReservation.aggregate.mockResolvedValue({ _sum: { quantityBaseUnits: null } } as any)
    prismaMock.areaTicketPaymentAttempt.update.mockResolvedValue({} as any)
    prismaMock.areaTicketCheckoutSession.update.mockResolvedValue({} as any)
    prismaMock.rawMaterialMovement.create.mockImplementation((async ({ data }: any) => {
      restado.push(new Decimal(data.quantity).neg().toFixed(3))
      return { id: 'mov' }
    }) as any)
    prismaMock.stockBatch.update.mockResolvedValue({} as any)
    prismaMock.rawMaterial.update.mockResolvedValue({} as any)
    prismaMock.$queryRaw.mockImplementation((async (query: unknown) => {
      const sql = sqlText(query)
      if (sql.includes('FROM "RawMaterial"')) return [{ id: 'rm-harina', currentStock: new Prisma.Decimal('5000'), unit: 'GRAM' }]
      if (sql.includes('StockBatch'))
        return [{ id: 'b1', remainingQuantity: new Prisma.Decimal('5000'), costPerUnit: new Prisma.Decimal('0.02') }]
      return []
    }) as any)
  })

  const conRinde = (portionYield: number) =>
    prismaMock.orderItem.findMany.mockResolvedValue([
      {
        id: 'item-1',
        areaTicketLineId: null,
        areaTicketLine: null,
        quantity: 2,
        weightQuantity: null,
        product: {
          id: 'p-concha',
          name: 'Concha',
          trackInventory: true,
          inventoryMethod: 'RECIPE',
          inventory: null,
          recipe: {
            portionYield,
            lines: [
              {
                quantity: new Prisma.Decimal(1200),
                unit: 'GRAM',
                isOptional: false,
                isVariable: false,
                linkedModifierGroupId: null,
                rawMaterial: { id: 'rm-harina', name: 'Harina', unit: 'GRAM' },
              },
            ],
          },
        },
        modifiers: [],
      },
    ] as any)

  const cobrar = () =>
    finalizeAreaTicketPaymentInTransaction(prismaMock as any, {
      venueId,
      orderId,
      paymentId: 'pay-1',
      fullyPaid: true,
      staffId: 'staff-1',
      locked: { sessionId, attemptId: 'att' },
    })

  it('rinde 12: 2 conchas restan 200 g de harina', async () => {
    conRinde(12)
    await cobrar()
    expect(restado).toEqual(['200.000'])
  })

  it('regresión rinde 1: 2 conchas restan 2,400 g', async () => {
    conRinde(1)
    await cobrar()
    expect(restado).toEqual(['2400.000'])
  })
})

describe('tope de piezas (Codex compat #2)', () => {
  it('nunca pasa de 999,999,999: ANDROID, WINDOWS y la TPV leen el número como Int y uno mayor tumba el catálogo', () => {
    const r = computeInventoryAvailability({
      trackInventory: true,
      inventoryMethod: 'RECIPE',
      recipe: {
        portionYield: 2500,
        lines: [
          {
            quantity: 0.001,
            unit: 'KILOGRAM',
            isOptional: false,
            rawMaterial: { id: 'rm', name: 'Sal', unit: 'KILOGRAM', currentStock: 1000 },
          },
        ],
      },
    })
    expect(r.availableQuantity).toBe(999_999_999)
  })
})
