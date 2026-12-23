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
import {
  diferenciaPorPlan,
  impactoEnLosNegocios,
  titularesPorPlan,
  type Alcance,
  type CambioDelPlan,
  type PagadaAparte,
} from './planOfferImpacto'
import { fotoVigenteSql } from '../crm/clientFacts'
import { getDestinatariosDelAlta } from '../superadmin/platformSettings.service'
import { signupPlanUrl } from '../../utils/dashboardLinks'
import { estadoDelInterruptor } from './interruptorPlanesEditables'
import { FUNCIONES_EDITABLES_LISTAS } from './funcionesListas'
import {
  definicionDesdeEntrada,
  entradaDesdeDefinicion,
  leerDefinicionGuardada,
  ofertaVigente,
  planOfferInput,
  problemasDeLaOferta,
  ranurasQueCambian,
  repartoDeDefinicion,
  soloV1,
  type Periodicidad,
  type PlanOfferDefinition,
  type PlanOfferInput,
  type PlanPagado,
  type PrecioDeLaVersion,
  type Ranura,
} from './planOffer'
import {
  aV2,
  ID_DE_PLAN,
  PLANES_CLASICOS,
  planDe,
  planDeLaOferta,
  planDePagoDe,
  type CualquierDefinicion,
  type PlanDeLaVersion,
  type PlanOfferDefinitionV2,
} from './planOfferV2'
import {
  definicionDesdeEntradaV2,
  planOfferInputV2,
  problemasDeLaOfertaV2,
  type EntradaDelPlanV2,
  type PlanOfferInputV2,
} from './problemasDeLaOfertaV2'
import { PLANES_LIBRES_LISTOS } from './planesLibresListos'
import { funcionesDeLaDefinicion, TOPE_DE_VERSIONES } from '../access/repartosDeLaOferta'
import { llaveDeLaListaDelPlan, type IntervaloDelPlan, type ProductKey } from '../launchCampaigns/hybridProduct'

import type { RepartoDePlanes } from '../access/repartoDePlanes'
import type { RanuraDePlan } from './preciosDeLaVersion'

export type Db = Prisma.TransactionClient | typeof prisma

// ---------------------------------------------------------------------------------------------------------------------
// Las formas
// ---------------------------------------------------------------------------------------------------------------------

export interface Cambio {
  /** 'FREE', 'PRO', 'PREMIUM' o, con una v2 (Planes libres, A6), el id de cualquier plan. */
  plan: string
  campo: string
  antes: unknown
  despues: unknown
}

export interface CampanaQueBloquea {
  id: string
  code: string
  name: string
  /** El plan de la campaña: Pro o Premium, o (una promoción de un plan por su id, A6) ese id. */
  planTier: string
}

export interface VistaPrevia {
  cambios: Cambio[]
  /**
   * Las ranuras que necesitan un precio nuevo en Stripe: la del plan cuyo precio cambia y (Ruling 6) el MENSUAL del plan cuya lista
   * híbrida `PLAN:*` se recompila (precio, nombre o funciones): lo mismo que publicar crea.
   */
  preciosNuevos: RanuraDePlan[]
  bloqueos: { campanas: CampanaQueBloquea[]; promociones: RuleViolation[] }
  /**
   * Cuántos negocios con suscripción pagan hoy el precio vigente de cada ranura (lo conservan al publicar). Con planes libres (B4) suma
   * las obligaciones de los contratos nuevos a ese precio: su suscripción, también con el último cobro rechazado, o su tarjeta guardada.
   */
  conservanSuPrecio: Record<RanuraDePlan, number>
  /** B4: los negocios con contratos nuevos cuyo plan no se pudo confirmar; pueden faltar arriba. Ausente si no hay ninguno. */
  negociosPorConfirmar?: number
  /** Vacío al responder: con problemas, la vista previa responde 400 `PLAN_OFFER_INVALID`, igual que publicar. */
  problemas: { path: string; message: string }[]
  /** Task 13: a quién le tocan las funciones que cambian. Ausente cuando las listas no cambian. */
  funciones?: FuncionesDeLaVistaPrevia
  /**
   * Task 13 (Ruling de 12c): las listas híbridas `PLAN:*` que publicar recompila porque su COMPOSICIÓN cambia (misma regla que
   * `prepararListaDelPlan`), con lo que entra y sale frente a la publicación en venta. Su precio nuevo va en `preciosNuevos` (el
   * mensual del plan); una recompilación sólo por precio o nombre no sale aquí (ya está en `cambios`). Ausente si ninguna.
   */
  listasQueSeRecompilan?: { plan: string; motivo: { entran: string[]; salen: string[] } }[]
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
  /**
   * P3b (planes libres): los planes de una v2 (por id, sin Gratis) cuyas funciones cambian, y cuántos negocios los tienen hoy por un
   * contrato nuevo. Esos conservan la lista congelada de su contrato (con los cambios de ESE plan ni ganan ni pierden; lo que entra
   * a Gratis sí les llega, como a todos, Codex b2-s1 r1 #5); lo nuevo lo recibe quien contrate desde que se publique. Quien paga Pro o Premium por la suscripción clásica sigue en `porPlan`, `conservan` y `pierden`.
   */
  planesConTitulares?: { plan: string; gana: string[]; pierde: string[]; titulares: number }[]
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
    /** La guardada, v1 o v2 (Planes libres, A6). */
    definition: CualquierDefinicion
    /** Lo que llena el editor clásico (`entradaDesdeDefinicion`); con una v2, sus planes Gratis, Pro y Premium. */
    entrada: PlanOfferInput
    /**
     * A6: lo que llena el editor de planes libres (todos los planes, netos sin IVA). Sin ligas: van en `ligasDeOcultos`. Sólo con una
     * v2 vigente: con la v1 (o sin versión del editor) no viaja (Codex código r1 #7: la respuesta clásica, byte a byte).
     */
    entradaV2?: PlanOfferInputV2
    /** A6: la liga de cada plan OCULTO, por su id (`{}` si no hay). Sólo con una v2 vigente, como `entradaV2`. */
    ligasDeOcultos?: Record<string, string>
    /** La liga completa del alta de cada plan OCULTO, por su id: la que se comparte. Va junto a `ligasDeOcultos`. */
    ligasDelAlta?: Record<string, string>
    /** Las funciones que trae cada plan, ya resueltas; el editor siembra de aquí su borrador. */
    reparto: RepartoDePlanes
    publishedAt: Date | null
    publishedById: string | null
  }
  pendiente: {
    versionId: string
    definition: CualquierDefinicion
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
  /** A6: ¿ya se puede publicar la PRIMERA oferta de planes libres? Con una v2 vigente se publica otra aunque diga `false`. */
  planesLibresListos: boolean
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

// ---------------------------------------------------------------------------------------------------------------------
// Planes libres (A6): las ranuras y las listas de CUALQUIER versión (en la v1, las de siempre)
// ---------------------------------------------------------------------------------------------------------------------

const PERIODOS: readonly Periodicidad[] = ['monthly', 'annual']
const INTERVALO_DEL_PERIODO: Record<Periodicidad, IntervaloDelPlan> = { monthly: 'MONTHLY', annual: 'YEARLY' }

/** Una ranura de precio de una versión (`<plan>:<periodo>`) y la ruta JSON de su `stripePriceId` en la definición. */
export interface RanuraDeLaVersion {
  ranura: RanuraDePlan
  planId: string
  periodo: Periodicidad
  /** Literal de `text[]` para `jsonb_set`: fija en la v1; en la v2, el lugar del plan y su id ya validado (`ID_DE_PLAN`). */
  rutaDelPrecio: string
}

/** Una lista híbrida de una versión: su clave en `hybridPublicationIds` (`<id>` o `<id>:YEARLY`) y su llave (`PLAN:<clave>`). */
export interface ListaDeLaVersion {
  clave: string
  planId: string
  interval: IntervaloDelPlan
  llave: ProductKey
}

const porLlave = (a: { llave: string }, b: { llave: string }) => (a.llave < b.llave ? -1 : a.llave > b.llave ? 1 : 0)

/**
 * Las ranuras de precio de una versión. La v1: las cuatro de siempre, en su orden (`RANURAS`). La v2: cada plan de pago × mensual y
 * anual, en el orden de los candados de sus listas (por llave).
 */
export function ranurasDe(def: CualquierDefinicion): RanuraDeLaVersion[] {
  if (def.schemaVersion === 1)
    return RANURAS.map(ranura => {
      const [planId, periodo] = partes(ranura)
      return { ranura, planId, periodo, rutaDelPrecio: `{${planId},${periodo},stripePriceId}` }
    })
  return def.planes
    .flatMap((p, i) =>
      p.id === 'FREE'
        ? []
        : PERIODOS.map(periodo => ({
            ranura: `${p.id}:${periodo}` as RanuraDePlan,
            planId: p.id,
            periodo,
            rutaDelPrecio: `{planes,${i},${periodo},stripePriceId}`,
            llave: llaveDeLaListaDelPlan(p.id, INTERVALO_DEL_PERIODO[periodo]),
          })),
    )
    .sort(porLlave)
    .map(({ llave: _llave, ...r }) => r)
}

/** El precio de una ranura (v1 o v2). */
export const precioDeLaRanura = (def: CualquierDefinicion, r: Pick<RanuraDeLaVersion, 'planId' | 'periodo'>): PrecioDeLaVersion =>
  planDePagoDe(def, r.planId)[r.periodo]

const CLAVE_DE_LISTA = /^[A-Z][A-Z0-9_]{1,23}(:YEARLY)?$/

/** Las listas de unas claves de `hybridPublicationIds`, en el orden de sus candados. Una clave que no es de un plan se ignora. */
export function listasDeLasClaves(claves: readonly string[]): ListaDeLaVersion[] {
  return claves
    .filter(clave => CLAVE_DE_LISTA.test(clave))
    .map(clave => {
      const interval: IntervaloDelPlan = clave.endsWith(':YEARLY') ? 'YEARLY' : 'MONTHLY'
      const planId = clave.replace(/:YEARLY$/, '')
      return { clave, planId, interval, llave: llaveDeLaListaDelPlan(planId, interval) }
    })
    .sort(porLlave)
}

/** Las listas de una versión: la v1, las mensuales de Pro y Premium (`PRO`, `PREMIUM`); la v2, cada plan de pago × mensual y anual. */
export function listasDe(def: CualquierDefinicion): ListaDeLaVersion[] {
  if (def.schemaVersion === 1) return listasDeLasClaves(PLANES)
  return listasDeLasClaves(def.planes.filter(p => p.id !== 'FREE').flatMap(p => [p.id, `${p.id}:YEARLY`]))
}

/**
 * Lo que una versión pone en una de sus listas. La v1: lo de siempre (`datosDeLaListaDelPlan`). La v2: el plan POR SU ID con el precio
 * del periodo de la lista (pesos con IVA), «Plan <nombre>», sus usuarios y las listas de funciones de la versión.
 */
export function datosDeLaLista(def: CualquierDefinicion, lista: Pick<ListaDeLaVersion, 'planId' | 'interval'>): DatosDeLaListaDelPlan {
  if (def.schemaVersion === 1) return datosDeLaListaDelPlan(def, lista.planId as PlanPagado)
  const plan = planDePagoDe(def, lista.planId)
  return {
    precio: plan[lista.interval === 'YEARLY' ? 'annual' : 'monthly'].grossCents / 100,
    nombre: `Plan ${plan.displayName}`,
    reparto: funcionesDeLaDefinicion(def),
    porId: true,
    usuarios: plan.usuarios,
  }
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

/** ¿La entrada dice ser de planes libres? (el cuerpo clásico no trae `schemaVersion`). */
export const esEntradaV2 = (entrada: unknown) => (entrada as { schemaVersion?: unknown } | null)?.schemaVersion === 2

/**
 * A6, la v2: la forma (`planOfferInputV2`) y luego las reglas (`problemasDeLaOfertaV2`), con las mismas rutas por id del plan
 * (`planes.<id>.<campo>`). Un error de forma sale con el ÍNDICE del plan en zod: se traduce a su id si ese id es válido; si no, se
 * queda el índice (no hay otro nombre seguro para ese plan).
 */
export function validarEntradaV2(
  entrada: unknown,
  vigente: CualquierDefinicion,
  idsQueYaExistieron: ReadonlySet<string>,
): PlanOfferInputV2 {
  const forma = planOfferInputV2.safeParse(entrada)
  const porId = (path: (string | number)[]) => {
    const id =
      path[0] === 'planes' && typeof path[1] === 'number' ? (entrada as { planes?: { id?: unknown }[] }).planes?.[path[1]]?.id : null
    return typeof id === 'string' && ID_DE_PLAN.test(id) ? ['planes', id, ...path.slice(2)] : path
  }
  const issues = forma.success
    ? problemasDeLaOfertaV2(forma.data, vigente, idsQueYaExistieron)
    : forma.error.issues.map(issue => ({ path: porId(issue.path).join('.'), message: issue.message }))
  if (!forma.success || issues.length) {
    throw new BadRequestError('Hay datos de la oferta que hay que corregir antes de publicar.', 'PLAN_OFFER_INVALID', { issues })
  }
  return forma.data
}

/** A6: todo id de plan de toda versión publicada (un id vive para siempre). Una versión que no se puede leer no aporta ids. */
export async function idsQueYaExistieron(db: Db = prisma): Promise<Set<string>> {
  const versiones = await db.planOfferVersion.findMany({
    where: { status: { in: ['PUBLISHED', 'SUPERSEDED'] } },
    select: { definition: true },
    take: TOPE_DE_VERSIONES + 1,
  })
  const ids = new Set<string>(PLANES_CLASICOS)
  for (const v of versiones) {
    const leida = leerDefinicionGuardada(v.definition)
    if (leida.ok) for (const p of aV2(leida.definicion).planes) ids.add(p.id)
  }
  return ids
}

/**
 * La entrada (clásica o v2) validada contra la vigente, y cómo se arma la definición nueva sobre una base (la vigente, o la que se
 * relee bajo el candado). Un cuerpo clásico con una v2 vigente → 409 `EDITOR_DESACTUALIZADO` (`soloV1`), aquí y al derivar.
 */
export async function leerEntrada(
  entrada: unknown,
  vigente: CualquierDefinicion,
  db: Db = prisma,
): Promise<(base: CualquierDefinicion) => CualquierDefinicion> {
  if (esEntradaV2(entrada)) {
    const datos = validarEntradaV2(entrada, vigente, await idsQueYaExistieron(db))
    return base => definicionDesdeEntradaV2(datos, base)
  }
  const datos = validarEntrada(entrada, soloV1(vigente))
  return base => definicionDesdeEntrada(datos, soloV1(base))
}

/** A6: lo que el editor de planes libres muestra de un plan (netos sin IVA, sin `priceId` ni liga). */
export function entradaDelPlan(p: PlanDeLaVersion): EntradaDelPlanV2 {
  const base = { id: p.id, displayName: p.displayName, rango: p.rango, estado: p.estado, features: [...p.features], usuarios: p.usuarios }
  if (p.id === 'FREE' || !p.monthly || !p.annual) return base
  return {
    ...base,
    monthlyNetCents: p.monthly.netCents,
    annualNetCents: p.annual.netCents,
    requiresCard: p.requiresCard,
    trialDays: p.trialDays,
  }
}

const CAMPOS_DEL_PLAN_V2 = [
  'displayName',
  'rango',
  'estado',
  'usuarios',
  'requiresCard',
  'trialDays',
  'monthlyNetCents',
  'annualNetCents',
] as const

/**
 * Lo que cambia, campo por campo, en los términos del editor (netos sin IVA, nombres recortados). Dos v1: lo de siempre. Con una v2
 * de cualquier lado (A6), todos los planes: el que entra (`campo: 'plan'`, `antes: null`) o sale (`despues: null`), y de cada uno
 * su nombre, rango, estado, usuarios, términos, precios y funciones (ordenadas).
 */
export function cambiosEntre(antes: CualquierDefinicion, despues: CualquierDefinicion): Cambio[] {
  if (antes.schemaVersion === 2 || despues.schemaVersion === 2) return cambiosEntreV2(antes, despues)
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

function cambiosEntreV2(antes: CualquierDefinicion, despues: CualquierDefinicion): Cambio[] {
  const a = aV2(antes)
  const d = aV2(despues)
  const cambios: Cambio[] = []
  for (const p of d.planes) {
    const previo = planDe(a, p.id)
    const y = entradaDelPlan(p)
    if (!previo) {
      cambios.push({ plan: p.id, campo: 'plan', antes: null, despues: y })
      continue
    }
    const x = entradaDelPlan(previo)
    for (const campo of CAMPOS_DEL_PLAN_V2)
      if (x[campo] !== y[campo]) cambios.push({ plan: p.id, campo, antes: x[campo], despues: y[campo] })
    const fx = [...x.features].sort()
    const fy = [...y.features].sort()
    if (fx.length !== fy.length || fx.some((c, i) => c !== fy[i])) cambios.push({ plan: p.id, campo: 'features', antes: fx, despues: fy })
  }
  for (const p of a.planes) if (!planDe(d, p.id)) cambios.push({ plan: p.id, campo: 'plan', antes: entradaDelPlan(p), despues: null })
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
async function preciosYListasAlPublicar(nueva: CualquierDefinicion, vigente: CualquierDefinicion) {
  if (nueva.schemaVersion === 2 || vigente.schemaVersion === 2) return preciosYListasV2(nueva)
  const nuevas = new Set<Ranura>(ranurasQueCambian(nueva, vigente))
  const listas: NonNullable<VistaPrevia['listasQueSeRecompilan']> = []
  for (const tier of PLANES) {
    const { seRecompila, entran, salen } = await diferenciaDeLaListaDelPlan(tier, datosDeLaListaDelPlan(nueva, tier))
    if (!seRecompila) continue
    nuevas.add(`${tier}:monthly`)
    if (entran.length || salen.length) listas.push({ plan: tier, motivo: { entran, salen } })
  }
  return { preciosNuevos: RANURAS.filter(r => nuevas.has(r)) as RanuraDePlan[], listasQueSeRecompilan: listas }
}

/**
 * A6, con una v2: las ranuras sin precio (nuevas o con otro precio) y, de cada lista que se recompila, la ranura de su periodo. Las
 * listas mensual y anual de un plan traen las mismas funciones: su composición se informa una vez, con la mensual.
 */
async function preciosYListasV2(nueva: CualquierDefinicion) {
  const ranuras = ranurasDe(nueva)
  const nuevas = new Set<string>(ranuras.filter(r => !precioDeLaRanura(nueva, r).stripePriceId).map(r => r.ranura))
  const listas: NonNullable<VistaPrevia['listasQueSeRecompilan']> = []
  for (const lista of listasDe(nueva)) {
    const { seRecompila, entran, salen } = await diferenciaDeLaListaDelPlan(lista.planId, datosDeLaLista(nueva, lista), lista.interval)
    if (!seRecompila) continue
    nuevas.add(`${lista.planId}:${lista.interval === 'YEARLY' ? 'annual' : 'monthly'}`)
    if (lista.interval === 'MONTHLY' && (entran.length || salen.length)) listas.push({ plan: lista.planId, motivo: { entran, salen } })
  }
  return { preciosNuevos: ranuras.map(r => r.ranura).filter(r => nuevas.has(r)), listasQueSeRecompilan: listas }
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
  vigente: CualquierDefinicion,
  nueva: CualquierDefinicion,
): Promise<Array<CampanaQueBloquea & { motivo: MotivoDeCampana }>> {
  // A6: cada plan de pago de la nueva contra el MISMO id en la vigente (un plan nuevo no tiene precio ni funciones que perder).
  const motivos = new Map<string, 'PRECIO' | 'FUERA_DE_VENTA'>()
  const quitadas = new Map<string, string[]>()
  const antes = aV2(vigente)
  for (const p of aV2(nueva).planes) {
    if (p.id === 'FREE') continue
    const previo = planDe(antes, p.id)
    if (previo?.monthly && p.monthly?.grossCents !== previo.monthly.grossCents) motivos.set(p.id, 'PRECIO')
    else if (p.estado !== 'EN_VENTA') motivos.set(p.id, 'FUERA_DE_VENTA')
    const fuera = previo ? previo.features.filter(c => !p.features.includes(c)) : []
    if (fuera.length) quitadas.set(p.id, fuera)
  }
  const resultado: Array<CampanaQueBloquea & { motivo: MotivoDeCampana }> = []
  // Una `LaunchCampaign` sólo vende Pro o Premium.
  const conCampana = [...motivos.keys()].filter((id): id is PlanPagado => (PLANES as readonly string[]).includes(id))
  if (conCampana.length) {
    const filas = await db.launchCampaign.findMany({
      where: { status: 'ACTIVE', planTier: { in: conCampana } },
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
  quitadas: Map<string, string[]>,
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
    const def = pub?.definition as { kind?: string; planTier?: string; planId?: string } | null | undefined
    if (!pub || def?.kind !== 'PLAN') continue
    // El plan por su tier (lo de hoy) o por su id (A5).
    const planTier = (def.planTier ?? def.planId) as string
    const fuera = quitadas.get(planTier)
    if (fuera && pub.includedFeatureCodes.some(code => fuera.includes(code)))
      bloquean.push({ id: c.id, code: c.code, name: c.name, planTier, motivo: 'FUNCIONES_QUITADAS' })
  }
  return bloquean
}

export async function exigirSinCampanas(db: Db, vigente: CualquierDefinicion, nueva: CualquierDefinicion): Promise<void> {
  const campaigns = await campanasQueBloquean(db, vigente, nueva)
  if (!campaigns.length) return
  throw new ConflictError(
    'Hay campañas activas de este plan. Páusalas antes de cambiar su precio mensual, quitarle funciones o sacarlo de venta.',
    'PLAN_PRICE_BLOCKED_BY_CAMPAIGNS',
    { motivo: (['PRECIO', 'FUERA_DE_VENTA', 'FUNCIONES_QUITADAS'] as const).find(m => campaigns.some(c => c.motivo === m))!, campaigns },
  )
}

/**
 * Las promociones activas de cada plan que su mensual nuevo rompería (la regla del precio de lista). A6, con una v2: cada lista de
 * cada plan de pago, al precio de su periodo.
 */
export async function promocionesQueRompe(nueva: CualquierDefinicion): Promise<RuleViolation[]> {
  const rotas: RuleViolation[] = []
  if (nueva.schemaVersion === 1) {
    for (const tier of PLANES) rotas.push(...(await promotionsBrokenByList(prisma, `PLAN:${tier}`, mensualEnPesos(nueva, tier))))
    return rotas
  }
  for (const lista of listasDe(nueva))
    rotas.push(...(await promotionsBrokenByList(prisma, lista.llave, datosDeLaLista(nueva, lista).precio)))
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
  vigente: CualquierDefinicion,
  nueva: CualquierDefinicion,
): Promise<FuncionesDeLaVistaPrevia | undefined> {
  const antes = repartoDeDefinicion(vigente)
  const despues = repartoDeDefinicion(nueva)
  const porPlan = diferenciaPorPlan(antes, despues).filter(c => c.gana.length || c.pierde.length)
  const planesConTitulares = await planesV2QueCambian(vigente, nueva)
  if (!porPlan.length && !planesConTitulares.length) return undefined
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
    ...(planesConTitulares.length ? { planesConTitulares } : {}),
  }
}

/** P3b: los planes que ya estaban en la vigente (sin Gratis) cuyas funciones cambian, con sus titulares de hoy. Un plan nuevo ya sale en `cambios`. */
async function planesV2QueCambian(
  vigente: CualquierDefinicion,
  nueva: CualquierDefinicion,
): Promise<NonNullable<FuncionesDeLaVistaPrevia['planesConTitulares']>> {
  if (vigente.schemaVersion !== 2 && nueva.schemaVersion !== 2) return []
  const a = aV2(vigente)
  const cambios = aV2(nueva).planes.flatMap(p => {
    const previo = planDe(a, p.id)
    if (p.id === 'FREE' || !previo) return []
    const gana = p.features.filter(c => !previo.features.includes(c)).sort()
    const pierde = previo.features.filter(c => !p.features.includes(c)).sort()
    return gana.length || pierde.length ? [{ plan: p.id, gana, pierde }] : []
  })
  if (!cambios.length) return []
  const titulares = await titularesPorPlan(cambios.map(c => c.plan))
  return cambios.map(c => ({ ...c, titulares: titulares.get(c.plan) ?? 0 }))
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

/** Con qué se comparan un cobro y una ranura: el mismo plan, periodo e importe con IVA. */
const llaveDelCobro = (planId: string, periodo: Periodicidad, grossCents: number) =>
  `${planId} ${INTERVALO_DEL_PERIODO[periodo]} ${grossCents}`

/**
 * Cuántos negocios con contratos nuevos hay por cada cobro (`llaveDelCobro`) según su foto, contados en la base. La llave `null` son los
 * que quedan por confirmar: sin foto vigente, o con un cobro del que no se pudo saber el importe. Una sola sentencia: nadie sale dos veces.
 */
async function cobrosDeLosContratosNuevos(ahora = new Date()): Promise<Map<string | null, number>> {
  const filas = await prisma.$queryRaw<{ cobro: string | null; n: number }[]>`
    SELECT fp."cobroPlanId" || ' ' || fp."cobroIntervalo" || ' ' || fp."cobroCents" AS "cobro", COUNT(*)::int AS "n"
      FROM "Venue" v LEFT JOIN "FotoDelPlan" fp ON fp."venueId" = v."id" AND ${fotoVigenteSql(ahora)}
     WHERE v."conContratosNuevos" AND (fp."venueId" IS NULL OR fp."cobroTipo" IS NOT NULL)
     GROUP BY 1`
  return new Map(filas.map(f => [f.cobro, f.n]))
}

/** Los negocios que pagan hoy cada precio vigente: dos consultas que agrupan en la base. */
async function conservanSuPrecio(vigente: CualquierDefinicion): Promise<Pick<VistaPrevia, 'conservanSuPrecio' | 'negociosPorConfirmar'>> {
  const ranuras = ranurasDe(vigente)
  const ids = [...new Set(ranuras.map(r => precioDeLaRanura(vigente, r).stripePriceId).filter((id): id is string => !!id))]
  const grupos = ids.length
    ? await prisma.venueFeature.groupBy({
        by: ['stripePriceId'],
        where: { active: true, stripeSubscriptionId: { not: null }, stripePriceId: { in: ids } },
        _count: { _all: true },
      })
    : []
  const porPrecio = new Map(grupos.map(g => [g.stripePriceId, g._count._all]))
  const nuevos = await cobrosDeLosContratosNuevos()
  const cuenta = (r: RanuraDeLaVersion) => {
    const { stripePriceId: id, grossCents } = precioDeLaRanura(vigente, r)
    return (id ? (porPrecio.get(id) ?? 0) : 0) + (nuevos.get(llaveDelCobro(r.planId, r.periodo, grossCents)) ?? 0)
  }
  const porConfirmar = nuevos.get(null)
  return {
    conservanSuPrecio: Object.fromEntries(ranuras.map(r => [r.ranura, cuenta(r)])),
    ...(porConfirmar ? { negociosPorConfirmar: porConfirmar } : {}),
  }
}

/** La definición de una versión leída por una relación, validada como `ofertaPorId` (rota → 503 `PLAN_NOT_CONFIGURED`). */
function definicionGuardada(versionId: string, definition: unknown): CualquierDefinicion {
  const r = leerDefinicionGuardada(definition)
  if (r.ok) return r.definicion
  // 🚨 a propósito: una versión guardada que no se puede leer es un problema nuestro.
  logger.error('🚨 planOfferPreview: la versión pendiente guardada no es válida', { versionId, motivo: r.motivo })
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
    // A6: también con una v2 vigente (el 409 del editor clásico es sólo al PUBLICAR un cuerpo clásico).
    const vigente = await ofertaVigente()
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
        entrada: entradaClasica(vigente.definition),
        ...(vigente.definition.schemaVersion === 2 ? camposDeLaV2(vigente.definition) : {}),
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
      planesLibresListos: PLANES_LIBRES_LISTOS,
    }
  }
  throw desfasada()
}

/** A6: lo que sólo viaja con una v2 vigente: la entrada del editor de planes libres y la liga de cada plan OCULTO. */
function camposDeLaV2(def: PlanOfferDefinitionV2): Pick<EstadoDeLaOferta['vigente'], 'entradaV2' | 'ligasDeOcultos' | 'ligasDelAlta'> {
  const ligas = def.planes.flatMap(p => (p.ligaToken ? [[p.id, p.ligaToken] as const] : []))
  return {
    entradaV2: { schemaVersion: 2, planes: def.planes.map(entradaDelPlan) },
    ligasDeOcultos: Object.fromEntries(ligas),
    ligasDelAlta: Object.fromEntries(ligas.map(([id, token]) => [id, signupPlanUrl(token)])),
  }
}

/** La entrada del editor clásico: la de la v1; con una v2, sus planes Gratis, Pro y Premium (publicarla da 409: `soloV1`). */
function entradaClasica(def: CualquierDefinicion): PlanOfferInput {
  if (def.schemaVersion === 1) return entradaDesdeDefinicion(def)
  const pagado = (id: PlanPagado) => {
    const p = planDePagoDe(def, id)
    return {
      displayName: p.displayName,
      onSale: p.estado === 'EN_VENTA',
      requiresCard: p.requiresCard,
      trialDays: p.trialDays,
      monthlyNetCents: p.monthly.netCents,
      annualNetCents: p.annual.netCents,
      features: [...p.features],
    }
  }
  const free = planDeLaOferta(def, 'FREE')
  return { FREE: { displayName: free.displayName, features: [...free.features] }, PRO: pagado('PRO'), PREMIUM: pagado('PREMIUM') }
}

/** Lo que publicar haría con esta `entrada`. Valida igual que publicar y NO escribe (tampoco pide el interruptor). */
export async function vistaPreviaDeLaOferta(entrada: unknown): Promise<VistaPrevia> {
  const vigente = await ofertaVigente()
  const nueva = (await leerEntrada(entrada, vigente.definition))(vigente.definition)
  const campanas = await campanasQueBloquean(prisma, vigente.definition, nueva)
  const { preciosNuevos, listasQueSeRecompilan } = await preciosYListasAlPublicar(nueva, vigente.definition)
  const funciones = await funcionesDeLaVistaPrevia(vigente.definition, nueva)
  return {
    cambios: cambiosEntre(vigente.definition, nueva),
    preciosNuevos,
    bloqueos: { campanas: campanas.map(({ motivo: _motivo, ...c }) => c), promociones: await promocionesQueRompe(nueva) },
    ...(await conservanSuPrecio(vigente.definition)),
    problemas: [],
    ...(funciones ? { funciones } : {}),
    ...(listasQueSeRecompilan.length ? { listasQueSeRecompilan } : {}),
  }
}
