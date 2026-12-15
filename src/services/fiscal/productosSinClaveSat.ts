// src/services/fiscal/productosSinClaveSat.ts
import { Prisma, VenueType } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import { sectorSatDefaults } from './satCatalog'

/**
 * hz:0f68e878:D1 (opción C, 15-dic-2026): qué productos del menú se facturan con la clave genérica 01010101 «No existe en el
 * catálogo». Sólo AVISA: ninguna clave se pone sola (el mercado no la adivina por giro, y el tipo del producto no es fiable para
 * hacerlo: `docs/audit/2026-12-14-claves-sat-por-giro/` del workspace). El dueño la pone en la categoría o en el producto.
 *
 * La regla es la de `cfdiPayloadBuilder.resolveItem` (clave del producto ?? clave de su categoría ?? la del giro): cuenta un producto
 * cuando la clave que GANA es la genérica, también si alguien la guardó a mano (Codex r4 #1). Sólo productos activos del menú: una
 * venta sin renglones («Pago rápido») sale con 01010101 y un renglón de «Otro importe» con la de fábrica del giro, y no entran aquí
 * (Codex r4 #2, r5 #4).
 */
export const CLAVE_GENERICA = '01010101'
const TOPE_CATEGORIAS = 5

/** Giros cuya clave de siempre NO es la genérica (hoy, restaurante): sus productos sin clave no salen con 01010101. */
const GIROS_CON_CLAVE_DE_SIEMPRE = Object.values(VenueType).filter(t => sectorSatDefaults(t).productKey !== CLAVE_GENERICA)

/** La genérica guardada a mano en la ficha del producto: ésa GANA a la de la categoría (se corrige en el producto). */
const CON_LA_GENERICA_EN_SU_FICHA: Prisma.ProductWhereInput = { satProductKey: CLAVE_GENERICA }
/** Sin clave propia y la heredan: de su categoría, o de la de fábrica del giro (se corrige en la categoría). */
const LA_HEREDAN: Prisma.ProductWhereInput[] = [
  { satProductKey: null, category: { defaultSatProductKey: CLAVE_GENERICA } },
  { satProductKey: null, category: { defaultSatProductKey: null }, venue: { type: { notIn: GIROS_CON_CLAVE_DE_SIEMPRE } } },
]
const ACTIVO: Prisma.ProductWhereInput = { active: true, deletedAt: null }

/** Producto activo cuya clave resuelta al facturar es la genérica. */
const DONDE_SE_FACTURA_CON_LA_GENERICA: Prisma.ProductWhereInput = { ...ACTIVO, OR: [CON_LA_GENERICA_EN_SU_FICHA, ...LA_HEREDAN] }

/**
 * Sugerencia para lo que se come o se bebe en el lugar (catCFDI oficial; el PAC de prueba las timbró todas el 14-dic). Es sólo texto
 * del aviso: la mercancía (un vaso, café en grano) lleva su propia clave.
 */
const SUGERENCIA_DEL_GIRO: Partial<Record<VenueType, { clave: string; descripcion: string }>> = {
  CAFE: { clave: '90101700', descripcion: 'Servicios de cafetería' },
  BAR: { clave: '90101502', descripcion: 'Bares' },
  NIGHTCLUB: { clave: '90101502', descripcion: 'Bares' },
  FAST_FOOD: { clave: '90101503', descripcion: 'Establecimientos de comida rápida' },
  FOOD_TRUCK: { clave: '90101504', descripcion: 'Vendedores callejeros de alimentos' },
  CATERING: { clave: '90101603', descripcion: 'Servicios de cáterin' },
  CLOUD_KITCHEN: { clave: '90101800', descripcion: 'Servicios de comida para llevar y a domicilio' },
  HOTEL_RESTAURANT: { clave: '90101500', descripcion: 'Establecimientos para comer y beber' },
}

export function sugerenciaDelGiro(venueType: VenueType): { clave: string; descripcion: string } | null {
  return SUGERENCIA_DEL_GIRO[venueType] ?? null
}

export interface ProductosSinClaveSat {
  /** Total exacto de productos activos que se facturan con 01010101. */
  total: number
  /** Cuántos la tienen escrita en su propia ficha (ponerla en la categoría no los cambia) y hasta 5 de ellos, por nombre. */
  enSuFicha: { total: number; productos: Array<{ id: string; nombre: string }> }
  /** Las categorías con más productos que la HEREDAN (tope 5), de más a menos: ahí se corrige con una sola clave. */
  categorias: Array<{ id: string; nombre: string; productos: number }>
  sugerencia: { clave: string; descripcion: string } | null
}

const NADA = { total: 0, enSuFicha: { total: 0, productos: [] }, categorias: [] }

/**
 * Todas las lecturas sobre la MISMA foto de la base (REPEATABLE READ, sólo lectura): si un gerente guarda una clave a media consulta,
 * el total, los de ficha y las categorías siguen cuadrando entre sí (Codex r5 #2).
 */
export async function productosSinClaveSat(venueId: string): Promise<ProductosSinClaveSat> {
  return prisma.$transaction(
    async tx => {
      const venue = await tx.venue.findUnique({ where: { id: venueId }, select: { type: true } })
      if (!venue) return { ...NADA, sugerencia: null }
      const sugerencia = sugerenciaDelGiro(venue.type)

      const total = await tx.product.count({ where: { venueId, ...DONDE_SE_FACTURA_CON_LA_GENERICA } })
      if (total === 0) return { ...NADA, sugerencia }

      const enFicha: Prisma.ProductWhereInput = { venueId, ...ACTIVO, ...CON_LA_GENERICA_EN_SU_FICHA }
      const totalEnFicha = await tx.product.count({ where: enFicha })
      const ejemplos = totalEnFicha
        ? await tx.product.findMany({
            where: enFicha,
            select: { id: true, name: true },
            orderBy: [{ name: 'asc' }, { id: 'asc' }],
            take: TOPE_CATEGORIAS,
          })
        : []

      const porCategoria = await tx.product.groupBy({
        by: ['categoryId'],
        where: { venueId, ...ACTIVO, OR: LA_HEREDAN },
        _count: { id: true },
        orderBy: [{ _count: { id: 'desc' } }, { categoryId: 'asc' }],
        take: TOPE_CATEGORIAS,
      })
      const ids = porCategoria.map(c => c.categoryId)
      const nombres = ids.length
        ? await tx.menuCategory.findMany({ where: { id: { in: ids }, venueId }, select: { id: true, name: true }, take: TOPE_CATEGORIAS })
        : []
      const nombrePorId = new Map(nombres.map(c => [c.id, c.name]))
      const categorias = porCategoria.map(c => ({
        id: c.categoryId,
        nombre: nombrePorId.get(c.categoryId) ?? '',
        productos: (c._count as { id: number }).id,
      }))
      return {
        total,
        enSuFicha: { total: totalEnFicha, productos: ejemplos.map(p => ({ id: p.id, nombre: p.name })) },
        categorias,
        sugerencia,
      }
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  )
}

/** Para varias sucursales a la vez (MCP): UNA consulta agrupada, acotada por las sucursales del alcance. */
export async function conteoSinClaveSatPorSucursal(venueIds: string[]): Promise<Map<string, number>> {
  if (venueIds.length === 0) return new Map()
  const filas = await prisma.product.groupBy({
    by: ['venueId'],
    where: { venueId: { in: venueIds }, ...DONDE_SE_FACTURA_CON_LA_GENERICA },
    _count: { id: true },
    orderBy: { venueId: 'asc' },
  })
  return new Map(filas.map(f => [f.venueId, (f._count as { id: number }).id]))
}
