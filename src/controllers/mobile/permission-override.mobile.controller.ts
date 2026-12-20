/**
 * PIN de autorización de gerente — endpoint del override.
 *
 * Devuelve un token de UN uso para el permiso pedido. No ejecuta la acción: el
 * cliente reintenta su request original con `X-Permission-Override: <token>`.
 */

import { NextFunction, Request, Response } from 'express'
import prisma from '../../utils/prismaClient'
import logger from '../../config/logger'
import { logAction } from '../../services/dashboard/activity-log.service'
import {
  CajaNoAbiertaParaCerrarError,
  CierreSinQuienLoPideError,
  createPermissionOverride,
  OverrideDisabledError,
  OverrideInsufficientError,
  OverrideInvalidPinError,
} from '../../services/mobile/permission-override.mobile.service'
import { huellaDelCuerpo, marcarSiElPinAcerto } from '../../services/mobile/dactilar/pinDeLaHuella'

/**
 * @route POST /api/v1/mobile/venues/:venueId/permission-overrides
 */
export const createOverride = async (req: Request, res: Response, next: NextFunction) => {
  const { venueId } = req.params
  const { pin, permission, operationKey } = req.body as { pin: string; permission: string; operationKey?: string }

  try {
    // Quién estaba bloqueado. Es sólo para la bitácora: si no se resuelve, el
    // override procede igual — la autorización no depende de este dato.
    let requestedById: string | null = null
    const userId = (req as any).authContext?.userId
    if (userId) {
      const requester = await prisma.staffVenue
        .findUnique({ where: { staffId_venueId: { staffId: userId, venueId } }, select: { id: true } })
        .catch(() => null)
      requestedById = requester?.id ?? null
    }

    const result = await createPermissionOverride({
      venueId,
      pin,
      permission,
      requestedById,
      operationKey: operationKey ?? null,
      // Huella en lugar del PIN (hz:45c542ef:D1): null = lo de siempre. El esquema ya validó la forma.
      huella: huellaDelCuerpo(req.body),
    })

    logger.info('Override de permiso concedido', {
      venueId,
      permission,
      authorizedById: result.authorizedBy.id,
      requestedById,
    })

    return res.status(201).json({
      success: true,
      data: {
        token: result.token,
        expiresAt: result.expiresAt.toISOString(),
        authorizedBy: result.authorizedBy,
      },
    })
  } catch (error) {
    // El negocio no activó la función: no es un PIN malo ni un permiso que falte,
    // así que no puede contarse como intento sospechoso ni pintarse como "código
    // incorrecto". 403 con código propio para que el POS lo distinga.
    if (error instanceof OverrideDisabledError) {
      return res.status(403).json({ success: false, code: 'OVERRIDE_DISABLED', message: error.message })
    }
    // 4d-3: el PIN de «Cerrar caja» se revisa contra la caja ANTES que el código; no es un PIN malo.
    if (error instanceof CajaNoAbiertaParaCerrarError) {
      return res.status(409).json({ success: false, code: error.code, message: error.message })
    }
    if (error instanceof CierreSinQuienLoPideError) {
      return res.status(400).json({ success: false, code: error.code, message: error.message })
    }
    if (error instanceof OverrideInvalidPinError) {
      return res.status(401).json({ success: false, code: 'OVERRIDE_INVALID_PIN', message: error.message })
    }
    if (error instanceof OverrideInsufficientError) {
      // 🔴 Un código VÁLIDO que no alcanza es la señal clásica de fraude interno
      // (alguien probando el PIN de un compañero). El rate limiter sólo lo frena;
      // sin esta línea no quedaría escrito en ningún lado. El PIN NUNCA se
      // registra — sólo de quién era y qué rol tenía.
      void logAction({
        staffId: (req as any).authContext?.userId ?? null,
        venueId,
        action: 'PERMISSION_OVERRIDE_INSUFFICIENT',
        entity: 'permission',
        entityId: permission,
        data: {
          permission,
          authorizedByStaffVenueId: error.authorizer?.staffVenueId ?? null,
          authorizerRole: error.authorizer?.role ?? null,
          requesterRole: (req as any).authContext?.role ?? null,
        },
        ipAddress: req.ip,
        userAgent: typeof req.get === 'function' ? req.get('user-agent') : undefined,
      })

      return res.status(403).json({ success: false, code: 'OVERRIDE_INSUFFICIENT', message: error.message })
    }
    // Un rechazo de huella con el PIN correcto no gasta intento: el limitador lo devuelve.
    marcarSiElPinAcerto(res, error)
    return next(error)
  }
}
