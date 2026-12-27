import jwt from 'jsonwebtoken'
import logger from '@/config/logger'
import { verifyRefreshToken, type RefreshTokenPayload } from '@/jwt.service'
import prisma from '@/utils/prismaClient'
import { hashToken } from './refreshGrant.service'

/**
 * hz:1122f93f:D4 · quién presenta este refresh del POS, o `null` si no vale. Cambiar `REFRESH_TOKEN_SECRET` no saca a nadie: si la firma no es
 * de la llave vigente, lo reconoce su HUELLA. `RefreshGrant` guarda el SHA-256 de cada refresh que dio este SERVIDOR, y cada uno lleva 16
 * bytes al azar que no se guardan en ningún lado: un token cuya huella ya existe es, letra por letra, uno que salió de aquí. Es lo mismo que
 * un refresh opaco (`tokenDeCampo.ts`), y sirve igual al regresar a la llave de antes.
 *
 * - Sin `sid` no hay huella que buscar: con otra llave no vale.
 * - Aquí no se revoca nada: un token inventado con el `sid` de otra persona no la saca. Si está vivo, consumido o revocado lo decide `rotateGrant`.
 * - 🔴 Si la base no contesta, LANZA. «No vale» es un 401 y las apps cierran la sesión; una falla pasajera es un 5xx y la conservan.
 */
export async function leerRefreshDelPos(token: string): Promise<RefreshTokenPayload | null> {
  try {
    return verifyRefreshToken(token)
  } catch (error) {
    if ((error as Error).message !== 'invalid signature') return null
  }
  const pase = jwt.decode(token) as (RefreshTokenPayload & { exp?: number }) | null
  if (!pase?.sub || !pase.sid || !pase.exp || pase.exp * 1000 <= Date.now()) return null
  const grant = await prisma.refreshGrant.findUnique({ where: { tokenHash: hashToken(token) }, select: { sessionId: true } })
  if (grant?.sessionId !== pase.sid) return null
  logger.info('🔐 [MOBILE AUTH] Refresh reconocido por su huella (firmado con otra llave)', { sessionId: pase.sid })
  return pase
}
