/**
 * Botón «Coach» del kiosco (D3, 30-nov-2026; diseño r4 y contrato §1 de `docs/audit/2026-11-30-kiosco-lo-que-falto/`).
 *
 * UN paso: la coach escribe su PIN y el SERVIDOR decide la única acción posible con lo que encuentra, y la aplica en el MISMO
 * toque. No hay un segundo botón que otra persona de la fila pueda tocar.
 *
 * - Identificar: el PIN se compara bajo el candado de la SUCURSAL, junto con el tope de PIN malos (#38): dos D3 de la misma
 *   sucursal no pueden leer «van 9» a la vez. Sólo cuentan los PIN malos. Nunca se contesta 401: la D3 lo toma como sesión
 *   vencida y la borra.
 * - Registrar: en UNA transacción con el candado de entrada de la PERSONA (el mismo del POS y la TPV), se lee su estado y se
 *   escribe sobre la entrada que se leyó (#35). Si la abierta es de un día ya terminado, la cierra la regla de salida
 *   olvidada y NO se abre la de hoy (`STALE_CLOSED`).
 * - Idempotencia (#36): el `actionId` que genera la D3 se guarda con su resultado en la misma transacción; el reintento con el
 *   mismo `actionId` contesta el primer resultado sin escribir.
 */
import { TimeEntryStatus } from '@prisma/client'

import AppError, { BadRequestError, ConflictError, ValidationError } from '../../errors/AppError'
import logger from '../../config/logger'
import prisma from '../../utils/prismaClient'
import { AttendanceDisabledError } from '../dashboard/attendanceGate'
import { anotarCierres, anotarSalidaQueNoSeUso, cerrarSalidasOlvidadasDe, type SalidaOlvidadaCerrada } from '../shared/salidaOlvidada'
import { conCandadoDeEntrada } from '../tpv/candadoDeEntrada'
import { cerrarEntrada } from './time-entry.mobile.service'

/** PIN malos permitidos por sucursal (todas sus D3) en la ventana; el siguiente intento recibe 429 sin comparar. */
export const TOPE_PIN_MALOS = 10
const VENTANA_MS = 15 * 60_000
const MINUTO_MS = 60_000
/** El contador vive en `KioskCheckInAttempt` (el de los retos del kiosco), con su propio scope. */
const SCOPE = 'coach-pin-fail'

export type ResultadoCoach = {
  result: 'CLOCKED_IN' | 'CLOCKED_OUT' | 'CLOCKED_OUT_FROM_BREAK' | 'STALE_CLOSED'
  firstName: string
  at: string
  /** Sólo con STALE_CLOSED: la entrada del día anterior que se cerró como salida olvidada. */
  staleStartedAt?: string
}

/** 429 con la espera: el controlador lo contesta con `retryAfterSeconds` arriba (el manejador global lo metería en `details`). */
export class DemasiadosIntentosError extends AppError {
  constructor(public readonly retryAfterSeconds: number) {
    super(`Demasiados PIN incorrectos en esta sucursal. Espera ${Math.ceil(retryAfterSeconds / 60)} min.`, 429, true, 'DEMASIADOS_INTENTOS')
  }
}

const inicioDeVentana = (t: Date) => new Date(Math.floor(t.getTime() / MINUTO_MS) * MINUTO_MS)

/**
 * Cuánto falta para que el total baje del tope: una ventana de 1 min deja de contar cuando ya no toca los últimos 15 min
 * (16 min después de su inicio). Conservador: puede alargar la espera hasta 1 min (r4 #38).
 */
function segundosDeEspera(ventanas: Array<{ windowStart: Date; count: number }>, ahora: Date): number {
  let quedan = ventanas.reduce((t, v) => t + v.count, 0)
  for (const v of ventanas) {
    quedan -= v.count
    if (quedan < TOPE_PIN_MALOS) {
      return Math.max(1, Math.ceil((v.windowStart.getTime() + VENTANA_MS + MINUTO_MS - ahora.getTime()) / 1000))
    }
  }
  return Math.ceil((VENTANA_MS + MINUTO_MS) / 1000)
}

/** Identifica por PIN bajo el candado de la sucursal, sin efectos salvo contar el PIN malo. */
async function identificar(venueId: string, pin: string, ahora: Date): Promise<{ staffId: string; firstName: string }> {
  const r = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${SCOPE}:${venueId}`}, 0))::text`
    const ventanas = await tx.kioskCheckInAttempt.findMany({
      where: { venueId, scope: SCOPE, windowStart: { gte: inicioDeVentana(new Date(ahora.getTime() - VENTANA_MS)) } },
      select: { windowStart: true, count: true },
      orderBy: { windowStart: 'asc' },
      take: 20, // 16 ventanas como mucho
    })
    if (ventanas.reduce((t, v) => t + v.count, 0) >= TOPE_PIN_MALOS) {
      return { tipo: 'espera', segundos: segundosDeEspera(ventanas, ahora) } as const
    }
    const quien = await tx.staffVenue.findFirst({
      where: { venueId, pin, active: true, staff: { active: true } },
      select: { staffId: true, staff: { select: { firstName: true } } },
    })
    if (quien) return { tipo: 'ok', staffId: quien.staffId, firstName: quien.staff.firstName } as const
    const windowStart = inicioDeVentana(ahora)
    await tx.kioskCheckInAttempt.upsert({
      where: { venueId_scope_windowStart: { venueId, scope: SCOPE, windowStart } },
      create: { venueId, scope: SCOPE, windowStart, count: 1 },
      update: { count: { increment: 1 } },
    })
    return { tipo: 'pinMalo' } as const
  })
  // Los errores van DESPUÉS de la transacción: lanzarlos adentro desharía el fallo que se acaba de contar.
  if (r.tipo === 'espera') throw new DemasiadosIntentosError(r.segundos)
  if (r.tipo === 'pinMalo') throw new ValidationError('PIN incorrecto', 'PIN_INCORRECTO')
  return { staffId: r.staffId, firstName: r.firstName }
}

/** El primer resultado guardado de ese `actionId`, si es de esta persona y sucursal; de otra, 400 sin enseñarlo. */
function resultadoGuardado(
  fila: { venueId: string; staffId: string; result: unknown } | null,
  venueId: string,
  staffId: string,
): ResultadoCoach | null {
  if (!fila) return null
  if (fila.venueId !== venueId || fila.staffId !== staffId) {
    throw new BadRequestError('Ese registro ya se usó. Vuelve a poner tu PIN.', 'ACTION_ID_REPETIDO')
  }
  return fila.result as ResultadoCoach
}

export async function checarCoachEnKiosco(args: { venueId: string; pin: string; actionId: string; ahora?: Date }): Promise<ResultadoCoach> {
  const { venueId, pin, actionId } = args
  // La hora del toque, antes de cualquier candado: esperar un candado no es tiempo trabajado.
  const ahora = args.ahora ?? new Date()
  const { staffId, firstName } = await identificar(venueId, pin, ahora)

  // Lectura de ajustes fuera de la transacción (no pide otra conexión con la transacción abierta).
  const ajustes = await prisma.venueSettings.findUnique({
    where: { venueId },
    select: { requireClockInPhoto: true, attendanceEnabled: true },
  })
  const at = ahora.toISOString()

  let hecho: { resultado: ResultadoCoach; cerradas: SalidaOlvidadaCerrada[]; nuevo: boolean }
  try {
    hecho = await conCandadoDeEntrada(venueId, staffId, async tx => {
      const previo = resultadoGuardado(await tx.kioskCoachAction.findUnique({ where: { actionId } }), venueId, staffId)
      if (previo) return { resultado: previo, cerradas: [], nuevo: false }

      // Una entrada de un día ya terminado la cierra la regla de salida olvidada (en cualquier sucursal de la persona).
      const cerradas = await cerrarSalidasOlvidadasDe(tx, staffId, ahora, 'KIOSCO')
      const abierta = await tx.timeEntry.findFirst({
        where: { staffId, venueId, status: { in: [TimeEntryStatus.CLOCKED_IN, TimeEntryStatus.ON_BREAK] }, clockOutTime: null },
        select: { id: true, status: true, clockInTime: true, notes: true },
        orderBy: { clockInTime: 'desc' },
      })

      let resultado: ResultadoCoach
      if (abierta) {
        if (!(await cerrarEntrada(tx, abierta, { clockOutTime: ahora }))) {
          // Otro escritor (cierre automático, un descanso desde el POS) cambió ESA entrada entre la lectura y aquí.
          throw new BadRequestError('Tu checada cambió mientras se registraba. Vuelve a poner tu PIN.', 'CHECADA_CAMBIO')
        }
        resultado = {
          result: abierta.status === TimeEntryStatus.ON_BREAK ? 'CLOCKED_OUT_FROM_BREAK' : 'CLOCKED_OUT',
          firstName,
          at,
        }
      } else {
        const vieja = cerradas.find(c => c.venueId === venueId)
        if (vieja) {
          resultado = { result: 'STALE_CLOSED', firstName, at, staleStartedAt: vieja.clockInTime.toISOString() }
        } else {
          // Sólo la ENTRADA pide foto y asistencia prendida, como en el POS: la salida nunca se le niega a nadie.
          if (ajustes?.requireClockInPhoto === true) {
            throw new ConflictError('Tu negocio pide foto al checar: hazlo en el mostrador', 'PHOTO_REQUIRED')
          }
          if (ajustes?.attendanceEnabled === false) throw new AttendanceDisabledError()
          await tx.timeEntry.create({
            data: { staffId, venueId, clockInTime: ahora, status: TimeEntryStatus.CLOCKED_IN },
            select: { id: true },
          })
          resultado = { result: 'CLOCKED_IN', firstName, at }
        }
      }
      await tx.kioskCoachAction.create({ data: { actionId, venueId, staffId, result: resultado } })
      return { resultado, cerradas, nuevo: true }
    })
  } catch (error) {
    // Dos peticiones con el mismo actionId en el mismo instante: la segunda choca con la llave y contesta lo de la primera.
    if ((error as { code?: string })?.code !== 'P2002') throw error
    const previo = resultadoGuardado(await prisma.kioskCoachAction.findUnique({ where: { actionId } }), venueId, staffId)
    if (!previo) throw error
    return previo
  }

  if (hecho.nuevo) {
    // Bitácora de las salidas olvidadas, fuera de la transacción (nunca la tumba).
    anotarCierres(hecho.cerradas)
    if (hecho.resultado.result === 'STALE_CLOSED') {
      // La misma evidencia que deja la salida del POS: la hora real de este intento queda anotada en esa checada.
      try {
        await anotarSalidaQueNoSeUso({ staffId, venueId, origen: 'KIOSCO', ahora })
      } catch (error) {
        logger.warn('Kiosco · Coach: no se pudo anotar el intento en la salida olvidada', { venueId, error })
      }
    }
  }
  logger.info(`✅ [KIOSCO · COACH] ${hecho.resultado.result}`, { venueId, nuevo: hecho.nuevo })
  return hecho.resultado
}
