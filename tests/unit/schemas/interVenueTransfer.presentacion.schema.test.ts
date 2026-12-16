import {
  CreateInterVenueTransferSchema,
  DispatchInterVenueTransferSchema,
  ReceiveInterVenueTransferSchema,
} from '@/schemas/dashboard/interVenueTransfer.schema'
import { CreateRawMaterialSchema, SetRawMaterialPresentationsSchema, UpdateRawMaterialSchema } from '@/schemas/dashboard/inventory.schema'

// CEDIS fase 2 (hz:5e629f81:D4). La validación reemplaza `req.body` por lo que el esquema conoce: un campo que falte aquí se pierde en
// silencio y «3 cajas» llegaría al servicio sin su presentación.
const alta = (item: Record<string, unknown>) =>
  CreateInterVenueTransferSchema.safeParse({
    params: { venueId: 'v1' },
    body: {
      mode: 'PUSH',
      sourceVenueId: 'v1',
      destinationVenueId: 'v2',
      items: [{ sourceRawMaterialId: 'a', destinationRawMaterialId: 'b', ...item }],
    },
  })
const params = { venueId: 'v1', transferId: 't1' }
const mensaje = (r: { success: boolean; error?: { issues: Array<{ message: string }> } }) => r.error?.issues[0].message

describe('alta del traslado', () => {
  it('conserva la presentación, su cantidad, la equivalencia y el precio que se vieron, y el área', () => {
    for (const presentationPrice of [600, null]) {
      const item = {
        presentationName: 'caja',
        presentationQuantity: 3,
        presentationFactor: 21.96,
        presentationPrice,
        destinationArea: 'Pastelería',
      }
      const r = alta(item)
      expect(r.success && r.data.body.items[0]).toEqual({ sourceRawMaterialId: 'a', destinationRawMaterialId: 'b', ...item })
    }
  })

  it('REGRESIÓN: en la unidad del insumo pasa igual que siempre', () => {
    const r = alta({ quantity: 12.5 })
    expect(r.success && r.data.body.items[0]).toEqual({ sourceRawMaterialId: 'a', destinationRawMaterialId: 'b', quantity: 12.5 })
  })

  it.each([
    ['ninguna cantidad', {}, /sólo una de las dos/],
    ['las dos cantidades', { quantity: 1, presentationName: 'caja', presentationQuantity: 1 }, /sólo una de las dos/],
    ['cantidad sin decir de qué', { presentationQuantity: 1 }, /van juntas/],
    ['presentación con kilos', { presentationName: 'caja', quantity: 1 }, /van juntas/],
    ['cero cajas', { presentationName: 'caja', presentationQuantity: 0 }, /mayor que cero/],
    ['más de 3 decimales', { presentationName: 'caja', presentationQuantity: 1.2345 }, /3 decimales/],
    ['área larguísima', { quantity: 1, destinationArea: 'x'.repeat(61) }, /60/],
  ])('rechaza %s, en español', (_caso, item, texto) => {
    const r = alta(item)
    expect(r.success).toBe(false)
    expect(mensaje(r)).toMatch(texto)
  })
})

describe.each([
  ['despachar', DispatchInterVenueTransferSchema],
  ['recibir', ReceiveInterVenueTransferSchema],
] as const)('%s', (_nombre, schema) => {
  it.each([{ quantity: 1.5 }, { presentationQuantity: 2 }])('acepta %p', cantidad => {
    const r = schema.safeParse({ params, body: { items: [{ itemId: 'i1', ...cantidad }] } })
    expect(r.success && r.data.body.items[0]).toEqual({ itemId: 'i1', ...cantidad })
  })
  it.each([{}, { quantity: 1, presentationQuantity: 1 }])('rechaza %p', cantidad => {
    const r = schema.safeParse({ params, body: { items: [{ itemId: 'i1', ...cantidad }] } })
    expect(mensaje(r as never)).toMatch(/sólo una de las dos/)
  })
})

describe('precio de surtido', () => {
  const guardar = (transferPrice: unknown) =>
    SetRawMaterialPresentationsSchema.safeParse({
      params: { venueId: 'cmfh6h2ay00079kye05acrhg0', rawMaterialId: 'cmfh6h2ay00079kye05acrhg1' },
      body: { presentations: [{ name: 'caja', factorToBase: 21.96, ...(transferPrice === undefined ? {} : { transferPrice }) }] },
    })
  it.each([600, 0, 70.5, null])('acepta %p', precio => {
    const r = guardar(precio)
    expect(r.success && r.data.body.presentations[0].transferPrice).toBe(precio)
  })
  it('sin el campo (panel viejo) queda ausente: el servicio conserva el guardado', () => {
    const r = guardar(undefined)
    expect(r.success && 'transferPrice' in r.data.body.presentations[0]).toBe(false)
  })
  it.each([-1, 1.005, 10_000_000, '600'])('rechaza %p en español', precio => {
    expect(mensaje(guardar(precio))).toMatch(/precio de surtido/i)
  })
})

describe('ubicación en almacén', () => {
  const editar = (storageLocation: unknown) =>
    UpdateRawMaterialSchema.safeParse({
      params: { venueId: 'cmfh6h2ay00079kye05acrhg0', rawMaterialId: 'cmfh6h2ay00079kye05acrhg1' },
      body: { name: 'Huevo', ...(storageLocation === undefined ? {} : { storageLocation }) },
    })
  it.each([
    [' A1-P2 ', 'A1-P2'],
    ['', null],
    ['   ', null],
    [null, null],
  ])('%p se guarda como %p', (valor, queda) => {
    const r = editar(valor)
    expect(r.success && r.data.body.storageLocation).toBe(queda)
  })
  it('sin el campo (panel viejo) no se toca', () => {
    const r = editar(undefined)
    expect(r.success && 'storageLocation' in r.data.body).toBe(false)
  })
  it('también en el alta', () => {
    const r = CreateRawMaterialSchema.safeParse({
      body: {
        name: 'Huevo',
        sku: 'H1',
        category: 'OTHER',
        currentStock: 0,
        unit: 'KILOGRAM',
        minimumStock: 0,
        reorderPoint: 0,
        costPerUnit: 30,
        storageLocation: 'A1-P2',
      },
    })
    expect(r.success && r.data.body.storageLocation).toBe('A1-P2')
  })
})
