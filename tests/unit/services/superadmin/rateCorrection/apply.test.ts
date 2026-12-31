import { PaymentMethod, CardBrand } from '@prisma/client'

/**
 * Codex R15-2: el lote toma sus candados con `bloquearLoteConOriginales` (savepoints por `$executeRaw`; la FOTOGRAFÍA de los
 * candidatos —tipo, venue y puntero— por `$queryRaw`). El doble contesta ESA consulta con las filas de `p1` (REGULAR, del venue
 * `v1`, sin original) y `[]` a todo lo demás (mutex y revalidación sin protocolo): se stubea la FILA, no un `undefined` mudo.
 */
const fotografia = (sql: unknown, ids: string[]) =>
  Array.isArray(sql) && sql.join('?').includes('AS "original"')
    ? ids.map(id => ({ id, type: 'REGULAR', venueId: 'v1', original: null }))
    : []
const tx = {
  // Codex R12-4: bajo el mutex (`bloquearPayments`) se revalida `cobrosDelProtocolo` — sin protocolo ⇒ [].
  $queryRaw: jest.fn(async (sql: unknown) => fotografia(sql, ['p1'])),
  $executeRaw: jest.fn(),
  payment: { update: jest.fn() },
  venueTransaction: { update: jest.fn() },
  transactionCost: { update: jest.fn(), createMany: jest.fn((_: { data: Array<Record<string, unknown>> }) => undefined) },
  rateCorrectionEntry: { createMany: jest.fn() },
  rateCorrectionBatch: { update: jest.fn(), groupBy: jest.fn() },
}
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    $queryRaw: jest.fn(async () => []),
    venuePaymentConfig: { findUnique: jest.fn() },
    payment: { findMany: jest.fn() },
    transactionCost: { findMany: jest.fn() },
    venueTransaction: { findMany: jest.fn() },
    providerCostStructure: { findFirst: jest.fn(), updateMany: jest.fn(), create: jest.fn() },
    venuePricingStructure: { findFirst: jest.fn() },
    merchantAccount: { findUniqueOrThrow: jest.fn() },
    rateCorrectionBatch: { create: jest.fn(), updateMany: jest.fn(), groupBy: jest.fn() },
    $transaction: jest.fn(async cb => (Array.isArray(cb) ? Promise.all(cb) : cb(tx))),
  },
}))
jest.mock('@/config/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }))
jest.mock('@/services/superadmin/venuePricing.service', () => ({
  __esModule: true,
  getActivePricingStructure: jest.fn(),
  updateVenuePricingStructure: jest.fn(),
  createVenuePricingStructure: jest.fn(),
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ __esModule: true, logAction: jest.fn() }))

import prisma from '@/utils/prismaClient'
import { logAction } from '@/services/dashboard/activity-log.service'
import {
  getActivePricingStructure,
  updateVenuePricingStructure,
  createVenuePricingStructure,
} from '@/services/superadmin/venuePricing.service'
import { applyRateCorrection } from '@/services/superadmin/rateCorrection/rateCorrectionApply'

const newVenueRates = {
  debitRate: 0.02,
  creditRate: 0.055,
  amexRate: 0.04,
  internationalRate: 0.045,
  includesTax: true,
  taxRate: 0.16,
  fixedFeePerTransaction: 0,
}
const activeVenue = { id: 'vps_1', ...newVenueRates }
const activeProvider = {
  id: 'pcs_1',
  debitRate: 0.01,
  creditRate: 0.02,
  amexRate: 0.025,
  internationalRate: 0.03,
  includesTax: true,
  taxRate: 0.16,
  fixedCostPerTransaction: 0,
}

describe('applyRateCorrection', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(prisma.venuePaymentConfig.findUnique as jest.Mock).mockResolvedValue({
      primaryAccountId: 'ma_1',
      secondaryAccountId: null,
      tertiaryAccountId: null,
    })
    ;(prisma.venuePricingStructure.findFirst as jest.Mock).mockResolvedValue(activeVenue)
    ;(prisma.providerCostStructure.findFirst as jest.Mock).mockResolvedValue(activeProvider)
    ;(getActivePricingStructure as jest.Mock).mockResolvedValue(activeVenue)
    ;(prisma.rateCorrectionBatch.create as jest.Mock).mockResolvedValue({ id: 'b1' })
    tx.rateCorrectionBatch.update.mockResolvedValue({ id: 'b1', status: 'APPLIED', paymentCount: 1 })
    ;[prisma, tx].forEach(db => (db.rateCorrectionBatch.groupBy as jest.Mock).mockResolvedValue([]))
    ;(prisma.payment.findMany as jest.Mock).mockResolvedValue([
      {
        id: 'p1',
        amount: '1000',
        tipAmount: '0',
        method: PaymentMethod.CREDIT_CARD,
        cardBrand: CardBrand.VISA,
        processorData: null,
        feeAmount: '10',
        netAmount: '990',
        feePercentage: '0.01',
      },
    ])
    ;(prisma.transactionCost.findMany as jest.Mock).mockResolvedValue([{ paymentId: 'p1', venueRate: '0.01' }])
    ;(prisma.venueTransaction.findMany as jest.Mock).mockResolvedValue([
      { paymentId: 'p1', feeAmount: '10', netAmount: '990', netSettlementAmount: '990' },
    ])
  })

  it('si el costo deja de regir entre la vista previa y el guardado, se rechaza sin tocar nada (no se reescribe en $0)', async () => {
    ;(prisma.providerCostStructure.findFirst as jest.Mock).mockResolvedValueOnce(activeProvider).mockResolvedValue(null)
    await expect(
      applyRateCorrection({ venueId: 'v1', accountType: 'PRIMARY', newVenueRates, missingCostMode: 'FIX_PAYMENT_ONLY' }, { staffId: 's1' }),
    ).rejects.toThrow(/no tiene un costo de proveedor vigente hoy/)
    expect(updateVenuePricingStructure).not.toHaveBeenCalled()
    expect(prisma.rateCorrectionBatch.create).not.toHaveBeenCalled()
  })

  it('sin cuota fija en la petición, lo pasado se recalcula con la que sigue vigente (no con $0)', async () => {
    ;(getActivePricingStructure as jest.Mock).mockResolvedValue({ ...activeVenue, fixedFeePerTransaction: 2 })
    await applyRateCorrection(
      {
        venueId: 'v1',
        accountType: 'PRIMARY',
        newVenueRates: { ...newVenueRates, fixedFeePerTransaction: null },
        missingCostMode: 'FIX_PAYMENT_ONLY',
      },
      { staffId: 's1' },
    )
    expect((updateVenuePricingStructure as jest.Mock).mock.calls[0][1].fixedFeePerTransaction).toBeUndefined()
    expect(tx.payment.update.mock.calls[0][0].data.feeAmount).toBe(57)
  })

  it('applies, writes 3 tables, records entry, logs, marks APPLIED', async () => {
    const batch = await applyRateCorrection(
      { venueId: 'v1', accountType: 'PRIMARY', newVenueRates, missingCostMode: 'FIX_PAYMENT_ONLY' },
      { staffId: 's1' },
    )
    expect(prisma.rateCorrectionBatch.create).toHaveBeenCalled()
    expect(tx.payment.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'p1' },
        data: expect.objectContaining({ feeAmount: expect.any(Number), netAmount: expect.any(Number), feePercentage: expect.any(Number) }),
      }),
    )
    expect(tx.venueTransaction.update).toHaveBeenCalled()
    expect(tx.transactionCost.update).toHaveBeenCalled()
    expect(tx.rateCorrectionEntry.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.arrayContaining([expect.objectContaining({ beforeFeeAmount: 10, afterFeeAmount: 55 })]),
      }),
    )
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'RATE_CORRECTION_APPLIED', entityId: 'b1' }))
    // En la misma transacción que los cobros: un corte no deja cobros corregidos sin su lote aplicado.
    expect(tx.rateCorrectionBatch.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'APPLIED' }) }),
    )
    expect(batch).toBeDefined()
    // Regression guard for the create-vs-update branch below: when an active
    // structure already exists, this must UPDATE it, never CREATE a second one.
    expect(updateVenuePricingStructure).toHaveBeenCalledWith('vps_1', expect.objectContaining({ debitRate: 0.02 }))
    expect(createVenuePricingStructure).not.toHaveBeenCalled()
  })

  it('si otra corrección terminó mientras se calculaba ésta, no escribe ningún cobro y el lote queda FAILED', async () => {
    tx.rateCorrectionBatch.groupBy.mockResolvedValue([{ status: 'APPLIED', _count: 1 }])

    await expect(
      applyRateCorrection({ venueId: 'v1', accountType: 'PRIMARY', newVenueRates, missingCostMode: 'FIX_PAYMENT_ONLY' }, { staffId: 's1' }),
    ).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/Otra corrección .*vuelve a aplicarla/) })

    expect(tx.rateCorrectionEntry.createMany).not.toHaveBeenCalled()
    expect(tx.payment.update).not.toHaveBeenCalled()
    expect(prisma.rateCorrectionBatch.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'b1', status: 'PENDING' }, data: expect.objectContaining({ status: 'FAILED' }) }),
    )
  })

  it('creates a new VenuePricingStructure when none exists yet (first-time retroactive correction on an unpriced venue)', async () => {
    // Alba Outlet de Muebles scenario (2026-07-06): a venue+accountType that never had
    // pricing configured. Preview and apply read the same thing: getActivePricingStructure.
    ;(getActivePricingStructure as jest.Mock).mockResolvedValue(null)
    ;(createVenuePricingStructure as jest.Mock).mockResolvedValue({ id: 'vps_nueva' })

    await applyRateCorrection(
      { venueId: 'v1', accountType: 'PRIMARY', newVenueRates, missingCostMode: 'FIX_PAYMENT_ONLY' },
      { staffId: 's1' },
    )

    expect(createVenuePricingStructure).toHaveBeenCalledWith(
      expect.objectContaining({
        venueId: 'v1',
        accountType: 'PRIMARY',
        effectiveFrom: expect.any(Date),
        debitRate: 0.02,
        creditRate: 0.055,
        amexRate: 0.04,
        internationalRate: 0.045,
      }),
    )
    expect(updateVenuePricingStructure).not.toHaveBeenCalled()
  })

  describe('de qué costo y de qué tarifa salió el costo que crea (hz:19df0a5a:D2)', () => {
    const newProviderRates = { ...newVenueRates, creditRate: 0.03, fixedCostPerTransaction: 0 }
    const crear = (rates: Partial<Parameters<typeof applyRateCorrection>[0]>) =>
      applyRateCorrection({ venueId: 'v1', accountType: 'PRIMARY', missingCostMode: 'CREATE_COST', ...rates }, { staffId: 's1' })
    const creado = () => tx.transactionCost.createMany.mock.calls[0][0].data[0]
    beforeEach(() => {
      ;(prisma.transactionCost.findMany as jest.Mock).mockResolvedValue([])
      ;(prisma.merchantAccount.findUniqueOrThrow as jest.Mock).mockResolvedValue({ providerId: 'prov_1' })
      ;(prisma.providerCostStructure.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
      ;(prisma.providerCostStructure.create as jest.Mock).mockResolvedValue({ id: 'pcs_nuevo' })
      ;(createVenuePricingStructure as jest.Mock).mockResolvedValue({ id: 'vps_nueva' })
    })

    it('con costo nuevo apunta al nuevo, no al que acaba de apagar', async () => {
      await crear({ newVenueRates, newProviderRates })
      expect(creado()).toMatchObject({ paymentId: 'p1', providerCostStructureId: 'pcs_nuevo', venuePricingStructureId: 'vps_1' })
    })

    it('si la tarifa se crea en ese momento, apunta a ella', async () => {
      ;(getActivePricingStructure as jest.Mock).mockResolvedValue(null)
      await crear({ newVenueRates, newProviderRates })
      expect(creado()).toMatchObject({ providerCostStructureId: 'pcs_nuevo', venuePricingStructureId: 'vps_nueva' })
    })

    it('sin costo ni tarifa nuevos apunta a los que rigen', async () => {
      await crear({})
      expect(creado()).toMatchObject({ providerCostStructureId: 'pcs_1', venuePricingStructureId: 'vps_1' })
    })
  })

  it('rejects scopes over 500 payments', async () => {
    ;(prisma.payment.findMany as jest.Mock).mockResolvedValue(
      Array.from({ length: 501 }, (_, i) => ({
        id: `p${i}`,
        amount: '1',
        tipAmount: '0',
        method: PaymentMethod.CREDIT_CARD,
        cardBrand: CardBrand.VISA,
        processorData: null,
        feeAmount: '0',
        netAmount: '1',
        feePercentage: '0',
      })),
    )
    ;(prisma.transactionCost.findMany as jest.Mock).mockResolvedValue([])
    await expect(
      applyRateCorrection({ venueId: 'v1', accountType: 'PRIMARY', newVenueRates, missingCostMode: 'FIX_PAYMENT_ONLY' }, { staffId: 's1' }),
    ).rejects.toThrow(/500/)
  })

  it('rejects CREATE_COST when no provider cost structure', async () => {
    ;(prisma.providerCostStructure.findFirst as jest.Mock).mockResolvedValue(null)
    await expect(
      applyRateCorrection({ venueId: 'v1', accountType: 'PRIMARY', newVenueRates, missingCostMode: 'CREATE_COST' }, { staffId: 's1' }),
    ).rejects.toThrow()
  })
})
