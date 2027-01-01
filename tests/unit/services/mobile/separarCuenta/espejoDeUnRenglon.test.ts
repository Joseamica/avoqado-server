/**
 * hz:3d4be3d8:D3 · qué descuentos viajan enteros con su producto al separar, dividir por puesto, juntar o deshacer. Puro: las filas son las
 * que arman los escritores de verdad.
 */
import type { OrderDiscount } from '@prisma/client'
import { recordarQueSeQuitoEnTx, renglonDelEspejo, sinDescuentosDeCuenta } from '@/services/mobile/separarCuenta/espejoDeUnRenglon'
import { filaDelAutomatico } from '@/services/shared/decidirAutomatico'
import {
  buildItemDiscountRow,
  filaDeAjustesDePrecio,
  filaDeCortesias,
  filaDeDescuentoDeCuenta,
  keptMarkdownDiscountRow,
} from '@/services/shared/discount.service'
import { nuevoRepartoDirigido } from '@/services/shared/repartoDescuento'

type Fila = Parameters<typeof renglonDelEspejo>[0]
/** La fila como queda en la base: lo que el escritor no pone, en null o en falso. */
const guardada = (fila: object, cambio: object = {}) =>
  ({ isComp: false, loyaltyTransactionId: null, aplicacionId: null, ...fila, ...cambio }) as unknown as Fila
const dirigido = (pesos: number, renglones: Record<string, number>, o: Parameters<typeof nuevoRepartoDirigido>[2]) => ({
  type: 'PERCENTAGE',
  amount: pesos,
  reparto: nuevoRepartoDirigido(pesos, renglones, o),
})

const decision = {
  entra: true as const,
  discountId: 'd1',
  name: 'Tardes',
  rebaja: { value: 20 },
  sinComprobar: null,
  rastro: { discountId: 'd1' },
}
const automatico = filaDelAutomatico({ orderId: 'o1', itemId: 'cafe', decision, pesos: 20 })
const delCatalogo = (type: string) =>
  buildItemDiscountRow({
    orderId: 'o1',
    itemId: 'cafe',
    discount: { id: 'd2', type, name: 'Postre', value: 10 },
    discountAmountPesos: 8.35,
    appliedById: 'sv1',
  })
const cortesia = (...ids: string[]) =>
  filaDeCortesias({ orderId: 'o1', renglones: ids.map(id => ({ id, brutoPesos: 30, motivo: 'Tardó' })), appliedById: null })
const ajuste = (...ids: string[]) =>
  filaDeAjustesDePrecio({ orderId: 'o1', renglones: ids.map(itemId => ({ itemId, pesos: 5 })), appliedById: null })

describe('renglonDelEspejo', () => {
  it.each<[string, object]>([
    ['el que la caja puso sola', automatico],
    [
      'el que la caja puso sola, ya borrado del catálogo',
      filaDelAutomatico({ orderId: 'o1', itemId: 'cafe', decision: { ...decision, discountId: null }, pesos: 20 }),
    ],
    ['el de un producto, elegido a mano', delCatalogo('PERCENTAGE')],
    ['un importe fijo a un producto', delCatalogo('FIXED_AMOUNT')],
    [
      'la rebaja que conserva un «Cambio»',
      keptMarkdownDiscountRow({ orderId: 'o1', itemId: 'cafe', discountAmountPesos: 12, appliedById: null }),
    ],
    ['el ajuste de precio de un solo producto', ajuste('cafe')],
  ])('viaja con su producto: %s', (_que, fila) => {
    expect(renglonDelEspejo(guardada(fila))).toBe('cafe')
  })

  it('lee igual la fila que «Deshacer» guardó en JSON (el importe es texto)', () => {
    expect(renglonDelEspejo(JSON.parse(JSON.stringify(guardada(automatico))))).toBe('cafe')
  })

  it.each<[string, object]>([
    ['el ajuste de precio de varios productos', ajuste('cafe', 'pan')],
    ['la cortesía de un producto', cortesia('cafe')],
    ['la cortesía de varios', cortesia('cafe', 'pan')],
    ['un descuento del catálogo que regala el producto', delCatalogo('COMP')],
    ['una cortesía sin `isComp`', { ...delCatalogo('COMP'), isComp: false }],
    ['puntos canjeados', { ...automatico, loyaltyTransactionId: 'lt1' }],
    ['una parte de una cuenta ya separada', { ...automatico, aplicacionId: 'a1' }],
    ['uno de toda la cuenta', filaDeDescuentoDeCuenta({ orderId: 'o1', montoPesos: 20, appliedById: null })],
    ['uno dirigido que no vive en el producto', dirigido(20, { cafe: 20 }, { espejo: false })],
    ['el de un vale', dirigido(20, { cafe: 20 }, { espejo: true, deValeV7: true })],
    ['un producto de premio', dirigido(20, { cafe: 20 }, { espejo: true, regalo: true })],
    ['uno que no suma su importe', { ...automatico, amount: 19.99 }],
    ['uno sin productos', { ...automatico, reparto: { ...dirigido(0, {}, { espejo: true }).reparto } }],
    ['uno de antes, sin reparto', { ...automatico, reparto: null }],
    ['un reparto que no se puede leer', { ...automatico, reparto: { v: 9, espejo: true, renglones: { cafe: 2000 } } }],
  ])('sigue como hoy: %s', (_que, fila) => {
    expect(renglonDelEspejo(guardada(fila))).toBeNull()
  })
})

describe('🔴 hz:2eb4740a:D14 · «Quitar» uno que la caja puso solo: el producto se acuerda de cuál', () => {
  const quitar = async (fila: object) => {
    const updateMany = jest.fn()
    await recordarQueSeQuitoEnTx({ orderItem: { updateMany } } as any, { isAutomatic: false, ...guardada(fila) } as any)
    return updateMany.mock.calls.map(([c]) => c)
  }
  const seAcuerda = [{ where: { id: 'cafe', NOT: { automaticosQuitados: { has: 'd1' } } }, data: { automaticosQuitados: { push: 'd1' } } }]

  it('su id queda en ese producto, una sola vez', async () => {
    expect(await quitar(automatico)).toEqual(seAcuerda)
  })

  it('también si el dueño ya lo borró del catálogo', async () => {
    const borrado = filaDelAutomatico({ orderId: 'o1', itemId: 'cafe', decision: { ...decision, discountId: null }, pesos: 20 })
    expect(borrado.discountId).toBeNull()
    expect(await quitar(borrado)).toEqual(seAcuerda)
  })

  it.each<[string, object]>([
    ['uno puesto a mano', delCatalogo('PERCENTAGE')],
    ['un canje de puntos', { ...automatico, loyaltyTransactionId: 'lt1' }],
    ['uno de toda la cuenta', { ...filaDeDescuentoDeCuenta({ orderId: 'o1', montoPesos: 20, appliedById: null }), isAutomatic: true }],
    ['una cortesía', cortesia('cafe')],
    [
      'la rebaja que conserva un «Cambio», que no es de ningún descuento',
      keptMarkdownDiscountRow({ orderId: 'o1', itemId: 'cafe', discountAmountPesos: 12, appliedById: null }),
    ],
  ])('%s: nada', async (_que, fila) => {
    expect(await quitar(fila)).toEqual([])
  })
})

describe('sinDescuentosDeCuenta', () => {
  const [veinte, ocho] = [guardada(automatico), guardada(delCatalogo('PERCENTAGE'))] as unknown as OrderDiscount[]
  it.each<[string, number, OrderDiscount[], boolean]>([
    ['sin filas', 0, [], true],
    // Como hoy: lo que sólo está en el total, sin ninguna fila, no se mira aquí.
    ['sin filas y con algo sólo en el total', 30, [], true],
    ['sólo de productos', 28.35, [veinte, ocho], true],
    ['de productos y algo más sólo en el total', 33.35, [veinte, ocho], false],
    ['de productos, y el total anota menos que ellos', 20, [veinte, ocho], false],
    [
      'uno de toda la cuenta',
      20,
      [guardada(filaDeDescuentoDeCuenta({ orderId: 'o1', montoPesos: 20, appliedById: null })) as OrderDiscount],
      false,
    ],
    ['de productos y una cortesía', 50, [veinte, guardada(cortesia('pan')) as OrderDiscount], false],
  ])('%s', (_que, discountAmount, orderDiscounts, esperado) => {
    expect(sinDescuentosDeCuenta({ discountAmount: discountAmount as never, orderDiscounts })).toBe(esperado)
  })
})
