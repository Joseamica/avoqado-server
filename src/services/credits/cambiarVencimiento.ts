import { BadRequestError, ConflictError, NotFoundError } from '@/errors/AppError'
import { errorDePaquete } from '@/services/creditPacks/erroresDelPaquete'
import { usosVivos } from '@/services/credits/vigenciaDesdePrimeraClase'
import { exigirClienteVivo } from '@/services/customers/clienteVivo'
import { bloquearSaldosYComprasPorId } from '@/services/reservation/creditRedemption.service'
import { withSerializableRetry } from '@/utils/serializableRetry'
import { addCivilDays, firstInstantOfDay, venueDayKey } from '@/utils/venueDateKeys'

/** Un año mal tecleado («2207») no deja un paquete eterno. */
const TOPE_ANIOS = 5

function exigirQueExista(expiresOn: string): void {
  // «2027-02-30» pasa el formato y la aritmética la correría al 2 de marzo.
  if (addCivilDays(expiresOn, 0) !== expiresOn) throw new BadRequestError('Esa fecha no existe')
}

/** El instante en que vencería y si ya es ése (repetirlo siempre se puede). Una fecha imposible, pasada o eterna se rechaza. */
export function juzgarVencimiento(
  compra: { expiresAt: Date | null; daysFromFirstClass: number | null },
  expiresOn: string,
  timezone: string,
): { expiresAt: Date; yaEsEsa: boolean } {
  exigirQueExista(expiresOn)
  const expiresAt = new Date(firstInstantOfDay(addCivilDays(expiresOn, 1), timezone) - 1)
  const yaEsEsa = compra.expiresAt?.getTime() === expiresAt.getTime() && compra.daysFromFirstClass === null
  if (!yaEsEsa) {
    const hoy = venueDayKey(new Date(), timezone)
    if (expiresOn < hoy) throw new BadRequestError('La fecha de vencimiento no puede ser anterior a hoy')
    if (expiresOn > `${Number(hoy.slice(0, 4)) + TOPE_ANIOS}${hoy.slice(4)}`)
      throw new BadRequestError(`La fecha de vencimiento no puede pasar de ${TOPE_ANIOS} años`)
  }
  return { expiresAt, yaEsEsa }
}

export type CambioDeVencimiento = {
  /** `AAAA-MM-DD`: el último día que sirve, en la zona del negocio. */
  expiresOn: string
  reason: string
  /** El `updatedAt` de la compra que se veía al decidir. Si cambió desde entonces, no se pisa. */
  lastSeenUpdatedAt: Date
}

/**
 * hz:c222f6db:D2 (founder, 22-dic): un gerente corrige el día en que vence un paquete ya comprado. Sirve todo ese día.
 *
 * Con fecha puesta a mano la compra deja de contar desde su primera clase (`daysFromFirstClass = null`) y queda como un paquete normal que
 * vence ese día: así `recalcularVigencia`, el otro escritor de `expiresAt`, ya no la pisa. La fecha de compra no se toca: movería la venta de
 * día en los reportes. Las reservas posteriores a la fecha nueva se quedan; se contesta cuántas son.
 *
 * Repetir la petición con la fecha ya puesta contesta lo que quedó, sin otro renglón en la bitácora; y una vieja, que llega cuando la compra
 * ya cambió, se rechaza aunque la fecha haya vuelto a ser la que vio (`updatedAt` sólo avanza). Por eso no necesita llave.
 *
 * Con los candados del canje (saldos y después la compra): una reserva que se está pagando a la vez se ve en la cuenta o se rechaza por la
 * fecha nueva, nunca ninguna de las dos. Y SERIALIZABLE, como los cambios de horario: ésos leen la fecha del pase sin su candado.
 */
export async function cambiarVencimiento(
  venueId: string,
  purchaseId: string,
  { expiresOn, reason, lastSeenUpdatedAt }: CambioDeVencimiento,
  staffId: string,
  procedencia: Record<string, string> = {},
) {
  exigirQueExista(expiresOn)
  return withSerializableRetry(
    async tx => {
      const vista = await tx.creditPackPurchase.findFirst({
        where: { id: purchaseId, venueId },
        select: { customerId: true, itemBalances: { select: { id: true } } },
      })
      if (!vista) throw new NotFoundError('Compra no encontrada')
      // La ficha primero, como la baja del cliente: o ella espera y ve el paquete vigente, o aquí se ve que ya no está viva (revivir su
      // paquete le dejaría saldo a nadie).
      await exigirClienteVivo(tx, venueId, vista.customerId)
      await bloquearSaldosYComprasPorId(
        tx,
        vista.itemBalances.map(s => s.id),
      )
      const compra = await tx.creditPackPurchase.findFirst({
        where: { id: purchaseId, venueId },
        select: {
          status: true,
          customerId: true,
          expiresAt: true,
          daysFromFirstClass: true,
          updatedAt: true,
          venue: { select: { timezone: true } },
        },
      })
      if (!compra) throw new NotFoundError('Compra no encontrada')
      if (compra.status === 'REFUNDED') throw errorDePaquete('PACK_ALREADY_REFUNDED')

      const { timezone } = compra.venue
      // «Hoy» se mira ya con los candados: esperar pudo cruzar la medianoche.
      const { expiresAt, yaEsEsa } = juzgarVencimiento(compra, expiresOn, timezone)
      let { updatedAt } = compra
      if (!yaEsEsa) {
        if (compra.updatedAt.getTime() !== lastSeenUpdatedAt.getTime())
          throw new ConflictError(
            'Este paquete cambió mientras lo editabas. Revisa la fecha de ahora y vuelve a intentar.',
            'CREDIT_PACK_EXPIRATION_CHANGED',
          )
        updatedAt = (
          await tx.creditPackPurchase.update({
            where: { id: purchaseId },
            data: { expiresAt, daysFromFirstClass: null },
            select: { updatedAt: true },
          })
        ).updatedAt
        await tx.activityLog.create({
          data: {
            venueId,
            staffId,
            action: 'CREDIT_PACK_EXPIRATION_CHANGED',
            entity: 'CreditPackPurchase',
            entityId: purchaseId,
            data: {
              reason,
              customerId: compra.customerId,
              from: compra.expiresAt?.toISOString() ?? null,
              to: expiresAt.toISOString(),
              ...(compra.daysFromFirstClass !== null ? { fromDaysFromFirstClass: compra.daysFromFirstClass } : {}),
              ...procedencia,
            },
          },
        })
      }

      // Una cancelación sin devolución sigue siendo un crédito usado: aquí sólo cuentan las que todavía ocupan su lugar.
      const despues = ((await usosVivos(tx, [purchaseId])).get(purchaseId) ?? []).flatMap(u =>
        u.reservationId && u.hora > expiresAt ? [u.reservationId] : [],
      )
      const reservationsAfter = await tx.reservation.count({
        where: { id: { in: despues }, status: { in: ['PENDING', 'CONFIRMED', 'CHECKED_IN'] } },
      })
      return { id: purchaseId, expiresAt, daysFromFirstClass: null, updatedAt, reservationsAfter }
    },
    { reintentarInterbloqueo: true, etiqueta: 'cambiarVencimiento' },
  )
}
