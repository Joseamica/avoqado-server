import crypto from 'crypto'
import { Prisma, type StaffRole } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { getUserAccess } from '@/services/access/access.service'
import { venueHasFeatureAccess, venueHasCommissionsAccess } from '@/services/access/basePlan.service'
import { repartosPublicados } from '@/services/access/repartosDeLaOferta'
import { planMinimoDe, repartoVigente } from '@/services/access/repartoDePlanes'
import { nombresDeLosPlanes, vigenteV2ParaMostrar } from '@/services/billing/nombresDeLosPlanes'
import { PLANES_LIBRES_LISTOS } from '@/services/billing/planesLibresListos'
import { planQueLaTrae } from '@/mcp/planGate'
import { moduleService, type ModuleCode } from '@/services/modules/module.service'
import { isActiveSuperAdmin } from '@/mcp/scope'
import { BadRequestError, ForbiddenError } from '@/errors/AppError'
import { assertSupportPrincipal } from './link.service'
import type { PlanDeLaNegativa } from './data/texts'

export interface HelpContext {
  staffId: string
  orgId: string
  venueId: string
}
export interface HelpGate {
  featureCode?: string
  gateKind?: 'FEATURE' | 'MODULE' | 'COMMISSIONS'
  activationKey?: string
}
export interface HelpAccess {
  permissions: string[]
  features: Record<string, { included: boolean; enabled: boolean }>
  activations: Record<string, boolean>
  fingerprint: string
  /** El puesto de la persona en ESA sucursal (UserAccess.role). No entra a `fingerprint`: la fase 1 compara esa huella tal cual. */
  role: StaffRole
  /** Sólo de las funciones con candado de plan que el negocio NO tiene: el nombre del plan mínimo de la VIGENTE, o null si ya ningún plan la trae. Es para el texto de la negativa; no entra a `fingerprint`. */
  planMinimoPorFuncion?: Record<string, PlanDeLaNegativa>
}
export async function resolveHelpAccess(
  context: HelpContext | null,
  gates: HelpGate[] = [],
  db: Prisma.TransactionClient = prisma,
): Promise<HelpAccess | null> {
  if (!context) return null
  await assertSupportPrincipal(context.staffId, undefined, db)
  const [venue, membership, superAdmin] = await Promise.all([
    db.venue.findUnique({ where: { id: context.venueId }, select: { organizationId: true } }),
    db.staffOrganization.findUnique({ where: { staffId_organizationId: { staffId: context.staffId, organizationId: context.orgId } } }),
    isActiveSuperAdmin(context.staffId, db),
  ])
  if (!venue || venue.organizationId !== context.orgId || (!superAdmin && membership && (!membership.isActive || membership.leftAt)))
    throw new ForbiddenError('Ya no tienes acceso a esa sucursal. Usa la ayuda pública.', 'SUPPORT_ACCESS_REVOKED')
  // No cache crosses requests, generation or delivery boundaries.
  const access = await getUserAccess(context.staffId, context.venueId, undefined, undefined, db)
  if (access.organizationId !== context.orgId) throw new ForbiddenError('Vuelve a seleccionar tu sucursal.', 'SUPPORT_ACCESS_REVOKED')
  const features: HelpAccess['features'] = {}
  const activations: HelpAccess['activations'] = {}
  const allowedActivations = new Set([
    'enableShifts',
    'cashReconciliationEnabled',
    'trackInventory',
    'allowReservations',
    'attendanceEnabled',
    'rotatingShiftsEnabled',
    'exchangesEnabled',
  ])
  const planMinimoPorFuncion: Record<string, PlanDeLaNegativa> = {}
  // Ola r6 (H): con planes libres (el interruptor y una v2 vigente), el plan que la compra le vendería a ESTE negocio; si no, lo de hoy.
  let conPlanesLibres: Promise<boolean> | undefined
  const planesLibres = () => (conPlanesLibres ??= (async () => PLANES_LIBRES_LISTOS && (await vigenteV2ParaMostrar()) !== null)())
  const settings = gates.some(g => g.activationKey) ? await db.venueSettings.findUnique({ where: { venueId: context.venueId } }) : null
  for (const gate of gates) {
    if (gate.activationKey)
      activations[gate.activationKey] =
        allowedActivations.has(gate.activationKey) &&
        !!settings &&
        (settings as unknown as Record<string, unknown>)[gate.activationKey] === true
    if (!gate.featureCode) continue
    const included =
      gate.gateKind === 'FEATURE'
        ? await venueHasFeatureAccess(context.venueId, gate.featureCode)
        : gate.gateKind === 'MODULE'
          ? await moduleService.isModuleEnabled(context.venueId, gate.featureCode as ModuleCode)
          : gate.gateKind === 'COMMISSIONS'
            ? await venueHasCommissionsAccess(context.venueId)
            : false
    const activated = gate.activationKey ? activations[gate.activationKey] : true
    features[gate.featureCode] = { included, enabled: included && activated }
    if (!included && gate.gateKind === 'FEATURE') {
      // La vigente (caché de 30 s de la oferta), no una lista escrita a mano: el founder cambia qué plan trae cada función.
      // Sólo adorna el texto de la negativa: si la oferta no se puede leer, queda sin llenar (texto fijo) y se registra.
      try {
        if (await planesLibres()) {
          const plan = await planQueLaTrae(gate.featureCode, context.venueId)
          if (plan !== undefined)
            planMinimoPorFuncion[gate.featureCode] =
              plan === null ? null : plan === 'ESCRIBENOS' || plan.gratis ? { escribenos: true } : plan.nombre
        } else {
          const minimo = planMinimoDe(repartoVigente(await repartosPublicados()), gate.featureCode)
          planMinimoPorFuncion[gate.featureCode] = minimo ? (await nombresDeLosPlanes())[minimo] : null
        }
      } catch (error) {
        logger.warn('resolveHelpAccess: no se pudo leer el plan mínimo de la vigente; la negativa lleva el texto fijo', {
          featureCode: gate.featureCode,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }
  const permissions = [...access.corePermissions].sort()
  const fingerprint = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        ...context,
        permissions,
        features,
        activations,
        whiteLabel: access.whiteLabelEnabled,
        featureAccess: access.featureAccess,
      }),
    )
    .digest('hex')
  return { permissions, features, activations, fingerprint, role: access.role, planMinimoPorFuncion }
}

export async function listSupportVenues(
  staffId: string,
  options: { limit?: number; search?: string; cursor?: string; venueId?: string },
  db: Prisma.TransactionClient = prisma,
) {
  await assertSupportPrincipal(staffId, undefined, db)
  const limit = Math.max(1, Math.min(100, Number.isFinite(options.limit) ? Math.floor(options.limit!) : 50))
  const superAdmin = await isActiveSuperAdmin(staffId, db)
  const where: Prisma.VenueWhereInput = {
    ...(options.venueId ? { id: options.venueId } : {}),
    status: { notIn: ['CLOSED', 'LIVE_DEMO'] },
    ...(options.search ? { name: { contains: options.search.slice(0, 200), mode: 'insensitive' as const } } : {}),
    ...(!superAdmin
      ? {
          organization: { staffOrganizations: { none: { staffId, OR: [{ isActive: false }, { leftAt: { not: null } }] } } },
          OR: [
            { staff: { some: { staffId, active: true } } },
            // T-B40: like the panel (getAuthStatus in auth.dashboard.controller.ts), a direct assignment shows the venue whatever its
            // state. One inherited as owner of the organization shows only while `active` (suspending a venue sets it false); the panel
            // does show that one while suspended, so its owner can reactivate it (hz:627e2d60:D8), and the assistant still doesn't.
            {
              active: true,
              organization: { staffOrganizations: { some: { staffId, role: 'OWNER', isActive: true, leftAt: null } } },
            },
          ],
        }
      : {}),
  }
  let after: Prisma.VenueWhereInput = {}
  if (options.cursor) {
    const cursor = await db.venue.findFirst({ where: { AND: [where, { id: options.cursor }] }, select: { id: true, name: true } })
    if (!cursor) throw new BadRequestError('La página de sucursales venció. Vuelve a buscar.', 'SUPPORT_CURSOR_INVALID')
    after = { OR: [{ name: { gt: cursor.name } }, { name: cursor.name, id: { gt: cursor.id } }] }
  }
  const [total, rows] = await Promise.all([
    db.venue.count({ where }),
    db.venue.findMany({
      where: { AND: [where, after] },
      take: limit + 1,
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      select: { id: true, name: true, organizationId: true },
    }),
  ])
  const items = rows.slice(0, limit)
  return { items, total, nextCursor: rows.length > limit ? items[items.length - 1].id : null }
}
