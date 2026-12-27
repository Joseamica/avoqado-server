/**
 * Servicio de asistencia de la TPV — toda búsqueda de checada lleva el venue.
 * Auditoría Codex de la fase 2 del checador (2026-08-26), P1-1 y P1-2.
 *
 * `startBreak`/`endBreak` buscaban por `id + staffId`; como la TPV no manda staffId, en la
 * práctica buscaban sólo por id. `getStaffTimeSummary` ni siquiera recibía venue y sumaba
 * las horas de la persona en TODOS sus negocios. Aquí se fija que el `where` lleve `venueId`.
 */

jest.mock('@/utils/prismaClient', () => {
  const db: any = {
    timeEntry: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      findUniqueOrThrow: jest.fn(),
      count: jest.fn(),
    },
    timeEntryBreak: { create: jest.fn(), update: jest.fn() },
  }
  db.$queryRaw = jest.fn() // el candado de la persona (pg_advisory_xact_lock), Codex r8 #36
  db.$transaction = jest.fn(async (ops: unknown) => (typeof ops === 'function' ? ops(db) : Promise.all(ops as Promise<unknown>[])))
  return { __esModule: true, default: db }
})

jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))

import prisma from '@/utils/prismaClient'
import { endBreak, getStaffTimeSummary, getTimeEntries, startBreak } from '@/services/tpv/time-entry.tpv.service'

const db = prisma as any

beforeEach(() => jest.clearAllMocks())

describe('startBreak / endBreak', () => {
  it('startBreak busca la checada acotada por venueId', async () => {
    db.timeEntry.findFirst.mockResolvedValue({ id: 'te-1', breaks: [] })
    db.timeEntryBreak.create.mockResolvedValue({ id: 'br-1' })
    db.timeEntry.updateMany.mockResolvedValue({ count: 1 })
    db.timeEntry.findUniqueOrThrow.mockResolvedValue({ id: 'te-1', status: 'ON_BREAK' })

    await startBreak({ timeEntryId: 'te-1', venueId: 'venue-A' })

    expect(db.timeEntry.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'te-1', venueId: 'venue-A' }) }),
    )
  })

  it('una checada de OTRO venue no se encuentra → error, y no se toca nada', async () => {
    db.timeEntry.findFirst.mockResolvedValue(null)

    await expect(startBreak({ timeEntryId: 'te-de-B', venueId: 'venue-A' })).rejects.toThrow(/no encontrado/i)
    expect(db.timeEntryBreak.create).not.toHaveBeenCalled()
    expect(db.timeEntry.update).not.toHaveBeenCalled()
  })

  it('D3 · si el cierre automático la cerró entre la lectura y la escritura, el descanso no la reabre (0 filas → error)', async () => {
    db.timeEntry.findFirst.mockResolvedValue({ id: 'te-1', breaks: [] })
    db.timeEntry.updateMany.mockResolvedValue({ count: 0 })

    await expect(startBreak({ timeEntryId: 'te-1', venueId: 'venue-A' })).rejects.toThrow(/no válido para descanso/i)
    expect(db.timeEntry.updateMany).toHaveBeenCalledWith({
      where: { id: 'te-1', status: 'CLOCKED_IN', clockOutTime: null },
      data: { status: 'ON_BREAK' },
    })
    expect(db.timeEntryBreak.create).not.toHaveBeenCalled()
  })

  it('endBreak también acota por venueId', async () => {
    db.timeEntry.findFirst.mockResolvedValue({ id: 'te-1', breaks: [{ id: 'br-1', endTime: null }] })
    db.timeEntry.updateMany.mockResolvedValue({ count: 1 })
    db.timeEntryBreak.update.mockResolvedValue({ id: 'br-1' })
    db.timeEntry.findUniqueOrThrow.mockResolvedValue({ id: 'te-1', status: 'CLOCKED_IN' })

    expect(await endBreak({ timeEntryId: 'te-1', venueId: 'venue-A' })).toEqual({ id: 'te-1', status: 'CLOCKED_IN' })

    expect(db.timeEntry.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'te-1', venueId: 'venue-A' }) }),
    )
  })

  it('endBreak toma primero la checada (si sigue en descanso y sin salida) y después el descanso (D2, 10-nov)', async () => {
    db.timeEntry.findFirst.mockResolvedValue({ id: 'te-1', breaks: [{ id: 'br-1', endTime: null }] })
    const orden: string[] = []
    db.timeEntry.updateMany.mockImplementation(async () => (orden.push('checada'), { count: 1 }))
    db.timeEntryBreak.update.mockImplementation(async () => (orden.push('descanso'), { id: 'br-1' }))
    db.timeEntry.findUniqueOrThrow.mockResolvedValue({ id: 'te-1', status: 'CLOCKED_IN' })

    await endBreak({ timeEntryId: 'te-1', venueId: 'venue-A' })

    expect(orden).toEqual(['checada', 'descanso'])
    expect(db.timeEntry.updateMany.mock.calls[0][0]).toEqual({
      where: { id: 'te-1', status: 'ON_BREAK', clockOutTime: null },
      data: { status: 'CLOCKED_IN' },
    })
  })

  it('endBreak: el descanso termina a la hora del toque, no después de esperar el candado de la checada', async () => {
    const toque = new Date('2026-11-10T18:00:00Z')
    jest.useFakeTimers({ now: toque })
    try {
      db.timeEntry.findFirst.mockResolvedValue({ id: 'te-1', breaks: [{ id: 'br-1', endTime: null }] })
      db.timeEntry.updateMany.mockImplementation(async () => (jest.setSystemTime(toque.getTime() + 2000), { count: 1 }))
      db.timeEntryBreak.update.mockResolvedValue({ id: 'br-1' })
      db.timeEntry.findUniqueOrThrow.mockResolvedValue({ id: 'te-1', status: 'CLOCKED_IN' })

      await endBreak({ timeEntryId: 'te-1', venueId: 'venue-A' })

      expect(db.timeEntryBreak.update.mock.calls[0][0].data.endTime).toEqual(toque)
    } finally {
      jest.useRealTimers()
    }
  })

  it('endBreak: si otra salida la cerró entre la lectura y la escritura → 400 y no toca el descanso', async () => {
    db.timeEntry.findFirst.mockResolvedValue({ id: 'te-1', breaks: [{ id: 'br-1', endTime: null }] })
    db.timeEntry.updateMany.mockResolvedValue({ count: 0 })

    await expect(endBreak({ timeEntryId: 'te-1', venueId: 'venue-A' })).rejects.toThrow(/no en descanso/i)
    expect(db.timeEntryBreak.update).not.toHaveBeenCalled()
  })

  it.each([
    ['startBreak', () => startBreak({ timeEntryId: 'te-1', venueId: 'venue-A' }), { id: 'te-1', staffId: 'staff-1', breaks: [] }],
    [
      'endBreak',
      () => endBreak({ timeEntryId: 'te-1', venueId: 'venue-A' }),
      { id: 'te-1', staffId: 'staff-1', breaks: [{ id: 'br-1', endTime: null }] },
    ],
  ])('🔴 Codex r8 #36: %s lee y escribe bajo el candado de la persona (el del POS y el kiosco)', async (_ruta, correr, fila) => {
    const orden: string[] = []
    db.$queryRaw.mockImplementation(async (_sql: unknown, valor: unknown) => {
      if (String(valor ?? '') === 'time-entry-clock-in:staff-1') orden.push('candado de la persona')
    })
    db.timeEntry.findFirst.mockImplementation(async () => (orden.push('lee'), fila))
    db.timeEntry.updateMany.mockImplementation(async () => (orden.push('escribe'), { count: 1 }))
    db.timeEntryBreak.create.mockResolvedValue({ id: 'br-2' })
    db.timeEntryBreak.update.mockResolvedValue({ id: 'br-1' })
    db.timeEntry.findUniqueOrThrow.mockResolvedValue({ id: 'te-1' })

    await correr()

    // La lectura con la que decide (la última) y la escritura van después del candado.
    expect(orden).toContain('candado de la persona')
    expect(orden.lastIndexOf('lee')).toBeGreaterThan(orden.indexOf('candado de la persona'))
    expect(orden.indexOf('escribe')).toBeGreaterThan(orden.lastIndexOf('lee'))
  })

  it('regresión: si el cliente SÍ manda staffId, se sigue respetando', async () => {
    db.timeEntry.findFirst.mockResolvedValue({ id: 'te-1', breaks: [] })
    db.timeEntryBreak.create.mockResolvedValue({ id: 'br-1' })
    db.timeEntry.updateMany.mockResolvedValue({ count: 1 })
    db.timeEntry.findUniqueOrThrow.mockResolvedValue({ id: 'te-1', status: 'ON_BREAK' })

    await startBreak({ timeEntryId: 'te-1', venueId: 'venue-A', staffId: 'staff-1' })

    expect(db.timeEntry.findFirst.mock.calls[0][0].where).toEqual(expect.objectContaining({ staffId: 'staff-1', venueId: 'venue-A' }))
  })
})

describe('getStaffTimeSummary', () => {
  it('suma sólo las checadas de ESE venue', async () => {
    db.timeEntry.findMany.mockResolvedValue([])

    await getStaffTimeSummary({ staffId: 'staff-1', venueId: 'venue-A', startDate: '2026-08-01', endDate: '2026-08-26' })

    expect(db.timeEntry.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ staffId: 'staff-1', venueId: 'venue-A' }) }),
    )
  })

  it('🔴 una checada rechazada no suma, igual que en Nómina y en Puntualidad (hz:0e225ce4:D4)', async () => {
    const checadas = [
      { totalHours: 8, breakMinutes: 30, validationStatus: 'APPROVED' },
      { totalHours: 6, breakMinutes: 0, validationStatus: 'PENDING' },
      { totalHours: 5, breakMinutes: 15, validationStatus: 'REJECTED' },
    ]
    db.timeEntry.findMany.mockImplementation(async ({ where }: any) =>
      checadas.filter(c => c.validationStatus !== where.validationStatus?.not),
    )

    await expect(
      getStaffTimeSummary({ staffId: 'staff-1', venueId: 'venue-A', startDate: '2026-08-01', endDate: '2026-08-26' }),
    ).resolves.toMatchObject({ totalHours: 14, totalBreakMinutes: 30, totalShifts: 2, averageHoursPerShift: 7 })
  })
})

describe('getTimeEntries · «Por revisar» (D3)', () => {
  it('con salidaOlvidada sólo pide las marcadas, del venue, sin filtro de fecha', async () => {
    db.timeEntry.findMany.mockResolvedValue([])
    db.timeEntry.count.mockResolvedValue(0)

    await getTimeEntries({ venueId: 'venue-A', salidaOlvidada: true, limit: 50 })

    expect(db.timeEntry.findMany.mock.calls[0][0].where).toEqual({ venueId: 'venue-A', salidaOlvidada: true })
  })

  it('regresión: sin el filtro no se agrega', async () => {
    db.timeEntry.findMany.mockResolvedValue([])
    db.timeEntry.count.mockResolvedValue(0)

    await getTimeEntries({ venueId: 'venue-A' })

    expect(db.timeEntry.findMany.mock.calls[0][0].where).toEqual({ venueId: 'venue-A' })
  })
})
