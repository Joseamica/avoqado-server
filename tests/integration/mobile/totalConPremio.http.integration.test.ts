/**
 * D7 (hz:ca384958:D7), opción B «revisar antes de crear» — por la ruta REAL de `/mobile` (`POST /orders`: validadores,
 * `checkPermission`, controlador y servicio) contra PostgreSQL REAL.
 *
 * El disparador: el SERVIDOR relee de la base el descuento de catálogo de cada renglón. Si el dueño lo cambió con la venta abierta, la
 * caja estimó otro total. Con `stampRewardExpectedTotal` (el total que vio el cliente, centavos, sin propina), el SERVIDOR canjea el
 * premio DENTRO de la transacción de crear y, si lo que falta cobrar no es igual al centavo, deshace todo y contesta 409
 * `ORDER_TOTAL_CHANGED` con los números nuevos. Sin el campo (las cajas de hoy) responde como siempre, con `stampReward.amountDue`.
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

const crear = (cuerpo: Record<string, unknown>) =>
  request(app).post(`/api/v1/mobile/venues/${venueId}/orders`).set({ 'x-test-actor': cajeraId }).send(cuerpo)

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

  it('B3. la caja vio lo mismo que calcula el SERVIDOR ($40) ⇒ 201, un canje, amountDue 40 y la propina en la fila', async () => {
    const premio = await cafeGratis()
    const res = await crear(venta(premio, panDelDia20, cuid(), 4500, 4000))

    expect(res.status).toBe(201)
    expect(res.body.order.stampReward).toMatchObject({ applied: true, discountAmount: 45, amountDue: 40 })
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
    expect(otra.body.order.stampReward).toMatchObject({ applied: true, amountDue: 40 })
  })

  it('B6. 201 y se repite la llave (se perdió la respuesta) ⇒ la misma venta, amountDue 40 y un solo canje', async () => {
    const premio = await cafeGratis()
    const llave = cuid()
    const primera = await crear(venta(premio, panDelDia20, llave, 4500, 4000))
    const segunda = await crear(venta(premio, panDelDia20, llave, 4500, 4000))

    expect(primera.status).toBe(201)
    expect(segunda.status).toBe(201)
    expect(segunda.body.order.id).toBe(primera.body.order.id)
    expect(segunda.body.order.stampReward).toMatchObject({ applied: true, amountDue: 40 })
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

describe('D7 · sin el campo (las cajas de hoy): responde como siempre, con lo que falta cobrar', () => {
  it('1. premio aplicado y el descuento del pan SUBIÓ a $20 en la base ⇒ amountDue 40 (la caja estimaba 50); total 40 y la propina en la fila', async () => {
    const premio = await cafeGratis()
    const res = await crear(venta(premio, panDelDia20, cuid()))

    expect(res.status).toBe(201)
    expect(res.body.order.stampReward).toMatchObject({ applied: true, discountAmount: 45, amountDue: 40 })
    // `total` tras el canje sale SIN propina: coincide aquí con lo que falta sólo porque no hay abonos. La propina vive en la fila.
    expect(Number(res.body.order.total)).toBe(40)
    const fila = await prisma.order.findUniqueOrThrow({ where: { id: res.body.order.id }, select: { tipAmount: true } })
    expect(Number(fila.tipAmount)).toBe(10)
  })

  it('2. premio NO aplicado (la caja esperaba $30, el SERVIDOR calcula $45) ⇒ amountDue 85 mientras total 95: por eso no se lee total', async () => {
    const premio = await cafeGratis()
    const res = await crear(venta(premio, panDelDia20, cuid(), 3000))

    expect(res.status).toBe(201)
    expect(res.body.order.stampReward).toMatchObject({ applied: false, code: 'STAMP_REWARD_AMOUNT_CHANGED', discount: 45, amountDue: 85 })
    expect(res.body.order.stampReward.reason).toContain('$45.00')
    expect(Number(res.body.order.total)).toBe(95)
  })

  it('3. caso MÁS: el descuento del pan BAJÓ a $5 en la base ⇒ amountDue 55', async () => {
    const premio = await cafeGratis()
    const res = await crear(venta(premio, panDelDia5, cuid()))

    expect(res.status).toBe(201)
    expect(res.body.order.stampReward).toMatchObject({ applied: true, discountAmount: 45, amountDue: 55 })
  })

  it('4 y 5. la misma llave otra vez ⇒ el mismo amountDue y un solo canje; con un abono de $0.50 (+$0.25 de propina) en medio ⇒ 39.5', async () => {
    const premio = await cafeGratis()
    const llave = cuid()
    const primera = await crear(venta(premio, panDelDia20, llave))
    expect(primera.status).toBe(201)

    const segunda = await crear(venta(premio, panDelDia20, llave))
    expect(segunda.status).toBe(201)
    expect(segunda.body.order.id).toBe(primera.body.order.id)
    expect(segunda.body.order.stampReward).toMatchObject({ applied: true, amountDue: 40 })
    // Un solo canje: el premio quedó ligado a UNA fila de descuento y la venta no se descontó dos veces.
    const canje = await prisma.stampReward.findUniqueOrThrow({ where: { id: premio }, select: { orderDiscountId: true } })
    expect(canje.orderDiscountId).not.toBeNull()
    const orden = await prisma.order.findUniqueOrThrow({ where: { id: primera.body.order.id }, select: { total: true } })
    expect(Number(orden.total)).toBe(40)

    // Un abono del panel entre el primer intento y el reintento: lo que falta lo resta (la propina del abono no).
    await prisma.payment.create({
      data: {
        venueId,
        orderId: primera.body.order.id,
        idempotencyKey: cuid(),
        type: 'REGULAR',
        status: 'COMPLETED',
        method: 'CASH',
        amount: 0.5,
        tipAmount: 0.25,
        feePercentage: 0,
        feeAmount: 0,
        netAmount: 0.5,
      },
    })
    const tercera = await crear(venta(premio, panDelDia20, llave))
    expect(tercera.status).toBe(201)
    expect(tercera.body.order.stampReward).toMatchObject({ applied: true, amountDue: 39.5 })
  })

  it('6. sin premio ⇒ la respuesta no trae stampReward', async () => {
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
  it('B8. (r5 #1) cuenta del 10 %: con $9.50 (sobre $95) ⇒ 409 30.50; el carrito recalcula $8.50 sobre $85 y el segundo cobro sale sin el total ⇒ 201 de 31.50', async () => {
    const premio = await cafeGratis()
    const llave = cuid()
    const res = await crear({ ...venta(premio, panDelDia20, llave, 4500, 4050), discount: 950 })

    expect(res.status).toBe(409)
    expect(res.body.code).toBe('ORDER_TOTAL_CHANGED')
    expect(res.body.details).toMatchObject({ amountDue: 30.5, expectedTotal: 40.5, stampReward: { applied: true, discount: 45 } })
    await nadaSeCreo(llave, premio)

    // Una sola revisión por venta: el segundo cobro sale como hoy, sin el total; la cuenta viaja como monto y el SERVIDOR usa el recalculado.
    const otra = await crear({ ...venta(premio, panDelDia20, cuid(), 4500), discount: 850 })
    expect(otra.status).toBe(201)
    expect(otra.body.order.stampReward).toMatchObject({ applied: true, discountAmount: 45, amountDue: 31.5 })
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
    expect(exacto.body.order.stampReward).toMatchObject({ applied: true, discountAmount: 5, amountDue: 85 })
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
    expect(res.body.order.stampReward).toMatchObject({ applied: true, discountAmount: 70, amountDue: 56 })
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
    expect(res.body.order.stampReward).toMatchObject({ applied: true, discountAmount: 5, amountDue: 40.5 })
    expect(res.body.order.priceChanges ?? []).toEqual([])
  })

  it('B13. (r12 #1) extra respetado + «Pan del día» cambiado: 409 de 81 sin el extra; el segundo cobro, sin el total y con los extras ⇒ 201 de 81', async () => {
    const grupo = (await prisma.modifierGroup.create({ data: { venueId, name: `Jarabe ${suffix}` } })).id
    const vainilla = (await prisma.modifier.create({ data: { groupId: grupo, name: 'Vainilla', price: D(1) } })).id
    const catalogAt = new Date().toISOString()
    await prisma.modifier.update({ where: { id: vainilla }, data: { price: D(11) } })
    const premio = await premioDe({ rewardType: 'FIXED_AMOUNT', rewardValue: 5, rewardLabel: '$5' })
    const pedido = (externalId: string, totalVisto?: number) => ({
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
        },
        // r13: el pan también con su hora del catálogo, como lo manda ANDROID (sin ella, la caja no manda el total).
        { productId: panId, quantity: 1, externalId: 'linea-pan', discountId: panDelDia20, displayedUnitPrice: 6000, catalogAt },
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

    // El carrito tomó el −$20 y conserva la vainilla en $1: enseña $81. El segundo cobro sale sin el total pero con lo que vio de sus extras.
    const otra = await crear(pedido(cuid()))
    expect(otra.status).toBe(201)
    expect(otra.body.order.stampReward).toMatchObject({ applied: true, discountAmount: 5, amountDue: 81 })
  })

  it('B14. (r16 #3) la miel cuesta $1 y la caja enseñó $0.50, que nunca fue su precio ⇒ 409 ORDER_TOTAL_CHANGED de 41 que nombra la miel (no el de precio)', async () => {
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

    // La venta revisada por su total no se rechaza por precio: el mismo 409 de total regresa al carrito con el precio nuevo del extra.
    expect(res.status).toBe(409)
    expect(res.body.code).toBe('ORDER_TOTAL_CHANGED')
    expect(res.body.details).toMatchObject({ amountDue: 41, stampReward: { applied: true, discount: 5 } })
    expect(res.body.details.priceChanges).toEqual([
      expect.objectContaining({ externalId: 'linea-cafe', modifierId: miel, displayedUnitPriceCents: 50, unitPriceCents: 100 }),
    ])
    await nadaSeCreo(llave, premio)
  })

})
