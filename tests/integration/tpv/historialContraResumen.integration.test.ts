/**
 * «Historial» y «Resumen» de la terminal dicen la misma venta del mismo día (REAL PostgreSQL · hz:3f3a16d1:D1).
 *
 * Los dos cuentan lo COBRADO ese día, sin propina: también los abonos de una cuenta que sigue abierta y lo que se abrió otro día, y restan
 * los reembolsos. Antes, Historial sumaba `Order.total` de las órdenes abiertas ese día, que a veces trae la propina adentro.
 *
 * Y los dos fechan por la hora REAL: lo cobrado sin internet cuenta el día en que se cobró, no el día en que llegó (hz:3f3a16d1:D7).
 *
 *   TEST_DATABASE_URL='postgresql://…/<base desechable>' npx jest --selectProjects integration --testPathPattern historialContraResumen
 */
import type { OrderStatus, PaymentStatus, TransactionStatus } from '@prisma/client'
import { runWithContext } from '@/observability/executionContext'
import { getTenderBreakdown } from '@/services/mobile/cash-drawer.mobile.service'
import prisma from '@/utils/prismaClient'
import { getHistoricalSummaries, HistoricalGrouping } from '@/services/tpv/historical-reports.service'
import { getShiftsSummary } from '@/services/tpv/shift.tpv.service'
import { crearNegocio, NegocioDePrueba } from '../product-variants/fixtures'

const TZ = 'America/Mexico_City'
/** Un día de noviembre de 2026 en CDMX (UTC-6, sin horario de verano). */
const del = (dia: number) => ({ from: new Date(Date.UTC(2026, 10, dia, 6)), to: new Date(Date.UTC(2026, 10, dia + 1, 6) - 1) })
const a = (dia: number, hora: number, minuto = 0) => new Date(Date.UTC(2026, 10, dia, hora + 6, minuto))
const dia = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(d)

let n: NegocioDePrueba
let shiftId: string
let seq = 0

async function cuenta(p: { abre: Date; total: number; status?: OrderStatus; paymentStatus?: PaymentStatus; piezas?: number }) {
  const o = await prisma.order.create({
    data: {
      venueId: n.venueId,
      orderNumber: `HCR-${++seq}-${n.venueId}`,
      createdAt: p.abre,
      subtotal: p.total,
      taxAmount: 0,
      total: p.total,
      status: p.status ?? 'COMPLETED',
      paymentStatus: p.paymentStatus ?? 'PAID',
      items: {
        create: Array.from({ length: p.piezas ?? 1 }, () => ({ productName: 'Pieza', quantity: 1, unitPrice: 1, taxAmount: 0, total: 1 })),
      },
    },
    select: { id: true },
  })
  return o.id
}

async function cobro(
  orderId: string,
  cuando: Date,
  amount: number,
  extra: { tip?: number; type?: 'REGULAR' | 'REFUND'; status?: TransactionStatus; shiftId?: string } = {},
) {
  await prisma.payment.create({
    data: {
      venueId: n.venueId,
      orderId,
      amount,
      tipAmount: extra.tip ?? 0,
      method: 'CASH',
      status: extra.status ?? 'COMPLETED',
      type: extra.type ?? 'REGULAR',
      shiftId: extra.shiftId,
      feePercentage: 0,
      feeAmount: 0,
      netAmount: amount,
      createdAt: cuando,
    },
  })
}

const historial = (g: HistoricalGrouping, desde: number, hasta: number, cursor?: string, limit = 20) =>
  getHistoricalSummaries(n.venueId, g, del(desde).from, del(hasta).to, cursor, limit)
const resumen = async (desde: number, hasta = desde) =>
  (await getShiftsSummary(n.venueId, { startTime: del(desde).from.toISOString(), endTime: del(hasta).to.toISOString() })).summary

beforeAll(async () => {
  n = await crearNegocio('historial-resumen')
  await prisma.venue.update({ where: { id: n.venueId }, data: { timezone: TZ } })
  shiftId = (
    await prisma.shift.create({
      data: { venueId: n.venueId, staffId: n.staffId, startTime: a(10, 8), endTime: a(12, 2), status: 'CLOSED' },
      select: { id: true },
    })
  ).id

  // El 10: una venta de $100 y una cuenta de $80 que se abre a las 22:00 y se cobra pasada la medianoche.
  await cobro(await cuenta({ abre: a(10, 12), total: 100 }), a(10, 12), 100)
  const cruzaLaNoche = await cuenta({ abre: a(10, 22), total: 80 })
  // La mesa que sigue abierta: abona $200 (y $20 de propina) el 11; su total no es venta hasta que se cobre, su abono sí es dinero cobrado.
  const abierta = await cuenta({ abre: a(10, 21), total: 1000, status: 'CONFIRMED', paymentStatus: 'PARTIAL' })

  // El 11, con turno y sin turno: la de anoche ($80), el abono ($200), una de $50 en dos renglones con $7.50 de propina DENTRO de su total.
  await cobro(cruzaLaNoche, a(11, 0, 36), 80, { shiftId })
  await cobro(abierta, a(11, 1), 200, { tip: 20 })
  const conPropina = await cuenta({ abre: a(11, 14), total: 57.5, piezas: 2 })
  await cobro(conPropina, a(11, 14, 30), 50, { tip: 7.5, shiftId })
  // Lo que no es venta: un cobro que nunca se completó y una cuenta cancelada.
  await cobro(conPropina, a(11, 14, 20), 50, { status: 'FAILED' })
  await cuenta({ abre: a(11, 15), total: 999, status: 'CANCELLED', paymentStatus: 'PENDING' })

  // El 12 sólo se reembolsan $30 de lo del 11: un día sin órdenes.
  await cobro(conPropina, a(12, 10), -30, { type: 'REFUND' })
  // El 13, una cuenta de cortesía que se cerró sin cobro: un día con orden y sin dinero. Y el 14, $40.
  await cuenta({ abre: a(13, 10), total: 0 })
  await cobro(await cuenta({ abre: a(14, 10), total: 40 }), a(14, 10), 40)

  // Una venta que sólo cabe en su semana (el domingo 15), una sólo en su mes, una sólo en su trimestre y una sólo en su año.
  const otras: Array<[Date, number]> = [
    [a(15, 12), 5],
    [a(2, 12), 7],
    [new Date('2026-10-05T18:00:00Z'), 11],
    [new Date('2026-02-10T18:00:00Z'), 13],
  ]
  for (const [cuando, monto] of otras) await cobro(await cuenta({ abre: cuando, total: monto }), cuando, monto)
})

afterAll(async () => {
  if (!n?.venueId) return
  await prisma.payment.deleteMany({ where: { venueId: n.venueId } })
  await prisma.orderItem.deleteMany({ where: { order: { venueId: n.venueId } } })
  await prisma.order.deleteMany({ where: { venueId: n.venueId } })
  await prisma.shift.deleteMany({ where: { venueId: n.venueId } })
  await n.limpiar()
})

describe('Historial contra Resumen de la terminal', () => {
  it('cada día dice lo cobrado ese día, sin propina, y las órdenes que se abrieron ese día', async () => {
    const { periods } = await historial(HistoricalGrouping.DAILY, 10, 14)
    expect(periods.map(p => [dia(p.periodStart), p.totalSales, p.totalOrders, p.totalProducts, p.averageOrderValue])).toEqual([
      ['2026-11-14', 40, 1, 1, 40],
      ['2026-11-13', 0, 1, 1, 0],
      ['2026-11-12', -30, 0, 0, 0],
      ['2026-11-11', 330, 1, 2, 330],
      ['2026-11-10', 100, 2, 2, 50],
    ])
  })

  it.each([10, 11, 12, 13, 14])('el %i de noviembre, los dos reportes dicen lo mismo', async d => {
    const { periods } = await historial(HistoricalGrouping.DAILY, d, d)
    const r = await resumen(d)
    expect(periods.map(p => [p.totalSales, p.totalOrders])).toEqual([[r.totalSales, r.ordersCount]])
  })

  // La terminal siempre pide «ahora − 30 días … ahora», a media tarde. Una tarjeta que dice «noviembre» trae noviembre completo: aquí el
  // rango empieza el 11 a las 14:10 (después del abono) y termina el 14 a las 9:00 (antes de la venta de ese día).
  it.each([
    [HistoricalGrouping.DAILY, 4, 330],
    [HistoricalGrouping.WEEKLY, 1, 445],
    [HistoricalGrouping.MONTHLY, 1, 452],
    [HistoricalGrouping.QUARTERLY, 1, 463],
    [HistoricalGrouping.YEARLY, 1, 476],
  ])(
    '%s: cada tarjeta dice lo mismo que el Resumen de su inicio a su fin, aunque el rango empiece y termine a medio periodo',
    async (g, tarjetas, vendido) => {
      const { periods } = await getHistoricalSummaries(n.venueId, g, a(11, 14, 10), a(14, 9))
      expect(periods).toHaveLength(tarjetas)
      expect(periods[periods.length - 1].totalSales).toBe(vendido)
      for (const p of periods) {
        const { summary } = await getShiftsSummary(n.venueId, {
          startTime: p.periodStart.toISOString(),
          endTime: p.periodEnd.toISOString(),
        })
        expect([p.totalSales, p.totalOrders]).toEqual([summary.totalSales, summary.ordersCount])
      }
    },
  )

  it('el comparativo usa la misma cuenta; contra un día en cero o en negativo no hay porcentaje', async () => {
    const { periods } = await historial(HistoricalGrouping.DAILY, 11, 14)
    const cambio = new Map(periods.map(p => [dia(p.periodStart), p.salesChange]))
    expect(cambio.get('2026-11-11')).toBeCloseTo(230, 5) // $330 contra $100
    expect(cambio.get('2026-11-13')).toBeNull() // contra -$30
    expect(cambio.get('2026-11-14')).toBeNull() // contra $0

    const mes = await historial(HistoricalGrouping.MONTHLY, 11, 14)
    expect(mes.periods[0].salesChange).toBeCloseTo(((452 - 11) / 11) * 100, 5) // noviembre completo contra octubre completo
    expect(mes.periods[0].ordersChange).toBeCloseTo((mes.periods[0].totalOrders - 1) * 100, 5)
  })

  it('por páginas de uno, no se salta ni repite el día sin órdenes ni el día sin cobros', async () => {
    const vistos: string[] = []
    let cursor: string | undefined
    do {
      const r = await historial(HistoricalGrouping.DAILY, 10, 14, cursor, 1)
      vistos.push(...r.periods.map(p => dia(p.periodStart)))
      cursor = r.pagination.nextCursor ?? undefined
    } while (cursor && vistos.length < 10)
    expect(vistos).toEqual(['2026-11-14', '2026-11-13', '2026-11-12', '2026-11-11', '2026-11-10'])
  })
})

/** Noviembre de 2025, para no moverle los totales del año a lo de arriba. El 11 en la noche no había internet; volvió pasada la medianoche. */
describe('lo cobrado sin internet antes de la medianoche, que llega al día siguiente', () => {
  const h = (dia: number, hora: number, minuto = 0) => new Date(Date.UTC(2025, 10, dia, hora + 6, minuto))
  const rango = (desde: number, hasta = desde) => ({ from: h(desde, 0), to: new Date(h(hasta + 1, 0).getTime() - 1) })

  /** Una venta cerrada y cobrada `real`, que llegó `llega` (sin `llega`: con internet). `cobrada`: su cobro fue después, ya con internet. */
  async function venta(p: {
    real: Date
    llega?: Date
    cobrada?: Date
    monto: number
    tip?: number
    metodo?: 'CASH' | 'OTHER'
    shiftId?: string
  }) {
    const hora = { createdAt: p.llega ?? p.real, clientCreatedAt: p.llega ? p.real : null }
    const deQuien = { venueId: n.venueId, shiftId: p.shiftId }
    const { id: orderId } = await prisma.order.create({
      data: {
        ...deQuien,
        ...hora,
        orderNumber: `HCR-${++seq}-${n.venueId}`,
        subtotal: p.monto,
        taxAmount: 0,
        total: p.monto,
        status: 'COMPLETED',
        paymentStatus: 'PAID',
      },
      select: { id: true },
    })
    await prisma.payment.create({
      data: {
        ...deQuien,
        ...(p.cobrada ? { createdAt: p.cobrada } : hora),
        orderId,
        amount: p.monto,
        tipAmount: p.tip ?? 0,
        method: p.metodo ?? 'CASH',
        status: 'COMPLETED',
        processedById: n.staffId,
        feePercentage: 0,
        feeAmount: 0,
        netAmount: p.monto,
      },
    })
  }

  const resumenDe = (desde: number, hasta = desde) =>
    getShiftsSummary(n.venueId, { startTime: rango(desde, hasta).from.toISOString(), endTime: rango(desde, hasta).to.toISOString() })
  /** «Desglose por forma de pago» del mismo ticket: así lo pide la terminal. */
  const desgloseDe = (dia: number) =>
    runWithContext({ correlationId: 'hcr', source: 'http', entrypoint: 'GET /prueba', terminalSerial: 'HCR-TERMINAL' }, () =>
      getTenderBreakdown(n.venueId, rango(dia).from, rango(dia).to),
    )

  beforeAll(async () => {
    // Cada turno se abrió y se cerró pasada la medianoche: el del 12 sólo toca el 11 por la hora real de su cobro.
    const turnoDel = async (dia: number) =>
      (
        await prisma.shift.create({
          data: { venueId: n.venueId, staffId: n.staffId, startTime: h(dia, 0, 5), endTime: h(dia, 2), status: 'CLOSED' },
          select: { id: true },
        })
      ).id
    const id = await turnoDel(12)
    await venta({ real: h(11, 12), monto: 100 })
    await venta({ real: h(11, 23, 50), llega: h(12, 0, 10), monto: 70, tip: 7, shiftId: id })
    await venta({ real: h(11, 22, 40), llega: h(12, 0, 20), monto: 30, tip: 3, metodo: 'OTHER' })
    await venta({ real: h(12, 12), monto: 500, tip: 50 })
    // El 13 a las 23:50 abren la mesa sin internet; llega con el turno del 14, que es donde la cobran.
    await venta({ real: h(13, 23, 50), llega: h(14, 0, 10), cobrada: h(14, 0, 40), monto: 90, shiftId: await turnoDel(14) })
  })

  it.each([
    [11, { ventas: 200, propinas: 10, ordenes: 3, cobros: 3, metodos: { CASH: 170, OTHER: 30 }, ticket: { CASH: 177, OTHER: 33 } }],
    [12, { ventas: 500, propinas: 50, ordenes: 1, cobros: 1, metodos: { CASH: 500 }, ticket: { CASH: 550 } }],
  ])('el %i, toda la respuesta del Resumen, el Historial y el desglose del ticket dicen lo mismo', async (d, esperado) => {
    const { periods } = await getHistoricalSummaries(n.venueId, HistoricalGrouping.DAILY, rango(d).from, rango(d).to)
    expect(periods.map(p => [p.totalSales, p.totalOrders])).toEqual([[esperado.ventas, esperado.ordenes]])

    const r = await resumenDe(d)
    expect(r.summary).toMatchObject({ totalSales: esperado.ventas, totalTips: esperado.propinas, ordersCount: esperado.ordenes })
    expect(r.waiterTips).toMatchObject([{ staffId: n.staffId, amount: esperado.propinas, count: esperado.cobros }])
    expect(r.staffSales).toMatchObject([{ staffId: n.staffId, totalSales: esperado.ventas, totalTips: esperado.propinas }])
    expect(Object.fromEntries(r.paymentMethods.map(m => [m.method, m.total]))).toEqual(esperado.metodos)
    expect(r.salesTrend.reduce((suma, punto) => suma + punto.value, 0)).toBe(esperado.ventas)

    const { tenderBreakdown } = await desgloseDe(d)
    expect(Object.fromEntries(tenderBreakdown.map(t => [t.method, t.total]))).toEqual(esperado.ticket)
  })

  it.each([
    [13, 0, 1],
    [14, 90, 0],
  ])('la mesa abierta sin internet y cobrada al día siguiente: el %i, $%i y %i órdenes en los dos reportes', async (d, ventas, ordenes) => {
    const { periods } = await getHistoricalSummaries(n.venueId, HistoricalGrouping.DAILY, rango(d).from, rango(d).to)
    expect(periods.map(p => [p.totalSales, p.totalOrders])).toEqual([[ventas, ordenes]])
    expect((await resumenDe(d)).summary).toMatchObject({ totalSales: ventas, ordersCount: ordenes })
  })

  it('la gráfica por hora pone cada cobro a la hora en que se hizo', async () => {
    const etiqueta = (f: Date) => `${String(f.getHours()).padStart(2, '0')}:00`
    const { salesTrend } = await resumenDe(11)
    expect(Object.fromEntries(salesTrend.map(p => [p.label, p.value]))).toEqual({
      [etiqueta(h(11, 12))]: 100,
      [etiqueta(h(11, 22))]: 30,
      [etiqueta(h(11, 23))]: 70,
    })
  })

  it('los dos días juntos suman lo de siempre: nada se cuenta dos veces ni se pierde', async () => {
    const { summary } = await resumenDe(11, 12)
    expect(summary).toMatchObject({ totalSales: 700, totalTips: 60, ordersCount: 4 })
  })
})

/** Comparar «hoy hasta ahora» con «ayer hasta la misma hora» (hz:3f3a16d1:D6). Octubre de 2025; el corte es el 7 a las 12:00. */
describe('soloCompletadasAlCorte: las órdenes que ya estaban cobradas a la hora del corte', () => {
  const h = (hora: number, minuto = 0) => new Date(Date.UTC(2025, 9, 7, hora + 6, minuto))
  const corte = (hasta: Date, soloCompletadasAlCorte?: boolean) =>
    getShiftsSummary(n.venueId, { startTime: h(0).toISOString(), endTime: hasta.toISOString(), soloCompletadasAlCorte })

  type Cobro = { monto: number; a: Date; llega?: Date; type?: 'REFUND' }
  /** Una orden COMPLETED abierta `abre`, con esos cobros. `completa: null` es lo que deja la tablet al cobrar en efectivo. */
  async function orden(abre: Date, completa: Date | null, cobros: Cobro[], llega?: Date) {
    const { id } = await prisma.order.create({
      data: {
        venueId: n.venueId,
        orderNumber: `HCR-${++seq}-${n.venueId}`,
        createdAt: llega ?? abre,
        clientCreatedAt: llega ? abre : null,
        completedAt: completa,
        subtotal: 1,
        taxAmount: 0,
        total: 1,
        status: 'COMPLETED',
        paymentStatus: 'PAID',
      },
      select: { id: true },
    })
    for (const c of cobros)
      await prisma.payment.create({
        data: {
          venueId: n.venueId,
          orderId: id,
          amount: c.monto,
          tipAmount: 0,
          method: 'CASH',
          status: 'COMPLETED',
          type: c.type ?? 'REGULAR',
          processedById: n.staffId,
          feePercentage: 0,
          feeAmount: 0,
          netAmount: c.monto,
          createdAt: c.llega ?? c.a,
          clientCreatedAt: c.llega ? c.a : null,
        },
      })
    return id
  }
  const borrar = async (orderId: string) => {
    await prisma.payment.deleteMany({ where: { orderId } })
    await prisma.order.delete({ where: { id: orderId } })
  }

  // La que siempre cuenta: abierta y cobrada antes del corte.
  beforeAll(async () => void (await orden(h(10), h(10, 30), [{ monto: 100, a: h(10, 30) }])))

  it.each<[string, () => Promise<string>, { sin: number; con: number; ventas: number }]>([
    [
      'cobrada en la terminal después del corte: no',
      () => orden(h(11, 55), h(12, 10), [{ monto: 50, a: h(12, 10) }]),
      { sin: 2, con: 1, ventas: 100 },
    ],
    [
      'cobrada en la tablet después del corte, que no guarda hora de cierre: no',
      () => orden(h(11, 55), null, [{ monto: 50, a: h(12, 10) }]),
      { sin: 2, con: 1, ventas: 100 },
    ],
    [
      'con un abono antes y el resto después: no, aunque el abono sí es venta',
      () => orden(h(11), null, [{ monto: 20, a: h(11, 30) }, { monto: 30, a: h(12, 10) }]), // prettier-ignore
      { sin: 2, con: 1, ventas: 120 },
    ],
    ['cerrada en $0 después del corte: no', () => orden(h(11, 55), h(12, 10), []), { sin: 2, con: 1, ventas: 100 }],
    [
      'pagada en línea antes y entregada después: no, a esa hora seguía abierta',
      () => orden(h(11), h(12, 30), [{ monto: 50, a: h(11) }]),
      { sin: 2, con: 1, ventas: 150 },
    ],
    ['cerrada justo a la hora del corte: sí', () => orden(h(11, 55), h(12), [{ monto: 50, a: h(12) }]), { sin: 2, con: 2, ventas: 150 }],
    ['sin hora de cierre y cobrada antes: sí', () => orden(h(11), null, [{ monto: 50, a: h(11, 30) }]), { sin: 2, con: 2, ventas: 150 }],
    [
      'cobrada sin internet antes del corte y recibida después: sí, igual que su dinero',
      () => orden(h(11, 50), h(12, 20), [{ monto: 50, a: h(11, 50), llega: h(12, 20) }], h(12, 20)),
      { sin: 2, con: 2, ventas: 150 },
    ],
    [
      'cobrada antes y devuelta después: sí, y la devolución no baja la venta de esa hora',
      () => orden(h(11), h(11, 30), [{ monto: 50, a: h(11, 30) }, { monto: -50, a: h(13), type: 'REFUND' }]), // prettier-ignore
      { sin: 2, con: 2, ventas: 150 },
    ],
  ])('%s', async (_, crear, esperado) => {
    const id = await crear()
    try {
      const sin = (await corte(h(12))).summary
      const con = (await corte(h(12), true)).summary
      expect({ sin: sin.ordersCount, con: con.ordersCount, ventas: con.totalSales }).toEqual(esperado)
      expect({ ...con, ordersCount: 0 }).toEqual({ ...sin, ordersCount: 0 }) // sólo cambia «Órdenes»
    } finally {
      await borrar(id)
    }
  })

  it('por persona ya cuadra sin el corte: hoy cuenta la cuenta con un abono, y ayer a esa hora también', async () => {
    const abonada = await orden(h(11), null, [{ monto: 20, a: h(11, 30) }, { monto: 30, a: h(12, 10) }]) // prettier-ignore
    const despues = await orden(h(11, 55), h(12, 10), [{ monto: 50, a: h(12, 10) }])
    try {
      const ayer = (await corte(h(12), true)).staffSales
      // Lo mismo, leído a las 12:00 de ese día: la abonada seguía abierta y las dos no tenían el cobro de las 12:10.
      await prisma.payment.deleteMany({ where: { orderId: { in: [abonada, despues] }, createdAt: h(12, 10) } })
      await prisma.order.updateMany({ where: { id: { in: [abonada, despues] } }, data: { status: 'CONFIRMED', completedAt: null } })
      expect(ayer).toMatchObject([{ staffId: n.staffId, totalOrders: 2, totalSales: 120 }])
      expect(ayer).toEqual((await corte(h(12), true)).staffSales)
    } finally {
      await borrar(abonada)
      await borrar(despues)
    }
  })
})

describe('Historial: el periodo en curso no lleva porcentaje, el cerrado sí', () => {
  afterEach(() => jest.useRealTimers())
  /** Sólo la fecha: los temporizadores siguen siendo los de verdad, que Prisma los usa. */
  const alas = (now: Date) =>
    jest.useFakeTimers({
      now,
      doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'], // prettier-ignore
    })
  const cambios = async (g: HistoricalGrouping) =>
    (await historial(g, 11, 11)).periods.map(p => [p.salesChange !== null, p.ordersChange !== null])

  // 11-nov-2026 a las 23:30 en el negocio: en UTC ya es el 12, y ahí el 11 parecería cerrado.
  it.each([
    [HistoricalGrouping.DAILY, a(11, 23, 30), a(12, 0)],
    [HistoricalGrouping.WEEKLY, a(15, 23, 30), a(16, 0)],
    [HistoricalGrouping.MONTHLY, new Date('2026-12-01T05:30:00Z'), new Date('2026-12-01T06:00:00Z')],
    [HistoricalGrouping.YEARLY, new Date('2027-01-01T05:30:00Z'), new Date('2027-01-01T06:00:00Z')],
  ])('%s', async (g, enCurso, yaCerro) => {
    alas(enCurso)
    expect(await cambios(g)).toEqual([[false, false]])
    alas(yaCerro)
    expect(await cambios(g)).toEqual([[true, true]])
  })

  it('en la misma lista, sólo se queda sin porcentaje la fila de hoy', async () => {
    alas(a(12, 9))
    const { periods } = await historial(HistoricalGrouping.DAILY, 11, 12)
    expect(periods.map(p => [dia(p.periodStart), p.totalSales, p.salesChange === null])).toEqual([
      ['2026-11-12', -30, true],
      ['2026-11-11', 330, false],
    ])
  })
})
