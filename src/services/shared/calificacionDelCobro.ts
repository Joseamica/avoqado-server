/**
 * La calificación que el cliente dio en la caja (1 a 5 estrellas), como llega del aparato: texto o número. Lo que no se entiende se
 * ignora (`undefined`): una calificación nunca impide registrar dinero que ya se recibió.
 */
export function calificacionDelCobro(valor: unknown): number | undefined {
  const estrellas = typeof valor === 'string' || typeof valor === 'number' ? Number(valor) : NaN
  return Number.isInteger(estrellas) && estrellas >= 1 && estrellas <= 5 ? estrellas : undefined
}
