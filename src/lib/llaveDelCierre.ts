/** Llave que no encaja con ninguna autorización atada: un token suelto nunca autoriza un cierre de caja. */
export const LLAVE_SIN_CIERRE = 'cierre-caja:sin-llave'

/** cuid v1 de Prisma (`@default(cuid())`) y del `operationId` de la TPV (`CuidV1.next()`). */
const CUID = /^c[a-z0-9]{24}$/

/**
 * Permisos 4d-3 (hz:a3cf9914:D28, «como Square»): llave de UN cierre de caja hecho con el PIN de un gerente,
 * `cierre-caja:<shiftId del SERVIDOR>:<operationId del cierre>`. El PIN presta el permiso de cerrar ESA caja en ESE cierre;
 * no lleva importe porque se pide antes de contar. Sin ids válidos → el centinela.
 */
export function llaveDelCierre(shiftId: string, operationId: string): string {
  if (typeof shiftId !== 'string' || typeof operationId !== 'string') return LLAVE_SIN_CIERRE
  if (!CUID.test(shiftId) || !CUID.test(operationId)) return LLAVE_SIN_CIERRE
  return `cierre-caja:${shiftId}:${operationId}`
}

/** La caja de una llave `cierre-caja:`, o `null` si no lo es. */
export function cajaDeLaLlave(llave: string | null | undefined): string | null {
  const m = /^cierre-caja:(c[a-z0-9]{24}):c[a-z0-9]{24}$/.exec(llave ?? '')
  return m ? m[1] : null
}
