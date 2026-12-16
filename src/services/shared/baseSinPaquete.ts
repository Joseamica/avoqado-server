/**
 * hz:433063d4:D18, regla (1): ningún descuento toca el renglón del paquete (`OrderItem` con `creditPackId`). Ésta es la base ÚNICA de
 * los descuentos de toda la cuenta: «lo que no es paquete». El reparto y el recálculo (`repartoDescuento.ts`) le quitan el lugar al
 * paquete con `esRenglonDePaquete`, y lo que les queda para repartir es esta misma base; los escritores (beneficios, lealtad, descuentos
 * de la caja) topan con `baseSinPaqueteCents`. Así el neto del renglón del paquete siempre es su total. Puro.
 */

export const esRenglonDePaquete = (r: { creditPackId?: string | null }): boolean => !!r.creditPackId

/**
 * Σ (total − descuento) de los renglones que no son paquete (cada uno nunca < 0), menos los descuentos de cuenta ya aplicados que
 * todavía no se reparten a renglones. Nunca < 0. Centavos enteros.
 *
 * 🔴 `renglones` va SIEMPRE por `renglones.map(renglonParaLaBase)` (`repartoDescuento.ts`), nunca armado a mano: un combo ya trae su
 * total neto y una cortesía de la terminal conserva su total bruto; con `discountCents = discountAmount` la base saldría distinta de la
 * del reparto. Con esa entrada es Σ `capacidadRestante(renglones, filas)` de lo que no es paquete, mientras las filas caben y tienen
 * reparto; una fila sin reparto no ocupa lugar en el reparto pero sí aquí, como en el techo del recálculo (`importesDeLasFilas`).
 *
 * `descuentosDeCuentaSinRepartirCents`: Σ `amount` (en centavos) de las filas de descuento YA aplicadas a la cuenta cuyo importe no está
 * dentro del `discountAmount` de un renglón: todas salvo las espejo (`reparto.espejo`, el descuento propio de un renglón que ya resta
 * `renglonParaLaBase`). O sea un cupón, un % o un fijo de cuenta, un premio en %, un canje de puntos, una dirigida no espejo (% de
 * categoría, premio de sellos) y una fila vieja sin reparto («Descuento anterior»). Sin filas, 0.
 */
export function baseSinPaqueteCents(
  renglones: ReadonlyArray<{ creditPackId?: string | null; totalCents: number; discountCents: number }>,
  descuentosDeCuentaSinRepartirCents = 0,
): number {
  const base = renglones.reduce((s, r) => (esRenglonDePaquete(r) ? s : s + Math.max(0, r.totalCents - r.discountCents)), 0)
  return Math.max(0, base - descuentosDeCuentaSinRepartirCents)
}
