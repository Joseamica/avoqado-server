// «Terminar descanso» del POS: primero la checada (si sigue en descanso y sin salida), después el descanso (hz:4c64c58b:D2, 10-nov).
// Al revés se trababa con la salida automática. El cruce real contra Postgres: tests/integration/jobs/salidaAutomaticaYDescanso.
import { prismaMock } from '@tests/__helpers__/setup'
import { endBreak } from '@/services/mobile/time-entry.mobile.service'

describe('endBreak del POS', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.staffVenue.findFirst.mockResolvedValue({ staffId: 'staff-1' } as any)
    prismaMock.timeEntry.findFirst.mockResolvedValue({ id: 'te-1', status: 'ON_BREAK' } as any)
    // El descanso abierto que lee la petición: empezó mucho antes del toque.
    prismaMock.timeEntryBreak.findFirst.mockResolvedValue({ id: 'br-1', startTime: new Date('2026-01-01T00:00:00Z') } as any)
  })

  it('cambia la checada primero, sólo si sigue en descanso y sin salida, y luego cierra el descanso', async () => {
    const orden: string[] = []
    prismaMock.timeEntry.updateMany.mockImplementation((async () => (orden.push('checada'), { count: 1 })) as any)
    prismaMock.timeEntryBreak.updateMany.mockImplementation((async () => (orden.push('descanso'), { count: 1 })) as any)

    expect(await endBreak('venue-1', '1234')).toMatchObject({ id: 'te-1', status: 'CLOCKED_IN' })

    expect(orden).toEqual(['checada', 'descanso'])
    expect(prismaMock.timeEntry.updateMany.mock.calls[0][0]).toEqual({
      where: { id: 'te-1', status: 'ON_BREAK', clockOutTime: null },
      data: { status: 'CLOCKED_IN' },
    })
  })

  it('el descanso termina a la hora del toque, no después de esperar el candado de la checada', async () => {
    const toque = new Date('2026-11-10T18:00:00Z')
    jest.useFakeTimers({ now: toque })
    try {
      prismaMock.timeEntry.updateMany.mockImplementation((async () => (jest.setSystemTime(toque.getTime() + 2000), { count: 1 })) as any)
      prismaMock.timeEntryBreak.updateMany.mockResolvedValue({ count: 1 })

      await endBreak('venue-1', '1234')

      expect((prismaMock.timeEntryBreak.updateMany.mock.calls[0][0] as any).data.endTime).toEqual(toque)
    } finally {
      jest.useRealTimers()
    }
  })

  it('🔴 r5 #34: terminar descanso toma el candado de la persona (el del kiosco) ANTES de leer y de escribir', async () => {
    const orden: string[] = []
    prismaMock.$queryRaw.mockImplementation((async (_sql: unknown, valor: unknown) => {
      if (String(valor ?? '') === 'time-entry-clock-in:staff-1') orden.push('candado de la persona')
    }) as any)
    prismaMock.timeEntry.findFirst.mockImplementation((async () => (orden.push('lee'), { id: 'te-1', status: 'ON_BREAK' })) as any)
    prismaMock.timeEntry.updateMany.mockImplementation((async () => (orden.push('escribe'), { count: 1 })) as any)
    prismaMock.timeEntryBreak.updateMany.mockResolvedValue({ count: 1 })

    await endBreak('venue-1', '1234')

    expect(orden).toEqual(['candado de la persona', 'lee', 'escribe'])
  })

  it('🔴 r6 #36: si mientras esperaba el candado otro POS inició un descanso NUEVO, no lo cierra con la hora de antes', async () => {
    // Orden de Codex: la petición toma la hora → espera el candado → otro POS registra «Iniciar descanso» → la petición entra.
    const toque = new Date('2026-11-30T18:00:00Z')
    jest.useFakeTimers({ now: toque })
    try {
      prismaMock.$queryRaw.mockImplementation((async (_sql: unknown, valor: unknown) => {
        if (String(valor ?? '') === 'time-entry-clock-in:staff-1') jest.setSystemTime(toque.getTime() + 3000)
      }) as any)
      prismaMock.timeEntryBreak.findFirst.mockResolvedValue({
        id: 'br-nuevo',
        timeEntryId: 'te-1',
        startTime: new Date(toque.getTime() + 2000),
        endTime: null,
      } as any)

      await expect(endBreak('venue-1', '1234')).rejects.toThrow(/no estás en descanso/i)
      expect(prismaMock.timeEntry.updateMany).not.toHaveBeenCalled()
      expect(prismaMock.timeEntryBreak.updateMany).not.toHaveBeenCalled()
    } finally {
      jest.useRealTimers()
    }
  })

  it('r6 #36: el descanso que ya estaba abierto antes del toque sí se cierra', async () => {
    prismaMock.timeEntryBreak.findFirst.mockResolvedValue({
      id: 'br-1',
      timeEntryId: 'te-1',
      startTime: new Date(Date.now() - 60_000),
      endTime: null,
    } as any)
    prismaMock.timeEntry.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.timeEntryBreak.updateMany.mockResolvedValue({ count: 1 })

    await expect(endBreak('venue-1', '1234')).resolves.toMatchObject({ status: 'CLOCKED_IN' })
    expect(prismaMock.timeEntryBreak.updateMany).toHaveBeenCalled()
  })

  it('🔴 r7 #36: cierra SÓLO el descanso que leyó; si la TPV lo cerró y abrió otro en medio → «No estás en descanso»', async () => {
    // Cruce de Codex: la ruta vieja de la TPV («FIN DESCANSO» y «DESCANSO») no toma el candado de la persona y cierra br-1 y
    // abre br-2 entre la lectura del POS y su escritura. El POS no debe ponerle a br-2 una hora de fin anterior a su inicio.
    prismaMock.timeEntry.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.timeEntryBreak.updateMany.mockResolvedValue({ count: 0 })

    await expect(endBreak('venue-1', '1234')).rejects.toThrow(/no estás en descanso/i)
    expect((prismaMock.timeEntryBreak.updateMany.mock.calls[0][0] as any).where).toEqual({ id: 'br-1', endTime: null })
  })

  it('si otra salida la cerró entre la lectura y la escritura → 400 y no toca el descanso', async () => {
    prismaMock.timeEntry.updateMany.mockResolvedValue({ count: 0 })

    await expect(endBreak('venue-1', '1234')).rejects.toThrow(/no estás en descanso/i)
    expect(prismaMock.timeEntryBreak.updateMany).not.toHaveBeenCalled()
  })
})
