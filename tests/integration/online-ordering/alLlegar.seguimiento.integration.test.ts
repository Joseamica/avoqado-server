// tests/integration/online-ordering/alLlegar.seguimiento.integration.test.ts
/**
 * Integration (REAL DB) — pedir sin caja prendida, Task 5: cancelar un pedido guardado y el seguimiento de la clienta. Por las rutas
 * reales: la caja (POS y TPV) y el panel con su permiso, y la clienta por las rutas públicas de hoy (`GET /orders/:token` y
 * `POST /orders/:token/cancel`, sin rutas nuevas). Los candados reales: cancelar cruza con «Ya llegó» en la misma llave y la misma fila;
 * la clienta que cancela mientras la caja convierte cancela el folio de hoy con el mismo token. El negocio de prueba: `alLlegar.mundo.ts`.
 * La puerta del MCP se prueba con su herramienta (Task 7).
 *
 * hz:be9ff982:D1: y lo que lee la clienta, ahí y en «Mi cuenta», de un pedido que ya pagó con tarjeta y se prepara cuando llegue. Lo que pide
 * al procesador (la captura que no contesta, el pago que entra a media lectura) está en `tarjetaAlLlegar.integration.test.ts`.
 */
import express from 'express'
import request from 'supertest'
import cuid from 'cuid'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import * as ctrl from '@/controllers/public/onlineOrdering.public.controller'
import { createOnlineOrder, getTrackingByToken } from '@/services/online-ordering/order.service'
import { cancelarGuardado } from '@/services/online-ordering/alLlegar/cancelar.service'
import { entregadoSinLlegada } from '@/services/online-ordering/alLlegar/entregadoSinLlegada'
import { yaLlegoPagado } from '@/services/online-ordering/alLlegar/yaLlegoPagado.service'
import { listarMisPedidos } from '@/services/public/customerPortal.public.service'
import mobileRouter from '@/routes/mobile/onlineOrders.mobile.routes'
import tpvRouter from '@/routes/tpv/onlineOrders.tpv.routes'
import dashboardRouter from '@/routes/dashboard/onlineOrdering.dashboard.routes'
import { comercioDePrueba, mundoYaLlego, pagadoEnEspera } from './alLlegar.mundo'

// La sesión de la caja y del panel (el JWT) la dan las cabeceras; el puesto, el permiso y la sucursal se resuelven de verdad en la base.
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
jest.mock('@/services/kds/kitchenTicketAuthoring.service', () => ({
  ...jest.requireActual('@/services/kds/kitchenTicketAuthoring.service'),
  armarComandasTrasCommit: jest.fn(async () => undefined),
}))
jest.mock('@/services/superadmin/platformSettings.service', () => ({
  ...jest.requireActual('@/services/superadmin/platformSettings.service'),
  getVatRateBps: jest.fn(async () => 1600),
}))
jest.mock('@/middlewares/requirePublicVenueFeatureStrict.middleware', () => ({
  ...jest.requireActual('@/middlewares/requirePublicVenueFeatureStrict.middleware'),
  assertOrderingPlan: jest.fn(async () => undefined),
}))
// La bitácora sin `tx` (el acceso negado de `checkPermission`, el cancelar de hoy) se escribe sin esperarla: aquí se cuenta la llamada.
// Cancelar un guardado escribe la suya dentro de su transacción, sin pasar por aquí.
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))
// El seguimiento público lee la cuenta y luego el guardado: este gancho deja que otra caja convierta justo entre las dos lecturas.
const mockGancho: { trasLeerLaCuenta: null | (() => Promise<unknown>) } = { trasLeerLaCuenta: null }
jest.mock('@/services/online-ordering/order.service', () => {
  const real = jest.requireActual('@/services/online-ordering/order.service')
  return {
    ...real,
    getTrackingByToken: jest.fn(async (token: string) => {
      const r = await real.getTrackingByToken(token)
      const antes = mockGancho.trasLeerLaCuenta
      mockGancho.trasLeerLaCuenta = null
      if (antes) await antes()
      return r
    }),
  }
})

jest.setTimeout(120_000)

describe('pedir sin caja prendida · cancelar y seguimiento de la clienta (integration, real DB)', () => {
  const m = mundoYaLlego({ clave: 'seguimiento' })
  const { guardado, convertir, cruce } = m
  const OTRA_SUCURSAL = cuid()

  const app = express()
  app.use(express.json())
  app.use('/m/venues/:venueId/online-orders', mobileRouter)
  app.use('/t/venues/:venueId/online-orders', tpvRouter)
  // El panel se monta tras la sesión de `dashboard.routes`.
  app.use(
    '/d/venues/:venueId/online-ordering',
    (req: any, _res, next) => {
      req.authContext = { userId: req.headers['x-test-staff'], venueId: req.headers['x-test-venue'], role: 'CASHIER' }
      next()
    },
    dashboardRouter,
  )
  // La tienda pública: el negocio lo resuelve el slug de la URL (aquí, la cabecera puede cambiarlo por otra sucursal).
  app.use('/v/:venueSlug', (req: any, _res, next) => {
    req.publicVenue = { id: req.header('x-test-public-venue') ?? m.venueId, slug: req.params.venueSlug }
    next()
  })
  app.get('/v/:venueSlug/orders/:trackingToken', ctrl.getOrder)
  app.post('/v/:venueSlug/orders/:trackingToken/cancel', ctrl.postCancel)
  app.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode ?? 500).json({ code: err.code, error: err.message }))

  type Puerta = 'm' | 't' | 'd'
  const RUTA: Record<Puerta, string> = { m: 'online-orders', t: 'online-orders', d: 'online-ordering' }
  /** Cancelar por la ruta real de la caja (POS o TPV) o del panel, a nombre de `staffId`. */
  const cancelarPor = (puerta: Puerta, guardadoId: string, staffId: string) =>
    request(app)
      .post(`/${puerta}/venues/${m.venueId}/${RUTA[puerta]}/guardados/${guardadoId}/cancel`)
      .set('x-test-staff', staffId)
      .set('x-test-venue', m.venueId)
      .send({})
  const seguir = (token: string, venue?: string) => {
    const r = request(app).get(`/v/tienda/orders/${token}`)
    return venue ? r.set('x-test-public-venue', venue) : r
  }
  const cancelarComoClienta = (token: string, venue?: string) => {
    const r = request(app).post(`/v/tienda/orders/${token}/cancel`)
    return venue ? r.set('x-test-public-venue', venue) : r
  }
  const fila = (id: string) => prisma.onlineOrderGuardado.findUniqueOrThrow({ where: { id } })
  const bitacora = (id: string) =>
    prisma.activityLog.findMany({
      where: { venueId: m.venueId, entity: 'OnlineOrderGuardado', entityId: id, action: { startsWith: 'ONLINE_ORDER_CANCELLED' } },
      select: { action: true, staffId: true, data: true },
      take: 10,
    })

  it('caja cancela y repetir devuelve CANCELADO: una sola escritura y una sola bitácora, a nombre de quien tocó', async () => {
    const g = await guardado()
    const r1 = await cancelarPor('m', g.id, m.cajeraA)
    expect(r1.status).toBe(200)
    expect(r1.body).toEqual({ success: true, data: { outcome: 'CANCELADO' } })
    const antes = await fila(g.id)
    expect(antes).toMatchObject({ status: 'CANCELADO', orderId: null, llegoAt: null })
    expect(antes.cerradoAt).not.toBeNull()

    const r2 = await cancelarPor('t', g.id, m.cajeraB)
    expect(r2.body).toEqual({ success: true, data: { outcome: 'CANCELADO' } })
    expect((await fila(g.id)).cerradoAt).toEqual(antes.cerradoAt)
    expect(await bitacora(g.id)).toEqual([
      { action: 'ONLINE_ORDER_CANCELLED_BY_STAFF', staffId: m.cajeraA, data: { folio: g.folio, por: 'CAJA' } },
    ])
  })

  it('bitácora con quién canceló, por cada puerta con su permiso: POS, TPV y panel (personal) y la clienta (sin persona)', async () => {
    const [pos, tpv, panel, tienda] = [await guardado(), await guardado(), await guardado(), await guardado()]
    expect((await cancelarPor('m', pos.id, m.cajeraA)).body.data).toEqual({ outcome: 'CANCELADO' })
    expect((await cancelarPor('t', tpv.id, m.cajeraB)).body.data).toEqual({ outcome: 'CANCELADO' })
    expect((await cancelarPor('d', panel.id, m.cajeraA)).body.data).toEqual({ outcome: 'CANCELADO' })
    expect((await cancelarComoClienta(tienda.trackingToken)).status).toBe(200)

    expect(await bitacora(pos.id)).toEqual([
      { action: 'ONLINE_ORDER_CANCELLED_BY_STAFF', staffId: m.cajeraA, data: { folio: pos.folio, por: 'CAJA' } },
    ])
    expect(await bitacora(tpv.id)).toEqual([
      { action: 'ONLINE_ORDER_CANCELLED_BY_STAFF', staffId: m.cajeraB, data: { folio: tpv.folio, por: 'CAJA' } },
    ])
    expect(await bitacora(panel.id)).toEqual([
      { action: 'ONLINE_ORDER_CANCELLED_BY_STAFF', staffId: m.cajeraA, data: { folio: panel.folio, por: 'PANEL' } },
    ])
    expect(await bitacora(tienda.id)).toEqual([
      { action: 'ONLINE_ORDER_CANCELLED_BY_CUSTOMER', staffId: null, data: { folio: tienda.folio, por: 'CLIENTA' } },
    ])
  })

  it('sin «orders:cancel-unpaid» ⇒ 403 en el POS, la TPV y el panel, y el guardado sigue esperando sin bitácora', async () => {
    const g = await guardado()
    for (const puerta of ['m', 't', 'd'] as const) {
      const r = await cancelarPor(puerta, g.id, m.soloCobra)
      expect({ puerta, status: r.status }).toEqual({ puerta, status: 403 })
    }
    expect(await fila(g.id)).toMatchObject({ status: 'GUARDADO', cerradoAt: null })
    expect(await bitacora(g.id)).toEqual([])
  })

  it('la clienta cancela por POST /orders/:token/cancel con un token de guardado; el seguimiento lo dice; repetir no escribe otra vez', async () => {
    const g = await guardado()
    const r = await cancelarComoClienta(g.trackingToken)
    expect(r.status).toBe(200)
    expect(r.body).toEqual({
      success: true,
      data: {
        guardado: {
          folio: g.folio,
          status: 'CANCELADO',
          valeHasta: g.valeHasta.toISOString(),
          abrimos: null,
          total: '200.00',
          lines: [{ name: 'Flautas', quantity: 2, note: null, modifiers: [] }],
          venueTimezone: 'America/Mexico_City',
        },
      },
    })
    expect(await fila(g.id)).toMatchObject({ status: 'CANCELADO_POR_CLIENTA' })
    expect((await seguir(g.trackingToken)).body.data.guardado.status).toBe('CANCELADO')

    expect((await cancelarComoClienta(g.trackingToken)).body.data.guardado.status).toBe('CANCELADO')
    // La caja que llega tarde ve lo que pasó, sin escribir.
    expect((await cancelarPor('m', g.id, m.cajeraA)).body.data).toEqual({ outcome: 'CANCELADO_POR_CLIENTA' })
    expect(await bitacora(g.id)).toHaveLength(1)
  })

  it('seguimiento de un vencido dice VENCIDO sin que nadie lo marque; cancelarlo devuelve VENCIDO (200, ningún 409 nuevo) sin escribir', async () => {
    const g = await guardado({ valeHasta: new Date(Date.now() - 60_000) })
    const r = await seguir(g.trackingToken)
    expect(r.status).toBe(200)
    expect(r.body.data.guardado).toMatchObject({ folio: g.folio, status: 'VENCIDO' })
    expect((await cancelarPor('m', g.id, m.cajeraA)).body.data).toEqual({ outcome: 'VENCIDO' })
    const clienta = await cancelarComoClienta(g.trackingToken)
    expect(clienta.status).toBe(200)
    expect(clienta.body.data.guardado.status).toBe('VENCIDO')
    expect(await fila(g.id)).toMatchObject({ status: 'GUARDADO', cerradoAt: null })
    expect(await bitacora(g.id)).toEqual([])
  })

  it('cancelar después de ya llegó cancela el folio como hoy (mismo token); la caja recibe YA_LLEGO sin escribir', async () => {
    const g = await guardado()
    const llego = await convertir(g.id)
    expect(llego).toMatchObject({ outcome: 'OK' })
    expect((await cancelarPor('m', g.id, m.cajeraA)).body.data).toEqual({ outcome: 'YA_LLEGO' })

    const r = await cancelarComoClienta(g.trackingToken)
    expect(r.status).toBe(200)
    expect(r.body).toEqual({ success: true, data: { status: 'CANCELLED_BY_CUSTOMER' } })
    expect(await prisma.onlineOrder.findUniqueOrThrow({ where: { trackingToken: g.trackingToken } })).toMatchObject({
      status: 'CANCELLED_BY_CUSTOMER',
      orderId: llego.orderId,
    })
    expect(await fila(g.id)).toMatchObject({ status: 'LLEGO', cerradoAt: null })
    expect(await bitacora(g.id)).toEqual([])
  })

  it('GET /orders/:token mientras ya llegó confirma: la primera lectura no vio cuenta, la caja convierte, y responde la cuenta (nunca 404)', async () => {
    const g = await guardado()
    let convertido: Awaited<ReturnType<typeof convertir>> | undefined
    mockGancho.trasLeerLaCuenta = async () => {
      convertido = await convertir(g.id)
    }
    const r = await seguir(g.trackingToken)
    expect(convertido).toMatchObject({ outcome: 'OK' })
    expect(r.status).toBe(200)
    expect(r.body.data).toMatchObject({ orderNumber: g.folio, status: 'PENDING_ACCEPTANCE' })
    expect(r.body.data.venueId).toBeUndefined()
    expect(r.body.data.guardado).toBeUndefined()
  })

  it('POST cancel con barrera: la búsqueda de la cuenta no la vio, la conversión confirma y entonces el cancelador toma la fila: cancela el folio de hoy con el mismo token', async () => {
    const g = await guardado()
    const [llego, r] = await cruce(
      () => convertir(g.id),
      () => cancelarComoClienta(g.trackingToken).then(x => x),
      /pg_advisory_xact_lock/,
    )
    expect(llego).toMatchObject({ outcome: 'OK' })
    expect(r.status).toBe(200)
    expect(r.body).toEqual({ success: true, data: { status: 'CANCELLED_BY_CUSTOMER' } })
    expect(await fila(g.id)).toMatchObject({ status: 'LLEGO', cerradoAt: null })
    expect(await prisma.onlineOrder.findUniqueOrThrow({ where: { trackingToken: g.trackingToken } })).toMatchObject({
      status: 'CANCELLED_BY_CUSTOMER',
    })
    expect(await bitacora(g.id)).toEqual([])
  })

  it('cancelar contra «Ya llegó», cancelar primero: «Ya llegó» espera la misma llave y contesta CANCELADO sin escribir', async () => {
    const g = await guardado()
    const [cancelado, r] = await cruce(
      () => cancelarGuardado({ venueId: m.venueId, guardadoId: g.id, por: 'CAJA', staffId: m.cajeraA }),
      () => convertir(g.id),
      /pg_advisory_xact_lock/,
    )
    expect(cancelado).toEqual({ outcome: 'CANCELADO' })
    expect(r).toEqual({ outcome: 'CANCELADO', folio: g.folio })
    await m.sinEscribir(g, 'CANCELADO')
  })

  it('el seguimiento de un borrador de tarjeta sin cuenta sigue igual (el de hoy, sin venueId)', async () => {
    const proveedor = await prisma.paymentProvider.upsert({
      where: { code: 'STRIPE_CONNECT' },
      update: {},
      create: { code: 'STRIPE_CONNECT', name: 'Stripe Connect', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
    })
    const comercio = await prisma.ecommerceMerchant.create({
      data: {
        venueId: m.venueId,
        businessName: `seguimiento-${m.RUN}`,
        contactEmail: `seguimiento-${m.RUN}@example.test`,
        publicKey: cuid(),
        secretKeyHash: cuid(),
        providerId: proveedor.id,
        providerCredentials: { connectAccountId: 'acct_test' },
      },
    })
    const token = cuid()
    try {
      await prisma.onlineOrderCharge.create({
        data: {
          venueId: m.venueId,
          ecommerceMerchantId: comercio.id,
          idempotencyKey: cuid(),
          trackingToken: token,
          customerPhone: '+525555000000',
          request: { quote: { lines: [{ productName: 'Flautas', quantity: 1, note: null, modifiers: [] }] } },
          requestHash: cuid(),
          checkoutExpiresAt: new Date(Date.now() + 30 * 60_000),
          platformFeeBps: 0,
          applicationFeeCents: 0,
          amount: 100,
          merchantSnapshot: { connectAccountId: 'acct_test', sandboxMode: true, providerCode: 'STRIPE_CONNECT' },
        },
      })
      const hoy = await getTrackingByToken(token)
      expect(hoy).toMatchObject({ status: 'AWAITING_PAYMENT', venueId: m.venueId })
      const r = await seguir(token)
      expect(r.status).toBe(200)
      // Lo de hoy tal cual, sin el venueId interno (JSON quita lo `undefined`).
      expect(r.body).toEqual({ success: true, data: JSON.parse(JSON.stringify({ ...hoy, venueId: undefined })) })
    } finally {
      await prisma.onlineOrderCharge.deleteMany({ where: { trackingToken: token } })
      await prisma.ecommerceMerchant.deleteMany({ where: { id: comercio.id } })
    }
  })

  it('token de otra sucursal: 404 al seguir y al cancelar, y el guardado sigue esperando', async () => {
    const g = await guardado()
    const r = await seguir(g.trackingToken, OTRA_SUCURSAL)
    expect(r.status).toBe(404)
    expect(r.body).toEqual({ success: false, code: 'ORDER_NOT_FOUND', error: 'No encontramos ese pedido.' })
    const c = await cancelarComoClienta(g.trackingToken, OTRA_SUCURSAL)
    expect(c.status).toBe(404)
    expect(c.body.code).toBe('ORDER_NOT_FOUND')
    // Por la caja: el guardado de otra sucursal tampoco existe (404 GUARDADO_NOT_FOUND).
    await expect(cancelarGuardado({ venueId: OTRA_SUCURSAL, guardadoId: g.id, por: 'CAJA', staffId: m.cajeraA })).rejects.toMatchObject({
      statusCode: 404,
      code: 'GUARDADO_NOT_FOUND',
    })
    expect(await fila(g.id)).toMatchObject({ status: 'GUARDADO', cerradoAt: null })
  })

  describe('hz:be9ff982:D1 · pagado con tarjeta, se prepara cuando llegue', () => {
    type Pedido = NonNullable<Parameters<typeof pagadoEnEspera>[2]>
    let comercio = { comercioId: '', proveedorId: '' }
    let ella = ''
    const enUnaHora = new Date(Date.now() + 3_600_000)
    const haceUnMinuto = new Date(Date.now() - 60_000)
    const ahora = new Date()

    beforeAll(async () => {
      comercio = await comercioDePrueba(m.venueId, `ITEST_SEGUIMIENTO_${m.RUN}`)
      ella = (await m.clienta()).id
    })
    // Antes que la limpieza del mundo: la devolución cuelga del cargo, y el cargo del comercio.
    afterAll(async () => {
      if (!comercio.comercioId) return
      const { comercioId, proveedorId } = comercio
      await prisma.onlineOrderCardRefund.deleteMany({ where: { charge: { ecommerceMerchantId: comercioId } } })
      await prisma.onlineOrderCharge.deleteMany({ where: { ecommerceMerchantId: comercioId } })
      await prisma.ecommerceMerchant.deleteMany({ where: { id: comercioId } })
      await prisma.paymentProvider.deleteMany({ where: { id: proveedorId } })
    })

    /** Su pedido pagado al pedirlo, a nombre de ella; con `devolucion`, también la fila de su devolución. */
    const pagado = async (o: Pedido = {}, devolucion?: 'REQUESTED' | 'RECORDED') => {
      const p = await pagadoEnEspera(m, comercio.comercioId, {
        ...o,
        pedido: { pickupDeadlineAt: enUnaHora, ...o.pedido },
        cuenta: { customerId: ella, ...o.cuenta },
      })
      const { trackingToken, charge } = await prisma.onlineOrder.findUniqueOrThrow({
        where: { orderId: p.orderId },
        select: { trackingToken: true, charge: { select: { id: true } } },
      })
      if (devolucion)
        await prisma.onlineOrderCardRefund.create({
          data: {
            venueId: m.venueId,
            chargeId: charge!.id,
            key: cuid(),
            amountCents: 20_000,
            reason: 'CUSTOMER_REQUEST',
            staffId: m.cajeraA,
            requestHash: cuid(),
            status: devolucion,
          },
        })
      return { ...p, token: trackingToken }
    }
    /** Lo que ella lee en la página de su pedido y en «Mi cuenta», tal como sale por la red. */
    const lee = async (p: { token: string }) => {
      const r = await seguir(p.token)
      expect(r.status).toBe(200)
      const { items } = JSON.parse(JSON.stringify(await listarMisPedidos(m.venueId, ella, {})))
      return { seguimiento: r.body.data, miCuenta: items.find((x: any) => x.trackingToken === p.token) }
    }
    /** El estado interno y «no se completó tu pago» nunca salen de aquí. */
    const nadaCrudo = (v: unknown) => expect(JSON.stringify(v)).not.toMatch(/AWAITING_ARRIVAL|PAYMENT_NOT_COMPLETED/)

    type Caso = {
      pedido: Pedido
      devolucion?: 'REQUESTED' | 'RECORDED'
      status?: string
      cardStatus?: string
      alLlegar?: { pagado: boolean; valeHasta: string; vencido: boolean }
      /** El nuestro ya no dice «todavía no se prepara», aunque uno de salida en ese mismo estado sí. */
      enEspera?: true
      enEsperaDeSalida?: true
      refund?: { status: string; medio: string }
    }
    const DEVUELTO = { status: 'COMPLETED', paidAmount: 200, paymentStatus: 'REFUNDED' } as const
    const CASOS: Array<[string, Caso]> = [
      [
        'en espera: pagado, con su hora',
        {
          pedido: {},
          alLlegar: { pagado: true, valeHasta: enUnaHora.toISOString(), vencido: false },
          enEspera: true,
          enEsperaDeSalida: true,
        },
      ],
      [
        'vencido: ya no dice que se prepara cuando llegue',
        {
          pedido: { pedido: { pickupDeadlineAt: haceUnMinuto } },
          alLlegar: { pagado: true, valeHasta: haceUnMinuto.toISOString(), vencido: true },
          enEsperaDeSalida: true,
        },
      ],
      [
        'cobrándose (CAPTURING): «Confirmando tu pago…», nunca un pago fallido',
        {
          pedido: { cargo: 'CAPTURING' },
          cardStatus: 'CONFIRMING',
          alLlegar: { pagado: false, valeHasta: enUnaHora.toISOString(), vencido: false },
        },
      ],
      [
        'cobrándose cuando ya pasó su hora: dice las dos cosas',
        {
          pedido: { cargo: 'CAPTURING', pedido: { pickupDeadlineAt: haceUnMinuto } },
          cardStatus: 'CONFIRMING',
          alLlegar: { pagado: false, valeHasta: haceUnMinuto.toISOString(), vencido: true },
        },
      ],
      [
        'su devolución va en camino',
        {
          pedido: { pedido: { refundRequestedAt: ahora } },
          devolucion: 'REQUESTED',
          alLlegar: { pagado: true, valeHasta: enUnaHora.toISOString(), vencido: false },
          enEsperaDeSalida: true,
          refund: { status: 'PENDING', medio: 'TARJETA' },
        },
      ],
      [
        'devuelto: ya cerrado, sin nada que esperar',
        {
          pedido: { pedido: { status: 'COMPLETED', completedAt: ahora, refundRequestedAt: ahora, refundedAt: ahora }, cuenta: DEVUELTO },
          devolucion: 'RECORDED',
          status: 'COMPLETED',
          refund: { status: 'DONE', medio: 'TARJETA' },
        },
      ],
    ]
    const espera = (c: Caso, p: { folio: string; token: string }, deSalida: boolean) => {
      const { cardStatus = 'CAPTURED', status = 'ACCEPTED', refund } = c
      const paid = cardStatus === 'CAPTURED' && status !== 'COMPLETED'
      const enEspera = deSalida ? c.enEsperaDeSalida : c.enEspera
      const suyo = {
        ...(!deSalida && c.alLlegar ? { alLlegar: c.alLlegar } : {}),
        ...(enEspera ? { enEspera } : {}),
      }
      return {
        seguimiento: { orderNumber: p.folio, status, cardStatus, paid, canCancel: false, ...(refund ? { refund } : {}), ...suyo },
        miCuenta: {
          folio: p.folio,
          estado: status,
          pagado: paid || status === 'COMPLETED',
          tarjeta: cardStatus === 'CAPTURED' ? 'COBRADA' : 'APARTADA',
          refund: refund ?? null,
          ...suyo,
        },
      }
    }
    /** Lo que no dice también se comprueba. */
    const callados = (v: { seguimiento: object; miCuenta: object }, e: ReturnType<typeof espera>) => {
      for (const donde of ['seguimiento', 'miCuenta'] as const)
        for (const campo of ['alLlegar', 'enEspera']) if (!(campo in e[donde])) expect(v[donde]).not.toHaveProperty(campo)
    }

    it.each(CASOS)('%s', async (_caso, c) => {
      const p = await pagado(c.pedido, c.devolucion)
      const v = await lee(p)
      const e = espera(c, p, false)
      expect(v).toMatchObject(e)
      callados(v, e)
      nadaCrudo(v)
    })

    it.each(CASOS)('uno de salida de una clase, igual que siempre · %s', async (_caso, c) => {
      const p = await pagado({ ...c.pedido, pedido: { ...c.pedido.pedido, salidaDeReservaId: `r-itest-${cuid()}` } }, c.devolucion)
      const v = await lee(p)
      const e = espera(c, p, true)
      expect(v).toMatchObject(e)
      callados(v, e)
      nadaCrudo(v)
    })

    it('tras «Ya llegó» y tras «Ya se entregó» (la recogió y nadie lo marcó): sin alLlegar ni enEspera, lo de hoy', async () => {
      const llego = await pagado()
      await expect(yaLlegoPagado({ venueId: m.venueId, orderId: llego.orderId, staffId: m.cajeraA })).resolves.toMatchObject({
        outcome: 'OK',
      })
      const seFue = await pagado({ pedido: { pickupDeadlineAt: haceUnMinuto, noArrivalAt: haceUnMinuto } })
      await expect(entregadoSinLlegada({ venueId: m.venueId, orderId: seFue.orderId, staffId: m.cajeraA })).resolves.toMatchObject({
        outcome: 'OK',
      })
      for (const [p, status] of [
        [llego, 'ACCEPTED'],
        [seFue, 'COMPLETED'],
      ] as const) {
        const v = await lee(p)
        expect(v).toMatchObject({
          seguimiento: { orderNumber: p.folio, status, cardStatus: 'CAPTURED', paid: true, canCancel: false, refundedAt: null },
          miCuenta: { folio: p.folio, estado: status, pagado: true, tarjeta: 'COBRADA', refundedAt: null },
        })
        for (const x of [v.seguimiento, v.miCuenta]) for (const campo of ['alLlegar', 'enEspera']) expect(x).not.toHaveProperty(campo)
        nadaCrudo(v)
      }
    })

    it('repetir el pedido con su misma llave: el folio ya pagado que espera nunca contesta su estado interno', async () => {
      // Con una caja prendida y sin horario: abierta a la hora que corra la prueba.
      await prisma.onlineOrderingSettings.update({
        where: { venueId: m.venueId },
        data: { lastToPayPollAt: new Date(), hours: Prisma.DbNull },
      })
      const idempotencyKey = `seguimiento-repite-${m.RUN}`.padEnd(40, 'x')
      const pedir = () =>
        createOnlineOrder(
          {
            venueId: m.venueId,
            idempotencyKey,
            items: [{ productId: m.productoP, quantity: 2 }],
            paymentMode: 'PAY_AT_PICKUP',
            expectedTotal: '200.00',
            customer: { name: 'Clienta ITEST' },
            customerId: null,
            verifiedPhone: null,
          },
          { assertCanCreate: async () => {} },
        )
      const nuevo = await pedir()
      expect(nuevo).toMatchObject({ status: 'PENDING_ACCEPTANCE', replay: false })
      const queda = (data: object) => prisma.onlineOrder.update({ where: { trackingToken: nuevo.trackingToken }, data })
      const repetido = { ...nuevo, status: 'ACCEPTED', replay: true }
      await queda({ status: 'AWAITING_ARRIVAL', salidaDeReservaId: 'r-itest-repite' })
      expect(await pedir()).toEqual(repetido)
      await queda({ salidaDeReservaId: null, pickupDeadlineAt: enUnaHora })
      expect(await pedir()).toEqual({ ...repetido, alLlegar: { pagado: false, valeHasta: enUnaHora.toISOString(), vencido: false } })
      await queda({ status: 'PENDING_ACCEPTANCE' })
      expect(await pedir()).toEqual({ ...nuevo, replay: true })
    })
  })
})
