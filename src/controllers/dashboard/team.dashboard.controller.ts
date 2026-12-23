import { NextFunction, Request, Response } from 'express'
import { enlaceParaQuienInvita } from '@/services/dashboard/enlaceDeInvitacion'
import * as teamService from '../../services/dashboard/team.dashboard.service'
import {
  getVenueSeatStatus,
  reactivateSeatCapSuspended as reactivarApagadosPorElTope,
} from '../../services/dashboard/seatReconciliation.service'
import { quienAutoriza, quitarPlantillaDactilar } from '../../services/mobile/dactilar/plantillaDactilar.service'
import { StaffRole } from '@prisma/client'
import { getRealUserId } from '@/security'
import { esSuperadminReal } from '@/services/access/rolVigente'
import logger from '@/config/logger'
import { conPlazo } from '@/utils/conPlazo'

/**
 * ¿Quien pide recibe los PIN de «Equipo»? Sólo un SUPERADMIN de verdad (hz:54570a1c:D1). En su «Ver como» también: quien mira
 * sigue siendo él, y la ficha que guardó el panel mientras tanto sirve al salir (el ojo). Sin «Ver como», checkPermission ya
 * confirmó en la base el rol de esta sede; con «Ver como» se pregunta por la persona real.
 */
async function veElPin(req: Request): Promise<boolean> {
  const ctx = (req as any).authContext
  if (ctx?.isImpersonating) return esSuperadminReal(getRealUserId(ctx))
  return (req as any).resolvedRole === StaffRole.SUPERADMIN
}

export async function getTeamMembers(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const venueId: string = req.params.venueId
    const page = parseInt(req.query.page as string) || 1
    const pageSize = parseInt(req.query.pageSize as string) || 10
    const search = req.query.search as string
    const positionId = req.query.positionId as string | undefined

    // resolvedRole = rol de quien pide en ESTA sede (lo pone checkPermission('teams:read')).
    const result = await teamService.getTeamMembers(
      venueId,
      page,
      pageSize,
      search,
      positionId,
      (req as any).resolvedRole,
      await veElPin(req),
    )
    res.status(200).json(result)
  } catch (error) {
    next(error)
  }
}

export async function getTeamMember(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const venueId: string = req.params.venueId
    const teamMemberId: string = req.params.teamMemberId

    const teamMember = await teamService.getTeamMember(venueId, teamMemberId, await veElPin(req))
    res.status(200).json(teamMember)
  } catch (error) {
    next(error)
  }
}

export async function inviteTeamMember(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const venueId: string = req.params.venueId
    const inviterStaffId = req.authContext?.userId

    if (!inviterStaffId) {
      res.status(401).json({ error: 'Authentication required' })
      return
    }

    const { email, firstName, lastName, role, message, type, pin, inviteToAllVenues, requirePin } = req.body

    const isTPVOnly = type === 'tpv-only'

    // Validate required fields
    if (!firstName || !lastName || !role) {
      res.status(400).json({
        error: 'Missing required fields: firstName, lastName, role',
      })
      return
    }

    // For standard invitations, email is required
    if (!isTPVOnly && !email) {
      res.status(400).json({
        error: 'Email is required for standard invitations',
      })
      return
    }

    // For TPV-only, PIN is required
    if (isTPVOnly && !pin) {
      res.status(400).json({
        error: 'PIN is required for TPV-only staff members',
      })
      return
    }

    // Validate email format (only if provided)
    if (email) {
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
      if (!emailRegex.test(email)) {
        res.status(400).json({ error: 'Invalid email format' })
        return
      }
    }

    // Validate PIN format (only if provided)
    if (pin && !/^\d{4,10}$/.test(pin)) {
      res.status(400).json({ error: 'PIN must be between 4 and 10 digits' })
      return
    }

    // Validate role
    if (!Object.values(StaffRole).includes(role)) {
      res.status(400).json({ error: 'Invalid role' })
      return
    }

    const result = await teamService.inviteTeamMember(venueId, inviterStaffId, {
      email,
      firstName,
      lastName,
      role,
      message,
      type,
      pin,
      inviteToAllVenues,
      requirePin,
      // Caller's role resolved for THIS venue by checkPermission('teams:invite').
      // Used to block inviting someone at or above the inviter's level.
      callerRole: (req as any).resolvedRole,
      // De dónde viene la sesión: Propietario o «todas», sólo desde la sesión de la persona (hz:f65dda20:D3).
      sesion: req.authContext,
    })

    res.status(201).json({
      message: isTPVOnly ? 'TPV-only team member created successfully' : 'Team member invited successfully',
      invitation: result.invitation,
      emailSent: result.emailSent,
      isTPVOnly: result.isTPVOnly,
      // Sólo si el correo falló (para compartirlo a mano): ver `enlaceParaQuienInvita`.
      inviteLink: enlaceParaQuienInvita(result),
      pinConflicts: result.pinConflicts,
      venuesAssigned: result.venuesAssigned,
    })
  } catch (error) {
    next(error)
  }
}

export async function updateTeamMember(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const venueId: string = req.params.venueId
    const teamMemberId: string = req.params.teamMemberId

    const { role, active, pin } = req.body
    const authContext = (req as any).authContext

    // Validate role if provided
    if (role && !Object.values(StaffRole).includes(role)) {
      res.status(400).json({ error: 'Invalid role' })
      return
    }

    const updatedTeamMember = await teamService.updateTeamMember(venueId, teamMemberId, {
      role,
      active,
      pin,
      performedBy: authContext?.userId,
      // Caller's role resolved for THIS venue by checkPermission('teams:update').
      // Used to block promoting a member (or oneself) to a role at/above the caller.
      callerRole: (req as any).resolvedRole,
    })

    res.status(200).json({
      message: 'Team member updated successfully',
      data: updatedTeamMember,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * «Volver a activarlas» (hz:4f44541a:D13): quien pide queda en la bitácora; en «Ver como», la persona real.
 * Contesta también cómo quedó el cupo (`seatStatus`, opcional), leído después de escribir: el panel pinta el aviso de Equipo con
 * esa misma respuesta (parada 4, founder «a»: una sola fuente). Si esa lectura falla o tarda más de 2 s, el resultado sale igual
 * sin ella (Codex c10 #2): las personas ya se prendieron, y un 500 o un panel que agota su plazo harían creer que no.
 */
export async function reactivateSeatCapSuspended(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const authContext = (req as any).authContext
    const result = await reactivarApagadosPorElTope(req.params.venueId, {
      actorStaffId: getRealUserId(authContext),
      // Sin puesto resuelto no prende a nadie (VIEWER no tiene a quién).
      callerRole: (req as any).resolvedRole ?? StaffRole.VIEWER,
      staffVenueIds: req.body.staffVenueIds,
    })
    const seatStatus = await conPlazo(getVenueSeatStatus(req.params.venueId), 2_000).catch(error => {
      logger.warn('[seat-cap] «Volver a activarlas» escribió pero no pudo leer el cupo para la respuesta', { error })
      return undefined
    })
    res.status(200).json({ data: seatStatus ? { ...result, seatStatus } : result })
  } catch (error) {
    next(error)
  }
}

export async function removeTeamMember(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const venueId: string = req.params.venueId
    const teamMemberId: string = req.params.teamMemberId

    // resolvedRole = rol de quien pide en ESTA sede (lo pone checkPermission('teams:delete')).
    await teamService.removeTeamMember(venueId, teamMemberId, (req as any).resolvedRole)

    res.status(200).json({
      message: 'Team member removed successfully',
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Huella en lugar del PIN (hz:45c542ef:D1): quitar desde la ficha la huella que se vio (`?revision=`). Contesta lo que contesta el
 * servicio, tal cual: `{ quitada: true }` o `{ quitada: false, motivo: 'ya-no-estaba' | 'cambio' }`. Quitar nunca descifra nada,
 * así que no depende de la llave de las plantillas.
 * @route DELETE /api/v1/dashboard/venues/:venueId/team/:teamMemberId/dactilar?revision=R
 */
export async function quitarDactilar(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId, teamMemberId } = req.params
    const staffId = req.authContext?.userId
    // Sin esto `quienAutoriza` buscaría la ficha de CUALQUIERA de la sucursal (un filtro `undefined` no filtra).
    if (!staffId) {
      res.status(401).json({ error: 'Authentication required' })
      return
    }

    const r = await quitarPlantillaDactilar({
      venueId,
      staffVenueId: teamMemberId,
      revision: (req.query as { revision: string }).revision,
      // Quien está en el panel, en ESTA sucursal (null si sólo es dueña por la organización y no tiene ficha aquí).
      quitadaPorStaffVenueId: await quienAutoriza({ venueId, staffId }),
      // …y la bitácora la nombra igual aunque no tenga ficha aquí (nunca `staffId: null` con el actor conocido).
      actorStaffId: staffId,
      // Nadie le quita la huella a alguien de rango mayor (hz:4f44541a:D3); resolvedRole lo pone checkPermission('teams:update').
      rolDeQuienQuita: (req as any).resolvedRole,
      por: 'dashboard',
    })
    res.status(200).json(r)
  } catch (error) {
    next(error)
  }
}

export async function getDeactivationImpact(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const venueId: string = req.params.venueId
    const teamMemberId: string = req.params.teamMemberId

    const impact = await teamService.getDeactivationImpact(venueId, teamMemberId)

    res.status(200).json({
      data: impact,
    })
  } catch (error) {
    next(error)
  }
}

export async function getPendingInvitations(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const venueId: string = req.params.venueId

    const invitations = await teamService.getPendingInvitations(venueId)

    res.status(200).json({
      data: invitations,
    })
  } catch (error) {
    next(error)
  }
}

export async function resendInvitation(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const venueId: string = req.params.venueId
    const invitationId: string = req.params.invitationId
    const invitedById = req.authContext?.userId

    if (!invitedById) {
      res.status(401).json({ error: 'Authentication required' })
      return
    }

    await teamService.resendInvitation(
      venueId,
      invitationId,
      invitedById,
      (req as any).resolvedRole ?? req.authContext?.role,
      req.authContext,
    )

    res.status(200).json({
      message: 'Invitation resent successfully',
    })
  } catch (error) {
    next(error)
  }
}

export async function cancelInvitation(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const venueId: string = req.params.venueId
    const invitationId: string = req.params.invitationId

    await teamService.cancelInvitation(venueId, invitationId)

    res.status(200).json({
      message: 'Invitation cancelled successfully',
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Hard delete team member - SUPERADMIN ONLY
 * Permanently deletes all data associated with a team member from the venue.
 */
export async function hardDeleteTeamMember(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const venueId: string = req.params.venueId
    const teamMemberId: string = req.params.teamMemberId
    const { confirmDeletion } = req.body

    if (confirmDeletion !== true) {
      res.status(400).json({
        error: 'Must explicitly confirm deletion by setting confirmDeletion: true',
      })
      return
    }

    const actorId = req.authContext?.userId
    const result = await teamService.hardDeleteTeamMember(venueId, teamMemberId, confirmDeletion, actorId)

    res.status(200).json({
      message: 'Team member permanently deleted',
      deletedRecords: result.deletedRecords,
    })
  } catch (error) {
    next(error)
  }
}

export async function assignPermissionSet(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId, teamMemberId } = req.params
    const { permissionSetId } = req.body

    // resolvedRole = caller's role for THIS venue (set by checkPermission('settings:manage')).
    // Blocks assigning a set with permissions above the caller's own role.
    const result = await teamService.assignPermissionSet(
      venueId,
      teamMemberId,
      permissionSetId ?? null,
      (req as any).resolvedRole,
      (req as any).authContext?.userId,
    )

    res.status(200).json({
      success: true,
      data: result,
    })
  } catch (error) {
    next(error)
  }
}
