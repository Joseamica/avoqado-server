/**
 * Codex R15-2: el lote toma sus candados con `bloquearLoteConOriginales` (savepoints por `$executeRaw`; la FOTOGRAFÍA de los
 * candidatos —tipo, venue y puntero— por `$queryRaw`). El doble contesta ESA consulta con las filas de `p1`/`p2` (REGULAR, del venue
 * `v1`, sin original) y `[]` a todo lo demás (mutex y revalidación sin protocolo): se stubea la FILA, no un `undefined` mudo.
 */
const fotografia = (sql: unknown, ids: string[]) =>
  Array.isArray(sql) && sql.join('?').includes('AS "original"')
    ? ids.map(id => ({ id, type: 'REGULAR', venueId: 'v1', original: null }))
    : []
const tx = {
  // Codex R12-4: bajo el mutex se revalida `cobrosDelProtocolo` — sin protocolo ⇒ [].
  $queryRaw: jest.fn(async (sql: unknown) => fotografia(sql, ['p1', 'p2'])),
  $executeRaw: jest.fn(),
  payment: { update: jest.fn() },
  venueTransaction: { update: jest.fn() },
  transactionCost: { update: jest.fn(), delete: jest.fn() },
  rateCorrectionEntry: { findFirst: jest.fn(async (): Promise<unknown> => null) },
  rateCorrectionBatch: {
    updateMany: jest.fn(async () => ({ count: 1 })),
    findUniqueOrThrow: jest.fn(async () => ({ id: 'b1', status: 'REVERSED' })),
  },
}

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    rateCorrectionBatch: { findUnique: jest.fn() },
    $transaction: jest.fn(async cb => cb(tx)),
  },
}))
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({
  __esModule: true,
  logAction: jest.fn(),
}))

import prisma from '@/utils/prismaClient'
import { logAction } from '@/services/dashboard/activity-log.service'
import { reverseRateCorrection } from '@/services/superadmin/rateCorrection/rateCorrectionReverse'

describe('reverseRateCorrection', () => {
  beforeEach(() => jest.clearAllMocks())

  it('restores before-values and marks REVERSED', async () => {
    ;(prisma.rateCorrectionBatch.findUnique as jest.Mock).mockResolvedValue({
      id: 'b1',
      venueId: 'v1',
      status: 'APPLIED',
      entries: [
        {
          paymentId: 'p1',
          beforeFeeAmount: '10',
          beforeNetAmount: '990',
          beforeFeePercentage: '0.01',
          beforeVenueTxnFee: '10',
          beforeVenueTxnNet: '990',
          beforeVenueTxnNetSettlement: '990',
          costCreated: false,
          beforeCostJson: {
            venueRate: '0.01',
            venueChargeAmount: '10',
            venueFixedFee: '0',
            providerRate: '0.005',
            providerCostAmount: '5',
            providerFixedFee: '0',
            grossProfit: '5',
            profitMargin: '0.5',
          },
        },
      ],
    })

    await reverseRateCorrection('b1', { staffId: 's1' })

    expect(tx.payment.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'p1' },
        data: expect.objectContaining({ feeAmount: 10, netAmount: 990 }),
      }),
    )
    expect(tx.transactionCost.update).toHaveBeenCalled()
    expect(tx.transactionCost.delete).not.toHaveBeenCalled()
    // El estado va en la misma transacción que los importes, y sólo si seguía aplicada.
    expect(tx.rateCorrectionBatch.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'b1', status: 'APPLIED' }, data: expect.objectContaining({ status: 'REVERSED' }) }),
    )
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'RATE_CORRECTION_REVERSED' }))
  })

  it('deletes cost rows it created', async () => {
    ;(prisma.rateCorrectionBatch.findUnique as jest.Mock).mockResolvedValue({
      id: 'b1',
      venueId: 'v1',
      status: 'APPLIED',
      entries: [
        {
          paymentId: 'p2',
          beforeFeeAmount: '0',
          beforeNetAmount: '100',
          beforeFeePercentage: '0',
          beforeVenueTxnFee: null,
          beforeVenueTxnNet: null,
          beforeVenueTxnNetSettlement: null,
          costCreated: true,
          beforeCostJson: null,
        },
      ],
    })

    await reverseRateCorrection('b1', { staffId: 's1' })

    expect(tx.transactionCost.delete).toHaveBeenCalledWith({ where: { paymentId: 'p2' } })
  })

  it('no revierte si otra corrección más nueva ya cambió alguno de sus cobros, y dice cuál revertir primero (hz:19df0a5a:D1)', async () => {
    const aplicada = new Date('2026-12-27T16:00:00Z')
    ;(prisma.rateCorrectionBatch.findUnique as jest.Mock).mockResolvedValue({
      id: 'b1',
      venueId: 'v1',
      status: 'APPLIED',
      entries: [{ paymentId: 'p1', costCreated: true, createdAt: aplicada }],
    })
    tx.rateCorrectionEntry.findFirst.mockResolvedValueOnce({ batch: { createdAt: new Date('2026-12-28T16:15:00Z') } })

    await expect(reverseRateCorrection('b1', { staffId: 's1' })).rejects.toThrow(/28\/12\/2026 10:15/)

    expect(tx.rateCorrectionEntry.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { paymentId: { in: ['p1'] }, batchId: { not: 'b1' }, createdAt: { gt: aplicada }, batch: { status: 'APPLIED' } },
      }),
    )
    expect(tx.payment.update).not.toHaveBeenCalled()
    expect(tx.transactionCost.delete).not.toHaveBeenCalled()
  })

  it('si otra reversa del mismo lote le ganó, no vuelve a escribir los importes', async () => {
    ;(prisma.rateCorrectionBatch.findUnique as jest.Mock).mockResolvedValue({
      id: 'b1',
      venueId: 'v1',
      status: 'APPLIED',
      entries: [{ paymentId: 'p1', costCreated: true, createdAt: new Date() }],
    })
    tx.rateCorrectionBatch.updateMany.mockResolvedValueOnce({ count: 0 })

    await expect(reverseRateCorrection('b1', { staffId: 's1' })).rejects.toThrow(/ya no está aplicada/)
    expect(tx.payment.update).not.toHaveBeenCalled()
    expect(tx.transactionCost.delete).not.toHaveBeenCalled()
  })

  it('throws when batch is not APPLIED', async () => {
    ;(prisma.rateCorrectionBatch.findUnique as jest.Mock).mockResolvedValue({
      id: 'b1',
      status: 'REVERSED',
      entries: [],
    })

    await expect(reverseRateCorrection('b1', { staffId: 's1' })).rejects.toThrow()
  })
})
