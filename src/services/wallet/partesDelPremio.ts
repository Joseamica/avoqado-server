/**
 * Tarjeta de sellos, fase 1: la PARTE que regala un premio y la pieza de la cuenta que la cubre.
 *
 * El premio congela su parte al nacer (`StampReward.parts`): un arreglo con un solo elemento hoy, que deja lugar al combo de la
 * fase 2. Todo canje (caja, panel, MCP, tienda en línea) elige la pieza con `elegirPiezas`: una sola regla para todos.
 *
 * Módulo PURO: sin base de datos, sin reloj, sin Prisma. Los llamadores le pasan los renglones ya leídos de la cuenta.
 */

export type ParteDelPremio =
  | { tipo: 'PRODUCTO'; productId: string; nombre: string }
  /** `productIds` es la foto de la categoría al nacer el premio: un producto que se movió de categoría después sigue contando. */
  | { tipo: 'CATEGORIA'; categoryId: string; nombre: string; productIds: string[] }

/** Tarjeta de sellos, fase 2 (hz:ca384958:D3): un premio lleva hasta 5 partes (el combo; 2 como mínimo). */
export const MAX_PARTES_DEL_PREMIO = 5

/** La parte tal como la guarda la configuración (`LoyaltyConfig.stampRewardParts`): sin nombre ni foto, que los pone el premio al nacer. */
export type ParteDeConfig = { tipo: 'PRODUCTO'; productId: string } | { tipo: 'CATEGORIA'; categoryId: string }

/** Un renglón de la cuenta, en centavos enteros. */
export interface RenglonParaPartes {
  id: string
  productId: string | null
  /** La categoría que tiene el producto HOY (no la de la foto). */
  categoryIdActual: string | null
  unitPriceCents: number
  cantidad: number
  /** Lo que el renglón TODAVÍA cobra, en total: un 2x1 o una cortesía la bajan, y un descuento ya aplicado también. */
  capacidadCents: number
  /**
   * D1 (dirección A, Codex r2 #3): lo que el renglón cobra HOY con TODO lo dirigido (también un % de artículo que se re-deriva). Sólo
   * ordena: entre las piezas que califican gana la que de verdad baja la cuenta (una ya cubierta por un 100 % de artículo no baja
   * nada), y 0 si tras TODAS las filas ya no cobra nada (Codex r3 #5). Las filas de cuenta no ordenan (Codex r4 #1). Ausente =
   * `capacidadCents` (la caja: ahí no hay % que se re-derive y el orden es el de siempre).
   */
  cobraCents?: number
  /** Las líneas que se venden por peso no se regalan por pieza. */
  porPeso: boolean
}

/** Qué renglón cubre la parte `parte` (índice en el arreglo de partes) y cuántos centavos. */
export interface PiezaDelPremio {
  parte: number
  renglonId: string
  centavos: number
}

const esTexto = (v: unknown): v is string => typeof v === 'string' && v.length > 0

/**
 * Lee `StampReward.parts`. `null` = premio sin partes (todos los de antes de la fase 1): se calcula «lo más caro» como siempre.
 * Nunca lanza. Es todo o nada: si CUALQUIER elemento no tiene la forma, devuelve `null` en vez de quitarlo, porque un premio con
 * una parte descartada en silencio cubriría algo distinto de lo que se le prometió a la clienta. Copia sólo los campos conocidos.
 */
export function leerPartes(valor: unknown): ParteDelPremio[] | null {
  if (!Array.isArray(valor) || valor.length === 0 || valor.length > MAX_PARTES_DEL_PREMIO) return null
  const partes: ParteDelPremio[] = []
  for (const crudo of valor) {
    if (crudo === null || typeof crudo !== 'object') return null
    const p = crudo as Record<string, unknown>
    if (!esTexto(p.nombre)) return null
    if (p.tipo === 'PRODUCTO' && esTexto(p.productId)) {
      partes.push({ tipo: 'PRODUCTO', productId: p.productId, nombre: p.nombre })
    } else if (p.tipo === 'CATEGORIA' && esTexto(p.categoryId) && Array.isArray(p.productIds) && p.productIds.every(esTexto)) {
      partes.push({ tipo: 'CATEGORIA', categoryId: p.categoryId, nombre: p.nombre, productIds: [...p.productIds] })
    } else {
      return null
    }
  }
  return partes
}

/**
 * Lee `LoyaltyConfig.stampRewardParts`: el combo de 2 a 5 partes. Todo o nada, como `leerPartes`: `null` si no es un arreglo de esa
 * medida o si cualquier parte no tiene su forma (tipo conocido e id no vacío). Copia sólo los campos conocidos. Nunca lanza.
 */
export function leerPartesDeConfig(valor: unknown): ParteDeConfig[] | null {
  if (!Array.isArray(valor) || valor.length < 2 || valor.length > MAX_PARTES_DEL_PREMIO) return null
  const partes: ParteDeConfig[] = []
  for (const crudo of valor) {
    if (crudo === null || typeof crudo !== 'object') return null
    const p = crudo as Record<string, unknown>
    if (p.tipo === 'PRODUCTO' && esTexto(p.productId)) partes.push({ tipo: 'PRODUCTO', productId: p.productId })
    else if (p.tipo === 'CATEGORIA' && esTexto(p.categoryId)) partes.push({ tipo: 'CATEGORIA', categoryId: p.categoryId })
    else return null
  }
  return partes
}

/** ¿El premio es un combo? Más de una parte. Una sola parte se comporta exactamente como en la fase 1. */
export function esCombo(partes: ParteDelPremio[] | null): boolean {
  return (partes?.length ?? 0) > 1
}

/**
 * Para cada parte, en orden, elige UNA pieza de la cuenta: entre los renglones que coinciden y aún tienen una unidad libre, el de
 * mayor `min(precio unitario, lo que aún cobra)` mayor a 0; empate: mayor precio unitario y luego `id` menor. Consume esa unidad y
 * esos centavos (una parte siguiente ya no los ve). Sin pieza ⇒ el índice de la parte va en `faltantes` y el premio no se canjea.
 *
 * Coincidencia: PRODUCTO = el mismo `productId`; CATEGORIA = la categoría actual del renglón, o su producto está en la foto.
 * Una cortesía (`capacidadCents` 0) y una línea por peso no cuentan.
 *
 * ponytail: es voraz, parte por parte. Con UNA parte (la fase 1) es exacta; con varias, un orden malo puede dejar una parte sin pieza
 * aunque existiera un reparto que cubría todas. La fase 2 (combo) necesita una búsqueda completa antes de usar más de una parte.
 */
export function elegirPiezas(
  partes: ParteDelPremio[],
  renglones: RenglonParaPartes[],
): { piezas: PiezaDelPremio[]; faltantes: number[]; totalCents: number } {
  const unidadesUsadas = new Map<string, number>()
  const centavosUsados = new Map<string, number>()
  const piezas: PiezaDelPremio[] = []
  const faltantes: number[] = []

  partes.forEach((parte, indice) => {
    const enLaFoto = parte.tipo === 'CATEGORIA' ? new Set(parte.productIds) : null
    const coincide = (r: RenglonParaPartes): boolean => {
      if (parte.tipo === 'PRODUCTO') return r.productId !== null && r.productId === parte.productId
      return r.categoryIdActual === parte.categoryId || (r.productId !== null && enLaFoto!.has(r.productId))
    }

    let mejor: { renglon: RenglonParaPartes; centavos: number; baja: number } | null = null
    for (const r of renglones) {
      if (r.porPeso || !coincide(r)) continue
      if (r.cantidad - (unidadesUsadas.get(r.id) ?? 0) < 1) continue
      const centavos = Math.min(r.unitPriceCents, r.capacidadCents - (centavosUsados.get(r.id) ?? 0))
      if (!(centavos > 0)) continue // también descarta NaN
      const baja = Math.min(centavos, (r.cobraCents ?? r.capacidadCents) - (centavosUsados.get(r.id) ?? 0))
      if (
        mejor === null ||
        baja > mejor.baja ||
        (baja === mejor.baja && centavos > mejor.centavos) ||
        (baja === mejor.baja &&
          centavos === mejor.centavos &&
          (r.unitPriceCents > mejor.renglon.unitPriceCents ||
            (r.unitPriceCents === mejor.renglon.unitPriceCents && r.id < mejor.renglon.id)))
      ) {
        mejor = { renglon: r, centavos, baja }
      }
    }

    if (mejor === null) {
      faltantes.push(indice)
      return
    }
    unidadesUsadas.set(mejor.renglon.id, (unidadesUsadas.get(mejor.renglon.id) ?? 0) + 1)
    centavosUsados.set(mejor.renglon.id, (centavosUsados.get(mejor.renglon.id) ?? 0) + mejor.centavos)
    piezas.push({ parte: indice, renglonId: mejor.renglon.id, centavos: mejor.centavos })
  })

  return { piezas, faltantes, totalCents: piezas.reduce((suma, p) => suma + p.centavos, 0) }
}

/** «Agrega Cafés para usar el premio». Con varias partes: «Agrega Café y Pan…» / «Agrega A, B y C…». Nada que agregar ⇒ ''. */
export function textoDeFaltantes(partes: ParteDelPremio[], faltantes: number[]): string {
  const nombres = faltantes.map(i => partes[i]?.nombre).filter((n): n is string => !!n)
  if (nombres.length === 0) return ''
  const lista = nombres.length === 1 ? nombres[0] : `${nombres.slice(0, -1).join(', ')} y ${nombres[nombres.length - 1]}`
  return `Agrega ${lista} para usar el premio`
}
