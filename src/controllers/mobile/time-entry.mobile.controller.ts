/**
 * Mobile Time Entry Controller
 *
 * Time clock endpoints for mobile apps (iOS, Android).
 * PIN-based identification - no JWT required for time clock operations.
 */

import { NextFunction, Request, Response } from 'express'
import { z } from 'zod'
import logger from '../../config/logger'
import AppError, { BadRequestError } from '../../errors/AppError'
import { readDeviceIdentityFromRequest } from '../../middlewares/registerDevice.middleware'
import { firmaParaLaCaja, registrarChecadaDelPos, registrarChecadasDelPos } from '../../services/mobile/checadorDelPos.service'
import * as timeEntryService from '../../services/mobile/time-entry.mobile.service'
import { esCuid, huellaDelCuerpo, marcarSiElPinAcerto } from '../../services/mobile/dactilar/pinDeLaHuella'

/**
 * El PIN llega del cuerpo sin esquema y va directo al `where` de Prisma: un objeto como
 * `{ not: null }` se volvía un filtro que identificaba a cualquiera (auditoría 2026-09-30).
 */
const isPinText = (pin: unknown): pin is string => typeof pin === 'string' && pin.length > 0

/**
 * Identify staff by PIN and return their current status
 * @route POST /api/v1/mobile/venues/:venueId/time-clock/identify
 */
export const identifyByPin = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId } = req.params
    const { pin } = req.body

    if (!isPinText(pin)) {
      return res.status(400).json({
        success: false,
        message: 'PIN es requerido',
      })
    }

    // Huella en lugar del PIN (hz:45c542ef:D1): este controlador no gana Zod; lee `paraStaffVenueId` y `huellaRevision` a mano (otro tipo ⇒ 400).
    const result = await timeEntryService.identifyByPin(venueId, pin, huellaDelCuerpo(req.body))
    // Con ella, este aparato sube las checadas de esta persona aunque se vaya el internet (hz:45c542ef:D4). Opcional: sin aparato, no va.
    const firma = await firmaParaLaCaja(venueId, result.staff.id, readDeviceIdentityFromRequest(req)?.deviceUid)

    res.status(200).json({
      success: true,
      ...result,
      ...(firma && { firma }),
    })
  } catch (error) {
    // Un rechazo de huella con el PIN correcto no gasta intento: el limitador lo devuelve.
    marcarSiElPinAcerto(res, error)
    // Un AppError operacional (403 apagado, 401 PIN, 400 ya adentro) ya lo registra el handler
    // global como warn; duplicarlo aquí a nivel error llenaba las alertas de falsos incendios (Codex #6).
    if (!(error instanceof AppError)) logger.error('Error in identifyByPin controller:', error)
    next(error)
  }
}

/**
 * Registra una checada que la caja guardó con su llave (entrada, salida, inicio o fin de descanso): 201, o 200 si ya estaba.
 * @route POST /api/v1/mobile/venues/:venueId/time-clock/registrar
 */
export const registrar = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const checada = await registrarChecadaDelPos(req.params.venueId, req.body)
    res.status(checada.repetida ? 200 : 201).json({ success: true, ...checada })
  } catch (error) {
    next(error)
  }
}

/**
 * Lo que la caja tiene por subir de una persona, junto (hz:47a60776:D7): qué pasó con cada checada y, en la última, cómo quedó ella.
 * @route POST /api/v1/mobile/venues/:venueId/time-clock/registrar-juntas
 */
export const registrarJuntas = async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.json({ success: true, checadas: await registrarChecadasDelPos(req.params.venueId, req.body.checadas) })
  } catch (error) {
    next(error)
  }
}

/**
 * Clock in (identified by PIN)
 * @route POST /api/v1/mobile/venues/:venueId/time-clock/clock-in
 */
export const clockIn = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId } = req.params
    const { pin, jobRole, checkInPhotoUrl, checkInPhoto, latitude, longitude, accuracy, note } = req.body

    if (!isPinText(pin)) {
      return res.status(400).json({
        success: false,
        message: 'PIN es requerido',
      })
    }

    const timeEntry = await timeEntryService.clockIn({
      venueId,
      pin,
      huella: huellaDelCuerpo(req.body),
      jobRole,
      checkInPhotoUrl,
      checkInPhoto, // selfie del POS (base64, JPEG): la guarda el servidor en la caja fuerte privada
      latitude,
      longitude,
      accuracy,
      note,
    })

    res.status(201).json({
      success: true,
      timeEntry,
    })
  } catch (error) {
    // Un rechazo de huella con el PIN correcto no gasta intento: el limitador lo devuelve.
    marcarSiElPinAcerto(res, error)
    // Un AppError operacional (403 apagado, 401 PIN, 400 ya adentro) ya lo registra el handler
    // global como warn; duplicarlo aquí a nivel error llenaba las alertas de falsos incendios (Codex #6).
    if (!(error instanceof AppError)) logger.error('Error in clockIn controller:', error)
    next(error)
  }
}

/**
 * Clock out (identified by PIN)
 * @route POST /api/v1/mobile/venues/:venueId/time-clock/clock-out
 */
export const clockOut = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId } = req.params
    const { pin, checkOutPhotoUrl, latitude, longitude, accuracy, note, timeEntryId } = req.body

    if (!isPinText(pin)) {
      return res.status(400).json({
        success: false,
        message: 'PIN es requerido',
      })
    }
    // El turno que muestra la caja (opcional; Codex windows-arreglos r1 #2): un cuid, `null` o ausente. Va al `where`: otro tipo ⇒ 400.
    if (timeEntryId !== undefined && timeEntryId !== null && !esCuid(timeEntryId)) {
      throw new BadRequestError('El turno no es válido.')
    }

    const timeEntry = await timeEntryService.clockOut({
      venueId,
      pin,
      huella: huellaDelCuerpo(req.body),
      ...(timeEntryId ? { timeEntryId } : {}),
      checkOutPhotoUrl,
      latitude,
      longitude,
      accuracy,
      note,
    })

    res.status(200).json({
      success: true,
      timeEntry,
    })
  } catch (error) {
    // Un rechazo de huella con el PIN correcto no gasta intento: el limitador lo devuelve.
    marcarSiElPinAcerto(res, error)
    // «Ese turno ya se cerró» (Codex windows-arreglos r2 #2): la hora del cierre va también ARRIBA, junto a `code`, para que la caja
    // la lea sin depender de `lastEntry`. Campo nuevo y opcional: sin hora conocida, no va.
    if (error instanceof AppError && error.code === 'TURNO_YA_CERRADO') {
      const details = error.details as { clockOutTime?: string } | undefined
      return res.status(409).json({
        message: error.message,
        code: error.code,
        ...(details?.clockOutTime ? { clockOutTime: details.clockOutTime, details } : {}),
      })
    }
    // Un AppError operacional (403 apagado, 401 PIN, 400 ya adentro) ya lo registra el handler
    // global como warn; duplicarlo aquí a nivel error llenaba las alertas de falsos incendios (Codex #6).
    if (!(error instanceof AppError)) logger.error('Error in clockOut controller:', error)
    next(error)
  }
}

/**
 * Start break (identified by PIN)
 * @route POST /api/v1/mobile/venues/:venueId/time-clock/break/start
 */
export const startBreak = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId } = req.params
    const { pin, breakType } = req.body

    if (!isPinText(pin)) {
      return res.status(400).json({
        success: false,
        message: 'PIN es requerido',
      })
    }

    const llave = z.string().uuid().safeParse(req.body.llave).data
    const result = await timeEntryService.startBreak(venueId, pin, breakType, huellaDelCuerpo(req.body), llave)

    res.status(200).json({
      success: true,
      timeEntry: result,
    })
  } catch (error) {
    // Un rechazo de huella con el PIN correcto no gasta intento: el limitador lo devuelve.
    marcarSiElPinAcerto(res, error)
    // Un AppError operacional (403 apagado, 401 PIN, 400 ya adentro) ya lo registra el handler
    // global como warn; duplicarlo aquí a nivel error llenaba las alertas de falsos incendios (Codex #6).
    if (!(error instanceof AppError)) logger.error('Error in startBreak controller:', error)
    next(error)
  }
}

/**
 * End break (identified by PIN)
 * @route POST /api/v1/mobile/venues/:venueId/time-clock/break/end
 */
export const endBreak = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId } = req.params
    const { pin } = req.body

    if (!isPinText(pin)) {
      return res.status(400).json({
        success: false,
        message: 'PIN es requerido',
      })
    }

    const result = await timeEntryService.endBreak(venueId, pin, huellaDelCuerpo(req.body))

    res.status(200).json({
      success: true,
      timeEntry: result,
    })
  } catch (error) {
    // Un rechazo de huella con el PIN correcto no gasta intento: el limitador lo devuelve.
    marcarSiElPinAcerto(res, error)
    // Un AppError operacional (403 apagado, 401 PIN, 400 ya adentro) ya lo registra el handler
    // global como warn; duplicarlo aquí a nivel error llenaba las alertas de falsos incendios (Codex #6).
    if (!(error instanceof AppError)) logger.error('Error in endBreak controller:', error)
    next(error)
  }
}
