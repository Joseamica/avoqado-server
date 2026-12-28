/**
 * D1 (REAL PostgreSQL · hz:47b359b5:D1, tras D93 «B» como Square): «Ventas por artículo» cuenta lo vendido sin internet a su hora
 * real, igual que el Resumen de ventas. El POS pide los dos del mismo día y antes no cuadraban cerca de medianoche.
 *
 * La venta de las 23:50 del 11 (CDMX) que el POS subió a las 00:10 del 12 guarda `createdAt` = 00:10 (la llegada) y
 * `clientCreatedAt` = 23:50: sale el 11, a las 23; el 12 no. Las barras siguen sumando la tabla.
 *
 *   TEST_DATABASE_URL='postgresql://…/<base desechable>' npx jest --selectProjects integration --testPathPattern sales-by-item-hora-real
 */

import prisma from '@/utils/prismaClient'
import { getSalesByItem } from '@/services/dashboard/sales-by-item.dashboard.service'
import { getSalesSummary } from '@/services/dashboard/sales-summary.dashboard.service'

const TZ = 'America/Mexico_City'
const DIA_11 = { startDate: '2026-11-11T06:00:00.000Z', endDate: '2026-11-12T05:59:59.999Z', timezone: TZ }
// Un corte de caja a las 14:18, a media hora: lo de después no puede entrar al turno de la mañana.
const DIA_15 = { startDate: '2026-11-15T06:00:00.000Z', endDate: '2026-11-16T05:59:59.999Z', timezone: TZ }
// El 17 como día de negocio (4:00 a 4:00), que es lo que manda el panel: su madrugada es la del 18.
const NOCHE_17 = { startDate: '2026-11-17T10:00:00.000Z', endDate: '2026-11-18T09:59:59.999Z', timezone: TZ, diaDeNegocio: true }
// El 20 y el 21, dos mañanas seguidas de un negocio que abre antes del corte (hz:08222a89:D3).
const MANANA_20 = { startDate: '2026-11-20T10:00:00.000Z', endDate: '2026-11-21T09:59:59.999Z', timezone: TZ, diaDeNegocio: true }
const MANANA_21 = { ...MANANA_20, startDate: '2026-11-21T10:00:00.000Z', endDate: '2026-11-22T09:59:59.999Z' }
const DIA_12 = { startDate: '2026-11-12T06:00:00.000Z', endDate: '2026-11-13T05:59:59.999Z', timezone: TZ }
const suffix = `articulos-horareal-${Date.now()}`

let orgId: string
let venueId: string
let otroVenueId: string
let seq = 0

async function venta(p: {
  producto: string
  monto: number
  llegada: Date
  delAparato?: Date
  venue?: string
  cancelada?: boolean
  promo?: string
}) {
  seq += 1
  const order = await prisma.order.create({
    data: {
      venueId: p.venue ?? venueId,
      orderNumber: `AHR-${seq}-${suffix}`,
      createdAt: p.llegada,
      clientCreatedAt: p.delAparato ?? null,
      contratoDePrecio: 'IVA_INCLUIDO',
      subtotal: p.monto,
      taxAmount: 0,
      discountAmount: 0,
      tipAmount: 0,
      total: p.monto,
      status: p.cancelada ? 'CANCELLED' : 'COMPLETED',
      paymentStatus: 'PAID',
      items: { create: [{ productName: p.producto, quantity: 1, unitPrice: p.monto, taxAmount: 0, total: p.monto }] },
    },
    select: { id: true },
  })
  if (p.promo) {
    const { id } = await prisma.orderPromotion.create({
      data: {
        orderId: order.id,
        promotionId: p.promo,
        instanceId: order.id,
        snapshotJson: { name: 'Promo de la mañana' },
        grossCents: p.monto * 100,
        discountCents: 0,
        netCents: p.monto * 100,
      },
      select: { id: true },
    })
    await prisma.orderItem.updateMany({ where: { orderId: order.id }, data: { orderPromotionId: id } })
  }
  await prisma.payment.create({
    data: {
      venueId: p.venue ?? venueId,
      orderId: order.id,
      amount: p.monto,
      tipAmount: 0,
      method: 'CASH',
      status: 'COMPLETED',
      type: 'REGULAR',
      feePercentage: 0,
      feeAmount: 0,
      netAmount: p.monto,
      createdAt: p.llegada,
      clientCreatedAt: p.delAparato ?? null,
    },
  })
}

beforeAll(async () => {
  orgId = (
    await prisma.organization.create({
      data: { name: `ArticulosHoraReal Org ${suffix}`, email: `${suffix}@example.test`, phone: '0000000000' },
      select: { id: true },
    })
  ).id
  venueId = (
    await prisma.venue.create({
      data: { organizationId: orgId, name: `ahr-${suffix}`, slug: `ahr-${suffix}`, timezone: TZ },
      select: { id: true },
    })
  ).id
  otroVenueId = (
    await prisma.venue.create({
      data: { organizationId: orgId, name: `ahr2-${suffix}`, slug: `ahr2-${suffix}`, timezone: TZ },
      select: { id: true },
    })
  ).id
  // En línea, el 11 a las 18:00.
  await venta({ producto: 'Café', monto: 100, llegada: new Date('2026-11-12T00:00:00.000Z') })
  // Sin internet: 23:50 del 11, subida a las 00:10 del 12.
  await venta({
    producto: 'Pan',
    monto: 50,
    llegada: new Date('2026-11-12T06:10:00.000Z'),
    delAparato: new Date('2026-11-12T05:50:00.000Z'),
  })
  // En línea, el 12 a las 10:00.
  await venta({ producto: 'Jugo', monto: 30, llegada: new Date('2026-11-12T16:00:00.000Z') })
  // Sin internet: 21:00 del 10, subida 20 h después (el 11 a las 17:00): es del 10, no del 11.
  await venta({
    producto: 'Té',
    monto: 7,
    llegada: new Date('2026-11-11T23:00:00.000Z'),
    delAparato: new Date('2026-11-11T03:00:00.000Z'),
  })
  // El 15, alrededor del corte de las 14:18 (hora de CDMX).
  await venta({ producto: 'Bolillo 14:10', monto: 1000, llegada: new Date('2026-11-15T20:10:00.000Z') })
  await venta({ producto: 'Bolillo 14:18:30', monto: 100, llegada: new Date('2026-11-15T20:18:30.000Z') })
  await venta({ producto: 'Bolillo 14:19', monto: 10, llegada: new Date('2026-11-15T20:19:00.000Z') })
  await venta({ producto: 'Bolillo 14:54', monto: 1, llegada: new Date('2026-11-15T20:54:00.000Z') })
  await venta({ producto: 'Bolillo 23:59:30', monto: 5, llegada: new Date('2026-11-16T05:59:30.000Z') })
  // La noche del 17, con su madrugada del 18.
  await venta({ producto: 'Noche 19:59', monto: 1, llegada: new Date('2026-11-18T01:59:30.000Z') })
  await venta({ producto: 'Noche 20:00', monto: 1000, llegada: new Date('2026-11-18T02:00:00.000Z') })
  await venta({ producto: 'Noche 01:00', monto: 100, llegada: new Date('2026-11-18T07:00:00.000Z') })
  await venta({ producto: 'Noche 02:00:30', monto: 10, llegada: new Date('2026-11-18T08:00:30.000Z') })
  await venta({ producto: 'Noche 02:01', monto: 2, llegada: new Date('2026-11-18T08:01:00.000Z') })
  // Después del corte de las 4:00: la del 17 es de la noche del 16 y la del 18, de la del 17.
  await venta({ producto: 'Amanecer 17 05:00', monto: 30, llegada: new Date('2026-11-17T11:00:00.000Z') })
  await venta({ producto: 'Amanecer 18 06:00:30', monto: 20, llegada: new Date('2026-11-18T12:00:30.000Z') })
  // Las 3:30: para «03:00 a 02:59» son de la fecha en que caen, no de la madrugada siguiente.
  await venta({ producto: 'Panadería 17 03:30', monto: 200, llegada: new Date('2026-11-17T09:30:00.000Z') })
  await venta({ producto: 'Panadería 18 03:30', monto: 400, llegada: new Date('2026-11-18T09:30:00.000Z') })
  // La noche del domingo 31-may, que termina el lunes 1-jun: otra semana y otro mes.
  await venta({ producto: 'Fin de mes 05:00', monto: 8, llegada: new Date('2026-06-01T11:00:00.000Z') })
  // Dentro de esas horas, pero no cuentan: la madrugada del 17 es de la noche del 16, una cancelada y otro negocio.
  await venta({ producto: 'Noche anterior 01:00', monto: 3, llegada: new Date('2026-11-17T07:00:00.000Z') })
  await venta({ producto: 'Cancelada 01:00', monto: 4, llegada: new Date('2026-11-18T07:00:00.000Z'), cancelada: true })
  await venta({ producto: 'Otro negocio 01:00', monto: 5, llegada: new Date('2026-11-18T07:00:00.000Z'), venue: otroVenueId })
  // Dos mañanas seguidas, con una promoción. Cada monto es una cifra distinta (1 el 20, 2 el 21): el total dice qué ventas entraron.
  const promo = await prisma.promotion.create({
    data: { venueId, name: 'Promo de la mañana', type: 'COMBO', pricingMode: 'FIXED_TOTAL' },
    select: { id: true },
  })
  const horas = ['02:59:00', '03:00:00', '03:59:00', '04:00:00', '11:00:30', '11:01:00']
  for (const dia of [20, 21]) {
    for (const [i, hora] of horas.entries()) {
      const llegada = new Date(`2026-11-${dia}T${hora}.000-06:00`)
      await venta({ producto: `Mañana ${dia} ${hora}`, monto: (dia - 19) * 10 ** i, llegada, promo: promo.id })
    }
  }
})

afterAll(async () => {
  for (const id of [venueId, otroVenueId].filter(Boolean)) {
    await prisma.payment.deleteMany({ where: { venueId: id } })
    await prisma.orderItem.deleteMany({ where: { order: { venueId: id } } })
    await prisma.order.deleteMany({ where: { venueId: id } })
    await prisma.promotion.deleteMany({ where: { venueId: id } })
    await prisma.venue.deleteMany({ where: { id } })
  }
  if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
  await prisma.$disconnect()
})

const nombres = (r: Awaited<ReturnType<typeof getSalesByItem>>) => r.items.map(i => i.productName).sort()

describe('D1 · Ventas por artículo cuenta lo vendido sin internet a su hora real', () => {
  it('el 11 trae el Pan de las 23:50 que subió el 12; el 12 no; el Té del 10 subido el 11 no va el 11', async () => {
    const r11 = await getSalesByItem(venueId, { ...DIA_11, reportType: 'summary' })
    expect(nombres(r11)).toEqual(['Café', 'Pan'])
    expect(r11.totals.grossSales).toBeCloseTo(150, 2)
    const r12 = await getSalesByItem(venueId, { ...DIA_12, reportType: 'summary' })
    expect(nombres(r12)).toEqual(['Jugo'])
  })

  it('cuadra con el Resumen de ventas del mismo día (lo que el POS enseña junto)', async () => {
    const articulos = await getSalesByItem(venueId, { ...DIA_11, reportType: 'summary' })
    const resumen = await getSalesSummary(venueId, { ...DIA_11 })
    expect(articulos.totals.grossSales).toBeCloseTo(resumen.summary.grossSales ?? 0, 2)
  })

  it('las barras por hora ponen el Pan a las 23 del 11 y suman la tabla', async () => {
    const r = await getSalesByItem(venueId, { ...DIA_11, reportType: 'hourlySum' })
    const porHora = new Map((r.byPeriod ?? []).map(p => [parseInt(String(p.period), 10), p.grossSales]))
    expect(porHora.get(23) ?? 0).toBeCloseTo(50, 2)
    expect(porHora.get(18) ?? 0).toBeCloseTo(100, 2)
    expect(porHora.get(0) ?? 0).toBeCloseTo(0, 2)
    const bruto = (r.byPeriod ?? []).reduce((s, p) => s + p.grossSales, 0)
    expect(bruto).toBeCloseTo(r.totals.grossSales, 2)
  })

  it('el filtro de horas de 23:00 a 23:59 trae sólo el Pan', async () => {
    const r = await getSalesByItem(venueId, { ...DIA_11, reportType: 'summary', startHour: '23:00', endHour: '23:59' })
    expect(nombres(r)).toEqual(['Pan'])
  })
})

describe('El filtro de horas respeta los minutos (antes «06:00 a 14:18» contaba hasta las 14:59 y no cuadraba con el corte)', () => {
  const bruto = async (startHour: string, endHour: string) =>
    (await getSalesByItem(venueId, { ...DIA_15, reportType: 'summary', startHour, endHour })).totals.grossSales

  it('el turno de la mañana llega hasta el minuto 14:18 completo y no más', async () => {
    const r = await getSalesByItem(venueId, { ...DIA_15, reportType: 'summary', startHour: '06:00', endHour: '14:18' })
    expect(nombres(r)).toEqual(['Bolillo 14:10', 'Bolillo 14:18:30'])
    expect(r.totals.grossSales).toBeCloseTo(1100, 2)
  })

  it('el de la tarde empieza en su minuto, no desde las 14:00, y los dos turnos suman el día', async () => {
    expect(await bruto('14:19', '23:59')).toBeCloseTo(16, 2)
    const dia = await getSalesByItem(venueId, { ...DIA_15, reportType: 'summary' })
    expect((await bruto('00:00', '14:18')) + (await bruto('14:19', '23:59'))).toBeCloseTo(dia.totals.grossSales, 2)
  })

  it('una hora cerrada también corta en su minuto: «hasta las 14:00» no trae lo de las 14:10', async () => {
    expect(await bruto('06:00', '14:00')).toBeCloseTo(0, 2)
  })

  it('de 00:00 a 23:59 es el día entero, con la venta de las 23:59:30', async () => {
    expect(await bruto('00:00', '23:59')).toBeCloseTo(1116, 2)
  })

  it('las barras y «por categoría» usan el mismo corte que la tabla', async () => {
    const filtro = { ...DIA_15, startHour: '06:00', endHour: '14:18' }
    const barras = await getSalesByItem(venueId, { ...filtro, reportType: 'hourlySum' })
    expect((barras.byPeriod ?? []).reduce((s, p) => s + p.grossSales, 0)).toBeCloseTo(1100, 2)
    const porCategoria = await getSalesByItem(venueId, { ...filtro, reportType: 'summary', groupBy: 'category' })
    expect(porCategoria.totals.grossSales).toBeCloseTo(1100, 2)
  })
})

describe('Un horario que pasa de medianoche trae la noche completa (antes salía en ceros)', () => {
  const filtro = { ...NOCHE_17, startHour: '20:00', endHour: '02:00' }

  it('de 20:00 a 02:00: desde las 20:00 en punto hasta las 02:00:59, sin la noche anterior, canceladas ni otro negocio', async () => {
    const r = await getSalesByItem(venueId, { ...filtro, reportType: 'summary' })
    expect(nombres(r)).toEqual(['Noche 01:00', 'Noche 02:00:30', 'Noche 20:00'])
    expect(r.totals.grossSales).toBeCloseTo(1110, 2)
  })

  it('las barras y «por categoría» suman lo mismo que la tabla, cada venta en su hora', async () => {
    const barras = await getSalesByItem(venueId, { ...filtro, reportType: 'hourlySum' })
    const conVenta = (barras.byPeriod ?? []).filter(p => p.grossSales > 0).map(p => [parseInt(String(p.period), 10), p.grossSales])
    expect(new Map(conVenta as [number, number][])).toEqual(
      new Map([
        [20, 1000],
        [1, 100],
        [2, 10],
      ]),
    )
    const porCategoria = await getSalesByItem(venueId, { ...filtro, reportType: 'summary', groupBy: 'category' })
    expect(porCategoria.totals.grossSales).toBeCloseTo(1110, 2)
  })

  it('de 22:00 a 06:00, que termina después del corte de las 4:00: la noche no se parte ni toma la madrugada con que empieza el día', async () => {
    const r = await getSalesByItem(venueId, { ...NOCHE_17, startHour: '22:00', endHour: '06:00', reportType: 'summary' })
    expect(nombres(r)).toEqual(['Amanecer 18 06:00:30', 'Noche 01:00', 'Noche 02:00:30', 'Noche 02:01', 'Panadería 18 03:30'])
    expect(r.totals.grossSales).toBeCloseTo(532, 2)
    // El periodo que contesta es el que se pidió.
    expect(new Date(r.dateRange.startDate).toISOString()).toBe(NOCHE_17.startDate)
  })

  it('dos noches seguidas de 22:00 a 06:00: cada una completa en la barra del día en que empieza', async () => {
    const dosNoches = { ...NOCHE_17, startDate: '2026-11-16T10:00:00.000Z', startHour: '22:00', endHour: '06:00' }
    const dias = { days: ['2026-11-16T10:00:00.000Z', '2026-11-17T10:00:00.000Z'], dailySum: ['monday', 'tuesday'] }
    for (const reportType of ['days', 'dailySum'] as const) {
      const r = await getSalesByItem(venueId, { ...dosNoches, reportType })
      const conVenta = (r.byPeriod ?? []).filter(p => p.grossSales).map(p => [p.period, p.grossSales])
      expect(conVenta).toEqual([
        [dias[reportType][0], 233],
        [dias[reportType][1], 532],
      ])
      expect(r.totals.grossSales).toBeCloseTo(765, 2)
    }
  })

  it('con el día de 0:00 a 23:59 (una pestaña de antes del día de negocio) también es una sola noche', async () => {
    const calendario17 = { startDate: '2026-11-17T06:00:00.000Z', endDate: '2026-11-18T05:59:59.999Z', timezone: TZ }
    const r = await getSalesByItem(venueId, { ...calendario17, startHour: '20:00', endHour: '02:00', reportType: 'days' })
    expect(r.totals.grossSales).toBeCloseTo(1110, 2)
    expect((r.byPeriod ?? []).map(p => p.grossSales)).toEqual([1110])
  })

  it('la noche del domingo 31-may, que termina el lunes 1-jun, es de la semana y del mes en que empieza', async () => {
    const noche = { startDate: '2026-05-31T10:00:00.000Z', endDate: '2026-06-01T09:59:59.999Z', timezone: TZ, diaDeNegocio: true }
    const inicio = { weeks: '2026-05-25T10:00:00.000Z', months: '2026-05-01T10:00:00.000Z' }
    for (const reportType of ['weeks', 'months'] as const) {
      const r = await getSalesByItem(venueId, { ...noche, startHour: '22:00', endHour: '06:00', reportType })
      expect((r.byPeriod ?? []).map(p => [p.period, p.grossSales])).toEqual([[inicio[reportType], 8]])
    }
  })

  it('de 03:00 a 02:59, que empieza antes del corte de las 4:00: el día empieza a las 3:00 de la fecha pedida', async () => {
    const r = await getSalesByItem(venueId, { ...NOCHE_17, startHour: '03:00', endHour: '02:59', reportType: 'summary' })
    expect(nombres(r)).toContain('Panadería 17 03:30')
    expect(nombres(r)).not.toContain('Panadería 18 03:30')
    // 200 + 30 del 17 de mañana, 1 + 1000 de la noche y 100 + 10 + 2 de su madrugada.
    expect(r.totals.grossSales).toBeCloseTo(1343, 2)
    const porDia = await getSalesByItem(venueId, { ...NOCHE_17, startHour: '03:00', endHour: '02:59', reportType: 'days' })
    expect((porDia.byPeriod ?? []).map(p => [p.period, p.grossSales])).toEqual([['2026-11-17T10:00:00.000Z', 1343]])
  })
})

describe('Un horario que empieza antes del corte de las 4:00 y no pasa de medianoche (hz:08222a89:D3)', () => {
  const conVenta = (r: Awaited<ReturnType<typeof getSalesByItem>>) =>
    (r.byPeriod ?? []).filter(p => p.grossSales > 0).map(p => [p.period, p.grossSales])
  const LAS_DOS = { ...MANANA_20, endDate: MANANA_21.endDate }

  it.each([
    ['03:00', '11:00', 11_110, 22_220], // su propia mañana, desde las 3:00 en punto hasta las 11:00:59
    ['02:00', '06:00', 1_111, 2_222], // empate: su propia fecha
    ['01:00', '05:00', 2_222, 0], // el bar que cierra a las 5: la madrugada siguiente, completa
    ['00:00', '23:59', 111_222, 222_000], // «desde que empieza el día»: lo mismo que «Todo el día»
    ['00:00', '14:18', 111_222, 222_000],
    [undefined, undefined, 111_222, 222_000],
  ])(
    'de %s a %s: cada mañana en su fecha, igual en la tabla, por categoría, por días y en las promociones',
    async (startHour, endHour, el20, el21) => {
      for (const [dia, total] of [
        [MANANA_20, el20],
        [MANANA_21, el21],
      ] as const) {
        const r = await getSalesByItem(venueId, { ...dia, startHour, endHour, reportType: 'summary' })
        expect(r.totals.grossSales).toBeCloseTo(total, 2)
        expect(r.items.reduce((s, i) => s + (i.promotions ?? []).reduce((n, p) => n + p.netSales, 0), 0)).toBeCloseTo(total, 2)
        const porCategoria = await getSalesByItem(venueId, { ...dia, startHour, endHour, reportType: 'summary', groupBy: 'category' })
        expect(porCategoria.totals.grossSales).toBeCloseTo(total, 2)
      }
      const porDia = await getSalesByItem(venueId, { ...LAS_DOS, startHour, endHour, reportType: 'days' })
      expect(conVenta(porDia)).toEqual(
        [
          [MANANA_20.startDate, el20],
          [MANANA_21.startDate, el21],
        ].filter(([, total]) => total),
      )
      const porDiaDeLaSemana = await getSalesByItem(venueId, { ...LAS_DOS, startHour, endHour, reportType: 'dailySum' })
      expect(new Map(conVenta(porDiaDeLaSemana) as [string, number][])).toEqual(
        new Map(
          (
            [
              ['friday', el20],
              ['saturday', el21],
            ] as const
          ).filter(([, total]) => total),
        ),
      )
    },
  )

  it('«Resumen por horas» de 03:00 a 11:00 empieza en las 3:00, con lo de esa mañana', async () => {
    const r = await getSalesByItem(venueId, { ...MANANA_21, startHour: '03:00', endHour: '11:00', reportType: 'hourlySum' })
    expect(r.byPeriod?.[0].period).toBe('03:00')
    expect(conVenta(r)).toEqual([
      ['03:00', 220],
      ['04:00', 2_000],
      ['11:00', 20_000],
    ])
  })
})
