import { NextFunction, Request, Response } from 'express'
import { StaffRole } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { ForbiddenError } from '@/errors/AppError'
import { OPERATIONAL_VENUE_STATUSES } from '@/lib/venueStatus.constants'
import { esPanelConSucursal } from '@/services/access/duenoDeEstaOrganizacion'
import { rolVigente } from '@/services/access/rolVigente'
import { logAction } from '@/services/dashboard/activity-log.service'
import { ipDelCliente } from '@/utils/clientIp'
import { esSucursalReal } from '@/utils/sucursalDelToken'
import { resolveRequestVenueId } from './checkPermission.middleware'

/**
 * Para las rutas SIN `:venueId`: la petición opera en la sucursal que la persona tiene en pantalla (`x-venue-id`), no en la de su sesión.
 *
 * El panel abre la última sucursal usada y la sesión puede ser de otra (volver a entrar, una liga, dos pestañas): «Tokens IA» enseñaba la
 * tarjeta de una sucursal y cobraba la de la otra, y Google Calendar se conectaba a la otra (hz:99e19f75:D21).
 *
 * Va justo después de `authenticateTokenMiddleware`. Deja `authContext` con la sucursal, la organización y el puesto DE AHÍ, así que
 * `authorizeRole` y el controlador miran la misma. Sin acceso contesta 403 y nunca cae a la sucursal de la sesión. Mismo alcance que «Menú»
 * (`esPanelConSucursal`): una sesión de aparato es de una sola sucursal, y de otra organización sólo se abre una sucursal operativa.
 * Si el panel no la manda (una versión vieja), o la sesión aún no tiene sucursal, todo sigue como siempre.
 */
export async function enLaSucursalDeLaPantalla(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const sesion = req.authContext
  const venueId = sesion && resolveRequestVenueId(req, sesion)
  if (!sesion || !venueId || venueId === sesion.venueId || !esSucursalReal(sesion.venueId)) return next()
  try {
    // «Ver como» sólo lee, y `rolVigente` confirma que quien mira sigue siendo superadmin.
    const role = sesion.isImpersonating || esPanelConSucursal(sesion) ? await rolVigente({ ...sesion, venueId }) : null
    const venue = role && (await prisma.venue.findUnique({ where: { id: venueId }, select: { organizationId: true, status: true } }))
    const seAbre =
      venue && (role === StaffRole.SUPERADMIN || venue.organizationId === sesion.orgId || OPERATIONAL_VENUE_STATUSES.includes(venue.status))
    if (!seAbre) {
      void logAction({
        staffId: sesion.userId,
        venueId,
        action: 'PERMISSION_DENIED',
        entity: 'venue-access',
        data: { reason: 'no_venue_access', method: req.method, path: req.originalUrl?.split('?')[0] },
        ipAddress: ipDelCliente(req),
      })
      throw new ForbiddenError('No tienes acceso a esta sucursal.', 'VENUE_ACCESS_DENIED')
    }
    req.authContext = { ...sesion, venueId, orgId: venue.organizationId, role }
    next()
  } catch (error) {
    next(error)
  }
}
