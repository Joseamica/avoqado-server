import { NextFunction, Request, Response } from 'express'
import { z } from 'zod'
import { BadRequestError, ConflictError, UnauthorizedError } from '../../errors/AppError'

import { exigirTerminalDeLaSucursal } from '../../services/tpv/firmaDeAutor.service'
import * as shiftTpvService from '../../services/tpv/shift.tpv.service'
import { ipDelCliente } from '@/utils/clientIp'

const openOperationSchema = z.object({
  operationId: z
    .string({ required_error: 'operationId es requerido', invalid_type_error: 'operationId debe ser texto' })
    .regex(/^c[a-z0-9]{24}$/, 'operationId debe ser un cuid v1 válido'),
  localId: z
    .string({ required_error: 'localId es requerido', invalid_type_error: 'localId debe ser texto' })
    .regex(/^c[a-z0-9]{24}$/, 'localId debe ser un cuid v1 válido'),
  openedAt: z
    .string({ invalid_type_error: 'openedAt debe ser una fecha ISO-8601 válida' })
    .datetime({ offset: true, message: 'openedAt debe ser una fecha ISO-8601 válida' })
    .optional(),
  isOfflineReplay: z.boolean({ invalid_type_error: 'isOfflineReplay debe ser verdadero o falso' }).optional().default(false),
  startingCash: z
    .number({ required_error: 'El fondo inicial es requerido', invalid_type_error: 'El fondo inicial debe ser un número' })
    .finite('El fondo inicial debe ser un número finito')
    .nonnegative('El fondo inicial no puede ser negativo')
    .max(99_999_999.99, 'El fondo inicial supera el máximo permitido'),
  stationId: z.string({ invalid_type_error: 'stationId debe ser texto' }).max(200, 'stationId es demasiado largo').optional(),
  staffId: z.string({ invalid_type_error: 'staffId debe ser texto' }).max(100, 'staffId es demasiado largo').optional(),
})

const closeOperationSchema = z.object({
  operationId: openOperationSchema.shape.operationId,
  closedAtLocal: z
    .string({ invalid_type_error: 'closedAtLocal debe ser una fecha ISO-8601 válida' })
    .datetime({ offset: true, message: 'closedAtLocal debe ser una fecha ISO-8601 válida' })
    .optional(),
  isOfflineReplay: openOperationSchema.shape.isOfflineReplay,
  openingOperationId: openOperationSchema.shape.operationId.optional(),
  cashDrawerSessionId: openOperationSchema.shape.operationId.optional(),
  staffId: openOperationSchema.shape.staffId,
})

/** Permisos 4d-3: la autorización del gerente para cerrar ESTA caja (el token que le dio su PIN). */
const autorizacionDelCierreSchema = z.object(
  {
    token: z
      .string({ invalid_type_error: 'El token de la autorización debe ser texto' })
      .min(1, 'Falta el token')
      .max(100, 'Token inválido'),
  },
  { invalid_type_error: 'La autorización del cierre no tiene la forma correcta' },
)

/**
 * Open a new shift for a venue
 * Can work with both integrated POS and standalone mode
 */
export async function openShift(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const orgId = req.authContext?.orgId
    const venueId: string = req.params.venueId

    // Extract data from request body
    const { staffId, startingCash, stationId } = req.body

    if (['operationId', 'localId', 'openedAt', 'isOfflineReplay'].some(key => req.body[key] !== undefined)) {
      const parsed = openOperationSchema.safeParse(req.body)
      if (!parsed.success) throw new BadRequestError(parsed.error.issues.map(issue => issue.message).join('; '))
      const data = parsed.data
      if (data.operationId !== data.localId) {
        throw new ConflictError('operationId y localId deben identificar la misma apertura', 'SHIFT_OPERATION_CONTRACT_MISMATCH')
      }
      const actor = req.authContext?.userId
      const terminalSerial = req.authContext?.terminalSerialNumber
      if (!actor || !terminalSerial) throw new UnauthorizedError('Se requiere una persona y una terminal autenticadas para esta apertura')
      await exigirTerminalDeLaSucursal(req, venueId)
      const shift = await shiftTpvService.openShiftForVenue(venueId, actor, data.startingCash, data.stationId, orgId, {
        operationId: data.operationId,
        localId: data.localId,
        openedAt: data.openedAt ? new Date(data.openedAt) : undefined,
        isOfflineReplay: data.isOfflineReplay,
        terminalSerial,
        declaredStaffId: data.staffId,
      })
      res.status(201).json({ success: true, data: shift })
      return
    }

    // Validate required fields
    if (!staffId) {
      res.status(400).json({
        success: false,
        message: 'staffId is required',
      })
      return
    }

    // Call service to handle the shift opening
    const shift = await shiftTpvService.openShiftForVenue(venueId, staffId, startingCash || 0, stationId, orgId)

    res.status(201).json({
      success: true,
      data: shift,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Close an existing shift for a venue
 * Can work with both integrated POS and standalone mode
 */
export async function closeShift(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const orgId = req.authContext?.orgId
    const venueId: string = req.params.venueId
    const shiftId: string = req.params.shiftId
    const body = req.body ?? {}
    let operation: shiftTpvService.ShiftCloseRequestContext['operation']
    if (
      ['operationId', 'closedAtLocal', 'isOfflineReplay', 'openingOperationId', 'cashDrawerSessionId'].some(key => body[key] !== undefined)
    ) {
      const parsed = closeOperationSchema.safeParse(body)
      if (!parsed.success) throw new BadRequestError(parsed.error.issues.map(issue => issue.message).join('; '))
      const actor = req.authContext?.userId
      const terminalSerial = req.authContext?.terminalSerialNumber
      if (!actor || !terminalSerial) throw new UnauthorizedError('Se requiere una persona y una terminal autenticadas para este cierre')
      await exigirTerminalDeLaSucursal(req, venueId)
      operation = { ...parsed.data, terminalSerial, declaredStaffId: parsed.data.staffId }
    }
    // Permisos 4d-3: con la autorización de un gerente, el cierre tiene que traer su contrato completo y a la cajera (Codex plan r4 #1).
    let autorizacionDelCierre: { token: string } | undefined
    // `null` cuenta como ausente: un cliente que manda los nulos no pierde su cierre normal.
    if (body.autorizacionDelCierre != null) {
      const parsed = autorizacionDelCierreSchema.safeParse(body.autorizacionDelCierre)
      if (!parsed.success) throw new BadRequestError(parsed.error.issues.map(issue => issue.message).join('; '))
      if (!operation || !operation.declaredStaffId)
        throw new BadRequestError('El cierre con autorización del gerente necesita su operación y la persona que contó')
      autorizacionDelCierre = parsed.data
    }

    // Forward the body without inventing zero declarations. The service owns the additive
    // reconciliation contract and keeps legacy Desktop/TPV shapes separate.
    const result = await shiftTpvService.closeShiftForVenueWithResult(venueId, shiftId, req.body ?? {}, {
      orgId,
      actorStaffId: req.authContext?.userId,
      ipAddress: ipDelCliente(req),
      userAgent: req.headers['user-agent'],
      ...(operation ? { operation } : {}),
      ...(autorizacionDelCierre ? { autorizacionDelCierre } : {}),
    })

    // Permisos 4d-3 (Codex código r1 #2): con el PIN, el comprobante sin cifras (la TPV sólo lee la caja y su estado).
    if (autorizacionDelCierre && result.operation) {
      const comprobante = shiftTpvService.comprobanteSinCifras(result)
      res
        .status(200)
        .json({ success: true, data: comprobante.shift, reconciliation: comprobante.reconciliation, operation: comprobante.operation })
      return
    }
    res.status(200).json({
      success: true,
      data: result.shift,
      reconciliation: result.reconciliation,
      ...(result.operation ? { operation: result.operation } : {}),
    })
  } catch (error) {
    next(error)
  }
}

export async function getShiftOperation(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const parsed = openOperationSchema.shape.operationId.safeParse(req.params.operationId)
    if (!parsed.success) throw new BadRequestError(parsed.error.issues.map(issue => issue.message).join('; '))
    const terminalSerial = req.authContext?.terminalSerialNumber
    const actorStaffId = req.authContext?.userId
    if (!terminalSerial || !actorStaffId)
      throw new UnauthorizedError('Se requiere una persona y una terminal autenticadas para consultar esta operación')
    // Permisos 4d-3: tras una respuesta perdida, quien no lee turnos consulta su cierre con el token del PIN como prueba.
    // Un encabezado repetido llega como lista: no cuenta y se pide el permiso de siempre.
    const token = req.headers?.['x-autorizacion-del-cierre']
    const result = await shiftTpvService.getShiftOperationForVenue(
      req.params.venueId,
      parsed.data,
      terminalSerial,
      actorStaffId,
      ...(typeof token === 'string' ? [token.slice(0, 100)] : []),
    )
    res.status(200).json({ success: true, ...result })
  } catch (error) {
    next(error)
  }
}

export async function getCurrentShift(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const orgId = req.authContext?.orgId // 1. Extract from req (Controller)

    const venueId: string = req.params.venueId // 3. Extract from req (Controller, already validated)
    const posName: string | undefined = req.query.pos_name as string // 4. Extract optional pos_name

    // 5. Call service with clean data (Controller delegates)
    const shift = await shiftTpvService.getCurrentShift(venueId, orgId, posName)

    // 6. Send HTTP response (Controller)
    // Always wrap in {shift: ...} for consistency
    res.status(200).json({ shift: shift })
  } catch (error) {
    next(error) // 7. HTTP error handling (Controller)
  }
}

/** D24: cuál caja del negocio está abierta, sin cifras (`getShiftIdentity`). `known` ya viene validado como cuid. */
export async function getShiftIdentity(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const known = typeof req.query.known === 'string' ? req.query.known : undefined
    res.status(200).json(await shiftTpvService.getShiftIdentityParaLaSesion(req.authContext?.userId, req.params.venueId, known))
  } catch (error) {
    next(error)
  }
}

export async function getShifts(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const orgId = req.authContext?.orgId // 1. Extract from req (Controller)

    const venueId: string = req.params.venueId // 3. Extract from req (Controller, already validated)

    // 4. Extract query parameters with defaults
    const pageSize = Number(req.query.pageSize || '10')
    const pageNumber = Number(req.query.pageNumber || '1')

    // 5. Validate pagination parameters
    if (isNaN(pageSize) || isNaN(pageNumber) || pageSize <= 0 || pageNumber <= 0) {
      res.status(400).json({
        success: false,
        message: 'Invalid pagination parameters. pageSize and pageNumber must be positive numbers',
      })
      return
    }

    // 6. Extract filter parameters
    const filters = {
      staffId: req.query.staffId as string,
      startTime: req.query.startTime as string,
      endTime: req.query.endTime as string,
    }

    // 7. Call service with clean data (Controller delegates)
    const result = await shiftTpvService.getShifts(venueId, pageSize, pageNumber, filters, orgId)

    // 8. Send HTTP response (Controller)
    res.status(200).json({
      success: true,
      data: result.data,
      meta: result.meta,
    })
  } catch (error) {
    next(error) // 9. HTTP error handling (Controller)
  }
}

export async function getShiftsSummary(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const orgId = req.authContext?.orgId // 1. Extract from req (Controller)

    const venueId: string = req.params.venueId // 3. Extract from req (Controller, already validated)

    // 4. Extract filter parameters
    const filters = {
      staffId: req.query.staffId as string,
      startTime: req.query.startTime as string,
      endTime: req.query.endTime as string,
      soloCompletadasAlCorte: req.query.soloCompletadasAlCorte === 'true',
    }

    // 5. Call service with clean data (Controller delegates)
    const result = await shiftTpvService.getShiftsSummary(venueId, filters, orgId)

    // 6. Send HTTP response (Controller)
    res.status(200).json({
      success: true,
      data: result,
    })
  } catch (error) {
    next(error) // 7. HTTP error handling (Controller)
  }
}
