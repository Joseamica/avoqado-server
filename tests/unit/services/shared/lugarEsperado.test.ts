/**
 * Ola 4 (founder 28-nov, «B»): el SERVIDOR es el juez de «Anular» y «Unir». El POS manda `esperado` con el lugar que vio; bajo los
 * candados que ya toman esas órdenes, cada una debe seguir viva (sin cobrar ni cerrar) y en ese `tableId`. Si no ⇒ 409 `ORDER_MOVED`
 * con `orderIds`, sin efecto. Sin `esperado`, como hoy.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { BadRequestError, ConflictError } from '@/errors/AppError'
import { esperadoDeAnular, esperadoDeUnir, exigirLugarEsperado } from '@/services/shared/lugarEsperado'

const VENUE = 'venue-1'
const fila = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  status: 'PENDING',
  paymentStatus: 'PENDING',
  tableId: 'mesa-3',
  ...over,
})

describe('esperado: forma', () => {
  it('ausente ⇒ undefined (como hoy)', () => {
    expect(esperadoDeAnular(undefined)).toBeUndefined()
    expect(esperadoDeUnir(undefined, 'o-2')).toBeUndefined()
  })
  it('anular: { tableId } con texto o null', () => {
    expect(esperadoDeAnular({ tableId: 'mesa-3' })).toEqual({ tableId: 'mesa-3' })
    expect(esperadoDeAnular({ tableId: null })).toEqual({ tableId: null })
  })
  it.each([[{}], [{ tableId: 5 }], [{ tableId: '' }], ['mesa-3'], [{ tableId: 'm', otro: 1 }], [null]])(
    'anular mal formado %j ⇒ 400 INVALID_PAYLOAD',
    valor => {
      expect(() => esperadoDeAnular(valor)).toThrow(BadRequestError)
      try {
        esperadoDeAnular(valor)
      } catch (e: any) {
        expect(e.code).toBe('INVALID_PAYLOAD')
      }
    },
  )
  it('unir: destino y el origen de esta petición', () => {
    const e = { destino: { tableId: 'ficha-1' }, origenes: [{ orderId: 'o-2', tableId: null }] }
    expect(esperadoDeUnir(e, 'o-2')).toEqual(e)
  })
  it.each([
    ['sin destino', { origenes: [{ orderId: 'o-2', tableId: null }] }],
    ['sin origenes', { destino: { tableId: null }, origenes: [] }],
    ['otro origen', { destino: { tableId: null }, origenes: [{ orderId: 'o-9', tableId: null }] }],
    [
      'dos origenes',
      {
        destino: { tableId: null },
        origenes: [
          { orderId: 'o-2', tableId: null },
          { orderId: 'o-9', tableId: null },
        ],
      },
    ],
  ])('unir %s ⇒ 400 INVALID_PAYLOAD', (_caso, valor) => {
    let error: any
    try {
      esperadoDeUnir(valor, 'o-2')
    } catch (e) {
      error = e
    }
    expect(error).toMatchObject({ statusCode: 400, code: 'INVALID_PAYLOAD' })
  })
})

describe('exigirLugarEsperado', () => {
  it('todas vivas y en su lugar ⇒ pasa', async () => {
    prismaMock.order.findMany.mockResolvedValue([fila('o-1'), fila('o-2', { tableId: null })])
    await expect(
      exigirLugarEsperado(prismaMock as any, VENUE, [
        { orderId: 'o-1', tableId: 'mesa-3' },
        { orderId: 'o-2', tableId: null },
      ]),
    ).resolves.toBeUndefined()
    expect(prismaMock.order.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: ['o-1', 'o-2'] }, venueId: VENUE } }),
    )
  })
  it.each([
    ['movida a otra mesa', fila('o-1', { tableId: 'mesa-7' })],
    ['cobrada', fila('o-1', { paymentStatus: 'PAID' })],
    ['cerrada', fila('o-1', { status: 'COMPLETED' })],
    ['anulada', fila('o-1', { status: 'CANCELLED' })],
  ])('%s ⇒ 409 ORDER_MOVED con sus orderIds', async (_caso, row) => {
    prismaMock.order.findMany.mockResolvedValue([row, fila('o-2')])
    const error = await exigirLugarEsperado(prismaMock as any, VENUE, [
      { orderId: 'o-1', tableId: 'mesa-3' },
      { orderId: 'o-2', tableId: 'mesa-3' },
    ]).catch(e => e)
    expect(error).toBeInstanceOf(ConflictError)
    expect(error).toMatchObject({
      statusCode: 409,
      code: 'ORDER_MOVED',
      message: 'Esa cuenta cambió de lugar; vuelve a elegirla.',
      details: { orderIds: ['o-1'] },
    })
  })
  it('una que ya no existe en el negocio ⇒ 409 ORDER_MOVED', async () => {
    prismaMock.order.findMany.mockResolvedValue([])
    await expect(exigirLugarEsperado(prismaMock as any, VENUE, [{ orderId: 'o-1', tableId: null }])).rejects.toMatchObject({
      code: 'ORDER_MOVED',
      details: { orderIds: ['o-1'] },
    })
  })
})
