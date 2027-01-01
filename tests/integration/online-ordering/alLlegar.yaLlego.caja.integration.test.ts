// tests/integration/online-ordering/alLlegar.yaLlego.caja.integration.test.ts
/**
 * Integration (REAL DB) — pedir sin caja prendida, piezas 4b y 4d: «Ya llegó» desde la caja. Las rutas reales del POS y de la TPV con
 * sus permisos y su sucursal; lo que la caja NO pide (sin caja viva, fuera de horario, bajo el mínimo, categoría fuera de su horario del
 * día y 60 folios remotos, todo a la vez, por HTTP); la comanda (ninguna antes del cobro, una después); el día de la venta (el del
 * cobro, no el del guardado) y su turno; lo que el correo nocturno y el CSV de Órdenes leen; y que no se emite ORDER_CREATED.
 * El negocio de prueba y los ayudantes: `alLlegar.mundo.ts`.
 */
import { randomUUID } from 'node:crypto'
import express from 'express'
import request from 'supertest'
import cuid from 'cuid'
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import prisma from '@/utils/prismaClient'
import socketManager from '@/communication/sockets/managers/socketManager'
import sockets from '@/communication/sockets'
import { SocketEventType } from '@/communication/sockets/types'
import { getCategoryBreakdown, getOrderSourcesBreakdown, nightlyReportWindows } from '@/jobs/nightly-sales-summary.job'
import { getSalesSummary } from '@/services/dashboard/sales-summary.dashboard.service'
import { ordenes } from '@/services/exports/exportadores/ordenes.exportador'
import { logAction } from '@/services/dashboard/activity-log.service'
import { armarComandasTrasCommit } from '@/services/kds/kitchenTicketAuthoring.service'
import { payCashOrder } from '@/services/mobile/order.mobile.service'
import { foliosPorPagarWhere, unpaidFoliosWhere } from '@/services/online-ordering/constants'
import { listFolios } from '@/services/online-ordering/folios.service'
import { clearPublicMenuCache } from '@/services/online-ordering/menu.service'
import { emitOnlineOrderCreated } from '@/services/online-ordering/order.service'
import mobileRouter from '@/routes/mobile/onlineOrders.mobile.routes'
import tpvRouter from '@/routes/tpv/onlineOrders.tpv.routes'
import { OTRO_DIA, PESOS, SIN_HORARIO, TZ, mundoYaLlego } from './alLlegar.mundo'

// La sesión de la caja (el JWT) la dan las cabeceras de la prueba; el puesto, el permiso y la sucursal se resuelven de verdad en la base.
jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  __esModule: true,
  authenticateTokenMiddleware: (req: any, _res: any, next: any) => {
    req.authContext = { userId: req.headers['x-test-staff'], venueId: req.headers['x-test-venue'], role: 'CASHIER' }
    next()
  },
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
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/tpv/digitalReceipt.tpv.service', () => ({ generateDigitalReceipt: jest.fn().mockResolvedValue(null) }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn(async () => ({ notified: 0 })),
  reintentarAvisosDeTarjeta: jest.fn().mockResolvedValue({ avisados: 0, fallidos: 0, ocupados: 0 }),
}))
jest.mock('@/services/wallet/firstStampEmail.service', () => ({ sendFirstStampEmailIfDue: jest.fn() }))
jest.mock('@/services/online-ordering/notifications.service', () => ({
  ...jest.requireActual('@/services/online-ordering/notifications.service'),
  notifyOrderEvent: jest.fn(async () => undefined),
}))
// La comanda se arma después del commit sin esperarla: aquí se cuenta la llamada y se arma a mano (`comandas`).
jest.mock('@/services/kds/kitchenTicketAuthoring.service', () => ({
  ...jest.requireActual('@/services/kds/kitchenTicketAuthoring.service'),
  armarComandasTrasCommit: jest.fn(async () => undefined),
}))
jest.mock('@/services/superadmin/platformSettings.service', () => ({
  ...jest.requireActual('@/services/superadmin/platformSettings.service'),
  getVatRateBps: jest.fn(async () => 1600),
}))
// «Ya llegó» pide el plan antes de convertir; aquí pasa salvo en las pruebas que lo quitan. El negocio operativo es el real.
jest.mock('@/middlewares/requirePublicVenueFeatureStrict.middleware', () => ({
  ...jest.requireActual('@/middlewares/requirePublicVenueFeatureStrict.middleware'),
  assertOrderingPlan: jest.fn(async () => undefined),
}))

// La bitácora sin `tx` (el acceso negado de `checkPermission`) se escribe sin esperarla: aquí se cuenta la llamada y no llega tarde a la
// limpieza. «Ya llegó» escribe la suya dentro de su transacción, sin pasar por aquí.
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))

jest.setTimeout(120_000)

describe('pedir sin caja prendida · «Ya llegó» desde la caja: rutas, excepciones, cocina y reportes (integration, real DB)', () => {
  const m = mundoYaLlego({ clave: 'caja' })
  const { guardado, convertir, sinEscribir, comandas, postingsQuietos } = m

  const cajas = express()
  cajas.use(express.json())
  cajas.use('/m/venues/:venueId/online-orders', mobileRouter)
  cajas.use('/t/venues/:venueId/online-orders', tpvRouter)
  cajas.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode ?? 500).json({ code: err.code, error: err.message }))
  /** «Ya llegó» por la ruta real; la sesión (token) es de `venueDeLaSesion` y la URL de `venueDeLaUrl`. */
  const tocar = (ns: 'm' | 't', guardadoId: string, staffId: string, venueDeLaSesion = m.venueId, venueDeLaUrl = m.venueId) =>
    request(cajas)
      .post(`/${ns}/venues/${venueDeLaUrl}/online-orders/guardados/${guardadoId}/ya-llego`)
      .set('x-test-staff', staffId)
      .set('x-test-venue', venueDeLaSesion)
      .send({})

  /** Folios remotos sin pagar (como los deja un pedido de la tienda), con su `externalId`. Devuelve los ids de las cuentas. */
  const folios = async (externalIds: Array<string | null>) => {
    const ids = externalIds.map(() => cuid())
    await prisma.order.createMany({
      data: externalIds.map((externalId, i) => ({
        id: ids[i],
        venueId: m.venueId,
        externalId,
        orderNumber: `T${randomUUID().slice(0, 8)}`,
        type: 'PICKUP' as const,
        source: 'WEB' as const,
        originSystem: 'AVOQADO' as const,
        status: 'PENDING' as const,
        paymentStatus: 'PENDING' as const,
        contratoDePrecio: 'IVA_INCLUIDO' as const,
        subtotal: 100,
        discountAmount: 0,
        taxAmount: 0,
        tipAmount: 0,
        total: 100,
        paidAmount: 0,
        remainingBalance: 100,
      })),
    })
    await prisma.onlineOrder.createMany({
      data: ids.map(orderId => ({
        orderId,
        venueId: m.venueId,
        status: 'PENDING_ACCEPTANCE' as const,
        paymentMode: 'PAY_AT_PICKUP' as const,
        trackingToken: `${randomUUID()}${randomUUID()}`.replace(/-/g, '').slice(0, 40),
        acceptDeadlineAt: new Date(Date.now() + 30 * 60_000),
        requiresAcceptance: false,
      })),
    })
    return ids
  }
  const borrarFolios = async (ids: string[]) => {
    await prisma.onlineOrder.deleteMany({ where: { orderId: { in: ids } } })
    await prisma.order.deleteMany({ where: { id: { in: ids } } })
  }

  it('rutas del POS y de la TPV: sin «orders:update» o sin «payments:create» ⇒ 403; con los dos ⇒ 200 a nombre de quien tocó', async () => {
    const g = await guardado()
    for (const ns of ['m', 't'] as const) {
      const soloCobrar = await tocar(ns, g.id, m.soloCobra)
      expect(soloCobrar.status).toBe(403)
      expect(soloCobrar.body).toMatchObject({ error: 'Forbidden', required: 'orders:update' })
      const cocina = await tocar(ns, g.id, m.cocinera)
      expect(cocina.status).toBe(403)
      expect(cocina.body).toMatchObject({ error: 'Forbidden', required: 'payments:create' })
    }
    await sinEscribir(g)

    // La TPV con la sesión de otra sucursal no entra, aunque la persona tenga los permisos.
    const ajena = await tocar('t', g.id, m.cajeraB, cuid())
    expect(ajena.status).toBe(403)
    expect(ajena.body).toMatchObject({ success: false, message: 'No tienes acceso a este venue' })

    const ok = await tocar('t', g.id, m.cajeraB)
    expect(ok.status).toBe(200)
    expect(ok.body).toMatchObject({ success: true, data: { outcome: 'OK', folio: g.folio, estadoFolio: 'POR_PAGAR' } })
    const bitacora = await prisma.activityLog.findMany({
      where: { venueId: m.venueId, action: 'ONLINE_ORDER_ARRIVED', entityId: g.id },
      select: { staffId: true },
      take: 5,
    })
    expect(bitacora).toEqual([{ staffId: m.cajeraB }])
    const repetido = await tocar('m', g.id, m.cajeraA)
    expect(repetido.status).toBe(200)
    expect(repetido.body.data).toMatchObject({ outcome: 'YA_LLEGO', orderId: ok.body.data.orderId })

    const noExiste = await tocar('m', cuid(), m.cajeraA)
    expect(noExiste.status).toBe(404)
    expect(noExiste.body).toMatchObject({ code: 'GUARDADO_NOT_FOUND' })
  })

  it('sin ORDER_CREATED después del commit (la tienda lo emite al crear un pedido remoto; aquí la caja que convierte ya lo sabe)', async () => {
    const g = await guardado()
    const r = await convertir(g.id)
    const creados = () =>
      [...jest.mocked(socketManager.broadcastToVenue).mock.calls, ...jest.mocked(sockets.broadcastToVenue).mock.calls].filter(
        llamada => llamada[1] === SocketEventType.ORDER_CREATED,
      )
    expect(creados()).toHaveLength(0)
    // Control: el emisor de la tienda sí pasa por este simulacro.
    emitOnlineOrderCreated(m.venueId, { orderId: r.orderId!, orderNumber: g.folio, externalId: `guardado:${g.id}` }, new Date())
    expect(creados()).toHaveLength(1)
  })

  it('F12: el tope de 60 folios no cuenta la cuenta que abrió «Ya llegó» (externalId guardado:<id>); sí la remota y la que no trae externalId', async () => {
    const folio = async (externalId: string | null) => (await folios([externalId]))[0]
    const antes = await prisma.onlineOrder.count({ where: unpaidFoliosWhere(m.venueId) })
    const ids = [await folio(`web:${randomUUID()}`), await folio(`guardado:${randomUUID()}`), await folio(null)]
    try {
      // Postgres de verdad: `NOT (NULL LIKE 'guardado:%')` es NULL, así que la cuenta sin externalId sólo cuenta gracias al OR.
      expect(await prisma.onlineOrder.count({ where: unpaidFoliosWhere(m.venueId) })).toBe(antes + 2)
      // La de «Ya llegó» sí sale en «Por pagar»: sólo deja de ocupar el cupo de los pedidos remotos.
      expect(await prisma.onlineOrder.count({ where: { ...foliosPorPagarWhere(m.venueId), orderId: { in: ids } } })).toBe(3)
    } finally {
      await prisma.onlineOrder.deleteMany({ where: { orderId: { in: ids } } })
      await prisma.order.deleteMany({ where: { id: { in: ids } } })
    }
  })

  it('la ruta del POS contra otra sucursal: sin puesto en la sucursal de la URL ⇒ 403, sin escribir nada', async () => {
    const g = await guardado()
    // Una persona de otra sucursal (su sesión es de allá y aquí no tiene puesto) con los permisos de cobrar en su puesto de allá.
    const ajena = await prisma.staff.create({
      data: { email: `itest-yallego-caja-ajena-${m.RUN}@test.com`, firstName: 'Caja', lastName: 'ITEST', active: true },
    })
    m.staffIds.push(ajena.id)
    const deOtra = await tocar('m', g.id, ajena.id, cuid())
    expect(deOtra.status).toBe(403)
    expect(deOtra.body).toMatchObject({ error: 'Forbidden', message: 'No access to this venue' })
    // La cajera de aquí con la URL de otra sucursal: la sucursal la manda la URL, y allá no tiene puesto.
    const otraUrl = await tocar('m', g.id, m.cajeraA, m.venueId, cuid())
    expect(otraUrl.status).toBe(403)
    expect(otraUrl.body).toMatchObject({ error: 'Forbidden', message: 'No access to this venue' })
    await sinEscribir(g)
    // Los dos intentos quedan en la bitácora como acceso negado a esa sucursal.
    const negados = jest
      .mocked(logAction)
      .mock.calls.map(([a]) => a)
      .filter(a => a.action === 'PERMISSION_DENIED')
    expect(negados).toEqual([
      expect.objectContaining({ staffId: ajena.id, venueId: m.venueId, entity: 'venue-access' }),
      expect.objectContaining({ staffId: m.cajeraA, entity: 'venue-access' }),
    ])
  })

  it('las cinco excepciones de la caja a la vez, por HTTP (sin caja viva, cerrada, bajo el mínimo, categoría de otro día, 60 folios): convierte igual', async () => {
    const pedido = [{ productId: m.productoB, quantity: 2 }]
    const g = await guardado({ items: pedido, total: '200.00' })
    const remotos = await folios(Array.from({ length: 60 }, () => `web:${randomUUID()}`))
    await prisma.onlineOrderingSettings.update({
      where: { venueId: m.venueId },
      data: { hours: SIN_HORARIO, minOrderAmount: 500, lastToPayPollAt: null, lastInboxPollAt: null },
    })
    await prisma.menuCategory.update({ where: { id: m.categoriaB }, data: { availableDays: [OTRO_DIA] } })
    clearPublicMenuCache()
    try {
      expect(await prisma.onlineOrder.count({ where: unpaidFoliosWhere(m.venueId) })).toBeGreaterThanOrEqual(60)
      expect(await prisma.onlineOrderingCajaSignal.count({ where: { venueId: m.venueId } })).toBe(0)
      const r = await tocar('m', g.id, m.cajeraA)
      expect(r.status).toBe(200)
      expect(r.body).toMatchObject({ success: true, data: { outcome: 'OK', folio: g.folio, estadoFolio: 'POR_PAGAR' } })
      const cuenta = await prisma.order.findUniqueOrThrow({ where: { id: r.body.data.orderId } })
      expect(cuenta).toMatchObject({ externalId: `guardado:${g.id}`, paymentStatus: 'PENDING' })
      expect(PESOS(cuenta.total)).toBe('200.00')
    } finally {
      await prisma.menuCategory.update({ where: { id: m.categoriaB }, data: { availableDays: [] } })
      clearPublicMenuCache()
      await borrarFolios(remotos)
    }
  })

  it('ninguna comanda antes del cobro; al cobrarla, una en la pantalla de cocina', async () => {
    const g = await guardado()
    const orderId = (await convertir(g.id)).orderId!
    expect((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).kitchenPendingAt).toBeNull()
    expect(jest.mocked(armarComandasTrasCommit).mock.calls.filter(llamada => llamada[1] === orderId)).toEqual([])
    expect(await comandas(orderId)).toBe(0)

    await payCashOrder(m.venueId, orderId, { amount: 20_000, tip: 0, staffId: m.cajeraA, idempotencyKey: randomUUID() })
    await listFolios({ venueId: m.venueId }) // la caja lee: el folio saldado pasa a «Por entregar» y se marca para cocina
    expect(await prisma.onlineOrder.findUniqueOrThrow({ where: { orderId } })).toMatchObject({ status: 'ACCEPTED' })
    expect(await comandas(orderId)).toBe(1)
    await postingsQuietos()
  })

  it('guardado a las 22:00 de ayer, «Ya llegó» y efectivo hoy a las 10:00: la venta es de hoy y su pago, del turno abierto', async () => {
    const hoy = formatInTimeZone(new Date(), TZ, 'yyyy-MM-dd')
    const ayer = formatInTimeZone(fromZonedTime(`${hoy}T12:00:00.000`, TZ).getTime() - 24 * 3_600_000, TZ, 'yyyy-MM-dd')
    const dia = (d: string) => ({
      startDate: fromZonedTime(`${d}T00:00:00.000`, TZ).toISOString(),
      endDate: fromZonedTime(`${d}T23:59:59.999`, TZ).toISOString(),
      timezone: TZ,
    })
    const g = await guardado({ valeHasta: new Date(Date.now() + 48 * 3_600_000) })
    await prisma.onlineOrderGuardado.update({ where: { id: g.id }, data: { createdAt: fromZonedTime(`${ayer}T22:00:00.000`, TZ) } })
    const turno = await prisma.shift.create({
      data: { venueId: m.venueId, staffId: m.cajeraA, startTime: new Date(), status: 'OPEN', startingCash: 0 },
    })
    try {
      const r = await convertir(g.id, { now: fromZonedTime(`${hoy}T10:00:00.000`, TZ) })
      expect(r).toMatchObject({ outcome: 'OK' })
      const hoyAntes = (await getSalesSummary(m.venueId, dia(hoy))).summary
      await payCashOrder(m.venueId, r.orderId!, { amount: 20_000, tip: 0, staffId: m.cajeraA, idempotencyKey: randomUUID() })

      const deAyer = (await getSalesSummary(m.venueId, dia(ayer))).summary
      expect(deAyer.netSales ?? 0).toBe(0)
      expect(deAyer.transactionCount ?? 0).toBe(0)
      const deHoy = (await getSalesSummary(m.venueId, dia(hoy))).summary
      expect((deHoy.netSales ?? 0) - (hoyAntes.netSales ?? 0)).toBeCloseTo(200, 2)
      expect((deHoy.transactionCount ?? 0) - (hoyAntes.transactionCount ?? 0)).toBe(1)
      const pagos = await prisma.payment.findMany({
        where: { venueId: m.venueId, orderId: r.orderId! },
        select: { shiftId: true },
        take: 5,
      })
      expect(pagos).toEqual([{ shiftId: turno.id }])
    } finally {
      await postingsQuietos()
      await prisma.shift.update({ where: { id: turno.id }, data: { status: 'CLOSED', endTime: new Date() } })
    }
  })

  it('el correo nocturno y el CSV de Órdenes no traen un guardado: leen lo mismo antes y después de guardar', async () => {
    const { reportDay } = nightlyReportWindows(new Date(), TZ, 'today')
    const filtros = ordenes.parsearFiltros({ startDate: reportDay.start.toISOString(), endDate: reportDay.end.toISOString() })
    const lee = async () => {
      const corte = new Date()
      const resumen = (
        await getSalesSummary(m.venueId, {
          startDate: reportDay.start.toISOString(),
          endDate: reportDay.end.toISOString(),
          groupBy: 'paymentMethod',
          timezone: TZ,
        })
      ).summary
      return {
        ventas: [resumen.netSales, resumen.totalCollected, resumen.transactionCount],
        categorias: await getCategoryBreakdown(m.venueId, reportDay.start, reportDay.end),
        origenes: await getOrderSourcesBreakdown(m.venueId, reportDay.start, reportDay.end, TZ),
        csv: await ordenes.contar(m.venueId, filtros, corte),
        filas: (await ordenes.pagina(m.venueId, filtros, corte, null, 100)).map(f => f.id).sort(),
      }
    }
    const antes = await lee()
    const g1 = await guardado()
    const g2 = await guardado({ items: [{ productId: m.productoB, quantity: 3 }], total: '300.00' })
    expect(await prisma.onlineOrderGuardado.count({ where: { id: { in: [g1.id, g2.id] }, status: 'GUARDADO' } })).toBe(2)
    expect(await lee()).toEqual(antes)
  })
})
