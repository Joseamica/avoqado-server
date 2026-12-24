/**
 * hz:0e9fdf20:D1 · El anticipo que pide el personal para una cita ya agendada: la clienta lo paga desde su página y se le descuenta al
 * llegar. Sólo se pide lo que de verdad se le va a poder descontar: hasta lo que cobraría la cuenta de su llegada.
 */
import { randomUUID } from 'crypto'
import { Prisma, type Reservation } from '@prisma/client'
import { z } from 'zod'
import logger from '@/config/logger'
import type AppError from '@/errors/AppError'
import { BadRequestError, ConflictError, NotFoundError, ServiceUnavailableError } from '@/errors/AppError'
import { conPlazo } from '@/utils/conPlazo'
import prisma from '@/utils/prismaClient'
import { logAction } from '@/services/dashboard/activity-log.service'
import { reservaCambiada } from '@/services/dashboard/reservation.dashboard.service'
import { canVenueChargeOnline, resolveChargeableStripeMerchant } from '@/services/payments/ecommerceCapability'
import { getProvider } from '@/services/payments/provider-registry'
import {
  calculateApplicationFeeWithVAT,
  fromStripeAmount,
  getStripeChargeBoundsCents,
  toStripeAmount,
} from '@/services/payments/providers/money'
import { getVatRateBps } from '@/services/superadmin/platformSettings.service'
import { ligaDeLaReserva } from './avisosDeClase'
import { contactoDeLaReserva } from './contactoDeLaReserva'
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

/** Por qué no puede pagarlo, dicho para la CLIENTA. */
const PORQUE_NO_SE_PAGA: Record<Exclude<MotivoDeNoPagar, 'ALREADY_PAID'>, string> = {
  CANCELLED: 'Tu cita está cancelada: ya no hay anticipo que pagar.',
  NO_SHOW: 'La hora de tu cita ya pasó: ya no hay anticipo que pagar.',
  ARRIVED: 'El negocio ya registró tu llegada: lo que falte lo pagas ahí.',
  ENDED: 'Tu cita ya terminó: ya no hay anticipo que pagar.',
  NOT_REQUESTED: 'Esta cita no tiene un anticipo por pagar.',
  HAS_BILL: 'Tu cuenta ya está abierta: la pagas en el negocio.',
  ABOVE_TOTAL: 'El anticipo ya no coincide con lo que cobra tu cita. Pídele al negocio que lo corrija.',
  ONLINE_CHARGES_OFF: 'El negocio no está recibiendo pagos en línea por ahora. Puedes pagar al llegar.',
}
const noSePaga = (motivo: Exclude<MotivoDeNoPagar, 'ALREADY_PAID'>) =>
  new ConflictError(PORQUE_NO_SE_PAGA[motivo], 'DEPOSIT_NOT_PAYABLE', { motivo })
const noSePudoAbrir = () =>
  new ServiceUnavailableError('No pudimos abrir el pago. Intenta de nuevo en un momento', 'DEPOSIT_LINK_UNAVAILABLE')

type PagoDelAnticipo = { checkoutUrl: string } | { paid: true }

async function citaPorCobrar(venueId: string, reservationId: string) {
  const cita = await prisma.reservation.findFirst({
    where: { id: reservationId, venueId },
    include: { customer: { select: { phone: true, email: true } }, venue: { select: { name: true } } },
  })
  if (!cita) throw new NotFoundError('Reservacion no encontrada')
  return cita
}
type CitaPorCobrar = Awaited<ReturnType<typeof citaPorCobrar>>

/** Lo que ya hay: pagado, o la liga guardada que Stripe dice que sigue abierta. `null` = no hay ninguna que se pueda pagar: toca hacer otra. */
async function loQueYaHay(cita: CitaPorCobrar): Promise<PagoDelAnticipo | null> {
  const { motivo } = await depositPayable(cita)
  if (motivo === 'ALREADY_PAID') return { paid: true }
  if (motivo) throw noSePaga(motivo)
  const { checkoutSessionId, venueId, ecommerceMerchantId } = cita
  if (!checkoutSessionId) return null

  // Sin saber cómo va la guardada no se hace otra: podrían quedar dos que se pueden pagar.
  const comercio =
    ecommerceMerchantId &&
    (await prisma.ecommerceMerchant.findFirst({ where: { id: ecommerceMerchantId, venueId }, include: { provider: true } }))
  if (!comercio) throw noSePudoAbrir()
  const sesion = await conPlazo(getProvider(comercio).getPaymentStatus(comercio, checkoutSessionId), 5_000).catch(error => {
    logger.warn('[ANTICIPO DEL PERSONAL] No se supo cómo va la liga guardada', { reservationId: cita.id, venueId, err: error?.message })
    throw noSePudoAbrir()
  })
  if (sesion.pagado) {
    // El mismo aviso que manda la tarea de cada hora. Si falla, ella ya pagó: lo registran el aviso de Stripe o esa tarea.
    const { processStripeConnectWebhookEvent } = await import('@/services/payments/reservation-deposit-webhook.service')
    await processStripeConnectWebhookEvent({
      id: `reconciliation:${checkoutSessionId}:paid`,
      type: 'checkout.session.completed',
      account: comercio.providerMerchantId ?? undefined,
      livemode: false,
      data: { id: checkoutSessionId, payment_status: 'paid', payment_intent: sesion.paymentIntentId },
    }).catch(error =>
      logger.error('[ANTICIPO DEL PERSONAL] Pagado sin registrar', { reservationId: cita.id, venueId, checkoutSessionId, error }),
    )
    return { paid: true }
  }
  if (sesion.status === 'EXPIRED') return null
  if (sesion.status === 'PENDING' && sesion.url) return { checkoutUrl: sesion.url }
  throw noSePudoAbrir()
}

/** Hace otra liga y la entrega sólo si la cita que se leyó sigue igual al guardarla; si no, la vence y regresa `null`. */
async function ligaNueva(cita: CitaPorCobrar, regreso: { successUrl: string; cancelUrl: string }): Promise<PagoDelAnticipo | null> {
  const { id, venueId, depositAmount, depositRequestedAt, checkoutSessionId } = cita
  const comercio = await resolveChargeableStripeMerchant(venueId)
  if (!comercio) throw noSePaga('ONLINE_CHARGES_OFF')
  const amount = toStripeAmount(depositAmount!)
  const applicationFeeAmount = calculateApplicationFeeWithVAT(amount, comercio.platformFeeBps, await getVatRateBps())
  const vencer = async (sesion: string) => {
    const { vencerLaLiga } = await import('./citaPorPagar.service')
    await vencerLaLiga({ id, venueId, ecommerceMerchantId: comercio.id }, sesion)
  }
  const pedida = getProvider(comercio).createCheckoutSession(comercio, {
    amount,
    currency: 'mxn',
    applicationFeeAmount,
    ...regreso,
    expiresAt: new Date(Date.now() + 60 * 60_000),
    // Stripe rechaza la liga entera si el correo está mal escrito.
    customerEmail: z.string().email().safeParse(contactoDeLaReserva(cita).email).data,
    metadata: { type: 'reservation_deposit', reservationId: id, venueId, confirmationCode: cita.confirmationCode },
    description: `Reserva ${cita.venue.name}`,
    statementDescriptorSuffix: 'RESERVA',
    // Por intento y no por cita: con la misma llave Stripe regresaría la liga que ya venció.
    idempotencyKey: `reservation:${id}:staff-deposit:${randomUUID()}`,
    paymentMethodTypes: ['card'],
  })
  const liga = await conPlazo(pedida, 10_000).catch(error => {
    logger.error('[ANTICIPO DEL PERSONAL] No se pudo hacer la liga', { reservationId: id, venueId, error })
    // Si sólo tardó y nace después, se vence: nadie recibió su dirección y la cita no la conoce.
    void pedida.then(tardia => vencer(tardia.id)).catch(() => undefined)
    throw noSePudoAbrir()
  })

  let guardada = false
  try {
    guardada = await prisma.$transaction(async tx => {
      // Con la fila tomada nadie marca «Llegó», cancela ni le abre una cuenta mientras se revisa y se guarda.
      await tx.$queryRaw`SELECT id FROM "Reservation" WHERE id = ${id} AND "venueId" = ${venueId} FOR UPDATE`
      const hoy = await tx.reservation.findFirst({ where: { id, venueId } })
      if (!hoy || !(await depositPayable(hoy, tx, () => true)).ok) return false
      const { count } = await tx.reservation.updateMany({
        where: {
          id,
          venueId,
          status: { in: ['PENDING', 'CONFIRMED'] },
          endsAt: { gt: new Date() },
          depositStatus: 'PENDING',
          depositAmount,
          depositRequestedAt,
          checkoutSessionId,
        },
        data: { checkoutSessionId: liga.id, ecommerceMerchantId: comercio.id },
      })
      return count === 1
    })
  } catch (error) {
    logger.error('[ANTICIPO DEL PERSONAL] No se pudo guardar la liga', { reservationId: id, venueId, error })
    throw noSePudoAbrir()
  } finally {
    if (!guardada) await vencer(liga.id)
  }
  return guardada ? { checkoutUrl: liga.url } : null
}

/**
 * La liga para que la CLIENTA pague el anticipo que le pidió el personal: la misma mientras siga abierta, y otra sólo si ya no se puede
 * pagar ninguna (R5). Si otro toque ganó, se entrega la suya. La dirección de la que perdió no se le da a nadie.
 */
export async function ligaParaPagarElAnticipo(a: {
  venueId: string
  reservationId: string
  successUrl: string
  cancelUrl: string
}): Promise<PagoDelAnticipo> {
  const { venueId, reservationId, ...regreso } = a
  const cita = await citaPorCobrar(venueId, reservationId)
  const pago =
    (await loQueYaHay(cita)) ?? (await ligaNueva(cita, regreso)) ?? (await loQueYaHay(await citaPorCobrar(venueId, reservationId)))
  if (!pago) throw noSePudoAbrir()
  return pago
}
