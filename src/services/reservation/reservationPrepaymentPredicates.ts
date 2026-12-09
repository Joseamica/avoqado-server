// src/services/reservation/reservationPrepaymentPredicates.ts
/**
 * Predicados PUROS del medio de sistema «Pagado en línea» (hz:fa9494ad:D14), sin un solo import: los usan módulos que no pueden
 * cargar Prisma al cargarse (misma razón que `giftCardPredicados`).
 */

/** ¿El medio es el de sistema «Pagado en línea» (`systemKind = RESERVATION_PREPAYMENT`)? */
export function isReservationPrepaymentTenderKind(systemKind: string | null | undefined): boolean {
  return systemKind === 'RESERVATION_PREPAYMENT'
}

/** Lo que ve quien intenta devolver, mover o cobrar con ese pago desde la caja, la terminal, el panel o el MCP. */
export const MENSAJE_PAGO_EN_LINEA_SE_DEVUELVE_POR_LA_RESERVA =
  'Este pago se hizo en línea al reservar: se devuelve desde la reservación (deshaz la llegada y cancélala), no desde la caja.'

export const RESERVATION_PREPAYMENT_REFUND_VIA_RESERVATION = 'RESERVATION_PREPAYMENT_REFUND_VIA_RESERVATION'
export const RESERVATION_PREPAYMENT_TENDER_NOT_ALLOWED = 'RESERVATION_PREPAYMENT_TENDER_NOT_ALLOWED'
