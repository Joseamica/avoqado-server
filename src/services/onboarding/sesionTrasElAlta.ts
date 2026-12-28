import { Prisma, StaffRole, VenueStatus } from '@prisma/client'
import type { Response } from 'express'
import logger from '../../config/logger'
import { OPERATIONAL_VENUE_STATUSES, ROLES_THAT_OPEN_A_SUSPENDED_VENUE, SUSPENDED_VENUE_STATUSES } from '../../lib/venueStatus.constants'
import prisma from '../../utils/prismaClient'
import { ponerCookiesDeSesion } from '../../utils/cookiesDeSesion'
import { esSucursalReal } from '../../utils/sucursalDelToken'
import { motivoDeConcesionInvalidada } from '../../utils/passwordChangeGuard'
import { revokeSession } from '../auth/session.service'
import { invalidateSession } from '../auth/sessionCache'
import * as authService from '../dashboard/auth.service'

/** Lo que la renovación lee de la sesión de la petición (el `authContext` del middleware o el del token en `/auth/status`). */
export interface SesionDelAlta {
  userId?: string
  orgId?: string
  venueId?: string | null
  isImpersonating?: boolean
  emitidoMs?: number
}

/**
 * Terminar el alta reemite la sesión con la sucursal REAL (monitor de producción, 19-oct).
 *
 * El alta emite el token del panel con `venueId = 'pending'` (signup.service.ts) y la cookie dura 24 h: sin esto,
 * todo lo que toma la sucursal sólo del token (`/dashboard/tokens/*`, `/google-calendar/oauth/init`) fallaba un día
 * entero. Se hace EXACTAMENTE como el cambio de sucursal: `switchVenueForStaff` (misma verificación de acceso, misma
 * Session y mismo grant de refresco) y las mismas cookies. La usan «Entrar» (`completeV2Onboarding`) y `/auth/status`, con la
 * sucursal que da `sucursalParaSesionSinSucursal`.
 *
 * Nunca bloquea: la sucursal ya existe, y sin tokens nuevos la persona puede cambiar de sucursal o volver a
 * entrar. No se reemite:
 * - suplantando: sería darle al superadmin una sesión normal a nombre de la persona suplantada;
 * - si la sesión YA tenía una sucursal real: un reintento desde otra pestaña no le cambia la sucursal en silencio;
 * - si hubo un corte de sesiones («cerrar todas», cambio de contraseña, cuenta desactivada) después de emitirse el
 *   token del alta (Codex r1/r2). Se revisa DESPUÉS de crear la sesión nueva, nunca antes: el corte escribe su fecha y
 *   luego cierra las Session vivas (`cerrarSesionesDeStaff`), así que la nueva o ya existía y el corte la cierra, o el
 *   corte ya se ve aquí y la cerramos nosotros. Revisar antes dejaba la ventana entre la revisión y `createSession`.
 */
export async function renovarSesionConLaSucursal(sesion: SesionDelAlta | undefined, res: Response, venueId: string): Promise<void> {
  if (!sesion?.userId || sesion.isImpersonating || esSucursalReal(sesion.venueId)) return
  try {
    const { accessToken, refreshToken, sessionId } = await authService.switchVenueForStaff(sesion.userId, sesion.orgId as string, venueId)
    const emitido = typeof sesion.emitidoMs === 'number' ? new Date(sesion.emitidoMs) : undefined
    if (await motivoDeConcesionInvalidada(sesion.userId, emitido)) {
      const motivo = 'sessions_revoked_during_onboarding'
      // hz:5e806e4b:D7: la lápida sólo si ESTA llamada la cerró; si el corte ya la cerró, conserva su motivo.
      if ((await revokeSession(sessionId, motivo)) === 1) await invalidateSession(sessionId, motivo)
      return
    }
    ponerCookiesDeSesion(res, accessToken, refreshToken)
  } catch (error) {
    // error, no warn: sin esto la persona se queda 24 h en «sucursal pendiente» y el monitor debe verlo.
    logger.error('No se pudo renovar la sesión con la sucursal al terminar el alta', { userId: sesion.userId, venueId, error })
  }
}

/**
 * La sucursal que le toca a una sesión del panel que nació SIN sucursal (`pending` o `pending-invitation`), o `null`. Una sola regla para
 * el alta que terminó sin el navegador (H0), la sucursal que creó el equipo (hz:99e19f75:D9) y la invitación de otro negocio (D22).
 *
 * - Cualquiera suya en la que pueda entrar, igual que en `loginStaff`: operativa, o suspendida si es su dueña o administradora. Nunca una
 *   cerrada: el cambio de sucursal la rechaza.
 * - Menos la provisional de su propia alta, que sigue en el asistente: su dueña, todavía en ONBOARDING y con la marca que sólo pone el
 *   alta propia (`onboardingCompletedAt` de la sucursal; la que crea el equipo no la trae).
 * - Con varias, la última que aceptó: es la que el panel abre al aceptar, y aceptar siempre vuelve a escribir `startDate`.
 */
export async function sucursalParaSesionSinSucursal(staffId: string): Promise<string | null> {
  const ultimaAceptada = (donde: Prisma.StaffVenueWhereInput) =>
    prisma.staffVenue.findFirst({
      where: { staffId, active: true, staff: { active: true }, ...donde },
      orderBy: [{ startDate: 'desc' }, { venueId: 'asc' }],
      select: { venueId: true },
    })
  // Una que opera va primero, como en `loginStaff`: la sesión no nace en la suspendida si hay otra.
  const suya =
    (await ultimaAceptada({
      venue: { status: { in: OPERATIONAL_VENUE_STATUSES } },
      NOT: { role: StaffRole.OWNER, venue: { status: VenueStatus.ONBOARDING, onboardingCompletedAt: { not: null } } },
    })) ?? (await ultimaAceptada({ role: { in: ROLES_THAT_OPEN_A_SUSPENDED_VENUE }, venue: { status: { in: SUSPENDED_VENUE_STATUSES } } }))
  return suya?.venueId ?? null
}
