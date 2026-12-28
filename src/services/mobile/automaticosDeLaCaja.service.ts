/**
 * Los descuentos que la caja pone sola, firmados (hz:3d4be3d8:D3). Bajan con el catálogo (`GET /mobile/venues/:venueId/products`) para que la
 * caja los tenga también sin internet, y los lee cualquiera que pueda vender: no pide `discounts:read`.
 */
import { Prisma } from '@prisma/client'
import logger from '../../config/logger'
import { firmarReglaDeCaja, reglaDeCaja, ReglaDeCaja } from '../../security'
import prisma from '../../utils/prismaClient'
import { CAMPOS_PARA_ENTRAR_SOLO, motivoNoEntraSolo, TOPE_DE_AUTOMATICOS } from '../shared/descuentoSoloEnLaCaja'

const CAMPOS = {
  ...CAMPOS_PARA_ENTRAR_SOLO,
  id: true,
  name: true,
  priority: true,
  targetItemIds: true,
  targetCategoryIds: true,
  validFrom: true,
  validUntil: true,
  daysOfWeek: true,
  timeFrom: true,
  timeUntil: true,
} satisfies Prisma.DiscountSelect

/** `productIds` o `categoryIds`, según `scope`. Vacía = todos. */
export type AutomaticoDeLaCaja = ReglaDeCaja & {
  priority: number
  scope: 'ITEM' | 'CATEGORY'
  productIds: string[]
  categoryIds: string[]
  firma: string
}

/**
 * Los vencidos no viajan; los que empiezan después sí, porque la caja puede seguir sin red para entonces. Si la lectura falla, LANZA: con una
 * lista vacía la caja borraría las reglas que ya tiene.
 */
export async function automaticosDeLaCaja(venueId: string, emitidaEn: Date): Promise<AutomaticoDeLaCaja[]> {
  const descuentos = await prisma.discount.findMany({
    where: {
      venueId,
      active: true,
      autoApplyInPos: true,
      type: 'PERCENTAGE',
      scope: { in: ['ITEM', 'CATEGORY'] },
      OR: [{ validUntil: null }, { validUntil: { gte: emitidaEn } }],
    },
    select: CAMPOS,
    orderBy: [{ priority: 'desc' }, { value: 'desc' }, { id: 'asc' }],
    // No recorta en silencio: quien los guarda no deja pasar de este tope, contando todos los marcados y activos.
    take: TOPE_DE_AUTOMATICOS,
  })

  return descuentos.flatMap(d => {
    // Otra vez, en cada lectura: un cupón o un cliente asignado se guardan sin candado y pueden cruzarse con quien lo marcó.
    if (motivoNoEntraSolo(d) !== null) return []
    const regla = reglaDeCaja.safeParse({
      id: d.id,
      name: d.name,
      value: d.value.toDecimalPlaces(2).toNumber(),
      validFrom: d.validFrom?.toISOString() ?? null,
      validUntil: d.validUntil?.toISOString() ?? null,
      daysOfWeek: d.daysOfWeek,
      timeFrom: d.timeFrom || null,
      timeUntil: d.timeUntil || null,
    })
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
        firma: firmarReglaDeCaja(venueId, regla.data, emitidaEn),
      },
    ]
  })
}
