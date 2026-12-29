import type { Prisma, ProductType } from '@prisma/client'
import { isStaffAware, type StaffAwareReservationSettings } from '@/services/reservation/reservationStaffMode'
import { BadRequestError } from '@/errors/AppError'

/**
 * Lo que la clienta reserva en línea. Un «Boleto de evento» no: su fecha no la lee nadie y la página lo vendía a cualquier hora de cualquier
 * día; el taller con fecha va como «Clase / Taller». RECEPCIÓN sí lo apunta (founder, 28-dic, hz:bea1acdf:D4: precedentes.md).
 */
export const SE_RESERVA_EN_LINEA: ProductType[] = ['APPOINTMENTS_SERVICE', 'CLASS']
export const EVENTO_NO_SE_RESERVA_EN_LINEA = 'Los eventos no se reservan en línea. Contacta al negocio directamente.'

interface PublicStaffSource {
  staffVenue: {
    staff: {
      id: string
      firstName: string
      lastName: string
      photoUrl: string | null
    }
  }
}

interface PublicProductStaffSource {
  id: string
  productStaff: PublicStaffSource[]
}

export interface ReservationBookingCapabilities {
  appointmentWindowSemantics?: 'base'
  staffSelection?: {
    enabled: true
    staffByProductId: Record<string, Array<{ id: string; name: string; photoUrl: string | null }>>
  }
}

export function buildReservationBookingCapabilities(args: {
  settings: StaffAwareReservationSettings
  reservationsEntitled: boolean
  products: PublicProductStaffSource[]
}): ReservationBookingCapabilities {
  if (!args.reservationsEntitled || !isStaffAware(args.settings)) return {}

  const capabilities: ReservationBookingCapabilities = { appointmentWindowSemantics: 'base' }
  if (args.settings.publicBooking.showStaffPicker !== true) return capabilities

  const staffByProductId: NonNullable<ReservationBookingCapabilities['staffSelection']>['staffByProductId'] = {}
  for (const product of args.products) {
    const byId = new Map<string, { id: string; name: string; photoUrl: string | null }>()
    for (const mapping of product.productStaff) {
      const staff = mapping.staffVenue.staff
      byId.set(staff.id, {
        id: staff.id,
        name: [staff.firstName, staff.lastName].filter(Boolean).join(' ').trim(),
        photoUrl: staff.photoUrl,
      })
    }
    const roster = [...byId.values()].sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id))
    if (roster.length > 0) staffByProductId[product.id] = roster
  }

  capabilities.staffSelection = { enabled: true, staffByProductId }
  return capabilities
}

/** El evento que apuntó RECEPCIÓN tiene su fecha: desde su liga se podía mover a cualquier otra. */
export async function rechazarMoverUnEvento(
  db: Pick<Prisma.TransactionClient, 'product'>,
  { venueId, productId, productIds }: { venueId: string; productId: string | null; productIds: string[] },
): Promise<void> {
  const eventos = await db.product.count({ where: { id: { in: [productId ?? '', ...productIds] }, venueId, type: 'EVENT' } })
  if (eventos > 0) throw new BadRequestError('Un evento no se cambia de horario en línea. Contacta al negocio directamente.')
}
