import prisma from '../../utils/prismaClient'
import logger from '../../config/logger'

/**
 * «Área» de una categoría, sólo para reportes (hz:5fad4f26:D1, founder 1-dic-2026).
 *
 * Una etiqueta opcional en `MenuCategory.reportArea` que junta varias categorías en un total («Panadería» = tres categorías),
 * como la «Sales category» de Toast y la «categoría de informes» de Square. No es la categoría padre (`parentId`), no cambia el
 * menú, el POS ni los cobros: sólo la lee el reporte «Ventas por categoría» y el MCP.
 *
 * No hay catálogo de áreas: las áreas de un negocio son las que traen sus categorías. Para que no convivan «Panaderia» y
 * «Panadería», dos nombres son la MISMA área si coinciden sin mayúsculas, sin acentos y sin espacios de sobra; al guardar se
 * reusa la que ya existe, tal como está escrita.
 */

/** Tope del nombre de un área. El esquema de la API rechaza más; aquí se usa para acotar lo que llega por otros caminos. */
export const AREA_MAX = 40

/** A lo más cuántas categorías con área se leen de un negocio (ninguno se acerca; si alguno lo pasa, queda en el log). */
export const TOPE_CATEGORIAS_CON_AREA = 2000

/** Los signos que NFD separa de su letra (acentos, diéresis, la tilde de la ñ): U+0300 a U+036F. */
const SIGNOS_COMBINADOS = /[̀-ͯ]/g

/** Con qué se compara un nombre: sin mayúsculas, sin acentos y con un solo espacio entre palabras. */
export function claveDeNombre(nombre: string): string {
  return nombre.normalize('NFD').replace(SIGNOS_COMBINADOS, '').toLowerCase().replace(/\s+/g, ' ').trim()
}

/** El área tal como se guarda: sin espacios de sobra. Vacía, `null` o sin mandar = sin área. */
export function limpiarArea(valor: string | null | undefined): string | null {
  if (typeof valor !== 'string') return null
  const limpia = valor.replace(/\s+/g, ' ').trim()
  return limpia === '' ? null : limpia
}

/**
 * El área que se guarda cuando el dueño pide `pedida`: si el negocio ya tiene una equivalente, ESA (como está escrita);
 * si no, la pedida ya limpia. `null` = sin área.
 */
export function areaCanonica(pedida: string | null | undefined, existentes: readonly string[]): string | null {
  const limpia = limpiarArea(pedida)
  if (limpia === null) return null
  const clave = claveDeNombre(limpia)
  return existentes.find(e => claveDeNombre(e) === clave) ?? limpia
}

export interface CategoriaConArea {
  name: string
  reportArea: string | null
  deletedAt?: Date | null
}

/**
 * Nombre de categoría (por su clave) → su área. El reporte agrupa por el nombre con el que se VENDIÓ, así que el área se liga
 * por nombre. Si dos categorías comparten nombre (una eliminada y la que la reemplazó), manda la que el dueño ve.
 */
export function areasPorNombreDeCategoria(categorias: readonly CategoriaConArea[]): Map<string, string> {
  const porNombre = new Map<string, { area: string; eliminada: boolean }>()
  for (const c of categorias) {
    const area = limpiarArea(c.reportArea)
    if (area === null) continue
    const clave = claveDeNombre(c.name)
    const eliminada = c.deletedAt != null
    const previa = porNombre.get(clave)
    if (!previa || (previa.eliminada && !eliminada)) porNombre.set(clave, { area, eliminada })
  }
  return new Map([...porNombre].map(([clave, v]) => [clave, v.area]))
}

/** El área de un renglón del reporte, por el nombre de su categoría. `null` = sin área. */
export function areaDeLaCategoria(areas: ReadonlyMap<string, string>, nombreDeCategoria: string | null | undefined): string | null {
  if (!nombreDeCategoria) return null
  return areas.get(claveDeNombre(nombreDeCategoria)) ?? null
}

export interface TotalDeArea {
  /** `null` = las categorías sin área. */
  reportArea: string | null
  revenue: number
  quantity: number
  /** Parte del total (0 a 100). */
  percentage: number
  categories: number
}

/** Suma por área, de mayor a menor venta, con «sin área» (`null`) al final. El total general es el de los renglones. */
export function totalesPorArea(
  renglones: ReadonlyArray<{ category: string; revenue: number; quantity: number }>,
  areas: ReadonlyMap<string, string>,
): TotalDeArea[] {
  const porArea = new Map<string | null, TotalDeArea>()
  let total = 0
  for (const r of renglones) {
    const reportArea = areaDeLaCategoria(areas, r.category)
    const suma = porArea.get(reportArea) ?? { reportArea, revenue: 0, quantity: 0, percentage: 0, categories: 0 }
    suma.revenue += r.revenue
    suma.quantity += r.quantity
    suma.categories += 1
    porArea.set(reportArea, suma)
    total += r.revenue
  }
  return [...porArea.values()]
    .map(a => ({ ...a, percentage: total > 0 ? (a.revenue / total) * 100 : 0 }))
    .sort((a, b) => {
      if ((a.reportArea === null) !== (b.reportArea === null)) return a.reportArea === null ? 1 : -1
      return b.revenue - a.revenue || (a.reportArea ?? '').localeCompare(b.reportArea ?? '')
    })
}

/**
 * Las categorías del negocio que tienen área (también las eliminadas: sus ventas siguen saliendo en el reporte con su nombre).
 * Una sola consulta acotada; sin áreas devuelve un mapa vacío.
 */
export async function areasDelNegocio(venueId: string): Promise<Map<string, string>> {
  const categorias = await prisma.menuCategory.findMany({
    where: { venueId, reportArea: { not: null } },
    select: { name: true, reportArea: true, deletedAt: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: TOPE_CATEGORIAS_CON_AREA,
  })
  if (categorias.length >= TOPE_CATEGORIAS_CON_AREA) {
    logger.warn('Área de reportes: el negocio llegó al tope de categorías con área; las demás salen sin área', { venueId })
  }
  return areasPorNombreDeCategoria(categorias)
}

/**
 * El área que se guarda en una categoría de este negocio: reusa la equivalente que ya exista en OTRA categoría (también en una
 * eliminada: sigue saliendo en el reporte). `null` = sin área.
 *
 * `exceptoCategoriaId` = la categoría que se está editando: su propia área no cuenta, para que la única categoría de un área
 * pueda corregirle la ortografía («Panaderia» → «Panadería»).
 */
export async function resolverAreaDeReportes(
  venueId: string,
  pedida: string | null | undefined,
  exceptoCategoriaId?: string,
): Promise<string | null> {
  const limpia = limpiarArea(pedida)
  if (limpia === null) return null
  const filas = await prisma.menuCategory.findMany({
    where: { venueId, reportArea: { not: null }, ...(exceptoCategoriaId ? { id: { not: exceptoCategoriaId } } : {}) },
    select: { reportArea: true },
    distinct: ['reportArea'],
    orderBy: { reportArea: 'asc' },
    take: TOPE_CATEGORIAS_CON_AREA,
  })
  return areaCanonica(
    limpia,
    filas.map(f => f.reportArea).filter((a): a is string => typeof a === 'string'),
  )
}
