import type { PaymentResult } from './payment.service'

/**
 * Lo que lee quien paga cuando su intento con Mercado Pago terminó SIN cobrar y él lo puede corregir: la página le deja abrir otro. Se guarda en
 * `CheckoutSession.errorMessage`, así que lo lee igual al pagar, al repetir, al consultar o al recargar (hz:3e3883b6:D5).
 */
export const MOTIVOS = {
  correo: 'Mercado Pago no aceptó tu correo y no se te cobró. Revísalo e inténtalo otra vez.',
  datos: 'Mercado Pago no aceptó los datos de este pago y no se te cobró. Revísalos e inténtalo otra vez, o usa otra forma de pago.',
  datosDeTarjeta:
    'El banco no reconoció los datos de tu tarjeta y no se te cobró. Revisa el número, el vencimiento y el código, e inténtalo otra vez.',
  tarjeta: 'Tu tarjeta fue rechazada y no se te cobró. Prueba con otra tarjeta o forma de pago.',
  pago: 'Tu pago fue rechazado y no se te cobró. Prueba con otra tarjeta o forma de pago.',
  repetido:
    'Este pago no se cobró porque parece repetido: ya hay otro por el mismo importe. Antes de pagar otra vez, confírmalo con el negocio.',
  cancelado: 'Este pago se canceló y no se te cobró. Puedes intentarlo otra vez.',
}

/** El motivo de un pago que Mercado Pago dio por terminado sin cobrar; `null` si no terminó así. La página dice lo mismo (`motivoDelRechazo`). */
export function motivoSinCobro(pago: Pick<PaymentResult, 'status' | 'status_detail' | 'payment_type_id'>): string | null {
  if (pago.status === 'cancelled') return MOTIVOS.cancelado
  if (pago.status !== 'rejected') return null
  if (pago.status_detail === 'cc_rejected_duplicated_payment') return MOTIVOS.repetido
  if (pago.status_detail?.startsWith('cc_rejected_bad_filled')) return MOTIVOS.datosDeTarjeta
  return pago.payment_type_id?.endsWith('_card') ? MOTIVOS.tarjeta : MOTIVOS.pago
}

/** Un intento cerrado sin cobrar, por su motivo: ¿lo corrige quien paga, o este cobro ya no se puede hacer? `null`: no consta que no se cobró. */
export function codigoSinCobro(session: {
  status: string
  errorMessage: string | null
}): 'PAYMENT_DATA_REJECTED' | 'PAYMENT_NOT_CHARGED' | null {
  if (session.status !== 'CANCELLED' || !session.errorMessage) return null
  return Object.values(MOTIVOS).includes(session.errorMessage) ? 'PAYMENT_DATA_REJECTED' : 'PAYMENT_NOT_CHARGED'
}
