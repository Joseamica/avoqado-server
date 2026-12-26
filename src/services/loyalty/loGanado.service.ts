/**
 * Lo ganado se respeta (founder, 25-dic, «A», hz:39ee10e9:D2): si el negocio pierde la lealtad, la clienta usa los puntos y premios que
 * ya ganó hasta que se le acaben, y el dueño los puede apagar. Ganar, ajustar y configurar siguen pidiendo el plan.
 */
import { BadRequestError, ConflictError } from '@/errors/AppError'
import prisma from '@/utils/prismaClient'
import { venueHasFeatureAccess } from '@/services/access/basePlan.service'
import { updateLoyaltyConfig } from '@/services/dashboard/loyalty.dashboard.service'

/**
 * ¿Esta clienta ganó algo aquí alguna vez? Mira su historial y no sólo su saldo: repetir un canje cuya respuesta se perdió llega ya sin
 * puntos y tiene que contestar lo mismo, no «tu plan no lo incluye». Una ficha juntada cuenta por la que quedó.
 */
export async function tieneLealtadGanada(venueId: string, customerId: string): Promise<boolean> {
  const ganoAlgo = [{ loyaltyPoints: { gt: 0 } }, { loyaltyTransactions: { some: {} } }, { stampRewards: { some: {} } }]
  const fila = await prisma.customer.findFirst({
    where: { id: customerId, venueId, OR: [...ganoAlgo, { juntadaCon: { is: { venueId, OR: ganoAlgo } } }] },
    select: { id: true },
  })
  return fila !== null
}

type InterruptoresDePremios = { stampsEnabled: boolean; earnedRewardsOff: boolean }

/**
 * CAJA: ¿el dueño apagó los premios ya ganados al quedarse sin el plan? Un premio ya puesto en una venta no se rechaza. Con el plan no
 * cambia nada: ahí los premios ganados se siguen canjeando aunque la tarjeta de sellos esté apagada (`stampsEnabled`: no dar nuevos).
 */
export async function premiosApagadosSinPlan(venueId: string): Promise<boolean> {
  const config = await prisma.loyaltyConfig.findUnique({ where: { venueId }, select: { earnedRewardsOff: true } })
  return config?.earnedRewardsOff === true && !(await venueHasFeatureAccess(venueId, 'LOYALTY_PROGRAM'))
}

/**
 * TIENDA y «Mi cuenta»: ¿se ofrecen los premios de sellos? Con el plan manda la tarjeta de sellos, como siempre; sin él, sólo que el dueño
 * no los apagara. El plan se consulta únicamente si las dos respuestas difieren.
 */
export async function premiosParaLaTienda(venueId: string, config: InterruptoresDePremios | null): Promise<boolean> {
  if (!config) return false
  const sinPlan = !config.earnedRewardsOff
  if (config.stampsEnabled === sinPlan) return sinPlan
  return (await venueHasFeatureAccess(venueId, 'LOYALTY_PROGRAM')) ? config.stampsEnabled : sinPlan
}

export interface LoGanado {
  /** El plan ya trae la lealtad: mandan los ajustes del programa y los dos interruptores de aquí no dicen lo que hace la caja. */
  planIncludesLoyalty: boolean
  pointsActive: boolean
  stampsActive: boolean
  customersWithPoints: number
  pendingRewards: number
}

export type CambioDeLoGanado = { pointsActive?: boolean; stampsActive?: boolean }

/** Lo que las clientas todavía tienen por usar y si se les deja. No crea la configuración de un negocio que nunca tuvo lealtad. */
export async function leerLoGanado(venueId: string): Promise<LoGanado> {
  const [planIncludesLoyalty, config, customersWithPoints, pendingRewards] = await Promise.all([
    venueHasFeatureAccess(venueId, 'LOYALTY_PROGRAM'),
    prisma.loyaltyConfig.findUnique({ where: { venueId }, select: { active: true, earnedRewardsOff: true } }),
    prisma.customer.count({ where: { venueId, active: true, loyaltyPoints: { gt: 0 } } }),
    prisma.stampReward.count({
      where: { venueId, status: 'PENDING', customer: { active: true }, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
    }),
  ])
  return {
    planIncludesLoyalty,
    pointsActive: config?.active ?? false,
    stampsActive: config ? !config.earnedRewardsOff : false,
    customersWithPoints,
    pendingRewards,
  }
}

/**
 * ¿Se puede cambiar lo ganado aquí? Sólo sin el plan: con él mandan los ajustes del programa y esto no apagaría nada en la caja (una pestaña
 * abierta desde antes de contratar). Y cada interruptor, sólo si alguien tiene de ESO por usar: prender los puntos porque hay un premio
 * pendiente dejaría prendido un programa de puntos que el dueño tenía apagado, y daría puntos al volver el plan (auditoría r4 #1).
 */
export async function loGanadoPorCambiar(venueId: string, datos: CambioDeLoGanado): Promise<LoGanado> {
  const ganado = await leerLoGanado(venueId)
  if (ganado.planIncludesLoyalty) {
    throw new ConflictError('Tu plan ya incluye la lealtad: recarga la página y cámbialo en los ajustes del programa.')
  }
  if (datos.pointsActive !== undefined && ganado.customersWithPoints === 0) {
    throw new BadRequestError('Nadie tiene puntos por usar en este negocio.')
  }
  if (datos.stampsActive !== undefined && ganado.pendingRewards === 0) {
    throw new BadRequestError('Nadie tiene premios de sellos por usar en este negocio.')
  }
  return ganado
}

/** El dueño apaga o vuelve a prender lo ganado, con el mismo guardado y registro del programa. */
export async function cambiarLoGanado(venueId: string, datos: CambioDeLoGanado, staffId?: string): Promise<LoGanado> {
  await loGanadoPorCambiar(venueId, datos)
  await updateLoyaltyConfig(
    venueId,
    {
      ...(datos.pointsActive !== undefined ? { active: datos.pointsActive } : {}),
      ...(datos.stampsActive !== undefined ? { earnedRewardsOff: !datos.stampsActive } : {}),
    },
    staffId,
  )
  return leerLoGanado(venueId)
}
