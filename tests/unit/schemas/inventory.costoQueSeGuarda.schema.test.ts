import {
  CreatePurchaseOrderSchema,
  CreateRawMaterialSchema,
  CreateSupplierPricingSchema,
  PreviewCostChangeSchema,
  UpdatePurchaseOrderSchema,
  UpdateRawMaterialSchema,
} from '@/schemas/dashboard/inventory.schema'

// hz:ca369b5a:D1 (Codex D1 código r2 #4 y #5): el costo por unidad y el precio del proveedor se guardan con 8 decimales. Un costo
// positivo más chico que $0.000000005 se guardaba en $0 con un «creado» de confirmación; ahora se rechaza diciendo qué hacer.
const venueId = 'cm0venue000000000000000001'
const rawMaterialId = 'cm0rawmat00000000000000001'
const NO_CABE = 'El costo es tan chico que se guardaría en $0 (admite hasta 8 decimales): usa una unidad más grande'
const MUY_GRANDE = 'El costo por unidad debe ser menor a $1,000,000'

const alta = (costPerUnit: number) =>
  CreateRawMaterialSchema.safeParse({
    params: { venueId },
    body: {
      name: 'Azafrán',
      sku: 'AZA-1',
      category: 'SPICES',
      currentStock: 0,
      unit: 'MILLIGRAM',
      minimumStock: 0,
      reorderPoint: 0,
      costPerUnit,
    },
  })
const edicion = (costPerUnit: number) => UpdateRawMaterialSchema.safeParse({ params: { venueId, rawMaterialId }, body: { costPerUnit } })
// Codex D1 código r3 #7: el promedio del alta y el precio del renglón de una orden también se guardan con 8 decimales.
const promedioDelAlta = (avgCostPerUnit: number) =>
  CreateRawMaterialSchema.safeParse({
    params: { venueId },
    body: {
      name: 'Azafrán',
      sku: 'AZA-1',
      category: 'SPICES',
      currentStock: 0,
      unit: 'MILLIGRAM',
      minimumStock: 0,
      reorderPoint: 0,
      costPerUnit: 1,
      avgCostPerUnit,
    },
  })
const renglon = (unitPrice: number) => ({ rawMaterialId, quantityOrdered: 1, unit: 'GRAM', unitPrice })
const altaDeOrden = (unitPrice: number) =>
  CreatePurchaseOrderSchema.safeParse({
    body: { supplierId: 'cm0suppli00000000000000001', orderDate: '2026-12-05T12:00:00.000Z', items: [renglon(unitPrice)] },
  })
const edicionDeOrden = (unitPrice: number) =>
  UpdatePurchaseOrderSchema.safeParse({
    params: { venueId, purchaseOrderId: 'cm0purcha00000000000000001' },
    body: { items: [renglon(unitPrice)] },
  })
const precioDelProveedor = (pricePerUnit: number) =>
  CreateSupplierPricingSchema.safeParse({
    params: { venueId, supplierId: 'cm0suppli00000000000000001' },
    body: { rawMaterialId, pricePerUnit, unit: 'GRAM', effectiveFrom: '2026-12-05T12:00:00.000Z' },
  })

// Codex D1 código r12 #3: la vista previa del cambio de costo aceptaba lo que guardar rechaza (y enseñaba $0).
const vistaPrevia = (proposedNewCost: number) =>
  PreviewCostChangeSchema.safeParse({ params: { rawMaterialId }, query: { proposedNewCost: String(proposedNewCost) } })

describe.each([
  ['alta de insumo', alta],
  ['edición de insumo', edicion],
  ['precio del proveedor', precioDelProveedor],
  ['promedio del alta', promedioDelAlta],
  ['precio del renglón al crear la orden', altaDeOrden],
  ['precio del renglón al editar la orden', edicionDeOrden],
  ['vista previa del cambio de costo', vistaPrevia],
])('%s: costo que se guarda', (_nombre, parse) => {
  it.each([0.00004, 0.00549, 0.12345678, 0.000000005, 20.1234, 999999.99999999])('acepta %s', v => {
    const r = parse(v)
    expect(r.error?.issues ?? []).toEqual([])
  })

  it('rechaza un costo positivo que se guardaría en $0, con un texto que dice qué hacer', () => {
    const r = parse(0.000000004)
    expect(r.success).toBe(false)
    expect(JSON.stringify(r.error?.issues)).toContain(NO_CABE)
  })

  // La columna guarda menos de un millón: antes pasaba y la base contestaba con un error de servidor; Infinity llegaba igual.
  it.each([1_000_000, 999999.999999995, Infinity])('rechaza %s diciendo el tope', v => {
    const r = parse(v)
    expect(r.success).toBe(false)
    expect(JSON.stringify(r.error?.issues)).toContain(MUY_GRANDE)
  })
})
