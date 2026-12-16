/** hz:86fd7984:D1: el recibo digital de una venta pagada con tarjeta de regalo decía «OTHER». */
import { nombreDelPago, nombreEnElRecibo } from '@/services/shared/nombreDelPago'

describe('nombreEnElRecibo', () => {
  it('🔴 un cobro OTHER lleva el nombre con que se cobró', () => {
    expect(nombreEnElRecibo({ method: 'OTHER', tenderLabel: 'Tarjeta de regalo' })).toEqual({ tenderLabel: 'Tarjeta de regalo' })
  })

  it('la tarjeta de otra terminal, sin catálogo, lleva el texto de su botón', () => {
    expect(nombreEnElRecibo({ method: 'OTHER', externalSource: 'Tarjeta (terminal externa)' })).toEqual({
      tenderLabel: 'Tarjeta (otra terminal)',
    })
  })

  it('🔴 un texto interno en `externalSource` no le llega al cliente', () => {
    expect(nombreEnElRecibo({ method: 'OTHER', externalSource: 'Conciliación turno noche' })).toEqual({})
    expect(nombreEnElRecibo({ method: 'OTHER', tenderLabel: '  ' })).toEqual({})
  })

  it('los demás métodos ya tienen su nombre: la máquina de efectivo sigue diciendo «Efectivo»', () => {
    expect(nombreEnElRecibo({ method: 'CASH', tenderLabel: 'Efectivo · máquina' })).toEqual({})
    expect(nombreEnElRecibo({ method: 'CREDIT_CARD', tenderLabel: null })).toEqual({})
  })

  it('el detalle de la venta en el POS no cambia: ahí el nombre sale con cualquier método', () => {
    expect(nombreDelPago({ method: 'CASH', tenderLabel: 'Efectivo · máquina' })).toBe('Efectivo · máquina')
    expect(nombreDelPago({ method: 'CASH' })).toBeNull()
  })
})
