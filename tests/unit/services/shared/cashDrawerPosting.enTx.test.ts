/**
 * D1 v9.1 · un solo escritor por caja (U1/U2): el cobro y la devolución escriben su movimiento DENTRO de la transacción que guarda el
 * pago, con el `tx` que reciben. Nunca abren otra transacción (otra conexión esperaría filas que el propio cobro ya tiene) y un error
 * NO se traga: tumba el cobro entero para que nunca quede un pago sin su movimiento.
 */
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))
import { postCashSaleToDrawerEnTx, postCashRefundToDrawerEnTx } from '@/services/shared/cashDrawerPosting'
import { prismaMock } from '../../../__helpers__/setup'

const VENUE = 'venue-1'
const venta = (over: Record<string, unknown> = {}) => ({
  venueId: VENUE,
  paymentId: 'p-1',
  caja: { tipo: 'PRINCIPAL' as const },
  method: 'CASH',
  status: 'COMPLETED',
  type: 'REGULAR',
  amount: 100,
  tipAmount: 0,
  staffId: 'staff-1',
  staffName: 'Cajero',
  orderId: 'o-1',
  ...over,
})
const devolucion = (over: Record<string, unknown> = {}) => ({
  venueId: VENUE,
  refundPaymentId: 'r-1',
  caja: { tipo: 'PRINCIPAL' as const },
  method: 'CASH',
  amount: 40,
  staffId: 'staff-1',
  staffName: 'Cajero',
  orderId: 'o-1',
  ...over,
})

describe('posting de caja dentro de la transacción del cobro (D1 v9.1)', () => {
  let tx: any
  beforeEach(() => {
    jest.clearAllMocks()
    tx = {
      cashDrawerSession: {
        findFirst: jest.fn().mockResolvedValue({ id: 's-1', openedAt: null }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      cashDrawerEvent: {
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
        findMany: jest.fn().mockResolvedValue([]),
      },
    }
    ;(prismaMock as any).$transaction = jest.fn()
    ;(prismaMock as any).cashDrawerSession = { findFirst: jest.fn(), updateMany: jest.fn() }
    ;(prismaMock as any).cashDrawerEvent = { createMany: jest.fn(), findMany: jest.fn() }
  })

  it('la venta escribe con el tx que recibe y no abre otra transacción', async () => {
    expect(await postCashSaleToDrawerEnTx(tx, venta())).toBe('POSTED')
    expect((prismaMock as any).$transaction).not.toHaveBeenCalled()
    expect((prismaMock as any).cashDrawerEvent.createMany).not.toHaveBeenCalled()
    expect(tx.cashDrawerSession.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 's-1', venueId: VENUE, status: 'OPEN' } }),
    )
    expect(tx.cashDrawerEvent.createMany).toHaveBeenCalledWith(expect.objectContaining({ skipDuplicates: true }))
  })

  it('si escribir el movimiento falla, el error sube y tumba el cobro', async () => {
    tx.cashDrawerEvent.createMany.mockRejectedValue(new Error('se cayó la base'))
    await expect(postCashSaleToDrawerEnTx(tx, venta())).rejects.toThrow('se cayó la base')
  })

  it('sin caja abierta no escribe nada y no truena', async () => {
    tx.cashDrawerSession.findFirst.mockResolvedValue(null)
    expect(await postCashSaleToDrawerEnTx(tx, venta())).toBe('NO_OPEN_DRAWER')
    expect(tx.cashDrawerEvent.createMany).not.toHaveBeenCalled()
  })

  it('la gaveta que el cobro ya decidió (exigirAbierta) se respeta dentro: esa y sólo si sigue abierta (Codex v9-plan r3 #6)', async () => {
    expect(await postCashSaleToDrawerEnTx(tx, venta({ targetSessionId: 's-A', exigirAbierta: true }))).toBe('POSTED')
    expect(tx.cashDrawerSession.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 's-A', venueId: VENUE } }))
    expect(tx.cashDrawerSession.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 's-1', venueId: VENUE, status: 'OPEN' } }),
    )
    expect((prismaMock as any).$transaction).not.toHaveBeenCalled()
  })

  it('la gaveta de la cola cerrada por el sistema sin conteo se admite dentro (S3)', async () => {
    await postCashSaleToDrawerEnTx(tx, venta({ targetSessionId: 's-A', exigirAbierta: true, admiteCerradaSinConteo: true }))
    expect(tx.cashDrawerSession.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 's-1',
          venueId: VENUE,
          OR: [{ status: 'OPEN' }, { status: 'CLOSED', actualAmount: null, closedByStaffId: null }],
        },
      }),
    )
  })

  it('reponer en una caja ya firmada (sin exigirAbierta) no va dentro del cobro', async () => {
    await expect(postCashSaleToDrawerEnTx(tx, venta({ targetSessionId: 's-A' }))).rejects.toThrow(/caja cerrada/)
  })

  it('la devolución escribe con el tx que recibe y su error también sube', async () => {
    expect(await postCashRefundToDrawerEnTx(tx, devolucion())).toBe('POSTED')
    expect((prismaMock as any).$transaction).not.toHaveBeenCalled()
    expect(tx.cashDrawerEvent.createMany).toHaveBeenCalledTimes(1)
    tx.cashDrawerEvent.createMany.mockRejectedValue(new Error('se cayó la base'))
    await expect(postCashRefundToDrawerEnTx(tx, devolucion({ refundPaymentId: 'r-2' }))).rejects.toThrow('se cayó la base')
  })
})
