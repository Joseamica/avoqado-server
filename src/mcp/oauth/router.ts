import express, { type Request, type Response, type Express, type ErrorRequestHandler, type NextFunction } from 'express'
import cookieParser from 'cookie-parser'
import { createHash } from 'crypto'
import { mcpAuthRouter, mcpAuthMetadataRouter, createOAuthMetadata } from '@modelcontextprotocol/sdk/server/auth/router.js'
import { authenticateForMcp, McpLoginError } from './credentials'
import { esSinOrganizacion, resolveActiveOrganizationId } from '@/services/staffOrganization.service'
import { createAuthCode } from './tokenStore'
import { renderLoginPage } from './loginPage'
import { mountMcpSecurity } from '../security'
import { validateAuthorizationRequest } from './authorizationRequest'
import { OAuthError } from '@modelcontextprotocol/sdk/server/auth/errors.js'
import { provider } from './provider'
import { googleParaElConector } from './google'
import { MCP_DIRECTORY_RESOURCE_URL, MCP_ISSUER_URL, MCP_RESOURCE_URL, MCP_SCOPES_SUPPORTED } from './config'
import { staffIdFromDashboardSession, sesionDelDashboard } from './session'
import { verifyOrgPickToken, verificarTokenDelSelector, listActiveOrganizations, tokenParaElSelector } from './orgPick'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'

/**
 * GET /authorize SSO pre-route. Mounted BEFORE the SDK's mcpAuthRouter: if the visitor already has
 * an active dashboard session (and the client + redirect are valid), render the one-click
 * "Connect as X" page. Otherwise next() → the SDK renders the email/password page.
 */
function ssoAuthorizeHandler() {
  const router = express.Router()
  router.use(cookieParser())
  router.get('/authorize', async (req: Request, res: Response, next: NextFunction) => {
    if (req.query.prompt === 'login') return next() // user picked "use another account"
    const staffId = await staffIdFromDashboardSession(req)
    if (!staffId) return next()

    const clientId = req.query.client_id ? String(req.query.client_id) : ''
    const redirectUri = req.query.redirect_uri ? String(req.query.redirect_uri) : ''
    const codeChallenge = req.query.code_challenge ? String(req.query.code_challenge) : ''
    if (!clientId || !redirectUri || !codeChallenge) return next() // let the SDK validate/reject

    if (req.query.response_type !== 'code' || req.query.code_challenge_method !== 'S256') return next()
    let consent
    try {
      consent = await validateAuthorizationRequest(req.query)
    } catch {
      return next() // the SDK returns the OAuth error, without rendering a consent page
    }
    const client = consent.client

    const staff = await prisma.staff.findUnique({ where: { id: staffId }, select: { email: true } })
    if (!staff) return next()

    const scope = consent.scopes.join(' ')
    const state = req.query.state ? String(req.query.state) : undefined
    const resource = req.query.resource ? String(req.query.resource) : undefined

    // "Use another account" → same authorize URL, but force the password page.
    const switchAccountUrl =
      '/authorize?' +
      new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        ...(scope ? { scope } : {}),
        ...(state ? { state } : {}),
        ...(resource ? { resource } : {}),
        prompt: 'login',
      }).toString()

    logger.info(`[MCP OAuth] SSO consent shown for ${staff.email}`, { mcpOAuth: true, staffId, clientId })
    res.setHeader('Cache-Control', 'no-store')
    return res
      .status(200)
      .send(
        renderLoginPage(
          { clientId, clientName: client.client_name, redirectUri, codeChallenge, state, scope, resource },
          { session: { email: staff.email }, switchAccountUrl },
        ),
      )
  })
  return router
}

/**
 * CSRF guard for the cookie-authenticated approve endpoint. The dashboard `accessToken` cookie is
 * SameSite=None in prod/staging (needed for legit cross-site dashboard use), so it rides along on a
 * cross-site POST. Without this, a malicious page could auto-POST `sso=1` (+ an attacker-registered
 * client/redirect) and mint an auth code bound to the VICTIM's session → account takeover. Browsers
 * set `Origin` on every fetch/form POST and page JS cannot forge or strip it, so rejecting a
 * present-but-foreign Origin (or Referer) blocks the forged cross-site request while never rejecting
 * a legit same-origin submit (which always carries our own Origin).
 */
export function isTrustedOrigin(req: HeaderGetter): boolean {
  const expected = MCP_ISSUER_URL.origin
  const origin = req.get('origin')
  if (origin) return origin === expected
  const referer = req.get('referer')
  if (referer) {
    try {
      return new URL(referer).origin === expected
    } catch {
      return false
    }
  }
  return true // neither header present — not reachable via a cross-site browser POST (browser always sets Origin)
}

/** POST /mcp-oauth/approve — consent form target. Mirrors the /authorize params; email/password OR sso. */
function approveHandler() {
  const router = express.Router()
  router.use(express.urlencoded({ extended: false }))
  router.use(cookieParser()) // read the session cookie for the SSO path
  // Step-2 consent: GET org picker (multi-org accounts land here after authenticating).
  router.get('/mcp-oauth/pick-org', async (req: Request, res: Response) => {
    const q = (k: string) => (req.query[k] ? String(req.query[k]) : undefined)
    const token = q('token')
    const clientId = q('client_id') ?? ''
    const redirectUri = q('redirect_uri') ?? ''
    const loginUrl =
      '/authorize?' +
      new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: q('code_challenge') ?? '',
        code_challenge_method: 'S256',
        ...(q('scope') ? { scope: q('scope')! } : {}),
        ...(q('state') ? { state: q('state')! } : {}),
        ...(q('resource') ? { resource: q('resource')! } : {}),
        prompt: 'login',
      }).toString()

    let consent
    try {
      consent = await validateAuthorizationRequest(req.query)
    } catch (error) {
      if (!(error instanceof OAuthError)) throw error
      return res.status(400).send('Invalid OAuth parameters')
    }
    const staffId = token ? await verifyOrgPickToken(token, consent.requestHash) : null
    if (!staffId) return res.redirect(302, loginUrl) // expired/tampered → re-authenticate
    const client = consent.client
    const orgs = await listActiveOrganizations(staffId)
    // Nada que elegir: quien llega de Google confirma aquí con qué cuenta se conecta. 🔴 Nunca se emite el código sin ese
    // toque: cualquiera puede registrar un cliente y mandar la liga de Google (hz:456f47b2:D1).
    const staff = orgs.length < 2 ? await prisma.staff.findUnique({ where: { id: staffId }, select: { email: true } }) : null
    if (orgs.length < 2 && !staff) return res.redirect(302, loginUrl)

    res.setHeader('Cache-Control', 'no-store')
    return res.status(200).send(
      renderLoginPage(
        {
          clientId,
          clientName: client.client_name,
          redirectUri,
          codeChallenge: q('code_challenge') ?? '',
          state: q('state'),
          scope: consent.scopes.join(' '),
          resource: q('resource'),
        },
        {
          ...(staff ? { session: { email: staff.email, token: token! } } : { orgPick: { orgs, token: token! } }),
          switchAccountUrl: loginUrl,
        },
      ),
    )
  })

  router.post('/mcp-oauth/approve', async (req: Request, res: Response, next: NextFunction) => {
    const { email, password, client_id, redirect_uri, code_challenge, state, scope, resource, sso, org, orgPickToken } = req.body ?? {}
    // The login page submits via fetch so it works inside sandboxed iframes that block native form
    // posts (no 'allow-forms'). Fetch requests get JSON {redirect}/{error}; native posts get 302/HTML.
    const isFetch = req.get('X-Mcp-Submit') === 'fetch'
    const reRender = (error: string) =>
      isFetch
        ? res.status(401).json({ error })
        : res
            .status(401)
            .send(
              renderLoginPage(
                { clientId: client_id, redirectUri: redirect_uri, codeChallenge: code_challenge, state, scope, resource },
                { error },
              ),
            )

    // CSRF guard (see isTrustedOrigin): block a forged cross-site POST that would ride the
    // SameSite=None dashboard cookie into an account takeover on the sso path. Applied to ALL
    // paths — a legit consent submit always comes from our own origin.
    if (!isTrustedOrigin(req)) {
      logger.warn('[MCP OAuth] approve rejected: untrusted origin (CSRF guard)', {
        mcpOAuth: true,
        origin: req.get('origin') ?? null,
        referer: req.get('referer') ?? null,
        clientId: String(client_id ?? ''),
      })
      return isFetch ? res.status(403).json({ error: 'Cross-site request blocked' }) : res.status(403).send('Cross-site request blocked')
    }

    let consent
    try {
      consent = await validateAuthorizationRequest(req.body)
    } catch (error) {
      if (!(error instanceof OAuthError)) return next(error)
      return res.status(400).json(error.toResponseObject())
    }

    // 🔴 Cuándo se VERIFICÓ la identidad. La autorización (y toda su cadena de renovaciones) nace con
    // esta hora, no con la del insert: si la contraseña cambia entre verificar y crear el código, el
    // corte la alcanza igual (Codex ronda 9, P1). Por camino: la del selector, la de la sesión del
    // dashboard, o la de ANTES de comprobar la contraseña.
    let staffId: string
    let verificadoEn: Date
    if (typeof orgPickToken === 'string' && orgPickToken) {
      // Step-2 (org picker) submit: identity carried by the short-lived signed token, never re-typed credentials.
      const selector = await verificarTokenDelSelector(orgPickToken, consent.requestHash)
      if (!selector) {
        logger.warn('[MCP OAuth] org-pick token invalid/expired', { mcpOAuth: true, clientId: String(client_id) })
        return reRender('Pasó mucho tiempo y esta página venció. Vuelve a entrar con tu cuenta.')
      }
      staffId = selector.staffId
      verificadoEn = selector.verificadoEn
    } else if (sso === '1') {
      // One-click connect: trust ONLY a freshly re-verified session cookie, never the form flag alone.
      const sesion = await sesionDelDashboard(req)
      if (!sesion) {
        logger.warn('[MCP OAuth] SSO approve without a valid session cookie', { mcpOAuth: true, clientId: String(client_id) })
        return reRender('Tu sesión expiró. Vuelve a entrar con tu cuenta.')
      }
      staffId = sesion.staffId
      verificadoEn = sesion.verificadoEn
    } else {
      verificadoEn = new Date()
      try {
        staffId = await authenticateForMcp(String(email ?? ''), String(password ?? ''))
      } catch (e) {
        const reason = e instanceof McpLoginError ? e.message : 'No se pudo conectar. Intenta de nuevo.'
        logger.warn(`[MCP OAuth] login failed for "${email}": ${reason}`, { mcpOAuth: true, email: String(email ?? ''), reason })
        if (!(e instanceof McpLoginError)) logger.error('[MCP OAuth] unexpected login error', { error: (e as Error).message })
        return reRender(reason)
      }
    }

    let activeOrg: string
    if (typeof orgPickToken === 'string' && orgPickToken && typeof org === 'string' && org) {
      // Step-2: validate the chosen org against the staff's REAL active memberships (server-side).
      const orgs = await listActiveOrganizations(staffId)
      const chosen = orgs.find(o => o.id === org)
      if (!chosen) {
        logger.warn('[MCP OAuth] org pick rejected — not a membership', { mcpOAuth: true, staffId, org: String(org) })
        return reRender('Esa organización no pertenece a tu cuenta.')
      }
      activeOrg = chosen.id
    } else {
      const orgs = await listActiveOrganizations(staffId)
      if (orgs.length > 1) {
        // Multi-org account → second consent step: pick which org this connection binds to.
        const pickUrl =
          '/mcp-oauth/pick-org?' +
          new URLSearchParams({
            // 🔴 H4: si ya venía de un token de selección, se REUSA — reemitir uno nuevo en cada
            // paso lo volvía renovable sin volver a autenticarse.
            token: tokenParaElSelector(orgPickToken, staffId, verificadoEn, consent.requestHash),
            client_id: String(client_id),
            redirect_uri: String(redirect_uri),
            code_challenge: String(code_challenge),
            ...(scope ? { scope: String(scope) } : {}),
            ...(state ? { state: String(state) } : {}),
            ...(resource ? { resource: String(resource) } : {}),
          }).toString()
        logger.info(`[MCP OAuth] multi-org staff ${staffId} → org picker (${orgs.length} orgs)`, { mcpOAuth: true, staffId })
        // self:true → the page script navigates the iframe itself (not window.top) to the picker.
        return isFetch ? res.json({ redirect: pickUrl, self: true }) : res.redirect(302, pickUrl)
      }
      if (orgs.length === 1) {
        activeOrg = orgs[0].id
      } else {
        try {
          activeOrg = await resolveActiveOrganizationId(staffId) // venue-level fallback (e.g. Mindform owner)
        } catch (e) {
          if (!esSinOrganizacion(e)) throw e
          logger.warn(`[MCP OAuth] no active organization for staff ${staffId}`, { mcpOAuth: true, staffId, error: (e as Error).message })
          return reRender('Tu cuenta no tiene una organización ni local activo.')
        }
      }
    }

    const scopes = consent.scopes
    const { code } = await createAuthCode({
      clientId: client_id,
      staffId,
      activeOrg,
      codeChallenge: code_challenge,
      redirectUri: redirect_uri,
      scopes,
      resource: resource || undefined,
      grantedAt: verificadoEn,
    })

    logger.info(`[MCP OAuth] authorized staff ${staffId} for org ${activeOrg}${sso === '1' ? ' (SSO)' : ''}`, {
      mcpOAuth: true,
      staffId,
      activeOrg,
      clientId: String(client_id),
      sso: sso === '1',
      grantedScopes: scopes,
      hasWriteScope: scopes.includes('mcp:write'),
    })

    const target = new URL(redirect_uri)
    target.searchParams.set('code', code)
    if (state) target.searchParams.set('state', String(state))
    return isFetch ? res.json({ redirect: target.href }) : res.redirect(302, target.href)
  })
  return router
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')

/**
 * Minimal header reader. A real Express Request satisfies this, and it's trivial to fake in tests —
 * unlike `Pick<Request,'get'>`, which drags in Express's `get('set-cookie'): string[]` overload.
 */
type HeaderGetter = { get(name: string): string | undefined }

/**
 * Extract (client_id, client_secret) the same way the SDK does: HTTP Basic auth header first,
 * then the form body. Returns undefined secret for public/PKCE clients (no secret presented).
 */
export function readClientCredentials(req: HeaderGetter & { body?: unknown }): { clientId?: string; clientSecret?: string } {
  const authz = req.get('authorization')
  if (authz?.startsWith('Basic ')) {
    const [id, secret] = Buffer.from(authz.slice(6), 'base64').toString('utf8').split(':')
    if (id) return { clientId: decodeURIComponent(id), clientSecret: secret ? decodeURIComponent(secret) : undefined }
  }
  const body = (req.body ?? {}) as { client_id?: unknown; client_secret?: unknown }
  return {
    clientId: typeof body.client_id === 'string' ? body.client_id : undefined,
    clientSecret: typeof body.client_secret === 'string' ? body.client_secret : undefined,
  }
}

/**
 * Confidential-client authentication for /token and /revoke. WHY this exists: the SDK compares
 * client.client_secret in PLAINTEXT, but our store only keeps a HASH (correct) and never returns the
 * secret — so the SDK's `if (client.client_secret)` check is skipped and a CONFIDENTIAL client is
 * accepted with just its client_id (no secret). This middleware closes that: a client that registered
 * with a secret (clientSecretHash present) MUST present a secret whose hash matches. Public/PKCE
 * clients (no stored hash) pass straight through, so the normal Claude/ChatGPT connect is untouched.
 */
/** True if a client may proceed: public clients (no stored hash) always; confidential ones only with a matching secret. */
export function confidentialSecretOk(clientSecretHash: string | null | undefined, presentedSecret?: string): boolean {
  if (!clientSecretHash) return true // public / PKCE client — no secret to verify
  return !!presentedSecret && sha256(presentedSecret) === clientSecretHash
}

function confidentialClientAuthGuard() {
  const router = express.Router()
  router.use(express.urlencoded({ extended: false })) // parse body to read client_secret (SDK re-parse is a no-op)
  const check = async (req: Request, res: Response, next: NextFunction) => {
    const { clientId, clientSecret } = readClientCredentials(req)
    if (!clientId) return next() // no client_id → let the SDK produce the proper OAuth error
    const row = await prisma.mcpOAuthClient.findUnique({ where: { clientId }, select: { clientSecretHash: true } })
    if (!confidentialSecretOk(row?.clientSecretHash, clientSecret)) {
      logger.warn('[MCP OAuth] confidential client authentication failed', { mcpOAuth: true, clientId })
      return res.status(401).json({ error: 'invalid_client', error_description: 'Client authentication failed' })
    }
    return next()
  }
  router.post('/token', check)
  router.post('/revoke', check)
  return router
}

/**
 * Una falla NUESTRA (la base) en las páginas del conector se dice en español y se puede repetir, en vez del JSON del manejador
 * global. Llega aquí por `express-async-errors` (app.ts). Lo demás (`/token`, un cuerpo mal formado) sigue en el global.
 */
const fallaDelConector: ErrorRequestHandler = (e, req, res, next) => {
  if (res.headersSent || (e?.status ?? 500) < 500) return next(e)
  logger.error('[MCP OAuth] error inesperado', { mcpOAuth: true, ruta: req.baseUrl + req.path, error: e?.message })
  if (req.get('X-Mcp-Submit') === 'fetch') return res.status(500).json({ error: 'No se pudo conectar. Intenta de nuevo.' })
  const aviso = 'No se pudo conectar. Recarga esta página para intentarlo de nuevo.'
  return res.status(500).send(renderLoginPage({ clientId: '', redirectUri: '', codeChallenge: '' }, { aviso }))
}

/** Mount the full customer-MCP OAuth surface at the app root. Call ONCE in app.ts. */
export function mountCustomerMcpAuth(app: Express): void {
  mountMcpSecurity(app)
  // One-click connect when a dashboard session already exists (MUST run before the SDK's /authorize).
  app.use(ssoAuthorizeHandler())
  // Verify confidential clients' secrets BEFORE the SDK's /token handler (which can't, since we hash).
  app.use(confidentialClientAuthGuard())
  // SDK: /authorize (password page via provider.authorize), /token, /register (DCR), /revoke, metadata.
  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: MCP_ISSUER_URL,
      scopesSupported: MCP_SCOPES_SUPPORTED,
      resourceName: 'Avoqado',
      resourceServerUrl: MCP_RESOURCE_URL,
    }),
  )
  // «Continuar con Google»: identifica a la persona y la regresa a confirmar; nunca emite el código.
  app.use(googleParaElConector())
  // Our consent-form target.
  app.use(approveHandler())
  app.use(['/authorize', '/mcp-oauth'], fallaDelConector)
  // Same authorization server; separate protected-resource discovery for the directory catalog.
  app.use(
    mcpAuthMetadataRouter({
      oauthMetadata: createOAuthMetadata({ provider, issuerUrl: MCP_ISSUER_URL, scopesSupported: MCP_SCOPES_SUPPORTED }),
      resourceServerUrl: MCP_DIRECTORY_RESOURCE_URL,
      scopesSupported: MCP_SCOPES_SUPPORTED,
      resourceName: 'Avoqado — catálogo de publicación',
    }),
  )
}
