/**
 * Organization Dashboard Routes
 * Provides organization-level aggregate metrics and vision global
 * for the PlayTelecom/White-Label dashboard.
 */
import { Router, Request, Response, NextFunction } from 'express'
import { StaffRole } from '@prisma/client'
import { esSuperadminDeLaSesion, esSuperadminReal } from '@/services/access/rolVigente'
import { esDuenoDeEstaOrganizacionOSuperadmin, esSesionDelPanel } from '@/services/access/duenoDeEstaOrganizacion'
import { esDuenoDeLaOrganizacion } from '@/services/staffOrganization.service'
import { esSupervisorOMasDeLaOrganizacion, MENSAJE_SE_REQUIERE_SUPERVISOR } from '@/services/access/supervisorDeLaOrganizacion'
import { z } from 'zod'
import { authenticateTokenMiddleware } from '../../middlewares/authenticateToken.middleware'
import { validateRequest } from '../../middlewares/validation'
import { checkPermission } from '../../middlewares/checkPermission.middleware'
import { soloElDuenoDeLaOrgEnComandosCriticos } from '../../middlewares/soloElDuenoBorraDeFabrica.middleware'
import { soloElDuenoDeLaOrgCambia } from '../../middlewares/soloElDuenoDeLaOrgCambiaAjustesDeLaOrg.middleware'
import { requireSerializedInventoryOrg } from '../../middlewares/requireSerializedInventory.middleware'
import {
  soloQuienPuedeAsignarComerciosAlCrear,
  soloQuienPuedeCambiarComerciosDeLaTerminal,
} from '../../middlewares/comerciosDeLaTerminalEnLaOrg.middleware'
import * as manualSaleController from '../../controllers/dashboard/manualSale.controller'
import { bulkManualSalesSchema } from '../../schemas/dashboard/manualSale.schema'
import { organizationDashboardService } from '../../services/organization-dashboard/organizationDashboard.service'
import * as orgTerminalsService from '../../services/organization-dashboard/orgTerminals.service'
import * as orgVenueAccessService from '../../services/organization-dashboard/orgVenueAccess.service'
import { grantVenueAccessSchema, listCandidatesSchema } from '../superadmin/venue-access.schemas'
import * as orgMessagesService from '../../services/organization-dashboard/orgMessages.service'
import { nombreDeQuienManda } from '../../services/tpv/tpv-message.service'
import * as activityLogService from '../../services/dashboard/activity-log.service'
import { orgActivityLogQuerySchema } from '../../schemas/dashboard/activityLog.schema'
import { getOrgTerminalLocations } from '../../services/promoters/terminalLocation.service'
import {
  GetOrgTerminalSchema,
  CreateOrgTerminalSchema,
  UpdateOrgTerminalSchema,
  DeleteOrgTerminalSchema,
  GenerateActivationCodeSchema,
  RemoteActivateSchema,
  SendOrgCommandSchema,
  BulkCommandSchema,
  AssignMerchantsSchema,
  GetOrgMerchantAccountsSchema,
  orgMigratePreflightSchema,
  orgMigrateExecuteSchema,
  orgMigrateStatusSchema,
  orgMigrateCancelSchema,
  orgMigrateDiscardSchema,
} from '../../schemas/dashboard/orgTerminals.schema'
import prisma from '../../utils/prismaClient'
import celularesDeCampoRouter from './celularesDeCampo.routes'
import { duplicateVenueSchema, venueDuplicationOptionsSchema } from '../../schemas/dashboard/venueDuplication.schema'
import * as venueDuplicationService from '../../services/organization-dashboard/venueDuplication.service'
import { duenaOConSucursalActiva } from '@/services/access/duenaOConSucursalActiva'
import { ipDelCliente } from '@/utils/clientIp'

const router = Router()

/**
 * Middleware to verify user has access to the organization: la de su sesión o, desde su propio panel, otra de la que
 * es DUEÑO (el dueño de dos negocios no tiene que cambiar de sucursal para ver el segundo).
 */
export async function checkOrgAccess(req: Request, res: Response, next: NextFunction) {
  try {
    const authContext = (req as any).authContext
    const { orgId, role, userId, isImpersonating, realUserId, impersonation } = authContext
    const requestedOrgId = req.params.orgId

    // SUPERADMIN has access to all organizations — si LO ES de verdad (H1, Codex): el token sólo
    // dice qué sesión es; un exsuperadmin con token vigente no entra.
    if (role === 'SUPERADMIN' && (await esSuperadminReal(userId))) {
      return next()
    }

    // Impersonación de ROL (Codex G1): el `userId` sigue siendo el del superadmin y el rol es el
    // impersonado, así que no tiene membresía propia. Vale sólo en la organización del token y sólo
    // si quien actúa sigue siendo superadmin de verdad.
    if (isImpersonating && impersonation?.mode === 'role' && orgId === requestedOrgId && (await esSuperadminReal(realUserId ?? userId))) {
      return next()
    }

    // User must belong to the organization they're querying — y la membresía debe SEGUIR activa
    // en la base, no sólo haberlo estado cuando se emitió el token. Cuenta la fila de organización o,
    // para el personal que sólo tiene sucursal (Codex G1), una sucursal ACTIVA de esta organización.
    const membresia =
      orgId === requestedOrgId
        ? ((await prisma.staffOrganization.findFirst({
            where: { staffId: userId, organizationId: requestedOrgId, isActive: true, staff: { active: true } },
            select: { id: true },
          })) ??
          (await prisma.staffVenue.findFirst({
            where: { staffId: userId, active: true, staff: { active: true }, venue: { organizationId: requestedOrgId } },
            select: { id: true },
          })))
        : null
    if (!membresia) {
      if (esSesionDelPanel(authContext)) {
        // `esDuenoDeLaOrganizacion` no mira si la PERSONA sigue activa: se pide aquí, como en las dos consultas de arriba.
        const persona = await prisma.staff.findUnique({ where: { id: userId }, select: { active: true } })
        if (persona?.active && (await esDuenoDeLaOrganizacion(userId, requestedOrgId))) return next()
      }
      return res.status(403).json({
        success: false,
        error: 'access_denied',
        message: 'You do not have access to this organization',
      })
    }

    next()
  } catch (error) {
    next(error)
  }
}

/**
 * Middleware to verify the requester is an OWNER of the organization.
 *
 * MUST be placed AFTER `checkOrgAccess` — that middleware proves org membership,
 * this one tightens it to OWNER for money-critical / destructive operations
 * (e.g. terminal migration, which factory-resets a payment terminal).
 *
 * SUPERADMIN bypasses (same as `checkOrgAccess`). For everyone else we require
 * an explicit, active OWNER row in `StaffOrganization` for this exact org — the
 * org-level `OrgRole`, not a venue role. This is the authoritative OWNER check;
 * the service-layer venue-in-org validators are the defense-in-depth behind it.
 */
export async function requireOrgOwner(req: Request, res: Response, next: NextFunction) {
  try {
    // La regla vive en `esDuenoDeEstaOrganizacionOSuperadmin` (superadmin de verdad, o fila ACTIVA de
    // dueño de ESTA org de una persona activa): la comparte con los comandos críticos de la terminal.
    if (!(await esDuenoDeEstaOrganizacionOSuperadmin((req as any).authContext, req.params.orgId))) {
      return res.status(403).json({
        success: false,
        error: 'owner_required',
        message: 'Solo el propietario del negocio puede modificar esta configuración.',
      })
    }

    next()
  } catch (error) {
    next(error)
  }
}

/**
 * Middleware: require a SUPERVISOR-or-above role for the target organization.
 * Used for fleet-affecting terminal operations (create / edit / activate a terminal,
 * single and bulk commands, org-wide broadcast/message) and for org-level writes (goals,
 * zones, time-entry validation). `checkOrgAccess` alone only proves membership, which would
 * let a floor employee (cashier/waiter/promoter) provision terminals, message the whole
 * fleet or approve attendance.
 *
 * "Supervisor or above" = holds StaffRole MANAGER/ADMIN/OWNER/SUPERADMIN in ANY
 * venue of the org (supervisors are venue-level MANAGER but org-level MEMBER, so an
 * OrgRole-only check would wrongly block them), OR is an org-level OWNER/ADMIN.
 * SUPERADMIN bypasses. Floor staff (WAITER, CASHIER, HOST, VIEWER) are blocked.
 * The rule lives in `services/access/supervisorDeLaOrganizacion.ts`, shared with the venue-side
 * white-label routes (`storesAnalysis`).
 */
async function requireOrgManager(req: Request, res: Response, next: NextFunction) {
  try {
    if (!(await esSupervisorOMasDeLaOrganizacion((req as any).authContext, req.params.orgId))) {
      return res.status(403).json({ success: false, error: 'insufficient_role', message: MENSAJE_SE_REQUIERE_SUPERVISOR })
    }

    next()
  } catch (error) {
    next(error)
  }
}

/**
 * ¿Puede esta sesión leer lo de TODA la organización? (bitácora: hz:7dcf398f:D1; ventas, cierre, comercios, terminales…:
 * hz:b18b3ed3:D1). Con `checkOrgAccess` solo, una cajera de UNA sucursal leía por la API lo de TODAS las sucursales.
 *
 * - «Ver como»: cuenta lo que vería la persona o el puesto simulado, nunca quién opera, y sólo si quien opera sigue
 *   siendo superadmin en la base (modo persona: esa persona es dueña; modo puesto: el puesto es OWNER en la org del token).
 * - Fuera de «Ver como», sólo desde el propio panel: una sesión de aparato abierta por PIN (TPV, POS) o la de la ayuda
 *   por WhatsApp es de UNA sucursal (`esSesionDelPanel`), aunque la cuenta tenga otro puesto en otro lado. Y ahí:
 *   - superadmin de verdad (en la base, aunque su token diga otro puesto);
 *   - el dueño, con la regla con la que ya hereda OWNER en cada sucursal de su organización (`esDuenoDeLaOrganizacion`:
 *     fila OWNER de la org, o la cuenta vieja que es miembro y OWNER de una sucursal suya), así que no le abre nada que
 *     no viera sucursal por sucursal.
 *
 * Es quien abre esas pantallas en el DASHBOARD (`OwnerProtectedRoute`). A propósito más amplia que `requireOrgOwner`:
 * ésa deja fuera a la cuenta vieja, que hoy sí las usa. Las de «Auditoría de promotores» las abre también el gerente:
 * llevan `requireOrgManager` y el módulo, porque sin él el gerente de UNA sucursal leería las demás. Una GET nueva lleva
 * su puerta: lo vigila `lecturasDeLaOrganizacion.routes.test.ts`.
 */
async function puedeLeerLoDeTodaLaOrg(sesion: any, orgId: string): Promise<boolean> {
  if (!sesion?.userId || !orgId) return false
  if (sesion.isImpersonating) {
    if (!(await esSuperadminReal(sesion.realUserId ?? sesion.userId))) return false
    if (sesion.impersonation?.mode === 'role') return sesion.role === 'OWNER' && sesion.orgId === orgId
    return esDuenoDeLaOrganizacion(sesion.userId, orgId)
  }
  if (!esSesionDelPanel(sesion)) return false
  if (await esSuperadminReal(sesion.userId)) return true
  return esDuenoDeLaOrganizacion(sesion.userId, orgId)
}

async function requireDuenoDeLaOrganizacion(req: Request, res: Response, next: NextFunction) {
  try {
    if (await puedeLeerLoDeTodaLaOrg((req as any).authContext, req.params.orgId)) return next()
    return res.status(403).json({
      success: false,
      error: 'owner_required',
      message: 'Sólo el dueño del negocio puede ver esta información.',
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Middleware: require an ADMIN-or-above role for the target organization — a
 * STRICTER floor than requireOrgManager (which also allows supervisors/MANAGER).
 * Used for the most destructive fleet op: DELETING a payment terminal. Supervisors
 * may message / command / create terminals, but only admins/owners may delete one.
 *
 * "Admin or above" = holds StaffRole ADMIN/OWNER/SUPERADMIN in ANY venue of the
 * org, OR is an org-level OWNER/ADMIN. SUPERADMIN bypasses. MANAGER (supervisor)
 * and floor staff are blocked.
 */
async function requireOrgAdmin(req: Request, res: Response, next: NextFunction) {
  try {
    const authContext = (req as any).authContext
    const orgId = req.params.orgId

    if (await esSuperadminDeLaSesion(authContext)) return next()

    const [venueRole, orgRole] = await Promise.all([
      prisma.staffVenue.findFirst({
        where: {
          staffId: authContext?.userId,
          active: true,
          venue: { organizationId: orgId },
          role: { in: ['SUPERADMIN', 'OWNER', 'ADMIN'] },
        },
        select: { id: true },
      }),
      prisma.staffOrganization.findFirst({
        where: {
          staffId: authContext?.userId,
          organizationId: orgId,
          isActive: true,
          role: { in: ['OWNER', 'ADMIN'] },
          ...duenaOConSucursalActiva(orgId),
        },
        select: { id: true },
      }),
    ])

    if (!venueRole && !orgRole) {
      return res.status(403).json({ success: false, error: 'admin_required', message: 'Se requiere rol de administrador o superior' })
    }

    next()
  } catch (error) {
    next(error)
  }
}

// ==========================================
// MANUAL SALES — "Subir ventas fuera de TPV" (org OWNER-only)
// ==========================================
//
// Bulk upload of SIM sales made outside the TPV (PlayTelecom / Walmart). Two
// endpoints: a dry PREVIEW (classifies rows, writes nothing) and APPLY (creates
// one already-approved sale per row). Both are org-scoped and OWNER-gated; the
// controller additionally gates on the SERIALIZED_INVENTORY module for the org.
//
// Declared BEFORE any '/:orgId/<literal>/:secondParam' route below so the literal
// "manual-sales" segment can never be swallowed by a '/:orgId/:something' pattern
// (there is none today, but this keeps the ordering invariant explicit).
//
// `bulkManualSalesSchema` (Task 2) validates the row array directly (it is a bare
// z.object), so it is wrapped as { body: … } here to match validateRequest's
// body/query/params contract.

router.post(
  '/:orgId/manual-sales/preview',
  authenticateTokenMiddleware,
  requireOrgOwner,
  checkPermission('manual-sales:create'),
  validateRequest(z.object({ body: bulkManualSalesSchema })),
  manualSaleController.preview,
)

router.post(
  '/:orgId/manual-sales',
  authenticateTokenMiddleware,
  requireOrgOwner,
  checkPermission('manual-sales:create'),
  validateRequest(z.object({ body: bulkManualSalesSchema })),
  manualSaleController.apply,
)

/**
 * GET /dashboard/organizations/:orgId/vision-global
 * Returns: Aggregate KPIs across all venues in the organization
 */
router.get(
  '/:orgId/vision-global',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireDuenoDeLaOrganizacion,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId } = req.params

      const summary = await organizationDashboardService.getVisionGlobalSummary(orgId)

      res.json({
        success: true,
        data: summary,
      })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * GET /dashboard/organizations/:orgId/store-performance
 * Returns: Store performance ranking
 * Query: limit (default 10)
 */
router.get(
  '/:orgId/store-performance',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireDuenoDeLaOrganizacion,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId } = req.params
      const { limit = '10' } = req.query

      const performance = await organizationDashboardService.getStorePerformance(orgId, parseInt(limit as string, 10))

      res.json({
        success: true,
        data: {
          stores: performance,
        },
      })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * GET /dashboard/organizations/:orgId/anomalies
 * Returns: Cross-store operational anomalies
 */
router.get(
  '/:orgId/anomalies',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireDuenoDeLaOrganizacion,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId } = req.params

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
  },
)

/**
 * GET /dashboard/organizations/:orgId/managers
 * Returns: List of managers in the organization
 */
router.get(
  '/:orgId/managers',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireDuenoDeLaOrganizacion,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId } = req.params

      const managers = await organizationDashboardService.getOrgManagers(orgId)

      res.json({
        success: true,
        data: {
          managers,
        },
      })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * GET /dashboard/organizations/:orgId/managers/:managerId
 * Returns: Manager dashboard with assigned stores and metrics
 */
router.get(
  '/:orgId/managers/:managerId',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireDuenoDeLaOrganizacion,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId, managerId } = req.params

      const dashboard = await organizationDashboardService.getManagerDashboard(orgId, managerId)

      if (!dashboard) {
        return res.status(404).json({
          success: false,
          error: 'not_found',
          message: 'Manager not found in this organization',
        })
      }

      res.json({
        success: true,
        data: dashboard,
      })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * GET /dashboard/organizations/:orgId/staff/online
 * Returns: Online staff count and details (staff with active TimeEntry)
 */
router.get(
  '/:orgId/staff/online',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireDuenoDeLaOrganizacion,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId } = req.params

      const onlineStaff = await organizationDashboardService.getOnlineStaff(orgId)

      res.json({
        success: true,
        data: onlineStaff,
      })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * GET /dashboard/organizations/:orgId/activity-feed
 * Returns: Real-time activity feed (sales, check-ins, alerts)
 * Query: limit (default 50)
 */
router.get(
  '/:orgId/activity-feed',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireDuenoDeLaOrganizacion,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId } = req.params
      const { limit = '50' } = req.query

      const activityFeed = await organizationDashboardService.getActivityFeed(orgId, parseInt(limit as string, 10))

      res.json({
        success: true,
        data: activityFeed,
      })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * GET /dashboard/organizations/:orgId/stock-summary
 * Returns: Organization-wide stock summary
 */
router.get(
  '/:orgId/stock-summary',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireDuenoDeLaOrganizacion,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId } = req.params

      const stockSummary = await organizationDashboardService.getOrgStockSummary(orgId)

      res.json({
        success: true,
        data: stockSummary,
      })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * GET /dashboard/organizations/:orgId/charts/revenue-vs-target
 * Returns: Revenue vs target chart data for current week
 */
router.get(
  '/:orgId/charts/revenue-vs-target',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireDuenoDeLaOrganizacion,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId } = req.params
      const venueId = typeof req.query.venueId === 'string' ? req.query.venueId : undefined
      const chartData = await organizationDashboardService.getRevenueVsTarget(orgId, venueId)

      res.json({
        success: true,
        data: chartData,
      })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * GET /dashboard/organizations/:orgId/charts/volume-vs-target
 * Returns: Volume vs target chart data for current week
 */
router.get(
  '/:orgId/charts/volume-vs-target',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireDuenoDeLaOrganizacion,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId } = req.params
      const venueId = typeof req.query.venueId === 'string' ? req.query.venueId : undefined
      const chartData = await organizationDashboardService.getVolumeVsTarget(orgId, venueId)

      res.json({
        success: true,
        data: chartData,
      })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * GET /dashboard/organizations/:orgId/insights/top-promoter
 * Returns: Top promoter by sales count today
 */
router.get(
  '/:orgId/insights/top-promoter',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireDuenoDeLaOrganizacion,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId } = req.params

      const topPromoter = await organizationDashboardService.getTopPromoter(orgId)

      res.json({
        success: true,
        data: topPromoter,
      })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * GET /dashboard/organizations/:orgId/insights/worst-attendance
 * Returns: Store with worst attendance (lowest percentage of active staff)
 */
router.get(
  '/:orgId/insights/worst-attendance',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireDuenoDeLaOrganizacion,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId } = req.params

      const worstAttendance = await organizationDashboardService.getWorstAttendance(orgId)

      res.json({
        success: true,
        data: worstAttendance,
      })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * PUT /dashboard/organizations/:orgId/goals
 * Update or create goals for a specific period
 * Body: { period, periodDate, salesTarget, volumeTarget }
 *
 * 🔴 Sólo el dueño de la organización (hz:f65dda20:D1, Codex r2 #1): son las metas de «Ingresos vs Meta» de TODA la org.
 * Antes bastaba un supervisor de UNA sucursal (y antes de eso, cualquier miembro). Ningún cliente la llama hoy.
 * Fijado en tests/unit/routes/organizationDashboard.orgWrites.routes.test.ts.
 */
router.put(
  '/:orgId/goals',
  authenticateTokenMiddleware,
  checkOrgAccess,
  soloElDuenoDeLaOrgCambia('ORG_GOALS'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId } = req.params
      const { period, periodDate, salesTarget, volumeTarget } = req.body

      if (!period || !periodDate || !salesTarget || !volumeTarget) {
        return res.status(400).json({
          success: false,
          error: 'missing_fields',
          message: 'period, periodDate, salesTarget, and volumeTarget are required',
        })
      }

      const goal = await organizationDashboardService.updateOrganizationGoal(
        orgId,
        period,
        new Date(periodDate),
        salesTarget,
        volumeTarget,
        (req as any).authContext?.userId,
      )

      res.json({
        success: true,
        data: goal,
      })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * GET /dashboard/organizations/:orgId/staff/attendance
 * Returns: Staff attendance with TimeEntry data for audit
 * Query: date (ISO date), venueId (optional), status (optional: ACTIVE/INACTIVE)
 */
router.get(
  '/:orgId/staff/attendance',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireOrgManager,
  requireSerializedInventoryOrg,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId } = req.params
      const { date, venueId, status, startDate, endDate } = req.query

      const attendance = await organizationDashboardService.getStaffAttendance(
        orgId,
        date as string | undefined,
        venueId as string | undefined,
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
  },
)

/**
 * GET /dashboard/organizations/:orgId/staff/:staffId/sales-trend
 * Returns: Sales trend for staff member (last 7 days)
 */
router.get(
  '/:orgId/staff/:staffId/sales-trend',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireOrgManager,
  requireSerializedInventoryOrg,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId, staffId } = req.params

      const salesTrend = await organizationDashboardService.getStaffSalesTrend(orgId, staffId)

      res.json({
        success: true,
        data: salesTrend,
      })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * GET /dashboard/organizations/:orgId/staff/:staffId/sales-mix
 * Returns: Sales mix by category for staff member
 */
router.get(
  '/:orgId/staff/:staffId/sales-mix',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireOrgManager,
  requireSerializedInventoryOrg,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId, staffId } = req.params

      const salesMix = await organizationDashboardService.getStaffSalesMix(orgId, staffId)

      res.json({
        success: true,
        data: salesMix,
      })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * GET /dashboard/organizations/:orgId/staff/:staffId/attendance-calendar
 * Returns: Attendance calendar for current month
 */
router.get(
  '/:orgId/staff/:staffId/attendance-calendar',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireOrgManager,
  requireSerializedInventoryOrg,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId, staffId } = req.params

      const calendar = await organizationDashboardService.getStaffAttendanceCalendar(orgId, staffId)

      res.json({
        success: true,
        data: calendar,
      })
    } catch (error) {
      next(error)
    }
  },
)

// ==========================================
// TIME ENTRY VALIDATION (Manager approve/reject)
// ==========================================

/**
 * PATCH /dashboard/organizations/:orgId/time-entries/:timeEntryId/validate
 * Body: { status: 'APPROVED' | 'REJECTED', note?: string }
 *
 * 🔴 Supervisor o más. Antes bastaba ser miembro de la org: un cajero o un promotor aprobaba o rechazaba
 * checadas de toda la org, las suyas incluidas (asistencia → nómina). Fijado en
 * tests/unit/routes/organizationDashboard.orgWrites.routes.test.ts.
 */
router.patch(
  '/:orgId/time-entries/:timeEntryId/validate',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireOrgManager,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId, timeEntryId } = req.params
      const { status, note } = req.body
      const { userId } = (req as any).authContext

      if (!status || !['APPROVED', 'REJECTED'].includes(status)) {
        return res.status(400).json({
          success: false,
          error: 'invalid_status',
          message: 'status must be APPROVED or REJECTED',
        })
      }

      const updated = await organizationDashboardService.validateTimeEntry(timeEntryId, orgId, userId, status, note)

      res.json({
        success: true,
        data: updated,
      })
    } catch (error) {
      next(error)
    }
  },
)

// ==========================================
// ZONES CRUD (Geographic grouping of venues)
// ==========================================

/**
 * GET /dashboard/organizations/:orgId/zones
 */
router.get(
  '/:orgId/zones',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireDuenoDeLaOrganizacion,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId } = req.params
      const zones = await organizationDashboardService.getZones(orgId)
      res.json({ success: true, data: { zones } })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * POST /dashboard/organizations/:orgId/zones
 * Body: { name: string, slug: string }
 *
 * 🔴 Crear, renombrar y borrar zonas: supervisor o más (antes bastaba ser miembro de la org). Leerlas
 * sigue abierto a los miembros. Fijado en tests/unit/routes/organizationDashboard.orgWrites.routes.test.ts.
 */
router.post(
  '/:orgId/zones',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireOrgManager,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId } = req.params
      const { name, slug } = req.body

      if (!name || !slug) {
        return res.status(400).json({ success: false, error: 'missing_fields', message: 'name and slug are required' })
      }

      const zone = await organizationDashboardService.createZone(orgId, name, slug, (req as any).authContext?.userId)
      res.status(201).json({ success: true, data: zone })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * PUT /dashboard/organizations/:orgId/zones/:zoneId
 * Body: { name?: string, slug?: string }
 */
router.put(
  '/:orgId/zones/:zoneId',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireOrgManager,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId, zoneId } = req.params
      const { name, slug } = req.body

      const zone = await organizationDashboardService.updateZone(orgId, zoneId, { name, slug }, (req as any).authContext?.userId)
      res.json({ success: true, data: zone })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * DELETE /dashboard/organizations/:orgId/zones/:zoneId
 */
router.delete(
  '/:orgId/zones/:zoneId',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireOrgManager,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId, zoneId } = req.params
      await organizationDashboardService.deleteZone(orgId, zoneId, (req as any).authContext?.userId)
      res.json({ success: true })
    } catch (error) {
      next(error)
    }
  },
)

// ==========================================
// TERMINALS (Read-Only Fleet View)
// ==========================================

/**
 * GET /dashboard/organizations/:orgId/terminals
 * Returns: All terminals across org venues with filters, sort, and pagination.
 *
 * Query:
 *   page, pageSize
 *   venueId    comma-separated list of venue ids
 *   status     comma-separated list of TerminalStatus values
 *   type       comma-separated list of TerminalType values
 *   versionStatus  comma-separated list of: upToDate | outdated | unknown
 *   search     case-insensitive contains on name, serial, brand, model, venue.name
 *   sortBy     one of: name | lastHeartbeat | status | type | brand | createdAt | latestHealthScore | venue.name
 *   sortOrder  asc | desc
 */
const SORT_BY_WHITELIST = new Set(['name', 'lastHeartbeat', 'status', 'type', 'brand', 'createdAt', 'latestHealthScore', 'venue.name'])

function parseListParam(value: unknown): string[] | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined
  const items = value
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
  return items.length > 0 ? items : undefined
}

router.get(
  '/:orgId/terminals',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireDuenoDeLaOrganizacion,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId } = req.params
      const { page, pageSize, venueId, status, type, versionStatus, search, sortBy, sortOrder } = req.query

      const sortByValue = typeof sortBy === 'string' && SORT_BY_WHITELIST.has(sortBy) ? sortBy : undefined
      const sortOrderValue = sortOrder === 'asc' || sortOrder === 'desc' ? sortOrder : undefined

      const result = await organizationDashboardService.getOrgTerminals(orgId, {
        page: page ? parseInt(page as string, 10) : undefined,
        pageSize: pageSize ? parseInt(pageSize as string, 10) : undefined,
        venueIds: parseListParam(venueId),
        statuses: parseListParam(status),
        types: parseListParam(type),
        versionStatuses: parseListParam(versionStatus),
        search: typeof search === 'string' ? search : undefined,
        sortBy: sortByValue,
        sortOrder: sortOrderValue,
      })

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
 * GET /dashboard/organizations/:orgId/terminals-locations
 * Returns: Latest known position per terminal across ALL venues in the
 * organization. Org OWNER-only — a fleet-wide location view is sensitive
 * (physical whereabouts of staff/terminals), so it is gated stricter than the
 * plain membership check used by the rest of this router.
 */
router.get(
  '/:orgId/terminals-locations',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireOrgOwner,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId } = req.params
      const data = await getOrgTerminalLocations({ orgId })
      res.json({ success: true, data })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * GET /dashboard/organizations/:orgId/promoter-location-settings
 * Returns: per-venue cambaceo tracking flag + capture window (venue-local hours),
 * for every venue in the org. LEFT JOIN semantics — a venue with no VenueSettings
 * row reports the schema defaults (false / 11 / 18). Org OWNER-only (same
 * sensitivity tier as terminals-locations above: this configures physical
 * location capture of staff).
 */
router.get(
  '/:orgId/promoter-location-settings',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireOrgOwner,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId } = req.params
      const data = await organizationDashboardService.getOrgPromoterLocationSettings(orgId)
      res.json({ success: true, data })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * PUT /dashboard/organizations/:orgId/venues/:venueId/promoter-location-settings
 * Org-scoped per-venue override of the cambaceo tracking flag and/or capture
 * window. Body: { trackPromoterLocation?, promoterLocationStartHour?, promoterLocationEndHour? }.
 * Org OWNER-only. Validates the venue belongs to the org before writing.
 */
router.put(
  '/:orgId/venues/:venueId/promoter-location-settings',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireOrgOwner,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId, venueId } = req.params
      const { trackPromoterLocation, promoterLocationStartHour, promoterLocationEndHour } = req.body

      const data = await organizationDashboardService.updateVenuePromoterLocationSettings(orgId, venueId, {
        trackPromoterLocation,
        promoterLocationStartHour,
        promoterLocationEndHour,
      })

      res.json({ success: true, data })
    } catch (error) {
      next(error)
    }
  },
)

// ==========================================
// TERMINAL MANAGEMENT (Org-Level CRUD + Commands)
// ==========================================

/**
 * GET /dashboard/organizations/:orgId/terminals/app-versions?environment=PRODUCTION
 * Lists active TPV app versions for the given environment (newest first) so an
 * OWNER can pick a version to push via the "Actualizar" action in the drawer.
 *
 * MUST be declared before the '/:terminalId' route below, otherwise Express
 * matches "app-versions" as a terminalId.
 */
router.get(
  '/:orgId/terminals/app-versions',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireDuenoDeLaOrganizacion,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const raw = typeof req.query.environment === 'string' ? req.query.environment.toUpperCase() : 'PRODUCTION'
      const environment: orgTerminalsService.AppEnvironmentParam = raw === 'SANDBOX' ? 'SANDBOX' : 'PRODUCTION'
      const versions = await orgTerminalsService.listAppVersionsForOrg(environment)
      res.json({ success: true, data: versions })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * GET /dashboard/organizations/:orgId/terminals/:terminalId
 * Returns: Single terminal detail
 */
router.get(
  '/:orgId/terminals/:terminalId',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireDuenoDeLaOrganizacion,
  validateRequest(GetOrgTerminalSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId, terminalId } = req.params

      const terminal = await orgTerminalsService.getTerminalForOrg(orgId, terminalId)

      res.json({
        success: true,
        data: terminal,
      })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * POST /dashboard/organizations/:orgId/terminals
 * Creates a new terminal for a venue within the organization
 *
 * 🔴 Los comercios EXPLÍCITOS del alta (a dónde va el dinero) pasan por el MISMO candado que cambiarlos después: dueño
 * de la org o `system:config` en el venue de la terminal. Lo que el alta anexa sola por serial es sólo de ESTA org
 * (P1-1 de Codex, 15-oct: un serial virtual de otra org le anexaba su comercio), para cualquier creador autorizado
 * (decisión del founder, B, 16-oct).
 * Fijado en tests/unit/routes/organizationDashboard.terminalCreate.routes.test.ts.
 */
router.post(
  '/:orgId/terminals',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireOrgManager,
  validateRequest(CreateOrgTerminalSchema),
  soloQuienPuedeAsignarComerciosAlCrear,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId } = req.params
      const { userId } = (req as any).authContext

      const result = await orgTerminalsService.createTerminalForOrg(orgId, req.body, userId, {
        puedeAsignarComercios: res.locals.puedeAsignarComercios === true,
      })

      res.status(201).json({
        success: true,
        data: result,
      })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * PATCH /dashboard/organizations/:orgId/terminals/:terminalId
 * Updates terminal metadata
 *
 * 🔴 Antes bastaba ser MIEMBRO de la org: un cajero o un promotor de cualquier sucursal cambiaba nombre, marca,
 * modelo y ESTADO de cualquier terminal (`status: 'ACTIVE'` sobre una nunca activada la ACTIVA; `RETIRED` /
 * `INACTIVE` la sacan de servicio). Ahora: supervisor o más (`requireOrgManager`), el piso de `/command` y
 * `/bulk-command`. Fijado en tests/unit/routes/organizationDashboard.terminalEdit.routes.test.ts.
 *
 * Y desde hz:7d798c6d:D3, sacar de `RETIRED` o activar sin código es sólo del superadmin comprobado en la base: por eso
 * viaja el puesto de la sesión (`updateTerminal`).
 */
router.patch(
  '/:orgId/terminals/:terminalId',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireOrgManager,
  validateRequest(UpdateOrgTerminalSchema),
  // 🔴 Los comercios (a dónde va el dinero), encima del piso: dueño de la org o el permiso de la ruta del negocio en
  // esa sucursal. «La ruta de la organización nunca concede más de lo que concedería la ruta del negocio.»
  // Fijado en tests/unit/routes/organizationDashboard.terminalMerchants.routes.test.ts.
  soloQuienPuedeCambiarComerciosDeLaTerminal('assignedMerchantIds', { sinCambioEsNoOp: true }),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId, terminalId } = req.params
      const { userId, role } = (req as any).authContext

      const terminal = await orgTerminalsService.updateTerminalForOrg(orgId, terminalId, req.body, userId, role)

      res.json({
        success: true,
        data: terminal,
      })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * DELETE /dashboard/organizations/:orgId/terminals/:terminalId
 * Deletes a terminal (only if not active)
 */
router.delete(
  '/:orgId/terminals/:terminalId',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireOrgAdmin,
  validateRequest(DeleteOrgTerminalSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId, terminalId } = req.params
      const { userId } = (req as any).authContext

      await orgTerminalsService.deleteTerminalForOrg(orgId, terminalId, userId)

      res.json({
        success: true,
        data: { deleted: true },
      })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * POST /dashboard/organizations/:orgId/terminals/:terminalId/generate-activation-code
 * Generates activation code for a terminal
 *
 * 🔴 Con el código, un aparato reclama la terminal. Supervisor o más, igual que el PATCH (antes bastaba ser
 * miembro de la org). Fijado en tests/unit/routes/organizationDashboard.terminalEdit.routes.test.ts.
 */
router.post(
  '/:orgId/terminals/:terminalId/generate-activation-code',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireOrgManager,
  validateRequest(GenerateActivationCodeSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId, terminalId } = req.params
      const { userId } = (req as any).authContext

      const result = await orgTerminalsService.generateActivationCodeForOrg(orgId, terminalId, userId)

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
 * POST /dashboard/organizations/:orgId/terminals/:terminalId/remote-activate
 * Activates the terminal remotely, without a code
 *
 * 🔴 Supervisor o más, igual que el PATCH y que `REMOTE_ACTIVATE` por `/command` (antes bastaba ser miembro de
 * la org). Fijado en tests/unit/routes/organizationDashboard.terminalEdit.routes.test.ts.
 */
router.post(
  '/:orgId/terminals/:terminalId/remote-activate',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireOrgManager,
  validateRequest(RemoteActivateSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId, terminalId } = req.params
      const { userId } = (req as any).authContext

      const result = await orgTerminalsService.sendRemoteActivationForOrg(orgId, terminalId, userId)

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
 * POST /dashboard/organizations/:orgId/terminals/:terminalId/command
 * Sends a remote command to a terminal (org-level safe commands only)
 *
 * 🔴 Antes bastaba ser MIEMBRO de la org (un cajero o un promotor de cualquier sucursal mandaba LOCK,
 * UPDATE_MERCHANT o FACTORY_RESET a cualquier terminal). Ahora: supervisor o más para todo comando (igual
 * que `/bulk-command`), y UPDATE_MERCHANT / FACTORY_RESET sólo el dueño de la organización (la regla de
 * `requireOrgOwner`). Fijado en tests/unit/routes/organizationDashboard.terminalCommand.routes.test.ts.
 */
router.post(
  '/:orgId/terminals/:terminalId/command',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireOrgManager,
  validateRequest(SendOrgCommandSchema),
  soloElDuenoDeLaOrgEnComandosCriticos,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId, terminalId } = req.params
      const { userId } = (req as any).authContext
      const { command, versionCode } = req.body

      // Get staff name for audit trail
      const staff = await (
        await import('../../utils/prismaClient')
      ).default.staff.findUnique({
        where: { id: userId },
        select: { firstName: true, lastName: true },
      })
      const staffName = staff ? `${staff.firstName} ${staff.lastName}`.trim() : undefined

      const result = await orgTerminalsService.sendCommandForOrg(orgId, terminalId, command, userId, staffName, versionCode)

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
 * POST /dashboard/organizations/:orgId/terminals/bulk-command
 * Run one safe command across many terminals in a single request.
 * Response: 207 Multi-Status when any row failed, 200 otherwise.
 * Body: { terminalIds: string[] (1..100), command: SafeBulkCommand }
 */
router.post(
  '/:orgId/terminals/bulk-command',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireOrgManager,
  validateRequest(BulkCommandSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId } = req.params
      const { userId } = (req as any).authContext
      const { terminalIds, command } = req.body as { terminalIds: string[]; command: orgTerminalsService.SafeBulkCommand }

      const staff = await (
        await import('../../utils/prismaClient')
      ).default.staff.findUnique({
        where: { id: userId },
        select: { firstName: true, lastName: true },
      })
      const staffName = staff ? `${staff.firstName} ${staff.lastName}`.trim() : undefined

      const result = await orgTerminalsService.bulkCommandForOrg(orgId, terminalIds, command, userId, staffName)

      const status = result.failed > 0 ? 207 : 200
      res.status(status).json({
        success: result.failed === 0,
        data: result,
      })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * PUT /dashboard/organizations/:orgId/terminals/:terminalId/merchants
 * Assigns merchant accounts to a terminal
 */
router.put(
  '/:orgId/terminals/:terminalId/merchants',
  authenticateTokenMiddleware,
  checkOrgAccess,
  validateRequest(AssignMerchantsSchema),
  // 🔴 Mismo candado que el `assignedMerchantIds` del PATCH: dueño de la org o el permiso de la ruta del negocio.
  soloQuienPuedeCambiarComerciosDeLaTerminal('merchantIds'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId, terminalId } = req.params
      const { userId } = (req as any).authContext
      const { merchantIds } = req.body

      const terminal = await orgTerminalsService.assignMerchantsForOrg(orgId, terminalId, merchantIds, userId)

      res.json({
        success: true,
        data: terminal,
      })
    } catch (error) {
      next(error)
    }
  },
)

// ==========================================
// TERMINAL MIGRATION (Org OWNER-only)
// ==========================================
//
// An org OWNER can migrate a terminal ONLY from a venue they own TO another
// venue within the SAME org they own. Every route is gated:
//   checkOrgAccess   → requester belongs to (or is SUPERADMIN of) the org
//   requireOrgOwner  → requester is an active OWNER of THIS org
//   *ForOrg service  → source terminal ∈ org, dest venue ∈ org, merchants ∈ org
// The two DB-backed venue-in-org checks inside the service are the real
// security guarantee (defense in depth behind requireOrgOwner). We intentionally
// do NOT add a per-route checkPermission here — requireOrgOwner is the explicit,
// unambiguous gate and avoids the evaluation-venue fragility of permission
// checks on org-scoped routes.

/**
 * POST /dashboard/organizations/:orgId/terminals/:terminalId/migrate-preflight
 * Body: { toVenueId, migrateMerchant? }
 * Returns: PreflightResult (blockers/warnings, canProceed)
 */
router.post(
  '/:orgId/terminals/:terminalId/migrate-preflight',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireOrgOwner,
  validateRequest(orgMigratePreflightSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId, terminalId } = req.params
      const { toVenueId, migrateMerchant } = req.body

      const data = await orgTerminalsService.migratePreflightForOrg(orgId, terminalId, toVenueId, migrateMerchant)

      res.json({
        success: true,
        data,
        message: 'Verificación de migración completada',
      })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * POST /dashboard/organizations/:orgId/terminals/:terminalId/migrate-execute
 * Body: { toVenueId, assignedMerchantIds?, migrateMerchant? }
 * Re-parents the terminal to the destination venue and queues the factory reset.
 */
router.post(
  '/:orgId/terminals/:terminalId/migrate-execute',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireOrgOwner,
  validateRequest(orgMigrateExecuteSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId, terminalId } = req.params
      const { toVenueId, assignedMerchantIds, migrateMerchant } = req.body
      const authContext = (req as any).authContext

      const actor = {
        staffId: authContext.userId,
        ipAddress: ipDelCliente(req),
        userAgent: req.get('user-agent') ?? undefined,
      }

      const data = await orgTerminalsService.migrateExecuteForOrg(orgId, terminalId, toVenueId, actor, assignedMerchantIds, migrateMerchant)

      res.json({
        success: true,
        data,
        message: 'Migración iniciada',
      })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * GET /dashboard/organizations/:orgId/terminals/:terminalId/migrate-status?commandId=...
 * Returns: migration progress (delivered, rebound after wipe, confirmed).
 */
router.get(
  '/:orgId/terminals/:terminalId/migrate-status',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireOrgOwner,
  validateRequest(orgMigrateStatusSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId, terminalId } = req.params
      const commandId = req.query.commandId as string

      const data = await orgTerminalsService.migrateStatusForOrg(orgId, terminalId, commandId)

      res.json({
        success: true,
        data,
        message: 'Estado de migración',
      })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * POST /dashboard/organizations/:orgId/terminals/:terminalId/migrate-cancel
 * Cancels an in-flight migration (only while the factory reset is still PENDING/QUEUED).
 */
router.post(
  '/:orgId/terminals/:terminalId/migrate-cancel',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireOrgOwner,
  validateRequest(orgMigrateCancelSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId, terminalId } = req.params
      const authContext = (req as any).authContext

      const actor = {
        staffId: authContext.userId,
        ipAddress: ipDelCliente(req),
        userAgent: req.get('user-agent') ?? undefined,
      }

      const data = await orgTerminalsService.migrateCancelForOrg(orgId, terminalId, actor)

      res.json({
        success: true,
        data,
        message: 'Migración cancelada',
      })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * POST /dashboard/organizations/:orgId/terminals/:terminalId/migrate-discard
 * Discards a pending factory reset the device received but never executed, so the
 * terminal can be migrated again. Only after the device has been silent for 24 h since
 * the wipe was queued (founder decision 2026-09-01, Asana 1218069201250971); a wipe the
 * device has not received yet must be cancelled instead (migrate-cancel).
 */
router.post(
  '/:orgId/terminals/:terminalId/migrate-discard',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireOrgOwner,
  validateRequest(orgMigrateDiscardSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId, terminalId } = req.params
      const authContext = (req as any).authContext

      const actor = {
        staffId: authContext.userId,
        ipAddress: ipDelCliente(req),
        userAgent: req.get('user-agent') ?? undefined,
      }

      const data = await orgTerminalsService.migrateDiscardForOrg(orgId, terminalId, actor)

      res.json({
        success: true,
        data,
        message: 'Borrado pendiente descartado',
      })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * GET /dashboard/organizations/:orgId/venues/:venueId/staff-access/candidates?sourceVenueId=
 * Owner-only. Lists org staff with their current role at the source venue (for
 * pre-select) and whether they keep their PIN (`keepsPin`; the number itself never
 * travels, hz:c2c36bfb:D1), so the owner can carry people over.
 */
router.get(
  '/:orgId/venues/:venueId/staff-access/candidates',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireOrgOwner,
  validateRequest(listCandidatesSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId, venueId } = req.params
      const { sourceVenueId } = req.query as { sourceVenueId?: string }
      const data = await orgVenueAccessService.listVenueAccessCandidatesForOrg(orgId, venueId, sourceVenueId)
      res.json({ success: true, data, message: 'Candidates listed' })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * POST /dashboard/organizations/:orgId/venues/:venueId/staff-access
 * Owner-only. Body: { grants: [{ staffId, role, pin? }], sourceVenueId? }. Atomic batch grant —
 * gives the selected people access at the venue (role + PIN) BEFORE a terminal moves. Without `pin`, they keep theirs.
 */
router.post(
  '/:orgId/venues/:venueId/staff-access',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireOrgOwner,
  validateRequest(grantVenueAccessSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId, venueId } = req.params
      const { grants, sourceVenueId } = req.body
      const authContext = (req as any).authContext

      const actor = {
        staffId: authContext.userId,
        ipAddress: ipDelCliente(req),
        userAgent: req.get('user-agent') ?? undefined,
      }

      // El rol de quien da el acceso sale de la BASE, como en el cambio de rol de la organización: nadie da un puesto mayor al
      // suyo, nunca SUPERADMIN siendo dueño (hz:4f44541a:D1).
      const callerRole = (await esSuperadminDeLaSesion(authContext)) ? StaffRole.SUPERADMIN : StaffRole.OWNER
      const data = await orgVenueAccessService.grantVenueAccessForOrg(orgId, venueId, grants, actor, callerRole, sourceVenueId)

      res.json({ success: true, data, message: 'Acceso otorgado' })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * GET /dashboard/organizations/:orgId/merchant-accounts
 * Returns: Merchant accounts available to the organization
 */
router.get(
  '/:orgId/merchant-accounts',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireDuenoDeLaOrganizacion,
  validateRequest(GetOrgMerchantAccountsSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId } = req.params

      const merchants = await orgTerminalsService.getOrgMerchantAccounts(orgId)

      res.json({
        success: true,
        data: { merchants },
      })
    } catch (error) {
      next(error)
    }
  },
)

// ==========================================
// CLOSING REPORT EXPORT
// ==========================================

/**
 * GET /dashboard/organizations/:orgId/reports/closing-report
 * Query: date (ISO), venueId (optional)
 * Returns: XLSX file
 */
router.get(
  '/:orgId/reports/closing-report',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireDuenoDeLaOrganizacion,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId } = req.params
      const { date, venueId } = req.query

      const report = await organizationDashboardService.getClosingReportData(
        orgId,
        date as string | undefined,
        venueId as string | undefined,
      )

      res.json({
        success: true,
        data: report,
      })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * GET /dashboard/organizations/:orgId/reports/closing-report/export
 * Query: date (ISO), venueId (optional)
 * Returns: XLSX file download
 */
router.get(
  '/:orgId/reports/closing-report/export',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireDuenoDeLaOrganizacion,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId } = req.params
      const { date, venueId } = req.query

      const buffer = await organizationDashboardService.exportClosingReport(
        orgId,
        date as string | undefined,
        venueId as string | undefined,
      )

      const dateStr = (date as string) || new Date().toISOString().split('T')[0]
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      res.setHeader('Content-Disposition', `attachment; filename=reporte-cierre-${dateStr}.xlsx`)
      res.send(buffer)
    } catch (error) {
      next(error)
    }
  },
)

// ==========================================
// ADMIN PASSWORD RESET
// ==========================================

/**
 * POST /dashboard/organizations/:orgId/users/:userId/reset-password
 * Admin resets a user's password
 */
router.post(
  '/:orgId/users/:userId/reset-password',
  authenticateTokenMiddleware,
  checkOrgAccess,
  // Owner-only: aunque ya no devuelve contraseña (decisión B), manda correos a nombre del negocio. checkOrgAccess alone only proves org
  // membership, so without this ANY member (a cashier/waiter) could reset the OWNER.
  requireOrgOwner,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId } = req.params
      const authContext = (req as any).authContext

      const result = await organizationDashboardService.resetUserPassword(orgId, req.params.userId, authContext?.userId)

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
  },
)

// ─── Activity Log ───────────────────────────────────────────────────────────

/**
 * GET /dashboard/organizations/:orgId/activity-log
 * Query activity logs with filters and pagination
 */
router.get(
  '/:orgId/activity-log',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireDuenoDeLaOrganizacion,
  validateRequest(orgActivityLogQuerySchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId } = req.params
      const { venueId, staffId, action, entity, search, searchActions, startDate, endDate, page, pageSize } = req.query as z.infer<
        typeof orgActivityLogQuerySchema
      >['query']

      const result = await activityLogService.queryActivityLogs({
        organizationId: orgId,
        venueId,
        staffId,
        action,
        entity,
        search,
        searchActions,
        startDate,
        endDate,
        page,
        pageSize,
      })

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
 * GET /dashboard/organizations/:orgId/activity-log/actions
 * Returns distinct action types for filter dropdowns
 */
router.get(
  '/:orgId/activity-log/actions',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireDuenoDeLaOrganizacion,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId } = req.params

      const actions = await activityLogService.getDistinctActions(orgId)

      res.json({
        success: true,
        data: actions,
      })
    } catch (error) {
      next(error)
    }
  },
)

// ==========================================
// ORG-LEVEL MESSAGE BROADCAST
// ==========================================

/**
 * POST /dashboard/organizations/:orgId/messages/broadcast
 * Broadcasts a message to ALL terminals across ALL venues in the organization
 */
router.post(
  '/:orgId/messages/broadcast',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireOrgManager,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId } = req.params
      const {
        type,
        title,
        body,
        priority,
        requiresAck,
        surveyOptions,
        surveyMultiSelect,
        actionLabel,
        actionType,
        actionPayload,
        targetType,
        targetTerminalIds,
        expiresAt,
      } = req.body

      if (!type || !title || !body || !targetType) {
        return res.status(400).json({
          success: false,
          error: 'missing_fields',
          message: 'type, title, body, and targetType are required',
        })
      }

      const { userId: createdBy } = (req as any).authContext
      const createdByName = await nombreDeQuienManda(createdBy)

      const result = await orgMessagesService.broadcastOrgMessage(orgId, {
        type,
        title,
        body,
        priority,
        requiresAck,
        surveyOptions,
        surveyMultiSelect,
        actionLabel,
        actionType,
        actionPayload,
        targetType,
        targetTerminalIds,
        expiresAt,
        createdBy,
        createdByName,
      })

      res.status(201).json({
        success: true,
        data: result,
      })
    } catch (error) {
      next(error)
    }
  },
)

// ---------------------------------------------------------------------------
// «Duplicar tienda»: sólo el dueño de la organización. Los errores del servicio son AppError tipados
// (module_disabled 403, VENUE_NAME_TAKEN / SUPERVISOR_NOT_IN_ORG / TEMPLATE_* 400, NotFound 404): los traduce el
// manejador de errores global.
// ---------------------------------------------------------------------------

/** GET /:orgId/venue-duplication/options — tiendas modelo y supervisores posibles (`enabled:false` si el módulo está apagado). */
router.get(
  '/:orgId/venue-duplication/options',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireOrgOwner,
  validateRequest(venueDuplicationOptionsSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const data = await venueDuplicationService.getVenueDuplicationOptions(req.params.orgId)
      res.json({ success: true, data })
    } catch (error) {
      next(error)
    }
  },
)

/** POST /:orgId/venue-duplication — crea la tienda nueva. El orgId es el de la URL; el actor, el del token. */
router.post(
  '/:orgId/venue-duplication',
  authenticateTokenMiddleware,
  checkOrgAccess,
  requireOrgOwner,
  validateRequest(duplicateVenueSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const data = await venueDuplicationService.duplicateVenue({
        ...req.body,
        orgId: req.params.orgId,
        actorStaffId: (req as any).authContext.userId,
      })
      res.status(201).json({ success: true, data })
    } catch (error) {
      next(error)
    }
  },
)

// App de campo (bloque 1): códigos y celulares por persona. Prefijo propio: no tapa ninguna ruta de arriba.
router.use('/:orgId/celulares-de-campo', authenticateTokenMiddleware, checkOrgAccess, requireOrgManager, celularesDeCampoRouter)

export default router
