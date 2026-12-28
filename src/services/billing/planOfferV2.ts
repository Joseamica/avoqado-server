/**
 * Planes libres (B1, Task A1): la oferta como LISTA de planes (`schemaVersion: 2`), con planes nuevos entre los clásicos.
 *
 * 🔴 Todo lector pasa por `aV2`: la v1 (la de hoy) se lee como tres planes (FREE, PRO, PREMIUM) y una v2 se lee tal cual. Así hay
 * una sola forma por dentro y una v2 publicada nunca truena a quien antes leía `definition.PRO`. Diseño: «Planes libres», §3.1.
 *
 * Este módulo no carga `planOffer.ts` en ejecución (sólo sus tipos): `planOffer.ts` lo importa a él, y un ciclo de módulos dejaría
 * a alguno de los dos a medio cargar. Por eso `brutoDeNeto` vive aquí y `planOffer.ts` lo reexporta.
 */
import { timingSafeEqual } from 'crypto'
import { z } from 'zod'
import type { PlanTier } from '@prisma/client'
import { REPARTO_V1 } from '../access/repartoDePlanes'
import type { OfertaVigente, PlanOfferDefinition, PlanPagado, PrecioDeLaVersion } from './planOffer'

/**
 * El precio con IVA (16 %) de un neto, en centavos. 🔴 Numerador entero: `netCents * 116` es exacto en un `number`;
 * `netCents * 1.16` no lo es (99999 × 1.16 = 115998.83999…).
 */
export function brutoDeNeto(netCents: number): number {
  return Math.round((netCents * 116) / 100)
}

export type EstadoDelPlan = 'EN_VENTA' | 'OCULTO' | 'RETIRADO'

export interface PlanDeLaVersion {
  /** 'FREE' | 'PRO' | 'PREMIUM' o un id nuevo: A-Z, 0-9 y `_`, de 2 a 24, inmutable. Nunca `BASICO` (el Básico híbrido viejo), `NONE` («ningún plan») ni `SUELTO` (las funciones sueltas). */
  id: string
  displayName: string
  /** 0 = Gratis; único y creciente en `planes`. */
  rango: number
  estado: EstadoDelPlan
  features: string[]
  /** `null` = sin límite. */
  usuarios: number | null
  // De pago (todo plan menos FREE los trae; lo exige el esquema):
  monthly?: PrecioDeLaVersion
  annual?: PrecioDeLaVersion
  requiresCard?: boolean
  trialDays?: number
  stripeProductName?: string | null
  /** Sólo OCULTO; lo genera el SERVIDOR. */
  ligaToken?: string
}

export interface PlanOfferDefinitionV2 {
  schemaVersion: 2
  /** Ordenados por `rango`; incluye los retirados (un plan nunca se borra). */
  planes: PlanDeLaVersion[]
}

export type CualquierDefinicion = PlanOfferDefinition | PlanOfferDefinitionV2

/** Un plan de pago de una versión: con precio y términos (toda v1 y toda v2 que pasó el esquema los traen). */
export interface PlanDePagoDeLaVersion extends PlanDeLaVersion {
  monthly: PrecioDeLaVersion
  annual: PrecioDeLaVersion
  requiresCard: boolean
  trialDays: number
}

/** El tope de usuarios del plan Gratis de hoy (`FREE_TIER_SEAT_CAP`; una prueba exige que coincidan). Aquí sin importar el servicio. */
const USUARIOS_DE_GRATIS_V1 = 2

/** Los planes que toda versión trae: las apps viejas y los registros de hoy los nombran. */
export const PLANES_CLASICOS = ['FREE', 'PRO', 'PREMIUM'] as const

// ---------------------------------------------------------------------------------------------------------------------
// El esquema guardado (forma; las reglas de publicar las dice la validación del editor)
// ---------------------------------------------------------------------------------------------------------------------

const CAMPO_DESCONOCIDO = 'Trae un campo que no se conoce.'
// La regla acordada (plan de planes libres): una mayúscula al inicio y luego mayúsculas, dígitos o guion bajo, de 2 a 24 caracteres
// (Codex código r1 #11: la versión más estricta rechazaba ids válidos). Que un `_` al final o doble dé un slug de lista aceptable lo
// resuelve la reserva de identidades de lista (E2), no este patrón. `BASICO`, `NONE` y `SUELTO` los rechaza el esquema aparte.
export const ID_DE_PLAN = /^[A-Z][A-Z0-9_]{1,23}$/
const CODIGO_DE_FUNCION = /^[A-Z][A-Z0-9_]{0,63}$/
const PERIODICIDADES = ['monthly', 'annual'] as const

const entero = (mensaje: string) => z.number({ invalid_type_error: mensaje, required_error: mensaje }).int(mensaje)

const precioGuardado = z
  .object({
    netCents: entero('El precio sin IVA debe ser un número entero de centavos.').positive('El precio sin IVA debe ser mayor que cero.'),
    grossCents: entero('El precio con IVA debe ser un número entero de centavos.').positive('El precio con IVA debe ser mayor que cero.'),
    stripePriceId: z
      .string({ invalid_type_error: 'El precio de Stripe debe ser texto.' })
      .min(1, 'El precio de Stripe no puede estar vacío.')
      .nullable(),
  })
  .strict(CAMPO_DESCONOCIDO)

const planGuardado = z
  .object({
    id: z
      .string({ required_error: 'Falta el id del plan.', invalid_type_error: 'El id del plan debe ser texto.' })
      .regex(ID_DE_PLAN, 'El id del plan no es válido.')
      .refine(id => id !== 'BASICO', 'El id BASICO está reservado.')
      .refine(id => id !== 'NONE', 'El id NONE está reservado.')
      .refine(id => id !== 'SUELTO', 'El id SUELTO está reservado.'),
    displayName: z
      .string({ required_error: 'Falta el nombre.', invalid_type_error: 'El nombre debe ser texto.' })
      .min(1, 'El nombre no puede estar vacío.'),
    rango: entero('El rango debe ser un número entero.').min(0, 'El rango no puede ser negativo.'),
    estado: z.enum(['EN_VENTA', 'OCULTO', 'RETIRADO'], { errorMap: () => ({ message: 'El estado del plan no es válido.' }) }),
    features: z
      .array(
        z
          .string({ invalid_type_error: 'Cada función debe ser un código de texto.' })
          .regex(CODIGO_DE_FUNCION, 'Un código de función no es válido.'),
        {
          required_error: 'Faltan las funciones del plan.',
          invalid_type_error: 'Las funciones deben ser una lista.',
        },
      )
      .refine(lista => new Set(lista).size === lista.length, 'Hay funciones repetidas en la lista.'),
    usuarios: entero('Los usuarios deben ser un número entero.').positive('Los usuarios deben ser mayor que cero.').nullable(),
    monthly: precioGuardado.optional(),
    annual: precioGuardado.optional(),
    requiresCard: z.boolean({ invalid_type_error: 'Si pide tarjeta debe ser sí o no.' }).optional(),
    trialDays: entero('Los días de prueba deben ser un número entero.').min(0, 'Los días de prueba no pueden ser negativos.').optional(),
    stripeProductName: z
      .string({ invalid_type_error: 'El nombre del producto debe ser texto.' })
      .min(1, 'El nombre del producto no puede estar vacío.')
      .nullable()
      .optional(),
    ligaToken: z.string({ invalid_type_error: 'La liga debe ser texto.' }).min(1, 'La liga no puede estar vacía.').optional(),
  })
  .strict(CAMPO_DESCONOCIDO)
  .superRefine((plan, ctx) => {
    for (const periodicidad of PERIODICIDADES) {
      const precio = plan[periodicidad]
      // 🔴 El bruto se cobra y el neto se anuncia: si no son el mismo precio, la versión miente y no se vende con ella.
      if (precio && precio.grossCents !== brutoDeNeto(precio.netCents)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [periodicidad, 'grossCents'],
          message: 'El precio con IVA no corresponde al precio sin IVA.',
        })
      }
    }
    if (plan.id === 'FREE') return
    for (const campo of ['monthly', 'annual', 'requiresCard', 'trialDays'] as const) {
      if (plan[campo] === undefined)
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [campo], message: 'A un plan de pago le falta su precio o sus términos.' })
    }
  })

/** La definición v2 GUARDADA (lo que vive en `PlanOfferVersion.definition` con `schemaVersion: 2`). */
export const planOfferDefinitionV2: z.ZodType<PlanOfferDefinitionV2> = z
  .object({
    schemaVersion: z.literal(2, { errorMap: () => ({ message: 'Versión de formato desconocida.' }) }),
    planes: z.array(planGuardado, { required_error: 'Faltan los planes.', invalid_type_error: 'Los planes deben ser una lista.' }),
  })
  .strict(CAMPO_DESCONOCIDO)
  .superRefine((def, ctx) => {
    // Lo que todo lector da por hecho: ids únicos, los tres clásicos presentes y los rangos en orden creciente.
    const ids = def.planes.map(p => p.id)
    def.planes.forEach((p, i) => {
      if (ids.indexOf(p.id) !== i)
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['planes', i, 'id'], message: `El plan ${p.id} está dos veces.` })
      if (i > 0 && p.rango <= def.planes[i - 1].rango)
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['planes', i, 'rango'],
          message: 'Los planes van ordenados por rango, sin repetir.',
        })
    })
    for (const id of PLANES_CLASICOS) {
      if (!ids.includes(id)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['planes'], message: `Falta el plan ${id}.` })
    }
  })

// ---------------------------------------------------------------------------------------------------------------------
// La lectura
// ---------------------------------------------------------------------------------------------------------------------

/**
 * La definición como v2. Una v2 sale tal cual (la misma referencia); una v1, como tres planes: FREE (rango 0, el tope de usuarios de
 * Gratis), PRO (1) y PREMIUM (2) sin límite, `onSale ? EN_VENTA : RETIRADO`, y sus funciones guardadas o las de `REPARTO_V1`.
 */
export function aV2(def: CualquierDefinicion): PlanOfferDefinitionV2 {
  if (def.schemaVersion === 2) return def
  const pagado = (tier: PlanPagado, rango: number): PlanDePagoDeLaVersion => {
    const p = def[tier]
    return {
      id: tier,
      displayName: p.displayName,
      rango,
      estado: p.onSale ? 'EN_VENTA' : 'RETIRADO',
      features: [...(p.features ?? REPARTO_V1[tier])],
      usuarios: null,
      monthly: p.monthly,
      annual: p.annual,
      requiresCard: p.requiresCard,
      trialDays: p.trialDays,
      stripeProductName: p.stripeProductName,
    }
  }
  return {
    schemaVersion: 2,
    planes: [
      {
        id: 'FREE',
        displayName: def.FREE.displayName,
        rango: 0,
        estado: 'EN_VENTA',
        features: [...(def.FREE.features ?? REPARTO_V1.FREE)],
        usuarios: USUARIOS_DE_GRATIS_V1,
      },
      pagado('PRO', 1),
      pagado('PREMIUM', 2),
    ],
  }
}

export function planDe(def: PlanOfferDefinitionV2, id: string): PlanDeLaVersion | undefined {
  return def.planes.find(p => p.id === id)
}

/** Un plan que la versión tiene que traer (FREE, PRO y PREMIUM siempre están). Si falta, es un error nuestro: nunca un plan vacío. */
export function planDeLaOferta(def: CualquierDefinicion, id: string): PlanDeLaVersion {
  const plan = planDe(aV2(def), id)
  if (!plan) throw new Error(`planOfferV2: la versión no trae el plan ${id}`)
  return plan
}

/** Un plan de pago con su precio y sus términos (el esquema los exige a todo plan que no es FREE). */
export function planDePagoDe(def: CualquierDefinicion, id: string): PlanDePagoDeLaVersion {
  const plan = planDeLaOferta(def, id)
  if (!plan.monthly || !plan.annual || plan.requiresCard === undefined || plan.trialDays === undefined) {
    throw new Error(`planOfferV2: el plan ${id} no trae su precio o sus términos`)
  }
  return plan as PlanDePagoDeLaVersion
}

type TierClasico = 'FREE' | 'PRO' | 'PREMIUM'

/** El plan clásico (FREE, PRO o PREMIUM) de rango más alto que no pasa del rango del plan dado. */
export function baseTierDelPlan(plan: Pick<PlanDeLaVersion, 'rango'>, planes: PlanDeLaVersion[]): TierClasico {
  let base: TierClasico = 'FREE'
  let rangoBase = -1
  for (const p of planes) {
    if ((PLANES_CLASICOS as readonly string[]).includes(p.id) && p.rango <= plan.rango && p.rango > rangoBase) {
      base = p.id as TierClasico
      rangoBase = p.rango
    }
  }
  return base
}

/** (R5) El plan clásico más alto cuyas funciones de `REPARTO_V1` están TODAS en el contrato: lo que ven las apps viejas. */
export function tierParaAppsViejas(featureCodes: readonly string[]): TierClasico {
  const tiene = new Set(featureCodes)
  if (REPARTO_V1.PREMIUM.every(c => tiene.has(c))) return 'PREMIUM'
  if (REPARTO_V1.PRO.every(c => tiene.has(c))) return 'PRO'
  return 'FREE'
}

/** En Prisma el enum dice `GRATIS`, no `FREE`: se traduce al escribir `Venue.planTier`. */
export function aPlanTierDeVenue(t: TierClasico): PlanTier {
  return t === 'FREE' ? 'GRATIS' : t
}

/** A7: lo que oye quien pide un plan que la vigente no vende (OCULTO sin su liga, RETIRADO, o un id que no trae). */
export const MENSAJE_PLAN_FUERA_DE_VENTA = 'Este plan no está disponible por ahora. Escríbenos'

export type DisponibleParaVender = { ok: true } | { ok: false; codigo: 'PLAN_FUERA_DE_VENTA'; mensaje: string }

const mismaLiga = (a: string, b: string) => {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

/**
 * A7: ¿se le puede vender `planId` con la vigente? La vigente manda (decisión 8): EN_VENTA pasa; OCULTO sólo con SU liga de hoy (una
 * rotada ya no es la suya); RETIRADO nunca. `conPruebaVigente`: el negocio tiene una prueba vigente de ESE plan, y un plan OCULTO o
 * RETIRADO no le cierra lo que ya tiene. Pura: quien llama decide la prueba (lee la base) y sólo la usa con una v2.
 */
export function planDisponibleParaVender(
  vigente: OfertaVigente,
  planId: string,
  ligaToken?: string,
  o: { conPruebaVigente?: boolean } = {},
): DisponibleParaVender {
  const plan = planDe(aV2(vigente.definition), planId)
  if (plan?.estado === 'EN_VENTA') return { ok: true }
  if (plan && o.conPruebaVigente) return { ok: true }
  if (plan?.estado === 'OCULTO' && ligaToken && plan.ligaToken && mismaLiga(ligaToken, plan.ligaToken)) return { ok: true }
  return { ok: false, codigo: 'PLAN_FUERA_DE_VENTA', mensaje: MENSAJE_PLAN_FUERA_DE_VENTA }
}

/**
 * A7: la liga de `?liga=` o la del alta, sólo si tiene la forma con que se generan (base64url; el comprobante tope 64). La del alta se guarda
 * con la cuenta y Postgres no acepta cualquier texto en un JSON: un `\u0000` tumbaba el alta con un 500.
 */
export function ligaDeLaPeticion(valor: unknown): string | undefined {
  return typeof valor === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(valor) ? valor : undefined
}

/** A7: lo que `data.plan` agrega con una v2 vigente (spec §3.5). */
export interface VistaDelPlanV2 {
  planId: string
  planName: string
  /** Los planes a la venta, y el del negocio aunque ya no lo esté, por rango. */
  planLadder: { id: string; nombre: string; rango: number }[]
  /** Cada código → el id del primer plan a la venta (por rango) que lo trae; 'NONE' = ninguno (la app no cae a su mapa fijo). */
  planFeaturePlans: Record<string, string>
}

/** A7: `null` con la v1 (o una versión del editor en forma v1): `data.plan` no cambia. Nunca expone ligas ni precios de Stripe. */
export function vistaDelPlanV2(
  definition: CualquierDefinicion,
  planId: string,
  codigos: readonly string[],
  /**
   * Ola r5 (E, coherencia r3 #4): los planes pagados como la compra se los vende a ESTE negocio (`planesComoSeLeVenden`: el suyo en la
   * versión de su contrato). Sin ellos, los EN_VENTA de la vigente, como antes.
   */
  comoSeLeVenden?: readonly PlanDeLaVersion[],
): VistaDelPlanV2 | null {
  if (definition.schemaVersion !== 2) return null
  const planes = [...definition.planes].sort((a, b) => a.rango - b.rango)
  const enVenta = comoSeLeVenden
    ? [...planes.filter(p => p.rango <= 0 && p.estado === 'EN_VENTA'), ...comoSeLeVenden]
    : planes.filter(p => p.estado === 'EN_VENTA')
  return {
    planId,
    planName: planes.find(p => p.id === planId)?.displayName ?? planId,
    // Codex D1 código r2 #4: también lo que la compra le vende a ESTE negocio aunque ya no esté a la venta (lo suyo por renovar, con el
    // nombre de la versión de su contrato), para que todo plan de `planFeaturePlans` esté en la escalera. Lo que ya estaba no cambia.
    // Codex b3 r1 #4: lo que se le vende va PRIMERO, para que un plan que la vigente renombró diga el nombre que la compra le vende.
    planLadder: [...(comoSeLeVenden ?? []), ...planes.filter(p => p.estado === 'EN_VENTA' || p.id === planId)]
      .filter((p, i, todos) => todos.findIndex(q => q.id === p.id) === i)
      .sort((a, b) => a.rango - b.rango)
      .map(p => ({ id: p.id, nombre: p.displayName, rango: p.rango })),
    planFeaturePlans: Object.fromEntries(codigos.map(c => [c, enVenta.find(p => p.features.includes(c))?.id ?? 'NONE'])),
  }
}

/**
 * A7: «Tu plan» y el MCP con una v2 vigente (la que YA leyó quien llama; `getPlanState` no lee la oferta, ver su tope B4): el plan
 * por su id y con el nombre de la vigente. Con la v1 o sin vigente, el estado tal cual (sin `planId`).
 * El tier de lo que el negocio paga (`origin.tier`, p. ej. el contrato híbrido que cobra) gana sobre `planTier`, que puede venir de
 * una fila clásica ya apagada que la entrega conserva (Codex código r2 #4); sin fila de plan, también es ese (Codex código r1 #9).
 * Con `origin.kind: 'NONE'` nada cobra ni da acceso (una cortesía, demo o prueba vigente es `COMP` y conserva su tier): el plan es
 * Gratis, aunque `planTier` siga contando la fila de un Pro ya cancelado (Codex código r3 #3); salvo un negocio grandfathered o con el
 * Básico contratado (la misma regla que la oferta del Básico en `planState.service.ts`): ninguno está en Gratis y el lector de
 * `origin` no ve el Básico, así que `planId: null` (Codex código r4, E10). Sin `origin` ni plan, `planId: null`.
 */
export function conElPlanDeLaV2<
  T extends {
    planTier: string | null
    planName: string | null
    origin?: { kind?: string; tier: string | null } | null
    grandfathered?: boolean
    basicPlan?: unknown
    planId?: string | null
  },
>(estado: T, vigente: { definition: CualquierDefinicion } | null): T & { planId?: string | null } {
  // B4 (r4 #2): si `getPlanState` ya resolvió el plan (un contrato nuevo manda), se respeta tal cual con su nombre.
  if (typeof estado.planId === 'string') return estado
  const definition = vigente?.definition
  if (definition?.schemaVersion !== 2) return estado
  const nadaCobra = estado.origin?.kind === 'NONE'
  if (nadaCobra && (estado.grandfathered || estado.basicPlan)) return { ...estado, planId: null }
  const id = nadaCobra ? 'FREE' : (estado.origin?.tier ?? (estado.planTier === 'GRATIS' ? 'FREE' : estado.planTier) ?? null)
  if (!id) return { ...estado, planId: null }
  return { ...estado, planId: id, planName: definition.planes.find(p => p.id === id)?.displayName ?? estado.planName }
}
