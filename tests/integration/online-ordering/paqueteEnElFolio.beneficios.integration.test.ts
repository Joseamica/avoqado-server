/**
 * Integración (base REAL desechable) — hz:433063d4:D18, Task 9: los beneficios y la lealtad no tocan el paquete.
 *
 * Por las rutas públicas de verdad (`POST /quote` y `POST /orders`, con su validador y la sesión de la clienta firmada como la da
 * «Entrar») y la lealtad de la cuenta pagada (`awardLoyaltyForPaidOrder`). Con un paquete en el folio, el cupón, el premio de sellos y
 * los puntos se calculan, se ofrecen y se reparten sobre lo que no es paquete; los puntos y el sello de la venta no cuentan el paquete.
 * Una cuenta sin paquete da lo mismo que hoy.
 */
import express from 'express'
import request from 'supertest'
import { randomUUID } from 'node:crypto'
import { Prisma, type StampRewardType } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { generateCustomerSession } from '@/jwt.service'
import onlineOrderingPublicRoutes from '@/routes/public/onlineOrdering.public.routes'
import { SIMULACION } from '@/services/online-ordering/beneficios.service'
import { clearPublicMenuCache } from '@/services/online-ordering/menu.service'
import { awardLoyaltyForPaidOrder } from '@/services/shared/loyaltyOnPaidOrder'
import type { ParteDelPremio } from '@/services/wallet/partesDelPremio'
import { canjearPremioEnTx, valorarComboEnTx } from '@/services/wallet/redeemStampReward.service'
import { ventaCalificaParaSello } from '@/services/wallet/stampLedger.service'
import { withDeadlockRetry, type TxConReintento } from '@/utils/serializableRetry'
import { leerReparto } from '@/services/shared/repartoDescuento'

// Aquí se piden más de 5 folios por minuto desde la misma IP: el tope de la ruta no es lo que se prueba.
jest.mock('express-rate-limit', () => ({
  __esModule: true,
  default: () => (_req: any, _res: any, next: any) => next(),
  rateLimit: () => (_req: any, _res: any, next: any) => next(),
}))
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
}))
jest.mock('@/communication/sockets/managers/socketManager', () => ({
  __esModule: true,
  socketManager: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() },
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() },
}))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn(async () => ({ notified: 0 })),
  reintentarAvisosDeTarjeta: jest.fn().mockResolvedValue({ avisados: 0, fallidos: 0, ocupados: 0 }),
}))
jest.mock('@/services/wallet/firstStampEmail.service', () => ({ sendFirstStampEmailIfDue: jest.fn() }))
jest.mock('@/services/kds/kitchenTicketAuthoring.service', () => ({
  ...jest.requireActual('@/services/kds/kitchenTicketAuthoring.service'),
  armarComandasTrasCommit: jest.fn(),
}))
jest.mock('@/services/online-ordering/notifications.service', () => ({
  ...jest.requireActual('@/services/online-ordering/notifications.service'),
  notifyOrderEvent: jest.fn(),
}))
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))
jest.mock('@/services/superadmin/platformSettings.service', () => ({
  ...jest.requireActual('@/services/superadmin/platformSettings.service'),
  getVatRateBps: jest.fn(async () => 1600),
}))
// El plan del negocio no es lo que se prueba aquí: la puerta de la ruta y la del pedido nuevo pasan.
jest.mock('@/middlewares/requirePublicVenueFeatureStrict.middleware', () => ({
  ...jest.requireActual('@/middlewares/requirePublicVenueFeatureStrict.middleware'),
  requirePublicVenueFeatureStrict: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  assertOrderingPlan: jest.fn(async () => undefined),
}))

jest.setTimeout(120_000)

const RUN = Date.now()
const SLUG = `itest-paquete-beneficios-${RUN}`
const original = { ...SIMULACION, transaccion: { ...SIMULACION.transaccion } }

describe('Paquete en el folio: los beneficios y la lealtad no tocan el paquete (integración, base real)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let shakeId: string
  let jugoId: string
  let yogaId: string
  let packId: string
  let n = 0

  const app = express()
  app.use(express.json())
  app.use('/venues/:venueSlug/ordering', onlineOrderingPublicRoutes)
  app.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode ?? 500).json({ code: err.code, error: err.message }))

  const shake = { productId: '', quantity: 1 }
  const paquete = { creditPackId: '', quantity: 1 }

  interface Clienta {
    id: string
    sesion: string
    premioId?: string
  }
  /** Una clienta nueva con su sesión de «Entrar», `puntos` y, si se pide, un premio de sellos por cobrar. */
  async function clienta(
    o: { puntos?: number; premio?: { tipo: StampRewardType; valor?: number; partes?: ParteDelPremio[] } } = {},
  ): Promise<Clienta> {
    const telefono = `+5255${String(RUN).slice(-6)}${String(++n).padStart(2, '0')}`
    const c = await prisma.customer.create({
      data: { venueId: venueId!, phone: telefono, firstName: `Ana ${n}`, loyaltyPoints: o.puntos ?? 0 },
      select: { id: true },
    })
    let premioId: string | undefined
    if (o.premio) {
      const cartilla = await prisma.stampCard.create({
        data: { customerId: c.id, venueId: venueId!, cycle: 1, stampsRequired: 7, stampsEarned: 7, completedAt: new Date() },
      })
      premioId = (
        await prisma.stampReward.create({
          data: {
            stampCardId: cartilla.id,
            customerId: c.id,
            venueId: venueId!,
            rewardType: o.premio.tipo,
            rewardValue: o.premio.valor ?? null,
            ...(o.premio.partes ? { parts: o.premio.partes as unknown as Prisma.InputJsonValue } : {}),
            rewardLabel: o.premio.tipo === 'FREE_PRODUCT' ? 'Bebida gratis' : `Premio ${n}`,
            status: 'PENDING',
          },
          select: { id: true },
        })
      ).id
    }
    const sesion = generateCustomerSession({
      sub: c.id,
      venueId: venueId!,
      v: 0,
      contactos: [{ tipo: 'PHONE', valor: telefono, metodo: 'WHATSAPP', probadoEn: Date.now() }],
    })
    return { id: c.id, sesion, premioId }
  }

  /** Un cupón de cuenta del negocio (sin aprobación ni cortesía: la tienda lo aplica). */
  async function cupon(type: 'PERCENTAGE' | 'FIXED_AMOUNT', value: number, minimo?: number): Promise<string> {
    const d = await prisma.discount.create({
      data: {
        venueId: venueId!,
        name: `Cupón ${++n}`,
        type,
        value,
        scope: 'ORDER',
        isAutomatic: false,
        active: true,
        ...(minimo !== undefined ? { minPurchaseAmount: minimo } : {}),
      },
      select: { id: true },
    })
    const codigo = `PAQ${n}${String(RUN).slice(-6)}`
    await prisma.couponCode.create({ data: { discountId: d.id, code: codigo } })
    return codigo
  }

  const cotizar = (c: Clienta, items: unknown[], beneficios?: Record<string, unknown>) =>
    request(app)
      .post(`/venues/${SLUG}/ordering/quote`)
      .set('Authorization', `Bearer ${c.sesion}`)
      .send({ items, ...(beneficios ? { beneficios } : {}) })
  /** El carrito como lo manda la tienda: el paquete con el `packVersion` de la cotización que la clienta tiene en pantalla. */
  const visto = async (c: Clienta, items: Array<Record<string, unknown>>) => {
    const { packs = [] } = (await cotizar(c, items)).body.data
    return items.map(i => (i.creditPackId && !i.packVersion ? { ...i, packVersion: packs[0]?.packVersion } : i))
  }
  const pedir = async (c: Clienta, items: Array<Record<string, unknown>>, expectedTotal: string, beneficios?: Record<string, unknown>) =>
    request(app)
      .post(`/venues/${SLUG}/ordering/orders`)
      .set('Idempotency-Key', randomUUID().replace(/-/g, ''))
      .set('Authorization', `Bearer ${c.sesion}`)
      .send({
        paymentMode: 'PAY_AT_PICKUP',
        customer: { name: 'Ana' },
        items: await visto(c, items),
        expectedTotal,
        ...(beneficios ? { beneficios } : {}),
      })

  const renglonDelShake = (orderId: string) => prisma.orderItem.findFirstOrThrow({ where: { orderId, productId: shakeId } })
  const renglonDelPaquete = (orderId: string) => prisma.orderItem.findFirstOrThrow({ where: { orderId, creditPackId: packId } })
  const cuenta = (orderId: string) =>
    prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { total: true, discountAmount: true, subtotal: true } })
  const saldo = async (c: Clienta) => (await prisma.customer.findUniqueOrThrow({ where: { id: c.id } })).loyaltyPoints
  /** El reparto de la fila del beneficio: sólo el shake, nada al paquete. */
  const repartoDe = async (orderId: string, where: Prisma.OrderDiscountWhereInput) =>
    leerReparto((await prisma.orderDiscount.findFirstOrThrow({ where: { orderId, ...where } })).reparto)?.renglones

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: 'ITEST Paquete beneficios', email: `itest-paquete-beneficios-${RUN}@test.com`, phone: '5550000000' },
    })
    orgId = org.id
    venueId = (
      await prisma.venue.create({
        data: { name: 'ITEST Paquete beneficios', slug: SLUG, organizationId: org.id, timezone: 'America/Mexico_City', status: 'TRIAL' },
        select: { id: true },
      })
    ).id
    const category = await prisma.menuCategory.create({ data: { venueId, name: 'Bebidas', slug: `bebidas-beneficios-${RUN}` } })
    shakeId = (
      await prisma.product.create({
        data: {
          venueId,
          sku: `SH-B-${RUN}`,
          name: 'Shake',
          categoryId: category.id,
          price: new Prisma.Decimal(100),
          availableOnline: true,
        },
        select: { id: true },
      })
    ).id
    shake.productId = shakeId
    jugoId = (
      await prisma.product.create({
        data: { venueId, sku: `JU-B-${RUN}`, name: 'Jugo', categoryId: category.id, price: new Prisma.Decimal(60), availableOnline: true },
        select: { id: true },
      })
    ).id
    yogaId = (
      await prisma.product.create({
        data: {
          venueId,
          sku: `CL-B-${RUN}`,
          name: 'Clase de yoga',
          type: 'CLASS',
          categoryId: category.id,
          price: new Prisma.Decimal(200),
          satProductKey: '86132000',
          satUnitKey: 'E48',
        },
        select: { id: true },
      })
    ).id
    packId = (
      await prisma.creditPack.create({
        data: {
          venueId,
          name: '10 clases',
          price: new Prisma.Decimal(1000),
          validityDays: 30,
          items: { create: [{ productId: yogaId, quantity: 10 }] },
        },
        select: { id: true },
      })
    ).id
    paquete.creditPackId = packId
    // Puntos a $1 cada uno y la tarjeta de sellos prendida.
    await prisma.loyaltyConfig.create({
      data: { venueId, active: true, stampsEnabled: true, pointsPerDollar: 1, redemptionRate: 1, minPointsRedeem: 1, stampsRequired: 7 },
    })
    // «Nadie», encendida y sin horario (siempre abierta).
    await prisma.onlineOrderingSettings.create({
      data: { venueId, enabled: true, requiresAcceptance: false, acceptsPayAtPickup: true, lastToPayPollAt: new Date() },
    })
    clearPublicMenuCache()
  })

  beforeEach(async () => {
    // El tope de simulaciones depende de la URL de la base de pruebas: aquí se fija para que la cotización simule (como canjeEnElFolio).
    Object.assign(SIMULACION, { ...original, global: 3, transaccion: { maxWait: 10_000, timeout: 30_000 } })
    await prisma.onlineOrderingSettings.update({ where: { venueId: venueId! }, data: { lastToPayPollAt: new Date() } })
  })

  afterAll(async () => {
    Object.assign(SIMULACION, original)
    if (!venueId) return
    const step = (fn: () => Promise<unknown>) => fn().catch(() => {})
    const delNegocio = { venueId: venueId! }
    await step(() => prisma.idempotencyRequest.deleteMany({ where: { organizationId: `venue:${venueId}` } }))
    await step(() => prisma.activityLog.deleteMany({ where: delNegocio }))
    await step(() => prisma.walletPassOutbox.deleteMany({ where: delNegocio }))
    await step(() => prisma.stampEvent.deleteMany({ where: delNegocio }))
    await step(() => prisma.stampReward.deleteMany({ where: delNegocio }))
    await step(() => prisma.stampCard.deleteMany({ where: delNegocio }))
    await step(() => prisma.loyaltyTransaction.deleteMany({ where: { customer: delNegocio } }))
    await step(() => prisma.couponRedemption.deleteMany({ where: { couponCode: { discount: delNegocio } } }))
    await step(() => prisma.onlineOrder.deleteMany({ where: delNegocio }))
    // Antes que los paquetes: un renglón lo referencia con RESTRICT (la titular se va con su renglón).
    await step(() => prisma.orderItem.deleteMany({ where: { order: delNegocio } }))
    await step(() => prisma.order.deleteMany({ where: delNegocio }))
    await step(() => prisma.couponCode.deleteMany({ where: { discount: delNegocio } }))
    await step(() => prisma.discount.deleteMany({ where: delNegocio }))
    await step(() => prisma.creditPackItem.deleteMany({ where: { creditPack: delNegocio } }))
    await step(() => prisma.creditPack.deleteMany({ where: delNegocio }))
    await step(() => prisma.product.deleteMany({ where: delNegocio }))
    await step(() => prisma.menuCategory.deleteMany({ where: delNegocio }))
    await step(() => prisma.customer.deleteMany({ where: delNegocio }))
    await step(() => prisma.loyaltyConfig.deleteMany({ where: delNegocio }))
    await step(() => prisma.onlineOrderingSettings.deleteMany({ where: delNegocio }))
    await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
    if (orgId) await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
  })

  it('$300 de puntos en shake $100 + paquete $1,000 → gasta a lo más $100', async () => {
    const c = await clienta({ puntos: 300 })
    const q = await cotizar(c, [shake, paquete], { puntos: 300 })
    expect(q.status).toBe(200)
    expect(q.body.data).toMatchObject({ beneficios: { calculados: true }, total: 1000, descartados: [] })
    expect(q.body.data.aplicados).toEqual([expect.objectContaining({ tipo: 'PUNTOS', monto: 100 })])

    const r = await pedir(c, [shake, paquete], '1000.00', { puntos: 300 })
    expect(r.status).toBe(201)
    const orderId = r.body.data.orderId
    const o = await cuenta(orderId)
    expect(o.total.toFixed(2)).toBe('1000.00')
    expect(o.discountAmount.toFixed(2)).toBe('100.00')
    // Y el saldo de puntos baja $100, no $300.
    expect(await saldo(c)).toBe(200)
    const canje = await prisma.loyaltyTransaction.findFirstOrThrow({ where: { orderId, type: 'REDEEM' } })
    expect(canje.points).toBe(-100)
    expect((await renglonDelPaquete(orderId)).discountAmount.toFixed(2)).toBe('0.00')
    expect(await repartoDe(orderId, { loyaltyTransactionId: canje.id })).toEqual({ [(await renglonDelShake(orderId)).id]: 10000 })
  })

  it('cupón de $60 y luego puntos, por /quote y por /orders → los puntos gastan a lo más $40 y el saldo de puntos baja eso', async () => {
    const c = await clienta({ puntos: 300 })
    const codigo = await cupon('FIXED_AMOUNT', 60)
    const q = await cotizar(c, [shake, paquete], { cupon: codigo, puntos: 300 })
    expect(q.status).toBe(200)
    expect(q.body.data).toMatchObject({ beneficios: { calculados: true }, total: 1000, descartados: [] })
    expect(q.body.data.aplicados).toEqual([
      expect.objectContaining({ tipo: 'CUPON', monto: 60 }),
      expect.objectContaining({ tipo: 'PUNTOS', monto: 40 }),
    ])
    expect(q.body.data.oferta.puntos.usables).toEqual({ puntos: 40, monto: 40 })

    const r = await pedir(c, [shake, paquete], '1000.00', { cupon: codigo, puntos: 300 })
    expect(r.status).toBe(201)
    const orderId = r.body.data.orderId
    const o = await cuenta(orderId)
    expect(o.total.toFixed(2)).toBe('1000.00')
    expect(o.discountAmount.toFixed(2)).toBe('100.00')
    expect(await saldo(c)).toBe(260)
    expect((await prisma.loyaltyTransaction.findFirstOrThrow({ where: { orderId, type: 'REDEEM' } })).points).toBe(-40)
    expect((await renglonDelPaquete(orderId)).discountAmount.toFixed(2)).toBe('0.00')
  })

  it('premio de sellos del 10 % → $10, sobre el shake', async () => {
    const c = await clienta({ premio: { tipo: 'PERCENTAGE', valor: 10 } })
    const q = await cotizar(c, [shake, paquete], { premioId: c.premioId })
    expect(q.status).toBe(200)
    expect(q.body.data).toMatchObject({ beneficios: { calculados: true }, total: 1090, descartados: [] })
    expect(q.body.data.aplicados).toEqual([expect.objectContaining({ tipo: 'PREMIO', monto: 10 })])

    const r = await pedir(c, [shake, paquete], '1090.00', { premioId: c.premioId })
    expect(r.status).toBe(201)
    const orderId = r.body.data.orderId
    const o = await cuenta(orderId)
    expect(o.total.toFixed(2)).toBe('1090.00')
    expect(o.discountAmount.toFixed(2)).toBe('10.00')
    const premio = await prisma.stampReward.findUniqueOrThrow({ where: { id: c.premioId! } })
    expect(premio.status).toBe('REDEEMED')
    expect(await repartoDe(orderId, { id: premio.orderDiscountId! })).toEqual({ [(await renglonDelShake(orderId)).id]: 1000 })
    expect((await renglonDelPaquete(orderId)).discountAmount.toFixed(2)).toBe('0.00')
  })

  it('el paquete cambió con un premio elegido → PACK_CHANGED con la cotización CON el premio; al confirmar, el folio lo lleva', async () => {
    const c = await clienta({ premio: { tipo: 'PERCENTAGE', valor: 10 } })
    const items = await visto(c, [shake, paquete])
    await prisma.creditPackItem.updateMany({ where: { creditPackId: packId }, data: { quantity: 5 } })
    try {
      const r = await pedir(c, items, '1090.00', { premioId: c.premioId })
      expect(r.status).toBe(409)
      expect(r.body).toMatchObject({ code: 'PACK_CHANGED', final: true })
      // La MISMA que da /quote con el premio: sin él, la tienda dejaría de mandarlo.
      expect(r.body.details).toEqual({ quote: (await cotizar(c, [shake, paquete], { premioId: c.premioId })).body.data })
      expect(r.body.details.quote).toMatchObject({
        ok: true,
        total: 1090,
        beneficios: { calculados: true },
        aplicados: [{ tipo: 'PREMIO', monto: 10 }],
        descartados: [],
        packs: [{ lineIndex: 1, packContents: { sessions: 5, unlimited: false, validityDays: 30 } }],
      })
      expect((await prisma.stampReward.findUniqueOrThrow({ where: { id: c.premioId! } })).status).toBe('PENDING')

      const [{ packVersion }] = r.body.details.quote.packs
      const confirmado = await pedir(c, [shake, { ...paquete, packVersion }], '1090.00', { premioId: c.premioId })
      expect(confirmado.status).toBe(201)
      expect((await cuenta(confirmado.body.data.orderId)).total.toFixed(2)).toBe('1090.00')
      expect((await prisma.stampReward.findUniqueOrThrow({ where: { id: c.premioId! } })).status).toBe('REDEEMED')
    } finally {
      await prisma.creditPackItem.updateMany({ where: { creditPackId: packId }, data: { quantity: 10 } })
    }
  })

  it('el paquete cambió Y el premio elegido ya se usó en otro pedido → PACK_CHANGED con la cotización sin el premio, y lo dice (descartados)', async () => {
    const c = await clienta({ premio: { tipo: 'PERCENTAGE', valor: 10 } })
    const items = await visto(c, [shake, paquete])
    expect((await pedir(c, [shake], '90.00', { premioId: c.premioId })).status).toBe(201)
    await prisma.creditPackItem.updateMany({ where: { creditPackId: packId }, data: { quantity: 5 } })
    try {
      const r = await pedir(c, items, '1090.00', { premioId: c.premioId })
      expect(r.status).toBe(409)
      expect(r.body).toMatchObject({
        code: 'PACK_CHANGED',
        final: true,
        details: {
          quote: {
            ok: true,
            total: 1100,
            beneficios: { calculados: true },
            aplicados: [],
            descartados: ['PREMIO'],
            packs: [{ packContents: { sessions: 5 } }],
          },
        },
      })
    } finally {
      await prisma.creditPackItem.updateMany({ where: { creditPackId: packId }, data: { quantity: 10 } })
    }
  })

  it('«Producto gratis» sin producto asignado no elige el paquete al ofrecer ni al canjear', async () => {
    const c = await clienta({ premio: { tipo: 'FREE_PRODUCT' } })
    // Al ofrecer: cae en el shake, esté donde esté en el carrito.
    const antes = await cotizar(c, [paquete, shake])
    expect(antes.status).toBe(200)
    expect(antes.body.data.oferta.premio).toEqual({ id: c.premioId, etiqueta: 'Bebida gratis', lineIndex: 1 })
    const despues = await cotizar(c, [shake, paquete])
    expect(despues.body.data.oferta.premio).toEqual({ id: c.premioId, etiqueta: 'Bebida gratis', lineIndex: 0 })

    // Al canjear: regala el shake y el paquete se cobra entero.
    const r = await pedir(c, [paquete, shake], '1000.00', { premioId: c.premioId })
    expect(r.status).toBe(201)
    const orderId = r.body.data.orderId
    expect((await cuenta(orderId)).total.toFixed(2)).toBe('1000.00')
    const premio = await prisma.stampReward.findUniqueOrThrow({ where: { id: c.premioId! } })
    expect(await repartoDe(orderId, { id: premio.orderDiscountId! })).toEqual({ [(await renglonDelShake(orderId)).id]: 10000 })
    expect((await renglonDelPaquete(orderId)).discountAmount.toFixed(2)).toBe('0.00')
  })

  describe('premio combo (hz:ca384958:D3) en un folio con paquete', () => {
    const producto = (productId: string, nombre: string): ParteDelPremio => ({ tipo: 'PRODUCTO', productId, nombre })
    const jugo = () => ({ productId: jugoId, quantity: 1 })

    // hz:8095744c:D14: la tienda ya canjea combos; el paquete se cobra entero.
    it('la tienda lo cotiza y lo canjea sobre lo que no es paquete, y el paquete se cobra entero', async () => {
      const c = await clienta({ premio: { tipo: 'FREE_PRODUCT', partes: [producto(shakeId, 'Shake'), producto(jugoId, 'Jugo')] } })
      const q = await cotizar(c, [shake, jugo(), paquete], { premioId: c.premioId })
      expect(q.status).toBe(200)
      expect(q.body.data).toMatchObject({ total: 1000, aplicados: [{ tipo: 'PREMIO', monto: 160 }] })
      const r = await pedir(c, [shake, jugo(), paquete], '1000.00', { premioId: c.premioId })
      expect([r.status, r.body.data?.total]).toEqual([201, '1000.00'])
      const premio = await prisma.stampReward.findUniqueOrThrow({ where: { id: c.premioId! } })
      expect(premio.status).toBe('REDEEMED')
      const reparto = (await repartoDe(r.body.data.orderId, { id: premio.orderDiscountId! }))!
      expect(reparto).not.toHaveProperty((await renglonDelPaquete(r.body.data.orderId)).id)
    })

    /**
     * Hoy ninguna caja llega aquí: un combo sólo se canjea al CREAR la venta y el renglón de paquete sólo nace en la tienda. Se fuerza con las
     * funciones del canje, para que la regla no dependa de eso.
     */
    const enLaCaja = async (c: Clienta) => ({
      origen: { tipo: 'CAJA' as const, partesAware: true, comboAware: true, replica: false, cobroDelMomento: true },
      generacionEsperada: (await prisma.stampReward.findUniqueOrThrow({ where: { id: c.premioId! } })).createdAt,
    })
    const enTx = <T>(fn: (tx: TxConReintento) => Promise<T>) => withDeadlockRetry(fn, { etiqueta: 'prueba del combo' })

    it('la caja: se topa con lo que NO es paquete al valorarlo y al canjearlo, y el paquete se cobra entero', async () => {
      const c = await clienta({ premio: { tipo: 'FREE_PRODUCT', partes: [producto(shakeId, 'Shake'), producto(jugoId, 'Jugo')] } })
      // Fuera del paquete hay $160 y un cupón ya se llevó $100: al premio de $160 sólo le quedan $60, aunque el folio sea de $1,060.
      const r = await pedir(c, [shake, jugo(), paquete], '1060.00', { cupon: await cupon('FIXED_AMOUNT', 100) })
      expect([r.status, r.body.data?.total]).toEqual([201, '1060.00'])
      const { orderId } = r.body.data
      const opciones = await enLaCaja(c)
      const valor = await enTx(tx => valorarComboEnTx(tx, venueId!, orderId, c.premioId!, opciones))
      expect([valor.faltantes, valor.completo?.monto]).toEqual([[], 60])

      const canje = await enTx(tx => canjearPremioEnTx(tx, venueId!, orderId, c.premioId!, { ...opciones, descuentoEsperado: 60 }))
      expect(canje.discountAmount).toBe(60)
      const premio = await prisma.stampReward.findUniqueOrThrow({ where: { id: c.premioId! } })
      const reparto = (await repartoDe(orderId, { id: premio.orderDiscountId! }))!
      const delPaquete = await renglonDelPaquete(orderId)
      expect(reparto).not.toHaveProperty(delPaquete.id)
      expect(Object.values(reparto).reduce((s, v) => s + v, 0)).toBe(6000)
      expect(delPaquete.discountAmount.toFixed(2)).toBe('0.00')
      expect((await cuenta(orderId)).total.toFixed(2)).toBe('1000.00')
    })

    it('una clase del paquete no cubre la parte «Clase de yoga», ni por producto ni por categoría: el premio no se quema', async () => {
      const partes: ParteDelPremio[] = [
        producto(yogaId, 'Clase de yoga'),
        { tipo: 'CATEGORIA', categoryId: 'ninguna', nombre: 'Clases', productIds: [yogaId] },
      ]
      for (const parte of partes) {
        const c = await clienta({ premio: { tipo: 'FREE_PRODUCT', partes: [producto(shakeId, 'Shake'), parte] } })
        const r = await pedir(c, [shake, paquete], '1100.00')
        const { orderId } = r.body.data
        const opciones = await enLaCaja(c)
        const valor = await enTx(tx => valorarComboEnTx(tx, venueId!, orderId, c.premioId!, opciones))
        expect([valor.faltantes, valor.completo]).toEqual([[1], null])
        await expect(enTx(tx => canjearPremioEnTx(tx, venueId!, orderId, c.premioId!, opciones))).rejects.toMatchObject({
          code: 'STAMP_REWARD_MISSING_PARTS',
        })
        expect((await prisma.stampReward.findUniqueOrThrow({ where: { id: c.premioId! } })).status).toBe('PENDING')
        expect((await cuenta(orderId)).total.toFixed(2)).toBe('1100.00')
      }
    })
  })

  it('cupón de la tienda en folio mixto se calcula sobre $100', async () => {
    const c = await clienta()
    const codigo = await cupon('PERCENTAGE', 10)
    const q = await cotizar(c, [shake, paquete], { cupon: codigo })
    expect(q.status).toBe(200)
    expect(q.body.data).toMatchObject({ beneficios: { calculados: true }, total: 1090, descartados: [] })
    expect(q.body.data.aplicados).toEqual([expect.objectContaining({ tipo: 'CUPON', monto: 10 })])

    const r = await pedir(c, [shake, paquete], '1090.00', { cupon: codigo })
    expect(r.status).toBe(201)
    const orderId = r.body.data.orderId
    const o = await cuenta(orderId)
    expect(o.total.toFixed(2)).toBe('1090.00')
    expect(o.discountAmount.toFixed(2)).toBe('10.00')
    expect(await repartoDe(orderId, { couponCodeId: { not: null } })).toEqual({ [(await renglonDelShake(orderId)).id]: 1000 })

    // Su compra mínima también se mide sin el paquete: $100 no llega a $500 aunque el folio sea de $1,100.
    const conMinimo = await cupon('PERCENTAGE', 10, 500)
    const sinAlcanzar = await cotizar(c, [shake, paquete], { cupon: conMinimo })
    expect(sinAlcanzar.body.data).toMatchObject({ beneficios: { calculados: true }, total: 1100, descartados: ['CUPON'] })
  })

  it('la oferta de beneficios dice lo que se puede usar sobre $100', async () => {
    const c = await clienta({ puntos: 300 })
    const q = await cotizar(c, [shake, paquete])
    expect(q.status).toBe(200)
    expect(q.body.data.oferta.puntos).toEqual({
      saldo: 300,
      minimo: 1,
      valorPorPunto: 1,
      maxPuntos: 300,
      usables: { puntos: 100, monto: 100 },
    })
    expect(q.body.data.total).toBe(1100)
  })

  it('la cuenta pagada gana los puntos del shake, no del paquete; un folio sólo de paquetes no da sello', async () => {
    const lealtad = async (c: Clienta, orderId: string, orderTotal: number) =>
      awardLoyaltyForPaidOrder({ venueId: venueId!, orderId, orderTotal, legacyCustomer: { id: c.id, firstName: 'Ana', lastName: null } })

    const mixta = await clienta()
    const r = await pedir(mixta, [shake, paquete], '1100.00')
    expect(r.status).toBe(201)
    expect((await lealtad(mixta, r.body.data.orderId, 1100)).complete).toBe(true)
    const ganados = await prisma.loyaltyTransaction.findFirstOrThrow({ where: { orderId: r.body.data.orderId, type: 'EARN' } })
    expect(ganados.points).toBe(100)
    expect(await saldo(mixta)).toBe(100)
    expect(await prisma.stampEvent.count({ where: { orderId: r.body.data.orderId, type: 'EARN' } })).toBe(1)

    const soloPaquete = await clienta()
    const p = await pedir(soloPaquete, [paquete], '1000.00')
    expect(p.status).toBe(201)
    expect((await lealtad(soloPaquete, p.body.data.orderId, 1000)).complete).toBe(true)
    expect(await prisma.loyaltyTransaction.count({ where: { orderId: p.body.data.orderId, type: 'EARN' } })).toBe(0)
    expect(await saldo(soloPaquete)).toBe(0)
    expect(await prisma.stampEvent.count({ where: { orderId: p.body.data.orderId } })).toBe(0)
  })

  describe('el shake queda gratis: sólo se pagó el paquete', () => {
    const SIN_REGLA = { stampEarnProductIds: [], stampEarnCategoryIds: [], stampEarnCategoryProductIds: [] }
    /** Pide el carrito, lo premia como al quedar pagado y cuenta lo que ganó. */
    const pagado = async (c: Clienta, items: Array<Record<string, unknown>>, total: string, beneficios: Record<string, unknown>) => {
      const r = await pedir(c, items, total, beneficios)
      expect([r.status, r.body.data?.total]).toEqual([201, total])
      const orderId = r.body.data.orderId as string
      const hecho = await awardLoyaltyForPaidOrder({
        venueId: venueId!,
        orderId,
        orderTotal: Number(total),
        legacyCustomer: { id: c.id, firstName: 'Ana', lastName: null },
      })
      expect(hecho.complete).toBe(true)
      return {
        sellos: await prisma.stampEvent.count({ where: { orderId, type: 'EARN' } }),
        puntos: await prisma.loyaltyTransaction.count({ where: { orderId, type: 'EARN' } }),
        // El mismo lector, sin que nadie le diga cuántos paquetes trae (la venta con cliente tardío y su vista previa).
        califica: await ventaCalificaParaSello(prisma, venueId!, orderId, SIN_REGLA),
        conRegla: await ventaCalificaParaSello(prisma, venueId!, orderId, { ...SIN_REGLA, stampEarnProductIds: [shakeId] }),
      }
    }
    const NADA = { sellos: 0, puntos: 0, califica: false, conRegla: false }

    it('por un premio «Producto gratis» → no da sello', async () => {
      const c = await clienta({ premio: { tipo: 'FREE_PRODUCT' } })
      expect(await pagado(c, [shake, paquete], '1000.00', { premioId: c.premioId })).toEqual(NADA)
    })

    it('por puntos → no da sello', async () => {
      expect(await pagado(await clienta({ puntos: 100 }), [shake, paquete], '1000.00', { puntos: 100 })).toEqual(NADA)
    })

    it('por un cupón → no da sello; si queda aunque sea un centavo por pagar, sí', async () => {
      const gratis = await cupon('FIXED_AMOUNT', 100)
      expect(await pagado(await clienta(), [shake, paquete], '1000.00', { cupon: gratis })).toEqual(NADA)
      const casi = await cupon('FIXED_AMOUNT', 99.99)
      expect(await pagado(await clienta(), [shake, paquete], '1000.01', { cupon: casi })).toEqual({
        sellos: 1,
        puntos: 0,
        califica: true,
        conRegla: true,
      })
    })
  })

  it('2 shakes con extra de $50 cada uno y un cupón de $270: los $30 que sí se pagaron fuera del paquete dan sello y puntos', async () => {
    // Los reportes cuentan los extras UNA vez por renglón: con ese neto, $250 − $270 diría que no se pagó nada.
    const { categoryId } = await prisma.product.findUniqueOrThrow({ where: { id: shakeId }, select: { categoryId: true } })
    const extras = await prisma.modifierGroup.create({
      data: {
        venueId: venueId!,
        name: 'Extras',
        required: false,
        minSelections: 0,
        maxSelections: 1,
        modifiers: { create: [{ name: 'Proteína', price: new Prisma.Decimal(50) }] },
      },
      include: { modifiers: true },
    })
    const conExtra = await prisma.product.create({
      data: {
        venueId: venueId!,
        sku: `SH-X-${RUN}`,
        name: 'Shake con extra',
        categoryId,
        price: new Prisma.Decimal(100),
        availableOnline: true,
        modifierGroups: { create: [{ groupId: extras.id }] },
      },
    })
    const c = await clienta()
    const r = await pedir(
      c,
      [{ productId: conExtra.id, quantity: 2, modifiers: [{ modifierId: extras.modifiers[0].id }] }, paquete],
      '1030.00',
      { cupon: await cupon('FIXED_AMOUNT', 270) },
    )
    expect([r.status, r.body.data?.total]).toEqual([201, '1030.00'])
    const { orderId } = r.body.data
    const hecho = await awardLoyaltyForPaidOrder({
      venueId: venueId!,
      orderId,
      orderTotal: 1030,
      legacyCustomer: { id: c.id, firstName: 'Ana', lastName: null },
    })
    expect(hecho.complete).toBe(true)
    expect((await prisma.loyaltyTransaction.findFirstOrThrow({ where: { orderId, type: 'EARN' } })).points).toBe(30)
    expect(await prisma.stampEvent.count({ where: { orderId, type: 'EARN' } })).toBe(1)
  })

  it('una cuenta sin paquete: mismos beneficios y puntos que hoy', async () => {
    const dos = { productId: shakeId, quantity: 2 }
    const c = await clienta({ puntos: 300 })
    const codigo = await cupon('PERCENTAGE', 10)
    const q = await cotizar(c, [dos], { cupon: codigo, puntos: 50 })
    expect(q.status).toBe(200)
    expect(q.body.data).toMatchObject({ beneficios: { calculados: true }, total: 130, descartados: [] })
    expect(q.body.data.aplicados).toEqual([
      expect.objectContaining({ tipo: 'CUPON', monto: 20 }),
      expect.objectContaining({ tipo: 'PUNTOS', monto: 50 }),
    ])
    // Sin paquete, lo usable es lo que queda de la cuenta tras el cupón ($180), como hoy.
    expect(q.body.data.oferta.puntos.usables).toEqual({ puntos: 180, monto: 180 })
    expect(q.body.data).not.toHaveProperty('packs')

    const r = await pedir(c, [dos], '130.00', { cupon: codigo, puntos: 50 })
    expect(r.status).toBe(201)
    const o = await cuenta(r.body.data.orderId)
    expect(o.total.toFixed(2)).toBe('130.00')
    expect(o.discountAmount.toFixed(2)).toBe('70.00')
    expect(await saldo(c)).toBe(250)

    // El premio del 10 % sobre $200: $20.
    const conPremio = await clienta({ premio: { tipo: 'PERCENTAGE', valor: 10 } })
    const qp = await cotizar(conPremio, [dos], { premioId: conPremio.premioId })
    expect(qp.body.data).toMatchObject({ total: 180, aplicados: [expect.objectContaining({ tipo: 'PREMIO', monto: 20 })] })

    // La cuenta pagada gana los puntos de todo y su sello.
    const pagada = await clienta()
    const p = await pedir(pagada, [dos], '200.00')
    expect(p.status).toBe(201)
    const hecho = await awardLoyaltyForPaidOrder({
      venueId: venueId!,
      orderId: p.body.data.orderId,
      orderTotal: 200,
      legacyCustomer: { id: pagada.id, firstName: 'Ana', lastName: null },
    })
    expect(hecho.complete).toBe(true)
    expect((await prisma.loyaltyTransaction.findFirstOrThrow({ where: { orderId: p.body.data.orderId, type: 'EARN' } })).points).toBe(200)
    expect(await prisma.stampEvent.count({ where: { orderId: p.body.data.orderId, type: 'EARN' } })).toBe(1)
  })

  it.each([
    { carrito: 'paquete, shake', items: () => [paquete, shake], lugarDelShake: 1 },
    { carrito: 'shake, paquete', items: () => [shake, paquete], lugarDelShake: 0 },
  ])('POST /quote con sesión, carrito [$carrito]: el «Producto gratis» cae en el shake y el total es el del paquete', async c => {
    const ana = await clienta({ premio: { tipo: 'FREE_PRODUCT' } })
    const q = await cotizar(ana, c.items(), { premioId: ana.premioId })
    expect(q.status).toBe(200)
    expect(q.body.data).toMatchObject({ ok: true, beneficios: { calculados: true }, descartados: [], total: 1000 })
    expect(q.body.data.aplicados).toEqual([{ tipo: 'PREMIO', nombre: 'Bebida gratis', monto: 100, lineIndex: c.lugarDelShake }])
  })
})
