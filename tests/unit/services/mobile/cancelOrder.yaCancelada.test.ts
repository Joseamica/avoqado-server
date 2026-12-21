/**
 * hz:95925cb6:D1 — cancelar otra vez una cuenta que YA está cancelada (la respuesta de la primera se perdió y la app, la TPV o la
 * cola la vuelven a mandar). Contesta como antes (200), pero no vuelve a escribir la cuenta (ni pisa su motivo), ni a registrar
 * ORDER_CANCELLED, ni a avisar ORDER_UPDATED. Quien pide el 409 (`rechazarYaCancelada`: el panel, la limpieza) lo sigue recibiendo.
 */
const broadcastToVenue = jest.fn()
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => ({ broadcastToVenue })) },
}))

import { prismaMock } from '@tests/__helpers__/setup'
import * as orderMobileService from '@/services/mobile/order.mobile.service'

const { logAction } = require('@/services/dashboard/activity-log.service')

const VENUE = 'venue-1'
const ORDER = 'order-1'

function cuentaCon(status: string, tableId: string | null = null) {
  prismaMock.order.findMany.mockResolvedValue([
    { id: ORDER, tableId, status, paymentStatus: 'PENDING', createdAt: new Date('2026-12-01T00:00:00Z') },
  ] as any)
  prismaMock.order.findUnique.mockResolvedValue({
    id: ORDER,
    source: 'POS',
    posRawData: null,
    paymentStatus: 'PENDING',
    status,
    version: 3,
    paidAmount: 0,
    tipAmount: 0,
    tableId,
  } as any)
}

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.order.update.mockResolvedValue({ id: ORDER, status: 'CANCELLED', tableId: null } as any)
  prismaMock.order.updateMany.mockResolvedValue({ count: 0 } as any)
  prismaMock.table.findMany.mockResolvedValue([])
  prismaMock.kdsOrder.findMany.mockResolvedValue([])
  prismaMock.kdsOrderItem.findMany.mockResolvedValue([])
  prismaMock.payment.count.mockResolvedValue(0)
  prismaMock.terminalPaymentRequest.findFirst.mockResolvedValue(null)
  prismaMock.$queryRaw.mockImplementation(async (query: unknown) => {
    const sql = Array.isArray(query) ? query.join(' ') : ((query as any)?.strings?.join(' ') ?? '')
    if (sql.includes('"OrderDiscount"')) return []
    if (sql.includes('"KdsOrderItem"')) return []
    if (sql.includes('FROM "Venue"')) return [{ id: VENUE }]
    if (sql.includes('FROM "Order"')) return [{ id: ORDER }]
    if (sql.includes('pg_advisory_xact_lock')) return []
    if (sql.includes('FROM "Table"')) return [{ id: 'mesa-7' }]
    throw new Error('SQL inesperado en la cancelación')
  })
})

describe('cancelOrder sobre una cuenta ya cancelada (respuesta perdida)', () => {
  it('🔴 no la vuelve a escribir, no registra ORDER_CANCELLED otra vez y no vuelve a avisar', async () => {
    cuentaCon('CANCELLED')

    await expect(orderMobileService.cancelOrder(VENUE, ORDER, 'otro motivo', 'staff-1')).resolves.toBeUndefined()

    expect(prismaMock.order.update).not.toHaveBeenCalled()
    // Sólo se limpia la marca de «por mandar a cocina» si quedó puesta (D38); nada más de la cuenta.
    expect(prismaMock.order.updateMany).toHaveBeenCalledWith({
      where: { id: ORDER, venueId: VENUE, kitchenPendingAt: { not: null } },
      data: { kitchenPendingAt: null },
    })
    expect(logAction).not.toHaveBeenCalled()
    expect(broadcastToVenue).not.toHaveBeenCalled()
  })

  it('🔴 la cola deja su huella igual (la operación sí llegó a su efecto) y la transacción dice que ya estaba', async () => {
    cuentaCon('CANCELLED')
    const huella = jest.fn()

    const result = await orderMobileService.cancelOrderInTransaction(prismaMock as any, VENUE, ORDER, 'x', 'staff-1', huella)

    // Permisos 4e-2 (hz:1c2e2347:D7): la huella también sabe que ya estaba (ahí no se gasta el PIN de un gerente).
    expect(huella).toHaveBeenCalledWith(prismaMock, { orderId: ORDER, yaEstabaCancelada: true })
    expect(result).toMatchObject({ orderId: ORDER, yaEstabaCancelada: true, tpvTableFreed: false })
    expect(prismaMock.order.update).not.toHaveBeenCalled()
  })

  it('🔴 la mesa que todavía la señala (p. ej. «Cancelada» desde el panel) se repara y se avisa; la TPV recibe tableFreed', async () => {
    cuentaCon('CANCELLED', 'mesa-7')
    prismaMock.table.findMany.mockResolvedValue([{ id: 'mesa-7', number: '7', status: 'OCCUPIED', currentOrderId: ORDER }] as any)
    prismaMock.table.update.mockResolvedValue({ id: 'mesa-7', number: '7', status: 'AVAILABLE', currentOrderId: null } as any)

    const result = await orderMobileService.cancelOrderInTransaction(prismaMock as any, VENUE, ORDER, undefined, 'staff-1')
    await orderMobileService.publishCancelledOrder(VENUE, result, 'staff-1')

    expect(prismaMock.table.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'mesa-7' }, data: { status: 'AVAILABLE', currentOrderId: null } }),
    )
    expect(result.tpvTableFreed).toBe(true)
    expect(prismaMock.order.update).not.toHaveBeenCalled()
    expect(logAction).not.toHaveBeenCalled()
    expect(broadcastToVenue).toHaveBeenCalledTimes(1)
    expect(broadcastToVenue).toHaveBeenCalledWith(
      VENUE,
      expect.anything(),
      expect.objectContaining({ tableId: 'mesa-7', status: 'AVAILABLE' }),
    )
  })

  it('🔴 un pedido de Rappi ya cancelado sigue rechazándose como siempre (lo cancela el proveedor)', async () => {
    cuentaCon('CANCELLED')
    prismaMock.order.findUnique.mockResolvedValue({
      id: ORDER,
      source: 'RAPPI',
      posRawData: null,
      paymentStatus: 'PENDING',
      status: 'CANCELLED',
      version: 3,
      paidAmount: 0,
      tipAmount: 0,
      tableId: null,
    } as any)

    await expect(orderMobileService.cancelOrder(VENUE, ORDER, 'x', 'staff-1')).rejects.toMatchObject({ code: 'RAPPI_CANCEL_IN_PROVIDER' })
    expect(logAction).not.toHaveBeenCalled()
  })

  it('quien pide el 409 lo sigue recibiendo (`rechazarYaCancelada`)', async () => {
    cuentaCon('CANCELLED')

    await expect(
      orderMobileService.cancelOrderInTransaction(prismaMock as any, VENUE, ORDER, undefined, 'staff-1', undefined, {
        rechazarYaCancelada: true,
      }),
    ).rejects.toMatchObject({ code: 'ORDER_ALREADY_CANCELLED' })
    expect(prismaMock.order.update).not.toHaveBeenCalled()
  })

  it('regresión: una cuenta abierta se cancela, se registra y se avisa como siempre', async () => {
    cuentaCon('CONFIRMED')

    await orderMobileService.cancelOrder(VENUE, ORDER, 'La abrí por error', 'staff-1')

    expect(prismaMock.order.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { status: 'CANCELLED', kitchenPendingAt: null, specialRequests: 'Cancelada: La abrí por error' } }),
    )
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'ORDER_CANCELLED', entityId: ORDER }))
    expect(broadcastToVenue).toHaveBeenCalledWith(VENUE, expect.anything(), { orderId: ORDER, status: 'CANCELLED' })
  })
})
