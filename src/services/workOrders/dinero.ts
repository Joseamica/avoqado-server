/** El dinero de un encargo: lo que dice su ficha, cuánto entró de cada abono y el renglón que deja cada movimiento. */
import { Prisma, type Payment, type WorkOrder } from '@prisma/client'
import { BadRequestError } from '@/errors/AppError'
import { NOMBRE_DE_LA_PRINCIPAL } from '@/services/shared/cajaDelAparato'
import { capturaDeLasMarcas, cashSaleDrawerLocalId } from '@/services/shared/cashDrawerPosting'
import { isRefundPayment } from '@/services/shared/orderBalance'
import type { OrigenDelCobro } from '@/services/shared/paymentShiftClaim'
import { paymentCountsAsDrawerCash, TENDER_SEMANTICS_SELECT } from '@/services/shared/tenderSemantics'
import { nombreDeLaClienta } from '@/utils/nombreDeLaClienta'
import { anotarPaso } from './candado'
import { esAdicional, saldoDelEncargo } from './cuenta'
import type { DineroVista } from './tipos'

/** Un encargo no junta tantos movimientos. Ninguna cifra sale de una lista recortada, así que el tope no cambiaría ninguna. */
const MOVIMIENTOS = 500

const CAJA_DEL_PAGO = {
  ...TENDER_SEMANTICS_SELECT,
  posRawData: true,
  cashRegister: { select: { name: true } },
} satisfies Prisma.PaymentSelect

/** No lo cobró una terminal ni el punto de venta. */
export const seAnotoAMano = (p: Pick<Payment, 'processorData'>) => (p.processorData as Prisma.JsonObject | null)?.manualEntry === true

/**
 * La principal no deja su id en el pago: se sabe por la caja abierta que quedó guardada en él, al cobrar o al devolver. Sin ninguna, el
 * efectivo no pasó por una.
 */
const cajaDe = (pago: Prisma.PaymentGetPayload<{ select: typeof CAJA_DEL_PAGO }>): string | null =>
  paymentCountsAsDrawerCash(pago)
    ? (pago.cashRegister?.name ?? (capturaDeLasMarcas(pago.posRawData).sesionId ? NOMBRE_DE_LA_PRINCIPAL : null))
    : null

/**
 * Lo que una corrección deja en su fila (`processorData`): `corrige` en el abono de menos, `correccion` en la devolución de más, y de cuánto a
 * cuánto. `debidaEn` va en la devolución que ya se debe en otra cuenta, el Adicional.
 */
interface DeLaCorreccion {
  corrige?: string
  correccion?: true
  before?: number
  after?: number
  originalPaymentId?: string
  debidaEn?: string
}
export const deLaCorreccion = (p: Pick<Payment, 'processorData'>) => (p.processorData ?? {}) as DeLaCorreccion

/** Lo que necesita quien escribe una corrección, de más o de menos. En pesos. */
export interface Correccion extends OrigenDelCobro {
  before: number
  after: number
}

/** Una devolución que nadie debe todavía: ni volvió a deberse en su cuenta, ni ya se debe en otra. Una corrección siempre se debe. */
export const nadieLaDebe = (p: Pick<Payment, 'type' | 'amount' | 'reopenedAmount' | 'processorData'>) => {
  return p.type === 'REFUND' && p.amount.isNegative() && !p.reopenedAmount?.greaterThan(0) && !deLaCorreccion(p).debidaEn
}

/**
 * De un abono, contando sus correcciones, en cualquiera de las cuentas del encargo: cuánto entró de verdad, cuánto de eso ya se le regresó, y
 * sus movimientos, del más viejo al más nuevo (el primero es el abono original). Con el id de una corrección contesta lo de su original.
 */
export async function cuantoEntro(
  tx: Prisma.TransactionClient,
  paymentId: string,
): Promise<{ entro: Prisma.Decimal; regresado: Prisma.Decimal; pagos: Payment[] }> {
  const { order } = await tx.payment.findUniqueOrThrow({ where: { id: paymentId }, select: { order: { select: { workOrderId: true } } } })
  const todos = await tx.payment.findMany({
    where: { order: { workOrderId: order!.workOrderId }, status: 'COMPLETED' },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: MOVIMIENTOS + 1,
  })
  // Con una parte no se puede saber cuánto entró: mejor no corregir.
  if (todos.length > MOVIMIENTOS) throw new BadRequestError('Este encargo tiene demasiados movimientos para corregir uno.')
  const originalDe = (id: string): string => {
    const de = deLaCorreccion(todos.find(p => p.id === id)!)
    const otro = de.corrige ?? (de.correccion && de.originalPaymentId)
    return otro ? originalDe(otro) : id
  }
  const original = originalDe(paymentId)
  const esCobro = (p: Payment) => p.id === original || deLaCorreccion(p).corrige === original
  const cobros = new Set(todos.filter(esCobro).map(p => p.id))
  const pagos = todos.filter(p => cobros.has(p.id) || cobros.has(deLaCorreccion(p).originalPaymentId ?? ''))
  const suma = (cuales: (p: Payment) => boolean) => Prisma.Decimal.sum(0, ...pagos.filter(cuales).map(p => p.amount))
  return {
    entro: suma(p => cobros.has(p.id) || !!deLaCorreccion(p).correccion),
    regresado: suma(p => !cobros.has(p.id) && !deLaCorreccion(p).correccion).abs(),
    pagos,
  }
}

/** La apertura de caja a la que entró un cobro y el turno que lo cobró. Sólo el efectivo entra a una caja. */
export async function origenDelCobro(tx: Prisma.TransactionClient, pago: Payment): Promise<OrigenDelCobro> {
  const { shiftId } = pago
  if (!paymentCountsAsDrawerCash(pago)) return { sesionId: null, shiftId }
  // ve-posteriores: búsqueda por llave
  const evento = await tx.cashDrawerEvent.findFirst({
    where: { venueId: pago.venueId, localId: cashSaleDrawerLocalId(pago.id) },
    select: { sessionId: true },
  })
  // Sin su movimiento todavía (lo repone el barrido), la que quedó guardada en el cobro.
  return { sesionId: evento?.sessionId ?? capturaDeLasMarcas(pago.posRawData).sesionId ?? null, shiftId }
}

export async function dineroDe(db: Prisma.TransactionClient, encargo: WorkOrder): Promise<DineroVista> {
  const { id, venueId, receivedBefore } = encargo
  const { acordado, recibido, falta, cuentas } = await saldoDelEncargo(db, encargo)
  const pagos = await db.payment.findMany({
    where: { venueId, order: { workOrderId: id }, status: 'COMPLETED' },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: MOVIMIENTOS,
    select: {
      ...CAJA_DEL_PAGO,
      id: true,
      type: true,
      createdAt: true,
      amount: true,
      tipAmount: true,
      reopenedAmount: true,
      reopenedTipAmount: true,
      processorData: true,
      orderId: true,
      processedBy: { select: { firstName: true, lastName: true } },
    },
  })
  return {
    agreed: acordado.toNumber(),
    receivedBefore: receivedBefore?.toNumber() ?? 0,
    received: recibido.toNumber(),
    remaining: falta.toNumber(),
    accounts: cuentas.map(c => ({
      orderId: c.id,
      folio: c.orderNumber,
      additional: esAdicional(encargo, c),
      // La que se canceló sin quedarse con nada queda en $0 y reembolsada.
      state: !c.cerrada ? 'OPEN' : c.paymentStatus !== 'PAID' && c.total.isZero() ? 'VOID' : 'PAID',
      total: c.total.toNumber(),
      remaining: c.falta.toNumber(),
    })),
    movements: pagos.map(p => ({
      id: p.id,
      kind: isRefundPayment(p) ? 'REFUND' : 'PAYMENT',
      at: p.createdAt.toISOString(),
      amount: p.amount.abs().toNumber(),
      tip: p.tipAmount.abs().toNumber(),
      method: p.method,
      by: nombreDeLaClienta(p.processedBy),
      register: cajaDe(p),
      manual: seAnotoAMano(p),
      stillOwedAvailable: encargo.status !== 'CANCELLED' && nadieLaDebe(p),
      orderId: p.orderId!,
    })),
  }
}

/** En la misma transacción que el cobro o la devolución: un movimiento, un renglón del historial. Una corrección sólo dice de cuánto a cuánto. */
export async function anotarMovimientoEnTx(
  tx: Prisma.TransactionClient,
  paymentId: string,
  staffId: string | null,
  accion: 'WORK_ORDER_PAYMENT_ADDED' | 'WORK_ORDER_REFUNDED' | 'WORK_ORDER_PAYMENT_CORRECTED',
  ademas: Prisma.InputJsonObject = {},
): Promise<void> {
  const pago = await tx.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: {
      ...CAJA_DEL_PAGO,
      amount: true,
      order: { select: { workOrder: { select: { id: true, venueId: true, number: true, acceptedQuote: { select: { number: true } } } } } },
    },
  })
  const encargo = pago.order!.workOrder!
  const register = cajaDe(pago)
  const suyos = { amount: pago.amount.toNumber(), method: pago.method, ...(register && { register }) }
  const datos = accion === 'WORK_ORDER_PAYMENT_CORRECTED' ? ademas : { ...suyos, ...ademas }
  await anotarPaso(tx, encargo, accion, encargo.acceptedQuote?.number, { staffId }, datos)
}
