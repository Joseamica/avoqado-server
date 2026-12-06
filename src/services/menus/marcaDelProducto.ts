import type { Prisma } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import logger from '../../config/logger'
import { claveDeNombre } from './areaDeReportes'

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

/** A lo más cuántas marcas distintas se leen de un negocio (ninguno se acerca; si alguno llega, queda en el log). */
export const TOPE_MARCAS = 5_000

/** Cómo se enseñan, en el reporte, las ventas de productos sin marca (y las de renglones sin producto, de un POS externo). */
export const SIN_MARCA = 'Sin marca'

/** La marca tal como se guarda: sin espacios de sobra. Vacía, `null` o sin mandar = sin marca. */
export function limpiarMarca(valor: string | null | undefined): string | null {
  if (typeof valor !== 'string') return null
  const limpia = valor.replace(/\s+/g, ' ').trim()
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
 * Las marcas que ya tiene guardadas el negocio, como están escritas y sin repetir. Cuentan también las de productos archivados: sus
 * ventas siguen saliendo en el reporte. `exceptoProductoId` = un producto cuya marca no cuenta (el que se está guardando: así el único
 * producto de una marca puede corregirle la ortografía).
 */
export async function marcasGuardadas(db: Prisma.TransactionClient, venueId: string, exceptoProductoId?: string): Promise<string[]> {
  const filas = await db.product.findMany({
    where: { venueId, brand: { not: null }, ...(exceptoProductoId ? { id: { not: exceptoProductoId } } : {}) },
    select: { brand: true },
    distinct: ['brand'],
    orderBy: { brand: 'asc' },
    take: TOPE_MARCAS,
  })
  if (filas.length >= TOPE_MARCAS) logger.warn('Marca del producto: el negocio llegó al tope de marcas leídas', { venueId })
  return filas.map(f => f.brand).filter((m): m is string => typeof m === 'string')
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
  return marcaCanonica(limpia, await marcasGuardadas(db, venueId, exceptoProductoId))
}

export interface MarcaDelNegocio {
  /** La forma que más productos usan (al empate, la primera en orden alfabético). */
  name: string
  /** Productos vivos (no archivados) con esa marca, en cualquiera de sus formas. */
  products: number
}

/**
 * Las marcas del negocio para el selector de la ficha del producto: una por clave, con la forma que más productos usan y cuántos
 * productos vivos la llevan. Las de productos archivados también salen (con 0): el guardado las reusa. En orden alfabético.
 */
export async function marcasDelNegocio(venueId: string): Promise<MarcaDelNegocio[]> {
  const filas = await prisma.product.groupBy({
    by: ['brand', 'deletedAt'],
    where: { venueId, brand: { not: null } },
    _count: { _all: true },
    orderBy: { brand: 'asc' },
    take: TOPE_MARCAS,
  })
  const porClave = new Map<string, { formas: Map<string, number>; products: number }>()
  for (const f of filas) {
    const marca = limpiarMarca(f.brand)
    if (marca === null) continue
    const vivos = f.deletedAt == null ? f._count._all : 0
    const clave = claveDeMarca(marca)
    const grupo = porClave.get(clave) ?? { formas: new Map<string, number>(), products: 0 }
    grupo.formas.set(marca, (grupo.formas.get(marca) ?? 0) + f._count._all)
    grupo.products += vivos
    porClave.set(clave, grupo)
  }
  return [...porClave.values()]
    .map(g => ({ name: formaMasUsada(g.formas), products: g.products }))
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
 * Importación del menú (hz:5fad4f26:D18): deja la marca de cada fila como se guardará. Limpia; si el negocio (o una fila anterior
 * del mismo archivo) ya tiene una equivalente, ésa; vacía = sin `brand` (la columna no se toca: re-importar no borra marcas). Edita
 * las filas en su lugar, como el recorte de SKU de la importación.
 */
export function marcasDeLaImportacion(filas: Array<{ brand?: string | null }>, existentes: readonly string[]): void {
  const conocidas = [...existentes]
  for (const fila of filas) {
    if (fila.brand === undefined) continue
    const marca = marcaCanonica(fila.brand, conocidas)
    if (marca === null) {
      delete fila.brand
      continue
    }
    fila.brand = marca
    if (!conocidas.includes(marca)) conocidas.push(marca)
  }
}
