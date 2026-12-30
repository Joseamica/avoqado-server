import type { VenueType } from '@prisma/client'
import prisma from '@/utils/prismaClient'

/** Los giros donde el cliente llega con cita o a su clase: los mismos que la caja propone en modo Citas. */
const GIROS_DE_CITAS: readonly VenueType[] = ['SALON', 'SPA', 'FITNESS', 'FITNESS_STUDIO', 'CLINIC', 'VETERINARY']

/**
 * hz:d3f49dab:D1 · ¿Sale el Calendario en las cajas de esta sucursal? Lo que alguien decidió; si nadie, sale en un negocio de citas y en el
 * que ya tiene una reserva o una clase. `undefined` = nadie decidió y no se deduce: cada caja se queda como estaba (la que lo activó antes
 * de que el SERVIDOR lo guardara no lo pierde). El plan lo compone la caja, como siempre.
 */
export async function calendarioEnLaCaja(venueId: string): Promise<boolean | undefined> {
  const venue = await prisma.venue.findUnique({
    where: { id: venueId },
    select: { type: true, reservationSettings: { select: { calendarInPos: true } } },
  })
  const decidido = venue?.reservationSettings?.calendarInPos
  if (decidido != null) return decidido
  if (venue && GIROS_DE_CITAS.includes(venue.type)) return true
  const uno = { where: { venueId }, select: { id: true } }
  const [reserva, clase] = await Promise.all([prisma.reservation.findFirst(uno), prisma.classSession.findFirst(uno)])
  return reserva || clase ? true : undefined
}
