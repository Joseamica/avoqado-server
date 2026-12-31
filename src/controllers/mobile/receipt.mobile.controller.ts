/**
 * Receipt Mobile Controller
 *
 * Handles sending digital receipts via email and WhatsApp from mobile apps.
 * Supports lookup by receiptAccessKey OR paymentId.
 */

import { Request, Response, NextFunction } from 'express'
import prisma from '../../utils/prismaClient'
import { ReceiptStatus } from '@prisma/client'
import * as receiptService from '../../services/dashboard/receipt.dashboard.service'
import { reciboCanonicoDelPago } from '../../services/shared/reciboCanonico'
import { ticketTotalsDelSnapshot } from '../../services/shared/ticketTotals'
import { sendReceiptWhatsApp } from '../../services/whatsapp.service'
import { contactoParaElRecibo } from '@/services/customers/contactoDeLaFicha'
import logger from '@/config/logger'
import { BadRequestError } from '@/errors/AppError'
import { telefonoTapado } from '@/observability/contactosTapados'

/**
 * Find or create a receipt by accessKey or paymentId.
 * If paymentId is given and no receipt exists, generates one.
 */
async function findOrCreateReceipt(venueId: string, receiptAccessKey?: string, paymentId?: string) {
  if (receiptAccessKey) {
    const receipt = await prisma.digitalReceipt.findUnique({
      where: { accessKey: receiptAccessKey },
      include: {
        payment: {
          select: { venueId: true, status: true },
        },
      },
    })

    if (!receipt || receipt.payment?.venueId !== venueId) {
      return null
    }
    if (receipt.payment.status === 'FAILED') throw new BadRequestError('Este pago no se completó, así que no tiene ticket.')

    return receipt
  }

  if (paymentId) {
    // Look for existing receipt: el canónico del cobro (r4 R4-A1), el mismo que el TPV y el dashboard.
    const existing = await reciboCanonicoDelPago(prisma, paymentId, { where: { payment: { venueId, status: { not: 'FAILED' } } } })
    if (existing) return existing

    // Generate receipt on-the-fly (niega el de un pago que falló, hz:2949dded:D4)
    return receiptService.generateAndStoreReceipt(venueId, paymentId)
  }

  return null
}

/**
 * POST /venues/:venueId/receipts/send-email
 * Send a digital receipt via email.
 *
 * Body: { receiptAccessKey?: string, paymentId?: string, email?: string, recipientCustomerId?: string }
 */
export async function sendReceiptEmail(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId } = req.params
    const { receiptAccessKey, paymentId, recipientCustomerId } = req.body
    let { email } = req.body

    if ((!receiptAccessKey && !paymentId) || (!email && !recipientCustomerId)) {
      res.status(400).json({
        success: false,
        message: 'Se requiere (receiptAccessKey o paymentId) y email',
      })
      return
    }

    const receipt = await findOrCreateReceipt(venueId, receiptAccessKey, paymentId)

    if (!receipt) {
      res.status(404).json({
        success: false,
        message: 'Recibo no encontrado',
      })
      return
    }

    email = email || (await contactoParaElRecibo(venueId, recipientCustomerId, 'email'))

    // Update recipient email
    await prisma.digitalReceipt.update({
      where: { id: receipt.id },
      data: { recipientEmail: email },
    })

    // Send email using existing service
    await receiptService.sendReceiptByEmail(receipt.id, email)

    logger.info(`Receipt email sent via mobile`, {
      receiptId: receipt.id,
      email,
    })

    res.json({
      success: true,
      message: 'Recibo enviado por correo electrónico',
    })
  } catch (error) {
    next(error)
  }
}

/**
 * POST /venues/:venueId/receipts/send-whatsapp
 * Send a digital receipt via WhatsApp Business API.
 *
 * Body: { receiptAccessKey?: string, paymentId?: string, phone?: string, recipientCustomerId?: string }
 */
export async function sendReceiptWhatsapp(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId } = req.params
    const { receiptAccessKey, paymentId, recipientCustomerId } = req.body
    let { phone } = req.body

    if ((!receiptAccessKey && !paymentId) || (!phone && !recipientCustomerId)) {
      res.status(400).json({
        success: false,
        message: 'Se requiere (receiptAccessKey o paymentId) y phone',
      })
      return
    }

    const receipt = await findOrCreateReceipt(venueId, receiptAccessKey, paymentId)

    if (!receipt) {
      res.status(404).json({
        success: false,
        message: 'Recibo no encontrado',
      })
      return
    }

    phone = phone || (await contactoParaElRecibo(venueId, recipientCustomerId, 'phone'))

    // Extract data from snapshot for WhatsApp message
    const dataSnapshot = receipt.dataSnapshot as any
    const venueName = dataSnapshot?.venue?.name || 'Sucursal'
    // m-1 (A7-R8): el MISMO total que el recibo, en magnitud (una cuenta dividida no dice el total de la orden; una devolución,
    // sin «−»). Sin el cobro en el snapshot, el respaldo de siempre.
    const totalAmount =
      ticketTotalsDelSnapshot(dataSnapshot)?.total ?? (dataSnapshot?.payment?.totalAmount || dataSnapshot?.order?.total || 0)
    const currency = dataSnapshot?.venue?.currency || 'MXN'
    const formattedTotal = `$${Number(totalAmount).toFixed(2)} ${currency}`

    const receiptUrl = `${process.env.FRONTEND_URL}/receipts/public/${receipt.accessKey}`

    // Send via WhatsApp
    await sendReceiptWhatsApp(phone, {
      venueName,
      totalAmount: formattedTotal,
      receiptUrl,
    })

    // Update receipt with phone and status
    await prisma.digitalReceipt.update({
      where: { id: receipt.id },
      data: {
        recipientPhone: phone,
        status: ReceiptStatus.SENT,
        sentAt: new Date(),
      },
    })

    logger.info(`Receipt WhatsApp sent via mobile`, {
      receiptId: receipt.id,
      phone: telefonoTapado(phone),
    })

    res.json({
      success: true,
      message: 'Recibo enviado por WhatsApp',
    })
  } catch (error) {
    next(error)
  }
}
