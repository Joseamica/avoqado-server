import { NextFunction, Request, Response } from 'express'
import * as rolePermissionService from '../../services/dashboard/rolePermission.service'
import { StaffRole } from '@prisma/client'
import { z } from 'zod'
import { AuthenticationError } from '../../errors/AppError'
import logger from '@/config/logger'
import { getUserAccess, hasPermission as accesoConcede } from '../../services/access/access.service'
import { aparatosQueEnsenanElContacto } from '../../services/customers/appsSinContactoOculto'

/** Lo que manda el editor nuevo de «Roles y permisos» (hz:e255fb63:D3): SÓLO las casillas que el dueño tocó, y la versión que vio. */
const listaDeNombres = z.array(z.string({ invalid_type_error: 'Cada permiso debe ser texto' }), {
  invalid_type_error: 'Debe ser una lista de permisos',
  required_error: 'Falta la lista de permisos',
})
const cuerpoConCambios = z.object({
  cambios: z.object(
    {
      marcar: listaDeNombres.max(1000, 'Demasiados permisos en un guardado'),
      desmarcar: listaDeNombres.max(1000, 'Demasiados permisos en un guardado').refine(l => l.every(p => !p.includes('*')), {
        message: 'Sólo se pueden quitar permisos uno por uno; para apagar «Todos los permisos» usa el interruptor.',
      }),
      accesoTotal: z.boolean({ invalid_type_error: '«Todos los permisos» debe ser sí o no' }).optional(),
    },
    { invalid_type_error: 'Los cambios no tienen la forma esperada', required_error: 'Faltan los cambios' },
  ),
  version: z
    .string({ required_error: 'Falta la versión que se leyó; recarga la página', invalid_type_error: 'La versión debe ser texto' })
    .min(1, 'Falta la versión que se leyó; recarga la página'),
  // D12, rumbo C: la Apariencia del puesto en el MISMO guardado (sólo lo que el dueño tocó) y la versión que leyó del GET.
  apariencia: z
    .object(
      {
        displayName: z
          .string({ invalid_type_error: 'El nombre del puesto debe ser texto' })
          .max(100, 'El nombre del puesto es muy largo')
          .optional(),
        description: z.string({ invalid_type_error: 'La descripción debe ser texto' }).max(400, 'La descripción es muy larga').optional(),
        color: z.string({ invalid_type_error: 'El color debe ser texto' }).max(7, 'El color no es válido').nullable().optional(),
        showAsSeller: z.boolean({ invalid_type_error: '«Aparece como vendedor» debe ser sí o no' }).optional(),
      },
      { invalid_type_error: 'La apariencia no tiene la forma esperada' },
    )
    .strict('La apariencia trae campos que no se pueden guardar aquí')
    .optional(),
  versionApariencia: z.string({ invalid_type_error: 'La versión de la apariencia debe ser texto' }).min(1).optional(),
})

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

    // La Apariencia de los puestos sólo para quien puede leerla (`role-config:read`, lo que pide `/role-config`; Codex r18 #4).
    const userId = (req as unknown as { authContext?: { userId?: string } }).authContext?.userId
    const verApariencia = userId ? accesoConcede(await getUserAccess(userId, venueId), 'role-config:read') : false
    const [rolePermissions, aparatosQueEnsenan] = await Promise.all([
      rolePermissionService.getAllRolePermissions(venueId, { verApariencia }),
      // Es sólo un aviso bajo la casilla: si no se puede contar, los permisos igual se abren (`null` = no se sabe).
      aparatosQueEnsenanElContacto(venueId).catch(error => {
        logger.warn('No se pudo contar qué aparatos siguen enseñando el contacto', { error })
        return null
      }),
    ])

    res.status(200).json({
      success: true,
      data: rolePermissions,
      /** hz:e255fb63:D1: cuántas cajas y terminales sin actualizar enseñan el teléfono y el correo aunque la casilla esté apagada. */
      aparatosQueEnsenanElContacto: aparatosQueEnsenan,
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

    const rolePermission = await rolePermissionService.getRolePermissionsParaElEditor(venueId, role as StaffRole)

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

    // «Permisos como Square» (hz:e255fb63:D3), fase 3: el editor nuevo manda `cambios` (sólo lo que el dueño tocó) y `version`;
    // se guarda como lista exacta. Sin la marca de la migración, el servicio contesta 409 EDITOR_DESACTUALIZADO.
    if (req.body?.cambios !== undefined) {
      if (!Object.values(StaffRole).includes(role as StaffRole)) {
        res.status(400).json({ error: 'Puesto inválido', code: 'CAMBIOS_INVALIDOS' })
        return
      }
      const cuerpo = cuerpoConCambios.safeParse(req.body)
      if (!cuerpo.success) {
        res
          .status(400)
          .json({ error: cuerpo.error.issues[0]?.message ?? 'Los cambios no tienen la forma esperada', code: 'CAMBIOS_INVALIDOS' })
        return
      }
      const result = await rolePermissionService.guardarCambiosDelPuesto({
        venueId,
        role: role as StaffRole,
        cambios: cuerpo.data.cambios,
        version: cuerpo.data.version,
        modifiedById,
        modifierRole,
        ...(cuerpo.data.apariencia !== undefined ? { apariencia: cuerpo.data.apariencia } : {}),
        ...(cuerpo.data.versionApariencia !== undefined ? { versionApariencia: cuerpo.data.versionApariencia } : {}),
      })
      // Como el GET: la Apariencia guardada sólo vuelve a quien puede leerla (Codex r19 #2); la versión sí, para el siguiente guardado.
      // Lo guardado ya está confirmado: si esa lectura falla, se contesta 200 sin la Apariencia, nunca un error (Codex r20 #7).
      const puedeLeerApariencia =
        'apariencia' in result &&
        (await getUserAccess(modifiedById, venueId).then(
          acceso => accesoConcede(acceso, 'role-config:read'),
          () => false,
        ))
      if ('apariencia' in result && !puedeLeerApariencia) {
        const { apariencia: _oculta, ...sinApariencia } = result
        res.status(200).json({ success: true, message: 'Permisos guardados', data: sinApariencia })
        return
      }
      res.status(200).json({ success: true, message: 'Permisos guardados', data: result })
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

    if (deniedPermissions !== undefined && !Array.isArray(deniedPermissions)) {
      res.status(400).json({ error: 'deniedPermissions must be an array when provided' })
      return
    }

    // El guardado del panel viejo ya no escribe: contesta «Recarga la página» (409) o lo que corresponda a quien pregunta.
    await rolePermissionService.updateRolePermissions(venueId, role as StaffRole, modifiedById, modifierRole as StaffRole)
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

    // «Restablecer» del editor nuevo manda la versión que vio (la del GET); el panel viejo no manda nada.
    const version = req.query?.version
    if (version !== undefined && (typeof version !== 'string' || version === '')) {
      res.status(400).json({ error: 'La versión de los permisos no es válida. Recarga la página.', code: 'CAMBIOS_INVALIDOS' })
      return
    }

    // D12, rumbo C (Codex r18 #1): también la versión de la Apariencia que vio, si la manda (campo nuevo y opcional).
    const versionApariencia = req.query?.versionApariencia
    if (versionApariencia !== undefined && (typeof versionApariencia !== 'string' || versionApariencia === '')) {
      res.status(400).json({ error: 'La versión de la apariencia no es válida. Recarga la página.', code: 'CAMBIOS_INVALIDOS' })
      return
    }

    const result = await rolePermissionService.deleteRolePermissions(
      venueId,
      role as StaffRole,
      modifierRole as StaffRole,
      (req as any).authContext?.userId,
      version,
      versionApariencia,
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
