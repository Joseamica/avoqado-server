import { OrderStatus, type Prisma } from '@prisma/client'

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
