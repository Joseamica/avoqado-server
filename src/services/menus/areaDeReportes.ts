import type { Prisma } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import logger from '../../config/logger'
import { PresupuestoDeEspera, TIMEOUT_TX_CORTA_MS, tomarCandado } from '../../utils/esperaDeCandados'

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
 * Una categoría renombrada conserva en el reporte el nombre viejo de sus ventas de antes: ese renglón queda sin área, a menos
 * que OTRA categoría se llame hoy exactamente así y tenga área; entonces toma la de esa otra (documentado en la guía).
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

/**
 * El área de un renglón del reporte, por el nombre exacto de su categoría. `null` = sin área. Recibe el DATO de la categoría, no
 * su etiqueta: las ventas sin categoría llegan en `null` y nunca reciben área, aunque el negocio tenga una categoría llamada igual
 * que la etiqueta con que el reporte las enseña («Sin categorizar», «Sin categoría»).
 */
export function areaDeLaCategoria(areas: ReadonlyMap<string, string>, nombreDeCategoria: string | null | undefined): string | null {
  if (!nombreDeCategoria) return null
  return areas.get(nombreDeCategoria) ?? null
}

/** Cómo se enseñan las ventas sin categoría cuando una categoría real del reporte se llama igual que su etiqueta de siempre. */
export const VENTAS_SIN_CATEGORIA = 'Ventas sin categoría'

/**
 * La etiqueta de las ventas sin categoría en un reporte agrupado por el dato de la categoría: la de siempre (`deSiempre`), salvo
 * que entre sus renglones haya una categoría real que se llame exactamente así. Entonces serían dos renglones con el mismo nombre
 * (la categoría del dueño y las ventas de ninguna), y el de las ventas sin categoría se enseña como «Ventas sin categoría».
 */
export function etiquetaDeSinCategoria(deSiempre: string, categorias: ReadonlyArray<string | null>): string {
  if (!categorias.includes(deSiempre)) return deSiempre
  // Si el dueño también tiene una categoría «Ventas sin categoría», se numera hasta dar con una libre (auditoría r5).
  let etiqueta = VENTAS_SIN_CATEGORIA
  for (let n = 2; categorias.includes(etiqueta); n++) etiqueta = `${VENTAS_SIN_CATEGORIA} (${n})`
  return etiqueta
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
  renglones: ReadonlyArray<{ category: string | null; revenue: number; quantity: number }>,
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
 * Lo mismo, para un REPORTE: las áreas son un añadido a ventas que ya se calcularon, así que si su lectura falla el reporte no
 * pierde la respuesta: esto devuelve `null` (y deja el aviso en el log) y quien lo llama sale sin áreas y lo DICE, para que la
 * pantalla no enseñe una tabla sin agrupar como si el negocio no tuviera áreas. `donde` = qué reporte, para el log.
 */
export async function areasParaReporte(venueId: string, donde: string): Promise<Map<string, string> | null> {
  return areasDelNegocio(venueId).catch(error => {
    logger.warn('Área de reportes: no se pudieron leer las áreas; el reporte sale sin áreas', { venueId, donde, error })
    return null
  })
}

/**
 * Las áreas que ya tiene guardadas el negocio, como están escritas y sin repetir. Cuentan también las de categorías eliminadas:
 * siguen saliendo en el reporte. Es la lista contra la que se resuelve un guardado y la que ofrece el selector de la ficha.
 * `exceptoCategoriaId` = una categoría cuya área no cuenta.
 */
export async function areasGuardadas(db: Prisma.TransactionClient, venueId: string, exceptoCategoriaId?: string): Promise<string[]> {
  const filas = await db.menuCategory.findMany({
    where: { venueId, reportArea: { not: null }, ...(exceptoCategoriaId ? { id: { not: exceptoCategoriaId } } : {}) },
    select: { reportArea: true },
    distinct: ['reportArea'],
    orderBy: { reportArea: 'asc' },
    take: TOPE_CATEGORIAS,
  })
  avisarSiLlegoAlTope(filas.length, venueId, 'guardar')
  return filas.map(f => f.reportArea).filter((a): a is string => typeof a === 'string')
}

/**
 * El área que se guarda en una categoría de este negocio: reusa la equivalente que ya exista en OTRA categoría (también en una
 * eliminada: sigue saliendo en el reporte). `null` = sin área.
 *
 * `exceptoCategoriaId` = la categoría que se está guardando: su propia área no cuenta, para que la única categoría de un área
 * pueda corregirle la ortografía («Panaderia» → «Panadería»). Se llama dentro de la transacción, ya con el candado (`areaBajoCandado`).
 */
export async function resolverAreaDeReportes(
  db: Prisma.TransactionClient,
  venueId: string,
  pedida: string | null | undefined,
  exceptoCategoriaId?: string,
): Promise<string | null> {
  const limpia = limpiarArea(pedida)
  if (limpia === null) return null
  return areaCanonica(limpia, await areasGuardadas(db, venueId, exceptoCategoriaId))
}

/** Transacción corta: lo que dura, a lo más, la escritura de una categoría que también guarda su área. */
export const TX_DEL_AREA = { timeout: TIMEOUT_TX_CORTA_MS } as const
/** El 409 cuando otro guardado de área del MISMO negocio no suelta el candado a tiempo: nada se escribió. */
export const AREA_DE_REPORTES_OCUPADA = {
  codigo: 'AREA_DE_REPORTES_OCUPADA',
  mensaje: 'Alguien más está guardando un área de este negocio. Intenta de nuevo en un momento.',
} as const

/**
 * El área que se va a guardar, resuelta bajo el candado del negocio. Se llama DENTRO de la transacción que escribe la categoría
 * (alta, restauración o edición), ANTES de sus escrituras, y esa misma transacción escribe lo que esto devuelve.
 *
 * Por qué el candado: sin él, dos guardados simultáneos («Panaderia» en una categoría y «Panadería» en otra) leían antes de que
 * el otro escribiera y dejaban dos áreas. Por qué en la MISMA transacción que la categoría: como paso aparte, un fallo aquí (la
 * espera del candado) dejaba el nombre ya guardado o la categoría ya creada y aun así contestaba error.
 *
 * La espera está acotada (`tomarCandado`): si el candado no se suelta a tiempo contesta 409 `AREA_DE_REPORTES_OCUPADA` y la
 * transacción entera se deshace. `presupuesto` se crea en la primera línea de esa transacción.
 */
export async function areaBajoCandado(
  tx: Prisma.TransactionClient,
  presupuesto: PresupuestoDeEspera,
  venueId: string,
  pedida: string | null | undefined,
  exceptoCategoriaId?: string,
): Promise<string | null> {
  await tomarCandado(tx, () => tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`area-de-reportes:${venueId}`}, 0))::text`, {
    presupuesto,
    ...AREA_DE_REPORTES_OCUPADA,
  })
  return resolverAreaDeReportes(tx, venueId, pedida, exceptoCategoriaId)
}
