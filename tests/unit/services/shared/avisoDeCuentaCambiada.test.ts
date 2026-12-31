/**
 * D2 (hz:bfdfe409:D2): poner o quitar un descuento o un cargo por servicio AVISA por el socket (`order_updated`), igual que una
 * ronda. Sin el aviso, la lista de Mesas de la TPV que se pidió ANTES de que el descuento terminara de guardarse se quedaba con el
 * total viejo hasta salir y volver (Codex r2 #1). El aviso sale DESPUÉS de guardar (si la escritura falla, no hay aviso) y nunca
 * convierte un descuento ya guardado en un error.
 */
const mockBroadcast = jest.fn()
const mockGetBroadcasting = jest.fn(() => ({ broadcastToVenue: mockBroadcast }) as unknown)
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: () => mockGetBroadcasting() },
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/tpv/discount.tpv.service')
jest.mock('@/middlewares/cortesiaPidePermiso.middleware', () => ({
  ...jest.requireActual('@/middlewares/cortesiaPidePermiso.middleware'),
  tieneCortesiaAutorizada: jest.fn(() => false),
  pinDeLaCortesia: jest.fn(() => undefined),
  conCortesiaSiRegala: jest.fn((_req: unknown, _res: unknown, operacion: (c: unknown) => Promise<unknown>) => operacion(undefined)),
}))
jest.mock('@/utils/serializableRetry', () => ({
  ...jest.requireActual('@/utils/serializableRetry'),
  withDeadlockRetry: jest.fn(),
}))
jest.mock('@/services/mobile/http-operation.mobile.service', () => ({
  ...jest.requireActual('@/services/mobile/http-operation.mobile.service'),
  parseHttpOperation: jest.fn(),
  executeHttpOperation: jest.fn(),
}))
jest.mock('@/controllers/mobile/http-operation.mobile.controller', () => ({ sendHttpOperationReply: jest.fn() }))
jest.mock('@/services/referrals/referralRefund.service', () => ({ onOrderCancelled: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/shared/orderCancelGuard', () => ({
  ...jest.requireActual('@/services/shared/orderCancelGuard'),
  avisarOrdenCancelada: jest.fn().mockResolvedValue(undefined),
}))

import * as tpvController from '@/controllers/tpv/discount.tpv.controller'
import * as discountTpvService from '@/services/tpv/discount.tpv.service'
import { applyOrderDiscount, removeOrderDiscount } from '@/services/mobile/order.mobile.service'
import { applyServiceCharge, removeServiceCharge } from '@/services/mobile/service-charge.mobile.service'
import { compOrderItem, compWholeOrder } from '@/services/mobile/comp-item.mobile.service'
import { publishMergedOrders, splitOrderBySeat, splitOrderItems, updateOrderDetails } from '@/services/mobile/order.mobile.service'
import { syncAutomaticServiceCharges } from '@/services/mobile/service-charge.mobile.service'
import * as cortesiaPendiente from '@/services/mobile/cortesia-pendiente.mobile.service'
import * as orderMobileController from '@/controllers/mobile/order.mobile.controller'
import * as serviceChargeMobileController from '@/controllers/mobile/service-charge.mobile.controller'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { executeHttpOperation, parseHttpOperation } from '@/services/mobile/http-operation.mobile.service'
import { avisarQueCambioLaCuenta } from '@/services/shared/avisoDeCuentaCambiada'
import { prismaMock } from '../../../__helpers__/setup'

const VENUE = 'cvenue000000000000000000a'
const ORDEN = 'corder000000000000000000a'
const AVISO = ['order_updated', { orderId: ORDEN }]

const tpvService = discountTpvService as jest.Mocked<typeof discountTpvService>
const retryMock = withDeadlockRetry as jest.Mock
const operacionMock = parseHttpOperation as jest.Mock
const ejecutarMock = executeHttpOperation as jest.Mock

function diferido<T>() {
  let resolver!: (v: T) => void
  let rechazar!: (e: unknown) => void
  const promesa = new Promise<T>((res, rej) => {
    resolver = res
    rechazar = rej
  })
  return { promesa, resolver, rechazar }
}

const respuesta = () => {
  const res: any = {}
  res.status = jest.fn(() => res)
  res.json = jest.fn(() => res)
  return res
}
const pedido = (params: Record<string, string>, body: Record<string, unknown> = {}) =>
  ({ params: { venueId: VENUE, orderId: ORDEN, ...params }, body, query: {}, authContext: { userId: 'cstaff00000000000000000a' } }) as any

beforeEach(() => {
  jest.clearAllMocks()
  mockGetBroadcasting.mockImplementation(() => ({ broadcastToVenue: mockBroadcast }))
  tpvService.membresiaDeQuienLlama.mockResolvedValue('csv0000000000000000000000' as any)
})

describe('avisarQueCambioLaCuenta', () => {
  it('manda order_updated al negocio con el id de la cuenta', () => {
    avisarQueCambioLaCuenta(VENUE, ORDEN)
    expect(mockBroadcast).toHaveBeenCalledWith(VENUE, ...AVISO)
  })

  it('sin socket (arranque, pruebas) no truena', () => {
    mockGetBroadcasting.mockImplementation(() => null)
    expect(() => avisarQueCambioLaCuenta(VENUE, ORDEN)).not.toThrow()
  })

  it('si el socket truena, el descuento ya guardado no se vuelve un error', () => {
    mockBroadcast.mockImplementationOnce(() => {
      throw new Error('socket caído')
    })
    expect(() => avisarQueCambioLaCuenta(VENUE, ORDEN)).not.toThrow()
  })
})

describe('TPV · controlador de descuentos', () => {
  const next = jest.fn()

  it('predefinido aplicado: avisa; rechazado o con error: no', async () => {
    tpvService.applyPredefinedDiscount.mockResolvedValueOnce({ success: true, amount: 10, newOrderTotal: 90 } as any)
    await tpvController.applyPredefinedDiscount(pedido({}, { discountId: 'cd' }), respuesta(), next)
    expect(mockBroadcast).toHaveBeenCalledWith(VENUE, ...AVISO)

    mockBroadcast.mockClear()
    tpvService.applyPredefinedDiscount.mockResolvedValueOnce({ success: false, error: 'no' } as any)
    await tpvController.applyPredefinedDiscount(pedido({}, { discountId: 'cd' }), respuesta(), next)
    tpvService.applyPredefinedDiscount.mockRejectedValueOnce(new Error('candado'))
    await tpvController.applyPredefinedDiscount(pedido({}, { discountId: 'cd' }), respuesta(), next)
    expect(mockBroadcast).not.toHaveBeenCalled()
  })

  it('manual y cupón aplicados avisan', async () => {
    tpvService.applyManualDiscount.mockResolvedValueOnce({ success: true, amount: 5, newOrderTotal: 95 } as any)
    await tpvController.applyManualDiscount(pedido({}, { type: 'PERCENTAGE', value: 5, reason: 'x' }), respuesta(), next)
    tpvService.applyCouponCode.mockResolvedValueOnce({ success: true, amount: 5, newOrderTotal: 90 } as any)
    await tpvController.applyCouponCode(pedido({}, { couponCode: 'PROMO10' }), respuesta(), next)
    expect(mockBroadcast).toHaveBeenCalledTimes(2)
    expect(mockBroadcast).toHaveBeenNthCalledWith(2, VENUE, ...AVISO)
  })

  it('automáticos: avisa sólo si aplicó alguno', async () => {
    tpvService.applyAutomaticDiscounts.mockResolvedValueOnce({ applied: 0 } as any)
    await tpvController.applyAutomaticDiscounts(pedido({}), respuesta(), next)
    expect(mockBroadcast).not.toHaveBeenCalled()
    tpvService.applyAutomaticDiscounts.mockResolvedValueOnce({ applied: 2 } as any)
    await tpvController.applyAutomaticDiscounts(pedido({}), respuesta(), next)
    expect(mockBroadcast).toHaveBeenCalledWith(VENUE, ...AVISO)
  })

  it('quitar el descuento avisa', async () => {
    tpvService.removeDiscount.mockResolvedValueOnce({ success: true, newOrderTotal: 100 } as any)
    await tpvController.removeDiscount(pedido({ discountId: 'cod' }), respuesta(), next)
    expect(mockBroadcast).toHaveBeenCalledWith(VENUE, ...AVISO)
  })
})

describe('mobile (POS, cola sin red, MCP) · servicios', () => {
  it('descuento de mesa: avisa DESPUÉS de guardar, y no si la escritura falla', async () => {
    const tx = diferido<unknown>()
    retryMock.mockReturnValueOnce(tx.promesa)
    const aplicado = applyOrderDiscount(VENUE, ORDEN, 'cdiscount', 'cstaff')
    await Promise.resolve()
    expect(mockBroadcast).not.toHaveBeenCalled()
    tx.resolver({ row: { id: 'cod', name: 'Promo', amount: 10 }, totals: { total: 90 } })
    await aplicado
    expect(mockBroadcast).toHaveBeenCalledWith(VENUE, ...AVISO)

    mockBroadcast.mockClear()
    retryMock.mockRejectedValueOnce(new Error('candado'))
    await expect(applyOrderDiscount(VENUE, ORDEN, 'cdiscount', 'cstaff')).rejects.toThrow('candado')
    expect(mockBroadcast).not.toHaveBeenCalled()
  })

  it('descuento de mesa repetido (misma llave, respuesta perdida): no avisa otra vez (Codex r3 #3)', async () => {
    retryMock.mockResolvedValueOnce({ repetida: true, row: { id: 'cod', name: 'Promo', amount: 10 }, totals: { total: 90 } })
    await applyOrderDiscount(VENUE, ORDEN, 'cdiscount', 'cstaff')
    expect(mockBroadcast).not.toHaveBeenCalled()
  })

  it('cortesía de un producto o de toda la cuenta: avisa después de guardar; si falla, no (Codex r3 #2)', async () => {
    const tx = diferido<unknown>()
    retryMock.mockReturnValueOnce(tx.promesa)
    const regalo = compOrderItem({ venueId: VENUE, orderId: ORDEN, itemId: 'citem', reason: 'Cumpleaños', staffId: 'cstaff' })
    await Promise.resolve()
    expect(mockBroadcast).not.toHaveBeenCalled()
    tx.resolver({ item: { productName: 'Café', total: 40 }, totals: { total: 60 }, recorte: { retiradas: [] } })
    await regalo
    expect(mockBroadcast).toHaveBeenCalledWith(VENUE, ...AVISO)

    mockBroadcast.mockClear()
    retryMock.mockResolvedValueOnce({ order: { orderNumber: '7' }, items: [], compedAmount: 100, totals: {}, recorte: { retiradas: [] } })
    await compWholeOrder({ venueId: VENUE, orderId: ORDEN, reason: 'Cortesía', staffId: 'cstaff' })
    expect(mockBroadcast).toHaveBeenCalledWith(VENUE, ...AVISO)

    mockBroadcast.mockClear()
    retryMock.mockRejectedValueOnce(new Error('candado'))
    await expect(compWholeOrder({ venueId: VENUE, orderId: ORDEN, reason: 'Cortesía' })).rejects.toThrow('candado')
    expect(mockBroadcast).not.toHaveBeenCalled()
  })

  it('cambiar comensales (puede poner o quitar el cargo automático): avisa; si falla, no (Codex r3 #1)', async () => {
    // hz:1b1ff063:D1: corre por `withDeadlockRetry` (puede devolver usos de descuentos al cambiar de clienta).
    retryMock.mockResolvedValueOnce({ data: { covers: 8 }, affectedServiceChargeIds: ['cosc'], descuentosQuitados: [] })
    await updateOrderDetails(VENUE, ORDEN, { covers: 8 })
    expect(mockBroadcast).toHaveBeenCalledWith(VENUE, ...AVISO)

    // El mismo cambio reenviado por la cola no mueve ningún cargo: no avisa otra vez (Codex r4 #1).
    mockBroadcast.mockClear()
    retryMock.mockResolvedValueOnce({ data: { covers: 8 }, affectedServiceChargeIds: [], descuentosQuitados: [] })
    await updateOrderDetails(VENUE, ORDEN, { covers: 8 })
    expect(mockBroadcast).not.toHaveBeenCalled()

    // hz:1b1ff063:D1: el cambio de clienta quitó un descuento de la anterior ⇒ el total cambió: avisa.
    mockBroadcast.mockClear()
    retryMock.mockResolvedValueOnce({
      data: { customerId: 'cust-b' },
      affectedServiceChargeIds: [],
      descuentosQuitados: [{ orderDiscountId: 'cod1', discountId: 'cd1', name: 'Premio de referidos' }],
    })
    await updateOrderDetails(VENUE, ORDEN, { customerId: 'cust-b' })
    expect(mockBroadcast).toHaveBeenCalledWith(VENUE, ...AVISO)

    mockBroadcast.mockClear()
    retryMock.mockRejectedValueOnce(new Error('candado'))
    await expect(updateOrderDetails(VENUE, ORDEN, { covers: 7 })).rejects.toThrow('candado')
    expect(mockBroadcast).not.toHaveBeenCalled()
  })

  it('cargo automático guardado DESPUÉS de la ronda o de abrir la mesa: avisa si puso o quitó uno (Codex r4 #2)', async () => {
    prismaMock.$transaction.mockResolvedValueOnce({ total: 110 } as any)
    await syncAutomaticServiceCharges(VENUE, ORDEN)
    expect(mockBroadcast).toHaveBeenCalledWith(VENUE, ...AVISO)

    mockBroadcast.mockClear()
    prismaMock.$transaction.mockResolvedValueOnce(null as any)
    await syncAutomaticServiceCharges(VENUE, ORDEN)
    expect(mockBroadcast).not.toHaveBeenCalled()
  })

  it('fusionar cuentas: avisa también por la cuenta DESTINO, que sigue abierta (Codex r4 #3)', async () => {
    await publishMergedOrders(VENUE, {
      source: { id: 'csource00000000000000000a', orderNumber: '1' },
      target: { id: ORDEN },
      itemsCount: 2,
      hadBoundTable: true,
      tables: [],
    } as any)
    expect(mockBroadcast).toHaveBeenCalledWith(VENUE, ...AVISO)
  })

  it('separar o dividir por puesto: avisa después de guardar; si falla, no (hz:d9cc7052:D2)', async () => {
    const partes = {
      source: { id: ORDEN, orderNumber: '1' },
      newOrder: { id: 'cnueva0000000000000000000', orderNumber: '2' },
      movedCount: 1,
      sourceTotals: { total: 60, version: 2 },
      newTotals: { total: 40, version: 2 },
      seats: [1, 2],
      seatsToMove: [2],
      results: [{ id: 'cnueva0000000000000000000', orderNumber: '2', seat: 2, total: 40 }],
    }
    for (const [separar, guardado] of [
      [() => splitOrderItems(VENUE, ORDEN, ['i1'], 'cstaff'), { hecha: partes }], // o { rechazo }: la cola guarda su desenlace
      [() => splitOrderBySeat(VENUE, ORDEN, 'cstaff'), partes],
    ] as const) {
      mockBroadcast.mockClear()
      retryMock.mockResolvedValueOnce(guardado)
      await separar()
      expect(mockBroadcast).toHaveBeenCalledWith(VENUE, ...AVISO)

      mockBroadcast.mockClear()
      retryMock.mockRejectedValueOnce(new Error('candado'))
      await expect(separar()).rejects.toThrow('candado')
      expect(mockBroadcast).not.toHaveBeenCalled()
    }
  })

  it('revisar cortesía pendiente: avisa sólo si la aplicó (Codex r4 #4)', async () => {
    const parse = jest.spyOn(cortesiaPendiente.cortesiaPendienteInputSchema, 'safeParse')
    parse.mockReturnValue({
      success: true,
      data: { externalId: 'ext-1', lines: [{ externalId: 'l1' }], confirm: true, expected: {} },
    } as any)
    prismaMock.order.findUnique.mockResolvedValue({ id: ORDEN } as any)
    const actor = { actorId: 'cstaff00000000000000000a' }

    retryMock.mockResolvedValueOnce({ outcome: 'APPLIED', originalPaymentKey: 'k', snapshot: {} })
    await cortesiaPendiente.revisarCortesiaPendiente(VENUE, actor, {})
    expect(mockBroadcast).toHaveBeenCalledWith(VENUE, ...AVISO)

    mockBroadcast.mockClear()
    retryMock.mockResolvedValueOnce({ outcome: 'ALREADY_APPLIED', originalPaymentKey: 'k', snapshot: {} })
    await cortesiaPendiente.revisarCortesiaPendiente(VENUE, actor, {})
    expect(mockBroadcast).not.toHaveBeenCalled()
    parse.mockRestore()
  })

  it('quitar el descuento de mesa avisa', async () => {
    const quitado = { row: { name: 'Promo', taxReduction: 0 }, refund: null, stampRefund: null, totals: { total: 100 }, regresaron: [] }
    retryMock.mockResolvedValueOnce(quitado)
    await removeOrderDiscount(VENUE, ORDEN, 'cod', 'cstaff')
    expect(mockBroadcast).toHaveBeenCalledWith(VENUE, ...AVISO)
  })

  it('cargo por servicio: poner y quitar avisan después de guardar; si falla, no', async () => {
    const tx = diferido<unknown>()
    // hz:1c2e2347:D7: poner corre por `withDeadlockRetry`, como la cortesía; quitar sigue abriendo su transacción directo.
    retryMock.mockReturnValueOnce(tx.promesa)
    const aplicado = applyServiceCharge(VENUE, ORDEN, 'csc', 'cstaff')
    await Promise.resolve()
    expect(mockBroadcast).not.toHaveBeenCalled()
    tx.resolver({ charge: { name: 'Servicio' }, amount: 10, totals: { total: 110 } })
    await aplicado
    expect(mockBroadcast).toHaveBeenCalledWith(VENUE, ...AVISO)

    mockBroadcast.mockClear()
    prismaMock.$transaction.mockResolvedValueOnce({ row: { name: 'Servicio' }, totals: { total: 100 } } as any)
    await removeServiceCharge(VENUE, ORDEN, 'cosc', 'cstaff')
    expect(mockBroadcast).toHaveBeenCalledWith(VENUE, ...AVISO)

    mockBroadcast.mockClear()
    prismaMock.$transaction.mockRejectedValueOnce(new Error('candado'))
    await expect(removeServiceCharge(VENUE, ORDEN, 'cosc', 'cstaff')).rejects.toThrow('candado')
    expect(mockBroadcast).not.toHaveBeenCalled()
  })
})

describe('mobile · controladores con llave de operación', () => {
  const terminal = (appliedNow: boolean) => ({ kind: 'TERMINAL', envelope: { outcome: 'APPLIED' }, appliedNow, audit: {} })
  const casos: Array<[string, (req: any, res: any, next: any) => Promise<unknown>, Record<string, string>, Record<string, unknown>]> = [
    ['poner descuento', orderMobileController.applyOrderDiscount, {}, { discountId: 'cdiscount0000000000000000' }],
    ['quitar descuento', orderMobileController.removeOrderDiscount, { orderDiscountId: 'cod000000000000000000000a' }, {}],
    ['poner cargo', serviceChargeMobileController.applyServiceCharge, {}, { serviceChargeId: 'csc000000000000000000000a' }],
    ['quitar cargo', serviceChargeMobileController.removeServiceCharge, { orderServiceChargeId: 'cosc00000000000000000000a' }, {}],
    ['cortesía de un producto', orderMobileController.compOrderItem, { itemId: 'citem00000000000000000000' }, { reason: 'Cumpleaños' }],
    ['cortesía de la cuenta', orderMobileController.compWholeOrder, {}, { reason: 'Cortesía' }],
    ['cambiar comensales', orderMobileController.updateOrderDetails, {}, { covers: 8 }],
    ['separar cuenta', orderMobileController.splitOrder, {}, { itemIds: ['citem00000000000000000000'] }],
    ['dividir por puesto', orderMobileController.splitOrderBySeat, {}, {}],
  ]

  it.each(casos)('%s: avisa cuando se aplicó ahora; la respuesta repetida no avisa otra vez', async (_n, controlador, params, body) => {
    operacionMock.mockReturnValue({ id: 'op' })
    ejecutarMock.mockResolvedValueOnce(terminal(true))
    await controlador(pedido(params, body), respuesta(), jest.fn())
    expect(mockBroadcast).toHaveBeenCalledWith(VENUE, ...AVISO)

    mockBroadcast.mockClear()
    ejecutarMock.mockResolvedValueOnce(terminal(false))
    await controlador(pedido(params, body), respuesta(), jest.fn())
    expect(mockBroadcast).not.toHaveBeenCalled()
  })
})
