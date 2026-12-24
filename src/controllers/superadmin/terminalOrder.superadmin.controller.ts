import { Request, Response, NextFunction } from 'express'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { ConflictError } from '@/errors/AppError'
import {
  approveSpei,
  assignSerials,
  buscarOtrosPedidosSpei,
  corregirGuia,
  markDelivered,
  markShipped,
  quienAprueba,
  rejectSpei,
} from '@/services/dashboard/terminalOrder/terminalOrder.service'
import { asyncHandler } from '@/utils/asyncHandler'

/**
 * Superadmin controllers for the TPV Shop fulfillment workflow.
 *
 * Endpoints (mounted under /api/v1/dashboard/superadmin/tpv-orders):
 *   GET    /                  → list every TerminalOrder (cross-venue)
 *   GET    /:id               → get one order with full detail
 *   POST   /:id/assign-serials → create Terminals + advance to SERIALS_ASSIGNED
 *   POST   /:id/mark-shipped  → advance to SHIPPED (+ tracking)
 *   POST   /:id/corregir-guia → fix carrier/tracking while SHIPPED, and email the customer the right one
 *   POST   /:id/mark-delivered → advance to DELIVERED
 *   POST   /:id/aprobar-comprobante  → SPEI: PROOF_UPLOADED → PAID, a nombre de quien aprueba
 *   POST   /:id/rechazar-comprobante → SPEI: PROOF_UPLOADED → REJECTED (+ motivo, que le llega al cliente)
 *
 * All routes require SUPERADMIN role (enforced by parent superadmin.routes.ts).
 */

export async function listAllOrdersHandler(_req: Request, res: Response, next: NextFunction) {
  try {
    const orders = await prisma.terminalOrder.findMany({
      include: {
        items: true,
        venue: { select: { id: true, name: true, slug: true } },
        _count: { select: { terminals: true } },
      },
      orderBy: { createdAt: 'desc' },
    })
    res.json({ success: true, data: orders })
  } catch (error) {
    next(error)
  }
}

export async function getOrderHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const order = await prisma.terminalOrder.findUnique({
      where: { id: req.params.id },
      include: {
        items: true,
        venue: { select: { id: true, name: true, slug: true, organizationId: true } },
        terminals: {
          select: {
            id: true,
            name: true,
            serialNumber: true,
            activationCode: true,
            status: true,
            activationCodeExpiry: true,
          },
        },
        createdBy: { select: { id: true, firstName: true, lastName: true, email: true } },
      },
    })
    if (!order) {
      res.status(404).json({ success: false, error: 'Not found' })
      return
    }
    const otrosPedidosSpei =
      order.paymentMethod === 'SPEI' && order.paymentStatus === 'PROOF_UPLOADED' ? await buscarOtrosPedidosSpei(order) : null
    res.json({ success: true, data: { ...order, otrosPedidosSpei } })
  } catch (error) {
    next(error)
  }
}

export async function assignSerialsHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const staff = req.authContext
    const assignedBy = staff?.userId ?? 'unknown@avoqado.io'
    const updated = await assignSerials({
      orderId: req.params.id,
      assignedBy,
      items: req.body.items,
    })
    res.json({ success: true, data: updated })
  } catch (error) {
    logger.error('assignSerialsHandler failed', {
      error: error instanceof Error ? error.message : String(error),
    })
    if (error instanceof Error) {
      res.status(400).json({ success: false, error: error.message })
      return
    }
    next(error)
  }
}

export async function markShippedHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const updated = await markShipped({
      orderId: req.params.id,
      trackingNumber: req.body.trackingNumber,
      carrier: req.body.carrier,
      staffId: req.authContext?.userId,
    })
    res.json({ success: true, data: updated })
  } catch (error) {
    if (error instanceof Error) {
      res.status(400).json({ success: false, error: error.message })
      return
    }
    next(error)
  }
}

export async function corregirGuiaHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const updated = await corregirGuia({
      orderId: req.params.id,
      trackingNumber: req.body.trackingNumber,
      carrier: req.body.carrier,
      staffId: req.authContext?.userId,
    })
    res.json({ success: true, data: updated })
  } catch (error) {
    if (error instanceof Error) {
      res.status(400).json({ success: false, error: error.message })
      return
    }
    next(error)
  }
}

export async function markDeliveredHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const updated = await markDelivered({ orderId: req.params.id })
    res.json({ success: true, data: updated })
  } catch (error) {
    if (error instanceof Error) {
      res.status(400).json({ success: false, error: error.message })
      return
    }
    next(error)
  }
}

/**
 * Aprobar o rechazar el comprobante SPEI con sesión (hz:7ec64f51:D13): no depende de la liga del correo, que vence a los 7 días o pudo no
 * llegar. Los errores del servicio pasan tal cual (409 con su código).
 */
export const aprobarComprobanteHandler = asyncHandler(async (req, res) => {
  const { id: staffId, email } = await quienAprueba(req.authContext!.userId)
  try {
    const data = await approveSpei({
      orderId: req.params.id,
      approvedBy: email,
      staffId,
      comprobanteSubidoEn: new Date(req.body.comprobanteSubidoEn),
    })
    res.json({ success: true, data: { orderId: data.id, orderNumber: data.orderNumber } })
  } catch (error) {
    // Planes libres C2: un pedido CON_DEPOSITO sólo se paga con los datos de su depósito; lo frena la base.
    if (error instanceof Error && error.message.includes('SPEI_SIN_DEPOSITO'))
      throw new ConflictError('Este pedido se aprueba con los datos de su depósito', 'APRUEBA_CON_CLAVE')
    throw error
  }
})

export const rechazarComprobanteHandler = asyncHandler(async (req, res) => {
  const { id: staffId, email } = await quienAprueba(req.authContext!.userId)
  const data = await rejectSpei({
    orderId: req.params.id,
    rejectedBy: email,
    staffId,
    comprobanteSubidoEn: new Date(req.body.comprobanteSubidoEn),
    reason: req.body.reason,
  })
  res.json({ success: true, data: { orderId: data.id, orderNumber: data.orderNumber } })
})
