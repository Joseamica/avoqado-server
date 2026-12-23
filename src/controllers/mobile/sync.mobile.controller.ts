/**
 * Mobile Sync Controller — offline-first Fase 1 (Corte D).
 *
 * POST /mobile/venues/:venueId/sync/intents — el punto de replay del outbox
 * de los POS. Batch FIFO por dispositivo; responde un ack por intent (ACKED /
 * REJECTED estructurado). Errores de INFRAESTRUCTURA responden 500 y el
 * cliente reintenta el batch completo (idempotente por diseño); errores de
 * NEGOCIO nunca son 500 — van dentro del ack.
 */

import { Request, Response, NextFunction } from 'express'
import * as syncService from '../../services/mobile/sync.mobile.service'
import { lookupSyncRecovery } from '../../services/mobile/sync-recovery.mobile.service'
import logger from '../../config/logger'
import { getUserAccess, hasPermission } from '../../services/access/access.service'
import { operaConTodosLosPermisos } from '../../services/access/marcaBlanca'
import { customerAttributionActor } from '../../middlewares/customerAttribution.middleware'
import { autorDeLaFirmaTpv } from '../../security'
import { logAction } from '../../services/dashboard/activity-log.service'

const MAX_BATCH = 100

export async function syncIntents(req: Request, res: Response): Promise<void> {
  try {
    const { venueId } = req.params
    const authContext = (req as any).authContext
    const staffId: string | undefined = authContext?.userId
    const deviceId = typeof req.body?.deviceId === 'string' ? req.body.deviceId.slice(0, 64) : ''
    const intents = Array.isArray(req.body?.intents) ? req.body.intents : null

    if (!staffId) {
      res.status(401).json({ success: false, message: 'Authentication required' })
      return
    }
    if (!deviceId || !intents) {
      res.status(400).json({ success: false, message: 'deviceId e intents[] son requeridos' })
      return
    }
    if (intents.length === 0) {
      res.status(200).json({ success: true, data: [] })
      return
    }
    if (intents.length > MAX_BATCH) {
      res.status(400).json({ success: false, message: `Máximo ${MAX_BATCH} intents por batch` })
      return
    }
    for (const intent of intents) {
      if (typeof intent?.id !== 'string' || intent.id.length === 0 || intent.id.length > 64 || typeof intent?.type !== 'string') {
        res.status(400).json({ success: false, message: 'Cada intent requiere id (≤64) y type' })
        return
      }
    }

    // Resolver permisos UNA vez por batch y evaluar cada intent con el permiso
    // de su ruta online equivalente. El replay no es una puerta trasera.
    // Persona dada de baja (o sin su sucursal) con cola pendiente: NO es transitorio. Un 500 hacía que el aparato reintentara
    // el lote entero para siempre, con los cobros de los demás atorados detrás; ahora cada intent sale PERMISSION_DENIED y
    // queda visible para el gerente, igual que un permiso revocado. Cualquier otro error sigue siendo 500 (reintento).
    const accesoDe = async (quien: string) => {
      try {
        return await getUserAccess(quien, venueId)
      } catch (accessError: any) {
        if (!/has no access to venue/.test(String(accessError?.message))) throw accessError
        logger.warn(`[SYNC MOBILE CONTROLLER] staff ${quien} sin acceso a ${venueId}`)
        return null
      }
    }
    const access = await accesoDe(staffId)
    const puede = (acceso: typeof access, permiso: string) =>
      acceso !== null && (operaConTodosLosPermisos(acceso) || hasPermission(acceso, permiso))

    // hz:14c40593:D7: la terminal sube su cola con la sesión de quien está ADENTRO. Lo que otra persona hizo sin red trae la firma que este
    // SERVIDOR le dio al entrar: se revisa y se registra como suyo. Si ya no es del equipo, queda de quien lo sube (founder, 2 y 3-dic).
    const terminalSerialNumber = req.authContext?.terminalSerialNumber
    const autores = new Map<string, string>()
    const accesos = new Map<string, typeof access>()
    for (const intent of intents) {
      const autor = autorDeLaFirmaTpv(intent.firmaDeAutor, { venueId, terminalSerialNumber })
      if (!autor || autor === staffId) continue
      autores.set(intent.id, autor)
      if (!accesos.has(autor)) accesos.set(autor, await accesoDe(autor))
    }
    const customerActor = intents.some(
      (i: { type: string; payload?: Record<string, unknown> }) => i.type === 'UPDATE_DETAILS' && typeof i.payload?.customerId === 'string',
    )
      ? await customerAttributionActor(req)
      : {}
    const acks = await syncService.processIntents({
      venueId,
      staffId,
      deviceId,
      intents,
      terminalSerialNumber,
      authorizeIntent: (_intent, requiredPermission) =>
        requiredPermission === 'orders:attach-customer' ? customerActor.canAssignHistorical === true : puede(access, requiredPermission),
      actorDe: intent => {
        const autor = autores.get(intent.id)
        const suyo = autor ? accesos.get(autor) : null
        // `orders:attach-customer` se midió sobre la sesión: no se le presta a otra persona (la terminal no liga clientes por esta cola).
        return autor && suyo
          ? { staffId: autor, authorizeIntent: (_i, permiso) => permiso !== 'orders:attach-customer' && puede(suyo, permiso) }
          : null
      },
    })
    for (const ack of acks) {
      const autor = autores.get(ack.id)
      if (!autor || ack.status !== 'ACKED') continue
      void logAction({
        staffId,
        venueId,
        action: 'POS_SYNC_DELIVERED_BY_OTHER',
        entity: 'pos-sync-intent',
        entityId: ack.id,
        data: {
          hechoPor: autor,
          quedoASuNombre: accesos.get(autor) !== null,
          intentType: intents.find((i: { id: string }) => i.id === ack.id)?.type,
          deviceId,
        },
      })
    }
    res.status(200).json({ success: true, data: acks })
  } catch (error: any) {
    logger.error(`[SYNC MOBILE CONTROLLER] Error procesando intents: ${error.message}`)
    res.status(500).json({ success: false, message: 'Error interno al sincronizar' })
  }
}

export async function syncRecovery(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const data = await lookupSyncRecovery(req.params.venueId, req.body)
    res.status(200).json({ success: true, data })
  } catch (error) {
    next(error)
  }
}
