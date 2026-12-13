/**
 * Me Routes
 *
 * Routes for the current authenticated user.
 * These endpoints provide information about the current user's access and permissions.
 *
 * Base path: /api/v1/me
 */
import { Router, Request, Response, NextFunction } from 'express'
import { authenticateTokenMiddleware } from '@/middlewares/authenticateToken.middleware'
import { getUserAccess, createAccessCache } from '@/services/access/access.service'
import logger from '@/config/logger'
import { ForbiddenError, NotFoundError } from '@/errors/AppError'
import { exigirSucursalDelToken } from '@/utils/sucursalDelToken'
import supportWhatsappRoutes from './supportWhatsapp.routes'

const router = Router()
router.use('/support-whatsapp', supportWhatsappRoutes)

/**
 * GET /api/v1/me/access
 *
 * Get the current user's access information for a specific venue.
 * Returns core permissions, white-label status, feature access, and feature metadata.
 *
 * Query params:
 * - venueId (optional): Target venue ID. If not provided, uses the venue from JWT token.
 *
 * Response:
 * {
 *   userId: string,
 *   venueId: string,
 *   organizationId: string,
 *   role: string,
 *   corePermissions: string[],
 *   whiteLabelEnabled: boolean,
 *   enabledFeatures: string[],
 *   featureAccess: { [code: string]: { allowed: boolean, reason?: string, dataScope: string } },
 *   featureMetadata: { [code: string]: FeatureMetadata }
 * }
 */
router.get('/access', authenticateTokenMiddleware, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const authContext = (req as any).authContext
    const { userId } = authContext

    // La sucursal del query o, si no viene, la del token (la sesión del alta, 'pending', no es una sucursal → 409).
    const targetVenueId = (req.query.venueId as string) || exigirSucursalDelToken(authContext)

    logger.info(`me.routes: Getting access for user ${userId} in venue ${targetVenueId}`, {
      isImpersonating: !!authContext.isImpersonating,
    })

    // Create a cache for this request (useful if we add more endpoints that need access)
    const cache = createAccessCache()

    // When impersonating, disable the SUPERADMIN bypass so the access payload matches
    // the target's effective access — not the real SUPERADMIN's.
    const impersonation =
      authContext.isImpersonating && authContext.impersonation
        ? {
            isImpersonating: true as const,
            mode: authContext.impersonation.mode,
            ...(authContext.impersonation.mode === 'role' ? { forcedRole: authContext.role } : {}),
          }
        : undefined

    const access = await getUserAccess(userId, targetVenueId, cache, impersonation)

    res.json(access)
  } catch (error) {
    next(errorDeAccesoParaElPanel(error))
  }
})

/**
 * `getUserAccess` avisa «sin acceso» y «no existe» con un Error simple (→ 500). En ESTA ruta, que el panel llama con la sucursal
 * que recuerda (también la de otra cuenta), se contesta 403 / 404 en español y sin ids (hz:e2ddd08c:D2). No se cambia en
 * `getUserAccess`: ~30 llamadores (cola sin red, turno de la TPV, merma, MCP) deciden sus reintentos por ese Error simple.
 */
function errorDeAccesoParaElPanel(error: unknown): unknown {
  if (Object.getPrototypeOf(error) !== Error.prototype) return error
  const { message } = error as Error
  if (/^User \S+ has no access to venue \S+$/.test(message))
    return new ForbiddenError('No tienes acceso a esta sucursal.', 'VENUE_ACCESS_DENIED')
  if (/^Venue \S+ not found$/.test(message)) return new NotFoundError('Esta sucursal no existe.', 'VENUE_NOT_FOUND')
  return error
}

/**
 * GET /api/v1/me/venues
 *
 * Get all venues the current user has access to, with their roles.
 * Useful for venue selectors and multi-venue dashboards.
 *
 * Response:
 * {
 *   venues: [
 *     {
 *       id: string,
 *       name: string,
 *       slug: string,
 *       role: string,
 *       organizationId: string,
 *       organizationName: string
 *     }
 *   ]
 * }
 */
router.get('/venues', authenticateTokenMiddleware, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const authContext = (req as any).authContext
    const { userId } = authContext

    // Import prisma here to avoid circular dependencies
    const prisma = (await import('@/utils/prismaClient')).default

    const staffVenues = await prisma.staffVenue.findMany({
      where: {
        staffId: userId,
        active: true,
      },
      select: {
        role: true,
        venue: {
          select: {
            id: true,
            name: true,
            slug: true,
            organizationId: true,
            organization: {
              select: {
                name: true,
              },
            },
          },
        },
      },
      orderBy: {
        venue: {
          name: 'asc',
        },
      },
    })

    const venues = staffVenues.map(sv => ({
      id: sv.venue.id,
      name: sv.venue.name,
      slug: sv.venue.slug,
      role: sv.role,
      organizationId: sv.venue.organizationId,
      organizationName: sv.venue.organization.name,
    }))

    res.json({ venues })
  } catch (error) {
    next(error)
  }
})

export default router
