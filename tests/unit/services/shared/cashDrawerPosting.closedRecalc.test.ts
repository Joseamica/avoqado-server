/**
 * hz:de3ca3e4:D1 (plan v11 C, C1): el corte firmado no se mueve.
 *
 * Antes (Task 5o) el barrido que reponía un cobro en una caja YA CERRADA y contada recalculaba su `overShort` y el `cashDifference` del
 * turno ligado («Caja ajustada después del cierre»: sobrante $100 → $0). Con C el movimiento entra marcado `posteriorAlCierre`, la
 * diferencia firmada de la caja y del turno se quedan como las firmó la persona, y la bitácora dice «llegó después», sin cifras nuevas.
 */
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn().mockResolvedValue(undefined) }))

import { Prisma } from '@prisma/client'
import { logAction } from '@/services/dashboard/activity-log.service'
import { postCashSaleToDrawer } from '@/services/shared/cashDrawerPosting'
import { prismaMock } from '../../../__helpers__/setup'

const VENUE = 'venue-1'
const SESSION = 'drawer-closed-1'

const sale = (over: Record<string, unknown> = {}) => ({
  venueId: VENUE,
  paymentId: 'payment-late-1',
  caja: { tipo: 'PRINCIPAL' as const },
  method: 'CASH',
  status: 'COMPLETED',
  type: 'REGULAR',
  amount: '100.00',
  tipAmount: '0.00',
  staffId: 'staff-1',
  staffName: 'Cajero',
  orderId: 'order-1',
  targetSessionId: SESSION,
  ...over,
})

const closedDrawer = (over: Record<string, unknown> = {}) => ({
  id: SESSION,
  venueId: VENUE,
  status: 'CLOSED',
  shiftId: 'shift-closed-1',
  actualAmount: new Prisma.Decimal('1100.00'),
  overShort: new Prisma.Decimal('100.00'),
  startingAmount: new Prisma.Decimal('1000.00'),
  ...over,
})

function world(options: { drawer?: ReturnType<typeof closedDrawer>; inserted?: number } = {}) {
  // El candado sólo toma la fila si coincide con lo pedido (el camino de siempre la pide ABIERTA).
  const estado = (options.drawer ?? closedDrawer()).status
  const drawerUpdateMany = jest.fn(async ({ where }: any) => ({ count: where.status && where.status !== estado ? 0 : 1 }))
  const eventCreateMany = jest.fn().mockResolvedValue({ count: options.inserted ?? 1 })
  const tx = {
    $executeRaw: jest.fn().mockResolvedValue(0),
    cashDrawerSession: { updateMany: drawerUpdateMany, findFirst: jest.fn().mockResolvedValue(options.drawer ?? closedDrawer()) },
    cashDrawerEvent: { createMany: eventCreateMany, findMany: jest.fn().mockResolvedValue([]) },
    shift: { findFirst: jest.fn(), updateMany: jest.fn() },
  }
  ;(prismaMock as any).cashDrawerSession = {
    findFirst: jest.fn().mockResolvedValue({ id: SESSION }),
    updateMany: jest.fn(),
    update: jest.fn(),
  }
  ;(prismaMock as any).cashDrawerEvent = { createMany: jest.fn(), findFirst: jest.fn().mockResolvedValue(null) }
  ;(prismaMock as any).shift = { findFirst: jest.fn(), updateMany: jest.fn() }
  ;(prismaMock as any).$transaction = jest.fn((callback: any) => callback(tx))
  return { tx, drawerUpdateMany, eventCreateMany }
}

beforeEach(() => jest.clearAllMocks())

describe('C1 · el cobro repuesto en una caja cerrada y contada no mueve su corte firmado', () => {
  it('🔴 inserta el movimiento marcado y NO reescribe overShort ni Shift.cashDifference', async () => {
    const w = world()

    expect(await postCashSaleToDrawer(sale() as any)).toBe('POSTED')

    expect(w.eventCreateMany.mock.calls[0][0].data[0]).toMatchObject({ type: 'CASH_SALE', posteriorAlCierre: true })
    // Los únicos updateMany de la caja son el candado (`updatedAt`: abierta, y como no lo estaba, la fila sin exigir estado); ninguno
    // escribe `overShort`.
    expect(w.drawerUpdateMany).toHaveBeenCalledTimes(2)
    for (const [arg] of w.drawerUpdateMany.mock.calls) expect(arg.data).toEqual({ updatedAt: expect.any(Date) })
    expect(w.tx.shift.updateMany).not.toHaveBeenCalled()
    expect((prismaMock as any).shift.updateMany).not.toHaveBeenCalled()
    expect((prismaMock as any).cashDrawerSession.update).not.toHaveBeenCalled()
  })

  it('🔴 la bitácora dice «llegó después» con el corte firmado tal cual, y ya no «Caja ajustada después del cierre»', async () => {
    world()

    await postCashSaleToDrawer(sale() as any)

    expect(logAction).toHaveBeenCalledTimes(1)
    expect(logAction).toHaveBeenCalledWith({
      staffId: 'staff-1',
      venueId: VENUE,
      action: 'CASH_DRAWER_EVENT_AFTER_CLOSE',
      entity: 'CashDrawerSession',
      entityId: SESSION,
      data: expect.objectContaining({
        cause: 'CASH_SALE',
        localId: 'srv-cash-sale:payment-late-1',
        amountPesos: '100.00',
        source: 'RECONCILER',
      }),
    })
    expect(JSON.stringify((logAction as jest.Mock).mock.calls)).not.toContain('CASH_DRAWER_ADJUSTED_AFTER_CLOSE')
    expect(JSON.stringify((logAction as jest.Mock).mock.calls)).not.toContain('overShortAfter')
  })

  it('sobre una caja cerrada SIN conteo (cierre automático) tampoco hay recálculo', async () => {
    const w = world({ drawer: closedDrawer({ actualAmount: null, overShort: null }) })

    expect(await postCashSaleToDrawer(sale() as any)).toBe('POSTED')

    expect(w.eventCreateMany.mock.calls[0][0].data[0]).toMatchObject({ posteriorAlCierre: true })
    expect(w.drawerUpdateMany).toHaveBeenCalledTimes(2)
    expect(w.tx.shift.updateMany).not.toHaveBeenCalled()
  })

  it('un duplicado (la llave ya estaba) no escribe nada ni deja bitácora', async () => {
    const w = world({ inserted: 0 })

    expect(await postCashSaleToDrawer(sale() as any)).toBe('ALREADY_POSTED')

    expect(w.drawerUpdateMany).toHaveBeenCalledTimes(2)
    expect(w.tx.shift.updateMany).not.toHaveBeenCalled()
    expect(logAction).not.toHaveBeenCalled()
  })

  it('regresión: la caja ABIERTA sólo inserta el evento, sin marca ni bitácora de «llegó después»', async () => {
    const w = world({ drawer: closedDrawer({ status: 'OPEN', actualAmount: null, overShort: null }) })

    expect(await postCashSaleToDrawer(sale() as any)).toBe('POSTED')

    expect(w.eventCreateMany.mock.calls[0][0].data[0].posteriorAlCierre).toBeUndefined()
    expect(w.drawerUpdateMany).toHaveBeenCalledTimes(1)
    expect(logAction).not.toHaveBeenCalled()
  })
})
