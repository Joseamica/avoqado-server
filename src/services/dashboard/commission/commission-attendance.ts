import { Prisma } from '@prisma/client'
import { DateTime } from 'luxon'

import logger from '../../../config/logger'
import prisma from '../../../utils/prismaClient'
import { HORAS_MINIMAS, limiteYSalidaDeSuHorario } from '../../shared/salidaOlvidada'
import { diaDeLaChecada, DOS_HORAS_MS, llegadaDe, selectDeSusTurnos, turnosDeLaPersona } from '../attendance.dashboard.service'
import { evaluateAttendance } from '../attendanceEvaluator'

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
        settings: {
          select: { attendanceEnabled: true, attendanceGraceMinutes: true, rotatingShiftsEnabled: true, salidaOlvidadaCorte: true },
        },
      },
    })
    if (!venue) return null
    // Venue con el checador apagado: la regla es inerte, sin consultar nada más.
    if (venue.settings?.attendanceEnabled === false) return null

    const timezone = venue.timezone || 'America/Mexico_City'
    const graceMinutes = venue.settings?.attendanceGraceMinutes ?? 10
    const rotativos = venue.settings?.rotatingShiftsEnabled === true
    const day = DateTime.fromJSDate(at).setZone(timezone)
    const dia = (n: number) => day.plus({ days: n }).toISODate()!
    const membership = await db.staffVenue.findFirst({
      where: { staffId, venueId },
      select: selectDeSusTurnos(dia(-3), dia(1), rotativos),
    })
    if (!membership) return null
    const { turnoDe } = turnosDeLaPersona(membership, timezone)

    // Sólo lo que había al cobrar: una entrada posterior a la venta no decide su comisión.
    const entries = await db.timeEntry.findMany({
      where: {
        venueId,
        staffId,
        clockInTime: { gte: day.minus({ days: 2 }).toJSDate(), lte: at },
        validationStatus: { not: 'REJECTED' },
      },
      orderBy: { clockInTime: 'asc' },
      select: { clockInTime: true, clockOutTime: true },
    })
    const checadas = entries.map(e => {
      const local = DateTime.fromJSDate(e.clockInTime).setZone(timezone)
      return { ...e, localDate: local.toISODate()!, localTime: local.toFormat('HH:mm') }
    })
    // 🔴 La llegada que se juzga es la de Puntualidad: el mismo reparto, no una copia (founder, 26-dic: «B»; antes divergían).
    // De qué día es la venta: la madrugada, del turno de anoche hasta su salida; lo demás, de hoy. Pero si la persona estaba
    // adentro, manda SU jornada en cuanto ya es seguro de qué turno es, salga a la hora que salga: la comisión no se recalcula, y
    // antes de eso dos personas con las mismas checadas pueden acabar en turnos distintos (r3 #3 y r4 #1).
    const cobro = at.getTime()
    let scheduleDate = cobro < (turnoDe(dia(-1)).tramos.at(-1)?.[1] ?? 0) ? dia(-1) : dia(0)
    const ultima = checadas.at(-1)
    const corte = venue.settings?.salidaOlvidadaCorte
    // Una salida olvidada deja de contar en su límite, corra o no el cierre. Sin hora de corte propia, nunca antes de 12 h.
    const abierta =
      !!ultima &&
      (ultima.clockOutTime
        ? at < ultima.clockOutTime
        : (!corte && cobro - ultima.clockInTime.getTime() < HORAS_MINIMAS * 3_600_000) ||
          at <
            (await limiteYSalidaDeSuHorario(db, { staffId, venueId, clockInTime: ultima.clockInTime, timezone, rotativos, corte })).limite)
    if (abierta) {
      // Lo que cubre de cada turno sólo cambia de ritmo donde un tramo empieza o acaba: si en todos ésos el día es el mismo, ya no
      // puede ser otro. Cuentan los turnos en curso, los que ya pasaron y los que empiezan en dos horas.
      const cambios = [-1, 0, 1].flatMap(n => turnoDe(dia(n)).tramos).filter(([empieza]) => empieza - cobro <= DOS_HORAS_MS)
      const salidas = ultima.clockOutTime
        ? [ultima.clockOutTime]
        : [at, ...cambios.flat().flatMap(ms => (ms > cobro ? [new Date(ms)] : []))]
      const posibles = new Set(salidas.map(clockOutTime => diaDeLaChecada({ ...ultima, clockOutTime }, turnoDe)))
      if (posibles.size === 1) [scheduleDate] = posibles
    }
    const turno = turnoDe(scheduleDate)
    const { expected } = turno
    const entry = llegadaDe(
      checadas.filter(e => (abierta && e === ultima) || diaDeLaChecada(e, turnoDe) === scheduleDate),
      scheduleDate,
      turno,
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
