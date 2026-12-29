/**
 * PIN Login Rate Limiting Middleware
 *
 * Prevents brute force attacks on PIN-based authentication.
 * Follows security best practices from Stripe, Square, and Toast POS systems.
 *
 * RATE LIMITS:
 * - Per IP: 5 login attempts per 15 minutes
 * - Per Venue: 10 login attempts per 15 minutes
 *
 * SECURITY FEATURES:
 * - Prevents brute force PIN enumeration (4-10 digit PINs = 10k-10B combinations)
 * - Protects individual venues from targeted attacks
 * - Fail-fast with 429 status (no waiting, immediate rejection)
 * - Audit logging for security monitoring
 *
 * WHY STRICT LIMITS:
 * - 4-digit PINs can be brute-forced in ~2 hours without rate limiting
 * - 6-digit PINs can be brute-forced in ~8 hours without rate limiting
 * - 5 attempts per 15 min = ~480 attempts per day (insufficient for brute force)
 *
 * @module PinLoginRateLimitMiddleware
 */

import { createHash } from 'crypto'
import rateLimit, { Options, RateLimitInfo, RateLimitRequestHandler } from 'express-rate-limit'
import { NextFunction, Request, RequestHandler, Response } from 'express'
import logger from '@/config/logger'
import { getRealUserId } from '@/security'
import { AlmacenPorVentana } from './almacenPorVentana'

/**
 * Rate limit configuration (environment-aware)
 *
 * PRODUCTION: Strict limits for security (prevent brute force attacks)
 * DEVELOPMENT: Permissive limits for rapid testing without frustration
 *
 * Why different limits?
 * - Production: 10 attempts = ~40 PIN guesses max (secure against brute force)
 * - Development: 100 attempts = unlimited realistic testing (no blocking during dev)
 */
const isProd = process.env.NODE_ENV === 'production'

const RATE_LIMIT_CONFIG = {
  IP: {
    windowMs: isProd ? 15 * 60 * 1000 : 1 * 60 * 1000, // PROD: 15 min | DEV: 1 min
    max: isProd ? 10 : 100, // PROD: 10 attempts | DEV: 100 attempts
  },
  VENUE: {
    windowMs: isProd ? 15 * 60 * 1000 : 1 * 60 * 1000, // PROD: 15 min | DEV: 1 min
    max: isProd ? 20 : 200, // PROD: 20 attempts | DEV: 200 attempts
  },
  // Autorizaciones de gerente por negocio, salgan como salgan (`overrideVolumenRateLimiter`).
  VOLUMEN: {
    windowMs: isProd ? 15 * 60 * 1000 : 1 * 60 * 1000, // PROD: 15 min | DEV: 1 min
    max: isProd ? 120 : 1200, // PROD: 120 | DEV: 1200
  },
}

/**
 * 🔴 Tarjeta `hz:nube0000:na526456` (17-nov-2026): el login por PIN (checador y TPV) sólo gasta su tope con lo que FALLA.
 *
 * Antes contaba también las peticiones que salían bien. Los cinco caminos del checador (`mobile.routes.ts`) y el login por PIN de la
 * TPV (`tpv.routes.ts`) comparten estas dos cubetas, y la «IP» que ve el servidor es el borde de Cloudflare (`src/utils/clientIp.ts`).
 * En un cambio de turno, identify + clock-in de cinco empleados agotaban los 10 de la IP y el sexto recibía 429 con su PIN correcto.
 *
 * Cómo cuenta ahora: express-rate-limit suma al ENTRAR, como siempre; al terminar, `devolverSiSalioBien` resta la petición que
 * contestó < 400, y SÓLO si su ventana sigue siendo la misma. No se usa `skipSuccessfulRequests` de la librería (resta por llave sin
 * mirar la ventana: Codex r1 #3 y r2 #1) ni su `MemoryStore` (reescribe el mismo `Date` al reiniciar, y una petición podía «ver» la
 * ventana de otra: Codex r3 #1): el almacén es `AlmacenPorVentana`, copia fiel del `MemoryStore` (cuenta igual frente a cualquier brinco del
 * reloj) salvo que cada ventana es un registro nuevo y cada intento lleva su ficha. Por eso:
 * - un PIN equivocado (checador 401, TPV 404 «Pin Incorrecto») gasta igual que hoy: 10 por IP y 20 por negocio cada 15 min;
 * - un error con el PIN correcto (400 «ya tienes entrada») también gasta, como hoy;
 * - una petición cortada antes de contestar no se resta (cuenta);
 * - lo que sigue en vuelo cuenta mientras dura: 11 peticiones simultáneas de la misma IP todavía pueden dar un 429.
 *
 * Lo que NO cambia: la llave (`req.ip`), los topes, los mensajes. Cambiar la llave a la IP real del visitante dejaría a dos IPs del
 * mismo borde con 10 cada una contra la misma sucursal (Codex r1 #1): es otra decisión, aparte. El código MAESTRO de la TPV ya no usa
 * estas cubetas: tiene las suyas y cuenta TODO, como antes (`pinMasterRateLimiter`, Codex r2 #2).
 * Promesa: `docs/audit/2026-11-17-nube-servidor-cliente/checador-pin/promesa.md` del workspace.
 */
const llavePorIp = (req: Request) => `pin-login:ip:${req.ip || req.socket.remoteAddress || 'unknown'}`
const llavePorNegocio = (req: Request) => `pin-login:venue:${req.params.venueId || 'unknown'}`
const almacenPorIp = new AlmacenPorVentana()
const almacenPorNegocio = new AlmacenPorVentana()

/**
 * Resta la petición en la MISMA ventana en la que se contó, cuando le toca devolverse. La ficha es el `Date` propio que devolvió el almacén al
 * contarla (`resetTime`, atado a su registro); al terminar, `devolverEnVentana` resta sólo en ese registro, en el mismo tramo síncrono.
 * No hay promesa que pueda quedarse sin manejar (Codex r3 #3).
 *
 * Se devuelve cuando:
 *  - `tambienSiSalioBien` y la respuesta fue < 400 (el checador y el login de la TPV, desde na526456; la autorización de gerente,
 *    desde hz:1c2e2347:D7); o
 *  - el controlador marcó `res.locals.pinAcerto` (hz:45c542ef:D1, Codex plan-c-r3 #15): la huella de esa persona se rechazó, pero el PIN
 *    que llegó era el CORRECTO de ella. Un PIN ajeno o inventado no lo marca y gasta intento como hoy.
 */
function devolverEnSuVentana(
  almacen: AlmacenPorVentana,
  llave: (req: Request) => string,
  propiedad: string,
  seDevuelve: (req: Request, res: Response) => boolean,
): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const ventana = (req as unknown as Record<string, RateLimitInfo | undefined>)[propiedad]?.resetTime as Date | undefined
    if (ventana === undefined) return next() // el limitador se saltó (sin negocio en la ruta): no contó nada
    const clave = llave(req)
    res.once('finish', () => {
      if (seDevuelve(req, res) || res.locals?.pinAcerto === true) almacen.devolverEnVentana(clave, ventana)
    })
    next()
  }
}

/** Resta la petición que salió bien (y la del PIN correcto con la huella rechazada), en la MISMA ventana en la que se contó. */
const devolverSiSalioBien = (almacen: AlmacenPorVentana, llave: (req: Request) => string, propiedad: string) =>
  devolverEnSuVentana(almacen, llave, propiedad, (_req, res) => res.statusCode < 400)

/** Resta SÓLO la del PIN correcto con la huella rechazada: lo que sale bien SIGUE contando (cambiar de usuario). */
const devolverSiElPinAcerto = (almacen: AlmacenPorVentana, llave: (req: Request) => string, propiedad: string) =>
  devolverEnSuVentana(almacen, llave, propiedad, () => false)

/**
 * Per-IP rate limiter
 *
 * Limits PIN login attempts to 5 per 15 minutes per IP address.
 * This prevents brute force attacks from a single source.
 *
 * Example:
 * - Attacker tries 5 PINs → Blocked for 15 minutes
 * - Legitimate staff tries 3 wrong PINs, waits 15 min → Can try again
 */
export const ipRateLimiter: RateLimitRequestHandler = rateLimit({
  windowMs: RATE_LIMIT_CONFIG.IP.windowMs,
  max: RATE_LIMIT_CONFIG.IP.max,
  standardHeaders: true, // Return rate limit info in `RateLimit-*` headers
  legacyHeaders: false, // Disable deprecated `X-RateLimit-*` headers
  // Sólo gasta el tope lo que FALLA: `devolverSiSalioBien` resta lo correcto (ver arriba). Almacén y propiedad propios para eso.
  store: almacenPorIp,
  requestPropertyName: 'topePinPorIp',
  // Key generator: use IP address
  keyGenerator: llavePorIp,
  handler: (req: Request, res: Response) => {
    const ipAddress = req.ip || req.socket.remoteAddress || 'unknown'
    const venueId = req.params.venueId || 'unknown'

    logger.warn('🚨 PIN login rate limit exceeded (per IP)', {
      ipAddress,
      venueId,
      endpoint: req.path,
      userAgent: req.get('user-agent'),
    })

    res.status(429).json({
      error: 'RATE_LIMIT_EXCEEDED',
      code: 'RATE_LIMIT_EXCEEDED',
      message: 'Demasiados intentos de inicio de sesión. Por favor intenta de nuevo en 15 minutos.',
      retryAfter: 15 * 60, // seconds
    })
  },
})

/**
 * Per-Venue rate limiter
 *
 * Limits PIN login attempts to 10 per 15 minutes per venue.
 * This prevents targeted attacks on a specific venue while allowing
 * multiple legitimate staff members to attempt login.
 *
 * Example:
 * - 10 staff members try wrong PINs → Venue temporarily locked
 * - 5 staff members try correct PINs + 4 try wrong → Still allowed
 */
export const venueRateLimiter: RateLimitRequestHandler = rateLimit({
  windowMs: RATE_LIMIT_CONFIG.VENUE.windowMs,
  max: RATE_LIMIT_CONFIG.VENUE.max,
  standardHeaders: true, // Return rate limit info in `RateLimit-*` headers
  legacyHeaders: false, // Disable deprecated `X-RateLimit-*` headers
  store: almacenPorNegocio,
  requestPropertyName: 'topePinPorNegocio',
  // Key generator: use venueId from route params
  keyGenerator: llavePorNegocio,
  // Skip if no venueId (let validation handle it)
  skip: (req: Request) => !req.params.venueId,
  handler: (req: Request, res: Response) => {
    const venueId = req.params.venueId || 'unknown'
    const ipAddress = req.ip || req.socket.remoteAddress || 'unknown'

    logger.warn('🚨 PIN login rate limit exceeded (per venue)', {
      venueId,
      ipAddress,
      endpoint: req.path,
    })

    res.status(429).json({
      error: 'RATE_LIMIT_EXCEEDED',
      code: 'RATE_LIMIT_EXCEEDED',
      message: 'Esta sucursal ha tenido demasiados intentos de inicio de sesión. Por favor intenta de nuevo en 15 minutos.',
      retryAfter: 15 * 60, // seconds
    })
  },
})

/**
 * Combined rate limiter middleware
 *
 * Apply both IP and venue rate limiting.
 * Use this on the TPV PIN login endpoint.
 *
 * Order matters:
 * 1. IP rate limiter (stricter, 5 attempts) - blocks persistent attackers
 * 2. Venue rate limiter (looser, 10 attempts) - prevents venue-wide lockout
 *
 * @example
 * router.post(
 *   '/tpv/venues/:venueId/auth',
 *   pinLoginRateLimiter,
 *   authController.staffSignIn
 * )
 */
export const pinLoginRateLimiter: RequestHandler[] = [
  ipRateLimiter,
  venueRateLimiter,
  devolverSiSalioBien(almacenPorIp, llavePorIp, 'topePinPorIp'),
  devolverSiSalioBien(almacenPorNegocio, llavePorNegocio, 'topePinPorNegocio'),
]

/**
 * Código MAESTRO de la TPV (TOTP de 8 dígitos, acceso de SUPERADMIN a cualquier terminal) — CUBETA PROPIA que cuenta TODO.
 *
 * Hasta el 17-nov compartía las cubetas del login por PIN. Desde que esas devuelven lo que sale bien (na526456), las checadas correctas
 * del mismo borde ya no le gastarían cupo al maestro y quien lo prueba tendría más intentos (Codex r2 #2). Aquí conserva exactamente
 * lo de antes: 10 por IP y 20 por negocio cada 15 min (producción), contando aciertos y fallos, con los mismos mensajes.
 */
const masterIpRateLimiter: RateLimitRequestHandler = rateLimit({
  windowMs: RATE_LIMIT_CONFIG.IP.windowMs,
  max: RATE_LIMIT_CONFIG.IP.max,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: Request) => `pin-master:ip:${req.ip || req.socket.remoteAddress || 'unknown'}`,
  handler: (req: Request, res: Response) => {
    logger.warn('🚨 Rate limit del código maestro excedido (por IP)', {
      ipAddress: req.ip || req.socket.remoteAddress || 'unknown',
      venueId: req.params.venueId || 'unknown',
      endpoint: req.path,
    })
    res.status(429).json({
      error: 'RATE_LIMIT_EXCEEDED',
      code: 'RATE_LIMIT_EXCEEDED',
      message: 'Demasiados intentos de inicio de sesión. Por favor intenta de nuevo en 15 minutos.',
      retryAfter: 15 * 60,
    })
  },
})

const masterVenueRateLimiter: RateLimitRequestHandler = rateLimit({
  windowMs: RATE_LIMIT_CONFIG.VENUE.windowMs,
  max: RATE_LIMIT_CONFIG.VENUE.max,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: Request) => `pin-master:venue:${req.params.venueId || 'unknown'}`,
  skip: (req: Request) => !req.params.venueId,
  handler: (req: Request, res: Response) => {
    logger.warn('🚨 Rate limit del código maestro excedido (por venue)', {
      venueId: req.params.venueId || 'unknown',
      ipAddress: req.ip || req.socket.remoteAddress || 'unknown',
      endpoint: req.path,
    })
    res.status(429).json({
      error: 'RATE_LIMIT_EXCEEDED',
      code: 'RATE_LIMIT_EXCEEDED',
      message: 'Esta sucursal ha tenido demasiados intentos de inicio de sesión. Por favor intenta de nuevo en 15 minutos.',
      retryAfter: 15 * 60,
    })
  },
})

export const pinMasterRateLimiter = [masterIpRateLimiter, masterVenueRateLimiter]

/**
 * Autorización con PIN de gerente — CUBETA PROPIA.
 *
 * 🔴 Montar `pinLoginRateLimiter` aquí ponía las autorizaciones en el MISMO
 * contador que el login de TPV y los cinco endpoints del reloj checador: sus
 * llaves son fijas (`pin-login:ip:` / `pin-login:venue:`) y no distinguen la
 * ruta. Como todas las terminales de un local salen por una sola IP (NAT), un
 * cambio de turno con once checadas dejaba al negocio sin poder autorizar
 * durante quince minutos — y al revés, una tarde con varias autorizaciones
 * dejaba al personal sin poder checar entrada.
 *
 * Peor aún, el 429 mentía sobre la causa: hablaba de "intentos de inicio de
 * sesión" a alguien que nunca intentó entrar. Aquí el mensaje dice lo que pasó.
 *
 * Los topes son los mismos; lo que cambia es que el presupuesto ya no se comparte.
 *
 * 🔴 Estos dos topes (10 por IP y 20 por negocio cada 15 min en producción) son contra quien adivina: de las autorizaciones, sólo los
 * gasta la que FALLA (un PIN equivocado, uno que no alcanza el permiso…). La que sale bien (< 400), sea cual sea el permiso, y la del
 * PIN correcto con la huella rechazada (`res.locals.pinAcerto`) se devuelven en su ventana (hz:1c2e2347:D7). Cuántas caben, salgan
 * como salgan, lo dice aparte `overrideVolumenRateLimiter`.
 */
const llaveOverridePorIp = (req: Request) => `pin-override:ip:${req.ip || req.socket.remoteAddress || 'unknown'}`
const llaveOverridePorNegocio = (req: Request) => `pin-override:venue:${req.params.venueId || 'unknown'}`
const almacenOverridePorIp = new AlmacenPorVentana()
const almacenOverridePorNegocio = new AlmacenPorVentana()

const overrideIpRateLimiter: RateLimitRequestHandler = rateLimit({
  windowMs: RATE_LIMIT_CONFIG.IP.windowMs,
  max: RATE_LIMIT_CONFIG.IP.max,
  standardHeaders: true,
  legacyHeaders: false,
  // Almacén propio para poder devolver el intento en su ventana; cuenta igual.
  store: almacenOverridePorIp,
  requestPropertyName: 'topeOverridePorIp',
  keyGenerator: llaveOverridePorIp,
  handler: (req: Request, res: Response) => {
    logger.warn('🚨 Rate limit de autorización por PIN excedido (por IP)', {
      ipAddress: req.ip || req.socket.remoteAddress || 'unknown',
      venueId: req.params.venueId || 'unknown',
      endpoint: req.path,
      userAgent: req.get('user-agent'),
    })
    res.status(429).json({
      error: 'RATE_LIMIT_EXCEEDED',
      code: 'RATE_LIMIT_EXCEEDED',
      message: 'Demasiados intentos de autorización. Espera 15 minutos.',
      retryAfter: 15 * 60,
    })
  },
})

const overrideVenueRateLimiter: RateLimitRequestHandler = rateLimit({
  windowMs: RATE_LIMIT_CONFIG.VENUE.windowMs,
  max: RATE_LIMIT_CONFIG.VENUE.max,
  standardHeaders: true,
  legacyHeaders: false,
  store: almacenOverridePorNegocio,
  requestPropertyName: 'topeOverridePorNegocio',
  keyGenerator: llaveOverridePorNegocio,
  skip: (req: Request) => !req.params.venueId,
  handler: (req: Request, res: Response) => {
    logger.warn('🚨 Rate limit de autorización por PIN excedido (por venue)', {
      venueId: req.params.venueId || 'unknown',
      ipAddress: req.ip || req.socket.remoteAddress || 'unknown',
      endpoint: req.path,
    })
    res.status(429).json({
      error: 'RATE_LIMIT_EXCEEDED',
      code: 'RATE_LIMIT_EXCEEDED',
      message: 'Demasiados intentos de autorización. Espera 15 minutos.',
      retryAfter: 15 * 60,
    })
  },
})

/** Los dos limitadores, sin la devolución: los comparte `noInstrumentPinRateLimiter` (misma cubeta física, mismas instancias). */
const overrideLimiters = [overrideIpRateLimiter, overrideVenueRateLimiter]

/**
 * Tope de VOLUMEN de autorizaciones por negocio: 120 cada 15 min en producción (hz:1c2e2347:D7). Cuenta TODAS, salgan como salgan,
 * y nunca devuelve: por eso va primero y le basta el almacén de la librería. La declaración con PIN no pasa por aquí.
 * Además, al final su 429 dejaría gastado el intento de la IP y del negocio. El costo de ir primero: una IP ya bloqueada que insista
 * 120 veces cierra las autorizaciones de ese negocio hasta que acabe la ventana.
 */
const overrideVolumenRateLimiter: RateLimitRequestHandler = rateLimit({
  windowMs: RATE_LIMIT_CONFIG.VOLUMEN.windowMs,
  max: RATE_LIMIT_CONFIG.VOLUMEN.max,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: Request) => `pin-override:volumen:${req.params.venueId}`,
  skip: (req: Request) => !req.params.venueId,
  handler: (req: Request, res: Response) => {
    logger.warn('🚨 Tope de volumen de autorizaciones por PIN excedido (por venue)', {
      venueId: req.params.venueId,
      ipAddress: req.ip || req.socket.remoteAddress || 'unknown',
      endpoint: req.path,
    })
    res.status(429).json({
      error: 'RATE_LIMIT_EXCEEDED',
      code: 'RATE_LIMIT_EXCEEDED',
      message: 'Demasiadas autorizaciones en poco tiempo. Espera 15 minutos.',
      retryAfter: 15 * 60,
    })
  },
})

/** La autorización de gerente: el tope de volumen, que cuenta todas, y los dos de intentos, que sólo gasta la que falla. */
export const pinOverrideRateLimiter: RequestHandler[] = [
  overrideVolumenRateLimiter,
  ...overrideLimiters,
  devolverSiSalioBien(almacenOverridePorIp, llaveOverridePorIp, 'topeOverridePorIp'),
  devolverSiSalioBien(almacenOverridePorNegocio, llaveOverridePorNegocio, 'topeOverridePorNegocio'),
]

/**
 * La declaración del cajero «no se presentó tarjeta» (plan 16-sep, Task 4) — LA MISMA cubeta que la autorización por PIN
 * de gerente, pero SÓLO cuando el cuerpo trae `supervisorPin`.
 *
 * 🔴 Sin PIN no hay nada que adivinar por fuerza bruta: una sesión con el permiso declara sola, y un replay o un 409 tampoco
 * prueban ningún secreto. Contarlos igual sólo servía para que un cuarto de hora movido en un local (todas las terminales
 * salen por la misma IP) dejara a la tienda sin poder declarar durante 15 minutos. Se decide leyendo `req.body`, que ya está
 * parseado: `express.json()` va en `configureCoreMiddlewares`, montado ANTES del router de `/api/v1`.
 *
 * El envoltorio reutiliza las INSTANCIAS del override (mismo `Store`): la cubeta física es UNA para las dos rutas — un PIN
 * que se prueba por aquí gasta el mismo presupuesto (10/15 min por IP, 20 por venue en prod) que uno probado por el override,
 * sin duplicar intentos entre rutas.
 */
const sinSupervisorPin = (req: Request) => typeof (req.body as { supervisorPin?: unknown } | undefined)?.supervisorPin !== 'string'

/**
 * La declaración sin PIN no toca la cubeta; con PIN comparte EXACTAMENTE la del override de gerente (mismas instancias ⇒ mismo
 * Store) y cuenta todo lo que pasa, también lo que sale bien (revisión final de la huella #1: como en develop).
 */
export const noInstrumentPinRateLimiter: RequestHandler[] = overrideLimiters.map(
  limiter => (req: Request, res: Response, next: NextFunction) => (sinSupervisorPin(req) ? next() : limiter(req, res, next)),
)

/**
 * Cambiar de usuario por PIN — CUBETA PROPIA, contada por SESIÓN.
 *
 * 🔴 [Auditoría 2026-08-30, P1] La primera versión contaba por `X-Device-Id`, y eso era contar
 * con la regla que escribe el atacante: el header lo pone el cliente, así que bastaba cambiarlo
 * en cada intento para estrenar cubeta y saltarse el tope de 10. Quedaba sólo el techo por venue
 * (20 cada 15 min = 1,920 al día), suficiente para recorrer un PIN de cuatro dígitos en pocos
 * días y salir con los permisos de un OWNER. **Una llave de rate limit no puede ser un dato que
 * el cliente elige.**
 *
 * Ahora la llave primaria es el `sid` de la sesión que pide el relevo. Es infalsificable —viaja
 * firmado dentro del JWT— y estrenar uno cuesta un login con CONTRASEÑA, que es justo lo que
 * quien tiene la tablet robada no tiene. El tope pasa a ser 10 intentos por sesión, de verdad.
 *
 * Y conserva la propiedad por la que se eligió el aparato en vez de la IP: dos tablets del mismo
 * local (misma IP por NAT) tienen sesiones distintas, así que siguen teniendo cubetas distintas y
 * los dedos de una persona no dejan al negocio entero sin poder cambiar de usuario.
 *
 * Los respaldos (header, luego IP) sólo alcanzan a peticiones SIN sesión — que el servicio
 * rechaza de todos modos, porque sin sesión viva no hay relevo. Se conservan para que un cliente
 * viejo cuente de más y nunca de menos.
 *
 * **Presupuesto separado** del login de TPV, del checador y del override: un cambio de turno no
 * puede dejar al local sin autorizar, ni una tarde de autorizaciones sin poder cambiar de usuario.
 */
function llaveDeRelevo(req: Request): string {
  const sid = (req as unknown as { authContext?: { sid?: unknown } }).authContext?.sid
  if (typeof sid === 'string' && sid.length > 0 && sid.length <= 128) return `pin-switch:sid:${sid}`
  const deviceId = req.get('x-device-id')
  if (deviceId && deviceId.length <= 128) return `pin-switch:device:${deviceId}`
  return `pin-switch:ip:${req.ip || req.socket.remoteAddress || 'unknown'}`
}

/**
 * hz:45c542ef:D4: abrir la sesión de quien entró sin internet, con su credencial y SIN PIN: no hay nada que adivinar (va firmada), y al volver la
 * red varias cajas abren varias seguidas. Con un `pin` en el cuerpo cuenta siempre, traiga lo que traiga además.
 */
const conCredencialSinPin = (req: Request) => {
  const cuerpo = req.body as { pin?: unknown; credencial?: unknown } | undefined
  return typeof cuerpo?.credencial === 'string' && cuerpo.pin == null
}

const llaveRelevoPorNegocio = (req: Request) => `pin-switch:venue:${req.params.venueId || 'unknown'}`
const almacenRelevoPorSesion = new AlmacenPorVentana()
const almacenRelevoPorNegocio = new AlmacenPorVentana()

const switchUserDeviceRateLimiter: RateLimitRequestHandler = rateLimit({
  windowMs: RATE_LIMIT_CONFIG.IP.windowMs,
  max: RATE_LIMIT_CONFIG.IP.max,
  standardHeaders: true,
  legacyHeaders: false,
  // Almacén propio sólo para poder devolver el intento del PIN correcto con la huella rechazada (hz:45c542ef:D1); cuenta igual.
  store: almacenRelevoPorSesion,
  requestPropertyName: 'topeRelevoPorSesion',
  keyGenerator: llaveDeRelevo,
  skip: conCredencialSinPin,
  handler: (req: Request, res: Response) => {
    logger.warn('🚨 Rate limit de cambio de usuario excedido (por aparato)', {
      deviceId: req.get('x-device-id') || 'sin-header',
      venueId: req.params.venueId || 'unknown',
      ipAddress: req.ip || req.socket.remoteAddress || 'unknown',
      endpoint: req.path,
    })
    res.status(429).json({
      error: 'RATE_LIMIT_EXCEEDED',
      code: 'RATE_LIMIT_EXCEEDED',
      message: 'Demasiados intentos. Espera 15 minutos o inicia sesión con tu contraseña.',
      retryAfter: 15 * 60,
    })
  },
})

const switchUserVenueRateLimiter: RateLimitRequestHandler = rateLimit({
  windowMs: RATE_LIMIT_CONFIG.VENUE.windowMs,
  max: RATE_LIMIT_CONFIG.VENUE.max,
  standardHeaders: true,
  legacyHeaders: false,
  store: almacenRelevoPorNegocio,
  requestPropertyName: 'topeRelevoPorNegocio',
  keyGenerator: llaveRelevoPorNegocio,
  skip: (req: Request) => !req.params.venueId || conCredencialSinPin(req),
  handler: (req: Request, res: Response) => {
    logger.warn('🚨 Rate limit de cambio de usuario excedido (por venue)', {
      venueId: req.params.venueId || 'unknown',
      ipAddress: req.ip || req.socket.remoteAddress || 'unknown',
      endpoint: req.path,
    })
    res.status(429).json({
      error: 'RATE_LIMIT_EXCEEDED',
      code: 'RATE_LIMIT_EXCEEDED',
      message: 'Demasiados intentos. Espera 15 minutos o inicia sesión con tu contraseña.',
      retryAfter: 15 * 60,
    })
  },
})

/** Cambiar de usuario y destapar el candado: sus dos topes, y la devolución del intento sólo cuando la huella se rechazó con el PIN correcto. */
export const pinSwitchUserRateLimiter: RequestHandler[] = [
  switchUserDeviceRateLimiter,
  switchUserVenueRateLimiter,
  devolverSiElPinAcerto(almacenRelevoPorSesion, llaveDeRelevo, 'topeRelevoPorSesion'),
  devolverSiElPinAcerto(almacenRelevoPorNegocio, llaveRelevoPorNegocio, 'topeRelevoPorNegocio'),
]

/**
 * Bloqueo de pantalla — «aprender el PIN» (`POST …/auth/screen-lock/learn`): cubeta PROPIA y SÓLO por sesión, 5 cada 15 min
 * en producción.
 *
 * No gasta el cupo de la sucursal de «Cambiar usuario»: el POS la llama una vez por sesión, al teclear su PIN por primera vez
 * con el candado prendido, y diez cajas aprendiendo a la vez no pueden dejar al local sin relevos. Sólo contesta si el PIN es
 * de quien YA tiene la sesión, así que 5 por sesión (estrenar una cuesta un login con contraseña) no sirve para adivinar PINes.
 * Llave: la misma de `llaveDeRelevo` (el `sid` firmado), con su prefijo.
 */
export const pinScreenLockLearnRateLimiter: RateLimitRequestHandler = rateLimit({
  // Como las demás cubetas de este archivo: el tope de verdad en producción; en desarrollo, holgado para la QA en aparato.
  windowMs: RATE_LIMIT_CONFIG.IP.windowMs,
  max: isProd ? 5 : 100,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: Request) => `pin-learn:${llaveDeRelevo(req)}`,
  handler: (req: Request, res: Response) => {
    logger.warn('🚨 Rate limit de aprender el PIN del bloqueo de pantalla excedido (por sesión)', {
      venueId: req.params.venueId || 'unknown',
      endpoint: req.path,
    })
    res.status(429).json({
      error: 'RATE_LIMIT_EXCEEDED',
      code: 'RATE_LIMIT_EXCEEDED',
      message: 'Demasiados intentos. Espera 15 minutos.',
      retryAfter: 15 * 60,
    })
  },
})
/**
 * Huella en lugar del PIN (hz:45c542ef:D1, Codex plan-c-r3 #14/#15): «empezar el alta» (`POST …/dactilar/altas`), donde la persona
 * acepta el permiso tecleando su PIN. Cubeta PROPIA por sesión (la llave de `llaveDeRelevo`, con su prefijo), 10 cada 15 min en
 * producción, y devuelve lo que sale bien (`devolverSiSalioBien`): registrar a todo el equipo no gasta intentos, y nunca toca la
 * cubeta de «Cambiar usuario» ni la del override. Un PIN equivocado (422) sí gasta.
 */
const llaveDeAltaDactilar = (req: Request) => `pin-alta-dactilar:${llaveDeRelevo(req)}`
const almacenAltaDactilar = new AlmacenPorVentana()
const altaDactilarRateLimiter: RateLimitRequestHandler = rateLimit({
  windowMs: RATE_LIMIT_CONFIG.IP.windowMs,
  max: RATE_LIMIT_CONFIG.IP.max,
  standardHeaders: true,
  legacyHeaders: false,
  store: almacenAltaDactilar,
  requestPropertyName: 'topeAltaDactilar',
  keyGenerator: llaveDeAltaDactilar,
  handler: (req: Request, res: Response) => {
    logger.warn('🚨 Rate limit de registrar huella excedido (por sesión)', { venueId: req.params.venueId || 'unknown', endpoint: req.path })
    res.status(429).json({
      error: 'RATE_LIMIT_EXCEEDED',
      code: 'RATE_LIMIT_EXCEEDED',
      message: 'Demasiados intentos. Espera 15 minutos.',
      retryAfter: 15 * 60,
    })
  },
})
export const pinAltaDactilarRateLimiter: RequestHandler[] = [
  altaDactilarRateLimiter,
  devolverSiSalioBien(almacenAltaDactilar, llaveDeAltaDactilar, 'topeAltaDactilar'),
]

/**
 * Cambiar el PIN propio en «Perfil» del panel (hz:4c6cc82a:D9): 10 veces en 24 horas por PERSONA, en cualquier sucursal, sesión o red,
 * igual en desarrollo. No es un middleware porque sólo el controlador sabe si el PIN enviado es otro: guardar el nombre o reenviar el
 * PIN de siempre no cuenta. Cada llamada gasta una; devuelve los segundos que faltan para poder cambiarlo, o 0 si puede.
 *
 * ponytail: en memoria, como los demás topes de PIN; vale mientras el SERVIDOR sea una sola instancia. Una tabla si hace falta.
 */
const VENTANA_DE_PIN_PROPIO_MS = 24 * 60 * 60 * 1000
const MAX_CAMBIOS_DE_PIN_PROPIO = 10
const almacenPinPropio = new AlmacenPorVentana()
almacenPinPropio.init({ windowMs: VENTANA_DE_PIN_PROPIO_MS } as Options)

export function esperaParaCambiarPinPropio(staffId: string): number {
  const { totalHits, resetTime } = almacenPinPropio.increment(staffId)
  if (totalHits <= MAX_CAMBIOS_DE_PIN_PROPIO) return 0
  logger.warn('🚨 Tope de cambios del PIN propio excedido (por persona)', { staffId })
  return Math.max(1, Math.ceil((resetTime!.getTime() - Date.now()) / 1000))
}

/**
 * Marcar entrada o salida en la terminal (hz:4c6cc82a:D15): 10 PIN equivocados DISTINTOS en 24 horas por la PERSONA de la sesión, las
 * dos rutas en la misma cuenta y en cualquier terminal o sucursal, igual en desarrollo. Va después de comprobar la sesión. Cubeta propia:
 * ni entrar por PIN ni autorizar gastan de aquí, y al revés.
 *
 * Sólo cuenta el PIN equivocado (401): se devuelve lo que sale bien, «ya tiene entrada», asistencia apagada o un error del servidor. Y
 * un PIN que ya falló con la misma persona, porque la TPV toma el 401 como sesión vencida y lo reenvía sola varias veces.
 *
 * ponytail: en memoria, como los demás topes de PIN; vale mientras el SERVIDOR sea una sola instancia. Una tabla si hace falta.
 */
const UN_DIA_MS = 24 * 60 * 60 * 1000
const llaveDeChecadorTpv = (req: Request) => `pin-checador-tpv:${getRealUserId(req.authContext!)}`
const almacenChecadorTpv = new AlmacenPorVentana()
/** Los PIN que ya fallaron, resumidos: el segundo fallo igual no gasta. Caduca solo, como la cuenta. */
const fallosDelChecadorTpv = new AlmacenPorVentana()
fallosDelChecadorTpv.init({ windowMs: UN_DIA_MS } as Options)
const noEsOtroPinEquivocado = (req: Request, res: Response) => {
  if (res.statusCode !== 401) return true
  const { staffId, pin } = req.body ?? {}
  // Lo que no es texto nunca es un reenvío de la TPV. Y aquí, ya contestada la petición, nadie atraparía un error al serializarlo.
  if (typeof staffId !== 'string' || typeof pin !== 'string') return false
  const { resetTime } = (req as unknown as { topeChecadorTpv: RateLimitInfo }).topeChecadorTpv
  // La misma persona, con el mismo PIN, en la misma sucursal (cada una tiene su ficha) y en la misma cuenta de 24 h.
  const intento = createHash('sha256')
    .update(JSON.stringify([req.authContext!.venueId, staffId, pin, resetTime?.getTime()]))
    .digest('base64')
  return fallosDelChecadorTpv.increment(`${llaveDeChecadorTpv(req)}:${intento}`).totalHits > 1
}
const checadorTpvRateLimiter: RateLimitRequestHandler = rateLimit({
  windowMs: UN_DIA_MS,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  store: almacenChecadorTpv,
  requestPropertyName: 'topeChecadorTpv',
  keyGenerator: llaveDeChecadorTpv,
  handler: (req: Request, res: Response) => {
    const { resetTime } = (req as unknown as { topeChecadorTpv: RateLimitInfo }).topeChecadorTpv
    almacenChecadorTpv.devolverEnVentana(llaveDeChecadorTpv(req), resetTime) // el que se frena no probó ningún PIN
    const espera = Math.max(1, Math.ceil((resetTime!.getTime() - Date.now()) / 1000))
    const horas = Math.ceil(espera / 3600)
    logger.warn('🚨 Tope de PIN equivocados al checar en la terminal excedido (por persona)', {
      staffId: getRealUserId(req.authContext!),
      venueId: req.params.venueId,
      endpoint: req.path,
    })
    res.status(429).json({
      error: 'RATE_LIMIT_EXCEEDED',
      code: 'RATE_LIMIT_EXCEEDED',
      message: `No quedó registrada la entrada o salida: hubo demasiados PIN equivocados. Vuelve a intentar en ${horas} ${horas === 1 ? 'hora' : 'horas'} o pídele a tu gerente que la registre.`,
      retryAfter: espera,
    })
  },
})
export const pinChecadorTpvRateLimiter: RequestHandler[] = [
  checadorTpvRateLimiter,
  devolverEnSuVentana(almacenChecadorTpv, llaveDeChecadorTpv, 'topeChecadorTpv', noEsOtroPinEquivocado),
]

export { llaveDeRelevo as __llaveDeRelevoParaPruebas }
