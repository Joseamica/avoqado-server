import { OrderStatus, type PaymentStatus, type Prisma } from '@prisma/client'
import { writeLegacyActivityAuditTx } from '../activityAudit.service'
import { dondeEstanJuntos } from '../mobile/separarCuenta/separarEnLaCola'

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

const DONDE_QUEDO = { id: true, orderNumber: true, status: true, paymentStatus: true } satisfies Prisma.OrderSelect

/** ponytail: tope de uniones seguidas (en la vida real son 1 o 2); más allá se trata como una cuenta que ya no está. */
const UNIONES_SEGUIDAS_MAX = 10

/**
 * Dónde se cobra hoy lo de una cuenta que se juntó: sigue `marca` (su `mergedIntoOrderId`) hasta la última, dentro del negocio. Manda la
 * MARCA, no el estado (Astra): si dinero tardío le cambia el estado a la que se juntó, sus productos siguen allá. null = no se juntó, o la
 * cuenta ya no está. `hasta`: se detiene en ésa si está en el camino.
 */
export async function cuentaDondeQuedo(
  db: Pick<Prisma.TransactionClient, 'order'>,
  venueId: string,
  marca: string | null | undefined,
  hasta?: string | null,
): Promise<{ id: string; orderNumber: string; status: OrderStatus; paymentStatus: PaymentStatus } | null> {
  for (let salto = 0; marca && salto < UNIONES_SEGUIDAS_MAX; salto++) {
    const fila = await db.order.findFirst({
      where: { id: marca, venueId },
      select: { ...DONDE_QUEDO, mergedIntoOrderId: true },
    })
    if (!fila) return null
    const { mergedIntoOrderId, ...cuenta } = fila
    if (!mergedIntoOrderId || cuenta.id === hasta) return cuenta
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

/**
 * S7 (hz:14c40593:D4): lo que ya pasó (dinero cobrado o una ronda servida) en una cuenta que se juntó mientras viajaba va a donde
 * quedaron sus productos. Si su llave ya tiene pago, manda la cuenta de ese pago: un reenvío nunca crea otro. null = no se juntó, o su
 * pago ya está en ella. `soloSiYaCobro`: todavía no se sabe si es dinero ya cobrado; sólo se sigue una llave que ya tiene su pago.
 * Si nació de una separación y lo que queda de lo que se llevó está hoy en UNA cuenta viva (la deshicieron y volvieron a separar), es
 * ésa; si no, la que dice la marca.
 */
export async function cuentaDeLoQueYaPaso(
  db: Pick<Prisma.TransactionClient, 'order' | 'payment' | 'separacionDeCuenta' | 'orderItem'>,
  venueId: string,
  cuenta: { id: string; mergedIntoOrderId: string | null },
  llave: string | null | undefined,
  soloSiYaCobro = false,
) {
  if (!cuenta.mergedIntoOrderId) return null
  const pago = llave
    ? await db.payment.findUnique({ where: { venueId_idempotencyKey: { venueId, idempotencyKey: llave } }, select: { orderId: true } })
    : null
  if (soloSiYaCobro && !pago) return null
  if (pago?.orderId === cuenta.id) return null
  const suya = await db.separacionDeCuenta.findUnique({ where: { newOrderId: cuenta.id, venueId }, select: { movidos: true } })
  const juntos = suya && (await dondeEstanJuntos(db, venueId, suya.movidos, cuenta.id, true))
  if (juntos && juntos !== cuenta.id && (!pago || pago.orderId === juntos)) {
    const alla = await db.order.findFirst({
      where: { id: juntos, venueId, mergedIntoOrderId: null, status: { notIn: ['CANCELLED', 'DELETED'] } },
      select: DONDE_QUEDO,
    })
    if (alla) return alla
  }
  return cuentaDondeQuedo(db, venueId, cuenta.mergedIntoOrderId, pago?.orderId)
}

/** S7: la cuenta se juntó entre la lectura y el candado. Quien cobra la vuelve a resolver; nunca llega al usuario. */
export class SeJuntoLaCuenta extends Error {}

/** S7: el rastro del cobro que siguió a sus productos, en su misma transacción (un reenvío no cobra: no lo repite). */
export function anotarCobroEnCuentaJuntada(
  tx: Prisma.TransactionClient,
  cobro: { venueId: string; staffId?: string | null; cuentaPedida: string; orderId: string; paymentId: string; importe: number },
) {
  const { venueId, staffId, orderId, ...data } = cobro
  return writeLegacyActivityAuditTx(tx, {
    staffId,
    venueId,
    action: 'COBRO_EN_CUENTA_JUNTADA',
    entity: 'Order',
    entityId: orderId,
    data,
  })
}
