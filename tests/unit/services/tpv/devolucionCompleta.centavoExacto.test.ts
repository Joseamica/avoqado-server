/**
 * Una venta de $2.02 cobrada en $2.01 (la terminal puede cobrar un centavo menos) y devuelta entera queda devuelta COMPLETA: su
 * inventario regresa y su referido se revierte. En pesos flotantes `2.02 − 0.01` da 2.0100000000000002 y no se reconocía
 * (hz:f90179f7:D1). Con dos centavos de menos sigue sin contar como completa.
 */
import { prismaMock } from '../../../__helpers__/setup'
import { quedaTodaDevueltaEnTx } from '@/services/inventory/reponerLoQueFalta'
import { isOrderFullyReversed } from '@/services/referrals/referralReversalPolicy.service'
import { crossedFullRefundThreshold } from '@/services/tpv/refund.tpv.service'

const mock = prismaMock as any

// [total de la venta, lo devuelto, ¿quedó toda devuelta?]
const CASOS: Array<[number, number, boolean]> = [
  [2.02, 2.01, true],
  [2.06, 2.05, true],
  [20, 19.99, true],
  [20, 20, true],
  [2.02, 2, false],
  [20, 19.98, false],
  // Una venta de un centavo no cuenta como mercancía (regla de siempre).
  [0.01, 0.01, false],
]

describe.each(CASOS)('venta de $%d devuelta en $%d', (total, devuelto, completa) => {
  beforeEach(() => {
    mock.order.findUnique.mockResolvedValue({ venueId: 'venue-1', status: 'COMPLETED', paymentStatus: 'PAID', total, tipAmount: 0 })
    mock.payment.findMany.mockResolvedValue([{ amount: -devuelto }])
  })

  it(`inventario: ${completa ? 'regresa' : 'no regresa'}`, async () => {
    await expect(quedaTodaDevueltaEnTx(mock, 'venue-1', 'order-1', devuelto)).resolves.toBe(completa)
  })

  it(`referido: ${completa ? 'se revierte' : 'se queda'}`, async () => {
    await expect(isOrderFullyReversed('order-1', 'venue-1', mock)).resolves.toBe(completa)
  })

  it('el umbral de la terminal dice lo mismo', () => {
    expect(
      crossedFullRefundThreshold({ orderTotal: total, orderTipAmount: 0, totalRefundedSale: devuelto, salesRefundThisTime: devuelto }),
    ).toBe(completa)
  })
})

it('dos devoluciones: sólo la que completa la venta regresa el inventario, una vez', async () => {
  mock.order.findUnique.mockResolvedValue({ venueId: 'venue-1', total: 2.02, tipAmount: 0 })
  mock.payment.findMany.mockResolvedValue([{ amount: -1 }])
  await expect(quedaTodaDevueltaEnTx(mock, 'venue-1', 'order-1', 1)).resolves.toBe(false)
  mock.payment.findMany.mockResolvedValue([{ amount: -1 }, { amount: -1.01 }])
  await expect(quedaTodaDevueltaEnTx(mock, 'venue-1', 'order-1', 1.01)).resolves.toBe(true)
  mock.payment.findMany.mockResolvedValue([{ amount: -1 }, { amount: -1.01 }, { amount: -0.01 }])
  await expect(quedaTodaDevueltaEnTx(mock, 'venue-1', 'order-1', 0.01)).resolves.toBe(false)
})
