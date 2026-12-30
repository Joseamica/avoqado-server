import { Prisma, type OrderSource, type OrderType } from '@prisma/client'
import prisma from '../../utils/prismaClient'

/** La llave de Cobrar: `UUID.randomUUID()` de la TPV (`CheckoutViewModel`, desde 2.8.2). Sin llave NO es de Cobrar (Codex r4 #1). */
export const LLAVE_DE_COBRAR = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
const CON_LLAVE_DE_COBRAR = new RegExp(LLAVE_DE_COBRAR, 'i')

/**
 * hz:0dc01bdd:D2 · Qué es una venta de «Cobrar» de la TERMINAL. UNA sola regla para quien la limpia, la borra vacía o la retira, en sus
 * dos formas: `esVentaDeCobrar` (una fila ya leída) y `SQL_ES_VENTA_DE_COBRAR` (SQL crudo, alias `o` sobre "Order"). Si cambias una,
 * cambia la otra. Lo que cada lector exige de más (sin pagos, sin cliente, 24 h…) es suyo.
 *
 *  - TAKEOUT: así la guardan las TPV viejas, aunque su pantalla dice «En el local». Seguirán mandándolo mientras no se actualicen.
 *  - Cualquier otro tipo, con las dos señas que sólo manda «Cobrar»: «se cobra ahora» (`payLater = false`) y su llave UUID. La TPV
 *    nueva guarda DINE_IN; DELIVERY y PICKUP llegarán con su selector (hz:0dc01bdd:D3). 🔴 «TPV + DINE_IN + sin mesa» NO basta:
 *    también es así una cuenta de MESA que se zafó de su mesa (al abrirla otra vez, `table.tpv.service.ts` deja la vieja sin
 *    `tableId`), una venta con serie o la parte de una cuenta separada.
 */
export const SQL_ES_VENTA_DE_COBRAR = Prisma.sql`(o.source = 'TPV' AND o."tableId" IS NULL AND (o.type = 'TAKEOUT'
    OR (o."payLater" = false AND o."externalId" ~* ${LLAVE_DE_COBRAR})))`

export const esVentaDeCobrar = (o: {
  source: OrderSource
  type: OrderType
  tableId: string | null
  payLater: boolean | null
  externalId: string | null
}): boolean =>
  o.source === 'TPV' && !o.tableId && (o.type === 'TAKEOUT' || (o.payLater === false && CON_LLAVE_DE_COBRAR.test(o.externalId ?? '')))

/**
 * hz:0dc01bdd:D3: la terminal perdió la respuesta, la cajera cambió «Recoger» por «Entrega» y volvió a cobrar (con red, o sin ella y sube
 * después). Es la misma venta (misma llave): gana lo último que eligió, sólo si nadie la ha cobrado; también si la limpieza de 24 h ya la
 * anuló, porque su efectivo la reabre. Si ya no se puede, se queda como estaba: nunca nace otra.
 */
export async function corregirElTipoDeCobrar(venueId: string, orderId: string, type: OrderType): Promise<void> {
  await prisma.order.updateMany({
    where: {
      id: orderId,
      venueId,
      source: 'TPV',
      tableId: null,
      type: { not: type },
      status: { in: ['PENDING', 'CANCELLED'] },
      paymentStatus: 'PENDING',
      payments: { none: {} },
      paymentAllocations: { none: {} },
    },
    data: { type },
  })
}

/**
 * D36 y hz:ec8ddb18:D3: la venta que «Cobrar» creó y cuya respuesta se perdió vuelve con su misma llave como «Pagar después»: queda como
 * fiado, sólo si sigue abierta y sin ningún cobro (ni pago ni asignación). Una sola sentencia condicional: nada se cruza con un cobro o
 * una anulación. La usan las tres puertas por las que vuelve: `/tpv/…/with-items`, `/mobile/…/orders` y cerrar su llave.
 */
export async function dejarComoPagarDespues(
  db: Pick<Prisma.TransactionClient, 'order'>,
  venueId: string,
  orderId: string,
): Promise<boolean> {
  const { count } = await db.order.updateMany({
    where: {
      id: orderId,
      venueId,
      payLater: false,
      status: 'PENDING',
      paymentStatus: 'PENDING',
      payments: { none: {} },
      paymentAllocations: { none: {} },
    },
    data: { payLater: true },
  })
  return count > 0
}
