import { CfdiStatus, CfdiType } from '@prisma/client'

import { BadRequestError, ServiceUnavailableError } from '../../errors/AppError'
import prisma from '../../utils/prismaClient'
import { ESTADOS_DE_RESULTADOS_A_LA_VEZ, enParaleloAcotado } from '../../utils/concurrencyLimiter'
import { parseDbDateRange } from '../../utils/datetime'
import {
  getIncomeStatement,
  LIMITES_DEL_REPORTE,
  MENSAJE_MES_NO_CALCULADO,
  TIEMPO_MAXIMO_DEL_REPORTE_MS,
} from '../dashboard/accounting.dashboard.service'
import { resolveScopeOrNull } from './chartOfAccounts.service'
import { getAcreditablePagado } from './expense.service'
import { comoErrorDelMes } from './errorDelMes'
import { getSalesRetentionCents } from './salesRetention.service'

/**
 * IVA en flujo de efectivo (Capa B) — read-model HONESTO sobre las pólizas de cobro.
 *
 * En México el IVA se causa sobre **flujo de efectivo** (LIVA art. 1-B: cuando se cobran
 * efectivamente las contraprestaciones). Este resumen calcula el **IVA trasladado cobrado**
 * (lado VENTAS) del periodo a nivel del **contribuyente (org, RFC)** — sumando TODOS los
 * locales que comparten el RFC, porque la declaración mensual de IVA es por RFC, no por local.
 *
 * Decisiones fiscales (verificadas por workflow adversario 2026-06-16, ver memoria
 * `iva-flujo-diot-fiscal-spec`):
 *  - **Fuente = Payments** (vía `getIncomeStatement`), NO los CFDIs: `Cfdi.taxBreakdown` se escribe
 *    desde el XML timbrado pero ningún agregado lo usa; `Cfdi.taxCents` queda como **línea de contraste**.
 *  - **IVA por el tratamiento de CADA renglón** (sellado > producto > 16 %): `baseGravableCents` =
 *    16 % + 8 % + 0 %; exento y no objeto aparte.
 *  - **IVA acreditable pagado = DISPONIBLE** (Fase 2 / Buzón de CFDIs): `getAcreditablePagado` suma el
 *    `ivaCents` de los gastos PAGADOS, deducibles y acreditables del periodo (lado proveedores); lo que se
 *    le retuvo al proveedor entra un mes después (LIVA 5-IV). Ya resta al IVA a cargo. El IVA que NOSOTROS retuvimos a proveedores (`ivaRetenidoTerceros`) se
 *    reporta APARTE (obligación a enterar, no resta). La **retención AL contribuyente** (lado ventas,
 *    cuando un cliente nos retiene) resta si se capturó (`SalesRetention`); si no, `null` — NUNCA 0 silencioso.
 *  - El número grande es **"IVA trasladado cobrado (causado)"**, NUNCA "IVA a cargo a enterar"; el
 *    `ivaAPagarPreliminar` ya descuenta el acreditable, pero sigue siendo preliminar por la retención
 *    de ventas que el contador aún no haya capturado.
 *
 * Gated PREMIUM (CFDI). Read-only (sin ActivityLog). Money en centavos enteros.
 */

const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/ // AAAA-MM con mes real 01-12

/**
 * I2 (revisión final): con menos de esto del presupuesto de la petición no se arranca otro estado de resultados. Una foto necesita
 * buscar el local, tomar una conexión y enumerar el mes antes de leer un solo libro; con menos de un segundo casi seguro vence, ocupa
 * una conexión para nada y el dueño ve el mismo REPORT_TIMEOUT. Fallar antes da el mismo mensaje sin esa carga.
 */
export const MINIMO_PARA_UN_ESTADO_DE_RESULTADOS_MS = 1_000

const DIOT_DISPONIBLE_MOTIVO =
  'La DIOT lista el IVA pagado a tus PROVEEDORES (lado gastos) por proveedor y tasa. Disponible en su propia vista (Buzón de CFDIs / Gastos).'

export interface IvaCashflowResult {
  needsFiscalSetup: boolean
  organizationId: string | null
  rfc: string | null
  period: string
  /** Locales del contribuyente incluidos en la suma. */
  venueIds: string[]
  // ── Lado VENTAS, por el tratamiento de cada renglón ──
  baseGravableCents: number
  /** Plan 4b · base de tasa 0 % del periodo (ya incluida en baseGravableCents). */
  tasa0BaseCents?: number
  /** Plan 4b · base exenta del periodo (fuera de baseGravableCents). */
  exentoBaseCents?: number
  /** Plan 4b · base no objeto de IVA del periodo (fuera de baseGravableCents). */
  noObjetoBaseCents?: number
  /**
   * B4b (D17) · ventas y devoluciones del periodo, dentro de lo fiscal, con IVA aproximado (su orden mezcla IVA y algo no se pudo
   * atribuir). 0 = todo se pudo atribuir; ausente = no se sabe (algún local no lo informó).
   */
  movimientosConIvaAproximado?: number
  /** IVA trasladado efectivamente cobrado en el periodo (LIVA art 1-B). */
  ivaTrasladadoCobradoCents: number
  /** IVA trasladado cobrado DESGLOSADO por tasa (clave = tasa string "0.16"/"0.08"); la declaración lo pide separado. */
  ivaTrasladadoPorTasaCents: Record<string, number>
  /** Contraste informativo: Σ Cfdi.taxCents de las facturas timbradas en el periodo MENOS el de las notas de crédito timbradas en el
   *  mismo periodo (cada comprobante por su propio stampedAt; NO es la base). */
  ivaAmparadoPorCfdiCents: number
  cfdiCount: number
  // ── Lado ENTRADAS (Fase 2 / Buzón de CFDIs) ──
  /** IVA de proveedores que se acredita en el periodo (resta al IVA a cargo). Ya trae `retenidoMesAnteriorCents`. */
  acreditablePagadoCents: number | null
  /** De lo acreditable, el IVA retenido a proveedores el mes anterior (LIVA 5-IV). */
  retenidoMesAnteriorCents?: number
  /** IVA retenido a proveedores este mes: se acredita el mes siguiente. */
  retenidoPorAcreditarCents?: number
  /** Retención de IVA AL contribuyente (lado ventas: un cliente nos retuvo). Ya restada; sin capturar → null. */
  retencionesCents: number | null
  /** IVA que el contribuyente RETUVO a proveedores — obligación SEPARADA a enterar (no resta aquí). */
  ivaRetenidoTercerosCents: number | null
  saldoAFavorAplicadoCents: number | null
  // ── Derivados (PRELIMINARES) ──
  /** Trasladado − (acreditable||0) − (retenciones||0) − (saldoAplicado||0), sin negativos. */
  ivaAPagarPreliminarCents: number
  /** Saldo a favor del periodo (magnitud positiva) si el neto fuera negativo. */
  saldoAFavorDelPeriodoCents: number
  // ── Flags de honestidad ──
  computedAt16Percent: boolean
  acreditableDisponible: boolean
  diotDisponible: boolean
  /** El cálculo es parcial: falta el IVA de gastos (acreditable). */
  incompletoPorFaltaDeGastos: boolean
  /** El RFC opera en venues de más de una organización Avoqado (igual se suman). */
  rfcSpansMultipleOrgs: boolean
  /** Nada que declarar en el periodo: ni ventas ni devoluciones (B4b, R5-10), ni gastos pagados, ni retenciones → recordar declarar en ceros. */
  zeroActivity: boolean
  /** B4b (R5-10) · devoluciones del periodo en todos los locales del RFC. */
  refundCount?: number
  /** DIOT (lado proveedores) — stub honesto, no se genera. */
  diot: { disponible: boolean; motivo: string }
}

const emptyResult = (period: string, scope: { organizationId: string; rfc: string } | null): IvaCashflowResult => ({
  needsFiscalSetup: scope === null,
  organizationId: scope?.organizationId ?? null,
  rfc: scope?.rfc ?? null,
  period,
  venueIds: [],
  baseGravableCents: 0,
  ivaTrasladadoCobradoCents: 0,
  ivaTrasladadoPorTasaCents: {},
  ivaAmparadoPorCfdiCents: 0,
  cfdiCount: 0,
  acreditablePagadoCents: null,
  retencionesCents: null,
  ivaRetenidoTercerosCents: null,
  saldoAFavorAplicadoCents: null,
  ivaAPagarPreliminarCents: 0,
  saldoAFavorDelPeriodoCents: 0,
  computedAt16Percent: true,
  acreditableDisponible: false,
  diotDisponible: false,
  incompletoPorFaltaDeGastos: true,
  rfcSpansMultipleOrgs: false,
  zeroActivity: true,
  diot: { disponible: false, motivo: 'Configura la facturación (CFDI) de la sucursal para ver la DIOT.' },
})

/**
 * Resumen de IVA en flujo de efectivo del periodo para el contribuyente (org, RFC) del local.
 */
export async function getIvaCashflow(venueId: string, period: string): Promise<IvaCashflowResult> {
  if (!PERIOD_RE.test(period)) throw new BadRequestError('El periodo debe tener formato AAAA-MM (mes 01-12).')
  // I2 (revisión final): UN plazo para toda la petición. Los estados de resultados corren de dos en dos y cada foto puede durar
  // `TIEMPO_MAXIMO_DEL_REPORTE_MS`; sin un plazo común, un RFC con varios locales grandes pasaría el corte de 100 s del proxy.
  const plazo = Date.now() + TIEMPO_MAXIMO_DEL_REPORTE_MS

  const scope = await resolveScopeOrNull(venueId)
  if (!scope) return emptyResult(period, null)

  // Enumerar TODOS los locales del contribuyente por RFC (de Venue.rfc O FiscalEmisor.rfc),
  // case-insensitive (hay RFCs guardados en minúscula). NO filtrar por org: la declaración de
  // IVA cubre TODOS los locales del RFC, aunque estén en otra organización de Avoqado.
  const venues = await prisma.venue.findMany({
    where: {
      OR: [
        { rfc: { equals: scope.rfc, mode: 'insensitive' } },
        { fiscalEmisors: { some: { rfc: { equals: scope.rfc, mode: 'insensitive' } } } },
      ],
    },
    select: { id: true, organizationId: true, timezone: true },
  })
  // Defensivo: el local consultado siempre debe estar en el set.
  if (!venues.some(v => v.id === venueId)) {
    const self = await prisma.venue.findUnique({ where: { id: venueId }, select: { id: true, organizationId: true, timezone: true } })
    if (self) venues.push(self)
  }

  const venueIds = venues.map(v => v.id)
  const rfcSpansMultipleOrgs = new Set(venues.map(v => v.organizationId)).size > 1

  // period AAAA-MM → rango de día completo (strings, host-tz-safe vía parseDbDateRange).
  const [y, m] = period.split('-').map(Number)
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate()
  const fromStr = `${period}-01`
  const toStr = `${period}-${String(lastDay).padStart(2, '0')}`

  // IVA trasladado cobrado = suma del split de cada local (getIncomeStatement ya desglosa por el tratamiento
  // de cada renglón y reconcilia con las pólizas). Base y IVA se suman; el desglose por tasa se mergea.
  // B4b (Codex r5 R5-9): cada estado de resultados ocupa una conexión toda su foto ⇒ de dos en dos, nunca todos a la vez, y si uno
  // falla no arranca otro. El límite es por petición, no global del pool. I2: cada uno recibe como tiempo máximo lo que le QUEDA al
  // plazo de la petición; si ya no alcanza, no arranca y la petición falla con el texto mensual.
  // T6 M5: el IVA en flujo es de UN mes; si no se puede calcular, el texto es el mensual (salvo el de una venta, que nombra su folio).
  const incomes = await enParaleloAcotado(venues, ESTADOS_DE_RESULTADOS_A_LA_VEZ, async v => {
    const queda = plazo - Date.now()
    if (queda < MINIMO_PARA_UN_ESTADO_DE_RESULTADOS_MS) throw new ServiceUnavailableError(MENSAJE_MES_NO_CALCULADO, 'REPORT_TIMEOUT')
    return getIncomeStatement(v.id, { from: fromStr, to: toStr }, { ...LIMITES_DEL_REPORTE, tiempoMaximoMs: queda })
  }).catch((e: unknown) => {
    throw comoErrorDelMes(e)
  })
  const totalSalesCount = incomes.reduce((s, r) => s + r.metrics.salesCount, 0)
  const totalRefundCount = incomes.reduce((s, r) => s + r.metrics.refundCount, 0)
  const baseGravableCents = incomes.reduce((s, r) => s + r.fiscalRevenue.taxableBaseCents, 0)
  const sumaDe = (campo: 'tasa0BaseCents' | 'exentoBaseCents' | 'noObjetoBaseCents') =>
    incomes.reduce((s, r) => s + (r.fiscalRevenue[campo] ?? 0), 0)
  const ivaTrasladadoCobradoCents = incomes.reduce((s, r) => s + r.fiscalRevenue.ivaCents, 0)
  const ivaTrasladadoPorTasaCents: Record<string, number> = {}
  for (const r of incomes) {
    for (const [rate, cents] of Object.entries(r.fiscalRevenue.taxByRate)) {
      ivaTrasladadoPorTasaCents[rate] = (ivaTrasladadoPorTasaCents[rate] ?? 0) + cents
    }
  }

  // Contraste (NO base): IVA amparado por los CFDIs timbrados del periodo (eje = stampedAt). Las notas de crédito (EGRESO)
  // RESTAN su IVA (antes se sumaba: una venta extraída de la global contaba tres veces). Un complemento de pago no cuenta.
  const tz = venues.find(v => v.id === venueId)?.timezone || 'America/Mexico_City'
  const { from: fromUtc, to: toUtc } = parseDbDateRange(fromStr, toStr, tz)
  const cfdiPorTipo = await prisma.cfdi.groupBy({
    by: ['type'],
    where: {
      venueId: { in: venueIds },
      status: CfdiStatus.STAMPED,
      type: { in: [CfdiType.INGRESO, CfdiType.EGRESO] },
      stampedAt: { gte: fromUtc, lte: toUtc },
    },
    _sum: { taxCents: true },
    _count: { _all: true },
  })
  const ivaAmparadoPorCfdiCents = cfdiPorTipo.reduce((s, g) => s + (g.type === CfdiType.EGRESO ? -1 : 1) * (g._sum.taxCents ?? 0), 0)
  const cfdiCount = cfdiPorTipo.reduce((s, g) => s + g._count._all, 0)

  // Lado entradas (Fase 2): IVA acreditable pagado real del periodo (Buzón de CFDIs).
  const acreditable = await getAcreditablePagado(venueId, period)
  const acreditablePagadoCents = acreditable?.acreditablePagadoCents ?? 0
  const ivaRetenidoTercerosCents = acreditable?.ivaRetenidoTercerosCents ?? 0
  // Retención de IVA AL contribuyente (lado ventas): la que el contador capturó del periodo (clientes
  // morales que nos retuvieron). null si aún no la captura → NO se resta (no asumir 0 en silencio).
  const salesRet = await getSalesRetentionCents(scope.organizationId, scope.rfc, period)
  const retencionesCents = salesRet ? salesRet.ivaRetenidoCents : null
  const saldoAFavorAplicadoCents = null
  const neto = ivaTrasladadoCobradoCents - acreditablePagadoCents - (retencionesCents ?? 0) - (saldoAFavorAplicadoCents ?? 0)

  return {
    needsFiscalSetup: false,
    organizationId: scope.organizationId,
    rfc: scope.rfc,
    period,
    venueIds,
    baseGravableCents,
    tasa0BaseCents: sumaDe('tasa0BaseCents'),
    exentoBaseCents: sumaDe('exentoBaseCents'),
    noObjetoBaseCents: sumaDe('noObjetoBaseCents'),
    // B4b (D17): desconocido ≠ 0. Sólo se suma si TODOS los locales lo informan; si uno no, no se afirma nada.
    movimientosConIvaAproximado: incomes.every(r => r.fiscalRevenue.movimientosConIvaAproximado != null)
      ? incomes.reduce((s, r) => s + (r.fiscalRevenue.movimientosConIvaAproximado ?? 0), 0)
      : undefined,
    ivaTrasladadoCobradoCents,
    ivaTrasladadoPorTasaCents,
    ivaAmparadoPorCfdiCents,
    cfdiCount,
    acreditablePagadoCents,
    retenidoMesAnteriorCents: acreditable?.retenidoMesAnteriorCents ?? 0,
    retenidoPorAcreditarCents: acreditable?.retenidoPorAcreditarCents ?? 0,
    retencionesCents,
    ivaRetenidoTercerosCents,
    saldoAFavorAplicadoCents,
    ivaAPagarPreliminarCents: Math.max(0, neto),
    saldoAFavorDelPeriodoCents: neto < 0 ? -neto : 0,
    computedAt16Percent: false, // IVA por el tratamiento de cada renglón; sólo el importe libre (sin producto) cae al 16 %

    acreditableDisponible: true,
    diotDisponible: true,
    incompletoPorFaltaDeGastos: false,
    rfcSpansMultipleOrgs,
    // B4b (R5-10): «sin ventas» no es «sin movimientos». Un mes sólo con devoluciones tiene su flujo (negativo) y no es actividad cero.
    // hz:f2a864fc:D3: tampoco lo es un mes con gastos pagados (también los que no se acreditan: van en la DIOT) o con retenciones; en
    // ceros se pierde ese saldo a favor o falta enterar lo retenido.
    zeroActivity:
      totalSalesCount === 0 &&
      totalRefundCount === 0 &&
      !acreditable?.gastosPagados &&
      !acreditablePagadoCents &&
      !retencionesCents &&
      !salesRet?.isrRetenidoCents && // si le retuvieron ISR, hubo un ingreso que no está aquí
      !rfcSpansMultipleOrgs, // las retenciones que capturó el otro negocio del RFC no se ven desde éste
    refundCount: totalRefundCount,
    diot: { disponible: true, motivo: DIOT_DISPONIBLE_MOTIVO },
  }
}
