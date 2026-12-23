import casos from '../../../fixtures/redondeo-de-efectivo-casos.json'
import { esRedondeoValido, redondearEfectivo, type CashRoundingModeTS } from '../../../../src/services/shared/redondeoDeEfectivo'

describe('redondearEfectivo (vectores compartidos con el POS)', () => {
  it.each(casos as Array<[number, CashRoundingModeTS, number]>)('%i en %s ⇒ %i', (due, mode, r) => {
    expect(redondearEfectivo(due, mode)).toBe(r)
  })
})

describe('esRedondeoValido', () => {
  it('acepta sólo el redondeo real del modo del aparato, o 0', () => {
    expect(esRedondeoValido(3992, 8, 'UP')).toBe(true)
    expect(esRedondeoValido(3992, -42, 'UP')).toBe(false)
    expect(esRedondeoValido(3992, 8, 'OFF')).toBe(false)
    expect(esRedondeoValido(3992, 0, 'OFF')).toBe(true)
    expect(esRedondeoValido(4000, 50, 'UP')).toBe(false)
    expect(esRedondeoValido(2, -2, 'DOWN')).toBe(false)
    expect(esRedondeoValido(3992, 8, null)).toBe(false)
    expect(esRedondeoValido(3992, 0, undefined)).toBe(true)
  })
})
