/**
 * S3 (hz:ca384958:D3, r8 #2): antes de cancelar una venta con combo sin pagar, toda puerta (la caja, el panel, la limpieza) cruza la
 * comprobación de Cobro simple (`aprobacionPorRegistrarDeLaOrdenEnTx`). Con una solicitud que no es «no se cobró» o que está ocupada:
 * el 409 de siempre con su requestId. Una venta sin combo no la cruza.
 */
import { Prisma } from '@prisma/client'
import { assertOrderCancellableUnderLock } from '@/services/shared/orderCancelGuard'
import { prismaMock } from '../../../__helpers__/setup'

const aprobacion = jest.fn()
jest.mock('@/services/terminal-payment.service', () => ({
  terminalPaymentService: { findChargeBlockingOrderCancel: jest.fn().mockResolvedValue(null) },
  aprobacionPorRegistrarDeLaOrdenEnTx: (...a: unknown[]) => aprobacion(...a),
}))
const conCombo = jest.fn()
jest.mock('@/services/wallet/ventaConCombo', () => ({
  ...jest.requireActual('@/services/wallet/ventaConCombo'),
  ventaConComboSinPagarEnTx: (...a: unknown[]) => conCombo(...a),
}))

const input = { venueId: 'v1', orderId: 'o1' }
const orden = {
  id: 'o1',
  source: 'TPV',
  posRawData: null,
  paymentStatus: 'PENDING',
  status: 'PENDING',
  version: 1,
  tableId: null,
  paidAmount: new Prisma.Decimal(0),
  tipAmount: new Prisma.Decimal(0),
}

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.$queryRaw.mockResolvedValue([{ id: 'o1' }])
  prismaMock.order.findUnique.mockResolvedValue(orden as any)
  prismaMock.onlineOrder.findFirst.mockResolvedValue(null)
})

describe('cancelar una venta con combo: la comprobación de Cobro simple', () => {
  it('con una solicitud por registrar: 409 ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE con su requestId', async () => {
    conCombo.mockResolvedValue(true)
    aprobacion.mockResolvedValue({ requestId: 'req-1', ocupada: false })
    await expect(assertOrderCancellableUnderLock(prismaMock, input)).rejects.toMatchObject({
      statusCode: 409,
      code: 'ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE',
      details: { requestId: 'req-1' },
    })
    expect(aprobacion).toHaveBeenCalledWith(prismaMock, input)
  })

  it('con la solicitud ocupada (la terminal la está registrando): el mismo 409', async () => {
    conCombo.mockResolvedValue(true)
    aprobacion.mockResolvedValue({ requestId: 'req-2', ocupada: true })
    await expect(assertOrderCancellableUnderLock(prismaMock, input)).rejects.toMatchObject({
      code: 'ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE',
      details: { requestId: 'req-2' },
    })
  })

  it('sin nada por registrar: se cancela', async () => {
    conCombo.mockResolvedValue(true)
    aprobacion.mockResolvedValue(null)
    await expect(assertOrderCancellableUnderLock(prismaMock, input)).resolves.toMatchObject({ id: 'o1' })
  })

  it('una venta sin combo se cancela como hoy: no cruza la comprobación (regresión)', async () => {
    conCombo.mockResolvedValue(false)
    await expect(assertOrderCancellableUnderLock(prismaMock, input)).resolves.toMatchObject({ id: 'o1' })
    expect(aprobacion).not.toHaveBeenCalled()
  })
})
