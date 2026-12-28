/**
 * S7 — pertenencia en los endpoints del alta (spec 2026-09-17 § 7.7).
 *
 * 🔴 EL DEFECTO QUE CIERRA, y es objetivo, no una preferencia: hoy
 * `GET /onboarding/organizations/:organizationId/progress` **no pide token** y devuelve
 * `v2SetupData` entero, que incluye la **CLABE** del negocio (`onboarding.controller.ts:254`).
 * Con un cuid de organización, cualquiera en internet la lee. Los demás endpoints V2 sí piden
 * token pero **ninguno comprueba que el token sea de ESA organización**, así que un OWNER
 * legítimo de otra organización puede leer y escribir el alta ajena.
 *
 * Es una copia de `requireOrgOwner` (`routes/dashboard/organizationDashboard.routes.ts`) que lee
 * `req.params.organizationId` en vez de `req.params.orgId`, y que responde con el `AppError` de
 * la casa para que el formato del error sea el mismo que el del resto del alta.
 */
import { NextFunction, Request, Response } from 'express'
import prisma from '../utils/prismaClient'
import { ForbiddenError, UnauthorizedError } from '../errors/AppError'
import { esSuperadminDeLaSesion } from '../services/access/rolVigente'
import { logAction } from '../services/dashboard/activity-log.service'
import { redactUrlSecrets } from './requestLogger'
import { ipDelCliente } from '@/utils/clientIp'

interface AuthContextShape {
  userId?: string
  role?: string
  venueId?: string
  origen?: string
  terminalSerialNumber?: string
}

/**
 * hz:9ec1f8a5:D3: el progreso del alta trae la CLABE y las ligas del KYC (INE, carátula bancaria). Una sesión de aparato
 * abierta por PIN (TPV: `terminalSerialNumber`; POS: `origen`) o la de la ayuda por WhatsApp es de un aparato compartido:
 * no entra al alta aunque la persona sea la dueña. Ninguna app de aparato usa el alta (sólo DASHBOARD y SUPERADMIN).
 * «Ver como» sí pasa, a propósito: lo opera un superadmin.
 */
function exigeSesionDelPanel(authContext: AuthContextShape): void {
  if (authContext.terminalSerialNumber || authContext.origen || authContext.venueId === 'support-personal') {
    throw new ForbiddenError('El alta del negocio sólo se hace desde el panel de Avoqado, no desde un aparato', 'PANEL_SESSION_REQUIRED')
  }
}

/** Resuelve la organización del parámetro; separado para poder reusarlo con `venueId`. */
async function exigeOwner(authContext: AuthContextShape | undefined, organizationId: string | undefined): Promise<void> {
  if (!authContext?.userId) throw new UnauthorizedError('Necesitas iniciar sesión', 'AUTH_REQUIRED')

  // SUPERADMIN pasa, igual que en `requireOrgOwner`: es quien resuelve altas atoradas.
  // Antes que el superadmin: un SUPERADMIN que entró por PIN a un aparato tampoco abre el alta (Codex r1 de D3).
  exigeSesionDelPanel(authContext)
  if (await esSuperadminDeLaSesion(authContext)) return

  if (!organizationId) throw new ForbiddenError('Solo el propietario de este negocio puede hacer esto', 'ORG_OWNER_REQUIRED')

  // hz:0817eb11:D5: la fila activa NO basta; la persona también debe seguir activa (la baja no siempre toca esta fila).
  // Misma regla que `requireOrgOwner` y `checkOwnerAccess`.
  const ownership = await prisma.staffOrganization.findFirst({
    where: { staffId: authContext.userId, organizationId, isActive: true, role: 'OWNER', staff: { active: true } },
    select: { id: true },
  })
  if (!ownership) {
    throw new ForbiddenError('Solo el propietario de este negocio puede hacer esto', 'ORG_OWNER_REQUIRED')
  }
}

/**
 * Un 403 del alta deja rastro, como cualquier otro rechazo de permisos (`checkPermission`): alguien con
 * sesión intentó tocar el alta de un negocio que no es suyo. El 401 no — no hay a quién atribuirlo.
 *
 * 🔴 Codex ronda 7, P2: el asiento va con el negocio ATACADO en sus columnas (`organizationId`,
 * `venueId`); con los ids sólo en `data`, la bitácora de ese negocio —que filtra por columna— no lo
 * mostraba nunca. Pero sólo si el negocio EXISTE: un id inventado en la columna rompe la llave
 * foránea y el asiento se pierde. Si no existe, el id se queda en `data`.
 */
function auditarRechazo(req: Request, error: unknown, pedido: { organizationId?: string; venueId?: string }): void {
  if (!(error instanceof ForbiddenError)) return
  const authContext = (req as unknown as { authContext?: AuthContextShape }).authContext
  if (!authContext?.userId) return
  const staffId = authContext.userId
  void (async () => {
    let columnas: { organizationId?: string; venueId?: string } = {}
    try {
      if (pedido.venueId) {
        const venue = await prisma.venue.findUnique({ where: { id: pedido.venueId }, select: { id: true, organizationId: true } })
        if (venue) columnas = { venueId: pedido.venueId, organizationId: venue.organizationId ?? undefined }
      } else if (pedido.organizationId) {
        const org = await prisma.organization.findUnique({ where: { id: pedido.organizationId }, select: { id: true } })
        if (org) columnas = { organizationId: pedido.organizationId }
      }
    } catch {
      // Sin la consulta el asiento se escribe igual, sólo sin columnas: la bitácora nunca tumba el rechazo.
    }
    await logAction({
      staffId,
      ...columnas,
      action: 'PERMISSION_DENIED',
      entity: 'onboarding',
      entityId: pedido.organizationId ?? pedido.venueId,
      data: { reason: error.code ?? 'ORG_OWNER_REQUIRED', ...pedido, method: req.method, path: redactUrlSecrets(req.originalUrl) },
      ipAddress: ipDelCliente(req),
      userAgent: typeof req.get === 'function' ? req.get('user-agent') : undefined,
    })
  })().catch(() => undefined)
}

export async function requireOnboardingOrgOwner(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    await exigeOwner((req as unknown as { authContext?: AuthContextShape }).authContext, req.params.organizationId)
    next()
  } catch (error) {
    auditarRechazo(req, error, { organizationId: req.params.organizationId })
    next(error)
  }
}

/**
 * Misma comprobación, para las rutas que traen `venueId` en vez de `organizationId`
 * (`POST /onboarding/venues/:venueId/plan-setup-intent`). Resuelve la organización del local
 * ANTES de comprobar.
 *
 * 🔴 Un local que no existe responde **403**, no 404: un 404 le confirmaría a quien prueba a
 * ciegas qué ids son reales.
 */
export async function requireOnboardingVenueOwner(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const authContext = (req as unknown as { authContext?: AuthContextShape }).authContext
    if (!authContext?.userId) throw new UnauthorizedError('Necesitas iniciar sesión', 'AUTH_REQUIRED')
    exigeSesionDelPanel(authContext)
    if (await esSuperadminDeLaSesion(authContext)) return next()

    const venue = await prisma.venue.findUnique({ where: { id: req.params.venueId }, select: { organizationId: true } })
    await exigeOwner(authContext, venue?.organizationId)
    next()
  } catch (error) {
    auditarRechazo(req, error, { venueId: req.params.venueId })
    next(error)
  }
}
