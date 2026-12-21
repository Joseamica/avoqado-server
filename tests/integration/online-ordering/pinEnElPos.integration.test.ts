// tests/integration/online-ordering/pinEnElPos.integration.test.ts
/**
 * Integration (REAL DB) — Permisos como Square 4e-1 (hz:1c2e2347:D7): las cinco acciones de pedidos en línea que ya existían con PIN en la
 * TPV (4d-2), ahora por las rutas del POS (`/mobile/venues/:venueId/online-orders/...`): «Listo», «Entregado», «Cancelar folio»,
 * «Ya llegó» y «Cancelar pedido» (guardado). Una persona sin el permiso de la acción manda el PIN de un gerente atado a ESE folio y ESA
 * acción; sin PIN, o con un PIN de otra acción, el 403 de siempre. Montado como `alLlegar.yaLlego.caja.integration.test.ts`.
 */
import { randomUUID } from 'node:crypto'
import express from 'express'
import request from 'supertest'
import prisma from '@/utils/prismaClient'
import { payCashOrder } from '@/services/mobile/order.mobile.service'
import { listFolios } from '@/services/online-ordering/folios.service'
import { llaveDeFolio, llaveDeGuardado, llaveDeYaLlego } from '@/services/online-ordering/llavesDeAutorizacion'
import mobileRouter from '@/routes/mobile/onlineOrders.mobile.routes'
import { mundoYaLlego } from './alLlegar.mundo'

// La sesión (el JWT) la dan las cabeceras de la prueba; el puesto, el permiso y la sucursal se resuelven de verdad en la base.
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
// La bitácora sin `tx` (el acceso negado de `checkPermission`) se escribe sin esperarla: aquí no llega tarde a la limpieza.
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))

jest.setTimeout(120_000)

describe('Permisos 4e-1 · el PIN del gerente en las rutas del POS para pedidos en línea (integration, real DB)', () => {
  const m = mundoYaLlego({ clave: 'pin4e1' })
  const { guardado, convertir } = m
  let gerenteSV = ''
  let soloCobraSV = ''
  let soloCobraSetId = ''

  const pos = express()
  pos.use(express.json())
  pos.use('/m/venues/:venueId/online-orders', mobileRouter)
  pos.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode ?? 500).json({ code: err.code, error: err.message }))

  /** POST a una ruta del POS con la sesión de `staffId` en la sucursal de la prueba. */
  const post = (ruta: string, staffId: string, body: Record<string, unknown>) =>
    request(pos).post(`/m/venues/${m.venueId}/online-orders/${ruta}`).set('x-test-staff', staffId).set('x-test-venue', m.venueId).send(body)

  beforeAll(async () => {
    const gerente = await prisma.staff.create({
      data: { email: `itest-pin4e1-gerente-${m.RUN}@test.com`, firstName: 'Gerente', lastName: 'ITEST', active: true },
    })
    m.staffIds.push(gerente.id)
    gerenteSV = (await prisma.staffVenue.create({ data: { venueId: m.venueId, staffId: gerente.id, role: 'MANAGER' } })).id
    const sv = await prisma.staffVenue.findFirstOrThrow({
      where: { venueId: m.venueId, staffId: m.soloCobra },
      select: { id: true, permissionSetId: true },
    })
    soloCobraSV = sv.id
    soloCobraSetId = sv.permissionSetId!
    await prisma.venueSettings.upsert({
      where: { venueId: m.venueId },
      create: { venueId: m.venueId, managerPinOverrideEnabled: true },
      update: { managerPinOverrideEnabled: true },
    })
  })

  afterAll(async () => {
    // Sin venueId no se borra nada (la limpieza del negocio la hace el mundo).
    if (m.venueId) await prisma.permissionOverride.deleteMany({ where: { venueId: m.venueId } })
  })

  /** Un PIN que el gerente ya tecleó para `pidio` (por default la persona que sólo cobra), atado a `llave`. */
  async function pin(llave: string, permiso: string, pidio = soloCobraSV): Promise<string> {
    const token = randomUUID()
    await prisma.permissionOverride.create({
      data: {
        venueId: m.venueId,
        token,
        permission: permiso,
        authorizedById: gerenteSV,
        requestedById: pidio,
        operationKey: llave,
        expiresAt: new Date(Date.now() + 60 * 60_000),
      },
    })
    return token
  }
  const delPin = (token: string) =>
    prisma.permissionOverride.findUniqueOrThrow({ where: { token }, select: { consumedAt: true, consumedRoute: true } })
  const bitacoras = (entityId: string, action: string) =>
    prisma.activityLog.findMany({ where: { venueId: m.venueId, entityId, action }, select: { data: true } })
  const enLinea = (orderId: string) =>
    prisma.onlineOrder.findFirstOrThrow({ where: { orderId, venueId: m.venueId }, select: { id: true, status: true, readyAt: true } })

  /** Un folio cobrado en efectivo y aceptado: lo que «Listo» y «Entregado» piden. */
  async function folioCobrado(): Promise<string> {
    const g = await guardado()
    const r = (await convertir(g.id)) as { outcome: string; orderId?: string }
    expect(r.outcome).toBe('OK')
    await payCashOrder(m.venueId, r.orderId!, { amount: 20_000, tip: 0, staffId: m.cajeraA, idempotencyKey: randomUUID() })
    await listFolios({ venueId: m.venueId }) // la caja lee: el folio saldado pasa a «Por entregar»
    expect((await enLinea(r.orderId!)).status).toBe('ACCEPTED')
    return r.orderId!
  }

  it('«Listo» con el PIN atado al folio: marca listo, gasta el PIN con su bitácora, y el reenvío contesta aplicadoAqui sin otra bitácora', async () => {
    const orderId = await folioCobrado()
    const token = await pin(llaveDeFolio('listo', orderId), 'orders:update')

    const r = await post(`${orderId}/ready`, m.soloCobra, { autorizacion: token })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ success: true, data: { status: 'READY' } })
    expect(r.body.data).not.toHaveProperty('aplicadoAqui')
    const fila = await enLinea(orderId)
    expect(fila.status).toBe('READY')
    expect(fila.readyAt).toBeInstanceOf(Date)
    expect(await delPin(token)).toMatchObject({ consumedAt: expect.any(Date), consumedRoute: llaveDeFolio('listo', orderId) })
    expect(await bitacoras(fila.id, 'ONLINE_ORDER_READY')).toEqual([{ data: expect.objectContaining({ autorizadoPor: gerenteSV }) }])

    // Respuesta perdida: el mismo PIN otra vez.
    const otraVez = await post(`${orderId}/ready`, m.soloCobra, { autorizacion: token })
    expect(otraVez.status).toBe(200)
    expect(otraVez.body.data).toMatchObject({ status: 'READY', aplicadoAqui: true })
    expect(await bitacoras(fila.id, 'ONLINE_ORDER_READY')).toHaveLength(1)
  })

  it('el PIN de «Listo» usado en «Cancelar»: 403 AUTORIZACION_NO_SIRVE, nada cambia y el PIN sigue sin gastar', async () => {
    const orderId = await folioCobrado()
    const antes = await enLinea(orderId)
    const token = await pin(llaveDeFolio('listo', orderId), 'orders:update')

    const r = await post(`${orderId}/cancel`, m.soloCobra, { autorizacion: token })
    expect(r.status).toBe(403)
    expect(r.body.code).toBe('AUTORIZACION_NO_SIRVE')
    expect(await enLinea(orderId)).toEqual(antes)
    expect(await delPin(token)).toEqual({ consumedAt: null, consumedRoute: null })
  })

  it('sin autorización y sin permiso: el 403 de siempre en las cinco rutas, sin tocar nada', async () => {
    const orderId = await folioCobrado()
    const antes = await enLinea(orderId)
    const g = await guardado()
    const rutas = [
      `${orderId}/ready`,
      `${orderId}/delivered`,
      `${orderId}/cancel`,
      `guardados/${g.id}/ya-llego`,
      `guardados/${g.id}/cancel`,
    ]
    for (const ruta of rutas) {
      const r = await post(ruta, m.soloCobra, {})
      expect([ruta, r.status]).toEqual([ruta, 403])
      expect(r.body.code).not.toBe('AUTORIZACION_NO_SIRVE')
    }
    expect(await enLinea(orderId)).toEqual(antes)
    await m.sinEscribir(g)
  })

  it('«Entregado» con el PIN atado al folio: completa el pedido con su bitácora', async () => {
    const orderId = await folioCobrado()
    const token = await pin(llaveDeFolio('entregado', orderId), 'orders:update')

    const r = await post(`${orderId}/delivered`, m.soloCobra, { autorizacion: token })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ success: true, data: { status: 'COMPLETED' } })
    const fila = await enLinea(orderId)
    expect(fila.status).toBe('COMPLETED')
    expect(await delPin(token)).toMatchObject({ consumedAt: expect.any(Date) })
    expect(await bitacoras(fila.id, 'ONLINE_ORDER_COLLECTED')).toEqual([{ data: expect.objectContaining({ autorizadoPor: gerenteSV }) }])
  })

  it('«Cancelar folio» con el PIN atado al folio: cancela con su bitácora', async () => {
    const g = await guardado()
    const orderId = ((await convertir(g.id)) as { orderId: string }).orderId
    const token = await pin(llaveDeFolio('cancelar', orderId), 'orders:cancel-unpaid')

    const r = await post(`${orderId}/cancel`, m.soloCobra, { autorizacion: token })
    expect(r.status).toBe(200)
    const fila = await enLinea(orderId)
    expect(fila.status).toBe('CANCELLED_BY_STAFF')
    expect(await delPin(token)).toMatchObject({ consumedAt: expect.any(Date), consumedRoute: llaveDeFolio('cancelar', orderId) })
    expect(await bitacoras(fila.id, 'ONLINE_ORDER_CANCELLED_BY_STAFF')).toEqual([
      { data: expect.objectContaining({ autorizadoPor: gerenteSV }) },
    ])
  })

  it('«Ya llegó» con el PIN atado al guardado, su total y sus beneficios: nace la cuenta y la caja sabe que esta persona sí puede cobrar', async () => {
    const g = await guardado()
    const llave = llaveDeYaLlego(g.id)
    const token = await pin(llave, 'orders:update')

    const r = await post(`guardados/${g.id}/ya-llego`, m.soloCobra, { autorizacion: token })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ success: true, data: { outcome: 'OK', puedeCobrar: true } })
    expect(await prisma.order.count({ where: { venueId: m.venueId, externalId: `guardado:${g.id}` } })).toBe(1)
    expect(await delPin(token)).toMatchObject({ consumedAt: expect.any(Date), consumedRoute: llave })
    expect(await bitacoras(g.id, 'ONLINE_ORDER_ARRIVED')).toEqual([{ data: expect.objectContaining({ autorizadoPor: gerenteSV }) }])
  })

  it('«Cancelar pedido» (guardado) con el PIN atado al guardado: cancela con su bitácora', async () => {
    const g = await guardado()
    const token = await pin(llaveDeGuardado(g.id), 'orders:cancel-unpaid')

    const r = await post(`guardados/${g.id}/cancel`, m.soloCobra, { autorizacion: token })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ success: true, data: { outcome: 'CANCELADO' } })
    expect((await prisma.onlineOrderGuardado.findUniqueOrThrow({ where: { id: g.id } })).status).toBe('CANCELADO')
    expect(await delPin(token)).toMatchObject({ consumedAt: expect.any(Date), consumedRoute: llaveDeGuardado(g.id) })
    expect(await bitacoras(g.id, 'ONLINE_ORDER_CANCELLED_BY_STAFF')).toEqual([
      { data: expect.objectContaining({ autorizadoPor: gerenteSV }) },
    ])
  })

  it('la sesión quitada de la sucursal entre el PIN y el envío: el 403 de siempre y el PIN sin gastar', async () => {
    const orderId = await folioCobrado()
    const antes = await enLinea(orderId)
    const s = await prisma.staff.create({
      data: { email: `itest-pin4e1-quitada-${m.RUN}@test.com`, firstName: 'Quitada', lastName: 'ITEST', active: true },
    })
    m.staffIds.push(s.id)
    const sv = await prisma.staffVenue.create({
      data: { venueId: m.venueId, staffId: s.id, role: 'CASHIER', permissionSetId: soloCobraSetId },
    })
    const token = await pin(llaveDeFolio('listo', orderId), 'orders:update', sv.id)
    await prisma.staffVenue.update({ where: { id: sv.id }, data: { active: false } })

    const r = await post(`${orderId}/ready`, s.id, { autorizacion: token })
    expect(r.status).toBe(403)
    expect(r.body.code).not.toBe('AUTORIZACION_NO_SIRVE')
    expect(await enLinea(orderId)).toEqual(antes)
    expect(await delPin(token)).toEqual({ consumedAt: null, consumedRoute: null })
  })
})
