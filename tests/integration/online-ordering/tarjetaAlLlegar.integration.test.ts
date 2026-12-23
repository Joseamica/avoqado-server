// tests/integration/online-ordering/tarjetaAlLlegar.integration.test.ts
/**
 * Integration (REAL DB) — hz:be9ff982:D1: confirmar la tarjeta que se pagó AL PEDIR con la caja apagada. El borrador nace como pedido
 * pagado en espera (`AWAITING_ARRIVAL`) con su cargo `CAPTURING` en la misma transacción, y se cobra después del commit. Lo que los
 * simulacros no prueban: qué ve OTRA conexión cuando sale la captura, el reloj leído bajo el candado real de admisión, el folio contra
 * la base y que, si el proceso muere antes de Stripe, el conciliador lo cobre con la misma clave.
 * Stripe es un doble con su estado por PaymentIntent (nunca el de verdad). El negocio de prueba: `alLlegar.mundo.ts`.
 * Aquí se afirma lo que Stripe recibió y que nada se suelta; cómo queda el pedido al TERMINAR la captura es de `finishCapture`.
 */
import { Prisma } from '@prisma/client'
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import prisma from '@/utils/prismaClient'
import { socketManager } from '@/communication/sockets/managers/socketManager'
import { StripeConnectProvider } from '@/services/payments/providers/stripe-connect.provider'
import { SIMULACION } from '@/services/online-ordering/beneficios.service'
import { confirmCardAuthorization } from '@/services/online-ordering/card/confirm.service'
import { createCardOnlineDraft } from '@/services/online-ordering/card/draft.service'
import { reconcileCardCharges, visitEarlyNadieDrafts } from '@/services/online-ordering/card/reconcile.service'
import { ventanaAlLlegar } from '@/services/online-ordering/hours'
import { notifyOrderEvent } from '@/services/online-ordering/notifications.service'
import { lockAdmission } from '@/services/online-ordering/order.service'
import { generateOrderNumber } from '@/services/online-ordering/orderNumber'
import { generateTrackingToken } from '@/services/online-ordering/trackingToken'
import { HORARIO, TZ, dormir, mundoYaLlego } from './alLlegar.mundo'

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
  const borrador = async (o: { clienta?: Clienta; now?: Date; deAhora?: boolean } = {}) => {
    const now = o.now ?? new Date()
    const c = o.clienta ?? (await m.clienta())
    const v = ventanaAlLlegar(HORARIO, now, TZ)!
    const d = await createCardOnlineDraft(
      {
        venueId: m.venueId,
        venueSlug: `itest-yallego-tarjeta-${m.RUN}`,
        idempotencyKey: `alllegar-tarjeta-${m.RUN}-${++seq}-`.padEnd(40, 'x'),
        items: [{ productId: m.productoP, quantity: 2 }],
        expectedTotal: '200.00',
        customer: { name: 'Clienta ITEST' },
        customerId: c.id,
        verifiedPhone: c.phone,
        ...(o.now ? { now } : {}),
        ...(o.deAhora
          ? {}
          : { modalidad: 'AL_LLEGAR' as const, valeHastaVisto: v.valeHasta.toISOString(), abrimosVisto: v.abrimos?.toISOString() ?? null }),
      },
      { assertCanCreate: async () => {} },
    )
    const fila = await prisma.onlineOrderCharge.findUniqueOrThrow({ where: { trackingToken: d.trackingToken } })
    return { chargeId: fila.id, valeHasta: v.valeHasta }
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
    expect(['CAPTURING', 'CAPTURED']).toContain((await cargo(b.chargeId)).status)
  }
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
    const auth = jest.spyOn(p, 'getAuthorization')
    auth.mockImplementation((async (_m: any, ref: any) => {
      if (ref.paymentIntentId) {
        if (muerto) throw murio()
        return leerPi(ref.paymentIntentId)
      }
      const pi = pagos.get(ref.checkoutSessionId)
      return pi ? leerPi(pi) : { sessionStatus: 'open', piStatus: null, paymentIntentId: null, amountCapturableCents: 0 }
    }) as any)
    captureSpy = jest.spyOn(p, 'capture')
    voidSpy = jest.spyOn(p, 'voidAuthorization')
    espias.push(sesion, auth, captureSpy, voidSpy)
  })

  beforeEach(async () => {
    muerto = false
    alCobrar.length = 0
    captureSpy.mockImplementation((async (_m: any, x: any) => {
      const c = await prisma.onlineOrderCharge.findFirst({
        where: { paymentIntentId: x.paymentIntentId },
        select: { status: true, onlineOrder: { select: { status: true } } },
      })
      alCobrar.push({ pedido: c?.onlineOrder?.status, cargo: c?.status })
      if (muerto) throw murio()
      pis.get(x.paymentIntentId)!.estado = 'succeeded'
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
    muerto = true // sólo lo que hace la confirmación: lo del final de la captura es de `finishCapture`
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

    muerto = false
    await prisma.onlineOrderCharge.update({ where: { id: b.chargeId }, data: { updatedAt: hace(2 * MIN) } })
    await reconcileCardCharges(new Date(), read => read())
    const envios = capturasA(b.pi)
    expect(envios).toHaveLength(2)
    expect(envios[1][1]).toEqual(envios[0][1]) // la misma clave y los mismos parámetros
    expect(pis.get(b.pi)!.estado).toBe('succeeded')
    expect(liberacionesA(b.pi)).toHaveLength(0)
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
