// tests/unit/jobs/auto-clockout.job.test.ts

import { prismaMock } from '@tests/__helpers__/setup'
import { TimeEntryStatus } from '@prisma/client'

// Import the job class (not the singleton) to test
import { AutoClockOutJob } from '@/jobs/auto-clockout.job'

/** Los descansos que hay en la base al cerrar: el proceso los lee ahí, no de los turnos que buscó. */
function descansosGuardados(descansos: { id: string; startTime: Date; endTime: Date | null }[]) {
  prismaMock.timeEntryBreak.findMany.mockImplementation(async ({ where }: any) =>
    descansos.filter(d => where.endTime !== null || d.endTime === null).map(d => ({ ...d })),
  )
  prismaMock.timeEntryBreak.updateMany.mockImplementation(async ({ where, data }: any) => {
    const abiertos = descansos.filter(d => d.id === where.id && d.endTime === null)
    abiertos.forEach(d => (d.endTime = data.endTime))
    return { count: abiertos.length }
  })
}

describe('AutoClockOutJob', () => {
  let job: AutoClockOutJob

  beforeEach(() => {
    job = new AutoClockOutJob()
    jest.clearAllMocks()
    descansosGuardados([])
  })

  afterEach(() => {
    job.stop()
  })

  describe('Job Lifecycle', () => {
    it('should start and stop the cron job', () => {
      // Job is created but not yet started (CronJob object exists but isn't running)
      // The getJobStatus checks if job object exists, not if it's running
      // This test verifies that start/stop don't throw errors
      expect(() => job.start()).not.toThrow()
      expect(() => job.stop()).not.toThrow()
    })

    it('should return correct job status', () => {
      const status = job.getJobStatus()

      expect(status.cronPattern).toBe('*/15 * * * *')
      expect(status.timezone).toBe('America/Mexico_City')
    })
  })

  describe('Fixed Time Auto Clock-Out', () => {
    it('should clock out all open entries at configured time', async () => {
      // Setup: Venue with auto clock-out at 03:00
      const mockVenueSettingsFixedTime = [
        {
          id: 'settings-1',
          venueId: 'venue-1',
          autoClockOutEnabled: true,
          autoClockOutTime: '03:00',
          maxShiftDurationEnabled: false,
          maxShiftDurationHours: 12,
          venue: {
            id: 'venue-1',
            name: 'Test Restaurant',
            timezone: 'America/Mexico_City',
          },
        },
      ]

      const mockOpenEntries = [
        {
          id: 'entry-1',
          staffId: 'staff-1',
          venueId: 'venue-1',
          clockInTime: new Date('2024-01-15T18:00:00Z'),
          clockOutTime: null,
          status: TimeEntryStatus.CLOCKED_IN,
          staff: { firstName: 'Juan', lastName: 'Perez' },
          breaks: [],
        },
        {
          id: 'entry-2',
          staffId: 'staff-2',
          venueId: 'venue-1',
          clockInTime: new Date('2024-01-15T20:00:00Z'),
          clockOutTime: null,
          status: TimeEntryStatus.ON_BREAK,
          staff: { firstName: 'Maria', lastName: 'Garcia' },
          breaks: [
            {
              id: 'break-1',
              startTime: new Date('2024-01-15T22:00:00Z'),
              endTime: null,
            },
          ],
        },
      ]

      // Mock Prisma calls - separate responses for fixed-time and max-duration queries
      prismaMock.venueSettings.findMany
        .mockResolvedValueOnce(mockVenueSettingsFixedTime) // Fixed time query
        .mockResolvedValueOnce([]) // Max duration query - empty

      prismaMock.timeEntry.findMany.mockResolvedValue(mockOpenEntries)
      prismaMock.timeEntry.updateMany.mockResolvedValue({ count: 1 })
      prismaMock.timeEntryBreak.updateMany.mockResolvedValue({ count: 1 })

      descansosGuardados(mockOpenEntries[1].breaks)
      // Mock the time window check by making it always return true for this test
      ;(job as any).isWithinClockOutWindow = jest.fn().mockReturnValue(true)

      // Run the job
      await job.runNow()

      // Verify entries were clocked out (2 entries)
      expect(prismaMock.timeEntry.updateMany).toHaveBeenCalledTimes(2)

      // First entry should be clocked out with auto clock-out flag
      expect(prismaMock.timeEntry.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'entry-1', clockOutTime: null },
          data: expect.objectContaining({
            status: TimeEntryStatus.CLOCKED_OUT,
          }),
        }),
      )
      expect(prismaMock.timeEntry.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { autoClockOut: true, autoClockOutNote: expect.stringContaining('Hora de cierre programada') },
        }),
      )

      // Second entry (on break): its break is closed only if it is still open
      expect(prismaMock.timeEntryBreak.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'break-1', endTime: null },
          data: expect.objectContaining({
            endTime: expect.any(Date),
          }),
        }),
      )
    })

    it('should not clock out entries if outside time window', async () => {
      const mockVenueSettingsFixedTime = [
        {
          id: 'settings-1',
          venueId: 'venue-1',
          autoClockOutEnabled: true,
          autoClockOutTime: '03:00',
          maxShiftDurationEnabled: false,
          maxShiftDurationHours: 12,
          venue: {
            id: 'venue-1',
            name: 'Test Restaurant',
            timezone: 'America/Mexico_City',
          },
        },
      ]

      // First call for fixed-time (returns venue), second for max-duration (empty)
      prismaMock.venueSettings.findMany.mockResolvedValueOnce(mockVenueSettingsFixedTime).mockResolvedValueOnce([])

      // Mock time window to return false (not within clock-out window)
      ;(job as any).isWithinClockOutWindow = jest.fn().mockReturnValue(false)

      await job.runNow()

      // Should not update any entries since we're outside the time window
      // (findMany may still be called for max-duration check, but update shouldn't be called)
      expect(prismaMock.timeEntry.updateMany).not.toHaveBeenCalled()
    })

    it('should skip venues without auto clock-out enabled', async () => {
      // Return empty array - no venues have auto clock-out enabled
      prismaMock.venueSettings.findMany.mockResolvedValue([])

      await job.runNow()

      // Should not proceed to update any entries
      expect(prismaMock.timeEntry.updateMany).not.toHaveBeenCalled()
    })
  })

  describe('Max Duration Auto Clock-Out', () => {
    it('should clock out entries exceeding max duration', async () => {
      // Setup: Venue with 12-hour max shift
      const mockVenueSettings = [
        {
          id: 'settings-1',
          venueId: 'venue-1',
          autoClockOutEnabled: false,
          autoClockOutTime: null,
          maxShiftDurationEnabled: true,
          maxShiftDurationHours: 12,
          venue: {
            id: 'venue-1',
            name: 'Test Restaurant',
            timezone: 'America/Mexico_City',
          },
        },
      ]

      // Entry that started 14 hours ago (exceeds 12 hour limit)
      const fourteenHoursAgo = new Date()
      fourteenHoursAgo.setHours(fourteenHoursAgo.getHours() - 14)

      const mockOverdueEntries = [
        {
          id: 'entry-1',
          staffId: 'staff-1',
          venueId: 'venue-1',
          clockInTime: fourteenHoursAgo,
          clockOutTime: null,
          status: TimeEntryStatus.CLOCKED_IN,
          staff: { firstName: 'Juan', lastName: 'Perez' },
          breaks: [],
        },
      ]

      // First findMany for fixed-time (returns empty)
      prismaMock.venueSettings.findMany
        .mockResolvedValueOnce([]) // Fixed time query
        .mockResolvedValueOnce(mockVenueSettings) // Max duration query

      prismaMock.timeEntry.findMany.mockResolvedValue(mockOverdueEntries)
      prismaMock.timeEntry.updateMany.mockResolvedValue({ count: 1 })

      await job.runNow()

      // Verify entry was clocked out
      expect(prismaMock.timeEntry.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'entry-1', clockOutTime: null },
          data: expect.objectContaining({
            status: TimeEntryStatus.CLOCKED_OUT,
          }),
        }),
      )
      expect(prismaMock.timeEntry.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { autoClockOut: true, autoClockOutNote: expect.stringContaining('Turno excedi') },
        }),
      )
    })

    it('should not clock out entries within max duration', async () => {
      const mockVenueSettings = [
        {
          id: 'settings-1',
          venueId: 'venue-1',
          autoClockOutEnabled: false,
          autoClockOutTime: null,
          maxShiftDurationEnabled: true,
          maxShiftDurationHours: 12,
          venue: {
            id: 'venue-1',
            name: 'Test Restaurant',
            timezone: 'America/Mexico_City',
          },
        },
      ]

      // First findMany for fixed-time (returns empty)
      prismaMock.venueSettings.findMany
        .mockResolvedValueOnce([]) // Fixed time query
        .mockResolvedValueOnce(mockVenueSettings) // Max duration query

      // No overdue entries found
      prismaMock.timeEntry.findMany.mockResolvedValue([])

      await job.runNow()

      // Should not update any entries
      expect(prismaMock.timeEntry.updateMany).not.toHaveBeenCalled()
    })
  })

  describe('Hour Calculation', () => {
    it('should calculate total hours correctly including break deduction', async () => {
      const mockVenueSettings = [
        {
          id: 'settings-1',
          venueId: 'venue-1',
          autoClockOutEnabled: true,
          autoClockOutTime: '03:00',
          maxShiftDurationEnabled: false,
          maxShiftDurationHours: 12,
          venue: {
            id: 'venue-1',
            name: 'Test Restaurant',
            timezone: 'America/Mexico_City',
          },
        },
      ]

      // 8 hour shift with 30 minute break = 7.5 hours worked
      const eightHoursAgo = new Date()
      eightHoursAgo.setHours(eightHoursAgo.getHours() - 8)

      const breakStart = new Date(eightHoursAgo)
      breakStart.setHours(breakStart.getHours() + 4) // 4 hours into shift

      const breakEnd = new Date(breakStart)
      breakEnd.setMinutes(breakEnd.getMinutes() + 30) // 30 minute break

      const mockEntry = {
        id: 'entry-1',
        staffId: 'staff-1',
        venueId: 'venue-1',
        clockInTime: eightHoursAgo,
        clockOutTime: null,
        status: TimeEntryStatus.CLOCKED_IN,
        staff: { firstName: 'Juan', lastName: 'Perez' },
        breaks: [
          {
            id: 'break-1',
            startTime: breakStart,
            endTime: breakEnd, // Completed break
          },
        ],
      }

      prismaMock.venueSettings.findMany.mockResolvedValue(mockVenueSettings)
      prismaMock.timeEntry.findMany.mockResolvedValue([mockEntry])
      prismaMock.timeEntry.updateMany.mockResolvedValue({ count: 1 })
      descansosGuardados(mockEntry.breaks)
      ;(job as any).isWithinClockOutWindow = jest.fn().mockReturnValue(true)

      await job.runNow()

      // Verify that breakMinutes was calculated (30 minutes)
      expect(prismaMock.timeEntry.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            breakMinutes: 30,
            totalHours: expect.any(Number),
          },
        }),
      )
    })
  })

  // El descanso que sigue abierto termina con la salida automática: cuenta hasta esa hora, como en el POS y en «salida
  // olvidada» (hz:47a60776:D1). Antes se guardaba 22:00–23:00 pero esa hora se pagaba.
  describe('Descanso abierto al cerrar', () => {
    const hora = (h: string) => new Date(`2026-08-24T${h.length === 5 ? `${h}:00` : h}.000-06:00`)
    const venue = { id: 'venue-1', name: 'Negocio de prueba', timezone: 'America/Mexico_City' }
    const horaFija = [{ autoClockOutEnabled: true, autoClockOutTime: '23:00', venue }]
    const maximoDeHoras = [{ maxShiftDurationEnabled: true, maxShiftDurationHours: 7, venue }]

    beforeEach(() => jest.useFakeTimers({ now: hora('23:00') }))
    afterEach(() => jest.useRealTimers())

    const casos: Array<[string, Array<[string, string | null]>, number, number]> = [
      ['uno abierto cuenta hasta la salida', [['22:00', null]], 60, 7],
      [
        'uno terminado más uno abierto',
        [
          ['18:00', '18:30'],
          ['22:00', null],
        ],
        90,
        6.5,
      ],
      ['uno terminado, igual que antes', [['18:00', '18:30']], 30, 7.5],
      ['sin descansos, igual que antes', [], 0, 8],
      ['uno que empieza después de la salida nunca suma horas', [['23:05', null]], 0, 8],
      // 460.5 min = 7.675 h: el POS y el panel guardan 7.67 (`toFixed`); con `Decimal` este cierre guardaba 7.68.
      ['las centésimas se redondean como en el POS', [['22:40:30', null]], 20, 7.67],
    ]

    describe.each([
      ['hora fija', horaFija, []],
      ['máximo de horas', [], maximoDeHoras],
    ])('por %s', (_regla, fija, maximo) => {
      it.each(casos)('%s', async (_caso, descansos, minutosDeDescanso, horas) => {
        prismaMock.venueSettings.findMany.mockResolvedValueOnce(fija).mockResolvedValueOnce(maximo)
        prismaMock.timeEntry.findMany.mockResolvedValueOnce([
          {
            id: 'entry-1',
            clockInTime: hora('15:00'),
            staff: { firstName: 'Ana', lastName: 'Prueba' },
          },
        ])
        prismaMock.timeEntry.updateMany.mockResolvedValue({ count: 1 })
        descansosGuardados(
          descansos.map(([inicio, fin], i) => ({ id: `break-${i}`, startTime: hora(inicio), endTime: fin ? hora(fin) : null })),
        )

        await job.runNow()

        expect(prismaMock.timeEntry.updateMany).toHaveBeenCalledTimes(1)
        expect((prismaMock.timeEntry.updateMany.mock.calls[0][0] as any).data.clockOutTime).toEqual(hora('23:00'))
        const escrito = Object.assign({}, ...prismaMock.timeEntry.update.mock.calls.map(([a]: any) => a.data))
        expect(escrito).toMatchObject({ breakMinutes: minutosDeDescanso, totalHours: horas, autoClockOut: true })
      })
    })
  })

  describe('isWithinClockOutWindow', () => {
    it('should return true when current time is within 15 minutes of configured time', () => {
      // Create a job instance and test the private method
      const testJob = new AutoClockOutJob()

      // Mock current time to be 03:05 in Mexico City
      // const now = new Date()
      const mockDateFormat = jest.spyOn(Intl, 'DateTimeFormat').mockImplementation(
        () =>
          ({
            format: () => '03:05',
          }) as any,
      )

      const result = (testJob as any).isWithinClockOutWindow('03:00', 'America/Mexico_City')

      expect(result).toBe(true)

      mockDateFormat.mockRestore()
      testJob.stop()
    })

    it('should return false when current time is outside 15-minute window', () => {
      const testJob = new AutoClockOutJob()

      // Mock current time to be 03:20 (20 minutes after configured time)
      const mockDateFormat = jest.spyOn(Intl, 'DateTimeFormat').mockImplementation(
        () =>
          ({
            format: () => '03:20',
          }) as any,
      )

      const result = (testJob as any).isWithinClockOutWindow('03:00', 'America/Mexico_City')

      expect(result).toBe(false)

      mockDateFormat.mockRestore()
      testJob.stop()
    })

    it('should handle midnight wraparound correctly', () => {
      const testJob = new AutoClockOutJob()

      // Mock current time to be 00:05 with configured time 23:55
      const mockDateFormat = jest.spyOn(Intl, 'DateTimeFormat').mockImplementation(
        () =>
          ({
            format: () => '00:05',
          }) as any,
      )

      const result = (testJob as any).isWithinClockOutWindow('23:55', 'America/Mexico_City')

      // 00:05 is 10 minutes after 23:55 (with wraparound), should be within window
      expect(result).toBe(true)

      mockDateFormat.mockRestore()
      testJob.stop()
    })
  })

  describe('Error Handling', () => {
    it('should handle database errors gracefully', async () => {
      // Simulate database error
      prismaMock.venueSettings.findMany.mockRejectedValue(new Error('Database connection failed'))

      // Should not throw, just log the error
      await expect(job.runNow()).resolves.not.toThrow()
    })

    it('should continue processing other venues if one fails', async () => {
      const mockVenueSettingsFixedTime = [
        {
          id: 'settings-1',
          venueId: 'venue-1',
          autoClockOutEnabled: true,
          autoClockOutTime: '03:00',
          maxShiftDurationEnabled: false,
          maxShiftDurationHours: 12,
          venue: {
            id: 'venue-1',
            name: 'Venue 1',
            timezone: 'America/Mexico_City',
          },
        },
        {
          id: 'settings-2',
          venueId: 'venue-2',
          autoClockOutEnabled: true,
          autoClockOutTime: '03:00',
          maxShiftDurationEnabled: false,
          maxShiftDurationHours: 12,
          venue: {
            id: 'venue-2',
            name: 'Venue 2',
            timezone: 'America/Mexico_City',
          },
        },
      ]

      // First call for fixed-time (returns 2 venues), second for max-duration (empty)
      prismaMock.venueSettings.findMany.mockResolvedValueOnce(mockVenueSettingsFixedTime).mockResolvedValueOnce([])

      // First venue fails, second succeeds
      prismaMock.timeEntry.findMany.mockRejectedValueOnce(new Error('Venue 1 error')).mockResolvedValueOnce([
        {
          id: 'entry-2',
          staffId: 'staff-2',
          venueId: 'venue-2',
          clockInTime: new Date(),
          clockOutTime: null,
          status: TimeEntryStatus.CLOCKED_IN,
          staff: { firstName: 'Test', lastName: 'User' },
          breaks: [],
        },
      ])

      prismaMock.timeEntry.updateMany.mockResolvedValue({ count: 1 })
      ;(job as any).isWithinClockOutWindow = jest.fn().mockReturnValue(true)

      await job.runNow()

      // Second venue should still be processed (only 1 update for venue-2)
      expect(prismaMock.timeEntry.updateMany).toHaveBeenCalledTimes(1)
      expect(prismaMock.timeEntry.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'entry-2', clockOutTime: null },
        }),
      )
    })
  })
})
