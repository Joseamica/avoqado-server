/**
 * El cobro del depósito de una reserva, en UN solo lugar para el aviso de Stripe y la reconfirmación de la app de clientes
 * (hz:fefa11b6:D20, bloque 0b).
 *
 * Antes, la reconfirmación pasaba a PAID cualquier depósito que no fuera PAID (también uno DEVUELTO o RETENIDO) y las dos vías
 * re-confirmaban una reserva CANCELADA a propósito, con su lugar ya liberado. Ahora, bajo el candado de la fila:
 *  - sólo cobra un depósito en uno de los estados de `desde` y de la MISMA sesión de Stripe que la reserva tiene vigente (otro
 *    enlace instalado en medio ya no recibe el cobro del anterior);
 *  - confirma una reserva viva (PENDING o CONFIRMED) y, como siempre, la que el SISTEMA canceló sólo porque venció el plazo del
 *    depósito (la recuperación de un pago hecho a tiempo cuyo aviso llegó tarde);
 *  - una reserva cancelada por una persona se queda cancelada: el cobro se registra (el dinero sí entró) JUNTO con una alerta de
 *    dinero, en la misma transacción (si el proceso cae antes de devolver, la obligación no se pierde: Codex 0-r2 #2); después se
 *    devuelve sola, sin retención: la devolución queda pedida con el cobro y la hace su único dueño (`devolucionDelDeposito.ts`).
 *  - cualquier otro estado (ya llegó, no asistió…) no se mueve: sólo se registra el cobro.
 */
import { Prisma, ReservationStatus } from '@prisma/client'
import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import { devolucionPedida, devolverDepositoPedido } from '@/services/payments/devolucionDelDeposito'
import { loPidioElPersonal } from '@/services/reservation/preguntaDelAnticipo'

export const CATEGORIA_COBRO_EN_CANCELADA = 'DEPOSIT_PAID_ON_CANCELLED_RESERVATION'

/** Los textos con que la conciliación y el aviso de vencimiento cancelan una reserva cuyo depósito no se pagó a tiempo. */
export const MOTIVO_PLAZO_VENCIDO = 'Reservation deposit payment window expired'
export const MOTIVO_SESION_VENCIDA = 'Stripe Checkout session expired'
const MOTIVOS_DE_VENCIMIENTO_DEL_DEPOSITO = [MOTIVO_PLAZO_VENCIDO, MOTIVO_SESION_VENCIDA]
/** La canceló el vencimiento del plazo (sus dos escritores). «SYSTEM» solo no basta: también cancela una clase que canceló el negocio. */
const cancelaPorVencimiento = (r: { cancelledBy?: string | null; cancellationReason?: string | null }) =>
  r.cancelledBy === 'SYSTEM' && MOTIVOS_DE_VENCIMIENTO_DEL_DEPOSITO.includes(r.cancellationReason ?? '')

/** Las que siguen esperando a la clienta: sólo éstas se cancelan porque no pagó. */
const SIGUE_ESPERANDO: ReservationStatus[] = ['PENDING', 'CONFIRMED']

/**
 * Vence el depósito en línea que nadie pagó, en UN solo lugar para el aviso de Stripe, el plazo y la cita que nunca tuvo liga
 * (hz:0e9fdf20:D15). Sólo cancela la reserva que sigue esperando. La que ya llegó, terminó o faltó conserva su estado (antes se
 * cancelaba con la persona adentro: salía de la lista y soltaba su lugar), y la que alguien canceló conserva QUIÉN la canceló (D20 0b,
 * Codex 0-r2 #1: si no, la reconfirmación de la app la volvería a confirmar). A ésas sólo se les vence el depósito.
 * El anticipo que pidió el personal no se vence aquí (hz:0e9fdf20:D1). Repetirlo es seguro: lo ya vencido no entra.
 */
export async function vencerDepositoSinPagar(
  db: Pick<Prisma.TransactionClient, 'reservation'>,
  cuales: Prisma.ReservationWhereInput,
  motivo: typeof MOTIVO_PLAZO_VENCIDO | typeof MOTIVO_SESION_VENCIDA,
): Promise<{ canceladas: number; soloSuDeposito: number }> {
  const sinPagar = { ...cuales, depositStatus: 'PENDING', depositRequestedAt: null } satisfies Prisma.ReservationWhereInput
  const canceladas = await db.reservation.updateMany({
    where: { ...sinPagar, status: { in: SIGUE_ESPERANDO } },
    data: {
      status: 'CANCELLED',
      cancelledAt: new Date(),
      cancelledBy: 'SYSTEM',
      cancellationReason: motivo,
      depositStatus: 'EXPIRED',
    },
  })
  const soloSuDeposito = await db.reservation.updateMany({
    where: { ...sinPagar, status: { notIn: SIGUE_ESPERANDO } },
    data: { depositStatus: 'EXPIRED' },
  })
  return { canceladas: canceladas.count, soloSuDeposito: soloSuDeposito.count }
}

/**
 * Lo que lee la página de la clienta (hz:fa9494ad:D15). Si alguien canceló antes de que pagara, el aviso de Stripe y el barrido dejan
 * «EXPIRED» igual: ahí no hubo depósito (como D8), para que no diga que se le pasó el plazo. Sin autor guardado, se deja como está.
 */
export const depositoParaLaClienta = <T extends string | null>(r: {
  status: string
  depositStatus: T
  cancelledBy?: string | null
  cancellationReason?: string | null
}): T | null =>
  r.status === 'CANCELLED' && r.depositStatus === 'EXPIRED' && r.cancelledBy && !cancelaPorVencimiento(r) ? null : r.depositStatus

export type DesenlaceDelCobro = 'CONFIRMADA' | 'COBRADA_EN_CANCELADA' | 'COBRADA' | 'SIN_CAMBIO'

export async function registrarCobroDelDeposito(
  tx: Prisma.TransactionClient,
  a: {
    reservationId: string
    checkoutSessionId: string
    paymentIntentId: string | null
    paidAt: Date
    desde: Array<'PENDING' | 'EXPIRED'>
  },
): Promise<DesenlaceDelCobro> {
  const [r] = await tx.$queryRaw<
    Array<{
      status: ReservationStatus
      depositStatus: string | null
      depositRequestedAt: Date | null
      checkoutSessionId: string | null
      cancelledBy: string | null
      cancellationReason: string | null
      classSessionId: string | null
    }>
  >`SELECT status, "depositStatus", "depositRequestedAt", "checkoutSessionId", "cancelledBy", "cancellationReason", "classSessionId"
      FROM "Reservation" WHERE id = ${a.reservationId} FOR UPDATE`
  if (!r || r.checkoutSessionId !== a.checkoutSessionId || !a.desde.includes(r.depositStatus as 'PENDING' | 'EXPIRED')) {
    return 'SIN_CAMBIO'
  }
  // Sólo el vencimiento del plazo del depósito (sus dos escritores y sus textos): «SYSTEM» también cancela una clase entera que
  // canceló el negocio (Codex 0-r3 #1), y ésa no se re-confirma. Tampoco la que venció por plazo y DESPUÉS el negocio canceló su
  // clase (la cancelación de la clase sólo toca reservas vivas, así que la vencida conserva su motivo: Codex 0-r4 #1).
  // hz:ea4f509b:D2 (Codex r9 #2): la clase se lee en OTRA sentencia, después de apartar la reserva. «Cancelar clase» aparta antes
  // las vencidas de su clase: si la tenía, aquí se espera a que termine y se lee la clase ya cancelada (con la misma sentencia, la
  // lectura de antes de esperar la veía viva). Si este cobro aparta primero y la revive, la cancelación la vuelve a cancelar después
  // con su devolución. Sin candado de clase aquí: ése trajo un interbloqueo (0-r6) y dos regresiones (0-r7).
  const vencida = r.status === 'CANCELLED' && r.depositStatus === 'EXPIRED' && cancelaPorVencimiento(r)
  const vencidaPorElPlazo = vencida && !(r.classSessionId && (await claseCancelada(tx, r.classSessionId)))
  const confirmar = r.status === 'PENDING' || r.status === 'CONFIRMED' || vencidaPorElPlazo
  await tx.reservation.update({
    where: { id: a.reservationId },
    data: {
      depositStatus: 'PAID',
      // hz:0e9fdf20:D1: tras un «No asistió», la hora en que se registró y no la del procesador: así se ve que nadie decidió sobre ese dinero.
      depositPaidAt: r.status === 'NO_SHOW' && loPidioElPersonal(r) ? new Date() : a.paidAt,
      depositProcessorRef: a.paymentIntentId,
      ...(confirmar ? { status: ReservationStatus.CONFIRMED, confirmedAt: new Date() } : {}),
    },
  })
  if (confirmar) return 'CONFIRMADA'
  if (r.status !== 'CANCELLED') return 'COBRADA'
  // La devolución queda pedida en la MISMA transacción que el cobro; la hace su único dueño (`devolucionDelDeposito.ts`). Sin el
  // cobro de Stripe no hay qué devolver solo: la alerta queda abierta para una persona.
  if (a.paymentIntentId) await tx.reservation.update({ where: { id: a.reservationId }, data: devolucionPedida() })
  await tx.moneyAnomaly.upsert({
    where: { stripeEventId_category: { stripeEventId: llaveDeLaAlerta(a.checkoutSessionId), category: CATEGORIA_COBRO_EN_CANCELADA } },
    create: {
      category: CATEGORIA_COBRO_EN_CANCELADA,
      reservationId: a.reservationId,
      stripeEventId: llaveDeLaAlerta(a.checkoutSessionId),
      expectedState: { status: 'CANCELLED', depositStatus: 'REFUNDED' },
      observedState: { status: r.status, depositStatus: 'PAID', cancelledBy: r.cancelledBy },
    },
    update: {},
  })
  logger.error('🚨 [RESERVATION DEPOSIT] Depósito cobrado sobre una reserva cancelada: se devuelve', { reservationId: a.reservationId })
  return 'COBRADA_EN_CANCELADA'
}

/**
 * Si el depósito ya quedó devuelto, la alerta de su cobro se marca resuelta. La llaman la devolución automática y, por si el proceso
 * cayó entre devolver y resolver, el aviso tardío del mismo cobro (Codex 0-r3 #4). Idempotente.
 */
export async function resolverAlertaSiYaSeDevolvio(
  db: Pick<Prisma.TransactionClient, 'reservation' | 'moneyAnomaly'>,
  a: { reservationId: string; venueId: string; checkoutSessionId: string },
) {
  const r = await db.reservation.findFirst({ where: { id: a.reservationId, venueId: a.venueId }, select: { depositStatus: true } })
  if (r?.depositStatus !== 'REFUNDED') return
  await db.moneyAnomaly.updateMany({
    where: { stripeEventId: llaveDeLaAlerta(a.checkoutSessionId), category: CATEGORIA_COBRO_EN_CANCELADA, resolvedAt: null },
    data: { resolvedAt: new Date(), resolvedBy: 'SYSTEM', resolution: 'Devuelto solo al registrar el cobro', resolutionKind: 'DEVUELTO' },
  })
}

async function claseCancelada(tx: Prisma.TransactionClient, classSessionId: string) {
  const [c] = await tx.$queryRaw<Array<{ status: string }>>`SELECT status FROM "ClassSession" WHERE id = ${classSessionId}`
  return c?.status === 'CANCELLED'
}

/** Una alerta por sesión de Stripe: el aviso, la app y la cita que nace pagada (D7) pueden pasar por aquí. */
export const llaveDeLaAlerta = (checkoutSessionId: string) => `deposito:${checkoutSessionId}`

/**
 * Después de confirmar la transacción del cobro: el depósito de una reserva ya cancelada se devuelve, sin retención (la cancelación
 * fue antes del cobro). Nunca lanza. Si quedó devuelto, la alerta de dinero que dejó el cobro se marca resuelta; si no, sigue abierta
 * para que alguien lo devuelva.
 */
export async function devolverCobroDeReservaCancelada(a: { reservationId: string; venueId: string; checkoutSessionId: string }) {
  try {
    await devolverDepositoPedido(a.reservationId, a.venueId)
    await resolverAlertaSiYaSeDevolvio(prisma, a)
  } catch (err) {
    logger.error('❌ [RESERVATION DEPOSIT] No se pudo devolver el depósito cobrado sobre una reserva cancelada', {
      reservationId: a.reservationId,
      err: (err as Error)?.message,
    })
  }
}
