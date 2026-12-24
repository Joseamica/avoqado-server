/**
 * Cuánto de `totalCents` les toca a `cuantas` unidades de un renglón de `cantidad`, empezando en la unidad `desde`: el piso por unidad
 * y el residuo a las primeras unidades. Lo usan el escritor de devoluciones (`refund.dashboard.service.ts`) y el libro de la orden (B4b),
 * los dos sobre lo que el renglón COBRÓ (C2 A-R2: `cobradoDeLaOrden.ts`), no sobre su total bruto. Pura.
 */
export function parteDeUnidades(totalCents: number, cantidad: number, desde: number, cuantas: number): number {
  if (cantidad <= 0 || cuantas <= 0) return 0
  const baseUnit = Math.floor(totalCents / cantidad)
  const remainder = totalCents % cantidad
  const end = desde + cuantas
  const bonusUnits = Math.max(0, Math.min(remainder, end) - Math.min(remainder, desde))
  return baseUnit * cuantas + bonusUnits
}

/**
 * hz:28d26371:D3: lo que regresa por unas piezas de un renglón que además pagó servicio en %. El TOTAL es la cuenta que ya hacen las
 * pantallas con `chargedTotal` (producto + servicio, repartidos juntos por pieza), nunca más de lo que queda de los dos; de ahí, lo del
 * producto es lo que cobraron esas piezas y lo demás es servicio, sin que ninguno pase de lo suyo. Sin servicio, es la cuenta de siempre.
 */
export function devueltoDeLasPiezas(p: {
  cobradoCents: number
  servicioCents: number
  cantidad: number
  desde: number
  piezas: number
  yaProductoCents: number
  yaServicioCents: number
}): { productoCents: number; servicioCents: number } {
  const quedaProducto = Math.max(0, p.cobradoCents - p.yaProductoCents)
  const quedaServicio = Math.max(0, p.servicioCents - p.yaServicioCents)
  const deEstas = (cents: number) => parteDeUnidades(cents, p.cantidad, p.desde, p.piezas)
  const total = Math.min(deEstas(p.cobradoCents + p.servicioCents), quedaProducto + quedaServicio)
  const productoCents = Math.max(total - quedaServicio, Math.min(total, deEstas(p.cobradoCents), quedaProducto))
  return { productoCents, servicioCents: total - productoCents }
}
