/**
 * hz:0e9fdf20:D11, contra Postgres REAL: la terminal encuentra y cobra la cuenta que nace al marcar la llegada de una cita.
 *
 * Esa cuenta no tiene mesa ni es un folio de la tienda, así que en un negocio con sólo terminal no salía en ninguna pantalla. La misma lista
 * trae las de «Pagar después», que tenían el mismo hueco desde que se quitó «Órdenes».
 *
 * Correr: npx jest --selectProjects integration --testPathPattern cuentas-por-cobrar --ci
 */
import request from 'supertest'
import { Prisma } from '@prisma/client'
import app from '@/app'
import { generateAccessToken } from '@/jwt.service'
import prisma from '@/utils/prismaClient'
import { checkInReservationAndOpenOrder } from '@/services/reservation/checkIn.service'
import { cuentasPorCobrar, TOPE_DE_CUENTAS } from '@/services/tpv/cuentasPorCobrar.service'
import { recordOrderPayment } from '@/services/tpv/payment.tpv.service'
import {
  asegurarBaseDePrueba,
  borrarMundoComisiones,
  categoria,
  cobro,
  crearMundoComisiones,
  type MundoComisiones,
} from '../commission/_mundoComisiones'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))

let m: MundoComisiones
let n = 0

beforeAll(asegurarBaseDePrueba)
beforeEach(async () => {
  m = await crearMundoComisiones('cuentas-por-cobrar')
})
afterEach(async () => {
  if (!m?.venueId) return
  await prisma.orderCustomer.deleteMany({ where: { order: { venueId: m.venueId } } })
  await prisma.reservation.deleteMany({ where: { venueId: m.venueId } })
  await prisma.order.updateMany({ where: { venueId: m.venueId }, data: { tableId: null } })
  await prisma.table.deleteMany({ where: { venueId: m.venueId } })
  await prisma.area.deleteMany({ where: { venueId: m.venueId } })
  await borrarMundoComisiones(m)
  await prisma.customer.deleteMany({ where: { venueId: m.venueId } })
})

const clienta = async (firstName = 'Lucía', lastName = 'Pérez') =>
  (await prisma.customer.create({ data: { venueId: m.venueId, firstName, lastName } })).id

/** Una cuenta abierta de $200, sin mesa ni cliente; cada prueba cambia lo suyo. */
async function cuenta(extra: Partial<Prisma.OrderUncheckedCreateInput> = {}, cliente?: string): Promise<string> {
  const { id } = await prisma.order.create({
    data: {
      venueId: m.venueId,
      orderNumber: `ORD-0${String(++n).padStart(12, '0')}`,
      subtotal: 200,
      total: 200,
      taxAmount: 0,
      remainingBalance: 200,
      contratoDePrecio: 'IVA_INCLUIDO',
      ...extra,
      ...(cliente && { orderCustomers: { create: { customerId: cliente, isPrimary: true } } }),
    },
  })
  return id
}
const ids = async (filtro = {}) => (await cuentasPorCobrar(m.venueId, filtro)).cuentas.map(c => c.id)

async function citaConLlegada(quien: Record<string, unknown>) {
  const startsAt = new Date(Date.now() + 3600_000)
  const producto = await prisma.product.create({
    data: {
      venueId: m.venueId,
      categoryId: await categoria(m),
      name: 'Corte',
      sku: `${m.key}-${++n}`,
      price: 350,
      type: 'APPOINTMENTS_SERVICE',
    },
  })
  const reserva = await prisma.reservation.create({
    data: {
      venueId: m.venueId,
      confirmationCode: `${m.key}-${++n}`,
      startsAt,
      endsAt: startsAt,
      blockedEndsAt: startsAt,
      duration: 60,
      status: 'CONFIRMED',
      productId: producto.id,
      ...quien,
    },
  })
  const llegada = await checkInReservationAndOpenOrder({
    reservationId: reserva.id,
    venueId: m.venueId,
    actor: { type: 'HUMAN', staffId: m.owner },
    source: 'DASHBOARD',
    now: new Date(),
  })
  expect(llegada).toMatchObject({ orderCreated: true })
  return { orderId: llegada.orderId!, startsAt }
}

describe('cuentas por cobrar en la terminal (hz:0e9fdf20:D11)', () => {
  it('trae la cuenta de la cita que ya llegó, con su nombre, hora, servicio y lo que falta', async () => {
    const { orderId, startsAt } = await citaConLlegada({ guestName: 'Ana García' })
    const { cuentas, total } = await cuentasPorCobrar(m.venueId, {})
    expect(total).toBe(1)
    expect(cuentas[0]).toMatchObject({
      id: orderId,
      nombre: 'Ana García',
      citaAt: startsAt,
      productos: ['Corte'],
      totalDeProductos: 1,
      saldoCents: 35000,
    })
  })

  it('si la cita es de una clienta registrada, sale su nombre', async () => {
    await citaConLlegada({ customerId: await clienta() })
    expect((await cuentasPorCobrar(m.venueId, {})).cuentas[0].nombre).toBe('Lucía Pérez')
  })

  it('con un abono, lo que falta y no el total', async () => {
    const { orderId } = await citaConLlegada({ guestName: 'Ana' })
    await cobro(m, orderId, 100)
    await prisma.order.update({ where: { id: orderId }, data: { paymentStatus: 'PARTIAL' } })
    expect((await cuentasPorCobrar(m.venueId, {})).cuentas[0].saldoCents).toBe(25000)
  })

  it('con el anticipo pagado en línea ya aplicado al llegar, sólo lo que falta', async () => {
    await citaConLlegada({ guestName: 'Ana', depositStatus: 'PAID', depositAmount: 150, depositPaidAt: new Date() })
    expect((await cuentasPorCobrar(m.venueId, {})).cuentas[0].saldoCents).toBe(20000)
  })

  it('trae «Pagar después» y la cuenta vieja con cliente que no dice cómo se iba a cobrar', async () => {
    const quien = await clienta()
    const fiado = await cuenta({ payLater: true }, quien)
    const vieja = await cuenta({ payLater: null }, quien)
    expect((await ids()).sort()).toEqual([fiado, vieja].sort())
  })

  it('no trae lo que se cobra en otra pantalla o ya no se cobra', async () => {
    const quien = await clienta()
    const mesa = await prisma.table.create({
      data: {
        venue: { connect: { id: m.venueId } },
        area: { create: { venueId: m.venueId, name: 'Salón' } },
        number: '1',
        capacity: 4,
        qrCode: `${m.key}-mesa`,
      },
    })
    await cuenta({ payLater: true, tableId: mesa.id }, quien)
    await cuenta({ payLater: true, status: 'CANCELLED' }, quien)
    await cuenta({ payLater: true, paymentStatus: 'PAID' }, quien)
    await cuenta({ payLater: true, source: 'KIOSK' }, quien)
    await cuenta({ payLater: false }, quien) // la tarjeta falló en una venta del momento: no es deuda
    await cuenta() // una venta de «Cobrar» que nadie terminó
    await prisma.onlineOrder.create({
      data: {
        venueId: m.venueId,
        orderId: await cuenta({ payLater: true }, quien),
        trackingToken: `${m.key}-folio`,
        paymentMode: 'PAY_AT_PICKUP',
        acceptDeadlineAt: new Date(),
      },
    }) // un pedido de la tienda: se cobra en «Pedidos por pagar»
    await cuenta({ payLater: true, subtotal: 0, total: 0, remainingBalance: 0 }, quien) // la clase que pagó con su paquete nace en $0
    expect(await cuentasPorCobrar(m.venueId, {})).toEqual({ cuentas: [], total: 0 })
  })

  it('no trae las de otra sucursal, tampoco pidiéndolas por su id', async () => {
    const ajena = await cuenta({ payLater: true }, await clienta())
    const otra = await crearMundoComisiones('cuentas-otra')
    try {
      expect((await cuentasPorCobrar(otra.venueId, { orderId: ajena })).cuentas).toEqual([])
    } finally {
      await borrarMundoComisiones(otra)
    }
  })

  it('busca por nombre (el de la cuenta o el de la clienta) y por folio', async () => {
    const lucia = await cuenta({ payLater: true }, await clienta())
    const { orderId: ana } = await citaConLlegada({ guestName: 'Ana García' })
    const folio = (await prisma.order.findUniqueOrThrow({ where: { id: lucia } })).orderNumber
    expect(await ids({ q: 'garcía' })).toEqual([ana])
    expect(await ids({ q: 'lucía pérez' })).toEqual([lucia])
    expect(await ids({ q: folio.slice(-6) })).toEqual([lucia])
    expect(await ids({ orderId: ana })).toEqual([ana])
  })

  it('busca por teléfono a quien reservó como invitada y a la clienta registrada', async () => {
    const { orderId: invitada } = await citaConLlegada({ guestName: 'Ana García', guestPhone: '+52 55 4000 1234' })
    const registrada = await cuenta(
      { payLater: true },
      (await prisma.customer.create({ data: { venueId: m.venueId, firstName: 'Lucía', phone: '5540009876' } })).id,
    )
    expect(await ids({ q: '55 4000 1234' })).toEqual([invitada])
    expect(await ids({ q: '1234' })).toEqual([invitada])
    expect(await ids({ q: '5540009876' })).toEqual([registrada])
  })

  it('con más del tope trae las más nuevas y dice cuántas hay', async () => {
    const quien = await clienta()
    for (let i = 0; i < TOPE_DE_CUENTAS + 2; i++) await cuenta({ payLater: true, createdAt: new Date(Date.UTC(2026, 11, 1, 0, i)) }, quien)
    const { cuentas, total } = await cuentasPorCobrar(m.venueId, {})
    expect(total).toBe(TOPE_DE_CUENTAS + 2)
    expect(cuentas).toHaveLength(TOPE_DE_CUENTAS)
    expect(cuentas[0].createdAt > cuentas[1].createdAt).toBe(true)
  })
  it('por la ruta de la terminal: la ve quien trabaja ahí, sólo de su sucursal, y al cobrarla entera deja de salir', async () => {
    const { orderId } = await citaConLlegada({ guestName: 'Ana García' })
    const token = generateAccessToken(m.owner, m.orgId, m.venueId, 'OWNER')
    const pedir = (venueId: string, query = {}) =>
      request(app).get(`/api/v1/tpv/venues/${venueId}/cuentas-por-cobrar`).query(query).set('Authorization', `Bearer ${token}`)

    const { status, body } = await pedir(m.venueId, { q: 'ana' })
    expect(status).toBe(200)
    expect(body.data).toMatchObject({ total: 1, cuentas: [{ id: orderId, saldoCents: 35000 }] })
    expect((await pedir('cmy3aa1ik0002gt5kce6oyz2k')).status).toBe(403)
    expect((await pedir(m.venueId, { q: 'x'.repeat(61) })).status).toBe(400)

    await recordOrderPayment(
      m.venueId,
      orderId,
      {
        venueId: m.venueId,
        amount: 35000,
        tip: 0,
        status: 'COMPLETED',
        method: 'CASH',
        source: 'TPV',
        splitType: 'FULLPAYMENT',
        staffId: m.owner,
        paidProductsId: [],
        currency: 'MXN',
        idempotencyKey: `${m.key}-cobro`,
      } as never,
      m.owner,
    )
    expect((await pedir(m.venueId, { orderId })).body.data).toEqual({ cuentas: [], total: 0 })
    expect(await prisma.order.findUnique({ where: { id: orderId }, select: { paymentStatus: true } })).toEqual({ paymentStatus: 'PAID' })
  })
})
