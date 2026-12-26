import { Prisma } from '@prisma/client'
import { ConflictError } from '@/errors/AppError'

/**
 * hz:5b427945:D4 · Un RECUENTO dice cuánto hay, pero viaja como diferencia contra la existencia que enseñaba la pantalla. Si alguien vendió o ajustó
 * desde entonces, esa diferencia deja un total que nadie contó (enseñaba 10, se vendieron 3, contó 7: quedaban 4). La pantalla manda lo que
 * enseñaba (`expectedStock`); si ya no es eso, no se escribe nada y contesta lo que hay para que la persona confirme su total. Sin el campo
 * (paneles viejos, MCP) no se compara. Lo que se suma o se resta no lo manda: ahí la diferencia sí es lo que la persona quiso decir.
 *
 * `actual` se lee DENTRO de la transacción que escribe, con su existencia bloqueada o en Serializable.
 */
export function exigirLoQueSeVio(nombre: string, actual: Prisma.Decimal, expectedStock: number | undefined) {
  if (expectedStock === undefined || actual.equals(new Prisma.Decimal(expectedStock).toDecimalPlaces(3))) return
  throw new ConflictError(
    `Las existencias de ${nombre} cambiaron: la pantalla decía ${expectedStock} y ahora hay ${actual}. Actualízala y vuelve a contar.`,
    'STOCK_CHANGED_SINCE_SEEN',
    { itemName: nombre, currentStock: actual.toNumber() },
  )
}
