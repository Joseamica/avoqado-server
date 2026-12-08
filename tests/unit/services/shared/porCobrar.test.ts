/**
 * S4 (hz:ca384958:D3): el combo sólo se canjea con un método de cobro inmediato. Lista CERRADA: CASH y CARD, sin importar mayúsculas
 * ni espacios (lo que manda la venta de ANDROID); cualquier otro texto, PAY_LATER o nada no es inmediato.
 */
import { metodoDeCobroInmediato, metodoNormalizado, payLaterDesdeMetodoDePago } from '../../../../src/services/shared/porCobrar'

describe('S4 · método de cobro inmediato', () => {
  it('metodoDeCobroInmediato acepta CASH y CARD, sin importar mayúsculas ni espacios', () => {
    for (const m of ['CASH', 'CARD', 'cash', ' card ', 'Cash']) expect(metodoDeCobroInmediato(m)).toBe(true)
    expect(metodoNormalizado(' cash ')).toBe('CASH')
    expect(metodoNormalizado('card')).toBe('CARD')
  })

  it('rechaza PAY_LATER, vacío, null y un texto desconocido (OTRO, Efectivo)', () => {
    for (const m of ['PAY_LATER', '', '   ', null, undefined, 'OTRO', 'Efectivo', 'CASHBACK', 3, {}]) {
      expect(metodoDeCobroInmediato(m)).toBe(false)
      expect(metodoNormalizado(m)).toBeNull()
    }
  })

  it('payLaterDesdeMetodoDePago no cambia', () => {
    expect(payLaterDesdeMetodoDePago('PAY_LATER')).toBe(true)
    expect(payLaterDesdeMetodoDePago(' pay_later ')).toBe(true)
    expect(payLaterDesdeMetodoDePago('CASH')).toBe(false)
    expect(payLaterDesdeMetodoDePago('OTRO')).toBe(false)
    expect(payLaterDesdeMetodoDePago('')).toBeNull()
    expect(payLaterDesdeMetodoDePago(null)).toBeNull()
  })
})
