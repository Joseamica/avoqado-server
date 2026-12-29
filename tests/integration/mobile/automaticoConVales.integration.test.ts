/**
 * 🔴 DINERO (hz:3d4be3d8:D3) · contra PostgreSQL: el producto suelto que se cobra junto a un vale conserva el descuento que la caja puso
 * solo (renglón, fila, total, uso y rastro), los renglones del vale nunca lo llevan, y el detalle de la cuenta dice de qué renglón es cada
 * descuento y si se puso solo.
 *
 * Sólo contra una base DESECHABLE (`avq-verify` la crea), nunca av-db-25.
 */
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import express, { type ErrorRequestHandler } from 'express'
import request from 'supertest'

import { generateAccessToken } from '@/jwt.service'
import mobileRoutes from '@/routes/mobile.routes'
import { firmarReglaDeCaja, type ReglaDeCaja, StaffRole } from '@/security'
import { AUTOMATICO, listarDescuentosAplicados } from '@/services/dashboard/descuentosAplicados.service'
import { applyDiscountToOrder } from '@/services/dashboard/discountEngine.service'
import { addTicketToCheckout, createAreaTicketCheckout, issueAreaTicket } from '@/services/mobile/areaTicketV7.mobile.service'
import * as automatico from '@/services/shared/decidirAutomatico'
import prisma from '@/utils/prismaClient'
import { encenderIvaPorProducto } from '@tests/__helpers__/iva-por-producto'

// El módulo real, con una espía para meter al dueño justo antes de que la venta toma sus descuentos.
jest.mock('@/services/shared/decidirAutomatico', () => {
  const real = jest.requireActual('@/services/shared/decidirAutomatico')
  return { ...real, desligarBorradosEnTx: jest.fn(real.desligarBorradosEnTx) }
})

jest.setTimeout(120_000)

const HACE_UNA_HORA = new Date(Date.now() - 3_600_000)
const D = (n: number) => new Prisma.Decimal(n)
const sufijo = randomUUID().slice(0, 8)
const AREA = `auto-area-${sufijo}`
const CAJA = `auto-caja-${sufijo}`
let organizationId: string
let venueId: string
let staffId: string
let staffVenueId: string
let jamon: string
let cafe: string
let pan: string
let d10: string
let descuento: { id: string }

const app = express()
app.use(express.json())
app.use('/m', mobileRoutes)
const errores: ErrorRequestHandler = (e, _req, res, _next) => {
  res.status(e.statusCode ?? 500).json({ code: e.code, message: e.message })
}
app.use(errores)
const conSesion = (r: request.Test) =>
  r.set('Authorization', `Bearer ${generateAccessToken(staffId, organizationId, venueId, StaffRole.MANAGER)}`).set('X-Device-Id', CAJA)

/** La regla de 20 % como bajó a la caja hace una hora, firmada. */
const firmada = (cambio: Partial<ReglaDeCaja> = {}, negocio = venueId) => ({
  firma: firmarReglaDeCaja(
    negocio,
    {
      id: descuento.id,
      name: 'Tardes',
      value: 20,
      validFrom: null,
      validUntil: null,
      daysOfWeek: [],
      timeFrom: null,
      timeUntil: null,
      ...cambio,
    },
    HACE_UNA_HORA,
  ),
  addedAt: new Date().toISOString(),
})
const suelto = (productId: string, autoDiscount: unknown = firmada(), extra: object = {}) => ({
  productId,
  quantity: 1,
  autoDiscount,
  ...extra,
})
const emitir = (linea: object = { discountId: d10 }) =>
  issueAreaTicket(venueId, {
    idempotencyKey: randomUUID(),
    deviceUid: AREA,
    staffId,
    performedBy: staffId,
    lines: [{ clientLineId: randomUUID(), productId: jamon, quantity: '1', ...linea }],
  })
/** Una venta de vales abierta en la caja, con un vale de $90 ($100 con 10 % dado en su área). */
async function cajaConVale() {
  const vale = await emitir()
  const { id } = await createAreaTicketCheckout(venueId, { idempotencyKey: randomUUID(), deviceUid: CAJA, staffId })
  await addTicketToCheckout(venueId, id, vale.code, { idempotencyKey: randomUUID(), deviceUid: CAJA, staffId })
  return id
}
/** Por la ruta real de la caja. */
const armar = (sesion: string, normalItems: object[], llave = randomUUID()) =>
  conSesion(request(app).post(`/m/venues/${venueId}/area-ticket-checkouts/${sesion}/materialize-order`))
    .set('Idempotency-Key', llave)
    .send({ source: 'AVOQADO_ANDROID', normalItems })
async function venta(normalItems: object[]) {
  const r = await armar(await cajaConVale(), normalItems)
  expect([r.status, r.body.error]).toEqual([200, null])
  return guardada(r.body.data.checkout.order.id)
}
const guardada = (id: string) =>
  prisma.order.findUniqueOrThrow({ where: { id }, include: { items: { orderBy: { createdAt: 'asc' } }, orderDiscounts: true } })
type Venta = Awaited<ReturnType<typeof guardada>>
const dinero = (o: Venta) => [o.subtotal, o.discountAmount, o.total, o.remainingBalance].map(Number)
const solas = (o: Venta) => o.orderDiscounts.filter(d => d.isAutomatic)
const delSuelto = (o: Venta) => o.items.filter(i => !i.areaTicketLineId)
const usos = async (id = descuento.id) => (await prisma.discount.findUnique({ where: { id } }))?.currentUses
const rastros = (orderId: string) =>
  prisma.activityLog.findMany({ where: { venueId, entityId: orderId, action: 'ORDER_AUTO_DISCOUNT_UNVERIFIED' }, take: 5 })
const motivos = async (orderId: string) => (await rastros(orderId)).map(r => (r.data as any).renglones.map((x: any) => x.motivo))
/** El detalle como lo lee la caja. */
async function detalle(orderId: string): Promise<any> {
  const r = await conSesion(request(app).get(`/m/venues/${venueId}/orders/${orderId}`))
  expect([r.status, r.body.message]).toEqual([200, undefined])
  return r.body.order
}

beforeAll(async () => {
  const nombre = `Automático con vales ${sufijo}`
  organizationId = (
    await prisma.organization.create({ data: { name: nombre, email: `auto-vales-${sufijo}@example.test`, phone: '5500000000' } })
  ).id
  venueId = (await prisma.venue.create({ data: { organizationId, name: nombre, slug: `auto-vales-${sufijo}`, seatCapExempt: true } })).id
  // Los productos van al 0 % de IVA: el recorrido no mide impuestos.
  await encenderIvaPorProducto(venueId)
  staffId = (await prisma.staff.create({ data: { email: `auto-vales-${sufijo}@staff.test`, firstName: 'Área', lastName: 'Caja' } })).id
  staffVenueId = (await prisma.staffVenue.create({ data: { staffId, venueId, role: StaffRole.MANAGER } })).id
  const area = await prisma.fulfillmentArea.create({ data: { venueId, name: 'Cremería', fulfillmentMode: 'HOLD_UNTIL_PAID' } })
  const aparato = { venueId, type: 'POS_ANDROID', status: 'ACTIVE' } as const
  await prisma.terminal.createMany({
    data: [
      { ...aparato, name: 'Cremería', deviceUid: AREA, fulfillmentAreaId: area.id, canIssueAreaTickets: true },
      { ...aparato, name: 'Caja', deviceUid: CAJA, canCheckoutAreaTickets: true },
    ],
  })
  await prisma.venueAreaTicketSettings.create({ data: { venueId, enabled: true } })
  const categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Abarrotes', slug: `abarrotes-${sufijo}` } })).id
  const producto = async (name: string, precio: number) =>
    (await prisma.product.create({ data: { venueId, categoryId, sku: randomUUID(), name, price: D(precio), taxRate: D(0) } })).id
  jamon = await producto('Jamón', 100)
  cafe = await producto('Café', 50)
  pan = await producto('Pan', 33.33)
  d10 = (await prisma.discount.create({ data: { venueId, name: '10 % producto', type: 'PERCENTAGE', value: D(10), scope: 'ITEM' } })).id
})
beforeEach(async () => {
  descuento = await prisma.discount.create({
    data: { venueId, name: 'Tardes', type: 'PERCENTAGE', value: D(20), scope: 'ITEM', autoApplyInPos: true },
    select: { id: true },
  })
})
afterAll(async () => {
  if (!venueId) return // sin negocio, un deleteMany sin filtro borraría tablas enteras
  await prisma.orderDiscount.deleteMany({ where: { order: { venueId } } })
  await prisma.orderItem.deleteMany({ where: { order: { venueId } } })
  await prisma.areaTicket.deleteMany({ where: { venueId } })
  await prisma.areaTicketCheckoutSession.deleteMany({ where: { venueId } })
  await prisma.order.deleteMany({ where: { venueId } })
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.discount.deleteMany({ where: { venueId } })
  await prisma.product.deleteMany({ where: { venueId } })
  await prisma.menuCategory.deleteMany({ where: { venueId } })
  await prisma.terminal.deleteMany({ where: { venueId } })
  await prisma.fulfillmentArea.deleteMany({ where: { venueId } })
  await prisma.venueAreaTicketSettings.deleteMany({ where: { venueId } })
  await prisma.staffVenue.deleteMany({ where: { venueId } })
  await prisma.venue.delete({ where: { id: venueId } })
  await prisma.staff.delete({ where: { id: staffId } })
  await prisma.organization.delete({ where: { id: organizationId } })
})

describe('🔴 un vale y un producto suelto con su descuento automático', () => {
  it('vale de $90 y café de $50 con 20 %: $130, su fila, un uso, y sale en «Descuentos»', async () => {
    const sinAutor = (r: Awaited<ReturnType<typeof listarDescuentosAplicados>>) => r.porMotivo.find(m => m.isAutomatic)?.amount ?? 0
    const reporte = await listarDescuentosAplicados(venueId)
    const antes = reporte.totales
    const o = await venta([suelto(cafe)])
    expect(dinero(o)).toEqual([150, 20, 130, 130])

    const [renglon] = delSuelto(o)
    expect(renglon).toMatchObject({ productId: cafe, appliedDiscountId: descuento.id })
    expect([renglon.total, renglon.discountAmount].map(Number)).toEqual([50, 10])
    expect(o.orderDiscounts).toHaveLength(2)
    expect(solas(o)).toHaveLength(1)
    expect(solas(o)[0]).toMatchObject({
      discountId: descuento.id,
      type: 'PERCENTAGE',
      name: 'Tardes',
      isAutomatic: true,
      isManual: false,
      isComp: false,
      appliedById: null,
      authorizedById: null,
      reason: null,
      appliedToItemIds: [renglon.id],
      reparto: { alcance: 'DIRIGIDO', espejo: true, deValeV7: true, renglones: { [renglon.id]: 1000 } },
    })
    expect([solas(o)[0].value, solas(o)[0].amount].map(Number)).toEqual([20, 10])
    // Lo del vale, como siempre: a nombre de quien lo emitió y sin contar uso.
    expect(o.orderDiscounts.find(d => !d.isAutomatic)).toMatchObject({ discountId: d10, isManual: true, appliedById: staffVenueId })
    expect([await usos(), await usos(d10)]).toEqual([1, 0])
    expect(await rastros(o.id)).toEqual([])

    const despues = await listarDescuentosAplicados(venueId)
    const { totales } = despues
    expect([totales.count - antes.count, totales.amount - antes.amount]).toEqual([2, 20])
    // El que la caja puso sola va aparte de los que alguien dio sin motivo, y con su propio filtro.
    expect(sinAutor(despues) - sinAutor(reporte)).toBe(10)
    const solos = await listarDescuentosAplicados(venueId, { reason: AUTOMATICO })
    expect(solos.rows.filter(f => f.orderId === o.id).map(f => [f.name, f.amount, f.isAutomatic, f.appliedBy])).toEqual([
      ['Tardes', 10, true, null],
    ])
  })

  it('dos renglones con la regla de hoy y uno con la de antes: dos filas que suman lo del renglón, un uso y un rastro', async () => {
    const o = await venta([suelto(cafe), suelto(pan), suelto(cafe, firmada({ value: 30, name: 'Tardes de antes' }))])
    // 100 del vale + 50 + 33.33 + 50; rebajas 10 + 10 + 6.67 + 15.
    expect(dinero(o)).toEqual([233.33, 41.67, 191.66, 191.66])
    const filas = solas(o).sort((a, b) => Number(a.value) - Number(b.value))
    expect(filas.map(f => [f.name, Number(f.value), Number(f.amount), f.appliedToItemIds.length])).toEqual([
      ['Tardes', 20, 16.67, 2],
      ['Tardes de antes', 30, 15, 1],
    ])
    for (const fila of filas) {
      const { renglones } = fila.reparto as { renglones: Record<string, number> }
      for (const [id, centavos] of Object.entries(renglones)) {
        expect(Number(o.items.find(i => i.id === id)!.discountAmount) * 100).toBeCloseTo(centavos, 6)
      }
      expect(Object.values(renglones).reduce((s, c) => s + c, 0)).toBe(Math.round(Number(fila.amount) * 100))
    }
    expect(await usos()).toBe(1)
    expect(await motivos(o.id)).toEqual([['DESCUENTO_CAMBIO']])
  })

  it('la misma llave dos veces a la vez, y otra vez después: una venta, sus filas y UN uso', async () => {
    const sesion = await cajaConVale()
    const llave = randomUUID()
    const items = [suelto(cafe)]
    const aLaVez = await Promise.all([armar(sesion, items, llave), armar(sesion, items, llave)])
    const despues = await armar(sesion, items, llave)
    const ids = [...aLaVez, despues].filter(r => r.status === 200).map(r => r.body.data.checkout.order.id)
    expect(new Set(ids).size).toBe(1)
    expect(despues.status).toBe(200)
    const o = await guardada(ids[0])
    expect(dinero(o)).toEqual([150, 20, 130, 130])
    expect(o.orderDiscounts).toHaveLength(2)
    expect(await usos()).toBe(1)
  })

  it('una firma de otro negocio: 400 sin escribir nada, y la misma venta entra al quitarla', async () => {
    const sesion = await cajaConVale()
    const ordenes = await prisma.order.count({ where: { venueId } })
    const r = await armar(sesion, [suelto(cafe, firmada({}, 'otro-negocio'))])
    expect([r.status, r.body.error]).toMatchObject([
      400,
      { code: 'AUTO_DISCOUNT_INVALIDO', message: 'Un descuento de esta venta no se pudo comprobar. Quítalo y vuelve a cobrar.' },
    ])
    expect(await prisma.order.count({ where: { venueId } })).toBe(ordenes)
    expect(await usos()).toBe(0)

    const bien = await armar(sesion, [suelto(cafe, undefined, { autoDiscount: undefined })])
    expect(bien.status).toBe(200)
    expect(dinero(await guardada(bien.body.data.checkout.order.id))).toEqual([150, 10, 140, 140])
  })

  it('el dueño lo borra entre que se decide y se guarda: entra con lo que vio el cliente, sin liga y con rastro', async () => {
    const real = jest.requireActual<typeof automatico>('@/services/shared/decidirAutomatico').desligarBorradosEnTx
    ;(automatico.desligarBorradosEnTx as jest.MockedFunction<typeof real>).mockImplementationOnce(async (...a) => {
      await prisma.discount.delete({ where: { id: descuento.id } })
      return real(...a)
    })
    const o = await venta([suelto(cafe)])
    expect(dinero(o)).toEqual([150, 20, 130, 130])
    expect(delSuelto(o)[0].appliedDiscountId).toBeNull()
    expect(solas(o)).toMatchObject([{ discountId: null, name: 'Tardes', isManual: false }])
    expect(await motivos(o.id)).toEqual([['DESCUENTO_BORRADO']])
  })
})

describe('emitir un vale ignora `autoDiscount`', () => {
  it('sale a precio completo y sin error, aunque la firma no sirva', async () => {
    for (const autoDiscount of [firmada(), firmada({}, 'otro-negocio'), 'x']) {
      expect(await emitir({ autoDiscount })).toMatchObject({ subtotal: '100.00', discountAmount: '0.00', total: '100.00' })
    }
    expect(await usos()).toBe(0)
  })
})

describe('🔴 el detalle de la cuenta dice de qué renglón es cada descuento y si se puso solo', () => {
  it('venta de Cobrar: el automático y el elegido a mano dicen su renglón; el de toda la cuenta, `null`', async () => {
    const r = await conSesion(request(app).post(`/m/venues/${venueId}/orders`)).send({
      staffId,
      source: 'AVOQADO_ANDROID',
      paymentMethod: 'CASH',
      externalId: randomUUID(),
      items: [suelto(cafe), { productId: pan, quantity: 1, discountId: d10 }],
    })
    expect([r.status, r.body.message]).toEqual([201, undefined])
    const orderId = r.body.order.id
    const deCuenta = await prisma.discount.create({
      data: { venueId, name: 'Cliente frecuente', type: 'FIXED_AMOUNT', value: D(1), scope: 'ORDER' },
    })
    await applyDiscountToOrder(orderId, deCuenta.id, staffVenueId, undefined, venueId)

    const o = await guardada(orderId)
    const renglon = (productId: string) => o.items.find(i => i.productId === productId)!.id
    const { discounts } = await detalle(orderId)
    expect(discounts).toHaveLength(3)
    expect(discounts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ discountId: descuento.id, name: 'Tardes', itemId: renglon(cafe), isAutomatic: true }),
        expect.objectContaining({ discountId: d10, itemId: renglon(pan), isAutomatic: false }),
        expect.objectContaining({ discountId: deCuenta.id, itemId: null, isAutomatic: false }),
      ]),
    )
  })

  it('venta de vales: dice cuál se puso solo; sus filas van congeladas y sin renglón', async () => {
    const o = await venta([suelto(cafe)])
    const { discounts } = await detalle(o.id)
    expect(discounts).toHaveLength(2)
    expect(discounts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ discountId: descuento.id, itemId: null, isAutomatic: true, congeladoPorVales: true }),
        expect.objectContaining({ discountId: d10, itemId: null, isAutomatic: false, congeladoPorVales: true }),
      ]),
    )
  })
})
