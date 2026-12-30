import { Request, Response, NextFunction } from 'express'
import jwt from 'jsonwebtoken'
import { AuthContext, AvoqadoJwtPayload, buildAuthContextFromPayload } from '../security'
import { IMPERSONATION_ERROR_CODES } from '../types/impersonation'
import * as liveDemoService from '../services/liveDemo.service'
import { isJtiRevoked } from '../utils/tokenRevocation'
import { esTokenDeLaApi } from '../utils/tokenDeLaApi'
import { loFirmoLaAnterior } from '../utils/llavesParaLeer'
import { mensajeDeCorte, motivoDeSesionInvalidada } from '../utils/passwordChangeGuard'
import { envioUnico } from './envioUnico.middleware'
import { enforceImpersonationRules } from './impersonationGuard.middleware'
import { revisarCandadoDemo } from '../services/demo/candadoDemo'
import { enrichContext } from '../observability/executionContext'
import { aparatoDelPosDe } from '../utils/aparatoDelPos'
import { getVenueName } from '../observability/venueNames'
import { estadoDeSesionCached } from '../services/auth/sessionCache'
import { codigoDeSesionCerrada } from '../services/auth/session.service'
import { ForbiddenError, UnauthorizedError } from '../errors/AppError'
import { esSuperadminReal, superadminPorConfirmar } from '../services/access/rolVigente'
import { superadminSinSesion } from '../services/access/sesionDeSuperadmin'
import { sinAccesoAlPanel } from '../services/access/accesoAlPanel'
import logger from '../config/logger'

// ────────────────────────────────────────────────────────────────────────────────────────
// SESIONES REVOCABLES — corte del rollout legacy (Parte A, Task 15)
//
// Narrativa completa, la aritmética de los 90 días y quién mueve la bandera:
// `docs/auth-rollout-legacy.md`. Aquí sólo el mecanismo.
//
// Dos entradas independientes — CUALQUIERA de las dos basta para forzar la fase 4
// (rechazar legacy en TODAS partes, no sólo en lo nuevo):
//
//  1. `AUTH_LEGACY_TOKEN_PHASE` — bandera manual (1-4, default 1). La mueve a mano quien
//     opera el rollout, según el checklist del documento de arriba.
//  2. `AUTH_LEGACY_TOKEN_CUTOFF_AT` — fecha de corte YA CALCULADA (ISO 8601). Si ya se
//     cumplió, fuerza fase 4 SOLA, sin que nadie tenga que acordarse de tocar la bandera.
//     Esto es lo que hace que el corte NO dependa de que un humano note que la telemetría
//     llegó a cero: un aparato dormido (una tablet apagada tres semanas) jamás aparece en
//     ninguna métrica, pero el reloj sigue corriendo igual.
//
// Ante cualquier valor ausente o inválido se cae al lado que NUNCA echa a nadie de más
// (fase 1, sin fecha) — el mismo principio que ya usa `passwordChangeGuard.ts`.
const LEGACY_PHASE_ENV_VAR = 'AUTH_LEGACY_TOKEN_PHASE'
const LEGACY_CUTOFF_ENV_VAR = 'AUTH_LEGACY_TOKEN_CUTOFF_AT'

type FaseDelRolloutLegacy = 1 | 2 | 3 | 4

function leerFaseManual(): FaseDelRolloutLegacy {
  const crudo = process.env[LEGACY_PHASE_ENV_VAR]
  const n = crudo === undefined ? NaN : Number(crudo)
  if (!Number.isFinite(n)) return 1
  if (n >= 4) return 4
  if (n === 2 || n === 3) return n
  return 1
}

function leerFechaDeCorte(): Date | null {
  const crudo = process.env[LEGACY_CUTOFF_ENV_VAR]
  if (!crudo) return null
  const fecha = new Date(crudo)
  return Number.isNaN(fecha.getTime()) ? null : fecha
}

/**
 * Fase EFECTIVA del rollout de tokens legacy, en este instante. Exportada porque además de
 * gobernar este middleware es lo que un futuro endpoint de status (o un log de arranque)
 * debería leer, en vez de inventar una segunda fuente de verdad.
 *
 * Las fases 1-3 se comportan IGUAL para este middleware: legacy pasa en rutas normales, y
 * `requireVersionedSession` ya lo rechaza desde el día 1 sin importar la fase — son hitos
 * operativos (ver el documento), no ramas de código. La única transición que el código
 * distingue es "todavía no" vs "fase 4": legacy rechazado en TODAS partes.
 */
export function faseDelRolloutLegacy(): FaseDelRolloutLegacy {
  const manual = leerFaseManual()
  if (manual >= 4) return 4
  const corte = leerFechaDeCorte()
  if (corte && Date.now() >= corte.getTime()) return 4
  return manual
}

/** Cookie primero (Dashboard Web); si no hay, header `Authorization: Bearer` (TPV/API/móvil). */
export function extraerToken(req: Request): string | undefined {
  const cookieToken = req.cookies?.accessToken
  if (cookieToken) return cookieToken
  const authHeader = req.headers['authorization']
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.substring(7)
  }
  return undefined
}

export const authenticateTokenMiddleware = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const token = extraerToken(req)

    if (!token) {
      res.status(401).json({
        error: 'Unauthorized',
        message: 'No authentication token provided',
      })
      return
    }

    // SECURITY: Explicitly specify algorithm to prevent algorithm substitution attacks
    // Without this, an attacker could use 'none' algorithm or switch to RS256
    const decoded = jwt.verify(token, process.env.ACCESS_TOKEN_SECRET!, {
      algorithms: ['HS256'],
    }) as AvoqadoJwtPayload

    // SEGURIDAD (Codex S2): la misma llave firma tokens que NO son de acceso (MCP, selector de
    // organización, clientes, consumidores, refresh de la TPV). La firma sola no basta.
    if (!esTokenDeLaApi(decoded)) {
      res.status(401).json({
        error: 'Unauthorized',
        message: 'Token no válido para esta API',
      })
      return
    }

    // SECURITY: Check JTI revocation list (defense-in-depth for impersonation stop/extend).
    // This enforces that old impersonation tokens can't be replayed after a /stop or /extend.
    if (decoded.jti && (await isJtiRevoked(decoded.jti))) {
      res.clearCookie('accessToken')
      res.status(401).json({
        error: 'Unauthorized',
        message: 'Token has been revoked',
      })
      return
    }

    // SEGURIDAD: el corte de sesion echa a las sesiones que ya estaban abiertas.
    //
    // Sin esto, el dueno que corre a un gerente le cambia la contrasena creyendo
    // que lo dejo fuera, y el gerente sigue entrando desde su celular hasta 90
    // dias (lo que dura el refresh token con "recordarme"). Como los JWT son
    // autonomos, la unica forma de matarlos sin inventar infraestructura es
    // comparar cuando se emitio el token contra la fecha del corte.
    //
    // El corte tiene DOS disparadores —cambio de contrasena y "cerrar sesion en
    // todos mis dispositivos"— y el mensaje dice CUAL fue: ensenarle "tu
    // contrasena cambio" a quien acaba de cerrar sus sesiones lo manda a
    // recuperar una contrasena que nadie toco.
    //
    // Se compara contra `sub` (el Staff dueno del token). En impersonacion eso
    // es el administrador que actua, que es justo a quien hay que echar.
    const motivoDelCorte = await motivoDeSesionInvalidada(decoded.sub, decoded.iat)
    if (motivoDelCorte) {
      res.clearCookie('accessToken')
      res.status(401).json({
        error: 'Unauthorized',
        message: mensajeDeCorte(motivoDelCorte),
      })
      return
    }

    // IMPERSONATION: defense-in-depth expiresAt check.
    // The JWT's own `exp` is also set to `act.expiresAt` (see generateImpersonationAccessToken),
    // so jwt.verify would have thrown TokenExpiredError. This is a belt-and-suspenders check
    // in case the JWT was issued with a longer `exp` for any reason.
    if (decoded.act) {
      const nowSeconds = Math.floor(Date.now() / 1000)
      if (decoded.act.expiresAt <= nowSeconds) {
        res.clearCookie('accessToken')
        res.status(401).json({
          error: 'Unauthorized',
          code: IMPERSONATION_ERROR_CODES.EXPIRED,
          message: 'La sesión de impersonación ha expirado.',
        })
        return
      }
    }

    // SESIONES REVOCABLES: si el token trae `sid`, la sesión debe seguir viva.
    //
    // Un token LEGACY (sin `sid`, emitido antes de este rollout) pasa exactamente como
    // hasta hoy, SIN consultar nada: ahora mismo hay tokens vivos de dashboard, PAX,
    // Android e iOS sin `sid`, y bloquearlos expulsaría a todo el producto de golpe. Solo
    // cuando el token SÍ trae `sid` se pregunta a la caché (que cae a la base si Redis no
    // responde, y nunca acepta por defecto si las dos fallan).
    //
    // Eso es cierto MIENTRAS la fase efectiva del rollout no llegue a 4 — ver
    // `faseDelRolloutLegacy` arriba y `docs/auth-rollout-legacy.md`.
    if (decoded.sid) {
      const { viva, motivo } = await estadoDeSesionCached(decoded.sid)
      if (!viva) {
        await superadminSinSesion(decoded, req).catch(() => undefined) // hz:4c6cc82a:D1: si nunca existió, avisa
        // hz:5e806e4b:D7: si la cerró un relevo por PIN, el mismo 401 lleva `code: SESSION_SWITCHED_USER` para que la
        // app nueva no saque a nadie por las consultas tardías de quien salió. Otro motivo: sin `code`, como siempre.
        return next(new UnauthorizedError('Sesión cerrada. Inicia sesión de nuevo.', codigoDeSesionCerrada(motivo)))
      }
    } else if (faseDelRolloutLegacy() >= 4) {
      // FASE 4: pasada la fecha de corte (o forzada a mano con AUTH_LEGACY_TOKEN_PHASE=4),
      // un token SIN `sid` ya no se acepta en NINGUNA ruta — ni siquiera las de siempre.
      // El corte es sobre la AUSENCIA de `sid`: un token CON sid nunca cae en esta rama, sin
      // importar qué tan vieja sea la fecha de corte (arriba, en el `if`).
      return next(
        new UnauthorizedError('Tu sesión es de una versión anterior y ya no se admite. Inicia sesión de nuevo.', 'LEGACY_TOKEN_RETIRED'),
      )
    }

    // hz:89b928ef:D1: el token (24 h; 30 días en la TPV) dice SUPERADMIN por cómo era al emitirse. Se confirma en la base en
    // cada petición, antes de que cualquier puerta se fíe del puesto. «Ver como» (`act`) lo confirma el guard de abajo.
    // hz:4c6cc82a:D1: y la entrada de una persona SUPERADMIN (diga el puesto que diga) trae su propia sesión, viva.
    // Si la base no contesta: 503 sin borrar la cookie (una falla no cierra la sesión).
    const superadmin = decoded.act ? null : superadminPorConfirmar(decoded)
    let sigueSiendolo = true
    let sinSuSesion = false
    try {
      if (superadmin) sigueSiendolo = await esSuperadminReal(superadmin)
      if (sigueSiendolo) sinSuSesion = await superadminSinSesion(decoded, req)
    } catch (err) {
      logger.error('[AUTH] No se pudo confirmar si la entrada es de un superadmin', {
        staffId: decoded.sub,
        error: (err as Error)?.message,
      })
      res.status(503).json({ error: 'ServiceUnavailable', message: 'No se pudo verificar tu sesión en este momento. Intenta de nuevo.' })
      return
    }
    if (!sigueSiendolo) {
      res.clearCookie('accessToken')
      res.status(401).json({ error: 'Unauthorized', code: 'SUPERADMIN_REVOKED', message: 'Ya no eres SUPERADMIN. Inicia sesión de nuevo.' })
      return
    }
    if (sinSuSesion) {
      return next(new UnauthorizedError('Sesión cerrada. Inicia sesión de nuevo.', codigoDeSesionCerrada(null)))
    }

    // Construir el contexto con semántica de impersonación (RFC 8693 act claim).
    const authContext: AuthContext = buildAuthContextFromPayload(decoded)

    req.authContext = authContext

    // Stamp the tenant onto the execution context that requestLogger opened. From here down
    // every log line — and every error captured later — knows which venue and which user it
    // belongs to, without a single call site passing it along.
    enrichContext({
      venueId: authContext.venueId,
      // The NAME is what makes a log line readable without a database query. Resolved from
      // an in-memory cache: synchronous, and undefined rather than slow when unknown.
      venueName: getVenueName(authContext.venueId),
      userId: authContext.userId,
      role: authContext.role,
      terminalSerial: authContext.terminalSerialNumber,
      // hz:6ee38407:D1: el aparato del POS que manda la petición; lo anota en la venta y el cobro `extensionAparatoDelPos`.
      aparatoDelPos: aparatoDelPosDe(authContext, req),
    })

    // Enforce impersonation rules (read-only, blocked routes, target validity).
    // This runs on every authenticated request, so new endpoints are protected by default.
    if (authContext.isImpersonating) {
      const guard = await enforceImpersonationRules(req)
      if (!guard.ok) {
        if (guard.clearCookie) res.clearCookie('accessToken')
        res.status(guard.status).json({
          error: guard.status === 401 ? 'Unauthorized' : guard.status === 503 ? 'ServiceUnavailable' : 'Forbidden',
          code: guard.code,
          message: guard.message,
        })
        return
      }
    }

    // Negocios demo (LIVE_DEMO): las acciones que saldrían al mundo real se bloquean con su razón, aquí, para que una
    // ruta nueva no se lo salte por olvido. Sólo consulta la base si la petición está en la lista.
    const candadoDemo = await revisarCandadoDemo(req)
    if (!candadoDemo.ok) {
      res.status(candadoDemo.status).json({ error: 'Forbidden', code: candadoDemo.code, message: candadoDemo.message })
      return
    }

    // hz:e255fb63:D1: «Entrar al panel (computadora)». Aquí y no en cada ruta, para que una nueva nazca protegida. Una falla de la base no
    // es un «no» ni cierra la sesión: 503 y la cookie se queda.
    let sinPanel: Awaited<ReturnType<typeof sinAccesoAlPanel>>
    try {
      sinPanel = await sinAccesoAlPanel(req)
    } catch (err) {
      logger.error('[AUTH] No se pudo confirmar si entra al panel', { staffId: decoded.sub, error: (err as Error)?.message })
      res.status(503).json({ error: 'ServiceUnavailable', message: 'No se pudo verificar tu acceso en este momento. Intenta de nuevo.' })
      return
    }
    if (sinPanel) {
      res.status(403).json({ error: 'Forbidden', ...sinPanel })
      return
    }

    // Track activity for live demo sessions
    const liveDemoSessionId = req.cookies?.liveDemoSessionId
    if (liveDemoSessionId) {
      // Non-blocking activity update (fire and forget)
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      liveDemoService.updateLiveDemoActivity(liveDemoSessionId).catch(err => {
        // Silently fail - don't block the request
      })
    }

    // hz:dffff673:D9: un guardado del panel con su número se hace una vez; sin número, sigue como siempre.
    await envioUnico(req, res, next)
  } catch (error) {
    // hz:1122f93f:D4: la caja renovó con la instancia que se apaga y repite la petición con ésta, que ya firma con otra llave. Ese acceso no
    // vale, pero un segundo 401 le borra la sesión (ANDROID/WINDOWS); con 503 la conserva y renueva en la siguiente petición.
    if (req.headers['x-retry-after-refresh'] && loFirmoLaAnterior(extraerToken(req) ?? '')) {
      res.status(503).json({ error: 'ServiceUnavailable', message: 'No se pudo verificar tu sesión en este momento. Intenta de nuevo.' })
      return
    }

    // Limpiar cookie si existe
    if (req.cookies?.accessToken) {
      res.clearCookie('accessToken')
    }

    let message = 'Invalid or expired token'
    let code: string | undefined

    if (error instanceof jwt.TokenExpiredError) {
      message = 'Token has expired'
      // If it was an impersonation token, tag the error so frontend can clean up gracefully.
      // We cannot decode a truly-tampered token, but expired tokens can still be decoded (just not verified).
      try {
        const decoded = jwt.decode(req.cookies?.accessToken) as AvoqadoJwtPayload | null
        if (decoded?.act) {
          code = IMPERSONATION_ERROR_CODES.EXPIRED
          message = 'La sesión de impersonación ha expirado.'
        }
      } catch {
        // ignore — fall back to generic expired message
      }
    } else if (error instanceof jwt.JsonWebTokenError) {
      message = 'Invalid token'
    }

    res.status(401).json({
      error: 'Unauthorized',
      ...(code && { code }),
      message,
    })
  }
}

/**
 * Candado de "lo nuevo" — la Parte C construye `switch-user` MONTADO sobre este guard, en la
 * cadena de la ruta, DESPUÉS de `authenticateTokenMiddleware`. Un token SIN `sid` jamás pasa
 * por aquí, desde el día 1 de la fase 1, sin importar `faseDelRolloutLegacy` ni la fecha de
 * corte: lo nuevo nace exigiendo identidad de sesión, no espera al rollout. Ver
 * `docs/auth-rollout-legacy.md` (Fase 3).
 *
 * Vuelve a verificar el JWT en vez de leer `req.authContext` (que no expone `sid`/`v`) para
 * no tener que ampliar `AuthContext` — ese tipo lo consume medio backend y esta tarea no lo
 * toca. El costo es un `jwt.verify` extra por petición, sólo en las rutas que usan este
 * guard: insignificante comparado con ampliar una interfaz compartida por el resto del repo.
 */
export const requireVersionedSession = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const token = extraerToken(req)
    if (!token) {
      res.status(401).json({
        error: 'Unauthorized',
        message: 'No authentication token provided',
      })
      return
    }

    const decoded = jwt.verify(token, process.env.ACCESS_TOKEN_SECRET!, {
      algorithms: ['HS256'],
    }) as AvoqadoJwtPayload

    if (!esTokenDeLaApi(decoded)) {
      res.status(401).json({ error: 'Unauthorized', message: 'Token no válido para esta API' })
      return
    }

    if (!decoded.sid) {
      return next(
        new ForbiddenError(
          'Esta operación requiere una sesión con identidad de dispositivo. Vuelve a iniciar sesión.',
          'LEGACY_TOKEN_NOT_ALLOWED',
        ),
      )
    }

    next()
  } catch {
    // Defensivo: en la cadena real `authenticateTokenMiddleware` ya habría atrapado un token
    // ausente/vencido/inválido antes de llegar aquí. Este guard no es la autenticación
    // primaria, sólo la exigencia extra de versión — por eso no distingue el motivo.
    res.status(401).json({
      error: 'Unauthorized',
      message: 'Invalid or expired token',
    })
  }
}
