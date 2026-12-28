/** hz:dfe25992:D33: un bar abre el viernes a las 18:00 y cierra a las 2:00 del sábado (el sábado no abre). La 1:00 a. m., de punta a punta. */
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import request from 'supertest'
import app from '@/app'
import prisma from '@/utils/prismaClient'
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
const slug = `itest-madrugada-${RUN}`
let orgId: string | undefined
let staffId: string | undefined
let venueId: string | undefined
let productId: string
let staffVenueId: string
let n = 0

// Un viernes dentro de una a dos semanas.
let viernes = formatInTimeZone(new Date(RUN + 7 * 86_400_000), TZ, 'yyyy-MM-dd')
while (new Date(`${viernes}T12:00:00Z`).getUTCDay() !== 5) viernes = otroDia(viernes, 1)
const sabado = otroDia(viernes, 1)
const a = (fecha: string, hora: string) => {
  const inicio = fromZonedTime(`${fecha}T${hora}:00`, TZ)
  return { startsAt: inicio.toISOString(), endsAt: new Date(inicio.getTime() + 3_600_000).toISOString() }
}
const publico = (metodo: 'get' | 'post', ruta: string) => {
  const cliente = request(app)
  return cliente[metodo](`/api/v1/public/venues/${slug}${ruta}`).set('cf-connecting-ip', `10.81.${Math.floor(++n / 250)}.${n % 250}`)
}
const horas = async (ruta: string) => {
  const r = await publico('get', ruta)
  expect(r.status).toBe(200)
  return r.body.slots.map((s: { startsAt: string }) => formatInTimeZone(new Date(s.startsAt), TZ, 'yyyy-MM-dd HH:mm')) as string[]
}
const lista = (fecha: string, noche = true) =>
  horas(`/availability?date=${fecha}&duration=60&productId=${productId}&type=appointment${noche ? '&serviceDay=true' : ''}`)
const reservar = async (momento: { startsAt: string; endsAt: string }) => {
  const hold = await publico('post', '/reservations/hold').send({ productIds: [productId], partySize: 1, ...momento })
  if (hold.status !== 201) return hold
  return publico('post', '/reservations').send({
    guestName: 'Ana',
    guestPhone: '5500000000',
    productId,
    duration: 60,
    partySize: 1,
    holdId: hold.body.holdId,
    ...momento,
  })
}
const enLaBase = async () =>
  (await prisma.reservation.findMany({ where: { venueId }, orderBy: { createdAt: 'asc' } })).map(
    r => `${formatInTimeZone(r.startsAt, TZ, 'yyyy-MM-dd HH:mm')} ${r.status}`,
  )

beforeAll(async () => {
  const org = await prisma.organization.create({ data: { name: slug, phone: '5550000000', email: `${slug}@test.mx` } })
  orgId = org.id
  venueId = (
    await prisma.venue.create({ data: { name: slug, slug, organizationId: org.id, timezone: TZ, status: 'ACTIVE', seatCapExempt: true } })
  ).id
  const cerrado = { enabled: false, ranges: [] }
  const dias = ['monday', 'tuesday', 'wednesday', 'thursday', 'saturday', 'sunday'].map(d => [d, cerrado])
  await prisma.reservationSettings.create({
    data: {
      venueId,
      publicBookingEnabled: true,
      minNoticeMin: 0,
      maxAdvanceDays: 60,
      capacityMode: 'per_staff',
      operatingHours: { ...Object.fromEntries(dias), friday: { enabled: true, ranges: [{ open: '18:00', close: '02:00' }] } },
    },
  })
  const cat = await prisma.menuCategory.create({ data: { venueId, name: 'Servicios', slug: `servicios-${RUN}` } })
  productId = (
    await prisma.product.create({
      data: {
        venueId,
        categoryId: cat.id,
        name: 'Mesa de billar',
        sku: `BILLAR-${RUN}`,
        price: 100,
        availableOnline: true,
        type: 'APPOINTMENTS_SERVICE',
        duration: 60,
      },
    })
  ).id
  staffId = (await prisma.staff.create({ data: { email: `${slug}@test.mx`, firstName: 'Beto', lastName: 'Prueba' } })).id
  staffVenueId = (await prisma.staffVenue.create({ data: { staffId, venueId, role: 'WAITER' } })).id
  await prisma.productStaff.create({ data: { venueId, productId, staffVenueId } })
})
afterEach(async () => {
  if (!venueId) return
  await prisma.staffScheduleException.deleteMany({ where: { venueId } })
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
  if (staffId) await prisma.staff.deleteMany({ where: { id: staffId } })
  if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
})

describe('la noche del viernes que cierra a las 2:00 del sábado', () => {
  it('la página ve la noche completa en el viernes; quien pide por fecha (POS, panel), cada hora en su día', async () => {
    const noche = await lista(viernes)
    expect([noche[0], noche.at(-1)]).toEqual([`${viernes} 18:00`, `${sabado} 01:00`])
    expect(await lista(sabado)).toEqual([])
    const porFecha = await lista(viernes, false)
    expect(porFecha.every(h => h.startsWith(viernes))).toBe(true)
    expect((await lista(sabado, false)).at(-1)).toBe(`${sabado} 01:00`)
  })

  it('la 1:00 a. m. se reserva una sola vez, se mueve a otra noche y se cancela', async () => {
    const [uno, dos] = await Promise.all([reservar(a(sabado, '01:00')), reservar(a(sabado, '01:00'))])
    expect([uno.status, dos.status].sort()).toEqual([201, 409])
    expect(await enLaBase()).toEqual([`${sabado} 01:00 CONFIRMED`])
    expect(await lista(viernes)).not.toContain(`${sabado} 01:00`)

    const secreto = (uno.status === 201 ? uno : dos).body.cancelSecret as string
    const otra = otroDia(sabado, 7)
    expect(await horas(`/reservations/${secreto}/reschedule/availability?date=${otroDia(viernes, 7)}&serviceDay=true`)).toContain(
      `${otra} 01:00`,
    )
    const hold = await publico('post', `/reservations/${secreto}/reschedule/hold`).send(a(otra, '01:00'))
    expect(hold.status).toBe(201)
    const movida = await publico('post', `/reservations/${secreto}/reschedule`).send({ ...a(otra, '01:00'), holdId: hold.body.holdId })
    expect(movida.status).toBe(200)
    expect(await enLaBase()).toEqual([`${otra} 01:00 CONFIRMED`])

    expect((await publico('post', `/reservations/${secreto}/cancel`).send({})).status).toBe(200)
    expect(await enLaBase()).toEqual([`${otra} 01:00 CANCELLED`])
    expect(await lista(otroDia(viernes, 7))).toContain(`${otra} 01:00`)
  })

  it('a las 2:00 en punto ya cerró: no se puede mover ahí', async () => {
    const cita = await reservar(a(viernes, '20:00'))
    expect(cita.status).toBe(201)
    const hold = await publico('post', `/reservations/${cita.body.cancelSecret}/reschedule/hold`).send(a(sabado, '02:00'))
    expect(hold.status).toBeGreaterThanOrEqual(400)
    expect(await enLaBase()).toEqual([`${viernes} 20:00 CONFIRMED`])
  })

  it('quien tiene libre el viernes no atiende tampoco la 1:00 a. m.; libre el sábado, sí', async () => {
    const libre = (dia: string) =>
      prisma.staffScheduleException.create({ data: { venueId: venueId!, staffVenueId, startDate: dia, endDate: dia, kind: 'OFF' } })
    await libre(viernes)
    expect(await lista(viernes)).toEqual([])
    expect((await reservar(a(sabado, '01:00'))).status).toBe(409)
    await prisma.staffScheduleException.deleteMany({ where: { venueId } })
    await libre(sabado)
    expect(await lista(viernes)).toContain(`${sabado} 01:00`)
    expect((await reservar(a(sabado, '01:00'))).status).toBe(201)
  })
})
