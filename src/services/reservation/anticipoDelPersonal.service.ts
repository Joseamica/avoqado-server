// hz:0e9fdf20:D1: sólo se pide lo que de verdad se le va a poder descontar a la clienta: hasta lo que cobraría la cuenta de su llegada.
import { randomUUID } from 'crypto'
import { type CashDrawerEvent, Prisma, type Reservation } from '@prisma/client'
import { es } from 'date-fns/locale'
import { formatInTimeZone } from 'date-fns-tz'
import logger from '@/config/logger'
import type AppError from '@/errors/AppError'
import { BadRequestError, ConflictError, NotFoundError } from '@/errors/AppError'
import { conPlazo } from '@/utils/conPlazo'
import { venueEndOfDay, venueStartOfDay } from '@/utils/datetime'
import { canonicalPhoneE164, phonesMatch } from '@/utils/phone'
import prisma from '@/utils/prismaClient'
import { withDeadlockRetry, type TxConReintento } from '@/utils/serializableRetry'
import { logAction } from '@/services/dashboard/activity-log.service'
import { reservaCambiada } from '@/services/dashboard/reservation.dashboard.service'
import { getReservationSettings } from '@/services/dashboard/reservationSettings.service'
import { devolucionPedida } from '@/services/payments/devolucionDelDeposito'
import { canVenueChargeOnline, resolveChargeableStripeMerchant } from '@/services/payments/ecommerceCapability'
import { getProvider } from '@/services/payments/provider-registry'
import { fromStripeAmount, getStripeChargeBoundsCents } from '@/services/payments/providers/money'
import { esVentaCerrada, PAGO_PARA_SALDO_SELECT, saldoPorCobrar } from '@/services/shared/orderBalance'
import { ORDER_LOCK_WAIT_BUDGET } from '@/services/shared/paymentShiftClaim'
import { sendPaymentLinkShareWhatsApp } from '@/services/whatsapp.service'
import { sanitizeTemplateVar } from '@/utils/whatsappSanitize'
import { avisarDecisionDelDeposito, ligaDeLaReserva } from './avisosDeClase'
import {
  DEVUELTO,
  loQueRegistroEsteToque,
  type EnLaCaja,
  quienLoRegistro,
  RECIBIDO,
  registrarEnLaCajaEnTx,
  sigueEnLaCaja,
  yaSeRegistro,
} from './anticipoEnLaCaja'
import { CONTACTO_DE_LA_FICHA, contactoDeLaReserva } from './contactoDeLaReserva'
import type { CheckInCommand } from './checkIn.service'
import { cuentaVivaDeLaLlegada, rechazoPorLaCuentaDeLaCita } from './createOrderFromReservation'
import { topeDelAnticipo, totalDeLaLlegada } from './cuentaDeLaLlegada'
import {
  decidirDeposito,
  devolverONo,
  opcionesAlCancelar,
  sigueParaDevolver,
  trasDecidir,
  type DecisionDelDeposito,
} from './decisionDelDeposito'
import { laCitaEsta } from './estadoDeCita'
import { noSePudoAbrir, pedirLiga } from './ligaDePago'
import { creditosDeLaReserva } from './loYaPagadoDeLaReserva'
import { politicaConQueReservo } from './politicaConQueReservo'
import { politicaDeCancelacionDeLaReserva } from './politicaTrasCambioDelEstudio'
import {
  depositoSinDecidir,
  enPesos,
  loPidioElPersonal,
  palabraDelDeposito,
  revisarRespuesta,
  whereCuentaQueLoDescuenta,
  whereDepositoSinDecidir,
  yaContestaron,
} from './preguntaDelAnticipo'
import { reservationServiceIds, resolveServicesMany } from './reservation-services.resolver'
import { SE_OFRECE_PEDIR_ANTICIPO } from './seOfrecePedirAnticipo'
import { COMO_LO_DEJO, isReservationPrepaymentTenderKind, whereCuentaNoAnuladaPorElDeshacer } from './reservationPrepaymentPredicates'

const topesDelCobro = () => {
  const { min, max } = getStripeChargeBoundsCents()
  return { min: fromStripeAmount(min), max: fromStripeAmount(max) }
}

const UN_CENTAVO = new Prisma.Decimal('0.01')

type Revision = { rechazo: AppError; total: null } | { rechazo: null; total: Prisma.Decimal }

/**
 * ¿Se le puede pedir un anticipo a esta cita? `enLaCaja` (hz:0e9fdf20:D24): lo va a dejar en el negocio, así que no hace falta cobrar en
 * línea ni aplican los topes de Stripe, y también vale el que se le pidió y no ha pagado, o la cita que quedó de pagar todo en el local.
 */
export async function revisarCita(
  tx: Prisma.TransactionClient,
  {
    venueId,
    reservationId,
    cobraEnLinea,
    enLaCaja = false,
  }: { venueId: string; reservationId: string; cobraEnLinea: () => boolean | Promise<boolean>; enLaCaja?: boolean },
): Promise<Revision> {
  const no = (rechazo: AppError): Revision => ({ rechazo, total: null })
  const cita = await tx.reservation.findFirst({
    where: { id: reservationId, venueId },
    select: {
      status: true,
      endsAt: true,
      changedToReservationId: true,
      classSessionId: true,
      depositAmount: true,
      depositStatus: true,
      depositRequestedAt: true,
      refundStatus: true,
      aggregatorBooking: { select: { id: true } },
    },
  })
  if (!cita) return no(new NotFoundError('Reservación no encontrada'))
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
  // hz:0e9fdf20:D5: `REFUNDED` sin devolución nuestra es el banco, que se lo regresó por un reclamo.
  if (cita.depositStatus === 'REFUNDED')
    return no(
      new ConflictError(
        'El banco le regresó al cliente el anticipo de esta cita: cóbrale completo cuando llegue.',
        'DEPOSIT_ALREADY_REFUNDED',
      ),
    )
  if (enLaCaja && cita.classSessionId)
    return no(new BadRequestError('El anticipo de una clase no se deja en la caja: se paga al reservarla.', 'DEPOSIT_NOT_DEDUCTIBLE'))
  // Le falta pagar el que pidió el personal, o quedó de pagar todo en el local (importe sin estado): lo puede dejar en la caja.
  const loPuedeDejar = enLaCaja && (loPidioElPersonal(cita) ? cita.depositStatus === 'PENDING' : !cita.depositStatus)
  if ((cita.depositStatus || cita.depositAmount) && !loPuedeDejar) {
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

  const total = await topeDelAnticipo(tx, { venueId, reservationId })
  const min = enLaCaja ? UN_CENTAVO : topesDelCobro().min
  if (!total || total.lt(min)) {
    let porque = 'Agrega un servicio con precio a la cita para poder descontarle el anticipo.'
    if (cita.aggregatorBooking) porque = 'Esta reserva viene de un pase, como TotalPass o Wellhub: no se le puede pedir anticipo.'
    else if (total?.gt(0)) porque = `Esta cita cobra ${enPesos(total)} y el anticipo más chico es de ${enPesos(min)}.`
    else if (total && (await creditosDeLaReserva(tx, { venueId, reservationId })).size) porque = 'Esta cita ya está pagada con su paquete.'
    return no(new BadRequestError(porque, 'DEPOSIT_NOT_DEDUCTIBLE'))
  }
  return { rechazo: null, total }
}

/** Cómo entró la operación (el MCP): va al final de los datos de su bitácora. */
type Procedencia = Record<string, string>

export async function pedirEnTx(
  tx: Prisma.TransactionClient,
  { venueId, reservationId, amount }: { venueId: string; reservationId: string; amount: Prisma.Decimal },
  cobraEnLinea: boolean,
) {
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
}

export async function pedirAnticipo(a: {
  venueId: string
  reservationId: string
  amount: Prisma.Decimal
  staffId: string
  procedencia?: Procedencia
}) {
  const { venueId, reservationId, amount, staffId } = a
  const cobraEnLinea = await canVenueChargeOnline(venueId)
  const { venue, ...guardada } = await prisma.$transaction(tx => pedirEnTx(tx, a, cobraEnLinea))

  void logAction({
    staffId,
    venueId,
    action: 'RESERVATION_DEPOSIT_REQUESTED',
    entity: 'Reservation',
    entityId: reservationId,
    data: { confirmationCode: guardada.confirmationCode, amount: amount.toFixed(2), ...a.procedencia },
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
  const total = await topeDelAnticipo(tx, llave)
  if (!total || cita.depositAmount.gt(total)) return no('ABOVE_TOTAL')
  if (!(await cobraEnLinea())) return no('ONLINE_CHARGES_OFF')
  return { ok: true, motivo: null }
}

export const todaviaNoEsElDia = () => new ConflictError('Todavía no es el día de la cita.', 'DEPOSIT_QUESTION_NOT_OPEN')
/**
 * hz:0e9fdf20:D5: ese dinero lo tiene el banco, o ya se lo regresó al cliente: se dice por qué, con el código que cada botón ya conoce.
 * Va antes que `depositSettledAt`: el reclamo borra la devolución, y «Le cobramos todo» se leería como «sólo lo que faltaba».
 */
function loTieneElBanco(cita: Pick<Reservation, 'depositStatus' | 'refundStatus'>, codigo: string) {
  const dice =
    cita.depositStatus === 'DISPUTED'
      ? 'El cliente reclamó este pago a su banco'
      : cita.depositStatus === 'REFUNDED' && !cita.refundStatus && 'El banco le regresó este pago al cliente'
  return dice ? new ConflictError(`${dice}: ya no se decide desde aquí.`, codigo) : null
}
export const nadaPorContestar = (cita: Pick<Reservation, 'depositRequestedAt' | 'depositStatus' | 'refundStatus'>) =>
  loTieneElBanco(cita, 'DEPOSIT_QUESTION_NOT_OPEN') ??
  new ConflictError(`Esta cita no tiene un ${palabraDelDeposito(cita)} pagado por contestar.`, 'DEPOSIT_QUESTION_NOT_OPEN')
/** Desde cuándo se pregunta: las 00:00 del día de la cita en la hora del negocio. */
async function inicioDeLaPregunta(
  db: Pick<Prisma.TransactionClient, 'venue'>,
  { venueId, startsAt }: Pick<Reservation, 'venueId' | 'startsAt'>,
) {
  const venue = await db.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
  return venueStartOfDay(venue?.timezone, startsAt)
}

/** Lo que hoy se puede contestar sobre lo que el CLIENTE pagó en línea. Sólo lo que el servidor va a aceptar (hz:0e9fdf20:D4). */
export interface DepositDecision {
  amount: Prisma.Decimal
  /** Vacío: hoy no hay nada que preguntar. */
  options: Array<'NOT_CHARGED' | 'CHARGED_REMAINDER' | 'CHARGED_ALL' | 'NO_SHOW' | DecisionDelDeposito>
  /** Qué pasa con el dinero si la cancelan ahora. `null`: ya no se puede cancelar. */
  onCancel: 'REFUND' | 'ASK' | null
  /** Vacío, salvo con `onCancel: 'ASK'`. */
  cancelOptions: DecisionDelDeposito[]
  /** Qué se contesta al marcarla «No se presentó». Vacío: se marca sin preguntar, o ya no se puede marcar (lo de una ya marcada va en `options`). */
  noShowOptions: Array<'REFUND' | 'KEEP'>
}

/**
 * hz:0e9fdf20:D4 · `depositDecision`, y `depositQuestion` («¿Qué pasó en la caja?», D1) para las apps que todavía no la conocen. La caja se
 * pregunta desde el día de la cita, en la hora del negocio. `depositQuestion` no sale en «No asistió» ni cancelada, ni con lo pagado al
 * reservar si no hay servicio que descontar: esas apps ofrecerían ahí respuestas falsas.
 */
async function loQueSePregunta(cita: Reservation) {
  const { id, venueId, status, startsAt, cancelledAt, classSessionId, depositAmount: amount, depositProcessorRef } = cita
  const nada = { depositDecision: null, depositQuestion: null }
  if (!amount || cita.depositStatus !== 'PAID' || cita.refundStatus || cita.depositSettledAt) return nada
  const llave = { venueId, reservationId: id }
  const viva = status === 'PENDING' || status === 'CONFIRMED'
  const sinDecidir = await depositoSinDecidir(prisma, llave)
  // Quien pagó todo no tiene nada que contestar mientras no llega, pero cancelarla sí mueve su dinero.
  if (!sinDecidir && !viva) return nada

  const ahora = new Date()
  const since = await inicioDeLaPregunta(prisma, { venueId, startsAt })
  // «Sí vino» no se puede contestar si el negocio canceló su clase.
  const sinClase =
    (status === 'NO_SHOW' || status === 'CANCELLED') &&
    classSessionId != null &&
    (await prisma.classSession.count({ where: { id: classSessionId, venueId, status: 'CANCELLED' } })) > 0
  const seCobra = sinDecidir && status !== 'CANCELLED' && !sinClase && since <= ahora
  const hayQueDescontar = seCobra && !!(await totalDeLaLlegada(prisma, llave))?.gt(0)
  const cuenta = seCobra ? await cuentaVivaDeLaLlegada(prisma, llave) : null
  // «Todavía no le cobramos» abre su cuenta con el depósito descontado. Ya no puede si tiene otra, si se juntó con una que se canceló o,
  // cuando ya llegó, si tuvo una y se canceló: no se reabre.
  const seLeAbre =
    hayQueDescontar &&
    status !== 'COMPLETED' &&
    !cuenta &&
    !(await prisma.order.findFirst({
      where: {
        reservationId: id,
        venueId,
        OR: [{ mergedIntoOrderId: { not: null } }, ...(status === 'CHECKED_IN' ? [whereCuentaNoAnuladaPorElDeshacer] : [])],
      },
      select: { id: true },
    }))
  const options: DepositDecision['options'] = []
  if (status === 'NO_SHOW' || status === 'CANCELLED') options.push(...devolverONo(cita))
  if (status === 'CANCELLED' && !sinClase && cancelledAt && startsAt <= cancelledAt) options.push('SETTLED')
  if (seLeAbre) options.push('NOT_CHARGED')
  if (seCobra) options.push('CHARGED_REMAINDER')
  if (seCobra && depositProcessorRef) options.push('CHARGED_ALL')
  if (seCobra && viva) options.push('NO_SHOW')

  // hz:0e9fdf20:D24: lo que se dejó en la caja no se decide al cancelar ni al marcarla: queda por decidir y se devuelve ahí.
  const seDecideAntes = viva && !cita.depositPaidWith
  const suya = seDecideAntes ? politicaConQueReservo(await getReservationSettings(venueId, undefined, true), cita) : null
  const cancelOptions = suya ? opcionesAlCancelar(cita, politicaDeCancelacionDeLaReserva(suya, cita, ahora), ahora) : []
  const depositDecision: DepositDecision = {
    amount,
    options,
    onCancel: seDecideAntes ? (cancelOptions.length ? 'ASK' : 'REFUND') : null,
    cancelOptions,
    noShowOptions: seDecideAntes && sinDecidir ? devolverONo(cita) : [],
  }
  if (!seCobra || status === 'NO_SHOW' || !(hayQueDescontar || loPidioElPersonal(cita))) return { depositDecision, depositQuestion: null }
  const orderWithoutDeposit = cuenta
    ? await prisma.order.findFirst({ where: { id: cuenta, venueId }, select: { id: true, orderNumber: true } })
    : null
  return { depositDecision, depositQuestion: { amount, since, orderWithoutDeposit } }
}

export const depositDecisionDe = async (cita: Reservation): Promise<DepositDecision | null> => (await loQueSePregunta(cita)).depositDecision

export async function anticipoEnLaFicha(cita: Reservation) {
  const { venueId } = cita
  const { rechazo, total } = await revisarCita(prisma, {
    venueId,
    reservationId: cita.id,
    cobraEnLinea: () => canVenueChargeOnline(venueId),
  })
  const pagable = await depositPayable(cita)
  const venue = pagable.ok ? await prisma.venue.findUnique({ where: { id: venueId }, select: { slug: true } }) : null
  const topes = topesDelCobro()
  const pregunta = await loQueSePregunta(cita)
  const enLaCaja = await revisarCita(prisma, { venueId, reservationId: cita.id, cobraEnLinea: () => true, enLaCaja: true })
  return {
    depositPayUrl: venue ? ligaDeLaReserva(venue.slug, cita.cancelSecret) : null,
    depositPayable: pagable,
    depositRequestable: {
      offered: SE_OFRECE_PEDIR_ANTICIPO,
      ok: !rechazo,
      motivo: rechazo?.message ?? null,
      code: rechazo?.code ?? null,
      min: total && topes.min,
      max: total && Prisma.Decimal.min(total, topes.max),
    },
    ...pregunta,
    depositRefundable: !pregunta.depositDecision?.options.includes('REFUND') && (await sePuedeDevolver(cita)),
    depositCollectable: {
      offered: SE_OFRECE_PEDIR_ANTICIPO,
      ok: !enLaCaja.rechazo,
      motivo: enLaCaja.rechazo?.message ?? null,
      code: enLaCaja.rechazo?.code ?? null,
      max: enLaCaja.total,
    },
    depositAtRegister: await loDejadoEnLaCaja(cita),
  }
}

/** hz:0e9fdf20:D24 · Lo que se dejó en la caja: quién lo recibió, si todavía se puede devolver ahí y quién lo devolvió. */
async function loDejadoEnLaCaja(cita: Reservation) {
  const { id, venueId, depositPaidWith: paidWith } = cita
  if (!paidWith) return null
  const [recibio, devolvio] = await Promise.all([quienLoRegistro(prisma, id, RECIBIDO), quienLoRegistro(prisma, id, DEVUELTO)])
  return {
    paidWith,
    receivedBy: recibio?.nombre ?? null,
    receivedAt: recibio?.cuando ?? cita.depositPaidAt,
    canPayBack: sigueEnLaCaja(cita) && (await seDejaAnular({ venueId, reservationId: id })),
    returnedBy: devolvio?.nombre ?? null,
    returnedAt: devolvio?.cuando ?? null,
  }
}

const seDejaAnular = async (cita: { venueId: string; reservationId: string }) =>
  (await import('./checkIn.service')).seDejaAnularLaCuentaDelAnticipo(cita)

/** Si `devolverEnTx` lo aceptaría hoy. No mira permisos: cada pantalla ofrece «Devolver» a quien puede cancelar citas. */
async function sePuedeDevolver(cita: Reservation): Promise<boolean> {
  return sigueParaDevolver(cita) && seDejaAnular({ venueId: cita.venueId, reservationId: cita.id })
}

/** Por qué no puede pagarlo, dicho para la CLIENTA. */
const PORQUE_NO_SE_PAGA: Record<Exclude<MotivoDeNoPagar, 'ALREADY_PAID'>, string> = {
  CANCELLED: 'Tu cita está cancelada: ya no hay anticipo que pagar.',
  NO_SHOW: 'La hora de tu cita ya pasó: ya no hay anticipo que pagar.',
  ARRIVED: 'El negocio ya registró tu llegada: lo que falte lo pagas ahí.',
  ENDED: 'Tu cita ya terminó: ya no hay anticipo que pagar.',
  NOT_REQUESTED: 'Esta cita no tiene un anticipo por pagar.',
  HAS_BILL: 'El negocio ya tiene la cuenta de tu cita: si falta algo, lo pagas ahí.',
  ABOVE_TOTAL: 'El anticipo ya no coincide con lo que cobra tu cita. Pídele al negocio que lo corrija.',
  ONLINE_CHARGES_OFF: 'El negocio no está recibiendo pagos en línea por ahora. Puedes pagar al llegar.',
}
const noSePaga = (motivo: Exclude<MotivoDeNoPagar, 'ALREADY_PAID'>) =>
  new ConflictError(PORQUE_NO_SE_PAGA[motivo], 'DEPOSIT_NOT_PAYABLE', { motivo })

type PagoDelAnticipo = { checkoutUrl: string } | { paid: true }

async function citaPorCobrar(venueId: string, reservationId: string) {
  const cita = await prisma.reservation.findFirst({
    where: { id: reservationId, venueId },
    include: { customer: { select: CONTACTO_DE_LA_FICHA }, venue: { select: { name: true, slug: true, timezone: true } } },
  })
  if (!cita) throw new NotFoundError('Reservación no encontrada')
  return cita
}
type CitaPorCobrar = Awaited<ReturnType<typeof citaPorCobrar>>

/** Cómo va en Stripe la liga guardada en una reserva; si ya está pagada, además registra el pago. `null` = no se supo. */
export async function estadoDeLaLiga(
  cita: Pick<Reservation, 'id' | 'venueId' | 'ecommerceMerchantId'>,
  checkoutSessionId: string,
  plazoMs = 5_000,
) {
  const { id: reservationId, venueId, ecommerceMerchantId } = cita
  const comercio =
    ecommerceMerchantId &&
    (await prisma.ecommerceMerchant.findFirst({ where: { id: ecommerceMerchantId, venueId }, include: { provider: true } }))
  if (!comercio) {
    logger.error('[ANTICIPO DEL PERSONAL] Liga guardada sin comercio: no se puede cobrar ni vencer', {
      reservationId,
      venueId,
      checkoutSessionId,
    })
    return null
  }
  const sesion = await conPlazo(getProvider(comercio).getPaymentStatus(comercio, checkoutSessionId), plazoMs).catch(error => {
    logger.warn('[ANTICIPO DEL PERSONAL] No se supo cómo va la liga guardada', { reservationId, venueId, err: error?.message })
    return null
  })
  if (sesion?.pagado) {
    // hz:0e9fdf20:D1: el mismo aviso que manda la tarea de cada hora. Si falla, ella ya pagó: lo registran el aviso de Stripe o esa tarea.
    const { processStripeConnectWebhookEvent } = await import('@/services/payments/reservation-deposit-webhook.service')
    await processStripeConnectWebhookEvent({
      id: `reconciliation:${checkoutSessionId}:paid`,
      type: 'checkout.session.completed',
      account: comercio.providerMerchantId ?? undefined,
      livemode: false,
      data: { id: checkoutSessionId, payment_status: 'paid', payment_intent: sesion.paymentIntentId },
    }).catch(error => logger.error('[ANTICIPO DEL PERSONAL] Pagado sin registrar', { reservationId, venueId, checkoutSessionId, error }))
  }
  return sesion
}

export const ANTICIPO_DE_LA_CITA = {
  id: true,
  depositRequestedAt: true,
  depositStatus: true,
  depositAmount: true,
  depositSettledAt: true,
  refundStatus: true,
  checkoutSessionId: true,
  ecommerceMerchantId: true,
} satisfies Prisma.ReservationSelect
export type AnticipoDeLaCita = Prisma.ReservationGetPayload<{ select: typeof ANTICIPO_DE_LA_CITA }>

/**
 * Al llegar la CLIENTA o al cobrarle su cita: la liga que dejó sin pagar se vence, y si ya la había pagado se registra. Contesta el
 * anticipo como quedó. Va fuera de toda transacción y nunca lanza: si Stripe no contesta, la llegada y la venta siguen.
 */
export async function cerrarLigaViva(
  { venueId, reservationId: id }: { venueId: string; reservationId: string },
  leida?: AnticipoDeLaCita,
): Promise<AnticipoDeLaCita | null> {
  const leer = () => prisma.reservation.findFirst({ where: { id, venueId }, select: ANTICIPO_DE_LA_CITA })
  try {
    const cita = leida ?? (await leer())
    if (!cita?.depositRequestedAt || cita.depositStatus !== 'PENDING' || !cita.checkoutSessionId) return cita
    const { checkoutSessionId, ecommerceMerchantId } = cita
    // hz:0e9fdf20:D1: 4 s para las dos llamadas juntas; el POS deja de esperar a los 10.
    const hasta = Date.now() + 4_000
    const { vencerLaLiga } = await import('./citaPorPagar.service')
    if (!(ecommerceMerchantId && (await vencerLaLiga({ id, venueId, ecommerceMerchantId }, checkoutSessionId, 4_000))))
      await estadoDeLaLiga({ id, venueId, ecommerceMerchantId }, checkoutSessionId, hasta - Date.now())
    return await leer()
  } catch (error) {
    logger.warn('[ANTICIPO DEL PERSONAL] No se pudo cerrar la liga', { reservationId: id, venueId, err: (error as Error)?.message })
    return leida ?? null
  }
}

async function loQueYaHay(cita: CitaPorCobrar): Promise<PagoDelAnticipo | null> {
  const { motivo } = await depositPayable(cita)
  if (motivo === 'ALREADY_PAID') return { paid: true }
  if (motivo) throw noSePaga(motivo)
  if (!cita.checkoutSessionId) return null

  const sesion = await estadoDeLaLiga(cita, cita.checkoutSessionId)
  if (sesion?.pagado) return { paid: true }
  if (sesion?.status === 'EXPIRED') return null
  if (sesion?.status === 'PENDING' && sesion.url) return { checkoutUrl: sesion.url }
  // hz:0e9fdf20:D1: sin saber cómo va la guardada no se hace otra: podrían quedar dos que se pueden pagar.
  throw noSePudoAbrir()
}

async function ligaNueva(cita: CitaPorCobrar, regreso: { successUrl: string; cancelUrl: string }): Promise<PagoDelAnticipo | null> {
  const { id, venueId, depositAmount, depositRequestedAt, checkoutSessionId } = cita
  const comercio = await resolveChargeableStripeMerchant(venueId)
  if (!comercio) throw noSePaga('ONLINE_CHARGES_OFF')
  const checkoutUrl = await pedirLiga({
    comercio,
    importe: depositAmount!,
    regreso,
    vence: new Date(Date.now() + 60 * 60_000),
    correo: contactoDeLaReserva(cita).email,
    metadata: { type: 'reservation_deposit', reservationId: id, venueId, confirmationCode: cita.confirmationCode },
    descripcion: `Reserva ${cita.venue.name}`,
    // hz:0e9fdf20:D1: por intento y no por cita: con la misma llave Stripe regresaría la liga que ya venció.
    llave: `reservation:${id}:staff-deposit:${randomUUID()}`,
    instalar: liga =>
      prisma.$transaction(async tx => {
        // hz:0e9fdf20:D1: con la fila tomada nadie marca «Llegó», cancela ni le abre una cuenta mientras se revisa y se guarda.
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
          data: liga,
        })
        return count === 1
      }),
  })
  return checkoutUrl === null ? null : { checkoutUrl }
}

// hz:0e9fdf20:D1: nunca dos ligas que se puedan pagar. Si otro toque ganó, se entrega la suya; la dirección de la que perdió no se le da a nadie.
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

/** hz:0e9fdf20:D23: [pedidoEl], cuándo se pidió el anticipo que se vio. Si ya es otro, no se toca. Sin él (quien no lo manda), como siempre. */
interface DelQueVio {
  venueId: string
  reservationId: string
  pedidoEl?: Date
}
type Anticipo = Pick<Reservation, 'depositRequestedAt' | 'depositStatus'>
const exigirElQueVio = ({ pedidoEl }: DelQueVio, hoy: Anticipo) => {
  if (pedidoEl && (hoy.depositStatus !== 'PENDING' || pedidoEl.getTime() !== hoy.depositRequestedAt?.getTime()))
    throw new ConflictError('El anticipo cambió. Revísalo antes de seguir.', 'DEPOSIT_REQUEST_CHANGED')
}

/** La liga del mismo anticipo, al mismo teléfono, no sale dos veces en este rato. */
const RECIEN_MANDADA_MS = 60_000
/**
 * Las que van en camino y las que acaban de salir. No se mira la hora guardada en la cita: una lectura atrasada todavía no la trae.
 * ponytail: en memoria, el SERVIDOR es uno; al publicar conviven dos unos segundos y podrían salir dos mensajes.
 */
const mandadas = new Map<string, Promise<'SENT' | 'FAILED'>>()
/** El mismo teléfono con o sin su lada es el mismo: no le sale otra liga, y la que salió cuenta como suya. */
const elMismo = (telefono: string) => canonicalPhoneE164(telefono) ?? telefono

/**
 * hz:0e9fdf20:D23: la pida quien la pida (la caja, el panel o la IA), sale una vez por minuto. Quien la pide mientras WhatsApp contesta (hasta
 * 10 s) espera ese mismo envío y recibe su mismo resultado: antes la veía «Sin enviar», la mandaba y al cliente le llegaban dos.
 */
export async function mandarLigaDelAnticipo(
  a: DelQueVio & { staffId: string; procedencia?: Procedencia },
): Promise<'SENT' | 'FAILED' | 'NO_PHONE'> {
  const { venueId, reservationId } = a
  const cita = await citaPorCobrar(venueId, reservationId).catch(error => {
    logger.warn('[ANTICIPO DEL PERSONAL] No se pudo leer la cita para mandar su liga', { reservationId, venueId, error })
    return null
  })
  if (!cita) return 'FAILED'
  exigirElQueVio(a, cita)
  const { depositAmount, depositRequestedAt } = cita
  if (!depositAmount || !depositRequestedAt) return 'FAILED'
  const { phone } = contactoDeLaReserva(cita)
  if (!phone) return 'NO_PHONE'

  const cual = [reservationId, depositRequestedAt.getTime(), elMismo(phone)].join(' ')
  const ya = mandadas.get(cual)
  if (ya) return ya
  const olvidar = () => mandadas.delete(cual)
  const envio = enviarLiga(cita, phone, depositAmount, a, () => setTimeout(olvidar, RECIEN_MANDADA_MS).unref())
  mandadas.set(cual, envio)
  if ((await envio) === 'FAILED') olvidar()
  return envio
}

async function enviarLiga(
  cita: CitaPorCobrar,
  phone: string,
  depositAmount: Prisma.Decimal,
  { staffId, procedencia }: { staffId: string; procedencia?: Procedencia },
  alSalir: () => void,
): Promise<'SENT' | 'FAILED'> {
  const { id: reservationId, venueId, venue, depositRequestedAt } = cita
  try {
    const cuando = formatInTimeZone(cita.startsAt, venue.timezone, 'EEE d MMM, HH:mm', { locale: es })
    await sendPaymentLinkShareWhatsApp(
      phone,
      {
        venueName: sanitizeTemplateVar(venue.name, 60),
        concepto: sanitizeTemplateVar(`Anticipo de tu cita del ${cuando} — ${enPesos(depositAmount)}`, 100),
        paymentLinkUrl: ligaDeLaReserva(venue.slug, cita.cancelSecret),
      },
      10_000,
    )
    alSalir()
    // hz:0e9fdf20:D1: mientras WhatsApp contestaba pudieron pedir otro importe o corregir el teléfono: «Enviada» no hablaría de éste.
    await withDeadlockRetry(
      async tx => {
        // D23: si su teléfono se está guardando en este momento, espera a que termine; si no, todavía vería el de antes.
        await tx.$queryRaw`SELECT 1 FROM "Customer" WHERE "id" = (SELECT "customerId" FROM "Reservation" WHERE "id" = ${reservationId}) FOR SHARE`
        await tx.$queryRaw`SELECT 1 FROM "Reservation" WHERE "id" = ${reservationId} FOR UPDATE`
        const hoy = await tx.reservation.findFirst({
          where: { id: reservationId, venueId, depositRequestedAt },
          include: { customer: true },
        })
        const suTelefono = hoy && contactoDeLaReserva(hoy).phone
        if (!suTelefono || elMismo(suTelefono) !== elMismo(phone)) return
        await tx.reservation.update({ where: { id: reservationId }, data: { depositLinkSentAt: new Date() } })
      },
      { etiqueta: 'anticipo-liga-enviada' },
    ).catch(error => logger.error('[ANTICIPO DEL PERSONAL] Liga enviada sin anotar', { reservationId, venueId, error }))
    void logAction({
      staffId,
      venueId,
      action: 'RESERVATION_DEPOSIT_LINK_SENT',
      entity: 'Reservation',
      entityId: reservationId,
      data: { confirmationCode: cita.confirmationCode, ...procedencia },
    })
    return 'SENT'
  } catch (error) {
    logger.warn('[ANTICIPO DEL PERSONAL] No se pudo mandar la liga por WhatsApp', { reservationId, venueId, error })
    return 'FAILED'
  }
}

const PORQUE_NO_SE_MANDA: Partial<Record<MotivoDeNoPagar, string>> = {
  ENDED: 'la cita ya terminó',
  NOT_REQUESTED: 'no tiene un anticipo por pagar',
  ALREADY_PAID: 'el cliente ya lo pagó',
  HAS_BILL: 'la cita ya tiene su cuenta, y ahí se cobra',
  ABOVE_TOTAL: 'el anticipo es mayor que lo que cobra la cita',
  ONLINE_CHARGES_OFF: 'los cobros en línea están apagados',
}

export async function exigirQueSeMande(a: DelQueVio) {
  const cita = await citaPorCobrar(a.venueId, a.reservationId)
  const { motivo } = await depositPayable(cita)
  if (motivo) {
    const porque = PORQUE_NO_SE_MANDA[motivo] ?? laCitaEsta(cita.status)
    throw new ConflictError(`No se puede mandar la liga: ${porque}.`, 'DEPOSIT_NOT_PAYABLE', { motivo })
  }
  exigirElQueVio(a, cita)
  return cita
}

/** Se manda el mismo que se revisó: si en medio pidieron otro o lo pagó, 409. */
export async function reenviarLigaDelAnticipo(a: Parameters<typeof mandarLigaDelAnticipo>[0]) {
  const { depositRequestedAt } = await exigirQueSeMande(a)
  return mandarLigaDelAnticipo({ ...a, pedidoEl: depositRequestedAt ?? undefined })
}

const SIN_ANTICIPO = {
  depositAmount: null,
  depositStatus: null,
  checkoutSessionId: null,
  ecommerceMerchantId: null,
  depositRequestedAt: null,
  depositLinkSentAt: null,
}
const noSeQuita = (porque: string) => new ConflictError(porque, 'DEPOSIT_NOT_REMOVABLE')
export const yaLoPago = () => new ConflictError('El cliente ya lo pagó.', 'DEPOSIT_ALREADY_PAID')
const ligaSinCerrar = () => new ConflictError('No pudimos cerrar la liga. Intenta de nuevo.', 'DEPOSIT_LINK_NOT_CLOSED')

export async function exigirQueSeQuite(a: DelQueVio) {
  const { venueId, reservationId: id } = a
  const cita = await prisma.reservation.findFirst({ where: { id, venueId } })
  if (!cita) throw new NotFoundError('Reservación no encontrada')
  if (cita.changedToReservationId) throw await reservaCambiada(venueId, id)
  const { status, depositStatus, depositAmount, depositRequestedAt } = cita
  if (depositRequestedAt && depositStatus && ['PAID', 'FORFEITED', 'DISPUTED'].includes(depositStatus)) throw yaLoPago()
  if (!depositRequestedAt || !depositAmount || depositStatus !== 'PENDING')
    throw noSeQuita('Esta cita no tiene un anticipo pedido por el negocio que se pueda quitar.')
  if (status !== 'PENDING' && status !== 'CONFIRMED' && status !== 'CHECKED_IN')
    throw noSeQuita(`No se puede quitar el anticipo: ${laCitaEsta(status)}.`)
  if (cita.endsAt <= new Date()) throw noSeQuita('No se puede quitar el anticipo: la cita ya terminó.')
  exigirElQueVio(a, cita)
  return { ...cita, depositAmount }
}

/** Vence la liga que dejó guardada, para que ya no se pueda pagar. Lanza si ya la pagó o si Stripe no lo confirma. */
export async function vencerSuLiga(cita: Pick<Reservation, 'id' | 'venueId' | 'checkoutSessionId' | 'ecommerceMerchantId'>): Promise<void> {
  const { id, venueId, checkoutSessionId, ecommerceMerchantId } = cita
  if (!checkoutSessionId) return
  const { vencerLaLiga } = await import('./citaPorPagar.service')
  if (ecommerceMerchantId && (await vencerLaLiga({ id, venueId, ecommerceMerchantId }, checkoutSessionId))) return
  const sesion = await estadoDeLaLiga(cita, checkoutSessionId)
  if (sesion?.pagado) throw yaLoPago()
  if (sesion?.status !== 'EXPIRED') throw ligaSinCerrar()
}

export async function quitarAnticipo(a: DelQueVio & { staffId: string; procedencia?: Procedencia }) {
  const { venueId, reservationId: id, staffId } = a
  // hz:0e9fdf20:D1: mientras Stripe vence la liga, ella pudo abrir otra: sólo se quita con la que se venció; si no, se empieza otra vez.
  for (let vuelta = 0; vuelta < 3; vuelta++) {
    const cita = await exigirQueSeQuite(a)
    const { status, depositStatus, depositAmount, depositRequestedAt, checkoutSessionId } = cita
    await vencerSuLiga(cita)

    const { count } = await prisma.reservation.updateMany({
      where: { id, venueId, status, depositStatus, depositAmount, depositRequestedAt, checkoutSessionId },
      data: SIN_ANTICIPO,
    })
    if (!count) continue
    void logAction({
      staffId,
      venueId,
      action: 'RESERVATION_DEPOSIT_REQUEST_REMOVED',
      entity: 'Reservation',
      entityId: id,
      data: { confirmationCode: cita.confirmationCode, amount: depositAmount.toFixed(2), ...a.procedencia },
    })
    return { ...cita, ...SIN_ANTICIPO }
  }
  throw new ConflictError('La cita cambió mientras lo quitabas. Intenta de nuevo.', 'DEPOSIT_LINK_NOT_CLOSED')
}

const noSeDevuelveEnLaCaja = () =>
  new ConflictError('El anticipo de esta cita cambió. Revísalo antes de entregar nada.', 'DEPOSIT_NOT_REFUNDABLE')
const yaSeDevuelve = (cita: Reservation) =>
  new ConflictError(
    `Ya se pidió devolver este ${palabraDelDeposito(cita)}. Su estado está en la ficha de la cita.`,
    'DEPOSIT_ALREADY_REFUNDED',
  )

interface Devolver {
  venueId: string
  reservationId: string
  staffId: string
  /**
   * Contesta «Le cobramos todo»: ella sí vino y pagó completo, así que también marca su llegada, sin cuenta (cancelada, no: hz:0e9fdf20:D4).
   * Si ya contestaron otra cosa o no hay qué contestar, 409; si fue esto mismo o ya se lo habían devuelto, no se devuelve otra vez.
   */
  answersDepositQuestion?: boolean
  source?: CheckInCommand['source']
  /** hz:0e9fdf20:D24 · Lo entrega la caja: es la única puerta de un anticipo que se dejó ahí. Sin esto, sólo lo que se pagó en línea. */
  enLaCaja?: EnLaCaja
}

type LoDevuelto = {
  cita: Reservation
  cuenta: Awaited<ReturnType<(typeof import('./checkIn.service'))['anularCuentaDelAnticipoEnTx']>>
  hizo: 'NADA' | 'LLEGADA' | 'DEVOLUCION'
  correctionId: string | undefined
  /** Sólo si este toque sacó efectivo de la caja. */
  cashEvent?: CashDrawerEvent | null
}

export async function devolverEnTx(tx: TxConReintento, a: Devolver): Promise<LoDevuelto> {
  const { venueId, reservationId: id, staffId, source = 'DASHBOARD', enLaCaja } = a
  const { anularCuentaDelAnticipoEnTx, bloquearClaseYReserva } = await import('./checkIn.service')
  if (a.answersDepositQuestion) await bloquearClaseYReserva(tx, venueId, id)
  else await tx.$queryRaw`SELECT id FROM "Reservation" WHERE id = ${id} AND "venueId" = ${venueId} FOR UPDATE`
  const vista = await tx.reservation.findFirst({ where: { id, venueId } })
  if (!vista) throw new NotFoundError('Reservación no encontrada')
  const suyo = enLaCaja && (await loQueRegistroEsteToque(tx, vista, DEVUELTO, enLaCaja.llave))
  if (suyo) return { cita: vista, cuenta: null, hizo: 'NADA' as const, correctionId: undefined, ...suyo }
  if (vista.changedToReservationId) throw await reservaCambiada(venueId, id, tx)
  if (vista.depositPaidWith && !enLaCaja)
    throw new ConflictError(
      `Su anticipo se dejó ${COMO_LO_DEJO[vista.depositPaidWith]}: devuélvelo en el punto de venta, desde la ficha de la cita.`,
      'DEPOSIT_PAID_AT_REGISTER',
    )
  if (enLaCaja) {
    if (vista.depositPaidWith !== enLaCaja.paidWith) throw noSeDevuelveEnLaCaja()
    // Nunca «listo» a quien llega segundo: entregaría el dinero otra vez.
    if (vista.refundStatus) throw await yaSeRegistro(tx, vista, DEVUELTO)
  }
  const dicho = a.answersDepositQuestion ? await revisarRespuesta(tx, a, 'CHARGED_ALL') : null
  const cancelada = vista.status === 'CANCELLED'
  if (dicho === 'CHARGED_ALL' || (dicho === 'DEVUELTO' && cancelada))
    return { cita: vista, cuenta: null, hizo: 'NADA' as const, correctionId: undefined }
  if (dicho === 'DEVUELTO')
    return { cuenta: null, hizo: 'LLEGADA' as const, ...(await cobradaEnLaCajaEnTx(tx, vista, { staffId, source })) }
  const palabra = palabraDelDeposito(vista)
  const elBanco = loTieneElBanco(vista, 'DEPOSIT_NOT_REFUNDABLE')
  if (elBanco) throw elBanco
  if (vista.refundStatus) throw yaSeDevuelve(vista)
  if (vista.depositSettledAt) throw yaContestaron('CHARGED_REMAINDER', vista)
  // hz:0e9fdf20:D4: también lo retenido (perdonarlo) y lo de una cita cancelada, lo haya pedido el personal o no.
  const noSeDevuelve = () => new ConflictError(`Esta cita no tiene un ${palabra} pagado que se pueda devolver.`, 'DEPOSIT_NOT_REFUNDABLE')
  if (!(enLaCaja ? sigueEnLaCaja(vista) : sigueParaDevolver(vista))) throw noSeDevuelve()
  // hz:0e9fdf20:D4: quien pagó todo no debía nada en la caja, así que esto lo contesta una ventana vieja: nunca es un «Devolver».
  if (a.answersDepositQuestion && dicho !== 'ABIERTA') throw nadaPorContestar(vista)

  // La cuenta que lo descontaba se anula en la misma transacción que pide la devolución: nunca una sin la otra.
  const cuenta = await anularCuentaDelAnticipoEnTx(tx, { venueId, reservationId: id, actor: { type: 'HUMAN', staffId } }, palabra)
  if (enLaCaja) {
    const cashEvent = await registrarEnLaCajaEnTx(tx, {
      cita: vista,
      amount: vista.depositAmount!,
      staffId,
      action: DEVUELTO,
      ...enLaCaja,
      datos: {
        ...(a.answersDepositQuestion ? { answer: 'CHARGED_ALL' } : {}),
        ...(cuenta ? { cancelledOrderId: cuenta.orderId, cancelledOrderNumber: cuenta.orderNumber } : {}),
      },
    })
    const now = new Date()
    const data = {
      depositStatus: 'REFUNDED',
      refundStatus: 'SUCCEEDED',
      refundRequestedAt: now,
      depositRefundedAt: now,
    } satisfies Prisma.ReservationUpdateInput
    const quedo =
      dicho === 'ABIERTA' && !cancelada
        ? await cobradaEnLaCajaEnTx(tx, vista, { staffId, source }, data)
        : { cita: await tx.reservation.update({ where: { id, venueId }, data }), correctionId: undefined }
    return { cuenta, hizo: 'DEVOLUCION' as const, cashEvent, ...quedo }
  }
  if (dicho === 'ABIERTA' && !cancelada)
    return { cuenta, hizo: 'DEVOLUCION' as const, ...(await cobradaEnLaCajaEnTx(tx, vista, { staffId, source }, devolucionPedida())) }
  const { cita, resultado } = await decidirDeposito(tx, { venueId, reservationId: id, decision: 'REFUND' })
  // Lo que se lance aquí deshace también la cuenta anulada.
  if (resultado !== 'APLICADA') throw resultado === 'REPETIDA' ? yaSeDevuelve(cita) : noSeDevuelve()
  return { cita, cuenta, hizo: 'DEVOLUCION' as const, correctionId: undefined }
}

/**
 * hz:0e9fdf20:D1 y D4 · «Devolver», sin cancelar la cita, una vez por cita: lo pagado en línea sale por `devolucionDelDeposito`; lo que se
 * dejó en la caja, por la caja (D24).
 */
export const devolverAnticipo = async (a: Devolver & { procedencia?: Procedencia }) => (await devolverYDecir(a)).cita

/** Como `devolverAnticipo`, y además si esta petición lo sacó de la caja: sólo entonces se le dice a alguien que lo entregue. */
export async function devolverYDecir(a: Devolver & { procedencia?: Procedencia }) {
  const { venueId, reservationId: id, staffId } = a
  const { avisarLaCorreccion, motivoDeDevolver } = await import('./checkIn.service')
  const { cita, cuenta, hizo, correctionId, cashEvent } = await withDeadlockRetry(tx => devolverEnTx(tx, a), {
    etiqueta: 'devolverAnticipo',
    ...ORDER_LOCK_WAIT_BUDGET,
  })
  if (hizo === 'NADA') return { cita, cashEvent }
  await avisarLaCorreccion(correctionId)
  if (a.enLaCaja) {
    // Su bitácora ya se guardó con el dinero, y no hay nada que pedirle a Stripe.
    if (!a.answersDepositQuestion) void avisarDecisionDelDeposito({ venueId, reservationIds: [id] })
  } else
    await trasDecidir({
      cita,
      decision: hizo === 'LLEGADA' ? 'SETTLED' : 'REFUND',
      staffId,
      procedencia: a.procedencia,
      avisar: !a.answersDepositQuestion,
      datos: {
        ...(a.answersDepositQuestion ? { answer: 'CHARGED_ALL' } : {}),
        ...(cuenta ? { cancelledOrderId: cuenta.orderId, cancelledOrderNumber: cuenta.orderNumber } : {}),
      },
    })
  if (cuenta)
    try {
      const { publishCancelledOrder } = await import('@/services/mobile/order.mobile.service')
      await publishCancelledOrder(venueId, cuenta, staffId, motivoDeDevolver(palabraDelDeposito(cita)), { reservationId: id })
    } catch (error) {
      logger.error('[ANTICIPO] Falló el aviso de la cuenta que se anuló', { reservationId: id, orderId: cuenta.orderId, error })
    }
  return { cita, cashEvent }
}

/**
 * hz:0e9fdf20:D1 · Contestaron que en la caja ya se cobró. Marca la llegada, si faltaba, y nunca abre ni toca una cuenta: abrirla se lo
 * cobraría otra vez. Con la cita tomada y lo contestado ya revisado; `ademas` va en la misma escritura.
 */
async function cobradaEnLaCajaEnTx(
  tx: Prisma.TransactionClient,
  { id, venueId, status, startsAt }: Pick<Reservation, 'id' | 'venueId' | 'status' | 'startsAt'>,
  { staffId, source }: { staffId: string; source: CheckInCommand['source'] },
  ademas: Prisma.ReservationUpdateInput = {},
) {
  const { registrarLlegada } = await import('./checkIn.service')
  const now = new Date()
  if ((await inicioDeLaPregunta(tx, { venueId, startsAt })) > now) throw todaviaNoEsElDia()
  const cmd = { venueId, reservationId: id, actor: { type: 'HUMAN' as const, staffId }, source, now }
  const yaLlego = status === 'CHECKED_IN' || status === 'COMPLETED'
  const correctionId = yaLlego ? undefined : (await registrarLlegada(tx, cmd, true)).correctionId
  return { cita: await tx.reservation.update({ where: { id, venueId }, data: { ...ademas, depositSettledAt: now } }), correctionId }
}

interface Cobrado {
  venueId: string
  reservationId: string
  staffId: string
  source: CheckInCommand['source']
}

export async function cobradoEnTx(tx: TxConReintento, a: Cobrado) {
  const { venueId, reservationId: id, staffId, source } = a
  const { bloquearClaseYReserva } = await import('./checkIn.service')
  await bloquearClaseYReserva(tx, venueId, id)
  const vista = await tx.reservation.findFirstOrThrow({ where: { id, venueId } })
  if (vista.changedToReservationId) throw await reservaCambiada(venueId, id, tx)
  const dicho = await revisarRespuesta(tx, a, 'CHARGED_REMAINDER')
  if (dicho === 'CHARGED_REMAINDER') return { cita: vista, repetida: true, correctionId: undefined }
  if (dicho !== 'ABIERTA') throw nadaPorContestar(vista)
  if (vista.status === 'CANCELLED') {
    // hz:0e9fdf20:D4: se canceló ya empezada, y en la caja ya se lo habían descontado. Se anota sin marcar llegada.
    const { cita, resultado } = await decidirDeposito(tx, { venueId, reservationId: id, decision: 'SETTLED' })
    if (resultado === 'NO_APLICA') throw nadaPorContestar(vista)
    return { cita, repetida: false, correctionId: undefined }
  }
  return { repetida: false, ...(await cobradaEnLaCajaEnTx(tx, vista, { staffId, source })) }
}

/** hz:0e9fdf20:D1 · «Le cobramos sólo lo que faltaba»: en la caja ya le descontaron el anticipo. */
export async function cobradoSoloLoQueFaltaba(a: Cobrado & { procedencia?: Procedencia }) {
  const { avisarLaCorreccion } = await import('./checkIn.service')
  const { cita, repetida, correctionId } = await withDeadlockRetry(tx => cobradoEnTx(tx, a), {
    etiqueta: 'cobradoSoloLoQueFaltaba',
    ...ORDER_LOCK_WAIT_BUDGET,
  })
  if (repetida) return cita
  await avisarLaCorreccion(correctionId)
  await trasDecidir({ cita, decision: 'SETTLED', staffId: a.staffId, procedencia: a.procedencia })
  return cita
}

/** Por qué el negocio no se lo puede quedar, con la cita como está. */
function noSeLoQueda(cita: Reservation) {
  const elBanco = loTieneElBanco(cita, 'DEPOSIT_QUESTION_NOT_OPEN')
  if (elBanco) return elBanco
  if (cita.refundStatus) return yaSeDevuelve(cita)
  if (cita.depositSettledAt) return yaContestaron('CHARGED_REMAINDER', cita)
  if (cita.depositStatus !== 'PAID') return nadaPorContestar(cita)
  return new ConflictError(
    `El negocio sólo se queda con el ${palabraDelDeposito(cita)} si el cliente no vino o la cita se canceló.`,
    'DEPOSIT_QUESTION_NOT_OPEN',
  )
}

export async function quedarseEnTx(tx: TxConReintento, { venueId, reservationId }: { venueId: string; reservationId: string }) {
  const decidido = await decidirDeposito(tx, { venueId, reservationId, decision: 'KEEP' })
  // Lo que se lance aquí deshace lo escrito.
  if (decidido.cita.changedToReservationId) throw await reservaCambiada(venueId, reservationId, tx)
  if (decidido.resultado === 'NO_APLICA') throw noSeLoQueda(decidido.cita)
  return decidido
}

/** hz:0e9fdf20:D4 · «El negocio se lo queda», de quien no vino o canceló. Repetido es «listo»; con «Devolver» todavía se le perdona. */
export async function quedarseConElDeposito(a: {
  venueId: string
  reservationId: string
  staffId: string
  procedencia?: Procedencia
}): Promise<Reservation> {
  const { staffId, procedencia } = a
  const { cita, resultado } = await withDeadlockRetry(tx => quedarseEnTx(tx, a), {
    etiqueta: 'quedarseConElDeposito',
    ...ORDER_LOCK_WAIT_BUDGET,
  })
  if (resultado === 'APLICADA') await trasDecidir({ cita, decision: 'KEEP', staffId, procedencia, avisar: true })
  return cita
}

const ANTICIPOS_DEL_DIA = 500
const ANTICIPOS_POR_CLIENTA = 20
const CITA_DEL_AVISO = {
  id: true,
  customerId: true,
  guestName: true,
  guestPhone: true,
  guestEmail: true,
  startsAt: true,
  depositAmount: true,
  depositRequestedAt: true,
  productId: true,
  productIds: true,
  tableId: true,
  customer: { select: CONTACTO_DE_LA_FICHA },
} satisfies Prisma.ReservationSelect

/**
 * hz:0e9fdf20:D1 (R16) · Lo que la caja avisa al elegir a la clienta: lo que pagó en línea para hoy y nadie le ha descontado (`deposits`) y
 * las cuentas de sus citas de hoy que ya lo descuentan (`accounts`): cobrarle aparte ese servicio sería cobrárselo dos veces.
 * `isTableOrder`: se cobra en Mesas, no en «Cuentas». La cuenta ya abierta dice su mesa; la que falta por abrir nacerá en la de la cita.
 * Es un aviso y nunca frena un cobro: una clienta que no existe, de otra sucursal o sin teléfono contesta las listas vacías.
 * En `deposits`, sólo si su llegada abre (o debió abrir) una cuenta: una mesa sin servicio no la abre, y en «No asistió» o cancelada se
 * decide en su ficha (hz:0e9fdf20:D4).
 */
export async function anticiposSinUsarDeLaClienta({ venueId, customerId }: { venueId: string; customerId: string }) {
  const [ficha, venue] = await Promise.all([
    prisma.customer.findFirst({ where: { id: customerId, venueId }, select: { phone: true } }),
    prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } }),
  ])
  if (!ficha || !venue) return { deposits: [], accounts: [] }
  const hoy = { venueId, startsAt: { gte: venueStartOfDay(venue.timezone), lte: venueEndOfDay(venue.timezone) } }
  const orderBy = [{ startsAt: 'asc' }, { id: 'asc' }] satisfies Prisma.ReservationOrderByWithRelationInput[]
  // Una sola foto de la base: si marcan su llegada a media lectura, la cita sale en una lista, nunca en las dos ni en ninguna.
  const [sinUsar, conCuenta] = await prisma.$transaction(
    [
      prisma.reservation.findMany({
        where: {
          ...hoy,
          status: { in: ['PENDING', 'CONFIRMED', 'CHECKED_IN', 'COMPLETED'] },
          AND: [
            whereDepositoSinDecidir(),
            { OR: [{ productId: { not: null } }, { productIds: { isEmpty: false } }, { classSessionId: { not: null } }] },
          ],
        },
        select: CITA_DEL_AVISO,
        orderBy,
        take: ANTICIPOS_DEL_DIA,
      }),
      prisma.reservation.findMany({
        where: { ...hoy, orders: { some: whereCuentaQueLoDescuenta() } },
        select: {
          ...CITA_DEL_AVISO,
          orders: {
            where: whereCuentaQueLoDescuenta(),
            select: {
              id: true,
              orderNumber: true,
              tableId: true,
              status: true,
              paymentStatus: true,
              subtotal: true,
              discountAmount: true,
              serviceChargeAmount: true,
              taxAmount: true,
              contratoDePrecio: true,
              thirdPartyCashDue: true,
              cashTipDue: true,
              payments: {
                where: { status: 'COMPLETED' },
                select: { ...PAGO_PARA_SALDO_SELECT, thirdPartyCashAmount: true, tenderType: { select: { systemKind: true } } },
              },
            },
          },
        },
        orderBy,
        take: ANTICIPOS_DEL_DIA,
      }),
    ],
    { isolationLevel: 'RepeatableRead' },
  )
  const avisos = async <T extends (typeof sinUsar)[number]>(delDia: T[]) => {
    if (delDia.length === ANTICIPOS_DEL_DIA)
      logger.warn('[ANTICIPOS EN LA CAJA] Más anticipos en un día de los que se leen', { venueId, leidos: ANTICIPOS_DEL_DIA })
    // Casi ninguna cita trae ficha: también por teléfono, y antes de recortar, o la clienta 21 del día no saldría. hz:0e9fdf20:D1
    const suyas = delDia.filter(r => r.customerId === customerId || phonesMatch(contactoDeLaReserva(r).phone, ficha.phone))
    return (await resolveServicesMany(suyas.slice(0, ANTICIPOS_POR_CLIENTA))).map(cita => ({
      cita,
      aviso: {
        reservationId: cita.id,
        guestName: contactoDeLaReserva(cita).name,
        startsAt: cita.startsAt,
        serviceName: cita.services.map(s => s.name).join(' + ') || null,
        /** Es un «depósito», no un «anticipo» que pidió el personal (hz:0e9fdf20:D4). */
        paidWhenBooking: !loPidioElPersonal(cita),
      },
    }))
  }
  return {
    deposits: (await avisos(sinUsar)).map(({ cita, aviso }) => ({
      ...aviso,
      amount: cita.depositAmount,
      isTableOrder: cita.tableId != null,
    })),
    accounts: (await avisos(conCuenta)).map(({ cita, aviso }) => {
      const [cuenta] = cita.orders // la única: `Order_reservationId_alive_or_merged_key`
      return {
        ...aviso,
        orderId: cuenta.id,
        orderNumber: cuenta.orderNumber,
        isTableOrder: cuenta.tableId != null,
        productIds: [...new Set(reservationServiceIds(cita))],
        amount: cuenta.payments
          .filter(p => isReservationPrepaymentTenderKind(p.tenderType?.systemKind))
          .reduce((suma, p) => suma.plus(p.amount), new Prisma.Decimal(0)),
        // No `remainingBalance`: agregar un producto tras un abono con propina la deja corta por esa propina. Éste es el saldo de «Cuentas».
        remaining: esVentaCerrada(cuenta.paymentStatus) ? new Prisma.Decimal(0) : saldoPorCobrar(cuenta, cuenta.payments),
      }
    }),
  }
}
