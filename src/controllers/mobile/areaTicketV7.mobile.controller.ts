import { NextFunction, Request, Response } from 'express'
import { AreaTicketFulfillmentMethod, AreaTicketPrintAttemptKind, AreaTicketPrintAttemptStatus, PaymentMethod } from '@prisma/client'

import logger from '../../config/logger'
import AppError from '../../errors/AppError'
import { tienePermisoEnVenue } from '../../middlewares/permissionFlag.middleware'
import { aprobacionPorPermisoPropio } from '../../middlewares/cortesiaPidePermiso.middleware'
import * as service from '../../services/mobile/areaTicketV7.mobile.service'
import { setTerminalAreaRole } from '../../services/mobile/areaTicketRole.mobile.service'
import { setAreaComandaFromPos } from '../../services/mobile/areaComanda.mobile.service'

function requiredEnum<T extends string>(value: unknown, allowed: readonly T[], field: string, code: string): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new AppError(`${field} debe ser uno de: ${allowed.join(', ')}.`, 400, true, code)
  }
  return value as T
}

const ORIGENES_DEL_COBRO = ['AVOQADO_IOS', 'AVOQADO_ANDROID', 'TPV', 'POS'] as const

/**
 * Origen de la orden del cobro de vales. Todas las versiones de iOS publicadas hasta la 1.15.x mandan «IOS», que no es un
 * `OrderSource`: la orden tronaba con 500 y en iOS no se podía cobrar ningún vale (QA en iPhone, 28-oct-2026). Se acepta como
 * AVOQADO_IOS para que las apps ya instaladas cobren sin actualizarse. Desconocido ⇒ 400 claro; ausente ⇒ el default del servicio.
 */
function origenDelCobro(value: unknown): service.MaterializeCheckoutInput['source'] {
  if (value === undefined || value === null) return undefined
  if (value === 'IOS') return 'AVOQADO_IOS'
  return requiredEnum(value, ORIGENES_DEL_COBRO, 'source', 'INVALID_ORDER_SOURCE')
}

function deviceUid(req: Request): string {
  const raw = req.headers['x-device-id']
  const value = Array.isArray(raw) ? raw[0] : raw
  return typeof value === 'string' ? value.trim().slice(0, 64) : ''
}

function staffId(req: Request): string | undefined {
  return (req as any).authContext?.userId
}

function idempotencyKey(req: Request): string {
  const raw = req.headers['idempotency-key']
  const header = Array.isArray(raw) ? raw[0] : raw
  return (typeof req.body?.idempotencyKey === 'string' ? req.body.idempotencyKey : header) ?? ''
}

function success(res: Response, data: unknown, status = 200) {
  return res.status(status).json({ success: true, data, error: null })
}

function fail(error: unknown, req: Request, res: Response, next: NextFunction) {
  if (!(error instanceof AppError)) return next(error)
  logger.warn('[AREA TICKETS v7] Rechazo de dominio', {
    code: error.code,
    message: error.message,
    venueId: req.params.venueId,
  })
  return res.status(error.statusCode).json({
    success: false,
    data: null,
    error: {
      code: error.code ?? 'AREA_TICKET_REQUEST_FAILED',
      message: error.message,
      retryable: error.statusCode === 429 || error.statusCode >= 500,
      ...(error.details !== undefined ? { details: error.details } : {}),
    },
  })
}

export async function getSettings(req: Request, res: Response, next: NextFunction) {
  try {
    return success(res, await service.getAreaTicketSettings(req.params.venueId, deviceUid(req)))
  } catch (error) {
    return fail(error, req, res, next)
  }
}

/** D3: el aparato guarda su propio papel en los vales («¿Qué hará este aparato?»). */
export async function setAreaRole(req: Request, res: Response, next: NextFunction) {
  try {
    return success(
      res,
      await setTerminalAreaRole({
        venueId: req.params.venueId,
        terminalId: req.params.terminalId,
        deviceUid: deviceUid(req),
        staffId: staffId(req),
        choice: req.body,
      }),
    )
  } catch (error) {
    return fail(error, req, res, next)
  }
}

/** D2: el POS apaga o prende la comanda del área que emite («Impresoras y cajón»). */
export async function setAreaComanda(req: Request, res: Response, next: NextFunction) {
  try {
    return success(
      res,
      await setAreaComandaFromPos({
        venueId: req.params.venueId,
        areaId: req.params.areaId,
        deviceUid: deviceUid(req),
        staffId: staffId(req),
        sendsComanda: req.body.sendsComanda,
      }),
    )
  } catch (error) {
    return fail(error, req, res, next)
  }
}

export async function getScaleSettings(req: Request, res: Response, next: NextFunction) {
  try {
    return success(res, await service.getScaleSettings(req.params.venueId, deviceUid(req)))
  } catch (error) {
    return fail(error, req, res, next)
  }
}

/** D27: lo que la sesión y la caja dicen para juzgar un descuento puesto a mano en un producto (`juzgarDescuentosDeRenglonEnTx`). */
async function permisoDelRenglon(req: Request, renglones: any[]) {
  return {
    descuentoConPermisoPropio: renglones.some(r => !!r?.discountId) && (await tienePermisoEnVenue(req, 'discounts:apply')),
    descuentoDeRenglonConPin: req.body?.descuentoDeRenglonConPin === true,
    ...(typeof req.body?.ventaDelDescuento === 'string' ? { ventaDelDescuento: req.body.ventaDelDescuento as string } : {}),
  }
}

export async function issue(req: Request, res: Response, next: NextFunction) {
  try {
    const ticket = await service.issueAreaTicket(req.params.venueId, {
      idempotencyKey: idempotencyKey(req),
      deviceUid: deviceUid(req),
      staffId: staffId(req),
      lines: req.body?.lines,
      canCompItems:
        Array.isArray(req.body?.lines) &&
        req.body.lines.some((line: any) => !!line.discountId) &&
        (await tienePermisoEnVenue(req, 'orders:comp')),
      // D4: aquí no hay PIN; un % o fijo con «Requiere aprobación» pide `tpv-orders:discount` propio.
      aprobacionDelDescuento: await aprobacionPorPermisoPropio(
        req,
        Array.isArray(req.body?.lines) && req.body.lines.some((line: any) => !!line.discountId),
      ),
      ...(await permisoDelRenglon(req, Array.isArray(req.body?.lines) ? req.body.lines : [])),
      performedBy: req.authContext?.userId,
    })
    return success(res, { ticket }, 201)
  } catch (error) {
    return fail(error, req, res, next)
  }
}

export async function resolveScan(req: Request, res: Response, next: NextFunction) {
  try {
    const context = req.body?.context
    if (!['CHECKOUT', 'AREA_DELIVERY', 'PRODUCT_LOOKUP'].includes(context)) {
      throw new AppError('context debe ser CHECKOUT, AREA_DELIVERY o PRODUCT_LOOKUP.', 400)
    }
    const result = await service.resolveAreaTicketScan(
      req.params.venueId,
      typeof req.body?.code === 'string' ? req.body.code : '',
      context,
      deviceUid(req),
    )
    return success(res, result)
  } catch (error) {
    return fail(error, req, res, next)
  }
}

export async function createCheckout(req: Request, res: Response, next: NextFunction) {
  try {
    const checkout = await service.createAreaTicketCheckout(req.params.venueId, {
      idempotencyKey: idempotencyKey(req),
      deviceUid: deviceUid(req),
      staffId: staffId(req),
    })
    return success(res, { checkout }, 201)
  } catch (error) {
    return fail(error, req, res, next)
  }
}

export async function addTicket(req: Request, res: Response, next: NextFunction) {
  try {
    const checkout = await service.addTicketToCheckout(
      req.params.venueId,
      req.params.sessionId,
      typeof req.body?.code === 'string' ? req.body.code : '',
      {
        idempotencyKey: idempotencyKey(req),
        deviceUid: deviceUid(req),
        staffId: staffId(req),
      },
    )
    return success(res, { checkout })
  } catch (error) {
    return fail(error, req, res, next)
  }
}

export async function removeTicket(req: Request, res: Response, next: NextFunction) {
  try {
    const checkout = await service.removeTicketFromCheckout(req.params.venueId, req.params.sessionId, req.params.ticketId, {
      idempotencyKey: idempotencyKey(req),
      deviceUid: deviceUid(req),
      staffId: staffId(req),
    })
    return success(res, { checkout })
  } catch (error) {
    return fail(error, req, res, next)
  }
}

/** hz:310453f8:D2: deja N piezas en un renglón del vale (0 = quitarlo) sin llevarse el vale completo. */
export async function setTicketLineQuantity(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, sessionId, ticketId, lineId } = req.params
    const checkout = await service.setAreaTicketLineQuantity(venueId, sessionId, ticketId, lineId, {
      deviceUid: deviceUid(req),
      staffId: staffId(req),
      quantity: req.body?.quantity,
    })
    return success(res, { checkout })
  } catch (error) {
    return fail(error, req, res, next)
  }
}

export async function materialize(req: Request, res: Response, next: NextFunction) {
  try {
    const renglones: any[] = Array.isArray(req.body?.normalItems) ? req.body.normalItems : []
    const checkout = await service.materializeAreaTicketCheckout(req.params.venueId, req.params.sessionId, {
      idempotencyKey: idempotencyKey(req),
      deviceUid: deviceUid(req),
      staffId: staffId(req),
      normalItems: req.body?.normalItems,
      // Los snapshots previos no se vuelven a autorizar ni calcular: sólo las nuevas líneas de catálogo de la caja.
      canCompItems: renglones.some(item => !!item?.discountId || !!item?.isCortesia) && (await tienePermisoEnVenue(req, 'orders:comp')),
      aprobacionDelDescuento: await aprobacionPorPermisoPropio(
        req,
        renglones.some(item => !!item?.discountId || item?.adjustedUnitPrice != null),
      ),
      ...(await permisoDelRenglon(req, renglones)),
      performedBy: req.authContext?.userId,
      source: origenDelCobro(req.body?.source),
      customerName: req.body?.customerName,
      note: req.body?.note,
      expectedAreaTicketLines: req.body?.expectedAreaTicketLines,
    })
    return success(res, { checkout })
  } catch (error) {
    return fail(error, req, res, next)
  }
}

export async function heartbeat(req: Request, res: Response, next: NextFunction) {
  try {
    const checkout = await service.heartbeatAreaTicketCheckout(req.params.venueId, req.params.sessionId, {
      idempotencyKey: idempotencyKey(req),
      deviceUid: deviceUid(req),
      staffId: staffId(req),
    })
    return success(res, { checkout })
  } catch (error) {
    return fail(error, req, res, next)
  }
}

export async function preparePayment(req: Request, res: Response, next: NextFunction) {
  try {
    const result = await service.prepareAreaTicketPayment(req.params.venueId, req.params.sessionId, {
      idempotencyKey: idempotencyKey(req),
      deviceUid: deviceUid(req),
      staffId: staffId(req),
      amount: typeof req.body?.amount === 'string' ? req.body.amount : '',
      method: requiredEnum(req.body?.method, Object.values(PaymentMethod), 'method', 'AREA_TICKET_INVALID_PAYMENT_METHOD'),
    })
    const uncertain = result.state === 'RECONCILIATION_REQUIRED' || result.checkout.status === 'RECONCILIATION_REQUIRED'
    return success(res, result, uncertain ? 202 : 200)
  } catch (error) {
    return fail(error, req, res, next)
  }
}

export async function getPaymentAttempt(req: Request, res: Response, next: NextFunction) {
  try {
    return success(
      res,
      await service.getAreaTicketPaymentAttempt(req.params.venueId, req.params.sessionId, req.params.attemptId, deviceUid(req)),
    )
  } catch (error) {
    return fail(error, req, res, next)
  }
}

export async function cancelCheckout(req: Request, res: Response, next: NextFunction) {
  try {
    const checkout = await service.cancelAreaTicketCheckout(req.params.venueId, req.params.sessionId, {
      idempotencyKey: idempotencyKey(req),
      deviceUid: deviceUid(req),
      staffId: staffId(req),
    })
    return success(res, { checkout })
  } catch (error) {
    return fail(error, req, res, next)
  }
}

export async function getCheckout(req: Request, res: Response, next: NextFunction) {
  try {
    return success(res, { checkout: await service.getAreaTicketCheckout(req.params.venueId, req.params.sessionId, deviceUid(req)) })
  } catch (error) {
    return fail(error, req, res, next)
  }
}

export async function recordPrintAttempt(req: Request, res: Response, next: NextFunction) {
  try {
    const result = await service.recordAreaTicketPrintAttempt(req.params.venueId, req.params.ticketId, {
      idempotencyKey: idempotencyKey(req),
      deviceUid: deviceUid(req),
      staffId: staffId(req),
      status: requiredEnum(req.body?.status, Object.values(AreaTicketPrintAttemptStatus), 'status', 'AREA_TICKET_INVALID_PRINT_STATUS'),
      kind: requiredEnum(req.body?.kind, Object.values(AreaTicketPrintAttemptKind), 'kind', 'AREA_TICKET_INVALID_PRINT_KIND'),
      reason: req.body?.reason,
      errorCode: req.body?.errorCode,
    })
    return success(res, result)
  } catch (error) {
    return fail(error, req, res, next)
  }
}

export async function pendingFulfillment(req: Request, res: Response, next: NextFunction) {
  try {
    return success(
      res,
      await service.listPendingAreaTicketFulfillment(req.params.venueId, {
        deviceUid: deviceUid(req),
        cursor: typeof req.query.cursor === 'string' ? req.query.cursor : null,
        limit: typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined,
      }),
    )
  } catch (error) {
    return fail(error, req, res, next)
  }
}

export async function resolveFulfillment(req: Request, res: Response, next: NextFunction) {
  try {
    return success(
      res,
      await service.resolveAreaTicketFulfillment(
        req.params.venueId,
        typeof req.body?.code === 'string' ? req.body.code : '',
        deviceUid(req),
      ),
    )
  } catch (error) {
    return fail(error, req, res, next)
  }
}

export async function fulfill(req: Request, res: Response, next: NextFunction) {
  try {
    return success(
      res,
      await service.fulfillAreaTicket(req.params.venueId, req.params.ticketId, {
        idempotencyKey: idempotencyKey(req),
        deviceUid: deviceUid(req),
        staffId: staffId(req),
        method: requiredEnum(
          req.body?.method,
          Object.values(AreaTicketFulfillmentMethod),
          'method',
          'AREA_TICKET_INVALID_FULFILLMENT_METHOD',
        ),
      }),
    )
  } catch (error) {
    return fail(error, req, res, next)
  }
}
