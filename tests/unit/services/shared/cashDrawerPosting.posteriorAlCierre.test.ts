/**
 * hz:de3ca3e4:D1 (v10.2, P2): el movimiento que entra a una caja que, bajo su candado de fila, ya está CERRADA (con o sin conteo) se
 * marca `posteriorAlCierre` al escribirse. De ahí sale «Llegó después de firmar» y el aviso al gerente. Lo que entra a una caja abierta
 * no se marca, y el camino de siempre (caja abierta, sin caja destino) no gana consultas.
 */
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn().mockResolvedValue(undefined) }))

import { Prisma } from '@prisma/client'
import { postCashRefundToDrawer, postCashSaleToDrawer } from '@/services/shared/cashDrawerPosting'
import { prismaMock } from '../../../__helpers__/setup'

const VENUE = 'venue-1'
const SESSION = 'drawer-1'

const sale = (over: Record<string, unknown> = {}) => ({
  venueId: VENUE,
  paymentId: 'payment-1',
  caja: { tipo: 'PRINCIPAL' as const },
  method: 'CASH',
  status: 'COMPLETED',
  type: 'REGULAR',
  amount: '100.00',
  tipAmount: '0.00',
  staffId: 'staff-1',
  staffName: 'Cajero',
  orderId: 'order-1',
  ...over,
})

const drawer = (over: Record<string, unknown> = {}) => ({
  id: SESSION,
  venueId: VENUE,
  status: 'CLOSED',
  shiftId: null,
  actualAmount: new Prisma.Decimal('1000.00'),
  overShort: new Prisma.Decimal('0.00'),
  startingAmount: new Prisma.Decimal('1000.00'),
  events: [],
  ...over,
})

function world(sesion: ReturnType<typeof drawer>) {
  // El candado sólo toma la fila si coincide con lo pedido (el camino de siempre la pide ABIERTA).
  const lock = jest.fn(async ({ where }: any) => ({ count: where.status && where.status !== sesion.status ? 0 : 1 }))
  const findFirst = jest.fn().mockResolvedValue(sesion)
  const createMany = jest.fn().mockResolvedValue({ count: 1 })
  const tx = {
    // Codex v12 r1 #9: el candado por pago que comparte con el barrido de avisos.
    $executeRaw: jest.fn().mockResolvedValue(0),
    cashDrawerSession: { updateMany: lock, findFirst },
    cashDrawerEvent: { createMany, findMany: jest.fn().mockResolvedValue([]) },
    shift: { findFirst: jest.fn().mockResolvedValue(null), updateMany: jest.fn() },
    activityLog: { create: jest.fn().mockResolvedValue({}) },
  }
  ;(prismaMock as any).cashDrawerSession = {
    findFirst: jest.fn().mockResolvedValue({ id: SESSION }),
    updateMany: jest.fn(),
  }
  ;(prismaMock as any).cashDrawerEvent = { createMany: jest.fn(), findFirst: jest.fn().mockResolvedValue(null) }
  ;(prismaMock as any).$transaction = jest.fn((fn: any) => fn(tx))
  return { tx, lock, findFirst, createMany }
}

const filas = (createMany: jest.Mock) => createMany.mock.calls[0][0].data as Array<Record<string, unknown>>

beforeEach(() => jest.clearAllMocks())

describe('P2 · la marca nace al escribir sobre una caja cerrada', () => {
  it('🔴 el barrido que repone en una caja CERRADA y contada marca el movimiento', async () => {
    const w = world(drawer())
    expect(await postCashSaleToDrawer(sale({ targetSessionId: SESSION }) as any)).toBe('POSTED')
    expect(filas(w.createMany)[0]).toMatchObject({ type: 'CASH_SALE', posteriorAlCierre: true })
    // #9: antes de escribir, el mismo candado por pago que toma el barrido de avisos.
    const [cadenas, ...valores] = w.tx.$executeRaw.mock.calls[0]
    expect(cadenas.join('?')).toMatch(/pg_advisory_xact_lock\(hashtext\(\?\)\)/)
    expect(valores).toEqual([expect.stringMatching(/^aviso-caja:pago:/)])
    expect(w.tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(w.createMany.mock.invocationCallOrder[0])
  })

  it('🔴 también sobre una caja CERRADA sin conteo (cierre automático): «Llegó después del cierre»', async () => {
    const w = world(drawer({ actualAmount: null, overShort: null }))
    expect(await postCashSaleToDrawer(sale({ targetSessionId: SESSION }) as any)).toBe('POSTED')
    expect(filas(w.createMany)[0]).toMatchObject({ posteriorAlCierre: true })
  })

  it('🔴 la venta que entra a la caja que cerró el sistema sin conteo (S3) se marca', async () => {
    const w = world(drawer({ actualAmount: null, overShort: null }))
    expect(await postCashSaleToDrawer(sale({ targetSessionId: SESSION }) as any)).toBe('POSTED')
    expect(filas(w.createMany)[0]).toMatchObject({ posteriorAlCierre: true })
  })

  it('con S3 pero la caja sigue ABIERTA bajo el candado: no se marca', async () => {
    const w = world(drawer({ status: 'OPEN', actualAmount: null, overShort: null }))
    expect(await postCashSaleToDrawer(sale({ targetSessionId: SESSION }) as any)).toBe('POSTED')
    expect(filas(w.createMany)[0].posteriorAlCierre).toBeUndefined()
  })

  it('el barrido sobre una caja que sigue ABIERTA no la marca', async () => {
    const w = world(drawer({ status: 'OPEN', actualAmount: null, overShort: null }))
    expect(await postCashSaleToDrawer(sale({ targetSessionId: SESSION }) as any)).toBe('POSTED')
    expect(filas(w.createMany)[0].posteriorAlCierre).toBeUndefined()
  })

  it('el reembolso repuesto en una caja CERRADA se marca', async () => {
    const w = world(drawer())
    const outcome = await postCashRefundToDrawer({
      venueId: VENUE,
      refundPaymentId: 'refund-1',
      caja: { tipo: 'PRINCIPAL' },
      method: 'CASH',
      amount: '-50.00',
      tipAmount: '0.00',
      staffId: 'staff-1',
      staffName: 'Cajero',
      orderId: 'order-1',
      targetSessionId: SESSION,
    } as any)
    expect(outcome).toBe('POSTED')
    expect(filas(w.createMany)[0]).toMatchObject({ type: 'PAY_OUT', posteriorAlCierre: true })
  })

  it('regresión: la venta en vivo (caja abierta, sin caja destino) no se marca ni gana consultas', async () => {
    const w = world(drawer({ status: 'OPEN' }))
    expect(await postCashSaleToDrawer(sale() as any)).toBe('POSTED')
    expect(filas(w.createMany)[0].posteriorAlCierre).toBeUndefined()
    expect(w.lock.mock.calls[0][0].where).toMatchObject({ id: SESSION, venueId: VENUE, status: 'OPEN' })
    expect(w.findFirst).not.toHaveBeenCalled()
  })
})
