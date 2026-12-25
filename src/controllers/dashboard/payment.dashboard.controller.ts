// controllers/payment.controller.ts

import { NextFunction, Request, Response } from 'express'
import * as paymentDashboardService from '../../services/dashboard/payment.dashboard.service'
import { cobroConAfiliacionPublica } from '../../utils/afiliacionPublica'
import * as receiptDashboardService from '../../services/dashboard/receipt.dashboard.service'
import { encodeExport, sendExport, parseColumnsParam, parseFormatParam, getRowCapForFormat } from '../../services/dashboard/export.helpers'

import * as paymentSummaryService from '../../services/dashboard/paymentSummary.dashboard.service'
import {
  LIST_PAGE_SIZE_MAX,
  amountFilterFromQuery,
  clampLegacyPageSize,
  clampPage,
  clampPageSize,
  parseCsv,
} from '../../services/dashboard/listSummary.shared'

import { COBROS_COLUMNAS, COBROS_POR_DEFECTO, type FilaCobro } from '../../services/exports/exportadores/cobros.exportador'
import { decidirCarril, MENSAJE_GET_VIEJO_GRANDE } from '../../services/exports/exportPolicy'
import prisma from '../../utils/prismaClient'
import { loadExchangeLinksForOrders } from '../../services/exchanges/exchangeDetail'
import { cardRefundDelPago } from '../../services/online-ordering/card/refundDeLiga.service'
import { NotFoundError } from '../../errors/AppError'
import logger from '../../config/logger'

/** Un valor de query como cadena no vacía, o undefined. */
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined)
/** CSV o parámetro repetido (arreglo): los dos caminos llegan a parseCsv. */
const list = (v: unknown): string[] | undefined => (Array.isArray(v) ? parseCsv(v.map(String)) : parseCsv(str(v)))

/** Los filtros del listado, tal como llegan en la query (CSV) → `PaymentFilters`. */
function paymentFiltersFromQuery(q: Record<string, unknown>): paymentDashboardService.PaymentFilters {
  return {
    merchantAccountIds: list(q.merchantAccountIds),
    methods: list(q.methods) as any,
    sources: list(q.sources),
    staffIds: list(q.staffIds),
    deviceIds: list(q.deviceIds),
    // Backward-compat single-value filters
    merchantAccountId: str(q.merchantAccountId),
    method: str(q.method) as any,
    source: str(q.source),
    staffId: str(q.staffId),
    search: str(q.search),
    startDate: str(q.startDate),
    endDate: str(q.endDate),
  }
}

// Ruta: GET /venues/:venueId/payments
export async function getPaymentsData(req: Request<{ venueId: string }>, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId } = req.params
    const q = req.query as Record<string, unknown>
    const page = clampPage(q.page)
    const boundedResponse = q.responseMode === 'paginated-v1'
    const pageSize = boundedResponse ? clampPageSize(q.pageSize) : clampLegacyPageSize(q.pageSize)

    const paymentsData = await paymentDashboardService.getPaymentsData(venueId, page, pageSize, paymentFiltersFromQuery(q))

    res.status(200).json({
      ...paymentsData,
      data: paymentsData.data.map(cobroConAfiliacionPublica), // afiliación sin secretos y CLABE ****1234 (hz:9ec1f8a5:D5)
      meta: { ...paymentsData.meta, ...(boundedResponse ? { maxPageSize: LIST_PAGE_SIZE_MAX, responseMode: 'paginated-v1' } : {}) },
    })
  } catch (error) {
    next(error)
  }
}

// Ruta: GET /venues/:venueId/payments/summary — conteos por estado×tipo y sumas, en Postgres
export async function getPaymentsSummary(req: Request<{ venueId: string }>, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId } = req.params
    const q = req.query as Record<string, unknown>
    const summary = await paymentSummaryService.getPaymentsSummary(venueId, paymentFiltersFromQuery(q), {
      subtotal: amountFilterFromQuery(q, 'subtotal'),
      tip: amountFilterFromQuery(q, 'tip'),
      total: amountFilterFromQuery(q, 'total'),
      international: list(q.international),
      cardBrands: list(q.cardBrands),
    })
    res.status(200).json({ success: true, data: summary })
  } catch (error) {
    next(error)
  }
}

// Ruta: GET /venues/:venueId/payments/filter-options — valores distintos para las píldoras
export async function getPaymentsFilterOptions(req: Request<{ venueId: string }>, res: Response, next: NextFunction): Promise<void> {
  try {
    const options = await paymentSummaryService.getPaymentFilterOptions(req.params.venueId)
    res.status(200).json({ success: true, data: options })
  } catch (error) {
    next(error)
  }
}

// Ruta: GET /payments/:paymentId (ejemplo de cómo sería la ruta)
export async function getPayment(req: Request<{ venueId: string; paymentId: string }>, res: Response, next: NextFunction) {
  try {
    const { venueId, paymentId } = req.params
    const payment = await paymentDashboardService.getPaymentById(venueId, paymentId)
    const exchange = payment.orderId
      ? (await loadExchangeLinksForOrders(prisma, venueId, [payment.orderId])).get(payment.orderId)
      : undefined
    // hz:866db0a4:D5: si es de una liga de Stripe, si puede regresar a la tarjeta y cómo van sus reembolsos.
    const cardRefund = payment.processor === 'stripe' ? await cardRefundDelPago(venueId, paymentId) : undefined
    res.status(200).json({ ...cobroConAfiliacionPublica(payment), ...(exchange && { exchange }), ...(cardRefund && { cardRefund }) })
  } catch (error) {
    next(error)
  }
}

// Ruta: POST /payments/:paymentId/send-receipt
export async function sendPaymentReceipt(
  req: Request<{ venueId: string; paymentId: string }, {}, { recipientEmail?: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId, paymentId } = req.params
    const { recipientEmail } = req.body

    // Generar y almacenar el recibo digital
    const receipt = await receiptDashboardService.generateAndStoreReceipt(venueId, paymentId, recipientEmail)

    // Enviar el recibo por correo asíncronamente (sin hacer esperar al cliente)
    setTimeout(async () => {
      try {
        await receiptDashboardService.sendReceiptByEmail(receipt.id)
      } catch (error) {
        logger.error('Error sending receipt email:', error)
      }
    }, 0)

    res.status(201).json({
      message: 'Receipt created successfully',
      receiptId: receipt.id,
      accessKey: receipt.accessKey,
      status: receipt.status,
    })
  } catch (error) {
    next(error)
  }
}

// Ruta: GET /venues/:venueId/payments/:paymentId/receipts
export async function getPaymentReceipts(
  req: Request<{ paymentId: string; venueId: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { paymentId, venueId } = req.params

    // Primero verificamos que el pago pertenezca al venue especificado
    // Esto respeta el sistema de control de acceso basado en roles
    const payment = await prisma.payment.findFirst({
      where: {
        id: paymentId,
        venueId,
      },
    })

    if (!payment) {
      throw new NotFoundError('Payment not found in this venue')
    }

    // Una vez verificado, obtenemos los recibos asociados
    const receipts = await receiptDashboardService.getReceiptsByPaymentId(paymentId)
    res.status(200).json(receipts)
  } catch (error) {
    next(error)
  }
}

// Ruta: GET /venues/:venueId/receipts/:receiptId
export async function getReceiptById(
  req: Request<{ receiptId: string; venueId: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { receiptId, venueId } = req.params
    // Scope by venue: the receipt (and its PII) must belong to a payment in THIS
    // venue. Without the `payment: { venueId }` filter, a member of venue A could
    // read any receiptId from venue B (IDOR) — checkPermission only proves access
    // to :venueId, it does not scope the looked-up receipt.
    const receipt = await prisma.digitalReceipt.findFirst({
      where: { id: receiptId, payment: { venueId } },
      // incluimos el pago para referencia pero lo importante es el dataSnapshot que ya contiene toda la info
      include: { payment: true },
    })

    if (!receipt) {
      throw new NotFoundError('Receipt not found')
    }

    // Asegurándonos de que el dataSnapshot esté disponible en la respuesta
    res.status(200).json(receipt)
  } catch (error) {
    next(error)
  }
}

// Ruta: PUT /venues/:venueId/payments/:paymentId — ADMIN/OWNER por el comodín `payments:*`.
export async function updatePayment(
  req: Request<{ paymentId: string; venueId: string }, {}, paymentDashboardService.UpdatePaymentData>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { paymentId, venueId } = req.params
    const updateData = req.body

    // Verify payment belongs to this venue
    const payment = await prisma.payment.findFirst({
      where: {
        id: paymentId,
        venueId,
      },
    })

    if (!payment) {
      throw new NotFoundError('Payment not found in this venue')
    }

    logger.info('Updating payment', {
      paymentId,
      venueId,
      userId: req.authContext?.userId,
      fields: Object.keys(updateData),
    })

    const updatedPayment = await paymentDashboardService.updatePayment(venueId, paymentId, updateData)

    res.status(200).json(cobroConAfiliacionPublica(updatedPayment))
  } catch (error) {
    logger.error('Error updating payment', {
      paymentId: req.params.paymentId,
      error: error instanceof Error ? error.message : 'Unknown error',
    })
    next(error)
  }
}

// Ruta: DELETE /venues/:venueId/payments/:paymentId — ADMIN/OWNER por el comodín `payments:*`.
export async function deletePayment(
  req: Request<{ paymentId: string; venueId: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { paymentId, venueId } = req.params

    // Verify payment belongs to this venue
    const payment = await prisma.payment.findFirst({
      where: {
        id: paymentId,
        venueId,
      },
    })

    if (!payment) {
      throw new NotFoundError('Payment not found in this venue')
    }

    logger.info('Deleting payment', {
      paymentId,
      venueId,
      userId: req.authContext?.userId,
    })

    await paymentDashboardService.deletePayment(venueId, paymentId)

    res.status(204).send()
  } catch (error) {
    logger.error('Error deleting payment', {
      paymentId: req.params.paymentId,
      error: error instanceof Error ? error.message : 'Unknown error',
    })
    next(error)
  }
}

// Ruta: GET /venues/:venueId/payments/export
//
// Streams a CSV / XLSX / PDF of the payments matching the listing filters. Sync export — capped at
// EXPORT_ROW_CAP (10k) and EXPORT_PDF_ROW_CAP (1k) for PDF. Async job queue replaces this when we
// ship one for large tenants.
export async function exportPaymentsData(
  req: Request<
    { venueId: string },
    {},
    {},
    {
      format?: string
      columns?: string
      merchantAccountIds?: string
      methods?: string
      sources?: string
      staffIds?: string
      deviceIds?: string
      search?: string
      startDate?: string
      endDate?: string
    }
  >,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId } = req.params
    const format = parseFormatParam(req.query.format)
    const requestedColumnIds = parseColumnsParam(req.query.columns)
    const cap = getRowCapForFormat(format)

    const parseList = (raw?: string): string[] | undefined => {
      if (!raw) return undefined
      const list = raw
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
      return list.length > 0 ? list : undefined
    }

    const filters: paymentDashboardService.PaymentFilters = {
      merchantAccountIds: parseList(req.query.merchantAccountIds),
      methods: parseList(req.query.methods) as any,
      sources: parseList(req.query.sources),
      staffIds: parseList(req.query.staffIds),
      deviceIds: list(req.query.deviceIds), // también como parámetro repetido, igual que la lista y el resumen
      search: req.query.search,
      startDate: req.query.startDate,
      endDate: req.query.endDate,
    }

    // Pre-flight: count and bail if over the cap before pulling rows into memory.
    const total = await paymentDashboardService.countPaymentsForExport(venueId, filters)
    // Codex r1 #1: lo grande ya no se arma en esta petición (alertas del 3-nov: 4,224 filas, 1.24-1.59 s de hilo). El PDF no cambia.
    if (format !== 'pdf') {
      const columnas =
        requestedColumnIds.length > 0 ? COBROS_COLUMNAS.filter(c => requestedColumnIds.includes(c.id)).length : COBROS_POR_DEFECTO.length
      if (decidirCarril({ filas: total, columnas: Math.max(columnas, 1), formato: format }).carril !== 'directo') {
        res.status(413).json({ success: false, message: MENSAJE_GET_VIEJO_GRANDE })
        return
      }
    }
    if (total > cap) {
      res.status(413).json({
        success: false,
        message:
          format === 'pdf'
            ? `El rango contiene ${total.toLocaleString()} filas. PDF está limitado a ${cap.toLocaleString()}. Usa CSV o Excel, o reduce el rango con filtros.`
            : `El rango contiene ${total.toLocaleString()} filas. El máximo por export es ${cap.toLocaleString()}. Reduce el rango con filtros.`,
      })
      return
    }

    const rows = await paymentDashboardService.fetchPaymentsForExport(venueId, filters, cap)

    const encoded = await encodeExport<FilaCobro>(format, {
      allColumns: COBROS_COLUMNAS,
      requestedColumnIds: requestedColumnIds.length > 0 ? requestedColumnIds : COBROS_POR_DEFECTO.map(c => c.id),
      rows,
      title: 'Pagos',
    })

    logger.info('[Payments export]', { venueId, total, format, columns: requestedColumnIds.length })
    sendExport(res, encoded, 'payments')
  } catch (error) {
    logger.error('Error exporting payments', { error: error instanceof Error ? error.message : 'Unknown' })
    next(error)
  }
}
