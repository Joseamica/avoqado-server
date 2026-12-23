/**
 * «Órdenes» de cada persona en Reportes de la terminal cuenta ÓRDENES, no cobros (hz:3f3a16d1:D3).
 * Una cuenta dividida en 3 pagos salía como 3 órdenes y su «Ticket Promedio» a la tercera parte.
 */
import prisma from '@/utils/prismaClient'
import { getShiftsSummary } from '@/services/tpv/shift.tpv.service'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    shift: { findMany: jest.fn() },
    payment: { findMany: jest.fn() },
    order: { count: jest.fn() },
    review: { count: jest.fn() },
  },
}))

const m = prisma as unknown as {
  shift: { findMany: jest.Mock }
  payment: { findMany: jest.Mock }
  order: { count: jest.Mock }
  review: { count: jest.Mock }
}

const cobro = (persona: string, orderId: string, amount: number, extra: object = {}) => ({
  id: `${orderId}-${amount}`,
  orderId,
  type: 'REGULAR',
  amount,
  tipAmount: 0,
  method: 'CASH',
  createdAt: new Date('2026-12-23T18:00:00Z'),
  processedById: persona,
  processedBy: { id: persona, firstName: persona, lastName: 'X' },
  order: { items: [] },
  ...extra,
})

/** Los mismos cobros llegan por un turno o sueltos (negocio sin turnos): las dos ramas suman a la misma persona. */
const resumen = async (enTurno: object[], sueltos: object[]) => {
  m.shift.findMany.mockResolvedValue([{ orders: [], payments: enTurno }])
  m.payment.findMany.mockResolvedValue(sueltos)
  m.order.count.mockResolvedValue(0)
  m.review.count.mockResolvedValue(0)
  const { staffSales } = await getShiftsSummary('venue-1', {})
  return Object.fromEntries(staffSales.map(s => [s.staffId, { ordenes: s.totalOrders, venta: s.totalSales }]))
}

describe('getShiftsSummary — «Órdenes» por persona', () => {
  const dividida = [cobro('ana', 'o1', 100), cobro('ana', 'o1', 110), cobro('ana', 'o1', 90)]

  it('una cuenta dividida en 3 pagos es UNA orden, en turno y sin turno', async () => {
    expect(await resumen(dividida, [])).toEqual({ ana: { ordenes: 1, venta: 300 } })
    expect(await resumen([], dividida)).toEqual({ ana: { ordenes: 1, venta: 300 } })
  })

  it('un pago con turno y otro sin turno de la misma cuenta siguen siendo una orden', async () => {
    expect(await resumen([dividida[0]], [dividida[1], cobro('ana', 'o2', 50)])).toEqual({ ana: { ordenes: 2, venta: 260 } })
  })

  it('un reembolso baja la venta pero no suma una orden', async () => {
    const devolucion = cobro('beto', 'o1', -100, { type: 'REFUND' })
    expect(await resumen([...dividida, devolucion], [])).toEqual({
      ana: { ordenes: 1, venta: 300 },
      beto: { ordenes: 0, venta: -100 },
    })
  })

  it('cada quien cuenta la cuenta que cobró entre los dos, y la venta de una tarjeta de regalo no es una orden', async () => {
    const tarjeta = cobro('ana', 'o9', 500, { order: { items: [{ id: 'renglon' }] } })
    expect(await resumen([], [dividida[0], cobro('beto', 'o1', 200), tarjeta])).toEqual({
      ana: { ordenes: 1, venta: 100 },
      beto: { ordenes: 1, venta: 200 },
    })
  })

  it('las dos consultas piden con qué contar (sin esto el conteo sale mal en silencio)', async () => {
    await resumen([], [])
    const delTurno = m.shift.findMany.mock.calls.at(-1)[0].include.payments.select
    const suelto = m.payment.findMany.mock.calls.at(-1)[0].select
    for (const select of [delTurno, suelto]) expect(select).toMatchObject({ orderId: true, type: true })
  })
})
