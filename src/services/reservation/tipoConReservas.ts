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
 * A la vez: lo que ocupa una hora (citas, cambios de fecha, apartados y su pago) se guarda con el candado de la agenda; las sesiones de clase,
 * los eventos y el tipo viejo toman su producto por la llave foránea, que sólo `FOR UPDATE` espera. ponytail: `transaccionLarga` (importar,
 * publicar el catálogo) no los toma, porque detendría la agenda y las ventas hasta 2 minutos; si se cruza, se corrige regresando el tipo.
 */
export async function exigirTipoSinReservas(
  tx: Prisma.TransactionClient,
  venueId: string,
  producto: { id: string; name: string; type: ProductType },
  tipoNuevo: ProductType | null | undefined,
  { transaccionLarga = false } = {},
): Promise<void> {
  const seLlaman = COMO_SE_LLAMAN[producto.type]
  if (!tipoNuevo || tipoNuevo === producto.type || !seLlaman) return
  if (!transaccionLarga) {
    const esperar = async () => {
      await lockAppointmentVenue(tx, venueId)
      await tx.$queryRaw`SELECT id FROM "Product" WHERE id = ${producto.id} AND "venueId" = ${venueId} FOR UPDATE`
    }
    await tomarCandado(tx, esperar, {
      presupuesto: new PresupuestoDeEspera(ESPERA_MS),
      codigo: 'AGENDA_OCUPADA',
      mensaje: `«${producto.name}» se está usando en este momento. Intenta de nuevo en unos segundos.`,
    })
  }
  // La hora en que empezó la transacción: un apartado que se alargó para pagar mientras tanto cuenta aunque aquí se lea su hora vieja.
  const [{ ahora }] = await tx.$queryRaw<[{ ahora: Date }]>`SELECT now() AS ahora`
  const sesiones = await tx.classSession.count({
    where: { venueId, productId: producto.id, status: 'SCHEDULED', endsAt: { gt: ahora } },
  })
  // Volverlo cita no saca de la agenda a sus citas: desde ahí ocupan su hora. Un evento sí se frena, porque caben varios a la misma hora.
  if (tipoNuevo === 'APPOINTMENTS_SERVICE' && producto.type !== 'EVENT' && sesiones === 0) return
  const citas = await tx.reservation.count({
    where: {
      ...{ venueId, classSessionId: null, status: { in: ACTIVE_RESERVATION_STATUSES }, blockedEndsAt: { gt: ahora } },
      OR: [{ productId: producto.id }, { productIds: { has: producto.id } }],
    },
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
