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
    { orderId: 'a', method: 'CASH', amount: new Decimal('39.92'), tipAmount: new Decimal('0'), cashRoundingAmount: new Decimal('0.08') },
    { orderId: 'b', method: 'CASH', amount: new Decimal('10.10'), tipAmount: new Decimal('0'), cashRoundingAmount: new Decimal('-0.10') },
    {
      orderId: 'c',
      method: 'CREDIT_CARD',
      amount: new Decimal('20.00'),
      tipAmount: new Decimal('0'),
      cashRoundingAmount: new Decimal('0'),
    },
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

describe('getEndOfDaySummary · «Ticket promedio» (hz:57ef22f9:D5)', () => {
  const pago = (orderId: string, amount: string, type = 'REGULAR') => ({
    orderId,
    type,
    method: 'CASH',
    amount: new Decimal(amount),
    tipAmount: new Decimal('0'),
    cashRoundingAmount: null,
  })

  it('🔴 una venta pagada en dos cobros es una sola venta; las transacciones siguen siendo 2', async () => {
    prismaMock.payment.findMany.mockResolvedValue([pago('a', '300'), pago('a', '700')])
    const r = await getEndOfDaySummary('venue-1')
    expect(prismaMock.payment.findMany.mock.calls[0][0].select).toMatchObject({ orderId: true, type: true })
    expect(r.sales).toMatchObject({ totalCents: 100000, transactionCount: 2, averageTicketCents: 100000 })
  })

  it('una devolución resta del total pero no es otra venta; un día con sólo devoluciones no tiene promedio', async () => {
    prismaMock.payment.findMany.mockResolvedValue([pago('a', '200'), pago('b', '100'), pago('b', '-100', 'REFUND')])
    expect((await getEndOfDaySummary('venue-1')).sales).toMatchObject({ totalCents: 20000, transactionCount: 3, averageTicketCents: 10000 })
    prismaMock.payment.findMany.mockResolvedValue([pago('z', '-100', 'REFUND')])
    expect((await getEndOfDaySummary('venue-1')).sales.averageTicketCents).toBe(0)
  })
})
