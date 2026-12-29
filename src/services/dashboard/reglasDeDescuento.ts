/**
 * D14 v2 (5-nov-2026): la ÚNICA regla de alcance y límites de descuentos y cupones. La llaman todas las puertas que los
 * escriben: panel y MCP (servicios), «Duplicar», y las apps (controladores móviles, que no pasan por Zod). Antes la regla
 * vivía en varios lugares que la revisaban distinto y cada arreglo abría otro hueco (Codex r1–r5).
 *
 * Mira el RESULTADO (lo guardado + el cambio), no el cambio suelto. Crear y duplicar = sin guardado.
 * - Familia A: «Categorías» sin ninguna categoría no nace ni queda; uno viejo que YA está exactamente así se conserva.
 * - Familia B: cada límite de uso es null (sin límite) o un entero de 1 en adelante; un valor viejo idéntico se conserva.
 * - Familia C (D37, 21-nov): «Válido desde» no queda después de «Válido hasta». El panel manda sólo la fecha que se cambió, así que
 *   con la otra guardada (quizá por otra persona en medio) el resultado podía quedar al revés y el cupón nunca aplicaba. Uno viejo
 *   que YA está así se conserva mientras no se le manden fechas.
 * - Familia D (hz:ca356e9f:D1): el tipo y su número van en pareja. Una cortesía siempre guarda 100 (`valorAlEditar`), así que dejar de
 *   serlo exige decir el número: heredar ese 100 volvía «50 %» un descuento del 100 %.
 * - Familia E (hz:3d4be3d8:D3): el horario lleva las dos horas o ninguna; con una sola valía todo el día (`isWithinVenueSchedule`). Uno
 *   viejo que YA tiene una sola se conserva mientras no se le manden horas.
 */
import { createHash } from 'node:crypto'
import { DiscountScope, DiscountType } from '@prisma/client'

export const SIN_CATEGORIAS = 'Elige al menos una categoría para un descuento por categorías'
export const LIMITE_INVALIDO = 'Los límites de uso van de 1 en adelante; déjalo vacío para que sea ilimitado'
export const FORMA_INVALIDA = 'El tipo, el alcance, las categorías o los límites de uso no tienen el formato correcto'
export const FALTA_EL_VALOR = 'Este descuento está guardado como cortesía; vuelve a abrirlo y escribe su nuevo valor'
export const CAMBIO_CRUZADO = 'Alguien más lo cambió mientras lo editabas; vuelve a abrirlo e inténtalo otra vez'
export const RANGO_AL_REVES =
  '«Válido desde» tiene que ser antes de «Válido hasta». Revisa las fechas (si alguien más las cambió, vuelve a abrirlo)'
export const FALTA_LA_HORA_DE_FIN = 'Indica también la hora de fin del horario'
export const FALTA_LA_HORA_DE_INICIO = 'Indica también la hora de inicio del horario'

const LIMITES = ['maxTotalUses', 'maxUsesPerCustomer', 'maxUses'] as const
const REGLA = ['scope', 'targetCategoryIds', ...LIMITES] as const
const ALCANCES = new Set<unknown>(Object.values(DiscountScope))
const TIPOS = new Set<unknown>(Object.values(DiscountType))
const PAREJA = ['type', 'value'] as const

const FECHAS = ['validFrom', 'validUntil'] as const
const HORAS = ['timeFrom', 'timeUntil'] as const

type Guardado = Partial<
  Record<(typeof REGLA)[number] | (typeof FECHAS)[number] | (typeof PAREJA)[number] | (typeof HORAS)[number], unknown>
>

/**
 * Un extremo de la vigencia en ms, leído IGUAL que lo guardan las puertas (`valor ? new Date(valor) : null`): un falso (null, '', 0)
 * es «sin fecha» y un número son ms (Codex D37 r3 #2). undefined = el cambio no lo trae.
 */
const instante = (v: unknown): number | null | undefined => {
  if (v === undefined) return undefined
  if (!v) return null
  const ms = (v instanceof Date ? v : new Date(v as string | number)).getTime()
  return Number.isNaN(ms) ? null : ms // lo ilegible lo rechaza su propia validación, no ésta
}

const sinCategorias = (scope: unknown, categorias: unknown) =>
  scope === 'CATEGORY' && (!Array.isArray(categorias) || categorias.length === 0)

/** Devuelve el mensaje (en español) si el resultado no vale, o null si vale. */
export function validarCambioDeDescuento(guardado: Guardado | null, cambio: Record<string, unknown>): string | null {
  const { scope, targetCategoryIds, type, value } = cambio
  // Forma: las apps no pasan por Zod y Prisma aceptaría `{ set: … }` (Codex r2 #2, r3 #1).
  if (scope !== undefined && !ALCANCES.has(scope)) return FORMA_INVALIDA
  if (type !== undefined && !TIPOS.has(type)) return FORMA_INVALIDA
  if (targetCategoryIds !== undefined && !(Array.isArray(targetCategoryIds) && targetCategoryIds.every(c => typeof c === 'string')))
    return FORMA_INVALIDA

  if (guardado?.type === 'COMP') {
    const dejaDeSerloSinNumero = type !== undefined && type !== 'COMP' && (value === undefined || value === null)
    // Sólo un número: quien lo manda abrió el descuento antes de que fuera cortesía (Codex r2 #1 y r3 #1, también con 100).
    const soloUnNumero = type === undefined && value !== undefined
    if (dejaDeSerloSinNumero || soloUnNumero) return FALTA_EL_VALOR
  }

  const scopeFinal = scope ?? guardado?.scope ?? 'ORDER'
  const categoriasFinal = targetCategoryIds ?? guardado?.targetCategoryIds ?? []
  if (sinCategorias(scopeFinal, categoriasFinal) && !(guardado && sinCategorias(guardado.scope, guardado.targetCategoryIds)))
    return SIN_CATEGORIAS

  for (const campo of LIMITES) {
    const valor = cambio[campo]
    if (valor === undefined || valor === null) continue
    if (guardado && guardado[campo] === valor) continue // un 0 viejo reenviado igual
    if (!(typeof valor === 'number' && Number.isInteger(valor) && valor >= 1)) return LIMITE_INVALIDO
  }

  // Familia C: el resultado (lo que trae el cambio y, si no, lo guardado). Crear y duplicar siempre; editar sólo si trae fechas.
  // Dos guardados en el mismo instante que leyeron lo mismo los frena `dondeEscribir`, que también protege las fechas (r3 #1).
  if (!guardado || FECHAS.some(campo => cambio[campo] !== undefined)) {
    const final = (campo: (typeof FECHAS)[number]) => {
      const nuevo = instante(cambio[campo])
      return nuevo !== undefined ? nuevo : (instante(guardado?.[campo] ?? null) ?? null)
    }
    const desde = final('validFrom')
    const hasta = final('validUntil')
    if (desde !== null && hasta !== null && desde > hasta) return RANGO_AL_REVES
  }

  // Familia E: igual que las fechas, mira cómo quedan las dos.
  if (!guardado || HORAS.some(campo => cambio[campo] !== undefined)) {
    const [desde, hasta] = HORAS.map(campo => (cambio[campo] !== undefined ? cambio[campo] : guardado?.[campo]))
    if (desde && !hasta) return FALTA_LA_HORA_DE_FIN
    if (hasta && !desde) return FALTA_LA_HORA_DE_INICIO
  }
  return null
}

/**
 * Dos ediciones a la vez (Codex r2 #3, r5 #1): si el cambio MANDA algún campo de la regla, aunque sea igual a lo guardado,
 * se escribe sólo si esos campos siguen como se leyeron; si no, Prisma no encuentra la fila (P2025) → 409.
 * No se usa `updatedAt`: cada venta sube `currentUses` y con él `updatedAt`, y daría un 409 falso.
 */
export function dondeEscribir(id: string, guardado: Guardado, cambio: Record<string, unknown>) {
  const where: Record<string, unknown> = { id }
  // Cuatro grupos, cada uno protegido SÓLO si el cambio lo trae: la regla (alcance, categorías, límites); la pareja tipo y número (sin
  // ella, dos guardados a la vez dejaban una cortesía en 30 o un fijo de $30 en $100); las fechas de la vigencia (D37, Codex r3 #1:
  // no dejan «desde» después de «hasta»); y las horas (no queda una sola). Separados para que guardar un límite no choque con otra
  // persona que sólo movió una fecha, ni al revés (r4 #2).
  for (const grupo of [REGLA, PAREJA, FECHAS, HORAS] as const) {
    if (!grupo.some(campo => cambio[campo] !== undefined)) continue
    for (const campo of grupo) {
      if (!(campo in guardado)) continue
      const valor = guardado[campo]
      if (campo !== 'targetCategoryIds') where[campo] = valor
      else if (Array.isArray(valor) && valor.length > 0) where[campo] = { equals: valor }
      // Una lista NULL en la base (p. ej. los descuentos de referidos) Prisma la lee como []: se aceptan las dos (Codex, diseño #1).
      else where.OR = [{ targetCategoryIds: { equals: [] } }, { targetCategoryIds: { equals: null } }]
    }
  }
  return where as { id: string }
}

/**
 * El número que se guarda al EDITAR: una cortesía siempre es 100 (hz:ca356e9f:D1). Volver «Cortesía» un fijo de $50 dejaba el 50, y un
 * POS viejo rebajaba eso en vez de regalar todo. undefined = el cambio no toca el número: no se escribe 100 al cambiar sólo el nombre,
 * porque si alguien la vuelve «monto fijo» en ese instante quedaría un descuento de $100.
 */
export function valorAlEditar<T>(tipoGuardado: unknown, cambio: { type?: unknown; value?: T }): T | 100 | undefined {
  const tocaElNumero = cambio.type !== undefined || cambio.value !== undefined
  return tocaElNumero && (cambio.type ?? tipoGuardado) === 'COMP' ? 100 : cambio.value
}

/** Lo que decide a quién, cuánto, cuándo y cuál descuento gana. */
// prettier-ignore
const LO_QUE_DECIDE = [
  'type', 'value', 'scope', 'targetItemIds', 'targetCategoryIds', 'targetModifierIds', 'targetModifierGroupIds', 'customerGroupId',
  'buyQuantity', 'getQuantity', 'getDiscountPercent', 'buyItemIds', 'getItemIds',
  'minPurchaseAmount', 'maxDiscountAmount', 'minQuantity', 'maxTotalUses', 'maxUsesPerCustomer',
  'validFrom', 'validUntil', 'daysOfWeek', 'timeFrom', 'timeUntil',
  'priority', 'active', 'isAutomatic', 'autoApplyInPos', 'requiresApproval', 'isStackable', 'stackPriority',
  'applyBeforeTax', 'modifyTaxBasis',
] as const

/**
 * La versión de la regla que vio quien edita (hz:3d4be3d8:D3; F2 en docs/agentes/catalogo-de-mecanismos.md). Sin los usos ni `updatedAt`:
 * cada venta los mueve y daría un 409 falso. El orden de una lista no cuenta; null y [] son lo mismo, Decimal y su número también, y una
 * fecha y su texto.
 */
export function huellaDeLaRegla(descuento: Record<(typeof LO_QUE_DECIDE)[number], unknown>): string {
  const regla = LO_QUE_DECIDE.map(campo => {
    const esFecha = campo === 'validFrom' || campo === 'validUntil'
    const valor = (esFecha ? instante(descuento[campo]) : descuento[campo]) ?? []
    return Array.isArray(valor) ? valor.map(String).sort() : String(valor)
  })
  return createHash('sha256').update(JSON.stringify(regla)).digest('hex').slice(0, 32)
}

export const esCambioCruzado = (error: unknown) => (error as { code?: string } | null)?.code === 'P2025'
