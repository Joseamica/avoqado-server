import type { Prisma, ProductType } from '@prisma/client'
import { ConflictError } from '@/errors/AppError'
import { LIVE_RESCHEDULE_PARENT_STATUSES, lockAppointmentVenue } from '@/services/dashboard/appointmentStaffAssignment.service'
import { ACTIVE_RESERVATION_STATUSES } from '@/services/dashboard/reservationAvailability.service'
import { PresupuestoDeEspera, tomarCandado } from '@/utils/esperaDeCandados'

const ESPERA_MS = 1_500
export const SERVICIO_CON_RESERVAS = 'SERVICIO_CON_RESERVAS'

/** Lo que se agenda. `SERVICE` es el tipo viejo, que el POS todavía ofrece. */
const COMO_SE_LLAMAN: Partial<Record<ProductType, [una: string, varias: string]>> = {
  APPOINTMENTS_SERVICE: ['cita próxima', 'citas próximas'],
  SERVICE: ['cita próxima', 'citas próximas'],
  CLASS: ['sesión próxima', 'sesiones próximas'],
  EVENT: ['reserva próxima', 'reservas próximas'],
}

/**
 * hz:3b3000c9:D4: la agenda cuenta por el tipo de HOY del producto, así que cambiarlo con citas próximas las borraba de la cuenta y entraba
 * otra encima. Lo llama toda puerta que escribe `Product.type` de un producto que ya existe, dentro de su transacción y con el producto
 * recién leído bajo su candado de fila. Como Fresha, AgendaPro y Odoo: lo agendado se respeta y para otro tipo se crea otro producto.
 *
 * A la vez: las citas y los apartados se guardan con el candado de citas, y la sesión de una clase toma el producto (`FOR SHARE`), así que uno
 * espera al otro. ponytail: queda una cita que ya leyó el producto y espera ese candado mientras se cambia el tipo; se guarda con el tipo
 * nuevo y el dueño lo regresa cuando quiera. Si pasa, `FOR SHARE` del producto también al agendar la cita.
 */
export async function exigirTipoSinReservas(
  tx: Prisma.TransactionClient,
  venueId: string,
  producto: { id: string; name: string; type: ProductType },
  tipoNuevo: ProductType | null | undefined,
): Promise<void> {
  const seLlaman = COMO_SE_LLAMAN[producto.type]
  // Del tipo viejo a cita sí se puede: desde ahí sus citas ya ocupan su hora.
  if (!tipoNuevo || tipoNuevo === producto.type || !seLlaman || (producto.type === 'SERVICE' && tipoNuevo === 'APPOINTMENTS_SERVICE'))
    return
  await tomarCandado(tx, () => lockAppointmentVenue(tx, venueId), {
    presupuesto: new PresupuestoDeEspera(ESPERA_MS),
    codigo: 'AGENDA_OCUPADA',
    mensaje: 'Se está guardando una reserva en este momento. Intenta de nuevo en unos segundos.',
  })
  const ahora = new Date()
  const citas = await tx.reservation.count({
    where: {
      ...{ venueId, classSessionId: null, status: { in: ACTIVE_RESERVATION_STATUSES }, blockedEndsAt: { gt: ahora } },
      OR: [{ productId: producto.id }, { productIds: { has: producto.id } }],
    },
  })
  const sesiones = await tx.classSession.count({
    where: { venueId, productId: producto.id, status: 'SCHEDULED', endsAt: { gt: ahora } },
  })
  // Los vivos, como los cuenta la agenda (`isLiveSlotHold`): el de quien reagendaba una cita ya cancelada no aparta nada.
  const deQuienReagenda = { heldForReservation: { status: { in: LIVE_RESCHEDULE_PARENT_STATUSES } } }
  const apartados = await tx.slotHold.count({
    where: { venueId, productIds: { has: producto.id }, expiresAt: { gt: ahora }, OR: [{ heldForReservationId: null }, deQuienReagenda] },
  })
  const proximas = citas + sesiones
  if (proximas + apartados === 0) return
  const tiene = [
    proximas && `${proximas} ${seLlaman[proximas === 1 ? 0 : 1]}`,
    apartados && `${apartados} ${apartados === 1 ? 'horario' : 'horarios'} que alguien está apartando en este momento`,
  ]
  const salida = !proximas
    ? 'Intenta de nuevo en unos minutos'
    : proximas === 1
      ? 'Atiéndela o cancélala primero'
      : 'Atiéndelas o cancélalas primero'
  throw new ConflictError(
    `«${producto.name}» tiene ${tiene.filter(Boolean).join(' y ')}, así que no se le puede cambiar el tipo. ${salida}, o crea otro producto con el tipo nuevo.`,
    SERVICIO_CON_RESERVAS,
  )
}
