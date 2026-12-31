/**
 * hz:15ec4b14:D11 · `/pay` y `/fast` aceptan `tarjetaPorConfirmar`: el cobro con tarjeta de esa misma venta que la caja no supo si pasó. Es
 * opcional (una app vieja no lo manda), llega al registro del cobro y la caja no espera la revisión. Qué hace con él, contra Postgres:
 * `tests/integration/moneyCases/ventaCobradaDosVeces.integration.test.ts`.
 */
import type { NextFunction, Request, Response } from 'express'
import { payCash } from '@/controllers/mobile/order.mobile.controller'
import { recordFastPayment } from '@/controllers/mobile/payment.mobile.controller'
import { recordMobileFastPaymentBodySchema } from '@/schemas/tpv.schema'
import * as orderMobileService from '@/services/mobile/order.mobile.service'
import * as paymentTpvService from '@/services/tpv/payment.tpv.service'
import { revisarSiSeCobroDosVeces, tarjetaPorConfirmarParaGuardar } from '@/services/moneyCases/ventaCobradaDosVeces'

jest.mock('@/services/mobile/order.mobile.service', () => ({ payCashOrder: jest.fn() }))
jest.mock('@/services/tpv/payment.tpv.service', () => ({ recordFastPayment: jest.fn() }))
jest.mock('@/services/moneyCases/ventaCobradaDosVeces', () => ({
  ...jest.requireActual('@/services/moneyCases/ventaCobradaDosVeces'),
  revisarSiSeCobroDosVeces: jest.fn(),
}))

const revisar = revisarSiSeCobroDosVeces as jest.Mock
const cobro = {
  amount: 5000,
  tip: 0,
  status: 'COMPLETED',
  method: 'CASH',
  source: 'APP',
  splitType: 'FULLPAYMENT',
  staffId: 'staff-1',
  paidProductsId: [],
  currency: 'MXN',
  isInternational: false,
}

beforeEach(() => {
  jest.clearAllMocks()
  ;(orderMobileService.payCashOrder as jest.Mock).mockResolvedValue({ paymentId: 'pago-1' })
  ;(paymentTpvService.recordFastPayment as jest.Mock).mockResolvedValue({ id: 'pago-1' })
})

describe.each([
  ['/pay', payCash, 200],
  ['/fast', recordFastPayment, 201],
])('%s', (_ruta, controlador, codigo) => {
  const mandar = async (body: object) => {
    const res = { set: jest.fn(), status: jest.fn(), json: jest.fn() } as unknown as Response
    ;(res.status as jest.Mock).mockReturnValue(res)
    const next = jest.fn() as NextFunction
    const req = { params: { venueId: 'venue-1', orderId: 'order-1' }, body, headers: {}, authContext: { userId: 'staff-1' } }
    await controlador(req as unknown as Request, res, next)
    expect(next).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(codigo)
  }
  const loRegistrado = () =>
    [...(orderMobileService.payCashOrder as jest.Mock).mock.calls, ...(paymentTpvService.recordFastPayment as jest.Mock).mock.calls].flat()

  it('la manda al registro del cobro, y ya registrado se revisa si se cobró dos veces', async () => {
    await mandar({ ...cobro, tarjetaPorConfirmar: 'solicitud-1' })
    expect(loRegistrado()).toContainEqual(expect.objectContaining({ tarjetaPorConfirmar: 'solicitud-1' }))
    expect(revisar).toHaveBeenCalledWith('pago-1')
  })

  it.each([[undefined], [null]])('una app que no la manda (%s) cobra igual que siempre', async tarjetaPorConfirmar => {
    await mandar({ ...cobro, tarjetaPorConfirmar })
    expect(revisar).not.toHaveBeenCalled()
  })
})

it('sólo se guarda lo que parece una solicitud; lo demás se ignora', () => {
  expect(tarjetaPorConfirmarParaGuardar('solicitud-1')).toEqual({ tarjetaPorConfirmar: 'solicitud-1' })
  for (const raro of [undefined, null, 42, '', { id: 'x' }, "x'; DROP TABLE", 'a'.repeat(65)]) {
    expect(tarjetaPorConfirmarParaGuardar(raro)).toEqual({})
  }
})

it('la validación de `/fast` lo deja pasar tal cual, aunque no se entienda: un cobro no se rechaza por esto', () => {
  const validar = (extra: object) =>
    recordMobileFastPaymentBodySchema.shape.body.parse({ ...cobro, venueId: `c${'0'.repeat(24)}`, ...extra })
  for (const tarjetaPorConfirmar of ['solicitud-1', 42, { id: 'x' }, null]) {
    expect(validar({ tarjetaPorConfirmar })).toMatchObject({ tarjetaPorConfirmar })
  }
  expect(validar({})).not.toHaveProperty('tarjetaPorConfirmar')
})
