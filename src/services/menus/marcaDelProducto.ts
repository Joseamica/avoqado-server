import { Prisma } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import logger from '../../config/logger'
import { claveDeNombre } from './areaDeReportes'
import { TABLA_DE_PLEGADO_SQL } from '../shared/customerSearch'

/**
 * «Marca» de un producto (hz:5fad4f26:D18): Sabritas, Peñafiel, Coca-Cola. Opcional y sólo para reportes («Ventas por artículo →
 * Mostrar por: Marca»); no es el proveedor (ése lo lleva el inventario) y no cambia el menú, el POS ni los cobros. Como el «Vendor» de
 * Shopify y el «Brand» de Lightspeed Retail: no hay catálogo de marcas que administrar, las marcas de un negocio son las que traen
 * sus productos.
 *
 * La misma regla que las áreas de reportes (`areaDeReportes.ts`): dos marcas son la MISMA si coinciden sin mayúsculas, sin acentos y
 * sin espacios de sobra («coca-cola», «Coca-Cola» y «COCA-COLA »). Se cuida en dos lugares:
 *  1. Al guardar, la marca se limpia (sin espacios de sobra; vacía = sin marca) y, si el negocio ya tiene una equivalente, se guarda
 *     ESA, tal como está escrita. Así casi nunca conviven dos formas.
 *  2. El reporte junta por esa misma clave, por si conviven de todos modos (una importación, una carrera, datos viejos): el renglón
 *     se enseña con la forma que más artículos vendió en el periodo (al empate, la primera en orden alfabético).
 */

/** Tope del nombre de una marca. El esquema de la API rechaza más; aquí se usa para acotar lo que llega por otros caminos. */
export const MARCA_MAX = 60

/** A lo más cuántas marcas (ya juntadas por clave) enseña el selector de un negocio (ninguno se acerca; si alguno llega, queda en el log). */
export const TOPE_MARCAS = 5_000

/** Cómo se enseñan, en el reporte, las ventas de productos sin marca (y las de renglones sin producto, de un POS externo). */
export const SIN_MARCA = 'Sin marca'

/**
 * La marca tal como se guarda: en forma NFC y sin espacios de sobra. Vacía, `null` o sin mandar = sin marca. NFC (Codex D18 r2): la
 * «ñ» puede llegar como una letra o como «n» + tilde aparte (según quién escribió el archivo); la clave SQL pliega sólo la letra
 * compuesta, así que se guarda siempre compuesta y las dos formas son la misma marca.
 */
export function limpiarMarca(valor: string | null | undefined): string | null {
  if (typeof valor !== 'string') return null
  const limpia = valor.normalize('NFC').replace(/\s+/g, ' ').trim()
  return limpia === '' ? null : limpia.slice(0, MARCA_MAX)
}

/** La clave con que se comparan dos marcas: sin mayúsculas, sin acentos y con un solo espacio entre palabras. */
export function claveDeMarca(marca: string): string {
  return claveDeNombre(marca)
}

/**
 * La marca que se guarda cuando el dueño pide `pedida`: si el negocio ya tiene una equivalente, ESA (como está escrita); si no, la
 * pedida ya limpia. `null` = sin marca.
 */
export function marcaCanonica(pedida: string | null | undefined, existentes: readonly string[]): string | null {
  const limpia = limpiarMarca(pedida)
  if (limpia === null) return null
  const clave = claveDeMarca(limpia)
  return existentes.find(e => claveDeMarca(e) === clave) ?? limpia
}

/**
 * La clave de una marca EN LA BASE (Codex D18 #5): la misma regla que `claveDeMarca` (sin mayúsculas, sin acentos, un solo espacio),
 * para juntar y buscar en SQL sin traer todas las marcas del negocio. Sin la extensión `unaccent` (no está en local ni en pruebas):
 * `translate` con la tabla generada de `customerSearch.ts`, que pliega todo el latino (U+00C0–U+017F) igual que el lado JS.
 */
export function sqlClave(expr: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`btrim(regexp_replace(translate(lower(${expr}), ${TABLA_DE_PLEGADO_SQL.de}, ${TABLA_DE_PLEGADO_SQL.a}), '[[:space:]]+', ' ', 'g'))`
}

/**
 * Por cada marca pedida (ya limpia), la forma que el negocio YA guarda con su misma clave, buscada EXACTO por clave en la base (Codex
 * D18 #5: antes se traían hasta 5,000 marcas y se comparaban aquí). Si conviven varias formas, gana la de más productos vivos, luego
 * la de más productos y al empate la primera por orden de código. Cuentan también los archivados (sus ventas siguen en el reporte).
 * Una pedida sin equivalente no viene en el mapa. `exceptoProductoId` = un producto cuya marca no cuenta (el que se está guardando:
 * así el único producto de una marca puede corregirle la ortografía).
 */
export async function formasGuardadas(
  db: Prisma.TransactionClient,
  venueId: string,
  pedidas: readonly string[],
  exceptoProductoId?: string,
): Promise<Map<string, string>> {
  const unicas = [...new Set(pedidas)]
  if (unicas.length === 0) return new Map()
  const excepto = exceptoProductoId ? Prisma.sql`AND p."id" <> ${exceptoProductoId}` : Prisma.empty
  const filas = await db.$queryRaw<Array<{ pedida: string; marca: string }>>(Prisma.sql`
    WITH pedidas AS (
      SELECT DISTINCT x AS pedida, ${sqlClave(Prisma.sql`x`)} AS k FROM unnest(${unicas}::text[]) AS x
    ), guardadas AS (
      SELECT ${sqlClave(Prisma.sql`p."brand"`)} AS k, p."brand" AS marca,
             COUNT(*) FILTER (WHERE p."deletedAt" IS NULL) AS vivos, COUNT(*) AS todos
      FROM "Product" p
      WHERE p."venueId" = ${venueId} AND p."brand" IS NOT NULL ${excepto}
        AND ${sqlClave(Prisma.sql`p."brand"`)} IN (SELECT k FROM pedidas)
      GROUP BY p."brand"
    )
    SELECT DISTINCT ON (pd.pedida) pd.pedida, g.marca
    FROM pedidas pd JOIN guardadas g ON g.k = pd.k
    ORDER BY pd.pedida, g.vivos DESC, g.todos DESC, g.marca COLLATE "C"`)
  return new Map(filas.map(f => [f.pedida, f.marca]))
}

/**
 * La marca que se guarda en un producto de este negocio. Se llama dentro de la transacción que escribe el producto, DESPUÉS de la
 * guardia del catálogo (que ya tomó el negocio): dos guardados del mismo negocio no leen a la vez, así que no nacen dos formas.
 */
export async function resolverMarca(
  db: Prisma.TransactionClient,
  venueId: string,
  pedida: string | null | undefined,
  exceptoProductoId?: string,
): Promise<string | null> {
  const limpia = limpiarMarca(pedida)
  if (limpia === null) return null
  return (await formasGuardadas(db, venueId, [limpia], exceptoProductoId)).get(limpia) ?? limpia
}

export interface MarcaDelNegocio {
  /** La forma que más productos vivos usan (luego la de más productos; al empate, la primera por orden de código). */
  name: string
  /** Productos vivos (no archivados) con esa marca, en cualquiera de sus formas. */
  products: number
}

/**
 * Las marcas del negocio para el selector de la ficha del producto: una por clave, con la forma que más productos usan y cuántos
 * productos vivos la llevan. Se juntan EN LA BASE (Codex D18 #5), así que el tope cuenta marcas, no formas ni archivados. Las de
 * productos archivados también salen (con 0): el guardado las reusa. En orden alfabético. `tope` se inyecta sólo en pruebas.
 */
export async function marcasDelNegocio(venueId: string, opciones: { tope?: number } = {}): Promise<MarcaDelNegocio[]> {
  const tope = opciones.tope ?? TOPE_MARCAS
  const filas = await prisma.$queryRaw<Array<{ name: string; products: number }>>(Prisma.sql`
    WITH formas AS (
      SELECT ${sqlClave(Prisma.sql`p."brand"`)} AS k, p."brand" AS marca,
             COUNT(*) FILTER (WHERE p."deletedAt" IS NULL)::int AS vivos, COUNT(*)::int AS todos
      FROM "Product" p
      WHERE p."venueId" = ${venueId} AND p."brand" IS NOT NULL
      GROUP BY p."brand"
    )
    SELECT (array_agg(marca ORDER BY vivos DESC, todos DESC, marca COLLATE "C"))[1] AS name, SUM(vivos)::int AS products
    FROM formas
    GROUP BY k
    ORDER BY 1
    LIMIT ${tope + 1}`)
  if (filas.length > tope) logger.warn('Marca del producto: el negocio pasó el tope de marcas del selector', { venueId, tope })
  return filas
    .slice(0, tope)
    .map(f => ({ name: limpiarMarca(f.name) ?? f.name, products: Number(f.products) }))
    .sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }))
}

/** De varias formas de la misma marca, la de mayor cuenta; al empate, la primera en orden alfabético (fijo, no depende del SQL). */
export function formaMasUsada(formas: ReadonlyMap<string, number>): string {
  let mejor: string | null = null
  let cuenta = -1
  for (const [forma, n] of formas) {
    if (n > cuenta || (n === cuenta && mejor !== null && forma < mejor)) {
      mejor = forma
      cuenta = n
    }
  }
  return mejor ?? ''
}

/**
 * Importación del menú (hz:5fad4f26:D18): deja la marca de cada fila como se guardará. Limpia; si el negocio ya guarda una equivalente
 * (`guardadas`, de `formasGuardadas`, leída DENTRO de la transacción y después del candado del negocio: Codex D18 #4), ésa; si no, la
 * de una fila anterior del mismo archivo; vacía = sin `brand` (la columna no se toca: re-importar no borra marcas). Edita las filas
 * en su lugar, como el recorte de SKU de la importación.
 */
export function marcasDeLaImportacion(filas: Array<{ brand?: string | null }>, guardadas: ReadonlyMap<string, string>): void {
  const vistas: string[] = []
  for (const fila of filas) {
    if (fila.brand === undefined) continue
    const limpia = limpiarMarca(fila.brand)
    if (limpia === null) {
      delete fila.brand
      continue
    }
    const marca = guardadas.get(limpia) ?? marcaCanonica(limpia, vistas) ?? limpia
    fila.brand = marca
    if (!vistas.includes(marca)) vistas.push(marca)
  }
}
