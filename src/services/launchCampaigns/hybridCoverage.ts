import type { Prisma } from '@prisma/client'
import { FEATURE_CATALOG } from '@/config/featureCatalog'
import { PAID_PLAN_TIER_CODES } from '@/services/access/basePlan.service'
import type { InventarioDeObligaciones } from '@/services/access/inventarioDeObligaciones'
import { masGracia } from '@/services/planesLibres/planQueManda'
import { codigosDelPlan, versionEn, type BaseTier, type Repartos } from '@/services/access/repartoDePlanes'
import type { ProyeccionDeCompra } from '@/services/access/obligacionesDeCobro'
import { assertDependencyTerms, type CoverageItem } from './hybridDependencies'
import { hybridOfferDefinition, type HybridOfferDefinition } from './hybridOffer.schema'
import { planIncludes } from './hybridOffer.service'

/**
 * The functions a live obligation sells. A classic plan carries what it gives with ITS entry when the inventory was read with the
 * offer versions (`featureCodes`, Task 12, every purchase path); without them, what a published plan of its tier brings (the v1 rule).
 */
export const projectionCodes = (projection: ProyeccionDeCompra): string[] => {
  if (projection.tipo === 'FUNCION') return [projection.featureCode]
  if (projection.tipo === 'PAQUETE') return projection.featureCodes
  if (projection.tipo === 'PLAN') {
    // C1 (r16 #3): un plan v2 (sin tier) siempre trae sus `featureCodes`; la guarda del tier es sólo para el tipo.
    const tier = projection.tier
    return (
      projection.featureCodes ??
      (tier ? FEATURE_CATALOG.flatMap(entry => (entry.featureCode && planIncludes(tier, entry) ? [entry.featureCode] : [])) : [])
    )
  }
  return []
}

/**
 * `date` plus `months` calendar months in UTC, the day clipped to the target month's end (31 Jan + 1 → 28 Feb, 31 Jan +
 * 2 → 31 Mar): how Stripe advances a monthly cycle from its UTC anchor (`hybridSchedule` sends it month durations).
 * Never the process zone: the same cart must get the same answer under any TZ.
 */
export function addUtcMonths(date: Date, months: number): Date {
  const year = date.getUTCFullYear()
  const month = date.getUTCMonth() + months
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
  const result = new Date(date.getTime())
  result.setUTCFullYear(year, month, Math.min(date.getUTCDate(), lastDay))
  return result
}

const DAY_MS = 86400000

const earliest = (...dates: Array<Date | null | undefined>) =>
  dates.reduce<Date | null>((min, date) => (date && (!min || date < min) ? date : min), null)
const endOfPromotion = (terms: HybridOfferDefinition['terms'], from: Date) =>
  terms.renewal.kind === 'END' ? addUtcMonths(from, terms.promotionCycles ?? 0) : null
/** ¿Su promoción se acaba con lo pagado (`hasta`)? Stripe ya no la cobra, aunque su contrato siga abierto mientras viva la suscripción. */
export const terminaSuPromocion = (contract: { startsAt: Date; publication: { definition: unknown } }, hasta: Date) => {
  // Una oferta guardada que no se puede leer cuenta como que sí se renueva: se pide confirmarla, nunca se deja fuera callada.
  const oferta = hybridOfferDefinition.safeParse(contract.publication.definition)
  const fin = oferta.success ? endOfPromotion(oferta.data.terms, contract.startsAt) : null
  return !!fin && fin <= hasta
}

/** Lo que se lee de todas las funciones de una compra para saber cuáles siguen vivas (nunca hay más de 8). */
export const DE_LA_COMPRA = {
  select: {
    id: true,
    planId: true,
    startsAt: true,
    paidThrough: true,
    cancelAt: true,
    endedAt: true,
    publication: { select: { name: true, definition: true } },
  },
  orderBy: [{ createdAt: 'asc' as const }, { id: 'asc' as const }],
  take: 9,
}
type DeLaCompra = Prisma.HybridContractGetPayload<Pick<typeof DE_LA_COMPRA, 'select'>>

/**
 * hz:126035cb:D20: hasta cuándo da acceso un periodo pagado que termina en `fin`. Stripe cobra la renovación ~1 h después, y el banco puede
 * rechazarla: mientras tanto conserva 3 días, los mismos de un plan nuevo (`planId`, que los trae siempre). No los gana quien ya no espera
 * una renovación: canceló, su promoción termina ahí, o ya se pagó un mes posterior (esta factura se entregó tarde).
 */
export const finDeLaConcesion = (
  contrato: Omit<DeLaCompra, 'id' | 'endedAt' | 'publication'> & { publication: { definition: unknown } },
  fin: Date,
) => {
  const yaNoEspera = contrato.cancelAt || (contrato.paidThrough && contrato.paidThrough > fin) || terminaSuPromocion(contrato, fin)
  return contrato.planId || !yaNoEspera ? masGracia(fin) : fin
}
/**
 * El recorte de esos días: lo que ya corría de esos contratos termina en `corte` (empezó el mes siguiente, o ella canceló). Lo que empieza
 * ahí o después no se toca. También lo revocado: una disputa ganada lo devuelve con la fecha que tenga. Un plan nuevo no pasa por aquí.
 */
export const recortarConcesiones = (
  tx: Prisma.TransactionClient,
  venueId: string,
  contratos: { id: string; planId: string | null }[],
  corte: Date,
) =>
  tx.capabilityGrant.updateMany({
    where: { venueId, contractId: { in: contratos.filter(c => !c.planId).map(c => c.id) }, startsAt: { lt: corte }, endsAt: { gt: corte } },
    data: { endsAt: corte },
  })

/** Lo que se lee de una concesión para saber si sólo vive por los 3 días. */
export const ORIGEN_DE_LA_CONCESION = {
  paymentPeriod: { select: { endsAt: true } },
  localContract: { select: { endsAt: true } },
  contract: {
    select: {
      endedAt: true,
      cancelAt: true,
      // Stripe ya canceló su suscripción en los 3 días («Quitar tarjeta» tras un rechazo): el contrato sigue abierto hasta el corte.
      purchase: { select: { operations: { where: { step: 'CANCEL_AT_CUT', status: 'OBSERVED' }, select: { id: true }, take: 1 } } },
    },
  },
} satisfies Prisma.CapabilityGrantSelect
type ConOrigen = Prisma.CapabilityGrantGetPayload<{ select: typeof ORIGEN_DE_LA_CONCESION }>
/** ¿Terminó lo que la dio y nada la va a renovar? Una suscripción que sigue abierta todavía puede cobrarse: no cuenta. */
const soloPorLaGracia = ({ paymentPeriod, localContract, contract }: ConOrigen, ahora: Date) => {
  const fin = paymentPeriod?.endsAt ?? localContract?.endsAt
  if (!fin || fin > ahora) return false
  return !contract || !!contract.endedAt || (!!contract.cancelAt && contract.cancelAt <= ahora) || contract.purchase.operations.length > 0
}
/**
 * hz:e5b93316:D6: las concesiones que el negocio tiene SÓLO por los 3 días después de su plan. No cuentan como suyas para comprar: se
 * apagan solas y conservarlas es comprarlas. La ÚNICA regla: la usan la compra, la lista de lo que ya tiene y la cuadrícula. Con el cobro
 * de su plan guardado y todavía sin hacer, ninguna: ese cobro lo renueva con todo lo suyo (primero se quita la tarjeta).
 */
export async function lasQueDaLaGracia<T extends ConOrigen>(
  db: Prisma.TransactionClient,
  venueId: string,
  concesiones: T[],
  ahora: Date,
): Promise<Set<T>> {
  const deLaGracia = concesiones.filter(c => soloPorLaGracia(c, ahora))
  const porCobrarse =
    deLaGracia.length > 0 &&
    (await db.cobroAlVencer.findFirst({ where: { venueId, estado: { in: ['PENDIENTE', 'COBRANDO'] } }, select: { id: true } }))
  return new Set(porCobrarse ? [] : deLaGracia)
}

/** El fin de lo pagado de una compra: el `paidThrough` más nuevo de sus funciones. */
export const pagadoHasta = (contratos: Pick<DeLaCompra, 'paidThrough'>[]) =>
  contratos.reduce<Date | null>((fin, c) => (c.paidThrough && (!fin || c.paidThrough > fin) ? c.paidThrough : fin), null)
/** Las que Stripe todavía renueva. Una promoción que terminó sola deja su contrato abierto: ya no cuenta, se haya cobrado o no la otra. */
export const funcionesVivas = <T extends DeLaCompra>(contratos: T[]) => {
  const hasta = pagadoHasta(contratos)
  if (!hasta) return []
  return contratos.filter(c => !c.endedAt && !c.cancelAt && c.paidThrough?.getTime() === hasta.getTime() && !terminaSuPromocion(c, hasta))
}
/**
 * hz:126035cb:D19: ¿se acabó lo pagado y no vemos el cobro de su renovación? La ÚNICA regla: la usan la vista (`unpaidRenewal`) y la baja.
 * `otras` son las que se cobran en la misma factura: se cancelan juntas. Un plan nuevo (`planId`) tiene sus 3 días y su propia salida.
 */
export function renovacionSinCobrar<T extends DeLaCompra>(contratos: T[], contractId: string, ahora = new Date()) {
  const hasta = pagadoHasta(contratos)
  if (!hasta || hasta > ahora || contratos.some(c => c.planId)) return null
  const vivas = funcionesVivas(contratos)
  return vivas.some(c => c.id === contractId) ? { hasta, otras: vivas.filter(c => c.id !== contractId) } : null
}
/** Lo mismo, como lo leen «Tus contratos» y «Tu plan»: con cuáles se cancela, o null si no hay renovación sin cobrar. */
export function conQuienesSeCancela(contratos: DeLaCompra[], contractId: string) {
  const sinCobrar = renovacionSinCobrar(contratos, contractId)
  return sinCobrar && { cancelsWith: sinCobrar.otras.map(c => ({ id: c.id, name: c.publication.name })) }
}

/** New cart lines as coverage: END lines end at now + promotionCycles months; others never. */
export function lineCoverage(
  lines: Array<{ publicationId: string; featureCodes: string[]; terms: HybridOfferDefinition['terms'] }>,
  now: Date,
): CoverageItem[] {
  return lines.flatMap(line => {
    const endsAt = endOfPromotion(line.terms, now)
    return line.featureCodes.map(featureCode => ({
      featureCode,
      endsAt,
      unit: { kind: 'LINE' as const, publicationId: line.publicationId },
    }))
  })
}

/**
 * Latest start of an accepted purchase's Stripe period, after its acceptance: provisioning may journal the subscription
 * until `paymentExpiresAt` (acceptance + 23 h, `acceptHybridQuote`) and then create it under that journal's key for 23 h
 * more (`recordedStripeWrite`); one more hour covers the calls in flight. An END line runs its cycles from that start.
 */
export const MAX_START_DELAY_MS = 47 * 3600000

/**
 * Spec §4.2 rule 2 for a cart: its END lines start with the Stripe period, anywhere from `now` to MAX_START_DELAY_MS
 * later (lines of one cart share that start). `addUtcMonths` clips month ends (29–31 Jan → 28 Feb), so an end is not
 * monotone in the start across a UTC midnight. Within one UTC day (no DST: always 24 h) every line end moves with the
 * start (slope 1) and a kept end not at all (slope 0), so the gap between a function and its dependency is monotone on
 * each day: the window's two ends plus both sides of each UTC midnight inside it cover every start.
 */
export function assertCartDependencyTerms(retained: CoverageItem[], lines: Parameters<typeof lineCoverage>[0], now: Date): void {
  const latest = new Date(now.getTime() + MAX_START_DELAY_MS)
  const starts = [now, latest]
  for (let midnight = (Math.floor(now.getTime() / DAY_MS) + 1) * DAY_MS; midnight <= latest.getTime(); midnight += DAY_MS)
    starts.push(new Date(midnight - 1), new Date(midnight))
  for (const start of starts) assertDependencyTerms([...retained, ...lineCoverage(lines, start)])
}

/** What the quote already read about the venue, without the subscriptions it replaces. */
export interface RetainedSources {
  inventory: Pick<InventarioDeObligaciones, 'vivas' | 'detalle'>
  replaceSubscriptionIds: readonly string[]
  /** Live (not ended) hybrid contracts of the KEPT subscriptions. */
  contracts: Array<{
    stripeSubscriptionId: string
    featureCodes: string[]
    startsAt: Date
    cancelAt: Date | null
    /** A plan contract also gets what the vigente of its plan brings (rule 6), from the version it was created under. */
    planTier?: string | null
    createdAt?: Date
    publication: { definition: unknown }
  }>
  /** Active, not suspended VenueFeature rows outside the replaced subscriptions (plan rows included). */
  legacy: Array<{
    stripeSubscriptionId: string | null
    endDate: Date | null
    /** A paid plan row's entry version (null = 1). */
    planOfferVersionNumber?: number | null
    feature: { code: string }
  }>
  grants: Array<{ featureCode: string; endsAt: Date; contractId: string | null }>
  /** The offer versions (Task 12): what each plan gives is `elPlanIncluye`, and the vigente's free plan covers on its own. */
  repartos: Repartos
}

/**
 * Retained coverage WITH END DATES (spec §4.2 rules 2-3), built from the reads the quote already does — no second walk.
 * A kept subscription covers its projection until Stripe's scheduled end; a hybrid contract inside it ends earlier at its
 * `cancelAt` (ANY renewal) or when its END promotion runs out; a legacy row never outlives its live subscription.
 */
export function retainedCoverage(sources: RetainedSources): CoverageItem[] {
  const subscriptionEnd = (id: string | null) => {
    const iso = id ? sources.inventory.detalle[id]?.terminaEn : null
    return iso ? new Date(iso) : null
  }
  const contractEnd = (contract: RetainedSources['contracts'][number]) =>
    earliest(contract.cancelAt, endOfPromotion(hybridOfferDefinition.parse(contract.publication.definition).terms, contract.startsAt))
  const retained = (source: string) => ({ kind: 'RETAINED' as const, source })
  const kept = sources.inventory.vivas.filter(source => !sources.replaceSubscriptionIds.includes(source.subscriptionId))
  const r = sources.repartos
  const tierOf = (planTier: string | null | undefined): BaseTier | null => (planTier === 'PRO' || planTier === 'PREMIUM' ? planTier : null)
  return [
    // What the vigente gives every venue (its free plan) is a source on its own, with no end (Codex r4 N2).
    ...codigosDelPlan({ legacy: [], campana: [], pagadas: [] }, r).map(featureCode => ({
      featureCode,
      endsAt: null,
      unit: retained('plan'),
    })),
    // A kept plan contract: what the vigente of its plan brings beyond its frozen composition (rule 6), within the contract's limits.
    ...sources.contracts.flatMap(contract => {
      const tier = tierOf(contract.planTier)
      if (!tier || !contract.createdAt) return []
      const plan = { legacy: [], campana: [tier], pagadas: [{ tier, entrada: versionEn(r, contract.createdAt) }] }
      const endsAt = earliest(subscriptionEnd(contract.stripeSubscriptionId), contractEnd(contract))
      return codigosDelPlan(plan, r).map(featureCode => ({ featureCode, endsAt, unit: retained(contract.stripeSubscriptionId) }))
    }),
    ...kept.flatMap(source => {
      const contracts = sources.contracts.filter(contract => contract.stripeSubscriptionId === source.subscriptionId)
      return [...new Set(source.proyecciones.flatMap(projectionCodes))].map(featureCode => {
        const contract = contracts.find(row => row.featureCodes.includes(featureCode))
        return {
          featureCode,
          endsAt: earliest(subscriptionEnd(source.subscriptionId), contract && contractEnd(contract)),
          unit: retained(source.subscriptionId),
        }
      })
    }),
    ...sources.legacy.flatMap(row => {
      const code = row.feature.code
      const tier: BaseTier = code === 'PLAN_PREMIUM' ? 'PREMIUM' : 'PRO'
      // A plan row gives what `elPlanIncluye` says for it: the vigente of its plan and, if paid, what it keeps from its entry.
      const codes = (PAID_PLAN_TIER_CODES as readonly string[]).includes(code)
        ? codigosDelPlan(
            {
              legacy: [tier],
              campana: [],
              pagadas: row.stripeSubscriptionId ? [{ tier, entrada: row.planOfferVersionNumber ?? 1 }] : [],
            },
            r,
          )
        : [code]
      const endsAt = earliest(row.endDate, subscriptionEnd(row.stripeSubscriptionId))
      return codes.map(featureCode => ({ featureCode, endsAt, unit: retained(row.stripeSubscriptionId ?? 'manual') }))
    }),
    // A contract's own grants are represented by the contract above (its subscription and its limits).
    ...sources.grants.flatMap(grant =>
      grant.contractId ? [] : [{ featureCode: grant.featureCode, endsAt: grant.endsAt, unit: retained('manual') }],
    ),
  ]
}
