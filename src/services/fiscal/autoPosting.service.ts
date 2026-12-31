import { JournalEntrySource, JournalEntryType, OrderStatus, PaymentMethod, PaymentType, Prisma, TransactionStatus } from '@prisma/client'
import { formatInTimeZone } from 'date-fns-tz'

import { BadRequestError } from '../../errors/AppError'
import prisma from '../../utils/prismaClient'
import { parseDbDateRange, zonaValida } from '../../utils/datetime'
import { getMappings } from './accountMapping.service'
import { isPeriodLocked } from './accountingPeriodLock.service'
import { resolveScopeOrNull } from './chartOfAccounts.service'
import { postJournalEntry } from './journalEntry.service'
import { splitPaymentIvaByOrderRates, mezclaDesdeTasas } from './ivaMath'
import { grossByRateFromOrder, ordenParaIvaSelect, type OrdenParaIva, type RenglonParaIva } from './ivaDeOrden'
import { esDevolucionASaldoAFavor, paymentInFiscalScope, metodoParaAlcanceFiscal } from './fiscalScope'
import { generateCogsPolicyForVenue } from './cogs.service'
import { ivaDeDevolucion, processorDataDeDevoluciones } from './deliveryFiscalDelta'
import { contabilidadPausada, contabilidadPausadaError, esExclusionContable } from './exclusionContable'
import logger from '../../config/logger'
import { isGiftCardTenderKind } from '../giftCards/giftCardTender'
import { isExchangeCreditTenderKind } from '../exchanges/exchangePredicates'
import { isReservationPrepaymentTenderKind } from '../reservation/reservationPrepaymentPredicates'
import { WHERE_PAYMENT_IS_NOT_EXCHANGE_CREDIT } from '../exchanges/exchangeMarks'
import { comisionesPorCalcular } from '../payments/comisionPorCalcular'
import { METODO } from '../dashboard/salesSummaryExportLabels'

/**
 * Motor de POSTEO AUTOMÁTICO de pólizas (Capa B, slice 2). Genera asientos de doble partida
 * BALANCEADOS automáticamente desde los Payment COMPLETED, usando la AccountMapping del
 * contribuyente — para que el libro diario / balanza / reportes se llenen solos (sin captura manual).
 *
 * Modelo verificado por workflow adversario (2026-06-17, ver memoria `auto-posting-engine-spec`):
 *  - VENTA (tarjeta): DEBE banco (G+T−F) · DEBE comisión (F) · HABER ventas (base) · HABER IVA (208.01)
 *    · HABER propinas (T). Efectivo → DEBE caja (G+T), sin comisión. Σdebe == Σhaber al centavo (la
 *    comisión se cancela; el banco es el "plug"). `splitIvaIncluded` es identidad: net+tax==G exacto.
 *  - DEVOLUCIÓN (type=REFUND, montos negativos): espejo con lados invertidos, usa SALES_RETURN (402.01).
 *    Usa los montos de la PROPIA fila de refund (NO la venta original) → soporta devolución PARCIAL.
 *  - IVA cash-basis (LIVA 1-B): el IVA se causa al COBRAR → todo va a 208.01 (IVA trasladado cobrado).
 *  - Idempotente por `pay:${id}:v1` / `refund:${id}:v1` → re-correr el backfill NUNCA duplica.
 *  - Fecha de la póliza = día calendario del LOCAL (formatInTimeZone, tz-safe — evita la trampa bare-date).
 *  - DIFERIDO (otros slices): COGS (de inventario FIFO), IVA de comisión (necesita CFDI del procesador),
 *    tasas mixtas 0%/8%/exento (single 0.16 + flag), ADJUSTMENT (a revisión manual), cripto/no-MXN.
 *
 * Gated PREMIUM (CFDI) en la ruta/MCP. NO bloqueante: corre fuera del path del pago.
 */

const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/

/** Decimal/number de pesos → centavos enteros (magnitud con signo de origen). */
const toCents = (d: Prisma.Decimal | number | null): number => (d == null ? 0 : Math.round(Number(d) * 100))

/** Movimientos que el motor necesita mapeados para poder postear. */
const REQUIRED_MOVEMENTS = [
  'SALES_REVENUE',
  'SALES_RETURN',
  'IVA_OUTPUT',
  'CASH_RECEIPT',
  'BANK_RECEIPT',
  'TIPS_PAYABLE',
  'PROCESSOR_FEE',
] as const

export interface GenerateResult {
  needsFiscalSetup: boolean
  /** Movimientos sin cuenta asignada — el motor no postea hasta que se mapeen (Configuración contable). */
  missingMappings: string[]
  period: string | null
  /** Pagos elegibles encontrados. */
  candidates: number
  /** Pólizas nuevas generadas en esta corrida. */
  posted: number
  /** Ya estaban posteadas (idempotencia) — se omitieron. */
  alreadyPosted: number
  /** Pagos omitidos por reglas (cancelados/cero/cripto/ajuste, fuera del alcance fiscal, «Pagado en línea»). */
  skipped: number
  /**
   * Tarjetas de regalo (spec §7, fase 1): cobros que el motor NO postea —la venta de una tarjeta, lo pagado con saldo y la devolución a
   * saldo a favor—, porque su póliza correcta (pasivo de tarjetas) es la fase 2. El listado del contador los enseña con
   * `WHERE_PAGO_PENDIENTE_DE_REVISION_CONTABLE`.
   */
  pendientesDeRevision: number
  /**
   * D24: cobros y devoluciones con tarjeta cuya comisión todavía se está calculando. No se postean (la póliza quedaría con comisión 0
   * para siempre: su llave no se rehace); la siguiente corrida los toma ya con la comisión real.
   */
  pendientesDeCosto: number
  /** D24: de `pendientesDeCosto`, los que tienen el cálculo de la comisión agotado (DEAD_LETTER): no se resuelven solos, hay que revisarlos. */
  costoSinCalcular: number
  /** Costo de ventas del periodo posteado, en centavos (solo cuando se pasa `period` y hubo consumo). */
  cogsCents?: number
  /**
   * D16: pedidos cancelados cuya póliza espejo no se escribió porque una cuenta de su póliza original ya está inactiva (el espejo
   * anula con las MISMAS cuentas). Sólo sale si hubo alguno. `cuentas` dice cuáles reactivar («205.06 Propinas»); al reactivarlas
   * y volver a generar, el espejo se escribe.
   */
  espejosPendientesPorCuentaInactiva?: { pendientes: number; cuentas: string[] }
}

export type OrderItemRow = RenglonParaIva

interface PaymentRow {
  id: string
  amount: Prisma.Decimal
  tipAmount: Prisma.Decimal
  feeAmount: Prisma.Decimal
  /** D24: para saber si la comisión ya es la definitiva (`comisionesPorCalcular`). */
  netAmount?: Prisma.Decimal | null
  processorData?: unknown
  method: PaymentMethod
  type: PaymentType | null
  createdAt: Date
  merchantAccount: { fiscalConfig: { includeInAccounting: boolean } | null } | null
  ecommerceMerchant: { fiscalConfig: { includeInAccounting: boolean } | null } | null
  /** Tarjetas de regalo: la marca del tender de sistema (un REFUND la hereda del cobro). */
  tenderType?: { systemKind: string | null } | null
  order:
    | (OrdenParaIva & {
        status: OrderStatus
        orderNumber: string | null
        items?: Array<RenglonParaIva & { giftCardId?: string | null }>
      })
    | null
}

/**
 * Adaptador de compatibilidad para llamadores con sólo renglones. Un cobro debe pasar la orden completa
 * a `grossByRateFromOrder`: también necesita descuentos B2 y cargos por servicio. El CFDI comparte
 * `resolverTratamiento`, pero valida y construye sus propios conceptos SAT (B3a); no usa este reparto.
 * @deprecated Para cobros o comisiones usar grossByRateFromOrder con la orden completa.
 */
export function grossByRateForOrder(items: OrderItemRow[] | undefined): { rate: number; grossCents: number }[] {
  return grossByRateFromOrder({ items })
}

/** Construye las líneas BALANCEADAS de una póliza de VENTA. null si es una anomalía no posteable. */
export function buildSaleLines(
  p: PaymentRow,
  acct: (m: string) => string,
): { lines: { ledgerAccountId: string; debitCents: number; creditCents: number }[] } | null {
  const G = Math.abs(toCents(p.amount))
  const T = Math.abs(toCents(p.tipAmount))
  const F = Math.abs(toCents(p.feeAmount))
  // IVA por la tasa REAL de los productos de la orden (16%/8%/exento/mixto), no un 16% plano.
  // net + tax === G exacto, así la póliza sigue cuadrando al centavo.
  const { netCents, taxCents } = splitPaymentIvaByOrderRates(G, grossByRateFromOrder(p.order))
  const isCash = p.method === PaymentMethod.CASH
  // Efectivo ignora comisión; tarjeta neta la comisión del depósito.
  const depositCents = isCash ? G + T : G + T - F
  if (depositCents < 0) return null // comisión > cobro: anomalía, no postear

  const lines: { ledgerAccountId: string; debitCents: number; creditCents: number }[] = []
  if (depositCents > 0)
    lines.push({ ledgerAccountId: acct(isCash ? 'CASH_RECEIPT' : 'BANK_RECEIPT'), debitCents: depositCents, creditCents: 0 })
  if (!isCash && F > 0) lines.push({ ledgerAccountId: acct('PROCESSOR_FEE'), debitCents: F, creditCents: 0 })
  if (netCents > 0) lines.push({ ledgerAccountId: acct('SALES_REVENUE'), debitCents: 0, creditCents: netCents })
  if (taxCents > 0) lines.push({ ledgerAccountId: acct('IVA_OUTPUT'), debitCents: 0, creditCents: taxCents })
  if (T > 0) lines.push({ ledgerAccountId: acct('TIPS_PAYABLE'), debitCents: 0, creditCents: T })
  return lines.length >= 2 ? { lines } : null
}

/**
 * Líneas de una DEVOLUCIÓN (espejo invertido). Usa los montos de la propia fila refund.
 * El IVA sale de `ivaDeDevolucion` — la MISMA regla que el estado de resultados: la mezcla de la orden,
 * salvo el ajuste del proveedor de reparto con su `fiscalByRateCents` (spec KDS Uber [N-13]).
 */
export function buildRefundLines(
  p: PaymentRow,
  acct: (m: string) => string,
  processorData?: unknown,
  // hz:42319dbd:D2: la devolución de un centavo que completa un cobro de Mercado Pago regresa más comisión que lo devuelto: el banco recibe
  // la diferencia. En los demás sigue siendo una anomalía: su venta (comisión > cobro) tampoco se asienta.
  bancoRecibe = false,
): { lines: { ledgerAccountId: string; debitCents: number; creditCents: number }[] } | null {
  const rG = Math.abs(toCents(p.amount))
  const rT = Math.abs(toCents(p.tipAmount))
  // 0 si el procesador se queda la comisión (Stripe, terminales externas); en un cobro que deposita Avoqado, la comisión
  // revertida a prorrata (R13-5: costo negativo del reembolso).
  const rF = Math.abs(toCents(p.feeAmount))
  // Plan 4b: la mezcla por tasa de la póliza, como tratamientos (cada parte con su tasa: la misma aritmética), para que
  // `ivaDeDevolucion` lea las dos formas del mapa congelado. Su respaldo usa la misma mezcla corregida de la venta.
  const { netCents, taxCents } = ivaDeDevolucion(p.id, rG, processorData, mezclaDesdeTasas(grossByRateFromOrder(p.order)))
  const isCash = p.method === PaymentMethod.CASH
  const refundCents = rG + rT - rF
  if (refundCents < 0 && !bancoRecibe) return null

  const lines: { ledgerAccountId: string; debitCents: number; creditCents: number }[] = []
  if (netCents > 0) lines.push({ ledgerAccountId: acct('SALES_RETURN'), debitCents: netCents, creditCents: 0 })
  if (taxCents > 0) lines.push({ ledgerAccountId: acct('IVA_OUTPUT'), debitCents: taxCents, creditCents: 0 })
  if (rT > 0) lines.push({ ledgerAccountId: acct('TIPS_PAYABLE'), debitCents: rT, creditCents: 0 })
  if (refundCents !== 0)
    lines.push({
      ledgerAccountId: acct(isCash ? 'CASH_RECEIPT' : 'BANK_RECEIPT'),
      debitCents: Math.max(0, -refundCents),
      creditCents: Math.max(0, refundCents),
    })
  if (rF > 0) lines.push({ ledgerAccountId: acct('PROCESSOR_FEE'), debitCents: 0, creditCents: rF })
  return lines.length >= 2 ? { lines } : null
}

/** ¿El pago es elegible para auto-postear? (espejo de las exclusiones del read-model de ingresos). */
export function isEligible(p: PaymentRow): boolean {
  if (isExchangeCreditTenderKind(p.tenderType?.systemKind)) return false // el par sólo transfiere crédito, no dinero
  if (p.type === PaymentType.TEST) return false // pagos de prueba no son contables
  if (p.type === PaymentType.ADJUSTMENT) return false // semántica ambigua → revisión manual
  if (p.method === PaymentMethod.CRYPTOCURRENCY) return false // no-MXN → manual (diferido)
  if (p.order && p.order.status === OrderStatus.CANCELLED) return false // orden cancelada → sin ingreso
  if (Math.abs(toCents(p.amount)) === 0 && Math.abs(toCents(p.tipAmount)) === 0) return false // nada que registrar
  return true
}

/**
 * C4 (nota 1 del coordinador): todo lo de `WHERE_PAGO_CONTABILIZABLE` MENOS «orden no cancelada». Lo usa el listado del contador:
 * una venta de tarjetas devuelta entera deja su `Order` en CANCELLED, y con esa cláusula la venta y su cancelación desaparecerían
 * del listado (también de periodos que el contador ya registró a mano, que nunca vería el reverso).
 */
export const WHERE_PAGO_CONTABILIZABLE_SIN_ESTADO_DE_ORDEN = {
  AND: [
    WHERE_PAYMENT_IS_NOT_EXCHANGE_CREDIT,
    { status: TransactionStatus.COMPLETED },
    // NULL-safe: `type` es opcional y una fila vieja sin tipo cuenta como venta; `notIn` sola la descartaría (NOT IN con NULL).
    { OR: [{ type: null }, { type: { notIn: [PaymentType.TEST, PaymentType.ADJUSTMENT] } }] },
    { method: { not: PaymentMethod.CRYPTOCURRENCY } },
    // «Nada que registrar»: monto y propina en cero. Las dos columnas son NOT NULL con 2 decimales: `= 0` ⇔ 0 centavos.
    { NOT: { amount: 0, tipAmount: 0 } },
  ],
} satisfies Prisma.PaymentWhereInput

/**
 * B4 r1 (fix 3): en Prisma, lo mismo que el motor admite —su consulta (`COMPLETED`, orden no cancelada) más `isEligible`—. Va en `AND`
 * para combinarse sin pisar el `OR` de otra marca: `{ venueId, createdAt, AND: [WHERE_PAGO_CONTABILIZABLE, WHERE_PAGO_PENDIENTE_…] }`.
 * Una prueba de integración pasa las mismas filas por los dos y exige el mismo conjunto. El listado del contador (C4) usa la versión
 * sin el estado de la orden (arriba).
 */
export const WHERE_PAGO_CONTABILIZABLE = {
  AND: [WHERE_PAGO_CONTABILIZABLE_SIN_ESTADO_DE_ORDEN, { order: { status: { not: OrderStatus.CANCELLED } } }],
} satisfies Prisma.PaymentWhereInput

/**
 * ¿Este cobro es de tarjetas de regalo (venta de tarjetas o cobro con saldo) o una devolución a saldo a favor? Mismo criterio que
 * `WHERE_PAGO_PENDIENTE_DE_REVISION_CONTABLE` (la lista del contador; S8b la alineó). «Pagado en línea» no está aquí porque esa lista
 * no tiene clase para él: el motor lo omite aparte (hz:fa9494ad:D14).
 * Saldo a favor (spec 2026-10-30 §5.3): la devolución a saldo también, porque `buildRefundLines` la llevaría contra el banco
 * (BANK_RECEIPT) y el dinero nunca salió de ahí; su póliza (pasivo del sobre) es la fase 2 de la contabilidad de tarjetas.
 */
export function esPendienteDeRevisionContable(p: {
  type?: PaymentType | null
  tenderType?: { systemKind: string | null } | null
  order?: { items?: Array<{ giftCardId?: string | null }> } | null
}): boolean {
  if (isGiftCardTenderKind(p.tenderType?.systemKind)) return true
  if (esDevolucionASaldoAFavor(p)) return true
  return (p.order?.items ?? []).some(it => !!it.giftCardId)
}

/** El interruptor «En contabilidad» del comercio que trae la fila; sin comercio o sin configurar, `undefined`. */
const incluirDe = (p?: Pick<PaymentRow, 'merchantAccount' | 'ecommerceMerchant'>) =>
  p?.merchantAccount?.fiscalConfig?.includeInAccounting ?? p?.ecommerceMerchant?.fiscalConfig?.includeInAccounting

/**
 * De cada devolución: su cobro, si fue por Mercado Pago (hz:42319dbd:D2), y su venta —la raíz de la cadena o el cobro devuelto, como en
 * `sqlDeLasDevoluciones`— con el interruptor de su comercio (hz:42319dbd:D4: la fila de una liga devuelta no dice de qué comercio es).
 */
async function ventasDeLasDevoluciones(
  venueId: string,
  processorDataDe: Map<string, unknown>,
): Promise<Map<string, { cobroMp?: string; venta: string; incluir?: boolean }>> {
  const refs = [...processorDataDe].flatMap(([id, pd]) => {
    const { originalPaymentId: cobro, rootPaymentId: raiz } = (pd ?? {}) as { originalPaymentId?: unknown; rootPaymentId?: unknown }
    return typeof cobro === 'string' ? [{ id, cobro, venta: typeof raiz === 'string' ? raiz : cobro }] : []
  })
  if (refs.length === 0) return new Map()
  const ids = [...new Set(refs.flatMap(r => [r.cobro, r.venta]))]
  const cobros = await prisma.payment.findMany({
    where: { venueId, id: { in: ids } },
    select: {
      id: true,
      processor: true,
      merchantAccount: { select: { fiscalConfig: { select: { includeInAccounting: true } } } },
      ecommerceMerchant: { select: { fiscalConfig: { select: { includeInAccounting: true } } } },
    },
    take: ids.length,
    orderBy: { id: 'asc' },
  })
  const porId = new Map(cobros.map(c => [c.id, c]))
  return new Map(
    refs.map(({ id, cobro, venta }) => [
      id,
      { cobroMp: porId.get(cobro)?.processor === 'mercadopago' ? cobro : undefined, venta, incluir: incluirDe(porId.get(venta)) },
    ]),
  )
}

type ScopeDelLibro = { organizationId: string; rfc: string }

/** ¿La póliza de este cobro está en el libro del contribuyente (y cumple `y`)? */
async function laVentaEstaEnElLibro(
  { organizationId, rfc }: ScopeDelLibro,
  cobroId: string,
  y: Prisma.JournalEntryWhereInput = {},
): Promise<boolean> {
  const polizas = await prisma.journalEntry.count({
    where: { ...y, organizationId, rfc, status: 'POSTED', idempotencyKey: `pay:${cobroId}:v1` },
  })
  return polizas > 0
}

/**
 * hz:42319dbd:D2: ¿el libro cargó la comisión de este cobro en la cuenta donde hoy se revertiría, y esa cuenta todavía admite movimientos?
 * Se mira la línea y no sólo la póliza: si la cuenta asignada cambió, es de otro RFC, está inactiva o ya tiene subcuentas, revertirla ahí
 * inventaría utilidad o detendría la corrida (Codex r5 y r6). Se pregunta al momento de escribir: la venta pudo asentarla esta corrida u otra.
 */
const elLibroCargoLaComision = (scope: ScopeDelLibro, cobroId: string, cuentaDeComisiones: string): Promise<boolean> =>
  laVentaEstaEnElLibro(scope, cobroId, {
    lines: {
      some: { ledgerAccountId: cuentaDeComisiones, debitCents: { gt: 0 }, ledgerAccount: { isActive: true, isPostable: true } },
    },
  })

/**
 * Genera (o completa) las pólizas automáticas de los pagos COMPLETED de un local, y anula con su espejo las ya escritas
 * de un pedido que se canceló después (D15). Idempotente: re-correr no duplica. Si falta algún mapeo, no postea y lo reporta.
 */
export async function generatePoliciesForVenue(
  venueId: string,
  opts: { period?: string; actorStaffId?: string | null } = {},
): Promise<GenerateResult> {
  const period = opts.period ?? null
  const base: GenerateResult = {
    needsFiscalSetup: false,
    missingMappings: [],
    period,
    candidates: 0,
    posted: 0,
    alreadyPosted: 0,
    skipped: 0,
    pendientesDeRevision: 0,
    pendientesDeCosto: 0,
    costoSinCalcular: 0,
  }

  const scope = await resolveScopeOrNull(venueId)
  if (!scope) return { ...base, needsFiscalSetup: true }

  // IVA por producto, plan 4: con IVA mixto la contabilidad está pausada. Aviso temprano (sin candado) antes de cargar
  // mapeos y pagos; la verdad la decide cada póliza dentro de su transacción. La pausa es por organización: sale aunque
  // todos los pagos sean de un comercio fuera de la contabilidad (Review Focus 4).
  if (await contabilidadPausada(scope.organizationId)) throw contabilidadPausadaError()

  if (period) {
    if (!PERIOD_RE.test(period)) throw new BadRequestError('El periodo debe tener formato AAAA-MM (mes 01-12).')
    // D14: en un mes cerrado no entra nada (cada póliza lo vuelve a revisar en su transacción). Se dice primero, antes de
    // que falten mapeos o de que el costo de ventas, que es de mejor esfuerzo, se trague el rechazo y el contador lea «ya
    // estaban generadas». El código deja al panel decirlo en su idioma.
    if (await isPeriodLocked(scope.organizationId, scope.rfc, period)) {
      throw new BadRequestError(
        `El periodo ${period} está cerrado. Reábrelo desde «Cierre de periodo» para generar sus pólizas.`,
        'CONTABILIDAD_PERIODO_CERRADO',
      )
    }
  }

  // Mapeos movimiento→cuenta del contribuyente. Falta alguno requerido → no postear.
  const mapResult = await getMappings(venueId)
  const accountByMovement = new Map<string, string>()
  for (const m of mapResult.mappings) if (m.account) accountByMovement.set(m.movementType, m.account.id)
  const missing = REQUIRED_MOVEMENTS.filter(m => !accountByMovement.has(m))
  if (missing.length > 0) return { ...base, missingMappings: missing }
  const acct = (m: string): string => accountByMovement.get(m)!

  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
  // Una zona guardada inválida (legado «GMT-6») daba fechas inválidas y un 500 al generar: cae a Ciudad de México (D14).
  const tz = zonaValida(venue?.timezone)

  // Opt-in del efectivo en los libros fiscales (per contribuyente). Default false → el efectivo no se
  // postea salvo que el venue lo active; el gerencial lo sigue mostrando.
  const emisorScope = await prisma.fiscalEmisor.findFirst({
    where: { venueId },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { includeCashInAccounting: true },
  })
  const includeCashInAccounting = emisorScope?.includeCashInAccounting ?? false

  // Rango por periodo (tz-safe) si se pidió.
  let createdAt: { gte: Date; lte: Date } | undefined
  if (period) {
    const [y, m] = period.split('-').map(Number)
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate()
    const { from, to } = parseDbDateRange(`${period}-01`, `${period}-${String(lastDay).padStart(2, '0')}`, tz)
    createdAt = { gte: from, lte: to }
  }

  const pageSize = 200
  let cursor: string | undefined
  while (true) {
    const payments = (await prisma.payment.findMany({
      take: pageSize,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      where: {
        venueId,
        status: TransactionStatus.COMPLETED,
        ...(createdAt ? { createdAt } : {}),
        order: { status: { not: OrderStatus.CANCELLED } },
      },
      select: {
        id: true,
        amount: true,
        tipAmount: true,
        feeAmount: true,
        netAmount: true,
        processorData: true,
        method: true,
        type: true,
        createdAt: true,
        // Toggle por-merchant: excluir un merchant de los libros fiscales (no del gerencial).
        merchantAccount: { select: { fiscalConfig: { select: { includeInAccounting: true } } } },
        ecommerceMerchant: { select: { fiscalConfig: { select: { includeInAccounting: true } } } },
        // Tarjetas de regalo: la marca del tender de sistema.
        tenderType: { select: { systemKind: true } },
        order: {
          select: {
            status: true,
            orderNumber: true,
            ...ordenParaIvaSelect,
            // Tarjetas de regalo: la marca de cada renglón (mismos renglones, mismo tope, mismo orden que la póliza).
            items: { ...ordenParaIvaSelect.items, select: { ...ordenParaIvaSelect.items.select, giftCardId: true } },
          },
        },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    })) as PaymentRow[]

    const eligible = payments.filter(isEligible)
    base.candidates += eligible.length
    base.skipped += payments.length - eligible.length // TEST/ajuste/cripto/cero (cancelados ya filtrados por la query)

    // Idempotencia: precarga las claves ya posteadas para no re-postear ni recontar.
    const keys = eligible.map(p => (p.type === PaymentType.REFUND ? `refund:${p.id}:v1` : `pay:${p.id}:v1`))
    const existing = new Set(
      (
        await prisma.journalEntry.findMany({
          where: { organizationId: scope.organizationId, rfc: scope.rfc, idempotencyKey: { in: keys } },
          select: { idempotencyKey: true },
          take: keys.length,
          orderBy: { id: 'asc' },
        })
      ).map(e => e.idempotencyKey),
    )

    const processorDataDeAjustes = await processorDataDeDevoluciones(
      venueId,
      eligible.filter(p => (toCents(p.amount) < 0 || p.type === PaymentType.REFUND) && !existing.has(`refund:${p.id}:v1`)).map(p => p.id),
    )

    const ventas = await ventasDeLasDevoluciones(venueId, processorDataDeAjustes)

    const porPostear: Array<{ p: PaymentRow; isRefund: boolean; key: string; siEstaSuVenta?: string }> = []
    for (const p of eligible) {
      // Tarjetas de regalo (spec §7, fase 1): ni la venta de una tarjeta ni lo pagado con saldo se postean; el motor los trataría como
      // venta con entrada a banco. Se cuentan y el contador los ve en «pendientes de revisión contable».
      if (esPendienteDeRevisionContable(p)) {
        base.pendientesDeRevision++
        continue
      }
      // hz:fa9494ad:D14 (#12): «Pagado en línea» no entró al banco ese día (la póliza lo llevaría con entrada a banco) y la lista del
      // contador no tiene clase para él: ni póliza ni pendiente, como el depósito de la reserva. Va después de las tarjetas: en una
      // cuenta de tarjetas la lista sí lo enseña y cuenta allá.
      if (isReservationPrepaymentTenderKind(p.tenderType?.systemKind)) {
        base.skipped++
        continue
      }
      // Alcance fiscal configurable: merchant excluido o efectivo sin opt-in → no se postea a los libros
      // (el gerencial lo sigue mostrando). Mismo predicado que el read-model de ingresos.
      // Una devolución es type=REFUND O cualquier pago con monto NEGATIVO (voids/ajustes legacy que el
      // read-model de ingresos también resta). Enrutar por SIGNO evita contar un negativo como venta positiva.
      const isRefund = toCents(p.amount) < 0 || p.type === PaymentType.REFUND
      // Una devolución sigue el alcance de su VENTA (`originalMethod`), no el medio con que salió el dinero.
      const metodoAlcance = isRefund ? metodoParaAlcanceFiscal(p.method, processorDataDeAjustes.get(p.id)) : p.method
      const propio = incluirDe(p)
      const venta = ventas.get(p.id)
      const enAlcance = paymentInFiscalScope(metodoAlcance, propio ?? venta?.incluir, includeCashInAccounting)
      // hz:42319dbd:D4: la devolución que no dice de qué comercio es entraba siempre. Si el de su venta está excluido, ahora sólo entra a
      // anular una venta que ya está en el libro. La que sí dice su comercio (terminal) sigue como estaba: excluida, no entra.
      const siEstaSuVenta = !enAlcance && propio === undefined && metodoAlcance !== PaymentMethod.CASH ? venta?.venta : undefined
      if (!enAlcance && !siEstaSuVenta) {
        base.skipped++
        continue
      }
      const key = isRefund ? `refund:${p.id}:v1` : `pay:${p.id}:v1`
      if (existing.has(key)) {
        base.alreadyPosted++
        continue
      }
      porPostear.push({ p, isRefund, key, siEstaSuVenta })
    }

    // D24: la comisión de un cobro o devolución con tarjeta puede seguir calculándose (costo diferido, costo negativo del reembolso).
    // Una póliza con la provisional (comisión 0) quedaría fija; se salta, se cuenta y la siguiente corrida la toma ya calculada.
    const comisiones = await comisionesPorCalcular(
      venueId,
      porPostear.map(({ p }) => p),
    )
    for (const { p, isRefund, key, siEstaSuVenta } of porPostear) {
      // Se mira al escribir y no antes: la venta pudo asentarla esta misma corrida.
      if (siEstaSuVenta && !(await laVentaEstaEnElLibro(scope, siEstaSuVenta))) {
        base.skipped++
        continue
      }
      const comision = comisiones.get(p.id)
      if (comision) {
        base.pendientesDeCosto++
        if (comision === 'SIN_CALCULAR') base.costoSinCalcular++
        continue
      }
      // hz:42319dbd:D2: la comisión que regresó Mercado Pago sólo se revierte donde el libro la había cargado con la venta. Si no está ahí
      // (comercio excluido, mes cerrado sin la venta, otra cuenta asignada), la póliza de la devolución sale sin comisión, como antes de D2.
      const cobroMp = ventas.get(p.id)?.cobroMp
      const sinComision = cobroMp !== undefined && !(await elLibroCargoLaComision(scope, cobroMp, acct('PROCESSOR_FEE')))
      const built = isRefund
        ? buildRefundLines(
            sinComision ? { ...p, feeAmount: new Prisma.Decimal(0) } : p,
            acct,
            processorDataDeAjustes.get(p.id),
            cobroMp !== undefined,
          )
        : buildSaleLines(p, acct)
      if (!built) {
        base.skipped++ // anomalía no balanceable (ej. comisión > cobro)
        continue
      }
      const date = formatInTimeZone(p.createdAt, tz, 'yyyy-MM-dd')
      const num = p.order?.orderNumber != null ? `#${p.order.orderNumber} ` : ''
      await postJournalEntry(
        venueId,
        {
          date,
          type: isRefund ? JournalEntryType.EGRESO : JournalEntryType.INGRESO,
          source: isRefund ? JournalEntrySource.REFUND : JournalEntrySource.PAYMENT,
          sourceId: p.id,
          idempotencyKey: key,
          concept: `${isRefund ? 'Devolución' : 'Venta'} ${num}· ${METODO[p.method] ?? p.method}`,
          venueId,
          lines: built.lines,
        },
        { staffId: opts.actorStaffId ?? null },
      )
      base.posted++
    }

    if (payments.length < pageSize) break
    cursor = payments[payments.length - 1].id
  }

  // Costo de ventas del periodo (best-effort): traspasa el costo del inventario consumido a la cuenta de
  // costo de ventas. Solo con `period` (es agregado). No bloquea si falla ni si faltan los mapeos.
  if (period) {
    try {
      const cogs = await generateCogsPolicyForVenue(venueId, period, opts.actorStaffId ?? null)
      if (cogs.cogsCents !== 0) base.cogsCents = cogs.cogsCents // negativo: sólo regresó mercancía (hz:fadcb147:D30)
      if (cogs.posted) base.posted++
    } catch (err) {
      // La pausa por IVA mixto no es un tropiezo del COGS: se propaga para que la corrida lo diga.
      if (esExclusionContable(err)) throw err
      logger.warn(`[autoPosting] COGS falló para venue ${venueId} periodo ${period}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // D15 (hz:7dc9092c:D15): un pedido que se CANCELA después de contabilizarlo (Uber o Rappi lo cancelan y el cobro se conserva)
  // sale de la lectura de arriba, pero su póliza ya escrita seguía como ingreso. Cada póliza de venta o devolución de un pedido
  // cancelado recibe su espejo: mismas líneas al revés, misma fecha (el mes de la venta, como el panel y el costo de D5) y llave
  // `anula:<original>`. Espejo de lo ESCRITO, no recálculo: el neto por cuenta queda en 0 aunque después cambien mapeos o IVA.
  // Un mes cerrado lo rechaza `postJournalEntry` («El periodo … está cerrado»), como a cualquier póliza nueva.
  // Sólo cobros de la PLATAFORMA (`DELIVERY_PLATFORM`, y sus devoluciones, que heredan el origen): al cancelar, la plataforma no
  // paga ese dinero. Una orden cancelada con dinero de la caja o la terminal (devolución sin venta en la papelera, «reembolsa y
  // después cancela», efectivo de Rappi con repartidor propio que concilia una persona) sí movió dinero y no se anula (Codex r1 #2).
  // Va DESPUÉS del costo de ventas: un espejo que no se puede escribir no le quita al mes su costo (Codex r1 #7).
  // D16 (hz:117e7d39:D16): si una cuenta de la original ya está inactiva, `postJournalEntry` rechazaría el espejo y tumbaría la
  // corrida en cada intento. Ese pedido se salta y se cuenta con la cuenta a reactivar; los demás siguen. No se cambia la cuenta
  // por la asignada hoy: el espejo tiene que anular exactamente la original. Al reactivarla, la siguiente corrida lo escribe.
  let corte = ''
  while (true) {
    const pendientes = await prisma.$queryRaw<Array<{ id: string; orderNumber: string | null }>>`
      SELECT je.id, o."orderNumber"
      FROM "JournalEntry" je
      JOIN "Payment" p ON p.id = je."sourceId"
      JOIN "Order" o ON o.id = p."orderId"
      WHERE je."organizationId" = ${scope.organizationId}
        AND je.rfc = ${scope.rfc}
        AND je.source IN ('PAYMENT', 'REFUND')
        AND je.status = 'POSTED'
        AND p."venueId" = ${venueId}
        AND p.source = 'DELIVERY_PLATFORM'
        AND o.status = 'CANCELLED'
        ${period ? Prisma.sql`AND je.period = ${period}` : Prisma.empty}
        AND je.id > ${corte}
        AND NOT EXISTS (
          SELECT 1 FROM "JournalEntry" r
          WHERE r."organizationId" = je."organizationId" AND r.rfc = je.rfc AND r."idempotencyKey" = 'anula:' || je."idempotencyKey"
        )
      ORDER BY je.id
      LIMIT ${pageSize}`
    if (pendientes.length === 0) break
    const originales = await prisma.journalEntry.findMany({
      where: { id: { in: pendientes.map(e => e.id) } },
      select: {
        id: true,
        idempotencyKey: true,
        sourceId: true,
        date: true,
        folio: true,
        lines: {
          select: {
            ledgerAccountId: true,
            debitCents: true,
            creditCents: true,
            description: true,
            ledgerAccount: { select: { isActive: true, code: true, name: true } },
          },
          orderBy: { id: 'asc' },
        },
      },
      orderBy: { id: 'asc' },
      take: pendientes.length,
    })
    const pedidoDe = new Map(pendientes.map(e => [e.id, e.orderNumber]))
    for (const e of originales) {
      const inactivas = e.lines.filter(l => !l.ledgerAccount.isActive)
      if (inactivas.length > 0) {
        const pendiente = (base.espejosPendientesPorCuentaInactiva ??= { pendientes: 0, cuentas: [] })
        pendiente.pendientes++
        for (const { ledgerAccount: c } of inactivas) {
          const cuenta = `${c.code} ${c.name}`
          if (!pendiente.cuentas.includes(cuenta)) pendiente.cuentas.push(cuenta)
        }
        continue
      }
      const num = pedidoDe.get(e.id)
      await postJournalEntry(
        venueId,
        {
          date: e.date.toISOString().slice(0, 10), // la original se guardó a mediodía UTC: el día no se corre
          type: JournalEntryType.DIARIO,
          source: JournalEntrySource.ADJUSTMENT,
          sourceId: e.sourceId,
          idempotencyKey: `anula:${e.idempotencyKey}`,
          concept: `Pedido cancelado ${num != null ? `#${num} ` : ''}· anula la póliza ${e.folio}`,
          venueId,
          lines: e.lines.map(({ ledgerAccount, ...l }) => ({ ...l, debitCents: l.creditCents, creditCents: l.debitCents })),
        },
        { staffId: opts.actorStaffId ?? null },
      )
      base.posted++
    }
    if (pendientes.length < pageSize) break
    corte = pendientes[pendientes.length - 1].id
  }

  return base
}
