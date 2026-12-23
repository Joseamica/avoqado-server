import { UpdateRawMaterialSchema } from '@/schemas/dashboard/inventory.schema'

// hz:fadcb147:D40 (Codex r1 #8): el editor del DASHBOARD reenvía la existencia tal cual al guardar. Desde D14 una venta
// puede dejarla en negativo, y el tope en 0 tumbaba con 400 el guardado de ese ingrediente. El servicio la ignora.
describe('UpdateRawMaterialSchema', () => {
  const params = { venueId: 'cm0venue000000000000000001', rawMaterialId: 'cm0rawmat00000000000000001' }

  it('acepta una existencia negativa reenviada por el editor', () => {
    const r = UpdateRawMaterialSchema.safeParse({ params, body: { name: 'Harina', currentStock: -1.5, unit: 'KILOGRAM' } })
    expect(r.success).toBe(true)
  })

  it('sigue rechazando una unidad inválida con el texto en español', () => {
    const r = UpdateRawMaterialSchema.safeParse({ params, body: { unit: 'TONELADA' } })
    expect(r.success).toBe(false)
    expect(JSON.stringify(r.error?.issues)).toContain('La unidad de medida no es válida')
  })
})
