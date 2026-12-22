import { prismaMock } from '../../../__helpers__/setup'
import { guardarComandasBorradas, retirarComandasDeVentaAnulada } from '@/services/kds/kitchenTicketAuthoring.service'

describe('cancelled account preserves preparation history', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.$queryRaw.mockResolvedValue([])
    prismaMock.kdsOrder.findMany.mockResolvedValue([])
    prismaMock.kdsOrderItem.findMany.mockImplementation(async (args: any) =>
      args.where?.kdsOrder?.preparationVersion === 1
        ? [
            {
              id: 'prepared-line',
              kdsOrderId: 'ticket-new',
              quantity: 5,
              preparationRevision: 4,
              preparation: { HELD: 1, PENDING: 1, PREPARING: 1, READY: 1, DELIVERED: 1, CANCELLED: 0 },
            },
          ]
        : [],
    )
    prismaMock.kdsOrderItem.updateMany.mockResolvedValue({ count: 1 })
  })
  it('cancels outstanding quantities, keeps delivered quantities and records the actor', async () => {
    await retirarComandasDeVentaAnulada(prismaMock as any, 'venue-a', 'order-a', { staffId: 'staff-a', reason: 'Cuenta anulada' })
    expect(prismaMock.kdsOrderItem.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'prepared-line', preparationRevision: 4 }),
        data: {
          preparationRevision: { increment: 1 },
          preparation: { HELD: 0, PENDING: 0, PREPARING: 0, READY: 0, DELIVERED: 1, CANCELLED: 4 },
        },
      }),
    )
    expect(prismaMock.kdsOrderItem.deleteMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { kdsOrder: expect.objectContaining({ venueId: 'venue-a', orderId: 'order-a', preparationVersion: 0 }) },
      }),
    )
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ staffId: 'staff-a', action: 'KITCHEN_ORDER_CANCEL' }),
      }),
    )
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
  })
})

// hz:nube0000:na45839e: la pantalla de cocina ya no debe verla, pero el historial de cocina sí dice qué se canceló.
describe('una comanda sin tiempos se borra al cancelar la cuenta y queda en la bitácora', () => {
  const comanda = {
    id: 'ticket-old',
    venueId: 'venue-a',
    orderId: 'order-a',
    orderNumber: 'F-1',
    status: 'NEW',
    preparationVersion: 0,
    printStationId: 'station-a',
    createdAt: new Date('2026-12-10T20:00:00Z'),
  }
  const items = [{ id: 'line-old', kdsOrderId: 'ticket-old', productName: 'Sopa', quantity: 2, preparation: null }]
  const deLaCuenta = { venueId: 'venue-a', orderId: 'order-a' }

  /** La base: sólo contesta a quien pide la comanda con sus productos, y sin lo que se le pide omitir. */
  const hayComandas = (...comandas: object[]) =>
    prismaMock.kdsOrder.findMany.mockImplementation(async ({ include, omit = {} }: any) =>
      include?.items ? comandas.map(c => ({ ...Object.fromEntries(Object.entries(c).filter(([k]) => !omit[k])), items })) : [],
    )

  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.$queryRaw.mockResolvedValue([])
    prismaMock.kdsOrderItem.findMany.mockResolvedValue([])
    hayComandas({ ...comanda, customerName: 'Ana', customerContact: '5500000000' })
  })

  it('un renglón por comanda, con la fila y sus productos, sin nombre ni contacto del cliente', async () => {
    await guardarComandasBorradas(prismaMock as any, deLaCuenta, { staffId: 'staff-a', reason: 'Se fue' })
    expect(prismaMock.kdsOrder.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: deLaCuenta, take: 100 }))
    expect(prismaMock.activityLog.createMany.mock.calls).toEqual([
      [
        {
          data: [
            {
              venueId: 'venue-a',
              staffId: 'staff-a',
              action: 'KITCHEN_ORDER_CANCEL',
              entity: 'KdsOrder',
              entityId: 'ticket-old',
              data: { orderId: 'order-a', reason: 'Se fue', _comanda: comanda, _productos: items },
            },
          ],
        },
      ],
    ])
  })

  it('sin comandas no escribe', async () => {
    hayComandas()
    await guardarComandasBorradas(prismaMock as any, deLaCuenta, {})
    expect(prismaMock.activityLog.createMany).not.toHaveBeenCalled()
  })

  it('al cancelar la cuenta se guarda antes de borrarla, y sólo la que se borra', async () => {
    await retirarComandasDeVentaAnulada(prismaMock as any, 'venue-a', 'order-a', { staffId: 'staff-a', reason: 'Se fue' })
    const [{ where }] = prismaMock.kdsOrder.deleteMany.mock.calls[0]
    expect(prismaMock.kdsOrder.findMany).toHaveBeenCalledWith(expect.objectContaining({ where, include: { items: true } }))
    const guardada = prismaMock.activityLog.createMany.mock
    expect(guardada.calls[0][0].data).toMatchObject([{ staffId: 'staff-a', entityId: 'ticket-old', data: { reason: 'Se fue' } }])
    for (const borrado of [prismaMock.kdsOrderItem.deleteMany, prismaMock.kdsOrder.deleteMany])
      expect(guardada.invocationCallOrder[0]).toBeLessThan(borrado.mock.invocationCallOrder[0])
  })
})
