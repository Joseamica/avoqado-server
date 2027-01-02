/**
 * D27 (hz:2d85d6fc:D27) — HTTP + checkPermission + controlador/escritor + PostgreSQL REALES. Un descuento del catálogo puesto a UN PRODUCTO
 * en «Cobrar» pide `discounts:apply`, como el de toda la cuenta (D6):
 * - quien lo tiene no nota nada;
 * - quien no, lo pone con el código del gerente de ESE descuento, atado al carrito y al valor; la fila guarda quién autorizó;
 * - en línea y sin código válido la venta no nace; de la cola entra y queda marcada; una caja sin actualizar entra y queda marcada;
 * - lo que ofrece «¿Algo más?» no pide código.
 * El runner crea y destruye SU base.
 */
import cuid = require('cuid')
import express from 'express'
import type { ErrorRequestHandler } from 'express'
import request from 'supertest'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { createOrder } from '@/controllers/mobile/order.mobile.controller'
import { checkPermission } from '@/middlewares/checkPermission.middleware'
import { checkAprobacionDelDescuento, checkCortesiaPermissionIfPresent } from '@/middlewares/cortesiaPidePermiso.middleware'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
}))
jest.mock('@/services/mobile/avisoDeVentaSinRed', () => ({
  ...jest.requireActual('@/services/mobile/avisoDeVentaSinRed'),
  avisarVentaSinRed: jest.fn().mockResolvedValue(undefined),
}))

const target = new URL(process.env.TEST_DATABASE_URL ?? '')
const actual = new URL(process.env.DATABASE_URL ?? '')
if (
  process.env.USE_RENDER_DB === 'true' ||
  !['localhost', '127.0.0.1'].includes(target.hostname) ||
  !/^\/avoqado_[a-z0-9]+_test_/.test(target.pathname) ||
  target.hostname !== actual.hostname ||
  target.port !== actual.port ||
  target.pathname !== actual.pathname
) {
  throw new Error('D27 exige la MISMA base desechable local en TEST_DATABASE_URL y DATABASE_URL; nunca av-db-25 ni una QA existente.')
}

type Actor = 'cajera' | 'conPermiso'
const suffix = cuid()
const CARRITO = '0b8f2b0e-7c4d-4a55-9f5e-d27d27d27d27'
const personas: Record<Actor | 'gerente', { staffId: string; venueStaffId: string }> = {} as never
let organizationId: string
let venueId: string
let cremaId: string
let jabonId: string
let diezId: string // 10 % de un producto
let veinteId: string // $20 de un producto

beforeAll(async () => {
  const [db] = await prisma.$queryRaw<Array<{ name: string }>>`SELECT current_database() AS name`
  expect(db.name).toBe(decodeURIComponent(target.pathname.slice(1)))
  organizationId = (await prisma.organization.create({ data: { name: `D27 ${suffix}`, email: `${suffix}@org.test`, phone: '5555555555' } }))
    .id
  venueId = (await prisma.venue.create({ data: { organizationId, name: `D27 ${suffix}`, slug: suffix, type: 'SPA', seatCapExempt: true } }))
    .id
  await prisma.venueSettings.create({ data: { venueId, managerPinOverrideEnabled: true } })
  const permisos = {
    cajera: ['orders:create'],
    conPermiso: ['orders:create', 'discounts:apply'],
    gerente: ['orders:create', 'discounts:apply'],
  }
  for (const quien of ['cajera', 'conPermiso', 'gerente'] as const) {
    const staff = await prisma.staff.create({
      data: { email: `${quien}-${suffix}@d27.test`, firstName: quien, lastName: 'Sintética', active: true },
    })
    const set = await prisma.permissionSet.create({ data: { venueId, name: `D27 ${quien}`, permissions: permisos[quien] } })
    const membresia = await prisma.staffVenue.create({
      data: { venueId, staffId: staff.id, role: quien === 'gerente' ? 'MANAGER' : 'CASHIER', active: true, permissionSetId: set.id },
    })
    personas[quien] = { staffId: staff.id, venueStaffId: membresia.id }
  }
  const category = await prisma.menuCategory.create({ data: { venueId, name: 'Cremas', slug: suffix } })
  const producto = async (name: string, price: number) =>
    (await prisma.product.create({ data: { venueId, categoryId: category.id, sku: cuid(), name, type: 'REGULAR', price } })).id
  cremaId = await producto('Crema', 100)
  jabonId = await producto('Jabón', 50)
  const descuento = async (name: string, type: 'PERCENTAGE' | 'FIXED_AMOUNT', value: number) =>
    (await prisma.discount.create({ data: { venueId, name, type, value: new Prisma.Decimal(value), scope: 'ITEM' } })).id
  diezId = await descuento('10 % en productos', 'PERCENTAGE', 10)
  veinteId = await descuento('$20 menos', 'FIXED_AMOUNT', 20)
})

// No deleteMany: todos los registros pertenecen a la base que el runner destruye en finally.
afterAll(async () => {
  await prisma.$disconnect()
})

function api(actor: Actor) {
  const app = express()
  app.use(express.json())
  app.post(
    '/mobile/venues/:venueId/orders',
    (req, _res, next) => {
      req.authContext = { userId: personas[actor].staffId, orgId: organizationId, venueId, role: 'CASHIER' } as never
      next()
    },
    checkPermission('orders:create'),
    checkCortesiaPermissionIfPresent,
    checkAprobacionDelDescuento,
    createOrder,
  )
  const errors: ErrorRequestHandler = (error, _req, res, _next) => {
    res.status(error.statusCode ?? 500).json({ message: error.message, code: error.code })
  }
  app.use(errors)
  return app
}

/** El código que dio el gerente al tocar el descuento. */
async function codigo(discountId: string, valor: string, mas: { venta?: string; vence?: Date } = {}) {
  const token = cuid()
  await prisma.permissionOverride.create({
    data: {
      venueId,
      token,
      permission: 'discounts:apply',
      authorizedById: personas.gerente.venueStaffId,
      requestedById: personas.cajera.venueStaffId,
      operationKey: `descuento-venta:${discountId}:${mas.venta ?? CARRITO}:${valor}`,
      expiresAt: mas.vence ?? new Date(Date.now() + 7 * 86_400_000),
    },
  })
  return token
}
const renglon = (productId: string, discountId: string, autorizacionDelDescuento?: string) => ({
  productId,
  quantity: 1,
  externalId: cuid(),
  discountId,
  ...(autorizacionDelDescuento ? { autorizacionDelDescuento } : {}),
})

async function vender(actor: Actor, items: unknown[], mas: Record<string, unknown> = {}) {
  const externalId = cuid()
  const r = await request(api(actor))
    .post(`/mobile/venues/${venueId}/orders`)
    .send({
      staffId: personas[actor].staffId,
      externalId,
      source: 'AVOQADO_ANDROID',
      orderType: 'TAKEOUT',
      items,
      descuentoDeRenglonConPin: true,
      ventaDelDescuento: CARRITO,
      ...mas,
    })
  return { r, externalId, orderId: r.body?.order?.id as string }
}
const nacio = (externalId: string) => prisma.order.count({ where: { venueId, externalId } })
const gastado = async (token: string) => (await prisma.permissionOverride.findUniqueOrThrow({ where: { token } })).consumedRoute
const filas = async (orderId: string) =>
  (await prisma.orderDiscount.findMany({ where: { orderId }, orderBy: { amount: 'asc' } })).map(f => [
    f.name,
    Number(f.amount),
    f.appliedById,
    f.authorizedById,
  ])
const marcas = (orderId: string) =>
  prisma.activityLog.findMany({ where: { venueId, entityId: orderId, action: { startsWith: 'DESCUENTO_SIN_PERMISO' } } })

describe('D27 · el descuento de un producto en «Cobrar»', () => {
  it('S1: quien tiene «Aplicar descuentos» no nota nada: entra, sin código y sin marca', async () => {
    const { r, orderId } = await vender('conPermiso', [renglon(cremaId, diezId)])
    expect(r.status).toBe(201)
    expect(await filas(orderId)).toEqual([['10 % en productos', 10, personas.conPermiso.venueStaffId, null]])
    expect(await marcas(orderId)).toHaveLength(0)
  })

  it('S2: sin el permiso y sin código, la venta no nace y el aviso dice qué producto quitar', async () => {
    const { r, externalId } = await vender('cajera', [renglon(cremaId, diezId)])
    expect(r.status).toBe(403)
    expect(r.body).toMatchObject({ code: 'DESCUENTO_DE_CUENTA_SIN_AUTORIZACION' })
    expect(r.body.message).toContain('10 % en productos')
    expect(r.body.message).toMatch(/Quita .*producto.* vuelve a agregarlo/i)
    expect(await nacio(externalId)).toBe(0)
  })

  it('S3: con el código de ESE descuento entra; la fila dice quién lo pidió y quién lo autorizó, y el código queda gastado', async () => {
    const pin = await codigo(diezId, 'p100000')
    const { r, orderId } = await vender('cajera', [renglon(cremaId, diezId, pin)])
    expect(r.status).toBe(201)
    expect(r.body.order).toMatchObject({ discountAmount: 10, total: 90 })
    expect(await filas(orderId)).toEqual([['10 % en productos', 10, personas.cajera.venueStaffId, personas.gerente.venueStaffId]])
    expect(await gastado(pin)).toBe(`venta:${orderId}`)
    expect(await marcas(orderId)).toHaveLength(0)
  })

  it.each([
    ['de otro descuento', async () => codigo(veinteId, 'm2000')],
    ['de otro carrito', async () => codigo(diezId, 'p100000', { venta: 'otro-carrito-123' })],
    ['de otro valor', async () => codigo(diezId, 'p50000')],
    ['vencido', async () => codigo(diezId, 'p100000', { vence: new Date(Date.now() - 1000) })],
  ])('S4: un código %s no sirve, no se gasta y la venta no nace', async (_caso, pedir) => {
    const pin = await pedir()
    const { r, externalId } = await vender('cajera', [renglon(cremaId, diezId, pin)])
    expect(r.status).toBe(403)
    expect(await nacio(externalId)).toBe(0)
    expect(await gastado(pin)).toBeNull()
  })

  it('S4: un código ya usado en otra venta lo dice', async () => {
    const pin = await codigo(diezId, 'p100000')
    expect((await vender('cajera', [renglon(cremaId, diezId, pin)])).r.status).toBe(201)
    const { r, externalId } = await vender('cajera', [renglon(cremaId, diezId, pin)])
    expect(r.status).toBe(403)
    expect(r.body.message).toMatch(/ya se usó/)
    expect(await nacio(externalId)).toBe(0)
  })

  it('S4: la llave vieja, sin carrito ni valor, no sirve para un producto', async () => {
    const pin = await codigo(diezId, 'p100000')
    await prisma.permissionOverride.update({ where: { token: pin }, data: { operationKey: `descuento-cuenta:${diezId}` } })
    expect((await vender('cajera', [renglon(cremaId, diezId, pin)])).r.status).toBe(403)
  })

  it('S5: dos descuentos, cada uno con su código; si a uno le falta, no nace nada ni se gasta el otro', async () => {
    const [diez, veinte] = [await codigo(diezId, 'p100000'), await codigo(veinteId, 'm2000')]
    const falta = await vender('cajera', [renglon(cremaId, diezId, diez), renglon(jabonId, veinteId)])
    expect(falta.r.status).toBe(403)
    expect(falta.r.body.message).toContain('$20 menos')
    expect(await gastado(diez)).toBeNull()
    const { r, orderId } = await vender('cajera', [renglon(cremaId, diezId, diez), renglon(jabonId, veinteId, veinte)])
    expect(r.status).toBe(201)
    expect((await filas(orderId)).map(f => [f[1], f[3]])).toEqual([
      [10, personas.gerente.venueStaffId],
      [20, personas.gerente.venueStaffId],
    ])
  })

  it('S5: el mismo descuento en dos productos pide un código por producto; un renglón partido lleva el mismo', async () => {
    const uno = await codigo(diezId, 'p100000')
    const solo = await vender('cajera', [renglon(cremaId, diezId, uno), renglon(jabonId, diezId)])
    expect(solo.r.status).toBe(403)
    const partido = await vender('cajera', [renglon(cremaId, diezId, uno), renglon(cremaId, diezId, uno)])
    expect(partido.r.status).toBe(201)
  })

  it('S6: de la cola sin red nunca se rechaza: entra y queda marcada', async () => {
    const { r, orderId } = await vender('cajera', [renglon(cremaId, diezId)], { isOfflineReplay: true, createdAtLocal: Date.now() })
    expect(r.status).toBe(201)
    const [marca, ...mas] = await marcas(orderId)
    expect(mas).toHaveLength(0)
    expect(marca).toMatchObject({ action: 'DESCUENTO_SIN_PERMISO_SIN_RED', staffId: personas.cajera.staffId })
    expect(marca.data).toMatchObject({ orderId, discountId: diezId, nombre: '10 % en productos', amount: 10, autorizadoPor: null })
  })

  it('S6: de la cola con su código entra sin marca y con el gerente', async () => {
    const pin = await codigo(diezId, 'p100000')
    const { r, orderId } = await vender('cajera', [renglon(cremaId, diezId, pin)], { isOfflineReplay: true, createdAtLocal: Date.now() })
    expect(r.status).toBe(201)
    expect((await filas(orderId))[0][3]).toBe(personas.gerente.venueStaffId)
    expect(await marcas(orderId)).toHaveLength(0)
  })

  it('S7: una caja sin actualizar entra, pero queda marcada', async () => {
    const { r, orderId } = await vender('cajera', [renglon(cremaId, diezId)], { descuentoDeRenglonConPin: undefined })
    expect(r.status).toBe(201)
    expect((await marcas(orderId)).map(m => m.action)).toEqual(['DESCUENTO_SIN_PERMISO'])
  })

  it('S8: lo que se aceptó en «¿Algo más?» no pide código: la caja lo dice Y el negocio tiene esa sugerencia', async () => {
    const regla = await prisma.upsellRule.create({
      data: { venueId, suggestedProductId: jabonId, linkedDiscountId: diezId, origin: 'OWNER', status: 'ACTIVE', dedupeKey: suffix },
    })
    const sugerido = (productId: string) => ({ ...renglon(productId, diezId), descuentoSugerido: true })
    const aceptada = await vender('cajera', [sugerido(jabonId)])
    expect(aceptada.r.status).toBe(201)
    expect(await marcas(aceptada.orderId)).toHaveLength(0)
    // El mismo descuento, puesto a mano en el mismo producto, sí pide código (auditoría r1 #2).
    expect((await vender('cajera', [renglon(jabonId, diezId)])).r.status).toBe(403)
    // Una caja sin actualizar no sabe decirlo: con la sugerencia del negocio no se le marca nada.
    const vieja = await vender('cajera', [renglon(jabonId, diezId)], { descuentoDeRenglonConPin: undefined })
    expect([vieja.r.status, await marcas(vieja.orderId)]).toEqual([201, []])
    // Decirlo no basta: en otro producto, o con la sugerencia apagada, hace falta el código.
    expect((await vender('cajera', [sugerido(cremaId)])).r.status).toBe(403)
    await prisma.upsellRule.update({ where: { id: regla.id }, data: { status: 'INACTIVE' } })
    expect((await vender('cajera', [sugerido(jabonId)])).r.status).toBe(403)
    // Vendida sin red mientras estaba prendida y subida después: la cajera cumplió, no se le marca (auditoría del código r1 #2).
    const tarde = await vender('cajera', [sugerido(jabonId)], { isOfflineReplay: true, createdAtLocal: Date.now() })
    expect([tarde.r.status, await marcas(tarde.orderId)]).toEqual([201, []])
  })
})
