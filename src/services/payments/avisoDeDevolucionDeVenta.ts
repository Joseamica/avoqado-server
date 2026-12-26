import { piezasDelAviso, type DatosDelAviso } from '@/services/payments/avisoDelReclamoDeVenta'

export interface DatosDeLaDevolucion extends Pick<DatosDelAviso, 'quien' | 'venta' | 'moneda' | 'saldo' | 'zona' | 'porRegistrarCents'> {
  cargoCents: number
  /** Lo que de verdad salió por fuera de Avoqado, entre todos esos reembolsos del cobro. */
  devueltoCents: number
  /** Una liga: lo que además mandó Avoqado a la tarjeta. */
  porAvoqadoCents?: number
  /** Lo que se había dado por reembolsado y Stripe no pudo entregar. */
  rechazadoCents: number
}

/**
 * hz:866db0a4:D1: lo que lee el DUEÑO en la campanita cuando un paquete o una liga de pago se reembolsó desde el Stripe del negocio. Avoqado
 * no quita clases ni cambia la venta: dice qué sigue vivo y dónde se arregla.
 */
export function avisoDeDevolucionDeVenta(d: DatosDeLaDevolucion): { title: string; message: string } {
  const { dinero, deQue, quitar, descontar, registrar, junta } = piezasDelAviso(d)
  if (d.rechazadoCents > 0)
    return {
      title: `No se completó el reembolso de ${dinero(d.rechazadoCents)} ${deQue}`,
      message: 'Stripe no pudo entregárselo al cliente y el dinero regresó a tu cuenta de Stripe. Devuélveselo de otra forma.',
    }
  const completa = d.devueltoCents >= d.cargoCents
  const devuelto = dinero(d.devueltoCents)
  return {
    title: `Se reembolsaron en Stripe ${completa ? 'los ' : ''}${devuelto} ${deQue}`,
    message: junta(
      !completa && `Van ${dinero(d.devueltoCents + (d.porAvoqadoCents ?? 0))} reembolsados de los ${dinero(d.cargoCents)} que pagó.`,
      d.venta.tipo === 'PAQUETE'
        ? ((completa ? quitar('ya salió de tu Stripe') : descontar) ??
            'Ya no le queda nada por usar de ese paquete. Lo que ya reservó sigue en pie.')
        : (registrar ?? 'Ya está anotado en Avoqado.'),
    ),
  }
}
