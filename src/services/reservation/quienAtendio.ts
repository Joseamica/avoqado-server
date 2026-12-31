/**
 * hz:db4e970e:D1 · La clienta ya llegó y la atendió otra persona. Su cuenta nació a nombre de quien tenía la cita, y de ahí sale la
 * comisión al cobrarla: al corregir a la persona de la cita, la cuenta sin cobrar se va con ella.
 *
 * Lo ya cobrado no se mueve: su comisión nació con el cobro (Square y Fresha también cierran la cita cobrada).
 */
import { OrderStatus, PaymentStatus, type Prisma } from '@prisma/client'
import { BadRequestError } from '@/errors/AppError'
import { assignOrderWaiterInTransaction } from '@/services/tpv/table.tpv.service'
import { ALIVE_ORDER_EXCLUDED_STATUSES, cuentaUnidaDeLaLlegada } from './createOrderFromReservation'
import { etiquetaDeSuLlegadaDeshecha, marcasDeLaLlegada } from './reservationPrepaymentPredicates'

/** Los estados en que la cita ya pasó: la persona se corrige, no se agenda. */
export const CITA_YA_ATENDIDA = ['CHECKED_IN', 'COMPLETED']

/** Por qué ya no se cambia: su cuenta se cerró, o lo suyo se separó o se juntó en otra (ahí van cosas de varias personas). */
export interface PersonaFija {
  code: 'ORDER_CLOSED' | 'ORDER_SHARED'
  orderNumber: string
}

const TEXTO: Record<PersonaFija['code'], (cuenta: string) => string> = {
  ORDER_CLOSED: cuenta => `La cuenta ${cuenta} de esta cita ya se cerró: por eso ya no se cambia quién la atendió.`,
  ORDER_SHARED: cuenta => `Lo de esta cita se separó o se juntó en la cuenta ${cuenta}: por eso ya no se cambia quién la atendió.`,
}

type Cita = { venueId: string; reservationId: string }

async function cuentaDeLaCita(db: Pick<Prisma.TransactionClient, 'order'>, { venueId, reservationId }: Cita) {
  const compartidaCon = (orderNumber: string) => ({ fija: { code: 'ORDER_SHARED', orderNumber } satisfies PersonaFija, cuenta: null })
  const unida = await cuentaUnidaDeLaLlegada(db, { venueId, reservationId })
  if (unida?.destino) return compartidaCon(unida.destino.orderNumber)

  const suyas = marcasDeLaLlegada(reservationId)
  const viva = { venueId, status: { notIn: ALIVE_ORDER_EXCLUDED_STATUSES } }
  const compartida = await db.order.findFirst({
    where: {
      ...viva,
      OR: [
        // Lo suyo, en otra cuenta. La que soltó «Deshacer llegada» es historia: la llegada de ahora tiene la suya.
        {
          NOT: { tags: { has: etiquetaDeSuLlegadaDeshecha(reservationId) } },
          OR: [{ reservationId: null }, { reservationId: { not: reservationId } }],
          items: { some: { externalId: { in: suyas }, removedAt: null } },
        },
        // Lo de otra cita, en la suya.
        { reservationId, items: { some: { externalId: { startsWith: 'reserva:', notIn: suyas }, removedAt: null } } },
      ],
    },
    select: { orderNumber: true },
  })
  if (compartida) return compartidaCon(compartida.orderNumber)

  const cuenta = await db.order.findFirst({
    where: { ...viva, reservationId },
    select: { id: true, orderNumber: true, status: true, paymentStatus: true, servedById: true },
  })
  const cerrada =
    cuenta?.status === OrderStatus.COMPLETED ||
    cuenta?.paymentStatus === PaymentStatus.PAID ||
    cuenta?.paymentStatus === PaymentStatus.REFUNDED
  if (cuenta && cerrada) return { fija: { code: 'ORDER_CLOSED', orderNumber: cuenta.orderNumber } satisfies PersonaFija, cuenta: null }
  // Le juntaron una venta que no es de ninguna cita: sus renglones no traen marca.
  if (cuenta && (await db.order.findFirst({ where: { venueId, mergedIntoOrderId: cuenta.id }, select: { id: true } })))
    return compartidaCon(cuenta.orderNumber)
  return { fija: null, cuenta }
}

/** Para la ficha: por qué ya no se cambia a la persona de una cita que ya llegó; null si sí se puede. */
export const personaFijaDeLaCita = async (db: Pick<Prisma.TransactionClient, 'order'>, cita: Cita): Promise<PersonaFija | null> =>
  (await cuentaDeLaCita(db, cita)).fija

/**
 * Pasa la cuenta sin cobrar a la persona nueva («Asignar» de Mesas), en la transacción que cambia la cita. Devuelve la que cambió, para
 * avisar después de guardar; null si no hay cuenta o ya era suya. `repetido`: la cita ya la tenía (respuesta perdida), así que una cuenta
 * que ya no se puede mover no es un error.
 */
export async function pasarCuentaAQuienAtendio(tx: Prisma.TransactionClient, cita: Cita & { staffId: string; repetido: boolean }) {
  const { fija, cuenta } = await cuentaDeLaCita(tx, cita)
  if (fija && !cita.repetido) throw new BadRequestError(TEXTO[fija.code](fija.orderNumber), `RESERVATION_STAFF_${fija.code}`)
  if (!cuenta || cuenta.servedById === cita.staffId) return null
  return assignOrderWaiterInTransaction(tx, cita.venueId, cuenta.id, cita.staffId)
}
