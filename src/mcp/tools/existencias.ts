import { Prisma } from '@prisma/client'
import { formatInTimeZone } from 'date-fns-tz'
import { es } from 'date-fns/locale'
import { formatoPesos } from '@/services/giftCards/giftCardLimits'
import { zonaValida } from '@/utils/datetime'
import prisma from '@/utils/prismaClient'
import type { DiceCosto } from '../costosOcultos'
import { saleAparte } from '../loQueSeVio'

/** Unidades que se dicen con abreviatura (invariable). */
const UNIT_ABBR: Record<string, string> = {
  GRAM: 'g',
  KILOGRAM: 'kg',
  MILLIGRAM: 'mg',
  POUND: 'lb',
  OUNCE: 'oz',
  TON: 't',
  MILLILITER: 'ml',
  LITER: 'L',
  METER: 'm',
  CENTIMETER: 'cm',
  MILLIMETER: 'mm',
}

/** Unidades que se dicen con palabra: [singular, plural]. */
const UNIT_WORDS: Record<string, [string, string]> = {
  UNIT: ['unidad', 'unidades'],
  PIECE: ['pieza', 'piezas'],
  DOZEN: ['docena', 'docenas'],
  CASE: ['caja', 'cajas'],
  BOX: ['caja', 'cajas'],
  BAG: ['bolsa', 'bolsas'],
  BOTTLE: ['botella', 'botellas'],
  CAN: ['lata', 'latas'],
  JAR: ['frasco', 'frascos'],
  CUP: ['taza', 'tazas'],
  TABLESPOON: ['cucharada', 'cucharadas'],
  TEASPOON: ['cucharadita', 'cucharaditas'],
  GALLON: ['galón', 'galones'],
  QUART: ['cuarto de galón', 'cuartos de galón'],
  PINT: ['pinta', 'pintas'],
  FLUID_OUNCE: ['onza líquida', 'onzas líquidas'],
  INCH: ['pulgada', 'pulgadas'],
  FOOT: ['pie', 'pies'],
}

export function cantidadLegible(quantity: Prisma.Decimal, unit: string): string {
  const q = quantity.toString()
  const abbr = UNIT_ABBR[unit]
  if (abbr) return `${q} ${abbr}`
  const words = UNIT_WORDS[unit]
  if (words) return `${q} ${quantity.eq(1) ? words[0] : words[1]}`
  return `${q} ${unit}`
}

export function unidadLegible(unit: string): string {
  return UNIT_ABBR[unit] ?? UNIT_WORDS[unit]?.[1] ?? unit
}

/** «por kg», «por pieza». */
export const porUnidad = (unit: string) => `por ${cantidadLegible(new Prisma.Decimal(1), unit).slice(2)}`

/** hz:39ee10e9:D9 · Lo que entra o sale de existencias, dicho igual en producción, ajustes, lotes retenidos y traslados. */
export const di = (cantidad: number, unidad: string) => cantidadLegible(new Prisma.Decimal(cantidad), unidad)
/** «Entra 1 pieza», «Entran 40 piezas». */
export const verbo = (n: number, uno: string, varios: string) => (n === 1 ? uno : varios)
export const resta = (a: number, b: number) => new Prisma.Decimal(a).sub(b).toNumber()

export const dia = (fecha: Date, zona: string) => formatInTimeZone(fecha, zona, "d 'de' MMMM 'de' yyyy", { locale: es })
export const zonaDe = async (venueId: string) =>
  zonaValida((await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } }))?.timezone)

/** «hoy hay 15 y quedarían 55» · ya guardado, «quedan 55». */
export const deCuantoACuanto = (habia: number, quedan: number, ya: boolean) =>
  ya ? `${verbo(quedan, 'queda', 'quedan')} ${quedan}` : `hoy hay ${habia} y ${verbo(quedan, 'quedaría', 'quedarían')} ${quedan}`

/** Lo que vale lo que se mueve, lo que cubre de lo que salió sin existencia y cuándo caduca. */
export const detalles = (
  { costo, cubre = 0, caduca }: { costo: number; cubre?: number; caduca?: Date | null },
  { unidad, zona, ya, dice }: { unidad: string; zona: string; ya: boolean; dice: DiceCosto },
): string[] => [
  ...(cubre > 0
    ? [
        `${di(cubre, unidad)} ${ya ? verbo(cubre, 'cubrió', 'cubrieron') : verbo(cubre, 'cubre', 'cubren')} lo que ya había salido sin existencia.`,
      ]
    : []),
  ...(ya ? [] : [`Su costo es de ${dice(formatoPesos(costo))}.`, ...(caduca ? [`Su caducidad es el ${dia(caduca, zona)}.`] : [])]),
]

/** El aviso de existencia baja: sale después de guardar. */
export const suAviso = (
  aviso: { minimo: number; avisaAEncargados: boolean } | null,
  quedan: number,
  unidad: string,
  ya: boolean,
): string[] => {
  if (!aviso) return []
  const cual = `su aviso de existencia baja${aviso.avisaAEncargados ? ' para gerentes y dueños' : ''}`
  const porque =
    quedan > 0 ? `${ya ? 'Quedó' : 'Queda'} en su punto de reorden (${di(aviso.minimo, unidad)}) o menos` : ya ? 'Se acabó' : 'Se acaba'
  return [ya ? saleAparte(`${porque}: ${cual}`) : `${porque}: después de guardar sale ${cual}.`]
}
