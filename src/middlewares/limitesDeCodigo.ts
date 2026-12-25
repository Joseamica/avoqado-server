/**
 * Límites del código de verificación de 6 dígitos (alta desde la landing y alta del dashboard).
 *
 * Viven aquí, en UN módulo, para que `/onboarding/verify-email`, `/onboarding/resend-verification`
 * y `/public/contact` compartan las MISMAS instancias: el contador de envíos de un correo es uno
 * solo, entre todas las puertas que mandan un código.
 *
 * Todos cuentan por CORREO y dejan la IP real como respaldo (`llavePorCorreoOIp`): detrás de
 * Cloudflare y del proxy de la landing, muchos visitantes comparten IP. Ver `utils/clientIp`.
 */
// ponytail: límite en memoria; vale mientras el SERVIDOR sea una sola instancia
import type { RequestHandler } from 'express'
import rateLimit from 'express-rate-limit'
import { altaLandingConCodigo } from '../config/altaLandingConCodigo'
import { ipDelCliente, llavePorCorreoOIp } from '../utils/clientIp'
import { motivoContrasenaInvalida } from '../utils/contrasenaNueva'

// Más permisivo en desarrollo para poder probar a mano.
const isDevelopment = process.env.NODE_ENV !== 'production'

/**
 * Adivinar el código: 5 intentos por correo cada 15 minutos (en desarrollo, 50), entre todas las puertas que lo aceptan.
 *
 * 🔴 El 429 va en JSON con `message`: en texto plano, el panel no lo encontraba y decía «Código inválido o expirado» a quien
 * ya traía el código correcto.
 */
export const limiteIntentosDeCodigo = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: isDevelopment ? 50 : 5, // Dev: 50/15min, Prod: 5/15min
  message: {
    success: false,
    code: 'DEMASIADOS_INTENTOS',
    message: 'Hiciste demasiados intentos. Espera 15 minutos y pide un código nuevo.',
  },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: llavePorCorreoOIp,
})

/**
 * Una contraseña que la regla rechaza se contesta ANTES de los límites: no es un intento de adivinar el código,
 * y si gastara el presupuesto, 5 contraseñas flojas bloquearían el código 15 min. Misma respuesta que el servicio
 * (`verificarCodigoDeLanding`, que conserva su propia revisión).
 */
export const contrasenaValidaEnAlta: RequestHandler = (req, res, next) => {
  const password = req.body?.password
  const motivo = typeof password === 'string' && password !== '' ? motivoContrasenaInvalida(password) : null
  if (motivo) return res.status(400).json({ success: false, code: 'CONTRASENA_INVALIDA', message: motivo })
  next()
}

/**
 * Tope DIARIO de intentos de código por correo en `/public/alta/verificar`: 15 cada 24 h (en desarrollo, 150).
 * Va DESPUÉS de `limiteIntentosDeCodigo` (5 cada 15 min): sin él, 5 por ventana serían ~480 al día.
 */
// ponytail: en memoria, se reinicia con cada despliegue; contador por código (columna nueva) si hace falta
export const limiteDiarioDeIntentosDeCodigoEnAlta = rateLimit({
  windowMs: 24 * 60 * 60 * 1000,
  max: isDevelopment ? 150 : 15,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: llavePorCorreoOIp,
  handler: (_req, res, _next, options) => {
    res.status(options.statusCode).json({
      success: false,
      code: 'DEMASIADOS_INTENTOS',
      message: 'Demasiados intentos con este correo hoy. Pide ayuda en WhatsApp o intenta mañana.',
    })
  },
})

/**
 * El MISMO tope diario (misma instancia, mismo contador) en `/onboarding/verify-email`, que acepta el mismo código
 * guardado: sin esto, la puerta vieja era un camino sin tope diario. Sólo con el interruptor prendido; apagado, pasa.
 */
export const limiteDiarioSiAltaConCodigo: RequestHandler = (req, res, next) =>
  altaLandingConCodigo() ? limiteDiarioDeIntentosDeCodigoEnAlta(req, res, next) : next()

/**
 * Mandar códigos al correo de alguien: 3 por correo por hora (en desarrollo, 20).
 *
 * UNA sola instancia (y por tanto UN solo contador por correo) para `/onboarding/resend-verification`
 * y `/public/contact`.
 */
export const limiteEnviosDeCodigo = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: isDevelopment ? 20 : 3, // Dev: 20/hour, Prod: 3/hour
  message: {
    success: false,
    code: 'DEMASIADOS_ENVIOS',
    message: 'Ya te mandamos varios códigos. Usa el último que te llegó o espera una hora para pedir otro.',
  },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: llavePorCorreoOIp,
})

/**
 * El tope de envíos de código aplicado a `/public/contact`.
 *
 * 🔴 Sólo cuenta con el interruptor `ALTA_LANDING_CON_CODIGO` PRENDIDO: apagado, `/contact` no manda
 * ningún código y no debe gastar el presupuesto de nadie (el comportamiento es el de hoy). Prendido
 * usa la MISMA instancia que `/onboarding/resend-verification` (contador compartido por correo).
 */
export const limiteEnviosDeCodigoEnContacto: RequestHandler = (req, res, next) =>
  altaLandingConCodigo() ? limiteEnviosDeCodigo(req, res, next) : next()

/**
 * `/public/contact`: los mismos 5 por minuto que el `writeLimit` compartido, pero por CORREO.
 *
 * 🔴 Por IP, el sexto prospecto del minuto recibía 429: la landing llama a este endpoint desde su
 * servidor, así que todos los visitantes llegan con la misma IP.
 */
export const limiteContactoPorCorreo = rateLimit({
  windowMs: 60_000,
  max: 5,
  keyGenerator: llavePorCorreoOIp,
  standardHeaders: true,
  legacyHeaders: false,
})

/**
 * `/public/contact`, techo POR IP: 120 por minuto, holgado a propósito.
 *
 * El tope fino es por correo (arriba); éste sólo corta a un solo origen que dispara el endpoint a
 * ráfagas con correos distintos. Detrás del proxy de la landing muchos visitantes comparten IP,
 * por eso es 24 veces el tope por correo y no 5.
 */
export const limiteContactoPorIp = rateLimit({
  windowMs: 60_000,
  max: 120,
  keyGenerator: req => ipDelCliente(req) || 'desconocida',
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res, _next, options) => {
    res.status(options.statusCode).json({
      success: false,
      code: 'DEMASIADAS_SOLICITUDES',
      message: 'Demasiadas solicitudes desde tu red. Intenta de nuevo en un minuto.',
    })
  },
})
