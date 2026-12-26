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

import { Settings } from 'luxon'

import prisma from '@/utils/prismaClient'
import { buildAttendanceGrid, diaDeLaChecada, turnoReal } from '@/services/dashboard/attendance.dashboard.service'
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

const LIBRE = { start: null, end: null, isDayOff: true }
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
  salioDelEquipo?: Date
  zona?: string
}

function montar({
  weekly = descanso,
  checadas,
  excepciones = [],
  asignaciones,
  entroAlEquipo,
  salioDelEquipo,
  zona = 'America/Mexico_City',
}: Escena) {
  db.venue.findUnique.mockResolvedValue({
    timezone: zona,
    settings: { attendanceGraceMinutes: 10, rotatingShiftsEnabled: !!asignaciones },
  })
  db.staffVenue.findMany.mockImplementation(async ({ where, select }: any) => {
    if (salioDelEquipo && salioDelEquipo < where.OR[1].endDate.gte) return []
    const ex = select.workScheduleExceptions.where
    const as = select.workShiftAssignments?.where
    return [
      {
        id: 'sv-1',
        staffId: 'staff-1',
        role: 'WAITER',
        startDate: entroAlEquipo ?? new Date('2026-01-01T00:00:00Z'),
        endDate: salioDelEquipo ?? null,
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

// Codex r1 (26-dic): casos en los que una checada no salía en ningún periodo o cambiaba de día.
describe('cada checada cuenta exactamente una vez', () => {
  it('🔴 r1 #6: trabaja de noche y ese día cubrió también la mañana: las dos jornadas cuentan', async () => {
    montar({
      weekly: { ...descanso, saturday: noche },
      checadas: [checada(mx(SAB, '08:00'), mx(SAB, '11:30')), checada(mx(SAB, '22:00'), mx(DOM, '06:00'))],
    })
    expect(await nomina(SAB, SAB)).toEqual({ horas: 11.5, dias: 1 })
    expect((await celda(SAB)).clockInTime).toEqual(mx(SAB, '22:00')) // la llegada que se juzga sigue siendo la de la noche
    expect(await nomina(DOM, DOM)).toEqual({ horas: 0, dias: 0 })
  })

  it('🔴 r1 #6: entró al equipo el sábado 00:10, checó dos veces en el mismo minuto y su turno es a las 22:00: sus horas cuentan', async () => {
    montar({
      weekly: { ...descanso, friday: noche, saturday: noche },
      entroAlEquipo: mx(SAB, '00:10'),
      checadas: [checada(mx(SAB, '00:30:01'), mx(SAB, '00:30:20')), checada(mx(SAB, '00:30:40'), mx(SAB, '06:00'))],
    })
    expect((await nomina(SAB, SAB)).horas).toBeCloseTo(5.5, 1)
    expect((await nomina(VIE, SAB)).horas).toBeCloseTo(5.5, 1)
  })

  it('🔴 r1 #1: la noche en que el reloj salta de 00:00 a 01:00 (Santiago) no borra el último día del rango', async () => {
    const scl = (iso: string) => new Date(iso)
    montar({
      zona: 'America/Santiago',
      weekly: { ...descanso, monday: noche },
      checadas: [checada(scl('2026-09-08T00:30:00-03:00'), scl('2026-09-08T06:30:00-03:00'))],
    })
    expect((await buildAttendanceGrid(V, '2026-09-05', '2026-09-07')).cells.map(c => c.date).sort()).toEqual([
      '2026-09-05',
      '2026-09-06',
      '2026-09-07',
    ])
    expect(await nomina('2026-09-05', '2026-09-07')).toEqual({ horas: 6, dias: 1 })
    expect(await nomina('2026-09-08', '2026-09-08')).toEqual({ horas: 0, dias: 0 })
  })

  it('🔴 r1 #7: el regreso después del cambio de horario (Tijuana, 02:00→03:00) cuenta, una sola vez', async () => {
    const tij = (iso: string) => new Date(iso)
    montar({
      zona: 'America/Tijuana',
      weekly: { ...descanso, saturday: turno('22:00', '02:30'), sunday: noche },
      checadas: [
        checada(tij('2026-03-07T22:00:00-08:00'), tij('2026-03-08T01:50:00-08:00')),
        checada(tij('2026-03-08T03:05:00-07:00'), tij('2026-03-08T04:00:00-07:00')),
      ],
    })
    const [sab, dom, los2] = [
      await nomina('2026-03-07', '2026-03-07'),
      await nomina('2026-03-08', '2026-03-08'),
      await nomina('2026-03-07', '2026-03-08'),
    ]
    expect(los2.horas).toBe(4.75)
    expect(Number((sab.horas + dom.horas).toFixed(2))).toBe(4.75)
  })

  it('🔴 r1 #2: llegó 00:20 a su turno de 23:30–01:00 y volvió para el de 02:15: la de las 00:20 es del viernes', async () => {
    montar({
      weekly: { ...descanso, friday: turno('23:30', '01:00'), saturday: turno('02:15', '10:00') },
      checadas: [checada(mx(SAB, '00:20'), mx(SAB, '01:15')), checada(mx(SAB, '02:55'), mx(SAB, '10:00'))],
    })
    const vie = await celda(VIE, VIE, SAB)
    expect(vie).toMatchObject({ status: 'LATE', overtimeMinutes: 15 })
    expect(await celda(SAB, VIE, SAB)).toMatchObject({ status: 'LATE', lateMinutes: 40, clockInTime: mx(SAB, '02:55') })
    expect(await celda(SAB)).toMatchObject({ status: 'LATE', lateMinutes: 40 })
  })

  it('el orden de dos cambios de horario del mismo día no depende de Postgres (r1 #8)', async () => {
    montar({ checadas: [] })
    await nomina(VIE, VIE)
    expect(db.staffVenue.findMany.mock.calls[0][0].select.workScheduleExceptions.orderBy).toEqual([
      { startDate: 'asc' },
      { createdAt: 'asc' },
      { id: 'asc' },
    ])
  })

  /** Cada pareja de turnos viernes–sábado con tres checadas repartidas; la de [a] es larga y puede cubrir los dos turnos. */
  function* mezclas() {
    const turnos = [off, turno('09:00', '18:00'), turno('05:00', '13:00'), noche, turno('18:00', '02:00'), turno('21:00', '13:00')]
    const horas = ['00:20', '02:30', '04:10', '05:40', '08:00', '12:05', '17:00', '21:50']
    const de = (dia: string, h: string, min: number) => checada(mx(dia, h), new Date(mx(dia, h).getTime() + min * 60_000))
    for (const vie of turnos)
      for (const sab of turnos)
        for (const [i, a] of horas.entries()) {
          const [b, c] = [horas[(i + 3) % horas.length], horas[(i + 5) % horas.length]]
          const checadas = [de(VIE, b, 45), de(SAB, a, 400), de(SAB, c, 45)].sort((x, y) => +x.clockInTime - +y.clockInTime)
          yield { vie, sab, dom: turnos[i % turnos.length], a, b, c, checadas }
        }
  }

  it('con cualquier mezcla de turnos y checadas, los días sueltos suman lo mismo que el rango y que las checadas', async () => {
    for (const { checadas, ...caso } of mezclas()) {
      montar({ weekly: { ...descanso, friday: caso.vie, saturday: caso.sab, sunday: caso.dom }, checadas })
      const total = (await nomina('2026-08-20', DOM)).horas
      const sueltos = await Promise.all(['2026-08-20', VIE, SAB, DOM].map(d => nomina(d, d)))
      const suma = Number(sueltos.reduce((s, d) => s + d.horas, 0).toFixed(2))
      expect({ ...caso, total, suma }).toEqual({ ...caso, total: 8.17, suma: 8.17 })
    }
  })
})

// Codex r2 (26-dic): con la hora de entrada no se puede saber. Dos jornadas que entran 00:55 son de turnos distintos según a qué
// hora salen. La checada es del turno que MÁS cubrió, entera (founder, 26-dic: «a»).
describe('la checada es del turno que más cubrió', () => {
  const seguidos = { ...descanso, friday: turno('23:30', '01:00'), saturday: turno('02:15', '10:00') }

  it('🔴 r2 #1: turno del viernes 23:45–00:15 y del sábado 00:40–08:00; se adelanta a las 00:10: la jornada es del sábado', async () => {
    const weekly = { ...descanso, friday: turno('23:45', '00:15'), saturday: turno('00:40', '08:00') }
    montar({ weekly, checadas: [checada(mx(VIE, '23:45'), mx(SAB, '00:05')), checada(mx(SAB, '00:10'), mx(SAB, '08:00'))] })
    expect(await celda(VIE, VIE, SAB)).toMatchObject({ status: 'ON_TIME', overtimeMinutes: 0 })
    expect(await celda(SAB, VIE, SAB)).toMatchObject({ status: 'ON_TIME', overtimeMinutes: 0, clockInTime: mx(SAB, '00:10') })
    expect(await nomina(VIE, SAB)).toEqual({ horas: 8.16, dias: 2 })

    // Sale 08:15: los 15 minutos extra son del sábado, como los autorizó el gerente antes del cambio.
    montar({ weekly, checadas: [checada(mx(VIE, '23:45'), mx(SAB, '00:05')), checada(mx(SAB, '00:10'), mx(SAB, '08:15'))] })
    expect((await celda(VIE)).overtimeMinutes).toBe(0)
    expect((await celda(SAB)).overtimeMinutes).toBe(15)
  })

  it('🔴 r2 #2: llegó 00:55 a su turno de 23:30–01:00, salió 01:15 y volvió 02:55 para el de 02:15: la primera es del viernes', async () => {
    montar({ weekly: seguidos, checadas: [checada(mx(SAB, '00:55'), mx(SAB, '01:15')), checada(mx(SAB, '02:55'), mx(SAB, '10:00'))] })
    expect(await celda(VIE, VIE, SAB)).toMatchObject({ status: 'LATE', lateMinutes: 85, overtimeMinutes: 15 })
    expect(await celda(SAB, VIE, SAB)).toMatchObject({ status: 'LATE', lateMinutes: 40 })
  })

  it('🔴 r2 #2: lo mismo con 22:00–06:00 y 07:00–15:00, si entra 05:05 y sale 06:10', async () => {
    montar({
      weekly: { ...descanso, friday: noche, saturday: turno('07:00', '15:00') },
      checadas: [checada(mx(SAB, '05:05'), mx(SAB, '06:10')), checada(mx(SAB, '07:40'), mx(SAB, '15:00'))],
    })
    expect(await celda(VIE)).toMatchObject({ status: 'LATE', overtimeMinutes: 10 })
    expect(await celda(SAB)).toMatchObject({ status: 'LATE', lateMinutes: 40 })
  })

  it('la misma entrada de las 00:55, si se queda hasta las 10:00, es del sábado', async () => {
    montar({ weekly: seguidos, checadas: [checada(mx(SAB, '00:55'), mx(SAB, '10:00'))] })
    expect((await celda(VIE)).status).toBe('ABSENT')
    expect(await celda(SAB)).toMatchObject({ status: 'ON_TIME', overtimeMinutes: 0 })
  })

  it('🔴 r2 #6: cubrió la mañana (08:00–12:00) y faltó a su noche: 4 horas, 1 día trabajado y su falta', async () => {
    montar({ weekly: { ...descanso, saturday: noche }, checadas: [checada(mx(SAB, '08:00'), mx(SAB, '12:00'))] })
    const { rows } = await getPayrollSummary(V, SAB, SAB)
    expect(rows[0]).toMatchObject({ hoursWorked: 4, workedDays: 1, absentDays: 1 })
  })

  it('🔴 r2 #3: la noche en que se repite la medianoche (La Habana) no borra las horas del segundo día', async () => {
    montar({
      zona: 'America/Havana',
      weekly: { ...descanso, saturday: turno('22:00', '00:45'), sunday: turno('01:30', '08:00') },
      checadas: [checada(new Date('2026-11-01T00:30:00-04:00'), new Date('2026-11-01T08:30:00-05:00'))],
    })
    const [sab, dom, los2] = [
      await nomina('2026-10-31', '2026-10-31'),
      await nomina('2026-11-01', '2026-11-01'),
      await nomina('2026-10-31', '2026-11-01'),
    ]
    expect([sab.horas, dom.horas, los2.horas]).toEqual([0, 9, 9])
    // Lo que se enseña en el rango es lo que se firma con el día solo.
    const enElRango = await celda('2026-11-01', '2026-10-31', '2026-11-01')
    expect(enElRango.overtimeMinutes).toBe(30)
    expect(await celda('2026-11-01')).toEqual(enElRango)
  })

  it('🔴 r2 #7: lo que quedó fechado después de su baja no se le suma al último día', async () => {
    montar({
      weekly: { ...descanso, friday: noche, saturday: turno('05:00', '13:00') },
      salioDelEquipo: mx(VIE, '23:40'),
      checadas: [checada(mx(VIE, '22:00'), mx(VIE, '23:30')), checada(mx(SAB, '00:00:30'), mx(SAB, '00:01:30'))],
    })
    expect(await nomina(VIE, SAB)).toEqual({ horas: 1.5, dias: 1 })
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

// Codex r3 (26-dic): la regla sólo comparaba el turno de ayer con el de hoy, y con la hora escrita en vez de los minutos reales.
describe('la checada se compara con el turno de ayer, el de hoy y el de mañana, en minutos reales', () => {
  it('🔴 r3 #5: entra el viernes 23:55 y cubre el turno del sábado 00:30–08:00: es del sábado, sin 465 min extra falsos', async () => {
    montar({
      weekly: { ...descanso, friday: turno('23:00', '00:15'), saturday: turno('00:30', '08:00') },
      checadas: [checada(mx(VIE, '23:55'), mx(SAB, '08:00'))],
    })
    expect(await celda(SAB)).toMatchObject({ status: 'ON_TIME', overtimeMinutes: 0, clockInTime: mx(VIE, '23:55') })
    expect(await celda(VIE)).toMatchObject({ status: 'ABSENT', overtimeMinutes: 0 })
    expect([(await nomina(VIE, VIE)).horas, (await nomina(SAB, SAB)).horas, (await nomina(VIE, SAB)).horas]).toEqual([0, 8.08, 8.08])
  })

  it('r3 #5: y si el viernes descansaba, sus horas salen el sábado, no «8 horas en su descanso y una falta»', async () => {
    montar({
      weekly: { ...descanso, saturday: turno('00:30', '08:00') },
      checadas: [checada(mx(VIE, '23:55'), mx(SAB, '08:00'))],
    })
    expect((await celda(SAB)).status).toBe('ON_TIME')
    expect((await nomina(VIE, VIE)).horas).toBe(0)
  })

  it('un regreso suelto que no cubrió ningún turno se queda en el día en que se marcó', async () => {
    montar({
      weekly: { ...descanso, friday: turno('09:00', '18:00'), saturday: turno('00:30', '08:00') },
      checadas: [checada(mx(VIE, '09:00'), mx(VIE, '18:00')), checada(mx(VIE, '22:45'), mx(VIE, '23:20'))],
    })
    expect(await celda(VIE)).toMatchObject({ status: 'ON_TIME', overtimeMinutes: 35 })
    expect((await nomina(SAB, SAB)).horas).toBe(0)
  })

  it('🔴 r3 #6: turnos de 24 h (06:00–06:00) y entra el sábado 03:30: cubrió el sábado, así que ésa es su llegada', async () => {
    const dia = turno('06:00', '06:00')
    montar({ weekly: { ...descanso, friday: dia, saturday: dia }, checadas: [checada(mx(SAB, '03:30'), mx(SAB, '13:00'))] })
    const { rows } = await getPayrollSummary(V, VIE, SAB)
    expect(rows[0]).toMatchObject({ hoursWorked: 9.5, workedDays: 1, absentDays: 1 })
    expect((await celda(SAB)).status).toBe('ON_TIME')
  })

  it('🔴 r3 #6: turno del sábado 14:00–00:15 y entra 11:55: no es falta, y sus 30 min extra se pueden autorizar', async () => {
    montar({
      weekly: { ...descanso, friday: turno('21:00', '12:00'), saturday: turno('14:00', '00:15') },
      checadas: [checada(mx(SAB, '11:55'), mx(DOM, '00:45'))],
    })
    expect(await celda(SAB)).toMatchObject({ status: 'ON_TIME', overtimeMinutes: 30 })
    expect((await celda(VIE)).status).toBe('ABSENT')
  })

  it('🔴 r3 #4: con horario partido y noche el mismo día, cuentan los tramos reales y no «05:30–06:00»', async () => {
    const partido = {
      enabled: true,
      ranges: [
        { open: '05:30', close: '09:00' },
        { open: '22:00', close: '06:00' },
      ],
    }
    montar({
      weekly: { ...descanso, friday: turno('22:00', '05:30'), saturday: partido },
      checadas: [
        checada(mx(VIE, '22:40'), mx(SAB, '02:00')),
        checada(mx(SAB, '04:50'), mx(SAB, '09:00')),
        checada(mx(SAB, '22:00'), mx(DOM, '06:00')),
      ],
    })
    expect(await celda(SAB, VIE, SAB)).toMatchObject({ status: 'ON_TIME', lateMinutes: 0, clockInTime: mx(SAB, '04:50') })
    expect((await celda(VIE)).overtimeMinutes).toBe(0)
    expect((await nomina(VIE, SAB)).horas).toBe(15.5)
  })

  it('🔴 r4 #3: con horario partido que termina de madrugada, la extra empieza al acabar el ÚLTIMO tramo', async () => {
    const partido = {
      enabled: true,
      ranges: [
        { open: '00:30', close: '08:00' },
        { open: '20:00', close: '01:00' },
      ],
    }
    const deMadrugada = checada(mx(VIE, '23:55'), mx(SAB, '08:00'))
    montar({ weekly: { ...descanso, saturday: partido }, checadas: [deMadrugada] })
    expect((await celda(SAB)).overtimeMinutes).toBe(0)
    montar({ weekly: { ...descanso, saturday: partido }, checadas: [deMadrugada, checada(mx(SAB, '20:00'), mx(DOM, '02:00'))] })
    expect((await celda(SAB)).overtimeMinutes).toBe(60)
  })

  it('🔴 r5 #3: si al quitar un tramo cambian los minutos extra, cambia la firma: nada queda negado sin que alguien lo revise', async () => {
    const checadas = [checada(mx(SAB, '00:30'), mx(SAB, '04:00')), checada(mx(SAB, '20:00'), mx(DOM, '05:00'))]
    const con = async (ranges: Array<{ open: string; close: string }>) => {
      montar({ weekly: { ...descanso, saturday: { enabled: true, ranges } }, checadas })
      return celda(SAB)
    }
    const antes = await con([
      { open: '00:30', close: '04:00' },
      { open: '20:00', close: '04:00' },
    ])
    const despues = await con([{ open: '00:30', close: '04:00' }])
    expect([antes.overtimeMinutes, despues.overtimeMinutes]).toEqual([60, 540])
    expect(antes.overtimeFingerprint).not.toBe(despues.overtimeFingerprint)
  })

  it('una noche partida (22:00–02:00 y 03:00–06:00) sigue saliendo a las 06:00 del día siguiente', async () => {
    const ranges = [
      { open: '22:00', close: '02:00' },
      { open: '03:00', close: '06:00' },
    ]
    montar({ weekly: { ...descanso, saturday: { enabled: true, ranges } }, checadas: [checada(mx(SAB, '22:00'), mx(DOM, '07:00'))] })
    expect((await celda(SAB)).overtimeMinutes).toBe(60)
  })

  it('🔴 r3 #9: Tijuana, turno 22:00–02:30 la noche en que las 02:30 no existen: el regreso de las 03:05 es de anoche, con sus 30 min', async () => {
    montar({
      zona: 'America/Tijuana',
      weekly: { ...descanso, saturday: turno('22:00', '02:30'), sunday: noche },
      checadas: [
        checada(new Date('2026-03-07T22:00:00-08:00'), new Date('2026-03-08T01:50:00-08:00')),
        checada(new Date('2026-03-08T03:05:00-07:00'), new Date('2026-03-08T04:00:00-07:00')),
      ],
    })
    expect((await nomina('2026-03-07', '2026-03-07')).horas).toBe(4.75)
    expect((await celda('2026-03-07')).overtimeMinutes).toBe(30)
  })

  it('🔴 r3 #7: La Habana: la misma checada es del mismo día se consulte en diciembre o en junio', async () => {
    montar({
      zona: 'America/Havana',
      weekly: { ...descanso, saturday: turno('22:00', '00:45'), sunday: turno('00:50', '08:00') },
      checadas: [checada(new Date('2026-11-01T00:30:00-04:00'), new Date('2026-11-01T01:00:00-05:00'))],
    })
    const antes = Settings.now
    try {
      const consultas = []
      for (const mes of ['2026-12-15T12:00:00Z', '2027-06-15T12:00:00Z']) {
        Settings.now = () => Date.parse(mes)
        Settings.resetCaches()
        consultas.push([(await nomina('2026-10-31', '2026-10-31')).horas, (await nomina('2026-11-01', '2026-11-01')).horas])
      }
      expect(consultas[0]).toEqual(consultas[1])
    } finally {
      Settings.now = antes
      Settings.resetCaches()
    }
  })

  it('🔴 r4 #4: La Habana: ni el día ni la extra autorizable cambian según el mes en que se consulta', async () => {
    montar({
      zona: 'America/Havana',
      weekly: { ...descanso, saturday: turno('22:00', '00:00'), sunday: turno('00:05', '00:55') },
      checadas: [checada(new Date('2026-10-31T23:00:00-04:00'), new Date('2026-11-01T01:00:00-05:00'))],
    })
    const antes = Settings.now
    try {
      for (const mes of ['2027-06-15T12:00:00Z', '2027-12-15T12:00:00Z', '2028-06-15T12:00:00Z']) {
        Settings.now = () => Date.parse(mes)
        Settings.resetCaches()
        expect([mes, (await celda('2026-10-31')).overtimeMinutes]).toEqual([mes, 120])
      }
    } finally {
      Settings.now = antes
      Settings.resetCaches()
    }
  })

  it('🔴 r3 #8: La Habana: la baja en la primera medianoche no esconde lo que trabajó ese día', async () => {
    montar({
      zona: 'America/Havana',
      salioDelEquipo: new Date('2026-11-01T00:50:00-04:00'),
      checadas: [checada(new Date('2026-11-01T00:10:00-04:00'), new Date('2026-11-01T00:40:00-04:00'))],
    })
    expect((await nomina('2026-11-01', '2026-11-01')).horas).toBe(0.5)
    expect((await nomina('2026-10-31', '2026-11-01')).horas).toBe(0.5)
  })
})

describe('diaDeLaChecada (la regla que comparten el reporte y la nómina)', () => {
  const de = (start: string, end: string) => ({ start, end, isDayOff: false })
  const regla = (entra: string, sale: Date | null, ayer: any, hoy: any) =>
    diaDeLaChecada({ clockInTime: mx(SAB, entra), clockOutTime: sale, localDate: SAB, localTime: entra }, dia =>
      turnoReal(dia, dia === VIE ? ayer : dia === SAB ? hoy : LIBRE, 'America/Mexico_City'),
    ) === VIE

  // Todavía no marca su salida: nadie sabe cuánto va a cubrir, y decide la entrada más cercana. Es provisional.
  it.each([
    ['ayer de noche, hoy LIBRE, antes de su salida', '05:59', de('22:00', '06:00'), LIBRE, true],
    ['justo a la hora de salida ya no', '06:00', de('22:00', '06:00'), LIBRE, false],
    ['ayer de día', '00:30', de('09:00', '18:00'), LIBRE, false],
    ['ayer libre', '00:30', LIBRE, LIBRE, false],
    ['hoy abre a las 05:00: desde las 03:00 es de hoy', '03:00', de('22:00', '06:00'), de('05:00', '13:00'), false],
    ['hoy abre a las 05:00: 02:59 sigue siendo de anoche', '02:59', de('22:00', '06:00'), de('05:00', '13:00'), true],
    ['más cerca de su entrada de anoche que de la de hoy', '00:20', de('23:30', '01:00'), de('02:15', '10:00'), true],
    ['el turno de hoy ya empezó: es de hoy', '05:40', de('22:00', '06:00'), de('05:00', '13:00'), false],
  ])('sin salida · %s', (_caso, hora, ayer, hoy, esperado) => {
    expect(regla(hora as string, null, ayer, hoy)).toBe(esperado)
  })

  it.each([
    ['cubrió más del de hoy', '04:50', mx(SAB, '13:00'), de('22:00', '06:00'), de('05:00', '13:00'), false],
    ['cubrió más del de anoche y se quedó un rato', '00:30', mx(SAB, '07:30'), de('22:00', '06:00'), de('07:00', '15:00'), true],
    ['hoy también es de noche: volvió a acabar el de ayer', '12:05', mx(SAB, '13:00'), de('21:00', '13:00'), de('22:00', '06:00'), true],
    ['turnos de 24 h seguidos: sigue el de ayer', '12:00', mx(SAB, '18:00'), de('18:00', '18:00'), de('18:00', '18:00'), true],
    ['empate exacto: el que empezó primero', '05:10', mx(SAB, '05:50'), de('22:00', '06:00'), de('05:00', '13:00'), true],
  ])('con salida · %s', (_caso, hora, sale, ayer, hoy, esperado) => {
    expect(regla(hora as string, sale as Date, ayer, hoy)).toBe(esperado)
  })
})
