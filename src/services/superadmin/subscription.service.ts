import { elegirFilaDelPlan } from '../access/filaDelPlan'
import { exigirQueSePuedaConceder } from '../access/concederPlan'
import prisma from '@/utils/prismaClient'
import { retry } from '@/utils/retry'
import { subscriptionPeriod } from '@/utils/stripeSubscriptionPeriod'
import logger from '@/config/logger'
import type Stripe from 'stripe'
import { Prisma, type VenueStatus } from '@prisma/client'
import { addDays } from 'date-fns'
import { BadRequestError, ConflictError, NotFoundError } from '@/errors/AppError'
import { exigirSinObligacionViva, stripeAfirmaQueNoExiste, suscripcionConTopeCorto } from '@/services/stripe.service'
import { descuentoDelPlan, hayDescuentoSinEntender, precioConDescuentoCents } from '@/services/billing/descuentoDelPlan'
import { noHabraCobro } from '@/services/billing/siguienteCobro'
import { PAID_PLAN_TIER_CODES, derivePlanState } from '@/services/access/basePlan.service'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import { terminarAltaPorPlanRegalado } from '@/services/onboarding/terminarAltaCobrada'
import {
  cobroEnCursoSiVencio,
  estaSuspendida,
  estadosDelPlanPorLote,
  exigirSinObligacionLocal,
  type EstadoDelPlan,
  type Local,
  TIMEOUT_CON_ESPERA_DEL_CANDADO_MS,
  tomarCandadosDelPlan,
} from '@/services/planesLibres/planQueManda'
import {
  nombreDePlanDeHoy,
  nombresDeLasObligaciones,
  obligacionPublica,
  type ObligacionPublica,
} from '@/services/planesLibres/obligacionPublica'
import { esMensualidad } from '@/services/planesLibres/fotoDelPlan'
import { sincronizarTierDelNegocio } from '@/services/planesLibres/contratoLocal.service'
import { registrarAvisoDelDia } from '@/services/planesLibres/avisosDelPlan.service'
import { marcarEquipoPorRevisar, recortarTrasPlanClasico } from '@/services/planesLibres/vigilante.service'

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
   * P2 (planes libres): el plan nuevo (contrato local o híbrido v2) que USA hoy, si hay; ausente con lo clásico. `origen` dice de dónde
   * sale lo que usa. El ingreso mensual y el estado salen de lo que se le COBRA: sólo una suscripción al corriente suma.
   */
  planV2?: {
    planId: string
    planName: string
    /** `SIN_ACCESO` (B4): ningún contrato nuevo da acceso hoy, pero sigue habiendo algo que se le cobra (`obligacion`). */
    origen: 'SUSCRIPCION' | 'PRUEBA' | 'PREPAGO' | 'CORTESIA' | 'PRORROGA' | 'SIN_ACCESO'
    /** El contrato que manda y el fin de SU tramo (ISO), cuando lo hay. */
    contratoId?: string
    endsAt?: string | null
  }
  /**
   * B4 (planes libres): lo que se le COBRA de un plan nuevo (qué, cuándo y cuánto, en pesos), aparte de lo que USA (`planV2`, o su plan
   * clásico si es el que manda); `null` si no hay cobro. Ausente con lo clásico. «Renovación» sale de aquí, no del fin de lo que usa.
   */
  obligacion?: ObligacionPublica | null
  /**
   * B4 (H4): los contratos locales vivos o futuros (prueba, prepago, cortesía, prórroga) aunque ninguno mande hoy: una cortesía bajo un
   * plan clásico también se ve y se corrige. `puedeCorregir`: la prórroga no se corrige (sólo se corrige el fin de una prueba, un
   * prepago o una cortesía). `revision` es la que pide «Corregir fin».
   */
  contratosLocales?: ContratoLocalPublico[]
  /**
   * B4: su estado no se pudo leer con certeza (sus contratos nuevos, o cuánto le cobra Stripe por su plan clásico, hz:126035cb:D11); la fila
   * sale como lo clásico y NO cuenta en ningún estado ni en el ingreso.
   */
  ilegible?: true
}

export type ContratoLocalPublico = {
  contratoId: string
  tipo: 'PRUEBA' | 'PREPAGO' | 'CORTESIA' | 'PRORROGA'
  planId: string
  planName: string
  startsAt: string
  endsAt: string
  revision: number
  puedeCorregir: boolean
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
  /** B4: sucursales cuyo estado o cobro no se pudo leer; no entran en `counts` ni en `mrr`. */
  ilegibles?: number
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
    if (r.ilegible) continue
    counts[r.state] += 1
    counts.total += 1
  }
  return counts
}

export type SubscriptionSort = 'plan' | 'state' | 'mrr' | 'renewal'
type ListParams = {
  state?: SubscriptionState[]
  q?: string
  sort?: SubscriptionSort
  dir?: 'asc' | 'desc'
  page: number
  pageSize: number
}
const PLAN_PRO_FEATURE_CODE = 'PLAN_PRO' as const

/** A single venue row as loaded with {@link VENUE_SUBSCRIPTION_SELECT}: its PLAN_PRO VenueFeature (if any) + owner staff. */
type VenueSubscriptionRow = {
  id: string
  name: string
  slug: string
  planTier: string | null
  status: VenueStatus
  /** La marca del negocio (D8 parada 10 (a)): sin ella no se pregunta por contratos nuevos. */
  conContratosNuevos?: boolean
  features: Array<{
    active: boolean
    endDate: Date | null
    suspendedAt: Date | null
    gracePeriodEndsAt: Date | null
    stripeSubscriptionId: string | null
    stripePriceId: string | null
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

/** P2 (planes libres): de un negocio con un plan nuevo, lo que usa (`manda`) y lo que se le cobra (`obligacion`), del estado común. */
type PlanNuevo = Pick<EstadoDelPlan, 'manda' | 'obligacion'> & { publica: ObligacionPublica | null }

/** El plan nuevo de varios negocios, y los que no se pudieron leer con certeza (sus filas salen aparte, nunca como «Sin plan»). */
type PlanesNuevos = {
  nuevos: Map<string, PlanNuevo>
  ilegibles: Set<string>
  /** Los de los negocios legibles, de la misma lectura con la que se decidió su plan (Codex código r3 H1). */
  contratos: Map<string, ContratoLocalPublico[]>
}

/**
 * P2 (planes libres): el plan nuevo de estos negocios, del estado común EN LOTE (`estadosDelPlanPorLote`, B4 T1b: lecturas fijas, sin una
 * por negocio): el que usa (contrato local o híbrido v2) o, sin él, una suscripción v2 que todavía cobra (Codex b2-s1 r2 #2: un periodo
 * reembolsado quita la cobertura, no la suscripción). Sólo pregunta por los negocios con la marca `conContratosNuevos` (hoy, ninguno:
 * cero consultas de más). Sólo muestra: lo que no se pueda leer queda en `ilegibles` (la fila sale como lo clásico y no cuenta), y
 * los demás no se pierden por él.
 */
async function planesNuevosDe(venues: VenueSubscriptionRow[]): Promise<PlanesNuevos> {
  const nuevos = new Map<string, PlanNuevo>()
  const ilegibles = new Set<string>()
  const contratos = new Map<string, ContratoLocalPublico[]>()
  const ids = venues.filter(v => v.conContratosNuevos === true).map(v => v.id)
  if (!ids.length) return { nuevos, ilegibles, contratos }
  try {
    const lote = await estadosDelPlanPorLote(ids, new Date())
    const nombre = await nombreDePlanDeHoy()
    for (const [id, suyos] of lote.locales)
      if (suyos.length)
        contratos.set(
          id,
          suyos.map(c => contratoPublico(c, nombre)),
        )
    for (const id of lote.ilegibles) ilegibles.add(id)
    for (const [id, { manda, obligacion }] of lote.estados) {
      if (manda.fuente === 'LOCAL' || manda.fuente === 'HIBRIDO' || obligacion) nuevos.set(id, { manda, obligacion, publica: null })
    }
  } catch (err) {
    logger.warn('[superadmin/subscriptions] no se pudo leer el plan nuevo; sus filas salen ilegibles', {
      error: err instanceof Error ? err.message : String(err),
    })
    for (const id of ids) ilegibles.add(id)
  }
  const nombres = await nombresDeLasObligaciones(
    new Map([...nuevos].flatMap(([id, { manda, obligacion }]) => (obligacion ? [[id, { ob: obligacion, manda }] as const] : []))),
  )
  for (const [id, n] of nuevos)
    if (n.obligacion) n.publica = obligacionPublica(n.obligacion, nombres.get(id)?.nombre ?? n.obligacion.planId)
  return { nuevos, ilegibles, contratos }
}

/** Un contrato local como lo pinta y lo corrige «Corregir fin». */
const contratoPublico = (c: Local, nombre: (planId: string) => string): ContratoLocalPublico => ({
  contratoId: c.id,
  tipo: c.tipo as ContratoLocalPublico['tipo'],
  planId: c.planId,
  planName: nombre(c.planId),
  startsAt: c.startsAt.toISOString(),
  endsAt: c.endsAt.toISOString(),
  revision: c.revision,
  puedeCorregir: c.tipo !== 'PRORROGA',
})

/**
 * La fila de un negocio donde manda un plan nuevo. El plan y su origen son lo que USA hoy (`manda`: una cortesía Premium encima de su
 * Básico dice Premium); el estado y el ingreso salen de lo que se le COBRA (`obligacion`, como «Tu plan»): sólo una suscripción al
 * corriente suma al ingreso mensual (el anual entre 12); `COBRANDO` (su periodo terminó y Stripe todavía intenta la renovación, sin
 * rechazo) sigue `active` y suma, como la fila clásica, que Stripe reporta `active` hasta el primer rechazo; un cobro rechazado es
 * `past_due` y no suma, como lo clásico; una suscripción cancelada que conserva sus días pagados es `canceling`; prueba, prepago, cortesía,
 * prórroga y la tarjeta guardada para el vencimiento no suman. «Renovación» sale de `obligacion` (B4). `currentPeriodEnd`, el campo que
 * lee un SUPERADMIN anterior a B4, es el próximo cobro (Codex b2-s1 r2 #1: el Básico que se renueva en 3 días, no la cortesía Premium
 * que termina en 20) y, sin cobro, el fin de lo que usa.
 */
function filaDelPlanNuevo(v: VenueSubscriptionRow, { manda, obligacion: ob, publica }: PlanNuevo): SuperadminVenueSubscription {
  // B4 H7: sin un contrato que dé acceso (una suscripción que sigue cobrando tras un reembolso), el origen es `SIN_ACCESO`, no `SUSCRIPCION`.
  const origen: NonNullable<SuperadminVenueSubscription['planV2']>['origen'] =
    manda.fuente === 'LOCAL'
      ? ((manda.tipo ?? 'SIN_ACCESO') as 'PRUEBA' | 'PREPAGO' | 'CORTESIA' | 'PRORROGA')
      : manda.fuente === 'HIBRIDO'
        ? 'SUSCRIPCION'
        : 'SIN_ACCESO'
  const iso = (d: Date | null) => (d ? d.toISOString() : null)
  // Codex b2-s1 r3 #1: con un cobro, su fecha aunque sea desconocida («—»), nunca otra; sin cobro, el fin de lo que usa.
  const fin = iso(ob ? ob.seCobraEl : manda.finDeCobertura)
  const state: SubscriptionState =
    ob && (ob.estado === 'FALLO' || ob.estado === 'REVISAR')
      ? 'past_due'
      : origen === 'PRUEBA'
        ? 'trial'
        : manda.fuente === 'HIBRIDO' && !ob
          ? 'canceling'
          : 'active'
  // Suspendida o cerrada, su cobro está en pausa. `seCobraEl` vacío no lo dice: también lo trae quien paga y aún no tiene su periodo.
  const mensual =
    ob && esMensualidad(ob) && ob.importeCents !== null && !estaSuspendida(v)
      ? Math.round(ob.intervalo === 'YEARLY' ? ob.importeCents / 12 : ob.importeCents) / 100
      : 0
  return {
    venueId: v.id,
    name: v.name,
    slug: v.slug,
    planTier: manda.baseTier === 'FREE' ? 'GRATIS' : manda.baseTier,
    state,
    // Codex b2-s1 r3 #2: el fin de SU prueba, no el de la cortesía encimada.
    trialEndsAt: origen === 'PRUEBA' ? iso(manda.finDelContrato) : null,
    currentPeriodEnd: fin,
    mrr: mensual,
    // Las acciones de la suscripción clásica no aplican a un plan nuevo.
    stripeSubscriptionId: null,
    owner: ownerDe(v),
    // Si lo que usa es su plan clásico (`planTier` ya lo dice), no hay plan nuevo que enseñar: sólo lo que se le cobra.
    ...(manda.fuente === 'CLASICO'
      ? {}
      : {
          planV2: {
            planId: manda.planId,
            planName: manda.planName,
            origen,
            ...(manda.contratoId ? { contratoId: manda.contratoId, endsAt: iso(manda.finDelContrato) } : {}),
          },
        }),
    obligacion: publica,
  }
}

/** Map one venue row (with its PLAN_PRO feature + owner) into a SuperadminVenueSubscription, reading Stripe when a sub id exists. */
async function mapVenueSubscription(v: VenueSubscriptionRow, nuevos?: PlanesNuevos): Promise<SuperadminVenueSubscription> {
  const nuevo = nuevos?.nuevos.get(v.id)
  const contratosLocales = nuevos?.contratos.get(v.id)
  if (nuevo) return { ...filaDelPlanNuevo(v, nuevo), ...(contratosLocales ? { contratosLocales } : {}) }
  // Codex código r1 #4: una fila ilegible NO afirma dinero ni estado: sin ingreso, y la pantalla la pinta «No se pudo leer».
  if (nuevos?.ilegibles.has(v.id)) return { ...(await mapVenueSubscription(v)), mrr: 0, ilegible: true }
  if (contratosLocales) return { ...(await mapVenueSubscription(v)), contratosLocales }
  const vf = elegirFilaDelPlan(v.features)

  // Read Stripe on demand (best-effort — never throw the whole list on one bad sub).
  let stripeSub: { status: string; cancelAtPeriodEnd: boolean } | null = null
  let mrr = 0
  let currentPeriodEnd: string | null = null
  let seSabeCuanto = true
  if (vf?.stripeSubscriptionId) {
    try {
      const id = vf.stripeSubscriptionId
      // La lista y el resumen leen a la vez y se topan con el límite por segundo de Stripe: sólo ese rechazo se reintenta; un corte, no.
      const sub = await retry(() => suscripcionConTopeCorto(id, { expand: ['discounts.source.coupon.applies_to'] }), {
        retries: 3,
        initialDelay: 500,
        shouldRetry: err => err?.statusCode === 429,
        context: 'superadmin.suscripciones',
      })
      const { start, end } = subscriptionPeriod(sub)
      const fin = end?.getTime() ?? Date.now()
      const termina = noHabraCobro({ ...sub, pause_collection: null }, fin)
      const enPausa = !termina && noHabraCobro(sub, fin)
      stripeSub = { status: sub.status, cancelAtPeriodEnd: termina }
      // En pausa Stripe la sigue diciendo `active`, pero no hay renovación que enseñar.
      currentPeriodEnd = enPausa ? null : (end?.toISOString() ?? null)
      if (sub.status === 'active' && !enPausa) {
        const price = sub.items?.data?.[0]?.price ?? null
        const producto = typeof price?.product === 'string' ? price.product : null
        const descuento = descuentoDelPlan(sub, producto)
        // Un cupón de N meses puesto a medio año puede vencer sin tocar ningún cobro: ni el del periodo de hoy (con un día de margen para el
        // puesto al comprar) ni el siguiente. `endsAt` sólo lo trae ése; si falta alguna fecha, se resta, como en «Tu plan».
        const empezo = (sub.discounts?.[0] as Stripe.Discount | undefined)?.start
        const tocaUnCobro =
          !descuento?.endsAt || !start || !end || !empezo || empezo * 1000 <= addDays(start, 1).getTime() || descuento.endsAt > end
        mrr = monthlyMrrFromPrice(
          price?.unit_amount != null && descuento && tocaUnCobro
            ? { ...price, unit_amount: precioConDescuentoCents(price.unit_amount, descuento) }
            : price,
        )
        seSabeCuanto = !hayDescuentoSinEntender(sub, producto)
      }
    } catch (err) {
      // «No existe» sí es una respuesta: no hay nada que cobre.
      seSabeCuanto = stripeAfirmaQueNoExiste(err)
      logger.warn(`[superadmin/subscriptions] Stripe read failed for ${vf.stripeSubscriptionId}`, err)
    }
  }

  const { state } = derivePlanState(vf, stripeSub)
  // hz:126035cb:D11: el ingreso es lo que Stripe cobra hoy, con su cupón: un plan regalado, en prueba o con el cobro en pausa suma $0, nunca
  // el precio de lista de la fila (`monthlyPrice`).
  if (state !== 'active' || !seSabeCuanto) mrr = 0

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
    // Sin Stripe, o con un descuento que no se entiende, sólo de una «activa» no se sabe cuánto cobra; los demás estados ya dicen $0.
    ...(!seSabeCuanto && state === 'active' ? { ilegible: true as const } : {}),
  }
}

/** The `select` shape every loader shares so {@link mapVenueSubscription} can map any row identically. */
const VENUE_SUBSCRIPTION_SELECT = {
  id: true,
  name: true,
  slug: true,
  planTier: true,
  status: true,
  conContratosNuevos: true,
  features: {
    where: { feature: { code: { in: [...PAID_PLAN_TIER_CODES] } } },
    select: {
      active: true,
      endDate: true,
      suspendedAt: true,
      gracePeriodEndsAt: true,
      stripeSubscriptionId: true,
      stripePriceId: true,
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

/** Las sucursales con algo que mostrar de su plan: una fila de plan (vigente o no) o la marca de contratos nuevos. */
const CON_PLAN = {
  OR: [{ features: { some: { feature: { code: { in: [...PAID_PLAN_TIER_CODES] } } } } }, { conContratosNuevos: true }],
} satisfies Prisma.VenueWhereInput

const buscar = (q?: string): Prisma.VenueWhereInput => {
  if (!q) return {}
  // Prisma no escapa los comodines de ILIKE ni pone `ESCAPE`: vale la diagonal invertida, el escape por omisión de Postgres.
  const contiene = { contains: q.replace(/[\\%_]/g, '\\$&'), mode: 'insensitive' } as const
  return { OR: [{ name: contiene }, { slug: contiene }] }
}

/**
 * El resto: por id y no con `NOT CON_PLAN`, para que quien estrena plan entre las dos lecturas no se quede fuera de ambas (Codex r1 #1).
 */
const lasDemas = (conPlan: SuperadminVenueSubscription[]): Prisma.VenueWhereInput => ({ id: { notIn: conPlan.map(r => r.venueId) } })

/** Cuántas filas se mapean a la vez: cada una con suscripción clásica lee Stripe. */
const FILAS_A_LA_VEZ = 20

/**
 * Las sucursales con plan, todas: su estado y su ingreso salen de Stripe, así que no se pueden filtrar ni ordenar en la base. El resto
 * ({@link lasDemas}, la mayoría) siempre es «Sin plan» en $0 y se cuenta y pagina en la base, sin leerlo entero.
 * ponytail: crece con los negocios que tienen plan, no con el parque; si algún día son cientos, guardar el estado de Stripe en la base.
 */
async function cargarConPlan(q?: string): Promise<SuperadminVenueSubscription[]> {
  const venues = (await prisma.venue.findMany({
    where: { AND: [buscar(q), CON_PLAN] },
    select: VENUE_SUBSCRIPTION_SELECT,
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
  })) as unknown as VenueSubscriptionRow[]
  const nuevos = await planesNuevosDe(venues)
  const filas: SuperadminVenueSubscription[] = []
  for (let i = 0; i < venues.length; i += FILAS_A_LA_VEZ) {
    filas.push(...(await Promise.all(venues.slice(i, i + FILAS_A_LA_VEZ).map(v => mapVenueSubscription(v, nuevos)))))
  }
  return filas
}

const VALOR_DE_ORDEN: Record<SubscriptionSort, (r: SuperadminVenueSubscription) => string | number | null> = {
  plan: r => r.planV2?.planName ?? r.planTier,
  state: r => r.state,
  mrr: r => r.mrr,
  // B4 (plan v2 #7): el día del cobro autorizado; con un plan nuevo sin cobro no hay renovación (el fin de lo que usa va con su plan).
  renewal: r => (r.obligacion ? r.obligacion.seCobraEl : r.planV2 ? null : (r.currentPeriodEnd ?? r.trialEndsAt)),
}

/**
 * Sin valor, al final en los dos sentidos; los empates conservan el orden por nombre en que llegan (`sort` es estable). Una fila
 * `ilegible` no afirma plan, estado, ingreso ni fecha: al final en cualquier orden.
 */
function ordenar(filas: SuperadminVenueSubscription[], sort: SubscriptionSort, dir: 'asc' | 'desc'): SuperadminVenueSubscription[] {
  const valor = (r: SuperadminVenueSubscription) => (r.ilegible ? null : VALOR_DE_ORDEN[sort](r))
  const signo = dir === 'asc' ? 1 : -1
  return [...filas].sort((a, b) => {
    const [x, y] = [valor(a), valor(b)]
    if (x === y) return 0
    if (x === null) return 1
    if (y === null) return -1
    return x < y ? -signo : signo
  })
}

/**
 * Varias sucursales (MCP `subscription_status`, Codex b2-s1 r3 #4): UNA lectura de filas y el estado común en lote, como la lista. En el
 * orden pedido; las que no existen no salen.
 */
export async function getVenueSubscriptions(venueIds: readonly string[]): Promise<SuperadminVenueSubscription[]> {
  if (!venueIds.length) return []
  const venues = (await prisma.venue.findMany({
    where: { id: { in: [...venueIds] } },
    select: VENUE_SUBSCRIPTION_SELECT,
    take: venueIds.length,
  })) as unknown as VenueSubscriptionRow[]
  const porId = new Map(venues.map(v => [v.id, v]))
  const enOrden = venueIds.flatMap(id => porId.get(id) ?? [])
  const nuevos = await planesNuevosDe(enOrden)
  return Promise.all(enOrden.map(v => mapVenueSubscription(v, nuevos)))
}

/** Single-venue subscription row, mapped with the SAME logic as the list. `null` if the venue doesn't exist. */
export async function getVenueSubscription(venueId: string): Promise<SuperadminVenueSubscription | null> {
  const venue = (await prisma.venue.findFirst({
    where: { id: venueId },
    select: VENUE_SUBSCRIPTION_SELECT,
  })) as unknown as VenueSubscriptionRow | null
  if (!venue) return null
  return mapVenueSubscription(venue, await planesNuevosDe([venue]))
}

/**
 * «Suscripciones» del SUPERADMIN: busca (nombre o slug), filtra por estados, ordena y pagina. Primero las sucursales con plan, en el
 * orden pedido; después las que no tienen, por nombre. `total` cuenta todo lo que coincide.
 */
export async function getSubscriptionsForSuperadmin(
  params: ListParams,
): Promise<{ items: SuperadminVenueSubscription[]; total: number; page: number; pageSize: number }> {
  const { state, q, sort = 'mrr', dir = 'desc', page, pageSize } = params
  const todas = await cargarConPlan(q)
  // Una fila ilegible no es de ningún estado: con un filtro de estado no entra (sin filtro, sí sale, marcada).
  const conPlan = ordenar(state?.length ? todas.filter(r => !r.ilegible && state.includes(r.state)) : todas, sort, dir)

  const where = { AND: [buscar(q), lasDemas(todas)] } satisfies Prisma.VenueWhereInput
  const sinPlan = !state?.length || state.includes('none') ? await prisma.venue.count({ where }) : 0

  const start = (page - 1) * pageSize
  const items = conPlan.slice(start, start + pageSize)
  const saltar = Math.max(0, start - conPlan.length)
  if (items.length < pageSize && saltar < sinPlan) {
    const venues = (await prisma.venue.findMany({
      where,
      select: VENUE_SUBSCRIPTION_SELECT,
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      skip: saltar,
      take: pageSize - items.length,
    })) as unknown as VenueSubscriptionRow[]
    // Sin plan, como en la primera lectura: si lo estrenó en medio, no sale «Activa» dentro de «Sin plan» (Codex r2 #1).
    items.push(...(await Promise.all(venues.map(v => mapVenueSubscription({ ...v, features: [] })))))
  }
  return { items, total: conPlan.length + sinPlan, page, pageSize }
}

/** Fleet-wide aggregate: counts by state, total monthly-normalized MRR, trials ending in the next 7 days. */
export async function getSubscriptionOverview(): Promise<SubscriptionOverview> {
  const todas = await cargarConPlan()
  // B4: lo ilegible no cuenta en ningún estado ni en el ingreso; se dice aparte.
  const all = todas.filter(r => !r.ilegible)
  const ilegibles = todas.length - all.length
  const sinPlan = await prisma.venue.count({ where: lasDemas(todas) })
  const counts = buildOverviewCounts(all)
  counts.none += sinPlan
  counts.total += sinPlan
  const total = Math.round(all.reduce((sum, r) => sum + r.mrr, 0) * 100) / 100
  const now = Date.now()
  const sevenDays = now + 7 * 86400_000
  const trialsEndingSoon = all
    .filter(
      r =>
        r.state === 'trial' && r.trialEndsAt && new Date(r.trialEndsAt).getTime() <= sevenDays && new Date(r.trialEndsAt).getTime() >= now,
    )
    .map(r => ({ venueId: r.venueId, name: r.name, trialEndsAt: r.trialEndsAt as string }))
  return { counts, mrr: { total, currency: 'MXN' }, trialsEndingSoon, ...(ilegibles ? { ilegibles } : {}) }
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
  const fila = await runAuditedPlanMutation(venueId, actorId, 'SUPERADMIN_PLAN_DEACTIVATED', async (tx, feature) => {
    const ahora = new Date()
    const antes = await tx.venueFeature.findFirst({ where: { venueId, featureId: feature.id }, select: { active: true } })
    await escribirPlanSiVinculoIgual(tx, venueId, feature.id, vinculo, { active: false, endDate: ahora })
    // hz:e0fc2249:D3: si apagó un plan que estaba prendido, la marca «falta revisar el equipo», en esta misma transacción. Una fila que
    // ya estaba apagada no quita nada (Codex r6 #1: p. ej. el Pro viejo de quien ya está en Premium).
    if (antes?.active) await marcarEquipoPorRevisar(tx, venueId, ahora)
    return { auditData: {} }
  })
  // hz:e0fc2249:D3: sin plan, el equipo vuelve al tope de Gratis al momento (el recorte de siempre; nada si otro plan cubre, cabe o es
  // demo). Ya guardados el apagado y la marca, fuera de su transacción: toma sus propios candados. Si falla o espera, la marca lo deja a
  // la revisión de las 2:00, hasta resolverlo.
  await recortarTrasPlanClasico(venueId).catch(error =>
    logger.error('❌ Desactivar plan: no se pudo aplicar el tope de usuarios de Gratis; lo repite la revisión de las 2:00', {
      venueId,
      error: error instanceof Error ? error.message : 'Unknown error',
    }),
  )
  return fila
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
