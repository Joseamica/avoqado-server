/**
 * Mobile Auth Controller
 *
 * Authentication endpoints for mobile apps (iOS, Android).
 * Handles:
 * - Email/password login (tokens in response body)
 * - Token refresh
 * - Passkey (WebAuthn) authentication for passwordless login
 */

import { NextFunction, Request, Response } from 'express'
import { logControllerError } from '../../errors/logControllerError'
import * as authMobileService from '../../services/mobile/auth.mobile.service'
import { requestPasswordReset } from '../../services/dashboard/auth.service'
import { asegurarAparatoAlEntrar } from '../../middlewares/registerDevice.middleware'
import { entrarAlPosConGoogle, type PaseDelPos } from '../../services/mobile/googleLogin.mobile.service'
import { configDeGoogleParaElPos, guardarVuelta } from '../../services/auth/google/paseDeGoogleDelPos'
import { ipDelCliente } from '../../utils/clientIp'

/**
 * La app sabe preguntar «¿A qué sucursal vas a entrar?» (hz:23ae0a89:D3). Va en un encabezado y no en el cuerpo porque
 * `googleLoginSchema` es `.strict()`: a un SERVIDOR anterior un campo nuevo le daría 400.
 */
const puedeElegirSucursal = (req: Request): boolean => req.headers['x-puede-elegir-sucursal'] === '1'

// ============================================================================
// EMAIL/PASSWORD AUTHENTICATION
// ============================================================================

/**
 * Login with email and password
 * PUBLIC endpoint - no authentication required
 * Returns tokens in response body (mobile apps can't read httpOnly cookies)
 *
 * @route POST /api/v1/mobile/auth/login
 */
export const login = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { email, password, rememberMe } = req.body

    if (!email || !password) {
      return res.status(400).json({
        success: false,
        message: 'Email y contraseña son requeridos',
      })
    }

    // El aparato: el MISMO `X-Device-Id` que el registro de aparatos usa desde julio, no una
    // identidad nueva. Es lo que después permite «sacar esta tablet» desde el dashboard sin
    // cerrarle la sesión a esa persona en su teléfono. Una app vieja que no lo mande deja la
    // sesión sin aparato, y eso está bien: se guarda null y sigue funcionando como hoy.
    const deviceId = typeof req.headers['x-device-id'] === 'string' ? req.headers['x-device-id'] : undefined

    const result = await authMobileService.loginWithEmail(
      email,
      password,
      rememberMe === true,
      deviceId,
      puedeElegirSucursal(req),
      ipDelCliente(req),
    )

    // El aparato existe ANTES de que la app haga su primera ráfaga (ver asegurarAparatoAlEntrar). Si falta elegir, lo hace el `refresh`.
    if (!result.elegirSucursalEntre) await asegurarAparatoAlEntrar(req, result.selectedVenueId, result.staff?.id)

    // Return tokens in body for mobile apps
    res.status(200).json({
      success: true,
      message: 'Login exitoso',
      user: result.staff,
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
      selectedVenueId: result.selectedVenueId,
      ...(result.elegirSucursalEntre && { elegirSucursalEntre: result.elegirSucursalEntre }),
    })
  } catch (error) {
    logControllerError('mobile login', error)
    next(error)
  }
}

/**
 * Entrar al POS con Google (hz:6bfcd3a1:D1). PUBLIC; el cuerpo ya viene validado por `googleLoginSchema`.
 * Misma respuesta que `login`.
 *
 * @route POST /api/v1/mobile/auth/google
 */
export const googleLogin = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { rememberMe, ...pase } = req.body as { rememberMe?: boolean } & PaseDelPos
    const deviceId = typeof req.headers['x-device-id'] === 'string' ? req.headers['x-device-id'] : undefined

    const result = await entrarAlPosConGoogle(pase as PaseDelPos, rememberMe, deviceId, puedeElegirSucursal(req), ipDelCliente(req))
    if (!result.elegirSucursalEntre) await asegurarAparatoAlEntrar(req, result.selectedVenueId, result.staff?.id)

    res.status(200).json({
      success: true,
      message: 'Login exitoso',
      user: result.staff,
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
      selectedVenueId: result.selectedVenueId,
      ...(result.elegirSucursalEntre && { elegirSucursalEntre: result.elegirSucursalEntre }),
    })
  } catch (error) {
    logControllerError('mobile google login', error)
    next(error)
  }
}

/**
 * Lo que el POS necesita para pedirle el pase a Google (sin secretos).
 *
 * @route GET /api/v1/mobile/auth/google/config
 */
export const googleConfig = async (_req: Request, res: Response, next: NextFunction) => {
  try {
    res.status(200).json({ success: true, ...configDeGoogleParaElPos() })
  } catch (error) {
    logControllerError('mobile google config', error)
    next(error)
  }
}

const STATE_DEL_POS = /^[A-Za-z0-9_-]{43}$/
const CODIGO_DE_GOOGLE = /^[A-Za-z0-9/_.-]{10,512}$/
const ERROR_DE_GOOGLE = /^[a-z_]{1,40}$/

/**
 * La vuelta de Google para ANDROID (hz:6bfcd3a1:D1): guarda el código por `state` (el primero gana) y regresa a la app
 * (`avoqado-pos://google`), que lo canjea con su verificador en `POST /auth/google`. Nunca registra `code`
 * (`requestLogger` lo tapa en la URL).
 *
 * @route GET /api/v1/mobile/auth/google/vuelta
 */
export const googleVuelta = (req: Request, res: Response): void => {
  const { state, code, error } = req.query
  res.set('Cache-Control', 'no-store')
  if (typeof state !== 'string' || !STATE_DEL_POS.test(state)) {
    res.status(400).type('text/plain').send('Vuelve al POS y toca otra vez «Continuar con Google».')
    return
  }
  const vuelta = new URLSearchParams({ state })
  if (error === undefined && typeof code === 'string' && CODIGO_DE_GOOGLE.test(code)) guardarVuelta(state, code)
  else vuelta.set('error', typeof error === 'string' && ERROR_DE_GOOGLE.test(error) ? error : 'sin_codigo')
  res.redirect(302, `avoqado-pos://google?${vuelta}`)
}

/**
 * Refresh access token
 * PUBLIC endpoint - no authentication required
 * Accepts refresh token in request body
 *
 * @route POST /api/v1/mobile/auth/refresh
 */
/** hz:4e87da3e:D7 · «Cerrar sesión» del POS: cierra la sesión también en el SERVIDOR. Siempre 200: salir nunca falla. */
export const logout = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const cerrada = await authMobileService.cerrarSesionDelPos(req.body?.refreshToken)
    res.status(200).json({ success: true, cerrada })
  } catch (error) {
    next(error)
  }
}

export const refresh = async (req: Request, res: Response, next: NextFunction) => {
  try {
    // `venueId` es opcional: sólo lo manda el POS cuando el usuario CAMBIA de
    // local, para que la sesión renovada quede atada al local nuevo. Sin él, el
    // refresh conserva el venue que ya traía — nunca lo muda por su cuenta.
    // `sucursalDeLaCaja` (hz:4c6cc82a:D19, opcional) la manda la caja en CADA renovación automática: dónde está trabajando.
    const { refreshToken, venueId, sucursalDeLaCaja } = req.body

    if (!refreshToken) {
      return res.status(400).json({
        success: false,
        message: 'Refresh token requerido',
      })
    }

    const result = await authMobileService.refreshAccessToken(
      refreshToken,
      venueId,
      puedeElegirSucursal(req),
      ipDelCliente(req),
      typeof sucursalDeLaCaja === 'string' && sucursalDeLaCaja ? sucursalDeLaCaja : undefined,
    )

    // Cambio de local: el aparato se da de alta en el NUEVO antes de contestar. El refresco de cada 10 min
    // (sin `venueId`) no lo necesita: el aparato ya existe y lo mantiene el registro pasivo.
    if (venueId) await asegurarAparatoAlEntrar(req, result.venueId, result.staffId)

    res.status(200).json({
      success: true,
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
      // hz:ddfcd1d0:D5 (S12, nuevo y opcional): si cada sucursal de la persona es almacén y si vende. Una app vieja lo ignora.
      marcasDeSucursal: result.marcasDeSucursal,
    })
  } catch (error) {
    logControllerError('mobile refresh', error)
    next(error)
  }
}

// ============================================================================
// PASSKEY (WebAuthn) AUTHENTICATION
// ============================================================================

/**
 * Generate passkey challenge
 * PUBLIC endpoint - no authentication required
 * First step in the passkey sign-in flow
 *
 * @route POST /api/v1/mobile/auth/passkey/challenge
 */
export const passkeyChallenge = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await authMobileService.generatePasskeyChallenge()

    res.status(200).json({
      success: true,
      challenge: result.challenge,
      challengeKey: result.challengeKey,
      rpId: result.rpId,
      timeout: result.timeout,
      userVerification: result.userVerification,
    })
  } catch (error) {
    logControllerError('mobile passkeyChallenge', error)
    next(error)
  }
}

/**
 * Verify passkey assertion and authenticate user
 * PUBLIC endpoint - no authentication required
 * Second step in the passkey sign-in flow
 *
 * @route POST /api/v1/mobile/auth/passkey/verify
 */
export const passkeyVerify = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { challengeKey, rememberMe } = req.body

    // Accept BOTH payload shapes:
    //  - wrapped:   { credential: { id, rawId, type, response }, challengeKey }
    //  - top-level: { id, rawId, type, response } — what shipped iOS builds
    //    (≤1.4) send; without this fallback they always got 400 here.
    const credential = req.body.credential ?? (req.body.id && req.body.response ? req.body : undefined)

    if (!credential) {
      return res.status(400).json({
        success: false,
        message: 'Credential requerido',
      })
    }

    // Transform client credential format to server format
    // iOS sends: { id, rawId, type, response: { authenticatorData, clientDataJSON, signature, userHandle } }
    const authCredential = {
      id: credential.id,
      rawId: credential.rawId || credential.id,
      type: credential.type || 'public-key',
      response: {
        authenticatorData: credential.response.authenticatorData,
        clientDataJSON: credential.response.clientDataJSON,
        signature: credential.response.signature,
        userHandle: credential.response.userHandle,
      },
      clientExtensionResults: credential.clientExtensionResults || {},
      authenticatorAttachment: credential.authenticatorAttachment,
    }

    // El aparato viaja igual que en el login por contraseña: sin él, la sesión biométrica nace sin
    // `deviceId` y «sacar esta tablet» desde el dashboard no la alcanza nunca.
    const deviceId = typeof req.headers['x-device-id'] === 'string' ? req.headers['x-device-id'] : undefined
    const result = await authMobileService.verifyPasskeyAssertion(
      authCredential,
      challengeKey,
      rememberMe === true,
      deviceId,
      ipDelCliente(req),
    )
    await asegurarAparatoAlEntrar(req, result.selectedVenueId, result.staff?.id)

    // Set cookies (for web clients that might use these endpoints)
    const accessTokenMaxAge = rememberMe ? 30 * 24 * 60 * 60 * 1000 : 24 * 60 * 60 * 1000
    const refreshTokenMaxAge = rememberMe ? 90 * 24 * 60 * 60 * 1000 : 7 * 24 * 60 * 60 * 1000

    res.cookie('accessToken', result.accessToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'staging',
      sameSite: process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'staging' ? 'none' : 'lax',
      maxAge: accessTokenMaxAge,
      path: '/',
    })

    res.cookie('refreshToken', result.refreshToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'staging',
      sameSite: process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'staging' ? 'none' : 'lax',
      maxAge: refreshTokenMaxAge,
      path: '/',
    })

    // Return response (tokens in body for mobile apps that can't read httpOnly cookies)
    res.status(200).json({
      success: true,
      message: 'Login exitoso',
      user: result.staff,
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
    })
  } catch (error) {
    logControllerError('mobile passkeyVerify', error)
    next(error)
  }
}

/**
 * Generate passkey registration options
 * AUTHENTICATED — a passkey is created from a logged-in session.
 *
 * @route POST /api/v1/mobile/auth/passkey/register/challenge
 */
export const passkeyRegisterChallenge = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const staffId = req.authContext?.userId || ''
    if (!staffId) {
      return res.status(401).json({ success: false, message: 'No autenticado' })
    }

    const result = await authMobileService.generatePasskeyRegistrationOptions(staffId, req.body?.password, req.authContext?.venueId ?? null)

    res.status(200).json({
      success: true,
      ...result,
    })
  } catch (error) {
    logControllerError('mobile passkeyRegisterChallenge', error)
    next(error)
  }
}

/**
 * Verify passkey registration (attestation) and persist the credential
 * AUTHENTICATED
 *
 * @route POST /api/v1/mobile/auth/passkey/register/verify
 */
export const passkeyRegisterVerify = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const staffId = req.authContext?.userId || ''
    if (!staffId) {
      return res.status(401).json({ success: false, message: 'No autenticado' })
    }

    const { challengeKey, deviceName } = req.body
    // Same dual-shape tolerance as passkeyVerify
    const credential = req.body.credential ?? (req.body.id && req.body.response ? req.body : undefined)

    if (!credential) {
      return res.status(400).json({ success: false, message: 'Credential requerido' })
    }

    const result = await authMobileService.verifyPasskeyRegistration(staffId, credential, challengeKey, deviceName)

    res.status(200).json({
      success: true,
      message: 'Passkey registrado',
      passkey: result,
    })
  } catch (error) {
    logControllerError('mobile passkeyRegisterVerify', error)
    next(error)
  }
}

/**
 * List the authenticated user's registered passkeys
 * AUTHENTICATED
 *
 * @route GET /api/v1/mobile/auth/passkeys
 */
export const listPasskeys = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const staffId = req.authContext?.userId || ''
    if (!staffId) {
      return res.status(401).json({ success: false, message: 'No autenticado' })
    }

    const passkeys = await authMobileService.listPasskeys(staffId)
    res.status(200).json({ success: true, passkeys })
  } catch (error) {
    logControllerError('mobile listPasskeys', error)
    next(error)
  }
}

/**
 * Delete one of the authenticated user's passkeys
 * AUTHENTICATED
 *
 * @route DELETE /api/v1/mobile/auth/passkeys/:passkeyId
 */
export const deletePasskey = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const staffId = req.authContext?.userId || ''
    if (!staffId) {
      return res.status(401).json({ success: false, message: 'No autenticado' })
    }

    await authMobileService.deletePasskey(staffId, req.params.passkeyId)
    res.status(200).json({ success: true, message: 'Passkey eliminado' })
  } catch (error) {
    logControllerError('mobile deletePasskey', error)
    next(error)
  }
}

// ============================================================================
// PASSWORD RESET
// ============================================================================

/**
 * Request password reset email
 * PUBLIC endpoint - no authentication required
 * Sends a reset link to the user's email (if account exists)
 *
 * @route POST /api/v1/mobile/auth/request-reset
 */
export const requestReset = async (req: Request, res: Response, _next: NextFunction) => {
  try {
    const { email } = req.body

    if (!email) {
      return res.status(400).json({
        success: false,
        message: 'Email es requerido',
      })
    }

    const result = await requestPasswordReset({ email })

    // Always return success (security: don't reveal if email exists)
    res.status(200).json({
      success: true,
      message: result.message,
    })
  } catch (error) {
    logControllerError('mobile requestReset', error)
    // Security: don't reveal internal errors
    res.status(200).json({
      success: true,
      message: 'Si existe una cuenta con este email, recibirás un enlace de restablecimiento.',
    })
  }
}

export const deleteAccount = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const staffId = req.authContext?.userId || ''
    if (!staffId) {
      return res.status(401).json({ success: false, message: 'No autenticado' })
    }
    await authMobileService.deleteOwnAccount(staffId)
    return res.status(200).json({ success: true, message: 'Tu cuenta fue eliminada.' })
  } catch (error) {
    next(error)
  }
}
