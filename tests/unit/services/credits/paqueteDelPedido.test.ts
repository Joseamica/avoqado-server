/**
 * hz:a5bfc2b4:D1 · qué crédito paga cada renglón de un pedido en línea: la cuenta pura. Qué saldos cuentan, gastarlos y regresarlos se prueba en
 * `paqueteDelPedido.integration.test.ts`.
 */
import AppError from '@/errors/AppError'
import { pagadoConPaquete, PaqueteNoAlcanza, repartir, type SaldoParaPedir } from '@/services/credits/paqueteDelPedido'

const ANTES = new Date('2027-01-10T12:00:00Z')
const DESPUES = new Date('2027-02-10T12:00:00Z')
const s = (id: string, n: number, x: Partial<SaldoParaPedir> = {}): SaldoParaPedir => ({
  id,
  creditPackPurchaseId: `c-${id}`,
  productId: 'shake',
  alsoCovers: [],
  remainingQuantity: n,
  expiresAt: null,
  purchasedAt: new Date(0),
  ...x,
})
const r = (lineIndex: number, productId: string, unidades: number) => ({ lineIndex, productId, unidades })

it('PaqueteNoAlcanza se reconoce en el registro, y no es un AppError: nadie la contesta como un 400 cualquiera', () => {
  const error = new PaqueteNoAlcanza()
  expect(String(error)).toBe('PaqueteNoAlcanza: El paquete ya no alcanza para este pedido.')
  expect(error).not.toBeInstanceOf(AppError)
})

describe('pagadoConPaquete: el renglón que la tienda escribió en $0 porque lo pagó un paquete', () => {
  const suyo = { externalId: 'web-1-3p', sequence: 3, unitPrice: 0 }

  it('el de su cuenta y su lugar', () => expect(pagadoConPaquete({ externalId: 'web-1' }, suyo)).toBe(true))

  it.each([
    ['un producto normal de $0 de la caja', { externalId: null }, { externalId: null, sequence: 0, unitPrice: 0 }],
    ['la caja puso su propio id', { externalId: null }, { ...suyo, externalId: 'null-3p' }],
    ['la parte que se paga', { externalId: 'web-1' }, { externalId: 'web-1-3', sequence: 3, unitPrice: 0 }],
    ['el de otra cuenta', { externalId: 'web-2' }, suyo],
    ['otro lugar', { externalId: 'web-1' }, { ...suyo, sequence: 4 }],
    ['ya con precio', { externalId: 'web-1' }, { ...suyo, unitPrice: 95 }],
  ])('no: %s', (_caso, cuenta, renglon) => expect(pagadoConPaquete(cuenta, renglon)).toBe(false))
})

describe('repartir', () => {
  it('un crédito y dos renglones del mismo producto: cubre el primero, no los dos', () =>
    expect(repartir([r(0, 'shake', 1), r(1, 'shake', 1)], [s('a', 1)])).toEqual([{ lineIndex: 0, balanceId: 'a', unidades: 1 }]))

  it('primero el que vence antes, y parte el renglón entre dos paquetes', () =>
    expect(repartir([r(0, 'shake', 3)], [s('b', 5, { expiresAt: DESPUES }), s('a', 2, { expiresAt: ANTES })])).toEqual([
      { lineIndex: 0, balanceId: 'a', unidades: 2 },
      { lineIndex: 0, balanceId: 'b', unidades: 1 },
    ]))

  it('el que no vence va al final; entre iguales, la compra más vieja y luego el id', () => {
    const saldos = [
      s('sin-fecha', 1),
      s('z', 1, { expiresAt: ANTES, purchasedAt: DESPUES }),
      s('y', 1, { expiresAt: ANTES, purchasedAt: ANTES }),
      s('x', 1, { expiresAt: ANTES, purchasedAt: DESPUES }),
    ]
    expect(repartir([r(0, 'shake', 4)], saldos).map(g => g.balanceId)).toEqual(['y', 'x', 'z', 'sin-fecha'])
  })

  it('un saldo «para varias» cubre también las adicionales, y su número es uno solo', () => {
    const varias = s('a', 2, { alsoCovers: [{ productId: 'agua' }] })
    expect(repartir([r(0, 'agua', 1)], [varias])).toHaveLength(1)
    expect(repartir([r(0, 'agua', 1), r(1, 'shake', 2)], [varias])).toEqual([
      { lineIndex: 0, balanceId: 'a', unidades: 1 },
      { lineIndex: 1, balanceId: 'a', unidades: 1 },
    ])
  })

  it('lo que ningún paquete cubre no sale', () => expect(repartir([r(0, 'otro', 1)], [s('a', 2)])).toEqual([]))

  it('no cambia lo que recibe', () => {
    const saldos = [s('b', 5, { expiresAt: DESPUES }), s('a', 2, { expiresAt: ANTES })]
    const copia = structuredClone(saldos)
    repartir([r(0, 'shake', 3)], saldos)
    expect(saldos).toEqual(copia)
  })
})
