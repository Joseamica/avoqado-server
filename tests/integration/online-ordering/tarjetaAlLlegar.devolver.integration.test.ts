// tests/integration/online-ordering/tarjetaAlLlegar.devolver.integration.test.ts
/**
 * Integración (base REAL desechable) — hz:be9ff982:D1: devolver un pedido que se pagó con tarjeta «al llegar» y todavía no llega, por
 * `refundCardOnlineOrder` de verdad (a la tarjeta y a saldo a favor). Desde que se aparta la devolución «Ya llegó» no lo suelta; anotada,
 * queda «Devuelto» sin comanda, sin vale y sin regresar mercancía que nunca salió; si el banco no la acepta, vuelve a esperar. También el
 * efecto que confirma el dueño, la carrera contra «Ya llegó» y el SERVIDOR muerto a media devolución.
 * El pedido nace por el flujo real (borrador, confirmación y captura): ninguna prueba siembra las marcas de la devolución. Stripe es un
 * doble con su estado. La libreta del saldo a favor no se puede borrar (trigger): el negocio se queda en la base desechable.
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
jest.mock('@/services/superadmin/platformSettings.service', () => ({
  ...jest.requireActual('@/services/superadmin/platformSettings.service'),
  getVatRateBps: jest.fn(async () => 1600),
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))
// La comanda la arma `m.comandas` (el armado real) cuando la cuenta tiene su marca de cocina; el vale lo aplica su barrido.
jest.mock('@/services/kds/kitchenTicketAuthoring.service', () => ({
  ...jest.requireActual('@/services/kds/kitchenTicketAuthoring.service'),
  armarComandasTrasCommit: jest.fn(async () => undefined),
}))
// El cierre «Devuelto» es el REAL; envuelto sólo para cortar justo antes de él y contarlo.
jest.mock('@/services/online-ordering/card/devuelto', () => {
  const real = jest.requireActual('@/services/online-ordering/card/devuelto')
  return { ...real, cerrarComoDevueltoEnTx: jest.fn(real.cerrarComoDevueltoEnTx) }
})

import { randomUUID } from 'node:crypto'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { socketManager } from '@/communication/sockets/managers/socketManager'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { sendVenueNotification } from '@/services/dashboard/notification.dashboard.service'
import { marcarSinLlegada } from '@/services/online-ordering/alLlegar/sinLlegada'
import { yaLlegoPagado } from '@/services/online-ordering/alLlegar/yaLlegoPagado.service'
import { SIMULACION } from '@/services/online-ordering/beneficios.service'
import { confirmCardAuthorization } from '@/services/online-ordering/card/confirm.service'
import { cerrarComoDevueltoEnTx } from '@/services/online-ordering/card/devuelto'
import { createCardOnlineDraft } from '@/services/online-ordering/card/draft.service'
import {
  advanceCardRefund,
  advanceCardRefundForSweep,
  cerrarComoDevuelto,
  efectoDeDevolverUnPedido,
  listCardRefunds,
  refundCardOnlineOrder,
  type CardRefundDestino,
} from '@/services/online-ordering/card/refund.service'
import { cerrarDevueltosPendientes } from '@/services/online-ordering/card/refund-reconciler.service'
import type { EfectoDeDevolucion } from '@/services/online-ordering/constants'
import { ventanaAlLlegar } from '@/services/online-ordering/hours'
import { getTrackingByToken } from '@/services/online-ordering/order.service'
import { markOnlineOrderDelivered } from '@/services/online-ordering/transitions.service'
import { StripeConnectProvider } from '@/services/payments/providers/stripe-connect.provider'
import { listarMisPedidos } from '@/services/public/customerPortal.public.service'
import { otorgarLealtadRespetandoReembolsos } from '@/services/shared/loyaltyOnLateCustomer'
import { lockExistingOrderForPayment } from '@/services/shared/paymentShiftClaim'
import { claimPaymentEffects, runClaimedPaymentEffect } from '@/services/tpv/paymentEffects.service'
import { recordRefund } from '@/services/tpv/refund.tpv.service'
import { enEspera, esperarBloqueado } from '../../__helpers__/candadosDePostgres'
import { HORARIO, TZ, mundoYaLlego } from './alLlegar.mundo'

jest.setTimeout(120_000)

const MIN = 60_000
const hace = (ms: number) => new Date(Date.now() - ms)
const enUnRato = (ms: number) => new Date(Date.now() + ms)
/** El candado de la orden (`lockExistingOrderForPayment`): Postgres sólo guarda el principio de la consulta. */
const ORDEN = /WITH RECURSIVE input/
const ACTUALIZA = 'Actualiza la página para devolver este pedido'
const DESTINOS = ['CARD', 'STORE_CREDIT'] as const

describe('hz:be9ff982:D1 · devolver un pedido pagado «al llegar» (integration, real DB)', () => {
  const m = mundoYaLlego({ clave: 'devolver', planSimulado: false, exento: true, conLibreta: true })
  let seq = 0
  const llave = () => `alllegar-devolver-${m.RUN}-${++seq}-`.padEnd(44, 'x')

  // ── Stripe, siempre un doble ──
  const pagos = new Map<string, string>() // sesión → PaymentIntent
  type EnStripe = {
    refundId: string
    amount: number
    status: 'PENDING' | 'SUCCEEDED' | 'FAILED'
    metadata: Record<string, string>
    pi: string
  }
  /** Las devoluciones que Stripe tiene, por su llave idempotente (la misma llave devuelve la misma). */
  const enStripe = new Map<string, EnStripe>()
  /** Cómo nace la siguiente devolución. */
  let estadoNuevo: EnStripe['status'] = 'SUCCEEDED'
  let refundSpy: jest.SpyInstance
  const espias: jest.SpyInstance[] = []
  const leerPi = (paymentIntentId: string, piStatus: 'requires_capture' | 'succeeded') => ({
    sessionStatus: 'complete',
    paymentIntentId,
    piStatus,
    amountCapturableCents: piStatus === 'requires_capture' ? 20_000 : 0,
    amountReceivedCents: piStatus === 'succeeded' ? 20_000 : 0,
    captureBefore: enUnRato(7 * 24 * 60 * MIN),
    card: { brand: 'visa', last4: '4242', funding: 'credit' },
    paymentMethodType: 'card',
    authorizedAt: hace(MIN / 2),
  })
  const stripeDevuelve = async (_m: unknown, p: any) => {
    if (!enStripe.has(p.idempotencyKey)) {
      enStripe.set(p.idempotencyKey, {
        refundId: `re_itest_devolver_${m.RUN}_${enStripe.size + 1}`,
        amount: p.amount,
        status: estadoNuevo,
        metadata: p.metadata,
        pi: p.paymentIntentId,
      })
    }
    const d = enStripe.get(p.idempotencyKey)!
    return { refundId: d.refundId, amount: d.amount, status: d.status }
  }
  /** Stripe cambia el estado de la devolución de ESTA fila. */
  const stripeDice = (cardRefundId: string, status: EnStripe['status']) => {
    const d = [...enStripe.values()].find(x => x.metadata?.cardRefundId === cardRefundId)
    if (!d) throw new Error(`Stripe no tiene la devolución de ${cardRefundId}`)
    d.status = status
  }
  const devolucionesDe = (pi: string) =>
    [...enStripe.values()]
      .filter(d => d.pi === pi)
      .map(d => ({ refundId: d.refundId, status: d.status, amountCents: d.amount, failureReason: null, metadata: d.metadata }))

  // ── El pedido, por su flujo real ──
  type Pedido = { orderId: string; onlineOrderId: string; chargeId: string; pi: string; clientaId: string; trackingToken: string }
  /** 2 × Flautas ($200) pagadas con tarjeta «al llegar» y cobradas: espera a que la clienta llegue. */
  const pagado = async (): Promise<Pedido> => {
    const c = await m.clienta()
    const v = ventanaAlLlegar(HORARIO, new Date(), TZ)!
    const { trackingToken } = await createCardOnlineDraft(
      {
        venueId: m.venueId,
        venueSlug: `itest-yallego-devolver-${m.RUN}`,
        idempotencyKey: llave(),
        items: [{ productId: m.productoP, quantity: 2 }],
        expectedTotal: '200.00',
        customer: { name: 'Clienta ITEST' },
        customerId: c.id,
        verifiedPhone: c.phone,
        modalidad: 'AL_LLEGAR',
        valeHastaVisto: v.valeHasta.toISOString(),
        abrimosVisto: v.abrimos?.toISOString() ?? null,
      },
      { assertCanCreate: async () => {} },
    )
    const borrador = await prisma.onlineOrderCharge.findUniqueOrThrow({ where: { trackingToken } })
    const pi = `pi_itest_devolver_${m.RUN}_${++seq}`
    pagos.set(borrador.checkoutSessionId!, pi)
    await expect(confirmCardAuthorization(borrador.id)).resolves.toBe('CREATED')
    const cargo = await prisma.onlineOrderCharge.findUniqueOrThrow({ where: { id: borrador.id }, include: { onlineOrder: true } })
    expect([cargo.status, cargo.onlineOrder!.status]).toEqual(['CAPTURED', 'AWAITING_ARRIVAL'])
    return {
      orderId: cargo.onlineOrder!.orderId,
      onlineOrderId: cargo.onlineOrderId!,
      chargeId: cargo.id,
      pi,
      clientaId: c.id,
      trackingToken: cargo.onlineOrder!.trackingToken,
    }
  }
  /** Pasó su hora hace un minuto; con `marcado`, el trabajo de folios ya le puso `noArrivalAt`. */
  const vence = async (p: Pedido, marcado = false) => {
    await prisma.onlineOrder.update({ where: { id: p.onlineOrderId }, data: { pickupDeadlineAt: hace(MIN) } })
    if (marcado) expect(await marcarSinLlegada({ venueId: m.venueId }, () => new Date())).toBe(1)
  }
  const llega = (p: Pedido) => yaLlegoPagado({ venueId: m.venueId, orderId: p.orderId, staffId: m.cajeraB })
  /** «Devolver» como lo manda el panel: con la lista al día y el efecto que vio el dueño (`null`: un panel viejo, que no lo manda). */
  const devolver = async (p: Pedido, o: { destino?: CardRefundDestino; key?: string; efecto?: EfectoDeDevolucion | null } = {}) =>
    refundCardOnlineOrder({
      venueId: m.venueId,
      orderId: p.orderId,
      amount: new Prisma.Decimal('200.00'),
      reason: 'CANCELLED_ORDER',
      staffId: m.cajeraA,
      idempotencyKey: o.key ?? llave(),
      note: null,
      expectedLatestRefundId: (await listCardRefunds(m.venueId, p.orderId))[0]?.id ?? null,
      destino: o.destino ?? 'CARD',
      ...(o.efecto === null ? {} : { efectoEsperado: { efecto: o.efecto ?? 'EN_ESPERA' } }),
    })

  // ── Lecturas ──
  const pedidoDe = (p: Pedido) => prisma.onlineOrder.findUniqueOrThrow({ where: { id: p.onlineOrderId } })
  const cuentaDe = (p: Pedido) => prisma.order.findUniqueOrThrow({ where: { id: p.orderId } })
  const filasDe = (p: Pedido) => prisma.onlineOrderCardRefund.findMany({ where: { venueId: m.venueId, chargeId: p.chargeId }, take: 10 })
  const pagosDe = (p: Pedido) => prisma.payment.findMany({ where: { venueId: m.venueId, orderId: p.orderId }, take: 10 })
  const devueltoEnLibro = async (p: Pedido) => (await pagosDe(p)).filter(x => x.type === 'REFUND').map(x => x.amount.toFixed(2))
  const cierresDe = (p: Pedido) =>
    prisma.activityLog.findMany({
      where: { venueId: m.venueId, entityId: p.onlineOrderId, action: 'ONLINE_ORDER_CLOSED_AS_REFUNDED' },
      select: { data: true },
      take: 5,
    })
  const existencia = async () =>
    Number((await prisma.inventory.findFirstOrThrow({ where: { venueId: m.venueId, productId: m.productoP } })).currentStock)
  /** Ni comanda ni marca de cocina, ni vale de salida o de regreso, ni existencias movidas. */
  const sinMercancia = async (p: Pedido) => {
    expect((await cuentaDe(p)).kitchenPendingAt).toBeNull()
    expect(await m.comandas(p.orderId)).toBe(0)
    expect(await prisma.inventoryPosting.count({ where: { venueId: m.venueId, sourceId: p.orderId } })).toBe(0)
    expect(await prisma.inventoryPosting.count({ where: { venueId: m.venueId, orderId: p.orderId } })).toBe(0)
    expect(await existencia()).toBe(1000)
  }
  /** «Devuelto» de verdad: cerrado una vez, con el dinero en el libro y la venta como cualquier venta devuelta. */
  const quedoDevuelto = async (p: Pedido) => {
    const oo = await pedidoDe(p)
    expect(oo).toMatchObject({ status: 'COMPLETED', refundRequestedAt: expect.any(Date), refundedAt: expect.any(Date), arrivedAt: null })
    expect(oo.completedAt).toEqual(oo.refundedAt)
    expect(await cierresDe(p)).toEqual([{ data: expect.objectContaining({ desde: 'AWAITING_ARRIVAL' }) }])
    expect(await devueltoEnLibro(p)).toEqual(['-200.00'])
    expect(await cuentaDe(p)).toMatchObject({ status: 'COMPLETED', paymentStatus: 'PAID' })
    await sinMercancia(p)
  }
  /** No se movió dinero ni quedó apartado. */
  const nadaDevuelto = async (p: Pedido) => {
    expect(refundSpy).not.toHaveBeenCalled()
    expect(await filasDe(p)).toHaveLength(0)
    expect(await devueltoEnLibro(p)).toEqual([])
    expect(await pedidoDe(p)).toMatchObject({ refundRequestedAt: null, refundedAt: null })
  }
  /** Lo que salió por sockets: nunca el estado que las apps instaladas no conocen. */
  const sockets = () => JSON.stringify((socketManager.broadcastToVenue as jest.Mock).mock.calls)
  const avisoAlNegocio = () => (sendVenueNotification as jest.Mock).mock.calls.map(([, n]) => n.message).join('\n')

  // Mide QUÉ se devuelve, no la velocidad de la cotización: con 800 ms, una máquina cargada contesta 503.
  const limites = { ...SIMULACION.transaccion }
  beforeAll(async () => {
    Object.assign(SIMULACION.transaccion, { maxWait: 10_000, timeout: 20_000 })
    await prisma.venue.update({ where: { id: m.venueId }, data: { phone: '5512345678' } })
    await prisma.product.update({ where: { id: m.productoP }, data: { trackInventory: true, inventoryMethod: 'QUANTITY' } })
    await prisma.inventory.create({ data: { venueId: m.venueId, productId: m.productoP, currentStock: 1000 } })
    const provider = await prisma.paymentProvider.upsert({
      where: { code: 'STRIPE_CONNECT' },
      update: {},
      create: { code: 'STRIPE_CONNECT', name: 'Stripe Connect', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
    })
    await prisma.ecommerceMerchant.create({
      data: {
        venueId: m.venueId,
        businessName: 'ITEST Devolver al llegar',
        contactEmail: `itest-devolver-alllegar-${m.RUN}@test.com`,
        publicKey: `pk_test_itest_devolver_alllegar_${m.RUN}`,
        secretKeyHash: `itest-devolver-alllegar-${m.RUN}`,
        providerId: provider.id,
        providerCredentials: { connectAccountId: 'acct_itest_devolver_alllegar' },
        chargesEnabled: true,
        platformFeeBps: 100,
        sandboxMode: true,
      },
    })
    const ahora = new Date()
    await prisma.onlineOrderingCajaSignal.create({
      data: {
        venueId: m.venueId,
        deviceKey: `tpv-itest-${m.RUN}`,
        staffId: m.cajeraA,
        lastSeenAt: ahora,
        ultimaCapazAt: ahora,
        ultimaCapazPagadosAt: ahora,
      },
    })
    const p = StripeConnectProvider.prototype
    const doble = (metodo: keyof StripeConnectProvider, hace: (...a: any[]) => unknown) => {
      const espia = jest.spyOn(p, metodo as any).mockImplementation(hace as any) as jest.SpyInstance
      espias.push(espia)
      return espia
    }
    doble('createAuthorizationCheckout', async (_m, x) => ({
      id: `cs_itest_${x.idempotencyKey}`,
      url: `https://checkout.stripe.test/${m.RUN}`,
      expiresAt: x.expiresAt,
    }))
    doble('getAuthorization', async (_m, ref) => leerPi(ref.paymentIntentId ?? pagos.get(ref.checkoutSessionId)!, 'requires_capture'))
    doble('capture', async (_m, x) => leerPi(x.paymentIntentId, 'succeeded'))
    refundSpy = doble('refund', stripeDevuelve)
    doble('getRefund', async (_m, id) => {
      const d = [...enStripe.values()].find(x => x.refundId === id)!
      return { refundId: id, status: d.status, amountCents: d.amount, failureReason: null }
    })
    doble('listRefunds', async (_m, pi) => devolucionesDe(pi))
    doble('getApplicationFeeRefundedCents', async () => 0)
    doble('getChargeRefunds', async (_m, pi) => ({
      amountRefundedCents: devolucionesDe(pi).reduce((t, d) => t + (d.status === 'FAILED' ? 0 : d.amountCents), 0),
      refunds: devolucionesDe(pi),
    }))
  })

  /** Lo de la prueba anterior queda resuelto: ningún barrido lo vuelve a tomar. */
  const resolverLoAnterior = async () => {
    if (!m.venueId) return
    const v = { venueId: m.venueId }
    await m.postingsQuietos()
    await prisma.inventory.updateMany({ where: v, data: { currentStock: 1000 } })
    await prisma.onlineOrderCardRefund.updateMany({ where: v, data: { nextCheckAt: new Date('9999-01-01') } })
    await prisma.onlineOrderCharge.updateMany({ where: v, data: { status: 'ABANDONED' } })
    await prisma.onlineOrder.updateMany({ where: v, data: { status: 'COMPLETED', refundedAt: new Date(), printedAt: new Date() } })
    await prisma.order.updateMany({ where: v, data: { kitchenPendingAt: null } })
    await prisma.inventoryPosting.deleteMany({ where: v })
  }
  beforeEach(async () => {
    estadoNuevo = 'SUCCEEDED'
    await resolverLoAnterior()
    await prisma.onlineOrderingSettings.update({
      where: { venueId: m.venueId },
      data: { cardOnlineNadie: true, cardAlLlegar: true, cardAlertFastPollAt: null, lastCardAlertPollAt: null },
    })
  })
  afterAll(async () => {
    Object.assign(SIMULACION.transaccion, limites)
    for (const e of espias) e.mockRestore()
    await resolverLoAnterior()
    if (m.venueId) await prisma.onlineOrderingSettings.updateMany({ where: { venueId: m.venueId }, data: { enabled: false } })
  })

  // ── Lo devuelve ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

  it.each(DESTINOS)('devolver un pagado en espera: COMPLETED + refundedAt; ningún posting de regreso (%s)', async destino => {
    const p = await pagado()
    await expect(devolver(p, { destino })).resolves.toMatchObject({ status: 'RECORDED', replay: false })
    expect(refundSpy).toHaveBeenCalledTimes(destino === 'CARD' ? 1 : 0)
    await quedoDevuelto(p)
    expect(sockets()).toContain('COMPLETED')
    expect(sockets()).not.toContain('AWAITING_ARRIVAL')
  })

  it('ya vencido, con su marca o sin ella: también se cierra «Devuelto», y la marca se queda', async () => {
    const [sinMarca, conMarca] = [await pagado(), await pagado()]
    await vence(conMarca, true)
    await vence(sinMarca)
    const { noArrivalAt } = await pedidoDe(conMarca)
    expect(noArrivalAt).not.toBeNull()
    for (const p of [sinMarca, conMarca]) {
      await expect(devolver(p, { efecto: 'SIN_LLEGADA' })).resolves.toMatchObject({ status: 'RECORDED' })
      await quedoDevuelto(p)
    }
    expect((await pedidoDe(conMarca)).noArrivalAt).toEqual(noArrivalAt)
  })

  it('devuelto completo sin llegada: la venta sigue en PAID, el pedido ya no está en AWAITING_ARRIVAL y ni el seguimiento ni «Mi cuenta» traen enEspera', async () => {
    const p = await pagado()
    const ve = async () => {
      const { items } = await listarMisPedidos(m.venueId, p.clientaId, {})
      return [await getTrackingByToken(p.trackingToken), items[0]]
    }
    for (const x of await ve()) expect(x).toMatchObject({ enEspera: true })
    await devolver(p)
    expect((await cuentaDe(p)).paymentStatus).toBe('PAID')
    expect((await pedidoDe(p)).status).not.toBe('AWAITING_ARRIVAL')
    for (const x of await ve()) {
      expect(x).toEqual(expect.objectContaining({ refundedAt: expect.any(String) }))
      expect(x).not.toHaveProperty('enEspera')
      expect(JSON.stringify(x)).not.toContain('AWAITING_ARRIVAL')
    }
  })

  it.each(DESTINOS)(
    'pagado en espera que sumó puntos y sellos y se devuelve sin llegada: se revierten una sola vez (%s)',
    async destino => {
      const p = await pagado()
      const clienta = { id: p.clientaId, firstName: 'Clienta', lastName: null }
      const otorgar = () =>
        otorgarLealtadRespetandoReembolsos({ venueId: m.venueId, orderId: p.orderId, orderTotal: 200, legacyCustomer: clienta as any })
      await expect(otorgar()).resolves.toMatchObject({ complete: true })
      const sellos = async () =>
        (await prisma.stampEvent.findMany({ where: { venueId: m.venueId, orderId: p.orderId }, select: { type: true }, take: 10 }))
          .map(s => s.type)
          .sort()
      const movimientos = async () =>
        (await prisma.loyaltyTransaction.findMany({ where: { orderId: p.orderId }, select: { points: true }, take: 10 }))
          .map(x => x.points)
          .sort((a, b) => b - a)
      expect([await m.puntosDe(p.clientaId), await sellos()]).toEqual([200, ['EARN']])

      /** El trabajo real de los efectos, sólo con lo de este negocio. */
      const correrEfectos = async () => {
        await prisma.paymentEffect.updateMany({ where: { venueId: m.venueId, status: 'PENDING' }, data: { nextAttemptAt: new Date(0) } })
        for (const c of await claimPaymentEffects({ now: new Date() })) if (c.venueId === m.venueId) await runClaimedPaymentEffect(c)
      }
      const r = await devolver(p, { destino })
      for (let i = 0; i < 2; i++) await correrEfectos()
      await advanceCardRefund(r.cardRefundId)
      await otorgar() // el trabajo de la lealtad vuelve a pasar: una venta devuelta no gana otra vez
      expect(await m.puntosDe(p.clientaId)).toBe(0)
      expect([await movimientos(), await sellos()]).toEqual([
        [200, -200],
        ['EARN', 'REVERSAL'],
      ])
    },
  )

  // ── El banco no la acepta ────────────────────────────────────────────────────────────────────────────────────────────────────

  describe('Stripe rechaza la devolución', () => {
    /** La devolución falla: la reserva se retira y no se movió nada más, ni en la cocina. */
    const rechazada = async (p: Pedido, antes: Awaited<ReturnType<typeof pedidoDe>>) => {
      const { updatedAt } = await pedidoDe(p)
      expect(await pedidoDe(p)).toEqual({ ...antes, updatedAt })
      expect(antes).toMatchObject({ status: 'AWAITING_ARRIVAL', refundRequestedAt: null, refundedAt: null })
      expect(await devueltoEnLibro(p)).toEqual([])
      await sinMercancia(p)
      expect(avisoAlNegocio()).not.toContain('Por entregar')
      expect(sockets()).not.toContain('AWAITING_ARRIVAL')
    }

    it('antes de vencer: vuelve a esperar, y «Ya llegó» lo suelta', async () => {
      const p = await pagado()
      const antes = await pedidoDe(p)
      estadoNuevo = 'FAILED'
      await expect(devolver(p)).resolves.toMatchObject({ status: 'FAILED' })
      await rechazada(p, antes)
      expect(avisoAlNegocio()).toContain('El pedido sigue esperando a que llegue;')
      await expect(llega(p)).resolves.toMatchObject({ outcome: 'OK' })
    })

    it('después de vencer: queda en el pendiente', async () => {
      const p = await pagado()
      await vence(p, true)
      const antes = await pedidoDe(p)
      expect(antes.noArrivalAt).not.toBeNull()
      estadoNuevo = 'FAILED'
      await expect(devolver(p, { efecto: 'SIN_LLEGADA' })).resolves.toMatchObject({ status: 'FAILED' })
      await rechazada(p, antes)
      expect(avisoAlNegocio()).toContain('El pedido sigue como «Pagado · sin llegada registrada»;')
      await expect(llega(p)).resolves.toMatchObject({ outcome: 'VENCIDO_PAGADO' })
    })

    it('venció mientras el banco contestaba: el aviso dice cómo está ahora', async () => {
      const p = await pagado()
      estadoNuevo = 'PENDING'
      const r = await devolver(p)
      expect((await pedidoDe(p)).refundRequestedAt).not.toBeNull()
      await vence(p)
      const antes = await pedidoDe(p)
      stripeDice(r.cardRefundId, 'FAILED')
      await expect(advanceCardRefund(r.cardRefundId)).resolves.toBe('FAILED')
      await rechazada(p, { ...antes, refundRequestedAt: null })
      expect(avisoAlNegocio()).toContain('sigue como «Pagado · sin llegada registrada»')
      // Y ya libre, el trabajo de folios lo toma como a cualquier vencido.
      expect(await marcarSinLlegada({ venueId: m.venueId }, () => new Date())).toBe(1)
    })
  })

  // ── Contra «Ya llegó» ────────────────────────────────────────────────────────────────────────────────────────────────────────

  describe('devuelto de verdad y luego «Ya llegó»: CANCELADO, sin comanda ni vale', () => {
    it.each(DESTINOS)('terminada (%s)', async destino => {
      const p = await pagado()
      await devolver(p, { destino })
      await expect(llega(p)).resolves.toMatchObject({ outcome: 'CANCELADO' })
      await quedoDevuelto(p)
    })

    it('en curso, a la tarjeta: el banco todavía no contesta', async () => {
      const p = await pagado()
      estadoNuevo = 'PENDING'
      const r = await devolver(p)
      expect(r.status).toBe('PENDING')
      await expect(llega(p)).resolves.toMatchObject({ outcome: 'CANCELADO' })
      // Reservado no es devuelto: sin su renglón en el libro no se cierra.
      await expect(cerrarComoDevuelto({ venueId: m.venueId, orderId: p.orderId, now: new Date(), staffId: null })).resolves.toBe(false)
      await sinMercancia(p)
      expect(await pedidoDe(p)).toMatchObject({ status: 'AWAITING_ARRIVAL', arrivedAt: null, refundedAt: null })

      stripeDice(r.cardRefundId, 'SUCCEEDED')
      await expect(advanceCardRefund(r.cardRefundId)).resolves.toBe('RECORDED')
      await expect(llega(p)).resolves.toMatchObject({ outcome: 'CANCELADO' })
      await quedoDevuelto(p)
    })

    it('en curso, a saldo a favor: «Ya llegó» entra con la devolución escrita y sin confirmar', async () => {
      const p = await pagado()
      const [r, l] = await m.cruce(
        () => devolver(p, { destino: 'STORE_CREDIT' }),
        () => llega(p),
        ORDEN,
      )
      expect([r.status, l.outcome]).toEqual(['RECORDED', 'CANCELADO'])
      await quedoDevuelto(p)
    })
  })

  describe('devolver mientras otra caja toca «Ya llegó»: gana uno; nunca ACCEPTED con refundedAt', () => {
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
      return Promise.allSettled(corriendo)
    }

    it.each(DESTINOS)('gana la devolución (%s): «Ya llegó» contesta CANCELADO', async destino => {
      const p = await pagado()
      const [r, l] = await formados(
        p,
        () => devolver(p, { destino }),
        () => llega(p),
      )
      expect(r).toMatchObject({ status: 'fulfilled', value: { status: 'RECORDED' } })
      expect(l).toMatchObject({ status: 'fulfilled', value: { outcome: 'CANCELADO' } })
      await quedoDevuelto(p)
    })

    it.each(DESTINOS)('gana «Ya llegó»: la devolución (%s) se rechaza sin mover dinero', async destino => {
      const p = await pagado()
      const [l, r] = await formados(
        p,
        () => llega(p),
        () => devolver(p, { destino }),
      )
      expect(l).toMatchObject({ status: 'fulfilled', value: { outcome: 'OK' } })
      expect(r).toMatchObject({ status: 'rejected', reason: { code: 'REFUND_EFFECT_CHANGED', details: { efecto: 'POR_ENTREGAR' } } })
      expect((await pedidoDe(p)).status).toBe('ACCEPTED')
      await nadaDevuelto(p)
    })
  })

  // ── El SERVIDOR muere ────────────────────────────────────────────────────────────────────────────────────────────────────────

  describe('devolución con el SERVIDOR muerto tras Stripe: el reconciliador la cierra; nunca rearma cocina', () => {
    it('Stripe devolvió y se perdió su respuesta', async () => {
      const p = await pagado()
      refundSpy.mockImplementationOnce(async (_m: unknown, x: any) => {
        await stripeDevuelve(_m, x)
        throw Object.assign(new Error('el proceso murió'), { type: 'StripeConnectionError' })
      })
      const r = await devolver(p)
      expect(r).toMatchObject({ status: 'UNKNOWN', cardRefundStatus: 'SENDING' })
      expect(await pedidoDe(p)).toMatchObject({ status: 'AWAITING_ARRIVAL', refundRequestedAt: expect.any(Date), refundedAt: null })
      await expect(llega(p)).resolves.toMatchObject({ outcome: 'CANCELADO' })
      await sinMercancia(p)

      await expect(advanceCardRefundForSweep(r.cardRefundId, enUnRato(MIN))).resolves.toMatchObject({ status: 'RECORDED' })
      expect(refundSpy).toHaveBeenCalledTimes(1)
      await quedoDevuelto(p)
    })

    it('la devolución quedó anotada y el pedido sin cerrar', async () => {
      const p = await pagado()
      jest.mocked(cerrarComoDevueltoEnTx).mockImplementationOnce(async () => {
        throw new Error('el proceso murió')
      })
      await expect(devolver(p)).resolves.toMatchObject({ status: 'RECORDED' })
      expect(await pedidoDe(p)).toMatchObject({ status: 'AWAITING_ARRIVAL', refundRequestedAt: expect.any(Date), refundedAt: null })
      await sinMercancia(p)

      await expect(cerrarDevueltosPendientes({ venueId: m.venueId }, new Date())).resolves.toBe(1)
      await quedoDevuelto(p)
      await expect(cerrarDevueltosPendientes({ venueId: m.venueId }, new Date())).resolves.toBe(0)
    })
  })

  // ── El efecto que confirma el dueño ──────────────────────────────────────────────────────────────────────────────────────────

  describe('el efecto que confirma el dueño', () => {
    const efecto = (p: Pedido) => efectoDeDevolverUnPedido(m.venueId, p.orderId)
    const entrega = (p: Pedido) => markOnlineOrderDelivered({ venueId: m.venueId, orderId: p.orderId, staffId: m.cajeraA })

    it('la lista de «Devolver» lo dice en cada momento del pedido', async () => {
      const [p, q] = [await pagado(), await pagado()]
      expect(await efecto(p)).toBe('EN_ESPERA')
      await llega(p)
      expect(await efecto(p)).toBe('POR_ENTREGAR')
      await entrega(p)
      expect(await efecto(p)).toBe('ENTREGADO')
      await vence(q)
      expect(await efecto(q)).toBe('SIN_LLEGADA')
      // Marcado, aunque alguien le mueva la hora.
      await marcarSinLlegada({ venueId: m.venueId }, () => new Date())
      await prisma.onlineOrder.update({ where: { id: q.onlineOrderId }, data: { pickupDeadlineAt: enUnRato(60 * MIN) } })
      expect(await efecto(q)).toBe('SIN_LLEGADA')
      expect(await efectoDeDevolverUnPedido('otra-sucursal', p.orderId)).toBeNull()
    })

    it.each(DESTINOS)(
      'devolución sin efecto de un pedido al llegar (panel viejo): rechazada, también después de llegar (%s)',
      async destino => {
        const p = await pagado()
        const viejo = () => devolver(p, { destino, efecto: null })
        await expect(viejo()).rejects.toMatchObject({ statusCode: 400, message: ACTUALIZA })
        await nadaDevuelto(p)
        await llega(p)
        await expect(viejo()).rejects.toMatchObject({ statusCode: 400, message: ACTUALIZA })
        await entrega(p)
        await expect(viejo()).rejects.toMatchObject({ statusCode: 400, message: ACTUALIZA })
        await nadaDevuelto(p)
        await expect(devolver(p, { destino, efecto: 'ENTREGADO' })).resolves.toMatchObject({ status: 'RECORDED' })
        expect((await pedidoDe(p)).refundedAt).not.toBeNull()
      },
    )

    it.each(DESTINOS)('la misma llave ya registrada devuelve su resultado, aunque no traiga el efecto (%s)', async destino => {
      const p = await pagado()
      const key = llave()
      const primera = await devolver(p, { destino, key })
      await expect(devolver(p, { destino, key, efecto: null })).resolves.toEqual({ ...primera, replay: true })
      expect(refundSpy).toHaveBeenCalledTimes(destino === 'CARD' ? 1 : 0)
      expect(await filasDe(p)).toHaveLength(1)
      await quedoDevuelto(p)
    })

    it.each<[string, EfectoDeDevolucion, EfectoDeDevolucion, (p: Pedido) => Promise<unknown>]>([
      ['llegó', 'EN_ESPERA', 'POR_ENTREGAR', p => llega(p)],
      ['venció', 'EN_ESPERA', 'SIN_LLEGADA', p => vence(p)],
      ['venció y ya se marcó', 'EN_ESPERA', 'SIN_LLEGADA', p => vence(p, true)],
      ['se entregó', 'POR_ENTREGAR', 'ENTREGADO', async p => (await llega(p), entrega(p))],
    ])('el efecto cambió (%s): 409 con el efecto nuevo, sin mover dinero', async (_que, visto, ahora, cambia) => {
      for (const destino of DESTINOS) {
        const p = await pagado()
        await cambia(p)
        const antes = await pedidoDe(p)
        await expect(devolver(p, { destino, efecto: visto })).rejects.toMatchObject({
          statusCode: 409,
          code: 'REFUND_EFFECT_CHANGED',
          details: { efecto: ahora },
        })
        await nadaDevuelto(p)
        expect(await pedidoDe(p)).toEqual(antes)
        await expect(devolver(p, { destino, efecto: ahora })).resolves.toMatchObject({ status: 'RECORDED' })
        refundSpy.mockClear()
      }
    })
  })

  // ── Lo que no pasa por aquí ──────────────────────────────────────────────────────────────────────────────────────────────────

  it.each(['panel', 'TPV'] as const)('el reembolso genérico (%s) de un pedido en espera: rechazado y cero escrituras', async por => {
    const p = await pagado()
    const [cobro] = await pagosDe(p)
    const foto = async () => ({ pedido: await pedidoDe(p), cuenta: await cuentaDe(p), pagos: await pagosDe(p), filas: await filasDe(p) })
    const antes = await foto()
    const intento =
      por === 'panel'
        ? issueRefund({ venueId: m.venueId, paymentId: cobro.id, amount: 20_000, reason: 'CANCELLED_ORDER', staffId: m.cajeraA })
        : recordRefund(
            m.venueId,
            {
              venueId: m.venueId,
              originalPaymentId: cobro.id,
              originalOrderId: p.orderId,
              amount: 20_000,
              reason: 'CUSTOMER_REQUEST',
              authorizationNumber: 'RF-ITEST',
              referenceNumber: randomUUID(),
              isPartialRefund: false,
              currency: 'MXN',
              idempotencyKey: randomUUID(),
            } as Parameters<typeof recordRefund>[1],
            m.cajeraA,
          )
    await expect(intento).rejects.toMatchObject({ code: 'ONLINE_ORDER_REFUND_VIA_ONLINE_ORDERS' })
    expect(await foto()).toEqual(antes)
    expect(refundSpy).not.toHaveBeenCalled()
    await sinMercancia(p)
  })

  it('sin su reserva nadie lo cierra «Devuelto», ni el reconciliador lo toma', async () => {
    const p = await pagado()
    estadoNuevo = 'PENDING'
    const r = await devolver(p)
    const sinReserva = await prisma.onlineOrder.update({ where: { id: p.onlineOrderId }, data: { refundRequestedAt: null } })
    stripeDice(r.cardRefundId, 'SUCCEEDED')
    await expect(advanceCardRefund(r.cardRefundId)).resolves.toBe('RECORDED')
    expect(await pedidoDe(p)).toEqual(sinReserva)
    jest.mocked(cerrarComoDevueltoEnTx).mockClear()
    await expect(cerrarDevueltosPendientes({ venueId: m.venueId }, new Date())).resolves.toBe(0)
    expect(cerrarComoDevueltoEnTx).not.toHaveBeenCalled()
  })

  it('uno de salida queda intacto en la reserva, el cierre, el reconciliador y el retiro de la reserva', async () => {
    // Los de salida se pagan en caja y nunca llegan aquí: se fuerza uno con cargo para probar que ninguna condición lo toma.
    const p = await pagado()
    await prisma.onlineOrder.update({ where: { id: p.onlineOrderId }, data: { salidaDeReservaId: 'reserva-itest' } })
    const intacto = async (antes: Awaited<ReturnType<typeof pedidoDe>>) => expect(await pedidoDe(p)).toEqual(antes)

    // La reserva.
    const antes = await pedidoDe(p)
    estadoNuevo = 'PENDING'
    const r = await devolver(p, { efecto: 'ENTREGADO' })
    expect(r.status).toBe('PENDING')
    await intacto(antes)

    // El cierre y el reconciliador, aunque trajera la marca.
    const marcado = await prisma.onlineOrder.update({ where: { id: p.onlineOrderId }, data: { refundRequestedAt: new Date() } })
    stripeDice(r.cardRefundId, 'SUCCEEDED')
    await expect(advanceCardRefund(r.cardRefundId)).resolves.toBe('RECORDED')
    await intacto(marcado)
    await expect(cerrarComoDevuelto({ venueId: m.venueId, orderId: p.orderId, now: new Date(), staffId: null })).resolves.toBe(false)
    jest.mocked(cerrarComoDevueltoEnTx).mockClear()
    await expect(cerrarDevueltosPendientes({ venueId: m.venueId }, new Date())).resolves.toBe(0)
    expect(cerrarComoDevueltoEnTx).not.toHaveBeenCalled()
    await intacto(marcado)

    // El retiro de la reserva cuando el banco dice que no.
    await prisma.onlineOrderCardRefund.update({ where: { id: r.cardRefundId }, data: { status: 'PENDING', refundPaymentId: null } })
    stripeDice(r.cardRefundId, 'FAILED')
    await expect(advanceCardRefund(r.cardRefundId)).resolves.toBe('FAILED')
    await intacto(marcado)
  })
})
