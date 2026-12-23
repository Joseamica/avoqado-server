import { Prisma } from '@prisma/client'
import type { BloqueAceptado, CreateReservationInput } from '@/services/dashboard/reservation.dashboard.service'
import type { ReservationConfig } from '@/services/dashboard/reservationSettings.service'

/**
 * hz:ea4f509b:D7 — Lo que la clienta aceptó (`ReservationCheckout.solicitud`): la entrada de `createReservation` y su contexto. Lo
 * escribe la apertura de la cita por pagar y lo lee la creación de la cita pagada, que llama `createReservation` con lo mismo.
 */
export interface SolicitudDeCita {
  data: CreateReservationInput
  contexto: {
    paymentPolicyOverride: { deposits: ReservationConfig['deposits'] }
    cobroAceptado: Prisma.InputJsonValue
    windowSemantics?: 'base'
  }
}

/** En JSON las fechas viajan como ISO y lo `undefined` no se guarda. */
export const solicitudAJson = (s: SolicitudDeCita): Prisma.InputJsonValue => JSON.parse(JSON.stringify(s))

/** Al leer, `startsAt` y `endsAt` vuelven a ser `Date`. */
export function solicitudDeJson(json: Prisma.JsonValue): SolicitudDeCita {
  const s = json as unknown as SolicitudDeCita
  return { ...s, data: { ...s.data, startsAt: new Date(s.data.startsAt), endsAt: new Date(s.data.endsAt) } }
}

/** `ReservationCheckout.bloqueAceptado` ya se guarda con la forma de `BloqueAceptado` (fechas en ISO). */
export const bloqueDeJson = (json: Prisma.JsonValue): BloqueAceptado => json as unknown as BloqueAceptado
