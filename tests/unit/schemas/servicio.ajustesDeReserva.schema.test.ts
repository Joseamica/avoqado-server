/**
 * Regresión (hz:cf6cbc51:D6) — «Crear servicio» / «Editar servicio» del dashboard: tres ajustes no llegaban a la base.
 *
 * El panel manda `allowCreditRedemption` («Acepta paquetes»), `requireCreditForBooking` («Requiere crédito») y
 * `upfrontPolicy` (pago anticipado). `validateRequest` reemplaza `req.body` con lo validado, así que un campo que el
 * esquema no declara se tira en silencio: al crear se perdían los tres y al editar se perdía `upfrontPolicy`.
 */

import { CreateProductWithInventorySchema } from '@/schemas/dashboard/inventory.schema'
import { UpdateProductSchema } from '@/schemas/dashboard/menu.schema'

const CUID = 'cjld2cjxh0000qzrmn831i7rn'

const alta = (product: Record<string, unknown>) => ({
  params: { venueId: CUID },
  body: {
    product: { name: 'Pilates', price: 250, categoryId: CUID, type: 'CLASS', ...product },
    inventory: { useInventory: false },
  },
})

const edicion = (body: Record<string, unknown>) => ({ params: { venueId: CUID, productId: CUID }, body })

describe('Alta de servicio (/inventory/wizard/complete) — ajustes de reserva', () => {
  it('conserva «Requiere crédito», «Acepta paquetes» y la política de pago anticipado', () => {
    const ajustes = { requireCreditForBooking: true, allowCreditRedemption: false, upfrontPolicy: 'required' }
    const result = CreateProductWithInventorySchema.safeParse(alta(ajustes))
    expect(result.success).toBe(true)
    if (result.success) expect(result.data.body.product).toMatchObject(ajustes)
  })

  it('sin los ajustes sigue siendo válido (quedan los de siempre)', () => {
    const result = CreateProductWithInventorySchema.safeParse(alta({}))
    expect(result.success).toBe(true)
    if (result.success) expect(result.data.body.product.upfrontPolicy).toBeUndefined()
  })

  it('una política de pago que no existe se rechaza con mensaje en español', () => {
    const result = CreateProductWithInventorySchema.safeParse(alta({ upfrontPolicy: 'siempre' }))
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.issues[0].message).toBe('La política de pago anticipado no es válida')
  })
})

describe('Edición de servicio (PUT /products/:productId) — política de pago anticipado', () => {
  it.each(['inherit', 'required', 'at_venue', 'optional'])('acepta %s', upfrontPolicy => {
    const result = UpdateProductSchema.safeParse(edicion({ upfrontPolicy }))
    expect(result.success).toBe(true)
    if (result.success) expect(result.data.body.upfrontPolicy).toBe(upfrontPolicy)
  })

  it('una política que no existe se rechaza con mensaje en español', () => {
    const result = UpdateProductSchema.safeParse(edicion({ upfrontPolicy: 'AT_VENUE' }))
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.issues[0].message).toBe('La política de pago anticipado no es válida')
  })
})
