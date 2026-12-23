/**
 * 🔴 Auditoría 2026-09-30: todo HTTP < 500 de Blumon se tomaba como rechazo definitivo. Un 408, 409 o 429 no dice que
 * el cargo NO pasó, y Blumon no recibe ningún identificador del pedido: marcarlo FAILED abría un segundo cargo real.
 */
import logger from '@/config/logger'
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
  ['2000, falla de conexión', { code: '2000' }],
  ['RQ_004, respuesta vacía', { code: 'RQ_004' }],
  ['NF_001, respuesta no encontrada', { code: 'NF_001' }],
  ['TX_033, referencia ya pagada', { code: 'TX_033', httpStatusCode: 400 }],
  ['TX_035, referencia duplicada', { code: 'TX_035', httpStatusCode: 400 }],
  ['un código que nadie ha visto', { code: 'ZZ_999', httpStatusCode: 400 }],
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
  ['sin código HTTP por dentro', { code: '14' }],
  ['con el código como número y en una cifra', { code: 5 }],
  ['del comercio, que no está activo', { code: 'BS_002', httpStatusCode: 400 }],
])('regresión: un rechazo claro %s sigue siendo definitivo', async (_label, error) => {
  await expect(serviceAnswering(rechazo(error)).authorizePayment(REQUEST)).rejects.toBeInstanceOf(BadRequestError)
})

// Codex r2 #1: con una lista de los dudosos siempre faltaba alguno. Ésta es la lista completa de los «no» de dos caracteres: ni uno más, ni uno menos.
it('🔴 de TODOS los códigos de dos caracteres, sólo estos son rechazo', async () => {
  const letras = [...'0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ']
  const rechazados: string[] = []
  for (const code of letras.flatMap(a => letras.map(b => a + b))) {
    const error = await serviceAnswering(rechazo({ code, httpStatusCode: 409 }))
      .authorizePayment(REQUEST)
      .catch((e: unknown) => e)
    if (error instanceof BadRequestError) rechazados.push(code)
    else expect(error).toBeInstanceOf(PaymentOutcomeUnknownError)
  }
  expect(rechazados.join(' ')).toBe(
    '01 02 03 04 05 07 12 13 14 15 1A 30 31 33 34 36 38 39 41 43 51 54 55 56 57 58 59 61 62 65 75 82 83 87 89 N0 N2 N6 N7 O4 O6 O8 P9 Q1 Q2 Q8 T3 T5 T9',
  )
})

// Codex r3 #1 y #2: los códigos propios de Blumon, y la MISMA lista venga el HTTP que venga por fuera.
const PROPIOS_DE_BLUMON = ['AF', 'BR', 'BS', 'CR', 'CRP', 'CT', 'DV', 'MOB', 'NF', 'RQ', 'TX'].flatMap(familia =>
  Array.from({ length: 41 }, (_, n) => `${familia}_${String(n).padStart(3, '0')}`),
)
it.each([200, 400, 403, 404, 409, 422])('🔴 con HTTP %d por fuera, de los códigos propios de Blumon sólo estos son rechazo', async http => {
  const rechazados: string[] = []
  for (const code of [...PROPIOS_DE_BLUMON, '2000', 'ZZ_999']) {
    const cuerpo = rechazo({ code, httpStatusCode: 400 })
    const servicio =
      http === 200
        ? serviceAnswering(cuerpo)
        : serviceRejecting(Object.assign(httpError(http), { response: { status: http, data: cuerpo } }))
    const error = await servicio.authorizePayment(REQUEST).catch((e: unknown) => e)
    if (error instanceof BadRequestError) rechazados.push(code)
    else expect(error).toBeInstanceOf(PaymentOutcomeUnknownError)
  }
  expect(rechazados.join(' ')).toBe(
    'BR_001 BR_002 BR_003 BS_001 BS_002 BS_003 CRP_001 CRP_002 CRP_003 DV_001 DV_002 DV_003 RQ_001 RQ_002 RQ_003 RQ_005 ' +
      'TX_000 TX_001 TX_002 TX_003 TX_004 TX_005 TX_006 TX_007 TX_010 TX_011 TX_012 TX_015 TX_020 TX_021 TX_022 TX_023 TX_025 TX_026 TX_027 TX_028 TX_029 TX_030 TX_031',
  )
})

it.each([
  ['51 es rechazo', { code: '51', httpStatusCode: 409 }, BadRequestError],
  ['51 con 500 por dentro es duda', { code: '51', httpStatusCode: 500 }, PaymentOutcomeUnknownError],
  ['51 con 429 por dentro es duda', { code: '51', httpStatusCode: 429 }, PaymentOutcomeUnknownError],
  ['51 con 408 por dentro es duda', { code: '51', httpStatusCode: 408 }, PaymentOutcomeUnknownError],
  ['BS_002 con 403 por dentro es rechazo', { code: 'BS_002', httpStatusCode: 403 }, BadRequestError],
  ['68 es duda', { code: '68', httpStatusCode: 409 }, PaymentOutcomeUnknownError],
  ['sin código es rechazo: no pasó de la puerta', { description: 'BAD REQUEST' }, BadRequestError],
])('con HTTP 400 por fuera, %s', async (_label, error, esperado) => {
  const e: any = httpError(400)
  e.response.data = rechazo(error)
  await expect(serviceRejecting(e).authorizePayment(REQUEST)).rejects.toBeInstanceOf(esperado)
})

it('un HTTP 401 con el «000000» de una credencial vencida sigue siendo rechazo: la petición no pasó de la puerta', async () => {
  const error: any = httpError(401)
  error.response.data = { error: { code: '000000', description: 'NO AUTORIZADO' } }
  await expect(serviceRejecting(error).authorizePayment(REQUEST)).rejects.toBeInstanceOf(BadRequestError)
})

it('regresión: una aprobada sigue aprobada', async () => {
  const data = { status: true, id: 'tx-1', dataResponse: { authorization: '123456' } }
  await expect(serviceAnswering(data).authorizePayment(REQUEST)).resolves.toMatchObject({ status: 'APPROVED', transactionId: 'tx-1' })
})

// hz:77a30fe8:D7: Blumon contesta un cargo aprobado con `id` y `dataResponse.authorization`. Un `status: true` sin alguno de los dos se
// daba por cobrado: el cliente veía «Pago exitoso» y quedaba una venta pagada que quizá no se cobró.
it.each([
  ['sin autorización', { id: 'tx-1', dataResponse: { description: 'NO PERMITIDO' } }],
  ['con la autorización nula', { id: 'tx-1', dataResponse: { authorization: null } }],
  ['con la autorización vacía', { id: 'tx-1', dataResponse: { authorization: '' } }],
  ['con la autorización en espacios', { id: 'tx-1', dataResponse: { authorization: '      ' } }],
  ['sin dataResponse', { id: 'tx-1' }],
  ['con dataResponse nulo', { id: 'tx-1', dataResponse: null }],
  ['con autorización pero sin id', { dataResponse: { authorization: '123456' } }],
  ['con autorización y el id nulo', { id: null, dataResponse: { authorization: '123456' } }],
  ['con autorización y el id en espacios', { id: '  ', dataResponse: { authorization: '123456' } }],
])('🔴 un status:true %s es DESCONOCIDO: ni aprobada ni rechazo', async (_label, data) => {
  await expect(serviceAnswering({ status: true, ...data }).authorizePayment(REQUEST)).rejects.toBeInstanceOf(PaymentOutcomeUnknownError)
})

it('🔴 la aprobada sin autorización deja con qué conciliar, y nada de la tarjeta', async () => {
  const error = jest.spyOn(logger, 'error')
  error.mockClear()
  const data = { status: true, id: 'tx-1', dataResponse: { authorization: '', lastFour: '4242' } }
  await expect(serviceAnswering(data).authorizePayment({ ...REQUEST, cvv: '987' })).rejects.toBeInstanceOf(PaymentOutcomeUnknownError)

  expect(error).toHaveBeenCalledTimes(1)
  expect(error).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ transactionId: 'tx-1', orderId: 'cs_1' }))
  expect(JSON.stringify(error.mock.calls)).not.toMatch(/tok_1|987|4242/)
})

it.each([
  ['con letras', 'V4GX82'],
  ['como número', 815346],
  // La terminal también la acepta, y Blumon no dice que signifique «no»: dudar de ella retendría cobros buenos.
  ['de puros ceros', '000000'],
])('regresión: una aprobada con la autorización %s sigue aprobada y la entrega tal cual', async (_label, authorization) => {
  const data = { status: true, id: 84364, dataResponse: { authorization } }
  await expect(serviceAnswering(data).authorizePayment(REQUEST)).resolves.toEqual({
    status: 'APPROVED',
    authorizationId: 84364,
    transactionId: 84364,
    authorizationCode: authorization,
  })
})
