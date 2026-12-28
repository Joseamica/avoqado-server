/**
 * Integración (base REAL desechable) — hz:a5bfc2b4:D1: pagar con tarjeta en línea un pedido con algo cubierto por el paquete. La página de
 * Stripe se abre por lo que falta por pagar; el crédito NO se aparta: se gasta al confirmarse la tarjeta, junto con la cuenta. Si para
 * entonces ya no alcanza, no nace el pedido y la tarjeta se suelta: nunca un cobro sin pedido ni un pedido por menos de lo autorizado.
 *
 * El borrador entra por la ruta de verdad (`POST …/orders` con `CARD_ONLINE`) y la confirmación por sus tres caminos: el aviso de Stripe, el
 * seguimiento de la página y el conciliador. Stripe es un doble con su estado por PaymentIntent: ninguna llamada real.
 */
jest.mock('express-rate-limit', () => ({ __esModule: true, default: () => (_req: any, _res: any, next: any) => next() }))
jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() },
}))
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn(async () => ({ notified: 0 })) }))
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
// La bitácora que se escribe sin esperarla no llega tarde a la limpieza.
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))

import express from 'express'
import request from 'supertest'
import { randomUUID } from 'node:crypto'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import onlineOrderingPublicRoutes from '@/routes/public/onlineOrdering.public.routes'
import { SIMULACION } from '@/services/online-ordering/beneficios.service'
import { confirmCardAuthorization } from '@/services/online-ordering/card/confirm.service'
import { reconcileCardCharges } from '@/services/online-ordering/card/reconcile.service'
import { ventanaAlLlegar } from '@/services/online-ordering/hours'
import { getTrackingByToken } from '@/services/online-ordering/order.service'
import { StripeConnectProvider } from '@/services/payments/providers/stripe-connect.provider'
import { processStripeConnectWebhookEvent } from '@/services/payments/reservation-deposit-webhook.service'
import { elSaldo, enFila } from '../credit-packs/enFila'
import { ADMITE_SALIDAS, TZ, abierta, mundoDeSalida } from './salida.mundo'

jest.setTimeout(90_000)

const MIN = 60_000
const hace = (ms: number) => new Date(Date.now() - ms)
const HORARIO = abierta('09:00', '21:00')
const CUENTA_STRIPE = 'acct_itest_creditos_tarjeta'

describe('Créditos en el carrito: con tarjeta en línea (integración, base real)', () => {
  const original = { ...SIMULACION, transaccion: { ...SIMULACION.transaccion } }
  const espias: jest.SpyInstance[] = []
  // Antes de `mundoDeSalida`: los saldos y los cargos apuntan a lo que borra su limpieza, que corre después de ésta.
  afterAll(async () => {
    Object.assign(SIMULACION, original)
    for (const e of espias) e.mockRestore()
    if (!m.venueId) return
    const v = { where: { venueId: m.venueId } }
    await prisma.creditTransaction.deleteMany(v)
    await prisma.creditPackPurchase.deleteMany(v)
    await prisma.creditPack.deleteMany(v)
    await prisma.onlineOrderCharge.deleteMany(v)
    await prisma.ecommerceMerchant.deleteMany(v)
  })
  const m = mundoDeSalida({ clave: 'cobro' })
  type Clienta = Awaited<ReturnType<typeof m.conTelefono>>
  let ana: Clienta
  let shake: string
  let jugo: string
  let proteina: string
  let packId: string

  // ── Stripe doble ──
  const pagos = new Map<string, string>() // sesión → PaymentIntent
  const pis = new Map<string, { estado: 'requires_capture' | 'succeeded' | 'canceled'; centavos: number }>()
  let checkoutSpy: jest.SpyInstance
  let captureSpy: jest.SpyInstance
  let voidSpy: jest.SpyInstance
  let seq = 0
  const leerPi = (pi: string) => {
    const { estado, centavos } = pis.get(pi)!
    return {
      sessionStatus: 'complete',
      paymentIntentId: pi,
      piStatus: estado,
      amountCapturableCents: estado === 'requires_capture' ? centavos : 0,
      amountReceivedCents: estado === 'succeeded' ? centavos : 0,
      captureBefore: new Date(Date.now() + 7 * 24 * 60 * MIN),
      card: { brand: 'visa', last4: '4242', funding: 'credit' },
      paymentMethodType: 'card',
      authorizedAt: new Date(),
    }
  }

  // ── La tienda ──
  const app = express()
  app.use(express.json())
  app.use('/venues/:venueSlug/ordering', onlineOrderingPublicRoutes)
  app.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode ?? 500).json({ code: err.code, error: err.message }))
  const llave = () => randomUUID().replace(/-/g, '')
  type Pide = { key?: string } & Record<string, unknown>
  /** Toca «Pagar»: abre la página de Stripe por ese total. */
  const pagar = (items: object[], expectedTotal: string, { key = llave(), ...extra }: Pide = {}) =>
    request(app)
      .post(`/venues/${m.slug}/ordering/orders`)
      .set('Idempotency-Key', key)
      .set('Authorization', `Bearer ${ana.sesion}`)
      .send({ items, expectedTotal, paymentMode: 'CARD_ONLINE', customer: { name: 'Clienta ITEST' }, ...extra })
  const cargoDe = (trackingToken: string) => prisma.onlineOrderCharge.findUniqueOrThrow({ where: { trackingToken } })
  /** La página de pago se abrió; devuelve su cargo. */
  const abrio = async (p: ReturnType<typeof pagar>) => {
    const res = await p
    expect({ status: res.status, error: res.body.error }).toEqual({ status: 201, error: undefined })
    expect(res.body.data).toMatchObject({ status: 'AWAITING_PAYMENT', checkoutUrl: expect.stringContaining('checkout.stripe.test') })
    const cargo = await cargoDe(res.body.data.trackingToken)
    // Stripe cobra EXACTAMENTE lo que ella vio.
    expect(checkoutSpy.mock.calls.at(-1)![1]).toMatchObject({ amountCents: new Prisma.Decimal(res.body.data.total).times(100).toNumber() })
    return cargo
  }
  /** No se abrió: 409 con la cotización de hoy, y nada escrito. */
  const cambio = async (p: ReturnType<typeof pagar>) => {
    const abiertas = checkoutSpy.mock.calls.length
    const res = await p
    expect([res.status, res.body.code]).toEqual([409, 'PRICE_CHANGED'])
    expect(checkoutSpy).toHaveBeenCalledTimes(abiertas)
    expect(await prisma.onlineOrderCharge.count({ where: { venueId: m.venueId, status: 'PENDING_AUTH' } })).toBe(0)
    return res.body.details
  }
  /** Lo que la tienda manda al confirmar un 409: lo cubierto de su cotización, `totalEstricto` si viene, y sin lo descartado. */
  const confirmar = (items: object[], d: any) =>
    [
      items.map((i, lineIndex) => ({ ...i, conPaquete: d.quote.lines.find((l: any) => l.lineIndex === lineIndex)?.conPaquete?.unidades })),
      (d.totalEstricto ?? d.quote.total).toFixed(2),
    ] as const

  /** Ella paga en la página: Stripe aparta la tarjeta. */
  const autoriza = (cargo: { checkoutSessionId: string | null; amount: Prisma.Decimal }) => {
    const pi = `pi_itest_creditos_${m.RUN}_${++seq}`
    pagos.set(cargo.checkoutSessionId!, pi)
    pis.set(pi, { estado: 'requires_capture', centavos: cargo.amount.times(100).toNumber() })
    return pi
  }
  const aviso = (cargo: { id: string; checkoutSessionId: string | null }) =>
    processStripeConnectWebhookEvent({
      id: `evt_itest_creditos_${m.RUN}_${++seq}`,
      type: 'checkout.session.completed',
      account: CUENTA_STRIPE,
      livemode: false,
      data: { id: cargo.checkoutSessionId, metadata: { type: 'online_order', chargeId: cargo.id, venueId: m.venueId } },
    })
  /** Ella regresa a la página: el seguimiento confirma los borradores de más de 5 s. */
  const seguimiento = async (cargo: { id: string; trackingToken: string }) => {
    await prisma.onlineOrderCharge.update({ where: { id: cargo.id }, data: { updatedAt: hace(MIN) } })
    return getTrackingByToken(cargo.trackingToken)
  }
  /** La pasada del conciliador, con la página del borrador ya vencida. */
  const conciliar = async (cargo: { id: string }) => {
    await prisma.onlineOrderCharge.update({ where: { id: cargo.id }, data: { checkoutExpiresAt: hace(MIN) } })
    await reconcileCardCharges(new Date(), read => read())
  }

  // ── Sus paquetes ──
  const conProteina = (quantity = 1, extra: object = {}) => ({
    productId: shake,
    quantity,
    modifiers: [{ modifierId: proteina }],
    ...extra,
  })
  /** Una compra suya con `cantidad` créditos de shake; devuelve su saldo. */
  const compra = async (cantidad: number) => {
    const { itemBalances } = await prisma.creditPackPurchase.create({
      data: {
        venueId: m.venueId,
        customerId: ana.id,
        creditPackId: packId,
        amountPaid: 950,
        itemBalances: { create: { productId: shake, originalQuantity: cantidad, remainingQuantity: cantidad } },
      },
      select: { itemBalances: { select: { id: true } } },
    })
    return itemBalances[0].id
  }
  const saldo = async (id: string) => (await prisma.creditItemBalance.findUniqueOrThrow({ where: { id } })).remainingQuantity
  /** La caja se los gastó todos. */
  const gastarEnCaja = (id: string) => prisma.creditItemBalance.update({ where: { id }, data: { remainingQuantity: 0 } })
  const movimientos = () =>
    prisma.creditTransaction.findMany({
      where: { customerId: ana.id },
      select: { type: true, quantity: true, orderId: true, guardadoId: true, creditItemBalanceId: true },
      take: 20,
    })
  const premio = async () => {
    const { id: stampCardId } = await prisma.stampCard.create({
      data: { customerId: ana.id, venueId: m.venueId, cycle: 1, stampsRequired: 7, stampsEarned: 7, completedAt: new Date() },
    })
    const { id } = await prisma.stampReward.create({
      data: {
        stampCardId,
        customerId: ana.id,
        venueId: m.venueId,
        rewardType: 'FREE_PRODUCT',
        rewardLabel: 'Shake gratis',
        parts: [{ tipo: 'PRODUCTO', productId: shake, nombre: 'Shake' }] as Prisma.InputJsonValue,
      },
    })
    return id
  }
  const conPrecio = async (precio: number, hacer: () => Promise<void>) => {
    await prisma.modifier.update({ where: { id: proteina }, data: { price: precio } })
    try {
      await hacer()
    } finally {
      await prisma.modifier.update({ where: { id: proteina }, data: { price: 20 } })
    }
  }

  const suPedido = async (chargeId: string) => {
    const { onlineOrder, status } = await prisma.onlineOrderCharge.findUniqueOrThrow({
      where: { id: chargeId },
      select: {
        status: true,
        onlineOrder: {
          select: {
            status: true,
            requiresAcceptance: true,
            order: {
              select: {
                id: true,
                total: true,
                status: true,
                paymentStatus: true,
                items: {
                  select: { sequence: true, quantity: true, unitPrice: true, total: true, notes: true },
                  orderBy: { externalId: 'asc' },
                },
              },
            },
          },
        },
      },
    })
    const { order, ...pedido } = onlineOrder!
    return {
      cargo: status,
      ...pedido,
      cuenta: {
        ...order,
        total: Number(order.total),
        items: order.items.map(i => ({ ...i, unitPrice: Number(i.unitPrice), total: Number(i.total) })),
      },
    }
  }
  /** No nació nada, la tarjeta se soltó una sola vez y nadie la cobró. */
  const soltada = async (chargeId: string, pi: string) => {
    expect(await prisma.onlineOrderCharge.findUniqueOrThrow({ where: { id: chargeId } })).toMatchObject({
      status: 'RELEASED',
      paymentIntentId: pi,
      onlineOrderId: null,
    })
    expect(pis.get(pi)!.estado).toBe('canceled')
    expect(voidSpy.mock.calls.filter(([, p]) => p.paymentIntentId === pi)).toHaveLength(1)
    expect(captureSpy).not.toHaveBeenCalled()
    expect(await prisma.order.count({ where: { venueId: m.venueId, customerId: ana.id } })).toBe(0)
    expect(await movimientos()).toEqual([])
  }

  beforeAll(async () => {
    await m.ponerTienda()
    await prisma.venue.update({ where: { id: m.venueId }, data: { phone: '5512345678' } })
    const { id: barraId } = await prisma.menuCategory.create({ data: { venueId: m.venueId, name: 'Barra', slug: `barra-${m.RUN}` } })
    const extras = await prisma.modifierGroup.create({
      data: {
        venueId: m.venueId,
        name: 'Extras',
        required: false,
        allowMultiple: true,
        modifiers: { create: { name: 'Proteína', price: 20 } },
      },
      select: { id: true, modifiers: { select: { id: true } } },
    })
    proteina = extras.modifiers[0].id
    const bebida = async (name: string, price: number, conExtras = false) =>
      (
        await prisma.product.create({
          data: {
            venueId: m.venueId,
            categoryId: barraId,
            sku: `${name}-${m.RUN}`,
            name,
            price,
            availableOnline: true,
            allowCreditRedemption: true,
            ...(conExtras && { modifierGroups: { create: { groupId: extras.id } } }),
          },
          select: { id: true },
        })
      ).id
    shake = await bebida('Shake', 95, true)
    jugo = await bebida('Jugo', 80)
    packId = (await prisma.creditPack.create({ data: { venueId: m.venueId, name: '10 shakes', price: 950 }, select: { id: true } })).id
    await prisma.loyaltyConfig.create({ data: { venueId: m.venueId, active: true, stampsEnabled: true, stampsRequired: 7 } })

    const provider = await prisma.paymentProvider.upsert({
      where: { code: 'STRIPE_CONNECT' },
      update: {},
      create: { code: 'STRIPE_CONNECT', name: 'Stripe Connect', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
    })
    await prisma.ecommerceMerchant.create({
      data: {
        venueId: m.venueId,
        businessName: 'ITEST Créditos con tarjeta',
        contactEmail: `itest-creditos-tarjeta-${m.RUN}@test.com`,
        publicKey: `pk_test_itest_creditos_${m.RUN}`,
        secretKeyHash: `itest-creditos-tarjeta-${m.RUN}`,
        providerId: provider.id,
        providerCredentials: { connectAccountId: CUENTA_STRIPE },
        chargesEnabled: true,
        platformFeeBps: 100,
        sandboxMode: true,
      },
    })

    const p = StripeConnectProvider.prototype
    checkoutSpy = jest.spyOn(p, 'createAuthorizationCheckout')
    const authSpy = jest.spyOn(p, 'getAuthorization')
    captureSpy = jest.spyOn(p, 'capture')
    voidSpy = jest.spyOn(p, 'voidAuthorization')
    espias.push(checkoutSpy, authSpy, captureSpy, voidSpy)
    checkoutSpy.mockImplementation(async (_m: any, x: any) => ({
      id: `cs_itest_${x.idempotencyKey}`,
      url: `https://checkout.stripe.test/${m.RUN}`,
      expiresAt: x.expiresAt,
    }))
    authSpy.mockImplementation((async (_m: any, ref: any) => {
      const pi = ref.paymentIntentId ?? pagos.get(ref.checkoutSessionId)
      return pi ? leerPi(pi) : { sessionStatus: 'open', piStatus: null, paymentIntentId: null, amountCapturableCents: 0 }
    }) as any)
    captureSpy.mockImplementation((async (_m: any, x: any) => {
      pis.get(x.paymentIntentId)!.estado = 'succeeded'
      return leerPi(x.paymentIntentId)
    }) as any)
    voidSpy.mockImplementation((async (_m: any, x: any) => {
      pis.get(x.paymentIntentId)!.estado = 'canceled'
      return leerPi(x.paymentIntentId)
    }) as any)
  })

  // Cada caso con su propia clienta, en una tienda de «Nadie» abierta a toda hora y con una caja que avisa las tarjetas.
  beforeEach(async () => {
    Object.assign(SIMULACION, { ...original, global: 3, transaccion: { maxWait: 10_000, timeout: 30_000 } })
    for (const e of [checkoutSpy, captureSpy, voidSpy]) e.mockClear()
    // Lo de la prueba anterior ya no ocupa lugar.
    await prisma.onlineOrderCharge.updateMany({ where: { venueId: m.venueId }, data: { status: 'ABANDONED' } })
    await prisma.onlineOrder.updateMany({ where: { venueId: m.venueId }, data: { status: 'COMPLETED' } })
    const vista = new Date()
    await m.ajustar({
      ...ADMITE_SALIDAS,
      hours: Prisma.DbNull,
      acceptsCardOnline: false,
      cardOnlineNadie: true,
      cardAlLlegar: true,
      lastToPayPollAt: vista,
      lastInboxPollAt: vista,
      lastCardAlertPollAt: vista,
      cardAlertFastPollAt: vista,
    })
    ana = await m.conTelefono()
  })

  describe('al tocar «Pagar»', () => {
    it('🔴 un shake con proteína y paquete: la página se abre por $20 sin tocar el crédito; al confirmarse, cuenta por $20 y un crédito menos', async () => {
      const balanceId = await compra(10)
      const cargo = await abrio(pagar([conProteina(1, { conPaquete: 1, note: 'sin hielo' })], '20.00'))
      expect(Number(cargo.amount)).toBe(20)
      expect((cargo.request as any).quote).toMatchObject({ lines: [{ conPaquete: 1 }] })
      // Mientras paga no se aparta nada.
      expect([await saldo(balanceId), await movimientos()]).toEqual([10, []])

      const pi = autoriza(cargo)
      await aviso(cargo)
      const p = await suPedido(cargo.id)
      expect(p).toMatchObject({ cargo: 'AUTHORIZED', status: 'PENDING_ACCEPTANCE', requiresAcceptance: false, cuenta: { total: 20 } })
      expect(p.cuenta.items).toEqual([{ sequence: 0, quantity: 1, unitPrice: 0, total: 20, notes: 'Pagado con paquete · sin hielo' }])
      expect(await saldo(balanceId)).toBe(9)
      expect(await movimientos()).toEqual([
        { type: 'REDEEM', quantity: -1, orderId: p.cuenta.id, guardadoId: null, creditItemBalanceId: balanceId },
      ])
      expect(pis.get(pi)!.estado).toBe('requires_capture')
      expect(voidSpy).not.toHaveBeenCalled()
    })

    it('🔴 subió el extra: el 409 conserva lo cubierto ($25) y confirmar lo que trae abre el cobro', async () => {
      const balanceId = await compra(10)
      const items = [conProteina(1, { conPaquete: 1 })]
      await conPrecio(25, async () => {
        const d = await cambio(pagar(items, '20.00'))
        expect(d).toMatchObject({ totalEstricto: 25, descartados: [], quote: { total: 25 } })
        expect(d.quote.lines[0].conPaquete).toEqual({ unidades: 1, quedan: 9 })
        expect(Number((await abrio(pagar(...confirmar(items, d)))).amount)).toBe(25)
      })
      expect(await saldo(balanceId)).toBe(10)
    })

    it('🔴 gastaron su último crédito: el 409 dice $115 y sin total aparte, es la decisión de la llave, y confirmarlo abre el cobro', async () => {
      const balanceId = await compra(1)
      await gastarEnCaja(balanceId)
      const items = [conProteina(1, { conPaquete: 1 })]
      const key = llave()
      const d = await cambio(pagar(items, '20.00', { key }))
      expect(d).toMatchObject({ totalEstricto: null, descartados: [], quote: { total: 115 } })
      expect(d.quote.lines[0]).not.toHaveProperty('conPaquete')

      await compra(5)
      expect(await cambio(pagar(items, '20.00', { key }))).toEqual(d)
      const cargo = await abrio(pagar(...confirmar(items, d)))
      expect(Number(cargo.amount)).toBe(115)
    })

    it('🔴 le alcanza para menos de lo que vio: el 409 trae lo que sí cubre, y confirmarlo abre el cobro', async () => {
      await compra(1)
      const items = [conProteina(2, { conPaquete: 2 })]
      const d = await cambio(pagar(items, '40.00'))
      expect(d).toMatchObject({ totalEstricto: null, quote: { total: 135, lines: [{ conPaquete: { unidades: 1, quedan: 0 } }] } })
      expect(Number((await abrio(pagar(...confirmar(items, d)))).amount)).toBe(135)
    })

    it('🔴 cambió el precio y hoy le alcanza para MÁS de lo que vio: el total es el de esa cotización, no el de lo que vio', async () => {
      await compra(10)
      const items = [conProteina(2, { conPaquete: 1 })]
      await conPrecio(25, async () => {
        const d = await cambio(pagar(items, '135.00'))
        // Con lo que vio serían $145; la cotización cubre los dos y son $50. Mandar los dos la dejaría sin poder confirmar.
        expect(d).toMatchObject({ totalEstricto: null, quote: { total: 50, lines: [{ conPaquete: { unidades: 2, quedan: 8 } }] } })
        expect(Number((await abrio(pagar(...confirmar(items, d)))).amount)).toBe(50)
      })
    })

    it('«págalo aparte» en lo único que lleva: el 409 le recuerda que podría', async () => {
      await compra(10)
      const items = [conProteina(1, { aparte: true })]
      await conPrecio(25, async () => {
        const d = await cambio(pagar(items, '115.00'))
        expect(d).toMatchObject({ totalEstricto: 120, quote: { total: 120, lines: [{ podrias: 1 }] } })
        expect(Number((await abrio(pagar(...confirmar(items, d)))).amount)).toBe(120)
      })
    })

    it('🔴 con un premio: rebaja sólo lo que falta; si el premio ya no está, el 409 lo dice y conserva lo cubierto', async () => {
      const balanceId = await compra(1)
      const premioId = await premio()
      const items = [conProteina(2, { conPaquete: 1 })]
      const cargo = await abrio(pagar(items, '40.00', { beneficios: { premioId } }))
      autoriza(cargo)
      await aviso(cargo)
      expect((await suPedido(cargo.id)).cuenta.total).toBe(40)
      expect([await saldo(balanceId), (await prisma.stampReward.findUniqueOrThrow({ where: { id: premioId } })).status]).toEqual([
        0,
        'REDEEMED',
      ])

      await compra(1)
      const d = await cambio(pagar(items, '40.00', { beneficios: { premioId } }))
      expect(d).toMatchObject({
        totalEstricto: 135,
        descartados: ['PREMIO'],
        quote: { total: 135, lines: [{ conPaquete: { unidades: 1 } }] },
      })
      expect(Number((await abrio(pagar(...confirmar(items, d)))).amount)).toBe(135)
    })

    it('todo cubierto y sin extras: no hay nada que cobrar con tarjeta', async () => {
      const balanceId = await compra(1)
      const no = await pagar([{ productId: shake, quantity: 1, conPaquete: 1 }], '0.00')
      expect([no.status, no.body.code]).toEqual([400, 'ZERO_TOTAL'])
      expect(checkoutSpy).not.toHaveBeenCalled()
      expect(await saldo(balanceId)).toBe(1)
    })

    it('🔴 lo que falta no llega al mínimo de la tarjeta ($5): se dice, y no se abre nada', async () => {
      const balanceId = await compra(1)
      await conPrecio(5, async () => {
        const no = await pagar([conProteina(1, { conPaquete: 1 })], '5.00')
        expect([no.status, no.body.code]).toEqual([400, 'CARD_AMOUNT_OUT_OF_RANGE'])
      })
      expect(checkoutSpy).not.toHaveBeenCalled()
      expect(await prisma.onlineOrderCharge.count({ where: { venueId: m.venueId, status: 'PENDING_AUTH' } })).toBe(0)
      expect([await saldo(balanceId), await movimientos()]).toEqual([1, []])
    })

    it('🔴 la tienda de hoy, tenga créditos o no: la misma respuesta de siempre, paga completo y no gasta', async () => {
      const balanceId = await compra(10)
      const items = [conProteina()]
      const d = await cambio(pagar(items, '110.00'))
      // Campo por campo, lo que contesta hoy: ni la oferta ni sus paquetes.
      expect(Object.keys(d).sort()).toEqual(['descartados', 'quote', 'totalEstricto'])
      expect(Object.keys(d.quote).sort()).toEqual(
        ['aplicados', 'beneficios', 'descartados', 'issues', 'lines', 'minOrderAmount', 'ok', 'subtotal', 'total'].sort(),
      )
      expect(d).toMatchObject({ totalEstricto: 115, descartados: [], quote: { total: 115 } })
      expect(d.quote.lines[0]).not.toHaveProperty('conPaquete')

      const cargo = await abrio(pagar(items, '115.00'))
      expect((cargo.request as any).quote.lines[0]).not.toHaveProperty('conPaquete')
      autoriza(cargo)
      await aviso(cargo)
      expect((await suPedido(cargo.id)).cuenta).toMatchObject({
        total: 115,
        items: [{ sequence: 0, quantity: 1, unitPrice: 95, total: 115, notes: null }],
      })
      expect([await saldo(balanceId), await movimientos()]).toEqual([10, []])
    })
  })

  describe('en «Mi equipo»', () => {
    beforeEach(() => m.ajustar({ requiresAcceptance: true, acceptsCardOnline: true }))

    it('🔴 con el teléfono de su sesión, igual; el pedido espera a que lo acepten', async () => {
      const balanceId = await compra(10)
      const customer = { name: 'Clienta ITEST', phone: ana.telefono }
      const cargo = await abrio(pagar([conProteina(3, { conPaquete: 2 }), { productId: jugo, quantity: 1 }], '235.00', { customer }))
      autoriza(cargo)
      await aviso(cargo)
      expect(await suPedido(cargo.id)).toMatchObject({
        cargo: 'AUTHORIZED',
        status: 'PENDING_ACCEPTANCE',
        requiresAcceptance: true,
        cuenta: { total: 235 },
      })
      expect(await saldo(balanceId)).toBe(8)
    })

    it('🔴 con otro teléfono no es ella: 409 con el precio de lista, y dice que fue la sesión', async () => {
      await compra(10)
      const customer = { name: 'Clienta ITEST', phone: '+525511112222' }
      const d = await cambio(pagar([conProteina(1, { conPaquete: 1 })], '20.00', { customer }))
      expect(d).toMatchObject({ motivo: 'SIN_SESION', quote: { total: 115 } })
      expect(d.quote.lines[0]).not.toHaveProperty('conPaquete')
    })
  })

  describe('mientras ella paga', () => {
    it.each<[string, (c: Awaited<ReturnType<typeof cargoDe>>) => Promise<unknown>]>([
      ['el aviso de Stripe', aviso],
      ['el seguimiento de la página', seguimiento],
      ['el conciliador', conciliar],
    ])(
      '🔴 la caja gastó su último crédito y confirma %s: no nace el pedido, se suelta la tarjeta y ella lo sabe',
      async (_quien, confirma) => {
        const balanceId = await compra(1)
        const premioId = await premio()
        const cargo = await abrio(pagar([conProteina(2, { conPaquete: 1 })], '40.00', { beneficios: { premioId } }))
        await gastarEnCaja(balanceId)
        const pi = autoriza(cargo)

        await confirma(cargo)
        await soltada(cargo.id, pi)
        expect(await saldo(balanceId)).toBe(0)
        expect(await prisma.stampReward.findUnique({ where: { id: premioId } })).toMatchObject({ status: 'PENDING' })
        // Sin total: el que vale es el de volver a cotizar.
        const suSeguimiento = await getTrackingByToken(cargo.trackingToken)
        expect(suSeguimiento).toMatchObject({
          status: 'PAYMENT_NOT_COMPLETED',
          precioNuevo: { motivo: 'PRICE_CHANGED', total: null, descartados: [] },
        })
        // Todo lo que llegue después no hace nada: ni otro intento ni otra liberación.
        await aviso(cargo)
        await conciliar(cargo)
        await soltada(cargo.id, pi)
      },
    )

    it('🔴 y Stripe no contesta al soltarla: queda en manos del conciliador, que la suelta', async () => {
      const balanceId = await compra(1)
      const cargo = await abrio(pagar([conProteina(1, { conPaquete: 1 })], '20.00'))
      await gastarEnCaja(balanceId)
      const pi = autoriza(cargo)
      voidSpy.mockImplementationOnce(async () => {
        throw Object.assign(new Error('sin respuesta'), { type: 'StripeConnectionError' })
      })
      await expect(aviso(cargo)).rejects.toThrow('el conciliador la retoma')
      expect(await cargoDe(cargo.trackingToken)).toMatchObject({ status: 'RELEASING', paymentIntentId: pi, onlineOrderId: null })
      await conciliar(cargo)
      expect(await cargoDe(cargo.trackingToken)).toMatchObject({ status: 'RELEASED' })
      expect(pis.get(pi)!.estado).toBe('canceled')
      expect(await movimientos()).toEqual([])
    })

    it('🔴 la caja lo gasta justo mientras se confirma: tampoco nace', async () => {
      const balanceId = await compra(1)
      const cargo = await abrio(pagar([conProteina(1, { conPaquete: 1 })], '20.00'))
      const pi = autoriza(cargo)
      const [r] = await enFila(
        async tx => {
          await elSaldo(balanceId)(tx)
          await tx.creditItemBalance.update({ where: { id: balanceId }, data: { remainingQuantity: 0 } })
        },
        [() => confirmCardAuthorization(cargo.id)],
      )
      expect(r).toBe('RELEASED_LATE')
      await soltada(cargo.id, pi)
    })

    it('🔴 el aviso, el seguimiento y otra confirmación a la vez: un pedido y un solo gasto', async () => {
      const balanceId = await compra(10)
      const cargo = await abrio(pagar([conProteina(1, { conPaquete: 1 })], '20.00'))
      autoriza(cargo)
      await enFila(elSaldo(balanceId), [() => aviso(cargo), () => seguimiento(cargo), () => confirmCardAuthorization(cargo.id)])
      await aviso(cargo)
      expect(await suPedido(cargo.id)).toMatchObject({ cargo: 'AUTHORIZED', cuenta: { total: 20 } })
      expect(await prisma.order.count({ where: { venueId: m.venueId, customerId: ana.id } })).toBe(1)
      expect((await movimientos()).map(x => [x.type, x.quantity])).toEqual([['REDEEM', -1]])
      expect(await saldo(balanceId)).toBe(9)
      expect(voidSpy).not.toHaveBeenCalled()
    })

    it('🔴 perdió su premio, no su crédito: tampoco nace, y el precio nuevo conserva lo cubierto ($135)', async () => {
      const balanceId = await compra(1)
      const premioId = await premio()
      const cargo = await abrio(pagar([conProteina(2, { conPaquete: 1 })], '40.00', { beneficios: { premioId } }))
      await prisma.stampReward.update({ where: { id: premioId }, data: { status: 'REDEEMED', redeemedAt: new Date() } })
      const pi = autoriza(cargo)
      await aviso(cargo)
      await soltada(cargo.id, pi)
      expect(await saldo(balanceId)).toBe(1)
      expect(await getTrackingByToken(cargo.trackingToken)).toMatchObject({
        status: 'PAYMENT_NOT_COMPLETED',
        precioNuevo: { motivo: 'BENEFIT_GONE', total: 135, descartados: ['PREMIO'] },
      })
    })

    it('se gastó el que vio, pero tiene otro paquete: alcanza y pasa', async () => {
      const visto = await compra(1)
      const cargo = await abrio(pagar([conProteina(1, { conPaquete: 1 })], '20.00'))
      await gastarEnCaja(visto)
      const otro = await compra(3)
      autoriza(cargo)
      await aviso(cargo)
      const p = await suPedido(cargo.id)
      expect(p.cuenta.total).toBe(20)
      expect(await movimientos()).toEqual([
        { type: 'REDEEM', quantity: -1, orderId: p.cuenta.id, guardadoId: null, creditItemBalanceId: otro },
      ])
      expect(await saldo(otro)).toBe(2)
    })
  })

  describe('con la caja apagada («al llegar»)', () => {
    /** La tienda sin nadie conectado; una caja que sabe recibir pagados se vio hace poco. */
    const alLlegar = async () => {
      await m.ajustar({
        hours: HORARIO,
        lastToPayPollAt: null,
        lastInboxPollAt: null,
        lastCardAlertPollAt: null,
        cardAlertFastPollAt: null,
      })
      await m.cajaVista(new Date(), { salida: true, pagados: true })
      const v = ventanaAlLlegar(HORARIO, new Date(), TZ)!
      return { modalidad: 'AL_LLEGAR', valeHastaVisto: v.valeHasta.toISOString(), abrimosVisto: v.abrimos?.toISOString() ?? null }
    }

    it('🔴 se cobran sus $20 al confirmarse, el pedido espera su llegada y se gastó un crédito', async () => {
      const balanceId = await compra(10)
      const cargo = await abrio(pagar([conProteina(1, { conPaquete: 1 })], '20.00', await alLlegar()))
      expect(await saldo(balanceId)).toBe(10)
      const pi = autoriza(cargo)
      await aviso(cargo)
      const p = await suPedido(cargo.id)
      expect(p).toMatchObject({
        cargo: 'CAPTURED',
        status: 'AWAITING_ARRIVAL',
        cuenta: { total: 20, status: 'COMPLETED', paymentStatus: 'PAID' },
      })
      expect(captureSpy.mock.calls.map(([, x]) => [x.paymentIntentId, x.amountCents])).toEqual([[pi, 2000]])
      expect(await movimientos()).toEqual([
        { type: 'REDEEM', quantity: -1, orderId: p.cuenta.id, guardadoId: null, creditItemBalanceId: balanceId },
      ])
      expect(await saldo(balanceId)).toBe(9)
    })

    it('🔴 ya no le alcanza al confirmarse: no se cobra, se suelta', async () => {
      const balanceId = await compra(1)
      const cargo = await abrio(pagar([conProteina(1, { conPaquete: 1 })], '20.00', await alLlegar()))
      await gastarEnCaja(balanceId)
      const pi = autoriza(cargo)
      await aviso(cargo)
      await soltada(cargo.id, pi)
    })

    it('🔴 ya no le alcanza al tocar «Pagar»: 409 con $115, y confirmarlo abre el cobro', async () => {
      await gastarEnCaja(await compra(1))
      const extra = await alLlegar()
      const items = [conProteina(1, { conPaquete: 1 })]
      const d = await cambio(pagar(items, '20.00', extra))
      expect(d).toMatchObject({ totalEstricto: null, quote: { total: 115 } })
      expect(Number((await abrio(pagar(...confirmar(items, d), extra))).amount)).toBe(115)
    })
  })
})
