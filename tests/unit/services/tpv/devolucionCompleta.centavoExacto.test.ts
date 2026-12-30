/**
 * Una venta queda «toda devuelta» cuando lo devuelto cubre la mercancía, contado en centavos enteros. Un centavo de menos sólo
 * cuenta si la venta también se COBRÓ con un centavo de menos (la terminal y el servidor redondearon distinto): si se cobró
 * completa, devolver un centavo menos es una devolución parcial y no regresa inventario ni quita el premio del referido.
 */
import { prismaMock } from '../../../__helpers__/setup'
import { quedaTodaDevueltaEnTx } from '@/services/inventory/reponerLoQueFalta'
import { isOrderFullyReversed } from '@/services/referrals/referralReversalPolicy.service'

const mock = prismaMock as any

/** Cada devolución: su importe, o [importe, lo que de él se volvió a deber] si fue de un abono de una cuenta sin terminar de pagar. */
function venta(total: number, cobrado: number, devoluciones: Array<number | [number, number]>) {
  mock.order.findUnique.mockResolvedValue({ venueId: 'venue-1', status: 'COMPLETED', paymentStatus: 'PAID', total, tipAmount: 0 })
  mock.payment.findMany.mockResolvedValue(
    devoluciones.map(d => (Array.isArray(d) ? { amount: -d[0], reopenedAmount: d[1] } : { amount: -d, reopenedAmount: null })),
  )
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
  // hz:15ec4b14:D9: cobrada dos veces. Lo primero que regresa es lo cobrado de más: la mercancía se la llevó el cliente.
  [100, 200, 100, false],
  [100, 200, 199.99, false],
  [100, 200, 200, true],
  [100, 130, 100, false],
  [100, 130, 130, true],
  // Un centavo de más es redondeo, no un cobro doble.
  [20, 20.01, 20, true],
  [20, 20.01, 20.01, true],
  [20, 20.02, 20, false],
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

it('venta cobrada dos veces: sólo la devolución que completa los dos cobros regresa el inventario, una vez', async () => {
  venta(100, 200, [100])
  await expect(quedaTodaDevueltaEnTx(mock, 'venue-1', 'order-1', 100)).resolves.toBe(false)
  venta(100, 200, [100, 60])
  await expect(quedaTodaDevueltaEnTx(mock, 'venue-1', 'order-1', 60)).resolves.toBe(false)
  venta(100, 200, [100, 60, 40])
  await expect(quedaTodaDevueltaEnTx(mock, 'venue-1', 'order-1', 40)).resolves.toBe(true)
})

it('lo cobrado sólo se consulta cuando lo devuelto alcanza la mercancía (o le falta un centavo), y sin contar las devoluciones', async () => {
  venta(20, 20, [19.98])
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

// Devolver un abono de una cuenta sin terminar de pagar vuelve a deber ese dinero: ni el abono pagó la venta ni su devolución la deshizo.
describe('cuentas con un abono devuelto que se volvió a deber', () => {
  const quedaDevuelta = async (estaVez: number) => ({
    inventario: await quedaTodaDevueltaEnTx(mock, 'venue-1', 'order-1', estaVez),
    referido: await isOrderFullyReversed('order-1', 'venue-1', mock),
  })

  it('dos abonos cobrados y devueltos nunca pagaron la venta: no regresa nada', async () => {
    venta(150.02, 150.01, [
      [75.01, 75.01],
      [75, 75],
    ])
    await expect(quedaDevuelta(75)).resolves.toEqual({ inventario: false, referido: false })
  })

  it.each([75, 75.01])('abono devuelto, venta cobrada completa y devolución parcial de $%d: no está toda devuelta', async parcial => {
    venta(150.02, 225.03, [[75.01, 75.01], parcial])
    await expect(quedaDevuelta(parcial)).resolves.toEqual({ inventario: false, referido: false })
  })

  it('abono devuelto, venta cobrada con un centavo menos y devolución parcial: no está toda devuelta', async () => {
    venta(150.02, 225.02, [[75.01, 75.01], 75])
    await expect(quedaDevuelta(75)).resolves.toEqual({ inventario: false, referido: false })
  })

  it.each([
    [225.03, 150.02],
    [225.02, 150.01],
  ])('abono devuelto, cobros por $%d y devolución de todo lo pagado ($%d): sí está toda devuelta', async (cobrado, devuelto) => {
    venta(150.02, cobrado, [[75.01, 75.01], devuelto])
    await expect(quedaDevuelta(devuelto)).resolves.toEqual({ inventario: true, referido: true })
  })
})

it('un abono que se volvió a deber no es dinero de más: con la venta cobrada dos veces, sólo cuenta el cobro que sobró', async () => {
  // $75 de abono devueltos y reabiertos; luego $150 y otros $150 por error.
  venta(150, 375, [[75, 75], 150])
  await expect(quedaTodaDevueltaEnTx(mock, 'venue-1', 'order-1', 150)).resolves.toBe(false)
  venta(150, 375, [[75, 75], 150, 150])
  await expect(quedaTodaDevueltaEnTx(mock, 'venue-1', 'order-1', 150)).resolves.toBe(true)
})

it.each([
  { cobrado: 150.01, devoluciones: [150.01], estaVez: 150.01, completa: true },
  { cobrado: 150.02, devoluciones: [150.02], estaVez: 150.02, completa: true },
  { cobrado: 150.01, devoluciones: [50, 100.01], estaVez: 100.01, completa: true },
  { cobrado: 150.02, devoluciones: [50, 100.01], estaVez: 100.01, completa: false },
])('¿queda toda devuelta una venta de $150.02? %j', async ({ cobrado, devoluciones, estaVez, completa }) => {
  venta(150.02, cobrado, devoluciones)
  await expect(quedaTodaDevueltaEnTx(mock, 'venue-1', 'order-1', estaVez)).resolves.toBe(completa)
})
