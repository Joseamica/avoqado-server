/** El dinero de un encargo: lo que dice su ficha y el renglón que deja cada abono. */
import { Prisma, type WorkOrder } from '@prisma/client'
import { NOMBRE_DE_LA_PRINCIPAL } from '@/services/shared/cajaDelAparato'
import { capturaDeLasMarcas } from '@/services/shared/cashDrawerPosting'
import { isRefundPayment } from '@/services/shared/orderBalance'
import { paymentCountsAsDrawerCash, TENDER_SEMANTICS_SELECT } from '@/services/shared/tenderSemantics'
import { nombreDeLaClienta } from '@/utils/nombreDeLaClienta'
import { anotarPaso } from './candado'
import { esAdicional, saldoDelEncargo } from './cuenta'
import type { DineroVista } from './tipos'

/** Un encargo no junta tantos movimientos. Ninguna cifra sale de esta lista, así que el tope no cambiaría ninguna. */
const MOVIMIENTOS = 500

const CAJA_DEL_PAGO = {
  ...TENDER_SEMANTICS_SELECT,
  posRawData: true,
  cashRegister: { select: { name: true } },
} satisfies Prisma.PaymentSelect

/**
 * La principal no deja su id en el pago: se sabe por la caja abierta que quedó guardada en él, al cobrar o al devolver. Sin ninguna, el
 * efectivo no pasó por una.
 */
const cajaDe = (pago: Prisma.PaymentGetPayload<{ select: typeof CAJA_DEL_PAGO }>): string | null =>
  paymentCountsAsDrawerCash(pago)
    ? (pago.cashRegister?.name ?? (capturaDeLasMarcas(pago.posRawData).sesionId ? NOMBRE_DE_LA_PRINCIPAL : null))
    : null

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
      manual: (p.processorData as Prisma.JsonObject | null)?.manualEntry === true,
      orderId: p.orderId!,
    })),
  }
}

/** En la misma transacción que el cobro o la devolución: un movimiento, un renglón del historial. */
export async function anotarMovimientoEnTx(
  tx: Prisma.TransactionClient,
  paymentId: string,
  staffId: string | null,
  accion: 'WORK_ORDER_PAYMENT_ADDED' | 'WORK_ORDER_REFUNDED',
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
  const datos = { amount: pago.amount.toNumber(), method: pago.method, ...(register && { register }), ...ademas }
  await anotarPaso(tx, encargo, accion, encargo.acceptedQuote?.number, { staffId }, datos)
}
