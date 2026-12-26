/**
 * hz:dfe25992:D27 · Qué mesas necesita otra reserva a una hora EXACTA. Lo que se dice libre se puede guardar y lo que se dice reservado
 * se rechaza: se compara contra `createReservation`, no contra una lista de horarios.
 */
import prisma from '@/utils/prismaClient'
import { createReservation, mesasReservadas } from '@/services/dashboard/reservation.dashboard.service'

jest.mock('@/communication/rabbitmq/gcal-push-consumer', () => ({
  __esModule: true,
  publishPushNotification: jest.fn().mockResolvedValue(undefined),
}))

const clave = `d27-mesas-${process.pid}-${Date.now()}`
let organizationId: string
let venueId: string
let otroVenueId: string
let mesa1: string
let mesa2: string
let conBuffer: string

// 48 h adelante, a las 23:00 UTC: fuera del horario de fábrica de Reservaciones (9:00 a 22:00).
const base = new Date(Date.now() + 48 * 3_600_000)
base.setUTCHours(23, 0, 0, 0)
const a = (minutos: number) => new Date(base.getTime() + minutos * 60_000)
const reservar = (tableId: string, desde: number, duration: number) =>
  createReservation(venueId, { startsAt: a(desde), endsAt: a(desde + duration), duration, tableId }, { writeOrigin: 'DASHBOARD' })

async function limpiar() {
  if (!organizationId) return
  const deEsta = { where: { venue: { organizationId } } }
  await prisma.reservation.deleteMany(deEsta)
  await prisma.table.deleteMany(deEsta)
  await prisma.area.deleteMany(deEsta)
  await prisma.product.deleteMany(deEsta)
  await prisma.menuCategory.deleteMany(deEsta)
  await prisma.venue.deleteMany({ where: { organizationId } })
  await prisma.organization.deleteMany({ where: { id: organizationId } })
}

beforeAll(async () => {
  organizationId = (
    await prisma.organization.create({ data: { name: clave, slug: clave, email: `${clave}@example.test`, phone: '5500000000' } })
  ).id
  const venue = (s: string) =>
    prisma.venue.create({ data: { organizationId, name: `${clave}-${s}`, slug: `${clave}-${s}`, timezone: 'UTC' } })
  venueId = (await venue('a')).id
  otroVenueId = (await venue('b')).id
  await prisma.reservationSettings.create({ data: { venueId, defaultDurationMin: 90, googleCalendarPushEnabled: false } })
  const area = await prisma.area.create({ data: { venueId, name: 'Salón' } })
  const mesa = (number: string) =>
    prisma.table.create({ data: { venueId, areaId: area.id, number, capacity: 4, qrCode: `${clave}-${number}` } })
  mesa1 = (await mesa('1')).id
  mesa2 = (await mesa('2')).id
  const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Servicios', slug: clave, availableDays: [] } })
  conBuffer = (
    await prisma.product.create({
      data: {
        venueId,
        categoryId: categoria.id,
        sku: clave,
        name: 'Cena',
        type: 'APPOINTMENTS_SERVICE',
        duration: 60,
        bufferAfterMin: 30,
        price: 100,
        tags: [],
        allergens: [],
      },
    })
  ).id
})
beforeEach(() => prisma.reservation.deleteMany({ where: { venueId } }))
afterAll(limpiar)

describe('mesasReservadas', () => {
  it('a cualquier minuto, también fuera del horario de reservaciones: justo lo que crear acepta o rechaza', async () => {
    await reservar(mesa1, 0, 67) // 23:00–00:07
    expect((await mesasReservadas(venueId, { startsAt: a(66), duration: 60 })).tableIds).toEqual([mesa1])
    await expect(reservar(mesa1, 66, 60)).rejects.toMatchObject({ statusCode: 409 })
    // En cuanto se desocupa ya está libre, sin esperar al siguiente horario.
    expect((await mesasReservadas(venueId, { startsAt: a(67), duration: 60 })).tableIds).toEqual([])
    await reservar(mesa1, 67, 60)
  })

  it('una reserva que empieza más tarde también la necesita; sin duración, cuenta lo que aparta el negocio (90 min)', async () => {
    await reservar(mesa2, 80, 60)
    expect((await mesasReservadas(venueId, { startsAt: a(0), duration: 60 })).tableIds).toEqual([])
    expect((await mesasReservadas(venueId, { startsAt: a(0) })).tableIds).toEqual([mesa2])
    // 60 del servicio + 30 para dejarla lista.
    expect((await mesasReservadas(venueId, { startsAt: a(0), duration: 60, productId: conBuffer })).tableIds).toEqual([mesa2])
  })

  it('al editar, el rato es el de esa reserva y ella misma no cuenta', async () => {
    const r = await reservar(mesa1, 0, 60)
    await reservar(mesa2, 30, 60)
    expect((await mesasReservadas(venueId, { reservationId: r.id })).tableIds).toEqual([mesa2])
    await expect(mesasReservadas(otroVenueId, { reservationId: r.id })).rejects.toMatchObject({ statusCode: 404 })
  })

  it('las reservas de mesa que nadie ha sentado se cuentan aparte; una cita que el negocio ofrece no ocupa mesa', async () => {
    const sinMesa = (partySize: number, productId?: string) =>
      createReservation(venueId, { startsAt: a(0), endsAt: a(60), duration: 60, partySize, productId }, { writeOrigin: 'DASHBOARD' })
    await sinMesa(2)
    await sinMesa(5)
    await sinMesa(1, conBuffer)
    // Un servicio que el DUEÑO ya apagó: RECEPCIÓN lo eligió porque su tablet se lo pedía, y es una reserva de mesa.
    const { categoryId } = await prisma.product.findUniqueOrThrow({ where: { id: conBuffer } })
    const apagado = await prisma.product.create({
      data: { venueId, categoryId, sku: `${clave}-x`, name: 'Mesa', type: 'APPOINTMENTS_SERVICE', price: 0, tags: [], allergens: [] },
    })
    await sinMesa(3, apagado.id)
    await prisma.product.update({ where: { id: apagado.id }, data: { active: false } })
    await reservar(mesa1, 0, 60)
    expect(await mesasReservadas(venueId, { startsAt: a(30), duration: 60 })).toEqual({
      tableIds: [mesa1],
      sinMesa: { reservas: 3, personas: 10 },
    })
  })

  it('ni las canceladas ni las de otra sucursal', async () => {
    const r = await reservar(mesa1, 0, 60)
    expect((await mesasReservadas(otroVenueId, { startsAt: a(0), duration: 60 })).tableIds).toEqual([])
    await prisma.reservation.update({ where: { id: r.id }, data: { status: 'CANCELLED' } })
    expect((await mesasReservadas(venueId, { startsAt: a(0), duration: 60 })).tableIds).toEqual([])
  })
})
