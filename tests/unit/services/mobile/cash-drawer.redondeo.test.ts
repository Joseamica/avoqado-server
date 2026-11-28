/**
 * 🔴 DINERO — Redondeo de efectivo (Task 4): el POS adopta la copia del SERVIDOR de cada venta en efectivo. Si el evento no trae su
 * ajuste, el POS pierde el desglose y su corte enseña $40.00 de «ventas» por una venta de $39.92. Cada evento viaja con
 * `cashRoundingAmount` (pesos con signo) y la sesión con `cashRoundingCents` (la suma de SUS eventos, nunca por negocio y hora).
 */
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))

import { Decimal } from '@prisma/client/runtime/library'
import { getCurrentSession } from '@/services/mobile/cash-drawer.mobile.service'
import { prismaMock } from '../../../__helpers__/setup'

const VENUE = 'venue-1'
const evento = (id: string, type: string, amount: string, cashRoundingAmount: string | undefined, localId: string | null = null) => ({
  id,
  sessionId: 'session-1',
  type,
  amount: new Decimal(amount),
  ...(cashRoundingAmount === undefined ? {} : { cashRoundingAmount: new Decimal(cashRoundingAmount) }),
  note: null,
  staffId: 'staff-1',
  staffName: 'Cajero',
  orderId: null,
  localId,
  createdAt: new Date('2026-11-27T18:00:00.000Z'),
})
const sesion = (events: unknown[]) => ({
  id: 'session-1',
  venueId: VENUE,
  deviceName: 'Caja',
  status: 'OPEN',
  openedByStaffId: 'staff-1',
  openedByName: 'Cajero',
  openedAt: new Date('2026-11-27T15:00:00.000Z'),
  startingAmount: new Decimal('500'),
  closedByStaffId: null,
  closedByName: null,
  closedAt: null,
  actualAmount: null,
  overShort: null,
  closingNote: null,
  events,
})

const deber = (events: unknown[]) => {
  ;(prismaMock as any).cashDrawerSession = { findFirst: jest.fn().mockResolvedValue(sesion(events)) }
  ;(prismaMock as any).payment = { findMany: jest.fn().mockResolvedValue([]) }
}

describe('cajón al POS · redondeo de efectivo', () => {
  beforeEach(() => jest.clearAllMocks())

  it('🔴 la venta de $39.92 cobrada como $40.00 viaja con su ajuste: el POS separa la venta del redondeo', async () => {
    deber([
      evento('e-open', 'OPEN', '500', '0'),
      evento('e-venta', 'CASH_SALE', '40.00', '0.08', 'srv-cash-sale:pay-1'),
      evento('e-abajo', 'CASH_SALE', '39.50', '-0.42', 'srv-cash-sale:pay-2'),
      evento('e-entrada', 'PAY_IN', '100', '0'),
    ])
    const s: any = await getCurrentSession(VENUE, true)
    const porId = Object.fromEntries(s.events.map((e: any) => [e.id, e]))
    expect(porId['e-venta']).toMatchObject({ amount: 40, cashRoundingAmount: 0.08 })
    expect(porId['e-abajo']).toMatchObject({ amount: 39.5, cashRoundingAmount: -0.42 })
    expect(porId['e-entrada'].cashRoundingAmount).toBe(0)
    expect(s.cashRoundingCents).toBe(-34)
    // El esperado sigue siendo el efectivo físico: fondo + lo que entró.
    expect(s.expectedAmount).toBe(679.5)
  })

  it('eventos de antes (sin el campo): ajuste 0, la sesión dice 0', async () => {
    deber([evento('e-venta', 'CASH_SALE', '39.92', undefined)])
    const s: any = await getCurrentSession(VENUE, false)
    expect(s.events[0].cashRoundingAmount).toBe(0)
    expect(s.cashRoundingCents).toBe(0)
  })
})
