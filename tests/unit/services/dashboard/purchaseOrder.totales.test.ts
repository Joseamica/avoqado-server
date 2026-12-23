/**
 * Los totales de una orden de compra.
 *
 * La fórmula vivía por TRIPLICADO —al crear, al editar renglones y al cambiar
 * impuestos— y los tres divergieron: el de editar se saltaba la comisión. Editar los
 * renglones de una orden con comisión le BORRABA ese dinero del total, en silencio: el
 * documento dejaba de cuadrar consigo mismo y el proveedor veía un total menor al
 * pactado.
 *
 * Ahora es una sola función. Estas pruebas fijan la fórmula y —lo más importante— que
 * la comisión no se puede volver a caer.
 */

import { Decimal } from '@prisma/client/runtime/library'
import { calcularTotalesDeOrden, importeDelRenglon } from '@/services/dashboard/purchaseOrder.service'
import { subtotalDeRenglones } from '@/services/shared/purchaseOrderAmounts'

describe('calcularTotalesDeOrden', () => {
  it('🔴 REGRESIÓN: la comisión SÍ entra en el total', () => {
    // 1,000 de mercancía + 16% de IVA + 5% de comisión = 1,210
    const { totalAmount } = calcularTotalesDeOrden(new Decimal(1000), 0.16, 0.05)
    expect(totalAmount.toString()).toBe('1210')
  })

  it('el documento cuadra consigo mismo: subtotal + impuesto + comisión = total', () => {
    // Es la invariante que un proveedor verifica leyendo el PDF.
    const subtotal = new Decimal(4321.5)
    const { taxAmount, commission, totalAmount } = calcularTotalesDeOrden(subtotal, 0.16, 0.03)
    expect(subtotal.add(taxAmount).add(commission).toString()).toBe(totalAmount.toString())
  })

  it('sin comisión configurada el total es subtotal + impuesto, como siempre', () => {
    const { commission, totalAmount } = calcularTotalesDeOrden(new Decimal(1000), 0.16, 0)
    expect(commission.toString()).toBe('0')
    expect(totalAmount.toString()).toBe('1160')
  })

  it('trata null y undefined como cero, no como NaN', () => {
    // El campo es opcional en la base; un NaN aquí se escribiría como total.
    for (const sinComision of [null, undefined]) {
      const { totalAmount } = calcularTotalesDeOrden(new Decimal(1000), 0.16, sinComision)
      expect(totalAmount.toString()).toBe('1160')
    }
  })

  it('acepta Decimal además de number, que es como llegan de la base', () => {
    const { totalAmount } = calcularTotalesDeOrden(new Decimal(1000), new Decimal('0.16'), new Decimal('0.05'))
    expect(totalAmount.toString()).toBe('1210')
  })

  it('calcula en Decimal y no en float', () => {
    // 0.1 + 0.2 en float da 0.30000000000000004. En dinero eso es un centavo que
    // aparece de la nada y descuadra la conciliación con el proveedor.
    const { totalAmount } = calcularTotalesDeOrden(new Decimal('0.1'), 2, 0)
    expect(totalAmount.toString()).toBe('0.3')
  })

  it('🔴 calcula con la tasa como la guarda su columna (4 decimales): 0.160049 sobre $10,000 da $11,600, no $11,600.49 (D51, Codex r2 #4)', () => {
    const { taxAmount, commission, totalAmount } = calcularTotalesDeOrden(new Decimal(10000), 0.160049, 0.050049)
    expect(taxAmount.toString()).toBe('1600')
    expect(commission.toString()).toBe('500')
    expect(totalAmount.toString()).toBe('12100')
  })

  it('🔴 cada parte va al centavo y el total es su suma, como el CFDI: $10.013 al 16 % + 3 % = $10.01 + $1.60 + $0.30 = $11.91 (D51 r3)', () => {
    const { subtotal, taxAmount, commission, totalAmount } = calcularTotalesDeOrden(new Decimal('10.013'), 0.16, 0.03)
    expect([subtotal, taxAmount, commission, totalAmount].map(v => v.toFixed(2))).toEqual(['10.01', '1.60', '0.30', '11.91'])
    expect(subtotal.add(taxAmount).add(commission).equals(totalAmount)).toBe(true)
  })

  it('un subtotal en cero no inventa impuesto ni comisión', () => {
    const { taxAmount, commission, totalAmount } = calcularTotalesDeOrden(new Decimal(0), 0.16, 0.05)
    expect(taxAmount.toString()).toBe('0')
    expect(commission.toString()).toBe('0')
    expect(totalAmount.toString()).toBe('0')
  })

  it('r14-1: conserva los 88 totales del panel con tasas de cuatro decimales dentro del rango de la base', () => {
    let casos = 0
    for (const base of [1000, 1001, 9999999, 99999999999]) {
      for (const tasa of [1, 125, 1600, 1587, 2000, 5000, 10000]) {
        for (const tasaComision of [0, 125, 2000, 10000]) {
          const impuesto = Math.floor((base * tasa + 5000) / 10000)
          const comision = Math.floor((base * tasaComision + 5000) / 10000)
          if (impuesto >= 10_000_000_000 || comision >= 10_000_000_000) continue
          const { subtotal, taxAmount, commission, totalAmount } = calcularTotalesDeOrden(
            new Decimal(base).div(100),
            tasa / 10000,
            tasaComision / 10000,
          )
          expect([subtotal, taxAmount, commission, totalAmount].map(importe => importe.mul(100).toNumber())).toEqual([
            base,
            impuesto,
            comision,
            base + impuesto + comision,
          ])
          casos++
        }
      }
    }
    expect(casos).toBe(88)
  })
})

describe('importeDelRenglon', () => {
  it('r5-3: conserva el producto exacto justo debajo de medio centavo', () => {
    expect(importeDelRenglon({ unitPrice: '514.99999999', quantityOrdered: '2000000.001' }).toFixed(2)).toBe('1030000000.49')
  })

  it('🔴 cada renglón va al centavo, como el importe de un concepto del CFDI: 0.5 kg × $2.01 = $1.01 (D51 r4 #4)', () => {
    expect(importeDelRenglon({ unitPrice: 2.01, quantityOrdered: 0.5 }).toFixed()).toBe('1.01')
  })

  it('dos renglones de $1.005 dan $2.02 + $0.32 de impuesto + $0.08 de comisión (r14-1)', () => {
    const renglon = { unitPrice: 2.01, quantityOrdered: 0.5 }
    const { subtotal, taxAmount, commission, totalAmount } = calcularTotalesDeOrden(subtotalDeRenglones([renglon, renglon]), 0.16, 0.04)
    expect([subtotal, taxAmount, commission, totalAmount].map(importe => importe.toFixed(2))).toEqual(['2.02', '0.32', '0.08', '2.42'])
  })

  it('medio centavo exacto sube: 1.001 kg × $5 = $5.01, sin errores de flotante (D51 r4 #3)', () => {
    expect(importeDelRenglon({ unitPrice: 5, quantityOrdered: 1.001 }).toFixed()).toBe('5.01')
  })
})
