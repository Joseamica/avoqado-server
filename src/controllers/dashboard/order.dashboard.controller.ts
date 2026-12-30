import { NextFunction, Request, Response } from 'express'
import { customerAttributionActor } from '../../middlewares/customerAttribution.middleware'
import * as orderDashboardService from '../../services/dashboard/order.dashboard.service'
import { encodeExport, sendExport, parseColumnsParam, parseFormatParam, getRowCapForFormat } from '../../services/dashboard/export.helpers'
import { construirWhereKeyset } from '../../services/exports/exportadores/comun'
import { ORDENES_COLUMNAS } from '../../services/exports/exportadores/ordenes.exportador'
import { decidirCarril, MENSAJE_GET_VIEJO_GRANDE } from '../../services/exports/exportPolicy'
import logger from '../../config/logger'
import { tienePermisoEnVenue } from '../../middlewares/permissionFlag.middleware'
import { taparContacto } from '@/lib/contactoDelCliente'
import { veElContacto } from '@/middlewares/veElContacto'
import { venueHasFeatureAccess, venueIsExemptFromPlanGating } from '../../services/access/basePlan.service'
import { esSuperadminReal } from '../../services/access/rolVigente'
import { ForbiddenError } from '../../errors/AppError'
import * as orderSummaryService from '../../services/dashboard/orderSummary.dashboard.service'
import {
  LIST_PAGE_SIZE_MAX,
  aBooleanoWithVoids,
  amountFilterFromQuery,
  clampLegacyPageSize,
  clampPage,
  clampPageSize,
  parseCsv,
} from '../../services/dashboard/listSummary.shared'

/** Un valor de query como cadena no vacía, o undefined. */
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined)
/** CSV o parámetro repetido (arreglo): los dos caminos llegan a parseCsv. */
const list = (v: unknown): string[] | undefined => (Array.isArray(v) ? parseCsv(v.map(String)) : parseCsv(str(v)))

/**
 * ¿Quien pide puede ver el estado fiscal de las ventas? Los mismos dos candados que `GET /cfdi`: `cfdi:view` y la función CFDI.
 * Falla CERRADO (sin el dato), que aquí es el lado seguro: la lista sale igual que siempre.
 */
async function puedeVerFacturas(req: Request, venueId: string): Promise<boolean> {
  try {
    if (!(await tienePermisoEnVenue(req, 'cfdi:view'))) return false
    // El mismo criterio que `checkFeatureAccess('CFDI')`: superadmin real (sin impersonar), exento, o con la función (Codex código r2 #2).
    const authContext = (req as any).authContext
    if (authContext?.userId && !authContext.isImpersonating && (await esSuperadminReal(authContext.userId))) return true
    return (await venueIsExemptFromPlanGating(venueId)) || (await venueHasFeatureAccess(venueId, 'CFDI'))
  } catch (error) {
    logger.warn('[orders] no se pudo resolver el acceso a facturación; la lista sale sin el estado de la factura', { error })
    return false
  }
}

/** Los filtros del listado, tal como llegan en la query (CSV) → `OrderFilters`. */
function orderFiltersFromQuery(q: Record<string, unknown>): orderDashboardService.OrderFilters {
  return {
    statuses: list(q.statuses),
    types: list(q.types),
    tableIds: list(q.tableIds),
    staffIds: list(q.staffIds),
    search: str(q.search),
    startDate: str(q.startDate),
    endDate: str(q.endDate),
    withVoids: aBooleanoWithVoids(q.withVoids),
  }
}

/** Los mismos filtros más el importe y la propina: la lista y el archivo (el resumen los recibe aparte, para sus dos conteos). */
const filtrosDeLaLista = (q: Record<string, unknown>): orderDashboardService.OrderFilters => ({
  ...orderFiltersFromQuery(q),
  total: amountFilterFromQuery(q, 'total'),
  tip: amountFilterFromQuery(q, 'tip'),
})

/** Quien no ve el contacto busca al cliente con la regla exacta (hz:e255fb63:D1). */
const segunVeaElContacto = async (req: Request, venueId: string, filtros: orderDashboardService.OrderFilters) =>
  (await veElContacto(req)) ? filtros : orderDashboardService.buscandoSinContacto(venueId, filtros)

export async function getOrdersData(req: Request<{ venueId: string }>, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId } = req.params
    const q = req.query as Record<string, unknown>
    const page = clampPage(q.page)
    const boundedResponse = q.responseMode === 'paginated-v1'
    const pageSize = boundedResponse ? clampPageSize(q.pageSize) : clampLegacyPageSize(q.pageSize)

    // «Nueva factura»: el estado de la factura de cada venta sólo con el tope de 100 por página (nunca en el listado legado), y sólo
    // para quien puede ver facturas en un negocio con facturación: la ruta pide `orders:read`, no `cfdi:view` (Codex código r1 #3).
    const conFactura = boundedResponse && q.conFactura === '1' && (await puedeVerFacturas(req, venueId))
    // `<fecha ISO>_<id>`: el `nextCursor` de la página anterior (la ruta ya comprobó su forma).
    const [, createdAt, id] = str(q.despuesDe)?.match(/^([^_]+)_(.+)$/) ?? []
    const despuesDe = id ? construirWhereKeyset({ createdAt, id }) : undefined
    const ordersData = await orderDashboardService.getOrders(
      venueId,
      page,
      pageSize,
      await segunVeaElContacto(req, venueId, filtrosDeLaLista(q)),
      {
        conFactura,
        ...((q.orden === 'creacion' || despuesDe) && { porCreacion: true, despuesDe }),
      },
    )

    res.status(200).json({
      ...ordersData,
      meta: { ...ordersData.meta, ...(boundedResponse ? { maxPageSize: LIST_PAGE_SIZE_MAX, responseMode: 'paginated-v1' } : {}) },
    })
  } catch (error) {
    next(error)
  }
}

// Ruta: GET /venues/:venueId/orders/summary — conteos por estado y sumas, en Postgres
export async function getOrdersSummary(req: Request<{ venueId: string }>, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId } = req.params
    const q = req.query as Record<string, unknown>
    const summary = await orderSummaryService.getOrdersSummary(venueId, await segunVeaElContacto(req, venueId, orderFiltersFromQuery(q)), {
      total: amountFilterFromQuery(q, 'total'),
      tip: amountFilterFromQuery(q, 'tip'),
    })
    res.status(200).json({ success: true, data: summary })
  } catch (error) {
    next(error)
  }
}

// Ruta: GET /venues/:venueId/orders/filter-options — valores distintos para las píldoras
export async function getOrdersFilterOptions(req: Request<{ venueId: string }>, res: Response, next: NextFunction): Promise<void> {
  try {
    const options = await orderSummaryService.getOrderFilterOptions(req.params.venueId)
    res.status(200).json({ success: true, data: options })
  } catch (error) {
    next(error)
  }
}

export async function getOrder(req: Request<{ venueId: string; orderId: string }>, res: Response, next: NextFunction) {
  try {
    const { venueId, orderId } = req.params
    const order = await orderDashboardService.getOrderById(venueId, orderId)
    res.status(200).json(order)
  } catch (error) {
    next(error)
  }
}

/** D70: el cuerpo del PUT sin fecha ni folio si quien edita no es SUPERADMIN y sólo los reenvía; 403 si intenta cambiarlos. */
async function sinFechaNiFolioAjenos(req: Request<{ venueId: string; orderId: string }>, venueId: string, orderId: string) {
  const body = req.body ?? {}
  if (body.createdAt === undefined && body.orderNumber === undefined) return body
  const authContext = (req as any).authContext
  if (authContext?.userId && !authContext.isImpersonating && (await esSuperadminReal(authContext.userId))) return body

  const actual = await orderDashboardService.fechaYFolioActuales(venueId, orderId)
  if (actual) {
    const fechaPedida = body.createdAt === undefined ? null : new Date(body.createdAt)
    const cambiaFecha =
      fechaPedida !== null && (Number.isNaN(fechaPedida.getTime()) || fechaPedida.getTime() !== actual.createdAt.getTime())
    const cambiaFolio = body.orderNumber !== undefined && String(body.orderNumber) !== actual.orderNumber
    if (cambiaFecha || cambiaFolio) throw new ForbiddenError('Sólo un superadministrador puede cambiar la fecha o el folio de una venta')
  }
  const { createdAt, orderNumber, ...resto } = body
  logger.warn('[ORDER.DASHBOARD] updateOrder ignoró fecha/folio reenviados sin cambio por quien no es superadmin (D70)', {
    venueId,
    orderId,
    staffId: authContext?.userId,
    createdAt,
    orderNumber,
  })
  return resto
}

export async function updateOrder(req: Request<{ venueId: string; orderId: string }>, res: Response, next: NextFunction) {
  try {
    const { venueId, orderId } = req.params
    // 🔴 D70 (founder, 13-nov): la fecha y el folio de una venta mueven reportes, cortes, comisiones y a qué visita se une una
    // mesa sin red. `orders:update` lo traen de fábrica mesero, cajero y cocina; sólo un SUPERADMIN de verdad (en la base, sin
    // impersonar) los CAMBIA, igual que el diálogo del DASHBOARD. Quien no lo es y los manda IGUALES a los de la venta (un
    // cliente que reenvía todo) no tumba el PUT: se ignoran y queda en el log. Distintos ⇒ 403. Si una consulta falla, no se
    // escribe (falla cerrado).
    const body = await sinFechaNiFolioAjenos(req, venueId, orderId)
    // 🔴 R4-2 (ronda 4 post-QA de sellos tardíos; decisión «A»): cambiar el cliente de una venta COBRADA exige `payments:create`
    // (el servicio decide bajo el candado de la venta). Sólo se resuelve si la petición trae `customerId`.
    const opciones = {
      ...(req.body?.customerId !== undefined ? { customerAttribution: await customerAttributionActor(req) } : {}),
      ...(req.body?.customerId !== undefined ? { puedeCambiarClienteEnVentaCobrada: await puedeCambiarClienteEnVentaCobrada(req) } : {}),
      // D2: quien cancela una venta de vales firma la bitácora de los vales que quedan libres.
      staffId: (req as any).authContext?.userId as string | undefined,
    }
    const updatedOrder = await orderDashboardService.updateOrder(venueId, orderId, body, opciones)
    res.status(200).json(updatedOrder)
  } catch (error) {
    next(error)
  }
}

/**
 * ¿Quien edita tiene `payments:create`? Con el resolvedor EFECTIVO de siempre (`tienePermisoEnVenue`: el mismo de
 * `checkPermission`, con las personalizaciones del negocio y los conjuntos de permisos). Falla CERRADO: si no se puede
 * resolver, el servicio no cambia el cliente de una venta cobrada (403) y queda en el log.
 */
async function puedeCambiarClienteEnVentaCobrada(req: Request<any, any, any>): Promise<boolean> {
  try {
    return await tienePermisoEnVenue(req as unknown as Request, 'payments:create')
  } catch (error) {
    logger.warn('[ORDER.DASHBOARD] No se pudo resolver payments:create para cambiar el cliente: se trata como sin permiso', {
      error: error instanceof Error ? error.message : String(error),
    })
    return false
  }
}

export async function deleteOrder(req: Request<{ venueId: string; orderId: string }>, res: Response, next: NextFunction) {
  try {
    const { venueId, orderId } = req.params
    await orderDashboardService.deleteOrder(venueId, orderId, (req as any).authContext?.userId)
    res.status(204).send() // 204 No Content es una respuesta común para DELETE exitoso
  } catch (error) {
    next(error)
  }
}

/**
 * POST /api/dashboard/:venueId/orders/:orderId/settle
 * Settle a single order's pending balance (mark pay-later order as paid)
 */
/**
 * POST /api/v1/dashboard/venues/:venueId/orders/:orderId/cancel
 * «Cancelar orden» de Cuentas por cobrar: una cuenta sin cobrar que no es de mesa, con motivo (`cancelarCuentaSinCobrar`).
 */
export async function cancelarCuentaSinCobrar(
  req: Request<{ venueId: string; orderId: string }, {}, { reason: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId, orderId } = req.params
    const { userId } = (req as any).authContext
    await orderDashboardService.cancelarCuentaSinCobrar(venueId, orderId, req.body.reason, userId)
    res.status(200).json({ success: true })
  } catch (error) {
    next(error)
  }
}

export async function settleOrder(
  req: Request<{ venueId: string; orderId: string }, {}, { notes?: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId, orderId } = req.params
    const { notes } = req.body
    const { userId } = (req as any).authContext

    const result = await orderDashboardService.settleOrder(venueId, orderId, notes, userId)

    res.status(200).json(result)
  } catch (error) {
    next(error)
  }
}

// Ruta: GET /venues/:venueId/orders/export
//
// Streams a CSV / XLSX / PDF of orders matching the listing filters. Sync export — caps at 10k rows
// (1k for PDF). Async job queue replaces this when we ship one for large tenants.
export async function exportOrdersData(
  req: Request<{ venueId: string }, {}, {}, { format?: string; columns?: string; [filtro: string]: string | undefined }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId } = req.params
    const format = parseFormatParam(req.query.format)
    const requestedColumnIds = parseColumnsParam(req.query.columns)
    const cap = getRowCapForFormat(format)

    const filters = await segunVeaElContacto(req as unknown as Request, venueId, filtrosDeLaLista(req.query))

    const total = await orderDashboardService.countOrdersForExport(venueId, filters)
    // Lo grande ya no se arma en esta petición (se pide en segundo plano). El PDF no cambia.
    if (format !== 'pdf') {
      const columnas =
        requestedColumnIds.length > 0 ? ORDENES_COLUMNAS.filter(c => requestedColumnIds.includes(c.id)).length : ORDENES_COLUMNAS.length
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
            ? `El rango contiene ${total.toLocaleString()} órdenes. PDF está limitado a ${cap.toLocaleString()}. Usa CSV o Excel, o reduce el rango con filtros.`
            : `El rango contiene ${total.toLocaleString()} órdenes. El máximo por export es ${cap.toLocaleString()}. Reduce el rango con filtros.`,
      })
      return
    }

    const ventas = await orderDashboardService.fetchOrdersForExport(venueId, filters, cap)
    // Un archivo no pasa por la salida única que tapa el contacto (hz:e255fb63:D1).
    const rows = (await veElContacto(req as unknown as Request)) ? ventas : taparContacto(ventas)

    const encoded = await encodeExport(format, {
      allColumns: ORDENES_COLUMNAS,
      requestedColumnIds: requestedColumnIds.length > 0 ? requestedColumnIds : ORDENES_COLUMNAS.map(c => c.id),
      rows,
      title: 'Órdenes',
    })

    logger.info('[Orders export]', { venueId, total, format, columns: requestedColumnIds.length })
    sendExport(res, encoded, 'orders')
  } catch (error) {
    logger.error('Error exporting orders', { error: error instanceof Error ? error.message : 'Unknown' })
    next(error)
  }
}
