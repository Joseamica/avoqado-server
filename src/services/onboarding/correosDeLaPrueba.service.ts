/**
 * Los correos automáticos de un negocio nuevo durante su prueba (hz:7ec64f51:D3). Una vez al día (`correos-de-la-prueba.job.ts`) mira
 * qué le falta a cada negocio HOY y le manda a lo más UN correo. Promesa: docs/audit/2026-12-23-correos-automaticos-prueba/ del workspace.
 *
 *  - Documentos (2, 3A/3B/3C, 4, 4B): sólo con `kycStatus` NOT_SUBMITTED y sin cuenta de cobros; se detienen al tocar «Enviar a Revisión».
 *    El 4 y el 4B tampoco salen si ya cobra en línea: dicen «no cobras con tarjeta».
 *  - Terminal (7B, 7C): con los documentos aprobados y sin terminal ni pedido pagado o por SPEI en camino.
 *  - Primer cobro (8): con la terminal activa y la cuenta de cobros lista, hasta el primer cobro con tarjeta por Avoqado.
 *  - IA (9): con ventas y sin haberla conectado. Es un consejo: lleva liga de baja y la respeta. Los demás son avisos de su cuenta.
 *  La bienvenida (1), los avisos de sus documentos (5, 6 y 7) y los del fin de la prueba ya existían y NO viven aquí.
 *
 * Cada etapa tiene su ventana de días: la que no salió a tiempo (servidor caído, día ocupado) se salta, nunca sale atrasada de golpe.
 * 🔴 Una vez por etapa y nunca dos el mismo día al mismo destinatario: lo garantizan las dos llaves únicas de `CorreoDeLaPrueba`, cuya fila
 * se crea ANTES de mandar. Si no se sabe si salió (se cayó el proceso, no contestó Resend), la fila se queda y no se repite.
 * 🔴 Apagado sin `CORREOS_DE_LA_PRUEBA_DESDE`; con ella, sólo los negocios dados de alta desde ese día en su zona horaria.
 */
import { Prisma, type VenueType, type VerificationStatus } from '@prisma/client'
import { env, FRONTEND_URL } from '@/config/env'
import logger from '@/config/logger'
import { isAnnouncementEmailOn } from '@/services/announcements/announcementEmailPreference.service'
import { AVISO_ENVIADO } from '@/services/billing/avisosDelBasico'
import { cabecerasDeBaja } from '@/services/crm/email/footer'
import { isBlocked } from '@/services/crm/email/optOut.service'
import { pagoPorAvoqadoSql } from '@/services/crm/clientFacts'
import { getPlanState } from '@/services/dashboard/planState.service'
import { conNegocio } from '@/services/demo/candadoDemo'
import emailService from '@/services/email.service'
import { campanasPausadasPorCupo, esErrorDeCupo } from '@/services/email/resendQuota'
import { isSuppressed, normalizeEmail } from '@/services/marketing/emailSuppression.service'
import { diaLocal, diasHastaElFin } from '@/services/planesLibres/avisosDelPlan.service'
import { conPlazo } from '@/utils/conPlazo'
import { venueEndOfDay, venueStartOfDay, zonaValida } from '@/utils/datetime'
import prisma from '@/utils/prismaClient'
import { retry, shouldRetryDbConnectionError } from '@/utils/retry'
import { utcTs } from '@/utils/sqlDates'
import { isDeliverableRecipient } from '@/utils/undeliverableEmail'
import { signUnsubscribeToken } from '@/utils/unsubscribeToken'
import { duenoDeLosAvisos, ligaDeDocumentos } from './ligaDeDocumentos'
import { armarCorreo, documentosQuePide, type Correo, type Documento } from './correosDeLaPrueba.textos'

const DIA_MS = 86_400_000
const PAGINA = 200
const PAUSA_ENTRE_ENVIOS_MS = 500 // Resend: 2 por segundo
const ENVIO_TOPE_MS = 30_000
/**
 * El plan gratis de Resend da 100 correos al día para TODO el servidor (login y recibos incluidos).
 * ponytail: un tope fijo por corrida; quien no alcanzó va al día siguiente. Súbelo (o quítalo) al pagar Resend.
 */
export const TOPE_POR_CORRIDA = 50

/** Lo que se sabe de un negocio para decidir. Quién escribe cada dato: la promesa y el reporte de hz:7ec64f51:D3. */
export interface Hechos {
  venueId: string
  nombre: string
  slug: string
  giro: VenueType
  zona: string
  /** null = no lo ha dicho: el alta corta no lo pregunta. */
  esEmpresa: boolean | null
  /** Cuando terminó su alta. */
  alta: Date
  kycStatus: VerificationStatus
  aprobadoEn: Date | null
  documentos: Record<Documento, boolean>
  /** Desde cuándo tiene cuenta de cobros (la del negocio o la de su organización); null = todavía no puede cobrar. */
  cuentaLista: Date | null
  terminalActivaDesde: Date | null
  /** Tiene una terminal de cobro, o ya la compró. */
  conTerminal: boolean
  cobroConTarjeta: boolean
  conVentas: boolean
  iaConectada: boolean
  /** Las etapas que ya salieron. */
  etapas: string[]
}

/** 3A, 3B y 3C son una sola etapa: el dueño recibe uno de los tres. */
const etapaDe = (correo: Correo) => (correo.startsWith('3') ? '3' : correo)

/** El correo que le toca HOY por lo que le falta, o null. Los días son del calendario del negocio. Pura. */
export function correoQueToca(h: Hechos, ahora: Date): Correo | null {
  const diasDesde = (d: Date) => diasHastaElFin(d, ahora, h.zona)
  const siNoSalio = (correo: Correo) => (h.etapas.includes(etapaDe(correo)) ? null : correo)
  const dias = diasDesde(h.alta)

  if (h.kycStatus === 'NOT_SUBMITTED' && !h.cuentaLista) {
    const pide = documentosQuePide(h.esEmpresa === true)
    const listos = pide.filter(d => h.documentos[d]).length
    const el3 = listos === 0 ? '3C' : listos === pide.length ? '3B' : '3A'
    const correo = dias < 1 || dias > 20 ? null : dias < 3 ? '2' : dias < 7 ? el3 : h.cobroConTarjeta ? null : dias < 14 ? '4' : '4B'
    if (correo && siNoSalio(correo)) return correo
  }
  if (h.kycStatus === 'VERIFIED' && h.aprobadoEn && !h.conTerminal) {
    const d = diasDesde(h.aprobadoEn)
    const correo = d < 3 || d > 16 ? null : d < 10 ? '7B' : '7C'
    if (correo && siNoSalio(correo)) return correo
  }
  if (h.terminalActivaDesde && h.cuentaLista && !h.cobroConTarjeta) {
    const d = diasDesde(h.terminalActivaDesde > h.cuentaLista ? h.terminalActivaDesde : h.cuentaLista)
    if (d >= 2 && d <= 8 && siNoSalio('8')) return '8'
  }
  return dias >= 10 && h.conVentas && !h.iaConectada ? siNoSalio('9') : null
}

/**
 * Los hechos de una página de negocios, en UNA consulta: cada pregunta es un `EXISTS` que se detiene en la primera fila. Sólo altas que
 * terminó su dueño (`onboardingCompletedAt` del negocio y de su organización: una sucursal que creó el SUPERADMIN o el panel no lo
 * trae), en operación, sin demos, y con algo reciente (las ventanas de `correoQueToca`, con margen). Las ligas de los documentos nunca
 * salen de la base: sólo si están.
 */
async function leerHechos(desde: string, ahora: Date, cual: { despues: string | null } | { venueId: string }): Promise<Hechos[]> {
  const hace = (dias: number) => new Date(ahora.getTime() - dias * DIA_MS)
  const alta = Prisma.sql`GREATEST(v."onboardingCompletedAt", o."onboardingCompletedAt")`
  // La cuenta con la que cobra: la suya o, si no tiene, la de su organización (`getEffectivePaymentConfig`).
  const cuentaLista = Prisma.sql`COALESCE(vpc."createdAt", opc."createdAt")`
  const filas = await prisma.$queryRaw<Array<Omit<Hechos, 'documentos'> & Record<Documento, boolean>>>`
    SELECT v."id" AS "venueId", v."name" AS "nombre", v."slug", v."type"::text AS "giro", v."timezone" AS "zona",
      v."entityType" = 'PERSONA_MORAL' AS "esEmpresa", ${alta} AS "alta", v."kycCompletedAt" AS "aprobadoEn",
      -- Mandó sus documentos por la liga que le dio el equipo (linkRequestToVenueTx, que no toca kycStatus): ya los tenemos.
      CASE WHEN v."kycStatus" = 'NOT_SUBMITTED' AND EXISTS (SELECT 1 FROM "DocumentRequestVenueLink" l WHERE l."venueId" = v."id")
        THEN 'PENDING_REVIEW' ELSE v."kycStatus"::text END AS "kycStatus",
      COALESCE(v."idDocumentUrl", '') <> '' AS "ine", COALESCE(v."rfcDocumentUrl", '') <> '' AS "constancia",
      COALESCE(v."comprobanteDomicilioUrl", '') <> '' AS "domicilio", COALESCE(v."caratulaBancariaUrl", '') <> '' AS "caratula",
      COALESCE(v."actaDocumentUrl", '') <> '' AS "acta", COALESCE(v."poderLegalUrl", '') <> '' AS "poder",
      ${cuentaLista} AS "cuentaLista", t."activa" AS "terminalActivaDesde",
      (t."cuantas" > 0 OR EXISTS (
        SELECT 1 FROM "TerminalOrder" ped WHERE ped."venueId" = v."id"
          -- Por SPEI, también el que espera su transferencia o su comprobante: ofrecérsela otra vez lo haría pagar dos veces.
          AND ped."paymentStatus" IN ('PAID', 'PROOF_UPLOADED', 'AWAITING_PROOF', 'REJECTED') AND ped."fulfillmentStatus" <> 'CANCELLED'
      )) AS "conTerminal",
      EXISTS (
        SELECT 1 FROM "Payment" p WHERE p."venueId" = v."id" AND p."status" = 'COMPLETED' AND p."amount" > 0
          AND p."type" NOT IN ('TEST', 'REFUND', 'ADJUSTMENT') AND ${pagoPorAvoqadoSql('p')}
      ) AS "cobroConTarjeta",
      EXISTS (
        SELECT 1 FROM "Payment" p WHERE p."venueId" = v."id" AND p."status" = 'COMPLETED' AND p."amount" > 0
          AND p."type" NOT IN ('TEST', 'REFUND', 'ADJUSTMENT')
      ) AS "conVentas",
      -- Claude o ChatGPT autorizados alguna vez por OAuth: la llave de renovación se revoca, no se borra. Es de la ORGANIZACIÓN.
      EXISTS (SELECT 1 FROM "mcp_refresh_tokens" ia WHERE ia."activeOrg" = v."organizationId") AS "iaConectada",
      ARRAY(SELECT c."etapa" FROM "CorreoDeLaPrueba" c WHERE c."venueId" = v."id") AS "etapas"
    FROM "Venue" v
    JOIN "Organization" o ON o."id" = v."organizationId"
    LEFT JOIN "VenuePaymentConfig" vpc ON vpc."venueId" = v."id"
    LEFT JOIN "OrganizationPaymentConfig" opc ON opc."organizationId" = v."organizationId"
    LEFT JOIN LATERAL (
      SELECT COUNT(*) AS "cuantas", MIN(ter."activatedAt") AS "activa" FROM "Terminal" ter
      WHERE ter."venueId" = v."id" AND ter."type" IN ('TPV_ANDROID', 'TPV_IOS') AND ter."status" <> 'RETIRED'
    ) t ON true
    WHERE v."status" IN ('ONBOARDING', 'PENDING_ACTIVATION', 'ACTIVE') AND v."demoExpiresAt" IS NULL
      AND v."onboardingCompletedAt" IS NOT NULL AND o."onboardingCompletedAt" IS NOT NULL
      AND ${alta} >= ${utcTs(new Date(new Date(`${desde}T00:00:00.000Z`).getTime() - DIA_MS))}
      AND (${alta} >= ${utcTs(hace(45))} OR v."kycCompletedAt" >= ${utcTs(hace(20))}
        OR t."activa" >= ${utcTs(hace(12))} OR ${cuentaLista} >= ${utcTs(hace(12))})
      AND ${'venueId' in cual ? Prisma.sql`v."id" = ${cual.venueId}` : cual.despues === null ? Prisma.sql`true` : Prisma.sql`v."id" < ${cual.despues}`}
    ORDER BY v."id" DESC -- los más nuevos primero: si el cupo no alcanza, su ventana es la más corta
    LIMIT ${PAGINA}`
  return filas.map(({ ine, constancia, domicilio, caratula, acta, poder, ...h }) => ({
    ...h,
    esEmpresa: h.esEmpresa ?? (acta || poder ? true : null),
    documentos: { ine, constancia, domicilio, caratula, acta, poder },
  }))
}

/** Lo que le toca hoy, si se dio de alta desde el día de arranque (en su zona horaria). */
const tocaHoy = (h: Hechos, desde: string, ahora: Date): Correo | null => (fecha(h.alta, h.zona) >= desde ? correoQueToca(h, ahora) : null)

/** `YYYY-MM-DD` de `instante` en la zona del negocio. */
const fecha = (instante: Date, zona: string) => diaLocal(instante, zona).toISOString().slice(0, 10)

/**
 * ¿Hoy (en la zona del negocio) ya le llegó, o le va a llegar, otro correo de su cuenta? Un aviso de sus documentos o de su suscripción
 * (`Notification` con correo), un aviso de su plan en cualquiera de sus negocios, u otro de los nuestros.
 */
async function diaOcupado(staffId: string, email: string, zona: string, ahora: Date): Promise<boolean> {
  const hoy = { gte: venueStartOfDay(zonaValida(zona), ahora) }
  const enDias = (n: number) => {
    const dia = new Date(ahora.getTime() + n * DIA_MS)
    return { gte: venueStartOfDay(zonaValida(zona), dia), lte: venueEndOfDay(zonaValida(zona), dia) }
  }
  // ponytail: 500 negocios por dueño; el resto no se mira.
  const suyos = await prisma.staffVenue.findMany({
    where: { staffId, role: 'OWNER', active: true },
    select: { venueId: true },
    take: 500,
  })
  const deLosSuyos = { venueId: { in: suyos.map(s => s.venueId) } }
  const select = { id: true } as const
  const encontrados = await Promise.all([
    prisma.correoDeLaPrueba.findFirst({ where: { email, creadoEn: hoy }, select }),
    prisma.notification.findFirst({
      where: {
        recipientId: staffId,
        createdAt: hoy,
        OR: [
          { type: { in: ['KYC_IN_REVIEW', 'KYC_APPROVED', 'KYC_REJECTED'] }, channels: { has: 'EMAIL' } },
          // El aviso de Stripe guarda sólo el de la campana (`IN_APP`) y manda su correo aparte.
          { type: { in: ['SUBSCRIPTION_TRIAL_ENDING', 'PAYMENT_FAILED'] } },
        ],
      },
      select,
    }),
    // Los sellos de `plan-renewal-reminder` y `plan-winback`. En una prueba regalada (sin Stripe) `freeTrialNoticeFor` guarda la fecha
    // ANUNCIADA, no la del envío: ahí cuenta cuándo se selló la fila.
    prisma.venueFeature.findFirst({
      where: {
        ...deLosSuyos,
        OR: [
          { renewalReminderSentAt: hoy },
          { winbackSentAt: hoy },
          { freeTrialNoticeFor: { ...hoy, lte: ahora } },
          { stripeSubscriptionId: null, freeTrialNoticeFor: { not: null }, updatedAt: hoy },
          // Stripe avisa 3 días antes de que termine su prueba, y el día en que termina cobra (o no puede): a la hora en que empezó, que
          // puede ser después de esta corrida.
          { endDate: enDias(3) },
          { endDate: enDias(0) },
          { trialEndDate: enDias(0) }, // al terminar borra `endDate`; si el banco no paga, el rechazo llega una hora después
        ],
      },
      select,
    }),
    prisma.avisoDelPlan.findFirst({ where: { ...deLosSuyos, OR: [{ enviadoEn: hoy }, { estado: 'PENDIENTE' }] }, select }),
    prisma.activityLog.findFirst({ where: { ...deLosSuyos, action: AVISO_ENVIADO, createdAt: hoy }, select }),
  ])
  return encontrados.some(Boolean)
}

/** Cuándo termina su prueba VIGENTE, según el estado común del plan (`getPlanState`, estricto), o null si no está en prueba. */
async function finDeSuPrueba(venueId: string): Promise<Date | null> {
  const plan = await getPlanState(venueId)
  if (plan.grandfathered) return null
  if (plan.planLocal) return plan.planLocal.tipo === 'PRUEBA' ? new Date(plan.planLocal.hasta) : null
  if (plan.planId) return null // un plan nuevo ya pagado
  return plan.state === 'trial' && plan.trialEndsAt ? new Date(plan.trialEndsAt) : null
}

/** Le manda a UN negocio el correo que le toca hoy, si nada lo impide. `true` si se intentó mandar. */
async function mandarElDeHoy(venueId: string, desde: string, ahora: Date): Promise<boolean> {
  // Otra vez, ya solo: entre la lista y este momento pudo enviar sus documentos, comprar su terminal o cobrar.
  const [h] = await leerHechos(desde, ahora, { venueId })
  const correo = h && tocaHoy(h, desde, ahora)
  if (!correo) return false

  const dueno = await duenoDeLosAvisos(venueId)
  const persona = dueno && (await prisma.staff.findUnique({ where: { id: dueno.staffId }, select: { email: true, firstName: true } }))
  if (!dueno || !persona?.email) return false
  const email = normalizeEmail(persona.email)
  if (!isDeliverableRecipient(email, 'correosDeLaPrueba', { venueId, correo })) return false
  // El 9 es un consejo: además respeta la baja de los anuncios de Avoqado y la de las campañas.
  if (correo === '9' ? (await isBlocked(email)) || !(await isAnnouncementEmailOn(dueno.staffId)) : await isSuppressed(email)) return false
  if (await diaOcupado(dueno.staffId, email, h.zona, ahora)) return false

  // El 4B dice cuándo termina su prueba y el 9 dice «Está incluido en tu prueba»: sin prueba vigente no salen.
  const fin = correo === '4B' || correo === '9' ? await finDeSuPrueba(venueId) : null
  const diasDePrueba = fin ? diasHastaElFin(ahora, fin, h.zona) : 0
  if ((correo === '4B' || correo === '9') && diasDePrueba < 1) return false

  if (correo === '9' && !env.BASE_URL) throw new Error('Falta BASE_URL: la liga de baja saldría rota')
  const baja = `${env.BASE_URL}/api/v1/public/unsubscribe?token=${signUnsubscribeToken({ staffId: dueno.staffId, venueId, category: 'ANNOUNCEMENTS' })}`
  const armado = armarCorreo(correo, {
    nombre: (persona.firstName ?? '').trim().split(/\s+/)[0],
    negocio: h.nombre,
    panel: `${FRONTEND_URL}/venues/${encodeURIComponent(h.slug)}`,
    subir: ligaDeDocumentos(venueId, dueno.staffId),
    giro: h.giro,
    esEmpresa: h.esEmpresa,
    documentos: h.documentos,
    diasDesdeElAlta: diasHastaElFin(h.alta, ahora, h.zona),
    diasDePrueba,
    finDeLaPrueba: fin ? fin.toLocaleDateString('es-MX', { day: 'numeric', month: 'long', timeZone: zonaValida(h.zona) }) : '',
    baja,
  })

  // 🔴 Apartar ANTES de mandar. Otra corrida, u otro negocio del mismo dueño, ya lo tiene: P2002, y aquí no sale nada.
  let fila: { id: string }
  try {
    fila = await prisma.correoDeLaPrueba.create({
      data: { venueId, etapa: etapaDe(correo), correo, email, dia: fecha(ahora, h.zona), creadoEn: ahora },
      select: { id: true },
    })
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') return false
    throw error
  }

  const envio = await conPlazo(
    conNegocio(venueId, () =>
      emailService.sendEmailWithResult({
        to: email,
        ...armado,
        replyTo: process.env.ONBOARDING_NOTIFICATIONS_EMAIL || 'onboarding@avoqado.io',
        idempotencyKey: `correo-de-la-prueba-${fila.id}`,
        ...(correo === '9' ? { headers: cabecerasDeBaja(baja) } : {}),
      }),
    ),
    ENVIO_TOPE_MS,
  ).catch((error: unknown) => {
    logger.error('[Correos de la prueba] El envío no contestó', { venueId, correo, error })
    return null
  })

  if (envio?.ok) {
    await prisma.correoDeLaPrueba.update({ where: { id: fila.id }, data: { enviadoEn: ahora } })
    logger.info('[Correos de la prueba] Enviado', { venueId, correo })
  } else if (envio && (envio.notSent || [401, 403, 422, 429].includes(envio.statusCode ?? 0) || esErrorDeCupo(envio.errorCode))) {
    // Seguro que NO salió (no se llamó a Resend, o lo rechazó: llave, dominio, datos o cupo): se suelta para otro día.
    await prisma.correoDeLaPrueba.delete({ where: { id: fila.id } })
    logger.warn('[Correos de la prueba] No salió; se intenta otro día', { venueId, correo, codigo: envio.errorCode })
  } else {
    logger.error('[Correos de la prueba] No se sabe si salió: no se repite', { venueId, correo, codigo: envio?.errorCode })
  }
  return true
}

/** La corrida del día. `desde`, `ahora` y `pausaMs` sólo los pasan las pruebas. */
export async function mandarCorreosDeLaPrueba(
  opciones: { desde?: string; ahora?: Date; pausaMs?: number } = {},
): Promise<{ intentados: number }> {
  const { desde = env.CORREOS_DE_LA_PRUEBA_DESDE, ahora = new Date(), pausaMs = PAUSA_ENTRE_ENVIOS_MS } = opciones
  let intentados = 0
  if (!desde) return { intentados }

  for (let despues: string | null = null; ; ) {
    const pagina = await retry(() => leerHechos(desde, ahora, { despues }), {
      retries: 2,
      initialDelay: 1500,
      shouldRetry: shouldRetryDbConnectionError,
      context: 'correos-de-la-prueba.leerHechos',
    })
    for (const h of pagina) {
      // Un negocio que falla no detiene a los demás.
      try {
        if (!tocaHoy(h, desde, ahora)) continue
        if (intentados >= TOPE_POR_CORRIDA || campanasPausadasPorCupo(ahora)) {
          logger.warn('[Correos de la prueba] Se detiene por el cupo de correo; los demás esperan a otro día', { intentados })
          return { intentados }
        }
        if (!(await mandarElDeHoy(h.venueId, desde, ahora))) continue
        intentados++
        if (pausaMs > 0) await new Promise(resolve => setTimeout(resolve, pausaMs))
      } catch (error) {
        logger.error('[Correos de la prueba] Falló un negocio', { venueId: h.venueId, error })
      }
    }
    if (pagina.length < PAGINA) return { intentados }
    despues = pagina[pagina.length - 1].venueId
  }
}
