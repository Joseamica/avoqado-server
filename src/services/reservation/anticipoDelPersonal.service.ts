/**
 * hz:0e9fdf20:D1 · El anticipo que pide el personal para una cita ya agendada: la clienta lo paga desde su página y se le descuenta al
 * llegar. Sólo se pide lo que de verdad se le va a poder descontar: hasta lo que cobraría la cuenta de su llegada.
 */
import { Prisma, type Reservation } from '@prisma/client'
import type AppError from '@/errors/AppError'
import { BadRequestError, ConflictError, NotFoundError } from '@/errors/AppError'
import prisma from '@/utils/prismaClient'
import { logAction } from '@/services/dashboard/activity-log.service'
import { reservaCambiada } from '@/services/dashboard/reservation.dashboard.service'
import { canVenueChargeOnline } from '@/services/payments/ecommerceCapability'
import { fromStripeAmount, getStripeChargeBoundsCents } from '@/services/payments/providers/money'
import { ligaDeLaReserva } from './avisosDeClase'
import { rechazoPorLaCuentaDeLaCita } from './createOrderFromReservation'
import { totalDeLaLlegada } from './cuentaDeLaLlegada'
import { laCitaEsta } from './estadoDeCita'
import { creditosDeLaReserva } from './loYaPagadoDeLaReserva'

const enPesos = (d: Prisma.Decimal) =>
  `$${d.toNumber().toLocaleString('es-MX', { minimumFractionDigits: d.isInteger() ? 0 : 2, maximumFractionDigits: 2 })}`

const topesDelCobro = () => {
  const { min, max } = getStripeChargeBoundsCents()
  return { min: fromStripeAmount(min), max: fromStripeAmount(max) }
}

type Revision = { rechazo: AppError; total: null } | { rechazo: null; total: Prisma.Decimal }

/** ¿A esta cita se le puede pedir un anticipo? El primer motivo por el que no o, si sí, lo que cobraría su llegada. La usan pedir y la ficha. */
async function revisarCita(
  tx: Prisma.TransactionClient,
  { venueId, reservationId, cobraEnLinea }: { venueId: string; reservationId: string; cobraEnLinea: () => boolean | Promise<boolean> },
): Promise<Revision> {
  const no = (rechazo: AppError): Revision => ({ rechazo, total: null })
  const cita = await tx.reservation.findFirst({
    where: { id: reservationId, venueId },
    select: {
      status: true,
      endsAt: true,
      changedToReservationId: true,
      depositAmount: true,
      depositStatus: true,
      depositRequestedAt: true,
      refundStatus: true,
      aggregatorBooking: { select: { id: true } },
    },
  })
  if (!cita) return no(new NotFoundError('Reservacion no encontrada'))
  if (cita.changedToReservationId) return no(await reservaCambiada(venueId, reservationId, tx))
  if (cita.status !== 'PENDING' && cita.status !== 'CONFIRMED')
    return no(
      new BadRequestError(`No se puede pedir un anticipo: ${laCitaEsta(cita.status)}.`, 'RESERVATION_INVALID_TRANSITION', {
        status: cita.status,
      }),
    )
  // Sin `status` en los detalles: el panel lo leería como «ya está confirmada», que no es el motivo (hz:0e9fdf20:D1).
  if (cita.endsAt <= new Date())
    return no(new BadRequestError('No se puede pedir un anticipo: la cita ya terminó.', 'RESERVATION_INVALID_TRANSITION'))
  if (cita.refundStatus)
    return no(new ConflictError('Ya se devolvió un anticipo de esta cita. Para pedir otro, agenda una nueva.', 'DEPOSIT_ALREADY_REFUNDED'))
  if (cita.depositStatus || cita.depositAmount) {
    const cuanto = cita.depositAmount ? ` de ${enPesos(cita.depositAmount)}` : ''
    return no(
      new ConflictError(
        cita.depositRequestedAt
          ? `Ya se pidió un anticipo${cuanto} para esta cita.`
          : 'Esta cita ya trae el cobro que se definió al reservar.',
        'DEPOSIT_ALREADY_REQUESTED',
      ),
    )
  }
  const porSuCuenta = await rechazoPorLaCuentaDeLaCita(tx, { reservationId, venueId })
  if (porSuCuenta) return no(porSuCuenta)
  if (!(await cobraEnLinea()))
    return no(new BadRequestError('Para pedir anticipos conecta tus cobros en línea.', 'DEPOSIT_ONLINE_CHARGES_REQUIRED'))

  const total = await totalDeLaLlegada(tx, { venueId, reservationId })
  const { min } = topesDelCobro()
  if (!total || total.lt(min)) {
    let porque = 'Agrega un servicio con precio a la cita para poder descontarle el anticipo.'
    if (cita.aggregatorBooking) porque = 'Esta reserva viene de un pase, como TotalPass o Wellhub: no se le puede pedir anticipo.'
    else if (total?.gt(0)) porque = `Esta cita cobra ${enPesos(total)} y el anticipo más chico es de ${enPesos(min)}.`
    else if (total && (await creditosDeLaReserva(tx, { venueId, reservationId })).size) porque = 'Esta cita ya está pagada con su paquete.'
    return no(new BadRequestError(porque, 'DEPOSIT_NOT_DEDUCTIBLE'))
  }
  return { rechazo: null, total }
}

/** Guarda el anticipo pedido y regresa la cita guardada con su liga: quien la pidió la contesta aunque la relectura falle. */
export async function pedirAnticipo(a: { venueId: string; reservationId: string; amount: Prisma.Decimal; staffId: string }) {
  const { venueId, reservationId, amount, staffId } = a
  const cobraEnLinea = await canVenueChargeOnline(venueId)

  const { venue, ...guardada } = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "Reservation" WHERE id = ${reservationId} AND "venueId" = ${venueId} FOR UPDATE`
    const revision = await revisarCita(tx, { venueId, reservationId, cobraEnLinea: () => cobraEnLinea })
    if (revision.rechazo) throw revision.rechazo
    if (amount.gt(revision.total))
      throw new BadRequestError(
        `El anticipo no puede pasar de ${enPesos(revision.total)}, que es lo que va a cobrar la cita.`,
        'DEPOSIT_ABOVE_TOTAL',
      )
    const { min, max } = topesDelCobro()
    if (!(amount.gte(min) && amount.lte(max) && amount.decimalPlaces() <= 2))
      throw new BadRequestError(
        `El anticipo debe ser de ${enPesos(min)} a ${enPesos(max)}, con hasta 2 decimales.`,
        'CARD_AMOUNT_OUT_OF_RANGE',
        { minAmount: min.toFixed(2), maxAmount: max.toFixed(2) },
      )
    return tx.reservation.update({
      where: { id: reservationId },
      data: { depositAmount: amount, depositStatus: 'PENDING', depositRequestedAt: new Date() },
      include: { venue: { select: { slug: true } } },
    })
  })

  void logAction({
    staffId,
    venueId,
    action: 'RESERVATION_DEPOSIT_REQUESTED',
    entity: 'Reservation',
    entityId: reservationId,
    data: { confirmationCode: guardada.confirmationCode, amount: amount.toFixed(2) },
  })
  return { ...guardada, depositPayUrl: ligaDeLaReserva(venue.slug, guardada.cancelSecret) }
}

type CitaConAnticipo = Pick<Reservation, 'id' | 'venueId' | 'status' | 'endsAt' | 'depositAmount' | 'depositStatus' | 'depositRequestedAt'>
export type MotivoDeNoPagar =
  | 'CANCELLED'
  | 'NO_SHOW'
  | 'ARRIVED'
  | 'ENDED'
  | 'NOT_REQUESTED'
  | 'ALREADY_PAID'
  | 'HAS_BILL'
  | 'ABOVE_TOTAL'
  | 'ONLINE_CHARGES_OFF'

/**
 * ¿La clienta puede pagar AHORA el anticipo que le pidió el personal? El primer motivo por el que no: la cita, el anticipo, su cuenta y al
 * final el cobro en línea. La contestan igual la página de la cita, la ficha del panel y la ruta que cobra (R11).
 */
export async function depositPayable(
  cita: CitaConAnticipo,
  tx: Prisma.TransactionClient = prisma,
  cobraEnLinea: () => boolean | Promise<boolean> = () => canVenueChargeOnline(cita.venueId),
): Promise<{ ok: true; motivo: null } | { ok: false; motivo: MotivoDeNoPagar }> {
  const no = (motivo: MotivoDeNoPagar) => ({ ok: false as const, motivo })
  if (cita.status === 'CANCELLED' || cita.status === 'NO_SHOW') return no(cita.status)
  if (cita.status !== 'PENDING' && cita.status !== 'CONFIRMED') return no('ARRIVED')
  if (cita.endsAt <= new Date()) return no('ENDED')
  if (!cita.depositRequestedAt || !cita.depositAmount) return no('NOT_REQUESTED')
  if (cita.depositStatus === 'PAID' || cita.depositStatus === 'FORFEITED' || cita.depositStatus === 'DISPUTED') return no('ALREADY_PAID')
  if (cita.depositStatus !== 'PENDING') return no('NOT_REQUESTED')

  const llave = { venueId: cita.venueId, reservationId: cita.id }
  if (await rechazoPorLaCuentaDeLaCita(tx, llave)) return no('HAS_BILL')
  const total = await totalDeLaLlegada(tx, llave)
  if (!total || cita.depositAmount.gt(total)) return no('ABOVE_TOTAL')
  if (!(await cobraEnLinea())) return no('ONLINE_CHARGES_OFF')
  return { ok: true, motivo: null }
}

/** Lo del anticipo que enseña la ficha: la liga de la clienta mientras lo pueda pagar, y si se le puede pedir uno, hasta cuánto o por qué no. */
export async function anticipoEnLaFicha(cita: CitaConAnticipo & Pick<Reservation, 'cancelSecret'>) {
  const { venueId } = cita
  const { rechazo, total } = await revisarCita(prisma, {
    venueId,
    reservationId: cita.id,
    cobraEnLinea: () => canVenueChargeOnline(venueId),
  })
  const pagable = await depositPayable(cita)
  const venue = pagable.ok ? await prisma.venue.findUnique({ where: { id: venueId }, select: { slug: true } }) : null
  return {
    depositPayUrl: venue ? ligaDeLaReserva(venue.slug, cita.cancelSecret) : null,
    depositPayable: pagable,
    depositRequestable: {
      ok: !rechazo,
      motivo: rechazo?.message ?? null,
      max: total && Prisma.Decimal.min(total, topesDelCobro().max),
    },
  }
}
