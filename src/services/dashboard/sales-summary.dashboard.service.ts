import { sqlPaymentIsNotExchangeCredit } from '../exchanges/exchangeMarks'
import {
  SQL_LATERAL_DEL_ANTICIPO,
  WHERE_PAYMENT_IS_NOT_RESERVATION_PREPAYMENT,
  sqlPaymentIsNotReservationPrepayment,
} from '../reservation/reservationPrepaymentMarks'
/**
 * Sales Summary Dashboard Service
 *
 * Calculates comprehensive sales metrics for venues.
 * Used by the Sales Summary report in the dashboard.
 *
 * Accounting Structure:
 * - grossSales = items + serviceCosts (Order.subtotal + service fees)
 *   Mexico model: prices INCLUDE the IVA. A native order's subtotal already carries it; an order that charged the IVA ON TOP
 *   (onboarding demo data, imported SoftRestaurant history) adds it back (`sqlImpuestoQueSeCobraAparte`, D16), so every sale is
 *   what the customer paid for the goods. Tips are never sales.
 * - items: Sum of Order.subtotal + IVA charged on top (item prices as paid, without tips)
 * - serviceCosts: Service charges and the store's own charges on a delivery-app order (bag, delivery) (`sqlCargosDeLaCuenta`)
 * - discounts: Total discounts applied
 * - refunds: Total refunded payments
 * - netSales: grossSales - discounts - refunds
 * - deferredSales: Unpaid/partial orders total
 * - taxes: Total taxes collected (pass-through)
 * - tips: Total tips
 *
 * Costs breakdown:
 * - platformFees: Avoqado platform fees (from VenueTransaction.feeAmount)
 * - staffCommissions: Commissions paid to staff (from CommissionCalculation.netCommission)
 *
 * Calculated totals:
 * - totalCollected: netSales + tips - platformFees (actual cash flow)
 * - netProfit: netSales - platformFees - staffCommissions (true venue profit)
 */

import { Prisma, TransactionCardType } from '@prisma/client'
import { formatInTimeZone } from 'date-fns-tz'
import { localInstantRaw, localWallClockRaw, utcTs, utcTsParam } from '@/utils/sqlDates'
import { HORA_DE_CORTE, horasDesdeElCorte } from '@/utils/diaDeNegocio'
import { truncarAlNegocioSqlRaw } from '@/utils/diaDeNegocioSql'

import logger from '@/config/logger'
import { BadRequestError } from '@/errors/AppError'
import { foldGiveawaysIntoSummary } from '@/services/dashboard/salesGiveaways'
import {
  cargarReglasFaltantes,
  projectPaymentSettlement,
  type ActiveConfig,
} from '@/services/dashboard/settlementCalendar.dashboard.service'
import {
  MINDFORM_NEW_VENUE_ID,
  sumsLegacyQrPayments,
  AVISO_PUENTE_QR_CAIDO,
  forEachLegacyPaymentPage,
  getLegacyPeriodMetrics,
  type LegacyPeriodMetric,
  type LegacyPeriodReportType,
} from '@/services/legacy/qrPayments.legacy.service'
import prisma from '@/utils/prismaClient'
import { sanitizeTimezone } from '@/utils/sanitizeTimezone'
import {
  WHERE_COBRO_NO_ES_SALDO_DE_REGALO,
  WHERE_ORDEN_SIN_TARJETAS,
  sqlCobroNoEsSaldoDeRegalo,
  sqlOrdenSinTarjetasTexto,
} from '@/services/giftCards/giftCardMarks'
import { montoSaldoAFavorSql, sqlNoEsDelMedioSaldoAFavor } from '@/services/storeCredit/saldoAFavorEnLectores'
import { sqlImpuestoQueSeCobraAparte } from '@/services/shared/orderBalance'
import {
  NOT_DRAWER_CASH_WHERE,
  paymentCountsAsDrawerCash,
  paymentIsAvoqadoSettled,
  sqlEsEfectivoDelCajon,
} from '@/services/shared/tenderSemantics'
import { proyectarComisionYNeto } from '@/services/payments/proyeccionMonetaria'
import { plazosDeHoy } from '@/services/payments/settlementCalculation.service'
import {
  SQL_COMISION_DEL_COBRO,
  sqlAdelantado,
  sqlCargosDeLaCuenta,
  sqlCobroDeCuentaSinCobrar,
  sqlComisionDeTerceros,
  sqlLateralDelAbono,
  sqlLateralDeLaCuenta,
  sqlNoEsAjusteDeLaApp,
  WHERE_NO_ES_AJUSTE_DE_LA_APP,
} from '@/services/dashboard/salesSummaryPoblacion'
import { dondeHoraRealEntre, sqlHoraReal, sqlRangoHoraReal, sqlRangoHoraRealSql } from '@/services/shared/horaRealDelAparato'
import {
  computeSalesByChannel,
  type SalesBreakdownRow,
  type SalesChannel,
  type SalesOrderType,
} from '@/services/dashboard/salesSummaryCanales'
import { sqlDevueltoDeLoCobradoDeMas } from '@/services/dashboard/devueltoDeLoCobradoDeMas'
import { computePrepaidOutsideSales, encargosDelPeriodo } from '@/services/dashboard/salesSummaryCobradoPorAdelantado'
import { conZona } from '@/services/exports/horaDelNegocio'
import { relojDelNegocio } from '@/utils/datetime'

// ============================================================
// Types
// ============================================================

export interface SalesSummaryMetrics {
  // Order-derived metrics — null when filtering by paymentMethod/cardType
  // because Order rows can't be reliably split across payment buckets
  // (a single Order may be paid by multiple Payments with different methods).
  grossSales: number | null
  items: number | null
  serviceCosts: number | null
  discounts: number | null
  refunds: number
  netSales: number | null
  deferredSales: number | null
  taxes: number | null
  tips: number
  // Costs breakdown (for clarity)
  platformFees: number // Avoqado platform fees (from VenueTransaction)
  staffCommissions: number // Commissions paid to staff (from CommissionCalculation)
  // Legacy field for backwards compatibility (= platformFees)
  commissions: number
  totalCollected: number
  // True profit after all costs
  netProfit: number // netSales - platformFees - tenderCommissions - staffCommissions
  transactionCount: number
  /**
   * hz:57ef22f9:D5 — aditivo. Cuántas ventas hay en `netSales` (como `orderCount` de los canales); el promedio por venta divide entre
   * éstas: `transactionCount` son cobros y una venta puede traer varios. `null` en la vista de movimientos.
   */
  orderCount?: number | null
  /**
   * D6 (base de caja, founder 15-sep-2026) — aditivo. «Sin cobrar»: lo que todavía deben las cuentas abiertas o pagadas a medias
   * del rango, sin propina y en las unidades de `grossSales`. NO es venta. `null` en la vista de movimientos (filtro de método o
   * de comercio), como las demás métricas de orden.
   */
  unpaidSales?: number | null
  /** D6 — aditivo. Cuántas de esas cuentas deben algo. */
  unpaidOrders?: number | null
  /**
   * D1 — aditivo. Comisiones de terceros: la comisión CONGELADA en cada cobro por su tipo de pago (Rappi, Uber Eats, DiDi, vales
   * con comisión), con signo (el ajuste del proveedor la regresa en negativo). Ya restada de `totalCollected` y `netProfit`.
   * No es de Avoqado: ésa es `platformFees`.
   */
  tenderCommissions?: number
  /** D10.1 — aditivo. Cuántas devoluciones hay en `refunds` (ya no cuentan en `transactionCount`). */
  refundCount?: number
  /**
   * Redondeo de efectivo — aditivo (pesos con signo): lo que las cajas cobraron de más o de menos en efectivo para no dar centavos
   * (`Payment.cashRoundingAmount`). NO es venta: las ventas, el total cobrado y la ganancia siguen con la venta exacta. Misma hora
   * real y mismos filtros que los cobros del resumen.
   */
  cashRounding?: number
  /**
   * Carril F (hz:fefa11b6:D16.2) — aditivo, SÓLO en la vista de movimientos (filtro de método o de comercio): los cobros de esa
   * vista sin las devoluciones, con propina (como «Cobraste» del estado del periodo). Cierra la cuenta de la pantalla al centavo:
   * chargedAmount − refunds − platformFees − tenderCommissions = totalCollected. En la vista de ventas no se manda.
   */
  chargedAmount?: number
  // Tarjetas de regalo (1a, spec §7) — aditivos; sólo en la vista sin filtro de método.
  /** Tarjetas cargadas en el rango, menos sus cancelaciones. NO es venta: no está en grossSales. */
  giftCardLoads?: number
  /** Sobres de cuentas de tarjetas PAGADAS en el rango. */
  giftCardLoadsCount?: number
  /**
   * Pagado con saldo (venta + propina), menos sus reversos. YA está dentro de las ventas: se muestra para leerlo aparte. Sólo de
   * tarjetas VENDIDAS: lo gastado de un saldo a favor es venta normal (S8b).
   */
  paidWithGiftCardBalance?: number
  // Carril G · D5 — aditivos; sólo con `includePrepaid` y en la vista de ventas. Cobrado por adelantado que NO es venta (no está en
  // grossSales ni en totalCollected), como las tarjetas de regalo cargadas: `salesSummaryCobradoPorAdelantado.ts`.
  /** Paquetes de clases comprados en línea, por la fecha de su compra. */
  packagesSoldOnline?: number
  packagesSoldOnlineCount?: number
  /** Depósitos de reservas cobrados en el rango menos los devueltos en el rango (neto). */
  reservationDeposits?: number
  /** Cuántos depósitos se cobraron en el rango. */
  reservationDepositsCount?: number
  /** Lo devuelto de depósitos en el rango. */
  reservationDepositsRefunded?: number
  /** Paquetes en línea cobrados en otra moneda (no se suman a los pesos de arriba). */
  packagesSoldOnlineOtherCurrencies?: Array<{ currency: string; amount: number; count: number }>
  /**
   * hz:fa9494ad:D14 — aditivo, sólo en la vista de ventas: «Pagado en línea» (anticipos de reserva aplicados a cuentas que ya son
   * venta). YA está en las ventas y YA está restado de `totalCollected`: se pagó al reservar, no es dinero nuevo del rango.
   */
  reservationPrepaymentsApplied?: number
  // Encargos (hz:57ef22f9): el abono se enseña el día en que entra y se resta el día en que su cuenta es venta. En cualquier rango de días de
  // negocio completos, `workOrderPayments + totalCollected`, más las comisiones que éste ya trae restadas, es el importe y la propina que se
  // cobraron de sus cuentas, menos lo devuelto. Salvo lo que se cobró de más, que no es venta: no sale ni el día en que entra ni el día en que
  // regresa (`sqlDevueltoDeLoCobradoDeMas`), y sólo cuadra el rango que trae los dos.
  /** Con `includePrepaid`: lo que entró de abonos antes de su venta, con propina y menos lo devuelto. No está en grossSales ni en totalCollected. */
  workOrderPayments?: number
  workOrderPaymentsCount?: number
  /** Lo devuelto de esos abonos en el rango. */
  workOrderPaymentsRefunded?: number
  /** Siempre en la vista de ventas: lo que ya se había recibido de las ventas del rango, sin propina. YA está restado de `totalCollected`. */
  workOrderPaymentsApplied?: number
}

export interface PaymentMethodBreakdown {
  method: string
  amount: number
  count: number
  percentage: number
}

export interface PaymentMethodDetailedBreakdown {
  bucket: 'CARD' | 'CASH' | 'OTHER' | 'QR_LEGACY'
  /** Movimiento del cajón: cobros MENOS devoluciones completadas, con propina (puede ser negativo el día de una devolución). */
  amount: number
  /** Filas completadas del cajón, devoluciones incluidas. Para «cuántos cobros» usa `chargedCount`. */
  count: number
  percentage: number
  tips: number
  refunds: number
  platformFees: number
  // Aditivos (carril C, 21-nov-2026): el estado de cuenta separa lo cobrado de lo devuelto (D10.2) y la comisión de terceros (D1).
  /** Sólo cobros (sin devoluciones), con propina. `chargedAmount − amount` = devoluciones completadas del cajón. */
  chargedAmount?: number
  /** Cuántos cobros (sin devoluciones). */
  chargedCount?: number
  /** Comisión congelada de Rappi/Uber o de un tipo de pago propio (`tenderCommissionAmount`), con signo (la revertida resta). */
  tenderCommissions?: number
  /** Lo devuelto de cuentas CANCELADAS o borradas: sí salió dinero, pero la cabecera no lo resta (su venta tampoco se cuenta). */
  cancelledOrderRefunds?: number
  /**
   * Aditivo (carril C2, D17): de `amount`/`count`, lo que es de cobros en OTRA moneda (sumado tal cual, sin convertir). Los campos
   * nuevos del estado (`chargedAmount`, `chargedCount`, …) ya son sólo pesos; el estado resta esto de `amount`. Sólo si hay.
   */
  foreignAmount?: number
  foreignCount?: number
  subBuckets?: Array<{
    type: 'CREDIT' | 'DEBIT' | 'AMEX' | 'INTERNATIONAL'
    amount: number
    count: number
    percentage: number
    platformFees: number
    chargedAmount?: number
    chargedCount?: number
    /** Aditivo (carril C): la comisión redondeada por cobro, como el estado de cuenta y la liquidación. */
    platformFeesCents?: number
  }>
}

/** Lo pagado con saldo de tarjeta de regalo, fuera de los buckets (un bucket nuevo tumba al dashboard que no lo conoce). */
export interface GiftCardBalanceBreakdown {
  amount: number
  count: number
  tips: number
  refunds: number
}

export interface GiftCardFigures {
  loads: number
  loadsCount: number
  loadRefunds: number
  balancePaid: number
  balanceCount: number
  balanceTips: number
  balanceReversals: number
  /**
   * Saldo a favor (spec 2026-10-30 §5.3, S8b), las dos patas con signo: la devolución a saldo (negativa) y lo gastado de un sobre de
   * saldo a favor menos lo que regresó a él. Es VENTA normal (método OTHER), nunca «pagado con saldo» de tarjetas vendidas.
   */
  storeCreditNet: number
  /**
   * Cuántas filas tienen una pata de saldo a favor (cuentan en OTHER): cada devolución a saldo y cada fila con el medio de tarjetas que
   * canjeó o regresó algo a un sobre de saldo a favor. POR PATA (S10 r3, ruling): un cobro mixto cuenta aquí y también en
   * `balanceCount`, como el desglose por medio de pago del mercado; así «importe ≠ 0 ⇒ conteo > 0» se cumple siempre. La suma de los
   * conteos por método es de PATAS, no de cobros: el total de cobros es `transactionCount`.
   */
  storeCreditCount: number
}

export interface TimePeriodMetrics {
  period: string // ISO date string or label (e.g., "Monday", "09:00")
  periodLabel?: string // Human-readable label
  metrics: SalesSummaryMetrics
}

export interface MerchantAccountBreakdown {
  merchantAccountId: string
  displayName: string // "Amaena - A" / alias / provider name fallback
  provider: string // "AngelPay (Nexgo)" / "Blumon PAX"
  affiliation: string | null // angelpayAffiliation when present
  // What was charged to the card INCLUDING tips (amount + tipAmount) — card only
  // (merchantAccountId IS NOT NULL). Tips ride the card and land in the bank, and
  // the venue commission is charged on amount+tip (see transactionCost.service), so
  // excluding them understated what the venue receives AND made this panel disagree
  // with the settlement calendar. Decision: Jose 2026-06-10 — include tips.
  collectedOnCard: number
  platformFee: number // SUM(TransactionCost.venueChargeAmount + venueFixedFee) — same fee the settlement engine nets out
  netToReceive: number // collectedOnCard - platformFee — reconciles with settlementCalendar nets
  transactionCount: number
  // Soonest estimated settlement for this merchant within the range (Entrega 2);
  // present only when includeSettlementProjection=true. nextDate is YYYY-MM-DD in
  // venue timezone, or null when no settlement config can project these payments.
  estimatedSettlement?: {
    nextDate: string | null
    settlementDays: number | null
  }
  // Active settlement rules per card type (from SettlementConfiguration where
  // effectiveTo IS NULL). Lets the UI say "Visa/MC: 1 día hábil · Amex: 3 días
  // hábiles" per merchant. Present only when includeMerchantBreakdown=true and
  // the account has active rules; omitted otherwise.
  settlementRules?: Array<{ cardType: TransactionCardType; settlementDays: number }>
  /** Aditivo (D10.2): lo devuelto a tarjeta en el rango (positivo), ya restado de `collectedOnCard` y `netToReceive`. */
  refunds?: number
  /** Aditivo (D10.2): cuántas de `transactionCount` son devoluciones. Cobros = `transactionCount − refundCount`. */
  refundCount?: number
  /** Aditivo (carril C): neto de sus cobros sin fecha estimada (sin costo todavía o sin regla); con `includeSettlementProjection`. */
  unprojectedNet?: number
}

/**
 * Aditivo (carril C, 21-nov-2026): el dinero de un destino del estado de cuenta. Misma forma y significado que un comercio:
 * `collected`/`netToReceive`/`transactionCount` ya incluyen sus devoluciones (con signo); `refunds` es lo devuelto (positivo).
 */
export interface MoneyDestination {
  collected: number
  refunds: number
  refundCount: number
  platformFee: number
  netToReceive: number
  transactionCount: number
}

/**
 * Aditivo (carril C): a dónde fue cada cobro del estado de cuenta, UN destino por cobro, leído en la MISMA consulta que los
 * cajones y que «Por comercio» (así «Te queda» = efectivo + banco + otros − comisión de terceros cuadra sin restas ni lecturas
 * en otro momento). Lo decide `destinationOf` con la autoridad de `tenderSemantics`:
 * - `drawer`: está en el cajón (`paymentCountsAsDrawerCash`), aunque traiga comercio;
 * - `terminal`: tiene comercio de terminal (lo que suma «Por comercio»);
 * - `online`: sin comercio, en línea de Avoqado y lo deposita Avoqado (tienda, ligas, checkout, Mercado Pago; D11). La devolución
 *   que no trae los sellos hereda los de su cobro (`processorData.originalPaymentId`);
 * - `other`: lo demás (Rappi/Uber, transferencias, vales, tarjetas de otra terminal o sin comercio, QR del sistema anterior).
 * `tenderCommissions` es la comisión congelada de terceros (D1): se resta aparte, no de un destino (un pedido de Rappi cobrado
 * en efectivo sigue entero en el cajón). Cada importe va redondeado al centavo.
 */
export interface StatementDestinations {
  drawer: DrawerDestination
  terminal: MoneyDestination
  online: MoneyDestination
  other: MoneyDestination
  tenderCommissions: number
  /**
   * Aditivo (carril C2, D12.3): «otros» por tipo de pago. `key` = el id del tipo de pago propio (Rappi, Uber, Vales…) con su
   * `label`; sin tipo, el método (`BANK_TRANSFER`, `DIGITAL_WALLET`, `CARD` de otra terminal…; `label` null). Suman `other`.
   * `tenderCommissions` es la comisión congelada de ESE tipo (ya incluida en el total de arriba). Sólo si hay algo.
   */
  otherByType?: OtherTypeBreakdown[]
  /**
   * Aditivo (carril C2, D17): movimientos en línea en OTRA moneda (una liga puede cobrar en dólares; `Payment` no guarda moneda:
   * se lee de su sesión de pago). No entran a cajones ni destinos —sumarlos como pesos mentía—: van aquí, en su moneda y sin
   * convertir. `net` es cobros menos devoluciones (con signo); `transactionCount` cuenta cobros y `refundCount` devoluciones.
   */
  foreignCurrency?: ForeignCurrencyMovement[]
}

export interface ForeignCurrencyMovement {
  currency: string
  net: number
  transactionCount: number
  refundCount: number
}

export interface OtherTypeBreakdown extends MoneyDestination {
  key: string
  label: string | null
  method: string
  tenderCommissions: number
}

export type StatementDestinationKey = 'drawer' | 'terminal' | 'online' | 'other'

/**
 * El cajón del estado del periodo. `cashRounding` (aditivo, pesos con signo; Codex código r2 #2): el redondeo de efectivo de los
 * MISMOS cobros que `drawer`, también los de una cuenta que sigue abierta (el Resumen los excluye). NO va sumado a `netToReceive`
 * (sigue con la venta exacta): «Ya en tu mano» y «Te queda» lo suman aparte.
 */
export interface DrawerDestination extends MoneyDestination {
  cashRounding?: number
}

/**
 * El destino de un grupo de cobros (carril C). Orden: cajón → (sólo se registra → otros) → comercio de terminal → en línea → otros. Sin
 * comercio ni sello en línea nada va al banco: el respaldo viejo de `paymentIsAvoqadoSettled` da por «depositable» todo lo que no
 * es efectivo (su falsedad conocida, documentada ahí), y así se colaban tarjetas de SoftRestaurant, de prueba y de otra terminal.
 */
export function destinationOf(g: {
  method: string
  fundsFlow: string | null
  tenderCountsAsCash: boolean | null
  hasTender: boolean
  hasMerchant: boolean
  enLinea: boolean
}): StatementDestinationKey {
  const pago = {
    method: g.method,
    fundsFlow: g.fundsFlow,
    tenderTypeId: g.hasTender ? 'con-tipo' : null,
    tenderCountsAsCash: g.tenderCountsAsCash,
  }
  if (paymentCountsAsDrawerCash(pago)) return 'drawer'
  // Lo que Avoqado sólo REGISTRA no llega al banco aunque traiga comercio (una devolución por transferencia hereda la afiliación
  // del cobro original, Codex r3 #5).
  if (!paymentIsAvoqadoSettled(pago)) return 'other'
  if (g.hasMerchant) return 'terminal'
  if (g.enLinea) return 'online'
  return 'other'
}

/**
 * La población de `terminal` (`destinationOf`) como `where` de Prisma, para la proyección: tiene comercio, NO está en el cajón y
 * la deposita Avoqado. Escrita sin `NOT` sobre columnas que pueden ser NULL (un `NOT (x = v)` con x NULL descarta la fila). La
 * paridad con `destinationOf` la cuida `sales-summary.dashboard.service.test.ts`.
 */
export const WHERE_COBRO_DE_TERMINAL_DE_AVOQADO: Prisma.PaymentWhereInput = {
  merchantAccountId: { not: null },
  OR: [
    { fundsFlow: 'AVOQADO_PROCESSED' },
    {
      fundsFlow: null,
      method: { not: 'CASH' },
      OR: [{ tenderCountsAsCash: null }, { tenderCountsAsCash: false }],
      NOT: { tenderTypeId: { not: null }, method: 'OTHER' },
    },
  ],
}

// Entrega 2 — settlement projection ("¿cuándo cae el dinero?").
// The date-range picker scopes WHICH sales; the calendar shows WHEN that card
// money lands, grouped by settlement date and merchant. Estimate only (rule-based
// until a bank API confirms). Cash is excluded — it is immediate.
export interface SettlementCalendarMerchant {
  merchantAccountId: string
  displayName: string
  platformFee: number
  netToReceive: number
  transactionCount: number
}

export interface SettlementCalendarDay {
  date: string // YYYY-MM-DD settlement date in venue timezone
  status: 'settled' | 'pending' | 'projected' // vs today: past / today / future
  totalNet: number
  byMerchant: SettlementCalendarMerchant[]
}

export interface SalesSummaryResponse {
  dateRange: {
    startDate: Date
    endDate: Date
  }
  reportType: ReportType
  summary: SalesSummaryMetrics
  byPaymentMethod?: PaymentMethodBreakdown[]
  /**
   * Aditivo (tarjetas de regalo, full-testing v2 #1): VENTAS por método para la barra bajo «Total de Ventas»: sin los cobros de
   * cuentas de tarjetas y con lo pagado con saldo como `GIFT_CARD`. `byPaymentMethod` sigue siendo DINERO (B5). Sólo sin filtro y
   * en negocios que tienen tarjetas; sin él, los dos son iguales. Saldo a favor (S8b): la devolución a saldo y lo gastado de un sobre
   * van en `OTHER` (su método), como venta.
   */
  salesByPaymentMethod?: PaymentMethodBreakdown[]
  byPaymentMethodDetailed?: PaymentMethodDetailedBreakdown[]
  byPeriod?: TimePeriodMetrics[] // Time-based breakdown
  byMerchantAccount?: MerchantAccountBreakdown[] // additive; present only when includeMerchantBreakdown=true
  /** Aditivo (carril C): a dónde fue cada cobro del estado de cuenta; con `groupBy=paymentMethod`, sin filtro de método y con `includeMerchantBreakdown`. */
  statementDestinations?: StatementDestinations
  settlementCalendar?: SettlementCalendarDay[] // additive; present only when includeSettlementProjection=true
  giftCardBalanceBreakdown?: GiftCardBalanceBreakdown // aditivo (tarjetas de regalo); con groupBy=paymentMethod y sin filtro
  /**
   * Carril G · D4 — aditivos; sólo con `includeChannelBreakdown` (todos los planes) y en la vista de ventas. La cabecera repartida por canal
   * (por dónde entró) y por tipo de pedido (cómo se entregó): cada tabla suma la cabecera al centavo.
   */
  byChannel?: SalesBreakdownRow<SalesChannel>[]
  byOrderType?: SalesBreakdownRow<SalesOrderType>[]
  /**
   * Las tablas por canal se leyeron un instante después de la cabecera y alguna cifra ya no es la misma (entró una venta entre las
   * dos lecturas). Se dice en vez de esconderlo; se arregla al recargar. Lo cierra la foto única del reporte (D17 del carril B2).
   */
  channelBreakdownOutOfSync?: true
  filtered: boolean
  /**
   * Additive; present ONLY when the MindForm legacy QR bridge could not answer (legacy DB down,
   * broken query, pool not configured). Without it, "legacy rows are zero" and "the legacy query
   * failed" are indistinguishable — a COALESCE on the enum `method` column failed for weeks and the
   * report silently under-counted Mindform's QR revenue whenever a method filter was applied.
   * D15 (2026-11-16): it also covers the page walk behind the headline totals — a bridge failure on a later page
   * used to leave a PARTIAL sum reported as complete. Any legacy read that fails sets it; none of them clears it.
   */
  legacyUnavailable?: true
}

export type ReportType = 'summary' | 'hours' | 'days' | 'weeks' | 'months' | 'hourlySum' | 'dailySum'

export type PaymentMethodFilter = 'CASH' | 'CARD' | 'QR_LEGACY' | 'OTHER'

/** «En línea de Avoqado» del cobro con alias `alias`: siempre true o false (nunca NULL), así se puede agrupar y negar. */
export const sqlEnLineaDeAvoqado = (alias: 'p' | 'orig') =>
  `(COALESCE(${alias}."fundsFlow" = 'AVOQADO_PROCESSED', false) OR ${alias}."ecommerceMerchantId" IS NOT NULL)`
/**
 * La moneda de un cobro (carril C2, D17). `Payment` no guarda moneda: la tiene su sesión de pago (`CheckoutSession.currency`),
 * y una liga (por API o por la MCP) acepta cualquier `currency`. Se juntan primero las sesiones PAGADAS (`COMPLETED`) del negocio
 * que NO son pesos (`484` es el código numérico ISO del peso: es MXN) — casi siempre ninguna — como pares (enlace → moneda), y
 * cada cobro se une a ellas por IGUALDAD (Codex r4 del carril C2, #6), por las formas que se han escrito (r1-r3):
 * `paymentId` (desde D7, 26-oct-2026); antes, el id del cobro en la sesión: `sessionId` (PaymentIntent de Stripe),
 * `metadata.stripePaymentIntentId` (Stripe Checkout) o `blumonCheckoutId` (Blumon E-commerce, aunque el cobro no traiga su
 * canal). Una devolución toma la de su cobro original. Sin sesión extranjera, MXN. Un enlace repetido cuenta una vez.
 */
const sqlSesionesExtranjeras = (venueId: string) => Prisma.sql`sesiones_extranjeras AS MATERIALIZED (
  SELECT DISTINCT ON (e.tipo, e.enlace) e.tipo, e.enlace, e.moneda
  FROM "CheckoutSession" cs
  JOIN "EcommerceMerchant" em ON em.id = cs."ecommerceMerchantId"
  CROSS JOIN LATERAL (VALUES
    ('pago', cs."paymentId", UPPER(TRIM(cs."currency"))),
    ('cobro', CASE WHEN cs."paymentId" IS NULL THEN cs."sessionId" END, UPPER(TRIM(cs."currency"))),
    ('cobro', CASE WHEN cs."paymentId" IS NULL THEN cs."blumonCheckoutId" END, UPPER(TRIM(cs."currency"))),
    ('cobro', CASE WHEN cs."paymentId" IS NULL THEN cs."metadata" ->> 'stripePaymentIntentId' END, UPPER(TRIM(cs."currency")))
  ) AS e(tipo, enlace, moneda)
  WHERE em."venueId" = ${venueId}
    AND cs."status" = 'COMPLETED'
    AND UPPER(TRIM(cs."currency")) NOT IN ('MXN', '484')
    AND e.enlace IS NOT NULL
  ORDER BY e.tipo, e.enlace, cs."createdAt"
)`
/** Las dos uniones por igualdad con las sesiones extranjeras (la de una devolución, con su cobro original). */
const SQL_UNE_SESIONES_EXTRANJERAS = `LEFT JOIN sesiones_extranjeras sx_pago ON sx_pago.tipo = 'pago' AND sx_pago.enlace = (CASE WHEN orig.id IS NOT NULL THEN orig.id ELSE p.id END)
        LEFT JOIN sesiones_extranjeras sx_cobro ON sx_cobro.tipo = 'cobro' AND sx_cobro.enlace = (CASE WHEN orig.id IS NOT NULL THEN orig."processorId" ELSE p."processorId" END)`
export const SQL_MONEDA_DEL_COBRO = `COALESCE(sx_pago.moneda, sx_cobro.moneda, 'MXN')`

export type CardTypeFilter = 'CREDIT' | 'DEBIT' | 'AMEX' | 'INTERNATIONAL'

export interface SalesSummaryFilters {
  startDate: string
  endDate: string
  groupBy?: 'none' | 'paymentMethod'
  reportType?: ReportType
  timezone?: string
  merchantAccountId?: string
  paymentMethod?: PaymentMethodFilter
  cardType?: CardTypeFilter
  includeMerchantBreakdown?: boolean // additive opt-in; default off preserves existing payload
  includeSettlementProjection?: boolean // additive opt-in; adds settlementCalendar + per-merchant estimatedSettlement
  /** La B (C1): no corre el agregado de CommissionCalculation y `staffCommissions` sale 0. Sin la opción, el panel no cambia. */
  skipStaffCommissions?: boolean
  /** Carril G · D4: `byChannel` y `byOrderType` (todos los planes, decisión del founder del 22-nov). */
  includeChannelBreakdown?: boolean
  /** Carril G · D5: paquetes vendidos en línea y depósitos de reservas en `summary` (renglones que no son venta). */
  includePrepaid?: boolean
  /** Carril F2 (comparar): la lectura del periodo comparado no toca el puente del QR anterior. Los demás lectores no lo pasan. */
  skipLegacyQr?: boolean
  /**
   * Día de negocio (hz:117e7d39:D6): las barras por día, semana, mes y día de la semana cortan a las 4:00 a. m. (`HORA_DE_CORTE`), también
   * las del QR anterior. Lo pasan el panel y el POS con la marca `diaDeNegocio=1` (el POS desde D12), el MCP y el correo. El rango no cambia: quien
   * lo pide manda los instantes del día de negocio. Sin él, las barras de siempre (a medianoche).
   */
  diaDeNegocio?: boolean
}

/**
 * Carril F2: contra qué se compara el Resumen de ventas (`salesSummaryComparar.ts`). `same_weekday` (el mismo día de la semana pasada) es
 * sólo del panel de varios negocios: el Resumen no lo ofrece (`OPCIONES_DE_COMPARAR`).
 */
export type CompararCon = 'previous_period' | 'previous_year' | 'same_weekday'

/** Round money to cents — keeps API/MCP payloads free of float-accumulation noise. */
const round2 = (n: number): number => Math.round(n * 100) / 100

// ============================================================
// Payment Filter Helpers
// ============================================================

/**
 * Zeroed summary shell. Used by the QR_LEGACY short-circuit when there is
 * nothing to compute (non-MindForm venue reaching the legacy branch defensively).
 * Order-derived metrics are null to mirror the filtered-view contract.
 */
function emptySummary(): SalesSummaryMetrics {
  return {
    grossSales: null,
    items: null,
    serviceCosts: null,
    discounts: null,
    refunds: 0,
    netSales: null,
    deferredSales: null,
    taxes: null,
    tips: 0,
    platformFees: 0,
    staffCommissions: 0,
    commissions: 0,
    totalCollected: 0,
    netProfit: 0,
    transactionCount: 0,
  }
}

/**
 * Build a legacy-only period metric (order-derived fields null, payment-derived
 * fields filled from the legacy aggregate). Used by the QR_LEGACY short-circuit
 * to populate byPeriod without the native queries. Part of the MindForm QR
 * bridge — delete when native QR ships.
 */
function legacyOnlyMetrics(amount: number, tips: number, count: number): SalesSummaryMetrics {
  return {
    ...emptySummary(),
    tips,
    totalCollected: amount + tips,
    netProfit: amount,
    transactionCount: count,
  }
}

/**
 * Assign each bucket's `percentage` against a tips-INCLUSIVE grand total (the
 * sum of the `amount` fields, which already include tips) and sort by amount
 * descending. Using the same basis as the `amount` field keeps the percentage
 * trustworthy for any consumer and makes the native + legacy-append paths use an
 * identical denominator.
 */
function withPercentages(buckets: PaymentMethodBreakdown[]): PaymentMethodBreakdown[] {
  const grandTotal = buckets.reduce((s, p) => s + p.amount, 0)
  return buckets
    .map(p => ({ ...p, percentage: grandTotal > 0 ? Number(((p.amount / grandTotal) * 100).toFixed(1)) : 0 }))
    .sort((a, b) => b.amount - a.amount)
}

/**
 * Build a Prisma where fragment narrowing payments to a single method/card-type
 * bucket. Mirrors the canonical mapping in `transactionCost.service.ts`
 * (`determineTransactionCardType`) so a payment that counts as AMEX here
 * counts as AMEX everywhere else.
 *
 * QR_LEGACY is handled outside Prisma — see the short-circuit in
 * getSalesSummary. We throw here as defense-in-depth so any direct caller
 * (e.g. a test) gets a clear failure instead of silent zero rows.
 */
/**
 * Carril C2 (hz:fefa11b6:D12): con un filtro de método, el reporte es una vista de DINERO. No es dinero que entró o salió de la
 * caja o del banco: los medios de SISTEMA —el saldo de una tarjeta de regalo, el saldo a favor (una devolución abonada al sobre de
 * la clienta) y el crédito de un cambio— ni un cobro de $0 (importe y propina en cero: el cierre de una cuenta cubierta por una
 * cortesía o un descuento, que la TPV marca `FREE_CART` y el POS guarda como efectivo de $0 sin marca; Codex r4 del carril C2, #1).
 * El estado de cuenta ya excluye los medios de sistema; con un filtro de método entraban y una devolución a saldo a favor salía
 * como −$30 de «Neto cobrado».
 *
 * Las COMISIONES DEL PERSONAL no usan esta exclusión (`incluirMediosDeSistema`): una venta pagada con saldo de regalo sí le genera
 * comisión a quien vendió, y ese gasto no desaparece por cómo pagó la clienta (Codex r1 del carril C2, #1).
 */
// hz:fa9494ad:D14: «Pagado en línea» tampoco: el cliente lo pagó al reservar.
const MEDIOS_DE_SISTEMA = ['GIFT_CARD', 'STORE_CREDIT', 'EXCHANGE_CREDIT', 'RESERVATION_PREPAYMENT'] as const
const WHERE_ES_DINERO: Prisma.PaymentWhereInput = {
  AND: [
    {
      OR: [
        { tenderTypeId: null },
        { tenderType: { is: { systemKind: null } } },
        { tenderType: { is: { systemKind: { notIn: [...MEDIOS_DE_SISTEMA] } } } },
      ],
    },
    // Las dos columnas no aceptan nulos: el `NOT` no descarta nada de más.
    { NOT: { amount: 0, tipAmount: 0 } },
  ],
}
/** El gemelo en SQL (`NOT EXISTS` ya es NULL-safe; importe y propina no aceptan nulos). Sin alias, la tabla es `"Payment"`. */
function sqlEsDinero(columnPrefix: string): string {
  const t = columnPrefix || '"Payment"'
  return (
    `NOT EXISTS (SELECT 1 FROM "VenueTenderType" ms_t WHERE ms_t."venueId" = ${t}."venueId" AND ms_t.id = ${t}."tenderTypeId" AND ms_t."systemKind" IN (${MEDIOS_DE_SISTEMA.map(k => `'${k}'`).join(', ')}))` +
    ` AND NOT (${t}."amount" = 0 AND ${t}."tipAmount" = 0)`
  )
}

export interface OpcionesDelFiltroDeMetodo {
  /** Las comisiones del personal: también los cobros con medios de sistema y las cortesías de $0 (ver arriba). */
  incluirMediosDeSistema?: boolean
}

export function buildPaymentWhereFilter(
  paymentMethod?: PaymentMethodFilter,
  cardType?: CardTypeFilter,
  opciones: OpcionesDelFiltroDeMetodo = {},
): Prisma.PaymentWhereInput {
  if (!paymentMethod) return {}
  if (opciones.incluirMediosDeSistema) return filtroDelMetodo(paymentMethod, cardType)
  return { AND: [filtroDelMetodo(paymentMethod, cardType), WHERE_ES_DINERO] }
}

function filtroDelMetodo(paymentMethod: PaymentMethodFilter, cardType?: CardTypeFilter): Prisma.PaymentWhereInput {
  if (paymentMethod === 'CASH') return { method: 'CASH' }

  if (paymentMethod === 'OTHER') {
    return { method: { in: ['DIGITAL_WALLET', 'BANK_TRANSFER', 'CRYPTOCURRENCY', 'OTHER'] } }
  }

  if (paymentMethod === 'QR_LEGACY') {
    throw new Error('QR_LEGACY should be short-circuited by getSalesSummary, not reach the filter builders')
  }

  // paymentMethod === 'CARD'
  if (!cardType) {
    return { method: { in: ['CREDIT_CARD', 'DEBIT_CARD'] } }
  }

  // ── NULL-safe exclusions (must mirror buildPaymentSqlClause exactly) ──
  // Prisma's scalar `not` and JSON-path `NOT { equals }` BOTH drop rows where
  // the column / JSON key is NULL or absent (SQL `x <> v` and `NOT (NULL = v)`
  // are NULL → excluded). Real payments very often have a NULL cardBrand and a
  // NULL/absent processorData.isInternational, so the naive negation silently
  // dropped the vast majority of CREDIT/DEBIT rows (incident found via
  // /full-testing 2026-06-02: CREDIT 157→20, DEBIT 117→0, negative totals when
  // the Prisma count disagreed with the SQL fee sum). These OR-forms restore
  // the NULL/absent rows so Prisma matches the SQL clause 1:1.
  const notAmexBrand: Prisma.PaymentWhereInput = {
    OR: [{ cardBrand: null }, { cardBrand: { not: 'AMERICAN_EXPRESS' } }],
  }
  const notInternational: Prisma.PaymentWhereInput = {
    OR: [
      { processorData: { equals: Prisma.DbNull } }, // column is SQL NULL
      { processorData: { path: ['isInternational'], equals: Prisma.AnyNull } }, // key absent / JSON null
      { NOT: { processorData: { path: ['isInternational'], equals: true } } }, // present & not true
    ],
  }

  if (cardType === 'INTERNATIONAL') {
    // Positive match — no NULL hazard (only rows explicitly flagged true).
    return {
      method: { in: ['CREDIT_CARD', 'DEBIT_CARD'] },
      processorData: { path: ['isInternational'], equals: true },
    }
  }

  if (cardType === 'AMEX') {
    return {
      method: { in: ['CREDIT_CARD', 'DEBIT_CARD'] },
      cardBrand: 'AMERICAN_EXPRESS',
      AND: [notInternational],
    }
  }

  // CREDIT or DEBIT — exclude AMEX brand and exclude international flag,
  // both NULL-safe so cards with no captured brand / processorData still count.
  return {
    method: cardType === 'CREDIT' ? 'CREDIT_CARD' : 'DEBIT_CARD',
    AND: [notAmexBrand, notInternational],
  }
}

/**
 * SQL twin for raw-SQL queries. Returns " AND <clause>" or "" if no filter.
 * `columnPrefix` is the table alias (e.g. 'p' for "p.method").
 */
export function buildPaymentSqlClause(
  paymentMethod: PaymentMethodFilter | undefined,
  cardType: CardTypeFilter | undefined,
  columnPrefix = '',
  opciones: OpcionesDelFiltroDeMetodo = {},
): string {
  if (!paymentMethod) return ''
  if (opciones.incluirMediosDeSistema) return clausulaDelMetodo(paymentMethod, cardType, columnPrefix)
  return `${clausulaDelMetodo(paymentMethod, cardType, columnPrefix)} AND ${sqlEsDinero(columnPrefix)}`
}

function clausulaDelMetodo(paymentMethod: PaymentMethodFilter, cardType: CardTypeFilter | undefined, columnPrefix: string): string {
  const c = columnPrefix ? `${columnPrefix}.` : ''
  const pdJson = `${c}"processorData"`
  const pdIsIntl = `(${pdJson}->>'isInternational')::boolean = true`
  const pdNotIntl = `(${pdJson} IS NULL OR (${pdJson}->>'isInternational') IS NULL OR (${pdJson}->>'isInternational')::boolean = false)`

  if (paymentMethod === 'CASH') return ` AND ${c}method = 'CASH'`
  if (paymentMethod === 'OTHER') return ` AND ${c}method IN ('DIGITAL_WALLET','BANK_TRANSFER','CRYPTOCURRENCY','OTHER')`
  if (paymentMethod === 'QR_LEGACY') {
    throw new Error('QR_LEGACY should be short-circuited by getSalesSummary, not reach the filter builders')
  }

  // CARD
  if (!cardType) return ` AND ${c}method IN ('CREDIT_CARD','DEBIT_CARD')`
  if (cardType === 'INTERNATIONAL') return ` AND ${c}method IN ('CREDIT_CARD','DEBIT_CARD') AND ${pdIsIntl}`
  if (cardType === 'AMEX')
    return ` AND ${c}method IN ('CREDIT_CARD','DEBIT_CARD') AND ${c}"cardBrand" = 'AMERICAN_EXPRESS' AND ${pdNotIntl}`

  const method = cardType === 'CREDIT' ? 'CREDIT_CARD' : 'DEBIT_CARD'
  return ` AND ${c}method = '${method}' AND (${c}"cardBrand" IS NULL OR ${c}"cardBrand" <> 'AMERICAN_EXPRESS') AND ${pdNotIntl}`
}

/**
 * SINGLE SOURCE OF TRUTH for how the active (paymentMethod, cardType) filter
 * admits MindForm legacy QR rows. Both the row-level summary merge
 * (legacyMatchesFilter) and the SQL period query (calculateTimePeriodMetrics)
 * derive from this so they can never drift apart.
 *
 * Legacy rows lack processorData.isInternational and a reliable cardBrand, so:
 *   - INTERNATIONAL / AMEX / DEBIT → excluded (legacy can't satisfy them)
 *   - CREDIT or CARD-without-cardType → include card-method legacy rows
 *   - CASH → include cash-method legacy rows
 *   - OTHER → excluded; no filter / QR_LEGACY → include all
 *
 * `method` is the legacy method bucket to keep ('CARD' | 'CASH'); when
 * undefined, all eligible legacy rows are kept.
 */
export function legacyAdmission(
  paymentMethod: PaymentMethodFilter | undefined,
  cardType: CardTypeFilter | undefined,
): { include: boolean; method?: 'CARD' | 'CASH' } {
  if (!paymentMethod) return { include: true }
  if (paymentMethod === 'QR_LEGACY') return { include: true }
  if (paymentMethod === 'CASH') return { include: true, method: 'CASH' }
  if (paymentMethod === 'OTHER') return { include: false }
  // CARD
  if (!cardType || cardType === 'CREDIT') return { include: true, method: 'CARD' }
  return { include: false } // DEBIT / AMEX / INTERNATIONAL
}

/**
 * Row-level twin of legacyAdmission: does THIS legacy payment (already mapped to
 * 'CARD' | 'CASH') match the active filter?
 */
export function legacyMatchesFilter(
  legacyMethod: string,
  paymentMethod: PaymentMethodFilter | undefined,
  cardType: CardTypeFilter | undefined,
): boolean {
  const admission = legacyAdmission(paymentMethod, cardType)
  if (!admission.include) return false
  if (!admission.method) return true
  return legacyMethod === admission.method
}

export type BreakdownBucket = 'CARD' | 'CASH' | 'OTHER' | 'QR_LEGACY'
export type CardSubBucket = 'CREDIT' | 'DEBIT' | 'AMEX' | 'INTERNATIONAL'

/**
 * Classify a payment into a breakdown bucket + optional card sub-bucket.
 * Mirrors determineTransactionCardType in transactionCost.service.ts so a
 * payment that counts as AMEX here counts as AMEX everywhere else: international
 * wins first, then AMEX brand, then the card method (credit/debit).
 */
export function bucketOf(
  method: string,
  cardBrand: string | null,
  isInternational: boolean,
): { bucket: BreakdownBucket; sub?: CardSubBucket } {
  if (method === 'CASH') return { bucket: 'CASH' }
  if (method === 'CREDIT_CARD' || method === 'DEBIT_CARD') {
    if (isInternational) return { bucket: 'CARD', sub: 'INTERNATIONAL' }
    if (cardBrand === 'AMERICAN_EXPRESS') return { bucket: 'CARD', sub: 'AMEX' }
    return { bucket: 'CARD', sub: method === 'CREDIT_CARD' ? 'CREDIT' : 'DEBIT' }
  }
  return { bucket: 'OTHER' }
}

/**
 * `!!processorData?.isInternational` evaluated in SQL, with JavaScript's
 * truthiness — the rule the per-row breakdown applied before it moved into the
 * database: true / non-zero number / non-empty string / object / array are
 * truthy; false, 0, "", null and a missing key (or a non-object
 * processorData) are not.
 */
const IS_INTERNATIONAL_SQL = Prisma.sql`(CASE jsonb_typeof(p."processorData" -> 'isInternational')
  WHEN 'boolean' THEN (p."processorData" ->> 'isInternational')::boolean
  WHEN 'number' THEN (p."processorData" ->> 'isInternational')::numeric <> 0
  WHEN 'string' THEN (p."processorData" ->> 'isInternational') <> ''
  WHEN 'object' THEN true
  WHEN 'array' THEN true
  ELSE false
END)`

// ============================================================
// Main Service Function
// ============================================================

/** Sumas de un comercio, ya agregadas (con signo: las devoluciones restan de `collected` y `fee`). */
export interface MerchantSums {
  merchantAccountId: string
  collected: number
  fee: number
  txns: number
  refunds: number
  refundCount: number
}

/**
 * Per-merchant-account card breakdown for the reconciliation view, from sums that the caller already aggregated.
 *
 * Carril C (21-nov-2026): `getSalesSummary` takes the sums from the SAME read as the per-method buckets and the statement
 * destinations (`leerMovimientosDelEstado`), so «Por comercio», «Llega a tu banco» and «Te queda» come from the same rows and
 * the same moment of the database: hora real (D93), COMPLETED, the merchant and method filters (D9.2), never a cash payment
 * that carries a merchant (it is in the drawer). Here only the names and the active settlement rules are looked up.
 */
export async function buildMerchantAccountBreakdown(rows: MerchantSums[]): Promise<MerchantAccountBreakdown[]> {
  if (rows.length === 0) return []

  const merchantAccountIds = rows.map(r => r.merchantAccountId)
  const accounts = await prisma.merchantAccount.findMany({
    where: { id: { in: merchantAccountIds } },
    select: {
      id: true,
      displayName: true,
      alias: true,
      angelpayAffiliation: true,
      displayOrder: true,
      provider: { select: { name: true } },
    },
  })
  const byId = new Map(accounts.map(a => [a.id, a]))

  // Active settlement rules per (merchant, card type) — same pattern the Saldo
  // Disponible breakdown uses (`plazosDeHoy`). Lets the
  // UI show "Visa/MC: 1 día hábil · Amex: 3 días hábiles" per merchant.
  const activeConfigs = (await plazosDeHoy(merchantAccountIds)) ?? []
  const rulesByMerchant = new Map<string, Array<{ cardType: TransactionCardType; settlementDays: number }>>()
  for (const cfg of activeConfigs) {
    const list = rulesByMerchant.get(cfg.merchantAccountId) ?? []
    list.push({ cardType: cfg.cardType, settlementDays: cfg.settlementDays })
    rulesByMerchant.set(cfg.merchantAccountId, list)
  }

  return rows
    .map(r => {
      const a = byId.get(r.merchantAccountId)
      const collected = round2(Number(r.collected))
      const fee = round2(Number(r.fee))
      const rules = rulesByMerchant.get(r.merchantAccountId)
      return {
        merchantAccountId: r.merchantAccountId,
        displayName: a?.displayName || a?.alias || 'Comercio',
        provider: a?.provider?.name ?? '',
        affiliation: a?.angelpayAffiliation ?? null,
        collectedOnCard: collected,
        platformFee: fee,
        netToReceive: round2(collected - fee),
        transactionCount: Number(r.txns),
        ...(rules?.length ? { settlementRules: rules } : {}),
        refunds: round2(Number(r.refunds ?? 0)),
        refundCount: Number(r.refundCount ?? 0),
      }
    })
    .sort((x, y) => y.collectedOnCard - x.collectedOnCard)
}

/**
 * Settlement projection (Entrega 2) — "¿cuándo cae el dinero de tarjeta?"
 *
 * Loads the card payments in range, finds the SettlementConfiguration active at
 * each payment's createdAt (matched by effectiveFrom/effectiveTo, NOT just the
 * currently-active row), and projects the settlement date with the same engine
 * Saldo Disponible uses (calculateSettlementDate → business days + MX holidays +
 * cutoff). It then groups by (settlementDate, merchant).
 *
 * Estimate only: a payment with no matching config is skipped (honest "—" — it
 * can't be projected). Cash never enters here (it's immediate). Returns the
 * calendar plus, per merchant, the soonest upcoming settlement date for the
 * breakdown's "Cae" column.
 */
/**
 * Página del recorrido de pagos de la proyección (query-guard 2026-09-18).
 *
 * Este resumen sirve también a la TPV (`GET /mobile/venues/:id/reports/sales-summary`).
 * Medido en producción el 15 y el 18-sep: 2,274 filas por llamada, pedidas desde una
 * terminal en el mostrador. Es hermano de `getSettlementsLandingInWeek` (arreglado el
 * 7-sep) y del calendario del superadmin: mismo motor, mismo patrón de traer-y-proyectar.
 */
const SETTLEMENT_PROJECTION_PAGE_SIZE = 500

function cederElEventLoopProyeccion(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

export async function computeSettlementProjection(
  venueId: string,
  startDate: Date,
  endDate: Date,
  venueTimezone: string,
  merchantAccountId?: string,
  /** Carril C: también lee los cobros sin costo para contarlos como «sin fecha». Sólo el estado de cuenta lo pide (la MCP no). */
  contarSinFecha = false,
): Promise<{
  calendar: SettlementCalendarDay[]
  nextByMerchant: Map<string, { nextDate: string | null; settlementDays: number | null }>
  /** Carril C: por comercio, el neto de los cobros que no se pudieron proyectar (sin costo todavía o sin regla de depósito). */
  unprojectedByMerchant: Map<string, number>
}> {
  // Los mismos cobros que «Por comercio» (hora real y, si hay, sólo el comercio filtrado, D9.2). La fecha de
  // depósito se sigue calculando con `createdAt`. Los que no tienen costo también se leen: no entran al calendario (como antes),
  // pero su neto se cuenta como «sin fecha estimada» en vez de deducirlo restando dos sumas distintas (Codex r1 del carril C, #6).
  // Sólo cobros de terminal que deposita Avoqado (`destinationOf` = terminal): un efectivo con comercio está en el cajón y una
  // devolución por transferencia sólo se registra (Codex r3 #2 y #5).
  const paymentWhere = dondeHoraRealEntre(
    {
      venueId,
      status: 'COMPLETED' as const,
      AND: [
        WHERE_COBRO_DE_TERMINAL_DE_AVOQADO,
        ...(merchantAccountId ? [{ merchantAccountId }] : []),
        // Sin costo no hay fecha: sólo se leen si alguien va a contar ese dinero como «sin fecha» (Codex r5 #5).
        ...(contarSinFecha ? [] : [{ transactionCost: { isNot: null } }]),
      ],
    },
    startDate,
    endDate,
  )

  // Las reglas y los nombres se cargan conforme APARECEN los comercios en cada página, una
  // vez cada uno: antes se pedían de golpe con la lista completa de comercios, que sólo se
  // conocía tras hidratar todos los pagos.
  const configs: ActiveConfig[] = []
  const comerciosCargados = new Set<string>()
  const nameById = new Map<string, string>()

  async function cargarNombresFaltantes(ids: Array<string | null>): Promise<void> {
    const faltantes: string[] = []
    for (const id of ids) {
      if (!id || nameById.has(id)) continue
      nameById.set(id, 'Comercio') // reserva el hueco para no volver a pedirlo
      faltantes.push(id)
    }
    if (faltantes.length === 0) return
    const filas = await prisma.merchantAccount.findMany({
      where: { id: { in: faltantes } },
      select: { id: true, displayName: true, alias: true },
      take: faltantes.length, // uno por id pedido
    })
    for (const a of filas) nameById.set(a.id, a.displayName || a.alias || 'Comercio')
  }

  const todayKey = formatInTimeZone(new Date(), venueTimezone, 'yyyy-MM-dd')

  // dateKey -> merchantId -> accumulator
  const days = new Map<string, Map<string, SettlementCalendarMerchant>>()
  // merchantId -> { dates seen, settlementDays of the matched config }
  const datesByMerchant = new Map<string, { dates: Set<string>; settlementDays: number | null }>()
  const unprojectedByMerchant = new Map<string, number>()

  let cursorId: string | undefined
  while (true) {
    const pagina = await prisma.payment.findMany({
      where: paymentWhere,
      select: {
        id: true,
        amount: true,
        tipAmount: true,
        createdAt: true,
        merchantAccountId: true,
        transactionCost: {
          select: { transactionType: true, venueChargeAmount: true, venueFixedFee: true },
        },
      },
      orderBy: [{ id: 'asc' }], // clave única: sin ella una página puede repetir u omitir filas
      take: SETTLEMENT_PROJECTION_PAGE_SIZE,
      ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
    })
    if (pagina.length === 0) break

    const idsDeLaPagina = pagina.map(p => p.merchantAccountId)
    await cargarReglasFaltantes(idsDeLaPagina, comerciosCargados, configs)
    await cargarNombresFaltantes(idsDeLaPagina)

    for (const p of pagina) {
      const merchantId = p.merchantAccountId
      if (!merchantId) continue

      // configs is ordered effectiveFrom desc, so projectPaymentSettlement's `find`
      // picks the most recent config whose window contains the payment date.
      const projection = projectPaymentSettlement({ ...p, merchantAccountId: merchantId }, configs, venueTimezone)
      if (!projection) {
        // No cost or no matching rule → can't project honestly; out of the calendar, counted as «sin fecha estimada».
        const tc = p.transactionCost
        const bruto = Number(p.amount) + Number(p.tipAmount ?? 0)
        const neto = tc ? proyectarComisionYNeto(bruto, tc.venueChargeAmount, tc.venueFixedFee).net : bruto
        unprojectedByMerchant.set(merchantId, (unprojectedByMerchant.get(merchantId) ?? 0) + neto)
        continue
      }

      const { settlementDateKey: dateKey, commission: fee, net, settlementDays } = projection

      if (!days.has(dateKey)) days.set(dateKey, new Map())
      const merchantsForDay = days.get(dateKey)!
      if (!merchantsForDay.has(merchantId)) {
        merchantsForDay.set(merchantId, {
          merchantAccountId: merchantId,
          displayName: nameById.get(merchantId) ?? 'Comercio',
          platformFee: 0,
          netToReceive: 0,
          transactionCount: 0,
        })
      }
      const slot = merchantsForDay.get(merchantId)!
      slot.platformFee += fee
      slot.netToReceive += net
      slot.transactionCount += 1

      const md = datesByMerchant.get(merchantId)
      if (!md) {
        datesByMerchant.set(merchantId, { dates: new Set([dateKey]), settlementDays })
      } else {
        md.dates.add(dateKey)
        // Only report a rule when it is unambiguous: a merchant whose card types
        // settle differently (e.g. debit 1 day, Amex 3) gets null instead of a
        // last-write-wins value that depends on payment iteration order.
        if (md.settlementDays !== settlementDays) md.settlementDays = null
      }
    }

    // Una página corta es la última: no se pide una consulta de más.
    if (pagina.length < SETTLEMENT_PROJECTION_PAGE_SIZE) break
    cursorId = pagina[pagina.length - 1].id
    await cederElEventLoopProyeccion()
  }

  const calendar: SettlementCalendarDay[] = Array.from(days.entries())
    .map(([date, merchants]) => {
      // Accumulate raw, round once at the output boundary (cents).
      const byMerchant = Array.from(merchants.values())
        .map(m => ({ ...m, platformFee: round2(m.platformFee), netToReceive: round2(m.netToReceive) }))
        .sort((a, b) => b.netToReceive - a.netToReceive)
      const totalNet = round2(byMerchant.reduce((s, m) => s + m.netToReceive, 0))
      const status: SettlementCalendarDay['status'] = date < todayKey ? 'settled' : date === todayKey ? 'pending' : 'projected'
      return { date, status, totalNet, byMerchant }
    })
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))

  // Per merchant: soonest date that is today-or-future; if all are past, the most recent past date.
  const nextByMerchant = new Map<string, { nextDate: string | null; settlementDays: number | null }>()
  for (const [merchantId, { dates, settlementDays }] of datesByMerchant) {
    const sorted = Array.from(dates).sort()
    const upcoming = sorted.filter(d => d >= todayKey)
    const nextDate = upcoming.length > 0 ? upcoming[0] : sorted.length > 0 ? sorted[sorted.length - 1] : null
    nextByMerchant.set(merchantId, { nextDate, settlementDays })
  }

  for (const [id, neto] of unprojectedByMerchant) unprojectedByMerchant.set(id, round2(neto))
  return { calendar, nextByMerchant, unprojectedByMerchant }
}

/**
 * Las cifras de tarjetas de regalo del rango (spec §7), en SQL y en tres lecturas acotadas a agregados:
 * - cargado: renglones con `giftCardId` de cuentas PAGADAS creadas en el rango (misma base de fecha que las ventas brutas);
 * - cancelado: `REFUND` del rango cuya cuenta es de tarjetas y está PAGADA (la parte de venta, sin propina, como lo cargado). Sólo
 *   las pagadas: el abono devuelto de una venta que nunca se pagó no restó nada de lo cargado y no puede dejar la cifra negativa;
 * - pagado con saldo: cobros del tender de sistema del rango, venta + propina, y sus reversos. Sólo de tarjetas VENDIDAS (S8b): la parte
 *   de cada canje que salió de un sobre de saldo a favor (`montoSaldoAFavorSql`) va con las devoluciones a saldo en `storeCreditNet`.
 */
export async function computeGiftCardFigures(
  venueId: string,
  start: Date,
  end: Date,
  merchantAccountId?: string,
): Promise<GiftCardFigures> {
  const porComercioDeOrden = merchantAccountId
    ? Prisma.sql`AND o.id IN (SELECT "orderId" FROM "Payment" WHERE "merchantAccountId" = ${merchantAccountId})`
    : Prisma.empty
  const porComercioDeCobro = merchantAccountId ? Prisma.sql`AND p."merchantAccountId" = ${merchantAccountId}` : Prisma.empty
  const [cargas, cancelaciones, saldo] = await Promise.all([
    prisma.$queryRaw<Array<{ amount: string; count: number }>>`
      SELECT COALESCE(SUM(oi.total), 0)::text AS amount, COUNT(*)::int AS count
      FROM "OrderItem" oi
      JOIN "Order" o ON o.id = oi."orderId"
      WHERE o."venueId" = ${venueId}
        AND o."createdAt" >= ${utcTs(start)}
        AND o."createdAt" <= ${utcTs(end)}
        AND o."paymentStatus" = 'PAID'
        AND oi."giftCardId" IS NOT NULL
        ${porComercioDeOrden}
    `,
    prisma.$queryRaw<Array<{ amount: string }>>`
      SELECT COALESCE(SUM(ABS(p.amount)), 0)::text AS amount
      FROM "Payment" p
      JOIN "Order" o ON o.id = p."orderId"
      WHERE p."venueId" = ${venueId}
        AND p."createdAt" >= ${utcTs(start)}
        AND p."createdAt" <= ${utcTs(end)}
        AND p.type = 'REFUND'
        AND p.status = 'COMPLETED'
        AND o."paymentStatus" = 'PAID'
        AND EXISTS (SELECT 1 FROM "OrderItem" gc_oi WHERE gc_oi."orderId" = p."orderId" AND gc_oi."giftCardId" IS NOT NULL)
        ${porComercioDeCobro}
    `,
    prisma.$queryRaw<
      Array<{ amount: string; count: number; tips: string; reversals: string; storeCreditNet: string; storeCreditCount: number }>
    >`
      SELECT
        COALESCE(SUM(p.amount + p."tipAmount" - sf.monto) FILTER (WHERE t."systemKind" = 'GIFT_CARD' AND p.type IS DISTINCT FROM 'REFUND'), 0)::text AS amount,
        (COUNT(*) FILTER (WHERE t."systemKind" = 'GIFT_CARD' AND p.type IS DISTINCT FROM 'REFUND' AND p.amount + p."tipAmount" > sf.monto))::int AS count,
        COALESCE(SUM(ROUND(p."tipAmount" * (p.amount + p."tipAmount" - sf.monto) / NULLIF(p.amount + p."tipAmount", 0), 2))
          FILTER (WHERE t."systemKind" = 'GIFT_CARD' AND p.type IS DISTINCT FROM 'REFUND'), 0)::text AS tips,
        COALESCE(SUM(ABS(p.amount + p."tipAmount") - sf.monto) FILTER (WHERE t."systemKind" = 'GIFT_CARD' AND p.type = 'REFUND'), 0)::text AS reversals,
        COALESCE(SUM(CASE
          WHEN t."systemKind" = 'STORE_CREDIT' THEN p.amount + p."tipAmount"
          WHEN p.type = 'REFUND' THEN -sf.monto
          ELSE sf.monto END), 0)::text AS "storeCreditNet",
        (COUNT(*) FILTER (WHERE t."systemKind" = 'STORE_CREDIT' OR sf.monto > 0))::int AS "storeCreditCount"
      FROM "Payment" p
      JOIN "VenueTenderType" t ON t."venueId" = p."venueId" AND t.id = p."tenderTypeId"
      CROSS JOIN LATERAL (SELECT ${montoSaldoAFavorSql('p')} AS monto) sf
      WHERE p."venueId" = ${venueId}
        AND p."createdAt" >= ${utcTs(start)}
        AND p."createdAt" <= ${utcTs(end)}
        AND p.status = 'COMPLETED'
        AND t."systemKind" IN ('GIFT_CARD', 'STORE_CREDIT')
        ${porComercioDeCobro}
    `,
  ])
  return {
    loads: round2(Number(cargas[0]?.amount ?? 0)),
    loadsCount: Number(cargas[0]?.count ?? 0),
    loadRefunds: round2(Number(cancelaciones[0]?.amount ?? 0)),
    balancePaid: round2(Number(saldo[0]?.amount ?? 0)),
    balanceCount: Number(saldo[0]?.count ?? 0),
    balanceTips: round2(Number(saldo[0]?.tips ?? 0)),
    balanceReversals: round2(Number(saldo[0]?.reversals ?? 0)),
    storeCreditNet: round2(Number(saldo[0]?.storeCreditNet ?? 0)),
    storeCreditCount: Number(saldo[0]?.storeCreditCount ?? 0),
  }
}

/**
 * Get sales summary for a venue within a date range
 */
export async function getSalesSummary(venueId: string, filters: SalesSummaryFilters): Promise<SalesSummaryResponse> {
  const {
    startDate,
    endDate,
    groupBy = 'none',
    reportType = 'summary',
    timezone = 'America/Mexico_City',
    merchantAccountId,
    paymentMethod,
    cardType,
  } = filters

  // Validate dates
  const parsedStartDate = new Date(startDate)
  const parsedEndDate = new Date(endDate)

  if (isNaN(parsedStartDate.getTime())) {
    throw new BadRequestError(`Invalid startDate: ${startDate}`)
  }
  if (isNaN(parsedEndDate.getTime())) {
    throw new BadRequestError(`Invalid endDate: ${endDate}`)
  }

  // When a payment-method filter is active, order-derived metrics become
  // misleading (a single order can be paid by mixed methods). We compute only
  // payment-derived metrics and return null for grossSales/items/discounts/
  // taxes/deferred — frontend hides those rows.
  const isFiltered = !!paymentMethod
  // D9.1 (21-nov-2026): con un comercio elegido la vista también es «de movimientos», como con un método: una cuenta de $300
  // pagada $100 con el comercio A y $200 en efectivo no es una venta de A de $300. Las métricas de orden van en null y lo cobrado
  // sale de los pagos de ese comercio. Los desgloses por método (estado de cuenta) conservan su compuerta `isFiltered`.
  const vistaDeMovimientos = isFiltered || !!merchantAccountId

  // QR_LEGACY short-circuit. This filter only makes sense for MindForm (the one
  // venue with legacy avo-pwa QR payments). We compute the summary directly from
  // the legacy DB and skip the 8 native queries entirely — the native Payment
  // table has no QR_LEGACY rows, and buildPaymentWhereFilter throws on QR_LEGACY.
  if (paymentMethod === 'QR_LEGACY') {
    // Only MindForm has legacy QR data. Controller already rejects QR_LEGACY
    // for other venues; this is defense-in-depth.
    if (venueId !== MINDFORM_NEW_VENUE_ID) {
      return {
        dateRange: { startDate: parsedStartDate, endDate: parsedEndDate },
        reportType,
        summary: emptySummary(),
        filtered: true,
      }
    }

    let amount = 0
    let tips = 0
    let legacyCount = 0
    // D9.1 (Codex r1 #8): the legacy QR rows have no merchant account, so with a merchant chosen nothing of them belongs to it:
    // not summed, not asked (the statement below still answers, with zeros).
    const paginas = merchantAccountId
      ? { unavailable: false }
      : await forEachLegacyPaymentPage({ startDate: parsedStartDate.toISOString(), endDate: parsedEndDate.toISOString() }, rows => {
          for (const payment of rows) {
            if (payment.status !== 'COMPLETED' || payment.type === 'REFUND') continue
            amount += Number(payment.amount)
            tips += Number(payment.tipAmount)
            legacyCount += 1
          }
        })
    const summary: SalesSummaryMetrics = {
      ...emptySummary(),
      tips,
      totalCollected: amount + tips,
      netProfit: amount,
      transactionCount: legacyCount,
      // D16.2 (Codex r5 #3): también aquí «Cobrado» (cobros aceptados del QR anterior, con propina): sin devoluciones ni comisiones.
      chargedAmount: round2(amount + tips),
    }

    // For a non-summary reportType, build the time-series from legacy alone so
    // the period bars match this legacy-only headline total. Order-derived
    // metrics are null; payment-derived metrics come from the legacy aggregate.
    let byPeriod: TimePeriodMetrics[] | undefined
    // The headline total above is partial if the page walk failed; the period query below can only ADD to the flag.
    let legacyUnavailable = paginas.unavailable
    if ((reportType as string) !== 'summary' && !merchantAccountId) {
      const legacyPeriod = await getLegacyPeriodMetrics(
        parsedStartDate.toISOString(),
        parsedEndDate.toISOString(),
        reportType as LegacyPeriodReportType,
        timezone,
        undefined, // no methodFilter — all legacy
        filters.diaDeNegocio,
      )
      legacyUnavailable ||= legacyPeriod.unavailable
      const legacyRowsByPeriod = legacyPeriod.rows
      const legacyMap = new Map(legacyRowsByPeriod.map(r => [r.periodKey, r]))
      const allPeriods = generateAllPeriods(reportType, filters.diaDeNegocio)
      if (allPeriods.length > 0) {
        // Sum types (hourlySum/dailySum): iterate the fixed 0-23 / 0-6 buckets,
        // filling zeros for periods with no legacy rows.
        byPeriod = allPeriods.map(periodValue => {
          const legacy = legacyMap.get(String(Number(periodValue)))
          return {
            period: formatPeriod(periodValue, reportType, timezone),
            periodLabel: formatPeriodLabel(periodValue, reportType, timezone),
            metrics: legacyOnlyMetrics(legacy?.amount ?? 0, legacy?.tips ?? 0, legacy?.count ?? 0),
          }
        })
      } else {
        // Date types: iterate the legacy period keys (epoch-ms → Date).
        byPeriod = legacyRowsByPeriod.map(r => {
          const periodValue = new Date(Number(r.periodKey))
          return {
            period: formatPeriod(periodValue, reportType, timezone),
            periodLabel: formatPeriodLabel(periodValue, reportType, timezone),
            metrics: legacyOnlyMetrics(r.amount, r.tips, r.count),
          }
        })
      }
    }

    // Carril C: con el desglose pedido (exporte / MCP), el estado del periodo de ese filtro también: todo es «otros» (esos cobros
    // no tienen comercio ni los deposita Avoqado). Sin esto, `sections=statement` salía vacío con dinero encontrado (Codex r4 #4).
    const vacio = (): MoneyDestination => ({
      collected: 0,
      refunds: 0,
      refundCount: 0,
      platformFee: 0,
      netToReceive: 0,
      transactionCount: 0,
    })
    const legado = round2(amount + tips)
    const estadoLegado: StatementDestinations | undefined = filters.includeMerchantBreakdown
      ? {
          drawer: vacio(),
          terminal: vacio(),
          online: vacio(),
          // Con un comercio elegido, nada: esos cobros no tienen comercio (como en la ruta normal; Codex r5 #1).
          other: merchantAccountId ? vacio() : { ...vacio(), collected: legado, netToReceive: legado, transactionCount: legacyCount },
          tenderCommissions: 0,
        }
      : undefined
    return {
      dateRange: { startDate: parsedStartDate, endDate: parsedEndDate },
      reportType,
      summary,
      byPeriod,
      ...(estadoLegado ? { byMerchantAccount: [], statementDestinations: estadoLegado } : {}),
      filtered: true,
      ...(legacyUnavailable ? { legacyUnavailable: true as const } : {}),
    }
  }

  const paymentWhereFilter = buildPaymentWhereFilter(paymentMethod, cardType)
  // D9.1 (Codex r1 #7): la TPV guarda el comercio del serial también en un cobro en EFECTIVO; ese dinero no es de ese comercio.
  // Un solo `AND` con las piezas: el filtro de tarjeta trae su propio `AND` y un spread lo pisaría.
  const filtrosDePago: Prisma.PaymentWhereInput[] = [
    ...(merchantAccountId ? [{ merchantAccountId }, NOT_DRAWER_CASH_WHERE] : []),
    ...(paymentMethod ? [paymentWhereFilter] : []),
  ]
  const paymentLevelFilter: Prisma.PaymentWhereInput = filtrosDePago.length > 0 ? { AND: filtrosDePago } : {}
  // El gemelo en SQL del filtro de comercio, para las consultas crudas (parámetro $4).
  const merchantSqlClause = merchantAccountId ? ` AND p."merchantAccountId" = $4 AND NOT ${sqlEsEfectivoDelCajon('p')}` : ''

  logger.info('Calculating sales summary', { venueId, startDate, endDate, groupBy, merchantAccountId, paymentMethod, cardType })

  // Base date filter. Orders and payments are filtered by their REAL time (D93, «B» like Square): the device time of a sale made
  // without internet (`clientCreatedAt`) or, if none, its arrival (`createdAt`). `enElRango` wraps the caller's where in an AND, so
  // it never collides with its own OR/AND keys (card-type filters). Commissions keep their own `createdAt` (`dateFilter`).
  const dateFilter = {
    createdAt: {
      gte: parsedStartDate,
      lte: parsedEndDate,
    },
  }
  const enElRango = <W extends object>(where: W) => dondeHoraRealEntre(where, parsedStartDate, parsedEndDate)

  // Payment-level merchant filter for the by-method breakdowns below (which keep their own gate). D9.1 (Codex r2 #6): never the
  // cash a TPV stamped with the merchant of its serial — same pieces as `filtrosDePago`, to go inside each `AND`.
  const filtroDeComercio: Prisma.PaymentWhereInput[] = merchantAccountId ? [{ merchantAccountId }, NOT_DRAWER_CASH_WHERE] : []

  // Kick off the filtered payment-volume query in parallel with the rest of
  // the core-metric awaits below. We need this number only when deriving
  // totalCollected/netProfit under a filter; awaiting at the derived-metrics
  // block lets the other 8 queries run concurrently with this one.
  // D16.2 (carril F, Codex r5 #5): el volumen y lo cobrado de la vista salen de UNA lectura (agrupada por tipo): «Cobrado» y el
  // volumen con que se arma «Neto cobrado» no pueden ver momentos distintos de la base. `type` puede ser NULL en cobros viejos.
  const movimientosDeLaVistaPromise: Promise<{ volumen: number; cobrado: number } | null> = vistaDeMovimientos
    ? prisma.payment
        .groupBy({
          by: ['type'],
          where: enElRango({ venueId, status: 'COMPLETED' as const, ...paymentLevelFilter }),
          _sum: { amount: true, tipAmount: true },
        })
        .then(grupos => ({
          volumen: grupos.reduce((s, g) => s + Number(g._sum.amount || 0), 0),
          // Los cobros de la vista sin devoluciones, con propina.
          cobrado: round2(
            grupos.filter(g => g.type !== 'REFUND').reduce((s, g) => s + Number(g._sum.amount || 0) + Number(g._sum.tipAmount || 0), 0),
          ),
        }))
    : Promise.resolve(null)

  // ============================================================
  // Calculate Core Metrics
  // ============================================================

  // 1. Gross Sales, service charges, taxes, Discounts and the hidden giveaways — ONE statement, ONE snapshot.
  // Skipped in the movement view (payment-method or merchant filter) — orders can't be honestly split per bucket.
  //
  // D6 (base de caja, founder 15-sep-2026): only accounts that are a SALE — an account (`sqlEsCuenta`: not cancelled or deleted,
  // and a PENDING one only once someone opened it with something inside), collected (`sqlCuentaCobrada`), and not a gift-card
  // sale. An open or half-paid account goes to «Sin cobrar» (query 4).
  // D2: `serviceChargeAmount` is taxable revenue that adds to the account total (`computeStoredOrderTotal`), never inside the
  // subtotal: it is its own sum and grossSales = items + serviceCosts.
  //
  // Discounts are the EFFECTIVE merchandise discount PER ORDER, LEAST(discountAmount, subtotal): since B2/B2c the header is
  // the Σ of the discount rows WITHOUT a cap (a cortesía on top of an account-level fixed discount leaves it above the
  // subtotal); charging caps the merchandise at 0 (`computeStoredOrderTotal`), so subtracting the nominal header turned a $0
  // account into a negative sale (Codex B2c r1, P2). The cap goes INSIDE the SUM: capping the period total would let one
  // order's excess eat another order's sales.
  // 🔴 The gross and the discount MUST come from the same statement (Codex B2c r2): read in two queries, a sale saved between
  // them counted its discount but not its gross ($100 + an interleaved $200 − $150 ⇒ net −$50).
  //
  // 1b. The hidden giveaways (Square-style Discounts & Comps), in the SAME statement and over the SAME accounts. Promotion lines
  // and mobile/TABLE_SERVICE cortesías follow the NET convention: their giveaway is in neither Order.subtotal nor
  // Order.discountAmount, so the report showed a $200-catalog combo sold at $99 as $99 gross / $0 discounts. Cobrar cortesías
  // are excluded by total=0 (they already create an OrderDiscount COMP row — counting them here would double-count). Same
  // lateral sums as the period query, so the bars keep summing to the headline.
  //
  // 🔴 «Sin cobrar» (query 4 de antes) sale del MISMO enunciado (Codex r2 #3): leídos en dos, una mesa liquidada entre las dos
  // lecturas salía abierta en la primera y pagada en la segunda, y desaparecía de las dos. Una cuenta abierta que sus cobros ya
  // cubren es venta y no está «Sin cobrar» (Codex r2 #5: la misma bandera para las dos, sin tolerancias distintas).
  const grossSalesResult = !vistaDeMovimientos
    ? await prisma
        .$queryRawUnsafe<
          Array<{
            subtotal: Prisma.Decimal | null
            service: Prisma.Decimal | null
            tax: Prisma.Decimal | null
            discounts: Prisma.Decimal | null
            promo_discount_cents: Prisma.Decimal | null
            comp_given_away: Prisma.Decimal | null
            deferred: Prisma.Decimal | null
            unpaid: Prisma.Decimal | null
            cuentas: number | null
            ventas: number | null
            prepayment_applied: Prisma.Decimal | null
            abono_aplicado: Prisma.Decimal | null
            abono_comision: Prisma.Decimal | null
            abono_terceros: Prisma.Decimal | null
          }>
        >(
          `
      SELECT SUM(subtotal + ${sqlImpuestoQueSeCobraAparte()}) FILTER (WHERE cuenta.es_venta) AS subtotal,
             SUM(${sqlCargosDeLaCuenta('"Order"')}) FILTER (WHERE cuenta.es_venta) AS service,
             SUM("taxAmount") FILTER (WHERE cuenta.es_venta) AS tax,
             SUM(LEAST("discountAmount", subtotal)) FILTER (WHERE cuenta.es_venta) AS discounts,
             SUM(promo."discount_cents") FILTER (WHERE cuenta.es_venta) AS promo_discount_cents,
             SUM(comp."given_away") FILTER (WHERE cuenta.es_venta) AS comp_given_away,
             SUM("remainingBalance") FILTER (WHERE cuenta.abierta) AS deferred,
             SUM(cuenta.falta) FILTER (WHERE cuenta.abierta AND NOT cuenta.es_venta) AS unpaid,
             (COUNT(*) FILTER (WHERE cuenta.abierta AND NOT cuenta.es_venta AND cuenta.falta > 0.005))::int AS cuentas,
             (COUNT(*) FILTER (WHERE cuenta.es_venta))::int AS ventas,
             SUM(anticipo.aplicado) FILTER (WHERE cuenta.es_venta) AS prepayment_applied,
             SUM(abono.aplicado) FILTER (WHERE cuenta.es_venta) AS abono_aplicado,
             SUM(abono.comision) FILTER (WHERE cuenta.es_venta) AS abono_comision,
             SUM(abono.terceros) FILTER (WHERE cuenta.es_venta) AS abono_terceros
      FROM "Order"
      ${sqlLateralDeLaCuenta('"Order"')}
      LEFT JOIN LATERAL (
        SELECT SUM("discountCents") AS discount_cents FROM "OrderPromotion" WHERE "orderId" = "Order".id
      ) promo ON TRUE
      LEFT JOIN LATERAL (
        SELECT SUM("discountAmount") AS given_away FROM "OrderItem" WHERE "orderId" = "Order".id AND "isCortesia" = TRUE AND total = 0
      ) comp ON TRUE
      ${SQL_LATERAL_DEL_ANTICIPO}
      ${sqlLateralDelAbono(timezone)}
      WHERE "venueId" = $1
        AND ${sqlRangoHoraReal('"Order"', utcTsParam(2), utcTsParam(3))}
        -- B3 (hz:fefa11b6:D19): sólo el prefiltro barato; quién es cuenta (también la mesa abierta de la TPV, PENDING, que antes se
        -- tomaba por borrador) lo dicen las banderas de cuenta (sqlLateralDeLaCuenta).
        AND "Order".status NOT IN ('CANCELLED', 'DELETED')
        AND ${sqlOrdenSinTarjetasTexto('"Order".id')}
    `,
          venueId,
          parsedStartDate,
          parsedEndDate,
        )
        .then(rows => ({
          subtotal: Number(rows[0]?.subtotal ?? 0),
          serviceCosts: Number(rows[0]?.service ?? 0),
          taxAmount: Number(rows[0]?.tax ?? 0),
          discounts: Number(rows[0]?.discounts ?? 0),
          promoDiscountCents: Number(rows[0]?.promo_discount_cents ?? 0),
          hiddenCompPesos: Number(rows[0]?.comp_given_away ?? 0),
          deferred: Number(rows[0]?.deferred ?? 0),
          unpaid: Number(rows[0]?.unpaid ?? 0),
          cuentas: Number(rows[0]?.cuentas ?? 0),
          ventas: Number(rows[0]?.ventas ?? 0),
          prepaymentApplied: Number(rows[0]?.prepayment_applied ?? 0),
          abonoAplicado: Number(rows[0]?.abono_aplicado ?? 0),
          abonoComision: Number(rows[0]?.abono_comision ?? 0),
          abonoTerceros: Number(rows[0]?.abono_terceros ?? 0),
        }))
    : null

  // 2. Items - Using Order.subtotal (more reliable than OrderItem aggregation
  // because some orders synced from POS don't have OrderItem records)
  // NOTE: items = grossSalesResult.subtotal (already queried above)
  const promoDiscountCents = grossSalesResult?.promoDiscountCents ?? 0
  const hiddenCompPesos = grossSalesResult?.hiddenCompPesos ?? 0

  // 3. Refunds — sum of refund Payments (type=REFUND, status=COMPLETED).
  // The legacy query filtered `status='REFUNDED'` which matched a handful of
  // pre-sprint hack records (original Payments flipped to status=REFUNDED with
  // a negative amount) and missed every real refund since the 2026-04 refund
  // sprint, which creates Payments with type=REFUND, status=COMPLETED, negative
  // amount and negative tipAmount (post-2026-04-19 tip split fix).
  const refundsResult = await prisma.payment.aggregate({
    where: enElRango({
      venueId,
      type: 'REFUND' as const,
      // hz:2949dded:D2: sólo lo que de verdad salió, en las dos vistas. Un reembolso anulado conserva su importe y queda FAILED.
      status: 'COMPLETED' as const,
      // hz:fa9494ad:D14 (Codex c2 #5): el reverso de «Deshacer llegada» no devuelve dinero; si la cuenta se reabre, no es devolución.
      // hz:2949dded:D1: en la vista de ventas, sin el ajuste de la app de reparto, que ya bajó la cuenta.
      AND: [...filtrosDePago, WHERE_PAYMENT_IS_NOT_RESERVATION_PREPAYMENT, ...(vistaDeMovimientos ? [] : [WHERE_NO_ES_AJUSTE_DE_LA_APP])],
      // Tarjetas de regalo: la cancelación de una venta de tarjetas no es devolución de mercancía (resta de «tarjetas cargadas»).
      // El REFUND de un cobro con saldo SÍ se queda: devuelve mercancía.
      // Codex r3 #1 (pedidos en línea): la devolución de una cuenta que NO cuenta como venta (cancelada o borrada) tampoco se
      // resta, igual que su venta no se suma arriba. Sin esto, devolver un pedido rechazado que el negocio había cobrado a mano en
      // su Stripe dejaba las ventas netas en −$250. Codex r4 H5: sólo sin filtro de método; filtrada, la vista es de movimientos
      // (ventas netas nulas, cobrado = suma con signo) y la devolución que sí salió se ve.
      // Codex r2 #7: en la vista de movimientos (método o comercio) TODA devolución que salió, también la cancelación de una venta de
      // tarjetas de regalo: «Total cobrado» ahí ya la resta (suma con signo) y sin esto «Devoluciones» no la explicaba.
      ...(vistaDeMovimientos
        ? {}
        : {
            order: {
              ...WHERE_ORDEN_SIN_TARJETAS,
              status: { notIn: ['CANCELLED', 'DELETED'] as Array<'CANCELLED' | 'DELETED'> },
            },
          }),
    }),
    _sum: {
      amount: true,
      tipAmount: true,
      // D6 (Codex r1 #2): lo que una devolución de un ABONO volvió a deber (D19). No devuelve mercancía: la cuenta sigue abierta y
      // lo debe en «Sin cobrar». En la vista de ventas no se resta (antes: $100 abonados $40 y devueltos ⇒ −$40 de venta neta).
      reopenedAmount: true,
    },
    _count: true,
  })

  // 4. Las cuentas abiertas («Ventas diferidas» y, D6, «Sin cobrar») salen del enunciado 1 (Codex r2 #3).
  const openAccountsResult = grossSalesResult

  // 5. Tips - From completed payments (more accurate than order tips)
  // D6 (Codex r4 #1): en la vista de ventas, sin los cobros de una cuenta abierta que todavía no es venta (un abono): su propina,
  // su comisión y su transacción entran cuando la cuenta se cobra completa, igual que su venta. Ahí, propinas y transacciones salen
  // de un solo enunciado en SQL (el predicado no cabe en Prisma); en la vista de movimientos, como siempre.
  const cobrosDeVentas = !vistaDeMovimientos
    ? await prisma
        .$queryRawUnsafe<Array<{ tips: Prisma.Decimal | null; cash_rounding: Prisma.Decimal | null; cobros: number | null }>>(
          `
    SELECT SUM(p."tipAmount") AS tips,
           SUM(p."cashRoundingAmount") AS cash_rounding,
           (COUNT(*) FILTER (WHERE p.type IS DISTINCT FROM 'REFUND' AND ${sqlOrdenSinTarjetasTexto('p."orderId"')}
             AND ${sqlPaymentIsNotReservationPrepayment('p').sql}))::int AS cobros
    FROM "Payment" p
    WHERE p."venueId" = $1
      AND ${sqlRangoHoraReal('p', utcTsParam(2), utcTsParam(3))}
      AND p."status" = 'COMPLETED'
      AND NOT ${sqlCobroDeCuentaSinCobrar('p', timezone)}
  `,
          venueId,
          parsedStartDate,
          parsedEndDate,
        )
        .then(rows => ({
          tips: Number(rows[0]?.tips ?? 0),
          cashRounding: Number(rows[0]?.cash_rounding ?? 0),
          cobros: Number(rows[0]?.cobros ?? 0),
        }))
    : null
  const tipsResult = vistaDeMovimientos
    ? await prisma.payment.aggregate({
        where: enElRango({
          venueId,
          status: 'COMPLETED' as const,
          ...paymentLevelFilter,
        }),
        _sum: {
          tipAmount: true,
          // Redondeo de efectivo: los mismos cobros que las propinas de la vista.
          cashRoundingAmount: true,
        },
      })
    : null

  // 6. Platform Fees (Avoqado fees) - From TransactionCost.venueChargeAmount
  // (joined via Payment because TransactionCost has no venueId column).
  // VenueTransaction.feeAmount is currently not synced from TransactionCost,
  // so reading the canonical value from TransactionCost avoids reporting $0.
  // The payment-method clause is appended as a SQL fragment from
  // buildPaymentSqlClause — only enum-derived literals (CASH/CREDIT_CARD/etc),
  // never user-supplied strings, so it is safe to concatenate.
  const platformFeesSqlClause = buildPaymentSqlClause(paymentMethod, cardType, 'p')
  const platformFeesMerchantClause = merchantSqlClause
  // Codex r4 H1: un cobro sin TransactionCost (Stripe de pedidos en línea, ligas) trae su comisión en `Payment.feeAmount`; las filas de
  // costo de siempre se conservan todas (cualquier estado del pago), y sólo se agregan los cobros COMPLETED sin costo.
  const platformFeesQuery = `
    SELECT COALESCE(SUM(${SQL_COMISION_DEL_COBRO}), 0)::float AS sum_fee
    FROM "Payment" p
    LEFT JOIN "TransactionCost" tc ON tc."paymentId" = p.id
    WHERE p."venueId" = $1
      AND ${sqlRangoHoraReal('p', utcTsParam(2), utcTsParam(3))}
      AND (tc."id" IS NOT NULL OR p."status" = 'COMPLETED')
      ${vistaDeMovimientos ? '' : `AND NOT ${sqlCobroDeCuentaSinCobrar('p', timezone)}`}
      ${platformFeesMerchantClause}
      ${platformFeesSqlClause}
  `
  const platformFeesParams: Array<string | Date> = merchantAccountId
    ? [venueId, parsedStartDate, parsedEndDate, merchantAccountId]
    : [venueId, parsedStartDate, parsedEndDate]
  const platformFeesRows = await prisma.$queryRawUnsafe<Array<{ sum_fee: number }>>(platformFeesQuery, ...platformFeesParams)

  // 7. Staff Commissions (paid to employees) - From CommissionCalculation
  // CommissionCalculation has paymentId → Payment.merchantAccountId for filtering
  const hasPaymentFilter = vistaDeMovimientos
  const staffCommissionsResult = filters.skipStaffCommissions
    ? null
    : await prisma.commissionCalculation.aggregate({
        where: {
          venueId,
          createdAt: dateFilter.createdAt,
          status: { not: 'VOIDED' },
          // Carril C2: las comisiones del personal cuentan también las ventas pagadas con saldo (ver `OpcionesDelFiltroDeMetodo`).
          // D9.1: con comercio, sin el efectivo del cajón que la terminal guardó con ese comercio (como el resto de la vista).
          ...(hasPaymentFilter
            ? {
                payment: {
                  AND: [
                    ...(merchantAccountId ? [{ merchantAccountId }, NOT_DRAWER_CASH_WHERE] : []),
                    ...(paymentMethod ? [buildPaymentWhereFilter(paymentMethod, cardType, { incluirMediosDeSistema: true })] : []),
                  ],
                },
              }
            : {}),
        },
        _sum: {
          netCommission: true,
        },
      })

  // 8. Transaction Count - Completed CHARGES
  // Tarjetas de regalo (B5 r1, M-2): sin filtro de método, los cobros se cuentan como las ventas brutas, sin los de cuentas de
  // tarjetas (lo pagado con saldo SÍ cuenta). Con filtro es la vista de dinero y no se toca.
  // D10.1 (21-nov-2026): una devolución también es COMPLETED, pero no es una transacción de venta: «Ventas brutas $100 · 2
  // transacciones» con un cobro y una devolución. Se cuentan cobros; las devoluciones llevan su conteo aparte (`refundCount`).
  // NULL-safe: un cobro viejo con `type` NULL sí cuenta (Prisma `not` sola deja fuera los NULL).
  const transactionCountResult = cobrosDeVentas
    ? cobrosDeVentas.cobros
    : await prisma.payment.count({
        where: enElRango({
          venueId,
          status: 'COMPLETED' as const,
          AND: [...filtrosDePago, { OR: [{ type: null }, { type: { not: 'REFUND' as const } }] }],
        }),
      })

  // 9. D1 · Comisiones de terceros (Rappi, Uber Eats, DiDi y los tipos de pago propios con comisión): la congelada en cada cobro, con
  // signo (el ajuste del proveedor la regresa en negativo; una devolución manual no hereda comisión). Aparte de las de Avoqado: en
  // ese carril `feeAmount` es 0, así que no hay doble resta. Vista de ventas: sólo la de cobros de cuentas que son venta.
  const tenderCommissionsRows = await prisma.$queryRawUnsafe<Array<{ total: Prisma.Decimal | null }>>(
    `
    SELECT SUM(${sqlComisionDeTerceros('p', vistaDeMovimientos, timezone)}) AS total
    FROM "Payment" p
    WHERE p."venueId" = $1
      AND ${sqlRangoHoraReal('p', utcTsParam(2), utcTsParam(3))}
      AND p."status" = 'COMPLETED'
      AND p."tenderCommissionAmount" IS NOT NULL
      ${merchantSqlClause}
      ${platformFeesSqlClause}
  `,
    ...platformFeesParams,
  )

  // ============================================================
  // Calculate Derived Metrics
  // ============================================================

  // Order-derived metrics — null when filtering by paymentMethod/cardType so
  // the frontend hides the rows rather than showing meaningless values.
  // Gross Sales = Item subtotals (Order.subtotal) + service costs
  // Does NOT include taxes or tips (those are shown separately)
  // This follows standard accounting where taxes are pass-through, not revenue
  // Square-style: gross shows the catalog price and the giveaway shows in
  // Discounts — folding the SAME amount into both keeps netSales untouched.
  const { grossSales, items, discounts } = foldGiveawaysIntoSummary(
    {
      grossSales: grossSalesResult ? grossSalesResult.subtotal + grossSalesResult.serviceCosts : null,
      items: grossSalesResult ? grossSalesResult.subtotal : null,
      discounts: grossSalesResult ? grossSalesResult.discounts : null,
    },
    promoDiscountCents,
    hiddenCompPesos,
  )
  const taxes = grossSalesResult ? grossSalesResult.taxAmount : null
  const deferredSales = openAccountsResult ? openAccountsResult.deferred : null
  const unpaidSales = openAccountsResult ? round2(openAccountsResult.unpaid) : null
  const unpaidOrders = openAccountsResult ? openAccountsResult.cuentas : null
  // D2: los cargos de las mismas cuentas (`sqlCargosDeLaCuenta`: por servicio y los de un pedido de app). Ya están dentro de `grossSales`.
  const serviceCosts = grossSalesResult ? grossSalesResult.serviceCosts : null

  // Payment-derived metrics — always computed (filter or not).
  // Refund amounts are stored negative on Payment.amount/tipAmount; abs so downstream consumers treat "refunds" as a positive magnitude.
  // hz:nube0000:naa0573a (30-dic-2026): en la vista de ventas, sólo la VENTA devuelta. La propina devuelta ya baja `tips` (los REFUND van
  // en negativo ahí) y nunca estuvo en las ventas brutas: sumarla aquí la restaba dos veces de `totalCollected` y una de `netSales`.
  // En la vista de movimientos sí va: `chargedAmount` trae propina y Cobrado − Reembolsos − comisiones = Neto cobrado.
  // D6 (Codex r1 #2): en la vista de ventas, la parte de una devolución que sólo regresó un ABONO (y volvió a deberse) no es
  // devolución de venta. En la vista de movimientos sí: ese dinero salió.
  // hz:89d0c1e8:D2: ni la que sólo regresó lo cobrado de más (`sqlDevueltoDeLoCobradoDeMas`): la venta buena se queda.
  // Codex r4 #2: en la vista de ventas no cuentan las devoluciones que sólo regresaron un abono, las de sólo propina (`amount` 0) ni
  // las de lo cobrado de más: su importe tampoco cuenta. La misma población que `refundsResult`: sin el reverso de «Deshacer llegada»
  // (hz:fa9494ad:D14, Codex c4 #1) y sin el ajuste de la app (hz:2949dded:D1), que no están ahí y no hay que restar.
  // Encargos: ni lo devuelto de un abono antes de su venta, completo: ése se resta en «Abonos de encargos».
  const [sinVenta] = vistaDeMovimientos
    ? []
    : await prisma.$queryRawUnsafe<Array<{ de_mas: Prisma.Decimal | null; devoluciones: number | null }>>(
        `
    SELECT SUM(d.de_mas) AS de_mas,
           (COUNT(*) FILTER (WHERE p."reopenedAmount" > 0 OR ABS(p.amount) = d.de_mas))::int AS devoluciones
    FROM "Payment" p
    JOIN "Order" o ON o.id = p."orderId"
    CROSS JOIN LATERAL (SELECT (CASE WHEN ${sqlAdelantado('p', 'o', timezone)} THEN ABS(p.amount) - COALESCE(p."reopenedAmount", 0)
      ELSE ${sqlDevueltoDeLoCobradoDeMas('p')} END) AS de_mas OFFSET 0) d
    WHERE p."venueId" = $1
      AND ${sqlRangoHoraReal('p', utcTsParam(2), utcTsParam(3))}
      AND p.type = 'REFUND'
      AND p.status = 'COMPLETED'
      AND o.status NOT IN ('CANCELLED', 'DELETED')
      AND ${sqlOrdenSinTarjetasTexto('p."orderId"')}
      AND ${sqlPaymentIsNotReservationPrepayment('p').sql}
      AND ${sqlNoEsAjusteDeLaApp('p').sql}
  `,
        venueId,
        parsedStartDate,
        parsedEndDate,
      )
  const refunds = vistaDeMovimientos
    ? Math.abs(Number(refundsResult._sum.amount || 0) + Number(refundsResult._sum.tipAmount || 0))
    : Math.max(
        0,
        Math.abs(Number(refundsResult._sum.amount || 0)) - Number(refundsResult._sum.reopenedAmount || 0) - Number(sinVenta?.de_mas ?? 0),
      )
  const refundCount = Math.max(0, Number(refundsResult._count || 0) - Number(sinVenta?.devoluciones ?? 0))
  const tips = cobrosDeVentas ? cobrosDeVentas.tips : Number(tipsResult?._sum.tipAmount || 0)
  // Redondeo de efectivo: de los MISMOS cobros que las propinas (hora real, filtros y, en la vista de ventas, sin abonos de una cuenta
  // abierta), así las barras por periodo suman la cabecera. Aparte de las ventas: no las mueve.
  const cashRounding = round2(cobrosDeVentas ? cobrosDeVentas.cashRounding : Number(tipsResult?._sum.cashRoundingAmount || 0))
  const platformFees = Number(platformFeesRows[0]?.sum_fee || 0) + (grossSalesResult?.abonoComision ?? 0)
  const tenderCommissions = round2(Number(tenderCommissionsRows[0]?.total ?? 0) + (grossSalesResult?.abonoTerceros ?? 0))
  const staffCommissions = Number(staffCommissionsResult?._sum.netCommission || 0)

  // Net Sales = Gross Sales - Discounts - Refunds (null when filtered)
  const netSales = grossSales !== null && discounts !== null ? grossSales - discounts - refunds : null

  // Under filter, derive totalCollected and netProfit from filtered payment
  // volume directly (Payment.amount sum) rather than from netSales. The
  // promise was kicked off near the top of the function so it runs in
  // parallel with the other core-metric queries.
  const movimientosDeLaVista = await movimientosDeLaVistaPromise
  const paymentVolumeForFiltered = movimientosDeLaVista?.volumen ?? 0
  const cobradoEnLaVista = movimientosDeLaVista?.cobrado ?? null

  // Total Collected = Net Sales + Tips - Platform Fees - Third-party fees (D1)
  // Mexico model: taxes are already included in prices, NOT added on top
  // This represents the actual cash flow (money in account after platform fees)
  // hz:fa9494ad:D14: «Pagado en línea» es venta pero no dinero del rango; la vista de movimientos ya no lo trae (WHERE_ES_DINERO).
  const reservationPrepaymentsApplied = round2(grossSalesResult?.prepaymentApplied ?? 0)
  const workOrderPaymentsApplied = round2(grossSalesResult?.abonoAplicado ?? 0)
  const totalCollected = vistaDeMovimientos
    ? paymentVolumeForFiltered + tips - platformFees - tenderCommissions
    : netSales !== null
      ? netSales + tips - platformFees - tenderCommissions - reservationPrepaymentsApplied - workOrderPaymentsApplied
      : 0

  // Net Profit = Net Sales - Platform Fees - Third-party fees - Staff Commissions
  // This is the true profit after all costs to the venue
  // Note: Tips are NOT subtracted here because they are pass-through to employees
  const netProfit = vistaDeMovimientos
    ? paymentVolumeForFiltered - platformFees - tenderCommissions - staffCommissions
    : netSales !== null
      ? netSales - platformFees - tenderCommissions - staffCommissions
      : 0

  const summary: SalesSummaryMetrics = {
    grossSales,
    items,
    serviceCosts,
    discounts,
    refunds,
    netSales,
    deferredSales,
    taxes,
    tips,
    platformFees,
    staffCommissions,
    commissions: platformFees, // Legacy field for backwards compatibility
    totalCollected,
    netProfit,
    transactionCount: transactionCountResult,
    orderCount: grossSalesResult?.ventas ?? null,
    unpaidSales,
    unpaidOrders,
    tenderCommissions,
    refundCount,
    cashRounding,
    ...(cobradoEnLaVista !== null ? { chargedAmount: cobradoEnLaVista } : {}),
    ...(grossSalesResult ? { reservationPrepaymentsApplied, workOrderPaymentsApplied } : {}),
  }

  // ⚠️ MindForm legacy QR bridge. Mirrors the gate in
  // payment.dashboard.service.ts and mergedPayments.service.ts.
  // DELETE this block when the native QR module ships — search the repo for
  // MINDFORM_NEW_VENUE_ID (and sumsLegacyQrPayments) to find every gate.
  let legacyAggregate: { amount: number; tips: number; count: number } | null = null
  // D15: true when ANY legacy read of this report could not answer (the page walk here, the period query below).
  let legacyUnavailable = false
  // A filter that admits NO legacy row (OTHER, CARD → DEBIT / AMEX / INTERNATIONAL) never asks the bridge: nothing of it can
  // be part of that total, so its outage cannot make the total incomplete either. Asking anyway copied the bridge failure
  // into a total it does not feed — a false "may be incomplete" (Codex r2 #2). Same gate as the period query below.
  // D9.1 (21-nov): with a merchant chosen nothing of the legacy QR belongs to it (it has no merchant account): not summed, not asked.
  if (sumsLegacyQrPayments(venueId) && legacyAdmission(paymentMethod, cardType).include && !merchantAccountId && !filters.skipLegacyQr) {
    legacyAggregate = { amount: 0, tips: 0, count: 0 }
    const paginas = await forEachLegacyPaymentPage(
      { startDate: parsedStartDate.toISOString(), endDate: parsedEndDate.toISOString() },
      rows => {
        for (const payment of rows) {
          if (payment.status !== 'COMPLETED' || payment.type === 'REFUND') continue
          if (!legacyMatchesFilter(payment.method, paymentMethod, cardType)) continue
          legacyAggregate!.amount += Number(payment.amount)
          legacyAggregate!.tips += Number(payment.tipAmount)
          legacyAggregate!.count += 1
        }
      },
    )
    legacyUnavailable = paginas.unavailable

    if (legacyAggregate.count > 0) {
      // Payment-derived totals always include matching legacy volume.
      summary.tips += legacyAggregate.tips
      summary.transactionCount += legacyAggregate.count
      summary.totalCollected += legacyAggregate.amount + legacyAggregate.tips
      summary.netProfit += legacyAggregate.amount
      // D16.2: lo cobrado de la vista también trae el QR anterior (cobros aceptados, con propina), para que la cuenta siga cerrando.
      if (summary.chargedAmount !== undefined)
        summary.chargedAmount = round2(summary.chargedAmount + legacyAggregate.amount + legacyAggregate.tips)

      // Order-derived totals only when NOT filtered (legacy sold real food,
      // so grossSales/netSales should include it on the unfiltered view).
      if (!vistaDeMovimientos) {
        summary.grossSales = (summary.grossSales ?? 0) + legacyAggregate.amount
        summary.items = (summary.items ?? 0) + legacyAggregate.amount
        summary.netSales = (summary.netSales ?? 0) + legacyAggregate.amount
        summary.orderCount = (summary.orderCount ?? 0) + legacyAggregate.count
      }
    }
  }

  // ============================================================
  // Tarjetas de regalo (spec §7): «tarjetas cargadas» y «pagado con saldo», aparte de la mercancía. Sólo sin filtro de método.
  // ============================================================
  const tarjetas = !isFiltered ? await computeGiftCardFigures(venueId, parsedStartDate, parsedEndDate, merchantAccountId) : null
  // D9.1: en la vista de movimientos (también con comercio) la cabecera no lleva cifras de orden; «Total cobrado» ahí SÍ trae el
  // dinero de una venta de tarjetas, así que el renglón «cargadas (no es venta)» se contradiría. Los desgloses de abajo las siguen usando.
  if (tarjetas && !vistaDeMovimientos) {
    summary.giftCardLoads = round2(tarjetas.loads - tarjetas.loadRefunds)
    summary.giftCardLoadsCount = tarjetas.loadsCount
    summary.paidWithGiftCardBalance = round2(tarjetas.balancePaid - tarjetas.balanceReversals)
  }

  // Carril G · D5: paquetes en línea y depósitos de reservas, aparte de las ventas (no crean cuenta ni cobro). Como las tarjetas
  // cargadas, sólo en la vista de ventas: en la de movimientos la cabecera son cobros de un método o comercio, y éstos no lo son.
  if (filters.includePrepaid && !vistaDeMovimientos) {
    const deEncargos = (await encargosDelPeriodo([venueId], timezone, parsedStartDate, parsedEndDate)).get(venueId)!
    Object.assign(summary, await computePrepaidOutsideSales(venueId, parsedStartDate, parsedEndDate), {
      workOrderPayments: deEncargos.abonos,
      workOrderPaymentsCount: deEncargos.abonosNumero,
      workOrderPaymentsRefunded: deEncargos.abonosDevueltos,
    })
  }

  // ============================================================
  // Payment Method Breakdown (if requested)
  // ============================================================

  let byPaymentMethod: PaymentMethodBreakdown[] | undefined
  let salesByPaymentMethod: PaymentMethodBreakdown[] | undefined

  // Skip breakdown under filter — the user already drilled in to one bucket,
  // a single-row breakdown adds no information.
  if (groupBy === 'paymentMethod' && !isFiltered) {
    const paymentsByMethod = await prisma.payment.groupBy({
      by: ['method'],
      where: enElRango({
        venueId,
        status: 'COMPLETED' as const,
        // Tarjetas de regalo: lo pagado con saldo no se mezcla con OTHER (va en `giftCardBalanceBreakdown`).
        AND: [WHERE_COBRO_NO_ES_SALDO_DE_REGALO, ...filtroDeComercio],
      }),
      _sum: {
        amount: true,
        tipAmount: true,
      },
      _count: true,
    })

    byPaymentMethod = paymentsByMethod.map(p => ({
      method: p.method,
      amount: Number(p._sum.amount || 0) + Number(p._sum.tipAmount || 0),
      count: p._count,
      percentage: 0, // assigned by withPercentages below
    }))

    // Percentages are computed against a tips-INCLUSIVE grand total (the sum of
    // the `amount` fields, which already include tips) so the field is trustworthy
    // for any consumer (e.g. the mobile controller) — `amount` and its percentage
    // share the same basis. Same helper is reused after the legacy bucket is
    // appended so both paths use an identical denominator.
    byPaymentMethod = withPercentages(byPaymentMethod)

    // Append MindForm's legacy QR volume as its own bucket, then recompute every
    // percentage against the new (larger) grand total so the slices still sum to
    // 100%. Depends on the Part D legacyAggregate block above having populated
    // `legacyAggregate` first.
    if (sumsLegacyQrPayments(venueId) && legacyAggregate && legacyAggregate.count > 0) {
      const legacyTotal = legacyAggregate.amount + legacyAggregate.tips
      byPaymentMethod = withPercentages([
        ...(byPaymentMethod ?? []),
        { method: 'QR_LEGACY', amount: legacyTotal, count: legacyAggregate.count, percentage: 0 },
      ])
    }

    // Tarjetas de regalo (full-testing v2 #1): VENTAS por método para la barra bajo «Total de Ventas» (que es ventas): los mismos
    // cobros SIN los de cuentas de tarjetas (sus cargas y sus cancelaciones) y CON lo pagado con saldo como `GIFT_CARD`, neto de
    // reversos y con propina como las demás filas. Sólo en negocios con tarjetas (índice por venueId): sin ninguna, no hay cuentas de
    // tarjetas ni saldo y las dos vistas son la misma, así que no se pregunta nada más.
    if (tarjetas && (await prisma.giftCard.findFirst({ where: { venueId }, select: { id: true } }))) {
      const ventas = await prisma.payment.groupBy({
        by: ['method'],
        where: enElRango({
          venueId,
          status: 'COMPLETED' as const,
          AND: [WHERE_COBRO_NO_ES_SALDO_DE_REGALO, { order: WHERE_ORDEN_SIN_TARJETAS }, ...filtroDeComercio],
        }),
        _sum: { amount: true, tipAmount: true },
        _count: true,
      })
      const saldo = round2(tarjetas.balancePaid - tarjetas.balanceReversals)
      const ventasPorMetodo = ventas.map(p => ({
        method: String(p.method),
        amount: Number(p._sum.amount || 0) + Number(p._sum.tipAmount || 0),
        count: p._count,
        percentage: 0,
      }))
      // Saldo a favor (S8b): sus dos patas —la devolución a saldo y lo gastado de un sobre— son VENTA con su método (OTHER). El filtro
      // de arriba deja fuera todo medio de sistema; sin esto la barra no cuadraba con «Total de ventas» el día de la devolución.
      // Importe y conteo, cada uno por su lado (S10 r2 y r3): la fila sale si hubo alguna pata de saldo a favor (conteo, por pata) o
      // si su neto no es 0; así la compuerta es correcta por sí misma aunque el conteo cambie de regla.
      if (tarjetas.storeCreditCount > 0 || tarjetas.storeCreditNet !== 0) {
        const otro = ventasPorMetodo.find(m => m.method === 'OTHER')
        if (otro) {
          otro.amount = round2(otro.amount + tarjetas.storeCreditNet)
          otro.count += tarjetas.storeCreditCount
        } else ventasPorMetodo.push({ method: 'OTHER', amount: tarjetas.storeCreditNet, count: tarjetas.storeCreditCount, percentage: 0 })
      }
      salesByPaymentMethod = withPercentages([
        ...ventasPorMetodo,
        ...byPaymentMethod.filter(m => m.method === 'QR_LEGACY'),
        // S10 r3: sale con cualquier movimiento de tarjetas vendidas —conteo, bruto o reverso—, aunque el neto sea 0 (gastado y devuelto).
        ...(tarjetas.balanceCount > 0 || tarjetas.balancePaid !== 0 || tarjetas.balanceReversals !== 0
          ? [{ method: 'GIFT_CARD', amount: saldo, count: tarjetas.balanceCount, percentage: 0 }]
          : []),
      ])
    }
  }

  // ============================================================
  // Enriched Payment Method Breakdown (Card → Credit/Debit/AMEX/International) + estado de cuenta (carril C)
  // ============================================================
  // Surfaces the per-bucket platform commission so a venue owner can SEE that
  // e.g. AMEX really costs ~4.5%. Same gate as byPaymentMethod (only on the
  // unfiltered grouped view — under a filter the user already drilled into one
  // bucket, so a single-bucket breakdown adds nothing).
  //
  // Carril C (21-nov-2026): the SAME read also feeds the period statement — where each charge went (`statementDestinations`,
  // one destination per charge) and «Por comercio» (`byMerchantAccount`) — so «Te queda», «Llega a tu banco» and the merchant
  // rows come from the same rows and the same moment of the database (Codex r1/r2 of the lane: two reads could disagree). With
  // `includeMerchantBreakdown` it also runs under a method filter (the export asks «Efectivo» + «Desglose por comercio»): then
  // only the statement pieces come out, never `byPaymentMethodDetailed`.

  let byPaymentMethodDetailed: PaymentMethodDetailedBreakdown[] | undefined
  let statementDestinations: StatementDestinations | undefined
  let merchantSums: MerchantSums[] = []
  const wantsBuckets = groupBy === 'paymentMethod' && !isFiltered
  const wantsStatement = !!filters.includeMerchantBreakdown

  if (wantsBuckets || wantsStatement) {
    // Per-bucket and per-sub-bucket accumulator. `amount` INCLUDES tips for
    // consistency with byPaymentMethod (its `amount` is amount+tipAmount).
    type Acc = {
      amount: number
      count: number
      tips: number
      refunds: number
      platformFees: number
      chargedAmount: number
      chargedCount: number
      tenderCommissions: number
      cancelledOrderRefunds: number
      platformFeesCents: number
      foreignAmount: number
      foreignCount: number
    }
    const newAcc = (): Acc => ({
      amount: 0,
      count: 0,
      tips: 0,
      refunds: 0,
      platformFees: 0,
      chargedAmount: 0,
      chargedCount: 0,
      tenderCommissions: 0,
      cancelledOrderRefunds: 0,
      platformFeesCents: 0,
      foreignAmount: 0,
      foreignCount: 0,
    })
    const buckets = new Map<BreakdownBucket, Acc>()
    const subBuckets = new Map<CardSubBucket, Acc>()
    const ensure = <K>(map: Map<K, Acc>, key: K): Acc => {
      let acc = map.get(key)
      if (!acc) {
        acc = newAcc()
        map.set(key, acc)
      }
      return acc
    }

    // Aggregated IN THE DATABASE, grouped by exactly what bucketOf needs
    // (method, brand, international flag) — a handful of rows whatever the
    // range. Until 2026-09-24 this hydrated ONE ROW PER PAYMENT and added them
    // up in JS: a month of Testarudo was 3,109 rows and tripped the query-guard
    // on the POS Informe de ventas (which always asks for this breakdown).
    //
    // (1) Completed payments with their platform fee (TransactionCost is 1:1 by
    // paymentId, so the LEFT JOIN never fans out). (2) Refund payments, summed
    // as positive magnitudes row by row (ABS inside the SUM, as before).
    // Es DINERO, como `byPaymentMethod`: ni lo pagado con saldo ni la devolución a saldo a favor (S8b: no salió de la caja ni del banco).
    // Carril C: cada grupo trae además lo que decide su DESTINO (`destinationOf`) y su comercio; la cuenta (`Order`) y el cobro
    // original de una devolución se unen 1:1 por llave primaria, así que no multiplican filas.
    // D9.1 (carril C): con comercio, tampoco el efectivo que la TPV guardó con su comercio (no sale en «Ya en tu mano»).
    const merchantSql = merchantAccountId
      ? Prisma.sql`AND p."merchantAccountId" = ${merchantAccountId} AND NOT ${Prisma.raw(sqlEsEfectivoDelCajon('p'))}`
      : Prisma.empty
    // Sólo literales de enum (`buildPaymentSqlClause`), nunca texto del usuario; vacío sin filtro de método.
    const metodoSql = Prisma.raw(buildPaymentSqlClause(paymentMethod, cardType, 'p'))
    type GroupRow = { method: string; cardBrand: string | null; isIntl: boolean; count: number }
    const [completedGroups, refundGroups] = await Promise.all([
      prisma.$queryRaw<
        Array<
          GroupRow & {
            fundsFlow: string | null
            tenderCountsAsCash: boolean | null
            tenderTypeId: string | null
            merchantAccountId: string | null
            enLinea: boolean
            moneda: string
            cortesias: number
            amount: string
            tips: string
            fees: string
            chargedAmount: string
            chargedCount: number
            refundAmount: string
            tenderCommissions: string
            cancelledOrderRefunds: string
            cashRounding: string
          }
        >
      >`
        WITH ${sqlSesionesExtranjeras(venueId)}
        SELECT p."method"::text AS "method",
               p."cardBrand"::text AS "cardBrand",
               ${IS_INTERNATIONAL_SQL} AS "isIntl",
               p."fundsFlow"::text AS "fundsFlow",
               p."tenderCountsAsCash" AS "tenderCountsAsCash",
               p."tenderTypeId" AS "tenderTypeId",
               p."merchantAccountId" AS "merchantAccountId",
               (${Prisma.raw(sqlEnLineaDeAvoqado('p'))} OR ${Prisma.raw(sqlEnLineaDeAvoqado('orig'))}) AS "enLinea",
               ${Prisma.raw(SQL_MONEDA_DEL_COBRO)} AS "moneda",
               COUNT(*)::int AS "count",
               COALESCE(SUM(p."amount"), 0)::text AS "amount",
               COALESCE(SUM(p."tipAmount"), 0)::text AS "tips",
               COALESCE(SUM(${Prisma.raw(SQL_COMISION_DEL_COBRO)}), 0)::text AS "fees",
               COALESCE(SUM(p."amount" + p."tipAmount") FILTER (WHERE p."type" IS DISTINCT FROM 'REFUND'), 0)::text AS "chargedAmount",
               (COUNT(*) FILTER (WHERE p."type" IS DISTINCT FROM 'REFUND' AND NOT (p."amount" = 0 AND p."tipAmount" = 0)))::int AS "chargedCount",
               (COUNT(*) FILTER (WHERE p."amount" = 0 AND p."tipAmount" = 0))::int AS "cortesias",
               COALESCE(-SUM(p."amount" + p."tipAmount") FILTER (WHERE p."type" = 'REFUND'), 0)::text AS "refundAmount",
               COALESCE(SUM(COALESCE(p."tenderCommissionAmount", 0)), 0)::text AS "tenderCommissions",
               COALESCE(-SUM(p."amount" + p."tipAmount") FILTER (WHERE p."type" = 'REFUND' AND o."status" IN ('CANCELLED', 'DELETED')), 0)::text AS "cancelledOrderRefunds",
               COALESCE(SUM(p."cashRoundingAmount"), 0)::text AS "cashRounding"
        FROM "Payment" p
        LEFT JOIN "TransactionCost" tc ON tc."paymentId" = p.id
        LEFT JOIN "Order" o ON o.id = p."orderId"
        LEFT JOIN "Payment" orig ON p."type" = 'REFUND' AND orig.id = p."processorData" ->> 'originalPaymentId' AND orig."venueId" = p."venueId"
        ${Prisma.raw(SQL_UNE_SESIONES_EXTRANJERAS)}
        WHERE p."venueId" = ${venueId}
          AND ${sqlRangoHoraRealSql('p', parsedStartDate, parsedEndDate)}
          AND p."status" = 'COMPLETED'
          ${merchantSql}
          ${metodoSql}
          AND ${sqlCobroNoEsSaldoDeRegalo('p')}
          AND ${sqlPaymentIsNotExchangeCredit('p')}
          AND ${sqlNoEsDelMedioSaldoAFavor('p')}
          AND ${sqlPaymentIsNotReservationPrepayment('p')}
        GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9
      `,
      wantsBuckets
        ? prisma.$queryRaw<Array<GroupRow & { refunds: string }>>`
        SELECT p."method"::text AS "method",
               p."cardBrand"::text AS "cardBrand",
               ${IS_INTERNATIONAL_SQL} AS "isIntl",
               COUNT(*)::int AS "count",
               COALESCE(SUM(ABS(p."amount" + p."tipAmount")), 0)::text AS "refunds"
        FROM "Payment" p
        WHERE p."venueId" = ${venueId}
          AND ${sqlRangoHoraRealSql('p', parsedStartDate, parsedEndDate)}
          AND p."type" = 'REFUND'
          AND p."status" = 'COMPLETED'
          ${merchantSql}
          AND ${sqlCobroNoEsSaldoDeRegalo('p')}
          AND ${sqlPaymentIsNotExchangeCredit('p')}
          AND ${sqlNoEsDelMedioSaldoAFavor('p')}
          AND ${sqlPaymentIsNotReservationPrepayment('p')}
        GROUP BY 1, 2, 3
      `
        : Promise.resolve([] as Array<GroupRow & { refunds: string }>),
    ])

    // Completed payments → bucket (+ sub-bucket) accumulators, and each group's money to its ONE destination.
    const nuevoDestino = (): MoneyDestination => ({
      collected: 0,
      refunds: 0,
      refundCount: 0,
      platformFee: 0,
      netToReceive: 0,
      transactionCount: 0,
    })
    const destinos: Record<StatementDestinationKey, MoneyDestination> = {
      drawer: nuevoDestino(),
      terminal: nuevoDestino(),
      online: nuevoDestino(),
      other: nuevoDestino(),
    }
    const porComercio = new Map<string, MerchantSums>()
    const porTipo = new Map<string, OtherTypeBreakdown>()
    const enOtraMoneda = new Map<string, ForeignCurrencyMovement>()
    let tenderCommissionsTotal = 0
    // Redondeo de efectivo de los cobros del destino «cajón» (Codex código r2 #2): los mismos que `drawer`, no los del Resumen.
    let redondeoDelCajon = 0
    for (const row of completedGroups) {
      const { bucket, sub } = bucketOf(row.method, row.cardBrand, row.isIntl)
      const amt = Number(row.amount)
      const tip = Number(row.tips)
      const fee = Number(row.fees)
      const count = Number(row.count)
      const charged = Number(row.chargedAmount)
      const chargedCount = Number(row.chargedCount)
      const refunded = Number(row.refundAmount)

      // Los campos de siempre del cajón (`amount`, `count`, `tips`, `platformFees`, sus %) no cambian: siguen contando todo, para
      // que «Métodos de pago», `cardTypes` y el total de arriba sigan siendo la misma población (Codex r1 del carril C2, #4).
      const b = ensure(buckets, bucket)
      b.amount += amt + tip // tips-inclusive, matching byPaymentMethod
      b.tips += tip
      b.count += count
      b.platformFees += fee
      const s = sub ? ensure(subBuckets, sub) : null
      if (s) {
        s.amount += amt + tip
        s.tips += tip
        s.count += count
        s.platformFees += fee
      }

      // D17: un cobro en otra moneda no se suma como pesos en el estado: va aparte, en su moneda, y el cajón dice cuánto de su
      // movimiento es de otra moneda (`foreignAmount`/`foreignCount`) para que el estado lo descuente.
      if (row.moneda !== 'MXN') {
        const f = enOtraMoneda.get(row.moneda) ?? { currency: row.moneda, net: 0, transactionCount: 0, refundCount: 0 }
        f.net += amt + tip
        f.transactionCount += chargedCount
        f.refundCount += count - chargedCount - Number(row.cortesias)
        enOtraMoneda.set(row.moneda, f)
        b.foreignAmount += amt + tip
        b.foreignCount += count
        continue
      }

      b.chargedAmount += charged
      b.chargedCount += chargedCount
      b.tenderCommissions += Number(row.tenderCommissions)
      b.cancelledOrderRefunds += Number(row.cancelledOrderRefunds)
      if (s) {
        s.chargedAmount += charged
        s.chargedCount += chargedCount
        s.platformFeesCents += fee
      }

      const destino = destinationOf({
        ...row,
        hasTender: row.tenderTypeId != null,
        enLinea: !!row.enLinea,
        hasMerchant: row.merchantAccountId != null,
      })
      const d = destinos[destino]
      d.collected += amt + tip
      if (destino === 'drawer') redondeoDelCajon += Number(row.cashRounding ?? 0)
      d.platformFee += fee
      d.refunds += refunded
      // Un cobro de $0 (una cuenta cubierta por cortesía o descuento, en la TPV o en el POS) no es dinero: no cuenta como transacción.
      const cobros = count - Number(row.cortesias)
      d.refundCount += count - chargedCount - Number(row.cortesias)
      d.transactionCount += cobros
      // «Por comercio» con los mismos conteos que su destino: un cobro de $0 no es un movimiento (Codex r5 del carril C2), pero su
      // comisión fija sí es dinero y queda en los dos (r6). Sólo un $0 sin comisión no abre un comercio.
      if (destino === 'terminal' && row.merchantAccountId && (cobros > 0 || Math.abs(fee) >= 0.005)) {
        const m = porComercio.get(row.merchantAccountId) ?? {
          merchantAccountId: row.merchantAccountId,
          collected: 0,
          fee: 0,
          txns: 0,
          refunds: 0,
          refundCount: 0,
        }
        m.collected += amt + tip
        m.fee += fee
        m.txns += cobros
        m.refunds += refunded
        m.refundCount += count - chargedCount - Number(row.cortesias)
        porComercio.set(row.merchantAccountId, m)
      }
      if (destino === 'other' && cobros > 0) {
        // D12.3: «otros» por tipo de pago propio (su id; el nombre se pone abajo, el de hoy) o, sin tipo, por método (una tarjeta
        // de otra terminal es CARD).
        const key = row.tenderTypeId ?? (bucket === 'CARD' ? 'CARD' : row.method)
        const t = porTipo.get(key) ?? {
          key,
          label: null,
          method: row.tenderTypeId ? row.method : key,
          ...nuevoDestino(),
          tenderCommissions: 0,
        }
        t.collected += amt + tip
        t.platformFee += fee
        t.refunds += refunded
        t.refundCount += count - chargedCount - Number(row.cortesias)
        t.transactionCount += cobros
        t.tenderCommissions += Number(row.tenderCommissions)
        porTipo.set(key, t)
      }
      tenderCommissionsTotal += Number(row.tenderCommissions)
    }

    // Refund payments → bucket refunds (positive magnitude). Refunds aren't
    // attributed down to sub-buckets (the dashboard surfaces refunds at the
    // bucket level only).
    for (const row of refundGroups) {
      const { bucket } = bucketOf(row.method, row.cardBrand, row.isIntl)
      const b = ensure(buckets, bucket)
      b.refunds += Number(row.refunds)
    }

    // MindForm legacy QR → its own QR_LEGACY bucket (no recorded platform fees).
    // legacyAggregate was populated by the Part D block above (declared with let
    // before this block, so it's in scope here). The bridge guard
    // is redundant (legacyAggregate is null otherwise) but kept so the
    // "delete when native QR ships" repo-grep on sumsLegacyQrPayments finds it.
    // Carril C (D9.2): those payments carry no merchant, so with a merchant chosen they enter neither a bucket nor a destination.
    if (sumsLegacyQrPayments(venueId) && legacyAggregate && legacyAggregate.count > 0 && !merchantAccountId) {
      const acc = ensure(buckets, 'QR_LEGACY')
      acc.amount += legacyAggregate.amount + legacyAggregate.tips
      acc.tips += legacyAggregate.tips
      acc.count += legacyAggregate.count
      acc.chargedAmount += legacyAggregate.amount + legacyAggregate.tips
      acc.chargedCount += legacyAggregate.count
      destinos.other.collected += legacyAggregate.amount + legacyAggregate.tips
      destinos.other.transactionCount += legacyAggregate.count
      porTipo.set('QR_LEGACY', {
        key: 'QR_LEGACY',
        label: null,
        method: 'QR_LEGACY',
        ...nuevoDestino(),
        collected: legacyAggregate.amount + legacyAggregate.tips,
        transactionCount: legacyAggregate.count,
        tenderCommissions: 0,
      })
    }

    if (wantsBuckets) {
      // Grand total = sum of bucket amounts (already tips-inclusive), the same
      // denominator basis byPaymentMethod uses, so percentages are trustworthy.
      // Carril C: la lectura agrupa ahora también por destino y comercio, así que un cajón suma MÁS grupos en JS; sin este
      // redondeo, 100 + 100.33 salía 200.32999999999998 y un porcentaje cambiaba de 77.1 % a 77.0 % (Codex r4 #3). Las
      // columnas de dinero tienen a lo más 4 decimales (la comisión), así que a 4 decimales la suma vuelve a ser exacta.
      const exacto = (n: number) => Math.round(n * 1e4) / 1e4
      for (const acc of [...buckets.values(), ...subBuckets.values()]) {
        for (const k of Object.keys(acc) as Array<keyof Acc>) acc[k] = exacto(acc[k])
      }
      const grandTotal = exacto(Array.from(buckets.values()).reduce((s, b) => s + b.amount, 0))
      const pct = (part: number, whole: number): number => (whole > 0 ? Number(((part / whole) * 100).toFixed(1)) : 0)

      const bucketOrder: BreakdownBucket[] = ['CARD', 'CASH', 'OTHER', 'QR_LEGACY']
      const subOrder: CardSubBucket[] = ['CREDIT', 'DEBIT', 'AMEX', 'INTERNATIONAL']

      byPaymentMethodDetailed = bucketOrder
        .filter(key => buckets.has(key))
        .map(key => {
          const b = buckets.get(key)!
          const entry: PaymentMethodDetailedBreakdown = {
            bucket: key,
            amount: b.amount,
            count: b.count,
            percentage: pct(b.amount, grandTotal),
            tips: b.tips,
            refunds: b.refunds,
            platformFees: b.platformFees,
            chargedAmount: b.chargedAmount,
            chargedCount: b.chargedCount,
            tenderCommissions: b.tenderCommissions,
            cancelledOrderRefunds: b.cancelledOrderRefunds,
            ...(b.foreignCount > 0 ? { foreignAmount: b.foreignAmount, foreignCount: b.foreignCount } : {}),
          }

          // Attach card sub-buckets (only present types), percentages relative to
          // the CARD bucket total so they sum to ~100 within the card breakdown.
          if (key === 'CARD') {
            const subs = subOrder
              .filter(sk => subBuckets.has(sk))
              .map(sk => {
                const s = subBuckets.get(sk)!
                return {
                  type: sk,
                  amount: s.amount,
                  count: s.count,
                  percentage: pct(s.amount, b.amount),
                  platformFees: s.platformFees,
                  chargedAmount: s.chargedAmount,
                  chargedCount: s.chargedCount,
                  platformFeesCents: s.platformFeesCents,
                }
              })
            if (subs.length > 0) entry.subBuckets = subs
          }

          return entry
        })
    }

    // D12.3: el nombre de cada tipo de pago propio, el de HOY (Rappi/Uber guardan el cobro sin `tenderLabel`, y un tipo renombrado
    // tiene nombres viejos en sus cobros: Codex r1 del carril C2, #3). Una lectura por los ids que aparecieron.
    const idsDeTipos = Array.from(porTipo.values())
      .filter(t => t.key !== t.method)
      .map(t => t.key)
    if (wantsStatement && idsDeTipos.length > 0) {
      const nombres = await prisma.venueTenderType.findMany({
        where: { venueId, id: { in: idsDeTipos } },
        select: { id: true, name: true },
        take: idsDeTipos.length,
      })
      for (const n of nombres) {
        const t = porTipo.get(n.id)
        if (t) t.label = n.name
      }
    }

    if (wantsStatement) {
      // Al centavo, como un comercio: cobrado y comisión redondeados, y el neto es su resta (lo que el dueño ve cuadra).
      const redondeado = (d: MoneyDestination): MoneyDestination => {
        const collected = round2(d.collected)
        const platformFee = round2(d.platformFee)
        return { ...d, collected, platformFee, refunds: round2(d.refunds), netToReceive: round2(collected - platformFee) }
      }
      statementDestinations = {
        drawer: { ...redondeado(destinos.drawer), cashRounding: round2(redondeoDelCajon) },
        terminal: redondeado(destinos.terminal),
        online: redondeado(destinos.online),
        other: redondeado(destinos.other),
        tenderCommissions: round2(tenderCommissionsTotal),
        ...(porTipo.size > 0
          ? {
              otherByType: Array.from(porTipo.values())
                .map(t => ({ ...t, ...redondeado(t), tenderCommissions: round2(t.tenderCommissions) }))
                .sort((a, b) => b.collected - a.collected),
            }
          : {}),
        ...(enOtraMoneda.size > 0
          ? {
              foreignCurrency: Array.from(enOtraMoneda.values())
                .sort((x, y) => (x.currency < y.currency ? -1 : 1))
                .map(f => ({ ...f, net: round2(f.net) })),
            }
          : {}),
      }
      merchantSums = Array.from(porComercio.values())
    }
  }

  // Tarjetas de regalo: lo pagado con saldo, fuera de los buckets (un bucket nuevo tumba la página del dashboard que no lo conoce).
  const giftCardBalanceBreakdown: GiftCardBalanceBreakdown | undefined =
    groupBy === 'paymentMethod' && tarjetas
      ? { amount: tarjetas.balancePaid, count: tarjetas.balanceCount, tips: tarjetas.balanceTips, refunds: tarjetas.balanceReversals }
      : undefined

  // ============================================================
  // Time-Period Breakdown (if reportType is not 'summary')
  // ============================================================

  let byPeriod: TimePeriodMetrics[] | undefined

  if (reportType !== 'summary') {
    const periodos = await calculateTimePeriodMetrics(
      venueId,
      parsedStartDate,
      parsedEndDate,
      reportType,
      timezone,
      merchantAccountId,
      paymentMethod,
      cardType,
      filters.diaDeNegocio,
    )
    byPeriod = periodos.periods
    legacyUnavailable ||= periodos.legacyUnavailable
  }

  // Per-merchant card breakdown for the reconciliation view (additive; opt-in).
  // Reuses parsedStartDate/parsedEndDate — the same bounds the platform-fees query uses.
  let byMerchantAccount: MerchantAccountBreakdown[] | undefined
  if (filters.includeMerchantBreakdown) {
    // D9.2: las sumas salen de la misma lectura que los cajones, con el comercio y el método filtrados (si no, «Por comercio» y
    // su exporte hablaban de todos); aquí sólo se ponen nombres y reglas.
    byMerchantAccount = await buildMerchantAccountBreakdown(merchantSums)
  }

  // Settlement projection (Entrega 2; additive, opt-in). Adds the "¿cuándo cae?"
  // calendar and enriches each merchant row with its soonest settlement date.
  let settlementCalendar: SettlementCalendarDay[] | undefined
  // Skipped under a payment-method filter: the UI hides the reconciliation block
  // there (a filtered view can't honestly answer "¿dónde está tu dinero?"), so
  // computing the full-card projection would be wasted work and a confusing payload.
  if (filters.includeSettlementProjection && !paymentMethod) {
    const projection = await computeSettlementProjection(venueId, parsedStartDate, parsedEndDate, timezone, merchantAccountId, true)
    settlementCalendar = projection.calendar
    if (byMerchantAccount) {
      byMerchantAccount = byMerchantAccount.map(m => ({
        ...m,
        estimatedSettlement: projection.nextByMerchant.get(m.merchantAccountId) ?? { nextDate: null, settlementDays: null },
        unprojectedNet: projection.unprojectedByMerchant.get(m.merchantAccountId) ?? 0,
      }))
    }
  }

  // Carril G · D4: la cabecera repartida por canal y por tipo de pedido (misma población, cada tabla suma la cabecera).
  const canales =
    filters.includeChannelBreakdown && !vistaDeMovimientos
      ? await computeSalesByChannel(venueId, parsedStartDate, parsedEndDate, timezone, { cabecera: summary, legacy: legacyAggregate })
      : null

  // Sin importes (la B lo lee también, caso 23): sólo cuántos cobros y de qué reporte.
  logger.info('Sales summary calculated', {
    venueId,
    transactionCount: transactionCountResult,
    reportType,
    periodsCount: byPeriod?.length,
    filtered: vistaDeMovimientos,
  })

  return {
    dateRange: {
      startDate: parsedStartDate,
      endDate: parsedEndDate,
    },
    reportType,
    summary,
    byPaymentMethod,
    ...(salesByPaymentMethod ? { salesByPaymentMethod } : {}),
    byPaymentMethodDetailed,
    byPeriod,
    byMerchantAccount,
    ...(statementDestinations ? { statementDestinations } : {}),
    settlementCalendar,
    ...(giftCardBalanceBreakdown ? { giftCardBalanceBreakdown } : {}),
    ...(canales ? { byChannel: canales.byChannel, byOrderType: canales.byOrderType } : {}),
    ...(canales && !canales.cuadra ? { channelBreakdownOutOfSync: true as const } : {}),
    // D9.1: true en la vista de movimientos (método o comercio) — las métricas de orden vienen en null.
    filtered: vistaDeMovimientos,
    ...(legacyUnavailable ? { legacyUnavailable: true as const } : {}),
  }
}

// ============================================================
// Sales Summary Export (summary flatten + detailed rows + caps)
// ============================================================

/** Section ids the summary export can include. */
export type SalesSummaryExportSection = 'totals' | 'paymentMethods' | 'cardTypes' | 'merchantAccounts' | 'byPeriod' | 'statement'

/** One flattened row for the summary-mode export (rendered by encodeExport columns). */
export interface SalesSummaryExportRow {
  /** `'aviso'` is not a requestable section: it is the warning row a `legacyUnavailable` report carries (D15). */
  section: SalesSummaryExportSection | 'aviso'
  label: string
  count: number | null
  amount: number | null
  percentage: number | null
}

/** Detailed-mode + summary-mode filter inputs (superset of SalesSummaryFilters used by the report). */
export interface SalesSummaryExportFilters {
  startDate: string
  endDate: string
  paymentMethod?: PaymentMethodFilter
  cardType?: CardTypeFilter
  merchantAccountId?: string
  /** Detailed mode only — single or multi staff. */
  staffIds?: string[]
  /** Detailed mode only — cash-session / shift scope. */
  shiftId?: string
}

// Al centavo EXACTAMENTE como la pantalla, con el mismo Intl: la mitad se aleja del cero también en negativos y sobre el decimal más
// corto del número (1.005 ⇒ 1.01, aunque 1.005 × 100 = 100.49999…). `Math.round(n * 100)` daba −4.42 y −1.00 donde la pantalla dice
// −$4.43 y −$1.01 (full-testing W2, Codex r8 #2 del carril F).
const formatoAlCentavo = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2, useGrouping: false })
export const alCentavoComoLaPantalla = (n: number): number => Number(formatoAlCentavo.format(n)) || 0
const round2x = (n: number | null | undefined): number | null => (n == null ? null : alCentavoComoLaPantalla(n))

export const DIAS_DE_LA_SEMANA: Record<string, string> = {
  sunday: 'Domingo',
  monday: 'Lunes',
  tuesday: 'Martes',
  wednesday: 'Miércoles',
  thursday: 'Jueves',
  friday: 'Viernes',
  saturday: 'Sábado',
}
/**
 * D13.2 (Codex r2 #6): the period label of the export, sortable and with its year, on the venue clock. The screen's
 * («21 nov, 10:00 a.m.») repeated between years. An hour the clock goes through twice (fall back) carries its offset. `vistas`
 * collects the labels already written in this file.
 */
function etiquetaDelPeriodoEnElArchivo(period: string, reportType: ReportType, timezone: string, vistas: Set<string>): string {
  if (reportType === 'dailySum') return DIAS_DE_LA_SEMANA[period] ?? period
  const instante = new Date(period)
  if (!['hours', 'days', 'weeks', 'months'].includes(reportType) || Number.isNaN(instante.getTime())) return period // hourlySum («09:00»)
  const h = relojDelNegocio(instante, timezone)
  const dia = `${h.anio}-${h.mes}-${h.dia}`
  let etiqueta =
    reportType === 'hours'
      ? `${dia} ${h.hora}:${h.minuto}`
      : reportType === 'days'
        ? dia
        : reportType === 'weeks'
          ? `Semana del ${dia}`
          : `${h.anio}-${h.mes}`
  if (vistas.has(etiqueta)) etiqueta = `${etiqueta} (UTC${h.desfase})`
  vistas.add(etiqueta)
  return etiqueta
}

/**
 * Flatten an already-computed SalesSummaryResponse into labeled rows, one per requested section.
 * Order-derived totals can be null under a payment-method filter — preserved as null (the
 * export columns render null as '').
 */
export function flattenSalesSummaryForExport(
  report: SalesSummaryResponse,
  sections: SalesSummaryExportSection[],
  /** The venue's timezone: with it, «Por periodo» rows carry a year-bearing local label (Codex D13 r2 #6). */
  timezone?: string,
): { rows: SalesSummaryExportRow[] } {
  const want = new Set(sections)
  const rows: SalesSummaryExportRow[] = []
  const s = report.summary

  // D15: the screen warns that the totals may be incomplete; the file (and the MCP export) must say it too. First row,
  // whatever sections were requested, so nobody reads the numbers below as complete.
  if (report.legacyUnavailable) {
    rows.push({ section: 'aviso', label: AVISO_PUENTE_QR_CAIDO, count: null, amount: null, percentage: null })
  }

  if (want.has('totals')) {
    const t = (label: string, amount: number | null, count: number | null = null): SalesSummaryExportRow => ({
      section: 'totals',
      label,
      count,
      amount: round2x(amount),
      percentage: null,
    })
    // Carril B (21-nov): los renglones nuevos de la pantalla, cada uno con su leyenda y sólo si no es 0 (un servidor viejo, la vista
    // de movimientos o un día sin cargos no agregan filas vacías).
    const hay = (n: number | null | undefined): n is number => typeof n === 'number' && round2x(n) !== 0
    rows.push(t('Ventas brutas', s.grossSales, s.transactionCount))
    if (hay(s.serviceCosts)) rows.push(t('Cargos por servicio (incluidos en ventas brutas)', s.serviceCosts))
    rows.push(t('Descuentos', s.discounts == null ? null : -s.discounts))
    rows.push(t('Reembolsos', -s.refunds))
    rows.push(t('Ventas netas', s.netSales))
    if (hay(s.unpaidSales)) rows.push(t('Sin cobrar: cuentas abiertas (no es venta)', s.unpaidSales, s.unpaidOrders ?? null))
    rows.push(t('Impuestos', s.taxes))
    rows.push(t('Propinas', s.tips))
    rows.push(t('Comisiones de plataforma', -s.platformFees))
    if (hay(s.tenderCommissions)) rows.push(t('Comisiones de terceros (Rappi, Uber Eats, tipos de pago)', -s.tenderCommissions))
    // D13.4: like the screen (staff commissions, then total collected, then net profit).
    rows.push(t('Comisiones a empleados', -s.staffCommissions))
    rows.push(t('Total cobrado', s.totalCollected))
    // Redondeo de efectivo: aparte, sólo si hubo (no es venta ni entra a «Total cobrado»). Sale aunque el neto sea 0 si algún periodo
    // lo movió (+$0.08 un día y −$0.08 otro): si no, el renglón desaparecía junto con los dos movimientos.
    if (hay(s.cashRounding) || report.byPeriod?.some(p => hay(p.metrics.cashRounding)))
      rows.push(t('Redondeo de efectivo (en el cajón, no es venta)', s.cashRounding ?? 0))
    rows.push(t('Ganancia neta', s.netProfit))
    // Tarjetas de regalo (spec §7): fuera de las ventas, cada una con su leyenda.
    if (s.giftCardLoads !== undefined) {
      rows.push(t('Tarjetas de regalo cargadas (no es venta)', s.giftCardLoads, s.giftCardLoadsCount ?? null))
    }
    if (s.paidWithGiftCardBalance !== undefined) {
      rows.push(t('Pagado con saldo de tarjeta de regalo (incluido en ventas y propinas)', s.paidWithGiftCardBalance))
    }
  }
  if (want.has('paymentMethods') && report.byPaymentMethod) {
    for (const m of report.byPaymentMethod) {
      rows.push({
        section: 'paymentMethods',
        label: m.method,
        count: m.count,
        amount: round2x(m.amount),
        percentage: round2x(m.percentage),
      })
    }
    // Tarjetas de regalo (Q100), igual que «Métodos de pago» del panel (B5/M2, `SalesSummary.tsx` `lineaDeSaldo`): los métodos son
    // DINERO; el saldo va aparte, BRUTO y sin porcentaje, y lo que regresó al saldo se dice en su propia fila. Sin sobres ni saldo
    // en el rango no sale ninguna de las dos. S10 r3 (Codex r3): la compuerta mira el bruto y el reverso, no el neto: gastado y devuelto
    // completo deja el neto en 0 y los dos movimientos tienen que verse.
    const saldo = report.giftCardBalanceBreakdown
    if (saldo && (saldo.count > 0 || saldo.amount !== 0 || saldo.refunds !== 0)) {
      rows.push({
        section: 'paymentMethods',
        label: 'Saldo de tarjeta de regalo',
        count: saldo.count,
        amount: round2x(saldo.amount),
        percentage: null,
      })
      if (saldo.refunds > 0) {
        rows.push({
          section: 'paymentMethods',
          label: 'Regresó al saldo de tarjetas',
          count: null,
          amount: round2x(saldo.refunds),
          percentage: null,
        })
      }
    }
  }
  // NOTE (see Task 6 FIX 7): getSalesSummary only populates byPaymentMethodDetailed when
  // groupBy==='paymentMethod' AND no paymentMethod filter is active (it is the unfiltered
  // card-type sub-bucketing). So when the caller has an active paymentMethod filter, this
  // section is silently empty — the dialog disables the "Card-type detail" checkbox in that
  // case so the user can never select a section that yields nothing.
  if (want.has('cardTypes') && report.byPaymentMethodDetailed) {
    for (const b of report.byPaymentMethodDetailed) {
      for (const sub of b.subBuckets ?? []) {
        rows.push({
          section: 'cardTypes',
          label: sub.type,
          count: sub.count,
          amount: round2x(sub.amount),
          percentage: round2x(sub.percentage),
        })
      }
    }
  }
  if (want.has('merchantAccounts') && report.byMerchantAccount) {
    // Carril C: la cantidad es de COBROS (una devolución no es una transacción, D10.2), y lo que llega al banco sin comercio de
    // terminal (cobros en línea, D11) va en su propia fila, como en la pantalla.
    for (const ma of report.byMerchantAccount) {
      rows.push({
        section: 'merchantAccounts',
        label: ma.displayName,
        count: ma.transactionCount - (ma.refundCount ?? 0),
        amount: round2x(ma.netToReceive),
        percentage: null,
      })
    }
    const enLinea = report.statementDestinations?.online
    if (enLinea && enLinea.transactionCount > 0) {
      rows.push({
        section: 'merchantAccounts',
        label: 'Cobros en línea',
        count: enLinea.transactionCount - enLinea.refundCount,
        amount: round2x(enLinea.netToReceive),
        percentage: null,
      })
    }
    // D17: una liga en otra moneda también llega al banco, pero en su moneda: su propia fila, sin convertir (Codex r2 del carril C2).
    for (const f of report.statementDestinations?.foreignCurrency ?? []) {
      rows.push({
        section: 'merchantAccounts',
        label: etiquetaEnOtraMoneda(f.currency),
        count: f.transactionCount + f.refundCount,
        amount: round2x(f.net),
        percentage: null,
      })
    }
  }
  // Carril C: el «Estado del periodo» (dinero, no ventas) para el archivo y la MCP del exporte. Sale con `includeMerchantBreakdown`.
  const destinos = report.statementDestinations
  if (want.has('statement') && destinos) {
    const lista = [destinos.drawer, destinos.terminal, destinos.online, destinos.other]
    const suma = (pick: (d: MoneyDestination) => number) => round2(lista.reduce((acc, d) => acc + pick(d), 0))
    const fila = (label: string, amount: number, count: number | null = null): SalesSummaryExportRow => ({
      section: 'statement',
      label,
      count,
      amount: round2x(amount),
      percentage: null,
    })
    // Redondeo de efectivo: está en el cajón (no es venta), así que «Ya en tu mano» y «Te queda» lo suman, como el esperado del corte.
    // Sale de los MISMOS cobros que el cajón (`drawer.cashRounding`), nunca de `summary.cashRounding`: el Resumen excluye los abonos
    // de una cuenta abierta y el cajón no (Codex código r2 #2). `netToReceive` sigue exacto.
    const redondeo = destinos.drawer.cashRounding ?? 0
    const teQueda = suma(d => d.netToReceive) - destinos.tenderCommissions + redondeo
    rows.push(
      fila(
        'Cobraste',
        suma(d => d.collected + d.refunds),
        suma(d => d.transactionCount - d.refundCount),
      ),
    )
    rows.push(
      fila(
        'Devoluciones',
        -suma(d => d.refunds),
        suma(d => d.refundCount),
      ),
    )
    rows.push(fila('Comisiones de Avoqado', -suma(d => d.platformFee)))
    rows.push(fila('Comisión de plataformas y tipos de pago', -destinos.tenderCommissions))
    if (round2x(redondeo) !== 0) rows.push(fila('Redondeo de efectivo (en el cajón, no es venta)', redondeo))
    rows.push(fila('Te queda', teQueda))
    rows.push(fila('Ya en tu mano (efectivo)', destinos.drawer.netToReceive + redondeo))
    rows.push(fila('Llega a tu banco', destinos.terminal.netToReceive + destinos.online.netToReceive))
    rows.push(fila('Otros métodos', destinos.other.netToReceive))
    // Carril C2 (D12.3): «Otros métodos» por tipo de pago, con su nombre; suman el renglón de arriba.
    for (const t of destinos.otherByType ?? []) {
      rows.push(
        fila(
          `Otros métodos · ${t.label ?? NOMBRE_DEL_METODO_EN_OTROS[t.method] ?? t.method}`,
          t.netToReceive,
          t.transactionCount - t.refundCount,
        ),
      )
      // La comisión de la plataforma de ese tipo, como en la pantalla (ya está restada en «Comisión de plataformas…»).
      if (Math.abs(t.tenderCommissions) >= 0.005) {
        rows.push(
          fila(
            `Otros métodos · ${t.label ?? NOMBRE_DEL_METODO_EN_OTROS[t.method] ?? t.method} · comisión de la plataforma`,
            -t.tenderCommissions,
          ),
        )
      }
    }
    // D17: lo que se movió en otra moneda, sin convertir y fuera de los pesos de arriba (cobros y devoluciones).
    for (const f of destinos.foreignCurrency ?? [])
      rows.push(fila(etiquetaEnOtraMoneda(f.currency), f.net, f.transactionCount + f.refundCount))
  }
  if (want.has('byPeriod') && report.byPeriod) {
    const vistas = new Set<string>()
    for (const p of report.byPeriod) {
      const label = timezone ? etiquetaDelPeriodoEnElArchivo(p.period, report.reportType, timezone, vistas) : p.periodLabel || p.period
      rows.push({
        section: 'byPeriod',
        label,
        count: p.metrics.transactionCount,
        amount: round2x(p.metrics.totalCollected),
        percentage: null,
      })
      // Redondeo de efectivo del periodo, en su propio renglón y sólo si hubo (como en la tabla de la pantalla).
      const redondeo = round2x(p.metrics.cashRounding)
      if (redondeo) {
        rows.push({
          section: 'byPeriod',
          label: `${label} · Redondeo de efectivo (en el cajón, no es venta)`,
          count: null,
          amount: redondeo,
          percentage: null,
        })
      }
    }
  }
  return { rows }
}

/** El nombre de un renglón de «Otros métodos» sin tipo de pago propio (el mismo que la pantalla). */
const NOMBRE_DEL_METODO_EN_OTROS: Record<string, string> = {
  CARD: 'Tarjeta de otra terminal',
  CASH: 'Efectivo que no entró a la caja',
  BANK_TRANSFER: 'Transferencia',
  DIGITAL_WALLET: 'Monedero digital',
  CRYPTOCURRENCY: 'Cripto',
  OTHER: 'Otro método',
  QR_LEGACY: 'QR del sistema anterior',
}
/** Cobros y devoluciones en otra moneda: su neto, sin convertir; la cantidad cuenta los dos. */
const etiquetaEnOtraMoneda = (currency: string) => `Movimientos en línea en ${currency} (neto, sin convertir: no se suman a los pesos)`

/**
 * Shared WHERE used by both count + fetch for detailed-mode rows (honors the active filter).
 * D13.3: by the payment's REAL time, like the screen (`enElRango` in getSalesSummary): an offline sale of 23:50 uploaded at 00:10
 * belongs to its own day, not to the next one. `dondeHoraRealEntre` wraps in an AND, so the card-type OR/AND keys never collide.
 */
export function buildSalesSummaryDetailWhere(venueId: string, filters: SalesSummaryExportFilters): Prisma.PaymentWhereInput {
  const paymentWhereFilter = buildPaymentWhereFilter(filters.paymentMethod, filters.cardType)
  const where: Prisma.PaymentWhereInput = {
    venueId,
    status: 'COMPLETED',
    ...(filters.merchantAccountId ? { merchantAccountId: filters.merchantAccountId } : {}),
    ...(filters.staffIds && filters.staffIds.length > 0 ? { processedById: { in: filters.staffIds } } : {}),
    ...(filters.shiftId ? { shiftId: filters.shiftId } : {}),
    ...paymentWhereFilter,
  }
  // D13.3: by the payment's REAL time, like the screen. D9.1 (Codex r2 #6): with a merchant, the detail also leaves out the cash
  // the TPV stamped with its serial's merchant (the header and «Métodos de pago» no longer count it). In its own AND entry: the
  // card-type filter brings its own `AND`.
  const conHoraReal = dondeHoraRealEntre(where, new Date(filters.startDate), new Date(filters.endDate))
  return filters.merchantAccountId ? { AND: [...conHoraReal.AND, NOT_DRAWER_CASH_WHERE] } : conHoraReal
}

/** Pre-flight count for detailed-mode export (caller compares against the row cap before fetching). */
export async function countSalesSummaryDetailRows(venueId: string, filters: SalesSummaryExportFilters): Promise<number> {
  return prisma.payment.count({ where: buildSalesSummaryDetailWhere(venueId, filters) })
}

/** Fetch capped detailed-mode payment rows; flat select with everything the export columns pluck. */
export const SALES_SUMMARY_DETAIL_SELECT = {
  id: true,
  createdAt: true,
  // D13.3: «Fecha» is the real time (device time of an offline sale, else arrival) in the venue's timezone (`conZona`).
  clientCreatedAt: true,
  method: true,
  cardBrand: true,
  maskedPan: true,
  processorData: true,
  amount: true,
  tipAmount: true,
  // Redondeo de efectivo: la columna «Redondeo de efectivo» de «Ventas detalladas».
  cashRoundingAmount: true,
  status: true,
  source: true,
  orderId: true,
  processedBy: { select: { firstName: true, lastName: true } },
  merchantAccount: { select: { displayName: true, externalMerchantId: true } },
} satisfies Prisma.PaymentSelect

export async function fetchSalesSummaryDetailRows(venueId: string, filters: SalesSummaryExportFilters, limit: number) {
  return conZona(
    venueId,
    prisma.payment.findMany({
      where: buildSalesSummaryDetailWhere(venueId, filters),
      select: SALES_SUMMARY_DETAIL_SELECT,
      orderBy: { createdAt: 'desc' },
      take: limit,
    }),
  )
}

/** Página por keyset (createdAt desc, id desc) para exportes en segundo plano. `corte` deja fuera lo que entró después de pedirlo. */
export async function fetchSalesSummaryDetailPage(
  venueId: string,
  filters: SalesSummaryExportFilters,
  corte: Date,
  keyset: Prisma.PaymentWhereInput,
  limit: number,
) {
  return conZona(
    venueId,
    prisma.payment.findMany({
      where: { AND: [buildSalesSummaryDetailWhere(venueId, filters), { createdAt: { lte: corte } }, keyset] },
      select: SALES_SUMMARY_DETAIL_SELECT,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit,
    }),
  )
}

export async function countSalesSummaryDetailRowsHasta(venueId: string, filters: SalesSummaryExportFilters, corte: Date): Promise<number> {
  return prisma.payment.count({ where: { AND: [buildSalesSummaryDetailWhere(venueId, filters), { createdAt: { lte: corte } }] } })
}

// ============================================================
// Helper: Calculate Time-Period Metrics
// ============================================================

/**
 * Calculate metrics grouped by time period
 */
async function calculateTimePeriodMetrics(
  venueId: string,
  startDate: Date,
  endDate: Date,
  reportType: ReportType,
  timezone: string,
  merchantAccountId?: string,
  paymentMethod?: PaymentMethodFilter,
  cardType?: CardTypeFilter,
  diaDeNegocio = false,
): Promise<{ periods: TimePeriodMetrics[]; legacyUnavailable: boolean }> {
  // When a payment-method filter is active, order-derived metrics (gross/items/
  // discounts/taxes/deferred) become null and the corresponding raw queries are
  // skipped. Payment-derived queries get the SQL clause appended.
  // D9.1: a merchant filter is the same movement view (the headline's `vistaDeMovimientos`).
  const isFiltered = !!paymentMethod || !!merchantAccountId
  const paymentSqlClause = buildPaymentSqlClause(paymentMethod, cardType)
  const paymentSqlClauseWithPrefix = buildPaymentSqlClause(paymentMethod, cardType, 'p')

  // SECURITY: Sanitize timezone to prevent SQL injection
  const safeTz = sanitizeTimezone(timezone)

  // Determine SQL grouping based on reportType
  // Time-based periods are returned as the INSTANT the bucket starts (midnight / hour on the
  // venue clock): formatPeriod/formatPeriodLabel and the dashboard format them in the venue zone.
  // Venue wall clock of the UTC column. A single `AT TIME ZONE tz` read the stored UTC value
  // as if it were local time: a 20:00 sale was bucketed on the next day, at hour 02.
  // Día de negocio (hz:117e7d39:D6): con `diaDeNegocio`, el día, la semana, el mes y el día de la semana se cuentan sobre la hora local
  // menos el corte (la venta de la 1:30 del sábado es del viernes) y cada barra empieza a las 4:00. Las horas no cambian.
  const agruparPor = (columna: string): string | null => {
    const wall = localWallClockRaw(safeTz, columna)
    switch (reportType) {
      case 'hours':
        return localInstantRaw(safeTz, `DATE_TRUNC('hour', ${wall})`)
      case 'days':
      case 'weeks':
      case 'months': {
        const unidad = ({ days: 'day', weeks: 'week', months: 'month' } as const)[reportType]
        return diaDeNegocio ? truncarAlNegocioSqlRaw(safeTz, columna, unidad) : localInstantRaw(safeTz, `DATE_TRUNC('${unidad}', ${wall})`)
      }
      case 'hourlySum':
        // Group by hour of day (0-23)
        return `EXTRACT(HOUR FROM ${wall})`
      case 'dailySum':
        // Group by day of week (0=Sunday, 6=Saturday)
        return `EXTRACT(DOW FROM ${wall}${diaDeNegocio ? ` - INTERVAL '${HORA_DE_CORTE} hours'` : ''})`
      default:
        return null
    }
  }
  // D93 («B», como Square): órdenes y cobros van a la barra de su hora REAL (la del aparato si se hicieron sin internet; si no, la
  // llegada), la misma que el rango de arriba (`enElRango`), para que las barras sigan sumando la cabecera. Sin calificar a propósito:
  // la consulta de comisiones de plataforma la reescribe a `p.`. Las comisiones del personal (sin esa columna) van por su `createdAt`.
  const groupByExpressionOrNull = agruparPor(sqlHoraReal())
  if (!groupByExpressionOrNull) return { periods: [], legacyUnavailable: false }
  const groupByExpression: string = groupByExpressionOrNull
  const commissionGroupByExpression = agruparPor('"createdAt"') as string
  const orderByExpression = 'period'
  const rangoHoraReal = sqlRangoHoraReal('', '$2::timestamp', '$3::timestamp')

  // Optional merchant filter clause for raw SQL queries. D9.1: never the cash a TPV stamped with the merchant of its serial, and
  // no «orders with some payment of that merchant» any more (the order queries are skipped in the movement view).
  const merchantPaymentClause = merchantAccountId ? `AND "merchantAccountId" = $4 AND NOT ${sqlEsEfectivoDelCajon()}` : ''
  const merchantPlatformClause = merchantAccountId ? `AND p."merchantAccountId" = $4 AND NOT ${sqlEsEfectivoDelCajon('p')}` : ''
  const merchantCommissionClause = merchantAccountId
    ? `AND "paymentId" IN (SELECT id FROM "Payment" WHERE "merchantAccountId" = $4 AND NOT ${sqlEsEfectivoDelCajon()})`
    : ''

  // Query order metrics grouped by period
  // Using subtotal for gross_sales (not total) to match accounting standards
  // The two lateral sums are the HIDDEN giveaways (promotions + NET-convention
  // cortesías with total=0 — same discriminator as HIDDEN_COMP_LINE_WHERE);
  // they get folded into gross_sales/discounts per row with the SAME
  // foldGiveawaysIntoSummary the headline uses, so the bars keep summing to it.
  // D6: the sales (collected accounts) and the open ones («Ventas diferidas», «Sin cobrar») come from the SAME statement, like the
  // headline (Codex r2 #3), and a period with only open accounts still gets its bar (Codex r1 #3).
  const orderMetricsQuery = `
    SELECT
      ${groupByExpression} as period,
      COALESCE(SUM(subtotal + ${sqlImpuestoQueSeCobraAparte()}) FILTER (WHERE cuenta.es_venta), 0) as gross_sales,
      -- D2: the service charges of the same accounts (grossSales = items + serviceCosts).
      COALESCE(SUM(${sqlCargosDeLaCuenta('"Order"')}) FILTER (WHERE cuenta.es_venta), 0) as service_costs,
      COALESCE(SUM("taxAmount") FILTER (WHERE cuenta.es_venta), 0) as taxes,
      -- EFFECTIVE discount per order (header can exceed the subtotal since B2/B2c); same rule as the summary cards.
      COALESCE(SUM(LEAST("discountAmount", subtotal)) FILTER (WHERE cuenta.es_venta), 0) as discounts,
      COALESCE(SUM(promo."discount_cents") FILTER (WHERE cuenta.es_venta), 0) as promo_discount_cents,
      COALESCE(SUM(comp."given_away") FILTER (WHERE cuenta.es_venta), 0) as comp_given_away,
      COALESCE(SUM("remainingBalance") FILTER (WHERE cuenta.abierta), 0) as deferred_sales,
      COALESCE(SUM(cuenta.falta) FILTER (WHERE cuenta.abierta AND NOT cuenta.es_venta), 0) as unpaid_sales,
      COUNT(*) FILTER (WHERE cuenta.abierta AND NOT cuenta.es_venta AND cuenta.falta > 0.005) as unpaid_orders,
      COUNT(*) FILTER (WHERE cuenta.es_venta) as order_count,
      COALESCE(SUM(anticipo.aplicado) FILTER (WHERE cuenta.es_venta), 0) as prepayment_applied,
      COALESCE(SUM(abono.aplicado) FILTER (WHERE cuenta.es_venta), 0) as abono_aplicado,
      COALESCE(SUM(abono.comision) FILTER (WHERE cuenta.es_venta), 0) as abono_comision,
      COALESCE(SUM(abono.terceros) FILTER (WHERE cuenta.es_venta), 0) as abono_terceros
    FROM "Order"
    ${sqlLateralDeLaCuenta('"Order"')}
    LEFT JOIN LATERAL (
      SELECT SUM("discountCents") AS discount_cents
      FROM "OrderPromotion" WHERE "orderId" = "Order".id
    ) promo ON TRUE
    LEFT JOIN LATERAL (
      SELECT SUM("discountAmount") AS given_away
      FROM "OrderItem" WHERE "orderId" = "Order".id AND "isCortesia" = TRUE AND total = 0
    ) comp ON TRUE
    ${SQL_LATERAL_DEL_ANTICIPO}
    ${sqlLateralDelAbono(safeTz)}
    WHERE "venueId" = $1
      AND ${rangoHoraReal}
      -- Must mirror the summary filter so the period bars sum to the headline total (D6: the sales are the collected ones, see
      -- the FILTERs above; B3: whether a row is an account, an open TPV table in PENDING too, is in the cuenta flags).
      AND "Order".status NOT IN ('CANCELLED', 'DELETED')
      AND ${sqlOrdenSinTarjetasTexto('"Order".id')}
      -- Codex r3/r4: only a sale or an open account that owes something makes a bar (an imported REFUNDED account, or an open
      -- account given away whole, alone used to make a day of zeros).
      AND (cuenta.es_venta OR (cuenta.abierta AND (cuenta.falta > 0.005 OR "remainingBalance" <> 0)))
    GROUP BY ${groupByExpression}
    ORDER BY ${orderByExpression}
  `

  // Query payment metrics grouped by period — payment-method clause appended
  // before GROUP BY so the filter narrows rows, not groups.
  // ⭐ Tarjetas de regalo (B5 r1, M-2): sin filtro de método, los cobros de las barras se cuentan como la cabecera —sin los de
  // cuentas de tarjetas—; con filtro es la vista de dinero y cuentan todos. El monto y la propina no cambian.
  // D10.1: como la cabecera, una devolución no es una transacción (NULL-safe: el `type` NULL de un cobro viejo sí cuenta).
  // D6 (Codex r4 #1): en la vista de ventas, sin los cobros de una cuenta abierta que todavía no es venta (WHERE de abajo).
  const cobrosQueCuentan = ` FILTER (WHERE "Payment".type IS DISTINCT FROM 'REFUND'${
    isFiltered ? '' : ` AND ${sqlOrdenSinTarjetasTexto('"Payment"."orderId"')} AND ${sqlPaymentIsNotReservationPrepayment('"Payment"').sql}`
  })`
  const paymentMetricsQuery = `
    SELECT
      ${groupByExpression} as period,
      COALESCE(SUM(amount), 0) as payment_amount,
      COALESCE(SUM("tipAmount"), 0) as tips,
      -- Redondeo de efectivo: same population as the headline's (the tips' payments), so the bars sum to it.
      COALESCE(SUM("cashRoundingAmount"), 0) as cash_rounding,
      -- D1: the third-party commission frozen on each charge, with the headline's population.
      COALESCE(SUM(${sqlComisionDeTerceros('', isFiltered, safeTz)}), 0) as tender_commissions,
      COUNT(*)${cobrosQueCuentan} as transaction_count
    FROM "Payment"
    WHERE "venueId" = $1
      AND ${rangoHoraReal}
      AND status = 'COMPLETED'
      ${isFiltered ? '' : `AND NOT ${sqlCobroDeCuentaSinCobrar('', safeTz)}`}
      ${merchantPaymentClause}
      ${paymentSqlClause}
    GROUP BY ${groupByExpression}
    ORDER BY ${orderByExpression}
  `

  // Query refunds grouped by period — REFUND Payments have negative amount and
  // (since 2026-04-19) negative tipAmount. Use ABS so "refunds" is a positive
  // magnitude matching the consumer contract of the non-raw aggregate above.
  // D6 (Codex r1 #2): in the sales view, the part of a refund that only returned a down payment (`reopenedAmount`, owed again in
  // «Sin cobrar») is not a sales refund, and the refunded tip only lowers `tips` (hz:nube0000:naa0573a) — same rule as the headline.
  // hz:89d0c1e8:D2: nor is the part that only returned money charged twice; same rule as the headline.
  // In the movement view every refund that went out counts, tip included, a gift-card cancellation too (Codex r2 #7).
  const refundsQuery = `
    SELECT
      ${groupByExpression} as period,
      COALESCE(SUM(${isFiltered ? 'ABS(amount) + ABS("tipAmount")' : `ABS(amount) - COALESCE("reopenedAmount", 0) - ${sqlDevueltoDeLoCobradoDeMas('"Payment"')}`}), 0) as refunds
    FROM "Payment"
    WHERE "venueId" = $1
      AND ${rangoHoraReal}
      AND type = 'REFUND'
      -- hz:2949dded:D2: sólo lo que de verdad salió, como la cabecera.
      AND status = 'COMPLETED'
      -- hz:fa9494ad:D14 (Codex c2 #5): el reverso de «Deshacer llegada» no devuelve dinero, como en la cabecera.
      AND ${sqlPaymentIsNotReservationPrepayment('"Payment"').sql}
      ${
        isFiltered
          ? ''
          : `AND ${sqlOrdenSinTarjetasTexto('"Payment"."orderId"')}
      -- hz:2949dded:D1: el ajuste de la app de reparto ya bajó la cuenta, como en la cabecera.
      AND ${sqlNoEsAjusteDeLaApp('"Payment"').sql}
      -- Codex r3 #1: igual que el resumen, la devolución de una cuenta cancelada o borrada no se resta (r4 H5: sin filtro).
      AND NOT EXISTS (SELECT 1 FROM "Order" o WHERE o.id = "Payment"."orderId" AND o.status IN ('CANCELLED', 'DELETED'))
      -- Ni la de un abono de encargo antes de su venta: ésa se resta en «Abonos de encargos».
      AND NOT EXISTS (SELECT 1 FROM "Order" o WHERE o.id = "Payment"."orderId" AND ${sqlAdelantado('"Payment"', 'o', safeTz)})`
      }
      ${merchantPaymentClause}
      ${paymentSqlClause}
    GROUP BY ${groupByExpression}
    ORDER BY ${orderByExpression}
  `

  // Query platform fees (Avoqado fees) grouped by period.
  // Source: TransactionCost.venueChargeAmount joined to Payment for venueId/date.
  // VenueTransaction.feeAmount is not currently synced from TransactionCost.
  const conAliasP = (sql: string) => sql.replace(/"createdAt"/g, 'p."createdAt"').replace(/"clientCreatedAt"/g, 'p."clientCreatedAt"')
  const platformFeesGroupBy = conAliasP(groupByExpression)
  const platformFeesOrderBy = conAliasP(orderByExpression)
  // Codex r4 H1 y A2: la misma comisión que la cabecera (costo con su cuota fija, o `Payment.feeAmount` del cobro sin costo).
  const platformFeesQuery = `
    SELECT
      ${platformFeesGroupBy} as period,
      COALESCE(SUM(${SQL_COMISION_DEL_COBRO}), 0) as platform_fees
    FROM "Payment" p
    LEFT JOIN "TransactionCost" tc ON tc."paymentId" = p.id
    WHERE p."venueId" = $1
      AND ${conAliasP(rangoHoraReal)}
      AND (tc."id" IS NOT NULL OR p."status" = 'COMPLETED')
      ${isFiltered ? '' : `AND NOT ${sqlCobroDeCuentaSinCobrar('p', safeTz)}`}
      ${merchantPlatformClause}
      ${paymentSqlClauseWithPrefix}
    GROUP BY ${platformFeesGroupBy}
    ORDER BY ${platformFeesOrderBy}
  `

  // Query staff commissions grouped by period
  // When a payment-method filter is active, also constrain the inner Payment
  // subquery so only commissions for matching payments are aggregated.
  // Carril C2: las comisiones del personal cuentan también las ventas pagadas con saldo (ver `OpcionesDelFiltroDeMetodo`).
  const staffCommissionsPaymentInnerClause = isFiltered
    ? buildPaymentSqlClause(paymentMethod, cardType, '', { incluirMediosDeSistema: true })
    : ''
  const staffCommissionsPaymentSubquery = isFiltered
    ? `AND "paymentId" IN (SELECT id FROM "Payment" WHERE "venueId" = $1 ${staffCommissionsPaymentInnerClause})`
    : ''
  const staffCommissionsQuery = `
    SELECT
      ${commissionGroupByExpression} as period,
      COALESCE(SUM("netCommission"), 0) as staff_commissions
    FROM "CommissionCalculation"
    WHERE "venueId" = $1
      AND "createdAt" >= $2::timestamp
      AND "createdAt" <= $3::timestamp
      AND status != 'VOIDED'
      ${merchantCommissionClause}
      ${staffCommissionsPaymentSubquery}
    GROUP BY ${commissionGroupByExpression}
    ORDER BY ${orderByExpression}
  `

  // Execute all queries in parallel
  // When merchantAccountId is provided, it becomes the 4th parameter ($4) for all queries
  // 🔴 El rango va como TEXTO sin zona, no como Date.
  //
  // `Order.createdAt` y `Payment.createdAt` son `timestamp WITHOUT time zone` y
  // guardan UTC. Al pasar un Date, Prisma lo manda tipado como timestamptz y
  // Postgres lo convierte a la zona de la sesión antes de comparar: el rango se
  // corre 6 horas y las ventas del día quedan fuera. El resultado era `byPeriod`
  // VACÍO — la gráfica del POS decía "Sin datos para este periodo" mientras el
  // resumen de arriba mostraba $750 en ventas, la misma pantalla contradiciéndose.
  //
  // Con el valor como texto (`2026-08-03T17:32:06.455`) y `$2::timestamp` en la
  // query, Postgres compara timestamp contra timestamp, sin conversión de por medio.
  const rangeStart = startDate.toISOString().slice(0, 23)
  const rangeEnd = endDate.toISOString().slice(0, 23)
  const queryParams: [string, string, string, ...string[]] = merchantAccountId
    ? [venueId, rangeStart, rangeEnd, merchantAccountId]
    : [venueId, rangeStart, rangeEnd]

  // Under a payment-method filter, skip order-derived queries entirely — their
  // results would be misleading because a single order can't be split per method.
  type FilaDeOrdenes = {
    period: Date | number
    gross_sales: number
    service_costs: number
    taxes: number
    discounts: number
    promo_discount_cents: number
    comp_given_away: number
    deferred_sales: number
    unpaid_sales: number
    unpaid_orders: bigint
    order_count: bigint
    prepayment_applied: number
    abono_aplicado: number
    abono_comision: number
    abono_terceros: number
  }
  const [orderMetrics, paymentMetrics, refundsMetrics, platformFeesMetrics, staffCommissionsMetrics] = await Promise.all([
    isFiltered ? Promise.resolve([] as FilaDeOrdenes[]) : prisma.$queryRawUnsafe<FilaDeOrdenes[]>(orderMetricsQuery, ...queryParams),
    prisma.$queryRawUnsafe<
      Array<{
        period: Date | number
        payment_amount: number
        tips: number
        cash_rounding: number
        tender_commissions: number
        transaction_count: bigint
      }>
    >(paymentMetricsQuery, ...queryParams),
    prisma.$queryRawUnsafe<Array<{ period: Date | number; refunds: number }>>(refundsQuery, ...queryParams),
    prisma.$queryRawUnsafe<Array<{ period: Date | number; platform_fees: number }>>(platformFeesQuery, ...queryParams),
    prisma.$queryRawUnsafe<Array<{ period: Date | number; staff_commissions: number }>>(staffCommissionsQuery, ...queryParams),
  ])

  // Create maps for quick lookup
  // Use String(Number()) to normalize Decimal/BigInt types from PostgreSQL
  const paymentMap = new Map(paymentMetrics.map(p => [String(Number(p.period)), p]))
  const refundsMap = new Map(refundsMetrics.map(r => [String(Number(r.period)), r]))
  const platformFeesMap = new Map(platformFeesMetrics.map(c => [String(Number(c.period)), c]))
  const staffCommissionsMap = new Map(staffCommissionsMetrics.map(c => [String(Number(c.period)), c]))
  const orderMetricsMap = new Map(orderMetrics.map(o => [String(Number(o.period)), o]))

  // Debug logging for dailySum/hourlySum
  if (reportType === 'dailySum' || reportType === 'hourlySum') {
    logger.info(`[SalesSummary] ${reportType} orderMetrics keys:`, Array.from(orderMetricsMap.keys()))
    logger.info(
      `[SalesSummary] ${reportType} orderMetrics values:`,
      orderMetrics.map(o => ({ period: o.period, gross_sales: o.gross_sales })),
    )
  }

  // ⚠️ MindForm legacy QR bridge — merge legacy QR into the time-series so the
  // period bars sum to the legacy-inclusive headline total. Delete with the
  // rest of the MindForm QR bridge when native QR ships.
  let legacyPeriodMap = new Map<string, LegacyPeriodMetric>()
  let legacyUnavailable = false
  // D9.1: the legacy QR rows have no merchant account — with a merchant chosen they are not part of the bars.
  if (venueId === MINDFORM_NEW_VENUE_ID && (reportType as string) !== 'summary' && !merchantAccountId) {
    // Single source of truth for which legacy rows the active filter admits.
    // QR_LEGACY never reaches here (getSalesSummary short-circuits it).
    const admission = legacyAdmission(paymentMethod, cardType)
    if (admission.include) {
      const legacyPeriod = await getLegacyPeriodMetrics(
        startDate.toISOString(),
        endDate.toISOString(),
        reportType as LegacyPeriodReportType,
        timezone,
        admission.method,
        diaDeNegocio, // la misma regla que las barras nativas: nunca dos barras el mismo día
      )
      legacyPeriodMap = new Map(legacyPeriod.rows.map(r => [r.periodKey, r]))
      legacyUnavailable = legacyPeriod.unavailable
    }
  }

  // Generate all periods for summary report types (fill zeros for missing periods)
  const allPeriods = generateAllPeriods(reportType, diaDeNegocio)

  // Combine metrics by period — use allPeriods for summary types (0-23 / 0-6
  // already cover any legacy buckets); otherwise drive from whichever native
  // metric source has rows (payment under filter; order metrics in the default
  // path), then union in any legacy-only periods so they still render.
  let periodsToProcess: Array<Date | number>
  if (allPeriods.length > 0) {
    periodsToProcess = allPeriods
  } else {
    // Codex r5 (H1): también los periodos que sólo traen cobros, devoluciones o comisión (una devolución otro día sin pedidos nuevos):
    // antes la barra se descartaba y la gráfica no sumaba la cabecera. Por clave, en orden de tiempo.
    const porClave = new Map<string, Date | number>()
    // Codex D93 r1 #1: y las de comisión del personal SOLA (su cobro ahora puede caer en otra barra por su hora real).
    // D6 (Codex r1 #3): `orderMetrics` trae también el periodo de una cuenta abierta SOLA (ya no es venta; sin eso desaparecía).
    for (const filas of [isFiltered ? [] : orderMetrics, paymentMetrics, refundsMetrics, platformFeesMetrics, staffCommissionsMetrics])
      for (const f of filas) if (!porClave.has(String(Number(f.period)))) porClave.set(String(Number(f.period)), f.period)
    const nativePeriods = [...porClave.entries()].sort(([a], [b]) => Number(a) - Number(b)).map(([, period]) => period)
    const seen = new Set(porClave.keys())
    const legacyOnly: Array<Date | number> = []
    for (const key of legacyPeriodMap.keys()) {
      if (!seen.has(key)) legacyOnly.push(new Date(Number(key))) // epoch-ms key → Date for formatPeriod
    }
    periodsToProcess = [...nativePeriods, ...legacyOnly].sort((a, b) => Number(a) - Number(b)) // Codex r6: los legacy, en su lugar
  }

  // Un byPeriod vacío deja la gráfica del POS en "Sin datos para este periodo"
  // mientras el resumen de arriba muestra ventas — la pantalla se contradice sola.
  // Cuando pase, este log dice de dónde vino el vacío en vez de obligar a repetir
  // toda la investigación.
  if (periodsToProcess.length === 0) {
    logger.warn(
      `[SalesSummary] byPeriod VACÍO — reportType=${reportType} isFiltered=${isFiltered} ` +
        `orderMetrics=${orderMetrics.length} paymentMetrics=${paymentMetrics.length} ` +
        `allPeriods=${allPeriods.length} rango=${startDate.toISOString()}..${endDate.toISOString()}`,
    )
  }

  const result: TimePeriodMetrics[] = periodsToProcess.map(periodValue => {
    const periodKey = String(Number(periodValue))
    const order = orderMetricsMap.get(periodKey)
    const payment = paymentMap.get(periodKey)
    const refund = refundsMap.get(periodKey)
    const platformFee = platformFeesMap.get(periodKey)
    const staffCommission = staffCommissionsMap.get(periodKey)

    // MindForm legacy QR contribution for this period (0 if none). Folded into
    // the formulas below so each period rolls up to the Part D summary total.
    const legacy = legacyPeriodMap.get(periodKey)
    const legacyAmount = legacy ? legacy.amount : 0
    const legacyTips = legacy ? legacy.tips : 0
    const legacyCount = legacy ? legacy.count : 0

    // Order-derived metrics are null when filtered (order rows can't be honestly
    // split per payment bucket). When NOT filtered, legacy sold real food so its
    // amount folds into grossSales (and therefore items/netSales).
    // Hidden giveaways (promos + NET-convention comps) fold with the SAME
    // function as the headline so the period bars keep summing to it.
    const { grossSales, discounts } = foldGiveawaysIntoSummary(
      {
        grossSales: isFiltered ? null : Number(order?.gross_sales || 0) + Number(order?.service_costs || 0) + legacyAmount,
        items: null,
        discounts: isFiltered ? null : Number(order?.discounts || 0),
      },
      Number(order?.promo_discount_cents || 0),
      Number(order?.comp_given_away || 0),
    )
    const taxes = isFiltered ? null : Number(order?.taxes || 0)
    const deferredSales = isFiltered ? null : Number(order?.deferred_sales || 0)
    const unpaidSales = isFiltered ? null : round2(Number(order?.unpaid_sales || 0))
    const unpaidOrders = isFiltered ? null : Number(order?.unpaid_orders || 0)
    const serviceCosts = isFiltered ? null : Number(order?.service_costs || 0)

    // Payment-derived metrics are always present; legacy tips/count always count.
    const refunds = Number(refund?.refunds || 0)
    const tips = Number(payment?.tips || 0) + legacyTips
    const platformFees = Number(platformFee?.platform_fees || 0) + Number(order?.abono_comision || 0)
    const staffCommissions = Number(staffCommission?.staff_commissions || 0)
    const paymentAmount = Number(payment?.payment_amount || 0)
    const tenderCommissions = round2(Number(payment?.tender_commissions || 0) + Number(order?.abono_terceros || 0))

    // grossSales already includes legacyAmount (unfiltered), so netSales does too.
    const netSales = grossSales !== null && discounts !== null ? grossSales - discounts - refunds : null

    // Mexico model: taxes are already included in prices, NOT added on top.
    // Total Collected = Net Sales + Tips - Platform Fees (actual cash flow).
    // Under filter, derive from filtered payment volume directly; legacy volume
    // (amount + tips) is added on top in both branches. Note `tips` already
    // includes legacyTips, so only legacyAmount is added explicitly here.
    const totalCollected = isFiltered
      ? paymentAmount + tips - platformFees - tenderCommissions + legacyAmount
      : netSales !== null
        ? netSales + tips - platformFees - tenderCommissions - Number(order?.prepayment_applied || 0) - Number(order?.abono_aplicado || 0)
        : 0
    // Net Profit = Net Sales - Platform Fees - Third-party fees - Staff Commissions (true profit).
    // netSales already includes legacyAmount when unfiltered; under filter add it.
    const netProfit = isFiltered
      ? paymentAmount - platformFees - tenderCommissions - staffCommissions + legacyAmount
      : netSales !== null
        ? netSales - platformFees - tenderCommissions - staffCommissions
        : 0

    return {
      period: formatPeriod(periodValue, reportType, timezone),
      periodLabel: formatPeriodLabel(periodValue, reportType, timezone),
      metrics: {
        grossSales,
        // items = gross without the service charges (D2), like the headline.
        items: grossSales !== null && serviceCosts !== null ? round2(grossSales - serviceCosts) : null,
        serviceCosts,
        discounts,
        refunds,
        netSales,
        deferredSales,
        taxes,
        tips,
        platformFees,
        staffCommissions,
        commissions: platformFees, // Legacy field for backwards compatibility
        totalCollected,
        netProfit,
        transactionCount: Number(payment?.transaction_count || 0) + legacyCount,
        unpaidSales,
        unpaidOrders,
        tenderCommissions,
        cashRounding: round2(Number(payment?.cash_rounding || 0)),
      },
    }
  })

  return { periods: result, legacyUnavailable }
}

/**
 * Generate all periods for summary report types (to show $0 for missing periods)
 */
function generateAllPeriods(reportType: ReportType, diaDeNegocio = false): number[] {
  switch (reportType) {
    case 'hourlySum':
      // All 24 hours: 0-23; con el día de negocio (hz:117e7d39:D6), desde el corte: 4…23, 0…3
      return horasDesdeElCorte(diaDeNegocio ? HORA_DE_CORTE : 0)
    case 'dailySum':
      // All 7 days: 0=Sunday to 6=Saturday
      return Array.from({ length: 7 }, (_, i) => i)
    default:
      // For other report types, return empty (use actual data)
      return []
  }
}

/**
 * Format period value for API response
 */
function formatPeriod(period: Date | number, reportType: ReportType, _timezone: string): string {
  if (reportType === 'hourlySum') {
    // Hour of day (0-23)
    return String(period).padStart(2, '0') + ':00'
  }
  if (reportType === 'dailySum') {
    // Day of week (0=Sunday)
    const days = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']
    return days[Number(period)] || String(period)
  }
  // ISO date string for time-based periods
  if (period instanceof Date) {
    return period.toISOString()
  }
  return String(period)
}

/**
 * Format human-readable period label
 */
function formatPeriodLabel(period: Date | number, reportType: ReportType, timezone: string): string {
  if (reportType === 'hourlySum') {
    const hour = Number(period)
    const suffix = hour >= 12 ? 'PM' : 'AM'
    const displayHour = hour === 0 ? 12 : hour > 12 ? hour - 12 : hour
    return `${displayHour}:00 ${suffix}`
  }
  if (reportType === 'dailySum') {
    const dia = formatPeriod(period, reportType, timezone)
    return DIAS_DE_LA_SEMANA[dia] ?? dia
  }
  if (period instanceof Date) {
    // Format based on report type
    const options: Intl.DateTimeFormatOptions = { timeZone: timezone }
    switch (reportType) {
      case 'hours':
        options.hour = '2-digit'
        options.minute = '2-digit'
        options.day = 'numeric'
        options.month = 'short'
        break
      case 'days':
        options.weekday = 'short'
        options.day = 'numeric'
        options.month = 'short'
        break
      case 'weeks':
        options.day = 'numeric'
        options.month = 'short'
        break
      case 'months':
        options.month = 'long'
        options.year = 'numeric'
        break
    }
    return period.toLocaleDateString('es-MX', options)
  }
  return String(period)
}
