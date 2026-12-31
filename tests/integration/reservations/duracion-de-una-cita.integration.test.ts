/**
 * Integration (REAL DB) — hz:4088e050:D3: alargar o acortar UNA cita ya agendada donde se agenda por profesionista.
 *
 * Antes: RECEPCIÓN reagendaba la cita de 60 min para que durara 90 y el SERVIDOR conservaba los 60, a propósito. Ahora la pantalla manda la
 * duración que eligió la persona y se respeta, si la profesionista está libre todo ese rato. Sin ella (apps ya instaladas) dura lo mismo.
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test'

import '../../__helpers__/integration-setup'
import prisma from '@/utils/prismaClient'
import { logAction } from '@/services/dashboard/activity-log.service'
import { rescheduleAppointmentReservation, rescheduleReservation } from '@/services/dashboard/reservation.dashboard.service'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
}))

const registro = jest.mocked(logAction)

const RUN = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`
// Un lunes a futuro, en la hora de México (UTC-6).
const a = (hora: string) => new Date(`2031-01-06T${`${hora}:00`.slice(0, 8)}-06:00`)

describe('hz:4088e050:D3 — la duración de una cita (integration, real DB)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let staffId: string | undefined
  let productId: string
  let k = 0

  const cita = (inicio: string, fin: string) =>
    prisma.reservation.create({
      data: {
        venueId: venueId!,
        confirmationCode: `ITEST-DUR-${RUN}-${++k}`,
        startsAt: a(inicio),
        endsAt: a(fin),
        blockedEndsAt: a(fin),
        duration: (a(fin).getTime() - a(inicio).getTime()) / 60_000,
        status: 'CONFIRMED',
        guestName: 'Ana',
        productId,
        productIds: [productId],
        assignedStaffId: staffId!,
        statusLog: [],
      },
    })

  const reagendar = (id: string, inicio: string, fin: string, duration?: number) =>
    rescheduleReservation(venueId!, id, { startsAt: a(inicio), endsAt: a(fin), duration }, { writeOrigin: 'DASHBOARD' }, staffId!)

  const horario = async (id: string) => {
    const r = await prisma.reservation.findUniqueOrThrow({ where: { id } })
    return [r.startsAt, r.endsAt, r.blockedEndsAt, r.duration, r.assignedStaffId]
  }
  const quedo = (inicio: string, fin: string, minutos: number) => [a(inicio), a(fin), a(fin), minutos, staffId]

  beforeAll(async () => {
    orgId = (await prisma.organization.create({ data: { name: 'ITEST DUR Org', email: `itest-dur-${RUN}@test.com`, phone: '5550000000' } }))
      .id
    venueId = (
      await prisma.venue.create({
        data: { name: 'ITEST DUR Venue', slug: `itest-dur-${RUN}`, organizationId: orgId, type: 'SALON', timezone: 'America/Mexico_City' },
      })
    ).id
    await prisma.reservationSettings.create({ data: { venueId, capacityMode: 'per_staff', googleCalendarPushEnabled: false } })
    const persona = await prisma.staff.create({
      data: {
        email: `estilista-dur-${RUN}@test.com`,
        firstName: 'Estilista',
        lastName: 'ITEST',
        venues: { create: { venueId, role: 'CASHIER', active: true } },
      },
      include: { venues: true },
    })
    staffId = persona.id
    const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Cabello', slug: `dur-${RUN}`, availableDays: [] } })
    productId = (
      await prisma.product.create({
        data: {
          venueId,
          categoryId: categoria.id,
          sku: `dur-${RUN}`,
          name: 'Corte',
          type: 'APPOINTMENTS_SERVICE',
          price: 100,
          duration: 60,
          tags: [],
          allergens: [],
        },
      })
    ).id
    await prisma.productStaff.create({ data: { venueId, productId, staffVenueId: persona.venues[0].id } })
    const dia = { enabled: true, ranges: [{ open: '08:00', close: '20:00' }] }
    const weekly = Object.fromEntries(['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'].map(d => [d, dia]))
    await prisma.staffSchedule.create({ data: { venueId, staffVenueId: persona.venues[0].id, weekly } })
  })

  beforeEach(() => prisma.reservation.deleteMany({ where: { venueId: venueId! } }))

  afterAll(async () => {
    const step = (fn: () => Promise<unknown>) => fn().catch(() => {})
    // 🔴 Sin fixture no se limpia NADA.
    if (!venueId) return
    await step(() => prisma.reservation.deleteMany({ where: { venueId } }))
    await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
    if (staffId) await step(() => prisma.staff.deleteMany({ where: { id: staffId } }))
    if (orgId) await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
  })

  it.each([
    ['alargarla sin moverla', '10:00', '11:30', 90],
    ['acortarla sin moverla', '10:00', '10:30', 30],
    ['moverla y alargarla', '12:00', '14:00', 120],
  ])('🔴 %s: se guarda la duración que eligió la persona', async (_caso, inicio, fin, minutos) => {
    const { id } = await cita('10:00', '11:00')
    await reagendar(id, inicio, fin, minutos)
    expect(await horario(id)).toEqual(quedo(inicio, fin, minutos))
  })

  it('una app ya instalada no manda la duración: dura lo mismo, aunque su fin diga otra cosa', async () => {
    const { id } = await cita('10:00', '11:00')
    await reagendar(id, '12:00', '13:30')
    expect(await horario(id)).toEqual(quedo('12:00', '13:00', 60))
  })

  it('🔴 el historial dice el fin que quedó guardado, no el que pidió la app', async () => {
    const { id } = await cita('10:00', '11:00')
    registro.mockClear()
    await reagendar(id, '12:00', '13:30')
    expect(registro.mock.calls.map(([e]) => e).find(e => e.action === 'RESERVATION_RESCHEDULED')?.data).toMatchObject({
      startsAt: a('12:00'),
      endsAt: a('13:00'),
    })
  })

  it('🔴 pide otro fin sin decir cuánto dura y queda igual que estaba: lo dice, no lo da por cambiado', async () => {
    const { id } = await cita('10:00', '11:00')
    await expect(
      rescheduleReservation(
        venueId!,
        id,
        { startsAt: a('10:00'), endsAt: a('11:30'), expectedStartsAt: a('10:00'), expectedEndsAt: a('11:00') },
        { writeOrigin: 'DASHBOARD' },
        staffId!,
      ),
    ).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('Ya estaba en ese horario') })
  })

  it('no se alarga encima de la siguiente cita de su profesionista, ni fuera de su horario', async () => {
    const { id } = await cita('10:00', '11:00')
    await cita('11:00', '12:00')
    await expect(reagendar(id, '10:00', '11:30', 90)).rejects.toMatchObject({ statusCode: 409 })
    await expect(reagendar(id, '19:00', '20:30', 90)).rejects.toMatchObject({ statusCode: 409 })
    expect(await horario(id)).toEqual(quedo('10:00', '11:00', 60))
    // Hasta donde empieza la otra, sí.
    await reagendar(id, '09:30', '11:00', 90)
    expect(await horario(id)).toEqual(quedo('09:30', '11:00', 90))
  })

  // Codex r1 #7: la preparación también cuenta si su siguiente cita es en otra sucursal del mismo negocio.
  it('no se alarga si su tiempo de preparación invade su cita en otra sucursal', async () => {
    const otra = await prisma.venue.create({
      data: {
        name: 'ITEST DUR Otra',
        slug: `itest-dur-otra-${RUN}`,
        organizationId: orgId!,
        type: 'SALON',
        timezone: 'America/Mexico_City',
      },
    })
    try {
      await prisma.staffVenue.create({ data: { venueId: otra.id, staffId: staffId!, role: 'CASHIER', active: true } })
      await prisma.product.update({ where: { id: productId }, data: { bufferAfterMin: 30 } })
      const { id } = await cita('10:00', '11:00')
      await prisma.reservation.update({ where: { id }, data: { blockedEndsAt: a('11:30') } }) // se agendó con su preparación
      const alla = await cita('11:45', '12:45')
      await prisma.reservation.update({ where: { id: alla.id }, data: { venueId: otra.id, productId: null, productIds: [] } })
      await expect(reagendar(id, '10:00', '11:30', 90)).rejects.toMatchObject({ statusCode: 409 })
      await reagendar(id, '10:00', '11:15', 75) // hasta las 11:45 con su preparación: sí cabe
    } finally {
      await prisma.product.update({ where: { id: productId }, data: { bufferAfterMin: null } })
      await prisma.venue.delete({ where: { id: otra.id } })
    }
  })

  it('por el conector de IA también se puede; la clienta desde su liga conserva la que tenía', async () => {
    const { id } = await cita('10:00', '11:00')
    const mover = { venueId: venueId!, reservationId: id, rescheduledBy: staffId! }
    await rescheduleAppointmentReservation({ ...mover, newStartsAt: a('10:00'), newDurationMin: 90, writeOrigin: 'MCP' })
    expect(await horario(id)).toEqual(quedo('10:00', '11:30', 90))
    await rescheduleAppointmentReservation({ ...mover, newStartsAt: a('12:00'), writeOrigin: 'PUBLIC' })
    expect(await horario(id)).toEqual(quedo('12:00', '13:30', 90))
  })

  it('la duración y el fin tienen que decir lo mismo', async () => {
    const { id } = await cita('10:00', '11:00')
    await expect(reagendar(id, '10:00', '11:30', 45)).rejects.toMatchObject({ statusCode: 400 })
    // Codex r1 #6: un solo minuto de diferencia dejaba guardadas las dos cosas, y al moverla después duraba 89.
    await expect(reagendar(id, '10:00', '11:30', 89)).rejects.toMatchObject({ statusCode: 400 })
    // Codex r2 #7: tampoco por segundos.
    await expect(reagendar(id, '10:00', '11:29:45', 90)).rejects.toMatchObject({ statusCode: 400 })
    expect(await horario(id)).toEqual(quedo('10:00', '11:00', 60))
  })
})
