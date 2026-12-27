/**
 * Integration (REAL DB) — hz:4088e050:D6: dos personas reagendan la misma reserva.
 *
 * Antes: RECEPCIÓN A abre «Reagendar» de una reserva de 10:00 a 11:00 y sólo cambia el «Fin» a 11:30 → RECEPCIÓN B la mueve a las 10:15 y el
 * CLIENTE recibe su aviso → A confirma y el SERVIDOR la regresa a las 10:00 sin decirle nada a nadie. Ahora la pantalla manda el horario que
 * tenía enfrente: si ya no es ése, 409 con el de hoy, sin guardar ni avisar.
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test'

import '../../__helpers__/integration-setup'
import prisma from '@/utils/prismaClient'
import emailService from '@/services/email.service'
import { rescheduleReservation } from '@/services/dashboard/reservation.dashboard.service'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
}))

// El registro de verdad: con él, el segundo intento sabe que ya se avisó.
jest.mock('@/services/dashboard/activity-log.service', () => jest.requireActual('@/services/dashboard/activity-log.service'))

const RUN = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`
// Un lunes a futuro, en la hora de México (UTC-6).
const a = (hhmm: string) => new Date(`2031-01-06T${hhmm}:00-06:00`)

describe('hz:4088e050:D6 — reagendar con la hoja vieja (integration, real DB)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let staffId: string | undefined
  let k = 0
  const correo = jest.spyOn(emailService, 'sendReservationRescheduledEmail').mockResolvedValue(true)

  const reserva = () =>
    prisma.reservation.create({
      data: {
        venueId: venueId!,
        confirmationCode: `ITEST-REA-${RUN}-${++k}`,
        startsAt: a('10:00'),
        endsAt: a('11:00'),
        blockedEndsAt: a('11:00'),
        duration: 60,
        status: 'CONFIRMED',
        guestName: 'Ana',
        guestEmail: 'ana@test.com',
        statusLog: [{ status: 'CONFIRMED', at: new Date().toISOString(), by: null }],
      },
    })

  type Horario = [string, string]
  const reagendar = (id: string, [inicio, fin]: Horario, visto?: Horario, notificationChannel: 'email' | 'none' = 'email') =>
    rescheduleReservation(
      venueId!,
      id,
      {
        startsAt: a(inicio),
        endsAt: a(fin),
        notificationChannel,
        ...(visto && { expectedStartsAt: a(visto[0]), expectedEndsAt: a(visto[1]) }),
      },
      { writeOrigin: 'DASHBOARD' },
      staffId!,
    )

  const horario = async (id: string) => {
    const r = await prisma.reservation.findUniqueOrThrow({ where: { id } })
    return [r.startsAt, r.endsAt, r.duration]
  }

  beforeEach(() => correo.mockClear())

  beforeAll(async () => {
    orgId = (await prisma.organization.create({ data: { name: 'ITEST REA Org', email: `itest-rea-${RUN}@test.com`, phone: '5550000000' } }))
      .id
    venueId = (
      await prisma.venue.create({
        data: {
          name: 'ITEST REA Venue',
          slug: `itest-rea-${RUN}`,
          organizationId: orgId,
          address: 'X',
          city: 'X',
          state: 'X',
          country: 'MX',
          zipCode: '00000',
          timezone: 'America/Mexico_City',
        },
      })
    ).id
    staffId = (
      await prisma.staff.create({
        data: {
          email: `recep-rea-${RUN}@test.com`,
          firstName: 'Recepción',
          lastName: 'ITEST',
          venues: { create: { venueId: venueId!, role: 'CASHIER', active: true } },
        },
      })
    ).id
  })

  afterAll(async () => {
    const step = (fn: () => Promise<unknown>) => fn().catch(() => {})
    // 🔴 Sin fixture no se limpia NADA.
    if (!venueId) return
    await step(() => prisma.activityLog.deleteMany({ where: { venueId } }))
    await step(() => prisma.reservation.deleteMany({ where: { venueId } }))
    await step(() => prisma.staffVenue.deleteMany({ where: { venueId } }))
    await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
    if (staffId) await step(() => prisma.staff.deleteMany({ where: { id: staffId } }))
    if (orgId) await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
    await prisma.$disconnect()
  })

  it('🔴 B la movió a las 10:15 y A confirma su hoja de las 10:00: no se guarda, no se avisa, y dice cómo está hoy', async () => {
    const { id } = await reserva()
    await reagendar(id, ['10:15', '11:15'], ['10:00', '11:00'])
    correo.mockClear()

    const deA = reagendar(id, ['10:00', '11:30'], ['10:00', '11:00'])
    await expect(deA).rejects.toMatchObject({
      statusCode: 409,
      code: 'APPOINTMENT_TIME_CHANGED',
      details: { reservationId: id, startsAt: a('10:15'), endsAt: a('11:15') },
    })
    await expect(deA).rejects.toThrow(/^Ya la habían movido: ahora es lun 6 de ene, 10:15 a 11:15\./)
    expect(await horario(id)).toEqual([a('10:15'), a('11:15'), 60])
    expect(correo).not.toHaveBeenCalled()
    // Lo revisa y lo vuelve a pedir, ya desde el horario de hoy.
    await reagendar(id, ['10:15', '11:30'], ['10:15', '11:15'])
    expect(await horario(id)).toEqual([a('10:15'), a('11:30'), 75])
  })

  it('🔴 B sólo le cambió el fin: también cuenta', async () => {
    const { id } = await reserva()
    await reagendar(id, ['10:00', '10:30'], ['10:00', '11:00'])
    await expect(reagendar(id, ['12:00', '13:00'], ['10:00', '11:00'])).rejects.toMatchObject({ code: 'APPOINTMENT_TIME_CHANGED' })
    expect(await horario(id)).toEqual([a('10:00'), a('10:30'), 30])
  })

  it('🔴 A y B confirman al mismo tiempo: gana una y la otra se entera', async () => {
    const { id } = await reserva()
    const visto: Horario = ['10:00', '11:00']
    const [uno, dos] = await Promise.allSettled([reagendar(id, ['12:00', '13:00'], visto), reagendar(id, ['16:00', '17:00'], visto)])
    const [ganadora, perdedora] = uno.status === 'fulfilled' ? [a('12:00'), dos] : [a('16:00'), uno]
    expect(perdedora).toMatchObject({ status: 'rejected', reason: { code: 'APPOINTMENT_TIME_CHANGED' } })
    expect((await horario(id))[0]).toEqual(ganadora)
    expect(correo).toHaveBeenCalledTimes(1)
  })

  it('repetir el mismo cambio (se perdió la respuesta) contesta que quedó, sin un segundo aviso', async () => {
    const { id } = await reserva()
    await reagendar(id, ['12:00', '13:00'], ['10:00', '11:00'])
    await esperaElRegistro(id)
    await reagendar(id, ['12:00', '13:00'], ['10:00', '11:00'])
    expect(await horario(id)).toEqual([a('12:00'), a('13:00'), 60])
    expect(correo).toHaveBeenCalledTimes(1)
  })

  // Codex r1 #2: el correo del primero todavía va en camino, así que su registro aún no existe.
  it('🔴 A y B eligen la misma hora al mismo tiempo: las dos quedan bien y al cliente le llega un solo aviso', async () => {
    correo.mockImplementation(() => new Promise(r => setTimeout(() => r(true), 500)))
    const { id } = await reserva()
    const visto: Horario = ['10:00', '11:00']
    await Promise.all([reagendar(id, ['12:00', '13:00'], visto), reagendar(id, ['12:00', '13:00'], visto)])
    correo.mockResolvedValue(true)
    expect(await horario(id)).toEqual([a('12:00'), a('13:00'), 60])
    expect(correo).toHaveBeenCalledTimes(1)
    await esperaElRegistro(id)
    expect(await prisma.activityLog.count({ where: { entityId: id, action: 'RESERVATION_RESCHEDULED' } })).toBe(1)
  })

  it('si la primera la movió «Sin notificación», la segunda sí le avisa al cliente', async () => {
    const { id } = await reserva()
    await reagendar(id, ['12:00', '13:00'], ['10:00', '11:00'], 'none')
    await esperaElRegistro(id)
    await reagendar(id, ['12:00', '13:00'], ['10:00', '11:00'])
    expect(correo).toHaveBeenCalledTimes(1)
    expect(correo.mock.calls[0][1]).toMatchObject({ oldDateTime: '6 de enero de 2031, 10:00', newDateTime: '6 de enero de 2031, 12:00' })
  })

  it('nadie la movió: se guarda como siempre', async () => {
    const { id } = await reserva()
    await reagendar(id, ['12:00', '13:30'], ['10:00', '11:00'])
    expect(await horario(id)).toEqual([a('12:00'), a('13:30'), 90])
  })

  it('una app ya instalada no manda lo que veía: sigue como hoy', async () => {
    const { id } = await reserva()
    await reagendar(id, ['10:15', '11:15'])
    await reagendar(id, ['10:00', '11:30'])
    expect(await horario(id)).toEqual([a('10:00'), a('11:30'), 90])
  })

  it('si mientras tanto la cancelaron, lo dice (no habla de la hora)', async () => {
    const { id } = await reserva()
    await prisma.reservation.update({ where: { id }, data: { status: 'CANCELLED', startsAt: a('10:15') } })
    await expect(reagendar(id, ['12:00', '13:00'], ['10:00', '11:00'])).rejects.toThrow(/^No se puede cambiar/)
  })

  /** `logAction` no se espera: el segundo intento lee ese registro para no avisar dos veces. */
  async function esperaElRegistro(id: string) {
    for (let i = 0; i < 50; i++) {
      if (await prisma.activityLog.count({ where: { entityId: id, action: 'RESERVATION_RESCHEDULED' } })) return
      await new Promise(r => setTimeout(r, 100))
    }
    throw new Error('El registro del reagendar no llegó')
  }
})
