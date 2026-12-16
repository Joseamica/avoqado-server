/**
 * 🔴 DINERO. S2 del rumbo A (hz:ca384958:D3): la cotización del combo en una venta nueva, por la ruta REAL de `/mobile`
 * (`POST /orders/stamp-reward-quote`: permisos, plan, controlador y servicio) contra PostgreSQL REAL. El SERVIDOR hace el alta «de mentiras»
 * en una transacción que SIEMPRE se deshace: no deja nada (venta, renglones, descuentos, premio, folio, avisos, bitácora), y lo que contesta
 * es lo que el alta real cobra (cotizar y luego crear con esos centavos ⇒ 201). Sólo la identidad viene de cabeceras de prueba.
 *
 * Correr (base desechable de la nube; nunca av-db-25):
 *   cd /Users/amieva/Documents/Programming/Avoqado && AVQ_TREE=avoqado-server/.worktrees/sellos-fase-2 \
 *     ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects=integration --runInBand \
 *     --runTestsByPath tests/integration/mobile/cotizarCombo.http.integration.test.ts --ci
 */
import cuid = require('cuid')
import type { NextFunction, Request, Response } from 'express'
import { Prisma } from '@prisma/client'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
  broadcastTpvStatusUpdate: jest.fn(),
}))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn().mockResolvedValue({ notified: 0 }),
}))
jest.mock('@/services/wallet/firstStampEmail.service', () => ({ sendFirstStampEmailIfDue: jest.fn() }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venueHasFeatureAccess: jest.fn().mockResolvedValue(true),
}))
jest.mock('@/services/mobile/avisoDeVentaSinRed', () => ({
  ...jest.requireActual('@/services/mobile/avisoDeVentaSinRed'),
  avisarVentaSinRed: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  authenticateTokenMiddleware: (req: Request, res: Response, next: NextFunction) => {
    const actorId = req.get('x-test-actor')
    if (!actorId) return res.status(401).json({ success: false, message: 'Autenticación requerida' })
    Object.assign(req, { authContext: { userId: actorId, venueId: req.params.venueId, orgId: req.params.venueId, role: 'CASHIER' } })
    next()
  },
}))
jest.mock('@/middlewares/registerDevice.middleware', () => ({
  registerDeviceMiddleware: (_req: Request, _res: Response, next: NextFunction) => next(),
  capturarVenueDeLaRuta: (_req: Request, _res: Response, next: NextFunction) => next(),
}))

import prisma from '@/utils/prismaClient'
import { SIMULACION, tomarLugar } from '@/services/online-ordering/beneficios.service'
import { cotizarComboEnVentaNueva, type CreateOrderInput } from '@/services/mobile/order.mobile.service'
import * as canje from '@/services/wallet/redeemStampReward.service'
import { limpiarNegocioDePrueba } from '../giftCards/sembrarTarjetasDeRegalo'

require('express-async-errors')
const express = require('express') as typeof import('express')
const request = require('supertest') as typeof import('supertest')
const mobileRouter = (require('@/routes/mobile.routes') as typeof import('@/routes/mobile.routes')).default
const app = express()
app.use(express.json())
app.use('/api/v1/mobile', mobileRouter)
app.use(
  (
    error: { statusCode?: number; message?: string; code?: string; details?: unknown },
    _req: Request,
    res: Response,
    _next: NextFunction,
  ) => {
    res.status(error.statusCode ?? 500).json({ success: false, message: error.message, code: error.code, details: error.details })
  },
)

jest.setTimeout(120_000)

const D = (v: number) => new Prisma.Decimal(v)
const suffix = cuid()
const simulacionDeAntes = { ...SIMULACION, transaccion: { ...SIMULACION.transaccion } }
let organizationId: string
let venueId: string
let otroVenueId: string
let cajeraId: string
let cajeraSinFirmaId: string
let mironId: string
let ajenoId: string
let clienteId: string
let clienteAjenoId: string
let panId: string
let cafeId: string
let jugoId: string
let galletaId: string
let quesoId: string
let extraId: string
let diezPorCiento: string
let cuponId: string
let ciclo = 0

async function personal(venue: string, nombre: string, role: 'CASHIER' | 'VIEWER', permisos?: string[]): Promise<string> {
  const id = (
    await prisma.staff.create({ data: { email: `${nombre}-${suffix}@staff.test`, firstName: nombre, lastName: 'Combo', active: true } })
  ).id
  const set = permisos
    ? (await prisma.permissionSet.create({ data: { venueId: venue, name: `${nombre} ${suffix}`, permissions: permisos } })).id
    : undefined
  await prisma.staffVenue.create({ data: { venueId: venue, staffId: id, role, active: true, ...(set ? { permissionSetId: set } : {}) } })
  return id
}

beforeAll(async () => {
  Object.assign(SIMULACION, { global: 6, porNegocio: 2, esperaPorLugarMs: 300 })
  organizationId = (
    await prisma.organization.create({ data: { name: `Combo ${suffix}`, email: `${suffix}@org.test`, phone: '5555555555' } })
  ).id
  const sucursal = async (slug: string) =>
    (await prisma.venue.create({ data: { organizationId, name: `Combo ${slug}`, slug, type: 'CAFE', seatCapExempt: true } })).id
  venueId = await sucursal(`combo-${suffix}`)
  otroVenueId = await sucursal(`combo-otro-${suffix}`)
  cajeraId = await personal(venueId, 'Cajera', 'CASHIER', ['orders:create', 'discounts:apply', 'coupons:redeem'])
  cajeraSinFirmaId = await personal(venueId, 'Nueva', 'CASHIER', ['orders:create'])
  mironId = await personal(venueId, 'Miron', 'VIEWER')
  ajenoId = await personal(otroVenueId, 'Ajeno', 'CASHIER', ['orders:create'])
  clienteId = (await prisma.customer.create({ data: { venueId, firstName: 'Clienta', lastName: 'Combo' } })).id
  clienteAjenoId = (await prisma.customer.create({ data: { venueId: otroVenueId, firstName: 'Otra', lastName: 'Combo' } })).id
  const categoria = async (nombre: string) =>
    (await prisma.menuCategory.create({ data: { venueId, name: nombre, slug: `${nombre.toLowerCase()}-${suffix}` } })).id
  const barra = await categoria('Barra')
  const bebidas = await categoria('Bebidas')
  const producto = async (name: string, categoryId: string, price: number, extra: Record<string, unknown> = {}) =>
    (await prisma.product.create({ data: { venueId, categoryId, sku: cuid(), name, type: 'REGULAR', price: D(price), ...extra } })).id
  panId = await producto('Pan', barra, 60)
  cafeId = await producto('Café', bebidas, 40)
  jugoId = await producto('Jugo', bebidas, 100)
  galletaId = await producto('Galleta', barra, 30)
  quesoId = await producto('Queso', barra, 200, { soldByWeight: true })
  const grupo = await prisma.modifierGroup.create({ data: { venueId, name: `Extras ${suffix}` } })
  extraId = (await prisma.modifier.create({ data: { groupId: grupo.id, name: 'Shot', price: D(10) } })).id
  await prisma.productModifierGroup.create({ data: { productId: cafeId, groupId: grupo.id } })
  diezPorCiento = (
    await prisma.discount.create({
      data: { venueId, name: 'Diez por ciento', type: 'PERCENTAGE', value: D(10), scope: 'ORDER', active: true },
    })
  ).id
  const delCupon = await prisma.discount.create({
    data: { venueId, name: 'Cupón diez', type: 'PERCENTAGE', value: D(10), scope: 'ORDER', active: true },
  })
  cuponId = (
    await prisma.couponCode.create({ data: { discountId: delCupon.id, code: `CMB${suffix.slice(-8).toUpperCase()}`, maxUses: 1 } })
  ).id
  for (const id of [organizationId, venueId, otroVenueId, cajeraId, clienteId, panId, cafeId, jugoId, quesoId, extraId, cuponId])
    expect(id).toMatch(/^c[a-z0-9]{24}$/)
})

afterAll(async () => {
  Object.assign(SIMULACION, simulacionDeAntes)
  for (const v of [venueId, otroVenueId]) {
    if (!v) continue
    await prisma.stampReward.updateMany({ where: { venueId: v }, data: { orderDiscountId: null } })
    await prisma.stampReward.deleteMany({ where: { venueId: v } })
    await prisma.stampCard.deleteMany({ where: { venueId: v } })
    await prisma.permissionOverride.deleteMany({ where: { venueId: v } })
    await limpiarNegocioDePrueba(v)
  }
})

/** Un premio PENDIENTE en su propia cartilla: «Pan y café» (combo) o, con `partes`, otro. */
async function premio(partes?: unknown[], de = clienteId, venue = venueId) {
  const cartilla = await prisma.stampCard.create({
    data: { customerId: de, venueId: venue, cycle: ++ciclo, stampsRequired: 5, stampsEarned: 5, completedAt: new Date() },
  })
  const r = await prisma.stampReward.create({
    data: {
      stampCardId: cartilla.id,
      customerId: de,
      venueId: venue,
      rewardType: 'FREE_PRODUCT',
      rewardLabel: 'Pan y café',
      parts: (partes ?? [
        { tipo: 'PRODUCTO', productId: panId, nombre: 'Pan' },
        { tipo: 'PRODUCTO', productId: cafeId, nombre: 'Café' },
      ]) as Prisma.InputJsonValue,
    },
  })
  return { rewardId: r.id, version: r.createdAt.toISOString() }
}

type Renglon = Record<string, unknown>
const de = (productId: string, extra: Renglon = {}): Renglon => ({ productId, quantity: 1, externalId: cuid(), ...extra })

/** El cuerpo del alta de la caja nueva con el combo (lo mismo que manda a la cotización). */
const cuerpo = (p: { rewardId: string; version: string }, items: Renglon[], extra: Record<string, unknown> = {}) => ({
  staffId: cajeraId,
  customerId: clienteId,
  source: 'AVOQADO_ANDROID',
  orderType: 'TAKEOUT',
  items,
  stampRewardId: p.rewardId,
  stampRewardAware: true,
  stampRewardPartsAware: true,
  stampRewardComboAware: true,
  stampRewardVersion: p.version,
  ...extra,
})

const cotizar = (body: Record<string, unknown>, actor = cajeraId, headers: Record<string, string> = {}, venue = venueId) =>
  request(app)
    .post(`/api/v1/mobile/venues/${venue}/orders/stamp-reward-quote`)
    .set({ 'x-test-actor': actor, ...headers })
    .send(body)
const crear = (body: Record<string, unknown>, actor = cajeraId) =>
  request(app).post(`/api/v1/mobile/venues/${venueId}/orders`).set({ 'x-test-actor': actor }).send(body)

/** El alta real con lo que dijo la cotización (el combo completo, o «Usar sin …»): 201 y cobra eso al centavo. */
async function cobrarLoCotizado(body: Record<string, unknown>, q: any, usarSin = false) {
  const desglose = usarSin ? q.usarSin.desglose : q.desglose
  const res = await crear({
    ...body,
    externalId: cuid(),
    paymentMethod: 'CARD',
    stampRewardExpectedDiscount: desglose.rewardCents,
    stampRewardExpectedTotal: desglose.totalCents,
    ...(usarSin ? { stampRewardSkipParts: q.usarSin.partes } : {}),
  })
  expect({ status: res.status, code: res.body.code }).toEqual({ status: 201, code: undefined })
  expect(res.body.order.stampReward).toMatchObject({ applied: true })
  expect(Math.round(Number(res.body.order.total) * 100)).toBe(desglose.totalCents)
  const fila = await prisma.stampReward.findUniqueOrThrow({ where: { id: q.rewardId }, select: { status: true, orderDiscountId: true } })
  expect(fila.status).toBe('REDEEMED')
  const descuento = await prisma.orderDiscount.findUniqueOrThrow({ where: { id: fila.orderDiscountId! }, select: { amount: true } })
  expect(Math.round(Number(descuento.amount) * 100)).toBe(desglose.rewardCents)
  return res
}

/** Todo lo que un alta escribe: la cotización no puede mover nada. */
async function foto(rewardId: string) {
  const [secuencia] = await prisma.$queryRaw<Array<{ last_value: bigint; is_called: boolean }>>`
    SELECT last_value, is_called FROM order_number_seq`
  return {
    ordenes: await prisma.order.count({ where: { venueId } }),
    renglones: await prisma.orderItem.count({ where: { order: { venueId } } }),
    descuentos: await prisma.orderDiscount.count({ where: { order: { venueId } } }),
    promociones: await prisma.orderPromotion.count({ where: { order: { venueId } } }),
    premio: await prisma.stampReward.findUniqueOrThrow({
      where: { id: rewardId },
      select: { status: true, updatedAt: true, redeemedAt: true, orderDiscountId: true },
    }),
    folio: `${secuencia.last_value}:${secuencia.is_called}`,
    avisos: await prisma.walletPassOutbox.count({ where: { venueId } }),
    bitacora: await prisma.activityLog.count({ where: { venueId } }),
    cupon: await prisma.couponCode.findUniqueOrThrow({ where: { id: cuponId }, select: { currentUses: true, updatedAt: true } }),
  }
}
/** Lo que se escribe «sin esperar» (la bitácora) también tendría su tiempo de aparecer. */
const unRato = () => new Promise(r => setTimeout(r, 300))

describe('S2 · cotización del combo en una venta nueva (HTTP + PostgreSQL real)', () => {
  it('combo completo: regala Pan y Café, no deja NADA, y el alta real con esos centavos da 201', async () => {
    const p = await premio()
    const body = cuerpo(p, [de(panId), de(cafeId), de(jugoId)])
    const antes = await foto(p.rewardId)

    const res = await cotizar(body)
    await unRato()

    expect(res.status).toBe(200)
    expect(res.body.quote).toEqual({
      rewardId: p.rewardId,
      version: p.version,
      aplica: true,
      desglose: { subtotalCents: 20000, otrosDescuentosCents: 0, rewardCents: 10000, totalCents: 10000 },
      regala: [
        { parte: 0, nombreDeLaParte: 'Pan', producto: 'Pan', cents: 6000 },
        { parte: 1, nombreDeLaParte: 'Café', producto: 'Café', cents: 4000 },
      ],
      faltantes: [],
      usarSin: null,
    })
    expect(await foto(p.rewardId)).toEqual(antes)

    await cobrarLoCotizado(body, res.body.quote)
  })

  it('falta el Café: dice cuál falta y lo que regala «Usar sin Café»; el alta real con «Usar sin» da 201', async () => {
    const p = await premio()
    const body = cuerpo(p, [de(panId), de(jugoId)])
    const antes = await foto(p.rewardId)

    const res = await cotizar(body)
    await unRato()

    expect(res.status).toBe(200)
    expect(res.body.quote).toMatchObject({
      aplica: false,
      desglose: { subtotalCents: 16000, otrosDescuentosCents: 0, rewardCents: 0, totalCents: 16000 },
      regala: [],
      faltantes: [{ parte: 1, nombre: 'Café', productId: cafeId }],
      usarSin: {
        partes: [{ productId: cafeId }],
        desglose: { subtotalCents: 16000, otrosDescuentosCents: 0, rewardCents: 6000, totalCents: 10000 },
        regala: [{ parte: 0, nombreDeLaParte: 'Pan', producto: 'Pan', cents: 6000 }],
      },
    })
    expect(typeof res.body.quote.motivo).toBe('string')
    expect(await foto(p.rewardId)).toEqual(antes)

    await cobrarLoCotizado(body, res.body.quote, true)
  })

  it('faltan todas las partes: `faltantes` con las dos y `usarSin: null`', async () => {
    const p = await premio()
    const res = await cotizar(cuerpo(p, [de(jugoId), de(galletaId)]))

    expect(res.status).toBe(200)
    expect(res.body.quote).toMatchObject({ aplica: false, usarSin: null, desglose: { rewardCents: 0, totalCents: 13000 } })
    expect(res.body.quote.faltantes.map((f: { parte: number }) => f.parte)).toEqual([0, 1])
  })

  it('IGNORA el «Usar sin …» del cuerpo: siempre valora el combo completo', async () => {
    const p = await premio()
    const res = await cotizar(cuerpo(p, [de(panId), de(cafeId)], { stampRewardSkipParts: [{ productId: cafeId }] }))
    expect(res.body.quote).toMatchObject({ aplica: true, desglose: { rewardCents: 10000, totalCents: 0 } })
  })

  it('% de cuenta del catálogo: $200 con 10 % y el combo de $100 ⇒ fila $100, y el alta cobra EXACTO lo cotizado (201)', async () => {
    // El % que lo vuelva a calcular sobre lo que queda (D1) es del alta, no de la cotización: aquí se fija que las dos digan lo mismo.
    const p = await premio()
    const body = cuerpo(p, [de(panId), de(cafeId), de(jugoId)], { orderDiscountId: diezPorCiento })

    const res = await cotizar(body)

    expect(res.status).toBe(200)
    const { desglose } = res.body.quote
    expect(desglose).toMatchObject({ subtotalCents: 20000, rewardCents: 10000 })
    expect(desglose.otrosDescuentosCents).toBeGreaterThan(0)
    expect(desglose.totalCents).toBe(desglose.subtotalCents - desglose.otrosDescuentosCents - desglose.rewardCents)
    await cobrarLoCotizado(body, res.body.quote)
  })

  it('🔴 hallazgo 5: «Usar sin» sale TOPADO por la base (Pan $60 con $20 fijos de cuenta ⇒ regala $40)', async () => {
    const p = await premio()
    const res = await cotizar(cuerpo(p, [de(panId)], { discount: 2000 }))

    expect(res.status).toBe(200)
    expect(res.body.quote.usarSin).toMatchObject({
      desglose: { subtotalCents: 6000, otrosDescuentosCents: 2000, rewardCents: 4000, totalCents: 0 },
      regala: [{ parte: 0, producto: 'Pan', cents: 4000 }],
    })
  })

  it('peso y extras: el queso por kilo no estorba y el Café con su extra se cotiza igual que lo cobra el alta', async () => {
    const p = await premio()
    const body = cuerpo(p, [de(panId), de(cafeId, { modifierIds: [extraId] }), de(quesoId, { weightQuantity: 0.5 })])

    const res = await cotizar(body)

    expect(res.status).toBe(200)
    const { desglose, regala } = res.body.quote
    expect(res.body.quote.aplica).toBe(true)
    expect(desglose.subtotalCents).toBe(6000 + 5000 + 10000)
    expect(desglose.rewardCents).toBe(regala.reduce((s: number, r: { cents: number }) => s + r.cents, 0))
    expect(desglose.totalCents).toBe(desglose.subtotalCents - desglose.otrosDescuentosCents - desglose.rewardCents)
    await cobrarLoCotizado(body, res.body.quote)
  })

  it('promoción: con un 3×2 de galletas en la cuenta, la cotización cuadra y el alta con esos centavos da 201', async () => {
    const promo = await prisma.promotion.create({
      data: {
        venueId,
        name: `3x2 ${suffix}`,
        type: 'BUNDLE',
        pricingMode: 'PER_UNIT',
        status: 'PUBLISHED',
        daysOfWeek: [],
        groups: {
          create: [{ name: 'Galleta', displayOrder: 0, options: { create: [{ productId: galletaId, quantity: 3, chargedQuantity: 2 }] } }],
        },
      },
      include: { groups: { include: { options: true } } },
    })
    const selections = [{ groupId: promo.groups[0].id, optionId: promo.groups[0].options[0].id }]
    const p = await premio()
    const body = cuerpo(p, [
      de(panId),
      de(cafeId),
      { quantity: 1, promotionRef: { promotionId: promo.id, promotionInstanceId: cuid(), selections } },
    ])
    const antes = await foto(p.rewardId)

    const res = await cotizar(body)
    await unRato()

    expect(res.status).toBe(200)
    const { desglose } = res.body.quote
    expect(res.body.quote).toMatchObject({ aplica: true, desglose: { rewardCents: 10000 } })
    expect(desglose.totalCents).toBe(6000)
    expect(desglose.totalCents).toBe(desglose.subtotalCents - desglose.otrosDescuentosCents - desglose.rewardCents)
    expect(await foto(p.rewardId)).toEqual(antes)
    await cobrarLoCotizado(body, res.body.quote)
  })

  it('🔴 cortesía y precio a mano SIN gastar el PIN (ni el de la cabecera ni el del cuerpo)', async () => {
    const p = await premio()
    const token = async (permission: string) => {
      const t = cuid()
      await prisma.permissionOverride.create({
        data: { venueId, token: t, permission, authorizedById: cuid(), expiresAt: new Date(Date.now() + 60_000) },
      })
      return t
    }
    const enCabecera = await token('orders:comp')
    const enCuerpo = await token('tpv-orders:discount')
    const body = cuerpo(
      p,
      [
        de(panId),
        de(cafeId),
        de(jugoId, { isCortesia: true, cortesiaReason: 'Cortesía de la casa' }),
        de(galletaId, { adjustedUnitPrice: 2000 }),
      ],
      { staffId: cajeraSinFirmaId, autorizacionDelDescuento: enCuerpo },
    )

    const res = await cotizar(body, cajeraSinFirmaId, { 'X-Permission-Override': enCabecera })

    expect(res.status).toBe(200)
    expect(res.body.quote).toMatchObject({ aplica: true, desglose: { rewardCents: 10000 } })
    const { desglose } = res.body.quote
    expect(desglose.totalCents).toBe(desglose.subtotalCents - desglose.otrosDescuentosCents - desglose.rewardCents)
    const gastados = await prisma.permissionOverride.count({ where: { token: { in: [enCabecera, enCuerpo] }, consumedAt: { not: null } } })
    expect(gastados).toBe(0)
  })

  it('#3: cajera SIN permiso y SIN ningún token, ajuste de precio que SÍ baja ⇒ la cotización 200 con el ajuste; el alta real, 403 como hoy', async () => {
    const p = await premio()
    const catalogAt = new Date().toISOString()
    const body = cuerpo(p, [de(panId), de(cafeId), de(galletaId, { displayedUnitPrice: 3000, catalogAt, adjustedUnitPrice: 2000 })], {
      staffId: cajeraSinFirmaId,
    })

    const res = await cotizar(body, cajeraSinFirmaId)
    expect(res.status).toBe(200)
    // La Galleta de $30 a $20: $10 en «otros descuentos»; el combo regala Pan y Café.
    expect(res.body.quote).toMatchObject({
      aplica: true,
      desglose: { subtotalCents: 13000, otrosDescuentosCents: 1000, rewardCents: 10000, totalCents: 2000 },
    })

    const llave = cuid()
    const alta = await crear({ ...body, externalId: llave, paymentMethod: 'CARD' }, cajeraSinFirmaId)
    expect(alta.status).toBe(403)
    expect(await prisma.order.count({ where: { venueId, externalId: llave } })).toBe(0)
    expect((await prisma.stampReward.findUniqueOrThrow({ where: { id: p.rewardId } })).status).toBe('PENDING')
  })

  it('premio de una parte ⇒ 400 STAMP_REWARD_NOT_COMBO; sin premio ⇒ 400', async () => {
    const p = await premio([{ tipo: 'PRODUCTO', productId: panId, nombre: 'Pan' }])
    const uno = await cotizar(cuerpo(p, [de(panId)]))
    expect({ status: uno.status, code: uno.body.code }).toEqual({ status: 400, code: 'STAMP_REWARD_NOT_COMBO' })
    const sin = await cotizar({ ...cuerpo(p, [de(panId)]), stampRewardId: undefined })
    expect(sin.status).toBe(400)
  })

  it('permisos: sin `orders:create` ⇒ 403; personal de otra sucursal ⇒ 403; un premio de otra sucursal no aplica', async () => {
    const p = await premio()
    expect((await cotizar(cuerpo(p, [de(panId), de(cafeId)]), mironId)).status).toBe(403)
    expect((await cotizar(cuerpo(p, [de(panId), de(cafeId)]), ajenoId)).status).toBe(403)

    const ajeno = await premio(undefined, clienteAjenoId, otroVenueId)
    const antes = await foto(ajeno.rewardId)
    const res = await cotizar(cuerpo(ajeno, [de(panId), de(cafeId)]))
    expect(res.status).toBe(200)
    expect(res.body.quote).toMatchObject({ aplica: false, version: null, usarSin: null })
    expect(await foto(ajeno.rewardId)).toEqual(antes)
  })

  it('cupo lleno ⇒ 503 STAMP_QUOTE_BUSY (nunca «no aplica») y nada escrito', async () => {
    const p = await premio()
    const lugares = [await tomarLugar(venueId), await tomarLugar(venueId)]
    try {
      const res = await cotizar(cuerpo(p, [de(panId), de(cafeId)]))
      expect({ status: res.status, code: res.body.code }).toEqual({ status: 503, code: 'STAMP_QUOTE_BUSY' })
    } finally {
      lugares.forEach(soltar => soltar?.())
    }
  })

  it('S8: dos cajas cotizan el mismo premio a la vez ⇒ las dos 200 con lo mismo', async () => {
    const p = await premio()
    const body = cuerpo(p, [de(panId), de(cafeId), de(jugoId)])
    const [a, b] = await Promise.all([cotizar(body), cotizar(body)])
    expect([a.status, b.status]).toEqual([200, 200])
    expect(a.body.quote).toEqual(b.body.quote)
  })

  it('S8: el dueño sube el Café entre la cotización y el alta ⇒ el alta rechaza con 409 y no nace nada', async () => {
    const p = await premio()
    const body = cuerpo(p, [de(panId), de(cafeId), de(jugoId)])
    const q = (await cotizar(body)).body.quote
    await prisma.product.update({ where: { id: cafeId }, data: { price: D(50) } })
    try {
      const llave = cuid()
      const res = await crear({
        ...body,
        externalId: llave,
        paymentMethod: 'CARD',
        stampRewardExpectedDiscount: q.desglose.rewardCents,
        stampRewardExpectedTotal: q.desglose.totalCents,
      })
      expect(res.status).toBe(409)
      expect(await prisma.order.count({ where: { venueId, externalId: llave } })).toBe(0)
      expect((await prisma.stampReward.findUniqueOrThrow({ where: { id: p.rewardId } })).status).toBe('PENDING')
    } finally {
      await prisma.product.update({ where: { id: cafeId }, data: { price: D(40) } })
    }
  })
})

describe('Codex rumbo A código r1 · #7, #8 y #1 (HTTP + PostgreSQL real)', () => {
  it('#7: un «no» del CANJE (premio ya canjeado) sale con `version: null`; un «faltan partes» conserva la versión', async () => {
    const canjeado = await premio()
    await prisma.stampReward.update({ where: { id: canjeado.rewardId }, data: { status: 'REDEEMED', redeemedAt: new Date() } })
    const no = await cotizar(cuerpo(canjeado, [de(panId), de(cafeId)]))
    expect(no.status).toBe(200)
    expect(no.body.quote).toMatchObject({ aplica: false, version: null, faltantes: [], usarSin: null })
    expect(typeof no.body.quote.motivo).toBe('string')

    const p = await premio()
    const falta = await cotizar(cuerpo(p, [de(panId), de(jugoId)]))
    expect(falta.status).toBe(200)
    expect(falta.body.quote).toMatchObject({ aplica: false, version: p.version, faltantes: [{ parte: 1, productId: cafeId }] })
  })

  it('#7: cupón + premio en la cotización ⇒ 400 (el lector los rechaza juntos) y nada escrito', async () => {
    const p = await premio()
    const codigo = (await prisma.couponCode.findUniqueOrThrow({ where: { id: cuponId } })).code
    const antes = await foto(p.rewardId)
    const res = await cotizar(cuerpo(p, [de(panId), de(cafeId)], { couponCode: codigo }))
    await unRato()
    expect(res.status).toBe(400)
    expect(res.body.message).toBe('Un cupón y un premio de sellos no se combinan en la misma venta. Quita uno de los dos.')
    expect(await foto(p.rewardId)).toEqual(antes)
  })

  it('#8: el dueño BAJA el Café entre el catálogo de la caja y la cotización ⇒ 200 con `priceChanges` y el precio nuevo', async () => {
    const p = await premio()
    const catalogAt = new Date().toISOString()
    const cafe = de(cafeId, { displayedUnitPrice: 4000, catalogAt })
    const body = cuerpo(p, [de(panId, { displayedUnitPrice: 6000, catalogAt }), cafe, de(jugoId, { displayedUnitPrice: 10000, catalogAt })])
    await prisma.product.update({ where: { id: cafeId }, data: { price: D(30) } })
    try {
      const res = await cotizar(body)
      expect(res.status).toBe(200)
      expect(res.body.quote).toMatchObject({
        aplica: true,
        desglose: { subtotalCents: 19000, otrosDescuentosCents: 0, rewardCents: 9000, totalCents: 10000 },
        regala: [
          { parte: 0, producto: 'Pan', cents: 6000 },
          { parte: 1, producto: 'Café', cents: 3000 },
        ],
      })
      expect(res.body.quote.priceChanges).toEqual([
        expect.objectContaining({ externalId: cafe.externalId, productId: cafeId, displayedUnitPriceCents: 4000, unitPriceCents: 3000 }),
      ])
    } finally {
      await prisma.product.update({ where: { id: cafeId }, data: { price: D(40) } })
    }

    // Sin cambios (lo que vio la caja es lo vigente) ⇒ sin `priceChanges`.
    const igual = await cotizar(body)
    expect(igual.status).toBe(200)
    expect(igual.body.quote).not.toHaveProperty('priceChanges')
  })

  it('#8: un precio que SUBIÓ y no se reconoce (catálogo de hace 4 días) ⇒ el 409 de siempre, ORDER_PRICE_CHANGED', async () => {
    const p = await premio()
    const catalogAt = new Date(Date.now() - 4 * 24 * 3_600_000).toISOString()
    await prisma.product.update({ where: { id: cafeId }, data: { price: D(50) } })
    try {
      const res = await cotizar(cuerpo(p, [de(panId), de(cafeId, { displayedUnitPrice: 4000, catalogAt })]))
      expect({ status: res.status, code: res.body.code }).toEqual({ status: 409, code: 'ORDER_PRICE_CHANGED' })
      expect(res.body.details.priceChanges).toEqual([
        expect.objectContaining({ productId: cafeId, displayedUnitPriceCents: 4000, unitPriceCents: 5000 }),
      ])
    } finally {
      await prisma.product.update({ where: { id: cafeId }, data: { price: D(40) } })
    }
  })

  it.each([
    ['termina (su vigencia ya pasó)', { validUntil: new Date(Date.now() - 60_000) }],
    ['se archiva', { status: 'ARCHIVED' as const }],
  ])(
    '#1: combo + 3×2 cotizado, la promoción %s ⇒ el alta con lo cotizado da 409 ORDER_TOTAL_CHANGED; no nace nada y el premio sigue',
    async (_caso, cambio) => {
      const promo = await prisma.promotion.create({
        data: {
          venueId,
          name: `3x2 ${cuid()}`,
          type: 'BUNDLE',
          pricingMode: 'PER_UNIT',
          status: 'PUBLISHED',
          daysOfWeek: [],
          groups: {
            create: [
              { name: 'Galleta', displayOrder: 0, options: { create: [{ productId: galletaId, quantity: 3, chargedQuantity: 2 }] } },
            ],
          },
        },
        include: { groups: { include: { options: true } } },
      })
      const selections = [{ groupId: promo.groups[0].id, optionId: promo.groups[0].options[0].id }]
      const p = await premio()
      const body = cuerpo(p, [
        de(panId),
        de(cafeId),
        { quantity: 1, promotionRef: { promotionId: promo.id, promotionInstanceId: cuid(), selections } },
      ])
      const q = (await cotizar(body)).body.quote
      expect(q).toMatchObject({ aplica: true, desglose: { rewardCents: 10000, totalCents: 6000 } })

      await prisma.promotion.update({ where: { id: promo.id }, data: cambio })
      const llave = cuid()
      const res = await crear({
        ...body,
        externalId: llave,
        paymentMethod: 'CARD',
        stampRewardExpectedDiscount: q.desglose.rewardCents,
        stampRewardExpectedTotal: q.desglose.totalCents,
      })

      expect({ status: res.status, code: res.body.code }).toEqual({ status: 409, code: 'ORDER_TOTAL_CHANGED' })
      expect(await prisma.order.count({ where: { venueId, externalId: llave } })).toBe(0)
      expect((await prisma.stampReward.findUniqueOrThrow({ where: { id: p.rewardId } })).status).toBe('PENDING')
    },
  )
})

describe('S2d · una cotización detenida a media transacción no frena a nadie (Postgres real)', () => {
  /** Detiene la cotización justo después de su canje (la fila del premio ya escrita en la orden provisional) hasta `soltar`. */
  function detenerLaCotizacion() {
    const original = canje.simularCanjeEnTx
    let soltar!: () => void
    let llego!: () => void
    const suelta = new Promise<void>(r => (soltar = r))
    const dentro = new Promise<void>(r => (llego = r))
    const espia = jest.spyOn(canje, 'simularCanjeEnTx').mockImplementation(async (...args) => {
      const r = await original(...args)
      llego()
      await suelta
      return r
    })
    return { dentro, soltar: () => (soltar(), espia.mockRestore()) }
  }
  const antesDe = <T>(p: Promise<T>, ms: number) =>
    Promise.race([p, new Promise<never>((_, no) => setTimeout(() => no(new Error(`tardó más de ${ms} ms: algo lo frenó`)), ms))])

  beforeEach(() => Object.assign(SIMULACION.transaccion, { timeout: 20_000 }))
  afterEach(() => Object.assign(SIMULACION.transaccion, simulacionDeAntes.transaccion))

  it('🔴 el canje REAL del mismo premio en otra caja pasa mientras la cotización espera', async () => {
    const p = await premio()
    const body = cuerpo(p, [de(panId), de(cafeId), de(jugoId)])
    const alto = detenerLaCotizacion()
    const cotizacion = cotizar(body).then(r => r)
    try {
      await antesDe(alto.dentro, 10_000)
      const res = await antesDe(
        crear({
          ...body,
          externalId: cuid(),
          paymentMethod: 'CARD',
          stampRewardExpectedDiscount: 10000,
          stampRewardExpectedTotal: 10000,
        }).then(r => r),
        8_000,
      )
      expect(res.status).toBe(201)
      expect((await prisma.stampReward.findUniqueOrThrow({ where: { id: p.rewardId } })).status).toBe('REDEEMED')
    } finally {
      alto.soltar()
    }
    expect((await cotizacion).status).toBe(200)
  })

  it('🔴 el cobro con el mismo cupón (su último uso) pasa mientras la cotización con ese cupón espera', async () => {
    // Por HTTP un cupón y un premio no se combinan (400 en el lector); el servicio sí lo admitiría, así que se prueba ahí.
    const p = await premio()
    const codigo = (await prisma.couponCode.findUniqueOrThrow({ where: { id: cuponId } })).code
    const alto = detenerLaCotizacion()
    const cotizacion = cotizarComboEnVentaNueva(venueId, {
      ...(cuerpo(p, [de(panId), de(cafeId), de(jugoId)], { couponCode: codigo }) as unknown as CreateOrderInput),
      sesionStaffId: cajeraId,
      performedBy: cajeraId,
    }).catch(e => e)
    try {
      await antesDe(alto.dentro, 10_000)
      const res = await antesDe(
        crear({ staffId: cajeraId, source: 'AVOQADO_ANDROID', orderType: 'TAKEOUT', items: [de(jugoId)], couponCode: codigo }).then(r => r),
        8_000,
      )
      expect(res.status).toBe(201)
    } finally {
      alto.soltar()
    }
    await cotizacion
    expect((await prisma.stampReward.findUniqueOrThrow({ where: { id: p.rewardId } })).status).toBe('PENDING')
  })
})
