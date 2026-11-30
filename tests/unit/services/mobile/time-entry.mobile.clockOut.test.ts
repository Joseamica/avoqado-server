// La salida del POS ahora cierra con `cerrarEntrada` (la misma del Coach del kiosco, 30-nov): ESA entrada, con su descanso.
import { prismaMock } from '@tests/__helpers__/setup'

jest.mock('@/services/shared/salidaOlvidada', () => ({
  cerrarOlvidadasAntesDeChecar: jest.fn().mockResolvedValue([]),
  anotarSalidaQueNoSeUso: jest.fn().mockResolvedValue(null),
}))

import { anotarSalidaQueNoSeUso } from '@/services/shared/salidaOlvidada'
import { clockOut } from '@/services/mobile/time-entry.mobile.service'

const anotar = anotarSalidaQueNoSeUso as jest.Mock
const TOQUE = new Date('2026-11-30T20:00:00.000Z')

describe('clockOut del POS (regresión del cierre compartido)', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: TOQUE })
    prismaMock.staffVenue.findFirst.mockResolvedValue({ staffId: 'staff-1', staff: { firstName: 'A', lastName: 'B' } } as any)
    prismaMock.timeEntry.findFirst.mockResolvedValue({
      id: 'te-1',
      status: 'ON_BREAK',
      clockInTime: new Date(TOQUE.getTime() - 4 * 3_600_000),
      notes: 'nota vieja',
    } as any)
    prismaMock.timeEntryBreak.findMany.mockResolvedValue([
      { startTime: new Date(TOQUE.getTime() - 3 * 3_600_000), endTime: new Date(TOQUE.getTime() - 2.5 * 3_600_000) },
      { startTime: new Date(TOQUE.getTime() - 30 * 60_000), endTime: null },
    ] as any)
    prismaMock.timeEntry.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.timeEntryBreak.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.timeEntry.findUniqueOrThrow.mockResolvedValue({ id: 'te-1', totalHours: 3 } as any)
  })
  afterEach(() => jest.useRealTimers())

  it('cierra la entrada leída (id, sin salida y su estado), cuenta el descanso abierto y lo termina con la salida', async () => {
    await clockOut({ venueId: 'venue-1', pin: '1234', note: 'me fui' })

    expect(prismaMock.timeEntry.updateMany).toHaveBeenCalledWith({
      where: { id: 'te-1', clockOutTime: null, status: 'ON_BREAK' },
      data: expect.objectContaining({
        clockOutTime: TOQUE,
        status: 'CLOCKED_OUT',
        totalHours: 3,
        breakMinutes: 60,
        notes: 'nota vieja\n[Clock-out] me fui',
      }),
    })
    expect(prismaMock.timeEntryBreak.updateMany).toHaveBeenCalledWith({
      where: { timeEntryId: 'te-1', endTime: null },
      data: { endTime: TOQUE },
    })
  })

  it('🔴 r1 #8 (regresión del POS): la salida y el fin del descanso van en UNA transacción; si la segunda escritura falla, falla todo', async () => {
    // Un cliente de transacción aparte: si alguna escritura se fuera por el cliente global, quedaría fuera del rollback.
    const tx = {
      timeEntry: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      timeEntryBreak: {
        findMany: jest.fn().mockResolvedValue([{ startTime: new Date(TOQUE.getTime() - 30 * 60_000), endTime: null }]),
        updateMany: jest.fn().mockRejectedValue(new Error('se cayó la conexión')),
      },
    }
    prismaMock.$transaction.mockImplementationOnce((cb: any) => cb(tx))

    await expect(clockOut({ venueId: 'venue-1', pin: '1234' })).rejects.toThrow('se cayó la conexión')

    expect(tx.timeEntry.updateMany).toHaveBeenCalledTimes(1)
    expect(tx.timeEntryBreak.updateMany).toHaveBeenCalledTimes(1)
    expect(prismaMock.timeEntry.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.timeEntryBreak.updateMany).not.toHaveBeenCalled()
  })

  it('si el cierre automático ganó → 400 con la evidencia anotada, y el descanso no se toca', async () => {
    prismaMock.timeEntry.updateMany.mockResolvedValue({ count: 0 })
    anotar.mockResolvedValueOnce('Tu entrada del 29-nov se cerró como salida olvidada')

    await expect(clockOut({ venueId: 'venue-1', pin: '1234' })).rejects.toMatchObject({ statusCode: 400, code: 'SALIDA_OLVIDADA' })
    expect(anotar).toHaveBeenCalledWith(expect.objectContaining({ staffId: 'staff-1', venueId: 'venue-1', origen: 'POS' }))
    expect(prismaMock.timeEntryBreak.updateMany).not.toHaveBeenCalled()
  })
})
