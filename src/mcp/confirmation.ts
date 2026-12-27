import jwt from 'jsonwebtoken'
import { verificarJwtFirmadoAntes } from '@/utils/llavesParaLeer'
import { operationHash } from '@/utils/operationHash'
import type { McpScope } from './scope'

const audience = 'avoqado-mcp-confirmation'
export const CONFIRMATION_TTL = 600

function secret(): string {
  const key = process.env.ACCESS_TOKEN_SECRET
  if (!key) throw new Error('ACCESS_TOKEN_SECRET is not set')
  return key
}

export function issueConfirmation(scope: McpScope, tool: string, args: unknown): string {
  return jwt.sign({ sub: scope.staffId, org: scope.activeOrg, tool, hash: operationHash(args) }, secret(), {
    algorithm: 'HS256',
    audience,
    expiresIn: CONFIRMATION_TTL,
  })
}

/** `aunqueVenza`: sólo para terminar una operación que YA empezó (la firma se revisa igual). */
export function validConfirmation(token: unknown, scope: McpScope, tool: string, args: unknown, aunqueVenza = false): boolean {
  if (typeof token !== 'string') return false
  try {
    const p = verificarJwtFirmadoAntes(token, { audience, algorithms: ['HS256'], ignoreExpiration: aunqueVenza })
    return p.sub === scope.staffId && p.org === scope.activeOrg && p.tool === tool && p.hash === operationHash(args)
  } catch {
    return false
  }
}
