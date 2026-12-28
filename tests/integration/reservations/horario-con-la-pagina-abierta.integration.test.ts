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
let categoryId: string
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
  categoryId = cat.id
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

  const nuevos = (...tipos: { type: string; duration: number }[]) =>
    Promise.all(
      tipos.map(t =>
        prisma.product.create({
          data: {
            venueId: venueId!,
            categoryId,
            name: 'Otro',
            sku: `OTRO-${++n}-${RUN}`,
            price: 100,
            availableOnline: true,
            ...(t as any),
          },
        }),
      ),
    )
  const cita30 = { type: 'APPOINTMENTS_SERVICE', duration: 30 }

  // hz:341cde6e:D1 (founder, 26-dic): el SERVIDOR sólo acepta la duración vigente; con ese código la página trae el catálogo nuevo.
  const CAMBIO = [409, 'APPOINTMENT_WINDOW_CHANGED']
  const contesta = (r: request.Response) => [r.status, r.body.code]

  it('🔴 dos servicios y el dueño alarga uno: con apartado y sin él, dice que la duración cambió y no guarda', async () => {
    await ponerHorario('18:00')
    const [uno, dos] = await nuevos(cita30, cita30)
    const varios = { productId: undefined, productIds: [uno.id, dos.id] }
    const pedir = () => publico('post', '/reservations/hold').send({ productIds: varios.productIds, partySize: 1, ...a('17:00') })
    const antes = await pedir()
    expect(antes.status).toBe(201)
    await prisma.product.update({ where: { id: dos.id }, data: { duration: 60 } })
    expect(contesta(await reservar('17:00', { ...varios, holdId: antes.body.holdId }))).toEqual(CAMBIO)
    await prisma.slotHold.deleteMany({ where: { venueId } })
    expect([contesta(await pedir()), contesta(await reservar('17:00', varios))]).toEqual([CAMBIO, CAMBIO])
    expect(await guardadas()).toEqual([0, 0])
  })

  it('🔴 un servicio alargado, a media tarde: tampoco se guarda corto (la recepción sí puede)', async () => {
    await ponerHorario('22:00')
    await prisma.product.update({ where: { id: productId }, data: { duration: 90 } })
    try {
      expect([contesta(await apartar('12:00')), contesta(await reservar('12:00'))]).toEqual([CAMBIO, CAMBIO])
      expect(await guardadas()).toEqual([0, 0])
    } finally {
      await prisma.product.update({ where: { id: productId }, data: { duration: 60 } })
    }
  })

  it('🔴 con un extra que suma minutos: la hora ofrecida entra, y si el servicio creció no se encima en la cita de después', async () => {
    await ponerHorario('22:00')
    const [servicio] = await nuevos({ type: 'APPOINTMENTS_SERVICE', duration: 60 })
    const grupo = await prisma.modifierGroup.create({
      data: {
        venueId: venueId!,
        name: 'Extras',
        modifiers: { create: { name: 'Mascarilla', price: 50, durationMin: 15 } },
        products: { create: { productId: servicio.id } },
      },
      include: { modifiers: true },
    })
    const conExtra = (hora: string, min: number, mas: object = {}) => ({
      productId: servicio.id,
      modifierSelections: [{ productId: servicio.id, modifierId: grupo.modifiers[0].id, quantity: 1 }],
      startsAt: a(hora).startsAt,
      endsAt: new Date(new Date(a(hora).startsAt).getTime() + min * 60_000).toISOString(),
      duration: min,
      ...mas,
    })
    expect((await reservar('10:00', conExtra('10:00', 75))).status).toBe(201)
    await prisma.product.update({ where: { id: servicio.id }, data: { duration: 90 } })
    expect((await reservar('18:30')).status).toBe(201)
    // La lista ofrece 17:00–18:30 (los 90 de hoy, sin saber del extra): con él llegaría a las 18:45.
    const { startsAt, endsAt, modifierSelections } = conExtra('17:00', 90)
    const pedido = { startsAt, endsAt, modifierSelections, productIds: [servicio.id], partySize: 1 }
    expect(contesta(await publico('post', '/reservations/hold').send(pedido))).toEqual(CAMBIO)
    expect(contesta(await reservar('17:00', conExtra('17:00', 90)))).toEqual(CAMBIO)
    expect(await guardadas()).toEqual([2, 0])
  })

  it('🔴 sin apartado se revisa la hora que se va a guardar: un minuto de más o un evento junto al servicio', async () => {
    await ponerHorario('18:00')
    expect((await reservar('17:00', { duration: 61 })).status).toBe(409)
    await prisma.product.update({ where: { id: productId }, data: { duration: 61 } })
    expect((await reservar('17:00', { productIds: [productId], windowSemantics: 'base' })).status).toBe(409)
    await prisma.product.update({ where: { id: productId }, data: { duration: 60 } })
    const [servicio, evento] = await nuevos(cita30, { type: 'EVENT', duration: 30 })
    const juntos = { productId: undefined, productIds: [servicio.id, evento.id] }
    expect((await reservar('20:00', juntos)).status).toBe(409)
    expect((await reservar('17:00', juntos)).status).toBe(201)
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
