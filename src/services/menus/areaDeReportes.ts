import type { Prisma } from '@prisma/client'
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
 * «Panadería», dos NOMBRES DE ÁREA son la misma si coinciden sin mayúsculas, sin acentos y sin espacios de sobra; al guardar se
 * reusa la que ya existe, tal como está escrita. Esa equivalencia es sólo para áreas: una categoría se liga a su renglón del
 * reporte por su nombre EXACTO («Té» y «Te» son dos renglones y pueden tener áreas distintas).
 */

/** Tope del nombre de un área. El esquema de la API rechaza más; aquí se usa para acotar lo que llega por otros caminos. */
export const AREA_MAX = 40

/** A lo más cuántas categorías se leen de un negocio (ninguno se acerca; si alguno llega, queda en el log). */
export const TOPE_CATEGORIAS = 10_000

function avisarSiLlegoAlTope(leidas: number, venueId: string, donde: string): void {
  if (leidas >= TOPE_CATEGORIAS) {
    logger.warn('Área de reportes: el negocio llegó al tope de categorías leídas; las demás no cuentan', { venueId, donde })
  }
}

/** Los signos que NFD separa de su letra (acentos, diéresis, la tilde de la ñ): U+0300 a U+036F. */
const SIGNOS_COMBINADOS = /[\u0300-\u036f]/g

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
 * Nombre EXACTO de categoría → su área. El reporte agrupa por la cadena con que se VENDIÓ, así que el área se liga por esa misma
 * cadena, sin tocar mayúsculas ni acentos. Recibe TODAS las categorías del negocio, también las eliminadas (sus ventas siguen
 * saliendo en el reporte con su nombre):
 *  - si hay una vigente con ese nombre, manda ella, tenga área o no (una eliminada con área no le gana a la que el dueño ve);
 *  - si sólo hay eliminadas, cuentan si todas dicen lo mismo; si no coinciden, el renglón queda sin área.
 * Una categoría renombrada conserva en el reporte el nombre viejo de sus ventas de antes: ese renglón no tiene categoría con
 * ese nombre y queda sin área (documentado en la guía).
 */
export function areasPorNombreDeCategoria(categorias: readonly CategoriaConArea[]): Map<string, string> {
  const porNombre = new Map<string, { area: string | null; vigente: boolean }>()
  for (const c of categorias) {
    const area = limpiarArea(c.reportArea)
    const vigente = c.deletedAt == null
    const previa = porNombre.get(c.name)
    if (!previa || (vigente && !previa.vigente)) porNombre.set(c.name, { area, vigente })
    else if (!vigente && !previa.vigente && previa.area !== area) previa.area = null
  }
  const areas = new Map<string, string>()
  for (const [nombre, { area }] of porNombre) if (area !== null) areas.set(nombre, area)
  return areas
}

/** El área de un renglón del reporte, por el nombre exacto de su categoría. `null` = sin área. */
export function areaDeLaCategoria(areas: ReadonlyMap<string, string>, nombreDeCategoria: string | null | undefined): string | null {
  if (!nombreDeCategoria) return null
  return areas.get(nombreDeCategoria) ?? null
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

/**
 * Suma por área, de mayor a menor venta, con «sin área» (`null`) al final. Cada renglón se redondea a centavos ANTES de sumar
 * (enteros en centavos): el total de un área es la suma de lo que se ve en sus categorías, sin centavos de flotante.
 */
export function totalesPorArea(
  renglones: ReadonlyArray<{ category: string; revenue: number; quantity: number }>,
  areas: ReadonlyMap<string, string>,
): TotalDeArea[] {
  const porArea = new Map<string | null, { centavos: number; quantity: number; categories: number }>()
  let totalCentavos = 0
  for (const r of renglones) {
    const reportArea = areaDeLaCategoria(areas, r.category)
    const centavos = Math.round(r.revenue * 100)
    const suma = porArea.get(reportArea) ?? { centavos: 0, quantity: 0, categories: 0 }
    suma.centavos += centavos
    suma.quantity += r.quantity
    suma.categories += 1
    porArea.set(reportArea, suma)
    totalCentavos += centavos
  }
  return [...porArea]
    .map(([reportArea, a]) => ({
      reportArea,
      revenue: a.centavos / 100,
      quantity: a.quantity,
      percentage: totalCentavos > 0 ? (a.centavos / totalCentavos) * 100 : 0,
      categories: a.categories,
    }))
    .sort((a, b) => {
      if ((a.reportArea === null) !== (b.reportArea === null)) return a.reportArea === null ? 1 : -1
      return b.revenue - a.revenue || (a.reportArea ?? '').localeCompare(b.reportArea ?? '')
    })
}

/**
 * Nombre exacto de categoría → área, de un negocio. Lee TODAS sus categorías (vigentes y eliminadas) en una consulta acotada: hace
 * falta saber también cuáles NO tienen área, para que una eliminada con área no le gane a la vigente del mismo nombre.
 * Sin áreas devuelve un mapa vacío.
 */
export async function areasDelNegocio(venueId: string): Promise<Map<string, string>> {
  const categorias = await prisma.menuCategory.findMany({
    where: { venueId },
    select: { name: true, reportArea: true, deletedAt: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: TOPE_CATEGORIAS,
  })
  avisarSiLlegoAlTope(categorias.length, venueId, 'reporte')
  return areasPorNombreDeCategoria(categorias)
}

/**
 * El área que se guarda en una categoría de este negocio: reusa la equivalente que ya exista en OTRA categoría (también en una
 * eliminada: sigue saliendo en el reporte). `null` = sin área.
 *
 * `exceptoCategoriaId` = la categoría que se está guardando: su propia área no cuenta, para que la única categoría de un área
 * pueda corregirle la ortografía («Panaderia» → «Panadería»). Se llama dentro de la transacción de `guardarAreaDeReportes`.
 */
export async function resolverAreaDeReportes(
  db: Prisma.TransactionClient,
  venueId: string,
  pedida: string | null | undefined,
  exceptoCategoriaId?: string,
): Promise<string | null> {
  const limpia = limpiarArea(pedida)
  if (limpia === null) return null
  const filas = await db.menuCategory.findMany({
    where: { venueId, reportArea: { not: null }, ...(exceptoCategoriaId ? { id: { not: exceptoCategoriaId } } : {}) },
    select: { reportArea: true },
    distinct: ['reportArea'],
    orderBy: { reportArea: 'asc' },
    take: TOPE_CATEGORIAS,
  })
  avisarSiLlegoAlTope(filas.length, venueId, 'guardar')
  return areaCanonica(
    limpia,
    filas.map(f => f.reportArea).filter((a): a is string => typeof a === 'string'),
  )
}

/**
 * Guarda el área de UNA categoría (o la quita con `null` o vacío) y devuelve la que quedó.
 *
 * Resolver «¿ya existe una equivalente?» y escribir van en la MISMA transacción, bajo un candado por negocio: sin él, dos guardados
 * simultáneos («Panaderia» en una categoría y «Panadería» en otra) leían antes de que el otro escribiera y dejaban dos áreas. El
 * alta, la restauración y la edición de una categoría pasan todas por aquí, así que comparten el candado.
 */
export async function guardarAreaDeReportes(venueId: string, categoriaId: string, pedida: string | null): Promise<string | null> {
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`area-de-reportes:${venueId}`}, 0))::text`
    const reportArea = await resolverAreaDeReportes(tx, venueId, pedida, categoriaId)
    await tx.menuCategory.update({ where: { id: categoriaId, venueId }, data: { reportArea } })
    return reportArea
  })
}
