/**
 * hz:0e9fdf20:D4 · Qué pasa con el dinero que el CLIENTE pagó en línea: se le devuelve, se lo queda el negocio o ya se le descontó en la
 * caja. `decidirDeposito` es la única que lo escribe, con la fila de la cita tomada: de dos ventanas gana la primera.
 * No importa `reservation.dashboard.service` ni `anticipoDelPersonal.service`: los dos la usan.
 */
import { Prisma, type Reservation } from '@prisma/client'
import logger from '@/config/logger'
import { ConflictError, NotFoundError } from '@/errors/AppError'
import { logAction } from '@/services/dashboard/activity-log.service'
import { devolucionPedida, devolverDepositoPedido } from '@/services/payments/devolucionDelDeposito'
import { conPlazo } from '@/utils/conPlazo'
import { avisarDecisionDelDeposito } from './avisosDeClase'
import { depositoSinDecidir } from './preguntaDelAnticipo'

const ACCION = {
  REFUND: 'RESERVATION_DEPOSIT_REFUND_REQUESTED',
  KEEP: 'RESERVATION_DEPOSIT_KEPT',
  SETTLED: 'RESERVATION_DEPOSIT_SETTLED',
} as const
export type DecisionDelDeposito = keyof typeof ACCION

/** Lo que llega de una app o del panel. Cualquier otra cosa es «no dijo nada», como una app que no lo conoce. */
export const leerDecision = (valor: unknown): DecisionDelDeposito | undefined =>
  valor === 'REFUND' || valor === 'KEEP' || valor === 'SETTLED' ? valor : undefined

/**
 * Con la cita tomada: si la reagendaron mientras una persona decidía, no se escribe nada. Sin la hora que veía (apps de antes), pasa.
 * `decide`: si dijo qué se hace con lo que ya pagó; si no, no se le habla de dinero.
 */
export function revisarHoraVista(cita: Pick<Reservation, 'startsAt'>, startsAtVisto?: Date, decide = true): void {
  if (startsAtVisto && cita.startsAt.getTime() !== startsAtVisto.getTime())
    throw new ConflictError(
      decide
        ? 'La cita cambió de hora. Revísala antes de decir qué hacemos con su dinero.'
        : 'La cita cambió de hora. Revísala antes de seguir.',
      'APPOINTMENT_TIME_CHANGED',
    )
}

type CitaConSuCobro = Pick<Reservation, 'depositProcessorRef'>
/** Se le devuelve o se lo queda el negocio. Sin su cobro (`depositProcessorRef`) no hay por dónde devolverlo. */
export const devolverONo = (cita: CitaConSuCobro): Array<'REFUND' | 'KEEP'> => (cita.depositProcessorRef ? ['REFUND', 'KEEP'] : ['KEEP'])

/** Se pagó y sigue ahí para devolvérselo al CLIENTE: también lo que el negocio ya se había quedado, para perdonarlo. */
export const sigueParaDevolver = (
  cita: CitaConSuCobro & Pick<Reservation, 'depositStatus' | 'refundStatus' | 'depositSettledAt'>,
): boolean =>
  (cita.depositStatus === 'PAID' || cita.depositStatus === 'FORFEITED') &&
  !cita.refundStatus &&
  !cita.depositSettledAt &&
  cita.depositProcessorRef != null

type PoliticaDelDeposito = { forfeitDeposit: boolean; minHoursBeforeStart: number | null }

/**
 * Qué se le pregunta a una persona al cancelar una cita con depósito pagado; vacío, se devuelve sin preguntar. Se pregunta si ya empezó, o
 * si es tarde y el negocio prendió «Perder depósito al cancelar».
 */
export function opcionesAlCancelar(
  cita: Pick<Reservation, 'startsAt' | 'depositProcessorRef'>,
  cancelacion: PoliticaDelDeposito,
  ahora: Date,
): DecisionDelDeposito[] {
  if (cita.startsAt <= ahora) return [...devolverONo(cita), 'SETTLED']
  const horasQueFaltan = (cita.startsAt.getTime() - ahora.getTime()) / 3_600_000
  const tarde = cancelacion.forfeitDeposit && horasQueFaltan < (cancelacion.minHoursBeforeStart ?? 0)
  return tarde || !cita.depositProcessorRef ? devolverONo(cita) : []
}

/**
 * Lo que se decide al cancelar; `null`, queda sin decidir. Lo que contestó una ventana vieja y ya no aplica no decide nada: tampoco
 * devolver, que nadie lo dijo.
 */
export function decisionAlCancelar(
  cita: Pick<Reservation, 'startsAt' | 'depositProcessorRef'>,
  cancelacion: PoliticaDelDeposito,
  ahora: Date,
  dicha?: DecisionDelDeposito,
): DecisionDelDeposito | null {
  const opciones = opcionesAlCancelar(cita, cancelacion, ahora)
  if (!dicha) return opciones.length ? null : 'REFUND'
  return dicha === 'REFUND' || opciones.includes(dicha) ? dicha : null
}

/**
 * `REPETIDA`: ya estaba decidido eso mismo. `NO_APLICA`: con la cita como está, no se puede. Ninguna de las dos escribe.
 * `soloSinDecidir`: tampoco si ya se decidió otra cosa; así una ventana vieja no perdona lo que otra persona acaba de retener.
 * `startsAtVisto`: la hora que veía quien decidió. Se compara después de `REPETIDA`: repetir lo ya hecho nunca choca.
 * La cuenta que lo descontaba la anula antes quien llama (`devolverEnTx`).
 */
export async function decidirDeposito(
  tx: Prisma.TransactionClient,
  a: {
    venueId: string
    reservationId: string
    decision: DecisionDelDeposito
    now?: Date
    soloSinDecidir?: boolean
    startsAtVisto?: Date
  },
): Promise<{ cita: Reservation; resultado: 'APLICADA' | 'REPETIDA' | 'NO_APLICA' }> {
  const { venueId, reservationId: id, decision, now = new Date(), soloSinDecidir } = a
  await tx.$queryRaw`SELECT id FROM "Reservation" WHERE id = ${id} AND "venueId" = ${venueId} FOR UPDATE`
  const cita = await tx.reservation.findFirst({ where: { id, venueId } })
  if (!cita) throw new NotFoundError('Reservacion no encontrada')
  const { status, startsAt, cancelledAt, depositStatus, depositSettledAt, refundStatus } = cita
  const pagado = depositStatus === 'PAID' && !refundStatus && !depositSettledAt

  let repetida: boolean, sePuede: boolean, data: Prisma.ReservationUpdateInput
  if (decision === 'REFUND') {
    repetida = refundStatus != null
    sePuede = sigueParaDevolver(cita)
    data = { depositStatus: 'PAID', ...devolucionPedida(now) }
  } else if (decision === 'KEEP') {
    repetida = depositStatus === 'FORFEITED'
    sePuede = pagado && (status === 'NO_SHOW' || status === 'CANCELLED')
    data = { depositStatus: 'FORFEITED' }
  } else {
    repetida = depositSettledAt != null
    // Cancelada antes de empezar, en la caja no pudo pasar nada. Si no se canceló, lo contesta `cobradoEnTx` con su llegada.
    sePuede = pagado && status === 'CANCELLED' && cancelledAt != null && startsAt <= cancelledAt
    data = { depositSettledAt: now }
  }
  if (repetida) return { cita, resultado: 'REPETIDA' }
  if (!sePuede || (soloSinDecidir && !(await depositoSinDecidir(tx, { venueId, reservationId: id }))))
    return { cita, resultado: 'NO_APLICA' }
  revisarHoraVista(cita, a.startsAtVisto)
  return { cita: await tx.reservation.update({ where: { id, venueId }, data }), resultado: 'APLICADA' }
}

/** Lo que sigue a una decisión ya guardada: su bitácora, mandar la devolución y avisarle al CLIENTE. Nunca lanza: lo decidido ya quedó. */
export async function trasDecidir(a: {
  cita: Reservation
  decision: DecisionDelDeposito
  staffId: string
  procedencia?: Record<string, string>
  /** Avisarle al CLIENTE, si no vino o su cita ya estaba cancelada. No al cancelarla (su aviso ya lo dice) ni en lo que contesta la caja. */
  avisar?: boolean
  datos?: Record<string, unknown>
}): Promise<void> {
  const { cita, decision, staffId } = a
  void logAction({
    staffId,
    venueId: cita.venueId,
    action: ACCION[decision],
    entity: 'Reservation',
    entityId: cita.id,
    data: { confirmationCode: cita.confirmationCode, amount: cita.depositAmount?.toFixed(2), ...a.datos, ...a.procedencia },
  })
  // Ya quedó pedida: si esto falla, la manda el reintento (`reintentarDevolucionesPedidas`).
  if (decision === 'REFUND')
    try {
      // hz:0e9fdf20:D1: si Stripe no contesta en 10 s, la ficha dice «en proceso» y el intento sigue solo.
      await conPlazo(devolverDepositoPedido(cita.id, cita.venueId), 10_000)
    } catch (error) {
      logger.error('[ANTICIPO] La devolución quedó pedida, pero sin confirmar', { reservationId: cita.id, error })
    }
  // Después de intentarla: si el banco no la aceptó, no se le dice que se le regresó.
  if (a.avisar && (cita.status === 'NO_SHOW' || cita.status === 'CANCELLED'))
    void avisarDecisionDelDeposito({ venueId: cita.venueId, reservationIds: [cita.id] })
}
