import type { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { AL_LLEGAR_SENAL_VENTANA_MS } from '../constants'

/** Pedir sin caja prendida (§3.9): un aparato que todavía cobra folios con la app vieja (sólo para el aviso; nunca bloquea). */
export type CajaVieja = {
  deviceKey: string
  terminalId: string | null
  nombre: string | null
  app: 'TPV_PAX' | 'TPV_NEXGO' | 'POS' | 'DESCONOCIDA'
  version: string | null
  camino: 'AVISO_TPV' | 'TMS' | 'ACTUALIZADOR_POS' | 'ABRIR_APP_NUEVA'
}

/** ponytail: mira las 100 parejas aparato-persona capaces más recientes; una sucursal real tiene unas cuantas. */
const TOPE_DE_PAREJAS = 100

/**
 * §3.9 «Caja capaz»: alguna pareja aparato-persona con `ultimaCapazAt` en 7 días, posterior a su `ultimaSinPermisoAt` y posterior a la
 * última señal vieja de ESE aparato (de cualquier persona). `viejas` llega vacía hasta la tarea 6 (el aviso F11).
 */
export async function estadoDeCajas(
  venueId: string,
  now: Date,
  db: Prisma.TransactionClient = prisma,
): Promise<{ hayCapaz: boolean; viejas: CajaVieja[] }> {
  const capaces = await db.onlineOrderingCajaSignal.findMany({
    where: { venueId, ultimaCapazAt: { gte: new Date(now.getTime() - AL_LLEGAR_SENAL_VENTANA_MS) } },
    select: { deviceKey: true, ultimaCapazAt: true, ultimaSinPermisoAt: true },
    orderBy: [{ ultimaCapazAt: 'desc' }, { id: 'asc' }],
    take: TOPE_DE_PAREJAS,
  })
  const conPermiso = capaces.filter(c => c.ultimaCapazAt && (!c.ultimaSinPermisoAt || c.ultimaCapazAt > c.ultimaSinPermisoAt))
  if (conPermiso.length === 0) return { hayCapaz: false, viejas: [] }
  const viejas = await db.onlineOrderingCajaSignal.groupBy({
    by: ['deviceKey'],
    where: { venueId, deviceKey: { in: [...new Set(conPermiso.map(c => c.deviceKey))] }, ultimaViejaAt: { not: null } },
    _max: { ultimaViejaAt: true },
  })
  const viejaDe = new Map(viejas.map(v => [v.deviceKey, v._max.ultimaViejaAt]))
  const hayCapaz = conPermiso.some(c => {
    const vieja = viejaDe.get(c.deviceKey)
    return !vieja || c.ultimaCapazAt! > vieja
  })
  return { hayCapaz, viejas: [] }
}
