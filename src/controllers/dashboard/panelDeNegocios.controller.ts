/**
 * Las dos puertas del panel de varios negocios. La frontera es la lista de sucursales de esta persona, leída de la base en cada petición:
 * nada de lo que pida la dirección suma una que no esté ahí.
 */
import type { NextFunction, Request, Response } from 'express'

import { ForbiddenError } from '@/errors/AppError'
import type { ConsultaDelPanel } from '@/schemas/dashboard/panelDeNegocios.schema'
import { esSesionDelPanel } from '@/services/access/duenoDeEstaOrganizacion'
import { esSuperadminReal } from '@/services/access/rolVigente'
import { armarPanel } from '@/services/negocios/panelDeNegocios.service'
import { sucursalesDeLaOrganizacion, sucursalesDelDueno, type SucursalDelPanel } from '@/services/negocios/sucursalesDelDueno'

async function responder(req: Request, res: Response, suyas: SucursalDelPanel[]) {
  const { periodo, venueIds } = req.query as unknown as ConsultaDelPanel
  const elegidas = venueIds ? suyas.filter(s => venueIds.includes(s.id)) : suyas
  // Con una sola ajena no sale ninguna cifra, tampoco de las suyas.
  if (venueIds && elegidas.length < venueIds.length) throw new ForbiddenError('No tienes acceso a una de esas sucursales')
  // Las que puede elegir en el filtro, sin mirar qué pidió: `venues` trae sólo las elegidas y esconde las cerradas sin movimientos.
  const venueOptions = suyas.map(s => ({
    venueId: s.id,
    name: s.name,
    organizationName: s.organizationName,
    closed: s.status === 'CLOSED',
  }))
  res.json({ success: true, data: { ...(await armarPanel(elegidas, periodo)), venueOptions } })
}

/** Donde es dueño. Vacío es 403: quien dejó de serlo deja de ver con el mismo token. */
async function donde(staffId: string, organizationId?: string): Promise<SucursalDelPanel[]> {
  const suyas = (await sucursalesDelDueno(staffId)).filter(s => !organizationId || s.organizationId === organizationId)
  if (suyas.length === 0) throw new ForbiddenError('Sólo el dueño puede ver el panel de sus negocios')
  return suyas
}

/** `GET /my-businesses/overview`: todos sus negocios, sólo desde el panel de la propia persona. */
export async function misNegocios(req: Request, res: Response, next: NextFunction) {
  try {
    const sesion = req.authContext!
    if (!esSesionDelPanel(sesion)) throw new ForbiddenError('Esto sólo se puede ver desde el panel de Avoqado')
    await responder(req, res, await donde(sesion.userId))
  } catch (error) {
    next(error)
  }
}

/** `GET /organizations/:orgId/panel`: uno de sus negocios. `checkOwnerAccess` ya dijo que entra; el SUPERADMIN ve todas sus sucursales. */
export async function unNegocio(req: Request, res: Response, next: NextFunction) {
  try {
    const { orgId } = req.params
    const { userId } = req.authContext!
    await responder(req, res, (await esSuperadminReal(userId)) ? await sucursalesDeLaOrganizacion(orgId) : await donde(userId, orgId))
  } catch (error) {
    next(error)
  }
}
