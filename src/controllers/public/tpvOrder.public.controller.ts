import { Request, Response, NextFunction } from 'express'
import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import { verifyApprovalToken, verifySerialAssignmentToken } from '@/services/dashboard/terminalOrder/token.service'
import { approveSpei, assignSerials, buscarOtrosPedidosSpei, rejectSpei } from '@/services/dashboard/terminalOrder/terminalOrder.service'
import { buildMagicLinkUrls } from '@/services/dashboard/terminalOrder/urls'

/**
 * Public, token-protected endpoints for the SPEI approve/reject magic-link
 * flow. No session cookie or Bearer auth — possession of the signed JWT in
 * `?token=...` proves authorization. The token must encode the same orderId
 * as the URL.
 */

/**
 * Distinguish expected idempotent re-fires (the magic-link page hits the same
 * endpoint twice in React StrictMode, or sales double-clicks the email link,
 * or sales refreshes the success page) from real failures. The service throws
 * `… (estado actual: <Y>)` or `… ya está en uso` when the order
 * has already advanced past the action's required state — that's a no-op, not an error.
 *
 * Returning `true` makes the caller log at `info` instead of `error` so
 * monitoring / alerting doesn't get paged for harmless re-fires.
 */
function isAlreadyAdvancedError(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  return /\(estado actual: [A-Z_]+\)|ya está en uso/.test(err.message)
}

/**
 * POST /api/v1/public/tpv-orders/:id/approve?token=...
 *
 * La página de la liga «Aprobar» enseña el pedido (`approve/check`) y llama aquí cuando la persona toca el botón
 * (hz:7ec64f51:D13). We verify the token, ensure it matches the URL's orderId, then call
 * approveSpei which transitions the order to PAID + AWAITING_SERIALS.
 */
export async function approveOrderHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const { id } = req.params
    const token = String(req.query.token ?? '')
    let payload
    try {
      payload = verifyApprovalToken(token)
    } catch (err) {
      res.status(401).json({
        success: false,
        error: err instanceof Error ? err.message : 'Token inválido',
      })
      return
    }
    if (payload.orderId !== id) {
      res.status(403).json({ success: false, error: 'Token does not match this order' })
      return
    }

    const updated = await approveSpei({ orderId: id, approvedBy: 'magic-link', token })
    res.json({
      success: true,
      data: { orderId: updated.id, orderNumber: updated.orderNumber },
    })
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    // Planes libres C2: un pedido CON_DEPOSITO sólo se paga con los datos de su depósito; la base lo frena y aquí se dice dónde.
    if (msg.includes('SPEI_SIN_DEPOSITO')) {
      logger.info('approveOrderHandler: el pedido se aprueba con su depósito en el SUPERADMIN', { orderId: req.params.id })
      res.status(409).json({
        success: false,
        code: 'APRUEBA_CON_CLAVE',
        error: 'Apruébalo en el SUPERADMIN con los datos del depósito',
        revisarEn: buildMagicLinkUrls(req.params.id, String(req.query.token ?? '')).adminUiUrl,
      })
      return
    }
    if (isAlreadyAdvancedError(error)) {
      logger.info('approveOrderHandler idempotent re-fire (order already advanced)', {
        orderId: req.params.id,
        reason: msg,
      })
    } else {
      logger.error('approveOrderHandler failed', { error: msg })
    }
    if (error instanceof Error) {
      res.status(400).json({ success: false, error: error.message })
      return
    }
    next(error)
  }
}

/**
 * POST /api/v1/public/tpv-orders/:id/reject?token=...
 * Body: { reason: string }
 *
 * Sales operator submits a reject reason via the magic-link reject page.
 * Token is verified the same way as approve; the reason is forwarded to
 * rejectSpei (validated upstream via Zod).
 */
export async function rejectOrderHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const { id } = req.params
    const token = String(req.query.token ?? '')
    let payload
    try {
      payload = verifyApprovalToken(token)
    } catch (err) {
      res.status(401).json({
        success: false,
        error: err instanceof Error ? err.message : 'Token inválido',
      })
      return
    }
    if (payload.orderId !== id) {
      res.status(403).json({ success: false, error: 'Token does not match this order' })
      return
    }

    const { reason } = req.body
    const updated = await rejectSpei({ orderId: id, reason, rejectedBy: 'magic-link', token })
    res.json({
      success: true,
      data: { orderId: updated.id, orderNumber: updated.orderNumber },
    })
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    if (isAlreadyAdvancedError(error)) {
      logger.info('rejectOrderHandler idempotent re-fire (order already advanced)', {
        orderId: req.params.id,
        reason: msg,
      })
    } else {
      logger.error('rejectOrderHandler failed', { error: msg })
    }
    if (error instanceof Error) {
      res.status(400).json({ success: false, error: error.message })
      return
    }
    next(error)
  }
}

/**
 * GET /api/v1/public/tpv-orders/:id/approve/check?token=...
 *
 * Lo que enseñan las páginas de las ligas «Aprobar» y «Rechazar» antes de decidir: qué pedido es, cuánto, su comprobante, otros
 * pedidos que pudieron usar el mismo depósito y si la liga todavía sirve (`vigente`). Never mutates the order.
 */
export async function approveCheckHandler(req: Request, res: Response, next: NextFunction) {
  const { id } = req.params
  const token = String(req.query.token ?? '')
  try {
    if (verifyApprovalToken(token).orderId !== id) {
      res.status(403).json({ success: false, error: 'Token does not match this order' })
      return
    }
  } catch (err) {
    res.status(401).json({
      success: false,
      error: err instanceof Error ? err.message : 'Token inválido',
    })
    return
  }
  try {
    const order = await prisma.terminalOrder.findUnique({
      where: { id },
      select: {
        id: true,
        orderNumber: true,
        paymentStatus: true,
        totalCents: true,
        currency: true,
        speiProofUrl: true,
        speiApprovalToken: true,
        venue: { select: { name: true, organizationId: true } },
      },
    })
    if (!order) {
      res.status(404).json({ success: false, error: 'Pedido no encontrado' })
      return
    }
    const vigente = order.paymentStatus === 'PROOF_UPLOADED' && order.speiApprovalToken === token
    res.json({
      success: true,
      data: {
        orderId: id,
        valid: true,
        vigente,
        orderNumber: order.orderNumber,
        paymentStatus: order.paymentStatus,
        venueName: order.venue.name,
        totalCents: order.totalCents,
        currency: order.currency,
        speiProofUrl: vigente ? order.speiProofUrl : null,
        otrosPedidosSpei: vigente ? await buscarOtrosPedidosSpei(order) : null,
      },
    })
  } catch (error) {
    next(error)
  }
}

/**
 * GET /api/v1/public/tpv-orders/:id/assign-serials/check?token=...
 *
 * Magic-link landing page hits this before rendering the serial-assignment
 * form. Verifies the token, checks the order is still AWAITING_SERIALS, and
 * returns the order shape (items + venue) so the form can render rows per
 * item with the correct quantity.
 */
export async function assignSerialsCheckHandler(req: Request, res: Response) {
  const { id } = req.params
  const token = String(req.query.token ?? '')
  try {
    const payload = verifySerialAssignmentToken(token)
    if (payload.orderId !== id) {
      res.status(403).json({ success: false, error: 'Token does not match this order' })
      return
    }
    const order = await prisma.terminalOrder.findUnique({
      where: { id },
      include: { items: true, venue: { select: { name: true, slug: true } } },
    })
    if (!order) {
      res.status(404).json({ success: false, error: 'Order not found' })
      return
    }
    if (order.fulfillmentStatus !== 'AWAITING_SERIALS') {
      res.status(409).json({
        success: false,
        error:
          order.fulfillmentStatus === 'CANCELLED'
            ? `El pedido ${order.orderNumber} se canceló: no le asignes terminales.`
            : `El pedido ${order.orderNumber} ya tiene sus números de serie.`,
      })
      return
    }
    res.json({ success: true, data: order })
  } catch (err) {
    res.status(401).json({ success: false, error: err instanceof Error ? err.message : 'Token inválido' })
  }
}

/**
 * POST /api/v1/public/tpv-orders/:id/assign-serials?token=...
 * Body: { items: [{ orderItemId, units: [{ name, serial }] }] }
 *
 * Sales operator submits PAX serial numbers via the magic-link form. The link
 * is a JWT and still verifies after use: a second submit with the same serials
 * answers success without repeating anything, other serials get a 400
 * (assignSerials, hz:710814b0:D2).
 */
export async function assignSerialsPublicHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const { id } = req.params
    const token = String(req.query.token ?? '')
    let payload
    try {
      payload = verifySerialAssignmentToken(token)
    } catch (err) {
      res.status(401).json({ success: false, error: err instanceof Error ? err.message : 'Token inválido' })
      return
    }
    if (payload.orderId !== id) {
      res.status(403).json({ success: false, error: 'Token does not match this order' })
      return
    }

    const updated = await assignSerials({
      orderId: id,
      assignedBy: 'magic-link',
      items: req.body.items,
    })
    // Falta al repetir lo mismo: ese toque no manda correo y no se sabe qué pasó con el primero.
    const clienteAvisado = 'clienteAvisado' in updated ? updated.clienteAvisado : undefined

    // Nadie lo lee para validar: la liga la verifica su firma.
    await prisma.terminalOrder.update({
      where: { id },
      data: { serialAssignmentToken: null, serialAssignmentTokenExpiresAt: null },
    })

    res.json({ success: true, data: { orderId: updated.id, orderNumber: updated.orderNumber, clienteAvisado } })
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    if (isAlreadyAdvancedError(error)) {
      logger.info('assignSerialsPublicHandler idempotent re-fire (order already advanced)', {
        orderId: req.params.id,
        reason: msg,
      })
    } else {
      logger.error('assignSerialsPublicHandler failed', { error: msg })
    }
    if (error instanceof Error) {
      res.status(400).json({ success: false, error: error.message })
      return
    }
    next(error)
  }
}
