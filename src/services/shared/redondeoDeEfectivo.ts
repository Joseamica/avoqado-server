// src/services/shared/redondeoDeEfectivo.ts

/**
 * Redondeo de efectivo configurable: el negocio elige cómo se redondea el cobro EN EFECTIVO al $0.50 (apagado · abajo ·
 * cercano · arriba). La venta queda exacta; el ajuste `r` (centavos, con signo) es del cajón, como el «cash rounding» de Square.
 *
 * 🔴 El POS es el ÚNICO que decide `r` (con su copia espejo en Kotlin, `RedondeoDeEfectivo.kt`, y los mismos vectores de
 * `tests/fixtures/redondeo-de-efectivo-casos.json`). El SERVIDOR sólo comprueba que el `r` recibido sea el que da el modo con que
 * el aparato lo calculó (`esRedondeoValido`), nunca lo recalcula con el modo vigente.
 */

export type CashRoundingModeTS = 'OFF' | 'DOWN' | 'NEAREST' | 'UP'

const PASO_CENTS = 50

/** Ajuste en centavos con signo para cobrar `dueCents` en efectivo. «Nunca a $0»: si dejaría el cobro en 0, no se redondea. */
export function redondearEfectivo(dueCents: number, mode: CashRoundingModeTS): number {
  const resto = dueCents % PASO_CENTS
  if (dueCents <= 0 || resto === 0 || mode === 'OFF') return 0
  const r = mode === 'DOWN' ? -resto : mode === 'UP' ? PASO_CENTS - resto : resto < PASO_CENTS / 2 ? -resto : PASO_CENTS - resto
  return dueCents + r <= 0 ? 0 : r
}

/** `r = 0` siempre vale (abono, app vieja, modo apagado); si no, sólo el redondeo real del modo del aparato. */
export function esRedondeoValido(dueCents: number, r: number, mode: CashRoundingModeTS | null | undefined): boolean {
  if (r === 0) return true
  if (!mode || mode === 'OFF') return false
  return r === redondearEfectivo(dueCents, mode)
}

export const MODOS_DE_REDONDEO: readonly CashRoundingModeTS[] = ['OFF', 'DOWN', 'NEAREST', 'UP']

/** ¿Es un modo que el POS puede declarar? (forma; la regla la decide `esRedondeoValido`). */
export function esModoDeRedondeo(valor: unknown): valor is CashRoundingModeTS {
  return typeof valor === 'string' && (MODOS_DE_REDONDEO as readonly string[]).includes(valor)
}

/** ¿Tiene forma de ajuste? Entero con |r| < paso. */
export function esAjusteConForma(valor: unknown): valor is number {
  return typeof valor === 'number' && Number.isInteger(valor) && Math.abs(valor) < PASO_CENTS
}

/**
 * Con ajuste (r ≠ 0), la venta y la propina tienen que ser centavos enteros: con fracciones el asiento suma antes de redondear y la
 * respuesta redondea cada importe, y un mismo cobro quedaba con dos cifras ($40.00 y $40.01). Sin ajuste no se exige (apps viejas).
 */
export function importesEnterosConAjuste(amountCents: unknown, tipCents: unknown, rCents: unknown): boolean {
  if (rCents == null || rCents === 0) return true
  return Number.isInteger(amountCents) && (tipCents == null || Number.isInteger(tipCents))
}
export const MENSAJE_IMPORTES_CON_FRACCION = 'Con redondeo de efectivo, la venta y la propina deben ser centavos enteros.'

/** El efectivo que entra al cajón por un cobro: venta + propina + ajuste (centavos). Las excepciones de «ya entró dinero» lo usan. */
export function efectivoFisicoCents(amountCents: number, tipCents: number, rCents: number): number {
  return amountCents + tipCents + rCents
}

/**
 * El ajuste que de verdad se queda, cuando el servidor recortó el cobro (otro aparato abonó en el mismo instante): el cajón recibe lo
 * retenido más `r`, nunca menos de 0. Si se topa, el `r` efectivo es −retenido.
 */
export function ajusteEfectivoCents(retenidoCents: number, rCents: number): number {
  return Math.max(rCents, -retenidoCents) + 0 // `+ 0`: nunca un −0
}

/**
 * Redondeo de efectivo en el comprobante digital: `{ cashRoundingAmount }` en pesos con signo, o nada si es 0 (o el cobro es de antes).
 * Lo usan los dos generadores (`generateAndStoreReceipt` y el de la TPV) para que `dataSnapshot.payment` tenga UN solo contrato.
 */
export function redondeoDelRecibo(cashRoundingAmount: unknown): { cashRoundingAmount?: number } {
  const r = Number(cashRoundingAmount ?? 0)
  return Number.isFinite(r) && r !== 0 ? { cashRoundingAmount: r } : {}
}
