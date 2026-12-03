import type { Prisma } from '@prisma/client'

/**
 * Pedir sin caja prendida: la ÚNICA definición de «guardado vivo» (sigue esperando «Ya llegó» y su vale no ha vencido). Los topes, la
 * lista de la caja y el seguimiento la leen de aquí, nunca con su propio `status`/`valeHasta`.
 */
export const guardadoVivoWhere = (venueId: string, now: Date): Prisma.OnlineOrderGuardadoWhereInput => ({
  venueId,
  status: 'GUARDADO',
  valeHasta: { gt: now },
})
