import type { Prisma } from '@prisma/client'
import { diferenciaEnCentavos } from './orderBalance'

/**
 * ¿Lo devuelto cubre toda la mercancía de la venta? En centavos exactos (hz:f90179f7:D1).
 *
 * Una venta se da por pagada con un centavo de menos, así que su devolución completa también suma un centavo de menos. Ese centavo
 * sólo se perdona si de verdad faltó al COBRAR: si se cobró entera, devolver un centavo de menos es una devolución parcial.
 */
export async function devolucionCubreLaVenta(
  db: Pick<Prisma.TransactionClient, 'payment'>,
  venta: { venueId: string; orderId: string; mercancia: number; devuelto: number },
): Promise<boolean> {
  const { venueId, orderId, mercancia, devuelto } = venta
  if (diferenciaEnCentavos(devuelto, 0) <= 0) return false
  const falta = diferenciaEnCentavos(mercancia, devuelto)
  if (falta !== 1) return falta <= 0
  const { _sum } = await db.payment.aggregate({
    where: { venueId, orderId, status: 'COMPLETED', OR: [{ type: null }, { type: { not: 'REFUND' } }] },
    _sum: { amount: true },
  })
  return diferenciaEnCentavos(mercancia, Number(_sum.amount ?? 0)) === 1
}
