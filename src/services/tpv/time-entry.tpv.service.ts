import prisma from '../../utils/prismaClient'
import { assertAttendanceEnabled } from '../dashboard/attendanceGate'
import { assertFotoNoPrivada } from '../dashboard/fotoDeEntrada'
import { conCandadoDeEntrada } from './candadoDeEntrada'
import { cerrarEntrada } from '../mobile/time-entry.mobile.service'
import { anotarSalidaQueNoSeUso, cerrarOlvidadasAntesDeChecar } from '../shared/salidaOlvidada'
import { alEntrar, queComidaEs, sinRegreso } from '../shared/toquesDeDescanso'
import { TimeEntryStatus } from '@prisma/client'
import { BadRequestError, UnauthorizedError } from '../../errors/AppError'

interface ClockInParams {
  venueId: string
  staffId: string
  pin: string
  jobRole?: string
  checkInPhotoUrl?: string // Firebase Storage URL of check-in photo (anti-fraud)
  latitude?: number // GPS latitude at clock-in
  longitude?: number // GPS longitude at clock-in
  accuracy?: number // GPS accuracy in meters at clock-in
  facadePhotoUrl?: string // Firebase URL: store front photo at clock-in
}

interface ClockOutParams {
  venueId: string
  staffId: string
  pin: string
  checkOutPhotoUrl?: string // Firebase Storage URL of check-out photo (anti-fraud)
  latitude?: number // GPS latitude at clock-out
  longitude?: number // GPS longitude at clock-out
  accuracy?: number // GPS accuracy in meters at clock-out
  depositPhotoUrl?: string // Firebase URL: bank deposit voucher at clock-out
  skipReason?: string // Reason for skipping checkout photos
}

interface BreakParams {
  timeEntryId: string
  /**
   * Venue DEL TOKEN, nunca del body ni de la URL. La checada se busca acotada a él:
   * sin esto, un token de A podía pausar/reanudar checadas de B (auditoría Codex P1-1).
   */
  venueId: string
  /** La TPV real no lo manda (sólo el id en la ruta); si viene, se respeta además del venue. */
  staffId?: string
}

interface TimeEntriesQueryParams {
  venueId: string
  staffId?: string
  startDate?: string // ISO date string
  endDate?: string // ISO date string
  status?: TimeEntryStatus
  limit?: number
  offset?: number
  /** Sólo las «Salida olvidada · revisar» (D3): Asistencia del DASHBOARD las junta en «Por revisar». */
  salidaOlvidada?: boolean
}

interface TimeSummaryParams {
  staffId: string
  /** Venue del token: el resumen es de ESTE negocio, no de todos los de la persona (P1-2). */
  venueId: string
  startDate: string // ISO date string
  endDate: string // ISO date string
}

/**
 * Verify staff PIN for clock-in/out operations
 */
async function verifyStaffPin(venueId: string, staffId: string, pin: string): Promise<boolean> {
  // 🔴 Un objeto como `{ not: null }` en lugar del PIN pasaba por cualquier empleado con PIN (auditoría 2026-09-30).
  if (typeof pin !== 'string' || pin.length === 0 || typeof staffId !== 'string') return false

  const staffVenue = await prisma.staffVenue.findFirst({
    where: {
      staffId,
      venueId,
      active: true,
      pin: pin,
    },
  })

  return !!staffVenue
}

/**
 * Identify staff by PIN and return their current time entry status
 * Used by time clock to show the correct screen (clock in vs clock out)
 */
export async function identifyByPin(venueId: string, pin: string) {
  // Find staff by PIN in this venue
  const staffVenue = await prisma.staffVenue.findFirst({
    where: {
      venueId,
      pin,
      active: true,
      staff: {
        active: true,
      },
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

  if (!staffVenue) {
    throw new UnauthorizedError('PIN inválido')
  }

  // «Salida olvidada»: un turno de un día ya terminado no se ofrece como «Checar salida».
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

  return {
    staff: {
      id: staffVenue.staffId,
      firstName: staffVenue.staff.firstName,
      lastName: staffVenue.staff.lastName,
      email: staffVenue.staff.email,
      photoUrl: staffVenue.staff.photoUrl,
      role: staffVenue.role,
    },
    currentEntry: activeEntry
      ? {
          id: activeEntry.id,
          status: activeEntry.status,
          clockInTime: activeEntry.clockInTime,
          jobRole: activeEntry.jobRole,
          isOnBreak: activeEntry.status === TimeEntryStatus.ON_BREAK,
          activeBreak: activeEntry.breaks[0] || null,
        }
      : null,
  }
}

/**
 * Clock in a staff member
 */
export async function clockIn(params: ClockInParams) {
  const { venueId, staffId, pin, jobRole, checkInPhotoUrl, latitude, longitude, accuracy, facadePhotoUrl } = params

  // Interruptor de asistencia: apagado = 403 con mensaje que la app ya sabe mostrar.
  await assertAttendanceEnabled(venueId)
  // La TPV manda la URL pública de Firebase; una ruta del almacén privado sólo la escribe el servidor (Asistencia la firma).
  assertFotoNoPrivada(checkInPhotoUrl)

  // Verify PIN
  const isValidPin = await verifyStaffPin(venueId, staffId, pin)
  if (!isValidPin) {
    throw new UnauthorizedError('PIN inválido')
  }

  // «Salida olvidada» (hz:f0a89d19:D3): un turno de un día ya terminado se cierra y la entrada nueva se crea.
  await cerrarOlvidadasAntesDeChecar(staffId, 'ENTRADA')

  // Mismo candado que el POS: un solo «¿ya tiene entrada? → crearla» a la vez por persona (Codex r1 #4).
  const timeEntry = await conCandadoDeEntrada(venueId, staffId, async tx => {
    // Check if staff member is already clocked in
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
      throw new BadRequestError('El empleado ya tiene entrada registrada. Primero marca la salida.')
    }

    // Create new time entry with photo and GPS data
    const creada = await tx.timeEntry.create({
      data: {
        staffId,
        venueId,
        clockInTime: new Date(),
        jobRole,
        checkInPhotoUrl, // Store anti-fraud photo URL if provided
        clockInLatitude: latitude, // GPS latitude
        clockInLongitude: longitude, // GPS longitude
        clockInAccuracy: accuracy, // GPS accuracy in meters
        facadePhotoUrl: facadePhotoUrl || null, // Store front photo at clock-in
        status: TimeEntryStatus.CLOCKED_IN,
        breakMinutes: 0,
      },
      select: { id: true, clockInTime: true },
    })
    await alEntrar(tx, { venueId, staffId }, creada.clockInTime)
    // Se lee después: un descanso que la estaba esperando ya quedó en ella (hz:47a60776:D7).
    return tx.timeEntry.findUniqueOrThrow({
      where: { id: creada.id },
      include: { staff: { select: { firstName: true, lastName: true, employeeCode: true } }, breaks: true },
    })
  })

  return timeEntry
}

/**
 * Clock out a staff member
 */
export async function clockOut(params: ClockOutParams) {
  const { venueId, staffId, pin, checkOutPhotoUrl, latitude, longitude, accuracy, depositPhotoUrl, skipReason } = params

  // Verify PIN
  const isValidPin = await verifyStaffPin(venueId, staffId, pin)
  if (!isValidPin) {
    throw new UnauthorizedError('PIN inválido')
  }

  // «Salida olvidada»: el turno de un día ya terminado se cierra con su regla, no con la hora de hoy (los turnos de 267 h).
  await cerrarOlvidadasAntesDeChecar(staffId, 'SALIDA')

  // La MISMA cuenta y el mismo candado del POS (hz:47a60776:D1): primero toma la checada y sólo entonces termina el descanso y suma las
  // horas. Antes terminaba el descanso por fuera y, si el cierre automático ganaba, su hora ya había cambiado.
  // Y sólo ESE turno: el que estaba abierto al llegar. Si mientras espera el candado se cerró y la persona ya entró otra vez, el nuevo no
  // se toca (la TPV no dice cuál quería cerrar).
  const abiertaAhora = { staffId, venueId, status: { in: [TimeEntryStatus.CLOCKED_IN, TimeEntryStatus.ON_BREAK] } }
  const pedida = await prisma.timeEntry.findFirst({ where: abiertaAhora, select: { id: true } })
  const cierre = await conCandadoDeEntrada(venueId, staffId, async tx => {
    const abierta = pedida && (await tx.timeEntry.findFirst({ where: { ...abiertaAhora, id: pedida.id } }))
    if (!abierta) return null
    if (!(await cerrarEntrada(tx, abierta, { clockOutTime: new Date(), checkOutPhotoUrl, latitude, longitude, accuracy }))) return null
    await tx.timeEntry.update({
      where: { id: abierta.id },
      data: {
        depositPhotoUrl: depositPhotoUrl || null, // Bank deposit voucher at clock-out
        checkoutSkipReason: skipReason || null, // Reason for skipping checkout photos
      },
    })
    return abierta.id
  })

  if (!cierre) {
    // La cerró la regla o el cierre automático (Codex r1 #8 y r2 #6): la evidencia de esta salida se anota en esa checada y se dice qué pasó.
    const yaOlvidada = await anotarSalidaQueNoSeUso({
      staffId,
      venueId,
      origen: 'PAX',
      timeEntryId: pedida?.id,
      checkOutPhotoUrl,
      depositPhotoUrl,
      skipReason,
      latitude,
      longitude,
      accuracy,
    })
    throw new BadRequestError(yaOlvidada ?? 'El empleado no tiene entrada registrada', yaOlvidada ? 'SALIDA_OLVIDADA' : undefined)
  }

  return prisma.timeEntry.findUniqueOrThrow({
    where: { id: cierre },
    include: {
      staff: {
        select: {
          firstName: true,
          lastName: true,
          employeeCode: true,
        },
      },
      breaks: true,
    },
  })
}

/** De quién es la checada (para tomar SU candado); la lectura que decide se repite ya con el candado. */
function personaDeLaChecada(timeEntryId: string, venueId: string, staffId?: string) {
  return prisma.timeEntry.findFirst({
    where: { id: timeEntryId, venueId, ...(staffId ? { staffId } : {}) },
    select: { staffId: true },
  })
}

/**
 * Start a break
 */
export async function startBreak(params: BreakParams) {
  const { timeEntryId, staffId, venueId } = params

  const persona = await personaDeLaChecada(timeEntryId, venueId, staffId)
  if (!persona) throw new BadRequestError('Registro no encontrado o no válido para descanso')

  // Codex r8 #36: bajo el candado de la persona, el MISMO del POS y del kiosco: quien escribe el descanso va en fila y esta
  // lectura ya ve lo que el otro guardó (antes el POS podía terminar un descanso mientras la TPV abría otro en medio).
  const updatedTimeEntry = await conCandadoDeEntrada(venueId, persona.staffId, async tx => {
    // Acotada al venue del token. `staffId` sólo si el cliente lo mandó: con `undefined`
    // Prisma lo ignora, y eso es lo que hacía que antes el filtro fuera un no-op.
    const timeEntry = await tx.timeEntry.findFirst({
      where: {
        id: timeEntryId,
        venueId,
        ...(staffId ? { staffId } : {}),
        status: TimeEntryStatus.CLOCKED_IN,
      },
      include: {
        breaks: true,
      },
    })

    if (!timeEntry) {
      throw new BadRequestError('Registro no encontrado o no válido para descanso')
    }

    // Check if there's already an active break
    const activeBreak = timeEntry.breaks.find(brk => brk.endTime === null)
    if (activeBreak) {
      throw new BadRequestError('Ya hay un descanso en progreso')
    }

    // Condicional: si el cierre automático («salida olvidada» o la hora fija) la cerró entre la lectura y aquí, el descanso no
    // la deja ON_BREAK con salida puesta (Codex r1 #9: el checador la veía abierta y nadie la volvía a cerrar).
    const { count } = await tx.timeEntry.updateMany({
      where: { id: timeEntryId, status: TimeEntryStatus.CLOCKED_IN, clockOutTime: null },
      data: { status: TimeEntryStatus.ON_BREAK },
    })
    if (count !== 1) throw new BadRequestError('Registro no encontrado o no válido para descanso')
    await tx.timeEntryBreak.create({ data: { timeEntryId, startTime: new Date() } })
    return tx.timeEntry.findUniqueOrThrow({
      where: { id: timeEntryId },
      include: {
        staff: {
          select: {
            firstName: true,
            lastName: true,
            employeeCode: true,
          },
        },
        breaks: true,
      },
    })
  })

  return updatedTimeEntry
}

/**
 * End a break
 */
export async function endBreak(params: BreakParams) {
  const { timeEntryId, staffId, venueId } = params

  // La hora se toma ANTES: esperar un candado no es descanso.
  const fin = new Date()
  const persona = await personaDeLaChecada(timeEntryId, venueId, staffId)
  if (!persona) throw new BadRequestError('Registro no encontrado o no en descanso')

  // Codex r8 #36: bajo el candado de la persona, el MISMO del POS y del kiosco (ver startBreak).
  return conCandadoDeEntrada(venueId, persona.staffId, async tx => {
    // Acotada al venue del token. `staffId` sólo si el cliente lo mandó: con `undefined`
    // Prisma lo ignora, y eso es lo que hacía que antes el filtro fuera un no-op.
    const timeEntry = await tx.timeEntry.findFirst({
      where: {
        id: timeEntryId,
        venueId,
        ...(staffId ? { staffId } : {}),
        status: TimeEntryStatus.ON_BREAK,
      },
      include: {
        breaks: true,
      },
    })

    if (!timeEntry) {
      throw new BadRequestError('Registro no encontrado o no en descanso')
    }

    // Un descanso que otro aparato abrió mientras se esperaba el candado no es el que se quiso terminar (como el POS, r6 #36).
    const activeBreak = timeEntry.breaks.find(brk => brk.endTime === null)
    if (!activeBreak || activeBreak.startTime > fin) {
      throw new BadRequestError('No hay descanso activo')
    }

    // Primero la checada y luego el descanso: el mismo orden que la salida automática y la de campo. Al revés, si caían a la
    // vez, Postgres abortaba una por interbloqueo y esto devolvía 500 (hz:4c64c58b:D2). Y condicional: si otra salida la
    // cerró entre la lectura y aquí, no se revive como CLOCKED_IN.
    const { count } = await tx.timeEntry.updateMany({
      where: { id: timeEntryId, status: TimeEntryStatus.ON_BREAK, clockOutTime: null },
      data: { status: TimeEntryStatus.CLOCKED_IN },
    })
    if (count !== 1) throw new BadRequestError('Registro no encontrado o no en descanso')
    await tx.timeEntryBreak.update({ where: { id: activeBreak.id }, data: { endTime: fin } })
    return tx.timeEntry.findUniqueOrThrow({
      where: { id: timeEntryId },
      include: {
        staff: {
          select: {
            firstName: true,
            lastName: true,
            employeeCode: true,
          },
        },
        breaks: true,
      },
    })
  })
}

/**
 * Get time entries with filtering
 *
 * IMPORTANT: When filtering by date range, we always include active entries
 * (CLOCKED_IN or ON_BREAK) regardless of their clockInTime. This ensures
 * that if someone clocked in yesterday and hasn't clocked out, their active
 * entry appears in today's query so the UI can show the correct state.
 */
export async function getTimeEntries(params: TimeEntriesQueryParams) {
  const { venueId, staffId, startDate, endDate, status, limit = 50, offset = 0, salidaOlvidada } = params

  // La PAX decide «Entrada» o «Salida» con ESTA lista (Codex r2 #9): un turno de un día ya terminado se cierra antes de
  // contestarla, sin esperar al job.
  if (staffId) await cerrarOlvidadasAntesDeChecar(staffId, 'IDENTIFICAR')

  const where: any = { venueId }
  if (salidaOlvidada) where.salidaOlvidada = true

  if (staffId) {
    where.staffId = staffId
  }

  if (status) {
    where.status = status
  }

  // When filtering by date range AND staffId, use OR logic to:
  // 1. Include entries within the date range
  // 2. ALWAYS include active entries (CLOCKED_IN/ON_BREAK) regardless of date
  // This prevents the bug where someone clocked in yesterday doesn't show as active today
  if ((startDate || endDate) && staffId && !status) {
    const dateFilter: any = {}
    if (startDate) {
      dateFilter.gte = new Date(startDate)
    }
    if (endDate) {
      dateFilter.lte = new Date(endDate)
    }

    where.OR = [{ clockInTime: dateFilter }, { status: { in: [TimeEntryStatus.CLOCKED_IN, TimeEntryStatus.ON_BREAK] } }]
  } else if (startDate || endDate) {
    // Without staffId, just filter by date normally (for manager views)
    where.clockInTime = {}
    if (startDate) {
      where.clockInTime.gte = new Date(startDate)
    }
    if (endDate) {
      where.clockInTime.lte = new Date(endDate)
    }
  }

  const [timeEntries, total] = await prisma.$transaction([
    prisma.timeEntry.findMany({
      where,
      include: {
        staff: {
          select: {
            firstName: true,
            lastName: true,
            employeeCode: true,
            photoUrl: true,
          },
        },
        breaks: {
          orderBy: { startTime: 'asc' },
        },
      },
      // `id` is the TIEBREAK — without it a tie group crossing a skip/take page boundary repeats a row
      // on one page and drops another for good (Asana 1217127206664238).
      orderBy: [{ clockInTime: 'desc' }, { id: 'desc' }],
      take: limit,
      skip: offset,
    }),
    prisma.timeEntry.count({ where }),
  ])

  const deComida = await queComidaEs(
    prisma,
    timeEntries.flatMap(e => e.breaks),
  )
  return {
    timeEntries: timeEntries.map(e => ({ ...e, breaks: e.breaks.map(b => ({ ...b, sinRegreso: sinRegreso(b), ...deComida(b) })) })),
    total,
    limit,
    offset,
  }
}

/**
 * Get time summary for a staff member
 */
export async function getStaffTimeSummary(params: TimeSummaryParams) {
  const { staffId, venueId, startDate, endDate } = params

  const timeEntries = await prisma.timeEntry.findMany({
    where: {
      staffId,
      venueId,
      clockInTime: {
        gte: new Date(startDate),
        lte: new Date(endDate),
      },
      status: TimeEntryStatus.CLOCKED_OUT, // Only count completed entries
      validationStatus: { not: 'REJECTED' }, // Una rechazada no cuenta como trabajada, igual que en Nómina (hz:0e225ce4:D4)
    },
    include: {
      breaks: true,
    },
    orderBy: { clockInTime: 'desc' },
  })

  const totalHours = timeEntries.reduce((sum, entry) => {
    return sum + Number(entry.totalHours || 0)
  }, 0)

  const totalBreakMinutes = timeEntries.reduce((sum, entry) => {
    return sum + (entry.breakMinutes || 0)
  }, 0)

  const totalShifts = timeEntries.length

  const averageHoursPerShift = totalShifts > 0 ? totalHours / totalShifts : 0

  return {
    staffId,
    startDate,
    endDate,
    totalHours: Number(totalHours.toFixed(2)),
    totalBreakMinutes,
    totalShifts,
    averageHoursPerShift: Number(averageHoursPerShift.toFixed(2)),
    timeEntries,
  }
}

/**
 * Get currently clocked in staff for a venue
 */
export async function getCurrentlyClockedInStaff(venueId: string) {
  const activeEntries = await prisma.timeEntry.findMany({
    where: {
      venueId,
      status: {
        in: [TimeEntryStatus.CLOCKED_IN, TimeEntryStatus.ON_BREAK],
      },
    },
    include: {
      staff: {
        select: {
          firstName: true,
          lastName: true,
          employeeCode: true,
          photoUrl: true,
        },
      },
      breaks: {
        where: { endTime: null },
      },
    },
    orderBy: { clockInTime: 'desc' },
  })

  return activeEntries
}

/**
 * "Personal asignable" — narrow companion to `getCurrentlyClockedInStaff`,
 * built for the ASSIGN_ORDER staff picker (Fix 2, 2026-08-07 — see
 * .superpowers/sdd/2026-07-24-tpv-plan-b-superficie-tpv-server/zombie-table-and-staff-picker.md).
 *
 * The ASSIGN_ORDER action itself only requires `orders:update` (WAITER has it
 * by default — `src/lib/permissions.ts`), but the only existing read the
 * picker could point to (`getCurrentlyClockedInStaff` above, behind
 * `tpv-time-entries:read`, MANAGER+) is the time-clock MANAGER view: full
 * `TimeEntry` rows with `clockInTime` and open `breaks` (start times).
 * Loosening THAT route to `orders:update` would hand every waiter the whole
 * staff's attendance data. This returns the MINIMUM the picker needs instead —
 * who is on shift right now, their name, and whether they're on break — no
 * clock-in/out or break timestamps. Wired to
 * `GET /tpv/venues/:venueId/staff/assignable`, gated `orders:update`, the SAME
 * permission as the action it serves.
 */
export async function getAssignableStaff(venueId: string) {
  const activeEntries = await prisma.timeEntry.findMany({
    where: {
      venueId,
      status: {
        in: [TimeEntryStatus.CLOCKED_IN, TimeEntryStatus.ON_BREAK],
      },
    },
    select: {
      staffId: true,
      status: true,
      staff: {
        select: {
          firstName: true,
          lastName: true,
          employeeCode: true,
        },
      },
    },
    orderBy: { clockInTime: 'desc' },
  })

  return activeEntries
}
