/**
 * 🔴 DINERO (hz:2eb4740a:D14) · contra PostgreSQL y por las puertas reales: al elegir, cambiar o quitar al cliente de una mesa, lo YA enviado
 * se vuelve a decidir con la hora a la que se agregó. En cada paso (`cuadra`): Σ filas = descuento de la cuenta, el total sale de ahí, cada
 * producto trae lo que dice su fila y cada descuento lleva un uso por fila.
 *
 * Los descuentos de grupo se crean directo en la base: el panel todavía no los deja prender (`AUTO_POS_NO_APLICA`).
 * Sólo contra una base DESECHABLE (`avq-verify` la crea), nunca av-db-25.
 */
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import express, { type ErrorRequestHandler } from 'express'
import request from 'supertest'

import { generateAccessToken } from '@/jwt.service'
import { runWithContext } from '@/observability/executionContext'
import mobileRoutes from '@/routes/mobile.routes'
import tpvRoutes from '@/routes/tpv.routes'
import { firmarReglaDeCaja, generateAccessToken as tokenDeLaTerminal, StaffRole } from '@/security'
import { applyDiscountToOrder } from '@/services/dashboard/discountEngine.service'
import { updateOrder } from '@/services/dashboard/order.dashboard.service'
import {
  applyOrderDiscount,
  attachCustomerToOrder,
  payCashOrder,
  removeOrderDiscount,
  splitOrderItems,
} from '@/services/mobile/order.mobile.service'
import { applyServiceCharge } from '@/services/mobile/service-charge.mobile.service'
import { processIntents } from '@/services/mobile/sync.mobile.service'
import { applyDiscount, compItems } from '@/services/tpv/order.tpv.service'
import { assignTable } from '@/services/tpv/table.tpv.service'
import prisma from '@/utils/prismaClient'
import { cruzar } from '@tests/__helpers__/candadosDePostgres'
import { recalcular } from '@tests/__helpers__/mesaSeparada'
import { crearNegocioDePrueba, limpiarNegocioDePrueba } from '../giftCards/sembrarTarjetasDeRegalo'

const difundir = jest.fn()
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: {
    getBroadcastingService: () => ({ broadcastToVenue: (...a: unknown[]) => difundir(...a) }),
    broadcastToVenue: jest.fn(),
    broadcastToUser: jest.fn(),
  },
}))
jest.setTimeout(120_000)

const D = (n: number) => new Prisma.Decimal(n)
let organizationId: string
let venueId: string
let staffId: string
let categoryId: string
let grupoA: string
let grupoB: string
let lupita: string // de «A», como Rosa
let rosa: string
let beto: string // de «B»
let caro: string // sin grupo
let a30: string
let seq = 0

const caja = express()
caja.use(express.json())
caja.use((_req, _res, next) => runWithContext({ correlationId: randomUUID(), source: 'http', entrypoint: 'prueba' }, () => next()))
caja.use('/m', mobileRoutes)
caja.use('/t', tpvRoutes)
const errores: ErrorRequestHandler = (e, _req, res, _next) => {
  res.status(e.statusCode ?? 500).json({ code: e.code, message: e.message })
}
caja.use(errores)

const descuento = async (name: string, value: number, cambio: object = {}) =>
  (
    await prisma.discount.create({
      data: { venueId, name, type: 'PERCENTAGE', value: D(value), scope: 'ITEM', autoApplyInPos: true, isStackable: true, ...cambio },
    })
  ).id
const deGrupo = (customerGroupId: string, name: string, value: number, cambio: object = {}) =>
  descuento(name, value, { customerGroupId, ...cambio })
const enPesos = { type: 'FIXED_AMOUNT' as const }
const producto = async (price = 50, cambio: object = {}) =>
  (await prisma.product.create({ data: { venueId, categoryId, sku: randomUUID(), name: 'Café', price: D(price), ...cambio } })).id
const cliente = async (firstName: string, customerGroupId?: string) =>
  (await prisma.customer.create({ data: { venueId, firstName, customerGroupId } })).id
const grupo = async (name: string) => (await prisma.customerGroup.create({ data: { venueId, name } })).id

async function mesa(): Promise<string> {
  const { id } = await prisma.table.create({ data: { venueId, number: randomUUID(), capacity: 8, qrCode: randomUUID() } })
  return (await assignTable(venueId, id, staffId, 2)).order.id
}
const guardada = (id: string) =>
  prisma.order.findUniqueOrThrow({
    where: { id },
    include: { items: { orderBy: [{ createdAt: 'asc' }, { sequence: 'asc' }] }, orderDiscounts: { orderBy: { createdAt: 'asc' } } },
  })
const dinero = (o: Awaited<ReturnType<typeof guardada>>) => [o.subtotal, o.discountAmount, o.total].map(Number)

/** Lo que tiene que cuadrar pase lo que pase. Regresa [subtotal, descuento, total] y el descuento que trae cada producto. */
async function cuadra(orderId: string) {
  const o = await guardada(orderId)
  const cents = (n: unknown) => Math.round(Number(n) * 100)
  expect(o.orderDiscounts.reduce((s, f) => s + cents(f.amount), 0)).toBe(cents(o.discountAmount))
  const aparte = o.contratoDePrecio === 'IVA_APARTE' ? cents(o.taxAmount) : 0
  expect(cents(o.total)).toBe(cents(o.subtotal) - cents(o.discountAmount) + cents(o.serviceChargeAmount) + aparte)
  // Y ninguno guarda más de lo que reparte: así la cuenta se puede separar y facturar.
  for (const { name, amount, reparto } of o.orderDiscounts) {
    const partes = Object.values((reparto as any)?.renglones ?? {}) as number[]
    expect([name, partes.reduce((s, c) => s + c, 0)]).toEqual([name, cents(amount)])
  }
  for (const i of o.items) {
    const suyas = o.orderDiscounts.filter(f => (f.reparto as any)?.espejo && !f.isComp && (f.reparto as any).renglones[i.id])
    expect([i.id, cents(i.discountAmount)]).toEqual([i.id, suyas.reduce((s, f) => s + cents(f.amount), 0)])
  }
  const deHoy = await prisma.discount.findMany({ where: { venueId }, select: { id: true, name: true, currentUses: true }, take: 500 })
  const filas = await prisma.orderDiscount.groupBy({ by: ['discountId'], where: { order: { venueId }, usoContado: true }, _count: true })
  const suyas = new Map(filas.map(f => [f.discountId, f._count]))
  expect(deHoy.filter(d => d.currentUses !== (suyas.get(d.id) ?? 0))).toEqual([])
  return dinero(o)
}
const descuentosDe = async (orderId: string) =>
  (await guardada(orderId)).orderDiscounts.map(f => [f.name, Number(f.amount)] as const).sort((x, y) => (x.join() < y.join() ? -1 : 1))

const sesion = (role: StaffRole = StaffRole.MANAGER) => `Bearer ${generateAccessToken(staffId, organizationId, venueId, role)}`
/** La ronda, por la ruta real de la tableta. Sin descuento: la caja no puso ninguno. */
async function enviar(orderId: string, items: object[]) {
  const { version } = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { version: true } })
  const r = await request(caja)
    .post(`/m/venues/${venueId}/orders/${orderId}/items`)
    .set('Authorization', sesion())
    .send({ items: items.map(i => ({ quantity: 1, ...i })), version })
  expect([r.status, r.body.message]).toEqual([200, `Added ${items.length} item(s) to order`])
  return guardada(orderId)
}
const cuentaCon = async (...items: object[]) => (await enviar(await mesa(), items)).id
const delGrupoA = (porcentaje: number) => ({ customerGroupId: grupoA, requiere: ['GRUPO'], porcentaje })
/** Lo que la caja puso sola, firmado como bajó en el catálogo. */
const puesto = (id: string, name: string, rebaja: { value: number } | ReturnType<typeof delGrupoA>, vendida: Date) => ({
  autoDiscount: {
    firma: firmarReglaDeCaja(
      venueId,
      { id, name, ...rebaja, validFrom: null, validUntil: null, daysOfWeek: [], timeFrom: null, timeUntil: null } as any,
      new Date(vendida.getTime() - 3_600_000),
    ),
    addedAt: vendida.toISOString(),
  },
  addedAt: vendida.toISOString(),
})

/** «Cambiar cliente» por la ruta de la tableta. '' = quitarlo. */
async function details(orderId: string, customerId: string, extra: object = {}) {
  const r = await request(caja)
    .post(`/m/venues/${venueId}/orders/${orderId}/details`)
    .set('Authorization', sesion())
    .send({ customerId, ...extra })
  expect([r.status, r.body.message]).toEqual([200, undefined])
  return r.body.data
}
const encolar = async (orderId: string, type: string, payload: object) => {
  const intent = { id: randomUUID(), seq: ++seq, type, payload: { orderId, ...payload }, createdAtLocal: Date.now() - 60_000 }
  const subir = async () =>
    (await processIntents({ venueId, staffId, deviceId: 'tablet', intents: [intent] as any, authorizeIntent: () => true }))[0]
  // La cuenta cambió mientras subía: la caja la vuelve a mandar, igual.
  const ack = await subir().then(a => (a.status === 'RETRY' ? subir() : a))
  expect([ack.status, ack.message]).toEqual(['ACKED', undefined])
}
/** «Descuentos» de la terminal: uno del catálogo a toda la cuenta, también el de una categoría. */
const aLaCuenta = async (orderId: string, discountId: string) => {
  const { id } = await prisma.staffVenue.findFirstOrThrow({ where: { venueId, staffId } })
  expect(await applyDiscountToOrder(orderId, discountId, id, undefined, venueId, true)).toMatchObject({ success: true })
  // El motor de la terminal cuenta su uso aparte (`usoContado` = false): fuera de lo que mira `cuadra`.
  await prisma.discount.update({ where: { id: discountId }, data: { currentUses: { decrement: 1 } } })
}
const abonar = (orderId: string, amount: number) =>
  payCashOrder(venueId, orderId, { amount: amount * 100, tip: 0, staffId, idempotencyKey: randomUUID() })
const terminalCobrando = (orderId: string) =>
  prisma.terminalPaymentRequest.create({
    data: {
      ...{ requestId: randomUUID(), venueId, terminalId: randomUUID(), orderId, amountCents: 10000, status: 'PENDING' },
      ...{ expiresAt: new Date(Date.now() + 60_000), deliveryProvenance: { deliveries: [] } },
    },
  })
const bitacora = (orderId: string) =>
  prisma.activityLog.findMany({
    where: { venueId, entityId: orderId, action: 'ORDER_GROUP_DISCOUNT_MOVED' },
    orderBy: { createdAt: 'asc' },
    take: 9,
  })

beforeAll(async () => {
  ;({ organizationId, venueId, staffId } = await crearNegocioDePrueba('grupo-mesas'))
  await prisma.venue.update({
    where: { id: venueId },
    data: { seatCapExempt: true, type: 'RESTAURANT', timezone: 'America/Mexico_City' },
  })
  await prisma.venueSettings.create({ data: { venueId, enableShifts: false, requirePinLogin: false } })
  categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Bebidas', slug: randomUUID() } })).id
  ;[grupoA, grupoB] = [await grupo('Vecinos'), await grupo('Oficina')]
  ;[lupita, rosa] = [await cliente('Lupita', grupoA), await cliente('Rosa', grupoA)]
  ;[beto, caro] = [await cliente('Beto', grupoB), await cliente('Caro')]
})
beforeEach(async () => {
  // Los de la prueba anterior ya no se ponen solos; sus usos se siguen comprobando.
  await prisma.discount.updateMany({ where: { venueId }, data: { active: false } })
  a30 = await deGrupo(grupoA, 'A30', 30)
  difundir.mockClear()
})
afterAll(async () => {
  if (!venueId) return // sin negocio, un deleteMany sin filtro borraría tablas enteras
  await prisma.terminalPaymentRequest.deleteMany({ where: { venueId } })
  await limpiarNegocioDePrueba(venueId)
  await prisma.table.deleteMany({ where: { venueId } })
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.discount.deleteMany({ where: { venueId } })
  await prisma.serviceCharge.deleteMany({ where: { venueId } })
  await prisma.customer.deleteMany({ where: { venueId } })
  await prisma.customerGroup.deleteMany({ where: { venueId } })
  await prisma.product.deleteMany({ where: { venueId } })
  await prisma.menuCategory.deleteMany({ where: { venueId } })
})

describe('🔴 lo ya enviado sigue al cliente de la mesa', () => {
  it('dos cafés de $50: con Lupita $70, con otra de su grupo igual, sin nadie $100', async () => {
    const cafe = await producto()
    const id = await cuentaCon({ productId: cafe }, { productId: cafe })
    expect(await cuadra(id)).toEqual([100, 0, 100])

    const r = await details(id, lupita)
    expect(r).toEqual({ name: 'Lupita', notes: null, covers: 2, customerId: lupita, orderType: 'DINE_IN' })
    expect(await cuadra(id)).toEqual([100, 30, 70])
    const conElla = await guardada(id)
    expect(conElla.orderDiscounts).toMatchObject([1, 2].map(() => ({ discountId: a30, name: 'A30', isAutomatic: true, usoContado: true })))
    expect(conElla.items.map(i => [Number(i.discountAmount), i.appliedDiscountId])).toEqual([1, 2].map(() => [15, a30]))
    expect(difundir).toHaveBeenCalledWith(venueId, 'order_updated', { orderId: id })

    // Otra del mismo grupo: no se escribe nada, ni una fila nueva ni otro recálculo.
    difundir.mockClear()
    await details(id, rosa)
    const conOtra = await guardada(id)
    expect([conOtra.version, conOtra.items, conOtra.orderDiscounts]).toEqual([conElla.version, conElla.items, conElla.orderDiscounts])
    expect(difundir).not.toHaveBeenCalled()

    const sin = await details(id, '')
    expect(sin).toEqual({
      name: 'Lupita',
      notes: null,
      covers: 2,
      customerId: null,
      orderType: 'DINE_IN',
      removedDiscounts: [{ name: 'A30' }],
    })
    expect(await cuadra(id)).toEqual([100, 0, 100])
    expect((await guardada(id)).items.map(i => i.appliedDiscountId)).toEqual([null, null])

    // Una sola fila de bitácora por cambio que movió algo, con quién lo hizo.
    const filas = await bitacora(id)
    expect(filas).toMatchObject([
      {
        staffId,
        entity: 'Order',
        data: {
          customerId: lupita,
          quitados: [],
          puestos: [{ producto: expect.any(String), discountId: a30, name: 'A30', pesos: 15 }, {}],
        },
      },
      {
        staffId,
        data: { customerId: null, puestos: [], quitados: [{ producto: expect.any(String), discountId: a30, name: 'A30', pesos: 15 }, {}] },
      },
    ])
  })

  it('de un grupo a otro: cada quien el suyo, y no dice que se fue un descuento si otro tomó su lugar', async () => {
    await deGrupo(grupoB, 'B15', 15)
    const id = await cuentaCon({ productId: await producto() })
    await details(id, lupita)
    const r = await details(id, beto)
    expect([r.removedDiscounts, await descuentosDe(id), await cuadra(id)]).toEqual([undefined, [['B15', 7.5]], [50, 7.5, 42.5]])
    expect((await details(id, caro)).removedDiscounts).toEqual([{ name: 'B15' }])
    expect(await cuadra(id)).toEqual([50, 0, 50])
  })

  it('«$10 menos»: con extras, por kilo, tres piezas, y uno de $8 queda en $0', async () => {
    await prisma.discount.update({ where: { id: a30 }, data: { active: false } })
    await deGrupo(grupoA, 'Menos $10', 10, enPesos)
    const { id: groupId } = await prisma.modifierGroup.create({ data: { venueId, name: randomUUID() } })
    const { id: avena } = await prisma.modifier.create({ data: { groupId, name: 'Leche de avena', price: D(5) } })
    const cafe = await producto(20)
    const id = await cuentaCon(
      { productId: cafe, modifierIds: [avena] },
      { productId: await producto(100, { soldByWeight: true }), weightQuantity: 0.5 },
      { productId: await producto(20), quantity: 3 },
      { productId: await producto(8) },
    )
    expect(await cuadra(id)).toEqual([143, 0, 143])
    await details(id, lupita)
    expect((await guardada(id)).items.map(i => Number(i.discountAmount))).toEqual([10, 5, 30, 8])
    expect(await cuadra(id)).toEqual([143, 53, 90])
    await details(id, '')
    expect(await cuadra(id)).toEqual([143, 0, 143])
  })

  it('un café de centavos impares: lo que baja y lo que sube es lo mismo', async () => {
    const id = await cuentaCon({ productId: await producto(33.33) }, { productId: await producto(0.05), quantity: 3 })
    await details(id, lupita)
    expect(await cuadra(id)).toEqual([33.48, 10.05, 23.43]) // 10.00 y 0.05
    await details(id, '')
    expect(await cuadra(id)).toEqual([33.48, 0, 33.48])
  })
})

describe('🔴 manda la hora a la que se agregó, no la del cambio', () => {
  /** Ayer a esa hora, en la zona del negocio (UTC−6). */
  const ayerALas = (hora: string) => new Date(`${new Date(Date.now() - 30 * 3_600_000).toISOString().slice(0, 10)}T${hora}:00.000-06:00`)
  const horaFeliz = (value: number) => descuento('Hora feliz', value, { timeFrom: '18:00', timeUntil: '19:00' })

  it('agregado 6:58, enviado 7:01, con hora feliz de 20 %: con Lupita $35 y de vuelta en $40', async () => {
    const hf = await horaFeliz(20)
    const id = await cuentaCon({ productId: await producto(), ...puesto(hf, 'Hora feliz', { value: 20 }, ayerALas('18:58')) })
    expect(await cuadra(id)).toEqual([50, 10, 40])
    await details(id, lupita)
    expect([await descuentosDe(id), await cuadra(id)]).toEqual([[['A30', 15]], [50, 15, 35]])
    const r = await details(id, '')
    expect([r.removedDiscounts, await descuentosDe(id), await cuadra(id)]).toEqual([undefined, [['Hora feliz', 10]], [50, 10, 40]])
  })

  it('con hora feliz de 50 % se queda en $25 en los dos cambios', async () => {
    const hf = await horaFeliz(50)
    const id = await cuentaCon({ productId: await producto(), ...puesto(hf, 'Hora feliz', { value: 50 }, ayerALas('18:58')) })
    await details(id, lupita)
    expect(await cuadra(id)).toEqual([50, 25, 25])
    await details(id, '')
    expect([await cuadra(id), await bitacora(id)]).toEqual([[50, 25, 25], []])
  })

  it('agregado 5:59, enviado 6:01: quitar a Lupita no le inventa una hora feliz', async () => {
    await horaFeliz(20)
    const vendida = ayerALas('17:59')
    const id = await cuentaCon({ productId: await producto(), ...puesto(a30, 'A30', delGrupoA(30), vendida) })
    await details(id, lupita)
    expect(await cuadra(id)).toEqual([50, 15, 35])
    await details(id, '')
    expect(await cuadra(id)).toEqual([50, 0, 50])
  })
})

describe('🔴 con lo demás que lleva la cuenta', () => {
  it('IVA aparte: el impuesto y el total cuadran al ponerlo y al quitarlo', async () => {
    const id = await cuentaCon({ productId: await producto() }, { productId: await producto(100) })
    const { items } = await guardada(id)
    for (const i of items) await prisma.orderItem.update({ where: { id: i.id }, data: { taxAmount: i.total.mul(0.16) } })
    await prisma.order.update({ where: { id }, data: { contratoDePrecio: 'IVA_APARTE', taxAmount: 24 } })
    await recalcular(id)
    expect(await cuadra(id)).toEqual([150, 0, 174])
    await details(id, lupita)
    // El IVA cobrado no baja, como con cualquier otro que pone la caja.
    expect([await cuadra(id), Number((await guardada(id)).taxAmount)]).toEqual([[150, 45, 129], 24])
    await details(id, '')
    expect([await cuadra(id), Number((await guardada(id)).taxAmount)]).toEqual([[150, 0, 174], 24])
  })

  it('separar una cuenta ya rebajada: cada producto se va con su descuento, también a una sin cliente', async () => {
    const id = await cuentaCon({ productId: await producto() }, { productId: await producto(100) })
    await details(id, lupita)
    const elDe100 = (await guardada(id)).items.find(i => Number(i.total) === 100)!.id
    const nueva = (await splitOrderItems(venueId, id, [elDe100], staffId)).created.id
    expect([await cuadra(id), await cuadra(nueva)]).toEqual([
      [50, 15, 35],
      [100, 30, 70],
    ])
    // Y ahí se sigue decidiendo por su cuenta.
    await details(id, '')
    expect([await cuadra(id), await cuadra(nueva)]).toEqual([
      [50, 0, 50],
      [100, 30, 70],
    ])
  })

  it('el que se quitó a mano no regresa; los demás sí', async () => {
    const id = await cuentaCon({ productId: await producto() }, { productId: await producto(100) })
    await details(id, lupita)
    const suya = (await guardada(id)).orderDiscounts.find(f => Number(f.amount) === 15)!
    await removeOrderDiscount(venueId, id, suya.id, staffId)
    expect(await cuadra(id)).toEqual([150, 30, 120])
    await details(id, '')
    expect(await cuadra(id)).toEqual([150, 0, 150])
    await details(id, lupita)
    expect(await cuadra(id)).toEqual([150, 30, 120])
  })

  it('un % de categoría puesto a mano en la cuenta: si es el mismo descuento no rebaja dos veces; si es otro, cada uno lo suyo', async () => {
    const mismo = await deGrupo(grupoA, 'Bebidas 40', 40, { scope: 'CATEGORY', targetCategoryIds: [categoryId] })
    const cafe = await producto()
    const una = await cuentaCon({ productId: cafe })
    await encolar(una, 'UPDATE_DETAILS', { customerId: lupita }) // de la cola no se mueve: el café llega sin ninguno
    await aLaCuenta(una, mismo)
    expect(await cuadra(una)).toEqual([50, 20, 30])
    await details(una, rosa)
    expect(await cuadra(una)).toEqual([50, 20, 30])

    await prisma.discount.update({ where: { id: mismo }, data: { active: false } })
    const otro = await descuento('Bebidas 10', 10, { scope: 'CATEGORY', targetCategoryIds: [categoryId], autoApplyInPos: false })
    const dos = await cuentaCon({ productId: cafe })
    await aLaCuenta(dos, otro)
    expect(await cuadra(dos)).toEqual([50, 5, 45])
    await details(dos, lupita)
    // Lo mismo que si Lupita ya estuviera cuando se mandó.
    const tres = await cuentaCon({ productId: cafe, ...puesto(a30, 'A30', delGrupoA(30), new Date()) })
    await aLaCuenta(tres, otro)
    expect(await cuadra(dos)).toEqual(await cuadra(tres))
    await details(dos, '')
    expect(await cuadra(dos)).toEqual([50, 5, 45])
  })

  it('10 % de servicio: se recalcula sobre lo nuevo', async () => {
    const { id: cargo } = await prisma.serviceCharge.create({ data: { venueId, name: 'Servicio', type: 'PERCENTAGE', value: 10 } })
    const id = await cuentaCon({ productId: await producto(100) })
    await applyServiceCharge(venueId, id, cargo, staffId)
    expect(await cuadra(id)).toEqual([100, 0, 110])
    await details(id, lupita)
    expect(await cuadra(id)).toEqual([100, 30, 77])
    await details(id, '')
    expect(await cuadra(id)).toEqual([100, 0, 110])
  })

  describe('con pesos menos a toda la cuenta: nunca se descuenta más de lo que vale', () => {
    const menos = async (orderId: string, pesos: number) => {
      const suyo = await descuento('Menos a la cuenta', pesos, { ...enPesos, scope: 'ORDER', autoApplyInPos: false })
      await applyOrderDiscount(venueId, orderId, suyo, staffId)
    }

    it('un café de $50 con $45 menos: Lupita toma los $5 que quedan, y sin ella todo vuelve', async () => {
      const id = await cuentaCon({ productId: await producto() })
      await menos(id, 45)
      expect(await cuadra(id)).toEqual([50, 45, 5])
      await details(id, lupita)
      expect(await descuentosDe(id)).toEqual([
        ['A30', 5],
        ['Menos a la cuenta', 45],
      ])
      expect(await cuadra(id)).toEqual([50, 50, 0])
      await details(id, '')
      expect([await descuentosDe(id), await cuadra(id)]).toEqual([[['Menos a la cuenta', 45]], [50, 45, 5]])
    })

    it('dos de $50 con $80 menos: $20 entre los dos, y se puede separar', async () => {
      const cafe = await producto()
      const id = await cuentaCon({ productId: cafe }, { productId: cafe })
      await menos(id, 80)
      await details(id, lupita)
      expect(await descuentosDe(id)).toEqual([
        ['A30', 15],
        ['A30', 5],
        ['Menos a la cuenta', 80],
      ])
      expect(await cuadra(id)).toEqual([100, 100, 0])
      await details(id, '')
      expect([await descuentosDe(id), await cuadra(id)]).toEqual([[['Menos a la cuenta', 80]], [100, 80, 20]])
      await details(id, lupita)
      const { items } = await guardada(id)
      const nueva = (await splitOrderItems(venueId, id, [items[1].id], staffId)).created.id
      expect([await cuadra(id), await cuadra(nueva)].map(([subtotal, , total]) => [subtotal, total])).toEqual([
        [50, 0],
        [50, 0],
      ])
    })

    it('ya llenaba la cuenta: no entra ninguno, y no se escribe ni se dice nada', async () => {
      const siempre = await descuento('Siempre 10', 10)
      const id = await cuentaCon({ productId: await producto(), ...puesto(siempre, 'Siempre 10', { value: 10 }, new Date()) })
      await menos(id, 45)
      const antes = await guardada(id)
      expect(await details(id, lupita)).not.toHaveProperty('removedDiscounts')
      expect([(await guardada(id)).orderDiscounts, await cuadra(id), await bitacora(id)]).toEqual([antes.orderDiscounts, [50, 50, 0], []])
    })

    it('el de la terminal sólo es de lo que había: lo que se envió después recibe el suyo completo', async () => {
      const cafe = await producto()
      const id = await cuentaCon({ productId: cafe })
      const { version: expectedVersion } = await guardada(id)
      await applyDiscount(venueId, id, { type: 'FIXED_AMOUNT', value: 45, staffId, expectedVersion } as any)
      await enviar(id, [{ productId: cafe }])
      expect(await cuadra(id)).toEqual([100, 45, 55])
      await details(id, lupita)
      expect((await guardada(id)).items.map(i => Number(i.discountAmount))).toEqual([5, 15])
      expect(await cuadra(id)).toEqual([100, 65, 35])
      await details(id, '')
      expect(await cuadra(id)).toEqual([100, 45, 55])
    })
  })

  describe('con una cortesía de la terminal', () => {
    const cortesia = async (orderId: string, itemId: string) => {
      await compItems(venueId, orderId, { itemIds: [itemId], reason: 'Tardó', staffId, performedBy: staffId })
      return (await guardada(orderId)).orderDiscounts.find(f => f.isComp)!.id
    }

    it('en un producto con el del grupo: al cambiar a alguien sin grupo y quitarla, no regresa', async () => {
      const id = await cuentaCon({ productId: await producto() }, { productId: await producto(100) })
      await details(id, lupita)
      const suya = await cortesia(id, (await guardada(id)).items[0].id)
      expect((await guardada(id)).total.toNumber()).toBe(70)
      await details(id, caro)
      expect((await guardada(id)).total.toNumber()).toBe(100)
      await removeOrderDiscount(venueId, id, suya, staffId)
      expect([await descuentosDe(id), await cuadra(id)]).toEqual([[], [150, 0, 150]])
    })

    it('a otra del mismo grupo: al quitarla sí regresa', async () => {
      const id = await cuentaCon({ productId: await producto() })
      await details(id, lupita)
      const suya = await cortesia(id, (await guardada(id)).items[0].id)
      await details(id, rosa)
      await removeOrderDiscount(venueId, id, suya, staffId)
      expect([await descuentosDe(id), await cuadra(id)]).toEqual([[['A30', 15]], [50, 15, 35]])
    })

    it('viva en OTRO producto: cuadra al cambiar y al quitarla', async () => {
      const id = await cuentaCon({ productId: await producto() }, { productId: await producto(100) })
      const suya = await cortesia(id, (await guardada(id)).items[0].id)
      await details(id, lupita)
      expect((await guardada(id)).total.toNumber()).toBe(70)
      await removeOrderDiscount(venueId, id, suya, staffId)
      expect([await descuentosDe(id), await cuadra(id)]).toEqual([[['A30', 30]], [150, 30, 120]])
    })

    it('puesta sin nadie en la mesa y con uno de grupo escondido: quien llega sin grupo no lo trae de vuelta', async () => {
      const id = await cuentaCon({
        productId: await producto(),
        ...puesto(a30, 'A30', delGrupoA(30), new Date()),
      })
      const suya = await cortesia(id, (await guardada(id)).items[0].id)
      await details(id, caro)
      await removeOrderDiscount(venueId, id, suya, staffId)
      expect(await cuadra(id)).toEqual([50, 0, 50])
    })
  })
})

describe('🔴 lo que no se puede mover se queda igual y se dice; el cliente sí cambia', () => {
  const titular = async (id: string) => (await guardada(id)).customerId

  it('con un abono', async () => {
    const id = await cuentaCon({ productId: await producto() })
    await abonar(id, 20)
    const r = await details(id, lupita)
    expect([r.sentItemsKept, r.removedDiscounts, await titular(id)]).toEqual(['PAYMENT', undefined, lupita])
    expect([await cuadra(id), await bitacora(id)]).toEqual([[50, 0, 50], []])
    // Sin nada que mover no hay nada que decir.
    expect(await details(id, caro)).not.toHaveProperty('sentItemsKept')
  })

  it('con la terminal cobrando la cuenta', async () => {
    const id = await cuentaCon({ productId: await producto() })
    await terminalCobrando(id)
    const r = await details(id, lupita)
    expect([r.sentItemsKept, await titular(id), await cuadra(id)]).toEqual(['TERMINAL_CHARGE', lupita, [50, 0, 50]])
  })

  it('ya pagada: es historia, ni se mueve ni se dice', async () => {
    const id = await cuentaCon({ productId: await producto() })
    await abonar(id, 50)
    const antes = await guardada(id)
    await attachCustomerToOrder(venueId, id, lupita, staffId, { actor: { staffId, canAttachAtReceipt: true, canAssignHistorical: true } })
    const hoy = await guardada(id)
    expect([hoy.customerId, hoy.items, hoy.orderDiscounts, dinero(hoy)]).toEqual([lupita, antes.items, [], [50, 0, 50]])
  })

  it.each([
    ['importada', { originSystem: 'POS_SOFTRESTAURANT' as const }],
    ['de un pedido de reparto', { originSystem: 'DELIVERY_PLATFORM' as const }],
  ])('una cuenta %s nunca se mueve', async (_que, cambio) => {
    const id = await cuentaCon({ productId: await producto() })
    await prisma.order.update({ where: { id }, data: cambio })
    expect(await details(id, lupita)).not.toHaveProperty('sentItemsKept')
    expect(await cuadra(id)).toEqual([50, 0, 50])
  })

  it('desde la cola sin red: cambia el cliente y nada más', async () => {
    const id = await cuentaCon({ productId: await producto() })
    difundir.mockClear()
    await encolar(id, 'UPDATE_DETAILS', { customerId: lupita })
    expect([await titular(id), await cuadra(id), await bitacora(id)]).toEqual([lupita, [50, 0, 50], []])
    expect(difundir).not.toHaveBeenCalled()
  })
})

describe('🔴 por las otras puertas, lo mismo', () => {
  it('la que liga al cliente y el PUT del panel, que contesta el total nuevo', async () => {
    const cafe = await producto()
    const [una, otra] = [await cuentaCon({ productId: cafe }), await cuentaCon({ productId: cafe })]
    await attachCustomerToOrder(venueId, una, lupita, staffId, { actor: { staffId } })
    const r = await updateOrder(venueId, otra, { customerId: lupita } as any, { staffId })
    expect([await cuadra(una), await cuadra(otra), Number(r.total), Number(r.discountAmount)]).toEqual([[50, 15, 35], [50, 15, 35], 35, 15])
    expect([(await bitacora(una))[0].staffId, (await bitacora(otra))[0].staffId]).toEqual([staffId, staffId])

    // La misma titular otra vez no decide nada, aunque el dueño ya haya cambiado el catálogo.
    await deGrupo(grupoA, 'A90', 90)
    await attachCustomerToOrder(venueId, una, lupita, staffId, { actor: { staffId } })
    await updateOrder(venueId, otra, { customerId: lupita } as any, { staffId })
    expect([await cuadra(una), await cuadra(otra)]).toEqual([
      [50, 15, 35],
      [50, 15, 35],
    ])
    const quitada = await updateOrder(venueId, otra, { customerId: '' } as any, { staffId })
    expect([Number(quitada.total), await cuadra(otra)]).toEqual([50, [50, 0, 50]])
  })

  it('con llave: su recibo no cambia de forma, avisa a las demás pantallas, y repetirla no lo hace otra vez', async () => {
    const id = await cuentaCon({ productId: await producto() })
    difundir.mockClear()
    const httpOperation = { version: 1, id: randomUUID(), deviceId: randomUUID() }
    const r = await details(id, lupita, { httpOperation })
    expect(r).toEqual({ name: 'Lupita', notes: null, covers: 2, customerId: lupita, orderType: 'DINE_IN' })
    expect(difundir).toHaveBeenCalledWith(venueId, 'order_updated', { orderId: id })
    expect(await cuadra(id)).toEqual([50, 15, 35])
    expect(await details(id, lupita, { httpOperation })).toEqual(r)
    expect([await cuadra(id), (await bitacora(id)).length]).toEqual([[50, 15, 35], 1])
  })

  it('el que se quitó de la cuenta también se dice junto con el que se fue de sus productos', async () => {
    const id = await cuentaCon({ productId: await producto() })
    await details(id, lupita)
    const suyo = await descuento('Sólo de Lupita', 10, { scope: 'ORDER', autoApplyInPos: false })
    await prisma.couponCode.create({ data: { discountId: suyo, code: randomUUID().slice(0, 8), active: true } })
    await prisma.customerDiscount.create({ data: { discountId: suyo, customerId: lupita, active: true } })
    await applyOrderDiscount(venueId, id, suyo, staffId)
    expect(await cuadra(id)).toEqual([50, 18.5, 31.5])
    expect((await details(id, caro)).removedDiscounts).toEqual([{ name: 'Sólo de Lupita' }, { name: 'A30' }])
    expect(await cuadra(id)).toEqual([50, 0, 50])
  })

  it('dos descuentos que se llaman igual se dicen una vez', async () => {
    const id = await cuentaCon({ productId: await producto() })
    await details(id, lupita)
    const suyo = await descuento('A30', 10, { scope: 'ORDER', autoApplyInPos: false })
    await prisma.couponCode.create({ data: { discountId: suyo, code: randomUUID().slice(0, 8), active: true } })
    await prisma.customerDiscount.create({ data: { discountId: suyo, customerId: lupita, active: true } })
    await applyOrderDiscount(venueId, id, suyo, staffId)
    expect((await details(id, caro)).removedDiscounts).toEqual([{ name: 'A30' }])
  })
})

describe('🔴 dos a la vez', () => {
  /** Cuántas transacciones se abrieron: una de más sería un bloqueo mutuo que se repitió. */
  const contando = async (hacer: () => Promise<unknown>) => {
    const espia = jest.spyOn(prisma, '$transaction')
    try {
      await hacer()
      return espia.mock.calls.length
    } finally {
      espia.mockRestore()
    }
  }

  it('dos cambios de cliente en la misma cuenta: el segundo espera y decide con lo que dejó el primero', async () => {
    await deGrupo(grupoB, 'B15', 15)
    const id = await cuentaCon({ productId: await producto() }, { productId: await producto(100) })
    await cruzar(
      prisma,
      () => details(id, lupita),
      () => details(id, beto),
      /"Order"/,
    )
    expect([(await guardada(id)).customerId, await cuadra(id)]).toEqual([beto, [150, 22.5, 127.5]])
  })

  it('el dueño borra el del grupo en ese instante: el de todos que traía se queda, y lo que no traía nada tampoco lo recibe', async () => {
    const siempre = await descuento('Siempre 10', 10)
    const cafe = await producto()
    const id = await cuentaCon({ productId: cafe, ...puesto(siempre, 'Siempre 10', { value: 10 }, new Date()) }, { productId: cafe })
    await cruzar(
      prisma,
      () => prisma.$transaction(tx => tx.discount.delete({ where: { id: a30 } })),
      () => details(id, lupita),
      /"Discount"/,
    )
    expect([(await guardada(id)).customerId, await descuentosDe(id), await cuadra(id)]).toEqual([lupita, [['Siempre 10', 5]], [100, 5, 95]])
  })

  it('un cambio y una ronda sin red a la vez: la ronda entra después y cuadra', async () => {
    const cafe = await producto()
    const id = await cuentaCon({ productId: cafe })
    await cruzar(
      prisma,
      () => details(id, lupita),
      () => encolar(id, 'ADD_ITEMS', { items: [{ productId: cafe, quantity: 1 }] }),
      /"Order"/,
    )
    expect(await cuadra(id)).toEqual([100, 15, 85])
  })

  it('ocho mesas que intercambian los mismos dos descuentos a la vez: ninguna se cruza con otra', async () => {
    await deGrupo(grupoB, 'B15', 15)
    const cafe = await producto()
    const mesas = await Promise.all(Array.from({ length: 8 }, () => cuentaCon({ productId: cafe }, { productId: cafe })))
    for (const [i, id] of mesas.entries()) await details(id, i % 2 ? lupita : beto)
    const abiertas = await contando(() => Promise.all(mesas.map((id, i) => details(id, i % 2 ? beto : lupita))))
    expect(abiertas).toBe(8)
    for (const [i, id] of mesas.entries()) expect(await cuadra(id)).toEqual(i % 2 ? [100, 15, 85] : [100, 30, 70])
  })
})

describe('el grupo del cliente, al abrir la cuenta', () => {
  const abrir = async (ruta: 'm' | 't', orderId: string) => {
    const sesionDeTerminal = { userId: staffId, staffId, orgId: organizationId, venueId, role: StaffRole.MANAGER }
    const r = await request(caja)
      .get(`/${ruta}/venues/${venueId}/orders/${orderId}`)
      .set('Authorization', ruta === 'm' ? sesion() : `Bearer ${tokenDeLaTerminal(sesionDeTerminal as any)}`)
    expect(r.status).toBe(200)
    return (r.body.order ?? r.body.data ?? r.body).customerGroup
  }

  it('sale en la tableta y en la terminal; si el dueño lo eliminó, ya no', async () => {
    const suyo = await grupo('Se elimina')
    const id = await cuentaCon({ productId: await producto() })
    await details(id, await cliente('Eva', suyo))
    const esperado = { id: suyo, name: 'Se elimina' }
    expect([await abrir('m', id), await abrir('t', id)]).toEqual([esperado, esperado])
    await prisma.customerGroup.update({ where: { id: suyo }, data: { active: false } })
    expect([(await abrir('m', id)) ?? null, (await abrir('t', id)) ?? null]).toEqual([null, null])
  })

  it('un grupo eliminado ya no rebaja a nadie', async () => {
    const suyo = await grupo('Ya no está')
    await deGrupo(suyo, 'X50', 50)
    const eva = await cliente('Eva', suyo)
    await prisma.customerGroup.update({ where: { id: suyo }, data: { active: false } })
    const id = await cuentaCon({ productId: await producto() })
    await details(id, eva)
    expect(await cuadra(id)).toEqual([50, 0, 50])
  })
})
