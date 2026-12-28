/**
 * hz:0e9fdf20:D3 — El lugar de una clase por pagar que nunca tuvo su liga de Stripe. Nadie recibió con qué pagarla, así que se suelta:
 * en la misma petición, si Stripe falla, o en la tarea de cada hora, si el SERVIDOR se cayó en medio.
 * 🔴 Con liga NO se toca: ahí decide Stripe (pagada o vencida). Por eso la clase no lleva `depositExpiresAt`: el vencimiento por reloj no
 * le pregunta a Stripe y cancelaría una clase pagada cuyo aviso se perdió (hz:fa9494ad:D1, p1 #3, y D3 r1 #1).
 */
import { Prisma } from '@prisma/client'
import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import { retry, shouldRetryDbConnectionError } from '@/utils/retry'
import { enqueuePassSessionSync } from '@/services/aggregators/core/sessionSync.service'

/** Muy por encima de lo que dura la petición (a Stripe se le esperan 10 s): a esta edad ya nadie le va a poner su liga. */
const EDAD_SIN_LIGA_MS = 10 * 60_000

/** Lo que RECEPCIÓN confirmó, marcó como llegada o le pidió a la clienta no entra. */
const SIN_LIGA = {
  status: 'PENDING',
  depositStatus: 'PENDING',
  checkoutSessionId: null,
  depositRequestedAt: null,
} satisfies Prisma.ReservationWhereInput

/** `false` = no se soltó (alguien la movió, o la base no contestó: la suelta la tarea de cada hora). Nunca lanza. */
export async function soltarClaseSinLiga(r: { id: string; venueId: string; classSessionId: string }): Promise<boolean> {
  try {
    return await prisma.$transaction(async tx => {
      const { count } = await tx.reservation.updateMany({
        where: { id: r.id, venueId: r.venueId, classSessionId: r.classSessionId, ...SIN_LIGA },
        data: {
          status: 'CANCELLED',
          cancelledAt: new Date(),
          cancelledBy: 'SYSTEM',
          cancellationReason: 'No se pudo abrir el pago en línea',
          depositStatus: 'EXPIRED',
          // hz:0f02ba7c:D5: su número queda libre: la clienta vuelve a tocar y es otra reserva.
          idempotencyKey: null,
        },
      })
      if (count === 1) await enqueuePassSessionSync(tx, r.venueId, r.classSessionId)
      return count === 1
    })
  } catch (error) {
    logger.warn(`⚠️ [CLASE SIN LIGA] No se pudo soltar el lugar de la reserva ${r.id}`, { venueId: r.venueId, error })
    return false
  }
}

/** Tarea de cada hora: las que dejó un SERVIDOR que se cayó entre apartar el lugar y guardar la liga. */
export async function soltarClasesSinLiga(): Promise<number> {
  const olvidadas = await retry(
    () =>
      prisma.reservation.findMany({
        where: { ...SIN_LIGA, classSessionId: { not: null }, channel: 'WEB', createdAt: { lt: new Date(Date.now() - EDAD_SIN_LIGA_MS) } },
        select: { id: true, venueId: true, classSessionId: true },
        orderBy: { createdAt: 'asc' },
        take: 100,
      }),
    { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'deposit-reconciliation.claseSinLiga' },
  )
  let sueltas = 0
  for (const r of olvidadas) if (await soltarClaseSinLiga({ ...r, classSessionId: r.classSessionId! })) sueltas++
  return sueltas
}
