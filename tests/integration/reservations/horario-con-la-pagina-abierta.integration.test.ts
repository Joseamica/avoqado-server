/**
 * hz:7adb287b:D1: la clienta cargó las horas y el dueño adelantó el cierre (o apagó el día) antes de que ella tocara la suya: ya no se
 * aparta ni se reserva desde la página. Recepción sí puede apuntar fuera de horario, a propósito.
 * hz:7adb287b:D4: la página sabe si el horario lo puso el dueño o es el de fábrica.
 */
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import request from 'supertest'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import { Prisma } from '@prisma/client'
import * as reservationService from '@/services/dashboard/reservation.dashboard.service'
import { otroDia } from '@/services/reservation/ratoAbierto'

const mockCorreo = jest.fn(async () => true)
jest.mock('@/services/email.service', () => ({ __esModule: true, default: new Proxy({}, { get: () => mockCorreo }) }))
jest.mock(
  '@/services/whatsapp.service',
  () => new Proxy({ __esModule: true }, { get: (o: any, k) => o[k] ?? jest.fn(async () => undefined) }),
)
jest.mock('@/communication/rabbitmq/gcal-push-consumer', () => ({
  __esModule: true,
  publishPushNotification: jest.fn().mockResolvedValue(undefined),
}))

const RUN = Date.now()
const TZ = 'America/Mexico_City'
const slug = `itest-horario-${RUN}`
const DIAS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']
const fecha = otroDia(formatInTimeZone(new Date(RUN), TZ, 'yyyy-MM-dd'), 7)
let orgId: string | undefined
let venueId: string | undefined
let productId: string
let n = 0

const a = (hora: string) => {
  const inicio = fromZonedTime(`${fecha}T${hora}:00`, TZ)
  return { startsAt: inicio.toISOString(), endsAt: new Date(inicio.getTime() + 3_600_000).toISOString() }
}
const publico = (metodo: 'get' | 'post', ruta: string) => {
  const cliente = request(app)
  return cliente[metodo](`/api/v1/public/venues/${slug}${ruta}`).set('cf-connecting-ip', `10.82.${Math.floor(++n / 250)}.${n % 250}`)
}
const ponerHorario = (cierra: string, enabled = true) =>
  prisma.reservationSettings.update({
    where: { venueId },
    data: { operatingHours: Object.fromEntries(DIAS.map(d => [d, { enabled, ranges: [{ open: '09:00', close: cierra }] }])) },
  })
const apartar = (hora: string) => publico('post', '/reservations/hold').send({ productIds: [productId], partySize: 1, ...a(hora) })
const reservar = (hora: string, mas: object = {}) =>
  publico('post', '/reservations').send({
    guestName: 'Ana',
    guestPhone: '5500000000',
    productId,
    duration: 60,
    partySize: 1,
    ...a(hora),
    ...mas,
  })
const lista = async () => {
  const r = await publico('get', `/availability?date=${fecha}&duration=60&productId=${productId}&type=appointment`)
  return r.body.slots.map((s: { startsAt: string }) => formatInTimeZone(new Date(s.startsAt), TZ, 'HH:mm')) as string[]
}
const guardadas = async () => [await prisma.reservation.count({ where: { venueId } }), await prisma.slotHold.count({ where: { venueId } })]

beforeAll(async () => {
  const org = await prisma.organization.create({ data: { name: slug, phone: '5550000000', email: `${slug}@test.mx` } })
  orgId = org.id
  venueId = (
    await prisma.venue.create({ data: { name: slug, slug, organizationId: org.id, timezone: TZ, status: 'ACTIVE', seatCapExempt: true } })
  ).id
  await prisma.reservationSettings.create({
    data: { venueId, publicBookingEnabled: true, minNoticeMin: 0, maxAdvanceDays: 60, capacityMode: 'pacing', pacingMaxPerSlot: 1 },
  })
  const cat = await prisma.menuCategory.create({ data: { venueId, name: 'Servicios', slug: `servicios-${RUN}` } })
  productId = (
    await prisma.product.create({
      data: {
        venueId,
        categoryId: cat.id,
        name: 'Facial',
        sku: `FACIAL-${RUN}`,
        price: 100,
        availableOnline: true,
        type: 'APPOINTMENTS_SERVICE',
        duration: 60,
      },
    })
  ).id
})
afterEach(async () => {
  if (!venueId) return
  await prisma.reservation.deleteMany({ where: { venueId } })
  await prisma.slotHold.deleteMany({ where: { venueId } })
})
afterAll(async () => {
  if (venueId) {
    await prisma.product.deleteMany({ where: { venueId } })
    await prisma.menuCategory.deleteMany({ where: { venueId } })
    await prisma.activityLog.deleteMany({ where: { venueId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
  }
  if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
})

describe('D1: el horario cambió con la página abierta', () => {
  it('🔴 el dueño adelanta el cierre: ni se aparta ni se reserva sin apartado', async () => {
    await ponerHorario('22:00')
    expect(await lista()).toContain('20:00')
    await ponerHorario('18:00')
    for (const r of [await apartar('20:00'), await reservar('20:00')]) {
      expect([r.status, r.body.message]).toEqual([409, 'Este horario ya no está disponible. Por favor elige otro horario.'])
    }
    expect(await guardadas()).toEqual([0, 0])
  })

  it('🔴 el dueño apaga el día: 409 por las dos puertas', async () => {
    await ponerHorario('22:00', false)
    expect([(await apartar('12:00')).status, (await reservar('12:00')).status]).toEqual([409, 409])
    expect(await guardadas()).toEqual([0, 0])
  })

  it('la última hora que enseña la lista sí entra, con apartado y sin él', async () => {
    await ponerHorario('18:00')
    expect((await lista()).at(-1)).toBe('17:00')
    const hold = await apartar('17:00')
    expect(hold.status).toBe(201)
    expect((await reservar('17:00', { holdId: hold.body.holdId })).status).toBe(201)
    await prisma.reservation.deleteMany({ where: { venueId } })
    expect((await reservar('17:00')).status).toBe(201)
  })

  it('🔴 dos servicios y el dueño alarga uno: ya no cabe antes del cierre, 409 por las dos puertas', async () => {
    await ponerHorario('18:00')
    const facial = await prisma.product.findUniqueOrThrow({
      where: { id: productId },
      select: { venueId: true, categoryId: true, name: true, price: true, type: true, availableOnline: true },
    })
    const [uno, dos] = await Promise.all(
      ['A', 'B'].map(x => prisma.product.create({ data: { ...facial, sku: `${x}-${RUN}`, duration: 30 } })),
    )
    const productIds = [uno.id, dos.id]
    const pedir = () => publico('post', '/reservations/hold').send({ productIds, partySize: 1, ...a('17:00') })
    const antes = await pedir()
    expect(antes.status).toBe(201)
    await prisma.slotHold.deleteMany({ where: { venueId } })
    await prisma.product.update({ where: { id: dos.id }, data: { duration: 60 } })
    expect([(await pedir()).status, (await reservar('17:00', { productId: undefined, productIds })).status]).toEqual([409, 409])
    expect(await guardadas()).toEqual([0, 0])
  })

  it('🔴 cambiar su cita por la liga, sin apartado, a una hora ya cerrada: 409 y se queda donde estaba', async () => {
    await ponerHorario('18:00')
    const { body: cita } = await reservar('12:00')
    const mover = (hora: string) => publico('post', `/reservations/${cita.cancelSecret}/reschedule`).send({ startsAt: a(hora).startsAt })
    expect((await mover('20:00')).status).toBe(409)
    expect((await prisma.reservation.findFirstOrThrow({ where: { venueId } })).startsAt.toISOString()).toBe(a('12:00').startsAt)
    expect((await mover('17:00')).status).toBe(200)
  })

  it('si ya la había apartado cuando el dueño cambió el horario, su lugar se respeta', async () => {
    await ponerHorario('22:00')
    const hold = await apartar('20:00')
    await ponerHorario('18:00')
    expect((await reservar('20:00', { holdId: hold.body.holdId })).status).toBe(201)
  })

  it('recepción sí apunta fuera de horario', async () => {
    await ponerHorario('18:00')
    const { startsAt, endsAt } = a('20:00')
    const cita = await reservationService.createReservation(
      venueId!,
      {
        startsAt: new Date(startsAt),
        endsAt: new Date(endsAt),
        duration: 60,
        productId,
        partySize: 1,
        guestName: 'Ana',
        channel: 'DASHBOARD',
      },
      { writeOrigin: 'DASHBOARD' },
    )
    expect(cita.id).toBeTruthy()
  })
})

describe('D4: la página sabe de quién es el horario', () => {
  it('de fábrica: false, y el horario viene como siempre; puesto por el dueño: true', async () => {
    await prisma.reservationSettings.update({ where: { venueId }, data: { operatingHours: Prisma.DbNull } })
    const info = async () => {
      const { body } = await publico('get', '/info')
      return [body.operatingHoursSetByVenue, body.operatingHours.sunday.enabled]
    }
    expect(await info()).toEqual([false, false])
    await ponerHorario('18:00')
    expect(await info()).toEqual([true, true])
  })
})
