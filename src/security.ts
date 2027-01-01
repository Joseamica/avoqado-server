import { StaffRole } from '@prisma/client'
export { StaffRole } // Re-export StaffRole
import jwt from 'jsonwebtoken'
import { z } from 'zod'
import { esTokenDeLaApi } from './utils/tokenDeLaApi'
import { verificarJwtFirmadoAntes } from './utils/llavesParaLeer'
import { Request, Response, NextFunction } from 'express'
import { IncomingHttpHeaders } from 'http'
import logger from './config/logger'
import type { Rebaja } from './services/shared/descuentoSoloEnLaCaja'
import { ImpersonationActClaim, ImpersonationContext } from './types/impersonation'

/**
 * Estructura esperada del payload de un token JWT de Avoqado.
 */
export interface AvoqadoJwtPayload extends jwt.JwtPayload {
  sub: string // Staff.id
  orgId: string // Organization ID (derived from venue or StaffOrganization)
  venueId: string // Venue actual de operación
  role: StaffRole // StaffVenue.role para el venueId actual
  terminalSerialNumber?: string // Terminal serial (e.g., "AVQD-2841548417") for auto-attribution
  /** `Session.id` — sesiones revocables (Parte A). Ausente en tokens legacy anteriores al rollout. */
  sid?: string
  /** `'POS'` en los tokens del POS móvil (ver `jwt.service`). */
  origen?: 'POS'
  /** Emisión en ms (`jwt.service`); ausente en tokens anteriores al 25-sep, que sólo traen `iat`. */
  emitidoMs?: number
  /** OAuth 2.0 RFC 8693 `act` claim — present only during impersonation sessions. */
  act?: ImpersonationActClaim
}

/**
 * Representa el contexto de autenticación y autorización para una solicitud exitosa.
 *
 * Impersonation semantics (RFC 8693 `act` pattern):
 * - `userId` / `role` reflect the EFFECTIVE identity (= impersonated user in user-mode sessions).
 * - `realUserId` / `realRole` always reflect the PHYSICAL actor (the SUPERADMIN who initiated impersonation).
 * - `isImpersonating` is true when an `act` claim is present in the JWT.
 * - When not impersonating, `realUserId === userId` and `realRole === role`.
 *
 * Always use `userId` / `role` for scoped queries and permission checks (so the session behaves as the target).
 * Always use `realUserId` for audit logs and for guards like "only real SUPERADMIN may impersonate".
 */
export interface AuthContext {
  userId: string
  orgId: string
  venueId: string
  role: StaffRole
  terminalSerialNumber?: string // Terminal serial from JWT (for auto-attribution on orders/payments)

  /**
   * `Session.id` de la sesión con la que se autenticó esta petición.
   *
   * Lo necesita cualquier operación que actúe SOBRE la sesión en curso — el caso que lo destapó
   * es cambiar de usuario por PIN, que releva a quien estaba dentro y tiene que CERRAR su sesión.
   * Antes, el middleware comprobaba que estuviera viva y lo tiraba.
   *
   * 🔴 Opcional a propósito: un token legacy (sin `sid`) no lo trae, y eso no puede romper nada
   * — lo contrario expulsaría de golpe a todos los aparatos que aún no migran.
   */
  sid?: string
  /** `'POS'` si la petición viene con sesión del POS móvil (marca firmada en el token). Ausente en el dashboard. */
  origen?: 'POS'
  /**
   * La petición es del panel web (hz:e255fb63:D1): firmada por `jwt.service` (con `jti`) y sin marca de la caja, de terminal ni de «Ver como».
   * Una terminal vieja puede no traer su serie; el `jti` la distingue. No es un claim: activar cobros rechaza cualquier `origen` nuevo.
   */
  esDelPanel?: true
  /**
   * Cuándo se emitió el token de esta petición, en ms (`emitidoMs` firmado o, si no, el `iat`). Lo necesita lo que EMITE
   * tokens nuevos a partir de la sesión en curso: si hubo un corte de sesiones después, no puede reabrirla (terminar el
   * alta, Codex r2).
   */
  emitidoMs?: number

  // Impersonation (optional for back-compat with existing AuthContext construction sites).
  // When absent / false, treat as non-impersonating; `realUserId`/`realRole` fall back to `userId`/`role`.
  // The `authenticateToken` middleware always sets these explicitly via `buildAuthContextFromPayload`.
  realUserId?: string
  realRole?: StaffRole
  isImpersonating?: boolean
  impersonation?: ImpersonationContext | null
}

/**
 * Convenience helpers so call sites don't have to remember the fallback semantics.
 */
export function getRealUserId(ctx: AuthContext): string {
  return ctx.realUserId ?? ctx.userId
}
export function getRealRole(ctx: AuthContext): StaffRole {
  return ctx.realRole ?? ctx.role
}
export function isImpersonatingRequest(ctx: AuthContext | undefined | null): boolean {
  return !!ctx?.isImpersonating
}

/**
 * Resultado de la función protectRoute en caso de éxito.
 */
export interface AuthSuccess {
  error: false
  authContext: AuthContext
}

/**
 * Resultado de la función protectRoute en caso de error (autenticación o autorización).
 */
export interface AuthError {
  error: true
  statusCode: 401 | 403
  body: {
    error: 'Unauthorized' | 'Forbidden'
    message: string
  }
}

/**
 * Tipo de resultado para la función protectRoute.
 */
export type ProtectRouteResult = AuthSuccess | AuthError

/**
 * Tipo de resultado para la función protectRoute.
 */
export type AuthResult = AuthSuccess | AuthError

/**
 * Interface for token generation payload
 */
export interface TokenPayload {
  userId: string
  staffId: string
  venueId: string
  orgId: string
  role: StaffRole
  permissions?: any
  correlationId?: string
  terminalSerialNumber?: string // Terminal serial for auto-attribution
  sid?: string // `Session.id`: en la terminal sólo la lleva la entrada de un SUPERADMIN (hz:4c6cc82a:D1)
}

/**
 * Tipo para los encabezados de una solicitud HTTP entrante (simplificado).
 */
// HttpRequestHeaders is no longer needed as we use IncomingHttpHeaders directly
// export type HttpRequestHeaders = Record<string, string | string[] | undefined>;

// Asumimos que ACCESS_TOKEN_SECRET está disponible como variable de entorno
const ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET

if (!ACCESS_TOKEN_SECRET) {
  // Lanzar un error si ACCESS_TOKEN_SECRET no está definido.
  // La aplicación principal debería capturar esto en su secuencia de inicio y manejarlo adecuadamente (ej. terminar el proceso).
  throw new Error(
    'Error crítico de configuración: La variable de entorno ACCESS_TOKEN_SECRET no está definida. La aplicación no puede iniciar de forma segura sin este secreto.',
  )
}

/**
 * I. Lógica de Autenticación (Basada en JWT)
 * Verifica un token JWT de una solicitud HTTP.
 *
 * @param headers Encabezados de la solicitud HTTP.
 * @returns El payload decodificado del JWT si es válido, o un objeto de error de autenticación.
 */
function authenticate(
  headers: IncomingHttpHeaders, // Changed from HttpRequestHeaders
): AvoqadoJwtPayload | AuthError {
  if (!ACCESS_TOKEN_SECRET) {
    // Este chequeo es más para el desarrollador, ya que el chequeo global debería haberlo capturado.
    return {
      error: true,
      statusCode: 401,
      body: {
        error: 'Unauthorized',
        message: 'Error de configuración del servidor: ACCESS_TOKEN_SECRET no disponible.',
      },
    }
  }

  const authHeader = headers['authorization']

  if (!authHeader) {
    return {
      error: true,
      statusCode: 401,
      body: {
        error: 'Unauthorized',
        message: 'Falta el header de Authorization.',
      },
    }
  }

  const parts = Array.isArray(authHeader) ? authHeader[0].split(' ') : authHeader.split(' ')

  if (parts.length !== 2 || parts[0].toLowerCase() !== 'bearer') {
    return {
      error: true,
      statusCode: 401,
      body: {
        error: 'Unauthorized',
        message: 'Header de Authorization malformado. Se esperaba esquema Bearer.',
      },
    }
  }

  const token = parts[1]
  if (!token) {
    return {
      error: true,
      statusCode: 401,
      body: {
        error: 'Unauthorized',
        message: 'Token JWT ausente.',
      },
    }
  }

  try {
    const decoded = jwt.verify(token, ACCESS_TOKEN_SECRET, { algorithms: ['HS256'] }) as AvoqadoJwtPayload
    if (!esTokenDeLaApi(decoded)) {
      throw new Error('Token no válido para esta API.')
    }

    // Validaciones adicionales del payload si es necesario (ej. campos requeridos)
    if (!decoded.sub || !decoded.orgId || !decoded.venueId || !decoded.role) {
      throw new Error('Payload del JWT incompleto.')
    }
    if (!Object.values(StaffRole).includes(decoded.role as StaffRole)) {
      throw new Error('Rol en JWT no es un StaffRole válido.')
    }

    return decoded
  } catch (err: any) {
    let message = 'Token inválido o expirado.'
    if (err instanceof jwt.TokenExpiredError) {
      message = 'Token expirado.'
    } else if (err instanceof jwt.JsonWebTokenError) {
      message = `Token inválido: ${err.message}`
    } else if (
      err instanceof Error &&
      (err.message === 'Payload del JWT incompleto.' || err.message === 'Rol en JWT no es un StaffRole válido.')
    ) {
      message = err.message
    }

    return {
      error: true,
      statusCode: 401,
      body: {
        error: 'Unauthorized',
        message,
      },
    }
  }
}

/**
 * II. Lógica de Autorización (Basada en Roles Contextuales al Venue)
 * Verifica si el rol del usuario está permitido para acceder a un recurso.
 *
 * @param userRole El rol del usuario autenticado (del JWT).
 * @param allowedRoles Lista de StaffRole permitidos para el recurso.
 * @returns True si está autorizado, o un objeto de error de autorización.
 */
function authorize(userRole: StaffRole, allowedRoles: StaffRole[]): true | AuthError {
  if (allowedRoles.includes(userRole)) {
    return true
  }

  return {
    error: true,
    statusCode: 403,
    body: {
      error: 'Forbidden',
      message: 'No tienes los permisos necesarios para acceder a este recurso en esta sucursal.',
    },
  }
}

/**
 * III. Interfaz de la Capa de Seguridad
 * Middleware factory para proteger rutas, realizando autenticación y autorización.
 *
 * @param allowedRoles Lista de StaffRole permitidos para el recurso específico.
 * @returns Un middleware de Express.
 */
export function protectRoute(allowedRoles: StaffRole[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    // 1. Autenticar
    // req.headers is already IncomingHttpHeaders
    const authResult = authenticate(req.headers)

    if ('error' in authResult && authResult.error === true) {
      // Es un AuthError
      res.status(authResult.statusCode).json(authResult.body)
      return // No llamar a next()
    }

    // Es AvoqadoJwtPayload (éxito de autenticación)
    const jwtPayload = authResult as AvoqadoJwtPayload

    // 2. Autorizar
    const authzResult = authorize(jwtPayload.role, allowedRoles)
    if (authzResult !== true) {
      // Es un AuthError de autorización
      res.status(authzResult.statusCode).json(authzResult.body)
      return // No llamar a next()
    }

    // 3. Éxito: construir y adjuntar el contexto de autenticación a la solicitud
    const authContext: AuthContext = buildAuthContextFromPayload(jwtPayload)

    // Augmentar el objeto Request de Express. Asume que `express.d.ts` está configurado.
    req.authContext = authContext

    next() // Continuar al siguiente middleware o manejador de ruta
  }
}

/** Un token de la sesión del panel web (ver `AuthContext.esDelPanel`). */
export const esTokenDelPanel = (t: Pick<AvoqadoJwtPayload, 'jti' | 'origen' | 'terminalSerialNumber' | 'act'>): boolean =>
  !!t.jti && !t.origen && !t.terminalSerialNumber && !t.act

/**
 * Builds the AuthContext from a verified JWT payload, resolving impersonation
 * semantics when an `act` claim is present.
 *
 * Used by both `protectRoute` (here) and `authenticateTokenMiddleware`.
 */
export function buildAuthContextFromPayload(jwtPayload: AvoqadoJwtPayload): AuthContext {
  const isImpersonating = !!jwtPayload.act
  const act = jwtPayload.act

  // Effective identity (reflects impersonated user)
  const userId = jwtPayload.sub
  const role = jwtPayload.role

  // Real (physical) identity — in non-impersonation sessions this equals effective.
  const realUserId = act?.sub ?? userId
  const realRole = act?.role ?? role

  // For user-mode impersonation, sub is the impersonated user. For role-mode, sub stays as the actor.
  const impersonatedUserId = act?.mode === 'user' ? userId : null

  const emitidoMs =
    typeof jwtPayload.emitidoMs === 'number' && Number.isFinite(jwtPayload.emitidoMs)
      ? jwtPayload.emitidoMs
      : typeof jwtPayload.iat === 'number'
        ? jwtPayload.iat * 1000
        : undefined

  const impersonation: ImpersonationContext | null = act
    ? {
        mode: act.mode,
        impersonatedUserId,
        impersonatedRole: role,
        expiresAt: act.expiresAt,
        extensionsUsed: act.extensionsUsed,
        ...(act.reason ? { reason: act.reason } : {}),
      }
    : null

  return {
    userId,
    orgId: jwtPayload.orgId,
    venueId: jwtPayload.venueId,
    role,
    ...(jwtPayload.terminalSerialNumber && { terminalSerialNumber: jwtPayload.terminalSerialNumber }),
    ...(jwtPayload.sid && { sid: jwtPayload.sid }),
    ...(jwtPayload.origen === 'POS' && { origen: 'POS' as const }),
    ...(esTokenDelPanel(jwtPayload) && { esDelPanel: true as const }),
    ...(emitidoMs !== undefined && { emitidoMs }),
    realUserId,
    realRole,
    isImpersonating,
    impersonation,
  }
}

// IV. JWT Token Generation Functions

const TPV_ACCESS_TOKEN_EXPIRES_IN_SECONDS = 60 * 60 * 24 * 30 // 30 days

/**
 * Generate JWT access token for authentication
 * @param payload Token payload containing user information
 * @returns JWT access token string
 */
export function generateAccessToken(payload: TokenPayload): string {
  const nowSeconds = Math.floor(Date.now() / 1000)
  const jwtPayload: AvoqadoJwtPayload = {
    sub: payload.userId,
    orgId: payload.orgId,
    venueId: payload.venueId,
    role: payload.role,
    ...(payload.terminalSerialNumber && { terminalSerialNumber: payload.terminalSerialNumber }),
    ...(payload.sid && { sid: payload.sid }),
    iat: nowSeconds,
    exp: nowSeconds + TPV_ACCESS_TOKEN_EXPIRES_IN_SECONDS,
  }

  const secret = process.env.ACCESS_TOKEN_SECRET
  if (!secret) {
    throw new Error('ACCESS_TOKEN_SECRET environment variable is not set')
  }

  return jwt.sign(jwtPayload, secret, {
    algorithm: 'HS256',
    issuer: 'avoqado-api',
    audience: 'avoqado-clients',
  })
}

/**
 * Generate JWT refresh token for token renewal
 * @param payload Token payload containing user information
 * @returns JWT refresh token string
 */
export function generateRefreshToken(payload: TokenPayload): string {
  const jwtPayload = {
    sub: payload.userId,
    orgId: payload.orgId,
    venueId: payload.venueId,
    type: 'refresh',
    ...(payload.terminalSerialNumber && { terminalSerialNumber: payload.terminalSerialNumber }),
    ...(payload.sid && { sid: payload.sid }),
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 7, // 7 days expiry
  }

  const secret = process.env.ACCESS_TOKEN_SECRET
  if (!secret) {
    throw new Error('ACCESS_TOKEN_SECRET environment variable is not set')
  }

  return jwt.sign(jwtPayload, secret, {
    algorithm: 'HS256',
    issuer: 'avoqado-api',
    audience: 'avoqado-clients',
  })
}

const AUDIENCIA_DEL_AUTOR_TPV = 'avoqado-autor-tpv'
/** Lo más que dura una sesión de terminal sin volver a poner el PIN son 37 días (30 de acceso + 7 de renovación); lo demás es la espera en la cola. */
const VIGENCIA_DEL_AUTOR_TPV = '60d'

/**
 * hz:14c40593:D7 — la firma de autor de la TPV. La terminal la recibe al entrar alguien con su PIN y la guarda en cada operación de su cola
 * sin red: así, aunque la suba otra persona, el SERVIDOR sabe quién la hizo sin creerle a la app (aquí el autor SÍ decide el permiso, y un id
 * suelto lo podría mandar cualquiera). No abre sesión: lleva `type` (lo rechaza `esTokenDeLaApi`) y su propia audiencia (la rechaza
 * `verifyToken`). Quien la usa (`autorDeLaOperacion`) lee de la base si la persona cortó sus sesiones después, si sigue activa y qué puede hacer.
 */
export function firmarAutorTpv(autor: { staffId: string; venueId: string; terminalSerialNumber: string }): string {
  const secret = process.env.ACCESS_TOKEN_SECRET
  if (!secret) throw new Error('ACCESS_TOKEN_SECRET environment variable is not set')
  return jwt.sign(
    { sub: autor.staffId, venueId: autor.venueId, terminalSerialNumber: autor.terminalSerialNumber, type: 'autor-tpv' },
    secret,
    { algorithm: 'HS256', issuer: 'avoqado-api', audience: AUDIENCIA_DEL_AUTOR_TPV, expiresIn: VIGENCIA_DEL_AUTOR_TPV },
  )
}

/**
 * Quién la recibió y cuándo (segundos), o `null` si no viene, no es válida, venció o no es de ESTA terminal y ESTE negocio. No mira si esa
 * persona cortó sus sesiones después: para decidir algo se usa `autorDeLaOperacion`.
 */
export function leerFirmaDeAutorTpv(
  firma: unknown,
  sesion: { venueId: string; terminalSerialNumber?: string },
): { staffId: string; emitida: number } | null {
  if (typeof firma !== 'string' || !sesion.terminalSerialNumber) return null
  try {
    // hz:1122f93f:D4: también la firmada con la llave anterior: la guardó la cola sin red antes del cambio.
    const autor = verificarJwtFirmadoAntes(firma, { algorithms: ['HS256'], issuer: 'avoqado-api', audience: AUDIENCIA_DEL_AUTOR_TPV })
    const vale =
      autor.type === 'autor-tpv' && autor.venueId === sesion.venueId && autor.terminalSerialNumber === sesion.terminalSerialNumber
    return vale && autor.sub && autor.iat ? { staffId: autor.sub, emitida: autor.iat } : null
  } catch {
    return null
  }
}

const AUDIENCIA_DEL_CHECADOR = 'avoqado-checador-pos'
/** La terminal de cobro (PAX, Nexgo) o la caja. Una firma sin él es de la caja (hz:47a60776:D2). */
export type OrigenDelChecador = 'PAX' | 'POS'

/**
 * hz:45c542ef:D4 — la firma del reloj checador. La caja la recibe cuando alguien se identifica con su PIN o su huella y la guarda en cada
 * checada: así sube días después, sin sesión y sin guardar el PIN, y la persona sale de aquí y no de lo que diga la app. No abre sesión
 * (`type` y audiencia propios, como `firmarAutorTpv`) y sólo sirve para registrar checadas de ESA persona en ESE negocio.
 */
export function firmarChecador(de: { staffId: string; venueId: string; deviceUid: string; origen?: OrigenDelChecador }): string {
  const secret = process.env.ACCESS_TOKEN_SECRET
  if (!secret) throw new Error('ACCESS_TOKEN_SECRET environment variable is not set')
  return jwt.sign({ sub: de.staffId, venueId: de.venueId, deviceUid: de.deviceUid, origen: de.origen, type: 'checador-pos' }, secret, {
    algorithm: 'HS256',
    issuer: 'avoqado-api',
    audience: AUDIENCIA_DEL_CHECADOR,
    expiresIn: VIGENCIA_DEL_AUTOR_TPV,
  })
}

/**
 * De quién es y de qué aparato, o `null` si no es válida, no es de ESTE negocio o ya estaba vencida a la `hora` de la checada (la espera en
 * la fila no la vence).
 */
export function leerFirmaDelChecador(
  firma: string,
  venueId: string,
  hora: Date,
): { staffId: string; deviceUid: string; origen: OrigenDelChecador } | null {
  // 🔴 hz:1122f93f:D4: sólo con la vigente, nunca con la anterior. Esta ruta no pide sesión: con una llave retirada se podrían inventar checadas.
  const secret = process.env.ACCESS_TOKEN_SECRET
  if (!secret) return null
  try {
    const de = jwt.verify(firma, secret, {
      algorithms: ['HS256'],
      issuer: 'avoqado-api',
      audience: AUDIENCIA_DEL_CHECADOR,
      clockTimestamp: Math.floor(hora.getTime() / 1000),
    }) as jwt.JwtPayload
    return de.type === 'checador-pos' && de.venueId === venueId && de.sub
      ? { staffId: de.sub, deviceUid: String(de.deviceUid), origen: de.origen === 'PAX' ? 'PAX' : 'POS' }
      : null
  } catch {
    return null
  }
}

const AUDIENCIA_DE_LA_REGLA = 'avoqado-regla-caja'

const fechaDeRegla = z.string().datetime().nullable()
/** El mismo formato que acepta el panel: se compara como texto (`isWithinVenueSchedule`). */
const horaDeRegla = z
  .string()
  .regex(/^\d{2}:\d{2}$/)
  .nullable()

/** Lo que se firma de un descuento que se pone solo en la caja. Al leer deja sólo estos campos, y no pasa nada raro. */
const reglaEnPorcentaje = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  value: z.number().gt(0).lt(100), // %, con 2 decimales
  validFrom: fechaDeRegla,
  validUntil: fechaDeRegla,
  daysOfWeek: z.array(z.number().int().min(0).max(6)), // 0 = domingo; vacío = todos
  timeFrom: horaDeRegla,
  timeUntil: horaDeRegla,
})
/** $999,999.99: el monto más grande que se firma, y el más grande que puede ir solo en la caja. */
export const MONTO_MAXIMO_CENTS = 99_999_999
/** hz:2eb4740a:D14 — la de un monto por pieza (o por kilo). Con un `value` al lado no se lee: diría dos rebajas. */
const reglaEnMonto = reglaEnPorcentaje.extend({ value: z.never().optional(), montoCents: z.number().int().min(1).max(MONTO_MAXIMO_CENTS) })
/**
 * hz:2eb4740a:D14 — la de un grupo de clientes, en % o en monto. Nunca lleva `value`: con él, quien no conoce los grupos se la pondría a todos.
 */
const DE_GRUPO = { value: z.never().optional(), customerGroupId: z.string().min(1), requiere: z.tuple([z.literal('GRUPO')]) }
const reglaDeGrupoEnPorcentaje = reglaEnPorcentaje.extend({ ...DE_GRUPO, porcentaje: reglaEnPorcentaje.shape.value })
const reglaDeGrupoEnMonto = reglaEnMonto.extend({ ...DE_GRUPO, porcentaje: z.never().optional() })

type CamposDeLaRegla = Omit<z.infer<typeof reglaEnPorcentaje>, 'value'>
type DeGrupo = { customerGroupId: string; requiere: ['GRUPO'] }
/** Cuánto rebaja se lee con `rebajaDe`, y de qué grupo es con `grupoDe` (`descuentoSoloEnLaCaja.ts`). */
export type ReglaDeCaja = CamposDeLaRegla & (Rebaja | (DeGrupo & ({ porcentaje: number } | { montoCents: number })))

/** Cada forma se firma con su `type`, para que quien no la conoce (una versión anterior del SERVIDOR) no la lea como otra cosa. */
export const formaDeLaRegla = (regla: object) => {
  if ('customerGroupId' in regla)
    return { type: 'regla-caja-grupo', esquema: 'montoCents' in regla ? reglaDeGrupoEnMonto : reglaDeGrupoEnPorcentaje }
  return 'montoCents' in regla ? { type: 'regla-caja-monto', esquema: reglaEnMonto } : { type: 'regla-caja', esquema: reglaEnPorcentaje }
}

/**
 * hz:3d4be3d8:D3 — la firma de un descuento que la caja pone sola. Baja con el catálogo, la caja la guarda en el renglón y la regresa con la
 * venta: así se respeta la rebaja que vio el cliente aunque el dueño ya lo haya cambiado o borrado. Sin vencimiento: una venta sin red puede
 * subir semanas después. No abre sesión (`type` y audiencia propios, como `firmarChecador`). `iat` va hacia abajo: nunca después de la lectura.
 */
export function firmarReglaDeCaja(venueId: string, regla: ReglaDeCaja, emitidaEn: Date): string {
  const secret = process.env.ACCESS_TOKEN_SECRET
  if (!secret) throw new Error('ACCESS_TOKEN_SECRET environment variable is not set')
  const { type, esquema } = formaDeLaRegla(regla)
  return jwt.sign({ ...esquema.parse(regla), venueId, type, iat: Math.floor(emitidaEn.getTime() / 1000) }, secret, {
    algorithm: 'HS256',
    issuer: 'avoqado-api',
    audience: AUDIENCIA_DE_LA_REGLA,
  })
}

/** La regla que entregó el SERVIDOR y cuándo, o `null` si la firma no es nuestra, no es de ESTE negocio o trae algo raro. Nunca lanza. */
export function leerFirmaDeReglaDeCaja(firma: unknown, venueId: string): (ReglaDeCaja & { emitidaEn: Date }) | null {
  if (typeof firma !== 'string') return null
  try {
    // hz:1122f93f:D4: también la firmada con la llave anterior: la guardó la cola sin red antes del cambio.
    const de = verificarJwtFirmadoAntes(firma, { algorithms: ['HS256'], issuer: 'avoqado-api', audience: AUDIENCIA_DE_LA_REGLA })
    const { type, esquema } = formaDeLaRegla(de)
    const regla = esquema.safeParse(de)
    const emitidaEn = new Date(typeof de.iat === 'number' ? de.iat * 1000 : NaN)
    const vale = de.type === type && de.venueId === venueId && regla.success && !Number.isNaN(emitidaEn.getTime())
    return vale ? { ...regla.data, emitidaEn } : null
  } catch {
    return null
  }
}

const AUDIENCIA_DEL_RELEVO = 'avoqado-relevo-pos'

/**
 * hz:45c542ef:D4 — la credencial con que una caja abre, al volver la red, la sesión de alguien que entró ahí con su PIN sin internet. La caja
 * la recibe cada vez que el SERVIDOR comprueba ese PIN y la guarda en lugar del PIN. No es una sesión (`type` y audiencia propios): sólo la
 * canjea `switch-user`, encima de una sesión viva de ESE aparato, y deja de valer si le cambian el PIN o la dan de baja.
 */
export function firmarCredencialDeRelevo(de: { staffId: string; venueId: string; deviceUid: string; pinVersion: string }): string {
  const secret = process.env.ACCESS_TOKEN_SECRET
  if (!secret) throw new Error('ACCESS_TOKEN_SECRET environment variable is not set')
  return jwt.sign(
    { sub: de.staffId, venueId: de.venueId, deviceUid: de.deviceUid, pinVersion: de.pinVersion, type: 'relevo-pos' },
    secret,
    { algorithm: 'HS256', issuer: 'avoqado-api', audience: AUDIENCIA_DEL_RELEVO, expiresIn: VIGENCIA_DEL_AUTOR_TPV },
  )
}

type DondeSeUsa = { venueId: string; deviceUid: string }
const deRelevo = (en: DondeSeUsa, verificar: (opciones: jwt.VerifyOptions & { complete?: false }) => jwt.JwtPayload) => {
  try {
    const de = verificar({ algorithms: ['HS256'], issuer: 'avoqado-api', audience: AUDIENCIA_DEL_RELEVO })
    const vale = de.type === 'relevo-pos' && de.venueId === en.venueId && de.deviceUid === en.deviceUid
    return vale && de.sub && typeof de.pinVersion === 'string' ? { staffId: de.sub, pinVersion: de.pinVersion } : null
  } catch {
    return null
  }
}

/**
 * Para ABRIR una sesión: de quién es, o `null` si no vale para ESTE negocio y ESTE aparato. Si la persona sigue pudiendo entrar lo dice la
 * base, no esto. 🔴 hz:1122f93f:D4: sólo con la llave vigente: con una retirada no entra nadie.
 */
export function leerCredencialDeRelevo(credencial: string, en: DondeSeUsa): { staffId: string; pinVersion: string } | null {
  const secret = process.env.ACCESS_TOKEN_SECRET
  return secret ? deRelevo(en, opciones => jwt.verify(credencial, secret, opciones) as jwt.JwtPayload) : null
}

/**
 * La misma credencial como FIRMA de lo que esa persona hizo en la caja sin internet: sólo dice de quién es, no abre nada. También la firmada
 * con la llave anterior, como `leerFirmaDeAutorTpv`: la caja la guardó antes del cambio.
 */
export function autorDeLaCredencialDeRelevo(firma: string, en: DondeSeUsa): string | null {
  return deRelevo(en, opciones => verificarJwtFirmadoAntes(firma, opciones))?.staffId ?? null
}

/**
 * Verify and decode a JWT token
 * @param token JWT token string
 * @returns Decoded JWT payload or null if invalid
 */
export function verifyToken(token: string): AvoqadoJwtPayload | null {
  try {
    const secret = process.env.ACCESS_TOKEN_SECRET
    if (!secret) {
      throw new Error('ACCESS_TOKEN_SECRET environment variable is not set')
    }

    const decoded = jwt.verify(token, secret, {
      algorithms: ['HS256'],
      issuer: 'avoqado-api',
      audience: 'avoqado-clients',
    }) as AvoqadoJwtPayload

    return decoded
  } catch (error) {
    logger.error('Error verifying JWT token', { error: error instanceof Error ? error.message : 'Unknown error' })
    return null
  }
}

// V. Salida Esperada: 3. Ejemplo de uso
/*
// Este es un ejemplo conceptual y necesitaría un contexto de servidor (ej. Express, Fastify)

// Supongamos que tienes una función handler para tu endpoint
async function handleGetTotalSales(request: any, response: any) {
  // Lista de roles permitidos para este endpoint específico
  const allowedRolesForTotalSales: StaffRole[] = [
    StaffRole.OWNER,
    StaffRole.ADMIN,
    StaffRole.MANAGER,
  ];

  // Proteger la ruta
  const securityCheck = protectRoute(request.headers, allowedRolesForTotalSales);

  if (securityCheck.error) {
    // Si hay un error de autenticación o autorización, enviar la respuesta HTTP correspondiente
    response.status(securityCheck.statusCode).json(securityCheck.body);
    return;
  }

  // Si la seguridad pasa, securityCheck.authContext contiene la información del usuario
  const { userId, orgId, venueId, role } = securityCheck.authContext;

  console.log(`Usuario ${userId} (Rol: ${role}) en Venue ${venueId} (Org: ${orgId}) accedió a ventas totales.`);

  // Aquí iría la lógica de negocio principal para obtener las ventas totales,
  // utilizando orgId y venueId para filtrar los datos correctamente.
  // Por ejemplo:
  // const totalSales = await getTotalSalesForVenue(orgId, venueId);
  // response.status(200).json({ totalSales });

  response.status(200).json({ message: 'Acceso concedido a ventas totales', authContext: securityCheck.authContext });
}

// Ejemplo de cómo se podría configurar en un router de Express (simplificado):
// import express from 'express';
// const app = express();
// app.get('/api/venues/:venueId/total-sales', (req, res) => {
//   // Aquí `req.headers` sería el objeto HttpRequestHeaders
//   // `req.params.venueId` podría usarse para verificar que el venueId del JWT coincide,
//   // aunque la lógica actual ya confía en el venueId del JWT.
//   handleGetTotalSales(req, res);
// });

// Para probar la generación de un token (necesitarías `jsonwebtoken` y una `ACCESS_TOKEN_SECRET`):
// import jwt from 'jsonwebtoken';
// const generateTestToken = (payload: Partial<AvoqadoJwtPayload>) => {
//   const defaultPayload: AvoqadoJwtPayload = {
//     sub: 'staff_test_id',
//     orgId: 'org_test_id',
//     venueId: 'venue_test_id',
//     role: StaffRole.MANAGER,
//     iat: Math.floor(Date.now() / 1000),
//     exp: Math.floor(Date.now() / 1000) + (60 * 60), // Expira en 1 hora
//     ...payload,
//   };
//   return jwt.sign(defaultPayload, process.env.ACCESS_TOKEN_SECRET || 'tu_ACCESS_TOKEN_SECRET_para_pruebas');
// };

// const testTokenAdmin = generateTestToken({ role: StaffRole.ADMIN });
// console.log('Test Token Admin:', testTokenAdmin);

// const testTokenWaiter = generateTestToken({ role: StaffRole.WAITER });
// console.log('Test Token Waiter:', testTokenWaiter);

// // Simulación de una solicitud con el token de Admin
// const mockRequestAdmin = {
//   headers: {
//     authorization: `Bearer ${testTokenAdmin}`,
//   },
// };

// // Simulación de una solicitud con el token de Waiter
// const mockRequestWaiter = {
//   headers: {
//     authorization: `Bearer ${testTokenWaiter}`,
//   },
// };

// // Simulación de una solicitud sin token
// const mockRequestNoToken = {
//   headers: {},
// };

// const allowedRolesForSales: StaffRole[] = [StaffRole.OWNER, StaffRole.ADMIN, StaffRole.MANAGER];

// console.log('\n--- Probando Admin (debería pasar) ---');
// const resultAdmin = protectRoute(mockRequestAdmin.headers, allowedRolesForSales);
// console.log(JSON.stringify(resultAdmin, null, 2));

// console.log('\n--- Probando Waiter (debería fallar autorización) ---');
// const resultWaiter = protectRoute(mockRequestWaiter.headers, allowedRolesForSales);
// console.log(JSON.stringify(resultWaiter, null, 2));

// console.log('\n--- Probando Sin Token (debería fallar autenticación) ---');
// const resultNoToken = protectRoute(mockRequestNoToken.headers, allowedRolesForSales);
// console.log(JSON.stringify(resultNoToken, null, 2));

// console.log('\n--- Probando Token Expirado (necesitaría un token realmente expirado) ---');
// const expiredToken = jwt.sign(
//   { sub: 'test', orgId: 'test', venueId: 'test', role: StaffRole.ADMIN, exp: Math.floor(Date.now() / 1000) - 3600 }, 
//   process.env.ACCESS_TOKEN_SECRET || 'tu_ACCESS_TOKEN_SECRET_para_pruebas'
// );
// const mockRequestExpiredToken = { headers: { authorization: `Bearer ${expiredToken}` } };
// const resultExpired = protectRoute(mockRequestExpiredToken.headers, allowedRolesForSales);
// console.log(JSON.stringify(resultExpired, null, 2));

*/
