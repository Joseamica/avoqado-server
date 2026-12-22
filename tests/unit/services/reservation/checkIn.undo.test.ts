import { prismaMock } from '@tests/__helpers__/setup'
import { ConflictError } from '@/errors/AppError'

jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}))

/**
 * Fase 5 · D16 — deshacer un check-in.
 *
 * El kiosco es autoservicio: alguien va a tocar el nombre equivocado. Hoy eso es una
 * puerta de un solo sentido — `CHECKED_IN` no se revierte desde ninguna pantalla, y la
 * clase queda con un asistente que nunca llegó y un ausente marcado como presente.
 *
 * Lo que NO puede hacer el undo es borrar dinero: si el check-in abrió una orden y esa
 * orden ya se cobró, revertir el estado dejaría un cobro colgando de una reserva que
 * dice que nadie vino. Ahí se para y se le dice al negocio por qué.
 */
describe('Fase 5 · deshacer el check-in', () => {
  const actor = { type: 'HUMAN' as const, staffId: 'staff-1' }
  const base = {
    id: 'res-1',
    venueId: 'venue-1',
    status: 'CHECKED_IN',
    confirmationCode: 'ABC123',
    checkedInAt: new Date('2026-08-24T18:00:00Z'),
    statusLog: [
      { status: 'CONFIRMED', at: '2026-08-24T10:00:00Z', by: 'staff-9' },
      { status: 'CHECKED_IN', at: '2026-08-24T18:00:00Z', by: 'staff-1', source: 'KIOSK' },
    ],
  }

  let tx: any
  beforeEach(() => {
    jest.clearAllMocks()
    tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'res-1' }]),
      reservation: {
        findFirst: jest.fn().mockResolvedValue({ ...base }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ ...base, status: 'CONFIRMED' }),
      },
      order: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null) },
      venue: { findUniqueOrThrow: jest.fn().mockResolvedValue({ organizationId: 'org-1' }) },
      activityLog: { create: jest.fn().mockResolvedValue({}) },
      idempotencyRequest: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      reservationNoShowCorrection: { findUnique: jest.fn().mockResolvedValue(null) },
    }
  })

  const cmd = () => ({
    reservationId: 'res-1',
    venueId: 'venue-1',
    actor,
    source: 'DASHBOARD' as const,
    now: new Date('2026-08-24T18:05:00Z'),
  })

  it('🔴 devuelve la reserva al estado que tenía ANTES del check-in', async () => {
    const { undoCheckIn } = await import('@/services/reservation/checkIn.service')

    const res = await undoCheckIn(tx, cmd())

    expect(res.outcome).toBe('UNDONE')
    const data = tx.reservation.updateMany.mock.calls[0][0].data
    expect(data.status).toBe('CONFIRMED') // no PENDING inventado: es lo que decía su bitácora
    expect(data.checkedInAt).toBeNull()
  })

  it('🔴 NO deshace si la orden del check-in ya se cobró', async () => {
    const suya = { id: 'ord-1', items: [], payments: [{ id: 'pay-1', status: 'COMPLETED' }] }
    tx.order.findMany.mockImplementation(async ({ where }: any) => (where.items ? [] : [suya]))
    const { undoCheckIn } = await import('@/services/reservation/checkIn.service')

    await expect(undoCheckIn(tx, cmd())).rejects.toThrow(/cobr/i)
    expect(tx.reservation.updateMany).not.toHaveBeenCalled()
  })

  it('🔴 deja rastro de quién lo deshizo y por qué', async () => {
    const { undoCheckIn } = await import('@/services/reservation/checkIn.service')

    await undoCheckIn(tx, { ...cmd(), reason: 'se tocó el nombre equivocado' })

    expect(tx.activityLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'RESERVATION_CHECK_IN_UNDONE', entityId: 'res-1' }),
      }),
    )
    const log = tx.reservation.updateMany.mock.calls[0][0].data.statusLog
    expect(log[log.length - 1]).toEqual(expect.objectContaining({ reason: 'se tocó el nombre equivocado' }))
  })

  it('sin motivo, el historial de la reserva dice que se deshizo la llegada (no sólo «Confirmada» otra vez)', async () => {
    const { undoCheckIn } = await import('@/services/reservation/checkIn.service')

    await undoCheckIn(tx, cmd())

    expect(tx.reservation.updateMany.mock.calls[0][0].data.statusLog.at(-1)).toMatchObject({ reason: 'Se deshizo la llegada' })
  })

  it('🔴 repetirlo no truena: ya estaba deshecho', async () => {
    tx.reservation.findFirst.mockResolvedValue({ ...base, status: 'CONFIRMED', checkedInAt: null })
    const { undoCheckIn } = await import('@/services/reservation/checkIn.service')

    const res = await undoCheckIn(tx, cmd())

    expect(res.outcome).toBe('ALREADY_UNDONE')
    expect(tx.reservation.updateMany).not.toHaveBeenCalled()
  })

  it('🔴 D4 · el CAS también exige que NO haya corrección (aunque la corrección haya llegado después del chequeo)', async () => {
    const { undoCheckIn } = await import('@/services/reservation/checkIn.service')

    await undoCheckIn(tx, cmd())

    expect(tx.reservation.updateMany.mock.calls[0][0].where).toEqual({
      id: 'res-1',
      venueId: 'venue-1',
      status: 'CHECKED_IN',
      noShowCorrection: { is: null },
    })
  })

  it('🔴 sellos (hz:ca384958:D4): el MISMO CAS borra la marca del sello de la llegada, así el barrido ya no la sella', async () => {
    const { undoCheckIn } = await import('@/services/reservation/checkIn.service')

    await undoCheckIn(tx, cmd())

    expect(tx.reservation.updateMany.mock.calls[0][0].data).toMatchObject({ checkedInAt: null, stampEligibleAt: null })
  })

  it('🔴 D4 · una llegada que corrigió un «No asistió» no se deshace (la clase se devolvería dos veces)', async () => {
    tx.reservationNoShowCorrection.findUnique.mockResolvedValue({ id: 'corr-1', resolvedAt: new Date() })
    const { undoCheckIn, CHECK_IN_UNDO_NOT_APPLICABLE } = await import('@/services/reservation/checkIn.service')

    const err = await undoCheckIn(tx, cmd()).catch(e => e)

    expect(err).toBeInstanceOf(ConflictError)
    expect(err.code).toBe(CHECK_IN_UNDO_NOT_APPLICABLE)
    expect(err.message).toBe('Esta llegada corrigió un “No asistió”: no se puede deshacer.')
    expect(tx.reservationNoShowCorrection.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { reservationId: 'res-1' } }))
    expect(tx.reservation.updateMany).not.toHaveBeenCalled()
    expect(tx.activityLog.create).not.toHaveBeenCalled()
  })

  it('🔴 no revive una reserva cancelada', async () => {
    tx.reservation.findFirst.mockResolvedValue({ ...base, status: 'CANCELLED' })
    const { undoCheckIn } = await import('@/services/reservation/checkIn.service')

    await expect(undoCheckIn(tx, cmd())).rejects.toThrow()
    expect(tx.reservation.updateMany).not.toHaveBeenCalled()
  })
})
