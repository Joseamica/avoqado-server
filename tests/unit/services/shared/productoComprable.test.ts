/**
 * hz:99a60f18:D1 (Codex r3 #6): un solo clasificador decide si un producto se compra como mercancía de reventa. La receta cuenta
 * aunque `inventoryMethod` venga nulo (catálogo antiguo), y sin fila de `Inventory` no hay dónde recibir.
 */
import { metodoDeInventarioEfectivo, motivoParaNoComprarProducto, productoComprable } from '@/services/shared/productoComprable'

const base = { trackInventory: true, unit: 'UNIT' as const, inventoryMethod: 'QUANTITY' as const, recipe: null, inventory: { id: 'inv' } }

describe('productoComprable (hz:99a60f18:D1)', () => {
  it('P1 por pieza con su fila de inventario se compra', () => {
    expect(productoComprable(base)).toBe(true)
  })
  it('P1 con receta y método nulo (catálogo antiguo) NO se compra', () => {
    expect(productoComprable({ ...base, inventoryMethod: null, recipe: { id: 'r' } })).toBe(false)
  })
  it('P1 con método RECIPE no se compra aunque conserve su fila', () => {
    expect(productoComprable({ ...base, inventoryMethod: 'RECIPE' })).toBe(false)
  })
  it('P2 sin fila de inventario no se compra', () => {
    expect(productoComprable({ ...base, inventory: null })).toBe(false)
  })
  it('P2 sin control de inventario o sin unidad no se compra', () => {
    expect(productoComprable({ ...base, trackInventory: false })).toBe(false)
    expect(productoComprable({ ...base, unit: null })).toBe(false)
  })
  it('P2 el motivo dice lo que de verdad falta: el control de inventario o la unidad (full-testing en la SAMSUNG)', () => {
    const conNombre = { ...base, name: 'Refresco 600 ml' }
    expect(motivoParaNoComprarProducto({ ...conNombre, trackInventory: false })).toBe(
      '"Refresco 600 ml" no tiene control de inventario activo: actívalo en el panel.',
    )
    expect(motivoParaNoComprarProducto({ ...conNombre, unit: null })).toBe(
      '"Refresco 600 ml" no tiene unidad de medida: defínela en el panel.',
    )
    expect(motivoParaNoComprarProducto(conNombre)).toBeNull()
  })
  it('P2 el método efectivo: el guardado gana, luego la receta, y sin control es nulo', () => {
    expect(metodoDeInventarioEfectivo({ trackInventory: true, inventoryMethod: 'QUANTITY', recipe: { id: 'r' } })).toBe('QUANTITY')
    expect(metodoDeInventarioEfectivo({ trackInventory: true, inventoryMethod: null, recipe: { id: 'r' } })).toBe('RECIPE')
    expect(metodoDeInventarioEfectivo({ trackInventory: true, inventoryMethod: null, recipe: null })).toBeNull()
    expect(metodoDeInventarioEfectivo({ trackInventory: false, inventoryMethod: 'QUANTITY', recipe: null })).toBeNull()
  })
})
