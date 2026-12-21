/**
 * Plan State Service
 *
 * Reads the venue's PLAN_PRO base-plan lifecycle for the client "Tu plan" card and
 * performs end-of-period cancel / reactivate (cancel_at_period_end), the ONLY
 * supported way to cancel the base plan. Side-effect-free state derivation lives in
 * derivePlanState (access/basePlan.service.ts) and is shared with the superadmin overview.
 */

import { modalidadDePrueba } from '@/services/billing/modalidadDePrueba'
import { elegirFilaDelPlan } from '../access/filaDelPlan'
import prisma from '../../utils/prismaClient'
import logger from '../../config/logger'
import { BadRequestError, ConflictError, NotFoundError } from '../../errors/AppError'
import { derivePlanState, PAID_PLAN_TIER_CODES, IVA_RATE, type PlanStateValue } from '@/services/access/basePlan.service'
import { getVenueBaseTier } from '@/services/access/basePlan.service'
import { daAcceso } from '@/services/access/ventanaDeAcceso'
import { GRANDFATHER_SELECT, resolveGrandfathered } from '@/services/access/grandfather'
import {
  retrievePlanSubscription,
  type ResumenDeLaSuscripcionDelPlan,
  setSubscriptionCancelAtPeriodEnd,
  applySubscriptionCoupon,
  pauseSubscriptionCollection,
  asegurarElCorteDeLaDeuda,
  reintentarLaDeudaSola,
} from '../stripe.service'
import { logAction } from './activity-log.service'
import emailService from '../email.service'
import { resolvePlanNotificationTarget } from '@/services/access/planNotification.service'
import { cancellationAuditData, toStripeCancellationDetails, type CancellationInput } from '@/services/shared/cancellationReason'
import { hybridOfferDefinition } from '@/services/launchCampaigns/hybridOffer.schema'
import { billingPageUrl } from '@/utils/dashboardLinks'
import { MARGEN_OFERTA_MS, finDePruebaDiferible } from '../billing/cobroDiferido'
import { precioConDescuentoCents } from '../billing/descuentoDelPlan'
import { isLastDiscountedPeriod } from '../billing/ultimoPeriodoConDescuento'
import { BASIC_PLAN_DEFINITION_WHERE, isBasicPlanDefinition } from '@/services/launchCampaigns/basicPlanAccess'
import { activeGrantWhere } from '@/services/access/capabilityGrants.service'
import { numeroDeLaVigente } from '../billing/planOffer'
import {
  modoDeLaOferta,
  nombresDeLosPlanes,
  vigenteV2ParaMostrar,
  type ModoDelPlan,
  type NombresDeLosPlanes,
} from '../billing/nombresDeLosPlanes'
import { exigirCompraNuevaPermitida } from '../billing/cotizacionDeLaOferta'
import { contratosNuevosQueMandan, finDeGraciaDe, type PlanQueManda } from '@/services/planesLibres/planQueManda'
import { PLANES_LIBRES_LISTOS } from '@/services/billing/planesLibresListos'
import { tierParaAppsViejas } from '@/services/billing/planOfferV2'
import type { LoDeLaTarjeta } from '@/services/planesLibres/tuPlan.service'

/**
 * Best-effort cancellation confirmation email.
 * NEVER throws — a failure here must not block the cancellation (wrapped in try/catch,
 * matching the other plan-email sends).
 *
 * @param accessUntil - end of the already-paid period (currentPeriodEnd) the venue keeps access to
 */
async function sendCancellationEmail(venueId: string, subscriptionId: string, accessUntil: Date | null, owes: boolean): Promise<void> {
  try {
    const target = await resolvePlanNotificationTarget(venueId)
    if (!target.email) {
      logger.warn(`cancellation-email: no recipient for venue ${venueId}; skipping`)
      return
    }

    const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { slug: true } })
    const reactivateUrl = billingPageUrl(venue?.slug)

    await emailService.sendPlanCancellationEmail(target.email, {
      locale: target.locale,
      venueName: target.venueName,
      accessUntil, // unknown stays unknown: never a made-up date
      owes,
      reactivateUrl,
    })
  } catch (emailErr) {
    // Non-blocking: cancellation already succeeded; just log.
    logger.error('cancellation-email: failed to send', {
      venueId,
      subscriptionId,
      error: emailErr instanceof Error ? emailErr.message : 'Unknown error',
    })
  }
}

export interface PlanState {
  hasPlan: boolean
  state: PlanStateValue
  planTier: 'GRATIS' | 'PRO' | 'PREMIUM' | 'ENTERPRISE' | null
  planName: string | null
  interval: 'month' | 'year' | null
  price: { base: number; gross: number; currency: 'MXN' } | null
  trialEndsAt: string | null
  currentPeriodEnd: string | null
  cancelAtPeriodEnd: boolean
  suspendedAt: string | null
  gracePeriodEndsAt: string | null
  paymentMethod: { brand: string; last4: string; expMonth: number; expYear: number } | null
  stripeSubscriptionId: string | null
  /**
   * Whether the venue is GRANDFATHERED (its own `Venue.seatCapExempt`, OR its
   * `Organization.seatCapExempt` — the whole client is grandfathered, new stores included):
   * it operates as it did before the tier monetization and is exempt from BOTH the Free seat
   * cap AND every feature paywall. The dashboard reads this to suppress all FeatureGate upsells.
   */
  grandfathered: boolean
  /**
   * Whether the venue qualifies for the cancellation-retention DISCOUNT offer. True only when
   * there is an active base-plan Stripe subscription, its tenure is ≥ 30 days (past the first
   * billing cycle — the key anti-farm rule), and no discount is already active. DB-only/comped
   * plans (no Stripe sub) are never eligible. The frontend uses this to decide whether to show
   * the retention offer step; the server re-enforces it in applyRetentionOffer.
   */
  retentionOfferEligible: boolean
  /** The one obligation behind "Tu plan" (spec §4.2). Optional for older consumers; getPlanState always fills it. */
  origin?: PlanOrigin
  /** Whether the retention PAUSE can be applied right now (the same checks as applyRetentionOffer 'pause'). */
  pauseOfferEligible?: boolean
  /**
   * Plan Básico (17-nov): cómo termina la prueba de Pro, leído de la suscripción REAL — `ENDS_FREE` (trae
   * `cancel_at_period_end`: termina sin cobrar) o `RENEWS_AS_PRO`. `null` fuera de una prueba o sin Stripe.
   * La fecha es `trialEndsAt` (de arriba, sin cambiar).
   */
  trialModality?: 'RENEWS_AS_PRO' | 'ENDS_FREE' | null
  /**
   * Plan Básico (17-nov): el contrato del Básico del negocio (no terminado), para que «Tu plan» diga «Básico» y no «Gratis».
   * `active` = alguna de sus funciones cubre hoy. `price` = el de su oferta (con IVA en `gross`). `null` sin contrato.
   */
  basicPlan?: { active: boolean; name: string; price: { base: number; gross: number; currency: 'MXN' } | null } | null
  /**
   * Plan Básico: si se le ofrece el Básico publicado y desde cuándo. `availableAt` null = ya (Gratis); con un Pro vivo, el
   * fin de su periodo (o de su prueba). `canEndProNow` = Pro mensual sin la cancelación programada y en su último periodo con
   * descuento (o sin descuento): la MISMA regla del aviso «Tu Pro sube» (`isLastDiscountedPeriod`). `null` sin Básico
   * publicado, con el Básico ya contratado, con Premium, anual, contrato de campaña o grandfathered.
   */
  basicOffer?: {
    availableAt: string | null
    price: { base: number; gross: number; currency: 'MXN' }
    canEndProNow: boolean
    discountEndsAt: string | null
  } | null
  /**
   * A7, sólo con una v2 vigente: el id del plan del negocio (hasta el bloque B, su tier clásico; `FREE` si nada cobra ni da acceso,
   * `origin.kind: 'NONE'`, Codex código r3 #3). Con una v2,
   * `planName` es además el nombre de ese plan en la vigente. Con la v1 el campo no existe y `planName` es el de hoy. Lo pone quien
   * ya leyó la oferta (`conElPlanDeLaV2`: «Tu plan» y el MCP), nunca `getPlanState`.
   * B4: con un contrato nuevo que manda (local o híbrido v2), lo pone `getPlanState` (el plan del contrato) y `conElPlanDeLaV2` lo
   * respeta. Sin contrato nuevo la llave sigue AUSENTE.
   */
  planId?: string | null
  /** B4, sólo con un contrato nuevo que manda: «pagado hasta» (fin de la cobertura continua, sin la gracia), ISO. */
  pagadoHasta?: string | null
  /** B4, sólo con un contrato nuevo que manda: `pagadoHasta` + 3 días de gracia, ISO. */
  finDeGracia?: string | null
  /** B4, sólo con un contrato nuevo que manda: el contrato LOCAL que gana (prueba, prepago, cortesía o prórroga); `null` con uno híbrido. */
  planLocal?: { tipo: string; planId: string; planName: string; hasta: string; finDeGracia?: string } | null
  /**
   * Planes libres E9, sólo si quien llama lo pide (`conBotones`: «Tu plan» y el MCP) y el negocio tiene contratos nuevos: la tarjeta
   * guardada para cobrarse al terminar (`seCobraEl` = el fin de la cobertura de hoy, ISO), los avisos de pago, los botones que se
   * ofrecen, «Sube a…» y el mensaje del cobro. Sólo se muestra: cada botón lo vuelve a decidir su ruta.
   */
  cobroAlVencer?: LoDeLaTarjeta['cobroAlVencer']
  pagoManual?: LoDeLaTarjeta['pagoManual']
  botones?: LoDeLaTarjeta['botones']
  /**
   * B2-S2 (Codex d3 plan r2 H5): sólo para quien pinta «Tu plan» (`conBotones`) y con el interruptor prendido. LIBRES = la página nueva;
   * CLASICO = la de hoy (también el negocio grandfathered); DESCONOCIDO = la oferta no se pudo leer. Sin el campo, la de hoy.
   */
  modoDelPlan?: ModoDelPlan
  planDeLaTarjeta?: LoDeLaTarjeta['planDeLaTarjeta']
  pagaDoce?: LoDeLaTarjeta['pagaDoce']
  subeA?: LoDeLaTarjeta['subeA']
  mensajeDelCobro?: LoDeLaTarjeta['mensajeDelCobro']
  cobroFallido?: LoDeLaTarjeta['cobroFallido']
  pasaAGratisEl?: LoDeLaTarjeta['pasaAGratisEl']
  /** Ola E r4: lo que autorizó pagar (su suscripción o su tarjeta guardada), del estado común; con los botones. */
  obligacion?: LoDeLaTarjeta['obligacion']
}

/** Where "Tu plan" comes from: ONE obligation, with its own tier, price and dates (spec §4.2). */
export interface PlanOrigin {
  kind: 'CLASSIC' | 'CONTRACT' | 'COMP' | 'NONE'
  tier: 'PRO' | 'PREMIUM' | null
  /** Pesos: IVA-inclusive `gross`, ex-IVA `base`. CONTRACT: what its last paid period charged (offer price before any; null if unreadable). */
  price: { base: number; gross: number; currency: 'MXN' } | null
  interval: 'month' | 'year' | null
  /** End of the paid period (CLASSIC: Stripe; CONTRACT: paidThrough; COMP: until when, null = no end date). */
  currentPeriodEnd: string | null
  /** When it stops renewing, if that is scheduled. */
  cancelAt: string | null
  contractId: string | null
  contractRevision: number | null
  /** The Stripe subscription behind it (CLASSIC or CONTRACT): what a "Pro ↔ Premium" replacement replaces. */
  subscriptionId: string | null
  /** The contract purchase's last billing issue, for "pago pendiente". */
  paymentIssue: string | null
  /**
   * D3: COMP con fecha (prueba REGALADA) — el día del primer cobro si el dueño se queda HOY con su plan (= fin de la
   * prueba). Sólo cuando faltan ≥ 72 h (`MARGEN_OFERTA_MS`); si no, `null` y Facturación no lo ofrece. Opcional y nuevo.
   */
  firstChargeAt?: string | null
  /**
   * D5: CLASSIC con un cupón vigente — lo que paga con el descuento (con IVA), cuánto descuenta y hasta cuándo. `price`
   * sigue siendo el de lista. Nuevo y opcional: un cliente anterior lo ignora.
   */
  discount?: {
    gross: number
    percentOff: number | null
    /** `once`: sólo el siguiente cobro · `repeating`: hasta `endsAt` · `forever`: sin fin. */
    duration: 'once' | 'repeating' | 'forever'
    endsAt: string | null
  } | null
  /**
   * Planes editables (B2, Task 7): un `CLASSIC` cuya prueba SIN tarjeta todavía no tiene con qué cobrarse (Stripe la cancelará al
   * terminar). Sólo viaja entonces: «Tu plan» dice «pon tu tarjeta para seguir» en vez de «se renueva».
   */
  faltaTarjeta?: true
  /**
   * Planes libres (coherencia B1 r1 #4): un `CONTRACT` que es un plan v2 pagado con tarjeta (`planTier` null): el id de su plan. Sólo
   * con el interruptor prendido; `tier` es entonces su nivel para las apps viejas (null si sus funciones no llegan a Pro).
   */
  planId?: string
}

const NO_ORIGIN: PlanOrigin = {
  kind: 'NONE',
  tier: null,
  price: null,
  interval: null,
  currentPeriodEnd: null,
  cancelAt: null,
  contractId: null,
  contractRevision: null,
  subscriptionId: null,
  paymentIssue: null,
}

function classicOrigin(
  tier: 'PRO' | 'PREMIUM',
  stripeSub: ResumenDeLaSuscripcionDelPlan | null,
  price: PlanState['price'],
  subscriptionId: string,
): PlanOrigin {
  const currentPeriodEnd = stripeSub?.currentPeriodEnd ? stripeSub.currentPeriodEnd.toISOString() : null
  return {
    ...NO_ORIGIN,
    kind: 'CLASSIC',
    tier,
    price,
    interval: stripeSub?.interval ?? null,
    currentPeriodEnd,
    cancelAt: stripeSub?.cancelAtPeriodEnd ? currentPeriodEnd : null,
    subscriptionId,
    discount:
      stripeSub?.descuento && stripeSub.grossAmountCents != null
        ? {
            gross: round2(precioConDescuentoCents(stripeSub.grossAmountCents, stripeSub.descuento) / 100),
            percentOff: stripeSub.descuento.percentOff,
            duration: stripeSub.descuento.duration,
            endsAt: stripeSub.descuento.endsAt ? stripeSub.descuento.endsAt.toISOString() : null,
          }
        : null,
    ...(stripeSub?.faltaTarjeta ? { faltaTarjeta: true as const } : {}),
  }
}

/**
 * The campaign contract that sets the commercial tier: not ended and whose cancellation hasn't taken effect, Premium
 * over Pro. Its price is what its last paid period charged, so a finished promotion shows the real amount.
 */
async function planContractOrigin(venueId: string): Promise<PlanOrigin> {
  const contract = await prisma.hybridContract.findFirst({
    where: {
      venueId,
      endedAt: null,
      planTier: { in: ['PRO', 'PREMIUM'] },
      OR: [{ cancelAt: null }, { cancelAt: { gt: new Date() } }],
    },
    include: { publication: { select: { definition: true } }, purchase: { select: { lastIssue: true } } },
    orderBy: [{ planTier: 'asc' }, { createdAt: 'desc' }, { id: 'desc' }],
  })
  if (!contract) return NO_ORIGIN
  return origenDelContrato(venueId, contract, contract.planTier === 'PREMIUM' ? 'PREMIUM' : 'PRO', 'month')
}

/** El contrato que manda: su tier, su precio (lo que cobró su último periodo; si no, el de su oferta) y sus fechas. */
async function origenDelContrato(
  venueId: string,
  contract: {
    id: string
    stripeSubscriptionId: string
    revision: number
    paidThrough: Date | null
    cancelAt: Date | null
    publication: { definition: unknown }
    purchase: { lastIssue: string | null } | null
  },
  tier: 'PRO' | 'PREMIUM' | null,
  interval: 'month' | 'year',
): Promise<PlanOrigin> {
  const lastPeriod = await prisma.hybridPaymentPeriod.findFirst({
    where: { venueId, stripeSubscriptionId: contract.stripeSubscriptionId },
    orderBy: [{ endsAt: 'desc' }, { id: 'desc' }],
    select: { composition: true },
  })
  const lines = lastPeriod?.composition as Array<{ contractId: string; amount: string }> | null | undefined
  const charged = lines?.find(line => line.contractId === contract.id)?.amount
  let gross: number | null = charged != null ? round2(Number(charged)) : null
  if (gross === null) {
    // Degrade, don't fail: an unreadable stored offer shows the contract without a price instead of breaking "Tu plan".
    const offer = hybridOfferDefinition.safeParse(contract.publication.definition)
    if (offer.success) gross = round2(offer.data.terms.price)
    else logger.warn('getPlanState: stored offer definition is invalid; contract shown without price', { venueId, contractId: contract.id })
  }
  return {
    kind: 'CONTRACT',
    tier,
    price: gross === null ? null : { base: round2(gross / (1 + IVA_RATE)), gross, currency: 'MXN' },
    interval,
    currentPeriodEnd: contract.paidThrough?.toISOString() ?? null,
    cancelAt: contract.cancelAt?.toISOString() ?? null,
    contractId: contract.id,
    contractRevision: contract.revision,
    subscriptionId: contract.stripeSubscriptionId,
    paymentIssue: contract.purchase?.lastIssue ?? null,
  }
}

/** Plan Básico: el contrato del Básico del negocio (el más reciente sin terminar), o `null`. */
async function basicPlanOf(venueId: string, now: Date): Promise<PlanState['basicPlan']> {
  const contract = await prisma.hybridContract.findFirst({
    where: { venueId, endedAt: null, publication: { definition: BASIC_PLAN_DEFINITION_WHERE } },
    select: {
      publication: { select: { name: true, definition: true } },
      grants: { where: activeGrantWhere(now), select: { id: true }, take: 1 },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  })
  if (!contract || !isBasicPlanDefinition(contract.publication?.definition)) return null
  // La definición de la publicación es inmutable y se validó al publicar: aquí sólo se lee su precio (con IVA).
  const precio = Number((contract.publication.definition as { terms?: { price?: unknown } }).terms?.price)
  const gross = Number.isFinite(precio) && precio > 0 ? round2(precio) : null
  return {
    active: (contract.grants?.length ?? 0) > 0,
    name: contract.publication.name,
    price: gross === null ? null : { base: round2(gross / (1 + IVA_RATE)), gross, currency: 'MXN' },
  }
}

/**
 * Plan Básico: ¿el Básico del negocio da acceso hoy? Para el chip del negocio, que lee `/plan-tier` (todos los roles): el
 * Básico no es un tier y ahí decía «Free» (full-testing 17-nov). Tolerante: un fallo contesta `false` y nunca tumba esa señal.
 */
export async function basicPlanActive(venueId: string): Promise<boolean> {
  try {
    return (await basicPlanOf(venueId, new Date()))?.active === true
  } catch (error) {
    logger.warn('basicPlanActive: could not read the Básico contract; chip falls back to the tier', {
      venueId,
      error: error instanceof Error ? error.message : 'Unknown error',
    })
    return false
  }
}

/** Tope de la lectura del puntero en `basicOfferOf` (por debajo del plazo del bot, `supportWhatsapp.ts`). */
const TOPE_LECTURA_PUNTERO_MS = 1500

/**
 * ¿Rige una versión del editor (2 o más)? Lee sólo el puntero, con tope. Si falla, se vence o no tiene número válido, se contesta
 * `true`: nunca se promete un Básico que podría estar retirado (r3 #3).
 */
async function hayVersionDelEditorOSeIgnora(): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined
  try {
    const numero = await Promise.race([
      numeroDeLaVigente(),
      new Promise<never>((_, rechazar) => {
        timer = setTimeout(() => rechazar(new Error(`tiempo agotado (${TOPE_LECTURA_PUNTERO_MS} ms)`)), TOPE_LECTURA_PUNTERO_MS)
      }),
    ])
    return numero === null || numero >= 2
  } catch (error) {
    logger.warn('getPlanState: no se pudo leer la versión de la oferta; sin oferta del Básico', {
      error: error instanceof Error ? error.message : 'Unknown error',
    })
    return true
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** Plan Básico: la oferta del Básico publicado para este negocio (ver `PlanState.basicOffer`). Tolerante: nunca lanza. */
async function basicOfferOf(
  basicPlan: PlanState['basicPlan'],
  grandfathered: boolean,
  origin: PlanOrigin,
  stripeSub: ResumenDeLaSuscripcionDelPlan | null,
  now: Date,
  conVersionDelEditor?: boolean,
): Promise<PlanState['basicOffer']> {
  if (grandfathered || basicPlan) return null
  // Planes editables (B4): con una versión del editor el Básico ya no se vende. El controlador de «Tu plan» ya la leyó y pasa su
  // decisión; el bot no la pasa: aquí se decide, sólo después de las salidas tempranas, leyendo únicamente el puntero con tope.
  if (conVersionDelEditor === undefined) conVersionDelEditor = await hayVersionDelEditorOSeIgnora()
  if (conVersionDelEditor) return null
  let basico: { priceWithTax: string; priceWithoutTax: string } | null = null
  try {
    // Import diferido: el catálogo híbrido no se carga en cada lectura de «Tu plan» que no lo necesita.
    const { getPublicBasicPlan } = await import('@/services/launchCampaigns/hybridCampaign.service')
    basico = await getPublicBasicPlan()
  } catch (error) {
    logger.warn('getPlanState: no se pudo leer el Plan Básico publicado; sin oferta', {
      error: error instanceof Error ? error.message : 'Unknown error',
    })
  }
  if (!basico) return null
  const price = { base: Number(basico.priceWithoutTax), gross: Number(basico.priceWithTax), currency: 'MXN' as const }
  if (origin.kind === 'NONE') return { availableAt: null, price, canEndProNow: false, discountEndsAt: null }
  if (origin.kind === 'COMP') return { availableAt: origin.currentPeriodEnd, price, canEndProNow: false, discountEndsAt: null }
  if (origin.kind !== 'CLASSIC' || origin.tier !== 'PRO' || !stripeSub || stripeSub.interval !== 'month') return null
  return {
    availableAt: stripeSub.currentPeriodEnd ? stripeSub.currentPeriodEnd.toISOString() : null,
    price,
    // 🔴 Un descuento vigente que no se entiende (`hasActiveDiscount` sin `descuento`) es DESCONOCIDO: no se deja terminar
    // Pro (revisión de Task 6, hallazgo 2); `isLastDiscountedPeriod` lo leería como «sin descuento».
    canEndProNow:
      !stripeSub.cancelAtPeriodEnd && !(stripeSub.hasActiveDiscount && !stripeSub.descuento) && isLastDiscountedPeriod(stripeSub, now),
    discountEndsAt: stripeSub.descuento?.endsAt ? stripeSub.descuento.endsAt.toISOString() : null,
  }
}

/**
 * Minimum subscription tenure before the retention DISCOUNT offer unlocks. THE key anti-farm
 * rule: a brand-new subscriber can't buy → cancel → farm the discount within the first cycle.
 */
const RETENTION_MIN_TENURE_DAYS = 30
const RETENTION_MIN_TENURE_MS = RETENTION_MIN_TENURE_DAYS * 24 * 60 * 60 * 1000

/** True when the Stripe subscription was created ≥ RETENTION_MIN_TENURE_DAYS ago. */
function meetsRetentionTenure(createdAt: Date | null | undefined): boolean {
  if (!createdAt) return false
  return Date.now() - createdAt.getTime() >= RETENTION_MIN_TENURE_MS
}

/** Round to 2 decimals (peso cents). */
function round2(n: number): number {
  return Math.round(n * 100) / 100
}

/**
 * La fila de plan que se ADMINISTRA (activa o no). Tras un cambio de plan hay DOS filas (la vieja retirada y la vigente):
 * se leen las dos y se elige con la regla explícita de `elegirFilaDelPlan` — «la primera» sin orden mostraba el plan viejo
 * como cancelado y rechazaba cancelar el vigente (Codex C8).
 */
async function findPlanProFeature(venueId: string) {
  const filas = await prisma.venueFeature.findMany({
    where: { venueId, feature: { code: { in: [...PAID_PLAN_TIER_CODES] } } },
    select: {
      id: true,
      active: true,
      endDate: true,
      suspendedAt: true,
      gracePeriodEndsAt: true,
      monthlyPrice: true,
      stripeSubscriptionId: true,
      updatedAt: true,
      feature: { select: { code: true, name: true } },
    },
    take: PAID_PLAN_TIER_CODES.length,
  })
  return elegirFilaDelPlan(filas)
}

/**
 * B4: el nombre de cada plan que dice «Tu plan» (el panel lo lee de `/public/plan-offer`, con la misma regla): el de la versión
 * vigente del editor (≥ 2), o el de hoy. Es un dato de la plataforma, ningún dato de un negocio, y nunca lanza. Lo lee el bot
 * (`plan_status`) por aquí, como lee todo lo demás de «Tu plan».
 */
export function nombresDeLosPlanesDeTuPlan(): Promise<NombresDeLosPlanes> {
  return nombresDeLosPlanes()
}

/**
 * Coherencia B1 r1 #4 y ola r6 (F): si se muestra lo de planes libres, con la MISMA puerta que los botones de «Tu plan»: el interruptor
 * Y una v2 vigente (con la v1 o el respaldo, lo de hoy). Para el bot (`plan_status`), que sólo lee por los servicios del panel.
 */
export async function planesLibresPrendidos(): Promise<boolean> {
  return PLANES_LIBRES_LISTOS && (await vigenteV2ParaMostrar()) !== null
}

/**
 * Assemble the full PlanState for a venue. Tolerant: a Stripe outage degrades to
 * nulls for the Stripe-derived fields but never throws (the card still renders).
 *
 * Las dos opciones son de la B (soporte por WhatsApp, C5); sin ellas, el panel no cambia.
 * - `skipPauseOffer`: pauseOfferEligible = false SIN llamar a getVenueBaseTier ni a pauseBlocker (no lee ActivityLog).
 * - `stripeTimeoutMs`: Stripe se consulta UNA vez, con ese tiempo máximo y sin reintentos. Si no contesta o falla, se degrada como
 *   siempre (sin las fechas de Stripe) y el aviso del registro lleva sólo el nombre del error, nunca su mensaje.
 * - `degradar` (planes libres, ola 12): el contrato nuevo se lee con el lector del plan, que es ESTRICTO por omisión (con una lectura
 *   incompleta lanza `LECTURA_INCOMPLETA`). Lo pide quien sólo MUESTRA el estado (el panel, el MCP, el CRM, el bot, la respuesta de una
 *   acción ya hecha); quien decide con él (los correos del plan clásico, la aceptación de la demo) no lo pide.
 */
export async function getPlanState(
  venueId: string,
  options: {
    skipPauseOffer?: boolean
    stripeTimeoutMs?: number
    conVersionDelEditor?: boolean
    degradar?: boolean
    conBotones?: boolean
  } = {},
): Promise<PlanState> {
  return (
    await getPlanStateYSuscripcion(venueId, {
      skipPauseOffer: options.skipPauseOffer,
      stripeTimeoutMs: options.stripeTimeoutMs,
      conVersionDelEditor: options.conVersionDelEditor,
      degradar: options.degradar,
      conBotones: options.conBotones,
    })
  ).planState
}

/**
 * `getPlanState` y, aparte, lo que leyó de la suscripción de Stripe (`null` sin suscripción o si Stripe falló). Planes editables (B2,
 * Task 7): la cotización de «Tu plan» usa ESA misma lectura (la prueba sin tarjeta y qué tarjeta cobraría), sin pedirla otra vez.
 * `planState` es exactamente el de `getPlanState`.
 */
export async function getPlanStateYSuscripcion(
  venueId: string,
  options: {
    skipPauseOffer?: boolean
    stripeTimeoutMs?: number
    conTarjeta?: boolean
    conVersionDelEditor?: boolean
    /** Ola 12: ver {@link getPlanState}. */
    degradar?: boolean
    /** E9: la tarjeta guardada, los avisos de pago y los botones de «Tu plan» (sólo GET /plan y el MCP). */
    conBotones?: boolean
  } = {},
): Promise<{ planState: PlanState; suscripcion: ResumenDeLaSuscripcionDelPlan | null }> {
  // Ola r3 (revisión, #3): con `stripeTimeoutMs` (el bot), TODO Stripe de esta lectura cabe en ese tiempo, contado desde aquí.
  const stripeHasta = options.stripeTimeoutMs ? Date.now() + options.stripeTimeoutMs : undefined
  const { conContratosNuevos, ...conMarca } = await estadoClasico(venueId, options)
  const pideModo = options.conBotones === true && PLANES_LIBRES_LISTOS
  // B4: un negocio grandfathered se queda como hoy (la exención va antes de leer contratos nuevos).
  if (conMarca.planState.grandfathered)
    return pideModo ? { ...conMarca, planState: { ...conMarca.planState, modoDelPlan: 'CLASICO' } } : conMarca
  // E9 (Important #3): los botones de «Tu plan» sólo con el interruptor prendido; apagado, «Tu plan» y el MCP quedan como hoy. Ola r3 #6:
  // y con una v2 vigente (lo mismo que pide la compra, `planesLibresAbiertos`): con la v1 o el respaldo, también como hoy. B2-S2: lo dice
  // `modoDelPlan`, que no confunde una lectura fallida con la v1.
  const modoDelPlan = pideModo ? await modoDeLaOferta() : undefined
  const deHoy = modoDelPlan ? { ...conMarca, planState: { ...conMarca.planState, modoDelPlan } } : conMarca
  const conBotones = modoDelPlan === 'LIBRES'
  const ahora = new Date()
  // D8 parada 10 (a): sin la marca del negocio, ni una consulta del plan nuevo: si fallara, «Tu plan» no cargaría con el plan clásico ya
  // calculado (Codex b1b r31 #1). Con botones, Gratis (que compra su primer plan v2) y el clásico también los reciben.
  let nuevo: PlanQueManda | undefined
  let planState = deHoy.planState
  if (conContratosNuevos) {
    // Planes libres, ola 12: estricto salvo que quien llama sólo lo muestre («Tu plan», el MCP, el CRM, el bot).
    nuevo = (await contratosNuevosQueMandan([venueId], ahora, prisma, { degradar: options.degradar })).get(venueId)
    if (nuevo) planState = { ...planState, ...(await delContratoNuevo(nuevo)) }
    // Coherencia B1 r1 #4: un plan v2 pagado con tarjeta es el origen de «Tu plan» (antes NONE, sin precio ni intervalo). Del MISMO
    // ganador; con el interruptor apagado, el origen de hoy. Los botones de E9 siguen leyendo el origen clásico (`deHoy`).
    const v2 = nuevo && PLANES_LIBRES_LISTOS ? await origenDelPlanV2ConTarjeta(venueId, nuevo) : null
    if (v2) planState = { ...planState, origin: v2 }
  }
  if (!conBotones) return conContratosNuevos ? { ...deHoy, planState } : deHoy
  // E9: con el MISMO ganador. Import diferido: sólo «Tu plan» y el MCP lo cargan.
  const { loDeLaTarjeta } = await import('@/services/planesLibres/tuPlan.service')
  const tarjeta = await loDeLaTarjeta(venueId, nuevo, deHoy.planState.origin ?? null, ahora, {
    ...(stripeHasta ? { stripeHasta } : {}),
    ...(conContratosNuevos ? { conContratosNuevos } : {}),
  })
  return { ...deHoy, planState: { ...planState, ...tarjeta } }
}

/** Coherencia #4: el origen de un contrato híbrido v2 que manda (su `planId`), o null si el ganador es otro o el contrato ya no está. */
async function origenDelPlanV2ConTarjeta(venueId: string, p: PlanQueManda): Promise<PlanOrigin | null> {
  if (p.fuente !== 'HIBRIDO' || !p.contratoId) return null
  const contract = await prisma.hybridContract.findFirst({
    where: { id: p.contratoId, venueId },
    include: { publication: { select: { definition: true } }, purchase: { select: { lastIssue: true } } },
  })
  if (!contract) return null
  const terms = (contract.publication.definition as { terms?: { interval?: unknown } } | null)?.terms
  const tier = tierParaAppsViejas(p.featureCodes ?? [])
  const origen = await origenDelContrato(venueId, contract, tier === 'FREE' ? null : tier, terms?.interval === 'YEARLY' ? 'year' : 'month')
  return { ...origen, planId: p.planId }
}

/** B4: lo que «Tu plan» dice de un contrato nuevo que manda: su plan (el nombre de SU versión si se retiró) y hasta cuándo. */
async function delContratoNuevo(
  p: PlanQueManda,
): Promise<Pick<PlanState, 'planId' | 'planName' | 'pagadoHasta' | 'finDeGracia' | 'planLocal'>> {
  const local =
    p.fuente === 'LOCAL' && p.contratoId
      ? await prisma.contratoLocal.findUnique({ where: { id: p.contratoId }, select: { endsAt: true } })
      : null
  return {
    planId: p.planId,
    planName: p.planName,
    pagadoHasta: p.finDeCobertura?.toISOString() ?? null,
    finDeGracia: p.finDeGracia?.toISOString() ?? null,
    planLocal:
      local && p.tipo
        ? {
            tipo: p.tipo,
            planId: p.planId,
            planName: p.planName,
            hasta: local.endsAt.toISOString(),
            // R7: la de ESE contrato (la de `finDeGracia` de arriba es la de toda la cadena de cobertura).
            finDeGracia: finDeGraciaDe(p.tipo, local.endsAt).toISOString(),
          }
        : null,
  }
}

/** El estado de hoy (sin contratos nuevos): lo que `getPlanStateYSuscripcion` devolvía antes de B4, y la marca del negocio. */
async function estadoClasico(
  venueId: string,
  /**
   * `conTarjeta` (fix round 1): con una prueba SIN tarjeta, leer también qué tarjeta cobraría Stripe (`origin.faltaTarjeta`). Sólo
   * `GET /plan`; `getPlanState` nunca lo pide.
   */
  /**
   * `conVersionDelEditor` (B4): `true` → sin oferta del Básico, sin leer nada; `false` → la de hoy; sin ella, la calcula el servicio.
   */
  options: { skipPauseOffer?: boolean; stripeTimeoutMs?: number; conTarjeta?: boolean; conVersionDelEditor?: boolean } = {},
): Promise<{ planState: PlanState; suscripcion: ResumenDeLaSuscripcionDelPlan | null; conContratosNuevos: boolean }> {
  const venue = await prisma.venue.findUnique({
    where: { id: venueId },
    select: { id: true, stripeCustomerId: true, conContratosNuevos: true, ...GRANDFATHER_SELECT },
  })
  if (!venue) throw new NotFoundError(`Venue ${venueId} no encontrado`)
  const conContratosNuevos = venue.conContratosNuevos === true

  // Grandfather flag — exempt from BOTH the seat cap AND feature paywalls (see schema.prisma).
  // Resolved from the venue's own flag OR its organization's, so a venue under a grandfathered
  // client reports `grandfathered: true` and the dashboard suppresses its upsells.
  const grandfathered = resolveGrandfathered(venue)

  const vf = await findPlanProFeature(venueId)

  // No PLAN_PRO row → "none" shell.
  if (!vf) {
    const origin = await planContractOrigin(venueId)
    const basicPlan = await basicPlanOf(venueId, new Date())
    const planState: PlanState = {
      hasPlan: false,
      state: 'none',
      planTier: null,
      planName: null,
      interval: null,
      price: null,
      trialEndsAt: null,
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
      suspendedAt: null,
      gracePeriodEndsAt: null,
      paymentMethod: null,
      stripeSubscriptionId: null,
      grandfathered,
      retentionOfferEligible: false,
      origin,
      pauseOfferEligible: false,
      basicPlan,
      basicOffer: await basicOfferOf(basicPlan, grandfathered, origin, null, new Date(), options.conVersionDelEditor),
    }
    return { planState, suscripcion: null, conContratosNuevos }
  }

  // Read Stripe only when a subscription exists; tolerate failures.
  let stripeSub: ResumenDeLaSuscripcionDelPlan | null = null
  let yaNoExiste = false
  if (vf.stripeSubscriptionId) {
    try {
      // Sin `conTarjeta`, las llamadas de siempre (los mismos argumentos).
      const lectura = {
        ...(options.stripeTimeoutMs ? { timeoutMs: options.stripeTimeoutMs } : {}),
        ...(options.conTarjeta ? { conTarjeta: true } : {}),
      }
      stripeSub = Object.keys(lectura).length
        ? await retrievePlanSubscription(vf.stripeSubscriptionId, lectura)
        : await retrievePlanSubscription(vf.stripeSubscriptionId)
    } catch (error) {
      yaNoExiste = (error as { code?: unknown })?.code === 'resource_missing'
      logger.warn('getPlanState: failed to retrieve Stripe subscription; degrading to nulls', {
        venueId,
        subscriptionId: vf.stripeSubscriptionId,
        // La B: el nombre y el tipo de Stripe (`StripeConnectionError`), nunca el mensaje
        ...(options.stripeTimeoutMs
          ? { error: (error as Error)?.name, type: (error as { type?: unknown })?.type }
          : { error: error instanceof Error ? error.message : 'Unknown error' }),
      })
    }
  }

  const { state, hasPlan } = derivePlanState(
    {
      active: vf.active,
      endDate: vf.endDate,
      suspendedAt: vf.suspendedAt,
      gracePeriodEndsAt: vf.gracePeriodEndsAt,
      stripeSubscriptionId: vf.stripeSubscriptionId,
    },
    stripeSub ? { status: stripeSub.status, cancelAtPeriodEnd: stripeSub.cancelAtPeriodEnd } : null,
  )

  // Price: prefer Stripe gross (IVA-inclusive); fall back to VenueFeature.monthlyPrice (base ex-IVA).
  let price: PlanState['price'] = null
  if (stripeSub?.grossAmountCents != null) {
    const gross = round2(stripeSub.grossAmountCents / 100)
    price = { base: round2(gross / (1 + IVA_RATE)), gross, currency: 'MXN' }
  } else if (vf.monthlyPrice != null) {
    const base = round2(vf.monthlyPrice.toNumber())
    price = { base, gross: round2(base * (1 + IVA_RATE)), currency: 'MXN' }
  }

  // Retention DISCOUNT eligibility (mirrors the server-side gate in applyRetentionOffer):
  // requires a live Stripe sub, tenure ≥ 30d, and no discount already active. Without a
  // reachable Stripe sub (DB-only/comped plan, or Stripe degraded) → not eligible.
  // Sin acceso (suspendido, o vencida la gracia de su prueba) tampoco: `applyRetentionOffer` pide un plan que lo dé y la rechazaría.
  const now = new Date()
  const inWindow = daAcceso(vf, now)
  const retentionOfferEligible = Boolean(
    stripeSub && inWindow && !debeUnCobro(stripeSub) && meetsRetentionTenure(stripeSub.createdAt) && !stripeSub.hasActiveDiscount,
  )

  const tier = vf.feature.code === 'PLAN_PREMIUM' ? 'PREMIUM' : 'PRO'
  // Paid obligations first (CLASSIC → CONTRACT → COMP → NONE): "Tu plan" is what the owner pays for. A retired classic
  // row never wins, and a courtesy/trial row is not an obligation, so it only shows when nothing is paid.
  let origin: PlanOrigin =
    vf.active && vf.stripeSubscriptionId
      ? classicOrigin(tier, stripeSub, price, vf.stripeSubscriptionId)
      : await planContractOrigin(venueId)
  // Suspender por falta de pago apaga la fila, pero la deuda sigue viva hasta que Stripe la cancele: sin esto «Tu plan» decía «Gratis»
  // y escondía el aviso de pago y «Actualizar método de pago» (hz:nube0000:nafc2676). Un contrato vigente gana.
  const suspendidaPorPagar = !!vf.suspendedAt && !yaNoExiste && !['canceled', 'incomplete_expired'].includes(stripeSub?.status ?? '')
  if (origin.kind === 'NONE' && suspendidaPorPagar && vf.stripeSubscriptionId) {
    origin = classicOrigin(tier, stripeSub, price, vf.stripeSubscriptionId)
  }
  if (origin.kind === 'NONE' && inWindow) {
    origin = {
      ...NO_ORIGIN,
      kind: 'COMP',
      tier,
      currentPeriodEnd: vf.endDate ? vf.endDate.toISOString() : null,
      firstChargeAt: finDePruebaDiferible(vf, vf.feature.code, now.getTime(), MARGEN_OFERTA_MS)?.toISOString() ?? null,
    }
  }
  const pauseOfferEligible =
    !options.skipPauseOffer &&
    Boolean(
      stripeSub &&
        origin.kind === 'CLASSIC' &&
        (await getVenueBaseTier(venueId)) !== null &&
        (await pauseBlocker(venueId, stripeSub)) === null,
    )
  const basicPlan = await basicPlanOf(venueId, now)
  // Al suspendido que todavía debe no se le ofrece el Básico: su texto da por vivo el Pro. Ya cancelado (sin origen), sí.
  const basicOffer =
    state === 'suspended' && origin.kind === 'CLASSIC'
      ? null
      : await basicOfferOf(basicPlan, grandfathered, origin, stripeSub, now, options.conVersionDelEditor)

  const planState: PlanState = {
    hasPlan,
    state,
    planTier: tier,
    planName: vf.feature.name,
    interval: stripeSub?.interval ?? null,
    price,
    trialEndsAt: vf.endDate ? vf.endDate.toISOString() : null,
    currentPeriodEnd: stripeSub?.currentPeriodEnd ? stripeSub.currentPeriodEnd.toISOString() : null,
    cancelAtPeriodEnd: stripeSub?.cancelAtPeriodEnd ?? false,
    suspendedAt: vf.suspendedAt ? vf.suspendedAt.toISOString() : null,
    gracePeriodEndsAt: vf.gracePeriodEndsAt ? vf.gracePeriodEndsAt.toISOString() : null,
    paymentMethod: null, // payment-method summary handled by the existing /payment-methods endpoint (out of scope here)
    stripeSubscriptionId: vf.stripeSubscriptionId,
    grandfathered,
    retentionOfferEligible,
    origin,
    pauseOfferEligible,
    trialModality:
      modalidadDePrueba({ status: stripeSub?.status, cancel_at_period_end: stripeSub?.cancelAtPeriodEnd }).trialModality ?? null,
    basicPlan,
    basicOffer,
  }
  return { planState, suscripcion: stripeSub, conContratosNuevos }
}

/** What cancelling carries: the owner's reason (optional) and who asked. */
export interface CancelPlanInput extends CancellationInput {
  staffId?: string
  /**
   * Plan Básico (Task 9, R7): `BASIC_PLAN` = «Terminar mi Pro al acabar el periodo» de «Tu plan». Sólo esa acción lleva el
   * candado del último periodo con descuento; «Cancelar plan» de siempre (sin `purpose`) no cambia.
   */
  purpose?: 'BASIC_PLAN'
}

/**
 * R7: terminar Pro para pasar al Básico sólo en el ÚLTIMO periodo con descuento (`isLastDiscountedPeriod`, la misma regla de
 * `basicOffer.canEndProNow`). Un descuento vigente que no se entiende es desconocido y también se rechaza. Lectura ESTRICTA de
 * Stripe: si no contesta, el error sube y no se cancela nada. Sin plan o sin suscripción, `setCancelIntent` da su mensaje.
 */
async function assertProCanEndForBasic(venueId: string): Promise<void> {
  const vf = await findPlanProFeature(venueId)
  if (!vf?.stripeSubscriptionId) return
  const sub = await retrievePlanSubscription(vf.stripeSubscriptionId)
  const desconocido = sub.hasActiveDiscount && !sub.descuento
  if (!desconocido && isLastDiscountedPeriod(sub, new Date())) return
  const hasta = sub.descuento?.endsAt ?? null
  let fecha: string | null = null
  if (hasta) {
    const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
    fecha = new Intl.DateTimeFormat('es-MX', { dateStyle: 'long', timeZone: venue?.timezone || 'America/Mexico_City' }).format(hasta)
  }
  throw new ConflictError(
    fecha
      ? `Tu descuento sigue hasta el ${fecha}. Te avisaremos antes para que elijas el Básico.`
      : 'Tu descuento sigue vigente. Te avisaremos antes para que elijas el Básico.',
    'BASIC_PLAN_DISCOUNT_ACTIVE',
  )
}

/** Shared cancel/reactivate core: validate plan + Stripe sub, flip the flag, return fresh state. */
async function setCancelIntent(venueId: string, cancel: boolean, input: CancelPlanInput = {}): Promise<PlanState> {
  const vf = await findPlanProFeature(venueId)
  if (!vf) throw new BadRequestError('Esta sucursal no tiene un plan base activo.')
  if (!vf.stripeSubscriptionId) {
    throw new BadRequestError('No hay suscripción de Stripe que cancelar. Contacta a soporte.')
  }
  const subscriptionId = vf.stripeSubscriptionId

  // 🔴 Read-then-flip under ONE lock per venue (full-testing 17-nov): a double click on «Terminar mi Pro» sent two
  // `/plan/downgrade` at once; both read "not canceling" before either flipped it, so there were 2 PLAN_CANCEL_SCHEDULED
  // and 2 emails. The second request now waits and reads what the first one left.
  // Tolerant read: if Stripe is unreachable we proceed and treat it as "was not canceling" so the flow never blocks.
  const step = await prisma.$transaction(
    async tx => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`plan-cancel-intent:${venueId}`}, 0))::text`
      let wasCanceling = false
      let debe = !!vf.gracePeriodEndsAt // si Stripe no contesta la lectura, lo que dice la fila
      let currentPeriodEnd: Date | null = null
      try {
        const prior = await retrievePlanSubscription(subscriptionId)
        wasCanceling = prior.cancelAtPeriodEnd
        debe = debeUnCobro(prior)
        currentPeriodEnd = prior.currentPeriodEnd
      } catch (error) {
        logger.warn('setCancelIntent: failed to read prior Stripe state; proceeding', {
          venueId,
          subscriptionId,
          error: error instanceof Error ? error.message : 'Unknown error',
        })
      }
      // Already ending at period end: a repeated cancel/downgrade is a no-op (no Stripe write, no ActivityLog, no email).
      if (cancel && wasCanceling) return { changed: false as const }
      // Cancelar debiendo: Stripe ya no intenta cobrar lo pendiente (y al arrepentirse, vuelve a intentarlo). Va antes: si falla, no
      // cambió nada y se puede repetir.
      const corte = debe && cancel ? await asegurarElCorteDeLaDeuda(vf.id) : null
      if (debe) await reintentarLaDeudaSola(subscriptionId, !cancel)
      // The owner's reason rides in the SAME Stripe update as cancel_at_period_end (never on a reactivation).
      const details = cancel ? toStripeCancellationDetails(input) : undefined
      if (details) await setSubscriptionCancelAtPeriodEnd(subscriptionId, cancel, details)
      else await setSubscriptionCancelAtPeriodEnd(subscriptionId, cancel)
      return { changed: true as const, wasCanceling, debe, corte, currentPeriodEnd }
    },
    // Two Stripe calls run inside: Prisma's 5 s default is too tight. The waiter gives up after 15 s, never hangs.
    { maxWait: 15_000, timeout: 30_000 },
  )
  if (!step.changed) {
    logger.info('setCancelIntent: plan already ends at period end; returning current state', { venueId, purpose: input.purpose ?? null })
    return getPlanState(venueId, { degradar: true })
  }
  const { wasCanceling, debe, corte, currentPeriodEnd } = step

  logAction({
    venueId,
    staffId: input.staffId,
    action: cancel ? 'PLAN_CANCEL_SCHEDULED' : 'PLAN_REACTIVATED',
    entity: 'VenueFeature',
    entityId: vf.id,
    data: {
      subscriptionId: vf.stripeSubscriptionId,
      cancelAtPeriodEnd: cancel,
      ...(cancel ? cancellationAuditData(input) : {}),
      ...(cancel && input.purpose ? { purpose: input.purpose } : {}),
    },
  })

  // Cancellation confirmation email — ONLY on a fresh cancel transition
  // (idempotent: a re-cancel where the sub was already canceling does not re-send).
  // Non-blocking by contract (sendCancellationEmail never throws).
  // A quien ya no tiene acceso (suspendido o vencida su gracia) no: el correo dice «Conservarás el acceso completo».
  if (cancel && !wasCanceling && daAcceso(corte ? { ...vf, endDate: corte } : vf, new Date())) {
    // Debiendo, el periodo de Stripe no está pagado: conserva el plan hasta el fin de su gracia.
    await sendCancellationEmail(venueId, vf.stripeSubscriptionId, debe ? corte : currentPeriodEnd, debe)
  }

  // La acción ya se hizo: el estado sólo se muestra (ola 12).
  return getPlanState(venueId, { degradar: true })
}

/** Schedule cancellation at period end (venue stays entitled until currentPeriodEnd), with the owner's reason if given. */
export async function cancelPlan(venueId: string, input: CancelPlanInput = {}): Promise<PlanState> {
  if (input.purpose === 'BASIC_PLAN') {
    // Planes editables (B2, Task 10, §11.2): con una versión del editor el Básico ya no se vende, así que «Terminar mi Pro» para
    // pasar a él responde 409 PLAN_NOT_ON_SALE antes de programar nada (ni Stripe). Sin versión del editor, lo de hoy.
    await exigirCompraNuevaPermitida(prisma, { venueId, tier: null, basico: true })
    await assertProCanEndForBasic(venueId)
  }
  return setCancelIntent(venueId, true, input)
}

/**
 * Undo a scheduled cancellation. Also cancels any pending Pro→Free seat reconciliation: if the
 * owner scheduled a downgrade-to-Free (capturing a "who stays" selection) and then reactivates
 * before period end, nobody should be deactivated. Best-effort — clearing the pending selection
 * must never block reactivation (a leftover selection would otherwise only execute if the plan
 * actually ends, which reactivation just prevented; we clear it anyway to keep state clean).
 */
export async function reactivatePlan(venueId: string): Promise<PlanState> {
  const planState = await setCancelIntent(venueId, false)
  try {
    // Imported lazily to avoid a require cycle (seatReconciliation.service imports planState.service).
    const { clearPendingReconciliation } = await import('./seatReconciliation.service')
    await clearPendingReconciliation(venueId)
  } catch (error) {
    logger.warn('reactivatePlan: failed to clear pending seat reconciliation (non-fatal)', {
      venueId,
      error: error instanceof Error ? error.message : 'Unknown error',
    })
  }
  return planState
}

/** Stripe coupon applied when a merchant accepts the "stay" retention offer (see scripts/seed-retention-coupon.ts). */
export const RETENTION_DISCOUNT_COUPON = 'RETENTION_30_3M'

/** Months the "pause" retention offer keeps collection paused before Stripe auto-resumes. */
const RETENTION_PAUSE_MONTHS = 2
/**
 * 🔴 Codex N3 (ronda 4, P1 — y estaba DESPLEGADO): mínimo entre una pausa y la siguiente.
 *
 * La pausa no tenía tope de ninguna clase: el único antiabuso era «¿ya tienes un descuento activo?», y una pausa no
 * es un descuento. `resumesAt` se recalculaba a «hoy + 2 meses» en CADA llamada, así que pedirla otra vez antes de
 * que venciera la EXTENDÍA, indefinidamente, conservando el acceso completo y sin cobrar esos periodos
 * (`mark_uncollectible`). Un cliente podía quedarse con la plataforma gratis para siempre, en autoservicio.
 *
 * 🔑 No se cierra la oferta —existe para no perder a un negocio con problemas de flujo, que es nuestro ICP—: se le
 * pone tope. 12 meses es el default conservador de la casa para algo que regala servicio; si el founder quiere otro
 * número, es un dato, no un rediseño. Una pausa por año, de dos meses, sigue siendo una red real para el cliente.
 */
const RETENTION_PAUSE_COOLDOWN_MONTHS = 12

/** Con un cobro fallido no hay oferta para quedarse (founder, 21-dic: «que no puedan bypass el pago»): ni descuento ni meses sin cobro. */
const debeUnCobro = (sub: { status: string }) => sub.status !== 'active' && sub.status !== 'trialing'
const MENSAJE_PRIMERO_PAGA = 'Tienes un pago pendiente. Págalo en «Actualizar método de pago» y vuelve a intentarlo.'

/** Why a PAUSE can't be applied now (the rules applyRetentionOffer enforces), or null when it can. Spanish, for the owner. */
async function pauseBlocker(
  venueId: string,
  sub: { status: string; hasActiveDiscount: boolean; pausedUntil: Date | null },
): Promise<string | null> {
  if (debeUnCobro(sub)) return MENSAJE_PRIMERO_PAGA
  if (sub.hasActiveDiscount) return 'Ya tienes una oferta activa.'
  // 🔴 Codex N3: a running pause is never extended; asking again used to push it two more months, without limit.
  if (sub.pausedUntil) return `Tu cobranza ya está pausada hasta el ${sub.pausedUntil.toLocaleDateString('es-MX')}.`
  const desde = new Date()
  desde.setMonth(desde.getMonth() - RETENTION_PAUSE_COOLDOWN_MONTHS)
  const previa = await prisma.activityLog.findFirst({
    where: { venueId, action: 'PLAN_RETENTION_PAUSE', createdAt: { gte: desde } },
    select: { createdAt: true },
    orderBy: { createdAt: 'desc' },
  })
  return previa
    ? `Ya usaste una pausa el ${previa.createdAt.toLocaleDateString('es-MX')}. Si necesitas otra, escríbenos a hola@avoqado.io.`
    : null
}

export type RetentionOffer = 'discount' | 'pause'

/**
 * Apply a cancellation-retention offer to the venue's base-plan Stripe subscription.
 *
 *   - 'discount' → apply the RETENTION_30_3M coupon (30% off, 3 months) to the live
 *     subscription so the merchant stays at a reduced price. Mirrors the intro-coupon
 *     `discounts` API used by createPlanSubscription.
 *   - 'pause'    → pause collection for ~2 months (mark_uncollectible, auto-resumes) so the
 *     merchant keeps their data/config without being charged.
 *
 * Requires an active base plan (getVenueBaseTier !== null) and a Stripe subscription.
 *
 * Anti-abuse (chosen approach: Stripe-derived checks, no DB migration). The DISCOUNT offer is
 * the real gate — it must satisfy ALL of:
 *   1. an active base-plan Stripe subscription (DB-only/comped plans have nothing to discount),
 *   2. tenure ≥ 30 days since the Stripe subscription was created — THE key anti-farm rule
 *      that stops a brand-new subscriber from buy → cancel → farm-the-discount within the first
 *      billing cycle (refused with "Esta oferta está disponible después de tu primer mes…"), and
 *   3. no discount already active — non-stackable (refused with "Ya tienes una oferta activa.").
 * Because RETENTION_30_3M lasts 3 months (repeating), check (3) also naturally blocks
 * re-application for ~3 months once granted — without a schema change.
 *
 * The 'pause' branch keeps the no-active-discount gate (so a pause can't stack on an
 * already-discounted/abused sub) but intentionally does NOT require the 30-day tenure: a pause
 * grants no monetary discount to farm — it just defers collection while the venue keeps its
 * data — so the buy→cancel farming vector doesn't apply, and a struggling brand-new customer
 * who needs to pause is exactly who the pause offer is for.
 *
 * Does NOT touch the VenueFeature row — the venue keeps the same plan/entitlement.
 * Returns the fresh PlanState (same envelope as cancel/reactivate).
 */
export async function applyRetentionOffer(venueId: string, offer: RetentionOffer = 'discount', actorId?: string): Promise<PlanState> {
  // Active base plan required (any paid tier).
  const tier = await getVenueBaseTier(venueId)
  if (tier === null) throw new BadRequestError('Esta sucursal no tiene un plan base activo.')

  const vf = await findPlanProFeature(venueId)
  if (!vf?.stripeSubscriptionId) {
    throw new BadRequestError('No hay suscripción de Stripe sobre la cual aplicar la oferta. Contacta a soporte.')
  }
  const subscriptionId = vf.stripeSubscriptionId

  // Read the live subscription once to re-check eligibility server-side (tenure + active discount).
  // This is the authoritative gate — never trust the client's view of eligibility.
  const sub = await retrievePlanSubscription(subscriptionId)

  if (debeUnCobro(sub)) throw new BadRequestError(MENSAJE_PRIMERO_PAGA)

  // Anti-abuse (both offers): refuse if the subscription already carries an active discount.
  if (sub.hasActiveDiscount) throw new BadRequestError('Ya tienes una oferta activa.')

  // Anti-farm (discount only): refuse before the first billing cycle has elapsed.
  if (offer !== 'pause' && !meetsRetentionTenure(sub.createdAt)) {
    throw new BadRequestError('Esta oferta está disponible después de tu primer mes de suscripción.')
  }

  if (offer === 'pause') {
    const blocked = await pauseBlocker(venueId, sub)
    if (blocked) throw new BadRequestError(blocked)

    const resumesAt = new Date()
    resumesAt.setMonth(resumesAt.getMonth() + RETENTION_PAUSE_MONTHS)
    await pauseSubscriptionCollection(subscriptionId, resumesAt)

    // D42 (12-nov): QUIÉN del negocio aceptó la pausa, como PLAN_CANCEL_SCHEDULED.
    logAction({
      staffId: actorId ?? null,
      venueId,
      action: 'PLAN_RETENTION_PAUSE',
      entity: 'VenueFeature',
      entityId: vf.id,
      data: { subscriptionId, resumesAt: resumesAt.toISOString() },
    })
  } else {
    await applySubscriptionCoupon(subscriptionId, RETENTION_DISCOUNT_COUPON)

    // D42 (12-nov): QUIÉN del negocio aceptó el descuento.
    logAction({
      staffId: actorId ?? null,
      venueId,
      action: 'PLAN_RETENTION_DISCOUNT',
      entity: 'VenueFeature',
      entityId: vf.id,
      data: { subscriptionId, coupon: RETENTION_DISCOUNT_COUPON },
    })
  }

  return getPlanState(venueId, { degradar: true })
}

export default { getPlanState, cancelPlan, reactivatePlan, applyRetentionOffer }
