/**
 * hz:0e9fdf20:D24 · El dinero de un anticipo que se deja en la caja del negocio (`depositPaidWith`), no en línea. El anticipo vive en la cita,
 * como el que se paga con la liga; aquí sólo entra y sale por la caja. Primero se registra y después se entrega: quien llega segundo recibe un
 * 409 con quién lo hizo, y no entrega nada. La cita ya viene tomada (`FOR UPDATE`) de quien llama.
 */
import { Prisma, type Reservation } from '@prisma/client'
import { formatInTimeZone } from 'date-fns-tz'
import { BadRequestError, ConflictError } from '@/errors/AppError'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import { cajaDeLaPeticion } from '@/services/shared/cajaDelAparato'
import { cajaAbiertaBloqueadaEnTx, movimientoDeCajaEnTx } from '@/services/shared/cashDrawerPosting'
import { enPesos } from './preguntaDelAnticipo'
import { COMO_LO_DEJO, type DejadoEnLaCaja } from './reservationPrepaymentPredicates'

type Cita = Pick<Reservation, 'id' | 'venueId' | 'confirmationCode' | 'depositAmount'>
export interface EnLaCaja {
  paidWith: DejadoEnLaCaja
  /** La caja abierta que vio quien lo registra. Sólo con efectivo. */
  cashSessionId?: string
  /** `Idempotency-Key` del toque. Repetido, contesta lo de la primera vez aunque lo mande otra persona o ya hayan pasado sus 24 h. */
  llave?: string
}

export const RECIBIDO = 'RESERVATION_DEPOSIT_RECEIVED'
export const DEVUELTO = 'RESERVATION_DEPOSIT_PAID_BACK'
type Movimiento = typeof RECIBIDO | typeof DEVUELTO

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

/**
 * ¿Lo registró ESTE mismo toque? Quien perdió la respuesta no ha entregado (ni recibido) nada todavía: con «ya se devolvió, no entregues» el
 * CLIENTE se quedaría sin su dinero (Codex código r1 #1). `cashEvent`: su movimiento, o `null` si fue por transferencia.
 */
export async function loQueRegistroEsteToque(tx: Prisma.TransactionClient, cita: Cita, action: Movimiento, llave?: string) {
  if (!llave) return null
  const suyo = await tx.activityLog.findFirst({
    where: { entity: 'Reservation', entityId: cita.id, action, data: { path: ['idempotencyKey'], equals: llave } },
    select: { id: true },
  })
  if (!suyo) return null
  return {
    cashEvent: await tx.cashDrawerEvent.findFirst({ where: { venueId: cita.venueId, localId: llaveDelMovimiento(action, cita.id) } }),
  }
}

/** «Ya se devolvió: $300 en efectivo, Lupita Gómez, 28/12 11:03, caja «Recepción». No entregues otra vez.» */
export async function yaSeRegistro(tx: Prisma.TransactionClient, cita: Cita & Pick<Reservation, 'depositPaidWith'>, action: Movimiento) {
  const [quien, venue, movimiento] = await Promise.all([
    quienLoRegistro(tx, cita.id, action),
    tx.venue.findUnique({ where: { id: cita.venueId }, select: { timezone: true } }),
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
