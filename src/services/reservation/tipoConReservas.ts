import type { Prisma, ProductType } from '@prisma/client'
import { ConflictError } from '@/errors/AppError'
import { SE_RESERVA } from '@/services/credits/palabrasDelPaquete'
import { lockAppointmentVenue } from '@/services/dashboard/appointmentStaffAssignment.service'
import { ACTIVE_RESERVATION_STATUSES } from '@/services/dashboard/reservationAvailability.service'
import { PresupuestoDeEspera, tomarCandado } from '@/utils/esperaDeCandados'

const ESPERA_MS = 1_500

const COMO_SE_LLAMAN: Partial<Record<ProductType, [una: string, varias: string]>> = {
  APPOINTMENTS_SERVICE: ['cita próxima', 'citas próximas'],
  CLASS: ['sesión próxima', 'sesiones próximas'],
  EVENT: ['reserva próxima', 'reservas próximas'],
}

/**
 * hz:3b3000c9:D4: la agenda cuenta por el tipo de HOY del producto, así que cambiarlo con citas próximas las borraba de la cuenta y entraba
 * otra encima. Lo llama toda puerta que escribe `Product.type` de un producto que ya existe, dentro de su transacción y con el producto
 * recién leído. Como Fresha, AgendaPro y Odoo: lo agendado se respeta y para otro tipo se crea otro producto.
 *
 * ponytail: una reserva que ya leyó el producto y todavía espera el candado puede guardarse justo después del cambio. Son milisegundos en los
 * que el dueño y la clienta tendrían que coincidir; si pasa, `FOR SHARE` del producto al crear la reserva lo cierra.
 */
export async function exigirTipoSinReservas(
  tx: Prisma.TransactionClient,
  venueId: string,
  producto: { id: string; name: string; type: ProductType },
  tipoNuevo: ProductType | null | undefined,
): Promise<void> {
  if (!tipoNuevo || tipoNuevo === producto.type || !SE_RESERVA.includes(producto.type)) return
  await tomarCandado(tx, () => lockAppointmentVenue(tx, venueId), {
    presupuesto: new PresupuestoDeEspera(ESPERA_MS),
    codigo: 'AGENDA_OCUPADA',
    mensaje: 'Se está guardando una reserva en este momento. Intenta de nuevo en unos segundos.',
  })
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
      'SERVICIO_CON_RESERVAS',
    )
  }
  if (await tx.slotHold.count({ where: { venueId, productIds: { has: producto.id }, expiresAt: { gt: ahora } } })) {
    throw new ConflictError(
      `Alguien está reservando «${producto.name}» en este momento, así que no se le puede cambiar el tipo. Intenta de nuevo en unos minutos.`,
      'SERVICIO_CON_RESERVAS',
    )
  }
}
