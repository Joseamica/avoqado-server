import { randomUUID } from 'crypto'
import type { McpScope } from '@/mcp/scope'
import { registerCompareSalesPeriodsTools } from '@/mcp/tools/compareSalesPeriods'
import { registerOverviewTools } from '@/mcp/tools/overview'
import { registerSalesTools } from '@/mcp/tools/sales'
import { registerSalesByChannelTools } from '@/mcp/tools/salesByChannel'
import { registerTrendTools } from '@/mcp/tools/trends'
import asistente from '@/services/dashboard/assistant.dashboard.service'
import { getBasicMetricsData } from '@/services/dashboard/generalStats.dashboard.service'
import { getIndicadoresDelTablero } from '@/services/dashboard/indicadoresDelTablero.service'
import { getSalesSummary } from '@/services/dashboard/sales-summary.dashboard.service'
import { SharedQueryService } from '@/services/dashboard/shared-query.service'
import { getHistoricalSummaries, HistoricalGrouping } from '@/services/tpv/historical-reports.service'
import { getShiftsSummary } from '@/services/tpv/shift.tpv.service'
import { crearEncargo } from '@/services/workOrders/borrador.service'
import { finDelDiaDeNegocio, inicioDelDiaDeNegocio } from '@/utils/diaDeNegocio'
import prisma from '@/utils/prismaClient'
import { alta, cerrar, cuentaDeEncargo, escenarioDeEncargos, mover, reloj } from '../../__helpers__/encargos'

jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
// El plan no se prueba aquí: todas las sucursales traen los reportes.
jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venueHasFeatureAccess: jest.fn(async () => true),
  venuesWithFeatureAccess: jest.fn(async (ids: string[]) => new Set(ids)),
}))
// La bitácora que se escribe sin esperarla no llega tarde a la limpieza.
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))
jest.setTimeout(120_000)

const [MEXICO, CANCUN] = ['America/Mexico_City', 'America/Cancun']
const [LUNES, VIERNES, SABADO, DOMINGO] = ['2026-03-02', '2026-03-06', '2026-03-07', '2026-03-08']
const a = (dia: string, hora = '12:00') => new Date(`${dia}T${hora}:00-06:00`)
const centavos = (n: number) => Math.round(n * 100) / 100
const suma = (porClave: Record<string, number>) => centavos(Object.values(porClave).reduce((t, n) => t + n, 0))

/** Lo que un lector dice del día; lo que no contesta, no viene. */
type Dicho = { ventas?: number; cobros?: number; propinas?: number; numero?: number; promedio?: number; abonos?: number }

/**
 * Encargos, bloque 1a-2, tarea 10: el asistente, Inicio y el historial de la terminal cuentan un encargo el día en que quedó pagado, y
 * dicen aparte lo que entró antes. Cada día se mira con lo que había ESE día, contra el Resumen de ventas.
 */
describe('Encargos: lo que contestan el asistente, Inicio y el historial de la terminal', () => {
  const { sucursal, persona, cliente, limpiar } = escenarioDeEncargos()
  /** `v`: abono y saldo. `w`, en otra zona: un abono con tarjeta y se le perdona el resto. `z`: sin encargos. */
  let [v, w, z] = ['', '', '']
  let [ana, beto, comercio] = ['', '', '']
  const borrarAlFinal: (() => Promise<unknown>)[] = []

  const tools = new Map<string, (args: object, extra: unknown) => Promise<{ content: { text: string }[] }>>()
  const tool = async (nombre: string, args: object = {}) => JSON.parse((await tools.get(nombre)!(args, {})).content[0].text)

  const encargo = async (venueId: string, total: number, importe: number, mas: Parameters<typeof mover>[3]) => {
    const { id } = await crearEncargo(venueId, alta(await cliente(venueId)), { staffId: ana, verCostos: false, verLiga: false })
    const cuenta = await cuentaDeEncargo(await prisma.workOrder.findUniqueOrThrow({ where: { id } }), {
      total,
      abonos: [{ importe, cuando: a(LUNES), propina: Number(mas?.tipAmount ?? 0), metodo: mas?.method, mas }],
    })
    return cuenta
  }
  const vender = async (venueId: string, total: number, cuando: Date) => {
    const cuenta = await prisma.order.create({
      data: {
        venueId,
        orderNumber: randomUUID(),
        contratoDePrecio: 'IVA_INCLUIDO',
        subtotal: total,
        taxAmount: 0,
        total,
        paidAmount: total,
        status: 'COMPLETED',
        paymentStatus: 'PAID',
        createdAt: cuando,
        completedAt: cuando,
        items: { create: { productName: 'Collar', quantity: 1, unitPrice: total, taxAmount: 0, total } },
      },
    })
    await mover(cuenta, total, cuando)
  }

  const delDia = (zona: string, dia: string) => [inicioDelDiaDeNegocio(dia, zona), finDelDiaDeNegocio(dia, zona)] as const

  const resumen = async (venueId: string, zona: string, dia: string) => {
    const [desde, hasta] = delDia(zona, dia)
    const { summary: s } = await getSalesSummary(venueId, {
      startDate: desde.toISOString(),
      endDate: hasta.toISOString(),
      timezone: zona,
      includePrepaid: true,
    })
    return {
      ventas: centavos(s.netSales!),
      cobros: s.transactionCount + s.refundCount!,
      propinas: centavos(s.tips),
      numero: s.orderCount!,
      promedio: s.orderCount ? centavos(s.netSales! / s.orderCount) : 0,
      abonos: s.workOrderPayments || undefined,
    }
  }

  const LECTORES: Record<string, (venueId: string, zona: string, dia: string) => Promise<Dicho>> = {
    'L54 · daily_sales': async (venueId, _zona, date) => {
      const r = await tool('daily_sales', { venueId, date })
      // Lo que se reparte por forma de pago y por tipo suma las ventas, y nada queda en $0.
      expect([suma(r.byMethod), suma(r.byType)]).toEqual([r.gross, r.gross])
      expect(Object.values(r.byMethod)).not.toContain(0)
      expect(r.totalsByCurrency[0]).toMatchObject({ gross: r.gross, byMethod: r.byMethod, completedCount: r.completedCount })
      expect(r.totalsByCurrency[0].workOrderAdvances).toBe(r.workOrderAdvances)
      return { ventas: r.gross, cobros: r.completedCount, abonos: r.workOrderAdvances }
    },
    sales_by_payment_method: async (venueId, _zona, dia) => {
      const { netSales: n, workOrderPayments } = await tool('sales_by_payment_method', { venueId, fromDate: dia, toDate: dia })
      expect(centavos(n.byMethod.reduce((t: number, m: any) => t + m.total, 0))).toBe(n.total)
      return { ventas: n.total, abonos: workOrderPayments?.total }
    },
    'L55 · sales_comparison, ayer contra hoy': async venueId => {
      const { current: c } = await tool('sales_comparison', { venueId, days: 1 })
      return { ventas: c.gross, cobros: c.transactions, abonos: c.workOrderAdvances }
    },
    'L56 · today_overview': async venueId => {
      const { salesToday: s, workOrderAdvances: abonos } = await tool('today_overview', { venueId })
      return { ventas: s.gross, cobros: s.payments, propinas: s.tips, abonos }
    },
    revenue_by_venue: async venueId => {
      const fila = (await tool('revenue_by_venue', { days: 1 })).venues.find((f: any) => f.venueId === venueId)
      return { ventas: fila.gross, cobros: fila.transactions, abonos: fila.workOrderAdvances }
    },
    sales_by_channel: async (venueId, _zona, dia) => {
      const { headline: h, collectedInAdvanceNotSales: c } = await tool('sales_by_channel', { venueId, fromDate: dia, toDate: dia })
      return {
        ventas: h.netSales,
        cobros: h.transactionCount + h.refundCount,
        propinas: h.tips,
        abonos: c.workOrderPayments?.amount || undefined,
      }
    },
    compare_sales_periods: async (venueId, _zona, dia) => {
      const { lines } = await tool('compare_sales_periods', { venueId, fromDate: dia, toDate: dia })
      const linea = (key: string) => lines.find((l: any) => l.key === key)?.current
      return {
        ventas: linea('netSales'),
        cobros: linea('transactionCount') + linea('refundCount'),
        propinas: linea('tips'),
        abonos: linea('workOrderPayments') || undefined,
      }
    },
    'asistente del panel, ventas de hoy': async venueId => {
      const r = await (asistente as any).getSalesData(venueId, 'today')
      expect(r.principal).toBe(r.hoy)
      return { ventas: r.hoy, cobros: r.pagos.hoy, abonos: r.workOrderAdvances?.hoy || undefined }
    },
    'asistente del panel, gráfica de hoy': async venueId => {
      const r = await SharedQueryService.getSalesTimeSeries(venueId, 'today')
      return { ventas: r.totalRevenue, numero: r.totalOrders, abonos: r.workOrderAdvances }
    },
    'asistente del panel, ganancia de hoy': async venueId => ({
      ventas: (await SharedQueryService.getProfitAnalysis(venueId, 'today')).totalRevenue,
    }),
    'L15 · asistente del panel, cuánto vendí': async venueId => {
      const r = await SharedQueryService.getSalesForPeriod(venueId, 'today')
      return {
        ventas: r.totalRevenue,
        cobros: r.paymentCount,
        numero: r.orderCount,
        promedio: r.averageTicket,
        abonos: r.workOrderAdvances,
      }
    },
    'L07 · Inicio, «Órdenes»': async (venueId, zona, dia) => {
      const { orderStats } = await getIndicadoresDelTablero(venueId, ...delDia(zona, dia), { conReservas: false })
      return { numero: orderStats.totalOrders }
    },
    'L47 · Inicio, número de ventas': async (venueId, zona, dia) => {
      const [fromDate, toDate] = delDia(zona, dia).map(d => d.toISOString())
      return { numero: (await getBasicMetricsData(venueId, { fromDate, toDate, responseMode: 'aggregated-v1' })).summary.salesCount }
    },
    'Terminal › Historial, venta promedio': async (venueId, zona, dia) => {
      const [desde, hasta] = delDia(zona, dia)
      const { periods } = await getHistoricalSummaries(venueId, HistoricalGrouping.DAILY, desde, desde)
      const [periodo] = periods
      // Su importe es lo COBRADO, igual que el «Resumen» de la misma terminal (founder, 27-sep).
      const { summary } = await getShiftsSummary(venueId, { startTime: desde.toISOString(), endTime: hasta.toISOString() } as never)
      expect(periodo?.totalSales ?? 0).toBe(summary.totalSales)
      return { numero: periodo?.totalOrders ?? 0, promedio: periodo?.averageOrderValue ?? 0 }
    },
  }

  type Foto = { dicho: Dicho; delResumen: Required<Omit<Dicho, 'abonos'>> & Dicho }
  const fotos: Record<string, Record<string, Foto>> = {}
  const todas: Record<string, Record<string, any>> = {}
  const SUCURSALES = { v: 'con abono y saldo', w: 'con lo que faltaba perdonado', z: 'sin encargos' }
  const DIAS = { lunes: LUNES, viernes: VIERNES, sábado: SABADO }

  /** Lo que se veía ese día a las 8 de la noche. */
  const mirar = async (nombre: keyof typeof DIAS) => {
    const dia = DIAS[nombre]
    reloj(a(dia, '20:00').toISOString())
    try {
      for (const [cual, venueId, zona] of [
        ['v', v, MEXICO],
        ['w', w, CANCUN],
        ['z', z, MEXICO],
      ]) {
        const delResumen = await resumen(venueId, zona, dia)
        for (const [lector, lee] of Object.entries(LECTORES))
          fotos[`${lector} · ${nombre} · ${cual}`] = { x: { dicho: await lee(venueId, zona, dia), delResumen } } as never
      }
      todas[nombre] = {
        daily_sales: await tool('daily_sales', { date: dia }),
        sales_comparison: await tool('sales_comparison', { days: 1 }),
        revenue_by_venue: await tool('revenue_by_venue', { days: 1 }),
        sinEncargos: await Promise.all(
          ['daily_sales', 'sales_comparison', 'today_overview', 'sales_by_channel', 'compare_sales_periods', 'sales_by_payment_method'].map(
            t => tool(t, { venueId: z }),
          ),
        ),
        semanal: await tool('sales_comparison', { venueId: v, days: 7 }),
        personal: await (asistente as any).getStaffData(v),
      }
    } finally {
      jest.useRealTimers()
    }
  }

  beforeAll(async () => {
    ;[v, w, z] = [await sucursal(MEXICO), await sucursal(CANCUN), await sucursal(MEXICO)]
    ;[ana, beto] = [await persona(v), await persona(v)]
    const code = randomUUID()
    const { id: providerId } = await prisma.paymentProvider.create({ data: { code, name: code, type: 'PAYMENT_PROCESSOR' } })
    comercio = (await prisma.merchantAccount.create({ data: { providerId, externalMerchantId: code, credentialsEncrypted: {} } })).id
    borrarAlFinal.push(
      () => prisma.merchantAccount.deleteMany({ where: { id: comercio } }),
      () => prisma.paymentProvider.deleteMany({ where: { id: providerId } }),
    )
    const { organizationId } = await prisma.venue.findUniqueOrThrow({ where: { id: v } })
    const allowedVenueIds = [v, w, z]
    const scope = {
      staffId: ana,
      activeOrg: organizationId,
      allowedVenueIds,
      perVenueAccess: new Map(allowedVenueIds.map(id => [id, { role: 'OWNER', corePermissions: ['*:*'] }])),
    } as unknown as McpScope
    const server = { tool: (...x: unknown[]) => tools.set(x[0] as string, x[x.length - 1] as never) } as never
    for (const registrar of [
      registerSalesTools,
      registerTrendTools,
      registerOverviewTools,
      registerSalesByChannelTools,
      registerCompareSalesPeriodsTools,
    ])
      registrar(server, scope)

    const conTarjeta = { method: 'CREDIT_CARD', fundsFlow: 'AVOQADO_PROCESSED', merchantAccountId: comercio } as const
    const deV = await encargo(v, 1000, 300, { processedById: ana })
    const deW = await encargo(w, 900, 400, { ...conTarjeta, tipAmount: 20 })
    await vender(z, 80, a(LUNES))
    await mirar('lunes')

    await mover(deV, 700, a(VIERNES), { ...conTarjeta, tipAmount: 50, processedById: beto })
    await cerrar(deV.id, a(VIERNES))
    await cerrar(deW.id, a(VIERNES), { subtotal: 400, total: 420 })
    await vender(w, 50, a(VIERNES))
    await mirar('viernes')

    await mover(deV, -100, a(SABADO))
    await mirar('sábado')
  }, 240_000)
  afterAll(async () => {
    await limpiar()
    for (const borrar of borrarAlFinal) await borrar()
  })

  const cada = Object.keys(LECTORES).flatMap(lector =>
    Object.keys(DIAS).flatMap(dia => Object.entries(SUCURSALES).map(([cual, como]) => [lector, dia, como, cual] as const)),
  )
  it.each(cada)('%s, el %s, la sucursal %s: lo mismo que el Resumen', (lector, dia, _como, cual) => {
    const { dicho, delResumen } = fotos[`${lector} · ${dia} · ${cual}`].x
    const redondeado = Object.fromEntries(Object.entries(dicho).map(([k, n]) => [k, n === undefined ? n : centavos(n)]))
    expect(redondeado).toEqual(Object.fromEntries(Object.keys(dicho).map(k => [k, delResumen[k as keyof Dicho]])))
  })

  it('el lunes: $0 de ventas y $300 de abonos; el viernes, $1,000 de ventas', () => {
    const de = (dia: string, cual = 'v') => fotos[`L54 · daily_sales · ${dia} · ${cual}`].x.delResumen
    expect(de('lunes')).toEqual({ ventas: 0, cobros: 0, propinas: 0, numero: 0, promedio: 0, abonos: 300 })
    expect(de('viernes')).toEqual({ ventas: 1000, cobros: 1, propinas: 50, numero: 1, promedio: 1000, abonos: undefined })
    expect(de('sábado')).toMatchObject({ ventas: -100, numero: 0 })
    // La perdonada, su importe final; ese día no entró nada de ella.
    expect(de('lunes', 'w')).toMatchObject({ ventas: 0, numero: 0, abonos: 420 })
    expect(de('viernes', 'w')).toEqual({ ventas: 450, cobros: 1, propinas: 0, numero: 2, promedio: 225, abonos: undefined })
  })

  it('daily_sales dice cuánto de la venta se cobró ese día y cuánto ya se había recibido', () => {
    const { byMethod, byType } = todas.viernes.daily_sales
    // $700 del saldo; $300 y $400 ya habían entrado el lunes; $50 de la venta normal.
    expect(byMethod).toEqual({ CREDIT_CARD: 700, CASH: 50, WORK_ORDER_ADVANCES_APPLIED: 700 })
    expect(byType).toEqual({ REGULAR: 750, WORK_ORDER_ADVANCES_APPLIED: 700 })
    expect(todas.lunes.daily_sales).toMatchObject({ gross: 80, byMethod: { CASH: 80 }, workOrderAdvances: 720, completedCount: 1 })
  })

  it('daily_sales explica lo que ya se había recibido, sólo el día en que sale', () => {
    const nota = todas.viernes.daily_sales.workOrderNote
    expect(nota).toMatch(/^WORK_ORDER_ADVANCES_APPLIED .*ya se había recibido en días anteriores/)
    expect(nota).toContain('No es una forma de pago ni dinero que entró ese día')
    expect(nota).toContain('workOrderAdvances')
    // El lunes hubo abonos y ninguna venta de encargos.
    expect(todas.lunes.daily_sales).not.toHaveProperty('workOrderNote')
  })

  describe('sales_by_payment_method', () => {
    const porForma = async (venueId: string, fromDate: string, toDate = fromDate) =>
      tool('sales_by_payment_method', { venueId, fromDate, toDate })

    it('el día del abono no hay venta: su dinero va aparte, con su propina, y la nota lo dice', async () => {
      const lunes = await porForma(w, LUNES)
      expect(lunes.grossCollected).toEqual({ total: 420, byMethod: [{ method: 'CREDIT_CARD', total: 420, count: 1 }] })
      expect(lunes.netSales).toEqual({ total: 0, byMethod: [] })
      expect(lunes.workOrderPayments).toEqual({ total: 420, count: 1 })
      expect(lunes.note).toMatch(/workOrderPayments = .*todavía no son venta/)
      // De lunes a jueves el encargo seguía sin pagarse, aunque hoy ya esté pagado.
      expect(await porForma(v, LUNES, '2026-03-05')).toMatchObject({ netSales: { total: 0 }, workOrderPayments: { total: 300, count: 1 } })
    })

    it('el día en que queda pagado entran todos sus cobros, cada uno en su forma de pago, sin nota', async () => {
      const viernes = await porForma(v, VIERNES)
      expect(viernes.grossCollected).toEqual({ total: 750, byMethod: [{ method: 'CREDIT_CARD', total: 750, count: 1 }] })
      expect(viernes.netSales).toEqual({
        total: 1000,
        byMethod: [
          { method: 'CREDIT_CARD', total: 700, count: 1 },
          { method: 'CASH', total: 300, count: 1 },
        ],
      })
      // La que se perdonó, aunque ese día no entró nada de ella, junto a una venta normal de $50.
      expect((await porForma(w, VIERNES)).netSales.byMethod).toEqual([
        { method: 'CREDIT_CARD', total: 400, count: 1 },
        { method: 'CASH', total: 50, count: 1 },
      ])
      expect(JSON.stringify(viernes)).not.toMatch(/work_?order/i)
    })

    it('lo devuelto después de la venta se resta en su día, y en la semana nada se cuenta dos veces', async () => {
      expect((await porForma(v, SABADO)).netSales).toEqual({ total: -100, byMethod: [{ method: 'CASH', total: -100, count: 1 }] })
      const semana = await porForma(v, LUNES, SABADO)
      expect(semana.netSales).toEqual({
        total: 900,
        byMethod: [
          { method: 'CREDIT_CARD', total: 700, count: 1 },
          { method: 'CASH', total: 200, count: 2 },
        ],
      })
      expect(semana).not.toHaveProperty('workOrderPayments')
    })
  })

  it('el dinero de cada comercio es todo el que le cayó ese día, con sus abonos y propinas', () => {
    expect(todas.lunes.daily_sales.byMerchantAccount).toEqual({ [comercio]: 420 })
    expect(todas.viernes.daily_sales.byMerchantAccount).toEqual({ [comercio]: 750 })
  })

  it('todas las sucursales juntas suman las de cada una', () => {
    expect([todas.lunes, todas.viernes].map(d => d.revenue_by_venue.total)).toEqual([80, 1450])
    expect(todas.viernes.sales_comparison).toMatchObject({ current: { gross: 1450, transactions: 2 }, previous: { gross: 0 } })
    expect(todas.sábado.sales_comparison).toMatchObject({ current: { gross: -100 }, previous: { gross: 1450 } })
    expect(todas.lunes.sales_comparison.current).toMatchObject({ gross: 80, transactions: 1, workOrderAdvances: 720 })
  })

  it('la semana completa: cada venta en su día y lo mismo que el Resumen', async () => {
    const semana = { from: inicioDelDiaDeNegocio(LUNES, MEXICO), to: finDelDiaDeNegocio(SABADO, MEXICO) }
    const grafica = await SharedQueryService.getSalesTimeSeries(v, semana)
    // El lunes sólo entró un abono: no es un punto de la gráfica.
    expect(grafica.dataPoints.map(p => [p.date, p.revenue, p.orderCount])).toEqual([
      [VIERNES, 1000, 1],
      [SABADO, -100, 0],
    ])
    expect(grafica.workOrderAdvances).toBe(300)
    const [periodo] = (await getHistoricalSummaries(v, HistoricalGrouping.WEEKLY, semana.from, semana.from)).periods
    expect(periodo).toMatchObject({ totalSales: 900, totalOrders: 1, averageOrderValue: 900 })
    const deLaSemana = await getSalesSummary(v, {
      startDate: semana.from.toISOString(),
      endDate: semana.to.toISOString(),
      timezone: MEXICO,
      includePrepaid: true,
    })
    expect(deLaSemana.summary).toMatchObject({ netSales: 900, workOrderPayments: 300 })
    expect(todas.sábado.semanal).toMatchObject({
      current: { gross: 900, transactions: 2, workOrderAdvances: 300 },
      previous: { gross: 0, transactions: 0 },
    })
  })

  it('«¿Cuánto vendí?» y su gráfica dan lo mismo en cada periodo', async () => {
    reloj(a(SABADO, '20:00').toISOString())
    try {
      const semana = { from: inicioDelDiaDeNegocio(LUNES, MEXICO), to: finDelDiaDeNegocio(SABADO, MEXICO) }
      for (const venueId of [v, w, z])
        for (const periodo of ['today', 'yesterday', 'last7days', 'last30days', semana] as const) {
          const cuanto = await SharedQueryService.getSalesForPeriod(venueId, periodo)
          const grafica = await SharedQueryService.getSalesTimeSeries(venueId, periodo)
          expect([centavos(cuanto.totalRevenue), cuanto.workOrderAdvances]).toEqual([
            centavos(grafica.totalRevenue),
            grafica.workOrderAdvances,
          ])
        }
      expect(await SharedQueryService.getSalesForPeriod(v, semana)).toMatchObject({
        totalRevenue: 900,
        orderCount: 1,
        workOrderAdvances: 300,
      })
      expect(await SharedQueryService.getSalesForPeriod(z, semana)).not.toHaveProperty('workOrderAdvances')
    } finally {
      jest.useRealTimers()
    }
  })

  it('la gráfica del día va en el orden de la noche del negocio', async () => {
    reloj(a(VIERNES, '20:00').toISOString())
    try {
      // Una venta normal a la 1 a. m. (todavía viernes para el negocio) va después de la de mediodía.
      await vender(v, 5, a(SABADO, '01:00'))
      const { dataPoints } = await SharedQueryService.getSalesTimeSeries(v, 'today')
      expect(dataPoints.map(p => [p.date, p.revenue])).toEqual([
        ['12:00', 1000],
        ['01:00', 5],
      ])
    } finally {
      jest.useRealTimers()
    }
  })

  it('una consulta por zona, nunca una por sucursal', async () => {
    const crudas = jest.spyOn(prisma, '$queryRawUnsafe')
    await tool('revenue_by_venue', { days: 1 })
    // México y Cancún: dos, con tres sucursales.
    expect(crudas).toHaveBeenCalledTimes(2)
    crudas.mockRestore()
  })

  it('una sucursal sin encargos no los nombra', () => {
    for (const dia of Object.keys(DIAS)) expect(JSON.stringify(todas[dia].sinEncargos)).not.toMatch(/work_?order/i)
  })

  it('el personal: el importe es de quien cobró y la venta, de quien cobró el saldo', () => {
    const { ranking } = todas.viernes.personal
    expect(ranking.map((p: any) => [p.ventas, p.ordenes]).sort((x: number[], y: number[]) => x[0] - y[0])).toEqual([
      [300, 0],
      [700, 1],
    ])
    expect(todas.lunes.personal.ranking.map((p: any) => [p.ventas, p.ordenes]).sort((x: number[], y: number[]) => x[0] - y[0])).toEqual([
      [0, 0],
      [300, 0],
    ])
  })

  // Va al final: agrega una venta.
  it('con el saldo cobrado dos veces, lo ya recibido sale negativo y la nota lo dice', async () => {
    const cuenta = await encargo(w, 100, 40, {})
    await mover(cuenta, 60, a(DOMINGO))
    await mover(cuenta, 60, a(DOMINGO))
    await cerrar(cuenta.id, a(DOMINGO))
    const dia = await tool('daily_sales', { venueId: w, date: DOMINGO })
    expect(dia).toMatchObject({ gross: 100, byMethod: { CASH: 120, WORK_ORDER_ADVANCES_APPLIED: -20 } })
    expect(dia.workOrderNote).toMatch(/resta lo que se cobró de más.*suma cuando se devuelve.*negativo/)

    await mover(cuenta, -20, a('2026-03-09'))
    const alDevolver = await tool('daily_sales', { venueId: w, date: '2026-03-09' })
    expect(alDevolver).toMatchObject({
      gross: 0,
      byMethod: { CASH: -20, WORK_ORDER_ADVANCES_APPLIED: 20 },
      workOrderNote: dia.workOrderNote,
    })
    // Por forma de pago, lo cobrado de más cuenta hasta que se devuelve, como en cualquier venta cobrada dos veces.
    const porForma = async (date: string) => (await tool('sales_by_payment_method', { venueId: w, fromDate: date, toDate: date })).netSales
    expect(await porForma('2026-03-09')).toEqual({ total: -20, byMethod: [{ method: 'CASH', total: -20, count: 1 }] })
    expect(await porForma(DOMINGO)).toEqual({ total: 160, byMethod: [{ method: 'CASH', total: 160, count: 3 }] })
  })

  // También al final: un encargo cancelado con su abono devuelto.
  it('sales_by_payment_method: el abono de un encargo cancelado nunca fue venta, y lo devuelto se resta de los abonos', async () => {
    const [martes, miercoles] = ['2026-03-10', '2026-03-11']
    const cuenta = await encargo(w, 500, 200, {})
    await prisma.payment.updateMany({ where: { orderId: cuenta.id }, data: { createdAt: a(martes) } })
    await mover(cuenta, -200, a(miercoles))
    await prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT set_config('avoqado.encargo', 'on', true)`
      await tx.order.update({ where: { id: cuenta.id }, data: { status: 'CANCELLED' } })
    })
    const deDia = (fromDate: string, toDate = fromDate) => tool('sales_by_payment_method', { venueId: w, fromDate, toDate })
    const sinVentas = { total: 0, byMethod: [] }
    expect(await deDia(martes)).toMatchObject({ netSales: sinVentas, workOrderPayments: { total: 200, count: 1 } })
    expect(await deDia(miercoles)).toMatchObject({ netSales: sinVentas, workOrderPayments: { total: -200, count: 0 } })
    expect(await deDia(martes, miercoles)).toMatchObject({ netSales: sinVentas, workOrderPayments: { total: 0, count: 1 } })
  })
})
