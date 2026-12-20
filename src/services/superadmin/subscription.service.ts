import { elegirFilaDelPlan } from '../access/filaDelPlan'
import { exigirQueSePuedaConceder } from '../access/concederPlan'
import prisma from '@/utils/prismaClient'
import { subscriptionPeriod } from '@/utils/stripeSubscriptionPeriod'
import logger from '@/config/logger'
import Stripe from 'stripe'
import { Prisma } from '@prisma/client'
import { addDays } from 'date-fns'
import { BadRequestError, ConflictError, NotFoundError } from '@/errors/AppError'
import { exigirSinObligacionViva } from '@/services/stripe.service'
import { PAID_PLAN_TIER_CODES, derivePlanState } from '@/services/access/basePlan.service'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import { terminarAltaPorPlanRegalado } from '@/services/onboarding/terminarAltaCobrada'
import {
  cobroEnCursoSiVencio,
  contratosNuevosQueMandan,
  exigirSinObligacionLocal,
  type PlanQueManda,
  TIMEOUT_CON_ESPERA_DEL_CANDADO_MS,
  tomarCandadosDelPlan,
} from '@/services/planesLibres/planQueManda'
import { sincronizarTierDelNegocio } from '@/services/planesLibres/contratoLocal.service'
import { registrarAvisoDelDia } from '@/services/planesLibres/avisosDelPlan.service'

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || '')

export type SubscriptionState = 'none' | 'trial' | 'active' | 'canceling' | 'past_due' | 'suspended' | 'canceled'
export type SuperadminPlanTier = 'GRATIS' | 'PRO' | 'PREMIUM' | 'ENTERPRISE' | null

export type SuperadminVenueSubscription = {
  venueId: string
  name: string
  slug: string
  planTier: SuperadminPlanTier
  state: SubscriptionState
  trialEndsAt: string | null
  currentPeriodEnd: string | null
  mrr: number
  stripeSubscriptionId: string | null
  owner: { name: string | null; email: string | null }
  /**
   * P2 (planes libres): el plan nuevo (contrato local o híbrido v2) que manda, si hay; ausente con lo clásico. `origen` dice de dónde
   * sale: sólo `SUSCRIPCION` (tarjeta con cobro automático) suma al ingreso mensual; prueba, prepago, cortesía y prórroga, no.
   */
  planV2?: { planId: string; planName: string; origen: 'SUSCRIPCION' | 'PRUEBA' | 'PREPAGO' | 'CORTESIA' | 'PRORROGA' }
}

export type SubscriptionOverview = {
  counts: {
    active: number
    trial: number
    canceling: number
    past_due: number
    suspended: number
    canceled: number
    none: number
    total: number
  }
  mrr: { total: number; currency: 'MXN' }
  trialsEndingSoon: Array<{ venueId: string; name: string; trialEndsAt: string }>
}

/** Monthly-normalized gross amount (pesos) from a Stripe price. Annual → /12; N-month → /N. Stripe unit_amount is cents. */
export function monthlyMrrFromPrice(
  price: { unit_amount: number | null; recurring: { interval: string; interval_count: number } | null } | null,
): number {
  if (!price || price.unit_amount == null || !price.recurring) return 0
  const pesos = price.unit_amount / 100
  const { interval, interval_count } = price.recurring
  const months = interval === 'year' ? 12 * interval_count : interval === 'month' ? interval_count : 1
  if (months <= 0) return 0
  return Math.round((pesos / months) * 100) / 100
}

/** Tally a per-venue list into SubscriptionOverview['counts']. */
export function buildOverviewCounts(rows: SuperadminVenueSubscription[]): SubscriptionOverview['counts'] {
  const counts = { active: 0, trial: 0, canceling: 0, past_due: 0, suspended: 0, canceled: 0, none: 0, total: 0 }
  for (const r of rows) {
    counts[r.state] += 1
    counts.total += 1
  }
  return counts
}

type ListParams = { state?: SubscriptionState; q?: string; page: number; pageSize: number }
const PLAN_PRO_FEATURE_CODE = 'PLAN_PRO' as const

/** A single venue row as loaded by {@link loadVenueSubscriptions}: its PLAN_PRO VenueFeature (if any) + owner staff. */
type VenueSubscriptionRow = {
  id: string
  name: string
  slug: string
  planTier: string | null
  features: Array<{
    active: boolean
    endDate: Date | null
    suspendedAt: Date | null
    gracePeriodEndsAt: Date | null
    stripeSubscriptionId: string | null
    stripePriceId: string | null
    monthlyPrice: { toString(): string }
    updatedAt?: Date
    feature?: { code: string } | null
  }>
  staff: Array<{ role: string; staff: { firstName: string; lastName: string; email: string } | null }>
}

/** El dueño (o un admin) que se enseña en la fila. */
function ownerDe(v: VenueSubscriptionRow): SuperadminVenueSubscription['owner'] {
  const ownerStaff = v.staff.find(s => s.role === 'OWNER') ?? v.staff.find(s => s.role === 'ADMIN')
  return ownerStaff?.staff
    ? { name: `${ownerStaff.staff.firstName} ${ownerStaff.staff.lastName}`.trim() || null, email: ownerStaff.staff.email || null }
    : { name: null, email: null }
}

/**
 * P2 (planes libres): los planes nuevos que mandan en estos negocios, con el ingreso mensual de los que se cobran con tarjeta. Un número
 * fijo de consultas para todo el lote (`contratosNuevosQueMandan` y una lectura de las publicaciones), nunca una por negocio. Sólo
 * muestra: si no se puede leer, la fila sale como antes (lo clásico).
 */
async function planesNuevosDe(venueIds: string[]): Promise<{ nuevos: Map<string, PlanQueManda>; mensual: Map<string, number> }> {
  try {
    const nuevos = await contratosNuevosQueMandan(venueIds, new Date(), prisma, { degradar: true })
    const conTarjeta = [...nuevos.values()].filter(p => p.tipo === 'SUSCRIPCION' && p.contratoId).map(p => p.contratoId as string)
    const contratos = conTarjeta.length
      ? await prisma.hybridContract.findMany({
          where: { id: { in: conTarjeta } },
          select: { id: true, publication: { select: { definition: true } } },
          take: conTarjeta.length,
        })
      : []
    const mensual = new Map<string, number>()
    for (const c of contratos) {
      const terms = (c.publication?.definition as { terms?: { interval?: string; price?: number } } | null)?.terms
      if (typeof terms?.price !== 'number') continue
      mensual.set(c.id, Math.round((terms.interval === 'YEARLY' ? terms.price / 12 : terms.price) * 100) / 100)
    }
    return { nuevos, mensual }
  } catch (err) {
    logger.warn('[superadmin/subscriptions] no se pudieron leer los planes nuevos; las filas salen como lo clásico', {
      error: err instanceof Error ? err.message : String(err),
    })
    return { nuevos: new Map(), mensual: new Map() }
  }
}

/** La fila de un negocio donde manda un plan nuevo: su plan, su estado y su ingreso (sólo la tarjeta con cobro automático suma). */
function filaDelPlanNuevo(v: VenueSubscriptionRow, p: PlanQueManda, mensual: Map<string, number>): SuperadminVenueSubscription {
  const origen = (p.tipo ?? 'SUSCRIPCION') as NonNullable<SuperadminVenueSubscription['planV2']>['origen']
  const fin = p.finDeCobertura ? p.finDeCobertura.toISOString() : null
  return {
    venueId: v.id,
    name: v.name,
    slug: v.slug,
    planTier: p.baseTier === 'FREE' ? 'GRATIS' : p.baseTier,
    state: origen === 'PRUEBA' ? 'trial' : 'active',
    trialEndsAt: origen === 'PRUEBA' ? fin : null,
    currentPeriodEnd: fin,
    mrr: origen === 'SUSCRIPCION' && p.contratoId ? (mensual.get(p.contratoId) ?? 0) : 0,
    // Las acciones de la suscripción clásica no aplican a un plan nuevo.
    stripeSubscriptionId: null,
    owner: ownerDe(v),
    planV2: { planId: p.planId, planName: p.planName, origen },
  }
}

/** Map one venue row (with its PLAN_PRO feature + owner) into a SuperadminVenueSubscription, reading Stripe when a sub id exists. */
async function mapVenueSubscription(
  v: VenueSubscriptionRow,
  nuevo?: PlanQueManda,
  mensual: Map<string, number> = new Map(),
): Promise<SuperadminVenueSubscription> {
  if (nuevo) return filaDelPlanNuevo(v, nuevo, mensual)
  const vf = elegirFilaDelPlan(v.features)

  // Read Stripe on demand (best-effort — never throw the whole list on one bad sub).
  let stripeSub: { status: string; cancelAtPeriodEnd: boolean } | null = null
  let mrr = 0
  let currentPeriodEnd: string | null = null
  if (vf?.stripeSubscriptionId) {
    try {
      const sub = (await stripe.subscriptions.retrieve(vf.stripeSubscriptionId)) as any
      stripeSub = { status: sub.status, cancelAtPeriodEnd: !!sub.cancel_at_period_end }
      currentPeriodEnd = subscriptionPeriod(sub).end?.toISOString() ?? null
      const price = sub.items?.data?.[0]?.price ?? null
      mrr = monthlyMrrFromPrice(price)
    } catch (err) {
      logger.warn(`[superadmin/subscriptions] Stripe read failed for ${vf.stripeSubscriptionId}`, err)
    }
  }

  const { state } = derivePlanState(vf, stripeSub)
  // MRR only counts for entitled states. Fallback to VenueFeature.monthlyPrice when no Stripe amount (DB-only trial).
  if (state !== 'active' && state !== 'trial') mrr = 0
  else if (mrr === 0 && vf) mrr = Number(vf.monthlyPrice.toString()) || 0

  const owner = ownerDe(v)

  return {
    venueId: v.id,
    name: v.name,
    slug: v.slug,
    // 🔴 Codex R10: derivado de la MISMA fila que se administra; `Venue.planTier` sólo es el respaldo cuando no hay fila.
    planTier: ((vf?.feature?.code === 'PLAN_PREMIUM' ? 'PREMIUM' : vf?.feature?.code === 'PLAN_PRO' ? 'PRO' : null) ??
      (v.planTier as SuperadminPlanTier) ??
      null) as SuperadminPlanTier | null,
    state,
    trialEndsAt: vf?.endDate ? vf.endDate.toISOString() : null,
    currentPeriodEnd,
    mrr,
    stripeSubscriptionId: vf?.stripeSubscriptionId ?? null,
    owner,
  }
}

/** The `select` shape every loader shares so {@link mapVenueSubscription} can map any row identically. */
const VENUE_SUBSCRIPTION_SELECT = {
  id: true,
  name: true,
  slug: true,
  planTier: true,
  features: {
    where: { feature: { code: { in: [...PAID_PLAN_TIER_CODES] } } },
    select: {
      active: true,
      endDate: true,
      suspendedAt: true,
      gracePeriodEndsAt: true,
      stripeSubscriptionId: true,
      stripePriceId: true,
      monthlyPrice: true,
      updatedAt: true,
      // 🔴 Codex R10: el tier que se MUESTRA sale de la fila elegida, no de `Venue.planTier` (que la entrega no
      // actualiza y por eso podía anunciar un plan que ya no respalda nadie).
      feature: { select: { code: true } },
    },
    // Las DOS filas de plan (tras un cambio de plan conviven la vieja y la vigente): se elige la administrable con la
    // regla explícita de `elegirFilaDelPlan`, no «la primera» (Codex C8).
    take: PAID_PLAN_TIER_CODES.length,
  },
  staff: {
    where: { role: { in: ['OWNER', 'ADMIN'] } },
    select: { role: true, staff: { select: { firstName: true, lastName: true, email: true } } },
    take: 5,
  },
} satisfies Prisma.VenueSelect

/** Shared loader: every venue + its single PLAN_PRO VenueFeature (if any) + owner staff. Tenant scope = superadmin (all venues). */
async function loadVenueSubscriptions(q?: string): Promise<SuperadminVenueSubscription[]> {
  const venues = (await prisma.venue.findMany({
    where: q ? { OR: [{ name: { contains: q, mode: 'insensitive' } }, { slug: { contains: q, mode: 'insensitive' } }] } : undefined,
    select: VENUE_SUBSCRIPTION_SELECT,
    orderBy: { name: 'asc' },
  })) as unknown as VenueSubscriptionRow[]
  const { nuevos, mensual } = await planesNuevosDe(venues.map(v => v.id))
  return Promise.all(venues.map(v => mapVenueSubscription(v, nuevos.get(v.id), mensual)))
}

/** Single-venue subscription row, mapped with the SAME logic as the list. `null` if the venue doesn't exist. */
export async function getVenueSubscription(venueId: string): Promise<SuperadminVenueSubscription | null> {
  const venue = (await prisma.venue.findFirst({
    where: { id: venueId },
    select: VENUE_SUBSCRIPTION_SELECT,
  })) as unknown as VenueSubscriptionRow | null
  if (!venue) return null
  const { nuevos, mensual } = await planesNuevosDe([venue.id])
  return mapVenueSubscription(venue, nuevos.get(venue.id), mensual)
}

/** Paginated, state-filterable per-venue subscription list. */
export async function getSubscriptionsForSuperadmin(
  params: ListParams,
): Promise<{ items: SuperadminVenueSubscription[]; total: number; page: number; pageSize: number }> {
  const all = await loadVenueSubscriptions(params.q)
  const filtered = params.state ? all.filter(r => r.state === params.state) : all
  const start = (params.page - 1) * params.pageSize
  return { items: filtered.slice(start, start + params.pageSize), total: filtered.length, page: params.page, pageSize: params.pageSize }
}

/** Fleet-wide aggregate: counts by state, total monthly-normalized MRR, trials ending in the next 7 days. */
export async function getSubscriptionOverview(): Promise<SubscriptionOverview> {
  const all = await loadVenueSubscriptions()
  const counts = buildOverviewCounts(all)
  const total = Math.round(all.reduce((sum, r) => sum + r.mrr, 0) * 100) / 100
  const now = Date.now()
  const sevenDays = now + 7 * 86400_000
  const trialsEndingSoon = all
    .filter(
      r =>
        r.state === 'trial' && r.trialEndsAt && new Date(r.trialEndsAt).getTime() <= sevenDays && new Date(r.trialEndsAt).getTime() >= now,
    )
    .map(r => ({ venueId: r.venueId, name: r.name, trialEndsAt: r.trialEndsAt as string }))
  return { counts, mrr: { total, currency: 'MXN' }, trialsEndingSoon }
}

/** `conContratosNuevos`: la marca del negocio, leída en la misma consulta (D8 parada 10 (a): sin ella, ni una consulta de contratos). */
type PlanFeatureRow = Prisma.FeatureGetPayload<{ select: { id: true; monthlyPrice: true } }> & { conContratosNuevos: boolean }

async function requirePlanFeatureTx(tx: Prisma.TransactionClient, venueId: string): Promise<PlanFeatureRow> {
  const venue = await tx.venue.findUnique({ where: { id: venueId }, select: { id: true, conContratosNuevos: true } })
  if (!venue) throw new NotFoundError('Venue no encontrado')

  const feature = await tx.feature.findUnique({
    where: { code: PLAN_PRO_FEATURE_CODE },
    select: { id: true, monthlyPrice: true },
  })
  if (!feature) throw new NotFoundError('Feature PLAN_PRO no encontrado')
  return { ...feature, conContratosNuevos: venue.conContratosNuevos === true }
}

type PlanMutationResult = { auditData: Prisma.InputJsonObject }

/**
 * B4 (E10, r5 #6): las acciones que DAN o ACTIVAN cobertura clásica no pasan encima de una obligación local (409
 * `PLAN_LOCAL_VIGENTE`). Las que la quitan o la ajustan (desactivar, mover el fin) siguen como hoy.
 */
const DAN_COBERTURA = new Set(['SUPERADMIN_PLAN_ACTIVATED', 'SUPERADMIN_PLAN_TRIAL_GRANTED'])

async function runAuditedPlanMutation(
  venueId: string,
  actorId: string,
  action: string,
  mutate: (tx: Prisma.TransactionClient, feature: PlanFeatureRow) => Promise<PlanMutationResult>,
): Promise<SuperadminVenueSubscription> {
  const venue = await prisma
    .$transaction(
      async tx => {
        // 🔴 Codex C2: el MISMO candado del negocio que la entrega de Stripe (`entregarSuscripcionDePlan`) y la regla común.
        // Sin él, una mutación de superadmin y una entrega leían «no hay fila» a la vez y dejaban dos planes, o reactivaban
        // uno que la entrega acababa de retirar. El CAS no protege una fila AUSENTE.
        await tx.$executeRaw`SET LOCAL lock_timeout = '15s'`
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`stripe-obligaciones:${venueId}`}))::text`
        const feature = await requirePlanFeatureTx(tx, venueId)
        if (feature.conContratosNuevos && DAN_COBERTURA.has(action)) await exigirSinObligacionLocal(tx, venueId)
        // Ola 6b: con contratos nuevos, los candados del plan (obligaciones, ya tomado → invitaciones → tope) ANTES de las filas: el orden de
        // todos sus escritores. Después de escribir, el recálculo ({@link recalcularTrasElClasico}).
        if (feature.conContratosNuevos) await tomarCandadosDelPlan(tx, venueId, { esperar: true })
        const { auditData } = await mutate(tx, feature)
        // Ola 6b, 7 y 8 (Codex b1d r8 #1): lo que da, quita o mueve el clásico cambia el plan que manda: tier y aviso del día, aquí.
        if (feature.conContratosNuevos) await recalcularTrasElClasico(tx, venueId)

        await writeLegacyActivityAuditTx(tx, {
          staffId: actorId,
          venueId,
          action,
          entity: 'VenueFeature',
          entityId: venueId,
          data: { featureCode: PLAN_PRO_FEATURE_CODE, ...auditData },
        })

        const updatedVenue = (await tx.venue.findFirst({
          where: { id: venueId },
          select: VENUE_SUBSCRIPTION_SELECT,
        })) as unknown as VenueSubscriptionRow | null
        if (!updatedVenue) throw new NotFoundError('Venue no encontrado')
        return updatedVenue
      },
      // Ola 8: una espera de candado vencida es 409 `COBRO_EN_CURSO`, con el plazo de los demás escritores del plan.
      { timeout: TIMEOUT_CON_ESPERA_DEL_CANDADO_MS },
    )
    .catch(e => {
      throw cobroEnCursoSiVencio(e)
    })

  return mapVenueSubscription(venue)
}

/**
 * Activar el plan Pro a mano (acceso local, sin cobro). 🔴 Codex C2: nunca con un `upsert` ciego —encendía la fila sin
 * mirar el otro tier ni su vínculo—. Bajo el candado del negocio se leen las DOS filas de plan y:
 *   - una fila Pro ligada a Stripe NO se enciende a mano: su acceso lo decide el cobro;
 *   - con el otro tier activo o ligado, no se crea un segundo plan;
 *   - si no, se escribe con CAS (fila propia sin vínculo) o se crea.
 * Para cambiar de plan o regalarlo sobre algo ligado está «Asignar cortesía» (`assignCompPlan`), que consulta Stripe.
 */
export async function activateVenuePlan(venueId: string, actorId: string): Promise<SuperadminVenueSubscription> {
  const fila = await runAuditedPlanMutation(venueId, actorId, 'SUPERADMIN_PLAN_ACTIVATED', async (tx, feature) => {
    const filas = await tx.venueFeature.findMany({
      where: { venueId, feature: { code: { in: [...PAID_PLAN_TIER_CODES] } } },
      select: { id: true, featureId: true, active: true, stripeSubscriptionId: true, updatedAt: true },
      take: PAID_PLAN_TIER_CODES.length,
    })
    const propia = filas.find(f => f.featureId === feature.id)
    exigirQueSePuedaConceder(filas, feature.id)
    const acceso = {
      active: true,
      endDate: null,
      monthlyPrice: feature.monthlyPrice,
      suspendedAt: null,
      gracePeriodEndsAt: null,
      paymentFailureCount: 0,
    }
    const cambio = () =>
      new ConflictError('El plan de este negocio cambió mientras se hacía el ajuste. Vuelve a intentarlo.', 'SUBSCRIPTION_LINK_CHANGED')
    if (propia) {
      const { count } = await tx.venueFeature.updateMany({
        where: { id: propia.id, updatedAt: propia.updatedAt, stripeSubscriptionId: null },
        data: acceso,
      })
      if (count === 0) throw cambio()
    } else {
      try {
        await tx.venueFeature.create({ data: { venueId, featureId: feature.id, startDate: new Date(), ...acceso } })
      } catch (error: any) {
        if (error?.code === 'P2002') throw cambio()
        throw error
      }
    }
    return { auditData: {} }
  })
  // D1: con el plan ya regalado, quien se quedó en la pantalla de la tarjeta sale del alta (nunca deshace el regalo).
  await terminarAltaPorPlanRegalado(venueId, actorId)
  return fila
}

export async function deactivateVenuePlan(venueId: string, actorId: string): Promise<SuperadminVenueSubscription> {
  // 🔴 R0: apagar el plan de quien sigue pagando lo deja pagando sin acceso. Para cortar, se cancela en Stripe.
  const vinculo = await vinculoDelPlan(venueId)
  await exigirSinObligacionViva(vinculo, 'desactivar el plan')
  return runAuditedPlanMutation(venueId, actorId, 'SUPERADMIN_PLAN_DEACTIVATED', async (tx, feature) => {
    await escribirPlanSiVinculoIgual(tx, venueId, feature.id, vinculo, { active: false, endDate: new Date() })
    return { auditData: {} }
  })
}

/**
 * Lo último de un escritor que da, quita o mueve el plan CLÁSICO (activarlo, darle prueba o cortesía, apagarlo, mover su fin, pasar a
 * Gratis, apagar la función del plan, la entrega de Stripe) en un negocio con contratos nuevos, en SU transacción y bajo los candados del plan que ya tomó, con un reloj leído aquí:
 *  - C10 (Codex b1b r1 #10): `Venue.planTier` (lo que leen las apps viejas) sale del plan que manda ahora. Ola 7 (Codex b1d r7 #1): con
 *    la marca, aunque ya no haya un contrato local vivo (`planQueManda` lee el clásico); antes sólo con uno vivo, y un negocio cuyo
 *    contrato local ya terminó se quedaba con el tier del clásico que se acababa de quitar.
 *  - Ola 6 y 6b (Codex b1d r6 #3): sin el clásico puede mandar un plan que vence hoy: su aviso del día, registrado aquí mismo.
 *  - Ola 8 (Codex b1d r8 #1): también lo que lo DA; sin eso un Pro recién activado sobre un contrato local ya terminado dejaba Gratis.
 */
export async function recalcularTrasElClasico(tx: Prisma.TransactionClient, venueId: string): Promise<void> {
  const ahora = new Date()
  await sincronizarTierDelNegocio(tx, venueId, ahora)
  await registrarAvisoDelDia(venueId, ahora, tx)
}

/**
 * Ola 8b (Codex b1d r8): los avisos de Stripe y la cobranza escriben la fila del plan clásico fuera de transacción. `venueConMarca`
 * es el negocio si tiene contratos nuevos y la fila es de un plan (si no, `null`: la misma escritura de hoy, sin candados). Con él,
 * la escritura va bajo los candados del plan, en una transacción que termina en `recalcularTrasElClasico`. Nunca se llama a Stripe
 * adentro. La marca se lee antes de la transacción: sólo se prende y nunca se apaga, así que un «sí» leído antes sigue siendo «sí».
 */
export async function escribirElClasico<T>(
  venueConMarca: string | null,
  escribir: (db: Pick<Prisma.TransactionClient, 'venueFeature'>) => Promise<T>,
): Promise<T> {
  if (!venueConMarca) return escribir(prisma)
  return prisma
    .$transaction(
      async tx => {
        await tomarCandadosDelPlan(tx, venueConMarca, { esperar: true })
        const resultado = await escribir(tx)
        await recalcularTrasElClasico(tx, venueConMarca)
        return resultado
      },
      { timeout: TIMEOUT_CON_ESPERA_DEL_CANDADO_MS },
    )
    .catch(e => {
      throw cobroEnCursoSiVencio(e)
    })
}

/**
 * 🔴 R0 (Codex, 21-sep): el vínculo del plan a Stripe, leído ANTES de la transacción para poder consultar a
 * Stripe fuera de ella. Dentro, `escribirPlanSiVinculoIgual` escribe SÓLO si sigue igual.
 */
async function vinculoDelPlan(venueId: string): Promise<string | null> {
  const fila = await prisma.venueFeature.findFirst({
    where: { venueId, feature: { code: PLAN_PRO_FEATURE_CODE } },
    select: { stripeSubscriptionId: true },
  })
  return fila?.stripeSubscriptionId ?? null
}

/**
 * 🔴 La escritura es CONDICIONAL al vínculo comprobado (R0, Codex ronda 3): comparar y después escribir sin
 * condición dejaba caber, entre las dos, un cobro que liga una suscripción nueva — y la escritura la pisaba.
 * El `UPDATE … WHERE stripeSubscriptionId = <comprobado>` ES la comparación. Si no existe la fila y hay
 * `crear`, se crea (nunca `upsert`, que pisaría una fila recién creada por otro).
 */
async function escribirPlanSiVinculoIgual(
  tx: Prisma.TransactionClient,
  venueId: string,
  featureId: string,
  esperado: string | null,
  data: Prisma.VenueFeatureUpdateManyMutationInput,
  crear?: Prisma.VenueFeatureUncheckedCreateInput,
): Promise<void> {
  const { count } = await tx.venueFeature.updateMany({ where: { venueId, featureId, stripeSubscriptionId: esperado }, data })
  if (count > 0) return
  const existe = await tx.venueFeature.findFirst({ where: { venueId, featureId }, select: { id: true } })
  if (existe || esperado !== null) {
    throw new ConflictError('El plan de este negocio cambió mientras se hacía el ajuste. Vuelve a intentarlo.', 'SUBSCRIPTION_LINK_CHANGED')
  }
  if (!crear) throw new BadRequestError('La sucursal no tiene un plan PLAN_PRO')
  try {
    await tx.venueFeature.create({ data: crear })
  } catch (error: any) {
    if (error?.code === 'P2002') {
      throw new ConflictError(
        'El plan de este negocio cambió mientras se hacía el ajuste. Vuelve a intentarlo.',
        'SUBSCRIPTION_LINK_CHANGED',
      )
    }
    throw error
  }
}

export async function grantVenuePlanTrial(venueId: string, days: number, actorId: string): Promise<SuperadminVenueSubscription> {
  // 🔴 R0: un trial local sobre una suscripción que sigue cobrando borraba su vínculo — el negocio seguía
  // pagando y, al vencer el trial, se quedaba sin acceso. Se rechaza; nunca se cancela por debajo.
  const vinculo = await vinculoDelPlan(venueId)
  await exigirSinObligacionViva(vinculo, 'conceder una prueba del plan')
  const fila = await runAuditedPlanMutation(venueId, actorId, 'SUPERADMIN_PLAN_TRIAL_GRANTED', async (tx, feature) => {
    // 🔴 Codex R2: bajo el candado se leen las DOS filas de plan. Mirar sólo PRO dejaba conceder una prueba PRO a quien
    // tenía PREMIUM activo — dos planes vivos a la vez, sin necesidad de ninguna carrera.
    const filas = await tx.venueFeature.findMany({
      where: { venueId, feature: { code: { in: [...PAID_PLAN_TIER_CODES] } } },
      select: { featureId: true, active: true, stripeSubscriptionId: true },
      take: PAID_PLAN_TIER_CODES.length,
    })
    exigirQueSePuedaConceder(filas, feature.id, { vinculoPropioYaComprobado: true })
    const startDate = new Date()
    const endDate = addDays(startDate, days)
    await escribirPlanSiVinculoIgual(
      tx,
      venueId,
      feature.id,
      vinculo,
      {
        active: true,
        startDate,
        endDate,
        monthlyPrice: feature.monthlyPrice,
        stripeSubscriptionId: null,
        stripeSubscriptionItemId: null,
        suspendedAt: null,
        gracePeriodEndsAt: null,
      },
      { venueId, featureId: feature.id, active: true, monthlyPrice: feature.monthlyPrice, startDate, endDate },
    )
    return { auditData: { days, endDate: endDate.toISOString() } }
  })
  // D1: con la prueba ya concedida, quien se quedó en la pantalla de la tarjeta sale del alta (nunca deshace la prueba).
  await terminarAltaPorPlanRegalado(venueId, actorId)
  return fila
}

/**
 * Superadmin management action: shift a venue's PLAN_PRO end date by `deltaDays`
 * (negative shortens it). Base is the existing endDate, or now() if it's null.
 * Returns the freshly-mapped single-venue row. Throws BadRequestError if the
 * venue has no PLAN_PRO VenueFeature.
 */
export async function adjustVenuePlanEndDate(venueId: string, deltaDays: number, actorId: string): Promise<SuperadminVenueSubscription> {
  // 🔴 R0: poner vencimiento a un plan que Stripe sigue cobrando le quita el acceso a quien paga al llegar
  // esa fecha. Sólo se ajustan planes sin suscripción viva (trials locales).
  const vinculo = await vinculoDelPlan(venueId)
  await exigirSinObligacionViva(vinculo, 'ajustar la vigencia del plan')
  return runAuditedPlanMutation(venueId, actorId, 'SUPERADMIN_PLAN_ENDDATE_ADJUSTED', async (tx, feature) => {
    // B4 (M-1): alargar da cobertura clásica; encima de un plan local, no (bajo el candado de obligaciones). Acortar sí pasa.
    if (feature.conContratosNuevos && deltaDays > 0) await exigirSinObligacionLocal(tx, venueId)
    const vf = await tx.venueFeature.findFirst({
      where: { venueId, feature: { code: PLAN_PRO_FEATURE_CODE } },
      select: { id: true, endDate: true, stripeSubscriptionId: true },
    })
    if (!vf) throw new BadRequestError('La sucursal no tiene un plan PLAN_PRO')
    if ((vf.stripeSubscriptionId ?? null) !== vinculo) {
      throw new ConflictError(
        'El plan de este negocio cambió mientras se hacía el ajuste. Vuelve a intentarlo.',
        'SUBSCRIPTION_LINK_CHANGED',
      )
    }

    const newEnd = addDays(vf.endDate ?? new Date(), deltaDays)
    const { count } = await tx.venueFeature.updateMany({ where: { id: vf.id, stripeSubscriptionId: vinculo }, data: { endDate: newEnd } })
    if (count === 0) {
      throw new ConflictError(
        'El plan de este negocio cambió mientras se hacía el ajuste. Vuelve a intentarlo.',
        'SUBSCRIPTION_LINK_CHANGED',
      )
    }
    return { auditData: { deltaDays, endDate: newEnd.toISOString() } }
  })
}
