/**
 * hz:fa9494ad:D14: el detalle de un cobro que lee el POS. El anticipo de una reserva pagado en línea no ofrece «Devolver con» ni
 * «Saldo a favor», y trae (aditivo) el motivo para que la app lo diga en vez de dejar tocar «Reembolsar». Nada se quita.
 */
import prisma from '@/utils/prismaClient'
import * as refundService from '@/services/dashboard/refund.dashboard.service'
import { getTransactionDetail, getTransactions } from '@/services/mobile/transaction.mobile.service'

jest.mock('@/services/dashboard/refund.dashboard.service', () => ({ listRefundsForPayment: jest.fn() }))

const prismaMock = prisma as any
const cobro = (over: Record<string, unknown> = {}) => ({
  id: 'pay_linea',
  amount: 880,
  tipAmount: 0,
  method: 'OTHER',
  source: 'OTHER',
  externalSource: null,
  tenderSatFormaPago: null,
  fundsFlow: 'EXTERNAL_RECORDED',
  tenderTypeId: 'tender-linea',
  tenderCountsAsCash: false,
  tenderLabel: 'Pagado en línea',
  status: 'COMPLETED',
  cardBrand: null,
  maskedPan: null,
  referenceNumber: null,
  authorizationNumber: null,
  createdAt: new Date('2026-12-09T18:00:00.000Z'),
  processorData: null,
  orderId: null,
  processedBy: null,
  order: null,
  tenderType: { systemKind: 'RESERVATION_PREPAYMENT' },
  ...over,
})

beforeEach(() => {
  jest.clearAllMocks()
  ;(refundService.listRefundsForPayment as jest.Mock).mockResolvedValue([])
})

describe('getTransactionDetail · «Pagado en línea»', () => {
  it('🔴 no deja escoger efectivo ni transferencia, no ofrece saldo a favor y dice por qué no se devuelve aquí', async () => {
    prismaMock.payment.findFirst.mockResolvedValue(cobro())
    const detalle = await getTransactionDetail('venue_1', 'pay_linea')
    expect(detalle).toMatchObject({
      canChooseRefundMethod: false,
      refundOnTerminal: false,
      refundToGiftCardBalance: false,
      storeCreditOption: { available: false },
      refundBlockedReason:
        'Este depósito se pagó en línea. Devuélvelo en el panel, desde su cita, con «Devolver depósito». Si su cuenta ya tiene otro cobro, primero reembolsa ese cobro.',
      tenderLabel: 'Pagado en línea',
      esPagadoEnLinea: true,
    })
  })

  it('el que pidió el personal manda a la cita, con «Devolver anticipo» (hz:0e9fdf20:D1)', async () => {
    prismaMock.payment.findFirst.mockResolvedValue(cobro({ processorData: { depositRequestedAt: '2026-12-24T18:00:00.000Z' } }))
    expect(await getTransactionDetail('venue_1', 'pay_linea')).toMatchObject({
      refundBlockedReason:
        'Este anticipo se pagó en línea. Devuélvelo en el panel, desde su cita, con «Devolver anticipo». Si su cuenta ya tiene otro cobro, primero reembolsa ese cobro.',
    })
  })

  it('regresión: un cobro de un medio propio del negocio no trae motivo de bloqueo', async () => {
    prismaMock.payment.findFirst.mockResolvedValue(cobro({ tenderType: { systemKind: null }, tenderLabel: 'Vale' }))
    const detalle = await getTransactionDetail('venue_1', 'pay_linea')
    expect(detalle).toMatchObject({ canChooseRefundMethod: true, refundBlockedReason: null, esPagadoEnLinea: false })
  })
})

describe('getTransactions · «Pagado en línea»', () => {
  it('🔴 sólo el anticipo de la reserva lleva la marca, para que la lista de Ventas no diga «Otro» (hz:bdaccc8f:D2)', async () => {
    prismaMock.$transaction.mockResolvedValue([
      [cobro(), cobro({ id: 'vale', tenderType: { systemKind: null } }), cobro({ id: 'efectivo', tenderType: null })],
      3,
    ])
    const r = await getTransactions('venue_1', 1, 20)
    expect(r.data.map(t => [t.id, t.esPagadoEnLinea])).toEqual([
      ['pay_linea', true],
      ['vale', false],
      ['efectivo', false],
    ])
  })
})
