import prisma from '@/utils/prismaClient'
import { BadRequestError, ConflictError, NotFoundError } from '@/errors/AppError'
import { logAction } from '@/services/dashboard/activity-log.service'
import { MOTIVO_EXCLUSION_DEL_PROTOCOLO, cobrosDelProtocolo } from '@/services/shared/cobroDelProtocolo'
import { MOTIVO_EXCLUSION_ORIGINAL_OCUPADO, bloquearLoteConOriginales } from '@/services/shared/candadosDelLote'
import { unaCorreccionALaVez } from './rateCorrectionScope'
import { formatInVenueTimezone } from '@/utils/datetime'

export async function reverseRateCorrection(batchId: string, ctx: { staffId: string | null }) {
  const batch = await prisma.rateCorrectionBatch.findUnique({
    where: { id: batchId },
    include: { entries: true },
  })
  if (!batch) throw new NotFoundError(`RateCorrectionBatch ${batchId} not found`)
  const noAplicada = () => new BadRequestError('Esta corrección ya no está aplicada: no hay nada que deshacer.')
  if (batch.status !== 'APPLIED') throw noAplicada()

  // Codex R12-4: un cobro que ya pertenece al protocolo de costo (también uno que entró DESPUÉS de aplicarse el lote —
  // acreditado y convergido) no se revierte: borrarle el costo o pisarle las proyecciones dejaría una obligación DONE sin
  // costo. Se decide bajo el mutex de los Payments, y lo apartado se explica.
  // Codex R15-2: los mismos candados que apply — ORIGINALES (NOWAIT, dentro y fuera del lote) → lote en `id ASC` → relectura —;
  // no se espera a la unidad de costo: con un original ocupado no se deshace NADA y se pide reintentar (hz:19df0a5a:D1). Antes se
  // apartaba y el lote quedaba REVERSED: esos cobros ya no se podían deshacer.
  const excludedProtocolPaymentIds: string[] = []
  const reversed = await prisma.$transaction(
    async tx => {
      await unaCorreccionALaVez(tx, batch.venueId)
      const ids = batch.entries.map(e => e.paymentId)
      const candados = await bloquearLoteConOriginales(tx, { venueId: batch.venueId, paymentIds: ids })
      if (candados.ocupados.length) {
        throw new ConflictError('Uno de estos cobros se está usando en este momento. No se deshizo nada: inténtalo otra vez en un minuto.')
      }
      // El estado, en la misma transacción que los importes y sólo una vez: dos reversas a la vez, o un corte a la mitad.
      const { count } = await tx.rateCorrectionBatch.updateMany({
        where: { id: batchId, status: 'APPLIED' },
        data: { status: 'REVERSED', reversedById: ctx.staffId, reversedAt: new Date() },
      })
      if (count === 0) throw noAplicada()
      // Lo que guardó este lote es de ANTES de él: con otro más nuevo encima borraría el costo que dejó ese otro (hz:19df0a5a:D1).
      // Con los cobros bloqueados, y por la hora de sus entradas: es el orden en que de verdad se escribieron.
      const masNueva = await tx.rateCorrectionEntry.findFirst({
        where: {
          paymentId: { in: ids },
          batchId: { not: batchId },
          createdAt: { gt: batch.entries[0]?.createdAt },
          batch: { status: 'APPLIED' },
        },
        orderBy: { createdAt: 'desc' },
        select: { batch: { select: { createdAt: true } } },
      })
      if (masNueva) {
        const cual = formatInVenueTimezone(masNueva.batch.createdAt, undefined, 'dd/MM/yyyy HH:mm')
        throw new BadRequestError(`Una corrección más nueva (${cual}) también cambió estos cobros. Deshaz primero ésa.`)
      }
      const protocolo = await cobrosDelProtocolo(tx, candados.bloqueados)
      const reversibles = new Set(candados.bloqueados.filter(id => !protocolo.has(id)))
      for (const e of batch.entries) {
        if (protocolo.has(e.paymentId)) {
          excludedProtocolPaymentIds.push(e.paymentId)
          continue
        }
        if (!reversibles.has(e.paymentId)) continue
        await tx.payment.update({
          where: { id: e.paymentId },
          data: {
            feeAmount: Number(e.beforeFeeAmount),
            netAmount: Number(e.beforeNetAmount),
            feePercentage: Number(e.beforeFeePercentage),
          },
        })

        if (e.beforeVenueTxnFee !== null && e.beforeVenueTxnFee !== undefined) {
          await tx.venueTransaction.update({
            where: { paymentId: e.paymentId },
            data: {
              feeAmount: Number(e.beforeVenueTxnFee),
              netAmount: e.beforeVenueTxnNet != null ? Number(e.beforeVenueTxnNet) : undefined,
              netSettlementAmount: e.beforeVenueTxnNetSettlement != null ? Number(e.beforeVenueTxnNetSettlement) : null,
            },
          })
        }

        if (e.costCreated) {
          await tx.transactionCost.delete({ where: { paymentId: e.paymentId } })
        } else if (e.beforeCostJson) {
          const c = e.beforeCostJson as any
          await tx.transactionCost.update({
            where: { paymentId: e.paymentId },
            data: {
              venueRate: Number(c.venueRate),
              venueChargeAmount: Number(c.venueChargeAmount),
              venueFixedFee: Number(c.venueFixedFee),
              providerRate: Number(c.providerRate),
              providerCostAmount: Number(c.providerCostAmount),
              providerFixedFee: Number(c.providerFixedFee),
              grossProfit: Number(c.grossProfit),
              profitMargin: Number(c.profitMargin),
            },
          })
        }
      }
      return tx.rateCorrectionBatch.findUniqueOrThrow({ where: { id: batchId } })
    },
    // Mismo motivo que applyRateCorrection: la transacción interactiva default de
    // Prisma aborta a los 5s. Contra la DB remota, cientos de updates secuenciales
    // (≤200 pagos) superan ese límite y hacen rollback con "Transaction not found".
    { timeout: 120_000, maxWait: 10_000 },
  )

  await logAction({
    staffId: ctx.staffId,
    venueId: batch.venueId,
    action: 'RATE_CORRECTION_REVERSED',
    entity: 'RateCorrectionBatch',
    entityId: batchId,
    data: {
      paymentCount: batch.entries.length - excludedProtocolPaymentIds.length,
      excludedProtocolCount: excludedProtocolPaymentIds.length,
      excludedProtocolPaymentIds,
      excludedProtocolReason: MOTIVO_EXCLUSION_DEL_PROTOCOLO,
    },
  })

  return {
    ...reversed,
    excludedProtocolCount: excludedProtocolPaymentIds.length,
    excludedProtocolPaymentIds,
    excludedProtocolReason: MOTIVO_EXCLUSION_DEL_PROTOCOLO,
    // Se conservan por compatibilidad: ya nada se aparta por ocupado.
    excludedBusyCount: 0,
    excludedBusyPaymentIds: [] as string[],
    excludedBusyReason: MOTIVO_EXCLUSION_ORIGINAL_OCUPADO,
  }
}
