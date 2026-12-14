import { Prisma } from '@prisma/client'

/**
 * Una devolución de clase que la clienta pudo volver a usar en `momento`: crédito que regresó a un paquete que no estaba vencido
 * y que no se reembolsó (a un paquete reembolsado también se le escribe el movimiento, pero el crédito ya no sirve; Codex r5 #4).
 * El correo de la clase cancelada la lee con «ahora»; la liga de una reserva cancelada, con la hora en que se canceló (un paquete
 * que venció o se agotó DESPUÉS no le quita lo que sí se le devolvió).
 */
export function devolucionUsable(momento: Date): Prisma.CreditTransactionWhereInput {
  return {
    type: 'REFUND',
    quantity: { gt: 0 },
    creditPackPurchase: { status: { not: 'REFUNDED' }, OR: [{ expiresAt: null }, { expiresAt: { gt: momento } }] },
  }
}
