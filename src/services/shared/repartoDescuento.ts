/**
 * IVA por producto, bloque B2 (spec planes 6-7 §4.1, D7, D8): cuánto le tocó a cada renglón de cada descuento.
 *
 * Quien calcula un descuento guarda su ALCANCE y su base (CUENTA) o sus pesos por renglón (DIRIGIDO). Los centavos por
 * renglón los fija `repartosDeLaOrden` para TODAS las filas de la orden a la vez, en un orden fijo y sin que un renglón
 * reciba más de lo que vale (Codex r1 #1). La factura (B3a) sólo LEE el resultado. Puro.
 *
 * Construir o leer un reparto (`aCentavos`, `nuevoReparto*`, `leerReparto`, `importesDeLasFilas`, `repartosDeLaOrden`) nunca
 * lanza: un error ahí convertiría un intent offline en cuarentena permanente. `repartirConTopes` exige centavos ENTEROS y, si
 * no, lanza un RangeError explícito — truncar en silencio movería dinero; sus llamadores de aquí siempre pasan enteros. La
 * lectura D8 (`repartirSinConstancia`) no lanza: con fracción de centavo devuelve un resultado inválido (Codex r1 P3).
 */
import { Prisma } from '@prisma/client'
import { repartirProporcional } from '../fiscal/ivaMath'
import { esRenglonDePaquete } from './baseSinPaquete'

export const REPARTO_VERSION = 1 as const
export type AlcanceDeDescuento = 'CUENTA' | 'DIRIGIDO'

export type RepartoDescuento = {
  v: typeof REPARTO_VERSION
  alcance: AlcanceDeDescuento
  /** CUENTA: si las líneas de promoción entraban en la base de quien lo calculó. DIRIGIDO: null. */
  conPromociones: boolean | null
  /** CUENTA: los renglones de la base cuando el escritor usó un subconjunto; ausente = toda la cuenta. DIRIGIDO: ausente. */
  base?: string[] | null
  /** Sólo DIRIGIDO: la fila DUPLICA un descuento que ya vive en `OrderItem.discountAmount`. */
  espejo: boolean
  /**
   * `OrderItem.id` → centavos enteros. Σ = round(amount × 100) cuando cabe; si no cabe, lo que cabe. CUENTA sólo guarda los
   * renglones que recibieron algo; DIRIGIDO guarda TODOS sus destinos vivos, en 0 los que no tuvieron lugar (son su destino:
   * B2c lo usa para retirarla si ese renglón se borra o se regala).
   */
  renglones: Record<string, number>
  /**
   * hz:3d4be3d8:D3: el id del descuento del catálogo del que salió la fila. Al borrarlo, la base vacía `OrderDiscount.discountId`; esto
   * queda, para reconocer que dos filas son del mismo (`noRebajarDosVecesEnTx`). Ausente = de antes, o no salió del catálogo.
   */
  descuentoId?: string
  /** Sólo DIRIGIDO: el ámbito de un % del motor por artículo o categoría; con él, un recálculo lo re-deriva dentro (P1). */
  ambito?: Ambito | null
  /**
   * D4 (hz:518a5782): sólo con `ambito`. `OrderItem.id` → si su producto o su categoría coincidía con el ámbito la PRIMERA vez que
   * la fila vio el renglón (al aplicarla, o en la ronda que lo trajo). Desde ahí manda sobre la categoría de hoy: mover un producto
   * de categoría en el panel no cambia lo ya aplicado (Square, visto). Ausente = fila de antes de D4 (se llena en su siguiente pasada).
   */
  ambitoPorRenglon?: Record<string, boolean>
  /**
   * R6: el tope del catálogo (`maxDiscountAmount`) de un % que se re-deriva, de cuenta o dirigido. Ausente = sin tope. En una parte de una
   * aplicación separada, SU pedazo del tope (`partirDescuento`): lo que ya reparte más lo agregado no pasa de ahí.
   * hz:a3cf9914:D15: en una fila de CUENTA con `guardaLoQueCabe`, lo que dio la mesa (`desdeLoQueDioLaMesa`).
   */
  tope?: number
  /** La fila participa en D16 (la escribe el motor en B2b, aunque su reducción resulte 0). Ausente = no. */
  reduceImpuesto?: boolean
  /**
   * Tarjeta na24531d: la fila nació al cobrar vales V7 (`materializeAreaTicketCheckout`). No se quita desde la caja ni el POS
   * (`rechazarSiQuitaUnDescuentoDeVale`), no cuenta como «ya aplicado» ni en los topes por cliente. Ausente = no.
   */
  deValeV7?: boolean
  /**
   * D1 (hz:6d7988af): sólo DIRIGIDO. La fila REGALA lo que pone en cada renglón (el premio de sellos «producto gratis»): como una
   * cortesía (R8), eso no entra a la base de un %. Ausente = no (un descuento parcial, un % de categoría o un 2×1 siguen en la base).
   */
  regalo?: boolean
  /**
   * 🔴 hz:feb65e93:D1: sólo CUENTA. La fila nació con la regla de «sobre lo ya rebajado» (`importesDeLasFilas`). Ausente = fila de
   * antes: su % se sigue re-derivando sobre la base de entonces (sin lo regalado), así una cuenta abierta al publicar no cambia lo que
   * ya enseñó ni sube al agregarle otro descuento (Codex r1 #1; «la cuenta abierta conserva el viejo», Square visto el 6-dic).
   */
  sobreLoRebajado?: boolean
  /**
   * 🔴 hz:39c8d06e:D4: sólo CUENTA. Un fijo en pesos que NACIÓ de un % de la cuenta (el premio de sellos en %): conserva su importe, pero
   * los % de cuenta que vienen después van sobre lo que dejó (la cascada de `importesDeLasFilas`). Ausente = un fijo de verdad, o un
   * premio canjeado antes de publicar: no baja la base de un % (founder, 9-dic).
   */
  naceDePorcentaje?: boolean
  /**
   * hz:2a215c44:D6: DIRIGIDO. Un FIJO de producto, categoría o extras del motor (D1: guarda lo que el reparto le pone, nunca más).
   * Si un recálculo le quita lugar (una ronda le da un centavo más a un % que se sirve antes), `importesDeLasFilas` lo baja a lo que
   * reparte; nunca lo sube. Ausente = conserva su importe como siempre (el 2×1 de «Monto fijo», R10, y los fijos de antes de D6).
   * hz:a3cf9914:D15: también la cortesía de CUENTA con tope que llega de la cola con lo que veía la caja (`base`): si anulan lo visto,
   * baja con ello y no se pasa a lo que otra caja agregó. Ésta sí vuelve si regresa el lugar, hasta lo que dio la mesa (`tope`).
   */
  guardaLoQueCabe?: boolean
  /**
   * Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
   * `OrderItem.id` → centavos de IVA que ESE renglón le restó a la cuenta (D16), congelados al separar. Σ = `taxReduction` de la fila. Una
   * fila partida (con `aplicacionId`) los reparte o los suma; nunca los mueve a otro renglón. Sólo renglones de `renglones`. Los de uno que
   * llegó después de separar, o que ya no vale lo mismo, los calcula otra vez cada `sincronizarRepartos` (`loAgregado`).
   * Ausente = sin repartir (filas de antes y filas sin IVA reducido).
   */
  reduccionPorRenglon?: Record<string, number>
  /**
   * Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
   * Sólo una parte de una aplicación ya separada (con `aplicacionId`): `OrderItem.id` → los centavos que ese renglón tenía AL SEPARAR.
   * Ningún recálculo los reescribe: `renglones` lleva lo de hoy. En un % valen mientras al renglón le quede lo mismo (`basePorRenglon`).
   * En un fijo su suma, con la de los que ya se fueron, es el importe de ESA cuenta: lo que a uno no le cabe lo llevan los demás
   * (`calcular`; hz:14c40593:D4) y regresa cuando le vuelve a caber.
   * Uno de `renglones` que no está aquí llegó DESPUÉS de separar: lo suyo se vuelve a calcular en cada pasada.
   * Ausente = lo guardado es `renglones` (filas sin separar).
   */
  guardadoPorRenglon?: Record<string, number>
  /** hz:14c40593:D4: sólo una parte separada. El descuento también rebajaba los combos (`conPromociones` antes de separar). Ausente = no. */
  conCombos?: true
  /**
   * Sólo la parte de un % de toda la cuenta: lo que le quedaba al renglón cuando este % le puso sus centavos guardados. Mientras le quede
   * eso mismo, valen; si no (otro descuento, otra cantidad, le quitaron uno), su parte se calcula otra vez como en una cuenta sin separar.
   * Un renglón guardado SIN base aquí conserva lo suyo pase lo que pase (el 0 de lo que ya estaba en la cuenta a la que llegó la parte).
   */
  basePorRenglon?: Record<string, number>
  /** El IVA restado (D16) que iba con esos centavos; vale con ellos. Sólo renglones de `guardadoPorRenglon`. */
  reduccionGuardadaPorRenglon?: Record<string, number>
  /** hz:a9657299:D2: sólo DIRIGIDO a extras. Ausente = una fila de antes: su tope sigue siendo el producto. */
  extras?: ExtrasPorRenglon
  /**
   * hz:2eb4740a:D16: sólo en UNA fila «Cortesía» de la terminal: los descuentos de la cuenta como estarían sin ninguna cortesía. Cada
   * recálculo los pone al día con la regla de siempre (`mesaAlDia`), y lo que se cobra sale de ahí menos lo regalado (`recortarMesa`).
   */
  mesa?: FilaDeLaMesa[]
}

/** hz:2eb4740a:D16: un descuento de la cuenta sin sus cortesías. Vive en la fila de una cortesía y se va con la última. */
export type FilaDeLaMesa = {
  id: string
  amountCents: number
  reparto: RepartoDescuento
  appliedToItemIds: string[]
  /** Las cortesías la sacaron de la cuenta. Sin esto, una que ya no está la quitó alguien a propósito: no vuelve. */
  escondida?: true
  columnas: {
    discountId: string | null
    type: string
    name: string
    nameMayBeInternal: boolean
    value: string
    isComp: boolean
    compReason: string | null
    isAutomatic: boolean
    isManual: boolean
    usoContado: boolean
    usoDevueltoAlAnular: boolean
    reason: string | null
    reasonComment: string | null
    appliedById: string | null
    authorizedById: string | null
    createdAt: string
  }
}

/**
 * hz:a9657299:D2 (founder, 22-dic: «A»): `OrderItem.id` → `Modifier.id` → lo que se cobró por ese extra en el renglón (`costo`) y lo que
 * la fila le rebaja (`parte`), en centavos. Sin `parte` la fila está naciendo: se la pone `calcular`, y desde ahí se conserva o baja.
 */
export type ExtrasPorRenglon = Record<string, Record<string, { costo: number; parte?: number }>>

/**
 * El ámbito de un % dirigido del motor: sus productos o categorías. `todos` (hz:2eb4740a:D6): por producto, sin productos elegidos. Va
 * escrito porque las dos listas vacías solas no abarcan nada (así las arma `REPARTO_FISCAL`).
 */
export type Ambito = { productos: string[]; categorias: string[]; todos?: true }

export type RenglonParaReparto = {
  id: string
  total: unknown
  discountAmount: unknown
  orderPromotionId?: string | null
  /** B3a r2 N1: una cortesía aporta 0, aunque sea línea de promoción (se resuelve ANTES que la promoción). */
  isCortesia?: boolean | null
  /** El ámbito de P1: el producto del renglón y su categoría (sin producto, nunca entra a un ámbito). */
  productId?: string | null
  product?: { categoryId: string | null } | null
  /** D16 (B2b): el impuesto registrado del renglón; sin él la reducción de impuesto da 0 en silencio. */
  taxAmount?: unknown
  /** hz:433063d4:D18: el renglón vende un paquete; ningún descuento le toca (`baseSinPaquete.ts`). */
  creditPackId?: string | null
}
export type FilaParaReparto = {
  id: string
  type: string
  value: unknown
  amount: unknown
  appliedToItemIds?: string[] | null
  reparto?: unknown
  createdAt?: Date | string | null
  /** D16 (B2b): lo que la fila restó de `Order.taxAmount`; `sincronizarRepartos` lo recalcula si participa. */
  taxReduction?: unknown
  /** Una parte de una aplicación ya separada (T-S): sus centavos por renglón mandan (`calcular`). */
  aplicacionId?: string | null
}

/** Pesos → centavos enteros (mitad hacia arriba, sin flotante). Nulo, basura o infinito ⇒ 0. */
export function aCentavos(pesos: unknown): number {
  if (pesos == null) return 0
  try {
    const d = new Prisma.Decimal(typeof pesos === 'number' ? pesos : String(pesos))
    return d.isFinite() ? d.mul(100).toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP).toNumber() : 0
  } catch {
    return 0
  }
}

/**
 * D2 (12-nov): el % de dinero, la regla ÚNICA del SERVIDOR: centavos enteros, mitad hacia arriba, en decimal exacto (la de la TPV,
 * BigDecimal). 2135 ¢ al 10 % = 214 ¢: en pesos flotantes 2.135 × 100 = 213.49999999999997 daba 213. En % entero es idéntica a
 * `Math.round(¢ × % / 100)` de ANDROID y `calculateDiscountCents`; con decimales ANDROID difiere a veces (375 ¢ al 9.2 %: 34 ¢ contra
 * 35 ¢), por eso lo que iguala a ANDROID sigue en `calculateDiscountCents` (decisión del founder pendiente).
 */
export function porcentajeEnCentavos(baseCents: number, porcentaje: unknown): number {
  const pct = new Prisma.Decimal(typeof porcentaje === 'number' ? porcentaje : String(porcentaje ?? 0))
  return new Prisma.Decimal(baseCents).mul(pct).div(100).toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP).toNumber()
}

/**
 * Lo que el renglón aporta: una cortesía, 0 — primero, porque una promoción regalada después con `compItems` conserva
 * `orderPromotionId` con total 80 y `discountAmount` 80 (B3a r2 N1) —; una promoción, su total (neto); los demás, total − su
 * descuento propio (bruto). Nunca < 0.
 */
export function aportacionCents(r: RenglonParaReparto): number {
  if (r.isCortesia) return 0
  const total = aCentavos(r.total)
  return Math.max(0, r.orderPromotionId ? total : total - aCentavos(r.discountAmount))
}

/**
 * hz:433063d4:D18: la ÚNICA entrada de `baseSinPaqueteCents` (`baseSinPaquete.ts`). Lleva al renglón con la regla de `aportacionCents`
 * —la misma que da su lugar en el reparto—: una promoción cuenta su total (ya neto), una cortesía 0 y los demás total − su descuento
 * propio. Así la base que topa a un escritor es la misma que re-deriva el recálculo. Uso: `baseSinPaqueteCents(renglones.map(renglonParaLaBase), …)`.
 */
export const renglonParaLaBase = (r: RenglonParaReparto): { creditPackId: string | null; totalCents: number; discountCents: number } => ({
  creditPackId: r.creditPackId ?? null,
  totalCents: aportacionCents(r),
  discountCents: 0,
})

/**
 * Proporcional a `peso`, sin pasar `tope`; lo que un renglón no puede tomar va a los demás con lugar. Si no cabe, lo que cabe.
 * Precondición: `montoCents` y cada `tope` son centavos enteros (ver la cabecera del módulo).
 */
export function repartirConTopes(montoCents: number, items: Array<{ peso: number; tope: number }>): number[] {
  if (!Number.isInteger(montoCents) || items.some(x => !Number.isInteger(x.tope))) {
    throw new RangeError('repartirConTopes exige centavos enteros (monto y topes)')
  }
  const partes = items.map(() => 0)
  const conLugar = (i: number) => items[i].peso > 0 && items[i].tope - partes[i] > 0
  let activos = items.map((_, i) => i).filter(conLugar)
  let restante = Math.min(
    Math.max(0, montoCents),
    activos.reduce((s, i) => s + items[i].tope, 0),
  )
  while (restante > 0 && activos.length > 0) {
    const tentativa = repartirProporcional(
      restante,
      activos.map(i => items[i].peso),
    )
    restante = 0
    activos.forEach((i, k) => {
      const toma = Math.min(items[i].tope - partes[i], tentativa[k])
      partes[i] += toma
      restante += tentativa[k] - toma
    })
    activos = activos.filter(conLugar)
  }
  return partes
}

const porId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
const aObjeto = (ids: string[], partes: number[]) =>
  Object.fromEntries(ids.map((id, i) => [id, partes[i]] as const).filter(([, c]) => c > 0))

/**
 * Una fila de CUENTA recién creada: su regla; los centavos los pone `repartosDeLaOrden` al sincronizar. Nace «sobre lo rebajado»
 * (hz:feb65e93:D1); sólo el recálculo de una fila de antes pasa `sobreLoRebajado: false` para conservarla como era.
 */
export function nuevoRepartoDeCuenta(o: {
  conPromociones: boolean
  base?: string[] | null
  tope?: number | null
  sobreLoRebajado?: boolean
  guardaLoQueCabe?: boolean
  naceDePorcentaje?: boolean
}): RepartoDescuento {
  const base = o.base && o.base.length > 0 ? [...new Set(o.base)].sort(porId) : null
  return {
    v: REPARTO_VERSION,
    alcance: 'CUENTA',
    conPromociones: o.conPromociones,
    ...(base ? { base } : {}),
    espejo: false,
    renglones: {},
    ...(o.tope != null ? { tope: o.tope } : {}),
    ...(o.sobreLoRebajado !== false ? { sobreLoRebajado: true } : {}),
    ...(o.guardaLoQueCabe ? { guardaLoQueCabe: true } : {}),
    ...(o.naceDePorcentaje ? { naceDePorcentaje: true } : {}),
  }
}

/**
 * Una fila DIRIGIDA: el importe en proporción a los pesos de su escritor (exacto en un espejo). La sincronización lo topa.
 * Todo destino con peso se conserva, aunque el redondeo le deje 0 centavos (Codex r2 N6): es su destino.
 */
export function nuevoRepartoDirigido(
  montoPesos: unknown,
  pesosPorRenglon: Record<string, unknown>,
  o: {
    espejo: boolean
    descuentoId?: string | null
    ambito?: Ambito | null
    ambitoPorRenglon?: Record<string, boolean> | null
    tope?: number | null
    deValeV7?: boolean
    regalo?: boolean
    guardaLoQueCabe?: boolean
    extras?: ExtrasPorRenglon
  },
): RepartoDescuento {
  const ids = Object.keys(pesosPorRenglon)
    .filter(id => aCentavos(pesosPorRenglon[id]) > 0)
    .sort(porId)
  const monto = Math.max(0, aCentavos(montoPesos))
  const partes =
    monto > 0 && ids.length > 0
      ? repartirProporcional(
          monto,
          ids.map(id => aCentavos(pesosPorRenglon[id])),
        )
      : []
  return {
    v: REPARTO_VERSION,
    alcance: 'DIRIGIDO',
    conPromociones: null,
    espejo: o.espejo,
    renglones: Object.fromEntries(ids.map((id, i) => [id, partes[i] ?? 0] as const)),
    ...(o.descuentoId ? { descuentoId: o.descuentoId } : {}),
    ...(o.ambito ? { ambito: o.ambito } : {}),
    ...(o.ambito && o.ambitoPorRenglon ? { ambitoPorRenglon: { ...o.ambitoPorRenglon } } : {}),
    ...(o.tope != null ? { tope: o.tope } : {}),
    ...(o.deValeV7 ? { deValeV7: true } : {}),
    ...(o.regalo ? { regalo: true } : {}),
    ...(o.guardaLoQueCabe ? { guardaLoQueCabe: true } : {}),
    ...(o.extras ? { extras: o.extras } : {}),
  }
}

/**
 * Tarjeta na24531d: ¿la fila nació al cobrar vales V7? Se lee del JSON CRUDO, no de `leerReparto`: la marca protege la fila aunque el
 * resto de su reparto no se pudiera leer. Nunca lanza.
 */
export function esFilaDeValeV7(valor: unknown): boolean {
  return !!valor && typeof valor === 'object' && !Array.isArray(valor) && (valor as Record<string, unknown>).deValeV7 === true
}

/** hz:a9657299:D2: ¿el mapa de extras se puede usar? Uno mal formado se ignora (la fila sigue topada a su producto), nunca impide leer la cuenta. */
function extrasValidos(x: unknown): x is ExtrasPorRenglon {
  const objeto = (y: unknown): y is Record<string, unknown> => !!y && typeof y === 'object' && !Array.isArray(y)
  const cents = (c: unknown) => Number.isInteger(c) && (c as number) >= 0
  return (
    objeto(x) &&
    Object.values(x).every(
      e => objeto(e) && Object.values(e).every(y => objeto(y) && cents(y.costo) && (y.parte === undefined || cents(y.parte))),
    )
  )
}

/** hz:2eb4740a:D16: lo mal formado se ignora (vuelve a precio lleno, como antes), nunca impide leer la cuenta. */
function leerMesa(x: unknown): FilaDeLaMesa[] {
  if (!Array.isArray(x)) return []
  return x.flatMap((f): FilaDeLaMesa[] => {
    const reparto = leerReparto(f?.reparto)
    const c = f?.columnas
    const sirve =
      !!reparto &&
      typeof f.id === 'string' &&
      Array.isArray(f.appliedToItemIds) &&
      Number.isInteger(f.amountCents) &&
      f.amountCents >= 0 &&
      [c?.type, c?.name, c?.value, c?.createdAt].every(y => typeof y === 'string')
    return sirve ? [{ ...(f as FilaDeLaMesa), reparto: reparto! }] : []
  })
}

/** El contrato v1 con combinaciones coherentes, o null (la factura aplica D8). Nunca lanza. */
export function leerReparto(valor: unknown): RepartoDescuento | null {
  if (!valor || typeof valor !== 'object' || Array.isArray(valor)) return null
  const r = valor as Record<string, unknown>
  if (r.v !== REPARTO_VERSION || typeof r.espejo !== 'boolean') return null
  const base = r.base
  if (r.alcance === 'CUENTA') {
    if (typeof r.conPromociones !== 'boolean' || r.espejo) return null
    if (base != null && !(Array.isArray(base) && base.every(x => typeof x === 'string'))) return null
  } else if (r.alcance === 'DIRIGIDO') {
    if (r.conPromociones !== null || base != null) return null
  } else return null
  const listaDeTextos = (x: unknown) => Array.isArray(x) && x.every(y => typeof y === 'string')
  const ambito = r.ambito as { productos?: unknown; categorias?: unknown; todos?: unknown } | null | undefined
  if (
    ambito != null &&
    (r.alcance !== 'DIRIGIDO' || typeof ambito !== 'object' || !listaDeTextos(ambito.productos) || !listaDeTextos(ambito.categorias))
  )
    return null
  if (r.tope !== undefined && !(typeof r.tope === 'number' && Number.isFinite(r.tope) && r.tope >= 0)) return null
  if (r.reduceImpuesto !== undefined && typeof r.reduceImpuesto !== 'boolean') return null
  if (r.deValeV7 !== undefined && typeof r.deValeV7 !== 'boolean') return null
  if (r.regalo !== undefined && typeof r.regalo !== 'boolean') return null
  if (r.sobreLoRebajado !== undefined && typeof r.sobreLoRebajado !== 'boolean') return null
  if (r.guardaLoQueCabe !== undefined && typeof r.guardaLoQueCabe !== 'boolean') return null
  // D4: el mapa sólo afina el recálculo; uno mal formado (o sin ámbito) se ignora y la fila sigue con la categoría de hoy. No invalida el
  // reparto: la factura lee una proyección sin él (`REPARTO_FISCAL`) y debe decidir lo mismo.
  const porRenglon = r.ambitoPorRenglon
  const mapaValido =
    !!ambito &&
    !!porRenglon &&
    typeof porRenglon === 'object' &&
    !Array.isArray(porRenglon) &&
    Object.values(porRenglon).every(x => typeof x === 'boolean')
  if (!r.renglones || typeof r.renglones !== 'object' || Array.isArray(r.renglones)) return null
  const renglones: Record<string, number> = {}
  for (const [id, c] of Object.entries(r.renglones as Record<string, unknown>)) {
    if (typeof c !== 'number' || !Number.isInteger(c) || c < 0) return null
    renglones[id] = c
  }
  // Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
  // Sólo enteros ≥ 0 de renglones del propio reparto: lo demás se ignora y no invalida el reparto (como `ambitoPorRenglon`).
  const guardadaPorRenglon = r.reduccionPorRenglon
  const reduccionPorRenglon =
    guardadaPorRenglon && typeof guardadaPorRenglon === 'object' && !Array.isArray(guardadaPorRenglon)
      ? Object.fromEntries(
          Object.entries(guardadaPorRenglon as Record<string, unknown>).filter(
            ([id, c]) => Object.prototype.hasOwnProperty.call(renglones, id) && typeof c === 'number' && Number.isInteger(c) && c >= 0,
          ),
        )
      : null
  // T-S: lo guardado de una parte separada. Entero ≥ 0 por renglón; uno mal formado se ignora entero (la parte usa `renglones`).
  const enteros = (x: unknown, dentro?: Record<string, number>) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? (Object.fromEntries(
          Object.entries(x as Record<string, unknown>).filter(
            ([id, c]) =>
              (!dentro || Object.prototype.hasOwnProperty.call(dentro, id)) && typeof c === 'number' && Number.isInteger(c) && c >= 0,
          ),
        ) as Record<string, number>)
      : null
  const guardadoPorRenglon = enteros(r.guardadoPorRenglon)
  const reduccionGuardadaPorRenglon = guardadoPorRenglon ? enteros(r.reduccionGuardadaPorRenglon, guardadoPorRenglon) : null
  const basePorRenglon = guardadoPorRenglon ? enteros(r.basePorRenglon, guardadoPorRenglon) : null
  const conBase = r.alcance === 'CUENTA' && Array.isArray(base) && base.length > 0
  const mesa = r.mesa === undefined ? [] : leerMesa(r.mesa)
  return {
    v: REPARTO_VERSION,
    alcance: r.alcance,
    conPromociones: r.conPromociones as boolean | null,
    ...(conBase ? { base: base as string[] } : {}),
    espejo: r.espejo,
    renglones,
    ...(typeof r.descuentoId === 'string' ? { descuentoId: r.descuentoId } : {}),
    ...(ambito
      ? {
          ambito: {
            productos: ambito.productos as string[],
            categorias: ambito.categorias as string[],
            ...(ambito.todos === true ? { todos: true as const } : {}),
          },
        }
      : {}),
    ...(typeof r.tope === 'number' ? { tope: r.tope } : {}),
    ...(typeof r.reduceImpuesto === 'boolean' ? { reduceImpuesto: r.reduceImpuesto } : {}),
    ...(typeof r.deValeV7 === 'boolean' ? { deValeV7: r.deValeV7 } : {}),
    ...(typeof r.regalo === 'boolean' ? { regalo: r.regalo } : {}),
    ...(r.alcance === 'CUENTA' && r.sobreLoRebajado === true ? { sobreLoRebajado: true } : {}),
    // hz:39c8d06e:D4: en una DIRIGIDA o mal formada se ignora, nunca invalida el reparto (la cuenta se tiene que poder leer).
    ...(r.alcance === 'CUENTA' && r.naceDePorcentaje === true ? { naceDePorcentaje: true } : {}),
    ...(typeof r.guardaLoQueCabe === 'boolean' ? { guardaLoQueCabe: r.guardaLoQueCabe } : {}),
    ...(mapaValido ? { ambitoPorRenglon: { ...(porRenglon as Record<string, boolean>) } } : {}),
    ...(reduccionPorRenglon ? { reduccionPorRenglon: reduccionPorRenglon as Record<string, number> } : {}),
    ...(guardadoPorRenglon ? { guardadoPorRenglon } : {}),
    ...(basePorRenglon ? { basePorRenglon } : {}),
    ...(reduccionGuardadaPorRenglon ? { reduccionGuardadaPorRenglon } : {}),
    ...(guardadoPorRenglon && r.conCombos === true ? { conCombos: true } : {}),
    ...(r.alcance === 'DIRIGIDO' && extrasValidos(r.extras) ? { extras: r.extras } : {}),
    ...(mesa.length > 0 ? { mesa } : {}),
  }
}

/** Mismo contenido, sin importar el orden de llaves ni de listas. Compara también `tope`, `reduceImpuesto` y `ambito` (preflight R-7). */
export function mismoReparto(a: RepartoDescuento | null, b: RepartoDescuento | null): boolean {
  if (!a || !b) return a === b
  const ordenada = (x?: string[] | null) => [...(x ?? [])].sort(porId)
  const igualLista = (x: string[], y: string[]) => x.length === y.length && x.every((k, i) => k === y[i])
  const ka = ordenada(Object.keys(a.renglones))
  const kb = ordenada(Object.keys(b.renglones))
  return (
    a.alcance === b.alcance &&
    a.conPromociones === b.conPromociones &&
    a.espejo === b.espejo &&
    a.descuentoId === b.descuentoId &&
    a.tope === b.tope &&
    a.reduceImpuesto === b.reduceImpuesto &&
    !!a.deValeV7 === !!b.deValeV7 &&
    !!a.regalo === !!b.regalo &&
    !!a.sobreLoRebajado === !!b.sobreLoRebajado &&
    !!a.naceDePorcentaje === !!b.naceDePorcentaje &&
    !!a.guardaLoQueCabe === !!b.guardaLoQueCabe &&
    !a.ambito === !b.ambito &&
    !!a.ambito?.todos === !!b.ambito?.todos &&
    igualLista(ordenada(a.ambito?.productos), ordenada(b.ambito?.productos)) &&
    igualLista(ordenada(a.ambito?.categorias), ordenada(b.ambito?.categorias)) &&
    mismoMapa(a.ambitoPorRenglon, b.ambitoPorRenglon) &&
    mismoMapa(a.reduccionPorRenglon, b.reduccionPorRenglon) &&
    mismoMapa(a.guardadoPorRenglon, b.guardadoPorRenglon) &&
    mismoMapa(a.basePorRenglon, b.basePorRenglon) &&
    mismoMapa(a.reduccionGuardadaPorRenglon, b.reduccionGuardadaPorRenglon) &&
    a.conCombos === b.conCombos &&
    !a.extras === !b.extras &&
    igualLista(listaDeExtras(a.extras), listaDeExtras(b.extras)) &&
    JSON.stringify(a.mesa) === JSON.stringify(b.mesa) &&
    igualLista(ordenada(a.base), ordenada(b.base)) &&
    igualLista(ka, kb) &&
    ka.every(k => a.renglones[k] === b.renglones[k])
  )
}

const listaDeExtras = (extras: ExtrasPorRenglon = {}): string[] =>
  Object.entries(extras)
    .flatMap(([id, suyos]) => Object.entries(suyos).map(([extra, x]) => [id, extra, x.costo, x.parte].join('|')))
    .sort(porId)

const mismoMapa = <T extends boolean | number>(a?: Record<string, T>, b?: Record<string, T>) =>
  !a === !b && Object.keys(a ?? {}).length === Object.keys(b ?? {}).length && Object.keys(a ?? {}).every(k => a![k] === b?.[k])

export const comoJson = (r: RepartoDescuento): Prisma.InputJsonValue => r as unknown as Prisma.InputJsonValue

/**
 * La regla de HOY de los tres recalculadores para re-derivar un %, comparando el porcentaje como NÚMERO (Codex r1 #3), más
 * P1 (founder, 1-oct): una fila que su escritor declaró DIRIGIDA conserva su importe — antes un % de categoría o un 2×1
 * guardado como % se volvía % de toda la cuenta en el siguiente recálculo.
 */
export function seRecalculaComoPorcentajeDeCuenta(fila: FilaParaReparto): boolean {
  const valor = Number(fila.value ?? 0)
  return (
    (fila.appliedToItemIds?.length ?? 0) === 0 &&
    fila.type === 'PERCENTAGE' &&
    Number.isFinite(valor) &&
    valor > 0 &&
    leerReparto(fila.reparto)?.alcance !== 'DIRIGIDO'
  )
}

/**
 * Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
 * ¿La fila es la parte de un % de toda la cuenta que ya se separó? Sigue siendo un % para lo que llegue después y para lo que cambie
 * (`calcular`), y se queda en $0 aunque salgan todos sus renglones (`recorteDeFila`). Un fijo, una cortesía de cuenta o un % que se aplicó
 * a ciertos renglones (`appliedToItemIds`: importe congelado) no crecen, igual que sin separar.
 */
export const esParteDePorcentaje = (fila: FilaParaReparto): boolean =>
  !!fila.aplicacionId && !!leerReparto(fila.reparto)?.guardadoPorRenglon && seRecalculaComoPorcentajeDeCuenta({ ...fila, reparto: null })

/** Lo que una parte da hoy y no es lo guardado: a lo que llegó DESPUÉS de separar y a lo que ya no vale lo mismo que entonces. */
export const loAgregado = ({ renglones, guardadoPorRenglon }: RepartoDescuento): Array<[id: string, cents: number]> =>
  guardadoPorRenglon ? Object.entries(renglones).filter(([id, c]) => guardadoPorRenglon[id] !== c) : []

/** ¿El producto o la categoría del renglón están en la lista, HOY? (sin mirar promoción: eso se decide en cada pasada). */
const coincide = (productId: string | null | undefined, categoria: string | null | undefined, ambito: Ambito): boolean =>
  !!productId && (!!ambito.todos || ambito.productos.includes(productId) || (!!categoria && ambito.categorias.includes(categoria)))
const coincideHoy = (r: RenglonParaReparto, ambito: Ambito): boolean => coincide(r.productId, r.product?.categoryId, ambito)

/**
 * D4 (Codex r1 #1): el mapa de quien ESCRIBE la fila, con la MISMA lectura de la que sacó sus pesos. Si la sincronización lo llenara con
 * su propia lectura, un cambio de categoría guardado entre las dos congelaba un renglón que el % no tomó.
 */
export function ambitoDeLosRenglones(
  renglones: Array<{ id: string; productId?: string | null; categoryId?: string | null }>,
  ambito: Ambito,
): Record<string, boolean> {
  return Object.fromEntries(renglones.filter(x => x.productId).map(x => [x.id, coincide(x.productId, x.categoryId, ambito)] as const))
}

/** ¿El renglón está en el ámbito de un % dirigido? Con producto, sin promoción, y su producto o su categoría en la lista. */
export function enAmbito(r: RenglonParaReparto, ambito: Ambito): boolean {
  return !r.orderPromotionId && coincideHoy(r, ambito)
}

/**
 * D4 (hz:518a5782): la coincidencia CONGELADA de un renglón con el ámbito de su fila: la que se anotó la primera vez que la fila lo vio;
 * si aún no se anotó (un renglón nuevo, o una fila de antes de D4), la de hoy, como siempre.
 */
const coincideCongelado = (x: RenglonParaReparto, r: RepartoDescuento, ambito: Ambito): boolean =>
  r.ambitoPorRenglon?.[x.id] ?? coincideHoy(x, ambito)

/**
 * D4: ¿el renglón está en el ámbito de ESTA fila? Lo vivo se mira hoy (con producto, sin promoción, como `enAmbito`); la coincidencia
 * de producto o categoría, congelada. Así un producto que el DUEÑO cambia de categoría con la cuenta abierta no entra ni sale de un %
 * ya aplicado, y uno nuevo entra con la categoría de hoy.
 */
export function enSuAmbito(x: RenglonParaReparto, r: RepartoDescuento): boolean {
  return !!r.ambito && !!x.productId && !x.orderPromotionId && coincideCongelado(x, r, r.ambito)
}

/** D4: el mapa de la fila con cada renglón presente anotado (los que ya tenía no cambian). Sin ámbito, nada. */
function anotarAmbito(r: RepartoDescuento, renglones: RenglonParaReparto[]): Record<string, boolean> | undefined {
  if (!r.ambito) return r.ambitoPorRenglon
  const ambito = r.ambito
  const mapa = { ...(r.ambitoPorRenglon ?? {}) }
  for (const x of renglones) if (x.productId && mapa[x.id] === undefined) mapa[x.id] = coincideCongelado(x, r, ambito)
  return mapa
}

/**
 * P1 acotado (Codex r2 N1): un % DIRIGIDO con ámbito (artículo o categoría) se re-deriva DENTRO de su ámbito — una venta sana,
 * con todo dentro del ámbito, cobra igual que hoy. Sin ámbito (extras, 2×1) se congela: hoy se re-derivaba como % de la
 * cuenta entera, que en esos casos siempre era erróneo.
 */
export function seRecalculaDentroDeSuAmbito(fila: FilaParaReparto): boolean {
  const valor = Number(fila.value ?? 0)
  const r = leerReparto(fila.reparto)
  return (
    (fila.appliedToItemIds?.length ?? 0) === 0 &&
    fila.type === 'PERCENTAGE' &&
    Number.isFinite(valor) &&
    valor > 0 &&
    r?.alcance === 'DIRIGIDO' &&
    !!r.ambito
  )
}

/**
 * R8 (founder, 2-oct): lo ya regalado no entra a la base de un %: una cortesía (`isCortesia`; la de la terminal conserva su
 * total bruto) o un renglón sin promoción cuyo descuento propio cubre todo su total. Un descuento parcial sigue en la base,
 * como hoy.
 */
export function estaRegalado(r: RenglonParaReparto): boolean {
  if (r.isCortesia) return true
  const total = aCentavos(r.total)
  return !r.orderPromotionId && total > 0 && aCentavos(r.discountAmount) >= total
}

/**
 * D1 (hz:6d7988af, dirección A «las piezas primero», founder 6-dic): los centavos de cada renglón que la base de un % deja fuera. R8:
 * todo el renglón ya regalado (`estaRegalado`). El premio de sellos «producto gratis» (`regalo`) se sirve ANTES que cualquier % que se
 * re-deriva (mismo `calcular`, con las dirigidas fijas), así que su pieza sale de la base: lo que regala, o el renglón entero si con él
 * ya no le queda nada que cobrar (su descuento propio y las otras dirigidas fijas cubren el resto: si no, quedaba un % sin lugar).
 * Sin premio en la cuenta, sólo R8 (lo de siempre, sin cálculo de más).
 */
export function regaladoPorRenglon(renglones: RenglonParaReparto[], filas: FilaParaReparto[]): Map<string, number> {
  const fuera = new Map<string, number>()
  for (const x of renglones) if (estaRegalado(x)) fuera.set(x.id, Math.max(0, aCentavos(x.total)))
  const fijas = filas.filter(f => {
    const r = leerReparto(f.reparto)
    return r?.alcance === 'DIRIGIDO' && !f.aplicacionId && !r.espejo && !seRecalculaDentroDeSuAmbito(f)
  })
  if (!fijas.some(esRegalo)) return fuera
  const { finales, capacidad } = calcular(renglones, fijas, {})
  const regalos = new Map<string, number>()
  for (const f of fijas.filter(esRegalo)) {
    for (const [id, c] of Object.entries(finales.get(f.id)?.renglones ?? {})) regalos.set(id, (regalos.get(id) ?? 0) + c)
  }
  for (const x of renglones) {
    const regalo = regalos.get(x.id) ?? 0
    if (regalo <= 0 || fuera.has(x.id)) continue
    const total = Math.max(0, aCentavos(x.total))
    fuera.set(x.id, (capacidad.get(x.id) ?? 0) <= 0 ? total : Math.min(total, regalo))
  }
  return fuera
}

/** D1: la fila REGALA su pieza (el premio de sellos «producto gratis»). */
const esRegalo = (f: FilaParaReparto): boolean => leerReparto(f.reparto)?.regalo === true

const aPesosRedondeados = (x: number) => Math.round(x * 100) / 100

/**
 * Lo que la regla de los recalculadores le da a un % dirigido con ámbito SIN el tope de la cuenta: sobre los renglones de su ámbito
 * (P1), sin lo ya regalado (R8, la pieza del premio) y con el tope del catálogo (R6). `null` = la fila no se re-deriva así (un % de
 * cuenta va sobre lo que deja lo dirigido: `importesDeLasFilas`).
 */
function importeSinTope(renglones: RenglonParaReparto[], fila: FilaParaReparto, fuera: ReadonlyMap<string, number>): number | null {
  if (!seRecalculaDentroDeSuAmbito(fila)) return null
  // D2: en centavos enteros, como el escritor de la fila (antes en pesos flotantes: $21.35 al 10 % se re-derivaba a $2.13).
  const reparto = leerReparto(fila.reparto)!
  const base = renglones.filter(x => enSuAmbito(x, reparto)).reduce((s, x) => s + aCentavos(x.total) - (fuera.get(x.id) ?? 0), 0)
  return porcentajeConTope(base, fila)
}

/** R6 (founder, 2-oct): el tope del catálogo vale también al recalcular, sea de cuenta o dirigido. */
function porcentajeConTope(baseCents: number, fila: FilaParaReparto): number {
  const tope = leerReparto(fila.reparto)?.tope ?? null
  const calculado = porcentajeEnCentavos(baseCents, fila.value) / 100
  return tope === null ? calculado : Math.min(calculado, tope)
}

/**
 * Lo DIRIGIDO servido antes que cualquier fila de cuenta (`calcular`): los % con ámbito re-derivados (P1) y topados a lo que les cabe
 * en su ámbito (D1, Codex r3 #1: fijo $95 + premio $100 en dos cafés de $100 dejan $5 y el 10 % no puede guardar $10, el CFDI rechaza
 * un reparto incompleto), lo que le queda a cada renglón después de su descuento propio y de TODO lo dirigido, y lo regalado (R8).
 */
function servirLoDirigido(
  renglones: RenglonParaReparto[],
  filas: FilaParaReparto[],
): { montos: Map<string, number>; capacidad: Map<string, number>; fuera: Map<string, number> } {
  const fuera = regaladoPorRenglon(renglones, filas)
  const montos = new Map<string, number>()
  for (const fila of filas) {
    const monto = importeSinTope(renglones, fila, fuera)
    if (monto !== null) montos.set(fila.id, monto)
  }
  const dirigidas = filas
    .filter(f => leerReparto(f.reparto)?.alcance === 'DIRIGIDO')
    .map(f => (montos.has(f.id) ? { ...f, amount: montos.get(f.id)! } : f))
  const { finales, paraPorcentaje: capacidad } = calcular(renglones, dirigidas, { rederivadas: new Set(montos.keys()) })
  for (const [id, monto] of montos) {
    const cabe = Object.values(finales.get(id)?.renglones ?? {}).reduce((s, c) => s + c, 0)
    if (cabe < aCentavos(monto)) montos.set(id, cabe / 100)
  }
  return { montos, capacidad, fuera }
}

/**
 * 🔴 hz:feb65e93:D1 (founder: D6 27-oct, «sobre el precio ya rebajado», como Square y Toast; repetido el 6-dic): lo que la base de un %
 * de TODA la cuenta deja fuera de cada renglón: su descuento propio (y la cortesía o lo regalado, R8) y todo lo DIRIGIDO que se le sirve
 * antes (el % de artículo o de categoría, el premio de sellos, el 2×1, un fijo de producto). Lo que no es dirigido (otro % o un fijo de
 * cuenta) no cambia la base. El motor (`baseDelPorcentaje`) usa la misma regla que el recálculo.
 */
export function fueraDeLaBaseDeCuenta(renglones: RenglonParaReparto[], filas: FilaParaReparto[]): Map<string, number> {
  const { capacidad } = servirLoDirigido(renglones, filas)
  return new Map(renglones.map(x => [x.id, Math.max(0, aCentavos(x.total) - (capacidad.get(x.id) ?? 0))] as const))
}

/**
 * hz:a3cf9914:D15 (Codex r2 #1): la cortesía con tope dada sin red se calcula siempre desde lo que dio la mesa (`tope`), no desde lo último
 * que cupo. Si no, anular un platillo de otra caja la bajaba para siempre y volver a agregarlo cobraba de más por los mismos productos.
 */
const desdeLoQueDioLaMesa = (fila: FilaParaReparto): FilaParaReparto => {
  const r = leerReparto(fila.reparto)
  return r?.alcance === 'CUENTA' && r.guardaLoQueCabe && r.tope != null ? { ...fila, amount: r.tope } : fila
}

/**
 * La regla ÚNICA de los recalculadores (los tres de hoy y, desde B2c, `voidItems`, `compItems` y el vale): un % dirigido con ámbito
 * se re-deriva sobre los renglones de su ámbito sin lo ya regalado (P1, R8); un % de cuenta, sobre lo que les queda a los renglones
 * sin promoción después de su descuento propio y de todo lo dirigido (hz:feb65e93:D1, `fueraDeLaBaseDeCuenta`). Lo demás conserva su
 * importe. Devuelve los importes re-derivados y la suma de todas las filas.
 *
 * 🔴 W7 A1 (folio W2UJM): cada escritor topa su fila contra lo que queda AL CREARLA, pero un % re-derivado aquí crece sobre la cuenta
 * completa (cupón $14.40 → $15.90 tras un premio de $129) y Σ filas pasaba de la cuenta ($159.90 sobre $159). Si Σ pasa de Σ `total`
 * de los renglones, el exceso sale de las filas RE-DERIVADAS, de la más reciente a la más vieja, nunca abajo de 0: lo dirigido (el
 * premio, P11) y lo fijo conservan su importe. Sin exceso, nada cambia. Quitar una fila en la TPV recalcula aquí también (B, 12-nov):
 * al liberar lugar, el % vuelve a lo suyo.
 *
 * 🔴 hz:2a215c44:D6: un fijo con `guardaLoQueCabe` (D1) que ya no reparte todo su importe baja a lo que reparte y va en
 * `montosRederivados` (así la sincronización lo guarda); nunca sube ni cede al exceso. Antes la cabecera conservaba el centavo que una
 * ronda le quitaba y la factura con IVA mezclado se bloqueaba.
 */
export function importesDeLasFilas(
  renglones: RenglonParaReparto[],
  guardadas: FilaParaReparto[],
): { montosRederivados: Map<string, number>; descuento: number } {
  const filas = guardadas.map(desdeLoQueDioLaMesa)
  const { montos: montosRederivados, capacidad, fuera } = servirLoDirigido(renglones, filas)
  // hz:feb65e93:D1: un % de cuenta, sobre lo que lo dirigido les deja a los renglones sin promoción (80 % de la pizza de $189 + café
  // $30 ⇒ el 50 % de la cuenta va sobre $67.80; antes sobre $219, que el tope de abajo recortaba a lo que quedaba y la cuenta salía en $0).
  // Y EN CASCADA (founder, 9-dic, «lo que recomiendes»; Square visto en el iPad): cada % nuevo va sobre lo que dejaron los % de cuenta
  // anteriores, por fecha (10 % y 20 % de $150 ⇒ $15 y $27, cobra $108 en cualquier orden; 90 % + 50 % nunca pasa del 100 %). El fijo de
  // cuenta no baja la base de un %, salvo el que nació de un % (hz:39c8d06e:D4, abajo). Una fila de antes (sin la marca) conserva su base
  // (los renglones sin promoción, sin lo regalado, R8), pero lo que guarda sí cuenta para los % nuevos que vienen después.
  // hz:433063d4:D18: el % de cuenta va sobre lo que no es paquete (el paquete ya no tiene lugar en `calcular`, y aquí tampoco entra a
  // la base de una fila de antes). Sin paquete, lo de siempre.
  const sinPromocion = renglones.filter(x => !x.orderPromotionId && !esRenglonDePaquete(x))
  const baseRebajada = sinPromocion.reduce((s, x) => s + (capacidad.get(x.id) ?? 0), 0)
  const baseDeAntes = sinPromocion.reduce((s, x) => s + aCentavos(x.total) - (fuera.get(x.id) ?? 0), 0)
  const marcadas = new Set<string>()
  let yaRebajado = 0
  const naceDePorcentaje = (f: FilaParaReparto) => !!leerReparto(f.reparto)?.naceDePorcentaje
  for (const fila of filas.filter(f => seRecalculaComoPorcentajeDeCuenta(f) || naceDePorcentaje(f)).sort(cronologico)) {
    if (!seRecalculaComoPorcentajeDeCuenta(fila)) {
      // hz:39c8d06e:D4: el premio de sellos en % ocupa su turno en la cascada con los pesos que ya dio. Cuenta sólo lo que reparte en los
      // renglones de la base: él sí rebaja un combo y los % de cuenta no.
      const { finales } = calcular(renglones, conSusMontos(filas, montosRederivados), { rederivadas: new Set(montosRederivados.keys()) })
      yaRebajado += sinPromocion.reduce((s, x) => s + (finales.get(fila.id)?.renglones[x.id] ?? 0), 0)
      continue
    }
    const marcada = !!leerReparto(fila.reparto)?.sobreLoRebajado
    if (marcada) marcadas.add(fila.id)
    const monto = porcentajeConTope(marcada ? Math.max(0, baseRebajada - yaRebajado) : baseDeAntes, fila)
    montosRederivados.set(fila.id, monto)
    yaRebajado += aCentavos(monto)
  }
  // Codex r1 #2 y r2 #2: un % nuevo guarda sólo lo que de verdad le cabe en sus destinos al repartirse en su turno (lo dirigido
  // primero, luego las de cuenta por fecha): una fila de antes o un fijo de cuenta anterior ocupan su lugar, y si guardara más de lo
  // que coloca, agregar otro descuento SUBIRÍA lo que se debe. Sin filas nuevas, nada cambia.
  if (marcadas.size > 0) {
    const { finales } = calcular(renglones, conSusMontos(filas, montosRederivados), { rederivadas: new Set(montosRederivados.keys()) })
    for (const id of marcadas) {
      const cabe = Object.values(finales.get(id)?.renglones ?? {}).reduce((s, c) => s + c, 0)
      if (cabe < aCentavos(montosRederivados.get(id))) montosRederivados.set(id, cabe / 100)
    }
  }
  // D6 (hz:2a215c44): un fijo con `guardaLoQueCabe` que ya no reparte todo su importe baja a lo que reparte, medido con los % ya topados
  // a su ámbito. Va ANTES del exceso (Codex r1 #1 de D6): medido con su importe viejo, el exceso recortaba de más un % de cuenta y la
  // siguiente pasada se lo regresaba. Una sola pasada (Codex r2 #2: repetirla hasta un punto fijo podía dar decenas de miles de
  // vueltas). Lo que esto no cierra (un centavo que se mueve entre un % topado y un fijo en una cuenta llena) es el límite aceptado de
  // D1 (founder, 9-dic); el cálculo único para todos es hz:2a215c44:D5.
  // hz:433063d4:D18: con un paquete en la cuenta, un fijo de CUENTA también guarda sólo lo que reparte: lo que no cabe en lo que no es
  // paquete no baja la cabecera (el paquete se cobra a su precio). Sin paquete, un fijo de cuenta conserva su importe como siempre.
  const conPaquete = renglones.some(esRenglonDePaquete)
  const fijos = filas.filter(f => {
    if (montosRederivados.has(f.id)) return false
    const r = leerReparto(f.reparto)
    return r?.guardaLoQueCabe === true || (conPaquete && r?.alcance === 'CUENTA')
  })
  if (fijos.length > 0) {
    const { finales } = calcular(
      renglones,
      filas.map(f => (montosRederivados.has(f.id) ? { ...f, amount: montosRederivados.get(f.id)! } : f)),
      { rederivadas: new Set(montosRederivados.keys()) },
    )
    for (const fila of fijos) {
      const reparte = Object.values(finales.get(fila.id)?.renglones ?? {}).reduce((s, c) => s + c, 0)
      // Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
      // Una parte separada SÍ sube: la de un % sigue a lo de hoy, y la de un fijo nunca pasa del importe de su cuenta (`calcular`).
      // D15: la que se calcula desde lo que dio la mesa se guarda siempre (pudo subir desde lo guardado).
      if (reparte < aCentavos(fila.amount) || !guardadas.includes(fila) || (fila.aplicacionId && reparte !== aCentavos(fila.amount)))
        montosRederivados.set(fila.id, reparte / 100)
    }
  }
  const bajados = new Set(fijos.filter(f => montosRederivados.has(f.id)).map(f => f.id))
  let descuento = filas.reduce((s, f) => s + Number(montosRederivados.get(f.id) ?? f.amount), 0)
  let exceso = filas.reduce((s, f) => s + aCentavos(montosRederivados.get(f.id) ?? f.amount), 0) - techoDeLaCuentaCents(renglones)
  // El exceso sale sólo de lo que se re-deriva, nunca de un fijo (aunque D6 lo haya bajado).
  for (const fila of filas.filter(f => montosRederivados.has(f.id) && !bajados.has(f.id)).sort((a, b) => cronologico(b, a))) {
    if (exceso <= 0) break
    const cents = aCentavos(montosRederivados.get(fila.id))
    const quita = Math.min(Math.max(0, cents), exceso)
    montosRederivados.set(fila.id, (cents - quita) / 100)
    descuento -= quita / 100
    exceso -= quita
  }
  return { montosRederivados, descuento: aPesosRedondeados(descuento) }
}

const conSusMontos = (filas: FilaParaReparto[], montos: ReadonlyMap<string, number>) =>
  filas.map(f => (montos.has(f.id) ? { ...f, amount: montos.get(f.id)! } : f))

const cronologico = (a: FilaParaReparto, b: FilaParaReparto) => {
  const ta = a.createdAt ? new Date(a.createdAt).getTime() : 0
  const tb = b.createdAt ? new Date(b.createdAt).getTime() : 0
  return ta !== tb ? ta - tb : porId(a.id, b.id)
}

/**
 * El reparto final de cada fila con reparto (incluidas las espejo, intactas). Ver «Cálculo canónico» del plan B2:
 * capacidad por renglón; DIRIGIDAS primero, luego las partes de una cuenta separada y al final de CUENTA, cada grupo por (createdAt, id).
 */
export function repartosDeLaOrden(
  renglones: RenglonParaReparto[],
  filas: FilaParaReparto[],
  o: { rederivadas?: ReadonlySet<string> } = {},
): Map<string, RepartoDescuento> {
  return calcular(renglones, filas, o).finales
}

/** T-S: de cada % de toda la cuenta (entero o ya separado), lo que le quedaba a cada renglón cuando tomó su turno. Un fijo no la baja. */
export function basesDeLosPorcentajes(renglones: RenglonParaReparto[], filas: FilaParaReparto[]): Map<string, Record<string, number>> {
  const alcanza = renglones.filter(x => !x.orderPromotionId && !esRenglonDePaquete(x))
  const queda = new Map(alcanza.map(x => [x.id, aportacionCents(x)] as const))
  const bases = new Map<string, Record<string, number>>()
  for (const f of filas.filter(f => seRecalculaComoPorcentajeDeCuenta({ ...f, reparto: null })).sort(cronologico)) {
    bases.set(f.id, Object.fromEntries(queda))
    for (const [id, c] of Object.entries(leerReparto(f.reparto)?.renglones ?? {})) if (queda.has(id)) queda.set(id, queda.get(id)! - c)
  }
  return bases
}

/** Lo que cada renglón todavía puede recibir después de todas las filas de la orden (P11 elige y topa el premio con esto). */
export function capacidadRestante(renglones: RenglonParaReparto[], filas: FilaParaReparto[]): Map<string, number> {
  return calcular(renglones, filas, {}).capacidad
}

function calcular(
  renglones: RenglonParaReparto[],
  filas: FilaParaReparto[],
  o: { rederivadas?: ReadonlySet<string> },
): { finales: Map<string, RepartoDescuento>; capacidad: Map<string, number>; paraPorcentaje: Map<string, number> } {
  // hz:433063d4:D18: el renglón del paquete no tiene lugar: ninguna fila, de cuenta ni dirigida, le da parte.
  const capacidad = new Map(renglones.map(x => [x.id, esRenglonDePaquete(x) ? 0 : aportacionCents(x)] as const))
  const promo = new Set(renglones.filter(x => x.orderPromotionId).map(x => x.id))
  const ordenados = [...renglones.map(x => x.id)].sort(porId)
  const finales = new Map<string, RepartoDescuento>()
  const dirigidas: Array<[FilaParaReparto, RepartoDescuento]> = []
  const partes: Array<[FilaParaReparto, RepartoDescuento]> = []
  const deCuenta: Array<[FilaParaReparto, RepartoDescuento]> = []
  for (const fila of filas) {
    if (o.rederivadas?.has(fila.id)) {
      const previo = leerReparto(fila.reparto)
      if (previo?.alcance === 'DIRIGIDO' && previo.ambito) {
        // P1: sigue DIRIGIDA; sus pesos son los totales de los renglones de su ámbito (D4: el congelado).
        const pesos = Object.fromEntries(renglones.filter(x => enSuAmbito(x, previo)).map(x => [x.id, aCentavos(x.total)] as const))
        dirigidas.push([fila, { ...previo, renglones: pesos }])
      } else if (previo?.alcance === 'DIRIGIDO') {
        if (fila.aplicacionId) {
          partes.push([fila, previo])
          continue
        }
        // D6: el fijo que `importesDeLasFilas` bajó a lo que reparte sigue DIRIGIDO a sus mismos renglones (sin ámbito no se re-deriva).
        dirigidas.push([fila, previo])
      } else if (previo?.alcance === 'CUENTA' && !seRecalculaComoPorcentajeDeCuenta(fila)) {
        // hz:433063d4:D18: el fijo de cuenta que bajó a lo que reparte (cuenta con paquete) conserva sus destinos (su base, sus combos).
        deCuenta.push([fila, previo])
      } else {
        // La regla del recálculo (fuera la promoción, dentro el «Otro importe»: D5, founder 8-dic «A»), conservando lo que el
        // escritor declaró: su tope (R6), su marca de D16 (B2b) y la de hz:feb65e93:D1. Sus destinos son los mismos renglones sobre los
        // que `importesDeLasFilas` calcula su %: si conservara los del escritor, el importe saldría de una base y se repartiría en otra.
        const regla = nuevoRepartoDeCuenta({
          conPromociones: false,
          tope: previo?.tope ?? null,
          sobreLoRebajado: !!previo?.sobreLoRebajado,
        })
        deCuenta.push([fila, previo?.reduceImpuesto !== undefined ? { ...regla, reduceImpuesto: previo.reduceImpuesto } : regla])
      }
      continue
    }
    const actual = leerReparto(fila.reparto)
    if (!actual) continue
    if (actual.espejo) finales.set(fila.id, actual)
    else (actual.alcance === 'DIRIGIDO' ? (fila.aplicacionId ? partes : dirigidas) : deCuenta).push([fila, actual])
  }
  const dar = (fila: FilaParaReparto, r: RepartoDescuento, ids: string[], pesos: number[]) => {
    const monto = aCentavos(fila.amount)
    const tope = (id: string) => capacidad.get(id) ?? 0
    const partes = repartirConTopes(
      monto,
      ids.map((id, i) => ({ peso: pesos[i], tope: tope(id) })),
    )
    // Lo que no cupo con sus pesos (un destino se llenó, o un destino en 0 recuperó lugar) va a sus otros destinos con
    // lugar, en proporción al lugar. Si todo cupo, `resto` es 0 y sincronizar dos veces da lo mismo (idempotente).
    const resto = monto - partes.reduce((s, c) => s + c, 0)
    if (resto > 0) {
      const lugar = ids.map((id, i) => tope(id) - partes[i])
      repartirConTopes(
        resto,
        lugar.map(l => ({ peso: l, tope: l })),
      ).forEach((c, i) => (partes[i] += c))
    }
    ids.forEach((id, i) => capacidad.set(id, tope(id) - partes[i]))
    const porRenglon = r.alcance === 'DIRIGIDO' ? Object.fromEntries(ids.map((id, i) => [id, partes[i]] as const)) : aObjeto(ids, partes)
    const ambitoPorRenglon = anotarAmbito(r, renglones)
    finales.set(fila.id, { ...r, renglones: porRenglon, ...(ambitoPorRenglon ? { ambitoPorRenglon } : {}) })
  }
  // hz:a9657299:D2 (founder, 22-dic: «A»): lo que las filas ya servidas rebajaron de cada extra de cada renglón.
  const dado = new Map<string, number>()
  /**
   * Una fila a EXTRAS: a cada extra, a lo más lo que costó menos lo que ya le rebajaron, y a cada renglón, a lo más su lugar. Lo que no
   * cabe se pierde: no va al producto ni a otra fila. Al nacer pide su % de cada extra (se redondea UNA vez, sobre la suma, y a ningún
   * extra le toca más que su % al centavo de arriba) o, un fijo y una cortesía, todo su costo (llenan los otros extras con lugar). Después
   * cada extra pide la parte que ya tiene: se queda igual o baja, nunca sube.
   */
  const darAExtras = (fila: FilaParaReparto, r: RepartoDescuento, porExtra: ExtrasPorRenglon, ids: string[]) => {
    const suma = (lista: Prisma.Decimal[]) => lista.reduce((s, x) => s.plus(x), new Prisma.Decimal(0))
    const destinos = ids.map(id => {
      const lugar = capacidad.get(id) ?? 0
      const extras = Object.entries(porExtra[id] ?? {})
        .sort(([a], [b]) => porId(a, b))
        .map(([extra, { costo, parte }]) => {
          const queda = Math.max(0, costo - (dado.get(`${id}|${extra}`) ?? 0))
          const pide = parte === undefined && fila.type === 'PERCENTAGE' ? dec(fila.value).mul(costo).div(100) : dec(parte ?? costo)
          return {
            extra,
            costo,
            peso: parte ?? costo,
            cabe: Prisma.Decimal.min(pide, queda),
            tope: Math.min(pide.ceil().toNumber(), queda),
          }
        })
      return {
        extras,
        peso: extras.reduce((s, x) => s + x.peso, 0),
        cabe: Prisma.Decimal.min(suma(extras.map(x => x.cabe)), lugar),
        tope: Math.min(
          extras.reduce((s, x) => s + x.tope, 0),
          lugar,
        ),
      }
    })
    const cabe = suma(destinos.map(d => d.cabe))
      .toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP)
      .toNumber()
    const porRenglon = repartirConTopes(Math.min(Math.max(0, aCentavos(fila.amount)), cabe), destinos)
    const extras: ExtrasPorRenglon = {}
    ids.forEach((id, i) => {
      const partes = repartirConTopes(porRenglon[i], destinos[i].extras)
      extras[id] = Object.fromEntries(destinos[i].extras.map((x, k) => [x.extra, { costo: x.costo, parte: partes[k] }] as const))
      destinos[i].extras.forEach((x, k) => dado.set(`${id}|${x.extra}`, (dado.get(`${id}|${x.extra}`) ?? 0) + partes[k]))
      capacidad.set(id, (capacidad.get(id) ?? 0) - porRenglon[i])
    })
    finales.set(fila.id, { ...r, renglones: Object.fromEntries(ids.map((id, i) => [id, porRenglon[i]] as const)), extras })
  }
  // D1 (dirección A): el premio de sellos va primero; las demás dirigidas, por fecha como siempre (sin premio, nada cambia). Con premio,
  // los fijos dirigidos van antes que los % que se re-derivan en su ámbito (Codex r4 #3): el % se topa a lo que deja el fijo, sea cual
  // sea el orden en que se aplicaron; si no, el fijo guardaba menos de lo que resta la cuenta y quedaban centavos sin repartir.
  const conRegalo = dirigidas.some(([f]) => esRegalo(f))
  const rederivada = (f: FilaParaReparto) => Number(conRegalo && seRecalculaDentroDeSuAmbito(f))
  for (const [fila, r] of dirigidas.sort(
    ([a], [b]) => Number(esRegalo(b)) - Number(esRegalo(a)) || rederivada(a) - rederivada(b) || cronologico(a, b),
  )) {
    const ids = Object.keys(r.renglones)
      .filter(id => capacidad.has(id))
      .sort(porId)
    if (r.extras) {
      darAExtras(fila, r, r.extras, ids)
      continue
    }
    dar(
      fila,
      r,
      ids,
      ids.map(id => r.renglones[id]),
    )
  }
  // T-S: las partes de una cuenta separada van donde iban de enteras: después de lo dirigido y antes de lo que se puso después. Primero los
  // %, por fecha, cada uno sobre lo que le queda al renglón. Lo guardado de un renglón vale mientras le quede lo mismo que cuando se guardó;
  // lo demás (lo que llegó después y lo que ya no vale lo mismo) lleva el % como en una cuenta sin separar: un solo redondeo por fila.
  const terminar = (fila: FilaParaReparto, { reduccionPorRenglon: anterior, ...r }: RepartoDescuento, suyos: Record<string, number>) => {
    for (const [id, c] of Object.entries(suyos)) capacidad.set(id, capacidad.get(id)! - c)
    // El IVA que restó un renglón vale con sus centavos guardados; el de los demás lo pone `sincronizarRepartos` (`loAgregado`). Una parte
    // que guardó centavos y nada de IVA no restó IVA al separar: lo que anotó la última pasada no es memoria.
    const guardada = r.guardadoPorRenglon ? r.reduccionGuardadaPorRenglon : anterior
    const reduccion =
      guardada && Object.entries(guardada).filter(([id]) => suyos[id] !== undefined && suyos[id] === r.guardadoPorRenglon?.[id])
    finales.set(fila.id, { ...r, renglones: suyos, ...(reduccion ? { reduccionPorRenglon: Object.fromEntries(reduccion) } : {}) })
  }
  partes.sort(([a], [b]) => cronologico(a, b))
  for (const [fila, r] of partes.filter(([f]) => esParteDePorcentaje(f))) {
    const guardado = r.guardadoPorRenglon!
    const bases = r.basePorRenglon ?? {}
    // Con un tope en pesos lo que le toca a uno depende de todos: si uno cambió o se fue, se calculan todos.
    const igual = (id: string) => bases[id] === capacidad.get(id)
    const todos = r.tope === undefined || Object.keys(bases).every(igual)
    const vale = (id: string) => guardado[id] !== undefined && (bases[id] === undefined || (todos && igual(id)))
    const suyos = Object.fromEntries(
      ordenados
        .filter(id => guardado[id] !== undefined)
        .map(id => [id, vale(id) ? Math.min(guardado[id], capacidad.get(id)!) : 0] as const),
    )
    const otros = ordenados.filter(id => !vale(id) && !promo.has(id) && capacidad.get(id)! > 0)
    const lugar = otros.map(id => capacidad.get(id)!)
    const porciento = porcentajeEnCentavos(
      lugar.reduce((s, c) => s + c, 0),
      fila.value,
    )
    const libre = r.tope === undefined ? porciento : aCentavos(r.tope) - Object.values(suyos).reduce((s, c) => s + c, 0)
    const nuevos = repartirConTopes(
      Math.max(0, Math.min(porciento, libre)),
      lugar.map(l => ({ peso: l, tope: l })),
    )
    terminar(fila, r, { ...suyos, ...Object.fromEntries(otros.map((id, i) => [id, nuevos[i]] as const)) })
  }
  // Un fijo de toda la cuenta no baja la base de un % (founder, 9-dic): lo que les queda a los que se pongan después se mide antes de ellos.
  const paraPorcentaje = new Map(capacidad)
  // hz:14c40593:D4: un fijo separado es un importe de SU cuenta (Σ de lo guardado, también lo de quien ya se fue). Cada renglón, lo que tenía
  // al separar o lo que hoy le cabe; lo que quedó libre, a los que tengan lugar, en proporción a él (en un combo, sólo si los incluía).
  for (const [fila, r] of partes.filter(([f]) => !esParteDePorcentaje(f))) {
    const guardado = r.guardadoPorRenglon ?? r.renglones
    const suyos = Object.fromEntries(
      ordenados.filter(id => guardado[id] !== undefined).map(id => [id, Math.min(guardado[id], capacidad.get(id)!)] as const),
    )
    const total = (mapa: Record<string, number>) => Object.values(mapa).reduce((s, c) => s + c, 0)
    const lugar = ordenados.map(id => (r.conCombos || !promo.has(id) ? capacidad.get(id)! - (suyos[id] ?? 0) : 0))
    repartirConTopes(
      total(guardado) - total(suyos),
      lugar.map(l => ({ peso: l, tope: l })),
    ).forEach((c, i) => {
      if (c > 0) suyos[ordenados[i]] = (suyos[ordenados[i]] ?? 0) + c
    })
    terminar(fila, r, suyos)
  }
  for (const [fila, r] of deCuenta.sort(([a], [b]) => cronologico(a, b))) {
    const base = r.base && r.base.length > 0 ? new Set(r.base) : null
    const ids = ordenados.filter(id => (base ? base.has(id) : r.conPromociones || !promo.has(id)))
    dar(
      fila,
      r,
      ids,
      ids.map(id => capacidad.get(id) ?? 0),
    )
  }
  return { finales, capacidad, paraPorcentaje }
}

/** Decimal de cualquier entrada; nulo, basura o infinito ⇒ 0. Nunca lanza (ver cabecera del módulo). */
const dec = (v: unknown): Prisma.Decimal => {
  try {
    const d = new Prisma.Decimal(typeof v === 'number' ? v : String(v ?? 0))
    return d.isFinite() ? d : new Prisma.Decimal(0)
  } catch {
    return new Prisma.Decimal(0)
  }
}

/**
 * D16 (spec planes 6-7 §4.8): «aplicar antes de impuestos» es una convención de EE.UU.; en México el precio ya trae su IVA.
 * Con IVA incluido o contrato desconocido un descuento NO baja el impuesto. Con impuesto aparte baja el que se cobró en lo
 * que de verdad le tocó a cada renglón (Codex r1 #1: un 2×1 no regala el mismo % de cada renglón): Σ parte × impuesto ÷
 * total, topado al impuesto de esos renglones y al de la cabecera, en Decimal y con UN redondeo al final (Codex r1 #2).
 */
export function reduccionDeImpuestoCobrado(
  contrato: unknown,
  partes: Record<string, number>,
  renglones: Array<{ id: string; total: unknown; taxAmount?: unknown }>,
  topeCabecera?: unknown,
): number {
  if (contrato !== 'IVA_APARTE') return 0
  const renglonPorId = new Map(renglones.map(r => [r.id, r] as const))
  let suma = new Prisma.Decimal(0)
  let impuestoDelAlcance = new Prisma.Decimal(0)
  for (const [id, centavos] of Object.entries(partes)) {
    const renglon = renglonPorId.get(id)
    if (!renglon || !(centavos > 0)) continue
    const total = dec(renglon.total)
    const impuesto = dec(renglon.taxAmount)
    if (total.lte(0) || impuesto.lte(0)) continue
    suma = suma.plus(new Prisma.Decimal(centavos).div(100).mul(impuesto).div(total))
    impuestoDelAlcance = impuestoDelAlcance.plus(impuesto)
  }
  let reduccion = Prisma.Decimal.min(suma, impuestoDelAlcance)
  if (topeCabecera !== undefined) reduccion = Prisma.Decimal.min(reduccion, Prisma.Decimal.max(0, dec(topeCabecera)))
  return reduccion.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).toNumber()
}

/**
 * R9 (Codex r4 R4-1; entra con P12, que es quien convierte este IVA en dinero cobrado): cuánto IVA se llevan de la cabecera
 * los renglones que SALEN de la orden (se borran o se anulan). Es un DELTA —el IVA registrado de esos renglones—, no un
 * recálculo: la cabecera conserva su autoridad en todo lo demás (la de una importada no es la suma de sus renglones). Se topa a
 * la BASE de la cabecera —su impuesto de hoy más lo que restaron las filas que VUELVEN en esta transacción (Codex r5)—: nunca
 * baja de cero por un renglón, y alcanza también la cabecera que D16 ya dejó en 0 (lo que D16 restó vuelve con la fila retirada
 * y se va con el renglón). Con IVA incluido, nada: el IVA del renglón vive dentro de su precio y la cabecera no lo suma (P12).
 */
export function impuestoQueSeLlevan(
  contrato: unknown,
  cabecera: { taxAmount: unknown; reduccionesQueVuelven: unknown[] },
  salen: Array<{ taxAmount?: unknown }>,
): Prisma.Decimal {
  const cero = new Prisma.Decimal(0)
  if (contrato === 'IVA_INCLUIDO') return cero
  const delRenglon = salen.reduce((s, r) => s.plus(Prisma.Decimal.max(0, dec(r.taxAmount))), cero)
  if (delRenglon.lte(0)) return cero
  const base = cabecera.reduccionesQueVuelven.reduce<Prisma.Decimal>((s, g) => s.plus(dec(g)), dec(cabecera.taxAmount))
  return Prisma.Decimal.min(delRenglon, Prisma.Decimal.max(0, base)).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
}

/**
 * Codex r5 #1: las filas cuya reducción de impuesto NO tiene garantizado volver en esta transacción — sin la marca de D16 (el
 * motor de antes de D16 restó un 16 % inventado con `estimateAverageTaxRate`, borrado en B2b T2), o marcadas en una orden que
 * ya no es IVA_APARTE (la sincronización sólo recalcula allí). Precisión de Codex r6: el recorte de B2c sí devuelve entera la
 * de una fila que RETIRA por completo, pero no la de una que recorta o deja; marcarlas todas es conservador. Con ellas R9 no
 * puede cuadrar: sumarlas a la base deja la cabecera negativa; clamparlas deja su reducción guardada para volver como deuda.
 */
export function reduccionesQueNoVuelven<T extends { taxReduction?: unknown; reparto?: unknown }>(contrato: unknown, filas: T[]): T[] {
  return filas.filter(f => !dec(f.taxReduction).isZero() && !(contrato === 'IVA_APARTE' && leerReparto(f.reparto)?.reduceImpuesto === true))
}

// ── B2c (P4, P5): los renglones que salen de la cuenta o dejan de costar ─────────────────────────────────────────────

export type RenglonQueCambia = {
  id: string
  appliedDiscountId?: string | null
  isCortesia?: boolean
  discountAmount: unknown
  /** T-S, fix round 1: el renglón SIGUE en la cuenta (se regala, no se anula ni se mueve): una parte separada conserva lo guardado. */
  seQueda?: boolean
}
export type FilaParaRecorte = FilaParaReparto & { discountId?: string | null; isComp?: boolean }
export type Recorte =
  | { accion: 'NADA' }
  | { accion: 'RETIRAR'; quitaCents: number }
  | { accion: 'RECORTAR'; quitaCents: number; amountCents: number; appliedToItemIds: string[]; reparto: RepartoDescuento | null }

/**
 * W7 A1, decisión (ii) del founder (12-nov): la cuenta está LLENA si sus filas ya cubren Σ `total` de sus renglones: el tope de la cuenta
 * está mordiendo. Es el mismo techo que `importesDeLasFilas`: entra toda fila (también las espejo y las viejas sin reparto) y todo
 * renglón (la cortesía de la terminal con su total bruto, que su espejo cubre; la del móvil ya en $0). El servicio y la propina no
 * entran: no son mercancía. Se mide ANTES del recorte y de cambiar los renglones.
 */
export function cuentaLlena(
  renglones: Array<{ total: unknown; creditPackId?: string | null }>,
  filas: Array<{ amount: unknown }>,
): boolean {
  return filas.reduce((s, f) => s + aCentavos(f.amount), 0) >= techoDeLaCuentaCents(renglones)
}

/** El techo de Σ filas: Σ `total` de los renglones que no son paquete (hz:433063d4:D18; sin paquete, todos, como siempre). */
const techoDeLaCuentaCents = (renglones: Array<{ total: unknown; creditPackId?: string | null }>) =>
  renglones.reduce((s, x) => (esRenglonDePaquete(x) ? s : s + aCentavos(x.total)), 0)

/**
 * W7 A1 y D5 (hz:518a5782): los renglones y las filas de ANTES del cambio dicen si la cuenta está llena, si un % de ámbito estaba topado,
 * si le queda un renglón que valga algo y el lugar que le queda a cada uno, para saber si su ámbito está lleno aunque la cuenta no.
 */
export const contextoDeRecorte = (vivos: RenglonParaReparto[], filas: FilaParaReparto[]) => ({
  vivos,
  cuentaLlena: cuentaLlena(vivos, filas),
  ambito: { capacidad: capacidadRestante(vivos, filas), fuera: regaladoPorRenglon(vivos, filas) },
})

/**
 * B2c (P4, P5; founder 1-oct): qué le pasa a una fila cuando ciertos renglones salen de la cuenta o dejan de costar. `contexto` (W7
 * A1): los renglones de la orden ANTES del cambio y si la cuenta estaba llena; sin él, el recorte es el de siempre.
 * DIRIGIDA (y espejo): se recorta por la parte GUARDADA de los destinos que salen; si salen todos, se retira entera. CUENTA:
 * nada (la sincronización la re-reparte). Vieja sin reparto: sólo las dos formas de espejo que reconoce
 * `revertirDescuentoDelRenglon` —la de `buildItemDiscountRow` y la cortesía de «Cobrar» (COMP SIN `discountId`: una COMP del
 * catálogo es de cuenta, y la cortesía de su renglón es independiente)—; lo demás es D8. Nunca lanza.
 */
export function recorteDeFila(
  fila: FilaParaRecorte,
  renglones: RenglonQueCambia[],
  contexto?: {
    vivos: RenglonParaReparto[]
    cuentaLlena: boolean
    /** D5: el lugar que le queda a cada renglón y lo que la base de un % deja fuera (`regaladoPorRenglon` con las filas), antes del cambio. */
    ambito?: { capacidad: ReadonlyMap<string, number>; fuera: ReadonlyMap<string, number> }
  },
): Recorte {
  const salen = new Map(renglones.map(r => [r.id, r] as const))
  const monto = aCentavos(fila.amount)
  const reparto = leerReparto(fila.reparto)
  const ids = fila.appliedToItemIds ?? []
  const recortar = (quita: number, nuevoReparto: RepartoDescuento | null): Recorte =>
    quita >= monto
      ? { accion: 'RETIRAR', quitaCents: monto }
      : {
          accion: 'RECORTAR',
          quitaCents: quita,
          amountCents: monto - quita,
          appliedToItemIds: ids.filter(id => !salen.has(id)),
          reparto: nuevoReparto,
        }
  if (reparto?.alcance === 'DIRIGIDO' && fila.aplicacionId && reparto.guardadoPorRenglon) {
    // Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
    // hz:14c40593:D4: lo guardado no se toca, ni lo del que sale: `calcular` dice qué reciben los demás, y si se quedó sin renglones, los que
    // lleguen (como una cuenta sin separar que se vació; por eso nunca se retira). Uno que se REGALA sigue en la cuenta, en 0.
    const tocados = Object.keys(reparto.renglones).filter(id => salen.has(id))
    if (tocados.length === 0) return { accion: 'NADA' }
    const seQueda = (id: string) => !salen.has(id) || !!salen.get(id)!.seQueda
    const quita = tocados.reduce((s, id) => s + reparto.renglones[id], 0)
    const ajusta = (mapa: Record<string, number>) =>
      Object.fromEntries(
        Object.entries(mapa)
          .filter(([id]) => seQueda(id))
          .map(([id, c]) => [id, salen.has(id) ? 0 : c] as const),
      )
    return {
      accion: 'RECORTAR',
      quitaCents: quita,
      amountCents: monto - quita,
      appliedToItemIds: ids.filter(seQueda),
      reparto: {
        ...reparto,
        renglones: ajusta(reparto.renglones),
        ...(reparto.reduccionPorRenglon ? { reduccionPorRenglon: ajusta(reparto.reduccionPorRenglon) } : {}),
      },
    }
  }
  if (reparto?.alcance === 'DIRIGIDO') {
    const destinos = Object.keys(reparto.renglones)
    const tocados = destinos.filter(id => salen.has(id))
    if (tocados.length === 0) return { accion: 'NADA' }
    if (tocados.length === destinos.length) return { accion: 'RETIRAR', quitaCents: monto }
    const quedan = destinos.filter(id => !salen.has(id))
    const quita = tocados.reduce((s, id) => s + reparto.renglones[id], 0)
    const extras = reparto.extras // hz:a9657299:D2: un renglón que sale se lleva también sus extras
    // Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
    // Los centavos de IVA que ya había restado cada renglón que sigue se quedan tal cual; los de los que se van se van con ellos.
    const nuevo = {
      ...reparto,
      renglones: Object.fromEntries(quedan.map(id => [id, reparto.renglones[id]] as const)),
      ...(reparto.reduccionPorRenglon
        ? { reduccionPorRenglon: Object.fromEntries(Object.entries(reparto.reduccionPorRenglon).filter(([id]) => !salen.has(id))) }
        : {}),
      ...(extras ? { extras: Object.fromEntries(quedan.filter(id => extras[id]).map(id => [id, extras[id]] as const)) } : {}),
    }
    // 🔴 W7 A1, decisión (ii) del founder (12-nov; Codex r4 #1, r5 #2, r6 #1, r7 #1): en una cuenta LLENA, un % de ámbito TOPADO (su
    // importe sin tope, con los renglones de antes del cambio, es mayor que el guardado: no cupo, al crearlo o al recalcular) sobrevive
    // mientras le quede un renglón que valga algo: se recorta a $0 y el recálculo que siempre sigue lo vuelve a derivar. Antes,
    // `quita ≥ monto` lo borraba y al liberar lugar ya no volvía. Fuera de una cuenta llena, el recorte es exactamente el de siempre.
    // D5 (hz:518a5782): desde D1 (6-dic) un % también se topa contra SU ámbito, así que «llena» vale también para su ámbito: todos sus
    // renglones sin lugar (medido antes del cambio). Así anular B no borra un 80 % de A y B que sigue valiendo para A. Con la cuenta
    // llena, lo de siempre (la pieza de un premio cuenta en la base: el % vuelve si el premio regresa, D1). Con sólo el ámbito lleno,
    // «topado» se mide con la regla del recálculo, la pieza del premio fuera (Codex r2 #1): un % que entró completo se retira, como hoy.
    const amb = contexto?.ambito
    const ambitoLleno = !!amb && destinos.filter(id => amb.capacidad.has(id)).every(id => amb.capacidad.get(id)! <= 0)
    if (quita >= monto && (contexto?.cuentaLlena || ambitoLleno) && seRecalculaDentroDeSuAmbito(fila)) {
      const fuera = contexto.cuentaLlena ? regaladoPorRenglon(contexto.vivos, []) : amb!.fuera
      const sinTope = importeSinTope(contexto.vivos, fila, fuera)
      const porId = new Map(contexto.vivos.map(r => [r.id, r] as const))
      const quedaConValor = quedan.some(id => {
        const r = porId.get(id)
        return !!r && !estaRegalado(r) && aCentavos(r.total) > 0
      })
      if (sinTope !== null && aCentavos(sinTope) > monto && quedaConValor) {
        return { accion: 'RECORTAR', quitaCents: monto, amountCents: 0, appliedToItemIds: ids.filter(id => !salen.has(id)), reparto: nuevo }
      }
    }
    return recortar(quita, nuevo)
  }
  if (reparto) return { accion: 'NADA' }
  if (ids.length === 1 && fila.discountId && salen.get(ids[0])?.appliedDiscountId === fila.discountId)
    return { accion: 'RETIRAR', quitaCents: monto }
  if (fila.isComp === true && fila.type === 'COMP' && !fila.discountId) {
    const tocados = ids.filter(id => salen.has(id))
    if (tocados.length === 0 || !tocados.every(id => salen.get(id)!.isCortesia)) return { accion: 'NADA' }
    if (tocados.length === ids.length) return { accion: 'RETIRAR', quitaCents: monto }
    const quita = tocados.reduce((s, id) => s + aCentavos(salen.get(id)!.discountAmount), 0)
    return recortar(quita, null)
  }
  return { accion: 'NADA' }
}

// ── hz:2eb4740a:D16: los descuentos de la cuenta sin sus cortesías (`RepartoDescuento.mesa`) ─────────────────────────────

const comoFila = (f: FilaDeLaMesa): FilaParaRecorte => ({ ...f.columnas, ...f, amount: f.amountCents / 100 })
/** Un % se calcula otra vez en cada cambio de la cuenta; un fijo guarda lo que le cupo al ponerlo (hz:2a215c44:D1). */
export const esPorcentajeDeLaMesa = (f: FilaDeLaMesa): boolean =>
  seRecalculaComoPorcentajeDeCuenta(comoFila(f)) || seRecalculaDentroDeSuAmbito(comoFila(f))

/** Los renglones como si nadie los hubiera regalado: cada uno con su descuento propio, el que duplica su espejo. */
function sinRegalar(renglones: RenglonParaReparto[], mesa: FilaDeLaMesa[], regalados: ReadonlySet<string>): RenglonParaReparto[] {
  const propio = new Map<string, number>()
  for (const { reparto } of mesa)
    if (reparto.espejo) for (const [id, c] of Object.entries(reparto.renglones)) propio.set(id, (propio.get(id) ?? 0) + c)
  return renglones.map(x => (regalados.has(x.id) ? { ...x, isCortesia: false, discountAmount: (propio.get(x.id) ?? 0) / 100 } : x))
}

/** La mesa después de cualquier cambio de la cuenta, con la regla ÚNICA de los recalculadores. */
export function mesaAlDia(mesa: FilaDeLaMesa[], renglones: RenglonParaReparto[], regalados: ReadonlySet<string>): FilaDeLaMesa[] {
  const vale = new Map(renglones.map(x => [x.id, aCentavos(x.total)] as const))
  // Lo de un renglón que ya no está se va con él, y un descuento propio nunca pasa de lo que hoy vale su renglón.
  const suyas = mesa.flatMap(f => {
    if (f.reparto.alcance === 'CUENTA') return [f]
    const partes = Object.entries(f.reparto.renglones).flatMap(([id, c]) =>
      vale.has(id) ? [[id, f.reparto.espejo ? Math.min(c, vale.get(id)!) : c] as const] : [],
    )
    if (partes.length === 0) return []
    const perdio = Object.values(f.reparto.renglones).reduce((s, c) => s + c, 0) - partes.reduce((s, [, c]) => s + c, 0)
    return [{ ...f, amountCents: f.amountCents - perdio, reparto: { ...f.reparto, renglones: Object.fromEntries(partes) } }]
  })
  const cuenta = sinRegalar(renglones, suyas, regalados)
  const recalcular = (filas: FilaParaRecorte[]) => {
    const { montosRederivados: montos } = importesDeLasFilas(cuenta, filas)
    return { montos, repartos: repartosDeLaOrden(cuenta, conSusMontos(filas, montos), { rederivadas: new Set(montos.keys()) }) }
  }
  // A un fijo escondido no le quita lugar un %: eso se decide al quitar la cortesía, con la cuenta de verdad. Mientras siga otra, ese % es más
  // chico y el fijo sí cabe (Codex código r4 #1).
  const [todas, fijas] = [recalcular(suyas.map(comoFila)), recalcular(suyas.filter(f => !esPorcentajeDeLaMesa(f)).map(comoFila))]
  return suyas.map(f => {
    const { montos, repartos } = f.escondida && !esPorcentajeDeLaMesa(f) ? fijas : todas
    return { ...f, amountCents: montos.has(f.id) ? aCentavos(montos.get(f.id)) : f.amountCents, reparto: repartos.get(f.id) ?? f.reparto }
  })
}

/** Lo que queda de cada descuento de la mesa cuando ciertos renglones se regalan (`seQueda`) o salen de la cuenta. `null` = nada. */
export function recortarMesa(
  mesa: FilaDeLaMesa[],
  renglones: RenglonParaReparto[],
  regalados: ReadonlySet<string>,
  salen: RenglonQueCambia[],
): Array<FilaDeLaMesa | null> {
  const vivos = sinRegalar(renglones, mesa, regalados)
  const filas = mesa.map(comoFila)
  const contexto = contextoDeRecorte(vivos, filas)
  return mesa.map((f, i) => {
    const r = recorteDeFila(filas[i], salen, contexto)
    if (r.accion === 'NADA') return f
    if (r.accion === 'RETIRAR') return null
    return { ...f, amountCents: r.amountCents, appliedToItemIds: r.appliedToItemIds, reparto: r.reparto ?? f.reparto }
  })
}

/**
 * La otra forma de dejar la cuenta al quitar una cortesía: cada fijo se queda como se ve en los productos que esa cortesía no tapaba, y a los
 * suyos (`vuelven`) les regresa lo que la mesa les daba, sin pasar de su importe. Un % se calcula otra vez con la cuenta, como siempre.
 */
export function regresarSoloLoSuyo(
  mesa: FilaDeLaMesa[],
  quedan: Array<FilaDeLaMesa | null>,
  vivas: ReadonlyMap<string, FilaDeLaMesa>,
  vuelven: ReadonlySet<string>,
): Array<FilaDeLaMesa | null> {
  return quedan.map((f, i) => {
    const viva = vivas.get(mesa[i].id)
    if (!f || (viva && f.reparto.alcance === 'CUENTA' && !esPorcentajeDeLaMesa(f))) return viva ?? f
    if (esPorcentajeDeLaMesa(f)) return f
    const partes = Object.fromEntries(Object.entries(viva?.reparto.renglones ?? {}).filter(([id]) => !vuelven.has(id)))
    let amountCents = Object.values(partes).reduce((s, c) => s + c, 0)
    for (const id of Object.keys(f.reparto.renglones).filter(x => vuelven.has(x))) {
      partes[id] = Math.min(f.reparto.renglones[id], Math.max(0, mesa[i].amountCents - amountCents))
      amountCents += partes[id]
    }
    if (Object.keys(partes).length === 0) return null
    const extras = f.reparto.extras && { extras: { ...f.reparto.extras, ...viva?.reparto.extras } }
    return { ...f, amountCents, appliedToItemIds: Object.keys(partes), reparto: { ...(viva ?? f).reparto, renglones: partes, ...extras } }
  })
}

/** Lo que rebaja la cuenta con esos descuentos puestos en lugar de los suyos, con la regla ÚNICA de los recalculadores. */
export function loQueRebajan(
  renglones: RenglonParaReparto[],
  filas: FilaParaReparto[],
  puestos: Array<FilaDeLaMesa | null>,
  vuelven: ReadonlySet<string>,
): number {
  const suyos = puestos.filter(f => f !== null)
  const demas = filas.filter(f => !suyos.some(s => s.id === f.id))
  return importesDeLasFilas(sinRegalar(renglones, suyos, vuelven), [...demas, ...suyos.map(comoFila)]).descuento
}

// ── D8: lo que no trae reparto (filas de antes de B2, cabecera de delivery). Lo consume la factura (B3a). ──────────────

/** Texto para el dueño (va en «No se pudo facturar»). Sin jerga: no dice «reparto» (pedido del autor de B3a). */
export const MOTIVO_SIN_REPARTO_IVA_MEZCLADO =
  'Esta venta tiene un descuento general y productos con IVA distinto, y no quedó registrado cuánto le descontó a cada producto; no se puede facturar desde aquí.'

export type ResultadoSinConstancia = { ok: true; porRenglon: Record<string, number> } | { ok: false; motivo: string }

/** D8: un solo IVA ⇒ proporcional (dentro de una tasa repartir no mueve impuesto); IVA mezclado ⇒ motivo. Nunca lanza. */
export function repartirSinConstancia(
  montoCents: number,
  renglones: Array<{ id: string; importeCents: number; grupoIva: string }>,
): ResultadoSinConstancia {
  // Codex r1 P3: centavos enteros o nada — ni lanzar (es lectura) ni truncar dinero en silencio.
  if (!Number.isInteger(montoCents) || renglones.some(x => !Number.isInteger(x.importeCents))) {
    return { ok: false, motivo: 'No se pudo calcular cuánto le descontó esta venta a cada producto; no se puede facturar desde aquí.' }
  }
  if (montoCents <= 0) return { ok: true, porRenglon: {} }
  if (new Set(renglones.map(x => x.grupoIva)).size > 1) return { ok: false, motivo: MOTIVO_SIN_REPARTO_IVA_MEZCLADO }
  const base = renglones.map(x => ({ id: x.id, peso: Math.max(0, x.importeCents) })).sort((a, b) => porId(a.id, b.id))
  const disponible = base.reduce((s, b) => s + b.peso, 0)
  if (disponible < montoCents) {
    return {
      ok: false,
      motivo: `El descuento ($${(montoCents / 100).toFixed(2)}) es mayor que lo que suman los productos de la venta ($${(disponible / 100).toFixed(2)}).`,
    }
  }
  const conPeso = base.filter(b => b.peso > 0)
  return {
    ok: true,
    porRenglon: aObjeto(
      conPeso.map(b => b.id),
      repartirProporcional(
        montoCents,
        conPeso.map(b => b.peso),
      ),
    ),
  }
}
