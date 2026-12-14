import { OrderStatus, PaymentMethod, PaymentType, Prisma } from '@prisma/client'
import { esPendienteDeRevisionContable, isEligible } from '@/services/fiscal/autoPosting.service'
const row = (kind: string | null, type: PaymentType = PaymentType.REGULAR) => ({
  id: 'caaaaaaaaaaaaaaaaaaaaaaaa',
  amount: new Prisma.Decimal(type === 'REFUND' ? -500 : 500),
  tipAmount: new Prisma.Decimal(0),
  feeAmount: new Prisma.Decimal(0),
  method: PaymentMethod.CASH,
  type,
  createdAt: new Date(),
  merchantAccount: null,
  ecommerceMerchant: null,
  tenderType: { systemKind: kind },
  order: { status: OrderStatus.COMPLETED, orderNumber: '1', items: [] as Array<{ giftCardId: string | null }> },
})
describe('exchange credit auto posting', () => {
  it.each([PaymentType.REGULAR, PaymentType.REFUND])('excludes the EC %s row', type => {
    expect(isEligible(row('EXCHANGE_CREDIT', type))).toBe(false)
  })
  it('retains ordinary cash eligibility', () => expect(isEligible(row(null))).toBe(true))
})

// hz:fa9494ad:D14 (hallazgo #12): «Pagado en línea» no entró por la caja ni por un banco ese día. La lista del contador no tiene
// clase para él, así que tampoco cuenta como pendiente (mismo criterio que la lista); el motor lo omite (autoPosting.tarjetasDeRegalo).
describe('«Pagado en línea» y los pendientes de revisión contable', () => {
  it('🔴 ni la venta ni su reverso cuentan como pendientes: la lista del contador no los enseña', () => {
    expect(esPendienteDeRevisionContable(row('RESERVATION_PREPAYMENT'))).toBe(false)
    expect(esPendienteDeRevisionContable(row('RESERVATION_PREPAYMENT', PaymentType.REFUND))).toBe(false)
  })
  it('un cobro en efectivo tampoco', () => expect(esPendienteDeRevisionContable(row(null))).toBe(false))
})
