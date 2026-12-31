import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'

/** Una compra de paquete con un saldo de ese servicio (normal o Ilimitado) y su canje para la reserva. */
export async function pagarConPaquete(
  de: { venueId: string; customerId: string; creditPackId: string; productId: string },
  reservationId: string,
  opts: { unlimited?: boolean; creditos?: number; compraReembolsada?: boolean } = {},
) {
  const { productId, ...compra } = de
  const purchase = await prisma.creditPackPurchase.create({
    data: { ...compra, amountPaid: new Prisma.Decimal(1000), status: opts.compraReembolsada ? 'REFUNDED' : 'ACTIVE' },
  })
  const balance = await prisma.creditItemBalance.create({
    data: {
      creditPackPurchaseId: purchase.id,
      productId,
      originalQuantity: opts.unlimited ? 99999 : 5,
      remainingQuantity: opts.unlimited ? 99998 : 4,
      unlimited: opts.unlimited === true,
    },
  })
  await prisma.creditTransaction.create({
    data: {
      venueId: de.venueId,
      customerId: de.customerId,
      creditPackPurchaseId: purchase.id,
      creditItemBalanceId: balance.id,
      type: 'REDEEM',
      quantity: -(opts.creditos ?? 1),
      reservationId,
    },
  })
  return { purchase, balance }
}
