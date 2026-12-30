import { PaymentMethod, CardBrand, TransactionCardType } from '@prisma/client'

// Mock the heavy service before importing the module under test.
// transactionCost.service transitively imports prisma + logger which require
// a running DB and env setup — block that entire module.
// determineTransactionCardType is pure logic; we replicate its behaviour here.
jest.mock('@/services/payments/transactionCost.service', () => ({
  __esModule: true,
  determineTransactionCardType: (method: string, cardBrand: string | null, isInternational?: boolean): TransactionCardType => {
    if (isInternational) return TransactionCardType.INTERNATIONAL
    if (cardBrand === CardBrand.AMERICAN_EXPRESS) return TransactionCardType.AMEX
    if (method === PaymentMethod.DEBIT_CARD) return TransactionCardType.DEBIT
    if (method === PaymentMethod.CREDIT_CARD) return TransactionCardType.CREDIT
    return TransactionCardType.OTHER
  },
}))

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {},
}))

jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

import { recomputePaymentEconomics } from '@/services/superadmin/rateCorrection/rateCorrectionPreview'

const venuePricing = {
  debitRate: 0.02,
  creditRate: 0.055,
  amexRate: 0.04,
  internationalRate: 0.045,
  includesTax: true,
  taxRate: 0.16,
  fixedFeePerTransaction: 0,
}

describe('recomputePaymentEconomics', () => {
  it('uses amount + tip and the card-brand-derived type', () => {
    const payment: any = {
      amount: '900',
      tipAmount: '100',
      method: PaymentMethod.CREDIT_CARD,
      cardBrand: CardBrand.VISA,
      processorData: null,
    }
    const r = recomputePaymentEconomics(payment, venuePricing, null)
    expect(r.transactionType).toBe(TransactionCardType.CREDIT)
    expect(r.after.feeAmount).toBeCloseTo(1000 * 0.055, 6)
    expect(r.after.netAmount).toBeCloseTo(945, 6)
  })
  it('routes AMEX brand to the AMEX tier', () => {
    const payment: any = {
      amount: '1000',
      tipAmount: '0',
      method: PaymentMethod.CREDIT_CARD,
      cardBrand: CardBrand.AMERICAN_EXPRESS,
      processorData: null,
    }
    const r = recomputePaymentEconomics(payment, venuePricing, null)
    expect(r.transactionType).toBe(TransactionCardType.AMEX)
    expect(r.after.feeAmount).toBeCloseTo(40, 6)
  })
})

// hz:1764cda1:D3: con 3 % + $4, devolver $100 dejaba un CARGO de $1.00 (−3 + 4) en vez de regresar $7.00.
describe('reembolso: la cuota fija se regresa si fue total y no se toca si fue parcial (la regla de createRefundTransactionCost)', () => {
  const tarifa = { ...venuePricing, creditRate: 0.03, fixedFeePerTransaction: 4 }
  const costo = { ...venuePricing, creditRate: 0.02, fixedFeePerTransaction: undefined, fixedCostPerTransaction: 1 }
  const reembolso = (amount: string, tipAmount = '0', processorData: unknown = { originalPaymentId: 'cobro' }): any => ({
    type: 'REFUND',
    amount,
    tipAmount,
    method: PaymentMethod.CREDIT_CARD,
    cardBrand: CardBrand.VISA,
    processorData,
  })
  const cobrado = (total: number) => new Map([['cobro', total]])

  it('total: regresa el porcentaje y la cuota fija, del negocio y del proveedor', () => {
    const { after } = recomputePaymentEconomics(reembolso('-100'), tarifa, costo, cobrado(100))
    expect([after.venueChargeAmount, after.venueFixedFee, after.feeAmount, after.netAmount]).toEqual([-3, -4, -7, -93])
    expect([after.providerCostAmount, after.providerFixedFee, after.grossProfit]).toEqual([-2, -1, -4])
    expect(after.profitMargin).toBeCloseTo(4 / 7, 10)
  })

  it('total con propina que en flotante no suma exacto (56.90 + 5.69 = 62.59)', () => {
    expect(recomputePaymentEconomics(reembolso('-56.9', '-5.69'), tarifa, costo, cobrado(62.59)).after.venueFixedFee).toBe(-4)
  })

  it('parcial: sólo el porcentaje de lo devuelto', () => {
    const { after } = recomputePaymentEconomics(reembolso('-40'), tarifa, costo, cobrado(100))
    expect(after.venueFixedFee).toBeCloseTo(0, 10)
    expect(after.providerFixedFee).toBeCloseTo(0, 10)
    expect(after.feeAmount).toBeCloseTo(-1.2, 10)
    expect(after.netAmount).toBeCloseTo(-38.8, 10)
  })

  it('si no se sabe de qué cobro es, no se inventa que fue total', () => {
    expect(recomputePaymentEconomics(reembolso('-100', '0', null), tarifa, costo, new Map()).after.feeAmount).toBeCloseTo(-3, 10)
    expect(recomputePaymentEconomics(reembolso('-100'), tarifa, costo, new Map()).after.feeAmount).toBeCloseTo(-3, 10)
  })

  it('un cobro sigue pagando su cuota fija', () => {
    const cobro = { ...reembolso('100'), type: 'REGULAR' }
    expect(recomputePaymentEconomics(cobro, tarifa, costo, cobrado(100)).after.feeAmount).toBe(7)
  })
})
