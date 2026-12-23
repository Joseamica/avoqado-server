/**
 * D8: el controlador pasa al servicio la marca de `checkPermission` (tarjeta ya aprobada desde una sesión sin «Cobrar»), con quién y
 * la terminal; el servicio encola el aviso en la transacción que crea el Payment. El cuerpo nunca la pone.
 */
import * as tpvController from '@/controllers/tpv/payment.tpv.controller'
import * as paymentTpvService from '@/services/tpv/payment.tpv.service'

jest.mock('@/services/tpv/payment.tpv.service')
jest.mock('@/services/tpv/sale-verification.service')
jest.mock('@/middlewares/customerAttribution.middleware', () => ({
  __esModule: true,
  customerAttributionActor: jest.fn(),
  customerAttributionActorForRecordedPayment: jest.fn(),
}))
jest.mock('@/utils/prismaClient', () => ({ __esModule: true, default: {} }))
jest.mock('@/config/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }))

const req = (marca?: object, extra: object = {}) =>
  ({
    params: { venueId: 'venue-1', orderId: 'order-1' },
    body: { amount: 45_000, tip: 0, method: 'CREDIT_CARD', status: 'COMPLETED', authorizationNumber: '123456', idempotencyKey: 'k-1', ...extra },
    authContext: { orgId: 'org-1', userId: 'cajera', terminalSerialNumber: 'SERIAL-PAX-1' },
    header: jest.fn(),
    ...(marca ? { cobroSinPermiso: marca } : {}),
  }) as any
const res = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() }) as any
const MARCA = { permiso: 'payments:create', rol: 'CASHIER' }
const datosDe = (mock: unknown, i: number) => (mock as jest.Mock).mock.calls[0][i]

beforeEach(() => {
  jest.clearAllMocks()
  ;(paymentTpvService.recordFastPayment as jest.Mock).mockResolvedValue({ id: 'pay-1', status: 'COMPLETED' })
  ;(paymentTpvService.recordOrderPayment as jest.Mock).mockResolvedValue({ id: 'pay-2', status: 'COMPLETED' })
})

describe('la marca del cobro sin permiso viaja al servicio', () => {
  const ESPERADA = { staffId: 'cajera', rol: 'CASHIER', permiso: 'payments:create', terminalSerial: 'SERIAL-PAX-1' }

  it('/fast con la marca', async () => {
    await tpvController.recordFastPayment(req(MARCA), res(), jest.fn())
    expect(datosDe(paymentTpvService.recordFastPayment, 1).cobroSinPermiso).toEqual(ESPERADA)
  })

  it('/orders/:orderId con la marca', async () => {
    await tpvController.recordPayment(req(MARCA), res(), jest.fn())
    expect(datosDe(paymentTpvService.recordOrderPayment, 2).cobroSinPermiso).toEqual(ESPERADA)
  })

  it('sin la marca ⇒ null, aunque el cuerpo traiga una inventada', async () => {
    await tpvController.recordFastPayment(req(undefined, { cobroSinPermiso: { staffId: 'otra' } }), res(), jest.fn())
    await tpvController.recordPayment(req(undefined, { cobroSinPermiso: { staffId: 'otra' } }), res(), jest.fn())
    expect(datosDe(paymentTpvService.recordFastPayment, 1).cobroSinPermiso).toBeNull()
    expect(datosDe(paymentTpvService.recordOrderPayment, 2).cobroSinPermiso).toBeNull()
  })
})
