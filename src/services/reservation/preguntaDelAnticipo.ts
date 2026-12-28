/**
 * hz:0e9fdf20:D1 · «¿Qué pasó en la caja?»: lo que el CLIENTE ya pagó en línea y nadie ha usado ni decidido, lo haya pedido el personal o
 * pagado al reservar (hz:0e9fdf20:D4). El sistema no decide sobre ese dinero: pregunta, y gana una sola respuesta. Lo contestado se lee
 * de la fila de la cita, siempre con ella tomada.
 */
import { Prisma, type Reservation } from '@prisma/client'
import { BadRequestError, ConflictError } from '@/errors/AppError'
import prisma from '@/utils/prismaClient'
import { ALIVE_ORDER_EXCLUDED_STATUSES } from './createOrderFromReservation'
import { COMO_LO_DEJO } from './reservationPrepaymentPredicates'
import type { CobroAceptado } from './saldoEnLaCita'

type Db = Pick<Prisma.TransactionClient, 'reservation'>
type Cita = { venueId: string; reservationId: string }

export const enPesos = (d: Prisma.Decimal) =>
  `$${d.toNumber().toLocaleString('es-MX', { minimumFractionDigits: d.isInteger() ? 0 : 2, maximumFractionDigits: 2 })}`

export const loPidioElPersonal = (cita: Pick<Reservation, 'depositRequestedAt'>) => cita.depositRequestedAt != null
/** Lo que pide el personal es un «anticipo»; lo que se paga al reservar en línea, un «depósito» (hz:0e9fdf20:D4). */
/** «en línea», «en efectivo» o «por transferencia» (hz:0e9fdf20:D24). */
export const comoLoPago = (cita: Pick<Reservation, 'depositPaidWith'>) =>
  cita.depositPaidWith ? COMO_LO_DEJO[cita.depositPaidWith] : 'en línea'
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
/** La cuenta ya trae descontado lo pagado en línea, y no se le ha quitado. */
const LO_DESCUENTA = {
  payments: { some: { ...PAGADO_EN_LINEA, type: { not: 'REFUND' } }, none: { ...PAGADO_EN_LINEA, type: 'REFUND' } },
} satisfies Prisma.OrderWhereInput

const vivaOJuntadaConOtra = () =>
  ({ OR: [{ status: { notIn: ALIVE_ORDER_EXCLUDED_STATUSES } }, { mergedIntoOrderId: { not: null } }] }) satisfies Prisma.OrderWhereInput

/** La cuenta viva que ya descuenta lo pagado en línea, lo haya pedido el personal o no: esa cita nunca trae un anticipo sin usar. */
export const whereCuentaQueLoDescuenta = (): Prisma.OrderWhereInput => ({
  status: { notIn: ALIVE_ORDER_EXCLUDED_STATUSES },
  ...LO_DESCUENTA,
})

/**
 * hz:0e9fdf20:D5: lo «Pagado en línea» que descuentan hoy sus cuentas, vivas o juntadas con otra, neto de sus reversos («Deshacer
 * llegada» deja uno).
 */
export async function descontadoEnSusCuentas(
  db: Pick<Prisma.TransactionClient, 'payment'>,
  { venueId, reservationId }: Cita,
): Promise<Prisma.Decimal> {
  const { _sum } = await db.payment.aggregate({
    _sum: { amount: true },
    where: { ...PAGADO_EN_LINEA, order: { venueId, reservationId, ...vivaOJuntadaConOtra() } },
  })
  return _sum.amount ?? new Prisma.Decimal(0)
}

/** Lo contrario de `pagoTodoAlReservar`, por sus partes: negarlo entero deja fuera, en SQL, a quien no tiene nada guardado. */
const NO_PAGO_TODO: Prisma.ReservationWhereInput[] = [
  { depositRequestedAt: { not: null } },
  { cobroAceptado: { equals: Prisma.AnyNull } },
  { cobroAceptado: { path: ['enLaCita'], not: '0.00' } },
  { cobroAceptado: { path: ['precioVariable'], equals: true } },
]

/**
 * hz:0e9fdf20:D4 · DINERO SIN DECIDIR: pagado, sin devolver ni descontar en ninguna cuenta. A quien pagó todo no se le pregunta mientras
 * no llega ni en «No asistió» (ya no debía nada), salvo que haya pagado después de marcarla. Si ya llegó y su cuenta no lo trae (pagó
 * después, o no se pudo abrir), la caja se lo cobraría otra vez: ahí se pregunta a cualquiera, y cancelada también.
 * `depositPaidAt: { not: null }` va aunque diga PAID: quien no trae depósito da «no» y no «no sé», y el cierre automático lo niega.
 */
export const whereDepositoSinDecidir = (): Prisma.ReservationWhereInput => ({
  depositPaidAt: { not: null },
  depositSettledAt: null,
  refundStatus: null,
  depositStatus: 'PAID',
  OR: [
    { status: { in: ['PENDING', 'CONFIRMED'] }, OR: NO_PAGO_TODO },
    { status: 'NO_SHOW', OR: [...NO_PAGO_TODO, { depositPaidAt: { gte: prisma.reservation.fields.noShowAt } }] },
    { status: { in: ['CHECKED_IN', 'COMPLETED', 'CANCELLED'] } },
  ],
  orders: { none: { ...vivaOJuntadaConOtra(), ...LO_DESCUENTA } },
})

export const depositoSinDecidir = async (db: Db, { venueId, reservationId }: Cita) =>
  (await db.reservation.count({ where: { id: reservationId, venueId, ...whereDepositoSinDecidir() } })) > 0

/** Lo que contesta quien iba a cancelarla o marcarla sin haber dicho qué pasó en la caja. */
export const DEPOSIT_NEEDS_ANSWER = 'DEPOSIT_NEEDS_ANSWER'

/**
 * Empezada la cita con algo pagado en línea, ya sólo contesta el negocio: que el CLIENTE la cancele o la mueva decidiría por él qué pasa
 * con el dinero. También con todo pagado al reservar (hz:0e9fdf20:D4).
 */
export const empezoConAnticipo = async (db: Db, { venueId, reservationId }: Cita, startsAt: Date, ahora: Date) =>
  startsAt <= ahora &&
  (await db.reservation.count({ where: { id: reservationId, venueId, depositStatus: 'PAID', refundStatus: null } })) > 0
export const CITA_EMPEZADA_CON_ANTICIPO = 'Tu cita ya empezó. Llama al negocio'
export async function rechazarCambioSiEmpezo(db: Db, cita: Cita, startsAt: Date, ahora = new Date()) {
  if (await empezoConAnticipo(db, cita, startsAt, ahora)) throw new BadRequestError(CITA_EMPEZADA_CON_ANTICIPO, DEPOSIT_NEEDS_ANSWER)
}

type CitaConDeposito = {
  guestName: string | null
  customer: { firstName: string | null } | null
  depositAmount: Prisma.Decimal | null
  depositRequestedAt: Date | null
}
export const loQueTrae = (cita: CitaConDeposito) =>
  `${cita.guestName || cita.customer?.firstName || 'El cliente'} trae ${enPesos(cita.depositAmount!)} de ${palabraDelDeposito(cita)}`
/** Lo que contesta el personal que iba a cancelarla sin haber dicho qué pasó en la caja. */
export const textoPrimeroDi = (cita: CitaConDeposito) => `${loQueTrae(cita)} y su cita ya empezó. Primero di qué pasó en la caja`

/** `KEPT`: cancelada, y el negocio se lo queda (hz:0e9fdf20:D4). */
export type Respuesta = 'NOT_CHARGED' | 'CHARGED_REMAINDER' | 'CHARGED_ALL' | 'NO_SHOW' | 'KEPT'

export function textoDeLaRespuesta(r: Respuesta | 'DEVUELTO', cita: Pick<Reservation, 'depositRequestedAt'>): string {
  const palabra = palabraDelDeposito(cita)
  return {
    NOT_CHARGED: `Ya contestaron que todavía no le cobraban: su cuenta ya trae el ${palabra} descontado.`,
    CHARGED_REMAINDER: 'Ya contestaron que en la caja le cobraron sólo lo que faltaba.',
    CHARGED_ALL: `Ya contestaron que en la caja le cobraron todo: se pidió devolver su ${palabra}.`,
    NO_SHOW: 'Ya contestaron que no vino.',
    KEPT: 'Ya contestaron que el negocio se lo queda.',
    DEVUELTO: `Ya se pidió devolver su ${palabra}.`,
  }[r]
}
export const DEPOSIT_ALREADY_ANSWERED = 'DEPOSIT_ALREADY_ANSWERED'
export const yaContestaron = (dicho: Respuesta | 'DEVUELTO', cita: Pick<Reservation, 'depositRequestedAt'>) =>
  new ConflictError(textoDeLaRespuesta(dicho, cita), DEPOSIT_ALREADY_ANSWERED, { answer: dicho === 'DEVUELTO' ? 'CHARGED_ALL' : dicho })

/**
 * `null`: no hay pregunta (sin pagar, reclamado al banco, se lo regresó el banco, o pagó todo y no ha llegado). `DEVUELTO`: se devolvió
 * sin contestarla.
 */
export async function respuestaDelAnticipo(tx: Db, cita: Cita): Promise<Respuesta | 'ABIERTA' | 'DEVUELTO' | null> {
  const r = await tx.reservation.findFirst({
    where: { id: cita.reservationId, venueId: cita.venueId },
    select: {
      depositRequestedAt: true,
      cobroAceptado: true,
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
  // hz:0e9fdf20:D5: el reclamo borra `refundStatus`; sin esto, «Le cobramos todo» se leería como «le cobraron sólo lo que faltaba».
  if (r.depositStatus === 'DISPUTED' || (r.depositStatus === 'REFUNDED' && !r.refundStatus)) return null
  if (r.depositSettledAt) return r.refundStatus ? 'CHARGED_ALL' : 'CHARGED_REMAINDER'
  if (r.refundStatus) {
    // Se lo devolvieron después de contestar «No vino». Si la marcaron ya devuelto, nadie había contestado.
    const { noShowAt, depositPaidAt, refundRequestedAt } = r
    const noVino = r.status === 'NO_SHOW' && noShowAt && depositPaidAt && refundRequestedAt
    return noVino && depositPaidAt < noShowAt && noShowAt <= refundRequestedAt ? 'NO_SHOW' : 'DEVUELTO'
  }
  if (r.depositStatus === 'FORFEITED' && r.status === 'CANCELLED') return 'KEPT'
  if (r.depositStatus === 'FORFEITED' && r.status === 'NO_SHOW') return 'NO_SHOW'
  if (r.depositStatus !== 'PAID') return null
  if (await depositoSinDecidir(tx, cita)) return 'ABIERTA'
  if (r.status === 'NO_SHOW') return pagoTodoAlReservar(r) ? null : 'NO_SHOW'
  return r.status === 'CHECKED_IN' || r.status === 'COMPLETED' ? 'NOT_CHARGED' : null
}

/**
 * Quien contesta `la`, con la cita tomada: si ya contestaron OTRA cosa, 409 con lo que contestó la primera. `DEVUELTO` sólo le llega a
 * «Le cobramos todo»: el dinero ya va de regreso y falta marcar su llegada.
 */
export async function revisarRespuesta(tx: Db, cita: Cita, la: Respuesta) {
  const visto = await respuestaDelAnticipo(tx, cita)
  const dicho = visto === 'DEVUELTO' ? 'CHARGED_ALL' : visto
  if (!visto || visto === 'ABIERTA' || dicho === la) return visto
  const { venueId, reservationId: id } = cita
  throw yaContestaron(visto, await tx.reservation.findFirstOrThrow({ where: { id, venueId }, select: { depositRequestedAt: true } }))
}
