/**
 * El valor de lo que salió sin existencia (hz:77bc0e80:D41, v6): lo que suma una salida sin lote y lo que corrige la entrada que la
 * repone. Reglas puras, en pesos; los escritores van contra PostgreSQL en `tests/integration/inventory/costoAlReponer.integration.test.ts`.
 */
import { Prisma } from '@prisma/client'

import { deudaViva, pagarConValor, sumarFaltante } from '@/services/inventory/deudaConValor'
import { proporcion, repartirEntrada } from '@/services/inventory/importeDelLote'

const N = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v)
const guardada = (cantidad: string | null, valor: string | null) => ({
  negativeStockQuantity: cantidad === null ? null : N(cantidad),
  negativeStockValue: valor === null ? null : N(valor),
})
const deuda = (d: { cantidad: Prisma.Decimal; valor: Prisma.Decimal }) => [d.cantidad.toFixed(), d.valor.toFixed(2)]
const pago = (
  saldoAntes: string,
  pagado: string,
  valorPagado: string,
  g: ReturnType<typeof guardada>,
  { traePrecio = false, importe = valorPagado } = {},
) => {
  const r = pagarConValor({
    saldoAntes: N(saldoAntes),
    pagado: N(pagado),
    importe: N(importe),
    valorPagado: N(valorPagado),
    traePrecio,
    guardada: g,
  })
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

    it('la parte que paga vale menos de medio centavo, pero la compra sí traía precio: corrige', () => {
      expect(pago('-0.001', '0.001', '0', guardada('0.001', '0.02'), { importe: '4' })).toEqual({
        queda: ['0', '0.00'],
        real: '0.00',
        provisional: '0.02',
      })
    })

    it('el regreso de una venta que salió a $0 sí vale $0', () => {
      expect(pago('-2', '1', '0', guardada('2', '25'), { traePrecio: true })).toEqual({
        queda: ['1', '12.50'],
        real: '0.00',
        provisional: '12.50',
      })
    })

    it('menos de una milésima por pagar es nada: se lleva todo el valor', () => {
      expect(pago('-0.028', '0.0279', '3', guardada('0.028', '2'))).toEqual({ queda: ['0', '0.00'], real: '3.00', provisional: '2.00' })
    })
  })

  it('miles de ventas y entradas al azar, con precios de centavos y milésimas: siempre cuadra al centavo', () => {
    let semilla = 41
    const azar = (n: number) => (semilla = (semilla * 48271) % 2147483647) % n
    let g = guardada(null, null)
    let [saldo, lotes, lotesValen, costoDeVentas, entro] = [N(0), N(0), N(0), N(0), N(0)]
    for (let i = 0; i < 20_000; i++) {
      const cantidad = N(azar(5) ? 1 + azar(9) : 1 + azar(2000)).div(1000)
      const importe = cantidad
        .mul(1 + azar(1000))
        .div(100)
        .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
      // El saldo ronda el cero, que es donde se debe y se paga: con deuda casi siempre entra; sin ella casi siempre se vende.
      if (saldo.isNegative() ? azar(3) : !azar(3)) {
        const pagado = Prisma.Decimal.min(Prisma.Decimal.max(saldo.neg(), 0), cantidad)
        const { valorPagado, valorDelLote } = repartirEntrada(importe, cantidad, pagado)
        const r = pagarConValor({ saldoAntes: saldo, pagado, importe, valorPagado, traePrecio: false, guardada: g })
        // Una entrada a $0.00 no trae precio: paga y no corrige, así que lo pagado se queda en el costo de ventas.
        if (importe.isZero()) entro = entro.add(r.provisional)
        costoDeVentas = costoDeVentas.add(r.real).sub(r.provisional)
        g = { negativeStockQuantity: r.deuda.cantidad, negativeStockValue: r.deuda.valor }
        ;[saldo, lotes, lotesValen, entro] = [
          saldo.add(cantidad),
          lotes.add(cantidad).sub(pagado),
          lotesValen.add(valorDelLote),
          entro.add(importe),
        ]
      } else {
        const delLote = Prisma.Decimal.min(lotes, cantidad)
        const vale = delLote.equals(lotes) ? lotesValen : proporcion(lotesValen, lotes, delLote)
        const faltante = cantidad.sub(delLote)
        const costo = faltante.isZero() ? N(0) : importe
        const d = sumarFaltante({ saldoAntes: saldo.sub(delLote), faltante, costo, guardada: g })
        g = { negativeStockQuantity: d.cantidad, negativeStockValue: d.valor }
        ;[saldo, lotes, lotesValen, costoDeVentas] = [
          saldo.sub(cantidad),
          lotes.sub(delLote),
          lotesValen.sub(vale),
          costoDeVentas.add(vale).add(costo),
        ]
      }
      const cuadre = costoDeVentas.add(lotesValen).sub(g.negativeStockValue ?? 0)
      if (!cuadre.equals(entro)) throw new Error(`movimiento ${i}: ${cuadre.toFixed()} contra ${entro.toFixed()}`)
    }
    expect(costoDeVentas.greaterThan(0)).toBe(true)
  })

  it('con saldo positivo no se debe nada, diga lo que diga lo guardado', () => {
    const v = deudaViva(N('5'), guardada('2', '40'))
    expect([...deuda(v), v.heredada.toFixed()]).toEqual(['0', '0.00', '0'])
  })
})
