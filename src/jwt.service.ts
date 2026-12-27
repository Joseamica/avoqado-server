import jwt, { Secret, SignOptions } from 'jsonwebtoken'
import { esTokenDeLaApi } from './utils/tokenDeLaApi'
import { StaffRole } from '@prisma/client'
import crypto from 'crypto'
import dotenv from 'dotenv'
import { ImpersonationActClaim } from './types/impersonation'

dotenv.config()

// --- Environment Variable Checks ---
const ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET
const REFRESH_TOKEN_SECRET = process.env.REFRESH_TOKEN_SECRET

if (!ACCESS_TOKEN_SECRET) {
  throw new Error('Error crítico de configuración: ACCESS_TOKEN_SECRETno está definido.')
}
if (!REFRESH_TOKEN_SECRET) {
  throw new Error('Error crítico de configuración: REFRESH_TOKEN_SECRET no está definido.')
}

// --- Token Payload Interfaces ---

/**
 * Payload para el token de acceso.
 */
export interface AccessTokenPayload extends jwt.JwtPayload {
  sub: string // Staff.id (= impersonated user id in user-mode impersonation, actor otherwise)
  orgId: string // Organization ID (derived from venue or StaffOrganization)
  venueId: string // Venue actual de operación
  role: StaffRole // Effective role (= impersonated role when impersonating)
  jti: string // SECURITY: JWT ID for token blacklisting/revocation
  /**
   * OAuth 2.0 Token Exchange (RFC 8693) `act` claim.
   * Present only during impersonation sessions — identifies the real actor.
   * When present, the session is an impersonation session and must be treated as read-only.
   */
  act?: ImpersonationActClaim
  /** Session.id. Ausente en tokens legacy emitidos antes del rollout. */
  sid?: string
  /** Versión del formato de token. 1 = con sid. Ausente = legacy. */
  v?: number
  /**
   * Emisión en MILISEGUNDOS. El `iat` va en segundos redondeados hacia abajo, y una sesión emitida en el mismo segundo
   * de un cambio de contraseña parecía «anterior» al corte: la conexión de un clic del MCP la rechazaba (26-sep).
   * `emisionDelToken` la prefiere al `iat`. Ausente en tokens emitidos antes de este cambio.
   */
  emitidoMs?: number
  /**
   * `'POS'` sólo en los tokens que emite el POS móvil (`opts.pos`). Va firmado: nadie lo pone sin el secreto. Lo lee el
   * observador de aparatos del IVA por producto (spec planes 6-7, §5.5). Ausente en el dashboard y en tokens viejos.
   */
  origen?: 'POS'
}

/**
 * Payload para el token de refresco.
 */
export interface RefreshTokenPayload extends jwt.JwtPayload {
  sub: string // Staff.id
  orgId?: string // Organization ID (from StaffOrganization)
  venueId?: string // Venue en el que estaba la sesión. Opcional: los tokens
  // emitidos antes de este campo no lo traen y caen al primer venue del staff.
  tokenId: string // ID único para el token de refresco
  /** Session.id. Ausente en tokens legacy emitidos antes del rollout. */
  sid?: string
  /** Versión del formato de token. 1 = con sid. Ausente = legacy. */
  v?: number
}

// --- Token Generation Functions ---

/**
 * Genera un token de acceso.
 * @param staffId - ID del Staff (Staff.id)
 * @param organizationId - ID de la Organización (from venue or StaffOrganization)
 * @param venueId - ID del Venue para la sesión actual
 * @param role - Rol del Staff en el Venue actual
 * @param rememberMe - Si true, extiende la duración del token a 30 días. Un `opts.pos`
 *   verdadero lo ignora: el POS nunca emite un access de larga duración.
 * @param opts - `sid` (Session.id) agrega el claim de sesión revocable; `pos: true`
 *   acorta el access a 600 s (10 min) SIN IMPORTAR `rememberMe` — Task 12: sin DPoP, un
 *   access token copiado sirve desde cualquier aparato mientras viva, así que el POS
 *   nunca emite uno de larga duración. `pos` le gana a `rememberMe` a propósito.
 *   Opcional: un llamador que no lo pasa sigue emitiendo un token legacy sin `sid`/`v`,
 *   con la duración de siempre.
 * @returns El token de acceso firmado.
 */
export function generateAccessToken(
  staffId: string,
  organizationId: string,
  venueId: string,
  role: StaffRole,
  rememberMe?: boolean,
  opts?: { sid?: string; pos?: boolean },
): string {
  const payload: Omit<AccessTokenPayload, 'iat' | 'exp' | 'aud' | 'iss'> = {
    sub: staffId,
    orgId: organizationId,
    venueId: venueId,
    role: role,
    // SECURITY: JTI (JWT ID) enables token blacklisting for:
    // - Logout from specific device
    // - Session invalidation on password change
    // - Revoking compromised tokens
    jti: crypto.randomUUID(),
    emitidoMs: Date.now(),
    ...(opts?.sid ? { sid: opts.sid, v: 1 } : {}),
    ...(opts?.pos ? { origen: 'POS' as const } : {}),
  }
  // Explicitly type the secret and options
  const secret: Secret = ACCESS_TOKEN_SECRET!
  // Task 12: POS gana sobre rememberMe (no existe un "recuérdame" de 30 días en el POS) y
  // sobre la duración normal — 600s es la mitigación a que este servidor no usa DPoP.
  const expiresIn = opts?.pos ? 600 : rememberMe ? 2592000 : 86400
  const options: SignOptions = {
    // rememberMe: 30 days (2592000 seconds), normal: 24 hours (86400 seconds), POS: 10 min (600 seconds)
    expiresIn,
    algorithm: 'HS256', // SECURITY: Explicitly specify algorithm
  }
  return jwt.sign(payload, secret, options)
}

/**
 * Generates an access token for an impersonation session.
 *
 * The returned JWT follows the RFC 8693 `act` claim pattern:
 * - `sub` is the impersonated user's staffId (or the actor in role-only mode).
 * - `role` is the impersonated (effective) role.
 * - `act` carries the real actor's identity and session metadata.
 *
 * The token's own JWT `exp` is set to `act.expiresAt` so that expiration
 * is enforced at the JWT layer as well as by the impersonation guard middleware.
 *
 * @param subStaffId - The `sub` to embed (target userId for 'user' mode, superadmin's id for 'role' mode).
 * @param organizationId - Organization ID (unchanged from the original session).
 * @param venueId - Venue ID (impersonation is always venue-scoped).
 * @param effectiveRole - The role the token grants (target role, never SUPERADMIN).
 * @param act - Actor claim with real identity + session metadata.
 * @param sid - The actor's own `Session.id`, kept through the impersonation (hz:4c6cc82a:D1).
 * @returns Signed JWT string.
 */
export function generateImpersonationAccessToken(
  subStaffId: string,
  organizationId: string,
  venueId: string,
  effectiveRole: StaffRole,
  act: ImpersonationActClaim,
  sid?: string,
): string {
  const nowSeconds = Math.floor(Date.now() / 1000)
  const expiresInSeconds = Math.max(0, act.expiresAt - nowSeconds)

  const payload: Omit<AccessTokenPayload, 'iat' | 'exp' | 'aud' | 'iss'> = {
    sub: subStaffId,
    orgId: organizationId,
    venueId: venueId,
    role: effectiveRole,
    jti: crypto.randomUUID(),
    act,
    ...(sid ? { sid, v: 1 } : {}),
  }

  const secret: Secret = ACCESS_TOKEN_SECRET!
  const options: SignOptions = {
    expiresIn: expiresInSeconds,
    algorithm: 'HS256',
  }
  return jwt.sign(payload, secret, options)
}

/**
 * Genera un token de refresco.
 * @param staffId - ID del Staff (Staff.id)
 * @param organizationId - (Opcional) ID de la Organización
 * @param rememberMe - Si true, extiende la duración del token a 90 días
 * @param opts - `sid` (Session.id) agrega el claim de sesión revocable. Opcional:
 *   un llamador que no lo pasa sigue emitiendo un token legacy sin `sid`/`v`.
 * @returns El token de refresco firmado.
 */
export function generateRefreshToken(
  staffId: string,
  organizationId?: string,
  rememberMe?: boolean,
  venueId?: string,
  opts?: { sid?: string },
): string {
  const payload: Omit<RefreshTokenPayload, 'iat' | 'exp' | 'aud' | 'iss'> = {
    sub: staffId,
    tokenId: crypto.randomBytes(16).toString('hex'), // Genera un ID único para el token
  }
  if (organizationId) {
    payload.orgId = organizationId
  }
  // El venue viaja en el refresh para que renovar la sesión no la mude de local.
  if (venueId) {
    payload.venueId = venueId
  }
  if (opts?.sid) {
    payload.sid = opts.sid
    payload.v = 1
  }
  // Explicitly type the secret and options
  const secret: Secret = REFRESH_TOKEN_SECRET!
  const options: SignOptions = {
    // rememberMe: 90 days (7776000 seconds), normal: 7 days (604800 seconds)
    expiresIn: rememberMe ? 7776000 : 604800,
    algorithm: 'HS256', // SECURITY: Explicitly specify algorithm
  }
  return jwt.sign(payload, secret, options)
}

// --- Token Verification Functions ---

/**
 * Verifica un token de acceso.
 * @param token - El token de acceso a verificar.
 * @returns El payload del token si es válido.
 * @throws JsonWebTokenError si el token es inválido o ha expirado.
 */
export function verifyAccessToken(token: string): AccessTokenPayload {
  // SECURITY: Explicitly specify algorithm to prevent algorithm substitution attacks
  const decoded = jwt.verify(token, ACCESS_TOKEN_SECRET!, {
    algorithms: ['HS256'],
  }) as AccessTokenPayload
  // Codex S2: la misma llave firma tokens que no son de acceso (MCP, selector de organización,
  // clientes, consumidores, refresh de la TPV). Ninguno autentica contra la API.
  if (!esTokenDeLaApi(decoded)) {
    throw new jwt.JsonWebTokenError('Token no válido para esta API')
  }
  // Validaciones adicionales del payload si es necesario
  if (!decoded.sub || !decoded.orgId || !decoded.venueId || !decoded.role) {
    throw new jwt.JsonWebTokenError('Payload del token de acceso incompleto.')
  }
  if (!Object.values(StaffRole).includes(decoded.role as StaffRole)) {
    throw new jwt.JsonWebTokenError('Rol en token de acceso no es un StaffRole válido.')
  }

  // Validate `act` claim structure when present (impersonation session)
  if (decoded.act) {
    const a = decoded.act
    if (!a.sub || !a.role || !a.mode || typeof a.expiresAt !== 'number' || typeof a.extensionsUsed !== 'number') {
      throw new jwt.JsonWebTokenError('Payload del token de impersonación incompleto.')
    }
    if (!Object.values(StaffRole).includes(a.role as StaffRole)) {
      throw new jwt.JsonWebTokenError('Rol de actor en token de impersonación inválido.')
    }
    if (a.mode !== 'user' && a.mode !== 'role') {
      throw new jwt.JsonWebTokenError('Modo de impersonación inválido.')
    }
  }

  return decoded
}

/**
 * Verifica un token de refresco.
 * @param token - El token de refresco a verificar.
 * @returns El payload del token si es válido.
 * @throws JsonWebTokenError si el token es inválido o ha expirado.
 */
export function verifyRefreshToken(token: string): RefreshTokenPayload {
  // SECURITY: Explicitly specify algorithm to prevent algorithm substitution attacks
  const decoded = jwt.verify(token, REFRESH_TOKEN_SECRET!, {
    algorithms: ['HS256'],
  }) as RefreshTokenPayload
  // Validaciones adicionales del payload si es necesario
  if (!decoded.sub || !decoded.tokenId) {
    throw new jwt.JsonWebTokenError('Payload del token de refresco incompleto.')
  }
  return decoded
}

/**
 * Ejemplo de cómo se podrían usar estas funciones (comentado para evitar ejecución directa)
 *
 * async function exampleUsage() {
 *   const staffId = 'staff_123';
 *   const orgId = 'org_abc';
 *   const venueId = 'venue_xyz';
 *   const role = StaffRole.ADMIN;
 *
 *   // Generar tokens
 *   const accessToken = generateAccessToken(staffId, orgId, venueId, role);
 *   const refreshToken = generateRefreshToken(staffId, orgId);
 *   console.log('Access Token:', accessToken);
 *   console.log('Refresh Token:', refreshToken);
 *
 *   // Simular espera y verificación
 *   setTimeout(() => {
 *     try {
 *       const decodedAccess = verifyAccessToken(accessToken);
 *       console.log('Decoded Access Token:', decodedAccess);
 *     } catch (err: any) {
 *       console.error('Error verificando Access Token:', err.message);
 *     }
 *
 *     try {
 *       const decodedRefresh = verifyRefreshToken(refreshToken);
 *       console.log('Decoded Refresh Token:', decodedRefresh);
 *     } catch (err: any) {
 *       console.error('Error verificando Refresh Token:', err.message);
 *     }
 *   }, 1000);
 *
 *   // Simular un token expirado (requiere ajustar la expiración a algo muy corto para prueba)
 *   // const expiredToken = jwt.sign({ sub: 'test' }, ACCESS_TOKEN_SECRET!, { expiresIn: '1s' });
 *   // setTimeout(() => {
 *   //   try {
 *   //     verifyAccessToken(expiredToken);
 *   //   } catch (err: any) {
 *   //     console.error('Error esperado por token expirado:', err.message); // Debería ser 'jwt expired'
 *   //   }
 *   // }, 2000);
 * }
 *
 * // exampleUsage();
 */

// --- Customer Token Functions ---

export interface CustomerTokenPayload extends jwt.JwtPayload {
  sub: string // Customer.id
  venueId: string
  type: 'customer' // Distinguishes from staff tokens
}

export interface ContactoProbado {
  tipo: 'PHONE' | 'EMAIL'
  valor: string
  metodo: 'WHATSAPP' | 'EMAIL_CODE' | 'GOOGLE'
  probadoEn: number
}

/** S13 (R7'): el aviso de otra ficha que S7 detectó al entrar, con el contacto ya tapado. Nunca el contacto en claro. */
export interface OtraFichaDeSesion {
  contacto: 'PHONE' | 'EMAIL'
  enmascarado: string
}

export interface CustomerSessionPayload extends jwt.JwtPayload {
  sub: string
  venueId: string
  type: 'customer_session'
  v: number
  contactos: ContactoProbado[]
  /** S13 (R7'): opcional y aditivo; los tokens anteriores no lo traen (y no muestran el aviso). */
  otraFicha?: OtraFichaDeSesion
}

/** El largo máximo del enmascarado que viaja en la sesión: un correo con dominio largo se recorta con «…» al emitir. */
const LARGO_DEL_AVISO = 120
const recortarAviso = (texto: string) => (texto.length <= LARGO_DEL_AVISO ? texto : `${texto.slice(0, LARGO_DEL_AVISO - 1)}…`)

/** Una visita renueva desde ahora; nunca arrastra el iat/exp de la sesión anterior. */
export function generateCustomerSession(p: Omit<CustomerSessionPayload, 'type' | 'iat' | 'exp'>): string {
  const aviso = avisoValido(
    p.otraFicha ? { contacto: p.otraFicha.contacto, enmascarado: recortarAviso(p.otraFicha.enmascarado) } : undefined,
  )
  return jwt.sign(
    { sub: p.sub, venueId: p.venueId, type: 'customer_session', v: p.v, contactos: p.contactos, ...(aviso ? { otraFicha: aviso } : {}) },
    ACCESS_TOKEN_SECRET!,
    { expiresIn: 2592000, algorithm: 'HS256' },
  )
}

/**
 * codex-s13-r3 #1: el aviso de otra ficha nunca invalida una sesión. Con la forma correcta se devuelve; con cualquier otra (o más largo
 * de lo que se emite), se ignora y la sesión sigue sin aviso. La firma la juzga `jwt.verify`, no esto.
 */
function avisoValido(o: unknown): OtraFichaDeSesion | undefined {
  const a = o as Partial<OtraFichaDeSesion> | null | undefined
  return a &&
    typeof a === 'object' &&
    (a.contacto === 'PHONE' || a.contacto === 'EMAIL') &&
    typeof a.enmascarado === 'string' &&
    a.enmascarado.length > 0 &&
    a.enmascarado.length <= LARGO_DEL_AVISO
    ? { contacto: a.contacto, enmascarado: a.enmascarado }
    : undefined
}

export function verifyCustomerSession(token: string): CustomerSessionPayload {
  const decoded = jwt.verify(token, ACCESS_TOKEN_SECRET!, { algorithms: ['HS256'] })
  if (
    typeof decoded === 'string' ||
    typeof decoded.sub !== 'string' ||
    !decoded.sub.trim() ||
    typeof decoded.venueId !== 'string' ||
    !decoded.venueId.trim() ||
    decoded.type !== 'customer_session' ||
    !Number.isSafeInteger(decoded.v) ||
    decoded.v < 0 ||
    !Number.isFinite(decoded.iat) ||
    !Number.isFinite(decoded.exp) ||
    decoded.exp! <= decoded.iat! ||
    !Array.isArray(decoded.contactos) ||
    !decoded.contactos.every(
      contacto =>
        contacto &&
        (contacto.tipo === 'PHONE' || contacto.tipo === 'EMAIL') &&
        typeof contacto.valor === 'string' &&
        contacto.valor.trim().length > 0 &&
        ['WHATSAPP', 'EMAIL_CODE', 'GOOGLE'].includes(contacto.metodo) &&
        Number.isFinite(contacto.probadoEn) &&
        contacto.probadoEn >= 0,
    )
  ) {
    throw new jwt.JsonWebTokenError('Sesión de cliente inválida.')
  }
  const aviso = avisoValido(decoded.otraFicha)
  const { otraFicha: _ignorado, ...sesion } = decoded
  return (aviso ? { ...sesion, otraFicha: aviso } : sesion) as CustomerSessionPayload
}

export interface ConsumerTokenPayload extends jwt.JwtPayload {
  sub: string // Consumer.id
  type: 'consumer'
}

/**
 * Genera un token de acceso para clientes (portal público).
 * Expiración: 30 días.
 */
export function generateCustomerToken(customerId: string, venueId: string): string {
  const payload: Omit<CustomerTokenPayload, 'iat' | 'exp'> = {
    sub: customerId,
    venueId,
    type: 'customer',
  }
  return jwt.sign(payload, ACCESS_TOKEN_SECRET!, {
    expiresIn: 2592000, // 30 days
    algorithm: 'HS256',
  })
}

/**
 * Verifica un token de cliente.
 */
export function verifyCustomerToken(token: string): CustomerTokenPayload {
  const decoded = jwt.verify(token, ACCESS_TOKEN_SECRET!, {
    algorithms: ['HS256'],
  }) as CustomerTokenPayload
  if (!decoded.sub || !decoded.venueId || decoded.type !== 'customer') {
    throw new jwt.JsonWebTokenError('Token de cliente inválido.')
  }
  return decoded
}

/**
 * H1 (pedidos en línea, ronda 2): el token de PEDIDOS es otro tipo. Lo emite sólo el OTP por WhatsApp con
 * `purpose: 'ORDERING'` y prueba el TELÉFONO (`verifiedPhone`, E.164). `verifyCustomerToken` lo rechaza por su `type`: no sirve
 * para reservar, apartar ni para el portal del cliente, así que verificar para pedir no se salta la aprobación de reservas.
 */
export interface OrderingCustomerTokenPayload extends jwt.JwtPayload {
  sub: string // Customer.id
  venueId: string
  type: 'customer_ordering'
  verifiedPhone: string
}

/** Token de pedidos (tienda en línea). Expiración: 30 días, igual que el token de cliente. */
export function generateOrderingCustomerToken(customerId: string, venueId: string, verifiedPhone: string): string {
  const payload: Omit<OrderingCustomerTokenPayload, 'iat' | 'exp'> = {
    sub: customerId,
    venueId,
    type: 'customer_ordering',
    verifiedPhone,
  }
  return jwt.sign(payload, ACCESS_TOKEN_SECRET!, {
    expiresIn: 2592000, // 30 days
    algorithm: 'HS256',
  })
}

/** Verifica un token de pedidos: SÓLO `type: 'customer_ordering'` con teléfono verificado. */
export function verifyOrderingCustomerToken(token: string): OrderingCustomerTokenPayload {
  const decoded = jwt.verify(token, ACCESS_TOKEN_SECRET!, {
    algorithms: ['HS256'],
  }) as OrderingCustomerTokenPayload
  if (
    !decoded.sub ||
    !decoded.venueId ||
    decoded.type !== 'customer_ordering' ||
    typeof decoded.verifiedPhone !== 'string' ||
    !decoded.verifiedPhone
  ) {
    throw new jwt.JsonWebTokenError('Token de pedidos inválido.')
  }
  return decoded
}

/**
 * De qué clienta es una cabecera `Authorization` con nuestra firma (la sesión o el token de pedidos, los dos que acepta
 * `authenticateOrderingCustomerOptional`), o `null`. Sólo sirve para CONTAR por persona en los topes por minuto (hz:a5bfc2b4:D1): no lee la
 * base, así que no dice si su ficha sigue activa. Quien autentica es el middleware. Nunca lanza.
 */
export function clientaFirmada(authorization: string | undefined): string | null {
  if (!authorization?.startsWith('Bearer ')) return null
  const token = authorization.slice(7).trim()
  for (const verificar of [verifyCustomerSession, verifyOrderingCustomerToken]) {
    try {
      return verificar(token).sub
    } catch {
      // No es de este tipo, o no vale: se prueba el otro.
    }
  }
  return null
}

/**
 * Genera un token para consumidores de la app publica de Avoqado.
 * Expiracion: 30 dias. El refresh se puede agregar cuando haya sesiones multi-device.
 */
export function generateConsumerToken(consumerId: string): string {
  const payload: Omit<ConsumerTokenPayload, 'iat' | 'exp'> = {
    sub: consumerId,
    type: 'consumer',
  }
  return jwt.sign(payload, ACCESS_TOKEN_SECRET!, {
    expiresIn: 2592000,
    algorithm: 'HS256',
  })
}

export function verifyConsumerToken(token: string): ConsumerTokenPayload {
  const decoded = jwt.verify(token, ACCESS_TOKEN_SECRET!, {
    algorithms: ['HS256'],
  }) as ConsumerTokenPayload
  if (!decoded.sub || decoded.type !== 'consumer') {
    throw new jwt.JsonWebTokenError('Token de consumidor inválido.')
  }
  return decoded
}
