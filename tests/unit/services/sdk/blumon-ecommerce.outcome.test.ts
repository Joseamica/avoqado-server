/**
 * 🔴 Auditoría 2026-09-30: todo HTTP < 500 de Blumon se tomaba como rechazo definitivo. Un 408, 409 o 429 no dice que
 * el cargo NO pasó, y Blumon no recibe ningún identificador del pedido: marcarlo FAILED abría un segundo cargo real.
 */
import { getBlumonEcommerceService } from '@/services/sdk/blumon-ecommerce.service'
import { BadRequestError, PaymentOutcomeUnknownError } from '@/errors/AppError'

const ORIGINAL_MOCK_FLAG = process.env.USE_BLUMON_MOCK

function httpError(status?: number) {
  const error: any = new Error(status ? `Request failed with status code ${status}` : 'socket hang up')
  if (status) error.response = { status, data: { message: 'x' } }
  return error
}

function serviceRejecting(error: unknown) {
  const service: any = getBlumonEcommerceService(true)
  service.client = { post: jest.fn().mockRejectedValue(error) }
  return service
}

const REQUEST = { accessToken: 'at', amount: 100, currency: '484', cardToken: 'tok_1', cvv: '123', orderId: 'cs_1' } as any

beforeEach(() => {
  delete process.env.USE_BLUMON_MOCK
})
afterAll(() => {
  if (ORIGINAL_MOCK_FLAG === undefined) delete process.env.USE_BLUMON_MOCK
  else process.env.USE_BLUMON_MOCK = ORIGINAL_MOCK_FLAG
})

it.each([408, 409, 429])('🔴 un HTTP %s es resultado DESCONOCIDO, no rechazo', async status => {
  await expect(serviceRejecting(httpError(status)).authorizePayment(REQUEST)).rejects.toBeInstanceOf(PaymentOutcomeUnknownError)
})

it.each([
  ['sin respuesta (corte de red)', undefined],
  ['un 503 del gateway', 503],
])('regresión: %s sigue siendo DESCONOCIDO', async (_label, status) => {
  await expect(serviceRejecting(httpError(status)).authorizePayment(REQUEST)).rejects.toBeInstanceOf(PaymentOutcomeUnknownError)
})

it.each([400, 401, 402, 422])('regresión: un HTTP %s sigue siendo rechazo definitivo', async status => {
  await expect(serviceRejecting(httpError(status)).authorizePayment(REQUEST)).rejects.toBeInstanceOf(BadRequestError)
})

// hz:77a30fe8:D4: Blumon contesta HTTP 200 con `status: false` para decir que no… y también para decir «no sé». Todo eso se tomaba como
// rechazo: la sesión quedaba libre y el cliente podía pagar otra vez un cargo que sí entró.
function serviceAnswering(data: unknown) {
  const service: any = getBlumonEcommerceService(true)
  service.client = { post: jest.fn().mockResolvedValue({ status: 200, data }) }
  return service
}
const rechazo = (error: unknown) => ({ status: false, error })

it.each([
  ['68, se agotó el tiempo', { code: '68', httpStatusCode: 409 }],
  ['91, el banco no contesta', { code: '91', httpStatusCode: 409 }],
  ['96, falla del sistema', { code: '96', httpStatusCode: 409 }],
  ['09 con el cero', { code: '09' }],
  ['9 como número', { code: 9 }],
  ['en minúsculas y con espacios', { code: ' rq_006 ' }],
  ['00, que es aprobada', { code: '00' }],
  ['10, aprobada en parte', { code: '10' }],
  ['un código de rechazo con 500 por dentro', { code: '51', httpStatusCode: 500 }],
  ['un código de rechazo con 429 por dentro', { code: '51', httpStatusCode: 429 }],
  ['un error sin código', { description: 'ERROR' }],
  ['un código vacío', { code: '  ' }],
  ['un error que es texto', 'ERROR'],
  ['nada de error', undefined],
])('🔴 HTTP 200 con status:false y %s es DESCONOCIDO, no rechazo', async (_label, error) => {
  await expect(serviceAnswering(rechazo(error)).authorizePayment(REQUEST)).rejects.toBeInstanceOf(PaymentOutcomeUnknownError)
})

it.each([
  ['vacía', ''],
  ['con HTML', '<html>502</html>'],
  ['nula', null],
  ['sin status', {}],
])('🔴 una respuesta 200 %s es DESCONOCIDA, no rechazo', async (_label, data) => {
  await expect(serviceAnswering(data).authorizePayment(REQUEST)).rejects.toBeInstanceOf(PaymentOutcomeUnknownError)
})

it('🔴 un HTTP 400 cuyo cuerpo trae un código «no sé» es DESCONOCIDO', async () => {
  const error: any = httpError(400)
  error.response.data = { error: { code: '91' } }
  await expect(serviceRejecting(error).authorizePayment(REQUEST)).rejects.toBeInstanceOf(PaymentOutcomeUnknownError)
})

it.each([
  ['del banco (51, con 409 por dentro)', { code: '51', httpStatusCode: 409, description: 'FONDOS INSUFICIENTES' }],
  ['del banco (05, con 200 por dentro)', { code: '05', httpStatusCode: 200 }],
  ['de Blumon (tope, con 400 por dentro)', { code: 'TX_001', httpStatusCode: 400 }],
  ['sin código HTTP por dentro', { code: 'CARD_DECLINED' }],
])('regresión: un rechazo claro %s sigue siendo definitivo', async (_label, error) => {
  await expect(serviceAnswering(rechazo(error)).authorizePayment(REQUEST)).rejects.toBeInstanceOf(BadRequestError)
})

it('regresión: una aprobada sigue aprobada', async () => {
  const data = { status: true, id: 'tx-1', dataResponse: { authorization: '123456' } }
  await expect(serviceAnswering(data).authorizePayment(REQUEST)).resolves.toMatchObject({ status: 'APPROVED', transactionId: 'tx-1' })
})
