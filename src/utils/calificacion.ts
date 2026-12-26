import { Prisma, VenueType } from '@prisma/client'
import { categoryOfVenueType } from './venueTypeCategory'

/** Tope de la pregunta que escribe el dueño: cabe en un renglón de la segunda pantalla y del ticket. */
export const PREGUNTA_DE_CALIFICACION_MAX = 60

/** Donde un cliente sentado o atendido por una persona sí contesta. En los demás giros la caja nace sin preguntar (se puede prender). */
const GIROS_QUE_PREGUNTAN: ReadonlySet<VenueType> = new Set<VenueType>(['RESTAURANT', 'BAR', 'HOTEL_RESTAURANT', 'SALON', 'SPA'])

/**
 * Con qué nace «Pedir calificación» en un aparato nuevo, según el giro (founder, 25-dic-2026). Se guarda en el aparato y como excepción
 * suya: así «Guardar y aplicar» de la organización no la prende, y los aparatos que ya existen no cambian. `{}` = la de fábrica (prendida).
 * `config` es lo que el alta ya iba a guardar; si ahí viene elegido, manda eso.
 */
export async function calificacionAlNacer(
  db: Pick<Prisma.TransactionClient, 'venue'>,
  venueId: string,
  config?: unknown,
): Promise<{ config?: Prisma.InputJsonObject; configOverrides?: Prisma.InputJsonObject }> {
  const base = (config ?? {}) as { settings?: Record<string, unknown> }
  if (base.settings?.showReviewScreen !== undefined) return {}
  const venue = await db.venue.findUnique({ where: { id: venueId }, select: { type: true } })
  if (!venue || GIROS_QUE_PREGUNTAN.has(venue.type)) return {}
  return {
    config: { ...base, settings: { ...base.settings, showReviewScreen: false } } as Prisma.InputJsonObject,
    configOverrides: { showReviewScreen: false },
  }
}

/** Los motivos que se ofrecen con 1 a 3 estrellas. La tercera palabra es la del giro. */
export function motivosDeCalificacion(type: VenueType): string[] {
  const categoria = categoryOfVenueType(type)
  const queCompro =
    categoria === 'FOOD_SERVICE' || type === 'HOTEL_RESTAURANT' ? 'Comida' : categoria === 'RETAIL' ? 'Producto' : 'Servicio'
  return ['Tiempo de espera', 'Atención', queCompro, 'Otro']
}
