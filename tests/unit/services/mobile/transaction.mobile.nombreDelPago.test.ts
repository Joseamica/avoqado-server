/**
 * hz:9509ef76:D6: «Ventas» del POS decía «Otro» en lo pagado con Rappi, Uber, «Vales» o la terminal de otro. La lista y el detalle
 * mandan el nombre con la misma regla que la cuenta y el recibo (`nombreDelPago`). Aditivo: `method` no cambia.
 */
import prisma from '@/utils/prismaClient'
import * as refundService from '@/services/dashboard/refund.dashboard.service'
import { getTransactionDetail, getTransactions } from '@/services/mobile/transaction.mobile.service'

jest.mock('@/services/dashboard/refund.dashboard.service', () => ({
  listRefundsForPayment: jest.fn(),
  devueltoParaElDetalle: jest.fn(async () => new Map()),
  devolucionesDeLaCuentaEnTx: jest.fn(async () => []),
}))

const prismaMock = prisma as any
const cobro = (over: Record<string, unknown> = {}) => ({
  id: 'pay_1',
  amount: 99,
  tipAmount: 0,
  method: 'OTHER',
  source: 'OTHER',
  externalSource: null,
  tenderSatFormaPago: null,
  fundsFlow: 'EXTERNAL_RECORDED',
  tenderTypeId: null,
  tenderCountsAsCash: null,
  tenderLabel: null,
  status: 'COMPLETED',
  cardBrand: null,
  maskedPan: null,
  referenceNumber: null,
  authorizationNumber: null,
  createdAt: new Date('2026-12-16T18:00:00.000Z'),
  processorData: null,
  orderId: null,
  processedBy: null,
  order: null,
  tenderType: null,
  ...over,
})

const casos: [string, Record<string, unknown>, string | null][] = [
  ['Rappi', { externalSource: 'RAPPI' }, 'Rappi'],
  ['Uber Eats', { externalSource: 'UBER_EATS' }, 'Uber Eats'],
  ['una forma del negocio', { tenderLabel: 'Vales' }, 'Vales'],
  ['la tarjeta de otra terminal', { externalSource: 'Tarjeta (terminal externa)' }, 'Tarjeta (otra terminal)'],
  ['un texto interno no sale', { externalSource: 'Conciliación turno noche' }, null],
  ['efectivo', { method: 'CASH' }, null],
  ['tarjeta', { method: 'CREDIT_CARD', cardBrand: 'VISA' }, null],
]

beforeEach(() => {
  jest.clearAllMocks()
  ;(refundService.listRefundsForPayment as jest.Mock).mockResolvedValue([])
})

it.each(casos)('🔴 lista y detalle nombran igual: %s', async (_, datos, nombre) => {
  const pago = cobro(datos)
  prismaMock.$transaction.mockResolvedValue([[pago], 1])
  prismaMock.payment.findFirst.mockResolvedValue(pago)

  expect((await getTransactions('venue_1', 1, 20)).data[0]).toMatchObject({ method: pago.method, tenderLabel: nombre })
  expect(await getTransactionDetail('venue_1', 'pay_1')).toMatchObject({ method: pago.method, tenderLabel: nombre })
})

it('🔴 hz:801a9cf9:D6: el reembolso de un pedido de app se llama como su venta, no «Otro»', async () => {
  const pago = cobro({ type: 'REFUND', amount: -99, source: 'DELIVERY_PLATFORM', processorData: { originalPaymentId: 'pay_0' } })
  prismaMock.$transaction.mockResolvedValue([[pago], 1])
  prismaMock.payment.findFirst.mockResolvedValue(pago)
  prismaMock.$queryRaw.mockResolvedValue([{ id: 'pay_1', tenderLabel: null, externalSource: 'UBER_EATS', formaDePago: 'Uber Eats' }])

  const esperado = { amount: -99, method: 'OTHER', tenderLabel: 'Uber Eats' }
  expect((await getTransactions('venue_1', 1, 20)).data[0]).toMatchObject(esperado)
  expect(await getTransactionDetail('venue_1', 'pay_1')).toMatchObject(esperado)
})

it('la lista le pide a la base lo que el nombre necesita', async () => {
  prismaMock.$transaction.mockResolvedValue([[], 0])
  await getTransactions('venue_1', 1, 20)
  expect(prismaMock.payment.findMany.mock.calls[0][0].select).toMatchObject({ type: true, tenderLabel: true, externalSource: true })
})
