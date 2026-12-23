import { OnlineOrderChargeStatus, OnlineOrderStatus, type OnlineOrderGuardadoStatus, type Prisma } from '@prisma/client'

/**
 * Pedir sin caja prendida: la ÚNICA definición de «guardado vivo» (sigue esperando «Ya llegó» y su vale no ha vencido). Los topes, la
 * lista de la caja y el seguimiento la leen de aquí, nunca con su propio `status`/`valeHasta`.
 */
export const guardadoVivoWhere = (venueId: string, now: Date): Prisma.OnlineOrderGuardadoWhereInput => ({
  venueId,
  status: 'GUARDADO',
  valeHasta: { gt: now },
})

/**
 * Shake al salir (hz:a5bfc2b4:D1): los guardados vivos que cuentan en los topes de «Se prepara al llegar» (por clienta, su ficha o su
 * teléfono probado, y por negocio), junto con lo pagado con tarjeta (`tope.ts`). Los pedidos para la salida de una clase no entran: su
 * tope es el de la barra (`piezasEnLaVentana`).
 */
export const guardadoNormalVivoWhere = (venueId: string, now: Date): Prisma.OnlineOrderGuardadoWhereInput => ({
  ...guardadoVivoWhere(venueId, now),
  salidaDeReservaId: null,
})

/**
 * hz:be9ff982:D1: el pedido pagado con tarjeta que espera su llegada y no ha vencido, con cualquier cargo salvo liberado o fallido. La
 * única definición: la leen el tope y la lista de la caja. El de la salida de una clase no es de aquí: ya está en «Por entregar».
 */
export const pagadoVivoWhere = (venueId: string, now: Date) =>
  ({
    venueId,
    status: OnlineOrderStatus.AWAITING_ARRIVAL,
    salidaDeReservaId: null,
    pickupDeadlineAt: { gt: now },
    charge: { status: { notIn: [OnlineOrderChargeStatus.RELEASED, OnlineOrderChargeStatus.CAPTURE_FAILED] } },
  }) satisfies Prisma.OnlineOrderWhereInput

/** El espejo en memoria de `guardadoVivoWhere` (deben decir lo mismo): «Ya llegó» lo decide con la fila que leyó bajo su candado. */
export const guardadoVivo = (g: { status: OnlineOrderGuardadoStatus; valeHasta: Date }, now: Date): boolean =>
  g.status === 'GUARDADO' && g.valeHasta.getTime() > now.getTime()
