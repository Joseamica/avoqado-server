/**
 * PIN de autorización de gerente — endpoint del override.
 *
 * Devuelve un token de UN uso para el permiso pedido. No ejecuta la acción: el
 * cliente reintenta su request original con `X-Permission-Override: <token>`.
 */

import { NextFunction, Request, Response } from 'express'
import prisma from '../../utils/prismaClient'
import logger from '../../config/logger'
import { cuentaDeCobrarAjena, pideSaberQuien } from '../../lib/llavesDeCuenta'
import { resolveUserRoleForVenue } from '../../middlewares/checkPermission.middleware'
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
import { ipDelCliente } from '@/utils/clientIp'

/**
 * @route POST /api/v1/mobile/venues/:venueId/permission-overrides
 */
export const createOverride = async (req: Request, res: Response, next: NextFunction) => {
  const { venueId } = req.params
  const { pin, permission, operationKey } = req.body as { pin: string; permission: string; operationKey?: string }

  try {
    // Quién estaba bloqueado. 🔴 No es sólo para la bitácora: con `operationKey`, de este dato depende quién puede usar el PIN
    // (`conAutorizacionAtada`, «Cerrar caja») y descartar su folio de merma (permisos 4e-4, hz:1c2e2347:D7). Por eso sale de la sesión
    // y NUNCA del cuerpo. Si no se resuelve queda en null: el PIN suelto se crea igual; el atado, ahí, no le sirve a nadie.
    // Permisos 4e-5 (hz:1c2e2347:D7): abrir una cuenta y cobrar la de otro mesero valen al DARLAS: con null no se dan (400). Por eso ahí
    // sólo cuenta quien está activo, lo mismo que se exige al usar una autorización (`conAutorizacionAtada`): la dueña de la organización
    // llega hasta aquí aunque su membresía de la sucursal esté apagada.
    let requestedById: string | null = null
    const userId = (req as any).authContext?.userId
    if (userId) {
      const requester = await prisma.staffVenue
        .findUnique({
          where: { staffId_venueId: { staffId: userId, venueId } },
          select: { id: true, active: true, staff: { select: { active: true } } },
        })
        .catch(() => null)
      requestedById = requester && (!pideSaberQuien(operationKey) || (requester.active && requester.staff.active)) ? requester.id : null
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

    // Permisos 4e-5 (hz:1c2e2347:D7): cobrar la cuenta de otro mesero vale al DARLA, así que queda escrita aquí; las demás, al usarse. Con
    // otro permiso la llave no deja cobrar nada: no hay qué escribir.
    const cuentaAjena = cuentaDeCobrarAjena(operationKey)
    if (cuentaAjena && permission === 'tables:pay-any') {
      // El puesto en ESTA sucursal, ya resuelto por `requireVenueMembership` en esta petición; el del token puede ser de otra.
      const { role } = await resolveUserRoleForVenue({ userId, targetVenueId: venueId, req })
      void logAction({
        staffId: userId,
        venueId,
        action: 'PERMISSION_OVERRIDE_USED',
        entity: 'Order',
        entityId: cuentaAjena,
        data: {
          permission,
          userRole: role,
          authorizedByStaffVenueId: result.authorizedBy.id,
          operationKey,
        },
        ipAddress: ipDelCliente(req),
        userAgent: typeof req.get === 'function' ? req.get('user-agent') : undefined,
      })
    }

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
        ipAddress: ipDelCliente(req),
        userAgent: typeof req.get === 'function' ? req.get('user-agent') : undefined,
      })

      return res.status(403).json({ success: false, code: 'OVERRIDE_INSUFFICIENT', message: error.message })
    }
    // Un rechazo de huella con el PIN correcto no gasta intento: el limitador lo devuelve.
    marcarSiElPinAcerto(res, error)
    return next(error)
  }
}
