import prisma from '../../utils/prismaClient'
import { ConflictError } from '../../errors/AppError'
import { cuentaDeGoogle } from '../auth/google/cuentaDeGoogle'
import { ligarCuentaConGoogle } from '../auth/google/ligarCuentaConGoogle'
import { leerPaseDeAndroid, leerPaseDeEscritorio } from '../auth/google/paseDeGoogleDelPos'
import { STAFF_DEL_LOGIN_POS, emitirSesionDelPos, ordenarSucursalesParaEntrar, pickOperationalVenueForLogin } from './auth.mobile.service'

export type PaseDelPos = { state: string; codeVerifier: string } | { code: string; codeVerifier: string; redirectUri: string }

/**
 * Entrar al POS con Google (hz:6bfcd3a1:D1). 🔴 El orden es el contrato de seguridad:
 * nada se escribe antes del paso 6 (ligar). No revisa `lockedUntil` ni contraseña: Google es otra prueba.
 */
export async function entrarAlPosConGoogle(
  pase: PaseDelPos,
  rememberMe: boolean | undefined,
  deviceId: string | undefined,
  puedeElegir = false,
  ipAddress?: string,
) {
  // 1-5. Leer el pase y saber qué cuenta puede abrir (regla compartida con el conector de IA).
  const google = 'state' in pase ? await leerPaseDeAndroid(pase) : await leerPaseDeEscritorio(pase)
  const staff = await cuentaDeGoogle(google, email => prisma.staff.findUnique({ where: { email }, select: STAFF_DEL_LOGIN_POS }))

  // Sólo revisa (lanza lo mismo que la contraseña): si no puede entrar, no se liga ni se anula nada.
  // En el mismo orden que la sesión, para que la bitácora del paso 6 quede en la organización a la que entra.
  const sucursal = pickOperationalVenueForLogin(await ordenarSucursalesParaEntrar(staff.id, staff.venues, deviceId), 'NO_VENUE_ACCESS')

  // 6. Primera escritura, siempre: es el candado (mismo correo, activa, misma contraseña) antes de emitir la sesión.
  const { aplicada } = await ligarCuentaConGoogle(
    staff,
    { sub: google.sub, picture: google.picture },
    sucursal.venue.organizationId ?? null,
    { siempreEscribir: true },
  )
  if (!aplicada) throw new ConflictError('Vuelve a intentarlo.', 'GOOGLE_ACCOUNT_CHANGED')

  // 7. Sesión.
  return emitirSesionDelPos(staff, 'google', rememberMe, deviceId, puedeElegir, ipAddress)
}
