import { randomUUID } from 'crypto'
import type { PaymentMethod } from '@prisma/client'
import { processWebhook } from '@/services/b4bit/b4bit.service'
import { createManualPayment } from '@/services/dashboard/manualPayment.service'
import { payCashOrder } from '@/services/mobile/order.mobile.service'
import { recordOrderPayment } from '@/services/tpv/payment.tpv.service'
import prisma from '@/utils/prismaClient'

type Cuenta = { venueId: string; staffId: string; orderId: string }

/** Dinero que ya entró por otra pantalla: cada una registra $60 en la cuenta. */
export const COBROS_DE_60: [nombre: string, metodo: PaymentMethod, cobra: (c: Cuenta) => Promise<unknown>][] = [
  [
    'el pago manual del panel',
    'BANK_TRANSFER',
    ({ venueId, staffId, orderId }) =>
      createManualPayment(venueId, staffId, {
        orderId,
        amount: '60',
        tipAmount: '0',
        taxAmount: '0',
        discountAmount: '0',
        method: 'BANK_TRANSFER',
        source: 'OTHER',
      }),
  ],
  [
    'la tarjeta que cobró la terminal',
    'CREDIT_CARD',
    ({ venueId, staffId, orderId }) =>
      recordOrderPayment(
        venueId,
        orderId,
        {
          venueId,
          amount: 6000,
          tip: 0,
          status: 'COMPLETED',
          method: 'CREDIT_CARD',
          source: 'TPV',
          splitType: 'FULLPAYMENT',
          staffId,
          authorizationNumber: '123456',
          referenceNumber: randomUUID(),
          idempotencyKey: randomUUID(),
          paidProductsId: [],
          currency: 'MXN',
          isInternational: false,
        } as unknown as Parameters<typeof recordOrderPayment>[2],
        staffId,
      ),
  ],
  [
    'el efectivo del POS',
    'CASH',
    ({ venueId, staffId, orderId }) => payCashOrder(venueId, orderId, { amount: 6000, staffId, idempotencyKey: randomUUID() }),
  ],
  [
    'el aviso de un pago en cripto',
    'CRYPTOCURRENCY',
    async ({ venueId, staffId, orderId }) => {
      const { id } = await prisma.payment.create({
        data: {
          venueId,
          orderId,
          amount: 60,
          netAmount: 60,
          feePercentage: 0,
          feeAmount: 0,
          method: 'CRYPTOCURRENCY',
          status: 'PENDING',
          source: 'TPV',
          processor: 'B4BIT',
          processedById: staffId,
        },
      })
      return processWebhook({
        identifier: randomUUID(),
        reference: id,
        fiat_amount: 60,
        fiat_currency: 'MXN',
        crypto_amount: '0.0010',
        currency: 'BTC',
        status: 'CO',
        tx_hash: randomUUID(),
        confirmations: 3,
      })
    },
  ],
]
