import { Prisma } from '@prisma/client'
import { DateTime } from 'luxon'

import logger from '../../../config/logger'
import prisma from '../../../utils/prismaClient'
import { limiteDelTurno } from '../../shared/salidaOlvidada'
import { esDelTurnoDeAnoche, llegadaDe } from '../attendance.dashboard.service'
import { evaluateAttendance } from '../attendanceEvaluator'
import { resolveExpectedDay, type WeeklyWorkSchedule, type WorkScheduleException } from '../workSchedule.service'

/**
 * Asistencia → comisiones (decisión del founder, 2026-08-26).
 *
 * Una regla POR ESQUEMA (`CommissionConfig.attendanceLinked`), apagada de fábrica: prendida,
 * la comisión de un día en que la persona llegó TARDE (fuera de la tolerancia del venue) se
 * recorta en `attendanceLatePenaltyRate` (0.25 = pierde el 25% de ese día).
 *
 * Lo que la regla NO hace, a propósito:
 * - No castiga la FALTA: un día sin venir no genera ventas, no hay comisión que descontar.
 *   (Mercado: no hay referente directo en POS — Square/Toast no ligan comisión con asistencia;
 *   el patrón general es "puntos de asistencia" hacia nómina, con el principio de que llegar
 *   tarde debe costar menos que no llegar. Divergencia consciente y conservadora.)
 * - No juzga sin cuadrante, en día libre ni con la asistencia del venue apagada: nadie está
 *   obligado a usar el checador para cobrar comisiones ("no stopper", regla del founder).
 * - 🔴 FALLA ABIERTA: cualquier error evaluando asistencia ⇒ comisión COMPLETA + warn. El
 *   camino del dinero nunca se cae por culpa del checador.
 */

interface AttendanceRuleConfig {
  attendanceLinked: boolean
  attendanceLatePenaltyRate: number | { toString(): string } | null
}

export interface ResolvePenaltyParams {
  config: AttendanceRuleConfig
  staffId: string
  venueId: string
  /** Instante del pago: define QUÉ día (calendario del venue) se juzga. */
  at: Date
}

/** Recorta `net` en `rate` (0–1) y redondea a centavos. null/0 = intacto. */
export function applyAttendancePenalty(net: number, rate: number | null): number {
  if (!rate || rate <= 0) return net
  return Math.round(net * (1 - rate) * 100) / 100
}

/**
 * Porcentaje de castigo que aplica a la comisión de este pago, o null si no aplica ninguno.
 * Sólo devuelve un valor cuando el día del pago quedó como LATE fuera de tolerancia.
 */
export async function resolveAttendancePenaltyRate(
  params: ResolvePenaltyParams,
  db: Prisma.TransactionClient = prisma,
): Promise<number | null> {
  const { config, staffId, venueId, at } = params
  if (!config.attendanceLinked) return null
  const rate = Number(config.attendanceLatePenaltyRate ?? 0)
  if (!Number.isFinite(rate) || rate <= 0) return null

  try {
    const venue = await db.venue.findUnique({
      where: { id: venueId },
      select: {
        timezone: true,
        settings: { select: { attendanceEnabled: true, attendanceGraceMinutes: true, rotatingShiftsEnabled: true } },
      },
    })
    if (!venue) return null
    // Venue con el checador apagado: la regla es inerte, sin consultar nada más.
    if (venue.settings?.attendanceEnabled === false) return null

    const timezone = venue.timezone || 'America/Mexico_City'
    const graceMinutes = venue.settings?.attendanceGraceMinutes ?? 10
    const day = DateTime.fromJSDate(at).setZone(timezone)
    const dateIso = day.toISODate()!

    const rotating = (venue.settings as any)?.rotatingShiftsEnabled === true
    const prevIso = day.minus({ days: 1 }).toISODate()!
    // Un día antes: la madrugada de ayer puede ser del turno de anteayer.
    const anteayerIso = day.minus({ days: 2 }).toISODate()!
    const nextIso = day.plus({ days: 1 }).toISODate()!
    const membership = await db.staffVenue.findFirst({
      where: { staffId, venueId },
      select: {
        startDate: true,
        workSchedule: { select: { weekly: true } },
        workScheduleExceptions: {
          where: { startDate: { lte: nextIso }, endDate: { gte: anteayerIso } },
          orderBy: [{ startDate: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
          select: { startDate: true, endDate: true, kind: true, startTime: true, endTime: true },
        },
        ...(rotating
          ? {
              workShiftAssignments: {
                where: { date: { in: [anteayerIso, prevIso, dateIso, nextIso] }, status: 'PUBLISHED' },
                select: { date: true, startTime: true, endTime: true, status: true },
              },
            }
          : {}),
      },
    })
    if (!membership) return null
    const weekly = (membership.workSchedule?.weekly as unknown as WeeklyWorkSchedule) ?? null
    const exceptions = membership.workScheduleExceptions as unknown as WorkScheduleException[]
    const assignments = ((membership as any).workShiftAssignments ?? []) as Array<{
      date: string
      startTime: string
      endTime: string
      status: string
    }>
    // Antes de entrar al equipo no tenía turno, como en el reporte: si no, la madrugada de su primer día se iba al de ayer.
    const joinedIso = DateTime.fromJSDate(membership.startDate).setZone(timezone).toISODate()!
    const expectedFor = (iso: string) =>
      iso < joinedIso
        ? { start: null, end: null, isDayOff: false }
        : resolveExpectedDay(weekly, exceptions, iso, assignments.find(a => a.date === iso) ?? null)

    // 🔴 El mismo reparto que el reporte y la nómina: cada checada es de UN día (`esDelTurnoDeAnoche`) y la llegada que se juzga
    // sale de las de ese día (`llegadaDe`). Antes se repetía aquí y divergía (Codex 27-ago y 26-dic).
    const entries = await db.timeEntry.findMany({
      where: {
        venueId,
        staffId,
        clockInTime: { gte: day.minus({ days: 2 }).toJSDate(), lte: day.plus({ days: 2 }).toJSDate() },
        validationStatus: { not: 'REJECTED' },
      },
      orderBy: { clockInTime: 'asc' },
      select: { clockInTime: true, clockOutTime: true },
    })
    const checadas = entries.map(e => {
      const local = DateTime.fromJSDate(e.clockInTime).setZone(timezone)
      const checada = { ...e, localDate: local.toISODate()!, localTime: local.toFormat('HH:mm') }
      const vispera = local.minus({ days: 1 }).toISODate()!
      const deAnoche = esDelTurnoDeAnoche(checada, expectedFor(vispera), expectedFor(checada.localDate), timezone)
      return { ...checada, dia: deAnoche ? vispera : checada.localDate }
    })

    // La venta es de la jornada que estaba ABIERTA al cobrar: así todas las de una misma jornada se tratan igual. Sin salida
    // marcada cuenta hasta donde el sistema la da por olvidada. Si ninguna estaba abierta, del turno que cubría esa hora: el
    // nocturno de ayer hasta su salida o hasta que empiece el de hoy; si no, el de hoy.
    const abierta = checadas.filter(e => e.clockInTime <= at && at < (e.clockOutTime ?? limiteDelTurno(e.clockInTime, timezone))).pop()
    const ayer = expectedFor(prevIso)
    const hoy = expectedFor(dateIso)
    const localTime = day.toFormat('HH:mm')
    const ayerSigue = !!ayer.start && !!ayer.end && ayer.end <= ayer.start && localTime < ayer.end
    const yaEmpezoElDeHoy = !!hoy.start && localTime >= hoy.start
    const scheduleDate = abierta?.dia ?? (ayerSigue && !yaEmpezoElDeHoy ? prevIso : dateIso)
    const expected = expectedFor(scheduleDate)
    if (expected.isDayOff || !expected.start || !expected.end) return null
    const entry = llegadaDe(
      checadas.filter(e => e.dia === scheduleDate),
      scheduleDate,
      expected,
    )
    if (!entry) return null
    const evaluation = evaluateAttendance({
      expectedStart: expected.start,
      expectedEnd: expected.end,
      timezone,
      graceMinutes,
      clockInTime: entry.clockInTime,
      scheduleDate,
    })
    return evaluation.status === 'LATE' ? rate : null
  } catch (error) {
    logger.warn('asistencia→comisiones: no se pudo evaluar el día; la comisión se paga completa (falla abierta)', {
      staffId,
      venueId,
      error: error instanceof Error ? error.message : String(error),
    })
    return null
  }
}
