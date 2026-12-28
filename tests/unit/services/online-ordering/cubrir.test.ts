/**
 * hz:a5bfc2b4:D1 · lo que un paquete ya pagó, en la cotización: el precio base de las unidades cubiertas baja; los extras se cobran completos.
 * Qué créditos valen y cómo se reparten, en `paqueteEnElCarrito.cotizar.integration.test.ts`.
 */
import { Prisma } from '@prisma/client'
import '@tests/__helpers__/setup'

import { createOrderSchema, quoteSchema } from '@/schemas/public/onlineOrdering.schema'
import { fromQuoteSnapshot, toQuoteSnapshot } from '@/services/online-ordering/order.service'
import {
  type CreditosDelRenglon,
  cubrir,
  loQueVio,
  type PricedLine,
  type QuoteResult,
  toPublicQuote,
} from '@/services/online-ordering/quote.service'

const D = (v: number | string) => new Prisma.Decimal(v)

/** Un shake de $95; con `proteina`, cada uno lleva su extra de $20. */
const shake = (quantity: number, lineIndex?: number, proteina = true): PricedLine => ({
  productId: 'shake',
  productName: 'Shake',
  productSku: null,
  categoryName: 'Bebidas',
  quantity,
  unitPrice: D(95),
  modifiers: proteina ? [{ modifierId: 'm1', name: 'Proteína', quantity: 1, unitPrice: D(20) }] : [],
  note: 'sin hielo',
  lineTotal: D((proteina ? 115 : 95) * quantity),
  ...(lineIndex !== undefined && { lineIndex }),
})
function cotizacion(lines: PricedLine[], paquete = 0): QuoteResult {
  const productos = lines.reduce((s, l) => s.plus(l.lineTotal), D(0))
  const total = productos.plus(paquete)
  const packs = paquete
    ? [{ lineIndex: lines.length, creditPackId: 'p1', name: '10 shakes', unitPrice: D(paquete), lineTotal: D(paquete) }]
    : []
  return {
    ok: true,
    lines,
    packs: packs as unknown as QuoteResult['packs'],
    subtotal: total,
    subtotalSinPaquetes: productos,
    total,
    minOrderAmount: D(0),
    issues: [],
  }
}
const importes = (q: QuoteResult) => ({
  renglones: q.lines.map(l => l.lineTotal.toFixed(2)),
  subtotal: q.subtotal.toFixed(2),
  total: q.total.toFixed(2),
  productos: q.subtotalSinPaquetes.toFixed(2),
})

describe('cubrir', () => {
  const q = cotizacion([shake(2, 0)])

  it('dos shakes con proteína y un crédito: se cobra un shake y las dos proteínas', () => {
    const cubierta = cubrir(q, new Map([[0, 1]]))
    expect(importes(cubierta)).toEqual({ renglones: ['135.00'], subtotal: '135.00', total: '135.00', productos: '135.00' }) // 95×1 + 20×2
    // El precio de lista del producto no se toca: la tienda lo enseña tachado.
    expect(cubierta.lines[0]).toMatchObject({ conPaquete: 1, quantity: 2, unitPrice: D(95) })
    expect(importes(q).total).toBe('230.00')
    expect(q.lines[0]).not.toHaveProperty('conPaquete')
  })

  it('sin nada cubierto es la misma cotización', () => {
    expect(cubrir(q, new Map())).toEqual(q)
  })

  it('todo cubierto y sin extras queda en $0', () => {
    expect(importes(cubrir(cotizacion([shake(2, 0, false)]), new Map([[0, 2]])))).toEqual({
      renglones: ['0.00'],
      subtotal: '0.00',
      total: '0.00',
      productos: '0.00',
    })
  })

  it('va por el lugar del renglón en el carrito, no por su lugar en `lines`; el paquete que compra se cobra completo', () => {
    const conPaquete = cotizacion([shake(1, 1), shake(1, 3)], 950)
    const cubierta = cubrir(conPaquete, new Map([[3, 1]]))
    expect(importes(cubierta)).toEqual({ renglones: ['115.00', '20.00'], subtotal: '1085.00', total: '1085.00', productos: '135.00' })
    expect(cubierta.packs).toEqual(conPaquete.packs)
    expect(cubierta.lines[0]).not.toHaveProperty('conPaquete')
  })

  it('una foto de antes, sin `lineIndex`, usa su lugar en `lines`', () => {
    expect(importes(cubrir(cotizacion([shake(1), shake(1)]), new Map([[1, 1]]))).renglones).toEqual(['115.00', '20.00'])
  })

  it('nunca cubre más de lo que lleva el renglón', () => {
    const cubierta = cubrir(q, new Map([[0, 5]]))
    expect(importes(cubierta).total).toBe('40.00')
    expect(cubierta.lines[0].conPaquete).toBe(2)
  })
})

describe('loQueVio', () => {
  it('lo que trae cada renglón, por su lugar y sin ceros', () => {
    expect(
      loQueVio([
        { productId: 'a', quantity: 2, conPaquete: 1 },
        { productId: 'b', quantity: 1 },
        { productId: 'c', quantity: 1, conPaquete: 0 },
        { productId: 'd', quantity: 3, conPaquete: 3 },
      ]),
    ).toEqual(
      new Map([
        [0, 1],
        [3, 3],
      ]),
    )
  })
})

describe('la foto que se guarda', () => {
  it('lleva y trae `conPaquete`; una de antes, sin él, se lee como hoy', () => {
    const cubierta = cubrir(cotizacion([shake(2, 0), shake(1, 1)]), new Map([[0, 1]]))
    const deRegreso = fromQuoteSnapshot(JSON.parse(JSON.stringify(toQuoteSnapshot(cubierta))))
    expect(deRegreso.lines.map(l => l.conPaquete)).toEqual([1, undefined])
    expect([deRegreso.total.toFixed(2), deRegreso.lines[0].lineTotal.toFixed(2)]).toEqual(['250.00', '135.00'])
    expect(toQuoteSnapshot(cotizacion([shake(1, 0)])).lines[0]).not.toHaveProperty('conPaquete')
  })
})

describe('lo que se publica', () => {
  const creditos = new Map<number, CreditosDelRenglon>([
    [0, { conPaquete: { unidades: 1, quedan: 9 } }],
    [1, { podrias: 1 }],
  ])

  it.each([
    ['normal', {}],
    ['con el desglose recortado, que sale sin beneficios', { aplicadosCompletos: false as const, totalConBeneficios: D(1) }],
  ])('cada renglón dice lo suyo · %s', (_caso, extra) => {
    const cubierta = cubrir(cotizacion([shake(1, 0), shake(1, 1)]), new Map([[0, 1]]))
    const publica = toPublicQuote({ ...cubierta, creditos, ...extra })
    expect(publica.lines.map(({ lineTotal, conPaquete, podrias }) => ({ lineTotal, conPaquete, podrias }))).toEqual([
      { lineTotal: 20, conPaquete: { unidades: 1, quedan: 9 }, podrias: undefined },
      { lineTotal: 115, conPaquete: undefined, podrias: 1 },
    ])
    expect(publica).not.toHaveProperty('creditos')
  })

  it('sin créditos de por medio, ningún campo nuevo', () => {
    const [renglon] = toPublicQuote(cotizacion([shake(1, 0)])).lines
    expect(renglon).not.toHaveProperty('conPaquete')
    expect(renglon).not.toHaveProperty('podrias')
  })
})

describe('la forma de lo que manda la tienda', () => {
  const params = { venueSlug: 'x' }
  const cotizar = (item: object, extra: object = {}) => quoteSchema.safeParse({ params, body: { items: [item], ...extra } })

  it('`usarPaquetes`, `aparte` y `conPaquete` pasan, también al pedir', () => {
    const item = { productId: 'p1', quantity: 2, aparte: false, conPaquete: 2 }
    expect(cotizar(item, { usarPaquetes: true })).toMatchObject({ success: true, data: { body: { usarPaquetes: true, items: [item] } } })
    const pedido = { items: [item], paymentMode: 'PAY_AT_PICKUP', expectedTotal: '0.00', customer: { name: 'Clienta' } }
    expect(createOrderSchema.safeParse({ params, body: pedido })).toMatchObject({ success: true, data: { body: { items: [item] } } })
  })

  it.each([
    ['más de lo que lleva', { productId: 'p1', quantity: 1, conPaquete: 2 }],
    ['en un paquete que se compra', { creditPackId: 'c1', quantity: 1, conPaquete: 1 }],
    ['negativo', { productId: 'p1', quantity: 1, conPaquete: -1 }],
    ['con decimales', { productId: 'p1', quantity: 1, conPaquete: 0.5 }],
  ])('`conPaquete` %s: no pasa', (_caso, item) => {
    expect(cotizar(item).success).toBe(false)
  })
})
