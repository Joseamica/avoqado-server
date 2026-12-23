/**
 * ¿Esta fila de `VenueFeature` da acceso HOY? UNA sola regla para todos los lectores (D4 + D6, 5-nov-2026).
 *
 * ```
 * apagada o suspendida                         → NO
 * vencimiento futuro (prueba o cortesía)       → SÍ
 * gracia de cobranza vigente                   → SÍ   (aunque la prueba ya haya vencido: D6)
 * vencimiento pasado                           → NO   (prueba, cortesía o los días de gracia de un cobro fallido, vencidos)
 * sin vencimiento                              → SÍ   (pagada; o un cobro que falló antes del 21-dic-2026: lo corta el 4.º intento)
 * ```
 *
 * 🔴 La gracia sólo AGREGA acceso; nunca lo quita por sí sola. El corte exacto viene de `endDate`: el primer fallo lo pone al fin de
 * la gracia, 4 días tras una prueba y 7 a quien ya pagaba. Hasta el 21-dic-2026 a éste lo cortaba el 4.º intento de Stripe, que cae a
 * las ~3 semanas y no a los 7 días (medido): usaba el plan sin pagarlo. Antes la gracia
 * no contaba y una prueba con tarjeta cuyo primer cobro fallaba perdía el plan desde el día 0 aunque el servidor le
 * hubiera dado días de gracia. Diseño: `docs/audit/2026-11-05-acceso-durante-la-cobranza/promesa.md` («v4»).
 *
 * Módulo PURO y sin imports a propósito: varias suites mockean `basePlan.service` entero y se llevarían la regla con él
 * (la misma lección de `grandfather.ts`).
 */
export interface FilaConVentana {
  active: boolean
  suspendedAt: Date | null
  endDate: Date | null
  /** Obligatorio a propósito: el compilador obliga a cada lectura a traerlo, o decidiría con la regla vieja. */
  gracePeriodEndsAt: Date | null
}

/** Días entre suspender por falta de pago y cancelar la suscripción. */
export const DIAS_PARA_CANCELAR = 7

/**
 * Cuándo se cancela un plan suspendido: 7 días después de la gracia y nunca antes de 7 días suspendido (un 4.º intento tardío suspendía y
 * cancelaba la misma noche). La usan los correos que prometen la fecha; `subscription-cancellation.job.ts` exige lo mismo.
 */
export function fechaDeCancelacion(gracePeriodEndsAt: Date | null, suspendedAt: Date): Date {
  const desde = Math.max(gracePeriodEndsAt?.getTime() ?? 0, suspendedAt.getTime())
  return new Date(desde + DIAS_PARA_CANCELAR * 86_400_000)
}

export function daAcceso(f: FilaConVentana, ahora: Date = new Date()): boolean {
  if (!f.active || f.suspendedAt) return false
  if (!f.endDate || f.endDate >= ahora) return true
  return !!f.gracePeriodEndsAt && f.gracePeriodEndsAt >= ahora
}

/** La misma regla como `where` de Prisma (para las consultas por lote). `ventanaDeAcceso.test.ts` prueba que coinciden. */
export const ventanaDeAccesoWhere = (ahora: Date) => ({
  active: true,
  suspendedAt: null,
  OR: [{ endDate: null }, { endDate: { gte: ahora } }, { gracePeriodEndsAt: { gte: ahora } }],
})
