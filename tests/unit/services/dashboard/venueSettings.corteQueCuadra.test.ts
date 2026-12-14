/**
 * hz:80ad6cb1:D1 (Codex r7 #4): «Corte que cuadra con el banco» se guarda y se registra en UNA transacción: si la bitácora falla, el
 * switch no cambia. Sin fila, el «antes» es apagado (el valor de fábrica). Junto con la conciliación de caja, también se registra.
 */

const tx = {
  venueSettings: { findUnique: jest.fn(), upsert: jest.fn() },
  activityLog: { create: jest.fn() },
  $queryRaw: jest.fn(),
}

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    venue: { findUnique: jest.fn() },
    venueSettings: { findUnique: jest.fn(), upsert: jest.fn() },
    $transaction: jest.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
  },
}))

jest.mock('@/services/access/basePlan.service', () => ({ venueHasFeatureAccess: jest.fn().mockResolvedValue(true) }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { logAction } from '@/services/dashboard/activity-log.service'
import { updateVenueSettings } from '@/services/dashboard/venueSettings.dashboard.service'

const db = prisma as any

describe('updateVenueSettings · corteQueCuadraEnabled', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    db.venue.findUnique.mockResolvedValue({ id: 'venue-1' })
    tx.venueSettings.upsert.mockResolvedValue({ id: 'settings-1', venueId: 'venue-1', corteQueCuadraEnabled: true })
    tx.activityLog.create.mockResolvedValue({ id: 'audit-1' })
  })

  it('P1 sin fila: guarda y registra «de apagado a prendido» con la procedencia, en la misma transacción', async () => {
    tx.venueSettings.findUnique.mockResolvedValue(null)

    await updateVenueSettings('venue-1', { corteQueCuadraEnabled: true }, 'staff-1', { source: 'customer-mcp' })

    expect(db.venueSettings.upsert).not.toHaveBeenCalled()
    expect(tx.venueSettings.upsert.mock.calls[0][0].create.corteQueCuadraEnabled).toBe(true)
    expect(tx.activityLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        staffId: 'staff-1',
        action: 'SETTINGS_UPDATED',
        data: {
          updatedFields: ['corteQueCuadraEnabled'],
          changes: { corteQueCuadraEnabled: { from: false, to: true } },
          source: 'customer-mcp',
        },
      }),
    })
    expect(logAction).not.toHaveBeenCalled()
  })

  it('P1 si la bitácora falla, el guardado falla con ella (no queda un switch cambiado sin registro)', async () => {
    tx.venueSettings.findUnique.mockResolvedValue({ corteQueCuadraEnabled: false })
    tx.activityLog.create.mockRejectedValue(new Error('bitácora caída'))

    await expect(updateVenueSettings('venue-1', { corteQueCuadraEnabled: true }, 'staff-1')).rejects.toThrow('bitácora caída')
  })

  it('P1 junto con la conciliación de caja, el switch también queda registrado', async () => {
    tx.venueSettings.findUnique.mockResolvedValue({ id: 'settings-1', cashReconciliationEnabled: false, corteQueCuadraEnabled: false })

    await updateVenueSettings('venue-1', { cashReconciliationEnabled: true, corteQueCuadraEnabled: true } as any, 'staff-1')

    expect(tx.venueSettings.findUnique).toHaveBeenCalledWith({
      where: { venueId: 'venue-1' },
      select: { id: true, cashReconciliationEnabled: true, corteQueCuadraEnabled: true },
    })
    // r8 #5: toma el MISMO candado que el guardado solo, así los dos leen su «antes» en fila y la bitácora no dice un cambio falso.
    const candados = tx.$queryRaw.mock.calls.map((c: any[]) => Prisma.sql(c[0], ...c.slice(1)))
    expect(candados.some((q: any) => q.sql.includes('pg_advisory_xact_lock') && q.values.includes('redondeo-de-efectivo:venue-1'))).toBe(
      true,
    )
    expect(tx.activityLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'SETTINGS_UPDATED',
        data: { updatedFields: ['corteQueCuadraEnabled'], changes: { corteQueCuadraEnabled: { from: false, to: true } } },
      }),
    })
  })
})
