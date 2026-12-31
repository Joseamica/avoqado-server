import { Prisma } from '@prisma/client'

/**
 * hz:ea4f509b:D7 — El apartado de una cita por pagar (`ReservationCheckout` ESPERANDO_PAGO) ocupa a su profesionista igual que una
 * cita pendiente, con su tiempo de preparación (su `endsAt` es el `blockedEndsAt` de la cita que nacerá al pagar).
 */
export const deUnaCitaPorPagar: Prisma.SlotHoldWhereInput = { reservationCheckout: { is: { status: 'ESPERANDO_PAGO' } } }
const deOtraCitaPorPagar = (checkoutId: string): Prisma.SlotHoldWhereInput => ({
  reservationCheckout: { is: { status: 'ESPERANDO_PAGO', id: { not: checkoutId } } },
})

/**
 * A4: los caminos que validan o borran un apartado sin ser la finalización de su cita por pagar (el apartado heredado del alta
 * pública, «soltar apartado») no tocan el de una cita por pagar: es de ella.
 */
export const noEsDeUnaCitaPorPagar: Prisma.SlotHoldWhereInput = { NOT: deUnaCitaPorPagar }

/**
 * ¿El bloque [startsAt, blockedEndsAt) de esta profesionista cruza el apartado vivo de una cita por pagar? Lo usa el choque final
 * de profesionista del alta y de la edición, junto al de las reservas. `excluirHoldId`: el apartado que consume esta misma alta.
 * `excluirCitaPorPagarId`: la finalización de esa cita por pagar nunca choca con su propio apartado, aunque lo intente sin él.
 * G2: la agenda de la profesionista es una para toda la organización (`assertOrganizationStaffAvailability`): cuentan los apartados
 * de pago de cualquier sucursal de la organización de `venueId`, no sólo los de ésta.
 */
export async function choqueConApartadoDePago(
  tx: Prisma.TransactionClient,
  a: {
    venueId: string
    staffId: string
    startsAt: Date
    blockedEndsAt: Date
    excluirHoldId?: string | null
    excluirCitaPorPagarId?: string
    ahora: Date
  },
): Promise<boolean> {
  const apartado = await tx.slotHold.findFirst({
    where: {
      venue: { organization: { venues: { some: { id: a.venueId } } } },
      staffId: a.staffId,
      expiresAt: { gt: a.ahora },
      startsAt: { lt: a.blockedEndsAt },
      endsAt: { gt: a.startsAt },
      ...(a.excluirHoldId ? { id: { not: a.excluirHoldId } } : {}),
      ...(a.excluirCitaPorPagarId ? deOtraCitaPorPagar(a.excluirCitaPorPagarId) : deUnaCitaPorPagar),
    },
    select: { id: true },
  })
  return Boolean(apartado)
}
