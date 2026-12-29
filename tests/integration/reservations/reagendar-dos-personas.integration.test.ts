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
import { sendReservationRescheduleWhatsApp } from '@/services/whatsapp.service'
import { rescheduleReservation } from '@/services/dashboard/reservation.dashboard.service'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
}))

// El registro de verdad: de ahí sale si al cliente ya se le avisó.
jest.mock('@/services/dashboard/activity-log.service', () => jest.requireActual('@/services/dashboard/activity-log.service'))

jest.mock('@/services/whatsapp.service', () => ({
  ...jest.requireActual('@/services/whatsapp.service'),
  sendReservationRescheduleWhatsApp: jest.fn().mockResolvedValue(undefined),
}))
const whatsapp = jest.mocked(sendReservationRescheduleWhatsApp)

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
        guestPhone: '+525500000000',
        statusLog: [{ status: 'CONFIRMED', at: new Date().toISOString(), by: null }],
      },
    })

  type Horario = [string, string]
  const reagendar = (id: string, [inicio, fin]: Horario, visto?: Horario, canal: 'email' | 'push' = 'email') =>
    rescheduleReservation(
      venueId!,
      id,
      {
        startsAt: a(inicio),
        endsAt: a(fin),
        notificationChannel: canal,
        ...(visto && { expectedStartsAt: a(visto[0]), expectedEndsAt: a(visto[1]) }),
      },
      { writeOrigin: 'DASHBOARD' },
      staffId!,
    )

  const actual = (id: string) => prisma.reservation.findUniqueOrThrow({ where: { id } })
  const horario = async (id: string) => {
    const r = await actual(id)
    return [r.startsAt, r.endsAt, r.duration]
  }

  beforeEach(() => {
    correo.mockClear()
    whatsapp.mockClear()
  })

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
    // Se lee antes de lanzar lo de A: si se lee después y A contesta primero, su rechazo queda sin quien lo espere y Jest lo da por error.
    const { updatedAt } = await actual(id)

    const deA = reagendar(id, ['10:00', '11:30'], ['10:00', '11:00'])
    await expect(deA).rejects.toMatchObject({
      statusCode: 409,
      code: 'APPOINTMENT_TIME_CHANGED',
      // Con cuándo cambió: la pantalla no pone este horario sobre uno más nuevo (Codex r2 #4).
      details: { reservationId: id, startsAt: a('10:15'), endsAt: a('11:15'), updatedAt },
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

  // Codex r2 #1, #2 y #8: contestar «listo» obligaba a adivinar si el otro ya le había avisado al cliente. Aquí se dice cómo está y ya.
  it('🔴 ya está justo como se pide (se perdió la respuesta, u otra persona eligió lo mismo): lo dice, y no avisa otra vez', async () => {
    const { id } = await reserva()
    await reagendar(id, ['12:00', '13:00'], ['10:00', '11:00'])
    const otraVez = reagendar(id, ['12:00', '13:00'], ['10:00', '11:00'])
    await expect(otraVez).rejects.toMatchObject({ code: 'APPOINTMENT_TIME_CHANGED', details: { startsAt: a('12:00'), endsAt: a('13:00') } })
    await expect(otraVez).rejects.toThrow('Ya estaba en ese horario: lun 6 de ene, 12:00 a 13:00. Esta vez no se le avisó al cliente.')
    expect(await horario(id)).toEqual([a('12:00'), a('13:00'), 60])
    expect(correo).toHaveBeenCalledTimes(1)
  })

  it('🔴 tres personas eligen la misma hora al mismo tiempo: la guarda una y al cliente le llega un solo aviso', async () => {
    const { id } = await reserva()
    const visto: Horario = ['10:00', '11:00']
    const r = await Promise.allSettled([1, 2, 3].map(() => reagendar(id, ['12:00', '13:00'], visto)))
    expect(r.map(x => x.status).sort()).toEqual(['fulfilled', 'rejected', 'rejected'])
    expect(await horario(id)).toEqual([a('12:00'), a('13:00'), 60])
    expect(correo).toHaveBeenCalledTimes(1)
  })

  // Codex r3 #3: el aviso se anota al terminar de mandarlo. Con el de B en camino, el último anotado era el de A, igual al de C, y el de C se saltaba.
  it('🔴 A la alarga, B la acorta y C la vuelve a alargar mientras sale el aviso de B: al cliente le llega el de C', async () => {
    const { id } = await reserva()
    await reagendar(id, ['10:00', '11:30'], ['10:00', '11:00'])
    while (!(await prisma.activityLog.count({ where: { entityId: id } }))) await new Promise(r => setTimeout(r, 20))
    let sale = (_ok: boolean) => {}
    correo.mockImplementationOnce(() => new Promise(r => (sale = r)))
    const deB = reagendar(id, ['10:00', '11:00'], ['10:00', '11:30'])
    while (correo.mock.calls.length < 2) await new Promise(r => setTimeout(r, 20))
    await reagendar(id, ['10:00', '11:30'], ['10:00', '11:00'])
    sale(true)
    await deB
    expect(correo).toHaveBeenCalledTimes(3)
  })

  // Codex r4 #2: con lo que se veía igual a lo que hay Y a lo que se pide, no cambiaba nada y aun así salía otro correo.
  it('🔴 pide justo el horario que ya tiene y que ya veía: lo dice, y no avisa', async () => {
    const { id } = await reserva()
    await expect(reagendar(id, ['10:00', '11:00'], ['10:00', '11:00'])).rejects.toThrow(/^Ya estaba en ese horario/)
    expect(correo).not.toHaveBeenCalled()
  })

  // Codex r4 #5: el aviso se redactaba con la lectura de antes de tomar la reserva; si alguien la cambia en medio, no decía el fin nuevo.
  it('🔴 A la alarga justo antes de que B la acorte: el aviso de B dice de qué hora a qué hora cambió de verdad', async () => {
    const { id } = await reserva()
    const leer = prisma.reservation.findFirst.bind(prisma.reservation)
    const espia = jest.spyOn(prisma.reservation, 'findFirst').mockImplementationOnce((async (args: never) => {
      const deAntes = await leer(args)
      await reagendar(id, ['10:00', '11:30'], ['10:00', '11:00'])
      return deAntes
    }) as never)
    await reagendar(id, ['10:00', '11:00'], ['10:00', '11:30'])
    espia.mockRestore()
    expect(correo.mock.calls.map(([, d]) => [d.oldDateTime.slice(-13), d.newDateTime.slice(-13)])).toEqual([
      ['10:00 a 11:00', '10:00 a 11:30'],
      ['10:00 a 11:30', '10:00 a 11:00'],
    ])
  })

  // Codex r4 #4: el correo de respaldo de A salía después del de B, con la hora que ya no era.
  it('🔴 el WhatsApp de A falla cuando B ya la movió otra vez: no sale el correo de respaldo con la hora vieja', async () => {
    const { id } = await reserva()
    let falla = (_e: Error) => {}
    whatsapp.mockImplementationOnce(() => new Promise((_, no) => (falla = no)))
    const deA = reagendar(id, ['12:00', '13:00'], ['10:00', '11:00'], 'push')
    while (!whatsapp.mock.calls.length) await new Promise(r => setTimeout(r, 20))
    await reagendar(id, ['14:00', '15:00'], ['12:00', '13:00'])
    falla(new Error('WhatsApp no contestó'))
    await deA
    expect(correo.mock.calls.map(([, d]) => d.newDateTime.slice(-5))).toEqual(['14:00'])
  })

  it('🔴 el WhatsApp de A falla cuando ya la cancelaron: no sale el correo de respaldo que la daría por vigente', async () => {
    const { id } = await reserva()
    whatsapp.mockImplementationOnce(async () => {
      await prisma.reservation.update({ where: { id }, data: { status: 'CANCELLED' } })
      throw new Error('WhatsApp no contestó')
    })
    await reagendar(id, ['12:00', '13:00'], ['10:00', '11:00'], 'push')
    expect(correo).not.toHaveBeenCalled()
  })

  it('🔴 al moverla y alargarla a la vez, el aviso también dice a qué hora termina', async () => {
    const { id } = await reserva()
    await reagendar(id, ['12:00', '13:30'], ['10:00', '11:00'])
    await reagendar(id, ['15:00', '16:30'], ['12:00', '13:30'])
    const avisos = correo.mock.calls.map(([, d]) => [d.oldDateTime.split(', ')[1], d.newDateTime.split(', ')[1]])
    // Mover sin cambiar cuánto dura sigue como siempre: sólo el inicio.
    expect(avisos).toEqual([
      ['10:00 a 11:00', '12:00 a 13:30'],
      ['12:00', '15:00'],
    ])
  })

  it('el WhatsApp falla y nadie más la movió: el correo de respaldo sí sale', async () => {
    const { id } = await reserva()
    whatsapp.mockRejectedValueOnce(new Error('WhatsApp no contestó'))
    await reagendar(id, ['12:00', '13:00'], ['10:00', '11:00'], 'push')
    expect(correo.mock.calls.map(([, d]) => d.newDateTime.slice(-5))).toEqual(['12:00'])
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
})
