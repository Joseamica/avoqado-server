/**
 * hz:ddfcd1d0:D4 (dirección B): forma de «Registrar producción» y de la casilla «Lo hacemos aquí» del insumo. Los mensajes van en
 * español porque `validation.ts` los muestra tal cual.
 */
import {
  CreateRawMaterialSchema,
  ListProductionRunsSchema,
  RegisterProductionSchema,
  UndoProductionSchema,
  UpdateRawMaterialSchema,
} from '@/schemas/dashboard/inventory.schema'

const CUID = 'cjld2cjxh0000qzrmn831i7rn'
const OTRO = 'cjld2cjxh0000qzrmn831i7ro'

const mensajes = (r: { success: boolean; error?: { issues: { message: string }[] } }) =>
  r.success ? '' : (r.error?.issues ?? []).map(i => i.message).join(' | ')
/** El código que `validation.ts` manda con el 400 (Codex r5 #4: el panel lo necesita para no tratarlo como «en duda»). */
const codigos = (r: { success: boolean; error?: { issues: unknown[] } }) =>
  r.success ? [] : (r.error?.issues ?? []).map(i => (i as { params?: { code?: string } }).params?.code).filter(Boolean)
/** Cada renglón lleva la última producción que la pantalla enseñaba (dirección A, 7-dic). */
const r = (rawMaterialId: string, quantity: number) => ({ rawMaterialId, quantity, lastSeenProductionRunId: null })

describe('RegisterProductionSchema', () => {
  const base = {
    params: { venueId: CUID },
    body: { idempotencyKey: 'prod-2026-12-06-abc123', items: [r(CUID, 40)] },
  }
  const con = (body: Record<string, unknown>) => RegisterProductionSchema.safeParse({ ...base, body: { ...base.body, ...body } })

  it('acepta un registro normal (y cantidades con hasta 3 decimales)', () => {
    expect(con({}).success).toBe(true)
    expect(con({ items: [r(CUID, 1.25)] }).success).toBe(true)
    expect(con({ items: [r(CUID, 0.001)] }).success).toBe(true)
    expect(con({ items: [{ ...r(CUID, 40), lastSeenProductionRunId: 'cjld2cjxh0000qzrmn831i7rz' }] }).success).toBe(true)
  })

  it('exige la última producción vista (un panel viejo que no la manda recibe «Recarga la página»)', () => {
    const x = con({ items: [{ rawMaterialId: CUID, quantity: 40 }] })
    expect(x.success).toBe(false)
    expect(mensajes(x)).toMatch(/Recarga la página/)
    expect(con({ items: [{ ...r(CUID, 40), lastSeenProductionRunId: 'id con espacios' }] }).success).toBe(false)
  })

  it.each([
    ['cero', 0],
    // Codex código r1 #8: positiva pero menor que lo que guardan saldo, lote y movimiento (se guardaría como 0).
    ['menor que 0.001', 0.0000000001],
    ['negativa', -3],
    ['infinita', Infinity],
    ['más de 3 decimales', 1.2345],
    // Codex código r2 #6: la tolerancia dejaba pasar 1.0000000001 y el costo se calculaba con ella, no con 1.000.
    ['con un pelo de más de 3 decimales', 1.0000000001],
    ['demasiado grande', 1_000_000],
  ])('rechaza una cantidad %s', (_n, quantity) => {
    const x = con({ items: [r(CUID, quantity)] })
    expect(x.success).toBe(false)
    expect(mensajes(x)).toMatch(/[áéíóúa-z]/i)
  })

  it('rechaza el mismo insumo dos veces en un registro', () => {
    const x = con({ items: [r(CUID, 1), r(CUID, 2)] })
    expect(x.success).toBe(false)
    expect(mensajes(x)).toMatch(/una sola vez/)
    expect(codigos(x)).toContain('PRODUCTION_DUPLICATE_ITEM')
  })

  it('rechaza un registro vacío y uno de más de 100 renglones', () => {
    expect(con({ items: [] }).success).toBe(false)
    const muchos = Array.from({ length: 101 }, (_, i) => r(`cjld2cjxh0000qzrmn8${String(i).padStart(6, '0')}`, 1))
    const x = con({ items: muchos })
    expect(x.success).toBe(false)
    expect(codigos(x)).toContain('PRODUCTION_TOO_MANY_ITEMS')
  })

  it.each([
    ['corta', 'abc'],
    ['con espacios', 'clave con espacios'],
    ['vacía', ''],
  ])('rechaza una clave %s', (_n, idempotencyKey) => {
    expect(con({ idempotencyKey }).success).toBe(false)
  })

  it('dos insumos distintos pasan', () => {
    expect(
      con({
        items: [r(CUID, 40), r(OTRO, 12)],
      }).success,
    ).toBe(true)
  })
})

describe('Insumo «Lo hacemos aquí» y costo $0', () => {
  const alta = {
    params: { venueId: CUID },
    body: {
      name: 'Concha horneada',
      sku: 'CONCHA-H',
      category: 'BREAD',
      currentStock: 0,
      unit: 'PIECE',
      minimumStock: 0,
      reorderPoint: 0,
      costPerUnit: 0,
      producedInHouse: true,
    },
  }

  it('alta con costo $0 y la casilla prendida: pasa y conserva la casilla', () => {
    const r = CreateRawMaterialSchema.safeParse(alta)
    expect(r.success).toBe(true)
    if (r.success) expect(r.data.body.producedInHouse).toBe(true)
  })

  it('alta a $0 desde el panel, que manda también el costo promedio en $0: pasa (Codex código r1 #1)', () => {
    expect(CreateRawMaterialSchema.safeParse({ ...alta, body: { ...alta.body, avgCostPerUnit: 0 } }).success).toBe(true)
    expect(CreateRawMaterialSchema.safeParse({ ...alta, body: { ...alta.body, avgCostPerUnit: -1 } }).success).toBe(false)
  })

  it('alta con costo $0 sin la casilla: se rechaza como siempre, en español', () => {
    const r = CreateRawMaterialSchema.safeParse({ ...alta, body: { ...alta.body, producedInHouse: false } })
    expect(r.success).toBe(false)
    expect(mensajes(r)).toMatch(/mayor a cero/)
  })

  it('alta con costo negativo: se rechaza aunque tenga la casilla', () => {
    expect(CreateRawMaterialSchema.safeParse({ ...alta, body: { ...alta.body, costPerUnit: -1 } }).success).toBe(false)
  })

  // Regresión: un insumo comprado sigue igual
  it('alta de un insumo comprado con costo y sin la casilla: pasa como siempre', () => {
    const r = CreateRawMaterialSchema.safeParse({ ...alta, body: { ...alta.body, costPerUnit: 0.02, producedInHouse: undefined } })
    expect(r.success).toBe(true)
  })

  it('edición: acepta la casilla y un costo de $0 (el servicio decide con lo guardado)', () => {
    const r = UpdateRawMaterialSchema.safeParse({
      params: { venueId: CUID, rawMaterialId: OTRO },
      body: { producedInHouse: true, costPerUnit: 0 },
    })
    expect(r.success).toBe(true)
  })

  it('edición: un costo negativo se rechaza', () => {
    const r = UpdateRawMaterialSchema.safeParse({ params: { venueId: CUID, rawMaterialId: OTRO }, body: { costPerUnit: -2 } })
    expect(r.success).toBe(false)
  })
})

describe('Historial y «Deshacer» (hz:ddfcd1d0:D4)', () => {
  it('lista: offset y limit (el tope de 50 lo pone el servicio, como en la lista de insumos)', () => {
    expect(ListProductionRunsSchema.safeParse({ params: { venueId: CUID }, query: {} }).success).toBe(true)
    expect(ListProductionRunsSchema.safeParse({ params: { venueId: CUID }, query: { offset: '20', limit: '50' } }).success).toBe(true)
    expect(ListProductionRunsSchema.safeParse({ params: { venueId: CUID }, query: { limit: '0' } }).success).toBe(false)
    expect(ListProductionRunsSchema.safeParse({ params: { venueId: CUID }, query: { offset: '-1' } }).success).toBe(false)
  })

  it('deshacer: pide la corrida', () => {
    expect(UndoProductionSchema.safeParse({ params: { venueId: CUID, runId: OTRO } }).success).toBe(true)
    expect(UndoProductionSchema.safeParse({ params: { venueId: CUID, runId: '' } }).success).toBe(false)
  })
})
