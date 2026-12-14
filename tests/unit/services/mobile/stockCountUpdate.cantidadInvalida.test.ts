import { prismaMock } from '../../../__helpers__/setup'
import { updateStockCount } from '@/services/mobile/inventory.mobile.service'
import { CANTIDAD_INVALIDA } from '@/services/shared/renglonDeCompra'

/**
 * hz:3c1c30f5:D1 — un renglón del conteo con la cantidad vacía o con letras llegaba hasta la base: Prisma lo rechazaba con su
 * error de validación (sin statusCode) y el POS veía «error del servidor» (500). Ahora se contesta 400 con qué está mal, con el
 * interruptor de lotes apagado o prendido, ANTES de escribir nada.
 */
describe('updateStockCount — una cantidad que no es número se rechaza con 400 en español', () => {
  const COUNT = 'count-1'
  const VENUE = 'venue-1'

  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.$queryRaw.mockReset()
    prismaMock.$queryRaw.mockResolvedValue([{ id: COUNT, status: 'IN_PROGRESS', revision: 0, applyingAt: null }])
    prismaMock.$transaction.mockImplementation(async (callback: any) => callback(prismaMock))
    prismaMock.stockCount.findFirst.mockResolvedValue({ id: COUNT, venueId: VENUE, status: 'IN_PROGRESS' } as any)
    prismaMock.stockCountItem.findMany.mockResolvedValue([{ id: 'item-1' }, { id: 'item-2' }] as any)
    prismaMock.stockCountItem.update.mockResolvedValue({} as any)
    prismaMock.stockCount.update.mockResolvedValue({ revision: 1 } as any)
  })

  it.each([
    ['vacía (null)', null],
    ['sin cantidad', undefined],
    ['con letras', 'abc'],
    ['texto vacío', ''],
    ['NaN', NaN],
    ['infinito', Infinity],
    ['hexadecimal (Codex r1 #1)', '0x10'],
    ['con basura al final', '2_'],
    ['con espacios', ' 2 '],
  ])('cantidad %s → 400 «%s» sin escribir nada', async (_nombre, counted) => {
    const err = await updateStockCount(COUNT, VENUE, [
      { id: 'item-1', counted: 3 },
      { id: 'item-2', counted: counted as any },
    ]).catch(e => e)

    expect(err.statusCode).toBe(400)
    expect(err.message).toBe(CANTIDAD_INVALIDA)
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
    expect(prismaMock.stockCountItem.update).not.toHaveBeenCalled()
  })

  it('sin la lista de líneas → 400, no 500', async () => {
    const err = await updateStockCount(COUNT, VENUE, undefined as any).catch(e => e)
    expect(err.statusCode).toBe(400)
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })

  it('una línea sin id → 400, no 500', async () => {
    const err = await updateStockCount(COUNT, VENUE, [{ counted: 3 } as any]).catch(e => e)
    expect(err.statusCode).toBe(400)
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })

  // ── Regresión ────────────────────────────────────────────────────────────
  it('un número en texto («2») se sigue guardando, como hoy', async () => {
    await expect(updateStockCount(COUNT, VENUE, [{ id: 'item-1', counted: '2' as any }])).resolves.toEqual({ success: true, revision: 1 })
    expect(prismaMock.stockCountItem.update).toHaveBeenCalledTimes(1)
  })

  it('un decimal o negativo en texto se lee: «1.5» guarda, «-1» dice su propio mensaje', async () => {
    await expect(updateStockCount(COUNT, VENUE, [{ id: 'item-1', counted: '1.5' as any }])).resolves.toEqual({ success: true, revision: 1 })
    await expect(updateStockCount(COUNT, VENUE, [{ id: 'item-1', counted: '-1' as any }])).rejects.toThrow(/no puede ser negativa/)
  })

  it('cero y decimales se siguen guardando', async () => {
    await expect(
      updateStockCount(COUNT, VENUE, [
        { id: 'item-1', counted: 0 },
        { id: 'item-2', counted: 1.5 },
      ]),
    ).resolves.toEqual({ success: true, revision: 1 })
    expect(prismaMock.stockCountItem.update).toHaveBeenCalledTimes(2)
  })

  it('el negativo sigue diciendo su propio mensaje', async () => {
    await expect(updateStockCount(COUNT, VENUE, [{ id: 'item-1', counted: -1 }])).rejects.toThrow(/no puede ser negativa/)
  })
})
