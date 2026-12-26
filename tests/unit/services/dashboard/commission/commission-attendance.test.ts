/**
 * Asistencia → comisiones (decisión del founder, 2026-08-26): una regla POR ESQUEMA, apagada
 * de fábrica, que castiga con un porcentaje la comisión del día en que la persona llegó TARDE.
 *
 * Principios que fija esta suite (dinero ⇒ prueba primero):
 * - Apagada ⇒ null SIN tocar la base: un esquema de hoy produce mañana exactamente lo mismo.
 * - Sólo castiga RETARDO fuera de tolerancia. Falta no genera ventas (no hay qué descontar);
 *   sin cuadrante, día libre o dentro de tolerancia ⇒ comisión completa.
 * - Venue con asistencia APAGADA ⇒ regla inerte (no puede haber "no stopper" más literal).
 * - FALLA ABIERTA: si evaluar la asistencia truena, la comisión se paga completa. El dinero
 *   nunca se cae por culpa del checador.
 */

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    venue: { findUnique: jest.fn() },
    staffVenue: { findFirst: jest.fn() },
    timeEntry: { findMany: jest.fn() },
  },
}))
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))

import prisma from '@/utils/prismaClient'
import { resolveAttendancePenaltyRate } from '@/services/dashboard/commission/commission-attendance'

const db = prisma as any
const TZ = 'America/Mexico_City' // UTC-6 en agosto
const weekly = { wednesday: { enabled: true, ranges: [{ open: '09:00', close: '18:00' }] } }
const ALTA = new Date('2026-01-01T12:00:00.000Z') // cuándo entró al equipo
const AT = new Date('2026-08-26T20:30:00.000Z') // mié 14:30 local

const base = { staffId: 'staff-1', venueId: 'venue-1', at: AT }
const linked = (rate: number | null = 0.25) => ({ attendanceLinked: true, attendanceLatePenaltyRate: rate })

function primeHappyPath(clockInIso: string | null, over: Record<string, unknown> = {}) {
  db.venue.findUnique.mockResolvedValue({
    timezone: TZ,
    settings: { attendanceEnabled: true, attendanceGraceMinutes: 10 },
    ...over,
  })
  db.staffVenue.findFirst.mockResolvedValue({ id: 'sv-1', startDate: ALTA, workSchedule: { weekly }, workScheduleExceptions: [] })
  db.timeEntry.findMany.mockResolvedValue(clockInIso ? [{ clockInTime: new Date(clockInIso) }] : [])
}

beforeEach(() => jest.clearAllMocks())

describe('resolveAttendancePenaltyRate', () => {
  it('regla APAGADA → null y CERO consultas (el default de hoy no cambia para nadie)', async () => {
    const r = await resolveAttendancePenaltyRate({ config: { attendanceLinked: false, attendanceLatePenaltyRate: 0.25 }, ...base })
    expect(r).toBeNull()
    expect(db.venue.findUnique).not.toHaveBeenCalled()
  })

  it('prendida sin porcentaje (o 0) → null sin consultas: no hay castigo que aplicar', async () => {
    expect(await resolveAttendancePenaltyRate({ config: linked(null), ...base })).toBeNull()
    expect(await resolveAttendancePenaltyRate({ config: linked(0), ...base })).toBeNull()
    expect(db.venue.findUnique).not.toHaveBeenCalled()
  })

  it('llegó TARDE fuera de tolerancia (09:25, gracia 10) → devuelve el porcentaje del esquema', async () => {
    primeHappyPath('2026-08-26T15:25:00.000Z') // mié 09:25 local
    expect(await resolveAttendancePenaltyRate({ config: linked(0.25), ...base })).toBe(0.25)
  })

  it('a tiempo (08:55) y dentro de tolerancia (09:08) → null', async () => {
    primeHappyPath('2026-08-26T14:55:00.000Z')
    expect(await resolveAttendancePenaltyRate({ config: linked(), ...base })).toBeNull()
    primeHappyPath('2026-08-26T15:08:00.000Z')
    expect(await resolveAttendancePenaltyRate({ config: linked(), ...base })).toBeNull()
  })

  it('sin cuadrante → null: nadie está obligado a llenar horarios para cobrar comisiones', async () => {
    primeHappyPath('2026-08-26T15:25:00.000Z')
    db.staffVenue.findFirst.mockResolvedValue({ id: 'sv-1', startDate: ALTA, workSchedule: null, workScheduleExceptions: [] })
    expect(await resolveAttendancePenaltyRate({ config: linked(), ...base })).toBeNull()
  })

  it('día libre (excepción OFF) → null aunque haya checado tarde', async () => {
    primeHappyPath('2026-08-26T15:25:00.000Z')
    db.staffVenue.findFirst.mockResolvedValue({
      id: 'sv-1',
      startDate: ALTA,
      workSchedule: { weekly },
      workScheduleExceptions: [{ startDate: '2026-08-26', endDate: '2026-08-26', kind: 'OFF', startTime: null, endTime: null }],
    })
    expect(await resolveAttendancePenaltyRate({ config: linked(), ...base })).toBeNull()
  })

  it('sin checada del día (falta) → null: una falta no genera ventas, no hay qué descontar', async () => {
    primeHappyPath(null)
    expect(await resolveAttendancePenaltyRate({ config: linked(), ...base })).toBeNull()
  })

  it('venue con asistencia APAGADA → null y no se consulta ni el cuadrante ni la checada', async () => {
    db.venue.findUnique.mockResolvedValue({ timezone: TZ, settings: { attendanceEnabled: false, attendanceGraceMinutes: 10 } })
    expect(await resolveAttendancePenaltyRate({ config: linked(), ...base })).toBeNull()
    expect(db.staffVenue.findFirst).not.toHaveBeenCalled()
    expect(db.timeEntry.findMany).not.toHaveBeenCalled()
  })

  it('FALLA ABIERTA: si la base truena, null y sin excepción — la comisión se paga completa', async () => {
    db.venue.findUnique.mockRejectedValue(new Error('boom'))
    await expect(resolveAttendancePenaltyRate({ config: linked(), ...base })).resolves.toBeNull()
  })

  it('la checada RECHAZADA por el gerente no cuenta: el filtro excluye REJECTED', async () => {
    primeHappyPath('2026-08-26T15:25:00.000Z')
    await resolveAttendancePenaltyRate({ config: linked(), ...base })
    const where = db.timeEntry.findMany.mock.calls[0][0].where
    expect(JSON.stringify(where)).toMatch(/REJECTED/)
  })

  it('acepta el Decimal de Prisma como porcentaje', async () => {
    primeHappyPath('2026-08-26T15:25:00.000Z')
    const decimalish = { toString: () => '0.5000' }
    expect(
      await resolveAttendancePenaltyRate({ config: { attendanceLinked: true, attendanceLatePenaltyRate: decimalish as any }, ...base }),
    ).toBe(0.5)
  })
})

describe('applyAttendancePenalty (puro)', () => {
  const { applyAttendancePenalty } = jest.requireActual('@/services/dashboard/commission/commission-attendance')
  it('recorta y redondea a centavos', () => {
    expect(applyAttendancePenalty(100, 0.25)).toBe(75)
    expect(applyAttendancePenalty(10.01, 0.5)).toBe(5.01)
    expect(applyAttendancePenalty(33.33, 0.1)).toBe(30)
  })
  it('sin castigo devuelve el monto intacto', () => {
    expect(applyAttendancePenalty(100, null)).toBe(100)
    expect(applyAttendancePenalty(100, 0)).toBe(100)
  })
})

// ─── Turno NOCTURNO: misma atribución que el reporte de asistencia (Codex 27-ago: divergían) ───
describe('turno nocturno (22:00–06:00) — la venta de madrugada pertenece al turno de AYER', () => {
  const nightWeekly = { wednesday: { enabled: true, ranges: [{ open: '22:00', close: '06:00' }] } }
  const SALE_THU_0100 = new Date('2026-08-27T07:00:00.000Z') // jue 01:00 local
  function primeNight(entries: string[]) {
    db.venue.findUnique.mockResolvedValue({ timezone: TZ, settings: { attendanceEnabled: true, attendanceGraceMinutes: 10 } })
    db.staffVenue.findFirst.mockResolvedValue({
      id: 'sv-1',
      startDate: ALTA,
      workSchedule: { weekly: nightWeekly },
      workScheduleExceptions: [],
    })
    db.timeEntry.findMany.mockResolvedValue(entries.map(iso => ({ clockInTime: new Date(iso) })))
  }
  it('🔴 checó el miércoles 22:25 (25 min tarde) y vendió el jueves 01:00 → se castiga contra el turno del MIÉRCOLES', async () => {
    primeNight(['2026-08-27T04:25:00.000Z']) // mié 22:25 local
    expect(await resolveAttendancePenaltyRate({ config: linked(0.25), ...base, at: SALE_THU_0100 })).toBe(0.25)
  })
  it('checó el miércoles 21:55 → a tiempo → null', async () => {
    primeNight(['2026-08-27T03:55:00.000Z'])
    expect(await resolveAttendancePenaltyRate({ config: linked(0.25), ...base, at: SALE_THU_0100 })).toBeNull()
  })
  it('🔴 sin checada de la tarde, cuenta la de la MADRUGADA siguiente antes de la salida (jue 00:05 = 2h05 tarde)', async () => {
    primeNight(['2026-08-27T06:05:00.000Z']) // jue 00:05 local
    expect(await resolveAttendancePenaltyRate({ config: linked(0.25), ...base, at: SALE_THU_0100 })).toBe(0.25)
  })
})

// ─── Turnos ROTATIVOS (fase 1 "como Sesame"): la asignación PUBLICADA manda si el venue los prendió ───
describe('turno rotativo asignado', () => {
  function primeRotating(enabled: boolean, clockInIso: string, status = 'PUBLISHED') {
    db.venue.findUnique.mockResolvedValue({
      timezone: TZ,
      settings: { attendanceEnabled: true, attendanceGraceMinutes: 10, rotatingShiftsEnabled: enabled },
    })
    db.staffVenue.findFirst.mockResolvedValue({
      id: 'sv-1',
      startDate: ALTA,
      workSchedule: { weekly },
      workScheduleExceptions: [],
      workShiftAssignments: enabled ? [{ date: '2026-08-26', startTime: '11:00', endTime: '19:00', status }] : undefined,
    })
    db.timeEntry.findMany.mockResolvedValue([{ clockInTime: new Date(clockInIso) }])
  }
  it('🔴 con turnos prendidos, "Cierre 11–19" gana a la jornada fija 09–18: checar 09:25 NO es retardo', async () => {
    primeRotating(true, '2026-08-26T15:25:00.000Z') // 09:25 local
    expect(await resolveAttendancePenaltyRate({ config: linked(0.25), ...base })).toBeNull()
  })
  it('… y checar 11:25 SÍ lo es', async () => {
    primeRotating(true, '2026-08-26T17:25:00.000Z') // 11:25 local
    expect(await resolveAttendancePenaltyRate({ config: linked(0.25), ...base })).toBe(0.25)
  })
  it('🔴 con el interruptor APAGADO la asignación se ignora y manda la jornada fija (09:25 = retardo)', async () => {
    primeRotating(false, '2026-08-26T15:25:00.000Z')
    expect(await resolveAttendancePenaltyRate({ config: linked(0.25), ...base })).toBe(0.25)
    // y ni siquiera se piden las asignaciones
    expect(db.staffVenue.findFirst.mock.calls[0][0].select.workShiftAssignments).toBeFalsy()
  })
})

// ─── La madrugada de ANOCHE no es la llegada de HOY: misma regla que el reporte (hz:47a60776:D4) ───
describe('trabajó anoche hasta las 06:00 y hoy entra a las 09:00', () => {
  const dosTurnos = {
    tuesday: { enabled: true, ranges: [{ open: '22:00', close: '06:00' }] },
    wednesday: { enabled: true, ranges: [{ open: '09:00', close: '18:00' }] },
  }
  function prime(entries: string[], semana: Record<string, unknown> = dosTurnos) {
    primeHappyPath(null)
    db.staffVenue.findFirst.mockResolvedValue({ id: 'sv-1', startDate: ALTA, workSchedule: { weekly: semana }, workScheduleExceptions: [] })
    db.timeEntry.findMany.mockResolvedValue(entries.map(iso => ({ clockInTime: new Date(iso) })))
  }
  it('🔴 checó 00:30 (turno de anoche) y 09:40 (hoy) → hoy llegó TARDE, aunque su primera checada del día sea la de las 00:30', async () => {
    prime(['2026-08-26T06:30:00.000Z', '2026-08-26T15:40:00.000Z'])
    expect(await resolveAttendancePenaltyRate({ config: linked(0.25), ...base })).toBe(0.25)
  })
  it('checó 00:30 y 08:55 → a tiempo → null', async () => {
    prime(['2026-08-26T06:30:00.000Z', '2026-08-26T14:55:00.000Z'])
    expect(await resolveAttendancePenaltyRate({ config: linked(0.25), ...base })).toBeNull()
  })
  it('🔴 r1 #3: entró al equipo HOY 00:10: el turno de anoche no era suyo, su llegada es la de las 00:30 → null', async () => {
    prime(['2026-08-26T06:30:00.000Z', '2026-08-26T15:40:00.000Z'])
    db.staffVenue.findFirst.mockResolvedValue({
      id: 'sv-1',
      startDate: new Date('2026-08-26T06:10:00.000Z'),
      workSchedule: { weekly: dosTurnos },
      workScheduleExceptions: [],
    })
    expect(await resolveAttendancePenaltyRate({ config: linked(0.25), ...base })).toBeNull()
  })
  it('sin turno anoche, quien abre a las 05:30 llegó temprano y no se castiga', async () => {
    prime(['2026-08-26T11:30:00.000Z', '2026-08-26T15:40:00.000Z'], { wednesday: dosTurnos.wednesday })
    expect(await resolveAttendancePenaltyRate({ config: linked(0.25), ...base })).toBeNull()
  })
})

// ─── La venta es de la jornada que estaba abierta al cobrar, y su llegada es la de Puntualidad (founder, 26-dic: «B») ───
describe('la venta es de la jornada que estaba abierta al cobrar', () => {
  const lun = (hora: string) => new Date(`2026-08-24T${hora}:00.000-06:00`)
  const mar = (hora: string) => new Date(`2026-08-25T${hora}:00.000-06:00`)
  const mie = (hora: string) => new Date(`2026-08-26T${hora}:00.000-06:00`)
  const de = (open: string, close: string) => ({ enabled: true, ranges: [{ open, close }] })
  type Checada = [Date, Date | null]
  const castigo = (semana: Record<string, unknown>, checadas: Checada[], at: Date, corte: string | null = null) => {
    db.venue.findUnique.mockResolvedValue({
      timezone: TZ,
      settings: { attendanceEnabled: true, attendanceGraceMinutes: 10, salidaOlvidadaCorte: corte },
    })
    db.staffVenue.findFirst.mockResolvedValue({ id: 'sv-1', startDate: ALTA, workSchedule: { weekly: semana }, workScheduleExceptions: [] })
    db.timeEntry.findMany.mockImplementation(async ({ where }: any) =>
      checadas
        .map(([clockInTime, clockOutTime]) => ({ clockInTime, clockOutTime }))
        .filter(c => c.clockInTime >= where.clockInTime.gte && c.clockInTime <= where.clockInTime.lte),
    )
    return resolveAttendancePenaltyRate({ config: linked(0.25), ...base, at })
  }
  const normal = { tuesday: de('22:00', '06:00'), wednesday: de('14:00', '22:00') }

  it('🔴 llegó tarde a su noche y se quedó hasta las 06:40: la venta de las 05:50 y la de las 06:10 se castigan igual', async () => {
    for (const sale of [null, mie('06:40')])
      for (const venta of ['01:00', '05:50', '06:10']) expect(await castigo(normal, [[mar('22:40'), sale]], mie(venta))).toBe(0.25)
  })
  it('🔴 llegó 00:30 a la noche de ayer y 14:40 a la de hoy: hoy se castiga (la madrugada no lo tapa)', async () => {
    const checadas: Checada[] = [
      [mie('00:30'), mie('06:00')],
      [mie('14:40'), null],
    ]
    expect(await castigo(normal, checadas, mie('15:00'))).toBe(0.25)
    expect(await castigo(normal, [checadas[0], [mie('13:55'), null]], mie('15:00'))).toBeNull()
  })
  it('🔴 r3 #2: sigue adentro después de que empieza el turno de hoy: su jornada no ha terminado', async () => {
    const semana = { tuesday: de('18:00', '10:00'), wednesday: de('07:00', '15:00') }
    for (const sale of [null, mie('10:00')])
      for (const venta of ['06:35', '07:05', '09:50']) expect(await castigo(semana, [[mar('18:40'), sale]], mie(venta))).toBe(0.25)
  })
  it('🔴 r3 #2: pasada la hora de corte de la sucursal su salida ya cuenta como olvidada, corra o no el cierre', async () => {
    const semana = { tuesday: de('16:00', '23:00') }
    expect(await castigo(semana, [[mar('16:40'), null]], mie('00:04'), '00:05')).toBe(0.25)
    expect(await castigo(semana, [[mar('16:40'), null]], mie('00:06'), '00:05')).toBeNull()
  })
  // Una checada abierta se corrige sola al salir; la comisión ya quedó. Sólo cambia lo de antes cuando ya es seguro (r4).
  it('🔴 r4 #1: entró 25 min antes a su turno de hoy, con el de anoche acabando: ninguna venta de hoy paga el retardo de ayer', async () => {
    const pegados = { tuesday: de('22:00', '06:00'), wednesday: de('06:15', '14:00') }
    for (const sale of [null, mie('14:00')])
      for (const venta of ['06:01', '06:16', '06:25', '06:26', '10:00'])
        expect(
          await castigo(
            pegados,
            [
              [mar('22:40'), mie('04:00')],
              [mie('05:50'), sale],
            ],
            mie(venta),
          ),
        ).toBeNull()
  })
  it('🔴 r4 #2: salió por error y volvió a entrar: la venta sigue siendo de su jornada, a la que llegó tarde', async () => {
    const pegados = { tuesday: de('15:00', '23:00'), wednesday: de('00:30', '08:00') }
    const checadas = (sale: Date | null): Checada[] => [
      [mar('15:40'), mar('23:05')],
      [new Date(mar('23:05').getTime() + 30_000), sale],
    ]
    for (const sale of [null, mar('23:45')]) expect(await castigo(pegados, checadas(sale), mar('23:15'))).toBe(0.25)
  })
  it('antes de 12 h una salida no puede ser olvidada: el cobro no consulta su límite', async () => {
    for (const [corte, veces] of [
      [null, 1],
      ['05:00', 2],
    ] as const) {
      db.staffVenue.findFirst.mockClear()
      expect(await castigo(normal, [[mar('22:40'), null]], mie('02:00'), corte)).toBe(0.25)
      expect(db.staffVenue.findFirst).toHaveBeenCalledTimes(veces)
    }
  })
  it('🔴 r3 #3: dos turnos encimados: la venta de madrugada es del de anoche; y si ya no puede cambiar, del que más cubrió', async () => {
    const encimados = { tuesday: de('22:00', '06:00'), wednesday: de('05:00', '13:00') }
    for (const sale of [null, mie('05:50')])
      expect(
        await castigo(
          encimados,
          [
            [mar('22:40'), mie('04:00')],
            [mie('04:50'), sale],
          ],
          mie('05:01'),
        ),
      ).toBe(0.25)
    const seguidos = { tuesday: de('23:45', '00:15'), wednesday: de('00:40', '08:00') }
    for (const sale of [null, mie('08:00')]) expect(await castigo(seguidos, [[mie('00:10'), sale]], mie('07:00'))).toBeNull()
  })
  it('🔴 r3 #10: una entrada posterior a la venta no decide su comisión', async () => {
    const semana = { tuesday: de('19:00', '01:00'), wednesday: de('09:00', '18:00') }
    const checadas: Checada[] = [
      [mie('00:10'), mie('01:00')],
      [new Date(mie('09:20').getTime() + 500), null],
    ]
    expect(await castigo(semana, checadas, mie('09:20'))).toBeNull()
    expect(await castigo(semana, checadas, mie('09:21'))).toBe(0.25)
  })
  it('🔴 a las 12:05 volvió a acabar el turno de ayer: no es la llegada al de hoy, al que entró 22:40 (tarde)', async () => {
    const semana = { tuesday: de('21:00', '13:00'), wednesday: de('22:00', '06:00') }
    const checadas: Checada[] = [
      [mar('21:00'), mie('07:00')],
      [mie('12:05'), mie('13:00')],
      [mie('22:40'), null],
    ]
    expect(await castigo(semana, checadas, mie('23:30'))).toBe(0.25)
  })
  it('la salida que olvidó marcar ayer, o antier, no castiga la venta de hoy', async () => {
    const semana = { monday: de('09:00', '18:00'), tuesday: de('09:00', '18:00'), wednesday: de('09:00', '18:00') }
    for (const entro of [mar('09:40'), lun('09:40')]) expect(await castigo(semana, [[entro, null]], mie('11:00'))).toBeNull()
  })
  it('sin checada abierta, la venta de madrugada sigue siendo del turno de anoche y las demás, del de hoy', async () => {
    const checadas: Checada[] = [[mar('22:40'), mie('04:00')]]
    expect(await castigo(normal, checadas, mie('05:30'))).toBe(0.25)
    expect(await castigo(normal, checadas, mie('06:05'))).toBeNull()
  })
})
