/**
 * hz:433063d4:D18, regla (1): ningún descuento toca el renglón del paquete (`OrderItem` con `creditPackId`). Ésta es la base ÚNICA de
 * los descuentos de toda la cuenta: «lo que no es paquete». La usan el reparto y el recálculo (`repartoDescuento.ts`), los beneficios,
 * la lealtad y los descuentos de la caja. Así el neto del renglón del paquete siempre es su total. Puro.
 */

export const esRenglonDePaquete = (r: { creditPackId?: string | null }): boolean => !!r.creditPackId

/**
 * Σ (total − descuento) de los renglones que no son paquete (cada uno nunca < 0), menos los descuentos de cuenta ya aplicados que
 * todavía no se reparten a renglones (un cupón, un premio en %: todos caen sobre lo que no es paquete). Nunca < 0. Centavos enteros.
 */
export function baseSinPaqueteCents(
  renglones: ReadonlyArray<{ creditPackId?: string | null; totalCents: number; discountCents: number }>,
  descuentosDeCuentaSinRepartirCents = 0,
): number {
  const base = renglones.reduce((s, r) => (esRenglonDePaquete(r) ? s : s + Math.max(0, r.totalCents - r.discountCents)), 0)
  return Math.max(0, base - descuentosDeCuentaSinRepartirCents)
}
