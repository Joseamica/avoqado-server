/** Lo que más se vende en los negocios del panel. */
import type { RangoDeZona } from '@/services/negocios/periodoDelPanel'
import type { SucursalDelPanel } from '@/services/negocios/sucursalesDelDueno'

export interface TopProduct {
  organizationId: string
  name: string
  /** En cuántas sucursales se vendió. */
  venues: number
  quantity: number
  revenue: number
  currency: string
}

/** Todavía no se calcula: `null` es lo mismo que «no se pudo leer», nunca una lista vacía. */
export async function topProductos(_sucursales: SucursalDelPanel[], _rangos: Map<string, RangoDeZona>): Promise<TopProduct[] | null> {
  return null
}
