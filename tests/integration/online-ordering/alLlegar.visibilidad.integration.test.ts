/**
 * Integración (base REAL desechable) — hz:be9ff982:D1, «La regla central»: un pedido pagado con tarjeta que se prepara AL LLEGAR es venta
 * desde el pago y no existe para quien prepara, reimprime o cuenta existencias hasta «Ya llegó». Los tres gemelos de `visibilidad.ts` contra
 * las mismas filas, los lectores operativos, el conteo, el autor de comandas y el dinero sobre una cancelada. Nadie crea todavía estos
 * pedidos: aquí se siembran. El de salida (hz:a5bfc2b4:D1) comparte el estado y va en cada caso: no se esconde.
 */
jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() },
}))
jest.mock('@/communication/sockets/terminal-registry', () => ({
  normalizeTerminalId: (id: string) => jest.requireActual('@/utils/terminalSerial').terminalIdentityKey(id),
  terminalRegistry: { getTerminal: jest.fn(), getAllTerminalIds: jest.fn(() => []) },
}))
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))
// El alcance del MCP (permisos y plan) no es lo que se prueba; el filtro por negocio es el de siempre.
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (v: string) => ({ venueId: { in: [v] } }),
    requirePermission: jest.fn(),
    tienePermiso: (permiso: string) => permiso === 'orders:read',
  }),
}))

import { Prisma, type OnlineOrderChargeStatus } from '@prisma/client'
import cuid from 'cuid'
import { VENTANA_DEL_BARRIDO_MIN, buildWatchdogSql } from '@/jobs/money-integrity-watchdog.job'
import type { McpScope } from '@/mcp/scope'
import { registerOrderTools } from '@/mcp/tools/orders'
import { registerOverviewTools } from '@/mcp/tools/overview'
import assistant from '@/services/dashboard/assistant.dashboard.service'
import { listOpenOrdersBrief } from '@/services/dashboard/openOrders.service'
import { getOrders as pedidosDelPanel } from '@/services/dashboard/order.dashboard.service'
import { getSalesSummary } from '@/services/dashboard/sales-summary.dashboard.service'
import { SharedQueryService } from '@/services/dashboard/shared-query.service'
import { getEndOfDaySummary } from '@/services/mobile/end-of-day.mobile.service'
import { getOrder, listOrders } from '@/services/mobile/order.mobile.service'
import { loDeDespuesDelInsumo, loDeDespuesDelProducto } from '@/services/mobile/stockCountBase'
import { getTransactionDetail, getTransactions } from '@/services/mobile/transaction.mobile.service'
import {
  NO_ESPERA_LLEGADA,
  NO_RETENIDA_HASTA_LLEGADA,
  comandaRetenida,
  esperaLlegada,
  retenidaHastaLlegada,
  sqlNoEsperaLlegada,
} from '@/services/online-ordering/alLlegar/visibilidad'
import { reabrirSiRecibeDinero } from '@/services/shared/cuentaCancelada'
import { findPaidButOpenOrders } from '@/services/shared/pagadaPeroAbierta'
import { getHistoricalSummaries } from '@/services/tpv/historical-reports.service'
import { getOrder as abrirEnLaTerminal } from '@/services/tpv/order.tpv.service'
import { getPayments } from '@/services/tpv/payment.tpv.service'
import prisma from '@/utils/prismaClient'
import { mundoYaLlego } from './alLlegar.mundo'

jest.setTimeout(120_000)

/** Un día fijo: las horas del conteo se siembran a mano. */
const H = (hhmm: string) => new Date(`2026-12-15T${hhmm}:00.000Z`)
const PLAZO = H('23:00')
const SALIDA = 'reserva-itest'
type Pedido = Omit<Prisma.OnlineOrderUncheckedCreateWithoutOrderInput, 'venueId' | 'trackingToken' | 'acceptDeadlineAt' | 'paymentMode'>
type Cuenta = Partial<Prisma.OrderUncheckedCreateInput>
const PAGADA: Cuenta = { status: 'COMPLETED', paymentStatus: 'PAID', remainingBalance: 0 }

describe('hz:be9ff982:D1 · quién ve un pedido pagado que se prepara al llegar (integration, real DB)', () => {
  const m = mundoYaLlego({ clave: 'visibilidad', planSimulado: false })

  /** Una cuenta de $100 con un renglón; `pedido` nulo es una venta normal. Con `cargo`, su cargo con tarjeta en ese estado. */
  const sembrar = async (pedido: Pedido | null, cuenta: Cuenta = {}, cargo?: OnlineOrderChargeStatus) => {
    const o = await prisma.order.create({
      data: {
        venueId: m.venueId,
        orderNumber: `V${cuid().slice(-8)}`,
        source: pedido ? 'WEB' : 'TPV',
        subtotal: 100,
        taxAmount: 0,
        total: 100,
        remainingBalance: 100,
        ...cuenta,
        items: { create: { productId: m.productoP, productName: 'Flautas', quantity: 1, unitPrice: 100, taxAmount: 0, total: 100 } },
        ...(pedido && {
          onlineOrder: {
            create: {
              venueId: m.venueId,
              trackingToken: cuid(),
              acceptDeadlineAt: H('08:15'),
              paymentMode: pedido.pickupDeadlineAt && !pedido.salidaDeReservaId ? 'CARD_ONLINE' : 'PAY_AT_PICKUP',
              requiresAcceptance: false,
              ...pedido,
            },
          },
        }),
      },
      select: { id: true, items: { select: { id: true } }, onlineOrder: { select: { id: true } } },
    })
    if (cargo) {
      await prisma.onlineOrderCharge.create({
        data: {
          venueId: m.venueId,
          onlineOrderId: o.onlineOrder!.id,
          ecommerceMerchantId: comercioId,
          idempotencyKey: cuid(),
          trackingToken: cuid(),
          customerPhone: '+525555000000',
          request: {},
          requestHash: cuid(),
          checkoutExpiresAt: H('09:00'),
          platformFeeBps: 0,
          applicationFeeCents: 0,
          amount: 100,
          status: cargo,
          merchantSnapshot: {},
        },
      })
    }
    return { orderId: o.id, itemId: o.items[0].id }
  }
  let comercioId = ''
  let proveedorId = ''

  beforeAll(async () => {
    const codigo = `ITEST_VIS_${m.RUN}`
    proveedorId = (await prisma.paymentProvider.create({ data: { code: codigo, name: codigo, type: 'PAYMENT_PROCESSOR' } })).id
    comercioId = (
      await prisma.ecommerceMerchant.create({
        data: {
          venueId: m.venueId,
          businessName: codigo,
          contactEmail: 'itest-visibilidad@example.test',
          publicKey: cuid(),
          secretKeyHash: cuid(),
          providerId: proveedorId,
          providerCredentials: {},
        },
      })
    ).id
  })
  afterAll(async () => {
    if (!comercioId) return
    await prisma.onlineOrderCharge.deleteMany({ where: { ecommerceMerchantId: comercioId } })
    await prisma.ecommerceMerchant.deleteMany({ where: { id: comercioId } })
    await prisma.paymentProvider.deleteMany({ where: { id: proveedorId } })
  })

  /** La caja que manda `x-online-orders-pagados-al-llegar`; sin esto, una instalada. */
  const CAJA_NUEVA = { pagadosAlLlegar: true }
  const EN_ESPERA: Pedido = { status: 'AWAITING_ARRIVAL', pickupDeadlineAt: PLAZO }
  /** [caso, pedido, cuenta, espera la llegada, se le esconde a una caja vieja, se retiene su comanda, cargo] */
  const CASOS: Array<[string, Pedido | null, Cuenta, boolean, boolean, boolean, OnlineOrderChargeStatus?]> = [
    ['CAPTURING: el banco todavía confirma', EN_ESPERA, {}, true, true, true, 'CAPTURING'],
    ['CAPTURED: pagado, no llega', EN_ESPERA, PAGADA, true, true, true, 'CAPTURED'],
    ['llegó', { status: 'ACCEPTED', pickupDeadlineAt: PLAZO, arrivedAt: H('10:00') }, PAGADA, false, false, false, 'CAPTURED'],
    [
      'devuelto sin llegada',
      { status: 'COMPLETED', pickupDeadlineAt: PLAZO, refundedAt: H('10:00') },
      { ...PAGADA, paymentStatus: 'REFUNDED' },
      false,
      true,
      true,
      'CAPTURED',
    ],
    ['«Ya se entregó» sin llegada', { status: 'COMPLETED', pickupDeadlineAt: PLAZO }, PAGADA, false, true, true, 'CAPTURED'],
    ['de salida, en espera', { status: 'AWAITING_ARRIVAL', salidaDeReservaId: SALIDA }, PAGADA, false, false, true],
    [
      'de salida, en espera, aunque trajera plazo',
      { status: 'AWAITING_ARRIVAL', salidaDeReservaId: SALIDA, pickupDeadlineAt: PLAZO },
      PAGADA,
      false,
      false,
      true,
    ],
    ['de salida, ya soltada', { status: 'ACCEPTED', salidaDeReservaId: SALIDA, arrivedAt: H('10:00') }, PAGADA, false, false, false],
    ['venta normal', null, {}, false, false, false],
    ['folio «pagar en caja»', { status: 'PENDING_ACCEPTANCE' }, {}, false, false, false],
  ]

  it('🔴 la tabla de la regla: Prisma, SQL y memoria contestan lo mismo sobre las mismas filas', async () => {
    const ids = await Promise.all(CASOS.map(([, pedido, cuenta, , , , cargo]) => sembrar(pedido, cuenta, cargo).then(s => s.orderId)))
    const id = { in: ids }
    const filas = await prisma.order.findMany({ where: { id }, select: { id: true, onlineOrder: true }, take: ids.length })
    const enPrisma = async (regla: Prisma.OrderWhereInput) =>
      new Set((await prisma.order.findMany({ where: { id, ...regla }, select: { id: true }, take: ids.length })).map(o => o.id))
    const visibles = await enPrisma(NO_ESPERA_LLEGADA)
    const sinRetener = await enPrisma(NO_RETENIDA_HASTA_LLEGADA)
    const porAlias = await prisma.$queryRaw<Array<{ id: string }>>`
      SELECT o.id FROM "Order" o WHERE o.id = ANY(${ids}) AND ${sqlNoEsperaLlegada('o.id')}`
    const porTabla = await prisma.$queryRaw<Array<{ id: string }>>`
      SELECT "Order".id FROM "Order" WHERE "Order".id = ANY(${ids}) AND ${sqlNoEsperaLlegada('"Order".id')}`

    const medido = CASOS.map(([caso], i) => {
      const oo = filas.find(f => f.id === ids[i])!.onlineOrder
      return {
        caso,
        espera: [esperaLlegada(oo), !visibles.has(ids[i]), !porAlias.some(f => f.id === ids[i]), !porTabla.some(f => f.id === ids[i])],
        escondida: [retenidaHastaLlegada(oo), !sinRetener.has(ids[i])],
        comanda: comandaRetenida(oo),
      }
    })
    expect(medido).toEqual(
      CASOS.map(([caso, , , espera, escondida, comanda]) => ({
        caso,
        espera: [espera, espera, espera, espera],
        escondida: [escondida, escondida],
        comanda,
      })),
    )
  })

  it('🔴 con el cargo CAPTURING: open_orders, el resumen del MCP, getPendingOrders y ordenesPendientes no la cuentan ni suman su deuda', async () => {
    const tools = new Map<string, (a: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>>()
    const server = { tool: (...a: unknown[]) => tools.set(a[0] as string, a[a.length - 1] as never) } as never
    const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: [m.venueId], perVenueAccess: new Map() } as McpScope
    registerOrderTools(server, scope)
    registerOverviewTools(server, scope)
    const tool = async (nombre: string, args: object = {}) =>
      JSON.parse((await tools.get(nombre)!({ venueId: m.venueId, ...args })).content[0].text)
    const abiertas = async () => {
      const lista = await tool('open_orders', { limit: 50 })
      return {
        lista: [lista.count, lista.outstanding.openOrders, lista.outstanding.totalOwed],
        resumen: (await tool('today_overview')).openTabs,
        soporte: (await listOpenOrdersBrief(m.venueId, new Date(0), 50)).total,
        asistente: (await SharedQueryService.getPendingOrders(m.venueId)).total,
        alertas: (await (assistant as any).getAlertsData(m.venueId)).ordenesPendientes,
      }
    }
    const antes = await abiertas()
    await sembrar(EN_ESPERA, { status: 'PENDING' }, 'CAPTURING')
    expect(await abiertas()).toEqual(antes)

    // Una cuenta de mesa, un folio por pagar y uno de salida que todavía debe salen igual que hoy.
    await sembrar(null, { status: 'PREPARING', paymentStatus: 'PARTIAL', remainingBalance: 40 })
    await sembrar({ status: 'PENDING_ACCEPTANCE' }, { remainingBalance: 30 })
    await sembrar({ status: 'AWAITING_ARRIVAL', salidaDeReservaId: SALIDA }, { paymentStatus: 'PARTIAL', remainingBalance: 20 })
    expect(await abiertas()).toEqual({
      lista: [antes.lista[0] + 3, antes.lista[1] + 3, antes.lista[2] + 90],
      resumen: { count: antes.resumen.count + 3, owed: antes.resumen.owed + 90 },
      soporte: antes.soporte + 3,
      asistente: antes.asistente + 3,
      alertas: antes.alertas + 3,
    })
  })

  it('🔴 el detalle del POS lo dice en `retenidaHastaLlegada` hasta «Ya llegó», y su nota sólo mientras de verdad espera', async () => {
    const AVISO = 'Pagado: se prepara cuando llegue'
    const detalle = async (orderId: string) => {
      const o = await getOrder(m.venueId, orderId, CAJA_NUEVA)
      return [o.retenidaHastaLlegada, o.items[0].notes]
    }
    const { orderId } = await sembrar(EN_ESPERA, PAGADA, 'CAPTURED')
    expect(await detalle(orderId)).toEqual([true, AVISO])
    // En la base la nota se queda como estaba.
    expect(await prisma.orderItem.findFirst({ where: { orderId }, select: { notes: true } })).toEqual({ notes: null })
    const mover = (data: Prisma.OnlineOrderUpdateInput) => prisma.onlineOrder.update({ where: { orderId }, data })
    await mover({ status: 'COMPLETED' }) // «Ya se entregó» sin llegada: no se le ofrece la comanda, y ya no se va a preparar
    expect(await detalle(orderId)).toEqual([true, null])
    await mover({ status: 'ACCEPTED', arrivedAt: new Date() })
    expect(await detalle(orderId)).toEqual([undefined, null])
  })

  it('🔴 el autor de comandas no arma nada de un AWAITING_ARRIVAL de tarjeta aunque alguien haya puesto kitchenPendingAt', async () => {
    const marcada = { ...PAGADA, kitchenPendingAt: new Date() }
    const { orderId } = await sembrar(EN_ESPERA, marcada, 'CAPTURED')
    const deSalida = (await sembrar({ status: 'AWAITING_ARRIVAL', salidaDeReservaId: SALIDA }, marcada)).orderId
    expect([await m.comandas(orderId), await m.comandas(deSalida)]).toEqual([0, 0])
    expect(await prisma.order.count({ where: { id: { in: [orderId, deSalida] }, kitchenPendingAt: { not: null } } })).toBe(0)
    // Al llegar sí se arma.
    await prisma.onlineOrder.update({ where: { orderId }, data: { status: 'ACCEPTED', arrivedAt: new Date() } })
    await prisma.order.update({ where: { id: orderId }, data: { kitchenPendingAt: new Date() } })
    expect(await m.comandas(orderId)).toBe(1)
  })

  it('🔴 reabrirSiRecibeDinero no pasa a ACCEPTED un AWAITING_ARRIVAL de tarjeta', async () => {
    const recibe = async (pedido: Pedido) => {
      const { orderId } = await sembrar(pedido, { status: 'CANCELLED' })
      await prisma.$transaction(tx =>
        reabrirSiRecibeDinero(tx, {
          venueId: m.venueId,
          orderId,
          status: 'CANCELLED',
          originSystem: 'AVOQADO',
          cobrado: 100,
          cubreComoCancelada: true,
          canal: 'itest:visibilidad',
          staffId: m.cajeraA,
        }),
      )
      return (await prisma.onlineOrder.findUniqueOrThrow({ where: { orderId } })).status
    }
    expect(await recibe(EN_ESPERA)).toBe('AWAITING_ARRIVAL')
    expect(await recibe({ status: 'AWAITING_ARRIVAL', salidaDeReservaId: SALIDA })).toBe('AWAITING_ARRIVAL')
    expect(await recibe({ status: 'PENDING_ACCEPTANCE' })).toBe('ACCEPTED') // el folio por pagar, como hoy
  })

  describe('los lectores', () => {
    const LLEGO: Pedido = { status: 'ACCEPTED', pickupDeadlineAt: PLAZO, arrivedAt: H('10:00') }
    const cobrar = async (orderId: string, cobro: Partial<Prisma.PaymentUncheckedCreateInput> = {}) =>
      (
        await prisma.payment.create({
          data: {
            venueId: m.venueId,
            orderId,
            amount: 100,
            method: 'CREDIT_CARD',
            status: 'COMPLETED',
            type: 'REGULAR',
            feePercentage: 0,
            feeAmount: 0,
            netAmount: 100,
            ...cobro,
          },
        })
      ).id
    const llega = (orderId: string) =>
      prisma.onlineOrder.update({ where: { orderId }, data: { status: 'ACCEPTED', arrivedAt: new Date() } })

    describe('el barrido de pagadas abiertas y el vigilante del dinero', () => {
      const HACE_UNA_HORA = () => new Date(Date.now() - 3_600_000)
      const conInventario = (trackInventory: boolean) =>
        prisma.product.update({ where: { id: m.productoP }, data: { trackInventory, inventoryMethod: trackInventory ? 'QUANTITY' : null } })
      beforeAll(() => conInventario(true))
      afterAll(() => conInventario(false))

      /** Las alarmas del vigilante sobre esa cuenta, con SU consulta: sólo se cambia el tope de renglones por la cuenta que se mira. */
      const alarmas = async (orderId: string) => {
        const { details } = buildWatchdogSql()
        const deUna = details.replace(/WHERE rn <= \d+/, `WHERE order_id = '${orderId}'`)
        expect(deUna).not.toBe(details)
        return (await prisma.$queryRawUnsafe<Array<{ check: string }>>(deUna)).map(f => f.check)
      }
      const laCerraria = async (orderId: string) =>
        (await findPaidButOpenOrders(prisma, { graceMs: 5 * 60_000, limit: 10_000, since: new Date(Date.now() - 86_400_000) })).some(
          c => c.id === orderId,
        )

      it('🔴 ninguno toca una que espera la llegada aunque su dinero ya esté; tras «Ya llegó» y la de salida, como hoy', async () => {
        expect(VENTANA_DEL_BARRIDO_MIN).toBeLessThan(60)
        const abierta = async (pedido: Pedido) => {
          const { orderId } = await sembrar(pedido, { status: 'CONFIRMED', updatedAt: HACE_UNA_HORA() }, 'CAPTURING')
          await cobrar(orderId)
          return orderId
        }
        const orderId = await abierta(EN_ESPERA)
        expect([await laCerraria(orderId), await alarmas(orderId)]).toEqual([false, []])
        await llega(orderId)
        expect([await laCerraria(orderId), await alarmas(orderId)]).toEqual([true, ['PAGADA PERO ABIERTA']])
        const deSalida = await abierta({ status: 'AWAITING_ARRIVAL', salidaDeReservaId: SALIDA })
        expect([await laCerraria(deSalida), await alarmas(deSalida)]).toEqual([true, ['PAGADA PERO ABIERTA']])
      })

      const SIN_VALE = ['ORDEN SIN VALE DE INVENTARIO']
      it.each<[string, Pedido | null, string[]]>([
        ['espera la llegada', EN_ESPERA, []],
        ['devuelta sin llegada', { status: 'COMPLETED', pickupDeadlineAt: PLAZO, refundedAt: H('10:00') }, []],
        ['llegó', LLEGO, SIN_VALE],
        ['llegó y luego se devolvió', { ...LLEGO, status: 'COMPLETED', refundedAt: H('11:00') }, SIN_VALE],
        ['«Ya se entregó» sin llegada: la mercancía salió', { status: 'COMPLETED', pickupDeadlineAt: PLAZO }, SIN_VALE],
        ['de salida en espera: su vale nació al cobrarse', { status: 'AWAITING_ARRIVAL', salidaDeReservaId: SALIDA }, SIN_VALE],
        ['de salida devuelta', { status: 'COMPLETED', salidaDeReservaId: SALIDA, refundedAt: H('10:00') }, SIN_VALE],
        ['venta normal', null, SIN_VALE],
      ])('🔴 cerrada y sin vale de inventario · %s', async (_caso, pedido, esperado) => {
        const { orderId } = await sembrar(
          pedido,
          { ...PAGADA, updatedAt: HACE_UNA_HORA() },
          pedido?.pickupDeadlineAt ? 'CAPTURED' : undefined,
        )
        await cobrar(orderId)
        expect(await alarmas(orderId)).toEqual(esperado)
      })
    })

    it('🔴 el cierre del día no lo frena un pedido que espera la llegada, ni confirmándose, ni pagado, ni ya aceptado y cerrado', async () => {
      await prisma.order.updateMany({
        where: { venueId: m.venueId, status: { notIn: ['COMPLETED', 'CANCELLED', 'DELETED'] } },
        data: { status: 'CANCELLED' },
      })
      const cierre = async () => {
        const { readyToClose, openChecks } = await getEndOfDaySummary(m.venueId)
        return [readyToClose, openChecks.count]
      }
      expect(await cierre()).toEqual([true, 0])
      const enDuda = await sembrar(EN_ESPERA, { status: 'PENDING' }, 'CAPTURING')
      const pagado = await sembrar(EN_ESPERA, PAGADA, 'CAPTURED')
      expect(await cierre()).toEqual([true, 0])
      await llega(pagado.orderId)
      expect(await cierre()).toEqual([true, 0])
      // La misma cuenta abierta, sin esperar ya a nadie, sí lo frena; y la de salida que todavía debe, como hoy.
      await llega(enDuda.orderId)
      expect(await cierre()).toEqual([false, 1])
      await sembrar({ status: 'AWAITING_ARRIVAL', salidaDeReservaId: SALIDA }, { status: 'PENDING' })
      expect(await cierre()).toEqual([false, 2])
    })

    it('🔴 los reportes: confirmándose no está «Sin cobrar»; cobrado, es venta de ese día para el Resumen, la TPV y Pedidos del panel', async () => {
      const dia = { startDate: '2026-12-10T06:00:00.000Z', endDate: '2026-12-11T05:59:59.999Z' }
      const createdAt = new Date('2026-12-10T18:00:00.000Z')
      const numeros = async () => {
        const { summary } = await getSalesSummary(m.venueId, { ...dia, timezone: 'America/Mexico_City' })
        const tpv = await getHistoricalSummaries(m.venueId, 'DAILY' as never, new Date(dia.startDate), new Date(dia.endDate))
        return {
          resumen: [summary.netSales, summary.unpaidSales, summary.unpaidOrders],
          tpv: tpv.periods.reduce((suma, p) => suma + p.totalSales, 0),
        }
      }
      expect(await numeros()).toEqual({ resumen: [0, 0, 0], tpv: 0 })
      const { orderId } = await sembrar(EN_ESPERA, { status: 'PENDING', createdAt }, 'CAPTURING')
      expect(await numeros()).toEqual({ resumen: [0, 0, 0], tpv: 0 })

      await prisma.order.update({ where: { id: orderId }, data: { ...PAGADA, paidAmount: 100, completedAt: createdAt } as never })
      await cobrar(orderId, { createdAt })
      expect(await numeros()).toEqual({ resumen: [100, 0, 0], tpv: 100 })
      const { orderNumber } = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
      expect((await pedidosDelPanel(m.venueId, 1, 20, { search: orderNumber })).data).toEqual([
        expect.objectContaining({ id: orderId, status: 'COMPLETED' }),
      ])
      const porCobrar = await listOrders(m.venueId, { page: 1, pageSize: 100, paymentStatus: 'PENDING,PARTIAL', ...CAJA_NUEVA })
      expect(porCobrar.data.map(o => o.id)).not.toContain(orderId)

      // La mesa abierta y la de salida que todavía debe siguen «Sin cobrar», como hoy.
      await sembrar(null, { status: 'PENDING', createdAt })
      await sembrar({ status: 'AWAITING_ARRIVAL', salidaDeReservaId: SALIDA }, { status: 'PENDING', createdAt })
      expect(await numeros()).toEqual({ resumen: [100, 200, 2], tpv: 100 })
    })

    describe('las cajas: la lista, los historiales y el detalle', () => {
      const pagina = { page: 1, pageSize: 500 }
      type Caja = { pagadosAlLlegar?: boolean }
      /** Lo que una caja recibe de esa cuenta en cada pantalla: `undefined` si no la recibe; si sí, la marca de su comanda. */
      const recibe = async (orderId: string, pagoId: string, caja: Caja) => {
        const abrir = (p: Promise<{ retenidaHastaLlegada?: true }>) =>
          p.then(
            v => v.retenidaHastaLlegada ?? false,
            e => {
              expect(e).toMatchObject({ statusCode: 404 })
              return undefined
            },
          )
        const enLista = (filas: Array<{ id: string; retenidaHastaLlegada?: true }>, id: string) => {
          const fila = filas.find(f => f.id === id)
          return fila && (fila.retenidaHastaLlegada ?? false)
        }
        const [pedidos, ventas, terminal] = [
          await listOrders(m.venueId, { ...pagina, ...caja }),
          await getTransactions(m.venueId, 1, 500, caja),
          await getPayments(m.venueId, 500, 1, caja),
        ]
        expect(JSON.stringify([pedidos, ventas, terminal])).not.toContain('AWAITING_ARRIVAL')
        // El conteo sale del mismo filtro que la lista.
        expect([pedidos.meta.total, ventas.meta.total, terminal.meta.totalCount]).toEqual([
          pedidos.data.length,
          ventas.data.length,
          terminal.data.length,
        ])
        return {
          pedidos: enLista(pedidos.data, orderId),
          detalle: await abrir(getOrder(m.venueId, orderId, caja)),
          ventas: enLista(ventas.data, pagoId),
          venta: await abrir(getTransactionDetail(m.venueId, pagoId, caja) as never),
          terminal: enLista(terminal.data as never, pagoId),
        }
      }
      const enTodas = (v: boolean | undefined) => ({ pedidos: v, detalle: v, ventas: v, venta: v, terminal: v })

      it.each(CASOS.filter(([, , cuenta]) => cuenta.status === 'COMPLETED'))(
        '🔴 %s',
        // Con `...`: jest tomaría un parámetro sin valor (el cargo) por su `done`.
        async (...[, pedido, cuenta, , escondida, comanda, cargo]) => {
          const { orderId } = await sembrar(pedido, cuenta, cargo)
          const pagoId = await cobrar(orderId)
          expect(await recibe(orderId, pagoId, CAJA_NUEVA)).toEqual(enTodas(comanda))
          expect(await recibe(orderId, pagoId, {})).toEqual(enTodas(escondida ? undefined : comanda))
        },
      )

      it('🔴 una caja vieja la ve desde «Ya llegó», sin marca', async () => {
        const { orderId } = await sembrar(EN_ESPERA, PAGADA, 'CAPTURED')
        const pagoId = await cobrar(orderId)
        expect(await recibe(orderId, pagoId, {})).toEqual(enTodas(undefined))
        await llega(orderId)
        expect(await recibe(orderId, pagoId, {})).toEqual(enTodas(false))
      })

      it('🔴 mientras el banco confirma, ni la caja vieja la abre ni la nueva le ofrece la comanda', async () => {
        const { orderId } = await sembrar(EN_ESPERA, {}, 'CAPTURING')
        await expect(getOrder(m.venueId, orderId)).rejects.toMatchObject({ statusCode: 404 })
        expect((await getOrder(m.venueId, orderId, CAJA_NUEVA)).retenidaHastaLlegada).toBe(true)
        const { data } = await listOrders(m.venueId, { ...pagina, ...CAJA_NUEVA })
        expect(data.map(o => o.id)).not.toContain(orderId)
      })

      it('🔴 a la caja vieja también se le esconde la devolución de esa venta; un Pago rápido sigue para todas', async () => {
        const { orderId } = await sembrar({ status: 'COMPLETED', pickupDeadlineAt: PLAZO, refundedAt: new Date() }, PAGADA, 'CAPTURED')
        const suyos = [await cobrar(orderId), await cobrar(orderId, { type: 'REFUND', amount: -100, netAmount: -100 })]
        const rapido = await cobrar((await sembrar(null, { ...PAGADA, type: 'MANUAL_ENTRY' })).orderId, { type: 'FAST' })
        const ids = async (caja: Caja) => [
          (await getTransactions(m.venueId, 1, 500, caja)).data.map(p => p.id),
          (await getPayments(m.venueId, 500, 1, caja)).data.map(p => p.id),
        ]
        for (const lista of await ids(CAJA_NUEVA)) expect(lista).toEqual(expect.arrayContaining([...suyos, rapido]))
        for (const lista of await ids({})) {
          expect(lista).toContain(rapido)
          for (const id of suyos) expect(lista).not.toContain(id)
        }
        expect(await getTransactionDetail(m.venueId, rapido)).toMatchObject({ id: rapido })
      })

      it('🔴 el filtro se suma a lo que ya filtraba: por folio, por cobro y desde el último renglón que la caja ya tiene', async () => {
        const createdAt = H('12:00')
        const { orderId } = await sembrar(EN_ESPERA, PAGADA, 'CAPTURED')
        const escondido = await cobrar(orderId, { createdAt })
        const normal = await sembrar(null, PAGADA)
        const visible = await cobrar(normal.orderId, { createdAt })
        const [suFolio, elOtro] = (
          await Promise.all([orderId, normal.orderId].map(id => prisma.order.findUniqueOrThrow({ where: { id } })))
        ).map(o => o.orderNumber)
        const cuantas = async (caja: Caja) => [
          (await listOrders(m.venueId, { ...pagina, search: suFolio, ...caja })).meta.total,
          (await getTransactions(m.venueId, 1, 20, { search: suFolio, ...caja })).meta.total,
          (await getTransactions(m.venueId, 1, 20, { search: elOtro, ...caja })).meta.total,
        ]
        expect(await cuantas(CAJA_NUEVA)).toEqual([1, 1, 1])
        expect(await cuantas({})).toEqual([0, 0, 1])
        // Por cursor: después de las 12:00:01 siguen los dos; la caja vieja sólo ve uno, y nada más nuevo que el cursor.
        const cursor = { dateFrom: createdAt.toISOString(), dateTo: H('12:01').toISOString(), despuesDe: 'c0' }
        const siguen = async (caja: Caja) => (await getTransactions(m.venueId, 1, 20, { ...cursor, ...caja })).data.map(p => p.id).sort()
        expect(await siguen(CAJA_NUEVA)).toEqual([escondido, visible].sort())
        expect(await siguen({})).toEqual([visible])
        await cobrar(normal.orderId, { createdAt: H('12:02') })
        expect(await siguen({})).toEqual([visible])
      })

      it('🔴 la terminal: con tarjeta en línea nunca abre la cuenta; la de salida sí, con la marca mientras espera', async () => {
        const conTarjeta = await sembrar(EN_ESPERA, PAGADA, 'CAPTURED')
        await expect(abrirEnLaTerminal(m.venueId, conTarjeta.orderId)).rejects.toMatchObject({ statusCode: 409 })
        const { orderId } = await sembrar({ status: 'AWAITING_ARRIVAL', salidaDeReservaId: SALIDA }, PAGADA)
        const abierta = await abrirEnLaTerminal(m.venueId, orderId)
        expect(abierta).toMatchObject({ id: orderId, retenidaHastaLlegada: true })
        expect(JSON.stringify(abierta)).not.toContain('AWAITING_ARRIVAL')
        await llega(orderId)
        expect(await abrirEnLaTerminal(m.venueId, orderId)).not.toHaveProperty('retenidaHastaLlegada')
      })

      it('la marca de una página cuesta una lectura, no una por renglón; sin ventas de la tienda en línea, ninguna', async () => {
        const uno = await sembrar(EN_ESPERA, PAGADA, 'CAPTURED')
        const dos = await sembrar({ status: 'AWAITING_ARRIVAL', salidaDeReservaId: SALIDA }, PAGADA)
        for (const { orderId } of [uno, dos]) await cobrar(orderId)
        const normal = await sembrar(null, PAGADA)
        await cobrar(normal.orderId)
        const { orderNumber } = await prisma.order.findUniqueOrThrow({ where: { id: normal.orderId } })
        const una = jest.spyOn(prisma.onlineOrder, 'findFirst')
        const varias = jest.spyOn(prisma.onlineOrder, 'findMany')
        const lecturas = async (leer: () => Promise<unknown>) => {
          una.mockClear()
          varias.mockClear()
          await leer()
          return [una.mock.calls.length, varias.mock.calls.length]
        }
        try {
          expect(await lecturas(() => listOrders(m.venueId, { ...pagina, ...CAJA_NUEVA }))).toEqual([0, 1])
          expect(await lecturas(() => getTransactions(m.venueId, 1, 500, CAJA_NUEVA))).toEqual([0, 1])
          expect(await lecturas(() => getPayments(m.venueId, 500, 1, CAJA_NUEVA))).toEqual([0, 1])
          expect(await lecturas(() => listOrders(m.venueId, { ...pagina, search: orderNumber }))).toEqual([0, 0])
          expect(await lecturas(() => getTransactions(m.venueId, 1, 20, { search: orderNumber }))).toEqual([0, 0])
        } finally {
          una.mockRestore()
          varias.mockRestore()
        }
      })
    })
  })

  describe('el conteo de inventario: la mercancía sale al llegar, no al pagar', () => {
    let inventarioId = ''
    let insumoId = ''
    beforeAll(async () => {
      inventarioId = (await prisma.inventory.create({ data: { venueId: m.venueId, productId: m.productoP, currentStock: 98 } })).id
      insumoId = (
        await prisma.rawMaterial.create({
          data: {
            venueId: m.venueId,
            name: 'Maíz ITEST',
            sku: cuid(),
            category: 'OTHER',
            unit: 'PIECE',
            unitType: 'COUNT',
            currentStock: 98,
            minimumStock: 0,
            reorderPoint: 0,
            costPerUnit: 1,
            avgCostPerUnit: 1,
          },
        })
      ).id
    })
    const sinMovimientos = async () => {
      if (inventarioId) await prisma.inventoryMovement.deleteMany({ where: { inventoryId: inventarioId } })
      if (insumoId) await prisma.rawMaterialMovement.deleteMany({ where: { rawMaterialId: insumoId } })
    }
    afterEach(sinMovimientos)
    afterAll(async () => {
      await sinMovimientos()
      if (insumoId) await prisma.rawMaterial.deleteMany({ where: { id: insumoId } })
      if (inventarioId) await prisma.inventory.deleteMany({ where: { id: inventarioId } })
    })

    /** Pide y paga a las 8:00; el vale nace y descuenta 2 a `sale`. Devuelve lo que un conteo de las 9:00 ve como DESPUÉS. */
    const contadoALas9 = async (pedido: Pedido | null, sale: { vale: string; movimiento: string }) => {
      const { orderId, itemId } = await sembrar(pedido, { ...PAGADA, createdAt: H('08:00') }, pedido ? 'CAPTURED' : undefined)
      await prisma.orderItem.update({ where: { id: itemId }, data: { createdAt: H('08:00') } })
      await prisma.payment.create({
        data: {
          venueId: m.venueId,
          orderId,
          amount: 100,
          method: 'CREDIT_CARD',
          status: 'COMPLETED',
          feePercentage: 0,
          feeAmount: 0,
          netAmount: 100,
          createdAt: H('08:00'),
        },
      })
      const { lines } = await prisma.inventoryPosting.create({
        data: {
          venueId: m.venueId,
          sourceKind: 'ORDER',
          sourceId: orderId,
          effectKind: 'SALE',
          orderId,
          status: 'APPLIED',
          createdAt: H(sale.vale),
          lines: { create: { effectKey: itemId, orderItemId: itemId, productId: m.productoP, expectedQuantityBase: 2 } },
        },
        select: { lines: { select: { id: true } } },
      })
      const movimiento = { quantity: -2, previousStock: 100, newStock: 98, postingLineId: lines[0].id, createdAt: H(sale.movimiento) }
      await prisma.inventoryMovement.create({ data: { inventoryId: inventarioId, type: 'SALE', ...movimiento } })
      await prisma.rawMaterialMovement.create({
        data: { venueId: m.venueId, rawMaterialId: insumoId, type: 'USAGE', unit: 'PIECE', ...movimiento },
      })
      const producto = await loDeDespuesDelProducto(prisma, inventarioId, H('09:00'))
      const insumo = await loDeDespuesDelInsumo(prisma, m.venueId, insumoId, H('09:00'))
      return [Number(producto.despues), Number(insumo.despues)]
    }
    const LLEGO_A_LAS_10: Pedido = { status: 'ACCEPTED', pickupDeadlineAt: PLAZO, arrivedAt: H('10:00') }
    const A_LAS_10 = { vale: '10:00', movimiento: '10:01' }

    it('🔴 paga 8:00, cuentan 9:00, «Ya llegó» 10:00: el descuento cuenta como DESPUÉS, en el producto y en el insumo', async () => {
      expect(await contadoALas9(LLEGO_A_LAS_10, A_LAS_10)).toEqual([-2, -2])
    })

    it('🔴 llegó 8:30 y cuentan 9:00: ANTES, aunque el vale se haya escrito tarde', async () => {
      const tarde = { vale: '09:20', movimiento: '09:21' }
      expect(await contadoALas9({ ...LLEGO_A_LAS_10, arrivedAt: H('08:30') }, tarde)).toEqual([0, 0])
    })

    it('de salida, «Ya se entregó» sin llegada y una venta normal: como hoy, desde el pago (ANTES)', async () => {
      expect(await contadoALas9({ ...LLEGO_A_LAS_10, salidaDeReservaId: SALIDA }, A_LAS_10)).toEqual([0, 0])
      await sinMovimientos()
      expect(await contadoALas9({ status: 'COMPLETED', pickupDeadlineAt: PLAZO }, A_LAS_10)).toEqual([0, 0])
      await sinMovimientos()
      expect(await contadoALas9(null, A_LAS_10)).toEqual([0, 0])
    })
  })
})
