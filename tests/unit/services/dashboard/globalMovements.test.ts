import { Prisma } from '@prisma/client'
import { prismaMock } from '../../../__helpers__/setup'
import { getGlobalMovements, getInventoryMovements } from '@/services/dashboard/productInventory.service'
import { GetGlobalMovementsQuerySchema } from '@/schemas/dashboard/inventory.schema'

/**
 * El historial de inventario del dashboard sale de aquí. Cuatro defectos reales
 * hacían que la pantalla mintiera (encontrados 2026-08-12 investigando "hice un
 * conteo y el historial dice otra cosa"):
 *
 *  1. `total` era el literal `1000` con el comentario "Dummy total" — la UI
 *     paginaba sobre un número inventado.
 *  2. Filtrar por VENTAS devolvía TODOS los tipos de producto: la condición
 *     caía en `{}` (sin filtro) en vez de filtrar por SALE.
 *  3. Filtrar por RECIBIDO reventaba los insumos: mandaba `type: 'RECEIVED'`,
 *     que NO existe en `RawMaterialMovementType` (ahí se llama PURCHASE).
 *  4. El costo usaba `Math.abs`, así que perder 10 cervezas y comprar 10 se
 *     veían idénticos.
 */
describe('getGlobalMovements — el historial no puede mentir', () => {
  const venueId = 'venue-1'

  const productMovement = (over: Partial<any> = {}) => ({
    id: 'mov-prod-1',
    createdAt: new Date('2026-08-12T18:00:00Z'),
    type: 'COUNT',
    quantity: { toNumber: () => -10 },
    previousStock: { toNumber: () => 42 },
    newStock: { toNumber: () => 32 },
    reason: 'Conteo de inventario',
    reference: null,
    createdBy: 'staff-1',
    inventory: { product: { name: 'Cerveza Corona', sku: 'BEB-003', unit: 'UNIT', cost: { toNumber: () => 20 } } },
    ...over,
  })

  const rawMovement = (over: Partial<any> = {}) => ({
    id: 'mov-raw-1',
    createdAt: new Date('2026-08-12T17:00:00Z'),
    type: 'COUNT',
    quantity: { toNumber: () => -16 },
    unit: 'KILOGRAM',
    previousStock: { toNumber: () => 20 },
    newStock: { toNumber: () => 4 },
    costImpact: { toNumber: () => -160 },
    reason: 'Conteo de inventario',
    reference: null,
    createdBy: 'staff-1',
    rawMaterial: { name: 'Champiñones', sku: 'ING-01', costPerUnit: { toNumber: () => 10 } },
    ...over,
  })

  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.inventoryMovement.findMany.mockResolvedValue([productMovement()] as any)
    prismaMock.rawMaterialMovement.findMany.mockResolvedValue([rawMovement()] as any)
    prismaMock.inventoryMovement.count.mockResolvedValue(120)
    prismaMock.rawMaterialMovement.count.mockResolvedValue(35)
    prismaMock.staff.findMany.mockResolvedValue([{ id: 'staff-1', firstName: 'Ana', lastName: 'Ruiz' }] as any)
  })

  it('dice quién hizo cada movimiento, y null si no fue nadie de este negocio (hz:bda06625:D1)', async () => {
    prismaMock.rawMaterialMovement.findMany.mockResolvedValue([rawMovement({ createdBy: 'staff-ajeno' })] as any)
    const { data } = await getGlobalMovements(venueId, { page: 1, limit: 50 })
    expect(data.map((r: any) => r.staffName)).toEqual(['Ana Ruiz', null])
  })

  it('los movimientos de UN producto también lo dicen, sin quitar createdBy (hz:a71fa74a:D6)', async () => {
    prismaMock.product.findFirst.mockResolvedValue({ id: 'p1', name: 'Cerveza', inventory: { id: 'inv-1' } } as any)
    prismaMock.inventoryMovement.findMany.mockResolvedValue([
      productMovement(),
      productMovement({ id: 'mov-prod-2', createdBy: 'staff-ajeno' }),
      productMovement({ id: 'mov-prod-3', createdBy: null }),
    ] as any)
    const filas = await getInventoryMovements(venueId, 'p1')
    expect(filas.map(f => [f.createdBy, f.staffName])).toEqual([
      ['staff-1', 'Ana Ruiz'],
      ['staff-ajeno', null],
      [null, null],
    ])
  })

  it('devuelve el total REAL, no un número inventado', async () => {
    const result = await getGlobalMovements(venueId, { page: 1, limit: 50 })

    expect(result.meta.total).toBe(155) // 120 productos + 35 insumos
    expect(result.meta.total).not.toBe(1000)
  })

  it('filtrar por VENTAS sí filtra: sólo movimientos SALE de producto', async () => {
    await getGlobalMovements(venueId, { page: 1, limit: 50, type: 'SALE' })

    const where = prismaMock.inventoryMovement.findMany.mock.calls[0][0].where
    expect(where).toMatchObject({ type: 'SALE' })
  })

  it('filtrar por RECIBIDO usa PURCHASE en AMBAS tablas (RECEIVED no existe en insumos)', async () => {
    await getGlobalMovements(venueId, { page: 1, limit: 50, type: 'RECEIVED' })

    const productWhere = prismaMock.inventoryMovement.findMany.mock.calls[0][0].where
    const rawWhere = prismaMock.rawMaterialMovement.findMany.mock.calls[0][0].where
    expect(productWhere).toMatchObject({ type: 'PURCHASE' })
    expect(rawWhere).toMatchObject({ type: 'PURCHASE' })
  })

  it('el costo lleva SIGNO: una salida no se ve igual que una compra', async () => {
    const result = await getGlobalMovements(venueId, { page: 1, limit: 50 })

    const producto = result.data.find(m => m.itemName === 'Cerveza Corona')!
    expect(producto.totalCost).toBe(-200) // 10 unidades perdidas × $20
  })

  it('expone el proveedor (la columna del dashboard lo esperaba y nunca llegaba)', async () => {
    const result = await getGlobalMovements(venueId, { page: 1, limit: 50 })

    expect(result.data[0]).toHaveProperty('supplierName')
  })

  // ── Regresión: lo que ya funcionaba sigue igual ──────────────────────────
  it('mezcla productos e insumos ordenados por fecha descendente', async () => {
    const result = await getGlobalMovements(venueId, { page: 1, limit: 50 })

    expect(result.data).toHaveLength(2)
    expect(result.data[0].itemName).toBe('Cerveza Corona') // 18:00
    expect(result.data[1].itemName).toBe('Champiñones') // 17:00
    expect(result.data[1].category).toBe('INGREDIENT')
  })

  // ── Tarea 10: el Historial lee el folio de merma y no inventa costo ─────────
  const report = (over: Partial<any> = {}) => ({
    reasonCode: 'EXPIRED',
    unrecordedQuantity: { toNumber: () => 2 },
    rawMovements: [],
    productMovements: [],
    ...over,
  })

  it('🔴 merma de producto con folio y sin costo congelado: totalCost null, no costo actual × cantidad', async () => {
    prismaMock.inventoryMovement.findMany.mockResolvedValue([
      productMovement({
        type: 'LOSS',
        wasteReportId: 'clwaste1',
        unitCost: null,
        wasteReport: report({ productMovements: [{ id: 'mov-prod-1' }] }),
      }),
    ] as any)

    const result = await getGlobalMovements(venueId, { page: 1, limit: 50 })
    const row = result.data.find(m => m.itemName === 'Cerveza Corona')!
    expect(row).toMatchObject({ totalCost: null, wasteReportId: 'clwaste1', wasteReasonCode: 'EXPIRED', wasteUnrecorded: 2 })
  })

  it('merma de producto con folio: usa el costo CONGELADO del movimiento, con signo', async () => {
    prismaMock.inventoryMovement.findMany.mockResolvedValue([
      productMovement({
        type: 'LOSS',
        wasteReportId: 'clwaste1',
        // Prisma entrega `Decimal` en `quantity` y `unitCost`; el Historial multiplica en Decimal
        // (`unitCost.mul(quantity)`), así que un objeto con sólo `toNumber` ya no representa lo real.
        quantity: new Prisma.Decimal(-10),
        unitCost: new Prisma.Decimal(4),
        wasteReport: report({ productMovements: [{ id: 'mov-prod-1' }] }),
      }),
    ] as any)

    const result = await getGlobalMovements(venueId, { page: 1, limit: 50 })
    expect(result.data.find(m => m.itemName === 'Cerveza Corona')!.totalCost).toBe(-40) // 10 × $4, no × $20 actual
  })

  it('🔴 merma de insumo con folio sin costo: null; y el excedente sólo en el primer movimiento del folio', async () => {
    prismaMock.rawMaterialMovement.findMany.mockResolvedValue([
      rawMovement({
        id: 'mov-raw-2',
        type: 'SPOILAGE',
        costImpact: null,
        wasteReportId: 'clwaste2',
        wasteReport: report({ rawMovements: [{ id: 'mov-raw-1' }] }),
      }),
      rawMovement({
        id: 'mov-raw-1',
        type: 'SPOILAGE',
        wasteReportId: 'clwaste2',
        wasteReport: report({ rawMovements: [{ id: 'mov-raw-1' }] }),
      }),
    ] as any)

    const result = await getGlobalMovements(venueId, { page: 1, limit: 50 })
    const hermano = result.data.find(m => m.id === 'mov-raw-2')!
    const primero = result.data.find(m => m.id === 'mov-raw-1')!
    expect(hermano).toMatchObject({ totalCost: null, wasteReportId: 'clwaste2', wasteUnrecorded: null })
    expect(primero).toMatchObject({ totalCost: -160, wasteReportId: 'clwaste2', wasteUnrecorded: 2 })
  })

  it('un movimiento SIN folio (merma vieja incluida) conserva la cuenta de siempre y trae los campos nuevos en null', async () => {
    prismaMock.rawMaterialMovement.findMany.mockResolvedValue([
      rawMovement({ type: 'SPOILAGE', costImpact: null, wasteReportId: null, wasteReport: null }),
    ] as any)

    const result = await getGlobalMovements(venueId, { page: 1, limit: 50 })
    expect(result.data.find(m => m.itemName === 'Champiñones')).toMatchObject({
      totalCost: -160, // costo actual × cantidad, como hoy
      wasteReportId: null,
      wasteReasonCode: null,
      wasteUnrecorded: null,
    })
  })

  // Codex r2 #7 de hz:a66e7173:D10: el costo del insumo ya se mueve con cada compra (promedio). Un renglón viejo muestra el costo
  // al que se movió ESE día (su costImpact ÷ cantidad), no el de hoy; sin costImpact, el de hoy como antes.
  it('el costo unitario de un movimiento de insumo es el suyo (costImpact ÷ cantidad), no el costo de hoy', async () => {
    prismaMock.rawMaterialMovement.findMany.mockResolvedValue([
      rawMovement({ rawMaterial: { name: 'Champiñones', sku: 'ING-01', costPerUnit: { toNumber: () => 12.5 } } }),
      rawMovement({
        id: 'mov-raw-3',
        costImpact: null,
        rawMaterial: { name: 'Hongos', sku: 'ING-02', costPerUnit: { toNumber: () => 12.5 } },
      }),
      rawMovement({
        id: 'mov-raw-4',
        quantity: { toNumber: () => 3 },
        costImpact: { toNumber: () => 1 },
        rawMaterial: { name: 'Sal', sku: 'ING-03', costPerUnit: { toNumber: () => 9 } },
      }),
      rawMovement({
        id: 'mov-raw-5',
        quantity: { toNumber: () => 128000 },
        costImpact: { toNumber: () => 600.4 },
        rawMaterial: { name: 'Harina', sku: 'ING-04', costPerUnit: { toNumber: () => 0.005 } },
      }),
    ] as any)

    const result = await getGlobalMovements(venueId, { page: 1, limit: 50 })
    expect(result.data.find(m => m.id === 'mov-raw-1')!.cost).toBe(10) // −160 ÷ −16, no $12.50 de hoy
    expect(result.data.find(m => m.id === 'mov-raw-3')!.cost).toBe(12.5) // sin costImpact: el de hoy, como antes
    expect(result.data.find(m => m.id === 'mov-raw-4')!.cost).toBe(0.33333333) // 8 decimales, como el costo guardado (hz:ca369b5a:D1)
    // $600.40 ÷ 128,000 g = 0.004690625 justo; en punto flotante salía 0.0046906249… y redondeaba a 0.00469062 (Codex D1 código r12 #4).
    expect(result.data.find(m => m.id === 'mov-raw-5')!.cost).toBe(0.00469063)
  })

  it('pide el folio en las DOS consultas de movimientos', async () => {
    await getGlobalMovements(venueId, { page: 1, limit: 50 })

    expect(prismaMock.inventoryMovement.findMany.mock.calls[0][0].include).toHaveProperty('wasteReport')
    expect(prismaMock.rawMaterialMovement.findMany.mock.calls[0][0].include).toHaveProperty('wasteReport')
  })

  // ── El filtro «Tipo» de la pantalla manda los tipos REALES (12-nov-2026) ──
  // Sus opciones salen de los movimientos (PURCHASE, USAGE, SPOILAGE…). La ruta sólo aceptaba 7 alias
  // y elegir «Recibido», «Uso», «Ajuste», «Pérdida» o «Desperdicio» contestaba 400.
  it('🔴 la ruta acepta los tipos reales de las dos tablas y sigue rechazando lo inventado', () => {
    for (const type of [
      'PURCHASE',
      'USAGE',
      'SPOILAGE',
      'LOSS',
      'ADJUSTMENT',
      'TRANSFER_IN',
      'TRANSFER_OUT',
      'SALE',
      'COUNT',
      'RECEIVED',
      'WASTE',
      'ALL',
    ]) {
      expect(GetGlobalMovementsQuerySchema.safeParse({ query: { type } }).success).toBe(true)
    }
    const malo = GetGlobalMovementsQuerySchema.safeParse({ query: { type: 'DROP' } })
    expect(malo.success).toBe(false)
    expect(malo.error!.issues[0].message).toBe('Tipo de movimiento no válido')
  })

  it('🔴 un tipo de una sola tabla filtra esa tabla y deja la otra sin resultados (nunca sin filtro ni crudo)', async () => {
    await getGlobalMovements(venueId, { page: 1, limit: 50, type: 'USAGE' }) // sólo insumos
    expect(prismaMock.inventoryMovement.findMany.mock.calls[0][0].where).toMatchObject({ id: { in: [] } })
    expect(prismaMock.inventoryMovement.findMany.mock.calls[0][0].where.type).toBeUndefined()
    expect(prismaMock.rawMaterialMovement.findMany.mock.calls[0][0].where).toMatchObject({ type: 'USAGE' })

    jest.clearAllMocks()
    prismaMock.inventoryMovement.findMany.mockResolvedValue([] as any)
    prismaMock.rawMaterialMovement.findMany.mockResolvedValue([] as any)
    await getGlobalMovements(venueId, { page: 1, limit: 50, type: 'LOSS' }) // sólo productos
    expect(prismaMock.inventoryMovement.findMany.mock.calls[0][0].where).toMatchObject({ type: 'LOSS' })
    expect(prismaMock.rawMaterialMovement.findMany.mock.calls[0][0].where).toMatchObject({ id: { in: [] } })
  })

  it('los alias de siempre se traducen igual: WASTE es LOSS en productos y SPOILAGE en insumos', async () => {
    await getGlobalMovements(venueId, { page: 1, limit: 50, type: 'WASTE' })
    expect(prismaMock.inventoryMovement.findMany.mock.calls[0][0].where).toMatchObject({ type: 'LOSS' })
    expect(prismaMock.rawMaterialMovement.findMany.mock.calls[0][0].where).toMatchObject({ type: 'SPOILAGE' })
  })

  it('sin filtro de tipo no restringe ninguna de las dos tablas', async () => {
    await getGlobalMovements(venueId, { page: 1, limit: 50 })

    const productWhere = prismaMock.inventoryMovement.findMany.mock.calls[0][0].where
    expect(productWhere.type).toBeUndefined()
  })
})
