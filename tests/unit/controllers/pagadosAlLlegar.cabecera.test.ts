/**
 * hz:be9ff982:D1 — la caja que conoce las pagadas que se preparan al llegar lo dice con su cabecera; la instalada no la manda, y entonces
 * «Pedidos» no le da las que nunca llegaron. Ventas y «Pagos» de la terminal suman dinero: contestan lo mismo a todas.
 */
import type { NextFunction, Request, Response } from 'express'

jest.mock('@/services/mobile/order.mobile.service', () => ({ listOrders: jest.fn(), getOrder: jest.fn() }))
jest.mock('@/services/mobile/transaction.mobile.service', () => ({ getTransactions: jest.fn(), getTransactionDetail: jest.fn() }))
jest.mock('@/services/tpv/payment.tpv.service', () => ({ getPayments: jest.fn() }))
jest.mock('@/services/shared/alcanceDeHistorial', () => ({ alcanceDeHistorialDeLaPeticion: jest.fn(async () => ({ todo: true })) }))

import * as pedidos from '@/controllers/mobile/order.mobile.controller'
import * as ventas from '@/controllers/mobile/transaction.mobile.controller'
import * as terminal from '@/controllers/tpv/payment.tpv.controller'
import * as orderService from '@/services/mobile/order.mobile.service'
import * as transactionService from '@/services/mobile/transaction.mobile.service'
import * as paymentService from '@/services/tpv/payment.tpv.service'

type Controlador = (req: Request, res: Response, next: NextFunction) => unknown
const CON_CABECERA: Array<[string, Controlador, unknown, number]> = [
  ['«Pedidos» del POS', pedidos.listOrders, orderService.listOrders, 1],
  ['el detalle de una cuenta del POS', pedidos.getOrder, orderService.getOrder, 2],
]
const PARA_TODAS: Array<[string, Controlador, unknown]> = [
  ['«Ventas» del POS', ventas.listTransactions, transactionService.getTransactions],
  ['el detalle de una venta del POS', ventas.getTransaction, transactionService.getTransactionDetail],
  ['«Pagos» de la terminal', terminal.getPayments, paymentService.getPayments],
]
const FASE_1 = { 'x-online-orders-al-llegar': '1' }
const NUEVA = { ...FASE_1, 'x-online-orders-pagados-al-llegar': '1' }

/** Con qué llama el controlador a su servicio según las cabeceras de la caja. */
const pide = async (controlador: Controlador, servicio: unknown, cabeceras: Record<string, string>): Promise<any[]> => {
  ;(servicio as jest.Mock).mockReset().mockResolvedValue({ data: [], meta: {} })
  const next = jest.fn()
  const req = { params: { venueId: 'v1', orderId: 'o1', paymentId: 'p1' }, query: {}, body: {}, header: (h: string) => cabeceras[h] }
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }
  await controlador(req as unknown as Request, res as unknown as Response, next)
  expect(next).not.toHaveBeenCalled()
  return (servicio as jest.Mock).mock.calls[0]
}

it.each(CON_CABECERA)('🔴 %s: sólo con la cabecera se piden las que nunca llegaron', async (_punto, controlador, servicio, argumento) => {
  const pagados = async (cabeceras: Record<string, string>) => (await pide(controlador, servicio, cabeceras))[argumento].pagadosAlLlegar
  expect([await pagados(NUEVA), await pagados(FASE_1), await pagados({})]).toEqual([true, false, false])
})

it.each(PARA_TODAS)('🔴 %s: con y sin la cabecera se pide lo mismo', async (_punto, controlador, servicio) => {
  expect(await pide(controlador, servicio, NUEVA)).toEqual(await pide(controlador, servicio, {}))
})
