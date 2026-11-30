/**
 * Planes editables B3 (Task 3): el aviso interno de cada mañana con quienes se registraron AYER (día de CDMX) y no terminaron el
 * alta, para escribirles a tiempo. Copia el patrón de «Por cobrar» (`platform-charges/digest.service.ts`): un apartado por día que
 * hace que el correo salga UNA vez, y una retoma que repite el MISMO correo con la MISMA llave de Resend.
 *
 * Cada vuelta (cada 15 min, todo el día):
 *   1. decide quién puede mandar (`modo`), antes de leer nada;
 *   2. cierra y vacía lo de más de 24 h que todavía guarda el correo (una caída larga no deja datos de prospectos guardados);
 *   3. retoma lo que una vuelta anterior dejó a medias, a cualquier hora (hasta 24 h desde el primer envío: lo que recuerda Resend);
 *   4. vuelve a leer el reloj (la retoma pudo tardar) y fuera de 08:00–11:59 de CDMX termina (se vuelve a preguntar bajo el candado);
 *   5. si ya hay cualquier renglón de hoy, termina; lee la lista de ayer y, si no hay nadie, termina SIN apartar;
 *   6. en UNA transacción, bajo el candado del día: si ya hay renglones de hoy sale; lee el reloj OTRA vez y fuera de la ventana sale
 *      (esa hora es la del apartado); RELEE a quién se manda (quitar a alguien de la lista un segundo antes cuenta, r3 #11) y aparta
 *      un renglón por destinatario, todos con el mismo correo;
 *   7. manda cada renglón con su llave (`<prefijo>:<día>:<huella del correo>`).
 *
 * 🔴 Quién puede mandar (`modo`): el correo de verdad sólo sale del servicio de producción. Un servidor de pruebas (local, QA, la
 * nube) sólo con `ALTAS_A_MEDIAS_SANDBOX=true` Y `ALTAS_A_MEDIAS_SANDBOX_TO`, y entonces SÓLO a ese buzón, con «[PRUEBA] » y una
 * llave propia. Cualquier otro caso no lee ni manda nada: ~20 servidores locales comparten base y la llave de Resend es de toda la
 * cuenta. La bandera en el servicio real lanza: es una configuración equivocada que no debe pasar en silencio.
 *
 * 🔴 Persona y contacto SÓLO con un dueño activo (su nombre y correo; el teléfono del asistente o el suyo); nunca el correo ni el
 * teléfono de la organización. Sin dueño activo el renglón sale con el negocio y sin contacto (r3 #9). El paso sale SÓLO del
 * asistente (r3 #10).
 */
import crypto from 'node:crypto'
import { Prisma } from '@prisma/client'
import { fromZonedTime } from 'date-fns-tz'
import logger from '@/config/logger'
import { escapeHtml } from '@/controllers/public/publicHtml'
import emailService from '@/services/email.service'
import { PUBLICADAS } from '@/services/billing/planOfferVersionsReport'
import { ventanasDeVersiones, versionDeLaFecha, type VersionParaVentana } from '@/services/billing/planOfferVersionsReport.core'
import { parseV2Plan } from '@/services/onboarding/onboardingProgress.service'
import { addDays, todayInMexico } from '@/services/superadmin/platform-charges/schedule'
import { getDestinatariosDelAlta } from '@/services/superadmin/platformSettings.service'
import { duenoActivoSql, registroContableSql } from '@/services/superadmin/registrosDelAlta'
import { DEFAULT_TIMEZONE, formatInVenueTimezone } from '@/utils/datetime'
import prisma from '@/utils/prismaClient'
import { retry, shouldRetryDbConnectionError } from '@/utils/retry'
import { utcTs } from '@/utils/sqlDates'

/**
 * El nombre del servicio de producción en Render. Es el mismo que `SERVICIO_DE_PRODUCCION` de `jobs/ventas-cobrar-abandonadas.job.ts`;
 * no se importa de ahí porque importarlo construye su CronJob. Si el servicio se renombra hay que cambiar los dos: con uno viejo, el
 * aviso falla del lado seguro (no sale).
 */
const SERVICIO_REAL = 'avoqado-server'
const TZ = DEFAULT_TIMEZONE
/** La primera vuelta que manda; a las 12:00 ya no se aparta un día nuevo (lo pendiente se retoma a cualquier hora). */
const DESDE = '08:00'
const HASTA = '11:59'
/** Un apartado más viejo que esto lo dejó un proceso que murió, antes o después de mandar. */
const APARTADO_VENCIDO_MS = 10 * 60_000
const DIA_MS = 24 * 60 * 60_000
/** Resend recuerda una llave 24 h desde el PRIMER envío; 15 min antes ya no se manda (r3 #14). */
const MARGEN_DE_LA_LLAVE_MS = 15 * 60_000
/** Un renglón que ya no se manda (un rechazo que no va a cambiar, una llave por vencer o más de 24 h): sin contenido y sin retoma. */
const CERRADO = 'CERRADO'
const LLAVE_POR_VENCER = 'LLAVE_POR_VENCER'
/** Un 409 de Resend con la misma llave en vuelo: el otro envío decide; no es un rechazo (r3 #13). */
const EN_VUELO = 'concurrent_idempotent_requests'
const ASUNTO_MAX = 60
const LOGO = 'https://avoqado.io/isotipo.svg'
/** Renglones viejos que cierra cada vuelta (unos cuantos por día; lo que sobre lo cierra la vuelta siguiente). */
const BARRIDO_MAX = 200

export interface AltaAMedias {
  organizationId: string
  registradoEn: string
  nombre: string | null
  negocio: string | null
  giro: string | null
  telefono: string | null
  /** `https://wa.me/52XXXXXXXXXX` con 10 dígitos; con lada, sólo dígitos. */
  whatsapp: string | null
  correo: string | null
  paso: string
  version: number | null
  origen: string | null
  /** `${SUPERADMIN_URL}/crm/embudo/<ficha>` si la ficha existe y no está archivada. */
  fichaCrm: string | null
}

// ── La lista ────────────────────────────────────────────────────────────────────────────────────────────────────────────

interface FilaCruda {
  organizationId: string
  createdAt: Date
  orgName: string | null
  wizardVersion: number
  v2SetupData: unknown
  step1_userInfo: unknown
  step3_businessInfo: unknown
  planActivationStatus: string
  acquisitionSource: string | null
  acquisitionUtm: unknown
  firstName: string | null
  lastName: string | null
  duenoEmail: string | null
  duenoPhone: string | null
  crmId: string | null
  crmGiro: string | null
  total: number
}

const superadminUrl = () => (process.env.SUPERADMIN_URL || 'https://superadmin.avoqado.io').replace(/\/$/, '')

/** Un objeto JSON o `{}` (lo guardado viene del navegador: se lee sin fiarse de su forma). */
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})
/** El primer texto con algo, recortado y en una línea. */
const primero = (...valores: unknown[]): string | null => {
  for (const v of valores) if (typeof v === 'string' && v.trim()) return v.replace(/\s+/g, ' ').trim()
  return null
}

/** La liga de WhatsApp de un teléfono: 10 dígitos ⇒ lada 52; con lada, sólo sus dígitos; menos de 10, ninguna. */
export function whatsappDe(telefono: string | null | undefined): string | null {
  const digitos = (telefono ?? '').replace(/\D/g, '')
  if (digitos.length === 10) return `https://wa.me/52${digitos}`
  return digitos.length > 10 ? `https://wa.me/${digitos}` : null
}

/** Lo que guardó el asistente, por versión (v1: pasos sueltos; v2: `v2SetupData.stepN`). */
function delAsistente(f: FilaCruda) {
  if (f.wizardVersion === 1) {
    const negocio = obj(f.step3_businessInfo)
    const giro = primero(negocio.venueType, negocio.type)
    return {
      nombreDelNegocio: primero(negocio.name),
      giro,
      eligioGiro: !!giro,
      telefono: primero(negocio.phone, obj(f.step1_userInfo).phone),
    }
  }
  const v2 = obj(f.v2SetupData)
  return {
    nombreDelNegocio: primero(obj(v2.step2).businessName),
    giro: primero(obj(v2.step3).businessType),
    eligioGiro: !!v2.step3 && typeof v2.step3 === 'object',
    telefono: primero(obj(v2.step2).phone, obj(v2.step4).phone),
  }
}

/** Hasta dónde llegó, SÓLO con lo que guardó el asistente (el giro del CRM no cuenta, r3 #10). */
function pasoDe(f: FilaCruda, a: ReturnType<typeof delAsistente>): string {
  if (f.planActivationStatus === 'ACTIVE') return 'Eligió plan, falta terminar'
  if (f.planActivationStatus === 'DECLINED') return 'No terminó el pago del plan'
  if (parseV2Plan(f.v2SetupData)) return 'Llegó a los planes'
  if (a.eligioGiro) return 'Eligió el giro'
  if (a.nombreDelNegocio) return 'Puso el nombre del negocio'
  return 'Sólo creó la cuenta'
}

function armarAlta(f: FilaCruda, ventanas: ReturnType<typeof ventanasDeVersiones>): AltaAMedias {
  const a = delAsistente(f)
  const nombreDeLaOrg = primero(f.orgName)
  // `Staff.email` es obligatorio: sin correo del dueño, no hay dueño activo y no sale ningún contacto (tampoco el del asistente).
  const conDueno = f.duenoEmail !== null
  const telefono = conDueno ? primero(a.telefono, f.duenoPhone) : null
  const campana = primero(obj(f.acquisitionUtm).utm_campaign)
  return {
    organizationId: f.organizationId,
    registradoEn: f.createdAt.toISOString(),
    nombre: primero([f.firstName, f.lastName].filter(Boolean).join(' ')),
    negocio: a.nombreDelNegocio ?? (nombreDeLaOrg === 'Nuevo Negocio' ? null : nombreDeLaOrg),
    giro: primero(f.crmGiro, a.giro),
    telefono,
    whatsapp: whatsappDe(telefono),
    correo: primero(f.duenoEmail),
    paso: pasoDe(f, a),
    version: versionDeLaFecha(ventanas, f.createdAt),
    origen: [primero(f.acquisitionSource), campana].filter(Boolean).join(' · ') || null,
    fichaCrm: f.crmId ? `${superadminUrl()}/crm/embudo/${f.crmId}` : null,
  }
}

/**
 * Las ventanas de las versiones que delimitan el día `[desde, hasta)`, con el MISMO conjunto (`PUBLICADAS`, por número) y la MISMA
 * regla (`ventanasDeVersiones`) que la tabla «Versiones», sin tope: la última publicada al empezar el día, las publicadas en él y la
 * siguiente; más la v1 y la v2, por la regla de los 30 días de la v1. Para una fecha del día salen las mismas ventanas que en la
 * tabla: cada versión que puede regirla queda junto a su sucesora real. (Una versión de antes, como la v2 frente a la del día,
 * termina antes de `desde` y no alcanza al día.) Las publicadas en el día se leen con su tope exacto: los números entre la de antes
 * y la siguiente.
 */
async function ventanasDelDia(desde: Date, hasta: Date, now: Date) {
  const select = { number: true, publishedAt: true } as const
  const [antes, siguiente, ultima, v1yv2] = await Promise.all([
    prisma.planOfferVersion.findFirst({
      where: { ...PUBLICADAS, publishedAt: { not: null, lte: desde } },
      orderBy: { number: 'desc' },
      select,
    }),
    prisma.planOfferVersion.findFirst({
      where: { ...PUBLICADAS, publishedAt: { not: null, gte: hasta } },
      orderBy: { number: 'asc' },
      select,
    }),
    prisma.planOfferVersion.findFirst({ where: PUBLICADAS, orderBy: { number: 'desc' }, select }),
    prisma.planOfferVersion.findMany({ where: { ...PUBLICADAS, number: { in: [1, 2] } }, orderBy: { number: 'asc' }, take: 2, select }),
  ])
  const desdeNumero = antes?.number ?? 0
  const hastaNumero = siguiente?.number ?? (ultima?.number ?? 0) + 1
  const enElDia =
    hastaNumero - desdeNumero > 1
      ? await prisma.planOfferVersion.findMany({
          where: { ...PUBLICADAS, publishedAt: { not: null, gt: desde, lt: hasta } },
          orderBy: { number: 'asc' },
          take: hastaNumero - desdeNumero - 1, // los números que caben entre la de antes y la siguiente
          select,
        })
      : []
  const porNumero = new Map<number, VersionParaVentana>()
  for (const v of [...v1yv2, antes, ...enElDia, siguiente]) {
    if (v) porNumero.set(v.number!, { number: v.number!, publishedAt: v.publishedAt! })
  }
  return ventanasDeVersiones(
    [...porNumero.values()].sort((a, b) => a.number - b.number),
    null,
    now,
  )
}

/**
 * Quienes se registraron en `dia` (AAAA-MM-DD de CDMX) y no terminaron el alta: registro contable (`registroContableSql`) y sin uno de
 * los dos sellos de «terminó». UNA lectura con su total (`COUNT(*) OVER()`) y hasta 50, en orden de registro (r3 #12). `now` = el de
 * la vuelta (la ventana de la v1 sola se cuenta desde ahí).
 */
export async function altasAMediasDelDia(dia: string, now: Date = new Date()): Promise<{ altas: AltaAMedias[]; total: number }> {
  // Un texto sin desfase, leído en CDMX sin importar la zona del proceso; `addDays` lanza si el día no existe.
  const desde = fromZonedTime(`${dia}T00:00:00.000`, TZ)
  const hasta = fromZonedTime(`${addDays(dia, 1)}T00:00:00.000`, TZ)
  const esRegistro = await registroContableSql()
  const filas = await prisma.$queryRaw<FilaCruda[]>(Prisma.sql`
    SELECT o."id" AS "organizationId", o."createdAt", o."name" AS "orgName",
      op."wizardVersion", op."v2SetupData", op."step1_userInfo", op."step3_businessInfo",
      op."planActivationStatus"::text AS "planActivationStatus", op."acquisitionSource", op."acquisitionUtm",
      d."firstName", d."lastName", d."email" AS "duenoEmail", d."phone" AS "duenoPhone",
      ca."id" AS "crmId", ca."giro" AS "crmGiro",
      COUNT(*) OVER()::int AS "total"
    FROM "Organization" o
    JOIN "OnboardingProgress" op ON op."organizationId" = o."id"
    LEFT JOIN LATERAL ${duenoActivoSql} d ON true
    LEFT JOIN "CrmAccount" ca ON ca."organizationId" = o."id" AND ca."archivedAt" IS NULL
    WHERE o."createdAt" >= ${utcTs(desde)} AND o."createdAt" < ${utcTs(hasta)}
      AND (op."completedAt" IS NULL OR o."onboardingCompletedAt" IS NULL)
      AND ${esRegistro}
    ORDER BY o."createdAt" ASC, o."id" ASC
    LIMIT 50`) // los renglones del correo; lo demás se dice con «y N más»
  if (!filas.length) return { altas: [], total: 0 }
  const ventanas = await ventanasDelDia(desde, hasta, now)
  return { altas: filas.map(f => armarAlta(f, ventanas)), total: filas[0].total }
}

// ── El correo ───────────────────────────────────────────────────────────────────────────────────────────────────────────

interface Contenido {
  subject: string
  html: string
  text: string
}
const esContenido = (v: unknown): v is Contenido =>
  !!v && typeof v === 'object' && ['subject', 'html', 'text'].every(k => typeof (v as Record<string, unknown>)[k] === 'string')

const fechaEnPalabras = (dia: string) => {
  const texto = fromZonedTime(`${dia}T12:00:00.000`, TZ).toLocaleDateString('es-MX', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    timeZone: TZ,
  })
  return texto.charAt(0).toUpperCase() + texto.slice(1)
}

/** «12 altas se quedaron a medias ayer»: con el prefijo de prueba cabe en 60 aun con un total de seis cifras. */
const asuntoDe = (prefijo: string, total: number) =>
  `${prefijo}${total} ${total === 1 ? 'alta se quedó' : 'altas se quedaron'} a medias ayer`.slice(0, ASUNTO_MAX)

const titulo = (a: AltaAMedias) => a.negocio ?? a.nombre ?? 'Sin nombre'
const detalle = (a: AltaAMedias) =>
  [
    `Se registró a las ${formatInVenueTimezone(new Date(a.registradoEn), TZ, 'HH:mm')}`,
    a.paso,
    a.version !== null ? `oferta v${a.version}` : null,
    a.origen ? `llegó por ${a.origen}` : null,
  ]
    .filter(Boolean)
    .join(' · ')
const contacto = (a: AltaAMedias) => [a.nombre, a.correo, a.telefono, a.giro].filter(Boolean).join(' · ')

const filaHtml = (a: AltaAMedias) => {
  const ligas = [
    a.whatsapp ? `<a href="${escapeHtml(a.whatsapp)}" style="color:#000;text-decoration:underline;">Escribirle por WhatsApp</a>` : null,
    a.fichaCrm ? `<a href="${escapeHtml(a.fichaCrm)}" style="color:#000;text-decoration:underline;">Ver su ficha en el CRM</a>` : null,
  ].filter(Boolean)
  return `
      <tr>
        <td style="padding:12px 16px;border-bottom:1px solid #e5e7eb;">
          <div style="font-size:14px;font-weight:500;color:#000;">${escapeHtml(titulo(a))}</div>
          <div style="font-size:12px;color:#666;">${escapeHtml(contacto(a) || 'Sin contacto')}</div>
          <div style="font-size:12px;color:#666;">${escapeHtml(detalle(a))}</div>${ligas.length ? `\n          <div style="font-size:13px;margin-top:4px;">${ligas.join(' &nbsp;·&nbsp; ')}</div>` : ''}
        </td>
      </tr>`
}

/** El correo (estándar `docs/guides/EMAIL_STANDARDS.md`: isotipo arriba y abajo, botón negro, HTML y texto, sin emoji). */
function armarCorreo(prefijo: string, ayer: string, altas: AltaAMedias[], total: number): Contenido {
  const subject = asuntoDe(prefijo, total)
  const mas = Math.max(total - altas.length, 0)
  const embudo = `${superadminUrl()}/crm/embudo`
  const fecha = fechaEnPalabras(ayer)
  const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(subject)}</title>
</head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;line-height:1.6;margin:0;padding:0;background-color:#ffffff;color:#000000;">
  <div style="max-width:600px;margin:0 auto;padding:32px 24px;">
    <div style="padding-bottom:32px;">
      <img src="${LOGO}" alt="Avoqado" width="32" height="32" style="display:inline-block;vertical-align:middle;">
      <span style="font-size:18px;font-weight:700;color:#000;vertical-align:middle;margin-left:8px;">Avoqado</span>
    </div>
    <h1 style="margin:0 0 8px 0;font-size:28px;font-weight:400;color:#000;line-height:1.2;">Se quedaron a medias en el alta</h1>
    <p style="margin:0 0 24px 0;font-size:14px;color:#666;">Se registraron el ${escapeHtml(fecha)} y no terminaron. Escríbeles hoy.</p>
    <h2 style="margin:32px 0 12px 0;font-size:13px;font-weight:600;color:#666;text-transform:uppercase;letter-spacing:0.5px;">Altas a medias (${total})</h2>
    <table cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;border:1px solid #e5e7eb;border-radius:8px;overflow:hidden;">${altas.map(filaHtml).join('')}
    </table>${mas > 0 ? `\n    <p style="margin:8px 0 0 0;font-size:13px;color:#666;">y ${mas} más</p>` : ''}
    <div style="margin:32px 0;text-align:left;">
      <a href="${escapeHtml(embudo)}" style="display:inline-block;background-color:#000000;color:#ffffff;padding:12px 24px;border-radius:6px;text-decoration:none;font-size:14px;font-weight:600;">Abrir el embudo del CRM</a>
    </div>
    <hr style="border:none;border-top:1px solid #e5e7eb;margin:32px 0;">
    <div style="padding-top:8px;">
      <div style="margin-bottom:16px;">
        <img src="${LOGO}" alt="Avoqado" width="24" height="24" style="display:inline-block;vertical-align:middle;">
        <span style="font-size:14px;font-weight:700;color:#000;vertical-align:middle;margin-left:6px;">Avoqado</span>
      </div>
      <p style="margin:0 0 8px 0;font-size:12px;color:#999;">Servicios Tecnologicos Avo S.A. de C.V.</p>
      <p style="margin:0;font-size:12px;color:#999;">Aviso interno: sólo lo recibe el equipo de Avoqado. <a href="https://avoqado.io/privacy" style="color:#666;text-decoration:underline;">Política de Privacidad</a></p>
    </div>
  </div>
</body>
</html>`

  const text = [
    'Se quedaron a medias en el alta',
    `Se registraron el ${fecha} y no terminaron. Escríbeles hoy.`,
    '',
    `ALTAS A MEDIAS (${total})`,
    ...altas.flatMap(a => [
      `- ${titulo(a)}`,
      `  ${contacto(a) || 'Sin contacto'}`,
      `  ${detalle(a)}`,
      ...(a.whatsapp ? [`  Escribirle por WhatsApp: ${a.whatsapp}`] : []),
      ...(a.fichaCrm ? [`  Ver su ficha en el CRM: ${a.fichaCrm}`] : []),
    ]),
    ...(mas > 0 ? [`y ${mas} más`] : []),
    '',
    `Abrir el embudo del CRM: ${embudo}`,
    '',
    '---',
    'Servicios Tecnologicos Avo S.A. de C.V.',
    'Aviso interno: sólo lo recibe el equipo de Avoqado.',
  ].join('\n')

  return { subject, html, text }
}

// ── Quién puede mandar ──────────────────────────────────────────────────────────────────────────────────────────────────

interface Modo {
  modo: 'REAL' | 'PRUEBA'
  prefijoDelAsunto: string
  prefijoDeLaLlave: string
  /** Sólo en prueba: el único buzón al que sale. */
  buzon: string | null
}

/** La única decisión de quién manda y cómo (ver el encabezado). `null` = no hace nada. Lee las variables en cada llamada. */
function modo(): Modo | null {
  const servicioReal = process.env.NODE_ENV === 'production' && process.env.RENDER_SERVICE_NAME === SERVICIO_REAL
  const bandera = process.env.ALTAS_A_MEDIAS_SANDBOX === 'true'
  if (servicioReal) {
    if (bandera) throw new Error('ALTAS_A_MEDIAS_SANDBOX=true en el servicio de producción: el aviso de las altas a medias no sale')
    return { modo: 'REAL', prefijoDelAsunto: '', prefijoDeLaLlave: 'altas-a-medias', buzon: null }
  }
  const buzon = process.env.ALTAS_A_MEDIAS_SANDBOX_TO?.trim().toLowerCase()
  if (!bandera || !buzon) return null
  return { modo: 'PRUEBA', prefijoDelAsunto: '[PRUEBA] ', prefijoDeLaLlave: 'altas-a-medias-prueba', buzon }
}

/** La llave de Resend: cabe en 256 con cualquier correo (r2 #14). */
const llaveDe = (m: Modo, dia: string, correo: string) =>
  `${m.prefijoDeLaLlave}:${dia}:${crypto.createHash('sha256').update(correo.toLowerCase()).digest('hex').slice(0, 16)}`

// ── Apartar, mandar y retomar ───────────────────────────────────────────────────────────────────────────────────────────

/** La primera lectura de una vuelta es pura: un corte de conexión (la estampida de la hora en punto) tiene dos intentos más. */
const entryRead = <T>(context: string, read: () => Promise<T>) =>
  retry(read, { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context })

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

interface Renglon {
  day: string
  correo: string
  createdAt: Date
  attempts: number
}

/**
 * Manda el correo guardado de un renglón y lo marca, sólo mientras siga siendo nuestro (`reservedAt` = la marca de esta vuelta).
 * A 15 min de vencer la llave ya no se manda y el renglón se cierra: se pregunta ANTES de llamar a Resend y otra vez en
 * `antesDeMandar` (la última pregunta antes de enviar). Un rechazo que no va a cambiar también lo cierra; uno transitorio (un 409 de la
 * misma llave en vuelo incluido) suma un intento y la retoma lo vuelve a intentar dentro de las 24 h. Cerrado o enviado, el contenido
 * se vacía (no se guardan datos de prospectos de más). `inicio` = el reloj real cuando se tomó `now`: `ahora` corre con él para que
 * una vuelta larga no se pase del margen.
 */
async function entregar(m: Modo, r: Renglon, contenido: Contenido, now: Date, inicio: number): Promise<void> {
  const vence = r.createdAt.getTime() + DIA_MS - MARGEN_DE_LA_LLAVE_MS
  const porVencer = () => now.getTime() + (Date.now() - inicio) >= vence
  let ok = false
  let cerrar = false
  let fallo = ''
  if (porVencer()) {
    cerrar = true
    fallo = LLAVE_POR_VENCER
  } else {
    try {
      const result = await emailService.sendEmailWithResult({
        to: r.correo,
        ...contenido,
        idempotencyKey: llaveDe(m, r.day, r.correo),
        antesDeMandar: () => (porVencer() ? LLAVE_POR_VENCER : null),
      })
      ok = result.ok
      fallo = ok ? '' : (result.errorCode ?? 'not sent')
      cerrar = !ok && (fallo === LLAVE_POR_VENCER || (result.transient === false && fallo !== EN_VUELO))
    } catch (error) {
      fallo = errorText(error)
    }
  }
  if (!ok) {
    const detalle = { day: r.day, error: fallo, attempt: r.attempts + 1, cerrado: cerrar }
    if (cerrar) logger.error('[altas-a-medias] El aviso de las altas a medias no salió y ese destinatario se cierra', detalle)
    else logger.warn('[altas-a-medias] El aviso de las altas a medias no salió; se retoma', detalle)
  }
  await prisma.avisoAltasAMedias.updateMany({
    where: { day: r.day, correo: r.correo, reservedAt: now },
    data: ok
      ? { status: 'ENVIADO', content: {} }
      : cerrar
        ? { status: CERRADO, content: {} }
        : { status: 'FALLO', attempts: { increment: 1 } },
  })
}

/**
 * Termina lo que una vuelta anterior dejó a medias: renglones de hoy o de ayer, de menos de 24 h, del modo de ahora (y en prueba,
 * sólo del buzón de prueba, r2 #8), `APARTADO` desde hace más de 10 min o `FALLO` (transitorio; lo cerrado es `CERRADO` y no se
 * toma). Cada uno se toma con un compare-and-set sobre su estado y su marca, así que dos vueltas nunca lo mandan las dos.
 */
async function retomar(m: Modo, hoy: string, now: Date, inicio: number): Promise<void> {
  const pendientes = await entryRead('altas-a-medias.retoma', () =>
    prisma.avisoAltasAMedias.findMany({
      where: {
        day: { in: [addDays(hoy, -1), hoy] },
        createdAt: { gt: new Date(now.getTime() - DIA_MS) },
        modo: m.modo,
        ...(m.buzon ? { correo: m.buzon } : {}),
        OR: [{ status: 'APARTADO', reservedAt: { lt: new Date(now.getTime() - APARTADO_VENCIDO_MS) } }, { status: 'FALLO' }],
      },
      select: { day: true, correo: true, status: true, attempts: true, reservedAt: true, createdAt: true, content: true },
      orderBy: [{ day: 'asc' }, { correo: 'asc' }],
      take: 40,
    }),
  )
  for (const fila of pendientes) {
    try {
      if (!esContenido(fila.content)) {
        logger.error('[altas-a-medias] Un aviso apartado no trae el correo guardado para repetirlo', { day: fila.day })
        continue
      }
      const { count } = await prisma.avisoAltasAMedias.updateMany({
        where: { day: fila.day, correo: fila.correo, status: fila.status, reservedAt: fila.reservedAt },
        data: { status: 'APARTADO', reservedAt: now },
      })
      if (count !== 1) continue
      await entregar(m, fila, fila.content, now, inicio)
    } catch (error) {
      // Un renglón que falla no frena a los demás ni al aviso de hoy.
      logger.error('[altas-a-medias] Un aviso no se pudo retomar', { day: fila.day, error: errorText(error) })
    }
  }
}

/**
 * Cierra y vacía lo de más de 24 h que todavía guarda el correo (`APARTADO` o `FALLO`): la retoma ya no lo toma (la llave de Resend
 * venció) y, sin esto, una caída de más de un día dejaba guardados los datos de los prospectos para siempre. De cualquier modo y
 * buzón: lo viejo no se manda en ninguno. Acotado; lo que sobre lo cierra la vuelta siguiente.
 */
async function barrer(now: Date): Promise<void> {
  await entryRead('altas-a-medias.barrido', () =>
    prisma.avisoAltasAMedias.updateMany({
      where: { createdAt: { lt: new Date(now.getTime() - DIA_MS) }, status: { in: ['APARTADO', 'FALLO'] } },
      data: { status: CERRADO, content: {} },
      limit: BARRIDO_MAX,
    }),
  )
}

/** La hora de la vuelta (`ahora`) y el reloj real con que se tomó (`real`, para medir lo que tarde lo que sigue). */
interface Hora {
  ahora: Date
  real: number
}

/** ¿`ahora` cae en el día `hoy` y entre 08:00 y 11:59 de CDMX? */
const enLaVentana = (ahora: Date, hoy: string) => {
  const hora = formatInVenueTimezone(ahora, TZ, 'HH:mm')
  return todayInMexico(ahora) === hoy && hora >= DESDE && hora <= HASTA
}

/**
 * En UNA transacción y bajo el candado del día: aparta un renglón por destinatario de AHORA, o ninguno. La hora se lee DESPUÉS del
 * candado (la lista y la espera del candado pudieron cruzar las 12:00): fuera de la ventana no aparta, y esa hora es la del apartado.
 * Devuelve a quién y con qué hora, o `null` si no apartó.
 */
async function apartar(m: Modo, hoy: string, contenido: Contenido, reloj: () => Hora): Promise<{ correos: string[]; hora: Hora } | null> {
  return prisma.$transaction(async tx => {
    await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`altas-a-medias:${hoy}`}, 0))`)
    if (await tx.avisoAltasAMedias.findFirst({ where: { day: hoy }, select: { day: true } })) return null
    const hora = reloj()
    if (!enLaVentana(hora.ahora, hoy)) return null
    // Se relee aquí, después del candado (r3 #11): quitar a alguien un segundo antes cuenta.
    const lista = m.buzon ? [m.buzon] : await getDestinatariosDelAlta(tx)
    const correos = [...new Set(lista.map(c => c.trim().toLowerCase()).filter(Boolean))]
    if (!correos.length) return null
    await tx.avisoAltasAMedias.createMany({
      data: correos.map(correo => ({
        day: hoy,
        correo,
        modo: m.modo,
        status: 'APARTADO',
        attempts: 0,
        reservedAt: hora.ahora,
        createdAt: hora.ahora,
        content: { ...contenido },
      })),
    })
    return { correos, hora }
  })
}

/**
 * Una vuelta de la tarea (ver el encabezado). Secuencial a propósito: son unos cuantos correos al día. Lo que lance (la base caída,
 * una marca que no se pudo escribir, la bandera en producción) lo atrapa la tarea; lo apartado queda en su renglón y la vuelta
 * siguiente lo retoma.
 */
export async function runAvisoAltasAMedias(now: Date = new Date()): Promise<void> {
  const m = modo()
  if (!m) return
  const inicio = Date.now()
  const hoy = todayInMexico(now)
  await barrer(now)
  await retomar(m, hoy, now, inicio)

  // La retoma pudo tardar (reintentos, Resend lento): la ventana usa la hora de AHORA, no la de arranque. Es una salida barata; la que
  // decide es la de dentro del candado.
  const reloj = (): Hora => {
    const real = Date.now()
    return { ahora: new Date(now.getTime() + (real - inicio)), real }
  }
  const { ahora } = reloj()
  if (!enLaVentana(ahora, hoy)) return
  // Cualquier renglón de hoy, de cualquier estado: el día ya se apartó.
  if (await prisma.avisoAltasAMedias.findFirst({ where: { day: hoy }, select: { day: true } })) return

  const ayer = addDays(hoy, -1)
  const { altas, total } = await altasAMediasDelDia(ayer, ahora)
  if (!altas.length) return // nadie a medias: sin renglón, la vuelta siguiente vuelve a mirar hasta las 11:59

  const contenido = armarCorreo(m.prefijoDelAsunto, ayer, altas, total)
  const apartado = await apartar(m, hoy, contenido, reloj)
  if (!apartado) return
  const { correos, hora } = apartado
  for (const correo of correos) {
    try {
      await entregar(m, { day: hoy, correo, createdAt: hora.ahora, attempts: 0 }, contenido, hora.ahora, hora.real)
    } catch (error) {
      logger.error('[altas-a-medias] Un aviso apartado no se pudo marcar; la retoma lo termina', { day: hoy, error: errorText(error) })
    }
  }
}
