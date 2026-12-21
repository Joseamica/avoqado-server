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
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { logAction } from '@/services/dashboard/activity-log.service'
import { payCashOrder } from '@/services/mobile/order.mobile.service'
import { StripeConnectProvider } from '@/services/payments/providers/stripe-connect.provider'
import { confirmCardAuthorization } from '@/services/online-ordering/card/confirm.service'
import { createCardOnlineDraft } from '@/services/online-ordering/card/draft.service'
import { listFolios } from '@/services/online-ordering/folios.service'
import { llaveDeFolio, llaveDeGuardado, llaveDeYaLlego } from '@/services/online-ordering/llavesDeAutorizacion'
import { clearPublicMenuCache } from '@/services/online-ordering/menu.service'
import { createOnlineOrder } from '@/services/online-ordering/order.service'
import { __resetPresenceDebounceForTests, touchInboxPoll } from '@/services/online-ordering/presence.service'
import { updateSettings } from '@/services/online-ordering/settings.service'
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

const pos = express()
pos.use(express.json())
pos.use('/m/venues/:venueId/online-orders', mobileRouter)
pos.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode ?? 500).json({ code: err.code, error: err.message }))

/** Las bitácoras de `action` que salieron por `logAction` (después del commit) para `entityId`. */
const bitacorasDespues = (entityId: string, action: string) =>
  jest.mocked(logAction).mock.calls.filter(([p]) => p.action === action && p.entityId === entityId)

describe('Permisos 4e-1 · el PIN del gerente en las rutas del POS para pedidos en línea (integration, real DB)', () => {
  const m = mundoYaLlego({ clave: 'pin4e1' })
  const { guardado, convertir } = m
  let gerenteSV = ''
  let soloCobraSV = ''
  let soloCobraSetId = ''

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

  it('«Aceptar» un folio ya cobrado con el PIN atado: pasa a «Por entregar», gasta el PIN con su bitácora y el reenvío contesta aplicadoAqui', async () => {
    const g = await guardado()
    const r = (await convertir(g.id)) as { outcome: string; orderId?: string }
    expect(r.outcome).toBe('OK')
    const orderId = r.orderId!
    await payCashOrder(m.venueId, orderId, { amount: 20_000, tip: 0, staffId: m.cajeraA, idempotencyKey: randomUUID() })
    expect((await enLinea(orderId)).status).toBe('PENDING_ACCEPTANCE') // nadie lo ha leído: sigue sin pasar a «Por entregar»
    const llave = llaveDeFolio('aceptar', orderId)
    const token = await pin(llave, 'orders:update')

    const res = await post(`${orderId}/accept`, m.soloCobra, { autorizacion: token })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ success: true, data: { status: 'ACCEPTED' } })
    const fila = await enLinea(orderId)
    expect(fila.status).toBe('ACCEPTED')
    expect(await delPin(token)).toMatchObject({ consumedAt: expect.any(Date), consumedRoute: llave })
    expect(await bitacoras(fila.id, 'ONLINE_ORDER_ACCEPTED')).toEqual([
      { data: expect.objectContaining({ autorizadoPor: gerenteSV, estimatedMinutes: expect.any(Number) }) },
    ])
    expect(bitacorasDespues(fila.id, 'ONLINE_ORDER_ACCEPTED')).toHaveLength(0)

    const otraVez = await post(`${orderId}/accept`, m.soloCobra, { autorizacion: token })
    expect(otraVez.status).toBe(200)
    expect(otraVez.body.data).toMatchObject({ status: 'ACCEPTED', aplicadoAqui: true })
    expect(await bitacoras(fila.id, 'ONLINE_ORDER_ACCEPTED')).toHaveLength(1)

    // La comanda sin autorización: lo de hoy, con su excepción (el folio está pagado y esta persona puede cobrar).
    const claim = await request(pos)
      .post(`/m/venues/${m.venueId}/online-orders/${orderId}/print/claim`)
      .set('x-test-staff', m.soloCobra)
      .set('x-test-venue', m.venueId)
      .set('x-device-id', 'pos-itest-1')
      .send({})
    expect(claim.status).toBe(200)
  })

  it('«Ya llegó» con el total aceptado y los beneficios que se quitan: el PIN de esa llave pasa; el de la llave sin tope ni beneficios, 403 sin tocar nada', async () => {
    const g = await guardado()
    const cuerpo = { totalAceptado: '200.00', quitarBeneficios: ['CUPON'] }
    const sinTope = await pin(llaveDeYaLlego(g.id), 'orders:update')

    const r = await post(`guardados/${g.id}/ya-llego`, m.soloCobra, { ...cuerpo, autorizacion: sinTope })
    expect(r.status).toBe(403)
    expect(r.body.code).toBe('AUTORIZACION_NO_SIRVE')
    await m.sinEscribir(g)
    expect(await delPin(sinTope)).toEqual({ consumedAt: null, consumedRoute: null })

    const conTope = await pin(llaveDeYaLlego(g.id, cuerpo.totalAceptado, ['CUPON']), 'orders:update')
    const ok = await post(`guardados/${g.id}/ya-llego`, m.soloCobra, { ...cuerpo, autorizacion: conTope })
    expect(ok.status).toBe(200)
    expect(ok.body.success).toBe(true)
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

describe('Permisos 4e-1 · «Aceptar» y «Rechazar» con el PIN del gerente en el POS (integration, real DB)', () => {
  const RUN = Date.now()
  const MIN = 60_000
  const SLUG = `itest-pin4e1-acepta-${RUN}`
  let orgId: string | undefined
  let venueId = ''
  let otraSucursal = ''
  let productId = ''
  let customerId = ''
  const staffIds: string[] = []
  let gerenteSV = ''
  let gerente = ''
  let soloCobra = ''
  let soloCobraSV = ''
  let seq = 0
  let phoneSeq = 0
  const nextKey = () => `pin4e1-${RUN}-${++seq}-`.padEnd(40, 'x')
  const nextPhone = () => `+5255${40_000_000 + (((RUN % 100_000) * 100 + ++phoneSeq) % 60_000_000)}`
  const PUEDE_CREAR = { assertCanCreate: async () => {} }

  // Stripe simulado como en `card.integration.test.ts`: la misma clave devuelve la misma sesión.
  const sessions = new Map<string, { id: string; url: string; expiresAt: Date }>()
  let spy: jest.SpyInstance
  let authSpy: jest.SpyInstance
  let voidSpy: jest.SpyInstance
  let captureSpy: jest.SpyInstance
  let piSeq = 0
  const authorized = (cents = 25_000) => ({
    sessionStatus: 'complete',
    paymentIntentId: `pi_pin4e1_${RUN}_${++piSeq}`,
    piStatus: 'requires_capture',
    amountCapturableCents: cents,
    amountReceivedCents: 0,
    captureBefore: new Date(Date.now() + 7 * 24 * 60 * MIN),
    card: { brand: 'visa', last4: '4242', funding: 'credit' },
    paymentMethodType: 'card',
  })
  const capturedState = (p: { paymentIntentId: string; amountCents: number }) => ({
    sessionStatus: null,
    paymentIntentId: p.paymentIntentId,
    piStatus: 'succeeded',
    amountCapturableCents: 0,
    amountReceivedCents: p.amountCents,
    captureBefore: null,
    card: { brand: 'visa', last4: '4242', funding: 'credit' },
    paymentMethodType: 'card',
  })

  const post = (ruta: string, staffId: string, body: Record<string, unknown>) =>
    request(pos).post(`/m/venues/${venueId}/online-orders/${ruta}`).set('x-test-staff', staffId).set('x-test-venue', venueId).send(body)
  const imprimir = (orderId: string, paso: 'claim' | 'confirm', autorizacion?: string) =>
    request(pos)
      .post(`/m/venues/${venueId}/online-orders/${orderId}/print/${paso}`)
      .set('x-test-staff', soloCobra)
      .set('x-test-venue', venueId)
      .set('x-device-id', 'pos-itest-2')
      .send(autorizacion ? { autorizacion } : {})

  /** Un PIN que el gerente ya tecleó para `pidio` (por default la persona que sólo cobra), atado a `llave`. */
  async function pin(llave: string, o: { pidio?: string; venue?: string; gastado?: true } = {}): Promise<string> {
    const token = randomUUID()
    await prisma.permissionOverride.create({
      data: {
        venueId: o.venue ?? venueId,
        token,
        permission: 'orders:update',
        authorizedById: gerenteSV,
        requestedById: o.pidio ?? soloCobraSV,
        operationKey: llave,
        expiresAt: new Date(Date.now() + 60 * MIN),
        ...(o.gastado ? { consumedAt: new Date(), consumedRoute: llave } : {}),
      },
    })
    return token
  }
  const delPin = (token: string) =>
    prisma.permissionOverride.findUniqueOrThrow({ where: { token }, select: { consumedAt: true, consumedRoute: true } })
  const bitacoras = (entityId: string, action: string) =>
    prisma.activityLog.findMany({ where: { venueId, entityId, action }, select: { data: true } })
  const enLinea = (orderId: string) =>
    prisma.onlineOrder.findFirstOrThrow({
      where: { orderId, venueId },
      select: { id: true, status: true, rejectReason: true, rejectNote: true, acceptedAt: true },
    })

  /** Un pedido de «Mi equipo» para pagar al recoger, esperando que alguien lo acepte. */
  const alRecoger = () => {
    const phone = nextPhone()
    return createOnlineOrder(
      {
        venueId,
        idempotencyKey: nextKey(),
        items: [{ productId, quantity: 1 }],
        paymentMode: 'PAY_AT_PICKUP',
        expectedTotal: '250.00',
        customer: { name: 'Ana ITEST', phone },
        customerId,
        verifiedPhone: phone,
        note: null,
        whatsappConsent: false,
      },
      PUEDE_CREAR,
    )
  }
  /** Un pedido de «Mi equipo» con la tarjeta apartada (borrador → autorización confirmada). */
  const conTarjeta = async () => {
    const key = nextKey()
    await createCardOnlineDraft(
      {
        venueId,
        venueSlug: SLUG,
        idempotencyKey: key,
        items: [{ productId, quantity: 1 }],
        expectedTotal: '250.00',
        customer: { name: 'Ana ITEST', phone: nextPhone(), email: 'ana@test.com' },
        note: null,
        whatsappConsent: false,
      },
      PUEDE_CREAR,
    )
    const c = await prisma.onlineOrderCharge.findUniqueOrThrow({ where: { venueId_idempotencyKey: { venueId, idempotencyKey: key } } })
    authSpy.mockResolvedValueOnce(authorized())
    await expect(confirmCardAuthorization(c.id)).resolves.toBe('CREATED')
    const charge = await prisma.onlineOrderCharge.findUniqueOrThrow({ where: { id: c.id } })
    const oo = await prisma.onlineOrder.findUniqueOrThrow({ where: { id: charge.onlineOrderId! } })
    return { charge, orderId: oo.orderId, onlineOrderId: oo.id }
  }
  const cargo = (id: string) => prisma.onlineOrderCharge.findUniqueOrThrow({ where: { id }, select: { status: true } })

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: 'ITEST PIN 4e1 Org', slug: `${SLUG}-org`, email: `${SLUG}@test.com`, phone: '5550000000' },
    })
    orgId = org.id
    venueId = (
      await prisma.venue.create({
        data: {
          name: 'ITEST PIN 4e1 Aceptar',
          slug: SLUG,
          organizationId: org.id,
          timezone: 'America/Mexico_City',
          address: 'Calle 1',
          city: 'CDMX',
          state: 'CDMX',
          zipCode: '04000',
          phone: '5512345678',
        },
      })
    ).id
    otraSucursal = (
      await prisma.venue.create({
        data: { name: 'ITEST PIN 4e1 Otra', slug: `${SLUG}-otra`, organizationId: org.id, timezone: 'America/Mexico_City' },
      })
    ).id
    await prisma.privacyNoticeVersion.create({ data: { venueId, content: 'Aviso ITEST', contentHash: SLUG } })
    const category = await prisma.menuCategory.create({ data: { venueId, name: 'Platillos', slug: `platillos-${SLUG}` } })
    productId = (
      await prisma.product.create({
        data: { venueId, name: 'Orden grande', sku: `PIN4E1-${RUN}`, price: 250, categoryId: category.id, availableOnline: true },
      })
    ).id
    customerId = (await prisma.customer.create({ data: { venueId, phone: nextPhone(), firstName: 'Ana', provider: 'PHONE' } })).id
    const provider = await prisma.paymentProvider.upsert({
      where: { code: 'STRIPE_CONNECT' },
      update: {},
      create: { code: 'STRIPE_CONNECT', name: 'Stripe Connect', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
    })
    await prisma.ecommerceMerchant.create({
      data: {
        venueId,
        businessName: 'ITEST PIN 4e1',
        contactEmail: `${SLUG}-merchant@test.com`,
        publicKey: `pk_test_pin4e1_${RUN}`,
        secretKeyHash: `itest-hash-pin4e1-${RUN}`,
        providerId: provider.id,
        providerCredentials: { connectAccountId: 'acct_itest_pin4e1' },
        chargesEnabled: true,
        platformFeeBps: 100,
        sandboxMode: true,
      },
    })
    await updateSettings(venueId, { enabled: true, minOrderAmount: 0, defaultPrepMinutes: 15 }, null)
    await prisma.onlineOrderingSettings.update({ where: { venueId }, data: { acceptsCardOnline: true } })
    clearPublicMenuCache()

    const persona = async (clave: string, role: 'MANAGER' | 'CASHIER', permissionSetId?: string) => {
      const s = await prisma.staff.create({
        data: { email: `${SLUG}-${clave}@test.com`, firstName: clave, lastName: 'ITEST', active: true },
      })
      staffIds.push(s.id)
      const sv = await prisma.staffVenue.create({ data: { venueId, staffId: s.id, role, ...(permissionSetId ? { permissionSetId } : {}) } })
      return { staffId: s.id, sv: sv.id }
    }
    const g = await persona('gerente', 'MANAGER')
    gerenteSV = g.sv
    gerente = g.staffId
    const soloCobrar = await prisma.permissionSet.create({
      data: { venueId, name: `Solo cobrar ${RUN}`, permissions: ['payments:create', 'orders:read'] },
    })
    const sc = await persona('solo-cobra', 'CASHIER', soloCobrar.id)
    soloCobra = sc.staffId
    soloCobraSV = sc.sv
    await prisma.venueSettings.upsert({
      where: { venueId },
      create: { venueId, managerPinOverrideEnabled: true },
      update: { managerPinOverrideEnabled: true },
    })

    spy = jest.spyOn(StripeConnectProvider.prototype, 'createAuthorizationCheckout')
    authSpy = jest.spyOn(StripeConnectProvider.prototype, 'getAuthorization')
    voidSpy = jest.spyOn(StripeConnectProvider.prototype, 'voidAuthorization')
    captureSpy = jest.spyOn(StripeConnectProvider.prototype, 'capture')
  })

  beforeEach(async () => {
    jest.clearAllMocks()
    spy.mockReset()
    spy.mockImplementation(async (_m: any, p: any) => {
      if (!sessions.has(p.idempotencyKey)) {
        const id = `cs_pin4e1_${RUN}_${sessions.size + 1}`
        sessions.set(p.idempotencyKey, { id, url: `https://checkout.stripe.test/${id}`, expiresAt: p.expiresAt })
      }
      return sessions.get(p.idempotencyKey)!
    })
    authSpy.mockReset()
    voidSpy.mockReset()
    voidSpy.mockImplementation(async (_m: any, p: any) => ({ ...authorized(), paymentIntentId: p.paymentIntentId, piStatus: 'canceled' }))
    captureSpy.mockReset()
    captureSpy.mockImplementation(async (_m: any, p: any) => capturedState(p))
    // Borradores vigentes de otros casos no topan a éste; la tienda con su latido y sin la pausa sola de los casos anteriores.
    await prisma.onlineOrderCharge.updateMany({ where: { venueId }, data: { checkoutExpiresAt: new Date(Date.now() - MIN) } })
    __resetPresenceDebounceForTests()
    await touchInboxPoll(venueId)
    await prisma.onlineOrderingSettings.update({ where: { venueId }, data: { autoPauseResumedAt: new Date() } })
  })

  afterAll(async () => {
    spy?.mockRestore()
    authSpy?.mockRestore()
    voidSpy?.mockRestore()
    captureSpy?.mockRestore()
    // Limpieza acotada: sin venueId NO se borra nada (una limpieza sin filtro vaciaría tablas enteras).
    if (!venueId) return
    const v = { venueId }
    const sucursales = [venueId, otraSucursal].filter(Boolean)
    await prisma.permissionOverride.deleteMany({ where: { venueId: { in: sucursales } } })
    await prisma.idempotencyRequest.deleteMany({ where: { organizationId: `venue:${venueId}` } })
    await prisma.moneyAnomaly.deleteMany({ where: { expectedState: { path: ['venueId'], equals: venueId } } })
    await prisma.activityLog.deleteMany({ where: v })
    await prisma.kdsOrderItem.deleteMany({ where: { kdsOrder: v } })
    await prisma.kdsOrder.deleteMany({ where: v })
    await prisma.paymentEffect.deleteMany({ where: v })
    await prisma.inventoryPosting.deleteMany({ where: v })
    await prisma.venueTransaction.deleteMany({ where: v })
    await prisma.payment.deleteMany({ where: v })
    await prisma.onlineOrderCharge.deleteMany({ where: v })
    await prisma.onlineOrder.deleteMany({ where: v })
    await prisma.order.deleteMany({ where: v })
    await prisma.ecommerceMerchant.deleteMany({ where: v })
    await prisma.product.deleteMany({ where: v })
    await prisma.menuCategory.deleteMany({ where: v })
    await prisma.customer.deleteMany({ where: v })
    await prisma.onlineOrderingSettings.deleteMany({ where: v })
    await prisma.privacyNoticeVersion.deleteMany({ where: v })
    await prisma.venueSettings.deleteMany({ where: v })
    await prisma.staffVenue.deleteMany({ where: { venueId: { in: sucursales } } })
    await prisma.permissionSet.deleteMany({ where: v })
    if (staffIds.length > 0) await prisma.staff.deleteMany({ where: { id: { in: staffIds } } })
    await prisma.venue.deleteMany({ where: { id: { in: sucursales } } })
    if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
  })

  it('«Aceptar» para pagar al recoger con el PIN atado: acepta, gasta el PIN con UNA bitácora en la transacción y el reenvío contesta aplicadoAqui', async () => {
    const p = await alRecoger()
    const llave = llaveDeFolio('aceptar', p.orderId)
    const token = await pin(llave)

    const r = await post(`${p.orderId}/accept`, soloCobra, { estimatedMinutes: 20, autorizacion: token })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ success: true, data: { status: 'ACCEPTED', estimatedReadyAt: expect.any(String) } })
    expect(r.body.data).not.toHaveProperty('aplicadoAqui')
    const fila = await enLinea(p.orderId)
    expect(fila.status).toBe('ACCEPTED')
    expect(await delPin(token)).toMatchObject({ consumedAt: expect.any(Date), consumedRoute: llave })
    expect(await bitacoras(fila.id, 'ONLINE_ORDER_ACCEPTED')).toEqual([
      { data: { orderNumber: p.orderNumber, estimatedMinutes: 20, autorizadoPor: gerenteSV } },
    ])
    expect(bitacorasDespues(fila.id, 'ONLINE_ORDER_ACCEPTED')).toHaveLength(0)

    // Respuesta perdida: el mismo PIN otra vez.
    const otraVez = await post(`${p.orderId}/accept`, soloCobra, { estimatedMinutes: 20, autorizacion: token })
    expect(otraVez.status).toBe(200)
    expect(otraVez.body.data).toMatchObject({ status: 'ACCEPTED', aplicadoAqui: true })
    expect(await bitacoras(fila.id, 'ONLINE_ORDER_ACCEPTED')).toHaveLength(1)
    expect(bitacorasDespues(fila.id, 'ONLINE_ORDER_ACCEPTED')).toHaveLength(0)
  })

  it('el reenvío del PIN de «Aceptar» cuando otro ya lo pasó a «Listo»: 200 con READY y aplicadoAqui (la app lee «ya cambió», nunca «hecho»), una sola bitácora', async () => {
    const p = await alRecoger()
    const llave = llaveDeFolio('aceptar', p.orderId)
    const token = await pin(llave)
    expect((await post(`${p.orderId}/accept`, soloCobra, { autorizacion: token })).status).toBe(200)

    // Alguien con «orders:update» (sin PIN) lo marca «Listo» antes de que llegue el reenvío.
    const listo = await post(`${p.orderId}/ready`, gerente, {})
    expect(listo.status).toBe(200)
    expect((await enLinea(p.orderId)).status).toBe('READY')

    const otraVez = await post(`${p.orderId}/accept`, soloCobra, { autorizacion: token })
    expect(otraVez.status).toBe(200)
    expect(otraVez.body.data).toMatchObject({ status: 'READY', aplicadoAqui: true })
    const fila = await enLinea(p.orderId)
    expect(await bitacoras(fila.id, 'ONLINE_ORDER_ACCEPTED')).toHaveLength(1)
    expect(bitacorasDespues(fila.id, 'ONLINE_ORDER_ACCEPTED')).toHaveLength(0)
  })

  it('sin autorización y sin permiso: «Aceptar» y «Rechazar» dan el 403 de siempre, sin tocar nada', async () => {
    const p = await alRecoger()
    for (const [ruta, body] of [
      [`${p.orderId}/accept`, {}],
      [`${p.orderId}/reject`, { reason: 'TOO_BUSY' }],
    ] as const) {
      const r = await post(ruta, soloCobra, body)
      expect([ruta, r.status]).toEqual([ruta, 403])
      expect(r.body.code).not.toBe('AUTORIZACION_NO_SIRVE')
    }
    expect((await enLinea(p.orderId)).status).toBe('PENDING_ACCEPTANCE')
  })

  it('el PIN de «Aceptar» usado para «Rechazar»: 403 AUTORIZACION_NO_SIRVE, nada cambia y el PIN sigue sin gastar', async () => {
    const p = await alRecoger()
    const token = await pin(llaveDeFolio('aceptar', p.orderId))

    const r = await post(`${p.orderId}/reject`, soloCobra, { reason: 'TOO_BUSY', autorizacion: token })
    expect(r.status).toBe(403)
    expect(r.body.code).toBe('AUTORIZACION_NO_SIRVE')
    expect((await enLinea(p.orderId)).status).toBe('PENDING_ACCEPTANCE')
    expect(await delPin(token)).toEqual({ consumedAt: null, consumedRoute: null })
  })

  it('un pedido vencido: 409 con EXPIRED y el PIN sin gastar', async () => {
    const p = await alRecoger()
    await prisma.onlineOrder.updateMany({ where: { orderId: p.orderId, venueId }, data: { acceptDeadlineAt: new Date(Date.now() - MIN) } })
    const token = await pin(llaveDeFolio('aceptar', p.orderId))

    const r = await post(`${p.orderId}/accept`, soloCobra, { autorizacion: token })
    expect(r.status).toBe(409)
    expect(r.body).toMatchObject({ code: 'ORDER_STATE_CHANGED', status: 'EXPIRED' })
    expect(await delPin(token)).toEqual({ consumedAt: null, consumedRoute: null })
  })

  it('la autorización junto con abrir un pedido pagado en línea: 400, sin tocar nada', async () => {
    const p = await alRecoger()
    const token = await pin(llaveDeFolio('aceptar', p.orderId))
    const r = await post(`${p.orderId}/accept`, soloCobra, { abrirPagadoEnLinea: true, autorizacion: token })
    expect(r.status).toBe(400)
    expect((await enLinea(p.orderId)).status).toBe('PENDING_ACCEPTANCE')
    expect(await delPin(token)).toEqual({ consumedAt: null, consumedRoute: null })
  })

  it('la cajera que recuperó «orders:update» y manda su PIN pendiente: acepta como hoy, el PIN NO se gasta y la bitácora no dice quién autorizó', async () => {
    const set = await prisma.permissionSet.create({
      data: { venueId, name: `Recupera ${RUN}`, permissions: ['payments:create', 'orders:read'] },
    })
    const s = await prisma.staff.create({
      data: { email: `${SLUG}-recupera@test.com`, firstName: 'Recupera', lastName: 'ITEST', active: true },
    })
    staffIds.push(s.id)
    const sv = await prisma.staffVenue.create({ data: { venueId, staffId: s.id, role: 'CASHIER', permissionSetId: set.id } })
    const p = await alRecoger()
    const token = await pin(llaveDeFolio('aceptar', p.orderId), { pidio: sv.id })
    // El dueño le devuelve el permiso antes de que mande el PIN.
    await prisma.permissionSet.update({ where: { id: set.id }, data: { permissions: ['payments:create', 'orders:read', 'orders:update'] } })

    const r = await post(`${p.orderId}/accept`, s.id, { autorizacion: token })
    expect(r.status).toBe(200)
    expect(r.body.data).toMatchObject({ status: 'ACCEPTED' })
    const fila = await enLinea(p.orderId)
    expect(await delPin(token)).toEqual({ consumedAt: null, consumedRoute: null })
    expect(await bitacoras(fila.id, 'ONLINE_ORDER_ACCEPTED')).toEqual([])
    const despues = bitacorasDespues(fila.id, 'ONLINE_ORDER_ACCEPTED')
    expect(despues).toHaveLength(1)
    expect(despues[0][0].data).not.toHaveProperty('autorizadoPor')
  })

  it('«Aceptar» con tarjeta y el PIN atado: el PIN se gasta en la transacción que pasa el cargo a CAPTURING, cobra una vez y la aceptación se anuncia una vez', async () => {
    const { charge, orderId, onlineOrderId } = await conTarjeta()
    const llave = llaveDeFolio('aceptar', orderId)
    const token = await pin(llave)
    const alCobrar: { pin?: unknown; cargo?: unknown } = {}
    captureSpy.mockImplementationOnce(async (_m: any, p: any) => {
      // Lo que ya quedó confirmado cuando sale la llamada a Stripe (fuera de toda transacción).
      alCobrar.pin = await delPin(token)
      alCobrar.cargo = (await cargo(charge.id)).status
      return capturedState(p)
    })

    const r = await post(`${orderId}/accept`, soloCobra, { autorizacion: token })
    expect(r.status).toBe(200)
    expect(r.body.data).toMatchObject({ status: 'ACCEPTED' })
    expect(captureSpy).toHaveBeenCalledTimes(1)
    expect(alCobrar).toEqual({ pin: { consumedAt: expect.any(Date), consumedRoute: llave }, cargo: 'CAPTURING' })
    expect((await cargo(charge.id)).status).toBe('CAPTURED')
    const { orderNumber } = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { orderNumber: true } })
    expect(await bitacoras(onlineOrderId, 'ONLINE_ORDER_CAPTURE_AUTHORIZED')).toEqual([
      { data: { orderNumber, estimatedMinutes: 15, autorizadoPor: gerenteSV } },
    ])
    // La aceptación con tarjeta se sigue anunciando como hoy (después de cobrar), una sola vez.
    expect(bitacorasDespues(onlineOrderId, 'ONLINE_ORDER_ACCEPTED')).toHaveLength(1)

    const otraVez = await post(`${orderId}/accept`, soloCobra, { autorizacion: token })
    expect(otraVez.status).toBe(200)
    expect(otraVez.body.data).toMatchObject({ status: 'ACCEPTED', aplicadoAqui: true })
    expect(captureSpy).toHaveBeenCalledTimes(1)
    expect(bitacorasDespues(onlineOrderId, 'ONLINE_ORDER_ACCEPTED')).toHaveLength(1)
  })

  it('la captura falla después de gastar el PIN: 409 REJECTED, y el reenvío con el mismo PIN también (nunca «aceptado»)', async () => {
    const { charge, orderId } = await conTarjeta()
    const llave = llaveDeFolio('aceptar', orderId)
    const token = await pin(llave)
    captureSpy.mockRejectedValue(Object.assign(new Error('canceled'), { type: 'StripeInvalidRequestError' }))
    authSpy.mockResolvedValue({ ...authorized(), paymentIntentId: charge.paymentIntentId, piStatus: 'canceled', amountCapturableCents: 0 })

    const r = await post(`${orderId}/accept`, soloCobra, { autorizacion: token })
    expect(r.status).toBe(409)
    expect(r.body).toMatchObject({ code: 'ORDER_STATE_CHANGED', status: 'REJECTED' })
    expect(await enLinea(orderId)).toMatchObject({ status: 'REJECTED', rejectReason: 'PAYMENT_FAILED' })
    expect((await cargo(charge.id)).status).toBe('CAPTURE_FAILED')
    expect(await delPin(token)).toMatchObject({ consumedAt: expect.any(Date), consumedRoute: llave })

    const otraVez = await post(`${orderId}/accept`, soloCobra, { autorizacion: token })
    expect(otraVez.status).toBe(409)
    expect(otraVez.body).toMatchObject({ code: 'ORDER_STATE_CHANGED', status: 'REJECTED' })
    expect(captureSpy).toHaveBeenCalledTimes(1)
  })

  it('la tarjeta ya suelta, el cobro ya fallido o el total cambiado: se rechaza por el pago y el PIN de aceptar queda SIN gastar', async () => {
    const casos: Array<(c: { chargeId: string; orderId: string }) => Promise<unknown>> = [
      c => prisma.onlineOrderCharge.update({ where: { id: c.chargeId }, data: { status: 'RELEASED' } }),
      c => prisma.onlineOrderCharge.update({ where: { id: c.chargeId }, data: { status: 'CAPTURE_FAILED' } }),
      c => prisma.order.update({ where: { id: c.orderId }, data: { total: new Prisma.Decimal('300.00') } }),
    ]
    for (const preparar of casos) {
      const { charge, orderId, onlineOrderId } = await conTarjeta()
      await preparar({ chargeId: charge.id, orderId })
      const token = await pin(llaveDeFolio('aceptar', orderId))

      const r = await post(`${orderId}/accept`, soloCobra, { autorizacion: token })
      expect(r.status).toBe(409)
      expect(r.body).toMatchObject({ code: 'ORDER_STATE_CHANGED', status: 'REJECTED' })
      expect(await enLinea(orderId)).toMatchObject({ status: 'REJECTED', rejectReason: 'PAYMENT_FAILED' })
      expect(await delPin(token)).toEqual({ consumedAt: null, consumedRoute: null })
      expect(await bitacoras(onlineOrderId, 'ONLINE_ORDER_CAPTURE_AUTHORIZED')).toEqual([])
      expect(await bitacoras(onlineOrderId, 'ONLINE_ORDER_REJECTED')).toEqual([])
    }
    expect(captureSpy).not.toHaveBeenCalled()
  })

  it('«Rechazar» con el PIN atado: rechaza, gasta el PIN con su bitácora (motivo y nota), suelta la tarjeta y el reenvío contesta aplicadoAqui', async () => {
    const { charge, orderId, onlineOrderId } = await conTarjeta()
    const llave = llaveDeFolio('rechazar', orderId)
    const token = await pin(llave)

    const r = await post(`${orderId}/reject`, soloCobra, { reason: 'OUT_OF_ITEMS', note: '  sin tortillas  ', autorizacion: token })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ success: true, data: { status: 'REJECTED' } })
    expect(await enLinea(orderId)).toMatchObject({ status: 'REJECTED', rejectReason: 'OUT_OF_ITEMS', rejectNote: 'sin tortillas' })
    expect(await delPin(token)).toMatchObject({ consumedAt: expect.any(Date), consumedRoute: llave })
    const { orderNumber } = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { orderNumber: true } })
    expect(await bitacoras(onlineOrderId, 'ONLINE_ORDER_REJECTED')).toEqual([
      { data: { orderNumber, reason: 'OUT_OF_ITEMS', note: 'sin tortillas', autorizadoPor: gerenteSV } },
    ])
    expect(bitacorasDespues(onlineOrderId, 'ONLINE_ORDER_REJECTED')).toHaveLength(0)
    // La tarjeta se suelta como hoy.
    expect(voidSpy).toHaveBeenCalledWith(expect.anything(), {
      paymentIntentId: charge.paymentIntentId,
      idempotencyKey: `online-order:${orderId}:release`,
    })
    expect((await cargo(charge.id)).status).toBe('RELEASED')

    const otraVez = await post(`${orderId}/reject`, soloCobra, { reason: 'OUT_OF_ITEMS', autorizacion: token })
    expect(otraVez.status).toBe(200)
    expect(otraVez.body.data).toMatchObject({ status: 'REJECTED', aplicadoAqui: true })
    expect(await bitacoras(onlineOrderId, 'ONLINE_ORDER_REJECTED')).toHaveLength(1)
    expect(voidSpy).toHaveBeenCalledTimes(1)
  })

  it('la comanda con el PIN de «Aceptar» de ESE pedido ya gastado se imprime sin «orders:update»; sin gastar, de otro pedido, de «Listo» o de otra sucursal: 403; sin PIN, lo de hoy', async () => {
    const a = await alRecoger()
    const b = await alRecoger()
    const llaveA = llaveDeFolio('aceptar', a.orderId)
    const tokA = await pin(llaveA)
    const noSirve = async (token: string) => {
      for (const paso of ['claim', 'confirm'] as const) {
        const r = await imprimir(a.orderId, paso, token)
        expect([paso, r.status, r.body.code]).toEqual([paso, 403, 'AUTORIZACION_NO_SIRVE'])
      }
    }

    // Todavía sin gastar: no sirve para imprimir (y no se gasta).
    await noSirve(tokA)
    expect(await delPin(tokA)).toEqual({ consumedAt: null, consumedRoute: null })

    expect((await post(`${a.orderId}/accept`, soloCobra, { autorizacion: tokA })).status).toBe(200)
    const claim = await imprimir(a.orderId, 'claim', tokA)
    expect(claim.status).toBe(200)
    // Codex código r1 #5: un 200 también acompaña un reclamo negado; se comprueba que SÍ se reclamó y quedó impresa en la base.
    expect(claim.body.data).toMatchObject({ claimed: true })
    const confirm = await imprimir(a.orderId, 'confirm', tokA)
    expect(confirm.status).toBe(200)
    expect(confirm.body.data).toEqual({ ok: true })
    const impresa = await prisma.onlineOrder.findFirstOrThrow({ where: { orderId: a.orderId }, select: { printedAt: true } })
    expect(impresa.printedAt).not.toBeNull()
    // Ya confirmada: lo de hoy (200, la caja no la vuelve a imprimir).
    const otraVez = await imprimir(a.orderId, 'claim', tokA)
    expect(otraVez.status).toBe(200)
    expect(otraVez.body.data).toMatchObject({ claimed: false })

    // El de «Aceptar» de OTRO pedido (ya gastado en él), el de «Listo» de éste y uno de otra sucursal.
    const tokB = await pin(llaveDeFolio('aceptar', b.orderId))
    expect((await post(`${b.orderId}/accept`, soloCobra, { autorizacion: tokB })).status).toBe(200)
    await noSirve(tokB)
    const tokListo = await pin(llaveDeFolio('listo', a.orderId))
    await noSirve(tokListo)
    expect(await delPin(tokListo)).toEqual({ consumedAt: null, consumedRoute: null })
    await noSirve(await pin(llaveA, { venue: otraSucursal, gastado: true }))

    // Sin autorización, con la cuenta sin pagar: el 403 de siempre (esta persona no tiene «orders:update»).
    const sinPin = await imprimir(b.orderId, 'claim')
    expect(sinPin.status).toBe(403)
    expect(sinPin.body.code).not.toBe('AUTORIZACION_NO_SIRVE')
  })
})
