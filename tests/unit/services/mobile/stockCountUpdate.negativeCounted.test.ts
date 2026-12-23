import { prismaMock } from '../../../__helpers__/setup'
import { updateStockCount } from '@/services/mobile/inventory.mobile.service'

/**
 * Un conteo físico no puede ser negativo: nadie cuenta "menos siete cervezas"
 * en el anaquel. OJO con la distinción: el DELTA del ajuste sí puede ser
 * negativo (contaste menos de lo que el sistema creía) — lo CONTADO, no.
 *
 * Sin esta validación, un negativo capturado (báscula con tara mal puesta, un
 * signo colado en el campo) se aplicaba tal cual al confirmar y dejaba el
 * inventario en un valor físicamente imposible SIN pasar por una venta — que
 * es el único camino donde el negativo es señal legítima de descuadre.
 */
describe('updateStockCount — lo contado nunca es negativo', () => {
  const COUNT = 'count-1'
  const VENUE = 'venue-1'

  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.$queryRaw.mockReset()
    prismaMock.$queryRaw.mockResolvedValue([{ id: COUNT, status: 'IN_PROGRESS', revision: 0, applyingAt: null }])
    prismaMock.$transaction.mockImplementation(async (callback: any) => callback(prismaMock))
    prismaMock.stockCount.findFirst.mockResolvedValue({ id: COUNT, venueId: VENUE, status: 'IN_PROGRESS' } as any)
    // Las líneas que SÍ pertenecen al conteo (para el guard de tenant).
    prismaMock.stockCountItem.findMany.mockResolvedValue([{ id: 'item-1' }, { id: 'item-2' }] as any)
    prismaMock.stockCountItem.update.mockResolvedValue({} as any)
    prismaMock.stockCount.update.mockResolvedValue({ revision: 1 } as any)
  })

  it('rechaza un counted negativo con mensaje en español', async () => {
    await expect(updateStockCount(COUNT, VENUE, [{ id: 'item-1', counted: -5 }])).rejects.toThrow(/no puede ser negativa/)
  })

  it('el rechazo es TODO-o-nada: no guarda ni las líneas válidas del mismo lote', async () => {
    await expect(
      updateStockCount(COUNT, VENUE, [
        { id: 'item-1', counted: 10 },
        { id: 'item-2', counted: -1 },
      ]),
    ).rejects.toThrow(/no puede ser negativa/)

    expect(prismaMock.stockCountItem.update).not.toHaveBeenCalled()
  })

  // ── Regresión ────────────────────────────────────────────────────────────
  it('contar CERO sigue siendo válido: es un dato, no un error', async () => {
    await expect(updateStockCount(COUNT, VENUE, [{ id: 'item-1', counted: 0 }])).resolves.toEqual({ success: true, revision: 1 })
    expect(prismaMock.stockCountItem.update).toHaveBeenCalledTimes(1)
  })

  it('un conteo normal sigue guardando todas sus líneas', async () => {
    await expect(
      updateStockCount(COUNT, VENUE, [
        { id: 'item-1', counted: 12 },
        { id: 'item-2', counted: 0.75 },
      ]),
    ).resolves.toEqual({ success: true, revision: 1 })
    expect(prismaMock.stockCountItem.update).toHaveBeenCalledTimes(2)
  })

  // ── Tenant isolation (audit Codex 2026-08-12, P1) ────────────────────────
  // El servicio validaba que el CONTEO fuera del venue, pero actualizaba las
  // líneas por `id` pelón: un usuario del venue A podía mutar líneas de un
  // conteo del venue B mandando sus ids en el body.
  it('rechaza TODO el lote si una línea no pertenece a este conteo', async () => {
    // El conteo sólo tiene item-1 e item-2; item-ajeno es de otro conteo/venue.
    prismaMock.stockCountItem.findMany.mockResolvedValue([{ id: 'item-1' }, { id: 'item-2' }] as any)

    await expect(
      updateStockCount(COUNT, VENUE, [
        { id: 'item-1', counted: 5 },
        { id: 'item-ajeno', counted: 5 },
      ]),
    ).rejects.toThrow(/no pertenece/)

    expect(prismaMock.stockCountItem.update).not.toHaveBeenCalled()
  })

  // Codex (D10, esperado r1 #4, r2 #4 y r3 #4): una confirmación que falló a la mitad deja líneas ya aplicadas y el conteo
  // vuelve a «En progreso». Si la ENCARGADA corrige una, la corrección vale: la línea se reabre con su cantidad y su hora
  // nuevas y el siguiente «Confirmar» la aplica (un conteo es absoluto: no suma dos veces). Ni 409 (atoraba el conteo) ni
  // silencio (perdía la corrección). La misma cantidad re-mandada no la toca.
  it('una línea ya aplicada que cambia se reabre con la cantidad nueva; la misma cantidad no la toca', async () => {
    const aplicada = { id: 'item-1', counted: 10, countedAt: new Date(), appliedAt: new Date() }
    const igual = { id: 'item-3', counted: 5, countedAt: new Date(), appliedAt: new Date() }
    prismaMock.stockCountItem.findMany.mockResolvedValue([
      aplicada,
      igual,
      { id: 'item-2', counted: 0, countedAt: null, appliedAt: null },
    ] as any)

    await expect(
      updateStockCount(
        COUNT,
        VENUE,
        [
          { id: 'item-1', counted: 11 },
          { id: 'item-3', counted: 5 },
          { id: 'item-2', counted: 4 },
        ],
        undefined,
        0, // la app sabe qué revisión vio: la corrección es de quien vio lo aplicado
      ),
    ).resolves.toEqual({ success: true, revision: 1 })
    expect(prismaMock.stockCountItem.update).toHaveBeenCalledTimes(2)
    expect(prismaMock.stockCountItem.update).toHaveBeenCalledWith({
      where: { id: 'item-1' },
      data: { counted: 11, countedAt: expect.any(Date), appliedAt: null, shopifyHeldAt: null, shopifyHeldReason: null },
    })
    expect(prismaMock.stockCountItem.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'item-2' } }))
  })
  // Codex (D10, esperado r4, regresión R2): una tablet vieja (ANDROID 2.18.1) manda cantidades SIN revisión. No sabe qué vio:
  // su número puede ser anterior a la corrección que otra encargada ya aplicó. Una línea aplicada no se reabre desde ahí
  // (como en develop, lo aplicado se queda); el resto del PUT sí se guarda.
  it('🔴 sin revisión (app vieja), una línea ya aplicada no se reabre ni cambia; el resto sí se guarda', async () => {
    prismaMock.stockCountItem.findMany.mockResolvedValue([
      { id: 'item-1', counted: 11, countedAt: new Date(), appliedAt: new Date() },
      { id: 'item-2', counted: 0, countedAt: null, appliedAt: null },
    ] as any)

    await expect(
      updateStockCount(COUNT, VENUE, [
        { id: 'item-1', counted: 10 },
        { id: 'item-2', counted: 4 },
      ]),
    ).resolves.toEqual({ success: true, revision: 1 })
    expect(prismaMock.stockCountItem.update).toHaveBeenCalledTimes(1)
    expect(prismaMock.stockCountItem.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'item-2' } }))
  })
})

// ── Confirm: la validación vive también en la frontera del EFECTO ──────────
// Un negativo ya almacenado (capturado antes del deploy, o metido por el hueco
// de tenant) no debe aplicarse al inventario aunque el update de hoy lo rechace.
describe('confirmStockCount — un negativo almacenado no se aplica', () => {
  const COUNT = 'count-1'
  const VENUE = 'venue-1'

  it('rechaza confirmar si alguna línea contada quedó negativa', async () => {
    prismaMock.$queryRaw.mockReset()
    prismaMock.$queryRaw.mockResolvedValueOnce([{ id: COUNT, status: 'IN_PROGRESS', revision: 0, applyingAt: null }])
    prismaMock.stockCount.findFirst.mockResolvedValue({
      id: COUNT,
      venueId: VENUE,
      status: 'IN_PROGRESS',
      items: [
        {
          id: 'item-1',
          productId: 'prod-1',
          rawMaterialId: null,
          rawMaterial: null,
          expected: 10,
          counted: -5, // almacenado ANTES de que el update validara
          countedAt: new Date(),
          product: { id: 'prod-1', name: 'Cerveza', inventory: { id: 'inv-1', currentStock: 10 } },
        },
      ],
    } as any)

    const { confirmStockCount } = await import('@/services/mobile/inventory.mobile.service')
    await expect(confirmStockCount(COUNT, VENUE, 'staff-1')).rejects.toThrow(/no puede ser negativa/)

    // Nada se aplicó al inventario
    expect(prismaMock.inventory.update).not.toHaveBeenCalled()
    expect(prismaMock.stockCount.update).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'COMPLETED' }) }),
    )
  })
})
