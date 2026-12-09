import { Request, Response, NextFunction } from 'express'
import { StaffRole } from '../security'
import prisma from '@/utils/prismaClient'
import { esSuperadminReal } from '@/services/access/rolVigente'
import { esDuenoDeLaOrgEnSuSesion } from '@/services/access/duenoDeEstaOrganizacion'

/**
 * Middleware to check if the user has OWNER access to the requested organization.
 *
 * This middleware validates:
 * - SUPERADMIN can access any organization
 * - OWNER can access organizations where they have a venue with OWNER role
 *   (supports multi-org scenarios where a user can be OWNER in multiple organizations)
 *
 * Expects `req.authContext` to be populated by authentication middleware
 * and `req.params.orgId` to contain the requested organization ID.
 */
export const checkOwnerAccess = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    // Ensure authContext exists (should be set by authentication middleware)
    if (!req.authContext || !req.authContext.role) {
      res.status(401).json({
        error: 'Unauthorized',
        message: 'Authentication context not found. Ensure authentication middleware runs first.',
      })
      return
    }

    const { userId, role } = req.authContext
    const { orgId: requestedOrgId } = req.params

    // Validate that orgId parameter exists
    if (!requestedOrgId) {
      res.status(400).json({
        error: 'Bad Request',
        message: 'Organization ID (orgId) parameter is required.',
      })
      return
    }

    // SUPERADMIN can access any organization — si LO ES de verdad (el token sólo dice qué sesión es).
    if (role === StaffRole.SUPERADMIN && (await esSuperadminReal(userId))) {
      return next()
    }

    // Check if user has OWNER role in any venue of the requested organization
    // This supports multi-org scenarios where a user can be OWNER in multiple organizations
    // IMPORTANT: We check the database regardless of the token's role, because:
    // - User may have logged in from a venue where they're CASHIER
    // - But they could be OWNER in the organization they're trying to access
    const ownerVenueInOrg = await prisma.staffVenue.findFirst({
      where: {
        staffId: userId,
        role: StaffRole.OWNER,
        // 🔴 Sólo filas ACTIVAS de personas ACTIVAS: un dueño dado de baja seguía entrando (Codex, 24-sep).
        active: true,
        staff: { active: true },
        venue: {
          organizationId: requestedOrgId,
        },
      },
    })

    // El dueño de la organización sin ficha en sus sucursales también (hz:34572469:D1).
    if (ownerVenueInOrg || (await esDuenoDeLaOrgEnSuSesion(req.authContext, requestedOrgId))) {
      return next()
    }

    // Deny access if user is not OWNER in any venue of the requested organization
    res.status(403).json({
      error: 'Forbidden',
      message: `Access denied. You don't have permission to access this organization.`,
    })
  } catch (error) {
    // A transient DB error (e.g. P1017 connection closed, P2024 pool timeout) on the
    // StaffVenue lookup must NOT escape as an unhandledRejection: Express 4 does not
    // catch rejections from an async middleware, so an uncaught reject here would crash
    // the whole process (gracefulShutdown in server.ts). Forwarding to next(error) lets
    // the global error handler (app.ts) return a clean 500. The reject happens before any
    // res.json(), so there is no "headers already sent" risk.
    next(error)
  }
}

/**
 * Factory function to create a middleware that checks owner access with optional ADMIN support.
 *
 * @param allowAdmin - If true, also allows ADMIN role (for future extension)
 */
export const checkOrganizationAccess = (allowAdmin: boolean = false) => {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      if (!req.authContext || !req.authContext.role) {
        res.status(401).json({
          error: 'Unauthorized',
          message: 'Authentication context not found.',
        })
        return
      }

      const { userId, role } = req.authContext
      const { orgId: requestedOrgId } = req.params

      if (!requestedOrgId) {
        res.status(400).json({
          error: 'Bad Request',
          message: 'Organization ID (orgId) parameter is required.',
        })
        return
      }

      // SUPERADMIN always has access — si LO ES de verdad (el token sólo dice qué sesión es).
      if (role === StaffRole.SUPERADMIN && (await esSuperadminReal(userId))) {
        return next()
      }

      // Check if user has the required role in any venue of the requested organization
      // IMPORTANT: We check the database regardless of the token's role, because:
      // - User may have logged in from a venue where they have a different role
      // - But they could have the required role in the organization they're accessing
      const allowedRoles = allowAdmin ? [StaffRole.OWNER, StaffRole.ADMIN] : [StaffRole.OWNER]

      const staffVenueInOrg = await prisma.staffVenue.findFirst({
        where: {
          staffId: userId,
          role: { in: allowedRoles },
          // 🔴 Sólo filas ACTIVAS de personas ACTIVAS (Codex, 24-sep).
          active: true,
          staff: { active: true },
          venue: {
            organizationId: requestedOrgId,
          },
        },
      })

      // El dueño de la organización sin ficha en sus sucursales también (hz:34572469:D1).
      if (staffVenueInOrg || (await esDuenoDeLaOrgEnSuSesion(req.authContext, requestedOrgId))) {
        return next()
      }

      res.status(403).json({
        error: 'Forbidden',
        message: `Access denied. Required role: ${allowAdmin ? 'OWNER or ADMIN' : 'OWNER'}.`,
      })
    } catch (error) {
      // Same rationale as checkOwnerAccess: a transient DB reject on the StaffVenue
      // lookup must reach the Express error handler (clean 500), never escape as a
      // process-level unhandledRejection that triggers gracefulShutdown.
      next(error)
    }
  }
}
