/**
 * Las dos puertas del panel de varios negocios. La frontera es la lista de sucursales de esta persona, leída de la base en cada petición:
 * nada de lo que pida la dirección suma una que no esté ahí.
 */
import type { NextFunction, Request, Response } from 'express'

import { ForbiddenError } from '@/errors/AppError'
import type { ConsultaDelPanel } from '@/schemas/dashboard/panelDeNegocios.schema'
import { esSesionDelPanel } from '@/services/access/duenoDeEstaOrganizacion'
import { esSuperadminReal } from '@/services/access/rolVigente'
import { PERMISOS_DE_LOS_AVISOS } from '@/services/negocios/avisosDelPanel'
import { armarPanel } from '@/services/negocios/panelDeNegocios.service'
import { sucursalesDeLaOrganizacion, sucursalesDelDueno, type SucursalDelPanel } from '@/services/negocios/sucursalesDelDueno'
import { sucursalesDelPanel } from '@/services/negocios/sucursalesDelGerente'

type LasQueVe = Awaited<ReturnType<typeof sucursalesDelPanel>>

/** `deGerente`: cuáles son suyas y qué puede en las demás. Sin él, todas son suyas. */
async function responder(req: Request, res: Response, suyas: SucursalDelPanel[], deGerente?: Omit<LasQueVe, 'sucursales'>) {
  const { periodo, venueIds } = req.query as unknown as ConsultaDelPanel
  const elegidas = venueIds ? suyas.filter(s => venueIds.includes(s.id)) : suyas
  // Con una sola ajena no sale ninguna cifra, tampoco de las suyas.
  if (venueIds && elegidas.length < venueIds.length) throw new ForbiddenError('No tienes acceso a una de esas sucursales', 'SUCURSAL_AJENA')
  // Las que puede elegir en el filtro, sin mirar qué pidió: `venues` trae sólo las elegidas y esconde las cerradas sin movimientos.
  const venueOptions = suyas.map(s => ({
    venueId: s.id,
    name: s.name,
    organizationName: s.organizationName,
    closed: s.status === 'CLOSED',
  }))
  const panel = await armarPanel(elegidas, periodo, undefined, { puede: deGerente?.puede })
  const managed = deGerente ? suyas.filter(s => !deGerente.propias.has(s.id)).map(s => s.id) : []
  // En alguna elegida hay avisos que no le salen, por su puesto o por el plan: la pantalla no debe decir «todo en orden».
  let alertsLimited = false
  if (deGerente && panel.review) {
    const { sales, cash } = panel.review.withoutPlan
    const esPropia = (id: string) => deGerente.propias.has(id)
    alertsLimited =
      [...sales, ...cash].some(id => !esPropia(id)) || elegidas.some(s => PERMISOS_DE_LOS_AVISOS.some(p => !deGerente.puede(p, s.id)))
    // El plan de una sucursal ajena no es cosa suya: lo que le falta ahí no se le ofrece.
    panel.review.withoutPlan = { sales: sales.filter(esPropia), cash: cash.filter(esPropia) }
  }
  res.json({
    success: true,
    data: {
      ...panel,
      venueOptions,
      ...(managed.length > 0 && { managed }),
      ...(alertsLimited && { alertsLimited }),
      ...(deGerente && deGerente.sinPlan > 0 && { withoutPlan: { venues: deGerente.sinPlan } }),
    },
  })
}

/** Las de ese negocio, si es su dueño. Vacío es 403: quien dejó de serlo deja de ver con el mismo token. */
async function donde(staffId: string, organizationId: string): Promise<SucursalDelPanel[]> {
  const suyas = (await sucursalesDelDueno(staffId)).filter(s => s.organizationId === organizationId)
  if (suyas.length === 0) throw new ForbiddenError('Sólo el dueño puede ver el panel de sus negocios')
  return suyas
}

/** `GET /my-businesses/overview`: sus negocios y las sucursales donde ya ve reportes, sólo desde el panel de la propia persona. */
export async function misNegocios(req: Request, res: Response, next: NextFunction) {
  try {
    const sesion = req.authContext!
    if (!esSesionDelPanel(sesion)) throw new ForbiddenError('Esto sólo se puede ver desde el panel de Avoqado')
    const { sucursales, ...deGerente } = await sucursalesDelPanel(sesion.userId)
    if (sucursales.length === 0) throw new ForbiddenError('No tienes varias sucursales para ver juntas', 'SIN_VARIAS_SUCURSALES')
    await responder(req, res, sucursales, deGerente)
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
