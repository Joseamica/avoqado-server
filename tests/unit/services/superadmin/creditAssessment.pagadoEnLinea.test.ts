/**
 * hz:fa9494ad:D14: el volumen que mide la evaluación de crédito es dinero que entró al negocio. «Pagado en línea» (el anticipo de una
 * reserva aplicado a su cuenta al llegar) lo pagó el cliente al reservar: no se cuenta otra vez, igual que el crédito de un cambio.
 */
import prisma from '@/utils/prismaClient'
import { calculateVenueAssessment } from '@/services/superadmin/creditAssessment.service'
import { WHERE_PAYMENT_IS_NOT_EXCHANGE_CREDIT } from '@/services/exchanges/exchangeMarks'
import { WHERE_PAYMENT_IS_NOT_RESERVATION_PREPAYMENT } from '@/services/reservation/reservationPrepaymentMarks'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { venue: { findUnique: jest.fn() }, payment: { findMany: jest.fn() } },
}))

const db = prisma as any

it('🔴 los cobros que mide no traen el crédito de un cambio ni «Pagado en línea»', async () => {
  db.venue.findUnique.mockResolvedValue({ id: 'venue_1', organization: { name: 'Org' } })
  // Basta la primera lectura: se corta ahí para no simular el resto de la evaluación.
  db.payment.findMany.mockRejectedValue(new Error('alto'))
  await expect(calculateVenueAssessment('venue_1')).rejects.toThrow('alto')
  expect(db.payment.findMany.mock.calls[0][0].where.AND).toEqual([
    WHERE_PAYMENT_IS_NOT_EXCHANGE_CREDIT,
    WHERE_PAYMENT_IS_NOT_RESERVATION_PREPAYMENT,
  ])
})
