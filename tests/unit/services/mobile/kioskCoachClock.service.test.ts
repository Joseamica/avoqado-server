/**
 * Botón «Coach» del kiosco, de UN paso (diseño r4 del 30-nov, contrato §1, correcciones de código r1): PIN → el SERVIDOR decide
 * entrada o salida con lo que encuentra y la aplica en el mismo toque. Lo que se prueba:
 *  - el PIN malo es 422 (NUNCA 401: un 401 tumba la sesión de la D3) y cuenta para el tope de la SUCURSAL;
 *  - el tope se revisa ANTES de comparar el PIN, bajo el candado de la sucursal (#38);
 *  - el registro por actionId se consulta PRIMERO: el reenvío no suma fallos ni choca con el tope (r1 #2);
 *  - la salida cierra ESA entrada con su descanso (#35), con la hora tomada YA con el candado (r1 #4);
 *  - la de un día anterior queda como salida olvidada SIN abrir la de hoy, sólo en ESTA sucursal (r1 #3) y con su evidencia en
 *    la misma transacción (r1 #6); con el cierre automático apagado, no se escribe nada: STALE_OPEN (r1 #5);
 *  - con foto obligatoria, 409 también para la salida (r1 #7).
 */
import { prismaMock } from '@tests/__helpers__/setup'

jest.mock('@/services/shared/salidaOlvidada', () => ({
  ...jest.requireActual('@/services/shared/salidaOlvidada'),
  cerrarSalidasOlvidadasDe: jest.fn(),
  anotarCierres: jest.fn(),
  anotarSalidaQueNoSeUsoEn: jest.fn(),
  limiteYSalidaDeSuHorario: jest.fn(),
}))

// Recoge los descansos que subieron antes que la entrada: se prueba contra Postgres (`checadorSinRed.integration.test.ts`).
jest.mock('@/services/shared/toquesDeDescanso', () => ({
  ...jest.requireActual('@/services/shared/toquesDeDescanso'),
  alEntrar: jest.fn(),
}))

import { logAction } from '@/services/dashboard/activity-log.service'
import {
  anotarCierres,
  anotarSalidaQueNoSeUsoEn,
  cerrarSalidasOlvidadasDe,
  limiteDelTurno,
  limiteYSalidaDeSuHorario,
} from '@/services/shared/salidaOlvidada'
import { checarCoachEnKiosco, DemasiadosIntentosError, TOPE_PIN_MALOS } from '@/services/mobile/kioskCoachClock.service'

const cerrarOlvidadas = cerrarSalidasOlvidadasDe as jest.Mock
const anotarNoUsada = anotarSalidaQueNoSeUsoEn as jest.Mock
const limiteReal = limiteYSalidaDeSuHorario as jest.Mock

const VENUE = 'venue-1'
const STAFF = 'staff-1'
const ACTION = '0b6f4a2e-3c1d-4e5f-8a9b-1c2d3e4f5a6b'
const AHORA = new Date('2026-11-30T15:00:30.000Z')
const MIN = 60_000
const LUCIA = { staffId: STAFF, staff: { firstName: 'Lucía' } }

let reloj: jest.Mock
const checar = (pin = '1234', actionId = ACTION) => checarCoachEnKiosco({ venueId: VENUE, pin, actionId, reloj })
/** Las llaves de los candados consultivos tomados, en orden (`$queryRaw` es plantilla etiquetada: la llave es el 2.º argumento). */
const candados = () => prismaMock.$queryRaw.mock.calls.map((c: unknown[]) => String(c[1]))

beforeEach(() => {
  reloj = jest.fn(() => AHORA)
  prismaMock.$queryRaw.mockResolvedValue(undefined)
  prismaMock.kioskCheckInAttempt.findMany.mockResolvedValue([])
  prismaMock.staffVenue.findFirst.mockResolvedValue(LUCIA as any)
  prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City', settings: null } as any)
  prismaMock.kioskCoachAction.findMany.mockResolvedValue([])
  prismaMock.kioskCoachAction.findFirst.mockResolvedValue(null)
  prismaMock.kioskCoachAction.create.mockResolvedValue({} as any)
  prismaMock.kioskCoachAction.update.mockResolvedValue({} as any)
  prismaMock.timeEntry.findFirst.mockResolvedValue(null)
  prismaMock.timeEntry.findMany.mockResolvedValue([])
  prismaMock.timeEntry.create.mockResolvedValue({ id: 'te-nueva' } as any)
  prismaMock.timeEntry.updateMany.mockResolvedValue({ count: 1 })
  prismaMock.timeEntryBreak.findMany.mockResolvedValue([])
  prismaMock.timeEntryBreak.updateMany.mockResolvedValue({ count: 1 })
  prismaMock.timeEntry.update.mockResolvedValue({} as any)
  prismaMock.activityLog.create.mockResolvedValue({} as any)
  cerrarOlvidadas.mockResolvedValue([])
  anotarNoUsada.mockResolvedValue({ texto: 'nota', bitacora: { action: 'TIME_ENTRY_LATE_CLOCKOUT_NOT_USED' } })
  // El límite real de un turno (con su horario): sin horario, el de la regla de fábrica.
  limiteReal.mockImplementation(async (_db: unknown, e: any) => ({
    limite: limiteDelTurno(e.clockInTime, e.timezone, null, e.corte),
    deSuHorario: null,
  }))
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
  })

  it('el candado de la sucursal va ANTES de leer el tope y de comparar el PIN (#38: dos D3 no leen «9» a la vez)', async () => {
    const orden: string[] = []
    prismaMock.$queryRaw.mockImplementation((async (_sql: unknown, valor: unknown) => {
      if (String(valor ?? '').startsWith('coach-pin-fail:')) orden.push('candado')
    }) as any)
    prismaMock.kioskCheckInAttempt.findMany.mockImplementation((async () => (orden.push('tope'), [])) as any)
    prismaMock.staffVenue.findFirst.mockImplementation((async () => (orden.push('pin'), null)) as any)

    await checar('9999').catch(() => {})

    expect(orden).toEqual(['candado', 'tope', 'pin'])
    expect(candados()[0]).toBe(`coach-pin-fail:${VENUE}`)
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

describe('actionId PRIMERO (r1 #2: el reenvío no gasta intentos de la sucursal); la llave es (actionId, persona)', () => {
  const primera = { result: 'CLOCKED_IN', firstName: 'Lucía', at: '2026-11-30T14:59:00.000Z' }
  const checadaDeLucia = { id: 'kca-1', staffId: STAFF, result: primera }
  /** Las escrituras de checada (con persona) en el registro del actionId. */
  const checadasGuardadas = () => prismaMock.kioskCoachAction.create.mock.calls.filter((c: any[]) => c[0].data.staffId !== null)

  it('🔴 la checada ya registrada se contesta igual aunque la sucursal ya llegó al tope, sin sumar ni escribir', async () => {
    prismaMock.kioskCoachAction.findMany.mockResolvedValue([checadaDeLucia] as any)
    prismaMock.kioskCheckInAttempt.findMany.mockResolvedValue([{ windowStart: new Date(AHORA.getTime() - MIN), count: 50 }] as any)

    // r3 #25: lo que sale de lo ya guardado lleva `replayed: true` (la D3 sabe que es la respuesta de su toque anterior).
    await expect(checar()).resolves.toEqual({ ...primera, replayed: true })

    expect(prismaMock.kioskCoachAction.findMany).toHaveBeenCalledWith({
      where: { actionId: ACTION, venueId: VENUE },
      select: { id: true, staffId: true, result: true },
      take: 50,
    })
    // El PIN se compara contra las personas con checada en ESE actionId (no entre todas).
    expect(prismaMock.staffVenue.findFirst).toHaveBeenCalledWith({
      where: { venueId: VENUE, staffId: { in: [STAFF] }, pin: '1234', active: true, staff: { active: true } },
      select: { staffId: true },
    })
    expect(prismaMock.kioskCheckInAttempt.findMany).not.toHaveBeenCalled()
    expect(prismaMock.kioskCheckInAttempt.upsert).not.toHaveBeenCalled()
    expect(prismaMock.timeEntry.create).not.toHaveBeenCalled()
    expect(prismaMock.timeEntry.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.kioskCoachAction.create).not.toHaveBeenCalled()
    expect(cerrarOlvidadas).not.toHaveBeenCalled()
  })

  it('🔴 mismo actionId con el PIN de OTRA coach → se registra la suya, normal (CLOCKED_IN de ella), nunca el resultado de la otra', async () => {
    // La D3 reusa el actionId pendiente de Lucía en el siguiente «Registrar», y quien teclea es Marta.
    prismaMock.kioskCoachAction.findMany.mockResolvedValue([checadaDeLucia] as any)
    prismaMock.staffVenue.findFirst.mockImplementation((async (a: any) =>
      a.where.staffId ? null : { staffId: 'staff-marta', staff: { firstName: 'Marta' } }) as any)

    const out = await checar('5678')

    expect(out).toEqual({ result: 'CLOCKED_IN', firstName: 'Marta', at: AHORA.toISOString() })
    expect(prismaMock.timeEntry.create).toHaveBeenCalledWith({
      data: { staffId: 'staff-marta', venueId: VENUE, clockInTime: AHORA, status: 'CLOCKED_IN' },
      select: { id: true },
    })
    // Su propia llave (actionId, Marta), sin tocar la de Lucía.
    expect(prismaMock.kioskCoachAction.findFirst).toHaveBeenCalledWith({
      where: { actionId: ACTION, venueId: VENUE, staffId: 'staff-marta' },
      select: { result: true },
    })
    expect(prismaMock.kioskCoachAction.create).toHaveBeenCalledWith({
      data: { actionId: ACTION, venueId: VENUE, staffId: 'staff-marta', result: out },
    })
    expect(prismaMock.kioskCoachAction.update).not.toHaveBeenCalled()
    // Pasó por su propio tope.
    expect(prismaMock.kioskCheckInAttempt.findMany).toHaveBeenCalled()
  })

  it('🔴 un PIN malo con un actionId que ya tiene checada de una coach cuenta como fallo normal, sin enseñar su resultado', async () => {
    prismaMock.kioskCoachAction.findMany.mockResolvedValue([{ ...checadaDeLucia, result: { ...primera, firstName: 'Ana' } }] as any)
    prismaMock.staffVenue.findFirst.mockResolvedValue(null)

    const err = await checar('0000').catch(e => e)

    expect(err.statusCode).toBe(422)
    expect(JSON.stringify(err)).not.toContain('Ana')
    expect(prismaMock.kioskCheckInAttempt.upsert).toHaveBeenCalledTimes(1)
    // Deja la huella del fallo (sin persona) y no toca la checada guardada.
    expect(prismaMock.kioskCoachAction.create).toHaveBeenCalledWith({
      data: { actionId: ACTION, venueId: VENUE, staffId: null, result: { pinMalo: expect.any(String) } },
    })
    expect(prismaMock.kioskCoachAction.update).not.toHaveBeenCalled()
  })

  it('🔴 el reenvío del MISMO PIN malo con el mismo actionId no suma otro fallo (sigue siendo 422)', async () => {
    // Primer envío: PIN malo → cuenta uno y deja la huella del fallo.
    prismaMock.staffVenue.findFirst.mockResolvedValue(null)
    await expect(checar('9999')).rejects.toMatchObject({ statusCode: 422 })
    expect(prismaMock.kioskCheckInAttempt.upsert).toHaveBeenCalledTimes(1)
    const huella = prismaMock.kioskCoachAction.create.mock.calls[0][0].data
    expect(huella).toMatchObject({ actionId: ACTION, venueId: VENUE, staffId: null })

    // Reenvío (respuesta perdida): el registro ya trae esa huella.
    prismaMock.kioskCoachAction.findMany.mockResolvedValue([{ id: 'kca-f', staffId: null, result: huella.result }] as any)
    await expect(checar('9999')).rejects.toMatchObject({ statusCode: 422, code: 'PIN_INCORRECTO' })
    expect(prismaMock.kioskCheckInAttempt.upsert).toHaveBeenCalledTimes(1)
  })

  it('🔒 con el actionId de un fallo, OTRO PIN malo sí cuenta (no se puede barrer PINs reusando un actionId)', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue(null)
    await checar('9999').catch(() => {})
    const huella = prismaMock.kioskCoachAction.create.mock.calls[0][0].data.result
    prismaMock.kioskCoachAction.findMany.mockResolvedValue([{ id: 'kca-f', staffId: null, result: huella }] as any)

    await expect(checar('8888')).rejects.toMatchObject({ statusCode: 422 })
    expect(prismaMock.kioskCheckInAttempt.upsert).toHaveBeenCalledTimes(2)
    // r2 #2: una huella MÁS (el conjunto crece); la del primer PIN malo no se pisa.
    expect(prismaMock.kioskCoachAction.create).toHaveBeenCalledTimes(2)
    expect(prismaMock.kioskCoachAction.update).not.toHaveBeenCalled()
  })

  it('🔴 r2 #2: las huellas son un CONJUNTO: PIN malo A, PIN malo B y el reenvío tardío de A → cuentan 2, no 3', async () => {
    const filas: Array<Record<string, unknown>> = []
    prismaMock.kioskCoachAction.findMany.mockImplementation((async () => filas.map(f => ({ ...f }))) as any)
    prismaMock.kioskCoachAction.create.mockImplementation(
      (async ({ data }: any) => (filas.push({ id: `kca-${filas.length}`, ...data }), {})) as any,
    )
    prismaMock.staffVenue.findFirst.mockResolvedValue(null)

    await expect(checar('1111')).rejects.toMatchObject({ statusCode: 422 })
    await expect(checar('2222')).rejects.toMatchObject({ statusCode: 422 })
    await expect(checar('1111')).rejects.toMatchObject({ statusCode: 422, code: 'PIN_INCORRECTO' })

    expect(prismaMock.kioskCheckInAttempt.upsert).toHaveBeenCalledTimes(2)
    expect(filas.filter(f => f.staffId === null)).toHaveLength(2)
  })

  it('con el actionId de un fallo, el PIN BUENO registra la checada con su propia llave', async () => {
    prismaMock.kioskCoachAction.findMany.mockResolvedValue([{ id: 'kca-f', staffId: null, result: { pinMalo: 'x' } }] as any)

    const out = await checar()

    expect(out.result).toBe('CLOCKED_IN')
    expect(checadasGuardadas()).toEqual([[{ data: { actionId: ACTION, venueId: VENUE, staffId: STAFF, result: out } }]])
  })

  it('dos peticiones de la misma coach con el mismo actionId a la vez: la que choca con la llave contesta lo de la primera', async () => {
    const primeraVez = { result: 'CLOCKED_IN', firstName: 'Lucía', at: AHORA.toISOString() }
    prismaMock.kioskCoachAction.create.mockRejectedValue(Object.assign(new Error('Unique constraint'), { code: 'P2002' }))
    prismaMock.kioskCoachAction.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ result: primeraVez } as any)

    await expect(checar()).resolves.toEqual({ ...primeraVez, replayed: true })
  })
})

describe('checada repetida (r4, dirección del founder: «A», como los relojes checadores; r5 #30: 5 min)', () => {
  const SEG = 1000
  /** La checada no se toca: sólo se guarda la respuesta bajo (actionId, persona) (r5 #33). */
  const sinEscribir = (resultado: Record<string, unknown>) => {
    expect(prismaMock.timeEntry.create).not.toHaveBeenCalled()
    expect(prismaMock.timeEntry.updateMany).not.toHaveBeenCalled()
    expect(cerrarOlvidadas).not.toHaveBeenCalled()
    expect(prismaMock.kioskCoachAction.create).toHaveBeenCalledTimes(1)
    expect(prismaMock.kioskCoachAction.create).toHaveBeenCalledWith({
      data: { actionId: ACTION, venueId: VENUE, staffId: STAFF, result: resultado },
    })
  }

  it('🔴 entrada hace 30 s → la MISMA entrada (con su hora y replayed), sin escribir nada ni registrar salida', async () => {
    const entrada = new Date(AHORA.getTime() - 30 * SEG)
    prismaMock.timeEntry.findMany.mockResolvedValue([{ status: 'CLOCKED_IN', clockInTime: entrada, clockOutTime: null }] as any)
    prismaMock.timeEntry.findFirst.mockResolvedValue({ id: 'te-1', status: 'CLOCKED_IN', clockInTime: entrada, notes: null } as any)

    await expect(checar()).resolves.toEqual({ result: 'CLOCKED_IN', firstName: 'Lucía', at: entrada.toISOString(), replayed: true })
    sinEscribir({ result: 'CLOCKED_IN', firstName: 'Lucía', at: entrada.toISOString() })
  })

  it('🔴 r5 #30: entrada hace 4 min 59 s → todavía la MISMA entrada (la ventana es de 5 min)', async () => {
    const entrada = new Date(AHORA.getTime() - 299 * SEG)
    prismaMock.timeEntry.findMany.mockResolvedValue([{ status: 'CLOCKED_IN', clockInTime: entrada, clockOutTime: null }] as any)
    prismaMock.timeEntry.findFirst.mockResolvedValue({ id: 'te-1', status: 'CLOCKED_IN', clockInTime: entrada, notes: null } as any)

    await expect(checar()).resolves.toMatchObject({ result: 'CLOCKED_IN', at: entrada.toISOString(), replayed: true })
    expect(prismaMock.timeEntry.updateMany).not.toHaveBeenCalled()
  })

  it('🔴 entrada hace 5 min 1 s → ya es la salida', async () => {
    const entrada = new Date(AHORA.getTime() - 301 * SEG)
    prismaMock.timeEntry.findMany.mockResolvedValue([{ status: 'CLOCKED_IN', clockInTime: entrada, clockOutTime: null }] as any)
    prismaMock.timeEntry.findFirst.mockResolvedValue({ id: 'te-1', status: 'CLOCKED_IN', clockInTime: entrada, notes: null } as any)

    await expect(checar()).resolves.toMatchObject({ result: 'CLOCKED_OUT' })
    expect(prismaMock.timeEntry.updateMany).toHaveBeenCalledTimes(1)
  })

  it('🔴 salida hace 30 s → la MISMA salida (con su hora), sin abrir otra entrada', async () => {
    const salida = new Date(AHORA.getTime() - 30 * SEG)
    prismaMock.timeEntry.findMany.mockResolvedValue([
      { status: 'CLOCKED_OUT', clockInTime: new Date(AHORA.getTime() - 3 * 60 * MIN), clockOutTime: salida },
    ] as any)

    await expect(checar()).resolves.toEqual({ result: 'CLOCKED_OUT', firstName: 'Lucía', at: salida.toISOString(), replayed: true })
    sinEscribir({ result: 'CLOCKED_OUT', firstName: 'Lucía', at: salida.toISOString() })
  })

  it('🔴 r5 #33: el reintento de la MISMA llave recibe siempre lo mismo, aunque ya haya pasado la ventana', async () => {
    const entrada = new Date(AHORA.getTime() - 290 * SEG)
    const filas: Array<Record<string, unknown>> = []
    prismaMock.kioskCoachAction.findMany.mockImplementation((async () => filas.map(f => ({ ...f }))) as any)
    prismaMock.kioskCoachAction.findFirst.mockImplementation((async () => filas[0] ?? null) as any)
    prismaMock.kioskCoachAction.create.mockImplementation((async ({ data }: any) => (filas.push({ id: 'kca-1', ...data }), {})) as any)
    prismaMock.timeEntry.findMany.mockResolvedValue([{ status: 'CLOCKED_IN', clockInTime: entrada, clockOutTime: null }] as any)
    prismaMock.timeEntry.findFirst.mockResolvedValue({ id: 'te-1', status: 'CLOCKED_IN', clockInTime: entrada, notes: null } as any)

    const primera = await checar()
    // La respuesta se perdió; la D3 reenvía la MISMA llave 20 s después, ya fuera de los 5 min.
    reloj.mockImplementation(() => new Date(AHORA.getTime() + 20 * SEG))
    prismaMock.timeEntry.findMany.mockResolvedValue([])

    await expect(checar()).resolves.toEqual(primera)
    expect(prismaMock.timeEntry.updateMany).not.toHaveBeenCalled()
  })

  it('busca la última checada de ESTA persona en ESTA sucursal, de los últimos 5 min, sin las salidas automáticas, olvidadas o agregadas a mano', async () => {
    await checar()

    const desde = new Date(AHORA.getTime() - 5 * MIN)
    const select = { status: true, clockInTime: true, clockOutTime: true }
    expect(prismaMock.timeEntry.findMany).toHaveBeenCalledWith({
      where: {
        staffId: STAFF,
        venueId: VENUE,
        status: { in: ['CLOCKED_IN', 'ON_BREAK'] },
        clockOutTime: null,
        clockInTime: { gte: desde },
      },
      select,
      orderBy: { clockInTime: 'desc' },
      take: 1,
    })
    expect(prismaMock.timeEntry.findMany).toHaveBeenCalledWith({
      where: {
        staffId: STAFF,
        venueId: VENUE,
        status: 'CLOCKED_OUT',
        autoClockOut: false,
        agregadaAMano: false,
        clockOutTime: { gte: desde },
      },
      select,
      orderBy: { clockOutTime: 'desc' },
      take: 1,
    })
  })

  it('🔴 r7 #41: con 10 salidas y luego una entrada en los 5 min, la más reciente es la ENTRADA (no una salida vieja)', async () => {
    // La tabla de mentira contesta como Postgres sin ORDER BY: en el orden en que se guardaron las filas.
    const salidas = Array.from({ length: 10 }, (_, i) => ({
      status: 'CLOCKED_OUT',
      clockInTime: new Date(AHORA.getTime() - (240 - i * 20) * SEG),
      clockOutTime: new Date(AHORA.getTime() - (230 - i * 20) * SEG),
    }))
    const entrada = new Date(AHORA.getTime() - 20 * SEG)
    const tabla = [...salidas, { status: 'CLOCKED_IN', clockInTime: entrada, clockOutTime: null }]
    prismaMock.timeEntry.findMany.mockImplementation((async (args: any) => {
      const w = args.where
      const cumple = (f: any, r: any) =>
        r.status.in
          ? r.status.in.includes(f.status) && f.clockOutTime === null && f.clockInTime >= r.clockInTime.gte
          : f.status === r.status && f.clockOutTime !== null && f.clockOutTime >= r.clockOutTime.gte
      let filas = tabla.filter(f => (w.OR ?? [w]).some((r: any) => cumple(f, r)))
      if (args.orderBy) {
        const [[campo, dir]] = Object.entries(args.orderBy) as [[string, string]]
        filas = [...filas].sort((a: any, b: any) => (dir === 'desc' ? -1 : 1) * (a[campo].getTime() - b[campo].getTime()))
      }
      return filas.slice(0, args.take).map(({ status, clockInTime, clockOutTime }) => ({ status, clockInTime, clockOutTime }))
    }) as any)
    prismaMock.timeEntry.findFirst.mockResolvedValue({ id: 'te-1', status: 'CLOCKED_IN', clockInTime: entrada, notes: null } as any)

    await expect(checar()).resolves.toMatchObject({ result: 'CLOCKED_IN', at: entrada.toISOString(), replayed: true })
    expect(prismaMock.timeEntry.updateMany).not.toHaveBeenCalled()
  })

  it('la regla va bajo el candado de la persona y con la hora tomada ya con el candado', async () => {
    const orden: string[] = []
    prismaMock.$queryRaw.mockImplementation((async (_sql: unknown, valor: unknown) => {
      if (String(valor ?? '') === `time-entry-clock-in:${STAFF}`) orden.push('candado de la persona')
    }) as any)
    prismaMock.timeEntry.findMany.mockImplementation((async () => (orden.push('última checada'), [])) as any)

    await checar()

    expect(orden.indexOf('última checada')).toBeGreaterThan(orden.indexOf('candado de la persona'))
  })

  it('el registro exacto de (actionId, persona) manda sobre la regla (STALE_OPEN guardado sigue siendo STALE_OPEN)', async () => {
    const guardado = {
      result: 'STALE_OPEN',
      firstName: 'Lucía',
      at: '2026-11-30T14:59:00.000Z',
      staleStartedAt: '2026-11-28T14:00:00.000Z',
    }
    prismaMock.kioskCoachAction.findMany.mockResolvedValue([{ id: 'kca-1', staffId: STAFF, result: guardado }] as any)
    prismaMock.timeEntry.findMany.mockResolvedValue([
      { status: 'CLOCKED_IN', clockInTime: new Date(AHORA.getTime() - 10 * SEG), clockOutTime: null },
    ] as any)

    await expect(checar()).resolves.toEqual({ ...guardado, replayed: true })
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
    expect(candados()).toEqual(expect.arrayContaining([`time-entry-clock-in:${STAFF}`, `time-entry-clock-in:${VENUE}:${STAFF}`]))
  })

  it('🔴 r1 #4: la hora de la checada se toma DESPUÉS de tener el candado de la persona (nunca una salida antes de su entrada)', async () => {
    const orden: string[] = []
    prismaMock.$queryRaw.mockImplementation((async (_sql: unknown, valor: unknown) => {
      if (String(valor ?? '') === `time-entry-clock-in:${STAFF}`) orden.push('candado de la persona')
    }) as any)
    reloj.mockImplementation(() => (orden.push('hora'), AHORA))

    await checar()

    const ultimaHora = orden.lastIndexOf('hora')
    expect(orden.indexOf('candado de la persona')).toBeGreaterThanOrEqual(0)
    expect(ultimaHora).toBeGreaterThan(orden.indexOf('candado de la persona'))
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
      where: { id: 'te-1', clockOutTime: null },
      data: expect.objectContaining({ clockOutTime: AHORA, status: 'CLOCKED_OUT' }),
    })
    expect(prismaMock.timeEntry.update).toHaveBeenCalledWith({ where: { id: 'te-1' }, data: { totalHours: 2, breakMinutes: 0 } })
    expect(prismaMock.timeEntry.create).not.toHaveBeenCalled()
  })

  it('en descanso → CLOCKED_OUT_FROM_BREAK: el descanso termina con la salida y se descuenta', async () => {
    prismaMock.timeEntry.findFirst.mockResolvedValue({
      id: 'te-1',
      status: 'ON_BREAK',
      clockInTime: new Date(AHORA.getTime() - 3 * 60 * MIN),
      notes: null,
    } as any)
    prismaMock.timeEntryBreak.findMany.mockResolvedValue([
      { id: 'b-1', startTime: new Date(AHORA.getTime() - 30 * MIN), endTime: null },
    ] as any)

    const out = await checar()

    expect(out.result).toBe('CLOCKED_OUT_FROM_BREAK')
    expect(prismaMock.timeEntry.updateMany).toHaveBeenCalledWith({
      where: { id: 'te-1', clockOutTime: null },
      data: expect.objectContaining({ clockOutTime: AHORA, status: 'CLOCKED_OUT' }),
    })
    expect(prismaMock.timeEntry.update).toHaveBeenCalledWith({ where: { id: 'te-1' }, data: { totalHours: 2.5, breakMinutes: 30 } })
    expect(prismaMock.timeEntryBreak.updateMany).toHaveBeenCalledWith({
      where: { id: 'b-1', endTime: null },
      data: { endTime: AHORA },
    })
  })

  it('si otro escritor CERRÓ la entrada entre la lectura y la escritura → 400 CHECADA_CAMBIO y no se guarda el actionId', async () => {
    prismaMock.timeEntry.findFirst.mockResolvedValue({ id: 'te-1', status: 'CLOCKED_IN', clockInTime: AHORA, notes: null } as any)
    prismaMock.timeEntry.updateMany.mockResolvedValue({ count: 0 })

    await expect(checar()).rejects.toMatchObject({ statusCode: 400, code: 'CHECADA_CAMBIO' })
    expect(prismaMock.kioskCoachAction.create).not.toHaveBeenCalled()
  })

  it('🔴 r1 #3: la limpieza de entradas vencidas se limita a ESTA sucursal', async () => {
    await checar()
    expect(cerrarOlvidadas).toHaveBeenCalledWith(prismaMock, STAFF, AHORA, 'KIOSCO', VENUE)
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
    expect(prismaMock.timeEntry.create).not.toHaveBeenCalled()
    expect(prismaMock.kioskCoachAction.create).toHaveBeenCalledWith({ data: expect.objectContaining({ result: out }) })
    expect(anotarCierres).toHaveBeenCalledWith([expect.objectContaining({ timeEntryId: 'te-ayer' })])
  })

  it('🔴 r1 #6 + r2 #6: la nota Y el asiento que lee el reporte se escriben DENTRO de la transacción de la checada', async () => {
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
    const asiento = {
      staffId: STAFF,
      venueId: VENUE,
      action: 'TIME_ENTRY_LATE_CLOCKOUT_NOT_USED',
      entity: 'TimeEntry',
      entityId: 'te-ayer',
      data: { origen: 'KIOSCO', salidaRecibida: AHORA.toISOString() },
    }
    const orden: string[] = []
    anotarNoUsada.mockImplementation(async () => (orden.push('nota'), { texto: 'x', bitacora: asiento }))
    prismaMock.activityLog.create.mockImplementation((async () => (orden.push('asiento'), {})) as any)
    prismaMock.kioskCoachAction.create.mockImplementation((async () => (orden.push('registro del actionId'), {})) as any)

    await checar()

    expect(anotarNoUsada).toHaveBeenCalledWith(prismaMock, { staffId: STAFF, venueId: VENUE, origen: 'KIOSCO', ahora: AHORA })
    // Con el cliente de la transacción (aquí, el mismo prismaMock que recibe la transacción), antes del registro del actionId.
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
      data: { ...asiento, organizationId: null, ipAddress: null, userAgent: null },
    })
    expect(orden).toEqual(['nota', 'asiento', 'registro del actionId'])
    // Nada de bitácora suelta después: un fallo ahí ya no deja el reporte sin la hora real.
    expect(logAction).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'TIME_ENTRY_LATE_CLOCKOUT_NOT_USED' }))
  })

  it('🔴 r2 #19: la entrada vencida sigue abierta tras el primer cierre (carrera con el POS) → reintenta y queda STALE_CLOSED', async () => {
    const ayer = new Date('2026-11-29T14:02:00.000Z')
    const vencida = { id: 'te-ayer', status: 'CLOCKED_IN', clockInTime: ayer, notes: null }
    cerrarOlvidadas.mockResolvedValueOnce([]).mockResolvedValueOnce([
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
    prismaMock.timeEntry.findFirst.mockResolvedValueOnce(vencida as any).mockResolvedValueOnce(null)

    const out = await checar()

    expect(cerrarOlvidadas).toHaveBeenCalledTimes(2)
    expect(out).toMatchObject({ result: 'STALE_CLOSED', staleStartedAt: ayer.toISOString() })
    // Nunca una salida normal con la hora de hoy.
    expect(prismaMock.timeEntry.updateMany).not.toHaveBeenCalled()
  })

  it('🔴 r2 #19: si el reintento tampoco la cierra → STALE_OPEN, nunca «Salida registrada» con horas de un turno vencido', async () => {
    const ayer = new Date('2026-11-29T14:02:00.000Z')
    prismaMock.timeEntry.findFirst.mockResolvedValue({ id: 'te-ayer', status: 'ON_BREAK', clockInTime: ayer, notes: null } as any)

    const out = await checar()

    expect(cerrarOlvidadas).toHaveBeenCalledTimes(2)
    expect(out).toEqual({ result: 'STALE_OPEN', firstName: 'Lucía', at: AHORA.toISOString(), staleStartedAt: ayer.toISOString() })
    expect(prismaMock.timeEntry.updateMany).not.toHaveBeenCalled()
    // r3 #26: el STALE_OPEN también se guarda para (actionId, persona); es la única escritura de esa transacción.
    expect(prismaMock.kioskCoachAction.create).toHaveBeenCalledWith({
      data: { actionId: ACTION, venueId: VENUE, staffId: STAFF, result: out },
    })
  })

  it('r2 #19: «vencida» usa el límite real con su horario (un nocturno con horario todavía es su turno → salida normal)', async () => {
    const anoche = new Date(AHORA.getTime() - 14 * 60 * MIN)
    prismaMock.timeEntry.findFirst.mockResolvedValue({ id: 'te-noche', status: 'CLOCKED_IN', clockInTime: anoche, notes: null } as any)
    limiteReal.mockResolvedValue({ limite: new Date(AHORA.getTime() + 60 * MIN), deSuHorario: null })

    await expect(checar()).resolves.toMatchObject({ result: 'CLOCKED_OUT' })
    expect(cerrarOlvidadas).toHaveBeenCalledTimes(1)
  })

  it('🔴 r1 #5: cierre automático APAGADO y entrada abierta de otro día → STALE_OPEN, sin escribir nada', async () => {
    const haceDosDias = new Date(AHORA.getTime() - 48 * 60 * MIN)
    prismaMock.venue.findUnique.mockResolvedValue({
      timezone: 'America/Mexico_City',
      settings: { salidaOlvidadaEnabled: false, salidaOlvidadaCorte: null, requireClockInPhoto: false, attendanceEnabled: true },
    } as any)
    prismaMock.timeEntry.findFirst.mockResolvedValue({ id: 'te-vieja', status: 'CLOCKED_IN', clockInTime: haceDosDias, notes: null } as any)

    const out = await checar()

    expect(out).toEqual({ result: 'STALE_OPEN', firstName: 'Lucía', at: AHORA.toISOString(), staleStartedAt: haceDosDias.toISOString() })
    expect(prismaMock.timeEntry.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.timeEntry.create).not.toHaveBeenCalled()
    expect(prismaMock.timeEntryBreak.updateMany).not.toHaveBeenCalled()
    // r3 #26: sólo se guarda el resultado.
    expect(prismaMock.kioskCoachAction.create).toHaveBeenCalledWith({
      data: { actionId: ACTION, venueId: VENUE, staffId: STAFF, result: out },
    })
  })

  it('🔴 r3 #26: el reenvío de un STALE_OPEN contesta STALE_OPEN (replayed), nunca vuelve a decidir con el turno que encuentre', async () => {
    const guardado = {
      result: 'STALE_OPEN',
      firstName: 'Lucía',
      at: '2026-11-30T14:59:00.000Z',
      staleStartedAt: '2026-11-28T14:00:00.000Z',
    }
    // Entre el toque y el reenvío, el gerente cerró el turno viejo y la coach abrió el de hoy en el POS.
    prismaMock.kioskCoachAction.findMany.mockResolvedValue([{ id: 'kca-1', staffId: STAFF, result: guardado }] as any)
    prismaMock.timeEntry.findFirst.mockResolvedValue({ id: 'te-hoy', status: 'CLOCKED_IN', clockInTime: AHORA, notes: null } as any)

    await expect(checar()).resolves.toEqual({ ...guardado, replayed: true })
    expect(prismaMock.timeEntry.updateMany).not.toHaveBeenCalled()
  })

  it('r3 #25: una respuesta NUEVA no lleva `replayed`', async () => {
    const out = await checar()
    expect(out).not.toHaveProperty('replayed')
    expect(prismaMock.kioskCoachAction.create.mock.calls[0][0].data.result).not.toHaveProperty('replayed')
  })

  it('cierre automático apagado pero la entrada es de HOY → salida normal', async () => {
    prismaMock.venue.findUnique.mockResolvedValue({
      timezone: 'America/Mexico_City',
      settings: { salidaOlvidadaEnabled: false, salidaOlvidadaCorte: null, requireClockInPhoto: false, attendanceEnabled: true },
    } as any)
    prismaMock.timeEntry.findFirst.mockResolvedValue({
      id: 'te-1',
      status: 'CLOCKED_IN',
      clockInTime: new Date(AHORA.getTime() - 3 * 60 * MIN),
      notes: null,
    } as any)

    await expect(checar()).resolves.toMatchObject({ result: 'CLOCKED_OUT' })
  })

  it('🔴 r1 #7: negocio que pide foto al checar → 409 PHOTO_REQUIRED al ENTRAR y también al SALIR, sin escribir', async () => {
    prismaMock.venue.findUnique.mockResolvedValue({
      timezone: 'America/Mexico_City',
      settings: { requireClockInPhoto: true, attendanceEnabled: true, salidaOlvidadaEnabled: true, salidaOlvidadaCorte: null },
    } as any)

    await expect(checar()).rejects.toMatchObject({ statusCode: 409, code: 'PHOTO_REQUIRED' })

    prismaMock.timeEntry.findFirst.mockResolvedValue({ id: 'te-1', status: 'CLOCKED_IN', clockInTime: AHORA, notes: null } as any)
    await expect(checar()).rejects.toMatchObject({ statusCode: 409, code: 'PHOTO_REQUIRED' })

    expect(prismaMock.timeEntry.create).not.toHaveBeenCalled()
    expect(prismaMock.timeEntry.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.kioskCoachAction.create).not.toHaveBeenCalled()
  })

  it('asistencia apagada → 403 ATTENDANCE_DISABLED al entrar (como el POS)', async () => {
    prismaMock.venue.findUnique.mockResolvedValue({
      timezone: 'America/Mexico_City',
      settings: { requireClockInPhoto: false, attendanceEnabled: false, salidaOlvidadaEnabled: true, salidaOlvidadaCorte: null },
    } as any)

    await expect(checar()).rejects.toMatchObject({ statusCode: 403, code: 'ATTENDANCE_DISABLED' })
    expect(prismaMock.timeEntry.create).not.toHaveBeenCalled()
  })
})
