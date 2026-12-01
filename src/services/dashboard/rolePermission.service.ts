import prisma from '../../utils/prismaClient'
import { BadRequestError, ForbiddenError, NotFoundError } from '../../errors/AppError'
import { StaffRole } from '@prisma/client'
import {
  DEFAULT_PERMISSIONS,
  canModifyRole,
  MODIFIABLE_ROLES_BY_LEVEL,
  CRITICAL_PERMISSIONS,
  ROLE_HIERARCHY,
  validatePermissionFormat,
  expandWildcards,
  hasPermission,
  getEffectiveRolePermissions,
  permissionListGrants,
  getAllIndividualPermissions,
  PERMISSION_DEPENDENCIES,
} from '../../lib/permissions'
import logger from '@/config/logger'

/** Lo que sólo puede dar quien ya lo tiene: el comodín global y el espacio `system:*` del superadmin. */
const PERMISOS_SENSIBLES = ['*:*', 'system:manage', 'system:config', 'system:test']
import { logAction } from './activity-log.service'

/**
 * Get custom role permissions for a specific role in a venue
 * Returns null if no custom permissions are set (uses defaults)
 */
export async function getRolePermissions(venueId: string, role: StaffRole) {
  const rolePermission = await prisma.venueRolePermission.findUnique({
    where: {
      venueId_role: {
        venueId,
        role,
      },
    },
    include: {
      modifier: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
        },
      },
    },
  })

  return rolePermission
}

/**
 * Get all role permissions for a venue
 * Returns both custom and default permissions for each role
 */
export async function getAllRolePermissions(venueId: string) {
  // Verify venue exists
  const venue = await prisma.venue.findUnique({
    where: { id: venueId },
  })

  if (!venue) {
    throw new NotFoundError('Venue not found')
  }

  // Get custom permissions and staff counts per role in parallel
  const [customPermissions, staffCounts] = await Promise.all([
    prisma.venueRolePermission.findMany({
      where: { venueId },
      include: {
        modifier: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
          },
        },
      },
    }),
    prisma.staffVenue.groupBy({
      by: ['role'],
      where: { venueId, active: true },
      _count: { role: true },
    }),
  ])

  // Build a map of role -> count
  const staffCountMap = new Map(staffCounts.map(sc => [sc.role, sc._count.role]))

  // Build response with all roles
  const roles = Object.values(StaffRole)
  return roles.map(role => {
    const custom = customPermissions.find(cp => cp.role === role)

    // 🔴 Se devuelven los permisos EFECTIVOS, no la lista cruda guardada.
    //
    // Antes esto mandaba `custom.permissions` tal cual cuando el venue tenía fila propia. Y
    // como ese campo es ADITIVO —se suma a los de fábrica, no los reemplaza—, la pantalla
    // mentía: un venue que guardó `['menu:read']` veía UNA casilla marcada mientras su rol
    // tenía en realidad los ~50 de fábrica más ésa. El admin creía haber recortado el rol y
    // no había recortado nada.
    //
    // `getEffectiveRolePermissions` es la MISMA función con la que el backend autoriza, así
    // que lo que se pinta es exactamente lo que el rol puede hacer — exclusiones incluidas.
    const rawPermissions = getEffectiveRolePermissions(role, custom?.permissions ?? null, custom?.deniedPermissions ?? null)

    // Expand wildcards to individual permissions for frontend display
    const expandedPermissions = expandWildcards(rawPermissions)

    return {
      role,
      permissions: expandedPermissions,
      // Lo que este venue QUITÓ explícitamente. La pantalla lo necesita para distinguir
      // "nunca lo tuvo" de "se lo quitaron", y para no re-mandarlo como si fuera nuevo.
      deniedPermissions: (custom?.deniedPermissions as string[] | undefined) ?? [],
      isCustom: !!custom,
      modifiedBy: custom?.modifier || null,
      modifiedAt: custom?.updatedAt || null,
      staffCount: staffCountMap.get(role) || 0,
    }
  })
}

/**
 * Update permissions for a specific role in a venue
 * Includes validation for hierarchy and self-lockout protection
 */
export async function updateRolePermissions(
  venueId: string,
  role: StaffRole,
  permissions: string[],
  modifiedById: string,
  modifierRole: StaffRole,
  /**
   * Lo que este venue QUITA. Va aparte de `permissions` porque ese campo es ADITIVO a
   * propósito —así un venue que personalizó hace meses sigue recibiendo los permisos que
   * la plataforma agregue después—, y con él solo era IMPOSIBLE quitar: el dashboard
   * prometía reemplazo y el backend hacía suma. Ver `getEffectiveRolePermissions`.
   */
  deniedPermissions: string[] = [],
  /**
   * Lo que el rol tenía guardado antes (camino de `guardarCambiosDeCasillas`). Con esto el candado de escalamiento mira lo
   * que el rol GANA de verdad, no las líneas que sólo se reenvían.
   */
  antes?: { lineas: string[]; negadas: string[] },
) {
  // 1. Verify venue exists
  const venue = await prisma.venue.findUnique({
    where: { id: venueId },
  })

  if (!venue) {
    throw new NotFoundError('Venue not found')
  }

  // 2. Verify modifier exists
  const modifier = await prisma.staff.findUnique({
    where: { id: modifiedById },
  })

  if (!modifier) {
    throw new NotFoundError('Modifier staff not found')
  }

  // 3. Check hierarchy: can modifier modify target role?
  if (!canModifyRole(modifierRole, role)) {
    throw new ForbiddenError(
      `${modifierRole} cannot modify permissions for ${role}. ` +
        `You can only modify: ${MODIFIABLE_ROLES_BY_LEVEL[modifierRole].join(', ')}`,
    )
  }

  // 3b. Privilege-escalation guard: a modifier may not GRANT an elevated permission
  // they do not themselves hold. Scoped to the escalation-sensitive tier — the
  // global wildcard `*:*` and the `system:*` namespace that gates
  // /dashboard/superadmin/* — because ordinary role defaults are NOT strict
  // supersets of one another (e.g. MANAGER holds `tpv-payments:pay-later` that
  // OWNER's defaults omit), so a blanket subset check would wrongly block
  // legitimate edits. Without this an ADMIN could add `system:manage`/`*:*` to a
  // role and then reach the superadmin API. Only SUPERADMIN holds `*:*`, so only
  // they can grant these. NOTE: `modifierRole` MUST be the caller's role resolved
  // for THIS venue (controller passes req.resolvedRole), not their raw JWT role.
  // 🔴 Con lo que el negocio le QUITÓ al rol del que edita (`deniedPermissions`), igual que `checkPermission`: un
  // permiso retirado ya no es suyo y no lo puede otorgar (hermano del P1 #2 de Codex en B3b, el PIN que lo ignoraba).
  const modifierPermRow = await prisma.venueRolePermission.findUnique({
    where: { venueId_role: { venueId, role: modifierRole } },
    select: { permissions: true, deniedPermissions: true },
  })
  const modifierCustomPerms = (modifierPermRow?.permissions as string[] | undefined) ?? null
  const modifierDeniedPerms = (modifierPermRow?.deniedPermissions as string[] | undefined) ?? null
  const isEscalationSensitive = (p: string) => p === '*:*' || p.startsWith('system:')
  const candidatos = antes
    ? (() => {
        const efectivosAntes = getEffectiveRolePermissions(role, antes.lineas, antes.negadas)
        const efectivosDespues = getEffectiveRolePermissions(role, permissions, deniedPermissions)
        const ganados = PERMISOS_SENSIBLES.filter(
          p => permissionListGrants(efectivosDespues, p) && !permissionListGrants(efectivosAntes, p),
        )
        // Y toda línea sensible NUEVA, aunque una negación vieja deje el sistema apagado (Codex r3 #4).
        const nuevas = permissions.filter(p => isEscalationSensitive(p) && !antes.lineas.includes(p))
        return [...new Set([...nuevas, ...ganados])]
      })()
    : permissions.filter(isEscalationSensitive)
  const escalatedPermissions = candidatos.filter(p => !hasPermission(modifierRole, modifierCustomPerms, p, modifierDeniedPerms))
  if (escalatedPermissions.length > 0) {
    throw new ForbiddenError(`No puedes otorgar permisos que tú no posees: ${escalatedPermissions.join(', ')}`)
  }

  // 4. Self-lockout protection: if modifying own role, ensure critical permissions remain.
  // 🔴 Sobre lo EFECTIVO (de fábrica + líneas − negaciones), no sobre la lista enviada: el editor ya no reenvía lo que el
  // rol trae de fábrica, y una línea crítica escrita pero negada tampoco cuenta (hz:e255fb63:D3).
  if (modifierRole === role) {
    const efectivos = getEffectiveRolePermissions(role, permissions, deniedPermissions)
    const missingCritical = CRITICAL_PERMISSIONS.filter(cp => !permissionListGrants(efectivos, cp))

    if (missingCritical.length > 0) {
      throw new BadRequestError(
        `Cannot remove critical permissions from your own role: ${missingCritical.join(', ')}. ` +
          `This would lock you out of the settings.`,
      )
    }
  }

  // 5. Override mode protection: prevent privilege escalation
  // If target role is wildcard (OWNER/ADMIN/SUPERADMIN) and permissions are being restricted,
  // ensure modifier has sufficient hierarchy level
  const defaultPerms = DEFAULT_PERMISSIONS[role] || []
  const isWildcardRole = defaultPerms.includes('*:*')
  const isOverrideMode = isWildcardRole && !permissions.includes('*:*')

  if (isOverrideMode) {
    // Verify modifier can handle override mode for this role
    const modifierLevel = ROLE_HIERARCHY[modifierRole] || 0
    const targetLevel = ROLE_HIERARCHY[role] || 0

    // Extra validation: ensure modifier is same level or higher
    if (modifierLevel < targetLevel) {
      throw new ForbiddenError(
        `${modifierRole} cannot use override mode to restrict ${role} permissions. ` +
          `Override mode for wildcard roles requires equal or higher hierarchy level.`,
      )
    }

    // Log override mode usage for audit trail
    logger.info(`Override mode activated for ${role} in venue ${venueId}`, {
      venueId,
      role,
      modifiedById,
      modifierRole,
      permissionsCount: permissions.length,
      message: 'Wildcard role permissions replaced with custom permissions (override mode)',
    })
  }

  // 6. Validate permission format and detect unknown permissions
  const invalidPermissions: string[] = []
  const unknownPermissions: string[] = []

  permissions.forEach(p => {
    const validationError = validatePermissionFormat(p)
    if (validationError) {
      // Check if it's a format error or just unknown permission
      // Valid formats: "resource:action" (2 parts) or "resource:action:subaction" (3 parts)
      const parts = p.split(':')
      const hasValidFormat = (parts.length === 2 || parts.length === 3) && parts.every(part => part.length > 0)
      if (!hasValidFormat) {
        invalidPermissions.push(p)
      } else {
        unknownPermissions.push(p)
      }
    }
  })

  // Block invalid formats (critical error)
  if (invalidPermissions.length > 0) {
    throw new BadRequestError(
      `Invalid permission format: ${invalidPermissions.join(', ')}. Expected format: "resource:action" or "resource:action:subaction"`,
    )
  }

  // Warn about unknown permissions (may be typos, but don't block)
  if (unknownPermissions.length > 0) {
    logger.warn(`Unknown permissions detected for role ${role} in venue ${venueId}`, {
      venueId,
      role,
      unknownPermissions,
      modifiedById,
      message: 'These permissions may be typos or deprecated. Please verify.',
    })
  }

  // 7. Check if reverting to defaults (same as default permissions)
  const defaultPermissions = DEFAULT_PERMISSIONS[role] || []
  // Con negaciones NO es «lo de fábrica»: borrar la fila las perdería.
  const isSameAsDefault =
    deniedPermissions.length === 0 &&
    permissions.length === defaultPermissions.length &&
    permissions.every(p => defaultPermissions.includes(p))

  // If same as default, delete custom permissions (revert to defaults)
  if (isSameAsDefault) {
    await prisma.venueRolePermission.deleteMany({
      where: {
        venueId,
        role,
      },
    })

    logAction({
      staffId: modifiedById,
      venueId,
      action: 'ROLE_PERMISSIONS_UPDATED',
      entity: 'VenueRolePermission',
      data: { role, permissionCount: permissions.length },
    })

    logger.info(`Reverted ${role} permissions to defaults for venue ${venueId}`, {
      venueId,
      role,
      modifiedById,
    })

    return {
      role,
      permissions: expandWildcards(defaultPermissions),
      isCustom: false,
    }
  }

  // 8. Upsert custom permissions
  const rolePermission = await prisma.venueRolePermission.upsert({
    where: {
      venueId_role: {
        venueId,
        role,
      },
    },
    create: {
      venueId,
      role,
      permissions,
      deniedPermissions,
      modifiedBy: modifiedById,
    },
    update: {
      permissions,
      deniedPermissions,
      modifiedBy: modifiedById,
    },
    include: {
      modifier: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
        },
      },
    },
  })

  logAction({
    staffId: modifiedById,
    venueId,
    action: 'ROLE_PERMISSIONS_UPDATED',
    entity: 'VenueRolePermission',
    data: { role, permissionCount: permissions.length },
  })

  logger.info(`Updated ${role} permissions for venue ${venueId}`, {
    venueId,
    role,
    permissionsCount: permissions.length,
    modifiedById,
  })

  return {
    role: rolePermission.role,
    permissions: rolePermission.permissions,
    isCustom: true,
    modifiedBy: rolePermission.modifier,
    modifiedAt: rolePermission.updatedAt,
  }
}

export interface CambiosDeCasillas {
  /** Casillas que el admin marcó (y `*:*` si prendió «Acceso total»). */
  marcar: string[]
  /** Casillas que desmarcó. */
  desmarcar: string[]
}

/**
 * Aplica SÓLO los cambios de casillas del editor sobre lo GUARDADO del rol (tarjeta hz:e255fb63:D3).
 *
 * 🔴 Antes el editor mandaba todo lo marcado como líneas sueltas. Cada línea arrastra sus dependencias y
 * `getEffectiveRolePermissions` resuelve OTRA VEZ después de restar las negaciones: una casilla que ya venía de fábrica o
 * de un comodín (`area-tickets:checkout`, `orders:update`) revivía lo que el dueño había quitado (`payments:create`,
 * `inventory:read`), y un `*:*` guardado se volvía una lista finita. Aquí se mide todo con el MISMO evaluador con el que
 * se autoriza:
 * - lo marcado deja de estar negado, y sólo se escribe como línea si así no basta (marcarlo trae lo que incluye: 18-ago);
 * - lo desmarcado pierde su línea y se niega si el rol lo seguiría teniendo;
 * - lo que sigue marcado y se perdería (venía incluido en una línea que se quitó, o en algo que se negó) se conserva como
 *   línea, salvo que conservarlo reviva algo que el dueño había quitado y no volvió a marcar.
 *
 * `revividos`: lo que estaba quitado (y no era efectivo) que el resultado vuelve a conceder sin que ninguna casilla recién
 * marcada lo traiga. Pasa cuando una negación nueva abre un comodín y sus piezas lo incluyen (regla del 18-ago); quien
 * guarda lo rechaza en vez de concederlo callado.
 */
export function aplicarCambiosDeCasillas(
  role: StaffRole,
  lineas: string[],
  negadas: string[],
  { marcar, desmarcar }: CambiosDeCasillas,
): { permissions: string[]; deniedPermissions: string[]; revividos: string[] } {
  const L = new Set(lineas)
  const N = new Set(negadas)
  const efectivos = () => getEffectiveRolePermissions(role, [...L], [...N])
  const antes = getEffectiveRolePermissions(role, lineas, negadas)
  // Lo que traen las casillas marcadas, en cadena (`billing:subscriptions:manage` → `features:update` → `features:read`).
  const traidasPorMarcadas = new Set<string>()
  const porRecorrer = [...marcar]
  while (porRecorrer.length > 0) {
    for (const d of PERMISSION_DEPENDENCIES[porRecorrer.pop()!] ?? []) {
      if (traidasPorMarcadas.has(d)) continue
      traidasPorMarcadas.add(d)
      porRecorrer.push(d)
    }
  }
  const quitadasSinTocar = negadas.filter(p => !marcar.includes(p) && !traidasPorMarcadas.has(p) && !permissionListGrants(antes, p))
  const revividas = (e: string[]) => quitadasSinTocar.filter(p => permissionListGrants(e, p))
  const quitadas = new Set(desmarcar)
  const negarLasQueSiguen = () => {
    const e = efectivos()
    for (const p of desmarcar) if (permissionListGrants(e, p)) N.add(p)
  }

  for (const p of marcar) {
    N.delete(p)
    if (p === '*:*') L.add(p)
  }
  for (const p of desmarcar) L.delete(p)
  const e = efectivos()
  for (const p of marcar) if (!permissionListGrants(e, p)) L.add(p)
  negarLasQueSiguen()

  let actuales = efectivos()
  for (const p of getAllIndividualPermissions()) {
    if (quitadas.has(p) || !permissionListGrants(antes, p) || permissionListGrants(actuales, p)) continue
    // Seguía marcada: se conserva aunque tuviera una negación vieja (la reponía otra casilla que se acaba de quitar).
    const estabaNegada = N.delete(p)
    const agregada = !permissionListGrants(efectivos(), p) && !L.has(p)
    if (agregada) L.add(p)
    const conEsa = efectivos()
    if (revividas(conEsa).length > revividas(actuales).length) {
      if (agregada) L.delete(p)
      if (estabaNegada) N.add(p)
    } else actuales = conEsa
  }
  negarLasQueSiguen()

  return { permissions: [...L], deniedPermissions: [...N], revividos: revividas(efectivos()) }
}

/**
 * Guarda un rol desde el editor de casillas: aplica `cambios` sobre la fila guardada y pasa por las MISMAS validaciones
 * que `updateRolePermissions`. El candado de escalamiento mira lo que el rol GANA de verdad (un `*:*` que puso soporte y
 * que sólo se reenvía no cuenta; quitarle su última negación y recuperar el sistema, sí).
 */
export async function guardarCambiosDeCasillas(
  venueId: string,
  role: StaffRole,
  cambios: CambiosDeCasillas,
  modifiedById: string,
  modifierRole: StaffRole,
) {
  const fila = await prisma.venueRolePermission.findUnique({
    where: { venueId_role: { venueId, role } },
    select: { permissions: true, deniedPermissions: true },
  })
  const lineas = (fila?.permissions as string[] | undefined) ?? []
  const negadas = (fila?.deniedPermissions as string[] | undefined) ?? []
  const { permissions, deniedPermissions, revividos } = aplicarCambiosDeCasillas(role, lineas, negadas, cambios)
  if (revividos.length > 0) {
    throw new BadRequestError(
      `No se guardó: este cambio le devolvería al rol permisos que quitaste (${revividos.join(', ')}), porque otro que ` +
        `conserva los incluye. Quita también ese otro permiso, o vuelve a marcar los que quitaste.`,
    )
  }
  return updateRolePermissions(venueId, role, permissions, modifiedById, modifierRole, deniedPermissions, { lineas, negadas })
}

/**
 * Delete custom permissions for a role (revert to defaults)
 */
export async function deleteRolePermissions(venueId: string, role: StaffRole, modifierRole: StaffRole, performedBy?: string) {
  // Check hierarchy
  if (!canModifyRole(modifierRole, role)) {
    throw new ForbiddenError(`${modifierRole} cannot modify permissions for ${role}`)
  }

  // Delete custom permissions
  await prisma.venueRolePermission.deleteMany({
    where: {
      venueId,
      role,
    },
  })

  logAction({
    staffId: performedBy ?? null, // quién restableció el rol — sin esto el asiento no tenía autor
    venueId,
    action: 'ROLE_PERMISSIONS_RESET',
    entity: 'VenueRolePermission',
    data: { role },
  })

  logger.info(`Deleted custom ${role} permissions for venue ${venueId} (reverted to defaults)`, {
    venueId,
    role,
  })

  return {
    role,
    permissions: expandWildcards(DEFAULT_PERMISSIONS[role]),
    isCustom: false,
  }
}

/**
 * Get modifiable roles for a user based on their role
 */
export function getModifiableRoles(modifierRole: StaffRole): StaffRole[] {
  return MODIFIABLE_ROLES_BY_LEVEL[modifierRole] || []
}

/**
 * Get role hierarchy information for UI display
 */
export function getRoleHierarchyInfo() {
  return {
    hierarchy: ROLE_HIERARCHY,
    modifiableRoles: MODIFIABLE_ROLES_BY_LEVEL,
    criticalPermissions: CRITICAL_PERMISSIONS,
    defaultPermissions: DEFAULT_PERMISSIONS,
  }
}
