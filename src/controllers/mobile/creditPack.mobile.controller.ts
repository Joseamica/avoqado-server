/**
 * Credit Pack Mobile Controller (iOS/Android POS — staff-facing)
 *
 * List packs, look up a customer's balance, sell a pack in person, and redeem a
 * credit. Listing reuses the public service; redemption reuses the dashboard
 * service; the in-person sale + by-id balance live in the mobile service.
 */

import { NextFunction, Request, Response } from 'express'
import { BadRequestError } from '../../errors/AppError'
import prisma from '../../utils/prismaClient'
import { getAvailablePacks } from '../../services/dashboard/creditPack.public.service'
import { redeemItemManually } from '../../services/dashboard/creditPack.dashboard.service'
import { llaveDeLaPeticion } from '../../services/credits/llaveDelMovimiento'
import * as creditPackService from '../../services/mobile/creditPack.mobile.service'
import { firmarFotoDelPaquete, leerFotoDelPaquete } from '../../services/shared/creditPacksOnPaidOrder'

/**
 * Resolve the caller's StaffVenue.id from their Staff.id + venue — CreditTransaction.createdById
 * FKs to StaffVenue.id (not Staff.id), so passing the raw authContext userId would violate the FK
 * and roll the write back. Mirrors the dashboard controller's getStaffVenueId.
 */
async function resolveStaffVenueId(venueId: string, userId: string): Promise<string> {
  const sv = await prisma.staffVenue.findUnique({
    where: { staffId_venueId: { staffId: userId, venueId } },
    select: { id: true },
  })
  if (!sv) throw new Error('Staff no encontrado en esta sucursal')
  return sv.id
}

/**
 * List the venue's active credit packs (optionally only those including a product).
 * @route GET /api/v1/mobile/venues/:venueId/credit-packs
 */
export const listPacks = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId } = req.params
    const productId = req.query.productId as string | undefined
    const packs = await getAvailablePacks(venueId, productId)
    // `saleProof`: la foto firmada de lo que se vende hoy; la app la devuelve al entregar (D4). Sólo en esta ruta del POS.
    return res.json({ success: true, packs: packs.map(pack => ({ ...pack, saleProof: firmarFotoDelPaquete(pack) })) })
  } catch (error) {
    next(error)
  }
}

/**
 * A customer's active, non-expired credit balances.
 * @route GET /api/v1/mobile/venues/:venueId/customers/:customerId/credit-balance
 */
export const getBalance = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, customerId } = req.params
    const result = await creditPackService.getCustomerCreditsById(venueId, customerId)
    return res.json({ success: true, ...result })
  } catch (error) {
    next(error)
  }
}

/**
 * Sell a pack to a customer in person (paid through the POS, not Stripe).
 * @route POST /api/v1/mobile/venues/:venueId/credit-packs/:packId/sell
 */
export const sellPack = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, packId } = req.params
    const { customerId, note, deliveryKey, saleProof, cobradoEnOrden, soldByStaffId } = req.body

    if (!customerId) {
      return res.status(400).json({ success: false, message: 'customerId es requerido' })
    }
    // Opcional (D4): las apps viejas no la mandan y siguen como hoy. Mismo tope que las llaves del cobro.
    if (deliveryKey !== undefined && (typeof deliveryKey !== 'string' || !deliveryKey.trim() || deliveryKey.length > 64)) {
      return res.status(400).json({ success: false, message: 'deliveryKey debe tener entre 1 y 64 caracteres' })
    }

    // D17: opcional; las apps viejas no lo mandan y suman como hoy.
    if (cobradoEnOrden !== undefined && typeof cobradoEnOrden !== 'boolean') {
      return res.status(400).json({ success: false, message: 'cobradoEnOrden debe ser true o false' })
    }

    const staffVenueId = await resolveStaffVenueId(venueId, req.authContext?.userId || '')
    // El monto ya NO viaja en el body: lo pone el servidor con el precio de lista.
    // Para una venta con descuento real está el otro carril: el paquete va como renglón de la
    // cuenta y se entrega al cobrarla (`creditPacksOnPaidOrder`), con el importe de ese renglón.
    // La foto sólo cuenta con llave: sin llave, un reintento crearía otra compra por lo vendido hace días.
    const foto = deliveryKey ? leerFotoDelPaquete(saleProof) : null
    const purchase = await creditPackService.sellPackInPerson(venueId, packId, customerId, staffVenueId, {
      note,
      deliveryKey,
      foto,
      cobradoEnOrden,
      // hz:1f4cd856:D1: opcional, sólo un registro. Uno ilegible se ignora en vez de un 400: no puede atorar un paquete ya cobrado.
      soldByStaffId: typeof soldByStaffId === 'string' && /^[\w-]{1,64}$/.test(soldByStaffId) ? soldByStaffId : undefined,
    })
    return res.status(201).json({ success: true, purchase })
  } catch (error) {
    next(error)
  }
}

/**
 * Redeem one credit from a balance (e.g. when the customer uses a session).
 * @route POST /api/v1/mobile/venues/:venueId/credit-balances/:balanceId/redeem
 */
export const redeemCredit = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, balanceId } = req.params
    // hz:16b4e757:D3: cuántos enseñaba la caja; las versiones viejas y iOS no lo mandan. Si llega ilegible no se ignora: sería perder el freno.
    const { reason, expectedRemaining } = req.body
    if (expectedRemaining !== undefined && !Number.isInteger(expectedRemaining)) {
      throw new BadRequestError('El saldo que se vio debe ser un número entero')
    }

    const staffVenueId = await resolveStaffVenueId(venueId, req.authContext?.userId || '')
    const transaction = await redeemItemManually(
      venueId,
      balanceId,
      staffVenueId,
      reason,
      llaveDeLaPeticion(req),
      undefined,
      expectedRemaining,
    )
    return res.json({ success: true, transaction })
  } catch (error) {
    next(error)
  }
}
