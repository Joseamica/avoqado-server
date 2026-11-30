/**
 * Botón «Coach» del kiosco, de UN paso (diseño r4 del 30-nov, contrato §1): PIN → el SERVIDOR decide entrada o salida con
 * lo que encuentra y la aplica en el mismo toque. Lo que se prueba:
 *  - el PIN malo es 422 (NUNCA 401: un 401 tumba la sesión de la D3) y cuenta para el tope de la SUCURSAL;
 *  - el tope se revisa ANTES de comparar el PIN, bajo el candado de la sucursal (#38);
 *  - la salida cierra ESA entrada con su descanso (#35); la de un día anterior queda como salida olvidada SIN abrir la de hoy;
 *  - el mismo actionId devuelve el primer resultado sin escribir (#36).
 */
import { prismaMock } from '@tests/__helpers__/setup'

jest.mock('@/services/shared/salidaOlvidada', () => ({
  cerrarSalidasOlvidadasDe: jest.fn(),
  anotarCierres: jest.fn(),
  anotarSalidaQueNoSeUso: jest.fn(),
}))

import { cerrarSalidasOlvidadasDe, anotarCierres, anotarSalidaQueNoSeUso } from '@/services/shared/salidaOlvidada'
import { checarCoachEnKiosco, DemasiadosIntentosError, TOPE_PIN_MALOS } from '@/services/mobile/kioskCoachClock.service'

const cerrarOlvidadas = cerrarSalidasOlvidadasDe as jest.Mock
const anotarNoUsada = anotarSalidaQueNoSeUso as jest.Mock

const VENUE = 'venue-1'
const STAFF = 'staff-1'
const ACTION = '0b6f4a2e-3c1d-4e5f-8a9b-1c2d3e4f5a6b'
const AHORA = new Date('2026-11-30T15:00:30.000Z')
const MIN = 60_000

const checar = (pin = '1234', actionId = ACTION) => checarCoachEnKiosco({ venueId: VENUE, pin, actionId, ahora: AHORA })

beforeEach(() => {
  prismaMock.kioskCheckInAttempt.findMany.mockResolvedValue([])
  prismaMock.staffVenue.findFirst.mockResolvedValue({ staffId: STAFF, staff: { firstName: 'Lucía' } } as any)
  prismaMock.venueSettings.findUnique.mockResolvedValue(null)
  prismaMock.kioskCoachAction.findUnique.mockResolvedValue(null)
  prismaMock.kioskCoachAction.create.mockResolvedValue({} as any)
  prismaMock.timeEntry.findFirst.mockResolvedValue(null)
  prismaMock.timeEntry.create.mockResolvedValue({ id: 'te-nueva' } as any)
  prismaMock.timeEntry.updateMany.mockResolvedValue({ count: 1 })
  prismaMock.timeEntryBreak.findMany.mockResolvedValue([])
  prismaMock.timeEntryBreak.updateMany.mockResolvedValue({ count: 1 })
  cerrarOlvidadas.mockResolvedValue([])
  anotarNoUsada.mockResolvedValue('nota')
})

describe('PIN y tope de la sucursal', () => {
  it('🔴 PIN malo → 422 PIN_INCORRECTO (nunca 401) y suma un fallo en la ventana de este minuto de la sucursal', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue(null)

    const err = await checar('9999').catch(e => e)

    expect(err.statusCode).toBe(422)
    expect(err.code).toBe('PIN_INCORRECTO')
    expect(prismaMock.kioskCheckInAttempt.upsert).toHaveBeenCalledWith({
      where: { venueId_scope_windowStart: { venueId: VENUE, scope: 'coach-pin-fail', windowStart: new Date('2026-11-30T15:00:00.000Z') } },
      create: { venueId: VENUE, scope: 'coach-pin-fail', windowStart: new Date('2026-11-30T15:00:00.000Z'), count: 1 },
      update: { count: { increment: 1 } },
    })
    expect(prismaMock.timeEntry.create).not.toHaveBeenCalled()
    expect(prismaMock.kioskCoachAction.create).not.toHaveBeenCalled()
  })

  it('el candado de la sucursal va ANTES de leer el tope y de comparar el PIN (#38: dos D3 no leen «9» a la vez)', async () => {
    const orden: string[] = []
    // `$queryRaw` es una plantilla etiquetada: el valor llega como segundo argumento.
    prismaMock.$queryRaw.mockImplementation((async (_sql: unknown, valor: unknown) => {
      if (String(valor ?? '').startsWith('coach-pin-fail:')) orden.push('candado')
    }) as any)
    prismaMock.kioskCheckInAttempt.findMany.mockImplementation((async () => (orden.push('tope'), [])) as any)
    prismaMock.staffVenue.findFirst.mockImplementation((async () => (orden.push('pin'), null)) as any)

    await checar('9999').catch(() => {})

    expect(orden).toEqual(['candado', 'tope', 'pin'])
    expect(prismaMock.$queryRaw.mock.calls[0][1]).toBe(`coach-pin-fail:${VENUE}`)
  })

  it('suma las ventanas de 1 min que tocan los últimos 15 min, sólo del scope coach-pin-fail de ESTA sucursal', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue(null)

    await checar('9999').catch(() => {})

    expect(prismaMock.kioskCheckInAttempt.findMany).toHaveBeenCalledWith({
      // 15:00:30 − 15 min = 14:45:30 → la ventana que lo contiene empieza 14:45:00.
      where: { venueId: VENUE, scope: 'coach-pin-fail', windowStart: { gte: new Date('2026-11-30T14:45:00.000Z') } },
      select: { windowStart: true, count: true },
      orderBy: { windowStart: 'asc' },
      take: 20,
    })
  })

  it(`🔴 con ${TOPE_PIN_MALOS} fallos en la ventana → 429 DEMASIADOS_INTENTOS SIN comparar el PIN, aunque sea el bueno`, async () => {
    prismaMock.kioskCheckInAttempt.findMany.mockResolvedValue([
      { windowStart: new Date('2026-11-30T14:50:00.000Z'), count: 6 },
      { windowStart: new Date('2026-11-30T14:58:00.000Z'), count: 4 },
    ] as any)

    const err = await checar().catch(e => e)

    expect(err).toBeInstanceOf(DemasiadosIntentosError)
    expect(err.statusCode).toBe(429)
    expect(err.code).toBe('DEMASIADOS_INTENTOS')
    // Al salir la ventana de 14:50 (a las 15:06:00) quedan 4 < 10: espera 15:06:00 − 15:00:30 = 330 s.
    expect(err.retryAfterSeconds).toBe(330)
    expect(prismaMock.staffVenue.findFirst).not.toHaveBeenCalled()
    expect(prismaMock.kioskCheckInAttempt.upsert).not.toHaveBeenCalled()
  })

  it(`con ${TOPE_PIN_MALOS - 1} fallos todavía compara el PIN (el bueno entra)`, async () => {
    prismaMock.kioskCheckInAttempt.findMany.mockResolvedValue([{ windowStart: new Date(AHORA.getTime() - 5 * MIN), count: 9 }] as any)

    await expect(checar()).resolves.toMatchObject({ result: 'CLOCKED_IN' })
  })

  it('el PIN BUENO no suma fallos', async () => {
    await checar()
    expect(prismaMock.kioskCheckInAttempt.upsert).not.toHaveBeenCalled()
  })

  it('busca al personal ACTIVO de esta sucursal por su PIN', async () => {
    await checar('4321')
    expect(prismaMock.staffVenue.findFirst).toHaveBeenCalledWith({
      where: { venueId: VENUE, pin: '4321', active: true, staff: { active: true } },
      select: { staffId: true, staff: { select: { firstName: true } } },
    })
  })
})

describe('qué registra', () => {
  it('sin entrada abierta → abre una a la hora del toque y guarda el resultado con su actionId en la misma transacción', async () => {
    const out = await checar()

    expect(out).toEqual({ result: 'CLOCKED_IN', firstName: 'Lucía', at: AHORA.toISOString() })
    expect(prismaMock.timeEntry.create).toHaveBeenCalledWith({
      data: { staffId: STAFF, venueId: VENUE, clockInTime: AHORA, status: 'CLOCKED_IN' },
      select: { id: true },
    })
    expect(prismaMock.kioskCoachAction.create).toHaveBeenCalledWith({
      data: { actionId: ACTION, venueId: VENUE, staffId: STAFF, result: out },
    })
  })

  it('la checada va bajo el candado de entrada de la PERSONA (el mismo del POS y la TPV)', async () => {
    await checar()
    const llaves = prismaMock.$queryRaw.mock.calls.map((c: any[]) => c[1])
    expect(llaves).toEqual(expect.arrayContaining([`time-entry-clock-in:${STAFF}`, `time-entry-clock-in:${VENUE}:${STAFF}`]))
  })

  it('🔴 con entrada abierta → cierra ESA entrada (id y estado leídos), no «la abierta» que haya al escribir (#35)', async () => {
    prismaMock.timeEntry.findFirst.mockResolvedValue({
      id: 'te-1',
      status: 'CLOCKED_IN',
      clockInTime: new Date(AHORA.getTime() - 2 * 60 * MIN),
      notes: null,
    } as any)

    const out = await checar()

    expect(out).toEqual({ result: 'CLOCKED_OUT', firstName: 'Lucía', at: AHORA.toISOString() })
    expect(prismaMock.timeEntry.updateMany).toHaveBeenCalledWith({
      where: { id: 'te-1', clockOutTime: null, status: 'CLOCKED_IN' },
      data: expect.objectContaining({ clockOutTime: AHORA, status: 'CLOCKED_OUT', totalHours: 2, breakMinutes: 0 }),
    })
    expect(prismaMock.timeEntry.create).not.toHaveBeenCalled()
  })

  it('en descanso → CLOCKED_OUT_FROM_BREAK: el descanso termina con la salida y se descuenta', async () => {
    prismaMock.timeEntry.findFirst.mockResolvedValue({
      id: 'te-1',
      status: 'ON_BREAK',
      clockInTime: new Date(AHORA.getTime() - 3 * 60 * MIN),
      notes: null,
    } as any)
    prismaMock.timeEntryBreak.findMany.mockResolvedValue([{ startTime: new Date(AHORA.getTime() - 30 * MIN), endTime: null }] as any)

    const out = await checar()

    expect(out.result).toBe('CLOCKED_OUT_FROM_BREAK')
    expect(prismaMock.timeEntry.updateMany).toHaveBeenCalledWith({
      where: { id: 'te-1', clockOutTime: null, status: 'ON_BREAK' },
      data: expect.objectContaining({ totalHours: 2.5, breakMinutes: 30 }),
    })
    expect(prismaMock.timeEntryBreak.updateMany).toHaveBeenCalledWith({
      where: { timeEntryId: 'te-1', endTime: null },
      data: { endTime: AHORA },
    })
  })

  it('si otro escritor cambió la entrada entre la lectura y la escritura → 400 CHECADA_CAMBIO y no se guarda el actionId', async () => {
    prismaMock.timeEntry.findFirst.mockResolvedValue({ id: 'te-1', status: 'CLOCKED_IN', clockInTime: AHORA, notes: null } as any)
    prismaMock.timeEntry.updateMany.mockResolvedValue({ count: 0 })

    await expect(checar()).rejects.toMatchObject({ statusCode: 400, code: 'CHECADA_CAMBIO' })
    expect(prismaMock.kioskCoachAction.create).not.toHaveBeenCalled()
  })

  it('🔴 entrada de un día anterior → la cierra la regla de salida olvidada, contesta STALE_CLOSED y NO abre la de hoy', async () => {
    const ayer = new Date('2026-11-29T14:02:00.000Z')
    cerrarOlvidadas.mockResolvedValue([
      {
        timeEntryId: 'te-ayer',
        staffId: STAFF,
        venueId: VENUE,
        clockInTime: ayer,
        clockOutTime: ayer,
        totalHours: 0,
        motivo: 'SIN_HORARIO',
      },
    ])

    const out = await checar()

    expect(out).toEqual({ result: 'STALE_CLOSED', firstName: 'Lucía', at: AHORA.toISOString(), staleStartedAt: ayer.toISOString() })
    expect(cerrarOlvidadas).toHaveBeenCalledWith(prismaMock, STAFF, AHORA, 'KIOSCO')
    expect(prismaMock.timeEntry.create).not.toHaveBeenCalled()
    expect(prismaMock.kioskCoachAction.create).toHaveBeenCalledWith({ data: expect.objectContaining({ result: out }) })
    // La misma evidencia que deja la salida del POS, después de guardar (fuera de la transacción).
    expect(anotarCierres).toHaveBeenCalledWith([expect.objectContaining({ timeEntryId: 'te-ayer' })])
    expect(anotarNoUsada).toHaveBeenCalledWith({ staffId: STAFF, venueId: VENUE, origen: 'KIOSCO', ahora: AHORA })
  })

  it('la regla cerró una entrada vieja de OTRA sucursal: aquí no había nada abierto → abre la de hoy', async () => {
    cerrarOlvidadas.mockResolvedValue([
      {
        timeEntryId: 'te-otra',
        staffId: STAFF,
        venueId: 'otra',
        clockInTime: AHORA,
        clockOutTime: AHORA,
        totalHours: 0,
        motivo: 'SIN_HORARIO',
      },
    ])

    await expect(checar()).resolves.toMatchObject({ result: 'CLOCKED_IN' })
    expect(anotarNoUsada).not.toHaveBeenCalled()
  })

  it('negocio que pide foto al checar → 409 PHOTO_REQUIRED al ENTRAR, sin abrir nada', async () => {
    prismaMock.venueSettings.findUnique.mockResolvedValue({ requireClockInPhoto: true, attendanceEnabled: true } as any)

    await expect(checar()).rejects.toMatchObject({ statusCode: 409, code: 'PHOTO_REQUIRED' })
    expect(prismaMock.timeEntry.create).not.toHaveBeenCalled()
    expect(prismaMock.kioskCoachAction.create).not.toHaveBeenCalled()
  })

  it('negocio que pide foto: la SALIDA sí se registra (la foto es de entrada)', async () => {
    prismaMock.venueSettings.findUnique.mockResolvedValue({ requireClockInPhoto: true, attendanceEnabled: true } as any)
    prismaMock.timeEntry.findFirst.mockResolvedValue({ id: 'te-1', status: 'CLOCKED_IN', clockInTime: AHORA, notes: null } as any)

    await expect(checar()).resolves.toMatchObject({ result: 'CLOCKED_OUT' })
  })

  it('asistencia apagada → 403 ATTENDANCE_DISABLED al entrar (como el POS)', async () => {
    prismaMock.venueSettings.findUnique.mockResolvedValue({ requireClockInPhoto: false, attendanceEnabled: false } as any)

    await expect(checar()).rejects.toMatchObject({ statusCode: 403, code: 'ATTENDANCE_DISABLED' })
    expect(prismaMock.timeEntry.create).not.toHaveBeenCalled()
  })
})

describe('actionId (#36: el reintento de la D3 no registra dos veces)', () => {
  it('el mismo actionId devuelve el MISMO cuerpo de la primera vez, sin escribir nada', async () => {
    const primera = { result: 'CLOCKED_IN', firstName: 'Lucía', at: '2026-11-30T14:59:00.000Z' }
    prismaMock.kioskCoachAction.findUnique.mockResolvedValue({ actionId: ACTION, venueId: VENUE, staffId: STAFF, result: primera } as any)
    // Entre los dos toques alguien marcó la salida en el mostrador: el reintento NO abre otra entrada.
    prismaMock.timeEntry.findFirst.mockResolvedValue(null)

    await expect(checar()).resolves.toEqual(primera)
    expect(prismaMock.timeEntry.create).not.toHaveBeenCalled()
    expect(prismaMock.timeEntry.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.kioskCoachAction.create).not.toHaveBeenCalled()
    expect(cerrarOlvidadas).not.toHaveBeenCalled()
  })

  it('un actionId que ya usó OTRA persona → 400, sin enseñar su resultado', async () => {
    prismaMock.kioskCoachAction.findUnique.mockResolvedValue({
      actionId: ACTION,
      venueId: VENUE,
      staffId: 'otra',
      result: { result: 'CLOCKED_IN', firstName: 'Ana', at: 'x' },
    } as any)

    const err = await checar().catch(e => e)
    expect(err.statusCode).toBe(400)
    expect(JSON.stringify(err)).not.toContain('Ana')
  })

  it('dos peticiones con el mismo actionId a la vez: la que choca con la llave única contesta lo que guardó la primera', async () => {
    const primera = { result: 'CLOCKED_IN', firstName: 'Lucía', at: AHORA.toISOString() }
    prismaMock.kioskCoachAction.create.mockRejectedValue(Object.assign(new Error('Unique constraint'), { code: 'P2002' }))
    prismaMock.kioskCoachAction.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ actionId: ACTION, venueId: VENUE, staffId: STAFF, result: primera } as any)

    await expect(checar()).resolves.toEqual(primera)
  })
})
