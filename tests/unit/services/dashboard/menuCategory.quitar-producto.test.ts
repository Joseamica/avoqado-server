/**
 * Quitar productos de una categoría (hz:5fad4f26:D11): el panel manda la lista EXPLÍCITA de los que se quitaron
 * (`removedProductIds`). El esquema de la ruta la tiene que dejar pasar (zod quita las llaves que no conoce: sin ella, el servicio
 * nunca la vería) y con tope. El comportamiento contra la base vive en
 * tests/integration/dashboard/categoriaQuitarProducto.integration.test.ts.
 */
import { prismaMock } from '../../../__helpers__/setup'
import * as menuService from '../../../../src/services/dashboard/menu.dashboard.service'
import { CreateMenuCategorySchema, UpdateMenuCategorySchema } from '../../../../src/schemas/dashboard/menuCategory.schema'

jest.mock('../../../../src/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn().mockReturnValue(null) },
}))

describe('updateMenuCategory: una variante entre los quitados', () => {
  beforeEach(() => jest.clearAllMocks())

  it('🔴 se rechaza (409) antes de escribir nada: una variante cambia de categoría desde su familia', async () => {
    prismaMock.product.findFirst.mockResolvedValueOnce({ productGroup: { name: 'Playera' } } as any)

    const intento = menuService.updateMenuCategory('venue-xyz', 'cat-001', { removedProductIds: ['p-talla-m'] } as any)

    await expect(intento).rejects.toMatchObject({
      statusCode: 409,
      message: '«Playera» tiene variantes: cambia la categoría desde ese producto.',
    })
    // Sólo cuentan las que SIGUEN en esta categoría (las que de verdad se moverían).
    expect(prismaMock.product.findFirst.mock.calls[0][0]).toMatchObject({
      where: { id: { in: ['p-talla-m'] }, venueId: 'venue-xyz', productGroupId: { not: null }, NOT: { categoryId: { not: 'cat-001' } } },
    })
    expect(prismaMock.menuCategory.findUnique).not.toHaveBeenCalled()
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })
})

const params = { venueId: 'cjld2cjxh0000qzrmn831i7rn', categoryId: 'cat-001' }

describe('esquema de «Editar categoría»: productos quitados', () => {
  it('🔴 deja pasar la lista de quitados (ids que ya existen, también los que no son cuid)', () => {
    const r = UpdateMenuCategorySchema.parse({ body: { removedProductIds: ['p-bbq', 'cjld2cjxh0000qzrmn831i7rn'] }, params })
    expect(r.body.removedProductIds).toEqual(['p-bbq', 'cjld2cjxh0000qzrmn831i7rn'])
  })

  it('🔴 rechaza un id con caracteres raros y más de 1,000 de golpe', () => {
    expect(UpdateMenuCategorySchema.safeParse({ body: { removedProductIds: ['p bbq'] }, params }).success).toBe(false)
    const ids = Array.from({ length: 1001 }, (_, i) => `p-${i}`)
    expect(UpdateMenuCategorySchema.safeParse({ body: { removedProductIds: ids }, params }).success).toBe(false)
    expect(UpdateMenuCategorySchema.safeParse({ body: { removedProductIds: ids.slice(1) }, params }).success).toBe(true)
  })

  it('es sólo de la edición: el alta no la conoce y sin mandarla no aparece', () => {
    expect(UpdateMenuCategorySchema.parse({ body: { name: 'Hamburguesas' }, params }).body).not.toHaveProperty('removedProductIds')
    const alta = CreateMenuCategorySchema.parse({
      body: { name: 'Hamburguesas', removedProductIds: ['p-bbq'] },
      params: { venueId: params.venueId },
    })
    expect(alta.body).not.toHaveProperty('removedProductIds')
  })
})
