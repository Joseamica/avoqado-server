import type { Prisma } from '@prisma/client'
import { diferenciaEnCentavos } from './orderBalance'

/**
 * ¿Lo devuelto cubre toda la mercancía de la venta? En centavos exactos (hz:f90179f7:D1).
 *
 * Una venta se da por pagada con un centavo de menos, así que su devolución completa también suma un centavo de menos. Ese centavo
 * sólo se perdona si de verdad faltó al COBRAR: si se cobró entera, devolver un centavo de menos es una devolución parcial.
 *
 * Devolver un abono de una cuenta que todavía debía vuelve a deber ese dinero (`Payment.reopenedAmount`): ni ese abono pagó la venta
 * ni su devolución la deshizo, así que se resta de los dos lados.
 *
 * Si se cobró de más (una venta cobrada dos veces), lo primero que regresa es ese dinero: el cliente se llevó la mercancía, y la venta
 * queda deshecha hasta que se devuelve todo lo cobrado (hz:15ec4b14:D9). Un centavo de más es redondeo y no cuenta.
 */
export async function devolucionCubreLaVenta(
  db: Pick<Prisma.TransactionClient, 'payment'>,
  venta: { venueId: string; orderId: string; mercancia: number; devuelto: number; reabierto: number },
): Promise<boolean> {
  const { venueId, orderId, mercancia, devuelto, reabierto } = venta
  if (diferenciaEnCentavos(devuelto, 0) <= 0) return false
  const falta = diferenciaEnCentavos(mercancia, devuelto)
  if (falta > 1) return false
  const { _sum } = await db.payment.aggregate({
    where: { venueId, orderId, status: 'COMPLETED', OR: [{ type: null }, { type: { not: 'REFUND' } }] },
    _sum: { amount: true },
  })
  const deMas = diferenciaEnCentavos(Number(_sum.amount ?? 0) - reabierto, mercancia)
  if (falta === 1) return deMas === -1
  return deMas <= 1 || falta + deMas <= 0
}

/** Lo devuelto de la venta, en pesos y positivo, SIN lo que se volvió a deber; y cuánto se volvió a deber. */
export function sumarDevuelto(devoluciones: Array<{ amount: unknown; reopenedAmount: unknown }>): { devuelto: number; reabierto: number } {
  const suma = (valores: unknown[]) => valores.reduce<number>((total, v) => total + Math.abs(Number(v ?? 0)), 0)
  const reabierto = suma(devoluciones.map(d => d.reopenedAmount))
  return { devuelto: suma(devoluciones.map(d => d.amount)) - reabierto, reabierto }
}
