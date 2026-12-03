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

/** El espejo en memoria de `guardadoVivoWhere` (deben decir lo mismo): «Ya llegó» lo decide con la fila que leyó bajo su candado. */
export const guardadoVivo = (g: { status: OnlineOrderGuardadoStatus; valeHasta: Date }, now: Date): boolean =>
  g.status === 'GUARDADO' && g.valeHasta.getTime() > now.getTime()
