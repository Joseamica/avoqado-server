/**
 * El resumen de turnos de la TPV acota los pagos huérfanos cuando no hay fechas.
 *
 * Hallazgo del barrido post-incidente (2026-09-01): `getShiftsSummary` sin
 * startTime/endTime consultaba los pagos con `shiftId: null` SIN ninguna ventana.
 * Testarudo tiene 32,646 pagos huérfanos (importados de otro POS, sin turno):
 * una sola llamada sin fechas materializaba todos en el hilo único — la misma
 * clase de bomba que tumbó producción esa mañana con el detalle del venue.
 *
 * La regla que fijan estas pruebas: sin fechas, la rama de huérfanos se acota a
 * las últimas 24 horas (la pantalla de turnos de la PAX habla del día en curso).
 * Con fechas del cliente, se respetan tal cual.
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

beforeEach(() => {
  jest.clearAllMocks()
  m.shift.findMany.mockResolvedValue([])
  m.payment.findMany.mockResolvedValue([])
  m.order.count.mockResolvedValue(0)
  m.review.count.mockResolvedValue(0)
})

/**
 * La ventana va por la hora REAL (`clientCreatedAt ?? createdAt`, hz:3f3a16d1:D7). Se aplana el filtro de `dondeHoraRealEntre` a lo que
 * comprueban estas pruebas: las condiciones propias y el rango exacto, que debe ser EL MISMO para lo que trae hora del aparato y lo que no.
 * El `createdAt` ensanchado (el que usa el índice) también tiene que traer su piso, o la consulta vuelve a leer toda la historia.
 */
const plano = (where: any) => {
  const [propio, rango] = where.AND
  const [conHora, sinHora] = rango.OR
  expect(rango.OR).toEqual([{ clientCreatedAt: sinHora.createdAt }, { clientCreatedAt: null, createdAt: conHora.clientCreatedAt }])
  expect(rango.createdAt.gte.getTime()).toBe(sinHora.createdAt.gte.getTime() - 60 * 60 * 1000)
  expect(rango.createdAt.lte?.getTime()).toBe(sinHora.createdAt.lte && sinHora.createdAt.lte.getTime() + 25 * 60 * 60 * 1000)
  return { ...propio, createdAt: sinHora.createdAt }
}

const ventanaDeHuerfanos = () => {
  expect(m.payment.findMany).toHaveBeenCalledTimes(1)
  return plano(m.payment.findMany.mock.calls[0][0].where)
}

describe('getShiftsSummary — pagos huérfanos acotados', () => {
  it('sin fechas, los huérfanos se acotan a las últimas 24 horas', async () => {
    const antes = Date.now()
    await getShiftsSummary('venue-1', {})
    const despues = Date.now()

    const where = ventanaDeHuerfanos()
    expect(where.shiftId).toBeNull()
    expect(where.createdAt?.gte).toBeInstanceOf(Date)
    const gte = (where.createdAt.gte as Date).getTime()
    // gte ≈ ahora − 24 h (tolerancia por el reloj del test)
    expect(gte).toBeGreaterThanOrEqual(antes - 24 * 60 * 60 * 1000 - 5000)
    expect(gte).toBeLessThanOrEqual(despues - 24 * 60 * 60 * 1000 + 5000)
  })

  it('con fechas del cliente, la ventana del cliente manda (sin cambios)', async () => {
    await getShiftsSummary('venue-1', { startTime: '2026-08-30T00:00:00.000Z', endTime: '2026-08-30T23:59:59.000Z' })

    const where = ventanaDeHuerfanos()
    expect(where.createdAt.gte).toEqual(new Date('2026-08-30T00:00:00.000Z'))
    expect(where.createdAt.lte).toEqual(new Date('2026-08-30T23:59:59.000Z'))
  })

  it('con sólo startTime, se respeta el startTime del cliente sin inventar lte', async () => {
    await getShiftsSummary('venue-1', { startTime: '2026-08-30T00:00:00.000Z' })

    const where = ventanaDeHuerfanos()
    expect(where.createdAt.gte).toEqual(new Date('2026-08-30T00:00:00.000Z'))
    expect(where.createdAt.lte).toBeUndefined()
  })

  it('sin fechas, los turnos ABIERTOS siguen entrando aunque empezaran hace días (solapan con la ventana)', async () => {
    await getShiftsSummary('venue-1', {})

    const whereShifts = m.shift.findMany.mock.calls[0][0].where
    expect(whereShifts.OR).toEqual(expect.arrayContaining([{ endTime: null }]))
  })
})

/**
 * P2 de la auditoría de Codex (2026-09-01): acotar SOLO los pagos huérfanos dejaba un
 * resumen con ventanas incompatibles — ventas de 24 h junto a conteos de órdenes y
 * reseñas de TODA la historia, y un dateRange null/null que no declaraba nada. La regla:
 * hay UNA ventana efectiva (la del cliente, o las últimas 24 h) y los tres conteos y el
 * dateRange la comparten.
 */
describe('getShiftsSummary — UNA ventana efectiva para todo el resumen', () => {
  const DIA_MS = 24 * 60 * 60 * 1000

  it('sin fechas, el conteo de órdenes usa la MISMA ventana de 24 h', async () => {
    const antes = Date.now()
    await getShiftsSummary('venue-1', {})

    const whereOrdenes = plano(m.order.count.mock.calls[0][0].where)
    expect(whereOrdenes.createdAt?.gte).toBeInstanceOf(Date)
    const gte = (whereOrdenes.createdAt.gte as Date).getTime()
    expect(gte).toBeGreaterThanOrEqual(antes - DIA_MS - 5000)
    expect(gte).toBeLessThanOrEqual(Date.now() - DIA_MS + 5000)
  })

  it('sin fechas, el conteo de reseñas usa la MISMA ventana de 24 h', async () => {
    const antes = Date.now()
    await getShiftsSummary('venue-1', {})

    const whereResenas = m.review.count.mock.calls[0][0].where
    expect(whereResenas.createdAt?.gte).toBeInstanceOf(Date)
    const gte = (whereResenas.createdAt.gte as Date).getTime()
    expect(gte).toBeGreaterThanOrEqual(antes - DIA_MS - 5000)
    expect(gte).toBeLessThanOrEqual(Date.now() - DIA_MS + 5000)
  })

  it('sin fechas, dateRange DECLARA la ventana efectiva en vez de null/null', async () => {
    const res = await getShiftsSummary('venue-1', {})

    expect(res.dateRange.startTime).toBeInstanceOf(Date)
  })

  // P1 de la auditoría pre-push de Codex (2026-09-01): la ventana de 24 h se aplicaba a
  // huérfanos y reseñas pero NO a la rama de turnos — dateRange declaraba 24 h y los turnos
  // seguían otra regla (sólo abiertos, con TODO su historial de pagos). Ahora, sin fechas,
  // la ventana efectiva se fija ANTES de armar cualquier consulta y todas la comparten.
  it('sin fechas, la rama de TURNOS también usa la ventana de 24 h (solapan con el periodo, pagos dentro)', async () => {
    const antes = Date.now()
    await getShiftsSummary('venue-1', {})

    const whereShifts = m.shift.findMany.mock.calls[0][0].where
    // Con ventana, el OR trae más que { endTime: null }: la rama de solapamiento y la de pagos en el periodo.
    expect(whereShifts.OR.length).toBeGreaterThan(1)
    const inc = m.shift.findMany.mock.calls[0][0].include
    const gte = (plano(inc.payments.where).createdAt.gte as Date).getTime()
    expect(gte).toBeGreaterThanOrEqual(antes - DIA_MS - 5000)
    expect(gte).toBeLessThanOrEqual(Date.now() - DIA_MS + 5000)
    const paymentOverlap = whereShifts.OR.find((branch: any) => branch.payments?.some)
    expect(plano(paymentOverlap.payments.some).createdAt).toEqual(plano(inc.payments.where).createdAt)
  })

  it('con sólo endTime, la ventana empieza 24 h ANTES de ese endTime (nunca gte > lte)', async () => {
    await getShiftsSummary('venue-1', { endTime: '2026-08-30T23:59:59.000Z' })

    const where = plano(m.payment.findMany.mock.calls[0][0].where)
    expect(where.createdAt.gte).toEqual(new Date(new Date('2026-08-30T23:59:59.000Z').getTime() - DIA_MS))
    expect(where.createdAt.lte).toEqual(new Date('2026-08-30T23:59:59.000Z'))
  })

  it('con fechas del cliente, órdenes y reseñas usan la ventana del cliente (sin cambios)', async () => {
    await getShiftsSummary('venue-1', { startTime: '2026-08-30T00:00:00.000Z', endTime: '2026-08-30T23:59:59.000Z' })

    expect(plano(m.order.count.mock.calls[0][0].where).createdAt.gte).toEqual(new Date('2026-08-30T00:00:00.000Z'))
    expect(m.review.count.mock.calls[0][0].where.createdAt.gte).toEqual(new Date('2026-08-30T00:00:00.000Z'))
    expect(m.review.count.mock.calls[0][0].where.createdAt.lte).toEqual(new Date('2026-08-30T23:59:59.000Z'))
  })
})

/**
 * 🔴 `ordersCount` es UNA cuenta de la sucursal, con turno o sin turno, como el «Historial» (hz:3f3a16d1:D7, auditoría r1).
 *
 * Antes eran dos mitades: las órdenes de los turnos que tocaban el periodo más las que no tienen turno. Una orden cuyo turno no toca el
 * periodo —la mesa abierta sin internet anoche, que quedó en el turno de hoy— no caía en ninguna. El caso con datos está en
 * `tests/integration/tpv/historialContraResumen.integration.test.ts`.
 */
describe('getShiftsSummary — las órdenes se cuentan una sola vez, por sucursal', () => {
  it('🔴 sólo COMPLETED, en la ventana del cliente y sin mirar el turno (ni abiertas ni canceladas inflan el total)', async () => {
    m.order.count.mockResolvedValue(7)
    const r = await getShiftsSummary('venue-1', { startTime: '2026-08-30T00:00:00.000Z', endTime: '2026-08-30T23:59:59.000Z' })

    expect(r.summary.ordersCount).toBe(7)
    expect(m.order.count).toHaveBeenCalledTimes(1)
    expect(plano(m.order.count.mock.calls[0][0].where)).toEqual({
      venueId: 'venue-1',
      status: 'COMPLETED',
      items: { none: { giftCardId: { not: null } } },
      createdAt: { gte: new Date('2026-08-30T00:00:00.000Z'), lte: new Date('2026-08-30T23:59:59.000Z') },
    })
    // Los turnos ya no traen sus órdenes: contarlas otra vez las duplicaría.
    expect(m.shift.findMany.mock.calls[0][0].include.orders).toBeUndefined()
  })
})
