/**
 * hz:15ec4b14:D11 · `/pay` y `/fast` aceptan `tarjetaPorConfirmar`: el cobro con tarjeta de esa misma venta que la caja no supo si pasó. Es
 * opcional (una app vieja no lo manda), se anota ANTES de contestar y no cambia lo que se registra. Qué hace con él, contra Postgres:
 * `tests/integration/moneyCases/ventaCobradaDosVeces.integration.test.ts`.
 */
import type { NextFunction, Request, Response } from 'express'
import { payCash } from '@/controllers/mobile/order.mobile.controller'
import { recordFastPayment } from '@/controllers/mobile/payment.mobile.controller'
import { recordMobileFastPaymentBodySchema } from '@/schemas/tpv.schema'
import * as orderMobileService from '@/services/mobile/order.mobile.service'
import * as paymentTpvService from '@/services/tpv/payment.tpv.service'
import { anotarTarjetaPorConfirmar } from '@/services/moneyCases/ventaCobradaDosVeces'

jest.mock('@/services/mobile/order.mobile.service', () => ({ payCashOrder: jest.fn() }))
jest.mock('@/services/tpv/payment.tpv.service', () => ({ recordFastPayment: jest.fn() }))
jest.mock('@/services/moneyCases/ventaCobradaDosVeces', () => ({ anotarTarjetaPorConfirmar: jest.fn(async () => undefined) }))

const anotar = anotarTarjetaPorConfirmar as jest.Mock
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
  const mandar = async (body: object, alContestar: () => void = () => undefined) => {
    const res = { set: jest.fn(), status: jest.fn(), json: jest.fn(alContestar) } as unknown as Response
    ;(res.status as jest.Mock).mockReturnValue(res)
    const next = jest.fn() as NextFunction
    const req = { params: { venueId: 'venue-1', orderId: 'order-1' }, body, headers: {}, authContext: { userId: 'staff-1' } }
    await controlador(req as unknown as Request, res, next)
    expect(next).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(codigo)
  }

  it('lo anota en ese cobro antes de contestarle a la caja', async () => {
    const orden: string[] = []
    anotar.mockImplementationOnce(async () => {
      await new Promise(listo => setTimeout(listo, 5))
      orden.push('anotado')
    })
    await mandar({ ...cobro, tarjetaPorConfirmar: 'solicitud-1' }, () => orden.push('contestado'))
    expect(anotar).toHaveBeenCalledWith('venue-1', 'pago-1', 'solicitud-1')
    expect(orden).toEqual(['anotado', 'contestado'])
  })

  it.each([[undefined], [null]])('una app que no lo manda (%s) cobra igual que siempre', async tarjetaPorConfirmar => {
    await mandar({ ...cobro, tarjetaPorConfirmar })
    expect(anotar).not.toHaveBeenCalled()
  })
})

it('la validación de `/fast` lo deja pasar tal cual, aunque no se entienda: un cobro no se rechaza por esto', () => {
  const validar = (extra: object) =>
    recordMobileFastPaymentBodySchema.shape.body.parse({ ...cobro, venueId: `c${'0'.repeat(24)}`, ...extra })
  for (const tarjetaPorConfirmar of ['solicitud-1', 42, { id: 'x' }, null]) {
    expect(validar({ tarjetaPorConfirmar })).toMatchObject({ tarjetaPorConfirmar })
  }
  expect(validar({})).not.toHaveProperty('tarjetaPorConfirmar')
})
