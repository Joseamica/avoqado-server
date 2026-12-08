/**
 * hz:6ecaa6e1:D2 — la política de cancelación que aplica a UNA reserva.
 *
 * Si el ESTUDIO movió la hora de la clase después de que ella reservó (`classTimeChangedAt`), cancelarla o cambiarla no le cuesta a
 * la clienta hasta que la clase empiece: sus créditos regresan completos, su depósito no se retiene y el plazo para hacerlo en línea
 * se estira hasta el inicio. Lo demás del negocio se respeta (si deja cancelar o cambiar en línea).
 *
 * Es el único lugar de esa regla: la usan la vista previa de la liga, el guardia de cancelar y de cambiar desde la liga y
 * `cancelReservation` (liga, panel, POS y MCP).
 */
interface PoliticaDeCancelacion {
  minHoursBeforeStart: number | null
  forfeitDeposit: boolean
  creditRefundMode: 'NEVER' | 'ALWAYS' | 'TIME_BASED'
}

export function politicaDeCancelacionDeLaReserva<T extends PoliticaDeCancelacion>(
  delNegocio: T,
  reserva: { classTimeChangedAt?: Date | null },
): T {
  if (!reserva.classTimeChangedAt) return delNegocio
  return { ...delNegocio, creditRefundMode: 'ALWAYS', forfeitDeposit: false, minHoursBeforeStart: 0 }
}
