/**
 * S9 (P2-5, codex-faseA-r6 #6; decisión 28 del plan): las estadísticas de descuentos no cuentan las cuentas canceladas o borradas. La
 * cortesía de un folio que nunca se pagó sumaba un canje y su ahorro. Y ya no traen todas las filas del negocio para sumarlas en
 * memoria: los totales y el top (con tope) salen de la base. T-S (21-dic-2026): los canjes cuentan APLICACIONES (una cuenta separada en
 * dos es uno) y el ahorro suma sus partes.
 */
import { Prisma } from '@prisma/client'
import { prismaMock } from '@tests/__helpers__/setup'
import { getDiscountStats } from '@/services/dashboard/discount.dashboard.service'

const D = (v: number) => new Prisma.Decimal(v)
const VENUE = 'venue-123'
// Ni la de un encargo que todavía no es venta.
const VIVA = {
  venueId: VENUE,
  status: { notIn: ['CANCELLED', 'DELETED'] },
  AND: [{ OR: [{ workOrderId: null }, { paymentStatus: 'PAID' }] }],
}
const sqlDe = (llamada: any[]) => Prisma.sql(llamada[0], ...llamada.slice(1))

beforeEach(() => {
  prismaMock.discount.count.mockReset()
  prismaMock.discount.findMany.mockReset()
  prismaMock.$queryRaw.mockReset()
  prismaMock.orderDiscount.findMany.mockReset()
})

describe('getDiscountStats (S9)', () => {
  it('no cuenta cuentas CANCELLED ni DELETED y lee agregados en la base, sin traer las filas', async () => {
    prismaMock.discount.count.mockResolvedValueOnce(10).mockResolvedValueOnce(8).mockResolvedValueOnce(3)
    prismaMock.$queryRaw.mockResolvedValueOnce([{ canjes: 3, ahorro: D(30) }]).mockResolvedValueOnce([
      { discountId: 'd1', canjes: 2, ahorro: D(25) },
      { discountId: 'd2', canjes: 1, ahorro: D(5) },
    ])
    prismaMock.discount.findMany.mockResolvedValue([
      { id: 'd2', name: 'Discount 2', type: 'FIXED_AMOUNT' },
      { id: 'd1', name: 'Discount 1', type: 'PERCENTAGE' },
    ])

    const r = await getDiscountStats(VENUE)

    // Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): los dos agregados cuentan por aplicación, sólo de ese negocio
    // y de cuentas vivas; el top lleva tope.
    const [totales, top] = prismaMock.$queryRaw.mock.calls.map(sqlDe)
    for (const q of [totales, top]) {
      expect(q.sql).toMatch(/count\(\*\) FILTER \(WHERE od\."aplicacionId" IS NULL.*\) \+ count\(DISTINCT od\."aplicacionId"\)/)
      expect(q.sql).toMatch(/NOT IN \('CANCELLED', 'DELETED'\)/)
      expect(q.values).toEqual([VENUE])
    }
    expect(top.sql).toMatch(/LIMIT 5/)
    expect(prismaMock.discount.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { venueId: VENUE, id: { in: ['d1', 'd2'] } } }),
    )
    expect(prismaMock.orderDiscount.findMany).not.toHaveBeenCalled()
    expect(r).toEqual({
      totalDiscounts: 10,
      activeDiscounts: 8,
      automaticDiscounts: 3,
      totalRedemptions: 3,
      totalSaved: 30,
      topDiscounts: [
        { id: 'd1', name: 'Discount 1', type: 'PERCENTAGE', redemptions: 2, totalSaved: 25 },
        { id: 'd2', name: 'Discount 2', type: 'FIXED_AMOUNT', redemptions: 1, totalSaved: 5 },
      ],
    })
  })

  it('sin canjes: ceros y sin buscar nombres', async () => {
    prismaMock.discount.count.mockResolvedValue(0)
    prismaMock.$queryRaw.mockResolvedValueOnce([{ canjes: 0, ahorro: null }]).mockResolvedValueOnce([])

    const r = await getDiscountStats(VENUE)

    expect(r).toMatchObject({ totalRedemptions: 0, totalSaved: 0, topDiscounts: [] })
    expect(prismaMock.discount.findMany).not.toHaveBeenCalled()
  })

  it('un descuento del top que ya no existe (borrado) no sale en la lista', async () => {
    prismaMock.discount.count.mockResolvedValue(1)
    prismaMock.$queryRaw.mockResolvedValueOnce([{ canjes: 2, ahorro: D(20) }]).mockResolvedValueOnce([
      { discountId: 'd1', canjes: 1, ahorro: D(10) },
      { discountId: 'otro-negocio', canjes: 1, ahorro: D(10) },
    ])
    prismaMock.discount.findMany.mockResolvedValue([{ id: 'd1', name: 'Discount 1', type: 'PERCENTAGE' }])

    const r = await getDiscountStats(VENUE)

    expect(r.topDiscounts.map(d => d.id)).toEqual(['d1'])
  })
})

/**
 * 🔴 Encargo 04edc5 (hz:8024bc1c:D41, founder «C»): la cortesía de Mostrador/«Cobrar» deja su fila COMP (y suma al «ahorro» y a
 * los canjes); la de Mesas deja el renglón en $0 SIN fila, así que era invisible aquí. Mismo regalo, dos cifras. Ahora las
 * cortesías de Mesas suman al ahorro (lo regalado). Los canjes siguen contando filas (acciones): no hay una unidad común.
 */
describe('getDiscountStats · las cortesías de Mesas también cuentan (encargo 04edc5)', () => {
  const ESCONDIDA = { isCortesia: true, total: 0, discountAmount: { gt: 0 } }

  it('🔴 suma lo regalado en Mesas al ahorro; los canjes siguen siendo las filas', async () => {
    prismaMock.discount.count.mockResolvedValue(0)
    prismaMock.$queryRaw.mockResolvedValueOnce([{ canjes: 2, ahorro: D(25.5) }]).mockResolvedValueOnce([])
    prismaMock.orderItem.aggregate.mockResolvedValue({ _sum: { discountAmount: D(20) } } as never)

    const r = await getDiscountStats(VENUE)

    expect(r).toMatchObject({ totalSaved: 45.5, totalRedemptions: 2 })
    expect(prismaMock.orderItem.aggregate).toHaveBeenCalledWith({ where: { ...ESCONDIDA, order: VIVA }, _sum: { discountAmount: true } })
  })
})
