/**
 * hz:e8fc64b1:D6 · Un nombre de puros espacios pasaba y el producto salía sin nombre en la caja. Se rechaza en todas las entradas; el
 * nombre no se recorta: en una variante, quitarle un espacio que ya tenía contaría como cambiar un dato del padre.
 */
import { CreateProductSchema, ImportMenuSchema, UpdateProductSchema } from '@/schemas/dashboard/menu.schema'
import {
  CreateProductWithInventorySchema,
  EditProductWithInventorySchema,
  ProductWizardStep1Schema,
} from '@/schemas/dashboard/inventory.schema'
import { UpdateStep4Schema } from '@/schemas/onboarding.schema'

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

entradas.push([
  'el menú del alta de un negocio',
  name => {
    const r = UpdateStep4Schema.safeParse({
      params: { organizationId: CUID },
      body: { method: 'csv', products: [{ name, sku: 'Y1', price: 50, categorySlug: 'panes' }] },
    })
    return r.success ? { success: true, data: { body: r.data.body.products![0] } } : r
  },
])
entradas.push([
  'la importación del menú',
  name => {
    const r = ImportMenuSchema.safeParse({
      params,
      body: { categories: [{ name: 'Panes', slug: 'panes', products: [{ name, sku: 'Y1', price: 50 }] }] },
    })
    return r.success ? { success: true, data: { body: r.data.body.categories[0].products[0] } } : r
  },
])

// El asistente nunca tuvo tope de letras; al estrenar la regla heredó el de 255 de la ficha y rechazaba un nombre que ya aceptaba.
it.each(entradas.filter(([entrada]) => /asistente|el alta con inventario|importación/.test(entrada)))(
  '%s sigue aceptando 256 letras',
  (_e, leer) => {
    expect(leer('a'.repeat(256)).success).toBe(true)
  },
)

it('la ficha conserva su tope de 255 y lo dice en español', () => {
  const r = UpdateProductSchema.safeParse({ params, body: { name: 'a'.repeat(256) } })
  expect(r.error!.issues.map(i => i.message)).toEqual(['El nombre del producto no puede pasar de 255 letras'])
})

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
