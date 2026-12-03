/**
 * Vales por área: los EXTRAS salen del almacén a 3 decimales, igual que la receta (pizarrón hz:7dc9092c:D4, residuo de hz:a66e7173:D4).
 *
 * Antes, un extra de 12.5 g de un insumo que se guarda en kilos apartaba y consumía 0.0125 kg: la columna del movimiento lo guardaba como
 * −0.013 y la del lote/existencia restaba 0.012 (1.000 − 0.0125 = 0.9875 → 0.988). Ahora la SUMA del renglón por insumo sale con
 * `paraElAlmacen` al apartar y al cobrar (la misma regla), así lo apartado es EXACTAMENTE lo que el cobro consume, también con el
 * extra repetido (N filas de 1 o una de N) y con un vale emitido ANTES de este cambio (Postgres ya guardaba esa suma redondeada:
 * Codex r1 #1).
 */
import { Prisma } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import { prismaMock } from '../../../__helpers__/setup'
import { buildReservationSpecs, finalizeAreaTicketPaymentInTransaction } from '@/services/mobile/areaTicketV7.mobile.service'

const venueId = 'venue-1'

/** Extra «Queso extra»: 12.5 g de un insumo que el almacén lleva en KILOS. */
const quesoExtra = {
  id: 'mod-queso',
  groupId: 'g-extras',
  inventoryMode: 'ADDITION',
  rawMaterialId: 'rm-queso',
  rawMaterial: { id: 'rm-queso', name: 'Queso', unit: 'KILOGRAM' },
  quantityPerUnit: new Prisma.Decimal('12.5'),
  unit: 'GRAM',
  linkedProduct: null,
}

/** Extra «Salsa de la casa»: ligado a un platillo por receta que usa 12.5 g de chile (en kilos) por porción. */
const salsaLigada = {
  id: 'mod-salsa',
  groupId: 'g-salsas',
  inventoryMode: 'ADDITION',
  rawMaterialId: null,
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
      portionYield: 1,
      lines: [
        {
          quantity: new Prisma.Decimal('12.5'),
          unit: 'GRAM',
          isOptional: false,
          rawMaterial: { id: 'rm-chile', name: 'Chile', unit: 'KILOGRAM' },
        },
      ],
    },
  },
}

const paquete = { id: 'p-tostada', name: 'Tostada', trackInventory: false, inventoryMethod: null, inventory: null, recipe: null }

async function apartado(modifierIds: string[], quantity = '1'): Promise<Record<string, string>> {
  prismaMock.product.findMany.mockResolvedValue([paquete] as any)
  prismaMock.modifier.findMany.mockResolvedValue([quesoExtra, salsaLigada] as any)
  const specs = await buildReservationSpecs(
    venueId,
    [{ clientLineId: 'l1', modifierIds }] as any,
    [{ productId: 'p-tostada', quantity, weightKg: null }] as any,
  )
  return Object.fromEntries(specs.map((s: any) => [s.inventoryId, new Decimal(s.quantityBaseUnits).toString()]))
}

describe('Vale por área · lo que APARTA un extra al emitir', () => {
  beforeEach(() => jest.clearAllMocks())

  it('12.5 g de un insumo en kilos aparta 0.013 kg (3 decimales), no 0.0125', async () => {
    expect(await apartado(['mod-queso'])).toEqual({ 'rm-queso': '0.013' })
  })

  it('elegido 2 veces aparta la suma redondeada: 0.025 (lo mismo que ya guardaba Postgres)', async () => {
    expect(await apartado(['mod-queso', 'mod-queso'])).toEqual({ 'rm-queso': '0.025' })
  })

  it('elegido 3 veces aparta 0.0375 → 0.038', async () => {
    expect(await apartado(['mod-queso', 'mod-queso', 'mod-queso'])).toEqual({ 'rm-queso': '0.038' })
  })

  it('extra ligado a un platillo por receta: 2 veces aparta 2 × 0.013 = 0.026 de chile', async () => {
    expect(await apartado(['mod-salsa', 'mod-salsa'])).toEqual({ 'rm-chile': '0.026' })
  })

  it('regresión: 30 g de un insumo en gramos con 2 piezas sigue apartando 60', async () => {
    prismaMock.product.findMany.mockResolvedValue([paquete] as any)
    prismaMock.modifier.findMany.mockResolvedValue([
      { ...quesoExtra, rawMaterial: { id: 'rm-queso', name: 'Queso', unit: 'GRAM' }, quantityPerUnit: new Prisma.Decimal('30') },
    ] as any)
    const specs = await buildReservationSpecs(
      venueId,
      [{ clientLineId: 'l1', modifierIds: ['mod-queso'] }] as any,
      [{ productId: 'p-tostada', quantity: '2', weightKg: null }] as any,
    )
    expect(specs.map((s: any) => new Decimal(s.quantityBaseUnits).toString())).toEqual(['60'])
  })
})

describe('Vale por área · lo que CONSUME un extra al cobrar (finalizeAreaTicketPaymentInTransaction)', () => {
  const orderId = 'order-vale'
  const sessionId = 'session-vale'
  const sqlText = (q: any) => (q && typeof q === 'object' && 'strings' in q ? Array.from(q.strings as string[]).join(' ') : String(q))
  let movimientos: Array<{ insumo: string; cantidad: string }>
  let lotes: Array<{ lote: string; queda: string }>
  let existencias: Array<{ insumo: string; queda: string }>
  /** Lo que el vale apartó por (renglón, insumo): el cobro lo da por cubierto. */
  let cubierto: Array<{ areaTicketLineId: string; inventoryKind: string; inventoryId: string; quantityBaseUnits: Prisma.Decimal }>

  beforeEach(() => {
    jest.clearAllMocks()
    movimientos = []
    lotes = []
    existencias = []
    cubierto = []
    prismaMock.areaTicketCheckoutSession.findFirst.mockResolvedValue({ id: sessionId, orderId, status: 'PAYMENT_PENDING' } as any)
    prismaMock.areaTicket.findMany.mockResolvedValue([])
    prismaMock.order.findFirst.mockResolvedValue({ paymentStatus: 'PAID', status: 'COMPLETED' } as any)
    prismaMock.areaTicketPaymentAttempt.findFirst.mockResolvedValue({ id: 'att', status: 'PENDING', paymentId: null } as any)
    // La sesión no trae apartados ACTIVE por consumir; la cobertura por renglón sale de `cubierto`.
    prismaMock.areaTicketInventoryReservation.findMany.mockImplementation((async (args: any) =>
      args?.where?.areaTicketLineId ? cubierto : []) as any)
    prismaMock.areaTicketInventoryReservation.aggregate.mockResolvedValue({ _sum: { quantityBaseUnits: null } } as any)
    prismaMock.areaTicketPaymentAttempt.update.mockResolvedValue({} as any)
    prismaMock.areaTicketCheckoutSession.update.mockResolvedValue({} as any)
    prismaMock.rawMaterialMovement.create.mockImplementation((async ({ data }: any) => {
      movimientos.push({ insumo: data.rawMaterialId, cantidad: new Decimal(data.quantity).neg().toString() })
      return { id: 'mov' }
    }) as any)
    prismaMock.stockBatch.update.mockImplementation((async ({ where, data }: any) => {
      lotes.push({ lote: where.id, queda: new Decimal(data.remainingQuantity).toString() })
      return {}
    }) as any)
    prismaMock.rawMaterial.update.mockImplementation((async ({ where, data }: any) => {
      existencias.push({ insumo: where.id, queda: new Decimal(data.currentStock).toString() })
      return {}
    }) as any)
    prismaMock.$queryRaw.mockImplementation((async (query: unknown) => {
      const sql = sqlText(query)
      if (sql.includes('FROM "RawMaterial"')) return [{ id: 'rm', currentStock: new Prisma.Decimal('1.000'), unit: 'KILOGRAM' }]
      if (sql.includes('StockBatch'))
        return [{ id: 'b1', remainingQuantity: new Prisma.Decimal('1.000'), costPerUnit: new Prisma.Decimal('200') }]
      return []
    }) as any)
  })

  /** Un renglón de vale con UN extra en varias filas (`filas` = la cantidad de cada OrderItemModifier). */
  const renglonFilas = (modifier: any, filas: number[], areaTicketLineId: string | null = null) =>
    prismaMock.orderItem.findMany.mockResolvedValue([
      {
        id: 'item-1',
        areaTicketLineId,
        areaTicketLine: areaTicketLineId ? { modifiersSnapshot: [] } : null,
        quantity: 1,
        weightQuantity: null,
        product: paquete,
        modifiers: filas.map(veces => ({ quantity: veces, modifier })),
      },
    ] as any)
  /** Una sola fila con quantity = veces. */
  const renglon = (modifier: any, veces: number, areaTicketLineId: string | null = null) =>
    renglonFilas(modifier, [veces], areaTicketLineId)

  const cobrar = () =>
    finalizeAreaTicketPaymentInTransaction(prismaMock as any, {
      venueId,
      orderId,
      paymentId: 'pay-1',
      fullyPaid: true,
      staffId: 'staff-1',
      locked: { sessionId, attemptId: 'att' },
    })

  it('sin apartado: 12.5 g en kilos mueve 0.013 y el lote y la existencia bajan 0.013 (antes −0.013 / −0.012)', async () => {
    renglon(quesoExtra, 1)
    await cobrar()
    expect(movimientos).toEqual([{ insumo: 'rm-queso', cantidad: '0.013' }])
    expect(lotes).toEqual([{ lote: 'b1', queda: '0.987' }])
    expect(existencias).toEqual([{ insumo: 'rm-queso', queda: '0.987' }])
  })

  it('sin apartado: el extra con cantidad 2 mueve 0.025 y el lote baja 0.025', async () => {
    renglon(quesoExtra, 2)
    await cobrar()
    expect(movimientos).toEqual([{ insumo: 'rm-queso', cantidad: '0.025' }])
    expect(lotes).toEqual([{ lote: 'b1', queda: '0.975' }])
  })

  it('sin apartado: 3 filas de 1 vez mueven 0.038 (la suma redondeada), igual que una fila de 3', async () => {
    renglonFilas(quesoExtra, [1, 1, 1])
    await cobrar()
    expect(movimientos).toEqual([{ insumo: 'rm-queso', cantidad: '0.038' }])
    movimientos = []
    renglon(quesoExtra, 3)
    await cobrar()
    expect(movimientos).toEqual([{ insumo: 'rm-queso', cantidad: '0.038' }])
  })

  it('sin apartado: el extra ligado a un platillo con cantidad 2 mueve 2 × 0.013 = 0.026 de chile', async () => {
    renglon(salsaLigada, 2)
    await cobrar()
    expect(movimientos).toEqual([{ insumo: 'rm-chile', cantidad: '0.026' }])
  })

  describe('vale emitido ANTES de este cambio (Codex r1 #1)', () => {
    // Antes se apartaba la suma cruda y Postgres la guardaba a 3 decimales: 2 × 0.0125 = 0.025 y 3 × 0.0125 = 0.0375 → 0.038. El cobro de
    // ahora tiene que encontrarlo cubierto: sin milésima de más y sin el 409 del freno al armar.
    for (const [veces, guardado] of [
      [1, '0.013'],
      [2, '0.025'],
      [3, '0.038'],
    ] as const) {
      it(`extra de insumo ${veces} vez/veces, guardado ${guardado}: cubierto, sin movimiento suelto`, async () => {
        cubierto = [
          {
            areaTicketLineId: 'line-1',
            inventoryKind: 'RAW_MATERIAL',
            inventoryId: 'rm-queso',
            quantityBaseUnits: new Prisma.Decimal(guardado),
          },
        ]
        renglonFilas(quesoExtra, Array(veces).fill(1), 'line-1')
        await cobrar()
        expect(movimientos).toEqual([])
      })
    }
  })

  describe('apartado == consumido con el extra 2 veces o más', () => {
    for (const [nombre, modifier, insumo] of [
      ['insumo', quesoExtra, 'rm-queso'],
      ['ligado a platillo', salsaLigada, 'rm-chile'],
    ] as const) {
      for (const veces of [2, 3]) {
        for (const forma of ['filas de 1', 'una fila']) {
          it(`${nombre}, ${veces} veces (${forma}): lo apartado cubre TODO (sin movimiento suelto) y ni una milésima de más`, async () => {
            const apartadoAlEmitir = await apartado(Array(veces).fill(modifier.id))
            const cantidad = new Prisma.Decimal(apartadoAlEmitir[insumo])
            const armar = () =>
              forma === 'una fila' ? renglon(modifier, veces, 'line-1') : renglonFilas(modifier, Array(veces).fill(1), 'line-1')

            // 1) Cubierto con lo apartado: el cobro no consume nada fuera del apartado.
            cubierto = [{ areaTicketLineId: 'line-1', inventoryKind: 'RAW_MATERIAL', inventoryId: insumo, quantityBaseUnits: cantidad }]
            armar()
            await cobrar()
            expect(movimientos).toEqual([])

            // 2) Con una milésima menos apartada, falta exactamente esa milésima: lo consumido es IGUAL a lo apartado, no menos.
            movimientos = []
            cubierto = [
              { areaTicketLineId: 'line-1', inventoryKind: 'RAW_MATERIAL', inventoryId: insumo, quantityBaseUnits: cantidad.sub('0.001') },
            ]
            armar()
            await cobrar()
            expect(movimientos).toEqual([{ insumo, cantidad: '0.001' }])
          })
        }
      }
    }
  })
})
