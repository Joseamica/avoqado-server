// tests/integration/online-ordering/tarjetaAlLlegar.integration.test.ts
/**
 * Integration (REAL DB) — hz:be9ff982:D1: confirmar la tarjeta que se pagó AL PEDIR con la caja apagada. El borrador nace como pedido
 * pagado en espera (`AWAITING_ARRIVAL`) con su cargo `CAPTURING` en la misma transacción, y se cobra después del commit. Lo que los
 * simulacros no prueban: qué ve OTRA conexión cuando sale la captura, el reloj leído bajo el candado real de admisión, el folio contra
 * la base y que, si el proceso muere antes o después de Stripe, el conciliador lo termine sin cobrar dos veces.
 * Stripe es un doble con su estado por PaymentIntent (nunca el de verdad). El negocio de prueba: `alLlegar.mundo.ts`.
 * Al terminar: cobrado, la venta queda pagada y cerrada y el pedido sigue en espera, sin comanda, inventario ni aviso; sin cobrar, se
 * cierra como un cobro fallido y los beneficios regresan.
 */
import { Prisma } from '@prisma/client'
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import Stripe from 'stripe'
import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import { socketManager } from '@/communication/sockets/managers/socketManager'
import { logAction } from '@/services/dashboard/activity-log.service'
import { StripeConnectProvider } from '@/services/payments/providers/stripe-connect.provider'
import { SIMULACION } from '@/services/online-ordering/beneficios.service'
import { cerrarCanceladasReleyendo } from '@/services/online-ordering/cancelledOrderSync'
import { yaLlegoPagado } from '@/services/online-ordering/alLlegar/yaLlegoPagado.service'
import { acceptCardOnlineOrder, failCapture, finishCapture } from '@/services/online-ordering/card/capture.service'
import { confirmCardAuthorization } from '@/services/online-ordering/card/confirm.service'
import { createCardOnlineDraft } from '@/services/online-ordering/card/draft.service'
import { reconcileCardCharges, visitEarlyNadieDrafts } from '@/services/online-ordering/card/reconcile.service'
import {
  cerrarFoliosDelDiaTerminado,
  leerPedidosVencidos,
  listFolios,
  syncPaidClosedFolios,
  syncPaidFolios,
} from '@/services/online-ordering/folios.service'
import { ventanaAlLlegar } from '@/services/online-ordering/hours'
import { listInbox } from '@/services/online-ordering/inbox.service'
import { notifyOrderEvent } from '@/services/online-ordering/notifications.service'
import { abandonCardPayment, getTrackingByToken, lockAdmission } from '@/services/online-ordering/order.service'
import { generateOrderNumber } from '@/services/online-ordering/orderNumber'
import { generateTrackingToken } from '@/services/online-ordering/trackingToken'
import { emitOnlineOrderUpdated } from '@/services/online-ordering/traySocket'
import {
  acceptOnlineOrder,
  cancelOnlineOrderByCustomer,
  expireOnlineOrder,
  markOnlineOrderDelivered,
  markOnlineOrderReady,
  prepararYaMismo,
  rejectOnlineOrder,
} from '@/services/online-ordering/transitions.service'
import { buildCreditPackSnapshot } from '@/services/shared/creditPacksOnPaidOrder'
import { listarMisPedidos } from '@/services/public/customerPortal.public.service'
import { armarComandasTrasCommit } from '@/services/kds/kitchenTicketAuthoring.service'
import { HORARIO, TZ, dormir, hastaQue, mundoYaLlego } from './alLlegar.mundo'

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
jest.mock('@/services/kds/kitchenTicketAuthoring.service', () => ({
  ...jest.requireActual('@/services/kds/kitchenTicketAuthoring.service'),
  armarComandasTrasCommit: jest.fn(async () => undefined),
}))
jest.mock('@/services/superadmin/platformSettings.service', () => ({
  ...jest.requireActual('@/services/superadmin/platformSettings.service'),
  getVatRateBps: jest.fn(async () => 1600),
}))
// El folio es al azar: la prueba del choque lo fuerza; las demás usan el de verdad.
jest.mock('@/services/online-ordering/orderNumber', () => {
  const real = jest.requireActual('@/services/online-ordering/orderNumber')
  return { __esModule: true, generateOrderNumber: jest.fn(() => real.generateOrderNumber()) }
})
// Lo que pasa justo después de que el seguimiento buscó el pedido por su token y todavía no lo había.
// Ocupa el lugar de `extensionBaseReiniciada` en TODO el archivo: aquí no corre la limpieza de conexiones muertas tras un reinicio de la base.
// No importa: ningún caso reinicia la base, esa extensión sólo mira errores (no cambia ni repite consultas) y tiene su propia prueba
// (`tests/integration/shared/baseReiniciada.integration.test.ts`).
const mockGancho: { sinPedido: null | (() => Promise<unknown>) } = { sinPedido: null }
jest.mock('@/utils/baseReiniciada', () => ({
  ...jest.requireActual('@/utils/baseReiniciada'),
  extensionBaseReiniciada: {
    name: 'gancho-sin-pedido',
    query: {
      onlineOrder: {
        findUnique: async ({ args, query }: any) => {
          const fila = await query(args)
          const luego = mockGancho.sinPedido
          if (fila || !args.where.trackingToken || !luego) return fila
          mockGancho.sinPedido = null
          await luego()
          return fila
        },
      },
    },
  },
}))

jest.setTimeout(120_000)

const MIN = 60_000
const hace = (ms: number) => new Date(Date.now() - ms)
const DE_SIEMPRE = { timeoutMs: 60_000, maxNetworkRetries: 1 }

describe('hz:be9ff982:D1 · confirmar la tarjeta «al llegar» (integration, real DB)', () => {
  const m = mundoYaLlego({ clave: 'tarjeta', planSimulado: false, exento: true })
  let seq = 0

  // ── Stripe doble ──
  const pagos = new Map<string, string>() // sesión → PaymentIntent
  const pis = new Map<string, { estado: 'requires_capture' | 'succeeded' | 'canceled'; centavos: number; autorizado?: Date }>()
  /** El proceso muere justo después del commit: ni la captura ni su relectura llegan a Stripe. */
  let muerto = false
  /** El proceso muere después de que Stripe cobró y antes de escribir nada. */
  let muereTrasCobrar = false
  /** Stripe no cobra: el banco anula la tarjeta apartada. */
  let rechaza = false
  let authSpy: jest.SpyInstance
  let captureSpy: jest.SpyInstance
  let voidSpy: jest.SpyInstance
  const espias: jest.SpyInstance[] = []
  /** Lo que otra conexión lee en el instante en que sale cada captura. */
  const alCobrar: Array<{ pedido?: string; cargo?: string }> = []
  const leerPi = (pi: string) => {
    const s = pis.get(pi)!
    return {
      sessionStatus: 'complete',
      paymentIntentId: pi,
      piStatus: s.estado,
      amountCapturableCents: s.estado === 'requires_capture' ? s.centavos : 0,
      amountReceivedCents: s.estado === 'succeeded' ? s.centavos : 0,
      captureBefore: new Date(Date.now() + 7 * 24 * 60 * MIN),
      card: { brand: 'visa', last4: '4242', funding: 'credit' },
      paymentMethodType: 'card',
      authorizedAt: s.autorizado,
    }
  }
  const murio = () => Object.assign(new Error('el proceso murió'), { type: 'StripeConnectionError' })

  const cargo = (id: string) => prisma.onlineOrderCharge.findUniqueOrThrow({ where: { id } })
  const pedidoDe = async (chargeId: string) =>
    prisma.onlineOrder.findUniqueOrThrow({
      where: { id: (await cargo(chargeId)).onlineOrderId! },
      include: { order: true },
    })
  const capturasA = (pi: string) => captureSpy.mock.calls.filter(([, p]) => p.paymentIntentId === pi)
  const liberacionesA = (pi: string) => voidSpy.mock.calls.filter(([, p]) => p.paymentIntentId === pi)
  const ordenesDe = async (chargeId: string) =>
    prisma.order.count({ where: { venueId: m.venueId, externalId: ((await cargo(chargeId)).request as any).externalId } })
  const creados = () => (socketManager.broadcastToVenue as jest.Mock).mock.calls.filter(([, , d]) => d?.eventType === 'created')

  type Clienta = { id: string; phone: string }
  /** El borrador que deja la tienda con `modalidad: 'AL_LLEGAR'` (o, sin `alLlegar`, la tarjeta de ahora), por su servicio real. */
  const borrador = async (
    o: { clienta?: Clienta; now?: Date; deAhora?: boolean; premioId?: string; total?: string; llave?: string } = {},
  ) => {
    const now = o.now ?? new Date()
    const c = o.clienta ?? (await m.clienta())
    const v = ventanaAlLlegar(HORARIO, now, TZ)!
    const d = await createCardOnlineDraft(
      {
        venueId: m.venueId,
        venueSlug: `itest-yallego-tarjeta-${m.RUN}`,
        idempotencyKey: o.llave ?? `alllegar-tarjeta-${m.RUN}-${++seq}-`.padEnd(40, 'x'),
        items: [{ productId: m.productoP, quantity: 2 }],
        expectedTotal: o.total ?? '200.00',
        ...(o.premioId ? { beneficios: { premioId: o.premioId } } : {}),
        customer: { name: 'Clienta ITEST' },
        customerId: c.id,
        verifiedPhone: c.phone,
        now, // la misma hora con que se calculó `v`: si en medio daban las 20:00 o las 9:00, la ventana ya era otra
        ...(o.deAhora
          ? {}
          : { modalidad: 'AL_LLEGAR' as const, valeHastaVisto: v.valeHasta.toISOString(), abrimosVisto: v.abrimos?.toISOString() ?? null }),
      },
      { assertCanCreate: async () => {} },
    )
    const fila = await prisma.onlineOrderCharge.findUniqueOrThrow({ where: { trackingToken: d.trackingToken } })
    return { chargeId: fila.id, valeHasta: v.valeHasta, tienda: d }
  }
  /** La clienta paga su sesión: Stripe aparta la tarjeta a la hora `autorizado`. */
  const pagar = async (chargeId: string, autorizado = new Date()) => {
    const c = await cargo(chargeId)
    const pi = `pi_itest_alllegar_${m.RUN}_${++seq}`
    pagos.set(c.checkoutSessionId!, pi)
    pis.set(pi, { estado: 'requires_capture', centavos: new Prisma.Decimal(c.amount).times(100).toNumber(), autorizado })
    return pi
  }
  const pagado = async (o: Parameters<typeof borrador>[0] & { autorizado?: Date } = {}) => {
    const b = await borrador(o)
    return { ...b, pi: await pagar(b.chargeId, o.autorizado) }
  }
  /** Cambia hasta cuándo vale un borrador ya guardado. */
  const queValgaHasta = async (chargeId: string, valeHasta: Date) => {
    const request = (await cargo(chargeId)).request as any
    await prisma.onlineOrderCharge.update({
      where: { id: chargeId },
      data: { request: { ...request, alLlegar: { ...request.alLlegar, valeHasta: valeHasta.toISOString() } } },
    })
  }
  /** Una captura salió, una sola, con la clave de siempre y lo autorizado; nada se soltó. */
  const cobradoUnaVez = async (b: { chargeId: string; pi: string }) => {
    const { orderId } = await pedidoDe(b.chargeId)
    expect(capturasA(b.pi)).toHaveLength(1)
    const [, params] = capturasA(b.pi)[0]
    expect(params).toEqual({
      paymentIntentId: b.pi,
      amountCents: 20_000,
      applicationFeeCents: (await cargo(b.chargeId)).applicationFeeCents,
      idempotencyKey: `online-order:${orderId}:capture`,
    })
    expect(pis.get(b.pi)!.estado).toBe('succeeded')
    expect(liberacionesA(b.pi)).toHaveLength(0)
    await registrado(b)
  }
  /** Lo que Stripe cobró quedó escrito una sola vez: venta pagada y cerrada, y el pedido sigue en espera, sin nada para la cocina. */
  const registrado = async (b: { chargeId: string; pi: string }) => {
    const c = await cargo(b.chargeId)
    expect(c).toMatchObject({ status: 'CAPTURED', capturedAt: expect.any(Date), lastError: null })
    const oo = await pedidoDe(b.chargeId)
    expect(oo).toMatchObject({ status: 'AWAITING_ARRIVAL', arrivedAt: null, acceptedAt: null, estimatedReadyAt: null })
    const { orderId, order } = oo
    expect(order).toMatchObject({ status: 'COMPLETED', paymentStatus: 'PAID', completedAt: c.capturedAt, kitchenPendingAt: null })
    expect([Number(order.total), Number(order.paidAmount), Number(order.remainingBalance)]).toEqual([200, 200, 0])
    const pagosDe = await prisma.payment.findMany({ where: { venueId: m.venueId, orderId }, take: 5 })
    expect(pagosDe).toHaveLength(1)
    expect(pagosDe[0]).toMatchObject({
      status: 'COMPLETED',
      type: 'REGULAR',
      source: 'WEB',
      processor: 'stripe',
      processorId: b.pi,
      idempotencyKey: `online-order:${orderId}:capture`,
    })
    expect(Number(pagosDe[0].amount)).toBe(200)
    expect(await prisma.inventoryPosting.count({ where: { venueId: m.venueId, orderId } })).toBe(0)
    return { orderId, pago: pagosDe[0], cargo: c }
  }
  /** El proceso vuelve y el conciliador retoma el cargo que se quedó en duda hace 2 min. */
  const conciliar = async (chargeId: string) => {
    muerto = muereTrasCobrar = false
    await prisma.onlineOrderCharge.update({ where: { id: chargeId }, data: { updatedAt: hace(2 * MIN) } })
    await reconcileCardCharges(new Date(), read => read())
  }
  const meta = { staffId: null, estimatedMinutes: 15 }
  /** `lockExistingOrderForPayment`, por como empieza: Postgres recorta la consulta que enseña antes de su FOR UPDATE. */
  const CANDADO_DE_LA_ORDEN = /WITH RECURSIVE input AS/
  /** Stripe ya cobró y el proceso murió: cargo CAPTURING, sin `Payment`. */
  const cobradoSinRegistrar = async (o: Parameters<typeof pagado>[0] = {}) => {
    const b = await pagado(o)
    muereTrasCobrar = true
    await expect(confirmCardAuthorization(b.chargeId)).resolves.toBe('CREATED')
    muerto = muereTrasCobrar = false
    expect(pis.get(b.pi)!.estado).toBe('succeeded')
    const { orderId } = await pedidoDe(b.chargeId)
    expect((await cargo(b.chargeId)).status).toBe('CAPTURING')
    expect(await prisma.payment.count({ where: { venueId: m.venueId, orderId } })).toBe(0)
    return { ...b, orderId }
  }
  /** Se cerró como un cobro fallido (D661): cuenta cancelada, pedido rechazado, cargo sellado y ningún cobro. */
  const cerradoSinCobrar = async (b: { chargeId: string }) => {
    expect((await cargo(b.chargeId)).status).toBe('CAPTURE_FAILED')
    const oo = await pedidoDe(b.chargeId)
    expect(oo).toMatchObject({
      status: 'REJECTED',
      rejectReason: 'PAYMENT_FAILED',
      order: { status: 'CANCELLED', paymentStatus: 'PENDING' },
    })
    expect(await prisma.payment.count({ where: { venueId: m.venueId, orderId: oo.orderId } })).toBe(0)
  }
  /** Lo que salió por sockets: nunca el estado que las apps instaladas no conocen. */
  const sockets = () => (socketManager.broadcastToVenue as jest.Mock).mock.calls.map(([, , d]) => d)
  const liberadoSinPedido = async (b: { chargeId: string; pi: string }) => {
    expect(await cargo(b.chargeId)).toMatchObject({ status: 'RELEASED', onlineOrderId: null })
    expect(await ordenesDe(b.chargeId)).toBe(0)
    expect(capturasA(b.pi)).toHaveLength(0)
    expect(liberacionesA(b.pi)).toHaveLength(1)
  }

  // Mide QUÉ se confirma, no la velocidad de la cotización: con 800 ms, una máquina cargada contesta 503.
  const limites = { ...SIMULACION.transaccion }
  beforeAll(async () => {
    Object.assign(SIMULACION.transaccion, { maxWait: 10_000, timeout: 20_000 })
    await prisma.venue.update({ where: { id: m.venueId }, data: { phone: '5512345678' } })
    const provider = await prisma.paymentProvider.upsert({
      where: { code: 'STRIPE_CONNECT' },
      update: {},
      create: { code: 'STRIPE_CONNECT', name: 'Stripe Connect', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
    })
    await prisma.ecommerceMerchant.create({
      data: {
        venueId: m.venueId,
        businessName: 'ITEST Tarjeta al llegar',
        contactEmail: `itest-tarjeta-alllegar-${m.RUN}@test.com`,
        publicKey: `pk_test_itest_tarjeta_alllegar_${m.RUN}`,
        secretKeyHash: `itest-tarjeta-alllegar-${m.RUN}`,
        providerId: provider.id,
        providerCredentials: { connectAccountId: 'acct_itest_tarjeta_alllegar' },
        chargesEnabled: true,
        platformFeeBps: 100,
        sandboxMode: true,
      },
    })
    await prisma.onlineOrderingCajaSignal.create({
      data: { venueId: m.venueId, deviceKey: `tpv-itest-${m.RUN}`, staffId: m.cajeraA, lastSeenAt: new Date() },
    })
    const p = StripeConnectProvider.prototype
    const sesion = jest.spyOn(p, 'createAuthorizationCheckout')
    sesion.mockImplementation(async (_m: any, x: any) => ({
      id: `cs_itest_${x.idempotencyKey}`,
      url: `https://checkout.stripe.test/${m.RUN}`,
      expiresAt: x.expiresAt,
    }))
    authSpy = jest.spyOn(p, 'getAuthorization')
    authSpy.mockImplementation((async (_m: any, ref: any) => {
      if (ref.paymentIntentId) {
        if (muerto) throw murio()
        return leerPi(ref.paymentIntentId)
      }
      const pi = pagos.get(ref.checkoutSessionId)
      return pi ? leerPi(pi) : { sessionStatus: 'open', piStatus: null, paymentIntentId: null, amountCapturableCents: 0 }
    }) as any)
    captureSpy = jest.spyOn(p, 'capture')
    voidSpy = jest.spyOn(p, 'voidAuthorization')
    espias.push(sesion, authSpy, captureSpy, voidSpy)
  })

  beforeEach(async () => {
    muerto = muereTrasCobrar = rechaza = false
    alCobrar.length = 0
    captureSpy.mockImplementation((async (_m: any, x: any) => {
      const c = await prisma.onlineOrderCharge.findFirst({
        where: { paymentIntentId: x.paymentIntentId },
        select: { status: true, onlineOrder: { select: { status: true } } },
      })
      alCobrar.push({ pedido: c?.onlineOrder?.status, cargo: c?.status })
      if (muerto) throw murio()
      if (rechaza) {
        pis.get(x.paymentIntentId)!.estado = 'canceled'
        throw Object.assign(new Error('canceled'), { type: 'StripeInvalidRequestError' })
      }
      pis.get(x.paymentIntentId)!.estado = 'succeeded'
      if (muereTrasCobrar) {
        muerto = true
        throw murio()
      }
      return leerPi(x.paymentIntentId)
    }) as any)
    voidSpy.mockImplementation((async (_m: any, x: any) => {
      pis.get(x.paymentIntentId)!.estado = 'canceled'
      return leerPi(x.paymentIntentId)
    }) as any)
    // Lo de la prueba anterior queda resuelto; la caja está apagada, pero hace poco dijo que sabe recibir pagados.
    await prisma.onlineOrderCharge.updateMany({ where: { venueId: m.venueId }, data: { status: 'ABANDONED' } })
    await prisma.onlineOrder.updateMany({ where: { venueId: m.venueId }, data: { status: 'COMPLETED' } })
    await cajaVista(new Date())
    await prisma.onlineOrderingSettings.update({
      where: { venueId: m.venueId },
      data: { cardOnlineNadie: true, cardAlLlegar: true, cardAlertFastPollAt: null, lastCardAlertPollAt: null },
    })
  })
  const cajaVista = (cuando: Date) =>
    prisma.onlineOrderingCajaSignal.updateMany({
      where: { venueId: m.venueId },
      data: { ultimaCapazAt: cuando, ultimaCapazPagadosAt: cuando },
    })
  /** Una caja prendida ahora mismo, que además avisa las tarjetas. */
  const cajaDespierta = () => {
    const ahora = new Date()
    return prisma.onlineOrderingSettings.update({
      where: { venueId: m.venueId },
      data: { lastToPayPollAt: ahora, lastInboxPollAt: ahora, lastCardAlertPollAt: ahora, cardAlertFastPollAt: ahora },
    })
  }

  afterAll(() => {
    Object.assign(SIMULACION.transaccion, limites)
    for (const e of espias) e.mockRestore()
  })

  // ── Nace pagado en espera ───────────────────────────────────────────────────────────────────────────────────────────────────

  it('nace AWAITING_ARRIVAL con su cargo CAPTURING en la MISMA transacción, y la captura sale una vez, después del commit', async () => {
    const b = await pagado()
    const antes = Date.now()
    await expect(confirmCardAuthorization(b.chargeId)).resolves.toBe('CREATED')
    // Otra conexión, en el instante de la captura, ya ve las dos cosas.
    expect(alCobrar).toEqual([{ pedido: 'AWAITING_ARRIVAL', cargo: 'CAPTURING' }])
    await cobradoUnaVez(b)
    expect(capturasA(b.pi)[0][2]).toEqual(DE_SIEMPRE)

    const oo = await pedidoDe(b.chargeId)
    expect(oo).toMatchObject({
      pickupDeadlineAt: b.valeHasta,
      arrivedAt: null,
      salidaDeReservaId: null,
      requiresAcceptance: false,
      paymentMode: 'CARD_ONLINE',
    })
    expect(oo.acceptDeadlineAt.getTime()).toBeGreaterThanOrEqual(antes + 10 * MIN)
    expect(oo.acceptDeadlineAt.getTime()).toBeLessThanOrEqual(Date.now() + 10 * MIN)
    expect(Number(oo.order.total)).toBe(200)
    expect(await cargo(b.chargeId)).toMatchObject({
      paymentIntentId: b.pi,
      authorizedAt: expect.any(Date),
      captureBefore: expect.any(Date),
    })
  })

  it('si la transacción falla después de apartar el cargo, no queda ni pedido ni CAPTURING ni captura; la siguiente confirmación lo cobra', async () => {
    const b = await pagado()
    jest.mocked(generateOrderNumber).mockImplementationOnce(() => {
      throw new Error('la base se cayó')
    })
    await expect(confirmCardAuthorization(b.chargeId)).rejects.toThrow('la base se cayó')
    expect(await cargo(b.chargeId)).toMatchObject({ status: 'PENDING_AUTH', onlineOrderId: null })
    expect(await ordenesDe(b.chargeId)).toBe(0)
    expect(capturasA(b.pi)).toHaveLength(0)
    await expect(confirmCardAuthorization(b.chargeId)).resolves.toBe('CREATED')
    await cobradoUnaVez(b)
  })

  it('ni «pedido nuevo» a las apps ni aviso a la clienta: nadie lo abre todavía', async () => {
    const b = await pagado()
    await expect(confirmCardAuthorization(b.chargeId)).resolves.toBe('CREATED')
    expect(creados()).toEqual([])
    expect(notifyOrderEvent).not.toHaveBeenCalled()
  })

  it('dos confirmaciones a la vez (el aviso y la página): un pedido y una captura', async () => {
    const b = await pagado()
    const r = await Promise.all([confirmCardAuthorization(b.chargeId), confirmCardAuthorization(b.chargeId)])
    expect(r.sort()).toEqual(['ALREADY', 'CREATED'])
    expect(await ordenesDe(b.chargeId)).toBe(1)
    await cobradoUnaVez(b)
  })

  it('la caja despertó entre el borrador y la confirmación: sigue siendo «al llegar»', async () => {
    const b = await pagado()
    await cajaDespierta()
    await expect(confirmCardAuthorization(b.chargeId)).resolves.toBe('CREATED')
    expect(alCobrar).toEqual([{ pedido: 'AWAITING_ARRIVAL', cargo: 'CAPTURING' }])
    expect((await pedidoDe(b.chargeId)).pickupDeadlineAt).toEqual(b.valeHasta)
    await cobradoUnaVez(b)
  })

  // ── El proceso muere antes de Stripe ────────────────────────────────────────────────────────────────────────────────────────

  it('🔴 el proceso muere entre el commit y Stripe: el conciliador lo cobra con la misma clave y nunca suelta la tarjeta', async () => {
    const b = await pagado()
    muerto = true
    await expect(confirmCardAuthorization(b.chargeId)).resolves.toBe('CREATED')
    expect((await cargo(b.chargeId)).status).toBe('CAPTURING')
    expect((await pedidoDe(b.chargeId)).status).toBe('AWAITING_ARRIVAL')
    expect(pis.get(b.pi)!.estado).toBe('requires_capture')

    await conciliar(b.chargeId)
    const envios = capturasA(b.pi)
    expect(envios).toHaveLength(2)
    expect(envios[1][1]).toEqual(envios[0][1]) // la misma clave y los mismos parámetros
    expect(pis.get(b.pi)!.estado).toBe('succeeded')
    expect(liberacionesA(b.pi)).toHaveLength(0)
    await registrado(b)
  })

  // ── Stripe cobró: la venta queda registrada y el pedido sigue en espera ─────────────────────────────────────────────────────

  it('finishCapture de un pagado en espera: Payment y cuenta pagada; ni aceptado, ni cocina, ni inventario, ni aviso', async () => {
    const b = await cobradoSinRegistrar()
    jest.mocked(socketManager.broadcastToVenue).mockClear()
    ;(logAction as jest.Mock).mockClear()
    await expect(finishCapture(b.chargeId, leerPi(b.pi) as any, meta)).resolves.toEqual({ outcome: 'AWAITING_ARRIVAL' })
    await registrado(b)
    expect(await m.comandas(b.orderId)).toBe(0)
    expect(armarComandasTrasCommit).not.toHaveBeenCalled()
    expect(notifyOrderEvent).not.toHaveBeenCalled()
    expect(sockets()).toEqual([])
    const { onlineOrderId } = await cargo(b.chargeId)
    const bitacoras = (logAction as jest.Mock).mock.calls.map(([x]) => x).filter(x => [b.orderId, onlineOrderId].includes(x.entityId))
    expect(bitacoras).toEqual([
      {
        staffId: null,
        venueId: m.venueId,
        action: 'ONLINE_ORDER_CARD_CAPTURED',
        entity: 'OnlineOrder',
        entityId: onlineOrderId,
        data: expect.objectContaining({ chargeId: b.chargeId, amount: '200.00', orderNumber: expect.any(String) }),
      },
    ])
  })

  it('R8: lo que se activa al quedar pagada (sobres y clases) se activa al cobrar, aunque el pedido espere su llegada', async () => {
    const b = await cobradoSinRegistrar()
    // La tienda no vende sobres, y su libreta no se puede borrar: el testigo es un renglón de paquete, que entrega la misma llamada.
    const pack = await prisma.creditPack.create({
      data: {
        venueId: m.venueId,
        name: '2 clases',
        price: 200,
        validityDays: 30,
        items: { create: [{ productId: m.productoP, quantity: 2 }] },
      },
      include: { items: { select: { productId: true, quantity: true } } },
    })
    try {
      await prisma.orderItem.updateMany({
        where: { orderId: b.orderId },
        data: {
          quantity: 1,
          unitPrice: 200,
          total: 200,
          creditPackId: pack.id,
          creditPackSnapshot: buildCreditPackSnapshot(pack) as unknown as Prisma.InputJsonValue,
        },
      })
      await finishCapture(b.chargeId, leerPi(b.pi) as any, meta)
      await registrado(b) // sigue en espera, sin vale
      const compras = await prisma.creditPackPurchase.findMany({
        where: { venueId: m.venueId, creditPackId: pack.id },
        select: { status: true },
        take: 5,
      })
      expect(compras).toEqual([{ status: 'ACTIVE' }])
    } finally {
      await prisma.creditTransaction.deleteMany({ where: { venueId: m.venueId } })
      await prisma.creditItemBalance.deleteMany({ where: { creditPackPurchase: { venueId: m.venueId } } })
      await prisma.creditPackPurchase.deleteMany({ where: { venueId: m.venueId } })
      await prisma.orderItem.deleteMany({ where: { orderId: b.orderId } })
      await prisma.creditPack.deleteMany({ where: { venueId: m.venueId } })
    }
  })

  it('de punta a punta: lo que Stripe cobró se registra y «Ya llegó» lo suelta: un solo Payment, un solo vale y una comanda', async () => {
    const b = await pagado()
    await expect(confirmCardAuthorization(b.chargeId)).resolves.toBe('CREATED')
    const { orderId } = await registrado(b) // pagado, en espera, sin vale
    expect(await m.comandas(orderId)).toBe(0)

    const llega = () => yaLlegoPagado({ venueId: m.venueId, orderId, staffId: m.cajeraA })
    expect(await llega()).toMatchObject({ outcome: 'OK', orderId, pagado: true, estadoFolio: 'POR_ENTREGAR' })
    expect(await llega()).toMatchObject({ outcome: 'YA_LLEGO' })
    await m.postingsQuietos()

    expect(await pedidoDe(b.chargeId)).toMatchObject({ status: 'ACCEPTED', arrivedAt: expect.any(Date), order: { paymentStatus: 'PAID' } })
    const pagos = await prisma.payment.findMany({ where: { venueId: m.venueId, orderId }, select: { processorId: true }, take: 5 })
    expect(pagos).toEqual([{ processorId: b.pi }])
    const vales = await prisma.inventoryPosting.findMany({
      where: { venueId: m.venueId, sourceId: orderId },
      select: { effectKind: true },
      take: 5,
    })
    expect(vales).toEqual([{ effectKind: 'SALE' }])
    expect(await m.comandas(orderId)).toBe(1)
    expect(capturasA(b.pi)).toHaveLength(1)
  })

  it('el Payment lleva la hora en que Avoqado registró el cobro y la cuenta queda COMPLETED con esa hora', async () => {
    const b = await cobradoSinRegistrar()
    // El pedido es de hace 40 min: la venta se fecha cuando se registra, no cuando se pidió.
    await prisma.order.update({ where: { id: b.orderId }, data: { createdAt: hace(40 * MIN) } })
    const antes = Date.now()
    await finishCapture(b.chargeId, leerPi(b.pi) as any, meta)
    const { pago, cargo: c } = await registrado(b) // completedAt === capturedAt
    for (const hora of [pago.createdAt, c.capturedAt!]) {
      expect(hora.getTime()).toBeGreaterThanOrEqual(antes - 1_000)
      expect(hora.getTime()).toBeLessThanOrEqual(Date.now() + 1_000)
    }
  })

  it('una cuenta que ya tenía hora de cierre la conserva: registrar el cobro no la pisa', async () => {
    const b = await cobradoSinRegistrar()
    const cierre = hace(30 * MIN)
    await prisma.order.update({ where: { id: b.orderId }, data: { completedAt: cierre } })
    await finishCapture(b.chargeId, leerPi(b.pi) as any, meta)
    expect(await prisma.order.findUniqueOrThrow({ where: { id: b.orderId } })).toMatchObject({
      status: 'COMPLETED',
      paymentStatus: 'PAID',
      completedAt: cierre,
    })
  })

  it('🔴 el proceso muere después de que Stripe cobró y antes del Payment: el conciliador lo registra sin volver a cobrar', async () => {
    const b = await cobradoSinRegistrar()
    await conciliar(b.chargeId)
    await cobradoUnaVez(b)
  })

  it('el aviso de Stripe repetido: un solo Payment, y la segunda vez no dice el estado que las apps no conocen', async () => {
    const b = await cobradoSinRegistrar()
    await finishCapture(b.chargeId, leerPi(b.pi) as any, meta)
    await expect(finishCapture(b.chargeId, leerPi(b.pi) as any, meta)).resolves.toEqual({ outcome: 'STALE', status: 'ACCEPTED' })
    await expect(confirmCardAuthorization(b.chargeId)).resolves.toBe('ALREADY')
    await conciliar(b.chargeId)
    await cobradoUnaVez(b)
  })

  it('🔴 el conciliador y la confirmación registran a la vez: uno espera al otro y queda un solo Payment', async () => {
    const b = await cobradoSinRegistrar()
    const registrar = () => finishCapture(b.chargeId, leerPi(b.pi) as any, meta)
    const r = await m.cruce(registrar, registrar, CANDADO_DE_LA_ORDEN)
    expect(r).toEqual([{ outcome: 'AWAITING_ARRIVAL' }, { outcome: 'STALE', status: 'ACCEPTED' }])
    await cobradoUnaVez(b)
  })

  it('la cuenta se canceló mientras Stripe cobraba: no se cierra como venta; el cargo sigue CAPTURING y lo ve una persona', async () => {
    const b = await cobradoSinRegistrar()
    await prisma.order.update({ where: { id: b.orderId }, data: { status: 'CANCELLED' } })
    await expect(finishCapture(b.chargeId, leerPi(b.pi) as any, meta)).resolves.toEqual({ outcome: 'CONFIRMING_PAYMENT' })
    expect(await cargo(b.chargeId)).toMatchObject({ status: 'CAPTURING', lastError: 'ACCEPT_STALE' })
    expect((await pedidoDe(b.chargeId)).order).toMatchObject({ status: 'CANCELLED', paymentStatus: 'PENDING', completedAt: null })
    expect(await prisma.payment.count({ where: { venueId: m.venueId, orderId: b.orderId } })).toBe(0)
  })

  it('el total cambió antes de registrar: no se escribe nada y queda para una persona (TOTAL_CHANGED), como hoy', async () => {
    const b = await cobradoSinRegistrar()
    await prisma.order.update({ where: { id: b.orderId }, data: { total: 300 } })
    await expect(finishCapture(b.chargeId, leerPi(b.pi) as any, meta)).resolves.toEqual({ outcome: 'CONFIRMING_PAYMENT' })
    expect(await cargo(b.chargeId)).toMatchObject({ status: 'CAPTURING', lastError: 'TOTAL_CHANGED' })
    expect(await prisma.payment.count({ where: { venueId: m.venueId, orderId: b.orderId } })).toBe(0)
  })

  // ── Stripe no cobró ─────────────────────────────────────────────────────────────────────────────────────────────────────────

  it('failCapture: la cuenta se cancela, el pedido no queda AWAITING_ARRIVAL y el premio regresa a la clienta', async () => {
    const clienta = await m.clienta({ premio: 50 })
    const b = await pagado({ clienta, premioId: clienta.premioId, total: '150.00' })
    const premio = () => prisma.stampReward.findUniqueOrThrow({ where: { id: clienta.premioId } })
    rechaza = true
    let durante = ''
    const deSiempre = captureSpy.getMockImplementation()!
    captureSpy.mockImplementationOnce(async (...a: unknown[]) => {
      durante = (await premio()).status
      return deSiempre(...a)
    })
    await expect(confirmCardAuthorization(b.chargeId)).resolves.toBe('CREATED')
    expect(durante).toBe('REDEEMED') // el pedido nació con el premio canjeado
    await cerradoSinCobrar(b)
    expect((await premio()).status).toBe('PENDING')
    expect(JSON.stringify(sockets())).not.toContain('AWAITING_ARRIVAL')
    // El conciliador ya no tiene nada que hacer con él.
    await conciliar(b.chargeId)
    await cerradoSinCobrar(b)
    expect(capturasA(b.pi)).toHaveLength(1)
  })

  it('pasó la gracia sin saber de Stripe: el conciliador suelta la tarjeta y cierra el pedido; ya no se cobra', async () => {
    const b = await pagado()
    muerto = true
    await expect(confirmCardAuthorization(b.chargeId)).resolves.toBe('CREATED')
    const { id } = await pedidoDe(b.chargeId)
    await prisma.onlineOrder.update({ where: { id }, data: { acceptDeadlineAt: hace(10 * MIN) } })
    await conciliar(b.chargeId)
    expect(pis.get(b.pi)!.estado).toBe('canceled')
    expect(liberacionesA(b.pi)).toHaveLength(1)
    await cerradoSinCobrar(b)
  })

  it('🔴 el cobro fallido y el cobro registrado a la vez: gana uno; nunca una venta cobrada y cancelada', async () => {
    const b = await cobradoSinRegistrar()
    const [cobro] = await m.cruce(
      () => finishCapture(b.chargeId, leerPi(b.pi) as any, meta),
      () => failCapture(b.chargeId, { staffId: null }),
      CANDADO_DE_LA_ORDEN,
    )
    expect(cobro).toEqual({ outcome: 'AWAITING_ARRIVAL' })
    await registrado(b)
  })

  // ── Nadie más lo mueve ──────────────────────────────────────────────────────────────────────────────────────────────────────

  /** El de la salida de una clase (hz:a5bfc2b4:D1) comparte el estado, pero ya se cobró en caja: nada de aquí lo toca. */
  const deSalida = async (chargeId: string) => {
    const { id } = await pedidoDe(chargeId)
    return prisma.onlineOrder.update({ where: { id }, data: { salidaDeReservaId: 'r-itest' } })
  }

  it('ni la caja, ni el panel, ni la clienta lo mueven: confirmándose o ya cobrado, y nunca oyen AWAITING_ARRIVAL', async () => {
    const enDuda = await cobradoSinRegistrar()
    const cobrado = await pagado()
    await confirmCardAuthorization(cobrado.chargeId)
    // Un cargo que no es CAPTURING y una cuenta sin dinero: sólo la regla del rechazo lo protege.
    const sinCargo = await cobradoSinRegistrar()
    await prisma.onlineOrderCharge.update({ where: { id: sinCargo.chargeId }, data: { status: 'CAPTURE_FAILED' } })
    for (const b of [enDuda, cobrado, sinCargo]) {
      const antes = await pedidoDe(b.chargeId)
      const i = { venueId: m.venueId, orderId: antes.orderId, staffId: m.cajeraA }
      const respuestas = [
        await rejectOnlineOrder({ ...i, reason: 'OTHER', porPersona: true }),
        await rejectOnlineOrder({ ...i, reason: 'PAYMENT_FAILED', porPersona: true }),
        // Aunque alguien mandara la opción interna, sin el sello del cargo no vale.
        await rejectOnlineOrder({ ...i, reason: 'PAYMENT_FAILED', porFalloDeCobro: true }),
        await rejectOnlineOrder({ ...i, reason: 'OTHER', porFalloDeCobro: true, afterCas: async () => undefined }),
        await acceptOnlineOrder({ ...i, porPersona: true, abrirPagadoEnLinea: true }),
        await acceptOnlineOrder({ ...i, porPersona: true }),
        await acceptCardOnlineOrder(i),
        await prepararYaMismo(i),
        await markOnlineOrderReady(i),
        await markOnlineOrderDelivered(i),
        await expireOnlineOrder({ venueId: m.venueId, orderId: antes.orderId, now: new Date(Date.now() + 24 * 60 * MIN) }),
        await cancelOnlineOrderByCustomer({ venueId: m.venueId, trackingToken: antes.trackingToken }),
      ]
      expect(respuestas.map(r => r.outcome)).not.toContain('OK')
      expect(JSON.stringify(respuestas)).not.toContain('AWAITING_ARRIVAL')
      expect(await pedidoDe(b.chargeId)).toEqual(antes)
    }
    expect(JSON.stringify(sockets())).not.toContain('AWAITING_ARRIVAL')
  })

  it('el cobro fallido tampoco rechaza uno de salida en espera', async () => {
    const b = await cobradoSinRegistrar()
    await deSalida(b.chargeId)
    const sello = jest.fn(async () => undefined)
    await expect(
      rejectOnlineOrder({
        venueId: m.venueId,
        orderId: b.orderId,
        staffId: null,
        reason: 'PAYMENT_FAILED',
        allowCapturing: true,
        porFalloDeCobro: true,
        afterCas: sello,
      }),
    ).resolves.toEqual({ outcome: 'STALE', status: 'ACCEPTED' })
    expect(await pedidoDe(b.chargeId)).toMatchObject({ status: 'AWAITING_ARRIVAL', order: { status: 'PENDING' } })
  })

  it('el conciliador no libera un AUTHORIZED/CAPTURED cuyo pedido está AWAITING_ARRIVAL', async () => {
    const apartado = await pagado()
    muerto = true
    await confirmCardAuthorization(apartado.chargeId)
    muerto = false
    const cobrado = await pagado()
    await confirmCardAuthorization(cobrado.chargeId)
    await prisma.onlineOrderCharge.update({ where: { id: apartado.chargeId }, data: { status: 'AUTHORIZED' } })
    await conciliar(apartado.chargeId)
    await conciliar(cobrado.chargeId)
    expect((await cargo(apartado.chargeId)).status).toBe('AUTHORIZED')
    expect((await pedidoDe(apartado.chargeId)).status).toBe('AWAITING_ARRIVAL')
    expect([...liberacionesA(apartado.pi), ...liberacionesA(cobrado.pi)]).toHaveLength(0)
    await registrado(cobrado)
    // Uno de salida no es «al llegar»: el conciliador lo trata como siempre.
    await deSalida(apartado.chargeId)
    await conciliar(apartado.chargeId)
    expect(liberacionesA(apartado.pi)).toHaveLength(1)
  })

  it('el corte del día, los folios cerrados que se saldaron y los vencidos no lo tocan, ni confirmándose ni cobrado', async () => {
    const enDuda = await cobradoSinRegistrar()
    const cobrado = await pagado()
    await confirmCardAuthorization(cobrado.chargeId)
    const antes = [await pedidoDe(enDuda.chargeId), await pedidoDe(cobrado.chargeId)]
    const luego = new Date(Date.now() + 3 * 24 * 60 * MIN)
    const barrer = async () => {
      const scope = { venueId: m.venueId }
      return {
        movidos:
          (await cerrarCanceladasReleyendo(scope, () => luego)).length +
          (await syncPaidFolios(scope, () => luego)) +
          (await syncPaidClosedFolios(scope, () => luego)) +
          (await cerrarFoliosDelDiaTerminado(scope, () => luego)),
        vencidos: (await leerPedidosVencidos(luego, null)).filter(v => antes.some(a => a.orderId === v.orderId)),
      }
    }
    expect(await barrer()).toEqual({ movidos: 0, vencidos: [] })
    expect([await pedidoDe(enDuda.chargeId), await pedidoDe(cobrado.chargeId)]).toEqual(antes)
    // La misma cuenta ya «Por entregar» sí la cierra el corte: lo que la protege es su estado, no los datos de la prueba.
    await prisma.onlineOrder.update({ where: { id: antes[1].id }, data: { status: 'ACCEPTED', acceptedAt: new Date() } })
    expect((await barrer()).movidos).toBe(1)
  })

  it('no sale en tarjetasPorAbrir ni en «Por pagar» ni en «Por entregar», ni en la bandeja; y ninguna lista dice AWAITING_ARRIVAL', async () => {
    const enDuda = await cobradoSinRegistrar()
    const cobrado = await pagado()
    await confirmCardAuthorization(cobrado.chargeId)
    const suyos = [(await pedidoDe(enDuda.chargeId)).orderId, (await pedidoDe(cobrado.chargeId)).orderId]
    const listas = [
      await listFolios({ venueId: m.venueId }),
      await listFolios({ venueId: m.venueId, salidas: true }),
      await listInbox({ venueId: m.venueId }),
      await listInbox({ venueId: m.venueId, filter: 'active' as never }),
    ]
    const texto = JSON.stringify(listas)
    for (const orderId of suyos) expect(texto).not.toContain(orderId)
    expect(texto).not.toContain('AWAITING_ARRIVAL')
    expect(listas[0]).toMatchObject({ toPay: [], toDeliver: [] })
    // El mismo pedido, ya aceptado, sí sale «Por entregar»: lo que lo esconde es su estado, no los datos de la prueba.
    await prisma.onlineOrder.updateMany({ where: { orderId: suyos[1] }, data: { status: 'ACCEPTED', acceptedAt: new Date() } })
    expect((await listFolios({ venueId: m.venueId })).toDeliver.map(f => f.orderId)).toEqual([suyos[1]])
  })

  it('ningún evento de socket lleva onlineStatus AWAITING_ARRIVAL, tampoco si quien lo emite se lo pasa', () => {
    const e = { venueId: m.venueId, orderId: 'o-itest', orderNumber: 'ITEST', now: new Date() }
    emitOnlineOrderUpdated({ ...e, onlineStatus: 'AWAITING_ARRIVAL' })
    emitOnlineOrderUpdated({ ...e, onlineStatus: 'READY' })
    expect(sockets().map(d => d.onlineStatus)).toEqual(['ACCEPTED', 'READY'])
  })

  // ── El plazo ────────────────────────────────────────────────────────────────────────────────────────────────────────────────

  it('pide a las 20:58, cierran a las 21:00 y autoriza a las 21:01: nace en espera, con 10 min para cobrar, y se cobra', async () => {
    const hoy = formatInTimeZone(new Date(), TZ, 'yyyy-MM-dd')
    const a = (hora: string) => fromZonedTime(`${hoy}T${hora}:00`, TZ)
    await cajaVista(a('20:50'))
    const b = await pagado({ now: a('20:58'), autorizado: a('21:01') })
    await expect(confirmCardAuthorization(b.chargeId, a('21:01'))).resolves.toBe('CREATED')
    expect(alCobrar).toEqual([{ pedido: 'AWAITING_ARRIVAL', cargo: 'CAPTURING' }])
    // Vale hasta el cierre del día siguiente, y su plazo para cobrar no lo topa el cierre de hoy.
    expect(b.valeHasta.getTime()).toBe(a('21:00').getTime() + 24 * 60 * MIN)
    expect(await pedidoDe(b.chargeId)).toMatchObject({ pickupDeadlineAt: b.valeHasta, acceptDeadlineAt: a('21:11') })
    await cobradoUnaVez(b)
  })

  it('Avoqado se entera 40 min después de que Stripe autorizó y todavía vale: nace en espera, con sus 10 min desde ahora', async () => {
    const b = await pagado({ autorizado: hace(40 * MIN) })
    const antes = Date.now()
    await expect(confirmCardAuthorization(b.chargeId)).resolves.toBe('CREATED')
    expect((await pedidoDe(b.chargeId)).acceptDeadlineAt.getTime()).toBeGreaterThanOrEqual(antes + 10 * MIN)
    await cobradoUnaVez(b)

    // Y con el reloj de Stripe adelantado, cuentan desde su hora.
    const autorizado = new Date(Date.now() + 2 * MIN)
    const adelantado = await pagado({ autorizado })
    await expect(confirmCardAuthorization(adelantado.chargeId)).resolves.toBe('CREATED')
    expect((await pedidoDe(adelantado.chargeId)).acceptDeadlineAt.getTime()).toBe(autorizado.getTime() + 10 * MIN)
  })

  it('Avoqado se entera cuando ya no vale (pagó a tiempo): se libera sin pedido y sin cobrar', async () => {
    const b = await pagado({ autorizado: hace(5 * MIN) })
    await queValgaHasta(b.chargeId, hace(MIN))
    await expect(confirmCardAuthorization(b.chargeId)).resolves.toBe('RELEASED_LATE')
    await liberadoSinPedido(b)
  })

  it('dejó de valer mientras esperaba el candado de admisión: se decide con la hora de adentro y se libera', async () => {
    const b = await pagado()
    let avisar!: () => void
    const tomado = new Promise<void>(r => (avisar = r))
    let soltar!: () => void
    const suelto = new Promise<void>(r => (soltar = r))
    const otra = prisma.$transaction(
      async tx => {
        await lockAdmission(tx, m.venueId)
        avisar()
        await suelto
      },
      { timeout: 30_000, maxWait: 10_000 },
    )
    await tomado
    const vence = new Date(Date.now() + 2_000)
    await queValgaHasta(b.chargeId, vence)
    const confirmacion = confirmCardAuthorization(b.chargeId)
    await dormir(vence.getTime() - Date.now() + 200)
    soltar()
    await otra
    await expect(confirmacion).resolves.toBe('RELEASED_LATE')
    await liberadoSinPedido(b)
  })

  // ── El total y el folio ─────────────────────────────────────────────────────────────────────────────────────────────────────

  it('el total ya no es el autorizado: se libera como hoy (PRICE_CHANGED), sin pedido ni cobro', async () => {
    const clienta = await m.clienta({ grupo: true })
    const b = await pagado({ clienta })
    await m.automatico(clienta.grupoId!) // una promoción nueva baja la cuenta después de autorizar
    await expect(confirmCardAuthorization(b.chargeId)).resolves.toBe('RELEASED_LATE')
    await liberadoSinPedido(b)
    const bitacora = await prisma.activityLog.findFirstOrThrow({
      where: { venueId: m.venueId, action: 'ONLINE_ORDER_CARD_PRICE_CHANGED', entityId: b.chargeId },
    })
    expect(bitacora.data).toMatchObject({ motivo: 'PRICE_CHANGED', totalEstricto: '190.00' })
  })

  it('el folio no repite el de un pagado en espera ya cobrado: ni el de tarjeta ni el de la salida de una clase', async () => {
    const enEspera = (orderNumber: string, extra: object) =>
      prisma.order.create({
        data: {
          venueId: m.venueId,
          orderNumber,
          source: 'WEB',
          subtotal: 200,
          taxAmount: 0,
          total: 200,
          status: 'COMPLETED',
          paymentStatus: 'PAID',
          onlineOrder: {
            create: {
              venueId: m.venueId,
              trackingToken: generateTrackingToken(),
              acceptDeadlineAt: new Date(),
              paymentMode: 'CARD_ONLINE',
              requiresAcceptance: false,
              status: 'AWAITING_ARRIVAL',
              ...extra,
            },
          },
        },
      })
    await enEspera('ITESTA', { pickupDeadlineAt: new Date(Date.now() + 60 * MIN) })
    await enEspera('ITESTB', { salidaDeReservaId: 'r-itest' })
    const b = await pagado()
    jest.mocked(generateOrderNumber).mockReturnValueOnce('ITESTA').mockReturnValueOnce('ITESTB').mockReturnValueOnce('ITESTC')
    await expect(confirmCardAuthorization(b.chargeId)).resolves.toBe('CREATED')
    expect((await pedidoDe(b.chargeId)).order.orderNumber).toBe('ITESTC')
  })

  // ── Los límites de quien confirma ───────────────────────────────────────────────────────────────────────────────────────────

  it('desde la visita temprana del conciliador, la captura lleva los límites cortos de esa visita', async () => {
    const b = await pagado()
    await prisma.onlineOrderCharge.update({ where: { id: b.chargeId }, data: { createdAt: hace(3 * MIN) } })
    await visitEarlyNadieDrafts(new Date(), read => read())
    await cobradoUnaVez(b)
    expect(capturasA(b.pi)[0][2]).toEqual({ timeoutMs: 10_000, maxNetworkRetries: 0, plazoMs: 15_000 })
  })

  // ── El tope de cobros sin resolver ──────────────────────────────────────────────────────────────────────────────────────────

  it('el tope de cobros cuenta el pagado en espera mientras su cargo no termina (aunque ya no valga), y deja de contarlo al cobrarse', async () => {
    const clienta = await m.clienta()
    const a = await pagado({ clienta })
    await borrador({ clienta })
    await borrador({ clienta })
    const lleno = () => expect(borrador({ clienta })).rejects.toMatchObject({ code: 'TOO_MANY_PENDING_ORDERS' })
    await lleno()
    // Se confirma y su cobro queda en duda: su lugar pasó de borrador a pedido, ni dos ni ninguno.
    muerto = true
    await expect(confirmCardAuthorization(a.chargeId)).resolves.toBe('CREATED')
    await lleno()
    // Ya no vale: sale del tope «al llegar», pero el dinero sigue sin resolver.
    await prisma.onlineOrder.update({ where: { id: (await cargo(a.chargeId)).onlineOrderId! }, data: { pickupDeadlineAt: hace(MIN) } })
    await lleno()
    await prisma.onlineOrderCharge.update({ where: { id: a.chargeId }, data: { status: 'CAPTURED' } })
    await expect(borrador({ clienta })).resolves.toMatchObject({ chargeId: expect.any(String) })
  })

  // ── Lo que lee la clienta mientras tanto ────────────────────────────────────────────────────────────────────────────────────

  /** Los dos caminos de ella que confirman su pago: la página de su pedido, y volver de Stripe con «cancelar». */
  const CAMINOS: Array<[string, (token: string) => ReturnType<typeof getTrackingByToken>]> = [
    ['el seguimiento', token => getTrackingByToken(token)],
    ['volver de Stripe sin pagar', token => abandonCardPayment({ venueId: m.venueId, trackingToken: token })],
  ]
  const alLlegarDe = (b: { valeHasta: Date }, pagado: boolean) => ({ pagado, valeHasta: b.valeHasta.toISOString(), vencido: false })
  /** Stripe ya no deja vencer esa página: se completó. */
  const paginaCompletada = () => {
    const vence = jest.spyOn(StripeConnectProvider.prototype, 'expireAuthorizationCheckout')
    vence.mockRejectedValue(Object.assign(new Error('completed'), { type: 'StripeInvalidRequestError' }))
    return vence
  }
  /** El tope de ella son 5 s; lo demás es holgura para una máquina cargada. Lo que ella espera no contesta hasta que la prueba lo suelta. */
  const TOPE_CON_HOLGURA_MS = 10_000
  /** Para que el seguimiento confirme él mismo, el borrador lleva más de 5 s sin moverse. */
  const quieto = (chargeId: string) => prisma.onlineOrderCharge.update({ where: { id: chargeId }, data: { updatedAt: hace(MIN) } })

  describe.each(CAMINOS)('%s', (_camino, leer) => {
    let vence: jest.SpyInstance
    beforeEach(() => {
      vence = paginaCompletada()
    })
    afterEach(() => {
      mockGancho.sinPedido = null
      vence.mockRestore()
    })

    it.each<[string, 'CAPTURED' | 'CAPTURING' | 'AUTHORIZED']>([
      ['ya cobrado', 'CAPTURED'],
      ['cobrándose', 'CAPTURING'],
      ['apartado, de los que abre una caja', 'AUTHORIZED'],
    ])('🔴 el pago entra entre que busca el pedido y lee el borrador (%s): nunca «no se completó»', async (_caso, queda) => {
      const deAhora = queda === 'AUTHORIZED'
      if (deAhora) {
        await cajaDespierta()
        await prisma.onlineOrderingSettings.update({ where: { venueId: m.venueId }, data: { hours: Prisma.DbNull } })
      }
      const b = await borrador({ deAhora })
      const { trackingToken } = b.tienda
      let pi = ''
      mockGancho.sinPedido = async () => {
        pi = await pagar(b.chargeId)
        muerto = queda === 'CAPTURING' // la captura sigue sin contestar
        await expect(confirmCardAuthorization(b.chargeId)).resolves.toBe('CREATED')
      }
      const v = await leer(trackingToken)
      expect(mockGancho.sinPedido).toBeNull() // sí entró a la mitad
      expect((await cargo(b.chargeId)).status).toBe(queda)
      const { order } = await pedidoDe(b.chargeId)
      expect(v).toMatchObject({
        orderNumber: order.orderNumber,
        status: deAhora ? 'PENDING_ACCEPTANCE' : 'ACCEPTED',
        cardStatus: queda === 'CAPTURING' ? 'CONFIRMING' : queda,
        paid: queda === 'CAPTURED',
        ...(deAhora ? {} : { canCancel: false, alLlegar: alLlegarDe(b, queda === 'CAPTURED') }),
      })
      if (deAhora) expect(v).not.toHaveProperty('alLlegar')
      if (queda === 'CAPTURED') await cobradoUnaVez({ ...b, pi })
    })

    it('🔴 Stripe no contesta la captura: ella lee «Confirmando tu pago…» en segundos; al contestar se cobra una sola vez', async () => {
      const b = await pagado()
      await quieto(b.chargeId)
      const deSiempre = captureSpy.getMockImplementation()!
      let contesta = () => {}
      const silencio = new Promise<void>(r => (contesta = r))
      captureSpy.mockImplementationOnce(async (...a: unknown[]) => {
        await silencio
        return deSiempre(...a)
      })
      try {
        const desde = Date.now()
        const v = await leer(b.tienda.trackingToken)
        expect(Date.now() - desde).toBeLessThan(TOPE_CON_HOLGURA_MS)
        expect(v).toMatchObject({
          status: 'ACCEPTED',
          cardStatus: 'CONFIRMING',
          paid: false,
          canCancel: false,
          alLlegar: alLlegarDe(b, false),
        })
        expect(v).not.toHaveProperty('enEspera')
        expect((await cargo(b.chargeId)).status).toBe('CAPTURING')
      } finally {
        contesta()
      }
      await hastaQue(async () => (await cargo(b.chargeId)).status === 'CAPTURED', 10_000)
      await cobradoUnaVez(b)
      expect(await leer(b.tienda.trackingToken)).toMatchObject({ cardStatus: 'CAPTURED', paid: true, alLlegar: alLlegarDe(b, true) })
    }, 30_000)

    it('Stripe no contesta ni si se pagó: sigue esperando el pago; el error que llega después se registra y no tumba nada', async () => {
      const b = await pagado()
      await quieto(b.chargeId)
      let truena = () => {}
      const silencio = new Promise<never>((_, no) => (truena = () => no(murio())))
      authSpy.mockImplementationOnce(() => silencio)
      const avisos = jest.mocked(logger.warn)
      try {
        const desde = Date.now()
        expect(await leer(b.tienda.trackingToken)).toMatchObject({ status: 'AWAITING_PAYMENT', paid: false })
        expect(Date.now() - desde).toBeLessThan(TOPE_CON_HOLGURA_MS)
        avisos.mockClear()
      } finally {
        truena()
      }
      await hastaQue(async () => avisos.mock.calls.length > 0)
      expect(avisos.mock.calls[0]).toEqual([expect.stringContaining('sigue esperando'), { chargeId: b.chargeId, error: expect.any(Error) }])
      expect(await cargo(b.chargeId)).toMatchObject({ status: 'PENDING_AUTH', onlineOrderId: null })
      await quieto(b.chargeId)
      expect(await leer(b.tienda.trackingToken)).toMatchObject({ cardStatus: 'CAPTURED', paid: true })
      await cobradoUnaVez(b)
    }, 30_000)
  })

  /** El proveedor de verdad (lleva el tope al SDK); sólo la llamada del SDK que cierra la página es un doble. */
  describe('volver de Stripe sin pagar, y Stripe no contesta al cerrar su página', () => {
    const noSeVence = () => Object.assign(new Error('Only open sessions can be expired'), { type: 'StripeInvalidRequestError' })
    let cierra: jest.SpyInstance
    beforeEach(() => {
      cierra = jest.spyOn(Object.getPrototypeOf(new Stripe('sk_test_itest').checkout.sessions), 'expire')
      cierra.mockImplementationOnce(() => new Promise(() => {})).mockImplementation(async () => Promise.reject(noSeVence()))
    })
    afterEach(() => cierra.mockRestore())

    /** El primer intento: contesta en segundos que no se pudo, no afirma nada y el borrador sigue como estaba. */
    const sinRespuesta = async () => {
      const b = await borrador()
      const antes = await cargo(b.chargeId)
      const volver = () => abandonCardPayment({ venueId: m.venueId, trackingToken: b.tienda.trackingToken })
      const desde = Date.now()
      await expect(volver()).rejects.toMatchObject({ statusCode: 502, code: 'CARD_PROVIDER_UNAVAILABLE' })
      expect(Date.now() - desde).toBeLessThan(TOPE_CON_HOLGURA_MS)
      expect(await cargo(b.chargeId)).toEqual(antes)
      expect(antes.status).toBe('PENDING_AUTH')
      return { ...b, volver }
    }

    it('🔴 le contesta en segundos; al reintentar, Stripe ya la había cerrado y la confirmación lo sabe: no se cobró nada', async () => {
      const b = await sinRespuesta()
      authSpy.mockImplementationOnce(async () => ({
        sessionStatus: 'expired',
        piStatus: null,
        paymentIntentId: null,
        amountCapturableCents: 0,
      }))
      expect(await b.volver()).toMatchObject({ status: 'PAYMENT_NOT_COMPLETED', paid: false })
      expect(cierra).toHaveBeenCalledTimes(2)
      expect(await cargo(b.chargeId)).toMatchObject({ status: 'ABANDONED', onlineOrderId: null })
      expect(await ordenesDe(b.chargeId)).toBe(0)
    }, 30_000)

    it('🔴 mientras tanto sí pagó: al reintentar nace su pedido y se cobra una vez; ni se pierde ni se libera', async () => {
      const b = await sinRespuesta()
      const pi = await pagar(b.chargeId)
      expect(await b.volver()).toMatchObject({ status: 'ACCEPTED', cardStatus: 'CAPTURED', paid: true, alLlegar: alLlegarDe(b, true) })
      await cobradoUnaVez({ ...b, pi })
    }, 30_000)
  })

  it.each([
    ['queda resto para confirmar', 4_500],
    ['ya no queda nada', 5_200],
  ])(
    '🔴 volver de Stripe: cerrar la página y confirmar comparten UN plazo (%s); la confirmación sigue sola y cobra una vez',
    async (_resto, tarda) => {
      const b = await pagado()
      const vence = paginaCompletada().mockImplementation(async () => {
        await new Promise(r => setTimeout(r, tarda))
        throw Object.assign(new Error('completed'), { type: 'StripeInvalidRequestError' })
      })
      const deSiempre = captureSpy.getMockImplementation()!
      let contesta = () => {}
      const silencio = new Promise<void>(r => (contesta = r))
      captureSpy.mockImplementationOnce(async (...a: unknown[]) => {
        await silencio
        return deSiempre(...a)
      })
      try {
        const desde = Date.now()
        const lee = await abandonCardPayment({ venueId: m.venueId, trackingToken: b.tienda.trackingToken })
        // Sumando los dos topes serían 9.5 s o más; con uno solo, 5 s y la holgura de una máquina cargada.
        expect(Date.now() - desde).toBeLessThan(9_000)
        // Ella ya pagó y el banco no contesta: ni «pagado» todavía ni «no se completó tu pago».
        expect(lee).toMatchObject({ paid: false })
        expect(lee!.status).not.toBe('PAYMENT_NOT_COMPLETED')
      } finally {
        contesta()
        vence.mockRestore()
      }
      await hastaQue(async () => (await cargo(b.chargeId)).status === 'CAPTURED', 10_000)
      await cobradoUnaVez(b)
    },
    30_000,
  )

  it('después de «Confirmando tu pago…» el banco no cobró: lee que su pago falló, ahí y en «Mi cuenta», y ya nada dice que espera', async () => {
    const clienta = await m.clienta()
    const b = await pagado({ clienta })
    const { trackingToken } = b.tienda
    const lee = async () => {
      const { items } = await listarMisPedidos(m.venueId, clienta.id, {})
      const v = { seguimiento: await getTrackingByToken(trackingToken), miCuenta: items.find(x => x.trackingToken === trackingToken) }
      return JSON.parse(JSON.stringify(v))
    }
    muerto = true
    await expect(confirmCardAuthorization(b.chargeId)).resolves.toBe('CREATED')
    expect(await lee()).toMatchObject({
      seguimiento: { status: 'ACCEPTED', cardStatus: 'CONFIRMING', paid: false, alLlegar: alLlegarDe(b, false) },
      miCuenta: { estado: 'ACCEPTED', tarjeta: 'APARTADA', pagado: false, alLlegar: alLlegarDe(b, false) },
    })
    rechaza = true
    await conciliar(b.chargeId)
    await cerradoSinCobrar(b)
    const v = await lee()
    const { orderNumber } = (await pedidoDe(b.chargeId)).order
    expect(v).toMatchObject({
      seguimiento: { orderNumber, status: 'REJECTED', rejectReason: 'PAYMENT_FAILED', cardStatus: null, paid: false, canCancel: false },
      miCuenta: { folio: orderNumber, estado: 'REJECTED', tarjeta: null, pagado: false, refund: null },
    })
    for (const x of [v.seguimiento, v.miCuenta]) for (const campo of ['alLlegar', 'enEspera']) expect(x).not.toHaveProperty(campo)
  })

  it('repetir el borrador con su misma llave: lo mismo que su seguimiento, cobrándose y ya cobrado; nunca su estado interno', async () => {
    const llave = `alllegar-repite-${m.RUN}`.padEnd(40, 'x')
    const o = { clienta: await m.clienta(), llave }
    const b = await pagado(o)
    const repite = async () => (await borrador(o)).tienda
    expect(await repite()).toEqual({ ...b.tienda, status: 'AWAITING_PAYMENT', replay: true })
    muerto = true
    await expect(confirmCardAuthorization(b.chargeId)).resolves.toBe('CREATED')
    expect(await repite()).toEqual({ ...b.tienda, status: 'ACCEPTED', alLlegar: alLlegarDe(b, false), replay: true })
    await conciliar(b.chargeId)
    await registrado(b)
    expect(await repite()).toEqual({ ...b.tienda, status: 'ACCEPTED', alLlegar: alLlegarDe(b, true), replay: true })
    // El mismo estado en uno de salida de una clase, que no trae `alLlegar`.
    const id = (await cargo(b.chargeId)).onlineOrderId!
    await prisma.onlineOrder.update({ where: { id }, data: { salidaDeReservaId: 'r-itest-repite' } })
    expect(await repite()).toEqual({ ...b.tienda, status: 'ACCEPTED', replay: true })
  })

  // ── La tarjeta de ahora, igual que siempre ──────────────────────────────────────────────────────────────────────────────────

  it('el borrador de AHORA (sin «al llegar») se confirma igual que hoy: por abrir, apartado, sin plazo de recogida, avisa y no cobra', async () => {
    await cajaDespierta()
    await prisma.onlineOrderingSettings.update({ where: { venueId: m.venueId }, data: { hours: Prisma.DbNull } })
    const autorizado = hace(3 * MIN)
    const b = await pagado({ deAhora: true, autorizado })
    await expect(confirmCardAuthorization(b.chargeId)).resolves.toBe('CREATED')
    const oo = await pedidoDe(b.chargeId)
    expect(oo).toMatchObject({ status: 'PENDING_ACCEPTANCE', requiresAcceptance: false, pickupDeadlineAt: null })
    expect(oo.acceptDeadlineAt.getTime()).toBe(autorizado.getTime() + 10 * MIN)
    expect((await cargo(b.chargeId)).status).toBe('AUTHORIZED')
    expect(capturasA(b.pi)).toHaveLength(0)
    expect(creados()).toEqual([[m.venueId, expect.anything(), expect.objectContaining({ orderId: oo.orderId })]])
  })
})
