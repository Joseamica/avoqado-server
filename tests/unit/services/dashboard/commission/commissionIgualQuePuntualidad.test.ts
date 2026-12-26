/**
 * La comisión se descuenta por la MISMA llegada que enseña Puntualidad (hz:47a60776:D4; founder, 26-dic: «B»). Aquí no se repite la
 * regla: se le pregunta al reporte de qué día es cada checada y si ese día llegó tarde, y se compara con lo que decide la comisión.
 */
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    venue: { findUnique: jest.fn() },
    staffVenue: { findFirst: jest.fn(), findMany: jest.fn() },
    timeEntry: { findMany: jest.fn() },
    overtimeApproval: { findMany: jest.fn().mockResolvedValue([]) },
  },
}))
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))

import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import { buildAttendanceGrid } from '@/services/dashboard/attendance.dashboard.service'
import { resolveAttendancePenaltyRate } from '@/services/dashboard/commission/commission-attendance'

const db = prisma as any
const TZ = 'America/Mexico_City'
const DIAS = ['2026-08-24', '2026-08-25', '2026-08-26', '2026-08-27'] // lunes a jueves
const hora = (dia: string, h: string) => new Date(`${dia}T${h}:00.000-06:00`)
const mas = (d: Date, horas: number) => new Date(d.getTime() + horas * 3_600_000)

interface Checada {
  staffId: string
  clockInTime: Date
  clockOutTime: Date | null
  totalHours: number
  validationStatus: string
  breakMinutes: number
  breaks: never[]
}

function preparar(turnos: { martes: string; miercoles: string }, checadas: Checada[]) {
  const de = (t: string) => (t ? { enabled: true, ranges: [{ open: t.slice(0, 5), close: t.slice(6) }] } : { enabled: false, ranges: [] })
  const persona = {
    id: 'sv-1',
    staffId: 'ana',
    role: 'WAITER',
    startDate: new Date('2026-01-01T12:00:00.000Z'),
    endDate: null,
    staff: { firstName: 'Ana', lastName: '', staffAssignments: [] },
    workSchedule: { weekly: { tuesday: de(turnos.martes), wednesday: de(turnos.miercoles) } },
    workScheduleExceptions: [],
  }
  db.venue.findUnique.mockResolvedValue({ timezone: TZ, settings: { attendanceEnabled: true, attendanceGraceMinutes: 10 } })
  db.staffVenue.findFirst.mockResolvedValue(persona)
  db.staffVenue.findMany.mockResolvedValue([persona])
  db.timeEntry.findMany.mockImplementation(async ({ where }: any) =>
    checadas.filter(c => c.clockInTime >= where.clockInTime.gte && c.clockInTime <= where.clockInTime.lte),
  )
}

const TURNOS_DE_AYER = ['22:00-06:00', '18:00-02:00', '21:00-13:00', '09:00-18:00', '']
const TURNOS_DE_HOY = ['14:00-22:00', '22:00-06:00', '09:00-18:00', '00:30-08:00', '']
const PRIMERA = [hora(DIAS[1], '09:40'), hora(DIAS[1], '21:50'), hora(DIAS[1], '22:40'), hora(DIAS[2], '00:20')]
const SEGUNDA = [hora(DIAS[2], '08:50'), hora(DIAS[2], '14:40'), hora(DIAS[2], '22:40')]

it('en 300 mezclas de turnos y checadas, la comisión se descuenta cuando Puntualidad dice «tarde», y sólo entonces', async () => {
  const difieren: string[] = []
  const difierenAdentro: string[] = []
  let comparadas = 0
  let castigadas = 0
  for (const martes of TURNOS_DE_AYER)
    for (const miercoles of TURNOS_DE_HOY)
      for (const primera of PRIMERA)
        for (const segunda of SEGUNDA) {
          const una = (clockInTime: Date, horas: number, totalHours: number): Checada => ({
            staffId: 'ana',
            clockInTime,
            clockOutTime: mas(clockInTime, horas),
            totalHours,
            validationStatus: 'PENDING',
            breakMinutes: 0,
            breaks: [],
          })
          // Horas de mentiras (1 y 100) para saber, sólo con el reporte, en qué día quedó cada una.
          const checadas = [una(primera, 7, 1), una(segunda, 5, 100)]
          preparar({ martes, miercoles }, checadas)
          const { cells } = await buildAttendanceGrid('v', DIAS[0], DIAS[3])
          const dias = await Promise.all(DIAS.map(d => buildAttendanceGrid('v', d, d)))
          for (const [i, c] of checadas.entries()) {
            const suDia = DIAS.find((_, k) => {
              const h = dias[k].workedTotalsByStaff.get('ana')?.totalHours ?? 0
              return i === 0 ? h % 100 === 1 : h >= 100
            })
            const celda = cells.find(x => x.date === suDia)
            for (const at of [mas(c.clockInTime, 0.5), mas(c.clockInTime, 4.5)]) {
              // Si su llegada fue DESPUÉS de esta venta (cubrió la mañana y entró tarde a su noche), todavía no había retardo.
              const tarde = celda?.status === 'LATE' && celda.clockInTime! <= at
              const cobrar = () =>
                resolveAttendancePenaltyRate({
                  config: { attendanceLinked: true, attendanceLatePenaltyRate: 0.25 },
                  staffId: 'ana',
                  venueId: 'v',
                  at,
                })
              const castigo = await cobrar()
              // Como pasa de verdad: al cobrar sigue adentro y nadie sabe a qué hora va a salir.
              preparar(
                { martes, miercoles },
                checadas.map(x => (x.clockOutTime! > at ? { ...x, clockOutTime: null } : x)),
              )
              const adentro = await cobrar()
              preparar({ martes, miercoles }, checadas)
              comparadas++
              if (castigo) castigadas++
              const cual = `${martes || 'nada'} | ${miercoles || 'nada'} · ${primera.toISOString()} y ${segunda.toISOString()} · venta ${at.toISOString()}: reporte ${suDia} ${celda?.status}, comisión ${castigo}`
              if ((castigo === 0.25) !== tarde) difieren.push(cual)
              if ((adentro === 0.25) !== tarde) difierenAdentro.push(cual)
            }
          }
        }
  expect(difieren.slice(0, 5)).toEqual([])
  // Lo que queda (`develop`: 195) es de quien puede acabar en uno u otro turno según a qué hora salga. Sólo puede bajar.
  expect(difierenAdentro.length).toBeLessThanOrEqual(29)
  expect(comparadas).toBe(1200)
  expect(castigadas).toBeGreaterThan(300) // que no pase por contestar siempre que no
  expect(logger.warn).not.toHaveBeenCalled() // ni por fallar abierta
})
