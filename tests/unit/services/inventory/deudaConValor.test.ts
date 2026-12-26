/**
 * El valor de lo que salió sin existencia (hz:77bc0e80:D41, v6): lo que suma una salida sin lote y lo que corrige la entrada que la
 * repone. Reglas puras, en pesos; los escritores van contra PostgreSQL en `tests/integration/inventory/costoAlReponer.integration.test.ts`.
 */
import { Prisma } from '@prisma/client'

import { deudaViva, pagarConValor, sumarFaltante } from '@/services/inventory/deudaConValor'

const N = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v)
const guardada = (cantidad: string | null, valor: string | null) => ({
  negativeStockQuantity: cantidad === null ? null : N(cantidad),
  negativeStockValue: valor === null ? null : N(valor),
})
const deuda = (d: { cantidad: Prisma.Decimal; valor: Prisma.Decimal }) => [d.cantidad.toFixed(), d.valor.toFixed(2)]
const pago = (saldoAntes: string, pagado: string, valorPagado: string, g: ReturnType<typeof guardada>, esRegreso = false) => {
  const r = pagarConValor({ saldoAntes: N(saldoAntes), pagado: N(pagado), valorPagado: N(valorPagado), esRegreso, guardada: g })
  return { queda: deuda(r.deuda), real: r.real.toFixed(2), provisional: r.provisional.toFixed(2) }
}

describe('lo que salió sin existencia, con su valor (D41 v6)', () => {
  describe('la salida suma', () => {
    const suma = (saldoAntes: string, faltante: string, costo: string | null, g = guardada(null, null)) =>
      deuda(sumarFaltante({ saldoAntes: N(saldoAntes), faltante: N(faltante), costo: costo === null ? null : N(costo), guardada: g }))

    it('200 ml de leche a $5 sin existencia: debe 200 ml por $5', () => {
      expect(suma('0', '200', '5')).toEqual(['200', '5.00'])
    })

    it('otra venta sin existencia se acumula', () => {
      expect(suma('-200', '100', '2.50', guardada('200', '5'))).toEqual(['300', '7.50'])
    })

    it('un saldo de 1 kg que ningún lote respaldaba: de los 2 kg sólo 1 es deuda, con su parte del costo', () => {
      expect(suma('1', '2', '100')).toEqual(['1', '50.00'])
    })

    it('salió sin costo conocido: debe la cantidad, por $0', () => {
      expect(suma('0', '2', null)).toEqual(['2', '0.00'])
    })

    it('no hereda el valor de una deuda ya saldada por fuera', () => {
      expect(suma('0', '1', '30', guardada('4', '99'))).toEqual(['1', '30.00'])
    })
  })

  describe('la entrada corrige', () => {
    it('el latte: debía 200 ml por $5 y lo que entró las vale $6 → $1 más de costo, y ya no debe nada', () => {
      expect(pago('-200', '200', '6', guardada('200', '5'))).toEqual({ queda: ['0', '0.00'], real: '6.00', provisional: '5.00' })
    })

    it('entró más barato: la diferencia sale a favor', () => {
      expect(pago('-1', '1', '40', guardada('1', '50'))).toEqual({ queda: ['0', '0.00'], real: '40.00', provisional: '50.00' })
    })

    it('en tres partes, lo que salió de la deuda suma $10.00 exactos', () => {
      const una = pago('-3', '1', '4', guardada('3', '10'))
      expect(una).toEqual({ queda: ['2', '6.67'], real: '4.00', provisional: '3.33' })
      const dos = pago('-2', '1', '4', guardada('2', '6.67'))
      expect(dos).toEqual({ queda: ['1', '3.33'], real: '4.00', provisional: '3.34' })
      const tres = pago('-1', '1', '4', guardada('1', '3.33'))
      expect(tres).toEqual({ queda: ['0', '0.00'], real: '4.00', provisional: '3.33' })
    })

    it('la deuda de antes de esta regla se paga primero y no se corrige', () => {
      // Debe 2 kg: 1 de antes (sin valor guardado) y 1 por $50. Entra 1 kg por $100: es el de antes.
      expect(pago('-2', '1', '100', guardada('1', '50'))).toEqual({ queda: ['1', '50.00'], real: '0.00', provisional: '0.00' })
      // Entran 2 kg por $200: la mitad es el de antes; el otro sí se corrige.
      expect(pago('-2', '2', '200', guardada('1', '50'))).toEqual({ queda: ['0', '0.00'], real: '100.00', provisional: '50.00' })
      expect(pago('-2', '2', '200', guardada(null, null))).toEqual({ queda: ['0', '0.00'], real: '0.00', provisional: '0.00' })
    })

    it('si otra versión del servidor pagó una parte sin anotarlo, sólo cuenta lo que de verdad se debe', () => {
      expect(pago('-1', '1', '100', guardada('2', '100'))).toEqual({ queda: ['0', '0.00'], real: '100.00', provisional: '50.00' })
    })

    it('una compra a $0 no corrige (sin costo capturado, founder 5-dic) pero sí paga', () => {
      expect(pago('-1', '1', '0', guardada('1', '50'))).toEqual({ queda: ['0', '0.00'], real: '50.00', provisional: '50.00' })
    })

    it('el regreso de una venta que salió a $0 sí vale $0', () => {
      expect(pago('-2', '1', '0', guardada('2', '25'), true)).toEqual({ queda: ['1', '12.50'], real: '0.00', provisional: '12.50' })
    })

    it('menos de una milésima por pagar es nada: se lleva todo el valor', () => {
      expect(pago('-0.028', '0.0279', '3', guardada('0.028', '2'))).toEqual({ queda: ['0', '0.00'], real: '3.00', provisional: '2.00' })
    })
  })

  it('con saldo positivo no se debe nada, diga lo que diga lo guardado', () => {
    const v = deudaViva(N('5'), guardada('2', '40'))
    expect([...deuda(v), v.heredada.toFixed()]).toEqual(['0', '0.00', '0'])
  })
})
