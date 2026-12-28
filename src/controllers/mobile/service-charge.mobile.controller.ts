import { Request, Response, NextFunction } from 'express'
import * as serviceChargeService from '../../services/mobile/service-charge.mobile.service'
import { BadRequestError, UnauthorizedError } from '@/errors/AppError'
import { autorizacionDelRequest } from '@/middlewares/conAutorizacionAtada.middleware'
import {
  parseHttpOperation,
  executeHttpOperation,
  manifestSchema,
  type HttpManifest,
  type HttpOperation,
} from '@/services/mobile/http-operation.mobile.service'
import { sendHttpOperationReply } from './http-operation.mobile.controller'
import { logAction } from '@/services/dashboard/activity-log.service'
import { avisarQueCambioLaCuenta } from '@/services/shared/avisoDeCuentaCambiada'

/**
 * GET /mobile/venues/:venueId/service-charges
 * Catálogo de cobros por servicio activos del venue.
 */
export const listServiceCharges = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId } = req.params
    const data = await serviceChargeService.listServiceCharges(venueId)
    return res.json({ success: true, data })
  } catch (error) {
    next(error)
  }
}

/**
 * POST /mobile/venues/:venueId/orders/:orderId/service-charges
 * Aplica un cobro del catálogo a la cuenta abierta (SUMA al total). Body: { serviceChargeId }, y con el PIN de un gerente también
 * { autorizacion, hastaCentavos }.
 */
export const applyServiceCharge = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, orderId } = req.params
    const { serviceChargeId } = req.body || {}
    const staffId = (req as any).authContext?.userId as string | undefined
    const operation = parseHttpOperation(req.body)
    if (!operation) {
      if (!serviceChargeId || typeof serviceChargeId !== 'string') {
        return res.status(400).json({ success: false, message: 'serviceChargeId is required' })
      }
      // Permisos 4e-5 (hz:1c2e2347:D7): con la `autorizacion` de un gerente (`conAutorizacionAtada` ya la revisó sin gastarla), también el
      // importe que él vio. Sale del cuerpo tal cual: el servicio lo revisa.
      const autorizacion = autorizacionDelRequest(req)
      const conPin = autorizacion && { autorizacion, hastaCentavos: req.body.hastaCentavos }
      const data = await serviceChargeService.applyServiceCharge(venueId, orderId, serviceChargeId, staffId, ...(conPin ? [conPin] : []))
      return res.json({ success: true, data })
    }
    // El recibo de una operación guardada se repite sin pasar por el PIN: las dos cosas juntas no viajan.
    if (req.body?.autorizacion != null)
      throw new BadRequestError(
        'La autorización del gerente no viaja con una operación guardada. Vuelve a poner el cobro.',
        'AUTORIZACION_CON_OPERACION',
      )
    return await aplicarCargoConLlave(res, { venueId, orderId, serviceChargeId, staffId, operation })
  } catch (error) {
    next(error)
  }
}

/**
 * El cargo con la llave del toque (`httpOperation`): el recibo de esa llave decide una sola vez y la respuesta sale de él (un reenvío
 * del mismo POST recibe lo de la primera vez). Si el POST falla por red, la app encola el intent con el id de esa llave y la cola pasa
 * por el MISMO recibo (hz:6d7988af:D4, `aplicarCargoConRecibo`). Lo usan la ruta del POS y la de la TPV.
 */
export async function aplicarCargoConLlave(
  res: Response,
  p: { venueId: string; orderId: string; serviceChargeId: unknown; staffId: string | undefined; operation: HttpOperation },
): Promise<Response> {
  const { venueId, orderId, staffId, operation } = p
  if (!staffId) throw new UnauthorizedError('Autenticación requerida')
  const parsed = manifestSchema.safeParse({
    action: 'applyServiceCharge',
    refs: { orderId, serviceChargeId: p.serviceChargeId },
    payload: {},
  })
  if (!parsed.success || parsed.data.action !== 'applyServiceCharge')
    throw new BadRequestError('Datos de operación inválidos', 'HTTP_OPERATION_INVALID')
  const { serviceChargeId } = parsed.data.refs
  const reply = await serviceChargeService.aplicarCargoConRecibo({ venueId, orderId, serviceChargeId, staffId, operation })
  return sendHttpOperationReply(res, operation, reply)
}

/**
 * DELETE /mobile/venues/:venueId/orders/:orderId/service-charges/:orderServiceChargeId
 * Quita un cobro aplicado de la cuenta.
 */
export const removeServiceCharge = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, orderId, orderServiceChargeId } = req.params
    const staffId = (req as any).authContext?.userId as string | undefined
    const operation = parseHttpOperation(req.body)
    if (!operation) {
      const data = await serviceChargeService.removeServiceCharge(venueId, orderId, orderServiceChargeId, staffId)
      return res.json({ success: true, data })
    }
    if (!staffId) throw new UnauthorizedError('Autenticación requerida')
    const manifest: HttpManifest = { action: 'removeServiceCharge', refs: { orderId, orderServiceChargeId }, payload: {} }
    const reply = await executeHttpOperation({ venueId, actorId: staffId, operation, manifest }, async tx => {
      const { row, totals } = await serviceChargeService.removeServiceChargeInTransaction(tx, venueId, orderId, orderServiceChargeId)
      const removedName = row.name
      return {
        audit: removedName,
        response: { status: 200, body: { success: true, data: totals } },
        affectedRefs: [
          { kind: 'Order', id: orderId },
          { kind: 'OrderServiceCharge', id: row.id },
        ],
      }
    })
    const removedName = reply.kind === 'TERMINAL' ? (reply.audit as string | undefined) : undefined
    if (reply.kind === 'TERMINAL' && reply.envelope.outcome === 'APPLIED' && reply.appliedNow) {
      avisarQueCambioLaCuenta(venueId, orderId)
      void logAction({
        action: 'ORDER_SERVICE_CHARGE_REMOVED',
        entity: 'Order',
        entityId: orderId,
        staffId,
        venueId,
        data: { orderServiceChargeId, name: removedName },
      })
    }
    return sendHttpOperationReply(res, operation, reply)
  } catch (error) {
    next(error)
  }
}
