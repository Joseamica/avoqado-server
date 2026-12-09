/**
 * D46 (hz:77bc0e80:D46): el reorden automático no prepara la orden de un proveedor cuyo pedido queda bajo su «pedido mínimo», y lo
 * que el mínimo deja fuera no ocupa el tope del día. La cuenta es la de la compra manual: total con IVA contra el mínimo.
 */
jest.mock('../../../../src/utils/prismaClient', () => ({ __esModule: true, default: {} }))

import { Decimal } from '@prisma/client/runtime/library'
import { proveedoresBajoElMinimo, renglonesQueSePiden, vistaPreviaDelPedido } from '../../../../src/services/dashboard/autoReorder.service'

type Renglon = Parameters<typeof proveedoresBajoElMinimo>[0][number]

/** Un renglón sugerido: `cantidad` × `precio` sin IVA, al proveedor `proveedor`, que pide `minimo` (null = no pide). */
const renglon = (id: string, proveedor: string, cantidad: number, precio: number, minimo: number | null = null) =>
  ({
    rawMaterial: { id, unit: 'KILOGRAM' },
    suggestion: {
      urgency: 'HIGH',
      suggestedQuantity: cantidad,
      estimatedCost: cantidad * precio,
      recommendedSupplier: {
        id: proveedor,
        name: `Proveedor ${proveedor}`,
        effectivePrice: precio,
        unit: 'KILOGRAM',
        minimumOrder: minimo,
      },
    },
  }) as unknown as Renglon

describe('proveedoresBajoElMinimo', () => {
  it('🔴 un pedido de $116 con IVA a un proveedor que pide $500 queda corto, y dice cuánto falta', () => {
    const cortos = proveedoresBajoElMinimo([renglon('a', 'X', 10, 10, 500)])
    expect([...cortos.keys()]).toEqual(['X'])
    expect(cortos.get('X')).toEqual({ supplier: 'Proveedor X', minimumOrder: 500, orderTotal: 116, missing: 384 })
  })

  it('el mínimo se mide sobre el pedido COMPLETO del proveedor: dos insumos de $290 con IVA sí juntan $500', () => {
    expect(proveedoresBajoElMinimo([renglon('a', 'X', 25, 10, 500), renglon('b', 'X', 25, 10, 500)]).size).toBe(0)
  })

  it('cuenta con IVA, como la compra manual: $431.04 + IVA = $500.01 alcanza; $431.03 + IVA = $499.99 no', () => {
    expect(proveedoresBajoElMinimo([renglon('a', 'X', 1, 431.04, 500)]).size).toBe(0)
    expect(proveedoresBajoElMinimo([renglon('a', 'X', 1, 431.03, 500)]).get('X')?.missing).toBe(0.01)
  })

  it('justo en el mínimo alcanza, y un proveedor sin mínimo (null o 0) nunca queda corto', () => {
    expect(proveedoresBajoElMinimo([renglon('a', 'X', 1, 100, 116)]).size).toBe(0)
    expect(proveedoresBajoElMinimo([renglon('a', 'X', 1, 1, null), renglon('b', 'Y', 1, 1, 0)]).size).toBe(0)
  })
})

describe('renglonesQueSePiden', () => {
  const sinTope = (renglones: Renglon[]) => renglonesQueSePiden(renglones, null, null)

  it('🔴 sin tope: lo del proveedor corto no se pide y se cuenta; lo de los demás sí', () => {
    const r = sinTope([renglon('a', 'X', 10, 10, 500), renglon('b', 'Y', 10, 10), renglon('c', 'X', 5, 10, 500)])
    expect(r).toEqual({ caben: ['b'], fuera: 0, bajoElMinimo: 2 })
  })

  it('sin mínimos se comporta como antes de D46, con y sin tope', () => {
    const todos = [renglon('a', 'X', 10, 10), renglon('b', 'Y', 10, 10)]
    expect(sinTope(todos)).toEqual({ caben: ['a', 'b'], fuera: 0, bajoElMinimo: 0 })
    // Tope $200 con IVA: caben $116 del primero; el segundo ($232 acumulado) queda fuera.
    expect(renglonesQueSePiden(todos, new Decimal(200), new Decimal(0))).toEqual({ caben: ['a'], fuera: 1, bajoElMinimo: 0 })
  })

  it('🔴 si el tope deja a un proveedor bajo su mínimo, no se pide nada suyo y su tope lo usa otro (antes nadie lo usaba)', () => {
    // Tope $1,000. X (mínimo $500): a = $348 con IVA. Y: b = $580. X: c = $348 ya no cabe (1,276). Z: d = $348 tampoco (1,276).
    // Con sólo `a`, X queda en $348 < $500: se va todo X, y entonces `d` sí cabe ($580 + $348 = $928).
    const r = renglonesQueSePiden(
      [renglon('a', 'X', 30, 10, 500), renglon('b', 'Y', 50, 10), renglon('c', 'X', 30, 10, 500), renglon('d', 'Z', 30, 10)],
      new Decimal(1000),
      new Decimal(0),
    )
    expect(r).toEqual({ caben: ['b', 'd'], fuera: 0, bajoElMinimo: 2 })
  })

  it('cuenta lo ya gastado hoy y deja fuera del tope lo que no cabe, sin tocar a quien sí junta su mínimo', () => {
    // Ya gastado $500 de $1,200. X (mínimo $500) junta $580 con a y b; c = $348 de Y ya no cabe.
    const r = renglonesQueSePiden(
      [renglon('a', 'X', 25, 10, 500), renglon('b', 'X', 25, 10, 500), renglon('c', 'Y', 30, 10)],
      new Decimal(1200),
      new Decimal(500),
    )
    expect(r).toEqual({ caben: ['a', 'b'], fuera: 1, bajoElMinimo: 0 })
  })
})

describe('vistaPreviaDelPedido (panel «Esto se re-ordenaría hoy» y MCP)', () => {
  it('🔴 lo de un proveedor corto no se enseña como pedido y dice de quién es el mínimo y cuánto falta; lo demás, igual que antes', () => {
    const todos = [renglon('a', 'X', 10, 10, 500), renglon('b', 'Y', 10, 10)]
    const pedido = vistaPreviaDelPedido(todos)
    expect(pedido(todos[0])).toEqual({
      estimatedCost: null,
      supplier: null,
      belowSupplierMinimum: { supplier: 'Proveedor X', minimumOrder: 500, orderTotal: 116, missing: 384 },
    })
    expect(pedido(todos[1])).toEqual({ estimatedCost: 100, supplier: 'Proveedor Y', belowSupplierMinimum: null })
  })

  it('lo que la corrida no pediría por otra razón (sin cantidad) no cuenta para el mínimo ni se marca como corto', () => {
    const todos = [renglon('a', 'X', 0, 10, 500), renglon('b', 'X', 50, 10, 500)]
    const pedido = vistaPreviaDelPedido(todos)
    expect(pedido(todos[0])).toEqual({ estimatedCost: null, supplier: null, belowSupplierMinimum: null })
    expect(pedido(todos[1])).toEqual({ estimatedCost: 500, supplier: 'Proveedor X', belowSupplierMinimum: null })
  })
})
