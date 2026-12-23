/**
 * Planes editables (B1): la oferta de los planes como VERSIONES inmutables.
 *
 * Una versión dice, por plan, su nombre, si está en venta, si la prueba pide tarjeta, cuántos días dura y el precio mensual
 * y anual (sin IVA, con IVA y el `priceId` de Stripe de cada uno). Un solo puntero (`PlanOfferPointer`, `id = 'vigente'`)
 * dice cuál rige. Diseño: «Planes editables», §10-§15 (docs del workspace).
 *
 * 🔴 Tres reglas que no se negocian aquí:
 * 1. **Sin versión, el respaldo.** Sin puntero o sin vigente, la oferta es lo de hoy (las constantes de
 *    `planPricing.constants.ts`), con el número 1. Eso es exactamente B0.
 * 2. **Una versión guardada rota es un 503, nunca el respaldo.** Si la vigente no pasa el esquema, cobrar «lo de hoy» encima
 *    de una oferta publicada cobraría otro precio del que se anunció. Se detiene todo con `PLAN_NOT_CONFIGURED`.
 * 3. **La v1 no cambia el camino del cobro.** La v1 es una foto de lo de hoy; con ella (o sin versiones) se sigue cobrando
 *    por la llave del plan, como B0. Sólo una versión publicada por el editor (número 2 o más) cobra con sus `priceId`:
 *    eso es `versionQueCobra()`.
 *
 * 🔴 Sin caché: cada lectura va a la base. El precio que se cobra no puede venir de una copia vieja en memoria.
 *
 * Dinero: centavos enteros CON IVA (excepción declarada de `critical-warnings.md`: cada uno ES un `unit_amount` de Stripe).
 */
import { z } from 'zod'
import type { PlanOfferVersionStatus, Prisma, PrismaClient } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import logger from '../../config/logger'
import AppError, { ConflictError, NotFoundError } from '../../errors/AppError'
import { nombreQueElBotPuedeDecir } from '../support/data/planText'
import { STANDARD_PLAN_GROSS_CENTS, STANDARD_PLAN_NET_CENTS, TRIAL_DAYS } from '../access/planPricing.constants'
import { CODIGOS_EDITABLES, REPARTO_V1, type PlanTier, type RepartoDePlanes } from '../access/repartoDePlanes'
import { HYBRID_DEPENDENCIES } from '../launchCampaigns/hybridDependencies'
import { FEATURE_CATALOG } from '../../config/featureCatalog'
import { FUNCIONES_EDITABLES_LISTAS } from './funcionesListas'
import { PLANES_LIBRES_LISTOS } from './planesLibresListos'
import {
  aV2,
  brutoDeNeto,
  planDeLaOferta,
  planDePagoDe,
  planOfferDefinitionV2,
  type CualquierDefinicion,
  type PlanDeLaVersion,
} from './planOfferV2'

export { brutoDeNeto }

export type PlanPagado = 'PRO' | 'PREMIUM'
export type Periodicidad = 'monthly' | 'annual'
/** El `Feature.code` del plan pagado (el de las filas de `VenueFeature` y de `PlanTierCode`). */
export function codigoDelPlan(tier: PlanPagado): 'PLAN_PRO' | 'PLAN_PREMIUM' {
  return tier === 'PRO' ? 'PLAN_PRO' : 'PLAN_PREMIUM'
}

export const MENSAJE_PLAN_NO_CONFIGURADO =
  'No pudimos activar tu plan por un problema nuestro de configuración. No se te cobró nada. Escríbenos y lo resolvemos.'

export type Ranura = `${PlanPagado}:${Periodicidad}`

type Db = Prisma.TransactionClient | PrismaClient

const PLANES_PAGADOS: readonly PlanPagado[] = ['PRO', 'PREMIUM']
const PERIODICIDADES: readonly Periodicidad[] = ['monthly', 'annual']
const CAMPO_DEL_NETO: Record<Periodicidad, 'monthlyNetCents' | 'annualNetCents'> = {
  monthly: 'monthlyNetCents',
  annual: 'annualNetCents',
}

/** El renglón único del puntero. */
const PUNTERO_ID = 'vigente'

// ---------------------------------------------------------------------------------------------------------------------
// El dinero
// ---------------------------------------------------------------------------------------------------------------------

/** Mínimo de Stripe para un precio: $10.00 con IVA. */
export const BRUTO_MINIMO_CENTS = 1000
/** Máximo del híbrido para un precio: $100,000.00 con IVA. */
export const BRUTO_MAXIMO_CENTS = 10_000_000

// `brutoDeNeto` (el precio con IVA de un neto) vive en `planOfferV2.ts` y se reexporta arriba: ese módulo lo usa en su esquema y no
// puede cargar éste (ciclo).

// ---------------------------------------------------------------------------------------------------------------------
// Las formas
// ---------------------------------------------------------------------------------------------------------------------

export interface PrecioDeLaVersion {
  netCents: number
  grossCents: number
  stripePriceId: string | null
}

export interface PlanPagadoDeLaVersion {
  displayName: string
  onSale: boolean
  requiresCard: boolean
  trialDays: number
  monthly: PrecioDeLaVersion
  annual: PrecioDeLaVersion
  /** El nombre que el producto de Stripe debe llevar. `null` = el que ya tenga (la v1 no renombra nada). */
  stripeProductName: string | null
  /** Las funciones del plan (códigos). Opcional: una versión sin ellas sigue valiendo. */
  features?: string[]
}

export interface PlanOfferDefinition {
  schemaVersion: 1
  FREE: { displayName: string; features?: string[] }
  PRO: PlanPagadoDeLaVersion
  PREMIUM: PlanPagadoDeLaVersion
}

export interface EntradaDelPlan {
  displayName: string
  onSale: boolean
  requiresCard: boolean
  trialDays: number
  monthlyNetCents: number
  annualNetCents: number
}

/** Lo que escribe el founder: precios SIN IVA. FREE sólo tiene nombre. `features` opcional: si falta, se usa la de la vigente. */
export interface PlanOfferInput {
  FREE: { displayName: string; features?: string[] }
  PRO: EntradaDelPlan & { features?: string[] }
  PREMIUM: EntradaDelPlan & { features?: string[] }
}

export const CAMPO_DESCONOCIDO = 'Trae un campo que no se conoce.'
const mayuscula = (campo: string) => `${campo[0].toUpperCase()}${campo.slice(1)}`
export const texto = (campo: string) =>
  z.string({ required_error: `Falta ${campo}.`, invalid_type_error: `${mayuscula(campo)} debe ser texto.` })
export const siNo = (campo: string) =>
  z.boolean({ required_error: `Falta ${campo}.`, invalid_type_error: `${mayuscula(campo)} debe ser sí o no.` })
export const centavos = (campo: string) =>
  z
    .number({ required_error: `Falta ${campo}.`, invalid_type_error: `${mayuscula(campo)} debe ser un número.` })
    .int(`${mayuscula(campo)} debe ser un número entero de centavos.`)
    .positive(`${mayuscula(campo)} debe ser mayor que cero.`)
export const dias = () =>
  z
    .number({ required_error: 'Faltan los días de prueba.', invalid_type_error: 'Los días de prueba deben ser un número.' })
    .int('Los días de prueba deben ser un número entero.')
    .min(0, 'Los días de prueba no pueden ser negativos.')

const precioGuardado = z
  .object({
    netCents: centavos('el precio sin IVA'),
    grossCents: centavos('el precio con IVA'),
    stripePriceId: texto('el precio de Stripe').min(1, 'El precio de Stripe no puede estar vacío.').nullable(),
  })
  .strict(CAMPO_DESCONOCIDO)

const CODIGO_DE_FUNCION = /^[A-Z][A-Z0-9_]{0,63}$/
const funcionesGuardadas = z
  .array(
    z
      .string({ invalid_type_error: 'Cada función debe ser un código de texto.' })
      .regex(CODIGO_DE_FUNCION, 'Un código de función no es válido.'),
    {
      invalid_type_error: 'Las funciones deben ser una lista.',
    },
  )
  .refine(lista => new Set(lista).size === lista.length, 'Hay funciones repetidas en la lista.')
  .optional()

const planGuardado = z
  .object({
    displayName: texto('el nombre').min(1, 'El nombre no puede estar vacío.'),
    onSale: siNo('si está en venta'),
    requiresCard: siNo('si pide tarjeta'),
    trialDays: dias(),
    monthly: precioGuardado,
    annual: precioGuardado,
    stripeProductName: texto('el nombre del producto').min(1, 'El nombre del producto no puede estar vacío.').nullable(),
    features: funcionesGuardadas,
  })
  .strict(CAMPO_DESCONOCIDO)
  .superRefine((plan, ctx) => {
    // 🔴 El bruto se cobra y el neto se anuncia: si no son el mismo precio, la versión miente y no se vende con ella.
    for (const periodicidad of PERIODICIDADES) {
      if (plan[periodicidad].grossCents !== brutoDeNeto(plan[periodicidad].netCents)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [periodicidad, 'grossCents'],
          message: 'El precio con IVA no corresponde al precio sin IVA.',
        })
      }
    }
  })

/** La definición GUARDADA de una versión (lo que vive en `PlanOfferVersion.definition`). */
export const planOfferDefinition: z.ZodType<PlanOfferDefinition> = z
  .object({
    schemaVersion: z.literal(1, { errorMap: () => ({ message: 'Versión de formato desconocida.' }) }),
    FREE: z
      .object({ displayName: texto('el nombre').min(1, 'El nombre no puede estar vacío.'), features: funcionesGuardadas })
      .strict(CAMPO_DESCONOCIDO),
    PRO: planGuardado,
    PREMIUM: planGuardado,
  })
  .strict(CAMPO_DESCONOCIDO)

const entradaDelPlan = z
  .object({
    displayName: texto('el nombre'),
    onSale: siNo('si está en venta'),
    requiresCard: siNo('si pide tarjeta'),
    trialDays: dias(),
    monthlyNetCents: centavos('el precio mensual sin IVA'),
    annualNetCents: centavos('el precio anual sin IVA'),
    features: z
      .array(z.string({ invalid_type_error: 'Cada función debe ser un código de texto.' }), {
        invalid_type_error: 'Las funciones deben ser una lista.',
      })
      .optional(),
  })
  .strict(CAMPO_DESCONOCIDO)

/** La ENTRADA del founder (forma; las reglas de negocio las dice `problemasDeLaOferta`). */
export const planOfferInput: z.ZodType<PlanOfferInput> = z
  .object({
    FREE: z
      .object({
        displayName: texto('el nombre'),
        features: z.array(z.string({ invalid_type_error: 'Cada función debe ser un código de texto.' })).optional(),
      })
      .strict(CAMPO_DESCONOCIDO),
    PRO: entradaDelPlan,
    PREMIUM: entradaDelPlan,
  })
  .strict(CAMPO_DESCONOCIDO)

// ---------------------------------------------------------------------------------------------------------------------
// Las reglas de la oferta
// ---------------------------------------------------------------------------------------------------------------------

// La regla del diseño, literal (el `\-` no hace falta, pero así se lee igual que en el plan).
// eslint-disable-next-line no-useless-escape
const NOMBRE_VALIDO = /^[\p{L}\p{N}][\p{L}\p{N} .+\-]*$/u

/**
 * Lo que está mal en una entrada (vacío = se puede publicar). Cada problema lleva la ruta del campo, para que la pantalla
 * lo pinte junto a él.
 * - Prueba: con tarjeta, 0 días (paga hoy) o de 10 a 90 (así siempre hay un aviso previo del job diario); sin tarjeta, de
 *   1 a 90.
 * - Precio: con IVA, entre $10.00 (mínimo de Stripe) y $100,000.00 (máximo del híbrido), en cada periodicidad.
 * - Nombres: recortados, de 2 a 24 caracteres, letras, números, espacios y `. + -` (empezando con letra o número), que el
 *   asistente de WhatsApp pueda decir (`nombreQueElBotPuedeDecir`: sin precios, monedas, «IVA», números largos, ligas ni correos), y los
 *   tres distintos sin importar mayúsculas (el repetido se señala en el segundo).
 */
export function problemasDeLaOferta(
  entrada: PlanOfferInput,
  vigente: PlanOfferDefinition = ofertaDeRespaldo(), // los llamadores de producción pasan la vigente REAL
): { path: string; message: string }[] {
  // Una vigente que trae una función retirada de la venta no deja publicar nada, sea cual sea la entrada (founder, «A»): el
  // aviso va solo, porque el SUPERADMIN pinta un mensaje por campo y otro lo taparía.
  const retirada = problemaDeRetiradas(vigente, 'vigente')
  if (retirada) return [retirada]

  const problemas: { path: string; message: string }[] = []

  const vistos = new Set<string>()
  for (const plan of ['FREE', 'PRO', 'PREMIUM'] as const) {
    const path = `${plan}.displayName`
    const nombre = entrada[plan].displayName.trim()
    const problema = problemaDelNombre(nombre)
    if (problema) {
      problemas.push({ path, message: problema })
      continue
    }
    const clave = nombre.toLocaleLowerCase('es-MX')
    if (vistos.has(clave)) problemas.push({ path, message: `Ya hay otro plan que se llama «${nombre}».` })
    vistos.add(clave)
  }

  for (const plan of PLANES_PAGADOS) {
    const prueba = problemaDeLaPrueba(entrada[plan].requiresCard, entrada[plan].trialDays)
    if (prueba) problemas.push({ path: `${plan}.trialDays`, message: prueba })
    for (const periodicidad of PERIODICIDADES) {
      const campo = CAMPO_DEL_NETO[periodicidad]
      const precio = problemaDelPrecio(entrada[plan][campo])
      if (precio) problemas.push({ path: `${plan}.${campo}`, message: precio })
    }
  }

  problemas.push(...problemasDeLasFunciones(entrada, vigente))
  return problemas
}

/** Lo que está mal en un nombre visible de plan (recortado), o `null`. Las reglas de `problemasDeLaOferta`, para la v1 y la v2. */
export function problemaDelNombre(displayName: string): string | null {
  const nombre = displayName.trim()
  const largo = [...nombre].length
  if (largo < 2 || largo > 24) return 'El nombre debe tener de 2 a 24 caracteres.'
  if (!NOMBRE_VALIDO.test(nombre))
    return 'El nombre sólo lleva letras, números, espacios y los signos . + - , y empieza con una letra o un número.'
  // B4: ni HTML en un correo (`< > & "`), ni un nombre que el asistente de WhatsApp no podría decir (mismo camino que el bot)
  if (/[<>&"]/.test(nombre) || !nombreQueElBotPuedeDecir(nombre))
    return 'Este nombre no lo puede decir el asistente de WhatsApp: quita precios, monedas, «IVA», números largos, ligas o correos.'
  return null
}

/** Con tarjeta, 0 días (paga hoy) o de 10 a 90; sin tarjeta, de 1 a 90. `null` si vale. */
export function problemaDeLaPrueba(requiresCard: boolean, trialDays: number): string | null {
  const diasValidos = requiresCard ? trialDays === 0 || (trialDays >= 10 && trialDays <= 90) : trialDays >= 1 && trialDays <= 90
  if (Number.isInteger(trialDays) && diasValidos) return null
  return requiresCard ? 'Con tarjeta, la prueba es de 0 días (paga hoy) o de 10 a 90 días.' : 'Sin tarjeta, la prueba es de 1 a 90 días.'
}

/** Un neto (sin IVA, centavos) cuyo precio con IVA queda entre $10.00 y $100,000.00. `null` si vale. */
export function problemaDelPrecio(netCents: number): string | null {
  const bruto = brutoDeNeto(netCents)
  return !Number.isInteger(netCents) || netCents <= 0 || bruto < BRUTO_MINIMO_CENTS || bruto > BRUTO_MAXIMO_CENTS
    ? 'Con IVA, el precio debe quedar entre $10.00 y $100,000.00.'
    : null
}

const TIERS: readonly PlanTier[] = ['FREE', 'PRO', 'PREMIUM']
const mismoConjunto = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every(c => b.includes(c))

/** Las funciones de cada plan de una entrada: la que trae, o la de la vigente. */
function listasDeLaEntrada(entrada: PlanOfferInput, vigente: PlanOfferDefinition): RepartoDePlanes {
  const base = repartoDeDefinicion(vigente)
  return {
    FREE: entrada.FREE.features ?? base.FREE,
    PRO: entrada.PRO.features ?? base.PRO,
    PREMIUM: entrada.PREMIUM.features ?? base.PREMIUM,
  }
}

/**
 * Las funciones que una versión trae en sus listas y que ya se retiraron de la venta (dejaron de ser editables), cada una en el
 * plan más bajo que la trae, como UN aviso en el campo de ese plan. `vigente`: lo que ve quien publica; `pendiente`: al reintentar.
 */
export function problemaDeRetiradas(def: CualquierDefinicion, cual: 'vigente' | 'pendiente'): { path: string; message: string } | null {
  // Por rango: con una v1, Gratis, Pro y Premium (los rangos 0, 1 y 2 de `aV2`), como siempre.
  const planes = [...aV2(def).planes].sort((a, b) => a.rango - b.rango)
  const dondeEsta = new Map<string, PlanDeLaVersion>()
  for (const plan of planes)
    for (const code of plan.features) if (!CODIGOS_EDITABLES.includes(code) && !dondeEsta.has(code)) dondeEsta.set(code, plan)
  if (dondeEsta.size === 0) return null
  const partes = [...dondeEsta].map(
    ([code, plan]) => `«${FEATURE_CATALOG.find(e => e.featureCode === code)?.name ?? code}» en ${plan.displayName}`,
  )
  const trae = partes.length === 1 ? partes[0] : `${partes.slice(0, -1).join(', ')} y ${partes[partes.length - 1]}`
  const una = partes.length === 1
  const retirada = una ? 'esa función ya se retiró de la venta' : 'esas funciones ya se retiraron de la venta'
  const message =
    cual === 'vigente'
      ? `No se puede publicar: la versión actual de los planes trae ${trae}, y ${retirada}. Pídele a ingeniería que ${una ? 'la' : 'las'} ` +
        'saque de los planes; mientras tanto no se puede publicar ningún cambio, ni siquiera de precio.'
      : `No se puede terminar de publicar: esta versión trae ${trae}, y ${retirada}. Descártala; si la versión actual también ` +
        `${una ? 'la' : 'las'} trae, pídele a ingeniería que ${una ? 'la' : 'las'} saque de los planes.`
  // La v2 nombra cada plan por su id dentro de `planes` (la misma ruta que `problemasDeLaOfertaV2`).
  return { path: `${def.schemaVersion === 2 ? 'planes.' : ''}${[...dondeEsta.values()][0].id}.features`, message }
}

/** Lo que está mal en la lista de funciones de UN plan: funciones que no se venden en un plan, repetidas y dependencias. */
export function problemasDeLaLista(lista: readonly string[]): string[] {
  const mensajes: string[] = []
  for (const code of new Set(lista.filter(c => !CODIGOS_EDITABLES.includes(c)))) {
    // Con su nombre y qué hacer: «Revisar y reintentar» del SUPERADMIN llega aquí con una pendiente que la trae (Codex r4).
    const nombre = FEATURE_CATALOG.find(e => e.featureCode === code)?.name
    mensajes.push(
      nombre
        ? `«${nombre}» no se puede poner en un plan: quítala o, si esta versión quedó a medias, descártala.`
        : `Esta función no se puede poner en un plan: ${code}.`,
    )
  }
  for (const code of new Set(lista.filter((c, i) => lista.indexOf(c) !== i))) mensajes.push(`${code} está dos veces.`)
  for (const code of lista) {
    if (!CODIGOS_EDITABLES.includes(code)) continue
    for (const dep of Object.prototype.hasOwnProperty.call(HYBRID_DEPENDENCIES, code) ? HYBRID_DEPENDENCIES[code] : []) {
      if (!lista.includes(dep)) mensajes.push(`${code} necesita ${dep} en el mismo plan.`)
    }
  }
  return mensajes
}

function problemasDeLasFunciones(entrada: PlanOfferInput, vigente: PlanOfferDefinition): { path: string; message: string }[] {
  const problemas: { path: string; message: string }[] = []
  const listas = listasDeLaEntrada(entrada, vigente)
  const base = repartoDeDefinicion(vigente)
  for (const tier of TIERS) {
    for (const message of problemasDeLaLista(listas[tier])) problemas.push({ path: `${tier}.features`, message })
  }
  const faltantes = (menor: readonly string[], mayor: readonly string[]) => [...new Set(menor.filter(c => !mayor.includes(c)))].sort()
  const gratis = faltantes(listas.FREE, listas.PRO)
  if (gratis.length)
    problemas.push({ path: 'FREE.features', message: `Lo que trae Gratis también debe estar en Pro: ${gratis.join(', ')}.` })
  const pro = faltantes(listas.PRO, listas.PREMIUM)
  if (pro.length) problemas.push({ path: 'PRO.features', message: `Lo que trae Pro también debe estar en Premium: ${pro.join(', ')}.` })
  if (!FUNCIONES_EDITABLES_LISTAS && TIERS.some(t => !mismoConjunto(listas[t], base[t]))) {
    problemas.push({ path: 'FREE.features', message: 'Las funciones de cada plan todavía no se pueden cambiar.' })
  }
  return problemas
}

/** La lista guardada de cada plan, o la de la v1 si la versión no la trae. Con una v2, la de sus planes FREE, PRO y PREMIUM. */
export function repartoDeDefinicion(def: CualquierDefinicion): RepartoDePlanes {
  if (def.schemaVersion === 2) {
    const de = (id: PlanTier) => planDeLaOferta(def, id).features
    return { FREE: de('FREE'), PRO: de('PRO'), PREMIUM: de('PREMIUM') }
  }
  return {
    FREE: def.FREE.features ?? REPARTO_V1.FREE,
    PRO: def.PRO.features ?? REPARTO_V1.PRO,
    PREMIUM: def.PREMIUM.features ?? REPARTO_V1.PREMIUM,
  }
}

/** El nombre del producto de Stripe de un plan con ese nombre visible. */
export function nombreDelProductoEnStripe(displayName: string): string {
  return `Plan Avoqado ${displayName}`
}

// ---------------------------------------------------------------------------------------------------------------------
// El respaldo y la vigente
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Lo de hoy, como definición: Gratis / Pro / Premium, en venta, con tarjeta, `TRIAL_DAYS` días y los montos de las
 * constantes. Sin `priceId` (sin versión se cobra por la llave) y sin nombre propio del producto.
 *
 * Una COPIA nueva en cada llamada: nadie puede dejar el precio del proceso en otro número mutando lo que recibió.
 */
export function ofertaDeRespaldo(): PlanOfferDefinition {
  const plan = (tier: PlanPagado, displayName: string): PlanPagadoDeLaVersion => ({
    displayName,
    onSale: true,
    requiresCard: true,
    trialDays: TRIAL_DAYS,
    monthly: { netCents: STANDARD_PLAN_NET_CENTS[tier].monthly, grossCents: STANDARD_PLAN_GROSS_CENTS[tier].monthly, stripePriceId: null },
    annual: { netCents: STANDARD_PLAN_NET_CENTS[tier].annual, grossCents: STANDARD_PLAN_GROSS_CENTS[tier].annual, stripePriceId: null },
    stripeProductName: null,
  })
  return { schemaVersion: 1, FREE: { displayName: 'Gratis' }, PRO: plan('PRO', 'Pro'), PREMIUM: plan('PREMIUM', 'Premium') }
}

export interface OfertaVigente {
  number: number
  /** `null` = el respaldo (no hay versión). */
  versionId: string | null
  /** La guardada, v1 o v2. Para leer un plan, `planDeLaOferta`/`planDePagoDe` (o `aV2`): nunca `definition.PRO`. */
  definition: CualquierDefinicion
  respaldo: boolean
}

const MENSAJE_OFERTA_ROTA =
  'Los planes no están disponibles por un problema nuestro de configuración. No se cobró nada. Escríbenos y lo resolvemos.'

export function ofertaRota(versionId: string, motivo: string): AppError {
  // 🚨 a propósito: la oferta guardada no se puede leer y nadie puede comprar un plan hasta corregirla.
  logger.error('🚨 planOffer: la versión de la oferta guardada no es válida — NO se vende con ella', { versionId, motivo })
  return new AppError(MENSAJE_OFERTA_ROTA, 503, true, 'PLAN_NOT_CONFIGURED', { versionId })
}

/**
 * La definición guardada: la v1 o, si no, la v2; si ninguna pasa, el motivo (los problemas del formato que dice traer). No lanza: es
 * el ÚNICO parseo de una definición guardada (`leerDefinicion`, los repartos y «Versiones» deciden qué hacer con una dañada).
 */
export function leerDefinicionGuardada(definition: unknown): { ok: true; definicion: CualquierDefinicion } | { ok: false; motivo: string } {
  const v1 = planOfferDefinition.safeParse(definition)
  if (v1.success) return { ok: true, definicion: v1.data }
  const v2 = planOfferDefinitionV2.safeParse(definition)
  if (v2.success) return { ok: true, definicion: v2.data }
  const { issues } = (definition as { schemaVersion?: unknown } | null)?.schemaVersion === 2 ? v2.error : v1.error
  return { ok: false, motivo: issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ') }
}

/** La definición guardada, o 503 (`ofertaRota`) si no pasa. */
function leerDefinicion(versionId: string, definition: unknown): CualquierDefinicion {
  const leida = leerDefinicionGuardada(definition)
  if (!leida.ok) throw ofertaRota(versionId, leida.motivo)
  return leida.definicion
}

/**
 * La definición para el editor clásico (Gratis, Pro y Premium). Con una v2 → 409 `EDITOR_DESACTUALIZADO`: el editor clásico sólo
 * arma los tres planes de siempre, y publicar con él borraría los demás.
 */
export function soloV1(def: CualquierDefinicion): PlanOfferDefinition {
  if (def.schemaVersion === 1) return def
  throw new ConflictError('La oferta ya tiene planes nuevos. Recarga la página para editarla', 'EDITOR_DESACTUALIZADO')
}

/** El número de una versión publicada: entero, 1 o más (una en preparación no tiene). */
const esNumeroDeVersion = (number: number | null): number is number => Number.isInteger(number) && (number as number) >= 1

/** ¿Ya se avisó en este proceso que hay una v2 vigente con el interruptor apagado? (`ofertaVigente`) */
let yaAvisoDelInterruptor = false

/**
 * La oferta que rige AHORA. Sin puntero o sin vigente → el respaldo con número 1. Una vigente que no pasa el esquema (o que
 * no está publicada con su número) → 503 `PLAN_NOT_CONFIGURED`, nunca el respaldo. Sin caché.
 */
export async function ofertaVigente(db: Db = prisma): Promise<OfertaVigente> {
  const puntero = await db.planOfferPointer.findUnique({
    where: { id: PUNTERO_ID },
    select: { currentVersion: { select: { id: true, number: true, status: true, definition: true } } },
  })
  const version = puntero?.currentVersion
  if (!version) {
    const definition = ofertaDeRespaldo()
    return { number: 1, versionId: null, definition, respaldo: true }
  }
  if (version.status !== 'PUBLISHED' || !esNumeroDeVersion(version.number)) {
    throw ofertaRota(version.id, `la vigente está ${version.status} con número ${version.number ?? 'null'}`)
  }
  const definition = leerDefinicion(version.id, version.definition)
  if (definition.schemaVersion === 2 && !PLANES_LIBRES_LISTOS && !yaAvisoDelInterruptor) {
    // Decisión 8: la v2 vigente manda igual (el interruptor sólo se prende). Que se vea, una vez por proceso.
    yaAvisoDelInterruptor = true
    logger.error(
      'Planes libres: hay una oferta v2 vigente con PLANES_LIBRES_LISTOS apagado; la vigente sigue mandando. Revisa el despliegue.',
      {
        versionId: version.id,
        number: version.number,
      },
    )
  }
  return { number: version.number, versionId: version.id, definition, respaldo: false }
}

/** `ofertaVigente` para el editor clásico: su definición es la v1; con una v2 vigente → 409 `EDITOR_DESACTUALIZADO` (`soloV1`). */
export async function ofertaVigenteDelEditor(db: Db = prisma): Promise<OfertaVigente & { definition: PlanOfferDefinition }> {
  const vigente = await ofertaVigente(db)
  return { ...vigente, definition: soloV1(vigente.definition) }
}

/**
 * El número de la versión que rige, leído SÓLO del puntero: sin leer ni validar su definición, sin Stripe. Sin vigente, 1 (el
 * respaldo, como `ofertaVigente`). `null`: la vigente no tiene un número válido (no se sabe cuál rige).
 *
 * Para quien tiene que decidir qué hacer cuando `ofertaVigente`/`versionQueCobra` lanzan (B2 Task 8): con la v1, la foto de hoy,
 * un camino que hoy no lee la oferta sigue igual; con una versión del editor (2 o más) falla cerrado.
 */
export async function numeroDeLaVigente(db: Db = prisma): Promise<number | null> {
  const puntero = await db.planOfferPointer.findUnique({
    where: { id: PUNTERO_ID },
    select: { currentVersion: { select: { number: true } } },
  })
  const version = puntero?.currentVersion
  if (!version) return 1
  return esNumeroDeVersion(version.number) ? version.number : null
}

/** Una versión por su id (también una en preparación, que no tiene número). */
export async function ofertaPorId(
  versionId: string,
  db: Db = prisma,
): Promise<{ number: number | null; status: PlanOfferVersionStatus; definition: CualquierDefinicion }> {
  const version = await db.planOfferVersion.findUnique({
    where: { id: versionId },
    select: { id: true, number: true, status: true, definition: true },
  })
  if (!version) throw new NotFoundError('No encontramos esa versión de los planes.', 'PLAN_OFFER_NOT_FOUND', { versionId })
  return { number: version.number, status: version.status, definition: leerDefinicion(version.id, version.definition) }
}

/**
 * La versión `PUBLISHED` o `SUPERSEDED` con ese número (la que un comprobante o una compra ya aceptada cita). Otra cosa
 * (inexistente, en preparación o descartada) → 404 `PLAN_OFFER_NOT_FOUND`; una definición rota → el 503 de `leerDefinicion`.
 */
export async function ofertaPorNumero(number: number, db: Db = prisma): Promise<OfertaVigente> {
  const version = await db.planOfferVersion.findFirst({
    where: { number, status: { in: ['PUBLISHED', 'SUPERSEDED'] } },
    select: { id: true, number: true, status: true, definition: true },
  })
  if (!version) throw new NotFoundError('No encontramos esa versión de los planes.', 'PLAN_OFFER_NOT_FOUND', { number })
  const definition = leerDefinicion(version.id, version.definition)
  return { number, versionId: version.id, definition, respaldo: false }
}

/**
 * Ola 9 (el lector del plan por lotes): varias versiones `PUBLISHED` o `SUPERSEDED` por número en UNA consulta, con tope en la lista
 * que se pide (`number` es único). Una que no existe o está rota no sale en el mapa (la rota ya gritó en `leerDefinicion`); quien
 * llama decide. Un error de la consulta sale tal cual.
 */
export async function ofertasPorNumeros(numeros: number[], db: Db = prisma): Promise<Map<number, CualquierDefinicion>> {
  const unicos = [...new Set(numeros)]
  const porNumero = new Map<number, CualquierDefinicion>()
  if (!unicos.length) return porNumero
  const versiones = await db.planOfferVersion.findMany({
    where: { number: { in: unicos }, status: { in: ['PUBLISHED', 'SUPERSEDED'] } },
    select: { id: true, number: true, definition: true },
    take: unicos.length,
  })
  for (const v of versiones) {
    if (v.number === null) continue
    try {
      porNumero.set(v.number, leerDefinicion(v.id, v.definition))
    } catch {
      // `leerDefinicion` ya registró el 🚨 de la versión rota: no cuenta.
    }
  }
  return porNumero
}

/** La ranura de precio de un plan y una periodicidad (la v1, como siempre; la v2, por `planDe`). */
export function precioDeLaOferta(definition: CualquierDefinicion, tier: PlanPagado, interval: Periodicidad): PrecioDeLaVersion {
  return definition.schemaVersion === 1 ? definition[tier][interval] : planDePagoDe(definition, tier)[interval]
}

/**
 * La vigente **sólo si la publicó el editor** (número 2 o más). Con la v1 o sin versiones, `null`: la v1 es una foto de lo
 * de hoy y no cambia el camino del cobro, que sigue por la llave como B0.
 */
export async function versionQueCobra(db: Db = prisma): Promise<OfertaVigente | null> {
  const vigente = await ofertaVigente(db)
  return vigente.respaldo || vigente.number < 2 ? null : vigente
}

/**
 * El `priceId` con el que cobra hoy esa ranura, leído SÓLO de la base (no toca Stripe). `null` = no hay `versionQueCobra()`
 * (se cobra por la llave). Una versión del editor publicada sin el precio de esa ranura es un 503: no se confunde con
 * «sin versión».
 */
export async function priceIdVigente(tier: PlanPagado, interval: Periodicidad): Promise<string | null> {
  const version = await versionQueCobra()
  if (!version) return null
  const { stripePriceId } = precioDeLaOferta(version.definition, tier, interval)
  if (!stripePriceId) throw ofertaRota(version.versionId as string, `la vigente no trae el precio de ${tier}:${interval}`)
  return stripePriceId
}

// ---------------------------------------------------------------------------------------------------------------------
// De la entrada a la definición, y de vuelta
// ---------------------------------------------------------------------------------------------------------------------

/**
 * La definición nueva a partir de lo que escribió el founder y de la vigente:
 * - el bruto se calcula (`brutoDeNeto`);
 * - una ranura cuyo bruto NO cambió conserva el `stripePriceId` de la vigente; la que cambió queda `null` (su precio nuevo
 *   lo crea la publicación);
 * - el nombre del producto se hereda si el nombre visible no cambió, y se arma si cambió.
 */
export function definicionDesdeEntrada(entrada: PlanOfferInput, vigente: PlanOfferDefinition): PlanOfferDefinition {
  // Las listas se escriben (en los tres planes, ordenadas) sólo si alguna cambia o la vigente ya las trae.
  const listas = listasDeLaEntrada(entrada, vigente)
  const base = repartoDeDefinicion(vigente)
  const conFunciones = TIERS.some(t => !mismoConjunto(listas[t], base[t])) || TIERS.some(t => vigente[t].features !== undefined)
  const ordenada = (t: PlanTier) => [...listas[t]].sort()
  const plan = (tier: PlanPagado): PlanPagadoDeLaVersion => {
    const e = entrada[tier]
    const v = vigente[tier]
    const displayName = e.displayName.trim()
    const ranura = (periodicidad: Periodicidad): PrecioDeLaVersion => {
      const netCents = e[CAMPO_DEL_NETO[periodicidad]]
      const grossCents = brutoDeNeto(netCents)
      return { netCents, grossCents, stripePriceId: grossCents === v[periodicidad].grossCents ? v[periodicidad].stripePriceId : null }
    }
    return {
      displayName,
      onSale: e.onSale,
      requiresCard: e.requiresCard,
      trialDays: e.trialDays,
      monthly: ranura('monthly'),
      annual: ranura('annual'),
      stripeProductName: displayName === v.displayName ? v.stripeProductName : nombreDelProductoEnStripe(displayName),
      ...(conFunciones ? { features: ordenada(tier) } : {}),
    }
  }
  return {
    schemaVersion: 1,
    FREE: { displayName: entrada.FREE.displayName.trim(), ...(conFunciones ? { features: ordenada('FREE') } : {}) },
    PRO: plan('PRO'),
    PREMIUM: plan('PREMIUM'),
  }
}

/** Lo que el editor muestra para editar una definición: los netos, sin IVA ni `priceId`. */
export function entradaDesdeDefinicion(definition: PlanOfferDefinition): PlanOfferInput {
  const plan = (tier: PlanPagado): EntradaDelPlan => {
    const p = definition[tier]
    return {
      displayName: p.displayName,
      onSale: p.onSale,
      requiresCard: p.requiresCard,
      trialDays: p.trialDays,
      monthlyNetCents: p.monthly.netCents,
      annualNetCents: p.annual.netCents,
      ...(p.features ? { features: [...p.features] } : {}),
    }
  }
  return {
    FREE: { displayName: definition.FREE.displayName, ...(definition.FREE.features ? { features: [...definition.FREE.features] } : {}) },
    PRO: plan('PRO'),
    PREMIUM: plan('PREMIUM'),
  }
}

/** Las ranuras cuyo precio con IVA cambia (las que necesitan un precio nuevo en Stripe), en orden fijo. */
export function ranurasQueCambian(nueva: PlanOfferDefinition, vigente: PlanOfferDefinition): Ranura[] {
  const cambian: Ranura[] = []
  for (const tier of PLANES_PAGADOS) {
    for (const periodicidad of PERIODICIDADES) {
      if (nueva[tier][periodicidad].grossCents !== vigente[tier][periodicidad].grossCents) cambian.push(`${tier}:${periodicidad}`)
    }
  }
  return cambian
}

// ---------------------------------------------------------------------------------------------------------------------
// El candado y la negativa de los escritores viejos
// ---------------------------------------------------------------------------------------------------------------------

/**
 * El candado de publicar. 🔴 Orden fijo: primero éste y luego los de producto (`precio:PLAN:PREMIUM`, `precio:PLAN:PRO`),
 * nunca al revés. Ninguna llamada a Stripe ocurre con él tomado.
 */
export const CANDADO_DE_LA_OFERTA = 'plan-offer-publish'

export async function tomarCandadoDeLaOferta(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${CANDADO_DE_LA_OFERTA}))`
}

/** ¿Ya hay una versión vigente (la v1 sembrada o una del editor)? */
export async function existeVersionDeLaOferta(db: Db = prisma): Promise<boolean> {
  const puntero = await db.planOfferPointer.findUnique({ where: { id: PUNTERO_ID }, select: { currentVersionId: true } })
  return Boolean(puntero?.currentVersionId)
}

/**
 * ¿Hay alguna versión publicada (vigente o anterior) CON listas de funciones? La v1 sembrada no trae `features`; una v1 del editor
 * puede traerlas, y una v2 (`planes`) siempre las trae: cada plan publica su lista. Una sola sentencia (un `EXISTS` sobre todas las
 * versiones: se queda en SQL, no se trae cada definición a leer con `aV2`); con `db`, la de esa transacción (después de sus candados).
 */
export async function hayVersionConFunciones(db: Db = prisma): Promise<boolean> {
  const [fila] = await db.$queryRaw<{ hay: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM "PlanOfferVersion" v
      WHERE v."number" IS NOT NULL AND v."status" IN ('PUBLISHED', 'SUPERSEDED')
        AND (v."definition"->'FREE'->'features' IS NOT NULL
          OR v."definition"->'PRO'->'features' IS NOT NULL
          OR v."definition"->'PREMIUM'->'features' IS NOT NULL
          OR jsonb_path_exists(v."definition", '$.planes[*].features'))
    ) AS "hay"`
  return fila?.hay === true
}

/**
 * Los escritores viejos de los planes (scripts de sembrado, listas `PLAN:*`) se niegan en cuanto existe una versión: desde
 * entonces el precio de un plan sólo cambia publicando. Con `db`, lee dentro de esa transacción (después de sus candados).
 */
export async function exigirSinVersionDeLaOferta(contexto: string, db?: Prisma.TransactionClient): Promise<void> {
  if (!(await existeVersionDeLaOferta(db ?? prisma))) return
  throw new ConflictError('Los planes ya se publican desde «Planes» en el SUPERADMIN', 'PLAN_OFFER_OWNS_PLAN_LISTS', { contexto })
}
