/**
 * La bitácora dice quién inscribió y quién quitó a cada persona de una clase (hz:dfe25992:D15), contra Postgres de verdad.
 * Antes, una cita dejaba «Reservación creada» y una clase no: sólo quedaba registrado cuando la quitaban.
 */
import '../../__helpers__/integration-setup'
import { createClassReservation } from '@/controllers/public/reservation.public.controller'
import { addAttendee, removeAttendee } from '@/services/dashboard/classSession.dashboard.service'
import prisma from '@/utils/prismaClient'

// El arranque de integración la sustituye por una de mentira; aquí es justo lo que se prueba.
jest.mock('@/services/dashboard/activity-log.service', () => jest.requireActual('@/services/dashboard/activity-log.service'))

const RUN = `bitacora-clase-${Date.now()}-${process.pid}`
let orgId: string | undefined
let venueId: string
let staffId: string
let classSessionId: string

beforeAll(async () => {
  orgId = (await prisma.organization.create({ data: { name: RUN, email: `${RUN}@example.test`, phone: '5550000000' } })).id
  venueId = (await prisma.venue.create({ data: { name: RUN, slug: RUN, organizationId: orgId, timezone: 'America/Mexico_City' } })).id
  staffId = (
    await prisma.staff.create({
      data: {
        email: `${RUN}@staff.test`,
        firstName: 'Recepción',
        lastName: 'ITEST',
        venues: { create: { venueId, role: 'MANAGER', active: true } },
      },
    })
  ).id
  const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Clases', slug: RUN } })
  const yoga = await prisma.product.create({
    data: { venueId, sku: RUN, name: 'Yoga', type: 'CLASS', price: 250, categoryId: categoria.id },
  })
  const startsAt = new Date(Date.now() + 48 * 3_600_000)
  classSessionId = (
    await prisma.classSession.create({
      data: { venueId, productId: yoga.id, startsAt, endsAt: new Date(startsAt.getTime() + 3_600_000), duration: 60, capacity: 2 },
    })
  ).id
})

afterAll(async () => {
  // 🔴 Sin fixture no se limpia NADA. Cada paso aparte: un residuo no debe tapar el resultado de la prueba.
  const paso = (fn: () => Promise<unknown>) => fn().catch(() => {})
  if (venueId) {
    await paso(() => prisma.activityLog.deleteMany({ where: { venueId } }))
    await paso(() => prisma.reservation.deleteMany({ where: { venueId } }))
    await paso(() => prisma.classSession.deleteMany({ where: { venueId } }))
    await paso(() => prisma.product.deleteMany({ where: { venueId } }))
    await paso(() => prisma.menuCategory.deleteMany({ where: { venueId } }))
    await paso(() => prisma.staffVenue.deleteMany({ where: { venueId } }))
    await paso(() => prisma.venue.deleteMany({ where: { id: venueId } }))
  }
  if (staffId) await paso(() => prisma.staff.deleteMany({ where: { id: staffId } }))
  if (orgId) await paso(() => prisma.organization.deleteMany({ where: { id: orgId } }))
  await prisma.$disconnect()
})

/** El asiento se escribe sin esperarlo (como el de la cita): se le da hasta 5 s. */
async function rastro(entityId: string, cuantos: number) {
  const leer = () => prisma.activityLog.findMany({ where: { venueId, entityId }, orderBy: { createdAt: 'asc' } })
  for (const fin = Date.now() + 5_000; Date.now() < fin; await new Promise(r => setTimeout(r, 50))) {
    if ((await leer()).length >= cuantos) break
  }
  return (await leer()).map(({ staffId, action, entity, data }) => ({ staffId, action, entity, data }))
}

it('la clienta que reserva su clase en línea deja «Reservación creada», sin persona del negocio', async () => {
  const r = await createClassReservation(venueId, { classSessionId, guestName: 'Eva', guestPhone: '5512345678' }, {}, false)

  expect(await rastro(r.id, 1)).toEqual([
    {
      staffId: null,
      action: 'RESERVATION_CREATED',
      entity: 'Reservation',
      data: { status: 'CONFIRMED', confirmationCode: r.confirmationCode },
    },
  ])
})

it('el personal la inscribe y luego la quita: quedan los dos asientos a su nombre', async () => {
  const { reservation } = await addAttendee(venueId, classSessionId, { guestName: 'Ana' } as any, staffId)
  expect(await rastro(reservation.id, 1)).toEqual([
    {
      staffId,
      action: 'RESERVATION_CREATED',
      entity: 'Reservation',
      data: { status: 'CONFIRMED', confirmationCode: reservation.confirmationCode },
    },
  ])

  await removeAttendee(venueId, classSessionId, reservation.id, staffId)
  expect(await rastro(reservation.id, 2)).toEqual([
    expect.objectContaining({ action: 'RESERVATION_CREATED' }),
    expect.objectContaining({ staffId, action: 'RESERVATION_CANCELLED' }),
  ])
})

it('si no hubo lugar, no se inventa el asiento', async () => {
  const antes = await prisma.activityLog.count({ where: { venueId } })
  await expect(addAttendee(venueId, classSessionId, { guestName: 'Luz', partySize: 5 } as any, staffId)).rejects.toMatchObject({
    message: expect.stringContaining('Sin capacidad suficiente'),
  })
  await new Promise(r => setTimeout(r, 300))
  expect(await prisma.activityLog.count({ where: { venueId } })).toBe(antes)
})
