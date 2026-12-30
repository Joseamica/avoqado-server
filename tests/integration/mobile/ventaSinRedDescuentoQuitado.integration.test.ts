/**
 * 🔴 DINERO (hz:2eb4740a:D1): la cajera cobró en efectivo SIN INTERNET con un descuento del catálogo y, antes de que la venta subiera, el
 * dueño lo apagó, lo borró, dejó vencer o le cambió a qué aplica. El SERVIDOR contestaba 400 y la venta se quedaba en «Cobros sin
 * confirmar» con el dinero ya en el cajón. Ahora entra con lo que cobró la caja. Contra Postgres REAL y por HTTP, como la manda la caja.
 *
 * Correr (base desechable, nunca av-db-25):
 *   node scripts/run-with-launch-campaigns-test-db.cjs npx jest --selectProjects integration --runInBand \
 *     --runTestsByPath tests/integration/mobile/ventaSinRedDescuentoQuitado.integration.test.ts
 */
import { randomUUID } from 'crypto'
import type { NextFunction, Request, Response } from 'express'
import { Prisma, StaffRole } from '@prisma/client'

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
// La identidad del token: quién (`x-test-actor`) y, si es la terminal, su serial firmado (`x-test-serial`). Lo demás, real.
jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  authenticateTokenMiddleware: (req: Request, res: Response, next: NextFunction) => {
    const actorId = req.get('x-test-actor')
    if (!actorId) return res.status(401).json({ success: false, message: 'Autenticación requerida' })
    const serial = req.get('x-test-serial')
    Object.assign(req, {
      authContext: {
        userId: actorId,
        venueId: req.params.venueId,
        orgId: req.params.venueId,
        role: 'CASHIER',
        ...(serial ? { terminalSerialNumber: serial } : {}),
      },
    })
    next()
  },
}))
// La bitácora REAL (el setup de integración la simula para todas las suites): de ahí sale cómo era el descuento borrado.
jest.mock('@/services/dashboard/activity-log.service', () => jest.requireActual('@/services/dashboard/activity-log.service'))
jest.mock('@/middlewares/registerDevice.middleware', () => ({
  registerDeviceMiddleware: (_req: Request, _res: Response, next: NextFunction) => next(),
  capturarVenueDeLaRuta: (_req: Request, _res: Response, next: NextFunction) => next(),
}))

import prisma from '@/utils/prismaClient'
import { deleteDiscount } from '@/services/dashboard/discount.dashboard.service'
import { archivePromotion, deletePromotion, unarchivePromotion, updatePromotion } from '@/services/dashboard/promotion.dashboard.service'

const express = require('express') as typeof import('express')
const request = require('supertest') as typeof import('supertest')
const mobileRouter = (require('@/routes/mobile.routes') as typeof import('@/routes/mobile.routes')).default
const app = express()
app.use(express.json())
app.use('/api/v1/mobile', mobileRouter)
app.use((error: { statusCode?: number; message?: string; code?: string }, _req: Request, res: Response, _next: NextFunction) => {
  res.status(error.statusCode ?? 500).json({ success: false, message: error.message, code: error.code })
})

jest.setTimeout(90_000)
process.env.TOUCH_HEARTBEAT_ENABLED = 'false'

const database = new URL(process.env.TEST_DATABASE_URL ?? '')
if (!['localhost', '127.0.0.1'].includes(database.hostname) || !/^\/avoqado_[a-z0-9]+_test_/.test(database.pathname)) {
  throw new Error('Esta suite exige una base local DESECHABLE (avoqado_<tarea>_test_…), nunca av-db-25.')
}

const SERIAL = 'AVQD-2841548418'

async function negocio() {
  const s = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const organizationId = (
    await prisma.organization.create({ data: { name: `Quitado ${s}`, email: `quitado-${s}@example.com`, phone: '5555555555' } })
  ).id
  const venueId = (await prisma.venue.create({ data: { organizationId, name: `Quitado ${s}`, slug: `quitado-${s}`, seatCapExempt: true } }))
    .id
  await prisma.venueSettings.create({ data: { venueId, enableShifts: false, requirePinLogin: false } })
  const cajeraId = (
    await prisma.staff.create({ data: { email: `cajera-${s}@staff.test`, firstName: 'Cajera', lastName: 'QA', active: true } })
  ).id
  await prisma.staffVenue.create({ data: { venueId, staffId: cajeraId, role: StaffRole.MANAGER } })
  const categoryId = (await prisma.menuCategory.create({ data: { venueId, name: `Cat ${s}`, slug: `cat-${s}` } })).id
  const productId = (
    await prisma.product.create({
      data: { venueId, categoryId, sku: `SKU-${randomUUID()}`, name: `Café ${s}`, price: new Prisma.Decimal('21.35') },
    })
  ).id
  return {
    venueId,
    cajeraId,
    productId,
    android: { 'x-test-actor': cajeraId },
    terminal: { 'x-test-actor': cajeraId, 'x-test-serial': SERIAL },
  }
}
type Negocio = Awaited<ReturnType<typeof negocio>>

const descuento = (n: Negocio, extra: Partial<Prisma.DiscountUncheckedCreateInput> = {}) =>
  prisma.discount.create({
    data: { venueId: n.venueId, name: 'Vecinos', type: 'PERCENTAGE', value: 10, scope: 'ITEM', active: true, ...extra },
  })

/** La venta como la sube la cola del POS: 1 café de $21.35 con el 10 % en su renglón ($2.14 menos: cobró $19.21). */
const subir = (n: Negocio, extra: Record<string, unknown>, como: Record<string, string> = n.android) =>
  request(app)
    .post(`/api/v1/mobile/venues/${n.venueId}/orders`)
    .set(como)
    .send({
      staffId: n.cajeraId,
      orderType: 'TAKEOUT',
      source: 'AVOQADO_ANDROID',
      externalId: randomUUID(),
      isOfflineReplay: true,
      createdAtLocal: Date.now() - 60_000,
      subtotal: 2135,
      tip: 0,
      total: 1921,
      ...extra,
    })
const conDescuento = (n: Negocio, discountId: string) => ({ items: [{ productId: n.productId, quantity: 1, discountId }] })

const borrar = (n: Negocio, discountId: string) => deleteDiscount(n.venueId, discountId)
const filasDe = (orderId: string) =>
  prisma.orderDiscount.findMany({
    where: { orderId },
    select: { discountId: true, name: true, type: true, amount: true, appliedToItemIds: true },
  })

const aplicados = (orderId: string) =>
  prisma.activityLog.findMany({ where: { entityId: orderId, action: 'DISCOUNT_APPLIED' }, select: { staffId: true, data: true } })

describe('hz:2eb4740a:D1 · la venta sin internet entra aunque el dueño ya haya quitado su descuento', () => {
  it.each<[string, Partial<Prisma.DiscountUncheckedCreateInput>, string]>([
    ['lo apagó', { active: false }, 'apagado'],
    ['lo dejó vencer antes de la venta', { validUntil: new Date(Date.now() - 3_600_000) }, 'fuera de fecha'],
    ['le puso que empieza mañana', { validFrom: new Date(Date.now() + 86_400_000) }, 'fuera de fecha'],
    ['ya no aplica a ese producto', { targetItemIds: ['cotroproductoquenoeseste1'] }, 'ya no aplica'],
    ['lo hizo de toda la cuenta', { scope: 'ORDER' }, 'ya no aplica'],
    ['le subió la compra mínima', { minPurchaseAmount: 500 }, 'ya no aplica'],
  ])('%s: entra con lo que se cobró y queda dicho en la bitácora', async (_caso, cambio, estado) => {
    const n = await negocio()
    const d = await descuento(n)
    await prisma.discount.update({ where: { id: d.id }, data: cambio })

    const r = await subir(n, conDescuento(n, d.id))

    expect([r.status, r.body.message]).toEqual([201, undefined])
    expect(r.body.order).toMatchObject({ discountAmount: 2.14, total: 19.21 })
    expect((await filasDe(r.body.order.id)).map(f => [f.discountId, f.name, Number(f.amount)])).toEqual([[d.id, 'Vecinos', 2.14]])
    expect(await aplicados(r.body.order.id)).toEqual([
      { staffId: n.cajeraId, data: { discountId: d.id, name: 'Vecinos', sinRed: true, estado } },
    ])
  })

  it.each<[string, (n: Negocio, id: string) => Promise<unknown>]>([
    ['en el panel', borrar],
    [
      'en la tableta',
      async (n, id) => {
        const r = await request(app).delete(`/api/v1/mobile/venues/${n.venueId}/discounts/${id}`).set(n.android)
        expect(r.status).toBe(200)
      },
    ],
  ])('🔴 lo borró %s: entra con el mismo importe y el mismo nombre, sin liga, y queda dicho en la bitácora', async (_donde, quitar) => {
    const n = await negocio()
    const d = await descuento(n)
    await quitar(n, d.id)

    const r = await subir(n, conDescuento(n, d.id))

    expect([r.status, r.body.message]).toEqual([201, undefined])
    expect(r.body.order).toMatchObject({ discountAmount: 2.14, total: 19.21 })
    const [renglon] = await prisma.orderItem.findMany({ where: { orderId: r.body.order.id } })
    expect(renglon.appliedDiscountId).toBeNull()
    expect(Number(renglon.discountAmount)).toBe(2.14)
    const filas = await filasDe(r.body.order.id)
    expect(filas.map(f => ({ ...f, amount: Number(f.amount) }))).toEqual([
      { discountId: null, name: 'Vecinos', type: 'PERCENTAGE', amount: 2.14, appliedToItemIds: [renglon.id] },
    ])
    expect(await aplicados(r.body.order.id)).toEqual([
      { staffId: n.cajeraId, data: { discountId: d.id, name: 'Vecinos', sinRed: true, estado: 'borrado' } },
    ])
  })

  it('borrado con tope por venta: el importe respeta el tope que tenía', async () => {
    const n = await negocio()
    const d = await descuento(n, { value: 50, maxDiscountAmount: 5 })
    await borrar(n, d.id)
    const r = await subir(n, { ...conDescuento(n, d.id), total: 1635 })
    expect(r.body.order).toMatchObject({ discountAmount: 5, total: 16.35 })
  })

  it('la TERMINAL lo manda como descuento de la cuenta (`orderDiscountId`): apagado y borrado entran igual', async () => {
    const n = await negocio()
    for (const [estado, quitar] of [
      ['apagado', (id: string) => prisma.discount.update({ where: { id }, data: { active: false } })],
      ['ya no aplica', (id: string) => prisma.discount.update({ where: { id }, data: { minPurchaseAmount: 500 } })],
      ['borrado', (id: string) => borrar(n, id)],
    ] as const) {
      const d = await descuento(n, { scope: 'ORDER', value: 20 })
      await quitar(d.id)
      const r = await subir(
        n,
        {
          source: 'TPV',
          items: [{ productId: n.productId, quantity: 2 }],
          subtotal: 4270,
          discount: 0,
          total: 3416,
          orderDiscountId: d.id,
        },
        n.terminal,
      )
      expect([r.status, r.body.message]).toEqual([201, undefined])
      expect(r.body.order).toMatchObject({ discountAmount: 8.54, total: 34.16 })
      expect((await filasDe(r.body.order.id)).map(f => [f.name, Number(f.amount)])).toEqual([['Vecinos', 8.54]])
      // Una rebaja, UN registro (Codex r1 #5): el de la cuenta, que ya se escribía, dice además que entró sin red y cómo estaba.
      const rastro = await aplicados(r.body.order.id)
      expect(rastro).toHaveLength(1)
      expect(rastro[0]).toMatchObject({ staffId: n.cajeraId, data: { discountId: d.id, amount: 8.54, sinRed: true, estado } })
    }
  })

  it('«Pagar después» que se guardó en el aparato: la cuenta pendiente sube con el total que se le prometió al cliente', async () => {
    const n = await negocio()
    const d = await descuento(n, { active: false })
    const r = await subir(n, { ...conDescuento(n, d.id), payLater: true, paymentMethod: 'PAY_LATER', splitType: 'FULLPAYMENT' })
    expect([r.status, r.body.message]).toEqual([201, undefined])
    expect(await prisma.order.findUniqueOrThrow({ where: { id: r.body.order.id }, include: { payments: true } })).toMatchObject({
      paymentStatus: 'PENDING',
      total: new Prisma.Decimal('19.21'),
      payments: [],
    })
  })

  it('la bitácora nombra a la SESIÓN que cobró, no al vendedor elegido (Codex r1 #4)', async () => {
    const n = await negocio()
    const vendedor = await prisma.staff.create({
      data: { email: `vendedor-${randomUUID()}@staff.test`, firstName: 'Vendedor', lastName: 'QA', active: true },
    })
    await prisma.staffVenue.create({ data: { venueId: n.venueId, staffId: vendedor.id, role: StaffRole.CASHIER } })
    const d = await descuento(n, { active: false })
    const r = await subir(n, { ...conDescuento(n, d.id), staffId: vendedor.id })
    expect([r.status, r.body.message]).toEqual([201, undefined])
    expect((await aplicados(r.body.order.id)).map(a => a.staffId)).toEqual([n.cajeraId])
  })

  it('borrado que pedía aprobación, junto a uno de la cuenta: «sin aprobación» señala al borrado, no al de la cuenta (Codex r1 #4)', async () => {
    const n = await negocio()
    const d = await descuento(n, { requiresApproval: true })
    const deLaCuenta = await descuento(n, { name: 'Cuenta', scope: 'ORDER' })
    await borrar(n, d.id)
    const r = await subir(n, { ...conDescuento(n, d.id), discount: 100, total: 1821, descuentoDeCatalogoId: deLaCuenta.id })
    expect([r.status, r.body.message]).toEqual([201, undefined])
    const rastro = await prisma.activityLog.findMany({
      where: { entityId: r.body.order.id, action: 'DESCUENTO_SIN_APROBACION_SIN_RED' },
      select: { data: true },
    })
    expect(rastro.map(x => (x.data as { discountId: string }).discountId)).toEqual([d.id])
  })

  it('subirla dos veces (respuesta perdida) no la duplica', async () => {
    const n = await negocio()
    const d = await descuento(n)
    await borrar(n, d.id)
    const llave = randomUUID()
    const a = await subir(n, { ...conDescuento(n, d.id), externalId: llave })
    const b = await subir(n, { ...conDescuento(n, d.id), externalId: llave })
    expect(b.body.order.id).toBe(a.body.order.id)
    expect(await prisma.order.count({ where: { venueId: n.venueId } })).toBe(1)
    expect(await filasDe(a.body.order.id)).toHaveLength(1)
  })

  it('no cambia · CON internet se sigue rechazando: apagado, borrado o de otro producto', async () => {
    const n = await negocio()
    const apagado = await descuento(n, { active: false })
    const borrado = await descuento(n)
    await borrar(n, borrado.id)
    const deOtro = await descuento(n, { targetItemIds: ['cotroproductoquenoeseste1'] })
    for (const id of [apagado.id, borrado.id, deOtro.id]) {
      const r = await subir(n, { ...conDescuento(n, id), isOfflineReplay: false })
      expect(r.status).toBe(400)
    }
    expect(await prisma.order.count({ where: { venueId: n.venueId } })).toBe(0)
  })

  it('no cambia · un id inventado o de otro negocio se sigue rechazando, también desde la cola', async () => {
    const n = await negocio()
    const otro = await negocio()
    const ajeno = await descuento(otro)
    const ajenoBorrado = await descuento(otro)
    await borrar(otro, ajenoBorrado.id)
    for (const id of ['cinventado0000000000000001', ajeno.id, ajenoBorrado.id]) {
      expect((await subir(n, conDescuento(n, id))).status).toBe(400)
      expect((await subir(n, { items: [{ productId: n.productId, quantity: 1 }], orderDiscountId: id }, n.terminal)).status).toBe(400)
    }
    expect(await prisma.order.count({ where: { venueId: n.venueId } })).toBe(0)
  })
})

/**
 * 🔴 DINERO (hz:2790c379:D1): el 2×1 (o el combo) se cobró SIN INTERNET cuando estaba vigente y la venta subió después de que terminó. El
 * SERVIDOR lo juzgaba con la hora de la SUBIDA: lo guardaba a precio de lista y la venta quedaba debiendo lo que nadie debe.
 */
describe('hz:2790c379:D1 · el 2×1 cobrado sin internet se juzga con la hora de la VENTA', () => {
  const HORA = 3_600_000

  const dosPorUno = async (n: Negocio, extra: Partial<Prisma.PromotionUncheckedCreateInput> = {}) => {
    const promo = await prisma.promotion.create({
      data: {
        venueId: n.venueId,
        name: '2x1 en café',
        type: 'BUNDLE',
        pricingMode: 'PER_UNIT',
        status: 'PUBLISHED',
        ...extra,
        groups: { create: [{ name: 'Café', options: { create: [{ productId: n.productId, quantity: 2, chargedQuantity: 1 }] } }] },
      },
      include: { groups: { include: { options: true } } },
    })
    return { id: promo.id, groupId: promo.groups[0].id, optionId: promo.groups[0].options[0].id }
  }
  const conPromo = (p: { id: string; groupId: string; optionId: string }) => ({
    items: [
      {
        promotionRef: {
          promotionId: p.id,
          promotionInstanceId: randomUUID(),
          selections: [{ groupId: p.groupId, optionId: p.optionId }],
        },
      },
    ],
    total: 2135,
  })
  const comoQuedo = async (orderId: string) => {
    const o = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { promotions: true } })
    return { total: Number(o.total), porRevisar: o.promotions.map(p => p.needsReview) }
  }

  it('🔴 terminó entre la venta y la subida: entra en lo que se cobró y no queda por revisar', async () => {
    const n = await negocio()
    const p = await dosPorUno(n, { validUntil: new Date(Date.now() - HORA) })
    const r = await subir(n, { ...conPromo(p), createdAtLocal: Date.now() - 2 * HORA })
    expect([r.status, r.body.message]).toEqual([201, undefined])
    expect(await comoQuedo(r.body.order.id)).toEqual({ total: 21.35, porRevisar: [false] })
  })

  // La caja sin internet no sabe que ya terminó (la lista que baja no trae el horario), así que siempre cobra el precio de la promoción.
  it.each<[string, Partial<Prisma.PromotionUncheckedCreateInput>]>([
    ['ya había terminado cuando se vendió', { validUntil: new Date(Date.now() - 3 * HORA) }],
    ['el reloj del aparato va atrasado y parece que todavía no empezaba (Codex r1 #1)', { validFrom: new Date(Date.now() - HORA) }],
    ['se archivó antes de que existieran las versiones', { status: 'ARCHIVED' }],
  ])('🔴 %s: se respeta lo cobrado y queda por revisar', async (_caso, extra) => {
    const n = await negocio()
    const p = await dosPorUno(n, extra)
    const r = await subir(n, { ...conPromo(p), createdAtLocal: Date.now() - 2 * HORA })
    expect([r.status, r.body.message]).toEqual([201, undefined])
    expect(await comoQuedo(r.body.order.id)).toEqual({ total: 21.35, porRevisar: [true] })
  })

  it('no cambia · CON internet manda la llegada, aunque el aparato diga otra hora', async () => {
    const n = await negocio()
    const p = await dosPorUno(n, { validUntil: new Date(Date.now() - HORA) })
    const r = await subir(n, { ...conPromo(p), isOfflineReplay: false, createdAtLocal: Date.now() - 2 * HORA })
    expect([r.status, r.body.message]).toEqual([201, undefined])
    expect(await comoQuedo(r.body.order.id)).toEqual({ total: 42.7, porRevisar: [true] })
  })

  // El panel siempre manda la estructura completa: aunque sólo cambie el nombre, los grupos nacen con ids nuevos.
  const editar = (n: Negocio, id: string, cambio: Record<string, unknown> = {}) =>
    updatePromotion(n.venueId, id, {
      name: '2x1 en café',
      groups: [{ name: 'Café', options: [{ productId: n.productId, quantity: 2, chargedQuantity: 1 }] }],
      ...cambio,
    } as Parameters<typeof updatePromotion>[2])
  const aPrecioFijo = { pricingMode: 'FIXED_TOTAL', priceCents: 2135 } as const

  it.each<[string, (n: Negocio, id: string) => Promise<unknown>]>([
    ['le subió el precio', (n, id) => editar(n, id, { price: 40 })],
    ['sólo le cambió el nombre', (n, id) => editar(n, id, { name: 'Dos cafés' })],
    ['lo editó dos veces', async (n, id) => (await editar(n, id, { price: 30 }), editar(n, id, { price: 40 }))],
    ['lo archivó', (n, id) => archivePromotion(n.venueId, id)],
    ['lo editó y luego lo archivó', async (n, id) => (await editar(n, id, { price: 40 }), archivePromotion(n.venueId, id))],
  ])('🔴 después de cobrarlo, el dueño %s: entra en lo que se cobró y no queda por revisar', async (_caso, cambio) => {
    const n = await negocio()
    const p = await dosPorUno(n, aPrecioFijo)
    await cambio(n, p.id)
    const r = await subir(n, conPromo(p))
    expect([r.status, r.body.message]).toEqual([201, undefined])
    expect(await comoQuedo(r.body.order.id)).toEqual({ total: 21.35, porRevisar: [false] })
    const [vendida] = await prisma.orderPromotion.findMany({ where: { orderId: r.body.order.id } })
    expect(vendida.snapshotJson).toMatchObject({ name: '2x1 en café', priceCents: 2135 })
  })

  it('vendido DESPUÉS del cambio, con la lista vieja en la caja sin internet: se respeta lo cobrado y queda por revisar', async () => {
    const n = await negocio()
    for (const cambio of [(id: string) => editar(n, id, { price: 40 }), (id: string) => archivePromotion(n.venueId, id)]) {
      const p = await dosPorUno(n, aPrecioFijo)
      await cambio(p.id)
      const r = await subir(n, { ...conPromo(p), createdAtLocal: Date.now() })
      expect([r.status, r.body.message]).toEqual([201, undefined])
      expect(await comoQuedo(r.body.order.id)).toEqual({ total: 21.35, porRevisar: [true] })
    }
  })

  it('el que ya traía la lista nueva entra con lo nuevo', async () => {
    const n = await negocio()
    const p = await dosPorUno(n, aPrecioFijo)
    const nueva = await editar(n, p.id, { price: 40 })
    const elegido = { id: p.id, groupId: nueva.groups[0].id, optionId: nueva.groups[0].options[0].id }
    const r = await subir(n, { ...conPromo(elegido), total: 4000, createdAtLocal: Date.now() })
    expect([r.status, r.body.message]).toEqual([201, undefined])
    expect(await comoQuedo(r.body.order.id)).toEqual({ total: 40, porRevisar: [false] })
  })

  it('no cambia · CON internet: la opción vieja se rechaza y el archivado entra a precio de lista, por revisar', async () => {
    const n = await negocio()
    const editado = await dosPorUno(n, aPrecioFijo)
    await editar(n, editado.id, { price: 40 })
    expect((await subir(n, { ...conPromo(editado), isOfflineReplay: false })).status).toBe(400)
    const archivado = await dosPorUno(n, aPrecioFijo)
    await archivePromotion(n.venueId, archivado.id)
    const r = await subir(n, { ...conPromo(archivado), isOfflineReplay: false })
    expect(await comoQuedo(r.body.order.id)).toEqual({ total: 42.7, porRevisar: [true] })
  })

  /**
   * 🔴 DINERO (hz:afea9bc6:D8). CON internet: el combo ya estaba en la venta y, antes de cobrarla, terminó su hora o el dueño lo cambió. La
   * caja dice cuándo lo agregó (`promotionRef.addedAt`); si entonces valía, se cobra lo que vio el cliente. Regla general (founder, 28-dic).
   */
  describe('hz:afea9bc6:D8 · CON internet, lo que ya estaba en la venta conserva su precio', () => {
    const cobrar = (n: Negocio, p: Parameters<typeof conPromo>[0], addedAt: unknown) => {
      const venta = conPromo(p)
      Object.assign(venta.items[0].promotionRef, { addedAt })
      return subir(n, { ...venta, isOfflineReplay: false, createdAtLocal: Date.now() })
    }
    const hace = (ms: number) => new Date(Date.now() - ms).toISOString()

    it.each<[string, (n: Negocio) => ReturnType<typeof dosPorUno>]>([
      ['terminó su hora', n => dosPorUno(n, { validUntil: new Date(Date.now() - HORA) })],
      [
        'el dueño le subió el precio',
        async n => {
          const p = await dosPorUno(n, aPrecioFijo)
          await editar(n, p.id, { price: 40 })
          return p
        },
      ],
      [
        'el dueño lo hizo terminar antes',
        async n => {
          const p = await dosPorUno(n, aPrecioFijo)
          await editar(n, p.id, { price: 21.35, validUntil: new Date(Date.now() - 3 * HORA) })
          return p
        },
      ],
      [
        'el dueño lo archivó',
        async n => {
          const p = await dosPorUno(n, aPrecioFijo)
          await archivePromotion(n.venueId, p.id)
          return p
        },
      ],
    ])('🔴 %s con la venta ya armada: se cobra lo que vio el cliente y no queda por revisar', async (_caso, cambiar) => {
      const n = await negocio()
      const p = await cambiar(n)
      const r = await cobrar(n, p, hace(2 * HORA))
      expect([r.status, r.body.message]).toEqual([201, undefined])
      expect(await comoQuedo(r.body.order.id)).toEqual({ total: 21.35, porRevisar: [false] })
    })

    it('el reloj del aparato va atrasado y parece que todavía no empezaba, pero ahora sí vale: entra con su precio, como hoy', async () => {
      const n = await negocio()
      const p = await dosPorUno(n, { validFrom: new Date(Date.now() - HORA) })
      const r = await cobrar(n, p, hace(3 * HORA))
      expect(await comoQuedo(r.body.order.id)).toEqual({ total: 21.35, porRevisar: [false] })
    })

    // `null`, un texto o una hora de más de 72 h no dicen nada; una futura es un reloj adelantado: manda la llegada, como antes.
    it.each<[string, unknown]>([
      ['cuando se agregó ya había terminado', () => hace(HORA / 2)],
      ['se agregó hace más de 72 h', () => hace(73 * HORA)],
      ['la hora no se entiende', () => 'ayer'],
      ['la hora viene del futuro', () => new Date(Date.now() + HORA).toISOString()],
      ['no viene (una caja anterior)', () => undefined],
      ['no es texto', () => 1],
    ])('no cambia · %s: precio de lista y por revisar', async (_caso, addedAt) => {
      const n = await negocio()
      const p = await dosPorUno(n, { validUntil: new Date(Date.now() - HORA), validFrom: new Date(Date.now() - 100 * HORA) })
      const r = await cobrar(n, p, (addedAt as () => unknown)())
      expect([r.status, r.body.message]).toEqual([201, undefined])
      expect(await comoQuedo(r.body.order.id)).toEqual({ total: 42.7, porRevisar: [true] })
    })

    /**
     * La caja tenía la lista vieja: la misma regla que un producto suelto (founder, 17-oct: se cobra el precio que vio el cliente, si fue
     * real en las últimas 72 h). Queda por revisar para que el dueño lo sepa. Codex r1 #1 y #4.
     */
    it.each<[string, (n: Negocio, id: string) => Promise<unknown>]>([
      ['editado', (n, id) => editar(n, id, { price: 40 })],
      ['archivado', (n, id) => archivePromotion(n.venueId, id)],
      ['archivado y vuelto a publicar', async (n, id) => (await archivePromotion(n.venueId, id), await unarchivePromotion(n.venueId, id))],
    ])('🔴 se agregó DESPUÉS del cambio, con la lista vieja (%s): se cobra lo que enseñó la caja', async (caso, cambiar) => {
      const n = await negocio()
      const p = await dosPorUno(n, aPrecioFijo)
      await cambiar(n, p.id)
      if (caso.endsWith('publicar')) await prisma.promotion.update({ where: { id: p.id }, data: { status: 'PUBLISHED' } })
      const r = await cobrar(n, p, new Date().toISOString())
      expect([r.status, r.body.message]).toEqual([201, undefined])
      expect(await comoQuedo(r.body.order.id)).toEqual({ total: 21.35, porRevisar: [!caso.endsWith('publicar')] })
    })

    it.each<[string, (n: Negocio, id: string) => Promise<unknown>]>([
      ['editado', (n, id) => editar(n, id, { price: 40 })],
      ['archivado', (n, id) => archivePromotion(n.venueId, id)],
    ])(
      'la lista vieja de hace más de 72 h ya no acuerda nada (%s): precio de lista, y nunca se rechaza la venta',
      async (_caso, cambiar) => {
        const n = await negocio()
        const p = await dosPorUno(n, aPrecioFijo)
        await cambiar(n, p.id)
        await prisma.$executeRaw`UPDATE "Promotion" SET "versionesAnteriores" = jsonb_set("versionesAnteriores"::jsonb, '{0,hasta}', to_jsonb(${hace(73 * HORA)}::text)) WHERE id = ${p.id}`
        const r = await cobrar(n, p, new Date().toISOString())
        expect([r.status, r.body.message]).toEqual([201, undefined])
        expect(await comoQuedo(r.body.order.id)).toEqual({ total: 42.7, porRevisar: [true] })
      },
    )

    /** Codex r2 #1: la hora no acuerda nada, pero la versión vieja sí dice qué productos son. Antes: «Falta elegir una opción» con el dinero en la mano. */
    it.each<[string, () => string]>([
      ['un carrito guardado hace más de 72 h', () => hace(73 * HORA)],
      ['el reloj de la caja va adelantado', () => new Date(Date.now() + HORA).toISOString()],
    ])('🔴 %s y el dueño lo editó: precio de lista, y nunca se rechaza la venta', async (_caso, addedAt) => {
      const n = await negocio()
      const p = await dosPorUno(n, aPrecioFijo)
      await editar(n, p.id, { price: 40 })
      const r = await cobrar(n, p, addedAt())
      expect([r.status, r.body.message]).toEqual([201, undefined])
      expect(await comoQuedo(r.body.order.id)).toEqual({ total: 42.7, porRevisar: [true] })
    })

    /**
     * Codex r2 #2: la lista vieja enseña uno que en esas 72 h nunca se pudo vender (lo quitaron antes de que le tocara su día). `daysOfWeek`:
     * sólo hoy. Se quitó ayer; hoy coincide su día, pero la última vez que de verdad valió fue hace una semana.
     */
    it('🔴 la lista vieja enseña uno que no se pudo vender en las últimas 72 h: precio de lista', async () => {
      const n = await negocio()
      const hoy = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Mexico_City', weekday: 'short' }).format(new Date())
      const p = await dosPorUno(n, { ...aPrecioFijo, daysOfWeek: [['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(hoy)] })
      await archivePromotion(n.venueId, p.id)
      await prisma.$executeRaw`UPDATE "Promotion" SET "versionesAnteriores" = jsonb_set("versionesAnteriores"::jsonb, '{0,hasta}', to_jsonb(${hace(25 * HORA)}::text)) WHERE id = ${p.id}`
      const r = await cobrar(n, p, new Date().toISOString())
      expect([r.status, r.body.message]).toEqual([201, undefined])
      expect(await comoQuedo(r.body.order.id)).toEqual({ total: 42.7, porRevisar: [true] })
    })

    it('la lista vieja enseña uno de todos los días que se quitó ayer: ayer a esta hora sí valía, se cobra lo que enseñó', async () => {
      const n = await negocio()
      const p = await dosPorUno(n, aPrecioFijo)
      await archivePromotion(n.venueId, p.id)
      await prisma.$executeRaw`UPDATE "Promotion" SET "versionesAnteriores" = jsonb_set("versionesAnteriores"::jsonb, '{0,hasta}', to_jsonb(${hace(20 * HORA)}::text)) WHERE id = ${p.id}`
      const r = await cobrar(n, p, new Date().toISOString())
      expect(await comoQuedo(r.body.order.id)).toEqual({ total: 21.35, porRevisar: [true] })
    })

    it('🔴 fuera de su horario cuando se agregó, y luego archivado: que ese horario coincida hoy no lo revive (Codex r1 #2)', async () => {
      const n = await negocio()
      const p = await dosPorUno(n, { validFrom: new Date(Date.now() - HORA) })
      await archivePromotion(n.venueId, p.id)
      const r = await cobrar(n, p, hace(3 * HORA))
      expect([r.status, r.body.message]).toEqual([201, undefined])
      expect(await comoQuedo(r.body.order.id)).toEqual({ total: 42.7, porRevisar: [true] })
    })

    it('fuera de su horario cuando se agregó, archivado y vuelto a publicar: si hoy vale, entra con lo de hoy', async () => {
      const n = await negocio()
      const p = await dosPorUno(n, { validFrom: new Date(Date.now() - HORA) })
      await archivePromotion(n.venueId, p.id)
      await prisma.promotion.update({ where: { id: p.id }, data: { status: 'PUBLISHED' } })
      const r = await cobrar(n, p, hace(3 * HORA))
      expect(await comoQuedo(r.body.order.id)).toEqual({ total: 21.35, porRevisar: [false] })
    })
  })

  it('🔴 lo que ya se publicó no se borra, aunque no tenga ventas registradas: puede haber una sin subir (Codex r1 #6)', async () => {
    const n = await negocio()
    const p = await dosPorUno(n, aPrecioFijo)
    await archivePromotion(n.venueId, p.id)
    await unarchivePromotion(n.venueId, p.id)
    await expect(deletePromotion(n.venueId, p.id)).rejects.toThrow('archívala en vez de borrarla')
    const nuncaPublicada = await dosPorUno(n, { status: 'DRAFT' })
    await deletePromotion(n.venueId, nuncaPublicada.id)
    expect(await prisma.promotion.count({ where: { id: nuncaPublicada.id } })).toBe(0)
    const r = await subir(n, conPromo(p))
    expect(await comoQuedo(r.body.order.id)).toEqual({ total: 21.35, porRevisar: [false] })
  })

  it('🔴 otra persona la publica mientras se borra: no se borra (Codex r2 #7)', async () => {
    const n = await negocio()
    const p = await dosPorUno(n, { ...aPrecioFijo, status: 'DRAFT' })
    let borrado: Promise<unknown> | undefined
    await prisma.$transaction(async tx => {
      await tx.promotion.update({ where: { id: p.id }, data: { status: 'PUBLISHED' } })
      borrado = deletePromotion(n.venueId, p.id).then(
        () => 'borrada',
        (e: Error) => e.message,
      )
      await new Promise(listo => setTimeout(listo, 800))
    })
    expect(await borrado).toMatch(/archívala/)
    expect(await prisma.promotion.count({ where: { id: p.id } })).toBe(1)
  })

  it('🔴 el dueño está guardando justo cuando la venta sube: la venta lo espera y no mezcla dos versiones (Codex r1 #8)', async () => {
    const n = await negocio()
    const p = await dosPorUno(n, aPrecioFijo)
    let subida: ReturnType<typeof subir> | undefined
    let termino = false
    await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1 FROM "Promotion" WHERE "id" = ${p.id} FOR NO KEY UPDATE`
      subida = subir(n, conPromo(p))
      void Promise.resolve(subida).then(() => (termino = true))
      await new Promise(listo => setTimeout(listo, 1500))
      expect(termino).toBe(false)
    })
    const r = await subida!
    expect(await comoQuedo(r.body.order.id)).toEqual({ total: 21.35, porRevisar: [false] })
  })

  it('no cambia · una opción inventada se rechaza también desde la cola', async () => {
    const n = await negocio()
    const p = await dosPorUno(n, aPrecioFijo)
    await editar(n, p.id, { price: 40 })
    expect((await subir(n, conPromo({ ...p, optionId: 'cinventado0000000000000001' }))).status).toBe(400)
  })
})
