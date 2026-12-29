/**
 * hz:bea1acdf:D4 (founder, 28-dic: «a»): un taller con fecha se reserva en línea como «Clase / Taller»: sale en su fecha, con su cupo, y
 * quien lo da no recibe citas a esa hora. Un «Boleto de evento» no se reserva ni se mueve en línea: su fecha no la lee nadie y la página lo
 * ofrecía a cualquier hora de cualquier día. RECEPCIÓN lo sigue apuntando.
 */
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import request from 'supertest'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import { otroDia } from '@/services/reservation/ratoAbierto'
import { createReservation } from '@/services/dashboard/reservation.dashboard.service'
import { getVenueDetail } from '@/services/consumer/venue.consumer.service'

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
const slug = `itest-taller-${RUN}`
const HOY = formatInTimeZone(new Date(RUN), TZ, 'yyyy-MM-dd')
const fecha = otroDia(HOY, 7)
const otraFecha = otroDia(HOY, 9)
const semana = Object.fromEntries(
  ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'].map(d => [
    d,
    { enabled: true, ranges: [{ open: '09:00', close: '21:00' }] },
  ]),
)
const BASE = `/api/v1/public/venues/${slug}`
const NO_EN_LINEA = 'Los eventos no se reservan en línea. Contacta al negocio directamente.'
const NO_SE_MUEVE = 'Un evento no se cambia de horario en línea. Contacta al negocio directamente.'
let orgId: string | undefined
let venueId: string | undefined
let categoryId: string
let staffId: string
let corte: string
let taller: string
let boleto: string
let sesion: string
let n = 0
const publico = (metodo: 'get' | 'post', ruta: string) =>
  (metodo === 'get' ? request(app).get(BASE + ruta) : request(app).post(BASE + ruta)).set('cf-connecting-ip', `10.86.0.${++n}`)
const a = (dia: string, hora: string) => fromZonedTime(`${dia}T${hora}:00`, TZ)
const lista = async (id: string, dia: string, duracion: number) => {
  const r = await publico('get', `/availability?date=${dia}&duration=${duracion}&partySize=1&productId=${id}`)
  return {
    status: r.status,
    dijo: r.body.message,
    horas: (r.body.slots ?? []).map((s: any) => formatInTimeZone(new Date(s.startsAt), TZ, 'HH:mm')),
  }
}
const inscribir = () =>
  publico('post', '/reservations').send({
    guestName: 'Ana',
    guestPhone: '5500000000',
    partySize: 1,
    productId: taller,
    classSessionId: sesion,
  })
const ajustar = (data: object) => prisma.reservationSettings.update({ where: { venueId }, data })

beforeAll(async () => {
  const org = await prisma.organization.create({ data: { name: slug, phone: '5550000000', email: `${slug}@test.mx` } })
  orgId = org.id
  venueId = (
    await prisma.venue.create({ data: { name: slug, slug, organizationId: org.id, timezone: TZ, status: 'ACTIVE', seatCapExempt: true } })
  ).id
  await prisma.reservationSettings.create({
    data: {
      ...{
        venueId,
        publicBookingEnabled: true,
        minHoursBeforeCancel: null,
        minNoticeMin: 0,
        maxAdvanceDays: 60,
        slotIntervalMin: 60,
        onlineCapacityPercent: 100,
      },
      ...{ capacityMode: 'per_staff', showStaffPicker: true, pacingMaxPerSlot: null, operatingHours: semana },
    },
  })
  categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Servicios', slug: `servicios-${RUN}` } })).id
  const alta = async (data: object) =>
    (await prisma.product.create({ data: { venueId, categoryId, name: `P${++n}`, sku: `P-${n}-${RUN}`, price: 100, ...data } } as any)).id
  corte = await alta({ type: 'APPOINTMENTS_SERVICE', duration: 60 })
  taller = await alta({ type: 'CLASS', maxParticipants: 2 })
  boleto = await alta({
    type: 'EVENT',
    duration: 120,
    eventCapacity: 2,
    eventDate: a(fecha, '17:00'),
    eventTime: '17:00',
    eventEndTime: '19:00',
  })
  staffId = (
    await prisma.staff.create({
      data: { firstName: 'Lupita', lastName: 'P', email: `s-${RUN}@test.mx`, organizations: { create: { organizationId: org.id } } },
    })
  ).id
  const { id: staffVenueId } = await prisma.staffVenue.create({ data: { staffId, venueId, role: 'WAITER' } })
  await prisma.productStaff.create({ data: { venueId, productId: corte, staffVenueId } })
  await prisma.staffSchedule.create({ data: { venueId, staffVenueId, weekly: semana } })
  sesion = (
    await prisma.classSession.create({
      data: {
        ...{ venueId, productId: taller, startsAt: a(fecha, '17:00'), endsAt: a(fecha, '19:00') },
        ...{ duration: 120, capacity: 2, assignedStaffId: staffId },
      },
    })
  ).id
})
afterAll(async () => {
  if (venueId) {
    await prisma.reservation.deleteMany({ where: { venueId } })
    await prisma.classSession.deleteMany({ where: { venueId } })
    await prisma.product.deleteMany({ where: { venueId } })
    await prisma.menuCategory.deleteMany({ where: { venueId } })
    await prisma.activityLog.deleteMany({ where: { venueId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
  }
  if (staffId) await prisma.staff.deleteMany({ where: { id: staffId } })
  if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
})

describe('un taller dado de alta como «Clase / Taller»', () => {
  it('sale sólo en su fecha y a su hora, entran los que caben y nadie más', async () => {
    expect(await lista(taller, fecha, 120)).toMatchObject({ status: 200, horas: ['17:00'] })
    expect(await lista(taller, otraFecha, 120)).toMatchObject({ status: 200, horas: [] })
    expect([(await inscribir()).status, (await inscribir()).status, (await inscribir()).status]).toEqual([201, 201, 409])
  })
  it('quien da el taller no recibe citas a esa hora, y sí antes y después', async () => {
    const { horas } = await lista(corte, fecha, 60)
    expect(horas).toEqual(['09:00', '10:00', '11:00', '12:00', '13:00', '14:00', '15:00', '16:00', '19:00', '20:00'])
  })
})

describe.each([
  ['por profesionista', { capacityMode: 'per_staff', showStaffPicker: true }],
  ['por ritmo del negocio', { capacityMode: 'pacing', showStaffPicker: false }],
])('un «Boleto de evento», con agenda %s', (_caso, modo) => {
  const rato = { startsAt: a(fecha, '17:00'), endsAt: a(fecha, '19:00') }
  const datos = { guestName: 'Ana', guestPhone: '5500000000', partySize: 1, cobroPorServicio: true }
  const dijo = (r: { status: number; body: any }) => [r.status, r.body.message]
  const guardadas = () => prisma.reservation.count({ where: { venueId, productId: { in: [boleto, corte] } } })

  beforeAll(() => ajustar(modo))
  afterEach(() => prisma.reservation.deleteMany({ where: { venueId, productId: { in: [boleto, corte] } } }))
  afterAll(() => ajustar({ capacityMode: 'per_staff', showStaffPicker: true }))

  it('🔴 la página no lo enseña, y sí la cita y el taller', async () => {
    const { body } = await publico('get', '/info')
    expect(body.products.map((p: { id: string }) => p.id).sort()).toEqual([corte, taller].sort())
    expect((await getVenueDetail(slug)).products.map((p: { id: string }) => p.id).sort()).toEqual([corte, taller].sort())
  })

  it('🔴 con la página de antes abierta, le dice que en línea no se reserva: ni horas ni precio', async () => {
    expect(await lista(boleto, fecha, 120)).toEqual({ status: 400, dijo: NO_EN_LINEA, horas: [] })
    expect((await publico('post', '/reservations/quote').send({ productId: boleto, partySize: 1 })).status).toBe(400)
  })

  it('🔴 y si lo manda guardar, no queda nada: solo, o junto a una cita en cualquier orden', async () => {
    expect(dijo(await publico('post', '/reservations').send({ ...datos, ...rato, duration: 120, productId: boleto }))).toEqual([
      400,
      NO_EN_LINEA,
    ])
    for (const productIds of [
      [boleto, corte],
      [corte, boleto],
    ]) {
      const juntos = { ...datos, startsAt: rato.startsAt, endsAt: a(fecha, '20:00'), duration: 180, productIds }
      expect(dijo(await publico('post', '/reservations').send(juntos))).toEqual([400, NO_EN_LINEA])
    }
    const deLaApp = createReservation(
      venueId!,
      { ...rato, duration: 120, productId: boleto, guestName: 'Ana' },
      { writeOrigin: 'CONSUMER' },
    )
    await expect(deLaApp).rejects.toMatchObject({ statusCode: 400, message: NO_EN_LINEA })
    expect(await guardadas()).toBe(0)
  })

  it('🔴 RECEPCIÓN sí lo apunta; desde su liga la clienta lo ve y lo cancela, y no lo cambia de hora', async () => {
    const delPersonal = { ...rato, duration: 120, productId: boleto, guestName: 'Ana' }
    const { cancelSecret } = await createReservation(venueId!, delPersonal, { writeOrigin: 'DASHBOARD' })
    const { body } = await publico('get', `/reservations/${cancelSecret}`)
    expect(body).toMatchObject({ reschedule: { allowed: false }, cancellation: { allowed: true } })
    const liga = `/reservations/${cancelSecret}/reschedule`
    const otraHora = { startsAt: a(otraFecha, '10:00'), endsAt: a(otraFecha, '12:00') }
    expect(dijo(await publico('get', `${liga}/availability?date=${otraFecha}`))).toEqual([400, NO_SE_MUEVE])
    expect(dijo(await publico('post', `${liga}/hold`).send(otraHora))).toEqual([400, NO_SE_MUEVE])
    expect(dijo(await publico('post', liga).send({ startsAt: otraHora.startsAt }))).toEqual([400, NO_SE_MUEVE])
    expect((await publico('post', `/reservations/${cancelSecret}/cancel`).send({})).status).toBe(200)
  })

  it('una cita se sigue cambiando de hora desde su liga', async () => {
    const cita = { startsAt: a(otraFecha, '10:00'), endsAt: a(otraFecha, '11:00'), duration: 60, productId: corte }
    const { body: quedo } = await publico('post', '/reservations').send({ ...datos, ...cita })
    expect((await publico('get', `/reservations/${quedo.cancelSecret}`)).body.reschedule.allowed).toBe(true)
    const horas = await publico('get', `/reservations/${quedo.cancelSecret}/reschedule/availability?date=${otraFecha}`)
    expect([horas.status, horas.body.slots.length > 0]).toEqual([200, true])
  })

  it('🔴 apartó otra hora y el negocio volvió evento su servicio: «Confirmar cambio» tampoco lo mueve (Codex r2 #1)', async () => {
    const cita = { startsAt: a(otraFecha, '15:00'), endsAt: a(otraFecha, '16:00'), duration: 60, productId: corte }
    const { body: quedo } = await publico('post', '/reservations').send({ ...datos, ...cita })
    const liga = `/reservations/${quedo.cancelSecret}/reschedule`
    const nueva = { startsAt: a(otraFecha, '17:00'), endsAt: a(otraFecha, '18:00') }
    const { body: apartado } = await publico('post', `${liga}/hold`).send(nueva)
    expect(apartado.holdId).toBeTruthy()
    await prisma.product.update({ where: { id: corte }, data: { type: 'EVENT' } })
    try {
      const r = await publico('post', liga).send({ startsAt: nueva.startsAt, holdId: apartado.holdId })
      expect(dijo(r)).toEqual([400, NO_SE_MUEVE])
      const { startsAt } = await prisma.reservation.findFirstOrThrow({ where: { venueId, cancelSecret: quedo.cancelSecret } })
      expect(startsAt).toEqual(cita.startsAt)
    } finally {
      await prisma.product.update({ where: { id: corte }, data: { type: 'APPOINTMENTS_SERVICE' } })
    }
    expect((await publico('post', liga).send({ startsAt: nueva.startsAt, holdId: apartado.holdId })).status).toBe(200)
  })
})
