import { PaymentFundsFlow, PaymentMethod, type Prisma, type ExchangeCreditLink } from '@prisma/client'
import type { RefundMoneySemantics } from '../dashboard/refund.dashboard.service'
import { paymentCountsAsDrawerCash, paymentIsAvoqadoSettled } from '../shared/tenderSemantics'
import { seDevuelveEnTerminal } from '../tpv/terminalRefundTarget'
import { isGiftCardTenderKind } from '../giftCards/giftCardPredicados'
import {
  MENSAJE_PAGO_EN_LINEA_SE_DEVUELVE_POR_LA_RESERVA,
  isReservationPrepaymentTenderKind,
} from '../reservation/reservationPrepaymentPredicates'
import { isExchangeCreditTenderKind } from './exchangePredicates'
import { ExchangeError } from './exchangeErrors'

export type ChainRefundRoot = Prisma.PaymentGetPayload<{ include: { tenderType: { select: { systemKind: true } } } }>
export type ChainRefundResolution =
  | { kind: 'INHERIT'; rootPaymentId: string; exchangeId: string; money: RefundMoneySemantics }
  | { kind: 'BLOCKED'; error: ExchangeError }

/**
 * Regla única sin lecturas: admite tanto la carga individual como los vínculos y raíces leídos en lote.
 * `destino` = `'STORE_CREDIT'` (saldo a favor, spec 2026-10-30 §5.4): lo devuelto no regresa a la tarjeta ni al banco, se abona al
 * sobre de la clienta. Entonces una raíz en efectivo, transferencia o tarjeta bancaria (también procesada por Avoqado) sí se hereda
 * como origen fiscal; la raíz en tarjeta de regalo sigue bloqueada. Que la raíz todavía respalde lo pedido lo decide el llamador bajo
 * su candado (`respaldoVigenteDeLaRaiz`).
 */
export function resolveChainRefund(
  link: Pick<ExchangeCreditLink, 'exchangeId'> | null | undefined,
  root: ChainRefundRoot | null | undefined,
  destino?: 'STORE_CREDIT',
): ChainRefundResolution {
  if (!link || !root || isExchangeCreditTenderKind(root.tenderType?.systemKind))
    throw new ExchangeError('EXCHANGE_SETTLEMENT_UNAVAILABLE', 'No se pudo comprobar el origen de este crédito de cambio.', 422)
  if (isGiftCardTenderKind(root.tenderType?.systemKind))
    return {
      kind: 'BLOCKED',
      error: new ExchangeError(
        'EXCHANGE_CHAIN_GIFT_CARD_PENDING',
        'Esto se pagó con un crédito que salió de una tarjeta de regalo; regresarlo al saldo todavía no está disponible.',
        422,
      ),
    }
  // hz:fa9494ad:D14: la raíz es el anticipo de una reserva pagado en línea. Heredarlo cerraría una devolución «por el mismo medio»
  // (o un saldo a favor) sin que el procesador en línea regrese nada: ese dinero sólo vuelve por la reservación.
  if (isReservationPrepaymentTenderKind(root.tenderType?.systemKind))
    return {
      kind: 'BLOCKED',
      error: new ExchangeError('EXCHANGE_SETTLEMENT_UNAVAILABLE', MENSAJE_PAGO_EN_LINEA_SE_DEVUELVE_POR_LA_RESERVA, 422, {
        reason: 'RESERVATION_PREPAYMENT_ROOT',
      }),
    }
  const processorRoot = !!root.merchantAccountId || !!root.ecommerceMerchantId || paymentIsAvoqadoSettled(root)
  if (destino !== 'STORE_CREDIT' && (seDevuelveEnTerminal(root) || processorRoot))
    return {
      kind: 'BLOCKED',
      error: new ExchangeError(
        'EXCHANGE_CHAIN_NEEDS_TERMINAL',
        'Esto se pagó con un crédito que salió de una tarjeta: se devuelve a esa tarjeta en la terminal, y eso todavía no está disponible.',
        422,
        processorRoot ? { reason: 'PROCESSOR_ROOT' } : undefined,
      ),
    }
  // 🔴 Máquina de efectivo (Codex r1 #2): la raíz cobrada en la QuickPay nunca dejó billetes en la gaveta, pero lo que se le devuelve al
  // cliente sí sale de ahí. La cadena no hereda «efectivo fuera del cajón»: es efectivo DE LA GAVETA, con su caja y su `PAY_OUT`.
  if (root.cashMachineRef)
    return {
      kind: 'INHERIT',
      rootPaymentId: root.id,
      exchangeId: link.exchangeId,
      money: {
        method: PaymentMethod.CASH,
        fundsFlow: PaymentFundsFlow.CASH_DRAWER,
        merchantAccountId: null,
        source: root.source,
        tenderTypeId: null,
        tenderRevision: null,
        tenderLabel: null,
        tenderCountsAsCash: null,
        tenderCaptureTip: null,
        tenderSatFormaPago: null,
        salidaDeGaveta: true,
      },
    }
  return {
    kind: 'INHERIT',
    rootPaymentId: root.id,
    exchangeId: link.exchangeId,
    money: {
      method: root.method,
      fundsFlow: root.fundsFlow ?? (paymentCountsAsDrawerCash(root) ? PaymentFundsFlow.CASH_DRAWER : PaymentFundsFlow.EXTERNAL_RECORDED),
      merchantAccountId: null,
      source: root.source,
      tenderTypeId: root.tenderTypeId,
      tenderRevision: root.tenderRevision,
      tenderLabel: root.tenderLabel,
      tenderCountsAsCash: root.tenderCountsAsCash,
      tenderCaptureTip: root.tenderCaptureTip,
      tenderSatFormaPago: root.tenderSatFormaPago,
    },
  }
}
