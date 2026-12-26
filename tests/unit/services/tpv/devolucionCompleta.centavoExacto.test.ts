/**
 * Una venta queda «toda devuelta» cuando lo devuelto cubre la mercancía, contado en centavos enteros. Un centavo de menos sólo
 * cuenta si la venta también se COBRÓ con un centavo de menos (la terminal y el servidor redondearon distinto): si se cobró
 * completa, devolver un centavo menos es una devolución parcial y no regresa inventario ni quita el premio del referido.
 */
import { prismaMock } from '../../../__helpers__/setup'
import { quedaTodaDevueltaEnTx } from '@/services/inventory/reponerLoQueFalta'
import { isOrderFullyReversed } from '@/services/referrals/referralReversalPolicy.service'

const mock = prismaMock as any

function venta(total: number, cobrado: number, devoluciones: number[]) {
  mock.order.findUnique.mockResolvedValue({ venueId: 'venue-1', status: 'COMPLETED', paymentStatus: 'PAID', total, tipAmount: 0 })
  mock.payment.findMany.mockResolvedValue(devoluciones.map(d => ({ amount: -d })))
  mock.payment.aggregate.mockResolvedValue({ _sum: { amount: cobrado } })
}

// [total de la venta, lo que se cobró, lo que se devolvió, ¿quedó toda devuelta?]
const CASOS: Array<[number, number, number, boolean]> = [
  [2.02, 2.01, 2.01, true],
  [2.06, 2.05, 2.05, true],
  [150.02, 150.01, 150.01, true],
  [20, 19.99, 19.99, true],
  [20, 20, 20, true],
  [0.01, 0.01, 0.01, true],
  // Se cobró completa: un centavo menos es una devolución parcial.
  [20, 20, 19.99, false],
  [150.02, 150.02, 150.01, false],
  // Se cobró de más (un abono reabierto y vuelto a cobrar): tampoco le faltó un centavo al cobro.
  [150.02, 225.03, 150.01, false],
  // Dos centavos nunca.
  [2.02, 2.01, 2, false],
  [20, 19.98, 19.98, false],
]

describe.each(CASOS)('venta de $%d, cobrada $%d y devuelta $%d', (total, cobrado, devuelto, completa) => {
  beforeEach(() => venta(total, cobrado, [devuelto]))

  it(`inventario: ${completa ? 'regresa' : 'no regresa'}`, async () => {
    await expect(quedaTodaDevueltaEnTx(mock, 'venue-1', 'order-1', devuelto)).resolves.toBe(completa)
  })

  it(`referido: ${completa ? 'se le quita' : 'se queda con'} el premio`, async () => {
    await expect(isOrderFullyReversed('order-1', 'venue-1', mock)).resolves.toBe(completa)
  })
})

it('dos devoluciones: sólo la que completa la venta regresa el inventario, una vez', async () => {
  venta(2.02, 2.01, [1])
  await expect(quedaTodaDevueltaEnTx(mock, 'venue-1', 'order-1', 1)).resolves.toBe(false)
  venta(2.02, 2.01, [1, 1.01])
  await expect(quedaTodaDevueltaEnTx(mock, 'venue-1', 'order-1', 1.01)).resolves.toBe(true)
  venta(2.02, 2.01, [1, 1.01, 0.01])
  await expect(quedaTodaDevueltaEnTx(mock, 'venue-1', 'order-1', 0.01)).resolves.toBe(false)
})

it('devolver después el centavo que faltaba sí completa una venta cobrada completa', async () => {
  venta(20, 20, [19.99, 0.01])
  await expect(quedaTodaDevueltaEnTx(mock, 'venue-1', 'order-1', 0.01)).resolves.toBe(true)
})

it('lo cobrado sólo se consulta cuando falta exactamente un centavo, y sin contar las devoluciones', async () => {
  venta(20, 20, [20])
  await isOrderFullyReversed('order-1', 'venue-1', mock)
  expect(mock.payment.aggregate).not.toHaveBeenCalled()
  venta(20, 19.99, [19.99])
  await isOrderFullyReversed('order-1', 'venue-1', mock)
  expect(mock.payment.aggregate.mock.calls[0][0].where).toEqual({
    venueId: 'venue-1',
    orderId: 'order-1',
    status: 'COMPLETED',
    OR: [{ type: null }, { type: { not: 'REFUND' } }],
  })
})
