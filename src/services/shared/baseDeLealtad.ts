import { PaymentType, Prisma, TransactionStatus } from '@prisma/client'
import { esPedidoDePlataforma } from './ordenImportada'

/**
 * 🔴 D13 (hz:433063d4:D13, 5-nov): la base de puntos de una venta SALDADA = lo cobrado sin propina (la propina es del personal).
 * En casi todas las ventas `Order.total` trae la propina (cada cobro lo reescribe así) y basta restarla. Un pedido de plataforma
 * pagado por la app NO: la ingesta guarda el total SIN propina (`deliveryOrderIngestion.service.ts`, decisión del 18-ago) y
 * restarla otra vez daba puntos de menos ($100 + $20 de propina ⇒ 80). Si después la caja cobró algo, su cobro reescribe el
 * total CON propina: por eso ahí la base sale de sus cobros (sin reembolsos), que no dependen de quién escribió el total.
 * La usan la liga tardía, el reconciliador de lealtad y la regla de qué venta da sello (hz:797e1cc9:D3: una venta en $0 no sella).
 */
export async function baseDeLealtadDeLaVenta(
  db: Pick<Prisma.TransactionClient, 'payment'>,
  venta: {
    id: string
    venueId: string
    originSystem: string | null
    total: Prisma.Decimal | number
    tipAmount: Prisma.Decimal | number | null
  },
): Promise<number> {
  // En Decimal (Codex r3 #3): con números de JS, 69.60 − 11.60 = 57.99999999999999 y el piso de los puntos daba 57, no 58.
  if (!esPedidoDePlataforma(venta)) {
    const sinPropina = new Prisma.Decimal(venta.total).minus(venta.tipAmount ?? 0).toDecimalPlaces(2)
    return Prisma.Decimal.max(0, sinPropina).toNumber()
  }
  const cobrado = await db.payment.aggregate({
    where: {
      orderId: venta.id,
      venueId: venta.venueId,
      status: TransactionStatus.COMPLETED,
      OR: [{ type: null }, { type: { not: PaymentType.REFUND } }],
    },
    _sum: { amount: true },
  })
  return Math.max(0, Number(cobrado._sum.amount ?? 0))
}
