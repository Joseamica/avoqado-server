/**
 * hz:0e9fdf20:D1 · «¿Qué pasó en la caja?»: el anticipo que pidió el personal, ya pagado y que nadie ha usado. El sistema no decide sobre
 * ese dinero: pregunta, y gana una sola de cuatro respuestas. Lo contestado se lee de la fila de la cita, siempre con ella tomada.
 */
import { Prisma, type Reservation } from '@prisma/client'
import { BadRequestError, ConflictError } from '@/errors/AppError'
import prisma from '@/utils/prismaClient'
import { ALIVE_ORDER_EXCLUDED_STATUSES } from './createOrderFromReservation'
import type { CobroAceptado } from './saldoEnLaCita'

type Db = Pick<Prisma.TransactionClient, 'reservation'>
type Cita = { venueId: string; reservationId: string }

export const enPesos = (d: Prisma.Decimal) =>
  `$${d.toNumber().toLocaleString('es-MX', { minimumFractionDigits: d.isInteger() ? 0 : 2, maximumFractionDigits: 2 })}`

/** De quién es el anticipo por el que se pregunta: sólo se decide en estas dos líneas. */
const LO_PIDIO_EL_PERSONAL = { depositRequestedAt: { not: null } } satisfies Prisma.ReservationWhereInput
export const loPidioElPersonal = (cita: Pick<Reservation, 'depositRequestedAt'>) => cita.depositRequestedAt != null
/** Lo que pide el personal es un «anticipo»; lo que se paga al reservar en línea, un «depósito» (hz:0e9fdf20:D4). */
export const palabraDelDeposito = (cita: Pick<Reservation, 'depositRequestedAt'>) => (loPidioElPersonal(cita) ? 'anticipo' : 'depósito')

/**
 * hz:0e9fdf20:D4 · ¿El CLIENTE pagó TODO al reservar? Con un servicio de precio variable no: su saldo dice $0.00 y todavía falta cobrar.
 * Lo que pidió el personal, aunque sea el total, sí se pregunta.
 */
export function pagoTodoAlReservar(cita: Pick<Reservation, 'depositRequestedAt' | 'cobroAceptado'>): boolean {
  const cobro = cita.cobroAceptado as Partial<CobroAceptado> | null
  return !loPidioElPersonal(cita) && cobro?.enLaCita === '0.00' && cobro.precioVariable !== true
}

const PAGADO_EN_LINEA = {
  status: 'COMPLETED',
  tenderType: { is: { systemKind: 'RESERVATION_PREPAYMENT' } },
} satisfies Prisma.PaymentWhereInput

/** Pagado, sin contestar y sin una cuenta que ya lo descuente. Un «No asistió» puesto con el anticipo ya pagado es una respuesta. */
export const whereTraeAnticipoSinUsar = (): Prisma.ReservationWhereInput => ({
  ...LO_PIDIO_EL_PERSONAL,
  depositPaidAt: { not: null },
  depositSettledAt: null,
  refundStatus: null,
  depositStatus: 'PAID',
  OR: [{ status: { notIn: ['CANCELLED', 'NO_SHOW'] } }, { status: 'NO_SHOW', depositPaidAt: { gte: prisma.reservation.fields.noShowAt } }],
  orders: {
    none: {
      OR: [{ status: { notIn: ALIVE_ORDER_EXCLUDED_STATUSES } }, { mergedIntoOrderId: { not: null } }],
      payments: { some: { ...PAGADO_EN_LINEA, type: { not: 'REFUND' } }, none: { ...PAGADO_EN_LINEA, type: 'REFUND' } },
    },
  },
})

export const traeAnticipoSinUsar = async (db: Db, { venueId, reservationId }: Cita) =>
  (await db.reservation.count({ where: { id: reservationId, venueId, ...whereTraeAnticipoSinUsar() } })) > 0

/** Lo que contesta quien iba a cancelarla o marcarla sin haber dicho qué pasó en la caja. */
export const DEPOSIT_NEEDS_ANSWER = 'DEPOSIT_NEEDS_ANSWER'

/** Empezada la cita con ese anticipo, ya sólo contesta el negocio: cancelarla o moverla decidiría por él qué pasa con el dinero. */
export const empezoConAnticipo = async (db: Db, cita: Cita, startsAt: Date, ahora: Date) =>
  startsAt <= ahora && (await traeAnticipoSinUsar(db, cita))
export const CITA_EMPEZADA_CON_ANTICIPO = 'Tu cita ya empezó. Llama al negocio'
export async function rechazarCambioSiEmpezo(db: Db, cita: Cita, startsAt: Date, ahora = new Date()) {
  if (await empezoConAnticipo(db, cita, startsAt, ahora)) throw new BadRequestError(CITA_EMPEZADA_CON_ANTICIPO, DEPOSIT_NEEDS_ANSWER)
}

export type Respuesta = 'NOT_CHARGED' | 'CHARGED_REMAINDER' | 'CHARGED_ALL' | 'NO_SHOW'

export const YA_CONTESTARON: Record<Respuesta, string> = {
  NOT_CHARGED: 'Ya contestaron que todavía no le cobraban: su cuenta ya trae el anticipo descontado.',
  CHARGED_REMAINDER: 'Ya contestaron que en la caja le cobraron sólo lo que faltaba.',
  CHARGED_ALL: 'Ya contestaron que en la caja le cobraron todo: se pidió devolver su anticipo.',
  NO_SHOW: 'Ya contestaron que no vino.',
}
export const YA_SE_DEVUELVE = 'Ya se pidió devolver su anticipo.'
export const DEPOSIT_ALREADY_ANSWERED = 'DEPOSIT_ALREADY_ANSWERED'
export const yaContestaron = (answer: Respuesta, texto = YA_CONTESTARON[answer]) =>
  new ConflictError(texto, DEPOSIT_ALREADY_ANSWERED, { answer })

/** `null`: no hay pregunta (cancelada, sin anticipo del personal, sin pagar, en disputa). `DEVUELTO`: «Devolver anticipo», sin contestarla. */
export async function respuestaDelAnticipo(tx: Db, cita: Cita): Promise<Respuesta | 'ABIERTA' | 'DEVUELTO' | null> {
  const r = await tx.reservation.findFirst({
    where: { id: cita.reservationId, venueId: cita.venueId, ...LO_PIDIO_EL_PERSONAL, status: { not: 'CANCELLED' } },
    select: {
      status: true,
      depositStatus: true,
      depositSettledAt: true,
      depositPaidAt: true,
      refundStatus: true,
      refundRequestedAt: true,
      noShowAt: true,
    },
  })
  if (!r) return null
  if (r.depositSettledAt) return r.refundStatus ? 'CHARGED_ALL' : 'CHARGED_REMAINDER'
  if (r.refundStatus) {
    // Se lo devolvieron después de contestar «No vino». Si la marcaron ya devuelto, nadie había contestado.
    const { noShowAt, depositPaidAt, refundRequestedAt } = r
    const noVino = r.status === 'NO_SHOW' && noShowAt && depositPaidAt && refundRequestedAt
    return noVino && depositPaidAt < noShowAt && noShowAt <= refundRequestedAt ? 'NO_SHOW' : 'DEVUELTO'
  }
  if (r.status === 'NO_SHOW' && r.depositStatus === 'FORFEITED') return 'NO_SHOW'
  if (r.depositStatus !== 'PAID') return null
  if (await traeAnticipoSinUsar(tx, cita)) return 'ABIERTA'
  if (r.status === 'NO_SHOW') return 'NO_SHOW'
  return r.status === 'CHECKED_IN' || r.status === 'COMPLETED' ? 'NOT_CHARGED' : null
}

/**
 * Quien contesta `la`, con la cita tomada: si ya contestaron OTRA cosa, 409 con lo que contestó la primera. `DEVUELTO` sólo le llega a
 * «Le cobramos todo»: el dinero ya va de regreso y falta marcar su llegada.
 */
export async function revisarRespuesta(tx: Db, cita: Cita, la: Respuesta) {
  const visto = await respuestaDelAnticipo(tx, cita)
  const dicho = visto === 'DEVUELTO' ? 'CHARGED_ALL' : visto
  if (dicho && dicho !== 'ABIERTA' && dicho !== la) throw yaContestaron(dicho, visto === 'DEVUELTO' ? YA_SE_DEVUELVE : undefined)
  return visto
}
