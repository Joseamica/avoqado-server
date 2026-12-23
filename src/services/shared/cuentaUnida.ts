import { OrderStatus, type PaymentStatus, type Prisma } from '@prisma/client'

/**
 * hz:e9a77248:D5 (3-dic-2026): una cuenta UNIDA a otra («Fusionar cuentas») NO es una cancelación. `mergeOrdersInTransaction` la deja
 * CANCELLED en $0 con `mergedIntoOrderId` (sus productos se cobran en la cuenta destino), y quien cuenta o lista cancelaciones para el
 * negocio (listado de pedidos del panel, su resumen y exportes, el MCP) la deja fuera con este filtro, siempre.
 *
 * Sólo la CANCELADA con marca: si una cuenta unida revive con dinero tardío (`estadoParaCobrar` reabre una cancelada de Avoqado),
 * deja de estar cancelada y vuelve a verse. Nunca se esconde una venta. Espejo SQL en `ordersSqlScope` (orderSummary.dashboard.service.ts).
 * Las rutas que leen las apps (POS, TPV) NO lo usan: siguen viendo la cuenta con su «Fusionada en …».
 */
export const FUERA_LA_CUENTA_UNIDA = {
  NOT: { status: OrderStatus.CANCELLED, mergedIntoOrderId: { not: null } },
} satisfies Prisma.OrderWhereInput

/** ponytail: tope de uniones seguidas (en la vida real son 1 o 2); más allá se trata como una cuenta que ya no está. */
const UNIONES_SEGUIDAS_MAX = 10

/**
 * Dónde se cobra hoy lo de una cuenta que se juntó: sigue `marca` (su `mergedIntoOrderId`) hasta la última, dentro del negocio. Manda la
 * MARCA, no el estado (Astra): si dinero tardío le cambia el estado a la que se juntó, sus productos siguen allá. null = no se juntó, o la
 * cuenta ya no está.
 */
export async function cuentaDondeQuedo(
  db: Pick<Prisma.TransactionClient, 'order'>,
  venueId: string,
  marca: string | null | undefined,
): Promise<{ id: string; orderNumber: string; status: OrderStatus; paymentStatus: PaymentStatus } | null> {
  for (let salto = 0; marca && salto < UNIONES_SEGUIDAS_MAX; salto++) {
    const fila = await db.order.findFirst({
      where: { id: marca, venueId },
      select: { id: true, orderNumber: true, status: true, paymentStatus: true, mergedIntoOrderId: true },
    })
    if (!fila) return null
    const { mergedIntoOrderId, ...cuenta } = fila
    if (!mergedIntoOrderId) return cuenta
    marca = mergedIntoOrderId
  }
  return null
}

/** Al leer una cuenta: con cuál se juntó, para que la app diga dónde seguir y no «abre una nueva» (hz:14c40593:D4). */
export async function juntadaCon(
  db: Pick<Prisma.TransactionClient, 'order'>,
  venueId: string,
  marca: string | null | undefined,
): Promise<{ orderId: string; orderNumber: string } | null> {
  const cuenta = await cuentaDondeQuedo(db, venueId, marca)
  return cuenta && { orderId: cuenta.id, orderNumber: cuenta.orderNumber }
}
