/**
 * 🔴 DINERO (D27, hz:2d85d6fc:D27) · rutas reales contra PostgreSQL: el descuento puesto a mano en un producto pide `discounts:apply`
 * también al emitir un vale de área y en lo suelto que se cobra junto a vales. Lo que el vale ya trae no se vuelve a juzgar al cobrarlo.
 *
 * Sólo contra una base DESECHABLE (`avq-verify` la crea), nunca av-db-25.
 */
import { randomUUID } from 'crypto'
import cuid = require('cuid')
import express, { type ErrorRequestHandler } from 'express'
import request from 'supertest'

import { generateAccessToken } from '@/jwt.service'
import mobileRoutes from '@/routes/mobile.routes'
import { StaffRole } from '@/security'
import { addTicketToCheckout, createAreaTicketCheckout } from '@/services/mobile/areaTicketV7.mobile.service'
import prisma from '@/utils/prismaClient'
import { encenderIvaPorProducto } from '@tests/__helpers__/iva-por-producto'

jest.setTimeout(120_000)

const sufijo = randomUUID().slice(0, 8)
const AREA = `d27-area-${sufijo}`
const CAJA = `d27-caja-${sufijo}`
const CARRITO = randomUUID()
type Actor = 'cajera' | 'gerente'
const quien = {} as Record<Actor, { staffId: string; membresia: string }>
let organizationId: string
let venueId: string
let crema: string
let diez: string

const app = express()
app.use(express.json())
app.use('/m', mobileRoutes)
const errores: ErrorRequestHandler = (e, _req, res, _next) => {
  res.status(e.statusCode ?? 500).json({ code: e.code, message: e.message })
}
app.use(errores)
const conSesion = (r: request.Test, actor: Actor, aparato: string) =>
  r
    .set('Authorization', `Bearer ${generateAccessToken(quien[actor].staffId, organizationId, venueId, StaffRole.CASHIER)}`)
    .set('X-Device-Id', aparato)
    .set('Idempotency-Key', randomUUID())

const codigo = async () => {
  const token = cuid()
  await prisma.permissionOverride.create({
    data: {
      venueId,
      token,
      permission: 'discounts:apply',
      authorizedById: quien.gerente.membresia,
      requestedById: quien.cajera.membresia,
      operationKey: `descuento-venta:${diez}:${CARRITO}:p100000`,
      expiresAt: new Date(Date.now() + 86_400_000),
    },
  })
  return token
}
const NUEVA = { descuentoDeRenglonConPin: true, ventaDelDescuento: CARRITO }
const emitir = (actor: Actor, linea: object, caja: object = NUEVA) =>
  conSesion(request(app).post(`/m/venues/${venueId}/area-tickets`), actor, AREA).send({
    ...caja,
    lines: [{ clientLineId: randomUUID(), productId: crema, quantity: '1', discountId: diez, ...linea }],
  })
/** Una venta de vales abierta en la caja con un vale que el GERENTE emitió con 10 %. */
async function cajaConVale() {
  const r = await emitir('gerente', {})
  expect(r.status).toBe(201)
  const { id } = await createAreaTicketCheckout(venueId, { idempotencyKey: randomUUID(), deviceUid: CAJA, staffId: quien.cajera.staffId })
  await addTicketToCheckout(venueId, id, r.body.data.ticket.code, {
    idempotencyKey: randomUUID(),
    deviceUid: CAJA,
    staffId: quien.cajera.staffId,
  })
  return id
}
const armar = async (actor: Actor, normalItems: object[], caja: object = NUEVA) =>
  conSesion(request(app).post(`/m/venues/${venueId}/area-ticket-checkouts/${await cajaConVale()}/materialize-order`), actor, CAJA).send({
    source: 'AVOQADO_ANDROID',
    normalItems,
    ...caja,
  })
const suelto = (extra: object = {}) => ({ productId: crema, quantity: 1, discountId: diez, ...extra })
const marcas = (entityId: string) =>
  prisma.activityLog.findMany({ where: { venueId, entityId, action: { startsWith: 'DESCUENTO_SIN_PERMISO' } } })

beforeAll(async () => {
  const nombre = `D27 vales ${sufijo}`
  organizationId = (await prisma.organization.create({ data: { name: nombre, email: `d27-${sufijo}@example.test`, phone: '5500000000' } }))
    .id
  venueId = (await prisma.venue.create({ data: { organizationId, name: nombre, slug: `d27-vales-${sufijo}`, seatCapExempt: true } })).id
  await encenderIvaPorProducto(venueId)
  const deCaja = ['orders:create', 'area-tickets:issue', 'area-tickets:checkout']
  const permisos = { cajera: deCaja, gerente: [...deCaja, 'discounts:apply'] }
  for (const actor of ['cajera', 'gerente'] as const) {
    const staff = await prisma.staff.create({ data: { email: `${actor}-${sufijo}@staff.test`, firstName: actor, lastName: 'D27' } })
    const set = await prisma.permissionSet.create({ data: { venueId, name: actor, permissions: permisos[actor] } })
    const m = await prisma.staffVenue.create({ data: { staffId: staff.id, venueId, role: StaffRole.CASHIER, permissionSetId: set.id } })
    quien[actor] = { staffId: staff.id, membresia: m.id }
  }
  const area = await prisma.fulfillmentArea.create({ data: { venueId, name: 'Cremas', fulfillmentMode: 'HOLD_UNTIL_PAID' } })
  const aparato = { venueId, type: 'POS_ANDROID', status: 'ACTIVE' } as const
  await prisma.terminal.createMany({
    data: [
      { ...aparato, name: 'Cremas', deviceUid: AREA, fulfillmentAreaId: area.id, canIssueAreaTickets: true },
      { ...aparato, name: 'Caja', deviceUid: CAJA, canCheckoutAreaTickets: true },
    ],
  })
  await prisma.venueAreaTicketSettings.create({ data: { venueId, enabled: true } })
  const categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Cremas', slug: `cremas-${sufijo}` } })).id
  crema = (await prisma.product.create({ data: { venueId, categoryId, sku: randomUUID(), name: 'Crema', price: 100, taxRate: 0 } })).id
  diez = (await prisma.discount.create({ data: { venueId, name: '10 % producto', type: 'PERCENTAGE', value: 10, scope: 'ITEM' } })).id
})

afterAll(async () => {
  await prisma.$disconnect()
})

describe('D27 · el descuento de un producto en un vale de área', () => {
  it('sin permiso ni código la caja nueva recibe el motivo y el vale no nace', async () => {
    const antes = await prisma.areaTicket.count({ where: { venueId } })
    const r = await emitir('cajera', {})
    expect(r.status).toBe(403)
    expect(JSON.stringify(r.body)).toContain('necesita la autorización de un gerente')
    expect(await prisma.areaTicket.count({ where: { venueId } })).toBe(antes)
  })

  it('con el código nace, y el renglón congela quién lo autorizó; con permiso propio, sin nadie', async () => {
    const autorizacionDelDescuento = await codigo()
    for (const [actor, linea, autoriza] of [
      ['cajera', { autorizacionDelDescuento }, quien.gerente.membresia],
      ['gerente', {}, null],
    ] as const) {
      const r = await emitir(actor, linea)
      expect(r.status).toBe(201)
      const linea1 = await prisma.areaTicketLine.findFirstOrThrow({ where: { areaTicketId: r.body.data.ticket.id } })
      expect([Number(linea1.discountAmount), linea1.discountAuthorizedById]).toEqual([10, autoriza])
      expect(await marcas(r.body.data.ticket.id)).toHaveLength(0)
    }
  })

  it('una caja sin actualizar lo emite igual y queda marcado', async () => {
    const r = await emitir('cajera', {}, {})
    expect(r.status).toBe(201)
    expect((await marcas(r.body.data.ticket.id)).map(m => m.action)).toEqual(['DESCUENTO_SIN_PERMISO'])
  })
})

describe('D27 · lo suelto que se cobra junto a vales', () => {
  it('lo que el vale ya trae no se vuelve a juzgar: la cajera sin permiso cobra el vale del gerente', async () => {
    const r = await armar('cajera', [{ productId: crema, quantity: 1 }])
    expect([r.status, r.body.error]).toEqual([200, null])
    expect(await marcas(r.body.data.checkout.order.id)).toHaveLength(0)
  })

  it('un suelto con descuento sin código no arma la venta; con código, sí, y su fila dice quién autorizó', async () => {
    const no = await armar('cajera', [suelto()])
    expect(no.status).toBe(403)
    expect(JSON.stringify(no.body)).toContain('necesita la autorización de un gerente')
    const r = await armar('cajera', [suelto({ autorizacionDelDescuento: await codigo() })])
    expect([r.status, r.body.error]).toEqual([200, null])
    const filas = await prisma.orderDiscount.findMany({ where: { orderId: r.body.data.checkout.order.id } })
    // La del vale la dio el GERENTE con su permiso (sin autorizador); la del suelto, la CAJERA con el código del gerente.
    expect(filas.map(f => [f.appliedById, f.authorizedById]).sort()).toEqual(
      [
        [quien.gerente.membresia, null],
        [quien.cajera.membresia, quien.gerente.membresia],
      ].sort(),
    )
  })

  it('una caja sin actualizar lo arma igual y queda marcado', async () => {
    const r = await armar('cajera', [suelto()], {})
    expect(r.status).toBe(200)
    expect((await marcas(r.body.data.checkout.order.id)).map(m => [m.action, (m.data as any).amount])).toEqual([
      ['DESCUENTO_SIN_PERMISO', 10],
    ])
  })
})
