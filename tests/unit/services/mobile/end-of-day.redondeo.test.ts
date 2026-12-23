/**
 * Redondeo de efectivo (Task 5): «Cierre del día» del POS. Las ventas por método siguen exactas (39.92) y el redondeo viaja aparte
 * como `cashRounding` (pesos con signo), sólo a quien puede ver el esperado de la caja (conteo ciego): con él y las ventas en
 * efectivo se reconstruye lo que debe haber en el cajón.
 */
import { Decimal } from '@prisma/client/runtime/library'
import prisma from '@/utils/prismaClient'
import { getEndOfDaySummary } from '@/services/mobile/end-of-day.mobile.service'

const prismaMock = prisma as any

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' })
  prismaMock.payment.findMany.mockResolvedValue([
    { method: 'CASH', amount: new Decimal('39.92'), tipAmount: new Decimal('0'), cashRoundingAmount: new Decimal('0.08') },
    { method: 'CASH', amount: new Decimal('10.10'), tipAmount: new Decimal('0'), cashRoundingAmount: new Decimal('-0.10') },
    { method: 'CREDIT_CARD', amount: new Decimal('20.00'), tipAmount: new Decimal('0'), cashRoundingAmount: new Decimal('0') },
  ])
  prismaMock.order.findMany.mockResolvedValue([])
  prismaMock.cashDrawerSession.findMany.mockResolvedValue([])
  prismaMock.timeEntry.findMany.mockResolvedValue([])
})

describe('getEndOfDaySummary · redondeo de efectivo', () => {
  it('🔴 con el permiso de ver el esperado: cashRounding en pesos con signo; las ventas por método siguen exactas', async () => {
    const r: any = await getEndOfDaySummary('venue-1', undefined, true)
    expect(prismaMock.payment.findMany.mock.calls[0][0].select).toMatchObject({ cashRoundingAmount: true })
    expect(r.cashRounding).toBe(-0.02)
    expect(r.sales.tenders).toEqual([
      { method: 'CASH', totalCents: 5002 },
      { method: 'CREDIT_CARD', totalCents: 2000 },
    ])
    expect(r.sales.totalCents).toBe(7002)
  })

  it('🔴 sin el permiso no viaja (conteo ciego); el resto del cierre no cambia', async () => {
    const r: any = await getEndOfDaySummary('venue-1')
    expect(r).not.toHaveProperty('cashRounding')
    expect(r.sales.totalCents).toBe(7002)
  })
})
