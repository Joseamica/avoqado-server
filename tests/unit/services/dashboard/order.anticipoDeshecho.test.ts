/**
 * hz:fa9494ad:D14 (Codex c3 #5) · el detalle y la lista de cuentas del panel con una llegada deshecha.
 *
 * «Deshacer llegada» anula el anticipo pagado en línea con un movimiento de devolución interno: ese dinero sigue en la reserva y nadie
 * lo devolvió. El panel no puede decir «Reembolsado −$300» por él (`refundState`/`refundedAmount`), igual que `find_order` del MCP;
 * el movimiento se queda en el historial de pagos. Una devolución real sigue contando.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { getOrderById, getOrders } from '@/services/dashboard/order.dashboard.service'

const VENUE = 'venue-1'
const ANTICIPO = { systemKind: 'RESERVATION_PREPAYMENT' }
const pago = (id: string, type: string, amount: number, tenderType: { systemKind: string | null } | null) => ({
  id,
  type,
  amount,
  tipAmount: 0,
  status: 'COMPLETED',
  reopenedAmount: null,
  reopenedTipAmount: null,
  processorData: null,
  createdAt: new Date('2026-12-14T18:00:00Z'),
  tenderType,
})
/** Cuenta de $300 cubierta por el anticipo, y la llegada deshecha. */
const deshecha = () => [pago('p-ant', 'REGULAR', 300, ANTICIPO), pago('p-undo', 'REFUND', -300, ANTICIPO)]

function orden(payments: unknown[]) {
  return { id: 'order-1', venueId: VENUE, orderNumber: 'ORD-1', status: 'CANCELLED', total: 300, items: [], payments, promotions: [] }
}

beforeEach(() => {
  ;(prismaMock.order.findFirst as jest.Mock).mockReset()
  ;(prismaMock.order.findMany as jest.Mock).mockReset().mockResolvedValue([])
  ;(prismaMock.order.count as jest.Mock).mockReset()
  ;(prismaMock.$queryRaw as jest.Mock).mockImplementationOnce(async () => [])
  ;(prismaMock.$transaction as jest.Mock).mockImplementation((arg: any) => (Array.isArray(arg) ? Promise.all(arg) : arg(prismaMock)))
})

afterAll(() => {
  ;(prismaMock.$transaction as jest.Mock).mockImplementation((callback: any) => callback(prismaMock))
})

describe('detalle de la cuenta (getOrderById)', () => {
  it('🔴 el reverso del anticipo no es «Reembolsado»; el movimiento sigue en el historial', async () => {
    ;(prismaMock.order.findFirst as jest.Mock).mockResolvedValue(orden(deshecha()))

    const r: any = await getOrderById(VENUE, 'order-1')

    expect(r.refundState).toBe('NONE')
    expect(r.refundedAmount).toBe(0)
    expect(r.payments.map((p: any) => p.id)).toEqual(['p-ant', 'p-undo'])
    // Pide el medio de cada pago: sin él no se distingue el reverso del anticipo de una devolución real.
    const include = (prismaMock.order.findFirst as jest.Mock).mock.calls[0][0].include
    expect(include.payments.include.tenderType).toEqual({ select: { systemKind: true } })
  })

  it('una devolución real sigue contando (regresión)', async () => {
    ;(prismaMock.order.findFirst as jest.Mock).mockResolvedValue(
      orden([pago('p-ant', 'REGULAR', 300, ANTICIPO), pago('p-cash', 'REGULAR', 580, null), pago('p-ref', 'REFUND', -580, null)]),
    )

    const r: any = await getOrderById(VENUE, 'order-1')

    expect(r.refundState).toBe('PARTIAL')
    expect(r.refundedAmount).toBe(580)
  })
})

describe('lista de cuentas (getOrders)', () => {
  it('🔴 el reverso del anticipo no marca la fila como devuelta', async () => {
    ;(prismaMock.order.findMany as jest.Mock).mockResolvedValue([orden(deshecha())])
    ;(prismaMock.order.count as jest.Mock).mockResolvedValue(1)

    const r: any = await getOrders(VENUE, 1, 20)

    expect(r.data[0]).toMatchObject({ refundState: 'NONE', refundedAmount: 0 })
    expect(r.data[0].payments).toBeUndefined()
    const include = (prismaMock.order.findMany as jest.Mock).mock.calls[0][0].include
    expect(include.payments.select.tenderType).toEqual({ select: { systemKind: true } })
  })

  it('una devolución real sigue contando (regresión)', async () => {
    ;(prismaMock.order.findMany as jest.Mock).mockResolvedValue([
      orden([pago('p-cash', 'REGULAR', 100, null), pago('p-ref', 'REFUND', -100, { systemKind: null })]),
    ])
    ;(prismaMock.order.count as jest.Mock).mockResolvedValue(1)

    const r: any = await getOrders(VENUE, 1, 20)

    expect(r.data[0]).toMatchObject({ refundState: 'FULL', refundedAmount: 100 })
  })
})
