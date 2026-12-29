import type { Prisma, ProductType } from '@prisma/client'
import { ConflictError } from '@/errors/AppError'
import { LIVE_RESCHEDULE_PARENT_STATUSES } from '@/services/dashboard/appointmentStaffAssignment.service'
import { ACTIVE_RESERVATION_STATUSES } from '@/services/dashboard/reservationAvailability.service'

export const SERVICIO_CON_RESERVAS = 'SERVICIO_CON_RESERVAS'

/** Lo que se agenda. `SERVICE` es el tipo viejo, que el POS todavía ofrece. */
const COMO_SE_LLAMAN: Partial<Record<ProductType, [una: string, varias: string]>> = {
  APPOINTMENTS_SERVICE: ['cita próxima', 'citas próximas'],
  SERVICE: ['cita próxima', 'citas próximas'],
  CLASS: ['sesión próxima', 'sesiones próximas'],
  EVENT: ['reserva próxima', 'reservas próximas'],
}

/** ¿Este cambio saca de la agenda a algo que se agenda? Del tipo viejo a cita, no: desde ahí sus citas ya ocupan su hora. */
export const cambiaLoQueSeAgenda = (tipo: ProductType, tipoNuevo: ProductType | null | undefined): boolean =>
  Boolean(tipoNuevo && tipoNuevo !== tipo && COMO_SE_LLAMAN[tipo] && !(tipo === 'SERVICE' && tipoNuevo === 'APPOINTMENTS_SERVICE'))

/**
 * hz:3b3000c9:D4: la agenda cuenta por el tipo de HOY del producto, así que cambiarlo con citas próximas las borraba de la cuenta y entraba
 * otra encima. Lo llama toda puerta que escribe `Product.type` de un producto que ya existe, dentro de su transacción y con el producto
 * recién leído. Como Fresha, AgendaPro y Odoo: lo agendado se respeta y para otro tipo se crea otro producto.
 *
 * 🔴 La transacción tiene que ser SERIALIZABLE (`cambiaLoQueSeAgenda` dice cuándo): quien agenda lee el tipo y escribe la cita, aquí se leen
 * las citas y se escribe el tipo, y con las dos en ese nivel Postgres deshace una y se repite. En otro nivel pasan las dos.
 */
export async function exigirTipoSinReservas(
  tx: Prisma.TransactionClient,
  venueId: string,
  producto: { id: string; name: string; type: ProductType },
  tipoNuevo: ProductType | null | undefined,
): Promise<void> {
  if (!cambiaLoQueSeAgenda(producto.type, tipoNuevo)) return
  const ahora = new Date()
  const loTrae = { OR: [{ productId: producto.id }, { productIds: { has: producto.id } }] }
  const citas = await tx.reservation.count({
    where: { venueId, classSessionId: null, status: { in: ACTIVE_RESERVATION_STATUSES }, blockedEndsAt: { gt: ahora }, ...loTrae },
  })
  const sesiones = await tx.classSession.count({
    where: { venueId, productId: producto.id, status: 'SCHEDULED', endsAt: { gt: ahora } },
  })
  const proximas = citas + sesiones
  if (proximas > 0) {
    const [una, varias] = COMO_SE_LLAMAN[producto.type]!
    const salida = proximas === 1 ? 'Atiéndela o cancélala' : 'Atiéndelas o cancélalas'
    throw new ConflictError(
      `«${producto.name}» tiene ${proximas} ${proximas === 1 ? una : varias}, así que no se le puede cambiar el tipo. ${salida} primero, o crea otro producto con el tipo nuevo.`,
      SERVICIO_CON_RESERVAS,
    )
  }
  // Los vivos, como los cuenta la agenda (`isLiveSlotHold`): el de quien reagendaba una cita ya cancelada no aparta nada.
  const deQuienReagenda = { heldForReservation: { status: { in: LIVE_RESCHEDULE_PARENT_STATUSES } } }
  const apartados = await tx.slotHold.count({
    where: { venueId, productIds: { has: producto.id }, expiresAt: { gt: ahora }, OR: [{ heldForReservationId: null }, deQuienReagenda] },
  })
  if (apartados > 0) {
    throw new ConflictError(
      `Alguien está reservando «${producto.name}» en este momento (${apartados} ${apartados === 1 ? 'horario apartado' : 'horarios apartados'}), así que no se le puede cambiar el tipo. Intenta de nuevo en unos minutos.`,
      SERVICIO_CON_RESERVAS,
    )
  }
}
