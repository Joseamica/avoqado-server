import { Prisma } from '@prisma/client'
import { ConflictError } from '@/errors/AppError'
import prisma from '@/utils/prismaClient'
import { moduleService, MODULE_CODES } from '@/services/modules/module.service'
import { GRANDFATHER_SELECT, resolveGrandfathered, type GrandfatherSource } from './grandfather'
import { grantedCapabilityCodes, hasCapabilityGrant, venuesWithCapabilityGrant } from './capabilityGrants.service'
import { esperarTodas } from '@/services/customer-display/pollWork' // PURO y sin imports: no arrastra nada
import { daAcceso, ventanaDeAccesoWhere, type FilaConVentana } from './ventanaDeAcceso'
import { repartosPublicados } from './repartosDeLaOferta'
import { nombresYVigenteV2 } from '@/services/billing/nombresDeLosPlanes'
import { tierParaAppsViejas, vistaDelPlanV2 } from '@/services/billing/planOfferV2'
import {
  contratosNuevosQueMandan,
  dondeHayContratosNuevos,
  contratosNuevosSabido,
  hayContratosNuevosAlLeer,
  type PlanQueManda,
} from '@/services/planesLibres/planQueManda'
import {
  PAID_PLAN_TIER_CODES,
  FREE_TIER_CODES,
  CODIGOS_DE_PILOTO,
  LEGACY_PLAN_CODES,
  CODIGOS_EDITABLES,
  REPARTOS_V1,
  elPlanConcede,
  elPlanIncluye,
  elPlanTraeAlComprar,
  repartoVigente,
  planMinimoDeCadaEditable,
  ultimaQueLoTrae,
  versionEn,
  type BaseTier,
  type PlanTier,
  type PlanDelNegocio,
  type Repartos,
} from './repartoDePlanes'

// Re-exported so the grandfather resolver is discoverable from the access service everyone
// already imports. Callers OUTSIDE this module should prefer importing from './grandfather'
// directly: it is dependency-free, so a suite that mocks this service can't strip it away.
export { GRANDFATHER_SELECT, resolveGrandfathered } from './grandfather'
export type { GrandfatherSource } from './grandfather'

export {
  PAID_PLAN_TIER_CODES,
  PREMIUM_ONLY_CODES,
  PREMIUM_ONLY_SIN_CATALOGO,
  CODIGOS_DE_PILOTO,
  FREE_TIER_CODES,
  LEGACY_PLAN_CODES,
  elPlanConcede,
} from './repartoDePlanes'
export type { BaseTier } from './repartoDePlanes'

/**
 * De las funciones SUELTAS que el negocio ya paga, cuáles quedan absorbidas al mudarse a `tier`.
 *
 * 🔴 Decisión del founder (21-sep-2026), «como lo hace Claude»: al subir de plan a mitad de ciclo
 * la suelta absorbida se cancela, se acreditan los días no usados y se cobra la diferencia — jamás
 * se cobran las dos. Antes nadie relacionaba ambas suscripciones (son features distintas de la
 * MISMA tabla), así que subir a Premium con inventario contratado seguía cobrando los dos.
 *
 * Es pura para que la COTIZACIÓN y la EJECUCIÓN no puedan contestar distinto: el cliente ve
 * exactamente lo que se le va a cancelar. Lo que NO absorbe se conserva intacto, con su cobro.
 */
export function sueltasAbsorbidasPorElPlan(tier: BaseTier, codigosSueltos: string[], r: Repartos): string[] {
  // El plan al que se sube es el que se vende HOY: lo que trae la vigente (Task 12), leída estricta y sin caché por quien llama.
  return codigosSueltos.filter(code => elPlanTraeAlComprar(tier, code, r))
}

/**
 * ¿Cambiar de `origen` a `destino` convertiría un PLAN en una función suelta, o al revés?
 *
 * 🔴 Codex, 21-sep (P1, reproducido): la ruta de cambiar suscripción aceptaba `PLAN_PRO →
 * LOYALTY_PROGRAM` y `LOYALTY_PROGRAM → PLAN_PREMIUM` y los mandaba a Stripe — un plan se
 * contrataba o se deshacía saltándose el checkout de planes. Plan↔plan y suelta↔suelta sí valen.
 */
export function cruzaPlanYSuelta(origen: string, destino: string): boolean {
  const esPlan = (code: string) => (PAID_PLAN_TIER_CODES as readonly string[]).includes(code)
  return esPlan(origen) !== esPlan(destino)
}

/**
 * ¿La fila da acceso hoy? Es la regla única de `ventanaDeAcceso.ts` (D4 + D6): activa, sin suspender, y vigente por su
 * vencimiento o por su gracia de cobranza. Se conserva el nombre porque media plataforma la importa de aquí.
 */
export function isActiveWindow(vf: FilaConVentana, now: Date = new Date()): boolean {
  return daAcceso(vf, now)
}

/** La misma regla como `where` de Prisma (consultas por lote). */
export const activeWindowWhere = ventanaDeAccesoWhere

/**
 * The venue's currently-entitled base tier, or null if none is active.
 * PREMIUM wins over PRO when both happen to be active. "Active" = active, not
 * suspended, trial (endDate) null or in the future — the same predicate used by
 * {@link venueHasActiveBasePlan}.
 */
async function getContractBaseTier(venueId: string, db: Prisma.TransactionClient | typeof prisma = prisma): Promise<BaseTier | null> {
  const now = new Date()
  const grant = await db.capabilityGrant.findFirst({
    where: {
      venueId,
      revokedAt: null,
      startsAt: { lte: now },
      endsAt: { gt: now },
      contract: { venueId, endedAt: null, planTier: { in: ['PRO', 'PREMIUM'] } },
    },
    orderBy: [{ contract: { planTier: 'asc' } }, { id: 'asc' }],
    select: { contract: { select: { planTier: true } } },
  })
  const tier = grant?.contract?.planTier
  return tier === 'PRO' || tier === 'PREMIUM' ? tier : null
}

/** `db`: la conexión de quien llama (dentro de una transacción ve lo que ella ya escribió); por default, la global. */
export async function getVenueBaseTier(
  venueId: string,
  options: { legacyOnly?: boolean; db?: Prisma.TransactionClient | typeof prisma } = {},
): Promise<BaseTier | null> {
  const db = options.db ?? prisma
  // Las filas PLAN_* salen de la misma lectura que los portones (planDelNegocio): una sola lectura del plan legacy.
  const legacy = tierMasAlto((await filasDePlanEnVentana(venueId, new Date(), db)).map(f => f.tier))
  if (legacy === 'PREMIUM' || options.legacyOnly) return legacy // top tier short-circuits
  const commercial = await getContractBaseTier(venueId, db)
  return commercial === 'PREMIUM' ? 'PREMIUM' : legacy === 'PRO' || commercial === 'PRO' ? 'PRO' : null
}

const PLANES = ['PRO', 'PREMIUM'] as const

/**
 * Contrato híbrido de plan con concesión vigente: la condición de {@link getContractBaseTier} (concesión sin revocar y en
 * periodo, contrato sin terminar, de Pro o Premium), dicha desde el contrato. Nunca la mera existencia del contrato: con la
 * factura pendiente no hay concesión y no cuenta (Codex r2 N1). Es la misma porque un trigger obliga a que la concesión sea del
 * mismo negocio que su contrato (migración `20260927170000_hybrid_paid_period_origins`).
 */
const contratoDePlanConConcesion = (now: Date) => ({
  endedAt: null,
  planTier: { in: [...PLANES] },
  grants: { some: { revokedAt: null, startsAt: { lte: now }, endsAt: { gt: now } } },
})

/** Las filas PLAN_* del negocio en ventana de acceso (a lo más dos: el único `venueId + featureId`). */
async function filasDePlanEnVentana(venueId: string, now: Date, db: Prisma.TransactionClient | typeof prisma = prisma) {
  const rows = await db.venueFeature.findMany({
    where: { venueId, feature: { code: { in: [...PAID_PLAN_TIER_CODES] } } },
    select: {
      active: true,
      suspendedAt: true,
      endDate: true,
      gracePeriodEndsAt: true,
      stripeSubscriptionId: true,
      planOfferVersionNumber: true,
      feature: { select: { code: true } },
    },
  })
  return rows.flatMap(r => {
    const tier: BaseTier | null = r.feature.code === 'PLAN_PREMIUM' ? 'PREMIUM' : r.feature.code === 'PLAN_PRO' ? 'PRO' : null
    return tier && isActiveWindow(r, now) ? [{ tier, pagada: !!r.stripeSubscriptionId, entrada: r.planOfferVersionNumber ?? 1 }] : []
  })
}

/**
 * El plan del negocio para {@link elPlanIncluye}, la única regla del plan en los portones de una sucursal, con las versiones
 * PUBLICADAS (`repartosPublicados`, nunca `estricto`: una versión dañada no tumba el acceso). Regla del founder: conservan los
 * que pagan; Gratis, cortesías, pruebas sin Stripe y demos siguen la vigente.
 *   - `legacy`: TODAS las filas PLAN_* en ventana de acceso (sumarlas contesta lo mismo que el tier más alto: PREMIUM ⊇ PRO).
 *   - `campana`: los planes de los contratos híbridos con concesión vigente ({@link contratoDePlanConConcesion}).
 *   - `pagadas`: las filas en ventana con suscripción de Stripe (entrada = `planOfferVersionNumber ?? 1`) y los contratos de
 *     `campana` (entrada = la versión que regía al crearse: regla 6, Codex r7 #7). De los contratos basta el más viejo de cada
 *     plan: entrar antes nunca conserva menos (`ultimaQueLoTrae ≥ entrada` y `versionEn` no baja con la fecha).
 * Las tres lecturas terminan antes de propagar un error (como las ramas de {@link getVenuePlanInfo}).
 */
export async function planDelNegocio(
  venueId: string,
  /** `paraComprar`: un camino de compra (Task 12) lee la vigente estricta y sin caché; dañada, 503 `PLAN_NOT_CONFIGURED`. */
  o: { paraComprar?: boolean } = {},
): Promise<{ plan: PlanDelNegocio; repartos: Repartos }> {
  const now = new Date()
  const [filas, contratos, repartos] = await esperarTodas([
    filasDePlanEnVentana(venueId, now),
    prisma.hybridContract.groupBy({
      by: ['planTier'],
      where: { venueId, ...contratoDePlanConConcesion(now) },
      _min: { createdAt: true },
    }),
    o.paraComprar ? repartosPublicados({ sinCache: true, estricto: true }) : repartosPublicados(),
  ] as const)
  const deCampana = contratos.flatMap(c =>
    (c.planTier === 'PRO' || c.planTier === 'PREMIUM') && c._min.createdAt
      ? [{ tier: c.planTier as BaseTier, creado: c._min.createdAt }]
      : [],
  )
  return {
    plan: {
      legacy: filas.map(f => f.tier),
      campana: deCampana.map(c => c.tier),
      pagadas: [
        ...filas.filter(f => f.pagada).map(f => ({ tier: f.tier, entrada: f.entrada })),
        ...deCampana.map(c => ({ tier: c.tier, entrada: versionEn(repartos, c.creado) })),
      ],
    },
    repartos,
  }
}

/** Sólo un código editable depende de las versiones; lo demás no las lee (una lectura de más es un 500 de más, Codex b1 #2). */
const repartosPara = (code: string): Promise<Repartos> =>
  CODIGOS_EDITABLES.includes(code) ? repartosPublicados() : Promise.resolve(REPARTOS_V1)

/**
 * {@link elPlanIncluye} dicha como consultas, para los portones de lote y de organización (no tienen UN negocio que leer):
 *   - `todos`: el plan Gratis vigente lo trae; cualquier negocio lo tiene, aun sin plan.
 *   - `filas`: una fila `PLAN_T` en ventana lo concede: cualquiera si la vigente de T lo trae; si no, sólo la PAGADA (con
 *     Stripe) que entró en una versión ≤ M, la última que lo trajo en T (`planOfferVersionNumber` null = 1).
 *   - `contratos`: un contrato híbrido de plan con concesión vigente lo concede: cualquiera de T si la vigente lo trae; si no,
 *     sólo el creado antes de la primera publicación después de M (`versionEn(creado) ≤ M`).
 * 🔴 La fila pagada trae su propio `OR` y la ventana de acceso el suyo: los portones las juntan en `AND: [ventana, { OR: filas }]`,
 * NUNCA esparcidas en un mismo objeto (uno pisa al otro y concede de más; medido en Task 4).
 * No editable: la regla fija de siempre ({@link elPlanConcede}); un contrato no lo concede. Con la v1 contesta lo de hoy.
 */
export function condicionesDelPlan(
  code: string,
  r: Repartos,
): { todos: boolean; filas: Prisma.VenueFeatureWhereInput[]; contratos: Prisma.HybridContractWhereInput[] } {
  const fila = (t: BaseTier) => ({ feature: { code: `PLAN_${t}` as const } })
  // Como elPlanIncluye: un plan no concede otro plan ni un piloto (los pilotos los concede sólo el superadmin).
  if ((PAID_PLAN_TIER_CODES as readonly string[]).includes(code) || (CODIGOS_DE_PILOTO as readonly string[]).includes(code)) {
    return { todos: false, filas: [], contratos: [] }
  }
  if (!CODIGOS_EDITABLES.includes(code)) {
    return {
      todos: (FREE_TIER_CODES as readonly string[]).includes(code),
      filas: PLANES.filter(t => elPlanConcede(t, code)).map(fila),
      contratos: [],
    }
  }
  const v = repartoVigente(r)
  const filas: Prisma.VenueFeatureWhereInput[] = []
  const contratos: Prisma.HybridContractWhereInput[] = []
  for (const t of PLANES) {
    if (v[t].includes(code)) {
      filas.push(fila(t))
      contratos.push({ planTier: t })
      continue
    }
    const m = ultimaQueLoTrae(r, t, code)
    if (m === 0) continue
    filas.push({
      ...fila(t),
      stripeSubscriptionId: { not: null },
      OR: [{ planOfferVersionNumber: null }, { planOfferVersionNumber: { lte: m } }],
    })
    // versionEn(creado) ≤ m ⟺ el contrato es anterior a la primera versión > m que se publicó.
    const corte = r.versiones.reduce<Date | null>(
      (min, x) => (x.numero > m && x.publicadaEn && (!min || x.publicadaEn < min) ? x.publicadaEn : min),
      null,
    )
    contratos.push(corte ? { planTier: t, createdAt: { lt: corte } } : { planTier: t })
  }
  return { todos: v.FREE.includes(code), filas, contratos }
}

/** El tier de las etiquetas (`tier`, errores) a partir de las filas: PREMIUM gana a PRO, como {@link getVenueBaseTier}. */
export function tierMasAlto(legacy: readonly BaseTier[]): BaseTier | null {
  return legacy.includes('PREMIUM') ? 'PREMIUM' : legacy.includes('PRO') ? 'PRO' : null
}

/**
 * True when the venue currently has ANY entitled paid base plan (PLAN_PRO or
 * PLAN_PREMIUM): an active, non-suspended VenueFeature whose trial (endDate) is
 * null or in the future. This is the binary "paid or trialing" gate. It does NOT
 * distinguish Pro from Premium — for feature-level gating use {@link venueHasFeatureAccess}
 * / {@link getVenueBaseTier}. Callers that only want "has a paid plan at all"
 * (the paid/locked binary) are unaffected by the Pro↔Premium split.
 */
export async function venueHasActiveBasePlan(venueId: string): Promise<boolean> {
  const vf = await prisma.venueFeature.findFirst({
    where: { venueId, feature: { code: { in: [...PAID_PLAN_TIER_CODES] } } },
    select: { active: true, suspendedAt: true, endDate: true, gracePeriodEndsAt: true },
  })
  if (vf && isActiveWindow(vf)) return true
  return (await getContractBaseTier(venueId)) !== null
}

/**
 * Whether the venue is GRANDFATHERED — i.e. exempt from the tier monetization and operating
 * as it did before tiers. True when the venue's OWN {@link Venue.seatCapExempt} is set, or when
 * its {@link Organization.seatCapExempt} is (see {@link resolveGrandfathered}). A grandfathered
 * venue is exempt from BOTH the Free seat cap AND every feature paywall. Returns false when the
 * venue doesn't exist.
 */
export async function venueIsGrandfathered(venueId: string): Promise<boolean> {
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { ...GRANDFATHER_SELECT } })
  return resolveGrandfathered(venue)
}

/**
 * Demo venue statuses (VenueStatus): venues that exist to SHOWCASE the product — the public
 * live demo and private onboarding trials. Demo venues must demonstrate every feature, so
 * they are exempt from plan-tier paywalls (a demo that 403s on Reservations sells nothing).
 */
export const DEMO_VENUE_STATUSES = ['LIVE_DEMO', 'TRIAL'] as const

/**
 * Whether the venue is EXEMPT from plan-tier gating entirely. True when the venue is either:
 *   - GRANDFATHERED (own {@link Venue.seatCapExempt} OR its {@link Organization.seatCapExempt}
 *     — see {@link venueIsGrandfathered} / {@link resolveGrandfathered}), or
 *   - a DEMO venue ({@link Venue.status} in {@link DEMO_VENUE_STATUSES}: LIVE_DEMO / TRIAL),
 *     which must showcase every feature.
 * Single venue lookup (grandfather flags + status). Returns false when the venue doesn't exist.
 * This is the short-circuit used by the feature-access middleware and {@link venueHasFeatureAccess}.
 */
export async function venueIsExemptFromPlanGating(venueId: string): Promise<boolean> {
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { ...GRANDFATHER_SELECT, status: true } })
  if (!venue) return false
  if (resolveGrandfathered(venue)) return true
  return (DEMO_VENUE_STATUSES as readonly string[]).includes(venue.status as string)
}

/**
 * Plan tier as exposed to POS/mobile clients (the optional `plan.tier` field on the mobile
 * venue-settings payload). Maps {@link BaseTier} | null → client string: no active base plan
 * → 'FREE'. 'ENTERPRISE' is reserved — no enterprise base-plan Feature code exists today, so
 * it is never emitted yet; clients must still accept it (forward compatibility).
 */
export type ClientPlanTier = 'FREE' | 'PRO' | 'PREMIUM' | 'ENTERPRISE'

/** Plan info for client payloads — see {@link getVenuePlanInfo}. */
export interface VenuePlanInfo {
  tier: ClientPlanTier
  grandfathered: boolean
  exempt: boolean
  grantedFeatureCodes?: string[]
  accessSchemaVersion?: 1
  accessObservedAt?: string
  commercialPlanTier?: 'PRO' | 'PREMIUM' | null
  /** Plan más bajo que trae cada función editable en la vigente; 'NONE' = ningún plan (la app no cae a su mapa fijo). */
  planFeatureTiers?: Record<string, PlanTier | 'NONE'>
  /** Nombre de cada plan en la vigente. */
  planNames?: Record<PlanTier, string>
  /** A7, sólo con una v2 vigente (`vistaDelPlanV2`): el plan del negocio, su nombre, la escalera y el plan de cada función. */
  planId?: string
  planName?: string
  planFeaturePlans?: Record<string, string>
  planLadder?: { id: string; nombre: string; rango: number }[]
}

/**
 * The venue's plan info as exposed to POS/mobile clients so they can gate UI by plan.
 * Combines bounded legacy and commercial access observations. Billing ownership stays visible
 * independently of funded access so a suspended plan is managed through its original contract:
 *   - `tier`: 'PREMIUM' / 'PRO' from the active base plan, 'FREE' when none.
 *   - `grandfathered`: {@link venueIsGrandfathered} semantics (Venue.seatCapExempt === true).
 *   - `exempt`: {@link venueIsExemptFromPlanGating} semantics (grandfathered OR demo status
 *     LIVE_DEMO / TRIAL) — what clients should actually use to skip ALL plan gating.
 * Nonexistent venue → { tier: 'FREE', grandfathered: false, exempt: false } (same false
 * defaults as the individual helpers).
 */
/**
 * Los CÓDIGOS de las funciones sueltas vigentes de un negocio — sin precios ni ids de Stripe.
 *
 * 🔴 Existe para que un empleado sin permiso de facturación no vea «contrátala» sobre algo que el
 * negocio YA pagó (Codex, 21-sep, #10): sus compras sólo viajaban en `/features`, que exige
 * `billing:subscriptions:read`, y el candado del dashboard caía al tier FREE. `/plan-tier` —que
 * leen todos los roles— los lleva ahora. Sólo el código: lo que paga el negocio sigue privado.
 */
export async function getVenueGrantedFeatureCodes(venueId: string): Promise<string[]> {
  const filas = await prisma.venueFeature.findMany({
    where: { venueId, ...activeWindowWhere(new Date()), feature: { code: { notIn: [...PAID_PLAN_TIER_CODES] } } },
    select: { feature: { select: { code: true } } },
    orderBy: { id: 'asc' },
    take: 201,
  })
  if (filas.length > 200) throw new ConflictError('No pudimos revisar todos los accesos del negocio.', 'HYBRID_ACCESS_UNVERIFIED')
  const commercial = await grantedCapabilityCodes(venueId)
  return [...new Set([...filas.map(f => f.feature.code), ...commercial])].sort()
}

/**
 * `esperarTodasLasRamas` (sólo el snapshot del poll de la pantalla del cliente): las 6 ramas terminan antes de propagar un
 * error, para que el lugar del poll no se suelte con consultas vivas (F0-B, Codex r2 #2). Sin la opción —el `/settings` del POS,
 * la TPV, el dashboard y el MCP—, el `Promise.all` de siempre: misma latencia y el mismo primer rechazo (Codex r3 N2).
 */
type VenueConContratos = { contratosLocales?: unknown[]; hybridContracts?: unknown[] }

/** Exento del plan: grandfathered (el negocio o su organización) o demo. */
const exentoDelPlan = (venue: (GrandfatherSource & { status: unknown }) | null) =>
  resolveGrandfathered(venue) || (venue != null && (DEMO_VENUE_STATUSES as readonly string[]).includes(venue.status as string))

export async function getVenuePlanInfo(venueId: string, o: { esperarTodasLasRamas?: boolean } = {}): Promise<VenuePlanInfo> {
  const accessObservedAt = new Date().toISOString()
  // Planes libres (B4, Codex b1b r14 #3): la MISMA lectura del negocio dice si está exento y si tiene un contrato nuevo que podría
  // mandar. Sin contratos nuevos (con el interruptor apagado no hay ninguno) no hay otra consulta; un exento nunca la espera.
  const ahora = new Date()
  const dondeHay = dondeHayContratosNuevos(ahora)
  // Con ningún contrato nuevo en toda la base (el interruptor apagado), ni los subselects: la lectura de develop. Si todavía no se sabe
  // (la carga del arranque falló), se pregunta JUNTO con las demás lecturas (Codex b1b r17 #2) y, sólo si hay, se pide el ganador.
  const sabido = contratosNuevosSabido()
  const leerNuevos = sabido === true
  const existenAlLeer = sabido === null ? hayContratosNuevosAlLeer() : Promise.resolve(sabido)
  const ramas = [
    getContractBaseTier(venueId),
    prisma.venue.findUnique({
      where: { id: venueId },
      select: {
        ...GRANDFATHER_SELECT,
        status: true,
        ...(leerNuevos
          ? {
              contratosLocales: { where: dondeHay.contratosLocales, select: { id: true }, take: 1 },
              hybridContracts: { where: dondeHay.hybridContracts, select: { id: true }, take: 1 },
            }
          : {}),
      },
    }),
    getVenueGrantedFeatureCodes(venueId),
    planDelNegocio(venueId),
    prisma.hybridContract.findFirst({
      where: {
        venueId,
        endedAt: null,
        planTier: { in: ['PRO', 'PREMIUM'] },
        // A cancellation that already took effect ends the plan even before anything marks the contract ended.
        OR: [{ cancelAt: null }, { cancelAt: { gt: new Date() } }],
      },
      select: { planTier: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    }),
    // Una sola lectura de la oferta para los nombres y la v2 (Codex r4 #1): con la v1, las mismas lecturas que antes.
    nombresYVigenteV2(),
    existenAlLeer,
  ] as const
  const [commercialTier, venue, individualCodes, { plan, repartos }, billingPlan, { nombres: planNames, v2 }, existen] =
    await (o.esperarTodasLasRamas ? esperarTodas(ramas) : Promise.all(ramas))
  const legacyTier = tierMasAlto(plan.legacy)
  const grandfathered = resolveGrandfathered(venue)
  const exempt = exentoDelPlan(venue)
  const conContratosNuevos =
    !exempt &&
    (leerNuevos
      ? Boolean(
          (venue as VenueConContratos | null)?.contratosLocales?.length || (venue as VenueConContratos | null)?.hybridContracts?.length,
        )
      : sabido === null && existen)
  const contratosNuevos = conContratosNuevos ? await contratosNuevosQueMandan([venueId], ahora) : new Map<string, PlanQueManda>()
  const grantedFeatureCodes = [
    ...new Set([
      ...individualCodes,
      ...[...LEGACY_PLAN_CODES, ...CODIGOS_EDITABLES, ...FREE_TIER_CODES].filter(code => elPlanIncluye(plan, code, repartos)),
    ]),
  ].sort()
  // Planes libres (B4): fuera de las exenciones de hoy, si manda un contrato nuevo (local o híbrido v2), el `tier` de las apps viejas
  // sale de SUS funciones (r4 #1: nunca el máximo con el de hoy) y el plan es el suyo. Con lo clásico o nada, igual que hoy.
  const nuevo = exempt ? undefined : contratosNuevos.get(venueId)
  const tierDeHoy = legacyTier === 'PREMIUM' || commercialTier === 'PREMIUM' ? 'PREMIUM' : (legacyTier ?? commercialTier ?? 'FREE')
  const tier = nuevo?.featureCodes ? tierParaAppsViejas(nuevo.featureCodes) : tierDeHoy
  const commercialPlanTier = billingPlan?.planTier === 'PRO' || billingPlan?.planTier === 'PREMIUM' ? billingPlan.planTier : null
  const vigente = repartoVigente(repartos)
  const planFeatureTiers = planMinimoDeCadaEditable(vigente)
  return {
    tier,
    grandfathered,
    exempt,
    grantedFeatureCodes,
    accessSchemaVersion: 1,
    accessObservedAt,
    commercialPlanTier,
    planFeatureTiers,
    planNames,
    // A7: sólo con una v2 vigente; el plan del negocio es su tier clásico. B4: con un contrato nuevo, su plan y el nombre de SU versión.
    ...(v2 ? vistaDelPlanV2(v2.definition, nuevo ? nuevo.planId : tier, CODIGOS_EDITABLES) : {}),
    ...(nuevo ? { planId: nuevo.planId, planName: nuevo.planName } : {}),
  }
}

/**
 * Whether a venue may use a specific feature — tier-aware mirror of the access gate so callers
 * OUTSIDE the HTTP middleware (e.g. the customer MCP) enforce the same paid-plan gating and
 * never bypass it. Resolution order:
 *   0. EXEMPT venue (GRANDFATHERED {@link Venue.seatCapExempt} === true, OR demo-status
 *      LIVE_DEMO / TRIAL — see {@link venueIsExemptFromPlanGating}) → true for ANY feature code
 *      (operates as before tiers / showcases everything; the same short-circuit point where
 *      superadmin is allowed in the middleware). Checked BEFORE the tier logic so legacy and
 *      demo venues never hit a paywall.
 *   1. Own active VenueFeature for `featureCode` (active, !suspended, trial null/future) → true (grandfather; explicit grant ALWAYS wins, regardless of tier).
 *   2. Tier codes themselves are not self-granting here → false.
 *   3. PLAN_PREMIUM → true for any non-tier feature.
 *   4. PLAN_PRO → true for any non-tier feature EXCEPT a {@link PREMIUM_ONLY_CODES} differentiator.
 *   5. No active base plan → false.
 */
export async function venueHasFeatureAccess(venueId: string, featureCode: string): Promise<boolean> {
  // 0. Exempt venue (grandfathered OR demo-status) → full feature access, no paywall.
  if (await venueIsExemptFromPlanGating(venueId)) return true

  const vf = await prisma.venueFeature.findFirst({
    where: { venueId, feature: { code: featureCode } },
    select: { active: true, endDate: true, suspendedAt: true, gracePeriodEndsAt: true },
  })
  // 1. Grandfather: the venue's own active grant for this code always wins.
  if (vf && isActiveWindow(vf)) return true
  if (await hasCapabilityGrant(venueId, featureCode)) return true

  // 2. Tier codes are not self-granting via the blanket logic.
  if ((PAID_PLAN_TIER_CODES as readonly string[]).includes(featureCode)) return false

  // 2.5. Lo gratis fijo (no editable) es de todos: se contesta ANTES de leer el plan, como siempre. Sin esto CHATBOT hacía
  //      una consulta de más y, si fallaba, el portero devolvía 500 donde antes dejaba pasar (Codex b1 #2).
  if ((FREE_TIER_CODES as readonly string[]).includes(featureCode)) return true

  // 3-5. The plan's own grant (and what the vigente reparto makes free): one rule, elPlanIncluye.
  const { plan, repartos } = await planDelNegocio(venueId)
  return elPlanIncluye(plan, featureCode, repartos)
}

/** Whether any branch can use the capability. One scoped EXISTS-style lookup,
 * including the same legacy/hybrid/exemption rules as venueHasFeatureAccess.
 * Organization configuration never depends on an arbitrary first venue.
 */
export async function organizationHasFeatureAccess(organizationId: string, featureCode: string): Promise<boolean> {
  const now = new Date()
  const { todos, filas, contratos } = condicionesDelPlan(featureCode, await repartosPara(featureCode))
  const venue = await prisma.venue.findFirst({
    where: {
      organizationId,
      ...(todos
        ? {}
        : {
            OR: [
              { seatCapExempt: true },
              { organization: { seatCapExempt: true } },
              { status: { in: [...DEMO_VENUE_STATUSES] } },
              // La propia o una fila de plan que la concede, siempre en ventana (en AND: ver condicionesDelPlan).
              { features: { some: { AND: [activeWindowWhere(now), { OR: [{ feature: { code: featureCode } }, ...filas] }] } } },
              { capabilityGrants: { some: { featureCode, revokedAt: null, startsAt: { lte: now }, endsAt: { gt: now } } } },
              ...(contratos.length ? [{ hybridContracts: { some: { AND: [contratoDePlanConConcesion(now), { OR: contratos }] } } }] : []),
            ],
          }),
    },
    select: { id: true },
  })
  return venue !== null
}

/**
 * Batch version of {@link venueHasFeatureAccess}: of the given venues, which ones may use
 * `featureCode`. Same tier-aware semantics, in a small constant number of queries (regardless of N):
 *   - venues with their OWN active VenueFeature for the code → entitled (grandfather).
 *   - the plan rule from {@link condicionesDelPlan} (the same as one branch's {@link elPlanIncluye}): with the v1, active
 *     PLAN_PREMIUM entitles any non-tier code and PLAN_PRO all but the PREMIUM_ONLY_CODES differentiators.
 *   - tier codes themselves are not blanket-granted (only an own grant entitles them).
 * Use to scope a multi-venue read to only the entitled venues.
 */
export async function venuesWithFeatureAccess(
  venueIds: string[],
  featureCode: string,
  /** `repartos` (Task 13): contesta con estas versiones en vez de las publicadas (la vista previa simula la nueva como vigente). */
  o: { repartos?: Repartos } = {},
): Promise<Set<string>> {
  if (venueIds.length === 0) return new Set()
  const now = new Date()
  const activeWindow = activeWindowWhere(now)

  // 0. EXEMPT venues (GRANDFATHERED Venue.seatCapExempt OR demo status LIVE_DEMO/TRIAL) → entitled
  //    for ANY feature code, exactly like the single-venue venueHasFeatureAccess short-circuit
  //    (venueIsExemptFromPlanGating). WITHOUT this, the batch gate wrongly blocks grandfathered
  //    venues — they carry no PLAN_PRO/PLAN_PREMIUM row, so they fell through to "not entitled"
  //    (the prod incident where a grandfathered PlayTelecom venue was told sales_comparison
  //    "requiere plan PRO" via the MCP). Checked FIRST so legacy/demo venues never hit a paywall.
  const venuesForExemption = await prisma.venue.findMany({
    where: { id: { in: venueIds } },
    select: { id: true, ...GRANDFATHER_SELECT, status: true },
  })
  const entitled = new Set(
    venuesForExemption
      .filter(v => resolveGrandfathered(v) || (DEMO_VENUE_STATUSES as readonly string[]).includes(v.status as string))
      .map(v => v.id),
  )

  // 1. Own active grant for the code (always entitles — grandfather à-la-carte).
  const withFeature = await prisma.venueFeature.findMany({
    where: { venueId: { in: venueIds }, feature: { code: featureCode }, ...activeWindow },
    select: { venueId: true },
  })
  for (const v of withFeature) entitled.add(v.venueId)
  for (const id of await venuesWithCapabilityGrant(venueIds, featureCode)) entitled.add(id)

  // Tier codes are not blanket-granted: only an own grant (or exemption above) entitles them.
  if ((PAID_PLAN_TIER_CODES as readonly string[]).includes(featureCode)) return entitled

  // 2-3. The plan rule (the same as one branch): what the Free plan brings entitles every venue, even with no plan; otherwise
  //      the PLAN_T rows in window and the plan contracts that grant the code, in ONE read: two reads leave a gap where a plan
  //      change (Premium → Pro, or a row → a contract) is seen by neither and drops a venue both cover (Codex b1 #1).
  const { todos, filas, contratos } = condicionesDelPlan(featureCode, o.repartos ?? (await repartosPara(featureCode)))
  if (todos) return new Set(venueIds)
  if (filas.length === 0) return entitled // contratos ⊆ filas por tier: sin filas tampoco hay contratos
  const withPlan = await prisma.venue.findMany({
    where: {
      id: { in: venueIds },
      OR: [
        { features: { some: { AND: [activeWindow, { OR: filas }] } } },
        ...(contratos.length ? [{ hybridContracts: { some: { AND: [contratoDePlanConConcesion(now), { OR: contratos }] } } }] : []),
      ],
    },
    select: { id: true },
  })
  for (const v of withPlan) entitled.add(v.id)

  return entitled
}

/**
 * COMMISSIONS is DUAL-GRANTED — the one differentiator that lives in BOTH gating systems:
 *   - Module grant: `VenueModule`/`OrganizationModule` 'COMMISSIONS' (legacy + white-label
 *     orgs, e.g. PlayTelecom stores get it org-wide) — resolved via
 *     {@link moduleService.isModuleEnabled} (includes the org-level fallback).
 *   - Tier grant: PREMIUM-only differentiator via {@link venueHasFeatureAccess}
 *     (grandfathered/demo → own VenueFeature grant → PLAN_PREMIUM blanket).
 * Access = module enabled OR tier access. The dashboard commission routes AND the customer-MCP
 * commission tools must BOTH resolve through these helpers so the two planes never disagree
 * (see `.claude/rules/feature-gating.md` — crossing Module/Feature resolvers fails silently).
 */
export async function venueHasCommissionsAccess(venueId: string): Promise<boolean> {
  if (await moduleService.isModuleEnabled(venueId, MODULE_CODES.COMMISSIONS)) return true
  return venueHasFeatureAccess(venueId, 'COMMISSIONS')
}

/**
 * Batch version of {@link venueHasCommissionsAccess}: of the given venues, which ones may use
 * commissions (module grant OR tier access). Tier side is the batch resolver; the module side only
 * checks the venues the tier didn't already entitle, in bulk (`venuesWithModule`: the same precedence
 * as `isModuleEnabled`, a constant number of queries instead of one per venue). `repartos`: as in
 * {@link venuesWithFeatureAccess}.
 */
export async function venuesWithCommissionsAccess(venueIds: string[], o: { repartos?: Repartos } = {}): Promise<Set<string>> {
  if (venueIds.length === 0) return new Set()
  const entitled = await venuesWithFeatureAccess(venueIds, 'COMMISSIONS', o)
  const rest = venueIds.filter(id => !entitled.has(id))
  for (const id of await moduleService.venuesWithModule(rest, MODULE_CODES.COMMISSIONS)) entitled.add(id)
  return entitled
}

/** «Tener hoy el plan `t`» (regla 2): una fila `PLAN_t` en ventana de acceso o un contrato híbrido de `t` con concesión vigente. */
const tieneElPlan = (t: BaseTier, now: Date): Prisma.VenueWhereInput => ({
  OR: [
    { features: { some: { AND: [activeWindowWhere(now), { feature: { code: `PLAN_${t}` } }] } } },
    { hybridContracts: { some: { ...contratoDePlanConConcesion(now), planTier: t } } },
  ],
})

/**
 * Los negocios cuyo plan MÁS ALTO hoy es `plan` (Gratis: ni Pro ni Premium), con las mismas vías que {@link planDelNegocio}: cada
 * negocio cae en uno solo. La vista previa de la oferta (Task 13) cuenta así a cada negocio una vez por función.
 */
export function planMasAltoWhere(plan: PlanTier, now: Date): Prisma.VenueWhereInput {
  if (plan === 'PREMIUM') return tieneElPlan('PREMIUM', now)
  const sinPremium = { NOT: tieneElPlan('PREMIUM', now) }
  return plan === 'PRO' ? { AND: [tieneElPlan('PRO', now), sinPremium] } : { AND: [{ NOT: tieneElPlan('PRO', now) }, sinPremium] }
}

/** IVA rate baked into the inclusive Stripe price. base = gross / (1 + IVA_RATE). */
export const IVA_RATE = 0.16

export type PlanStateValue = 'none' | 'trial' | 'active' | 'canceling' | 'past_due' | 'suspended' | 'canceled'

/** The minimal VenueFeature fields derivePlanState needs. */
export interface DerivePlanFeatureInput {
  active: boolean
  endDate: Date | null
  suspendedAt: Date | null
  gracePeriodEndsAt: Date | null
  /** ¿Ligada a Stripe? Sólo decide CÓMO se dice «sin acceso»: `suspended` (hay cobranza) o `canceled` (cortesía local). */
  stripeSubscriptionId?: string | null
}

/** The minimal Stripe subscription fields derivePlanState needs. */
export interface DerivePlanStripeInput {
  status: string
  cancelAtPeriodEnd: boolean
}

/**
 * Pure, side-effect-free derivation of the venue's base-plan lifecycle state.
 * Shared by the client plan endpoint (this plan) and the superadmin overview (Plan 2).
 * Order of checks is significant — see plan doc "derivePlanState logic".
 *
 * @param vf   PLAN_PRO VenueFeature row, or null if the venue never had it.
 * @param sub  Stripe subscription summary, or null (DB-only/comped trial, or no Stripe sub).
 */
export function derivePlanState(
  vf: DerivePlanFeatureInput | null,
  sub: DerivePlanStripeInput | null,
): { state: PlanStateValue; hasPlan: boolean } {
  if (!vf) return { state: 'none', hasPlan: false }

  const now = new Date()
  let state: PlanStateValue

  if (vf.suspendedAt) {
    state = 'suspended'
  } else if (!vf.active) {
    state = 'canceled'
  } else if (!daAcceso(vf, now)) {
    // 🔴 D4 + D6: la MISMA regla que el portero. Sin acceso por fecha nunca se dice `active`/`past_due`/`trial` (el
    // DASHBOARD lee `past_due` como «con acceso»): con cobranza de por medio es `suspended`; una cortesía local, `canceled`.
    state = vf.gracePeriodEndsAt || vf.stripeSubscriptionId || sub ? 'suspended' : 'canceled'
  } else if ((vf.gracePeriodEndsAt && now <= vf.gracePeriodEndsAt) || sub?.status === 'past_due') {
    state = 'past_due'
  } else if (vf.endDate && vf.endDate >= now) {
    state = 'trial'
  } else if (sub?.cancelAtPeriodEnd === true) {
    state = 'canceling'
  } else {
    state = 'active'
  }

  return { state, hasPlan: true }
}
