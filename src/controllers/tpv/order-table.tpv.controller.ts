import { Request, Response } from 'express'
import * as orderMobileService from '../../services/mobile/order.mobile.service'
import { esperadoDeUnir } from '../../services/shared/lugarEsperado'
import * as serviceChargeMobileService from '../../services/mobile/service-charge.mobile.service'
import { parseHttpOperation } from '../../services/mobile/http-operation.mobile.service'
import { unirCuentasConRecibo } from '../../services/mobile/unirCuentas.mobile.service'
import { aplicarCargoConLlave } from '../mobile/service-charge.mobile.controller'
import { sendHttpOperationReply } from '../mobile/http-operation.mobile.controller'
import prisma from '../../utils/prismaClient'
import { withDeadlockRetry } from '../../utils/serializableRetry'
import { ORDER_LOCK_WAIT_BUDGET } from '../../services/shared/paymentShiftClaim'
import logger from '../../config/logger'
import { leerLlaveDeSeparar } from '../../services/mobile/separarCuenta/desenlaceDeLaLlave'
import { leerDeshacerSeparacion } from '../../services/mobile/separarCuenta/unirPartes'
import AppError, { UnauthorizedError } from '../../errors/AppError'

/**
 * Ciclo de orden de mesa bajo `/tpv` (Plan B Task 4, 2026-07-27).
 *
 * Los handlers delegan en los mismos servicios compartidos de `/mobile` y
 * service-charge.mobile.service.ts. Reciben el input del request y obtienen
 * staffId del contexto autenticado; los helpers conservan las reglas de dominio.
 *
 * Merge y cancel mantienen una sola transacción sobre los helpers compartidos.
 * El valor TPV tableFreed se captura de la mesa propia final dentro de esa tx,
 * conservando la semántica del antiguo segundo reconcile sin lecturas postcommit.
 * Los publishers reciben sólo ese resultado capturado después del commit.
 *
 * `cancelOrder` (POST orders/:orderId/cancel, 2026-08-07) es la ÚNICA acción
 * de mesa que antes NO tenía ruta online bajo `/tpv` — viajaba siempre como
 * intent (ver KDoc de `TablesRepository.cancelOrder` en avoqado-tpv, ahora
 * desactualizado). Se agregó para poder cerrar el hueco de mesa fantasma
 * también en cancelación, no solo en fusión.
 *
 * `openTable` (POST tables/:tableId/open) NO vive en este archivo: es un
 * re-export del controller de `/mobile` en `table.tpv.controller.ts` (mismo
 * patrón que Task 3 con el reducer de sync) — ver ese archivo.
 *
 * El `staffId` SIEMPRE sale de `authContext.userId` (el token), nunca del body:
 * si saliera del body, cualquiera podría atribuirle a otro mesero una división
 * de cuenta o un cobro aplicado.
 *
 * Los servicios YA escriben su propio `ActivityLog` (`ORDER_SPLIT`,
 * `ORDER_SPLIT_BY_SEAT`, `ORDER_SERVICE_CHARGE_APPLIED`, `ORDER_CANCELLED`;
 * `mergeOrders` audita vía el mismo mecanismo) — no se agrega una segunda capa
 * de auditoría aquí.
 */

/**
 * Cuerpo de error de este archivo: `{ success: false, message }` de siempre, más `code` y `details` SÓLO cuando el error
 * los trae (aditivo, diseño §C.6). Así la TPV recibe `ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE` con el `requestId` que
 * bloquea en vez de un 409 mudo; un error sin código sigue saliendo byte a byte igual que antes.
 */
function cuerpoDeError(error: any): { success: false; message: string; code?: string; details?: unknown } {
  // Sólo los errores de dominio (`AppError`): el `code` de un error de Prisma (P2025, P2028…) no es contrato.
  const deDominio = error instanceof AppError
  return {
    success: false,
    message: error?.message || 'Internal server error',
    ...(deDominio && error.code ? { code: error.code } : {}),
    ...(deDominio && error.details !== undefined ? { details: error.details } : {}),
  }
}

/**
 * POST /tpv/venues/:venueId/orders/:orderId/split
 * "Separar cuenta": mueve los artículos seleccionados a una cuenta NUEVA en la
 * misma mesa. La cuenta origen conserva el resto. Body: { itemIds: string[] }
 *
 * Sin validación de forma acá: `splitOrderItems` ya rechaza `itemIds` ausente o
 * vacío con `BadRequestError('itemIds es requerido')` — duplicar el guard solo
 * arriesga que los dos mensajes diverjan.
 */
export async function splitOrder(req: Request, res: Response): Promise<void> {
  try {
    const { venueId, orderId } = req.params
    const { itemIds } = req.body || {}
    const staffId = (req as any).authContext?.userId as string | undefined

    // T-S (hz:cf2c4372:D4): la llave del aparato, opcional para las terminales viejas.
    const newLocalOrderId = leerLlaveDeSeparar(req.body?.newLocalOrderId)
    const result = await orderMobileService.splitOrderItems(venueId, orderId, itemIds, staffId, { newLocalOrderId })

    res.status(200).json({ success: true, data: result })
  } catch (error: any) {
    logger.error(`[ORDER-TABLE TPV] split: ${error.message}`)
    res.status(error.statusCode || 500).json(cuerpoDeError(error))
  }
}

/**
 * POST /tpv/venues/:venueId/orders/:orderId/split-by-seat
 * "Dividir por puesto": un cheque por asiento, atómico. Sin body — el servicio
 * agrupa los items existentes por `seat`.
 */
export async function splitOrderBySeat(req: Request, res: Response): Promise<void> {
  try {
    const { venueId, orderId } = req.params
    const staffId = (req as any).authContext?.userId as string | undefined

    const result = await orderMobileService.splitOrderBySeat(venueId, orderId, staffId)

    res.status(200).json({ success: true, data: result })
  } catch (error: any) {
    logger.error(`[ORDER-TABLE TPV] split-by-seat: ${error.message}`)
    res.status(error.statusCode || 500).json(cuerpoDeError(error))
  }
}

/**
 * POST /tpv/venues/:venueId/orders/:orderId/merge
 * "Fusionar cuentas": vuelca los artículos de `sourceOrderId` en esta cuenta y
 * cancela el origen. Body: { sourceOrderId: string, deshacerSeparacion?: true }
 *
 * 🔴 `sourceOrderId` SE VALIDA ACÁ, antes de llamar al servicio: si llegara
 * `undefined`, `prisma.order.findFirst({ where: { id: undefined, venueId } })`
 * DESCARTA la clave `id` (Prisma omite valores `undefined` del `where`) y
 * matchearía la PRIMERA orden que encuentre en el venue — fusionaría cuentas al
 * azar. `/mobile` ya trae este mismo guard (en inglés); acá en español por la
 * regla del repo de mensajes de validación.
 */
export async function mergeOrders(req: Request, res: Response): Promise<void> {
  try {
    const { venueId, orderId } = req.params
    const { sourceOrderId } = req.body || {}
    const staffId = (req as any).authContext?.userId as string | undefined

    if (!sourceOrderId || typeof sourceOrderId !== 'string') {
      res.status(400).json({ success: false, message: 'sourceOrderId es requerido' })
      return
    }

    // Fichas de barra: sin `porCuenta: true` (TPV vieja), una ficha con dos cuentas vivas no se une (409); nunca mezcla dos clientes.
    // Ola 4: `esperado` = dónde vio la TPV el destino y el origen (409 ORDER_MOVED si cambiaron); mal formado ⇒ 400.
    // Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
    // `deshacerSeparacion: true` = «Deshacer separación» de esa pareja; sin el campo, «Juntar» de siempre.
    const unir = {
      porCuenta: req.body?.porCuenta === true,
      esperado: esperadoDeUnir(req.body?.esperado, sourceOrderId),
      deshacerSeparacion: leerDeshacerSeparacion(req.body?.deshacerSeparacion),
    }
    // hz:b7db38c8:D1: con la llave del toque, el recibo decide una vez y el reenvío de la cola recibe lo mismo. Sin ella (TPV vieja), como hoy.
    const operation = parseHttpOperation(req.body)
    if (operation) {
      if (!staffId) throw new UnauthorizedError('Autenticación requerida')
      const { reply, tpvTableFreed } = await unirCuentasConRecibo({ venueId, orderId, sourceOrderId, staffId, unir, operation })
      if (tpvTableFreed !== undefined && reply.kind === 'TERMINAL' && reply.envelope.outcome === 'APPLIED') {
        const { data } = reply.envelope.originalResponse.body as { data: object }
        res
          .status(200)
          .json({ success: true, data: { ...data, tableFreed: tpvTableFreed }, httpOperation: { ...operation, outcome: 'APPLIED' } })
        return
      }
      sendHttpOperationReply(res, operation, reply)
      return
    }
    const result = await withDeadlockRetry(
      tx => orderMobileService.mergeOrdersInTransaction(tx, venueId, orderId, sourceOrderId, staffId, unir),
      { etiqueta: 'mergeOrders', ...ORDER_LOCK_WAIT_BUDGET },
    )
    try {
      await orderMobileService.publishMergedOrders(venueId, result, staffId)
    } catch (error: any) {
      logger.error(`[ORDER-TABLE TPV] merge: notification failed for source ${sourceOrderId}: ${error.message}`)
    }
    res.status(200).json({ success: true, data: { ...result.data, tableFreed: result.tpvTableFreed } })
  } catch (error: any) {
    logger.error(`[ORDER-TABLE TPV] merge: ${error.message}`)
    res.status(error.statusCode || 500).json(cuerpoDeError(error))
  }
}

/**
 * POST /tpv/venues/:venueId/orders/:orderId/cancel
 * "Cancelar cuenta": cancela una orden sin pagar y libera (o re-apunta) su
 * mesa. Body: { reason?: string }
 *
 * Delega en el MISMO `orderMobileService.cancelOrder` que usa `/mobile` y el
 * reducer de replay offline (`CANCEL_ORDER` intent) — rechaza (400) si la
 * orden ya está pagada, o (409) si hay un cobro de terminal en curso que
 * todavía podría aterrizar sobre esta orden.
 *
 * La transacción compartida repara las mesas capturadas y devuelve el booleano
 * propio de TPV; una falla de publicación después del commit no cambia su DTO.
 */
export async function cancelOrder(req: Request, res: Response): Promise<void> {
  try {
    const { venueId, orderId } = req.params
    const { reason } = req.body || {}
    const staffId = (req as any).authContext?.userId as string | undefined

    const cancellationReason = typeof reason === 'string' ? reason : undefined
    const result = await withDeadlockRetry(
      tx =>
        orderMobileService.cancelOrderInTransaction(tx, venueId, orderId, cancellationReason, staffId, undefined, {
          rechazarJuntada: true,
        }),
      { etiqueta: 'cancelOrder', ...ORDER_LOCK_WAIT_BUDGET },
    )
    try {
      await orderMobileService.publishCancelledOrder(venueId, result, staffId, cancellationReason)
    } catch (error: any) {
      logger.error(`[ORDER-TABLE TPV] cancel: notification failed for order ${orderId}: ${error.message}`)
    }
    res.status(200).json({ success: true, data: { tableFreed: result.tpvTableFreed } })
  } catch (error: any) {
    logger.error(`[ORDER-TABLE TPV] cancel: ${error.message}`)
    res.status(error.statusCode || 500).json(cuerpoDeError(error))
  }
}

/**
 * POST /tpv/venues/:venueId/orders/:orderId/service-charges
 * Aplica un cobro por servicio del catálogo (propina automática por comensales,
 * descorche, etc.) a la cuenta abierta — SUMA al total, es ingreso gravable del
 * negocio (no confundir con propina ni descuento). Body: { serviceChargeId: string }
 *
 * 🔴 Mismo guard que `mergeOrders`: `serviceChargeId` undefined haría que
 * `prisma.serviceCharge.findFirst({ where: { id: undefined, venueId, active: true } })`
 * matcheara el primer cobro activo del venue en vez de rechazar la solicitud.
 */
export async function applyServiceCharge(req: Request, res: Response): Promise<void> {
  try {
    const { venueId, orderId } = req.params
    const { serviceChargeId } = req.body || {}
    const staffId = (req as any).authContext?.userId as string | undefined
    // hz:6d7988af:D4, la misma llave: la TPV que manda `httpOperation` recibe el mismo recibo que el POS (la cola lo reconoce).
    const operation = parseHttpOperation(req.body)
    if (operation) {
      await aplicarCargoConLlave(res, { venueId, orderId, serviceChargeId, staffId, operation })
      return
    }

    if (!serviceChargeId || typeof serviceChargeId !== 'string') {
      res.status(400).json({ success: false, message: 'serviceChargeId es requerido' })
      return
    }

    const result = await serviceChargeMobileService.applyServiceCharge(venueId, orderId, serviceChargeId, staffId)

    res.status(200).json({ success: true, data: result })
  } catch (error: any) {
    logger.error(`[ORDER-TABLE TPV] service-charges: ${error.message}`)
    res.status(error.statusCode || 500).json(cuerpoDeError(error))
  }
}

/**
 * DELETE /tpv/venues/:venueId/orders/:orderId/service-charges/:orderServiceChargeId
 *
 * Quita un cobro por servicio YA aplicado. Cierra el hueco de paridad con Android
 * (`avoqado-tpv/.superpowers/.../paridad-android-tpv.md` hallazgo #4, 2026-08-06):
 * el servicio existía (`service-charge.mobile.service.ts::removeServiceCharge`)
 * pero la ruta DELETE solo estaba montada bajo `/mobile` — la TPV, aislada a
 * `/tpv`, no tenía cómo llamarla y su checkout quedó sin "quitar cargo".
 *
 * DESHACER es online-only A PROPÓSITO (regla offline §5): aplicar un cargo se
 * puede encolar; quitarlo no. Por eso NO hay intent `REMOVE_SERVICE_CHARGE` en
 * el reducer — esta ruta es el único camino, y sin red el cliente lo dice en
 * vez de encolar.
 *
 * El id viene en el PATH (no body), así que no aplica el guard de undefined de
 * `applyServiceCharge`: el servicio hace findFirst por [id, orderId] y rechaza
 * si no existe. El actor sale del token, nunca del body.
 */
export async function removeServiceCharge(req: Request, res: Response): Promise<void> {
  try {
    const { venueId, orderId, orderServiceChargeId } = req.params
    const staffId = (req as any).authContext?.userId as string | undefined

    const result = await serviceChargeMobileService.removeServiceCharge(venueId, orderId, orderServiceChargeId, staffId)

    res.status(200).json({ success: true, data: result })
  } catch (error: any) {
    logger.error(`[ORDER-TABLE TPV] remove service-charge: ${error.message}`)
    res.status(error.statusCode || 500).json(cuerpoDeError(error))
  }
}

/**
 * GET /tpv/venues/:venueId/service-charges
 *
 * 🆕 Companion de lectura de `applyServiceCharge` (arriba, Plan B Task 4) — esa
 * ruta existía sin NINGÚN caller bajo `/tpv` desde antes de "Plan C" (el módulo
 * Mesas de avoqado-tpv), exactamente el patrón de código muerto que motivó
 * `completeness-audit.md`. A diferencia de `discounts/available`
 * (`discount.tpv.controller.ts`), que YA existía como lectura filtrada por
 * elegibilidad de UNA cuenta, nunca hubo un equivalente para cargos por
 * servicio bajo `/tpv` — el único catálogo reachable era
 * `GET /mobile/venues/:venueId/service-charges` (`service-charge.mobile.controller.ts`),
 * fuera de alcance para la TPV (regla dura: "La TPV habla solo con /api/v1/tpv").
 *
 * Catálogo del VENUE (activos), NO filtrado por esta orden — `applyServiceCharge`
 * ya rechaza (400) un cargo duplicado o una orden ya pagada, así que el picker no
 * necesita repetir esa validación aquí, solo mostrar las opciones.
 */
export async function listServiceCharges(req: Request, res: Response): Promise<void> {
  try {
    const { venueId } = req.params

    const data = await serviceChargeMobileService.listServiceCharges(venueId)

    res.status(200).json({ success: true, data })
  } catch (error: any) {
    logger.error(`[ORDER-TABLE TPV] service-charges (list): ${error.message}`)
    res.status(error.statusCode || 500).json(cuerpoDeError(error))
  }
}
