/**
 * hz:7adb287b:D4: la página de reservas sabe si el horario lo puso el dueño o es el de fábrica (domingo cerrado), que no esconde clases:
 * con él, «Cambiar horario» de una clase no apaga el domingo.
 */
import request from 'supertest'
import app from '@/app'
import prisma from '@/utils/prismaClient'

const RUN = Date.now()
const slug = `itest-horario-de-fabrica-${RUN}`
let orgId: string | undefined
let venueId: string | undefined

const info = async () => {
  const { body } = await request(app).get(`/api/v1/public/venues/${slug}/info`).set('cf-connecting-ip', '10.83.0.1')
  return [body.operatingHoursSetByVenue, body.operatingHours.sunday.enabled]
}

beforeAll(async () => {
  orgId = (await prisma.organization.create({ data: { name: slug, phone: '5550000000', email: `${slug}@test.mx` } })).id
  venueId = (
    await prisma.venue.create({
      data: { name: slug, slug, organizationId: orgId, timezone: 'America/Mexico_City', status: 'ACTIVE', seatCapExempt: true },
    })
  ).id
  await prisma.reservationSettings.create({ data: { venueId, publicBookingEnabled: true } })
})

afterAll(async () => {
  if (venueId) {
    await prisma.reservationSettings.deleteMany({ where: { venueId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
  }
  if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
})

it('de fábrica: false, y el horario viene como siempre; puesto por el dueño: true', async () => {
  expect(await info()).toEqual([false, false])
  const dia = { enabled: true, ranges: [{ open: '09:00', close: '18:00' }] }
  const dias = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']
  await prisma.reservationSettings.update({
    where: { venueId },
    data: { operatingHours: Object.fromEntries(dias.map(d => [d, dia])) },
  })
  expect(await info()).toEqual([true, true])
})
