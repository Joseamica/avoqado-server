import { z } from 'zod'
import dotenv from 'dotenv'
import logger from './logger'
import { revisarConfiguracionCritica } from './configCheck'
import { dropEmptyValues, fechaDeCalendario } from './envHelpers'

// Load .env file FIRST (before any validation)
dotenv.config()

// ============================================================================
// Environment Variable Schema (Zod)
// ============================================================================
// This schema validates ALL environment variables at startup.
// If any required variable is missing or invalid, the app will NOT start.
//
// Pattern: "Fail Fast" - catch configuration errors immediately, not at runtime
// ============================================================================

const envSchema = z.object({
  // ─────────────────────────────────────────────────────────────────────────
  // CORE APPLICATION
  // ─────────────────────────────────────────────────────────────────────────
  NODE_ENV: z.enum(['development', 'staging', 'production', 'demo', 'test']).default('development'),
  PORT: z.coerce.number().default(3000),
  BASE_URL: z.string().url().optional(),
  FRONTEND_URL: z.string().url().default('http://localhost:5173'),

  // ─────────────────────────────────────────────────────────────────────────
  // DATABASE (REQUIRED)
  // ─────────────────────────────────────────────────────────────────────────
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  TEST_DATABASE_URL: z.string().optional(),

  // ─────────────────────────────────────────────────────────────────────────
  // AUTHENTICATION (REQUIRED)
  // ─────────────────────────────────────────────────────────────────────────
  ACCESS_TOKEN_SECRET: z.string().min(16, 'ACCESS_TOKEN_SECRET must be at least 16 characters'),
  // Sólo mientras dura un cambio de `ACCESS_TOKEN_SECRET`: con ella se LEE lo que ya salió firmado (`utils/llavesParaLeer.ts`); no da acceso.
  ACCESS_TOKEN_SECRET_ANTERIOR: z.string().min(16, 'ACCESS_TOKEN_SECRET_ANTERIOR must be at least 16 characters').optional(),
  REFRESH_TOKEN_SECRET: z.string().optional(),
  SESSION_SECRET: z.string().min(16, 'SESSION_SECRET must be at least 16 characters'),
  COOKIE_SECRET: z.string().min(16, 'COOKIE_SECRET must be at least 16 characters'),
  JWT_SECRET: z.string().optional(), // Legacy alias for ACCESS_TOKEN_SECRET
  OTP_PEPPER: z.string().min(16), // Server secret peppering WhatsApp/email login OTP hashes

  // Sesiones revocables — Parte A, Task 9: llave AES-256-GCM (hex de 32 bytes) que cifra
  // el sucesor del refresh token durante la ventana de retransmisión de 60 s
  // (`RefreshGrant.successorEnc`). Vive FUERA de Postgres a propósito — ver
  // `src/services/auth/successorCrypto.ts`. OPCIONAL: si falta, ningún entorno se cae al
  // arrancar; simplemente no se guarda sucesor cifrado y un reintento de refresh se trata
  // como reutilización real (el comportamiento de hoy, sin esta tarea).
  // 🔴 [Auditoria Task 9, hallazgo critico] `.length(64, ...)` solo contaba caracteres — un
  // valor de 64 chars con una letra fuera de [0-9a-f] pasaba Zod, el servidor arrancaba
  // normal, y `Buffer.from(hex, 'hex')` trunca en el primer byte invalido produciendo una
  // llave de longitud arbitraria: `crypto.createCipheriv` lanza SIN captura en cada rotacion
  // de refresh de TODA la plataforma, no solo en la retransmision. El `.regex` cierra eso en
  // el arranque, donde Zod ya prometia validar el formato pero no lo hacia.
  SESSION_SUCCESSOR_ENC_KEY: z
    .string()
    .length(64, 'SESSION_SUCCESSOR_ENC_KEY debe ser hex de 32 bytes (64 chars)')
    .regex(/^[0-9a-f]{64}$/i, 'SESSION_SUCCESSOR_ENC_KEY debe ser hex de 32 bytes (64 chars)')
    .optional(),

  // ─────────────────────────────────────────────────────────────────────────
  // INFRASTRUCTURE
  // ─────────────────────────────────────────────────────────────────────────
  RABBITMQ_URL: z.string().min(1, 'RABBITMQ_URL is required for POS integration'),
  REDIS_URL: z.string().optional(),

  // ─────────────────────────────────────────────────────────────────────────
  // SESSION CONFIGURATION
  // ─────────────────────────────────────────────────────────────────────────
  SESSION_TABLE_NAME: z.string().default('user_sessions'),
  SESSION_COOKIE_NAME: z.string().default('avoqado.sid'),
  SESSION_MAX_AGE_MS: z.coerce.number().default(24 * 60 * 60 * 1000), // 1 day

  // ─────────────────────────────────────────────────────────────────────────
  // REQUEST LIMITS
  // ─────────────────────────────────────────────────────────────────────────
  BODY_JSON_LIMIT: z.string().default('1mb'),
  BODY_URLENCODED_LIMIT: z.string().default('5mb'),

  // ─────────────────────────────────────────────────────────────────────────
  // THIRD-PARTY SERVICES (Optional - validated if present)
  // ─────────────────────────────────────────────────────────────────────────

  // Stripe
  STRIPE_SECRET_KEY: z.string().startsWith('sk_').optional(),
  STRIPE_PUBLISHABLE_KEY: z.string().startsWith('pk_').optional(),
  STRIPE_WEBHOOK_SECRET: z.string().startsWith('whsec_').optional(),

  // Planes libres C2 (r11 #3, r13 #3): el participante SPEI (código del CEP de Banxico) de la cuenta de Avoqado de donde salen las
  // devoluciones de los abonos. Sin él no se reserva ni se toma una devolución (503 FALTA_BANCO_DE_AVOQADO), y una salida que llega
  // sin él (o de otro banco) se guarda igual y abre su caso de revisión. Un valor que no es ^[0-9]{4,5}$ cuenta como faltante (no tumba
  // el arranque por una variable opcional).
  SPEI_BANCO_DE_AVOQADO: z.string().optional(),

  // OpenAI
  OPENAI_API_KEY: z.string().optional(),

  // Resend (Email)
  RESEND_API_KEY: z.string().optional(),
  // Correos de los 30 días de prueba (hz:7ec64f51:D3): sólo a los negocios dados de alta desde este día (`YYYY-MM-DD`, en la zona de cada
  // uno). Sin ella, o mal escrita, no sale ninguno; mal escrita además lo grita en el log, sin tumbar el arranque.
  CORREOS_DE_LA_PRUEBA_DESDE: z
    .string()
    .optional()
    .transform(valor => {
      const fecha = valor ? fechaDeCalendario(valor) : null
      if (valor && !fecha) logger.error(`🔴 CORREOS_DE_LA_PRUEBA_DESDE=«${valor}» no es una fecha YYYY-MM-DD: esos correos quedan apagados`)
      return fecha ?? undefined
    }),
  EMAIL_FROM: z.string().optional(),
  // Carril de campañas de correo a clientes (Fase 1A): dirección FIJA del subdominio de
  // marketing. Vive separada de OTP/recibos (EMAIL_FROM) a propósito — un venue que abusa del
  // envío masivo daña la reputación de @promos, nunca la de las transaccionales. El SERVICIO
  // (marketingSender.ts) es el único que la lee; el llamador nunca construye el remitente.
  MARKETING_FROM_EMAIL: z.string().default('promos@promos.avoqado.io'),
  // Tope mensual de correos de campaña por venue (spec §cuota: default 2,000). Hoy es GLOBAL
  // para todos los venues; el ajuste por venue «sólo superadmin» llega en la Fase 1C. Lo lee
  // `campaignEnqueue.service.ts` y se lo pasa a `reservarCuota`, que rechaza un tope que no
  // sea entero ≥ 0 — por eso el default vive AQUÍ y no como `??` en el llamador: sin esta
  // línea `env.MARKETING_MONTHLY_QUOTA` es `undefined` y NINGÚN encolado pasa la reserva.
  MARKETING_MONTHLY_QUOTA: z.coerce.number().int().min(0).default(2000),
  // Job del carril de envío (Fase 1A, Task 8). El spec pide ~3,000 correos/hora para TODO
  // el subdominio de marketing; el job corre cada 5 minutos (12 ticks/hora), así que
  // 3000 / 12 = 250 por tick es lo que da ese ritmo. 🔴 Costo declarado (heredado de T6):
  // `reclamarLote` bloquea, mientras dura la sentencia, hasta `lotePorVenue × (venues con
  // pendientes)` filas — subir este número sube directamente cuántas filas quedan bajo
  // lock por tick, no sólo cuántas se reclaman.
  MARKETING_TOPE_GLOBAL_POR_TICK: z.coerce.number().int().min(0).default(250),
  // Tope POR VENUE de lo que un solo tick reclama de un mismo negocio — es lo que da el
  // reparto justo entre venues (`repartirEquitativo`, T6): con esto, una campaña de 10,000
  // clientes de un venue no acapara el lote y mata de hambre a los demás. El spec fija 50.
  MARKETING_LOTE_POR_VENUE: z.coerce.number().int().min(1).default(50),
  // Apagador de emergencia del carril de campañas: con 'true' el job NO reclama nada (ni
  // una consulta) — para cortar en caliente si una campaña se descontrola (rebotes,
  // configuración mala) sin tener que redeployar. String, no boolean-transform: sólo el
  // job lo compara contra 'true', y así queda simétrico con DISABLE_RABBITMQ
  // (`src/server.ts`), que usa el mismo criterio.
  MARKETING_KILL_SWITCH: z.string().optional(),
  // ── CRM propio · fase 2 (correo). Las campañas de PLATAFORMA (Avoqado a sus prospectos, clientes y usuarios) salen por
  // su propio subdominio, aparte del de las campañas de los negocios. `MARKETING_KILL_SWITCH` las apaga también.
  CRM_CAMPAIGN_FROM: z.string().default('Avoqado <novedades@novedades.avoqado.io>'),
  CRM_CAMPAIGN_REPLY_TO: z.string().default('hola@avoqado.io'),
  // Primeros intentos por día (hora de Ciudad de México): calentamiento del subdominio. Se sube a mano.
  // 50 por omisión (3-nov, cupo de Resend): el plan gratis da 100 correos al día a TODO el servidor (login, recibos, avisos).
  // 🔴 `.catch(50)` (Ruling 3): uno mal escrito («1,000», «mil») vale el default seguro en vez de hacer `process.exit` de TODA la API.
  CRM_CAMPAIGN_DAILY_CAP: z.coerce.number().int().min(0).default(50).catch(50),
  // Correos de los anuncios de plataforma por día UTC (el día de Resend). 40 deja 60 de los 100 del plan gratis al login,
  // los recibos y los avisos; con Resend de pago se sube aquí. `.catch(40)`: uno mal escrito nunca tumba el arranque.
  ANNOUNCEMENT_EMAIL_DAILY_CAP: z.coerce.number().int().min(0).default(40).catch(40),
  // El cupo de la cuenta de Resend, para cuando cambie el plan (gratis: 100 al día y 3,000 al mes). Al 80 % se avisa y, con el
  // del día, se pausan las campañas del CRM. 🔴 Texto opcional a propósito (Ruling 3): se valida donde se usa
  // (`services/email/resendQuota.ts`, desde `process.env`); uno mal escrito vale el del plan gratis y nunca tumba el arranque.
  RESEND_DAILY_QUOTA: z.string().optional(),
  RESEND_MONTHLY_QUOTA: z.string().optional(),
  // 🔴 Fuera de producción sólo sale correo a estas direcciones (lista separada por comas, en minúsculas). Vacía = no sale
  // nada: la base local trae correos de gente real. Se lee EN CADA ENVÍO desde `process.env`
  // (`services/crm/email/testAllowlist.ts`), no de este objeto congelado: aquí queda declarada y documentada.
  CRM_CORREO_PRUEBAS: z.string().optional(),
  // Gmail del vendedor (app OAuth de Google «External»). Sin las cuatro, «Mi Gmail» dice «Falta configurar la app de
  // Google» y nada truena. La llave es PROPIA de esta integración: hex de 32 bytes (`openssl rand -hex 32`).
  // 🔴 Texto opcional SIN `.url()` ni `.length(64)` a propósito (Ruling 3): una mal escrita haría `process.exit` de TODA la
  // API. La URI (http/https) y la llave (64 hex) se validan donde se usan: `services/crm/email/gmailOAuth.service.ts`.
  CRM_GMAIL_CLIENT_ID: z.string().optional(),
  CRM_GMAIL_CLIENT_SECRET: z.string().optional(),
  CRM_GMAIL_REDIRECT_URI: z.string().optional(),
  CRM_GMAIL_TOKEN_KEY: z.string().optional(),
  ORDER_NOTIFICATIONS_EMAIL: z.string().email().optional(),
  // Recipient for the weekly "new activated/paid venues" report (see
  // jobs/weekly-new-customers-report.job.ts). Unset = job logs a warning and
  // skips sending — never silently emails nowhere or to a wrong address.
  WEEKLY_NEW_CUSTOMERS_REPORT_EMAIL: z.string().email().optional(),
  // Recipient of ops alerts that must NOT depend on the log pipeline (Better Stack was blind
  // for a day on 2026-09-03/04 and a locked PAX went unnoticed for 3 hours). Unset = the
  // alert is log-only (warned once per process). See services/alerts/opsAlert.service.ts.
  OPS_ALERT_EMAIL: z.string().email().optional(),

  // Blumon Payment SDK
  USE_BLUMON_MOCK: z
    .string()
    .transform(val => val === 'true')
    .default('true'),
  BLUMON_MASTER_USERNAME: z.string().optional(),
  BLUMON_MASTER_PASSWORD: z.string().optional(),
  BLUMON_KYC_EMAILS: z.string().optional(), // Comma-separated emails for KYC document delivery

  // External bank balance provider — one shared broker login
  // across all Avoqado sucursales; each sucursal is its own `negocio`.
  // 🔴 El default DEBE ser producción. Antes era 'https://api.qpaydev.xyz' — el entorno DEV del
  // proveedor — así que borrar esta variable en Render mandaba producción a dev EN SILENCIO
  // (cobros contra el ambiente equivocado, sin un solo error). El fallback tiene que fallar
  // hacia el lado seguro. No se hace `required`: un parseo fallido hace `process.exit(1)` y
  // tumbaría TODA la API por una variable de una sola feature. Ver EXTERNAL_BANK_DEV_HOSTS abajo.
  EXTERNAL_BANK_API_BASE: z.string().url().optional().default('https://api.quarkpayments.mx'),
  EXTERNAL_BANK_MG_PLATFORM: z.string().optional().default('MERCHANT'),
  EXTERNAL_BANK_MG_PLATFORM_CLIENT: z.string().optional().default('PWA'),
  EXTERNAL_BANK_EMAIL: z.string().optional(),
  EXTERNAL_BANK_PASSWORD: z.string().optional(),

  // ── Uber Eats Marketplace (integración directa) ────────────────────────────
  // Llave con la que Uber firma los webhooks entrantes (header X-Uber-Signature).
  // 🔴 NO es el client secret de la app: es la "Signing Key" dedicada que se
  // registra en el dashboard al dar de alta el webhook con Basic HMAC.
  // Opcional a propósito: un venue sin Uber no debe impedir que arranque la API
  // (mismo criterio que EXTERNAL_BANK_*). El verificador falla claro si falta.
  UBER_WEBHOOK_SIGNING_KEY: z.string().optional(),

  /// DiDi Food — `app_secret` de la app. Firma los webhooks: `MD5(cuerpo crudo + secreto)`.
  /// Hay uno por app, y las apps de prueba y producción tienen secretos distintos.
  DIDI_APP_SECRET_SANDBOX: z.string().optional(),
  DIDI_APP_SECRET_PRODUCTION: z.string().optional(),
  // Rotación: Uber ofrece Secondary Signing Key nativa. Si está presente, el
  // webhook acepta CUALQUIERA de las dos durante la ventana de rotación.
  UBER_WEBHOOK_SIGNING_KEY_SECONDARY: z.string().optional(),

  // Ambiente de Uber. Decide el PAR de hosts (login↔api), que es INSEPARABLE:
  // SANDBOX ⇒ sandbox-login + test-api · PRODUCTION ⇒ auth + api.
  // Default SANDBOX a propósito: equivocarse hacia producción toca comercios reales.
  UBER_ENVIRONMENT: z.enum(['SANDBOX', 'PRODUCTION']).default('SANDBOX'),

  // Credenciales OAuth de la app (client_credentials). Distintas por ambiente: la
  // app de prueba y la de producción son DOS apps con DOS secrets.
  UBER_CLIENT_ID_SANDBOX: z.string().optional(),
  UBER_CLIENT_SECRET_SANDBOX: z.string().optional(),
  UBER_CLIENT_ID_PRODUCTION: z.string().optional(),
  UBER_CLIENT_SECRET_PRODUCTION: z.string().optional(),

  // 🔴 Candado de escrituras (default-deny). CSV de store_id que ADMITEN escritura.
  // Vacío o ausente ⇒ CERO escrituras. Nació del incidente del 2026-08-17, cuando un
  // token de sandbox modificó el menú EN VIVO de un restaurante real.
  UBER_WRITABLE_STORE_IDS_SANDBOX: z.string().optional(),
  UBER_WRITABLE_STORE_IDS_PRODUCTION: z.string().optional(),

  // ── Rappi (segundo canal directo de reparto) ──────────────────────────────────────
  RAPPI_ENVIRONMENT: z.enum(['SANDBOX', 'PRODUCTION']).default('SANDBOX'),
  RAPPI_CLIENT_ID_SANDBOX: z.string().optional(),
  RAPPI_CLIENT_SECRET_SANDBOX: z.string().optional(),
  RAPPI_CLIENT_ID_PRODUCTION: z.string().optional(),
  RAPPI_CLIENT_SECRET_PRODUCTION: z.string().optional(),
  /** País del host de producción (el de México se escribe `services.mxgrability.rappi.com`). */
  RAPPI_COUNTRY: z.string().default('MX'),
  /**
   * JSON `{ "NEW_ORDER": "secreto", "PING": ["viejo","nuevo"], … }` — 🔴 Rappi da UN secreto
   * POR EVENTO (11), no uno por integración, y se rotan por separado. Once variables sueltas
   * se desincronizarían a la primera rotación; ilegible ⇒ cero secretos ⇒ nada se acepta.
   */
  RAPPI_WEBHOOK_SECRETS: z.string().optional(),
  /** Tiendas donde SÍ se puede escribir. Vacía = ninguna (el candado del incidente 2026-08-17). */
  RAPPI_WRITABLE_STORE_IDS_SANDBOX: z.string().optional(),
  RAPPI_WRITABLE_STORE_IDS_PRODUCTION: z.string().optional(),
  /**
   * Sondeo de pedidos por tienda cada 45 s (`jobs/rappi-order-poll.job.ts`): la red por si se pierde un aviso NEW_ORDER.
   * APAGADO por default; sólo `"true"` lo prende. 🔴 Prendido en EXACTAMENTE un servidor por integración —el que recibe sus
   * webhooks, con su base—: el GET pasa los pedidos de READY a SENT, y dos servidores sondeando se roban los pedidos
   * (`.claude/rules/una-sola-instancia.md`).
   */
  RAPPI_ORDER_POLL_ENABLED: z
    .string()
    .transform(val => val === 'true')
    .default('false'),
  // Self-onboarding (spec 2026-09-29). La llave firma el enlace y cifra el id_token del comercio;
  // sin ella el FLUJO se niega a arrancar (igual que Uber con UBER_WEBHOOK_SIGNING_KEY), no el proceso.
  // 🔴 Las seis de este bloque (hasta `RAPPI_WEBHOOK_BASE_URL`) son `z.string().optional()` a propósito: un fallo de
  // este parseo hace `process.exit` de TODA la API, y una variable de una función opcional no puede tumbarla. La
  // validación (URL http(s), barra final, largo de la llave) vive donde se USAN: `rappi.client.ts` y el flujo de conexión.
  RAPPI_CONNECT_SIGNING_KEY: z.string().optional(),
  RAPPI_OAUTH_REDIRECT_BASE: z.string().optional(),
  // Client ID del login del dueño: lo crea Rappi al activar Self Onboarding y NO es el de la integración (14-oct).
  RAPPI_SELF_ONBOARDING_CLIENT_ID_SANDBOX: z.string().optional(),
  RAPPI_SELF_ONBOARDING_CLIENT_ID_PRODUCTION: z.string().optional(),
  // ⚠️ Host de los endpoints de self-onboarding. OPCIONAL: sin ella se usa `hostDeLoginRappi` (`rappi.http.ts`, el dominio
  // nuevo): en DEV `api.dev.rappi.com` (el que usa la doc; el login ahí se midió el 20-oct) y, en PRODUCTION de México,
  // `api.rappi.com.mx`, que sólo lo confirma la documentación de Rappi (no se ha medido). Otro país en PRODUCTION lanza. La variable
  // sólo SUSTITUYE ese host.
  RAPPI_SELF_ONBOARDING_API_BASE: z.string().optional(),
  // Base pública de NUESTROS webhooks (la URL que se le registra a Rappi en add-stores).
  RAPPI_WEBHOOK_BASE_URL: z.string().optional(),

  // Base pública para la URL de retorno del OAuth de Uber (sin barra final). En local
  // es el túnel de ngrok; en prod, https://api.avoqado.io. Debe coincidir EXACTAMENTE
  // con lo registrado en el dashboard de Uber, y ser la misma al pedir y al canjear.
  // Si falta, se deduce del request — frágil detrás de proxy, por eso se prefiere explícita.
  UBER_OAUTH_REDIRECT_BASE: z.string().optional(),

  // Llave dedicada (hex 32 bytes) para cifrar el refreshToken de conexiones bancarias (AES-256-GCM).
  FINANCIAL_CONNECTION_KEY: z.string().length(64, 'FINANCIAL_CONNECTION_KEY debe ser hex de 32 bytes (64 chars)').optional(),

  // Mercado Pago — Marketplace (Split Payments via Checkout Bricks)
  // CLIENT_ID = "Número de aplicación" from MP DevPanel; CLIENT_SECRET lives in
  // Credenciales de producción (applies to both test and prod — same value).
  MP_CLIENT_ID: z.string().min(1, 'MP_CLIENT_ID es requerido').optional(),
  MP_CLIENT_SECRET: z.string().min(1, 'MP_CLIENT_SECRET es requerido').optional(),
  MP_REDIRECT_URI: z.string().url('MP_REDIRECT_URI debe ser una URL válida').optional(),
  MP_WEBHOOK_SECRET: z.string().min(1, 'MP_WEBHOOK_SECRET es requerido').optional(),
  MP_PUBLIC_KEY_TEST: z.string().min(1).optional(),
  MP_PUBLIC_KEY_PROD: z.string().min(1).optional(),
  MP_ACCESS_TOKEN_TEST: z.string().min(1).optional(),
  // 32-byte hex (64 chars) AES-256-GCM key encrypting MP seller refresh+access
  // tokens at rest. ROTATE-SEPARATELY from JWT_SECRET and GOOGLE_CALENDAR_TOKEN_KEY.
  MERCADO_PAGO_TOKEN_KEY: z.string().length(64, 'MERCADO_PAGO_TOKEN_KEY debe ser hex de 32 bytes (64 chars)').optional(),
  // Conector de pases (TotalPass/Wellhub). Llave AES de 32 bytes en hex para la place_api_key de cada sucursal.
  AGGREGATOR_TOKEN_KEY: z.string().length(64, 'AGGREGATOR_TOKEN_KEY debe ser hex de 32 bytes (64 chars)').optional(),
  // Conector Shopify (spec 2026-10-07). Llave AES de 32 bytes en hex para el token de cada tienda. Opcional: sin ella el
  // conector no cifra ni descifra, y ninguna otra parte de la API se entera.
  SHOPIFY_TOKEN_KEY: z.string().length(64, 'SHOPIFY_TOKEN_KEY debe ser hex de 32 bytes (64 chars)').optional(),
  // Tarjetas de regalo (spec 2026-10-14 § 4.1). Dos llaves PROPIAS, hex de 32 bytes: cifrar el código (AES-256-GCM,
  // `createTokenCipher`) y su huella de búsqueda (HMAC-SHA256). Opcionales: sin ellas la función se apaga con
  // GIFT_CARD_KEYS_MISSING y nada más de la API se entera. Rotar la de HMAC deja de encontrar las tarjetas emitidas.
  GIFT_CARD_CODE_KEY: z.string().length(64, 'GIFT_CARD_CODE_KEY debe ser hex de 32 bytes (64 chars)').optional(),
  GIFT_CARD_HMAC_KEY: z.string().length(64, 'GIFT_CARD_HMAC_KEY debe ser hex de 32 bytes (64 chars)').optional(),
  // Huella en lugar del PIN (hz:45c542ef:D1). Llave PROPIA, hex de 32 bytes: cifra las plantillas del dedo y la llave de alta.
  // Opcional: sin ella las rutas `/dactilar` contestan 422 HUELLA_NO_DISPONIBLE y nada más de la API se entera. El `.regex`
  // cierra lo que `.length` no ve (ver SESSION_SUCCESSOR_ENC_KEY arriba): 64 caracteres con uno que no es hex dan otra llave.
  DACTILAR_PLANTILLA_KEY: z
    .string()
    .length(64, 'DACTILAR_PLANTILLA_KEY debe ser hex de 32 bytes (64 chars)')
    .regex(/^[0-9a-f]{64}$/i, 'DACTILAR_PLANTILLA_KEY debe ser hex de 32 bytes (64 chars)')
    .optional(),
  // App «Avoqado – Piloto» (custom distribution): Dev Dashboard de Shopify → la app → Credentials.
  SHOPIFY_PILOTO_CLIENT_ID: z.string().min(1, 'SHOPIFY_PILOTO_CLIENT_ID no puede ir vacío').optional(),
  SHOPIFY_PILOTO_CLIENT_SECRET: z.string().min(1, 'SHOPIFY_PILOTO_CLIENT_SECRET no puede ir vacío').optional(),
  // App pública (Fase 5).
  SHOPIFY_PUBLICA_CLIENT_ID: z.string().min(1, 'SHOPIFY_PUBLICA_CLIENT_ID no puede ir vacío').optional(),
  SHOPIFY_PUBLICA_CLIENT_SECRET: z.string().min(1, 'SHOPIFY_PUBLICA_CLIENT_SECRET no puede ir vacío').optional(),
  // Fase 1: dominios *.myshopify.com que pueden conectar, separados por coma. Otra tienda recibe 409 SHOPIFY_SOLO_PILOTO.
  SHOPIFY_PILOTO_SHOPS: z.string().optional(),
  // Llave de Avoqado como integrador de TotalPass (portal developers.totalpass.com). Secreta.
  TOTALPASS_PARTNER_API_KEY: z.string().min(1).optional(),
  TOTALPASS_BOOKING_API_URL: z.string().url().default('https://booking-api.totalpass.com'),
  TOTALPASS_CHECKIN_API_URL: z.string().url().default('https://gym-service-api.totalpass.com'),
  MP_API_BASE_URL: z.string().url().default('https://api.mercadopago.com'),
  MP_AUTH_BASE_URL: z.string().url().default('https://auth.mercadopago.com.mx'),
  // When 'true', append ?test_token=true to /oauth/token so MP emits sandbox
  // tokens (TEST-prefix). Required for any e2e validation with MP test_users
  // in MLM; otherwise marketplace OAuth silently emits APP_USR- tokens and
  // payments fail with code 2034. Default unset / false in prod.
  MP_SANDBOX_MODE: z.enum(['true', 'false']).optional(),

  // ==========================================
  // Apple Wallet — credencial de cliente (Plan A)
  // ==========================================
  // 🔴 TODAS opcionales a propósito. Si se declaran requeridas, cualquier entorno
  // sin certificado — CI, la máquina de otro desarrollador, los tests — muere al
  // importar este archivo, porque un parseo fallido hace `process.exit(1)` y se
  // lleva la API entera (pagos, POS, órdenes) por una tarjeta de lealtad.
  // La ausencia se maneja al firmar: `walletSigningAvailable()` lo reporta y el
  // endpoint responde un error entendible en vez de tronar.
  //
  // 🔴 PEM, no .p12: `passkit-generator` pide el certificado y la llave POR
  // SEPARADO. Pasarle un .p12 falla con un error de OpenSSL que no dice cuál de
  // las dos piezas estaba mal. Conversión en el Plan A, Tarea 0.
  APPLE_PASS_TYPE_ID: z.string().optional(), // pass.io.avoqado.loyalty
  APPLE_TEAM_ID: z.string().optional(),
  APPLE_PASS_CERT_PEM_BASE64: z.string().optional(), // pass-cert.pem en base64
  APPLE_PASS_KEY_PEM_BASE64: z.string().optional(), // pass-key.pem en base64
  APPLE_PASS_KEY_PASSWORD: z.string().optional(), // la puesta al exportar la llave
  APPLE_WWDR_PEM_BASE64: z.string().optional(), // wwdr.pem (G4) en base64

  // ==========================================
  // Google Wallet — la misma tarjeta, para Android (fase C)
  // ==========================================
  // 🔴 Opcionales por la MISMA razón que las de Apple: un parseo fallido hace
  // `process.exit(1)` al importar este archivo y se lleva la API entera —pagos, POS,
  // órdenes— por una tarjeta de lealtad. La ausencia se reporta en
  // `googleWalletAvailable()` y el endpoint responde algo entendible.
  GOOGLE_WALLET_ISSUER_ID: z.string().optional(), // 3388000000023181777
  // 🔴 Normalmente VACÍA: la cuenta de servicio de Firebase que el server ya carga
  // (`FIREBASE_SERVICE_ACCOUNT_BASE64`) es la que está registrada como Developer en la
  // consola de Wallet. Esta variable existe sólo para poder separarlas algún día sin
  // tocar código.
  GOOGLE_WALLET_SERVICE_ACCOUNT_BASE64: z.string().optional(),

  // Google OAuth
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  GOOGLE_REDIRECT_URI: z.string().url().optional(),
  GOOGLE_API_KEY: z.string().optional(),
  GOOGLE_BP_REDIRECT_URI: z.string().url().optional(),
  // Entrar con Google en el POS (hz:6bfcd3a1:D1). ANDROID: cliente WEB propio con secreto y la vuelta por el SERVIDOR
  // (`…/api/v1/mobile/auth/google/vuelta`); se prende sólo con las tres. Sin `.url()` a propósito: una mal escrita haría
  // `process.exit` de TODA la API (como las demás opcionales de abajo).
  GOOGLE_POS_WEB_CLIENT_ID: z.string().optional(),
  GOOGLE_POS_WEB_CLIENT_SECRET: z.string().optional(),
  GOOGLE_POS_REDIRECT_URI: z.string().optional(),
  GOOGLE_POS_DESKTOP_CLIENT_ID: z.string().optional(),
  GOOGLE_POS_DESKTOP_CLIENT_SECRET: z.string().optional(),

  // Firebase
  FIREBASE_SERVICE_ACCOUNT_BASE64: z.string().optional(),
  FIREBASE_SERVICE_ACCOUNT_PATH: z.string().optional(),
  FIREBASE_STORAGE_BUCKET: z.string().optional(),

  // Legacy SMTP (deprecated, use Resend)
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().optional(),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),

  // ─────────────────────────────────────────────────────────────────────────
  // MONITORING & LOGGING
  // ─────────────────────────────────────────────────────────────────────────
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  LOG_DIR: z.string().default('logs/'),
  SIMPLE_LOGGING: z
    .string()
    .transform(val => val === 'true')
    .optional(),
  SENTRY_DSN: z.string().url().optional(),
  POSTHOG_API_KEY: z.string().optional(),
  POSTHOG_HOST: z.string().url().optional(),

  // ─────────────────────────────────────────────────────────────────────────
  // DEVELOPMENT TOOLS
  // ─────────────────────────────────────────────────────────────────────────
  ENABLE_DEV_TOOLS: z
    .string()
    .transform(val => val === 'true')
    .default('false'),
  API_PREFIX: z.string().default('/api/v1'),

  // ─────────────────────────────────────────────────────────────────────────
  // FACTURACIÓN CFDI (facturapi)
  // ─────────────────────────────────────────────────────────────────────────
  /** facturapi account-level User Key (sk_user_…) — provisions organizations (emisores). Prod only. */
  FACTURAPI_USER_KEY: z.string().optional(),
  /** facturapi sandbox/test key (sk_test_…) — used in dev/staging to issue NON-billed test CFDIs. */
  FACTURAPI_TEST_KEY: z.string().optional(),
  /** Override base URL (defaults to facturapi prod in the SDK). Rarely needed. */
  FACTURAPI_BASE_URL: z.string().url().optional(),
  /** 32-byte hex key used to encrypt per-emisor facturapi live keys at rest (FiscalEmisor.providerKeyEnc). */
  /** Cifra las credenciales de los comercios (`merchantAccount.service.ts`). Aquí sólo para que la revisión diga si está puesta. */
  MERCHANT_CREDENTIALS_ENCRYPTION_KEY: z.string().optional(),
  FISCAL_PROVIDER_KEY: z.string().length(64, 'FISCAL_PROVIDER_KEY must be a 32-byte hex string (64 chars)').optional(),

  // ─────────────────────────────────────────────────────────────────────────
  // DEPLOYMENT (Auto-set by hosting providers)
  // ─────────────────────────────────────────────────────────────────────────
  FLY_APP_NAME: z.string().optional(),
  FLY_REGION: z.string().optional(),
  RENDER_INSTANCE_ID: z.string().optional(),
  RENDER_SERVICE_NAME: z.string().optional(),
  /** La dirección pública del servicio: ahí pregunta el servidor viejo quién atiende (`relevoDeServidor.ts`). */
  RENDER_EXTERNAL_URL: z.string().optional(),
})

// ============================================================================
// Parse and Validate
// ============================================================================

// An env var that exists but is empty means "somebody created the key and left it blank",
// not "the value is an empty string". Zod would treat `SENTRY_DSN=""` as a present string,
// run `.url()` on it, fail, and hit the `process.exit(1)` below — taking the API down for
// every venue over an optional variable. See envHelpers.ts for the full rationale.
const parsed = envSchema.safeParse(dropEmptyValues(process.env))

if (!parsed.success) {
  logger.error('\n❌ ═══════════════════════════════════════════════════════════')
  logger.error('   INVALID ENVIRONMENT VARIABLES - Application cannot start')
  logger.error('═══════════════════════════════════════════════════════════════\n')

  const errors = parsed.error.flatten().fieldErrors
  for (const [field, messages] of Object.entries(errors)) {
    logger.error(`   • ${field}: ${messages?.join(', ')}`)
  }

  logger.error('\n📋 Check your .env file or environment configuration.')
  logger.error('   See .env.example for required variables.\n')
  process.exit(1)
}

// ============================================================================
// Export validated environment
// ============================================================================

export const env = parsed.data

/**
 * Guardia de la llave que cifra el sucesor del refresh token (Parte A, sesiones revocables).
 *
 * La variable es OPCIONAL a propósito —tumbar toda la API porque falta la config de UNA pieza
 * es desproporcionado— pero `opcional` se volvió `silenciosa`: el /full-testing del 2026-08-28
 * encontró que nunca se había puesto, así que la ventana de retransmisión de 60 s NO EXISTÍA y
 * cualquier reintento del refresco se leía como robo y REVOCABA la sesión. En un POS con
 * internet malo eso deja al cajero fuera a media venta, que es justo lo que esa pieza existía
 * para evitar. El código hacía lo diseñado; nadie se enteraba porque nada lo decía.
 *
 * Mismo patrón y mismo razonamiento que el guardia de `EXTERNAL_BANK_API_BASE` de abajo:
 * `logger.error` y NO `process.exit`, porque un error de arranque sí entra a la alerta de
 * Better Stack — que es exactamente lo que faltaba. En desarrollo no se avisa: un dev local no
 * despliega nada, y un error rojo que sale siempre se aprende a ignorar.
 */
// ─────────────────────────────────────────────────────────────────────────────
// Revisión de la configuración crítica al arrancar.
//
// 🔴 La lógica NO vive aquí: vive en `config/configCheck.ts`, y este bloque sólo la GRITA. El
// endpoint `GET /api/v1/superadmin/system/config-check` llama a la MISMA función, de modo que lo
// que dice el arranque y lo que contesta el endpoint no pueden divergir. Si cada uno recolectara
// por su cuenta acabarían diciendo cosas distintas — es exactamente lo que ya pasó entre el
// reporte de asistencia y las comisiones con los turnos nocturnos.
//
// Es `logger.error` y NO `process.exit`: apagar TODA la API (pagos, POS, órdenes) porque falte la
// config de una pieza es desproporcionado, y un error de arranque sí entra a la alerta de Better
// Stack — que es justo lo que faltaba cuando esto era silencio.
//
// ⚠️ Y la razón por la que el arranque NO basta, que es lo que motivó el endpoint: en Render las
// primeras líneas pueden no alcanzar el drenaje de logs, y una variable guardada en el panel sólo
// entra en vigor cuando el proceso REINICIA. Así que «no veo el error» no prueba que esté bien.
const revision = revisarConfiguracionCritica(env)
for (const r of revision.revisiones) {
  if (!r.ok) logger.error(`🔴 ${r.clave}: ${r.detalle}`)
}

// Named exports for backward compatibility
export const {
  NODE_ENV,
  PORT,
  BASE_URL,
  FRONTEND_URL,
  DATABASE_URL,
  ACCESS_TOKEN_SECRET,
  SESSION_SECRET,
  COOKIE_SECRET,
  RABBITMQ_URL,
  REDIS_URL,
  SESSION_TABLE_NAME,
  SESSION_COOKIE_NAME,
  SESSION_MAX_AGE_MS,
  BODY_JSON_LIMIT,
  BODY_URLENCODED_LIMIT,
  LOG_LEVEL,
  ENABLE_DEV_TOOLS,
} = env

// Log success (only in development to avoid log noise in production)
if (NODE_ENV === 'development') {
  logger.info('✅ Environment variables validated successfully')
}
