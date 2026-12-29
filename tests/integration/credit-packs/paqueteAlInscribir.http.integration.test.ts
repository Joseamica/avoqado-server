/**
 * hz:99e19f75:D3, contra Postgres REAL y por las RUTAS reales (app + token firmado).
 *
 * Al inscribir a mano a una clienta con ficha en una clase, el SERVIDOR usa solo su paquete si la app lo pide (`usePackage`) y contesta qué pasó
 * (`packageUse`). Nunca descuenta dos veces por la misma clase, y sin la marca va como siempre: una app vieja manda lo mismo en «Solo inscribir» y
 * en «Inscribir y cobrar», así que descontarle sin que lo pida sería descontar y cobrar.
 */
import '../../__helpers__/integration-setup'

jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: new Proxy({}, { get: () => jest.fn(async () => true) }),
}))
jest.mock('@/services/whatsapp.service', () => ({
  ...jest.requireActual('@/services/whatsapp.service'),
  sendReservationConfirmationWhatsApp: jest.fn(async () => true),
  sendReservationCancelledWhatsApp: jest.fn(async () => true),
}))
jest.mock('@/communication/rabbitmq/gcal-push-consumer', () => ({
  __esModule: true,
  publishPushNotification: jest.fn().mockResolvedValue(undefined),
}))

import { randomUUID } from 'crypto'
import type { Server } from 'http'
import { Prisma } from '@prisma/client'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import app from '@/app'
import { redeemCreditsForReservation } from '@/services/reservation/creditRedemption.service'
import { venueStartOfDay } from '@/utils/datetime'
import prisma from '@/utils/prismaClient'
import { enFila } from './enFila'

const RUN = `${Date.now()}-${process.pid}`
const ZONA = 'America/Mexico_City'
const H = 3_600_000
const DIA = 24 * H
let server: Server
let orgId: string
let venueId: string
let staffId: string
let yogaId: string
let yinId: string
let sinPaqueteId: string
let categoriaId: string

beforeAll(async () => {
  orgId = (await prisma.organization.create({ data: { name: `D3 ${RUN}`, email: `d3-insc-${RUN}@example.test`, phone: '5550000000' } })).id
  venueId = (
    await prisma.venue.create({
      data: {
        name: `D3 inscribir ${RUN}`,
        slug: `d3-inscribir-${RUN}`,
        organizationId: orgId,
        address: 'X',
        city: 'X',
        state: 'X',
        country: 'MX',
        zipCode: '00000',
        timezone: ZONA,
        status: 'TRIAL',
      },
    })
  ).id
  // La política de fábrica: a menos de 12 h de la clase no regresa nada.
  await prisma.reservationSettings.create({ data: { venueId, googleCalendarPushEnabled: false } })
  staffId = (
    await prisma.staff.create({
      data: {
        email: `recepcion-insc-${RUN}@example.test`,
        firstName: 'Recepción',
        lastName: 'D3',
        organizations: { create: { organizationId: orgId, role: 'MEMBER', isPrimary: true, isActive: true } },
        venues: { create: { venueId, role: 'MANAGER', active: true } },
      },
    })
  ).id
  categoriaId = (await prisma.menuCategory.create({ data: { venueId, name: 'Clases', slug: `clases-insc-${RUN}` } })).id
  const clase = async (name: string, allowCreditRedemption = true) =>
    (
      await prisma.product.create({
        data: {
          venueId,
          sku: `INS-${name}-${RUN}`,
          name,
          type: 'CLASS',
          categoryId: categoriaId,
          price: new Prisma.Decimal(200),
          allowCreditRedemption,
        },
      })
    ).id
  yogaId = await clase('Yoga')
  yinId = await clase('Yin')
  sinPaqueteId = await clase('Taller', false)
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))
})

afterAll(async () => {
  if (server) await new Promise<void>(listo => server.close(() => listo()))
  if (!venueId || !orgId) return
  const step = (fn: () => Promise<unknown>) => fn().catch(() => undefined)
  await step(() => prisma.idempotencyRequest.deleteMany({ where: { organizationId: orgId } }))
  await step(() => prisma.aggregatorConnection.deleteMany({ where: { venueId } }))
  await step(() => prisma.creditTransaction.deleteMany({ where: { venueId } }))
  await step(() => prisma.orderItem.deleteMany({ where: { order: { venueId } } }))
  await step(() => prisma.order.deleteMany({ where: { venueId } }))
  await step(() => prisma.reservation.deleteMany({ where: { venueId } }))
  await step(() => prisma.classSession.deleteMany({ where: { venueId } }))
  await step(() => prisma.creditItemBalance.deleteMany({ where: { creditPackPurchase: { venueId } } }))
  await step(() => prisma.creditPackPurchase.deleteMany({ where: { venueId } }))
  await step(() => prisma.creditPackItem.deleteMany({ where: { creditPack: { venueId } } }))
  await step(() => prisma.creditPack.deleteMany({ where: { venueId } }))
  await step(() => prisma.product.deleteMany({ where: { venueId } }))
  await step(() => prisma.menuCategory.deleteMany({ where: { venueId } }))
  await step(() => prisma.activityLog.deleteMany({ where: { venueId } }))
  await step(() => prisma.customer.deleteMany({ where: { venueId } }))
  await step(() => prisma.reservationSettings.deleteMany({ where: { venueId } }))
  await step(() => prisma.staffVenue.deleteMany({ where: { venueId } }))
  await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
  await step(() => prisma.staffOrganization.deleteMany({ where: { organizationId: orgId } }))
  await step(() => prisma.staff.deleteMany({ where: { id: staffId } }))
  await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
})

const nuevaClienta = async (firstName = 'Ana') => (await prisma.customer.create({ data: { venueId, firstName } })).id

const otraClase = async (extra: Partial<Prisma.ProductUncheckedCreateInput> = {}) =>
  (
    await prisma.product.create({
      data: {
        venueId,
        sku: `INS-otra-${randomUUID()}`,
        name: 'Pilates',
        type: 'CLASS',
        categoryId: categoriaId,
        price: new Prisma.Decimal(200),
        allowCreditRedemption: true,
        ...extra,
      },
    })
  ).id

const nuevaClase = async (startsAt = new Date(Date.now() + H), { productId = yogaId, capacity = 10 } = {}) =>
  (
    await prisma.classSession.create({
      data: { venueId, productId, startsAt, endsAt: new Date(startsAt.getTime() + H), duration: 60, capacity, createdById: staffId },
    })
  ).id

type Paquete = { quedan?: number; vence?: Date | null; nombre?: string; ilimitado?: boolean; productId?: string; tambien?: string[] }
/** Un paquete ya comprado por la clienta; contesta el id de su saldo. */
async function conPaquete(customerId: string, p: Paquete = {}) {
  const {
    quedan = 5,
    vence = new Date(Date.now() + 30 * DIA),
    nombre = '8 clases',
    ilimitado = false,
    productId = yogaId,
    tambien = [],
  } = p
  const pack = await prisma.creditPack.create({
    data: { venueId, name: nombre, price: new Prisma.Decimal(800), validityDays: 30, items: { create: [{ productId, quantity: 8 }] } },
  })
  const compra = await prisma.creditPackPurchase.create({
    data: {
      venueId,
      customerId,
      creditPackId: pack.id,
      amountPaid: new Prisma.Decimal(800),
      expiresAt: vence,
      itemBalances: {
        create: [
          {
            productId,
            originalQuantity: ilimitado ? 99_999 : 8,
            remainingQuantity: ilimitado ? 99_999 : quedan,
            unlimited: ilimitado,
            alsoCovers: { create: tambien.map(id => ({ productId: id })) },
          },
        ],
      },
    },
    select: { itemBalances: { select: { id: true } } },
  })
  return compra.itemBalances[0].id
}

const quedan = async (id: string) => (await prisma.creditItemBalance.findUniqueOrThrow({ where: { id } })).remainingQuantity
const canjes = (customerId: string) => prisma.creditTransaction.findMany({ where: { customerId, type: 'REDEEM' } })
const reservas = (customerId: string) => prisma.reservation.findMany({ where: { customerId } })

const sesion = () =>
  jwt.sign({ sub: staffId, orgId, venueId, role: 'MANAGER', origen: 'POS' }, process.env.ACCESS_TOKEN_SECRET as string, {
    expiresIn: '15m',
  })
function inscribir(claseId: string, cuerpo: object, llave?: string) {
  let r = request(server).post(`/api/v1/dashboard/venues/${venueId}/class-sessions/${claseId}/attendees`)
  r = r.set('Authorization', `Bearer ${sesion()}`)
  if (llave) r = r.set('Idempotency-Key', llave)
  return r.send(cuerpo)
}
const cancelar = (reservaId: string) =>
  request(server)
    .delete(`/api/v1/dashboard/venues/${venueId}/reservations/${reservaId}`)
    .set('Authorization', `Bearer ${sesion()}`)
    .send({ reason: 'Me equivoqué de Ana' })
const quitar = (claseId: string, reservaId: string) =>
  request(server)
    .delete(`/api/v1/dashboard/venues/${venueId}/class-sessions/${claseId}/attendees/${reservaId}`)
    .set('Authorization', `Bearer ${sesion()}`)

describe('D3 · inscribir usa el paquete', () => {
  it('descuenta 1, lo liga a la reserva y contesta qué se usó y cuántas quedan', async () => {
    const ana = await nuevaClienta()
    const saldo = await conPaquete(ana)
    const r = await inscribir(await nuevaClase(), { customerId: ana, usePackage: true })
    expect(r.status).toBe(201)
    expect(r.body.packageUse).toMatchObject({ used: true, packName: '8 clases', creditsUsed: 1, remaining: 4, unlimited: false })
    expect(r.body.packageUse.message).toBe('Se usó 1 clase de «8 clases»: le quedan 4.')
    expect(await quedan(saldo)).toBe(4)
    expect(await canjes(ana)).toEqual([expect.objectContaining({ reservationId: r.body.id, creditItemBalanceId: saldo, quantity: -1 })])
  })

  it('la última clase lo dice, y dos lugares descuentan 2', async () => {
    const ana = await nuevaClienta()
    const saldo = await conPaquete(ana, { quedan: 3 })
    const dos = await inscribir(await nuevaClase(), { customerId: ana, partySize: 2, usePackage: true })
    expect(dos.body.packageUse.message).toBe('Se usaron 2 clases de «8 clases»: le queda 1.')
    const una = await inscribir(await nuevaClase(new Date(Date.now() + 3 * H)), { customerId: ana, usePackage: true })
    expect(una.body.packageUse.message).toBe('Se usó 1 clase de «8 clases»: era la última.')
    expect(await quedan(saldo)).toBe(0)
  })

  it('elige como la página de reservas: vence primero; a igual fecha, el que sirve para menos clases; luego el que menos tiene', async () => {
    const en10 = new Date(Date.now() + 10 * DIA)
    const elegido = async (paquetes: Paquete[]) => {
      const c = await nuevaClienta()
      for (const p of paquetes) await conPaquete(c, p)
      return (await inscribir(await nuevaClase(), { customerId: c, usePackage: true })).body.packageUse.packName
    }
    expect(await elegido([{ nombre: 'sin fecha', vence: null }, { nombre: 'en 30' }, { nombre: 'en 10', vence: en10 }])).toBe('en 10')
    expect(
      await elegido([
        { nombre: 'flexible', vence: en10, quedan: 1, tambien: [yinId] },
        { nombre: 'sólo yoga', vence: en10 },
      ]),
    ).toBe('sólo yoga')
    expect(
      await elegido([
        { nombre: 'con 5', vence: en10 },
        { nombre: 'con 2', vence: en10, quedan: 2 },
      ]),
    ).toBe('con 2')
  })

  it('si el que vence primero no alcanza para los lugares, usa el que sí', async () => {
    const ana = await nuevaClienta()
    await conPaquete(ana, { nombre: 'corto', quedan: 1, vence: new Date(Date.now() + 5 * DIA) })
    await conPaquete(ana, { nombre: 'largo', quedan: 6 })
    const r = await inscribir(await nuevaClase(), { customerId: ana, partySize: 2, usePackage: true })
    expect(r.body.packageUse).toMatchObject({ used: true, packName: 'largo', remaining: 4 })
  })

  it('un Ilimitado cubre un lugar y nunca enseña su número interno', async () => {
    const ana = await nuevaClienta()
    await conPaquete(ana, { nombre: 'Ilimitado', ilimitado: true })
    const r = await inscribir(await nuevaClase(), { customerId: ana, usePackage: true })
    expect(r.body.packageUse).toMatchObject({ used: true, unlimited: true, message: 'Se usó su paquete «Ilimitado».' })
    expect(JSON.stringify(r.body.packageUse)).not.toMatch(/999/)
  })

  it('ya llegada: la cuenta nace pagada con el paquete, en $0', async () => {
    const ana = await nuevaClienta()
    await conPaquete(ana)
    const r = await inscribir(await nuevaClase(), { customerId: ana, checkInImmediately: true, usePackage: true })
    expect(r.status).toBe(201)
    expect(r.body.packageUse.used).toBe(true)
    if (r.body.orderId) expect(Number((await prisma.order.findUniqueOrThrow({ where: { id: r.body.orderId } })).total)).toBe(0)
  })
})

describe('D3 · cuando no se puede, la inscribe igual y dice por qué', () => {
  it.each<[string, Paquete | null, object, string, string]>([
    ['sin paquete', null, {}, 'NO_PACKAGE', 'No tiene un paquete vigente para esta clase.'],
    ['el suyo es de otra clase', { productId: undefined }, {}, 'NO_PACKAGE', 'No tiene un paquete vigente para esta clase.'],
    ['no alcanza', { quedan: 1 }, { partySize: 2 }, 'NOT_ENOUGH', 'A su paquete «8 clases» le queda 1 clase y son 2 lugares.'],
    [
      'Ilimitado con dos lugares',
      { ilimitado: true, nombre: 'Ilimitado' },
      { partySize: 2 },
      'ONE_SEAT_ONLY',
      'El Ilimitado es personal: cubre 1 lugar por reserva, a nombre de quien lo compró. Los demás lugares se pagan aparte.',
    ],
  ])('%s', async (caso, paquete, extra, reason, message) => {
    const ana = await nuevaClienta()
    if (paquete) await conPaquete(ana, { ...paquete, productId: caso === 'el suyo es de otra clase' ? yinId : yogaId })
    const r = await inscribir(await nuevaClase(), { customerId: ana, usePackage: true, ...extra })
    expect(r.status).toBe(201)
    expect(r.body.packageUse).toEqual({ used: false, reason, message })
    expect(await reservas(ana)).toHaveLength(1)
    expect(await canjes(ana)).toHaveLength(0)
  })

  it('vence antes de la clase', async () => {
    const ana = await nuevaClienta()
    await conPaquete(ana, { vence: new Date(Date.now() + 2 * DIA) })
    const r = await inscribir(await nuevaClase(new Date(Date.now() + 3 * DIA)), { customerId: ana, usePackage: true })
    expect(r.body.packageUse).toMatchObject({ used: false, reason: 'EXPIRES_BEFORE' })
    expect(r.body.packageUse.message).toMatch(/^Este paquete vence el .+, antes de este horario\.$/)
  })

  it('otro lugar cuando su Ilimitado ya le dio el suyo', async () => {
    const ana = await nuevaClienta()
    await conPaquete(ana, { nombre: 'Ilimitado', ilimitado: true })
    const clase = await nuevaClase()
    await inscribir(clase, { customerId: ana, usePackage: true })
    const r = await inscribir(clase, { customerId: ana, usePackage: true, addAnother: true })
    expect(r.body.packageUse).toEqual({
      used: false,
      reason: 'ONE_SEAT_ONLY',
      message: 'Su Ilimitado ya le dio su lugar en esta clase. Este otro se paga aparte.',
    })
  })

  it('una invitada sin ficha', async () => {
    const r = await inscribir(await nuevaClase(), { guestName: 'Eva', usePackage: true })
    expect(r.status).toBe(201)
    expect(r.body.packageUse).toEqual({ used: false, reason: 'NO_PACKAGE', message: 'No tiene un paquete vigente para esta clase.' })
  })

  it('una clase que no se vende con paquetes no menciona paquetes: ni una que no los acepta ni una sin ninguno en venta', async () => {
    const ana = await nuevaClienta()
    await conPaquete(ana, { productId: sinPaqueteId })
    for (const productId of [sinPaqueteId, await otraClase()]) {
      const r = await inscribir(await nuevaClase(undefined, { productId }), { customerId: ana, usePackage: true })
      expect(r.status).toBe(201)
      expect(r.body).not.toHaveProperty('packageUse')
    }
  })

  it('una clase gratis no gasta su paquete, salvo la que es «sólo con paquete»: como la página de reservas', async () => {
    const productId = await otraClase({ price: new Prisma.Decimal(0) })
    const ana = await nuevaClienta()
    const saldo = await conPaquete(ana, { productId })
    const gratis = await inscribir(await nuevaClase(undefined, { productId }), { customerId: ana, usePackage: true })
    expect(gratis.status).toBe(201)
    expect(gratis.body).not.toHaveProperty('packageUse')
    expect(await quedan(saldo)).toBe(5)
    await prisma.product.update({ where: { id: productId }, data: { requireCreditForBooking: true } })
    const soloConPaquete = await inscribir(await nuevaClase(undefined, { productId }), { customerId: ana, usePackage: true })
    expect([soloConPaquete.body.packageUse.used, await quedan(saldo)]).toEqual([true, 4])
  })
})

describe('D3 · nunca dos veces por la misma clase', () => {
  it('repetir con la misma llave tras perder la respuesta: una reserva, un canje y la misma respuesta', async () => {
    const ana = await nuevaClienta()
    const saldo = await conPaquete(ana)
    const clase = await nuevaClase()
    const llave = randomUUID()
    const primera = await inscribir(clase, { customerId: ana, usePackage: true }, llave)
    const repetida = await inscribir(clase, { customerId: ana, usePackage: true }, llave)
    expect([primera.status, repetida.status]).toEqual([201, 201])
    expect(repetida.body).toEqual(primera.body)
    expect([await quedan(saldo), (await reservas(ana)).length]).toEqual([4, 1])
  })

  it('dos tablets a la vez: un lugar, un descuento, y a la segunda se le pregunta', async () => {
    const ana = await nuevaClienta()
    const saldo = await conPaquete(ana)
    const clase = await nuevaClase()
    const respuestas = await enFila(
      tx => tx.$queryRaw`SELECT id FROM "ClassSession" WHERE id = ${clase} FOR UPDATE`,
      [1, 2].map(() => () => inscribir(clase, { customerId: ana, usePackage: true }, randomUUID()).then(r => r)),
    )
    expect(respuestas.map(r => r.status).sort()).toEqual([201, 409])
    expect([await quedan(saldo), (await reservas(ana)).length]).toEqual([4, 1])
  })

  it('ya tiene lugar: se pregunta antes de escribir, aunque ya no le queden clases; «Agregar otro lugar» sí usa su paquete', async () => {
    const ana = await nuevaClienta()
    const [ultima, otro] = [await conPaquete(ana, { quedan: 1 }), await conPaquete(ana, { nombre: '4 clases', quedan: 0 })]
    const clase = await nuevaClase()
    await reservadaEnLinea(ana, clase, ultima)
    const r = await inscribir(clase, { customerId: ana, usePackage: true })
    expect(r.status).toBe(409)
    expect(r.body).toMatchObject({ code: 'ALREADY_ENROLLED', message: 'Ya tiene lugar en esta clase, con su paquete «8 clases».' })
    expect(await reservas(ana)).toHaveLength(1)

    await prisma.creditItemBalance.update({ where: { id: otro }, data: { remainingQuantity: 4 } })
    const amiga = await inscribir(clase, { customerId: ana, usePackage: true, addAnother: true })
    expect(amiga.status).toBe(201)
    expect(amiga.body.packageUse).toMatchObject({ used: true, packName: '4 clases', remaining: 3 })
  })

  it('ya tiene lugar y no se ve su pago: lo dice, para que nadie la dé por pagada; pagada en caja, ya no', async () => {
    const ana = await nuevaClienta()
    const clase = await nuevaClase()
    const { id: reservationId } = (await inscribir(clase, { customerId: ana })).body
    const pregunta = async () => (await inscribir(clase, { customerId: ana, usePackage: true })).body
    expect(await pregunta()).toMatchObject({
      code: 'ALREADY_ENROLLED',
      message: 'Ya tiene lugar en esta clase y no se ve su pago. Si falta, cóbrala en «Cobrar».',
    })
    const { id } = await prisma.order.create({
      data: { venueId, reservationId, orderNumber: `D3-${RUN}-pago`, subtotal: 100, taxAmount: 0, total: 100, paymentStatus: 'PENDING' },
      select: { id: true },
    })
    // Con su cuenta abierta no se manda a venderla otra vez en «Cobrar», ni con un abono se calla lo que falta (auditoría r3 #1).
    const suCuenta = `Ya tiene lugar en esta clase y su cuenta D3-${RUN}-pago sigue sin cobrar: cóbrala en «Más», «Cuentas».`
    expect((await pregunta()).message).toBe(suCuenta)
    await prisma.order.update({ where: { id }, data: { paymentStatus: 'PARTIAL' } })
    expect((await pregunta()).message).toBe(suCuenta)
    await prisma.order.update({ where: { id }, data: { paymentStatus: 'PAID' } })
    expect(await pregunta()).toMatchObject({ code: 'ALREADY_ENROLLED', message: 'Ya tiene lugar en esta clase.' })
    // Devuelta: ya no está pagada.
    await prisma.order.update({ where: { id }, data: { paymentStatus: 'REFUNDED' } })
    expect((await pregunta()).message).toContain('no se ve su pago')
  })

  it('ya tiene lugar en una clase que era gratis cuando la apartó: no se dice que falta su pago, aunque hoy cueste (hz:2790c379:D3)', async () => {
    const respiro = () => new Promise(r => setTimeout(r, 15)) // el historial de precios se fecha en milisegundos
    const { categoryId } = await prisma.product.findUniqueOrThrow({ where: { id: yogaId } })
    const { id: productId } = await prisma.product.create({
      data: { venueId, categoryId, sku: randomUUID(), name: 'Clase muestra', type: 'CLASS', price: 0 },
    })
    await respiro()
    const [ana, clase] = [await nuevaClienta(), await nuevaClase(undefined, { productId })]
    expect((await inscribir(clase, { customerId: ana })).status).toBe(201)
    await respiro()
    await prisma.product.update({ where: { id: productId }, data: { price: 250 } })
    const r = await inscribir(clase, { customerId: ana, usePackage: true })
    expect([r.status, r.body.message]).toEqual([409, 'Ya tiene lugar en esta clase.'])
  })

  it('🔴 y si era de $0 pero «sólo con paquete», sí se dice que no se ve su pago (Codex D3 r1 #5)', async () => {
    const respiro = () => new Promise(r => setTimeout(r, 15))
    const { categoryId } = await prisma.product.findUniqueOrThrow({ where: { id: yogaId } })
    const { id: productId } = await prisma.product.create({
      data: { venueId, categoryId, sku: randomUUID(), name: 'Sólo con paquete', type: 'CLASS', price: 0, requireCreditForBooking: true },
    })
    await respiro()
    const [ana, clase] = [await nuevaClienta(), await nuevaClase(undefined, { productId })]
    expect((await inscribir(clase, { customerId: ana })).status).toBe(201)
    await respiro()
    await prisma.product.update({ where: { id: productId }, data: { price: 300 } })
    const r = await inscribir(clase, { customerId: ana, usePackage: true })
    expect([r.status, r.body.message]).toEqual([409, expect.stringContaining('no se ve su pago')])
  })

  it('apartó su lugar en línea y no lo ha pagado: lo dice, y «Agregar otro lugar» usa su paquete', async () => {
    const ana = await nuevaClienta()
    const saldo = await conPaquete(ana)
    const clase = await nuevaClase()
    await inscribir(clase, { customerId: ana })
    await prisma.reservation.updateMany({ where: { customerId: ana }, data: { status: 'PENDING', depositStatus: 'PENDING' } })
    const r = await inscribir(clase, { customerId: ana, usePackage: true })
    expect(r.status).toBe(409)
    expect(r.body).toMatchObject({
      code: 'ALREADY_ENROLLED',
      message:
        'Apartó su lugar en línea y no lo ha pagado; si no paga, se libera solo. Para darle lugar desde aquí, toca «Agregar otro lugar».',
    })
    const otro = await inscribir(clase, { customerId: ana, usePackage: true, addAnother: true })
    expect([otro.body.packageUse.used, await quedan(saldo)]).toEqual([true, 4])
    // Con uno pagado y otro sin pagar, manda el pagado.
    expect((await inscribir(clase, { customerId: ana, usePackage: true })).body.message).toBe(
      'Ya tiene lugar en esta clase, con su paquete «8 clases».',
    )
  })

  // hz:0e9fdf20:D15 (auditoría r1 #1): al vencer su pago ya no se le quita el lugar a quien llegó, así que no se manda a darle otro.
  it.each(['CHECKED_IN', 'COMPLETED'] as const)(
    'apartó en línea sin pagar y ya está adentro (%s): su lugar no se libera solo',
    async status => {
      const ana = await nuevaClienta()
      const clase = await nuevaClase()
      await inscribir(clase, { customerId: ana })
      await prisma.reservation.updateMany({ where: { customerId: ana }, data: { status, depositStatus: 'PENDING' } })
      const r = await inscribir(clase, { customerId: ana, usePackage: true })
      expect([r.status, r.body.message]).toEqual([409, 'Ya tiene lugar en esta clase y no se ve su pago. Si falta, cóbrala en «Cobrar».'])
    },
  )

  it('le pidieron un anticipo y no lo ha pagado: su lugar no se libera solo, así que no se manda a darle otro (hz:0e9fdf20:D1)', async () => {
    const ana = await nuevaClienta()
    const clase = await nuevaClase()
    const { id } = (await inscribir(clase, { customerId: ana })).body
    const anticipo = (data: Prisma.ReservationUncheckedUpdateInput) => prisma.reservation.update({ where: { id }, data })
    const pregunta = async () => (await inscribir(clase, { customerId: ana, usePackage: true })).body
    await anticipo({ depositAmount: 100, depositStatus: 'PENDING', depositRequestedAt: new Date() })
    const sinPago = {
      code: 'ALREADY_ENROLLED',
      message: 'Ya tiene lugar en esta clase y no se ve su pago. Si falta, cóbrala en «Cobrar».',
    }
    // Su liga sigue viva: cobrarle completo en la caja sería cobrarle dos veces.
    expect(await pregunta()).toMatchObject({
      code: 'ALREADY_ENROLLED',
      message: 'Ya tiene lugar en esta clase, con un anticipo de $100 que todavía no paga. Si le cobras aquí, primero quítale el anticipo.',
    })
    await anticipo({ depositStatus: 'PAID', depositPaidAt: new Date() })
    expect((await pregunta()).message).toBe('Ya tiene lugar en esta clase.')
    // Devolviéndose, ese dinero ya no la paga.
    await anticipo({ refundStatus: 'PENDING' })
    expect(await pregunta()).toMatchObject(sinPago)
    // Salvo que ya dijeran que en la caja se cobró, aunque su cuenta siga abierta por el total.
    await anticipo({ depositSettledAt: new Date() })
    expect((await pregunta()).message).toBe('Ya tiene lugar en esta clase.')
    await prisma.order.create({
      data: {
        venueId,
        reservationId: id,
        orderNumber: `D1-${RUN}-total`,
        subtotal: 100,
        taxAmount: 0,
        total: 100,
        paymentStatus: 'PENDING',
      },
    })
    expect((await pregunta()).message).toBe('Ya tiene lugar en esta clase.')
    await anticipo({ depositSettledAt: null })
    expect((await pregunta()).message).toContain(`su cuenta D1-${RUN}-total sigue sin cobrar`)
  })

  it('su lugar vino de un pase: lo dice, y si quedó en «No se presentó» no manda a un botón que ahí no sale', async () => {
    const ana = await nuevaClienta()
    const clase = await nuevaClase()
    const { id: reservationId } = (await inscribir(clase, { customerId: ana })).body
    const { id: connectionId } = await prisma.aggregatorConnection.create({
      data: { venueId, provider: 'TOTALPASS', externalPlaceId: `d3-${RUN}`, webhookToken: `d3-${RUN}`, status: 'ACTIVE' },
    })
    await prisma.aggregatorBooking.create({
      data: {
        connectionId,
        venueId,
        provider: 'TOTALPASS',
        reservationId,
        externalBookingId: `d3-${RUN}`,
        externalUserId: 'u',
        decision: 'ACCEPTED',
      },
    })
    const pregunta = async () => (await inscribir(clase, { customerId: ana, usePackage: true })).body
    expect(await pregunta()).toMatchObject({
      code: 'ALREADY_ENROLLED',
      message: 'Ya tiene lugar en esta clase, con su pase (TotalPass/Wellhub).',
    })
    await prisma.reservation.update({ where: { id: reservationId }, data: { status: 'NO_SHOW', noShowAt: new Date() } })
    expect(await pregunta()).toMatchObject({
      code: 'ALREADY_ENROLLED',
      message:
        'Quedó en «No se presentó» en esta clase. Vino de un pase (TotalPass/Wellhub): su falta no se corrige aquí y no hace falta agregar otro lugar.',
    })
  })

  it('quedó en «No se presentó»: manda a «Sí llegó», sin otro lugar ni otro descuento', async () => {
    const ana = await nuevaClienta()
    const saldo = await conPaquete(ana)
    const clase = await nuevaClase()
    const id = await reservadaEnLinea(ana, clase, saldo)
    await prisma.reservation.update({ where: { id }, data: { status: 'NO_SHOW', noShowAt: new Date() } })
    const r = await inscribir(clase, { customerId: ana, usePackage: true })
    expect(r.status).toBe(409)
    expect(r.body).toMatchObject({
      code: 'ALREADY_ENROLLED',
      message: 'Quedó en «No se presentó» en esta clase. Si ya llegó, toca «Sí llegó» en la lista.',
    })
    expect([await quedan(saldo), (await reservas(ana)).length]).toEqual([4, 1])
  })

  it('el último crédito y dos clases a la vez: una lo usa y la otra dice que ya no tiene', async () => {
    const ana = await nuevaClienta()
    const saldo = await conPaquete(ana, { quedan: 1 })
    const [a, b] = [await nuevaClase(), await nuevaClase(new Date(Date.now() + 5 * H))]
    const respuestas = await Promise.all([a, b].map(c => inscribir(c, { customerId: ana, usePackage: true }, randomUUID())))
    expect(respuestas.map(r => r.status)).toEqual([201, 201])
    expect(respuestas.map(r => r.body.packageUse.used).sort()).toEqual([false, true])
    expect(await quedan(saldo)).toBe(0)
  })

  const hoyA = (hora: number) => new Date(venueStartOfDay(ZONA).getTime() + hora * H)
  /** Descontada a mano desde la ficha: sin reserva. */
  const aMano = async (customerId: string, saldo: string, quantity = -1, haceHoras = 0) => {
    const { creditPackPurchaseId } = await prisma.creditItemBalance.update({
      where: { id: saldo },
      data: { remainingQuantity: { increment: quantity } },
    })
    await prisma.creditTransaction.create({
      data: {
        venueId,
        customerId,
        creditPackPurchaseId,
        creditItemBalanceId: saldo,
        type: quantity < 0 ? 'REDEEM' : 'ADJUST',
        quantity,
        createdAt: new Date(Date.now() - haceHoras * H),
      },
    })
  }

  it('ya se le descontó a mano hace rato: se pregunta si fue por esta clase, sea hoy o mañana', async () => {
    const ana = await nuevaClienta()
    const saldo = await conPaquete(ana, { quedan: 2 })
    await aMano(ana, saldo)
    for (const hora of [23, 34]) {
      const r = await inscribir(await nuevaClase(hoyA(hora)), { customerId: ana, usePackage: true })
      expect(r.status).toBe(409)
      expect(r.body.code).toBe('ALREADY_REDEEMED')
      expect(r.body.message).toMatch(/^A las .+ se le descontó 1 clase a mano\. ¿Fue por esta clase\?$/)
    }
    expect([await quedan(saldo), (await reservas(ana)).length]).toEqual([1, 0])

    // «Sí»: sólo su lugar.
    const si = await inscribir(await nuevaClase(hoyA(23)), { customerId: ana })
    expect([si.status, await quedan(saldo)]).toEqual([201, 1])
    // «No, es otra»: usa su paquete.
    const no = await inscribir(await nuevaClase(hoyA(34)), { customerId: ana, usePackage: true, addAnother: true })
    expect(no.body.packageUse.message).toBe('Se usó 1 clase de «8 clases»: era la última.')
  })

  it('la última se la descontaron a mano: pregunta, no dice «No tiene un paquete»', async () => {
    const ana = await nuevaClienta()
    await aMano(ana, await conPaquete(ana, { quedan: 1 }))
    expect((await inscribir(await nuevaClase(), { customerId: ana, usePackage: true })).body.code).toBe('ALREADY_REDEEMED')
  })

  it('una clase regalada a mano antes no tapa el descuento que vino después: se pregunta', async () => {
    const ana = await nuevaClienta()
    const saldo = await conPaquete(ana)
    await aMano(ana, saldo, 1, 3)
    await aMano(ana, saldo, -1, 1)
    expect((await inscribir(await nuevaClase(), { customerId: ana, usePackage: true })).body.code).toBe('ALREADY_REDEEMED')
  })

  it('el descuento a mano ya se corrigió, o fue hace más de 12 horas: sí se usa el paquete', async () => {
    const [ana, eva] = [await nuevaClienta(), await nuevaClienta('Eva')]
    const [deAna, deEva] = [await conPaquete(ana), await conPaquete(eva)]
    await aMano(ana, deAna, -1)
    await aMano(ana, deAna, 1)
    await aMano(eva, deEva, -1, 13)
    for (const c of [ana, eva])
      expect((await inscribir(await nuevaClase(hoyA(23)), { customerId: c, usePackage: true })).body.packageUse.used).toBe(true)
  })
})

/** Una reserva hecha por la página y pagada con el paquete, por el canje real. */
async function reservadaEnLinea(customerId: string, classSessionId: string, saldo: string) {
  const { startsAt, endsAt, productId } = await prisma.classSession.findUniqueOrThrow({ where: { id: classSessionId } })
  const confirmationCode = `D3${randomUUID().slice(0, 12)}`
  const { id } = await prisma.reservation.create({
    data: {
      venueId,
      customerId,
      confirmationCode,
      classSessionId,
      productId,
      startsAt,
      endsAt,
      blockedEndsAt: endsAt,
      duration: 60,
      status: 'CONFIRMED',
      channel: 'WEB',
    },
  })
  await prisma.$transaction(tx =>
    redeemCreditsForReservation(tx, {
      venueId,
      reservationId: id,
      confirmationCode,
      balanceIds: [saldo],
      creditsPerBalance: 1,
      customerId,
    }),
  )
  return id
}

describe('D3 · quitar a quien se inscribió por error', () => {
  const inscrita = async () => {
    const ana = await nuevaClienta()
    const saldo = await conPaquete(ana)
    const clase = await nuevaClase()
    const { body } = await inscribir(clase, { customerId: ana, usePackage: true })
    expect(await quedan(saldo)).toBe(4)
    return { ana, saldo, clase, id: body.id as string }
  }

  it('recién inscrita, su clase regresa completa aunque falte 1 hora', async () => {
    const { saldo, clase, id } = await inscrita()
    expect((await quitar(clase, id)).status).toBe(204)
    expect(await quedan(saldo)).toBe(5)
  })

  it('también si la cancelan desde la ficha de la reserva', async () => {
    const { saldo, id } = await inscrita()
    expect((await cancelar(id)).status).toBe(200)
    expect(await quedan(saldo)).toBe(5)
  })

  it('y se puede volver a inscribir, con otro descuento', async () => {
    const { ana, saldo, clase, id } = await inscrita()
    await quitar(clase, id)
    expect((await inscribir(clase, { customerId: ana, usePackage: true })).body.packageUse.used).toBe(true)
    expect(await quedan(saldo)).toBe(4)
  })

  it('pasados 15 minutos manda la política del negocio', async () => {
    const { saldo, clase, id } = await inscrita()
    await prisma.reservation.update({ where: { id }, data: { confirmedAt: new Date(Date.now() - 16 * 60_000) } })
    expect((await quitar(clase, id)).status).toBe(204)
    expect(await quedan(saldo)).toBe(4)
  })

  it('la que reservó ella por la página sigue la política aunque sea reciente', async () => {
    const ana = await nuevaClienta()
    const saldo = await conPaquete(ana)
    const clase = await nuevaClase()
    const id = await reservadaEnLinea(ana, clase, saldo)
    expect((await quitar(clase, id)).status).toBe(204)
    expect(await quedan(saldo)).toBe(4)
  })
})

describe('D3 · lo que la tablet necesita saber', () => {
  const leer = async (claseId: string) =>
    (await request(server).get(`/api/v1/dashboard/venues/${venueId}/class-sessions/${claseId}`).set('Authorization', `Bearer ${sesion()}`))
      .body.acceptsPackages

  it('si la clase se vende con paquetes: en venta, o retirado pero alguien todavía lo tiene', async () => {
    const productId = await otraClase()
    const clase = await nuevaClase(undefined, { productId })
    expect(await leer(clase)).toBe(false)
    const saldo = await conPaquete(await nuevaClienta(), { productId })
    expect(await leer(clase)).toBe(true)
    await prisma.creditPack.updateMany({ where: { items: { some: { productId } } }, data: { active: false } })
    expect(await leer(clase)).toBe(true)
    // La dueña le quitó esta clase al paquete: quien ya lo compró la conserva.
    await prisma.creditPackItem.deleteMany({ where: { productId } })
    expect(await leer(clase)).toBe(true)
    // Vencido con clases sin usar sigue ACTIVE en la base: ya no cuenta.
    const suya = { itemBalances: { some: { id: saldo } } }
    await prisma.creditPackPurchase.updateMany({ where: suya, data: { expiresAt: new Date(Date.now() - DIA) } })
    expect(await leer(clase)).toBe(false)
    await prisma.creditPackPurchase.updateMany({ where: suya, data: { expiresAt: null, status: 'EXHAUSTED' } })
    expect(await leer(clase)).toBe(false)
  })

  it('una clase gratis no lo ofrece aunque un paquete la cubra', async () => {
    const productId = await otraClase({ price: new Prisma.Decimal(0) })
    await conPaquete(await nuevaClienta(), { productId })
    expect(await leer(await nuevaClase(undefined, { productId }))).toBe(false)
  })

  it('una lista vieja con la ficha que se juntó con otra: inscribe a la que quedó, con su paquete', async () => {
    const [vieja, queda] = [await nuevaClienta(), await nuevaClienta()]
    const saldo = await conPaquete(queda)
    await prisma.customer.update({ where: { id: vieja }, data: { active: false, juntadaConId: queda } })
    const r = await inscribir(await nuevaClase(), { customerId: vieja, usePackage: true }, randomUUID())
    expect(r.status).toBe(201)
    expect([r.body.customer.id, await quedan(saldo)]).toEqual([queda, 4])
  })
})

describe('D3 · lo que no cambia', () => {
  it('sin la marca (app vieja, iOS) no se descuenta ni se contesta nada nuevo', async () => {
    const ana = await nuevaClienta()
    const saldo = await conPaquete(ana)
    const r = await inscribir(await nuevaClase(), { customerId: ana, guestName: 'Ana' })
    expect(r.status).toBe(201)
    expect(r.body).not.toHaveProperty('packageUse')
    expect(r.body).toMatchObject({ status: 'CONFIRMED', partySize: 1 })
    expect(await quedan(saldo)).toBe(5)
  })

  it('clase llena: 409, sin reserva y sin descuento', async () => {
    const ana = await nuevaClienta()
    const saldo = await conPaquete(ana)
    const clase = await nuevaClase(undefined, { capacity: 1 })
    await inscribir(clase, { guestName: 'Eva' })
    expect((await inscribir(clase, { customerId: ana, usePackage: true })).status).toBe(409)
    expect([await quedan(saldo), (await reservas(ana)).length]).toEqual([5, 0])
  })
})
