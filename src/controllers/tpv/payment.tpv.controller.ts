import { NextFunction, Request, Response } from 'express'
import { alcanceDeHistorialDeLaPeticion } from '../../services/shared/alcanceDeHistorial'
import { customerAttributionActorForRecordedPayment } from '../../middlewares/customerAttribution.middleware'
import { BadRequestError, NotFoundError } from '../../errors/AppError'

import * as paymentTpvService from '../../services/tpv/payment.tpv.service'
import * as saleVerificationService from '../../services/tpv/sale-verification.service'
import * as receiptDashboardService from '../../services/dashboard/receipt.dashboard.service'
import { cuentaDondeQuedo } from '../../services/shared/cuentaUnida'
import { ticketTotalsDelSnapshot } from '../../services/shared/ticketTotals'
import { sendReceiptWhatsApp } from '../../services/whatsapp.service'
import prisma from '../../utils/prismaClient'
import logger from '../../config/logger'

import { esEvidenciaDeConciliacion } from '../../services/tpv/segundaCaptura'

export async function getPayments(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const orgId = req.authContext?.orgId // 1. Extract from req (Controller)

    const venueId: string = req.params.venueId // 3. Extract from req (Controller, already validated)

    // 4. Extract query parameters with defaults
    const pageSize = Number(req.query.pageSize || '10')
    const pageNumber = Number(req.query.pageNumber || '1')

    // 5. Validate pagination parameters
    if (isNaN(pageSize) || isNaN(pageNumber) || pageSize <= 0 || pageNumber <= 0) {
      throw new BadRequestError('Invalid pagination parameters. pageSize and pageNumber must be positive numbers')
    }

    // 6. Extract filter parameters from body
    const filters = {
      fromDate: req.body?.fromDate,
      toDate: req.body?.toDate,
      staffId: req.body?.staffId,
      alcance: await alcanceDeHistorialDeLaPeticion(req, venueId),
    }

    // 7. Call service with clean data (Controller delegates)
    const result = await paymentTpvService.getPayments(venueId, pageSize, pageNumber, filters, orgId)

    // 8. Send HTTP response (Controller)
    res.status(200).json({
      success: true,
      data: result.data,
      meta: result.meta,
    })
  } catch (error) {
    next(error) // 9. HTTP error handling (Controller)
  }
}

/**
 * Record a payment for a specific table
 * @param req Request with payment data
 * @param res Response
 * @param next Next function for error handling
 */
/**
 * D8: la marca de `checkPermission` viaja al servicio, que encola el aviso en la transacción que crea el Payment. Se sobreescribe
 * SIEMPRE desde la petición: el cuerpo nunca la pone.
 */
function marcaDeCobroSinPermiso(req: Request) {
  const marca = (req as any).cobroSinPermiso as { permiso: string; rol: string | null } | undefined
  if (!marca) return null
  return {
    staffId: req.authContext?.userId ?? null,
    rol: marca.rol,
    permiso: marca.permiso,
    terminalSerial: req.authContext?.terminalSerialNumber ?? null,
  }
}

export async function recordPayment(req: Request, res: Response, next: NextFunction): Promise<void> {
  // Cuándo ENTRÓ la petición, antes de cualquier espera: la cota de la hora de la venta de la cola (`loyaltySaleAt`, Codex r2 #3).
  const llegada = new Date()
  try {
    const orgId = req.authContext?.orgId
    const userId = req.authContext?.userId
    const venueId: string = req.params.venueId
    const orderId: string = req.params.orderId

    // Extract payment data from request body (already validated by schema)
    const paymentData = req.body

    // 🔴 La TERMINAL es un aparato de tarjeta: sus medios son efectivo y tarjeta, no el
    // catálogo de tipos propios del negocio ("Uber Eats", vales). Ese catálogo vive en
    // el POS (`/mobile/...`). El servicio de cobro es compartido, así que el candado va
    // en la frontera del namespace, que es donde se sabe quién está llamando.
    if (paymentData.tenderTypeId != null) {
      throw new BadRequestError('La terminal no maneja formas de pago personalizadas. Registra este cobro desde el punto de venta.')
    }

    // Auto-inject deviceSerialNumber from JWT if not provided by client
    if (!paymentData.deviceSerialNumber && req.authContext?.terminalSerialNumber) {
      paymentData.deviceSerialNumber = req.authContext.terminalSerialNumber
    }
    // S0 (P1-2, Codex): el serial que ARBITRA a qué solicitud POS→terminal pertenece el registro es el del TOKEN,
    // siempre — el body puede traer `deviceSerialNumber` y para esto no se le cree. Se sobreescribe sin condición.
    paymentData.authenticatedTerminalSerial = req.authContext?.terminalSerialNumber ?? null
    paymentData.cobroSinPermiso = marcaDeCobroSinPermiso(req)

    // Call service to record the payment
    const result = await paymentTpvService.recordOrderPayment(venueId, orderId, paymentData, userId, orgId, llegada)

    // 📸 NON-BLOCKING VERIFICATION: Create PENDING SaleVerification for SERIALIZED_INVENTORY payments
    // Same logic as recordFastPayment — serialized sales can come through order payment route too
    // S0: una posible segunda captura es evidencia, no una venta: no se le crea verificación.
    if (paymentData.serialNumbers?.length > 0 && userId && !esEvidenciaDeConciliacion(result as Record<string, unknown>)) {
      try {
        const existingVerification = await prisma.saleVerification.findUnique({
          where: { paymentId: result.id },
        })

        if (!existingVerification) {
          await saleVerificationService.createPendingSaleVerification({
            venueId,
            paymentId: result.id,
            staffId: userId,
            isPortabilidad: paymentData.isPortabilidad ?? false,
            serialNumbers: paymentData.serialNumbers,
            scannedProducts: paymentData.verificationBarcodes
              ? paymentData.verificationBarcodes.map((barcode: string) => ({
                  barcode,
                  format: 'UNKNOWN',
                  hasInventory: false,
                  quantity: 1,
                }))
              : [],
            deviceId: paymentData.deviceSerialNumber,
          })
        }
      } catch (verificationError: any) {
        // Non-blocking: don't fail the payment if verification creation fails
        logger.error(`⚠️ [ORDER PAYMENT] Failed to create PENDING verification (non-blocking)`, {
          paymentId: result.id,
          error: verificationError.message,
        })
      }
    }

    // S7: la cuenta se juntó mientras el cobro viajaba. La respuesta nombra la que cobró la terminal y, aparte, donde quedó.
    const pedida =
      result.orderId && result.orderId !== orderId
        ? await prisma.order.findUnique({ where: { id: orderId, venueId }, select: { mergedIntoOrderId: true } })
        : null
    const quedoEn = pedida && (await cuentaDondeQuedo(prisma, venueId, pedida.mergedIntoOrderId, result.orderId))

    // Send success response
    res.status(201).json({
      success: true,
      data:
        quedoEn && quedoEn.id === result.orderId
          ? { ...result, orderId, cuentaAparte: { orderId: quedoEn.id, orderNumber: quedoEn.orderNumber } }
          : result,
      message: 'Payment recorded successfully',
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Record a fast payment (without specific table)
 * @param req Request with payment data
 * @param res Response
 * @param next Next function for error handling
 */
export async function recordFastPayment(req: Request, res: Response, next: NextFunction): Promise<void> {
  // Cuándo ENTRÓ la petición, antes de cualquier espera: la cota de la hora de la venta de la cola (`loyaltySaleAt`, Codex r2 #3).
  const llegada = new Date()
  try {
    const orgId = req.authContext?.orgId
    const userId = req.authContext?.userId
    const venueId: string = req.params.venueId

    // Extract payment data from request body (already validated by schema)
    const paymentData = req.body

    // 🔴 La TERMINAL es un aparato de tarjeta: sus medios son efectivo y tarjeta, no el
    // catálogo de tipos propios del negocio ("Uber Eats", vales). Ese catálogo vive en
    // el POS (`/mobile/...`). El servicio de cobro es compartido, así que el candado va
    // en la frontera del namespace, que es donde se sabe quién está llamando.
    if (paymentData.tenderTypeId != null) {
      throw new BadRequestError('La terminal no maneja formas de pago personalizadas. Registra este cobro desde el punto de venta.')
    }

    // Auto-inject deviceSerialNumber from JWT if not provided by client
    if (!paymentData.deviceSerialNumber && req.authContext?.terminalSerialNumber) {
      paymentData.deviceSerialNumber = req.authContext.terminalSerialNumber
    }
    // S0 (P1-2, Codex): el serial que ARBITRA a qué solicitud POS→terminal pertenece el registro es el del TOKEN,
    // siempre — el body puede traer `deviceSerialNumber` y para esto no se le cree. Se sobreescribe sin condición.
    paymentData.authenticatedTerminalSerial = req.authContext?.terminalSerialNumber ?? null
    paymentData.cobroSinPermiso = marcaDeCobroSinPermiso(req)

    // Call service to record the fast payment
    const result = await paymentTpvService.recordFastPayment(
      venueId,
      paymentData,
      userId,
      orgId,
      paymentData.customerId ? await customerAttributionActorForRecordedPayment(req) : {},
      llegada,
    )

    // 📸 NON-BLOCKING VERIFICATION: Create PENDING SaleVerification for SERIALIZED_INVENTORY payments
    // When the TPV sends isPortabilidad/serialNumbers, it means this is a serialized sale
    // that needs proof-of-sale photos. Staff can upload them later from "Pendientes Verificacion"
    // S0: una posible segunda captura es evidencia, no una venta: no se le crea verificación.
    if (paymentData.serialNumbers?.length > 0 && userId && !esEvidenciaDeConciliacion(result as Record<string, unknown>)) {
      try {
        // Only create if no verification was already created in the transaction
        // (the existing flow creates one when verificationPhotos are provided)
        const existingVerification = await prisma.saleVerification.findUnique({
          where: { paymentId: result.id },
        })

        if (!existingVerification) {
          await saleVerificationService.createPendingSaleVerification({
            venueId,
            paymentId: result.id,
            staffId: userId,
            isPortabilidad: paymentData.isPortabilidad ?? false,
            serialNumbers: paymentData.serialNumbers,
            scannedProducts: paymentData.verificationBarcodes
              ? paymentData.verificationBarcodes.map((barcode: string) => ({
                  barcode,
                  format: 'UNKNOWN',
                  hasInventory: false,
                  quantity: 1,
                }))
              : [],
            deviceId: paymentData.deviceSerialNumber,
          })
        }
      } catch (verificationError: any) {
        // Non-blocking: don't fail the payment if verification creation fails
        logger.error(`⚠️ [FAST PAYMENT] Failed to create PENDING verification (non-blocking)`, {
          paymentId: result.id,
          error: verificationError.message,
        })
      }
    }

    // Send success response
    res.status(201).json({
      success: true,
      data: result,
      message: 'Fast payment recorded successfully',
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Get available merchant accounts for a venue
 * @param req Request with venueId parameter
 * @param res Response
 * @param next Next function for error handling
 */
export async function getMerchantAccounts(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const orgId = req.authContext?.orgId
    const venueId: string = req.params.venueId

    // Call service to get merchant accounts
    const result = await paymentTpvService.getVenueMerchantAccounts(venueId, orgId)

    // Send success response
    res.status(200).json({
      success: true,
      data: result,
      message: 'Merchant accounts retrieved successfully',
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Get payment routing configuration for dynamic payment processing
 * @param req Request with venueId parameter and routing data in body
 * @param res Response
 * @param next Next function for error handling
 */
export async function getMentaRoute(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const orgId = req.authContext?.orgId
    const venueId: string = req.params.venueId

    // Extract routing parameters from request body (already validated by schema)
    const routingData = req.body

    // Call service to get payment routing configuration
    const result = await paymentTpvService.getPaymentRouting(venueId, routingData, orgId)

    // Send success response
    res.status(200).json({
      success: true,
      data: result,
      message: 'Payment routing retrieved successfully',
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Send a payment receipt by email
 * @param req Request with venueId, paymentId and recipientEmail
 * @param res Response
 * @param next Next function for error handling
 */
export async function sendPaymentReceipt(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const venueId: string = req.params.venueId
    const paymentId: string = req.params.paymentId
    const { recipientEmail } = req.body

    // Verify that the payment exists and belongs to the venue
    const payment = await prisma.payment.findFirst({
      where: {
        id: paymentId,
        venueId: venueId,
      },
    })

    if (!payment) {
      throw new NotFoundError('Payment not found or does not belong to this venue')
    }

    // Generate (or update) the receipt with the recipient email
    const receipt = await receiptDashboardService.generateAndStoreReceipt(paymentId, recipientEmail)

    // Send the email asynchronously (don't block response)
    receiptDashboardService.sendReceiptByEmail(receipt.id).catch(error => {
      logger.error(`Failed to send receipt email for payment ${paymentId}:`, error)
    })

    logger.info(`Receipt email queued for payment ${paymentId} to ${recipientEmail}`)

    // Send success response
    res.status(200).json({
      success: true,
      receiptId: receipt.id,
      message: 'Recibo enviado exitosamente',
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Send a payment receipt via WhatsApp
 * @param req Request with venueId, paymentId and recipientPhone
 * @param res Response
 * @param next Next function for error handling
 */
export async function sendPaymentReceiptWhatsApp(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const venueId: string = req.params.venueId
    const paymentId: string = req.params.paymentId
    const { recipientPhone } = req.body

    // Verify that the payment exists and belongs to the venue
    const payment = await prisma.payment.findFirst({
      where: {
        id: paymentId,
        venueId: venueId,
      },
    })

    if (!payment) {
      throw new NotFoundError('Payment not found or does not belong to this venue')
    }

    // Generate (or retrieve) the receipt
    const receipt = await receiptDashboardService.generateAndStoreReceipt(paymentId)

    // Extract data from dataSnapshot for WhatsApp template
    const dataSnapshot = receipt.dataSnapshot as any
    const venueName = dataSnapshot?.venue?.name || 'Sucursal'
    const baseAmount = parseFloat(dataSnapshot?.payment?.amount?.toString() || '0')
    const tipAmountVal = parseFloat(dataSnapshot?.payment?.tipAmount?.toString() || '0')
    // m-1 (A7-R8): el MISMO total que el recibo, en magnitud (una devolución sin «−»). Sin el cobro en el snapshot, lo de siempre.
    const totalAmount = (ticketTotalsDelSnapshot(dataSnapshot)?.total ?? baseAmount + tipAmountVal).toFixed(2)
    const receiptUrl = `${process.env.FRONTEND_URL}/receipts/public/${receipt.accessKey}`

    // Send WhatsApp message asynchronously (don't block response)
    sendReceiptWhatsApp(recipientPhone, {
      venueName,
      totalAmount: `$${totalAmount}`,
      receiptUrl,
    }).catch(error => {
      logger.error(`Failed to send WhatsApp receipt for payment ${paymentId}:`, error)
    })

    // Update receipt with phone
    await prisma.digitalReceipt.update({
      where: { id: receipt.id },
      data: { recipientPhone },
    })

    logger.info(`WhatsApp receipt queued for payment ${paymentId} to ${recipientPhone}`)

    res.status(200).json({
      success: true,
      receiptId: receipt.id,
      message: 'Recibo enviado por WhatsApp exitosamente',
    })
  } catch (error) {
    next(error)
  }
}
