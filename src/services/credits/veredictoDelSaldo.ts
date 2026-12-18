/**
 * hz:58b8415a:D2 · ¿Este saldo paga ESTE horario, y si no, por qué? Lo pinta la página de reservas tal cual, en sus cuatro pantallas
 * (antes cada una lo deducía a su modo y se contradecían). Es el mismo orden de reglas que el canje, sin tocar la base:
 * Ilimitado → 1 persona, vence antes, ya tiene lugar en esa clase con un pase (`revisarPase`); normal → cantidad, luego vence antes
 * (`redeemCreditsForReservation`); al final, en los dos, deja fuera otra clase del periodo (`exigirPeriodo`, hz:79185340:D6). Si cambias
 * una regla del canje, cámbiala aquí también. Lo que cambie entre esta lectura y «Reservar» (otra pestaña canjeó, recepción devolvió) lo
 * rechaza el canje con su texto: esto sólo lee.
 */
export type MotivoDelSaldo = 'VENCE_ANTES' | 'FALTAN' | 'PERSONAL' | 'YA_EN_LA_CLASE' | 'DEJA_FUERA'
export type VeredictoDelSaldo = { sirve: true } | { sirve: false; motivo: MotivoDelSaldo; faltan?: number }

export function veredictoDelSaldo(
  /** `noAntesDe` (hz:79185340:D6): compra con Ilimitado desde la primera clase; antes de esa fecha deja fuera otra (`exigirPeriodo`). */
  saldo: { remainingQuantity: number; unlimited: boolean; expiresAt: Date | null; noAntesDe?: Date | null },
  lugares: number,
  startsAt: Date,
  /** Sólo en una clase: la clienta ya tiene un lugar en ella pagado con un Ilimitado suyo (`revisarPase` regla c). */
  paseYaEnLaClase = false,
): VeredictoDelSaldo {
  const venceAntes = !!saldo.expiresAt && startsAt >= saldo.expiresAt
  const dejaFuera: VeredictoDelSaldo =
    saldo.noAntesDe && startsAt < saldo.noAntesDe ? { sirve: false, motivo: 'DEJA_FUERA' } : { sirve: true }
  if (saldo.unlimited) {
    if (lugares > 1) return { sirve: false, motivo: 'PERSONAL' }
    if (venceAntes) return { sirve: false, motivo: 'VENCE_ANTES' }
    return paseYaEnLaClase ? { sirve: false, motivo: 'YA_EN_LA_CLASE' } : dejaFuera
  }
  if (saldo.remainingQuantity < lugares) return { sirve: false, motivo: 'FALTAN', faltan: lugares - saldo.remainingQuantity }
  return venceAntes ? { sirve: false, motivo: 'VENCE_ANTES' } : dejaFuera
}

/**
 * Un paquete EN VENTA, comprado ahora, ¿sigue vigente al empezar el horario? Entrega + `validityDays` × 24 h, como `fulfillPurchase`.
 * hz:79185340:D6: «desde la primera clase» siempre llega: la clase para la que se compra es la que lo estrena.
 */
export function llegaAlHorario(
  pack: { validityDays: number | null; validityStartsOnFirstClass?: boolean },
  startsAt: Date,
  ahora = Date.now(),
): boolean {
  if (pack.validityStartsOnFirstClass) return true
  return !pack.validityDays || ahora + pack.validityDays * 24 * 60 * 60 * 1000 > startsAt.getTime()
}
