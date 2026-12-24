import { z } from 'zod'
import { directoryInputSchema } from '@/mcp/directory/input'

// En el directorio, crear un descuento sólo crea descuentos MANUALES: uno automático lo aplica la caja a cuentas que ya
// estaban abiertas, y esta tanda no cambia el total de una cuenta abierta (auditoría 3-oct).
describe('parámetros del catálogo de directorio', () => {
  const schema = { venueId: z.string(), name: z.string(), automatic: z.boolean().optional(), confirm: z.boolean().optional() }

  it('create_discount pierde el parámetro «automatic» y conserva los demás', () => {
    const out = directoryInputSchema('create_discount', schema)
    expect(Object.keys(out ?? {}).sort()).toEqual(['confirm', 'name', 'venueId'])
  })

  it('un «automatic» enviado de todos modos se descarta al validar', () => {
    const parsed = z.object(directoryInputSchema('create_discount', schema)!).parse({ venueId: 'v', name: 'X', automatic: true })
    expect(parsed).toEqual({ venueId: 'v', name: 'X' })
  })

  // D13.2: `reportType` es nuevo en el MCP manual; el catálogo certificado no cambia lo que ya se revisó.
  it('export_sales_summary pierde «reportType» en el directorio', () => {
    const esquema = { venueId: z.string(), sections: z.string().optional(), reportType: z.string().optional() }
    expect(Object.keys(directoryInputSchema('export_sales_summary', esquema) ?? {}).sort()).toEqual(['sections', 'venueId'])
  })

  // hz:5fad4f26:D1: el área de reportes es nueva en el MCP manual; el certificado conserva la entrada que se revisó.
  it('create_category pierde «reportArea» en el directorio', () => {
    const esquema = { venueId: z.string(), name: z.string(), description: z.string().optional(), reportArea: z.string().optional() }
    expect(Object.keys(directoryInputSchema('create_category', esquema) ?? {}).sort()).toEqual(['description', 'name', 'venueId'])
  })

  // hz:99e19f75:D2: el MCP manual acepta $0 en una clase o una cita; el certificado conserva la entrada que se revisó.
  it('set_menu_item_price sigue pidiendo un precio mayor a cero en el directorio', () => {
    const esquema = { venueId: z.string(), name: z.string(), price: z.number().nonnegative().describe('nuevo') }
    const certificado = z.object(directoryInputSchema('set_menu_item_price', esquema)!)
    expect(certificado.safeParse({ venueId: 'v', name: 'Yoga', price: 0 }).success).toBe(false)
    expect(certificado.safeParse({ venueId: 'v', name: 'Yoga', price: 120 }).success).toBe(true)
    expect(certificado.shape.price.description).toBe('New price in major units (e.g. 120 for $120.00)')
  })

  // hz:5e629f81:D4: la ubicación en almacén es nueva en el MCP manual.
  it('update_raw_material pierde «storageLocation» en el directorio', () => {
    const esquema = { venueId: z.string(), name: z.string().optional(), storageLocation: z.string().nullable().optional() }
    expect(Object.keys(directoryInputSchema('update_raw_material', esquema) ?? {}).sort()).toEqual(['name', 'venueId'])
  })

  // hz:5e629f81:D4 (Codex r2): surtir en presentación nace en el MCP manual; el certificado conserva la entrada que se revisó.
  it.each([
    [
      'create_inter_venue_transfer',
      { sourceRawMaterialId: 'a', destinationRawMaterialId: 'b', quantity: 1, notes: 'n' },
      { destinationArea: 'X' },
    ],
    ['dispatch_inter_venue_transfer', { itemId: 'i', quantity: 1, shortfallReason: 'faltó' }, { presentationQuantity: 2 }],
    ['receive_inter_venue_transfer', { itemId: 'i', quantity: 1 }, { presentationQuantity: 2 }],
  ])('%s: sus renglones quedan como se revisaron', (tool, revisado, nuevo) => {
    const libre = {
      items: z.array(z.object({}).passthrough()),
      expectedVersion: z.number().optional(),
      confirmarRepetida: z.boolean().optional(),
    }
    const entrada = z.object(directoryInputSchema(tool, libre)! as z.ZodRawShape)
    expect(entrada.parse({ items: [{ ...revisado, ...nuevo }] })).toEqual({ items: [revisado] })
    expect(entrada.safeParse({ items: [{ ...revisado, quantity: undefined, ...nuevo }] }).success).toBe(false)
    if (tool === 'receive_inter_venue_transfer') expect(Object.keys(entrada.shape)).toEqual(['items'])
  })

  it('set_raw_material_presentations: el certificado no recibe el precio de surtido', () => {
    const libre = { presentations: z.array(z.object({}).passthrough()) }
    const caja = { name: 'caja', factorToBase: 12, tareWeight: null, isPurchase: true, isDefaultOut: false }
    const entrada = z.object(directoryInputSchema('set_raw_material_presentations', libre)! as z.ZodRawShape)
    expect(entrada.parse({ presentations: [{ ...caja, transferPrice: 5 }] })).toEqual({ presentations: [caja] })
  })

  it('las demás herramientas conservan su esquema tal cual', () => {
    expect(directoryInputSchema('create_coupon', schema)).toBe(schema)
    expect(directoryInputSchema('daily_sales', undefined)).toBeUndefined()
  })
})
