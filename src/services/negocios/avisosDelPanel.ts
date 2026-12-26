/** «Necesita tu atención»: los avisos del panel de varios negocios. */
import type { RangoDeZona } from '@/services/negocios/periodoDelPanel'
import type { SucursalDelPanel } from '@/services/negocios/sucursalesDelDueno'

export type PanelAlert =
  | { type: 'NO_SALES'; venueId: string; since: string; expected: number }
  | { type: 'MANY_NO_SALES'; count: number; of: number }
  | { type: 'TERMINAL_OFFLINE'; venueId: string; terminalName: string; since: string }

export interface PanelAlerts {
  items: PanelAlert[]
  total: number
}

/** Sólo se llama con «hoy». Todavía no se calculan: `null` es lo mismo que «no se pudo leer», nunca «todo en orden». */
export async function avisosDelPanel(
  _sucursales: SucursalDelPanel[],
  _rangos: Map<string, RangoDeZona>,
  _T: Date,
): Promise<PanelAlerts | null> {
  return null
}
