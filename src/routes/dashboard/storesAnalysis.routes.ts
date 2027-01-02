/**
 * Stores Analysis Routes (WHITE-LABEL)
 * Provides organization-wide store analytics at the VENUE level.
 *
 * These endpoints fetch organization data based on the venue's organizationId,
 * allowing white-label role-based access control to work properly.
 *
 * Middleware: verifyAccess with requireWhiteLabel
 * - Validates JWT authentication
 * - Ensures WHITE_LABEL_DASHBOARD module is enabled
 * - Reading the whole chain takes a supervisor or above (`lecturaDeLaCadena`)
 */
import { Router, Request, Response, NextFunction } from 'express'
import { authenticateTokenMiddleware } from '../../middlewares/authenticateToken.middleware'
import { verifyAccess } from '../../middlewares/verifyAccess.middleware'
import { organizationDashboardService } from '../../services/organization-dashboard/organizationDashboard.service'
import { commandCenterService } from '../../services/command-center/commandCenter.service'
import { serializedInventoryService } from '../../services/serialized-inventory/serializedInventory.service'
import { moduleService, MODULE_CODES } from '../../services/modules/module.service'
import * as salesGoalService from '../../services/dashboard/commission/sales-goal.service'
import * as goalResolutionService from '../../services/dashboard/commission/goal-resolution.service'
import prisma from '../../utils/prismaClient'
import { puedeLeerLoDeTodaLaOrg } from '@/services/access/duenoDeEstaOrganizacion'
import { logAction } from '../../services/dashboard/activity-log.service'
import { resolveStoresAnalysisVenueIds } from '../../services/organization-dashboard/storesAnalysisScope.service'
import * as supervisorSalesExportService from '../../services/organization-dashboard/supervisorSalesExport.service'
import { BadRequestError } from '../../errors/AppError'
import { validateRequest } from '../../middlewares/validation'
import { updateOrgTpvDefaultsSchema } from '../../schemas/dashboard/tpv.schema'
import { checkPermission } from '../../middlewares/checkPermission.middleware'
import { soloElDuenoDeLaOrgCambia } from '../../middlewares/soloElDuenoDeLaOrgCambiaAjustesDeLaOrg.middleware'
import { esSupervisorOMasDeLaOrganizacion, MENSAJE_SE_REQUIERE_SUPERVISOR } from '../../services/access/supervisorDeLaOrganizacion'
import {
  puestoAlDarle,
  puestoSiBaja,
  revisarCambioDeSucursales,
} from '../../services/organization-dashboard/reglasDeSucursalesDeUnaPersona'
import { assertCanAddSeatsBulk, lockSeatCap } from '../../services/access/seatCap.service'
import { StaffRole } from '@prisma/client'
import { withDeadlockRetry } from '../../utils/serializableRetry'
import { ROLE_HIERARCHY } from '../../lib/permissions'
import { ipDelCliente } from '@/utils/clientIp'

// mergeParams: true allows access to :venueId from parent route
const router = Router({ mergeParams: true })

// Unified middleware for white-label stores analysis routes.
// 🔴 Sólo prueba sesión + membresía de la sucursal + módulo white-label: NO pide rol ni permiso. Nunca va
// solo. Una escritura lleva además su permiso canónico (`checkPermission`) o el piso de supervisor
// (`soloSupervisorOMas`); una lectura va con `lecturaDeLaCadena`.
const whiteLabelAccess = [authenticateTokenMiddleware, verifyAccess({ requireWhiteLabel: true })]
// Lo que estas rutas leen es de TODAS las sucursales: con `whiteLabelAccess` a secas, un mesero de una tienda veía ventas,
// cierre y personal de las demás (hz:172a60d9:D1). La guardia es `storesAnalysis.lecturas.routes.test.ts`.
const lecturaDeLaCadena = [...whiteLabelAccess, soloSupervisorOMas]

/**
 * Helper to get organizationId from venueId
 */
async function getOrgIdFromVenue(venueId: string): Promise<string | null> {
  const venue = await prisma.venue.findUnique({
    where: { id: venueId },
    select: { organizationId: true },
  })
  return venue?.organizationId || null
}

/**
 * Piso de supervisor: para leer lo de toda la cadena (`lecturaDeLaCadena`) y para las escrituras que ningún
 * permiso canónico le da a un MANAGER (las metas por tienda: `commissions:create` es de ADMIN para arriba, y
 * los supervisores de PlayTelecom las ponen hoy). La regla es la de `requireOrgManager`
 * (`supervisorDeLaOrganizacion.ts`), con la org sacada de la sucursal de la petición. Deja rastro de la
 * negativa en la bitácora.
 */
async function soloSupervisorOMas(req: Request, res: Response, next: NextFunction) {
  try {
    const authContext = (req as any).authContext
    const venueId = req.params.venueId || authContext?.venueId
    const orgId = venueId ? await getOrgIdFromVenue(venueId) : null
    if (await esSupervisorOMasDeLaOrganizacion(authContext, orgId)) return next()

    void logAction({
      staffId: authContext?.userId ?? null,
      venueId: venueId ?? null,
      organizationId: orgId,
      action: 'PERMISSION_DENIED',
      entity: 'stores-analysis',
      entityId: req.route?.path ?? req.originalUrl,
      data: { required: 'supervisor', method: req.method, path: req.originalUrl },
      ipAddress: ipDelCliente(req),
      userAgent: typeof req.get === 'function' ? req.get('user-agent') : undefined,
    })
    return res.status(403).json({ success: false, error: 'insufficient_role', message: MENSAJE_SE_REQUIERE_SUPERVISOR })
  } catch (error) {
    next(error)
  }
}

async function getOrgExportContextFromVenue(venueId: string): Promise<{ organizationId: string; timezone: string } | null> {
  return prisma.venue.findUnique({
    where: { id: venueId },
    select: { organizationId: true, timezone: true },
  })
}

/**
 * GET /dashboard/venues/:venueId/stores-analysis/overview
 * Returns: Organization overview with aggregated metrics from all venues
 * Query: timeRange (7d|30d|90d|ytd|all), from, to
 */
router.get('/overview', lecturaDeLaCadena, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const venueId = req.params.venueId || (req as any).authContext?.venueId
    const orgId = await getOrgIdFromVenue(venueId)

    if (!orgId) {
      return res.status(404).json({
        success: false,
        error: 'not_found',
        message: 'No se encontró el negocio de esta sucursal',
      })
    }

    const startDate = typeof req.query.startDate === 'string' ? req.query.startDate : undefined
    const endDate = typeof req.query.endDate === 'string' ? req.query.endDate : undefined
    const filterVenueId = typeof req.query.filterVenueId === 'string' ? req.query.filterVenueId : undefined

    const summary = await organizationDashboardService.getVisionGlobalSummary(orgId, undefined, startDate, endDate, filterVenueId)

    res.json({
      success: true,
      data: summary,
    })
  } catch (error) {
    next(error)
  }
})

/**
 * GET /dashboard/venues/:venueId/stores-analysis/venues
 * Returns: All venues in the organization with their metrics
 */
router.get('/venues', lecturaDeLaCadena, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const venueId = req.params.venueId || (req as any).authContext?.venueId
    const orgId = await getOrgIdFromVenue(venueId)

    if (!orgId) {
      return res.status(404).json({
        success: false,
        error: 'not_found',
        message: 'No se encontró el negocio de esta sucursal',
      })
    }

    // Es el selector de sucursales (asistencia, «Estado de Inventario»): el almacén sí sale (hz:ddfcd1d0:D5).
    const performance = await organizationDashboardService.getStorePerformance(orgId, 100, undefined, undefined, undefined, true)

    res.json({
      success: true,
      data: {
        venues: performance,
      },
    })
  } catch (error) {
    next(error)
  }
})

/**
 * GET /dashboard/venues/:venueId/stores-analysis/stock-summary
 * Returns: Organization-wide stock summary
 */
router.get('/stock-summary', lecturaDeLaCadena, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const venueId = req.params.venueId || (req as any).authContext?.venueId
    const orgId = await getOrgIdFromVenue(venueId)

    if (!orgId) {
      return res.status(404).json({
        success: false,
        error: 'not_found',
        message: 'No se encontró el negocio de esta sucursal',
      })
    }

    const stockSummary = await organizationDashboardService.getOrgStockSummary(orgId)

    res.json({
      success: true,
      data: stockSummary,
    })
  } catch (error) {
    next(error)
  }
})

/**
 * GET /dashboard/venues/:venueId/stores-analysis/anomalies
 * Returns: Cross-store operational anomalies
 */
router.get('/anomalies', lecturaDeLaCadena, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const venueId = req.params.venueId || (req as any).authContext?.venueId
    const orgId = await getOrgIdFromVenue(venueId)

    if (!orgId) {
      return res.status(404).json({
        success: false,
        error: 'not_found',
        message: 'No se encontró el negocio de esta sucursal',
      })
    }

    const anomalies = await organizationDashboardService.getCrossStoreAnomalies(orgId)

    res.json({
      success: true,
      data: {
        anomalies,
      },
    })
  } catch (error) {
    next(error)
  }
})

/**
 * GET /dashboard/venues/:venueId/stores-analysis/charts/revenue-vs-target
 * Returns: Revenue vs target chart data for current week
 */
router.get('/charts/revenue-vs-target', lecturaDeLaCadena, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const venueId = req.params.venueId || (req as any).authContext?.venueId
    const orgId = await getOrgIdFromVenue(venueId)

    if (!orgId) {
      return res.status(404).json({
        success: false,
        error: 'not_found',
        message: 'No se encontró el negocio de esta sucursal',
      })
    }

    const filterVenueId = typeof req.query.venueId === 'string' ? req.query.venueId : undefined
    const chartData = await organizationDashboardService.getRevenueVsTarget(orgId, filterVenueId)

    res.json({
      success: true,
      data: chartData,
    })
  } catch (error) {
    next(error)
  }
})

/**
 * GET /dashboard/venues/:venueId/stores-analysis/charts/volume-vs-target
 * Returns: Volume vs target chart data for current week
 */
router.get('/charts/volume-vs-target', lecturaDeLaCadena, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const venueId = req.params.venueId || (req as any).authContext?.venueId
    const orgId = await getOrgIdFromVenue(venueId)

    if (!orgId) {
      return res.status(404).json({
        success: false,
        error: 'not_found',
        message: 'No se encontró el negocio de esta sucursal',
      })
    }

    const filterVenueId = typeof req.query.venueId === 'string' ? req.query.venueId : undefined
    const chartData = await organizationDashboardService.getVolumeVsTarget(orgId, filterVenueId)

    res.json({
      success: true,
      data: chartData,
    })
  } catch (error) {
    next(error)
  }
})

/**
 * GET /dashboard/venues/:venueId/stores-analysis/insights/top-promoter
 * Returns: Top promoter by sales count today
 */
router.get('/insights/top-promoter', lecturaDeLaCadena, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const venueId = req.params.venueId || (req as any).authContext?.venueId
    const orgId = await getOrgIdFromVenue(venueId)

    if (!orgId) {
      return res.status(404).json({
        success: false,
        error: 'not_found',
        message: 'No se encontró el negocio de esta sucursal',
      })
    }

    const topPromoter = await organizationDashboardService.getTopPromoter(orgId)

    res.json({
      success: true,
      data: topPromoter,
    })
  } catch (error) {
    next(error)
  }
})

/**
 * GET /dashboard/venues/:venueId/stores-analysis/insights/worst-attendance
 * Returns: Store with worst attendance (lowest percentage of active staff)
 */
router.get('/insights/worst-attendance', lecturaDeLaCadena, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const venueId = req.params.venueId || (req as any).authContext?.venueId
    const orgId = await getOrgIdFromVenue(venueId)

    if (!orgId) {
      return res.status(404).json({
        success: false,
        error: 'not_found',
        message: 'No se encontró el negocio de esta sucursal',
      })
    }

    const worstAttendance = await organizationDashboardService.getWorstAttendance(orgId)

    res.json({
      success: true,
      data: worstAttendance,
    })
  } catch (error) {
    next(error)
  }
})

/**
 * GET /dashboard/venues/:venueId/stores-analysis/staff/online
 * Returns: Online staff count and details (staff with active TimeEntry)
 */
router.get('/staff/online', lecturaDeLaCadena, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const venueId = req.params.venueId || (req as any).authContext?.venueId
    const orgId = await getOrgIdFromVenue(venueId)

    if (!orgId) {
      return res.status(404).json({
        success: false,
        error: 'not_found',
        message: 'No se encontró el negocio de esta sucursal',
      })
    }

    const onlineStaff = await organizationDashboardService.getOnlineStaff(orgId)

    res.json({
      success: true,
      data: onlineStaff,
    })
  } catch (error) {
    next(error)
  }
})

/**
 * GET /dashboard/venues/:venueId/stores-analysis/activity-feed
 * Returns: Real-time activity feed (sales, check-ins, alerts)
 * Query: limit (default 50)
 */
router.get('/activity-feed', lecturaDeLaCadena, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const venueId = req.params.venueId || (req as any).authContext?.venueId
    const orgId = await getOrgIdFromVenue(venueId)

    if (!orgId) {
      return res.status(404).json({
        success: false,
        error: 'not_found',
        message: 'No se encontró el negocio de esta sucursal',
      })
    }

    const rawLimit = typeof req.query.limit === 'string' ? Number.parseInt(req.query.limit, 10) : 50
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 200) : 50
    const startDate = typeof req.query.startDate === 'string' ? req.query.startDate : undefined
    const endDate = typeof req.query.endDate === 'string' ? req.query.endDate : undefined
    const filterVenueId = typeof req.query.filterVenueId === 'string' ? req.query.filterVenueId : undefined
    const userId = req.access?.userId || req.authContext?.userId
    const role = req.access?.role || req.authContext?.role

    if (!userId || !role) {
      return res.status(403).json({ success: false, error: 'forbidden', message: 'No se encontró el contexto de acceso' })
    }

    const scopedVenueIds = await resolveStoresAnalysisVenueIds({
      organizationId: orgId,
      userId,
      role,
      filterVenueId,
    })
    const activityFeed = await organizationDashboardService.getActivityFeed(orgId, limit, startDate, endDate, undefined, scopedVenueIds)

    res.json({
      success: true,
      data: activityFeed,
    })
  } catch (error) {
    next(error)
  }
})

/**
 * GET /dashboard/venues/:venueId/stores-analysis/sales-export-rows
 * Returns a lean, cursor-paginated sales dataset for browser-generated reports.
 */
router.get('/sales-export-rows', lecturaDeLaCadena, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const venueId = req.params.venueId || req.authContext?.venueId
    if (!venueId) {
      return res.status(400).json({ success: false, error: 'bad_request', message: 'El ID del negocio es obligatorio' })
    }
    const orgContext = await getOrgExportContextFromVenue(venueId)

    if (!orgContext) {
      return res.status(404).json({
        success: false,
        error: 'not_found',
        message: 'No se encontró el negocio de esta sucursal',
      })
    }
    const { organizationId: orgId, timezone } = orgContext

    const userId = req.access?.userId || req.authContext?.userId
    const role = req.access?.role || req.authContext?.role
    if (!userId || !role) {
      return res.status(403).json({ success: false, error: 'forbidden', message: 'No se encontró el contexto de acceso' })
    }

    const startDate = typeof req.query.startDate === 'string' ? req.query.startDate : ''
    const endDate = typeof req.query.endDate === 'string' ? req.query.endDate : ''
    const filterVenueId = typeof req.query.filterVenueId === 'string' ? req.query.filterVenueId : undefined
    const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : undefined
    const requestedLimit = typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined
    const limit = requestedLimit !== undefined && Number.isInteger(requestedLimit) && requestedLimit > 0 ? requestedLimit : undefined
    const scopedVenueIds = await resolveStoresAnalysisVenueIds({
      organizationId: orgId,
      userId,
      role,
      filterVenueId,
    })

    const page = await supervisorSalesExportService.getSupervisorSalesExportPage({
      organizationId: orgId,
      scopedVenueIds,
      timezone,
      startDate,
      endDate,
      cursor,
      limit,
    })

    res.json({ success: true, data: page })
  } catch (error) {
    next(error)
  }
})

/**
 * POST /dashboard/venues/:venueId/stores-analysis/sales-export-audit
 * Records the browser-generated report after a successful download.
 */
router.post('/sales-export-audit', lecturaDeLaCadena, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const venueId = req.params.venueId || req.authContext?.venueId
    if (!venueId) {
      return res.status(400).json({ success: false, error: 'bad_request', message: 'El ID del negocio es obligatorio' })
    }
    const orgContext = await getOrgExportContextFromVenue(venueId)

    if (!orgContext) {
      return res.status(404).json({
        success: false,
        error: 'not_found',
        message: 'No se encontró el negocio de esta sucursal',
      })
    }
    const { organizationId: orgId, timezone } = orgContext

    const userId = req.access?.userId || req.authContext?.userId
    const role = req.access?.role || req.authContext?.role
    if (!userId || !role) {
      return res.status(403).json({ success: false, error: 'forbidden', message: 'No se encontró el contexto de acceso' })
    }

    const { format, startDate, endDate, filterVenueId, rowCount } = req.body ?? {}
    if (!['csv', 'excel', 'sheets'].includes(format)) {
      throw new BadRequestError('format debe ser csv, excel o sheets')
    }
    if (!Number.isInteger(rowCount) || rowCount < 0 || rowCount > supervisorSalesExportService.SUPERVISOR_SALES_EXPORT_MAX_ROWS) {
      throw new BadRequestError(
        `rowCount debe ser un entero entre 0 y ${supervisorSalesExportService.SUPERVISOR_SALES_EXPORT_MAX_ROWS.toLocaleString('en-US')}`,
      )
    }
    if (filterVenueId !== undefined && typeof filterVenueId !== 'string') {
      throw new BadRequestError('filterVenueId no es válido')
    }
    if (typeof startDate !== 'string' || typeof endDate !== 'string') {
      throw new BadRequestError('startDate y endDate deben ser fechas válidas')
    }

    supervisorSalesExportService.parseSupervisorSalesExportRange(startDate, endDate, timezone)
    await resolveStoresAnalysisVenueIds({
      organizationId: orgId,
      userId,
      role,
      filterVenueId,
    })

    await logAction({
      staffId: userId,
      venueId,
      action: 'SALES_REPORT_EXPORTED',
      entity: 'SalesReport',
      data: {
        organizationId: orgId,
        format,
        startDate,
        endDate,
        filterVenueId: filterVenueId ?? null,
        rowCount,
      },
      ipAddress: ipDelCliente(req),
      userAgent: req.get('user-agent'),
    })

    res.status(204).send()
  } catch (error) {
    next(error)
  }
})

/**
 * GET /dashboard/venues/:venueId/stores-analysis/store-performance
 * Returns: Store performance ranking with sales metrics
 * Query: limit (default 10)
 */
router.get('/store-performance', lecturaDeLaCadena, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const venueId = req.params.venueId || (req as any).authContext?.venueId
    const orgId = await getOrgIdFromVenue(venueId)

    if (!orgId) {
      return res.status(404).json({
        success: false,
        error: 'not_found',
        message: 'No se encontró el negocio de esta sucursal',
      })
    }

    const { limit = '10' } = req.query
    const startDate = typeof req.query.startDate === 'string' ? req.query.startDate : undefined
    const endDate = typeof req.query.endDate === 'string' ? req.query.endDate : undefined
    const storePerformance = await organizationDashboardService.getStorePerformance(
      orgId,
      parseInt(limit as string, 10),
      undefined,
      startDate,
      endDate,
    )

    res.json({
      success: true,
      data: {
        stores: storePerformance,
      },
    })
  } catch (error) {
    next(error)
  }
})

/**
 * GET /dashboard/venues/:venueId/stores-analysis/staff-attendance
 * Returns: Staff attendance with TimeEntry data
 * Query: date (ISO string), venueId (filter specific venue), status (ACTIVE|INACTIVE)
 */
router.get('/staff-attendance', lecturaDeLaCadena, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const venueId = req.params.venueId || (req as any).authContext?.venueId
    const orgId = await getOrgIdFromVenue(venueId)

    if (!orgId) {
      return res.status(404).json({
        success: false,
        error: 'not_found',
        message: 'No se encontró el negocio de esta sucursal',
      })
    }

    const { date, venueId: filterVenueId, status, startDate, endDate } = req.query
    const attendance = await organizationDashboardService.getStaffAttendance(
      orgId,
      date as string | undefined,
      filterVenueId as string | undefined,
      status as string | undefined,
      startDate as string | undefined,
      endDate as string | undefined,
    )

    res.json({
      success: true,
      data: attendance,
    })
  } catch (error) {
    next(error)
  }
})

/**
 * POST /dashboard/venues/:venueId/stores-analysis/time-entry/:timeEntryId/validate
 * Validates a time entry (approve/reject)
 * Body: { status: 'APPROVED' | 'REJECTED', note?: string, depositAmount?: number }
 *
 * 🔴 `attendance:manage` en la sucursal de la petición (MANAGER, ADMIN y OWNER; nunca roles de piso).
 * Antes bastaba ser miembro: un cajero aprobaba checadas de toda la org, las suyas incluidas, y con
 * `depositAmount` creaba un `CashDeposit` APROBADO. Nadie valida la suya: lo impone el servicio.
 * Fijado en tests/unit/routes/storesAnalysis.writes.routes.test.ts.
 */
router.post(
  '/time-entry/:timeEntryId/validate',
  whiteLabelAccess,
  checkPermission('attendance:manage'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const venueId = req.params.venueId || (req as any).authContext?.venueId
      const { timeEntryId } = req.params
      const { userId } = (req as any).authContext
      const orgId = await getOrgIdFromVenue(venueId)

      if (!orgId) {
        return res.status(404).json({
          success: false,
          error: 'not_found',
          message: 'No se encontró el negocio de esta sucursal',
        })
      }

      const { status, note, depositAmount } = req.body

      if (!status || !['APPROVED', 'REJECTED'].includes(status)) {
        return res.status(400).json({
          success: false,
          error: 'invalid_status',
          message: 'El estado debe ser APPROVED o REJECTED',
        })
      }

      const result = await organizationDashboardService.validateTimeEntry(
        timeEntryId,
        orgId,
        userId,
        status,
        note,
        depositAmount != null ? Number(depositAmount) : undefined,
      )

      res.json({
        success: true,
        data: result,
      })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * POST /dashboard/venues/:venueId/stores-analysis/time-entry/:timeEntryId/reset-validation
 * Resets a time entry validation back to PENDING
 *
 * 🔴 Mismo candado que validar (`attendance:manage`) y nadie regresa la suya (lo impone el servicio).
 */
router.post(
  '/time-entry/:timeEntryId/reset-validation',
  whiteLabelAccess,
  checkPermission('attendance:manage'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const venueId = req.params.venueId || (req as any).authContext?.venueId
      const { timeEntryId } = req.params
      const orgId = await getOrgIdFromVenue(venueId)

      if (!orgId) {
        return res.status(404).json({
          success: false,
          error: 'not_found',
          message: 'No se encontró el negocio de esta sucursal',
        })
      }

      const result = await organizationDashboardService.resetTimeEntryValidation(timeEntryId, orgId, (req as any).authContext?.userId)

      res.json({
        success: true,
        data: result,
      })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * GET /dashboard/venues/:venueId/stores-analysis/closing-report
 * Returns: Closing report data for Excel-style view
 * Query: date (ISO string), filterVenueId (optional)
 */
router.get('/closing-report', lecturaDeLaCadena, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const venueId = req.params.venueId || (req as any).authContext?.venueId
    const orgId = await getOrgIdFromVenue(venueId)

    if (!orgId) {
      return res.status(404).json({
        success: false,
        error: 'not_found',
        message: 'No se encontró el negocio de esta sucursal',
      })
    }

    const { date, venueId: filterVenueId } = req.query
    const reportData = await organizationDashboardService.getClosingReportData(
      orgId,
      date as string | undefined,
      filterVenueId as string | undefined,
    )

    res.json({
      success: true,
      data: reportData,
    })
  } catch (error) {
    next(error)
  }
})

/**
 * GET /dashboard/venues/:venueId/stores-analysis/closing-report/download
 * Returns: Excel file for closing report
 * Query: date (ISO string), filterVenueId (optional)
 */
router.get('/closing-report/download', lecturaDeLaCadena, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const venueId = req.params.venueId || (req as any).authContext?.venueId
    const orgId = await getOrgIdFromVenue(venueId)

    if (!orgId) {
      return res.status(404).json({
        success: false,
        error: 'not_found',
        message: 'No se encontró el negocio de esta sucursal',
      })
    }

    const { date, venueId: filterVenueId } = req.query
    const buffer = await organizationDashboardService.exportClosingReport(
      orgId,
      date as string | undefined,
      filterVenueId as string | undefined,
    )

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    res.setHeader('Content-Disposition', `attachment; filename=reporte-cierre-${new Date().toISOString().split('T')[0]}.xlsx`)
    res.send(buffer)
  } catch (error) {
    next(error)
  }
})

/**
 * GET /dashboard/venues/:venueId/stores-analysis/zones
 * Returns: Organization zones with their venues
 */
router.get('/zones', lecturaDeLaCadena, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const venueId = req.params.venueId || (req as any).authContext?.venueId
    const orgId = await getOrgIdFromVenue(venueId)

    if (!orgId) {
      return res.status(404).json({
        success: false,
        error: 'not_found',
        message: 'No se encontró el negocio de esta sucursal',
      })
    }

    const zones = await organizationDashboardService.getZones(orgId)

    res.json({
      success: true,
      data: zones,
    })
  } catch (error) {
    next(error)
  }
})

/**
 * GET /dashboard/venues/:venueId/stores-analysis/team
 * Returns: Team members scoped by venue (default) or organization
 * Query params:
 *   - scope: 'venue' (default) | 'org' (only allowed for OWNER/SUPERADMIN)
 * Response includes `canViewAllOrgStaff` so frontend knows whether to show toggle
 */
router.get('/team', lecturaDeLaCadena, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const venueId = req.params.venueId || (req as any).authContext?.venueId
    const scope = (req.query.scope as string) || 'venue'
    const orgId = await getOrgIdFromVenue(venueId)

    if (!orgId) {
      return res.status(404).json({
        success: false,
        error: 'not_found',
        message: 'No se encontró el negocio de esta sucursal',
      })
    }

    // Correos y teléfonos de TODO el personal: la dueña de la organización, no la de una sucursal (hz:0817eb11:D2).
    const canViewAllOrgStaff = await puedeLeerLoDeTodaLaOrg((req as any).authContext, orgId)
    const showAllOrgStaff = canViewAllOrgStaff && scope === 'org'

    let staffOrgs
    if (showAllOrgStaff) {
      // OWNER/SUPERADMIN requesting org scope: get all staff in the organization.
      // isActive:true hides members removed from the org (removeFromOrganization /
      // ex-collaborator cleanup set isActive=false) while keeping venue-deactivated
      // members (status toggle sets StaffVenue.active=false, isActive stays true)
      // visible so they can be reactivated. Mirrors getOrganizationTeam (Asana 1215884464715725).
      staffOrgs = await prisma.staffOrganization.findMany({
        where: { organizationId: orgId, isActive: true },
        include: {
          staff: {
            include: {
              venues: {
                where: {
                  venue: { organizationId: orgId },
                },
                include: {
                  venue: {
                    select: { id: true, name: true, slug: true },
                  },
                },
              },
            },
          },
        },
      })
    } else {
      // Default (venue scope): only get staff assigned to the current venue
      const venueStaff = await prisma.staffVenue.findMany({
        where: { venueId },
        select: { staffId: true },
      })
      const staffIds = venueStaff.map(sv => sv.staffId)

      // isActive:true hides org-removed members (see org-scope branch above).
      staffOrgs = await prisma.staffOrganization.findMany({
        where: { organizationId: orgId, staffId: { in: staffIds }, isActive: true },
        include: {
          staff: {
            include: {
              venues: {
                where: {
                  venue: { organizationId: orgId },
                },
                include: {
                  venue: {
                    select: { id: true, name: true, slug: true },
                  },
                },
              },
            },
          },
        },
      })
    }

    const team = staffOrgs.map(so => ({
      id: so.staff.id,
      firstName: so.staff.firstName,
      lastName: so.staff.lastName,
      email: so.staff.email,
      phone: so.staff.phone,
      photoUrl: so.staff.photoUrl,
      status: 'ACTIVE', // Staff model doesn't have status field - default to active
      orgRole: so.role,
      venues: so.staff.venues.map((v: any) => ({
        id: v.venue.id,
        staffVenueId: v.id,
        name: v.venue.name,
        slug: v.venue.slug,
        role: v.role,
        active: v.active,
      })),
    }))

    res.json({
      success: true,
      data: team,
      meta: { scope: showAllOrgStaff ? 'org' : 'venue', canViewAllOrgStaff },
    })
  } catch (error) {
    next(error)
  }
})

/**
 * POST /dashboard/venues/:venueId/stores-analysis/admin/reset-password/:userId
 * Admin reset password for a user
 */
router.post('/admin/reset-password/:userId', whiteLabelAccess, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const authContext = (req as any).authContext

    // Owner-only. whiteLabelAccess (verifyAccess requireWhiteLabel with no
    // permission/feature) only proves membership + white-label — it does NOT
    // enforce a role. Resetting a password returns a temporary password (an
    // account-takeover primitive), so restrict to OWNER/SUPERADMIN. verifyAccess
    // attaches the venue-resolved role on req.access.
    const callerRole = (req as any).access?.role
    if (callerRole !== 'OWNER' && callerRole !== 'SUPERADMIN') {
      return res.status(403).json({
        success: false,
        error: 'forbidden',
        message: 'Solo el propietario puede resetear contraseñas',
      })
    }

    const venueId = req.params.venueId || authContext?.venueId
    const { userId } = req.params
    const orgId = await getOrgIdFromVenue(venueId)

    if (!orgId) {
      return res.status(404).json({
        success: false,
        error: 'not_found',
        message: 'No se encontró el negocio de esta sucursal',
      })
    }

    // La dueña de UNA sucursal, sólo a quien trabaja en ella (hz:0817eb11:D2).
    if (
      !(await puedeLeerLoDeTodaLaOrg(authContext, orgId)) &&
      !(await prisma.staffVenue.findFirst({ where: { staffId: userId, venueId, active: true }, select: { id: true } }))
    ) {
      return res.status(403).json({ success: false, error: 'forbidden', message: 'Esa persona no trabaja en esta sucursal.' })
    }

    // La bitácora la escribe el servicio (organización y esta sucursal).
    const result = await organizationDashboardService.resetUserPassword(orgId, userId, authContext?.userId, venueId)

    // Decisión B (24-sep): el dueño ya no recibe contraseña; le llega un enlace al correo del empleado.
    res.json({
      success: true,
      data: {
        emailSent: result.emailSent,
        email: result.email,
        message: `Le enviamos a ${result.email} un enlace para elegir una contraseña nueva. Vence en 1 hora.`,
      },
    })
  } catch (error) {
    next(error)
  }
})

/**
 * PATCH /dashboard/venues/:venueId/stores-analysis/team/:staffId/venues
 * Sync venue assignments for a staff member within the organization.
 * Adds new assignments and deactivates removed ones.
 *
 * 🔴 Antes bastaba ser miembro: un cajero le cambiaba a CUALQUIERA sus sucursales (dejaba sin acceso a
 * un gerente o al dueño de sucursal, o reactivaba a alguien dado de baja). Ahora:
 *   · `teams:update` en la sucursal de la petición (MANAGER, ADMIN, OWNER; nunca roles de piso);
 *   · jerarquía: nadie toca a alguien de rol mayor que el suyo (cuenta el rol más alto que la persona
 *     tiene o tuvo en la org, y su rol de org OWNER/ADMIN); al DUEÑO de la org sólo lo toca el dueño
 *     de la org (o un superadmin);
 *   · nadie se quita su último acceso, y nadie se da sucursales a sí mismo salvo el dueño de la org;
 *   · no reactiva a quien está dado de baja (`Staff.active=false`) ni a quien ya no es de la org;
 *     quitarle sucursales sigue siendo borrado suave.
 * Las reglas viven en `services/organization-dashboard/reglasDeSucursalesDeUnaPersona.ts` y las comparte la
 * puerta de la org (`PATCH /organizations/:orgId/team/:staffId/venues`).
 * Fijado en tests/unit/routes/storesAnalysis.writes.routes.test.ts.
 */
router.patch(
  '/team/:staffId/venues',
  whiteLabelAccess,
  checkPermission('teams:update'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const venueId = req.params.venueId || (req as any).authContext?.venueId
      const { staffId } = req.params
      const { venueIds } = req.body as { venueIds: string[] }
      const authContext = (req as any).authContext

      if (!Array.isArray(venueIds)) {
        return res.status(400).json({ success: false, error: 'venueIds must be an array' })
      }

      const orgId = await getOrgIdFromVenue(venueId)
      if (!orgId) {
        return res.status(404).json({ success: false, error: 'Negocio no encontrado' })
      }

      // Get all org venues (to validate the requested venueIds belong to this org)
      const orgVenues = await prisma.venue.findMany({
        where: { organizationId: orgId },
        select: { id: true, name: true },
      })
      const orgVenueIds = new Set(orgVenues.map(v => v.id))
      const validVenueIds = venueIds.filter(id => orgVenueIds.has(id))

      // Get current StaffVenue records for this staff in the org
      const currentAssignments = await prisma.staffVenue.findMany({
        where: {
          staffId,
          venueId: { in: Array.from(orgVenueIds) },
        },
        include: { venue: { select: { name: true } } },
      })

      const currentActiveIds = new Set(currentAssignments.filter(a => a.active).map(a => a.venueId))
      const requestedIds = new Set(validVenueIds)

      // Determine what to add and remove
      const toAdd = validVenueIds.filter(id => !currentActiveIds.has(id))
      const toRemove = Array.from(currentActiveIds).filter(id => !requestedIds.has(id))

      // Una tienda que nunca tuvo nace con su puesto de la sucursal de la petición; la que ya tuvo vuelve con el suyo (hz:52db422d:D4).
      const rolNuevo = puestoAlDarle(currentAssignments, venueId, StaffRole.VIEWER)
      const puestoEn = (id: string) => puestoAlDarle(currentAssignments, id, rolNuevo)

      // ── Quién puede tocar a quién (todo ANTES de escribir) — las MISMAS reglas que la puerta de la org ──
      // El nivel del que actúa por su sucursal: el rol que `checkPermission` resolvió en ESTA sucursal.
      const rechazo = await revisarCambioDeSucursales({
        orgId,
        staffId,
        sesion: authContext,
        nivelDelActorEnSucursal: ROLE_HIERARCHY[(req as any).resolvedRole as keyof typeof ROLE_HIERARCHY] ?? 0,
        filasDelObjetivo: currentAssignments,
        sucursalesPedidas: validVenueIds,
        rolNuevo,
      })
      if (rechazo) return res.status(rechazo.status).json(rechazo.body)

      // Add new venue assignments. Cada sucursal que se le da ocupa un lugar de su plan: se cuenta y se escribe bajo el candado
      // del tope, como invitar (hz:6aeee04e:D1). Si una está llena, 403 SEAT_CAP_REACHED y no se le da ninguna.
      // Sin sucursales que dar no se abre transacción (Codex r1 #7). ponytail: 15 s para ~40 sucursales en serie.
      const filas = !toAdd.length
        ? []
        : await withDeadlockRetry(
            async tx => {
              await lockSeatCap(tx, toAdd)
              // Con el candado: la que mientras tanto ya quedó activa (otra pestaña guardó lo mismo) ya tiene su lugar y no se cuenta
              // otra vez (Codex r1 #4).
              const yaActivas = await tx.staffVenue.findMany({
                where: { staffId, venueId: { in: toAdd }, active: true },
                select: { venueId: true },
                take: toAdd.length,
              })
              const ganan = toAdd.filter(id => !yaActivas.some(f => f.venueId === id))
              await assertCanAddSeatsBulk(
                ganan.filter(id => puestoEn(id) !== StaffRole.SUPERADMIN),
                { db: tx },
              )
              const escritas = []
              for (const addVenueId of toAdd) {
                escritas.push(
                  await tx.staffVenue.upsert({
                    where: { staffId_venueId: { staffId, venueId: addVenueId } },
                    update: { active: true, ...puestoSiBaja(currentAssignments, addVenueId, rolNuevo) },
                    create: { staffId, venueId: addVenueId, role: puestoEn(addVenueId), active: true },
                  }),
                )
              }
              return escritas
            },
            // Un bloqueo mutuo con «Desactivar»/«Activar» (apartan las fichas en otro orden) se repite (Codex r2 #2 y #3).
            { etiqueta: 'store-team-venues', timeout: 15_000 },
          )
      const addedRoles: Array<{ venueId: string; venueName: string; role: StaffRole }> = [] // para que la pantalla diga con qué puesto quedó
      for (const [i, addVenueId] of toAdd.entries()) {
        const { role } = filas[i]
        const venueName = orgVenues.find(v => v.id === addVenueId)?.name || addVenueId
        addedRoles.push({ venueId: addVenueId, venueName, role })
        logAction({
          staffId: authContext?.userId || null,
          venueId: addVenueId,
          organizationId: orgId,
          action: 'VENUE_ASSIGNED',
          entity: 'Staff',
          entityId: staffId,
          data: { venueId: addVenueId, venueName, role, fromVenueId: venueId },
        })
      }

      // Remove (deactivate) venue assignments. pin: null frees the PIN for reuse —
      // the @@unique([venueId, pin]) counts inactive rows too. Una baja a mano quita la marca de «suspendida por cupo»: si no,
      // volver a un plan de pago le devolvía esta tienda (hz:4f44541a:D13).
      for (const removeVenueId of toRemove) {
        // updateMany: si mientras tanto borraron esa ficha no queda nada que quitar; `update` daba 500 con las altas ya hechas (hz:fcd47470:D2).
        const { count } = await prisma.staffVenue.updateMany({
          where: { staffId, venueId: removeVenueId },
          data: { active: false, pin: null, deactivatedBySeatCap: false },
        })
        if (count === 0) continue

        const venueName = orgVenues.find(v => v.id === removeVenueId)?.name || removeVenueId
        logAction({
          staffId: authContext?.userId || null,
          venueId: removeVenueId,
          organizationId: orgId,
          action: 'VENUE_REMOVED',
          entity: 'Staff',
          entityId: staffId,
          data: { venueId: removeVenueId, venueName, fromVenueId: venueId },
        })
      }

      res.json({
        success: true,
        data: { added: toAdd.length, removed: toRemove.length, addedRoles },
      })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * GET /dashboard/venues/:venueId/stores-analysis/team/:staffId/activity
 * Returns activity log entries for a specific staff member
 */
router.get('/team/:staffId/activity', lecturaDeLaCadena, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const venueId = req.params.venueId || (req as any).authContext?.venueId
    const { staffId } = req.params

    const logs = await prisma.activityLog.findMany({
      where: {
        entity: 'Staff',
        entityId: staffId,
        venueId,
      },
      include: {
        staff: {
          select: { firstName: true, lastName: true },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
    })

    const data = logs.map(log => ({
      id: log.id,
      action: log.action,
      performedBy: log.staff ? `${log.staff.firstName} ${log.staff.lastName}`.trim() : 'Sistema',
      data: log.data,
      createdAt: log.createdAt.toISOString(),
    }))

    res.json({ success: true, data })
  } catch (error) {
    next(error)
  }
})

// =============================================================================
// STORE-SPECIFIC ENDPOINTS
// These endpoints provide data for a specific store (venue) within the org.
// They are centralized here so STORES_ANALYSIS feature provides ALL data needed.
// =============================================================================

/**
 * GET /dashboard/venues/:venueId/stores-analysis/store/:storeId/summary
 * Returns: Sales summary for a specific store (KPIs, top sellers, category breakdown)
 * This endpoint provides the same data as /command-center/summary but under STORES_ANALYSIS access.
 */
router.get('/store/:storeId/summary', lecturaDeLaCadena, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const venueId = req.params.venueId || (req as any).authContext?.venueId
    const { storeId } = req.params
    const orgId = await getOrgIdFromVenue(venueId)

    if (!orgId) {
      return res.status(404).json({
        success: false,
        error: 'not_found',
        message: 'No se encontró el negocio de esta sucursal',
      })
    }

    // Verify the storeId belongs to the same organization
    const storeVenue = await prisma.venue.findUnique({
      where: { id: storeId },
      select: { organizationId: true },
    })

    if (!storeVenue || storeVenue.organizationId !== orgId) {
      return res.status(403).json({
        success: false,
        error: 'forbidden',
        message: 'Esta sucursal no pertenece al negocio',
      })
    }

    // Get summary using commandCenterService (same logic, centralized access)
    const summary = await commandCenterService.getSummary(storeId)

    res.json({
      success: true,
      data: summary,
    })
  } catch (error) {
    next(error)
  }
})

/**
 * GET /dashboard/venues/:venueId/stores-analysis/store/:storeId/sales-trend
 * Returns: Sales trend for a specific store for chart visualization
 * Query: days (default 7), startDate, endDate
 * This endpoint provides the same data as /command-center/stock-vs-sales but under STORES_ANALYSIS access.
 */
router.get('/store/:storeId/sales-trend', lecturaDeLaCadena, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const venueId = req.params.venueId || (req as any).authContext?.venueId
    const { storeId } = req.params
    const { days = '7', startDate, endDate } = req.query
    const orgId = await getOrgIdFromVenue(venueId)

    if (!orgId) {
      return res.status(404).json({
        success: false,
        error: 'not_found',
        message: 'No se encontró el negocio de esta sucursal',
      })
    }

    // Verify the storeId belongs to the same organization
    const storeVenue = await prisma.venue.findUnique({
      where: { id: storeId },
      select: { organizationId: true },
    })

    if (!storeVenue || storeVenue.organizationId !== orgId) {
      return res.status(403).json({
        success: false,
        error: 'forbidden',
        message: 'Esta sucursal no pertenece al negocio',
      })
    }

    // Get sales trend using commandCenterService (same logic, centralized access)
    const salesTrend = await commandCenterService.getStockVsSales(storeId, {
      days: parseInt(days as string, 10),
      startDate: startDate as string | undefined,
      endDate: endDate as string | undefined,
    })

    res.json({
      success: true,
      data: salesTrend,
    })
  } catch (error) {
    next(error)
  }
})

/**
 * GET /dashboard/venues/:venueId/stores-analysis/store/:storeId/inventory-summary
 * Returns: Inventory summary for a specific store (categories with stock counts)
 * This endpoint provides the same data as /serialized-inventory/summary but under STORES_ANALYSIS access.
 */
router.get('/store/:storeId/inventory-summary', lecturaDeLaCadena, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const venueId = req.params.venueId || (req as any).authContext?.venueId
    const { storeId } = req.params
    const orgId = await getOrgIdFromVenue(venueId)

    if (!orgId) {
      return res.status(404).json({
        success: false,
        error: 'not_found',
        message: 'No se encontró el negocio de esta sucursal',
      })
    }

    // Verify the storeId belongs to the same organization
    const storeVenue = await prisma.venue.findUnique({
      where: { id: storeId },
      select: { organizationId: true },
    })

    if (!storeVenue || storeVenue.organizationId !== orgId) {
      return res.status(403).json({
        success: false,
        error: 'forbidden',
        message: 'Esta sucursal no pertenece al negocio',
      })
    }

    // Check if serialized inventory module is enabled for this store
    const isEnabled = await moduleService.isModuleEnabled(storeId, MODULE_CODES.SERIALIZED_INVENTORY)
    if (!isEnabled) {
      // Return empty data instead of 403 - module may not be enabled but that's ok
      return res.json({
        success: true,
        data: {
          categories: [],
          totals: {
            available: 0,
            sold: 0,
            returned: 0,
            damaged: 0,
            total: 0,
          },
        },
      })
    }

    // Get categories with item counts (same logic as serialized-inventory/summary)
    const categories = await serializedInventoryService.getCategories(storeId)

    const summary = await Promise.all(
      categories.map(async category => {
        const { total: available } = await serializedInventoryService.listItems({
          venueId: storeId,
          categoryId: category.id,
          status: 'AVAILABLE',
          take: 0,
        })
        const { total: sold } = await serializedInventoryService.listItems({
          venueId: storeId,
          categoryId: category.id,
          status: 'SOLD',
          take: 0,
        })
        const { total: returned } = await serializedInventoryService.listItems({
          venueId: storeId,
          categoryId: category.id,
          status: 'RETURNED',
          take: 0,
        })
        const { total: damaged } = await serializedInventoryService.listItems({
          venueId: storeId,
          categoryId: category.id,
          status: 'DAMAGED',
          take: 0,
        })

        return {
          id: category.id,
          name: category.name,
          available,
          sold,
          returned,
          damaged,
          total: available + sold + returned + damaged,
        }
      }),
    )

    // Calculate totals
    const totals = summary.reduce(
      (acc, cat) => ({
        available: acc.available + cat.available,
        sold: acc.sold + cat.sold,
        returned: acc.returned + cat.returned,
        damaged: acc.damaged + cat.damaged,
        total: acc.total + cat.total,
      }),
      { available: 0, sold: 0, returned: 0, damaged: 0, total: 0 },
    )

    res.json({
      success: true,
      data: {
        categories: summary,
        totals,
      },
    })
  } catch (error) {
    next(error)
  }
})

// =============================================================================
// STORE GOAL ENDPOINTS
// These endpoints manage sales goals for child stores via the parent venue.
// They reuse salesGoalService and validate that the store belongs to the org.
// 🔴 Escribir (POST/PATCH/DELETE) pide supervisor o más (`soloSupervisorOMas`): antes bastaba ser miembro.
// =============================================================================

/**
 * GET /dashboard/venues/:venueId/stores-analysis/store/:storeId/goals
 * Returns: Sales goals for a specific store
 */
router.get('/store/:storeId/goals', lecturaDeLaCadena, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const venueId = req.params.venueId || (req as any).authContext?.venueId
    const { storeId } = req.params
    const orgId = await getOrgIdFromVenue(venueId)

    if (!orgId) {
      return res.status(404).json({ success: false, error: 'not_found', message: 'No se encontró el negocio de esta sucursal' })
    }

    const storeVenue = await prisma.venue.findUnique({ where: { id: storeId }, select: { organizationId: true } })
    if (!storeVenue || storeVenue.organizationId !== orgId) {
      return res.status(403).json({ success: false, error: 'forbidden', message: 'Esta sucursal no pertenece al negocio' })
    }

    const resolvedGoals = await goalResolutionService.getEffectiveGoals(storeId)
    res.json({ success: true, data: resolvedGoals })
  } catch (error) {
    next(error)
  }
})

/**
 * POST /dashboard/venues/:venueId/stores-analysis/store/:storeId/goals
 * Creates a new sales goal for a specific store
 */
router.post('/store/:storeId/goals', whiteLabelAccess, soloSupervisorOMas, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const venueId = req.params.venueId || (req as any).authContext?.venueId
    const { storeId } = req.params
    const orgId = await getOrgIdFromVenue(venueId)

    if (!orgId) {
      return res.status(404).json({ success: false, error: 'not_found', message: 'No se encontró el negocio de esta sucursal' })
    }

    const storeVenue = await prisma.venue.findUnique({ where: { id: storeId }, select: { organizationId: true } })
    if (!storeVenue || storeVenue.organizationId !== orgId) {
      return res.status(403).json({ success: false, error: 'forbidden', message: 'Esta sucursal no pertenece al negocio' })
    }

    const { staffId, goal, goalType, period } = req.body
    const created = await salesGoalService.createSalesGoal(
      storeId,
      {
        staffId: staffId ?? null,
        goal: Number(goal),
        goalType,
        period,
      },
      { staffId: (req as any).authContext?.userId ?? null, organizationId: orgId },
    )
    res.status(201).json({ success: true, data: created })
  } catch (error) {
    next(error)
  }
})

/**
 * PATCH /dashboard/venues/:venueId/stores-analysis/store/:storeId/goals/:goalId
 * Updates an existing sales goal for a specific store
 */
router.patch(
  '/store/:storeId/goals/:goalId',
  whiteLabelAccess,
  soloSupervisorOMas,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const venueId = req.params.venueId || (req as any).authContext?.venueId
      const { storeId, goalId } = req.params
      const orgId = await getOrgIdFromVenue(venueId)

      if (!orgId) {
        return res.status(404).json({ success: false, error: 'not_found', message: 'No se encontró el negocio de esta sucursal' })
      }

      const storeVenue = await prisma.venue.findUnique({ where: { id: storeId }, select: { organizationId: true } })
      if (!storeVenue || storeVenue.organizationId !== orgId) {
        return res.status(403).json({ success: false, error: 'forbidden', message: 'Esta sucursal no pertenece al negocio' })
      }

      const { goal, goalType, period, active } = req.body
      const updated = await salesGoalService.updateSalesGoal(
        storeId,
        goalId,
        {
          ...(goal !== undefined && { goal: Number(goal) }),
          ...(goalType !== undefined && { goalType }),
          ...(period !== undefined && { period }),
          ...(active !== undefined && { active }),
        },
        { staffId: (req as any).authContext?.userId ?? null, organizationId: orgId },
      )
      res.json({ success: true, data: updated })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * DELETE /dashboard/venues/:venueId/stores-analysis/store/:storeId/goals/:goalId
 * Deletes a sales goal for a specific store
 */
router.delete(
  '/store/:storeId/goals/:goalId',
  whiteLabelAccess,
  soloSupervisorOMas,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const venueId = req.params.venueId || (req as any).authContext?.venueId
      const { storeId, goalId } = req.params
      const orgId = await getOrgIdFromVenue(venueId)

      if (!orgId) {
        return res.status(404).json({ success: false, error: 'not_found', message: 'No se encontró el negocio de esta sucursal' })
      }

      const storeVenue = await prisma.venue.findUnique({ where: { id: storeId }, select: { organizationId: true } })
      if (!storeVenue || storeVenue.organizationId !== orgId) {
        return res.status(403).json({ success: false, error: 'forbidden', message: 'Esta sucursal no pertenece al negocio' })
      }

      await salesGoalService.deleteSalesGoal(storeId, goalId, { staffId: (req as any).authContext?.userId ?? null, organizationId: orgId })
      res.json({ success: true, data: { message: 'Meta eliminada' } })
    } catch (error) {
      next(error)
    }
  },
)

// =============================================================================
// ORG-LEVEL GOAL ENDPOINTS
// Organization-level goal defaults that cascade to all venues in the org.
// Requires goals:org-manage permission (OWNER-only by default).
// =============================================================================

const orgGoalAccess = [authenticateTokenMiddleware, verifyAccess({ requireWhiteLabel: true, permission: 'goals:org-manage' })]
// Escribirlas, además, sólo la dueña de la organización: la dueña de UNA sucursal tiene `goals:org-manage` de fábrica
// y cambiaba las metas de todas (hz:f65dda20:D1).
const orgGoalWriteAccess = [...orgGoalAccess, soloElDuenoDeLaOrgCambia('ORG_GOALS')]

/**
 * GET /dashboard/venues/:venueId/stores-analysis/org-goals
 * Returns: All org-level sales goal configs for this venue's organization
 */
router.get('/org-goals', orgGoalAccess, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const venueId = req.params.venueId || (req as any).authContext?.venueId
    const goals = await goalResolutionService.getOrgGoals(venueId)
    res.json({ success: true, data: goals })
  } catch (error) {
    next(error)
  }
})

/**
 * POST /dashboard/venues/:venueId/stores-analysis/org-goals
 * Creates a new org-level sales goal
 */
router.post('/org-goals', orgGoalWriteAccess, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const venueId = req.params.venueId || (req as any).authContext?.venueId
    const { goal, goalType, period } = req.body
    const created = await goalResolutionService.createOrgGoal(venueId, {
      goal: Number(goal),
      goalType,
      period,
    })
    res.status(201).json({ success: true, data: created })
  } catch (error) {
    next(error)
  }
})

/**
 * PATCH /dashboard/venues/:venueId/stores-analysis/org-goals/:goalId
 * Updates an existing org-level sales goal
 */
router.patch('/org-goals/:goalId', orgGoalWriteAccess, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const venueId = req.params.venueId || (req as any).authContext?.venueId
    const { goalId } = req.params
    const { goal, goalType, period, active } = req.body
    const updated = await goalResolutionService.updateOrgGoal(venueId, goalId, {
      ...(goal !== undefined && { goal: Number(goal) }),
      ...(goalType !== undefined && { goalType }),
      ...(period !== undefined && { period }),
      ...(active !== undefined && { active }),
    })
    res.json({ success: true, data: updated })
  } catch (error) {
    next(error)
  }
})

/**
 * DELETE /dashboard/venues/:venueId/stores-analysis/org-goals/:goalId
 * Deletes an org-level sales goal
 */
router.delete('/org-goals/:goalId', orgGoalWriteAccess, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const venueId = req.params.venueId || (req as any).authContext?.venueId
    const { goalId } = req.params
    await goalResolutionService.deleteOrgGoal(venueId, goalId)
    res.json({ success: true, data: { message: 'Meta del negocio eliminada' } })
  } catch (error) {
    next(error)
  }
})

// =============================================================================
// ORG-LEVEL ATTENDANCE CONFIG ENDPOINTS
// Organization-level attendance defaults (check-in time, lateness, geofence).
// Requires OWNER+ role (permission-based check was being filtered by white-label feature gate).
// =============================================================================

const requireOwnerPlus = (req: Request, res: Response, next: NextFunction) => {
  const access = req.access
  if (!access || !['OWNER', 'SUPERADMIN'].includes(access.role)) {
    return res.status(403).json({ message: 'Se requiere acceso de propietario' })
  }
  next()
}

const orgAttendanceAccess = [authenticateTokenMiddleware, verifyAccess({ requireWhiteLabel: true }), requireOwnerPlus]
/** Leer lo de TODAS las sucursales: como en su puerta gemela `/organizations/:orgId/…`, la dueña del negocio y no la de una (hz:0817eb11:D2). */
const soloLaDuenaDelNegocioLee = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { authContext } = req as any
    const orgId = await getOrgIdFromVenue(req.params.venueId || authContext?.venueId)
    if (orgId && !(await puedeLeerLoDeTodaLaOrg(authContext, orgId))) {
      return res.status(403).json({ message: 'Sólo el Propietario del negocio puede ver esta información.' })
    }
    next()
  } catch (error) {
    next(error)
  }
}
const orgAttendanceReadAccess = [...orgAttendanceAccess, soloLaDuenaDelNegocioLee]
// 🔴 Escribir la config de checador/terminales de la org (aplica a TODAS sus sucursales): además, sólo el dueño de la ORG.
const orgAttendanceWriteAccess = [...orgAttendanceAccess, soloElDuenoDeLaOrgCambia('ORG_ATTENDANCE_CONFIG')]

/**
 * GET /dashboard/venues/:venueId/stores-analysis/org-attendance-config
 * Returns: Org-level attendance config (or null if not set)
 */
router.get('/org-attendance-config', orgAttendanceReadAccess, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const venueId = req.params.venueId || (req as any).authContext?.venueId
    const orgId = await getOrgIdFromVenue(venueId)

    if (!orgId) {
      return res.status(404).json({ success: false, error: 'not_found', message: 'No se encontró el negocio de esta sucursal' })
    }

    const config = await organizationDashboardService.getOrgAttendanceConfig(orgId)
    res.json({ success: true, data: config })
  } catch (error) {
    next(error)
  }
})

/**
 * PUT /dashboard/venues/:venueId/stores-analysis/org-attendance-config
 * Creates or updates org-level attendance config
 */
router.put('/org-attendance-config', orgAttendanceWriteAccess, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const venueId = req.params.venueId || (req as any).authContext?.venueId
    const orgId = await getOrgIdFromVenue(venueId)

    if (!orgId) {
      return res.status(404).json({ success: false, error: 'not_found', message: 'No se encontró el negocio de esta sucursal' })
    }

    const {
      expectedCheckInTime,
      latenessThresholdMinutes,
      geofenceRadiusMeters,
      attendanceTracking,
      requireFacadePhoto,
      requireDepositPhoto,
      enableCashPayments,
      enableCardPayments,
      enableBarcodeScanner,
      trackPromoterLocation,
      promoterLocationStartHour,
      promoterLocationEndHour,
      registrarComida,
    } = req.body
    const datos = {
      ...(expectedCheckInTime !== undefined && { expectedCheckInTime }),
      ...(latenessThresholdMinutes !== undefined && { latenessThresholdMinutes: Number(latenessThresholdMinutes) }),
      ...(geofenceRadiusMeters !== undefined && { geofenceRadiusMeters: Number(geofenceRadiusMeters) }),
      ...(attendanceTracking !== undefined && { attendanceTracking: Boolean(attendanceTracking) }),
      ...(requireFacadePhoto !== undefined && { requireFacadePhoto: Boolean(requireFacadePhoto) }),
      ...(requireDepositPhoto !== undefined && { requireDepositPhoto: Boolean(requireDepositPhoto) }),
      ...(enableCashPayments !== undefined && { enableCashPayments: Boolean(enableCashPayments) }),
      ...(enableCardPayments !== undefined && { enableCardPayments: Boolean(enableCardPayments) }),
      ...(enableBarcodeScanner !== undefined && { enableBarcodeScanner: Boolean(enableBarcodeScanner) }),
      ...(trackPromoterLocation !== undefined && { trackPromoterLocation: Boolean(trackPromoterLocation) }),
      ...(promoterLocationStartHour !== undefined && { promoterLocationStartHour: Number(promoterLocationStartHour) }),
      ...(promoterLocationEndHour !== undefined && { promoterLocationEndHour: Number(promoterLocationEndHour) }),
      ...(registrarComida !== undefined && { registrarComida: Boolean(registrarComida) }),
    }
    const config = await organizationDashboardService.upsertOrgAttendanceConfig(orgId, datos, (req as any).authContext?.userId, venueId)
    res.json({ success: true, data: config })
  } catch (error) {
    next(error)
  }
})

/**
 * DELETE /dashboard/venues/:venueId/stores-analysis/org-attendance-config
 * Deletes org-level attendance config (venues fall back to hardcoded defaults)
 */
router.delete('/org-attendance-config', orgAttendanceWriteAccess, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const venueId = req.params.venueId || (req as any).authContext?.venueId
    const orgId = await getOrgIdFromVenue(venueId)

    if (!orgId) {
      return res.status(404).json({ success: false, error: 'not_found', message: 'No se encontró el negocio de esta sucursal' })
    }

    await organizationDashboardService.deleteOrgAttendanceConfig(orgId, (req as any).authContext?.userId, venueId)
    res.json({ success: true, data: { message: 'Configuración de asistencia del negocio eliminada' } })
  } catch (error) {
    next(error)
  }
})

// =============================================================================
// ORG-LEVEL TPV DEFAULTS ENDPOINTS
// Full TpvSettings JSON for org-level terminal configuration.
// Uses same middleware as attendance config (requireWhiteLabel + attendance:org-manage).
// =============================================================================

/**
 * GET /dashboard/venues/:venueId/stores-analysis/org-tpv-defaults
 * Returns: Full TpvSettings JSON for the org (or null if not set)
 */
router.get('/org-tpv-defaults', orgAttendanceReadAccess, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const venueId = req.params.venueId || (req as any).authContext?.venueId
    const orgId = await getOrgIdFromVenue(venueId)

    if (!orgId) {
      return res.status(404).json({ success: false, error: 'not_found', message: 'No se encontró el negocio de esta sucursal' })
    }

    const settings = await organizationDashboardService.getOrgTpvDefaults(orgId)
    res.json({ success: true, data: settings })
  } catch (error) {
    next(error)
  }
})

/**
 * PUT /dashboard/venues/:venueId/stores-analysis/org-tpv-defaults
 * Saves full TpvSettings JSON and pushes to ALL terminals in the org.
 * kioskDefaultMerchantId is preserved per-terminal.
 * 🔴 Sólo el dueño de la ORGANIZACIÓN (o un superadmin de verdad): toca las terminales de todas las tiendas.
 */
const orgTpvDefaultsWriteAccess = [...orgAttendanceAccess, soloElDuenoDeLaOrgCambia('ORG_TPV_DEFAULTS')]
// F0-B (ronda final, I1): el tope de 6 propinas del POS, DESPUÉS del acceso — esto se reparte a todas las terminales.
router.put(
  '/org-tpv-defaults',
  orgTpvDefaultsWriteAccess,
  validateRequest(updateOrgTpvDefaultsSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const venueId = req.params.venueId || (req as any).authContext?.venueId
      const orgId = await getOrgIdFromVenue(venueId)

      if (!orgId) {
        return res.status(404).json({ success: false, error: 'not_found', message: 'No se encontró el negocio de esta sucursal' })
      }

      const { settings } = req.body
      if (!settings || typeof settings !== 'object') {
        return res.status(400).json({ success: false, error: 'bad_request', message: 'settings object is required' })
      }

      const result = await organizationDashboardService.upsertOrgTpvDefaults(orgId, settings, (req as any).authContext?.userId, venueId)
      res.json({ success: true, data: result })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * GET /dashboard/venues/:venueId/stores-analysis/org-tpv-defaults/stats
 * Returns: Terminal counts per venue in the org
 */
router.get('/org-tpv-defaults/stats', orgAttendanceReadAccess, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const venueId = req.params.venueId || (req as any).authContext?.venueId
    const orgId = await getOrgIdFromVenue(venueId)

    if (!orgId) {
      return res.status(404).json({ success: false, error: 'not_found', message: 'No se encontró el negocio de esta sucursal' })
    }

    const stats = await organizationDashboardService.getOrgTpvStats(orgId)
    res.json({ success: true, data: stats })
  } catch (error) {
    next(error)
  }
})

// =============================================================================
// HEATMAP ENDPOINTS
// Attendance and sales heatmaps for supervisor view (staff × day matrix)
// =============================================================================

/**
 * GET /dashboard/venues/:venueId/stores-analysis/attendance-heatmap
 * Returns: Staff × day matrix with present/late/absent status
 * Query: startDate (required), endDate (required), filterVenueId (optional)
 */
router.get('/attendance-heatmap', lecturaDeLaCadena, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const venueId = req.params.venueId || (req as any).authContext?.venueId
    const orgId = await getOrgIdFromVenue(venueId)

    if (!orgId) {
      return res.status(404).json({ success: false, error: 'not_found', message: 'No se encontró el negocio de esta sucursal' })
    }

    const { startDate, endDate, filterVenueId } = req.query
    if (!startDate || !endDate) {
      return res.status(400).json({ success: false, error: 'missing_params', message: 'startDate and endDate are required' })
    }

    // SUPERADMIN bypass: req.access is undefined for SUPERADMIN
    const role = (req as any).access?.role ?? 'SUPERADMIN'
    const staffId = (req as any).authContext?.staffId || (req as any).authContext?.userId

    const data = await organizationDashboardService.getAttendanceHeatmap(
      orgId,
      startDate as string,
      endDate as string,
      role,
      staffId,
      filterVenueId as string | undefined,
    )

    res.json({ success: true, data })
  } catch (error) {
    next(error)
  }
})

/**
 * GET /dashboard/venues/:venueId/stores-analysis/sales-heatmap
 * Returns: Staff × day matrix with sales count and amount
 * Query: startDate (required), endDate (required), filterVenueId (optional)
 */
router.get('/sales-heatmap', lecturaDeLaCadena, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const venueId = req.params.venueId || (req as any).authContext?.venueId
    const orgId = await getOrgIdFromVenue(venueId)

    if (!orgId) {
      return res.status(404).json({ success: false, error: 'not_found', message: 'No se encontró el negocio de esta sucursal' })
    }

    const { startDate, endDate, filterVenueId } = req.query
    if (!startDate || !endDate) {
      return res.status(400).json({ success: false, error: 'missing_params', message: 'startDate and endDate are required' })
    }

    const role = (req as any).access?.role ?? 'SUPERADMIN'
    const staffId = (req as any).authContext?.staffId || (req as any).authContext?.userId

    const data = await organizationDashboardService.getSalesHeatmap(
      orgId,
      startDate as string,
      endDate as string,
      role,
      staffId,
      filterVenueId as string | undefined,
    )

    res.json({ success: true, data })
  } catch (error) {
    next(error)
  }
})

export default router
