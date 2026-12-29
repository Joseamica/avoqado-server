import type { Response } from 'express'
import type { OAuthServerProvider, AuthorizationParams } from '@modelcontextprotocol/sdk/server/auth/provider.js'
import type { OAuthClientInformationFull, OAuthTokens, OAuthTokenRevocationRequest } from '@modelcontextprotocol/sdk/shared/auth.js'
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js'
import { emisionDeCadena, issueMcpToken, verifyMcpToken } from '../mcpToken'
import { prismaClientsStore } from './clientsStore'
import {
  consumeAuthCode,
  peekAuthCodeChallenge,
  createRefreshToken,
  leerPermiso,
  permisoGuardado,
  renovarPermiso,
  revokeRefreshToken,
} from './tokenStore'
import { validateAuthorizationRequest } from './authorizationRequest'
import { renderLoginPage } from './loginPage'
import { ACCESS_TTL_SECONDS, MCP_DIRECTORY_RESOURCE_URL, MCP_RESOURCE_URL } from './config'
import { InvalidGrantError, InvalidTokenError, InvalidScopeError } from '@modelcontextprotocol/sdk/server/auth/errors.js'
import { motivoDeConcesionInvalidada, motivoDeSesionInvalidada } from '../../utils/passwordChangeGuard'
import { avisarEntradaRechazada, esPersonaSuperadmin } from '../../services/access/sesionDeSuperadmin'
import logger from '@/config/logger'

// Codex S4: cambiar la contraseña o «cerrar sesión en todos mis dispositivos» mata también lo que el
// asistente tiene guardado — el código sin canjear y el refresh de 30 días —, no sólo el dashboard.
const SESION_CORTADA = 'la sesión se cerró (cambio de contraseña o cierre de sesiones); vuelve a conectar'

function grantResource(original?: string, requested?: URL) {
  const resource = original ?? MCP_RESOURCE_URL.href
  if (![MCP_RESOURCE_URL.href, MCP_DIRECTORY_RESOURCE_URL.href].includes(resource) || (requested && requested.href !== resource)) {
    throw new InvalidGrantError('resource must match the original consent')
  }
  return { resource, profile: resource === MCP_DIRECTORY_RESOURCE_URL.href ? ('directory' as const) : ('manual' as const) }
}

/**
 * hz:8095744c:D8: un pase vencido o que no es nuestro contesta 401 y el asistente lo renueva solo; con otro error el SDK contesta 500 y
 * la persona ve «error interno». Lo único que falla aquí sin ser culpa del pase es que falte la llave del SERVIDOR: eso sigue en 500.
 * El mensaje es fijo porque viaja en `WWW-Authenticate`: el de `jsonwebtoken` puede traer texto del pase.
 */
function leerPase(token: string) {
  try {
    return verifyMcpToken(token, 'either') // endpoint verifier enforces its resource
  } catch (error) {
    if (!process.env.ACCESS_TOKEN_SECRET) throw error
    throw new InvalidTokenError('Invalid or expired access token')
  }
}

/** A token for one catalog must never be replayed at the other endpoint. */
export function verifierForMcpResource(resource: URL) {
  return {
    async verifyAccessToken(token: string) {
      const info = await provider.verifyAccessToken(token)
      if (info.resource?.href !== resource.href) throw new InvalidTokenError('Token is bound to a different MCP resource')
      return info
    },
  }
}

export const provider: OAuthServerProvider = {
  get clientsStore() {
    return prismaClientsStore
  },

  // Render the bcrypt consent page. The form POSTs to /mcp-oauth/approve (our route),
  // which is where the redirect-with-code actually happens.
  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    const consent = await validateAuthorizationRequest({
      client_id: client.client_id,
      redirect_uri: params.redirectUri,
      code_challenge: params.codeChallenge,
      state: params.state,
      scope: params.scopes?.length ? params.scopes.join(' ') : undefined,
      resource: params.resource?.href,
    })
    res.setHeader('Cache-Control', 'no-store')
    res.status(200).send(
      renderLoginPage({
        clientId: client.client_id,
        clientName: client.client_name,
        redirectUri: params.redirectUri,
        codeChallenge: params.codeChallenge,
        state: params.state,
        scope: consent.scopes.join(' '),
        resource: params.resource?.href,
      }),
    )
  },

  async challengeForAuthorizationCode(_client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    const challenge = await peekAuthCodeChallenge(authorizationCode)
    if (!challenge) throw new InvalidGrantError('invalid or expired authorization code')
    return challenge
  },

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    requestedResource?: URL,
  ): Promise<OAuthTokens> {
    const data = await consumeAuthCode(authorizationCode)
    if (!data) throw new InvalidGrantError('invalid or expired authorization code')
    if (data.clientId !== client.client_id) throw new InvalidGrantError('code was issued to a different client')
    if (redirectUri !== undefined && redirectUri !== data.redirectUri) throw new InvalidGrantError('redirect_uri mismatch')
    const grant = grantResource(data.resource, requestedResource)
    if (await motivoDeConcesionInvalidada(data.staffId, data.issuedAt)) throw new InvalidGrantError(SESION_CORTADA)

    const { token: refresh_token, tokenHash } = await createRefreshToken({
      clientId: client.client_id,
      staffId: data.staffId,
      activeOrg: data.activeOrg,
      scopes: data.scopes,
      resource: grant.resource,
      // La cadena nace con la fecha del código: ése es el momento en que el dueño autorizó.
      grantedAt: data.issuedAt,
    })
    // El pase lleva la huella del permiso que se acaba de guardar: es lo que se le exige a un SUPERADMIN (hz:4c6cc82a:D1).
    const access_token = issueMcpToken(
      data.staffId,
      data.activeOrg,
      ACCESS_TTL_SECONDS,
      client.client_id,
      data.scopes,
      data.issuedAt,
      grant.profile,
      tokenHash,
    )
    return { access_token, token_type: 'Bearer', expires_in: ACCESS_TTL_SECONDS, scope: data.scopes.join(' ') || undefined, refresh_token }
  },

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    requestedResource?: URL,
  ): Promise<OAuthTokens> {
    // Todo se revisa ANTES de gastar: una renovación rechazada no gasta el permiso, y una base lenta no se lee como «sesión cerrada».
    const llego = new Date()
    const data = await leerPermiso(refreshToken, llego)
    if (!data) throw new InvalidGrantError('invalid or expired refresh token')
    if (data.clientId !== client.client_id) throw new InvalidGrantError('refresh token was issued to a different client')
    const grant = grantResource(data.resource, requestedResource)
    if (await motivoDeConcesionInvalidada(data.staffId, data.issuedAt)) throw new InvalidGrantError(SESION_CORTADA)

    if (scopes?.some(s => !data.scopes.includes(s))) {
      throw new InvalidScopeError('Requested scope exceeds the original consent; reconnect to authorize additional access')
    }
    // 🔴 El reemplazo HEREDA la fecha original (Codex ronda 8): validar y emitir no son atómicos, y un
    // cambio de contraseña en medio no puede dejar viva una cadena que ya se autorizó antes del corte.
    const siguiente = {
      clientId: client.client_id,
      staffId: data.staffId,
      activeOrg: data.activeOrg,
      scopes: scopes ?? data.scopes,
      resource: grant.resource,
      grantedAt: data.issuedAt,
    }
    const renovado = await renovarPermiso(refreshToken, siguiente, llego)
    if (!renovado) throw new InvalidGrantError('invalid or expired refresh token')
    // Para medir cuántas veces pasa. Nunca el permiso ni su huella.
    if (renovado.repetida) {
      logger.info('[MCP OAuth] renovación repetida: mismo permiso', { mcpOAuth: true, staffId: data.staffId, clientId: data.clientId })
    }
    // En una repetida, el pase nunca lleva más alcance que el permiso que se le entrega.
    const grantedScopes = siguiente.scopes.filter(s => renovado.scopes.includes(s))
    const access_token = issueMcpToken(
      data.staffId,
      data.activeOrg,
      ACCESS_TTL_SECONDS,
      client.client_id,
      grantedScopes,
      data.issuedAt,
      grant.profile,
      renovado.tokenHash,
    )
    return {
      access_token,
      token_type: 'Bearer',
      expires_in: ACCESS_TTL_SECONDS,
      scope: grantedScopes.join(' ') || undefined,
      refresh_token: renovado.token,
    }
  },

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const { sub, org, cid, scp, exp, iat, gat, gid, profile } = leerPase(token)
    // Mismo corte y mismo margen que cualquier token de acceso (segundos). Se juzga con la fecha MÁS
    // VIEJA que trae: la de la autorización original de su cadena, si la tiene (Codex ronda 8).
    const emision = emisionDeCadena({ iat, gat })
    if (await motivoDeSesionInvalidada(sub, emision)) throw new InvalidTokenError(SESION_CORTADA)
    // hz:4c6cc82a:D1: el pase de un SUPERADMIN vale sólo si el SERVIDOR guardó el permiso con el que nació. Uno de antes de este cambio
    // (dura 1 h) contesta 401 y el programa renueva solo.
    if ((await esPersonaSuperadmin(sub)) && !(gid && cid && (await permisoGuardado({ tokenHash: gid, staffId: sub, clientId: cid })))) {
      avisarEntradaRechazada(sub, undefined, 'usar el asistente')
      throw new InvalidTokenError('la entrada no está guardada; vuelve a conectar')
    }
    return {
      token,
      clientId: cid ?? sub, // dev-server tokens have no cid; fall back to the subject
      // Legacy tokens retain read access only. An explicit empty grant stays empty.
      scopes: scp ?? ['mcp:read'],
      expiresAt: exp, // required by the SDK bearer middleware
      resource: profile === 'directory' ? MCP_DIRECTORY_RESOURCE_URL : MCP_RESOURCE_URL,
      // `clientId` propio: el del SDK cae en `sub` cuando no hay cid; aquí null = token sin app (servidor de desarrollo).
      extra: { staffId: sub, activeOrg: org, scopes: scp ?? ['mcp:read'], clientId: cid ?? null },
    }
  },

  async revokeToken(_client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    // Access tokens are stateless JWTs (expire in 1h); we revoke refresh tokens only.
    await revokeRefreshToken(request.token)
  },
}
