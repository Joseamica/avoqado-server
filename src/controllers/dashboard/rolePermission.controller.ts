import { NextFunction, Request, Response } from 'express'
import * as rolePermissionService from '../../services/dashboard/rolePermission.service'
import { StaffRole } from '@prisma/client'
import { AuthenticationError } from '../../errors/AppError'
import { ESCRITURA_DE_LISTA_EXACTA } from '../../lib/permisosDelRol'
import logger from '@/config/logger'

/**
 * El rol de quien modifica EN ESTE venue, tal como lo resolvió `checkPermission('settings:manage')`.
 * 🔴 Nunca `authContext.role`: el token lleva el rol del venue en que se emitió (Codex H8, 24-sep).
 */
function rolResuelto(req: Request): StaffRole | undefined {
  return (req as unknown as { resolvedRole?: StaffRole }).resolvedRole
}

/**
 * Get all role permissions for a venue
 * Returns both custom and default permissions for each role
 */
export async function getAllRolePermissions(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId } = req.params

    if (!venueId) {
      res.status(400).json({ error: 'venueId is required' })
      return
    }

    const rolePermissions = await rolePermissionService.getAllRolePermissions(venueId)

    res.status(200).json({
      success: true,
      data: rolePermissions,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Get permissions for a specific role
 */
export async function getRolePermissions(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId, role } = req.params

    if (!venueId || !role) {
      res.status(400).json({ error: 'venueId and role are required' })
      return
    }

    // Validate role enum
    if (!Object.values(StaffRole).includes(role as StaffRole)) {
      res.status(400).json({ error: 'Invalid role' })
      return
    }

    const rolePermission = await rolePermissionService.getRolePermissions(venueId, role as StaffRole)

    res.status(200).json({
      success: true,
      data: rolePermission,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Update permissions for a specific role
 * Includes hierarchy and self-lockout validation
 */
export async function updateRolePermissions(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId, role } = req.params
    const { permissions, deniedPermissions } = req.body

    // «Permisos como Square» (hz:e255fb63:D3), fase 1 = SÓLO LECTURA: este servidor ya LEE listas exactas, pero todavía no las
    // escribe. La escritura (`cambios`) se prende en la fase 1b, cuando esta versión ya es el punto de reversión. El panel nuevo
    // sólo manda `cambios` si el GET dice `admiteCambios: true`.
    if (req.body?.cambios !== undefined && !ESCRITURA_DE_LISTA_EXACTA) {
      res.status(409).json({ error: 'Esta versión del servidor todavía no guarda listas exactas', code: 'LISTA_EXACTA_TODAVIA_NO' })
      return
    }
    const modifiedById = req.authContext?.userId
    // Use the role RESOLVED for :venueId by checkPermission('settings:manage'),
    // NOT the raw JWT role — the JWT role may belong to a different venue, which
    // would let a user edit permissions in a venue where they hold a lower role.
    // Sin rol resuelto se rechaza: nunca se cae al del token (Codex H8, 24-sep).
    const modifierRole = rolResuelto(req)

    if (!modifiedById || !modifierRole) {
      throw new AuthenticationError('Authentication context missing')
    }

    if (!venueId || !role) {
      res.status(400).json({ error: 'venueId and role are required' })
      return
    }

    if (!permissions || !Array.isArray(permissions)) {
      res.status(400).json({ error: 'permissions array is required' })
      return
    }

    // Validate role enum
    if (!Object.values(StaffRole).includes(role as StaffRole)) {
      res.status(400).json({ error: 'Invalid role' })
      return
    }

    // `deniedPermissions` es OPCIONAL a propósito: un cliente viejo que no lo manda
    // sigue funcionando igual que antes (sin exclusiones) en vez de romperse — regla
    // del workspace: los campos nuevos son opcionales con default.
    if (deniedPermissions !== undefined && !Array.isArray(deniedPermissions)) {
      res.status(400).json({ error: 'deniedPermissions must be an array when provided' })
      return
    }

    const result = await rolePermissionService.updateRolePermissions(
      venueId,
      role as StaffRole,
      permissions,
      modifiedById,
      modifierRole as StaffRole,
      (deniedPermissions as string[] | undefined) ?? [],
    )

    logger.info(`Role permissions updated`, {
      venueId,
      role,
      modifiedById,
      modifierRole,
      permissionsCount: permissions.length,
      isCustom: result.isCustom,
    })

    res.status(200).json({
      success: true,
      message: 'Role permissions updated successfully',
      data: result,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Delete custom permissions for a role (revert to defaults)
 */
export async function deleteRolePermissions(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId, role } = req.params
    // El rol en ESTE venue (checkPermission), no el del token (Codex H8, 24-sep).
    const modifierRole = rolResuelto(req)

    if (!modifierRole) {
      throw new AuthenticationError('Authentication context missing')
    }

    if (!venueId || !role) {
      res.status(400).json({ error: 'venueId and role are required' })
      return
    }

    // Validate role enum
    if (!Object.values(StaffRole).includes(role as StaffRole)) {
      res.status(400).json({ error: 'Invalid role' })
      return
    }

    const result = await rolePermissionService.deleteRolePermissions(
      venueId,
      role as StaffRole,
      modifierRole as StaffRole,
      (req as any).authContext?.userId,
    )

    logger.info(`Role permissions deleted (reverted to defaults)`, {
      venueId,
      role,
      modifierRole,
    })

    res.status(200).json({
      success: true,
      message: 'Custom permissions deleted, reverted to defaults',
      data: result,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Get role hierarchy information
 * Returns which roles can modify which other roles, critical permissions, etc.
 */
export async function getRoleHierarchyInfo(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const modifierRole = rolResuelto(req)

    if (!modifierRole) {
      throw new AuthenticationError('Authentication context missing')
    }

    const hierarchyInfo = rolePermissionService.getRoleHierarchyInfo()
    const modifiableRoles = rolePermissionService.getModifiableRoles(modifierRole as StaffRole)

    res.status(200).json({
      success: true,
      data: {
        ...hierarchyInfo,
        userRole: modifierRole,
        modifiableRoles,
      },
    })
  } catch (error) {
    next(error)
  }
}
