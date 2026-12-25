// tests/integration/online-ordering/tarjetaAlLlegar.panel.integration.test.ts
/**
 * Integración (base REAL desechable) — hz:be9ff982:D1: lo que el dueño hace desde el panel con un pedido pagado con tarjeta que venció sin
 * que nadie marcara la llegada. «Ya se entregó» lo cierra y descuenta su mercancía una sola vez, sin comanda y sin tocar el dinero; contra
 * «Devolver» gana uno; y su vale se sigue debiendo aunque después se devuelva. También la sección «pagados en espera» de su Bandeja, que
 * las cajas nunca reciben, y lo mismo por el MCP. El pedido se siembra como lo deja el cobro; «Devolver» es `refundCardOnlineOrder` de verdad, con Stripe de doble.
 * La libreta del saldo a favor no se puede borrar (trigger): el negocio se queda en la base desechable.
 */
// La sesión (el JWT) la dan las cabeceras de la prueba; el puesto y el permiso se resuelven de verdad en la base.
const mockSesion = (req: any, _res: any, next: any) => {
  req.authContext = { userId: req.headers['x-test-staff'], venueId: req.headers['x-test-venue'], role: 'CASHIER' }
  next()
}
jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  __esModule: true,
  authenticateTokenMiddleware: (...a: [any, any, any]) => mockSesion(...a),
}))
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
jest.mock('@/services/online-ordering/notifications.service', () => ({
  ...jest.requireActual('@/services/online-ordering/notifications.service'),
  notifyOrderEvent: jest.fn(async () => undefined),
}))
jest.mock('@/services/dashboard/notification.dashboard.service', () => ({
  ...jest.requireActual('@/services/dashboard/notification.dashboard.service'),
  sendVenueNotification: jest.fn(async () => []),
}))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({
  ...jest.requireActual('@/services/dashboard/receipt.dashboard.service'),
  generateAndStoreReceipt: jest.fn(async () => undefined),
}))
// La bitácora que se escribe sin esperarla no llega tarde; la que va dentro de una transacción es la real.
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))
/** Los vales que se aplican después del commit, para esperarlos. */
const mockTrasCommit: Promise<unknown>[] = []
jest.mock('@/services/inventory/inventoryPosting.service', () => {
  const real = jest.requireActual('@/services/inventory/inventoryPosting.service')
  const applySalePosting = jest.fn((...de: unknown[]) => {
    const aplicado = real.applySalePosting(...de)
    mockTrasCommit.push(aplicado)
    return aplicado
  })
  return { ...real, applySalePosting }
})

import { Prisma } from '@prisma/client'
import cuid from 'cuid'
import express from 'express'
import request from 'supertest'
import { socketManager } from '@/communication/sockets/managers/socketManager'
import type { McpScope } from '@/mcp/scope'
import { registerOnlineOrderingTools } from '@/mcp/tools/onlineOrdering'
import { InventoryPostingSweeperJob } from '@/jobs/inventory-posting-sweeper.job'
import { buildWatchdogSql } from '@/jobs/money-integrity-watchdog.job'
import { authenticateTokenMiddleware } from '@/middlewares/authenticateToken.middleware'
import panelRouter from '@/routes/dashboard/onlineOrdering.dashboard.routes'
import posRouter from '@/routes/mobile/onlineOrders.mobile.routes'
import { applySalePosting } from '@/services/inventory/inventoryPosting.service'
import { authorKitchenTickets } from '@/services/kds/kitchenTicketAuthoring.service'
import { entregadoSinLlegada } from '@/services/online-ordering/alLlegar/entregadoSinLlegada'
import { marcarSinLlegada } from '@/services/online-ordering/alLlegar/sinLlegada'
import {
  efectoDeDevolverUnPedido,
  listCardRefunds,
  refundCardOnlineOrder,
  type CardRefundDestino,
} from '@/services/online-ordering/card/refund.service'
import type { EfectoDeDevolucion } from '@/services/online-ordering/constants'
import { listInbox, listPagadosEnEspera } from '@/services/online-ordering/inbox.service'
import { notifyOrderEvent } from '@/services/online-ordering/notifications.service'
import { claimOnlineOrderPrint } from '@/services/online-ordering/printClaim.service'
import { StripeConnectProvider } from '@/services/payments/providers/stripe-connect.provider'
import { lockExistingOrderForPayment } from '@/services/shared/paymentShiftClaim'
import prisma from '@/utils/prismaClient'
import { enEspera, esperarBloqueado } from '../../__helpers__/candadosDePostgres'
import { comercioDePrueba, mundoYaLlego, pagadoEnEspera } from './alLlegar.mundo'

jest.setTimeout(120_000)

const MIN = 60_000
const HORA = 60 * MIN
const hace = (ms: number) => new Date(Date.now() - ms)
/** El candado de la orden (`lockExistingOrderForPayment`): Postgres sólo guarda el principio de la consulta. */
const ORDEN = /WITH RECURSIVE input/
const DESTINOS = ['CARD', 'STORE_CREDIT'] as const

const app = express()
app.use(express.json())
app.use('/panel/venues/:venueId/online-ordering', authenticateTokenMiddleware, panelRouter)
app.use('/pos/venues/:venueId/online-orders', posRouter)
app.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode ?? 500).json({ code: err.code, error: err.message }))

describe('hz:be9ff982:D1 · el panel y un pagado «al llegar» que venció (integration, real DB)', () => {
  const m = mundoYaLlego({ clave: 'panel', planSimulado: false, exento: true, conLibreta: true })
  let comercioId = ''
  let clienta: Awaited<ReturnType<typeof m.clienta>>
  let seq = 0

  // ── Stripe, un doble: lo devuelto por cada cobro. ──
  const devueltoEnStripe = new Map<string, Array<{ refundId: string; amountCents: number; status: string; metadata: any }>>()
  let elBancoLaRechaza = false
  const espias: jest.SpyInstance[] = []

  // ── El pedido ──
  type Pedido = { orderId: string; folio: string; onlineOrderId: string }
  /** 2 × Flautas ($200) pagadas con tarjeta y sin llegar, con su cobro en el libro: vigente una hora más. */
  const pagado = async (o: Parameters<typeof pagadoEnEspera>[2] = {}): Promise<Pedido> => {
    const { orderId, folio } = await pagadoEnEspera(m, comercioId, o)
    const paymentIntentId = `pi_itest_panel_${m.RUN}_${++seq}`
    const { id: onlineOrderId } = await prisma.onlineOrder.findUniqueOrThrow({ where: { orderId } })
    await prisma.onlineOrderCharge.update({
      where: { onlineOrderId },
      data: {
        paymentIntentId,
        capturedAmount: 200,
        merchantSnapshot: { providerCode: 'STRIPE_CONNECT', connectAccountId: 'acct_itest_panel', sandboxMode: true },
        request: { nadie: true, customerId: clienta.id, telefonoVerificado: clienta.phone },
      },
    })
    await prisma.payment.create({
      data: {
        venueId: m.venueId,
        orderId,
        amount: 200,
        method: 'CREDIT_CARD',
        status: 'COMPLETED',
        type: 'REGULAR',
        processorId: paymentIntentId,
        feePercentage: 0,
        feeAmount: 0,
        netAmount: 200,
      },
    })
    return { orderId, folio, onlineOrderId }
  }
  /** Venció hace un minuto y el trabajo de folios ya lo marcó: lo que el panel enseña como «sin llegada registrada». */
  const vencido = async (o: Parameters<typeof pagadoEnEspera>[2] = {}) => {
    const p = await pagado({ ...o, pedido: { pickupDeadlineAt: hace(MIN), ...o.pedido } })
    expect(await marcarSinLlegada({ venueId: m.venueId }, () => new Date())).toBe(1)
    return p
  }
  const entrega = (p: Pedido, staffId = m.cajeraA) => entregadoSinLlegada({ venueId: m.venueId, orderId: p.orderId, staffId })
  /** «Devolver» como lo manda el panel, con el efecto que vio el dueño. */
  const devolver = async (p: Pedido, efecto: EfectoDeDevolucion, destino: CardRefundDestino = 'CARD') =>
    refundCardOnlineOrder({
      venueId: m.venueId,
      orderId: p.orderId,
      amount: new Prisma.Decimal('200.00'),
      reason: 'CANCELLED_ORDER',
      staffId: m.cajeraB,
      idempotencyKey: `alllegar-panel-${m.RUN}-${++seq}-`.padEnd(44, 'x'),
      note: null,
      expectedLatestRefundId: (await listCardRefunds(m.venueId, p.orderId))[0]?.id ?? null,
      destino,
      efectoEsperado: { efecto },
    })

  // ── Lecturas ──
  const pedidoDe = (p: Pedido) => prisma.onlineOrder.findUniqueOrThrow({ where: { id: p.onlineOrderId } })
  const cuentaDe = (p: Pedido) => prisma.order.findUniqueOrThrow({ where: { id: p.orderId } })
  const valesDe = (p: Pedido) =>
    prisma.inventoryPosting.findMany({
      where: { venueId: m.venueId, sourceId: p.orderId },
      select: { effectKind: true, status: true },
      take: 5,
    })
  const bitacoraDe = (p: Pedido) =>
    prisma.activityLog.findMany({
      where: { venueId: m.venueId, action: 'ONLINE_ORDER_DELIVERED_LATE', entityId: p.onlineOrderId },
      select: { entity: true, staffId: true, data: true },
      take: 5,
    })
  const devueltoEnLibro = async (p: Pedido) =>
    (await prisma.payment.findMany({ where: { venueId: m.venueId, orderId: p.orderId, type: 'REFUND' }, take: 5 })).map(x =>
      x.amount.toFixed(2),
    )
  const existencia = async () =>
    Number((await prisma.inventory.findFirstOrThrow({ where: { venueId: m.venueId, productId: m.productoP } })).currentStock)
  /** Lo que corre tras el commit terminó. */
  const asentar = async () => {
    while (mockTrasCommit.length > 0) await Promise.allSettled(mockTrasCommit.splice(0))
  }
  /** Todo lo que «Ya se entregó» podría mover. */
  const foto = async (p: Pedido) => ({
    pedido: await pedidoDe(p),
    cuenta: await cuentaDe(p),
    vales: await valesDe(p),
    bitacora: await bitacoraDe(p),
    existencia: await existencia(),
  })
  /** Ninguna vía (pantalla o papel) prepara este pedido, aunque alguien le ponga la marca de cocina. */
  const sinComanda = async (p: Pedido) => {
    expect((await cuentaDe(p)).kitchenPendingAt).toBeNull()
    await prisma.order.update({ where: { id: p.orderId }, data: { kitchenPendingAt: hace(MIN) } })
    await authorKitchenTickets({ venueId: m.venueId, orderId: p.orderId, trigger: 'SWEEP' })
    expect(await prisma.kdsOrder.count({ where: { venueId: m.venueId, orderId: p.orderId } })).toBe(0)
    expect(await claimOnlineOrderPrint(m.venueId, p.orderId, 'caja-itest')).toEqual({ claimed: false })
  }
  const sockets = () => JSON.stringify((socketManager.broadcastToVenue as jest.Mock).mock.calls)

  beforeAll(async () => {
    comercioId = (await comercioDePrueba(m.venueId, `ITEST_PANEL_${m.RUN}`)).comercioId
    clienta = await m.clienta()
    await prisma.product.update({ where: { id: m.productoP }, data: { trackInventory: true, inventoryMethod: 'QUANTITY' } })
    await prisma.inventory.create({ data: { venueId: m.venueId, productId: m.productoP, currentStock: 1000 } })
    const doble = (metodo: keyof StripeConnectProvider, como: (...a: any[]) => unknown) =>
      espias.push(jest.spyOn(StripeConnectProvider.prototype, metodo as any).mockImplementation(como as any) as jest.SpyInstance)
    const de = (pi: string) => (devueltoEnStripe.get(pi) ?? []).map(d => ({ ...d, failureReason: null }))
    doble('refund', async (_m, x) => {
      const d = {
        refundId: `re_itest_panel_${m.RUN}_${++seq}`,
        amountCents: x.amount,
        status: elBancoLaRechaza ? 'FAILED' : 'SUCCEEDED',
        metadata: x.metadata,
      }
      devueltoEnStripe.set(x.paymentIntentId, [...(devueltoEnStripe.get(x.paymentIntentId) ?? []), d])
      return { refundId: d.refundId, amount: d.amountCents, status: d.status }
    })
    doble('listRefunds', async (_m, pi) => de(pi))
    doble('getRefund', async (_m, id) => {
      const d = [...devueltoEnStripe.values()].flat().find(x => x.refundId === id)!
      return { ...d, failureReason: null }
    })
    doble('getApplicationFeeRefundedCents', async () => 0)
    doble('getChargeRefunds', async (_m, pi) => ({
      amountRefundedCents: de(pi).reduce((t, d) => t + (d.status === 'FAILED' ? 0 : d.amountCents), 0),
      refunds: de(pi),
    }))
  })
  beforeEach(async () => {
    elBancoLaRechaza = false
    await asentar()
    // Lo de la prueba anterior ya no espera: ni la marca ni la Bandeja lo vuelven a tomar.
    await prisma.onlineOrder.updateMany({
      where: { venueId: m.venueId },
      data: { status: 'COMPLETED', refundedAt: new Date(), printedAt: new Date() },
    })
  })
  afterAll(async () => {
    for (const e of espias) e.mockRestore()
    await asentar()
    if (!m.venueId) return
    await prisma.onlineOrder.updateMany({ where: { venueId: m.venueId }, data: { status: 'COMPLETED', refundedAt: new Date() } })
    await prisma.onlineOrderingSettings.updateMany({ where: { venueId: m.venueId }, data: { enabled: false } })
  })

  // ── «Ya se entregó» ──────────────────────────────────────────────────────────────────────────────────────────────────────────

  describe('«Ya se entregó»', () => {
    /** Contesta eso, y no se mueve nada. */
    const nadaCambia = async (p: Pedido, esperado: Record<string, unknown>) => {
      const antes = await foto(p)
      expect(await entrega(p)).toEqual(esperado)
      await asentar()
      expect(await foto(p)).toEqual(antes)
    }

    it('en uno vencido → COMPLETED + vale, sin comanda; el dinero no se toca y queda quién lo dijo', async () => {
      const p = await vencido()
      const antes = await foto(p)
      await expect(entrega(p)).resolves.toEqual({ outcome: 'OK', status: 'COMPLETED' })
      await asentar()

      const pedido = await pedidoDe(p)
      expect(pedido).toEqual({
        ...antes.pedido,
        status: 'COMPLETED',
        completedAt: expect.any(Date),
        updatedAt: pedido.updatedAt,
      })
      expect([pedido.arrivedAt, pedido.noArrivalAt]).toEqual([null, expect.any(Date)])
      expect(await valesDe(p)).toEqual([{ effectKind: 'SALE', status: 'APPLIED' }])
      expect(await cuentaDe(p)).toEqual(antes.cuenta)
      expect(await prisma.payment.count({ where: { orderId: p.orderId } })).toBe(1)
      expect(await bitacoraDe(p)).toEqual([
        { entity: 'OnlineOrder', staffId: m.cajeraA, data: { orderNumber: p.folio, orderId: p.orderId } },
      ])
      await expect(efectoDeDevolverUnPedido(m.venueId, p.orderId)).resolves.toBe('ENTREGADO')
      await sinComanda(p)
    })

    it('aplica su vale de inventario después del commit; si eso falla, lo aplica su barrido', async () => {
      const [enSeguida, falla] = [await vencido(), await vencido()]
      const alEmpezar = await existencia()
      await entrega(enSeguida)
      await asentar()
      expect([await existencia(), await valesDe(enSeguida)]).toEqual([alEmpezar - 2, [{ effectKind: 'SALE', status: 'APPLIED' }]])

      jest.mocked(applySalePosting).mockRejectedValueOnce(new Error('la base se cayó'))
      await expect(entrega(falla)).resolves.toMatchObject({ outcome: 'OK' })
      await asentar()
      expect(await existencia()).toBe(alEmpezar - 2)
      await new InventoryPostingSweeperJob({ now: () => new Date(Date.now() + HORA) }).runNow()
      expect(await existencia()).toBe(alEmpezar - 4)
    })

    it('la venta que el panel reabrió en «Editar» se vuelve a cerrar, tampoco con comanda', async () => {
      const p = await vencido({ cuenta: { status: 'CONFIRMED', completedAt: null } })
      await expect(entrega(p)).resolves.toMatchObject({ outcome: 'OK' })
      expect(await cuentaDe(p)).toMatchObject({
        status: 'COMPLETED',
        completedAt: expect.any(Date),
        paymentStatus: 'PAID',
        kitchenPendingAt: null,
      })
    })

    it('en uno sin vencer, o vencido que nadie ha marcado → STALE', async () => {
      const sinVencer = await pagado()
      await nadaCambia(sinVencer, { outcome: 'STALE', status: 'ACCEPTED' })
      const sinMarca = await pagado({ pedido: { pickupDeadlineAt: hace(MIN) } })
      await nadaCambia(sinMarca, { outcome: 'STALE', status: 'ACCEPTED' })
    })

    it('uno para la salida de una clase usa el mismo estado y no es de aquí: STALE', async () => {
      const p = await pagado({
        pedido: { salidaDeReservaId: 'reserva-itest', paymentMode: 'PAY_AT_PICKUP', pickupDeadlineAt: hace(MIN), noArrivalAt: hace(MIN) },
      })
      await nadaCambia(p, { outcome: 'STALE', status: 'ACCEPTED' })
    })

    it('repetido (respuesta perdida, doble toque) → STALE con COMPLETED; ni otro vale ni otra bitácora', async () => {
      const p = await vencido()
      await entrega(p)
      await asentar()
      await nadaCambia(p, { outcome: 'STALE', status: 'COMPLETED' })
      expect([(await valesDe(p)).length, (await bitacoraDe(p)).length]).toEqual([1, 1])
    })

    it('con la cuenta debiendo algo no se cierra; de otra sucursal, no existe', async () => {
      const debe = await vencido()
      await prisma.order.update({ where: { id: debe.orderId }, data: { paymentStatus: 'PARTIAL', total: 250, remainingBalance: 50 } })
      await nadaCambia(debe, { outcome: 'PAYMENT_REQUIRED' })
      const p = await vencido()
      await expect(entregadoSinLlegada({ venueId: 'otra-sucursal', orderId: p.orderId, staffId: m.cajeraA })).resolves.toEqual({
        outcome: 'NOT_FOUND',
      })
      expect((await pedidoDe(p)).status).toBe('AWAITING_ARRIVAL')
    })
  })

  // ── Dos a la vez ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

  describe('dos a la vez, formados detrás del candado de la orden', () => {
    /** Otra conexión tiene el candado de la orden; `primero` se forma y luego `segundo`. Se comprueba en Postgres y se suelta. */
    const formados = async (p: Pedido, primero: () => Promise<any>, segundo: () => Promise<any>) => {
      let soltar!: () => void
      const puedeTerminar = new Promise<void>(r => (soltar = r))
      let avisar!: (pid: number) => void
      const elPid = new Promise<number>(r => (avisar = r))
      const otra = enEspera(
        prisma.$transaction(
          async tx => {
            await lockExistingOrderForPayment(tx, { venueId: m.venueId, orderId: p.orderId })
            const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
            avisar(Number(pid))
            await puedeTerminar
          },
          { maxWait: 10_000, timeout: 60_000 },
        ),
      )
      const corriendo: Promise<any>[] = []
      let formadosDeVerdad: unknown[] = []
      try {
        const pid = await elPid
        corriendo.push(enEspera(primero()))
        const a = await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: ORDEN })
        corriendo.push(enEspera(segundo()))
        const b = a && (await esperarBloqueado(prisma, { bloqueadoPor: [pid, a.pid], consulta: ORDEN, excepto: [a.pid] }))
        formadosDeVerdad = [a, b]
      } finally {
        soltar()
        await Promise.allSettled([otra, ...corriendo])
      }
      expect(formadosDeVerdad).toEqual([expect.anything(), expect.anything()])
      await asentar()
      return Promise.allSettled(corriendo)
    }

    it('dos personas tocan «Ya se entregó»: una OK y la otra STALE, con un solo vale y una bitácora', async () => {
      const p = await vencido()
      const [a, b] = await formados(
        p,
        () => entrega(p),
        () => entrega(p, m.cajeraB),
      )
      expect([a, b]).toEqual([
        { status: 'fulfilled', value: { outcome: 'OK', status: 'COMPLETED' } },
        { status: 'fulfilled', value: { outcome: 'STALE', status: 'COMPLETED' } },
      ])
      expect([await valesDe(p), (await bitacoraDe(p)).map(x => x.staffId)]).toEqual([
        [{ effectKind: 'SALE', status: 'APPLIED' }],
        [m.cajeraA],
      ])
    })

    it.each(DESTINOS)('gana «Ya se entregó»: «Devolver» (%s) se rechaza sin mover dinero', async destino => {
      const p = await vencido()
      const [e, d] = await formados(
        p,
        () => entrega(p),
        () => devolver(p, 'SIN_LLEGADA', destino),
      )
      expect(e).toMatchObject({ status: 'fulfilled', value: { outcome: 'OK' } })
      expect(d).toMatchObject({ status: 'rejected', reason: { code: 'REFUND_EFFECT_CHANGED', details: { efecto: 'ENTREGADO' } } })
      expect(await devueltoEnLibro(p)).toEqual([])
      expect(await pedidoDe(p)).toMatchObject({ status: 'COMPLETED', refundRequestedAt: null, refundedAt: null })
      expect(await valesDe(p)).toHaveLength(1)
    })

    it.each(DESTINOS)('gana «Devolver» (%s): «Ya se entregó» contesta STALE, sin vale ni bitácora', async destino => {
      const p = await vencido()
      const [d, e] = await formados(
        p,
        () => devolver(p, 'SIN_LLEGADA', destino),
        () => entrega(p),
      )
      expect(d).toMatchObject({ status: 'fulfilled', value: { status: 'RECORDED' } })
      expect(e).toMatchObject({ status: 'fulfilled', value: { outcome: 'STALE', refundRequestedAt: expect.any(String) } })
      expect(await devueltoEnLibro(p)).toEqual(['-200.00'])
      expect(await pedidoDe(p)).toMatchObject({ status: 'COMPLETED', refundedAt: expect.any(Date) })
      expect([await valesDe(p), await bitacoraDe(p)]).toEqual([[], []])
    })
  })

  // ── El vigilante de inventario ───────────────────────────────────────────────────────────────────────────────────────────────

  describe('el vigilante de inventario, con las devoluciones reales', () => {
    /** Las alarmas del vigilante si a esa cuenta le faltara su vale: con SU consulta, sólo cambia el tope de renglones por la cuenta. */
    const sinSuVale = async (p: Pedido) => {
      await asentar()
      await prisma.inventoryPosting.deleteMany({ where: { venueId: m.venueId, sourceId: p.orderId } })
      await prisma.order.update({ where: { id: p.orderId }, data: { updatedAt: hace(HORA) } })
      const { details } = buildWatchdogSql()
      const deUna = details.replace(/WHERE rn <= \d+/, `WHERE order_id = '${p.orderId}'`)
      expect(deUna).not.toBe(details)
      return (await prisma.$queryRawUnsafe<Array<{ check: string }>>(deUna)).map(f => f.check)
    }
    const SIN_VALE = ['ORDEN SIN VALE DE INVENTARIO']

    it.each(DESTINOS)('devuelta sin llegada (%s): no debe vale, su mercancía nunca salió', async destino => {
      const p = await vencido()
      await devolver(p, 'SIN_LLEGADA', destino)
      expect((await pedidoDe(p)).refundedAt).not.toBeNull()
      expect(await sinSuVale(p)).toEqual([])
    })

    it.each(DESTINOS)('«Ya se entregó» y después devuelta (%s): le sigue exigiendo su vale', async destino => {
      const p = await vencido()
      await entrega(p)
      await expect(devolver(p, 'ENTREGADO', destino)).resolves.toMatchObject({ status: 'RECORDED' })
      expect((await pedidoDe(p)).refundedAt).not.toBeNull()
      expect(await sinSuVale(p)).toEqual(SIN_VALE)
    })

    it('el banco rechazó la devolución, luego «Ya se entregó» y después devuelta: le sigue exigiendo su vale', async () => {
      const p = await vencido()
      elBancoLaRechaza = true
      await expect(devolver(p, 'SIN_LLEGADA')).resolves.toMatchObject({ status: 'FAILED' })
      elBancoLaRechaza = false
      await expect(entrega(p)).resolves.toMatchObject({ outcome: 'OK' })
      await expect(devolver(p, 'ENTREGADO')).resolves.toMatchObject({ status: 'RECORDED' })
      expect((await pedidoDe(p)).refundedAt).not.toBeNull()
      expect(await sinSuVale(p)).toEqual(SIN_VALE)
    })
  })

  // ── Por las rutas ────────────────────────────────────────────────────────────────────────────────────────────────────────────

  const con = (r: request.Test, staffId = m.cajeraA) => r.set('x-test-staff', staffId).set('x-test-venue', m.venueId)
  const enPanel = (ruta: string) => `/panel/venues/${m.venueId}/online-ordering/orders${ruta}`
  const enCaja = (ruta: string) => `/pos/venues/${m.venueId}/online-orders${ruta}`

  describe('la ruta del panel', () => {
    const toca = (p: Pedido, staffId?: string) => con(request(app).post(enPanel(`/${p.orderId}/entregado-sin-llegada`)), staffId)

    it('contesta como las demás acciones: 200, 409 si ya cambió, 404 si no existe; sin `orders:update`, 403', async () => {
      const p = await vencido()
      expect((await toca(p, m.soloCobra)).status).toBe(403)
      expect((await pedidoDe(p)).status).toBe('AWAITING_ARRIVAL')
      const primera = await toca(p)
      expect([primera.status, primera.body]).toEqual([200, { success: true, data: { status: 'COMPLETED' } }])
      const otra = await toca(p)
      expect([otra.status, otra.body]).toEqual([
        409,
        { success: false, code: 'ORDER_STATE_CHANGED', status: 'COMPLETED', error: expect.any(String) },
      ])
      expect((await bitacoraDe(p)).map(b => b.staffId)).toEqual([m.cajeraA])
      const ajeno = await toca({ ...p, orderId: 'cmno0existe0000000000000' })
      expect([ajeno.status, ajeno.body.code]).toEqual([404, 'ORDER_NOT_FOUND'])
    })

    it('uno que se está devolviendo lo dice', async () => {
      const p = await vencido({ pedido: { refundRequestedAt: null } })
      await prisma.onlineOrder.update({ where: { id: p.onlineOrderId }, data: { refundRequestedAt: new Date() } })
      const r = await toca(p)
      expect([r.status, r.body]).toEqual([
        409,
        expect.objectContaining({ code: 'ORDER_STATE_CHANGED', status: 'ACCEPTED', refundRequestedAt: expect.any(String) }),
      ])
    })

    it('si «Devolver» ya ganó y lo cerró, dice que se cerró sin entregarse, con su hora', async () => {
      const p = await vencido()
      await devolver(p, 'SIN_LLEGADA')
      const r = await toca(p)
      const { refundedAt } = await pedidoDe(p)
      expect([r.status, r.body]).toEqual([
        409,
        expect.objectContaining({ code: 'ORDER_CLOSED_NOT_DELIVERED', status: 'COMPLETED', refundedAt: refundedAt!.toISOString() }),
      ])
    })

    it('ni el detalle del pedido, ni la respuesta de cada transición, ni ORDER_UPDATED llevan AWAITING_ARRIVAL a una caja vieja', async () => {
      const p = await vencido()
      const cuerpos = [
        await con(request(app).get(enPanel(`/${p.orderId}`))),
        await con(request(app).get(enCaja(`/${p.orderId}`))),
        await con(request(app).get(enCaja('/inbox'))),
      ]
      for (const [accion, code] of [
        ['accept', 'OPEN_FROM_CAJA'],
        ['ready', 'ORDER_STATE_CHANGED'],
        ['delivered', 'ORDER_STATE_CHANGED'],
      ]) {
        for (const ruta of [enCaja, enPanel]) {
          const r = await con(request(app).post(ruta(`/${p.orderId}/${accion}`))).send({})
          expect([accion, r.status, r.body.code]).toEqual([accion, 409, code])
          cuerpos.push(r)
        }
      }
      expect((await pedidoDe(p)).status).toBe('AWAITING_ARRIVAL')
      cuerpos.push(await toca(p), await toca(p))
      for (const { body, text } of cuerpos) {
        expect(body).toEqual(expect.any(Object))
        expect(text).not.toContain('AWAITING_ARRIVAL')
      }
      expect(sockets()).toContain('COMPLETED')
      expect(sockets()).not.toContain('AWAITING_ARRIVAL')
    })
  })

  // ── Por el MCP ───────────────────────────────────────────────────────────────────────────────────────────────────────────────

  describe('por el MCP', () => {
    /** Las herramientas de verdad, con los guardias de verdad: quien se conecta tiene el permiso en estas dos sucursales. */
    const herramienta = (nombre: string, args: Record<string, unknown>) => {
      const handlers = new Map<string, (args: unknown, extra: unknown) => Promise<any>>()
      const acceso = (venueId: string) => ({
        userId: m.cajeraA,
        venueId,
        organizationId: 'org-itest',
        role: 'MANAGER',
        corePermissions: ['orders:read', 'orders:update', 'orders:cancel-unpaid'],
        whiteLabelEnabled: false,
        enabledFeatures: [],
        featureAccess: {},
        featureMetadata: {},
      })
      const suyas = [m.venueId, 'otra-sucursal']
      registerOnlineOrderingTools(
        { tool: (...a: any[]) => handlers.set(a[0], a[a.length - 1]) } as never,
        {
          staffId: m.cajeraA,
          activeOrg: 'org-itest',
          allowedVenueIds: suyas,
          scopes: ['mcp:read', 'mcp:write'],
          perVenueAccess: new Map(suyas.map(v => [v, acceso(v)])),
        } as unknown as McpScope,
      )
      return handlers.get(nombre)!({ venueId: m.venueId, ...args }, {}).then(x => {
        expect(x.content[0].text).not.toContain('AWAITING_ARRIVAL')
        return JSON.parse(x.content[0].text)
      })
    }
    const responde = (p: Pedido, action: string, mas: Record<string, unknown> = {}) =>
      herramienta('online_order_respond', { orderId: p.orderId, action, ...mas })
    const deSalida = () =>
      pagado({
        pedido: { salidaDeReservaId: 'reserva-itest', paymentMode: 'PAY_AT_PICKUP', pickupDeadlineAt: hace(MIN), noArrivalAt: hace(MIN) },
      })
    /** Con y sin `confirm` contesta lo mismo, y no se mueve nada. */
    const seNiega = async (p: Pedido, action: string, error: RegExp | string) => {
      const antes = await foto(p)
      for (const confirm of [undefined, true]) {
        const r = await responde(p, action, { confirm })
        expect([action, r]).toEqual([
          action,
          { ok: false, status: 'ACCEPTED', error: typeof error === 'string' ? error : expect.stringMatching(error) },
        ])
      }
      await asentar()
      expect(await foto(p)).toEqual(antes)
    }

    it('al_llegar trae el pagado vigente y el recién vencido, que lo dice; sin_llegada, sólo el vencido; ninguna, el de la salida de una clase', async () => {
      const elVencido = await vencido()
      const vigente = await pagado()
      const salida = await deSalida()
      const espera = await herramienta('online_orders_list', { status: 'al_llegar' })
      // Como en la caja, el recién vencido sigue 2 horas en la lista, con su desenlace.
      expect(espera.alLlegar).toEqual([
        expect.objectContaining({ orderId: elVencido.orderId, guardadoId: null, pagado: true, vencido: true, desenlace: 'VENCIDO' }),
        expect.objectContaining({ orderId: vigente.orderId, guardadoId: null, pagado: true, vencido: false, desenlace: null }),
      ])
      const buscado = await herramienta('online_orders_list', { status: 'al_llegar', q: vigente.folio })
      expect(buscado.alLlegar.map((x: any) => x.orderId)).toEqual([vigente.orderId])

      const sinLlegada = await herramienta('online_orders_list', { status: 'sin_llegada' })
      expect(sinLlegada).toMatchObject({ ok: true, total: 1, sinLlegada: 1, nextCursor: null })
      expect(sinLlegada.orders).toEqual([
        expect.objectContaining({
          orderId: elVencido.orderId,
          orderNumber: elVencido.folio,
          status: 'ACCEPTED',
          total: 200,
          noArrivalAt: expect.any(String),
        }),
      ])
      for (const lista of [espera, sinLlegada]) expect(JSON.stringify(lista)).not.toContain(salida.orderId)

      const ajena = { venueId: 'otra-sucursal' }
      expect(await herramienta('online_orders_list', { ...ajena, status: 'sin_llegada' })).toMatchObject({ orders: [], total: 0 })
      expect((await herramienta('online_orders_list', { ...ajena, status: 'al_llegar' })).alLlegar).toEqual([])
    })

    it('«Ya se entregó»: la vista previa no mueve nada; al confirmar, entregado y con su vale, sin comanda, sin dinero y sin aviso', async () => {
      const p = await vencido()
      const antes = await foto(p)
      const previa = await responde(p, 'DELIVERED_NO_ARRIVAL')
      expect(previa).toMatchObject({ ok: false, requiresConfirmation: true, preview: { pedido: p.folio, total: 200 } })
      expect(previa.preview.efecto).toMatch(
        /^Ya se cobraron \$200\.00 con tarjeta y venció .* No manda comanda .*, no mueve dinero y no se le avisa/,
      )
      await asentar()
      expect(await foto(p)).toEqual(antes)

      jest.mocked(notifyOrderEvent).mockClear()
      expect(await responde(p, 'DELIVERED_NO_ARRIVAL', { confirm: true })).toMatchObject({ ok: true, status: 'COMPLETED' })
      await asentar()
      expect(await pedidoDe(p)).toMatchObject({ status: 'COMPLETED', completedAt: expect.any(Date), arrivedAt: null, refundedAt: null })
      expect([await valesDe(p), await existencia()]).toEqual([[{ effectKind: 'SALE', status: 'APPLIED' }], antes.existencia - 2])
      expect(await cuentaDe(p)).toEqual(antes.cuenta)
      expect(await prisma.payment.count({ where: { orderId: p.orderId } })).toBe(1)
      expect((await bitacoraDe(p)).map(b => b.staffId)).toEqual([m.cajeraA])
      expect(notifyOrderEvent).not.toHaveBeenCalled()

      // Repetirlo (respuesta perdida) no mueve nada más.
      const despues = await foto(p)
      expect(await responde(p, 'DELIVERED_NO_ARRIVAL', { confirm: true })).toMatchObject({ ok: true, sinCambios: true })
      await asentar()
      expect(await foto(p)).toEqual(despues)
      await sinComanda(p)
    })

    it('Listo, Entregado y Cancelar no prometen nada que al confirmar se rechace: contestan lo mismo antes y después', async () => {
      const [elVencido, vigente] = [await vencido(), await pagado()]
      for (const accion of ['READY', 'DELIVERED']) {
        await seNiega(elVencido, accion, /venció sin que se registrara la llegada.*DELIVERED_NO_ARRIVAL.*online_order_card_refund/)
        await seNiega(vigente, accion, /espera a que llegue el cliente.*«Ya llegó»/)
      }
      for (const p of [elVencido, vigente]) await seNiega(p, 'CANCEL', /no se cancela.*online_order_card_refund/)
      await seNiega(vigente, 'DELIVERED_NO_ARRIVAL', /todavía puede recogerse \(vence .*\)/)
    })

    it('el de la salida de una clase usa el mismo estado y no es de aquí; el de otra sucursal, no existe', async () => {
      await seNiega(await deSalida(), 'DELIVERED_NO_ARRIVAL', /^Sólo sirve con un pedido pagado con tarjeta que venció/)
      const p = await vencido()
      expect(await responde(p, 'DELIVERED_NO_ARRIVAL', { venueId: 'otra-sucursal', confirm: true })).toEqual({
        ok: false,
        error: 'Ese pedido no existe en este negocio.',
      })
      expect((await pedidoDe(p)).status).toBe('AWAITING_ARRIVAL')
    })
  })

  // ── La Bandeja del panel ─────────────────────────────────────────────────────────────────────────────────────────────────────

  describe('la sección «pagados en espera»', () => {
    const bandeja = async (consulta = '') => {
      const r = await con(request(app).get(enPanel(consulta)))
      expect(r.status).toBe(200)
      return r.body.data
    }
    const ids = (seccion: any) => seccion.orders.map((o: any) => o.orderId)

    it('trae los pagados que esperan, primero el que vence antes, con sus tres fechas y sus conteos', async () => {
      const sinLlegada = await vencido()
      const tarde = await pagado({ pedido: { pickupDeadlineAt: hace(-3 * HORA) } })
      const pronto = await pagado({ pedido: { pickupDeadlineAt: hace(-HORA) } })
      const { pagadosEnEspera, counts } = await bandeja()
      expect(ids(pagadosEnEspera)).toEqual([sinLlegada, pronto, tarde].map(p => p.orderId))
      expect([pagadosEnEspera.total, pagadosEnEspera.nextCursor, counts.sinLlegada]).toEqual([3, null, 1])
      const { pickupDeadlineAt, noArrivalAt } = await pedidoDe(sinLlegada)
      expect(pagadosEnEspera.orders[0]).toMatchObject({
        orderNumber: sinLlegada.folio,
        status: 'ACCEPTED',
        paymentStatus: 'PAID',
        total: 200,
        card: { status: 'CAPTURED', capturedAmount: 200 },
        pickupDeadlineAt: pickupDeadlineAt!.toISOString(),
        noArrivalAt: noArrivalAt!.toISOString(),
        arrivedAt: null,
        needsPrint: false,
      })
      expect(pagadosEnEspera.orders[1]).toMatchObject({ noArrivalAt: null, arrivedAt: null })
      // Otra sucursal no los ve ni los cuenta.
      await expect(listPagadosEnEspera({ venueId: 'otra-sucursal' })).resolves.toEqual({
        orders: [],
        total: 0,
        sinLlegada: 0,
        nextCursor: null,
      })
    })

    it('sólo con el cobro hecho; ni el que ya llegó, ni el de la salida de una clase', async () => {
      const salida = { salidaDeReservaId: 'reserva-itest', paymentMode: 'PAY_AT_PICKUP' as const, noArrivalAt: hace(MIN) }
      await pagado({ pedido: { ...salida, pickupDeadlineAt: hace(MIN) } })
      await pagado({ pedido: { status: 'ACCEPTED', arrivedAt: new Date() } })
      await pagado({ cargo: 'CAPTURING' })
      const { pagadosEnEspera, counts } = await bandeja()
      expect([pagadosEnEspera, counts.sinLlegada]).toEqual([{ orders: [], total: 0, nextCursor: null }, 0])
    })

    it('se ve hasta resolverse: también mientras se devuelve; entregado o devuelto, ya no', async () => {
      const [entregado, devuelto, devolviendo] = [await vencido(), await vencido(), await vencido()]
      await prisma.onlineOrder.update({ where: { id: devolviendo.onlineOrderId }, data: { refundRequestedAt: new Date() } })
      await entrega(entregado)
      await devolver(devuelto, 'SIN_LLEGADA')
      const { pagadosEnEspera, counts } = await bandeja()
      expect([ids(pagadosEnEspera), pagadosEnEspera.total, counts.sinLlegada]).toEqual([[devolviendo.orderId], 1, 1])
      expect(pagadosEnEspera.orders[0].refundRequestedAt).toEqual(expect.any(String))
    })

    it('más de una página: el tope lo pone el servidor, ninguno se repite ni se pierde, y los conteos son de todos', async () => {
      const p = await vencido({ pedido: { pickupDeadlineAt: hace(2 * HORA) } })
      const cuenta = await cuentaDe(p)
      const pedido = await pedidoDe(p)
      const cargo = await prisma.onlineOrderCharge.findUniqueOrThrow({ where: { onlineOrderId: p.onlineOrderId } })
      // Vencen a la misma hora de dos en dos, también las que parten la página: desempata el id. A las dos últimas nadie las ha marcado.
      const copias = Array.from({ length: 101 }, (_, i) => ({ orderId: cuid(), onlineOrderId: cuid(), i }))
      const desde = Date.now() - HORA
      await prisma.order.createMany({
        data: copias.map(c => ({ ...cuenta, id: c.orderId, orderNumber: `${p.folio}-${c.i}` })) as Prisma.OrderCreateManyInput[],
      })
      const fijas = copias.map(c => ({ ...c, pickupDeadlineAt: new Date(desde + Math.floor(c.i / 2) * 1000) }))
      await prisma.onlineOrder.createMany({
        data: fijas.map(c => ({
          ...pedido,
          id: c.onlineOrderId,
          orderId: c.orderId,
          trackingToken: `${m.RUN}-panel-${c.i}`,
          pickupDeadlineAt: c.pickupDeadlineAt,
          noArrivalAt: c.i < 99 ? pedido.noArrivalAt : null,
        })) as Prisma.OnlineOrderCreateManyInput[],
      })
      await prisma.onlineOrderCharge.createMany({
        data: copias.map(c => ({
          ...cargo,
          id: cuid(),
          onlineOrderId: c.onlineOrderId,
          trackingToken: `${m.RUN}-panel-cargo-${c.i}`,
          paymentIntentId: `${cargo.paymentIntentId}-${c.i}`,
          checkoutSessionId: null,
          idempotencyKey: `${m.RUN}-panel-${c.i}`,
        })) as Prisma.OnlineOrderChargeCreateManyInput[],
      })
      const enOrden = [...fijas, { ...p, pickupDeadlineAt: pedido.pickupDeadlineAt! }]
        .sort((a, b) => +a.pickupDeadlineAt - +b.pickupDeadlineAt || (a.onlineOrderId < b.onlineOrderId ? -1 : 1))
        .map(c => c.orderId)

      const primera = await bandeja('?limit=5000')
      expect(primera.pagadosEnEspera.orders).toHaveLength(100)
      expect([primera.pagadosEnEspera.total, primera.counts.sinLlegada]).toEqual([102, 100])
      const segunda = await bandeja(`?cursorEnEspera=${encodeURIComponent(primera.pagadosEnEspera.nextCursor)}`)
      expect([...ids(primera.pagadosEnEspera), ...ids(segunda.pagadosEnEspera)]).toEqual(enOrden)
      expect([segunda.pagadosEnEspera.total, segunda.counts.sinLlegada, segunda.pagadosEnEspera.nextCursor]).toEqual([102, 100, null])
    })

    it('un cursor que no es suyo se rechaza en español', async () => {
      const r = await con(request(app).get(enPanel('?cursorEnEspera=x')))
      expect([r.status, r.body.error]).toEqual([400, expect.stringContaining('Cursor inválido')])
    })

    it('el detalle de la venta trae las dos fechas con la misma regla: sólo mientras espera su llegada; si no, no vienen', async () => {
      const fechas = async (p: Pedido) => {
        const r = await con(request(app).get(enPanel(`/${p.orderId}`)))
        expect(r.status).toBe(200)
        return Object.fromEntries(Object.entries(r.body.data).filter(([k]) => k === 'pickupDeadlineAt' || k === 'noArrivalAt'))
      }
      const NADA = {}
      const [vigente, sinLlegada] = [await pagado(), await vencido()]
      const enLaBase = await pedidoDe(sinLlegada)
      expect(await fechas(vigente)).toEqual({
        pickupDeadlineAt: (await pedidoDe(vigente)).pickupDeadlineAt!.toISOString(),
        noArrivalAt: null,
      })
      expect(await fechas(sinLlegada)).toEqual({
        pickupDeadlineAt: enLaBase.pickupDeadlineAt!.toISOString(),
        noArrivalAt: enLaBase.noArrivalAt!.toISOString(),
      })
      const salida = { salidaDeReservaId: 'reserva-itest', paymentMode: 'PAY_AT_PICKUP' as const, noArrivalAt: hace(MIN) }
      expect(await fechas(await pagado({ pedido: { ...salida, pickupDeadlineAt: hace(MIN) } }))).toEqual(NADA)
      expect(await fechas(await pagado({ pedido: { status: 'ACCEPTED', arrivedAt: new Date() } }))).toEqual(NADA)
      expect(await fechas(await pagado({ cargo: 'CAPTURING' }))).toEqual(NADA)
      // Ya resuelto, aunque la base conserve su fecha.
      await entrega(sinLlegada)
      expect((await pedidoDe(sinLlegada)).noArrivalAt).not.toBeNull()
      expect(await fechas(sinLlegada)).toEqual(NADA)
    })

    it('la Bandeja de las cajas sigue igual: ni la sección, ni su conteo, ni un pedido que espera, aunque los pida', async () => {
      const p = await vencido()
      for (const consulta of ['/inbox', '/inbox?status=active', `/inbox?cursorEnEspera=${hace(HORA).toISOString()}_x`]) {
        const r = await con(request(app).get(enCaja(consulta)).set('x-online-orders-al-llegar', '1'))
        expect(r.status).toBe(200)
        expect(Object.keys(r.body.data).sort()).toEqual(['counts', 'nextCursor', 'orders', 'serverTime', 'store', 'truncated'])
        expect(Object.keys(r.body.data.counts).sort()).toEqual(['accepted', 'acceptedTeam', 'active', 'done', 'pending', 'ready'])
        for (const nada of [p.orderId, 'AWAITING_ARRIVAL', 'pickupDeadlineAt', 'noArrivalAt']) expect(r.text).not.toContain(nada)
      }
      const enElPanel = await bandeja()
      expect(enElPanel.orders.map((o: any) => o.orderId)).not.toContain(p.orderId)
      expect(JSON.stringify(enElPanel)).not.toContain('AWAITING_ARRIVAL')
    })
  })

  // ── «Últimas 24 horas» ───────────────────────────────────────────────────────────────────────────────────────────────────────

  describe('«Últimas 24 horas»: el pagado al llegar cuenta desde que se cierra, no desde que se pidió', () => {
    /** La lista y el conteo de cerrados, como los pide el panel. */
    const cerrados = async (venueId = m.venueId) => {
      const { orders, counts } = await listInbox({ venueId, filter: 'done' })
      return { ids: orders.map(o => o.orderId).sort(), total: counts.done }
    }
    const son = (...pedidos: Pedido[]) => ({ ids: pedidos.map(p => p.orderId).sort(), total: pedidos.length })
    /** Se pidió hace 40 h, venció sin llegada y se cierra hoy. */
    const deAntier = () => vencido({ hace: 40 })
    /** Uno que no es de los pagados al llegar, pedido hace 30 h y entregado hoy. */
    const normal = (pedido: object = {}) =>
      pagado({ hace: 30, pedido: { status: 'COMPLETED', completedAt: new Date(), pickupDeadlineAt: null, ...pedido } })

    beforeEach(async () => {
      // Lo de las pruebas anteriores ya es viejo: ni en la lista ni en el conteo.
      const viejo = hace(72 * HORA)
      await prisma.onlineOrder.updateMany({ where: { venueId: m.venueId }, data: { createdAt: viejo, completedAt: viejo } })
      expect(await cerrados()).toEqual(son())
    })

    it('pedido hace más de 24 h y entregado o devuelto hoy: sale en la lista y en el conteo, también en el panel', async () => {
      const [entregado, devuelto] = [await deAntier(), await vencido({ hace: 30 * 24 })]
      expect(await cerrados()).toEqual(son())
      await entrega(entregado)
      await devolver(devuelto, 'SIN_LLEGADA')
      expect(await cerrados()).toEqual(son(entregado, devuelto))

      const r = await con(request(app).get(enPanel('')))
      expect([r.status, r.body.data.counts.done]).toEqual([200, 2])
      const enPantalla = Object.fromEntries(r.body.data.orders.map((o: any) => [o.orderId, o]))
      expect(enPantalla[entregado.orderId]).toMatchObject({ status: 'COMPLETED', refundedAt: null, needsPrint: false })
      expect(enPantalla[devuelto.orderId]).toMatchObject({ status: 'COMPLETED', refundedAt: expect.any(String), needsPrint: false })
    })

    it('uno que se cerró hace más de 24 h no sale, aunque algo lo haya tocado hoy', async () => {
      const p = await deAntier()
      await entrega(p)
      await prisma.onlineOrder.update({ where: { id: p.onlineOrderId }, data: { completedAt: hace(25 * HORA) } })
      expect(+(await pedidoDe(p)).updatedAt).toBeGreaterThan(Date.now() - HORA)
      expect(await cerrados()).toEqual(son())
    })

    it('los demás siguen como antes: por la hora en que se pidieron', async () => {
      await normal()
      await normal({ requiresAcceptance: true })
      const reciente = await pagado({ hace: 20, pedido: { status: 'COMPLETED', completedAt: new Date(), pickupDeadlineAt: null } })
      expect(await cerrados()).toEqual(son(reciente))
    })

    it('otro negocio no se mezcla', async () => {
      const otro = await prisma.venue.create({
        data: { name: `ITEST otra ${m.RUN}`, slug: `itest-otra-panel-${m.RUN}`, organizationId: m.orgId!, timezone: 'America/Mexico_City' },
      })
      try {
        const ajeno = await pagadoEnEspera({ venueId: otro.id, productoP: m.productoP }, comercioId, {
          hace: 40,
          pedido: { status: 'COMPLETED', completedAt: new Date() },
        })
        const p = await deAntier()
        await entrega(p)
        expect(await cerrados()).toEqual(son(p))
        expect(await cerrados(otro.id)).toEqual({ ids: [ajeno.orderId], total: 1 })
      } finally {
        await prisma.order.deleteMany({ where: { venueId: otro.id } })
        await prisma.venue.delete({ where: { id: otro.id } })
      }
    })
  })
})
