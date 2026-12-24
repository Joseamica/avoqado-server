// H3: la resolución de permisos es la REAL de `checkPermission` (`resolveUserRoleForVenue` + `evaluateRolePermission`) sobre el
// Prisma mockeado global: rol en `staffVenue`, permisos personalizados en `venueRolePermission`.
import { prismaMock } from '@tests/__helpers__/setup'
import { listaExacta } from '@tests/__helpers__/listaExacta'

jest.mock('@/services/online-ordering/inbox.service', () => ({ __esModule: true, listInbox: jest.fn(), listPagadosEnEspera: jest.fn() }))
jest.mock('@/services/online-ordering/presence.service', () => ({
  __esModule: true,
  touchInboxPoll: jest.fn(),
  touchToPayPoll: jest.fn(),
  getAcceptingStatus: jest.fn(),
  // Ronda 1: el armado del estado es el REAL (uno solo para panel, bandeja y MCP).
  storeView: jest.requireActual('@/services/online-ordering/presence.service').storeView,
}))
jest.mock('@/services/online-ordering/folios.service', () => ({
  __esModule: true,
  listFolios: jest.fn(),
  // hz:1c2e2347:D5: el reclamo pasa antes el folio pagado a «Por entregar» (su prueba, en folios.service.test.ts) y reclama como siempre.
  reclamarComanda: jest.fn((...a: unknown[]) =>
    jest.requireMock('@/services/online-ordering/printClaim.service').claimOnlineOrderPrint(...a),
  ),
}))
jest.mock('@/services/online-ordering/cardAlertPresence', () => ({
  __esModule: true,
  CARD_ALERT_HEADER: 'x-online-orders-card-alert',
  touchCardAlertPoll: jest.fn(),
  apagarMarcaRapida: jest.fn(),
}))
jest.mock('@/services/online-ordering/settings.service', () => ({ __esModule: true, pauseOnlineOrdering: jest.fn() }))
jest.mock('@/services/online-ordering/transitions.service', () => ({
  __esModule: true,
  acceptOnlineOrder: jest.fn(),
  rejectOnlineOrder: jest.fn(),
  markOnlineOrderReady: jest.fn(),
  markOnlineOrderDelivered: jest.fn(),
  cancelOnlineOrderByStaff: jest.fn(),
}))
jest.mock('@/services/online-ordering/printClaim.service', () => ({
  __esModule: true,
  claimOnlineOrderPrint: jest.fn(),
  confirmOnlineOrderPrinted: jest.fn(),
}))
jest.mock('@/services/online-ordering/alLlegar/yaLlego.service', () => ({ __esModule: true, yaLlego: jest.fn() }))
jest.mock('@/services/online-ordering/alLlegar/yaLlegoPagado.service', () => ({ __esModule: true, yaLlegoPagado: jest.fn() }))
jest.mock('@/services/online-ordering/alLlegar/entregadoSinLlegada', () => ({
  ...jest.requireActual('@/services/online-ordering/alLlegar/entregadoSinLlegada'),
  entregadoSinLlegada: jest.fn(),
}))
jest.mock('@/services/online-ordering/alLlegar/cancelar.service', () => ({ __esModule: true, cancelarGuardado: jest.fn() }))
jest.mock('@/services/online-ordering/alLlegar/cajaSignal.service', () => ({
  __esModule: true,
  anotarSenalDeCaja: jest.fn(),
  terminalDeLaCaja: jest.fn(),
}))

import logger from '@/config/logger'
import { listInbox, listPagadosEnEspera } from '@/services/online-ordering/inbox.service'
import { listFolios, reclamarComanda } from '@/services/online-ordering/folios.service'
import { getAcceptingStatus, touchInboxPoll, touchToPayPoll } from '@/services/online-ordering/presence.service'
import { pauseOnlineOrdering } from '@/services/online-ordering/settings.service'
import {
  acceptOnlineOrder,
  cancelOnlineOrderByStaff,
  markOnlineOrderDelivered,
  markOnlineOrderReady,
  rejectOnlineOrder,
} from '@/services/online-ordering/transitions.service'
import { claimOnlineOrderPrint } from '@/services/online-ordering/printClaim.service'
import { yaLlego as yaLlegoService } from '@/services/online-ordering/alLlegar/yaLlego.service'
import { yaLlegoPagado } from '@/services/online-ordering/alLlegar/yaLlegoPagado.service'
import { entregadoSinLlegada } from '@/services/online-ordering/alLlegar/entregadoSinLlegada'
import * as atada from '@/middlewares/conAutorizacionAtada.middleware'
import { cancelarGuardado as cancelarGuardadoService } from '@/services/online-ordering/alLlegar/cancelar.service'
import { apagarMarcaRapida, touchCardAlertPoll } from '@/services/online-ordering/cardAlertPresence'
import { anotarSenalDeCaja, terminalDeLaCaja } from '@/services/online-ordering/alLlegar/cajaSignal.service'
import * as ctrl from '@/controllers/mobile/onlineOrders.mobile.controller'
import mobileRouter from '@/routes/mobile/onlineOrders.mobile.routes'

const LISTA = { serverTime: 'x', counts: { pending: 0, active: 0, done: 0 }, orders: [], truncated: false }
const FOLIOS = { serverTime: 'x', counts: { toPay: 0, toDeliver: 0 }, toPay: [], toDeliver: [] }
/** 1b: el estado de la tienda en la bandeja trae también las dos pausas (la del piso con su hora, y la del gerente). */
const TIENDA_ABIERTA = { status: 'OPEN', reason: null, pausedUntil: null, manualPause: false, autoPausedAt: null }
/** La fila de `StaffVenue` que `resolveUserRoleForVenue` lee para el rol en este negocio. */
const enElNegocio = (role: string) => ({ role, active: true, permissionSetId: null, permissionSet: null })
/**
 * Permisos 4e-1 (hz:1c2e2347:D7): las capas de permiso de una ruta POST real del POS, entre la validación y el controlador. Con el PIN
 * atado es UNA capa (`conAutorizacionAtada`) que, sin `autorizacion`, corre la misma cadena de `checkPermission` de hoy.
 */
const capasDePermiso = (ruta: string, permisos: string[]) => {
  const capa = (mobileRouter as any).stack.find((l: any) => l.route?.path === ruta && l.route.methods.post)
  const capas = capa.route.stack.slice(2, -1).map((s: any) => s.handle)
  expect(capas).toHaveLength(1)
  expect(capas[0].requiredPermissions).toEqual(permisos)
  return capas
}

function mock(over: { query?: object; body?: object; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { 'x-device-id': 'dev1', ...(over.headers ?? {}) }
  const res: any = {}
  res.status = jest.fn(() => res)
  res.json = jest.fn(() => res)
  const req: any = {
    params: { venueId: 'v1', orderId: 'ord1' },
    query: over.query ?? {},
    body: over.body ?? {},
    authContext: { userId: 'staff1' },
    header: (n: string) => headers[n.toLowerCase()],
  }
  return { req, res, next: jest.fn() }
}

beforeEach(() => {
  ;(listInbox as jest.Mock).mockResolvedValue(LISTA)
  ;(touchInboxPoll as jest.Mock).mockResolvedValue(true)
  ;(touchToPayPoll as jest.Mock).mockResolvedValue(true)
  ;(touchCardAlertPoll as jest.Mock).mockResolvedValue(true)
  ;(apagarMarcaRapida as jest.Mock).mockResolvedValue(undefined)
  ;(listFolios as jest.Mock).mockResolvedValue(FOLIOS)
  ;(getAcceptingStatus as jest.Mock).mockResolvedValue({ status: 'OPEN', reason: null, config: { pausedUntil: null, manualPause: false } })
  // Por defecto: una cajera activa (CASHIER tiene `orders:update`) sin permisos personalizados del negocio.
  prismaMock.staff.findUnique.mockResolvedValue({ active: true } as any)
  prismaMock.staffVenue.findUnique.mockResolvedValue(enElNegocio('CASHIER') as any)
  prismaMock.venueRolePermission.findUnique.mockResolvedValue(null)
  ;(anotarSenalDeCaja as jest.Mock).mockResolvedValue(undefined)
  ;(terminalDeLaCaja as jest.Mock).mockResolvedValue(null)
})

describe('onlineOrders.mobile.controller', () => {
  it('la bandeja abierta (x-online-orders-tray: 1) late DESPUÉS de listar y devuelve el estado de la tienda (R13)', async () => {
    const { req, res, next } = mock({ query: { status: 'pending' }, headers: { 'x-online-orders-tray': '1' } })
    await ctrl.inbox(req, res, next)
    expect(listInbox).toHaveBeenCalledWith({ venueId: 'v1', filter: 'pending' })
    expect(touchInboxPoll).toHaveBeenCalledWith('v1')
    expect((listInbox as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan((touchInboxPoll as jest.Mock).mock.invocationCallOrder[0])
    expect((touchInboxPoll as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      (getAcceptingStatus as jest.Mock).mock.invocationCallOrder[0],
    )
    expect(res.json).toHaveBeenCalledWith({ success: true, data: { ...LISTA, store: TIENDA_ABIERTA } })
  })

  it('1b: la respuesta final de la bandeja dice hasta cuándo está pausada y si la pausa es del gerente', async () => {
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue({
      status: 'PAUSED',
      reason: 'MANUAL_PAUSE',
      config: { pausedUntil: '2026-10-14T19:00:00.000Z', manualPause: true, enabled: true, hours: null },
    })
    const { req, res, next } = mock()
    await ctrl.inbox(req, res, next)
    expect(res.json).toHaveBeenCalledWith({
      success: true,
      data: {
        ...LISTA,
        store: { status: 'PAUSED', reason: 'MANUAL_PAUSE', pausedUntil: '2026-10-14T19:00:00.000Z', manualPause: true, autoPausedAt: null },
      },
    })
  })

  it('si no se pudo leer el estado de la tienda, la bandeja igual responde con `store: null`', async () => {
    ;(getAcceptingStatus as jest.Mock).mockRejectedValue(new Error('db'))
    const { req, res, next } = mock()
    await ctrl.inbox(req, res, next)
    expect(res.json).toHaveBeenCalledWith({ success: true, data: { ...LISTA, store: null } })
  })

  it('A8: el cursor de los activos pasa al servicio y la respuesta trae su nextCursor', async () => {
    const CURSOR = '2026-10-14T18:30:00.000Z_oo-B099'
    ;(listInbox as jest.Mock).mockResolvedValue({ ...LISTA, truncated: true, nextCursor: 'siguiente' })
    const { req, res, next } = mock({ query: { status: 'active', cursor: CURSOR } })
    await ctrl.inbox(req, res, next)
    expect(listInbox).toHaveBeenCalledWith({ venueId: 'v1', filter: 'active', activeCursor: CURSOR })
    expect(res.json).toHaveBeenCalledWith({ success: true, data: expect.objectContaining({ nextCursor: 'siguiente' }) })
  })

  it('sin la cabecera de bandeja (otra vista del panel, un script) no hay latido', async () => {
    const { req, res, next } = mock()
    await ctrl.inbox(req, res, next)
    expect(touchInboxPoll).not.toHaveBeenCalled()
    expect(res.json).toHaveBeenCalled()
  })

  it('H3: un VIEWER (orders:read sin orders:update) con la cabecera mira la bandeja pero NO mantiene abierta la tienda', async () => {
    prismaMock.staffVenue.findUnique.mockResolvedValue(enElNegocio('VIEWER') as any)
    const { req, res, next } = mock({ headers: { 'x-online-orders-tray': '1' } })
    await ctrl.inbox(req, res, next)
    expect(touchInboxPoll).not.toHaveBeenCalled()
    expect(res.json).toHaveBeenCalledWith({ success: true, data: { ...LISTA, store: TIENDA_ABIERTA } })
  })

  it('H3: cuentan los permisos personalizados del negocio: un VIEWER al que el negocio le dio orders:update sí late', async () => {
    prismaMock.staffVenue.findUnique.mockResolvedValue(enElNegocio('VIEWER') as any)
    prismaMock.venueRolePermission.findUnique.mockResolvedValue({ permissions: ['orders:update'], deniedPermissions: [] } as any)
    const { req, res, next } = mock({ headers: { 'x-online-orders-tray': '1' } })
    await ctrl.inbox(req, res, next)
    expect(touchInboxPoll).toHaveBeenCalledWith('v1')
  })

  it('soporte suplantando (aunque el suplantado sea cajera) mira la bandeja pero NO mantiene abierta la tienda: no puede contestar', async () => {
    const { req, res, next } = mock({ headers: { 'x-online-orders-tray': '1' } })
    req.authContext.isImpersonating = true
    await ctrl.inbox(req, res, next)
    expect(touchInboxPoll).not.toHaveBeenCalled()
    expect(res.json).toHaveBeenCalledWith({ success: true, data: { ...LISTA, store: TIENDA_ABIERTA } })
  })

  it('si la lista falla no hay latido: una bandeja rota no mantiene abierta la tienda', async () => {
    ;(listInbox as jest.Mock).mockRejectedValue(new Error('db'))
    const { req, res, next } = mock({ headers: { 'x-online-orders-tray': '1' } })
    await ctrl.inbox(req, res, next)
    expect(next).toHaveBeenCalledWith(expect.any(Error))
    expect(touchInboxPoll).not.toHaveBeenCalled()
  })

  it('un fallo al escribir el latido no tumba la lista', async () => {
    ;(touchInboxPoll as jest.Mock).mockRejectedValue(new Error('db'))
    const { req, res, next } = mock({ headers: { 'x-online-orders-tray': '1' } })
    await ctrl.inbox(req, res, next)
    expect(res.json).toHaveBeenCalled()
    expect(next).not.toHaveBeenCalled()
  })

  describe('hz:be9ff982:D1: la Bandeja del panel con sus pagados en espera', () => {
    const SECCION = { orders: [{ orderId: 'ord9' }], total: 1, nextCursor: null }
    beforeEach(() => {
      ;(listPagadosEnEspera as jest.Mock).mockResolvedValue({ ...SECCION, sinLlegada: 1 })
    })

    it('la trae en todas las vistas, con su conteo; la caja nunca la pide', async () => {
      for (const query of [{}, { status: 'done' }, { cursorEnEspera: '2026-12-20T18:30:00.000Z_oo-1' }]) {
        const { req, res, next } = mock({ query })
        await ctrl.inboxPanel(req, res, next)
        expect(res.json).toHaveBeenCalledWith({
          success: true,
          data: { ...LISTA, counts: { ...LISTA.counts, sinLlegada: 1 }, pagadosEnEspera: SECCION, store: TIENDA_ABIERTA },
        })
      }
      expect((listPagadosEnEspera as jest.Mock).mock.calls).toEqual([
        [{ venueId: 'v1' }],
        [{ venueId: 'v1' }],
        [{ venueId: 'v1', cursor: '2026-12-20T18:30:00.000Z_oo-1' }],
      ])
      const { req, res, next } = mock()
      await ctrl.inbox(req, res, next)
      expect(listPagadosEnEspera).toHaveBeenCalledTimes(3)
    })

    it('si falla sola, la Bandeja y su latido siguen: los dos campos se omiten (nunca vacíos) y queda anotado', async () => {
      ;(listPagadosEnEspera as jest.Mock).mockRejectedValue(new Error('db'))
      const { req, res, next } = mock({ headers: { 'x-online-orders-tray': '1' } })
      await ctrl.inboxPanel(req, res, next)
      expect(next).not.toHaveBeenCalled()
      expect(touchInboxPoll).toHaveBeenCalledWith('v1')
      expect(res.json).toHaveBeenCalledWith({ success: true, data: { ...LISTA, store: TIENDA_ABIERTA } })
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('pagados en espera'), { venueId: 'v1', error: 'db' })
    })

    it('al pedir la siguiente página de los activos no se vuelve a leer', async () => {
      const { req, res, next } = mock({ query: { status: 'active', cursor: '2026-10-14T18:30:00.000Z_oo-B099' } })
      await ctrl.inboxPanel(req, res, next)
      expect(listPagadosEnEspera).not.toHaveBeenCalled()
      expect(res.json).toHaveBeenCalledWith({ success: true, data: { ...LISTA, store: TIENDA_ABIERTA } })
    })

    it('«Ya se entregó» con la cuenta debiendo algo manda a revisar sus cobros, no a cobrarla', async () => {
      ;(entregadoSinLlegada as jest.Mock).mockResolvedValue({ outcome: 'PAYMENT_REQUIRED' })
      const { req, res, next } = mock()
      await ctrl.entregadoSinLlegadaPanel(req, res, next)
      expect(res.status).toHaveBeenCalledWith(409)
      expect(res.json).toHaveBeenCalledWith({
        success: false,
        code: 'PAYMENT_REQUIRED',
        error: 'La cuenta de este pedido ya no está pagada completa. Revisa sus cobros y devoluciones antes de marcarlo entregado.',
      })
    })
  })

  it('aceptar mapea OK a 200 y STALE a 409 con el estado vigente', async () => {
    ;(acceptOnlineOrder as jest.Mock).mockResolvedValueOnce({ outcome: 'OK', status: 'ACCEPTED', estimatedReadyAt: 'x' })
    const a = mock({ body: { estimatedMinutes: 20 } })
    await ctrl.accept(a.req, a.res, a.next)
    // D662 parte 2: esta puerta es una persona: su toque cuenta para la pausa sola.
    expect(acceptOnlineOrder).toHaveBeenCalledWith({
      venueId: 'v1',
      orderId: 'ord1',
      staffId: 'staff1',
      estimatedMinutes: 20,
      porPersona: true,
    })
    expect(a.res.json).toHaveBeenCalledWith({ success: true, data: { status: 'ACCEPTED', estimatedReadyAt: 'x' } })
    ;(acceptOnlineOrder as jest.Mock).mockResolvedValueOnce({ outcome: 'STALE', status: 'EXPIRED' })
    const b = mock()
    await ctrl.accept(b.req, b.res, b.next)
    expect(b.res.status).toHaveBeenCalledWith(409)
    expect(b.res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'ORDER_STATE_CHANGED', status: 'EXPIRED' }))
  })

  it('aceptar con PAYMENT_REQUIRED (un folio sin pagar) responde 409 «se cobra antes de prepararlo»', async () => {
    ;(acceptOnlineOrder as jest.Mock).mockResolvedValueOnce({ outcome: 'PAYMENT_REQUIRED' })
    const a = mock()
    await ctrl.accept(a.req, a.res, a.next)
    expect(a.res.status).toHaveBeenCalledWith(409)
    expect(a.res.json).toHaveBeenCalledWith({
      success: false,
      code: 'PAYMENT_REQUIRED',
      error: 'Este pedido se cobra antes de prepararlo',
    })
  })

  it('R1: ninguna transición recibe `now` del controlador (el reloj se toma DESPUÉS del candado de la orden)', async () => {
    for (const fn of [acceptOnlineOrder, rejectOnlineOrder, markOnlineOrderReady, markOnlineOrderDelivered, cancelOnlineOrderByStaff]) {
      ;(fn as jest.Mock).mockResolvedValue({ outcome: 'OK', status: 'ACCEPTED' })
    }
    for (const handler of [ctrl.accept, ctrl.reject, ctrl.ready, ctrl.delivered, ctrl.cancel]) {
      const m = mock({ body: { estimatedMinutes: 20, reason: 'TOO_BUSY' } })
      await handler(m.req, m.res, m.next)
    }
    for (const fn of [acceptOnlineOrder, rejectOnlineOrder, markOnlineOrderReady, markOnlineOrderDelivered, cancelOnlineOrderByStaff]) {
      expect(fn).toHaveBeenCalledTimes(1)
      expect((fn as jest.Mock).mock.calls[0][0]).not.toHaveProperty('now')
    }
  })

  it('entregar sin cobro es 409 PAYMENT_REQUIRED', async () => {
    ;(markOnlineOrderDelivered as jest.Mock).mockResolvedValue({ outcome: 'PAYMENT_REQUIRED' })
    const { req, res, next } = mock()
    await ctrl.delivered(req, res, next)
    expect(res.status).toHaveBeenCalledWith(409)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'PAYMENT_REQUIRED' }))
  })

  it('fase 2: con el banco cobrando la tarjeta es 409 ONLINE_ORDER_CONFIRMING_PAYMENT con su texto', async () => {
    ;(acceptOnlineOrder as jest.Mock).mockResolvedValue({ outcome: 'CONFIRMING_PAYMENT' })
    const { req, res, next } = mock()
    await ctrl.accept(req, res, next)
    expect(res.status).toHaveBeenCalledWith(409)
    expect(res.json).toHaveBeenCalledWith({
      success: false,
      code: 'ONLINE_ORDER_CONFIRMING_PAYMENT',
      error: 'Confirmando el pago con el banco. Espera unos segundos.',
    })
  })

  it('D661 (3B): el 409 OPEN_FROM_CAJA es verdad con la tarjeta sólo apartada y con un pedido que otra caja ya cobró: «No se aplicó nada», nunca «ya se pagó» ni «No se cobró nada»', async () => {
    ;(acceptOnlineOrder as jest.Mock).mockResolvedValue({ outcome: 'OPEN_FROM_CAJA' })
    const { req, res, next } = mock()
    await ctrl.accept(req, res, next)
    expect(res.status).toHaveBeenCalledWith(409)
    const body = res.json.mock.calls[0][0]
    expect(body).toMatchObject({ success: false, code: 'OPEN_FROM_CAJA' })
    expect(body.error).toMatch(/se abre desde la caja/)
    expect(body.error).toMatch(/No se aplicó nada\./)
    expect(body.error).not.toMatch(/ya se pagó|No se cobró nada/)
  })

  it('D661 (Ruling 71): entregar uno CERRADO sin entregarse («No lo recogió», «Devuelto») → 409 con su PROPIO código, el estado y las marcas de siempre (una app vieja ya no lo lee como el segundo toque)', async () => {
    const CORTE = '2026-10-14T10:00:05.000Z'
    const DEVUELTO = '2026-10-14T18:20:00.000Z'
    for (const marcas of [
      { notPickedUpAt: CORTE }, // «No lo recogió» (el corte del día)
      { refundRequestedAt: DEVUELTO, refundedAt: DEVUELTO }, // «Devuelto» desde la reserva (nunca se entregó)
      { refundedAt: DEVUELTO },
      { notPickedUpAt: CORTE, refundRequestedAt: DEVUELTO }, // «No lo recogió» que se está devolviendo
    ]) {
      ;(markOnlineOrderDelivered as jest.Mock).mockResolvedValueOnce({ outcome: 'STALE', status: 'COMPLETED', ...marcas })
      const m = mock()
      await ctrl.delivered(m.req, m.res, m.next)
      expect(m.res.status).toHaveBeenCalledWith(409)
      expect(m.res.json).toHaveBeenCalledWith({
        success: false,
        code: 'ORDER_CLOSED_NOT_DELIVERED',
        status: 'COMPLETED',
        ...marcas,
        error: 'Este pedido ya se cerró (se devolvió o no lo recogieron). No lo entregues.',
      })
    }
  })

  it('D661 (Ruling 71): «Listo» sobre uno CERRADO sin entregarse → el mismo 409 ORDER_CLOSED_NOT_DELIVERED', async () => {
    const HORA = '2026-10-14T18:00:00.000Z'
    ;(markOnlineOrderReady as jest.Mock).mockResolvedValueOnce({ outcome: 'STALE', status: 'COMPLETED', refundedAt: HORA })
    const m = mock()
    await ctrl.ready(m.req, m.res, m.next)
    expect(m.res.status).toHaveBeenCalledWith(409)
    expect(m.res.json).toHaveBeenCalledWith({
      success: false,
      code: 'ORDER_CLOSED_NOT_DELIVERED',
      status: 'COMPLETED',
      refundedAt: HORA,
      error: 'Este pedido ya se cerró (se devolvió o no lo recogieron). No lo entregues.',
    })
  })

  it('D661 (Ruling 71): todo lo demás sigue con ORDER_STATE_CHANGED exactamente como hoy («Devolviendo…» de uno por entregar, sin marcas, un COMPLETED sin marcas)', async () => {
    const CORTE = '2026-10-14T10:00:05.000Z'
    // «Devolviendo…» (reserva viva) de uno que sigue por entregar: el 409 de siempre con su marca y su texto.
    ;(markOnlineOrderDelivered as jest.Mock).mockResolvedValueOnce({ outcome: 'STALE', status: 'READY', refundRequestedAt: CORTE })
    const b = mock()
    await ctrl.delivered(b.req, b.res, b.next)
    expect(b.res.status).toHaveBeenCalledWith(409)
    expect(b.res.json).toHaveBeenCalledWith({
      success: false,
      code: 'ORDER_STATE_CHANGED',
      status: 'READY',
      refundRequestedAt: CORTE,
      error: 'Este pedido se está devolviendo: no se marca entregado. No se aplicó nada.',
    })

    // Sin marca, el 409 de siempre, con las mismas llaves (regresión).
    ;(markOnlineOrderDelivered as jest.Mock).mockResolvedValueOnce({ outcome: 'STALE', status: 'CANCELLED_BY_STAFF' })
    const d = mock()
    await ctrl.delivered(d.req, d.res, d.next)
    expect(d.res.json).toHaveBeenCalledWith({
      success: false,
      code: 'ORDER_STATE_CHANGED',
      status: 'CANCELLED_BY_STAFF',
      error: 'El pedido ya cambió de estado (otro aparato, el cliente, la caja o el tiempo). Actualiza la bandeja.',
    })

    // Un COMPLETED SIN marcas (p. ej. «Listo» de uno ya entregado, o cancelar uno cerrado) es el 409 de siempre.
    for (const [handler, fn] of [
      [ctrl.ready, markOnlineOrderReady],
      [ctrl.cancel, cancelOnlineOrderByStaff],
    ] as const) {
      ;(fn as jest.Mock).mockResolvedValueOnce({ outcome: 'STALE', status: 'COMPLETED' })
      const m = mock()
      await handler(m.req, m.res, m.next)
      expect(m.res.json).toHaveBeenCalledWith({
        success: false,
        code: 'ORDER_STATE_CHANGED',
        status: 'COMPLETED',
        error: 'El pedido ya cambió de estado (otro aparato, el cliente, la caja o el tiempo). Actualiza la bandeja.',
      })
    }
  })

  it('D661 (Task 5): «Listo» sobre un pedido que se está devolviendo o ya se devolvió → el mismo 409 con su marca y un texto de «Listo»', async () => {
    const HORA = '2026-10-14T18:00:00.000Z'
    for (const [marca, texto] of [
      ['refundRequestedAt', /se está devolviendo: no se marca listo/],
      ['refundedAt', /ya se devolvió \(«Devuelto»\): no se marca listo/],
    ] as const) {
      ;(markOnlineOrderReady as jest.Mock).mockResolvedValueOnce({ outcome: 'STALE', status: 'ACCEPTED', [marca]: HORA })
      const a = mock()
      await ctrl.ready(a.req, a.res, a.next)
      expect(a.res.status).toHaveBeenCalledWith(409)
      expect(a.res.json).toHaveBeenCalledWith({
        success: false,
        code: 'ORDER_STATE_CHANGED',
        status: 'ACCEPTED',
        [marca]: HORA,
        error: expect.stringMatching(texto),
      })
    }
  })

  it('A12: entregar lo que ya estaba entregado es 200 (idempotente), no un 409 «ya cambió»', async () => {
    ;(markOnlineOrderDelivered as jest.Mock).mockResolvedValue({ outcome: 'OK', status: 'COMPLETED', unchanged: true })
    const { req, res, next } = mock()
    await ctrl.delivered(req, res, next)
    expect(res.status).not.toHaveBeenCalled()
    expect(res.json).toHaveBeenCalledWith({ success: true, data: { status: 'COMPLETED', unchanged: true } })
  })

  it('cancelar una cuenta con dinero es 409 ORDER_HAS_PAYMENTS', async () => {
    ;(cancelOnlineOrderByStaff as jest.Mock).mockResolvedValue({ outcome: 'HAS_PAYMENTS' })
    const { req, res, next } = mock()
    await ctrl.cancel(req, res, next)
    expect(cancelOnlineOrderByStaff).toHaveBeenCalledWith({ venueId: 'v1', orderId: 'ord1', staffId: 'staff1' })
    expect(res.status).toHaveBeenCalledWith(409)
    expect(res.json).toHaveBeenCalledWith({
      success: false,
      code: 'ORDER_HAS_PAYMENTS',
      error:
        'El pedido ya tiene un cobro, o uno en curso en la terminal. Espera a que termine; si ya se cobró, usa el reembolso de la cuenta.',
    })
  })

  it('sólo NOT_FOUND es 404; un resultado desconocido es un error del servidor, nunca «No encontramos ese pedido»', async () => {
    ;(markOnlineOrderReady as jest.Mock).mockResolvedValueOnce({ outcome: 'NOT_FOUND' })
    const a = mock()
    await ctrl.ready(a.req, a.res, a.next)
    expect(a.res.status).toHaveBeenCalledWith(404)
    expect(a.res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'ORDER_NOT_FOUND' }))
    ;(markOnlineOrderReady as jest.Mock).mockResolvedValueOnce({ outcome: 'ALGO_NUEVO' })
    const b = mock()
    await ctrl.ready(b.req, b.res, b.next)
    expect(b.next).toHaveBeenCalledWith(expect.any(Error))
    expect(b.res.status).not.toHaveBeenCalled()
    expect(b.res.json).not.toHaveBeenCalled()
  })

  it('rechazar con una nota de puros espacios guarda `null`, no una cadena vacía', async () => {
    ;(rejectOnlineOrder as jest.Mock).mockResolvedValueOnce({ outcome: 'OK', status: 'REJECTED' })
    const { req, res, next } = mock({ body: { reason: 'OTHER', note: '   ' } })
    await ctrl.reject(req, res, next)
    expect(rejectOnlineOrder).toHaveBeenCalledWith({
      venueId: 'v1',
      orderId: 'ord1',
      staffId: 'staff1',
      reason: 'OTHER',
      note: null,
      porPersona: true,
    })
  })

  it('el reclamo de impresión exige x-device-id', async () => {
    const noDevice = mock()
    noDevice.req.header = () => undefined
    await ctrl.printClaim(noDevice.req, noDevice.res, noDevice.next)
    expect(noDevice.res.status).toHaveBeenCalledWith(400)
    ;(claimOnlineOrderPrint as jest.Mock).mockResolvedValue({ claimed: true })
    const ok = mock()
    await ctrl.printClaim(ok.req, ok.res, ok.next)
    // hz:1c2e2347:D5 (Codex r2 P2): el reclamo pasa por `reclamarComanda`, que pone al día el folio pagado antes de reclamar.
    expect(reclamarComanda).toHaveBeenCalledWith('v1', 'ord1', 'dev1', expect.any(Date), false)
    expect(claimOnlineOrderPrint).toHaveBeenCalledWith('v1', 'ord1', 'dev1', expect.any(Date), false)
    expect(ok.res.json).toHaveBeenCalledWith({ success: true, data: { claimed: true } })
  })

  it('D661 · F1 (Ruling 37): el reclamo pasa si la caja marca «POSIBLE REPETIDA» (x-online-orders-card-alert: 1); otro valor o sin ella, no', async () => {
    ;(claimOnlineOrderPrint as jest.Mock).mockResolvedValue({ claimed: true, posibleRepetida: true })
    for (const [valor, marca] of [
      ['1', true],
      ['0', false],
      ['true', false],
    ] as const) {
      ;(claimOnlineOrderPrint as jest.Mock).mockClear()
      const { req, res, next } = mock({ headers: { 'x-online-orders-card-alert': valor } })
      await ctrl.printClaim(req, res, next)
      expect({ valor, args: (claimOnlineOrderPrint as jest.Mock).mock.calls[0] }).toEqual({
        valor,
        args: ['v1', 'ord1', 'dev1', expect.any(Date), marca],
      })
    }
  })

  it('M-10: un x-device-id larguísimo se recorta a 100 caracteres antes de guardarse como dueño del reclamo', async () => {
    ;(claimOnlineOrderPrint as jest.Mock).mockResolvedValue({ claimed: true })
    const { req, res, next } = mock({ headers: { 'x-device-id': `  ${'d'.repeat(5_000)}  ` } })
    await ctrl.printClaim(req, res, next)
    expect(claimOnlineOrderPrint).toHaveBeenCalledWith('v1', 'ord1', 'd'.repeat(100), expect.any(Date), false)
  })

  it('el reclamo usa el `:orderId` de la ruta (Order.id, el `orderId` de la bandeja) como llave `OnlineOrder.orderId`, nunca el id del pedido en línea', async () => {
    const real = jest.requireActual('@/services/online-ordering/printClaim.service')
    ;(claimOnlineOrderPrint as jest.Mock).mockImplementationOnce(real.claimOnlineOrderPrint)
    // Ruling 9: el reclamo lee primero el reclamo vigente y hace su CAS sobre él.
    prismaMock.onlineOrder.findFirst.mockResolvedValueOnce({ printClaimedAt: null } as any)
    prismaMock.onlineOrder.updateMany.mockResolvedValueOnce({ count: 1 })
    const { req, res, next } = mock()
    await ctrl.printClaim(req, res, next)
    const where = (prismaMock.onlineOrder.updateMany.mock.calls[0][0] as any).where
    expect(where).toMatchObject({ orderId: 'ord1', venueId: 'v1' })
    expect(where).not.toHaveProperty('id')
    expect(res.json).toHaveBeenCalledWith({ success: true, data: { claimed: true } })
  })

  it('pausar desde el piso escribe la pausa con quien la pidió (R12) y responde también la pausa del gerente (M-8)', async () => {
    ;(pauseOnlineOrdering as jest.Mock).mockResolvedValue({ pausedUntil: '2026-10-14T19:00:00.000Z', manualPause: false })
    const { req, res, next } = mock({ body: { minutes: 30 } })
    await ctrl.pause(req, res, next)
    expect(pauseOnlineOrdering).toHaveBeenCalledWith('v1', 30, 'staff1')
    expect(res.json).toHaveBeenCalledWith({ success: true, data: { pausedUntil: '2026-10-14T19:00:00.000Z', manualPause: false } })
  })

  it('F12 4b: «Ya llegó» pasa el guardado de la ruta, quién lo tocó y lo que la caja aceptó; todo desenlace responde 200 tal cual', async () => {
    const desenlaces = [
      { outcome: 'OK', orderId: 'o1', folio: 'W4K7', pagado: false, estadoFolio: 'POR_PAGAR' },
      { outcome: 'YA_LLEGO', orderId: 'o1', folio: 'W4K7', estadoFolio: 'POR_ENTREGAR' },
      { outcome: 'CAMBIO_DE_TOTAL', folio: 'W4K7', antes: '84.00' },
      { outcome: 'VENCIDO', folio: 'W4K7' },
    ]
    for (const d of desenlaces) {
      ;(yaLlegoService as jest.Mock).mockResolvedValueOnce(d)
      const { req, res, next } = mock({ body: { totalAceptado: '90', quitarBeneficios: ['PUNTOS'] } })
      req.params = { venueId: 'v1', guardadoId: 'g1' }
      await ctrl.yaLlego(req, res, next)
      expect(yaLlegoService).toHaveBeenLastCalledWith({
        venueId: 'v1',
        guardadoId: 'g1',
        staffId: 'staff1',
        totalAceptado: '90',
        quitarBeneficios: ['PUNTOS'],
      })
      expect(res.status).not.toHaveBeenCalled()
      expect(res.json).toHaveBeenCalledWith({ success: true, data: d })
      expect(next).not.toHaveBeenCalled()
    }
    // R1: el reloj lo lee el servicio adentro de sus candados, nunca el controlador.
    expect((yaLlegoService as jest.Mock).mock.calls.every(([p]) => !('now' in p))).toBe(true)
  })

  it('4d-2 (Codex código r1 #1): con el PIN de un gerente, «Ya llegó» dice si ESTA sesión puede cobrar; sin PIN no agrega nada', async () => {
    const d = { outcome: 'OK', orderId: 'o1', folio: 'W4K7', pagado: false, estadoFolio: 'POR_PAGAR' }
    const spy = jest.spyOn(atada, 'autorizacionDelRequest')
    try {
      for (const [faltan, puedeCobrar] of [
        [['payments:create', 'orders:update'], false],
        [['orders:update'], true],
      ] as const) {
        spy.mockReturnValueOnce({
          token: 't',
          llave: 'k',
          permisos: ['payments:create', 'orders:update'],
          pidio: 'sv',
          requerido: true,
          faltan: [...faltan],
        })
        ;(yaLlegoService as jest.Mock).mockResolvedValueOnce(d)
        const { req, res, next } = mock()
        req.params = { venueId: 'v1', guardadoId: 'g1' }
        await ctrl.yaLlego(req, res, next)
        expect(res.json).toHaveBeenCalledWith({ success: true, data: { ...d, puedeCobrar } })
        expect(next).not.toHaveBeenCalled()
      }
      ;(yaLlegoService as jest.Mock).mockResolvedValueOnce(d)
      const sinPin = mock()
      sinPin.req.params = { venueId: 'v1', guardadoId: 'g1' }
      await ctrl.yaLlego(sinPin.req, sinPin.res, sinPin.next)
      expect(sinPin.res.json).toHaveBeenCalledWith({ success: true, data: d })
    } finally {
      spy.mockRestore()
    }
  })

  it('hz:be9ff982:D1: «Ya llegó» de un pagado pasa el pedido de la ruta y quién lo tocó, sin reloj; el desenlace va tal cual y un error a next', async () => {
    const d = { outcome: 'VENCIDO_PAGADO', orderId: 'ord1', folio: 'W4K7', pagado: true }
    ;(yaLlegoPagado as jest.Mock).mockResolvedValueOnce(d)
    const { req, res, next } = mock()
    await ctrl.yaLlegoDePagado(req, res, next)
    expect(yaLlegoPagado).toHaveBeenCalledWith({ venueId: 'v1', orderId: 'ord1', staffId: 'staff1', autorizacion: undefined })
    expect(res.status).not.toHaveBeenCalled()
    expect(res.json).toHaveBeenCalledWith({ success: true, data: d })

    const falla = Object.assign(new Error('No encontramos ese pedido.'), { statusCode: 404, code: 'ORDER_NOT_FOUND' })
    ;(yaLlegoPagado as jest.Mock).mockRejectedValueOnce(falla)
    const otra = mock()
    await ctrl.yaLlegoDePagado(otra.req, otra.res, otra.next)
    expect(otra.next).toHaveBeenCalledWith(falla)
  })

  it('F12 4b: «Ya llegó» sin cuerpo (la primera vez) no inventa total ni beneficios; un error del servicio (p. ej. el 404) va a next', async () => {
    ;(yaLlegoService as jest.Mock).mockResolvedValueOnce({ outcome: 'CANCELADO', folio: 'W4K7' })
    const primera = mock()
    primera.req.params = { venueId: 'v1', guardadoId: 'g1' }
    await ctrl.yaLlego(primera.req, primera.res, primera.next)
    const [p] = (yaLlegoService as jest.Mock).mock.lastCall
    expect(p).toMatchObject({ venueId: 'v1', guardadoId: 'g1', staffId: 'staff1' })
    expect(p.totalAceptado).toBeUndefined()
    expect(p.quitarBeneficios).toBeUndefined()

    const falla = Object.assign(new Error('Pedido guardado no encontrado'), { statusCode: 404, code: 'GUARDADO_NOT_FOUND' })
    ;(yaLlegoService as jest.Mock).mockRejectedValueOnce(falla)
    const otra = mock()
    otra.req.params = { venueId: 'v1', guardadoId: 'g1' }
    await ctrl.yaLlego(otra.req, otra.res, otra.next)
    expect(otra.next).toHaveBeenCalledWith(falla)
    expect(otra.res.json).not.toHaveBeenCalled()
  })

  it('pedir sin caja prendida: cancelar un guardado dice la puerta (CAJA o PANEL) y quién; todo desenlace es 200; el 404 va a next', async () => {
    for (const [handler, por] of [
      [ctrl.cancelarGuardado, 'CAJA'],
      [ctrl.cancelarGuardadoPanel, 'PANEL'],
    ] as const) {
      for (const outcome of ['CANCELADO', 'CANCELADO_POR_CLIENTA', 'YA_LLEGO', 'VENCIDO']) {
        ;(cancelarGuardadoService as jest.Mock).mockResolvedValueOnce({ outcome })
        const { req, res, next } = mock()
        req.params = { venueId: 'v1', guardadoId: 'g1' }
        await handler(req, res, next)
        expect(cancelarGuardadoService).toHaveBeenLastCalledWith({ venueId: 'v1', guardadoId: 'g1', por, staffId: 'staff1' })
        expect(res.status).not.toHaveBeenCalled()
        expect(res.json).toHaveBeenCalledWith({ success: true, data: { outcome } })
      }
    }
    const falla = Object.assign(new Error('Pedido guardado no encontrado'), { statusCode: 404, code: 'GUARDADO_NOT_FOUND' })
    ;(cancelarGuardadoService as jest.Mock).mockRejectedValueOnce(falla)
    const { req, res, next } = mock()
    req.params = { venueId: 'v1', guardadoId: 'g1' }
    await ctrl.cancelarGuardado(req, res, next)
    expect(next).toHaveBeenCalledWith(falla)
    expect(res.json).not.toHaveBeenCalled()
  })
})

/**
 * F12 4b: «Ya llegó» abre la cuenta del folio, así que pide lo mismo que cobrarlo: `payments:create` Y `orders:update`. La ruta
 * REAL de la app, con el middleware y la resolución del rol reales.
 */
describe('POST /guardados/:guardadoId/ya-llego: los dos permisos de cobrar un folio', () => {
  beforeEach(() => prismaMock.venueSettings.findUnique.mockResolvedValue(null))

  /** Las capas de permiso de la ruta real, corridas en orden como Express: la segunda sólo si la primera dejó pasar. */
  const pasar = async () => {
    const permisos = capasDePermiso('/guardados/:guardadoId/ya-llego', ['payments:create', 'orders:update'])
    const res: any = {}
    res.status = jest.fn(() => res)
    res.json = jest.fn(() => res)
    const req: any = {
      params: { venueId: 'v1', guardadoId: 'g1' },
      body: {},
      headers: {},
      authContext: { userId: 'staff1' },
      method: 'POST',
      originalUrl: '/api/v1/mobile/venues/v1/online-orders/guardados/g1/ya-llego',
      get: () => undefined,
    }
    for (const permiso of permisos) {
      const next = jest.fn()
      await permiso(req, res, next)
      // `conAutorizacionAtada` encadena los dos `checkPermission` sin esperar al segundo: se deja terminar la cadena.
      await new Promise(s => setImmediate(s))
      if (next.mock.calls.length === 0) return { paso: false, res }
    }
    return { paso: true, res }
  }

  it('una cajera pasa las dos', async () => {
    expect((await pasar()).paso).toBe(true)
  })

  it('cocina (mueve pedidos pero no cobra: orders:update sin payments:create) ⇒ 403 pidiendo payments:create', async () => {
    prismaMock.staffVenue.findUnique.mockResolvedValue(enElNegocio('KITCHEN') as any)
    const { paso, res } = await pasar()
    expect(paso).toBe(false)
    expect(res.status).toHaveBeenCalledWith(403)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ required: 'payments:create' }))
  })
})

/**
 * Founder, 16-oct: pausar desde el piso es de gerente para arriba. La ruta REAL de la app pasa por
 * `checkPermission('online-orders:pause')` (el middleware real, con la resolución real del rol), así que el PIN del gerente que
 * ya tiene el POS (`x-permission-override`) la cubre sin nada nuevo.
 */
describe('POST /pause: permiso propio y PIN del gerente', () => {
  beforeEach(() => prismaMock.venueSettings.findUnique.mockResolvedValue(null))

  const permisoDeLaPausa = () => {
    const capa = (mobileRouter as any).stack.find((l: any) => l.route?.path === '/pause' && l.route.methods.post)
    const conPermiso = capa.route.stack.map((s: any) => s.handle).filter((h: any) => h.requiredPermission)
    expect(conPermiso.map((h: any) => h.requiredPermission)).toEqual(['online-orders:pause'])
    return conPermiso[0]
  }
  const pedir = (headers: Record<string, string> = {}) => {
    const res: any = {}
    res.status = jest.fn(() => res)
    res.json = jest.fn(() => res)
    const req: any = {
      params: { venueId: 'v1' },
      headers,
      authContext: { userId: 'staff1' },
      method: 'POST',
      originalUrl: '/api/v1/mobile/venues/v1/online-orders/pause',
      get: () => undefined,
    }
    return { req, res, next: jest.fn() }
  }

  it('una cajera recibe 403 (con `overridable` si el negocio activó el PIN, para que el POS lo pida)', async () => {
    prismaMock.venueSettings.findUnique.mockResolvedValue({ managerPinOverrideEnabled: true } as any)
    const { req, res, next } = pedir()
    await permisoDeLaPausa()(req, res, next)
    expect(next).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(403)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ required: 'online-orders:pause', overridable: true }))
  })

  it('un gerente pasa', async () => {
    prismaMock.staffVenue.findUnique.mockResolvedValue(enElNegocio('MANAGER') as any)
    const { req, res, next } = pedir()
    await permisoDeLaPausa()(req, res, next)
    expect(next).toHaveBeenCalled()
    expect(res.status).not.toHaveBeenCalled()
  })

  it('una cajera a la que el negocio le dio online-orders:pause pasa (se puede otorgar por rol)', async () => {
    prismaMock.venueRolePermission.findUnique.mockResolvedValue({ permissions: ['online-orders:pause'], deniedPermissions: [] } as any)
    const { req, res, next } = pedir()
    await permisoDeLaPausa()(req, res, next)
    expect(next).toHaveBeenCalled()
  })

  it('una cajera con el PIN del gerente (token consumido para online-orders:pause) pasa', async () => {
    prismaMock.venueSettings.findUnique.mockResolvedValue({ managerPinOverrideEnabled: true } as any)
    prismaMock.permissionOverride.updateMany.mockResolvedValue({ count: 1 } as any)
    prismaMock.permissionOverride.findUnique.mockResolvedValue({ authorizedById: 'sv_gerente' } as any)
    const { req, res, next } = pedir({ 'x-permission-override': 'tok_gerente' })
    await permisoDeLaPausa()(req, res, next)
    expect(next).toHaveBeenCalled()
    expect(res.status).not.toHaveBeenCalled()
    expect((prismaMock.permissionOverride.updateMany.mock.calls[0][0] as any).where).toMatchObject({
      token: 'tok_gerente',
      venueId: 'v1',
      permission: 'online-orders:pause',
    })
    expect(req.authContext.overrideAuthorizedBy).toBe('sv_gerente')
  })
})

describe('toPay (tienda híbrida T12)', () => {
  const TO_PAY = { 'x-online-orders-to-pay': '1' }
  it('la cabecera x-online-orders-to-pay: 1 toca el latido DESPUÉS de listar, sólo si la sesión tiene payments:create', async () => {
    const { req, res, next } = mock({ query: { section: 'toPay' }, headers: TO_PAY })
    await ctrl.toPay(req, res, next)
    expect(listFolios).toHaveBeenCalledWith({ venueId: 'v1', section: 'toPay' })
    expect(touchToPayPoll).toHaveBeenCalledWith('v1')
    expect((listFolios as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan((touchToPayPoll as jest.Mock).mock.invocationCallOrder[0])
    expect(touchInboxPoll).not.toHaveBeenCalled()
    expect(res.json).toHaveBeenCalledWith({ success: true, data: { ...FOLIOS, store: TIENDA_ABIERTA } })
  })

  it('m8: el panel (toPayPanel) nunca late, aunque mande la cabecera', async () => {
    const { req, res, next } = mock({ headers: TO_PAY })
    await ctrl.toPayPanel(req, res, next)
    expect(listFolios).toHaveBeenCalled()
    expect(touchToPayPoll).not.toHaveBeenCalled()
  })

  it('sin la cabecera no late', async () => {
    const { req, res, next } = mock()
    await ctrl.toPay(req, res, next)
    expect(touchToPayPoll).not.toHaveBeenCalled()
  })

  it('una sesión sin payments:create (VIEWER) mira sin latir', async () => {
    prismaMock.staffVenue.findUnique.mockResolvedValue(enElNegocio('VIEWER') as any)
    const { req, res, next } = mock({ headers: TO_PAY })
    await ctrl.toPay(req, res, next)
    expect(touchToPayPoll).not.toHaveBeenCalled()
    expect(res.json).toHaveBeenCalled()
  })

  it('una suplantación (sólo lectura) no late aunque el rol suplantado cobre', async () => {
    const { req, res, next } = mock({ headers: TO_PAY })
    req.authContext.isImpersonating = true
    await ctrl.toPay(req, res, next)
    expect(touchToPayPoll).not.toHaveBeenCalled()
  })

  it('pasa section y cursor a la lista; un fallo del latido no le cuesta la lista a la caja', async () => {
    ;(touchToPayPoll as jest.Mock).mockRejectedValue(new Error('db'))
    const { req, res, next } = mock({ query: { section: 'toDeliver', cursor: 'c' }, headers: TO_PAY })
    await ctrl.toPay(req, res, next)
    expect(listFolios).toHaveBeenCalledWith({ venueId: 'v1', section: 'toDeliver', cursor: 'c' })
    expect(next).not.toHaveBeenCalled()
    expect(res.json).toHaveBeenCalled()
  })
})

/**
 * D661 (r4 #4, Ruling 7): la caja ACTUALIZADA que sabe avisar los pedidos pagados en línea manda `x-online-orders-card-alert: 1`. Su
 * latido sólo cuenta de quien puede ABRIR (= cobrar) esos pedidos: `orders:update`. Dice además si la respuesta que recibió fue
 * RÁPIDA (`pollSeconds` <= 30): sólo así la tienda ofrece la tarjeta en «Nadie».
 */
describe('toPay · el latido de la caja que avisa (D661)', () => {
  const RAPIDA = { ...FOLIOS, pollSeconds: 30 }
  const AMBAS = { 'x-online-orders-to-pay': '1', 'x-online-orders-card-alert': '1' }
  beforeEach(() => (listFolios as jest.Mock).mockResolvedValue(RAPIDA))

  it('con la cabecera y permiso orders:update (el que abre) se escribe lastCardAlertPollAt; sin ella o sin ese permiso, no', async () => {
    // Una cajera (orders:update) con la cabecera: late.
    const con = mock({ headers: AMBAS })
    await ctrl.toPay(con.req, con.res, con.next)
    expect(touchCardAlertPoll).toHaveBeenCalledTimes(1)
    expect(touchCardAlertPoll).toHaveBeenCalledWith('v1', true)
    // Sin la cabecera (una caja vieja, que no sabe avisar): no late, aunque sí late «por cobrar».
    ;(touchCardAlertPoll as jest.Mock).mockClear()
    const vieja = mock({ headers: { 'x-online-orders-to-pay': '1' } })
    await ctrl.toPay(vieja.req, vieja.res, vieja.next)
    expect(touchToPayPoll).toHaveBeenCalled()
    expect(touchCardAlertPoll).not.toHaveBeenCalled()
    // Con la cabecera pero sin orders:update (puede cobrar en caja, no abrir un pedido pagado en línea): no late la de tarjeta.
    prismaMock.staffVenue.findUnique.mockResolvedValue(enElNegocio('VIEWER') as any)
    prismaMock.venueRolePermission.findUnique.mockResolvedValue({ permissions: ['payments:create'], deniedPermissions: [] } as any)
    ;(touchToPayPoll as jest.Mock).mockClear()
    const sinAbrir = mock({ headers: AMBAS })
    await ctrl.toPay(sinAbrir.req, sinAbrir.res, sinAbrir.next)
    expect(touchToPayPoll).toHaveBeenCalledWith('v1')
    expect(touchCardAlertPoll).not.toHaveBeenCalled()
    // Suplantando (sólo lectura): tampoco.
    prismaMock.staffVenue.findUnique.mockResolvedValue(enElNegocio('CASHIER') as any)
    prismaMock.venueRolePermission.findUnique.mockResolvedValue(null)
    const suplanta = mock({ headers: AMBAS })
    suplanta.req.authContext.isImpersonating = true
    await ctrl.toPay(suplanta.req, suplanta.res, suplanta.next)
    expect(touchCardAlertPoll).not.toHaveBeenCalled()
    // Ruling 79: todas fueron respuestas RÁPIDAS: ninguna apaga la marca.
    expect(apagarMarcaRapida).not.toHaveBeenCalled()
  })

  it('Ruling 7: el latido dice si la respuesta fue RÁPIDA (pollSeconds <= 30); con la espera larga (600) es lento', async () => {
    const rapida = mock({ headers: AMBAS })
    await ctrl.toPay(rapida.req, rapida.res, rapida.next)
    ;(listFolios as jest.Mock).mockResolvedValue({ ...FOLIOS, pollSeconds: 600 })
    const lenta = mock({ headers: AMBAS })
    await ctrl.toPay(lenta.req, lenta.res, lenta.next)
    expect((touchCardAlertPoll as jest.Mock).mock.calls).toEqual([
      ['v1', true],
      ['v1', false],
    ])
    // Lo que la caja recibe es lo que se midió.
    expect(lenta.res.json).toHaveBeenCalledWith({ success: true, data: expect.objectContaining({ pollSeconds: 600 }) })
  })

  it('Ruling 7: primero el latido de folios (crea la fila de ajustes), después el de la caja que avisa (sólo la actualiza); ninguno sin listar bien', async () => {
    const { req, res, next } = mock({ headers: AMBAS })
    await ctrl.toPay(req, res, next)
    const orden = (f: unknown) => (f as jest.Mock).mock.invocationCallOrder[0]
    expect(orden(listFolios)).toBeLessThan(orden(touchToPayPoll))
    expect(orden(touchToPayPoll)).toBeLessThan(orden(touchCardAlertPoll))
    ;(touchCardAlertPoll as jest.Mock).mockClear()
    ;(listFolios as jest.Mock).mockRejectedValue(new Error('db'))
    const rota = mock({ headers: AMBAS })
    await ctrl.toPay(rota.req, rota.res, rota.next)
    expect(rota.next).toHaveBeenCalledWith(expect.any(Error))
    expect(touchCardAlertPoll).not.toHaveBeenCalled()
  })

  it('el panel nunca late como caja que avisa, aunque mande la cabecera; un fallo del latido no le cuesta la lista a la caja', async () => {
    const panel = mock({ headers: AMBAS })
    await ctrl.toPayPanel(panel.req, panel.res, panel.next)
    expect(touchCardAlertPoll).not.toHaveBeenCalled()
    ;(touchCardAlertPoll as jest.Mock).mockRejectedValue(new Error('db'))
    const caja = mock({ headers: AMBAS })
    await ctrl.toPay(caja.req, caja.res, caja.next)
    expect(caja.next).not.toHaveBeenCalled()
    expect(caja.res.json).toHaveBeenCalledWith({ success: true, data: { ...RAPIDA, store: TIENDA_ABIERTA } })
  })

  // D661 · A (Ruling 41): la caja que avisa sólo se duerme (600 s) si el servidor anotó su respuesta lenta, que es lo que apaga la
  // marca rápida con la que la tienda ofrece la tarjeta. Si no se pudo anotar, sigue en 30 s hasta que se anote.
  const LENTA = { ...FOLIOS, pollSeconds: 600 }

  it('D661 · A (Ruling 41): respuesta LENTA y la escritura que apaga la marca rápida falla → la caja recibe la cadencia rápida (30 s); anotada bien, 600 como hoy', async () => {
    ;(listFolios as jest.Mock).mockResolvedValue(LENTA)
    ;(touchCardAlertPoll as jest.Mock).mockRejectedValueOnce(new Error('se cayó la base'))
    const falla = mock({ headers: AMBAS })
    await ctrl.toPay(falla.req, falla.res, falla.next)
    expect(touchCardAlertPoll).toHaveBeenCalledWith('v1', false)
    expect(falla.next).not.toHaveBeenCalled()
    expect(falla.res.json).toHaveBeenCalledWith({ success: true, data: { ...LENTA, pollSeconds: 30, store: TIENDA_ABIERTA } })

    const sana = mock({ headers: AMBAS })
    await ctrl.toPay(sana.req, sana.res, sana.next)
    expect(sana.res.json).toHaveBeenCalledWith({ success: true, data: { ...LENTA, store: TIENDA_ABIERTA } })
  })

  it('D661 · A (Ruling 41): respuesta RÁPIDA y la escritura falla → nada cambia (la marca queda vieja: la tarjeta se ofrece menos, nunca más)', async () => {
    ;(touchCardAlertPoll as jest.Mock).mockRejectedValueOnce(new Error('se cayó la base'))
    const caja = mock({ headers: AMBAS })
    await ctrl.toPay(caja.req, caja.res, caja.next)
    expect(touchCardAlertPoll).toHaveBeenCalledWith('v1', true)
    expect(caja.res.json).toHaveBeenCalledWith({ success: true, data: { ...RAPIDA, store: TIENDA_ABIERTA } })
  })

  it('D661 · A (Ruling 41): respuesta LENTA y no se pudo leer si la caja puede abrir pedidos (falla la base al revisar su permiso) → tampoco se duerme: 30 s', async () => {
    ;(listFolios as jest.Mock).mockResolvedValue(LENTA)
    prismaMock.venueRolePermission.findUnique.mockRejectedValue(new Error('se cayó la base'))
    const caja = mock({ headers: AMBAS })
    await ctrl.toPay(caja.req, caja.res, caja.next)
    expect(caja.next).not.toHaveBeenCalled()
    expect(caja.res.json).toHaveBeenCalledWith({ success: true, data: { ...LENTA, pollSeconds: 30, store: TIENDA_ABIERTA } })

    expect(apagarMarcaRapida).not.toHaveBeenCalled()

    // Sin la cabecera la misma falla no cambia su cadencia: no lee ese permiso. Ruling 79: como la respuesta es lenta, apaga la marca
    // (sin anotar latido) y, apagada, se duerme. Desde el panel, nada.
    const vieja = mock({ headers: { 'x-online-orders-to-pay': '1' } })
    await ctrl.toPay(vieja.req, vieja.res, vieja.next)
    expect(apagarMarcaRapida).toHaveBeenCalledWith('v1')
    expect(vieja.res.json).toHaveBeenCalledWith({ success: true, data: { ...LENTA, store: TIENDA_ABIERTA } })
    const panel = mock({ headers: AMBAS })
    await ctrl.toPayPanel(panel.req, panel.res, panel.next)
    expect(panel.res.json).toHaveBeenCalledWith({ success: true, data: { ...LENTA, store: TIENDA_ABIERTA } })
    expect(apagarMarcaRapida).toHaveBeenCalledTimes(1)
    expect(touchCardAlertPoll).not.toHaveBeenCalled()
  })

  it('D661 · A (Ruling 41 y 79): una caja que avisa pero NO puede abrir pedidos (sin orders:update, leído bien) no anota latido; con respuesta lenta sólo apaga la marca y sigue con su cadencia', async () => {
    ;(listFolios as jest.Mock).mockResolvedValue(LENTA)
    prismaMock.staffVenue.findUnique.mockResolvedValue(enElNegocio('VIEWER') as any)
    const caja = mock({ headers: AMBAS })
    await ctrl.toPay(caja.req, caja.res, caja.next)
    expect(touchCardAlertPoll).not.toHaveBeenCalled()
    expect(apagarMarcaRapida).toHaveBeenCalledWith('v1')
    expect(caja.res.json).toHaveBeenCalledWith({ success: true, data: { ...LENTA, store: TIENDA_ABIERTA } })
  })

  // D661 · A (Ruling 79): una caja que avisó y después sondea SIN la cabecera (WINDOWS sin foco, Ruling 48; la TPV cobrando o en su
  // pantalla de bloqueo, Ruling 68) también se duerme 600 s si la respuesta es lenta: la marca rápida se apaga igual, sin anotar latido.
  it('D661 · A (Ruling 79): sin la cabecera y respuesta LENTA → apaga la marca (sin anotar latido) y se duerme (600)', async () => {
    ;(listFolios as jest.Mock).mockResolvedValue(LENTA)
    const caja = mock({ headers: { 'x-online-orders-to-pay': '1' } })
    await ctrl.toPay(caja.req, caja.res, caja.next)
    expect(apagarMarcaRapida).toHaveBeenCalledTimes(1)
    expect(apagarMarcaRapida).toHaveBeenCalledWith('v1')
    expect(touchCardAlertPoll).not.toHaveBeenCalled()
    expect(caja.res.json).toHaveBeenCalledWith({ success: true, data: { ...LENTA, store: TIENDA_ABIERTA } })
    // Una sesión sin permiso alguno de abrir (suplantando, de sólo lectura) apaga igual: la cadencia es del negocio, no de la sesión.
    const suplanta = mock({ headers: { 'x-online-orders-to-pay': '1' } })
    suplanta.req.authContext.isImpersonating = true
    await ctrl.toPay(suplanta.req, suplanta.res, suplanta.next)
    expect(apagarMarcaRapida).toHaveBeenCalledTimes(2)
  })

  it('D661 · A (Ruling 79): sin la cabecera, respuesta LENTA y la marca no se pudo apagar → 30 s, como el Ruling 41', async () => {
    ;(listFolios as jest.Mock).mockResolvedValue(LENTA)
    ;(apagarMarcaRapida as jest.Mock).mockRejectedValueOnce(new Error('se cayó la base'))
    const caja = mock({ headers: { 'x-online-orders-to-pay': '1' } })
    await ctrl.toPay(caja.req, caja.res, caja.next)
    expect(caja.next).not.toHaveBeenCalled()
    expect(caja.res.json).toHaveBeenCalledWith({ success: true, data: { ...LENTA, pollSeconds: 30, store: TIENDA_ABIERTA } })
  })

  it('D661 · A (Ruling 79): sin la cabecera y respuesta RÁPIDA, nada cambia; el panel, ni con respuesta lenta', async () => {
    const rapida = mock({ headers: { 'x-online-orders-to-pay': '1' } })
    await ctrl.toPay(rapida.req, rapida.res, rapida.next)
    expect(rapida.res.json).toHaveBeenCalledWith({ success: true, data: { ...RAPIDA, store: TIENDA_ABIERTA } })
    ;(listFolios as jest.Mock).mockResolvedValue(LENTA)
    const panel = mock({ headers: { 'x-online-orders-to-pay': '1' } })
    await ctrl.toPayPanel(panel.req, panel.res, panel.next)
    expect(panel.res.json).toHaveBeenCalledWith({ success: true, data: { ...LENTA, store: TIENDA_ABIERTA } })
    expect(apagarMarcaRapida).not.toHaveBeenCalled()
    expect(touchCardAlertPoll).not.toHaveBeenCalled()
  })
})

/**
 * Pedir sin caja prendida (§3.9, Task 6a): cada consulta de «Por pagar» de una app anota la señal de su caja. La caja nueva manda
 * `x-online-orders-al-llegar: 1` (CAPAZ si cobra y abre pedidos; si no, SIN_PERMISO); la vieja sólo `x-online-orders-to-pay: 1` (VIEJA,
 * sólo si cobra). La respuesta no cambia en 6a, y un fallo al anotar nunca le cuesta la lista a la caja.
 */
describe('toPay · la señal de la caja (al llegar, 6a)', () => {
  const NUEVA = { 'x-online-orders-al-llegar': '1', 'x-online-orders-to-pay': '1' }
  const VIEJA = { 'x-online-orders-to-pay': '1' }
  const anotada = () => (anotarSenalDeCaja as jest.Mock).mock.calls.map(c => c[0])

  it('caja nueva de una cajera (cobra y abre pedidos): CAPAZ, con la hora de entrada, el aparato y la versión de ANDROID', async () => {
    ;(terminalDeLaCaja as jest.Mock).mockResolvedValue('t-pos')
    const { req, res, next } = mock({ headers: { ...NUEVA, 'x-device-id': 'android-abc', 'x-app-version': '2.26.0' } })
    await ctrl.toPay(req, res, next)
    expect(terminalDeLaCaja).toHaveBeenCalledWith('v1', { serial: null, deviceId: 'android-abc' })
    expect(anotada()).toEqual([
      {
        venueId: 'v1',
        deviceKey: 'android-abc',
        staffId: 'staff1',
        tipo: 'CAPAZ',
        at: expect.any(Date),
        terminalId: 't-pos',
        appVersion: '2.26.0',
      },
    ])
  })

  it('la cabecera nueva cuenta aunque no venga x-online-orders-to-pay (y entonces no late)', async () => {
    const { req, res, next } = mock({ headers: { 'x-online-orders-al-llegar': '1' } })
    await ctrl.toPay(req, res, next)
    expect(anotada().map(a => a.tipo)).toEqual(['CAPAZ'])
    expect(touchToPayPoll).not.toHaveBeenCalled()
  })

  it('caja nueva sin orders:update (cobra pero no abre pedidos): SIN_PERMISO', async () => {
    prismaMock.staffVenue.findUnique.mockResolvedValue(enElNegocio('VIEWER') as any)
    prismaMock.venueRolePermission.findUnique.mockResolvedValue({ permissions: ['payments:create'], deniedPermissions: [] } as any)
    const { req, res, next } = mock({ headers: NUEVA })
    await ctrl.toPay(req, res, next)
    expect(anotada().map(a => a.tipo)).toEqual(['SIN_PERMISO'])
  })

  it('caja nueva sin payments:create (cocina): SIN_PERMISO', async () => {
    prismaMock.staffVenue.findUnique.mockResolvedValue(enElNegocio('KITCHEN') as any)
    const { req, res, next } = mock({ headers: NUEVA })
    await ctrl.toPay(req, res, next)
    expect(anotada().map(a => a.tipo)).toEqual(['SIN_PERMISO'])
  })

  it('TPV vieja (PAX o Nexgo): VIEJA con su serial como aparato y su X-App-Version-Name', async () => {
    ;(terminalDeLaCaja as jest.Mock).mockResolvedValue('t-pax')
    const { req, res, next } = mock({
      headers: {
        ...VIEJA,
        'x-device-id': '',
        'x-terminal-serial': 'AVQD-2840744167',
        'x-app-version-name': '2.21.3-nexgo-prod',
        'x-app-version-code': '221',
      },
    })
    await ctrl.toPay(req, res, next)
    expect(terminalDeLaCaja).toHaveBeenCalledWith('v1', { serial: 'AVQD-2840744167', deviceId: null })
    expect(anotada()).toEqual([
      expect.objectContaining({ deviceKey: 'AVQD-2840744167', tipo: 'VIEJA', terminalId: 't-pax', appVersion: '2.21.3-nexgo-prod' }),
    ])
  })

  it('sin serial ni x-device-id el aparato es la persona (staff:<id>)', async () => {
    const { req, res, next } = mock({ headers: { ...VIEJA, 'x-device-id': '' } })
    await ctrl.toPay(req, res, next)
    expect(terminalDeLaCaja).toHaveBeenCalledWith('v1', { serial: null, deviceId: null })
    expect(anotada()).toEqual([expect.objectContaining({ deviceKey: 'staff:staff1', tipo: 'VIEJA', appVersion: null })])
  })

  it('caja vieja sin payments:create no se anota (nunca sale en el aviso)', async () => {
    prismaMock.staffVenue.findUnique.mockResolvedValue(enElNegocio('KITCHEN') as any)
    const { req, res, next } = mock({ headers: VIEJA })
    await ctrl.toPay(req, res, next)
    expect(anotarSenalDeCaja).not.toHaveBeenCalled()
  })

  it('sin cabeceras, el panel o una suplantación no anotan nada', async () => {
    const sin = mock()
    await ctrl.toPay(sin.req, sin.res, sin.next)
    const panel = mock({ headers: NUEVA })
    await ctrl.toPayPanel(panel.req, panel.res, panel.next)
    const suplanta = mock({ headers: NUEVA })
    suplanta.req.authContext.isImpersonating = true
    await ctrl.toPay(suplanta.req, suplanta.res, suplanta.next)
    expect(anotarSenalDeCaja).not.toHaveBeenCalled()
  })

  it('la caja vieja recibe la respuesta de hoy: la lista se pide sin la sección nueva (6b la pide sólo la cabecera nueva)', async () => {
    const hoy = mock({ headers: VIEJA })
    await ctrl.toPay(hoy.req, hoy.res, hoy.next)
    expect(listFolios).toHaveBeenCalledWith({ venueId: 'v1' })
    expect(hoy.res.json).toHaveBeenCalledWith({ success: true, data: { ...FOLIOS, store: TIENDA_ABIERTA } })
  })

  it('si la base no deja leer los permisos, no anota nada (un tropiezo no marca «sin permiso» a la cajera) y responde igual', async () => {
    prismaMock.staffVenue.findUnique.mockRejectedValue(new Error('db'))
    const { req, res, next } = mock({ headers: NUEVA })
    await ctrl.toPay(req, res, next)
    expect(anotarSenalDeCaja).not.toHaveBeenCalled()
    expect(next).not.toHaveBeenCalled()
    expect(res.json).toHaveBeenCalled()
  })

  it('si falla anotar (o ubicar el aparato), la caja recibe su lista igual', async () => {
    const sana = mock({ headers: VIEJA })
    await ctrl.toPay(sana.req, sana.res, sana.next)
    ;(anotarSenalDeCaja as jest.Mock).mockRejectedValue(new Error('db'))
    const falla = mock({ headers: VIEJA })
    await ctrl.toPay(falla.req, falla.res, falla.next)
    ;(terminalDeLaCaja as jest.Mock).mockRejectedValue(new Error('db'))
    const sinAparato = mock({ headers: NUEVA })
    await ctrl.toPay(sinAparato.req, sinAparato.res, sinAparato.next)
    expect(falla.next).not.toHaveBeenCalled()
    expect(sinAparato.next).not.toHaveBeenCalled()
    expect(falla.res.json.mock.calls).toEqual(sana.res.json.mock.calls)
    expect(sinAparato.res.json.mock.calls).toEqual(sana.res.json.mock.calls)
  })

  it('R2-5: con la escritura de la señal colgada, la caja recibe su lista igual (nueva, vieja y con la función apagada)', async () => {
    ;(anotarSenalDeCaja as jest.Mock).mockReturnValue(new Promise(() => {}))
    const apagada = { status: 'OPEN', reason: null, config: { pausedUntil: null, manualPause: false, prepareOnArrival: false } }
    for (const [headers, estado] of [
      [NUEVA, null],
      [VIEJA, null],
      [NUEVA, apagada],
    ] as const) {
      if (estado) (getAcceptingStatus as jest.Mock).mockResolvedValue(estado)
      const { req, res, next } = mock({ headers })
      let reloj: NodeJS.Timeout | undefined
      const contesto = await Promise.race([
        ctrl.toPay(req, res, next).then(() => true),
        new Promise(r => (reloj = setTimeout(() => r(false), 200))),
      ])
      clearTimeout(reloj)
      expect(contesto).toBe(true)
      expect(next).not.toHaveBeenCalled()
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }))
    }
    expect(anotada().map(a => a.tipo)).toEqual(['CAPAZ', 'VIEJA', 'CAPAZ'])
  })
})

/**
 * Tarjeta con la caja apagada (hz:be9ff982:D1, Task 3): la caja CAPAZ de la fase 1 que además manda `x-online-orders-pagados-al-llegar: 1`
 * anota, EN LA MISMA señal de caja de la fase 1, que sabe mostrar los pagados que esperan «Ya llegó» (`pagados: true`). Va por la misma
 * escritura sin esperar (sin llamada nueva), y un fallo no le cuesta la lista a la caja. La TPV monta este mismo manejador.
 */
describe('toPay · la caja que muestra los pagados (Task 3)', () => {
  const NUEVA = { 'x-online-orders-al-llegar': '1', 'x-online-orders-to-pay': '1' }
  const CON_PAGADOS = { ...NUEVA, 'x-online-orders-pagados-al-llegar': '1' }
  const anotada = () => (anotarSenalDeCaja as jest.Mock).mock.calls.map(c => c[0])

  it('las dos cabeceras y una caja CAPAZ: la misma señal lleva pagados: true', async () => {
    const { req, res, next } = mock({ headers: CON_PAGADOS })
    await ctrl.toPay(req, res, next)
    expect(anotarSenalDeCaja).toHaveBeenCalledTimes(1)
    expect(anotada()).toEqual([expect.objectContaining({ venueId: 'v1', tipo: 'CAPAZ', pagados: true })])
    expect(res.json).toHaveBeenCalledWith({ success: true, data: { ...FOLIOS, store: TIENDA_ABIERTA } })
  })

  it('la caja CAPAZ de la fase 1 (sin la cabecera nueva): la señal va igual que antes, SIN pagados', async () => {
    const { req, res, next } = mock({ headers: NUEVA })
    await ctrl.toPay(req, res, next)
    expect(anotada()).toEqual([expect.objectContaining({ tipo: 'CAPAZ' })])
    expect(anotada()[0]).not.toHaveProperty('pagados')
  })

  it('sólo la cabecera nueva (sin la de la fase 1): no hay señal de caja capaz ni pagados', async () => {
    const { req, res, next } = mock({ headers: { 'x-online-orders-to-pay': '1', 'x-online-orders-pagados-al-llegar': '1' } })
    await ctrl.toPay(req, res, next)
    expect(anotada()).toEqual([expect.objectContaining({ tipo: 'VIEJA' })])
    expect(anotada()[0]).not.toHaveProperty('pagados')
  })

  it('sin permiso para abrir pedidos (SIN_PERMISO) no es una caja capaz: no lleva pagados', async () => {
    prismaMock.staffVenue.findUnique.mockResolvedValue(enElNegocio('VIEWER') as any)
    prismaMock.venueRolePermission.findUnique.mockResolvedValue({ permissions: ['payments:create'], deniedPermissions: [] } as any)
    const { req, res, next } = mock({ headers: CON_PAGADOS })
    await ctrl.toPay(req, res, next)
    expect(anotada()).toEqual([expect.objectContaining({ tipo: 'SIN_PERMISO' })])
    expect(anotada()[0]).not.toHaveProperty('pagados')
  })

  it('el panel y una suplantación nunca anotan', async () => {
    const panel = mock({ headers: CON_PAGADOS })
    await ctrl.toPayPanel(panel.req, panel.res, panel.next)
    const suplanta = mock({ headers: CON_PAGADOS })
    suplanta.req.authContext.isImpersonating = true
    await ctrl.toPay(suplanta.req, suplanta.res, suplanta.next)
    expect(anotarSenalDeCaja).not.toHaveBeenCalled()
  })

  it('si la señal falla, la caja recibe su lista igual; y con la escritura colgada, la lista no la espera', async () => {
    const sana = mock({ headers: NUEVA })
    await ctrl.toPay(sana.req, sana.res, sana.next)
    ;(anotarSenalDeCaja as jest.Mock).mockRejectedValue(new Error('db'))
    const falla = mock({ headers: CON_PAGADOS })
    await ctrl.toPay(falla.req, falla.res, falla.next)
    expect(falla.next).not.toHaveBeenCalled()
    expect(falla.res.json.mock.calls).toEqual(sana.res.json.mock.calls)
    ;(anotarSenalDeCaja as jest.Mock).mockReturnValue(new Promise(() => {}))
    const { req, res, next } = mock({ headers: CON_PAGADOS })
    let reloj: NodeJS.Timeout | undefined
    const contesto = await Promise.race([
      ctrl.toPay(req, res, next).then(() => true),
      new Promise(r => (reloj = setTimeout(() => r(false), 200))),
    ])
    clearTimeout(reloj)
    expect(contesto).toBe(true)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }))
  })
})

/**
 * Shake al salir de clase (hz:a5bfc2b4:D1): la caja que muestra lo ya pagado que espera su hora manda `x-online-orders-salida: 1` y lo recibe
 * en «Por entregar» (`listFolios` con `salidas`). El panel no manda cabeceras (el CORS no las deja pasar): lo pide con `?salidas=1`.
 */
describe('toPay · la caja que muestra lo pagado que espera su salida', () => {
  const NUEVA = { 'x-online-orders-al-llegar': '1', 'x-online-orders-to-pay': '1' }
  const SALIDA = { 'x-online-orders-salida': '1' }
  const PAGADOS = { 'x-online-orders-pagados-al-llegar': '1' }
  const anotada = () => (anotarSenalDeCaja as jest.Mock).mock.calls.map(c => c[0])

  it('🔴 cada señal va por su lado: la de salidas no lleva la de pagados, ni al revés', async () => {
    for (const [headers, dice] of [
      [{ ...NUEVA, ...SALIDA }, { salida: true }],
      [{ ...NUEVA, ...PAGADOS }, { pagados: true }],
      [
        { ...NUEVA, ...PAGADOS, ...SALIDA },
        { pagados: true, salida: true },
      ],
      [NUEVA, {}],
    ] as const) {
      ;(anotarSenalDeCaja as jest.Mock).mockClear()
      const { req, res, next } = mock({ headers })
      await ctrl.toPay(req, res, next)
      const [{ tipo, pagados, salida }] = anotada()
      expect(anotada()).toHaveLength(1)
      expect({ tipo, pagados, salida }).toEqual({ tipo: 'CAPAZ', ...dice })
    }
  })

  it('sin la cabecera de la fase 1, o sin permiso para abrir pedidos, no la anota', async () => {
    const vieja = mock({ headers: { 'x-online-orders-to-pay': '1', ...SALIDA } })
    await ctrl.toPay(vieja.req, vieja.res, vieja.next)
    prismaMock.staffVenue.findUnique.mockResolvedValue(enElNegocio('KITCHEN') as any)
    const cocina = mock({ headers: { ...NUEVA, ...SALIDA } })
    await ctrl.toPay(cocina.req, cocina.res, cocina.next)
    expect(anotada().map(({ tipo, salida }) => ({ tipo, salida }))).toEqual([
      { tipo: 'VIEJA', salida: undefined },
      { tipo: 'SIN_PERMISO', salida: undefined },
    ])
  })

  it('la lista los pide sólo para ella: ni la caja vieja, ni la que sólo sabe de «pagados»', async () => {
    for (const [headers, espera] of [
      [
        { ...NUEVA, ...SALIDA },
        { venueId: 'v1', alLlegar: {}, salidas: true },
      ],
      [
        { ...NUEVA, ...PAGADOS },
        { venueId: 'v1', alLlegar: { pagados: true } },
      ],
      [NUEVA, { venueId: 'v1', alLlegar: {} }],
      [{ 'x-online-orders-to-pay': '1', ...SALIDA }, { venueId: 'v1' }],
      // Sin la cabecera de la fase 1, la de pagados sola no pide nada.
      [PAGADOS, { venueId: 'v1' }],
      [{}, { venueId: 'v1' }],
    ] as const) {
      ;(listFolios as jest.Mock).mockClear()
      // Una app no lo pide por la dirección: eso es del panel.
      const { req, res, next } = mock({ headers, query: { salidas: '1' } })
      await ctrl.toPay(req, res, next)
      expect(listFolios).toHaveBeenCalledWith(espera)
      expect(next).not.toHaveBeenCalled()
    }
  })

  it('el panel los pide con ?salidas=1, y sin él recibe lo de hoy (la cabecera no le cuenta)', async () => {
    const nuevo = mock({ query: { salidas: '1' } })
    await ctrl.toPayPanel(nuevo.req, nuevo.res, nuevo.next)
    expect(listFolios).toHaveBeenLastCalledWith({ venueId: 'v1', alLlegar: {}, salidas: true })
    const viejo = mock({ headers: { ...NUEVA, ...SALIDA, ...PAGADOS } })
    await ctrl.toPayPanel(viejo.req, viejo.res, viejo.next)
    expect(listFolios).toHaveBeenLastCalledWith({ venueId: 'v1', alLlegar: {} })
    expect(anotarSenalDeCaja).not.toHaveBeenCalled()
  })
})

/** Pedir sin caja prendida (6b, spec §3.6): quién recibe la sección «al llegar» y con qué búsqueda. */
describe('toPay · la sección al llegar (6b)', () => {
  const NUEVA = { 'x-online-orders-al-llegar': '1', 'x-online-orders-to-pay': '1' }
  const VIEJA = { 'x-online-orders-to-pay': '1' }

  it('caja nueva: pide la sección con la búsqueda, la sección y el cursor', async () => {
    const { req, res, next } = mock({ query: { section: 'alLlegar', cursor: 'c', q: 'ana' }, headers: NUEVA })
    await ctrl.toPay(req, res, next)
    expect(listFolios).toHaveBeenCalledWith({ venueId: 'v1', section: 'alLlegar', cursor: 'c', alLlegar: { q: 'ana' } })
    expect(next).not.toHaveBeenCalled()
  })

  it('caja nueva sin búsqueda: la sección sin q', async () => {
    const { req, res, next } = mock({ headers: NUEVA })
    await ctrl.toPay(req, res, next)
    expect(listFolios).toHaveBeenCalledWith({ venueId: 'v1', alLlegar: {} })
  })

  it('caja vieja (o sin cabeceras): ni la sección ni la búsqueda, aunque llegue un q', async () => {
    for (const headers of [VIEJA, {}]) {
      ;(listFolios as jest.Mock).mockClear()
      const { req, res, next } = mock({ query: { q: 'ana' }, headers })
      await ctrl.toPay(req, res, next)
      expect(listFolios).toHaveBeenCalledWith({ venueId: 'v1' })
    }
  })

  it('el panel ve la misma sección que la caja, sin cabecera y sin anotar', async () => {
    const { req, res, next } = mock({ query: { q: 'F-12' } })
    await ctrl.toPayPanel(req, res, next)
    expect(listFolios).toHaveBeenCalledWith({ venueId: 'v1', alLlegar: { q: 'F-12' } })
    expect(anotarSenalDeCaja).not.toHaveBeenCalled()
  })
})

/**
 * hz:1c2e2347:D4: abrir un pedido pagado con tarjeta en «Nadie» COBRA la tarjeta apartada, así que pide lo mismo que cobrar:
 * `payments:create` además del `orders:update` de la ruta (como «Ya llegó»). Cocina de fábrica (orders:update sin payments:create)
 * no abre ni cuenta como caja que avisa. Aceptar sin el campo (la aceptación de «Mi equipo») no cambia.
 */
describe('hz:1c2e2347:D4 · abrir y cobrar pide payments:create', () => {
  beforeEach(() => {
    prismaMock.venueSettings.findUnique.mockResolvedValue(null)
    ;(acceptOnlineOrder as jest.Mock).mockResolvedValue({ outcome: 'OK', status: 'ACCEPTED', estimatedReadyAt: 'x' })
  })
  const abrir = () => {
    const m = mock({ body: { abrirPagadoEnLinea: true } })
    Object.assign(m.req, {
      headers: {} as Record<string, string>,
      method: 'POST',
      originalUrl: '/api/v1/mobile/venues/v1/online-orders/ord1/accept',
      get: () => undefined,
    })
    return m
  }

  it('una cajera (payments:create) abre: se cobra como siempre', async () => {
    const a = abrir()
    await ctrl.accept(a.req, a.res, a.next)
    expect(acceptOnlineOrder).toHaveBeenCalledWith(expect.objectContaining({ orderId: 'ord1', abrirPagadoEnLinea: true }))
    expect(a.res.json).toHaveBeenCalledWith({ success: true, data: { status: 'ACCEPTED', estimatedReadyAt: 'x' } })
  })

  it('cocina (orders:update sin payments:create) ⇒ 403 pidiendo payments:create y no se cobra nada', async () => {
    prismaMock.staffVenue.findUnique.mockResolvedValue(enElNegocio('KITCHEN') as any)
    const a = abrir()
    await ctrl.accept(a.req, a.res, a.next)
    expect(acceptOnlineOrder).not.toHaveBeenCalled()
    expect(a.res.status).toHaveBeenCalledWith(403)
    expect(a.res.json).toHaveBeenCalledWith(expect.objectContaining({ required: 'payments:create' }))
    expect(a.next).not.toHaveBeenCalled()
  })

  it('cocina con el PIN del gerente para payments:create abre (el mismo PIN de siempre)', async () => {
    prismaMock.staffVenue.findUnique.mockResolvedValue(enElNegocio('KITCHEN') as any)
    prismaMock.venueSettings.findUnique.mockResolvedValue({ managerPinOverrideEnabled: true } as any)
    prismaMock.permissionOverride.updateMany.mockResolvedValue({ count: 1 } as any)
    prismaMock.permissionOverride.findUnique.mockResolvedValue({ authorizedById: 'sv_gerente' } as any)
    const a = abrir()
    a.req.headers['x-permission-override'] = 'tok_gerente'
    await ctrl.accept(a.req, a.res, a.next)
    expect((prismaMock.permissionOverride.updateMany.mock.calls[0][0] as any).where).toMatchObject({ permission: 'payments:create' })
    expect(acceptOnlineOrder).toHaveBeenCalledWith(expect.objectContaining({ abrirPagadoEnLinea: true }))
  })

  it('regresión: cocina acepta sin el campo (aceptar de «Mi equipo» sigue pidiendo sólo orders:update)', async () => {
    prismaMock.staffVenue.findUnique.mockResolvedValue(enElNegocio('KITCHEN') as any)
    const a = mock({ body: {} })
    await ctrl.accept(a.req, a.res, a.next)
    expect(acceptOnlineOrder).toHaveBeenCalledWith(expect.not.objectContaining({ abrirPagadoEnLinea: true }))
    expect(a.res.json).toHaveBeenCalledWith({ success: true, data: { status: 'ACCEPTED', estimatedReadyAt: 'x' } })
  })

  it('regresión: el panel nunca abre, aunque mande el campo (acceptPanel no pide payments:create ni cobra)', async () => {
    prismaMock.staffVenue.findUnique.mockResolvedValue(enElNegocio('KITCHEN') as any)
    const a = abrir()
    await ctrl.acceptPanel(a.req, a.res, a.next)
    expect(acceptOnlineOrder).toHaveBeenCalledWith(expect.not.objectContaining({ abrirPagadoEnLinea: true }))
  })

  /** Codex D4 r1 #4: la ruta REAL (`orders:update`) y luego el controlador (`payments:create`), en orden, como Express. */
  const porLaRuta = async () => {
    const deLaRuta = capasDePermiso('/:orderId/accept', ['orders:update'])
    const a = abrir()
    const next = jest.fn()
    await deLaRuta[0](a.req, a.res, next)
    if (next.mock.calls.length === 0) return a
    await ctrl.accept(a.req, a.res, a.next)
    return a
  }

  it('ruta real: anfitrión (ni orders:update ni payments:create) ⇒ 403 en la ruta y no se cobra', async () => {
    prismaMock.staffVenue.findUnique.mockResolvedValue(enElNegocio('HOST') as any)
    const a = await porLaRuta()
    expect(a.res.status).toHaveBeenCalledWith(403)
    expect(a.res.json).toHaveBeenCalledWith(expect.objectContaining({ required: 'orders:update' }))
    expect(acceptOnlineOrder).not.toHaveBeenCalled()
  })

  it('ruta real: cajera a la que el dueño le quitó payments:create (lista exacta) ⇒ 403 y no se cobra', async () => {
    prismaMock.staffVenue.findUnique.mockResolvedValue(enElNegocio('CASHIER') as any)
    // La lista exacta de fábrica de la cajera SIN `payments:create` (lo que guarda el editor nuevo al desmarcarlo).
    const fabrica = listaExacta('CASHIER', [])
    const sinCobrar = { ...fabrica, exactPermissions: fabrica.exactPermissions.filter(p => p !== 'payments:create') }
    expect(sinCobrar.exactPermissions).toContain('orders:update')
    prismaMock.venueRolePermission.findUnique.mockResolvedValue(sinCobrar as any)
    const a = await porLaRuta()
    expect(a.res.status).toHaveBeenCalledWith(403)
    expect(a.res.json).toHaveBeenCalledWith(expect.objectContaining({ required: 'payments:create' }))
    expect(acceptOnlineOrder).not.toHaveBeenCalled()
  })

  it('ruta real: cocina a la que el dueño le dio payments:create (lista exacta) abre y cobra', async () => {
    prismaMock.staffVenue.findUnique.mockResolvedValue(enElNegocio('KITCHEN') as any)
    prismaMock.venueRolePermission.findUnique.mockResolvedValue(listaExacta('KITCHEN', ['payments:create']) as any)
    const a = await porLaRuta()
    expect(acceptOnlineOrder).toHaveBeenCalledWith(expect.objectContaining({ abrirPagadoEnLinea: true }))
    expect(a.res.json).toHaveBeenCalledWith({ success: true, data: { status: 'ACCEPTED', estimatedReadyAt: 'x' } })
  })

  it('cocina con la cabecera de la caja que avisa NO late la marca de tarjeta (no puede abrirlas)', async () => {
    ;(listFolios as jest.Mock).mockResolvedValue({ ...FOLIOS, pollSeconds: 30 })
    prismaMock.staffVenue.findUnique.mockResolvedValue(enElNegocio('KITCHEN') as any)
    const k = mock({ headers: { 'x-online-orders-to-pay': '1', 'x-online-orders-card-alert': '1' } })
    await ctrl.toPay(k.req, k.res, k.next)
    expect(touchCardAlertPoll).not.toHaveBeenCalled()
    // Una cajera sí.
    prismaMock.staffVenue.findUnique.mockResolvedValue(enElNegocio('CASHIER') as any)
    const c = mock({ headers: { 'x-online-orders-to-pay': '1', 'x-online-orders-card-alert': '1' } })
    await ctrl.toPay(c.req, c.res, c.next)
    expect(touchCardAlertPoll).toHaveBeenCalledWith('v1', true)
  })

  /** Codex D4 r2 #2: de esta lista salen el timbre, el aviso y el contador de las tres apps (también de las viejas). */
  it('cocina no recibe los pagados en línea (no le suenan ni los cuenta); la cajera sí; un tropiezo al leer el permiso los deja', async () => {
    const tarjetas = [{ orderId: 'ord1', orderNumber: 'W1', customerName: 'Ana', total: '25.00', createdAt: 'x', cobrando: false }]
    ;(listFolios as jest.Mock).mockResolvedValue({ ...FOLIOS, pollSeconds: 30, tarjetasPorAbrir: tarjetas })
    const lista = async (role: string) => {
      prismaMock.staffVenue.findUnique.mockResolvedValue(enElNegocio(role) as any)
      const m = mock({ headers: { 'x-online-orders-to-pay': '1' } })
      await ctrl.toPay(m.req, m.res, m.next)
      return m.res.json.mock.calls[0][0].data.tarjetasPorAbrir
    }
    expect(await lista('KITCHEN')).toEqual([])
    expect(await lista('CASHIER')).toEqual(tarjetas)
    // Cocina a la que el dueño le dio cobrar (lista exacta): sí los ve.
    prismaMock.venueRolePermission.findUnique.mockResolvedValue(listaExacta('KITCHEN', ['payments:create']) as any)
    expect(await lista('KITCHEN')).toEqual(tarjetas)
    prismaMock.venueRolePermission.findUnique.mockReset()
    // La base no deja leer el puesto: la lista se queda (abrir lo vuelve a frenar el servidor).
    prismaMock.staffVenue.findUnique.mockRejectedValue(new Error('db'))
    const m = mock({ headers: { 'x-online-orders-to-pay': '1' } })
    await ctrl.toPay(m.req, m.res, m.next)
    expect(m.res.json.mock.calls[0][0].data.tarjetasPorAbrir).toEqual(tarjetas)
  })
})
