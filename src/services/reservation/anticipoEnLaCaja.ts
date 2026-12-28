/**
 * hz:0e9fdf20:D24 · El dinero de un anticipo que se deja en la caja del negocio (`depositPaidWith`), no en línea. El anticipo vive en la cita,
 * como el que se paga con la liga; aquí sólo entra y sale por la caja. Primero se registra y después se entrega: quien llega segundo recibe un
 * 409 con quién lo hizo, y no entrega nada. La cita ya viene tomada (`FOR UPDATE`) de quien llama.
 */
import { Prisma, type Reservation } from '@prisma/client'
import { formatInTimeZone } from 'date-fns-tz'
import { BadRequestError, ConflictError, NotFoundError } from '@/errors/AppError'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import { cajaDeLaPeticion } from '@/services/shared/cajaDelAparato'
import { cajaAbiertaBloqueadaEnTx, movimientoDeCajaEnTx } from '@/services/shared/cashDrawerPosting'
import { ORDER_LOCK_WAIT_BUDGET } from '@/services/shared/paymentShiftClaim'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { enPesos } from './preguntaDelAnticipo'
import { COMO_LO_DEJO, type DejadoEnLaCaja } from './reservationPrepaymentPredicates'

type Cita = Pick<Reservation, 'id' | 'venueId' | 'confirmationCode' | 'depositAmount'>
export interface EnLaCaja {
  paidWith: DejadoEnLaCaja
  /** La caja abierta que vio quien lo registra. Sólo con efectivo. */
  cashSessionId?: string
  /** `Idempotency-Key` del toque: con ella se sabe después cómo quedó, lo pregunte quien lo pregunte (`comoQuedoEsteToque`). */
  llave?: string
}

export const RECIBIDO = 'RESERVATION_DEPOSIT_RECEIVED'
export const DEVUELTO = 'RESERVATION_DEPOSIT_PAID_BACK'
type Movimiento = typeof RECIBIDO | typeof DEVUELTO
/** Un toque que se preguntó y no había quedado: si llega después, ya no se registra. */
export const DESCARTADO = 'RESERVATION_DEPOSIT_ATTEMPT_DISCARDED'

/** Quién lo recibió o lo devolvió, y cuándo: lo dice la bitácora que se escribió con ese dinero. */
export async function quienLoRegistro(db: Pick<Prisma.TransactionClient, 'activityLog'>, reservationId: string, action: Movimiento) {
  const fila = await db.activityLog.findFirst({
    where: { entity: 'Reservation', entityId: reservationId, action },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true, staff: { select: { firstName: true, lastName: true } } },
  })
  return fila && { nombre: [fila.staff?.firstName, fila.staff?.lastName].filter(Boolean).join(' ').trim() || null, cuando: fila.createdAt }
}

/** Una cita recibe y devuelve su anticipo una sola vez: el índice único rechaza un segundo movimiento. */
const llaveDelMovimiento = (action: Movimiento, id: string) => `${action === RECIBIDO ? 'resdep-in' : 'resdep-out'}:${id}`

/** Lo que dejó ESTE toque en la bitácora de la cita; `null`, nada. `cashEvent`: su movimiento, o `null` si fue por transferencia. */
async function buscarToque(tx: Prisma.TransactionClient, cita: Cita, action: Movimiento, llave: string) {
  const suyo = await tx.activityLog.findFirst({
    where: {
      entity: 'Reservation',
      entityId: cita.id,
      action: { in: [action, DESCARTADO] },
      data: { path: ['idempotencyKey'], equals: llave },
    },
    select: { action: true },
  })
  if (!suyo) return null
  if (suyo.action === DESCARTADO) return DESCARTADO
  return {
    // ve-posteriores: búsqueda por llave del movimiento de esta cita; no suma nada
    cashEvent: await tx.cashDrawerEvent.findFirst({ where: { venueId: cita.venueId, localId: llaveDelMovimiento(action, cita.id) } }),
  }
}

/**
 * ¿Ya lo registró este mismo toque? Se mira antes que nada: lo que haya pasado después con ese anticipo no cambia lo que hizo. Quien perdió la
 * respuesta no ha entregado nada todavía: con «ya se devolvió, no entregues» el CLIENTE se quedaría sin su dinero (Codex código r1 #1).
 */
export async function loQueRegistroEsteToque(tx: Prisma.TransactionClient, cita: Cita, action: Movimiento, llave?: string) {
  const suyo = llave ? await buscarToque(tx, cita, action, llave) : null
  if (suyo === DESCARTADO) throw new ConflictError('Ese intento ya se había descartado. Hazlo otra vez.', 'DEPOSIT_ATTEMPT_DISCARDED')
  return suyo
}

/** «Ya se devolvió: $300 en efectivo, Lupita Gómez, 28/12 11:03, caja «Recepción». No entregues otra vez.» */
export async function yaSeRegistro(tx: Prisma.TransactionClient, cita: Cita & Pick<Reservation, 'depositPaidWith'>, action: Movimiento) {
  const [quien, venue, movimiento] = await Promise.all([
    quienLoRegistro(tx, cita.id, action),
    tx.venue.findUnique({ where: { id: cita.venueId }, select: { timezone: true } }),
    // ve-posteriores: búsqueda por llave, para decir en qué caja quedó; no suma nada
    tx.cashDrawerEvent.findFirst({
      where: { venueId: cita.venueId, localId: llaveDelMovimiento(action, cita.id) },
      select: { session: { select: { deviceName: true, cashRegister: { select: { name: true } } } } },
    }),
  ])
  const caja = movimiento?.session.cashRegister?.name ?? movimiento?.session.deviceName
  const como = cita.depositPaidWith ? ` ${COMO_LO_DEJO[cita.depositPaidWith]}` : ''
  const datos = [
    `${enPesos(cita.depositAmount!)}${como}`,
    quien?.nombre,
    quien && formatInTimeZone(quien.cuando, venue?.timezone || 'America/Mexico_City', 'dd/MM HH:mm'),
    caja && `caja «${caja}»`,
  ]
    .filter(Boolean)
    .join(', ')
  return action === DEVUELTO
    ? new ConflictError(`Ya se devolvió: ${datos}. No entregues otra vez.`, 'DEPOSIT_ALREADY_REFUNDED')
    : new ConflictError(`Ya dejó su anticipo: ${datos}. No le cobres otro.`, 'DEPOSIT_ALREADY_PAID')
}

/** La caja abierta de ESTE aparato, si es la que vio quien lo registra. Bloqueada: un corte a la vez espera o ya la cerró. */
export async function cajaQueVio(tx: Prisma.TransactionClient, venueId: string, cashSessionId: string | undefined, para: string) {
  if (!cashSessionId) throw new BadRequestError('Falta decir en qué caja.', 'CASH_SESSION_REQUIRED')
  const abierta = await cajaAbiertaBloqueadaEnTx(tx, venueId, await cajaDeLaPeticion(tx, venueId))
  if (!abierta) throw new ConflictError(`Abre la caja para ${para}.`, 'CASH_DRAWER_NOT_OPEN')
  if (abierta !== cashSessionId) throw new ConflictError('La caja cambió. Revísala e intenta de nuevo.', 'CASH_SESSION_CHANGED')
  return abierta
}

/** Registra que entró o salió: el movimiento de caja, sólo con efectivo, y su bitácora. Va en la transacción que escribe la cita. */
export async function registrarEnLaCajaEnTx(
  tx: Prisma.TransactionClient,
  a: { cita: Cita; amount: Prisma.Decimal; staffId: string; action: Movimiento; datos?: Record<string, string> } & EnLaCaja,
) {
  const { cita, amount, staffId, action, paidWith } = a
  const entra = action === RECIBIDO
  const cashEvent =
    paidWith === 'CASH'
      ? await movimientoDeCajaEnTx(tx, {
          venueId: cita.venueId,
          sessionId: await cajaQueVio(
            tx,
            cita.venueId,
            a.cashSessionId,
            entra ? 'recibir el anticipo en efectivo' : 'devolver el anticipo en efectivo',
          ),
          type: entra ? 'PAY_IN' : 'PAY_OUT',
          amount,
          staffId,
          note: `${entra ? 'Anticipo' : 'Devolución del anticipo'} de la cita ${cita.confirmationCode}`,
          localId: llaveDelMovimiento(action, cita.id),
        })
      : null
  await writeLegacyActivityAuditTx(tx, {
    staffId,
    venueId: cita.venueId,
    action,
    entity: 'Reservation',
    entityId: cita.id,
    data: {
      confirmationCode: cita.confirmationCode,
      amount: amount.toFixed(2),
      paidWith,
      ...(cashEvent ? { cashDrawerEventId: cashEvent.id } : {}),
      ...(a.llave ? { idempotencyKey: a.llave } : {}),
      ...a.datos,
    },
  })
  return cashEvent
}

/** ¿Sigue en la caja para devolvérselo? También lo que el negocio ya se había quedado, para perdonarlo. */
export const sigueEnLaCaja = (r: Pick<Reservation, 'depositPaidWith' | 'depositStatus' | 'refundStatus' | 'depositSettledAt'>): boolean =>
  r.depositPaidWith != null && (r.depositStatus === 'PAID' || r.depositStatus === 'FORFEITED') && !r.refundStatus && !r.depositSettledAt

/**
 * «Revisar»: la caja se quedó sin respuesta. Dice cómo quedó ESE toque y nunca mueve dinero: repetirlo podía registrar por primera vez algo que
 * nadie autorizó (Codex código r2 #2). Si no había quedado se descarta aquí, con la cita tomada, y si todavía viene en camino ya no entra: así
 * lo hace Square (`CancelPaymentByIdempotencyKey`).
 */
export async function comoQuedoEsteToque(a: {
  venueId: string
  reservationId: string
  staffId: string
  action: Movimiento
  llave: string
}) {
  const { venueId, reservationId: id, staffId, action, llave } = a
  const r = await withDeadlockRetry(
    async tx => {
      await tx.$queryRaw`SELECT id FROM "Reservation" WHERE id = ${id} AND "venueId" = ${venueId} FOR UPDATE`
      const cita = await tx.reservation.findFirst({ where: { id, venueId } })
      if (!cita) throw new NotFoundError('Reservación no encontrada')
      const suyo = await buscarToque(tx, cita, action, llave)
      if (suyo && suyo !== DESCARTADO) return { cita, ...suyo }
      if (!suyo)
        await writeLegacyActivityAuditTx(tx, {
          staffId,
          venueId,
          action: DESCARTADO,
          entity: 'Reservation',
          entityId: id,
          data: { confirmationCode: cita.confirmationCode, movement: action, idempotencyKey: llave },
        })
      // Otra persona lo hizo mientras tanto: se dice quién, para que nadie cobre ni entregue otra vez.
      const yaEsta = cita.depositPaidWith && (action === DEVUELTO ? cita.refundStatus : cita.depositStatus === 'PAID')
      if (yaEsta) return (await yaSeRegistro(tx, cita, action)).message
      return action === DEVUELTO
        ? 'No quedó registrada: no le entregues nada. Si se le va a devolver, hazlo otra vez.'
        : 'No quedó registrado. Si ya te dio el dinero, recíbelo otra vez.'
    },
    { etiqueta: 'comoQuedoEsteToque', ...ORDER_LOCK_WAIT_BUDGET },
  )
  // Se lanza ya con el descarte guardado.
  if (typeof r === 'string') throw new ConflictError(r, 'DEPOSIT_ATTEMPT_DISCARDED')
  return r
}
