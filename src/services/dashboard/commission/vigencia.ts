/** En qué momento va una comisión según sus fechas. `active` es otra cosa: el interruptor de la persona. */
export type EstadoDeVigencia = 'ACTIVE' | 'SCHEDULED' | 'EXPIRED'

/** La MISMA regla con la que el motor elige quién paga (`findActiveCommissionConfigs`): los dos extremos cuentan. */
export function estadoDeVigencia(c: { effectiveFrom: Date; effectiveTo: Date | null }, ahora: Date = new Date()): EstadoDeVigencia {
  if (c.effectiveFrom > ahora) return 'SCHEDULED'
  return c.effectiveTo && c.effectiveTo < ahora ? 'EXPIRED' : 'ACTIVE'
}
