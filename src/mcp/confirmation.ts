import { randomUUID } from 'crypto'
import jwt from 'jsonwebtoken'
import { verificarJwtFirmadoAntes } from '@/utils/llavesParaLeer'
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
 * `unaVez`: esta confirmación se aplica una sola vez, así que cada vista previa firma un token distinto; sin eso, dos idénticas en el mismo
 * segundo dan el MISMO y el segundo cambio parecería una repetición. Lleva en quién cayó (`cae`) y con qué se reconoce si se repite (`repite`,
 * ver `loQueSeVio.ts`). Las que firman por su cuenta y usan el token como llave no lo pasan y siguen igual.
 */
export function issueConfirmation(scope: McpScope, tool: string, args: unknown, unaVez?: { cae?: string; repite?: string }): string {
  return jwt.sign({ sub: scope.staffId, org: scope.activeOrg, tool, hash: operationHash(args), ...unaVez }, secret(), {
    algorithm: 'HS256',
    audience: unaVez ? audienceUnaVez : audience,
    expiresIn: CONFIRMATION_TTL,
    ...(unaVez && { jwtid: randomUUID() }),
  })
}

/** Lo que firmó una vista previa ya revisada; `null` si no es de las que se aplican una sola vez. */
export function loFirmado(token: string): { cae?: string; repite?: string } | null {
  const p = jwt.decode(token) as (jwt.JwtPayload & { cae?: string; repite?: string }) | null
  return p?.aud === audienceUnaVez ? p : null
}

/** `aunqueVenza`: sólo para terminar una operación que YA empezó (la firma se revisa igual). */
export function validConfirmation(token: unknown, scope: McpScope, tool: string, args: unknown, aunqueVenza = false): boolean {
  if (typeof token !== 'string') return false
  try {
    const p = verificarJwtFirmadoAntes(token, {
      audience: [audience, audienceUnaVez],
      algorithms: ['HS256'],
      ignoreExpiration: aunqueVenza,
    })
    return p.sub === scope.staffId && p.org === scope.activeOrg && p.tool === tool && p.hash === operationHash(args)
  } catch {
    return false
  }
}
