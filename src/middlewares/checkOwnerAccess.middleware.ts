import { Request, Response, NextFunction } from 'express'
import { puedeLeerLoDeTodaLaOrg } from '@/services/access/duenoDeEstaOrganizacion'

/**
 * Las pantallas del negocio (todas son GET): la dueña de ESTA organización o un superadmin, con la misma regla que las demás lecturas de toda
 * la organización (`puedeLeerLoDeTodaLaOrg`). Una ficha OWNER en una sucursal no las abre (hz:0817eb11:D2).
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

    const { orgId: requestedOrgId } = req.params

    // Validate that orgId parameter exists
    if (!requestedOrgId) {
      res.status(400).json({
        error: 'Bad Request',
        message: 'Organization ID (orgId) parameter is required.',
      })
      return
    }

    if (await puedeLeerLoDeTodaLaOrg(req.authContext, requestedOrgId)) {
      return next()
    }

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
