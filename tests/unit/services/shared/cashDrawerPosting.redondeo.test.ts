/**
 * Redondeo de efectivo (Task 3): el CASH_SALE suma venta + propina + `r` y guarda `r` aparte en el evento. Si `r` dejaría el cajón
 * bajo cero (recorte por sobrepago), se topa en 0 y el evento guarda el `r` efectivo.
 */
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))

import { postCashSaleToDrawer } from '@/services/shared/cashDrawerPosting'
import { prismaMock } from '../../../__helpers__/setup'

const pago = (over: Record<string, unknown> = {}) => ({
  venueId: 'venue-1',
  paymentId: 'payment-1',
  caja: { tipo: 'PRINCIPAL' as const },
  method: 'CASH',
  status: 'COMPLETED',
  type: 'REGULAR',
  amount: 39.92,
  tipAmount: 0,
  staffId: 'staff-1',
  staffName: 'Cajero',
  orderId: 'order-1',
  ...over,
})

const filaDeVenta = () => (prismaMock as any).cashDrawerEvent.createMany.mock.calls[0]?.[0]?.data?.find((d: any) => d.type === 'CASH_SALE')

describe('postCashSaleToDrawer · redondeo de efectivo', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(prismaMock as any).cashDrawerSession = {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      update: jest.fn().mockResolvedValue({}),
      findFirst: jest.fn().mockResolvedValue({ id: 'session-1' }),
      findMany: jest.fn().mockResolvedValue([]),
    }
    ;(prismaMock as any).cashDrawerEvent = {
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
      findFirst: jest.fn().mockResolvedValue(null),
    }
  })

  it('$39.92 con +$0.08 ⇒ CASH_SALE de $40.00 con el ajuste aparte', async () => {
    await expect(postCashSaleToDrawer(pago({ cashRoundingAmount: 0.08 }))).resolves.toBe('POSTED')
    expect(Number(filaDeVenta().amount)).toBe(40)
    expect(Number(filaDeVenta().cashRoundingAmount)).toBe(0.08)
  })

  it('venta $0.10 + propina $5.29 con −$0.39 ⇒ $5.00', async () => {
    await postCashSaleToDrawer(pago({ amount: 0.1, tipAmount: 5.29, cashRoundingAmount: -0.39 }))
    expect(Number(filaDeVenta().amount)).toBe(5)
    expect(Number(filaDeVenta().cashRoundingAmount)).toBe(-0.39)
  })

  it('sin ajuste (app vieja, tarjeta…) ⇒ como hoy, con 0 en el evento', async () => {
    await postCashSaleToDrawer(pago())
    expect(Number(filaDeVenta().amount)).toBe(39.92)
    expect(Number(filaDeVenta().cashRoundingAmount)).toBe(0)
  })

  it('un ajuste que dejaría el cajón bajo cero se topa en 0: no hay movimiento', async () => {
    await expect(postCashSaleToDrawer(pago({ amount: 0.2, cashRoundingAmount: -0.42 }))).resolves.toBe('NOT_DRAWER_CASH')
    expect((prismaMock as any).cashDrawerEvent.createMany).not.toHaveBeenCalled()
  })
})
