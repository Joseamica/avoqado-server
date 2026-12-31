/**
 * Sales by Item Dashboard Controller
 *
 * Thin controller layer for sales by item reports.
 * Business logic lives in sales-by-item.dashboard.service.ts
 */

import type { Request, Response, NextFunction } from 'express'
import { StaffRole } from '@prisma/client'
import { veLosCostos } from '../../middlewares/ocultarCostos.middleware'

import logger from '@/config/logger'
import { getSalesByItem, SalesByItemFilters, ReportType, GroupByOption } from '@/services/dashboard/sales-by-item.dashboard.service'
import { BadRequestError } from '@/errors/AppError'
import { resolveRequestVenueId } from '@/middlewares/checkPermission.middleware'
import prisma from '@/utils/prismaClient'
import { pideDiaDeNegocio } from '@/utils/diaDeNegocio'
import { getUserAccess, hasPermission } from '@/services/access/access.service'

/**
 * ¿Quien pide el reporte puede ver costos en esta sucursal? (hz:5fad4f26:D19) El costo de lo vendido es dato sensible: lo ve quien
 * ya ve la rentabilidad del inventario (`inventory:read`, la misma que `/inventory/profitability`). Respeta la suplantación.
 */
async function puedeVerCostos(req: Request, venueId: string): Promise<boolean> {
  const auth = req.authContext
  if (!auth?.userId) return false
  const override =
    auth.isImpersonating && auth.impersonation
      ? {
          isImpersonating: true as const,
          mode: auth.impersonation.mode as 'user' | 'role',
          ...(auth.impersonation.mode === 'role' ? { forcedRole: auth.role as StaffRole } : {}),
        }
      : undefined
  const access = await getUserAccess(auth.userId, venueId, undefined, override)
  return hasPermission(access, 'inventory:read')
}

/**
 * GET /api/v1/dashboard/reports/sales-by-item
 *
 * Sales by Item Report - item-level sales metrics for a venue
 *
 * Query params:
 * - startDate: ISO date string (required)
 * - endDate: ISO date string (required)
 * - reportType: 'summary' | 'hours' | 'days' | 'weeks' | 'months' | 'hourlySum' | 'dailySum' (optional, default: 'summary')
 * - groupBy: 'none' | 'category' | 'channel' | ... | 'brand' (optional, default: 'none'; 'brand' = marca del producto, hz:5fad4f26:D18)
 * - startHour: 'HH:mm' format (optional, e.g. '09:00')
 * - endHour: 'HH:mm' format (optional, e.g. '17:00'); that whole minute is included (17:00:59). Before startHour = crosses midnight
 * - includeReportAreas: 'true' para recibir el área de reportes de cada categoría (sólo con groupBy=category). Sólo lo manda
 *   «Ventas por categoría»; si esa lectura falla, la respuesta trae `reportAreasUnavailable: true` y las ventas de siempre.
 * - includeCost: 'true' para recibir costo, ganancia y lo estimado (hz:5fad4f26:D19). Sólo si la persona tiene `inventory:read` y ve costos;
 *   si no, se ignora y la respuesta sale sin costo (sin `costIncluded`).
 *
 * @permission reports:read
 */
export async function salesByItemReport(req: Request, res: Response, next: NextFunction) {
  try {
    // Resolve the DATA venue the same way checkPermission('reports:read') did
    // (`:venueId` param -> `x-venue-id` header -> JWT venue), so the report follows
    // the user's active/URL venue instead of the stale JWT venue from login.
    const venueId = resolveRequestVenueId(req, req.authContext!)
    if (!venueId) {
      throw new BadRequestError('No venue context for the request')
    }
    const {
      startDate,
      endDate,
      reportType,
      groupBy,
      startHour,
      endHour,
      categoryId,
      productId,
      channel,
      paymentMethod,
      includeReportAreas,
      includeCost,
    } = req.query

    // Validate required params
    if (!startDate || typeof startDate !== 'string') {
      throw new BadRequestError('startDate is required (ISO date string)')
    }
    if (!endDate || typeof endDate !== 'string') {
      throw new BadRequestError('endDate is required (ISO date string)')
    }

    // Validate reportType param
    const validReportTypes: ReportType[] = ['summary', 'hours', 'days', 'weeks', 'months', 'hourlySum', 'dailySum']
    if (reportType && !validReportTypes.includes(reportType as ReportType)) {
      throw new BadRequestError(`Invalid reportType value. Must be one of: ${validReportTypes.join(', ')}`)
    }

    // Validate groupBy param
    const validGroupBy: GroupByOption[] = [
      'none',
      'category',
      'channel',
      'paymentMethod',
      'device',
      'source',
      'serviceOption',
      'itemType',
      'brand',
    ]
    if (groupBy && !validGroupBy.includes(groupBy as GroupByOption)) {
      throw new BadRequestError(`Invalid groupBy value. Must be one of: ${validGroupBy.join(', ')}`)
    }

    // Fetch venue timezone
    const venue = await prisma.venue.findUnique({
      where: { id: venueId },
      select: { timezone: true },
    })

    const filters: SalesByItemFilters = {
      startDate,
      endDate,
      reportType: (reportType as ReportType) || 'summary',
      groupBy: (groupBy as GroupByOption) || 'none',
      timezone: venue?.timezone || 'America/Mexico_City',
      startHour: startHour as string | undefined,
      endHour: endHour as string | undefined,
      categoryId: categoryId as string | undefined,
      productId: productId as string | undefined,
      channel: channel as string | undefined,
      paymentMethod: paymentMethod as string | undefined,
      incluirAreaDeReportes: includeReportAreas === 'true',
      // hz:117e7d39:D6: las barras por día/semana/mes con el día de negocio sólo si el panel manda la marca.
      diaDeNegocio: pideDiaDeNegocio(req.query),
      incluirCosto: includeCost === 'true' && (await puedeVerCostos(req, venueId)) && (await veLosCostos(req)),
    }

    const report = await getSalesByItem(venueId, filters)

    res.json({
      success: true,
      data: report,
    })
  } catch (error) {
    logger.error('Sales by item report error:', error)
    next(error)
  }
}
