/**
 * hz:42319dbd:D2: la comisión de Avoqado que Mercado Pago le regresa al negocio con UNA devolución, en centavos. Su documentación dice que
 * vuelve en proporción a lo devuelto; medido el 30-dic-2026 en su ambiente de prueba: cada devolución redondea a centavos su parte y la que
 * completa el cobro se lleva el resto. Se calcula en vez de preguntarle porque el dueño puede anotarla ANTES de devolver en su cuenta de
 * Mercado Pago, y ahí todavía contestaría 0.
 */
export function comisionQueRegresaCents(i: {
  comisionCents: number
  /** Venta + propina del cobro. */
  cobradoCents: number
  devueltoCents: number
  /** Lo devuelto antes por Mercado Pago (no lo que fue a saldo a favor) y la comisión que ya regresó con eso. */
  devueltoAntesCents: number
  regresadoAntesCents: number
}): number {
  // Nunca más de lo que falta ni de lo que se devuelve.
  const queda = Math.min(i.devueltoCents, Math.max(0, i.comisionCents - i.regresadoAntesCents))
  if (i.devueltoAntesCents + i.devueltoCents >= i.cobradoCents) return queda
  return Math.min(queda, Math.round((i.comisionCents * i.devueltoCents) / i.cobradoCents))
}
