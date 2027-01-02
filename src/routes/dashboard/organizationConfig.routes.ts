/**
 * Organization Config Routes
 * Org-level configuration endpoints that receive orgId directly.
 * Used by the Organization Dashboard (/organizations/:orgId) for WL org config.
 *
 * These endpoints mirror the stores-analysis org-* endpoints but accept orgId
 * instead of venueId, eliminating the venue->org lookup hack.
 */
import { Router, Request, Response, NextFunction } from 'express'
import { esSuperadminDeLaSesion } from '@/services/access/rolVigente'
import { exigirSesionDePersona, puedeLeerLoDeTodaLaOrg } from '@/services/access/duenoDeEstaOrganizacion'
import { esSupervisorOMasDeLaOrganizacion, MENSAJE_SE_REQUIERE_SUPERVISOR } from '@/services/access/supervisorDeLaOrganizacion'
import { authenticateTokenMiddleware } from '../../middlewares/authenticateToken.middleware'
import { soloElDuenoDeLaOrgCambia } from '../../middlewares/soloElDuenoDeLaOrgCambiaAjustesDeLaOrg.middleware'
import { requireSerializedInventoryOrg } from '../../middlewares/requireSerializedInventory.middleware'
import { organizationDashboardService } from '../../services/organization-dashboard/organizationDashboard.service'
import * as goalResolutionService from '../../services/dashboard/commission/goal-resolution.service'
import { logAction } from '../../services/dashboard/activity-log.service'
import { PIN_TAPADO } from '../../services/dashboard/team.dashboard.service'
import prisma from '../../utils/prismaClient'
import { withDeadlockRetry } from '../../utils/serializableRetry'
import { OrgRole, StaffRole } from '@prisma/client'
import { canAssignRole, ROLE_HIERARCHY } from '../../lib/permissions'
import { validateRequest } from '../../middlewares/validation'
import { updateOrgTpvDefaultsSchema } from '../../schemas/dashboard/tpv.schema'
import { PIN_ERROR_MESSAGE, motivoPinNuevoInvalido } from '../../schemas/common/pin.schema'
import { MENSAJE_ES_DUENA, revisarCambioDeSucursales } from '../../services/organization-dashboard/reglasDeSucursalesDeUnaPersona'
import { assertCanAddSeatsBulk, lockSeatCap } from '../../services/access/seatCap.service'

const router = Router({ mergeParams: true })

/** Para LEER los ajustes de la org (metas, categorías, terminales, checador, zonas): la dueña de ESTA organización. Cambiarlos, abajo. */
export async function requireOrgOwner(req: Request, res: Response, next: NextFunction) {
  try {
    if (await puedeLeerLoDeTodaLaOrg((req as any).authContext, req.params.orgId)) return next()
    return res
      .status(403)
      .json({ success: false, error: 'forbidden', message: 'Sólo el Propietario del negocio puede ver esta información.' })
  } catch (error) {
    next(error)
  }
}

/**
 * «Usuarios» de la organización (hz:4f44541a:D4): estas rutas escriben las fichas de la persona en TODAS las sucursales
 * (y la lista trae sus PIN), así que pasa sólo la dueña de ESTA organización o un superadmin de verdad.
 */
const orgTeamAccess = [authenticateTokenMiddleware, soloDesdeElPanel, soloElDuenoDeLaOrgCambia('ORG_TEAM')]

/**
 * Y desde el panel de la persona, nunca desde una sesión de caja abierta con PIN (TPV o POS): la dueña de la org que
 * entra con su PIN de cajera en una tienda no administra desde ahí el equipo de todas (Codex r1 de D4, #5).
 */
function soloDesdeElPanel(req: Request, _res: Response, next: NextFunction) {
  try {
    exigirSesionDePersona((req as any).authContext)
    next()
  } catch (error) {
    next(error)
  }
}

/**
 * Rango (D4): con `orgTeamAccess` quien llama es la dueña de la org o un superadmin, así que el único rango mayor es un
 * superadmin. A él sólo lo cambia otro superadmin con su sesión de superadmin (la sesión lo dice y la base lo confirma), la
 * misma regla que «Puesto», «Sucursales» y «Dar acceso»: un superadmin que entró con su ficha de tienda cuenta como dueña
 * (Codex r4 #1). Cuenta también una ficha de superadmin APAGADA: el cambio de estado prende todas las fichas de la persona
 * en la org, y con eso le devolvería el rango (Codex r1 de D4, #6).
 */
async function esDeRangoMayor(authContext: Parameters<typeof esSuperadminDeLaSesion>[0], staffId: string): Promise<boolean> {
  if (await esSuperadminDeLaSesion(authContext)) return false
  return !!(await prisma.staffVenue.findFirst({ where: { staffId, role: StaffRole.SUPERADMIN }, select: { id: true } }))
}
const RANGO_MAYOR = { success: false, error: 'forbidden', message: 'No puedes cambiar a alguien con un rol mayor al tuyo.' }

/**
 * La persona de la URL (`/team/:staffId/*`), en UN solo lugar para todas sus rutas: miembro VIGENTE de esta organización
 * (404, como la lista) y, si la ruta cambia algo, sin rango mayor (403). Va después de la puerta: a quien no pasa no se le
 * confirma si la persona existe. Antes estaba copiado ruta por ruta y en cada ronda de Codex faltaba en alguna (r1-r3 de D4).
 */
async function personaDeEstaOrg(req: Request, res: Response, next: NextFunction) {
  try {
    const { orgId, staffId } = req.params
    const miembro = await prisma.staffOrganization.findFirst({
      where: { staffId, organizationId: orgId, isActive: true },
      select: { id: true },
    })
    if (!miembro) {
      return res.status(404).json({ success: false, error: 'not_found', message: 'Esta persona ya no es parte de este negocio.' })
    }
    const soloLee = req.method === 'GET' || req.method === 'HEAD'
    if (!soloLee && (await esDeRangoMayor((req as any).authContext, staffId))) return res.status(403).json(RANGO_MAYOR)
    next()
  } catch (error) {
    next(error)
  }
}
const orgTeamMemberAccess = [...orgTeamAccess, personaDeEstaOrg]
const orgSettingsReadAccess = [authenticateTokenMiddleware, requireOrgOwner]
// Metas y categorías de la org valen para TODAS las sucursales: las escribe sólo la dueña de la organización (hz:f65dda20:D1).
const orgGoalsWriteAccess = [authenticateTokenMiddleware, soloElDuenoDeLaOrgCambia('ORG_GOALS')]
// Las categorías son las de artículos con número de serie: sólo donde está su módulo (hz:28afb55e:D2).
const orgCategoriesReadAccess = [...orgSettingsReadAccess, requireSerializedInventoryOrg]
const orgCategoriesWriteAccess = [authenticateTokenMiddleware, soloElDuenoDeLaOrgCambia('ORG_CATEGORIES'), requireSerializedInventoryOrg]

/**
 * Las listas de promotores y de supervisores (nombre, correo y teléfono del personal de TODAS las sucursales) llenan los
 * selectores de la custodia de SIM y del detalle de ventas: las lee quien abre esas pantallas, supervisor o más, donde está su
 * módulo. Antes bastaba ser empleado de la organización (hz:b18b3ed3:D1).
 */
export async function soloSupervisorOMasDeLaOrg(req: Request, res: Response, next: NextFunction) {
  try {
    if (await esSupervisorOMasDeLaOrganizacion((req as any).authContext, req.params.orgId)) return next()
    return res.status(403).json({ success: false, error: 'insufficient_role', message: MENSAJE_SE_REQUIERE_SUPERVISOR })
  } catch (error) {
    next(error)
  }
}

const orgStaffListAccess = [authenticateTokenMiddleware, soloSupervisorOMasDeLaOrg, requireSerializedInventoryOrg]

// =============================================================================
// ORG GOALS
// =============================================================================

/**
 * GET /dashboard/organizations/:orgId/org-goals
 */
router.get('/org-goals', orgSettingsReadAccess, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { orgId } = req.params
    // goalResolutionService.getOrgGoals expects venueId and does venue->org lookup internally
    // We need to get any venueId from this org to pass to the service
    const venue = await prisma.venue.findFirst({ where: { organizationId: orgId }, select: { id: true } })
    if (!venue) return res.status(404).json({ success: false, error: 'not_found', message: 'El negocio no tiene sucursales.' })

    const goals = await goalResolutionService.getOrgGoals(venue.id)
    res.json({ success: true, data: goals })
  } catch (error) {
    next(error)
  }
})

/**
 * POST /dashboard/organizations/:orgId/org-goals
 */
router.post('/org-goals', orgGoalsWriteAccess, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { orgId } = req.params
    const { goal, goalType, period } = req.body
    const venue = await prisma.venue.findFirst({ where: { organizationId: orgId }, select: { id: true } })
    if (!venue) return res.status(404).json({ success: false, error: 'not_found', message: 'El negocio no tiene sucursales.' })

    const created = await goalResolutionService.createOrgGoal(venue.id, {
      goal: Number(goal),
      goalType: goalType || 'AMOUNT',
      period: period || 'MONTHLY',
    })
    res.json({ success: true, data: created })
  } catch (error) {
    next(error)
  }
})

/**
 * PATCH /dashboard/organizations/:orgId/org-goals/:goalId
 */
router.patch('/org-goals/:goalId', orgGoalsWriteAccess, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { orgId, goalId } = req.params
    const { goal, goalType, period, active } = req.body
    const venue = await prisma.venue.findFirst({ where: { organizationId: orgId }, select: { id: true } })
    if (!venue) return res.status(404).json({ success: false, error: 'not_found', message: 'El negocio no tiene sucursales.' })

    const updated = await goalResolutionService.updateOrgGoal(venue.id, goalId, {
      goal: goal !== undefined ? Number(goal) : undefined,
      goalType,
      period,
      active,
    })
    res.json({ success: true, data: updated })
  } catch (error) {
    next(error)
  }
})

/**
 * DELETE /dashboard/organizations/:orgId/org-goals/:goalId
 */
router.delete('/org-goals/:goalId', orgGoalsWriteAccess, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { orgId, goalId } = req.params
    const venue = await prisma.venue.findFirst({ where: { organizationId: orgId }, select: { id: true } })
    if (!venue) return res.status(404).json({ success: false, error: 'not_found', message: 'El negocio no tiene sucursales.' })

    await goalResolutionService.deleteOrgGoal(venue.id, goalId)
    res.json({ success: true, data: { message: 'Meta del negocio eliminada' } })
  } catch (error) {
    next(error)
  }
})

// =============================================================================
// ORG ATTENDANCE / TPV CONFIG
// =============================================================================

/**
 * GET /dashboard/organizations/:orgId/org-attendance-config
 */
router.get('/org-attendance-config', orgSettingsReadAccess, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { orgId } = req.params
    const config = await organizationDashboardService.getOrgAttendanceConfig(orgId)
    res.json({ success: true, data: config })
  } catch (error) {
    next(error)
  }
})

/**
 * PUT /dashboard/organizations/:orgId/org-attendance-config
 * 🔴 Sólo el dueño de la ORGANIZACIÓN (o un superadmin de verdad): checador y terminales de TODAS las sucursales.
 * «Ver como» lee, pero aquí no escribe.
 */
const orgAttendanceWriteAccess = [authenticateTokenMiddleware, soloElDuenoDeLaOrgCambia('ORG_ATTENDANCE_CONFIG')]
router.put('/org-attendance-config', orgAttendanceWriteAccess, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { orgId } = req.params
    const config = await organizationDashboardService.upsertOrgAttendanceConfig(orgId, req.body, (req as any).authContext?.userId)
    res.json({ success: true, data: config })
  } catch (error) {
    next(error)
  }
})

/**
 * DELETE /dashboard/organizations/:orgId/org-attendance-config
 */
router.delete('/org-attendance-config', orgAttendanceWriteAccess, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { orgId } = req.params
    await organizationDashboardService.deleteOrgAttendanceConfig(orgId, (req as any).authContext?.userId)
    res.json({ success: true, data: { message: 'Org attendance config deleted' } })
  } catch (error) {
    next(error)
  }
})

/**
 * GET /dashboard/organizations/:orgId/org-tpv-defaults
 */
router.get('/org-tpv-defaults', orgSettingsReadAccess, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { orgId } = req.params
    const settings = await organizationDashboardService.getOrgTpvDefaults(orgId)
    res.json({ success: true, data: settings })
  } catch (error) {
    next(error)
  }
})

/**
 * PUT /dashboard/organizations/:orgId/org-tpv-defaults
 * 🔴 Sólo el dueño de la ORGANIZACIÓN (o un superadmin de verdad): empuja los ajustes a todas las terminales.
 */
const orgTpvDefaultsWriteAccess = [authenticateTokenMiddleware, soloElDuenoDeLaOrgCambia('ORG_TPV_DEFAULTS')]
// F0-B (ronda final, I1): el tope de 6 propinas del POS, DESPUÉS del acceso — esto se reparte a todas las terminales.
router.put(
  '/org-tpv-defaults',
  orgTpvDefaultsWriteAccess,
  validateRequest(updateOrgTpvDefaultsSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId } = req.params
      const { settings } = req.body
      const result = await organizationDashboardService.upsertOrgTpvDefaults(orgId, settings, (req as any).authContext?.userId)
      res.json({ success: true, data: result })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * GET /dashboard/organizations/:orgId/org-tpv-defaults/stats
 */
router.get('/org-tpv-defaults/stats', orgSettingsReadAccess, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { orgId } = req.params
    const stats = await organizationDashboardService.getOrgTpvStats(orgId)
    res.json({ success: true, data: stats })
  } catch (error) {
    next(error)
  }
})

// =============================================================================
// ORG ITEM CATEGORIES
// =============================================================================

/**
 * GET /dashboard/organizations/:orgId/org-categories
 */
router.get('/org-categories', orgCategoriesReadAccess, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { orgId } = req.params
    const categories = await prisma.itemCategory.findMany({
      where: { organizationId: orgId },
      orderBy: { sortOrder: 'asc' },
    })
    res.json({ success: true, data: { categories } })
  } catch (error) {
    next(error)
  }
})

/**
 * POST /dashboard/organizations/:orgId/org-categories
 */
router.post('/org-categories', orgCategoriesWriteAccess, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { orgId } = req.params
    const { name, description, suggestedPrice } = req.body ?? {}

    if (!name?.trim()) {
      return res.status(400).json({ success: false, error: 'validation', message: 'El nombre es requerido' })
    }

    // Get max sortOrder for this org
    const maxSort = await prisma.itemCategory.aggregate({
      where: { organizationId: orgId },
      _max: { sortOrder: true },
    })

    const category = await prisma.itemCategory.create({
      data: {
        name: name.trim(),
        description: description?.trim() || null,
        suggestedPrice: suggestedPrice ? parseFloat(suggestedPrice) : null,
        organizationId: orgId,
        sortOrder: (maxSort._max.sortOrder ?? -1) + 1,
      },
    })
    res.json({ success: true, data: category })
  } catch (error) {
    next(error)
  }
})

/**
 * PUT /dashboard/organizations/:orgId/org-categories/:categoryId
 */
router.put('/org-categories/:categoryId', orgCategoriesWriteAccess, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { orgId, categoryId } = req.params
    const { name, description, suggestedPrice } = req.body

    const category = await prisma.itemCategory.update({
      where: { id: categoryId, organizationId: orgId },
      data: {
        ...(name && { name: name.trim() }),
        ...(description !== undefined && { description: description?.trim() || null }),
        ...(suggestedPrice !== undefined && { suggestedPrice: suggestedPrice ? parseFloat(suggestedPrice) : null }),
      },
    })
    res.json({ success: true, data: category })
  } catch (error) {
    next(error)
  }
})

/**
 * DELETE /dashboard/organizations/:orgId/org-categories/:categoryId
 */
router.delete('/org-categories/:categoryId', orgCategoriesWriteAccess, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { orgId, categoryId } = req.params
    await prisma.itemCategory.delete({ where: { id: categoryId, organizationId: orgId } })
    res.json({ success: true, data: { message: 'Categoría eliminada' } })
  } catch (error) {
    next(error)
  }
})

// =============================================================================
// ORG TEAM MANAGEMENT
// =============================================================================

/**
 * GET /dashboard/organizations/:orgId/promoters
 * Lookup endpoint used by the SIM custody "Assign to Promoter" dropdown.
 *
 * Returns ONLY staff with role `WAITER` or `CASHIER` in at least one venue of
 * the org (the business rule for "Promoter" in the PlayTelecom-style flow —
 * see `src/services/promoters/promoters.service.ts`).
 *
 * Supervisor or above (MANAGER holds the "Supervisor" role in PlayTelecom terminology),
 * never floor staff. The stricter `/team` endpoint is reserved for OWNER-only team
 * management operations.
 */
router.get('/promoters', orgStaffListAccess, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { orgId } = req.params

    const staff = await prisma.staff.findMany({
      where: {
        active: true,
        venues: {
          some: {
            venue: { organizationId: orgId },
            role: { in: [StaffRole.WAITER, StaffRole.CASHIER] },
            active: true,
          },
        },
      },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        email: true,
        phone: true,
        employeeCode: true,
        venues: {
          where: {
            venue: { organizationId: orgId },
            role: { in: [StaffRole.WAITER, StaffRole.CASHIER] },
            active: true,
          },
          select: {
            venueId: true,
            role: true,
            venue: { select: { name: true, slug: true } },
          },
        },
      },
      orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
    })

    const data = staff.map(s => ({
      id: s.id,
      firstName: s.firstName,
      lastName: s.lastName,
      email: s.email,
      phone: s.phone,
      employeeCode: s.employeeCode,
      venues: s.venues.map(v => ({
        venueId: v.venueId,
        venueName: v.venue.name,
        venueSlug: v.venue.slug,
        role: v.role,
      })),
    }))

    res.json({ success: true, data })
  } catch (error) {
    next(error)
  }
})

/**
 * GET /dashboard/organizations/:orgId/supervisors
 * Lookup endpoint used by the SIM custody "Supervisor" dropdowns (assign to
 * supervisor / reassign between supervisors).
 *
 * Returns ONLY staff with role `MANAGER` active in at least one venue of the org —
 * the exact predicate `custody.service.ts#reassignSupervisor` validates the target
 * against, so the dropdown can never offer someone the service then rejects with
 * `SUPERVISOR_NOT_FOUND`.
 *
 * Supervisor or above, mirroring `/promoters`.
 * The actions these dropdowns feed (`sim-custody:assign-to-supervisor`,
 * `sim-custody:reassign-supervisor`) are granted to **ADMIN as well as OWNER**, so
 * gating the lookup with the OWNER-only `/team` endpoint left ADMIN with a silently
 * empty dropdown (403 swallowed by the query) — the bug this endpoint fixes, exactly
 * as `/promoters` fixed it one level down the chain for the Supervisor/MANAGER.
 */
router.get('/supervisors', orgStaffListAccess, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { orgId } = req.params

    const staff = await prisma.staff.findMany({
      where: {
        active: true,
        venues: {
          some: {
            venue: { organizationId: orgId },
            role: { in: [StaffRole.MANAGER] },
            active: true,
          },
        },
      },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        email: true,
        phone: true,
        employeeCode: true,
        venues: {
          where: {
            venue: { organizationId: orgId },
            role: { in: [StaffRole.MANAGER] },
            active: true,
          },
          select: {
            venueId: true,
            role: true,
            venue: { select: { name: true, slug: true } },
          },
        },
      },
      orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
    })

    const data = staff.map(s => ({
      id: s.id,
      firstName: s.firstName,
      lastName: s.lastName,
      email: s.email,
      phone: s.phone,
      employeeCode: s.employeeCode,
      venues: s.venues.map(v => ({
        venueId: v.venueId,
        venueName: v.venue.name,
        venueSlug: v.venue.slug,
        role: v.role,
      })),
    }))

    res.json({ success: true, data })
  } catch (error) {
    next(error)
  }
})

/**
 * GET /dashboard/organizations/:orgId/team
 * List all staff in the org with their venue assignments, roles, and status.
 * Query: scope (optional, default 'org')
 */
router.get('/team', orgTeamAccess, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { orgId } = req.params

    // isActive:true hides members removed from the org (removeFromOrganization /
    // ex-collaborator cleanup set isActive=false) while keeping venue-deactivated
    // members (status toggle sets StaffVenue.active=false, isActive stays true)
    // visible so they can be reactivated. Mirrors getOrganizationTeam (Asana 1215884464715725).
    const staffOrgs = await prisma.staffOrganization.findMany({
      where: { organizationId: orgId, isActive: true },
      include: {
        staff: {
          include: {
            venues: {
              where: {
                venue: { organizationId: orgId },
              },
              omit: { pin: false },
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

    const team = staffOrgs.map(so => ({
      id: so.staff.id,
      firstName: so.staff.firstName,
      lastName: so.staff.lastName,
      email: so.staff.email,
      phone: so.staff.phone,
      photoUrl: so.staff.photoUrl,
      // Free-text identifier the org sets per staff (used by white-label orgs
      // like PlayTelecom that assign internal employee numbers). Null when unset.
      employeeCode: so.staff.employeeCode,
      // Fecha de alta de la persona (la ficha de «Usuarios» la pinta junto al correo; sin ella salía «Invalid Date»,
      // hz:f65dda20:D6). No es `so.joinedAt`: el relleno de StaffOrganization (ene-2026) les puso a todos los que ya
      // existían la fecha del relleno. Campo nuevo y opcional para quien lo lea.
      createdAt: so.staff.createdAt,
      // 🔴 Sale de `Staff.active`, NUNCA de una cadena fija. El login de la TPV exige
      // membresía activa + PIN + CUENTA activa, y devuelve el mismo «Pin Incorrecto»
      // para las tres (a propósito: si distinguiera, se podrían enumerar PINes). Esta
      // pantalla es el único sitio donde el operador puede ver cuál de las tres falla;
      // mientras dijo 'ACTIVE' a secas, mandó a cambiar el PIN dos días seguidos contra
      // la única condición que ya estaba bien (Asana 1218125347443126).
      status: so.staff.active ? 'ACTIVE' : 'INACTIVE',
      // Explícito además del string, para que la UI no tenga que comparar textos
      // (`.claude/rules` del workspace: un texto de UI usado como llave se rompe al traducirlo).
      accountActive: so.staff.active,
      orgRole: so.role,
      venues: so.staff.venues.map((v: any) => ({
        id: v.venue.id,
        staffVenueId: v.id,
        name: v.venue.name,
        slug: v.venue.slug,
        role: v.role,
        active: v.active,
        // El número no viaja en la lista (hz:4f44541a:D2, rumbo B): sólo dice si hay PIN. Se ve con «Mostrar», abajo.
        pin: v.pin ? PIN_TAPADO : null,
      })),
    }))

    res.json({
      success: true,
      data: team,
      meta: { scope: 'org', canViewAllOrgStaff: true },
    })
  } catch (error) {
    next(error)
  }
})

/**
 * PATCH /dashboard/organizations/:orgId/team/:staffId/role
 * Update a staff member's role across all their venues in this org.
 * Body: { role: StaffRole }
 */
router.patch('/team/:staffId/role', orgTeamMemberAccess, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { orgId, staffId } = req.params
    const { role } = req.body as { role: StaffRole }
    const authContext = (req as any).authContext

    if (!role || !Object.values(StaffRole).includes(role)) {
      return res.status(400).json({ success: false, error: 'validation', message: 'Rol inválido' })
    }

    // Prevent privilege escalation. orgTeamAccess guarantees the caller is the
    // org OWNER (or a real SUPERADMIN). They may only assign roles at or
    // below their own level, and NEVER SUPERADMIN — otherwise any OWNER could set
    // role=SUPERADMIN on themselves and become a platform-wide superadmin on the
    // next request (checkPermission treats ANY StaffVenue SUPERADMIN row as global *:*).
    // 🔴 El rol de quien asigna sale de la BASE, no del token (Codex ronda 3, S1): un exsuperadmin con
    // token vigente que además es dueño pasaba requireOrgOwner como OWNER y aquí volvía a ser SUPERADMIN.
    const callerRole = (await esSuperadminDeLaSesion(authContext)) ? StaffRole.SUPERADMIN : StaffRole.OWNER
    if (!canAssignRole(callerRole, role)) {
      return res.status(403).json({ success: false, error: 'forbidden', message: `No puedes asignar el rol ${role}` })
    }

    // El puesto en todas sus sucursales y su registro en el negocio, juntos: con sólo las fichas, la dueña bajada a «Cajera» seguía
    // mandando en todas (hz:0817eb11:D2). Se apartan las dueñas del negocio y se cuenta después: si dos se bajan a la vez, una espera y
    // ya ve lo que guardó la otra. La invitada que no ha aceptado (persona apagada) no cuenta como otra dueña. También se aparta el
    // registro de la persona, sea cual sea: si otra petición la está haciendo dueña, se espera y se ve (hz:0817eb11:D2).
    const { esUltimaDuena, administrabaLaOrganizacion } = await withDeadlockRetry(
      async tx => {
        const apartadas = await tx.$queryRaw<Array<{ staffId: string; role: OrgRole; vigente: boolean }>>`
          SELECT so."staffId", so.role, (s.active AND so."leftAt" IS NULL) AS vigente FROM "StaffOrganization" so
          JOIN "Staff" s ON s.id = so."staffId"
          WHERE so."organizationId" = ${orgId} AND (so.role = 'OWNER' OR so."staffId" = ${staffId}) AND so."isActive"
          ORDER BY so.id
          FOR UPDATE OF so`
        const duenas = apartadas.filter(a => a.role === 'OWNER')
        const esDuena = duenas.some(d => d.staffId === staffId)
        const loSera = role === StaffRole.OWNER
        if (esDuena && !loSera && !duenas.some(d => d.staffId !== staffId && d.vigente)) {
          return { esUltimaDuena: true, administrabaLaOrganizacion: false }
        }
        if (esDuena !== loSera) {
          await tx.staffOrganization.updateMany({
            where: { staffId, organizationId: orgId, isActive: true },
            data: { role: loSera ? 'OWNER' : 'MEMBER' },
          })
        }
        // Por debajo de Administrador tampoco administra la organización: con su registro ADMIN seguía en sus pantallas (hz:4ee4657b:D3).
        // `role` va en el WHERE para no tocar a quien sólo tiene lectura (VIEWER) y para saber si de verdad lo perdió.
        const baja = ROLE_HIERARCHY[role] < ROLE_HIERARCHY.ADMIN
        const { count } = baja
          ? await tx.staffOrganization.updateMany({
              where: { staffId, organizationId: orgId, isActive: true, role: 'ADMIN' },
              data: { role: 'MEMBER' },
            })
          : { count: 0 }
        await tx.staffVenue.updateMany({ where: { staffId, venue: { organizationId: orgId } }, data: { role } })
        return { esUltimaDuena: false, administrabaLaOrganizacion: count > 0 }
      },
      { etiqueta: 'org-team' },
    )
    if (esUltimaDuena) {
      return res.status(409).json({
        success: false,
        error: 'last_owner',
        message: 'Es el único Propietario del negocio. Primero dale ese puesto a otra persona.',
      })
    }

    logAction({
      staffId: authContext?.userId || null,
      venueId: null,
      action: 'ROLE_UPDATED',
      entity: 'Staff',
      entityId: staffId,
      // Ese registro sólo se lo regresa SOPORTE: aquí queda dicho que lo tenía.
      data: { orgId, newRole: role, ...(administrabaLaOrganizacion && { previousOrgRole: 'ADMIN' }) },
    })

    res.json({ success: true, data: { message: 'Role updated across all venues', role } })
  } catch (error) {
    next(error)
  }
})

/**
 * PATCH /dashboard/organizations/:orgId/team/:staffId/status
 * Activate/deactivate a staff member across all venues.
 * Body: { active: boolean }
 */
router.patch('/team/:staffId/status', orgTeamMemberAccess, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { orgId, staffId } = req.params
    const { active } = req.body as { active: boolean }
    const authContext = (req as any).authContext

    if (typeof active !== 'boolean') {
      return res.status(400).json({ success: false, error: 'validation', message: 'El campo active debe ser booleano' })
    }

    // Update active status on ALL StaffVenue records of the org, con candado (hz:4f44541a:D9). La puerta (`personaDeEstaOrg`) leyó
    // membresía y rango ANTES; si SOPORTE asciende una ficha a SUPERADMIN o saca a la persona de la organización entre la puerta y
    // aquí, la escritura dejaba una baja a medias o prendía a quien ya no es de la organización. Ahora se toman la membresía (FOR
    // SHARE) y las fichas de la org (FOR UPDATE), en el mismo orden que «Removido de organización» de SOPORTE, se vuelve a mirar con
    // ELLAS y se escriben exactamente ésas. Así soporte espera, o la dueña recibe el 404 o el 403: siempre uno de los dos órdenes.
    //
    // Las fichas se vuelven a leer hasta que no aparezca otra (Codex r2 de D9): si se esperó a otra operación sobre una de ellas
    // (aceptar una invitación «a todas las sucursales»), su lectura no veía la ficha nueva que ésa creó en otra sucursal; una lectura
    // nueva ya ve todo lo que guardó. Por eso se buscan por la organización de su sucursal, no por una lista de tiendas leída antes
    // (una tienda recién duplicada cuenta). Y si Postgres la elige como víctima de un bloqueo mutuo con «Eliminar mi cuenta» o la
    // baja del equipo del CRM (que toman la ficha antes que la membresía), se repite entera.
    const esSuper = await esSuperadminDeLaSesion(authContext)
    const result = await withDeadlockRetry(
      async tx => {
        const [miembro] = await tx.$queryRaw<Array<{ isActive: boolean; role: string }>>`
          SELECT "isActive", role FROM "StaffOrganization" WHERE "staffId" = ${staffId} AND "organizationId" = ${orgId}
          FOR SHARE`
        if (!miembro?.isActive) return 'YA_NO_ES_MIEMBRO' as const
        // Apagarle las fichas a una dueña del negocio no le quita nada (hz:0817eb11:D2).
        if (!active && miembro.role === 'OWNER') return 'ES_DUENA' as const
        // Prender cuenta el tope (abajo). Su candado va ANTES de apartar las fichas, en el orden de los demás (membresía → tope →
        // fichas: aceptar, dar sucursales, «Activo» de la ficha); al revés se trababa con ellos (hz:6aeee04e:D1, Codex r1 #5). Se
        // toma sobre las sucursales donde hoy tiene una ficha apagada; una que aparezca en la relectura se suma abajo.
        if (active) {
          const apagadas = await tx.$queryRaw<Array<{ venueId: string }>>`
            SELECT sv."venueId" FROM "StaffVenue" sv
            JOIN "Venue" v ON v.id = sv."venueId"
            WHERE sv."staffId" = ${staffId} AND v."organizationId" = ${orgId} AND NOT sv.active`
          await lockSeatCap(
            tx,
            apagadas.map(f => f.venueId),
          )
        }
        const tomarFichas = () => tx.$queryRaw<Array<{ id: string; role: StaffRole; active: boolean; venueId: string }>>`
          SELECT sv.id, sv.role, sv.active, sv."venueId" FROM "StaffVenue" sv
          JOIN "Venue" v ON v.id = sv."venueId"
          WHERE sv."staffId" = ${staffId} AND v."organizationId" = ${orgId}
          ORDER BY sv.id
          FOR UPDATE OF sv`
        let fichas = await tomarFichas()
        // ponytail: a la 5.ª vuelta sigue con lo último leído (cinco operaciones creándole fichas a la vez); si pasa, candado por persona.
        for (let vuelta = 0; vuelta < 5; vuelta += 1) {
          const otraVez = await tomarFichas()
          const mismas = otraVez.length === fichas.length && otraVez.every((f, i) => f.id === fichas[i].id)
          fichas = otraVez
          if (mismas) break
        }
        // Fuera del SUPERADMIN, nunca una ficha SUPERADMIN, prendida o apagada (D4 y D1, Codex r4).
        if (!esSuper && fichas.some(f => f.role === StaffRole.SUPERADMIN)) return 'RANGO_MAYOR' as const
        // Prender ocupa un lugar del plan en cada sucursal donde estaba apagada: se cuenta bajo el candado del tope, como invitar y
        // «Activo» de la ficha (hz:6aeee04e:D1). Si una está llena, 403 SEAT_CAP_REACHED y no se prende ninguna.
        // ponytail: si la relectura trae una ficha apagada que la prelectura no vio, su candado se toma tarde (fuera de orden); un
        // cruce ahí sale 40P01 y withDeadlockRetry lo repite.
        if (active) {
          const ganan = fichas.filter(f => !f.active && f.role !== StaffRole.SUPERADMIN).map(f => f.venueId)
          if (ganan.length) {
            await lockSeatCap(tx, ganan)
            await assertCanAddSeatsBulk(ganan, { db: tx })
          }
        }
        // Prender o apagar a mano quita la marca de «suspendida por cupo» (como «Equipo» de la sucursal): si no, al volver a un plan
        // de pago esa sucursal le devolvía el acceso a quien la dueña dio de baja (Codex r5 de D9).
        const { count } = await tx.staffVenue.updateMany({
          where: { id: { in: fichas.map(f => f.id) } },
          data: { active, deactivatedBySeatCap: false },
        })
        // Dentro de la transacción (Codex r3 de D9, #2): si esta lectura falla, no queda guardado nada y la dueña no ve «error»
        // sobre algo que sí se guardó.
        const cuenta = active ? await tx.staff.findUnique({ where: { id: staffId }, select: { active: true } }) : null
        return { count, accountActive: active ? (cuenta?.active ?? null) : null }
      },
      { etiqueta: 'org-team' },
    )
    if (result === 'YA_NO_ES_MIEMBRO') {
      return res.status(404).json({ success: false, error: 'not_found', message: 'Esta persona ya no es parte de este negocio.' })
    }
    if (result === 'RANGO_MAYOR') return res.status(403).json(RANGO_MAYOR)
    if (result === 'ES_DUENA') return res.status(409).json({ success: false, error: 'org_owner', message: MENSAJE_ES_DUENA })

    // 🔴 Este botón gobierna las MEMBRESÍAS de esta organización, nunca `Staff.active`.
    // Y no es un olvido: la misma persona puede trabajar en otras organizaciones, así que
    // apagar su cuenta desde aquí le tumbaría el acceso en negocios que no son de este
    // dueño. Lo que sí se puede —y faltaba— es DECIR que encender la membresía no alcanza
    // cuando la cuenta está desactivada a nivel plataforma: mientras callaba, un operador
    // apretó este botón creyendo que resolvía un «Pin Incorrecto» que sólo soporte podía
    // resolver (Asana 1218125347443126).
    const { accountActive } = result
    const warning =
      accountActive === false
        ? 'Las sucursales quedaron activas, pero la cuenta de este usuario está desactivada a nivel plataforma y no podrá iniciar sesión ' +
          '(la terminal dirá «Pin Incorrecto» aunque el PIN sea correcto). Reactivar la cuenta lo hace soporte de Avoqado.'
        : null

    logAction({
      staffId: authContext?.userId || null,
      venueId: null,
      action: active ? 'STAFF_ACTIVATED' : 'STAFF_DEACTIVATED',
      entity: 'Staff',
      entityId: staffId,
      data: { orgId, active, venuesUpdated: result.count, accountActive },
    })

    res.json({
      success: true,
      data: {
        message: `Staff ${active ? 'activated' : 'deactivated'} across all venues`,
        active,
        venuesUpdated: result.count,
        accountActive,
        warning,
      },
    })
  } catch (error) {
    next(error)
  }
})

/**
 * PATCH /dashboard/organizations/:orgId/team/:staffId/venues
 * Sync venue assignments for a staff member within the organization.
 * Body: { venueIds: string[] }
 * Adds new assignments, deactivates removed ones (soft-delete).
 *
 * 🔴 Con `requireOrgOwner` (OWNER de UNA sucursal) y sin más reglas, el dueño de la
 * tienda A se agregaba la B como OWNER, tocaba al dueño de la org o reactivaba a alguien dado de baja (auditoría de
 * Codex, 15-oct, P1-4). Ahora aplica las MISMAS reglas que la puerta de la sucursal (`revisarCambioDeSucursales`):
 * al dueño de la org sólo lo toca el dueño de la org (comprobación estricta), nadie toca un rol mayor, nadie se quita
 * su último acceso ni se da sucursales (salvo el dueño de la org), y no se reactiva a nadie dado de baja. Desde D4
 * (hz:4f44541a:D4) la puerta es `orgTeamAccess`: sólo la dueña de la org o un superadmin de verdad.
 * Fijado en tests/unit/routes/storesAnalysis.writes.routes.test.ts.
 */
router.patch('/team/:staffId/venues', orgTeamMemberAccess, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { orgId, staffId } = req.params
    const { venueIds } = req.body as { venueIds: string[] }
    const authContext = (req as any).authContext

    if (!Array.isArray(venueIds)) {
      return res.status(400).json({ success: false, error: 'validation', message: 'venueIds debe ser un arreglo' })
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

    // ── Quién puede tocar a quién (ANTES de escribir) — las mismas reglas que la puerta de la sucursal ──
    // `orgTeamAccess` ya garantizó que actúa la dueña de ESTA org (o un superadmin real): ése es su nivel.
    const rechazo = await revisarCambioDeSucursales({
      orgId,
      staffId,
      sesion: authContext,
      nivelDelActorEnSucursal: (await esSuperadminDeLaSesion(authContext)) ? ROLE_HIERARCHY.SUPERADMIN : ROLE_HIERARCHY.OWNER,
      filasDelObjetivo: currentAssignments,
      sucursalesPedidas: validVenueIds,
      rolQueSeDa: currentAssignments.find(a => a.active)?.role || 'VIEWER', // el mismo que da el upsert de abajo
    })
    if (rechazo) return res.status(rechazo.status).json(rechazo.body)

    // ── Safety checks before removing venues ──
    if (toRemove.length > 0) {
      // 1. Check for active TimeEntries (check-ins without checkout)
      const activeTimeEntries = await prisma.timeEntry.findMany({
        where: {
          staffId,
          venueId: { in: toRemove },
          status: { in: ['CLOCKED_IN', 'ON_BREAK'] },
        },
        include: { venue: { select: { name: true } } },
      })
      if (activeTimeEntries.length > 0) {
        const venueNames = activeTimeEntries.map(te => te.venue.name).join(', ')
        return res.status(409).json({
          success: false,
          error: 'active_time_entry',
          message: `Este usuario tiene un turno activo en: ${venueNames}. Debe hacer checkout antes de ser reasignado.`,
        })
      }

      // 2. Check for open Shifts (cash register sessions)
      const openShifts = await prisma.shift.findMany({
        where: {
          staffId,
          venueId: { in: toRemove },
          status: 'OPEN',
        },
        include: { venue: { select: { name: true } } },
      })
      if (openShifts.length > 0) {
        const venueNames = openShifts.map(s => s.venue.name).join(', ')
        return res.status(409).json({
          success: false,
          error: 'open_shift',
          message: `Este usuario tiene un corte de caja abierto en: ${venueNames}. Debe cerrar su caja antes de ser reasignado.`,
        })
      }
    }

    // Get the user's role from any existing assignment (use as default for new assignments)
    const existingAssignment = currentAssignments.find(a => a.active)
    const defaultRole = existingAssignment?.role || 'VIEWER'

    // Add new venue assignments.
    // 🔴 Una membresía NUEVA nace sin PIN, y una que se había quitado tampoco lo recupera:
    // al desasignar se hace `pin: null` para liberar el `@@unique([venueId, pin])`, y este
    // upsert no lo repone (no puede: no sabe cuál era, y adivinar uno sería peor). El PIN
    // no se inventa aquí — se REPORTA, para que la pantalla lo pida en el momento en vez de
    // dejar una membresía muda con la que nadie puede entrar a la terminal.
    // Cada sucursal que se le da ocupa un lugar de su plan: se cuenta y se escribe bajo el candado del tope, como invitar
    // (hz:6aeee04e:D1). Si una está llena, 403 SEAT_CAP_REACHED y no se le da ninguna.
    // Sin sucursales que dar no se abre transacción (Codex r1 #7: una vacía podía esperar conexión y dar 500 al sólo quitar).
    // ponytail: 15 s para ~40 sucursales en serie (la org más grande hoy); si una org pasa de cien, escribirlas en lote.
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
            if (defaultRole !== StaffRole.SUPERADMIN) await assertCanAddSeatsBulk(ganan, { db: tx })
            const escritas = []
            for (const addVenueId of toAdd) {
              escritas.push(
                await tx.staffVenue.upsert({
                  where: { staffId_venueId: { staffId, venueId: addVenueId } },
                  update: { active: true, role: defaultRole },
                  create: { staffId, venueId: addVenueId, role: defaultRole, active: true },
                  omit: { pin: false },
                }),
              )
            }
            return escritas
          },
          // Un bloqueo mutuo con «Desactivar»/«Activar» (apartan las fichas en otro orden) se repite (Codex r2 #2 y #3).
          { etiqueta: 'org-team', timeout: 15_000 },
        )
    const addedWithoutPin: Array<{ venueId: string; venueName: string }> = []
    for (const [i, addVenueId] of toAdd.entries()) {
      const fila = filas[i]
      const venueName = orgVenues.find(v => v.id === addVenueId)?.name || addVenueId
      if (!fila?.pin) {
        addedWithoutPin.push({ venueId: addVenueId, venueName })
      }
      logAction({
        staffId: authContext?.userId || null,
        venueId: addVenueId,
        organizationId: orgId,
        action: 'VENUE_ASSIGNED',
        entity: 'Staff',
        entityId: staffId,
        data: { venueId: addVenueId, venueName, role: defaultRole },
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
        data: { venueId: removeVenueId, venueName },
      })
    }

    res.json({
      success: true,
      data: {
        added: toAdd.length,
        removed: toRemove.length,
        addedWithoutPin,
        warning:
          addedWithoutPin.length > 0
            ? `Falta ponerle un PIN en: ${addedWithoutPin.map(v => v.venueName).join(', ')}. Sin PIN no podrá iniciar sesión en la terminal de esa sucursal.`
            : null,
      },
    })
  } catch (error) {
    next(error)
  }
})

/**
 * POST /dashboard/organizations/:orgId/team/:staffId/venues/:venueId/pin/mostrar
 * «Mostrar» el PIN de una persona en UNA sucursal (hz:4f44541a:D2, rumbo B): la lista ya no lo trae. Es POST a propósito:
 * «Ver como» no pasa (impersonationGuard) y `personaDeEstaOrg` revisa el rango (el PIN de un superadmin sólo lo ve otro).
 * Cada «Mostrar» queda en la bitácora ANTES de entregar el número: si no se guarda, no sale el PIN (Codex p1 #4). La fila es
 * «clasificada» (HUMAN, con `actorStaffId` y `organizationId`, que la base no deja borrar): quién vio el PIN no se pierde
 * aunque un día se borre su cuenta (Codex r1 #4).
 */
router.post('/team/:staffId/venues/:venueId/pin/mostrar', orgTeamMemberAccess, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { orgId, staffId, venueId } = req.params
    const authContext = (req as any).authContext
    const pideUnSuperadmin = await esSuperadminDeLaSesion(authContext)
    // La misma lectura vuelve a exigir lo que revisó la puerta: si SOPORTE la saca de la organización o la asciende a
    // superadmin en ese instante, no sale el PIN (Codex p1 #5).
    const ficha = await prisma.staffVenue.findFirst({
      where: {
        staffId,
        venueId,
        venue: { organizationId: orgId },
        staff: {
          organizations: { some: { organizationId: orgId, isActive: true } },
          ...(pideUnSuperadmin ? {} : { venues: { none: { role: StaffRole.SUPERADMIN } } }),
        },
      },
      select: { pin: true, venue: { select: { name: true } } },
    })
    if (!ficha) {
      return res
        .status(404)
        .json({ success: false, error: 'not_found', message: 'Esta persona no tiene ficha en esa sucursal de tu negocio.' })
    }
    if (!ficha.pin) return res.json({ success: true, data: { pin: null } })

    const quienLoVio = authContext.userId as string
    await prisma.activityLog.create({
      data: {
        organizationId: orgId,
        venueId,
        actorType: 'HUMAN',
        staffId: quienLoVio,
        actorStaffId: quienLoVio,
        action: 'PIN_REVEALED',
        entity: 'Staff',
        entityId: staffId,
        data: { orgId, venueId, venueName: ficha.venue?.name ?? null },
      },
    })
    res.json({ success: true, data: { pin: ficha.pin } })
  } catch (error) {
    next(error)
  }
})

/**
 * PATCH /dashboard/organizations/:orgId/team/:staffId/pin
 * Set/update PIN for a staff member across all venues in this org.
 * Body: { pin: string }
 */
router.patch('/team/:staffId/pin', orgTeamMemberAccess, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { orgId, staffId } = req.params
    const { pin } = req.body as { pin: string }
    const authContext = (req as any).authContext

    // PIN nuevo: 4-10 dígitos y nunca 8 (la TPV lo toma como acceso de soporte)
    const motivoPin = typeof pin === 'string' ? motivoPinNuevoInvalido(pin) : PIN_ERROR_MESSAGE
    if (motivoPin) {
      return res.status(400).json({ success: false, error: 'validation', message: motivoPin })
    }

    // Get all org venue IDs (con su nombre: el aviso de PIN repetido dice la sucursal, nunca su clave interna; hz:c2c36bfb:D2)
    const orgVenues = await prisma.venue.findMany({
      where: { organizationId: orgId },
      select: { id: true, name: true },
    })
    const orgVenueIds = orgVenues.map(v => v.id)
    const nombreDe = (venueId: string) => orgVenues.find(v => v.id === venueId)?.name ?? 'de este negocio'

    // Check PIN uniqueness per venue — PIN must be unique within each venue (una sola consulta para todas las sucursales)
    const conflict = await prisma.staffVenue.findFirst({
      where: { venueId: { in: orgVenueIds }, pin, staffId: { not: staffId }, active: true },
      select: { venueId: true },
    })
    if (conflict) {
      return res.status(409).json({
        success: false,
        error: 'conflict',
        message: `El PIN ya está en uso en la sucursal ${nombreDe(conflict.venueId)}`,
      })
    }

    // Update PIN on ALL StaffVenue records for this staff in this org.
    // 🔴 Sólo toca las filas que YA existen: si la persona todavía no está asignada a la
    // sucursal donde va a usar la terminal, esto escribe en CERO filas. El orden correcto
    // es asignar la sucursal primero y el PIN después.
    let result: { count: number }
    try {
      result = await prisma.staffVenue.updateMany({
        where: {
          staffId,
          venueId: { in: orgVenueIds },
        },
        data: { pin },
      })
    } catch (e: any) {
      if (e?.code !== 'P2002') throw e
      // hz:c2c36bfb:D2: la llave es única por sucursal también entre fichas dadas de baja (@@unique([venueId, pin])). Antes era un
      // 500; ahora un 409 que dice dónde. El PIN de una baja NO se libera aquí (founder, 15-dic, «A»: sólo lo que pide la tarjeta).
      const quien = await prisma.staffVenue.findFirst({
        where: { venueId: { in: orgVenueIds }, pin, staffId: { not: staffId } },
        select: { venueId: true, active: true },
      })
      return res.status(409).json({
        success: false,
        error: 'conflict',
        message: !quien
          ? 'El PIN ya está en uso en una de sus sucursales'
          : quien.active
            ? `El PIN ya está en uso en la sucursal ${nombreDe(quien.venueId)}`
            : `El PIN lo conserva una persona dada de baja en la sucursal ${nombreDe(quien.venueId)}. Elige otro.`,
      })
    }

    // 🔴 Un 200 que no dice CUÁNTAS sucursales tocó es un 200 mudo: cero se ve igual que
    // cincuenta y cinco. Ese silencio es lo que dejó a un operador cambiando el PIN dos
    // veces sin que llegara a la tienda donde estaba la terminal (Asana 1218125347443126).
    const warning =
      result.count === 0
        ? 'El PIN no se aplicó en ninguna sucursal: este usuario todavía no está asignado a ninguna. Asígnale primero su sucursal y vuelve a poner el PIN.'
        : null

    // hz:30834177:D1: una fila por sucursal tocada, con su venueId: la bitácora de cada tienda filtra por venueId y una fila
    // sin sucursal no salía ahí. Mismo formato que el cambio de PIN desde «Equipo» de la sucursal; nunca el PIN en `data`.
    const tocadas =
      result.count > 0
        ? await prisma.staffVenue.findMany({
            where: { staffId, venueId: { in: orgVenueIds }, pin },
            select: { venueId: true, staff: { select: { firstName: true, lastName: true } } },
            take: orgVenueIds.length,
          })
        : []
    const filas = tocadas.length > 0 ? tocadas.map(t => t.venueId) : [null]
    const nombre = tocadas[0]?.staff ? `${tocadas[0].staff.firstName} ${tocadas[0].staff.lastName}`.trim() : undefined
    for (const venueId of filas) {
      logAction({
        staffId: authContext?.userId || null,
        venueId,
        organizationId: orgId,
        action: 'PIN_UPDATED',
        entity: 'Staff',
        entityId: staffId,
        data: { orgId, venuesUpdated: result.count, ...(nombre ? { nombre } : {}) },
      })
    }

    res.json({
      success: true,
      data: {
        message: result.count === 0 ? 'PIN not applied: no venue assignments' : 'PIN updated across all venues',
        venuesUpdated: result.count,
        warning,
      },
    })
  } catch (error) {
    next(error)
  }
})

/**
 * PATCH /dashboard/organizations/:orgId/team/:staffId/employee-code
 * Set/clear the free-text employee code for a staff member.
 *
 * Used by white-label orgs (e.g. PlayTelecom) that assign internal IDs to
 * promoters and supervisors. The field is org-agnostic on the Staff model
 * (single column), so a staff member who belongs to multiple orgs would
 * share one code — fine for current usage where these staff are exclusive
 * to one org.
 *
 * Body: { employeeCode: string | null } — null/empty clears the code.
 */
router.patch('/team/:staffId/employee-code', orgTeamMemberAccess, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { orgId, staffId } = req.params
    const { employeeCode } = req.body as { employeeCode: string | null | undefined }
    const authContext = (req as any).authContext

    // Miembro vigente de esta org y sin rango mayor: `personaDeEstaOrg`.
    // Normalize: trim and treat empty string as null. No format/length
    // enforcement at the API layer — the schema column is freeform String?.
    const normalized = typeof employeeCode === 'string' ? employeeCode.trim() : null
    const value = normalized && normalized.length > 0 ? normalized : null

    await prisma.staff.update({
      where: { id: staffId },
      data: { employeeCode: value },
    })

    logAction({
      staffId: authContext?.userId || null,
      venueId: null,
      action: 'EMPLOYEE_CODE_UPDATED',
      entity: 'Staff',
      entityId: staffId,
      data: { orgId, employeeCode: value },
    })

    res.json({ success: true, data: { employeeCode: value } })
  } catch (error) {
    next(error)
  }
})

/**
 * POST /dashboard/organizations/:orgId/team/:staffId/reset-password
 * Manda al correo del empleado un enlace para elegir una contraseña nueva (decisión B, 24-sep).
 */
router.post('/team/:staffId/reset-password', orgTeamMemberAccess, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { orgId, staffId } = req.params
    const authContext = (req as any).authContext

    // La bitácora la escribe el servicio (con la organización en su columna).
    const result = await organizationDashboardService.resetUserPassword(orgId, staffId, authContext?.userId)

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
 * GET /dashboard/organizations/:orgId/team/:staffId/activity
 * Returns activity log entries for a specific staff member across all org venues.
 */
router.get('/team/:staffId/activity', orgTeamMemberAccess, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { orgId, staffId } = req.params

    // Get all org venue IDs to query activity across all venues
    const orgVenues = await prisma.venue.findMany({
      where: { organizationId: orgId },
      select: { id: true },
    })
    const orgVenueIds = orgVenues.map(v => v.id)

    // Sólo lo de ESTA organización (Codex r1 de D4, #8): antes entraba todo evento sin sucursal de la persona, también los
    // de otra organización donde trabaja. Las escrituras viejas de esta pantalla no llevan `organizationId`, pero sí
    // `data.orgId`; las de soporte (alta, puesto y baja de la org) llevan `data.organizationId` (Codex r2). Un evento global
    // sin organización (p. ej. `STAFF_UPDATED`) ya no sale: no hay dato fiable de a qué organización pertenece.
    const logs = await prisma.activityLog.findMany({
      take: 50,
      where: {
        entity: 'Staff',
        entityId: staffId,
        OR: [
          { organizationId: orgId },
          { organizationId: null, venueId: { in: orgVenueIds } },
          { organizationId: null, venueId: null, data: { path: ['orgId'], equals: orgId } },
          { organizationId: null, venueId: null, data: { path: ['organizationId'], equals: orgId } },
        ],
      },
      include: {
        staff: {
          select: { firstName: true, lastName: true },
        },
      },
      orderBy: { createdAt: 'desc' },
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

/**
 * GET /dashboard/organizations/:orgId/zones
 * Get zones for the org (for venue grouping in UI).
 */
router.get('/zones', orgSettingsReadAccess, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { orgId } = req.params

    const zones = await prisma.zone.findMany({
      where: { organizationId: orgId },
      include: {
        venues: {
          select: { id: true, name: true, slug: true },
        },
      },
      orderBy: { name: 'asc' },
    })

    res.json({ success: true, data: zones })
  } catch (error) {
    next(error)
  }
})

export default router
