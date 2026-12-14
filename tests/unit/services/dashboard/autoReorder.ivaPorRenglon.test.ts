/**
 * D8 (hz:b269897f:D8): el reorden automático cuenta el IVA de cada renglón con el IVA de compra de SU insumo (antes: 16 % fijo).
 * El tope, el pedido mínimo del proveedor y la orden guardada dan los MISMOS centavos para los mismos renglones.
 */
import { Decimal } from '@prisma/client/runtime/library'
import { calcularTotalesPorRenglon, type IvaCompra } from '@/services/shared/purchaseOrderAmounts'
import {
  proveedoresBajoElMinimo,
  renglonesQueCabenEnElTope,
  renglonesQueSePiden,
  totalConIva,
  totalesDelReorden,
} from '@/services/dashboard/autoReorder.service'

jest.mock('@/utils/prismaClient', () => ({ __esModule: true, default: {} }))

/** Una sugerencia mínima: el insumo con su IVA de compra, a quién se le pide, a qué precio y cuánto. */
function sug(
  id: string,
  ivaCompra: IvaCompra,
  precio: number | string,
  opciones: { proveedor?: string; minimo?: number; cantidad?: number } = {},
) {
  return {
    rawMaterial: { id, unit: 'KILOGRAM' },
    ivaCompra,
    suggestion: {
      urgency: 'CRITICAL',
      suggestedQuantity: opciones.cantidad ?? 1,
      recommendedSupplier: {
        id: opciones.proveedor ?? 'sup_1',
        name: 'Sup',
        effectivePrice: precio,
        unit: 'KILOGRAM',
        minimumOrder: opciones.minimo ?? null,
      },
    },
  } as any
}

const tortilla = (extra = {}) => sug('tortilla', 'IVA_0', 100, extra)
const detergente = (extra = {}) => sug('detergente', 'IVA_16', 100, extra)

describe('D8 · el tope cuenta el IVA de cada renglón', () => {
  it.each([
    ['mismo proveedor', {}, {}],
    ['proveedores distintos', { proveedor: 'a' }, { proveedor: 'b' }],
  ])('tortilla IVA_0 $100 + detergente IVA_16 $100 con tope $216: entran los dos (%s)', (_c, a, b) => {
    const r = renglonesQueCabenEnElTope([tortilla(a), detergente(b)], new Decimal(216), new Decimal(0))
    expect(r).toEqual({ caben: ['tortilla', 'detergente'], fuera: 0 })
  })

  it('con tope $215.99 sólo entra lo que cabe, en el orden de urgencia (regla de D42)', () => {
    expect(renglonesQueCabenEnElTope([tortilla(), detergente()], new Decimal('215.99'), new Decimal(0))).toEqual({
      caben: ['tortilla'],
      fuera: 1,
    })
    expect(renglonesQueCabenEnElTope([detergente(), tortilla()], new Decimal('215.99'), new Decimal(0))).toEqual({
      caben: ['detergente'],
      fuera: 1,
    })
  })

  it('un insumo EXENTO no paga IVA igual que uno IVA_0', () => {
    const exento = sug('pan', 'EXENTO', 100)
    expect(renglonesQueCabenEnElTope([exento, tortilla()], new Decimal(200), new Decimal(0))).toEqual({
      caben: ['pan', 'tortilla'],
      fuera: 0,
    })
  })

  it('🔴 dos renglones de $1.005 IVA_16: el tope y la orden guardada dan $2.34', () => {
    const lineas = [sug('a', 'IVA_16', '1.005'), sug('b', 'IVA_16', '1.005')]
    expect(renglonesQueCabenEnElTope(lineas, new Decimal('2.34'), new Decimal(0))).toEqual({ caben: ['a', 'b'], fuera: 0 })
    expect(renglonesQueCabenEnElTope(lineas, new Decimal('2.33'), new Decimal(0))).toEqual({ caben: ['a'], fuera: 1 })
    const orden = totalesDelReorden(
      lineas.map(s => ({ quantity: 1, pricePerUnit: s.suggestion.recommendedSupplier.effectivePrice, ivaCompra: s.ivaCompra })),
    )
    expect(orden.total.toFixed(2)).toBe('2.34')
  })

  it('lo ya gastado hoy cuenta contra el tope', () => {
    expect(renglonesQueCabenEnElTope([tortilla(), detergente()], new Decimal(216), new Decimal(1))).toEqual({
      caben: ['tortilla'],
      fuera: 1,
    })
  })
})

describe('D8 · el pedido mínimo del proveedor se compara con el total por renglón', () => {
  it('tortilla IVA_0 + detergente IVA_16 suman $216: con mínimo $216 alcanza, con $216.01 falta un centavo', () => {
    expect(proveedoresBajoElMinimo([tortilla({ minimo: 216 }), detergente({ minimo: 216 })]).size).toBe(0)
    const cortos = proveedoresBajoElMinimo([tortilla({ minimo: 216.01 }), detergente({ minimo: 216.01 })])
    expect(cortos.get('sup_1')).toMatchObject({ orderTotal: 216, missing: 0.01 })
  })
})

describe('D8 · la corrida pide lo que caben tope y mínimo juntos, con el IVA de cada renglón', () => {
  it('proveedor con mínimo $216 y tope $216: se pide su pedido completo; con tope $215.99 no entra', () => {
    const pedido = () => [tortilla({ minimo: 216 }), detergente({ minimo: 216 })]
    expect(renglonesQueSePiden(pedido(), new Decimal(216), new Decimal(0))).toEqual({
      caben: ['tortilla', 'detergente'],
      fuera: 0,
      bajoElMinimo: 0,
    })
    expect(renglonesQueSePiden(pedido(), new Decimal('215.99'), new Decimal(0))).toEqual({ caben: [], fuera: 2, bajoElMinimo: 0 })
  })

  it('sin mínimo, con tope $215.99 entra renglón por renglón lo que cabe', () => {
    expect(renglonesQueSePiden([tortilla(), detergente()], new Decimal('215.99'), new Decimal(0))).toEqual({
      caben: ['tortilla'],
      fuera: 1,
      bajoElMinimo: 0,
    })
  })
})

describe('D8 · la orden guardada', () => {
  it('mezcla tortilla IVA_0 + detergente IVA_16: $200 + $16 = $216 y la tasa de cabecera es la efectiva (0.0800)', () => {
    const { subtotal, taxRate, taxAmount, total } = totalesDelReorden([
      { quantity: 1, pricePerUnit: 100, ivaCompra: 'IVA_0' },
      { quantity: 1, pricePerUnit: 100, ivaCompra: 'IVA_16' },
    ])
    expect([subtotal, taxAmount, total].map(v => v.toFixed(2))).toEqual(['200.00', '16.00', '216.00'])
    expect(taxRate.toString()).toBe('0.08')
  })
})

describe('D8 · la cuenta O(1) del tope y del mínimo es la misma aritmética que la de la orden', () => {
  // Renglones con tasas mezcladas y medios centavos: el redondeo por tasa decide el centavo.
  const lineas = [
    sug('a', 'IVA_16', '1.005'),
    sug('b', 'IVA_0', '2.345', { cantidad: 3 }),
    sug('c', 'IVA_16', '10.013'),
    sug('d', 'EXENTO', '0.125', { cantidad: 4 }),
    sug('e', 'IVA_16', '0.03125'),
    sug('f', 'IVA_16', '33.335', { cantidad: 7 }),
    sug('g', 'IVA_0', '0.005', { cantidad: 1 }),
    sug('h', 'IVA_16', '101.01', { cantidad: 2 }),
  ]
  const reales = (s: any[]) =>
    s.map(x => ({
      unitPrice: x.suggestion.recommendedSupplier.effectivePrice,
      quantityOrdered: x.suggestion.suggestedQuantity,
      ivaCompra: x.ivaCompra,
    }))

  it.each(lineas.map((_l, i) => i + 1))('con los primeros %i renglones: mínimo, tope y orden dan los mismos centavos', n => {
    const prefijo = lineas.slice(0, n)
    const esperado = calcularTotalesPorRenglon(reales(prefijo), 0).totalAmount
    // El mínimo: un pedido mínimo imposible devuelve el total que calculó.
    const cortos = proveedoresBajoElMinimo(
      prefijo.map(s => ({
        ...s,
        suggestion: { ...s.suggestion, recommendedSupplier: { ...s.suggestion.recommendedSupplier, minimumOrder: 1e9 } },
      })),
    )
    expect(new Decimal(cortos.get('sup_1')!.orderTotal).toFixed(2)).toBe(esperado.toFixed(2))
    // El tope: justo el total cabe; un centavo menos deja fuera el último renglón.
    expect(renglonesQueCabenEnElTope(prefijo, esperado, new Decimal(0)).fuera).toBe(0)
    expect(renglonesQueCabenEnElTope(prefijo, esperado.sub('0.01'), new Decimal(0)).fuera).toBeGreaterThan(0)
    // La orden guardada.
    expect(
      totalesDelReorden(
        reales(prefijo).map(r => ({ quantity: r.quantityOrdered, pricePerUnit: r.unitPrice, ivaCompra: r.ivaCompra })),
      ).total.toFixed(2),
    ).toBe(esperado.toFixed(2))
    // La función suelta.
    expect(totalConIva(reales(prefijo)).toFixed(2)).toBe(esperado.toFixed(2))
  })
})
