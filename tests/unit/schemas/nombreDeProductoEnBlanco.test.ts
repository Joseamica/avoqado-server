/**
 * hz:e8fc64b1:D6 · Un nombre de puros espacios pasaba y el producto salía sin nombre en la caja. Se rechaza en todas las entradas; el
 * nombre no se recorta: en una variante, quitarle un espacio que ya tenía contaría como cambiar un dato del padre.
 */
import { CreateProductSchema, UpdateProductSchema } from '@/schemas/dashboard/menu.schema'
import {
  CreateProductWithInventorySchema,
  EditProductWithInventorySchema,
  ProductWizardStep1Schema,
} from '@/schemas/dashboard/inventory.schema'

const CUID = 'cjld2cjxh0000qzrmn831i7rn'
const params = { venueId: CUID, productId: CUID }
const alta = { sku: 'Y1', categoryId: CUID, price: 50 }

const entradas: Array<[string, (name: string) => { success: boolean; error?: { issues: { message: string }[] }; data?: any }]> = [
  ['el alta', name => CreateProductSchema.safeParse({ params, body: { ...alta, name } })],
  ['la edición', name => UpdateProductSchema.safeParse({ params, body: { name } })],
  ['el paso 1 del asistente', name => ProductWizardStep1Schema.safeParse({ params, body: { ...alta, name } })],
  [
    'el alta con inventario',
    name =>
      CreateProductWithInventorySchema.safeParse({ params, body: { product: { ...alta, name }, inventory: { useInventory: false } } }),
  ],
  [
    'la edición con inventario',
    name =>
      EditProductWithInventorySchema.safeParse({
        params,
        body: {
          product: { name, expectedInventoryMethod: null },
          inventory: { method: 'QUANTITY', initialStock: 1 },
          expectedRecipe: null,
        },
      }),
  ],
]

describe.each(entradas)('nombre del producto en %s', (_entrada, leer) => {
  it.each([[''], ['   '], ['\t\n']])('%j se rechaza y dice por qué', name => {
    const r = leer(name)
    expect(r.success).toBe(false)
    expect(r.error!.issues.map(i => i.message)).toEqual(['El nombre del producto es obligatorio'])
  })

  it('con espacios en las orillas pasa, sin recortarlo', () => {
    const r = leer(' Pan ')
    expect(r.success).toBe(true)
    expect((r.data.body.product ?? r.data.body).name).toBe(' Pan ')
  })
})
