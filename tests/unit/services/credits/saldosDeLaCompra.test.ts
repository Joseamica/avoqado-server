/**
 * hz:cf6cbc51:D5 · con qué clases y con cuánto nace un saldo. Lo que se guarda de verdad en cada venta se prueba en
 * `paqueteEnTotal.entregas.integration.test.ts`.
 */
import { clasesAEntregar, crearSaldos, datosDelSaldo, renglonesDeLaFoto } from '@/services/credits/saldosDeLaCompra'

const estan =
  (...ids: string[]) =>
  (id: string) =>
    ids.includes(id)

describe('clasesAEntregar', () => {
  const renglon = { productId: 'h', alsoProductIds: ['y', 'v'] }

  it('existen todas: como se vendió', () =>
    expect(clasesAEntregar(renglon, estan('h', 'y', 'v'))).toEqual({ productId: 'h', alsoProductIds: ['y', 'v'] }))

  it('falta la primera: nace en la siguiente y no pierde las demás', () =>
    expect(clasesAEntregar(renglon, estan('y', 'v'))).toEqual({ productId: 'y', alsoProductIds: ['v'] }))

  it('la primera existe pero no está viva: nace en la que sí, y la conserva', () =>
    expect(clasesAEntregar(renglon, estan('h', 'y', 'v'), estan('y', 'v'))).toEqual({ productId: 'y', alsoProductIds: ['h', 'v'] }))

  it('ninguna existe, o ninguna está viva: null', () => {
    expect(clasesAEntregar(renglon, estan())).toBeNull()
    expect(clasesAEntregar(renglon, estan('h', 'y', 'v'), estan())).toBeNull()
  })

  it('un renglón de una sola clase', () => {
    expect(clasesAEntregar({ productId: 'h' }, estan('h'))).toEqual({ productId: 'h', alsoProductIds: [] })
    expect(clasesAEntregar({ productId: 'h' }, estan())).toBeNull()
  })
})

describe('renglonesDeLaFoto', () => {
  const foto = [
    { productId: 'h', alsoProductIds: ['y', 'v'], quantity: 8 },
    { productId: 'm', quantity: 99_999, unlimited: true },
  ]

  it('cada renglón con las clases que existen, y sin liga al catálogo', () =>
    expect(renglonesDeLaFoto(foto, estan('y', 'v', 'm'))).toEqual([
      { id: null, productId: 'y', alsoProductIds: ['v'], quantity: 8 },
      { id: null, productId: 'm', alsoProductIds: [], quantity: 99_999, unlimited: true },
    ]))

  it('a uno solo no le queda ninguna: null, nunca el paquete a medias', () =>
    expect(renglonesDeLaFoto(foto, estan('h', 'y', 'v'))).toBeNull())
})

describe('datosDelSaldo', () => {
  it('una clase normal: exactamente lo de siempre, sin `unlimited` ni `alsoCovers`', () => {
    const hoy = { productId: 'h', originalQuantity: 8, remainingQuantity: 8 }
    expect(datosDelSaldo({ productId: 'h', alsoProductIds: undefined, quantity: 8 })).toStrictEqual(hoy)
    expect(datosDelSaldo({ productId: 'h', alsoProductIds: [], quantity: 8, unlimited: false })).toStrictEqual(hoy)
  })

  it('`quedan` es lo que le queda al nacer, también 0', () => {
    const ocho = { productId: 'h', alsoProductIds: [], quantity: 8 }
    expect(datosDelSaldo({ ...ocho, quedan: 5 })).toMatchObject({ originalQuantity: 8, remainingQuantity: 5 })
    expect(datosDelSaldo({ ...ocho, quedan: 0 })).toMatchObject({ originalQuantity: 8, remainingQuantity: 0 })
  })

  it('Ilimitado y para varias clases', () =>
    expect(datosDelSaldo({ productId: 'h', alsoProductIds: ['y', 'v'], quantity: 99_999, unlimited: true })).toStrictEqual({
      productId: 'h',
      originalQuantity: 99_999,
      remainingQuantity: 99_999,
      unlimited: true,
      alsoCovers: { create: [{ productId: 'y' }, { productId: 'v' }] },
    }))
})

describe('crearSaldos', () => {
  const compra = { id: 'compra', venueId: 'estudio', customerId: 'ana' }

  function makeTx() {
    let n = 0
    return {
      creditPackItem: { findMany: jest.fn().mockResolvedValue([{ id: 'vivo' }]) },
      creditItemBalance: { create: jest.fn().mockImplementation(async () => ({ id: `saldo-${++n}` })) },
      creditTransaction: { create: jest.fn().mockResolvedValue({}) },
    }
  }
  const datos = (escritura: jest.Mock) => escritura.mock.calls.map(([{ data }]) => data)

  it('un saldo y su PURCHASE por renglón; sólo liga el renglón del paquete que sigue vivo', async () => {
    const tx = makeTx()
    const renglones = [
      { id: 'vivo', productId: 'h', alsoProductIds: [], quantity: 8 },
      { id: 'borrado', productId: 'y', alsoProductIds: [], quantity: 4 },
      { id: null, productId: 'v', alsoProductIds: [], quantity: 2 },
    ]
    await crearSaldos(tx as any, compra, renglones, { reason: 'Mostrador', createdById: 'caja' })

    expect(datos(tx.creditItemBalance.create)).toEqual([
      { creditPackPurchaseId: 'compra', creditPackItemId: 'vivo', productId: 'h', originalQuantity: 8, remainingQuantity: 8 },
      { creditPackPurchaseId: 'compra', creditPackItemId: null, productId: 'y', originalQuantity: 4, remainingQuantity: 4 },
      { creditPackPurchaseId: 'compra', creditPackItemId: null, productId: 'v', originalQuantity: 2, remainingQuantity: 2 },
    ])
    const movimiento = { venueId: 'estudio', customerId: 'ana', creditPackPurchaseId: 'compra', type: 'PURCHASE' }
    expect(datos(tx.creditTransaction.create)).toEqual([
      { ...movimiento, creditItemBalanceId: 'saldo-1', quantity: 8, reason: 'Mostrador', createdById: 'caja' },
      { ...movimiento, creditItemBalanceId: 'saldo-2', quantity: 4, reason: 'Mostrador', createdById: 'caja' },
      { ...movimiento, creditItemBalanceId: 'saldo-3', quantity: 2, reason: 'Mostrador', createdById: 'caja' },
    ])
  })

  it('un paquete ya empezado (`quedan`): el movimiento lleva lo que le queda, para que la suma dé el saldo', async () => {
    const tx = makeTx()
    await crearSaldos(tx as any, compra, [{ id: null, productId: 'h', alsoProductIds: [], quantity: 8, quedan: 5 }])

    expect(datos(tx.creditItemBalance.create)[0]).toMatchObject({ originalQuantity: 8, remainingQuantity: 5 })
    expect(datos(tx.creditTransaction.create)[0]).toMatchObject({ type: 'PURCHASE', quantity: 5 })
  })
})
