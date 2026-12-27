/**
 * hz:dfe25992:D38: la lista de horas y de personal dice lo mismo que el guardado. Antes sólo miraba las reservas de ESA sucursal: ofrecía a
 * quien a esa hora tenía una cita, una clase, un apartado o un evento de su calendario en otra, y al guardar contestaba «El profesionista no
 * está disponible en ese horario».
 */
jest.mock('@/communication/rabbitmq/gcal-push-consumer', () => ({
  __esModule: true,
  publishPushNotification: jest.fn().mockResolvedValue(undefined),
}))

import prisma from '@/utils/prismaClient'
import { getAvailableSlots, type SlotOptions } from '@/services/dashboard/reservationAvailability.service'
import { createReservation } from '@/services/dashboard/reservation.dashboard.service'
import { getReservationSettings } from '@/services/dashboard/reservationSettings.service'

const RUN = `itest-otra-sucursal-${process.pid}-${Date.now()}`
const orgs: string[] = []
const staff: string[] = []
let norte: string
let sur: string
let deOtroDueno: string
let ana: string
let beto: string
let clase: string
let n = 0

const FECHA = '2032-01-07' // miércoles
const a = (hora: number, min = 0) => new Date(Date.UTC(2032, 0, 7, hora, min))
const rato = (hora: number) => ({ startsAt: a(hora), endsAt: a(hora + 1) })
const cita = (venueId: string, assignedStaffId: string, hora: number, extra: object = {}) =>
  prisma.reservation.create({
    data: {
      venueId,
      assignedStaffId,
      confirmationCode: `D38-${process.pid}-${++n}`,
      status: 'CONFIRMED',
      ...rato(hora),
      blockedEndsAt: a(hora + 1),
      duration: 60,
      ...extra,
    },
  })

const horas = async (options: SlotOptions = {}) =>
  getAvailableSlots(norte, FECHA, { duration: 60, ignoreMinNotice: true, ...options }, await getReservationSettings(norte), 'UTC')
/** Quién sale libre a cada hora, sin filtrar a nadie: lo que llena «Personal asignado» del panel. */
const libresPorHora = async () =>
  new Map((await horas()).map(s => [s.startsAt.getUTCHours(), s.availableStaff.map(persona => persona.id).sort()]))
/** Las horas que salen con esa persona ya elegida. */
const horasCon = async (staffId: string) => (await horas({ staffId })).map(s => s.startsAt.getUTCHours())
const guardar = (staffId: string, hora: number) =>
  createReservation(norte, { ...rato(hora), duration: 60, guestName: 'Clienta', assignedStaffId: staffId }, { writeOrigin: 'DASHBOARD' })

beforeAll(async () => {
  const org = async (nombre: string) => {
    const id = (await prisma.organization.create({ data: { name: nombre, phone: '5550000000', email: `${nombre}@test.mx` } })).id
    orgs.push(id)
    return id
  }
  const sucursal = async (organizationId: string, nombre: string) => {
    const slug = `${RUN}-${nombre}`
    const { id } = await prisma.venue.create({
      data: { name: slug, slug, organizationId, timezone: 'UTC', status: 'ACTIVE', seatCapExempt: true },
    })
    await prisma.reservationSettings.create({
      data: { venueId: id, capacityMode: 'pacing', slotIntervalMin: 60, defaultDurationMin: 60, minNoticeMin: 0, maxAdvanceDays: 5000 },
    })
    return id
  }
  const persona = async (firstName: string, venues: string[]) => {
    const { id } = await prisma.staff.create({
      data: { email: `${RUN}-${firstName}@test.mx`, firstName, lastName: 'Prueba', active: true, emailVerified: true },
    })
    staff.push(id)
    for (const venueId of venues) await prisma.staffVenue.create({ data: { staffId: id, venueId, role: 'WAITER', active: true } })
    return id
  }
  const mia = await org(`${RUN}-a`)
  norte = await sucursal(mia, 'norte')
  sur = await sucursal(mia, 'sur')
  deOtroDueno = await sucursal(await org(`${RUN}-b`), 'ajena')
  ana = await persona('Ana', [norte, sur, deOtroDueno])
  beto = await persona('Beto', [norte])
  const cat = await prisma.menuCategory.create({ data: { venueId: sur, name: 'Clases', slug: `${RUN}-clases` } })
  clase = (
    await prisma.product.create({
      data: { venueId: sur, categoryId: cat.id, name: 'Yoga', sku: `${RUN}-yoga`, price: 100, type: 'CLASS', duration: 60 },
    })
  ).id
})

afterEach(async () => {
  const venueId = { in: [norte, sur, deOtroDueno].filter(Boolean) }
  await prisma.reservation.deleteMany({ where: { venueId } })
  await prisma.slotHold.deleteMany({ where: { venueId } })
  await prisma.classSession.deleteMany({ where: { venueId } })
  await prisma.googleCalendarConnection.deleteMany({ where: { staffId: { in: staff } } })
})

afterAll(async () => {
  const venueId = { in: [norte, sur, deOtroDueno].filter(Boolean) }
  await prisma.product.deleteMany({ where: { venueId } })
  await prisma.menuCategory.deleteMany({ where: { venueId } })
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.staffVenue.deleteMany({ where: { staffId: { in: staff } } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.staff.deleteMany({ where: { id: { in: staff } } })
  await prisma.organization.deleteMany({ where: { id: { in: orgs } } })
})

const OCUPADA_EN_SUR: [string, () => Promise<unknown>][] = [
  ['una reserva', () => cita(sur, ana, 12)],
  [
    'una clase',
    () =>
      prisma.classSession.create({
        data: { venueId: sur, productId: clase, assignedStaffId: ana, ...rato(12), duration: 60, capacity: 8, status: 'SCHEDULED' },
      }),
  ],
  [
    'un apartado vigente',
    () => prisma.slotHold.create({ data: { venueId: sur, staffId: ana, ...rato(12), expiresAt: new Date(Date.now() + 600_000) } }),
  ],
  [
    'un evento de su calendario personal',
    async () => {
      const conexion = await prisma.googleCalendarConnection.create({
        data: {
          scope: 'STAFF_PERSONAL',
          staffId: ana,
          googleAccountEmail: `${RUN}@test.mx`,
          googleAccountSub: RUN,
          selectedCalendarId: 'c',
          selectedCalendarSummary: 'Ana',
          selectedCalendarTimeZone: 'UTC',
          refreshTokenCiphertext: Buffer.from('x'),
        },
      })
      await prisma.externalBusyBlock.create({
        data: { googleConnectionId: conexion.id, staffId: ana, externalCalendarId: 'c', externalEventId: `${RUN}-${++n}`, ...rato(12) },
      })
    },
  ],
]

describe('hz:dfe25992:D38 · quien está ocupado en otra sucursal no sale libre', () => {
  it.each(OCUPADA_EN_SUR)('con %s en Sur a las 12: Norte no la ofrece a esa hora, y a las demás sí', async (_que, ocupar) => {
    await ocupar()

    const libres = await libresPorHora()
    expect(libres.get(12)).toEqual([beto]) // la hora sigue saliendo: Beto y «Sin asignar» sí se pueden
    expect(libres.get(11)).toEqual([ana, beto].sort())
    expect(libres.get(13)).toEqual([ana, beto].sort())

    const conAna = await horasCon(ana)
    expect(conAna).not.toContain(12)
    expect(conAna).toEqual(expect.arrayContaining([11, 13]))
    expect(await horasCon(beto)).toContain(12)

    // Lo mismo que contesta el guardado.
    await expect(guardar(ana, 12)).rejects.toThrow('El profesionista no está disponible en ese horario')
    await expect(guardar(ana, 13)).resolves.toMatchObject({ assignedStaffId: ana })
  })

  it('con todos ocupados la hora sigue saliendo, sin nadie, y se guarda «Sin asignar»', async () => {
    await cita(sur, ana, 12)
    await cita(norte, beto, 12)

    expect((await libresPorHora()).get(12)).toEqual([])
    await expect(
      createReservation(norte, { ...rato(12), duration: 60, guestName: 'Clienta' }, { writeOrigin: 'DASHBOARD' }),
    ).resolves.toMatchObject({ assignedStaffId: null })
  })

  it('no la esconde de más: cancelada, terminada, un apartado vencido o el negocio de otro dueño', async () => {
    await cita(sur, ana, 12, { status: 'CANCELLED' })
    await cita(sur, ana, 12, { status: 'COMPLETED' })
    await cita(deOtroDueno, ana, 12)
    await prisma.slotHold.create({ data: { venueId: sur, staffId: ana, ...rato(12), expiresAt: new Date(Date.now() - 1000) } })

    expect((await libresPorHora()).get(12)).toEqual([ana, beto].sort())
    expect(await horasCon(ana)).toContain(12)
    await expect(guardar(ana, 12)).resolves.toMatchObject({ assignedStaffId: ana })
  })

  it('la que ya no entra al sistema no sale', async () => {
    await prisma.staff.update({ where: { id: beto }, data: { active: false } })
    try {
      expect((await libresPorHora()).get(12)).toEqual([ana])
      expect(await horasCon(beto)).toEqual([])
    } finally {
      await prisma.staff.update({ where: { id: beto }, data: { active: true } })
    }
  })
})
