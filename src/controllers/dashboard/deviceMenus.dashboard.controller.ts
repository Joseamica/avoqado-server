/**
 * Menú del aparato — «Qué muestra cada aparato» del DASHBOARD. Controlador delgado: el servicio valida las reglas y escribe
 * el ActivityLog. Responde la forma del contrato tal cual (sin sobre `{ success, data }`), como el resto de `tpvs`.
 */
import { NextFunction, Request, Response } from 'express'
import * as venueService from '../../services/dashboard/venue.dashboard.service'
import { esSuperadminDeLaSesion } from '../../services/access/rolVigente'
import { esPanelConSucursal } from '../../services/access/duenoDeEstaOrganizacion'
import { listDeviceMenuOptions, listDeviceMenus, setTerminalMenus } from '../../services/devices/deviceMenus.service'

/** El negocio de la URL es de la organización del token, o el panel lo abrió desde la liga (SUPERADMIN entra a cualquiera), como `menu.dashboard.controller`. */
async function checkVenueAccess(req: Request): Promise<void> {
  const auth = (req as any).authContext as { userId?: string; orgId?: string; role?: string } | undefined
  if (!auth?.orgId) throw new Error('Authentication context not found. Organization ID is missing.')
  // hz:0817eb11:D6: «SUPERADMIN» lo confirma la base, no el token (24 h).
  await venueService.assertVenueAccessible(auth.orgId, req.params.venueId, {
    skipOrgCheck: await esSuperadminDeLaSesion(auth),
    oOperativa: esPanelConSucursal(auth),
  })
}

const h =
  (fn: (req: Request) => Promise<unknown>) =>
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      await checkVenueAccess(req)
      res.status(200).json(await fn(req))
    } catch (error) {
      next(error)
    }
  }

// `query` ya viene validada y con sus defaults (deviceMenus.schema).
export const listDeviceMenusHandler = h(req => {
  const { page, pageSize } = req.query as unknown as { page: number; pageSize: number }
  return listDeviceMenus(req.params.venueId, page, pageSize)
})

export const listDeviceMenuOptionsHandler = h(req => {
  const { search, page, pageSize } = req.query as unknown as { search?: string; page: number; pageSize: number }
  return listDeviceMenuOptions(req.params.venueId, { search, page, pageSize })
})

export const setTerminalMenusHandler = h(req =>
  setTerminalMenus(req.params.venueId, req.params.tpvId, req.body.menuIds, (req as any).authContext?.userId ?? null),
)
