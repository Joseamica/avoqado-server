import express, { Express, Request as ExpressRequest, Response as ExpressResponse, NextFunction } from 'express'
// Crash guardrail (defense-in-depth). Express 4 does NOT forward a REJECTED promise from an
// async route/middleware to next(err): the rejection escapes as a process-level
// unhandledRejection and crashes the server via server.ts's gracefulShutdown — the exact
// 2026-06-23 incident where a transient DB error (P1017/P2024) in the bare-async
// checkOwnerAccess middleware took the whole process down. This side-effect import patches
// Express so any such rejection reaches the global error handler below (clean 500) instead.
// It is a NO-OP for handlers that already try/catch (their promise resolves). MUST be imported
// after `express` is loaded and before any router is mounted. Proven by
// tests/unit/middlewares/async-error-guardrail.test.ts.
import 'express-async-errors'
import './utils/zodEnEspanol' // D24: mensajes por default de Zod en español para todo el proceso (validación, controladores, MCP)
import jwt from 'jsonwebtoken'
import type { StringValue } from 'ms'
import cors from 'cors'
import cookieParser from 'cookie-parser'
import { monitorEventLoopDelay } from 'perf_hooks'
import { StaffRole } from '@prisma/client' // Assuming Prisma client is set up

import { NODE_ENV, ACCESS_TOKEN_SECRET } from './config/env'
import logger from './config/logger'
import { configureCoreMiddlewares } from './config/middleware'
import { setupSwaggerUI } from './config/swagger'
import AppError, { BadRequestError, ConflictError, ServiceUnavailableError } from './errors/AppError'
import { OrderTableTopologyChanged } from './services/shared/tableOrderLock'
import { GiftCardError } from './services/giftCards/giftCardErrors'
import {
  AFILIACION_EN_VARIOS_SLOTS,
  MENSAJE_AFILIACION_EN_VARIOS_SLOTS,
  esViolacionDeSlotsDistintos,
} from './services/shared/slotsDeAfiliacion'
import {
  MENSAJE_PRODUCTO_CON_VENTAS,
  PRODUCTO_CON_VENTAS_NO_SE_BORRA,
  esProductoConVentas,
} from './services/dashboard/product.dashboard.service'
import { comoErrorDeUsuarioDemo } from './services/demo/candadoDemo'
import { comoErrorDeVentasApagadas } from './utils/ventasApagadas'
import { CHOQUE_DE_ESPECIALISTA, MENSAJE_CHOQUE_DE_ESPECIALISTA, esChoqueDeEspecialista } from './services/reservation/choqueDeEspecialista'
import mainApiRouter from './routes' // Esto importa el 'router' exportado por defecto de 'src/routes/index.ts'
import { getCorsConfig, Environment } from './config/corsOptions'
import { handleDirectoryMcpRequest, handleMcpRequest } from './mcp/server'
import { mcpRateLimitMiddleware } from './middlewares/mcp-rate-limit.middleware'
import { mcpRequestGuardMiddleware } from './middlewares/mcp-request-guard.middleware'
import { mountCustomerMcpAuth } from './mcp/oauth/router'
import { verifierForMcpResource } from './mcp/oauth/provider'
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js'
import { getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js'
import { MCP_DIRECTORY_RESOURCE_URL, MCP_RESOURCE_URL } from './mcp/oauth/config'

// Import routes
import publicMenuRoutes from './routes/publicMenu.routes'
import { eventLoopGuardMiddleware, startEventLoopMonitor } from './middlewares/eventLoopGuard.middleware'
import webhookRoutes from './routes/webhook.routes'
import { handleGoogleCalendarWebhook } from './controllers/webhook/google-calendar.webhook.controller'
import { handleMercadoPagoWebhook } from './controllers/webhook/mercadoPago.webhook.controller'
import { handleFacturapiWebhook } from './controllers/webhook/facturapi.webhook.controller'
import { handlePassWebhook } from './controllers/aggregators/passWebhook.controller'
import { activarUberOAuth, startUberOAuth, uberOAuthCallback } from './controllers/delivery-channels/uber.oauth.controller'
import {
  activarRappiOAuth,
  rappiOAuthCallback,
  resultadoRappiOAuth,
  startRappiOAuth,
} from './controllers/delivery-channels/rappi.oauth.controller'
import {
  handleShopifyWebhook,
  SHOPIFY_WEBHOOK_MAX_BYTES,
  SHOPIFY_WEBHOOK_ROUTE,
} from './services/commerce-channels/shopify/shopify.inbound.service'
import { SHOPIFY_OAUTH_CALLBACK_PATH } from './services/commerce-channels/shopify/shopify.connect.service'
import { shopifyOAuthCallback } from './controllers/commerce-channels/shopify.oauth.controller'
import publicRoutes from './routes/public.routes'
import appUpdateRoutes from './routes/superadmin/appUpdate.routes'
import settlementReportRoutes from './routes/settlement-report.routes'
import { authenticateTokenMiddleware } from './middlewares/authenticateToken.middleware'
import { authorizeRole } from './middlewares/authorizeRole.middleware'
import { rutaDeUnaVez } from './middlewares/envioUnico.middleware'
import { redactUrlSecrets, requestLoggerMiddleware } from './middlewares/requestLogger'
import { requireWhatsappSignatureHeader } from './middlewares/whatsappSignature.middleware'
import { isJsonBodyParseError } from './utils/httpErrors'

// Types (could be moved to a central types file)
import { AvoqadoJwtPayload } from './security' // Assuming this is where the type is defined
import { CONTAINER_CPU_LIMIT, CONTAINER_MEMORY_LIMIT_MB } from './utils/containerLimits'
import { MARCA_DE_SALUD } from './lib/permisosDelRol'
import { crearHuellaDeLaBase } from './lib/huellaDeLaBase'
import { INSTANCIA } from './utils/instancia'
import { interruptorDeLotes } from './services/inventory/importeDelLote'
import { INTERRUPTORES_QUE_CONOCE } from './services/inventory/cargaDelEncendido'

const app: Express = express()
// AngelPay's webhook signing key is never an SDK credential returned over HTTP.
app.set('json replacer', (key: string, value: unknown) => (key === 'angelpayWebhookSecret' ? undefined : value))

// --- Container-aware CPU + Event Loop monitoring (module-level) ---
const eventLoopHistogram = monitorEventLoopDelay({ resolution: 20 })
eventLoopHistogram.enable()

let lastCpuUsage = process.cpuUsage()
let lastCpuTime = Date.now()
let cpuPercent = 0

setInterval(() => {
  const now = Date.now()
  const elapsedMicros = (now - lastCpuTime) * 1000 // ms → μs
  const current = process.cpuUsage()
  const userDelta = current.user - lastCpuUsage.user
  const sysDelta = current.system - lastCpuUsage.system
  // Scale by container CPU limit: 0.5 cores means only 50% of elapsed wall-time is available
  const availableMicros = CONTAINER_CPU_LIMIT * elapsedMicros
  cpuPercent = availableMicros > 0 ? Math.min(100, ((userDelta + sysDelta) / availableMicros) * 100) : 0
  lastCpuUsage = current
  lastCpuTime = now
}, 5_000).unref()

// Active HTTP connection counter (middleware-based, accurate)
let activeConnections = 0
app.use((req: ExpressRequest, res: ExpressResponse, next: NextFunction) => {
  activeConnections++
  const onDone = () => {
    activeConnections = Math.max(0, activeConnections - 1)
  }
  res.once('finish', onDone)
  res.once('close', onDone)
  next()
})

// Los guardados del panel que llegan por `/dashboard/una-vez/…`: de aquí en adelante son su ruta de siempre, también en el log.
app.use(rutaDeUnaVez)

// Guardia de retención del event loop: anota qué peticiones están en vuelo para poder
// NOMBRAR a la que retiene el hilo (el histograma de arriba da el número, no la ruta).
// Va antes de los webhooks a propósito: no toca el body, y las peticiones de cobro son
// justo las que no queremos que se queden formadas sin que nadie se entere.
// Incidente 2026-08-04: /dashboard/auth/status tardó 33.7 s y nada avisó.
app.use(eventLoopGuardMiddleware)
/**
 * 🔴 Se CONSERVA el cierre. Descartarlo (como estaba) deja el muestreo sin forma de vaciar el
 * tramo detectado y aún no emitido: al reiniciar el proceso entre la detección y su aviso, ese
 * aviso —el de una retención real— se perdía en silencio. `server.ts` lo llama al apagar.
 */
export const detenerMonitorDeEventLoop = startEventLoopMonitor()

// Getters for the metrics service to read live values
export function getAppCpuPercent() {
  return cpuPercent
}
export function getAppActiveConnections() {
  return activeConnections
}
export function getAppEventLoopHistogram() {
  return eventLoopHistogram
}

// ⚠️ IMPORTANT: Webhook routes MUST be mounted BEFORE configureCoreMiddlewares
// Stripe webhooks require raw body (not JSON parsed) for signature verification.
//
// 🔴 Y por eso se quedaban sin el logger, que vive en `configureCoreMiddlewares` (medido el 27-sep con AngelPay): sin
// `X-Correlation-ID`, sin `Request End`, y con sus 🚨/✅ sin correlationId. Va UNA vez, antes de los cuatro montajes de abajo.
// No lee el cuerpo — las firmas HMAC siguen viendo los bytes exactos — y `express.raw` conserva el contexto hasta el controlador.
app.use('/api/v1/webhooks', requestLoggerMiddleware)
//
// ⚠️ Google Calendar webhook MUST mount BEFORE the existing /api/v1/webhooks
// router so Google notifications hit a `*/*` raw parser, not Stripe's strict
// `application/json` parser (which silently drops Google's non-JSON pings).
// Express matches routes in mount order — most-specific path first.
app.post('/api/v1/webhooks/google-calendar', express.raw({ type: '*/*', limit: '64kb' }), handleGoogleCalendarWebhook)

// ⚠️ Mercado Pago webhook also needs raw body for HMAC signature verification.
// Mount BEFORE the generic /api/v1/webhooks router (which uses strict
// application/json parsing) so MP's potentially mixed content types still hit
// our raw parser. Express matches routes in mount order.
app.post('/api/v1/webhooks/mercadopago', express.raw({ type: '*/*', limit: '64kb' }), handleMercadoPagoWebhook)

// ⚠️ Facturapi firma el cuerpo CRUDO (HMAC en `Facturapi-Signature`): raw parser propio, antes del router
// genérico. El aviso trae la factura entera (conceptos incluidos), de ahí el límite de 1 MB.
app.post('/api/v1/webhooks/facturapi/:emisorId', express.raw({ type: '*/*', limit: '1mb' }), handleFacturapiWebhook)

// ⚠️ Conector de pases (TotalPass/Wellhub): su Content-Type no está documentado. Con el `application/json` estricto
// del router genérico, cualquier otro tipo dejaba `req.body = {}` y se guardaba un evento vacío con 200. Raw propio,
// antes del router genérico. El `:token` es el secreto de la conexión: el logger lo redacta (`redactPathSecrets`).
app.post('/api/v1/webhooks/aggregators/:provider/:token/:kind', express.raw({ type: '*/*', limit: '1mb' }), handlePassWebhook)

// ⚠️ Conector Shopify: la firma (HMAC base64) es del cuerpo CRUDO, y un products/update con muchas variantes pasa de los
// 100 KB del router genérico. Raw propio de 1 MB, antes del genérico. Sólo guarda el aviso y contesta 200: el worker lo
// procesa con reclamo y lease (spec 12 bis.10). `:appKey` (piloto | publica) no es secreto. El logger le llega
// por el `app.use('/api/v1/webhooks', requestLoggerMiddleware)` de arriba.
app.post(SHOPIFY_WEBHOOK_ROUTE, express.raw({ type: '*/*', limit: SHOPIFY_WEBHOOK_MAX_BYTES }), handleShopifyWebhook)

// WhatsApp POST, before the general parser below (which then skips it): a coexistence history delivery from Meta «could
// describe thousands of messages», past the default 100 KB. 5 MB ≈ 12k messages and matches the server-wide unsigned cap;
// a 413 on this route in the logs means Meta sent a bigger chunk and this has to grow.
app.post('/api/v1/webhooks/whatsapp', requireWhatsappSignatureHeader, express.raw({ type: 'application/json', limit: '5mb' }))

app.use(
  '/api/v1/webhooks',
  express.raw({ type: 'application/json' }), // Raw body parser for Stripe signature verification
  webhookRoutes,
)

// ⚠️ IMPORTANT: App update routes need larger body limit for base64-encoded APKs (up to 100MB)
// Must be mounted BEFORE configureCoreMiddlewares to avoid the default 1MB limit
// Needs CORS + cookieParser since it's mounted before global middlewares
app.use(
  '/api/v1/superadmin/app-updates',
  cors(getCorsConfig(NODE_ENV as Environment)),
  cookieParser(),
  express.json({ limit: '100mb' }),
  authenticateTokenMiddleware,
  authorizeRole([StaffRole.SUPERADMIN]),
  appUpdateRoutes,
)

// ⚠️ Public booking/receipt routes — mounted BEFORE global CORS so wildcard origin works for widget embedding
// These are unauthenticated endpoints (no credentials needed), safe to allow any origin
//
// 🔴 requestLoggerMiddleware va aquí EXPLÍCITO: montarse antes del CORS global deja estas
// rutas fuera de `configureCoreMiddlewares`, que es donde vive el logger. El efecto era que
// NINGÚN request público se registraba — cero rastro de los leads del formulario de la landing,
// de las reservas del widget ni de los recibos. Un envío fallido no dejaba línea en el log y el
// único síntoma era un correo que no llegaba. No mover la ruta: rompería el embebido del widget.
app.use('/api/v1/public', requestLoggerMiddleware, express.json(), cookieParser(), publicRoutes)

// Activación de Uber Eats por OAuth. PÚBLICAS a propósito: Uber redirige aquí el navegador
// del comerciante, sin sesión de Avoqado — la prueba de origen es el `state` firmado, no un
// token nuestro. Una tienda sólo queda alcanzable por nuestro token de app DESPUÉS de que su
// dueño autorice aquí; sin este flujo cada alta dependería de un ticket a soporte de Uber.
app.get('/api/v1/delivery/uber/oauth/start', requestLoggerMiddleware, startUberOAuth)
app.get('/api/v1/delivery/uber/oauth/callback', requestLoggerMiddleware, uberOAuthCallback)
// Conector Shopify: callback OAuth PÚBLICO (Shopify redirige sin sesión de Avoqado; la prueba de origen es su `hmac` y el
// `state` firmado). Es la ruta que B pone en `redirect_uri`. El logger redacta `code` y `state`.
app.get(SHOPIFY_OAUTH_CALLBACK_PATH, requestLoggerMiddleware, shopifyOAuthCallback)
// La página de selección de tiendas publica aquí (form HTML): `state2` firmado + las tiendas marcadas.
app.post(
  '/api/v1/delivery/uber/oauth/activate',
  requestLoggerMiddleware,
  express.urlencoded({ extended: false, limit: '16kb' }),
  activarUberOAuth,
)

// Self-onboarding de Rappi (spec 2026-09-29). PÚBLICAS a propósito, igual que las de Uber: Rappi
// redirige aquí el navegador del comerciante sin sesión nuestra; la prueba de origen es la firma.
app.get('/api/v1/delivery/rappi/oauth/start', requestLoggerMiddleware, startRappiOAuth)
app.get('/api/v1/delivery/rappi/oauth/callback', requestLoggerMiddleware, rappiOAuthCallback)
app.post(
  '/api/v1/delivery/rappi/oauth/activate',
  requestLoggerMiddleware,
  express.urlencoded({ extended: false, limit: '16kb' }),
  activarRappiOAuth,
)
app.get('/api/v1/delivery/rappi/oauth/result', requestLoggerMiddleware, resultadoRappiOAuth)

// Customer-facing MCP OAuth 2.1 Authorization Server: DCR, /authorize (bcrypt consent), /token,
// /revoke, and discovery metadata — all at the app root (required by the SDK).
// El logger va aquí EXPLÍCITO, como en /api/v1/public: estas rutas se montan antes que el general (hz:4c6cc82a:D1).
app.use(['/mcp', '/authorize', '/mcp-oauth', '/token', '/revoke', '/register'], requestLoggerMiddleware)
mountCustomerMcpAuth(app)

// Customer-facing MCP endpoint (Streamable HTTP). Guarded by the SDK bearer middleware, which
// validates the access token via provider.verifyAccessToken and sets req.auth.extra {staffId, activeOrg}.
for (const { path, resource, handler } of [
  { path: '/mcp', resource: MCP_RESOURCE_URL, handler: handleMcpRequest },
  { path: '/mcp/directory', resource: MCP_DIRECTORY_RESOURCE_URL, handler: handleDirectoryMcpRequest },
]) {
  app.post(
    path,
    requireBearerAuth({
      verifier: verifierForMcpResource(resource),
      resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resource),
    }),
    // Volume ceiling — AFTER auth so it can key on the caller's staffId/org. requireBearerAuth proves
    // WHO calls; nothing limited HOW MUCH, leaving ~250 tools open to fuzzing at full speed.
    mcpRateLimitMiddleware,
    express.json(),
    // The brake from the 2026-09-23 freeze: one tool call at a time per person, a deadline that cancels
    // the work at its next read, and the tool logged when it STARTS (with an execution context).
    mcpRequestGuardMiddleware,
    handler,
  )

  // MCP here is JSON-RPC over POST (stateless Streamable HTTP — no standalone GET/SSE stream,
  // and we never issue session ids, so there is no session for a client to DELETE).
  // Answer GET *and* DELETE with 405 + Allow:POST so it reads as a real MCP endpoint, not an
  // Express 404 — the Streamable HTTP spec prescribes exactly this for both verbs.
  app.all(path, (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'DELETE') return next()
    return res
      .set('Allow', 'POST')
      .status(405)
      .json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Method Not Allowed. The Avoqado MCP endpoint accepts POST (JSON-RPC) only.' },
        id: null,
      })
  })
}

// ⚠️ Public settlement report route — token-validated, no auth middleware
// Mounted before configureCoreMiddlewares to avoid auth checks
app.use('/reports/settlement', express.json(), settlementReportRoutes)

// Configure core middlewares (helmet, cors, compression, body-parsers, cookie-parser, session, request-logger)
configureCoreMiddlewares(app)

// Serve static files from public directory (SDK, checkout pages)
app.use(express.static('public'))

// Apple App Site Association (AASA) for Passkeys/WebAuthn
// Required for iOS passkey authentication to verify domain ownership
app.get('/.well-known/apple-app-site-association', (req: ExpressRequest, res: ExpressResponse) => {
  res.setHeader('Content-Type', 'application/json')
  res.json({
    webcredentials: {
      apps: ['ZPSQA32NDL.com.avoqado.avoqado-ios'],
    },
  })
})

// Setup Swagger UI
setupSwaggerUI(app)

// --- Application Routes ---
app.use('/api/v1/venues/:venueId/public-menu', publicMenuRoutes)

// --- Legacy QR Code Redirects ---
// Redirects for obsolete merchandise QR codes (https://api.demo.avoqado.io/v1/demo/generate)
app.get('/v1/demo/generate', (req: ExpressRequest, res: ExpressResponse) => {
  res.redirect(301, 'https://links.avoqado.io/')
})

// Redirect bill generation to deprecated API (old avo-pwa backend)
app.get('/v1/venues/:venueId/bill/generate', (req: ExpressRequest, res: ExpressResponse) => {
  res.redirect(301, `https://api-deprecated.avoqado.io/v1/venues/${req.params.venueId}/bill/generate`)
})

// --- Montaje de Rutas de la API ---
const API_PREFIX = process.env.API_PREFIX || '/api/v1' // Define un prefijo base para tu API
app.use(API_PREFIX, mainApiRouter)

// Qué proceso atiende la dirección pública: al publicar, así se entera el viejo de que ya contesta el nuevo (`relevoDeServidor.ts`).
app.get('/health/instancia', (_req: ExpressRequest, res: ExpressResponse) => {
  res.set('Cache-Control', 'no-store').json(INSTANCIA)
})

// Health check endpoints
// Lightweight check for load balancers (a lo más una consulta ligera por minuto, para `bd`)
// `bd`: la huella de la base con la que habla este servidor (permisos fase 3). Sale SÓLO si se calculó bien hace menos de un
// minuto; vencida, el chequeo la recalcula y la espera a lo más 1 s, o contesta sin ella (`crearHuellaDeLaBase`, Codex r6). El
// proceso no cambia de base sin reiniciarse (Prisma fija la URL al arrancar): la huella sólo cambia si Postgres se reinicia.
// La PROMESA se guarda antes de cualquier `await`: dos chequeos en frío comparten una sola instancia (Codex r5). La salud sigue
// contestando ok pase lo que pase con la base.
let huellaParaLaSalud: Promise<() => Promise<string | undefined>> | undefined
app.get('/health', async (req: ExpressRequest, res: ExpressResponse) => {
  let bd: string | undefined
  try {
    huellaParaLaSalud ??= import('./utils/prismaClient')
      .then(m =>
        crearHuellaDeLaBase(m.default, {
          avisar: e => logger.warn('⚠️  No se pudo calcular la huella de la base para /health', e),
        }),
      )
      .catch(e => {
        huellaParaLaSalud = undefined
        throw e
      })
    bd = await (await huellaParaLaSalud)()
  } catch {
    bd = undefined
  }
  // Lotes con importe (hz:77bc0e80:D41, T11): el modo de ESTE proceso (lo fija la carga del arranque, nunca antes de confirmarla) y los
  // interruptores que conoce este binario. Aditivo: los campos de siempre no cambian.
  const importeDeLotes = interruptorDeLotes().prendido ? 'prendido' : 'apagado'
  res.status(200).json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    ...MARCA_DE_SALUD,
    // hz:433063d4:D18: qué commit sirve este proceso (Render lo pone); lo lee la revisión de publicación. null fuera de Render.
    commit: process.env.RENDER_GIT_COMMIT?.slice(0, 12) ?? null,
    importeDeLotes,
    interruptoresQueConoce: INTERRUPTORES_QUE_CONOCE,
    ...(bd ? { bd } : {}),
  })
})

// Deep health check with database connectivity verification
app.get('/api/public/healthcheck', async (req: ExpressRequest, res: ExpressResponse) => {
  const correlationId = (req as any).correlationId || 'N/A'
  const startTime = Date.now()
  // Nunca se guarda (ni en el navegador ni en un proxy): las apps la usan para saber si el servidor contesta AHORA (el tope del
  // cierre de caja que espera a sus ventas sin red, 24-oct-2026). Una respuesta vieja diría «sano» con el servidor caído.
  res.set('Cache-Control', 'no-store')

  try {
    // Import prisma lazily to avoid circular dependency
    const prisma = (await import('./utils/prismaClient')).default

    // Simple DB connectivity check (SELECT 1)
    await prisma.$queryRaw`SELECT 1`

    const responseTime = Date.now() - startTime
    logger.info('Health check accessed.', { correlationId, responseTime })

    res.status(200).json({
      status: 'ok',
      timestamp: new Date().toISOString(),
      correlationId,
      checks: {
        database: 'connected',
        responseTimeMs: responseTime,
      },
    })
  } catch (error) {
    const responseTime = Date.now() - startTime
    logger.error('Health check failed - database unreachable', { correlationId, error })

    res.status(503).json({
      status: 'unhealthy',
      timestamp: new Date().toISOString(),
      correlationId,
      checks: {
        database: 'disconnected',
        responseTimeMs: responseTime,
      },
    })
  }
})

// Public server metrics endpoint (no auth required, container-aware)
app.get('/api/public/metrics', (req: ExpressRequest, res: ExpressResponse) => {
  const mem = process.memoryUsage()

  res.status(200).json({
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    memory: {
      rss: mem.rss,
      rssMb: Math.round(mem.rss / 1024 / 1024),
      heapUsed: mem.heapUsed,
      heapTotal: mem.heapTotal,
      heapUsedMb: Math.round(mem.heapUsed / 1024 / 1024),
      external: mem.external,
      arrayBuffers: mem.arrayBuffers,
      rssPercent: parseFloat(((mem.rss / (CONTAINER_MEMORY_LIMIT_MB * 1024 * 1024)) * 100).toFixed(1)),
      limitMb: CONTAINER_MEMORY_LIMIT_MB,
    },
    cpu: {
      percent: parseFloat(cpuPercent.toFixed(1)),
      limitCores: CONTAINER_CPU_LIMIT,
      raw: process.cpuUsage(),
    },
    eventLoop: {
      lagMs: parseFloat((eventLoopHistogram.mean / 1e6).toFixed(2)),
      lagP99Ms: parseFloat((eventLoopHistogram.percentile(99) / 1e6).toFixed(2)),
      lagMaxMs: parseFloat((eventLoopHistogram.max / 1e6).toFixed(2)),
    },
    connections: {
      active: activeConnections,
    },
  })
})

// --- Development Only Endpoints ---
if (NODE_ENV === 'development') {
  // Interface for the /api/dev/generate-token request body
  interface GenerateTokenRequestBody {
    sub?: string // userId
    orgId?: string
    venueId?: string
    role: StaffRole
    expiresIn?: StringValue // e.g., '1h', '7d'
  }

  const generateTestToken = (payloadOverride: Partial<AvoqadoJwtPayload>, expiresIn?: StringValue): string => {
    const defaultPayload: AvoqadoJwtPayload = {
      sub: payloadOverride.sub || 'dev-user-id',
      orgId: payloadOverride.orgId || 'dev-org-id',
      venueId: payloadOverride.venueId || 'dev-venue-id',
      role: payloadOverride.role || StaffRole.VIEWER, // Default to a basic role
      // iat, exp will be added by jwt.sign
    }

    const payload: AvoqadoJwtPayload = { ...defaultPayload, ...payloadOverride }
    const signOptions: jwt.SignOptions = {
      expiresIn: expiresIn || '1d', // Default to 1 day for dev tokens
    }

    return jwt.sign(payload, ACCESS_TOKEN_SECRET, signOptions)
  }

  app.post('/api/dev/generate-token', (req: ExpressRequest, res: ExpressResponse, next: NextFunction) => {
    try {
      const { sub, orgId, venueId, role, expiresIn } = req.body as GenerateTokenRequestBody
      const correlationId = (req as any).correlationId || 'N/A'
      logger.warn(`Development endpoint /api/dev/generate-token accessed.`, { correlationId })

      if (!role || !Object.values(StaffRole).includes(role)) {
        return res.status(400).json({ message: 'Invalid or missing role.' })
      }

      const token = generateTestToken({ sub, orgId, venueId, role }, expiresIn)
      logger.info(`Generated test token for role: ${role}`, { correlationId })
      return res.status(200).json({ token })
    } catch (error) {
      next(error)
    }
  })
  logger.warn('Development endpoint /api/dev/generate-token is ENABLED.')
}

// --- Global Error Handling Middleware ---
// This must be the last middleware added to the app.
export function globalErrorHandler(err: Error, req: ExpressRequest, res: ExpressResponse, _next: NextFunction) {
  // If a response has already started, don't write a second time. The express-async-errors
  // patch (imported above) now auto-forwards LATE rejections to this handler — including the
  // rare "respond-then-reject" shape where a handler already sent a response and its trailing
  // async work then rejects. Delegate to Express's default finalhandler, which safely aborts,
  // instead of throwing ERR_HTTP_HEADERS_SENT on a second res.status().json().
  if (res.headersSent) {
    return _next(err)
  }

  const correlationId = (req as any).correlationId || 'N/A'

  // Codex R12-2: la violación del CHECK `*PaymentConfig_slots_distintos` (respaldo de concurrencia de los escritores de slots)
  // llega como error crudo de Prisma; se traduce aquí, UNA vez para todos los escritores HTTP, al mismo 400 + código que
  // devuelven los que validan antes de escribir — nunca un 500 anónimo (CI 16-sep-2026, `angelpay-full-setup`).
  if (esViolacionDeSlotsDistintos(err)) {
    err = new BadRequestError(MENSAJE_AFILIACION_EN_VARIOS_SLOTS, AFILIACION_EN_VARIOS_SLOTS)
  }

  // Plan 5 (D5): el trigger de "Product" rechaza borrar de verdad un producto con ventas. Hoy ninguna ruta llega (los borrados
  // duros de demo quitan antes las órdenes); si una futura llega, responde 409 con su mensaje, nunca un 500 anónimo.
  if (esProductoConVentas(err)) {
    err = new ConflictError(MENSAJE_PRODUCTO_CON_VENTAS, PRODUCTO_CON_VENTAS_NO_SE_BORRA)
  }

  // hz:fa9494ad:D11: el EXCLUDE de la cita (la misma persona del equipo en dos citas que se cruzan) frenó una escritura que la
  // revisión de disponibilidad dejó pasar: 409 con su texto, nunca un 500 que el POS trataría como «no sabemos si se guardó».
  if (esChoqueDeEspecialista(err)) {
    err = new ConflictError(MENSAJE_CHOQUE_DE_ESPECIALISTA, CHOQUE_DE_ESPECIALISTA)
  }

  // hz:f26b3afc:D5: la base rechaza que un usuario demo (contraseña pública) quede en un negocio real, venga del SUPERADMIN,
  // del panel o de cualquier camino que escriba membresías: 400 con su motivo, nunca un 500 anónimo.
  err = comoErrorDeUsuarioDemo(err)

  // hz:ddfcd1d0:D5 (B): la base niega una venta nueva en una sucursal con las ventas apagadas. La extensión del cliente ya lo traduce
  // en cada escritura de `Order`; aquí queda la red para un INSERT por SQL crudo: el mismo 403 VENUE_SALES_DISABLED.
  err = comoErrorDeVentasApagadas(err) as Error

  // D9 (26-oct): la cuenta o la mesa cambiaron en el mismo instante (`lockTableOrderScope`); se resuelve reintentando. Por las
  // rutas sin protocolo de operación salía 500 anónimo. 503 y no 409: las apps ya tratan un 5xx/503 como «reintenta» o lo
  // encolan, y un 409 haría rendirse a la cancelación durable de ANDROID. Sin `Retry-After` (OkHttp reenvía solo con 0).
  if (err instanceof OrderTableTopologyChanged) {
    err = new ServiceUnavailableError(
      'La cuenta o la mesa cambiaron en ese mismo momento. Intenta de nuevo.',
      'ORDER_TABLE_TOPOLOGY_CHANGED',
    )
  }

  const bodyParseError = err as Error & { status?: number; type?: string; body?: unknown }

  if (bodyParseError.status === 413 && bodyParseError.type === 'entity.too.large') {
    logger.warn(`Request body exceeds size limit, CorrelationID: ${correlationId}`, { statusCode: 413, correlationId })
    return res.status(413).json({ message: 'La solicitud excede el tamaño máximo permitido.', code: 'PAYLOAD_TOO_LARGE' })
  }

  if (isJsonBodyParseError(bodyParseError)) {
    // 5a: nunca el mensaje del parser: V8 copia un pedazo del cuerpo (un secret sin comillas, una contraseña) y aquí terminaba en el
    // log. El nombre del error, el status, el correlationId y la ruta (ya saneada) bastan para buscarlo.
    logger.warn(`Invalid JSON body, CorrelationID: ${correlationId}`, {
      name: bodyParseError.name,
      statusCode: 400,
      correlationId,
      request: {
        method: req.method,
        url: redactUrlSecrets(req.originalUrl),
        ip: req.ip,
      },
    })

    return res.status(400).json({
      message: 'JSON inválido en el cuerpo de la solicitud.',
      ...(NODE_ENV === 'development' && { errorName: bodyParseError.name }),
    })
  }

  // Tarjetas de regalo: el POS muestra `message` tal cual y decide por `code`. Los datos extra («quedan $X», el tope)
  // van al MISMO nivel (contrato del índice) y TAMBIÉN en `details` (A2: `GiftCardError` extiende `AppError` con el extra
  // en `details`). Va antes de la rama de `AppError`, que sólo los pondría en `details`; nunca pisan `message` ni `code`.
  if (err instanceof GiftCardError) {
    logger.warn(`GiftCardError ${err.code}: ${err.message}, StatusCode: ${err.statusCode}, CorrelationID: ${correlationId}`, {
      code: err.code,
      statusCode: err.statusCode,
      correlationId,
      request: { method: req.method, url: redactUrlSecrets(req.originalUrl), ip: req.ip },
    })
    const extra =
      err.details && typeof err.details === 'object' && !Array.isArray(err.details) ? (err.details as Record<string, unknown>) : undefined
    return res.status(err.statusCode).json({ ...(extra ?? {}), message: err.message, code: err.code, ...(extra ? { details: extra } : {}) })
  }

  if (err instanceof AppError) {
    // 4xx operational errors are client-side "fail" outcomes (bad input, not found,
    // unauthorized) — expected, not backend faults — so log them as warnings to keep
    // error alerting focused on real 5xx server problems.
    const logLevel = err.isOperational && err.statusCode >= 400 && err.statusCode < 500 ? 'warn' : 'error'
    logger[logLevel](`AppError: ${err.message}, StatusCode: ${err.statusCode}, CorrelationID: ${correlationId}`, {
      name: err.name,
      statusCode: err.statusCode,
      isOperational: err.isOperational,
      stack: NODE_ENV === 'development' ? err.stack : undefined, // Only send stack in dev
      correlationId,
      request: {
        method: req.method,
        url: redactUrlSecrets(req.originalUrl),
        ip: req.ip,
      },
    })
    return res.status(err.statusCode).json({
      message: err.message,
      ...(err.code && { code: err.code }), // Include error code if present (Stripe/GitHub pattern)
      ...(err.details !== undefined && { details: err.details }),
      ...(NODE_ENV === 'development' && { errorName: err.name }),
    })
  }

  // For non-operational errors or built-in errors
  logger.error(`Unexpected Error: ${err.message}, CorrelationID: ${correlationId}`, {
    name: err.name,
    message: err.message,
    stack: err.stack, // Log stack for all unexpected errors
    correlationId,
    isOperational: false,
    request: {
      method: req.method,
      url: redactUrlSecrets(req.originalUrl),
      ip: req.ip,
    },
  })

  if (NODE_ENV === 'development') {
    return res.status(500).json({
      message: err.message,
      errorName: err.name,
      stack: err.stack,
    })
  }

  return res.status(500).json({
    message: 'Ocurrió un error inesperado en el servidor.',
  })
}

app.use(globalErrorHandler)

export default app
