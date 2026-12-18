/**
 * «Continuar con Google» en «Conecta tu IA a Avoqado» (hz:456f47b2:D1). Sólo contesta QUIÉN es la persona.
 * 🔴 Nunca emite el código del conector: cualquiera puede registrar un cliente (DCR) y mandarle esta liga a alguien con su
 * Google abierto. Termina en la confirmación de `/mcp-oauth/pick-org`, que dice qué app se conecta y con qué cuenta.
 * La petición del asistente viaja en una cookie de este navegador (nunca por Google) y se vuelve a validar al regresar.
 */
import { createHash, randomBytes, timingSafeEqual } from 'crypto'
import express, { type CookieOptions } from 'express'
import cookieParser from 'cookie-parser'
import rateLimit from 'express-rate-limit'
import { CodeChallengeMethod, OAuth2Client } from 'google-auth-library'
import { OAuthError } from '@modelcontextprotocol/sdk/server/auth/errors.js'
import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import { ipDelCliente } from '@/utils/clientIp'
import AppError, { ConflictError, UnauthorizedError } from '@/errors/AppError'
import { canjear } from '@/services/auth/google/paseDeGoogleDelPos'
import { cuentaDeGoogle } from '@/services/auth/google/cuentaDeGoogle'
import { ligarCuentaConGoogle } from '@/services/auth/google/ligarCuentaConGoogle'
import { esSinOrganizacion, resolveActiveOrganizationId } from '@/services/staffOrganization.service'
import { validateAuthorizationRequest } from './authorizationRequest'
import { MCP_ISSUER_URL } from './config'
import { ligaDeGoogle, peticionOAuth, renderLoginPage, type LoginPageParams } from './loginPage'
import { issueOrgPickToken } from './orgPick'

const RUTA = '/mcp-oauth/google'
/** Dada de alta en Google Cloud como dirección de regreso del cliente web del panel. */
const VUELTA = `${MCP_ISSUER_URL.origin}${RUTA}/vuelta`
const COOKIE = 'avq_mcp_google'
const OPCIONES: CookieOptions = { httpOnly: true, sameSite: 'lax', secure: MCP_ISSUER_URL.protocol === 'https:', path: RUTA }

const CUENTA = {
  id: true,
  email: true,
  active: true,
  googleId: true,
  emailVerified: true,
  password: true,
  photoUrl: true,
} as const

// Por la liga viaja sólo el resumen de la llave: es a la vez el `state` y el reto PKCE. La llave no sale de la cookie.
const resumen = (llave: string) => createHash('sha256').update(llave).digest('base64url')

function leerCookie(valor: unknown): { k: string; q: string } | null {
  try {
    const { k, q } = JSON.parse(Buffer.from(String(valor), 'base64url').toString())
    return typeof k === 'string' && typeof q === 'string' ? { k, q } : null
  } catch {
    return null
  }
}

function coincide(state: unknown, llave: string): boolean {
  const recibido = Buffer.from(typeof state === 'string' ? state : '')
  const esperado = Buffer.from(resumen(llave))
  return recibido.length === esperado.length && timingSafeEqual(recibido, esperado)
}

async function leerPeticion(query: unknown): Promise<{ pagina: LoginPageParams; requestHash: string } | null> {
  try {
    const c = await validateAuthorizationRequest(query)
    const pagina = {
      clientId: c.client_id,
      clientName: c.client.client_name,
      redirectUri: c.redirect_uri,
      codeChallenge: c.code_challenge,
      state: c.state,
      scope: c.scope,
      resource: c.resource,
    }
    return { pagina, requestHash: c.requestHash }
  } catch (e) {
    if (e instanceof OAuthError) return null
    throw e
  }
}

const paginaDeEntrada = (p: LoginPageParams) => `/authorize?response_type=code&code_challenge_method=S256&prompt=login&${peticionOAuth(p)}`

export function googleParaElConector() {
  const router = express.Router()
  router.use(
    RUTA,
    cookieParser(),
    rateLimit({
      windowMs: 60_000,
      max: 60,
      keyGenerator: req => ipDelCliente(req) || 'desconocida', // detrás de Cloudflare req.ip es el borde compartido
      standardHeaders: true,
      legacyHeaders: false,
      message: 'Demasiados intentos. Espera un minuto y vuelve a intentarlo.',
    }),
  )

  router.get(RUTA, async (req, res, next) => {
    try {
      const peticion = await leerPeticion(req.query)
      if (!peticion) return res.status(400).send('Invalid OAuth parameters')
      if (!ligaDeGoogle(peticion.pagina)) return res.redirect(302, paginaDeEntrada(peticion.pagina))

      const k = randomBytes(32).toString('base64url')
      const valor = Buffer.from(JSON.stringify({ k, q: peticionOAuth(peticion.pagina) })).toString('base64url')
      res.cookie(COOKIE, valor, { ...OPCIONES, maxAge: 10 * 60_000 })
      return res.redirect(
        302,
        new OAuth2Client(process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET, VUELTA).generateAuthUrl({
          scope: ['openid', 'email', 'profile'],
          prompt: 'select_account',
          state: resumen(k),
          code_challenge: resumen(k),
          code_challenge_method: CodeChallengeMethod.S256,
        }),
      )
    } catch (e) {
      return next(e)
    }
  })

  router.get(`${RUTA}/vuelta`, async (req, res, next) => {
    try {
      const intento = leerCookie(req.cookies?.[COOKIE])
      // No empezó en este navegador, ya se usó, o hay otro intento más nuevo en otra pestaña (ése se conserva).
      if (!intento || !coincide(req.query.state, intento.k)) {
        logger.warn('[MCP OAuth] Google: la vuelta no es de este intento', { mcpOAuth: true, conCookie: !!intento })
        const aviso = 'Este intento ya no sirve. Regresa a tu asistente (Claude, ChatGPT…) y vuelve a conectar Avoqado.'
        return res.status(403).send(renderLoginPage({ clientId: '', redirectUri: '', codeChallenge: '' }, { aviso }))
      }
      let peticion: Awaited<ReturnType<typeof leerPeticion>>
      try {
        peticion = await leerPeticion(Object.fromEntries(new URLSearchParams(intento.q)))
      } catch (e) {
        // Aquí el código de Google sigue sin usarse y la cookie sigue puesta: recargar repite el mismo intento.
        logger.error('[MCP OAuth] Google: error inesperado', { mcpOAuth: true, error: (e as Error).message })
        const aviso = 'No se pudo conectar. Recarga esta página para intentarlo de nuevo.'
        return res.status(500).send(renderLoginPage({ clientId: '', redirectUri: '', codeChallenge: '' }, { aviso }))
      }
      res.clearCookie(COOKIE, OPCIONES)
      if (!peticion) return res.status(400).send('Invalid OAuth parameters')
      const { pagina, requestHash } = peticion
      const { code } = req.query
      if (typeof code !== 'string' || !code) return res.redirect(302, paginaDeEntrada(pagina)) // canceló en Google

      // La concesión nace con la hora de ANTES de hablar con Google: un cambio de contraseña en medio la mata.
      const verificadoEn = new Date()
      let staffId: string
      try {
        const google = await canjear(
          process.env.GOOGLE_CLIENT_ID ?? '',
          process.env.GOOGLE_CLIENT_SECRET ?? '',
          { code, codeVerifier: intento.k, redirectUri: VUELTA },
          'conector',
        )
        const staff = await cuentaDeGoogle(google, email => prisma.staff.findUnique({ where: { email }, select: CUENTA }))
        // Antes de ligar, como el POS: quien no puede entrar no cambia nada de su cuenta.
        const organizationId = await resolveActiveOrganizationId(staff.id).catch(e => {
          if (!esSinOrganizacion(e)) throw e
          throw new UnauthorizedError('Tu cuenta no tiene una organización ni local activo.', 'NO_VENUE_ACCESS')
        })
        const { aplicada } = await ligarCuentaConGoogle(staff, google, organizationId, { siempreEscribir: true })
        if (!aplicada) throw new ConflictError('Vuelve a intentarlo.', 'GOOGLE_ACCOUNT_CHANGED')
        staffId = staff.id
      } catch (e) {
        const esperado = e instanceof AppError
        if (esperado) logger.warn('[MCP OAuth] Google: no entró', { mcpOAuth: true, clientId: pagina.clientId, reason: e.code })
        else logger.error('[MCP OAuth] Google: error inesperado', { mcpOAuth: true, error: (e as Error).message })
        const error = esperado ? e.message : 'No se pudo conectar. Intenta de nuevo.'
        return res.status(esperado ? 401 : 500).send(renderLoginPage(pagina, { error }))
      }

      logger.info(`[MCP OAuth] Google: staff ${staffId} identificado, falta confirmar`, {
        mcpOAuth: true,
        staffId,
        clientId: pagina.clientId,
      })
      const token = issueOrgPickToken(staffId, verificadoEn, requestHash)
      return res.redirect(302, `/mcp-oauth/pick-org?${new URLSearchParams({ token })}&${peticionOAuth(pagina)}`)
    } catch (e) {
      return next(e)
    }
  })
  return router
}
