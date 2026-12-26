/**
 * hz:0f02ba7c:D5 — Pedirle a Stripe la liga de un anticipo y guardarla sólo si lo que se paga sigue esperándola. La usan la reserva en
 * línea (mesa, evento, clase y cita por pagar), en su primer envío y al repetirse, y el anticipo que pide el personal.
 * 🔴 Nunca dos ligas que se puedan pagar: la que no se guardó se vence, y su dirección no se le da a nadie.
 */
import type { Prisma } from '@prisma/client'
import { z } from 'zod'
import logger from '@/config/logger'
import { ConflictError, ServiceUnavailableError } from '@/errors/AppError'
import { conPlazo } from '@/utils/conPlazo'
import { calculateApplicationFeeWithVAT, toStripeAmount } from '@/services/payments/providers/money'
import { getProvider } from '@/services/payments/provider-registry'
import type { EcommerceMerchantWithProvider } from '@/services/payments/providers/provider.interface'
import { getVatRateBps } from '@/services/superadmin/platformSettings.service'

export const noSePudoAbrir = () =>
  new ServiceUnavailableError('No pudimos abrir el pago. Intenta de nuevo en un momento.', 'DEPOSIT_LINK_UNAVAILABLE')

export const anticipoVencido = () =>
  new ConflictError(
    'Se terminó el tiempo para pagar el anticipo y se liberó el horario. Vuelve a elegir tu horario.',
    'APPOINTMENT_DEPOSIT_EXPIRED',
  )

export type ComercioDeLaLiga = EcommerceMerchantWithProvider & { id: string; platformFeeBps: number }

interface LigaPorPedir {
  comercio: ComercioDeLaLiga
  importe: Prisma.Decimal
  regreso: { successUrl: string; cancelUrl: string }
  vence: Date
  correo: string | null | undefined
  metadata: Record<string, string> & { type: string; reservationId: string; venueId: string }
  descripcion: string
  /** La misma llave da la misma liga (y con otros datos, un error): en cada reintento va una nueva. */
  llave: string
  /** Guarda la liga y su comercio con condición. `false` = ya no la espera, o ya tiene otra. */
  instalar: (liga: { checkoutSessionId: string; ecommerceMerchantId: string }) => Promise<boolean>
}

/** La dirección para pagar, o `null` si no entró: quien llama vuelve a mirar qué quedó. Si Stripe o la base fallan, 503. */
export async function pedirLiga(l: LigaPorPedir): Promise<string | null> {
  const { comercio, metadata } = l
  const donde = { reservationId: metadata.reservationId, venueId: metadata.venueId }
  const provider = getProvider(comercio)
  // Sin esperarla: son hasta 10 s más y la página de la clienta se rinde a los 20.
  const vencer = (checkoutSessionId: string) =>
    void provider
      .expireAuthorizationCheckout(comercio, checkoutSessionId)
      .catch(error => logger.warn('[LIGA DE PAGO] No se pudo vencer la que sobró', { ...donde, checkoutSessionId, err: error?.message }))

  const amount = toStripeAmount(l.importe)
  const pedida = provider.createCheckoutSession(comercio, {
    amount,
    currency: 'mxn',
    applicationFeeAmount: calculateApplicationFeeWithVAT(amount, comercio.platformFeeBps, await getVatRateBps()),
    ...l.regreso,
    expiresAt: l.vence,
    // hz:0e9fdf20:D1: Stripe rechaza la liga entera si el correo está mal escrito.
    customerEmail: z.string().email().safeParse(l.correo).data,
    metadata,
    description: l.descripcion,
    statementDescriptorSuffix: 'RESERVA',
    idempotencyKey: l.llave,
    paymentMethodTypes: ['card'],
  })
  const liga = await conPlazo(pedida, 10_000).catch(error => {
    logger.error('[LIGA DE PAGO] No se pudo hacer', { ...donde, error })
    // hz:0e9fdf20:D1: si sólo tardó y nace después, se vence: nadie recibió su dirección y la reserva no la conoce.
    void pedida.then(tardia => vencer(tardia.id)).catch(() => undefined)
    throw noSePudoAbrir()
  })

  let guardada = false
  try {
    guardada = await l.instalar({ checkoutSessionId: liga.id, ecommerceMerchantId: comercio.id })
  } catch (error) {
    logger.error('[LIGA DE PAGO] No se pudo guardar', { ...donde, error })
    throw noSePudoAbrir()
  } finally {
    if (!guardada) vencer(liga.id)
  }
  return guardada ? liga.url : null
}
