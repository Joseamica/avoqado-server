/**
 * «Para revisar» (hz:fefe1a4f:D11): junta lo que avisan las ventas, la caja y las existencias. Son dos pasos para que el correo lea una
 * vez y lo reparta entre varios dueños: `leerPorRevisar` no sabe de personas; `juntarPorRevisar` arma lo de una, sin tocar lo leído.
 */
import logger from '@/config/logger'
import { NON_OPERATIONAL_VENUE_STATUSES } from '@/lib/venueStatus.constants'
import { venuesWithFeatureAccess } from '@/services/access/basePlan.service'
import type { PermisoDeAviso } from '@/services/negocios/avisosDelPanel'
import { avisosDeCaja, type AvisoDeCaja } from '@/services/negocios/porRevisar/caja'
import { avisosDeExistencias, type AvisoDeExistencias } from '@/services/negocios/porRevisar/existencias'
import { avisosDeVentas, type AvisoDeVentas } from '@/services/negocios/porRevisar/ventas'
import type { SucursalDelPanel } from '@/services/negocios/sucursalesDelDueno'
import { finDelDiaDeNegocio, hoyDeNegocio, inicioDelDiaDeNegocio } from '@/utils/diaDeNegocio'
import { addCivilDays } from '@/utils/venueDateKeys'

const TOPE_DE_AVISOS = 100

const PERMISOS = { sales: 'reports:read', cash: 'cash-drawer:view-expected', stock: 'inventory:read' } as const
type Grupo = keyof typeof PERMISOS

type AvisoLeido = AvisoDeVentas | AvisoDeCaja | AvisoDeExistencias
/** `activity`: si esa persona puede abrir Actividad en esa sucursal. */
export type AvisoPorRevisar = (AvisoDeVentas & { activity: boolean }) | AvisoDeCaja | AvisoDeExistencias

export interface PorRevisar {
  /** Los 100 más importantes; `total` es el de verdad. */
  items: AvisoPorRevisar[]
  total: number
  /** Lo que no se pudo leer en alguna de sus sucursales: no es «no hubo nada». */
  unread: Grupo[]
  /** Los ids de sus sucursales cuyo plan no trae ese grupo. */
  withoutPlan: { sales: string[]; cash: string[] }
}

/** Lo de varias sucursales, completo. `sinLeer` y `sinPlan` dicen de cuáles (sus ids). */
export interface LoLeido {
  avisos: AvisoLeido[]
  sinLeer: Record<Grupo, string[]>
  sinPlan: Record<'sales' | 'cash', string[]>
}

/** Su grupo y su lugar en la lista. Lo agotado va junto, sea producto o insumo. */
const TIPOS: Record<AvisoLeido['type'], { grupo: Grupo; lugar: number }> = {
  CASH_SHORT_AGAIN: { grupo: 'cash', lugar: 1 },
  VOIDS: { grupo: 'sales', lugar: 2 },
  REFUNDS: { grupo: 'sales', lugar: 3 },
  CASH_SHORT_BY_FLOAT: { grupo: 'cash', lugar: 4 },
  CASH_DIFFERENCE: { grupo: 'cash', lugar: 5 },
  CASH_NOT_COUNTED: { grupo: 'cash', lugar: 6 },
  PRODUCTS_OUT: { grupo: 'stock', lugar: 7 },
  SUPPLIES_OUT: { grupo: 'stock', lugar: 7 },
}

/** El importe o, si no lleva, la cantidad. */
const tamano = (a: AvisoPorRevisar) => Math.abs(('amount' in a ? a.amount : 'count' in a ? a.count : 0) ?? 0)

function anotarFalla(que: string, error: unknown) {
  logger.error(`[PorRevisar] No se pudo leer: ${que}`, { error: error instanceof Error ? error.message : String(error) })
}

/** Nunca truena: lo que falla queda en `sinLeer`, y lo demás sale. Las suspendidas y cerradas no se miran. */
export async function leerPorRevisar(sucursales: SucursalDelPanel[], T: Date): Promise<LoLeido> {
  const operan = sucursales.filter(s => !NON_OPERATIONAL_VENUE_STATUSES.includes(s.status))
  const ids = operan.map(s => s.id)
  const leido: LoLeido = { avisos: [], sinLeer: { sales: [], cash: [], stock: [] }, sinPlan: { sales: [], cash: [] } }
  const leer = async (grupo: Grupo, venueIds: string[], lector: () => Promise<AvisoLeido[]>) => {
    try {
      leido.avisos.push(...(await lector()))
    } catch (error) {
      anotarFalla(grupo, error)
      leido.sinLeer[grupo].push(...venueIds)
    }
  }

  try {
    const [conReportes, conCaja, conInsumos] = await Promise.all(
      ['ADVANCED_REPORTS', 'CASH_RECONCILIATION', 'INVENTORY_TRACKING'].map(codigo => venuesWithFeatureAccess(ids, codigo)),
    )
    leido.sinPlan = { sales: ids.filter(id => !conReportes.has(id)), cash: ids.filter(id => !conCaja.has(id)) }

    const [productosDe, insumosDe] = [conReportes, conInsumos].map(con => ids.filter(id => con.has(id)))
    await leer('stock', [...new Set([...productosDe, ...insumosDe])], () => avisosDeExistencias(productosDe, insumosDe))

    // Zona por zona: el «ayer» de cada una es otro.
    for (const zona of new Set(operan.map(s => s.timezone))) {
      const deLaZona = (con: Set<string>) => operan.filter(s => s.timezone === zona && con.has(s.id)).map(s => s.id)
      const dia = addCivilDays(hoyDeNegocio(zona, T), -1)
      const ayer = { dia, zona, desde: inicioDelDiaDeNegocio(dia, zona), hasta: finDelDiaDeNegocio(dia, zona) }
      const [deVentas, deCaja] = [deLaZona(conReportes), deLaZona(conCaja)]
      await Promise.all([
        leer('sales', deVentas, () => avisosDeVentas(deVentas, ayer)),
        leer('cash', deCaja, () => avisosDeCaja(deCaja, ayer, T)),
      ])
    }
    return leido
  } catch (error) {
    anotarFalla('el plan', error)
    return { avisos: [], sinLeer: { sales: ids, cash: ids, stock: ids }, sinPlan: { sales: [], cash: [] } }
  }
}

/** Lo que ve una persona de SUS sucursales. `puede` es `guard.tienePermiso`; sin él, es el dueño y ve todo. */
export function juntarPorRevisar(
  { avisos, sinLeer, sinPlan }: LoLeido,
  sucursales: SucursalDelPanel[],
  puede: (permiso: PermisoDeAviso | 'activity:read', venueId: string) => boolean = () => true,
): PorRevisar {
  const suyas = new Set(sucursales.map(s => s.id))
  const ve = (grupo: Grupo) => (venueId: string) => suyas.has(venueId) && puede(PERMISOS[grupo], venueId)
  const items = avisos
    .filter(a => ve(TIPOS[a.type].grupo)(a.venueId))
    .map((a): AvisoPorRevisar => {
      if (!('staffId' in a)) return a
      const activity = puede('activity:read', a.venueId)
      // Cuánto canceló cada quien sólo sale en Actividad; quién reembolsó ya sale en los reportes.
      return { ...a, ...(a.type === 'VOIDS' && !activity && { staffId: null, staffName: null }), activity }
    })
    .sort((a, b) => TIPOS[a.type].lugar - TIPOS[b.type].lugar || tamano(b) - tamano(a))
  return {
    items: items.slice(0, TOPE_DE_AVISOS),
    total: items.length,
    unread: (Object.keys(PERMISOS) as Grupo[]).filter(grupo => sinLeer[grupo].some(ve(grupo))),
    withoutPlan: { sales: sinPlan.sales.filter(ve('sales')), cash: sinPlan.cash.filter(ve('cash')) },
  }
}

export async function porRevisar(
  sucursales: SucursalDelPanel[],
  T: Date,
  puede?: (permiso: string, venueId: string) => boolean,
): Promise<PorRevisar> {
  return juntarPorRevisar(await leerPorRevisar(sucursales, T), sucursales, puede)
}
