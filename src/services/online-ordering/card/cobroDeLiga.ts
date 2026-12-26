// src/services/online-ordering/card/cobroDeLiga.ts
/**
 * hz:866db0a4:D5: LA regla de qué cobro es de una liga de pago de Stripe y cuál puede ir «A su tarjeta». Pura y sin importar servicios: la
 * usan el reembolso a la tarjeta y el del panel, que no se pueden importar entre sí.
 */
import { PaymentMethod, PaymentType, Prisma, TransactionStatus } from '@prisma/client'

export const STRIPE_CONNECT = 'STRIPE_CONNECT'

export const COBRO_DE_LIGA_SELECT = {
  id: true,
  orderId: true,
  status: true,
  type: true,
  method: true,
  processor: true,
  processorId: true,
  processorData: true,
  maskedPan: true,
  ecommerceMerchantId: true,
  ecommerceMerchant: { select: { providerCredentials: true, sandboxMode: true, provider: { select: { code: true } } } },
  order: { select: { onlineOrder: { select: { id: true } } } },
} satisfies Prisma.PaymentSelect
export type CobroDeLiga = Prisma.PaymentGetPayload<{ select: typeof COBRO_DE_LIGA_SELECT }>

/** Un cobro en línea del Stripe del negocio que no es de un pedido (ésos llevan su propia pantalla) ni un reembolso. */
export const esDeLiga = (p: CobroDeLiga) =>
  p.processor === 'stripe' &&
  p.type !== PaymentType.REFUND &&
  p.ecommerceMerchant?.provider.code === STRIPE_CONNECT &&
  !p.order?.onlineOrder

const A_TARJETA: ReadonlySet<PaymentMethod> = new Set([PaymentMethod.CREDIT_CARD, PaymentMethod.DEBIT_CARD, PaymentMethod.DIGITAL_WALLET])

/** LA regla de qué cobro puede ir «A su tarjeta»: el detalle la enseña, el panel obedece y la ruta rechaza lo demás. OXXO y SPEI, no. */
export const puedeIrALaTarjeta = (p: CobroDeLiga): boolean =>
  esDeLiga(p) &&
  p.status === TransactionStatus.COMPLETED &&
  A_TARJETA.has(p.method) &&
  !!p.orderId &&
  p.processorId?.startsWith('pi_') === true
