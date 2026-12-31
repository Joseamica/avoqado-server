/**
 * Los descuentos que se ponen solos (`Discount.autoApplyInPos`) y cuál le toca a un producto a cierta hora. La caja los baja firmados y decide
 * ella (`automaticosDeLaCaja`); la cuenta de una cita la arma el SERVIDOR, así que decide aquí con la misma regla (hz:2eb4740a:D15).
 */
import { Prisma } from '@prisma/client'
import logger from '@/config/logger'
import { formaDeLaRegla, type ReglaDeCaja } from '@/security'
import { isWithinVenueSchedule } from '@/utils/datetime'
import {
  CAMPOS_PARA_ENTRAR_SOLO,
  CAMPOS_QUE_SE_FIRMAN,
  compararReglas,
  loQueSeFirma,
  motivoNoEntraSolo,
  TOPE_DE_AUTOMATICOS,
} from './descuentoSoloEnLaCaja'

const CAMPOS = {
  ...CAMPOS_PARA_ENTRAR_SOLO,
  ...CAMPOS_QUE_SE_FIRMAN,
  priority: true,
  targetItemIds: true,
  targetCategoryIds: true,
} satisfies Prisma.DiscountSelect

/** `productIds` o `categoryIds`, según `scope`. Vacía = todos. */
export type ReglaConAlcance = ReglaDeCaja & {
  priority: number
  scope: 'ITEM' | 'CATEGORY'
  productIds: string[]
  categoryIds: string[]
}

/**
 * Las que siguen vigentes en `desde`; las que empiezan después también salen. Cuál gana depende del precio de cada producto (`elegirRegla`):
 * este orden sólo es el de las cajas que nada más conocen el %, que toman la primera. Si la lectura falla, LANZA: una lista vacía diría que el
 * negocio no tiene ninguna.
 */
export async function reglasDeCaja(
  db: Pick<Prisma.TransactionClient, 'discount'>,
  venueId: string,
  desde: Date,
): Promise<ReglaConAlcance[]> {
  const descuentos = await db.discount.findMany({
    where: {
      venueId,
      active: true,
      autoApplyInPos: true,
      type: { in: ['PERCENTAGE', 'FIXED_AMOUNT'] },
      scope: { in: ['ITEM', 'CATEGORY'] },
      OR: [{ validUntil: null }, { validUntil: { gte: desde } }],
    },
    select: CAMPOS,
    orderBy: [{ priority: 'desc' }, { value: 'desc' }, { id: 'asc' }],
    // No recorta en silencio: quien los guarda no deja pasar de este tope, contando todos los marcados y activos.
    take: TOPE_DE_AUTOMATICOS,
  })

  return descuentos.flatMap(d => {
    // Otra vez, en cada lectura: un cupón o un cliente asignado se guardan sin candado y pueden cruzarse con quien lo marcó.
    if (motivoNoEntraSolo(d) !== null) return []
    const aFirmar = loQueSeFirma(d)
    const regla = formaDeLaRegla(aFirmar).esquema.safeParse(aFirmar)
    if (!regla.success) {
      // Las apps guardan días y horas sin revisarlos: una regla que después no se podría leer no baja, pero tampoco tira el catálogo.
      logger.warn('Un descuento que se pone solo no baja a la caja: trae algo que no se puede firmar', {
        venueId,
        discountId: d.id,
        campos: regla.error.issues.map(i => i.path.join('.')),
      })
      return []
    }
    const esDeProductos = d.scope === 'ITEM'
    return [
      {
        ...regla.data,
        priority: d.priority,
        scope: esDeProductos ? ('ITEM' as const) : ('CATEGORY' as const),
        productIds: esDeProductos ? d.targetItemIds : [],
        categoryIds: esDeProductos ? [] : d.targetCategoryIds,
      },
    ]
  })
}

/** Sus fechas (las dos orillas cuentan), sus días y sus horas, en la zona del negocio. */
export const enSuHora = (
  regla: Pick<ReglaDeCaja, 'validFrom' | 'validUntil' | 'daysOfWeek' | 'timeFrom' | 'timeUntil'>,
  hora: Date,
  zona: string,
): boolean =>
  (!regla.validFrom || hora >= new Date(regla.validFrom)) &&
  (!regla.validUntil || hora <= new Date(regla.validUntil)) &&
  isWithinVenueSchedule(regla, hora, zona)

/**
 * 🔴 Espejo de `AutomaticosDeCaja.elegir` (ANDROID) desde la versión que conoce los montos; las anteriores toman la primera de la lista.
 * Un producto, una regla. `precioCents`: el de una pieza (o un kilo), sin extras.
 */
export function elegirRegla(
  reglas: ReglaConAlcance[],
  producto: { id: string; categoryId: string | null; precioCents: number },
  hora: Date,
  zona: string,
): ReglaConAlcance | null {
  const cubre = (r: ReglaConAlcance) =>
    r.scope === 'ITEM'
      ? r.productIds.length === 0 || r.productIds.includes(producto.id)
      : r.categoryIds.length === 0 || (producto.categoryId !== null && r.categoryIds.includes(producto.categoryId))
  const queEntran = reglas.filter(r => cubre(r) && enSuHora(r, hora, zona))
  return queEntran.sort((a, b) => compararReglas(a, b, producto.precioCents))[0] ?? null
}
