/**
 * Commission Utils
 *
 * Helper functions shared across commission services.
 * Follows TransactionCost pattern for financial calculations.
 *
 * Key patterns:
 * - effectiveFrom/effectiveTo date range queries for active configs
 * - Rate cascade: Override > Tier > Role Rate > Default Rate
 * - All rates stored as decimals (0.03 = 3%)
 */

import prisma from '../../../utils/prismaClient'
import { ORDEN_DE_ESQUEMAS } from './duenoDeCategorias'
import logger from '../../../config/logger'
import { Decimal } from '@prisma/client/runtime/library'
import { Prisma, CommissionRecipient, StaffRole, CommissionCalcType, TierType, TierPeriod, ThresholdType } from '@prisma/client'
import { startOfDay, endOfDay, startOfWeek, endOfWeek, startOfMonth, endOfMonth } from 'date-fns'
import { toZonedTime, fromZonedTime } from 'date-fns-tz'
import { DEFAULT_TIMEZONE } from '../../../utils/datetime'
import { utcTs } from '../../../utils/sqlDates'
import { isDeadlockError } from '../../../utils/serializableRetry'
import {
  baseSinIvaPorTasa,
  commissionableAmount,
  descuentoDeOrdenDeLaVenta,
  partesDeOrdenDelReparto,
  precioTraeIva,
  resolveCommissionBase,
  selectCommissionableLines,
  OrderLineForCommission,
} from './commission-base'
import { computeStoredOrderTotal } from '../../shared/orderBalance'
import { splitPaymentIvaByOrderRates } from '../../fiscal/ivaMath'
import { grossByRateFromOrder, ordenParaIvaSelect, tasaDelRenglon, type OrdenParaIva } from '../../fiscal/ivaDeOrden'
import { sqlOrigenEconomico } from '../../exchanges/exchangeMarks'
import { type CobroDeLaOrden, type OtroCobro, repartir } from './repartoPorCobro'
import { validarTasa } from './tasasDelEsquema'
import { importePorPesoCents, importePorPesoViejoCents } from '../../shared/importePorPeso'

// ============================================
// Type Definitions
// ============================================

export interface RoleRates {
  [role: string]: number // e.g., { "WAITER": 0.03, "CASHIER": 0.02 }
}

export interface CommissionConfigWithRelations {
  id: string
  venueId: string | null
  name: string
  priority: number
  recipient: CommissionRecipient
  calcType: CommissionCalcType
  defaultRate: Decimal
  minAmount: Decimal | null
  maxAmount: Decimal | null
  includeTips: boolean
  includeDiscount: boolean
  includeTax: boolean
  roleRates: RoleRates | null
  filterByCategories: boolean
  categoryIds: string[]
  /** D-ELEGIDOS: «sólo personas elegidas» (`personasElegidas.ts`). Opcionales para los datos de prueba anteriores. */
  filterByStaff?: boolean
  staffIds?: string[]
  useGoalAsTier: boolean
  goalBonusRate: Decimal | null
  attendanceLinked: boolean
  attendanceLatePenaltyRate: Decimal | null
  effectiveFrom: Date
  effectiveTo: Date | null
  tiers?: CommissionTierData[]
}

export interface CommissionTierData {
  id: string
  tierLevel: number
  tierName: string
  tierType: TierType
  minThreshold: Decimal
  maxThreshold: Decimal | null
  rate: Decimal
  tierPeriod: TierPeriod
  minThresholdType: ThresholdType
  maxThresholdType: ThresholdType
}

export interface CommissionOverrideData {
  id: string
  staffId: string
  customRate: Decimal | null
  excludeFromCommissions: boolean
  effectiveFrom: Date
  effectiveTo: Date | null
}

// ============================================
// Rate Validation
// ============================================

/**
 * Validate that a rate is within valid bounds (0-1 inclusive)
 * Commission rates should be between 0% and 100%
 *
 * Final-fijo-niveles (fase 3): 400 en español (`BadRequestError`), no un `Error` suelto que salía como 500 sin explicar
 * nada. `que` nombra la tasa en el mensaje («La tasa de un nivel…»). Ver `tasasDelEsquema.ts`.
 *
 * @param rate - Rate to validate (as decimal, e.g., 0.03 for 3%)
 * @throws BadRequestError if rate is invalid
 */
export function validateRate(rate: number, que?: string): void {
  validarTasa(rate, que)
}

/**
 * Parse Decimal to number safely
 */
export function decimalToNumber(value: Decimal | null | undefined): number {
  if (value === null || value === undefined) return 0
  return parseFloat(value.toString())
}

// ============================================
// Active Configuration Lookups
// ============================================

/**
 * Find active commission config for a venue at a given date
 *
 * Rules:
 * - Must be active (not deleted)
 * - effectiveFrom <= date <= effectiveTo (or effectiveTo is null)
 * - If multiple configs match, return the one with highest priority
 *
 * @param venueId - Venue ID
 * @param effectiveDate - Date to check (defaults to now)
 * @returns Active CommissionConfig or null if none found
 */
export async function findActiveCommissionConfig(
  venueId: string,
  effectiveDate: Date = new Date(),
  db: Prisma.TransactionClient = prisma,
): Promise<CommissionConfigWithRelations | null> {
  // 1. Check venue-level configs first
  const config = await db.commissionConfig.findFirst({
    where: {
      venueId,
      active: true,
      deletedAt: null,
      effectiveFrom: { lte: effectiveDate },
      OR: [
        { effectiveTo: null }, // No end date (ongoing)
        { effectiveTo: { gte: effectiveDate } },
      ],
    },
    include: {
      tiers: {
        where: { active: true },
        orderBy: { tierLevel: 'asc' },
      },
    },
    orderBy: ORDEN_DE_ESQUEMAS, // Highest priority first; en un empate, el más nuevo (S-SOLAPE)
  })

  if (config) {
    const roleRates = config.roleRates as RoleRates | null
    return {
      ...config,
      roleRates,
      tiers: config.tiers as CommissionTierData[],
    }
  }

  // 2. Fallback: check org-level configs
  const venue = await db.venue.findUnique({
    where: { id: venueId },
    select: { organizationId: true },
  })

  if (venue?.organizationId) {
    const orgConfig = await db.commissionConfig.findFirst({
      where: {
        orgId: venue.organizationId,
        venueId: null, // Org-level configs have no venueId
        active: true,
        deletedAt: null,
        effectiveFrom: { lte: effectiveDate },
        OR: [{ effectiveTo: null }, { effectiveTo: { gte: effectiveDate } }],
      },
      include: {
        tiers: {
          where: { active: true },
          orderBy: { tierLevel: 'asc' },
        },
      },
      orderBy: {
        priority: 'desc',
      },
    })

    if (orgConfig) {
      const roleRates = orgConfig.roleRates as RoleRates | null
      return {
        ...orgConfig,
        roleRates,
        tiers: orgConfig.tiers as CommissionTierData[],
      }
    }
  }

  logger.debug('No active commission config found (venue or org)', { venueId, effectiveDate })
  return null
}

/**
 * Find active commission override for a specific staff member
 *
 * @param configId - Commission config ID
 * @param staffId - Staff member ID
 * @param effectiveDate - Date to check (defaults to now)
 * @returns Active CommissionOverride or null
 */
export async function findActiveOverride(
  configId: string,
  staffId: string,
  effectiveDate: Date = new Date(),
  db: Prisma.TransactionClient = prisma,
): Promise<CommissionOverrideData | null> {
  const override = await db.commissionOverride.findFirst({
    where: {
      configId,
      staffId,
      active: true,
      effectiveFrom: { lte: effectiveDate },
      OR: [{ effectiveTo: null }, { effectiveTo: { gte: effectiveDate } }],
    },
    orderBy: {
      effectiveFrom: 'desc', // Most recent first
    },
  })

  if (!override) {
    return null
  }

  return override as CommissionOverrideData
}

// ============================================
// Staff Recipient Resolution
// ============================================

/**
 * Get the staff ID who should receive the commission based on recipient type
 *
 * Fallback chain for each type:
 * - CREATOR: createdById → processedById (for kiosk mode)
 * - SERVER: servedById → createdById → processedById (for kiosk mode)
 * - PROCESSOR: processedById
 *
 * The final fallback to processedById handles KIOSK MODE where:
 * - Orders have no createdById (created by kiosk itself)
 * - Orders have no servedById (no server in self-service)
 * - But payments DO have processedById (staff who processed the card payment)
 *
 * @param payment - Payment record with order relation
 * @param order - Order record (may be null for direct payments)
 * @param recipientType - Who receives commission (CREATOR, SERVER, PROCESSOR)
 * @returns Staff ID or null if not determinable
 */
export function getRecipientStaffId(
  payment: { processedById: string | null },
  order: { createdById: string | null; servedById: string | null } | null,
  recipientType: CommissionRecipient,
): string | null {
  switch (recipientType) {
    case CommissionRecipient.CREATOR:
      // Order creator (who entered the order)
      // Falls back to payment processor for kiosk mode
      return order?.createdById ?? payment.processedById ?? null

    case CommissionRecipient.SERVER:
      // Order server (who served the customer)
      // Falls back to creator, then to payment processor for kiosk mode
      return order?.servedById ?? order?.createdById ?? payment.processedById ?? null

    case CommissionRecipient.PROCESSOR:
      // Payment processor (who completed the payment)
      return payment.processedById ?? null

    default:
      logger.warn('Unknown commission recipient type', { recipientType })
      return null
  }
}

// ============================================
// Rate Calculation
// ============================================

/**
 * Determine the final commission rate to apply
 *
 * Rate cascade (highest priority first):
 * 1. Staff override (if exists and has customRate)
 * 2. Tier rate (based on current period performance)
 * 3. Role-based rate (from config.roleRates)
 * 4. Default rate (from config.defaultRate)
 *
 * @param config - Commission config
 * @param override - Staff override (may be null)
 * @param staffRole - Staff member's role
 * @param tierRate - Applicable tier rate (may be null)
 * @returns Final rate to apply (as decimal, e.g., 0.03 for 3%)
 */
export function calculateFinalRate(
  config: CommissionConfigWithRelations,
  override: CommissionOverrideData | null,
  staffRole: StaffRole | null,
  tierRate: number | null,
): number {
  // 1. Check override first (highest priority)
  if (override?.customRate) {
    const rate = decimalToNumber(override.customRate)
    logger.debug('Using override rate', { rate, overrideId: override.id })
    return rate
  }

  // 2. Tasa de NIVEL — escalonado por tramos (TIERED) y META COMO NIVEL (`useGoalAsTier`).
  // 🔴 DINERO: la meta como nivel es un mecanismo INDEPENDIENTE del `calcType`. Se resuelve en
  // su propia rama de `createCalcForConfig` (`if (config.useGoalAsTier && config.goalBonusRate)
  // … else if (calcType === TIERED)`) y llega aquí ya calculada. Al exigir TIERED, el bonus por
  // meta superada se calculaba correctamente y se TIRABA: el vendedor que alcanzó su meta cobraba
  // la tasa BASE. Medido contra PostgreSQL: meta 100, acumulado 110, bonus 0.2 resuelto — y se
  // pagaba 0.1. No cambia nada para TIERED ni para quien no usa meta (ahí `tierRate` es null).
  const usaMetaComoNivel = Boolean(config.useGoalAsTier && config.goalBonusRate)
  if (tierRate !== null && (config.calcType === CommissionCalcType.TIERED || usaMetaComoNivel)) {
    logger.debug('Using tier rate', { rate: tierRate, viaMeta: usaMetaComoNivel })
    return tierRate
  }

  // 3. Check role-based rate
  if (config.roleRates && staffRole && config.roleRates[staffRole]) {
    const rate = config.roleRates[staffRole]
    logger.debug('Using role-based rate', { role: staffRole, rate })
    return rate
  }

  // 4. Fall back to default rate
  const defaultRate = decimalToNumber(config.defaultRate)
  logger.debug('Using default rate', { rate: defaultRate })
  return defaultRate
}

/**
 * Apply min/max bounds to a commission amount
 *
 * @param amount - Calculated commission amount
 * @param config - Commission config with min/max bounds
 * @returns Bounded commission amount
 */
export function applyCommissionBounds(amount: number, config: { minAmount: Decimal | null; maxAmount: Decimal | null }): number {
  let bounded = amount

  const minAmount = decimalToNumber(config.minAmount)
  const maxAmount = decimalToNumber(config.maxAmount)

  if (minAmount > 0 && bounded < minAmount) {
    bounded = minAmount
    logger.debug('Commission clamped to minimum', { original: amount, min: minAmount })
  }

  if (maxAmount > 0 && bounded > maxAmount) {
    bounded = maxAmount
    logger.debug('Commission clamped to maximum', { original: amount, max: maxAmount })
  }

  return bounded
}

// ============================================
// Base Amount Calculation
// ============================================

/**
 * Base comisionable de UN cobro cuando el esquema no filtra por categoría.
 *
 * 🔴 `discountAmount` y `taxAmount` son la PARTE DE ESTE COBRO (`repartir`, fase 3 A1), nunca los de toda la orden: con la
 * cuenta en dos cobros, cada uno recibía el descuento completo y «precio de lista» comisionaba $550 sobre una venta de $500.
 * El tope del descuento por subtotal (B2/B2c) se aplica ANTES de repartir, en `cobroDeLaOrden`.
 *
 *   LO_COBRADO      → `payment.amount` (lo que el cliente pagó de verdad)
 *   PRECIO_DE_LISTA → `payment.amount` + su parte del descuento
 *   «Sin IVA» (default)     → eso − el IVA del cobro;  «Con IVA» → eso
 *
 * El cobro SIEMPRE trae el IVA (incluido en el precio o cobrado aparte), por eso «con IVA» nunca lo suma otra vez. El IVA del
 * cobro (`taxAmount`) es el de su póliza contable (`ivaDelCobro`): en «Lo cobrado», con un solo cobro, sin categorías y antes
 * de la propina, «sin IVA» es exactamente la venta neta de la póliza (D5 enmendada por el founder el 5-oct: sin IVA de
 * fábrica, como Phorest y Mindbody). «Precio de lista» con orden no pasa por aquí: va por `listaDeLaOrden` (A1e).
 *
 * 🔴 La PROPINA no es parte de la base de la venta: se suma DESPUÉS y sólo si el esquema trae `includeTips`.
 */
export function calculateBaseAmount(
  payment: {
    amount: Decimal
    tipAmount?: Decimal | null
    /** El IVA de ESTE cobro según su póliza contable (`ivaDelCobro`). */
    taxAmount?: Decimal | null
    /** La parte de ESTE cobro del descuento efectivo de la orden. */
    discountAmount?: Decimal | null
  },
  config: {
    includeTips: boolean
    includeDiscount: boolean
    includeTax: boolean
  },
): { baseAmount: number; tipAmount: number; discountAmount: number; taxAmount: number } {
  const paidAmount = decimalToNumber(payment.amount)
  const tipAmount = decimalToNumber(payment.tipAmount)
  const taxAmount = decimalToNumber(payment.taxAmount)
  const discountAmount = decimalToNumber(payment.discountAmount)

  let baseAmount = commissionableAmount([{ gross: paidAmount + discountAmount, lineDiscount: discountAmount, tax: taxAmount }], {
    base: resolveCommissionBase(config),
    includeTax: config.includeTax,
    ivaIncluidoEnPrecio: true,
  })

  // Tips are NOT included by default (tips are already direct bonus for employees)
  if (config.includeTips) {
    baseAmount += tipAmount
  }

  return { baseAmount, tipAmount, discountAmount, taxAmount }
}

// ============================================
// Un cobro dentro de su orden (fase 3, A1)
// ============================================

/**
 * Lo que el reparto por cobro lee de la orden: el `select` de `payment.order` en los dos creadores de comisión.
 *
 * Final-fix I1 (revisión final de la fase 3): la orden se lee EXACTAMENTE como la lee la póliza contable (`ordenParaIvaSelect`
 * de `ivaDeOrden.ts`: total, renglones con su importe real, cortesía, promoción y sello, descuentos B2 con su reparto y cargos
 * por servicio gravables o no), para que «sin IVA» sea la venta neta de la póliza. A los renglones se les suman sus kilos y
 * extras, que lee «precio de lista». Los renglones, descuentos y cargos traen el tope de la póliza (1000 + 1): una orden más
 * grande no se comisiona con datos parciales (`grossByRateFromOrder` la rechaza y el cobro queda en revisión, sin tocar el dinero).
 */
export const ORDEN_PARA_REPARTO_SELECT = {
  ...ordenParaIvaSelect,
  id: true,
  createdById: true,
  servedById: true,
  subtotal: true,
  taxAmount: true,
  serviceChargeAmount: true,
  contratoDePrecio: true,
  status: true,
  reservationId: true,
  items: {
    ...ordenParaIvaSelect.items,
    select: {
      ...ordenParaIvaSelect.items.select,
      taxAmount: true,
      weightQuantity: true,
      modifiers: { select: { price: true, quantity: true } },
    },
  },
} as const satisfies Prisma.OrderSelect

export type OrdenParaReparto = Prisma.OrderGetPayload<{ select: typeof ORDEN_PARA_REPARTO_SELECT }>

const CERO = new Prisma.Decimal(0)
const dec = (v: Prisma.Decimal | number | string | null | undefined) => new Prisma.Decimal(v == null ? 0 : String(v))

/**
 * ESTE cobro dentro de su orden: lo que la orden cobra sin propina (`computeStoredOrderTotal`, la regla del saldo) y el valor de la
 * orden que se reparte entre cobros:
 *
 * - `descuento`: el EFECTIVO de mercancía, min(cabecera, subtotal). Es el tope de B2/B2c que vivía en `calculateBaseAmount`
 *   (`origin/develop` `commission-utils.ts:419`): la cabecera es la Σ de las filas, sin tope, y puede pasar al subtotal.
 *
 * Sin orden (cobro suelto) el cobro es todo: no hay nada que repartir. Los OTROS cobros los lee `otrosCobros`, por esquema.
 */
export function cobroDeLaOrden(payment: { amount: Decimal; orderId: string | null; order: OrdenParaReparto | null }): CobroDeLaOrden {
  const cobro = new Prisma.Decimal(payment.amount)
  const o = payment.order
  if (!payment.orderId || !o) return { totalOrden: cobro, cobro, descuento: CERO }
  const subtotal = Prisma.Decimal.max(CERO, new Prisma.Decimal(o.subtotal ?? 0))
  return {
    totalOrden: computeStoredOrderTotal({
      subtotal: o.subtotal,
      discountAmount: o.discountAmount,
      serviceChargeAmount: o.serviceChargeAmount,
      contratoDePrecio: o.contratoDePrecio,
      taxAmount: o.taxAmount,
      status: o.status,
      tipAmount: 0,
    }),
    cobro,
    descuento: Prisma.Decimal.min(Prisma.Decimal.max(CERO, new Prisma.Decimal(o.discountAmount ?? 0)), subtotal),
  }
}

/**
 * El IVA de ESTE cobro con la regla de la póliza contable (A1e, D5 enmendada; final-fix I1): la MISMA expresión que
 * `buildSaleLines` —lo cobrado repartido por `grossByRateFromOrder` de la orden (B2 dirigidos, cortesías, cargos gravables o no,
 * importe real del renglón y su sello) y separado a cada tasa; sin orden ni renglones, al 16 %—. Es lo que «sin IVA» le resta a
 * «Lo cobrado».
 */
export function ivaDelCobro(payment: { amount: Decimal; order: OrdenParaIva | null }): Prisma.Decimal {
  const centavos = new Prisma.Decimal(payment.amount).mul(100).toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP).toNumber()
  return new Prisma.Decimal(splitPaymentIvaByOrderRates(centavos, grossByRateFromOrder(payment.order)).taxCents).div(100)
}

/** Un renglón como está guardado: lo que hace falta para saber cuánto cobró. */
type RenglonGuardado = {
  quantity: number
  unitPrice: Decimal | number
  weightQuantity?: Decimal | number | null
  total?: Decimal | number | null
  discountAmount?: Decimal | number | null
  taxAmount?: Decimal | number | null
  isCortesia?: boolean | null
  orderPromotionId?: string | null
  modifiers?: Array<{ price: Decimal | number; quantity: number }>
}

const centavos = (pesos: number) => Math.round(pesos * 100)

/** El renglón es de una cuenta que nació de una reserva (`Order.reservationId`). */
type DeReserva = { deReserva: boolean }

/**
 * Los extras con precio de UN renglón. Cada extra guarda su precio por pieza, salvo en el renglón que abre la llegada de una reserva
 * (`createOrderFromReservation`): ahí ya viene multiplicado por todos los lugares y el `total` trae sólo el servicio. Es el único escritor que
 * deja los extras fuera del `total`. Dos lugares de $100 con un extra de $15 cada uno cobran $230 y comisionaban $260 (hz:b315a89d:D4).
 */
function extrasDelRenglon(it: RenglonGuardado, { deReserva }: DeReserva): { importe: number; fueraDelTotal: boolean } {
  const guardados = (it.modifiers ?? []).reduce((s, m) => s + Number(m.price) * m.quantity, 0)
  const fueraDelTotal = deReserva && it.total != null && centavos(Number(it.total)) === centavos(Number(it.unitPrice) * it.quantity)
  return { importe: fueraDelTotal ? guardados : guardados * it.quantity, fueraDelTotal }
}

/**
 * El importe de UN renglón según su PRECIO (A1e, Codex r4-1): por peso, precio/kg × kilos redondeado al centavo
 * —la expresión de `order.tpv.service.ts:1738` y `order.mobile.service.ts:666`; ninguno la exporta—; por pieza, precio ×
 * cantidad; y los extras, por unidad × cantidad. Las ventas por peso guardan `quantity = 1` y los kilos en `weightQuantity`:
 * multiplicar por `quantity` cobraba un kilo entero ($116 por 0.5 kg).
 */
function importePorPrecio(it: RenglonGuardado, o: DeReserva): number {
  const extras = extrasDelRenglon(it, o).importe
  const base =
    it.weightQuantity != null
      ? basePorPesoCents({ ...it, weightQuantity: it.weightQuantity }, extras) / 100
      : Number(it.unitPrice) * it.quantity
  return base + extras
}

/**
 * ¿`bruto` es el importe que guardó el `total` del renglón? (Codex r5) Vale cualquiera de las formas reales, al centavo: bruto
 * (Mostrador), neto de su descuento (cortesía de Mesas en $0, pieza de combo) o, en el renglón de una reserva, sin sus extras.
 */
function cuadraConSuTotal(it: RenglonGuardado, bruto: number, o: DeReserva): boolean {
  // na741eab: una cortesía no entra al reparto de las filas de cuenta (se re-derivan sin lo regalado) y su base sale de lo que
  // cobró (`loadOrderCommissionLines`), no del precio × cantidad: cuadra en cualquiera de sus formas (la de Mesas con un combo es total
  // 0 y un regalo NETO de su promoción, que ninguna de las de abajo reconoce).
  if (it.isCortesia) return true
  if (it.total == null) return false
  const extras = extrasDelRenglon(it, o)
  const esperado = centavos(bruto) - (extras.fueraDelTotal ? centavos(extras.importe) : 0)
  return [0, centavos(Number(it.discountAmount ?? 0))].some(menos => Math.abs(esperado - menos - centavos(Number(it.total))) <= 1)
}

/**
 * Lo que el POS le cobró a UN renglón antes de descuentos. Lo usan la lista de la orden y los renglones de categorías.
 *
 * 🔴 hz:b315a89d:D4: si el precio del renglón ya no explica su `total`, manda el `total`, que es lo que cobra la cuenta. Pasa cuando el
 * dueño cambia el precio de un producto y la terminal vuelve a guardar ese renglón en una cuenta abierta: `quantity` y `total` se
 * actualizan y `unitPrice` se queda (2 × $100 más una de $120 son $320; por precio comisionaba $300).
 * - Una pieza de combo guarda su `total` ya sin su parte del descuento (`discountAmount`): se le suma, porque quien llama la resta.
 * - Un renglón con IVA aparte (sólo los que trae otro sistema; Avoqado guarda 0) sigue por precio: su `total` puede traer ese IVA.
 */
function importeDelRenglon(it: RenglonGuardado, o: DeReserva): number {
  const porPrecio = importePorPrecio(it, o)
  if (it.total == null || Number(it.taxAmount ?? 0) > 0 || cuadraConSuTotal(it, porPrecio, o)) return porPrecio
  return Number(it.total) + (it.orderPromotionId ? Number(it.discountAmount ?? 0) : 0)
}

/**
 * El renglón por peso como lo cobró SU escritor (Parte 2, 1-nov): la cuenta vieja del SERVIDOR (ventas hasta el 1-nov, la TPV) y
 * la de las apps (el SERVIDOR móvil desde el 1-nov) casi siempre coinciden; cuando difieren por un centavo manda la que PRUEBA lo
 * guardado —`total − extras` (escritor normal) o `total + descuento − extras` (cortesía con total 0, promoción con total neto)—
 * y, si nada lo prueba, la vieja. Así una venta vieja da EXACTO lo de antes y una nueva, lo cobrado.
 */
function basePorPesoCents(
  it: {
    unitPrice: Decimal | number
    weightQuantity: Decimal | number
    total?: Decimal | number | null
    discountAmount?: Decimal | number | null
  },
  extrasPesos: number,
): number {
  const precio = Number(it.unitPrice)
  const kg = Number(it.weightQuantity)
  const vieja = importePorPesoViejoCents(precio, kg)
  const apps = importePorPesoCents(precio, kg)
  if (vieja === apps || it.total == null) return vieja
  const total = centavos(Number(it.total))
  const extras = centavos(extrasPesos)
  for (const guardado of [total - extras, total + centavos(Number(it.discountAmount ?? 0)) - extras]) {
    if (guardado === apps) return apps
    if (guardado === vieja) return vieja
  }
  return vieja
}

/**
 * «Precio de lista» de la ORDEN en el esquema general (A1e, Codex r3-2 y r3-3): sus RENGLONES —lo que el POS cobró por cada uno
 * antes de descuentos (`importeDelRenglon`: kilos en la venta por peso, extras incluidos)— MÁS el cargo por servicio; sin
 * renglones, la cabecera (subtotal + cargo). Es la MISMA mercancía con y sin IVA: la cabecera no siempre refleja los renglones
 * (la cortesía del POS móvil deja el subtotal sin el descuento). Con el IVA cobrado aparte los renglones ya vienen sin IVA:
 * «sin IVA» es la lista y «con IVA» le suma el registrado (como A1c en categorías). Cada cobro se lleva su parte con
 * `baseDelCobro`.
 *
 * «Sin IVA» le quita el IVA con la regla de la póliza (final-fix I1): `grossByRateFromOrder` sobre la MISMA orden ANTES de
 * descuentos —cada renglón con su importe de lista (`importeDelRenglon`) y la tasa de su sello o de su producto, los cargos
 * gravables con la mezcla y los no gravables al 0 %—. Antes pesaba `precio × cantidad` con la tasa del producto: con kilos,
 * extras, un sello o un cargo no gravable separaba un IVA que no existe.
 */
export function listaDeLaOrden(order: OrdenParaReparto, config: { includeTax: boolean }): number {
  const renglones = order.items ?? []
  const deReserva = !!order.reservationId
  const importe = (it: RenglonGuardado) => importeDelRenglon(it, { deReserva })
  const lista = (renglones.length ? renglones.reduce((s, it) => s.plus(importe(it)), CERO) : dec(order.subtotal)).plus(
    dec(order.serviceChargeAmount),
  )
  const pesos = (n: Prisma.Decimal) => n.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).toNumber()
  if (!precioTraeIva(order)) return pesos(config.includeTax ? lista.plus(dec(order.taxAmount)) : lista)
  if (config.includeTax) return pesos(lista)
  const listaEnCentavos = lista.mul(100).toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP).toNumber()
  const antesDeDescuentos: OrdenParaIva = {
    // Sin renglones, la venta de importe libre de la cabecera va al 16 %, como en la póliza.
    total: pesos(lista),
    discountAmount: 0,
    items: renglones.map(it => ({
      ...it,
      total: importe(it),
      discountAmount: 0,
      isCortesia: false,
      orderPromotionId: null,
    })),
    serviceCharges: order.serviceCharges,
  }
  return splitPaymentIvaByOrderRates(listaEnCentavos, grossByRateFromOrder(antesDeDescuentos)).netCents / 100
}

/** Otro cobro de la orden, ya sin lo que sus devoluciones volvieron a deber (`reabierto`). */
export type OtroDeLaOrden = OtroCobro & { id: string; reabierto: Prisma.Decimal }

/**
 * Los OTROS cobros confirmados de la orden que se ven AHORA, con lo que ya recibió cada uno de ESTE esquema: sus filas no
 * anuladas más sus comisiones todavía en cola (el worker marca DONE en la misma transacción en que crea la fila: una foto
 * nunca ve las dos). `null` = ese cobro no tiene registro de este esquema y `repartir` cuenta su parte proporcional.
 *
 * 🔴 Se llama con el candado de la orden TOMADO (el mismo de los dos creadores y del worker): así el segundo en confirmarse
 * ve al primero, sea cual sea la fecha de cada uno (Codex plan r2, el riesgo de A1b: ordenar por `createdAt` dejaba que dos
 * cobros confirmados al revés de sus fechas se llevaran cada uno 0.02 de un descuento de 0.03). Sin `take`: truncar
 * cambiaría dinero, y son los cobros de UNA orden.
 *
 * 🔴 hz:b315a89d:D3: lo que una devolución volvió a deber (`Payment.reopenedAmount`, D19: un abono devuelto con la cuenta abierta) ya no
 * está cobrado. Se resta del monto del cobro (`reabierto` dice cuánto) y, con las filas del reverso de ESA devolución, de su base y de su
 * descuento. Antes el abono devuelto seguía contando entero: $100 con $50 devueltos y $100 cobrados comisionaban $50. Una devolución que no
 * reabre (un artículo, una venta ya cubierta) no resta nada aquí.
 */
export async function otrosCobros(
  db: Prisma.TransactionClient,
  payment: { id: string; venueId: string; orderId: string | null },
  configId: string,
): Promise<OtroDeLaOrden[]> {
  if (!payment.orderId) return []
  const filas = await db.$queryRaw<
    Array<{
      id: string
      monto: Prisma.Decimal
      reabierto: Prisma.Decimal
      registrado: boolean
      base: Prisma.Decimal
      descuento: Prisma.Decimal
    }>
  >(Prisma.sql`
    WITH reabre AS (
      SELECT p.id, ${sqlOrigenEconomico('p')} AS cobro, p."reopenedAmount" AS monto FROM "Payment" p
      WHERE p."venueId" = ${payment.venueId} AND p."orderId" = ${payment.orderId}
        AND p.status = 'COMPLETED' AND p.type = 'REFUND' AND p."reopenedAmount" > 0
    ),
    otros_de_la_orden AS (
      SELECT p.id, p.amount AS monto, COALESCE((SELECT SUM(r.monto) FROM reabre r WHERE r.cobro = p.id), 0) AS reabierto
      FROM "Payment" p
      WHERE p."venueId" = ${payment.venueId} AND p."orderId" = ${payment.orderId} AND p.id <> ${payment.id}
        AND p.status = 'COMPLETED' AND (p.type IS NULL OR p.type NOT IN ('REFUND', 'TEST'))
    ),
    -- Cada cobro con sus propias filas y las del reverso de lo que volvió a deber (que son negativas).
    sus_filas AS (
      SELECT id AS cobro, id AS fila FROM otros_de_la_orden
      UNION ALL
      SELECT cobro, id FROM reabre
    ),
    registrado AS (
      SELECT f.cobro AS id, f.cobro = f.fila AS original, cc."baseAmount" - cc."tipAmount" AS base, cc."discountAmount" AS descuento
      FROM sus_filas f JOIN "CommissionCalculation" cc ON cc."paymentId" = f.fila
      WHERE cc."venueId" = ${payment.venueId} AND cc."configId" = ${configId} AND cc."voidedAt" IS NULL
      UNION ALL
      -- Al centavo, como lo guardaría el worker (Decimal(10,2)): un snapshot viejo trae binario (32.40000000000001). A6 F2.
      SELECT f.cobro, f.cobro = f.fila,
             ROUND((e.payload->>'baseAmount')::numeric, 2) - COALESCE(ROUND((e.payload->>'tipAmount')::numeric, 2), 0),
             COALESCE(ROUND((e.payload->>'discountAmount')::numeric, 2), 0)
      FROM sus_filas f JOIN "PaymentEffect" e ON e."paymentId" = f.fila
      WHERE e."venueId" = ${payment.venueId} AND e.kind = 'COMMISSION' AND e.status IN ('PENDING', 'PROCESSING', 'DEAD_LETTER')
        AND e.payload->>'configId' = ${configId}
    )
    SELECT o.id, o.monto - o.reabierto AS monto, o.reabierto, COUNT(*) FILTER (WHERE r.original) > 0 AS registrado,
           GREATEST(COALESCE(SUM(r.base), 0), 0) AS base, GREATEST(COALESCE(SUM(r.descuento), 0), 0) AS descuento
    FROM otros_de_la_orden o LEFT JOIN registrado r ON r.id = o.id
    GROUP BY o.id, o.monto, o.reabierto
  `)
  return filas.map(f => ({
    id: f.id,
    monto: dec(f.monto),
    reabierto: dec(f.reabierto),
    base: f.registrado ? dec(f.base) : null,
    descuento: f.registrado ? dec(f.descuento) : null,
  }))
}

/**
 * La base de UNA orden (de unas categorías o del sobrante) que le toca a ESTE cobro: su parte —con lo que ya recibieron los
 * otros cobros de ese esquema, `otros`—, sin pasar de lo que el esquema todavía no comisionó de esa orden — el tope de
 * siempre: cobros calculados con la regla anterior ya consumieron la base completa (Mindform, $34.20 sobre una venta de
 * $380; 268c5fc6).
 */
export function baseDelCobro(c: CobroDeLaOrden, baseDeLaOrden: number, yaComisionado: number, otros: OtroCobro[]): number {
  // En decimal, no en binario: 0.1 + 0.2 no puede decidir un centavo (Codex plan r1-3).
  const base = new Prisma.Decimal(baseDeLaOrden)
  const queda = base.minus(new Prisma.Decimal(yaComisionado)).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
  return Prisma.Decimal.max(CERO, Prisma.Decimal.min(repartir(c, base, otros, 'base'), queda)).toNumber()
}

// ============================================
// Period Helpers
// ============================================

/**
 * Get the start and end dates for a tier period in venue timezone
 *
 * Converts the reference date to venue timezone, computes period boundaries
 * in venue-local time, then converts back to UTC for Prisma queries.
 *
 * @param period - TierPeriod enum
 * @param referenceDate - Reference date (defaults to now)
 * @param timezone - Venue timezone (defaults to DEFAULT_TIMEZONE)
 * @returns { start: Date, end: Date } in UTC
 */
export function getPeriodDateRange(
  period: TierPeriod,
  referenceDate: Date = new Date(),
  timezone: string = DEFAULT_TIMEZONE,
): { start: Date; end: Date } {
  // Convert reference date to venue-local time
  const venueDate = toZonedTime(referenceDate, timezone)

  let venueStart: Date
  let venueEnd: Date

  switch (period) {
    case TierPeriod.DAILY:
      venueStart = startOfDay(venueDate)
      venueEnd = endOfDay(venueDate)
      break

    case TierPeriod.WEEKLY:
      // Start from Monday (weekStartsOn: 1)
      venueStart = startOfWeek(venueDate, { weekStartsOn: 1 })
      venueEnd = endOfWeek(venueDate, { weekStartsOn: 1 })
      break

    case TierPeriod.BIWEEKLY: {
      // Two weeks from start of year, week 1 starts Jan 1
      const yearStart = new Date(venueDate.getFullYear(), 0, 1)
      const weekNumber = Math.floor((venueDate.getTime() - yearStart.getTime()) / (7 * 24 * 60 * 60 * 1000))
      const biweekNumber = Math.floor(weekNumber / 2)
      const biweekStart = new Date(yearStart.getTime() + biweekNumber * 2 * 7 * 24 * 60 * 60 * 1000)
      venueStart = startOfDay(biweekStart)
      const biweekEnd = new Date(biweekStart.getTime() + 13 * 24 * 60 * 60 * 1000)
      venueEnd = endOfDay(biweekEnd)
      break
    }

    case TierPeriod.MONTHLY:
      venueStart = startOfMonth(venueDate)
      venueEnd = endOfMonth(venueDate)
      break

    case TierPeriod.QUARTERLY: {
      const quarter = Math.floor(venueDate.getMonth() / 3)
      const quarterStart = new Date(venueDate.getFullYear(), quarter * 3, 1)
      const quarterEnd = new Date(venueDate.getFullYear(), (quarter + 1) * 3, 0)
      venueStart = startOfDay(quarterStart)
      venueEnd = endOfDay(quarterEnd)
      break
    }

    case TierPeriod.YEARLY: {
      const yearStartDate = new Date(venueDate.getFullYear(), 0, 1)
      const yearEndDate = new Date(venueDate.getFullYear(), 11, 31)
      venueStart = startOfDay(yearStartDate)
      venueEnd = endOfDay(yearEndDate)
      break
    }

    default:
      // Default to monthly
      venueStart = startOfMonth(venueDate)
      venueEnd = endOfMonth(venueDate)
  }

  // Convert venue-local boundaries back to UTC for Prisma queries
  return {
    start: fromZonedTime(venueStart, timezone),
    end: fromZonedTime(venueEnd, timezone),
  }
}

/**
 * Get venue timezone from database
 *
 * @param venueId - Venue ID
 * @returns IANA timezone string (defaults to DEFAULT_TIMEZONE if not found)
 */
export async function getVenueTimezone(venueId: string, db: Prisma.TransactionClient = prisma): Promise<string> {
  const venue = await db.venue.findUnique({
    where: { id: venueId },
    select: { timezone: true },
  })
  return venue?.timezone || DEFAULT_TIMEZONE
}

// ============================================
// Staff Validation
// ============================================

/**
 * Check if a staff member is active and can receive commissions
 *
 * @param staffId - Staff member ID
 * @param venueId - Venue ID
 * @returns Staff data if active, null otherwise
 */
export async function validateStaffForCommission(
  staffId: string,
  venueId: string,
  db: Prisma.TransactionClient = prisma,
): Promise<{ staffId: string; role: StaffRole } | null> {
  const staffVenue = await db.staffVenue.findFirst({
    where: {
      staffId,
      venueId,
      active: true,
    },
    include: {
      staff: {
        select: {
          id: true,
          active: true,
        },
      },
    },
  })

  if (!staffVenue || !staffVenue.staff.active) {
    logger.debug('Staff not eligible for commission', {
      staffId,
      venueId,
      reason: !staffVenue ? 'No active StaffVenue' : 'Staff not active',
    })
    return null
  }

  return {
    staffId: staffVenue.staffId,
    role: staffVenue.role,
  }
}

// ============================================
// Idempotency Check
// ============================================

/**
 * Check if a commission calculation already exists for a payment
 *
 * @param paymentId - Payment ID
 * @returns true if commission already exists
 */
export async function commissionExistsForPayment(paymentId: string): Promise<boolean> {
  const existing = await prisma.commissionCalculation.findFirst({
    where: {
      paymentId,
      status: { not: 'VOIDED' },
    },
  })

  return existing !== null
}

/**
 * Check if a commission calculation already exists for an order
 *
 * @param orderId - Order ID
 * @returns true if commission already exists
 */
export async function commissionExistsForOrder(orderId: string): Promise<boolean> {
  const existing = await prisma.commissionCalculation.findFirst({
    where: {
      orderId,
      status: { not: 'VOIDED' },
    },
  })

  return existing !== null
}

// ============================================
// Category-Filtered Amount Calculation
// ============================================

/**
 * Find ALL active commission configs for a venue at a given date.
 * Venue-level configs take precedence: if any exist, org-level configs are
 * ignored (mirrors findActiveCommissionConfig's venue-over-org fallback).
 * Returned highest-priority first.
 */
export async function findActiveCommissionConfigs(
  venueId: string,
  effectiveDate: Date = new Date(),
  db: Prisma.TransactionClient = prisma,
): Promise<CommissionConfigWithRelations[]> {
  const includeTiers = { tiers: { where: { active: true }, orderBy: { tierLevel: 'asc' as const } } }
  const dateFilter = {
    active: true,
    deletedAt: null,
    effectiveFrom: { lte: effectiveDate },
    OR: [{ effectiveTo: null }, { effectiveTo: { gte: effectiveDate } }],
  }

  const venueConfigs = await db.commissionConfig.findMany({
    where: { venueId, ...dateFilter },
    include: includeTiers,
    orderBy: ORDEN_DE_ESQUEMAS, // S-SOLAPE: el mismo orden decide el dueño de cada categoría y el general que paga
  })
  if (venueConfigs.length > 0) {
    return venueConfigs.map(c => ({ ...c, roleRates: c.roleRates as RoleRates | null, tiers: c.tiers as CommissionTierData[] }))
  }

  const venue = await db.venue.findUnique({ where: { id: venueId }, select: { organizationId: true } })
  if (!venue?.organizationId) return []

  const orgConfigs = await db.commissionConfig.findMany({
    where: { orgId: venue.organizationId, venueId: null, ...dateFilter },
    include: includeTiers,
    orderBy: ORDEN_DE_ESQUEMAS, // S-SOLAPE: el mismo orden decide el dueño de cada categoría y el general que paga
  })
  return orgConfigs.map(c => ({ ...c, roleRates: c.roleRates as RoleRates | null, tiers: c.tiers as CommissionTierData[] }))
}

/** Un renglón de la orden con su id y sus piezas. */
export type RenglonDeComision = OrderLineForCommission & { id: string; piezas: number }
/** La orden ya leída, con su descuento de ORDEN separado del de renglón. */
export type OrdenDeComision = {
  lines: RenglonDeComision[]
  orderLevelDiscount: number
  partesDeOrden: number[] | null
  ivaIncluidoEnPrecio: boolean
}
/** Las dos opciones de un esquema que cambian cuánto vale un renglón. */
export type OpcionesDeBase = { includeTax: boolean; includeDiscount: boolean }
/** Qué renglones de la orden cobra un esquema. */
export type SeleccionDeRenglones = (linea: { categoryId: string | null }) => boolean

/** Los de unas categorías. Un importe libre nunca se cuela aquí: no tiene categoría, su lugar es el sobrante. */
export const deCategorias =
  (categoryIds: string[]): SeleccionDeRenglones =>
  linea =>
    linea.categoryId !== null && categoryIds.includes(linea.categoryId)
/** El sobrante: los que ninguna categoría reclamada cubre, y los de importe libre. */
export const sobranteDe =
  (reclamadas: string[]): SeleccionDeRenglones =>
  linea =>
    linea.categoryId === null || !reclamadas.includes(linea.categoryId)

/** Cuántas filas de descuento de una orden lee la base por categoría (ver `descuentoDeOrdenDeLaVenta`). */
const TOPE_DE_FILAS = 500

/**
 * Lee la orden COMPLETA una sola vez y la normaliza a las líneas que consume la
 * base única, con el descuento de ORDEN ya separado del de renglón.
 *
 * 🔴 Se leen TODAS las líneas, no sólo las del esquema, por dos razones:
 *
 * 1. **El prorrateo necesita el denominador completo.** El descuento de orden se
 *    reparte entre todas las líneas; si sólo miráramos las de una categoría, ese
 *    esquema absorbería el descuento entero.
 * 2. **Filtrar en SQL por `product.categoryId` perdía los importes libres.** Un
 *    renglón de "Otro importe" no tiene `productId`, así que la relación no
 *    existe y no caía ni en el `in` (base por categoría) ni en el `notIn`
 *    (sobrante): esa venta no generaba comisión para NADIE en cuanto existía una
 *    configuración por categoría. La selección ahora se hace en memoria, donde
 *    "sin categoría" es un caso explícito y no un accidente del filtro.
 */
export async function loadOrderCommissionLines(orderId: string, db: Prisma.TransactionClient = prisma): Promise<OrdenDeComision> {
  const [filas, orderItems, order] = await Promise.all([
    // Encargo 04edc5: las filas de descuento de UNA orden (unas cuantas). Una de más que el tope para saber si se cortó.
    // Va PRIMERO: el `take` de esta consulta no debe caer en la ventana del guardia de `orderItem.findMany` (que no lo lleva).
    db.orderDiscount.findMany({
      where: { orderId },
      select: { amount: true, reparto: true },
      orderBy: { id: 'asc' },
      take: TOPE_DE_FILAS + 1,
    }),
    db.orderItem.findMany({
      where: { orderId },
      // A1e: en orden de `id`, para que el residuo de centavos de `baseSinIvaPorTasa` no dependa del orden de la consulta.
      orderBy: { id: 'asc' },
      select: {
        // D1: el reparto guardado nombra cada renglón por su id.
        id: true,
        quantity: true,
        unitPrice: true,
        weightQuantity: true,
        // Parte 2: el renglón por peso se lee con la cuenta que prueba lo guardado (`basePorPesoCents`).
        total: true,
        taxAmount: true,
        discountAmount: true,
        isCortesia: true,
        // D4: una pieza de combo guarda su `total` neto (`importeDelRenglon`).
        orderPromotionId: true,
        // Final-fix I1: la tasa del renglón es la de la póliza (sello > tratamiento del producto > 16 %).
        ivaTratamiento: true,
        modifiers: { select: { price: true, quantity: true } },
        product: { select: { categoryId: true, taxRate: true, ivaTratamiento: true } },
      },
    }),
    db.order.findUnique({
      where: { id: orderId },
      select: { discountAmount: true, contratoDePrecio: true, taxAmount: true, reservationId: true },
    }),
  ])
  const deReserva = !!order?.reservationId

  const lines: RenglonDeComision[] = orderItems.map(item => {
    // A1e: el renglón como lo cobró el POS: kilos en la venta por peso y extras con precio (Codex r4-1).
    const gross = importeDelRenglon(item, { deReserva })
    return {
      id: item.id,
      piezas: item.quantity,
      gross,
      // 🔴 hz:nube0000:na741eab (founder «C» 16-nov y «a» 17-nov: lo cobrado, cortesía en $0): una cortesía comisiona lo que COBRÓ.
      // Sus escritores guardan su regalo como `total` del renglón, que en un combo ya venía NETO de su promoción: precio × cantidad
      // menos ese `discountAmount` dejaba comisionar $100 de un 2×1 regalado. Lo cobrado es `total − discountAmount` (Mostrador:
      // total bruto y regalo = total ⇒ 0; Mesas: total 0 ⇒ 0; la TPV que luego le sube la cantidad: $200 − $100 ⇒ $100, Codex r1 #5).
      lineDiscount: item.isCortesia
        ? gross - Math.max(0, decimalToNumber(item.total) - decimalToNumber(item.discountAmount))
        : decimalToNumber(item.discountAmount),
      tax: decimalToNumber(item.taxAmount),
      categoryId: item.product?.categoryId ?? null,
      taxRate: tasaDelRenglon(item),
    }
  })

  // Codex r5: las filas reparten sobre los `total` guardados. Si el importe de algún renglón no cuadra con el suyo (sin `total`, o con
  // IVA aparte), la regla de siempre. Un precio cambiado a media cuenta ya cuadra: su importe es su `total` (D4).
  const legibles = filas.length <= TOPE_DE_FILAS && orderItems.every((it, i) => cuadraConSuTotal(it, lines[i].gross, { deReserva }))
  const filasLegibles = legibles ? filas : null
  const cabecera = decimalToNumber(order?.discountAmount)

  return {
    lines,
    // Encargo 04edc5: con filas que explican la cabecera, las que no son espejo; si no (o cortadas), la regla de siempre.
    orderLevelDiscount: descuentoDeOrdenDeLaVenta(
      cabecera,
      // La regla de siempre resta de la cabecera los descuentos GUARDADOS (los que ella suma), no lo regalado según la comisión.
      orderItems.map(item => decimalToNumber(item.discountAmount)),
      filasLegibles,
    ),
    // 🔴 hz:ab1ad31d:D1: con esas mismas filas, cada renglón toma su parte de donde la guardó la venta; null = la regla de siempre.
    partesDeOrden: partesDeOrdenDelReparto({
      lines: orderItems.map((item, i) => ({ id: item.id, gross: lines[i].gross, lineDiscount: lines[i].lineDiscount })),
      filas: filasLegibles,
      orderDiscountTotal: cabecera,
    }),
    // A1e: IVA_INCLUIDO, o DESCONOCIDO sin IVA registrado ⇒ los renglones traen el IVA y «sin IVA» lo separa por tasa; aparte
    // (o DESCONOCIDO con IVA registrado, la regla P12) los renglones ya vienen sin IVA.
    ivaIncluidoEnPrecio: precioTraeIva(order ?? {}),
  }
}

/**
 * La base de los renglones que cobra un esquema, sobre la orden YA leída, y la de cada uno por separado: la única aritmética de la base por
 * categoría, la del sobrante y lo que cada cobro guarda (`comisionPorRenglon.ts`). Las de cada renglón están al centavo por su lado: su suma
 * puede diferir del total.
 */
export function baseDeRenglones(
  orden: OrdenDeComision,
  suyos: SeleccionDeRenglones,
  config: OpcionesDeBase,
): { total: number; porRenglon: Array<{ id: string; base: number }> } {
  const { lines, orderLevelDiscount, partesDeOrden, ivaIncluidoEnPrecio } = orden
  const selected = selectCommissionableLines({ orderLines: lines, orderLevelDiscount, partesDeOrden, include: suyos })
  const base = resolveCommissionBase(config)
  // A1e: «sin IVA» con los renglones trayendo el IVA ⇒ la regla de tasas de la póliza; lo demás, la aritmética de A1c.
  const de = (cuales: typeof selected) =>
    ivaIncluidoEnPrecio && !config.includeTax
      ? baseSinIvaPorTasa(cuales, base)
      : commissionableAmount(cuales, { base, includeTax: config.includeTax, ivaIncluidoEnPrecio })
  return { total: de(selected), porRenglon: lines.filter(suyos).map((l, i) => ({ id: l.id, base: de([selected[i]]) })) }
}

/**
 * Base comisionable de las líneas de UNAS categorías (config con
 * `filterByCategories=true`).
 *
 * Sólo entran las líneas cuyo producto pertenece a `categoryIds` — un importe
 * libre nunca se cuela aquí: no tiene categoría, así que su lugar es el
 * sobrante. La aritmética vive en `commission-base.ts`.
 *
 * @param orderId - Order ID to get items from
 * @param categoryIds - Allowed category IDs
 * @param config - Tax/discount inclusion settings
 * @returns Filtered base amount, or 0 if no matching items
 */
export async function calculateCategoryFilteredAmount(
  orderId: string,
  categoryIds: string[],
  config: { includeTax: boolean; includeDiscount: boolean },
  db: Prisma.TransactionClient = prisma,
): Promise<number> {
  return baseDeRenglones(await loadOrderCommissionLines(orderId, db), deCategorias(categoryIds), config).total
}

/**
 * Base comisionable del SOBRANTE: lo que ninguna config por categoría reclama.
 *
 * Incluye las líneas de categorías no reclamadas **y las de importe libre**
 * ("Otro importe", sin producto) — juntas con la base por categoría cubren la
 * orden entera, sin huecos y sin solapes.
 */
export async function calculateLeftoverAmount(
  orderId: string,
  claimedCategoryIds: string[],
  config: { includeTax: boolean; includeDiscount: boolean },
  db: Prisma.TransactionClient = prisma,
): Promise<number> {
  return baseDeRenglones(await loadOrderCommissionLines(orderId, db), sobranteDe(claimedCategoryIds), config).total
}

/**
 * How much of THIS order's item base this config has already commissioned.
 *
 * 🔴 MONEY (bug real en prod, Mindform 2026-06-21/22): las bases de arriba se derivan de
 * los ITEMS DE LA ORDEN, pero `createCommissionForPayment` se dispara POR COBRO. Una orden
 * con 3 cobros recalculaba la MISMA base de $380 tres veces → $34.20 comisionados sobre
 * una venta de $380. El guard de idempotencia existente es por PAGO, así que no lo detiene.
 *
 * `CommissionCalculation.baseAmount` guarda base + propina cuando `includeTips`, así que la
 * porción de ITEMS ya cobrada es `baseAmount − tipAmount`. La propina es dinero POR COBRO y
 * no debe consumir la base de la orden.
 */
export async function alreadyCommissionedItemBase(
  orderId: string,
  configId: string,
  db: Prisma.TransactionClient = prisma,
  includePending = false,
): Promise<number> {
  // Retain the legacy helper contract for non-outbox callers.
  if (!includePending) {
    const prior = await db.commissionCalculation.findMany({
      where: { orderId, configId, voidedAt: null },
      select: { baseAmount: true, tipAmount: true },
    })
    return (
      Math.round(
        Math.max(
          0,
          prior.reduce((sum, calc) => sum + decimalToNumber(calc.baseAmount) - decimalToNumber(calc.tipAmount), 0),
        ) * 100,
      ) / 100
    )
  }
  const prior = await db.commissionCalculation.aggregate({
    where: { orderId, configId, voidedAt: null },
    _sum: { baseAmount: true, tipAmount: true },
  })
  // DONE has a committed calculation above. Dead letters still reserve their obligation.
  const [pending] = await db.$queryRaw<Array<{ base: Prisma.Decimal }>>(Prisma.sql`
    SELECT COALESCE(SUM(ROUND((payload->>'baseAmount')::numeric, 2) - COALESCE(ROUND((payload->>'tipAmount')::numeric, 2), 0)), 0) AS base
    FROM "PaymentEffect" WHERE "orderId" = ${orderId} AND kind = 'COMMISSION'
      AND status IN ('PENDING', 'PROCESSING', 'DEAD_LETTER') AND payload->>'configId' = ${configId}
  `)
  const total = decimalToNumber(prior._sum.baseAmount) - decimalToNumber(prior._sum.tipAmount) + decimalToNumber(pending.base)
  return Math.round(Math.max(0, total) * 100) / 100
}

/** One MVCC snapshot counts either the pending plan or its committed calculation, never both. */
export async function committedAndPendingCommissionProgress(
  db: Prisma.TransactionClient,
  venueId: string,
  staffId: string,
  start: Date,
  end?: Date,
  configId?: string,
): Promise<{ amount: number; count: number }> {
  const [total] = await db.$queryRaw<Array<{ amount: Prisma.Decimal; count: bigint }>>(Prisma.sql`
    SELECT COALESCE(SUM(base), 0) AS amount, COUNT(*) AS count FROM (
      SELECT "baseAmount" AS base FROM "CommissionCalculation"
      WHERE "venueId" = ${venueId} AND "staffId" = ${staffId} AND status <> 'VOIDED'
        AND "calculatedAt" >= ${utcTs(start)}
        ${end ? Prisma.sql`AND "calculatedAt" <= ${utcTs(end)}` : Prisma.empty}
        ${configId ? Prisma.sql`AND "configId" = ${configId}` : Prisma.empty}
      UNION ALL
      SELECT ROUND((payload->>'baseAmount')::numeric, 2) AS base FROM "PaymentEffect"
      WHERE "venueId" = ${venueId} AND kind = 'COMMISSION'
        AND status IN ('PENDING', 'PROCESSING', 'DEAD_LETTER')
        AND payload->>'staffId' = ${staffId} AND payload ? 'baseAmount'
        AND payload->>'calculatedAt' >= ${start.toISOString()}
        ${end ? Prisma.sql`AND payload->>'calculatedAt' <= ${end.toISOString()}` : Prisma.empty}
        ${configId ? Prisma.sql`AND payload->>'configId' = ${configId}` : Prisma.empty}
    ) obligations
  `)
  return { amount: decimalToNumber(total.amount), count: Number(total.count) }
}

/**
 * Repite una operación COMPLETA —su transacción entera, que vuelve a leer todo— cuando Postgres la eligió víctima de un
 * bloqueo mutuo (40P01). A lo más 3 intentos; cualquier otro error sale tal cual. La anulación (filas → resumen) y el
 * agregador (resumen → filas) toman los mismos candados en orden contrario: la otra termina y el reintento lee lo que dejó
 * (Codex plan r1-5). `withSerializableRetry` no sirve aquí: no reintenta 40P01 a propósito.
 */
export async function reintentarSiHayBloqueoMutuo<T>(contexto: string, operacion: () => Promise<T>): Promise<T> {
  for (let intento = 1; ; intento++) {
    try {
      return await operacion()
    } catch (error) {
      if (!isDeadlockError(error) || intento >= 3) throw error
      logger.warn('Bloqueo mutuo: se repite la operación completa', { contexto, intento })
      await new Promise(resolve => setTimeout(resolve, 50 * intento))
    }
  }
}
