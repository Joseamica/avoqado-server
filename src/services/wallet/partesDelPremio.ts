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
 * S4: ¿`StampReward.parts` es un combo, como lo ve la base? Espejo de `premioEsComboSql`: un arreglo de más de un elemento, se lea
 * o no (un combo ilegible sigue siendo combo y falla cerrado). `null` de JSON, `NULL` de SQL o un objeto ⇒ no.
 */
export function tieneVariasPartes(valor: unknown): boolean {
  return Array.isArray(valor) && valor.length > 1
}

/** Una parte del combo que la clienta decidió dejar («Usar sin …», S5). */
export type ParteSinUsar = { productId: string } | { categoryId: string }

/**
 * S5: las partes que quedan tras quitar las que la clienta deja. Cada entrada quita la PRIMERA parte aún no quitada con su mismo
 * `productId` (PRODUCTO) o `categoryId` (CATEGORIA): «2 de Cafés» son dos entradas. Una entrada sin parte (sobra, o el premio cambió)
 * ⇒ `{ cambio: true }`. Devuelve los índices de las partes que quedan, en su orden.
 */
export function quitarPartes(partes: ParteDelPremio[], sinPartes: ParteSinUsar[]): { restantes: number[] } | { cambio: true } {
  const quitadas = new Set<number>()
  for (const s of sinPartes) {
    const i = partes.findIndex(
      (p, j) =>
        !quitadas.has(j) &&
        ('productId' in s ? p.tipo === 'PRODUCTO' && p.productId === s.productId : p.tipo === 'CATEGORIA' && p.categoryId === s.categoryId),
    )
    if (i < 0) return { cambio: true }
    quitadas.add(i)
  }
  return { restantes: partes.map((_, i) => i).filter(i => !quitadas.has(i)) }
}

/**
 * Elige UNA pieza de la cuenta por parte: entre todas las asignaciones posibles, la que cubre más partes y vale más (combo,
 * hz:ca384958:D3). Sin pieza ⇒ el índice de la parte va en `faltantes` y el premio no se canjea.
 *
 * Coincidencia: PRODUCTO = el mismo `productId`; CATEGORIA = la categoría actual del renglón, o su producto está en la foto.
 * Un renglón cuenta si le queda una unidad libre y su PRIMERA unidad vale más de 0 (`min(precio, capacidad)`): una cortesía, una línea
 * por peso o un renglón de precio 0 con extras no cuentan. Cada pieza regala `min(precio, lo que el renglón aún cobra)`, que puede ser 0
 * en la 2.ª unidad de un 2x1 o de un descuento de línea: lo regalado de un renglón nunca pasa de lo que cobra.
 *
 * Gana, en orden (el desempate no depende de los ids, salvo el último, que sólo cambia QUÉ renglón):
 *   1. más partes cubiertas;
 *   2. lo que más BAJA la cuenta (D1: `cobraCents`; sin él es igual al total) y luego el mayor total;
 *   3. la que primero cubre las primeras partes del premio;
 *   4. la primera en el orden de candidatos: más baja, más centavos, mayor precio unitario, `id` menor.
 * Con UNA parte da exactamente la pieza de la voraz de la fase 1.
 *
 * Poda: por parte sólo se prueban sus N mejores renglones (N = número de partes). Basta: las otras N−1 partes usan a lo más N−1
 * renglones, así que siempre queda uno del top-N sin tocar, y moverla ahí no le baja el valor. Con N ≤ 5: a lo más 6⁵ hojas.
 */
export function elegirPiezas(
  partes: ParteDelPremio[],
  renglones: RenglonParaPartes[],
): { piezas: PiezaDelPremio[]; faltantes: number[]; totalCents: number } {
  const n = partes.length
  const candidatos = partes.map(parte => {
    const enLaFoto = parte.tipo === 'CATEGORIA' ? new Set(parte.productIds) : null
    const coincide = (r: RenglonParaPartes): boolean => {
      if (parte.tipo === 'PRODUCTO') return r.productId !== null && r.productId === parte.productId
      return r.categoryIdActual === parte.categoryId || (r.productId !== null && enLaFoto!.has(r.productId))
    }
    return renglones
      .filter(r => !r.porPeso && coincide(r) && !(r.cantidad < 1))
      .map(r => {
        const centavos = Math.min(r.unitPriceCents, r.capacidadCents)
        // Sin el `Math.max(0, …)` del recorrido: sólo diferiría con un `cobraCents` negativo, que no existe.
        return { r, centavos, baja: Math.min(centavos, r.cobraCents ?? r.capacidadCents) }
      })
      .filter(c => c.centavos > 0) // también descarta NaN
      .sort(
        (a, b) =>
          b.baja - a.baja ||
          b.centavos - a.centavos ||
          b.r.unitPriceCents - a.r.unitPriceCents ||
          (a.r.id < b.r.id ? -1 : a.r.id > b.r.id ? 1 : 0),
      )
      .slice(0, n)
      .map(c => c.r)
  })

  const unidadesUsadas = new Map<string, number>()
  const centavosUsados = new Map<string, number>()
  const actual: PiezaDelPremio[] = []
  let mejor: { cubiertas: number; baja: number; total: number; mascara: number; piezas: PiezaDelPremio[] } | null = null

  const recorrer = (i: number, baja: number, total: number, mascara: number): void => {
    if (i === n) {
      const cubiertas = actual.length
      if (
        mejor === null ||
        cubiertas > mejor.cubiertas ||
        (cubiertas === mejor.cubiertas &&
          (baja > mejor.baja || (baja === mejor.baja && (total > mejor.total || (total === mejor.total && mascara > mejor.mascara)))))
      ) {
        mejor = { cubiertas, baja, total, mascara, piezas: [...actual] }
      }
      return
    }
    for (const r of candidatos[i]) {
      const usadas = unidadesUsadas.get(r.id) ?? 0
      if (r.cantidad - usadas < 1) continue
      const ya = centavosUsados.get(r.id) ?? 0
      const centavos = Math.min(r.unitPriceCents, r.capacidadCents - ya)
      const bajaPieza = Math.max(0, Math.min(centavos, (r.cobraCents ?? r.capacidadCents) - ya))
      unidadesUsadas.set(r.id, usadas + 1)
      centavosUsados.set(r.id, ya + centavos)
      actual.push({ parte: i, renglonId: r.id, centavos })
      recorrer(i + 1, baja + bajaPieza, total + centavos, mascara | (1 << (n - 1 - i)))
      actual.pop()
      unidadesUsadas.set(r.id, usadas)
      centavosUsados.set(r.id, ya)
    }
    recorrer(i + 1, baja, total, mascara) // la parte sin cubrir
  }
  recorrer(0, 0, 0, 0)

  const piezas = mejor!.piezas
  const cubiertas = new Set(piezas.map(p => p.parte))
  const faltantes = partes.map((_, i) => i).filter(i => !cubiertas.has(i))
  return { piezas, faltantes, totalCents: piezas.reduce((suma, p) => suma + p.centavos, 0) }
}

/** «Agrega Cafés para usar el premio». Con varias partes: «Agrega Café y Pan…» / «Agrega A, B y C…». Nada que agregar ⇒ ''. */
export function textoDeFaltantes(partes: ParteDelPremio[], faltantes: number[]): string {
  const nombres = faltantes.map(i => partes[i]?.nombre).filter((n): n is string => !!n)
  if (nombres.length === 0) return ''
  const lista = nombres.length === 1 ? nombres[0] : `${nombres.slice(0, -1).join(', ')} y ${nombres[nombres.length - 1]}`
  return `Agrega ${lista} para usar el premio`
}
