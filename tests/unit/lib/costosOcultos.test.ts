/** «Ver costos y márgenes» (hz:e255fb63:D1): qué se tapa y qué se queda, por la forma de la respuesta y la ruta. */
import { Prisma } from '@prisma/client'
import { taparCostos } from '@/lib/costosOcultos'

const D = (n: string) => new Prisma.Decimal(n)
const V = '/api/v1/dashboard/venues/v1'

it('sin costo en la respuesta devuelve el MISMO cuerpo', () => {
  const cuerpo = { data: [{ id: 'p1', name: 'Café', price: D('45'), createdAt: new Date() }], pagination: { total: 3 } }
  expect(taparCostos(cuerpo, `${V}/products`)).toBe(cuerpo)
})

it('un producto: se va lo que cuesta y su margen; se quedan precio de venta, existencias, banderas y textos', () => {
  const producto = {
    price: D('45'),
    cost: D('13.5791'),
    costingMethod: 'FIFO',
    recipe: {
      portionYield: 1,
      totalCost: '12.10',
      lines: [{ quantity: 2, costPerServing: 6.05, rawMaterial: { name: 'Leche', costPerUnit: 3 } }],
    },
    pricingPolicy: { calculatedCost: 12.1, foodCostPercentage: 26.8, pricingStrategy: 'MANUAL' },
    modifiers: [{ name: 'Extra', price: 10, cost: 4 }],
    inventory: { currentStock: 8, minimumStock: 2 },
  }
  const antes = structuredClone({ ...producto, price: null, cost: null })
  expect(taparCostos(producto, `${V}/products/p1`)).toEqual({
    price: D('45'),
    cost: null,
    costingMethod: 'FIFO',
    recipe: {
      portionYield: 1,
      totalCost: null,
      lines: [{ quantity: 2, costPerServing: null, rawMaterial: { name: 'Leche', costPerUnit: null } }],
    },
    pricingPolicy: { calculatedCost: null, foodCostPercentage: null, pricingStrategy: 'MANUAL' },
    modifiers: [{ name: 'Extra', price: 10, cost: null }],
    inventory: { currentStock: 8, minimumStock: 2 },
  })
  expect({ ...producto, price: null, cost: null }).toEqual(antes) // no toca el original: puede ser la copia guardada
})

it('una lista o un objeto bajo una llave de costo se recorre: se van los importes, no lo demás', () => {
  expect(taparCostos({ cost: { from: 10, to: '12.5', by: 'Ana' }, margin: [1, 2] }, `${V}/activity-log`)).toEqual({
    cost: { from: null, to: null, by: 'Ana' },
    margin: [null, null],
  })
  const igual = { cost: null, unitCost: undefined, totalCost: true }
  expect(taparCostos(igual, V)).toBe(igual)
})

it('los nombres con guion bajo de una consulta a la base también', () => {
  expect(taparCostos({ total_cost: 5, gross_profit: 3, net_sales: 9 }, V)).toEqual({ total_cost: null, gross_profit: null, net_sales: 9 })
})

describe('importes sin apellido', () => {
  const orden = {
    total: D('500'),
    subtotal: 431,
    taxAmount: 69,
    items: [{ quantityOrdered: 10, quantityReceived: 4, unitPrice: 43.1, total: 431 }],
  }
  it.each([`${V}/inventory/purchase-orders/o1`, '/api/v1/mobile/venues/v1/purchase-orders/o1', `${V}/inventory/supplier-invoices`])(
    'en compras son el precio de compra: %s',
    ruta =>
      expect(taparCostos(orden, ruta)).toEqual({
        total: null,
        subtotal: null,
        taxAmount: null,
        items: [{ quantityOrdered: 10, quantityReceived: 4, unitPrice: null, total: null }],
      }),
  )
  it.each([
    `${V}/orders/o1`,
    '/api/v1/mobile/venues/v1/orders',
    `${V}/customers`,
    `${V}/item-categories`,
    `${V}/inventory/inter-venue-transfers/t1`,
  ])('en ventas y en el precio de surtido se quedan: %s', ruta => expect(taparCostos(orden, ruta)).toBe(orden))
  it('«cuántos hay» no es dinero, tampoco en compras', () => {
    const lista = { data: [], pagination: { total: 3 }, meta: { total: 3 } }
    expect(taparCostos(lista, `${V}/inventory/purchase-orders`)).toBe(lista)
  })
})

it('🔴 «Cerrar lo que falta» y la bitácora de una compra tampoco dicen cuánto costó (Codex panel r2 #2)', () => {
  const vistaPrevia = {
    renglones: [{ nombre: 'Leche', pedido: 5, cerrado: 3, importeAntes: 150, importeDespues: 60 }],
    ...{ totalAntes: 150, totalDespues: 60, subtotalDespues: 60, impuestoDespues: 0 },
  }
  expect(taparCostos({ data: { vistaPrevia } }, '/venues/v1/inventory/purchase-orders/o1/close-remaining')).toEqual({
    data: {
      vistaPrevia: {
        renglones: [{ nombre: 'Leche', pedido: 5, cerrado: 3, importeAntes: null, importeDespues: null }],
        ...{ totalAntes: null, totalDespues: null, subtotalDespues: null, impuestoDespues: null },
      },
    },
  })
  const bitacora = [
    { entity: 'PurchaseOrder', data: { orderNumber: 'OC-1', renglones: 2, total: 150, totalAnterior: '150' } },
    { entity: 'Order', data: { total: 150 } },
  ]
  expect(taparCostos(bitacora, '/venues/v1/activity-log')).toEqual([
    { entity: 'PurchaseOrder', data: { orderNumber: 'OC-1', renglones: 2, total: null, totalAnterior: null } },
    bitacora[1],
  ])
})

it('🔴 la factura del proveedor, en centavos, tampoco dice cuánto costó (Codex r6 #2)', () => {
  const data = {
    ...{ invoiceTotalCents: 58000, orderTotalCents: 116000, totalDifferenceCents: -58000 },
    ...{ accumulatedInvoicedCents: 58000, accumulatedDifferenceCents: -58000, unmatchedConceptos: 1 },
  }
  const [de, venta] = [
    { entity: 'PurchaseOrderInvoice', data },
    { entity: 'Cfdi', data: { totalCents: 58000 } },
  ]
  expect(taparCostos([de, venta], '/venues/v1/activity-log')).toEqual([
    { ...de, data: { ...Object.fromEntries(Object.keys(data).map(k => [k, null])), unmatchedConceptos: 1 } },
    venta,
  ])
})
