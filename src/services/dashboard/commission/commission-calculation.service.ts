/**
 * Commission Calculation Service
 *
 * Creates immutable commission records following the TransactionCost pattern.
 * Called automatically when a Payment is COMPLETED.
 *
 * Key Business Rules:
 * - Commissions are BONUSES for employees (they earn MORE based on sales)
 * - Tips are NOT included by default (tips are already direct bonus)
 * - Idempotent: Won't create duplicate for same payment
 * - Rate cascade: Override > Tier > Role Rate > Default Rate
 * - Creates negative records for refunds (proportional to original)
 *
 * Flow:
 * 1. Payment COMPLETED → createCommissionForPayment()
 * 2. Find active config for venue
 * 3. Determine recipient (CREATOR/SERVER/PROCESSOR)
 * 4. Check for override/tier rates
 * 5. Calculate commission
 * 6. Create immutable CommissionCalculation record
 */

import prisma from '../../../utils/prismaClient'
import { ORDER_LOCK_WAIT_BUDGET, lockExistingOrderForPayment } from '../../shared/paymentShiftClaim'
import { folioDeEncargo } from '../../shared/cuentaDeEncargo'
import { cobradoQueCubreEnTx } from '../../shared/saldoReabiertoAlReembolsar'
import { organizacionDeLaSedeActivada, venueHasServicePayAccess } from '../staffPay/acceso'
import logger from '../../../config/logger'
import {
  PaymentEffect,
  Prisma,
  CommissionCalcType,
  CommissionCalcStatus,
  CommissionPayoutStatus,
  CommissionSummaryStatus,
  PaymentType,
  TierPeriod,
} from '@prisma/client'
import { NotFoundError, BadRequestError } from '../../../errors/AppError'
import {
  WHERE_PAYMENT_IS_NOT_EXCHANGE_CREDIT,
  WHERE_PAYMENT_IS_EXCHANGE_CREDIT,
  origenEconomicoDeDevolucion,
  sqlOrigenEconomico,
  whereDevolucionConOrigen,
  sqlPaymentIsNotExchangeCredit,
} from '../../exchanges/exchangeMarks'
import { logAction } from '../activity-log.service'
import { writeLegacyActivityAuditTx } from '../../activityAudit.service'
import { recalculateSummary } from './commission-aggregation.service'
import { resumenesCalculados } from './resumenesCalculados'
import { applyAttendancePenalty, resolveAttendancePenaltyRate } from './commission-attendance'
import {
  committedAndPendingCommissionProgress,
  findActiveCommissionConfig,
  findActiveCommissionConfigs,
  findActiveOverride,
  getRecipientStaffId,
  calculateFinalRate,
  applyCommissionBounds,
  calculateBaseAmount,
  alreadyCommissionedItemBase,
  deCategorias,
  loadOrderCommissionLines,
  sobranteDe,
  validateStaffForCommission,
  commissionExistsForPayment,
  decimalToNumber,
  getPeriodDateRange,
  getVenueTimezone,
  CommissionConfigWithRelations,
  cobroDeLaOrden,
  ivaDelCobro,
  listaDeLaOrden,
  otrosCobros,
  baseDelCobro,
  ORDEN_PARA_REPARTO_SELECT,
  reintentarSiHayBloqueoMutuo,
} from './commission-utils'
import { COMMISSION_BASE, resolveCommissionBase } from './commission-base'
import { completa, redondearRepartido, repartir } from './repartoPorCobro'
import { aplicaALaPersona } from './personasElegidas'
import { categoriasPropias } from './duenoDeCategorias'
import { comisionarPorRenglon, type Fraccion, fraccionesPorArticulos } from './comisionPorRenglon'
import { asegurarIdsDelNegocio } from './idsDelNegocio'
import { subMonths, startOfMonth, endOfMonth } from 'date-fns'
import { toZonedTime, fromZonedTime } from 'date-fns-tz'
import { getApplicableTierRate, resolveGoalBasedTier } from './commission-tier.service'

// ============================================
// Type Definitions
// ============================================

export interface CommissionCalculationResult {
  calculationId: string
  paymentId: string
  staffId: string
  baseAmount: number
  effectiveRate: number
  grossCommission: number
  netCommission: number
  tierLevel?: number
  tierName?: string
}

// ============================================
// Internal helpers
// ============================================

type CommissionSink = (data: Prisma.CommissionCalculationUncheckedCreateInput) => Promise<{ id: string }>
type CommissionOptions = { db?: Prisma.TransactionClient; sink?: CommissionSink }

type LoadedPayment = {
  id: string
  venueId: string
  orderId: string | null
  processedById: string | null
  tipAmount: Prisma.Decimal
  createdAt: Date
  order: { createdById: string | null; servedById: string | null } | null
  shift: { id: string } | null
}

/** Un monto al centavo, ½↑ en decimal: lo que guarda una columna `Decimal(10,2)`. */
const alCentavo = (n: number) => new Prisma.Decimal(n).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).toNumber()

/** ¿La tasa depende de lo que la persona lleva vendido? Por niveles, o con «Meta como escalón». */
const metaComoEscalon = (config: CommissionConfigWithRelations) => !!(config.useGoalAsTier && config.goalBonusRate)
const pagaPorNivel = (config: CommissionConfigWithRelations) => metaComoEscalon(config) || config.calcType === CommissionCalcType.TIERED

/**
 * El nivel en que va la persona, por lo que ELLA lleva vendido en el periodo de `at`; `null` si la regla no paga por niveles.
 * Es el mismo para una venta suya y para su parte de una liga repartida: no depende del tamaño del cobro (hz:db4e970e:D5).
 */
async function nivelDeLaPersona(
  config: CommissionConfigWithRelations,
  staffId: string,
  venueId: string,
  at: Date,
  db: Prisma.TransactionClient,
): Promise<{ tierLevel: number; tierName: string; rate: number } | null> {
  if (metaComoEscalon(config)) {
    const timezone = await getVenueTimezone(venueId, db)
    const { start, end } = getPeriodDateRange(TierPeriod.MONTHLY, at, timezone)
    const periodBase = (await committedAndPendingCommissionProgress(db, venueId, staffId, start, end)).amount
    return resolveGoalBasedTier(staffId, venueId, config, periodBase, db)
  }
  return config.calcType === CommissionCalcType.TIERED ? getApplicableTierRate(config.id, staffId, venueId, db, at) : null
}

async function createCalcForConfig(
  payment: LoadedPayment,
  config: CommissionConfigWithRelations,
  importes: { baseAmount: number; tipAmount: number; discountAmount: number; taxAmount: number },
  options: CommissionOptions = {},
): Promise<CommissionCalculationResult | null> {
  // A6 F2 (Codex bloque A r1 [P2]): la fila —también la congelada en cola— lleva sus importes al centavo, como su columna.
  // Base + propina en binario (32.2 + 0.2 = 32.400000000000006) dejaba un snapshot que valía distinto en cola que
  // materializado. La comisión sale de esa base en decimal: en binario 32.4 × 0.05 o 2.3 × 0.05 pierden el medio centavo.
  const amounts = {
    baseAmount: alCentavo(importes.baseAmount),
    tipAmount: alCentavo(importes.tipAmount),
    discountAmount: alCentavo(importes.discountAmount),
    taxAmount: alCentavo(importes.taxAmount),
  }
  const db = options.db ?? prisma
  const recipientStaffId = getRecipientStaffId({ processedById: payment.processedById }, payment.order, config.recipient)
  if (!recipientStaffId) {
    logger.warn('Could not determine commission recipient', { paymentId: payment.id, configId: config.id })
    return null
  }
  // D-ELEGIDOS (fase 3): un esquema de «sólo personas elegidas» no le calcula nada a quien no está en su lista.
  if (!aplicaALaPersona(config, recipientStaffId)) return null

  const staffInfo = await validateStaffForCommission(recipientStaffId, payment.venueId, db)
  if (!staffInfo) return null

  // Idempotency: one calc per (payment, config, staff). Lets webhook retries
  // run safely and lets multiple configs coexist on the same payment.
  const existing = await db.commissionCalculation.findFirst({
    where: { paymentId: payment.id, configId: config.id, staffId: recipientStaffId, status: { not: CommissionCalcStatus.VOIDED } },
    select: { id: true },
  })
  if (existing) {
    logger.info('Commission already exists for (payment, config, staff)', {
      paymentId: payment.id,
      configId: config.id,
      staffId: recipientStaffId,
    })
    return null
  }

  const override = await findActiveOverride(config.id, recipientStaffId, payment.createdAt, db)
  if (override?.excludeFromCommissions) return null

  // El periodo de los niveles y de la meta es el de la fecha con que ESTA comisión se guarda (hz:15ec4b14:D21).
  const calculatedAt = options.sink ? payment.createdAt : new Date()
  const nivel = await nivelDeLaPersona(config, recipientStaffId, payment.venueId, calculatedAt, db)
  const effectiveRate = calculateFinalRate(config, override, staffInfo.role, nivel?.rate ?? null)

  let grossCommission =
    config.calcType === CommissionCalcType.FIXED
      ? decimalToNumber(config.defaultRate)
      : new Prisma.Decimal(amounts.baseAmount).mul(effectiveRate).toNumber()

  let netCommission = applyCommissionBounds(grossCommission, config)
  grossCommission = alCentavo(grossCommission)
  netCommission = alCentavo(netCommission)

  // Asistencia → comisiones: sólo si el esquema la prendió; falla abierta (comisión completa).
  const attendancePenaltyRate = await resolveAttendancePenaltyRate(
    {
      config,
      staffId: recipientStaffId,
      venueId: payment.venueId,
      at: payment.createdAt,
    },
    db,
  )
  netCommission = applyAttendancePenalty(netCommission, attendancePenaltyRate)

  const calculationData: Prisma.CommissionCalculationUncheckedCreateInput = {
    venueId: payment.venueId,
    staffId: recipientStaffId,
    paymentId: payment.id,
    orderId: payment.orderId,
    shiftId: payment.shift?.id,
    configId: config.id,
    baseAmount: amounts.baseAmount,
    tipAmount: amounts.tipAmount,
    discountAmount: amounts.discountAmount,
    taxAmount: amounts.taxAmount,
    effectiveRate,
    grossCommission,
    netCommission,
    calcType: config.calcType,
    tier: nivel?.tierLevel,
    tierName: nivel?.tierName,
    attendancePenaltyRate,
    status: CommissionCalcStatus.CALCULATED,
    calculatedAt,
  }
  const calculation = options.sink ? await options.sink(calculationData) : await db.commissionCalculation.create({ data: calculationData })

  return {
    calculationId: calculation.id,
    paymentId: payment.id,
    staffId: recipientStaffId,
    baseAmount: amounts.baseAmount,
    effectiveRate,
    grossCommission,
    netCommission,
    tierLevel: nivel?.tierLevel,
    tierName: nivel?.tierName,
  }
}

type ImportesDeRegla = { baseAmount: number; tipAmount: number; discountAmount: number; taxAmount: number }
type CobroConSuOrden = Prisma.PaymentGetPayload<{ include: { order: { select: typeof ORDEN_PARA_REPARTO_SELECT } } }>

/**
 * 🔴 MONEY: un importe fijo es por venta, y los abonos de un encargo son UNA (hz:57ef22f9). Lo gana el que deja pagada su cuenta principal:
 * ni uno anterior, ni uno que llega cuando ya lo estaba, ni uno de un Adicional. Un Adicional sólo repone lo que quitó una devolución que se
 * volvió a deber en él. Se decide por importes y con la orden tomada: cuánto cubrían los demás antes de éste ya no cambia.
 *
 * El que no lo gana guarda $0, sin el mínimo: lo vendido de cada abono sigue contando para metas y bonos.
 */
async function importeFijoDelCobro(
  db: Prisma.TransactionClient,
  payment: CobroConSuOrden,
  config: CommissionConfigWithRelations,
): Promise<CommissionConfigWithRelations> {
  const { venueId, orderId } = payment
  const cuenta = orderId
    ? await db.order.findFirst({
        where: { id: orderId, venueId, workOrderId: { not: null } },
        select: { orderNumber: true, workOrder: { select: { id: true, number: true } } },
      })
    : null
  if (!cuenta?.workOrder) return config
  const { totalOrden, cobro } = cobroDeLaOrden(payment)
  const pagado = (await cobradoQueCubreEnTx(db, { venueId, orderId })).amount
  const laLiquida = completa(pagado, totalOrden) && !completa(pagado.minus(cobro), totalOrden)
  if (laLiquida && cuenta.orderNumber === folioDeEncargo(cuenta.workOrder.number)) return config
  const defaultRate = laLiquida ? await fijoPorReponer(db, orderId, cuenta.workOrder.id, config.id) : new Prisma.Decimal(0)
  return { ...config, defaultRate, minAmount: null }
}

/** Lo que le quitaron a esta regla las devoluciones del encargo que se deben en `orderId`. Una foto: lo que está en cola o ya en su fila. */
async function fijoPorReponer(
  db: Prisma.TransactionClient,
  orderId: string,
  workOrderId: string,
  configId: string,
): Promise<Prisma.Decimal> {
  const [{ quitado }] = await db.$queryRaw<Array<{ quitado: Prisma.Decimal }>>(Prisma.sql`
    WITH devoluciones AS (
      SELECT p.id FROM "Payment" p JOIN "Order" o ON o.id = p."orderId"
      WHERE o."workOrderId" = ${workOrderId} AND p.type = 'REFUND' AND p.status = 'COMPLETED'
        AND p."processorData"->>'debidaEn' = ${orderId}
    )
    SELECT COALESCE(-SUM(x.comision), 0) AS quitado FROM (
      SELECT "grossCommission" AS comision FROM "CommissionCalculation"
      WHERE "configId" = ${configId} AND status <> 'VOIDED' AND "paymentId" IN (SELECT id FROM devoluciones)
      UNION ALL
      SELECT ROUND((payload->>'grossCommission')::numeric, 2) FROM "PaymentEffect"
      WHERE kind = 'COMMISSION' AND status IN ('PENDING', 'PROCESSING', 'DEAD_LETTER')
        AND payload->>'configId' = ${configId} AND "paymentId" IN (SELECT id FROM devoluciones)
    ) x`)
  return new Prisma.Decimal(quitado)
}

/**
 * Cuánto de ESTE cobro le toca a cada regla activa: primero las de categorías, luego la general con el sobrante. La que no trae nada no sale.
 * Es la misma cuenta para la venta de una persona y para una liga repartida (hz:db4e970e:D9: el reparto pagaba una sola regla). Recibe las
 * reglas en `ORDEN_DE_ESQUEMAS` y corre con el candado de la orden tomado.
 */
async function importesPorRegla(
  payment: CobroConSuOrden,
  configs: CommissionConfigWithRelations[],
  db: Prisma.TransactionClient,
): Promise<Array<{ config: CommissionConfigWithRelations; importes: ImportesDeRegla }>> {
  // A1 (Codex r3-14): el descuento, el IVA y la base por categorías son de la ORDEN; cada cobro comisiona SU parte. Los
  // otros cobros se leen por esquema (`otrosCobros`) con el candado de la orden.
  const enLaOrden = cobroDeLaOrden(payment)

  const categoryScoped = configs.filter(c => c.filterByCategories && c.categoryIds.length > 0)
  const generalConfig = configs.find(c => !(c.filterByCategories && c.categoryIds.length > 0))
  const claimed = [...new Set(categoryScoped.flatMap(c => c.categoryIds))]
  // S-SOLAPE (dinero): cada categoría tiene UN dueño —el esquema de mayor prioridad que la reclama— y paga una sola vez.
  const propias = categoriasPropias(categoryScoped)

  // 🔴 MONEY: la base por categorías y la del sobrante vienen de los ITEMS DE LA ORDEN pero esto corre POR COBRO. Cada cobro se lleva su parte
  // proporcional (antes el PRIMERO se llevaba toda: devolverlo dejaba la comisión en $0 aunque seguía cobrada la otra mitad) y nunca más de
  // lo que queda por comisionar (Mindform, $34.20 sobre una venta de $380; 268c5fc6). Y queda guardado renglón por renglón
  // (`comisionPorRenglon.ts`): lo leen el siguiente cobro de la cuenta y la devolución de éste.
  const cuenta = categoryScoped.length > 0 && payment.orderId ? await loadOrderCommissionLines(payment.orderId, db) : null
  const porEsquema =
    cuenta && payment.orderId
      ? await comisionarPorRenglon(
          db,
          { id: payment.id, venueId: payment.venueId, orderId: payment.orderId },
          enLaOrden,
          cuenta,
          [
            ...categoryScoped.map(config => ({ config, suyos: deCategorias(propias.get(config.id) ?? []) })),
            ...(generalConfig ? [{ config: generalConfig, suyos: sobranteDe(claimed) }] : []),
          ],
          generalConfig ? null : sobranteDe(claimed),
        )
      : new Map<string, number>()
  const deRenglones = (config: CommissionConfigWithRelations): ImportesDeRegla => {
    const tip = config.includeTips ? decimalToNumber(payment.tipAmount) : 0
    return { baseAmount: (porEsquema.get(config.id) ?? 0) + tip, tipAmount: tip, discountAmount: 0, taxAmount: 0 }
  }
  /** El cobro entero: no hay de qué categoría sea. */
  const cobroEntero = async (config: CommissionConfigWithRelations): Promise<ImportesDeRegla> => {
    const otros = await otrosCobros(db, payment, config.id)
    if (resolveCommissionBase(config) === COMMISSION_BASE.PRECIO_DE_LISTA && payment.orderId && payment.order) {
      // A1e (Codex r3-2 y r3-3): «precio de lista» es la lista de la ORDEN —renglones más cargo, la misma con y sin IVA
      // (`listaDeLaOrden`)— y cada cobro se lleva su parte, como la base de categorías. Sigue siendo el esquema GENERAL: el
      // sobrante no lleva el cargo.
      const base = baseDelCobro(
        enLaOrden,
        listaDeLaOrden(payment.order, config),
        await alreadyCommissionedItemBase(payment.orderId, config.id, db, true),
        otros,
      )
      const tip = config.includeTips ? decimalToNumber(payment.tipAmount) : 0
      // La fila guarda, como en «Lo cobrado», su parte del descuento de la orden (A1b: los otros cobros la leen) y el IVA de su
      // póliza.
      return {
        baseAmount: base + tip,
        tipAmount: tip,
        discountAmount: repartir(enLaOrden, enLaOrden.descuento, otros, 'descuento').toNumber(),
        taxAmount: ivaDelCobro(payment).toNumber(),
      }
    }
    // A1: la parte de ESTE cobro del descuento efectivo de la orden, con lo que ya recibieron los otros cobros (sus filas de
    // este esquema, no el orden de las fechas). A1e: el IVA es el de la póliza de ESTE cobro, no una parte del de la orden.
    const r = calculateBaseAmount(
      {
        amount: payment.amount,
        tipAmount: payment.tipAmount,
        taxAmount: ivaDelCobro(payment),
        discountAmount: repartir(enLaOrden, enLaOrden.descuento, otros, 'descuento'),
      },
      config,
    )
    // La fila guarda la propina que ENTRÓ a la base (el reverso de un reembolso lo lee así).
    return { ...r, tipAmount: config.includeTips ? r.tipAmount : 0 }
  }

  // 🔴 hz:97eaf58b:D1: sin nada de sus categorías en este cobro, la propina sola no le paga a una regla por categoría.
  const reglas = categoryScoped.filter(c => porEsquema.has(c.id)).map(config => ({ config, importes: deRenglones(config) }))
  if (generalConfig) {
    // Sin reglas por categoría, o en una venta de importe libre (no trae productos), todo es sobrante. Antes esa venta le pagaba $0.
    const todoEsSobrante = !cuenta?.lines.length
    reglas.push({ config: generalConfig, importes: todoEsSobrante ? await cobroEntero(generalConfig) : deRenglones(generalConfig) })
  }
  const conBase = reglas.filter(({ importes }) => alCentavo(importes.baseAmount) > 0)
  for (const r of conBase) if (r.config.calcType === CommissionCalcType.FIXED) r.config = await importeFijoDelCobro(db, payment, r.config)
  return conBase
}

// ============================================
// Main Entry Points
// ============================================

/**
 * Create commission calculation for a payment
 *
 * This is the main entry point, called after payment COMPLETED.
 * Follows TransactionCost pattern: create immutable financial record.
 * Evaluates ALL active configs — category-scoped configs each bill their
 * own categories; a catch-all config bills the leftover.
 *
 * @param paymentId - Payment ID that triggered this calculation
 * @returns Array of commission calculation results (one per config that fired)
 */
export async function createCommissionForPayment(
  paymentId: string,
  options: CommissionOptions = {},
): Promise<CommissionCalculationResult[]> {
  if (!options.db) return prisma.$transaction(tx => createCommissionForPayment(paymentId, { ...options, db: tx }))
  const db = options.db
  logger.info('Creating commission for payment', { paymentId })

  const payment = await db.payment.findUnique({
    where: { id: paymentId },
    include: {
      order: { select: ORDEN_PARA_REPARTO_SELECT },
      shift: { select: { id: true } },
      venue: { select: { id: true, timezone: true } },
    },
  })
  if (!payment) throw new NotFoundError(`Payment ${paymentId} not found`)
  if (payment.type === PaymentType.TEST) {
    logger.info('Skipping commission: TEST payment', { paymentId })
    return []
  }
  if (payment.status !== 'COMPLETED') {
    logger.info('Skipping commission: not COMPLETED', { paymentId, status: payment.status })
    return []
  }
  // Lo que faltó de un abono anotado de menos lo registra quien corrige (encargos); la comisión es de quien cobró el original.
  const { corrige } = (payment.processorData ?? {}) as { corrige?: string }
  if (corrige) {
    const original = await db.payment.findFirstOrThrow({
      where: { id: corrige, venueId: payment.venueId },
      select: { processedById: true },
    })
    payment.processedById = original.processedById
  }

  const configs = await findActiveCommissionConfigs(payment.venueId, payment.createdAt, db)
  if (configs.length === 0) {
    logger.info('No active commission config', { paymentId, venueId: payment.venueId })
    return []
  }

  {
    if (payment.orderId)
      await db.$queryRaw(Prisma.sql`SELECT id FROM "Order" WHERE id = ${payment.orderId} AND "venueId" = ${payment.venueId} FOR UPDATE`)
    const recipients = [
      ...new Set(
        configs
          .map(config => getRecipientStaffId({ processedById: payment.processedById }, payment.order, config.recipient))
          .filter((id): id is string => !!id),
      ),
    ].sort()
    if (recipients.length)
      await db.$queryRaw(
        Prisma.sql`SELECT id FROM "StaffVenue" WHERE "venueId" = ${payment.venueId} AND "staffId" IN (${Prisma.join(recipients)}) ORDER BY "staffId" FOR UPDATE`,
      )
  }

  const results: CommissionCalculationResult[] = []
  for (const { config, importes } of await importesPorRegla(payment, configs, db)) {
    const r = await createCalcForConfig(payment, config, importes, options)
    if (r) results.push(r)
  }

  logger.info('Commission(s) created for payment', { paymentId, count: results.length })
  return results
}

/**
 * `Decimal` con precisión de sobra (100 dígitos) para que los PRODUCTOS de montos sean exactos: el reverso multiplica hasta
 * cuatro montos y divide UNA sola vez, al final, así que el ½↑ a centavos ve el valor exacto. Con la precisión de fábrica
 * (20 dígitos) una fracción que no termina —2.50/12— se cortaba antes de multiplicar y un empate de medio centavo (0.375)
 * se redondeaba hacia abajo (Ronda 1 de A3).
 */
const Exacto = Prisma.Decimal.clone({ precision: 100 })
const CERO = new Exacto(0)
/** Un monto como venga —`Decimal` de la base, texto o número del efecto en cola, o nada— en decimal exacto. */
const dec = (v: unknown) => new Exacto(v == null ? 0 : String(v))

const CAMPOS_DEL_REVERSO = ['baseAmount', 'tipAmount', 'discountAmount', 'taxAmount', 'grossCommission', 'netCommission'] as const
type CampoDelReverso = (typeof CAMPOS_DEL_REVERSO)[number]
type CamposDelReverso = Record<CampoDelReverso, Prisma.Decimal>

/**
 * Las devoluciones COMPLETADAS de un cobro, incluidas las de su cadena por el origen económico. Sin las de
 * crédito de cambio (spec §7.6): lo que pasó a la venta nueva no regresó a la clienta, así que no revierte comisión.
 */
const devolucionesDe = (venueId: string, originalPaymentId: string): Prisma.PaymentWhereInput => ({
  venueId,
  type: PaymentType.REFUND,
  status: 'COMPLETED',
  AND: [whereDevolucionConOrigen(originalPaymentId), WHERE_PAYMENT_IS_NOT_EXCHANGE_CREDIT],
})

/**
 * Lo YA revertido de una fila original (persona + esquema) por las DEMÁS devoluciones del cobro (las de `devolucionesDe`), en
 * positivo: lo materializado (en cualquier estado: anular un reverso es decidir que esa parte no se revierte) más lo que sigue en cola.
 * Un efecto cuya fila ya existe —el enganche directo viejo de la terminal la creaba aparte— se cuenta una sola vez, por la
 * fila. Todo en SQL: sin tope de filas que trunque la suma (Codex plan r1-2).
 */
async function revertidoPorLasOtras(
  db: Prisma.TransactionClient,
  w: { venueId: string; originalPaymentId: string; refundPaymentId: string; configId: string; staffId: string },
): Promise<CamposDelReverso> {
  const [fila] = await db.$queryRaw<Array<Record<CampoDelReverso, Prisma.Decimal | null>>>(Prisma.sql`
    WITH devoluciones AS (
      SELECT p.id FROM "Payment" p
      WHERE p."venueId" = ${w.venueId}
        AND p.type = 'REFUND'
        AND p.status = 'COMPLETED'
        AND ${sqlOrigenEconomico('p')} = ${w.originalPaymentId}
        AND p.id <> ${w.refundPaymentId}
        AND ${sqlPaymentIsNotExchangeCredit('p')}
    ),
    revertido AS (
      SELECT cc."baseAmount" AS b, cc."tipAmount" AS t, cc."discountAmount" AS d, cc."taxAmount" AS x,
             cc."grossCommission" AS g, cc."netCommission" AS n
      FROM "CommissionCalculation" cc
      WHERE cc."venueId" = ${w.venueId} AND cc."configId" = ${w.configId} AND cc."staffId" = ${w.staffId}
        AND cc."paymentId" IN (SELECT id FROM devoluciones)
      UNION ALL
      -- Lo que guardaría el worker (Decimal(10,2)): un efecto viejo trae floats como -0.009999999999999998 o -0.015.
      SELECT COALESCE(ROUND((e.payload->>'baseAmount')::numeric, 2), 0), COALESCE(ROUND((e.payload->>'tipAmount')::numeric, 2), 0),
             COALESCE(ROUND((e.payload->>'discountAmount')::numeric, 2), 0), COALESCE(ROUND((e.payload->>'taxAmount')::numeric, 2), 0),
             COALESCE(ROUND((e.payload->>'grossCommission')::numeric, 2), 0), COALESCE(ROUND((e.payload->>'netCommission')::numeric, 2), 0)
      FROM "PaymentEffect" e
      WHERE e."venueId" = ${w.venueId}
        AND e.kind = 'COMMISSION'
        AND e.status IN ('PENDING', 'PROCESSING', 'DEAD_LETTER')
        AND e."paymentId" IN (SELECT id FROM devoluciones)
        AND e.payload->>'configId' = ${w.configId}
        AND e.payload->>'staffId' = ${w.staffId}
        AND NOT EXISTS (
          SELECT 1 FROM "CommissionCalculation" c
          WHERE c."paymentId" = e."paymentId" AND c."configId" = ${w.configId} AND c."staffId" = ${w.staffId}
        )
    )
    SELECT -COALESCE(SUM(b), 0) AS "baseAmount", -COALESCE(SUM(t), 0) AS "tipAmount", -COALESCE(SUM(d), 0) AS "discountAmount",
           -COALESCE(SUM(x), 0) AS "taxAmount", -COALESCE(SUM(g), 0) AS "grossCommission", -COALESCE(SUM(n), 0) AS "netCommission"
    FROM revertido`)
  return Object.fromEntries(CAMPOS_DEL_REVERSO.map(c => [c, dec(fila?.[c])])) as CamposDelReverso
}

/**
 * Create negative commission records for a refund.
 *
 * Mirrors ALL original payment's commissions (one per config and staff): proportional to the refunded part of the payment or, when the
 * refund names its items, to what each category scheme billed for THOSE items (`comisionPorRenglon.ts`).
 *
 * 🔴 MONEY (fase 3, A3; Codex r1-4 y plan r1-1/2/3): corre bajo el candado de la orden, el mismo que toma TODO el que crea un
 * reverso (la terminal, el dashboard y el worker), así que las devoluciones confirmadas que se ven aquí son exactamente las
 * que ya calcularon su reverso más ésta —sin importar su `createdAt`, que no es el orden en que se confirman—. El reverso de
 * cada fila es «lo que debe quedar revertido con TODAS ellas, redondeado al centavo, menos lo que ya revirtieron las demás»,
 * en decimal. Así N devoluciones parciales suman exactamente la comisión, en cualquier orden.
 */
export async function createRefundCommission(
  refundPaymentId: string,
  originalPaymentId: string,
  options: CommissionOptions = {},
): Promise<CommissionCalculationResult[]> {
  if (!options.db)
    return prisma.$transaction(
      tx => createRefundCommission(refundPaymentId, originalPaymentId, { ...options, db: tx }),
      ORDER_LOCK_WAIT_BUDGET,
    )
  const db = options.db
  const refundPayment = await db.payment.findUnique({ where: { id: refundPaymentId } })
  if (!refundPayment) throw new NotFoundError(`Refund payment ${refundPaymentId} not found`)
  if (refundPayment.orderId) await lockExistingOrderForPayment(db, { venueId: refundPayment.venueId, orderId: refundPayment.orderId })
  if (origenEconomicoDeDevolucion(refundPayment.processorData) !== originalPaymentId) throw new Error('REFUND_COMMISSION_SOURCE_MISMATCH')
  const originalPayment = await cobroOriginalDelReverso(db, refundPayment)
  // La raíz de CHAIN ya está tomada por el helper, antes de pagos/turno; esta reentrada valida el origen económico.
  if (originalPayment.orderId && originalPayment.orderId !== refundPayment.orderId)
    await db.$queryRaw(
      Prisma.sql`SELECT id FROM "Order" WHERE id = ${originalPayment.orderId} AND "venueId" = ${refundPayment.venueId} FOR UPDATE`,
    )
  const originalCalcs = await db.commissionCalculation.findMany({
    where: { paymentId: originalPaymentId, status: { not: CommissionCalcStatus.VOIDED } },
  })
  const pending = await db.paymentEffect.findMany({
    where: {
      venueId: refundPayment.venueId,
      paymentId: originalPaymentId,
      kind: 'COMMISSION',
      status: { in: ['PENDING', 'PROCESSING', 'DEAD_LETTER'] },
    },
  })
  for (const effect of pending) {
    const data = effect.payload as unknown as (typeof originalCalcs)[number]
    // A6 F2: una original EN COLA se usa como la guardaría su columna, al centavo; las viejas traen binario (32.40000000000001).
    if (data.configId && data.staffId && !originalCalcs.some(c => c.configId === data.configId && c.staffId === data.staffId))
      originalCalcs.push({
        ...data,
        ...Object.fromEntries(
          CAMPOS_DEL_REVERSO.map(c => [c, new Prisma.Decimal(dec(data[c]).toDecimalPlaces(2, Exacto.ROUND_HALF_UP).toFixed(2))]),
        ),
      })
  }

  // Lo devuelto por TODAS las devoluciones confirmadas visibles del cobro (incluida ésta).
  const devuelto = await db.payment.aggregate({
    where: devolucionesDe(refundPayment.venueId, originalPaymentId),
    _sum: { amount: true, tipAmount: true },
  })
  // 🔴 MONEY: la parte devuelta se mide contra el COBRO original, venta y propina por separado — no
  // contra la base de cada fila. Dividir (venta + propina) entre la base revertía el 110% de una base
  // sin propina, y el 100% de CADA fila de una comisión dividida por una devolución de la mitad.
  // El servidor ya topa lo reembolsado a lo cobrado, así que la fracción no pasa de 1. Sin dividir: ver `Fraccion`.
  const fraccion = (devueltoX: unknown, cobrado: unknown): Fraccion => {
    const total = dec(cobrado).abs()
    return total.gt(0) ? { num: Exacto.min(dec(devueltoX).abs(), total), den: total } : { num: CERO, den: dec(1) }
  }
  const saleRatio = fraccion(devuelto._sum.amount, originalPayment.amount)
  const tipRatio = fraccion(devuelto._sum.tipAmount, originalPayment.tipAmount)
  // «Lo anoté mal» (encargos): ese dinero nunca entró. Un importe fijo no baja por eso, y una devolución de verdad se mide contra lo que sí entró.
  const corregido = originalCalcs.some(c => c.calcType === CommissionCalcType.FIXED)
    ? await db.payment.aggregate({
        where: {
          AND: [devolucionesDe(refundPayment.venueId, originalPaymentId), { processorData: { path: ['correccion'], equals: true } }],
        },
        _sum: { amount: true },
      })
    : null
  const deMas = dec(corregido?._sum.amount).abs()
  const esCorreccion = (refundPayment.processorData as { correccion?: boolean } | null)?.correccion === true
  const ratioDelFijo = deMas.gt(0)
    ? fraccion(esCorreccion ? 0 : dec(devuelto._sum.amount).abs().minus(deMas), dec(originalPayment.amount).minus(deMas))
    : null
  // hz:4df666f1:D1: si la devolución dice sus artículos, cada esquema por categorías pierde lo de los SUYOS, no la fracción del cobro.
  const porArticulos = await fraccionesPorArticulos(db, originalPayment, dec(devuelto._sum.amount).abs())
  const results: CommissionCalculationResult[] = []

  for (const originalCalc of originalCalcs) {
    // Idempotente: esta devolución ya tiene su reverso para esta persona y esquema — una fila (en cualquier estado) o un
    // efecto en cola. Recalcularlo con las devoluciones de después lo contaría dos veces.
    const existing = await db.commissionCalculation.findFirst({
      where: { paymentId: refundPaymentId, configId: originalCalc.configId, staffId: originalCalc.staffId },
      select: { id: true },
    })
    if (existing) continue
    const enCola = await db.paymentEffect.findFirst({
      where: {
        venueId: refundPayment.venueId,
        paymentId: refundPaymentId,
        kind: 'COMMISSION',
        AND: [
          { payload: { path: ['configId'], equals: originalCalc.configId } },
          { payload: { path: ['staffId'], equals: originalCalc.staffId } },
        ],
      },
      select: { id: true },
    })
    if (enCola) continue

    const ventaRatio = porArticulos?.get(originalCalc.configId) ?? saleRatio
    const base = dec(originalCalc.baseAmount)
    // `tipAmount` de la fila = la propina que ENTRÓ a su base (0 si la config la excluye), así que la
    // propina devuelta sólo pesa en la comisión que la incluyó.
    const tipInBase = Exacto.min(Exacto.max(dec(originalCalc.tipAmount), CERO), Exacto.max(base, CERO))
    // ((base − propina) × venta + propina × propina devuelta) / base, con las dos fracciones sobre un denominador común.
    const refundRatio: Fraccion = base.gt(0)
      ? {
          num: base.minus(tipInBase).mul(ventaRatio.num).mul(tipRatio.den).plus(tipInBase.mul(tipRatio.num).mul(ventaRatio.den)),
          den: base.mul(ventaRatio.den).mul(tipRatio.den),
        }
      : ventaRatio
    if (refundRatio.num.lte(0)) continue

    const ya = await revertidoPorLasOtras(db, {
      venueId: refundPayment.venueId,
      originalPaymentId,
      refundPaymentId,
      configId: originalCalc.configId,
      staffId: originalCalc.staffId,
    })
    // Lo que debe quedar revertido con TODAS las devoluciones, al centavo (½ hacia arriba, como redondea Postgres), menos lo
    // que ya revirtieron las demás. Nunca negativo: un reverso de más que dejó el código anterior no se «regresa» aquí.
    // Una pieza de tres no cabe exacta en `num`: a 50 decimales, 1.00499… vuelve a ser el 1.005 que se redondea hacia arriba.
    const tramo = (total: Prisma.Decimal, f: Fraccion, yaCampo: Prisma.Decimal) =>
      new Prisma.Decimal(
        Exacto.max(
          CERO,
          total.mul(f.num).div(f.den).toDecimalPlaces(50, Exacto.ROUND_HALF_UP).toDecimalPlaces(2, Exacto.ROUND_HALF_UP).minus(yaCampo),
        ).toFixed(2),
      )
    const comisionRatio = originalCalc.calcType === CommissionCalcType.FIXED ? (ratioDelFijo ?? refundRatio) : refundRatio
    const reverso: CamposDelReverso = {
      baseAmount: tramo(base, refundRatio, ya.baseAmount),
      tipAmount: tramo(tipInBase, tipRatio, ya.tipAmount),
      discountAmount: tramo(dec(originalCalc.discountAmount), refundRatio, ya.discountAmount),
      taxAmount: tramo(dec(originalCalc.taxAmount), refundRatio, ya.taxAmount),
      grossCommission: tramo(dec(originalCalc.grossCommission), comisionRatio, ya.grossCommission),
      netCommission: tramo(dec(originalCalc.netCommission), comisionRatio, ya.netCommission),
    }
    if (CAMPOS_DEL_REVERSO.every(campo => reverso[campo].isZero())) continue

    const data: Prisma.CommissionCalculationUncheckedCreateInput = {
      venueId: originalCalc.venueId,
      staffId: originalCalc.staffId,
      paymentId: refundPaymentId,
      orderId: originalCalc.orderId,
      shiftId: originalCalc.shiftId,
      configId: originalCalc.configId,
      // La parte de SU base que se devolvió (no el reembolso completo): `alreadyCommissionedItemBase`
      // suma `baseAmount − tipAmount` de estas filas.
      baseAmount: reverso.baseAmount.negated(),
      tipAmount: reverso.tipAmount.negated(),
      discountAmount: reverso.discountAmount.negated(),
      taxAmount: reverso.taxAmount.negated(),
      effectiveRate: originalCalc.effectiveRate,
      grossCommission: reverso.grossCommission.negated(),
      netCommission: reverso.netCommission.negated(),
      calcType: originalCalc.calcType,
      tier: originalCalc.tier,
      tierName: originalCalc.tierName,
      status: CommissionCalcStatus.CALCULATED,
      calculatedAt: refundPayment.createdAt,
    }
    const calculation = options.sink ? { ...data, ...(await options.sink(data)) } : await db.commissionCalculation.create({ data })
    results.push({
      calculationId: calculation.id,
      paymentId: refundPaymentId,
      staffId: originalCalc.staffId,
      baseAmount: Number(data.baseAmount),
      effectiveRate: decimalToNumber(originalCalc.effectiveRate),
      grossCommission: Number(calculation.grossCommission),
      netCommission: Number(calculation.netCommission),
    })
  }
  return results
}

// ============================================
// Void / Correction Operations
// ============================================

/**
 * 🔴 La ÚNICA forma de anular una comisión (fase 3, A4; spec §6.4; Codex r1-1, r2-1, r2-28). La usan
 * `voidCommissionCalculation` (dashboard) y `createClawback`.
 *
 * Bajo el candado de la orden —el mismo de `createRefundCommission` y del worker de efectos—:
 *   1. anula la comisión;
 *   2. anula sus reversos YA materializados (las filas de sus devoluciones, misma persona y esquema): así cada fila revierte
 *      exactamente lo suyo y el neto de la venta queda en $0 en cualquier orden;
 *   3. los reversos todavía EN COLA no se tocan: al procesarlos, el worker ve la original anulada y no crea la fila
 *      (`applyFrozenCommissionInTx`).
 * Si una anulada estaba sumada a un resumen, el resumen se recalcula para que la pantalla de Comisiones no la siga sumando
 * (H2c). No mueve dinero: el sobre de pago al personal lee filas. Un resumen PAGADO por el flujo viejo no se reescribe.
 * 🔴 Ronda 1: si el resumen de alguna de esas filas tiene un pago del flujo viejo EN CURSO (PENDING, APPROVED o
 * PROCESSING), se RECHAZA sin tocar nada: el pago copió el monto del resumen y lo pagaría completo aunque la comisión ya
 * no exista. Primero se cancela ese pago.
 * Si ya estaba todo anulado devuelve `anuladas: []` (idempotente).
 *
 * El agregador toma resumen → filas y esto filas → resumen: si chocan, Postgres aborta a una de las dos por bloqueo mutuo y
 * las dos repiten su operación COMPLETA (`reintentarSiHayBloqueoMutuo`, Codex plan r1-5). Quien pase `db` es dueño de su
 * transacción y de sus reintentos.
 */
export async function anularComision(
  input: { calculationId: string; venueId: string; actorId: string | null; motivo: string },
  db?: Prisma.TransactionClient,
): Promise<{ anuladas: string[] }> {
  if (!db) return reintentarSiHayBloqueoMutuo('anularComision', () => prisma.$transaction(tx => anularComision(input, tx)))
  const calc = await db.commissionCalculation.findFirst({
    where: { id: input.calculationId, venueId: input.venueId },
    select: { id: true, orderId: true, paymentId: true, configId: true, staffId: true },
  })
  if (!calc) throw new NotFoundError(`Commission calculation ${input.calculationId} not found`)
  if (calc.orderId)
    await db.$queryRaw(Prisma.sql`SELECT id FROM "Order" WHERE id = ${calc.orderId} AND "venueId" = ${input.venueId} FOR UPDATE`)

  // La comisión y sus reversos vivos, releídos y bloqueados DESPUÉS del candado de la orden.
  const vivas = await db.$queryRaw<Array<{ id: string; status: string; summaryId: string | null }>>(Prisma.sql`
    SELECT cc.id, cc.status::text AS status, cc."summaryId"
    FROM "CommissionCalculation" cc
    WHERE cc."venueId" = ${input.venueId}
      AND cc.status <> 'VOIDED'
      AND (
        cc.id = ${calc.id}
        OR (
          cc."configId" = ${calc.configId}
          AND cc."staffId" = ${calc.staffId}
          AND cc."paymentId" IN (
            SELECT p.id FROM "Payment" p
            WHERE p."venueId" = ${input.venueId}
              AND p.type = 'REFUND'
              AND ${sqlOrigenEconomico('p')} = ${calc.paymentId ?? ''}
          )
        )
      )
    ORDER BY cc.id
    FOR UPDATE OF cc`)
  const anuladas = vivas.map(f => f.id)
  if (anuladas.length === 0) return { anuladas }

  // Ronda 1: sus resúmenes, bloqueados (filas → resumen, el mismo orden del recálculo) para que un pago no se cuele a medias.
  const resumenes = [...new Set(vivas.flatMap(f => (f.summaryId ? [f.summaryId] : [])))]
  if (resumenes.length > 0) {
    await db.$queryRaw(Prisma.sql`
      SELECT id FROM "CommissionSummary"
      WHERE id IN (${Prisma.join(resumenes)}) AND "venueId" = ${input.venueId}
      ORDER BY id
      FOR UPDATE`)
    const pagoEnCurso = await db.commissionPayout.findFirst({
      where: {
        venueId: input.venueId,
        summaryId: { in: resumenes },
        status: { in: [CommissionPayoutStatus.PENDING, CommissionPayoutStatus.APPROVED, CommissionPayoutStatus.PROCESSING] },
      },
      select: { id: true },
    })
    if (pagoEnCurso)
      throw new BadRequestError(
        'No se puede anular: la comisión está en un pago de comisiones en curso. Cancela ese pago y vuelve a intentarlo.',
      )
  }

  await db.commissionCalculation.updateMany({
    where: { id: { in: anuladas }, venueId: input.venueId },
    data: { status: CommissionCalcStatus.VOIDED, voidedAt: new Date(), voidedBy: input.actorId, voidReason: input.motivo },
  })
  await writeLegacyActivityAuditTx(db, {
    staffId: input.actorId,
    venueId: input.venueId,
    action: 'COMMISSION_CALCULATION_VOIDED',
    entity: 'CommissionCalculation',
    entityId: calc.id,
    data: { motivo: input.motivo, staffId: calc.staffId, anuladas },
  })

  // H2c: lo que ya estaba sumado a un resumen sale de él.
  const sumadas = [...new Set(vivas.filter(f => f.status === CommissionCalcStatus.AGGREGATED && f.summaryId).map(f => f.summaryId!))]
  for (const summaryId of sumadas) {
    const resumen = await db.commissionSummary.findFirst({ where: { id: summaryId, venueId: input.venueId }, select: { status: true } })
    if (resumen && resumen.status !== CommissionSummaryStatus.PAID) await recalculateSummary(summaryId, input.venueId, input.actorId, db)
  }

  logger.info('Commission calculation voided', { calculationId: calc.id, venueId: input.venueId, anuladas })
  return { anuladas }
}

/** Anular desde la pantalla de Comisiones: la operación única (también una comisión ya sumada a un resumen). */
export async function voidCommissionCalculation(calculationId: string, venueId: string, voidedById: string, reason: string): Promise<void> {
  await anularComision({ calculationId, venueId, actorId: voidedById ?? null, motivo: reason })
}

/**
 * Create a manual commission calculation (for adjustments/corrections)
 */
export async function createManualCommission(
  venueId: string,
  staffId: string,
  amount: number,
  reason: string,
  createdById: string,
  orderId?: string,
  shiftId?: string,
): Promise<CommissionCalculationResult> {
  // Validate staff
  // FT-GRAVES T1-hermanos: la persona, la orden y el turno tienen que ser de ESTA sede; 400 en español (`idsDelNegocio.ts`).
  await asegurarIdsDelNegocio({ venueId }, { staffIds: [staffId], orderIds: [orderId], shiftIds: [shiftId] })
  const staffInfo = await validateStaffForCommission(staffId, venueId)
  if (!staffInfo) throw new BadRequestError('Esa persona no está activa en este negocio.')

  // Find any active config (for reference, not for rate calculation)
  const config = await findActiveCommissionConfig(venueId)

  const calculation = await prisma.commissionCalculation.create({
    data: {
      venueId,
      staffId,
      orderId,
      shiftId,
      configId: config?.id ?? '', // May be empty for pure manual adjustments

      baseAmount: Math.abs(amount), // Store absolute value
      tipAmount: 0,
      discountAmount: 0,
      taxAmount: 0,

      effectiveRate: amount >= 0 ? 1 : -1, // +1 for bonus, -1 for deduction
      grossCommission: amount,
      netCommission: amount,

      calcType: CommissionCalcType.MANUAL,

      status: CommissionCalcStatus.CALCULATED,
      calculatedAt: new Date(),
    },
  })

  logger.info('Manual commission created', {
    calculationId: calculation.id,
    venueId,
    staffId,
    amount,
    reason,
    createdById,
  })

  logAction({
    staffId: createdById,
    venueId,
    action: 'COMMISSION_MANUAL_CREATED',
    entity: 'CommissionCalculation',
    entityId: calculation.id,
    data: { targetStaffId: staffId, amount, reason },
  })

  return {
    calculationId: calculation.id,
    paymentId: '', // No payment for manual
    staffId,
    baseAmount: Math.abs(amount),
    effectiveRate: amount >= 0 ? 1 : -1,
    grossCommission: amount,
    netCommission: amount,
  }
}

// ============================================
// Query Operations
// ============================================

/**
 * Get commission calculations for a staff member
 * Returns calculations, summaries, stats, and tier progress
 */
export async function getStaffCommissions(
  staffId: string,
  venueId: string,
  filters: {
    startDate?: Date
    endDate?: Date
    status?: CommissionCalcStatus
    limit?: number
    offset?: number
  } = {},
): Promise<{
  calculations: any[]
  total: number
  summaries: any[]
  /** Cuántos periodos tiene la persona en total (`summaries` trae sólo los últimos 12). Aditivo (E6a-fix4). */
  summariesTotal: number
  stats: {
    thisMonth: number
    lastMonth: number
    total: number
  }
  tierProgress: {
    currentTier: string | null
    nextTier: string | null
    currentAmount: number
    nextThreshold: number | null
    progress: number
  } | null
}> {
  const where: Prisma.CommissionCalculationWhereInput = {
    staffId,
    venueId,
  }

  if (filters.status) {
    where.status = filters.status
  }

  if (filters.startDate || filters.endDate) {
    where.calculatedAt = {}
    if (filters.startDate) where.calculatedAt.gte = filters.startDate
    if (filters.endDate) where.calculatedAt.lte = filters.endDate
  }

  // Calculate date ranges for stats in venue timezone
  const timezone = await getVenueTimezone(venueId)
  const now = new Date()
  const venueNow = toZonedTime(now, timezone)

  // This month: start of current month in venue timezone → UTC
  const thisMonthStart = fromZonedTime(startOfMonth(venueNow), timezone)

  // Last month: start and end of previous month in venue timezone → UTC
  const lastMonthVenue = subMonths(venueNow, 1)
  const lastMonthStart = fromZonedTime(startOfMonth(lastMonthVenue), timezone)
  const lastMonthEnd = fromZonedTime(endOfMonth(lastMonthVenue), timezone)

  const [calculations, total, resumenes, thisMonthStats, lastMonthStats, totalStats] = await Promise.all([
    // Calculations
    prisma.commissionCalculation.findMany({
      where,
      include: {
        payment: {
          select: {
            id: true,
            amount: true,
            tipAmount: true,
            method: true,
          },
        },
        order: {
          select: {
            id: true,
            orderNumber: true,
          },
        },
        config: {
          select: {
            id: true,
            name: true,
          },
        },
      },
      // `id` is the TIEBREAK — without it a tie group crossing a skip/take page boundary repeats a row
      // on one page and drops another for good (Asana 1217127206664238).
      orderBy: [{ calculatedAt: 'desc' }, { id: 'desc' }],
      take: filters.limit ?? 50,
      skip: filters.offset ?? 0,
    }),
    // Total count
    prisma.commissionCalculation.count({ where }),
    // Sus últimos 12 periodos, con lo CALCULADO (la fuente del KPI), no lo que guardó el job (E6a-fix2 C6, hermano).
    resumenesCalculados(venueId, { staffId, limite: 12 }),
    // This month stats
    prisma.commissionCalculation.aggregate({
      where: {
        staffId,
        venueId,
        status: { not: CommissionCalcStatus.VOIDED },
        calculatedAt: { gte: thisMonthStart },
      },
      _sum: { netCommission: true },
    }),
    // Last month stats
    prisma.commissionCalculation.aggregate({
      where: {
        staffId,
        venueId,
        status: { not: CommissionCalcStatus.VOIDED },
        calculatedAt: { gte: lastMonthStart, lte: lastMonthEnd },
      },
      _sum: { netCommission: true },
    }),
    // Total all-time stats
    prisma.commissionCalculation.aggregate({
      where: {
        staffId,
        venueId,
        status: { not: CommissionCalcStatus.VOIDED },
      },
      _sum: { netCommission: true },
    }),
  ])

  // Calculate stats
  const stats = {
    thisMonth: decimalToNumber(thisMonthStats._sum.netCommission),
    lastMonth: decimalToNumber(lastMonthStats._sum.netCommission),
    total: decimalToNumber(totalStats._sum.netCommission),
  }

  // Get tier progress (if tiered config exists)
  let tierProgress: {
    currentTier: string | null
    nextTier: string | null
    currentAmount: number
    nextThreshold: number | null
    progress: number
  } | null = null

  // Find active tiered config for this venue
  const tieredConfig = await prisma.commissionConfig.findFirst({
    where: {
      venueId,
      active: true,
      calcType: CommissionCalcType.TIERED,
    },
    include: {
      tiers: {
        orderBy: { tierLevel: 'asc' },
      },
    },
  })

  if (tieredConfig && tieredConfig.tiers.length > 0) {
    // Get current period sales for tier calculation
    const currentPeriodAmount = stats.thisMonth // Use this month for now (could be configurable)

    // Find current and next tier
    let currentTier: string | null = null
    let nextTier: string | null = null
    let nextThreshold: number | null = null

    for (let i = 0; i < tieredConfig.tiers.length; i++) {
      const tier = tieredConfig.tiers[i]
      const minThreshold = decimalToNumber(tier.minThreshold)
      const maxThreshold = tier.maxThreshold ? decimalToNumber(tier.maxThreshold) : Infinity

      if (currentPeriodAmount >= minThreshold && currentPeriodAmount < maxThreshold) {
        currentTier = tier.tierName
        if (i + 1 < tieredConfig.tiers.length) {
          nextTier = tieredConfig.tiers[i + 1].tierName
          nextThreshold = decimalToNumber(tieredConfig.tiers[i + 1].minThreshold)
        }
        break
      }
    }

    // If no tier matched, they're below the first tier
    if (!currentTier && tieredConfig.tiers.length > 0) {
      nextTier = tieredConfig.tiers[0].tierName
      nextThreshold = decimalToNumber(tieredConfig.tiers[0].minThreshold)
    }

    tierProgress = {
      currentTier,
      nextTier,
      currentAmount: currentPeriodAmount,
      nextThreshold,
      progress: nextThreshold ? Math.min((currentPeriodAmount / nextThreshold) * 100, 100) : 100,
    }
  }

  return { calculations, total, summaries: resumenes.filas, summariesTotal: resumenes.total, stats, tierProgress }
}

/**
 * Get commission summary stats for a staff member
 */
export async function getStaffCommissionStats(
  staffId: string,
  venueId: string,
  startDate: Date,
  endDate: Date,
): Promise<{
  totalEarned: number
  totalCalculations: number
  averageCommission: number
  averageRate: number
}> {
  const aggregation = await prisma.commissionCalculation.aggregate({
    where: {
      staffId,
      venueId,
      status: { not: CommissionCalcStatus.VOIDED },
      calculatedAt: { gte: startDate, lte: endDate },
    },
    _sum: {
      netCommission: true,
    },
    _count: {
      id: true,
    },
    _avg: {
      netCommission: true,
      effectiveRate: true,
    },
  })

  return {
    totalEarned: decimalToNumber(aggregation._sum.netCommission),
    totalCalculations: aggregation._count.id,
    averageCommission: decimalToNumber(aggregation._avg.netCommission),
    averageRate: decimalToNumber(aggregation._avg.effectiveRate),
  }
}

/**
 * Get pending (non-aggregated) calculations for a venue
 */
export async function getPendingCalculations(venueId: string, staffId?: string): Promise<any[]> {
  const where: Prisma.CommissionCalculationWhereInput = {
    venueId,
    status: CommissionCalcStatus.CALCULATED,
  }

  if (staffId) {
    where.staffId = staffId
  }

  return prisma.commissionCalculation.findMany({
    where,
    include: {
      staff: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
        },
      },
    },
    orderBy: { calculatedAt: 'desc' },
  })
}

/**
 * Lo pagado en comisiones de una sede (spec §8): renglones de comisión del sobre —ventas, devoluciones y reversos por
 * anulación— de recibos marcados como pagados. Activo = plan Y organización activada Y la sede tuvo ALGUNA ventana de
 * participación (abierta o cerrada: con historia, lo pagado sigue siendo verdad aunque hoy esté desactivada). Sin eso el
 * KPI se oculta (`staffPayActive: false`, 0). Filtra por organización primero (índice `ServiceEarning(organizationId, staffId)`).
 */
export async function comisionesPagadasEnRecibos(venueId: string): Promise<{ activo: boolean; total: Prisma.Decimal }> {
  const cero = new Prisma.Decimal(0)
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { organizationId: true } })
  if (!venue) return { activo: false, total: cero }
  const activo =
    (await venueHasServicePayAccess(venueId)) &&
    (await organizacionDeLaSedeActivada(venueId)) &&
    !!(await prisma.staffPayVenueWindow.findFirst({ where: { organizationId: venue.organizationId, venueId }, select: { id: true } }))
  if (!activo) return { activo, total: cero }
  const [r] = await prisma.$queryRaw<Array<{ total: Prisma.Decimal | null }>>(Prisma.sql`
    SELECT SUM(e.amount) AS total
    FROM "ServiceEarning" e
    JOIN "StaffPayStatement" s ON s."periodId" = e."periodId" AND s."staffId" = e."staffId"
    WHERE e."organizationId" = ${venue.organizationId}
      AND e."venueId" = ${venueId}
      AND e."sourceType" = 'COMMISSION'
      AND s."paidAt" IS NOT NULL`)
  return { activo, total: r?.total ?? cero }
}

/**
 * Get venue-wide commission statistics
 */
export async function getVenueCommissionStats(venueId: string): Promise<{
  totalPaid: number
  staffPayActive: boolean
  totalCalculated: number
  totalPending: number
  totalApproved: number
  staffWithCommissions: number
  averageCommission: number
  topEarners: Array<{
    staffId: string
    staffName: string
    totalEarned: number
    calculationCount: number
  }>
}> {
  // Get summary stats by status
  const summaryStats = await prisma.commissionSummary.groupBy({
    by: ['status'],
    where: { venueId },
    _sum: { netAmount: true },
  })

  // «Pagado» = lo pagado en recibos de Pago al personal (spec §8); un resumen ya no se paga.
  const pagado = await comisionesPagadasEnRecibos(venueId)
  const totalPending = decimalToNumber(summaryStats.find(s => s.status === 'PENDING_APPROVAL')?._sum.netAmount)
  const totalApproved = decimalToNumber(summaryStats.find(s => s.status === 'APPROVED')?._sum.netAmount)

  // Count unique staff with commissions
  const staffCount = await prisma.commissionCalculation.groupBy({
    by: ['staffId'],
    where: {
      venueId,
      status: { not: CommissionCalcStatus.VOIDED },
    },
  })

  // Get average commission
  const avgStats = await prisma.commissionCalculation.aggregate({
    where: {
      venueId,
      status: { not: CommissionCalcStatus.VOIDED },
    },
    _avg: { netCommission: true },
    _sum: { netCommission: true },
  })

  // Get top earners
  const topEarnersRaw = await prisma.commissionCalculation.groupBy({
    by: ['staffId'],
    where: {
      venueId,
      status: { not: CommissionCalcStatus.VOIDED },
    },
    _sum: { netCommission: true },
    _count: { id: true },
    orderBy: { _sum: { netCommission: 'desc' } },
    take: 5,
  })

  // Get staff names for top earners
  const staffIds = topEarnersRaw.map(e => e.staffId)
  const staffMembers = await prisma.staff.findMany({
    where: { id: { in: staffIds } },
    select: { id: true, firstName: true, lastName: true },
  })

  const staffMap = new Map(staffMembers.map(s => [s.id, s]))

  const topEarners = topEarnersRaw.map(e => {
    const staff = staffMap.get(e.staffId)
    return {
      staffId: e.staffId,
      staffName: staff ? `${staff.firstName} ${staff.lastName}` : 'Unknown',
      totalEarned: decimalToNumber(e._sum.netCommission),
      calculationCount: e._count.id,
    }
  })

  return {
    totalPaid: decimalToNumber(pagado.total),
    staffPayActive: pagado.activo,
    totalCalculated: decimalToNumber(avgStats._sum.netCommission),
    totalPending,
    totalApproved,
    staffWithCommissions: staffCount.length,
    averageCommission: decimalToNumber(avgStats._avg.netCommission),
    topEarners,
  }
}

/** Una comisión de un cobro, como la enseña el panel. */
interface ComisionDelCobro {
  id: string
  staffId: string
  staffName: string
  netCommission: number
  effectiveRate: number
  baseAmount: number
  status: string
  calculatedAt: Date
  configName: string
}

/** La comisión completa de un cobro: los campos de siempre, sumados, y cada comisión por separado en `breakdown`. */
type ResumenDeComisionDelCobro = ComisionDelCobro & { breakdown: ComisionDelCobro[] }

/**
 * Comisión de varios cobros en una sola consulta, por id de cobro.
 *
 * Un cobro puede generar VARIAS comisiones (un esquema por categoría, o una liga de pago con varias personas): se suman
 * (hz:b315a89d:D2: antes la última fila pisaba a las demás).
 */
export async function getCommissionsByPaymentIds(
  paymentIds: string[],
  venueId: string,
): Promise<Record<string, ResumenDeComisionDelCobro>> {
  if (paymentIds.length === 0) return {}

  const calculations = await prisma.commissionCalculation.findMany({
    where: { paymentId: { in: paymentIds }, venueId, status: { not: CommissionCalcStatus.VOIDED } },
    include: {
      staff: { select: { id: true, firstName: true, lastName: true } },
      config: { select: { name: true } },
    },
    orderBy: [{ calculatedAt: 'asc' }, { id: 'asc' }],
  })

  const porCobro = new Map<string, typeof calculations>()
  for (const calc of calculations) {
    if (calc.paymentId) porCobro.set(calc.paymentId, [...(porCobro.get(calc.paymentId) ?? []), calc])
  }

  const result: Record<string, ResumenDeComisionDelCobro> = {}
  for (const [paymentId, filas] of porCobro) {
    const breakdown = filas.map(calc => ({
      id: calc.id,
      staffId: calc.staffId,
      staffName: `${calc.staff.firstName} ${calc.staff.lastName}`,
      netCommission: decimalToNumber(calc.netCommission),
      effectiveRate: decimalToNumber(calc.effectiveRate),
      baseAmount: decimalToNumber(calc.baseAmount),
      status: calc.status as string,
      calculatedAt: calc.calculatedAt,
      configName: calc.config.name,
    }))
    if (breakdown.length === 1) {
      result[paymentId] = { ...breakdown[0], breakdown }
      continue
    }
    const neto = filas.reduce((total, calc) => total.plus(calc.netCommission), new Prisma.Decimal(0))
    const base = filas.reduce((total, calc) => total.plus(calc.baseAmount), new Prisma.Decimal(0))
    result[paymentId] = {
      ...breakdown[0],
      staffName: [...new Set(breakdown.map(c => c.staffName))].join(', '),
      configName: [...new Set(breakdown.map(c => c.configName))].join(', '),
      netCommission: neto.toNumber(),
      baseAmount: base.toNumber(),
      effectiveRate: base.isZero() ? breakdown[0].effectiveRate : neto.div(base).toDecimalPlaces(4).toNumber(),
      status: (breakdown.find(c => c.status === CommissionCalcStatus.CALCULATED) ?? breakdown[0]).status,
      breakdown,
    }
  }
  return result
}

/** Comisión de UN cobro, para su pantalla de detalle; null si no generó. */
export async function getCommissionByPaymentId(paymentId: string, venueId: string): Promise<ResumenDeComisionDelCobro | null> {
  return (await getCommissionsByPaymentIds([paymentId], venueId))[paymentId] ?? null
}

// ============================================
// Split Commission (Payment Links — multi-staff attribution)
// ============================================

/**
 * Create the commission rows of a single payment shared by several people: every
 * active scheme pays its part, exactly as in a single-staff payment
 * (`importesPorRegla`, hz:db4e970e:D9), and splits it equally across the list.
 *
 * Used exclusively by payment links with multiple attributed staff. Bypasses
 * the recipient-enum cascade in `getRecipientStaffId` (the link itself names
 * the recipients) and bypasses the paymentId-level idempotency guard (which
 * was designed for the 1-recipient-per-payment TPV model). Idempotency is
 * enforced row-by-row with `(paymentId, configId, staffId)` lookups.
 *
 * Each row is computed independently:
 *   1. Validate the staff is still active in the venue.
 *   2. Apply any staff-level override (custom rate / exclusion).
 *   3. Use the rate of the tier the staff member is in (their own sales in
 *      the period, not the size of this payment), then `config.roleRates`,
 *      then the config defaultRate — same cascade as a single-staff payment.
 *   4. Min/max bounds are per TRANSACTION, not per person: they are checked
 *      against what the scheme pays in the whole payment, and the adjustment
 *      is shared in proportion to each one's part (hz:523de63d:D1).
 *   5. Round to cents.
 *
 * Failures for individual staff (excluded, inactive, override-excluded) are
 * logged and skipped — they do not abort the other rows. This matches the
 * spirit of `createCommissionForPayment`, which returns null silently on
 * non-fatal skips.
 *
 * @returns Array of created calculations (one per scheme and eligible staff).
 */
export async function createSplitCommissionForPayment(
  paymentId: string,
  staffIds: string[],
  options: CommissionOptions = {},
): Promise<CommissionCalculationResult[]> {
  // 🔴 MONEY: una persona repetida en la liga es UNA persona — ni divide entre N de más ni recibe dos filas.
  const personas = [...new Set(staffIds)]
  logger.info('Creating SPLIT commission for payment', { paymentId, staffCount: personas.length })

  if (personas.length === 0) return []
  if (personas.length === 1) {
    // Caller should have routed through createCommissionForPayment; guard
    // anyway so this function is safe to call with any list length.
    return createCommissionForPayment(paymentId, options)
  }
  if (!options.db) return prisma.$transaction(tx => createSplitCommissionForPayment(paymentId, personas, { ...options, db: tx }))
  const db = options.db

  const payment = await db.payment.findUnique({
    where: { id: paymentId },
    include: {
      order: { select: ORDEN_PARA_REPARTO_SELECT },
      shift: { select: { id: true } },
    },
  })

  if (!payment) throw new NotFoundError(`Payment ${paymentId} not found`)
  if (payment.type === PaymentType.TEST) {
    logger.info('Skipping split commission: TEST payment', { paymentId })
    return []
  }
  if (payment.status !== 'COMPLETED') {
    logger.info('Skipping split commission: Payment not COMPLETED', { paymentId, status: payment.status })
    return []
  }

  const configs = await findActiveCommissionConfigs(payment.venueId, payment.createdAt, db)
  if (configs.length === 0) {
    logger.info('No active commission config for venue (split)', { paymentId, venueId: payment.venueId })
    return []
  }

  // Bajo el candado de la orden, como `createCommissionForPayment`: los otros cobros se leen ya confirmados (Codex plan r2).
  // Congelando (A5) ya lo tomó `freezePaymentCommissionInTx`.
  if (payment.orderId)
    await db.$queryRaw(Prisma.sql`SELECT id FROM "Order" WHERE id = ${payment.orderId} AND "venueId" = ${payment.venueId} FOR UPDATE`)
  const reglas = await importesPorRegla(payment, configs, db)
  if (reglas.length === 0) {
    logger.info('Skipping split commission: nothing to commission in this payment', { paymentId })
    return []
  }

  const splitCount = personas.length
  // 🔴 MONEY (Codex plan r1-4): base, propina, descuento e IVA se reparten en CENTAVOS, con el centavo que sobra asignado en
  // un orden estable (por id de persona): las filas suman exacto lo cobrado. Antes cada una guardaba total/N y la base de
  // datos redondeaba cada fila por su cuenta.
  const orden = [...personas].sort()
  const enPartes = (total: number) => {
    const t = new Prisma.Decimal(total).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
    return redondearRepartido(
      orden.map(() => t.div(splitCount)),
      t,
    )
  }
  // Las personas, en el mismo orden que `createCommissionForPayment`: el nivel sale de lo vendido, y dos cobros a la vez de la
  // misma persona no pueden leer los dos el avance de antes. Sin niveles el avance no decide nada y no se espera a nadie. Una vez
  // por cobro, no por regla: la espera tiene tope por persona.
  if (reglas.some(({ config }) => pagaPorNivel(config)))
    await db.$queryRaw(
      Prisma.sql`SELECT id FROM "StaffVenue" WHERE "venueId" = ${payment.venueId} AND "staffId" IN (${Prisma.join(orden)}) ORDER BY "staffId" FOR UPDATE`,
    )

  // Congelada como efecto (A5) la fila lleva la fecha del cobro, como la de la terminal; el nivel es el del periodo de esa fecha.
  const calculatedAt = options.sink ? payment.createdAt : new Date()
  const results: CommissionCalculationResult[] = []
  for (const { config, importes } of reglas) {
    const bases = enPartes(importes.baseAmount)
    const propinas = enPartes(importes.tipAmount)
    const descuentos = enPartes(importes.discountAmount)
    const impuestos = enPartes(importes.taxAmount)

    // 1) Quién cobra y con qué tasa: las reglas de cada persona que deciden SI cobra.
    const elegibles: Array<{ i: number; staffId: string; nivel: Awaited<ReturnType<typeof nivelDeLaPersona>>; effectiveRate: number }> = []
    for (const [i, staffId] of orden.entries()) {
      // D-ELEGIDOS (fase 3): en un esquema de «sólo personas elegidas», quien no está en la lista no recibe su parte (como una
      // excepción que excluye: la parte de los demás no cambia).
      if (!aplicaALaPersona(config, staffId)) {
        logger.info('Staff not chosen by the scheme, skipping split row', { paymentId, staffId })
        continue
      }
      // Idempotency per (payment, config, staff), like a single-staff payment:
      // lets webhooks retry without creating duplicates.
      const existing = await db.commissionCalculation.findFirst({
        where: { paymentId, configId: config.id, staffId, status: { not: CommissionCalcStatus.VOIDED } },
        select: { id: true },
      })
      if (existing) {
        logger.info('Split commission row already exists, skipping', { paymentId, configId: config.id, staffId })
        continue
      }

      const staffInfo = await validateStaffForCommission(staffId, payment.venueId, db)
      if (!staffInfo) {
        logger.info('Staff not eligible for split commission, skipping', { paymentId, configId: config.id, staffId })
        continue
      }

      const override = await findActiveOverride(config.id, staffId, payment.createdAt, db)
      if (override?.excludeFromCommissions) {
        logger.info('Staff excluded via override, skipping split row', { paymentId, staffId })
        continue
      }

      const nivel = await nivelDeLaPersona(config, staffId, payment.venueId, calculatedAt, db)
      elegibles.push({ i, staffId, nivel, effectiveRate: calculateFinalRate(config, override, staffInfo.role, nivel?.rate ?? null) })
    }

    // 2) 🔴 MONEY (Codex plan r1-4): la comisión de cada una sobre SU parte, con los centavos repartidos sobre el total exacto:
    // $10 entre tres son 3.34 + 3.33 + 3.33, nunca $9.99. Un FIXED se divide entre las N personas de la liga, como siempre.
    const exactas = elegibles.map(e =>
      config.calcType === CommissionCalcType.FIXED
        ? new Prisma.Decimal(config.defaultRate).div(splitCount)
        : bases[e.i].mul(e.effectiveRate),
    )
    const brutas = redondearRepartido(exactas)

    // 3) 🔴 MONEY (hz:523de63d:D1): el mínimo y el máximo son «por transacción», uno por cobro y no uno por persona. Se miden contra
    // la suma, y lo que suben o bajan se reparte en proporción a la tasa de cada una (la base es la misma para todas; repartido en
    // centavos, el que sobra crecería con el mínimo). Quien no cobra se lleva su parte del tope, como la de un monto fijo: no pasa
    // a las demás.
    const suParte = new Prisma.Decimal(elegibles.length).div(splitCount)
    const suma = exactas.reduce((s, x) => s.plus(x), new Prisma.Decimal(0))
    const conTopes = new Prisma.Decimal(
      applyCommissionBounds(suma.toNumber(), {
        minAmount: config.minAmount && suParte.mul(config.minAmount),
        maxAmount: config.maxAmount && suParte.mul(config.maxAmount),
      }),
    )
    const pesos = elegibles.map(e => (config.calcType === CommissionCalcType.FIXED || suma.isZero() ? 1 : e.effectiveRate))
    const totalDePesos = Prisma.Decimal.sum(0, ...pesos)
    const netas = conTopes.equals(suma)
      ? brutas
      : redondearRepartido(
          pesos.map(p => conTopes.mul(p).div(totalDePesos)),
          conTopes.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP),
        )

    // 4) La asistencia, de cada quien.
    for (const [k, e] of elegibles.entries()) {
      const grossCommission = brutas[k].toNumber()
      let netCommission = netas[k].toNumber()

      // Cada persona del split se juzga con SU asistencia — el retardo de una no toca a la otra.
      const attendancePenaltyRate = await resolveAttendancePenaltyRate(
        { config, staffId: e.staffId, venueId: payment.venueId, at: payment.createdAt },
        db,
      )
      netCommission = applyAttendancePenalty(netCommission, attendancePenaltyRate)

      const data: Prisma.CommissionCalculationUncheckedCreateInput = {
        venueId: payment.venueId,
        staffId: e.staffId,
        attendancePenaltyRate,
        paymentId: payment.id,
        orderId: payment.orderId,
        shiftId: payment.shift?.id,
        configId: config.id,
        baseAmount: bases[e.i],
        tipAmount: propinas[e.i],
        discountAmount: descuentos[e.i],
        taxAmount: impuestos[e.i],
        effectiveRate: e.effectiveRate,
        grossCommission,
        netCommission,
        calcType: config.calcType,
        tier: e.nivel?.tierLevel,
        tierName: e.nivel?.tierName,
        status: CommissionCalcStatus.CALCULATED,
        calculatedAt,
      }
      const calc = options.sink ? await options.sink(data) : await db.commissionCalculation.create({ data })

      logger.info('Split commission row created', { calculationId: calc.id, paymentId, staffId: e.staffId, netCommission, splitCount })

      results.push({
        calculationId: calc.id,
        paymentId,
        staffId: e.staffId,
        baseAmount: bases[e.i].toNumber(),
        effectiveRate: e.effectiveRate,
        grossCommission,
        netCommission,
        tierLevel: e.nivel?.tierLevel,
        tierName: e.nivel?.tierName,
      })
    }
  }

  return results
}

/** Freeze the existing calculation rules at financial commit, before any asynchronous delivery. */
export async function freezePaymentCommissionInTx(
  tx: Prisma.TransactionClient,
  paymentId: string,
  persist?: (plan: import('../../tpv/paymentEffects.service').PaymentEffectInput) => Promise<void>,
  /** Liga de pago (A5): las personas atribuidas. Una sola = el esquema decide a quién; varias = se reparte entre ellas. */
  repartirEntre?: string[],
) {
  const payment = await tx.payment.findUniqueOrThrow({ where: { id: paymentId }, select: { id: true, venueId: true, orderId: true } })
  await tx.$queryRaw(Prisma.sql`SELECT id FROM "Order" WHERE id = ${payment.orderId} AND "venueId" = ${payment.venueId} FOR UPDATE`)
  if (await tx.paymentEffect.findFirst({ where: { venueId: payment.venueId, paymentId, kind: 'COMMISSION' }, select: { id: true } }))
    return []
  const plans: import('../../tpv/paymentEffects.service').PaymentEffectInput[] = []
  const sink: CommissionSink = async data => {
    const dedupeKey = `commission:${paymentId}:${data.configId}:${data.staffId}:v1`
    const plan: import('../../tpv/paymentEffects.service').PaymentEffectInput = {
      venueId: payment.venueId,
      paymentId,
      orderId: payment.orderId,
      kind: 'COMMISSION',
      dedupeKey,
      payload: JSON.parse(JSON.stringify(data)) as Prisma.InputJsonValue,
    }
    if (persist) await persist(plan)
    else plans.push(plan)
    return { id: dedupeKey }
  }
  if (repartirEntre) await createSplitCommissionForPayment(paymentId, repartirEntre, { db: tx, sink })
  else await createCommissionForPayment(paymentId, { db: tx, sink })
  return plans
}

/**
 * Effect and calculation are committed together by the caller holding the Order/effect locks.
 *
 * Devuelve `false` cuando el efecto todavía NO se puede aplicar —el reverso de una devolución cuya comisión original aún no
 * tiene fila— y el worker debe volver a intentarlo más tarde sin gastar intentos. `true` = atendido (creado o descartado).
 */
export async function applyFrozenCommissionInTx(tx: Prisma.TransactionClient, effect: PaymentEffect): Promise<boolean> {
  const data = effect.payload as unknown as Prisma.CommissionCalculationUncheckedCreateInput
  if (data.venueId !== effect.venueId || data.paymentId !== effect.paymentId || !data.configId || !data.staffId) {
    throw new Error('INVALID_COMMISSION_SNAPSHOT')
  }
  const original = await originalDelReverso(tx, effect, data.configId, data.staffId, data.orderId ?? null)
  // Fase 3 (A2, Codex r1-3): una fila existente en CUALQUIER estado —también VOIDED— ya está materializada. Antes se buscaba
  // excluyendo VOIDED y un efecto pendiente revivía una comisión que alguien anuló.
  const existing = await tx.commissionCalculation.findFirst({
    where: { venueId: effect.venueId, paymentId: effect.paymentId, configId: data.configId, staffId: data.staffId },
    select: { id: true },
  })
  if (existing) return true
  // Fase 3 (A2, Codex r2-1): un REVERSO todavía en cola no revive cuando su comisión original ya se anuló. El worker tiene
  // el candado de la orden y la anulación (`anularComision`, A4) también lo toma: una anulación no puede entrar entre esta
  // lectura y el `create`.
  if (original === 'ANULADA') return true
  // 🔴 MONEY (Ronda 1 de A3): un reverso cuya original no tiene fila —su efecto sigue en cola o quedó en DEAD_LETTER— espera.
  // Materializarlo le descontaría a la persona, en su recibo, una comisión que nunca cobró.
  if (original === 'SIN_FILA') return false
  await tx.commissionCalculation.create({ data })
  return true
}

/**
 * Si el efecto es el reverso de una devolución, en qué estado está la comisión original de la misma persona y esquema:
 * `SIN_FILA` (todavía no se materializa), `ANULADA` (todas sus filas anuladas) o `VIVA`. `NO_ES_REVERSO` para todo lo demás.
 */
async function originalDelReverso(
  tx: Prisma.TransactionClient,
  effect: PaymentEffect,
  configId: string,
  staffId: string,
  snapshotOrderId: string | null,
): Promise<'NO_ES_REVERSO' | 'SIN_FILA' | 'ANULADA' | 'VIVA'> {
  if (!effect.orderId) throw new Error('INVALID_COMMISSION_SNAPSHOT')
  const devolucion = await tx.payment.findFirst({
    where: { id: effect.paymentId, venueId: effect.venueId, orderId: effect.orderId },
  })
  if (!devolucion) throw new Error('INVALID_COMMISSION_SNAPSHOT')
  if (devolucion.type !== PaymentType.REFUND) {
    if (snapshotOrderId !== effect.orderId) throw new Error('INVALID_COMMISSION_SNAPSHOT')
    return 'NO_ES_REVERSO'
  }
  const original = await cobroOriginalDelReverso(tx, devolucion)
  if (snapshotOrderId !== original.orderId) throw new Error('INVALID_COMMISSION_SNAPSHOT')
  const originales = await tx.commissionCalculation.findMany({
    where: { venueId: effect.venueId, paymentId: original.id, configId, staffId, orderId: original.orderId },
    select: { status: true },
    take: 10,
  })
  if (originales.length === 0) return 'SIN_FILA'
  return originales.every(o => o.status === CommissionCalcStatus.VOIDED) ? 'ANULADA' : 'VIVA'
}

/** Sólo una liga real de crédito permite que la comisión y la devolución pertenezcan a órdenes distintas. */
async function cobroOriginalDelReverso(
  tx: Prisma.TransactionClient,
  refund: { type: PaymentType | null; processorData: unknown; venueId: string; orderId: string },
) {
  const rootPaymentId = origenEconomicoDeDevolucion(refund.processorData)
  const originalPaymentId = (refund.processorData as { originalPaymentId?: string } | null)?.originalPaymentId
  if (refund.type !== PaymentType.REFUND || !rootPaymentId || !originalPaymentId) throw new Error('REFUND_COMMISSION_SOURCE_MISMATCH')
  const cadena = rootPaymentId !== originalPaymentId
  if (cadena) {
    const link = await tx.exchangeCreditLink.findFirst({
      where: { venueId: refund.venueId, creditPaymentId: originalPaymentId, originPaymentId: rootPaymentId },
      select: { id: true },
    })
    const credit = await tx.payment.findFirst({
      where: { id: originalPaymentId, venueId: refund.venueId, orderId: refund.orderId, AND: [WHERE_PAYMENT_IS_EXCHANGE_CREDIT] },
      select: { id: true },
    })
    if (!link || !credit) throw new Error('REFUND_COMMISSION_SOURCE_MISMATCH')
  }
  const original = await tx.payment.findFirst({
    where: { id: rootPaymentId, venueId: refund.venueId, ...(cadena ? {} : { orderId: refund.orderId }) },
  })
  if (!original) throw new Error('REFUND_COMMISSION_SOURCE_MISMATCH')
  return original
}
