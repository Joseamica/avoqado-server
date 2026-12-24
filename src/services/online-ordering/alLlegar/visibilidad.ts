import { OnlineOrderStatus, Prisma, type OnlineOrder } from '@prisma/client'
import type { ColumnaDeOrden } from '@/services/giftCards/giftCardMarks'

/**
 * hz:be9ff982:D1 — la regla central. Un pedido pagado con tarjeta que se prepara AL LLEGAR es venta desde el pago (lectores FINANCIEROS) y
 * no existe para quien prepara, reimprime o cuenta existencias hasta «Ya llegó» (OPERATIVOS e INVENTARIO). Se decide sólo aquí; quién lee
 * cuentas y de qué clase es lo vigila `tests/unit/architecture/lectoresDeOrder.test.ts`.
 *
 * El de salida (hz:a5bfc2b4:D1) usa el mismo estado mientras espera la hora de su clase, pero ya se cobró en caja: no se esconde, sólo se
 * retiene su comanda. Por eso cada regla mira `salidaDeReservaId`. La excepción es el autor de comandas (`kitchenTicketAuthoring`), que no
 * arma NINGÚN `AWAITING_ARRIVAL`.
 *
 * Los `where` traen la llave `NOT`: con otro `NOT` al lado, van dentro de `AND`.
 */
export type { ColumnaDeOrden }

type Espera = Pick<OnlineOrder, 'status' | 'salidaDeReservaId'>
type Llegada = Pick<OnlineOrder, 'pickupDeadlineAt' | 'arrivedAt' | 'salidaDeReservaId'>

/** ¿Todavía se espera a que llegue? Con cualquier estado del cargo: también mientras el banco confirma. */
export const esperaLlegada = (oo: Espera | null | undefined): boolean =>
  !!oo && oo.status === OnlineOrderStatus.AWAITING_ARRIVAL && !oo.salidaDeReservaId

export const NO_ESPERA_LLEGADA = {
  NOT: { onlineOrder: { is: { status: OnlineOrderStatus.AWAITING_ARRIVAL, salidaDeReservaId: null } } },
} satisfies Prisma.OrderWhereInput

/** `esperaLlegada` sobre una fila de `OnlineOrder` que la consulta ya tiene a la mano. */
export const sqlFilaEsperaLlegada = (oo: 'oo' | 'al_oo') => `(${oo}.status = 'AWAITING_ARRIVAL' AND ${oo}."salidaDeReservaId" IS NULL)`

/** `columna` sale de la lista cerrada `ColumnaDeOrden`: nunca texto de fuera. */
export const sqlNoEsperaLlegada = (columna: ColumnaDeOrden): Prisma.Sql =>
  Prisma.raw(`NOT EXISTS (SELECT 1 FROM "OnlineOrder" al_oo WHERE al_oo."orderId" = ${columna} AND ${sqlFilaEsperaLlegada('al_oo')})`)

/**
 * ¿Su mercancía ya debió salir del inventario? No mientras espera, ni en la devuelta que nunca llegó. Ésta se cierra SIEMPRE desde su reserva
 * (`refundRequestedAt`); la de «Ya se entregó» que se devuelve después no la tiene (ya estaba entregada), y sí debe su vale.
 */
export const sqlDebeSuVale = (columna: ColumnaDeOrden): Prisma.Sql =>
  Prisma.raw(
    `NOT EXISTS (SELECT 1 FROM "OnlineOrder" al_oo WHERE al_oo."orderId" = ${columna} AND (${sqlFilaEsperaLlegada('al_oo')} OR (al_oo."pickupDeadlineAt" IS NOT NULL AND al_oo."arrivedAt" IS NULL AND al_oo."salidaDeReservaId" IS NULL AND al_oo."refundRequestedAt" IS NOT NULL AND al_oo."refundedAt" IS NOT NULL)))`,
  )

/**
 * ¿Se le ESCONDE la cuenta a una caja vieja? Nunca llegó: también la devuelta y la de «Ya se entregó». Sólo en «Pedidos», donde se reimprime
 * la comanda; nunca en Ventas ni en «Pagos», que suman sus renglones y dirían de menos.
 */
export const retenidaHastaLlegada = (oo: Llegada | null | undefined): boolean =>
  !!oo && !!oo.pickupDeadlineAt && !oo.arrivedAt && !oo.salidaDeReservaId

export const NO_RETENIDA_HASTA_LLEGADA = {
  NOT: { onlineOrder: { is: { pickupDeadlineAt: { not: null }, arrivedAt: null, salidaDeReservaId: null } } },
} satisfies Prisma.OrderWhereInput

/**
 * ¿Se retiene su comanda? Llena el campo `retenidaHastaLlegada` de las respuestas; aquí sí entra el de salida que espera. No es la única:
 * `retenidaHastaSuHora` (`salida/enEspera.ts`) también lo pone en la de salida `PENDING_ACCEPTANCE` ya pagada.
 */
export const comandaRetenida = (oo: (Espera & Llegada) | null | undefined): boolean =>
  retenidaHastaLlegada(oo) || (!!oo?.salidaDeReservaId && oo.status === OnlineOrderStatus.AWAITING_ARRIVAL)

/** Cuándo llegó quien pagó «al llegar»: la hora en que sale su mercancía. NULL en toda otra venta y en «Ya se entregó» sin llegada. */
export const sqlLlegadaDeLaVenta = (columna: ColumnaDeOrden): Prisma.Sql =>
  Prisma.raw(
    `(SELECT al_oo."arrivedAt" FROM "OnlineOrder" al_oo WHERE al_oo."orderId" = ${columna} AND al_oo."pickupDeadlineAt" IS NOT NULL AND al_oo."salidaDeReservaId" IS NULL)`,
  )
