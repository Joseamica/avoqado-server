/**
 * Mobile Time Entry Service
 *
 * Time clock operations for mobile apps (iOS, Android).
 * PIN-based identification flow:
 * 1. User enters PIN
 * 2. PIN identifies staff and returns their current status
 * 3. User can then clock in/out/break based on status
 */

import { Prisma, TimeEntryStatus } from '@prisma/client'
import { assertAttendanceEnabled } from '../dashboard/attendanceGate'
import { assertFotoNoPrivada, decodificarSelfie, guardarSelfieDeEntrada, negocioPideFotoDeEntrada } from '../dashboard/fotoDeEntrada'
import { deletePrivateFile } from '../privateStorage.service'
import { conCandadoDeEntrada } from '../tpv/candadoDeEntrada'
import { anotarSalidaQueNoSeUso, cerrarOlvidadasAntesDeChecar } from '../shared/salidaOlvidada'
import { alEntrar } from '../shared/toquesDeDescanso'
import { logAction } from '../dashboard/activity-log.service'
import { getRoleDisplayName } from '../dashboard/venueRoleConfig.dashboard.service'
import logger from '../../config/logger'
import { BadRequestError, ConflictError, UnauthorizedError } from '../../errors/AppError'
import prisma from '../../utils/prismaClient'
import { ParaLaHuella, revisarPinDeLaHuella } from './dactilar/pinDeLaHuella'

// MARK: - Types

/**
 * Huella en lugar del PIN (hz:45c542ef:D1): la caja reconoció un dedo y manda el PIN guardado de ESA persona más `huella`
 * (`{ paraStaffVenueId, huellaRevision }`). El PIN sólo vale como ella y con su huella vigente; si no, 422 `HUELLA_PIN_VIEJO`
 * (nunca el 401 «PIN inválido»). Sin `huella` (apps viejas, o `null`), las cinco búsquedas son exactamente las de siempre.
 */
interface ClockInParams {
  venueId: string
  pin: string
  huella?: ParaLaHuella | null
  jobRole?: string
  checkInPhotoUrl?: string
  /** Selfie del POS en base64 (JPEG). Va a la caja fuerte privada; gana sobre `checkInPhotoUrl`. */
  checkInPhoto?: string
  latitude?: number
  longitude?: number
  accuracy?: number
  note?: string
}

interface ClockOutParams {
  venueId: string
  pin: string
  huella?: ParaLaHuella | null
  /** El turno que muestra la caja (Codex windows-arreglos r1 #2): si ya no es el abierto, 409 TURNO_YA_CERRADO y no se cierra nada. */
  timeEntryId?: string
  checkOutPhotoUrl?: string
  latitude?: number
  longitude?: number
  accuracy?: number
  note?: string
}

// MARK: - Identify by PIN

/**
 * Identify staff by PIN and return their current time entry status
 * Used by time clock to show the correct screen (clock in vs clock out)
 */
export async function identifyByPin(venueId: string, pin: string, huella?: ParaLaHuella | null) {
  logger.info(`📱 [TIME-ENTRY.MOBILE] Identify by PIN | venue=${venueId}`)

  // Find staff by PIN in this venue
  const staffVenue = await prisma.staffVenue.findFirst({
    where: {
      venueId,
      pin,
      active: true,
      staff: {
        active: true,
      },
      ...(huella ? { id: huella.paraStaffVenueId } : {}),
    },
    include: {
      staff: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
          photoUrl: true,
        },
      },
    },
  })

  if (huella) await revisarPinDeLaHuella({ venueId, ...huella, encontrado: staffVenue ? { staffVenueId: staffVenue.id } : null })
  if (!staffVenue) {
    throw new UnauthorizedError('PIN inválido')
  }

  // «Foto de Entrada» del negocio: la app pide la selfie antes de marcar Entrada. Campo nuevo y opcional.
  const requireClockInPhoto = await negocioPideFotoDeEntrada(venueId)

  // El puesto como lo llama el negocio (hz:2d212ea6:D3). Sólo se pinta: si no se pudo leer, la persona checa igual y la app dice el de siempre.
  const roleDisplayName = await getRoleDisplayName(venueId, staffVenue.role).catch(error => {
    logger.error('No se pudo leer el nombre del puesto para el checador', { venueId, error })
    return undefined
  })

  // «Salida olvidada» (hz:f0a89d19:D3): un turno de un día ya terminado no se ofrece como «salida».
  await cerrarOlvidadasAntesDeChecar(staffVenue.staffId, 'IDENTIFICAR')

  // Find active time entry for this staff
  const activeEntry = await prisma.timeEntry.findFirst({
    where: {
      staffId: staffVenue.staffId,
      venueId,
      status: {
        in: [TimeEntryStatus.CLOCKED_IN, TimeEntryStatus.ON_BREAK],
      },
    },
    include: {
      breaks: {
        where: {
          endTime: null, // Active break
        },
        orderBy: {
          startTime: 'desc',
        },
        take: 1,
      },
    },
  })

  // Find the last completed entry (for auto clock-out notification)
  // Only fetch if there's no active entry (user is not currently clocked in)
  let lastEntry = null
  if (!activeEntry) {
    const lastCompletedEntry = await prisma.timeEntry.findFirst({
      where: {
        staffId: staffVenue.staffId,
        venueId,
        status: TimeEntryStatus.CLOCKED_OUT,
      },
      orderBy: {
        clockOutTime: 'desc',
      },
      select: {
        id: true,
        clockInTime: true,
        clockOutTime: true,
        totalHours: true,
        autoClockOut: true,
        autoClockOutNote: true,
        llaveEntrada: true,
      },
    })

    if (lastCompletedEntry) {
      lastEntry = {
        id: lastCompletedEntry.id,
        clockInTime: lastCompletedEntry.clockInTime,
        clockOutTime: lastCompletedEntry.clockOutTime,
        totalHours: lastCompletedEntry.totalHours,
        autoClockOut: lastCompletedEntry.autoClockOut,
        autoClockOutNote: lastCompletedEntry.autoClockOutNote,
        llaveEntrada: lastCompletedEntry.llaveEntrada,
      }
    }
  }

  logger.info(
    `✅ [TIME-ENTRY.MOBILE] Identified: ${staffVenue.staff.firstName} ${staffVenue.staff.lastName} | hasActiveEntry=${!!activeEntry} | lastEntryAutoClockOut=${lastEntry?.autoClockOut ?? false}`,
  )

  return {
    staff: {
      id: staffVenue.staffId,
      firstName: staffVenue.staff.firstName,
      lastName: staffVenue.staff.lastName,
      email: staffVenue.staff.email,
      photoUrl: staffVenue.staff.photoUrl,
      role: staffVenue.role,
      roleDisplayName,
    },
    currentEntry: activeEntry
      ? {
          id: activeEntry.id,
          status: activeEntry.status,
          clockInTime: activeEntry.clockInTime,
          jobRole: activeEntry.jobRole,
          isOnBreak: activeEntry.status === TimeEntryStatus.ON_BREAK,
          activeBreak: activeEntry.breaks[0] || null,
          // El toque que lo abrió: la caja que perdió esta respuesta sabe que su Entrada ya está aquí (hz:5930cb52:D2).
          llaveEntrada: activeEntry.llaveEntrada,
        }
      : null,
    // Last completed entry (for auto clock-out notification)
    lastEntry,
    requireClockInPhoto,
  }
}

// MARK: - Clock In

/**
 * Clock in a staff member (identified by PIN)
 */
export async function clockIn(params: ClockInParams) {
  const { venueId, pin, huella, jobRole, checkInPhotoUrl, checkInPhoto, latitude, longitude, accuracy, note } = params

  // Interruptor de asistencia: apagado = 403 con mensaje que la app ya sabe mostrar.
  await assertAttendanceEnabled(venueId)
  // Una ruta privada la escribe sólo el servidor (si no, el panel firmaría el INE de otra persona).
  assertFotoNoPrivada(checkInPhotoUrl)
  const selfie = checkInPhoto === undefined || checkInPhoto === null ? null : decodificarSelfie(checkInPhoto)

  logger.info(`📱 [TIME-ENTRY.MOBILE] Clock-in request | venue=${venueId}`)

  // Find staff by PIN
  const staffVenue = await prisma.staffVenue.findFirst({
    where: {
      venueId,
      pin,
      active: true,
      staff: { active: true },
      ...(huella ? { id: huella.paraStaffVenueId } : {}),
    },
    include: {
      staff: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
        },
      },
    },
  })

  if (huella) await revisarPinDeLaHuella({ venueId, ...huella, encontrado: staffVenue ? { staffVenueId: staffVenue.id } : null })
  if (!staffVenue) {
    throw new UnauthorizedError('PIN inválido')
  }

  const staffId = staffVenue.staffId

  // «Salida olvidada»: un turno de un día ya terminado se cierra y la entrada nueva se crea.
  await cerrarOlvidadasAntesDeChecar(staffId, 'ENTRADA')

  // Un reintento de quien ya tiene entrada no sube otra foto (Codex r4 #1). Es sólo un atajo: lo que manda es la revisión
  // dentro del candado, más abajo.
  if (selfie) {
    const yaAdentro = await prisma.timeEntry.findFirst({
      where: { staffId, venueId, status: { in: [TimeEntryStatus.CLOCKED_IN, TimeEntryStatus.ON_BREAK] } },
      select: { id: true },
    })
    if (yaAdentro) throw new BadRequestError('Ya tienes entrada registrada. Primero marca la salida.')
  }

  // La foto se sube ANTES del candado: subirla tarda, y no se debe detener a nadie más mientras tanto. Si la entrada no se
  // registra, se borra.
  const rutaDeLaSelfie = selfie ? await guardarSelfieDeEntrada({ venueId, staffId, foto: selfie }) : null

  // Si la entrada no se registra (ya tenía una, o falla la base), la foto recién subida se borra: un dato personal sin
  // checada no se queda en la caja fuerte (Codex r3 #3).
  const borrarSelfie = () => {
    if (!rutaDeLaSelfie) return
    // Si el borrado falla, la ruta queda en la bitácora para limpiarla después: no se pierde en silencio (Codex r4 #1).
    void deletePrivateFile(rutaDeLaSelfie).catch(error =>
      logAction({
        venueId,
        staffId,
        action: 'CLOCK_IN_PHOTO_ORPHANED',
        entity: 'TimeEntry',
        data: { path: rutaDeLaSelfie, error: error instanceof Error ? error.message : String(error) },
      }),
    )
  }
  const timeEntry = await conCandadoDeEntrada(venueId, staffId, async tx => {
    // Check if already clocked in
    const existingEntry = await tx.timeEntry.findFirst({
      where: {
        staffId,
        venueId,
        status: {
          in: [TimeEntryStatus.CLOCKED_IN, TimeEntryStatus.ON_BREAK],
        },
      },
    })

    if (existingEntry) {
      throw new BadRequestError('Ya tienes entrada registrada. Primero marca la salida.')
    }

    // Create time entry
    const creada = await tx.timeEntry.create({
      data: {
        staffId,
        venueId,
        clockInTime: new Date(),
        jobRole,
        checkInPhotoUrl: rutaDeLaSelfie ?? (selfie ? null : checkInPhotoUrl),
        clockInLatitude: latitude,
        clockInLongitude: longitude,
        clockInAccuracy: accuracy,
        notes: note,
        status: TimeEntryStatus.CLOCKED_IN,
      },
      include: {
        staff: {
          select: {
            firstName: true,
            lastName: true,
          },
        },
      },
    })
    await alEntrar(tx, { venueId, staffId }, creada.clockInTime)
    return creada
  }).catch(error => {
    borrarSelfie()
    throw error
  })

  logger.info(
    `✅ [TIME-ENTRY.MOBILE] Clock-in success | staff=${staffVenue.staff.firstName} ${staffVenue.staff.lastName} | entryId=${timeEntry.id}`,
  )

  return timeEntry
}

// MARK: - Clock Out

/**
 * Clock out a staff member (identified by PIN)
 */
export async function clockOut(params: ClockOutParams) {
  const { venueId, pin, huella, timeEntryId, checkOutPhotoUrl, latitude, longitude, accuracy, note } = params

  logger.info(`📱 [TIME-ENTRY.MOBILE] Clock-out request | venue=${venueId}`)

  // Find staff by PIN
  const staffVenue = await prisma.staffVenue.findFirst({
    where: {
      venueId,
      pin,
      active: true,
      staff: { active: true },
      ...(huella ? { id: huella.paraStaffVenueId } : {}),
    },
    include: {
      staff: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
        },
      },
    },
  })

  if (huella) await revisarPinDeLaHuella({ venueId, ...huella, encontrado: staffVenue ? { staffVenueId: staffVenue.id } : null })
  if (!staffVenue) {
    throw new UnauthorizedError('PIN inválido')
  }

  const staffId = staffVenue.staffId

  // «Salida olvidada»: el turno de un día ya terminado se cierra con su regla, no con la hora de hoy.
  await cerrarOlvidadasAntesDeChecar(staffId, 'SALIDA')

  // Bajo el candado de la persona, el MISMO del kiosco y de la entrada (código r5 #34): leer su entrada y cerrarla no se
  // cruzan con un «Registrar» del Coach a la vez. Se cierra ESA entrada y su descanso abierto en UNA transacción (r1 #8): si
  // la segunda escritura fallara, no queda un turno cerrado con el descanso abierto. La hora se toma ya con el candado.
  const cierre = await conCandadoDeEntrada(venueId, staffId, async tx => {
    const activeEntry = await tx.timeEntry.findFirst({
      where: {
        staffId,
        venueId,
        status: {
          in: [TimeEntryStatus.CLOCKED_IN, TimeEntryStatus.ON_BREAK],
        },
      },
    })
    if (!activeEntry) return { id: null, cerrada: false }
    // Con el turno que mostraba la caja: si el abierto es OTRO (la primera salida sí se cerró y la persona ya entró en otra caja),
    // no se toca. Bajo el candado de la persona y con el cierre condicional a esa fila, nadie lo cambia entre leer y escribir.
    if (timeEntryId && activeEntry.id !== timeEntryId) return { id: null, cerrada: false, otroTurno: true }
    const cerrada = await cerrarEntrada(tx, activeEntry, {
      clockOutTime: new Date(),
      checkOutPhotoUrl,
      latitude,
      longitude,
      accuracy,
      note,
    })
    return { id: activeEntry.id, cerrada }
  })

  // Sin entrada (la regla la acababa de cerrar) o el cierre automático ganó mientras esta salida leía (Codex r2 #6): la
  // evidencia de esta salida se anota en esa checada y se dice qué pasó (Codex r1 #8).
  if (!cierre.id || !cierre.cerrada) {
    const yaOlvidada =
      'otroTurno' in cierre
        ? null
        : await anotarSalidaQueNoSeUso({ staffId, venueId, origen: 'POS', timeEntryId, checkOutPhotoUrl, latitude, longitude, accuracy })
    // La caja que mandó el turno relee y enseña lo que pasó con él (Codex windows-arreglos r1 #2), con la hora en que se cerró
    // ESE turno si se conoce (r2 #2): así no depende de que `identify` lo devuelva como `lastEntry`.
    if (timeEntryId) {
      const pedido = await prisma.timeEntry.findFirst({ where: { id: timeEntryId, staffId, venueId }, select: { clockOutTime: true } })
      throw new ConflictError(
        'Ese turno ya se cerró.',
        'TURNO_YA_CERRADO',
        pedido?.clockOutTime ? { clockOutTime: pedido.clockOutTime.toISOString() } : undefined,
      )
    }
    throw new BadRequestError(yaOlvidada ?? 'No tienes entrada registrada', yaOlvidada ? 'SALIDA_OLVIDADA' : undefined)
  }
  const updatedEntry = await prisma.timeEntry.findUniqueOrThrow({
    where: { id: cierre.id },
    include: {
      staff: {
        select: {
          firstName: true,
          lastName: true,
        },
      },
    },
  })

  logger.info(
    `✅ [TIME-ENTRY.MOBILE] Clock-out success | staff=${staffVenue.staff.firstName} ${staffVenue.staff.lastName} | hours=${updatedEntry.totalHours}`,
  )

  return updatedEntry
}

/** `TimeEntry.totalHours` es Decimal(5,2). */
const MAX_HORAS = 999.99
const DESCANSOS_POR_PAGINA = 1000

/** Lo que se necesita de una entrada abierta para cerrarla. */
export interface EntradaPorCerrar {
  id: string
  status: TimeEntryStatus
  clockInTime: Date
  notes: string | null
}

/**
 * Cierra ESA entrada (la que leyó quien llama), no «la abierta de la persona», que para cuando se escribe puede ser otra
 * (Codex r3 #35 del kiosco). La usan la salida del POS (`clockOut`) y el Coach del kiosco (`kioskCoachClock`).
 * 🔴 Va SIEMPRE dentro de una transacción (`db` es su `tx`): son varias escrituras, la checada y su descanso (código r1 #8).
 *
 * - Condicional, con la condición de siempre del POS: la misma entrada, todavía sin salida (código r2 #18). Que otro aparato
 *   termine o empiece el descanso entre la lectura y aquí no la rechaza. Si el cierre automático ganó, devuelve false.
 * - En la misma transacción termina el descanso que esté abierto AL ESCRIBIR (con fin = max(salida, su inicio)), y las horas
 *   salen de los descansos como quedaron ya cerrados (no de lo que se leyó antes de escribir).
 * - Primero la checada y luego el descanso, como `endBreak` y la salida automática (al revés se trababan: hz:4c64c58b:D2).
 */
export async function cerrarEntrada(
  db: Prisma.TransactionClient,
  entrada: EntradaPorCerrar,
  datos: { clockOutTime: Date; checkOutPhotoUrl?: string; latitude?: number; longitude?: number; accuracy?: number; note?: string },
): Promise<boolean> {
  const { clockOutTime, checkOutPhotoUrl, latitude, longitude, accuracy, note } = datos
  // La nota se agrega a las que ya tenía.
  const updatedNotes = note ? (entrada.notes ? `${entrada.notes}\n[Clock-out] ${note}` : note) : undefined

  // 1. La checada (toma el candado de su fila: un fin o inicio de descanso de otro aparato espera a que esto termine).
  const { count } = await db.timeEntry.updateMany({
    where: { id: entrada.id, clockOutTime: null },
    data: {
      clockOutTime,
      status: TimeEntryStatus.CLOCKED_OUT,
      checkOutPhotoUrl,
      clockOutLatitude: latitude,
      clockOutLongitude: longitude,
      clockOutAccuracy: accuracy,
      ...(updatedNotes !== undefined && { notes: updatedNotes }),
    },
  })
  if (count !== 1) return false
  // 2. El descanso abierto en este momento termina con la salida; uno que otro POS empezó DESPUÉS de la hora de salida (y
  // antes de que esto escribiera) termina en su propio inicio: nunca un descanso que acaba antes de empezar (código r3 #28).
  const abiertos = await db.timeEntryBreak.findMany({
    where: { timeEntryId: entrada.id, endTime: null },
    select: { id: true, startTime: true },
    take: 50,
  })
  for (const b of abiertos) {
    const fin = b.startTime > clockOutTime ? b.startTime : clockOutTime
    await db.timeEntryBreak.updateMany({ where: { id: b.id, endTime: null }, data: { endTime: fin } })
  }
  // 3. Las horas, con TODOS los descansos como quedaron (por páginas: ninguno se pierde en silencio). Cada uno cuenta sólo lo que cae
  // dentro del turno: ni lo que otro POS escribió después de la hora de salida (código r4 #31) ni lo anterior a una entrada que un
  // celular adelantado dejó más tarde (hz:47a60776:D1).
  let breakMinutes = 0
  for (let cursor: string | undefined; ; ) {
    const pagina = await db.timeEntryBreak.findMany({
      where: { timeEntryId: entrada.id },
      select: { id: true, startTime: true, endTime: true },
      orderBy: { id: 'asc' },
      take: DESCANSOS_POR_PAGINA,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    })
    for (const brk of pagina) {
      const fin = Math.min((brk.endTime ?? clockOutTime).getTime(), clockOutTime.getTime())
      const inicio = Math.max(brk.startTime.getTime(), entrada.clockInTime.getTime())
      breakMinutes += Math.max(0, fin - inicio) / 60_000
    }
    if (pagina.length < DESCANSOS_POR_PAGINA) break
    cursor = pagina[pagina.length - 1].id
  }
  const totalMinutes = (clockOutTime.getTime() - entrada.clockInTime.getTime()) / 60_000
  // Nunca negativas (un celular de campo puede mandar su entrada un poco adelantada) ni más de lo que cabe en la columna: un turno
  // abierto hace más de 41 días también se tiene que poder cerrar.
  const totalHours = Math.min(MAX_HORAS, Math.max(0, Number(((totalMinutes - breakMinutes) / 60).toFixed(2))))
  await db.timeEntry.update({ where: { id: entrada.id }, data: { totalHours, breakMinutes: Math.round(breakMinutes) } })
  return true
}

// MARK: - Breaks

/**
 * Start a break for a staff member (identified by PIN)
 */
export async function startBreak(venueId: string, pin: string, _breakType?: string, huella?: ParaLaHuella | null, llave?: string) {
  logger.info(`📱 [TIME-ENTRY.MOBILE] Start break request | venue=${venueId}`)

  // Find staff by PIN
  const staffVenue = await prisma.staffVenue.findFirst({
    where: {
      venueId,
      pin,
      active: true,
      staff: { active: true },
      ...(huella ? { id: huella.paraStaffVenueId } : {}),
    },
  })

  if (huella) await revisarPinDeLaHuella({ venueId, ...huella, encontrado: staffVenue ? { staffVenueId: staffVenue.id } : null })
  if (!staffVenue) {
    throw new UnauthorizedError('PIN inválido')
  }

  // El mismo toque otra vez, porque la caja no oyó la respuesta (hz:45c542ef:D4): no abre otro. Si ya regresó (o salió) en otro aparato, se
  // rechaza para que la hoja relea: decir «iniciado» la dejaba en un turno que ya no es (Codex c6 #3).
  const mismo =
    llave &&
    (await prisma.timeEntryBreak.findFirst({
      where: { llaveInicio: llave, timeEntry: { staffId: staffVenue.staffId, venueId } },
      include: { timeEntry: true },
    }))
  if (mismo) {
    const { timeEntry, ...descanso } = mismo
    if (descanso.endTime) throw new BadRequestError('Ese descanso ya terminó.')
    return { ...timeEntry, activeBreak: descanso }
  }

  // Find active time entry
  const activeEntry = await prisma.timeEntry.findFirst({
    where: {
      staffId: staffVenue.staffId,
      venueId,
      status: TimeEntryStatus.CLOCKED_IN,
    },
  })

  if (!activeEntry) {
    throw new BadRequestError('No tienes entrada registrada o ya estás en descanso')
  }

  // Condicional: si el cierre automático la cerró entre la lectura y aquí, no se reabre como ON_BREAK (Codex r1 #9).
  const breakRecord = await prisma.$transaction(async tx => {
    const { count } = await tx.timeEntry.updateMany({
      where: { id: activeEntry.id, status: TimeEntryStatus.CLOCKED_IN, clockOutTime: null },
      data: { status: TimeEntryStatus.ON_BREAK },
    })
    if (count !== 1) throw new BadRequestError('No tienes entrada registrada o ya estás en descanso')
    return tx.timeEntryBreak.create({ data: { timeEntryId: activeEntry.id, startTime: new Date(), llaveInicio: llave } })
  })

  logger.info(`✅ [TIME-ENTRY.MOBILE] Break started | entryId=${activeEntry.id}`)

  return {
    ...activeEntry,
    status: TimeEntryStatus.ON_BREAK,
    activeBreak: breakRecord,
  }
}

/**
 * End a break for a staff member (identified by PIN)
 */
export async function endBreak(venueId: string, pin: string, huella?: ParaLaHuella | null) {
  logger.info(`📱 [TIME-ENTRY.MOBILE] End break request | venue=${venueId}`)

  // Find staff by PIN
  const staffVenue = await prisma.staffVenue.findFirst({
    where: {
      venueId,
      pin,
      active: true,
      staff: { active: true },
      ...(huella ? { id: huella.paraStaffVenueId } : {}),
    },
  })

  if (huella) await revisarPinDeLaHuella({ venueId, ...huella, encontrado: staffVenue ? { staffVenueId: staffVenue.id } : null })
  if (!staffVenue) {
    throw new UnauthorizedError('PIN inválido')
  }

  // La hora se toma ANTES del candado: esperar un candado no es descanso.
  const fin = new Date()
  // Bajo el candado de la persona, el MISMO del kiosco y de la salida (código r5 #34): leer y escribir no se cruzan con un
  // «Registrar» del Coach a la vez. Primero la checada y luego el descanso, como la salida automática y la de campo (al revés
  // se trababan: hz:4c64c58b:D2). Condicional: si otra salida la cerró, no se revive como CLOCKED_IN.
  const activeEntry = await conCandadoDeEntrada(venueId, staffVenue.staffId, async tx => {
    const enDescanso = await tx.timeEntry.findFirst({
      where: {
        staffId: staffVenue.staffId,
        venueId,
        status: TimeEntryStatus.ON_BREAK,
      },
    })
    if (!enDescanso) throw new BadRequestError('No estás en descanso')
    // Código r6 #36: si mientras esperaba el candado otro POS inició un descanso NUEVO, ese no es el que esta persona quiso
    // terminar: cerrarlo con la hora de antes dejaría un fin anterior al inicio. Se contesta como antes de esperar.
    const abierto = await tx.timeEntryBreak.findFirst({
      where: { timeEntryId: enDescanso.id, endTime: null },
      orderBy: { startTime: 'desc' },
      select: { id: true, startTime: true },
    })
    if (abierto && abierto.startTime > fin) throw new BadRequestError('No estás en descanso')
    const { count } = await tx.timeEntry.updateMany({
      where: { id: enDescanso.id, status: TimeEntryStatus.ON_BREAK, clockOutTime: null },
      data: { status: TimeEntryStatus.CLOCKED_IN },
    })
    if (count !== 1) throw new BadRequestError('No estás en descanso')
    // Código r7 #36: se cierra SÓLO el descanso que se leyó, y sólo si sigue abierto. La ruta vieja de la TPV no toma el candado
    // de la persona y puede cerrarlo y abrir otro en medio; entonces no se toca el nuevo y el error deshace la checada de arriba.
    if (abierto) {
      const cerrado = await tx.timeEntryBreak.updateMany({ where: { id: abierto.id, endTime: null }, data: { endTime: fin } })
      if (cerrado.count !== 1) throw new BadRequestError('No estás en descanso')
    }
    return enDescanso
  })

  logger.info(`✅ [TIME-ENTRY.MOBILE] Break ended | entryId=${activeEntry.id}`)

  return {
    ...activeEntry,
    status: TimeEntryStatus.CLOCKED_IN,
  }
}
