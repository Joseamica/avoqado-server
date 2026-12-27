/**
 * Redondeo de efectivo (Task 5): la reimpresión del POS lee el detalle móvil. Una venta de $39.92 cobrada como $40.00 trae
 * `cashRoundingAmount` 0.08 (pesos con signo) para imprimir el renglón «Redondeo»; la venta (`amount`) sigue exacta.
 */
import prisma from '@/utils/prismaClient'
import * as refundService from '@/services/dashboard/refund.dashboard.service'
import { getTransactionDetail } from '@/services/mobile/transaction.mobile.service'

jest.mock('@/services/dashboard/refund.dashboard.service', () => ({
  listRefundsForPayment: jest.fn(),
  devueltoParaElDetalle: jest.fn(async () => new Map()),
  devolucionesDeLaCompraEnTx: jest.fn(async () => []),
}))
jest.mock('@/services/exchanges/exchangeDetail', () => ({
  exchangeDetailFields: jest.fn(async () => ({ fields: {}, itemExtras: new Map() })),
}))

const prismaMock = prisma as any
const pago = (cashRoundingAmount: unknown) => ({
  id: 'pay_1',
  amount: 39.92,
  tipAmount: 0,
  cashRoundingAmount,
  method: 'CASH',
  status: 'COMPLETED',
  cardBrand: null,
  maskedPan: null,
  referenceNumber: null,
  authorizationNumber: null,
  createdAt: new Date('2026-11-27T18:00:00.000Z'),
  processedBy: null,
  orderId: null,
  order: null,
})

beforeEach(() => {
  jest.clearAllMocks()
  ;(refundService.listRefundsForPayment as jest.Mock).mockResolvedValue([])
  prismaMock.digitalReceipt.findFirst.mockResolvedValue(null)
  prismaMock.payment.findUnique.mockResolvedValue(null)
  prismaMock.orderItem.findMany.mockResolvedValue([])
  prismaMock.order.findUnique.mockResolvedValue(null)
  prismaMock.$queryRaw.mockResolvedValue([])
})

describe('getTransactionDetail · redondeo de efectivo', () => {
  it('🔴 lo pide en el select y lo devuelve en pesos con signo; la venta sigue en 39.92', async () => {
    prismaMock.payment.findFirst.mockResolvedValue(pago('0.08'))
    const detail = await getTransactionDetail('venue_1', 'pay_1')
    expect(prismaMock.payment.findFirst.mock.calls[0][0].select).toMatchObject({ cashRoundingAmount: true })
    expect(detail).toMatchObject({ amount: 39.92, cashRoundingAmount: 0.08 })
  })

  it('hacia abajo viaja negativo, y sin ajuste en 0', async () => {
    prismaMock.payment.findFirst.mockResolvedValue(pago('-0.42'))
    expect(await getTransactionDetail('venue_1', 'pay_1')).toMatchObject({ cashRoundingAmount: -0.42 })
    prismaMock.payment.findFirst.mockResolvedValue(pago(undefined))
    expect(await getTransactionDetail('venue_1', 'pay_1')).toMatchObject({ cashRoundingAmount: 0 })
  })
})
