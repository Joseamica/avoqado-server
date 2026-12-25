import type { Prisma } from '@prisma/client'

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

/**
 * hz:0e9fdf20:D1 (R13) · Al cambiar el teléfono de la ficha: la liga de sus anticipos salió al número de antes, y «Enviada» ya no es verdad.
 * Va ANTES de escribir el teléfono: ese cambio cierra la ficha a «Llegó», que ya tiene la cita tomada, y se trabarían.
 */
export const olvidarLigasEnviadas = (tx: Prisma.TransactionClient, deQuien: { venueId: string; customerId: string }) =>
  tx.reservation.updateMany({ where: { ...deQuien, depositLinkSentAt: { not: null } }, data: { depositLinkSentAt: null } })
