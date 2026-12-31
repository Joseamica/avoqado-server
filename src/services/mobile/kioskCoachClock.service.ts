/**
 * Botón «Coach» del kiosco (D3, 30-nov-2026; diseño r4, contrato §1 y correcciones de código r1 de
 * `docs/audit/2026-11-30-kiosco-lo-que-falto/`).
 *
 * UN paso: la coach escribe su PIN y el SERVIDOR decide la única acción posible con lo que encuentra, y la aplica en el MISMO
 * toque. No hay un segundo botón que otra persona de la fila pueda tocar.
 *
 * - Identificar, bajo el candado de la SUCURSAL: primero lo que ya registró ese `actionId` (r1 #2: el reenvío de una checada
 *   ya hecha contesta lo mismo sin tope ni conteo, y el del MISMO PIN malo no gasta otro intento). La llave es (actionId,
 *   persona): el mismo actionId con el PIN de OTRA coach registra la suya, normal. Luego el tope de PIN malos
 *   (#38: dos D3 de la misma sucursal no pueden leer «van 9» a la vez) y la comparación. Sólo cuentan los PIN malos. Nunca se
 *   contesta 401: la D3 lo toma como sesión vencida y la borra.
 * - Registrar, en UNA transacción con el candado de entrada de la PERSONA (el mismo del POS y la TPV): la hora se toma ya con
 *   el candado (r1 #4), se lee su estado en ESTA sucursal (r1 #3) y se escribe sobre la entrada que se leyó (#35). Una entrada
 *   de un día ya terminado la cierra la regla de salida olvidada, con su evidencia en la misma transacción (r1 #6), y NO se
 *   abre la de hoy (`STALE_CLOSED`); si no se puede cerrar así, la checada no se toca (`STALE_OPEN`, r1 #5 y r2 #19) y sólo
 *   se guarda ese resultado (r3 #26). Lo que sale de lo guardado lleva `replayed: true` (r3 #25).
 * - Checada repetida (r4, como los relojes checadores): si su última checada en la sucursal fue hace menos de 5 min (r5 #30),
 *   se contesta esa misma, con `replayed: true`, sin tocar la checada; la respuesta se guarda por (actionId, persona) (r5 #33).
 * - Con foto obligatoria, nada se registra aquí: entrada y salida van al mostrador (r1 #7).
 */
import { createHash } from 'crypto'
import { Prisma, TimeEntryStatus } from '@prisma/client'

import AppError, { BadRequestError, ConflictError, ValidationError } from '../../errors/AppError'
import logger from '../../config/logger'
import prisma from '../../utils/prismaClient'
import { AttendanceDisabledError } from '../dashboard/attendanceGate'
import {
  anotarCierres,
  anotarSalidaQueNoSeUsoEn,
  cerrarSalidasOlvidadasDe,
  limiteYSalidaDeSuHorario,
  type SalidaOlvidadaCerrada,
} from '../shared/salidaOlvidada'
import { alEntrar } from '../shared/toquesDeDescanso'
import { conCandadoDeEntrada } from '../tpv/candadoDeEntrada'
import { cerrarEntrada } from './time-entry.mobile.service'

/** PIN malos permitidos por sucursal (todas sus D3) en la ventana; el siguiente intento recibe 429 sin comparar. */
export const TOPE_PIN_MALOS = 10
const VENTANA_MS = 15 * 60_000
const MINUTO_MS = 60_000
/** El contador vive en `KioskCheckInAttempt` (el de los retos del kiosco), con su propio scope. */
const SCOPE = 'coach-pin-fail'
/**
 * Checada repetida (r4, dirección del founder: «A», como los relojes checadores del mercado: «Duplicate Punch Period»). Una
 * checada de la misma persona en la misma sucursal dentro de este plazo contesta la anterior en vez de invertirla. 5 min (r5
 * #30, lo que recomienda Sundial): con 2, la coach que lee «No supimos…» y tarda en volver a poner su PIN salía con la salida.
 */
export const CHECADA_REPETIDA_MS = 5 * 60_000

export type ResultadoCoach = {
  result: 'CLOCKED_IN' | 'CLOCKED_OUT' | 'CLOCKED_OUT_FROM_BREAK' | 'STALE_CLOSED' | 'STALE_OPEN'
  firstName: string
  at: string
  /** Con STALE_CLOSED o STALE_OPEN: cuándo empezó la entrada del día anterior. */
  staleStartedAt?: string
  /**
   * Sólo en lo que sale de lo ya guardado para (actionId, persona) (código r3 #25): la D3 sabe que es la respuesta de su toque
   * anterior y suelta el actionId pendiente. Nunca se guarda.
   */
  replayed?: true
}

/** Lo guardado de un toque anterior, marcado como reenvío. */
const reenviado = (r: ResultadoCoach): ResultadoCoach => ({ ...r, replayed: true })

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

/** La huella de un PIN malo para ESE actionId: reconoce el reenvío del mismo PIN sin guardarlo (r1 #2). */
const huellaDelPinMalo = (actionId: string, pin: string) =>
  createHash('sha256')
    .update(`${actionId}|${pin}|${process.env.OTP_PEPPER ?? ''}`)
    .digest('hex')

const esHuella = (result: Prisma.JsonValue, huella: string) =>
  !!result && typeof result === 'object' && !Array.isArray(result) && (result as Record<string, unknown>).pinMalo === huella

type Identificada =
  | { tipo: 'nueva'; staffId: string; firstName: string }
  /** Ese actionId ya registró la checada de ESTA persona: se contesta lo mismo. */
  | { tipo: 'repetida'; resultado: ResultadoCoach }

/**
 * Identifica por PIN bajo el candado de la sucursal, sin efectos salvo contar el PIN malo (y dejar su huella).
 *
 * La llave de la idempotencia es (actionId, persona), no el actionId solo: un actionId que llega con el PIN de OTRA coach
 * registra la suya, normal.
 */
async function identificar(venueId: string, pin: string, actionId: string, ahora: Date): Promise<Identificada> {
  const huella = huellaDelPinMalo(actionId, pin)
  const r = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${SCOPE}:${venueId}`}, 0))::text`

    // 1. Lo que ya registró ese actionId en esta sucursal, ANTES del tope y del conteo (r1 #2).
    const previas = await tx.kioskCoachAction.findMany({
      where: { actionId, venueId },
      select: { id: true, staffId: true, result: true },
      // ponytail: las huellas de PIN malo de un actionId (el toque y su reintento) más una checada por coach. Si hubiera más de 50,
      // un reenvío de una huella vieja contaría otra vez: el error es hacia el lado seguro (cuenta de más, nunca de menos).
      take: 50,
    })
    const checadas = previas.filter(p => p.staffId !== null)
    if (checadas.length > 0) {
      // Sólo el PIN de una persona con checada en ESE actionId recibe su resultado; otro PIN sigue el camino normal.
      const misma = await tx.staffVenue.findFirst({
        where: { venueId, staffId: { in: checadas.map(c => c.staffId!) }, pin, active: true, staff: { active: true } },
        select: { staffId: true },
      })
      const suya = misma && checadas.find(c => c.staffId === misma.staffId)
      if (suya) return { tipo: 'repetida', resultado: suya.result as ResultadoCoach } as const
    }
    // Las huellas de PIN malo son un CONJUNTO por actionId (r2 #2): el reenvío de cualquiera de esos PIN malos no vuelve a contar.
    if (previas.some(p => p.staffId === null && esHuella(p.result, huella))) return { tipo: 'pinMalo' } as const

    // 2. El tope, antes de comparar.
    const ventanas = await tx.kioskCheckInAttempt.findMany({
      where: { venueId, scope: SCOPE, windowStart: { gte: inicioDeVentana(new Date(ahora.getTime() - VENTANA_MS)) } },
      select: { windowStart: true, count: true },
      orderBy: { windowStart: 'asc' },
      take: 20, // 16 ventanas como mucho
    })
    if (ventanas.reduce((t, v) => t + v.count, 0) >= TOPE_PIN_MALOS) {
      return { tipo: 'espera', segundos: segundosDeEspera(ventanas, ahora) } as const
    }

    // 3. Comparar.
    const quien = await tx.staffVenue.findFirst({
      where: { venueId, pin, active: true, staff: { active: true } },
      select: { staffId: true, staff: { select: { firstName: true } } },
    })
    if (quien) return { tipo: 'nueva', staffId: quien.staffId, firstName: quien.staff.firstName } as const

    const windowStart = inicioDeVentana(ahora)
    await tx.kioskCheckInAttempt.upsert({
      where: { venueId_scope_windowStart: { venueId, scope: SCOPE, windowStart } },
      create: { venueId, scope: SCOPE, windowStart, count: 1 },
      update: { count: { increment: 1 } },
    })
    // Una huella MÁS en el conjunto de ese actionId (sin persona), para su reenvío. Las demás y las checadas no se tocan. El
    // candado de la sucursal (arriba) evita dos filas con la misma huella.
    await tx.kioskCoachAction.create({ data: { actionId, venueId, staffId: null, result: { pinMalo: huella } } })
    return { tipo: 'pinMalo' } as const
  })
  // Los errores van DESPUÉS de la transacción: lanzarlos adentro desharía el fallo que se acaba de contar.
  if (r.tipo === 'espera') throw new DemasiadosIntentosError(r.segundos)
  if (r.tipo === 'pinMalo') throw new ValidationError('PIN incorrecto', 'PIN_INCORRECTO')
  return r
}

/** La última checada de la persona en la sucursal, si fue hace menos de `CHECADA_REPETIDA_MS`; si no, null. */
async function ultimaChecadaReciente(
  db: Pick<Prisma.TransactionClient, 'timeEntry'>,
  staffId: string,
  venueId: string,
  ahora: Date,
): Promise<{ result: 'CLOCKED_IN' | 'CLOCKED_OUT'; at: string } | null> {
  const desde = new Date(ahora.getTime() - CHECADA_REPETIDA_MS)
  const select = { status: true, clockInTime: true, clockOutTime: true } as const
  // La entrada abierta más reciente y la salida más reciente, cada una con su orden (r7 #41: pedir N filas sin orden podía
  // dejar fuera la última); la más nueva de las dos es la última checada.
  const filas = [
    ...(await db.timeEntry.findMany({
      where: {
        staffId,
        venueId,
        status: { in: [TimeEntryStatus.CLOCKED_IN, TimeEntryStatus.ON_BREAK] },
        clockOutTime: null,
        clockInTime: { gte: desde },
      },
      select,
      orderBy: { clockInTime: 'desc' },
      take: 1,
    })),
    ...(await db.timeEntry.findMany({
      // Sin las que agregó el gerente (hz:47a60776:D3): nadie las marcó en el aparato, y contarían como «ya checaste».
      where: {
        staffId,
        venueId,
        status: TimeEntryStatus.CLOCKED_OUT,
        autoClockOut: false,
        agregadaAMano: false,
        clockOutTime: { gte: desde },
      },
      select,
      orderBy: { clockOutTime: 'desc' },
      take: 1,
    })),
  ]
  let ultima: { result: 'CLOCKED_IN' | 'CLOCKED_OUT'; cuando: Date } | null = null
  for (const f of filas) {
    const evento =
      f.status === TimeEntryStatus.CLOCKED_OUT
        ? f.clockOutTime && { result: 'CLOCKED_OUT' as const, cuando: f.clockOutTime }
        : { result: 'CLOCKED_IN' as const, cuando: f.clockInTime }
    if (evento && evento.cuando >= desde && (!ultima || evento.cuando > ultima.cuando)) ultima = evento
  }
  return ultima && { result: ultima.result, at: ultima.cuando.toISOString() }
}

/** La checada que ya registró ese actionId para ESTA persona en esta sucursal, si existe. */
async function checadaGuardada(
  db: Pick<Prisma.TransactionClient, 'kioskCoachAction'>,
  actionId: string,
  venueId: string,
  staffId: string,
): Promise<ResultadoCoach | null> {
  const fila = await db.kioskCoachAction.findFirst({ where: { actionId, venueId, staffId }, select: { result: true } })
  return fila ? (fila.result as ResultadoCoach) : null
}

export async function checarCoachEnKiosco(args: {
  venueId: string
  pin: string
  actionId: string
  /** Para las pruebas. La hora de la checada se lee ya con el candado de la persona (r1 #4). */
  reloj?: () => Date
}): Promise<ResultadoCoach> {
  const { venueId, pin, actionId } = args
  const reloj = args.reloj ?? (() => new Date())
  const identificada = await identificar(venueId, pin, actionId, reloj())
  if (identificada.tipo === 'repetida') return reenviado(identificada.resultado)
  const { staffId, firstName } = identificada

  let hecho: {
    resultado: ResultadoCoach
    cerradas: SalidaOlvidadaCerrada[]
    nuevo: boolean
  }
  try {
    hecho = await conCandadoDeEntrada(venueId, staffId, async tx => {
      // La hora del toque se toma YA con el candado: una entrada que guardó otro aparato mientras se esperaba nunca queda con
      // una salida anterior a ella (r1 #4).
      const ahora = reloj()
      const at = ahora.toISOString()
      const previo = await checadaGuardada(tx, actionId, venueId, staffId)
      if (previo) return { resultado: reenviado(previo), cerradas: [], nuevo: false }

      // Checada repetida (r4): si su última checada en ESTA sucursal (la entrada de su turno abierto o la salida de su último
      // turno cerrado, del kiosco o del POS) fue hace menos de 5 min, la checada no se toca y se contesta esa misma. Las
      // salidas que puso el sistema (olvidadas, cierre automático) no son suyas y no cuentan. Así un segundo «Registrar» (la
      // respuesta se perdió, o la coach no vio la pantalla) nunca invierte lo que acaba de pasar. Esa respuesta SÍ se guarda
      // bajo (actionId, persona) (r5 #33): el reintento de la misma llave recibe siempre lo mismo, aunque ya pasó la ventana.
      const repetida = await ultimaChecadaReciente(tx, staffId, venueId, ahora)
      if (repetida) {
        const resultado: ResultadoCoach = { ...repetida, firstName }
        await tx.kioskCoachAction.create({ data: { actionId, venueId, staffId, result: resultado } })
        return { resultado: reenviado(resultado), cerradas: [], nuevo: false }
      }

      const venue = await tx.venue.findUnique({
        where: { id: venueId },
        select: {
          timezone: true,
          settings: {
            select: {
              requireClockInPhoto: true,
              attendanceEnabled: true,
              salidaOlvidadaEnabled: true,
              salidaOlvidadaCorte: true,
              rotatingShiftsEnabled: true,
            },
          },
        },
      })
      const ajustes = venue?.settings
      // Con foto obligatoria, el kiosco no registra ni la entrada ni la salida (r1 #7). El POS no cambia.
      if (ajustes?.requireClockInPhoto === true) {
        throw new ConflictError('Tu negocio pide foto al checar: hazlo en el mostrador', 'PHOTO_REQUIRED')
      }

      // Una entrada de un día ya terminado la cierra la regla de salida olvidada, sólo en ESTA sucursal (r1 #3).
      const leerAbierta = () =>
        tx.timeEntry.findFirst({
          where: { staffId, venueId, status: { in: [TimeEntryStatus.CLOCKED_IN, TimeEntryStatus.ON_BREAK] }, clockOutTime: null },
          select: { id: true, status: true, clockInTime: true, notes: true },
          orderBy: { clockInTime: 'desc' },
        })
      // ¿Ya pasó su límite real (el de la regla, con su horario)? Un nocturno con horario todavía es su turno.
      const vencida = async (e: { clockInTime: Date }) => {
        const { limite } = await limiteYSalidaDeSuHorario(tx, {
          staffId,
          venueId,
          clockInTime: e.clockInTime,
          timezone: venue?.timezone,
          rotativos: ajustes?.rotatingShiftsEnabled === true,
          corte: ajustes?.salidaOlvidadaCorte ?? null,
        })
        return ahora >= limite
      }
      const reglaPrendida = ajustes?.salidaOlvidadaEnabled !== false
      let cerradas = await cerrarSalidasOlvidadasDe(tx, staffId, ahora, 'KIOSCO', venueId)
      let abierta = await leerAbierta()
      // r2 #19: el cierre por salida olvidada se descarta si otro aparato cambió el estado entre su lectura y su escritura (un
      // descanso que termina en el POS). Bajo el candado de la persona se reintenta UNA vez con la entrada releída.
      if (abierta && reglaPrendida && (await vencida(abierta))) {
        cerradas = [...cerradas, ...(await cerrarSalidasOlvidadasDe(tx, staffId, ahora, 'KIOSCO', venueId))]
        abierta = await leerAbierta()
      }

      let resultado: ResultadoCoach
      if (abierta) {
        if (await vencida(abierta)) {
          // Una entrada vencida NUNCA se convierte en salida normal (sumaría la noche como trabajada): con el cierre automático
          // apagado (r1 #5) o si el reintento tampoco la cerró (r2 #19), la checada no se toca y se cierra en el mostrador. El
          // resultado SÍ se guarda (r3 #26): un reenvío contesta STALE_OPEN y nunca vuelve a decidir con el turno que encuentre
          // (que para entonces puede ser el de hoy).
          resultado = { result: 'STALE_OPEN', firstName, at, staleStartedAt: abierta.clockInTime.toISOString() }
        } else {
          if (!(await cerrarEntrada(tx, abierta, { clockOutTime: ahora }))) {
            // Otro escritor (el cierre automático, una salida desde el POS) cerró ESA entrada entre la lectura y aquí.
            throw new BadRequestError('Tu checada cambió mientras se registraba. Vuelve a poner tu PIN.', 'CHECADA_CAMBIO')
          }
          resultado = {
            result: abierta.status === TimeEntryStatus.ON_BREAK ? 'CLOCKED_OUT_FROM_BREAK' : 'CLOCKED_OUT',
            firstName,
            at,
          }
        }
      } else {
        const vieja = cerradas.find(c => c.venueId === venueId)
        if (vieja) {
          resultado = { result: 'STALE_CLOSED', firstName, at, staleStartedAt: vieja.clockInTime.toISOString() }
          // La misma evidencia que deja la salida del POS (la hora real de este intento): la nota Y el asiento que lee el
          // reporte, en ESTA transacción (r1 #6, r2 #6). Un reenvío con el mismo actionId encuentra todo ya escrito.
          const asiento = (await anotarSalidaQueNoSeUsoEn(tx, { staffId, venueId, origen: 'KIOSCO', ahora })).bitacora
          if (asiento) {
            await tx.activityLog.create({
              data: {
                staffId: asiento.staffId ?? null,
                venueId: asiento.venueId ?? null,
                organizationId: null,
                action: asiento.action,
                entity: asiento.entity ?? null,
                entityId: asiento.entityId ?? null,
                data: asiento.data as Prisma.InputJsonValue,
                ipAddress: null,
                userAgent: null,
              },
            })
          }
        } else {
          if (ajustes?.attendanceEnabled === false) throw new AttendanceDisabledError()
          await tx.timeEntry.create({
            data: { staffId, venueId, clockInTime: ahora, status: TimeEntryStatus.CLOCKED_IN },
            select: { id: true },
          })
          await alEntrar(tx, { venueId, staffId }, ahora)
          resultado = { result: 'CLOCKED_IN', firstName, at }
        }
      }
      await tx.kioskCoachAction.create({ data: { actionId, venueId, staffId, result: resultado } })
      return { resultado, cerradas, nuevo: true }
    })
  } catch (error) {
    // Dos peticiones de la misma coach con el mismo actionId en el mismo instante: la segunda choca con la llave
    // (actionId, persona) y contesta lo de la primera.
    if ((error as { code?: string })?.code !== 'P2002') throw error
    const previo = await checadaGuardada(prisma, actionId, venueId, staffId)
    if (!previo) throw error
    return reenviado(previo)
  }

  if (hecho.nuevo) {
    // Bitácoras fuera de la transacción (nunca la tumban).
    anotarCierres(hecho.cerradas)
  }
  logger.info(`✅ [KIOSCO · COACH] ${hecho.resultado.result}`, { venueId, nuevo: hecho.nuevo })
  return hecho.resultado
}
