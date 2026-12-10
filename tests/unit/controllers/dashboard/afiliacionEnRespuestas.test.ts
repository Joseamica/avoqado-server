/**
 * hz:9ec1f8a5:D5 — las respuestas del panel que traen la afiliación de un cobro (lista, detalle, edición) y las cuentas del
 * Resumen de ventas no entregan secretos y enmascaran la CLABE.
 */
jest.mock('@/services/dashboard/payment.dashboard.service', () => ({
  getPaymentsData: jest.fn(),
  getPaymentById: jest.fn(),
  updatePayment: jest.fn(),
}))
jest.mock('@/services/venuePaymentConfig.service', () => ({ getVenueMerchantAccounts: jest.fn() }))

import * as cobros from '@/services/dashboard/payment.dashboard.service'
import * as config from '@/services/venuePaymentConfig.service'
import { getPayment, getPaymentsData } from '@/controllers/dashboard/payment.dashboard.controller'
import { getVenueMerchantAccounts } from '@/controllers/venuePaymentConfig.controller'

const AFILIACION = {
  id: 'ma-1',
  displayName: 'Cuenta principal',
  clabeNumber: '012180001234567891',
  credentialsEncrypted: { data: 'y' },
  angelpayWebhookSecret: 'llave-de-firma',
}

function respuesta() {
  const res: { status: jest.Mock; json: jest.Mock } = { status: jest.fn(), json: jest.fn() }
  res.status.mockReturnValue(res)
  return res
}
const sinSecretos = (cuerpo: unknown) => {
  const texto = JSON.stringify(cuerpo)
  expect(texto).not.toContain('llave-de-firma')
  expect(texto).not.toContain('credentialsEncrypted')
  expect(texto).not.toContain('012180001234567891')
  expect(texto).toContain('****7891')
}

it('🔴 detalle de un cobro', async () => {
  ;(cobros.getPaymentById as jest.Mock).mockResolvedValue({ id: 'pay-1', orderId: null, merchantAccount: AFILIACION })
  const res = respuesta()
  await getPayment({ params: { venueId: 'v', paymentId: 'pay-1' } } as never, res as never, jest.fn())
  sinSecretos(res.json.mock.calls[0][0])
})

it('🔴 lista de cobros', async () => {
  ;(cobros.getPaymentsData as jest.Mock).mockResolvedValue({ data: [{ id: 'pay-1', merchantAccount: AFILIACION }], meta: { total: 1 } })
  const res = respuesta()
  await getPaymentsData({ params: { venueId: 'v' }, query: {} } as never, res as never, jest.fn())
  sinSecretos(res.json.mock.calls[0][0])
})

it('🔴 cuentas del Resumen de ventas (settlements:read)', async () => {
  ;(config.getVenueMerchantAccounts as jest.Mock).mockResolvedValue([{ ...AFILIACION, accountType: 'PRIMARY' }])
  const res = respuesta()
  await getVenueMerchantAccounts({ params: { venueId: 'v' } } as never, res as never)
  sinSecretos(res.json.mock.calls[0][0])
})
