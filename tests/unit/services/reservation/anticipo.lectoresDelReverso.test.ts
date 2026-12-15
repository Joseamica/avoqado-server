/**
 * hz:fa9494ad:D14 · pieza 4 — los lectores de devoluciones que tratan aparte el crédito de cambio, frente al reverso del anticipo
 * «Pagado en línea» que escribe «Deshacer llegada».
 *
 * El crédito de cambio se trata aparte porque ese dinero pasó a OTRA venta (no regresó). El anticipo es al revés: fue dinero real de
 * ESTA venta (dio comisión, puntos, sellos y califica referidos al nacer) y su reverso deshace esa venta. Por eso estos lectores lo
 * tratan como cualquier devolución y NO llevan la marca del anticipo. Los dos que sí cambian tienen su prueba propia:
 * `refunds.pagadoEnLinea.test.ts` (no es dinero devuelto al cliente) y `reasignarCobro.test.ts` (no se reasigna).
 */
import { readFileSync } from 'fs'
import { join } from 'path'
import { prismaMock } from '@tests/__helpers__/setup'
import { WHERE_PAYMENT_IS_NOT_EXCHANGE_CREDIT } from '@/services/exchanges/exchangeMarks'
import { isOrderFullyReversed } from '@/services/referrals/referralReversalPolicy.service'

const mock = prismaMock as any

const SIN_MARCA_DEL_ANTICIPO: Array<[archivo: string, porque: string]> = [
  [
    'src/services/tpv/registroRepetido.ts',
    'sólo toca devoluciones de TARJETA de un cobro con tarjeta; el reverso es OTHER de un cobro OTHER',
  ],
  ['src/services/referrals/referralReversalPolicy.service.ts', 'la cuenta queda CANCELLED y su reverso cuenta: el referido se revierte'],
  ['src/services/shared/puntosAlReembolsar.ts', 'el anticipo dio puntos al nacer: su reverso los quita'],
  ['src/services/shared/loyaltyOnPaidOrder.ts', 'el anticipo es pago real de la venta: entra a la base de puntos'],
  ['src/services/tpv/paymentEffects.service.ts', 'el anticipo comisiona y premia; su reverso revierte comisión, referido y lealtad'],
  ['src/services/dashboard/commission/commission-calculation.service.ts', 'el reverso del anticipo revierte la comisión que dio'],
]

describe('D14 · el reverso del anticipo pagado en línea en los lectores de devoluciones', () => {
  it.each(SIN_MARCA_DEL_ANTICIPO)('%s lo trata como cualquier devolución (%s)', archivo => {
    const fuente = readFileSync(join(__dirname, '../../../..', archivo), 'utf8')
    expect(fuente).not.toMatch(/RESERVATION_PREPAYMENT|ReservationPrepayment|reservationPrepayment/)
  })

  it('referidos: la cuenta cancelada por «Deshacer llegada» cuenta como venta revertida', async () => {
    mock.order.findUnique.mockResolvedValue({ status: 'CANCELLED', paymentStatus: 'PAID', total: 200, tipAmount: 0 })
    await expect(isOrderFullyReversed('order-1', 'venue-1', prismaMock as any)).resolves.toBe(true)
  })

  it('referidos: el reverso del anticipo suma como devolución (sólo el crédito de cambio queda fuera)', async () => {
    mock.order.findUnique.mockResolvedValue({ status: 'COMPLETED', paymentStatus: 'PAID', total: 200, tipAmount: 0 })
    mock.payment.findMany.mockResolvedValue([{ amount: -200 }])
    await expect(isOrderFullyReversed('order-1', 'venue-1', prismaMock as any)).resolves.toBe(true)
    expect(mock.payment.findMany.mock.calls[0][0].where.AND).toEqual([WHERE_PAYMENT_IS_NOT_EXCHANGE_CREDIT])
  })
})
