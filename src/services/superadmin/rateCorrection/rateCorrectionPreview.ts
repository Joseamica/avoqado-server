import { AccountType, Payment, PaymentType } from '@prisma/client'
import { determineTransactionCardType, findActiveProviderCostStructure } from '../../payments/transactionCost.service' // read-only reuse (safe)
import { devolucionesQueCompletan } from '../../payments/devolucionesQueCompletan'
import { getActivePricingStructure } from '../venuePricing.service'
import { recomputeEconomics, RateStructureLike, RecomputeResult } from './rateRecompute'
import prisma from '@/utils/prismaClient'
import { resolveMerchantAccountId, buildScopeWhere } from './rateCorrectionScope'
import { MOTIVO_EXCLUSION_DEL_PROTOCOLO, cobrosDelProtocolo, originalDelReembolso } from '../../shared/cobroDelProtocolo'

/**
 * Los reembolsos que completan la devolución de su cobro, esté éste (y los demás reembolsos) en el alcance o no: los únicos que regresan la
 * cuota fija. Dos lecturas.
 */
export async function reembolsosQueCompletan(venueId: string, payments: Pick<Payment, 'type' | 'processorData'>[]): Promise<Set<string>> {
  const ids = [...new Set(payments.map(originalDelReembolso).filter((id): id is string => id !== null))]
  if (ids.length === 0) return new Set()
  const originales = await prisma.payment.findMany({
    where: { venueId, id: { in: ids } },
    select: { id: true, amount: true, tipAmount: true },
    take: ids.length,
  })
  return devolucionesQueCompletan(prisma, venueId, new Map(originales.map(o => [o.id, Number(o.amount) + Number(o.tipAmount)])))
}

/**
 * Un reembolso sigue la regla de `createRefundTransactionCost`: el porcentaje de lo devuelto y, sólo si completa la devolución de su cobro
 * (`reembolsosQueCompletan`), también la cuota fija. Sin su original no se puede saber: no se regresa (hz:1764cda1:D3).
 */
export function recomputePaymentEconomics(
  payment: Pick<Payment, 'id' | 'type' | 'amount' | 'tipAmount' | 'method' | 'cardBrand' | 'processorData'>,
  venuePricing: RateStructureLike,
  providerCost: RateStructureLike | null,
  completan: ReadonlySet<string> = new Set(),
): { transactionType: ReturnType<typeof determineTransactionCardType>; after: RecomputeResult } {
  const isInternational = (payment.processorData as any)?.isInternational || false
  const transactionType = determineTransactionCardType(payment.method, payment.cardBrand, isInternational)
  const amount = parseFloat(payment.amount.toString()) + parseFloat(payment.tipAmount?.toString() || '0')
  const signoCuotaFija = payment.type !== PaymentType.REFUND ? 1 : completan.has(payment.id) ? -1 : 0
  const after = recomputeEconomics({ amount, transactionType, venuePricing, providerCost, signoCuotaFija })
  return { transactionType, after }
}

/**
 * La tarifa del negocio con la que se recalcula es la que QUEDA vigente: `updateVenuePricingStructure` conserva lo que no se mandó, así que
 * aquí también. Una cuota fija omitida se leía como $0 y dejaba a los cobros pasados sin ella (hz:1764cda1:D3).
 */
export function tarifaQueQueda(nueva: RateStructureLike | null | undefined, vigente: RateStructureLike | null): RateStructureLike | null {
  if (!nueva || !vigente) return nueva ?? vigente
  return {
    ...nueva,
    includesTax: nueva.includesTax ?? vigente.includesTax,
    taxRate: nueva.taxRate ?? vigente.taxRate,
    fixedFeePerTransaction: nueva.fixedFeePerTransaction ?? vigente.fixedFeePerTransaction,
  }
}

export interface PreviewArgs {
  venueId: string
  accountType: AccountType
  newVenueRates?: RateStructureLike | null
  newProviderRates?: RateStructureLike | null
  dateFrom?: Date
  dateTo?: Date
  missingCostMode: 'FIX_PAYMENT_ONLY' | 'CREATE_COST'
}

export interface PreviewResult {
  merchantAccountId: string
  /** Cobros que la corrección SÍ tocará (los del protocolo de costo quedan fuera — ver `excludedProtocol*`). */
  inScopeCount: number
  withCostCount: number
  missingCostCount: number
  beforeFeeTotal: number
  afterFeeTotal: number
  estimatedImpact: number
  negativeMarginCount: number
  costStructureAvailable: boolean
  venuePricingAvailable: boolean
  /**
   * Codex R12-4: cobros del alcance que pertenecen al PROTOCOLO de costo (tarifa congelada u obligación TRANSACTION_COST) y
   * que la corrección NO toca — su costo sólo cambia por acreditación y convergencia. Apply usa la MISMA partición y la
   * revalida bajo el mutex del Payment antes de escribir.
   */
  excludedProtocolCount: number
  excludedProtocolPaymentIds: string[]
  excludedProtocolReason: string
}

/** Preview y apply comparten la partición: los del protocolo se explican, los demás se corrigen. */
export async function partirPorProtocolo<T extends { id: string }>(payments: T[]): Promise<{ corregibles: T[]; excluidos: string[] }> {
  const protocolo = await cobrosDelProtocolo(
    prisma,
    payments.map(p => p.id),
  )
  return {
    corregibles: payments.filter(p => !protocolo.has(p.id)),
    excluidos: payments.filter(p => protocolo.has(p.id)).map(p => p.id),
  }
}

export async function previewRateCorrection(args: PreviewArgs): Promise<PreviewResult> {
  const merchantAccountId = await resolveMerchantAccountId(args.venueId, args.accountType)
  const where = buildScopeWhere({ venueId: args.venueId, merchantAccountId, dateFrom: args.dateFrom, dateTo: args.dateTo })

  const [enAlcance, activeVenue, activeProvider] = await Promise.all([
    prisma.payment.findMany({
      where,
      select: { id: true, type: true, amount: true, tipAmount: true, method: true, cardBrand: true, processorData: true, feeAmount: true },
    }),
    // Lo que rige HOY, con la regla del cobro: «la activa más nueva» podía ser una programada para otro día (hz:a2645786:D2).
    getActivePricingStructure(args.venueId, args.accountType),
    findActiveProviderCostStructure(merchantAccountId),
  ])

  const effVenue = tarifaQueQueda(args.newVenueRates, activeVenue as RateStructureLike | null)
  const effProvider: RateStructureLike | null = args.newProviderRates ?? (activeProvider as RateStructureLike | null)

  const { corregibles: payments, excluidos } = await partirPorProtocolo(enAlcance)
  const completan = await reembolsosQueCompletan(args.venueId, payments)
  const costPaymentIds = new Set(
    (await prisma.transactionCost.findMany({ where: { paymentId: { in: payments.map(p => p.id) } }, select: { paymentId: true } })).map(
      c => c.paymentId,
    ),
  )

  let beforeFeeTotal = 0
  let afterFeeTotal = 0
  let missingCostCount = 0
  let negativeMarginCount = 0
  for (const p of payments) {
    beforeFeeTotal += parseFloat(p.feeAmount.toString())
    if (!costPaymentIds.has(p.id)) missingCostCount++
    if (effVenue) {
      const { after } = recomputePaymentEconomics(p, effVenue, effProvider, completan)
      afterFeeTotal += after.feeAmount
      // Un reembolso siempre resta ganancia: no es un cobro que pierda dinero.
      if (p.type !== PaymentType.REFUND && after.grossProfit < 0) negativeMarginCount++
    }
  }

  return {
    merchantAccountId,
    inScopeCount: payments.length,
    withCostCount: payments.length - missingCostCount,
    missingCostCount,
    beforeFeeTotal,
    afterFeeTotal,
    estimatedImpact: afterFeeTotal - beforeFeeTotal,
    negativeMarginCount,
    costStructureAvailable: !!effProvider,
    venuePricingAvailable: !!effVenue,
    excludedProtocolCount: excluidos.length,
    excludedProtocolPaymentIds: excluidos,
    excludedProtocolReason: MOTIVO_EXCLUSION_DEL_PROTOCOLO,
  }
}
