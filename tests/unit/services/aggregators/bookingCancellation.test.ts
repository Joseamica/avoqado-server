import { prismaMock } from '@tests/__helpers__/setup'
import { logAction } from '@/services/dashboard/activity-log.service'
import {
  cancelCopiesOfCancelledClass,
  cancelCopiesOfMovedClass,
  cancelPassBookingsOfReplacedOccurrence,
  ingestBookingCancelled,
  trailRescheduledCopies,
} from '@/services/aggregators/core/bookingIngestion.service'

const logActionMock = logAction as jest.Mock
const NOW = new Date(Date.now() + 3600e3)
const conn = { id: 'c1', venueId: 'v1', provider: 'TOTALPASS' as const }
const ev = { kind: 'BOOKING_CANCELLED' as const, externalBookingId: 'slot-1', late: false, placeId: 'place-1' }
const acceptedBooking = { id: 'b1', reservationId: 'r1', classSessionId: 's1', decision: 'ACCEPTED' }

// Los «Once» que un camino no consume se quedarían para la prueba siguiente: se limpian todos.
beforeEach(() => {
  for (const fn of [
    prismaMock.aggregatorBooking.findUnique,
    prismaMock.aggregatorBooking.update,
    prismaMock.aggregatorBooking.updateMany,
    prismaMock.reservation.findFirst,
    prismaMock.reservation.updateMany,
    prismaMock.aggregatorOutbox.findFirst,
    prismaMock.aggregatorOutbox.create,
    prismaMock.aggregatorOutbox.update,
  ])
    fn.mockReset()
})

describe('ingestBookingCancelled', () => {
  // nuevo
  it('cancela la Reservation, deja rastro y libera el lugar', async () => {
    prismaMock.aggregatorBooking.findUnique.mockResolvedValueOnce(acceptedBooking as any)
    prismaMock.reservation.findFirst.mockResolvedValueOnce({ id: 'r1', status: 'CONFIRMED', statusLog: [] } as any)
    prismaMock.reservation.updateMany.mockResolvedValueOnce({ count: 1 } as any)
    prismaMock.aggregatorOutbox.findFirst.mockResolvedValue(null)
    await expect(ingestBookingCancelled(conn, { ...ev, late: true }, NOW)).resolves.toBe('CANCELLED')
    const upd = prismaMock.reservation.updateMany.mock.calls[0][0]
    expect(upd.where).toMatchObject({ id: 'r1', status: { in: ['PENDING', 'CONFIRMED'] } })
    expect(upd.data.status).toBe('CANCELLED')
    expect(JSON.stringify(upd.data.statusLog)).toContain('late')
    expect(prismaMock.aggregatorBooking.update.mock.calls[0][0].data).toEqual({ decision: 'CANCELLED' })
    expect(prismaMock.aggregatorOutbox.create.mock.calls[0][0].data.operation).toBe('SYNC_SESSION')
  })

  it('llena la cancelación como el dashboard y el renglón de statusLog trae fuente y nota', async () => {
    prismaMock.aggregatorBooking.findUnique.mockResolvedValueOnce(acceptedBooking as any)
    prismaMock.reservation.findFirst.mockResolvedValueOnce({
      id: 'r1',
      status: 'PENDING',
      statusLog: [{ status: 'CONFIRMED', at: 'x', by: null }],
    } as any)
    prismaMock.reservation.updateMany.mockResolvedValueOnce({ count: 1 } as any)
    prismaMock.aggregatorOutbox.findFirst.mockResolvedValue(null)
    await expect(ingestBookingCancelled(conn, ev, NOW)).resolves.toBe('CANCELLED')

    const findArgs = prismaMock.reservation.findFirst.mock.calls[0][0]
    expect(findArgs.where).toEqual({ id: 'r1', venueId: 'v1' })
    const data = prismaMock.reservation.updateMany.mock.calls[0][0].data
    expect(data.cancelledAt).toEqual(NOW)
    expect(data.cancelledBy).toBe('CUSTOMER')
    expect(data.cancellationReason).toBe('Cancelada por el socio en TOTALPASS')
    expect(data.statusLog).toEqual([
      { status: 'CONFIRMED', at: 'x', by: null },
      { status: 'CANCELLED', at: NOW.toISOString(), by: null, source: 'PASS:TOTALPASS', note: 'cancel' },
    ])
    expect(prismaMock.aggregatorOutbox.create.mock.calls[0][0].data).toMatchObject({ classSessionId: 's1', connectionId: 'c1' })
  })

  it('deja el rastro PASS_BOOKING_CANCELLED sin datos personales, ya fuera de la transacción', async () => {
    prismaMock.aggregatorBooking.findUnique.mockResolvedValueOnce(acceptedBooking as any)
    prismaMock.reservation.findFirst.mockResolvedValueOnce({ id: 'r1', status: 'CONFIRMED', statusLog: null } as any)
    prismaMock.reservation.updateMany.mockResolvedValueOnce({ count: 1 } as any)
    prismaMock.aggregatorOutbox.findFirst.mockResolvedValue(null)
    await ingestBookingCancelled(conn, { ...ev, late: true }, NOW)
    expect(logActionMock).toHaveBeenCalledTimes(1)
    expect(logActionMock).toHaveBeenCalledWith({
      staffId: null,
      venueId: 'v1',
      action: 'PASS_BOOKING_CANCELLED',
      entity: 'Reservation',
      entityId: 'r1',
      data: { provider: 'TOTALPASS', externalBookingId: 'slot-1', late: true },
    })
  })

  // nuevo
  it('reserva que no conocemos ⇒ NOT_FOUND sin tocar nada', async () => {
    prismaMock.aggregatorBooking.findUnique.mockResolvedValueOnce(null)
    await expect(ingestBookingCancelled(conn, ev, NOW)).resolves.toBe('NOT_FOUND')
    expect(prismaMock.reservation.updateMany).not.toHaveBeenCalled()
    expect(logActionMock).not.toHaveBeenCalled()
  })

  // Codex F4: NOT_FOUND ahora se reintenta (la reserva puede venir en camino); una que rechazamos ya no va a tener
  // Reservation nunca, así que es ALREADY (nada que cancelar) y no gasta los reintentos.
  it('reserva que rechazamos (sin Reservation) ⇒ ALREADY sin tocar nada', async () => {
    prismaMock.aggregatorBooking.findUnique.mockResolvedValueOnce({
      id: 'b1',
      reservationId: null,
      classSessionId: 's1',
      decision: 'DENIED',
    } as any)
    await expect(ingestBookingCancelled(conn, ev, NOW)).resolves.toBe('ALREADY')
    expect(prismaMock.reservation.findFirst).not.toHaveBeenCalled()
    expect(prismaMock.aggregatorBooking.update).not.toHaveBeenCalled()
    expect(prismaMock.aggregatorBooking.updateMany).not.toHaveBeenCalled()
  })

  // hz:a9278bba:D13 — la aceptamos sin clase (no la publicó Avoqado): no hay Reservation que cancelar, pero la fila sí cambia
  const ajena = { id: 'b1', reservationId: null, classSessionId: null, decision: 'ACCEPTED' }
  it('🔴 reserva aceptada sin clase ⇒ CANCELLED con CAS sobre decision, y su rastro', async () => {
    prismaMock.aggregatorBooking.findUnique.mockResolvedValueOnce(ajena as any)
    prismaMock.aggregatorBooking.updateMany.mockResolvedValueOnce({ count: 1 } as any)
    await expect(ingestBookingCancelled(conn, { ...ev, late: true }, NOW)).resolves.toBe('CANCELLED')
    expect(prismaMock.aggregatorBooking.updateMany).toHaveBeenCalledWith({
      where: { id: 'b1', decision: 'ACCEPTED' },
      data: { decision: 'CANCELLED' },
    })
    expect(prismaMock.reservation.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.aggregatorOutbox.create).not.toHaveBeenCalled()
    expect(logActionMock).toHaveBeenCalledWith({
      staffId: null,
      venueId: 'v1',
      action: 'PASS_BOOKING_CANCELLED',
      entity: 'AggregatorBooking',
      entityId: 'b1',
      data: { provider: 'TOTALPASS', externalBookingId: 'slot-1', late: true, sinClase: true },
    })
  })
  it('🔴 otra copia de la cancelación ganó ⇒ ALREADY, sin segundo rastro', async () => {
    prismaMock.aggregatorBooking.findUnique.mockResolvedValueOnce(ajena as any)
    prismaMock.aggregatorBooking.updateMany.mockResolvedValueOnce({ count: 0 } as any)
    await expect(ingestBookingCancelled(conn, ev, NOW)).resolves.toBe('ALREADY')
    expect(prismaMock.aggregatorBooking.updateMany).toHaveBeenCalledTimes(1)
    expect(logActionMock).not.toHaveBeenCalled()
  })

  // nuevo — no cancela a quien ya llegó
  it('si ya hizo check-in, no se cancela (ALREADY)', async () => {
    prismaMock.aggregatorBooking.findUnique.mockResolvedValueOnce(acceptedBooking as any)
    prismaMock.reservation.findFirst.mockResolvedValueOnce({ id: 'r1', status: 'CHECKED_IN', statusLog: [] } as any)
    await expect(ingestBookingCancelled(conn, ev, NOW)).resolves.toBe('ALREADY')
  })

  it.each(['COMPLETED', 'NO_SHOW', 'CANCELLED'])('estado %s ⇒ ALREADY sin escribir', async status => {
    prismaMock.aggregatorBooking.findUnique.mockResolvedValueOnce(acceptedBooking as any)
    prismaMock.reservation.findFirst.mockResolvedValueOnce({ id: 'r1', status, statusLog: [] } as any)
    await expect(ingestBookingCancelled(conn, ev, NOW)).resolves.toBe('ALREADY')
    expect(prismaMock.reservation.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.aggregatorBooking.update).not.toHaveBeenCalled()
    expect(prismaMock.aggregatorOutbox.create).not.toHaveBeenCalled()
    expect(logActionMock).not.toHaveBeenCalled()
  })

  it('la Reservation es de otro negocio ⇒ ALREADY sin escribir', async () => {
    prismaMock.aggregatorBooking.findUnique.mockResolvedValueOnce(acceptedBooking as any)
    prismaMock.reservation.findFirst.mockResolvedValueOnce(null)
    await expect(ingestBookingCancelled(conn, ev, NOW)).resolves.toBe('ALREADY')
    expect(prismaMock.reservation.updateMany).not.toHaveBeenCalled()
  })

  it('otro proceso cambió el estado entre leer y escribir (CAS perdido) ⇒ ALREADY sin marcar ni encolar', async () => {
    prismaMock.aggregatorBooking.findUnique.mockResolvedValueOnce(acceptedBooking as any)
    prismaMock.reservation.findFirst.mockResolvedValueOnce({ id: 'r1', status: 'CONFIRMED', statusLog: [] } as any)
    prismaMock.reservation.updateMany.mockResolvedValueOnce({ count: 0 } as any)
    await expect(ingestBookingCancelled(conn, ev, NOW)).resolves.toBe('ALREADY')
    expect(prismaMock.aggregatorBooking.update).not.toHaveBeenCalled()
    expect(prismaMock.aggregatorOutbox.create).not.toHaveBeenCalled()
    expect(logActionMock).not.toHaveBeenCalled()
  })

  it('sin clase ligada no encola SYNC_SESSION pero sí cancela', async () => {
    prismaMock.aggregatorBooking.findUnique.mockResolvedValueOnce({ ...acceptedBooking, classSessionId: null } as any)
    prismaMock.reservation.findFirst.mockResolvedValueOnce({ id: 'r1', status: 'CONFIRMED', statusLog: [] } as any)
    prismaMock.reservation.updateMany.mockResolvedValueOnce({ count: 1 } as any)
    await expect(ingestBookingCancelled(conn, ev, NOW)).resolves.toBe('CANCELLED')
    expect(prismaMock.aggregatorOutbox.create).not.toHaveBeenCalled()
  })
})

/**
 * Decisión del founder (3-oct, opción A): TotalPass no deja mover una clase de hora. Al cambiarla, la ocurrencia vieja se
 * borra (TotalPass cancela a sus socios y les avisa) y se publica otra. Aquí esas reservas quedaban vivas como fantasmas.
 */
describe('cancelPassBookingsOfReplacedOccurrence', () => {
  const REPLACED_AT = new Date(NOW.getTime() - 1000)
  beforeEach(() => {
    prismaMock.aggregatorBooking.findMany.mockReset()
    prismaMock.aggregatorOutbox.findFirst.mockResolvedValue(null)
  })

  // nuevo
  it('busca sólo las reservas aceptadas de la ocurrencia reemplazada', async () => {
    prismaMock.aggregatorBooking.findMany.mockResolvedValueOnce([])
    await expect(cancelPassBookingsOfReplacedOccurrence(conn, 's1', 'occ-vieja', REPLACED_AT, NOW)).resolves.toBe(0)
    const q = prismaMock.aggregatorBooking.findMany.mock.calls[0][0]
    expect(q.where).toEqual({
      connectionId: 'c1',
      classSessionId: 's1',
      decision: 'ACCEPTED',
      reservationId: { not: null },
      // Por ocurrencia. El corte por fecha sólo hace falta en las filas de antes de guardarla.
      OR: [{ externalOccurrenceId: 'occ-vieja' }, { externalOccurrenceId: null, createdAt: { lt: REPLACED_AT } }],
    })
    expect(q.take).toBeGreaterThan(0)
    expect(prismaMock.reservation.updateMany).not.toHaveBeenCalled()
  })

  // nuevo
  it('cancela cada reserva con el motivo «la clase cambió de hora», la marca CANCELLED y deja rastro', async () => {
    prismaMock.aggregatorBooking.findMany.mockResolvedValueOnce([
      { id: 'b1', reservationId: 'r1', classSessionId: 's1', decision: 'ACCEPTED' },
      { id: 'b2', reservationId: 'r2', classSessionId: 's1', decision: 'ACCEPTED' },
    ] as any)
    prismaMock.reservation.findFirst
      .mockResolvedValueOnce({ id: 'r1', status: 'CONFIRMED', statusLog: [] } as any)
      .mockResolvedValueOnce({ id: 'r2', status: 'CONFIRMED', statusLog: [] } as any)
    prismaMock.reservation.updateMany.mockResolvedValue({ count: 1 } as any)
    await expect(cancelPassBookingsOfReplacedOccurrence(conn, 's1', 'occ-vieja', REPLACED_AT, NOW)).resolves.toBe(2)
    const upd = prismaMock.reservation.updateMany.mock.calls[0][0]
    expect(upd.data).toMatchObject({ status: 'CANCELLED', cancelledBy: 'SYSTEM' })
    expect(upd.data.cancellationReason).toMatch(/cambió de hora/)
    expect(JSON.stringify(upd.data.statusLog)).toContain('class-rescheduled')
    expect(prismaMock.aggregatorBooking.update.mock.calls.map((c: any) => c[0])).toEqual([
      { where: { id: 'b1' }, data: { decision: 'CANCELLED' } },
      { where: { id: 'b2' }, data: { decision: 'CANCELLED' } },
    ])
    expect(logActionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'PASS_BOOKING_CANCELLED',
        entityId: 'r1',
        data: expect.objectContaining({ cause: 'CLASS_RESCHEDULED' }),
      }),
    )
    // El proveedor ya los canceló y les avisó al borrar la ocurrencia: no se le pide otra vez uno por uno.
    const ops = prismaMock.aggregatorOutbox.create.mock.calls.map((c: any) => c[0].data.operation)
    expect(ops).not.toContain('CANCEL_BOOKING')
  })

  // nuevo
  it('quien ya hizo check-in no se cancela ni se cuenta', async () => {
    prismaMock.aggregatorBooking.findMany.mockResolvedValueOnce([
      { id: 'b1', reservationId: 'r1', classSessionId: 's1', decision: 'ACCEPTED' },
    ] as any)
    prismaMock.reservation.findFirst.mockResolvedValueOnce({ id: 'r1', status: 'CHECKED_IN', statusLog: [] } as any)
    await expect(cancelPassBookingsOfReplacedOccurrence(conn, 's1', 'occ-vieja', REPLACED_AT, NOW)).resolves.toBe(0)
    expect(prismaMock.reservation.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.aggregatorBooking.update).not.toHaveBeenCalled()
  })
})

/** Quien reservó la clase en una copia del portal del estudio: dar de baja o mover la ocurrencia ligada no lo alcanza (hz:a9278bba:D13). */
describe('socios que reservaron en una copia de la clase', () => {
  const reserva = (id: string, occ: string) => ({
    id: `b-${id}`,
    connectionId: 'c1',
    venueId: 'v1',
    provider: 'TOTALPASS',
    reservationId: id,
    classSessionId: 's1',
    externalBookingId: `slot-${id}`,
    externalOccurrenceId: occ,
  })
  const bajas = () =>
    prismaMock.aggregatorOutbox.create.mock.calls
      .map((c: any) => c[0].data)
      .filter((d: any) => d.operation === 'CANCEL_BOOKING')
      .map((d: any) => d.aggregatorBookingId)
  beforeEach(() => {
    prismaMock.aggregatorBooking.findMany.mockReset().mockResolvedValue([reserva('ligada', 'occ-1'), reserva('copia', 'occ-x')] as any)
    prismaMock.aggregatorSessionLink.findMany.mockReset().mockResolvedValue([{ connectionId: 'c1', externalOccurrenceId: 'occ-1' }] as any)
    prismaMock.$queryRaw.mockReset().mockResolvedValue([])
    prismaMock.aggregatorConnection.findMany
      .mockReset()
      .mockResolvedValue([{ id: 'c1', status: 'ACTIVE', credentialCiphertext: null }] as any)
    prismaMock.aggregatorOutbox.findFirst.mockResolvedValue(null)
    prismaMock.reservation.updateMany.mockResolvedValue({ count: 1 } as any)
  })

  it('conexión ya desconectada (sin llave) ⇒ sus reservas siguen a la clase: allá ya no se les puede dar de baja', async () => {
    prismaMock.aggregatorConnection.findMany.mockResolvedValueOnce([{ id: 'c1', status: 'REVOKED', credentialCiphertext: null }] as any)
    await expect(cancelCopiesOfMovedClass(prismaMock as any, 'v1', 's1', NOW)).resolves.toEqual([])
    expect(prismaMock.aggregatorBooking.findMany).not.toHaveBeenCalled()
  })
  it('un negocio sin pases ni consulta la tabla de reservas de pase', async () => {
    prismaMock.aggregatorConnection.findMany.mockResolvedValueOnce([])
    await cancelCopiesOfCancelledClass(prismaMock as any, 'v1', 's1', ['copia'])
    expect(prismaMock.aggregatorBooking.findMany).not.toHaveBeenCalled()
  })
  it('sólo cuentan las ligas vivas: a quien quedó en una ocurrencia que ya no se atiende también se le da de baja', async () => {
    await cancelCopiesOfCancelledClass(prismaMock as any, 'v1', 's1', ['copia'])
    expect(prismaMock.aggregatorBooking.findMany.mock.calls[0][0]?.where).toMatchObject({
      connectionId: { in: ['c1'] },
      classSessionId: 's1',
    })
    expect(prismaMock.aggregatorSessionLink.findMany.mock.calls[0][0]?.where).toMatchObject({ classSessionId: 's1', live: true })
  })
  it('cada copia cancelada por el cambio de hora deja su rastro para el estudio', () => {
    logActionMock.mockClear()
    trailRescheduledCopies([reserva('copia', 'occ-x') as any])
    expect(logActionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        venueId: 'v1',
        action: 'PASS_BOOKING_CANCELLED',
        entityId: 'copia',
        data: expect.objectContaining({ cause: 'CLASS_RESCHEDULED', externalBookingId: 'slot-copia' }),
      }),
    )
  })

  it('🔴 se cancela la clase ⇒ sólo se da de baja allá al de la copia; al de la ligada le avisa el proveedor', async () => {
    await cancelCopiesOfCancelledClass(prismaMock as any, 'v1', 's1', ['ligada', 'copia'])
    expect(bajas()).toEqual(['b-copia'])
    expect(prismaMock.aggregatorBooking.update.mock.calls.map((c: any) => c[0])).toEqual([
      { where: { id: 'b-copia' }, data: { decision: 'CANCELLED' } },
    ])
  })
  it('se cancela la clase, pero el de la copia ya había llegado ⇒ no se toca', async () => {
    await cancelCopiesOfCancelledClass(prismaMock as any, 'v1', 's1', ['ligada'])
    expect(bajas()).toEqual([])
  })
  it('🔴 la clase cambia de hora ⇒ el de la copia se cancela aquí y allá; el de la ligada sigue su camino', async () => {
    prismaMock.reservation.findFirst.mockResolvedValueOnce({ id: 'copia', status: 'CONFIRMED', statusLog: [] } as any)
    await expect(cancelCopiesOfMovedClass(prismaMock as any, 'v1', 's1', NOW)).resolves.toMatchObject([{ reservationId: 'copia' }])
    expect(prismaMock.reservation.updateMany).toHaveBeenCalledTimes(1)
    expect(prismaMock.reservation.updateMany.mock.calls[0][0]).toMatchObject({
      where: { id: 'copia' },
      data: { status: 'CANCELLED', cancelledBy: 'SYSTEM' },
    })
    expect(bajas()).toEqual(['b-copia'])
    // Primero todas las reservas de la clase, en orden: cancelar una sola aparta la reserva y luego la bandeja, y al revés se cruzan.
    const [candado] = prismaMock.$queryRaw.mock.calls.map((c: any) => c[0].join('?'))
    expect(candado).toMatch(/FROM "Reservation"[\s\S]*ORDER BY id\s+FOR UPDATE/)
    expect(prismaMock.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(prismaMock.aggregatorOutbox.create.mock.invocationCallOrder[0])
  })
  it('la clase cambia de hora sin nadie en una copia ⇒ no aparta nada de más', async () => {
    prismaMock.aggregatorBooking.findMany.mockReset().mockResolvedValue([])
    await expect(cancelCopiesOfMovedClass(prismaMock as any, 'v1', 's1', NOW)).resolves.toEqual([])
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
  })
  it('la clase cambia de hora y el de la copia ya había llegado ⇒ no se cancela ni aquí ni allá', async () => {
    prismaMock.reservation.findFirst.mockResolvedValueOnce({ id: 'copia', status: 'CHECKED_IN', statusLog: [] } as any)
    await expect(cancelCopiesOfMovedClass(prismaMock as any, 'v1', 's1', NOW)).resolves.toEqual([])
    expect(bajas()).toEqual([])
  })
})
