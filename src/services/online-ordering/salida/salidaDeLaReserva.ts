import type { ClassSessionStatus, Prisma, ReservationStatus } from '@prisma/client'
import { leerReservaDeHoy } from '@/services/reservation/createOrderFromReservation'

/** Shake al salir (hz:a5bfc2b4:D1): la clase de HOY de una reserva. `salida` = `ClassSession.endsAt`, leída cada vez, nunca guardada. */
export interface SalidaDeReserva {
  reservaDeHoyId: string
  customerId: string | null
  reservaStatus: ReservationStatus
  classSessionId: string
  clase: string
  claseStatus: ClassSessionStatus
  empieza: Date
  salida: Date
}

/**
 * La salida de una reserva, por su id o por su código (único por negocio); si la clienta cambió de clase, la de la reserva de hoy. `db`:
 * el cliente raíz o una transacción. `null` si no existe en ese negocio o no es de clase. No dice de quién es ni si la clase sigue en
 * pie: eso lo mira quien pregunta (`customerId`, `claseEnPie`).
 */
export async function leerSalida(
  db: Prisma.TransactionClient,
  p: { venueId: string; reservaId: string } | { venueId: string; confirmationCode: string },
): Promise<SalidaDeReserva | null> {
  const { venueId } = p
  let reservationId: string | undefined
  if ('reservaId' in p) reservationId = p.reservaId
  else {
    const delCodigo = await db.reservation.findUnique({
      where: { venueId_confirmationCode: { venueId, confirmationCode: p.confirmationCode } },
      select: { id: true },
    })
    reservationId = delCodigo?.id
  }
  if (!reservationId) return null

  const r = await db.reservation.findFirst({
    where: { id: await leerReservaDeHoy(db, { reservationId, venueId }), venueId, classSession: { venueId } },
    select: {
      id: true,
      customerId: true,
      status: true,
      changedToReservationId: true,
      classSession: { select: { id: true, status: true, startsAt: true, endsAt: true, product: { select: { name: true } } } },
    },
  })
  if (!r?.classSession) return null
  // Cambió de clase entre las dos lecturas: la que se leyó ya es la vieja (cancelada).
  if (r.changedToReservationId) return leerSalida(db, { venueId, reservaId: r.id })

  const { classSession: sesion } = r
  return {
    reservaDeHoyId: r.id,
    customerId: r.customerId,
    reservaStatus: r.status,
    classSessionId: sesion.id,
    clase: sesion.product.name,
    claseStatus: sesion.status,
    empieza: sesion.startsAt,
    salida: sesion.endsAt,
  }
}

/** La clase sigue en pie: sesión `SCHEDULED` y reserva sin cancelar. `NO_SHOW` cuenta: pagar en persona prueba que llegó. */
export const claseEnPie = (s: SalidaDeReserva): boolean => s.claseStatus === 'SCHEDULED' && s.reservaStatus !== 'CANCELLED'
