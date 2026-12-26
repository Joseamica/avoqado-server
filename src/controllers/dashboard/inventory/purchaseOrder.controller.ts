import { Request, Response, NextFunction } from 'express'
import { Prisma, PurchaseOrderStatus } from '@prisma/client'
import prisma from '../../../utils/prismaClient'
import * as purchaseOrderService from '../../../services/dashboard/purchaseOrder.service'
import * as purchaseOrderWorkflow from '../../../services/dashboard/purchaseOrderWorkflow.service'
import {
  confirmAutoReorder,
  getPurchaseOrderWithReview,
  resendAutoReorderEmail,
} from '../../../services/dashboard/autoReorderDispatch.service'
import { correoDeLaOrden, mandarCorreoDeLaOrden } from '../../../services/dashboard/correoDeLaOrden.service'
import type { OrdenQueSeRevisa } from '../../../services/dashboard/envioDelCorreoDeLaOrden'
import AppError from '../../../errors/AppError'
import { pedidoEnOrdenesAbiertas } from '../../../services/dashboard/purchaseOrderOnOrder.service'

/**
 * Get all purchase orders for a venue
 */
export async function getPurchaseOrders(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId } = req.params
    const { status, supplierId, startDate, endDate } = req.query

    // Handle status as array (from query string like status[]=SENT&status[]=CONFIRMED)
    const statusArray = status ? ((Array.isArray(status) ? status : [status]) as PurchaseOrderStatus[]) : undefined

    const filters = {
      status: statusArray,
      supplierId: supplierId as string | undefined,
      startDate: startDate ? new Date(startDate as string) : undefined,
      endDate: endDate ? new Date(endDate as string) : undefined,
    }

    res.json({ success: true, data: await purchaseOrderService.getPurchaseOrders(venueId, filters) })
  } catch (error) {
    next(error)
  }
}

/** D54: por artículo, las órdenes abiertas de la sucursal que ya lo traen (aviso «Ya viene en camino»). */
export async function getYaPedido(req: Request, res: Response, next: NextFunction) {
  try {
    const lista = (v: unknown) => (typeof v === 'string' && v ? v.split(',') : [])
    const data = await pedidoEnOrdenesAbiertas(req.params.venueId, {
      rawMaterialIds: lista(req.query.rawMaterialIds),
      productIds: lista(req.query.productIds),
      excludeOrderId: typeof req.query.excludeOrderId === 'string' ? req.query.excludeOrderId : undefined,
    })
    res.json({ success: true, data })
  } catch (error) {
    next(error)
  }
}

export async function getPendingPurchaseOrders(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId } = req.params
    const countPending = (db: Prisma.TransactionClient) =>
      db.purchaseOrder.count({ where: { venueId, ...purchaseOrderService.pendingPurchaseOrderWhere() } })
    if (req.query.countOnly === 'true') {
      res.json({ success: true, pendingCount: await countPending(prisma) })
      return
    }

    const search = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 120) : undefined
    const requestedPage = Number(req.query.page)
    const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 && requestedPage < 100_000 ? requestedPage : 1
    const take = 20
    const [data, pendingCount, matchingCount] = await prisma.$transaction(
      async tx => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`
        return Promise.all([
          purchaseOrderService.getPurchaseOrders(venueId, { pending: { skip: (page - 1) * take, take, search } }, tx),
          countPending(tx),
          search ? tx.purchaseOrder.count({ where: { venueId, ...purchaseOrderService.pendingPurchaseOrderWhere(search) } }) : null,
        ])
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    )
    res.json({ success: true, data, pendingCount, pagination: { page, pageSize: take, total: matchingCount ?? pendingCount } })
  } catch (error) {
    next(error)
  }
}

/**
 * Get a single purchase order by ID
 */
export async function getPurchaseOrder(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, purchaseOrderId } = req.params

    const purchaseOrder = await getPurchaseOrderWithReview(venueId, purchaseOrderId)

    if (!purchaseOrder) {
      throw new AppError('Purchase order not found', 404)
    }

    // hz:bac16d16:D1: lo mismo que ve la tablet. `getPurchaseOrder` trae el proveedor completo, aunque su tipo no lo diga.
    const correoAlProveedor = await correoDeLaOrden(purchaseOrder as unknown as OrdenQueSeRevisa & { updatedAt: Date })
    res.json({ success: true, data: { ...purchaseOrder, correoAlProveedor } })
  } catch (error) {
    next(error)
  }
}

/** «Mandar por correo» desde la ficha del panel (hz:bac16d16:D1): el mismo envío que la tablet; repetir la petición no manda otro. */
export async function mandarPorCorreo(req: Request, res: Response, next: NextFunction) {
  try {
    if (!req.authContext) throw new AppError('Inicia sesión para mandar la orden.', 401)
    const { venueId, purchaseOrderId } = req.params
    const { updatedAt, correo, revision } = req.body
    const data = await mandarCorreoDeLaOrden({
      venueId,
      purchaseOrderId,
      staffId: req.authContext.userId,
      vista: updatedAt,
      correo,
      revision,
      provenance: { source: 'DASHBOARD' },
    })
    res.json({ success: true, data })
  } catch (error) {
    next(error)
  }
}

export async function confirmAutoReorderSend(req: Request, res: Response, next: NextFunction) {
  try {
    if (!req.authContext) throw new AppError('Inicia sesión para enviar la orden.', 401)
    const { venueId, purchaseOrderId } = req.params
    const data = await confirmAutoReorder(venueId, purchaseOrderId, req.authContext.userId, req.body.reviewKey)
    res.status(202).json({ success: true, data })
  } catch (error) {
    next(error)
  }
}

export async function resendAutoReorder(req: Request, res: Response, next: NextFunction) {
  try {
    if (!req.authContext) throw new AppError('Inicia sesión para reenviar el correo.', 401)
    const { venueId, purchaseOrderId } = req.params
    const data = await resendAutoReorderEmail(venueId, purchaseOrderId, req.authContext.userId, req.body.confirmationKey)
    res.status(202).json({ success: true, data })
  } catch (error) {
    next(error)
  }
}

/**
 * Create a new purchase order
 */
export async function createPurchaseOrder(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId } = req.params
    const data = req.body
    const staffId = req.authContext?.userId

    const purchaseOrder = await purchaseOrderService.createPurchaseOrder(venueId, data, staffId, 'dashboard')

    res.status(201).json({
      success: true,
      message: 'Purchase order created successfully',
      data: purchaseOrder,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Update an existing purchase order
 */
export async function updatePurchaseOrder(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, purchaseOrderId } = req.params
    const data = req.body
    const staffId = req.authContext?.userId

    const purchaseOrder = await purchaseOrderService.updatePurchaseOrder(venueId, purchaseOrderId, data, staffId)

    res.json({
      success: true,
      message: 'Purchase order updated successfully',
      data: purchaseOrder,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Delete a purchase order
 */
export async function deletePurchaseOrder(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, purchaseOrderId } = req.params

    const purchaseOrder = await purchaseOrderService.deletePurchaseOrder(venueId, purchaseOrderId)

    res.json({
      success: true,
      message: 'Purchase order deleted successfully',
      data: purchaseOrder,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Approve a purchase order
 */
export async function approvePurchaseOrder(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, purchaseOrderId } = req.params
    const staffId = req.authContext?.userId

    const purchaseOrder = await purchaseOrderService.approvePurchaseOrder(venueId, purchaseOrderId, staffId)

    res.json({
      success: true,
      message: 'Purchase order approved successfully',
      data: purchaseOrder,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Receive a purchase order
 */
export async function receivePurchaseOrder(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, purchaseOrderId } = req.params
    const data = req.body
    const staffId = req.authContext?.userId

    const purchaseOrder = await purchaseOrderService.receivePurchaseOrder(venueId, purchaseOrderId, data, staffId)

    res.json({
      success: true,
      message: 'Purchase order received successfully',
      data: purchaseOrder,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Cancel a purchase order
 */
/**
 * Rechazar una orden de compra.
 *
 * RECHAZAR NO ES CANCELAR, y hasta hoy el dashboard las confundía: su botón
 * "Rechazar" llamaba a cancelar, por eso `rejectedBy`, `rejectedAt` y
 * `rejectionReason` estaban vacíos en todas las órdenes de la base.
 *
 * La diferencia importa: una orden CANCELADA está muerta; una RECHAZADA la corrige
 * quien la capturó y la vuelve a mandar. Sin esa vuelta, rechazar es irreversible y
 * la gente deja de usar la autorización.
 */
export async function rejectPurchaseOrder(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, purchaseOrderId } = req.params
    const { reason } = req.body
    const staffId = req.authContext?.userId

    const purchaseOrder = await purchaseOrderWorkflow.rejectPurchaseOrder(venueId, purchaseOrderId, reason, staffId)

    res.json({ success: true, message: 'Orden de compra rechazada', data: purchaseOrder })
  } catch (error) {
    next(error)
  }
}

/**
 * Enviar una orden a autorización. Acepta borradores y órdenes rechazadas —esto
 * último es el ciclo de corregir y reenviar.
 */
export async function submitPurchaseOrderForApproval(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, purchaseOrderId } = req.params
    const staffId = req.authContext?.userId

    const purchaseOrder = await purchaseOrderWorkflow.submitForApproval(venueId, purchaseOrderId, staffId)

    res.json({ success: true, message: 'Orden enviada a autorización', data: purchaseOrder })
  } catch (error) {
    next(error)
  }
}

export async function cancelPurchaseOrder(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, purchaseOrderId } = req.params
    const { reason } = req.body
    const staffId = req.authContext?.userId

    const purchaseOrder = await purchaseOrderService.cancelPurchaseOrder(
      venueId,
      purchaseOrderId,
      reason,
      staffId,
      req.body.onlyPendingAutoReorder === true,
    )

    res.json({
      success: true,
      message: 'Purchase order cancelled successfully',
      data: purchaseOrder,
    })
  } catch (error) {
    next(error)
  }
}

/** «Cerrar lo que falta» (hz:5e629f81:D1): vista previa con `dryRun`, o el cierre. */
export async function cerrarLoQueFalta(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, purchaseOrderId } = req.params
    const data = await purchaseOrderService.cerrarLoQueFalta(venueId, purchaseOrderId, req.body, req.authContext?.userId)
    res.json({ success: true, data })
  } catch (error) {
    next(error)
  }
}

/**
 * Get purchase order statistics
 */
export async function getPurchaseOrderStats(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId } = req.params
    const { startDate, endDate } = req.query

    const stats = await purchaseOrderService.getPurchaseOrderStats(
      venueId,
      startDate ? new Date(startDate as string) : undefined,
      endDate ? new Date(endDate as string) : undefined,
    )

    res.json({
      success: true,
      data: stats,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Update purchase order fees (tax rate and/or commission rate)
 */
export async function updatePurchaseOrderFees(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, purchaseOrderId } = req.params
    const data = req.body

    const staffId = req.authContext?.userId

    const purchaseOrder = await purchaseOrderService.updatePurchaseOrderFees(venueId, purchaseOrderId, data, staffId)

    res.json({
      success: true,
      message: 'Purchase order fees updated successfully',
      data: purchaseOrder,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Update individual purchase order item status
 */
export async function updatePurchaseOrderItemStatus(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, purchaseOrderId, itemId } = req.params
    const data = req.body
    const staffId = (req as any).authContext?.userId as string | undefined

    await purchaseOrderService.updatePurchaseOrderItemStatus(venueId, purchaseOrderId, itemId, data, staffId)

    res.json({
      success: true,
      message: 'Purchase order item status updated successfully',
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Recalculate purchase order status based on current item statuses
 */
export async function recalculateStatus(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, purchaseOrderId } = req.params

    // El actor viaja: esta llamada es la que CIERRA la recepción en el flujo del
    // dashboard (recibe renglón por renglón y luego recalcula), así que es donde se
    // sella quién recibió. Sin él, `receivedBy` quedaba en NULL.
    await purchaseOrderService.recalculatePurchaseOrderStatus(venueId, purchaseOrderId, req.authContext?.userId)

    res.status(200).json({ message: 'Status recalculated successfully' })
  } catch (error) {
    next(error)
  }
}

/**
 * Mark all items in a purchase order as RECEIVED
 */
export async function receiveAllItems(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, purchaseOrderId } = req.params
    const data = req.body
    const staffId = req.authContext?.userId

    const purchaseOrder = await purchaseOrderService.receiveAllItems(venueId, purchaseOrderId, data, staffId)

    res.json({
      success: true,
      message: 'All items marked as received successfully',
      data: purchaseOrder,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Mark all items in a purchase order as NOT_PROCESSED
 */
export async function receiveNoItems(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, purchaseOrderId } = req.params
    const data = req.body

    const purchaseOrder = await purchaseOrderService.receiveNoItems(venueId, purchaseOrderId, data, (req as any).authContext?.userId)

    res.json({
      success: true,
      message: 'All items marked as not processed successfully',
      data: purchaseOrder,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Generate labels for purchase order items
 */
export async function generateLabels(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, purchaseOrderId } = req.params
    const config = req.body

    const { pdfBuffer, totalLabels } = await purchaseOrderService.generateLabels(venueId, purchaseOrderId, config)

    // Set headers for PDF download
    res.setHeader('Content-Type', 'application/pdf')
    res.setHeader('Content-Disposition', `attachment; filename="etiquetas-${purchaseOrderId}-${Date.now()}.pdf"`)
    res.setHeader('X-Total-Labels', totalLabels.toString())

    // Send PDF buffer
    res.send(pdfBuffer)
  } catch (error) {
    next(error)
  }
}

/**
 * Generate PDF for purchase order
 */
export async function generatePDF(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, purchaseOrderId } = req.params

    const pdfBuffer = await purchaseOrderService.generatePurchaseOrderPDF(venueId, purchaseOrderId)

    // Set headers for PDF download
    res.setHeader('Content-Type', 'application/pdf')
    res.setHeader('Content-Disposition', `attachment; filename="orden-compra-${purchaseOrderId}.pdf"`)

    // Send PDF buffer
    res.send(pdfBuffer)
  } catch (error) {
    next(error)
  }
}
