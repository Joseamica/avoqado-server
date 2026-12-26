/**
 * Mobile Table Controller
 *
 * Thin wrapper around the same table service the TPV endpoint uses
 * (`table.tpv.service.ts`), mounted on `/mobile/*` so iOS/Android POS apps
 * don't have to depend on the `/tpv/*` namespace (which is reserved for the
 * PAX terminal app and carries its own version-gating semantics).
 *
 * Response shape is identical to `GET /tpv/venues/:venueId/tables` —
 * `{ success: true, data: Table[] }` — so clients need no model changes.
 */

import { NextFunction, Request, Response } from 'express'
import * as tableService from '../../services/tpv/table.tpv.service'
import { asegurarFichasLibres, comensalesDe, nombreDeCuentaDe } from '../../services/tpv/fichas.service'
import { isTableOwnershipEnforced, staffCanManageAllTables } from '../../middlewares/checkTableOwnership.middleware'
import logger from '../../config/logger'
import { BadRequestError, UnauthorizedError } from '@/errors/AppError'
import { parseHttpOperation, manifestSchema, executeHttpOperation } from '@/services/mobile/http-operation.mobile.service'
import { sendHttpOperationReply } from './http-operation.mobile.controller'
import { computeTablesVersions } from '../../services/mobile/tablesVersion.service'
import { getMobileFloorPlan } from '../../services/mobile/floorPlan.mobile.service'

/**
 * GET /mobile/venues/:venueId/tables
 * Get all tables with their current status for the reservation/floor-plan
 * table picker.
 */
export async function getTables(req: Request, res: Response): Promise<void> {
  try {
    const { venueId } = req.params

    logger.info(`[TABLE MOBILE CONTROLLER] GET /mobile/venues/${venueId}/tables`)

    // Plano en el POS (spec 2026-10-09 §3.1): la versión ANTES de leer las mesas — una versión vieja con datos nuevos sólo
    // cuesta una consulta de más; al revés, el mesero vería lo viejo en silencio. Si la versión falla, /tables contesta
    // como siempre, sin versiones. El POS NO lo toma por servidor viejo (eso sólo lo dice un 404 de /tables/version):
    // sigue consultando la versión y, mientras no coincida con la de sus mesas, vuelve a pedir /tables (cada 10 s).
    const versions = await computeTablesVersions(venueId).catch(error => {
      logger.warn(`[TABLE MOBILE CONTROLLER] Sin versión de mesas para ${venueId}: ${error?.message}`)
      return null
    })
    const tables = await tableService.getTablesWithStatus(venueId)

    // Propiedad de mesa (additive siblings — `data` no cambia de forma):
    // el POS necesita saber si el switch está encendido y si el staff actual
    // puede saltárselo, para pintar mesas ajenas en read-only SIN esperar el
    // 403 del server. Clientes viejos ignoran estos campos.
    const authContext = (req as any).authContext
    const enforceTableOwnership = await isTableOwnershipEnforced(venueId)
    const canManageAllTables =
      enforceTableOwnership && authContext?.userId
        ? await staffCanManageAllTables(authContext.userId, venueId, authContext.venueId, authContext.role)
        : true

    res.status(200).json({
      success: true,
      data: tables,
      settings: { enforceTableOwnership, ...(versions ? { tableTimeColors: versions.tableTimeColors } : {}) },
      viewer: {
        staffId: authContext?.userId ?? null,
        canManageAllTables,
      },
      ...(versions ? { tablesVersion: versions.tablesVersion, floorPlanVersion: versions.floorPlanVersion } : {}),
      // D8 (hz:033d44ca:D8): este servidor entiende `OPEN_TABLE.visitaNueva` (la cuenta nueva de una mesa soltada sin red nunca se mete
      // en otra cuenta de la mesa). Sin esto, ANDROID no suelta la mesa cobrada sin red (un servidor viejo podría juntarlas).
      capabilities: { openTableNewVisit: true },
    })
  } catch (error: any) {
    logger.error(`[TABLE MOBILE CONTROLLER] Error getting tables: ${error.message}`)
    res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || 'Internal server error',
    })
  }
}

/**
 * GET /mobile/venues/:venueId/tables/version
 * Plano en el POS (spec 2026-10-09 §3.2): la pregunta barata de cada 10 s. `{ success, data: { tablesVersion, floorPlanVersion } }`.
 */
export async function getTablesVersion(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const versions = await computeTablesVersions(req.params.venueId)
    res.status(200).json({ success: true, data: versions })
  } catch (error) {
    next(error)
  }
}

/**
 * GET /mobile/venues/:venueId/floor-plan
 * Plano en el POS (spec 2026-10-09 §3.2): áreas + elementos activos, acotado a 30/1500 con `overLimit`.
 */
export async function getFloorPlan(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const data = await getMobileFloorPlan(req.params.venueId)
    res.status(200).json({ success: true, data })
  } catch (error) {
    next(error)
  }
}

/**
 * POST /mobile/venues/:venueId/tables/:tableId/open
 * TABLE_SERVICE (PRO) — open a table: reuses the table's active order if one
 * exists, otherwise creates an empty DINE_IN order and marks the table
 * OCCUPIED (same service the TPV terminal uses, so Socket.IO
 * TABLE_STATUS_CHANGE broadcasts stay consistent across clients).
 * Body: { covers?: number, customerName?: string } — el nombre (1–30, recortado) lo lleva la cuenta que NACE. En una ficha de barra
 * ocupada esta ruta adopta como hoy (POS viejos y TPV); el POS nuevo abre en fichas por la cola (`OPEN_TABLE`), que nunca adopta.
 */
export async function openTable(req: Request, res: Response): Promise<void> {
  try {
    const { venueId, tableId } = req.params
    const staffId = (req as any).authContext?.userId
    if (!staffId) {
      res.status(401).json({ success: false, message: 'No autenticado' })
      return
    }
    const covers = comensalesDe(req.body?.covers)
    const customerName = nombreDeCuentaDe(req.body?.customerName)

    // Sin nombre, la llamada de hoy byte a byte.
    const result =
      customerName === undefined
        ? await tableService.assignTable(venueId, tableId, staffId, covers, null)
        : await tableService.assignTable(
            venueId,
            tableId,
            staffId,
            covers,
            null,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            customerName,
          )

    // Cobros por servicio automáticos (auditoría): la regla "desde N comensales"
    // debe evaluar AL ABRIR, no solo al editar el conteo — si no, el caso
    // estrella (grupo de 8 abierto con 8) nunca cobra el servicio.
    try {
      const orderId = (result as { order?: { id?: string } })?.order?.id
      if (orderId) {
        const { syncAutomaticServiceCharges } = await import('../../services/mobile/service-charge.mobile.service')
        await syncAutomaticServiceCharges(venueId, orderId, undefined, result.isNewOrder)
      }
    } catch (syncError: any) {
      logger.warn(`[TABLE MOBILE] auto service-charge sync failed (non-fatal): ${syncError.message}`)
    }

    res.status(200).json({ success: true, data: result })
  } catch (error: any) {
    logger.error(`[TABLE MOBILE CONTROLLER] Error opening table: ${error.message}`)
    res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || 'Internal server error',
    })
  }
}

/**
 * POST /mobile/venues/:venueId/tab-slots/ensure
 * Deja el surtido de fichas de barra libres (mín. 10; 30 la primera vez). Responde { creadas, libres }.
 */
export async function ensureTabSlots(req: Request, res: Response): Promise<void> {
  try {
    const data = await asegurarFichasLibres(req.params.venueId)
    res.status(200).json({ success: true, data })
  } catch (error: any) {
    logger.error(`[TABLE MOBILE CONTROLLER] Error ensuring tab slots: ${error.message}`)
    res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Internal server error' })
  }
}

/**
 * POST /mobile/venues/:venueId/tables/:tableId/clear
 * TABLE_SERVICE (PRO) — release a table after its order is PAID (the service
 * rejects clearing a table with an unpaid order). Marks it AVAILABLE and
 * broadcasts the change.
 */
export async function clearTable(req: Request, res: Response): Promise<void> {
  try {
    const { venueId, tableId } = req.params

    const operation = parseHttpOperation(req.body)
    if (!operation) {
      await tableService.clearTable(venueId, tableId, (req as any).authContext?.userId)
      res.status(200).json({ success: true, message: 'Mesa liberada' })
      return
    }
    const staffId = (req as any).authContext?.userId as string | undefined
    if (!staffId) throw new UnauthorizedError('Autenticación requerida')
    const parsed = manifestSchema.safeParse({ action: 'clearTable', refs: { tableId }, payload: {} })
    if (!parsed.success || parsed.data.action !== 'clearTable')
      throw new BadRequestError('Datos de operación inválidos', 'HTTP_OPERATION_INVALID')
    const reply = await executeHttpOperation({ venueId, actorId: staffId, operation, manifest: parsed.data }, async tx => {
      const result = await tableService.clearTableInTransaction(tx, venueId, tableId)
      return {
        audit: result,
        response: { status: 200, body: { success: true, message: 'Mesa liberada' } },
        affectedRefs: result.affectedRefs,
      }
    })
    const result =
      reply.kind === 'TERMINAL' ? (reply.audit as Awaited<ReturnType<typeof tableService.clearTableInTransaction>> | undefined) : undefined
    if (reply.kind === 'TERMINAL' && reply.envelope.outcome === 'APPLIED' && reply.appliedNow && result) {
      try {
        await tableService.publishClearedTable(venueId, result, staffId)
      } catch (error) {
        logger.error('clearTable committed; notification failed', error)
      }
    }
    sendHttpOperationReply(res, operation, reply)
  } catch (error: any) {
    logger.error(`[TABLE MOBILE CONTROLLER] Error clearing table: ${error.message}`)
    res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || 'Internal server error',
    })
  }
}

/**
 * POST /mobile/venues/:venueId/orders/:orderId/move
 * TABLE_SERVICE (PRO) — move an OPEN check to another table (Square's
 * "Mover"). Body: { targetTableId: string }
 */
export async function moveOrder(req: Request, res: Response): Promise<void> {
  try {
    const { venueId, orderId } = req.params
    const { targetTableId } = req.body || {}

    if (!targetTableId || typeof targetTableId !== 'string') {
      res.status(400).json({ success: false, message: 'targetTableId is required' })
      return
    }

    logger.info(`[TABLE MOBILE CONTROLLER] POST /mobile/venues/${venueId}/orders/${orderId}/move -> ${targetTableId}`)
    const operation = parseHttpOperation(req.body)
    if (!operation) {
      await tableService.moveOrderToTable(venueId, orderId, targetTableId)
      res.status(200).json({ success: true })
      return
    }
    const staffId = (req as any).authContext?.userId as string | undefined
    if (!staffId) throw new UnauthorizedError('Autenticación requerida')
    const parsed = manifestSchema.safeParse({ action: 'moveOrder', refs: { orderId, targetTableId }, payload: {} })
    if (!parsed.success || parsed.data.action !== 'moveOrder')
      throw new BadRequestError('Datos de operación inválidos', 'HTTP_OPERATION_INVALID')
    const manifest = parsed.data
    const reply = await executeHttpOperation({ venueId, actorId: staffId, operation, manifest }, async tx => {
      const result = await tableService.moveOrderToTableInTransaction(tx, venueId, orderId, manifest.refs.targetTableId)
      return { audit: result, response: { status: 200, body: { success: true } }, affectedRefs: result.affectedRefs }
    })
    const result =
      reply.kind === 'TERMINAL'
        ? (reply.audit as Awaited<ReturnType<typeof tableService.moveOrderToTableInTransaction>> | undefined)
        : undefined
    if (reply.kind === 'TERMINAL' && reply.envelope.outcome === 'APPLIED' && reply.appliedNow && result) {
      try {
        await tableService.publishMovedOrder(venueId, result, staffId)
      } catch (error) {
        logger.error('moveOrder committed; notification failed', error)
      }
    }
    sendHttpOperationReply(res, operation, reply)
  } catch (error: any) {
    logger.error(`[TABLE MOBILE CONTROLLER] Error moving order: ${error.message}`)
    res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || 'Internal server error',
      // Aditivo: el código de un rechazo nuestro (p. ej. 409 ONLINE_ORDER_PAID_BY_CARD); un 5xx no expone el suyo.
      code: error.statusCode < 500 ? error.code : undefined,
    })
  }
}

/**
 * POST /mobile/venues/:venueId/orders/:orderId/assign
 * TABLE_SERVICE (PRO) — reassign an OPEN check to another waiter (Square's
 * "Asignar"). Body: { staffId: string }
 */
export async function assignOrder(req: Request, res: Response): Promise<void> {
  try {
    const { venueId, orderId } = req.params
    const { staffId } = req.body || {}

    if (!staffId || typeof staffId !== 'string') {
      res.status(400).json({ success: false, message: 'staffId is required' })
      return
    }

    logger.info(`[TABLE MOBILE CONTROLLER] POST /mobile/venues/${venueId}/orders/${orderId}/assign -> ${staffId}`)
    const operation = parseHttpOperation(req.body)
    if (!operation) {
      const result = await tableService.assignOrderWaiter(venueId, orderId, staffId)
      res.status(200).json({ success: true, data: result })
      return
    }
    const actorId = (req as any).authContext?.userId as string | undefined
    if (!actorId) throw new UnauthorizedError('Autenticación requerida')
    const parsed = manifestSchema.safeParse({ action: 'assignOrder', refs: { orderId, staffId }, payload: {} })
    if (!parsed.success || parsed.data.action !== 'assignOrder')
      throw new BadRequestError('Datos de operación inválidos', 'HTTP_OPERATION_INVALID')
    const manifest = parsed.data
    const reply = await executeHttpOperation({ venueId, actorId, operation, manifest }, async tx => {
      const assignment = await tableService.assignOrderWaiterInTransaction(tx, venueId, orderId, manifest.refs.staffId)
      return {
        audit: assignment,
        response: { status: 200, body: { success: true, data: assignment.data } },
        affectedRefs: [
          { kind: 'Order', id: orderId },
          { kind: 'Staff', id: manifest.refs.staffId },
        ],
      }
    })
    const assignment =
      reply.kind === 'TERMINAL'
        ? (reply.audit as Awaited<ReturnType<typeof tableService.assignOrderWaiterInTransaction>> | undefined)
        : undefined
    if (reply.kind === 'TERMINAL' && reply.envelope.outcome === 'APPLIED' && reply.appliedNow && assignment) {
      await tableService.publishOrderWaiterAssignment(venueId, assignment)
    }
    sendHttpOperationReply(res, operation, reply)
  } catch (error: any) {
    logger.error(`[TABLE MOBILE CONTROLLER] Error assigning order: ${error.message}`)
    res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || 'Internal server error',
    })
  }
}
