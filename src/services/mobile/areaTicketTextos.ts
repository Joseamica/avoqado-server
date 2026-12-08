import { AreaTicketStatus } from '@prisma/client'

/**
 * Lo que ve la CAJERA cuando un vale ya no se puede agregar a un cobro (`AREA_TICKET_NOT_ISSUED`). Antes decía «Este vale está en
 * estado DELIVERED.»: el estado en inglés y sin decir qué pasó (hz:f32fb920:D1). Las apps muestran el texto tal cual.
 */
export function textoDelValeNoDisponible(status: AreaTicketStatus | string, enOtroCobro = false): string {
  switch (status) {
    case AreaTicketStatus.PAID:
    case AreaTicketStatus.DELIVERED:
      return 'Este vale ya se cobró.'
    case AreaTicketStatus.CANCELLED:
      return 'Este vale se canceló.'
    case AreaTicketStatus.EXPIRED:
      return 'Este vale ya venció.'
    case AreaTicketStatus.CLAIMED:
      return 'Este vale está siendo cobrado en otra caja.'
    default:
      return enOtroCobro ? 'Este vale ya está en otro cobro.' : 'Este vale ya no se puede cobrar.'
  }
}
