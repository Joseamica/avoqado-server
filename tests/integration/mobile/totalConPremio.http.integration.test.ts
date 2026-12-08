/**
 * D7 (hz:ca384958:D7), opción B «revisar antes de crear» — por la ruta REAL de `/mobile` (`POST /orders`: validadores,
 * `checkPermission`, controlador y servicio) contra PostgreSQL REAL.
 *
 * El disparador: el SERVIDOR relee de la base el descuento de catálogo de cada renglón. Si el dueño lo cambió con la venta abierta, la
 * caja estimó otro total. Con `stampRewardExpectedTotal` (el total que vio el cliente, centavos, sin propina), el SERVIDOR canjea el
 * premio DENTRO de la transacción de crear y, si lo que falta cobrar no es igual al centavo, deshace todo y contesta 409
 * `ORDER_TOTAL_CHANGED` con los números nuevos. v27 («1 · candado»): el 201 ES el total que vio el cliente, también en el «Cobrar» que
 * sigue a un 409 (la caja vuelve a mandar su total corregido). Sin el campo (las cajas de hoy) responde como siempre.
 * Sólo la identidad viene de cabeceras de prueba (`x-test-actor`).
 *
 * Correr (base desechable de la nube; nunca av-db-25):
 *   cd /Users/amieva/Documents/Programming/Avoqado && AVQ_TREE=avoqado-server/.worktrees/d7-total-con-premio \
 *     ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects=integration --runInBand \
 *     --runTestsByPath tests/integration/mobile/totalConPremio.http.integration.test.ts --ci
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
let organizationId: string
let venueId: string
let cajeraId: string
let clienteId: string
let cafeId: string
let panId: string
let galletaId: string
let panDelDia20: string
let panDelDia5: string
let ciclo = 0

beforeAll(async () => {
  organizationId = (await prisma.organization.create({ data: { name: `D7 ${suffix}`, email: `${suffix}@org.test`, phone: '5555555555' } }))
    .id
  venueId = (
    await prisma.venue.create({ data: { organizationId, name: `D7 ${suffix}`, slug: `d7-${suffix}`, type: 'CAFE', seatCapExempt: true } })
  ).id
  cajeraId = (
    await prisma.staff.create({ data: { email: `cajera-${suffix}@staff.test`, firstName: 'Cajera', lastName: 'D7', active: true } })
  ).id
  const set = await prisma.permissionSet.create({
    data: { venueId, name: `D7 ${suffix}`, permissions: ['orders:create', 'discounts:apply'] },
  })
  await prisma.staffVenue.create({ data: { venueId, staffId: cajeraId, role: 'CASHIER', active: true, permissionSetId: set.id } })
  clienteId = (await prisma.customer.create({ data: { venueId, firstName: 'Clienta', lastName: 'D7' } })).id
  const categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Barra', slug: `barra-${suffix}` } })).id
  cafeId = (await prisma.product.create({ data: { venueId, categoryId, sku: cuid(), name: 'Café', type: 'REGULAR', price: D(45) } })).id
  panId = (await prisma.product.create({ data: { venueId, categoryId, sku: cuid(), name: 'Pan', type: 'REGULAR', price: D(60) } })).id
  galletaId = (await prisma.product.create({ data: { venueId, categoryId, sku: cuid(), name: 'Galleta', type: 'REGULAR', price: D(30) } }))
    .id
  // La caja estimó «Pan del día» en $10; en la base el dueño ya lo dejó en $20 (o en $5).
  const descuento = async (pesos: number) =>
    (
      await prisma.discount.create({
        data: { venueId, name: `Pan del día ${pesos}`, type: 'FIXED_AMOUNT', value: D(pesos), scope: 'ITEM', targetItemIds: [panId] },
      })
    ).id
  panDelDia20 = await descuento(20)
  panDelDia5 = await descuento(5)
  for (const id of [organizationId, venueId, cajeraId, clienteId, cafeId, panId, galletaId, panDelDia20, panDelDia5])
    expect(id).toMatch(/^c[a-z0-9]{24}$/)
})

afterAll(async () => {
  if (!venueId) return
  await prisma.stampReward.updateMany({ where: { venueId }, data: { orderDiscountId: null } })
  await prisma.stampReward.deleteMany({ where: { venueId } })
  await prisma.stampCard.deleteMany({ where: { venueId } })
  await limpiarNegocioDePrueba(venueId)
})

/** «Café gratis»: un premio ganado que regala EL CAFÉ ($45), pendiente en su propia cartilla. Con `productoDelPremio` regala otro. */
async function cafeGratis(productoDelPremio = cafeId): Promise<string> {
  const cartilla = await prisma.stampCard.create({
    data: { customerId: clienteId, venueId, cycle: ++ciclo, stampsRequired: 5, stampsEarned: 5, completedAt: new Date() },
  })
  return (
    await prisma.stampReward.create({
      data: {
        stampCardId: cartilla.id,
        customerId: clienteId,
        venueId,
        rewardType: 'FREE_PRODUCT',
        rewardValue: null,
        rewardLabel: 'Café gratis',
        parts: [{ tipo: 'PRODUCTO', productId: productoDelPremio, nombre: productoDelPremio === cafeId ? 'Café' : 'Galleta' }],
      },
    })
  ).id
}

/**
 * Café $45 + pan $60 con «Pan del día», el premio, lo que la caja descontó por él (centavos), $10 de propina y, con `totalVisto`, el
 * total que vio el cliente (centavos, sin propina; la caja nueva).
 */
const venta = (premio: string, descuentoDelPan: string, externalId: string, esperado = 4500, totalVisto?: number) => ({
  staffId: cajeraId,
  customerId: clienteId,
  source: 'AVOQADO_ANDROID',
  orderType: 'TAKEOUT',
  externalId,
  tip: 1000,
  items: [
    { productId: cafeId, quantity: 1, externalId: cuid() },
    { productId: panId, quantity: 1, externalId: cuid(), discountId: descuentoDelPan },
  ],
  stampRewardId: premio,
  stampRewardAware: true,
  stampRewardPartsAware: true,
  stampRewardExpectedDiscount: esperado,
  ...(totalVisto !== undefined ? { stampRewardExpectedTotal: totalVisto } : {}),
})

/** Ninguna venta nació con esa llave y el premio sigue por canjear. */
async function nadaSeCreo(llave: string, premio: string) {
  expect(await prisma.order.count({ where: { venueId, externalId: llave } })).toBe(0)
  const p = await prisma.stampReward.findUniqueOrThrow({ where: { id: premio }, select: { orderDiscountId: true, status: true } })
  expect(p).toEqual({ orderDiscountId: null, status: 'PENDING' })
}

const crear = (cuerpo: Record<string, unknown>, actor = cajeraId) =>
  request(app).post(`/api/v1/mobile/venues/${venueId}/orders`).set({ 'x-test-actor': actor }).send(cuerpo)

describe('D7 B · con el total que vio el cliente: se revisa ANTES de crear (HTTP + PostgreSQL real)', () => {
  it('B1. el descuento del pan SUBIÓ a $20 (la caja vio $50) ⇒ 409 con los números nuevos; nada nace y el premio sigue por canjear', async () => {
    const premio = await cafeGratis()
    const llave = cuid()
    const res = await crear(venta(premio, panDelDia20, llave, 4500, 5000))

    expect(res.status).toBe(409)
    expect(res.body.code).toBe('ORDER_TOTAL_CHANGED')
    expect(res.body.details).toMatchObject({ amountDue: 40, expectedTotal: 50, stampReward: { applied: true, discount: 45 } })
    expect(res.body.details.discounts).toEqual([
      { id: panDelDia20, name: 'Pan del día 20', type: 'FIXED_AMOUNT', value: 20, maxDiscountAmount: null },
    ])
    expect(res.body.details.priceChanges).toBeUndefined()
    await nadaSeCreo(llave, premio)
  })

  it('B2. el descuento BAJÓ a $5 (la caja vio $50) ⇒ 409 con amountDue 55', async () => {
    const premio = await cafeGratis()
    const llave = cuid()
    const res = await crear(venta(premio, panDelDia5, llave, 4500, 5000))

    expect(res.status).toBe(409)
    expect(res.body.details).toMatchObject({ amountDue: 55, stampReward: { applied: true, discount: 45 } })
    await nadaSeCreo(llave, premio)
  })

  it('B3. la caja vio lo mismo que calcula el SERVIDOR ($40) ⇒ 201, un canje y la propina en la fila', async () => {
    const premio = await cafeGratis()
    const res = await crear(venta(premio, panDelDia20, cuid(), 4500, 4000))

    expect(res.status).toBe(201)
    expect(res.body.order.stampReward).toMatchObject({ applied: true, discountAmount: 45, totalRevisado: true })
    expect(res.body.order.stampReward.amountDue).toBeUndefined()
    expect(Number(res.body.order.total)).toBe(40)
    const fila = await prisma.order.findUniqueOrThrow({ where: { id: res.body.order.id }, select: { tipAmount: true } })
    expect(Number(fila.tipAmount)).toBe(10)
    const canje = await prisma.stampReward.findUniqueOrThrow({ where: { id: premio }, select: { orderDiscountId: true, status: true } })
    expect(canje.status).toBe('REDEEMED')
    expect(await prisma.orderDiscount.count({ where: { orderId: res.body.order.id, id: canje.orderDiscountId! } })).toBe(1)
  })

  it('B4. el premio ya no aplica (regala una galleta que no está en la cuenta) ⇒ 409 sin premio: amountDue 85 y el motivo', async () => {
    const premio = await cafeGratis(galletaId)
    const llave = cuid()
    const res = await crear(venta(premio, panDelDia20, llave, 3000, 5500))

    expect(res.status).toBe(409)
    expect(res.body.code).toBe('ORDER_TOTAL_CHANGED')
    expect(res.body.details).toMatchObject({ amountDue: 85, stampReward: { applied: false, code: 'STAMP_REWARD_MISSING_PARTS' } })
    expect(typeof res.body.details.stampReward.reason).toBe('string')
    await nadaSeCreo(llave, premio)
  })

  it('B5. el 409 con la MISMA llave (respuesta perdida) da el mismo 409 y nada nace; con otra llave y el total nuevo, 201', async () => {
    const premio = await cafeGratis()
    const llave = cuid()
    const primera = await crear(venta(premio, panDelDia20, llave, 4500, 5000))
    const segunda = await crear(venta(premio, panDelDia20, llave, 4500, 5000))

    expect(primera.status).toBe(409)
    expect(segunda.status).toBe(409)
    expect(segunda.body.details).toEqual(primera.body.details)
    await nadaSeCreo(llave, premio)

    const otra = await crear(venta(premio, panDelDia20, cuid(), 4500, 4000))
    expect(otra.status).toBe(201)
    expect(otra.body.order.stampReward).toMatchObject({ applied: true })
  })

  it('B6. 201 y se repite la llave (se perdió la respuesta) ⇒ la misma venta y un solo canje', async () => {
    const premio = await cafeGratis()
    const llave = cuid()
    const primera = await crear(venta(premio, panDelDia20, llave, 4500, 4000))
    const segunda = await crear(venta(premio, panDelDia20, llave, 4500, 4000))

    expect(primera.status).toBe(201)
    expect(segunda.status).toBe(201)
    expect(segunda.body.order.id).toBe(primera.body.order.id)
    expect(segunda.body.order.stampReward).toMatchObject({ applied: true, totalRevisado: true })
    // Un solo canje: la venta no se descontó dos veces.
    const orden = await prisma.order.findUniqueOrThrow({ where: { id: primera.body.order.id }, select: { total: true } })
    expect(Number(orden.total)).toBe(40)
  })

  it('B7. sin premio, el campo se ignora ⇒ 201 sin stampReward', async () => {
    const sinPremio: Record<string, unknown> = venta('x', panDelDia20, cuid(), 4500, 1)
    for (const llave of ['stampRewardId', 'stampRewardAware', 'stampRewardPartsAware', 'stampRewardExpectedDiscount'])
      delete sinPremio[llave]
    const res = await crear(sinPremio)

    expect(res.status).toBe(201)
    expect(res.body.order.stampReward).toBeUndefined()
  })
})

describe('D7 · sin el campo (las cajas de hoy): responde como siempre', () => {
  it('1. premio aplicado y el descuento del pan SUBIÓ a $20 en la base ⇒ total 40 sin propina; la propina vive en la fila', async () => {
    const premio = await cafeGratis()
    const res = await crear(venta(premio, panDelDia20, cuid()))

    expect(res.status).toBe(201)
    expect(res.body.order.stampReward).toMatchObject({ applied: true, discountAmount: 45 })
    expect(res.body.order.stampReward.amountDue).toBeUndefined()
    expect(res.body.order.stampReward.totalRevisado).toBeUndefined()
    expect(Number(res.body.order.total)).toBe(40)
    const fila = await prisma.order.findUniqueOrThrow({ where: { id: res.body.order.id }, select: { tipAmount: true } })
    expect(Number(fila.tipAmount)).toBe(10)
  })

  it('2. premio NO aplicado (la caja esperaba $30, el SERVIDOR calcula $45) ⇒ el motivo dice $45 y total 95', async () => {
    const premio = await cafeGratis()
    const res = await crear(venta(premio, panDelDia20, cuid(), 3000))

    expect(res.status).toBe(201)
    expect(res.body.order.stampReward).toMatchObject({ applied: false, code: 'STAMP_REWARD_AMOUNT_CHANGED', discount: 45 })
    expect(res.body.order.stampReward.reason).toContain('$45.00')
    expect(Number(res.body.order.total)).toBe(95)
  })

  it('3. la misma llave otra vez ⇒ la misma venta y un solo canje', async () => {
    const premio = await cafeGratis()
    const llave = cuid()
    const primera = await crear(venta(premio, panDelDia20, llave))
    expect(primera.status).toBe(201)

    const segunda = await crear(venta(premio, panDelDia20, llave))
    expect(segunda.status).toBe(201)
    expect(segunda.body.order.id).toBe(primera.body.order.id)
    expect(segunda.body.order.stampReward).toMatchObject({ applied: true })
    expect(segunda.body.order.stampReward.totalRevisado).toBeUndefined()
    const canje = await prisma.stampReward.findUniqueOrThrow({ where: { id: premio }, select: { orderDiscountId: true } })
    expect(canje.orderDiscountId).not.toBeNull()
    const orden = await prisma.order.findUniqueOrThrow({ where: { id: primera.body.order.id }, select: { total: true } })
    expect(Number(orden.total)).toBe(40)
  })

  it('4. sin premio ⇒ la respuesta no trae stampReward', async () => {
    const sinPremio: Record<string, unknown> = venta('x', panDelDia20, cuid())
    for (const llave of ['stampRewardId', 'stampRewardAware', 'stampRewardPartsAware', 'stampRewardExpectedDiscount'])
      delete sinPremio[llave]
    const res = await crear(sinPremio)

    expect(res.status).toBe(201)
    expect(res.body.order.stampReward).toBeUndefined()
  })
})

/**
 * D7 v8 (rumbo C): tras el 409 la caja cierra el cobro, su CARRITO toma lo nuevo y recalcula con SU regla, y el siguiente intento manda ese
 * total. El SERVIDOR no cambia: estas pruebas fijan el contrato del que depende esa caja.
 */
describe('D7 C · lo que el carrito recalcula es lo que el SERVIDOR acepta', () => {
  it('B8. (r5 #1) cuenta del 10 %: con $9.50 (sobre $95) ⇒ 409 30.50; el carrito recalcula $8.50 sobre $85 y el segundo cobro manda $31.50 ⇒ 201', async () => {
    const premio = await cafeGratis()
    const llave = cuid()
    const res = await crear({ ...venta(premio, panDelDia20, llave, 4500, 4050), discount: 950 })

    expect(res.status).toBe(409)
    expect(res.body.code).toBe('ORDER_TOTAL_CHANGED')
    expect(res.body.details).toMatchObject({ amountDue: 30.5, expectedTotal: 40.5, stampReward: { applied: true, discount: 45 } })
    await nadaSeCreo(llave, premio)

    // v27: el segundo cobro manda el total que enseña el carrito corregido; la cuenta viaja como monto y el SERVIDOR registra eso.
    const otra = await crear({ ...venta(premio, panDelDia20, cuid(), 4500, 3150), discount: 850 })
    expect(otra.status).toBe(201)
    expect(otra.body.order.stampReward).toMatchObject({ applied: true, discountAmount: 45 })
  })

  it('B9. (r6 #2) el extra bajó de $1 a $0.50 y el premio no aplica ⇒ 409 45.50 que nombra el cambio del extra con su modifierId', async () => {
    const grupo = (await prisma.modifierGroup.create({ data: { venueId, name: `Leche ${suffix}` } })).id
    const avena = (await prisma.modifier.create({ data: { groupId: grupo, name: 'Avena', price: D(0.5) } })).id
    const premio = await cafeGratis(galletaId)
    const llave = cuid()
    const res = await crear({
      staffId: cajeraId,
      customerId: clienteId,
      source: 'AVOQADO_ANDROID',
      orderType: 'TAKEOUT',
      externalId: llave,
      items: [
        {
          productId: cafeId,
          quantity: 1,
          externalId: 'linea-cafe',
          modifierIds: [avena],
          displayedUnitPrice: 4500,
          catalogAt: new Date().toISOString(),
          displayedModifierPrices: { [avena]: 100 },
        },
      ],
      stampRewardId: premio,
      stampRewardAware: true,
      stampRewardPartsAware: true,
      stampRewardExpectedDiscount: 500,
      // La caja vio café $45 + avena $1 − premio $5.
      stampRewardExpectedTotal: 4100,
    })

    expect(res.status).toBe(409)
    expect(res.body.code).toBe('ORDER_TOTAL_CHANGED')
    expect(res.body.details).toMatchObject({ amountDue: 45.5, stampReward: { applied: false } })
    expect(res.body.details.priceChanges).toEqual([
      expect.objectContaining({ externalId: 'linea-cafe', modifierId: avena, displayedUnitPriceCents: 100, unitPriceCents: 50 }),
    ])
    await nadaSeCreo(llave, premio)
  })

  it('B10. (r6 #1) 3×2 de $50 + $10 de cuenta + premio fijo de $5: el total exacto (85.00) ⇒ 201; el de antes (84.99) ⇒ 409', async () => {
    const categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Bebidas', slug: `bebidas-${suffix}` } })).id
    const cerveza = (
      await prisma.product.create({ data: { venueId, categoryId, sku: cuid(), name: 'Cerveza', type: 'REGULAR', price: D(50) } })
    ).id
    const promo = await prisma.promotion.create({
      data: {
        venueId,
        name: `3x2 ${suffix}`,
        type: 'BUNDLE',
        pricingMode: 'PER_UNIT',
        status: 'PUBLISHED',
        daysOfWeek: [],
        groups: {
          create: [{ name: 'Cerveza', displayOrder: 0, options: { create: [{ productId: cerveza, quantity: 3, chargedQuantity: 2 }] } }],
        },
      },
      include: { groups: { include: { options: true } } },
    })
    const selections = [{ groupId: promo.groups[0].id, optionId: promo.groups[0].options[0].id }]
    const cartilla = await prisma.stampCard.create({
      data: { customerId: clienteId, venueId, cycle: ++ciclo, stampsRequired: 5, stampsEarned: 5, completedAt: new Date() },
    })
    const premio = (
      await prisma.stampReward.create({
        data: { stampCardId: cartilla.id, customerId: clienteId, venueId, rewardType: 'FIXED_AMOUNT', rewardValue: D(5), rewardLabel: '$5' },
      })
    ).id
    const venta3x2 = (externalId: string, totalVisto: number) => ({
      staffId: cajeraId,
      customerId: clienteId,
      source: 'AVOQADO_ANDROID',
      orderType: 'TAKEOUT',
      externalId,
      discount: 1000,
      items: [{ quantity: 1, promotionRef: { promotionId: promo.id, promotionInstanceId: cuid(), selections } }],
      stampRewardId: premio,
      stampRewardAware: true,
      stampRewardPartsAware: true,
      stampRewardExpectedDiscount: 500,
      stampRewardExpectedTotal: totalVisto,
    })

    // La caja de hoy sumaba 3 × $33.33 = $99.99: con el premio, ese centavo era un 409 sin salida.
    const llave = cuid()
    const antes = await crear(venta3x2(llave, 8499))
    expect(antes.status).toBe(409)
    expect(antes.body.details).toMatchObject({ amountDue: 85, stampReward: { applied: true, discount: 5 } })
    await nadaSeCreo(llave, premio)

    const exacto = await crear(venta3x2(cuid(), 8500))
    expect(exacto.status).toBe(201)
    expect(exacto.body.order.stampReward).toMatchObject({ applied: true, discountAmount: 5 })
  })
})

/**
 * v13 «una sola revisión por venta»: el primer «Cobrar» manda el total y, sin cambios en el catálogo, la caja y el SERVIDOR deben dar
 * el MISMO número (si no, toda venta así recibiría un 409). Se fija el número, no el orden en que se aplican el premio y la cuenta: ese
 * orden lo puede cambiar otra tarea (hz:6d7988af:D1) y, si lo cambia, esta prueba lo dice. Y un precio que SUBIÓ con la venta abierta
 * nunca rebota: manda «se cobra el precio que vio el cliente» (el más bajo).
 */
describe('D7 v13 · caja = SERVIDOR y el precio que sube', () => {
  /** Un premio en su propia cartilla, pendiente. */
  async function premioDe(data: { rewardType: 'FREE_PRODUCT' | 'FIXED_AMOUNT'; rewardValue?: number; parts?: unknown[]; rewardLabel: string }) {
    const cartilla = await prisma.stampCard.create({
      data: { customerId: clienteId, venueId, cycle: ++ciclo, stampsRequired: 5, stampsEarned: 5, completedAt: new Date() },
    })
    return (
      await prisma.stampReward.create({
        data: {
          stampCardId: cartilla.id,
          customerId: clienteId,
          venueId,
          rewardType: data.rewardType,
          rewardValue: data.rewardValue === undefined ? null : D(data.rewardValue),
          rewardLabel: data.rewardLabel,
          ...(data.parts ? { parts: data.parts as Prisma.InputJsonValue } : {}),
        },
      })
    ).id
  }

  it('B11. churros $70 + pay $70, «Pay gratis» y 10 % de cuenta: lo que manda la caja ($14 de cuenta, $56) ⇒ 201, sin 409', async () => {
    const categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Postres', slug: `postres-${suffix}` } })).id
    const churros = (
      await prisma.product.create({ data: { venueId, categoryId, sku: cuid(), name: 'Churros', type: 'REGULAR', price: D(70) } })
    ).id
    const pay = (await prisma.product.create({ data: { venueId, categoryId, sku: cuid(), name: 'Pay', type: 'REGULAR', price: D(70) } })).id
    const premio = await premioDe({
      rewardType: 'FREE_PRODUCT',
      rewardLabel: 'Pay gratis',
      parts: [{ tipo: 'PRODUCTO', productId: pay, nombre: 'Pay' }],
    })

    const res = await crear({
      staffId: cajeraId,
      customerId: clienteId,
      source: 'AVOQADO_ANDROID',
      orderType: 'TAKEOUT',
      externalId: cuid(),
      discount: 1400,
      items: [
        { productId: churros, quantity: 1, externalId: cuid() },
        { productId: pay, quantity: 1, externalId: cuid() },
      ],
      stampRewardId: premio,
      stampRewardAware: true,
      stampRewardPartsAware: true,
      stampRewardExpectedDiscount: 7000,
      stampRewardExpectedTotal: 5600,
    })

    expect(res.status).toBe(201)
    expect(res.body.order.stampReward).toMatchObject({ applied: true, discountAmount: 70 })
  })

  it('B12. el dueño SUBIÓ el té de $45 a $50 y la miel de $0.50 a $1 con la venta abierta ⇒ 201 con lo que vio, sin 409', async () => {
    const categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Tés', slug: `tes-${suffix}` } })).id
    const te = (await prisma.product.create({ data: { venueId, categoryId, sku: cuid(), name: 'Té', type: 'REGULAR', price: D(45) } })).id
    const grupo = (await prisma.modifierGroup.create({ data: { venueId, name: `Endulzante ${suffix}` } })).id
    const miel = (await prisma.modifier.create({ data: { groupId: grupo, name: 'Miel', price: D(0.5) } })).id
    const catalogAt = new Date().toISOString()
    await prisma.product.update({ where: { id: te }, data: { price: D(50) } })
    await prisma.modifier.update({ where: { id: miel }, data: { price: D(1) } })
    const premio = await premioDe({ rewardType: 'FIXED_AMOUNT', rewardValue: 5, rewardLabel: '$5' })

    const res = await crear({
      staffId: cajeraId,
      customerId: clienteId,
      source: 'AVOQADO_ANDROID',
      orderType: 'TAKEOUT',
      externalId: cuid(),
      items: [
        {
          productId: te,
          quantity: 1,
          externalId: 'linea-te',
          modifierIds: [miel],
          displayedUnitPrice: 4500,
          catalogAt,
          displayedModifierPrices: { [miel]: 50 },
          // v16: lo que valía el renglón (respetado: sin 409 aunque el dueño lo haya subido).
          displayedLineTotal: 4550,
        },
      ],
      stampRewardId: premio,
      stampRewardAware: true,
      stampRewardPartsAware: true,
      stampRewardExpectedDiscount: 500,
      // La caja vio té $45 + miel $0.50 − premio $5.
      stampRewardExpectedTotal: 4050,
    })

    expect(res.status).toBe(201)
    expect(res.body.order.stampReward).toMatchObject({ applied: true, discountAmount: 5 })
    expect(res.body.order.priceChanges ?? []).toEqual([])
  })

  // B19 (r32 #2 a r35 #2): carrito de hace 4 días; el café subió de $100 a $120. El neto del café no depende de su precio de lista, así
  // que el total ($70) cuadra, pero el precio que vio la caja ($100) ya no se puede probar ⇒ 409 de precio (como `develop`), nada nace.
  // Lo cobra una encargada con permiso de ajuste y de cortesía, para que el candado sea lo que contesta.
  it.each([
    ['«Ajuste de precio» a $80', { adjustedUnitPrice: 8000, displayedLineTotal: 8000 }, false],
    ['descuento de producto del 100 %', { descuento: 'cien', displayedLineTotal: 0 }, true],
    ['descuento fijo de $130 (r34 #4)', { descuento: 'fijo', displayedLineTotal: 0 }, true],
    ['cortesía', { isCortesia: true, cortesiaReason: 'Invitación de la casa' }, true],
  ] as const)('B19. %s con el precio de lista sin reconocer ⇒ 409 de precio, nada nace', async (_caso, cafeVisto, conPan) => {
    const encargada = (
      await prisma.staff.create({ data: { email: `encargada-b19-${cuid()}@staff.test`, firstName: 'Encargada', lastName: 'D7', active: true } })
    ).id
    const set = await prisma.permissionSet.create({
      data: { venueId, name: `D7 b19 ${cuid()}`, permissions: ['orders:create', 'discounts:apply', 'tpv-orders:discount', 'orders:comp'] },
    })
    await prisma.staffVenue.create({ data: { venueId, staffId: encargada, role: 'MANAGER', active: true, permissionSetId: set.id } })
    const categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Cafés viejos', slug: `cafes-viejos-${cuid()}` } })).id
    const cafe = (await prisma.product.create({ data: { venueId, categoryId, sku: cuid(), name: 'Café de olla', type: 'REGULAR', price: D(100) } })).id
    const pan = (await prisma.product.create({ data: { venueId, categoryId, sku: cuid(), name: 'Concha', type: 'REGULAR', price: D(80) } })).id
    await prisma.product.update({ where: { id: cafe }, data: { price: D(120) } })
    const cien = (await prisma.discount.create({ data: { venueId, name: `100 % ${cuid()}`, type: 'PERCENTAGE', value: D(100), scope: 'ITEM' } })).id
    const fijo = (await prisma.discount.create({ data: { venueId, name: `$130 ${cuid()}`, type: 'FIXED_AMOUNT', value: D(130), scope: 'ITEM' } })).id
    const premio = await premioDe({ rewardType: 'FIXED_AMOUNT', rewardValue: 10, rewardLabel: '$10' })
    const llave = cuid()
    const { descuento, ...visto } = { descuento: undefined, ...cafeVisto } as Record<string, unknown>

    const res = await crear(
      {
        staffId: encargada,
        customerId: clienteId,
        source: 'AVOQADO_ANDROID',
        orderType: 'TAKEOUT',
        externalId: llave,
        items: [
          {
            productId: cafe,
            quantity: 1,
            externalId: 'linea-cafe-viejo',
            displayedUnitPrice: 10000,
            catalogAt: new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString(),
            ...(descuento ? { discountId: descuento === 'fijo' ? fijo : cien } : {}),
            ...visto,
          },
          ...(conPan
            ? [{ productId: pan, quantity: 1, externalId: 'linea-concha', displayedUnitPrice: 8000, catalogAt: new Date().toISOString(), displayedLineTotal: 8000 }]
            : []),
        ],
        stampRewardId: premio,
        stampRewardAware: true,
        stampRewardPartsAware: true,
        stampRewardExpectedDiscount: 1000,
        stampRewardExpectedTotal: 7000,
      },
      encargada,
    )

    expect(res.status).toBe(409)
    expect(res.body.code).toBe('ORDER_PRICE_CHANGED')
    expect(await prisma.order.count({ where: { venueId, externalId: llave } })).toBe(0)
  })

  it('B13. (r12 #1) extra respetado + «Pan del día» cambiado: 409 de 81 sin el extra; el segundo cobro manda $81 y los extras ⇒ 201', async () => {
    const grupo = (await prisma.modifierGroup.create({ data: { venueId, name: `Jarabe ${suffix}` } })).id
    const vainilla = (await prisma.modifier.create({ data: { groupId: grupo, name: 'Vainilla', price: D(1) } })).id
    const catalogAt = new Date().toISOString()
    await prisma.modifier.update({ where: { id: vainilla }, data: { price: D(11) } })
    const premio = await premioDe({ rewardType: 'FIXED_AMOUNT', rewardValue: 5, rewardLabel: '$5' })
    const pedido = (externalId: string, totalVisto?: number, panVisto = 5000) => ({
      staffId: cajeraId,
      customerId: clienteId,
      source: 'AVOQADO_ANDROID',
      orderType: 'TAKEOUT',
      externalId,
      items: [
        {
          productId: cafeId,
          quantity: 1,
          externalId: 'linea-cafe',
          modifierIds: [vainilla],
          displayedUnitPrice: 4500,
          catalogAt,
          displayedModifierPrices: { [vainilla]: 100 },
          ...(totalVisto !== undefined ? { displayedLineTotal: 4600 } : {}),
        },
        // r13: el pan también con su hora del catálogo, como lo manda ANDROID (sin ella, la caja no manda el total).
        {
          productId: panId,
          quantity: 1,
          externalId: 'linea-pan',
          discountId: panDelDia20,
          displayedUnitPrice: 6000,
          catalogAt,
          ...(totalVisto !== undefined ? { displayedLineTotal: panVisto } : {}),
        },
      ],
      stampRewardId: premio,
      stampRewardAware: true,
      stampRewardPartsAware: true,
      stampRewardExpectedDiscount: 500,
      ...(totalVisto !== undefined ? { stampRewardExpectedTotal: totalVisto } : {}),
    })

    // La caja vio café $45 + vainilla $1 + pan $60 − $10 − premio $5 = $91; en la base el pan ya va con −$20.
    const llave = cuid()
    const res = await crear(pedido(llave, 9100))
    expect(res.status).toBe(409)
    expect(res.body.details).toMatchObject({ amountDue: 81, stampReward: { applied: true, discount: 5 } })
    expect(res.body.details.priceChanges ?? []).toEqual([])
    await nadaSeCreo(llave, premio)

    // El carrito tomó el −$20 y conserva la vainilla en $1: enseña $81 (pan $40). v27: el segundo cobro manda eso, con lo que vio de sus extras.
    const otra = await crear(pedido(cuid(), 8100, 4000))
    expect(otra.status).toBe(201)
    expect(otra.body.order.stampReward).toMatchObject({ applied: true, discountAmount: 5 })
  })

  it('B14. (v34) la miel cuesta $1 y la caja enseñó $0.50, que nunca fue su precio ⇒ 409 de precio que nombra la miel, como `develop`', async () => {
    const grupo = (await prisma.modifierGroup.create({ data: { venueId, name: `Miel ${suffix}` } })).id
    const miel = (await prisma.modifier.create({ data: { groupId: grupo, name: 'Miel', price: D(1) } })).id
    const premio = await premioDe({ rewardType: 'FIXED_AMOUNT', rewardValue: 5, rewardLabel: '$5' })
    const llave = cuid()
    const res = await crear({
      staffId: cajeraId,
      customerId: clienteId,
      source: 'AVOQADO_ANDROID',
      orderType: 'TAKEOUT',
      externalId: llave,
      items: [
        {
          productId: cafeId,
          quantity: 1,
          externalId: 'linea-cafe',
          modifierIds: [miel],
          displayedUnitPrice: 4500,
          catalogAt: new Date().toISOString(),
          displayedModifierPrices: { [miel]: 50 },
        },
      ],
      stampRewardId: premio,
      stampRewardAware: true,
      stampRewardPartsAware: true,
      stampRewardExpectedDiscount: 500,
      // La caja vio café $45 + miel $0.50 − premio $5; el SERVIDOR no reconoce los $0.50 y cobra la miel en $1.
      stampRewardExpectedTotal: 4050,
    })

    // v34: el precio que no se reconoce se rechaza como en `develop`; la caja regresa este 409 al carrito con el precio nuevo del extra.
    expect(res.status).toBe(409)
    expect(res.body.code).toBe('ORDER_PRICE_CHANGED')
    expect(res.body.details.priceChanges).toEqual([
      expect.objectContaining({ externalId: 'linea-cafe', modifierId: miel, displayedUnitPriceCents: 50, unitPriceCents: 100 }),
    ])
    await nadaSeCreo(llave, premio)
  })

  /**
   * v16 (r17 #2): dos cambios que se compensan. La miel nunca costó $1 (cuesta $11: el café sube $10) y «Pan del día» ya descuenta $20
   * (el pan baja $10). La suma da lo mismo que vio el cliente ($91), pero «Por producto» repartiría distinto: cada renglón se compara.
   */
  const compensado = async (premio: string, externalId: string, miel: string, porRenglon: boolean) =>
    crear({
      staffId: cajeraId,
      customerId: clienteId,
      source: 'AVOQADO_ANDROID',
      orderType: 'TAKEOUT',
      externalId,
      items: [
        {
          productId: cafeId,
          quantity: 1,
          externalId: 'linea-cafe',
          modifierIds: [miel],
          displayedUnitPrice: 4500,
          catalogAt: new Date().toISOString(),
          displayedModifierPrices: { [miel]: 100 },
          ...(porRenglon ? { displayedLineTotal: 4600 } : {}),
        },
        {
          productId: panId,
          quantity: 1,
          externalId: 'linea-pan',
          discountId: panDelDia20,
          displayedUnitPrice: 6000,
          catalogAt: new Date().toISOString(),
          ...(porRenglon ? { displayedLineTotal: 5000 } : {}),
        },
      ],
      stampRewardId: premio,
      stampRewardAware: true,
      stampRewardPartsAware: true,
      stampRewardExpectedDiscount: 500,
      stampRewardExpectedTotal: 9100,
    })

  it('B15. (v34) dos cambios que se compensan con un extra que nunca costó lo visto ⇒ 409 de precio que nombra la miel, como `develop`', async () => {
    const grupo = (await prisma.modifierGroup.create({ data: { venueId, name: `Miel cara ${suffix}` } })).id
    const miel = (await prisma.modifier.create({ data: { groupId: grupo, name: 'Miel', price: D(11) } })).id
    const premio = await premioDe({ rewardType: 'FIXED_AMOUNT', rewardValue: 5, rewardLabel: '$5' })
    const llave = cuid()
    const res = await compensado(premio, llave, miel, true)

    expect(res.status).toBe(409)
    expect(res.body.code).toBe('ORDER_PRICE_CHANGED')
    expect(res.body.details.priceChanges).toEqual([
      expect.objectContaining({ externalId: 'linea-cafe', modifierId: miel, displayedUnitPriceCents: 100, unitPriceCents: 1100 }),
    ])
    await nadaSeCreo(llave, premio)
  })

  it('B15b. lo mismo sin lo de cada renglón (una caja de antes de la v16) ⇒ el mismo 409 de precio, como `develop`', async () => {
    const grupo = (await prisma.modifierGroup.create({ data: { venueId, name: `Miel cara b ${suffix}` } })).id
    const miel = (await prisma.modifier.create({ data: { groupId: grupo, name: 'Miel', price: D(11) } })).id
    const premio = await premioDe({ rewardType: 'FIXED_AMOUNT', rewardValue: 5, rewardLabel: '$5' })
    const res = await compensado(premio, cuid(), miel, false)

    expect(res.status).toBe(409)
    expect(res.body.code).toBe('ORDER_PRICE_CHANGED')
  })

  it('B15c. (código r1 #2) el descuento de dos renglones cambió y la suma cuadra, pero cada renglón no ⇒ 409 ORDER_TOTAL_CHANGED, nada nace', async () => {
    const encargada = (await prisma.staff.create({ data: { email: `encargada-r15c-${suffix}@staff.test`, firstName: 'Encargada', lastName: 'D7', active: true } }))
      .id
    const set = await prisma.permissionSet.create({
      data: { venueId, name: `D7 encargada r15c ${suffix}`, permissions: ['orders:create', 'discounts:apply', 'tpv-orders:discount'] },
    })
    await prisma.staffVenue.create({ data: { venueId, staffId: encargada, role: 'MANAGER', active: true, permissionSetId: set.id } })
    const diez = (await prisma.discount.create({ data: { venueId, name: `10 % r15c ${suffix}`, type: 'PERCENTAGE', value: D(10), scope: 'ITEM' } })).id
    const premio = await premioDe({ rewardType: 'FIXED_AMOUNT', rewardValue: 5, rewardLabel: '$5' })
    const llave = cuid()
    const catalogAt = new Date().toISOString()
    const res = await crear(
      {
        staffId: encargada,
        customerId: clienteId,
        source: 'AVOQADO_ANDROID',
        orderType: 'TAKEOUT',
        externalId: llave,
        items: [
          // Hoy: café $45 − 10 % = $40.50 y pan $60 − 10 % = $54.00 (suma $94.50). La caja vio $39.75 y $54.75: la misma suma.
          { productId: cafeId, quantity: 1, externalId: 'linea-cafe', discountId: diez, displayedUnitPrice: 4500, catalogAt, displayedLineTotal: 3975 },
          { productId: panId, quantity: 1, externalId: 'linea-pan', discountId: diez, displayedUnitPrice: 6000, catalogAt, displayedLineTotal: 5475 },
        ],
        stampRewardId: premio,
        stampRewardAware: true,
        stampRewardPartsAware: true,
        stampRewardExpectedDiscount: 500,
        stampRewardExpectedTotal: 8950,
      },
      encargada,
    )

    expect(res.status).toBe(409)
    expect(res.body.code).toBe('ORDER_TOTAL_CHANGED')
    expect(res.body.details).toMatchObject({ amountDue: 89.5, expectedTotal: 89.5 })
    await nadaSeCreo(llave, premio)
  })

  it('B16. (r18) por peso con ajuste y 10 %, dos piezas con dos extras y 10 %, «Otro importe» al 10 %: los centavos de la caja ⇒ 201 y cada neto guardado', async () => {
    // El ajuste de precio pide «Aplicar descuentos en TPV»: lo cobra una encargada.
    const encargada = (
      await prisma.staff.create({ data: { email: `encargada-${suffix}@staff.test`, firstName: 'Encargada', lastName: 'D7', active: true } })
    ).id
    const set = await prisma.permissionSet.create({
      data: { venueId, name: `D7 encargada ${suffix}`, permissions: ['orders:create', 'discounts:apply', 'tpv-orders:discount'] },
    })
    await prisma.staffVenue.create({ data: { venueId, staffId: encargada, role: 'MANAGER', active: true, permissionSetId: set.id } })
    const categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Granel', slug: `granel-${suffix}` } })).id
    const queso = (
      await prisma.product.create({
        data: { venueId, categoryId, sku: cuid(), name: 'Queso', type: 'REGULAR', price: D(100.05), soldByWeight: true },
      })
    ).id
    const grupo = (await prisma.modifierGroup.create({ data: { venueId, name: `Extras ${suffix}` } })).id
    const canela = (await prisma.modifier.create({ data: { groupId: grupo, name: 'Canela', price: D(1) } })).id
    const crema = (await prisma.modifier.create({ data: { groupId: grupo, name: 'Crema', price: D(1) } })).id
    const diezPorCiento = (await prisma.discount.create({ data: { venueId, name: `10 % ${suffix}`, type: 'PERCENTAGE', value: D(10), scope: 'ITEM' } }))
      .id
    const premio = await premioDe({ rewardType: 'FIXED_AMOUNT', rewardValue: 5, rewardLabel: '$5' })
    const catalogAt = new Date().toISOString()

    const res = await request(app)
      .post(`/api/v1/mobile/venues/${venueId}/orders`)
      .set({ 'x-test-actor': encargada })
      .send({
        staffId: encargada,
        customerId: clienteId,
        source: 'AVOQADO_ANDROID',
        orderType: 'TAKEOUT',
        externalId: cuid(),
        items: [
          // round(0.300 × 8,015) = 2,404 ¢ − 10 % (240) = 2,164 ¢.
          {
            productId: queso,
            quantity: 1,
            weightQuantity: 0.3,
            externalId: 'linea-queso',
            discountId: diezPorCiento,
            displayedUnitPrice: 10005,
            catalogAt,
            adjustedUnitPrice: 8015,
            displayedLineTotal: 2164,
          },
          // ($45 + $1 + $1) × 2 = 9,400 ¢ − 10 % (940) = 8,460 ¢.
          {
            productId: cafeId,
            quantity: 2,
            externalId: 'linea-cafe',
            modifierIds: [canela, crema],
            discountId: diezPorCiento,
            displayedUnitPrice: 4500,
            catalogAt,
            displayedModifierPrices: { [canela]: 100, [crema]: 100 },
            displayedLineTotal: 8460,
          },
          // $21.35 − 10 % (214, como las apps) = 1,921 ¢.
          { name: 'Otro importe', quantity: 1, unitPrice: 2135, externalId: 'linea-libre', discountId: diezPorCiento, displayedLineTotal: 1921 },
        ],
        stampRewardId: premio,
        stampRewardAware: true,
        stampRewardPartsAware: true,
        stampRewardExpectedDiscount: 500,
        stampRewardExpectedTotal: 2164 + 8460 + 1921 - 500,
      })

    expect(res.status).toBe(201)
    expect(res.body.order.stampReward).toMatchObject({ applied: true, discountAmount: 5 })
    const renglones = await prisma.orderItem.findMany({
      where: { orderId: res.body.order.id, externalId: { in: ['linea-queso', 'linea-cafe', 'linea-libre'] } },
      select: { externalId: true, total: true, discountAmount: true },
    })
    const neto = Object.fromEntries(renglones.map(r => [r.externalId, Math.round((Number(r.total) - Number(r.discountAmount)) * 100)]))
    expect(neto).toEqual({ 'linea-queso': 2164, 'linea-cafe': 8460, 'linea-libre': 1921 })
  })

})
