/**
 * hz:0e9fdf20:D1 (R12) · Un solo contacto de la clienta: primero su ficha y, si falta, el que se dio en la cita (el mismo orden que
 * el recordatorio y los avisos de clase). El nombre va al revés: el que se dio en la cita es para quien es.
 */
export const CONTACTO_DE_LA_FICHA = { firstName: true, lastName: true, phone: true, email: true } as const

export function contactoDeLaReserva(reserva: {
  guestName: string | null
  guestPhone: string | null
  guestEmail: string | null
  customer?: { firstName: string | null; lastName: string | null; phone: string | null; email: string | null } | null
}): { name: string | null; phone: string | null; email: string | null } {
  const { customer } = reserva
  return {
    name: reserva.guestName?.trim() || [customer?.firstName, customer?.lastName].join(' ').trim() || null,
    phone: customer?.phone || reserva.guestPhone || null,
    email: customer?.email || reserva.guestEmail || null,
  }
}
