/**
 * hz:6ecaa6e1:D2 — avisos a la clienta cuando el ESTUDIO mueve o cancela su clase.
 *
 *  - Mover: sólo a las reservas CONFIRMADAS que se movieron (la PENDIENTE recibe la hora nueva al confirmarla), por correo y
 *    WhatsApp, con la hora de antes y la nueva y su MISMA liga. Si mientras tanto la reserva se canceló o la clase se volvió a
 *    mover, ese aviso ya no sale (el vigente es el del otro movimiento).
 *  - Cancelar la clase: correo a cada reserva que se canceló por eso (no hay plantilla de WhatsApp de cancelación).
 *  - Un aviso que falla no detiene a los demás ni lanza.
 */
import { prismaMock } from '@tests/__helpers__/setup'

const mockReagendada = jest.fn()
const mockCancelada = jest.fn()
jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: {
    sendReservationRescheduledEmail: (...a: unknown[]) => mockReagendada(...a),
    sendReservationCancelledEmail: (...a: unknown[]) => mockCancelada(...a),
  },
}))
const mockWhats = jest.fn()
jest.mock('@/services/whatsapp.service', () => ({ sendReservationRescheduleWhatsApp: (...a: unknown[]) => mockWhats(...a) }))

import { avisarClaseCancelada, avisarClaseMovida } from '@/services/reservation/avisosDeClase'

const P = prismaMock
const VENUE = { name: 'Estudio Uno', slug: 'estudio-uno', timezone: 'America/Mexico_City' }
// 16:00Z = 10:00 y 18:00Z = 12:00 en Ciudad de México (lunes 14 de diciembre de 2026).
const ANTES = new Date('2026-12-14T16:00:00Z')
const AHORA = new Date('2026-12-14T18:00:00Z')

const reserva = (over: Record<string, unknown> = {}) => ({
  id: 'r1',
  status: 'CONFIRMED',
  startsAt: AHORA,
  confirmationCode: 'RES-AAA111',
  cancelSecret: 'secreto-1',
  guestName: 'Ana',
  guestEmail: 'ana@correo.mx',
  guestPhone: '+525511112222',
  customer: null,
  product: { name: 'Yoga' },
  ...over,
})

beforeEach(() => {
  jest.clearAllMocks()
  P.venue.findUnique.mockResolvedValue(VENUE as any)
  mockReagendada.mockResolvedValue(true)
  mockCancelada.mockResolvedValue(true)
  mockWhats.mockResolvedValue(true)
})

describe('avisarClaseMovida', () => {
  it('manda correo y WhatsApp a la confirmada, con la hora de antes, la nueva y su misma liga', async () => {
    P.reservation.findMany.mockResolvedValue([reserva()] as any)

    await avisarClaseMovida({ venueId: 'v1', reservationIds: ['r1'], antes: ANTES, nueva: AHORA })

    expect(P.reservation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ venueId: 'v1', id: { in: ['r1'] } }), take: 1 }),
    )
    expect(mockReagendada).toHaveBeenCalledWith(
      'ana@correo.mx',
      expect.objectContaining({
        venueName: 'Estudio Uno',
        serviceName: 'Yoga',
        oldDateTime: expect.stringContaining('10:00'),
        newDateTime: expect.stringContaining('12:00'),
        confirmationCode: 'RES-AAA111',
        manageUrl: expect.stringContaining('/estudio-uno?manage=secreto-1'),
        customMessage: expect.stringContaining('cambió la hora'),
      }),
    )
    expect(mockWhats).toHaveBeenCalledWith('+525511112222', expect.objectContaining({ time: '12:00', venueName: 'Estudio Uno' }))
    expect(mockWhats.mock.calls[0][1].message).toContain('Antes: Yoga')
    expect(mockWhats.mock.calls[0][1].message).toContain('manage=secreto-1')
  })

  it('no avisa a la pendiente, a la cancelada ni a la que ya tiene otra hora (otro movimiento la dejó atrás)', async () => {
    P.reservation.findMany.mockResolvedValue([
      reserva({ id: 'r1', status: 'PENDING' }),
      reserva({ id: 'r2', status: 'CANCELLED' }),
      reserva({ id: 'r3', startsAt: new Date('2026-12-14T20:00:00Z') }),
    ] as any)

    await avisarClaseMovida({ venueId: 'v1', reservationIds: ['r1', 'r2', 'r3'], antes: ANTES, nueva: AHORA })

    expect(mockReagendada).not.toHaveBeenCalled()
    expect(mockWhats).not.toHaveBeenCalled()
  })

  it('usa el correo y el teléfono del cliente si la reserva no trae los suyos', async () => {
    P.reservation.findMany.mockResolvedValue([
      reserva({ guestEmail: null, guestPhone: null, customer: { email: 'cli@correo.mx', phone: '+525533334444' } }),
    ] as any)

    await avisarClaseMovida({ venueId: 'v1', reservationIds: ['r1'], antes: ANTES, nueva: AHORA })

    expect(mockReagendada).toHaveBeenCalledWith('cli@correo.mx', expect.anything())
    expect(mockWhats).toHaveBeenCalledWith('+525533334444', expect.anything())
  })

  it('un aviso que falla no detiene a los demás ni lanza', async () => {
    P.reservation.findMany.mockResolvedValue([
      reserva({ id: 'r1', guestEmail: 'falla@correo.mx' }),
      reserva({ id: 'r2', guestEmail: 'bien@correo.mx' }),
    ] as any)
    mockReagendada.mockRejectedValueOnce(new Error('Resend caído'))
    mockWhats.mockRejectedValue(new Error('Meta caído'))

    await expect(avisarClaseMovida({ venueId: 'v1', reservationIds: ['r1', 'r2'], antes: ANTES, nueva: AHORA })).resolves.toBeUndefined()

    expect(mockReagendada).toHaveBeenCalledTimes(2)
    expect(mockReagendada).toHaveBeenLastCalledWith('bien@correo.mx', expect.anything())
  })

  it('sin reservas no lee nada', async () => {
    await avisarClaseMovida({ venueId: 'v1', reservationIds: [], antes: ANTES, nueva: AHORA })
    expect(P.reservation.findMany).not.toHaveBeenCalled()
  })
})

describe('avisarClaseCancelada', () => {
  it('manda el correo de «canceló tu reservación» con el motivo, a cada reserva cancelada por la clase', async () => {
    P.reservation.findMany.mockResolvedValue([
      reserva({ status: 'CANCELLED', startsAt: ANTES }),
      reserva({ id: 'r2', status: 'CANCELLED', guestEmail: null, customer: null }),
    ] as any)

    await avisarClaseCancelada({ venueId: 'v1', reservationIds: ['r1', 'r2'] })

    expect(mockCancelada).toHaveBeenCalledTimes(1)
    expect(mockCancelada).toHaveBeenCalledWith(
      'ana@correo.mx',
      expect.objectContaining({
        venueName: 'Estudio Uno',
        venueSlug: 'estudio-uno',
        confirmationCode: 'RES-AAA111',
        time: '10:00',
        cancelledBy: 'STAFF',
        reason: expect.stringContaining('canceló la clase'),
      }),
    )
  })

  it('no manda nada a una reserva que ya no está cancelada', async () => {
    P.reservation.findMany.mockResolvedValue([reserva({ status: 'CONFIRMED' })] as any)
    await avisarClaseCancelada({ venueId: 'v1', reservationIds: ['r1'] })
    expect(mockCancelada).not.toHaveBeenCalled()
  })
})
