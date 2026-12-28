/**
 * hz:0e9fdf20:D24 · «Efectivo» o «Transferencia»: el CLIENTE deja su anticipo en la caja. Queda en la cita igual que si hubiera pagado la
 * liga (su cuenta nace con él descontado), y el efectivo entra a la caja abierta de ese aparato en la misma transacción.
 */
import type { Prisma, Reservation } from '@prisma/client'
import { BadRequestError, ConflictError, NotFoundError } from '@/errors/AppError'
import { reservaCambiada } from '@/services/dashboard/reservation.dashboard.service'
import { ORDER_LOCK_WAIT_BUDGET } from '@/services/shared/paymentShiftClaim'
import prisma from '@/utils/prismaClient'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { revisarCita, vencerSuLiga, yaLoPago } from './anticipoDelPersonal.service'
import {
  cajaQueVio,
  DEVUELTO,
  type EnLaCaja,
  loQueRegistroEsteToque,
  RECIBIDO,
  registrarEnLaCajaEnTx,
  yaSeRegistro,
} from './anticipoEnLaCaja'
import { avisarCitaConfirmada } from './avisoDeCitaConfirmada'
import { enPesos } from './preguntaDelAnticipo'

export interface Recibir extends EnLaCaja {
  venueId: string
  reservationId: string
  staffId: string
  amount: Prisma.Decimal
  /** Cuándo se pidió el anticipo que veía quien lo recibe; `null`, no veía ninguno. Si ya es otro, no se recibe. */
  pedidoEl: Date | null
}

const cambio = () => new ConflictError('El anticipo cambió. Revísalo antes de recibir el dinero.', 'DEPOSIT_REQUEST_CHANGED')

/** La nota que el alta en línea le dejó al negocio cuando no pudo cobrar: con un anticipo ya recibido, «debe $800» es falso. */
const NOTA_DE_QUE_DEBE_TODO = /(?: • )?\[PAY-AT-VENUE\] Cliente debe \$[\d.,]+ al llegar \(no se pudo cobrar en línea\)/g
export const sinLaNotaDeQueDebeTodo = (notas: string | null) => notas?.replace(NOTA_DE_QUE_DEBE_TODO, '').replace(/^ • /, '').trim() || null

const yaLoDejo = ({ depositStatus }: Reservation) => depositStatus === 'PAID' || depositStatus === 'FORFEITED'

/**
 * «Revisar» no encontró ese toque: qué hace quien cree que ya tiene el dinero (Codex código r3 #2). Si otra caja lo registró, se dice quién y
 * nada más: dos pueden estar viendo la misma transferencia, y con «regrésaselo» saldría dos veces (r4). Con la cita tomada.
 */
export async function siNoQuedoRecibido(tx: Prisma.TransactionClient, cita: Reservation) {
  if (cita.depositPaidWith) return (await yaSeRegistro(tx, cita, cita.refundStatus ? DEVUELTO : RECIBIDO)).message
  const { id: reservationId, venueId } = cita
  const no = yaLoDejo(cita)
    ? yaLoPago()
    : (await revisarCita(tx, { venueId, reservationId, cobraEnLinea: () => true, enLaCaja: true })).rechazo
  return no
    ? `No quedó registrado. ${no.message} Si ya te dio el dinero y nadie se lo ha regresado, regrésaselo.`
    : 'No quedó registrado. Si ya te dio el dinero, recíbelo otra vez.'
}

/** `null`: su liga ya no es la que se venció; hay que vencer la de ahora y empezar otra vez. */
export async function recibirEnTx(tx: Prisma.TransactionClient, a: Recibir, ligaVencida: string | null) {
  const { venueId, reservationId: id, amount, paidWith } = a
  await tx.$queryRaw`SELECT id FROM "Reservation" WHERE id = ${id} AND "venueId" = ${venueId} FOR UPDATE`
  const cita = await tx.reservation.findFirst({ where: { id, venueId } })
  if (!cita) throw new NotFoundError('Reservación no encontrada')
  const suyo = await loQueRegistroEsteToque(tx, cita, RECIBIDO, a.llave)
  if (suyo) return { cita, ...suyo, repetido: true }
  if (cita.changedToReservationId) throw await reservaCambiada(venueId, id, tx)
  // Quien llega segundo se entera de quién lo recibió, no sólo de que «cambió».
  if (yaLoDejo(cita)) throw cita.depositPaidWith ? await yaSeRegistro(tx, cita, RECIBIDO) : yaLoPago()
  if ((a.pedidoEl?.getTime() ?? null) !== (cita.depositRequestedAt?.getTime() ?? null)) throw cambio()
  const { rechazo, total } = await revisarCita(tx, { venueId, reservationId: id, cobraEnLinea: () => true, enLaCaja: true })
  if (rechazo) throw rechazo
  if (cita.checkoutSessionId !== ligaVencida) return null
  if (amount.gt(total))
    throw new BadRequestError(`El anticipo no puede pasar de ${enPesos(total)}, que es lo que va a cobrar la cita.`, 'DEPOSIT_ABOVE_TOTAL')

  const cashEvent = await registrarEnLaCajaEnTx(tx, { ...a, cita: { ...cita, depositAmount: amount }, action: RECIBIDO })
  const now = new Date()
  const guardada = await tx.reservation.update({
    where: { id },
    data: {
      depositAmount: amount,
      depositStatus: 'PAID',
      depositPaidWith: paidWith,
      depositPaidAt: now,
      depositRequestedAt: cita.depositRequestedAt ?? now,
      // Sin liga ni comercio: un aviso tardío de Stripe ya no encuentra esta cita.
      checkoutSessionId: null,
      ecommerceMerchantId: null,
      internalNotes: sinLaNotaDeQueDebeTodo(cita.internalNotes),
      ...(cita.status === 'PENDING' ? { status: 'CONFIRMED', confirmedAt: now } : {}),
    },
  })
  return { cita: guardada, cashEvent, repetido: false }
}

export async function recibirAnticipo(a: Recibir) {
  const { venueId, reservationId: id } = a
  // Mientras Stripe vence la liga, el CLIENTE pudo abrir otra: se recibe sólo con la que se venció; si no, se empieza otra vez.
  for (let vuelta = 0; vuelta < 3; vuelta++) {
    const vista = await prisma.reservation.findFirst({ where: { id, venueId } })
    if (!vista) throw new NotFoundError('Reservación no encontrada')
    const liga = sigueSuLiga(vista, a) ? vista.checkoutSessionId : null
    if (liga) {
      // Antes de quitarle la liga: sin caja no se va a poder recibir.
      if (a.paidWith === 'CASH')
        await prisma.$transaction(tx => cajaQueVio(tx, venueId, a.cashSessionId, 'recibir el anticipo en efectivo'))
      await vencerSuLiga(vista)
    }
    const hecho = await withDeadlockRetry(tx => recibirEnTx(tx, a, liga), { etiqueta: 'recibirAnticipo', ...ORDER_LOCK_WAIT_BUDGET })
    if (!hecho) continue
    if (!hecho.repetido) void avisarCitaConfirmada(id)
    return hecho
  }
  throw new ConflictError('La cita cambió mientras lo recibías. Intenta de nuevo.', 'DEPOSIT_LINK_NOT_CLOSED')
}

/** Sólo se vence la liga del anticipo que veía. Lo demás lo rechaza `recibirEnTx`, con la cita tomada. */
const sigueSuLiga = (vista: Reservation, { pedidoEl }: Recibir) =>
  vista.depositStatus === 'PENDING' && !!pedidoEl && vista.depositRequestedAt?.getTime() === pedidoEl.getTime()
