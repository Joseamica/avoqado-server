/**
 * Lo ganado se respeta (founder, 25-dic, «A», hz:39ee10e9:D2): si el negocio pierde la lealtad, la clienta usa los puntos y premios que
 * ya ganó hasta que se le acaben, y el dueño los puede apagar. Ganar, ajustar y configurar siguen pidiendo el plan.
 */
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

/**
 * Sin el plan, el interruptor de los sellos es el «apagar» del dueño: la caja deja de OFRECER los premios. Un premio ya puesto en una
 * venta no se rechaza. Con el plan no cambia nada: ahí los premios ganados se siguen canjeando con los sellos apagados.
 */
export async function premiosApagadosSinPlan(venueId: string): Promise<boolean> {
  const config = await prisma.loyaltyConfig.findUnique({ where: { venueId }, select: { stampsEnabled: true } })
  if (config?.stampsEnabled !== false) return false
  return !(await venueHasFeatureAccess(venueId, 'LOYALTY_PROGRAM'))
}

export interface LoGanado {
  pointsActive: boolean
  stampsActive: boolean
  customersWithPoints: number
  pendingRewards: number
}

/** Lo que las clientas todavía tienen por usar y si se les deja. No crea la configuración de un negocio que nunca tuvo lealtad. */
export async function leerLoGanado(venueId: string): Promise<LoGanado> {
  const [config, customersWithPoints, pendingRewards] = await Promise.all([
    prisma.loyaltyConfig.findUnique({ where: { venueId }, select: { active: true, stampsEnabled: true } }),
    prisma.customer.count({ where: { venueId, active: true, loyaltyPoints: { gt: 0 } } }),
    prisma.stampReward.count({
      where: { venueId, status: 'PENDING', customer: { active: true }, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
    }),
  ])
  return { pointsActive: config?.active ?? false, stampsActive: config?.stampsEnabled ?? false, customersWithPoints, pendingRewards }
}

/** El dueño apaga o vuelve a prender lo ganado: los mismos interruptores del programa, con su validación y su registro. */
export async function cambiarLoGanado(
  venueId: string,
  datos: { pointsActive?: boolean; stampsActive?: boolean },
  staffId?: string,
): Promise<LoGanado> {
  await updateLoyaltyConfig(
    venueId,
    {
      ...(datos.pointsActive !== undefined ? { active: datos.pointsActive } : {}),
      ...(datos.stampsActive !== undefined ? { stampsEnabled: datos.stampsActive } : {}),
    },
    staffId,
  )
  return leerLoGanado(venueId)
}
