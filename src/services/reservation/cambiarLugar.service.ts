import { BadRequestError, ConflictError, NotFoundError } from '@/errors/AppError'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import { reservaCambiada } from '@/services/dashboard/reservation.dashboard.service'
import { exigirLugaresDistintos, exigirLugaresLibres, lockClassSession, lugaresDelMapa } from '@/services/reservation/classBooking.service'
import prisma from '@/utils/prismaClient'
import { withSerializableRetry } from '@/utils/serializableRetry'

const mismos = (a: string[], b: string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort())

/**
 * hz:02940462:D1: el personal cambia a una persona a otro lugar de la MISMA clase (se descompuso su máquina, o pide otra). Sólo cambia
 * `spotIds`: ni el pago, ni la clase del paquete, ni el código se mueven, y no se le avisa a la clienta (como en Mariana Tek o Arketa).
 *
 * - Candados en el orden del alta y del cambio de clase: la clase, luego la reserva. Nunca quedan dos personas en un lugar.
 * - Pedir los lugares que ya tiene es «listo» (la respuesta se perdió). Si otra persona los cambió desde que se vieron, 409 `SPOTS_CHANGED`.
 */
export async function cambiarLugarEnLaClase(args: {
  venueId: string
  reservationId: string
  spotIds: string[]
  /** Los lugares que enseñaba la pantalla. */
  previousSpotIds?: string[]
  staffId: string
  /** De dónde vino (el MCP manda su `source` y su app). */
  procedencia?: Record<string, string>
}): Promise<{ id: string; spotIds: string[]; previousSpotIds: string[] }> {
  const { venueId, reservationId, spotIds } = args
  // Una reserva vive en una sola clase para siempre: su clase se puede leer antes de los candados.
  const vista = await prisma.reservation.findFirst({ where: { id: reservationId, venueId }, select: { classSessionId: true } })
  if (!vista) throw new NotFoundError('Reservación no encontrada')
  const { classSessionId } = vista
  if (!classSessionId) throw new BadRequestError('Solo una reserva de clase tiene lugar en el mapa')

  return withSerializableRetry(
    async tx => {
      const clase = await lockClassSession(tx, venueId, classSessionId)
      await tx.$queryRaw`SELECT id FROM "Reservation" WHERE id = ${reservationId} AND "venueId" = ${venueId} FOR UPDATE`
      const reserva = await tx.reservation.findFirst({ where: { id: reservationId, venueId } })
      if (!reserva) throw new NotFoundError('Reservación no encontrada')
      if (reserva.status === 'CANCELLED') throw await reservaCambiada(venueId, reservationId, tx)
      if (!['PENDING', 'CONFIRMED', 'CHECKED_IN'].includes(reserva.status) || clase.status !== 'SCHEDULED') {
        throw new BadRequestError('Esta reserva ya no se puede cambiar de lugar.')
      }
      const antes = reserva.spotIds
      if (mismos(antes, spotIds)) return { id: reserva.id, spotIds: antes, previousSpotIds: antes }
      if (args.previousSpotIds && !mismos(antes, args.previousSpotIds)) {
        throw new ConflictError('Alguien más ya le cambió el lugar. Revisa el de ahora y vuelve a elegir.', 'SPOTS_CHANGED', {
          spotIds: antes,
        })
      }

      // Está en la página del banco: si se le pierde la respuesta, su reintento se reconoce por los lugares que eligió (`mismoEnvio.service`).
      if (reserva.depositStatus === 'PENDING' && !reserva.depositRequestedAt) {
        throw new ConflictError(
          'Está terminando de pagar en línea. Cámbiale el lugar cuando su reserva quede pagada.',
          'ONLINE_PAYMENT_PENDING',
        )
      }

      const servicio = await tx.product.findFirst({ where: { id: clase.productId, venueId }, select: { layoutConfig: true } })
      const mapa = lugaresDelMapa(servicio?.layoutConfig)
      if (mapa.size === 0) throw new ConflictError('Esta clase ya no tiene mapa de lugares.', 'CLASS_WITHOUT_MAP')
      const n = reserva.partySize
      if (spotIds.length !== n) {
        throw new BadRequestError(
          `Elige ${n} ${n === 1 ? 'lugar' : 'lugares'}: la reserva es para ${n} ${n === 1 ? 'persona' : 'personas'}.`,
          'SPOT_COUNT_MISMATCH',
        )
      }
      exigirLugaresDistintos(spotIds)
      await exigirLugaresLibres(tx, { classSessionId, mapa, spotIds, menosLaReserva: reservationId })

      await tx.reservation.update({ where: { id: reservationId }, data: { spotIds } })
      const nombres = (ids: string[]) => ids.map(id => mapa.get(id) ?? id)
      await writeLegacyActivityAuditTx(tx, {
        staffId: args.staffId,
        venueId,
        action: 'RESERVATION_SPOT_CHANGED',
        entity: 'Reservation',
        entityId: reservationId,
        data: { confirmationCode: reserva.confirmationCode, from: nombres(antes), to: nombres(spotIds), ...args.procedencia },
      })
      return { id: reserva.id, spotIds, previousSpotIds: antes }
    },
    // Como el cambio de clase: el panel espera 15 s y luego relee; nunca se guarda después.
    { reintentarInterbloqueo: true, etiqueta: 'cambiarLugarEnLaClase', topeTotalMs: 10_000 },
  )
}
