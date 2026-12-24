/**
 * hz:0e9fdf20:D1 (R12) · Un solo contacto de la clienta: primero su ficha y, si falta, el que se dio en la cita (el mismo orden que
 * el recordatorio y los avisos de clase).
 */
export function contactoDeLaReserva(reserva: {
  guestPhone: string | null
  guestEmail: string | null
  customer?: { phone: string | null; email: string | null } | null
}): { phone: string | null; email: string | null } {
  return {
    phone: reserva.customer?.phone || reserva.guestPhone || null,
    email: reserva.customer?.email || reserva.guestEmail || null,
  }
}
