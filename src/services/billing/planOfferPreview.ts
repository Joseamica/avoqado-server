/**
 * Planes editables (B1, Task 6): lo que se LEE de la oferta de los planes, sin escribir nada: su estado (`estadoDeLaOferta`) y la
 * vista previa de una publicación (`vistaPreviaDeLaOferta`), con las revisiones que comparte con el publicador (validar la
 * entrada, qué cambia, las campañas y las promociones que la frenan).
 *
 * 🔴 Dependencia en un solo sentido: `planOfferPublisher.ts` importa de aquí; este módulo nunca importa al publicador.
 * Dinero: centavos enteros CON IVA (excepción declarada de `critical-warnings.md`); las listas híbridas, en pesos.
 */
import type { Prisma } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import logger from '../../config/logger'
import AppError, { BadRequestError, ConflictError } from '../../errors/AppError'
import { promotionsBrokenByList, type RuleViolation } from '../launchCampaigns/hybridPriceRule'
import { diferenciaDeLaListaDelPlan, type DatosDeLaListaDelPlan } from '../launchCampaigns/hybridListPrice.service'
import { HYBRID_DEPENDENCIES } from '../launchCampaigns/hybridDependencies'
import { CODIGOS_EDITABLES, planMinimoDe, type PlanTier } from '../access/repartoDePlanes'
import { FEATURE_CATALOG, type FeatureCategoryKey } from '../../config/featureCatalog'
import { DESTACADAS_POR_GIRO, type GiroDestacado } from '../../config/destacadasPorGiro'
import { diferenciaPorPlan, impactoEnLosNegocios, type Alcance, type CambioDelPlan, type PagadaAparte } from './planOfferImpacto'
import { getDestinatariosDelAlta } from '../superadmin/platformSettings.service'
import { estadoDelInterruptor } from './interruptorPlanesEditables'
import { FUNCIONES_EDITABLES_LISTAS } from './funcionesListas'
import {
  definicionDesdeEntrada,
  entradaDesdeDefinicion,
  ofertaVigenteDelEditor,
  planOfferDefinition,
  planOfferInput,
  problemasDeLaOferta,
  ranurasQueCambian,
  repartoDeDefinicion,
  type Periodicidad,
  type PlanOfferDefinition,
  type PlanOfferInput,
  type PlanPagado,
  type Ranura,
} from './planOffer'

import type { RepartoDePlanes } from '../access/repartoDePlanes'

export type Db = Prisma.TransactionClient | typeof prisma

// ---------------------------------------------------------------------------------------------------------------------
// Las formas
// ---------------------------------------------------------------------------------------------------------------------

export interface Cambio {
  plan: 'FREE' | PlanPagado
  campo: string
  antes: unknown
  despues: unknown
}

export interface CampanaQueBloquea {
  id: string
  code: string
  name: string
  planTier: PlanPagado
}

export interface VistaPrevia {
  cambios: Cambio[]
  /**
   * Las ranuras que necesitan un precio nuevo en Stripe: la del plan cuyo precio cambia y (Ruling 6) el MENSUAL del plan cuya lista
   * híbrida `PLAN:*` se recompila (precio, nombre o funciones): lo mismo que publicar crea.
   */
  preciosNuevos: Ranura[]
  bloqueos: { campanas: CampanaQueBloquea[]; promociones: RuleViolation[] }
  /** Cuántos negocios con suscripción pagan hoy el precio vigente de cada ranura (lo conservan al publicar). */
  conservanSuPrecio: Record<Ranura, number>
  /** Vacío al responder: con problemas, la vista previa responde 400 `PLAN_OFFER_INVALID`, igual que publicar. */
  problemas: { path: string; message: string }[]
  /** Task 13: a quién le tocan las funciones que cambian. Ausente cuando las listas no cambian. */
  funciones?: FuncionesDeLaVistaPrevia
  /**
   * Task 13 (Ruling de 12c): las listas híbridas `PLAN:*` que publicar recompila porque su COMPOSICIÓN cambia (misma regla que
   * `prepararListaDelPlan`), con lo que entra y sale frente a la publicación en venta. Su precio nuevo va en `preciosNuevos` (el
   * mensual del plan); una recompilación sólo por precio o nombre no sale aquí (ya está en `cambios`). Ausente si ninguna.
   */
  listasQueSeRecompilan?: { plan: PlanPagado; motivo: { entran: string[]; salen: string[] } }[]
}

export interface FuncionesDeLaVistaPrevia {
  /** Sólo los planes con cambios. */
  porPlan: CambioDelPlan[]
  /** Por cada (plan, función) que sale: los negocios cuyo plan más alto es ése, con su acceso efectivo antes y después. */
  conservan: Alcance[]
  pierden: Alcance[]
  /** Quienes ya pagan aparte lo que entra a su plan actual (≤ 200 nombres en total; el resto, `plan_offer_paid_apart`). */
  pagadasAparte: PagadaAparte[]
  /** Lo que algún plan traía y ya ningún plan trae. */
  sinPlan: string[]
  /** Destacadas de la página de precios cuyo plan mínimo cambia (`null` = ningún plan). */
  destacadasQueSeMueven: { giro: GiroDestacado; code: string; de: PlanTier | null; a: PlanTier | null }[]
  /** Ruling de 12a: lo que entra a Gratis y ya trae el Plan Básico en venta (a un Gratis ya no se le podría vender el Básico). */
  basicoDejaDeVenderse?: { codes: string[] }
  /**
   * Codex r1 de las viñetas del alta: campañas ACTIVE con viñetas propias cuyo plan pierde funciones. Venden el plan vivo (no
   * frenan), pero sus viñetas son texto libre y pueden seguir prometiendo lo que sale: se avisa para que las revisen.
   */
  campanasConVinetasPropias?: { id: string; code: string; name: string; planTier: PlanPagado; pierde: string[] }[]
}

/** Una función que el editor puede mover entre planes (Task 13). */
export interface FuncionEditable {
  code: string
  name: string
  category: FeatureCategoryKey
  /** Tokens o timbres que paga Avoqado: {@link CUESTAN_A_AVOQADO} o la categoría `ai`. */
  leCuestaAAvoqado: boolean
  /** Tiene precio suelto en venta (su lista `FEATURE:<code>` activa con publicación). */
  precioSuelto: boolean
  dependeDe: string[]
}

export interface EstadoDeLaOferta {
  revision: number
  vigente: {
    number: number
    versionId: string | null
    definition: PlanOfferDefinition
    /** Lo que llena el editor (`entradaDesdeDefinicion`). */
    entrada: PlanOfferInput
    /** Las funciones que trae cada plan, ya resueltas; el editor siembra de aquí su borrador. */
    reparto: RepartoDePlanes
    publishedAt: Date | null
    publishedById: string | null
  }
  pendiente: {
    versionId: string
    definition: PlanOfferDefinition
    /** Las funciones que trae cada plan, ya resueltas; el editor siembra de aquí su borrador. */
    reparto: RepartoDePlanes
    creadaAt: Date
    preparacion: unknown
  } | null
  interruptor: Awaited<ReturnType<typeof estadoDelInterruptor>>
  nombresEnStripe: unknown
  /** Los destinatarios de los avisos internos (Task 9): `PlatformSettings.avisosDelAltaCorreos`, `[]` sin renglón. */
  destinatarios: string[]
  /** Task 13: las funciones que el editor puede mover, en el orden de `CODIGOS_EDITABLES`. */
  funcionesEditables: FuncionEditable[]
  /** ¿Ya se pueden cambiar las funciones de cada plan? Con `false` el publicador rechaza cualquier cambio de listas; el editor pinta la tabla en sólo lectura. */
  funcionesEditablesListas: boolean
}

// ---------------------------------------------------------------------------------------------------------------------
// Constantes compartidas con el publicador
// ---------------------------------------------------------------------------------------------------------------------

export const PUNTERO_ID = 'vigente'
export const PLANES: readonly PlanPagado[] = ['PRO', 'PREMIUM']
export const RANURAS: readonly Ranura[] = ['PRO:monthly', 'PRO:annual', 'PREMIUM:monthly', 'PREMIUM:annual']

/** Las campañas que se enseñan al bloquear (el bloqueo vale aunque haya más). ponytail: hoy hay unas cuantas activas a la vez. */
const TOPE_DE_CAMPANAS = 100
export const TOPE_DE_PROMOCIONES = 1000

export const partes = (ranura: Ranura) => ranura.split(':') as [PlanPagado, Periodicidad]
export const precioDe = (definition: PlanOfferDefinition, ranura: Ranura) => {
  const [tier, periodicidad] = partes(ranura)
  return definition[tier][periodicidad]
}

// ---------------------------------------------------------------------------------------------------------------------
// Errores
// ---------------------------------------------------------------------------------------------------------------------

export const desfasada = (details?: Record<string, unknown>) =>
  new ConflictError(
    'La oferta de los planes cambió mientras la editabas. Vuelve a cargarla y revisa los cambios.',
    'PLAN_OFFER_STALE',
    details,
  )

// ---------------------------------------------------------------------------------------------------------------------
// Validar y comparar
// ---------------------------------------------------------------------------------------------------------------------

/** La forma (`planOfferInput`) y luego las reglas (`problemasDeLaOferta`): con cualquier problema, 400 `PLAN_OFFER_INVALID`. */
export function validarEntrada(entrada: unknown, vigente: PlanOfferDefinition): PlanOfferInput {
  const forma = planOfferInput.safeParse(entrada)
  const issues = forma.success
    ? problemasDeLaOferta(forma.data, vigente)
    : forma.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message }))
  if (!forma.success || issues.length) {
    throw new BadRequestError('Hay datos de la oferta que hay que corregir antes de publicar.', 'PLAN_OFFER_INVALID', { issues })
  }
  return forma.data
}

/** Lo que cambia, campo por campo, en los términos del editor (netos sin IVA, nombres recortados). */
export function cambiosEntre(antes: PlanOfferDefinition, despues: PlanOfferDefinition): Cambio[] {
  const a = entradaDesdeDefinicion(antes)
  const d = entradaDesdeDefinicion(despues)
  const cambios: Cambio[] = []
  if (a.FREE.displayName !== d.FREE.displayName)
    cambios.push({ plan: 'FREE', campo: 'displayName', antes: a.FREE.displayName, despues: d.FREE.displayName })
  for (const plan of PLANES) {
    for (const campo of ['displayName', 'onSale', 'requiresCard', 'trialDays', 'monthlyNetCents', 'annualNetCents'] as const) {
      if (a[plan][campo] !== d[plan][campo]) cambios.push({ plan, campo, antes: a[plan][campo], despues: d[plan][campo] })
    }
  }
  // Las funciones: «sin lista» y «la lista de la v1» son lo mismo (`repartoDeDefinicion`); se comparan ordenadas.
  const ra = repartoDeDefinicion(antes)
  const rd = repartoDeDefinicion(despues)
  for (const plan of ['FREE', ...PLANES] as const) {
    const x = [...ra[plan]].sort()
    const y = [...rd[plan]].sort()
    if (x.length !== y.length || x.some((c, i) => c !== y[i])) cambios.push({ plan, campo: 'features', antes: x, despues: y })
  }
  return cambios
}

type MotivoDeCampana = 'PRECIO' | 'FUERA_DE_VENTA' | 'FUNCIONES_QUITADAS'

/** La lista híbrida de un plan vende su MENSUAL, en pesos con IVA. */
export const mensualEnPesos = (definition: PlanOfferDefinition, tier: PlanPagado) => definition[tier].monthly.grossCents / 100

/** Lo que una versión pone en la lista híbrida de un plan: su mensual, «Plan <nombre>» y sus funciones (Task 12c). */
export const datosDeLaListaDelPlan = (definition: PlanOfferDefinition, tier: PlanPagado): DatosDeLaListaDelPlan => ({
  precio: mensualEnPesos(definition, tier),
  nombre: `Plan ${definition[tier].displayName}`,
  reparto: repartoDeDefinicion(definition),
})

/**
 * Ruling 6: las ranuras con un precio nuevo en Stripe al publicar `nueva` (las que cambian y el mensual de cada lista que se
 * recompila) y, aparte (Task 13), las listas que se recompilan por su composición, con lo que entra y sale.
 */
async function preciosYListasAlPublicar(nueva: PlanOfferDefinition, vigente: PlanOfferDefinition) {
  const nuevas = new Set<Ranura>(ranurasQueCambian(nueva, vigente))
  const listas: NonNullable<VistaPrevia['listasQueSeRecompilan']> = []
  for (const tier of PLANES) {
    const { seRecompila, entran, salen } = await diferenciaDeLaListaDelPlan(tier, datosDeLaListaDelPlan(nueva, tier))
    if (!seRecompila) continue
    nuevas.add(`${tier}:monthly`)
    if (entran.length || salen.length) listas.push({ plan: tier, motivo: { entran, salen } })
  }
  return { preciosNuevos: RANURAS.filter(r => nuevas.has(r)), listasQueSeRecompilan: listas }
}

/**
 * Las campañas `ACTIVE` que impiden publicar:
 *  - las `LaunchCampaign` del plan cuyo MENSUAL cambia (`PRECIO`) o que queda fuera de venta (`FUERA_DE_VENTA`); el anual no las toca;
 *  - las promociones híbridas vigentes de un plan (`kind = 'PLAN'`) cuya publicación TRAE una función que el plan pierde
 *    (`FUNCIONES_QUITADAS`): su lista de funciones queda congelada en la publicación y es la que se cotiza y entrega.
 *    Una `LaunchCampaign` vende el plan vivo, así que ya recibe la lista nueva: por funciones no se frena.
 */
export async function campanasQueBloquean(
  db: Db,
  vigente: PlanOfferDefinition,
  nueva: PlanOfferDefinition,
): Promise<Array<CampanaQueBloquea & { motivo: MotivoDeCampana }>> {
  const motivos = new Map<PlanPagado, 'PRECIO' | 'FUERA_DE_VENTA'>()
  const quitadas = new Map<PlanPagado, string[]>()
  const antes = repartoDeDefinicion(vigente)
  const despues = repartoDeDefinicion(nueva)
  for (const tier of PLANES) {
    if (nueva[tier].monthly.grossCents !== vigente[tier].monthly.grossCents) motivos.set(tier, 'PRECIO')
    else if (!nueva[tier].onSale) motivos.set(tier, 'FUERA_DE_VENTA')
    const fuera = antes[tier].filter(c => !despues[tier].includes(c))
    if (fuera.length) quitadas.set(tier, fuera)
  }
  const resultado: Array<CampanaQueBloquea & { motivo: MotivoDeCampana }> = []
  if (motivos.size) {
    const filas = await db.launchCampaign.findMany({
      where: { status: 'ACTIVE', planTier: { in: [...motivos.keys()] } },
      select: { id: true, code: true, name: true, planTier: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: TOPE_DE_CAMPANAS,
    })
    for (const f of filas) {
      const planTier = f.planTier as PlanPagado
      resultado.push({ id: f.id, code: f.code, name: f.name, planTier, motivo: motivos.get(planTier)! })
    }
  }
  if (quitadas.size) resultado.push(...(await promocionesConFuncionesQuitadas(db, quitadas)))
  return resultado
}

/**
 * Promociones híbridas ACTIVE y vigentes (`endsAt` futuro) cuya publicación actual es de un plan con funciones quitadas y las trae.
 * Dos pasos acotados (como `staleCampaigns`): las promociones activas y, de sus publicaciones, la composición congelada.
 * Con más de TOPE_DE_PROMOCIONES activas no se adivina: se rechaza la publicación (falla cerrado, nunca se trunca en silencio).
 */
async function promocionesConFuncionesQuitadas(
  db: Db,
  quitadas: Map<PlanPagado, string[]>,
): Promise<Array<CampanaQueBloquea & { motivo: 'FUNCIONES_QUITADAS' }>> {
  const ahora = Date.now()
  const promos = await db.hybridCampaign.findMany({
    where: { purpose: 'PROMOTION', status: 'ACTIVE' },
    select: { id: true, code: true, name: true, endsAt: true, currentPublicationId: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: TOPE_DE_PROMOCIONES + 1,
  })
  if (promos.length > TOPE_DE_PROMOCIONES)
    throw new ConflictError(
      'Hay demasiadas promociones activas para revisar si alguna trae lo que quitas. Escríbenos y lo resolvemos.',
      'PLAN_OFFER_TOO_MANY_PROMOTIONS',
    )
  const vivas = promos.filter(c => c.currentPublicationId && c.endsAt && c.endsAt.getTime() > ahora)
  if (!vivas.length) return []
  const pubs = await db.hybridOfferPublication.findMany({
    where: { id: { in: vivas.map(c => c.currentPublicationId!) } },
    select: { id: true, definition: true, includedFeatureCodes: true },
    take: vivas.length,
  })
  const porId = new Map(pubs.map(p => [p.id, p]))
  const bloquean: Array<CampanaQueBloquea & { motivo: 'FUNCIONES_QUITADAS' }> = []
  for (const c of vivas) {
    const pub = porId.get(c.currentPublicationId!)
    const def = pub?.definition as { kind?: string; planTier?: string } | null | undefined
    if (!pub || def?.kind !== 'PLAN') continue
    const planTier = def.planTier as PlanPagado
    const fuera = quitadas.get(planTier)
    if (fuera && pub.includedFeatureCodes.some(code => fuera.includes(code)))
      bloquean.push({ id: c.id, code: c.code, name: c.name, planTier, motivo: 'FUNCIONES_QUITADAS' })
  }
  return bloquean
}

export async function exigirSinCampanas(db: Db, vigente: PlanOfferDefinition, nueva: PlanOfferDefinition): Promise<void> {
  const campaigns = await campanasQueBloquean(db, vigente, nueva)
  if (!campaigns.length) return
  throw new ConflictError(
    'Hay campañas activas de este plan. Páusalas antes de cambiar su precio mensual, quitarle funciones o sacarlo de venta.',
    'PLAN_PRICE_BLOCKED_BY_CAMPAIGNS',
    { motivo: (['PRECIO', 'FUERA_DE_VENTA', 'FUNCIONES_QUITADAS'] as const).find(m => campaigns.some(c => c.motivo === m))!, campaigns },
  )
}

/** Las promociones activas de cada plan que su mensual nuevo rompería (la regla del precio de lista). */
export async function promocionesQueRompe(nueva: PlanOfferDefinition): Promise<RuleViolation[]> {
  const rotas: RuleViolation[] = []
  for (const tier of PLANES) rotas.push(...(await promotionsBrokenByList(prisma, `PLAN:${tier}`, mensualEnPesos(nueva, tier))))
  return rotas
}

// ---------------------------------------------------------------------------------------------------------------------
// Las funciones (Task 13)
// ---------------------------------------------------------------------------------------------------------------------

/** Las que le cuestan a Avoqado por nombre (Codex r2 N7); además, toda la categoría `ai`. */
export const CUESTAN_A_AVOQADO: readonly string[] = ['CFDI', 'UPSELL_AI', 'AI_ASSISTANT_BUBBLE']

/** El catálogo de lo editable para la tabla del editor, con una consulta acotada para saber cuáles tienen precio suelto en venta. */
async function funcionesEditables(): Promise<FuncionEditable[]> {
  const listas = await prisma.hybridCampaign.findMany({
    where: {
      purpose: 'LIST',
      status: 'ACTIVE',
      currentPublicationId: { not: null },
      listProductKey: { in: CODIGOS_EDITABLES.map(c => `FEATURE:${c}`) },
    },
    select: { listProductKey: true },
    take: CODIGOS_EDITABLES.length,
  })
  const conPrecio = new Set(listas.map(l => l.listProductKey))
  return CODIGOS_EDITABLES.map(code => {
    const e = FEATURE_CATALOG.find(x => x.featureCode === code && x.offering === 'CONFIGURABLE')!
    return {
      code,
      name: e.name,
      category: e.category,
      leCuestaAAvoqado: CUESTAN_A_AVOQADO.includes(code) || e.category === 'ai',
      precioSuelto: conPrecio.has(`FEATURE:${code}`),
      dependeDe: [...(HYBRID_DEPENDENCIES[code] ?? [])],
    }
  })
}

/** Lo que entra a Gratis y ya trae el Plan Básico en venta. Leerlo nunca tumba la vista previa: sin Básico o sin poder leerlo, nada. */
async function basicoQueDejaDeVenderse(entranAGratis: string[]): Promise<{ codes: string[] } | undefined> {
  if (!entranAGratis.length) return undefined
  try {
    // Import diferido (como `avisosDelBasico`): el catálogo híbrido sólo se carga si algo entra a Gratis.
    const { getPublicBasicPlan } = await import('../launchCampaigns/hybridCampaign.service')
    const basico = await getPublicBasicPlan()
    const codes = basico ? entranAGratis.filter(c => basico.featureCodes.includes(c)) : []
    return codes.length ? { codes } : undefined
  } catch (error) {
    logger.warn('planOfferPreview: no se pudo leer el Plan Básico para la vista previa; va sin su aviso', {
      error: error instanceof Error ? error.message : String(error),
    })
    return undefined
  }
}

/** `funciones` de la vista previa: ausente si ninguna lista cambia. */
async function funcionesDeLaVistaPrevia(
  vigente: PlanOfferDefinition,
  nueva: PlanOfferDefinition,
): Promise<FuncionesDeLaVistaPrevia | undefined> {
  const antes = repartoDeDefinicion(vigente)
  const despues = repartoDeDefinicion(nueva)
  const porPlan = diferenciaPorPlan(antes, despues).filter(c => c.gana.length || c.pierde.length)
  if (!porPlan.length) return undefined
  const destacadasQueSeMueven = (Object.entries(DESTACADAS_POR_GIRO) as [GiroDestacado, readonly string[]][]).flatMap(([giro, codes]) =>
    codes.flatMap(code =>
      planMinimoDe(antes, code) === planMinimoDe(despues, code)
        ? []
        : [{ giro, code, de: planMinimoDe(antes, code), a: planMinimoDe(despues, code) }],
    ),
  )
  const basico = await basicoQueDejaDeVenderse(porPlan.find(c => c.plan === 'FREE')?.gana ?? [])
  const conVinetas = await campanasConVinetasPropias(porPlan)
  return {
    porPlan,
    ...(await impactoEnLosNegocios(porPlan, despues)),
    sinPlan: CODIGOS_EDITABLES.filter(code => planMinimoDe(antes, code) !== null && planMinimoDe(despues, code) === null),
    destacadasQueSeMueven,
    ...(basico ? { basicoDejaDeVenderse: basico } : {}),
    ...(conVinetas.length ? { campanasConVinetasPropias: conVinetas } : {}),
  }
}

/** Las LaunchCampaign ACTIVE de un plan que pierde funciones y que escriben sus propias viñetas (las vacías usan las de Avoqado). */
async function campanasConVinetasPropias(porPlan: CambioDelPlan[]) {
  const pierde = new Map(
    porPlan.filter(c => (PLANES as readonly string[]).includes(c.plan) && c.pierde.length).map(c => [c.plan as PlanPagado, c.pierde]),
  )
  if (!pierde.size) return []
  const filas = await prisma.launchCampaign.findMany({
    where: { status: 'ACTIVE', planTier: { in: [...pierde.keys()] } },
    select: { id: true, code: true, name: true, planTier: true, bullets: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: TOPE_DE_CAMPANAS,
  })
  return filas
    .filter(f => f.bullets.length)
    .map(f => ({ id: f.id, code: f.code, name: f.name, planTier: f.planTier as PlanPagado, pierde: pierde.get(f.planTier as PlanPagado)! }))
}

// ---------------------------------------------------------------------------------------------------------------------
// Leer
// ---------------------------------------------------------------------------------------------------------------------

/** Los negocios con suscripción que pagan hoy cada precio vigente: una consulta acotada a los cuatro precios. */
async function conservanSuPrecio(vigente: PlanOfferDefinition): Promise<Record<Ranura, number>> {
  const ids = [...new Set(RANURAS.map(r => precioDe(vigente, r).stripePriceId).filter((id): id is string => !!id))]
  const grupos = ids.length
    ? await prisma.venueFeature.groupBy({
        by: ['stripePriceId'],
        where: { active: true, stripeSubscriptionId: { not: null }, stripePriceId: { in: ids } },
        _count: { _all: true },
      })
    : []
  const porPrecio = new Map(grupos.map(g => [g.stripePriceId, g._count._all]))
  const cuenta = (r: Ranura) => {
    const id = precioDe(vigente, r).stripePriceId
    return id ? (porPrecio.get(id) ?? 0) : 0
  }
  return {
    'PRO:monthly': cuenta('PRO:monthly'),
    'PRO:annual': cuenta('PRO:annual'),
    'PREMIUM:monthly': cuenta('PREMIUM:monthly'),
    'PREMIUM:annual': cuenta('PREMIUM:annual'),
  }
}

/** La definición de una versión leída por una relación, validada como `ofertaPorId` (rota → 503 `PLAN_NOT_CONFIGURED`). */
function definicionGuardada(versionId: string, definition: unknown): PlanOfferDefinition {
  const r = planOfferDefinition.safeParse(definition)
  if (r.success) return r.data
  // 🚨 a propósito: una versión guardada que no se puede leer es un problema nuestro.
  logger.error('🚨 planOfferPreview: la versión pendiente guardada no es válida', {
    versionId,
    motivo: r.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; '),
  })
  throw new AppError(
    'Los planes no están disponibles por un problema nuestro de configuración. No se cobró nada. Escríbenos y lo resolvemos.',
    503,
    true,
    'PLAN_NOT_CONFIGURED',
    { versionId },
  )
}

export async function estadoDeLaOferta(): Promise<EstadoDeLaOferta> {
  // La vigente (validada, o 503 si está rota) y el puntero en lecturas separadas: se repite si el puntero se movió entre las dos.
  for (let intento = 0; intento < 3; intento++) {
    const vigente = await ofertaVigenteDelEditor()
    const puntero = await prisma.planOfferPointer.findUnique({
      where: { id: PUNTERO_ID },
      select: {
        revision: true,
        currentVersionId: true,
        nombresEnStripe: true,
        currentVersion: { select: { publishedAt: true, publishedById: true } },
        // La pendiente en la MISMA consulta (con su estado): una segunda lectura podía devolver una ya descartada.
        pendingVersion: { select: { id: true, status: true, definition: true, createdAt: true, preparacion: true } },
      },
    })
    if ((puntero?.currentVersionId ?? null) !== vigente.versionId) continue
    const p = puntero?.pendingVersion
    const pendiente =
      p && p.status === 'PREPARING'
        ? (() => {
            const definition = definicionGuardada(p.id, p.definition)
            return {
              versionId: p.id,
              definition,
              reparto: repartoDeDefinicion(definition),
              creadaAt: p.createdAt,
              preparacion: p.preparacion,
            }
          })()
        : null
    return {
      revision: puntero?.revision ?? 0,
      vigente: {
        number: vigente.number,
        versionId: vigente.versionId,
        definition: vigente.definition,
        entrada: entradaDesdeDefinicion(vigente.definition),
        reparto: repartoDeDefinicion(vigente.definition),
        publishedAt: puntero?.currentVersion?.publishedAt ?? null,
        publishedById: puntero?.currentVersion?.publishedById ?? null,
      },
      pendiente,
      interruptor: await estadoDelInterruptor(),
      nombresEnStripe: puntero?.nombresEnStripe ?? null,
      destinatarios: await getDestinatariosDelAlta(),
      funcionesEditables: await funcionesEditables(),
      funcionesEditablesListas: FUNCIONES_EDITABLES_LISTAS,
    }
  }
  throw desfasada()
}

/** Lo que publicar haría con esta `entrada`. Valida igual que publicar y NO escribe (tampoco pide el interruptor). */
export async function vistaPreviaDeLaOferta(entrada: unknown): Promise<VistaPrevia> {
  const vigente = await ofertaVigenteDelEditor()
  const datos = validarEntrada(entrada, vigente.definition)
  const nueva = definicionDesdeEntrada(datos, vigente.definition)
  const campanas = await campanasQueBloquean(prisma, vigente.definition, nueva)
  const { preciosNuevos, listasQueSeRecompilan } = await preciosYListasAlPublicar(nueva, vigente.definition)
  const funciones = await funcionesDeLaVistaPrevia(vigente.definition, nueva)
  return {
    cambios: cambiosEntre(vigente.definition, nueva),
    preciosNuevos,
    bloqueos: { campanas: campanas.map(({ motivo: _motivo, ...c }) => c), promociones: await promocionesQueRompe(nueva) },
    conservanSuPrecio: await conservanSuPrecio(vigente.definition),
    problemas: [],
    ...(funciones ? { funciones } : {}),
    ...(listasQueSeRecompilan.length ? { listasQueSeRecompilan } : {}),
  }
}
