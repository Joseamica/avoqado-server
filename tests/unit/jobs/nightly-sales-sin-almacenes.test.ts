/**
 * hz:ddfcd1d0:D5 · CEDIS fase 0 (S1): el correo nocturno de ventas no le escribe al almacén «hoy vendiste $0».
 * Se salta por la marca de almacén (`operationalRole = CEDIS`), no por «ventas apagadas» (Codex r1 #1): una tienda con las ventas
 * apagadas por otra razón sigue recibiéndolo.
 */
jest.mock('@/services/dashboard/sales-summary.dashboard.service', () => ({ getSalesSummary: jest.fn() }))
jest.mock('@/services/email.service', () => ({ __esModule: true, default: { sendSalesSummaryEmail: jest.fn() } }))

import { NightlySalesSummaryJob } from '@/jobs/nightly-sales-summary.job'
import { prismaMock } from '@tests/__helpers__/setup'

describe('correo nocturno de ventas · CEDIS fase 0', () => {
  it('🔴 la consulta de sucursales se salta los almacenes (operationalRole = CEDIS) y nada más', async () => {
    ;(prismaMock.venue.findMany as jest.Mock).mockResolvedValue([])

    await new NightlySalesSummaryJob().runNow()

    const where = (prismaMock.venue.findMany as jest.Mock).mock.calls[0][0].where
    expect(where.operationalRole).toEqual({ not: 'CEDIS' })
    expect(where).not.toHaveProperty('salesEnabled')
  })
})
