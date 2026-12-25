import { prismaMock } from '@tests/__helpers__/setup'

const mockCorreo = jest.fn()
const mockWhatsApp = jest.fn()
jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: { sendReservationReminderEmail: (...a: unknown[]) => mockCorreo(...a) },
}))
jest.mock('@/services/whatsapp.service', () => ({ sendReservationReminderWhatsApp: (...a: unknown[]) => mockWhatsApp(...a) }))

import { reservationReminderJob } from '@/jobs/reservation-reminder.job'

const enviados = { findUnique: jest.fn(), upsert: jest.fn() }
Object.assign(prismaMock, { reservationReminderSent: enviados })

const MIN = 60_000
const AHORA = new Date('2026-12-23T18:00:00.000Z')
const SEMANA = 10_080

const reserva = (id: string, faltanMin: number, minutos: number[], canales = ['EMAIL']) => ({
  id,
  confirmationCode: `RES-${id}`,
  cancelSecret: 's',
  guestName: 'Ana' as string | null,
  guestEmail: 'ana@example.com' as string | null,
  guestPhone: '5500000000' as string | null,
  customer: null as null | Record<'firstName' | 'lastName' | 'email' | 'phone', string>,
  startsAt: new Date(AHORA.getTime() + faltanMin * MIN),
  venue: {
    id: 'v1',
    name: 'Mi negocio',
    slug: 'mi-negocio',
    timezone: 'America/Mexico_City',
    reservationSettings: { reminderChannels: canales, reminderMinBefore: minutos } as null | {
      reminderChannels: string[]
      reminderMinBefore: number[]
    },
  },
})

/** La base de mentira aplica el rango de fechas que pide el trabajo: así se ve si una reserva queda fuera de lo que lee. */
function conReservas(reservas: ReturnType<typeof reserva>[]) {
  const anticipos = new Set(reservas.flatMap(r => r.venue.reservationSettings?.reminderMinBefore ?? []))
  prismaMock.$queryRaw.mockResolvedValue([...anticipos].map(minutes => ({ minutes })) as never)
  prismaMock.reservation.findMany.mockImplementation((({ where, take }: any) => {
    const cabe = (f: Date, r: any = {}) => (!r.gt || f > r.gt) && (!r.gte || f >= r.gte) && (!r.lt || f < r.lt) && (!r.lte || f <= r.lte)
    const leToca = (r: any, is: any) => {
      const ajustes = r.venue.reservationSettings
      return is === null ? ajustes === null : !!ajustes?.reminderMinBefore.includes(is.reminderMinBefore.has)
    }
    return Promise.resolve(
      reservas
        .filter(
          r =>
            cabe(r.startsAt, where.startsAt) &&
            where.OR.some(
              (o: any) => cabe(r.startsAt, o.startsAt) && o.OR.some(({ venue }: any) => leToca(r, venue.reservationSettings.is)),
            ),
        )
        .slice(0, take),
    )
  }) as never)
}

describe('recordatorios de reservaciones (hz:0ce0cab8:D13)', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: AHORA, doNotFake: ['nextTick', 'setImmediate'] })
    mockCorreo.mockReset().mockResolvedValue(true)
    mockWhatsApp.mockReset().mockResolvedValue(true)
    enviados.findUnique.mockReset().mockResolvedValue(null)
    enviados.upsert.mockReset().mockResolvedValue({})
  })
  afterEach(() => jest.useRealTimers())

  it.each([
    ['1 semana antes', SEMANA],
    ['48 h antes', 2_880],
    ['24 h antes', 1_440],
    ['2 h antes', 120],
  ])('sale el de %s', async (_nombre, minutos) => {
    conReservas([reserva('r1', minutos, [minutos])])
    await reservationReminderJob.runNow()
    expect(mockCorreo).toHaveBeenCalledTimes(1)
    expect(mockCorreo.mock.calls[0][1]).toMatchObject({ offsetMinutes: minutos })
  })

  it('no manda nada a la que todavía no le toca', async () => {
    conReservas([reserva('r1', 5_000, [SEMANA, 1_440])])
    await reservationReminderJob.runNow()
    expect(mockCorreo).not.toHaveBeenCalled()
  })

  it('una agenda llena de la semana no deja fuera a la que toca hoy: sólo lee las que ya tocan', async () => {
    const semana = Array.from({ length: 600 }, (_, i) => reserva(`s${i}`, 3_000 + i, [SEMANA, 120]))
    conReservas([...semana, reserva('hoy', 120, [SEMANA, 120])])
    await reservationReminderJob.runNow()
    expect(mockCorreo).toHaveBeenCalledTimes(1)
    expect(mockCorreo.mock.calls[0][1]).toMatchObject({ confirmationCode: 'RES-hoy' })
  })

  it('un canal guardado en minúsculas (como lo guardaba la MCP) también sale, y queda registrado en mayúsculas', async () => {
    conReservas([reserva('r1', 120, [120], ['email', 'whatsapp'])])
    await reservationReminderJob.runNow()
    expect(mockCorreo).toHaveBeenCalledTimes(1)
    expect(mockWhatsApp).toHaveBeenCalledTimes(1)
    expect(enviados.upsert.mock.calls.map(([a]: any) => a.create.channel)).toEqual(['EMAIL', 'WHATSAPP'])
  })

  it('la cita de un cliente de la lista usa el correo, el teléfono y el nombre de su ficha', async () => {
    const deLista = {
      ...reserva('r1', 120, [120], ['EMAIL', 'WHATSAPP']),
      guestName: null,
      guestEmail: null,
      guestPhone: null,
      customer: { firstName: 'Lucía', lastName: 'Ramos', email: 'lucia@example.com', phone: '5511111111' },
    }
    conReservas([deLista])
    await reservationReminderJob.runNow()
    expect(mockCorreo.mock.calls[0][0]).toBe('lucia@example.com')
    expect(mockCorreo.mock.calls[0][1]).toMatchObject({ customerName: 'Lucía Ramos' })
    expect(mockWhatsApp.mock.calls[0][0]).toBe('5511111111')
  })

  it('quien nunca guardó Configuración manda los que ve prendidos: Email, 24 h y 2 h antes', async () => {
    const sinFila = (id: string, faltan: number) => {
      const r = reserva(id, faltan, [])
      return { ...r, venue: { ...r.venue, reservationSettings: null } }
    }
    conReservas([sinFila('r1', 1_440), sinFila('r2', 120), sinFila('r3', 60)])
    await reservationReminderJob.runNow()
    expect(mockCorreo.mock.calls.map(([, d]) => [d.confirmationCode, d.offsetMinutes])).toEqual([
      ['RES-r1', 1_440],
      ['RES-r2', 120],
    ])
    expect(mockWhatsApp).not.toHaveBeenCalled()
  })

  it('si se perdió una vuelta, sale en la siguiente', async () => {
    conReservas([reserva('r1', 111, [120])])
    await reservationReminderJob.runNow()
    expect(mockCorreo).toHaveBeenCalledTimes(1)
  })

  it('no le toca a la pendiente, a la socia de un pase ni a un negocio suspendido o cerrado', async () => {
    conReservas([reserva('r1', 120, [120])])
    await reservationReminderJob.runNow()
    const { where } = prismaMock.reservation.findMany.mock.calls.at(-1)![0] as any
    expect(where.status).toBe('CONFIRMED')
    expect(where.aggregatorBooking).toEqual({ is: null })
    expect(where.venue.status).toEqual({ not: 'LIVE_DEMO', notIn: ['SUSPENDED', 'ADMIN_SUSPENDED', 'CLOSED'] })
  })

  it('si la reserva trae otro contacto, manda el de la ficha del cliente', async () => {
    const customer = { firstName: 'Lucía', lastName: 'Ramos', email: 'lucia@example.com', phone: '5511111111' }
    conReservas([{ ...reserva('r1', 120, [120], ['EMAIL', 'WHATSAPP']), customer }])
    await reservationReminderJob.runNow()
    expect(mockCorreo.mock.calls.map(([a]) => a)).toEqual(['lucia@example.com'])
    expect(mockWhatsApp.mock.calls.map(([a]) => a)).toEqual(['5511111111'])
  })

  it('dos vueltas encimadas mandan uno', async () => {
    conReservas([reserva('r1', 120, [120])])
    await Promise.all([reservationReminderJob.runNow(), reservationReminderJob.runNow()])
    expect(mockCorreo).toHaveBeenCalledTimes(1)
  })

  it('un envío colgado no deja sin recordatorio a los demás', async () => {
    mockCorreo.mockReturnValueOnce(new Promise(() => {}))
    conReservas([reserva('r1', 120, [120]), reserva('r2', 121, [120])])
    const vuelta = reservationReminderJob.runNow()
    await jest.advanceTimersByTimeAsync(15_000)
    await vuelta
    expect(mockCorreo.mock.calls.map(([, d]) => d.confirmationCode)).toEqual(['RES-r1', 'RES-r2'])
    expect(enviados.upsert.mock.calls.map(([a]: any) => a.create.success)).toEqual([false, true])
  })

  describe('la cita se movió después de avisar (hz:0adff0ce:D4)', () => {
    const hace = (min: number) => ({ sentAt: new Date(AHORA.getTime() - min * MIN) })

    it.each([
      ['24 h antes, movida 3 días', 1_440, 3 * 1_440],
      ['1 semana antes, movida un día', SEMANA, 1_440],
      ['2 h antes, movida una hora', 120, 60],
      ['2 h antes, movida 15 minutos', 120, 15],
    ])('sale otra vez para la fecha nueva: %s', async (_nombre, minutos, avisadoHace) => {
      enviados.findUnique.mockResolvedValue(hace(avisadoHace))
      conReservas([reserva('r1', minutos, [minutos])])
      await reservationReminderJob.runNow()
      expect(mockCorreo).toHaveBeenCalledTimes(1)
      // La marca pasa a la fecha nueva: la siguiente vuelta ya no lo repite.
      expect(enviados.upsert.mock.calls[0][0].update).toEqual({ sentAt: AHORA, success: true, errorMessage: null })
    })

    it.each([
      ['no se movió: salió en la vuelta anterior', 115, 5],
      ['no se movió: salió al abrir su ventana y ésta es la última vuelta', 108, 14],
      ['se movió 10 minutos', 122, 10],
    ])('no manda dos seguidos: %s', async (_nombre, faltan, avisadoHace) => {
      enviados.findUnique.mockResolvedValue(hace(avisadoHace))
      conReservas([reserva('r1', faltan, [120])])
      await reservationReminderJob.runNow()
      expect(mockCorreo).not.toHaveBeenCalled()
      expect(enviados.upsert).not.toHaveBeenCalled()
    })
  })
})
