import prisma from '@/utils/prismaClient'
import { ForbiddenError } from '@/errors/AppError'
import { comprobarContrasena } from '@/services/auth/comprobarContrasena'

/** Thrown for any login failure shown on the consent page. Message is user-safe. */
export class McpLoginError extends Error {}

const GENERIC = 'Correo o contraseña incorrectos. Si abriste tu cuenta con Google, usa «Continuar con Google».'

/**
 * Verify operator credentials for the MCP consent page. Mirrors loginStaff: active + lockout + password + emailVerified.
 * Returns the Staff id. Throws McpLoginError on any failure.
 */
export async function authenticateForMcp(emailRaw: string, password: string): Promise<string> {
  const email = emailRaw.trim().toLowerCase()
  const staff = await prisma.staff.findUnique({
    where: { email },
    select: {
      id: true,
      password: true,
      active: true,
      emailVerified: true,
      lockedUntil: true,
      venues: { where: { active: true }, select: { venueId: true }, take: 1 },
    },
  })
  if (!staff || !staff.password) throw new McpLoginError(GENERIC)
  if (!staff.active) throw new McpLoginError('Tu cuenta está desactivada.')

  // La misma cuenta de fallos y el mismo bloqueo que las demás entradas (hz:99e19f75:D13), con el texto de esta página.
  const cuenta = { id: staff.id, password: staff.password, lockedUntil: staff.lockedUntil }
  const correcta = await comprobarContrasena(cuenta, password, staff.venues[0]?.venueId ?? null).catch(e => {
    if (e instanceof ForbiddenError)
      throw new McpLoginError('Tu cuenta está bloqueada por demasiados intentos. Vuelve a intentarlo en máximo una hora.')
    throw e
  })
  if (!correcta) throw new McpLoginError(GENERIC)

  if (!staff.emailVerified) throw new McpLoginError('Verifica tu correo antes de conectar.')

  return staff.id
}
