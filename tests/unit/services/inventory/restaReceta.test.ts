import { Prisma } from '@prisma/client'
import { costoDelProducto, restaReceta, usaReceta, type ProductoParaReceta } from '@/services/inventory/restaReceta'

const D = (n: number) => new Prisma.Decimal(n)
const receta = { totalCost: D(4.5), lines: [{ id: 'l1' }] }
const concha = (cambios: Partial<ProductoParaReceta> = {}): ProductoParaReceta => ({
  trackInventory: true,
  inventoryMethod: 'QUANTITY',
  deductRecipeOnSale: true,
  soldByWeight: false,
  cost: D(9),
  recipe: receta,
  ...cambios,
})

describe('restaReceta / usaReceta / costoDelProducto (hz:ddfcd1d0:D4)', () => {
  it('pieza con la casilla y receta con ingrediente obligatorio: resta la receta y cuesta lo de sus gramos', () => {
    expect(restaReceta(concha())).toBe(true)
    expect(costoDelProducto(concha())?.toNumber()).toBe(4.5)
  })

  it.each([
    ['sin la casilla', { deductRecipeOnSale: false }],
    ['por kilo', { soldByWeight: true }],
    ['sin inventario', { trackInventory: false }],
    ['por receta (no es pieza)', { inventoryMethod: 'RECIPE' }],
    ['sin receta', { recipe: null }],
    ['receta sólo con opcionales', { recipe: { totalCost: D(1), lines: [] } }],
  ])('%s: no resta la receta', (_n, cambios) => {
    expect(restaReceta(concha(cambios as Partial<ProductoParaReceta>))).toBe(false)
  })

  it('regresión: una pieza sin la casilla con su receta guardada (dormida) se costea por su costo, como hoy', () => {
    const p = concha({ deductRecipeOnSale: false })
    expect(usaReceta(p)).toBe(false)
    expect(costoDelProducto(p)?.toNumber()).toBe(9)
  })

  it('regresión: por receta y el viejo «sin método con receta» se costean por la receta', () => {
    expect(costoDelProducto(concha({ inventoryMethod: 'RECIPE', deductRecipeOnSale: false }))?.toNumber()).toBe(4.5)
    expect(costoDelProducto(concha({ inventoryMethod: null, deductRecipeOnSale: false }))?.toNumber()).toBe(4.5)
  })

  it('regresión: por cantidad sin receta usa su costo; sin costo, null', () => {
    expect(costoDelProducto(concha({ recipe: null, deductRecipeOnSale: false }))?.toNumber()).toBe(9)
    expect(costoDelProducto(concha({ recipe: null, deductRecipeOnSale: false, cost: null }))).toBeNull()
  })
})
