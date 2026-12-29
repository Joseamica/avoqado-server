/**
 * 🔴 DINERO (hz:2790c379:D8) · contra PostgreSQL: el vale de un área sale con el precio que enseñaba la tablet, y por eso lo cobra la caja.
 *
 * Sólo contra una base DESECHABLE (`avq-verify` la crea), nunca av-db-25.
 */
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import express, { type ErrorRequestHandler } from 'express'
import request from 'supertest'

import { generateAccessToken } from '@/jwt.service'
import mobileRoutes from '@/routes/mobile.routes'
import { StaffRole } from '@/security'
import prisma from '@/utils/prismaClient'
import { encenderIvaPorProducto } from '@tests/__helpers__/iva-por-producto'

jest.setTimeout(120_000)

const D = (n: number) => new Prisma.Decimal(n)
const sufijo = randomUUID().slice(0, 8)
const AREA = `visto-area-${sufijo}`
const EXTERNA = `visto-externa-${sufijo}`
const CAJA = `visto-caja-${sufijo}`
let organizationId: string
let venueId: string
let staffId: string
let categoryId: string

const app = express()
app.use(express.json())
app.use('/m', mobileRoutes)
const errores: ErrorRequestHandler = (e, _req, res, _next) => {
  res.status(e.statusCode ?? 500).json({ code: e.code, message: e.message, details: e.details })
}
app.use(errores)
const enviar = (aparato: string, ruta: string, cuerpo: object, llave = randomUUID()) =>
  request(app)
    .post(`/m/venues/${venueId}/${ruta}`)
    .set('Authorization', `Bearer ${generateAccessToken(staffId, organizationId, venueId, StaffRole.MANAGER)}`)
    .set('X-Device-Id', aparato)
    .set('Idempotency-Key', llave)
    .send(cuerpo)

const producto = async (precio: number, extra: object = {}) =>
  (
    await prisma.product.create({
      data: {
        venueId,
        categoryId,
        sku: randomUUID(),
        name: `Queso ${randomUUID().slice(0, 6)}`,
        price: D(precio),
        taxRate: D(0),
        ...extra,
      },
    })
  ).id
const ponerPrecio = (id: string, precio: number) => prisma.product.update({ where: { id }, data: { price: D(precio) } })
/** La hora de la lista que tiene la tablet: la de ahora, antes de que el dueño cambie nada. */
const listaDeAhora = async () => {
  const hora = new Date().toISOString()
  await new Promise(r => setTimeout(r, 20))
  return hora
}
const linea = (productId: string, extra: object = {}) => ({ clientLineId: randomUUID(), productId, quantity: '1', ...extra })
const emitir = (lines: object[], llave = randomUUID(), aparato = AREA) => enviar(aparato, 'area-tickets', { lines }, llave)
async function vale(lines: object[], llave = randomUUID(), aparato = AREA) {
  const r = await emitir(lines, llave, aparato)
  expect([r.status, r.body.error?.message]).toEqual([r.status === 200 ? 200 : 201, undefined])
  return r.body.data.ticket
}
async function cajaCon(codigo: string): Promise<string> {
  const sesion = await enviar(CAJA, 'area-ticket-checkouts', {})
  const id = sesion.body.data.checkout.id
  const r = await enviar(CAJA, `area-ticket-checkouts/${id}/tickets`, { code: codigo })
  expect(r.status).toBeLessThan(300)
  return id
}
const rastros = (entityId: string) =>
  prisma.activityLog.findMany({ where: { venueId, entityId, action: 'ORDER_PREVIOUS_PRICE_HONORED' }, take: 5 })

beforeAll(async () => {
  const nombre = `Precio visto en vales ${sufijo}`
  organizationId = (
    await prisma.organization.create({ data: { name: nombre, email: `visto-${sufijo}@example.test`, phone: '5500000000' } })
  ).id
  venueId = (await prisma.venue.create({ data: { organizationId, name: nombre, slug: `visto-${sufijo}`, seatCapExempt: true } })).id
  await encenderIvaPorProducto(venueId)
  staffId = (await prisma.staff.create({ data: { email: `visto-${sufijo}@staff.test`, firstName: 'Área', lastName: 'Caja' } })).id
  await prisma.staffVenue.create({ data: { staffId, venueId, role: StaffRole.MANAGER } })
  const area = await prisma.fulfillmentArea.create({ data: { venueId, name: 'Cremería', fulfillmentMode: 'HOLD_UNTIL_PAID' } })
  const externa = await prisma.fulfillmentArea.create({
    data: { venueId, name: 'Cafetería', fulfillmentMode: 'HOLD_UNTIL_PAID', settlementRoute: 'EXTERNAL' },
  })
  const aparato = { venueId, type: 'POS_ANDROID', status: 'ACTIVE' } as const
  await prisma.terminal.createMany({
    data: [
      { ...aparato, name: 'Cremería', deviceUid: AREA, fulfillmentAreaId: area.id, canIssueAreaTickets: true },
      { ...aparato, name: 'Cafetería', deviceUid: EXTERNA, fulfillmentAreaId: externa.id, canIssueAreaTickets: true },
      { ...aparato, name: 'Caja', deviceUid: CAJA, canCheckoutAreaTickets: true },
    ],
  })
  await prisma.venueAreaTicketSettings.create({ data: { venueId, enabled: true } })
  categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Quesos', slug: `quesos-${sufijo}` } })).id
})
afterAll(async () => {
  if (!venueId) return // sin negocio, un deleteMany sin filtro borraría tablas enteras
  await prisma.orderItem.deleteMany({ where: { order: { venueId } } })
  await prisma.areaTicketInventoryReservation.deleteMany({ where: { venueId } })
  await prisma.areaTicketExternalSettlement.deleteMany({ where: { venueId } })
  await prisma.areaTicket.deleteMany({ where: { venueId } })
  await prisma.areaTicketCheckoutSession.deleteMany({ where: { venueId } })
  await prisma.order.deleteMany({ where: { venueId } })
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.product.deleteMany({ where: { venueId } })
  await prisma.modifierGroup.deleteMany({ where: { venueId } })
  await prisma.menuCategory.deleteMany({ where: { venueId } })
  await prisma.terminal.deleteMany({ where: { venueId } })
  await prisma.fulfillmentArea.deleteMany({ where: { venueId } })
  await prisma.venueAreaTicketSettings.deleteMany({ where: { venueId } })
  await prisma.staffVenue.deleteMany({ where: { venueId } })
  await prisma.venue.delete({ where: { id: venueId } })
  await prisma.staff.delete({ where: { id: staffId } })
  await prisma.organization.delete({ where: { id: organizationId } })
})

describe('🔴 el vale sale con el precio que enseñaba la tablet del área', () => {
  it('subió de $50 a $60 mientras se armaba: el papel dice $50, la caja cobra $50 y queda el rastro', async () => {
    const queso = await producto(50)
    const catalogAt = await listaDeAhora()
    await ponerPrecio(queso, 60)
    const t = await vale([linea(queso, { quantity: '2', displayedUnitPrice: 5000, catalogAt })])
    expect([t.total, t.lines[0].unitPrice]).toEqual(['100.00', '50.00'])

    const [rastro] = await rastros(t.id)
    expect(rastro).toMatchObject({ entity: 'AreaTicket', staffId })
    expect((rastro.data as any).lineas).toEqual([
      expect.objectContaining({ productId: queso, cantidad: 2, precioRespetado: 50, precioActual: 60 }),
    ])

    const venta = await enviar(CAJA, `area-ticket-checkouts/${await cajaCon(t.code)}/materialize-order`, { normalItems: [] })
    expect(venta.body.data.checkout.order.total).toBe('100.00')
  })

  it('el extra que subió también sale al precio visto', async () => {
    const queso = await producto(50)
    const grupo = await prisma.modifierGroup.create({ data: { venueId, name: 'Extras' } })
    const extra = await prisma.modifier.create({ data: { groupId: grupo.id, name: 'Rebanado', price: D(5) } })
    const catalogAt = await listaDeAhora()
    await prisma.modifier.update({ where: { id: extra.id }, data: { price: D(9) } })
    const visto = { displayedUnitPrice: 5000, catalogAt, modifierIds: [extra.id], displayedModifierPrices: { [extra.id]: 500 } }
    const t = await vale([linea(queso, visto)])
    expect([t.total, t.lines[0].modifiersSnapshot[0].price]).toEqual(['55.00', '5.00'])
  })

  it('bajó de $50 a $40: el papel sale a $40, sin rechazar y sin rastro', async () => {
    const queso = await producto(50)
    const catalogAt = await listaDeAhora()
    await ponerPrecio(queso, 40)
    const t = await vale([linea(queso, { displayedUnitPrice: 5000, catalogAt })])
    expect(t.total).toBe('40.00')
    expect(await rastros(t.id)).toEqual([])
  })

  it('un precio que nunca tuvo, o una lista de hace más de 3 días: sale al de hoy, nunca se rechaza', async () => {
    const queso = await producto(60)
    const catalogAt = await listaDeAhora()
    expect((await vale([linea(queso, { displayedUnitPrice: 100, catalogAt })])).total).toBe('60.00')
    const vieja = new Date(Date.now() - 80 * 3_600_000).toISOString()
    expect((await vale([linea(queso, { displayedUnitPrice: 5000, catalogAt: vieja })])).total).toBe('60.00')
    // Una app que todavía no lo manda: como siempre.
    expect((await vale([linea(queso)])).total).toBe('60.00')
  })

  it('por kilo: 0.250 kg a los $200 que se vieron, aunque hoy sea a $240', async () => {
    const queso = await producto(200, { soldByWeight: true })
    const catalogAt = await listaDeAhora()
    await ponerPrecio(queso, 240)
    const t = await vale([linea(queso, { weightKg: '0.250', displayedUnitPrice: 20000, catalogAt })])
    expect([t.total, t.lines[0].unitPrice]).toEqual(['50.00', '200.00'])
  })

  it('la respuesta se perdió y el precio cambió otra vez: repetir devuelve el MISMO vale, con su precio', async () => {
    const queso = await producto(50)
    const catalogAt = await listaDeAhora()
    await ponerPrecio(queso, 60)
    const pedido = [linea(queso, { displayedUnitPrice: 5000, catalogAt })]
    const llave = randomUUID()
    const primero = await vale(pedido, llave)
    await ponerPrecio(queso, 70)
    // Un carrito armado otra vez trae la hora y el precio de su propia lista: la mercancía es la misma.
    const segundo = await vale([{ ...pedido[0], displayedUnitPrice: 6000, catalogAt: await listaDeAhora() }], llave)
    expect([segundo.id, segundo.total]).toEqual([primero.id, '50.00'])
    expect(await prisma.areaTicket.count({ where: { venueId, idempotencyKey: llave } })).toBe(1)
    expect(await rastros(primero.id)).toHaveLength(1)
  })

  it('el descuento con compra mínima no se pierde por respetar el precio más bajo: ni lo visto ni lo de hoy bajan del mínimo', async () => {
    const queso = await producto(50)
    const grupo = await prisma.modifierGroup.create({ data: { venueId, name: 'Extras' } })
    const extra = await prisma.modifier.create({ data: { groupId: grupo.id, name: 'Charola', price: D(15) } })
    const descuento = await prisma.discount.create({
      data: { venueId, name: 'Diez', type: 'PERCENTAGE', value: D(10), scope: 'ITEM', targetItemIds: [queso], minPurchaseAmount: D(60) },
    })
    const catalogAt = await listaDeAhora()
    // La tablet enseñó $50 + $15 = $65; hoy es $60 + $5 = $65; lo que se cobra es $50 + $5 = $55, menos 10 %.
    await ponerPrecio(queso, 60)
    await prisma.modifier.update({ where: { id: extra.id }, data: { price: D(5) } })
    const visto = { displayedUnitPrice: 5000, catalogAt, displayedModifierPrices: { [extra.id]: 1500 } }
    const t = await vale([linea(queso, { ...visto, modifierIds: [extra.id], discountId: descuento.id })])
    expect(t.total).toBe('49.50')
    // Si hoy no llega al mínimo, se rechaza como siempre.
    const solo = [linea(queso, { displayedUnitPrice: 5000, catalogAt, discountId: descuento.id })]
    expect((await emitir(solo)).status).toBe(201)
    await ponerPrecio(queso, 55)
    expect((await emitir(solo)).status).toBe(400)
  })

  it('la caja externa se queda como hoy: el papel es una referencia y cobra el otro sistema', async () => {
    const pan = await producto(50)
    const catalogAt = await listaDeAhora()
    await ponerPrecio(pan, 60)
    const t = await vale([linea(pan, { displayedUnitPrice: 5000, catalogAt })], randomUUID(), EXTERNA)
    expect(t.total).toBe('60.00')
  })
})
