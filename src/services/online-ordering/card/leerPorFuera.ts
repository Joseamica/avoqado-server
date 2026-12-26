// src/services/online-ordering/card/leerPorFuera.ts
/** hz:866db0a4:D5: lo que Stripe dice HOY que se reembolsó de una liga por fuera de Avoqado, contra lo que ya está anotado. */
import logger from '@/config/logger'
import { ConflictError, ServiceUnavailableError } from '@/errors/AppError'
import { errorPermanenteDelIntento } from '@/services/payments/errorPermanenteDeStripe'
import { getProvider } from '@/services/payments/provider-registry'
import type { ChargeRefunds } from '@/services/payments/providers/provider.interface'
import { centavosDevueltosDeclarados } from '@/services/shared/devueltoDeUnCobro'
import prisma from '@/utils/prismaClient'
import type { Prisma } from '@prisma/client'
import type { CobroDeLiga } from './cobroDeLiga'
import type { chargeMerchant } from './merchant'
import { FILA_DE_LIGA_SELECT, devueltoPorFueraCents, porFueraDeUnaLiga } from './porFuera'

/** Un cobro real trae un puñado de reembolsos. */
const TOPE_DE_FILAS = 200

export const otraCuentaDeStripe = () =>
  new ConflictError('Se cobró con otra cuenta de Stripe: devuélvelo allá y aquí sólo anótalo.', 'CHARGED_WITH_OTHER_STRIPE_ACCOUNT')

/** Con lo que Stripe acaba de contestar; bajo un candado, con su transacción. */
export async function porFueraSegunStripe(
  cobro: Pick<CobroDeLiga, 'id' | 'processorData'>,
  estado: ChargeRefunds,
  db: Prisma.TransactionClient = prisma,
) {
  const filas = await db.onlineOrderCardRefund.findMany({
    where: { paymentId: cobro.id },
    select: FILA_DE_LIGA_SELECT,
    take: TOPE_DE_FILAS,
  })
  return porFueraDeUnaLiga({
    porFueraCents: devueltoPorFueraCents(estado, new Map(filas.map(f => [f.id, f.stripeRefundId]))),
    declaradoCents: centavosDevueltosDeclarados(cobro.processorData),
    filas,
  })
}

/** Le pregunta a Stripe por el cargo de una liga. Falla cerrado: sin respuesta no se mueve ni se registra nada. */
export async function leerCargoDeLiga(i: {
  paymentId: string
  paymentIntentId: string
  merchant: ReturnType<typeof chargeMerchant>
}): Promise<ChargeRefunds> {
  try {
    return await getProvider(i.merchant).getChargeRefunds(i.merchant, i.paymentIntentId)
  } catch (error) {
    if (errorPermanenteDelIntento(error)) throw otraCuentaDeStripe()
    logger.warn('⚠️ [OnlineOrderCardRefund] no se pudo leer el cobro de la liga en Stripe', {
      paymentId: i.paymentId,
      error: error instanceof Error ? error.message : String(error),
    })
    throw new ServiceUnavailableError('Stripe no contestó: no se movió dinero ni se anotó nada. Intenta otra vez.', 'STRIPE_UNAVAILABLE')
  }
}
