import { Request, Response, NextFunction } from 'express'
import { conContactoDeLaFicha } from '@/services/customers/contactoDeLaFicha'
import { veElContacto } from '@/middlewares/veElContacto'
import * as reservationService from '../../services/dashboard/reservation.dashboard.service'
import {
  cobradoSoloLoQueFaltaba,
  devolverAnticipo,
  devolverYDecir,
  mandarLigaDelAnticipo,
  pedirAnticipo,
  quedarseConElDeposito,
  quitarAnticipo,
  reenviarLigaDelAnticipo,
} from '../../services/reservation/anticipoDelPersonal.service'
import { formatEvent } from '../../services/mobile/cash-drawer.mobile.service'
import { comoQuedoEsteToque, DEVUELTO, RECIBIDO } from '../../services/reservation/anticipoEnLaCaja'
import { cambiarLugarEnLaClase } from '../../services/reservation/cambiarLugar.service'
import { recibirAnticipo } from '../../services/reservation/recibirAnticipo.service'
import {
  abrirCuentaDelAnticipo,
  checkInReservationAndOpenOrder,
  deriveCheckInSource,
  deshacerLlegada,
} from '../../services/reservation/checkIn.service'
import { calendarioEnLaCaja } from '../../services/reservation/calendarioEnLaCaja'
import { leerDecision } from '../../services/reservation/decisionDelDeposito'
import { anticipoVisto, horaDeLaCitaVista } from '../../schemas/dashboard/reservation.schema'
import * as availabilityService from '../../services/dashboard/reservationAvailability.service'
import {
  getReservationSettings,
  isStaffAware,
  serviciosSinNadie,
  updateReservationSettings,
} from '../../services/dashboard/reservationSettings.service'
import * as reservationBrandingService from '../../services/dashboard/reservationBranding.service'
import * as staffScheduleService from '../../services/dashboard/staffSchedule.service'
import * as productStaffService from '../../services/dashboard/productStaff.service'
import { canVenueChargeOnline } from '../../services/payments/ecommerceCapability'
import logger from '../../config/logger'
import prisma from '../../utils/prismaClient'
import { staffHasPermissionInVenue } from '../../middlewares/checkPermission.middleware'
import { BadRequestError, NotFoundError } from '../../errors/AppError'
import { fromZonedTime } from 'date-fns-tz'
import { DEFAULT_TIMEZONE } from '../../utils/datetime'
import { fechasDe, ponerFechasEspeciales, verFechasEspeciales } from '../../services/reservation/fechasEspeciales.service'
import { soloLaSemana } from '../../services/reservation/ratoAbierto'
import { recibeMesas, resumenDeMesas } from '../../services/reservation/salonDeMesas'
import { normalizeBookedProductIds, reservationBookedProductIds } from '../../services/reservation/resolveAppointmentWindow'
import { previewUndoNoShow, resolveNoShowCorrection, undoNoShow } from '../../services/reservation/undoNoShow.service'
import { afterNoShowCorrection } from '../../services/reservation/noShowNotices.service'
import { SE_OFRECE_PEDIR_ANTICIPO } from '../../services/reservation/seOfrecePedirAnticipo'

// ==========================================
// RESERVATION DASHBOARD CONTROLLER
// ==========================================

function resolveVenueId(req: Request): string {
  const venueId = req.params.venueId
  if (!venueId) {
    throw new BadRequestError('Falta el ID de la sucursal en la ruta')
  }
  return venueId
}

/**
 * Un `YYYY-MM-DD` que Zod coerciona llega aqui como MEDIANOCHE UTC. Si se pasa tal cual a la
 * consulta, pedir un solo dia (`dateFrom === dateTo`) produce una ventana de CERO milisegundos
 * y todo sale en 0 — fue el bug de las tarjetas de Reservaciones (27-ago-2026). Un dia civil
 * pelon pertenece a la zona del NEGOCIO, asi que se expande a [00:00, 23:59:59.999] de ESA zona.
 *
 * 🔴 Un INSTANTE explicito (trae hora) se respeta tal cual: quien pidio un momento exacto no
 * quiere el dia entero.
 */
const esDiaCivil = (d: Date) => d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0 && d.getUTCMilliseconds() === 0

async function venueTimezoneOf(venueId: string): Promise<string> {
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
  return venue?.timezone ?? DEFAULT_TIMEZONE
}

function expandirDiaCivil(fecha: Date, tz: string, borde: 'inicio' | 'fin'): Date {
  if (!esDiaCivil(fecha)) return fecha
  const dia = fecha.toISOString().slice(0, 10)
  return fromZonedTime(`${dia}T${borde === 'inicio' ? '00:00:00.000' : '23:59:59.999'}`, tz)
}

/**
 * GET /venues/:venueId/reservations
 */
export async function getReservations(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const { page, pageSize, channels, ...filters } = req.query as any

    // Parse multi-select `channels` (comma-separated) into array to override single `channel`
    if (typeof channels === 'string' && channels.length > 0) {
      const list = channels
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
      if (list.length > 0) {
        filters.channel = list
      }
    }

    if (filters.dateFrom || filters.dateTo) {
      const tz = await venueTimezoneOf(venueId)
      if (filters.dateFrom) filters.dateFrom = expandirDiaCivil(new Date(filters.dateFrom), tz, 'inicio')
      if (filters.dateTo) filters.dateTo = expandirDiaCivil(new Date(filters.dateTo), tz, 'fin')
    }

    const result = await reservationService.getReservations(venueId, filters, page, pageSize)
    res.json(result)
  } catch (error) {
    next(error)
  }
}

/**
 * POST /venues/:venueId/reservations
 */
export async function createReservation(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const { userId } = (req as any).authContext
    const { windowSemantics, allowOverCapacity, checkDuplicates, allowDuplicate, ...reservationInput } = req.body

    const reservation = await reservationService.createReservation(
      venueId,
      (await veElContacto(req)) ? reservationInput : await conContactoDeLaFicha(venueId, reservationInput),
      {
        writeOrigin: 'DASHBOARD',
        ...(windowSemantics === 'base' ? { windowSemantics } : {}),
        ...(allowOverCapacity === true ? { allowOverCapacity: true } : {}),
        ...(checkDuplicates === true ? { checkDuplicates: true } : {}),
        ...(allowDuplicate === true ? { allowDuplicate: true } : {}),
      },
      userId,
    )
    res.status(201).json(reservation)
  } catch (error) {
    next(error)
  }
}

/**
 * GET /venues/:venueId/reservations/stats
 */
export async function getStats(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const { dateFrom, dateTo } = req.query as any

    const tz = await venueTimezoneOf(venueId)
    const desde = expandirDiaCivil(new Date(dateFrom), tz, 'inicio')
    const hasta = expandirDiaCivil(new Date(dateTo), tz, 'fin')

    const stats = await reservationService.getReservationStats(venueId, desde, hasta)
    res.json(stats)
  } catch (error) {
    next(error)
  }
}

/**
 * GET /venues/:venueId/reservations/calendar
 */
export async function getCalendar(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const { dateFrom, dateTo, groupBy, allStatuses } = req.query as any

    const tz = await venueTimezoneOf(venueId)
    const from = expandirDiaCivil(new Date(dateFrom), tz, 'inicio')
    const to = expandirDiaCivil(new Date(dateTo), tz, 'fin')

    const result = await reservationService.getReservationsCalendar(venueId, from, to, groupBy, {
      todosLosEstados: allStatuses === '1' || allStatuses === 'true',
    })
    res.json(result)
  } catch (error) {
    next(error)
  }
}

/**
 * GET /venues/:venueId/reservations/availability
 */
export async function getAvailability(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const { date, duration, partySize, tableId, staffId, reservationId, productId, productIds, includeFull, includePast, windowSemantics } =
      req.query as any
    const settings = await getReservationSettings(venueId)

    let slotOptions: availabilityService.SlotOptions
    if (reservationId) {
      const reservation = await prisma.reservation.findFirst({
        where: { id: reservationId, venueId },
        select: { id: true, duration: true, assignedStaffId: true, productId: true, productIds: true, partySize: true },
      })
      if (!reservation) throw new NotFoundError('Reservación no encontrada')
      if (isStaffAware(settings) && reservation.assignedStaffId === null) {
        res.json({ date, slots: [] })
        return
      }
      const storedProductIds = reservationBookedProductIds(reservation)
      slotOptions = {
        fixedDurationMin: reservation.duration,
        partySize: partySize ? Number(partySize) : undefined,
        personasDeLaClienta: partySize ? Number(partySize) : reservation.partySize,
        tableId,
        staffId: reservation.assignedStaffId ?? undefined,
        productId: storedProductIds[0],
        productIds: storedProductIds,
        excludeReservationId: reservation.id,
        includeFull,
        windowSemantics,
        ignoreMinNotice: true, // D110: el panel es el personal
      }
    } else {
      const canonicalProducts = normalizeBookedProductIds({ productId, productIds })
      slotOptions = {
        duration: duration ? Number(duration) : undefined,
        partySize: partySize ? Number(partySize) : undefined,
        tableId,
        staffId,
        productId: canonicalProducts.leadProductId,
        productIds: canonicalProducts.productIds,
        includeFull,
        includePast,
        windowSemantics,
        ignoreMinNotice: true, // D110: el panel es el personal
      }
    }

    const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
    const slots = await availabilityService.getAvailableSlots(
      venueId,
      date,
      slotOptions,
      settings,
      venue?.timezone || 'America/Mexico_City',
    )
    res.json({ date, slots })
  } catch (error) {
    next(error)
  }
}

/**
 * GET /venues/:venueId/reservations/reserved-tables
 */
export async function getReservedTables(req: Request, res: Response, next: NextFunction) {
  try {
    const { reservationId, startsAt, duration, productId } = req.query as any
    const { tableIds } = await reservationService.mesasReservadas(resolveVenueId(req), {
      reservationId,
      startsAt: startsAt && new Date(startsAt),
      duration: duration && Number(duration),
      productId,
    })
    res.json({ tableIds })
  } catch (error) {
    next(error)
  }
}

/**
 * GET /venues/:venueId/reservations/:id
 */
export async function getReservation(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const { id } = req.params
    const reservation = await reservationService.getReservationById(venueId, id)
    res.json(reservation)
  } catch (error) {
    next(error)
  }
}

/**
 * PUT /venues/:venueId/reservations/:id
 */
export async function updateReservation(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const { userId } = (req as any).authContext
    const { id } = req.params
    const { allowOverCapacity, expectedStartsAt, expectedStaffId, expectedProductIds, ...data } = req.body

    const reservation = await reservationService.updateReservation(
      venueId,
      id,
      data,
      { writeOrigin: 'DASHBOARD', allowOverCapacity },
      userId,
      // De aquí el panel sólo manda a la persona (hz:15ec4b14:D14): el nombre lo mandan nada más las apps.
      { desdeLaApp: true, citaVista: { expectedStartsAt, expectedStaffId, expectedProductIds } },
    )
    res.json(reservation)
  } catch (error) {
    next(error)
  }
}

/**
 * hz:0e9fdf20:D4: `expectedStartsAt`, la hora de la cita que veía quien la canceló o la marcó «No asistió», haya dicho o no qué se hace con
 * su dinero. Sin ella (apps de antes), como siempre.
 */
const horaQueVeia = (req: Request) => fechaVista(req.body?.expectedStartsAt, horaDeLaCitaVista)
/** hz:0e9fdf20:D23: `expectedRequestedAt`, el `depositRequestedAt` que enseñaba la pantalla de quien lo quitó o mandó su liga. */
const anticipoQueVeia = (req: Request) => fechaVista(req.body?.expectedRequestedAt, anticipoVisto)

function fechaVista(valor: unknown, esquema: typeof horaDeLaCitaVista): Date | undefined {
  if (valor == null) return undefined
  const fecha = esquema.safeParse(valor)
  if (!fecha.success) throw new BadRequestError(fecha.error.issues[0].message)
  return new Date(fecha.data)
}

/**
 * DELETE /venues/:venueId/reservations/:id → CANCELLED
 *
 * hz:0e9fdf20:D4, los dos opcionales:
 * - `deposit` (`REFUND`, `KEEP` o `SETTLED`): qué se hace con lo que el CLIENTE ya pagó. Sin él, se cancela y queda sin decidir.
 * - `expectedStartsAt` (ISO): la hora de la cita que enseñaba la pantalla. Si la reagendaron, 409 `APPOINTMENT_TIME_CHANGED`
 *   y no cambia nada. Repetir lo ya hecho contesta lo ya hecho.
 */
export async function deleteReservation(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const { userId } = (req as any).authContext
    const { id } = req.params
    // La razón que tecleó el personal (panel o POS). Las apps ya publicadas pueden no mandar nada: se acepta cualquier cuerpo y una
    // razón demasiado larga se recorta, para que cancelar nunca falle por una nota.
    const razon = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 1000) : ''

    const reservation = await reservationService.cancelReservation(venueId, id, userId, razon || 'Cancelada por el personal', {
      deposit: leerDecision(req.body?.deposit),
      startsAtVisto: horaQueVeia(req),
    })
    res.json(reservation)
  } catch (error) {
    next(error)
  }
}

/** hz:0e9fdf20:D1: quien toca contesta «¿Qué pasó en la caja?». Las apps publicadas no lo mandan y siguen igual. */
const contestaLaPregunta = (req: Request) => req.body?.answersDepositQuestion === true

/** Ya quedó guardado: si la relectura falla, un 500 haría que RECEPCIÓN lo repitiera (hz:0e9fdf20:D1). */
const laFichaDespuesDe = <T extends { id: string; venueId: string }>(guardada: T) =>
  reservationService.getReservationById(guardada.venueId, guardada.id).catch(error => {
    logger.warn('[ANTICIPO] Guardado, pero no se pudo releer la ficha', { reservationId: guardada.id, error })
    return guardada
  })

/**
 * POST /venues/:venueId/reservations/:id/deposit-request (hz:0e9fdf20:D1)
 */
export async function requestDeposit(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const { userId } = (req as any).authContext
    const { id } = req.params

    const guardada = await pedirAnticipo({ venueId, reservationId: id, amount: req.body.amount, staffId: userId })
    const whatsapp = req.body.sendWhatsApp ? await mandarLigaDelAnticipo({ venueId, reservationId: id, staffId: userId }) : 'NOT_SENT'
    const reservation = await laFichaDespuesDe(guardada)
    res.json({ reservation, payUrl: reservation.depositPayUrl, whatsapp })
  } catch (error) {
    next(error)
  }
}

/**
 * POST /venues/:venueId/reservations/:id/deposit-request/send (hz:0e9fdf20:D1) → `{ whatsapp, reservation }`
 * `expectedRequestedAt` (ISO, opcional): si ya es otro anticipo, 409 `DEPOSIT_REQUEST_CHANGED`.
 */
export async function sendDepositLink(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const { userId } = (req as any).authContext
    const a = { venueId, reservationId: req.params.id, staffId: userId, pedidoEl: anticipoQueVeia(req) }
    const whatsapp = await reenviarLigaDelAnticipo(a)
    // D23: cómo quedó la cita, con la hora en que salió: la caja no la supone. Si no se pudo releer, el mensaje ya salió: no es un error.
    const reservation = await reservationService.getReservationById(venueId, a.reservationId).catch(() => null)
    res.json({ whatsapp, reservation })
  } catch (error) {
    next(error)
  }
}

/**
 * DELETE /venues/:venueId/reservations/:id/deposit-request (hz:0e9fdf20:D1)
 * `expectedRequestedAt` (ISO, opcional): si ya es otro anticipo, 409 `DEPOSIT_REQUEST_CHANGED`.
 */
export async function removeDepositRequest(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const { userId } = (req as any).authContext
    const a = { venueId, reservationId: req.params.id, staffId: userId, pedidoEl: anticipoQueVeia(req) }
    res.json({ reservation: await laFichaDespuesDe(await quitarAnticipo(a)) })
  } catch (error) {
    next(error)
  }
}

/**
 * POST /venues/:venueId/reservations/:id/deposit-request/refund (hz:0e9fdf20:D1)
 */
export async function refundDepositRequest(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const { userId } = (req as any).authContext
    const answersDepositQuestion = contestaLaPregunta(req)
    const source = deriveCheckInSource(req.headers['x-device-platform'])
    const guardada = await devolverAnticipo({ venueId, reservationId: req.params.id, staffId: userId, answersDepositQuestion, source })
    res.json({ reservation: await laFichaDespuesDe(guardada) })
  } catch (error) {
    next(error)
  }
}

/**
 * POST /venues/:venueId/reservations/:id/deposit-request/received (hz:0e9fdf20:D24) → `{ reservation, cashEvent }`
 * El CLIENTE lo dejó en la caja. `cashEvent`: el movimiento de caja, para el corte de ese aparato; `null` si fue por transferencia.
 */
export async function receiveDeposit(req: Request, res: Response, next: NextFunction) {
  try {
    const { amount, paidWith, cashSessionId, expectedRequestedAt } = req.body
    const { cita, cashEvent } = await recibirAnticipo({
      venueId: resolveVenueId(req),
      reservationId: req.params.id,
      staffId: (req as any).authContext.userId,
      amount,
      paidWith,
      cashSessionId,
      llave: req.get('idempotency-key')?.trim(),
      pedidoEl: expectedRequestedAt ? new Date(expectedRequestedAt) : null,
    })
    res.json({ reservation: await laFichaDespuesDe(cita), cashEvent: cashEvent && formatEvent(cashEvent) })
  } catch (error) {
    next(error)
  }
}

/**
 * POST /venues/:venueId/reservations/:id/deposit-request/pay-back (hz:0e9fdf20:D24) → `{ reservation, cashEvent }`
 * Un 200 quiere decir «entrégalo ahora»: sólo lo recibe el toque que lo registró, también si lo repite. Otro recibe 409 con quién lo devolvió.
 */
export async function payBackDeposit(req: Request, res: Response, next: NextFunction) {
  try {
    const { paidWith, cashSessionId, answersDepositQuestion } = req.body
    const { cita, cashEvent } = await devolverYDecir({
      venueId: resolveVenueId(req),
      reservationId: req.params.id,
      staffId: (req as any).authContext.userId,
      answersDepositQuestion,
      source: deriveCheckInSource(req.headers['x-device-platform']),
      enLaCaja: { paidWith, cashSessionId, llave: req.get('idempotency-key')?.trim() },
    })
    res.json({ reservation: await laFichaDespuesDe(cita), cashEvent: cashEvent ? formatEvent(cashEvent) : null })
  } catch (error) {
    next(error)
  }
}

/**
 * POST /venues/:venueId/reservations/:id/deposit-request/attempt-outcome (hz:0e9fdf20:D24) → `{ reservation, cashEvent }`
 * ¿Quedó registrado ese toque? 409 `DEPOSIT_ATTEMPT_DISCARDED` si no: ya tampoco puede quedar después.
 */
export async function depositAttemptOutcome(req: Request, res: Response, next: NextFunction) {
  try {
    const { cita, cashEvent } = await comoQuedoEsteToque({
      venueId: resolveVenueId(req),
      reservationId: req.params.id,
      staffId: (req as any).authContext.userId,
      action: req.body.movement === 'RECEIVED' ? RECIBIDO : DEVUELTO,
      llave: req.body.attemptKey,
    })
    res.json({ reservation: await laFichaDespuesDe(cita), cashEvent: cashEvent && formatEvent(cashEvent) })
  } catch (error) {
    next(error)
  }
}

/**
 * POST /venues/:venueId/reservations/:id/deposit-request/keep (hz:0e9fdf20:D4) · «El negocio se lo queda»
 */
export async function keepDeposit(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const { userId } = (req as any).authContext
    res.json({
      reservation: await laFichaDespuesDe(await quedarseConElDeposito({ venueId, reservationId: req.params.id, staffId: userId })),
    })
  } catch (error) {
    next(error)
  }
}

/**
 * POST /venues/:venueId/reservations/:id/deposit-request/settled (hz:0e9fdf20:D1) · «Le cobramos sólo lo que faltaba»
 */
export async function settleDepositRequest(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const { userId } = (req as any).authContext
    const source = deriveCheckInSource(req.headers['x-device-platform'])
    const guardada = await cobradoSoloLoQueFaltaba({ venueId, reservationId: req.params.id, staffId: userId, source })
    res.json({ reservation: await laFichaDespuesDe(guardada) })
  } catch (error) {
    next(error)
  }
}

/**
 * POST /venues/:venueId/reservations/:id/confirm
 */
export async function confirmReservation(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const { userId } = (req as any).authContext
    const { id } = req.params

    const reservation = await reservationService.confirmReservation(venueId, id, userId)
    res.json(reservation)
  } catch (error) {
    next(error)
  }
}

/**
 * POST /venues/:venueId/reservations/:id/check-in
 *
 * Fase 0.C: COUNTER — check-in puro (tx) + orden TPV fuera de la tx, respuesta PLANA
 * ({...reservation, services, orderId, orderCreated, orderError?}). `source` se deriva del
 * header `x-device-platform` que las apps ya mandan (ANDROID | IOS), nunca del body; un
 * JWT de staff jamás produce KIOSK. Bajo impersonación el impersonationGuard ya bloqueó
 * la escritura antes de llegar aquí.
 */
/**
 * POST /venues/:venueId/reservations/:id/check-in/undo  (D16)
 *
 * El kiosco es autoservicio: alguien va a tocar el nombre de al lado. Lo piden el panel y el POS («Deshacer llegada»). Responde
 * `{ outcome, reservation, cancelledOrder }`: la cuenta sin cobrar que abrió esa llegada y se canceló con ella, o null.
 */
export async function undoReservationCheckIn(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const { userId } = (req as any).authContext
    const { id } = req.params

    const { deshecho: _paraElAsistente, ...result } = await deshacerLlegada({
      reservationId: id,
      venueId,
      actor: { type: 'HUMAN', staffId: userId },
      source: deriveCheckInSource(req.headers['x-device-platform']),
      now: new Date(),
      reason: req.body?.reason || undefined,
      llegadaVista: req.body?.expectedCheckedInAt ? new Date(req.body.expectedCheckedInAt) : undefined,
      sinPermisoDeCancelar: (req as any).sinPermisoDeCancelarCuentas === true,
    })
    res.json(result)
  } catch (error) {
    next(error)
  }
}

export async function checkInReservation(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const { userId } = (req as any).authContext
    const { id } = req.params

    const result = await checkInReservationAndOpenOrder({
      reservationId: id,
      venueId,
      actor: { type: 'HUMAN', staffId: userId },
      source: deriveCheckInSource(req.headers['x-device-platform']),
      now: new Date(),
      // La llave del toque del POS: con ella la reserva reconoce que es el mismo.
      opId: req.get('Idempotency-Key')?.trim().slice(0, 128) || undefined,
      answersDepositQuestion: contestaLaPregunta(req),
    })
    res.json(result)
  } catch (error) {
    next(error)
  }
}

/**
 * POST /venues/:venueId/reservations/:id/complete
 */
export async function completeReservation(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const { id } = req.params
    const { userId } = (req as any).authContext
    const reservation = await reservationService.completeReservation(venueId, id, userId)
    res.json(reservation)
  } catch (error) {
    next(error)
  }
}

/**
 * POST /venues/:venueId/reservations/:id/no-show
 *
 * hz:0e9fdf20:D4: recibe `deposit` (`REFUND` o `KEEP`) y `expectedStartsAt`, igual que al cancelar.
 */
export async function markNoShow(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const { userId } = (req as any).authContext
    const { id } = req.params

    // hz:0e9fdf20:D4: decidir sobre su dinero pide el permiso de cancelar citas. Quien no lo tiene la marca, y queda sin decidir.
    const dicho = leerDecision(req.body?.deposit)
    const deposit =
      dicho && dicho !== 'SETTLED' && (await staffHasPermissionInVenue({ staffId: userId, venueId, permission: 'reservations:cancel' }))
        ? dicho
        : undefined

    const reservation = await reservationService.markNoShow(venueId, id, userId, {
      answersDepositQuestion: contestaLaPregunta(req),
      deposit,
      startsAtVisto: horaQueVeia(req),
    })
    res.json(reservation)
  } catch (error) {
    next(error)
  }
}

/**
 * GET /venues/:venueId/reservations/:id/no-show/undo  (D4)
 *
 * Qué revertiría «Sí llegó», sin escribir. 409 con su `code` si no aplica (no es NO_SHOW) o si vino de un pase.
 */
export async function previewReservationNoShowUndo(req: Request, res: Response, next: NextFunction) {
  try {
    const plan = await previewUndoNoShow(prisma, resolveVenueId(req), req.params.id, new Date())
    res.json({ plan })
  } catch (error) {
    next(error)
  }
}

/**
 * POST /venues/:venueId/reservations/:id/no-show/undo  (D4 — «Sí llegó»)
 *
 * Mismo molde que `undoReservationCheckIn`. 🔴 `prisma.$transaction` normal (READ COMMITTED), nunca
 * `withSerializableRetry`: `undoNoShow` lee lo que `markNoShow` confirmó después de esperar el candado.
 * El aviso a gerentes sale DESPUÉS del commit y sin esperarlo (correo por Resend); nunca lanza.
 */
export async function undoReservationNoShow(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const { userId } = (req as any).authContext
    const quien = {
      reservationId: req.params.id,
      venueId,
      actor: { type: 'HUMAN' as const, staffId: userId },
      source: deriveCheckInSource(req.headers['x-device-platform']),
    }
    const result = await prisma.$transaction(tx =>
      undoNoShow(tx, {
        ...quien,
        now: new Date(),
        reason: req.body?.reason || undefined,
      }),
    )
    if (result.outcome === 'UNDONE') void afterNoShowCorrection(result.correction.id)
    res.json({ ...result, ...(await abrirCuentaDelAnticipo(quien, result)) })
  } catch (error) {
    next(error)
  }
}

/**
 * POST /venues/:venueId/reservations/:id/no-show/undo/resolve  (D4 — «Marcar resuelto»)
 */
export async function resolveReservationNoShowCorrection(req: Request, res: Response, next: NextFunction) {
  try {
    const { userId } = (req as any).authContext
    const source = deriveCheckInSource(req.headers['x-device-platform'])
    res.json(await resolveNoShowCorrection(resolveVenueId(req), req.params.id, userId, req.body?.note || undefined, source))
  } catch (error) {
    next(error)
  }
}

/**
 * POST /venues/:venueId/reservations/:id/reschedule-class — cambia una reserva de clase a otra clase del mismo servicio: cancela la
 * vieja y reserva la nueva en un paso, y responde la NUEVA (hz:ea4f509b:D2). Mismo permiso que «Reagendar».
 */
export async function rescheduleClassReservation(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const { userId } = (req as any).authContext
    const { classSessionId, spotIds, expectedStartsAt, changeKey } = req.body
    const reservation = await reservationService.rescheduleClassReservation({
      venueId,
      reservationId: req.params.id,
      newClassSessionId: classSessionId,
      newSpotIds: spotIds,
      rescheduledBy: userId,
      audiencia: 'PERSONAL',
      // Codex r5 #6: la hora de la clase que enseñó el panel al elegirla.
      startsAtEsperado: expectedStartsAt ? new Date(expectedStartsAt) : undefined,
      llaveDelCambio: changeKey,
    })
    res.json(reservation)
  } catch (error) {
    next(error)
  }
}

/**
 * POST /venues/:venueId/reservations/:id/spots — cambia de lugar en la MISMA clase: sigue siendo la misma reserva, con su código, su pago y
 * su clase del paquete (hz:02940462:D1). Mismo permiso que «Reagendar».
 */
export async function changeReservationSpots(req: Request, res: Response, next: NextFunction) {
  try {
    const { userId } = (req as any).authContext
    const { spotIds, previousSpotIds } = req.body
    res.json(
      await cambiarLugarEnLaClase({
        venueId: resolveVenueId(req),
        reservationId: req.params.id,
        spotIds,
        previousSpotIds,
        staffId: userId,
      }),
    )
  } catch (error) {
    next(error)
  }
}

/**
 * POST /venues/:venueId/reservations/:id/reschedule
 *
 * hz:4088e050:D6: `expectedStartsAt` y `expectedEndsAt` (ISO, opcionales): el horario que enseñaba la pantalla de la que se partió. Si alguien
 * ya se lo cambió, 409 `APPOINTMENT_TIME_CHANGED` con el de hoy: no se guarda ni se avisa al cliente.
 * hz:4088e050:D3: `duration` (minutos, opcional): la que eligió la persona. Sin ella, donde se agenda por profesionista la cita dura lo mismo.
 */
export async function rescheduleReservation(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const { userId } = (req as any).authContext
    const { id } = req.params
    const { startsAt, endsAt, duration, notificationChannel, customMessage, allowOverCapacity, expectedStartsAt, expectedEndsAt } = req.body

    const reservation = await reservationService.rescheduleReservation(
      venueId,
      id,
      {
        // Tal cual: una hora sin zona es hora del negocio y la convierte el servicio con la zona del venue.
        startsAt,
        endsAt,
        duration,
        notificationChannel,
        customMessage,
        expectedStartsAt: expectedStartsAt ? new Date(expectedStartsAt) : undefined,
        expectedEndsAt: expectedEndsAt ? new Date(expectedEndsAt) : undefined,
      },
      { writeOrigin: 'DASHBOARD', allowOverCapacity },
      userId,
    )
    res.json(reservation)
  } catch (error) {
    next(error)
  }
}

/**
 * GET /venues/:venueId/reservations/settings
 */
export async function getSettings(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const settings = await getReservationSettings(venueId)
    // Computed capability flag so the settings UI can disable the deposit/upfront
    // toggles + show the "connect an e-commerce provider" banner. Computed here
    // (low-frequency admin endpoint) instead of in getReservationSettings to keep
    // the hot booking paths free of an extra merchant lookup.
    const canChargeOnline = await canVenueChargeOnline(venueId)
    // hz:dfe25992:D22: con qué se topan las reservas de mesa en línea, para que Ajustes lo explique. Son datos y no un veredicto: la
    // pantalla sabe lo que el DUEÑO está cambiando y todavía no guarda.
    const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { type: true } })
    const mesasEnLinea = recibeMesas(venue?.type) ? await resumenDeMesas(prisma, venueId) : undefined
    // hz:0e9fdf20:D23: si la caja ofrece «Pedir anticipo» al crear una cita.
    const depositRequestsOffered = SE_OFRECE_PEDIR_ANTICIPO && canChargeOnline
    const operatingHours = soloLaSemana(settings.operatingHours)
    const specialDates = fechasDe(settings.operatingHours)
    // hz:15ec4b14:D14: para que Ajustes diga cuáles faltan antes de que el guardado los rechace.
    const servicesWithoutStaff = await serviciosSinNadie(prisma, venueId)
    // hz:d3f49dab:D1: lo que hoy ven las cajas, lo haya decidido alguien o no.
    const calendarInPos = (await calendarioEnLaCaja(venueId)) ?? false
    res.json({
      ...settings,
      operatingHours,
      specialDates,
      canChargeOnline,
      depositRequestsOffered,
      servicesWithoutStaff,
      calendarInPos,
      ...(mesasEnLinea ? { mesasEnLinea } : {}),
    })
  } catch (error) {
    next(error)
  }
}

/**
 * PUT /venues/:venueId/reservations/settings
 */
export async function updateSettings(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const updated = await updateReservationSettings(venueId, req.body)
    res.json(updated)
  } catch (error) {
    next(error)
  }
}

/** GET /venues/:venueId/reservations/special-dates — las fechas con su propio horario, de hoy en adelante. */
export async function getSpecialDates(req: Request, res: Response, next: NextFunction) {
  try {
    res.json(await verFechasEspeciales(resolveVenueId(req)))
  } catch (error) {
    next(error)
  }
}

/** POST /venues/:venueId/reservations/special-dates/preview — lo que contestaría al guardar o quitar, sin guardar nada. */
export async function previewSpecialDates(req: Request, res: Response, next: NextFunction) {
  try {
    const { from, to, remove, enabled, ranges } = req.body
    const { userId } = (req as any).authContext
    const horario = remove ? null : { enabled, ranges }
    res.json(await ponerFechasEspeciales({ venueId: resolveVenueId(req), from, to, horario, soloVer: true, staffId: userId }))
  } catch (error) {
    next(error)
  }
}

/** PUT /venues/:venueId/reservations/special-dates — cierra esos días o les pone su propio horario. */
export async function setSpecialDates(req: Request, res: Response, next: NextFunction) {
  try {
    const { from, to, enabled, ranges, version } = req.body
    const { userId } = (req as any).authContext
    res.json(
      await ponerFechasEspeciales({ venueId: resolveVenueId(req), from, to, horario: { enabled, ranges }, version, staffId: userId }),
    )
  } catch (error) {
    next(error)
  }
}

/** DELETE /venues/:venueId/reservations/special-dates?from=&to= — esos días vuelven a su horario de la semana. */
export async function removeSpecialDates(req: Request, res: Response, next: NextFunction) {
  try {
    const { from, to, version } = req.query as { from: string; to?: string; version?: string }
    const { userId } = (req as any).authContext
    res.json(await ponerFechasEspeciales({ venueId: resolveVenueId(req), from, to, horario: null, version, staffId: userId }))
  } catch (error) {
    next(error)
  }
}

/**
 * GET /venues/:venueId/reservations/branding/config
 * Returns the merged reservation branding (accentColor resolved from primaryColor).
 */
export async function getReservationBranding(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const branding = await reservationBrandingService.getReservationBranding(venueId)
    res.json(branding)
  } catch (error) {
    next(error)
  }
}

/**
 * PUT /venues/:venueId/reservations/branding/config
 */
export async function updateReservationBranding(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const { userId } = (req as any).authContext
    const branding = await reservationBrandingService.updateReservationBranding(venueId, req.body, userId)
    res.json(branding)
  } catch (error) {
    next(error)
  }
}

/** GET /venues/:venueId/reservations/staff/:staffVenueId/schedule */
export async function getStaffSchedule(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const result = await staffScheduleService.getStaffSchedule(venueId, req.params.staffVenueId)
    res.status(200).json(result)
  } catch (error) {
    next(error)
  }
}

/** PUT /venues/:venueId/reservations/staff/:staffVenueId/schedule */
export async function replaceStaffSchedule(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const { userId } = (req as any).authContext
    const result = await staffScheduleService.replaceStaffSchedule(venueId, req.params.staffVenueId, req.body, userId)
    res.status(200).json(result)
  } catch (error) {
    next(error)
  }
}

/** GET /venues/:venueId/reservations/products/:productId/staff */
export async function getProductStaff(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const result = await productStaffService.getProductStaff(venueId, req.params.productId, true)
    res.status(200).json(result)
  } catch (error) {
    next(error)
  }
}

/** PUT /venues/:venueId/reservations/products/:productId/staff */
export async function replaceProductStaff(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const { userId } = (req as any).authContext
    const { staffVenueIds, expectedStaffVenueIds } = req.body
    const result = await productStaffService.replaceProductStaff(
      venueId,
      req.params.productId,
      staffVenueIds,
      userId,
      expectedStaffVenueIds,
    )
    res.status(200).json(result)
  } catch (error) {
    next(error)
  }
}
