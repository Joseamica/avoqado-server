import { prismaMock } from '../../../__helpers__/setup'
import { confirmStockCount } from '@/services/mobile/inventory.mobile.service'

/**
 * D10 (`hz:ddfcd1d0:D10`): al confirmar, lo que se movió DESPUÉS de contar se queda encima de lo contado.
 * La prueba con base real vive en `tests/integration/inventory/stockCountRespetaVentas.integration.test.ts`; aquí se
 * fija la decisión de cada rama (sin Shopify: contado + lo de después; con pareja de Shopify: lo contado manda).
 */
describe('confirmStockCount — lo de después de contar (D10)', () => {
  const countId = 'count-1'
  const venueId = 'venue-1'
  const userId = 'staff-1'
  let consultasDelKardex = 0

  const textoDe = (strings: unknown): string => {
    if (Array.isArray(strings)) return strings.join('?')
    const s = strings as { strings?: string[]; sql?: string }
    return s?.strings?.join('?') ?? s?.sql ?? String(strings)
  }

  beforeEach(() => {
    jest.clearAllMocks()
    consultasDelKardex = 0
    prismaMock.stockCount.update.mockResolvedValue({ id: countId } as any)
    prismaMock.stockCount.updateMany.mockResolvedValue({ count: 1 } as any)
    prismaMock.stockCountItem.updateMany.mockResolvedValue({ count: 1 } as any)
    prismaMock.$transaction.mockImplementation(async (ops: any) => (Array.isArray(ops) ? ops : ops(prismaMock)))
    prismaMock.stockCount.findFirst.mockResolvedValue({
      id: countId,
      venueId,
      status: 'IN_PROGRESS',
      items: [
        {
          id: 'item-1',
          productId: 'prod-concha',
          rawMaterialId: null,
          rawMaterial: null,
          expected: 12,
          counted: 10,
          countedAt: new Date('2026-12-02T16:00:00.000Z'),
          appliedAt: null,
          product: { id: 'prod-concha', name: 'Concha', inventory: { id: 'inv-1', currentStock: 9 } },
        },
      ],
    } as any)
    prismaMock.$queryRaw.mockImplementation((async (strings: unknown) => {
      const sql = textoDe(strings)
      if (sql.includes('FROM "StockCount"')) return [{ id: countId, status: 'IN_PROGRESS', revision: 0, applyingAt: null }]
      if (sql.includes('unnest(')) return [{ id: 'inv-1' }] // la tanda: este inventario se movió después de contar
      if (sql.includes('"InventoryMovement"')) {
        consultasDelKardex++
        return [{ despues: '-3', movimientos: 1 }] // la cajera vendió 3 después de contar
      }
      if (sql.includes('FROM "Inventory"')) return [{ currentStock: 9 }]
      return []
    }) as any)
  })

  it('sin Shopify: contado 10 + lo vendido después (−3) ⇒ 7, y el movimiento corrige sólo lo que faltaba al contar', async () => {
    await confirmStockCount(countId, venueId, userId)

    expect(consultasDelKardex).toBe(1)
    expect(prismaMock.inventory.update).toHaveBeenCalledWith({
      where: { id: 'inv-1' },
      data: expect.objectContaining({ currentStock: 7 }),
    })
    expect(prismaMock.inventoryMovement.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ type: 'COUNT', quantity: -2, previousStock: 9, newStock: 7 }),
    })
  })

  // Prueba en la SAMSUNG (2-dic): el cíclico de ANDROID se crea al confirmar, DESPUÉS de la venta, y su foto dice 9. El
  // conteo guardado decía «Esperado 9 · Contado 10 · +1» mientras el kardex decía −2: el DUEÑO leía «sobró 1».
  it('la línea guarda el esperado de la HORA DE CONTAR (12), no la foto tomada después de la venta (9)', async () => {
    const conteo = (await prismaMock.stockCount.findFirst.getMockImplementation()?.({} as any)) as any
    prismaMock.stockCount.findFirst.mockResolvedValue({ ...conteo, items: [{ ...conteo.items[0], expected: 9 }] } as any)

    await confirmStockCount(countId, venueId, userId)

    expect(prismaMock.stockCountItem.update).toHaveBeenCalledWith({ where: { id: 'item-1' }, data: { expected: 12 } })
  })

  it('sin nada después de contar, la línea guarda el stock de hoy aunque la foto sea vieja (lo que dice = lo aplicado)', async () => {
    const base = prismaMock.$queryRaw.getMockImplementation()!
    prismaMock.$queryRaw.mockImplementation((async (strings: unknown, ...rest: unknown[]) =>
      textoDe(strings).includes('unnest(') ? [] : (base as any)(strings, ...rest)) as any)

    await confirmStockCount(countId, venueId, userId)

    expect(prismaMock.stockCountItem.update).toHaveBeenCalledWith({ where: { id: 'item-1' }, data: { expected: 9 } })
  })

  it('set_stock_by_code del MCP (loContadoManda): lo contado manda, sin consultar el kardex', async () => {
    await confirmStockCount(countId, venueId, userId, undefined, {}, { loContadoManda: true })

    expect(consultasDelKardex).toBe(0)
    expect(prismaMock.inventory.update).toHaveBeenCalledWith({
      where: { id: 'inv-1' },
      data: expect.objectContaining({ currentStock: 10 }),
    })
  })

  it('un inventario que la tanda no vio moverse no paga la consulta exacta', async () => {
    const base = prismaMock.$queryRaw.getMockImplementation()!
    prismaMock.$queryRaw.mockImplementation((async (strings: unknown, ...rest: unknown[]) =>
      textoDe(strings).includes('unnest(') ? [] : (base as any)(strings, ...rest)) as any)

    await confirmStockCount(countId, venueId, userId)

    expect(consultasDelKardex).toBe(0)
    expect(prismaMock.inventory.update).toHaveBeenCalledWith({
      where: { id: 'inv-1' },
      data: expect.objectContaining({ currentStock: 10 }),
    })
  })

  it('con pareja de Shopify (aunque esté desconectada) lo contado manda, como antes de D10', async () => {
    // Sucursal desconectada: el negocio sí tuvo Shopify, así que se pregunta por parejas.
    prismaMock.shopifyLocationLink.findUnique.mockResolvedValue({ id: 'suc-1', status: 'DISCONNECTED' } as any)
    prismaMock.shopifyVariantLink.findMany.mockResolvedValue([{ productId: 'prod-concha' }] as any)

    await confirmStockCount(countId, venueId, userId)

    expect(consultasDelKardex).toBe(0)
    expect(prismaMock.inventory.update).toHaveBeenCalledWith({
      where: { id: 'inv-1' },
      data: expect.objectContaining({ currentStock: 10 }),
    })
  })
})
