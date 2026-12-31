process.env.OPENAI_API_KEY ||= 'clave-de-prueba'

import { randomUUID } from 'crypto'
import type { Order, Prisma } from '@prisma/client'
import { getCategoryBreakdown, getOrderSourcesBreakdown } from '@/jobs/nightly-sales-summary.job'
import type { McpScope } from '@/mcp/scope'
import { registerPaymentTools } from '@/mcp/tools/payments'
import { getPaymentById, getPaymentsData, fetchPaymentsForExport } from '@/services/dashboard/payment.dashboard.service'
import { getRefundsReport } from '@/services/dashboard/refunds.dashboard.service'
import { getSalesByItem } from '@/services/dashboard/sales-by-item.dashboard.service'
import { getSalesSummary } from '@/services/dashboard/sales-summary.dashboard.service'
import { canalDeLaCuenta, sqlCanalDeLaCuenta } from '@/services/dashboard/salesSummaryCanales'
import { COBROS_COLUMNAS, COBROS_POR_DEFECTO, cobros as exportador } from '@/services/exports/exportadores/cobros.exportador'
import asistente from '@/services/dashboard/text-to-sql-assistant.service'
import { closeSession, getTenderBreakdown } from '@/services/mobile/cash-drawer.mobile.service'
import { getCategoriasDelCorte } from '@/services/mobile/categoriasDelCorte.service'
import { getTransactionDetail, getTransactions } from '@/services/mobile/transaction.mobile.service'
import { getPayments } from '@/services/tpv/payment.tpv.service'
import { crearEncargo } from '@/services/workOrders/borrador.service'
import { finDelDiaDeNegocio, inicioDelDiaDeNegocio } from '@/utils/diaDeNegocio'
import prisma from '@/utils/prismaClient'
import { alta, cuentaDeEncargo, escenarioDeEncargos, mover } from '../../__helpers__/encargos'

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
jest.setTimeout(120_000)

const MEXICO = 'America/Mexico_City'
const [LUNES, VIERNES, SABADO] = ['2026-03-02', '2026-03-06', '2026-03-07']
const a = (dia: string, hora = '12:00') => new Date(`${dia}T${hora}:00-06:00`)
const rango = (dia: string) => ({
  startDate: inicioDelDiaDeNegocio(dia, MEXICO).toISOString(),
  endDate: finDelDiaDeNegocio(dia, MEXICO).toISOString(),
})

/**
 * Encargos, bloque 1a-2, tarea 11b: con nombre propio en los reportes, en el corte y en Pagos. La venta de un encargo es del canal
 * «Encargos» el día en que quedó pagada; en el corte, lo cobrado de encargos va en un solo renglón; y cada abono dice de qué encargo es.
 */
describe('Encargos: su canal, su renglón en el corte y de quién es cada abono', () => {
  const { sucursal: nueva, persona, cliente, limpiar } = escenarioDeEncargos()
  const sucursales: string[] = []
  const sucursal = async () => {
    const id = await nueva()
    sucursales.push(id)
    return id
  }
  let staffId: string
  let v: string
  /** `pagado`: 300 el lunes y 700 el viernes. `abierto`: 200 el viernes, de 500. `conMesa`: pagado, con lo que haría decir «Mesas». */
  let [pagado, abierto, conMesa, delPanel] = [] as unknown as Order[]

  const encargo = async (venueId: string, cuenta: Parameters<typeof cuentaDeEncargo>[1]) => {
    const { id } = await crearEncargo(venueId, alta(await cliente(venueId)), { staffId, verCostos: false, verLiga: false })
    return cuentaDeEncargo(await prisma.workOrder.findUniqueOrThrow({ where: { id } }), cuenta)
  }
  const venta = async (venueId: string, total: number, cuando: Date, mas: Partial<Prisma.OrderUncheckedCreateInput> = {}) =>
    prisma.order.create({
      data: {
        venueId,
        orderNumber: randomUUID().slice(0, 8),
        source: 'DASHBOARD_MANUAL',
        contratoDePrecio: 'IVA_INCLUIDO',
        subtotal: total,
        taxAmount: 0,
        total,
        status: 'COMPLETED',
        paymentStatus: 'PAID',
        createdAt: cuando,
        items: { create: { productName: 'Collar', quantity: 1, unitPrice: total, taxAmount: 0, total, createdAt: cuando } },
        ...mas,
      },
    })

  beforeAll(async () => {
    staffId = await persona()
    v = await sucursal()
    pagado = await encargo(v, {
      total: 1000,
      abonos: [
        { importe: 300, cuando: a(LUNES) },
        { importe: 700, cuando: a(VIERNES), metodo: 'CREDIT_CARD' },
      ],
      pagadaEn: a(VIERNES),
    })
    abierto = await encargo(v, { total: 500, abonos: [{ importe: 200, cuando: a(VIERNES, '13:00') }] })
    conMesa = await encargo(v, { total: 40, abonos: [{ importe: 40, cuando: a(VIERNES, '14:00') }], pagadaEn: a(VIERNES, '14:00') })
    const { id: tableId } = await prisma.table.create({ data: { venueId: v, number: '5', capacity: 4, qrCode: randomUUID() } })
    conMesa = await prisma.order.update({ where: { id: conMesa.id }, data: { source: 'TPV', tableId } })
    delPanel = await venta(v, 70, a(VIERNES, '15:00'))
    await mover(delPanel, 70, a(VIERNES, '15:00'))
    // El sábado se le regresan 100 de lo pagado: baja la venta de su canal.
    await mover(pagado, -100, a(SABADO), { method: 'CREDIT_CARD', processorData: { refundReason: 'OTHER' } })
  })
  afterAll(async () => {
    const deEstas = { venueId: { in: sucursales } }
    await prisma.cashDrawerEvent.deleteMany({ where: deEstas })
    await prisma.payment.deleteMany({ where: deEstas })
    await prisma.cashDrawerSession.deleteMany({ where: deEstas })
    await limpiar()
  })

  describe('de qué canal es la venta', () => {
    it('«Encargos» gana sobre las demás marcas, y las tres reglas dicen lo mismo de cada cuenta', async () => {
      const filas = await prisma.$queryRawUnsafe<Array<{ id: string; canal: string }>>(
        `SELECT o.id, ${sqlCanalDeLaCuenta('o')} AS canal FROM "Order" o WHERE o."venueId" = $1`,
        v,
      )
      const cuentas = await prisma.order.findMany({ where: { venueId: v } })
      const enJs = cuentas.map(o => ({ id: o.id, canal: canalDeLaCuenta(o.source, !!o.tableId, null, !!o.workOrderId) }))
      const porId = (x: { id: string }[]) => [...x].sort((m, n) => m.id.localeCompare(n.id))
      expect(porId(filas)).toEqual(porId(enJs))
      expect(Object.fromEntries(filas.map(f => [f.id, f.canal]))).toEqual({
        [pagado.id]: 'WORK_ORDERS',
        [abierto.id]: 'WORK_ORDERS',
        [conMesa.id]: 'WORK_ORDERS',
        [delPanel.id]: 'DASHBOARD',
      })
      expect(canalDeLaCuenta('WEB', false, 'QR', true)).toBe('WORK_ORDERS')
    })

    const porCanal = async (dia: string) => {
      const { summary, byChannel, byOrderType } = (await getSalesSummary(v, {
        ...rango(dia),
        timezone: MEXICO,
        includeChannelBreakdown: true,
      } as never)) as any
      expect(byChannel.reduce((t: number, c: any) => t + c.netSales, 0)).toBe(summary.netSales)
      return {
        canales: Object.fromEntries(byChannel.map((c: any) => [c.key, [c.orderCount, c.netSales]])),
        tipos: byOrderType.map((c: any) => c.key),
      }
    }
    it('el Resumen de ventas: el día que quedó pagado, por todo; un día con puros abonos no la enseña', async () => {
      expect(await porCanal(VIERNES)).toEqual({
        canales: { WORK_ORDERS: [2, 1040], DASHBOARD: [1, 70] },
        tipos: ['MANUAL_ENTRY', 'DINE_IN'],
      })
      expect((await porCanal(LUNES)).canales).toEqual({})
      expect((await porCanal(SABADO)).canales).toEqual({ WORK_ORDERS: [0, -100] })
    })

    it('Ventas por artículo: por canal y por categoría', async () => {
      const de = async (groupBy: 'channel' | 'category') =>
        (await getSalesByItem(v, { ...rango(VIERNES), groupBy })).items.map(i => [i.productName, i.netSales])
      expect(await de('channel')).toEqual([
        ['Encargos', 1040],
        ['Registradas en el panel', 70],
      ])
      expect(await de('category')).toContainEqual(['Encargos', 1040])
    })

    it('el correo diario: por origen y por categoría, con lo devuelto en su mismo renglón', async () => {
      const origen = async (dia: string) =>
        (await getOrderSourcesBreakdown(v, inicioDelDiaDeNegocio(dia, MEXICO), finDelDiaDeNegocio(dia, MEXICO), MEXICO)).map(o => [
          o.source,
          o.orders,
          o.netSales,
        ])
      expect(await origen(VIERNES)).toEqual([
        ['Encargos', 2, 1040],
        ['Registradas en el panel', 1, 70],
      ])
      expect(await origen(SABADO)).toEqual([['Encargos', 0, -100]])
      expect(await origen(LUNES)).toEqual([])
      const categorias = await getCategoryBreakdown(v, inicioDelDiaDeNegocio(VIERNES, MEXICO), finDelDiaDeNegocio(VIERNES, MEXICO))
      expect(categorias.map(c => [c.name, c.netSales])).toEqual([
        ['Encargos', 1040],
        ['Sin categorizar', 70],
      ])
    })
  })

  describe('el asistente libre', () => {
    it('su ejemplo de ventas corre en la base y no suma lo abonado a un encargo a medias', async () => {
      const { RULES_AND_PATTERNS } = asistente.constructor as unknown as { RULES_AND_PATTERNS: string }
      const [, sql] = RULES_AND_PATTERNS.match(/^- Sales totals: (SELECT .*)$/m)!
      // 1000 y 40 de los dos pagados, 70 de la venta normal, menos los 100 devueltos. Los 200 del que va a medias, no.
      const [{ sum }] = await prisma.$queryRawUnsafe<[{ sum: unknown }]>(sql.replace('{venueId}', v))
      expect(Number(sum)).toBe(1010)
    })

    it('a su ejemplo de ventas se le puede pegar cualquiera de sus ejemplos de fecha', async () => {
      const { RULES_AND_PATTERNS } = asistente.constructor as unknown as { RULES_AND_PATTERNS: string }
      const [, ventas] = RULES_AND_PATTERNS.match(/^- Sales totals: (SELECT .*)$/m)!
      const venueId = await sucursal()
      // El mediodía de hoy según la base, que es quien resuelve CURRENT_DATE.
      const [{ hoy }] = await prisma.$queryRaw<[{ hoy: Date }]>`SELECT (CURRENT_DATE + INTERVAL '12 hours')::timestamp AS hoy`
      for (const [importe, dias] of [
        [100, 0],
        [50, 3],
        [30, 10],
      ]) {
        const cuando = new Date(+hoy - dias * 86_400_000)
        await mover(await venta(venueId, importe, cuando), importe, cuando)
      }
      await encargo(venueId, { total: 500, abonos: [{ importe: 200, cuando: hoy }] })

      const suma: Record<string, number> = {}
      for (const [, periodo, fecha] of RULES_AND_PATTERNS.matchAll(/^- ([^:/(]+?) ?[:/(].*?((?:\w+\.)?"createdAt" >= .*)$/gm)) {
        const [{ sum }] = await prisma.$queryRawUnsafe<[{ sum: unknown }]>(`${ventas.replace('{venueId}', venueId)} AND ${fecha}`)
        suma[periodo] = Number(sum)
      }
      expect(suma).toEqual({ Today: 100, Yesterday: 0, 'Last 7 days': 150, 'Last 30 days': 180, 'Last week': 30, 'Last month': 0 })
    })

    it('al revisar el % de propina del mes tampoco cuenta el encargo a medias', async () => {
      const venueId = await sucursal()
      await venta(venueId, 100, new Date(), { tipAmount: 10 })
      await encargo(venueId, { total: 500, abonos: [{ importe: 200, cuando: new Date() }] })
      const revisar = (sql: string) => (asistente as any).crossValidateTipPercentage(venueId, sql)
      for (const sql of ['', "status = 'COMPLETED'"])
        expect(await revisar(sql)).toEqual({ expectedPercentage: 10, components: { tips: 10, sales: 100 } })
    })
  })

  describe('en el corte', () => {
    const APERTURA = new Date(Date.now() - 6 * 60 * 60_000)
    const dentro = (min: number) => new Date(+APERTURA + min * 60_000)
    const centavos = (n: number) => Math.round(n * 100)
    const abrir = (venueId: string) =>
      prisma.cashDrawerSession.create({
        data: { venueId, openedByStaffId: staffId, openedByName: 'Caja', status: 'OPEN', startingAmount: 500, openedAt: APERTURA },
      })
    /** El efectivo entra a la gaveta por su movimiento: de ahí lo lee la foto al firmar. */
    const aLaGaveta = async (sessionId: string, { venueId, id: orderId }: Order) => {
      for (const p of await prisma.payment.findMany({ where: { orderId, method: 'CASH', type: { not: 'REFUND' } } }))
        await prisma.cashDrawerEvent.create({
          data: {
            sessionId,
            venueId,
            type: 'CASH_SALE',
            amount: p.amount.plus(p.tipAmount),
            localId: `srv-cash-sale:${p.id}`,
            staffId,
            staffName: 'Caja',
            createdAt: p.createdAt,
          },
        })
    }
    const corte = async (venueId: string, sesionId: string) => {
      const r = await getCategoriasDelCorte(venueId, sesionId, true)
      if (r.oculto) throw new Error('no debía venir oculto')
      const { tenderBreakdown } = await getTenderBreakdown(venueId, APERTURA, new Date(), sesionId)
      // «Ventas netas» del mismo corte: separar encargos no mueve el total.
      expect(centavos(r.total)).toBe(tenderBreakdown.reduce((t, x) => t + centavos(x.total) - centavos(x.tips), 0))
      expect(centavos(r.total)).toBe(r.categorias.reduce((t, c) => t + centavos(c.total), 0))
      return r.categorias.map(c => [c.nombre, c.unidades, c.total])
    }

    it('un renglón con lo cobrado, sin la propina, abierto y firmado; cambiar el encargo después no mueve el corte', async () => {
      const venueId = await sucursal()
      const { id: caja } = await abrir(venueId)
      const normal = await venta(venueId, 90, dentro(5), {
        items: {
          create: {
            productName: 'Anillo',
            categoryName: 'Joyería',
            quantity: 1,
            unitPrice: 90,
            taxAmount: 0,
            total: 90,
            createdAt: dentro(5),
          },
        },
      })
      await mover(normal, 90, dentro(5))
      const cuenta = await encargo(venueId, { total: 1000, abonos: [{ importe: 300, propina: 15, cuando: dentro(10) }] })
      const otra = await encargo(venueId, {
        total: 80,
        abonos: [{ importe: 80, cuando: dentro(20), metodo: 'CREDIT_CARD' }],
        pagadaEn: dentro(20),
      })
      for (const o of [normal, cuenta, otra]) await aLaGaveta(caja, o)

      const esperado = [
        ['Joyería', 1, 90],
        ['Encargos', null, 380],
      ]
      expect(await corte(venueId, caja)).toEqual(esperado)
      await closeSession({ venueId, staffId, staffName: 'Caja', actualAmount: 0, sessionId: caja } as Parameters<typeof closeSession>[0])
      expect(await corte(venueId, caja)).toEqual(esperado)

      // El viernes el cliente cambia el encargo: otro renglón, otro precio y otra categoría.
      await prisma.$transaction(async tx => {
        await tx.$executeRaw`SELECT set_config('avoqado.encargo', 'on', true)`
        await tx.orderItem.updateMany({ where: { orderId: cuenta.id }, data: { categoryName: 'Otra', unitPrice: 1500, total: 1500 } })
        await tx.order.update({ where: { id: cuenta.id }, data: { subtotal: 1500, total: 1500, remainingBalance: 1200 } })
      })
      expect(await corte(venueId, caja)).toEqual(esperado)
    })

    it('un abono que se regresa sigue en «Devoluciones», y una categoría del negocio que se llame igual no se mezcla', async () => {
      const venueId = await sucursal()
      const { id: caja } = await abrir(venueId)
      const pastel = await venta(venueId, 60, dentro(5), {
        items: {
          create: {
            productName: 'Pastel',
            categoryName: 'Encargos',
            quantity: 2,
            unitPrice: 30,
            taxAmount: 0,
            total: 60,
            createdAt: dentro(5),
          },
        },
      })
      await mover(pastel, 60, dentro(5), { method: 'CREDIT_CARD' })
      await encargo(venueId, {
        total: 1000,
        abonos: [
          { importe: 300, cuando: dentro(10), metodo: 'CREDIT_CARD' },
          { importe: -120, cuando: dentro(15), metodo: 'CREDIT_CARD' },
        ],
      })
      expect(await corte(venueId, caja)).toEqual([
        ['Encargos', 2, 60],
        ['Encargos', null, 300],
        ['Devoluciones', null, -120],
      ])
    })
  })

  describe('de qué encargo es cada cobro', () => {
    const tools = new Map<string, (args: object, extra: unknown) => Promise<{ content: { text: string }[] }>>()
    const tool = async (nombre: string, args: object) => JSON.parse((await tools.get(nombre)!(args, {})).content[0].text)
    const periodo = { startDate: rango(LUNES).startDate, endDate: rango(SABADO).endDate }
    type Fila = { id: string; workOrder?: unknown; order?: object }
    /** Lo que dice cada fila, sin las que no traen el campo. */
    const dicen = (filas: Fila[]) => filas.flatMap(f => ('workOrder' in f ? [f.workOrder] : []))
    let deEl: (o: Order) => { id: string; folio: string }

    beforeAll(async () => {
      const reg = { tool: (...x: unknown[]) => tools.set(x[0] as string, x[x.length - 1] as never) } as never
      const de = { role: 'OWNER', corePermissions: ['*:*'], permissions: ['*:*'] }
      registerPaymentTools(reg, {
        staffId,
        activeOrg: 'x',
        allowedVenueIds: [v],
        perVenueAccess: new Map([[v, de]]),
      } as unknown as McpScope)
      deEl = o => ({ id: o.workOrderId!, folio: o.orderNumber })
    })

    it('todas las listas de Pagos lo dicen igual, y la venta que no es de un encargo no trae el campo', async () => {
      // De lo más nuevo a lo más viejo: la devolución, la venta normal, y los cuatro cobros de encargos.
      const esperado = [pagado, conMesa, abierto, pagado, pagado].map(deEl)
      const listas: Record<string, Fila[]> = {
        'Pagos del panel': (await getPaymentsData(v, 1, 50, periodo as never)).data as never,
        'Pagos del panel, con filtro de importe': (
          await getPaymentsData(v, 1, 50, { ...periodo, subtotal: { op: 'lt', value: 100_000 } } as never)
        ).data as never,
        'Ventas del POS': (await getTransactions(v, 1, 50)).data as never,
        'Pagos de la terminal': (await getPayments(v, 50, 1, {})).data as never,
        list_payments: (await tool('list_payments', { venueId: v, fromDate: LUNES, toDate: SABADO })).payments,
      }
      for (const [lista, filas] of Object.entries(listas)) {
        expect([lista, filas.length]).toEqual([lista, 6])
        expect([lista, dicen(filas)]).toEqual([lista, esperado])
        // Lo que ya leían las apps no cambia de forma: la cuenta no trae nada nuevo dentro.
        for (const f of filas) expect(Object.keys(f.order ?? {})).not.toContain('workOrder')
      }
    })

    it('el detalle de un cobro y las devoluciones', async () => {
      const abono = await prisma.payment.findFirstOrThrow({ where: { orderId: abierto.id } })
      const normal = await prisma.payment.findFirstOrThrow({ where: { orderId: delPanel.id } })
      for (const leer of [getPaymentById, getTransactionDetail]) {
        const uno = (await leer(v, abono.id)) as unknown as Fila
        expect(uno.workOrder).toEqual(deEl(abierto))
        expect(Object.keys(uno.order ?? {})).not.toContain('workOrder')
        expect(await leer(v, normal.id)).not.toHaveProperty('workOrder')
      }
      expect(dicen((await getRefundsReport(v, periodo)).refunds)).toEqual([deEl(pagado)])
      expect(dicen((await tool('list_refunds', { venueId: v, fromDate: LUNES, toDate: SABADO })).refunds)).toEqual([deEl(pagado)])
    })

    it('en el archivo, si se pide: cuál es abono y cuál dejó pagado el encargo', async () => {
      const columna = COBROS_COLUMNAS.find(c => c.label === 'Encargo')!
      const paginas = [
        await fetchPaymentsForExport(v, periodo as never, 50),
        await exportador.pagina(v, periodo as never, new Date(), null, 50),
        await exportador.pagina(v, { ...periodo, subtotal: { op: 'lt', value: 100_000 } } as never, new Date(), null, 50),
      ]
      const de = (o: Order) => o.orderNumber
      for (const filas of paginas)
        expect(filas.map(f => columna.value(f as never))).toEqual([
          `Encargo ${de(pagado)}`, // la devolución: no es un abono
          '',
          `Encargo ${de(conMesa)}`,
          `Abono de encargo ${de(abierto)}`,
          `Encargo ${de(pagado)}`,
          `Abono de encargo ${de(pagado)}`,
        ])
      // Quien no la pide baja las columnas de siempre.
      expect(COBROS_POR_DEFECTO.map(c => c.label)).not.toContain('Encargo')
      expect(exportador.columnasPorDefecto).toHaveLength(13)
    })
  })
})
