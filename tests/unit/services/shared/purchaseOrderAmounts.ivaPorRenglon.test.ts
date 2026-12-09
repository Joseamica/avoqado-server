/**
 * D8 · la cuenta del IVA de compra POR RENGLÓN (hz:b269897f:D8, spec §5.1 y §5.2).
 *
 * El IVA de la orden es Σ por tasa distinta de round2(Σ importes de esa tasa × tasa). Con UNA sola tasa tiene que dar
 * EXACTAMENTE lo que ya guarda D51 (`calcularTotalesDeOrden`): la paridad es el corazón de estas pruebas.
 */

import { Decimal } from '@prisma/client/runtime/library'
import {
  IVAS_DE_COMPRA,
  calcularTotalesDeOrden,
  calcularTotalesPorRenglon,
  desgloseDeLaOrden,
  ordenPorRenglon,
  subtotalDeRenglones,
  tasaDeCompra,
  type IvaCompra,
} from '@/services/shared/purchaseOrderAmounts'

const dos = (v: Decimal) => v.toFixed(2)

/** Generador determinista (LCG): las 1,000 pruebas al azar se repiten igual en cada corrida y en el CI. */
function azar(semilla: number) {
  let s = semilla
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296
    return s / 4294967296
  }
}

describe('tasaDeCompra / IVAS_DE_COMPRA', () => {
  it('sólo existen tres tratamientos en compras y exento vale 0', () => {
    expect([...IVAS_DE_COMPRA]).toEqual(['IVA_16', 'IVA_0', 'EXENTO'])
    expect(tasaDeCompra('IVA_16').toString()).toBe('0.16')
    expect(tasaDeCompra('IVA_0').toString()).toBe('0')
    expect(tasaDeCompra('EXENTO').toString()).toBe('0')
  })
})

describe('calcularTotalesPorRenglon', () => {
  it('mixta: tortilla $100 IVA_0 + detergente $100 IVA_16 = $200 + $16 = $216, tasa efectiva 0.0800 y dos filas por tasa', () => {
    const r = calcularTotalesPorRenglon(
      [
        { unitPrice: 100, quantityOrdered: 1, ivaCompra: 'IVA_0' },
        { unitPrice: 100, quantityOrdered: 1, ivaCompra: 'IVA_16' },
      ],
      0,
    )
    expect([r.subtotal, r.taxAmount, r.commission, r.totalAmount].map(dos)).toEqual(['200.00', '16.00', '0.00', '216.00'])
    expect(r.taxRate.toFixed(4)).toBe('0.0800')
    // la de 16 % primero: orden estable para el detalle y el PDF
    expect(r.porTasa.map(f => [f.tasa.toFixed(4), dos(f.base), dos(f.importe)])).toEqual([
      ['0.1600', '100.00', '16.00'],
      ['0.0000', '100.00', '0.00'],
    ])
  })

  it('mixta no exacta: $100 al 16 % + $200 exento dan $16.00 de IVA y tasa efectiva 0.0533 (16/300 = 0.05333, a 4 decimales)', () => {
    const r = calcularTotalesPorRenglon(
      [
        { unitPrice: 100, quantityOrdered: 1, ivaCompra: 'IVA_16' },
        { unitPrice: 200, quantityOrdered: 1, ivaCompra: 'IVA_0' },
      ],
      0,
    )
    expect([r.subtotal, r.taxAmount, r.totalAmount].map(dos)).toEqual(['300.00', '16.00', '316.00'])
    expect(r.taxRate.toFixed(4)).toBe('0.0533')
  })

  it('IVA_0 y EXENTO valen lo mismo: comparten fila y un solo redondeo', () => {
    const r = calcularTotalesPorRenglon(
      [
        { unitPrice: 10, quantityOrdered: 1, ivaCompra: 'IVA_0' },
        { unitPrice: 5, quantityOrdered: 2, ivaCompra: 'EXENTO' },
      ],
      0,
    )
    expect(r.porTasa).toHaveLength(1)
    expect(dos(r.porTasa[0].base)).toBe('20.00')
    expect(r.taxRate.toFixed(4)).toBe('0.0000')
  })

  it('agrupa ANTES de redondear: 3 renglones de $0.05 al 16 % dan $0.02 (renglón por renglón serían $0.03)', () => {
    const r = calcularTotalesPorRenglon(
      [1, 2, 3].map(() => ({ unitPrice: '0.05', quantityOrdered: 1, ivaCompra: 'IVA_16' as IvaCompra })),
      0,
    )
    expect(dos(r.subtotal)).toBe('0.15')
    expect(dos(r.taxAmount)).toBe('0.02')
  })

  it('dos renglones de $1.005 al 16 %: subtotal $2.02 y total $2.34', () => {
    const r = calcularTotalesPorRenglon(
      [1, 2].map(() => ({ unitPrice: '1.005', quantityOrdered: 1, ivaCompra: 'IVA_16' as IvaCompra })),
      0,
    )
    expect(dos(r.subtotal)).toBe('2.02')
    expect(dos(r.totalAmount)).toBe('2.34')
  })

  it('subtotal cero con IVA_0 e IVA_16: sin impuesto y la tasa es la mayor presente (0.1600)', () => {
    const r = calcularTotalesPorRenglon(
      [
        { unitPrice: 0, quantityOrdered: 1, ivaCompra: 'IVA_0' },
        { unitPrice: 0, quantityOrdered: 1, ivaCompra: 'IVA_16' },
      ],
      0.05,
    )
    expect(dos(r.taxAmount)).toBe('0.00')
    expect(dos(r.commission)).toBe('0.00')
    expect(r.taxRate.toFixed(4)).toBe('0.1600')
  })

  it('la comisión va sobre el subtotal, como D51', () => {
    const r = calcularTotalesPorRenglon(
      [
        { unitPrice: 100, quantityOrdered: 1, ivaCompra: 'IVA_0' },
        { unitPrice: 100, quantityOrdered: 1, ivaCompra: 'IVA_16' },
      ],
      0.05,
    )
    expect(dos(r.commission)).toBe('10.00')
    expect(dos(r.totalAmount)).toBe('226.00')
  })

  it('paridad con D51 en las bases y comisiones de la prueba r14-1, para cada tasa de compra', () => {
    let casos = 0
    for (const base of [1000, 1001, 9999999, 99999999999]) {
      for (const comision of [0, 125, 2000, 10000]) {
        for (const iva of IVAS_DE_COMPRA) {
          const items = [{ unitPrice: new Decimal(base).div(100), quantityOrdered: 1, ivaCompra: iva }]
          const nuevo = calcularTotalesPorRenglon(items, comision / 10000)
          const d51 = calcularTotalesDeOrden(subtotalDeRenglones(items), tasaDeCompra(iva), comision / 10000)
          for (const campo of ['subtotal', 'taxAmount', 'commission', 'totalAmount'] as const) {
            expect(nuevo[campo].equals(d51[campo])).toBe(true)
          }
          casos++
        }
      }
    }
    expect(casos).toBe(48)
  })

  it('paridad con D51 en 1,000 juegos al azar de una sola tasa (todos IVA_16 o todos IVA_0), campo por campo', () => {
    const rnd = azar(20261208)
    for (let i = 0; i < 1000; i++) {
      const iva: IvaCompra = rnd() < 0.5 ? 'IVA_16' : 'IVA_0'
      const n = 1 + Math.floor(rnd() * 6)
      const items = Array.from({ length: n }, () => ({
        unitPrice: (rnd() * 999).toFixed(4),
        quantityOrdered: (rnd() * 20).toFixed(3),
        ivaCompra: iva,
      }))
      const comision = Math.floor(rnd() * 1200) / 10000
      const nuevo = calcularTotalesPorRenglon(items, comision)
      const d51 = calcularTotalesDeOrden(subtotalDeRenglones(items), tasaDeCompra(iva), comision)
      for (const campo of ['subtotal', 'taxAmount', 'commission', 'totalAmount'] as const) {
        expect([i, nuevo[campo].toFixed(2)]).toEqual([i, d51[campo].toFixed(2)])
      }
      expect(nuevo.taxRate.equals(tasaDeCompra(iva))).toBe(true)
    }
  })
})

describe('ordenPorRenglon / desgloseDeLaOrden', () => {
  const items = [
    { unitPrice: 100, quantityOrdered: 1, ivaCompra: 'IVA_0' },
    { unitPrice: 100, quantityOrdered: 1, ivaCompra: 'IVA_16' },
  ]
  // Una orden como la guardaría el SERVIDOR, leída de la base (Decimal y texto).
  const guardada = {
    subtotal: new Decimal('200'),
    taxAmount: new Decimal('16'),
    taxRate: new Decimal('0.0800'),
    commissionRate: new Decimal('0'),
    items,
  }

  it('verdadero para una orden guardada con esta cuenta (también con números y texto)', () => {
    expect(ordenPorRenglon(guardada)).toBe(true)
    expect(
      ordenPorRenglon({ ...guardada, taxAmount: '16.00', taxRate: '0.08', items: [{ ...items[0], unitPrice: '100.00000000' }, items[1]] }),
    ).toBe(true)
    expect(ordenPorRenglon({ ...guardada, taxAmount: 16, taxRate: 0.08 })).toBe(true)
  })

  it('verdadero con una sola tasa común (la tasa de la orden es la de los renglones)', () => {
    const una = [{ unitPrice: 10, quantityOrdered: 1, ivaCompra: 'IVA_16' }]
    expect(ordenPorRenglon({ taxAmount: 1.6, taxRate: 0.16, commissionRate: 0, items: una })).toBe(true)
    // otra tasa con el mismo IVA no cuadra: la delata la tasa (vuelta atrás a D51)
    expect(ordenPorRenglon({ taxAmount: 1.6, taxRate: 0.15, commissionRate: 0, items: una })).toBe(false)
  })

  it('falso si un renglón trae null, un tratamiento fuera de compras o no hay renglones', () => {
    expect(ordenPorRenglon({ ...guardada, items: [items[0], { ...items[1], ivaCompra: null }] })).toBe(false)
    expect(ordenPorRenglon({ ...guardada, items: [items[0], { ...items[1], ivaCompra: 'IVA_8' }] })).toBe(false)
    expect(ordenPorRenglon({ ...guardada, items: [] })).toBe(false)
  })

  it('falso si el taxAmount guardado difiere un centavo', () => {
    expect(ordenPorRenglon({ ...guardada, taxAmount: new Decimal('16.01') })).toBe(false)
    expect(ordenPorRenglon({ ...guardada, taxAmount: new Decimal('15.99') })).toBe(false)
  })

  it('falso si el taxRate guardado difiere (0.0801 contra 0.0800), aunque el IVA coincida', () => {
    expect(ordenPorRenglon({ ...guardada, taxRate: new Decimal('0.0801') })).toBe(false)
  })

  it('con tasa efectiva no exacta (0.0533) acepta la guardada a 4 decimales y rechaza 0.0534', () => {
    const mixta = {
      subtotal: '300',
      taxAmount: '16.00',
      commissionRate: 0,
      items: [
        { unitPrice: 100, quantityOrdered: 1, ivaCompra: 'IVA_16' },
        { unitPrice: 200, quantityOrdered: 1, ivaCompra: 'IVA_0' },
      ],
    }
    expect(ordenPorRenglon({ ...mixta, taxRate: '0.0533' })).toBe(true)
    expect(ordenPorRenglon({ ...mixta, taxRate: '0.0534' })).toBe(false)
  })

  it('en cabecera, el desglose es UNA fila con lo guardado', () => {
    const enCabecera = {
      ...guardada,
      items: [items[0], { ...items[1], ivaCompra: null }],
      taxRate: new Decimal('0.16'),
      taxAmount: new Decimal('32'),
    }
    expect(desgloseDeLaOrden(enCabecera).map(f => [f.tasa.toFixed(4), dos(f.base), dos(f.importe)])).toEqual([
      ['0.1600', '200.00', '32.00'],
    ])
  })

  it('por renglón, el desglose es el de la cuenta por tasa', () => {
    expect(desgloseDeLaOrden(guardada).map(f => [f.tasa.toFixed(4), dos(f.base), dos(f.importe)])).toEqual([
      ['0.1600', '100.00', '16.00'],
      ['0.0000', '100.00', '0.00'],
    ])
  })
})
