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
      { id: 'b-1', startTime: new Date(TOQUE.getTime() - 3 * 3_600_000), endTime: new Date(TOQUE.getTime() - 2.5 * 3_600_000) },
      { id: 'b-2', startTime: new Date(TOQUE.getTime() - 30 * 60_000), endTime: null },
    ] as any)
    prismaMock.timeEntry.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.timeEntryBreak.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.timeEntry.findUniqueOrThrow.mockResolvedValue({ id: 'te-1', totalHours: 3 } as any)
    prismaMock.timeEntry.update.mockResolvedValue({} as any)
  })
  afterEach(() => jest.useRealTimers())

  it('cierra la entrada leída (id, sin salida y su estado), cuenta el descanso abierto y lo termina con la salida', async () => {
    await clockOut({ venueId: 'venue-1', pin: '1234', note: 'me fui' })

    // r2 #18: la condición de antes (la misma entrada, todavía sin salida), sin exigir el estado leído.
    expect(prismaMock.timeEntry.updateMany).toHaveBeenCalledWith({
      where: { id: 'te-1', clockOutTime: null },
      data: expect.objectContaining({ clockOutTime: TOQUE, status: 'CLOCKED_OUT', notes: 'nota vieja\n[Clock-out] me fui' }),
    })
    expect(prismaMock.timeEntry.update).toHaveBeenCalledWith({ where: { id: 'te-1' }, data: { totalHours: 3, breakMinutes: 60 } })
    expect(prismaMock.timeEntryBreak.updateMany).toHaveBeenCalledWith({ where: { id: 'b-2', endTime: null }, data: { endTime: TOQUE } })
  })

  it('🔴 r1 #8 (regresión del POS): la salida y el fin del descanso van en UNA transacción; si la segunda escritura falla, falla todo', async () => {
    // Un cliente de transacción aparte: si alguna escritura se fuera por el cliente global, quedaría fuera del rollback.
    const tx = {
      $queryRaw: jest.fn(),
      timeEntry: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'te-1',
          status: 'ON_BREAK',
          clockInTime: new Date(TOQUE.getTime() - 4 * 3_600_000),
          notes: null,
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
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

  it('🔴 r2 #18 (regresión del POS): otro aparato termina el descanso entre la lectura y la salida → la salida igual se registra', async () => {
    // Lo que hay en la base cambia entre la lectura del POS y su escritura.
    const base = { status: 'ON_BREAK', clockOutTime: null as Date | null }
    prismaMock.timeEntry.findFirst.mockImplementation((async () => {
      const leido = { id: 'te-1', status: base.status, clockInTime: new Date(TOQUE.getTime() - 4 * 3_600_000), notes: null }
      // Justo después de que el POS lee, otro aparato termina el descanso: la checada vuelve a CLOCKED_IN.
      base.status = 'CLOCKED_IN'
      return leido
    }) as any)
    prismaMock.timeEntry.updateMany.mockImplementation((async ({ where }: any) => {
      const casa = where.id === 'te-1' && base.clockOutTime === null && (where.status === undefined || where.status === base.status)
      if (!casa) return { count: 0 }
      base.clockOutTime = TOQUE
      base.status = 'CLOCKED_OUT'
      return { count: 1 }
    }) as any)
    // El descanso ya lo cerró el otro aparato (20 min); el cierre de descansos abiertos no encuentra ninguno.
    prismaMock.timeEntryBreak.updateMany.mockResolvedValue({ count: 0 })
    prismaMock.timeEntryBreak.findMany.mockResolvedValue([
      { startTime: new Date(TOQUE.getTime() - 30 * 60_000), endTime: new Date(TOQUE.getTime() - 10 * 60_000) },
    ] as any)

    await expect(clockOut({ venueId: 'venue-1', pin: '1234' })).resolves.toBeTruthy()

    expect(base.clockOutTime).toEqual(TOQUE)
    // Las horas salen de los descansos como quedaron al escribir (20 min), no de lo que se leyó antes.
    expect(prismaMock.timeEntry.update).toHaveBeenCalledWith({ where: { id: 'te-1' }, data: { totalHours: 3.67, breakMinutes: 20 } })
  })

  it('🔴 r3 #28: un descanso que otro POS empezó DESPUÉS de la hora de salida se cierra en su inicio, nunca antes de empezar', async () => {
    // El orden de Codex: el POS toma la hora de salida → otro POS registra «Iniciar descanso» (1 s después) → el POS guarda.
    const inicio = new Date(TOQUE.getTime() + 1000)
    prismaMock.timeEntry.findFirst.mockResolvedValue({
      id: 'te-1',
      status: 'CLOCKED_IN',
      clockInTime: new Date(TOQUE.getTime() - 4 * 3_600_000),
      notes: null,
    } as any)
    prismaMock.timeEntryBreak.findMany.mockResolvedValue([{ id: 'b-tarde', startTime: inicio, endTime: null }] as any)

    await clockOut({ venueId: 'venue-1', pin: '1234' })

    expect(prismaMock.timeEntryBreak.updateMany).toHaveBeenCalledWith({
      where: { id: 'b-tarde', endTime: null },
      data: { endTime: inicio },
    })
    // Y no le quita tiempo trabajado: 0 min de descanso.
    expect(prismaMock.timeEntry.update).toHaveBeenCalledWith({ where: { id: 'te-1' }, data: { totalHours: 4, breakMinutes: 0 } })
  })

  it('🔴 r4 #31: un fin de descanso que otro POS escribió DESPUÉS de la hora de salida no suma minutos', async () => {
    // Salida a las TOQUE; el descanso empezó 29 s antes y otro POS lo terminó 1 s DESPUÉS de la salida.
    prismaMock.timeEntry.findFirst.mockResolvedValue({
      id: 'te-1',
      status: 'ON_BREAK',
      clockInTime: new Date(TOQUE.getTime() - 4 * 3_600_000),
      notes: null,
    } as any)
    prismaMock.timeEntryBreak.updateMany.mockResolvedValue({ count: 0 })
    prismaMock.timeEntryBreak.findMany.mockResolvedValue([
      { id: 'b-1', startTime: new Date(TOQUE.getTime() - 29_000), endTime: new Date(TOQUE.getTime() + 1000) },
    ] as any)

    await clockOut({ venueId: 'venue-1', pin: '1234' })

    // Cuenta hasta la salida (29 s ⇒ 0 min), no hasta su fin (30 s ⇒ 1 min).
    expect(prismaMock.timeEntry.update).toHaveBeenCalledWith({ where: { id: 'te-1' }, data: { totalHours: 3.99, breakMinutes: 0 } })
  })

  it('🔴 r5 #34: la salida del POS toma el candado de la persona (el del kiosco) ANTES de leer su entrada y de escribir', async () => {
    const orden: string[] = []
    prismaMock.$queryRaw.mockImplementation((async (_sql: unknown, valor: unknown) => {
      if (String(valor ?? '') === 'time-entry-clock-in:staff-1') orden.push('candado de la persona')
    }) as any)
    prismaMock.timeEntry.findFirst.mockImplementation(
      (async () => (
        orden.push('lee su entrada'),
        { id: 'te-1', status: 'CLOCKED_IN', clockInTime: new Date(TOQUE.getTime() - 4 * 3_600_000), notes: null }
      )) as any,
    )
    prismaMock.timeEntry.updateMany.mockImplementation((async () => (orden.push('escribe la salida'), { count: 1 })) as any)

    await clockOut({ venueId: 'venue-1', pin: '1234' })

    expect(orden).toEqual(['candado de la persona', 'lee su entrada', 'escribe la salida'])
  })

  it('si el cierre automático ganó → 400 con la evidencia anotada, y el descanso no se toca', async () => {
    prismaMock.timeEntry.updateMany.mockResolvedValue({ count: 0 })
    anotar.mockResolvedValueOnce('Tu entrada del 29-nov se cerró como salida olvidada')

    await expect(clockOut({ venueId: 'venue-1', pin: '1234' })).rejects.toMatchObject({ statusCode: 400, code: 'SALIDA_OLVIDADA' })
    expect(anotar).toHaveBeenCalledWith(expect.objectContaining({ staffId: 'staff-1', venueId: 'venue-1', origen: 'POS' }))
    expect(prismaMock.timeEntryBreak.updateMany).not.toHaveBeenCalled()
  })
})

describe('🔴 Codex windows-arreglos r1 #2: la salida con `timeEntryId` cierra ESE turno o ninguno', () => {
  const TURNO = 'cturnoviejo00000000000000'
  beforeEach(() => {
    jest.useFakeTimers({ now: TOQUE })
    prismaMock.staffVenue.findFirst.mockResolvedValue({ staffId: 'staff-1', staff: { firstName: 'A', lastName: 'B' } } as any)
    prismaMock.timeEntryBreak.findMany.mockResolvedValue([] as any)
    prismaMock.timeEntry.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.timeEntry.findUniqueOrThrow.mockResolvedValue({ id: TURNO, totalHours: 4 } as any)
    prismaMock.timeEntry.update.mockResolvedValue({} as any)
  })
  afterEach(() => jest.useRealTimers())
  const abierto = (id: string) =>
    prismaMock.timeEntry.findFirst.mockResolvedValue({
      id,
      status: 'CLOCKED_IN',
      clockInTime: new Date(TOQUE.getTime() - 4 * 3_600_000),
      notes: null,
    } as any)

  it('el turno abierto ES ese: se cierra como siempre (sólo esa fila y sin salida)', async () => {
    abierto(TURNO)
    await expect(clockOut({ venueId: 'venue-1', pin: '1234', timeEntryId: TURNO })).resolves.toMatchObject({ id: TURNO })
    expect(prismaMock.timeEntry.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: TURNO, clockOutTime: null } }))
  })

  it('🔴 la caja B ya abrió OTRO turno: 409 TURNO_YA_CERRADO y no se cierra nada (ni se anota)', async () => {
    abierto('cturnonuevo00000000000000')
    await expect(clockOut({ venueId: 'venue-1', pin: '1234', timeEntryId: TURNO })).rejects.toMatchObject({
      statusCode: 409,
      code: 'TURNO_YA_CERRADO',
      message: 'Ese turno ya se cerró.',
    })
    expect(prismaMock.timeEntry.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.timeEntry.update).not.toHaveBeenCalled()
    expect(anotar).not.toHaveBeenCalled()
  })

  it('🔴 ya no hay turno abierto (la respuesta de la primera salida se perdió): 409 TURNO_YA_CERRADO, no el 400 de siempre', async () => {
    prismaMock.timeEntry.findFirst.mockResolvedValue(null)
    await expect(clockOut({ venueId: 'venue-1', pin: '1234', timeEntryId: TURNO })).rejects.toMatchObject({
      statusCode: 409,
      code: 'TURNO_YA_CERRADO',
    })
    expect(prismaMock.timeEntry.updateMany).not.toHaveBeenCalled()
  })

  it('🔴 Codex windows-arreglos r2 #2: la evidencia sólo se busca en ESE turno, y el 409 dice a qué hora se cerró', async () => {
    const SALIO = new Date(TOQUE.getTime() - 10 * 60_000)
    // Sin turno abierto; la lectura del turno pedido (por id, de esta persona y sucursal) dice su salida.
    prismaMock.timeEntry.findFirst.mockImplementation((async (a: any) => (a.where.id === TURNO ? { clockOutTime: SALIO } : null)) as any)
    await expect(clockOut({ venueId: 'venue-1', pin: '1234', timeEntryId: TURNO })).rejects.toMatchObject({
      statusCode: 409,
      code: 'TURNO_YA_CERRADO',
      details: { clockOutTime: SALIO.toISOString() },
    })
    expect(anotar).toHaveBeenCalledWith(expect.objectContaining({ staffId: 'staff-1', timeEntryId: TURNO }))
    expect(prismaMock.timeEntry.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: TURNO, staffId: 'staff-1', venueId: 'venue-1' } }),
    )
  })

  it('el 409 sin hora si el turno pedido no se encuentra (o no tiene salida): el campo no va', async () => {
    prismaMock.timeEntry.findFirst.mockResolvedValue(null)
    const error = await clockOut({ venueId: 'venue-1', pin: '1234', timeEntryId: TURNO }).catch(e => e)
    expect(error).toMatchObject({ statusCode: 409, code: 'TURNO_YA_CERRADO' })
    expect(error.details).toBeUndefined()
  })

  it('el cierre automático ganó entre la lectura y la escritura: 409 TURNO_YA_CERRADO, con la evidencia anotada como hoy', async () => {
    abierto(TURNO)
    prismaMock.timeEntry.updateMany.mockResolvedValue({ count: 0 })
    anotar.mockResolvedValueOnce('Tu entrada se cerró como salida olvidada')
    await expect(clockOut({ venueId: 'venue-1', pin: '1234', timeEntryId: TURNO })).rejects.toMatchObject({
      statusCode: 409,
      code: 'TURNO_YA_CERRADO',
    })
    expect(anotar).toHaveBeenCalledWith(expect.objectContaining({ staffId: 'staff-1', origen: 'POS' }))
    expect(prismaMock.timeEntryBreak.updateMany).not.toHaveBeenCalled()
  })

  it('sin `timeEntryId` (apps viejas): cierra el turno abierto que encuentre, igual que hoy', async () => {
    abierto('cturnonuevo00000000000000')
    await clockOut({ venueId: 'venue-1', pin: '1234' })
    expect(prismaMock.timeEntry.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'cturnonuevo00000000000000', clockOutTime: null } }),
    )
  })
})
