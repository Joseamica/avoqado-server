import { rechazarSiCuentaAnuladaEnTx } from '../shared/cuentaCancelada'
import {
  SaleVerificationStatus,
  SaleVerificationRejectionReason,
  SaleVerificationNumberSource,
  PaymentMethod,
  PaymentFundsFlow,
  Prisma,
} from '@prisma/client'
import { fromZonedTime } from 'date-fns-tz'
import logger from '../../config/logger'
import prisma from '../../utils/prismaClient'
import {
  MOTIVO_EXCLUSION_DEL_PROTOCOLO,
  bloquearConSuOriginal,
  cobrosDelProtocolo,
  efectivoManualEditable,
} from '../shared/cobroDelProtocolo'
import { errorDePaquete } from '../creditPacks/erroresDelPaquete'
import { exchangeProtectedPayments, paymentProtectedByExchange } from '../exchanges/exchangeMarks'
import { claseDeEstado, computeOrderBalance } from '../shared/orderBalance'
import { ORDER_LOCK_WAIT_BUDGET, lockExistingOrderForPayment } from '../shared/paymentShiftClaim'
import { esPedidoDePlataforma, MENSAJE_ORDEN_DE_PLATAFORMA } from '../shared/ordenImportada'
import AppError, { BadRequestError, ConflictError, ForbiddenError } from '../../errors/AppError'
import {
  reviewSaleVerification as reviewSaleVerificationVenue,
  assertCanApproveSale,
  PROMOTER_FEEDBACK_MIN_CHARS,
  PROMOTER_FEEDBACK_REQUIRED_MESSAGE,
  type ReviewDecision,
} from './sale-verification.dashboard.service'
import { monthBucketSql, dayBucketSql, weekLabelSql, isoWeekKeySql, buildRangeConditions } from './sale-verification.org.sql'
import { venueCivilDate } from '../../utils/venueDateKeys'
import { operationHash } from '../../utils/operationHash'
import { moduleService, MODULE_CODES } from '../modules/module.service'
import socketManager from '../../communication/sockets'
import {
  computeNumberAlerts,
  isValidBackofficeNumber,
  isValidTerminalNumber,
  normalizeLinkingNumber,
  type NumberAlertCode,
} from '../playtelecom/linkingNumber.rules'
import {
  findDuplicatesForSales,
  findVerificationIdsWithNumberAlert,
  type NumberAlertFilter,
  type NumberMatch,
} from '../playtelecom/linkingNumber.duplicates'
import { isLinkingNumberEnabledForOrg } from '../playtelecom/linkingNumber.flag'
import { SALE_DATE_SQL, saleDateWithin } from '../playtelecom/saleDate'
import { loVistoCambio } from '../shared/loVistoCambio'
import { TENDER_SEMANTICS_SELECT } from '../shared/tenderSemantics'
import { SocketEventType } from '../../communication/sockets/types'

// ============================================================
// Org-Scoped Sale Verification Dashboard Service
// ============================================================
// Mirrors `sale-verification.dashboard.service.ts` but aggregates across
// ALL venues of an organization. Used by the PlayTelecom org-level
// "Ventas" view (back-office Walmart documentation approval flow).
//
// Tenant isolation: all queries filter by `order.venue.organizationId`.
// Approval (`reviewSaleVerification`) resolves the venueId from the
// verification record then delegates to the venue-scoped service so we
// don't duplicate validation, status guards, or socket emit logic.
// ============================================================

const VENUE_TIMEZONE_DEFAULT = 'America/Mexico_City'

// SIM-type buckets for the org Ventas tables/charts. Names are tenant data
// (confirmed against PlayTelecom's ItemCategory records). The exact buckets +
// "e-SIM" (matched by substring, like the rest of the backend's eSIM detection)
// are always-present rows; everything else — null, legacy "Otro", the "$xx de caja"
// family, "SIM de regalo", etc. — collapses to "Otros SIMs" so row sums always
// reconcile with the weekly total.
//
// Isaac's requests, in order:
//   2026-06-30 — split "e-SIM" out of "Otros SIMs".
//   2026-08-18 — split "SIM de Caja Vinculado" out of "Otros SIMs" (it was 4,344 of the
//                4,853 confirmed sales sitting in that bucket, i.e. the row hid the bulk
//                of the volume), and DROP the "SIM de Intercambio" row: that category
//                does not exist in prod (0 categories, 0 sales) so it always rendered empty.
//
// 🔴 "SIM de Caja Vinculado" is matched EXACTLY, never by substring: prod also has nine
// "$xx de caja" categories ("$40 de caja", "$20 de caja"…) that must STAY in "Otros SIMs".
export type SimBucket = '$100 de Promotor' | 'SIM de Evento' | 'SIM de Caja Vinculado' | 'e-SIM' | 'Otros SIMs'
export const SIM_OTHERS: SimBucket = 'Otros SIMs'
/** Exact-name buckets (matched verbatim, case/space-insensitive). */
const SIM_EXACT_BUCKETS = ['$100 de Promotor', 'SIM de Evento', 'SIM de Caja Vinculado'] as const
/** Display/row order for the SIM-type tables ("Otros SIMs" appended last when > 0). */
export const SIM_FIXED_BUCKETS: readonly SimBucket[] = ['$100 de Promotor', 'SIM de Evento', 'e-SIM', 'SIM de Caja Vinculado']

export function toSimBucket(categoryName: string | null | undefined): SimBucket {
  const n = (categoryName ?? '').trim().toLowerCase()
  // eSIM by substring ("E-SIM de promotor" and any e-sim/esim variant), matching how
  // the rest of the backend detects eSIMs.
  if (n.includes('e-sim') || n.includes('esim')) return 'e-SIM'
  return SIM_EXACT_BUCKETS.find(b => b.toLowerCase() === n) ?? SIM_OTHERS
}

export interface OrgSaleListFilters {
  pageSize: number
  pageNumber: number
  status?: SaleVerificationStatus
  staffId?: string
  venueId?: string
  categoryId?: string
  isPortabilidad?: boolean
  paymentMethod?: PaymentMethod
  fromDate?: Date
  toDate?: Date
  search?: string
  /** Sólo con el interruptor del número prendido (si no, se ignora) y con `fromDate` y `toDate`. */
  numberAlert?: NumberAlertFilter
}

/** Una alerta del número; los repetidos traen cuántas otras ventas lo tienen y las más recientes. */
export interface NumberAlert {
  code: NumberAlertCode
  total?: number
  matches?: NumberMatch[]
}

export interface OrgSaleListRow {
  /**
   * 🔴 AMBIGUO A PROPÓSITO, y por eso existe `hasVerification`: es el id de la
   * `SaleVerification` cuando existe, y el del `Payment` cuando no. Sólo el primero
   * sirve para aprobar/rechazar/revisar/editar — mandar el segundo devuelve 404
   * «Sale verification not found» (Asana 1218158516825558).
   */
  id: string
  paymentId: string
  /**
   * True si el pago tiene `SaleVerification`. Mismo campo y misma semántica que el
   * contrato venue-scoped (`sale-verification.dashboard.service.ts`), que es de donde
   * faltaba: sin él, `status` es indistinguible entre una verificación realmente
   * pendiente y el 'PENDING' fabricado de un pago huérfano, y la UI ofrece acciones
   * que el servidor rechaza siempre.
   */
  hasVerification: boolean
  status: SaleVerificationStatus
  isPortabilidad: boolean
  photos: string[]
  serialNumbers: string[]
  reviewedById: string | null
  reviewedAt: Date | null
  reviewNotes: string | null
  rejectionReasons: SaleVerificationRejectionReason[]
  /** La fecha de la venta (`playtelecom/saleDate.ts`). */
  createdAt: Date
  /** La primera fecha, si la venta se regresó y se volvió a subir; si no, null. */
  originalCreatedAt: Date | null
  updatedAt: Date
  venue: { id: string; name: string; city: string | null; slug: string }
  staff: { id: string; firstName: string; lastName: string; email: string | null; photoUrl: string | null } | null
  reviewedBy: { id: string; firstName: string; lastName: string } | null
  payment: {
    id: string
    amount: number
    method: PaymentMethod
    paymentForm: 'CASH' | 'CARD' | 'OTHER' | 'NONE'
    status: string
    createdAt: Date
  } | null
  category: { id: string; name: string } | null
  saleType: 'LINEA_NUEVA' | 'PORTABILIDAD' | 'ESIM'
  /** Venue that originally registered/received the SIM into inventory (e.g. "Virtual"). Null for legacy items. */
  registeredFromVenue: { id: string; name: string; slug: string } | null
  /**
   * TPV terminal that captured the verification, resolved from
   * `SaleVerification.deviceId` (which equals `Terminal.serialNumber`, e.g.
   * "AVQD-2841548417"). Lets the dashboard link a sale to its terminal.
   * Null when the device serial doesn't match a Terminal in the org.
   */
  terminal: { id: string; name: string; serialNumber: string } | null
  /** Número de vinculación / portado (PlayTelecom), quién lo escribió y cuándo. Null sin verificación. */
  linkingNumber: string | null
  portedNumber: string | null
  linkingNumberSource: SaleVerificationNumberSource | null
  portedNumberSource: SaleVerificationNumberSource | null
  linkingNumberSetAt: Date | null
  portedNumberSetAt: Date | null
  /** Venta capturada en «Ventas externas» (orden MANUAL_ENTRY). */
  isExternalSale: boolean
  /** Vacío con el interruptor del número apagado o sin verificación. */
  numberAlerts: NumberAlert[]
}

export interface OrgSaleListResponse {
  data: OrgSaleListRow[]
  pagination: { pageSize: number; pageNumber: number; totalCount: number; totalPages: number }
}

/**
 * Map Payment.method → "Forma de pago" bucket used by the dashboard table.
 *   CASH → Efectivo (CASH)
 *   CREDIT_CARD/DEBIT_CARD → Tarjeta (CARD)
 *   other → OTHER
 *   null payment / no verification → NONE ("No aplica")
 */
function derivePaymentForm(method: PaymentMethod | null | undefined): 'CASH' | 'CARD' | 'OTHER' | 'NONE' {
  if (!method) return 'NONE'
  if (method === 'CASH') return 'CASH'
  if (method === 'CREDIT_CARD' || method === 'DEBIT_CARD') return 'CARD'
  return 'OTHER'
}

/**
 * "Tipo de venta" → PORTABILIDAD or LINEA_NUEVA, decided solely by the
 * isPortabilidad toggle captured at sale time (PlayTelecom, 2026-06-08).
 *
 * eSIM is a *SIM type* (the category "E-SIM de promotor"), NOT a sale type, so
 * it no longer surfaces here — an eSIM sale is classified as portabilidad or
 * línea nueva like any physical SIM. Because saleType is derived at read time,
 * this reclassifies existing eSIM sales retroactively from their stored
 * isPortabilidad flag (no data migration). The ESIM union member is kept for
 * backwards compatibility with older filters but is never produced anymore.
 */
function deriveSaleType(isPortabilidad: boolean, _categoryName?: string | null): 'LINEA_NUEVA' | 'PORTABILIDAD' | 'ESIM' {
  return isPortabilidad ? 'PORTABILIDAD' : 'LINEA_NUEVA'
}

function buildPaymentWhere(orgId: string, filters: OrgSaleListFilters, alertIds?: string[]): Prisma.PaymentWhereInput {
  const where: Prisma.PaymentWhereInput = {
    status: 'COMPLETED',
    order: { venue: { organizationId: orgId } },
  }

  if (filters.venueId) {
    where.order = { ...(where.order as Prisma.OrderWhereInput), venueId: filters.venueId }
  }

  // En AND: el OR de abajo es de la búsqueda.
  where.AND = saleDateWithin(filters.fromDate, filters.toDate)

  if (filters.paymentMethod) {
    where.method = filters.paymentMethod
  }

  // saleVerification-related filters
  const svFilter: Prisma.SaleVerificationWhereInput = {}
  if (filters.status) svFilter.status = filters.status
  if (filters.staffId) svFilter.staffId = filters.staffId
  if (filters.isPortabilidad !== undefined) svFilter.isPortabilidad = filters.isPortabilidad
  if (alertIds) svFilter.id = { in: alertIds }
  if (Object.keys(svFilter).length > 0) {
    where.saleVerification = svFilter
  }

  // Category filter goes via orderItem → serializedItem → categoryId
  if (filters.categoryId) {
    where.order = {
      ...(where.order as Prisma.OrderWhereInput),
      items: { some: { serializedItem: { categoryId: filters.categoryId } } },
    }
  }

  if (filters.search) {
    // `serialNumbers` is a scalar string[] — Prisma's `has` is an EXACT,
    // case-SENSITIVE match and (unlike `contains`) does NOT support
    // `mode: 'insensitive'`. ICCIDs are normally stored upper-cased
    // (normalizeSerial = trim().toUpperCase()), but a handful of legacy items
    // are stored lower-cased. So we match against several case variants of the
    // search term via `hasSome` to make the ICCID lookup case-insensitive.
    const term = filters.search.trim()
    const serialVariants = Array.from(new Set([term, term.toUpperCase(), term.toLowerCase()]))
    // Un número de 9 o 10 dígitos (pegado con espacios o guiones, también) busca el de vinculación y el portado exactos.
    const digits = normalizeLinkingNumber(term)
    const byNumber: Prisma.PaymentWhereInput[] = isValidTerminalNumber(digits)
      ? [{ saleVerification: { linkingNumber: digits } }, { saleVerification: { portedNumber: digits } }]
      : []
    where.OR = [
      { id: { contains: filters.search, mode: 'insensitive' } },
      {
        saleVerification: {
          staff: {
            OR: [
              { firstName: { contains: filters.search, mode: 'insensitive' } },
              { lastName: { contains: filters.search, mode: 'insensitive' } },
            ],
          },
        },
      },
      { saleVerification: { serialNumbers: { hasSome: serialVariants } } },
      ...byNumber,
    ]
  }

  return where
}

/**
 * List paginated sale verifications across all venues in the organization.
 * Returns ALL completed payments, including those without a SaleVerification
 * (status will be PENDING in that case to match the venue-scoped behavior).
 */
export async function listOrgSaleVerifications(orgId: string, filters: OrgSaleListFilters): Promise<OrgSaleListResponse> {
  logger.info(`[ORG SALE VERIFICATION] List org=${orgId} page=${filters.pageNumber} size=${filters.pageSize}`)

  // Sólo PlayTelecom: con el interruptor apagado no hay alertas ni filtro de alertas (los números, si existen, sí se ven).
  const linkingEnabled = await isLinkingNumberEnabledForOrg(orgId)
  let alertIds: string[] | undefined
  if (linkingEnabled && filters.numberAlert) {
    if (!filters.fromDate || !filters.toDate) {
      throw new BadRequestError('El filtro de alertas del número necesita fecha de inicio y de fin', 'NUMBER_ALERT_NEEDS_RANGE')
    }
    // Los mismos extremos que `createdAt` de la lista (los dos inclusivos): una venta del borde sale con y sin filtro.
    alertIds = await findVerificationIdsWithNumberAlert(orgId, filters.numberAlert, { from: filters.fromDate, to: filters.toDate })
  }

  const paymentWhere = buildPaymentWhere(orgId, filters, alertIds)

  const [payments, totalCount] = await Promise.all([
    prisma.payment.findMany({
      where: paymentWhere,
      // `id` is the TIEBREAK, not decoration — do NOT reduce this to `createdAt` alone.
      // Manual uploads ("Subir ventas fuera de TPV") backdate every sale of a given day
      // to the SAME noon-anchored instant, so a busy day is one big group of rows with a
      // byte-identical `createdAt`. With a non-unique sort key, Postgres is free to order
      // ties differently per query, and this list is read page-by-page (skip/take) by the
      // org Ventas Excel export. A tie group straddling a page boundary then lands a row
      // twice on one page and NEVER on the next: the sale vanishes from the export while
      // still being SOLD in the DB (Asana 1217127206664238 — 4 ICCIDs missing from the
      // historical-sales Excel, reproduced against prod: 5 of 5552 rows silently lost).
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (filters.pageNumber - 1) * filters.pageSize,
      take: filters.pageSize,
      include: {
        order: {
          select: {
            id: true,
            type: true,
            venue: { select: { id: true, name: true, city: true, slug: true } },
            items: {
              select: {
                serializedItem: {
                  select: {
                    id: true,
                    serialNumber: true,
                    category: { select: { id: true, name: true } },
                    registeredFromVenue: { select: { id: true, name: true, slug: true } },
                  },
                },
              },
            },
          },
        },
        saleVerification: {
          include: {
            staff: { select: { id: true, firstName: true, lastName: true, email: true, photoUrl: true } },
            reviewedBy: { select: { id: true, firstName: true, lastName: true } },
          },
        },
      },
    }),
    prisma.payment.count({ where: paymentWhere }),
  ])

  // Resolve TPV terminals for this page in ONE query.
  // SaleVerification.deviceId stores the Terminal.serialNumber (e.g.
  // "AVQD-2841548417"), so we batch-match the page's device serials against
  // terminals in this org. Map keyed by serialNumber for O(1) lookup per row.
  const deviceSerials = Array.from(
    new Set(payments.map(p => p.saleVerification?.deviceId).filter((s): s is string => typeof s === 'string' && s.length > 0)),
  )
  const terminalBySerial = new Map<string, { id: string; name: string; serialNumber: string }>()
  const [terminals, duplicates] = await Promise.all([
    deviceSerials.length > 0
      ? prisma.terminal.findMany({
          where: { serialNumber: { in: deviceSerials }, venue: { organizationId: orgId } },
          select: { id: true, name: true, serialNumber: true },
        })
      : [],
    // Repetidos de toda la página en UNA llamada, con los números guardados de cada verificación (descuenta su propia fila).
    linkingEnabled
      ? findDuplicatesForSales(
          orgId,
          payments.flatMap(p =>
            p.saleVerification
              ? [
                  {
                    key: p.saleVerification.id,
                    verificationId: p.saleVerification.id,
                    iccid: p.saleVerification.serialNumbers[0] ?? null,
                    linkingNumber: p.saleVerification.linkingNumber,
                    portedNumber: p.saleVerification.portedNumber,
                  },
                ]
              : [],
          ),
        )
      : null,
  ])
  for (const t of terminals) {
    if (t.serialNumber) terminalBySerial.set(t.serialNumber, { id: t.id, name: t.name, serialNumber: t.serialNumber })
  }

  const rows: OrgSaleListRow[] = payments.map(p => {
    const v = p.saleVerification
    const firstSerialized = p.order?.items?.find(oi => oi.serializedItem)?.serializedItem ?? null
    const category = firstSerialized?.category ?? null
    const isPort = v?.isPortabilidad ?? false
    const isExternalSale = p.order?.type === 'MANUAL_ENTRY'
    const dup = v ? duplicates?.get(v.id) : undefined
    const numberAlerts: NumberAlert[] =
      v && duplicates
        ? computeNumberAlerts({
            linkingNumber: v.linkingNumber,
            linkingNumberSource: v.linkingNumberSource,
            portedNumber: v.portedNumber,
            portedNumberSource: v.portedNumberSource,
            isPortabilidad: v.isPortabilidad,
            photos: v.photos,
            isExternalSale,
            linkingDuplicate: !!dup?.linking,
          }).map(code => (code === 'LINKING_DUPLICATE' ? { code, ...dup!.linking! } : { code }))
        : []

    return {
      id: v?.id ?? p.id,
      paymentId: p.id,
      hasVerification: v !== null && v !== undefined,
      status: v?.status ?? 'PENDING',
      isPortabilidad: isPort,
      photos: v?.photos ?? [],
      serialNumbers: v?.serialNumbers ?? (firstSerialized?.serialNumber ? [firstSerialized.serialNumber] : []),
      reviewedById: v?.reviewedById ?? null,
      reviewedAt: v?.reviewedAt ?? null,
      reviewNotes: v?.reviewNotes ?? null,
      rejectionReasons: v?.rejectionReasons ?? [],
      createdAt: v?.createdAt ?? p.createdAt,
      originalCreatedAt: v?.originalCreatedAt ?? null,
      updatedAt: v?.updatedAt ?? p.createdAt,
      venue: p.order!.venue,
      staff: v?.staff
        ? {
            id: v.staff.id,
            firstName: v.staff.firstName,
            lastName: v.staff.lastName,
            email: v.staff.email ?? null,
            photoUrl: v.staff.photoUrl ?? null,
          }
        : null,
      reviewedBy: v?.reviewedBy ?? null,
      payment: {
        id: p.id,
        amount: typeof p.amount === 'number' ? p.amount : Number(p.amount),
        method: p.method,
        paymentForm: derivePaymentForm(p.method),
        status: p.status,
        createdAt: p.createdAt,
      },
      category,
      saleType: deriveSaleType(isPort, category?.name ?? null),
      registeredFromVenue: firstSerialized?.registeredFromVenue ?? null,
      terminal: v?.deviceId ? (terminalBySerial.get(v.deviceId) ?? null) : null,
      linkingNumber: v?.linkingNumber ?? null,
      portedNumber: v?.portedNumber ?? null,
      linkingNumberSource: v?.linkingNumberSource ?? null,
      portedNumberSource: v?.portedNumberSource ?? null,
      linkingNumberSetAt: v?.linkingNumberSetAt ?? null,
      portedNumberSetAt: v?.portedNumberSetAt ?? null,
      isExternalSale,
      numberAlerts,
    }
  })

  return {
    data: rows,
    pagination: {
      pageSize: filters.pageSize,
      pageNumber: filters.pageNumber,
      totalCount,
      totalPages: Math.ceil(totalCount / filters.pageSize),
    },
  }
}

// ============================================================
// Aggregations (executive dashboard)
// ============================================================
// All aggregations only count `SaleVerification.status='COMPLETED'`
// (confirmed sales), per requirement "ventas mostradas solo deben ser
// las confirmadas".

interface AggregationRange {
  fromDate?: Date
  toDate?: Date
}

/**
 * FROM + WHERE compartido por TODAS las agregaciones de ventas confirmadas en SQL.
 *
 * 🔴 Que sea UNO SOLO es lo que garantiza la regla de Isaac (2026-06-29): *"el total debe
 * cuadrar en todas las tablas y gráficas"*. Antes esa garantía venía de que las 12
 * agregaciones llamaban al mismo `baseAggregationWhere`; ahora viene de que arman su
 * consulta a partir de este mismo bloque. Si alguien escribe su propio WHERE "porque su
 * caso es especial", las tablas dejan de cuadrar entre sí — sin error visible.
 *
 * Alias fijos: `sv` = SaleVerification, `v` = Venue, `p` = Payment, `s` = Staff.
 *
 * Los tres joins van SIEMPRE, aunque una agregación concreta no use todas las columnas:
 * `venueId`, `paymentId` y `staffId` son obligatorios en el esquema y `paymentId` además
 * es único, así que ningún join puede multiplicar ni perder filas. Tenerlos fijos evita
 * que cada agregación arme su propio FROM y se desvíe.
 */
function completedSalesFromWhere(orgId: string, range: AggregationRange): Prisma.Sql {
  return Prisma.sql`
    FROM "SaleVerification" sv
    JOIN "Venue" v ON v."id" = sv."venueId"
    LEFT JOIN "Payment" p ON p."id" = sv."paymentId"
    LEFT JOIN "Staff" s ON s."id" = sv."staffId"
    WHERE sv."status" = 'COMPLETED'
      AND v."organizationId" = ${orgId}
      ${buildRangeConditions(range, 'sv."createdAt"')}
  `
}

/**
 * Ventas confirmadas agrupadas por `bucketExpr` × categoría de SIM.
 *
 * 🔴 AQUÍ VIVE EL ARREGLO DEL AZAR. El código anterior resolvía la categoría con
 * `payment.order.items.find(oi => oi.serializedItem)` — "el primer item que traiga un
 * serializado". Pero esa lista no tenía `orderBy`, así que "el primero" lo decidía
 * Postgres: una orden con DOS serializados de categorías distintas podía caer en un bucket
 * u otro entre corridas, sin que nada fallara. Es el mismo defecto de familia que la
 * pérdida silenciosa de filas en listas paginadas (arreglado el 2026-08-04 por la mañana).
 *
 * `DISTINCT ON (sv."id")` con un `ORDER BY` explícito lo fija:
 *   1. `si."id" IS NULL` — los items SIN serializado se van al final, así que si la orden
 *      tiene alguno con serializado, ese gana. Reproduce lo que hacía el `.find()`.
 *   2. `oi."id"` — el desempate estable que faltaba.
 *
 * `bucketExpr` debe construirse sobre `cv."created_at"` (la columna que expone el CTE).
 */
function categoriaPorVentaSql(orgId: string, range: AggregationRange, bucketExpr: string): Prisma.Sql {
  return Prisma.sql`
    WITH categoria_por_venta AS (
      SELECT DISTINCT ON (sv."id")
             sv."id"        AS verification_id,
             sv."createdAt" AS created_at,
             ic."name"      AS category_name
      FROM "SaleVerification" sv
      JOIN "Venue" v ON v."id" = sv."venueId"
      LEFT JOIN "Payment" p ON p."id" = sv."paymentId"
      LEFT JOIN "Order" o ON o."id" = p."orderId"
      LEFT JOIN "OrderItem" oi ON oi."orderId" = o."id"
      LEFT JOIN "SerializedItem" si ON si."orderItemId" = oi."id"
      LEFT JOIN "ItemCategory" ic ON ic."id" = si."categoryId"
      WHERE sv."status" = 'COMPLETED'
        AND v."organizationId" = ${orgId}
        ${buildRangeConditions(range, 'sv."createdAt"')}
      ORDER BY sv."id", (si."id" IS NULL), oi."id"
    )
    SELECT ${Prisma.raw(bucketExpr)} AS bucket,
           cv."category_name"        AS category_name,
           COUNT(*)                  AS count
    FROM categoria_por_venta cv
    GROUP BY 1, 2
    ORDER BY 1
  `
}

/** Summary metrics for the org Ventas page (top KPI cards). */
export async function getOrgSalesSummary(
  orgId: string,
  range: AggregationRange,
): Promise<{
  totalRevenue: number
  /** Revenue from CONFIRMED sales only (SaleVerification.status=COMPLETED). The "Monto confirmado" KPI must use this, not totalRevenue. */
  confirmedRevenue: number
  totalCount: number
  completedCount: number
  pendingCount: number
  failedCount: number
  /** Terminal "Rechazada" (REJECTED) sales — started but lost (couldn't link/port). */
  rejectedCount: number
  withoutVerificationCount: number
}> {
  // 🔴 Esta agregación NO usa `completedSalesFromWhere`: su universo es distinto a
  // propósito. Las demás cuentan sólo ventas CONFIRMADAS; ésta parte de TODOS los pagos
  // completados de la organización —incluidos los que ni siquiera tienen verificación— y
  // los desglosa por estado. Por eso el FROM arranca en "Payment" y la verificación entra
  // con LEFT JOIN.
  const rows = await prisma.$queryRaw<
    Array<{
      total_revenue: string | null
      confirmed_revenue: string | null
      total_count: bigint
      completed_count: bigint
      pending_count: bigint
      failed_count: bigint
      rejected_count: bigint
      without_verification_count: bigint
    }>
  >(Prisma.sql`
    SELECT
      COALESCE(SUM(p."amount"), 0)                                          AS total_revenue,
      COALESCE(SUM(p."amount") FILTER (WHERE sv."status" = 'COMPLETED'), 0) AS confirmed_revenue,
      COUNT(*)                                                              AS total_count,
      COUNT(*) FILTER (WHERE sv."status" = 'COMPLETED')                     AS completed_count,
      COUNT(*) FILTER (WHERE sv."status" = 'PENDING')                       AS pending_count,
      COUNT(*) FILTER (WHERE sv."status" = 'FAILED')                        AS failed_count,
      COUNT(*) FILTER (WHERE sv."status" = 'REJECTED')                      AS rejected_count,
      COUNT(*) FILTER (WHERE sv."id" IS NULL)                               AS without_verification_count
    FROM "Payment" p
    JOIN "Order" o ON o."id" = p."orderId"
    JOIN "Venue" v ON v."id" = o."venueId"
    LEFT JOIN "SaleVerification" sv ON sv."paymentId" = p."id"
    WHERE p."status" = 'COMPLETED'
      AND v."organizationId" = ${orgId}
      ${buildRangeConditions(range, SALE_DATE_SQL)}
  `)

  const r = rows[0]
  return {
    // Montos en PESOS, 1:1. `amount` es Decimal(x,2); Number() lo deja en pesos.
    totalRevenue: Number(r?.total_revenue ?? 0),
    confirmedRevenue: Number(r?.confirmed_revenue ?? 0),
    totalCount: Number(r?.total_count ?? 0),
    completedCount: Number(r?.completed_count ?? 0),
    pendingCount: Number(r?.pending_count ?? 0),
    failedCount: Number(r?.failed_count ?? 0),
    rejectedCount: Number(r?.rejected_count ?? 0),
    withoutVerificationCount: Number(r?.without_verification_count ?? 0),
  }
}

/**
 * Sales count + revenue grouped by month (venue timezone).
 * Returns months sorted descending (newest first), matching the mockup.
 */
export async function getSalesByMonth(
  orgId: string,
  range: AggregationRange,
): Promise<Array<{ month: string; count: number; revenue: number }>> {
  const bucket = monthBucketSql('sv."createdAt"', VENUE_TIMEZONE_DEFAULT)

  const rows = await prisma.$queryRaw<Array<{ bucket: string; count: bigint; revenue: string | null }>>(Prisma.sql`
    SELECT ${Prisma.raw(bucket)} AS bucket,
           COUNT(*)                     AS count,
           COALESCE(SUM(p."amount"), 0) AS revenue
    ${completedSalesFromWhere(orgId, range)}
    GROUP BY ${Prisma.raw(bucket)}
    ORDER BY bucket DESC
  `)

  return rows.map(r => ({
    month: r.bucket,
    count: Number(r.count),
    // `amount` es Decimal(x,2) en PESOS. Number() lo deja en pesos, 1:1 — nunca centavos.
    revenue: Number(r.revenue ?? 0),
  }))
}

/**
 * Sales grouped by month × SIM type (ItemCategory.name). Stacked bar.
 * Each row = one month; `byCategory` is a map of SimBucket → count.
 *
 * Uses the same COMPLETED SaleVerification base as getSalesBySimTypeWeekly so
 * the monthly chart's grand total reconciles with the weekly bar (Isaac: "el
 * total debe cuadrar en todas las tablas y gráficas", 2026-06-29).
 * Category is resolved via payment→order→items→serializedItem→category, identical
 * to the weekly variant — same join path, bucketed by month instead of week.
 */
export async function getSalesBySimType(
  orgId: string,
  range: AggregationRange,
): Promise<Array<{ month: string; byCategory: Record<string, number>; total: number }>> {
  const rows = await prisma.$queryRaw<Array<{ bucket: string; category_name: string | null; count: bigint }>>(
    categoriaPorVentaSql(orgId, range, monthBucketSql('cv."created_at"', VENUE_TIMEZONE_DEFAULT)),
  )

  const map = new Map<string, Record<string, number>>()
  for (const r of rows) {
    const row = map.get(r.bucket) ?? {}
    const bucket = toSimBucket(r.category_name)
    row[bucket] = (row[bucket] ?? 0) + Number(r.count)
    map.set(r.bucket, row)
  }
  return Array.from(map.entries())
    .map(([month, byCategory]) => {
      const total = Object.values(byCategory).reduce((a, b) => a + b, 0)
      return { month, byCategory, total }
    })
    .sort((a, b) => b.month.localeCompare(a.month))
}

/** Sales grouped by ISO week label (Wxx). */
export async function getSalesByWeek(
  orgId: string,
  range: AggregationRange,
): Promise<Array<{ week: string; count: number; revenue: number }>> {
  const bucket = weekLabelSql('sv."createdAt"', VENUE_TIMEZONE_DEFAULT)

  const rows = await prisma.$queryRaw<Array<{ bucket: string; count: bigint; revenue: string | null }>>(Prisma.sql`
    SELECT ${Prisma.raw(bucket)} AS bucket,
           COUNT(*)                     AS count,
           COALESCE(SUM(p."amount"), 0) AS revenue
    ${completedSalesFromWhere(orgId, range)}
    GROUP BY ${Prisma.raw(bucket)}
    ORDER BY bucket DESC
  `)

  return rows.map(r => ({
    week: r.bucket,
    count: Number(r.count),
    revenue: Number(r.revenue ?? 0),
  }))
}

/**
 * Confirmed sales by Tipo de Venta (Línea Nueva vs Portabilidad) × ISO week.
 * Same COMPLETED base as getSalesByWeek so weekly totals reconcile exactly.
 * Always returns both rows in fixed order, even if a week/type is empty.
 */
export async function getSalesBySaleTypeWeekly(
  orgId: string,
  range: AggregationRange,
): Promise<Array<{ name: 'Líneas Nuevas' | 'Portabilidades'; byWeek: Record<string, number>; total: number }>> {
  const bucket = isoWeekKeySql('sv."createdAt"', VENUE_TIMEZONE_DEFAULT)

  const grouped = await prisma.$queryRaw<Array<{ bucket: string; is_portabilidad: boolean; count: bigint }>>(Prisma.sql`
    SELECT ${Prisma.raw(bucket)} AS bucket,
           sv."isPortabilidad"   AS is_portabilidad,
           COUNT(*)              AS count
    ${completedSalesFromWhere(orgId, range)}
    GROUP BY ${Prisma.raw(bucket)}, sv."isPortabilidad"
    ORDER BY bucket
  `)

  // Las dos filas SIEMPRE presentes y en orden fijo: la gráfica las espera así aunque una
  // venga vacía.
  const rows: Record<'Líneas Nuevas' | 'Portabilidades', { byWeek: Record<string, number>; total: number }> = {
    'Líneas Nuevas': { byWeek: {}, total: 0 },
    Portabilidades: { byWeek: {}, total: 0 },
  }
  for (const r of grouped) {
    const key = r.is_portabilidad ? 'Portabilidades' : 'Líneas Nuevas'
    const n = Number(r.count)
    rows[key].byWeek[r.bucket] = (rows[key].byWeek[r.bucket] ?? 0) + n
    rows[key].total += n
  }
  return [
    { name: 'Líneas Nuevas', ...rows['Líneas Nuevas'] },
    { name: 'Portabilidades', ...rows.Portabilidades },
  ]
}

/**
 * Confirmed sales by Tipo de SIM × ISO week. Category resolved through
 * payment→order→items→serializedItem→category, mapped to the fixed buckets
 * (`SIM_FIXED_BUCKETS`) + "Otros SIMs". Same COMPLETED base as getSalesByWeek →
 * totals reconcile. The fixed rows are always present (fixed order); "Otros
 * SIMs" only if > 0.
 */
export async function getSalesBySimTypeWeekly(
  orgId: string,
  range: AggregationRange,
): Promise<Array<{ name: SimBucket; byWeek: Record<string, number>; total: number }>> {
  const rows = await prisma.$queryRaw<Array<{ bucket: string; category_name: string | null; count: bigint }>>(
    categoriaPorVentaSql(orgId, range, isoWeekKeySql('cv."created_at"', VENUE_TIMEZONE_DEFAULT)),
  )
  const acc = new Map<SimBucket, { byWeek: Record<string, number>; total: number }>()
  const ensure = (b: SimBucket) => {
    let r = acc.get(b)
    if (!r) {
      r = { byWeek: {}, total: 0 }
      acc.set(b, r)
    }
    return r
  }
  for (const b of SIM_FIXED_BUCKETS) ensure(b) // las filas fijas siempre presentes
  for (const row of rows) {
    const r = ensure(toSimBucket(row.category_name))
    const n = Number(row.count)
    r.byWeek[row.bucket] = (r.byWeek[row.bucket] ?? 0) + n
    r.total += n
  }
  const ordered: SimBucket[] = [...SIM_FIXED_BUCKETS]
  const others = acc.get(SIM_OTHERS)
  if (others && others.total > 0) ordered.push(SIM_OTHERS)
  return ordered.map(name => ({ name, ...ensure(name) }))
}

/** Sales grouped by venue.city × month. */
export async function getSalesByCity(
  orgId: string,
  range: AggregationRange,
): Promise<Array<{ city: string; byMonth: Record<string, number>; total: number }>> {
  const bucket = monthBucketSql('sv."createdAt"', VENUE_TIMEZONE_DEFAULT)

  const rows = await prisma.$queryRaw<Array<{ city: string | null; bucket: string; count: bigint }>>(Prisma.sql`
    SELECT v."city"              AS city,
           ${Prisma.raw(bucket)} AS bucket,
           COUNT(*)              AS count
    ${completedSalesFromWhere(orgId, range)}
    GROUP BY v."city", ${Prisma.raw(bucket)}
    ORDER BY v."city", bucket
  `)

  const map = new Map<string, Record<string, number>>()
  for (const r of rows) {
    // Varias sucursales de PlayTelecom no tienen ciudad capturada; se agrupan juntas,
    // igual que antes.
    const city = r.city || 'Sin ciudad'
    const row = map.get(city) ?? {}
    row[r.bucket] = (row[r.bucket] ?? 0) + Number(r.count)
    map.set(city, row)
  }
  return Array.from(map.entries())
    .map(([city, byMonth]) => {
      const total = Object.values(byMonth).reduce((a, b) => a + b, 0)
      return { city, byMonth, total }
    })
    .sort((a, b) => b.total - a.total)
}

/**
 * Supervisor de una venta: la venta sigue a QUIEN la vendió, no a la tienda (decisión del founder, 1-dic-2026).
 *
 * Staff no tiene FK a su supervisor. El supervisor de una tienda es su MANAGER activo (Admin → Supervisor=MANAGER →
 * Promotor=WAITER/CASHIER), y el de una persona es el MANAGER de las tiendas donde trabaja. Antes la venta se le daba
 * al MANAGER de la tienda donde quedó registrada: una promotora que vendió en la tienda de otro le sumaba a él, y
 * quitar una tienda de la estructura movía su histórico.
 *
 * 🔴 El ADMIN ya NO es respaldo. Lo era desde Asana 1215613218390496 (MANAGER primero, ADMIN si no hay), y el admin
 * de la organización seguía saliendo como «supervisor» de las tiendas viejas sin MANAGER. No supervisa a nadie.
 *
 * Regla, en orden:
 *   1. Quien vendió es MANAGER activo en la organización → la venta es suya.
 *   2. Sus supervisores (los MANAGER de sus tiendas): uno → ése; varios → el de la tienda donde vendió si está entre
 *      ellos, si no el primero por staffId (determinista).
 *   3. Sin ninguno (ya no está activo, o sus tiendas no tienen MANAGER) → el MANAGER de la tienda donde vendió.
 *   4. Si tampoco hay → «Sin supervisor».
 */
interface Supervisor {
  id: string
  name: string
}

interface PlantillaDeLaOrg {
  supervisorByVenue: Map<string, Supervisor>
  promotersByVenue: Map<string, Array<{ staffId: string; name: string }>>
  supervisorDeLaVenta(staffId: string | null, venueId: string | null): Supervisor | undefined
}

/** La plantilla ACTIVA de la organización en UNA consulta: la acota el número de personas, no el de ventas. */
async function cargarPlantillaDeLaOrg(orgId: string): Promise<PlantillaDeLaOrg> {
  // Sólo cuentas activas (Codex r1 #1: desactivar a alguien no siempre apaga su asignación a la tienda).
  const filas = await prisma.staffVenue.findMany({
    where: {
      active: true,
      role: { in: ['MANAGER', 'WAITER', 'CASHIER'] },
      staff: { active: true },
      venue: { organizationId: orgId },
    },
    orderBy: { staffId: 'asc' },
    select: {
      venueId: true,
      role: true,
      staff: { select: { id: true, firstName: true, lastName: true } },
      venue: { select: { status: true } },
    },
  })

  // Por tienda, TODOS sus MANAGER en orden de staffId (Codex r1 #3: con dos, descartar al segundo podía cambiar el
  // resultado). El primero es «el supervisor de la tienda».
  const managersByVenue = new Map<string, Supervisor[]>()
  const supervisoresVigentes = new Map<string, Supervisor>()
  const tiendasVigentesDe = new Map<string, string[]>()
  const promotersByVenue = new Map<string, Array<{ staffId: string; name: string }>>()
  for (const f of filas) {
    const persona = { id: f.staff.id, name: `${f.staff.firstName} ${f.staff.lastName}`.trim() }
    // Una tienda CERRADA no decide de quién es una PERSONA hoy (Codex r1 #2), pero sigue siendo la tienda donde se hizo
    // la VENTA: desempata entre sus supervisores vigentes y es el respaldo del paso 3 (Codex r2 #1, a propósito).
    const vigente = f.venue?.status !== 'CLOSED'
    if (f.role === 'MANAGER') {
      managersByVenue.set(f.venueId, [...(managersByVenue.get(f.venueId) ?? []), persona])
      if (vigente) supervisoresVigentes.set(persona.id, persona)
    } else if (f.role === 'WAITER' || f.role === 'CASHIER') {
      promotersByVenue.set(f.venueId, [...(promotersByVenue.get(f.venueId) ?? []), { staffId: persona.id, name: persona.name }])
      if (vigente) tiendasVigentesDe.set(persona.id, [...(tiendasVigentesDe.get(persona.id) ?? []), f.venueId])
    }
  }
  const supervisorByVenue = new Map(Array.from(managersByVenue, ([venueId, ms]) => [venueId, ms[0]] as const))

  /** Los supervisores de una persona por sus tiendas vigentes, sin repetir y en orden de staffId. */
  const supervisoresDe = (staffId: string): Supervisor[] => {
    const suyos = new Map<string, Supervisor>()
    for (const v of tiendasVigentesDe.get(staffId) ?? []) for (const m of managersByVenue.get(v) ?? []) suyos.set(m.id, m)
    return [...suyos.values()].sort((a, b) => (a.id < b.id ? -1 : 1))
  }

  const resolver = (staffId: string | null, venueId: string | null): Supervisor | undefined => {
    const deLaTienda = venueId ? managersByVenue.get(venueId) : undefined
    if (staffId) {
      const elMismo = supervisoresVigentes.get(staffId)
      if (elMismo) return elMismo
      const suyos = supervisoresDe(staffId)
      if (suyos.length > 0) return suyos.find(s => deLaTienda?.some(m => m.id === s.id)) ?? suyos[0]
    }
    return deLaTienda?.[0]
  }

  // Una vez por par (persona, tienda): las filas agrupadas repiten el par por cada semana (Codex r1 #4).
  const yaResuelto = new Map<string, Supervisor | undefined>()
  return {
    supervisorByVenue,
    promotersByVenue,
    supervisorDeLaVenta(staffId, venueId) {
      const llave = `${staffId ?? ''}|${venueId ?? ''}`
      if (!yaResuelto.has(llave)) yaResuelto.set(llave, resolver(staffId, venueId))
      return yaResuelto.get(llave)
    },
  }
}

export interface OrgStructureStore {
  venueId: string
  venueName: string
  promoters: Array<{ staffId: string; name: string }>
}
export interface OrgStructure {
  supervisors: Array<{ supervisorId: string; supervisorName: string; stores: OrgStructureStore[] }>
  unassignedStores: OrgStructureStore[]
}

/**
 * Org roster: supervisor (venue MANAGER) → their stores → promoters (StaffVenue role CASHIER/WAITER). Includes stores
 * with zero sales. Venues with no MANAGER land in `unassignedStores` (an org ADMIN is not a supervisor).
 */
export async function getOrgStructure(orgId: string): Promise<OrgStructure> {
  const [venues, { supervisorByVenue, promotersByVenue }] = await Promise.all([
    prisma.venue.findMany({ where: { organizationId: orgId }, select: { id: true, name: true } }),
    cargarPlantillaDeLaOrg(orgId),
  ])
  const storeOf = (v: { id: string; name: string }): OrgStructureStore => ({
    venueId: v.id,
    venueName: v.name,
    promoters: promotersByVenue.get(v.id) ?? [],
  })

  const bySupervisor = new Map<string, { supervisorName: string; stores: OrgStructureStore[] }>()
  const unassignedStores: OrgStructureStore[] = []
  for (const v of venues) {
    const sup = supervisorByVenue.get(v.id)
    if (!sup) {
      unassignedStores.push(storeOf(v))
      continue
    }
    const entry = bySupervisor.get(sup.id) ?? { supervisorName: sup.name, stores: [] }
    entry.stores.push(storeOf(v))
    bySupervisor.set(sup.id, entry)
  }
  return {
    supervisors: Array.from(bySupervisor.entries()).map(([supervisorId, e]) => ({
      supervisorId,
      supervisorName: e.supervisorName,
      stores: e.stores,
    })),
    unassignedStores,
  }
}

// Los reportes por persona sueltan el hilo cada tantos grupos: Node atiende de uno en uno y, sin esto, 50,000 grupos lo
// retienen más de 50 ms (D7, 9-dic). Con el volumen de hoy (~1,085 grupos) no llega a soltar ni una vez.
const GRUPOS_POR_TURNO = 5_000
const soltarElHilo = () => new Promise<void>(resolve => setImmediate(resolve))

export async function getSalesBySupervisor(
  orgId: string,
  range: AggregationRange,
): Promise<
  Array<{
    supervisorId: string | null
    supervisorName: string
    byWeek: Record<string, number>
    byMonth: Record<string, number>
    total: number
  }>
> {
  const week = weekLabelSql('sv."createdAt"', VENUE_TIMEZONE_DEFAULT)
  const month = monthBucketSql('sv."createdAt"', VENUE_TIMEZONE_DEFAULT)

  // La atribución de supervisor se queda en JS a propósito: es una regla de NEGOCIO (ver
  // `cargarPlantillaDeLaOrg`) sobre la plantilla de la organización, no sobre miles de filas. Postgres ya
  // devuelve las ventas agrupadas por tienda × quien vendió × semana.
  const [grouped, plantilla] = await Promise.all([
    prisma.$queryRaw<Array<{ venue_id: string; staff_id: string | null; week: string; month: string; count: bigint }>>(
      Prisma.sql`
        SELECT sv."venueId"         AS venue_id,
               sv."staffId"         AS staff_id,
               ${Prisma.raw(week)}  AS week,
               ${Prisma.raw(month)} AS month,
               COUNT(*)             AS count
        ${completedSalesFromWhere(orgId, range)}
        GROUP BY sv."venueId", sv."staffId", ${Prisma.raw(week)}, ${Prisma.raw(month)}
        ORDER BY sv."venueId", sv."staffId", month, week
      `,
    ),
    cargarPlantillaDeLaOrg(orgId),
  ])

  const map = new Map<string, { name: string; byWeek: Record<string, number>; byMonth: Record<string, number> }>()
  for (const [i, r] of grouped.entries()) {
    if (i > 0 && i % GRUPOS_POR_TURNO === 0) await soltarElHilo()
    const supervisor = plantilla.supervisorDeLaVenta(r.staff_id ?? null, r.venue_id)
    const key = supervisor?.id ?? 'unassigned'
    const name = supervisor?.name ?? 'Sin supervisor'
    const n = Number(r.count)
    const row = map.get(key) ?? { name, byWeek: {}, byMonth: {} }
    row.byWeek[r.week] = (row.byWeek[r.week] ?? 0) + n
    row.byMonth[r.month] = (row.byMonth[r.month] ?? 0) + n
    map.set(key, row)
  }
  return Array.from(map.entries())
    .map(([supervisorId, val]) => {
      const total = Object.values(val.byWeek).reduce((a, b) => a + b, 0)
      return {
        supervisorId: supervisorId === 'unassigned' ? null : supervisorId,
        supervisorName: val.name,
        byWeek: val.byWeek,
        byMonth: val.byMonth,
        total,
      }
    })
    .sort((a, b) => b.total - a.total)
}

/**
 * Confirmed (COMPLETED) sales per promoter × ISO week, attributed to the store where they were made and to the
 * promoter's supervisor (`cargarPlantillaDeLaOrg`). One row per (promoter, store). Weeks with zero sales are absent keys.
 */
export async function getSalesByPromoterWeekly(
  orgId: string,
  range: AggregationRange,
): Promise<
  Array<{
    staffId: string
    promoterName: string
    venueId: string
    venueName: string
    supervisorId: string | null
    supervisorName: string
    byWeek: Record<string, number>
    total: number
  }>
> {
  const week = weekLabelSql('sv."createdAt"', VENUE_TIMEZONE_DEFAULT)

  const grouped = await prisma.$queryRaw<
    Array<{
      staff_id: string | null
      first_name: string | null
      last_name: string | null
      venue_id: string | null
      venue_name: string | null
      week: string
      count: bigint
    }>
  >(Prisma.sql`
    SELECT s."id"             AS staff_id,
           s."firstName"      AS first_name,
           s."lastName"       AS last_name,
           v."id"             AS venue_id,
           v."name"           AS venue_name,
           ${Prisma.raw(week)} AS week,
           COUNT(*)           AS count
    ${completedSalesFromWhere(orgId, range)}
    GROUP BY s."id", s."firstName", s."lastName", v."id", v."name", ${Prisma.raw(week)}
    ORDER BY s."id", v."id", week
  `)

  const plantilla = await cargarPlantillaDeLaOrg(orgId)

  const map = new Map<
    string,
    { staffId: string; promoterName: string; venueId: string; venueName: string; byWeek: Record<string, number> }
  >()
  for (const [i, r] of grouped.entries()) {
    if (i > 0 && i % GRUPOS_POR_TURNO === 0) await soltarElHilo()
    // Sin promotor o sin tienda no se puede atribuir la venta: se descarta, igual que antes.
    if (!r.staff_id || !r.venue_id) continue
    const key = `${r.staff_id}|${r.venue_id}`
    const row = map.get(key) ?? {
      staffId: r.staff_id,
      promoterName: `${r.first_name ?? ''} ${r.last_name ?? ''}`.trim(),
      venueId: r.venue_id,
      venueName: r.venue_name ?? 'Sin tienda',
      byWeek: {},
    }
    row.byWeek[r.week] = (row.byWeek[r.week] ?? 0) + Number(r.count)
    map.set(key, row)
  }
  return Array.from(map.values())
    .map(r => {
      const sup = plantilla.supervisorDeLaVenta(r.staffId, r.venueId)
      const total = Object.values(r.byWeek).reduce((a, b) => a + b, 0)
      return { ...r, supervisorId: sup?.id ?? null, supervisorName: sup?.name ?? 'Sin supervisor', total }
    })
    .sort((a, b) => b.total - a.total)
}

/** Sales grouped by venue × ISO week and × month. */
export async function getSalesByStore(
  orgId: string,
  range: AggregationRange,
): Promise<Array<{ venueId: string; venueName: string; byWeek: Record<string, number>; byMonth: Record<string, number>; total: number }>> {
  const week = weekLabelSql('sv."createdAt"', VENUE_TIMEZONE_DEFAULT)
  const month = monthBucketSql('sv."createdAt"', VENUE_TIMEZONE_DEFAULT)

  const rows = await prisma.$queryRaw<
    Array<{ venue_id: string; venue_name: string | null; week: string; month: string; count: bigint }>
  >(Prisma.sql`
    SELECT v."id"               AS venue_id,
           v."name"             AS venue_name,
           ${Prisma.raw(week)}  AS week,
           ${Prisma.raw(month)} AS month,
           COUNT(*)             AS count
    ${completedSalesFromWhere(orgId, range)}
    GROUP BY v."id", v."name", ${Prisma.raw(week)}, ${Prisma.raw(month)}
    ORDER BY v."id", month, week
  `)

  const map = new Map<string, { name: string; byWeek: Record<string, number>; byMonth: Record<string, number> }>()
  for (const r of rows) {
    const n = Number(r.count)
    const row = map.get(r.venue_id) ?? { name: r.venue_name ?? 'Sin tienda', byWeek: {}, byMonth: {} }
    row.byWeek[r.week] = (row.byWeek[r.week] ?? 0) + n
    row.byMonth[r.month] = (row.byMonth[r.month] ?? 0) + n
    map.set(r.venue_id, row)
  }
  return Array.from(map.entries())
    .map(([venueId, val]) => {
      const total = Object.values(val.byWeek).reduce((a, b) => a + b, 0)
      return { venueId, venueName: val.name, byWeek: val.byWeek, byMonth: val.byMonth, total }
    })
    .sort((a, b) => b.total - a.total)
}

/**
 * Sales grouped by promoter (the staff who registered the sale on the TPV) × month.
 * Promoter attribution comes straight from `SaleVerification.staffId` — no
 * role lookup needed, unlike supervisors.
 */
export async function getSalesByPromoter(
  orgId: string,
  range: AggregationRange,
): Promise<Array<{ staffId: string | null; promoterName: string; byMonth: Record<string, number>; total: number }>> {
  const bucket = monthBucketSql('sv."createdAt"', VENUE_TIMEZONE_DEFAULT)

  const rows = await prisma.$queryRaw<
    Array<{ staff_id: string | null; first_name: string | null; last_name: string | null; bucket: string; count: bigint }>
  >(Prisma.sql`
    SELECT s."id"                AS staff_id,
           s."firstName"         AS first_name,
           s."lastName"          AS last_name,
           ${Prisma.raw(bucket)} AS bucket,
           COUNT(*)              AS count
    ${completedSalesFromWhere(orgId, range)}
    GROUP BY s."id", s."firstName", s."lastName", ${Prisma.raw(bucket)}
    ORDER BY s."id", bucket
  `)

  const map = new Map<string, { name: string; byMonth: Record<string, number> }>()
  for (const r of rows) {
    // `staffId` es obligatorio en el esquema, así que "Sin promotor" es defensivo:
    // sólo aparecería si el registro quedara huérfano. Se conserva el comportamiento previo.
    const key = r.staff_id ?? 'unassigned'
    const name = r.staff_id ? `${r.first_name ?? ''} ${r.last_name ?? ''}`.trim() : 'Sin promotor'
    const row = map.get(key) ?? { name, byMonth: {} }
    row.byMonth[r.bucket] = (row.byMonth[r.bucket] ?? 0) + Number(r.count)
    map.set(key, row)
  }
  return Array.from(map.entries())
    .map(([staffId, val]) => {
      const total = Object.values(val.byMonth).reduce((a, b) => a + b, 0)
      return { staffId: staffId === 'unassigned' ? null : staffId, promoterName: val.name, byMonth: val.byMonth, total }
    })
    .sort((a, b) => b.total - a.total)
}

export interface PromoterDailyRow {
  staffId: string | null
  promoterName: string
  /** Confirmed (COMPLETED) sales per day key ("YYYY-MM-DD"). */
  byDay: Record<string, number>
  /** Confirmed total for the current month (sum of byDay). Excludes toReview. */
  total: number
  /**
   * Count of FAILED verifications created THIS month — sales the PROMOTER must
   * fix on the TPV ("Pendientes de revisar por el promotor en TPV" → current
   * month column). NOT part of `total`.
   */
  toReview: number
  /**
   * Count of still-FAILED verifications created in PREVIOUS months — sales the
   * promoter never corrected ("Meses anteriores" column). NOT part of `total`.
   */
  toReviewPrevious: number
}

export interface PromoterDailyResult {
  /** Current month "YYYY-MM". */
  month: string
  /** Ordered day keys of the current month, day 1 → today (venue tz). */
  days: string[]
  rows: PromoterDailyRow[]
}

/**
 * "Ventas Totales por Promotor por día" — current month only (PlayTelecom, Asana
 * 1215613218390496). Per promoter: confirmed (COMPLETED) sales broken down by day,
 * the monthly confirmed total, and TWO "to review" counts of FAILED verifications
 * the promoter must correct on the TPV — `toReview` (created this month) and
 * `toReviewPrevious` (created in earlier months, never corrected). Neither "to
 * review" count is EVER added to `total`. Rows sorted by confirmed total desc.
 * Always the current month for the daily/total breakdown.
 */
export async function getSalesByPromoterDaily(orgId: string): Promise<PromoterDailyResult> {
  const tz = VENUE_TIMEZONE_DEFAULT

  // "Hoy" en hora del venue. Antes esto era
  // `new Date(new Date().toLocaleString('en-US', { timeZone: tz }))`, que construye la
  // fecha en la zona del PROCESO — el mes en curso podía salir distinto en dev y en prod
  // cerca de medianoche. `venueCivilDate` no depende del host.
  const hoy = venueCivilDate(new Date(), tz)
  const monthKey = `${hoy.year}-${String(hoy.month).padStart(2, '0')}`
  // Cadena explícita: `fromZonedTime` la lee en la zona del VENUE. Pasarle un `Date`
  // (como antes) la haría depender otra vez del host — es la trampa del `YYYY-MM-DD`
  // documentada en `.claude/rules/critical-warnings.md`.
  const rangeStart = fromZonedTime(`${monthKey}-01T00:00:00.000`, tz)

  // Columnas de día: 01 → hoy.
  const days: string[] = []
  for (let d = 1; d <= hoy.day; d++) days.push(`${monthKey}-${String(d).padStart(2, '0')}`)

  const dayBucket = dayBucketSql('sv."createdAt"', tz)
  const monthBucket = monthBucketSql('sv."createdAt"', tz)

  // COMPLETED se limita al mes en curso (desglose diario y total); FAILED se trae de
  // TODAS las fechas para poder partirlo en "este mes" vs "meses anteriores".
  const rows = await prisma.$queryRaw<
    Array<{
      staff_id: string | null
      first_name: string | null
      last_name: string | null
      day_key: string | null
      completed_count: bigint
      to_review: bigint
      to_review_previous: bigint
    }>
  >(Prisma.sql`
    SELECT s."id"        AS staff_id,
           s."firstName" AS first_name,
           s."lastName"  AS last_name,
           CASE WHEN sv."status" = 'COMPLETED' THEN ${Prisma.raw(dayBucket)} END AS day_key,
           COUNT(*) FILTER (WHERE sv."status" = 'COMPLETED')                                          AS completed_count,
           COUNT(*) FILTER (WHERE sv."status" = 'FAILED' AND ${Prisma.raw(monthBucket)} = ${monthKey}) AS to_review,
           COUNT(*) FILTER (WHERE sv."status" = 'FAILED' AND ${Prisma.raw(monthBucket)} <> ${monthKey}) AS to_review_previous
    FROM "SaleVerification" sv
    JOIN "Venue" v ON v."id" = sv."venueId"
    LEFT JOIN "Staff" s ON s."id" = sv."staffId"
    WHERE v."organizationId" = ${orgId}
      AND (
        (sv."status" = 'COMPLETED' AND sv."createdAt" AT TIME ZONE 'UTC' >= ${rangeStart})
        OR sv."status" = 'FAILED'
      )
    GROUP BY s."id", s."firstName", s."lastName",
             CASE WHEN sv."status" = 'COMPLETED' THEN ${Prisma.raw(dayBucket)} END
  `)

  const map = new Map<string, PromoterDailyRow>()
  for (const r of rows) {
    const key = r.staff_id ?? 'unassigned'
    const row =
      map.get(key) ??
      ({
        staffId: r.staff_id,
        promoterName: r.staff_id ? `${r.first_name ?? ''} ${r.last_name ?? ''}`.trim() : 'Sin promotor',
        byDay: {},
        total: 0,
        toReview: 0,
        toReviewPrevious: 0,
      } as PromoterDailyRow)

    if (r.day_key) {
      const n = Number(r.completed_count)
      row.byDay[r.day_key] = (row.byDay[r.day_key] ?? 0) + n
      row.total += n
    }
    // Los "por revisar" NUNCA se suman a `total`: son ventas que el promotor debe corregir
    // en el TPV, no ventas confirmadas.
    row.toReview += Number(r.to_review)
    row.toReviewPrevious += Number(r.to_review_previous)
    map.set(key, row)
  }

  const rowsOrdenadas = Array.from(map.values()).sort((a, b) => b.total - a.total)
  return { month: monthKey, days, rows: rowsOrdenadas }
}

// ============================================================
// Review (approve/reject) — delegates to venue-scoped service
// ============================================================

interface ServiceError extends Error {
  statusCode?: number
}

// AppError: el controlador sólo reenvía `code`/`details` de un AppError (nunca el `code` de Prisma).
function createServiceError(message: string, statusCode: number): ServiceError {
  return new AppError(message, statusCode)
}

/**
 * Org-scoped review wrapper.
 *
 * Validates the verification belongs to a venue inside `orgId`, then
 * delegates to `reviewSaleVerification` (venue service) which handles
 * status guard, validation, socket emit.
 */
export async function reviewOrgSaleVerification(
  orgId: string,
  params: {
    saleVerificationId: string
    reviewedById: string
    decision: ReviewDecision
    rejectionReasons?: SaleVerificationRejectionReason[]
    reviewNotes?: string
  },
) {
  const existing = await prisma.saleVerification.findUnique({
    where: { id: params.saleVerificationId },
    select: {
      id: true,
      venueId: true,
      venue: { select: { organizationId: true } },
    },
  })

  if (!existing) throw createServiceError('Sale verification not found', 404)
  if (existing.venue?.organizationId !== orgId) {
    throw createServiceError('Sale verification does not belong to this organization', 403)
  }

  return reviewSaleVerificationVenue(existing.venueId, params)
}

/**
 * Reopen an APPROVED (COMPLETED) sale verification — reverts it to PENDING so
 * the back-office can re-evaluate it. OWNER-only operation (gated upstream by
 * `sale-verifications:reopen` permission, OWNER-default per `permissions.ts`).
 *
 * Safety contract (verified cross-repo before shipping):
 *   - The SerializedItem (SIM) status stays SOLD — sale of physical inventory
 *     is unaffected. Approval/rejection is purely a documentation review state.
 *   - Payment / Order / CommissionCalculation / DigitalReceipt are untouched.
 *     No money moves, no inventory unwinds.
 *   - The TPV ("Mis Ventas") just re-renders the badge as Pendiente via the
 *     `sale-verification.reviewed` socket. The correction screen does NOT open
 *     on PENDING (only on FAILED), so the promoter sees no false prompt.
 *   - A future photo re-upload on the reopened sale stays PENDING (does NOT
 *     auto-complete) because serialized-inventory venues are gated by
 *     `requiresBackOfficeReview` in `createOrUpdateProofOfSale`.
 *
 * Scoping:
 *   - Verification must belong to a venue inside `orgId`.
 *   - The venue's org must have SERIALIZED_INVENTORY active (extra defense:
 *     reopen is meaningless for a restaurant that has no review step).
 *
 * Idempotency: the status guard `existing.status === 'COMPLETED'` makes double
 * calls / races into a 409 instead of a silent no-op or drift.
 */
export async function reopenOrgSaleVerification(
  orgId: string,
  params: {
    saleVerificationId: string
    reopenedById: string
    reason: string
    /** `operationHash` de la venta que se enseñó. Si ya no es ésa, no se reabre. */
    visto?: string
  },
) {
  const trimmedReason = params.reason?.trim() ?? ''
  if (trimmedReason.length < 5) {
    throw createServiceError('Un motivo de al menos 5 caracteres es obligatorio para reabrir la revisión', 400)
  }

  const existing = await prisma.saleVerification.findUnique({
    where: { id: params.saleVerificationId },
    select: {
      id: true,
      venueId: true,
      staffId: true,
      paymentId: true,
      status: true,
      venue: { select: { organizationId: true } },
    },
  })

  if (!existing) throw createServiceError('Sale verification not found', 404)
  if (existing.venue?.organizationId !== orgId) {
    throw createServiceError('Sale verification does not belong to this organization', 403)
  }
  if (existing.status !== 'COMPLETED') {
    throw createServiceError(`Only COMPLETED verifications can be reopened (current status=${existing.status})`, 409)
  }

  // Defense-in-depth: reopen is a white-label / serialized-inventory feature.
  // Block it for any venue that somehow lacks the module (shouldn't happen via
  // normal UI, but a stray API call should not bypass the scope).
  const serializedActive = await moduleService.isModuleEnabled(existing.venueId, MODULE_CODES.SERIALIZED_INVENTORY)
  if (!serializedActive) {
    throw createServiceError('Reopen is only available on serialized-inventory venues', 403)
  }

  const updated = await prisma.$transaction(async tx => {
    if (params.visto && operationHash(await tomarVenta(tx, orgId, existing.id)) !== params.visto) throw loVistoCambio()
    return tx.saleVerification.update({
      where: { id: existing.id },
      data: {
        status: 'PENDING',
        reviewedById: null,
        reviewedAt: null,
        reviewNotes: null,
        rejectionReasons: [],
      },
      include: {
        staff: { select: { id: true, firstName: true, lastName: true, email: true, photoUrl: true } },
        reviewedBy: { select: { id: true, firstName: true, lastName: true } },
        payment: { select: { id: true, amount: true, status: true, createdAt: true } },
      },
    })
  })

  // Audit trail — Render logs / BetterStack are the system of record.
  // Structured so a future query can filter by event name.
  logger.info(
    `[SALE_VERIFICATION_REOPEN] verification=${updated.id} org=${orgId} by=${params.reopenedById} ` +
      `previousStatus=COMPLETED reason="${trimmedReason.replace(/"/g, '\\"')}"`,
  )

  // Notify the promoter — TPV's "Mis Ventas" refreshes the badge via the same
  // socket event used for normal approve/reject. PENDING is already a handled
  // state on the TPV (no correction screen pops on PENDING).
  try {
    socketManager.broadcastToUser(existing.staffId, SocketEventType.SALE_VERIFICATION_REVIEWED, {
      saleVerificationId: updated.id,
      paymentId: updated.paymentId,
      status: updated.status,
      reviewedAt: null,
      reviewNotes: null,
      rejectionReasons: [],
      reviewedBy: null,
    })
  } catch (err: any) {
    logger.warn(`[SALE_VERIFICATION_REOPEN] socket emit failed for staff ${existing.staffId}: ${err?.message ?? err}`)
  }

  return updated
}

export type EditableForm = 'CASH' | 'CARD' | 'OTHER'

// Reverse of derivePaymentForm: the UI's 3 buckets map back to a canonical
// PaymentMethod. CREDIT_CARD round-trips to 'CARD' so the row redisplays stably.
const PAYMENT_FORM_TO_METHOD: Record<EditableForm, PaymentMethod> = {
  CASH: 'CASH',
  CARD: 'CREDIT_CARD',
  OTHER: 'OTHER',
}

const sinImporte = (v: Prisma.Decimal | null | undefined) => v == null || new Prisma.Decimal(v.toString()).isZero()

/**
 * Tablero hz:ec5af077:D2 (founder «A», 24-oct): corregir el importe de la venta mueve también su cuenta. Sólo cuando la
 * venta es el espejo de este cobro —1 artículo, cantidad 1, sin modificadores, sin IVA aparte, descuento, cargo, envío ni
 * propina, y ningún otro cobro vivo—, que es como la TPV registra las SIM (medido en producción). Cualquier otra forma lanza
 * 409 `SALE_AMOUNT_NOT_SIMPLE` antes de escribir nada: repartir un importe entre varios renglones sería adivinar.
 */
async function cuentaQueSigueAlCobro(tx: Prisma.TransactionClient, paymentId: string, venueId: string, cuentaTomada: string | null) {
  const cobro = await tx.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: { orderId: true, status: true, type: true, tipAmount: true },
  })
  // La cuenta se tomó ANTES que el cobro (orden global Order → Payment). Si el cobro cambió de cuenta entretanto
  // (reasignación), la tomada ya no es la suya: se reintenta, nunca se escribe sobre una cuenta sin su candado.
  if (cobro.orderId !== cuentaTomada) {
    const err = createServiceError('La venta cambió mientras se corregía. Vuelve a intentarlo.', 409) as ServiceError & { code?: string }
    err.code = 'ORDER_VERSION_CONFLICT'
    throw err
  }
  const orden = await tx.order.findFirst({
    where: { id: cobro.orderId, venueId },
    select: {
      id: true,
      venueId: true,
      version: true,
      status: true,
      paymentStatus: true,
      onlineOrder: { select: { venueId: true } },
      contratoDePrecio: true,
      subtotal: true,
      discountAmount: true,
      serviceChargeAmount: true,
      deliveryFeeAmount: true,
      taxAmount: true,
      tipAmount: true,
      total: true,
      paidAmount: true,
      remainingBalance: true,
      items: {
        select: {
          id: true,
          quantity: true,
          weightQuantity: true,
          discountAmount: true,
          taxAmount: true,
          _count: { select: { modifiers: true } },
        },
        take: 2,
      },
    },
  })
  const otrosCobros = orden
    ? await tx.payment.count({ where: { orderId: orden.id, id: { not: paymentId }, status: { not: 'FAILED' } } })
    : 0
  const articulo = orden?.items.length === 1 ? orden.items[0] : null
  const motivos = [
    ...(!orden ? ['la venta no tiene cuenta'] : []),
    ...(orden && claseDeEstado(orden.status) === 'CANCELADA' ? ['la cuenta está cancelada'] : []),
    ...(cobro.status !== 'COMPLETED' || cobro.type === 'REFUND' ? ['el cobro no es un cobro completado'] : []),
    ...(!sinImporte(cobro.tipAmount) || (orden && !sinImporte(orden.tipAmount)) ? ['tiene propina'] : []),
    ...(orden && !articulo ? ['no tiene exactamente un producto'] : []),
    ...(articulo && (articulo.quantity !== 1 || articulo.weightQuantity != null || articulo._count.modifiers > 0)
      ? ['el producto lleva cantidad, peso o modificadores']
      : []),
    ...(orden && (!sinImporte(orden.discountAmount) || (articulo && !sinImporte(articulo.discountAmount))) ? ['tiene descuento'] : []),
    ...(orden && (!sinImporte(orden.taxAmount) || (articulo && !sinImporte(articulo.taxAmount))) ? ['tiene IVA aparte'] : []),
    ...(orden && (!sinImporte(orden.serviceChargeAmount) || !sinImporte(orden.deliveryFeeAmount)) ? ['tiene cargo o envío'] : []),
    ...(otrosCobros > 0 ? ['la cuenta tiene otro cobro'] : []),
  ]
  if (motivos.length > 0 || !orden || !articulo) {
    const err = createServiceError(
      `El importe de esta venta no se puede corregir aquí porque ${motivos.join(', ')}. Aquí sólo se corrigen ventas de un producto con un solo cobro.`,
      409,
    ) as ServiceError & { code?: string; details?: Record<string, unknown> }
    err.code = 'SALE_AMOUNT_NOT_SIMPLE'
    err.details = { paymentId, motivos }
    throw err
  }
  return { orden, articuloId: articulo.id, tipo: cobro.type }
}

/** Escribe la cuenta (ya tomada con `FOR UPDATE`) con el importe nuevo y devuelve el antes/después para la bitácora. */
async function moverCuentaAlImporte(
  tx: Prisma.TransactionClient,
  { orden, articuloId, tipo }: Awaited<ReturnType<typeof cuentaQueSigueAlCobro>>,
  importe: number,
  editedById: string,
) {
  await rechazarSiCuentaAnuladaEnTx(tx, { venueId: orden.venueId, orderId: orden.id })
  const nuevo = new Prisma.Decimal(importe).toDecimalPlaces(2)
  // El cobro sintético de la venta verificada: nunca es un reembolso, no reabre nada (D19).
  const saldo = computeOrderBalance({ ...orden, subtotal: nuevo }, [
    { amount: nuevo, tipAmount: 0, type: tipo, reopenedAmount: null, reopenedTipAmount: null },
  ])
  await tx.orderItem.update({ where: { id: articuloId }, data: { unitPrice: nuevo, total: nuevo } })
  await tx.order.update({
    where: { id: orden.id },
    data: {
      subtotal: nuevo,
      total: saldo.total,
      paidAmount: saldo.paidAmount,
      remainingBalance: saldo.remainingBalance,
      ...(saldo.isFullyPaid ? { paymentStatus: 'PAID' as const } : {}),
      ...(saldo.isFullyPaid && saldo.total.gt(0) && orden.paymentStatus !== 'PAID' && orden.onlineOrder?.venueId === orden.venueId
        ? { loyaltyEligibleAt: new Date(), loyaltyStaffId: editedById }
        : {}),
      version: { increment: 1 },
    },
  })
  const foto = (o: { total: unknown; paidAmount: unknown; remainingBalance: unknown }) => ({
    total: Number(o.total),
    paidAmount: Number(o.paidAmount),
    remainingBalance: Number(o.remainingBalance),
  })
  return { orderId: orden.id, antes: foto(orden), despues: foto(saldo) }
}

const NOMBRE = { select: { firstName: true, lastName: true } }
const VENTA_COMO_ESTA = {
  id: true,
  venueId: true,
  staffId: true,
  createdAt: true,
  serialNumbers: true,
  status: true,
  isPortabilidad: true,
  linkingNumber: true,
  portedNumber: true,
  reviewNotes: true,
  rejectionReasons: true,
  reviewedById: true,
  reviewedBy: NOMBRE,
  staff: NOMBRE,
  venue: { select: { name: true, timezone: true } },
  payment: {
    select: {
      amount: true,
      netAmount: true,
      ...TENDER_SEMANTICS_SELECT,
      order: { select: { orderNumber: true, type: true, total: true, paidAmount: true, remainingBalance: true, paymentStatus: true } },
    },
  },
} satisfies Prisma.SaleVerificationSelect
export type VentaComoEsta = Prisma.SaleVerificationGetPayload<{ select: typeof VENTA_COMO_ESTA }>

/** La venta con su cobro y su cuenta: lo que una corrección puede cambiar. `null` si no es de esta organización. */
export const ventaComoEsta = (orgId: string, id: string, tx: Prisma.TransactionClient = prisma) =>
  tx.saleVerification.findFirst({ where: { id, venue: { organizationId: orgId } }, select: VENTA_COMO_ESTA })

/** La venta como está, con su revisión tomada: nadie la cambia hasta que termine `tx`. */
async function tomarVenta(tx: Prisma.TransactionClient, orgId: string, id: string): Promise<VentaComoEsta> {
  await tx.$queryRaw`SELECT 1 FROM "SaleVerification" WHERE id = ${id} FOR UPDATE`
  const venta = await ventaComoEsta(orgId, id, tx)
  if (!venta) throw createServiceError('Venta no encontrada', 404)
  return venta
}

/** Lo que `editOrgSaleVerification` lanza al terminar un ensayo: deshace su transacción y sale antes de avisarle al promotor. */
class EnsayoDeEdicion extends Error {
  constructor(readonly cambio: { hoy: VentaComoEsta; queda: VentaComoEsta }) {
    super('Ensayo de la corrección: no se escribió nada')
  }
}

/**
 * hz:39ee10e9:D9 · `editOrgSaleVerification` completo y sin escribir nada: cómo está y cómo quedaría la venta, o el rechazo que daría al guardar.
 * Así lo que se enseña antes de confirmar sale de quien lo guarda, no de una copia de sus reglas (igual que `ensayarReembolso`).
 */
export async function ensayarEdicionDeVenta(
  orgId: string,
  params: Omit<Parameters<typeof editOrgSaleVerification>[1], 'ensayo' | 'visto'>,
): Promise<{ hoy: VentaComoEsta; queda: VentaComoEsta }> {
  try {
    await editOrgSaleVerification(orgId, { ...params, ensayo: true })
  } catch (error) {
    if (error instanceof EnsayoDeEdicion) return error.cambio
    throw error
  }
  throw new Error('El ensayo de la corrección no se detuvo')
}

/**
 * Edit/correct a sale verification at org scope (back-office, OWNER-only).
 *
 * P1 fields: amount + forma de pago (Payment), isPortabilidad + status
 * (SaleVerification). Writes are atomic; an ActivityLog row records before/after
 * + reason for audit (this mutates a financial record). Commissions are NOT
 * recomputed (PlayTelecom doesn't use them; revenue charts are query-time and
 * self-correct). `reason` is mandatory (min 5 chars).
 */
export async function editOrgSaleVerification(
  orgId: string,
  params: {
    saleVerificationId: string
    editedById: string
    amount?: number
    paymentForm?: EditableForm
    isPortabilidad?: boolean
    status?: SaleVerificationStatus
    /** Comentario que el promotor lee en su TPV. OBLIGATORIO (>=5 chars) si el estado resultante es FAILED. */
    reviewNotes?: string
    /** Motivos categorizados (opcionales) para el reporte a Walmart. */
    rejectionReasons?: SaleVerificationRejectionReason[]
    reason: string
    /** Correrlo todo y deshacerlo (`ensayarEdicionDeVenta`). */
    ensayo?: true
    /** `operationHash` de lo que enseñó `ensayarEdicionDeVenta`. Si al guardar no es eso mismo, no se guarda nada. */
    visto?: string
  },
) {
  const trimmedReason = params.reason?.trim() ?? ''
  if (trimmedReason.length < 5) {
    throw createServiceError('Un motivo de al menos 5 caracteres es obligatorio para editar la venta', 400)
  }
  if (params.amount != null && (!Number.isFinite(params.amount) || params.amount < 0)) {
    throw createServiceError('El monto debe ser un número mayor o igual a 0', 400)
  }
  if (params.paymentForm != null && !['CASH', 'CARD', 'OTHER'].includes(params.paymentForm)) {
    throw createServiceError('Forma de pago inválida', 400)
  }
  if (params.status != null && !['PENDING', 'COMPLETED', 'FAILED', 'REJECTED'].includes(params.status)) {
    throw createServiceError('Estado inválido', 400)
  }

  const existing = await prisma.saleVerification.findUnique({
    where: { id: params.saleVerificationId },
    select: {
      id: true,
      venueId: true,
      staffId: true,
      paymentId: true,
      status: true,
      isPortabilidad: true,
      portedNumber: true,
      reviewNotes: true,
      rejectionReasons: true,
      payment: { select: { id: true, amount: true, method: true, orderId: true } },
      venue: { select: { organizationId: true } },
    },
  })

  if (!existing) throw createServiceError('Venta no encontrada', 404)
  if (existing.venue?.organizationId !== orgId) {
    throw createServiceError('La venta no pertenece a este negocio', 403)
  }

  const before = {
    status: existing.status,
    isPortabilidad: existing.isPortabilidad,
    amount: existing.payment ? Number(existing.payment.amount) : null,
    method: existing.payment?.method ?? null,
  }
  const nextStatus: SaleVerificationStatus = params.status ?? existing.status

  // Decidir la venta (pasar a aprobada, por revisar o rechazada) pide `approve` en la tienda de la venta; el monto solo, no.
  if (params.status != null && params.status !== existing.status && ['COMPLETED', 'FAILED', 'REJECTED'].includes(params.status)) {
    await assertCanApproveSale(params.editedById, existing.venueId)
  }

  // Candado "Revisar por promotor": la venta no puede quedar en FAILED sin un
  // comentario que le diga al promotor QUÉ corregir. Se satisface con el texto
  // entrante O con el ya guardado — así, editar el monto de una venta que ya
  // traía motivo no obliga a reescribirlo, pero los renglones legacy en blanco
  // sí se tienen que rellenar la primera vez que alguien los toca.
  let failedFeedback: { reviewNotes: string; rejectionReasons: SaleVerificationRejectionReason[] } | null = null
  if (nextStatus === 'FAILED') {
    const incoming = params.reviewNotes?.trim() ?? ''
    const carried = existing.reviewNotes?.trim() ?? ''
    const notes = incoming || carried
    if (notes.length < PROMOTER_FEEDBACK_MIN_CHARS) {
      throw createServiceError(PROMOTER_FEEDBACK_REQUIRED_MESSAGE, 400)
    }
    failedFeedback = {
      reviewNotes: notes,
      rejectionReasons: params.rejectionReasons ?? existing.rejectionReasons,
    }
  }

  const { sv: updated, statusBefore } = await prisma.$transaction(async tx => {
    // hz:433063d4:D18: la venta que trae un paquete no se edita desde aquí (ni importe, ni forma, ni nada): su dinero está apartado.
    const conPaquete = await tx.orderItem.findFirst({
      where: { creditPackId: { not: null }, order: { venueId: existing.venueId, payments: { some: { id: existing.paymentId } } } },
      select: { id: true },
    })
    if (conPaquete) throw errorDePaquete('PACK_IN_SALE_LOCKED')

    // 1. Payment (monto / forma de pago). Only rewrite `method` when the user
    // actually changed the payment-form bucket — otherwise an unrelated edit would
    // silently flip e.g. DEBIT_CARD → CREDIT_CARD (both render as "Tarjeta").
    //
    // Codex R13-3 (checkpoint 1 del webhook): la decisión ECONÓMICA se toma bajo el MUTEX del Payment (el mismo que la
    // convergencia y el PUT del dashboard), releyendo la fila VIGENTE: un cobro del protocolo de costo (tarifa congelada u
    // obligación TRANSACTION_COST) conserva su importe y su método — la evidencia bancaria, el costo y la venta original
    // quedarían referidos a otro cargo. Se rechaza con 409 y NADA se escribe (ni la verificación). Un no-op (el mismo importe,
    // la misma forma de pago), la revisión, las notas y el tipo de venta pasan; un cobro anterior al protocolo se edita como
    // siempre. El permiso OWNER y el `confirm:true` del MCP no acreditan otro importe bancario.
    // Codex R16-1: un REFUND pertenece al protocolo POR SU ORIGINAL (R14-2), así que la fila que decide su clasificación es la del
    // original, no sólo la propia: se toma el PAR en el orden de la unidad de costo (original → reembolso, con relectura del puntero
    // y reinicio) ANTES de releer, clasificar y escribir, y los dos candados se conservan hasta commitear. Con el original libre, un
    // segundo reembolso real podía meterlo al protocolo entre la clasificación «legacy» del reembolso y su UPDATE (R1 de −$40 a
    // +$40 sin movimiento bancario). Un cobro que no es reembolso toma sólo su fila, como antes.
    let methodChanged = false
    let viaExcepcionEfectivoManual = false
    let cuentaMovida: Awaited<ReturnType<typeof moverCuentaAlImporte>> | null = null
    let hoy: VentaComoEsta | null = null
    if (existing.payment) {
      // D2 (Codex r1): corregir el importe mueve la cuenta, así que la cuenta se toma PRIMERO, en el orden global de todo
      // dinero ligado a una orden (Order → Payment, `lockExistingOrderForPayment`): un cobro tardío de la TPV o un reembolso
      // del panel esperan a esta corrección (y la leen) en vez de cruzarse con ella o interbloquearse.
      const cuentaTomada =
        params.amount != null && existing.payment.orderId
          ? (await lockExistingOrderForPayment(tx, { venueId: existing.venueId, orderId: existing.payment.orderId }))
            ? existing.payment.orderId
            : null
          : null
      const candado = await bloquearConSuOriginal(tx, { paymentId: existing.payment.id, venueId: existing.venueId }, 'proteccion')
      if (!candado.existe) throw createServiceError('Venta no encontrada', 404)
      if (params.ensayo || params.visto) hoy = await tomarVenta(tx, orgId, existing.id)
      const vigente = await tx.payment.findUniqueOrThrow({
        where: { id: existing.payment.id },
        select: { amount: true, method: true, feeAmount: true },
      })
      methodChanged = params.paymentForm != null && derivePaymentForm(vigente.method) !== params.paymentForm
      const amountChanged = params.amount != null && new Prisma.Decimal(params.amount).toDecimalPlaces(2).comparedTo(vigente.amount) !== 0
      if (amountChanged || methodChanged) {
        const fields = [...(amountChanged ? ['amount'] : []), ...(methodChanged ? ['method'] : [])]
        // Rappi 2b: el total de un pedido de plataforma lo manda la plataforma (y Rappi con repartidor propio es sólo efectivo).
        if (existing.payment.orderId) {
          const orden = await tx.order.findFirst({
            where: { id: existing.payment.orderId, venueId: existing.venueId },
            select: { originSystem: true },
          })
          if (orden && esPedidoDePlataforma(orden))
            throw new BadRequestError(MENSAJE_ORDEN_DE_PLATAFORMA, 'ORDEN_DE_PLATAFORMA', { originSystem: orden.originSystem })
        }
        const esDelProtocolo = (await cobrosDelProtocolo(tx, [existing.payment.id])).has(existing.payment.id)
        // Excepción de efectivo manual (ver `efectivoManualEditable`): el cobro CASH sin afiliación lleva la llave `pricing: null`
        // y por eso «pertenece», pero no hay tarifa ni obligación que proteger. Sólo mueve la forma entre efectivo y otro.
        const efectivoManual =
          esDelProtocolo && (!methodChanged || params.paymentForm !== 'CARD') && (await efectivoManualEditable(tx, existing.payment.id))
        viaExcepcionEfectivoManual = efectivoManual
        if (esDelProtocolo && !efectivoManual) {
          const err = createServiceError(
            'Este cobro pertenece al protocolo de costo (tarifa congelada y obligación de costo): su importe y su forma de pago sólo cambian por reembolso, anulación o corrección acreditada, no desde la verificación de venta.',
            409,
          ) as ServiceError & { code?: string; details?: Record<string, unknown> }
          err.code = 'PAYMENT_PROTECTED_BY_COST_PROTOCOL'
          err.details = { paymentId: existing.payment.id, fields, reason: MOTIVO_EXCLUSION_DEL_PROTOCOLO }
          throw err
        }
        // Cambio de producto (spec 2026-10-20 §6.2, §6.7): el dinero de un cambio tampoco cambia de importe ni de forma desde aquí,
        // ni por la excepción de efectivo manual (409 PAYMENT_PROTECTED_BY_EXCHANGE, nada se escribe).
        if ((await exchangeProtectedPayments(tx, [existing.payment.id])).has(existing.payment.id)) {
          throw paymentProtectedByExchange(existing.payment.id, fields)
        }
        // D2: la cuenta sigue al importe; se valida ANTES de escribir el cobro para que un 409 no deje nada a medias.
        const cuenta = amountChanged ? await cuentaQueSigueAlCobro(tx, existing.payment.id, existing.venueId, cuentaTomada) : null
        // La forma corregida arrastra su `fundsFlow`: la caja y el saldo disponible lo leen por encima de `method`
        // (`tenderSemantics`). Sin esto, un CASH → OTHER seguía contando como efectivo del cajón.
        await tx.payment.update({
          where: { id: existing.payment.id },
          data: {
            // El neto acompaña al importe (Codex r1 P2: el MCP mostraba importe $100 / neto $0).
            ...(amountChanged ? { amount: params.amount, netAmount: new Prisma.Decimal(params.amount!).minus(vigente.feeAmount) } : {}),
            ...(methodChanged
              ? {
                  method: PAYMENT_FORM_TO_METHOD[params.paymentForm!],
                  fundsFlow: params.paymentForm === 'CASH' ? PaymentFundsFlow.CASH_DRAWER : PaymentFundsFlow.EXTERNAL_RECORDED,
                }
              : {}),
          },
        })
        if (cuenta) cuentaMovida = await moverCuentaAlImporte(tx, cuenta, params.amount!, params.editedById)
      }
    }

    // 2. SaleVerification (tipo de venta + estado + metadata de revisión).
    // Only touch reviewer metadata when the status actually TRANSITIONS — editing
    // data on an already-COMPLETED sale must not rewrite who/when it was approved.
    // Codex r1 C1: sin `status` pedido, el estado no se escribe (lo de la fila ahora, no lo leído antes de la transacción).
    const statusRequested = params.status != null
    const statusChanged = nextStatus !== existing.status
    // El sello de revisor sólo se reescribe cuando el estado TRANSICIONA — editar
    // el monto de una venta ya revisada no debe cambiar quién/cuándo la revisó.
    const reviewerStamp = statusChanged ? { reviewedById: params.editedById, reviewedAt: new Date() } : {}
    const reviewMeta =
      nextStatus === 'FAILED'
        ? // "Revisar por promotor": el comentario SIEMPRE viaja (garantizado arriba).
          { ...reviewerStamp, ...failedFeedback! }
        : !statusChanged
          ? {}
          : nextStatus === 'PENDING'
            ? { reviewedById: null, reviewedAt: null, reviewNotes: null, rejectionReasons: [] }
            : nextStatus === 'COMPLETED'
              ? { ...reviewerStamp, rejectionReasons: [] }
              : // REJECTED (terminal): sin motivos de corrección, pero el PORQUÉ del rechazo sí queda en la venta.
                // Asana 1218872033233773: antes se borraba y el motivo vivía sólo en la bitácora, así que la
                // columna «Razón» del dashboard salía en «—». Gana el comentario explícito; si no, el motivo de la edición.
                { ...reviewerStamp, reviewNotes: params.reviewNotes?.trim() || trimmedReason, rejectionReasons: [] }

    // Portabilidad → línea nueva: el portado ya no es de esta venta (si no, nadie lo podría borrar y seguiría avisando).
    const clearsPorted = existing.isPortabilidad && params.isPortabilidad === false
    // Lo que depende del estado leído (el estado pedido o la nota de una FAILED) sólo se escribe si la fila sigue en él:
    // una reapertura a la vez no termina aprobada sin `approve`. Si cambió, 409 y la transacción entera se deshace.
    const casStatus = statusRequested || nextStatus === 'FAILED'
    const sv = await tx.saleVerification
      .update({
        where: { id: existing.id, ...(casStatus ? { status: existing.status } : {}) },
        data: {
          ...(params.isPortabilidad != null ? { isPortabilidad: params.isPortabilidad } : {}),
          ...(clearsPorted ? { portedNumber: null, portedNumberSource: null, portedNumberSetAt: null } : {}),
          ...(statusRequested ? { status: nextStatus } : {}),
          ...reviewMeta,
        },
        include: {
          staff: { select: { id: true, firstName: true, lastName: true, email: true, photoUrl: true } },
          reviewedBy: { select: { id: true, firstName: true, lastName: true } },
          payment: { select: { id: true, amount: true, method: true, status: true, createdAt: true } },
        },
      })
      .catch((err: unknown) => {
        if (casStatus && err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025') {
          throw new ConflictError('La venta cambió mientras la editabas; vuelve a abrirla', 'SALE_VERIFICATION_CHANGED', {
            saleVerificationId: existing.id,
            expectedStatus: existing.status,
          })
        }
        throw err
      })
    // Sin estado pedido, la bitácora dice el de la fila (la edición no lo movió).
    const statusBefore = statusRequested ? existing.status : sv.status

    // 3. Audit (financial edit → DB record, not just logs)
    await tx.activityLog.create({
      data: {
        staffId: params.editedById,
        venueId: existing.venueId,
        action: 'SALE_VERIFICATION_EDIT',
        entity: 'SaleVerification',
        entityId: existing.id,
        data: {
          reason: trimmedReason,
          before: { ...before, status: statusBefore, ...(clearsPorted ? { portedNumber: existing.portedNumber } : {}) },
          after: {
            status: sv.status,
            isPortabilidad: params.isPortabilidad ?? existing.isPortabilidad,
            amount: params.amount ?? before.amount,
            method: methodChanged ? PAYMENT_FORM_TO_METHOD[params.paymentForm!] : before.method,
            ...(clearsPorted ? { portedNumber: null } : {}),
          },
          // Queda escrito que el dinero cambió por la excepción de efectivo manual, no por una corrección acreditada.
          ...(viaExcepcionEfectivoManual ? { viaExcepcionEfectivoManual: true } : {}),
          ...(cuentaMovida ? { cuenta: cuentaMovida } : {}),
        } as Prisma.InputJsonValue,
      },
    })

    if (hoy) {
      const cambio = { hoy, queda: (await ventaComoEsta(orgId, existing.id, tx))! }
      if (params.ensayo) throw new EnsayoDeEdicion(cambio)
      if (operationHash(cambio) !== params.visto) throw loVistoCambio()
    }
    return { sv, statusBefore }
  }, ORDER_LOCK_WAIT_BUDGET)

  logger.info(
    `[SALE_VERIFICATION_EDIT] verification=${existing.id} org=${orgId} by=${params.editedById} ` +
      `status=${statusBefore}->${updated.status} amount=${before.amount}->${params.amount ?? before.amount} ` +
      `reason="${trimmedReason.replace(/"/g, '\\"')}"`,
  )

  // Best-effort: refresh the promoter's TPV badge (harmless if the promoter left).
  try {
    socketManager.broadcastToUser(existing.staffId, SocketEventType.SALE_VERIFICATION_REVIEWED, {
      saleVerificationId: updated.id,
      paymentId: updated.paymentId,
      status: updated.status,
      reviewedAt: updated.reviewedAt,
      reviewNotes: updated.reviewNotes ?? null,
      rejectionReasons: updated.rejectionReasons ?? [],
      reviewedBy: updated.reviewedBy ? `${updated.reviewedBy.firstName} ${updated.reviewedBy.lastName}`.trim() : null,
    })
  } catch (err: any) {
    logger.warn(`[SALE_VERIFICATION_EDIT] socket emit failed for staff ${existing.staffId}: ${err?.message ?? err}`)
  }

  return updated
}

/**
 * El back-office corrige el número de vinculación y/o el portado (spec §5.3, punto 4). Va aparte del PATCH de edición:
 * `EditSaleDialog` manda todos los campos y registraría cambios que no hubo.
 *
 * Cada número que llega se guarda con `…Source = BACKOFFICE` y `…SetAt`, también si es el mismo (así se confirma uno de 9),
 * y deja su `ActivityLog` con lo que había, en la misma transacción. La fila se toma con candado: el «antes» de la
 * bitácora es el que se pisa, aunque la terminal escriba al mismo tiempo (ella ya no pisa un número del back-office).
 */
export async function setOrgSaleVerificationNumbers(
  orgId: string,
  params: {
    saleVerificationId: string
    editedById: string
    linkingNumber?: string
    portedNumber?: string
    allowNineDigits?: boolean
    reason?: string
    /** Los números que se enseñaron: si ya no son ésos, no se corrige nada. */
    visto?: { linkingNumber: string | null; portedNumber: string | null }
  },
) {
  // Apagado ⇒ 403 antes que cualquier otra cosa (regla de todo el número de vinculación).
  if (!(await isLinkingNumberEnabledForOrg(orgId))) {
    throw new ForbiddenError('El número de vinculación no está activo en este negocio', 'LINKING_NUMBER_DISABLED')
  }
  const fields = (
    [
      ['linkingNumber', params.linkingNumber],
      ['portedNumber', params.portedNumber],
    ] as const
  ).flatMap(([field, raw]) => (raw === undefined ? [] : [{ field, digits: normalizeLinkingNumber(raw) }]))
  if (fields.length === 0) throw new BadRequestError('Manda el número de vinculación, el portado o los dos')
  for (const { field, digits } of fields) {
    if (!isValidBackofficeNumber(digits, params.allowNineDigits === true)) {
      throw new BadRequestError('El número debe tener 10 dígitos (o 9, confirmado)', 'INVALID_LINKING_NUMBER', { field })
    }
  }
  const linking = fields.find(f => f.field === 'linkingNumber')?.digits
  const ported = fields.find(f => f.field === 'portedNumber')?.digits
  const reason = params.reason?.trim() || null

  const updated = await prisma.$transaction(async tx => {
    const [sv] = await tx.$queryRaw<
      Array<{ id: string; venueId: string; isPortabilidad: boolean; linkingNumber: string | null; portedNumber: string | null }>
    >`
      SELECT sv.id, sv."venueId", sv."isPortabilidad", sv."linkingNumber", sv."portedNumber"
      FROM "SaleVerification" sv
      WHERE sv.id = ${params.saleVerificationId}
      FOR UPDATE OF sv
    `
    if (!sv) throw createServiceError('Venta no encontrada', 404)
    const venue = await tx.venue.findUnique({ where: { id: sv.venueId }, select: { organizationId: true } })
    if (venue?.organizationId !== orgId) throw createServiceError('La venta no pertenece a este negocio', 403)
    if (params.visto && fields.some(({ field }) => sv[field] !== params.visto![field])) throw loVistoCambio()
    if (!sv.isPortabilidad && fields.some(f => f.field === 'portedNumber')) {
      throw new BadRequestError('Esta venta no es de portabilidad: no lleva número portado', 'NOT_PORTABILIDAD')
    }

    const now = new Date()
    const source = SaleVerificationNumberSource.BACKOFFICE
    const data: Prisma.SaleVerificationUpdateInput = {
      ...(linking !== undefined && { linkingNumber: linking, linkingNumberSource: source, linkingNumberSetAt: now }),
      ...(ported !== undefined && { portedNumber: ported, portedNumberSource: source, portedNumberSetAt: now }),
    }
    const row = await tx.saleVerification.update({
      where: { id: sv.id },
      data,
      select: {
        id: true,
        linkingNumber: true,
        portedNumber: true,
        linkingNumberSource: true,
        portedNumberSource: true,
        linkingNumberSetAt: true,
        portedNumberSetAt: true,
      },
    })
    for (const { field, digits } of fields) {
      await tx.activityLog.create({
        data: {
          staffId: params.editedById,
          venueId: sv.venueId,
          organizationId: orgId,
          action: 'SALE_VERIFICATION_NUMBER_EDIT',
          entity: 'SaleVerification',
          entityId: sv.id,
          data: { field, before: sv[field], after: digits, reason, source: 'BACKOFFICE' },
        },
      })
    }
    return row
  }, ORDER_LOCK_WAIT_BUDGET)

  logger.info(
    `[SALE_VERIFICATION_NUMBER_EDIT] verification=${updated.id} org=${orgId} by=${params.editedById} ` +
      `fields=${fields.map(f => f.field).join(',')}`,
  )
  return updated
}

// Utility — parse a single query date as a venue-local day boundary, converted
// to the UTC instant stored in the DB. A malformed/invalid string is IGNORED
// (returns undefined → the bound is simply not applied, matching "no param =
// no filter") so it never reaches Prisma as `new Date("Invalid Date")`, which
// Prisma rejects with a 500.
function parseVenueDayBoundary(dateStr: string, boundary: 'start' | 'end'): Date | undefined {
  // Expect a calendar day "YYYY-MM-DD" in venue-local time.
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return undefined
  const time = boundary === 'end' ? 'T23:59:59.999' : 'T00:00:00'
  const local = new Date(`${dateStr}${time}`)
  if (Number.isNaN(local.getTime())) return undefined // shape ok but not a real date (e.g. 2026-13-99)
  return fromZonedTime(local, VENUE_TIMEZONE_DEFAULT)
}

// Utility — parse query dates with venue-timezone-aware day boundaries
export function parseRange(fromDateStr?: string, toDateStr?: string): AggregationRange {
  const range: AggregationRange = {}
  if (fromDateStr) {
    const from = parseVenueDayBoundary(fromDateStr, 'start')
    if (from) range.fromDate = from
  }
  if (toDateStr) {
    const to = parseVenueDayBoundary(toDateStr, 'end')
    if (to) range.toDate = to
  }
  return range
}
