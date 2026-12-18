import logger from '@/config/logger'
import { AuthenticationError, NotFoundError, UnauthorizedError } from '../../../errors/AppError'
import type { UsuarioDeGoogle } from './paseDeGoogleDelPos'

/**
 * Qué cuenta de Avoqado puede abrir esta persona de Google (POS, hz:6bfcd3a1:D1, y conector de IA, hz:456f47b2:D1).
 * 🔴 El orden es el contrato de seguridad y aquí no se escribe nada: quien llama liga después. No revisa `lockedUntil` ni
 * contraseña: Google es otra prueba.
 */
export async function cuentaDeGoogle<T extends { id: string; active: boolean; googleId: string | null }>(
  google: UsuarioDeGoogle,
  leer: (email: string) => Promise<T | null>,
): Promise<T> {
  if (!google.emailVerified) throw new UnauthorizedError('Tu correo no está verificado en Google.', 'GOOGLE_EMAIL_NOT_VERIFIED')

  const email = google.email.toLowerCase()
  const staff = await leer(email)
  if (!staff) {
    throw new NotFoundError(
      'No encontramos una cuenta de Avoqado con ese correo. Si te invitaron, acepta la invitación desde tu correo; si eres el dueño, crea tu cuenta en dashboard.avoqado.io.',
      'GOOGLE_ACCOUNT_NOT_FOUND',
    )
  }

  if (!staff.active) throw new AuthenticationError('Tu cuenta está desactivada')

  // ¿De quién es el correo? Ligada: tiene que ser la misma cuenta de Google. Sin ligar: sólo si Google es el dueño del
  // buzón (gmail.com o Workspace); el resto prueba con contraseña.
  if (staff.googleId) {
    if (staff.googleId !== google.sub) {
      // Sin correo, token ni sub en el registro: sólo quién y por qué.
      logger.warn('Google: cuenta ligada a otra cuenta de Google', { staffId: staff.id, reason: 'sub-distinto' })
      throw new UnauthorizedError('Esta cuenta está ligada a otra cuenta de Google.', 'GOOGLE_ACCOUNT_MISMATCH')
    }
  } else if (!email.endsWith('@gmail.com') && !google.hd) {
    throw new UnauthorizedError(
      'Esta cuenta todavía no está ligada a Google. Entra con tu correo y contraseña.',
      'GOOGLE_ACCOUNT_NOT_LINKED',
    )
  }
  return staff
}
