/**
 * Meta aprende de los negocios que sí se dan de alta, venden y pagan (Conversions API, hz:456f47b2:D2).
 *
 * El navegador sólo le cuenta a Meta que alguien dejó su correo en la landing. Desde aquí, cada 15 min (job
 * `meta-conversiones`), el SERVIDOR le avisa tres hitos de cada organización que se dio de alta sola y llegó por un
 * anuncio de Meta, UNA vez cada uno:
 *   - `CompleteRegistration`: el dueño ya verificó su correo y puede entrar con contraseña, Google o código del panel, con la
 *     hora en que se vio así por primera vez.
 *   - `PrimeraVenta` (personalizado): su primer cobro real (la misma regla que «ya cobró» del CRM).
 *   - `Subscribe`: su primer pago a Avoqado (Stripe o «Por cobrar»), con el importe en pesos.
 *
 * Una sola vez: una fila `MetaConversion` por (organización, evento) con llave única, apartada antes de mandar (CAS sobre
 * `attempts` y un plazo para el envío en curso), marcada en cuanto Meta contesta (con reintento si la base parpadea) y con un
 * `event_id` fijo `<evento>:<organizationId>`. Queda un hueco extremadamente raro: que el proceso muera entre la respuesta de
 * Meta y esa marca; tras el plazo se manda otra vez, y Meta sólo promete juntar el mismo `event_id` entre navegador y
 * servidor. Un error de Meta se reintenta en la siguiente vuelta, hasta 20 veces; nunca rompe nada más.
 *
 * Sin `META_CAPI_ACCESS_TOKEN` o sin `META_CAPI_DESDE` no hace nada (lo dice una vez en el log): el histórico no sale nunca,
 * sólo lo que nace desde esa fecha, y Meta rechaza un evento de más de 7 días.
 *
 * Datos personales: correo y teléfono del dueño y de la organización, sólo en SHA-256, y el `fbclid` del anuncio. Nada de
 * nombres ni la IP (la de los términos puede ser de otro momento o de otra persona: Codex plan r1 H10).
 */
import { Prisma } from '@prisma/client'
import { createHash } from 'crypto'
import logger from '../../config/logger'
import { canonicalPhoneE164 } from '../../utils/phone'
import prisma from '../../utils/prismaClient'
import { retry, shouldRetryDbConnectionError } from '../../utils/retry'
import { utcTs } from '../../utils/sqlDates'
import { REAL_VENUE_SQL } from '../crm/realVenueSql'
import { registroContableSql } from '../superadmin/registrosDelAlta'

export type MetaEvent = 'CompleteRegistration' | 'PrimeraVenta' | 'Subscribe'
export type MetaConfig = { token: string; datasetId: string; desde: Date; testEventCode?: string }

const GRAPH = 'https://graph.facebook.com/v27.0'
const DATASET_DEFAULT = '986897617411127'
export const MAX_ATTEMPTS = 20
const BATCH = 100
const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS
/** Meta rechaza la petición si un evento tiene más de 7 días; 1 h de margen para la vuelta. */
const WINDOW_MS = 7 * DAY_MS - HOUR_MS
/** Tope de la consulta: un alta de hace más de 90 días ya no le enseña nada a un anuncio. */
const MAX_AGE_MS = 90 * DAY_MS
/** Un envío en curso en otro proceso no se repite antes de esto. */
const LEASE_MS = 5 * 60_000
/** Fallas seguidas de Meta que cortan la vuelta. */
const FALLAS_PARA_CORTAR = 3

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')

/** Correo: sin espacios y en minúsculas, en SHA-256 (como pide Meta). `null` si no parece correo. */
export function hashEmail(raw: string | null | undefined): string | null {
  const clean = (raw ?? '').trim().toLowerCase()
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(clean) ? sha256(clean) : null
}

/** Teléfono: dígitos con el código de país, sin «+» (10 dígitos sin lada = México), en SHA-256. `null` si no se entiende. */
export function hashPhone(raw: string | null | undefined): string | null {
  const e164 = raw ? canonicalPhoneE164(raw) : null
  return e164 ? sha256(e164.slice(1)) : null
}

/** `fbc` armado en el servidor: `fb.1.<ms en que se vio el fbclid>.<fbclid tal cual>` (Meta: sin hash ni cambios). */
export function fbcFrom(fbclid: string | null | undefined, firstSeenAt: Date): string | undefined {
  const id = fbclid?.trim()
  return id ? `fb.1.${firstSeenAt.getTime()}.${id}` : undefined
}

export type MetaEventInput = {
  event: MetaEvent
  organizationId: string
  eventTime: Date
  emails: (string | null | undefined)[]
  phones: (string | null | undefined)[]
  fbclid: string | null | undefined
  firstSeenAt: Date
  value?: number
  currency?: string
}

export function buildEvent(i: MetaEventInput) {
  const uniq = (xs: (string | null)[]) => [...new Set(xs.filter((x): x is string => !!x))]
  const em = uniq(i.emails.map(hashEmail))
  const ph = uniq(i.phones.map(hashPhone))
  const fbc = fbcFrom(i.fbclid, i.firstSeenAt)
  return {
    event_name: i.event,
    event_time: Math.floor(i.eventTime.getTime() / 1000),
    event_id: `${i.event}:${i.organizationId}`,
    // Un hito que el servidor ve en su base, como los eventos de CRM. `website` exigiría el navegador (user agent y URL).
    action_source: 'system_generated' as const,
    user_data: {
      ...(em.length ? { em } : {}),
      ...(ph.length ? { ph } : {}),
      external_id: sha256(i.organizationId),
      ...(fbc ? { fbc } : {}),
    },
    ...(i.value !== undefined ? { custom_data: { value: i.value, currency: i.currency } } : {}),
  }
}
export type MetaCapiEvent = ReturnType<typeof buildEvent>

/**
 * Fecha y hora ISO con zona (`2026-12-18T00:00:00-06:00` o `…Z`), y un día que existe: `new Date('2026-11-31')` da el 30-nov a
 * medianoche UTC sin avisar, y una fecha de arranque corrida deja pasar altas de antes.
 */
function fechaEstricta(raw: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.exec(raw)
  if (!m) return null
  const [y, mes, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
  const dia = new Date(Date.UTC(y, mes - 1, d))
  const fecha = new Date(raw)
  return dia.getUTCMonth() === mes - 1 && dia.getUTCDate() === d && !Number.isNaN(fecha.getTime()) ? fecha : null
}

export function metaConfig(env: Record<string, string | undefined> = process.env): MetaConfig | { off: string } {
  const token = env.META_CAPI_ACCESS_TOKEN?.trim()
  if (!token) return { off: 'falta META_CAPI_ACCESS_TOKEN' }
  const raw = env.META_CAPI_DESDE?.trim() ?? ''
  const desde = fechaEstricta(raw)
  if (!desde) {
    return { off: 'falta META_CAPI_DESDE (fecha ISO desde la que cuentan las altas, p. ej. 2026-12-18T00:00:00-06:00)' }
  }
  const testEventCode = env.META_CAPI_TEST_EVENT_CODE?.trim()
  return { token, datasetId: env.META_DATASET_ID?.trim() || DATASET_DEFAULT, desde, ...(testEventCode ? { testEventCode } : {}) }
}

/** Un evento por petición: si Meta rechaza uno, los demás no se caen con él. Truena con el motivo, nunca con el token. */
export async function sendToMeta(cfg: MetaConfig, event: MetaCapiEvent, fetchImpl: typeof fetch = fetch): Promise<void> {
  const body = new URLSearchParams({ data: JSON.stringify([event]), access_token: cfg.token })
  if (cfg.testEventCode) body.set('test_event_code', cfg.testEventCode)
  const res = await fetchImpl(`${GRAPH}/${cfg.datasetId}/events`, { method: 'POST', body, signal: AbortSignal.timeout(10_000) })
  const text = await res.text()
  let json: { events_received?: number; error?: { message?: string } } | null = null
  try {
    json = JSON.parse(text)
  } catch {
    json = null
  }
  if (!res.ok || !json || json.error || !(json.events_received && json.events_received >= 1)) {
    const motivo = (json?.error?.message ?? text).split(cfg.token).join('<token>').slice(0, 300)
    throw new Error(`Meta contestó ${res.status}: ${motivo}`)
  }
}

// ── Qué hitos hay por mandar ──────────────────────────────────────────────────────────────────────────────────────────

type Hito = { organizationId: string; eventTime: Date; value?: number; currency?: string }
type Vuelta = { desde: Date; now: Date; registro: Prisma.Sql; /** `now` más lo que lleva la vuelta. */ ahora: () => Date }

const hace = (now: Date, ms: number) => new Date(now.getTime() - ms)

/** Sin negocio demo de prospectos ni una sucursal más vieja que la organización (movida de otra: trae pagos de antes). */
export const SIN_DEMO_NI_SUCURSAL_MOVIDA = Prisma.sql`NOT EXISTS (SELECT 1 FROM "Venue" vd WHERE vd."organizationId" = o."id"
  AND (vd."status" = 'LIVE_DEMO' OR vd."createdAt" < o."createdAt" - interval '1 minute'))`

/**
 * Un registro del alta (la regla de las altas del SUPERADMIN, `registroContableSql`, también con quien eligió la demo: alta propia
 * nacida junto con su progreso, ni la del equipo, ni oculta en el CRM, ni prueba interna) que llegó por Meta (`fbclid`, o
 * `utm_source` meta/fb/ig/facebook/instagram), nacida desde `META_CAPI_DESDE`, sin un negocio demo de prospectos (`LIVE_DEMO`:
 * así este aviso nunca parte de un demo, candado demo capa 3), sin una sucursal más vieja que ella (una que se movió de otra
 * organización trae sus ventas y pagos de antes: no son de esta alta) y sin ese hito ya mandado o abandonado.
 * Pide `JOIN "OnboardingProgress" op` sobre `o`.
 */
function candidata(event: MetaEvent, v: Vuelta): Prisma.Sql {
  return Prisma.sql`${v.registro}
    AND (NULLIF(op."acquisitionUtm"->>'fbclid', '') IS NOT NULL
      OR lower(COALESCE(op."acquisitionUtm"->>'utm_source', '')) ~ '^(meta|fb|ig|facebook|instagram)([^a-z0-9]|$)')
    AND o."createdAt" >= ${utcTs(v.desde)} AND o."createdAt" >= ${utcTs(hace(v.now, MAX_AGE_MS))}
    AND ${SIN_DEMO_NI_SUCURSAL_MOVIDA}
    AND NOT EXISTS (SELECT 1 FROM "MetaConversion" mc WHERE mc."organizationId" = o."id" AND mc."event" = ${event}
      AND (mc."sentAt" IS NOT NULL OR mc."attempts" >= ${MAX_ATTEMPTS}))`
}

/**
 * Cuenta creada: hora = la primera vez que se vio lista (dueño verificado y con forma de entrar), y queda en la marca. Se busca
 * en altas de hasta 90 días: quien confirma su correo días después también cuenta, con la hora en que lo hizo.
 */
async function cuentasCreadas(v: Vuelta): Promise<Hito[]> {
  const rows = await prisma.$queryRaw<{ organizationId: string; eventTime: Date | null }[]>`
    SELECT o."id" AS "organizationId", m."eventTime" AS "eventTime"
    FROM "Organization" o
    JOIN "OnboardingProgress" op ON op."organizationId" = o."id"
    LEFT JOIN "MetaConversion" m ON m."organizationId" = o."id" AND m."event" = 'CompleteRegistration'
    WHERE ${candidata('CompleteRegistration', v)}
      -- Una que se vio hace más de 7 días y no salió (el job estuvo apagado) ya no la acepta Meta: se deja, sin ocupar el lote.
      AND (m."eventTime" IS NULL OR m."eventTime" >= ${utcTs(hace(v.now, WINDOW_MS))})
      AND EXISTS (
        SELECT 1 FROM "StaffOrganization" so JOIN "Staff" s ON s."id" = so."staffId"
        WHERE so."organizationId" = o."id" AND so."role" = 'OWNER' AND so."isActive" AND s."active" AND s."emailVerified"
          AND (s."password" IS NOT NULL OR s."googleId" IS NOT NULL OR s."emailCodeLogin"))
    ORDER BY COALESCE(m."attempts", 0), o."createdAt", o."id"
    LIMIT ${BATCH}`
  return rows.map(r => ({ organizationId: r.organizationId, eventTime: r.eventTime ?? v.now }))
}

/**
 * Primera venta: el cobro COMPLETED > 0 más viejo de una sucursal real (la regla de «ya cobró» del CRM), de los últimos 7 días.
 * ponytail: una búsqueda por índice `Payment(venueId, status, createdAt)` por cada alta de Meta de los últimos 90 días que aún no
 * vende; con decenas de miles de esas altas, guardar en la marca «ya revisada hasta» y recorrer por páginas.
 */
async function primerasVentas(v: Vuelta): Promise<Hito[]> {
  return prisma.$queryRaw<Hito[]>`
    SELECT o."id" AS "organizationId", fp."createdAt" AS "eventTime"
    FROM "Organization" o
    JOIN "OnboardingProgress" op ON op."organizationId" = o."id"
    LEFT JOIN "MetaConversion" m ON m."organizationId" = o."id" AND m."event" = 'PrimeraVenta'
    CROSS JOIN LATERAL (
      SELECT p."createdAt" FROM "Venue" v JOIN "Payment" p ON p."venueId" = v."id"
      WHERE v."organizationId" = o."id" AND ${REAL_VENUE_SQL} AND p."status" = 'COMPLETED' AND p."amount" > 0
      ORDER BY p."createdAt" ASC LIMIT 1
    ) fp
    WHERE ${candidata('PrimeraVenta', v)}
      AND fp."createdAt" >= ${utcTs(hace(v.now, WINDOW_MS))}
    ORDER BY COALESCE(m."attempts", 0), o."createdAt", o."id"
    LIMIT ${BATCH}`
}

const OBJ = Prisma.sql`we."payload"->'data'->'object'`

/** Un aviso de Stripe (`we`) de factura de suscripción pagada con importe; las dos formas de factura, como `invoiceSubscriptionId`. */
const STRIPE_PAGADA = Prisma.sql`we."eventType" = 'invoice.payment_succeeded'
  AND COALESCE(${OBJ}->>'amount_paid', '') ~ '^[0-9]+$' AND (${OBJ}->>'amount_paid')::bigint > 0
  AND COALESCE(${OBJ}->>'subscription', ${OBJ}->'parent'->'subscription_details'->>'subscription') IS NOT NULL`

/**
 * Las sucursales (`v`) de un aviso `we`: la que le puso el webhook, la de su cliente de Stripe y la de su compra del plan
 * (`HybridPurchase`, por suscripción o por cliente). Cada una por su índice.
 */
const SUCURSALES_DEL_AVISO = Prisma.sql`CROSS JOIN LATERAL (
    SELECT we."venueId" AS vid
    UNION SELECT vc."id" FROM "Venue" vc WHERE vc."stripeCustomerId" = ${OBJ}->>'customer'
    UNION SELECT hp."venueId" FROM "HybridPurchase" hp WHERE hp."stripeCustomerId" = ${OBJ}->>'customer'
    UNION SELECT hp."venueId" FROM "HybridPurchase" hp
      WHERE hp."stripeSubscriptionId" = COALESCE(${OBJ}->>'subscription', ${OBJ}->'parent'->'subscription_details'->>'subscription')
  ) r
  JOIN "Venue" v ON v."id" = r.vid`

/**
 * Primer pago a Avoqado: se parte de los pagos desde `desde` (pocos), se queda el más viejo de cada organización que pasa
 * `filtro` y se comprueba que antes no haya otro desde que nació. Así no se recorre la historia de cada alta en cada vuelta.
 * La usan este aviso y el archivo de Google Ads (`googleAdsFeed.service.ts`): «primer pago» tiene una sola definición.
 * `filtro`, `join` y `orden` ven `o` (Organization), `op` (OnboardingProgress) y `f` (el pago).
 * ponytail: ese «antes no hubo otro» lee los avisos de factura pagada de TODOS los negocios desde que nació la candidata (índice
 * por fecha, ≤ 180 días), una vez por candidata que pagó en la ventana. Con decenas de miles de facturas al mes, guardar en la
 * marca el primer pago ya visto o indexar el cliente del aviso.
 */
export async function primerPagoPorOrganizacion(q: {
  desde: Date
  filtro: Prisma.Sql
  join?: Prisma.Sql
  orden: Prisma.Sql
  limite: number
}) {
  return prisma.$queryRaw<{ organizationId: string; eventTime: Date; cents: bigint; currency: string | null; utm: Prisma.JsonValue }[]>`
    WITH pagos AS (
      SELECT v."organizationId" AS org, we."createdAt" AS at, (${OBJ}->>'amount_paid')::bigint AS cents,
        upper(${OBJ}->>'currency') AS currency
      FROM "WebhookEvent" we
      ${SUCURSALES_DEL_AVISO}
      WHERE ${STRIPE_PAGADA} AND we."createdAt" >= ${utcTs(q.desde)}
      UNION ALL
      SELECT COALESCE(c."organizationId", cv."organizationId"), occ."paidAt", occ."totalCents"::bigint, 'MXN'
      FROM "PlatformChargeOccurrence" occ
      JOIN "PlatformCharge" c ON c."id" = occ."chargeId"
      LEFT JOIN "Venue" cv ON cv."id" = c."venueId"
      WHERE occ."status" = 'PAID' AND occ."totalCents" > 0 AND occ."paidAt" >= ${utcTs(q.desde)}
    ),
    primero AS (
      SELECT DISTINCT ON (org) org, at, cents, currency FROM pagos WHERE org IS NOT NULL ORDER BY org, at ASC
    )
    SELECT o."id" AS "organizationId", f.at AS "eventTime", f.cents, f.currency, op."acquisitionUtm" AS utm
    FROM primero f
    JOIN "Organization" o ON o."id" = f.org
    JOIN "OnboardingProgress" op ON op."organizationId" = o."id"
    ${q.join ?? Prisma.empty}
    WHERE ${q.filtro}
      AND NOT EXISTS (SELECT 1 FROM "WebhookEvent" we ${SUCURSALES_DEL_AVISO}
        WHERE ${STRIPE_PAGADA} AND we."createdAt" >= o."createdAt" AND we."createdAt" < f.at AND v."organizationId" = o."id")
      AND NOT EXISTS (SELECT 1 FROM "PlatformChargeOccurrence" occ JOIN "PlatformCharge" c ON c."id" = occ."chargeId"
        LEFT JOIN "Venue" cv ON cv."id" = c."venueId"
        WHERE occ."status" = 'PAID' AND occ."totalCents" > 0 AND occ."paidAt" < f.at
          AND COALESCE(c."organizationId", cv."organizationId") = o."id")
    ORDER BY ${q.orden}
    LIMIT ${q.limite}`
}

/** El `Subscribe` de Meta: el primer pago de los últimos 7 días (lo único que Meta acepta). */
async function primerosPagos(v: Vuelta): Promise<Hito[]> {
  const rows = await primerPagoPorOrganizacion({
    desde: hace(v.now, WINDOW_MS),
    filtro: candidata('Subscribe', v),
    join: Prisma.sql`LEFT JOIN "MetaConversion" m ON m."organizationId" = o."id" AND m."event" = 'Subscribe'`,
    orden: Prisma.sql`COALESCE(m."attempts", 0), f.at, o."id"`,
    limite: BATCH,
  })
  return rows.map(r => ({
    organizationId: r.organizationId,
    eventTime: r.eventTime,
    value: Number(r.cents) / 100,
    currency: r.currency || 'MXN',
  }))
}

// ── Mandar uno ────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Aparta el intento: `null` si ya salió, se abandonó o lo trae otro proceso. */
async function apartar(organizationId: string, event: MetaEvent, eventTime: Date) {
  const prev = await prisma.metaConversion.findUnique({ where: { organizationId_event: { organizationId, event } } })
  if (!prev) {
    try {
      return await prisma.metaConversion.create({ data: { organizationId, event, eventTime, attempts: 1 } })
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return null
      throw err
    }
  }
  if (prev.sentAt || prev.attempts >= MAX_ATTEMPTS) return null
  const { count } = await prisma.metaConversion.updateMany({
    // El plazo se mide con el reloj de verdad, no con el «ahora» de la vuelta: es contra el envío en curso de otro proceso.
    where: { id: prev.id, attempts: prev.attempts, sentAt: null, updatedAt: { lt: new Date(Date.now() - LEASE_MS) } },
    data: { attempts: { increment: 1 } },
  })
  return count === 1 ? { ...prev, attempts: prev.attempts + 1 } : null
}

async function mandarUno(
  cfg: MetaConfig,
  event: MetaEvent,
  hito: Hito,
  ahora: Date,
  fetchImpl: typeof fetch,
): Promise<'mandado' | 'fallo' | 'nada'> {
  // Justo antes de mandar: Meta tira la petición entera si la hora pasa de 7 días, y una hora futura no es un hecho.
  if (hito.eventTime.getTime() < ahora.getTime() - 7 * DAY_MS + 10 * 60_000) return 'nada'
  if (hito.eventTime > ahora) hito = { ...hito, eventTime: ahora }

  const org = await prisma.organization.findUnique({
    where: { id: hito.organizationId },
    select: {
      email: true,
      phone: true,
      onboardingProgress: { select: { acquisitionUtm: true, startedAt: true } },
      staffOrganizations: {
        where: { role: 'OWNER', isActive: true, staff: { active: true } },
        select: { staff: { select: { email: true, phone: true } } },
        orderBy: { id: 'asc' },
        take: 5,
      },
      venues: { select: { name: true }, orderBy: { createdAt: 'asc' }, take: 1 },
    },
  })
  if (!org) return 'nada'
  const venueName = org.venues[0]?.name

  const marca = await apartar(hito.organizationId, event, hito.eventTime)
  if (!marca) return 'nada'

  const utm = (org.onboardingProgress?.acquisitionUtm ?? {}) as Record<string, unknown>
  const evento = buildEvent({
    event,
    organizationId: hito.organizationId,
    eventTime: hito.eventTime,
    emails: [...org.staffOrganizations.map(so => so.staff.email), org.email],
    phones: [...org.staffOrganizations.map(so => so.staff.phone), org.phone],
    fbclid: typeof utm.fbclid === 'string' ? utm.fbclid : null,
    firstSeenAt: org.onboardingProgress?.startedAt ?? hito.eventTime,
    ...(hito.value !== undefined ? { value: hito.value, currency: hito.currency } : {}),
  })

  try {
    await sendToMeta(cfg, evento, fetchImpl)
  } catch (err) {
    const motivo = (err instanceof Error ? err.message : String(err)).split(cfg.token).join('<token>').slice(0, 500)
    await prisma.metaConversion.update({ where: { id: marca.id }, data: { lastError: motivo } })
    const ultimo = marca.attempts >= MAX_ATTEMPTS
    logger[ultimo ? 'error' : 'warn'](
      ultimo
        ? `[Meta CAPI] ${event}: se deja de intentar tras ${MAX_ATTEMPTS} intentos`
        : `[Meta CAPI] ${event} no salió; va en la siguiente vuelta`,
      { organizationId: hito.organizationId, venueName, intento: marca.attempts, motivo },
    )
    return 'fallo'
  }
  // Meta ya lo recibió: un corte de la base aquí no debe volverlo «pendiente» (se mandaría otra vez tras el plazo). Meta sólo
  // promete juntar el mismo event_id entre navegador y servidor, no entre dos envíos del servidor.
  await retry(() => prisma.metaConversion.update({ where: { id: marca.id }, data: { sentAt: new Date(), lastError: null } }), {
    retries: 3,
    initialDelay: 1000,
    shouldRetry: shouldRetryDbConnectionError,
    context: 'meta-conversiones.marcar',
  })
  logger.info(`[Meta CAPI] ${event} mandado`, { organizationId: hito.organizationId, venueName })
  return 'mandado'
}

// ── La vuelta ─────────────────────────────────────────────────────────────────────────────────────────────────────────

let apagadoAvisado: string | null = null

const PASOS: [MetaEvent, (v: Vuelta) => Promise<Hito[]>][] = [
  ['CompleteRegistration', cuentasCreadas],
  ['PrimeraVenta', primerasVentas],
  ['Subscribe', primerosPagos],
]

/** Una vuelta del job. Cada paso va aparte: si uno falla, los otros siguen y la siguiente vuelta lo repite. */
export async function runMetaConversions(opts: { now?: Date; fetchImpl?: typeof fetch; env?: Record<string, string | undefined> } = {}) {
  const now = opts.now ?? new Date()
  const inicio = Date.now()
  const cfg = metaConfig(opts.env)
  if ('off' in cfg) {
    if (apagadoAvisado !== cfg.off) logger.info(`[Meta CAPI] Apagado: ${cfg.off}`)
    apagadoAvisado = cfg.off
    return { mandados: 0 }
  }
  apagadoAvisado = null

  // 🔴 Sólo las lecturas de entrada se reintentan ante un corte de conexión (`.claude/rules/cron-jobs.md`); el envío no.
  const entrada = <T>(context: string, read: () => Promise<T>) =>
    retry(read, { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context })
  const vuelta: Vuelta = {
    desde: cfg.desde,
    now,
    ahora: () => new Date(now.getTime() + Date.now() - inicio),
    registro: await entrada('meta-conversiones.registro', () => registroContableSql({ incluirDemos: true })),
  }

  let mandados = 0
  for (const [event, leer] of PASOS) {
    // Por paso: los rechazos de un evento no frenan a los otros dos.
    let fallasSeguidas = 0
    try {
      const hitos = await entrada(`meta-conversiones.${event}`, () => leer(vuelta))
      // ponytail: en serie, uno por petición; con cientos por vuelta convendría mandarlos en lotes de hasta 1000.
      for (const hito of hitos) {
        // Meta caída o el token revocado: no se gastan los intentos de todos ni se alarga la vuelta (10 s por envío). Cada
        // consulta pone primero los hitos con menos intentos: uno que Meta rechaza siempre se va al final y no frena a los nuevos.
        if (fallasSeguidas >= FALLAS_PARA_CORTAR) {
          logger.warn(`[Meta CAPI] ${FALLAS_PARA_CORTAR} envíos seguidos fallaron; lo demás va en la siguiente vuelta`)
          break
        }
        try {
          const r = await mandarUno(cfg, event, hito, vuelta.ahora(), opts.fetchImpl ?? fetch)
          if (r === 'mandado') mandados++
          fallasSeguidas = r === 'fallo' ? fallasSeguidas + 1 : r === 'mandado' ? 0 : fallasSeguidas
        } catch (err) {
          fallasSeguidas++
          logger.error(`[Meta CAPI] Falló ${event}; va en la siguiente vuelta`, { organizationId: hito.organizationId, err })
        }
      }
    } catch (err) {
      logger.error(`[Meta CAPI] Falló el paso ${event}`, { err })
    }
  }
  return { mandados }
}
