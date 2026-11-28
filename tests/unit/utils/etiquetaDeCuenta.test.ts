import { etiquetaDeCuenta } from '@/utils/etiquetaDeCuenta'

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
})
