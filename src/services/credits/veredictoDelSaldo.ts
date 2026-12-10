/**
 * hz:58b8415a:D2 · ¿Este saldo paga ESTE horario, y si no, por qué? Lo pinta la página de reservas tal cual, en sus cuatro pantallas
 * (antes cada una lo deducía a su modo y se contradecían). Es el mismo orden de reglas que el canje, sin tocar la base:
 * Ilimitado → 1 persona, vence antes, ya tiene lugar en esa clase con un pase (`revisarPase`); normal → cantidad, luego vence antes
 * (`redeemCreditsForReservation`). Si cambias una regla del canje, cámbiala aquí también. Lo que cambie entre esta lectura y
 * «Reservar» (otra pestaña canjeó, recepción devolvió) lo rechaza el canje con su texto: esto sólo lee.
 */
export type MotivoDelSaldo = 'VENCE_ANTES' | 'FALTAN' | 'PERSONAL' | 'YA_EN_LA_CLASE'
export type VeredictoDelSaldo = { sirve: true } | { sirve: false; motivo: MotivoDelSaldo; faltan?: number }

export function veredictoDelSaldo(
  saldo: { remainingQuantity: number; unlimited: boolean; expiresAt: Date | null },
  lugares: number,
  startsAt: Date,
  /** Sólo en una clase: la clienta ya tiene un lugar en ella pagado con un Ilimitado suyo (`revisarPase` regla c). */
  paseYaEnLaClase = false,
): VeredictoDelSaldo {
  const venceAntes = !!saldo.expiresAt && startsAt >= saldo.expiresAt
  if (saldo.unlimited) {
    if (lugares > 1) return { sirve: false, motivo: 'PERSONAL' }
    if (venceAntes) return { sirve: false, motivo: 'VENCE_ANTES' }
    return paseYaEnLaClase ? { sirve: false, motivo: 'YA_EN_LA_CLASE' } : { sirve: true }
  }
  if (saldo.remainingQuantity < lugares) return { sirve: false, motivo: 'FALTAN', faltan: lugares - saldo.remainingQuantity }
  return venceAntes ? { sirve: false, motivo: 'VENCE_ANTES' } : { sirve: true }
}

/** Un paquete EN VENTA, comprado ahora, ¿sigue vigente al empezar el horario? Entrega + `validityDays` × 24 h, como `fulfillPurchase`. */
export function llegaAlHorario(pack: { validityDays: number | null }, startsAt: Date, ahora = Date.now()): boolean {
  return !pack.validityDays || ahora + pack.validityDays * 24 * 60 * 60 * 1000 > startsAt.getTime()
}
