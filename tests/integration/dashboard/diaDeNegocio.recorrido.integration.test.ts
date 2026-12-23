/**
 * El RECORRIDO de la promesa del día de negocio (REAL PostgreSQL · hz:117e7d39:D6, Task 6).
 *
 * En un negocio de la Ciudad de México y en uno de Tijuana, tres cobros a las mismas horas de SU reloj: 23:50 del sábado 5,
 * 1:30 ($10 de propina) y 4:10 del domingo 6 (dic-2026). El día va de 4:00 a. m. a 3:59:59.999 a. m. del siguiente en la zona de
 * cada negocio, así que los dos primeros son del día 5 y el tercero del 6. Se comprueba:
 *  (a) el DÍA de cada cobro es el mismo en todas las lecturas: el Resumen de ventas, su «Por día» y su exporte, el Inicio («Ayer» y
 *      «Hoy»), el correo de la mañana y la IA (daily_sales, sales_by_payment_method, list_payments, sales_by_channel,
 *      export_sales_summary);
 *  (b) las lecturas de la MISMA cifra dan el mismo total: el Resumen con la marca, su exporte, el Inicio, el correo y las herramientas
 *      de la IA que leen el Resumen (sales_by_channel, export_sales_summary);
 *  (c) cada ventana es la del día de negocio en la zona de SU negocio (Tijuana empieza dos horas después que la Ciudad de México).
 *
 * `daily_sales` y `list_payments` no se comparan contra el Resumen: cuentan los abonos de una cuenta abierta y el Resumen no (ajeno,
 * previo a este cambio); aquí sólo se comprueba en qué día cae cada cobro.
 *
 *   Sólo en la nube (base desechable): ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects integration \
 *     --testPathPattern "diaDeNegocio.recorrido" --runInBand --ci
 */
jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: () => null } }))

import prisma from '@/utils/prismaClient'
import {
  flattenSalesSummaryForExport,
  getSalesSummary,
  type SalesSummaryExportRow,
  type SalesSummaryFilters,
  type SalesSummaryMetrics,
} from '@/services/dashboard/sales-summary.dashboard.service'
import { getBasicMetricsData, getVentasDelInicio } from '@/services/dashboard/generalStats.dashboard.service'
import { nightlyReportWindows } from '@/jobs/nightly-sales-summary.job'
import { registerSalesTools } from '@/mcp/tools/sales'
import { registerPaymentTools } from '@/mcp/tools/payments'
import { registerSalesByChannelTools } from '@/mcp/tools/salesByChannel'
import type { McpScope } from '@/mcp/scope'
import { finDelDiaDeNegocio, hoyDeNegocio, inicioDelDiaDeNegocio } from '@/utils/diaDeNegocio'
import { addCivilDays } from '@/utils/venueDateKeys'

jest.setTimeout(60000)

const D5 = '2026-12-05'
const D6 = '2026-12-06'
type Dia = typeof D5 | typeof D6

const ZONAS = [
  {
    nombre: 'Ciudad de México',
    tz: 'America/Mexico_City', // UTC−6 todo el año
    cobros: ['2026-12-06T05:50:00.000Z', '2026-12-06T07:30:00.000Z', '2026-12-06T10:10:00.000Z'],
    dias: {
      [D5]: { inicio: '2026-12-05T10:00:00.000Z', fin: '2026-12-06T09:59:59.999Z' },
      [D6]: { inicio: '2026-12-06T10:00:00.000Z', fin: '2026-12-07T09:59:59.999Z' },
    },
    madrugadaDel7: '2026-12-07T07:45:00.000Z', // 1:45 a. m. del 7: el panel abierto a esa hora
    correoDel7: '2026-12-07T13:02:00.000Z', // 7:02 a. m. del 7: la corrida del correo
  },
  {
    nombre: 'Tijuana',
    tz: 'America/Tijuana', // UTC−8 en diciembre
    cobros: ['2026-12-06T07:50:00.000Z', '2026-12-06T09:30:00.000Z', '2026-12-06T12:10:00.000Z'],
    dias: {
      [D5]: { inicio: '2026-12-05T12:00:00.000Z', fin: '2026-12-06T11:59:59.999Z' },
      [D6]: { inicio: '2026-12-06T12:00:00.000Z', fin: '2026-12-07T11:59:59.999Z' },
    },
    madrugadaDel7: '2026-12-07T09:45:00.000Z',
    correoDel7: '2026-12-07T15:02:00.000Z',
  },
] as const
type Zona = (typeof ZONAS)[number]

const MONTOS = [100, 50, 30]
const PROPINAS = [0, 10, 0] // la propina va en el cobro de la 1:30: tiene que seguirlo al día 5
/** Por día: la venta (sin propina) y lo cobrado (con propina). */
const ESPERADO = {
  ventas: { [D5]: { cobros: 2, monto: 150 }, [D6]: { cobros: 1, monto: 30 } },
  cobrado: { [D5]: { cobros: 2, monto: 160 }, [D6]: { cobros: 1, monto: 30 } },
}

const s = `recorrido-${Date.now()}`
let orgId: string
const venueDe = new Map<string, string>()
let seq = 0

type Handler = (args: Record<string, unknown>, extra: unknown) => Promise<{ content: Array<{ text: string }> }>
const handlers = new Map<string, Handler>()
const ia = async (name: string, args: Record<string, unknown>) => JSON.parse((await handlers.get(name)!(args, {})).content[0].text)

async function venta(venueId: string, monto: number, propina: number, at: Date) {
  seq += 1
  const order = await prisma.order.create({
    data: {
      venueId,
      orderNumber: `REC-${seq}-${s}`,
      createdAt: at,
      contratoDePrecio: 'IVA_INCLUIDO',
      subtotal: monto,
      taxAmount: 0,
      discountAmount: 0,
      tipAmount: 0,
      total: monto,
      status: 'COMPLETED',
      paymentStatus: 'PAID',
      items: { create: [{ productName: 'Café', quantity: 1, unitPrice: monto, taxAmount: 0, total: monto }] },
    },
    select: { id: true },
  })
  await prisma.payment.create({
    data: {
      venueId,
      orderId: order.id,
      amount: monto,
      tipAmount: propina,
      method: 'CASH',
      status: 'COMPLETED',
      type: 'REGULAR',
      feePercentage: 0,
      feeAmount: 0,
      netAmount: monto + propina,
      createdAt: at,
    },
  })
}

beforeAll(async () => {
  orgId = (
    await prisma.organization.create({
      data: { name: `Recorrido ${s}`, email: `${s}@example.test`, phone: '0000000000' },
      select: { id: true },
    })
  ).id
  for (const z of ZONAS) {
    const venueId = (
      await prisma.venue.create({
        // Exento del plan: el Resumen, el exporte y la IA dejan leer cualquier día (lo de los planes no es de esta prueba).
        data: { organizationId: orgId, name: `rec-${z.tz}-${s}`, slug: `rec-${seq++}-${s}`, timezone: z.tz, seatCapExempt: true },
        select: { id: true },
      })
    ).id
    venueDe.set(z.tz, venueId)
    for (let i = 0; i < 3; i++) await venta(venueId, MONTOS[i], PROPINAS[i], new Date(z.cobros[i]))
  }

  const venues = [...venueDe.values()]
  const scope = {
    staffId: `staff-${s}`,
    activeOrg: orgId,
    allowedVenueIds: venues,
    scopes: ['mcp:read'],
    perVenueAccess: new Map(venues.map(v => [v, { role: 'OWNER', corePermissions: ['*:*'], isSuperAdmin: false }])),
  } as unknown as McpScope
  const reg = { tool: (...a: unknown[]) => handlers.set(a[0] as string, a[a.length - 1] as Handler) } as never
  registerSalesTools(reg, scope)
  registerPaymentTools(reg, scope)
  registerSalesByChannelTools(reg, scope)
})

afterAll(async () => {
  for (const venueId of venueDe.values()) {
    if (!venueId) continue // limpieza nueva: nunca un deleteMany sin negocio
    await prisma.payment.deleteMany({ where: { venueId } })
    await prisma.orderItem.deleteMany({ where: { order: { venueId } } })
    await prisma.order.deleteMany({ where: { venueId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
  }
  if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
  await prisma.$disconnect()
})

const centavos = (n: number | null | undefined) => Math.round((n ?? 0) * 100) / 100 + 0 // `+ 0`: un −0 del exporte vale 0
/** La misma cifra, por su nombre, venga de donde venga. */
type Cifras = { grossSales: number; netSales: number; tips: number; totalCollected: number; transactionCount: number }
const cifras = (m: Pick<SalesSummaryMetrics, keyof Cifras>): Cifras => ({
  grossSales: centavos(m.grossSales),
  netSales: centavos(m.netSales),
  tips: centavos(m.tips),
  totalCollected: centavos(m.totalCollected),
  transactionCount: m.transactionCount,
})
const fila = (rows: SalesSummaryExportRow[], section: string, label: string) => {
  const r = rows.find(x => x.section === section && x.label === label)
  if (!r) throw new Error(`Sin la fila «${label}» (${section}) en el exporte`)
  return r
}
/** Los totales del exporte (archivo del panel o la IA) con los nombres del Resumen. */
const cifrasDelExporte = (rows: SalesSummaryExportRow[]): Cifras => ({
  grossSales: centavos(fila(rows, 'totals', 'Ventas brutas').amount),
  netSales: centavos(fila(rows, 'totals', 'Ventas netas').amount),
  tips: centavos(fila(rows, 'totals', 'Propinas').amount),
  totalCollected: centavos(fila(rows, 'totals', 'Total cobrado').amount),
  transactionCount: fila(rows, 'totals', 'Ventas brutas').count ?? -1,
})
const porDia = (leer: (d: Dia) => Promise<{ cobros: number; monto: number }>) =>
  Promise.all([leer(D5), leer(D6)]).then(([a, b]) => ({ [D5]: a, [D6]: b }))
/** Las barras (o filas) por periodo, con el día de negocio de su inicio; un periodo inesperado queda con su clave cruda. */
const barrasPorDia = (z: Zona, barras: Array<{ clave: string; cobros: number; monto: number }>) =>
  Object.fromEntries(
    barras.map(b => {
      const dia = (Object.keys(z.dias) as Dia[]).find(d => z.dias[d].inicio === b.clave || d === b.clave) ?? b.clave
      return [dia, { cobros: b.cobros, monto: centavos(b.monto) }]
    }),
  )

describe.each(ZONAS)('Recorrido del día de negocio · $nombre', z => {
  const venueId = () => venueDe.get(z.tz)!
  const ventana = (d: Dia) => ({ startDate: z.dias[d].inicio, endDate: z.dias[d].fin })
  const DOS_DIAS = { startDate: z.dias[D5].inicio, endDate: z.dias[D6].fin }
  const resumen = (f: Partial<SalesSummaryFilters> & { startDate: string; endDate: string }) =>
    getSalesSummary(venueId(), { timezone: z.tz, diaDeNegocio: true, ...f })

  it('los cobros son a las 23:50 del 5 y a la 1:30 y 4:10 del 6 en el reloj del negocio', () => {
    const reloj = new Intl.DateTimeFormat('en-US', { timeZone: z.tz, day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    const hora = (iso: string) => {
      const p = Object.fromEntries(reloj.formatToParts(new Date(iso)).map(x => [x.type, x.value]))
      return `${p.day} ${p.hour}:${p.minute}`
    }
    expect(z.cobros.map(hora)).toEqual(['5 23:50', '6 01:30', '6 04:10'])
  })

  it('🔴 (c) cada lectura usa la ventana del día de negocio en la zona de SU negocio', async () => {
    // El módulo que comparten todas.
    for (const d of [D5, D6] as Dia[]) {
      expect(inicioDelDiaDeNegocio(d, z.tz).toISOString()).toBe(z.dias[d].inicio)
      expect(finDelDiaDeNegocio(d, z.tz).toISOString()).toBe(z.dias[d].fin)
    }
    // El correo de las 7:02 del 7 reporta el 6 y lo compara con el 5.
    const correo = nightlyReportWindows(new Date(z.correoDel7), z.tz, 'yesterday')
    expect([correo.reportDay, correo.previousDay].map(w => [w.start.toISOString(), w.end.toISOString()])).toEqual([
      [z.dias[D6].inicio, z.dias[D6].fin],
      [z.dias[D5].inicio, z.dias[D5].fin],
    ])
    // La IA, con días sueltos.
    for (const d of [D5, D6] as Dia[]) {
      const { inicio, fin } = z.dias[d]
      expect((await ia('daily_sales', { venueId: venueId(), date: d })).window).toMatchObject({ start: inicio, end: fin, timezone: z.tz })
      expect((await ia('sales_by_payment_method', { venueId: venueId(), fromDate: d, toDate: d })).window).toMatchObject({
        from: inicio,
        to: fin,
      })
      expect((await ia('list_payments', { venueId: venueId(), fromDate: d, toDate: d })).window).toEqual({ start: inicio, end: fin })
      expect((await ia('sales_by_channel', { venueId: venueId(), fromDate: d, toDate: d })).window).toEqual({
        startDate: inicio,
        endDate: fin,
      })
      expect((await ia('export_sales_summary', { venueId: venueId(), fromDate: d, toDate: d })).window).toEqual({
        startDate: inicio,
        endDate: fin,
      })
    }
    // Las barras de «Por día» empiezan a las 4:00 a. m. de cada día.
    expect((await resumen({ ...DOS_DIAS, reportType: 'days' })).byPeriod?.map(p => p.period)).toEqual([
      z.dias[D5].inicio,
      z.dias[D6].inicio,
    ])
  })

  it('🔴 (a) cada cobro cae el mismo día en todas las lecturas: 23:50 y 1:30 el 5, 4:10 el 6', async () => {
    const v = venueId()
    // El panel abierto a la 1:45 a. m. del 7: «Hoy» todavía es el 6 y «Ayer» el 5.
    const hoy = hoyDeNegocio(z.tz, new Date(z.madrugadaDel7)) as Dia
    const ayer = addCivilDays(hoy, -1) as Dia
    expect([ayer, hoy]).toEqual([D5, D6])
    const correo = nightlyReportWindows(new Date(z.correoDel7), z.tz, 'yesterday')
    const ventanaDelCorreo = { [D5]: correo.previousDay, [D6]: correo.reportDay }
    const porDiaDelPanel = await resumen({ ...DOS_DIAS, reportType: 'days' })
    const porDiaDelExporte = await resumen({ ...DOS_DIAS, reportType: 'days', groupBy: 'paymentMethod' })
    const exporteDeLaIa = await ia('export_sales_summary', {
      venueId: v,
      fromDate: D5,
      toDate: D6,
      sections: 'byPeriod',
      reportType: 'days',
    })
    const filasPorDia = (rows: SalesSummaryExportRow[]) =>
      barrasPorDia(
        z,
        rows.filter(r => r.section === 'byPeriod').map(r => ({ clave: r.label, cobros: r.count ?? -1, monto: r.amount ?? -1 })),
      )

    const ventas = {
      'Resumen de ventas': await porDia(async d => {
        const r = await resumen(ventana(d))
        return { cobros: r.summary.transactionCount, monto: centavos(r.summary.grossSales) }
      }),
      'Resumen «Por día»': barrasPorDia(
        z,
        (porDiaDelPanel.byPeriod ?? []).map(p => ({
          clave: p.period,
          cobros: p.metrics.transactionCount,
          monto: p.metrics.grossSales ?? -1,
        })),
      ),
      // «Ventas brutas» y «Transacciones» del Inicio, con el «Ayer» y el «Hoy» que arma el panel.
      'Inicio («Ayer» y «Hoy»)': await porDia(async d => {
        const fechas = { fromDate: inicioDelDiaDeNegocio(d, z.tz).toISOString(), toDate: finDelDiaDeNegocio(d, z.tz).toISOString() }
        const [{ ventas: inicio }, tarjetas] = await Promise.all([
          getVentasDelInicio(v, fechas),
          getBasicMetricsData(v, { ...fechas, responseMode: 'aggregated-v1' }, { diaDeNegocio: true }),
        ])
        return { cobros: tarjetas.summary.totalTransactions, monto: centavos(inicio?.grossSales) }
      }),
      // El correo lee el Resumen como el job: sin la marca (sólo pide la cabecera) y con la ventana de `nightlyReportWindows`.
      'Correo de la mañana': await porDia(async d => {
        const w = ventanaDelCorreo[d]
        const r = await getSalesSummary(v, {
          startDate: w.start.toISOString(),
          endDate: w.end.toISOString(),
          groupBy: 'paymentMethod',
          timezone: z.tz,
        })
        return { cobros: r.summary.transactionCount, monto: centavos(r.summary.grossSales) }
      }),
      'IA · daily_sales': await porDia(async d => {
        const r = await ia('daily_sales', { venueId: v, date: d })
        return { cobros: r.completedCount, monto: centavos(r.gross) }
      }),
      'IA · sales_by_payment_method (netSales)': await porDia(async d => {
        const r = await ia('sales_by_payment_method', { venueId: v, fromDate: d, toDate: d })
        return {
          cobros: r.netSales.byMethod.reduce((n: number, m: { count: number }) => n + m.count, 0),
          monto: centavos(r.netSales.total),
        }
      }),
      'IA · list_payments': await porDia(async d => {
        const r = await ia('list_payments', { venueId: v, fromDate: d, toDate: d })
        return { cobros: r.summary.completed.count, monto: centavos(r.summary.completed.gross) }
      }),
      'IA · sales_by_channel': await porDia(async d => {
        const r = await ia('sales_by_channel', { venueId: v, fromDate: d, toDate: d })
        return { cobros: r.headline.transactionCount, monto: centavos(r.headline.grossSales) }
      }),
    }
    const cobrado = {
      // El archivo del panel: las filas de «Por periodo» llevan lo cobrado (con propina) y la fecha del día de negocio.
      'Exporte del Resumen («Por periodo»)': filasPorDia(flattenSalesSummaryForExport(porDiaDelExporte, ['byPeriod'], z.tz).rows),
      'IA · export_sales_summary («Por periodo»)': filasPorDia(exporteDeLaIa.rows),
      'IA · sales_by_payment_method (grossCollected)': await porDia(async d => {
        const r = await ia('sales_by_payment_method', { venueId: v, fromDate: d, toDate: d })
        return {
          cobros: r.grossCollected.byMethod.reduce((n: number, m: { count: number }) => n + m.count, 0),
          monto: centavos(r.grossCollected.total),
        }
      }),
    }

    expect(ventas).toEqual(Object.fromEntries(Object.keys(ventas).map(k => [k, ESPERADO.ventas])))
    expect(cobrado).toEqual(Object.fromEntries(Object.keys(cobrado).map(k => [k, ESPERADO.cobrado])))
  })

  it('🔴 (b) la misma cifra da el mismo total en el Resumen, su exporte, el Inicio, el correo y la IA que lee el Resumen', async () => {
    const v = venueId()
    const correo = nightlyReportWindows(new Date(z.correoDel7), z.tz, 'yesterday')
    const ventanaDelCorreo = { [D5]: correo.previousDay, [D6]: correo.reportDay }
    const porDiaDelPanel = await resumen({ ...DOS_DIAS, reportType: 'days' })

    for (const d of [D5, D6] as Dia[]) {
      const base = cifras((await resumen(ventana(d))).summary)
      const barra = porDiaDelPanel.byPeriod?.find(p => p.period === z.dias[d].inicio)
      const w = ventanaDelCorreo[d]
      const delCorreo = await getSalesSummary(v, {
        startDate: w.start.toISOString(),
        endDate: w.end.toISOString(),
        groupBy: 'paymentMethod',
        timezone: z.tz,
      })
      const delArchivo = await resumen({ ...ventana(d), groupBy: 'paymentMethod' })
      const { ventas: delInicio } = await getVentasDelInicio(v, { fromDate: z.dias[d].inicio, toDate: z.dias[d].fin })
      const canal = await ia('sales_by_channel', { venueId: v, fromDate: d, toDate: d })
      const exporteIa = await ia('export_sales_summary', { venueId: v, fromDate: d, toDate: d, sections: 'totals' })

      expect({ dia: d, ...base }).toEqual({
        dia: d,
        grossSales: ESPERADO.ventas[d].monto,
        netSales: ESPERADO.ventas[d].monto,
        tips: ESPERADO.cobrado[d].monto - ESPERADO.ventas[d].monto,
        totalCollected: ESPERADO.cobrado[d].monto,
        transactionCount: ESPERADO.ventas[d].cobros,
      })
      expect({
        dia: d,
        'Resumen «Por día»': barra && cifras(barra.metrics),
        'Exporte del Resumen': cifrasDelExporte(flattenSalesSummaryForExport(delArchivo, ['totals'], z.tz).rows),
        'Correo de la mañana': cifras(delCorreo.summary),
        'IA · sales_by_channel': cifras(canal.headline),
        'IA · export_sales_summary': cifrasDelExporte(exporteIa.rows),
        'Inicio («Ventas brutas» y «Ventas netas»)': delInicio && {
          grossSales: centavos(delInicio.grossSales),
          netSales: centavos(delInicio.netSales),
        },
      }).toEqual({
        dia: d,
        'Resumen «Por día»': base,
        'Exporte del Resumen': base,
        'Correo de la mañana': base,
        'IA · sales_by_channel': base,
        'IA · export_sales_summary': base,
        'Inicio («Ventas brutas» y «Ventas netas»)': { grossSales: base.grossSales, netSales: base.netSales },
      })
    }

    // Los dos días juntos: sin hueco ni encime entre el 5 y el 6 (la suma de los dos días, en el Resumen y en la IA).
    const dos = cifras(porDiaDelPanel.summary)
    expect(dos).toEqual({ grossSales: 180, netSales: 180, tips: 10, totalCollected: 190, transactionCount: 3 })
    expect(cifrasDelExporte((await ia('export_sales_summary', { venueId: v, fromDate: D5, toDate: D6, sections: 'totals' })).rows)).toEqual(
      dos,
    )
    expect(cifras((await ia('sales_by_channel', { venueId: v, fromDate: D5, toDate: D6 })).headline)).toEqual(dos)
  })
})
