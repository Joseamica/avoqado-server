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
  guestName: 'Ana',
  guestEmail: 'ana@example.com',
  guestPhone: '5500000000',
  startsAt: new Date(AHORA.getTime() + faltanMin * MIN),
  venue: {
    id: 'v1',
    name: 'Mi negocio',
    slug: 'mi-negocio',
    timezone: 'America/Mexico_City',
    reservationSettings: { reminderChannels: canales, reminderMinBefore: minutos },
  },
})

/** La base de mentira aplica el rango de fechas que pide el trabajo: así se ve si una reserva queda fuera de lo que lee. */
function conReservas(reservas: ReturnType<typeof reserva>[]) {
  const anticipos = new Set(reservas.flatMap(r => r.venue.reservationSettings.reminderMinBefore))
  prismaMock.$queryRaw.mockResolvedValue([...anticipos].map(minutes => ({ minutes })) as never)
  prismaMock.reservation.findMany.mockImplementation((({ where, take }: any) => {
    const cabe = (f: Date, r: any = {}) => (!r.gt || f > r.gt) && (!r.gte || f >= r.gte) && (!r.lt || f < r.lt) && (!r.lte || f <= r.lte)
    return Promise.resolve(
      reservas
        .filter(r => cabe(r.startsAt, where.startsAt) && (!where.OR || where.OR.some((o: any) => cabe(r.startsAt, o.startsAt))))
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

  it('no lee reservaciones si ningún negocio tiene recordatorios', async () => {
    prismaMock.$queryRaw.mockResolvedValue([])
    prismaMock.reservation.findMany.mockClear()
    await reservationReminderJob.runNow()
    expect(prismaMock.reservation.findMany).not.toHaveBeenCalled()
  })
})
