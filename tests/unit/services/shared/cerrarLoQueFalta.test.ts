/**
 * «Cerrar lo que falta» (hz:5e629f81:D1): la cuenta que usan la vista previa y el cierre.
 * Lo pedido de cada renglón que se cierra baja a lo recibido, el importe y la cabecera se recalculan con la misma cuenta que crear y
 * editar, y lo pedido al principio se guarda aparte. Los casos de Codex r1 (#5, #6, #7) y los de la promesa.
 */
import { PurchaseOrderItemStatus, PurchaseOrderStatus } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'

import { calcularCierre, pendientesDe, type OrdenParaCerrar, type RenglonParaCerrar } from '@/services/shared/cerrarLoQueFalta'
import { importeDelRenglon, ordenPorRenglon, desgloseDeLaOrden } from '@/services/shared/purchaseOrderAmounts'

const d = (n: number | string) => new Decimal(n)

function renglon(
  over: Partial<RenglonParaCerrar> & { id: string; pedido: number; recibido: number; precio: number | string },
): RenglonParaCerrar {
  const { pedido, recibido, precio, ...rest } = over
  return {
    nombre: rest.id,
    unidad: 'kg',
    quantityOrdered: d(pedido),
    quantityReceived: d(recibido),
    quantityOrderedOriginal: null,
    unitPrice: d(precio),
    total: importeDelRenglon({ unitPrice: precio, quantityOrdered: pedido }),
    ivaCompra: null,
    receiveStatus: recibido > 0 ? PurchaseOrderItemStatus.RECEIVED : PurchaseOrderItemStatus.PENDING,
    ...rest,
  }
}

function cabecera(items: RenglonParaCerrar[], taxRate: number, extra: Partial<OrdenParaCerrar> = {}): OrdenParaCerrar {
  const subtotal = items.reduce((s, i) => s.add(i.total), d(0))
  const taxAmount = subtotal.mul(taxRate).toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
  return {
    status: PurchaseOrderStatus.PARTIAL,
    subtotal,
    taxAmount,
    taxRate: d(taxRate),
    commission: d(0),
    commissionRate: d(0),
    total: subtotal.add(taxAmount),
    items,
    ...extra,
  }
}

const harinaYAzucar = () =>
  cabecera(
    [renglon({ id: 'harina', pedido: 10, recibido: 9, precio: 34 }), renglon({ id: 'azucar', pedido: 5, recibido: 0, precio: 20 })],
    0.16,
  )

describe('calcularCierre (hz:5e629f81:D1)', () => {
  it('cierra harina 9 de 10 y azúcar 0 de 5: $510.40 → $354.96', () => {
    const orden = harinaYAzucar()
    expect(orden.total.toFixed(2)).toBe('510.40')

    const cierre = calcularCierre(orden, ['harina', 'azucar'])

    const harina = cierre.renglones.find(r => r.id === 'harina')!
    const azucar = cierre.renglones.find(r => r.id === 'azucar')!
    expect(harina.pedidoAntes.toFixed(3)).toBe('10.000')
    expect(harina.recibido.toFixed(3)).toBe('9.000')
    expect(harina.cerrado.toFixed(3)).toBe('1.000')
    expect(harina.original.toFixed(3)).toBe('10.000')
    expect(harina.importeDespues.toFixed(2)).toBe('306.00')
    expect(harina.receiveStatusNuevo).toBe(PurchaseOrderItemStatus.RECEIVED)
    expect(azucar.importeDespues.toFixed(2)).toBe('0.00')
    expect(azucar.receiveStatusNuevo).toBe(PurchaseOrderItemStatus.NOT_PROCESSED)
    expect(azucar.tipo).toBe('pendiente')
    expect(cierre.cabeceraAntes.total.toFixed(2)).toBe('510.40')
    expect(cierre.cabeceraDespues.subtotal.toFixed(2)).toBe('306.00')
    expect(cierre.cabeceraDespues.taxAmount.toFixed(2)).toBe('48.96')
    expect(cierre.cabeceraDespues.total.toFixed(2)).toBe('354.96')
  })

  it('cerrar sólo la harina deja el azúcar fuera: $470.96', () => {
    const cierre = calcularCierre(harinaYAzucar(), ['harina'])
    expect(cierre.renglones.map(r => r.id)).toEqual(['harina'])
    expect(cierre.cabeceraDespues.subtotal.toFixed(2)).toBe('406.00')
    expect(cierre.cabeceraDespues.taxAmount.toFixed(2)).toBe('64.96')
    expect(cierre.cabeceraDespues.total.toFixed(2)).toBe('470.96')
  })

  it('por renglón (D8): 1 de 2 kg a $34.015 queda $34.02 + $5.44 y la orden sigue siendo por renglón', () => {
    const items = [renglon({ id: 'h', pedido: 2, recibido: 1, precio: '34.015', ivaCompra: 'IVA_16' })]
    const orden = cabecera(items, 0.16)
    expect(ordenPorRenglon({ ...orden, items })).toBe(true)

    const cierre = calcularCierre(orden, ['h'])

    expect(cierre.renglones[0].importeDespues.toFixed(2)).toBe('34.02')
    expect(cierre.cabeceraDespues.taxAmount.toFixed(2)).toBe('5.44')
    const nuevos = items.map(i => ({ ...i, quantityOrdered: d(1) }))
    expect(ordenPorRenglon({ taxAmount: cierre.cabeceraDespues.taxAmount, taxRate: cierre.cabeceraDespues.taxRate, items: nuevos })).toBe(
      true,
    )
  })

  it('por renglón con dos tasas: la tasa derivada y el desglose suman el subtotal', () => {
    const items = [
      renglon({ id: 'g', pedido: 4, recibido: 1, precio: 50, ivaCompra: 'IVA_16' }),
      renglon({ id: 'e', pedido: 2, recibido: 2, precio: 30, ivaCompra: 'EXENTO' }),
    ]
    const base = cabecera(items, 0)
    // La cabecera que guarda una orden por renglón: IVA por tasa y la tasa derivada.
    const orden = { ...base, taxAmount: d('32.00'), taxRate: d('0.1231'), total: base.subtotal.add(32) }
    expect(ordenPorRenglon(orden)).toBe(true)

    const cierre = calcularCierre(orden, ['g'])

    const nuevos = [{ ...items[0], quantityOrdered: d(1) }, { ...items[1] }]
    const despues = { ...cierre.cabeceraDespues, items: nuevos }
    expect(ordenPorRenglon(despues)).toBe(true)
    const filas = desgloseDeLaOrden(despues)
    expect(filas.reduce((s, f) => s.add(f.base), d(0)).toFixed(2)).toBe(cierre.cabeceraDespues.subtotal.toFixed(2))
    expect(cierre.cabeceraDespues.subtotal.toFixed(2)).toBe('110.00')
    expect(cierre.cabeceraDespues.taxAmount.toFixed(2)).toBe('8.00')
  })

  it('lo ya «Dañado», si se elige, deja de contar: queda $116, lo mismo que ya enseñaba la ficha (Codex r1 #5)', () => {
    const items = [
      renglon({ id: 'a', pedido: 2, recibido: 1, precio: 100, ivaCompra: 'IVA_16' }),
      renglon({ id: 'b', pedido: 1, recibido: 0, precio: 100, ivaCompra: 'EXENTO', receiveStatus: PurchaseOrderItemStatus.DAMAGED }),
    ]
    const base = cabecera(items, 0)
    const orden = { ...base, taxAmount: d('32.00'), taxRate: d('0.1067'), total: base.subtotal.add(32) }
    expect(ordenPorRenglon(orden)).toBe(true)

    // Sin elegirlo no se toca: quien piensa corregir el «Dañado» lo deja fuera (Codex r2 #3).
    expect(calcularCierre(orden, ['a']).renglones.map(r => r.id)).toEqual(['a'])

    const cierre = calcularCierre(orden, ['a', 'b'])

    const b = cierre.renglones.find(r => r.id === 'b')!
    expect(b.tipo).toBe('descartado')
    expect(b.receiveStatusNuevo).toBe(PurchaseOrderItemStatus.DAMAGED)
    expect(b.importeDespues.toFixed(2)).toBe('0.00')
    expect(b.original.toFixed(3)).toBe('1.000')
    expect(cierre.cabeceraDespues.total.toFixed(2)).toBe('116.00')
  })

  it('una orden vieja con otro redondeo nunca queda en negativo (Codex r1 #6)', () => {
    const items = ['r1', 'r2', 'r3', 'r4'].map((id, i) => renglon({ id, pedido: 0.5, recibido: i === 0 ? 0.5 : 0, precio: '0.01' }))
    expect(items[0].total.toFixed(2)).toBe('0.01')
    const orden = cabecera(items, 0, { subtotal: d('0.02'), total: d('0.02') })

    const cierre = calcularCierre(orden, ['r2', 'r3', 'r4'])

    expect(cierre.cabeceraDespues.subtotal.toFixed(2)).toBe('0.01')
    expect(cierre.cabeceraDespues.total.toFixed(2)).toBe('0.01')
  })

  it('una orden armada desde el CFDI (tasa 0 con IVA) se niega en llano (Codex r1 #7)', () => {
    const items = [renglon({ id: 'x', pedido: 10, recibido: 4, precio: 100 })]
    const orden = cabecera(items, 0, { taxAmount: d(160), total: d(1160) })
    expect(() => calcularCierre(orden, ['x'])).toThrow('No se puede cerrar lo que falta de esta orden: su impuesto no sale de su tasa')
  })

  it('un centavo de IVA del XML no pasa como «sale de su tasa» (Codex r2 #5)', () => {
    const items = [renglon({ id: 'g', pedido: 1, recibido: 1, precio: '0.06' }), renglon({ id: 'e', pedido: 1, recibido: 0, precio: 1 })]
    const orden = cabecera(items, 0, { taxAmount: d('0.01'), total: d('1.07') })
    expect(() => calcularCierre(orden, ['e'])).toThrow('su impuesto no sale de su tasa')
  })

  it('un segundo cierre no pisa lo pedido al principio', () => {
    const items = [renglon({ id: 'h', pedido: 9, recibido: 8, precio: 34, quantityOrderedOriginal: d(10) })]
    const cierre = calcularCierre(cabecera(items, 0.16), ['h'])
    expect(cierre.renglones[0].original.toFixed(3)).toBe('10.000')
    expect(cierre.renglones[0].recibido.toFixed(3)).toBe('8.000')
  })

  it('un renglón que ya está completo no se puede cerrar', () => {
    const items = [renglon({ id: 'lleno', pedido: 10, recibido: 10, precio: 34 }), renglon({ id: 'h', pedido: 5, recibido: 1, precio: 34 })]
    expect(() => calcularCierre(cabecera(items, 0.16), ['lleno'])).toThrow('Ese renglón ya no está pendiente.')
  })

  it('pendientesDe trae lo que espera mercancía y lo ya descartado, nunca lo completo', () => {
    const items = [
      renglon({ id: 'lleno', pedido: 10, recibido: 10, precio: 1 }),
      renglon({ id: 'medio', pedido: 10, recibido: 4, precio: 1 }),
      renglon({ id: 'nada', pedido: 10, recibido: 0, precio: 1 }),
      renglon({ id: 'roto', pedido: 10, recibido: 0, precio: 1, receiveStatus: PurchaseOrderItemStatus.DAMAGED }),
    ]
    expect(pendientesDe(cabecera(items, 0)).map(i => i.id)).toEqual(['medio', 'nada', 'roto'])
  })
})
