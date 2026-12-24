/**
 * Cuenta con nombre en una ficha de barra: al separar artículos o dividir por asiento, la cuenta nueva lleva el nombre de la de
 * origen («Juan»; por asiento «Juan · Asiento 2»). En una mesa del plano, como hoy. (La ronda tardía: assignTable.test.)
 */
jest.mock('@/services/venueSalesGuard', () => ({ __esModule: true, assertVenueSalesEnabled: jest.fn() }))
jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))
jest.mock('@/services/shared/tableOrderLock', () => ({ __esModule: true, lockTableOrderScope: jest.fn().mockResolvedValue({}) }))
jest.mock('@/services/mobile/comp-item.mobile.service', () => ({ recalculateOrderTotals: jest.fn().mockResolvedValue({ total: 0 }) }))

import { splitOrderBySeatInTransaction, splitOrderItemsInTransaction } from '@/services/mobile/order.mobile.service'
import { prismaMock } from '../../../__helpers__/setup'
// D3 (hz:bfdfe409:D3): separar, dividir y fusionar leen los cobros registrados y pasan el origen por la puerta de lo que baja el
// total; aquí no hay cobros ni terminal (lo prueban las de integración, `quitarConAbono`).
jest.mock('@/services/shared/cuentaConAbono', () => ({
  ...jest.requireActual('@/services/shared/cuentaConAbono'),
  abonoDeLaCuentaEnTx: jest.fn(),
  alBajarElTotalEnTx: jest.fn(),
}))

const V = 'venue-1'

function origen(isTabSlot: boolean, items: Array<{ id: string; seat?: number }>) {
  prismaMock.order.findFirst.mockResolvedValue({
    id: 'origen',
    orderNumber: 'A-1',
    clientCreatedAt: null,
    status: 'PENDING',
    paymentStatus: 'PENDING',
    tableId: 'ficha-1',
    covers: 2,
    cobrosPorServicioQuitados: [],
    servedById: 's1',
    type: 'DINE_IN',
    paidAmount: 0,
    shiftId: null,
    contratoDePrecio: 'IVA_INCLUIDO',
    payLater: false,
    kitchenPendingAt: null,
    customerId: null,
    orderCustomers: [],
    originSystem: 'AVOQADO',
    areaTicketCheckoutSession: null,
    customerName: 'Juan',
    table: { isTabSlot },
    items: items.map(i => ({ orderPromotionId: null, areaTicketLineId: null, releasedAreaTicketLineId: null, seat: null, ...i })),
    orderDiscounts: [],
    serviceCharges: [],
  } as any)
}

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.$queryRaw.mockResolvedValue([])
  prismaMock.order.count.mockResolvedValue(0)
  prismaMock.onlineOrder.findFirst.mockResolvedValue(null)
  prismaMock.order.create.mockResolvedValue({ id: 'nueva', orderNumber: 'A-2', version: 1 } as any)
  prismaMock.orderItem.updateMany.mockResolvedValue({ count: 1 } as any)
  // T-S (hz:cf2c4372:D4): lo que separar lee para partir, exigir que cuadre y sacar la huella; aquí sin cargos, sin canjes y en ceros.
  prismaMock.orderServiceCharge.findMany.mockResolvedValue([])
  prismaMock.couponRedemption.findMany.mockResolvedValue([])
  prismaMock.order.findMany.mockResolvedValue([])
  prismaMock.order.findUnique.mockResolvedValue({ id: 'origen' } as any)
  prismaMock.serviceCharge.findMany.mockResolvedValue([])
})

const nombreCreado = (n = 0) => (prismaMock.order.create.mock.calls[n][0] as any).data.customerName

describe('separar artículos', () => {
  it('en una ficha, la cuenta nueva lleva el nombre de la de origen', async () => {
    origen(true, [{ id: 'i1' }, { id: 'i2' }])
    await splitOrderItemsInTransaction(prismaMock, V, 'origen', ['i2'], 's1')
    expect(nombreCreado()).toBe('Juan')
  })

  it('en una mesa del plano, como hoy: sin nombre', async () => {
    origen(false, [{ id: 'i1' }, { id: 'i2' }])
    await splitOrderItemsInTransaction(prismaMock, V, 'origen', ['i2'], 's1')
    expect(nombreCreado()).toBeUndefined()
  })
})

describe('dividir por asiento', () => {
  it('en una ficha, «<nombre> · Asiento N»', async () => {
    origen(true, [
      { id: 'i1', seat: 1 },
      { id: 'i2', seat: 2 },
    ])
    await splitOrderBySeatInTransaction(prismaMock, V, 'origen', 's1')
    expect(nombreCreado()).toBe('Juan · Asiento 2')
  })

  it('en una mesa del plano, como hoy: «Asiento N»', async () => {
    origen(false, [
      { id: 'i1', seat: 1 },
      { id: 'i2', seat: 2 },
    ])
    await splitOrderBySeatInTransaction(prismaMock, V, 'origen', 's1')
    expect(nombreCreado()).toBe('Asiento 2')
  })
})
