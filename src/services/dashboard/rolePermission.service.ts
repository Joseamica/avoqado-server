import prisma from '../../utils/prismaClient'
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../../errors/AppError'
import { StaffRole } from '@prisma/client'
import {
  DEFAULT_PERMISSIONS,
  canModifyRole,
  MODIFIABLE_ROLES_BY_LEVEL,
  CRITICAL_PERMISSIONS,
  ROLE_HIERARCHY,
  validatePermissionFormat,
  expandWildcards,
  getAllIndividualPermissions,
  getEffectiveRolePermissions,
  permissionListGrants,
  PERMISSION_DEPENDENCIES,
} from '../../lib/permissions'
import {
  SELECT_FILA_DE_ROL,
  efectivosDeFila,
  esListaExacta,
  listaExacta,
  type CambiosDeCasillas,
  type FilaDeRol,
} from '../../lib/permisosDelRol'
import logger from '@/config/logger'
import { logAction } from './activity-log.service'
import { getUserAccess, hasPermission as accesoConcede } from '../access/access.service'

/** Lo que sólo puede dar quien ya lo tiene: el comodín global y el espacio `system:*` del superadmin. */
const PERMISOS_SENSIBLES = ['*:*', 'system:manage', 'system:config', 'system:test']
const esSensible = (p: string) => p === '*:*' || p.startsWith('system:')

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
    // `efectivosDeFila` es el lector único con el que el backend autoriza (heredada o lista exacta), así que lo que se
    // pinta es exactamente lo que el rol puede hacer — exclusiones incluidas.
    const rawPermissions = efectivosDeFila(role, custom)

    // Expand wildcards to individual permissions for frontend display. Las casillas se pintan con la MISMA regla con la
    // que se autoriza (también `*:acción`, que `expandWildcards` no abre; Codex v4-r2 #3).
    const expandedPermissions = [
      ...new Set([
        ...expandWildcards(rawPermissions),
        ...getAllIndividualPermissions().filter(p => permissionListGrants(rawPermissions, p)),
      ]),
    ]

    return {
      role,
      permissions: expandedPermissions,
      // Lo que este venue QUITÓ explícitamente. La pantalla lo necesita para distinguir
      // "nunca lo tuvo" de "se lo quitaron", y para no re-mandarlo como si fuera nuevo.
      deniedPermissions: (custom?.deniedPermissions as string[] | undefined) ?? [],
      // Campo nuevo y opcional (hz:e255fb63:D3): para cada permiso que el rol tiene, uno que lo necesita. El editor lo usa
      // para bloquear casillas que necesita un permiso que no se edita ahí (p. ej. de PlayTelecom), que el SERVIDOR rechazaría.
      incluidoEn: incluidoEn(expandedPermissions),
      // Campo nuevo y opcional: el rol tiene `*:*` (el editor prende «Todos los permisos»). No va dentro de `permissions`:
      // un panel viejo que lo ve ahí rehace la lista con su catálogo y pierde lo que no tiene casilla (Codex v4-r4 #2).
      accesoTotal: rawPermissions.includes('*:*'),
      isCustom: !!custom,
      modifiedBy: custom?.modifier || null,
      modifiedAt: custom?.updatedAt || null,
      staffCount: staffCountMap.get(role) || 0,
    }
  })
}

function incluidoEn(lista: string[]): Record<string, string> {
  const tiene = new Set(lista)
  const necesita = (x: string, d: string) => x !== d && (PERMISSION_DEPENDENCIES[x] ?? []).includes(d)
  const m: Record<string, string> = {}
  for (const x of lista) {
    for (const d of PERMISSION_DEPENDENCIES[x] ?? []) {
      if (!tiene.has(d) || !necesita(x, d) || necesita(d, x) || d in m) continue
      m[d] = x
    }
  }
  return m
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
) {
  // 1-3. Venue, quien edita y jerarquía.
  await validarQuienEdita(venueId, role, modifiedById, modifierRole)

  // 🔴 Una fila en LISTA EXACTA sólo la escribe el editor nuevo (`cambios`). Un panel viejo que manda la lista completa la
  // reescribiría en modo heredado y revivirían dependencias que el dueño quitó (hz:e255fb63:D3).
  const actual = await prisma.venueRolePermission.findUnique({
    where: { venueId_role: { venueId, role } },
    select: SELECT_FILA_DE_ROL,
  })
  if (esListaExacta(actual)) {
    throw new ConflictError('Este rol se editó con la versión nueva del panel. Recarga la página para guardar tus cambios.')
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
  await exigirQueLosTenga(venueId, modifiedById, permissions.filter(esSensible))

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

async function validarQuienEdita(venueId: string, role: StaffRole, modifiedById: string, modifierRole: StaffRole) {
  const venue = await prisma.venue.findUnique({ where: { id: venueId } })
  if (!venue) throw new NotFoundError('Venue not found')

  const modifier = await prisma.staff.findUnique({ where: { id: modifiedById } })
  if (!modifier) throw new NotFoundError('Modifier staff not found')

  if (!canModifyRole(modifierRole, role)) {
    throw new ForbiddenError(
      `${modifierRole} cannot modify permissions for ${role}. ` +
        `You can only modify: ${MODIFIABLE_ROLES_BY_LEVEL[modifierRole].join(', ')}`,
    )
  }
}

/**
 * Privilege-escalation guard: a modifier may not GRANT an elevated permission they do not themselves hold. Scoped to the
 * escalation-sensitive tier — the global wildcard `*:*` and the `system:*` namespace that gates /dashboard/superadmin/* —
 * because ordinary role defaults are NOT strict supersets of one another. 🔴 Se mide con los permisos de LA PERSONA que
 * edita en este venue (`getUserAccess`: su Conjunto de Permisos manda sobre su rol, y su rol se lee por el lector único),
 * no con la fila de su rol (Codex v4-r1 #6).
 */
async function exigirQueLosTenga(venueId: string, modifiedById: string, sensibles: string[]) {
  if (sensibles.length === 0) return
  const acceso = await getUserAccess(modifiedById, venueId).catch(() => null)
  const noLosTiene = sensibles.filter(p => !acceso || !accesoConcede(acceso, p))
  if (noLosTiene.length > 0) {
    throw new ForbiddenError(`No puedes otorgar permisos que tú no posees: ${noLosTiene.join(', ')}`)
  }
}

/**
 * Guarda un rol desde el editor de casillas como LISTA EXACTA (tarjeta hz:e255fb63:D3, founder 1-dic: «lo que se ve es lo
 * que se guarda»). Ver `listaExacta`: parte de lo efectivo de hoy y aplica SÓLO las casillas movidas; marcar algo marca lo
 * que necesita; quitar algo que otra casilla marcada necesita se rechaza diciendo cuál. Si nada cambió, no se escribe.
 */
export async function guardarCambiosDeCasillas(
  venueId: string,
  role: StaffRole,
  cambios: CambiosDeCasillas,
  modifiedById: string,
  modifierRole: StaffRole,
) {
  await validarQuienEdita(venueId, role, modifiedById, modifierRole)

  const partes = (p: string) => p.split(':')
  const malEscritos = [...cambios.marcar, ...cambios.desmarcar].filter(
    p => !((partes(p).length === 2 || partes(p).length === 3) && partes(p).every(x => x.length > 0)),
  )
  if (malEscritos.length > 0) throw new BadRequestError(`Invalid permission format: ${malEscritos.join(', ')}`)

  const fila = await prisma.venueRolePermission.findUnique({
    where: { venueId_role: { venueId, role } },
    select: SELECT_FILA_DE_ROL,
  })
  const r = listaExacta(role, fila, cambios)
  if ('incluidos' in r) {
    throw new BadRequestError(
      `No se guardó: ${r.incluidos.map(i => `«${i.permiso}» viene incluido en «${i.incluidoEn}»`).join('; ')}. ` +
        `Quita también ese permiso, o deja marcado el que viene incluido.`,
    )
  }
  if (!r.cambio) return { role, isCustom: !!fila, sinCambios: true }

  const nueva: FilaDeRol = {
    permissions: r.permissions,
    deniedPermissions: r.deniedPermissions,
    exactListSeal: r.exactListSeal,
    decidedPermissions: r.decidedPermissions,
  }
  const antes = efectivosDeFila(role, fila)
  const despues = efectivosDeFila(role, nueva)

  // `*:*` o `system:*` que el rol GANA, y todo comodín sensible nuevo (`system:*`), sólo los da quien ya los tiene.
  await exigirQueLosTenga(venueId, modifiedById, [
    ...new Set([
      ...PERMISOS_SENSIBLES.filter(p => permissionListGrants(despues, p) && !permissionListGrants(antes, p)),
      ...r.permissions.filter(p => esSensible(p) && !permissionListGrants(antes, p)),
    ]),
  ])

  if (modifierRole === role) {
    const missingCritical = CRITICAL_PERMISSIONS.filter(cp => !permissionListGrants(despues, cp))
    if (missingCritical.length > 0) {
      throw new BadRequestError(
        `Cannot remove critical permissions from your own role: ${missingCritical.join(', ')}. ` +
          `This would lock you out of the settings.`,
      )
    }
  }

  const datos = { ...nueva, modifiedBy: modifiedById }
  const rolePermission = await prisma.venueRolePermission.upsert({
    where: { venueId_role: { venueId, role } },
    create: { venueId, role, ...datos },
    update: datos,
    include: { modifier: { select: { id: true, firstName: true, lastName: true, email: true } } },
  })

  logAction({
    staffId: modifiedById,
    venueId,
    action: 'ROLE_PERMISSIONS_UPDATED',
    entity: 'VenueRolePermission',
    data: { role, listaExacta: true, marcar: cambios.marcar, desmarcar: cambios.desmarcar },
  })

  return {
    role,
    permissions: expandWildcards(despues),
    isCustom: true,
    modifiedBy: rolePermission.modifier,
    modifiedAt: rolePermission.updatedAt,
  }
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
