import prisma from '../../utils/prismaClient'
import logger from '../../config/logger'
import { Prisma } from '@prisma/client'
import { BadRequestError, NotFoundError } from '../../errors/AppError'
import { inicioDeVigencia, venueStartOfDay } from '@/utils/datetime'
import { findActiveProviderCostStructure } from '../payments/transactionCost.service'
import {
  avisarFechaRepetida,
  avisarOtroEnMedio,
  enFilaPorCuenta,
  exigirCorregible,
  fechaQueCambia,
  sinTerminar,
  unaPorPosicion,
} from './versionesPorFecha'

/**
 * ProviderCostStructure Service
 *
 * Manages the timeline of costs that payment providers charge Avoqado.
 * Each merchant account can have multiple cost structures over time.
 *
 * Timeline Management:
 * - Only ONE cost structure can be active at a given point in time
 * - effectiveFrom: When this cost structure becomes valid
 * - effectiveTo: When this cost structure expires (null = current/ongoing)
 * - When creating a new cost structure, the previous one is automatically ended
 *
 * Cost Structure Fields:
 * - debitRate: % charged for debit cards (e.g., 0.025 = 2.5%)
 * - creditRate: % charged for credit cards
 * - amexRate: % charged for American Express cards (usually higher)
 * - internationalRate: % charged for international cards
 * - fixedCostPerTransaction: Fixed fee per transaction (e.g., $0.50 MXN)
 *
 * Use Cases:
 * 1. Record initial rates when onboarding a merchant
 * 2. Update rates when provider changes pricing
 * 3. Track historical rates for accurate profit calculation
 * 4. Support flat-rate providers (same rate for all card types)
 */

interface CreateProviderCostStructureData {
  merchantAccountId: string
  effectiveFrom: Date
  debitRate: number
  creditRate: number
  amexRate: number
  internationalRate: number
  /** ¿Las tasas YA incluyen IVA? null = legacy (no se aplica tax al calc).
   *  false = tasa base (calc multiplica por 1+taxRate). Mismo patrón que
   *  `Product.taxRate`. */
  includesTax?: boolean | null
  taxRate?: number
  fixedCostPerTransaction?: number
  monthlyFee?: number
  notes?: string
}

interface UpdateProviderCostStructureData {
  effectiveFrom?: Date
  effectiveTo?: Date
  debitRate?: number
  creditRate?: number
  amexRate?: number
  internationalRate?: number
  includesTax?: boolean | null
  taxRate?: number
  fixedCostPerTransaction?: number
  monthlyFee?: number
  notes?: string
  active?: boolean
}

/**
 * Get all cost structures for a merchant account
 * @param merchantAccountId Merchant account ID
 * @param includeInactive Include inactive cost structures (default: false)
 * @param includeScheduled Todos los activos, también los programados y los anteriores. Sin él va uno por cuenta: el que rige; si
 *   ninguno, el próximo. Las pantallas publicadas toman una fila cualquiera (hz:a2645786:D1, como la tarifa en D3).
 * @returns List of cost structures ordered by effectiveFrom DESC
 */
export async function getProviderCostStructures(
  merchantAccountId?: string,
  includeInactive: boolean = false,
  includeScheduled: boolean = false,
) {
  const where: any = {}

  if (merchantAccountId) {
    where.merchantAccountId = merchantAccountId
  }

  if (!includeInactive) {
    where.active = true
  }

  const costStructures = await prisma.providerCostStructure.findMany({
    where,
    include: {
      merchantAccount: {
        include: {
          provider: {
            select: {
              id: true,
              code: true,
              name: true,
            },
          },
        },
      },
    },
    orderBy: {
      effectiveFrom: 'desc',
    },
  })

  logger.info('Retrieved provider cost structures', {
    count: costStructures.length,
    merchantAccountId,
    includeInactive,
    includeScheduled,
  })

  if (includeInactive || includeScheduled) return costStructures
  return unaPorPosicion(costStructures, c => c.merchantAccountId)
}

/**
 * Get a single cost structure by ID
 * @param id Cost structure ID
 * @returns Cost structure with merchant account and provider details
 */
export async function getProviderCostStructure(id: string) {
  const costStructure = await prisma.providerCostStructure.findUnique({
    where: { id },
    include: {
      merchantAccount: {
        include: {
          provider: true,
        },
      },
    },
  })

  if (!costStructure) {
    throw new NotFoundError(`Estructura de costos ${id} no encontrada`)
  }

  logger.info('Retrieved provider cost structure', {
    costStructureId: id,
    merchantAccountId: costStructure.merchantAccountId,
    effectiveFrom: costStructure.effectiveFrom,
  })

  return costStructure
}

/**
 * Get the currently active cost structure for a merchant account
 * @param merchantAccountId Merchant account ID
 * @returns Active cost structure or null
 */
export async function getActiveCostStructure(merchantAccountId: string) {
  const now = new Date()

  const costStructure = await prisma.providerCostStructure.findFirst({
    where: {
      merchantAccountId,
      active: true,
      effectiveFrom: { lte: now },
      OR: [
        { effectiveTo: null }, // No end date (current)
        { effectiveTo: { gte: now } },
      ],
    },
    orderBy: {
      effectiveFrom: 'desc',
    },
  })

  if (costStructure) {
    logger.info('Retrieved active cost structure', {
      costStructureId: costStructure.id,
      merchantAccountId,
    })
  } else {
    logger.warn('No active cost structure found', { merchantAccountId })
  }

  return costStructure
}

/**
 * Create a new provider cost structure
 * El anterior sigue rigiendo hasta que empieza éste.
 *
 * @param data Cost structure creation data
 * @returns Created cost structure
 */
export async function createProviderCostStructure(data: CreateProviderCostStructureData) {
  // Validate merchant account exists
  const merchantAccount = await prisma.merchantAccount.findUnique({
    where: { id: data.merchantAccountId },
    include: {
      provider: true,
    },
  })

  if (!merchantAccount) {
    throw new NotFoundError(`Cuenta de comercio ${data.merchantAccountId} no encontrada`)
  }

  // Validate rates are between 0 and 1 (0% to 100%)
  if (data.debitRate < 0 || data.debitRate > 1) {
    throw new BadRequestError('debitRate must be between 0 and 1 (0% to 100%)')
  }
  if (data.creditRate < 0 || data.creditRate > 1) {
    throw new BadRequestError('creditRate must be between 0 and 1 (0% to 100%)')
  }
  if (data.amexRate < 0 || data.amexRate > 1) {
    throw new BadRequestError('amexRate must be between 0 and 1 (0% to 100%)')
  }
  if (data.internationalRate < 0 || data.internationalRate > 1) {
    throw new BadRequestError('internationalRate must be between 0 and 1 (0% to 100%)')
  }

  // Validate effectiveFrom is not in the past (allow same day)
  // Compare dates only (ignore time), using Mexico City timezone
  const nowMexico = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Mexico_City' }) // YYYY-MM-DD format
  const effectiveFromStr = data.effectiveFrom.toISOString().split('T')[0] // YYYY-MM-DD format
  if (effectiveFromStr < nowMexico) {
    throw new BadRequestError('effectiveFrom cannot be in the past')
  }

  const { merchantAccountId } = data
  const inicio = inicioDeVigencia(data.effectiveFrom)

  // El anterior no se toca: sigue rigiendo hasta que empieza éste. Antes se apagaba al programar y los cobros se quedaban sin costo.
  const costStructure = await prisma.$transaction(async tx => {
    await enFilaPorCuenta(tx, 'costo', merchantAccountId)
    const ahora = new Date()
    // `data.effectiveFrom`: el mismo día guardado antes, a medianoche UTC.
    const repetida = await laDeEsaFecha(tx, merchantAccountId, [inicio, data.effectiveFrom], ahora)
    // La base acepta una por fecha: si la de hoy ya se apagó, ésta empieza ahora mismo.
    const desde = repetida && !repetida.active && inicio >= venueStartOfDay() ? ahora : inicio
    if (desde === inicio) avisarFechaRepetida('costo', repetida)
    // Uno de hoy guardado con hora le ganaría a éste.
    await tx.providerCostStructure.updateMany({
      where: { merchantAccountId, active: true, effectiveFrom: { gt: inicio, lte: ahora } },
      data: { active: false, effectiveTo: ahora },
    })
    return tx.providerCostStructure.create({
      data: {
        providerId: merchantAccount.providerId,
        merchantAccountId: data.merchantAccountId,
        effectiveFrom: desde,
        effectiveTo: null, // New cost structure has no end date
        debitRate: data.debitRate,
        creditRate: data.creditRate,
        amexRate: data.amexRate,
        internationalRate: data.internationalRate,
        includesTax: data.includesTax ?? null,
        ...(data.taxRate !== undefined ? { taxRate: data.taxRate } : {}),
        fixedCostPerTransaction: data.fixedCostPerTransaction || null,
        monthlyFee: data.monthlyFee || null,
        notes: data.notes || null,
        active: true,
      },
      include: {
        merchantAccount: {
          include: {
            provider: true,
          },
        },
      },
    })
  })

  logger.info('Provider cost structure created', {
    costStructureId: costStructure.id,
    merchantAccountId: data.merchantAccountId,
    providerCode: merchantAccount.provider.code,
    effectiveFrom: inicio,
  })

  return costStructure
}

/**
 * Las altas (asistentes) ponen un costo sólo si la cuenta no tiene uno que rija hoy: uno vencido o programado no cuenta. Se comprueba y
 * se crea en fila con los demás guardados, para no imponerse al que otra persona acaba de poner.
 */
export async function crearCostoSiNoRigeNinguno(data: Omit<Prisma.ProviderCostStructureUncheckedCreateInput, 'effectiveFrom'>) {
  return prisma.$transaction(async tx => {
    await enFilaPorCuenta(tx, 'costo', data.merchantAccountId)
    if (await findActiveProviderCostStructure(data.merchantAccountId, new Date(), tx)) return null
    return tx.providerCostStructure.create({ data: { ...data, effectiveFrom: new Date(), active: true } })
  })
}

/**
 * Update a provider cost structure
 * NOTE: Updating rates on an active cost structure is allowed,
 * but changing effectiveFrom/effectiveTo requires careful consideration
 *
 * @param id Cost structure ID
 * @param data Update data
 * @returns Updated cost structure
 */
export async function updateProviderCostStructure(id: string, data: UpdateProviderCostStructureData) {
  // Check if cost structure exists
  const existingCostStructure = await prisma.providerCostStructure.findUnique({
    where: { id },
  })

  if (!existingCostStructure) {
    throw new NotFoundError(`Estructura de costos ${id} no encontrada`)
  }

  // Validate rates if provided
  if (data.debitRate !== undefined && (data.debitRate < 0 || data.debitRate > 1)) {
    throw new BadRequestError('debitRate must be between 0 and 1 (0% to 100%)')
  }
  if (data.creditRate !== undefined && (data.creditRate < 0 || data.creditRate > 1)) {
    throw new BadRequestError('creditRate must be between 0 and 1 (0% to 100%)')
  }
  if (data.amexRate !== undefined && (data.amexRate < 0 || data.amexRate > 1)) {
    throw new BadRequestError('amexRate must be between 0 and 1 (0% to 100%)')
  }
  if (data.internationalRate !== undefined && (data.internationalRate < 0 || data.internationalRate > 1)) {
    throw new BadRequestError('internationalRate must be between 0 and 1 (0% to 100%)')
  }

  // Validate timeline consistency if dates are being changed
  if (data.effectiveFrom && data.effectiveTo) {
    if (data.effectiveFrom >= data.effectiveTo) {
      throw new BadRequestError('effectiveFrom must be before effectiveTo')
    }
  }

  const { merchantAccountId } = existingCostStructure
  const costStructure = await prisma.$transaction(async tx => {
    await enFilaPorCuenta(tx, 'costo', merchantAccountId)
    const ahora = new Date()
    const esta = await tx.providerCostStructure.findUniqueOrThrow({ where: { id } })
    const rige = await findActiveProviderCostStructure(merchantAccountId, ahora, tx)
    const effectiveFrom = fechaQueCambia(esta.effectiveFrom, data.effectiveFrom)
    exigirCorregible('costo', esta, rige, effectiveFrom, ahora)
    if (effectiveFrom) {
      const otros = { merchantAccountId, active: true, id: { not: id } }
      avisarFechaRepetida('costo', await laDeEsaFecha(tx, merchantAccountId, [effectiveFrom], ahora, id))
      avisarOtroEnMedio(
        'costo',
        await tx.providerCostStructure.findFirst({
          where: { ...otros, effectiveFrom: { gt: effectiveFrom, lte: ahora }, ...sinTerminar(ahora) },
          orderBy: { effectiveFrom: 'desc' },
        }),
      )
    }
    if (rige?.id === id && (data.active === false || data.effectiveTo)) await apagarLosDeAbajo(tx, esta, ahora)

    return tx.providerCostStructure.update({
      where: { id },
      data: {
        ...(effectiveFrom && { effectiveFrom }),
        ...(data.effectiveTo !== undefined && { effectiveTo: data.effectiveTo }),
        ...(data.debitRate !== undefined && { debitRate: data.debitRate }),
        ...(data.creditRate !== undefined && { creditRate: data.creditRate }),
        ...(data.amexRate !== undefined && { amexRate: data.amexRate }),
        ...(data.internationalRate !== undefined && { internationalRate: data.internationalRate }),
        ...(data.includesTax !== undefined && { includesTax: data.includesTax }),
        ...(data.taxRate !== undefined && { taxRate: data.taxRate }),
        ...(data.fixedCostPerTransaction !== undefined && { fixedCostPerTransaction: data.fixedCostPerTransaction }),
        ...(data.monthlyFee !== undefined && { monthlyFee: data.monthlyFee }),
        ...(data.notes !== undefined && { notes: data.notes }),
        ...(data.active !== undefined && { active: data.active }),
      },
      include: {
        merchantAccount: {
          include: {
            provider: true,
          },
        },
      },
    })
  })

  logger.info('Provider cost structure updated', {
    costStructureId: id,
    updates: Object.keys(data),
  })

  return costStructure
}

/** El costo que ocupa esa fecha, también uno apagado. Un programado que se apagó nunca rigió: se quita para poder usar su día otra vez. */
async function laDeEsaFecha(tx: Prisma.TransactionClient, merchantAccountId: string, fechas: Date[], ahora: Date, menos?: string) {
  const enEsaFecha = { merchantAccountId, id: { not: menos }, effectiveFrom: { in: fechas } }
  await tx.providerCostStructure.deleteMany({ where: { ...enEsaFecha, active: false, effectiveFrom: { in: fechas, gt: ahora } } })
  return tx.providerCostStructure.findFirst({ where: enEsaFecha, orderBy: { active: 'desc' }, select: { active: true } })
}

/** Al quitar el que rige (o ponerle fecha de fin), los más viejos que seguían abiertos debajo se apagan con él: si no, volvería a regir uno de ellos. */
async function apagarLosDeAbajo(
  tx: Prisma.TransactionClient,
  { merchantAccountId, effectiveFrom }: { merchantAccountId: string; effectiveFrom: Date },
  ahora: Date,
) {
  await tx.providerCostStructure.updateMany({
    where: { merchantAccountId, active: true, effectiveFrom: { lt: effectiveFrom }, ...sinTerminar(ahora) },
    data: { active: false, effectiveTo: ahora },
  })
}

/**
 * Deactivate a cost structure
 * Sets effectiveTo to today and active to false
 *
 * @param id Cost structure ID
 * @returns Updated cost structure
 */
export async function deactivateCostStructure(id: string) {
  const costStructure = await prisma.providerCostStructure.findUnique({
    where: { id },
  })

  if (!costStructure) {
    throw new NotFoundError(`Estructura de costos ${id} no encontrada`)
  }

  const updated = await prisma.$transaction(async tx => {
    await enFilaPorCuenta(tx, 'costo', costStructure.merchantAccountId)
    const ahora = new Date()
    const esta = await tx.providerCostStructure.findUniqueOrThrow({ where: { id } })
    if (!esta.active) throw new BadRequestError('La estructura de costos ya está inactiva')
    const rige = await findActiveProviderCostStructure(esta.merchantAccountId, ahora, tx)
    if (rige?.id === id) await apagarLosDeAbajo(tx, esta, ahora)
    return tx.providerCostStructure.update({
      where: { id },
      data: { effectiveTo: ahora, active: false },
      include: { merchantAccount: { include: { provider: true } } },
    })
  })

  logger.info('Provider cost structure deactivated', {
    costStructureId: id,
    effectiveTo: updated.effectiveTo,
  })

  return updated
}

/**
 * Delete a provider cost structure
 * Only allowed if no transaction costs reference it
 *
 * @param id Cost structure ID
 */
export async function deleteProviderCostStructure(id: string) {
  const costStructure = await prisma.providerCostStructure.findUnique({
    where: { id },
    include: {
      _count: {
        select: {
          transactionCosts: true,
        },
      },
    },
  })

  if (!costStructure) {
    throw new NotFoundError(`Estructura de costos ${id} no encontrada`)
  }

  // Prevent deletion if transaction costs reference this cost structure
  if (costStructure._count.transactionCosts > 0) {
    throw new BadRequestError(
      `Cannot delete cost structure because it's referenced by ${costStructure._count.transactionCosts} transaction cost(s). Deactivate instead.`,
    )
  }

  await prisma.$transaction(async tx => {
    await enFilaPorCuenta(tx, 'costo', costStructure.merchantAccountId)
    const ahora = new Date()
    const rige = await findActiveProviderCostStructure(costStructure.merchantAccountId, ahora, tx)
    if (rige?.id === id) await apagarLosDeAbajo(tx, rige, ahora)
    await tx.providerCostStructure.delete({ where: { id } })
  })

  logger.warn('Provider cost structure deleted', {
    costStructureId: id,
    merchantAccountId: costStructure.merchantAccountId,
  })
}

/**
 * Helper: Create flat-rate cost structure
 * Uses the same rate for all card types (common for certain providers)
 *
 * @param merchantAccountId Merchant account ID
 * @param effectiveFrom Effective date
 * @param flatRate Rate to apply to all card types
 * @param fixedCostPerTransaction Optional fixed fee
 * @param notes Optional notes
 * @returns Created cost structure
 */
export async function createFlatRateCostStructure(
  merchantAccountId: string,
  effectiveFrom: Date,
  flatRate: number,
  fixedCostPerTransaction?: number,
  notes?: string,
) {
  logger.info('Creating flat-rate cost structure', {
    merchantAccountId,
    flatRate,
  })

  return createProviderCostStructure({
    merchantAccountId,
    effectiveFrom,
    debitRate: flatRate,
    creditRate: flatRate,
    amexRate: flatRate,
    internationalRate: flatRate,
    fixedCostPerTransaction,
    notes: notes || 'Flat-rate pricing (same rate for all card types)',
  })
}
