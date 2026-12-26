import { randomUUID } from 'crypto'
import jwt from 'jsonwebtoken'
import { operationHash } from '@/utils/operationHash'
import type { McpScope } from './scope'

const audience = 'avoqado-mcp-confirmation'
/** Las que se aplican una sola vez. Con otro nombre, un servidor que no sabe de recibos (al regresar la publicación) no las reconoce. */
const audienceUnaVez = `${audience}-una-vez`
export const CONFIRMATION_TTL = 600

function secret(): string {
  const key = process.env.ACCESS_TOKEN_SECRET
  if (!key) throw new Error('ACCESS_TOKEN_SECRET is not set')
  return key
}

/**
 * `cambio` (huella de lo que se pidió, ver `confirmationReceipt.ts`): esta confirmación se aplica una sola vez, así que cada vista previa firma
 * un token distinto; sin eso, dos idénticas en el mismo segundo dan el MISMO y el segundo cambio parecería una repetición. Las que firman por
 * su cuenta y usan el token como llave no lo pasan y siguen igual.
 */
export function issueConfirmation(scope: McpScope, tool: string, args: unknown, cambio?: string, destino?: string | null): string {
  return jwt.sign(
    { sub: scope.staffId, org: scope.activeOrg, tool, hash: operationHash(args), ...(cambio && { cambio }), ...(destino && { destino }) },
    secret(),
    {
      algorithm: 'HS256',
      audience: cambio ? audienceUnaVez : audience,
      expiresIn: CONFIRMATION_TTL,
      ...(cambio && { jwtid: randomUUID() }),
    },
  )
}

/** `aunqueVenza`: sólo para terminar una operación que YA empezó (la firma se revisa igual). */
export function validConfirmation(token: unknown, scope: McpScope, tool: string, args: unknown, aunqueVenza = false): boolean {
  if (typeof token !== 'string') return false
  try {
    const p = jwt.verify(token, secret(), {
      audience: [audience, audienceUnaVez],
      algorithms: ['HS256'],
      ignoreExpiration: aunqueVenza,
    }) as jwt.JwtPayload
    return p.sub === scope.staffId && p.org === scope.activeOrg && p.tool === tool && p.hash === operationHash(args)
  } catch {
    return false
  }
}
