import type { OnlineOrderGuardadoStatus, Prisma } from '@prisma/client'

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

/** El espejo en memoria de `guardadoVivoWhere` (deben decir lo mismo): «Ya llegó» lo decide con la fila que leyó bajo su candado. */
export const guardadoVivo = (g: { status: OnlineOrderGuardadoStatus; valeHasta: Date }, now: Date): boolean =>
  g.status === 'GUARDADO' && g.valeHasta.getTime() > now.getTime()
