/**
 * Una checada sale en UN solo periodo, y dos entradas en el mismo minuto no pierden la segunda (hz:47a60776:D4).
 *
 * 1. El turno del viernes 22:00–06:00 al que se llegó el sábado 00:30 es del viernes (founder, 26-ago). Pedir «sólo el
 *    sábado» no sabía del turno del viernes y volvía a contar esas horas: quien pagaba por quincena las pagaba dos veces.
 * 2. Entrada 09:00:01, Salida 09:00:20 (se equivocó de botón) y Entrada otra vez 09:00:40: el día se comparaba por minuto y
 *    la segunda, que es la jornada entera, no contaba.
 *
 * A diferencia de los demás archivos de la rejilla, aquí el mock SÍ respeta las fechas del `where`: sin eso, pedir un
 * periodo u otro devuelve lo mismo y estas pruebas pasarían con el defecto adentro.
 */

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    venue: { findUnique: jest.fn() },
    staffVenue: { findMany: jest.fn() },
    timeEntry: { findMany: jest.fn() },
    overtimeApproval: { findMany: jest.fn() },
  },
}))
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))

import prisma from '@/utils/prismaClient'
import { buildAttendanceGrid, esDelTurnoDeAnoche } from '@/services/dashboard/attendance.dashboard.service'
import { getPayrollSummary } from '@/services/dashboard/attendancePayroll.service'

const db = prisma as any
const V = 'venue-1'
const VIE = '2026-08-21'
const SAB = '2026-08-22'
const DOM = '2026-08-23'

const off = { enabled: false, ranges: [] }
const turno = (open: string, close: string) => ({ enabled: true, ranges: [{ open, close }] })
const noche = turno('22:00', '06:00')
const descanso = { monday: off, tuesday: off, wednesday: off, thursday: off, friday: off, saturday: off, sunday: off }

/** Hora del NEGOCIO (México, UTC−6 en agosto). */
const mx = (dia: string, hora: string) => new Date(`${dia}T${hora.length === 5 ? `${hora}:00` : hora}.000-06:00`)

const checada = (entra: Date, sale: Date | null) => ({
  staffId: 'staff-1',
  clockInTime: entra,
  clockOutTime: sale,
  validationStatus: 'PENDING',
  totalHours: sale ? Number(((sale.getTime() - entra.getTime()) / 3_600_000).toFixed(2)) : 0,
  breakMinutes: 0,
  breaks: [],
})

interface Escena {
  weekly?: Record<string, unknown>
  checadas: ReturnType<typeof checada>[]
  excepciones?: Array<{ startDate: string; endDate: string; kind: string; startTime: string | null; endTime: string | null; type: null }>
  asignaciones?: Array<{ date: string; startTime: string; endTime: string; status: string }>
  entroAlEquipo?: Date
}

function montar({ weekly = descanso, checadas, excepciones = [], asignaciones, entroAlEquipo }: Escena) {
  db.venue.findUnique.mockResolvedValue({
    timezone: 'America/Mexico_City',
    settings: { attendanceGraceMinutes: 10, rotatingShiftsEnabled: !!asignaciones },
  })
  db.staffVenue.findMany.mockImplementation(async ({ select }: any) => {
    const ex = select.workScheduleExceptions.where
    const as = select.workShiftAssignments?.where
    return [
      {
        id: 'sv-1',
        staffId: 'staff-1',
        role: 'WAITER',
        startDate: entroAlEquipo ?? new Date('2026-01-01T00:00:00Z'),
        endDate: null,
        staff: { firstName: 'Ana', lastName: 'Martínez' },
        workSchedule: { weekly },
        workScheduleExceptions: excepciones.filter(e => e.startDate <= ex.startDate.lte && e.endDate >= ex.endDate.gte),
        workShiftAssignments: as ? asignaciones!.filter(a => a.date >= as.date.gte && a.date <= as.date.lte) : undefined,
      },
    ]
  })
  db.timeEntry.findMany.mockImplementation(async ({ where }: any) =>
    checadas.filter(c => c.clockInTime >= where.clockInTime.gte && c.clockInTime <= where.clockInTime.lte),
  )
  db.overtimeApproval.findMany.mockResolvedValue([])
}

const nomina = async (desde: string, hasta: string) => {
  const { rows } = await getPayrollSummary(V, desde, hasta)
  return { horas: rows[0]?.hoursWorked ?? 0, dias: rows[0]?.workedDays ?? 0 }
}
const celda = async (dia: string, desde = dia, hasta = dia) => (await buildAttendanceGrid(V, desde, hasta)).cells.find(c => c.date === dia)!

beforeEach(() => jest.clearAllMocks())

describe('una checada de madrugada sale en un solo periodo', () => {
  it('🔴 turno del viernes al que llegó el sábado 00:30: el periodo que empieza el sábado NO lo vuelve a pagar', async () => {
    montar({ weekly: { ...descanso, friday: noche }, checadas: [checada(mx(SAB, '00:30'), mx(SAB, '06:00'))] })

    expect(await nomina(VIE, VIE)).toEqual({ horas: 5.5, dias: 1 })
    expect(await nomina(SAB, DOM)).toEqual({ horas: 0, dias: 0 })
    expect(await nomina(VIE, DOM)).toEqual({ horas: 5.5, dias: 1 })
  })

  it('🔴 lo mismo si regresó de madrugada a seguir el turno (salió 02:00, volvió 02:30)', async () => {
    montar({
      weekly: { ...descanso, friday: noche },
      checadas: [checada(mx(VIE, '22:00'), mx(SAB, '02:00')), checada(mx(SAB, '02:30'), mx(SAB, '06:00'))],
    })

    expect(await nomina(VIE, VIE)).toEqual({ horas: 7.5, dias: 1 })
    expect(await nomina(SAB, SAB)).toEqual({ horas: 0, dias: 0 })
  })

  it('🔴 el sábado trabaja de 09:00 a 18:00: su llegada es la de las 09:40 (tarde), no la de las 00:30', async () => {
    montar({
      weekly: { ...descanso, friday: noche, saturday: turno('09:00', '18:00') },
      checadas: [checada(mx(SAB, '00:30'), mx(SAB, '06:00')), checada(mx(SAB, '09:40'), mx(SAB, '19:00'))],
    })

    const solo = await celda(SAB)
    expect(solo.clockInTime).toEqual(mx(SAB, '09:40'))
    expect(solo.status).toBe('LATE')
    // Lo que se autoriza (un solo día) y lo que se enseña (el rango) son la misma jornada: misma huella.
    const enElRango = await celda(SAB, VIE, SAB)
    expect(solo).toEqual(enElRango)
  })

  it('🔴 con el turno rotativo publicado del viernes, igual', async () => {
    montar({
      asignaciones: [{ date: VIE, startTime: '22:00', endTime: '06:00', status: 'PUBLISHED' }],
      checadas: [checada(mx(SAB, '00:30'), mx(SAB, '06:00'))],
    })
    expect(await nomina(SAB, SAB)).toEqual({ horas: 0, dias: 0 })
  })

  it('🔴 y con un cambio de horario sólo del viernes (excepción), igual', async () => {
    montar({
      excepciones: [{ startDate: VIE, endDate: VIE, kind: 'HOURS', startTime: '22:00', endTime: '06:00', type: null }],
      checadas: [checada(mx(SAB, '00:30'), mx(SAB, '06:00'))],
    })
    expect(await nomina(SAB, SAB)).toEqual({ horas: 0, dias: 0 })
  })

  it('🔴 una semana de noches, día por día, suma lo mismo que la semana completa', async () => {
    const dias = ['2026-08-17', '2026-08-18', '2026-08-19', '2026-08-20', VIE, SAB, DOM, '2026-08-24']
    // Unas noches llega puntual y otras después de medianoche; una falta y una la parte en dos.
    const checadas = [
      checada(mx(dias[0], '21:50'), mx(dias[1], '06:00')),
      checada(mx(dias[2], '00:40'), mx(dias[2], '06:10')),
      checada(mx(dias[4], '01:00'), mx(dias[4], '03:00')),
      checada(mx(dias[4], '03:20'), mx(dias[4], '07:00')),
      checada(mx(dias[4], '22:05'), mx(dias[5], '06:00')),
      checada(mx(dias[6], '00:05'), mx(dias[6], '06:00')),
      checada(mx(dias[6], '22:00'), mx(dias[7], '06:00')),
    ]
    montar({
      weekly: { monday: noche, tuesday: noche, wednesday: noche, thursday: noche, friday: noche, saturday: noche, sunday: noche },
      checadas,
    })

    const semana = await nomina(dias[0], dias[6])
    const sueltos = await Promise.all(dias.slice(0, 7).map(d => nomina(d, d)))
    expect(Number(sueltos.reduce((s, d) => s + d.horas, 0).toFixed(2))).toBe(semana.horas)
    expect(sueltos.reduce((s, d) => s + d.dias, 0)).toBe(semana.dias)
    expect(semana.horas).toBe(Number(checadas.reduce((s, c) => s + c.totalHours, 0).toFixed(2)))
  })

  it('no se pierde: si ayer NO tenía turno de noche, la madrugada es del día en que checó', async () => {
    montar({ checadas: [checada(mx(SAB, '00:30'), mx(SAB, '06:00'))] })
    expect(await nomina(VIE, VIE)).toEqual({ horas: 0, dias: 0 })
    expect(await nomina(SAB, SAB)).toEqual({ horas: 5.5, dias: 1 })
  })

  it('no se pierde: si entró al equipo el sábado, el viernes no se la queda nadie y cuenta el sábado', async () => {
    montar({
      weekly: { ...descanso, friday: noche },
      entroAlEquipo: mx(SAB, '00:10'),
      checadas: [checada(mx(SAB, '00:30'), mx(SAB, '06:00'))],
    })
    expect(await nomina(SAB, SAB)).toEqual({ horas: 5.5, dias: 1 })
    expect(await nomina(VIE, SAB)).toEqual({ horas: 5.5, dias: 1 })
  })

  it('🔴 faltó a la noche del viernes y abrió el sábado a las 05:00: esa checada es del sábado, se pida como se pida', async () => {
    montar({
      weekly: { ...descanso, friday: noche, saturday: turno('05:00', '13:00') },
      checadas: [checada(mx(SAB, '05:00'), mx(SAB, '13:00'))],
    })
    for (const [desde, hasta] of [
      [SAB, SAB],
      [VIE, SAB],
    ]) {
      const c = await celda(SAB, desde, hasta)
      expect(c.status).toBe('ON_TIME')
      expect(c.clockInTime).toEqual(mx(SAB, '05:00'))
    }
    expect(await nomina(VIE, VIE)).toEqual({ horas: 0, dias: 0 })
  })
})

describe('dos entradas en el mismo minuto', () => {
  it('🔴 09:00:01–09:00:20 y 09:00:40–19:00 → la jornada termina a las 19:00 con su hora extra', async () => {
    montar({
      weekly: { ...descanso, friday: turno('09:00', '18:00') },
      checadas: [checada(mx(VIE, '09:00:01'), mx(VIE, '09:00:20')), checada(mx(VIE, '09:00:40'), mx(VIE, '19:00'))],
    })

    const c = await celda(VIE)
    expect(c.clockInTime).toEqual(mx(VIE, '09:00:01'))
    expect(c.clockOutTime).toEqual(mx(VIE, '19:00'))
    expect(c.overtimeMinutes).toBe(60)
    expect(await nomina(VIE, VIE)).toEqual({ horas: 10, dias: 1 }) // 0.01 h del toque equivocado + 9.99 h
  })
})

describe('esDelTurnoDeAnoche (la regla que comparten el reporte, la nómina y las comisiones)', () => {
  const libre = { start: null, end: null, isDayOff: true }
  const de = (start: string, end: string) => ({ start, end, isDayOff: false })
  it.each([
    ['ayer de noche, hoy libre, antes de su salida', '05:59', de('22:00', '06:00'), libre, true],
    ['justo a la hora de salida ya no', '06:00', de('22:00', '06:00'), libre, false],
    ['ayer de día', '00:30', de('09:00', '18:00'), libre, false],
    ['ayer libre', '00:30', libre, libre, false],
    ['hoy abre a las 05:00: desde las 03:00 es de hoy', '03:00', de('22:00', '06:00'), de('05:00', '13:00'), false],
    ['hoy abre a las 05:00: 02:59 sigue siendo de anoche', '02:59', de('22:00', '06:00'), de('05:00', '13:00'), true],
  ])('%s', (_caso, hora, ayer, hoy, esperado) => {
    expect(esDelTurnoDeAnoche(hora as string, ayer as any, hoy as any)).toBe(esperado)
  })
})
