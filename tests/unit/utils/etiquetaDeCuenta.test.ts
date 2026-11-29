import { etiquetaDeCuenta, etiquetaDeFicha } from '@/utils/etiquetaDeCuenta'

describe('etiquetaDeCuenta', () => {
  it('ficha con nombre de cuenta ⇒ el nombre', () => {
    expect(etiquetaDeCuenta({ table: { number: 'Barra 7', isTabSlot: true }, customerName: 'Juan' })).toBe('Juan')
  })
  it('ficha sin nombre ⇒ «Barra N»', () => {
    expect(etiquetaDeCuenta({ table: { number: 'Barra 7', isTabSlot: true }, customerName: null })).toBe('Barra 7')
  })
  it('mesa normal ⇒ lo de hoy, aunque la orden traiga nombre', () => {
    expect(etiquetaDeCuenta({ table: { number: '5', isTabSlot: false }, customerName: 'Ana' })).toBe('Mesa 5')
    expect(etiquetaDeCuenta({ table: { number: '5' } })).toBe('Mesa 5')
  })
  it('sin mesa ⇒ null', () => {
    expect(etiquetaDeCuenta({ table: null, customerName: 'Juan' })).toBeNull()
  })

  // Ola 8 (r12 #4): el nombre propio de una mesa normal (regla del DASHBOARD #429 y de ANDROID): si el número ya trae una palabra, se
  // muestra tal cual; si no, «Mesa N». La cocina y la TPV nunca reciben «Mesa Mesa 7» ni «Mesa Barra 7».
  it.each([
    ['7', 'Mesa 7'],
    ['Mesa 7', 'Mesa 7'],
    ['Barra 7', 'Barra 7'],
    ['Bar 1', 'Bar 1'],
    ['Terraza', 'Terraza'],
    ['A1', 'Mesa A1'],
    ['12B', 'Mesa 12B'],
  ])('mesa normal «%s» ⇒ «%s»', (number, etiqueta) => {
    expect(etiquetaDeCuenta({ table: { number, isTabSlot: false }, customerName: 'Ana' })).toBe(etiqueta)
  })
})

// Ola 9 (r13 #4): el campo aditivo `etiqueta` del POS (cocina, detalle de la orden, Transacciones) sólo nombra fichas; en una mesa normal
// va null y el POS aplica su propia regla de nombre propio (una sola regla). La TPV y el MCP siguen con `etiquetaDeCuenta`.
describe('etiquetaDeFicha', () => {
  it('ficha con nombre ⇒ el nombre; sin nombre ⇒ «Barra N»', () => {
    expect(etiquetaDeFicha({ table: { number: 'Barra 7', isTabSlot: true }, customerName: 'Juan' })).toBe('Juan')
    expect(etiquetaDeFicha({ table: { number: 'Barra 7', isTabSlot: true }, customerName: null })).toBe('Barra 7')
  })
  it.each(['7', 'Mesa 7', 'Barra 7', 'Patio 1'])('mesa normal «%s» ⇒ null', number => {
    expect(etiquetaDeFicha({ table: { number, isTabSlot: false }, customerName: 'Ana' })).toBeNull()
  })
  it('sin mesa ⇒ null', () => expect(etiquetaDeFicha({ table: null })).toBeNull())
})
