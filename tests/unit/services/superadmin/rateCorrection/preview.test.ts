import { PaymentMethod, CardBrand } from '@prisma/client'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    // Codex R12-4: la partición «¿es un cobro del protocolo?» es UNA consulta SQL (`cobrosDelProtocolo`); sin protocolo ⇒ [].
    $queryRaw: jest.fn(async () => []),
    venuePaymentConfig: { findUnique: jest.fn() },
    payment: { findMany: jest.fn() },
    transactionCost: { findMany: jest.fn() },
    providerCostStructure: { findFirst: jest.fn() },
    venuePricingStructure: { findFirst: jest.fn() },
  },
}))
jest.mock('@/config/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }))

import prisma from '@/utils/prismaClient'
import { previewRateCorrection } from '@/services/superadmin/rateCorrection/rateCorrectionPreview'

const newVenueRates = {
  debitRate: 0.02,
  creditRate: 0.055,
  amexRate: 0.04,
  internationalRate: 0.045,
  includesTax: true,
  taxRate: 0.16,
  fixedFeePerTransaction: 0,
}

describe('previewRateCorrection', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(prisma.venuePaymentConfig.findUnique as jest.Mock).mockResolvedValue({
      primaryAccountId: 'ma_1',
      secondaryAccountId: null,
      tertiaryAccountId: null,
    })
    ;(prisma.venuePricingStructure.findFirst as jest.Mock).mockResolvedValue(null)
  })

  it('aggregates counts and impact without writing', async () => {
    ;(prisma.payment.findMany as jest.Mock).mockResolvedValue([
      {
        id: 'p1',
        amount: '1000',
        tipAmount: '0',
        method: PaymentMethod.CREDIT_CARD,
        cardBrand: CardBrand.VISA,
        processorData: null,
        feeAmount: '10',
      },
      {
        id: 'p2',
        amount: '1000',
        tipAmount: '0',
        method: PaymentMethod.CREDIT_CARD,
        cardBrand: CardBrand.VISA,
        processorData: null,
        feeAmount: '10',
      },
    ])
    ;(prisma.transactionCost.findMany as jest.Mock).mockResolvedValue([{ paymentId: 'p1' }])
    ;(prisma.providerCostStructure.findFirst as jest.Mock).mockResolvedValue({
      debitRate: 0.01,
      creditRate: 0.02,
      amexRate: 0.025,
      internationalRate: 0.03,
      includesTax: true,
      taxRate: 0.16,
      fixedCostPerTransaction: 0,
    })

    const r = await previewRateCorrection({ venueId: 'v1', accountType: 'PRIMARY', newVenueRates, missingCostMode: 'CREATE_COST' })

    expect(r.inScopeCount).toBe(2)
    expect(r.withCostCount).toBe(1)
    expect(r.missingCostCount).toBe(1)
    expect(r.beforeFeeTotal).toBeCloseTo(20, 6)
    expect(r.afterFeeTotal).toBeCloseTo(110, 6)
    expect(r.estimatedImpact).toBeCloseTo(90, 6)
    expect(r.negativeMarginCount).toBe(0)
    expect(r.costStructureAvailable).toBe(true)
    // assert NO write happened
    expect((prisma.payment as any).update).toBeUndefined()
  })

  it('flags costStructureAvailable=false when no provider cost structure and none provided', async () => {
    ;(prisma.payment.findMany as jest.Mock).mockResolvedValue([])
    ;(prisma.transactionCost.findMany as jest.Mock).mockResolvedValue([])
    ;(prisma.providerCostStructure.findFirst as jest.Mock).mockResolvedValue(null)
    const r = await previewRateCorrection({ venueId: 'v1', accountType: 'PRIMARY', newVenueRates, missingCostMode: 'CREATE_COST' })
    expect(r.costStructureAvailable).toBe(false)
    expect(r.inScopeCount).toBe(0)
  })

  it('uses provided newProviderRates over the active structure', async () => {
    ;(prisma.payment.findMany as jest.Mock).mockResolvedValue([
      {
        id: 'p1',
        amount: '1000',
        tipAmount: '0',
        method: PaymentMethod.CREDIT_CARD,
        cardBrand: CardBrand.VISA,
        processorData: null,
        feeAmount: '10',
      },
    ])
    ;(prisma.transactionCost.findMany as jest.Mock).mockResolvedValue([{ paymentId: 'p1' }])
    ;(prisma.providerCostStructure.findFirst as jest.Mock).mockResolvedValue(null)
    const r = await previewRateCorrection({
      venueId: 'v1',
      accountType: 'PRIMARY',
      newVenueRates,
      newProviderRates: {
        debitRate: 0.01,
        creditRate: 0.02,
        amexRate: 0.025,
        internationalRate: 0.03,
        includesTax: true,
        taxRate: 0.16,
        fixedCostPerTransaction: 0,
      },
      missingCostMode: 'FIX_PAYMENT_ONLY',
    })
    expect(r.costStructureAvailable).toBe(true) // because newProviderRates provided
    expect(r.afterFeeTotal).toBeCloseTo(55, 6)
  })

  it('un reembolso regresa su cuota fija según lo cobrado en su original, aunque el original esté fuera del rango; y no cuenta como margen negativo', async () => {
    const tarjeta = { method: PaymentMethod.CREDIT_CARD, cardBrand: CardBrand.VISA, tipAmount: '0' }
    const reembolso = (id: string, amount: string, original: string) => ({
      ...tarjeta,
      id,
      amount,
      type: 'REFUND',
      processorData: { originalPaymentId: original },
      feeAmount: '0',
    })
    ;(prisma.payment.findMany as jest.Mock)
      .mockResolvedValueOnce([reembolso('total', '-1000', 'o1'), reembolso('parcial', '-400', 'o2')])
      .mockResolvedValueOnce([
        { id: 'o1', amount: '900', tipAmount: '100' },
        { id: 'o2', amount: '1000', tipAmount: '0' },
      ])
    // Primero la partición del protocolo; luego lo devuelto de cada original (`devolucionesQueCompletan`).
    ;(prisma.$queryRaw as jest.Mock).mockResolvedValueOnce([]).mockResolvedValueOnce([
      { id: 'total', originalPaymentId: 'o1', devuelto: '1000' },
      { id: 'parcial', originalPaymentId: 'o2', devuelto: '400' },
    ])
    ;(prisma.transactionCost.findMany as jest.Mock).mockResolvedValue([])
    ;(prisma.providerCostStructure.findFirst as jest.Mock).mockResolvedValue(null)
    const r = await previewRateCorrection({
      venueId: 'v1',
      accountType: 'PRIMARY',
      newVenueRates: { ...newVenueRates, fixedFeePerTransaction: 4 },
      missingCostMode: 'FIX_PAYMENT_ONLY',
    })
    expect(r.afterFeeTotal).toBeCloseTo(-(55 + 4) - 22, 6)
    expect(r.negativeMarginCount).toBe(0)
    expect((prisma.payment.findMany as jest.Mock).mock.calls[1][0].where).toEqual({ venueId: 'v1', id: { in: ['o1', 'o2'] } })
  })

  // Codex r2 #2: el SUPERADMIN manda `null` si no pudo leer la tarifa; la vigente conserva sus $2 y lo pasado se recalculaba con $0.
  it('la cuota fija que no se mandó es la vigente, no $0', async () => {
    ;(prisma.venuePricingStructure.findFirst as jest.Mock).mockResolvedValue({ ...newVenueRates, fixedFeePerTransaction: 2 })
    ;(prisma.payment.findMany as jest.Mock).mockResolvedValue([
      {
        id: 'p1',
        amount: '1000',
        tipAmount: '0',
        method: PaymentMethod.CREDIT_CARD,
        cardBrand: CardBrand.VISA,
        processorData: null,
        feeAmount: '0',
      },
    ])
    ;(prisma.transactionCost.findMany as jest.Mock).mockResolvedValue([])
    ;(prisma.providerCostStructure.findFirst as jest.Mock).mockResolvedValue(null)
    const con = (fixedFeePerTransaction?: number | null) =>
      previewRateCorrection({
        venueId: 'v1',
        accountType: 'PRIMARY',
        newVenueRates: { ...newVenueRates, fixedFeePerTransaction },
        missingCostMode: 'FIX_PAYMENT_ONLY',
      })
    expect((await con(null)).afterFeeTotal).toBe(57)
    expect((await con(undefined)).afterFeeTotal).toBe(57)
    expect((await con(0)).afterFeeTotal).toBe(55)
  })
})
