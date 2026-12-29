/** hz:f0195707:D1: calificar el referido de una venta ya pagada es un extra de la captura; si falla, la captura contesta igual. */
import { captureReferral } from '@/services/referrals/referralCapture.service'
import { onOrderPaid } from '@/services/referrals/referralQualification.service'
import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'

jest.mock('@/services/referrals/referralQualification.service', () => ({ onOrderPaid: jest.fn() }))
jest.mock('@/services/customer/fichaVigente', () => ({
  candadoDeFichaEnTx: async (_tx: unknown, _venueId: string, id: string) => ({ id, estado: 'VIGENTE' }),
}))
jest.mock('@/utils/serializableRetry', () => ({
  ...jest.requireActual('@/utils/serializableRetry'),
  withDeadlockRetry: (fn: (tx: unknown) => unknown) => fn(jest.requireMock('@/utils/prismaClient').default),
}))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    referralProgramConfig: { findUnique: jest.fn() },
    customer: { findFirst: jest.fn() },
    referral: { create: jest.fn(), updateMany: jest.fn(), count: jest.fn() },
    staffVenue: { findFirst: jest.fn() },
    order: { count: jest.fn(), findFirst: jest.fn() },
    payment: { findFirst: jest.fn() },
    orderItem: { findFirst: jest.fn() },
  },
}))

const db = prisma as any
const calificar = onOrderPaid as jest.Mock
/** Lo que la captura contesta siempre, califique o no: la fila recién guardada. */
const FILA = { id: 'ref_1', status: 'PENDING' }
const capturar = (intendedOrderId?: string) =>
  captureReferral({ venueId: 'v1', referralCode: 'ABC123', newCustomerId: 'c_nueva', capturedByStaffVenueId: 'sv_1', intendedOrderId })

describe('hz:f0195707:D1 · captureReferral sobre una venta ya cobrada', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    db.referralProgramConfig.findUnique.mockResolvedValue({ active: true, newCustomerDiscountPercent: 10 })
    db.customer.findFirst.mockResolvedValue({ id: 'c_recomienda', firstName: 'Quien', lastName: 'Recomienda' })
    db.order.count.mockResolvedValue(0)
    db.referral.count.mockResolvedValue(0)
    db.referral.create.mockImplementation(async ({ data }: any) => ({ id: 'ref_1', ...data }))
    db.order.findFirst.mockResolvedValue({ id: 'o1', paymentStatus: 'PAID' })
  })

  it('pagada ⇒ la califica, ya guardado el referido, y contesta la misma fila de siempre', async () => {
    await expect(capturar('o1')).resolves.toMatchObject(FILA)
    expect(calificar).toHaveBeenCalledTimes(1)
    expect(calificar).toHaveBeenCalledWith({ orderId: 'o1', venueId: 'v1' })
    expect(db.referral.create.mock.invocationCallOrder[0]).toBeLessThan(calificar.mock.invocationCallOrder[0])
  })

  it('esa venta ya tiene su referido (reintento, o soporte lo repite a mano) ⇒ se rechaza igual, pero termina de contarlo', async () => {
    db.referral.create.mockRejectedValue(Object.assign(new Error('unique'), { code: 'P2002' }))
    await expect(capturar('o1')).rejects.toMatchObject({ code: 'P2002' })
    expect(calificar).toHaveBeenCalledWith({ orderId: 'o1', venueId: 'v1' })
  })

  it.each(['PENDING', 'PARTIAL', 'REFUNDED'])('%s ⇒ no llama al gancho de «cuenta pagada»', async paymentStatus => {
    db.order.findFirst.mockResolvedValue({ id: 'o1', paymentStatus })
    await expect(capturar('o1')).resolves.toMatchObject(FILA)
    expect(calificar).not.toHaveBeenCalled()
  })

  it('sin venta ligada (o con un id que no es de este negocio) ⇒ no llama al gancho', async () => {
    await expect(capturar()).resolves.toMatchObject(FILA)
    db.order.findFirst.mockResolvedValue(null)
    await expect(capturar('provisional')).resolves.toMatchObject(FILA)
    expect(calificar).not.toHaveBeenCalled()
  })

  it('si calificar falla, la captura contesta bien y queda en el log', async () => {
    calificar.mockRejectedValue(new Error('la base no contestó'))
    await expect(capturar('o1')).resolves.toMatchObject(FILA)
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('[referral]'),
      expect.objectContaining({ orderId: 'o1', venueId: 'v1', error: 'la base no contestó' }),
    )
  })

  it('si falla la lectura de la venta después de guardar, la captura también contesta bien', async () => {
    // Las lecturas de antes de guardar contestan; la de después truena.
    db.order.findFirst.mockImplementation(async () => {
      if (db.referral.create.mock.calls.length > 0) throw new Error('la base no contestó')
      return { id: 'o1' }
    })
    await expect(capturar('o1')).resolves.toMatchObject(FILA)
    expect(calificar).not.toHaveBeenCalled()
    expect(logger.error).toHaveBeenCalled()
  })
})
