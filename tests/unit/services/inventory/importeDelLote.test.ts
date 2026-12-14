/**
 * hz:77bc0e80:D41 · F1 — las reglas del importe de los lotes (spec §3 y §4), puras: sin base ni Prisma.
 */
import { Decimal } from '@prisma/client/runtime/library'

import {
  centavos,
  conTarifa,
  creditoDelRegreso,
  fijarInterruptorDeLotes,
  importeInicial,
  interruptorDeLotes,
  repartirEntrada,
  tomarDelLote,
  valorAcumulado,
  valorDeLaEntrega,
} from '@/services/inventory/importeDelLote'

const d = (x: Decimal.Value) => new Decimal(x)
const suma = (xs: Decimal[]) => xs.reduce((a, b) => a.add(b), d(0))

describe('centavos', () => {
  it('redondea a 2 decimales con la mitad hacia arriba', () => {
    expect(centavos('0.005').toFixed()).toBe('0.01')
    expect(centavos('0.0049').toFixed()).toBe('0')
    expect(centavos('33.335').toFixed()).toBe('33.34')
    expect(centavos('-0.005').toFixed()).toBe('-0.01')
  })
})

describe('tomarDelLote · R1 (prendido)', () => {
  it('vaciar el lote se lleva todo lo que queda', () => {
    const r = tomarDelLote({ remainingQuantity: 3, costPerUnit: '3.3333', remainingValue: '10.00' }, 3, true)
    expect(r.costo.toFixed(2)).toBe('10.00')
    expect(r.remainingQuantity.toFixed()).toBe('0')
    expect(r.remainingValue!.toFixed(2)).toBe('0.00')
  })

  it('3 salidas de 1/3 suman el lote', () => {
    let lote = { remainingQuantity: d(1), costPerUnit: d(10), remainingValue: d('10.00') as Decimal | null }
    const costos: Decimal[] = []
    for (const q of ['0.333', '0.333', '0.334']) {
      const r = tomarDelLote(lote, q, true)
      costos.push(r.costo)
      lote = { ...lote, remainingQuantity: r.remainingQuantity, remainingValue: r.remainingValue }
    }
    expect(suma(costos).toFixed(2)).toBe('10.00')
    expect(lote.remainingQuantity.toFixed()).toBe('0')
    expect(lote.remainingValue!.toFixed(2)).toBe('0.00')
  })

  it('1,000 salidas de 1 g a $0.004 suman el lote, y cada una ≤ $0.01', () => {
    // 1 kg a $4/kg: cada gramo vale $0.004. Las primeras se llevan $0.00 mientras RV ÷ RQ sube; el lote se corrige solo.
    let lote = { remainingQuantity: d(1), costPerUnit: d(4), remainingValue: d('4.00') as Decimal | null }
    const costos: Decimal[] = []
    for (let i = 0; i < 1000; i++) {
      const r = tomarDelLote(lote, '0.001', true)
      costos.push(r.costo)
      lote = { ...lote, remainingQuantity: r.remainingQuantity, remainingValue: r.remainingValue }
    }
    expect(suma(costos).toFixed(2)).toBe('4.00')
    expect(costos.every(c => c.lessThanOrEqualTo('0.01') && c.greaterThanOrEqualTo(0))).toBe(true)
    expect(lote.remainingQuantity.toFixed()).toBe('0')
    expect(lote.remainingValue!.toFixed(2)).toBe('0.00')
  })

  it('un lote a $0 da salidas de $0', () => {
    const r = tomarDelLote({ remainingQuantity: 5, costPerUnit: 0, remainingValue: 0 }, 2, true)
    expect(r.costo.toFixed(2)).toBe('0.00')
    expect(r.remainingValue!.toFixed(2)).toBe('0.00')
    expect(r.remainingQuantity.toFixed()).toBe('3')
  })

  it('un lote nulo guarda primero su importe inicial (importeInicial sin movimientos: centavos de RQ × costo) y después sale con R1', () => {
    // RQ × costo = 3 × 3.3335 = 10.0005 → importe $10.00; sale 1 de 3: centavos(10 × 1 ÷ 3) = 3.33
    const r = tomarDelLote({ remainingQuantity: 3, costPerUnit: '3.3335', remainingValue: null }, 1, true)
    expect(r.costo.toFixed(2)).toBe('3.33')
    expect(r.remainingValue!.toFixed(2)).toBe('6.67')
    expect(r.remainingQuantity.toFixed()).toBe('2')
  })

  it('nunca se lleva más de lo que tiene el lote: una salida mayor que su cantidad es un error de quien llama', () => {
    expect(() => tomarDelLote({ remainingQuantity: 1, costPerUnit: 1, remainingValue: 1 }, 2, true)).toThrow()
    expect(() => tomarDelLote({ remainingQuantity: 1, costPerUnit: 1, remainingValue: 1 }, -1, true)).toThrow()
  })
})

describe('tomarDelLote · apagado = la regla de hoy', () => {
  it('dos salidas de 1 de un lote de 2 a $0.0050 suman $0.0100, como hoy (sin redondear a centavos)', () => {
    const lote = { remainingQuantity: 2, costPerUnit: '0.0050', remainingValue: null }
    const a = tomarDelLote(lote, 1, false)
    const b = tomarDelLote({ ...lote, remainingQuantity: a.remainingQuantity }, 1, false)
    expect(a.costo.toFixed(4)).toBe('0.0050')
    expect(suma([a.costo, b.costo]).toFixed(4)).toBe('0.0100')
    expect(b.remainingQuantity.toFixed()).toBe('0')
  })

  it('no toca la columna nueva aunque el lote ya traiga importe de un encendido anterior', () => {
    const r = tomarDelLote({ remainingQuantity: 3, costPerUnit: '3.3333', remainingValue: '10.00' }, 1, false)
    expect(r.costo.toFixed(4)).toBe('3.3333') // q × costo, como hoy; no R1 (que daría 3.33)
    expect(r.remainingValue).toBeNull() // null = «no escribas la columna»
    expect(r.remainingQuantity.toFixed()).toBe('2')
  })
})

describe('repartirEntrada · R2', () => {
  it('todo a la deuda: el lote queda en 0 y valorPagado = I', () => {
    const r = repartirEntrada('100.00', 4, 4)
    expect(r.valorPagado.toFixed(2)).toBe('100.00')
    expect(r.valorDelLote.toFixed(2)).toBe('0.00')
  })

  it('nada a la deuda: valorPagado = 0 y todo al lote', () => {
    const r = repartirEntrada('100.00', 4, 0)
    expect(r.valorPagado.toFixed(2)).toBe('0.00')
    expect(r.valorDelLote.toFixed(2)).toBe('100.00')
  })

  it('una parte: los dos lados suman I', () => {
    const r = repartirEntrada('10.00', 3, 1)
    expect(r.valorPagado.toFixed(2)).toBe('3.33')
    expect(r.valorPagado.add(r.valorDelLote).toFixed(2)).toBe('10.00')
    const mitad = repartirEntrada('100.01', 2, 1)
    expect(mitad.valorPagado.toFixed(2)).toBe('50.01') // 50.005 → mitad hacia arriba
    expect(mitad.valorPagado.add(mitad.valorDelLote).toFixed(2)).toBe('100.01')
  })

  it('Codex r1 #4 (I2): lo que queda en el lote se guarda con 3 decimales; si es 0.000, todo el importe pagó deuda', () => {
    // 1 oz (0.0283495 kg) a $100 con el saldo en −0.028 kg: quedan 0.0003495 kg, que la columna guarda como 0.000.
    const r = repartirEntrada('100.00', '0.0283495', '0.028')
    expect(r.valorPagado.toFixed(2)).toBe('100.00')
    expect(r.valorDelLote.toFixed(2)).toBe('0.00')
    // Lo que se guarda con algo (0.0005 → 0.001) sigue con la proporción de siempre.
    const algo = repartirEntrada('100.00', '0.0285', '0.028')
    expect(algo.valorDelLote.toFixed(2)).toBe('1.75')
    expect(algo.valorPagado.add(algo.valorDelLote).toFixed(2)).toBe('100.00')
  })
})

describe('valorAcumulado · R3 de los traslados', () => {
  it('V(N) = T exacto', () => {
    expect(valorAcumulado('10.00', 3, 3).toFixed(2)).toBe('10.00')
    expect(valorAcumulado('1234.57', '2.5', '2.5').toFixed(2)).toBe('1234.57')
  })

  it('$10.00 despachados de 3 y recibidos de 1 en 1 suman $10.00', () => {
    const tramos = [1, 2, 3].map(c => valorAcumulado('10.00', 3, c).sub(valorAcumulado('10.00', 3, c - 1)))
    expect(tramos.map(t => t.toFixed(2))).toEqual(['3.33', '3.34', '3.33'])
    expect(suma(tramos).toFixed(2)).toBe('10.00')
  })
})

describe('valorDeLaEntrega · R3 de las compras (los casos completos van en T6)', () => {
  it('Δ = 0 no lleva dinero', () => {
    expect(valorDeLaEntrega({ total: '100.00', ordenado: 3 }, 0).toFixed(2)).toBe('0.00')
  })
  it('lo ordenado en 0 no lleva dinero (no divide entre 0)', () => {
    expect(valorDeLaEntrega({ total: '100.00', ordenado: 0 }, 0).toFixed(2)).toBe('0.00')
    expect(valorDeLaEntrega({ total: '100.00', ordenado: 0 }, 1).toFixed(2)).toBe('0.00')
  })
  it('Δ = ordenado vale el total guardado exacto', () => {
    // 1 lb ordenada = 0.454 kg en la unidad del insumo: recibida completa son $100.00, no $100.09
    expect(valorDeLaEntrega({ total: '100.00', ordenado: '0.454' }, '0.454').toFixed(2)).toBe('100.00')
  })
  it('un tercio: centavos(total × Δ ÷ ordenado)', () => {
    expect(valorDeLaEntrega({ total: '100.00', ordenado: 3 }, 1).toFixed(2)).toBe('33.33')
  })
})

describe('importeInicial (la carga del encendido)', () => {
  const lote = { remainingQuantity: 10, costPerUnit: '10.004' }

  it('un lote de compra de 10 kg con entrada de $100.05 y sin salidas vale $100.05, no cantidad × costo', () => {
    expect(importeInicial(lote, [{ quantity: 10, costImpact: '100.05' }]).toFixed(2)).toBe('100.05')
  })
  it('con una salida, cantidad × costo', () => {
    const conSalida = { ...lote, remainingQuantity: 9 }
    const movs = [
      { quantity: 10, costImpact: '100.05' },
      { quantity: -1, costImpact: '-10.004' },
    ]
    expect(importeInicial(conSalida, movs).toFixed(2)).toBe('90.04') // 9 × 10.004 = 90.036
  })
  it('sin cantidad, 0', () => {
    expect(importeInicial({ remainingQuantity: 0, costPerUnit: 5 }, [{ quantity: 2, costImpact: 10 }]).toFixed(2)).toBe('0.00')
  })
  it('una entrada sin costImpact, o cuya cantidad ya no es la del lote, usa cantidad × costo', () => {
    expect(importeInicial(lote, [{ quantity: 10, costImpact: null }]).toFixed(2)).toBe('100.04')
    expect(importeInicial(lote, [{ quantity: 12, costImpact: '120.05' }]).toFixed(2)).toBe('100.04')
    expect(importeInicial(lote, []).toFixed(2)).toBe('100.04')
  })
})

describe('creditoDelRegreso', () => {
  const fondo = { cantidad: 1, valor: '10.00' }
  it('un regreso mayor que el fondo toma todo el fondo: $10 y 1 kg', () => {
    const r = creditoDelRegreso(fondo, 2)
    expect(r.importe.toFixed(2)).toBe('10.00')
    expect(r.cantidad.toFixed()).toBe('1')
  })
  it('un regreso de 0.5 kg toma $5 y 0.5 kg', () => {
    const r = creditoDelRegreso(fondo, '0.5')
    expect(r.importe.toFixed(2)).toBe('5.00')
    expect(r.cantidad.toFixed()).toBe('0.5')
  })
  it('sin cantidad restante, $0 y 0', () => {
    const r = creditoDelRegreso({ cantidad: 0, valor: 0 }, 1)
    expect(r.importe.toFixed(2)).toBe('0.00')
    expect(r.cantidad.toFixed()).toBe('0')
  })
  it('tres regresos de 1/3 suman el fondo', () => {
    let f = { cantidad: d(3), valor: d('10.00') }
    const tomados: Decimal[] = []
    for (let i = 0; i < 3; i++) {
      const r = creditoDelRegreso(f, 1)
      tomados.push(r.importe)
      f = { cantidad: f.cantidad.sub(r.cantidad), valor: f.valor.sub(r.importe) }
    }
    expect(suma(tomados).toFixed(2)).toBe('10.00')
  })
})

describe('conTarifa (la marca del renglón de compra)', () => {
  it('un renglón ya marcado sigue con la tarifa', () => {
    expect(conTarifa({ valuedAtLineRate: true, quantityReceived: 5 }, true)).toBe(true)
  })
  it('un renglón sin marca, sin lotes y sin nada recibido nace con la tarifa', () => {
    expect(conTarifa({ valuedAtLineRate: null, quantityReceived: 0 }, false)).toBe(true)
  })
  it('un renglón sin marca con un lote de antes sigue con la regla de hoy', () => {
    expect(conTarifa({ valuedAtLineRate: null, quantityReceived: 2 }, true)).toBe(false)
  })
  it('un renglón sin marca y sin lotes pero ya recibido (0.001 lb que redondeó a 0.000 kg) sigue con la regla de hoy', () => {
    expect(conTarifa({ valuedAtLineRate: null, quantityReceived: '0.001' }, false)).toBe(false)
  })
})

describe('el interruptor', () => {
  afterEach(() => fijarInterruptorDeLotes(null))

  it('sale apagado', () => {
    expect(interruptorDeLotes()).toEqual({ prendido: false, loadedAt: null })
  })
  it('con loadedAt queda prendido y guarda la fecha; sin ella, apagado', () => {
    const cargado = new Date(Date.now() - 60_000)
    fijarInterruptorDeLotes(cargado)
    expect(interruptorDeLotes()).toEqual({ prendido: true, loadedAt: cargado })
    fijarInterruptorDeLotes(null)
    expect(interruptorDeLotes()).toEqual({ prendido: false, loadedAt: null })
  })
})
