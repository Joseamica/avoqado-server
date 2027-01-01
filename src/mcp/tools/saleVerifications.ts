import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { formatInTimeZone } from 'date-fns-tz'
import { z } from 'zod'
import { hasPermission } from '@/services/access/access.service'
import prisma from '@/utils/prismaClient'
import type { McpScope } from '../scope'
import { sinRuido } from '../decimales'
import { ScopeError, enforceWriteScope } from '../guard'
import { cayoEnOtro, porQueNo, YA_CAMBIO } from '../loQueSeVio'
import { text } from '../respond'
import { auditMcpWrite } from '../audit'
import { isWholeCents } from '@/services/product-variants/variantNaming'
import { PROMOTER_FEEDBACK_MIN_CHARS } from '@/services/dashboard/sale-verification.dashboard.service'
import { comisionDeLaVenta, type ComisionDeLaVenta } from '@/services/dashboard/cash-out/cash-out.ledger.service'
import { LO_VISTO_CAMBIO } from '@/services/shared/loVistoCambio'
import { paymentCountsAsDrawerCash } from '@/services/shared/tenderSemantics'
import { formatoPesos } from '@/services/giftCards/giftCardLimits'
import { DEFAULT_TIMEZONE } from '@/utils/datetime'
import { operationHash } from '@/utils/operationHash'
import { isLinkingNumberEnabledForOrg } from '@/services/playtelecom/linkingNumber.flag'
import { isValidTerminalNumber, normalizeLinkingNumber } from '@/services/playtelecom/linkingNumber.rules'
import {
  getOrgSalesSummary,
  getSalesByMonth,
  getSalesByCity,
  getSalesByStore,
  getSalesBySupervisor,
  getSalesByPromoter,
  getSalesByPromoterDaily,
  getSalesByPromoterWeekly,
  getSalesBySaleTypeWeekly,
  getSalesBySimTypeWeekly,
  getOrgStructure,
  listOrgSaleVerifications,
  parseRange,
  reviewOrgSaleVerification,
  reopenOrgSaleVerification,
  editOrgSaleVerification,
  ensayarEdicionDeVenta,
  ventaComoEsta,
  type VentaComoEsta,
  type OrgSaleListRow,
  setOrgSaleVerificationNumbers,
} from '@/services/dashboard/sale-verification.org.dashboard.service'

const ESTADO: Record<string, string> = {
  PENDING: 'En revisión por administración',
  PROCESSING: 'Procesándose',
  COMPLETED: 'Aprobada',
  FAILED: 'Revisar por promotor',
  REJECTED: 'Rechazada',
  SKIPPED: 'Sin verificar',
}
const FORMA: Record<string, string> = {
  CASH: 'efectivo',
  CREDIT_CARD: 'tarjeta de crédito',
  DEBIT_CARD: 'tarjeta de débito',
  OTHER: 'otro medio',
}
const TIPO_DE_VENTA: Record<string, string> = { LINEA_NUEVA: 'Línea nueva', PORTABILIDAD: 'Portabilidad', ESIM: 'eSIM' }
const FORMA_DEL_EXCEL: Record<string, string> = { CASH: 'Efectivo', CARD: 'Tarjeta', OTHER: 'Otro', NONE: 'No aplica' }
const nombre = (p: { firstName: string | null; lastName: string | null } | null) => `${p?.firstName ?? ''} ${p?.lastName ?? ''}`.trim()

/** `true` si AAAA-MM-DD existe en el calendario: `new Date('2026-02-31')` no falla, se brinca a marzo. */
const esUnDia = (d: string) => {
  const t = new Date(`${d}T00:00:00Z`)
  return !Number.isNaN(t.getTime()) && t.toISOString().startsWith(d)
}

/** Una venta en un renglón, con los nombres y valores del Excel que baja el DASHBOARD («Ventas» › Exportar): se pueden juntar. */
const COLUMNAS: Record<string, (v: OrgSaleListRow) => string | number> = {
  'ID Venta': v => v.id,
  'ID SIM': v => v.serialNumbers[0] ?? '',
  'SIMs Adicionales': v => v.serialNumbers.slice(1).join(', '),
  'Número de vinculación': v => v.linkingNumber ?? '',
  'Número portado': v => v.portedNumber ?? '',
  'Tipo SIM': v => v.category?.name ?? '',
  Fecha: v => formatInTimeZone(v.createdAt, DEFAULT_TIMEZONE, 'yyyy-MM-dd'),
  Hora: v => formatInTimeZone(v.createdAt, DEFAULT_TIMEZONE, 'HH:mm:ss'),
  Promotor: v => nombre(v.staff),
  Ciudad: v => v.venue.city ?? '',
  Tienda: v => v.venue.name,
  'Tipo de Venta': v => TIPO_DE_VENTA[v.saleType] ?? v.saleType,
  'Forma de Pago': v => (v.payment?.amount === 0 ? 'Gratis' : FORMA_DEL_EXCEL[v.payment?.paymentForm ?? 'NONE']),
  'Monto MXN': v => v.payment?.amount ?? 0,
  Status: v => (v.hasVerification ? (ESTADO[v.status] ?? v.status) : 'Sin verificación'),
  'Fecha original': v => formatInTimeZone(v.originalCreatedAt ?? v.createdAt, DEFAULT_TIMEZONE, 'yyyy-MM-dd HH:mm:ss'),
}

/** De qué venta se habla: su SIM, quién la hizo, dónde y cuándo. */
function cualVenta(v: Pick<VentaComoEsta, 'serialNumbers' | 'staff' | 'venue' | 'createdAt'>): string {
  const dia = new Intl.DateTimeFormat('es-MX', { dateStyle: 'long', timeZone: v.venue.timezone })
  const sims = v.serialNumbers.length ? ` del SIM ${v.serialNumbers.join(', ')}` : ''
  return `la venta${sims} que hizo ${nombre(v.staff)} en ${v.venue.name} el ${dia.format(v.createdAt)}`
}

/**
 * Qué le pasa a la comisión de quien vendió. La da o la quita después la revisión de comisiones: aquí va su regla y lo de hoy. `c` es la de
 * la venta como quedaría; el importe sólo lo lee quien puede ver las comisiones de esa tienda.
 */
function queHaceLaComision(c: ComisionDeLaVenta, hoy: VentaComoEsta, queda: Pick<VentaComoEsta, 'status'>, verla: boolean): string | null {
  if (!c) return null
  const quien = nombre(hoy.staff)
  const de = (importe: number) => (verla ? ` de ${formatoPesos(importe)}` : '')
  const [estaba, aprobada] = [hoy.status === 'COMPLETED', queda.status === 'COMPLETED']
  if ('ganaria' in c) {
    if (aprobada)
      return `En la siguiente revisión de comisiones ${quien} gana la de esta venta${verla ? `, hoy ${formatoPesos(c.ganaria)}` : ''}.`
    return estaba ? `Mientras no se apruebe otra vez, ${quien} no gana su comisión${de(c.ganaria)} por esta venta.` : null
  }
  if (c.estado === 'CLAWED_BACK')
    return aprobada && !estaba ? `La comisión${de(c.importe)} que ya se le quitó a ${quien} por esta venta no regresa.` : null
  if (aprobada) return `${quien} conserva la comisión${de(c.importe)} que ya tiene por esta venta.`
  return c.estado === 'AVAILABLE'
    ? `Si en la siguiente revisión de comisiones sigue sin aprobarse, a ${quien} se le quita su comisión${de(c.importe)}, y aprobarla después no se la regresa.`
    : `${quien} ya retiró su comisión${de(c.importe)} por esta venta: si en la siguiente revisión de comisiones sigue sin aprobarse, queda marcada como quitada, pero no se le descuenta sola.`
}

/** Lo que ya le pasó a la comisión de ESA venta. Cuánto ganaría no va: lo mueve otra venta de la misma persona (Codex dinero r1 B14). */
const enQueEsta = (c: ComisionDeLaVenta) => (c && 'estado' in c ? c.estado : null)
/** Al terminar, si la vista previa anunció algo que hace después la revisión de comisiones. */
const faltaSuComision = (dicho: string | null) =>
  dicho?.includes('siguiente revisión') ? ' Su comisión se revisa después y aparte: aquí todavía no se confirma.' : ''

/** Lo que cambia entre cómo está la venta y cómo quedaría, en frases. */
function queCambia(hoy: VentaComoEsta, queda: VentaComoEsta): string[] {
  const [a, b] = [hoy.payment, queda.payment]
  const importe = Number(b.amount)
  const cuenta = b.order && a.order && Number(a.order.total) !== Number(b.order.total) ? b.order : null
  const enCaja = paymentCountsAsDrawerCash(b)
  const quien = nombre(hoy.staff)
  const notas = queda.reviewNotes !== hoy.reviewNotes && queda.reviewNotes
  return [
    Number(a.amount) !== importe &&
      `El importe pasa de ${formatoPesos(Number(a.amount))} a ${formatoPesos(importe)}` +
        (cuenta ? `, también en su cuenta ${cuenta.orderNumber}${cuenta.paymentStatus === 'PAID' ? ', que queda pagada' : ''}` : '') +
        (Number(b.netAmount) !== importe ? `; ya sin la comisión de la tarjeta, ${formatoPesos(Number(b.netAmount))}` : '') +
        '.',
    a.method !== b.method &&
      `La forma de pago pasa de ${FORMA[a.method] ?? a.method} a ${FORMA[b.method] ?? b.method}` +
        (paymentCountsAsDrawerCash(a) === enCaja
          ? ''
          : enCaja
            ? ' y cuenta como efectivo de la caja'
            : ' y deja de contar como efectivo de la caja') +
        '.',
    hoy.isPortabilidad !== queda.isPortabilidad &&
      (queda.isPortabilidad
        ? 'Pasa de línea nueva a portabilidad.'
        : `Pasa de portabilidad a línea nueva${hoy.portedNumber ? ` y se borra su número portado ${hoy.portedNumber}` : ''}.`),
    hoy.status !== queda.status && `Pasa de «${ESTADO[hoy.status]}» a «${ESTADO[queda.status]}».`,
    notas && (queda.status === 'FAILED' ? `A ${quien} le llega qué corregir: «${notas}».` : `Motivo: «${notas}».`),
    !queda.rejectionReasons.length && hoy.rejectionReasons.length && 'Se quitan los motivos que tenía marcados.',
    !queda.reviewNotes && hoy.reviewNotes && `Se borra el comentario que tenía: «${hoy.reviewNotes}».`,
    !queda.reviewedById && hoy.reviewedById && `Ya no dice que la revisó ${nombre(hoy.reviewedBy)}.`,
  ].filter((x): x is string => !!x)
}

/**
 * Org-level CONFIRMED-sales reporting (PlayTelecom / serialized-inventory
 * back-office). Mirrors the dashboard "Ventas" executive view: every grouping
 * counts only SaleVerification.status=COMPLETED ("ventas confirmadas") — sales
 * still under review never inflate these numbers.
 */
export function registerSaleVerificationTools(server: McpServer, scope: McpScope) {
  /** Same gate as the dashboard routes: `sale-verifications:review` on at least one venue of the active org. */
  function requireReviewAccess(): void {
    for (const access of scope.perVenueAccess.values()) {
      if (access.organizationId === scope.activeOrg && hasPermission(access, 'sale-verifications:review')) return
    }
    throw new ScopeError('Missing permission sale-verifications:review in this organization')
  }

  server.tool(
    'org_confirmed_sales_report',
    'CONFIRMED sales report for the connected organization (serialized-inventory / PlayTelecom back-office). Only counts sales whose back-office verification is COMPLETED ("venta correcta") — sales "en revisión" or without evidence are EXCLUDED from every figure. groupBy: "summary" (KPIs incl. confirmedRevenue + pending/failed/rejected counters), "month", "city", "store", "supervisor" (the supervisor of the person who made each sale — the MANAGER of their store; the org ADMIN role alone never makes someone a supervisor), "promoter" (the staff who sold, monthly), or "promoterDaily" (CURRENT MONTH only — per promoter per day, plus a `toReview` count of FAILED sales the promoter must fix on the TPV, which are NOT in the total). Answers "¿cuántas ventas confirmadas llevamos por ciudad/tienda/promotor? ¿cuáles tiene que corregir cada promotor?". Optional fromDate/toDate (YYYY-MM-DD) limit the window (ignored for promoterDaily); omit for full history. New: "saleTypeWeekly" and "simTypeWeekly" give week-by-week breakdowns whose totals reconcile with the weekly figures. "promoterWeekly" (por promotor × semana, ya atribuido a su tienda y supervisor — úsalo para análisis por supervisor sin cruzar datos).',
    {
      groupBy: z
        .enum([
          'summary',
          'month',
          'city',
          'store',
          'supervisor',
          'promoter',
          'promoterDaily',
          'saleTypeWeekly',
          'simTypeWeekly',
          'promoterWeekly',
        ])
        .describe(
          'Aggregation: summary KPIs; confirmed sales by month / city / store / supervisor / promoter / promoterDaily; WEEKLY tables saleTypeWeekly (Líneas Nuevas vs Portabilidades) and simTypeWeekly ($100 de Promotor / SIM de Evento / e-SIM / SIM de Caja Vinculado / Otros SIMs — "Otros SIMs" groups every other category, e.g. the "$xx de caja" family and "SIM de regalo"); or promoterWeekly (per promoter × week, attributed to store + supervisor)',
        ),
      fromDate: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe('Window start (YYYY-MM-DD, venue timezone). Omit for full history'),
      toDate: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe('Window end (YYYY-MM-DD, venue timezone). Omit for full history'),
    },
    async ({ groupBy, fromDate, toDate }) => {
      requireReviewAccess()
      const orgId = scope.activeOrg
      const range = parseRange(fromDate, toDate)

      switch (groupBy) {
        case 'summary':
          return text(await getOrgSalesSummary(orgId, range))
        case 'month':
          return text(await getSalesByMonth(orgId, range))
        case 'city':
          return text(await getSalesByCity(orgId, range))
        case 'store':
          return text(await getSalesByStore(orgId, range))
        case 'supervisor':
          return text(await getSalesBySupervisor(orgId, range))
        case 'promoter':
          return text(await getSalesByPromoter(orgId, range))
        case 'promoterDaily':
          return text(await getSalesByPromoterDaily(orgId))
        case 'saleTypeWeekly':
          return text(await getSalesBySaleTypeWeekly(orgId, range))
        case 'simTypeWeekly':
          return text(await getSalesBySimTypeWeekly(orgId, range))
        case 'promoterWeekly':
          return text({ promoters: await getSalesByPromoterWeekly(orgId, range) })
      }
    },
  )

  server.tool(
    'org_structure',
    'The organization roster: each supervisor (the store MANAGER) → their stores → the promoters (CASHIER/WAITER staff) working there. Includes stores with ZERO sales and stores with no assigned supervisor (unassignedStores). Answers "¿qué tiendas y promotores tiene cada supervisor? ¿qué promotores hay en la tienda X?". Serialized-inventory / PlayTelecom org back-office. No arguments — uses your active organization.',
    {},
    async () => {
      requireReviewAccess()
      return text(await getOrgStructure(scope.activeOrg))
    },
  )

  server.tool(
    'list_sale_verifications',
    'List INDIVIDUAL sale verifications (the back-office approval queue) for your organization — the per-sale detail behind the confirmed-sales counters. Each row is one sale with its status (PENDING/COMPLETED/FAILED/REJECTED), the promoter, the store, the SIM(s), and — when not approved — WHY. Filter by status (e.g. FAILED = las que el promotor debe corregir; REJECTED = rechazadas), by promoter (staffId), by portabilidad, or free `search` (ICCID / promoter name). When the organization has the número de vinculación turned on, each row also carries linkingNumber (número de vinculación) and portedNumber (número portado), who set each one (…Source: TPV, BACKOFFICE, EXTERNAL_SALE, IMPORT) and when (…SetAt), and numberAlerts: LINKING_DUPLICATE (la vinculación ya está registrada en otra venta, con cuál y su SIM en matches[].iccid; el número portado sí puede repetirse), NOT_10_DIGITS, LINKING_MISSING / PORTED_MISSING; and a `search` of 9 or 10 digits (spaces or dashes allowed) finds the sale by its número de vinculación or portado. Answers "muéstrame las ventas en revisión / rechazadas y por qué", "¿qué tiene pendiente de corregir el promotor X?". Paginated. Serialized-inventory / PlayTelecom back-office. IMPORTANT: a row with hasVerification:false is a payment that was recorded WITHOUT its sale verification (no SIM, no promoter, no photos) — its `id` is the PAYMENT id, not a verification id, so it CANNOT be approved, rejected or edited. Report those rows as incomplete sales that need support; never pass their id to review_sale_verification. THE DATE of a sale (createdAt, and «Fecha»/«Hora» in compact) is when the promoter registered it; if the back-office sent it back to be corrected and the promoter submitted it again, it is when they submitted it last, and the first date stays in originalCreatedAt («Fecha original»). The date range and every sales report use that same date; when it was approved never counts. TO LOAD SALES INTO A SPREADSHEET or read more than a few: ALWAYS pass compact:true plus fromDate/toDate. compact returns `columns` once and one short array per sale in `rows` (same column names and values as the Excel the dashboard exports, Mexico time, no photos, no review notes, no number alerts). Walk every page until totalPages and check that you hold exactly totalCount different «ID Venta» before calculating; if a page arrives cut, repeat it with a smaller pageSize. Use a toDate before today, so new sales do not move the pages. If totalCount goes DOWN between pages, a sale left the range (it was corrected and submitted again): start over from page 1, or another sale will be missing. For a whole month or more it is faster for the person to download the Excel: dashboard › Ventas › Exportar.',
    {
      fromDate: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe('First day of the sales (YYYY-MM-DD, Mexico time, included)'),
      toDate: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe('Last day of the sales (YYYY-MM-DD, Mexico time, included)'),
      compact: z
        .boolean()
        .optional()
        .describe('true = one short row per sale, for spreadsheets and calculations; default false = everything about each sale'),
      status: z.enum(['PENDING', 'COMPLETED', 'FAILED', 'REJECTED']).optional().describe('Filter by verification status'),
      staffId: z.string().optional().describe('Only sales by this promoter (staffId)'),
      isPortabilidad: z.boolean().optional().describe('true = only portabilidades; false = only líneas nuevas'),
      search: z.string().optional().describe('Free text: ICCID, promoter name, or a 9 or 10 digit número de vinculación / portado'),
      pageSize: z.number().int().positive().max(100).optional().describe('Rows per page (default 20)'),
      pageNumber: z.number().int().positive().optional().describe('1-based page (default 1)'),
    },
    async ({ status, staffId, isPortabilidad, search, pageSize, pageNumber, fromDate, toDate, compact }) => {
      requireReviewAccess()
      // `parseRange` ignora una fecha imposible: aquí contestaría TODO el historial como si fuera ese periodo.
      const mala = [fromDate, toDate].find(d => d && !esUnDia(d))
      if (mala) return text({ ok: false, error: `La fecha ${mala} no existe. Va como AAAA-MM-DD.` })
      if (fromDate && toDate && fromDate > toDate) return text({ ok: false, error: 'La fecha de inicio va antes que la de fin.' })
      const res = await listOrgSaleVerifications(scope.activeOrg, {
        status: status as never,
        staffId,
        isPortabilidad,
        search,
        pageSize: pageSize ?? 20,
        pageNumber: pageNumber ?? 1,
        ...parseRange(fromDate, toDate),
      })
      if (!compact) return text(res)
      // En una sola línea: con la sangría de `text` cada celda ocuparía la suya.
      const rows = res.data.map(v => Object.values(COLUMNAS).map(celda => celda(v)))
      return text(JSON.stringify({ pagination: res.pagination, columns: Object.keys(COLUMNAS), rows }))
    },
  )

  // generic org-permission gate (requireReviewAccess already does this for sale-verifications:review)
  function requireOrgPermission(permission: string): void {
    // Same mcp:write kill-switch venue writes get via guard.requirePermission — org-level
    // writes (approve/reopen/edit a sale) must not escape it when enforcement is enabled.
    enforceWriteScope(scope, permission)
    for (const access of scope.perVenueAccess.values()) {
      if (access.organizationId === scope.activeOrg && hasPermission(access, permission)) return
    }
    throw new ScopeError(`Missing permission ${permission} in this organization`)
  }
  const puedeEn = (venueId: string, permiso: string) => {
    const access = scope.perVenueAccess.get(venueId)
    return !!access && hasPermission(access, permiso)
  }
  const comisionDe = (v: VentaComoEsta) => comisionDeLaVenta({ ...v, registradaAMano: v.payment.order?.type === 'MANUAL_ENTRY' })
  async function fetchSaleForPreview(saleVerificationId: string) {
    return prisma.saleVerification.findFirst({
      where: { id: saleVerificationId, venue: { organizationId: scope.activeOrg } },
      select: {
        id: true,
        status: true,
        isPortabilidad: true,
        venueId: true,
        linkingNumber: true,
        portedNumber: true,
        serialNumbers: true,
        createdAt: true,
        staff: { select: { firstName: true, lastName: true } },
        venue: { select: { name: true, timezone: true } },
        payment: { select: { amount: true } },
      },
    })
  }
  /** El rechazo de un servicio viaja con su código (p. ej. `PAYMENT_PROTECTED_BY_COST_PROTOCOL`, `LINKING_NUMBER_DISABLED`). */
  function failed(err: unknown) {
    const code = (err as { code?: unknown }).code
    if (code === LO_VISTO_CAMBIO) return text(YA_CAMBIO)
    return text({ ok: false, error: (err as Error).message, ...(typeof code === 'string' ? { code } : {}) })
  }

  /**
   * Corregir el número de vinculación y/o el portado, igual que el DASHBOARD: 10 dígitos, o 9 con `allowNineDigits`.
   * Va por su propio servicio (que guarda con fuente back-office y deja su bitácora); por eso nunca se mezcla con la
   * edición general: o se guardan los números o nada.
   */
  async function editSaleNumbers(
    sale: NonNullable<Awaited<ReturnType<typeof fetchSaleForPreview>>>,
    args: { linkingNumber?: string; portedNumber?: string; allowNineDigits?: boolean; reason: string; confirm?: boolean },
  ) {
    if (!(await isLinkingNumberEnabledForOrg(scope.activeOrg))) {
      return text({
        ok: false,
        code: 'LINKING_NUMBER_DISABLED',
        error: 'El número de vinculación no está activo en esta organización: no hay número que corregir.',
      })
    }
    if (args.portedNumber !== undefined && !sale.isPortabilidad) {
      return text({ ok: false, code: 'NOT_PORTABILIDAD', error: 'Esta venta no es de portabilidad: no lleva número portado.' })
    }
    const changes = (['linkingNumber', 'portedNumber'] as const).flatMap(field => {
      const raw = args[field]
      return raw === undefined ? [] : [{ field, from: sale[field] ?? null, to: normalizeLinkingNumber(raw) }]
    })
    if (changes.some(c => !isValidTerminalNumber(c.to))) {
      return text({
        ok: false,
        code: 'INVALID_LINKING_NUMBER',
        error: 'El número debe tener 10 dígitos (o 9, confirmado): sólo dígitos, sin el +52.',
      })
    }
    const otra = cayoEnOtro([sale.id, changes])
    if (otra) return otra
    const needsNineOk = !args.allowNineDigits && changes.some(c => c.to.length === 9)
    if (!args.confirm || needsNineOk) {
      const label = { linkingNumber: 'número de vinculación', portedNumber: 'número portado' }
      const lines = changes
        .map(c => (c.from ? `su ${label[c.field]} pasa de ${c.from} a ${c.to}` : `su ${label[c.field]} queda en ${c.to}`))
        .join('; ')
      return text({
        ok: false,
        requiresConfirmation: true,
        change: { saleVerificationId: sale.id, numbers: Object.fromEntries(changes.map(c => [c.field, { from: c.from, to: c.to }])) },
        message: `Se corrige ${cualVenta(sale)}: ${lines}. ${needsNineOk ? 'Tiene 9 dígitos. ¿Guardarlo así?' : 'Queda como corregido por administración.'}`,
        ...(needsNineOk ? { instruction: 'Si dice que sí, vuelve a pedirlo con allowNineDigits:true.' } : {}),
      })
    }
    try {
      const row = await setOrgSaleVerificationNumbers(scope.activeOrg, {
        saleVerificationId: sale.id,
        editedById: scope.staffId,
        linkingNumber: args.linkingNumber,
        portedNumber: args.portedNumber,
        allowNineDigits: args.allowNineDigits,
        reason: args.reason,
        visto: { linkingNumber: sale.linkingNumber, portedNumber: sale.portedNumber },
      })
      const updated = Object.fromEntries(changes.map(c => [c.field, row[c.field]]))
      await auditMcpWrite(scope, {
        action: 'SALE_VERIFICATION_EDITED_VIA_MCP',
        entity: 'SaleVerification',
        entityId: sale.id,
        venueId: sale.venueId,
        data: { ...updated, allowNineDigits: args.allowNineDigits === true, reason: args.reason },
      })
      return text({ ok: true, saleVerificationId: sale.id, updated })
    } catch (err) {
      return failed(err)
    }
  }

  const DECISION_MAP = { approve: 'APPROVE', reject: 'REJECT', reject_final: 'REJECT_FINAL' } as const
  /** Status each decision lands in — same table as the service (`DECISION_TARGET_STATUS`). */
  const DECISION_TARGET_STATUS = { approve: 'COMPLETED', reject: 'FAILED', reject_final: 'REJECTED' } as const

  server.tool(
    'review_sale_verification',
    'Approve or reject ONE PENDING sale verification (back-office documentation review — approving is what makes Walmart pay PlayTelecom for a sale). decision: "approve" → COMPLETED ("venta correcta"); "reject" → FAILED (the promoter re-uploads/corrects it on the TPV); "reject_final" → REJECTED (terminal loss). Only PENDING sales can be reviewed — if it is already COMPLETED, reopen it first; to fix data use edit_sale_verification. For "reject" you MUST give reviewNotes (min 5 chars) telling the promoter WHAT to fix; rejectionReasons are optional. Find the id with list_sale_verifications (it searches by ICCID / promoter). By DEFAULT this only PREVIEWS; call again with confirm:true. This WRITES — requires sale-verifications:review.',
    {
      saleVerificationId: z
        .string()
        .min(1)
        .describe(
          'The verification id (from a list_sale_verifications row with hasVerification:true — a row with false carries a payment id and will 404)',
        ),
      decision: z
        .enum(['approve', 'reject', 'reject_final'])
        .describe('approve → COMPLETED; reject → FAILED (promoter fixes on TPV); reject_final → REJECTED (terminal)'),
      rejectionReasons: z
        .array(
          z.enum([
            'REVIEW_PORTABILIDAD',
            'REVIEW_DUPLICATE_VINCULACION',
            'REVIEW_ILLEGIBLE_IMAGES',
            'REVIEW_MISSING_LINKING_IMAGE',
            'OTHER',
          ]),
        )
        .optional()
        .describe(
          'Optional categorization for the Walmart report. REVIEW_MISSING_LINKING_IMAGE = falta imagen de vinculación; REVIEW_PORTABILIDAD = falta imagen de portabilidad; REVIEW_DUPLICATE_VINCULACION = # de vinculación duplicada; REVIEW_ILLEGIBLE_IMAGES = imágenes ilegibles.',
        ),
      reviewNotes: z
        .string()
        .optional()
        .describe('Qué debe corregir el promotor — OBLIGATORIO (mín. 5 caracteres) cuando decision="reject"'),
      confirm: z.boolean().optional().describe('Must be true to actually apply; without it you get a preview'),
    },
    async ({ saleVerificationId, decision, rejectionReasons, reviewNotes, confirm }) => {
      requireOrgPermission('sale-verifications:review')
      const sale = await fetchSaleForPreview(saleVerificationId)
      if (!sale) return text({ ok: false, error: 'No encontré esa venta en tu organización.' })
      if (sale.status !== 'PENDING') {
        // Same outcome already on file → idempotent success (nothing to write, nothing to audit).
        // Mirrors the service's own no-op; a retry of the same decision must not read as a failure.
        if (sale.status === DECISION_TARGET_STATUS[decision]) {
          return text({
            ok: true,
            idempotent: true,
            saleVerificationId,
            decision: DECISION_MAP[decision],
            status: sale.status,
            message: `Esta venta ya estaba en ${sale.status}: la decisión "${decision}" ya se había aplicado. No se cambió nada.`,
          })
        }
        return text({
          ok: false,
          error: `Esta venta está en estado ${sale.status}, no PENDING. Solo se pueden aprobar/rechazar ventas PENDING. Si ya está COMPLETED y quieres re-evaluarla usa reopen_sale_verification; para corregir datos usa edit_sale_verification.`,
        })
      }
      if (decision === 'reject' && (reviewNotes?.trim().length ?? 0) < PROMOTER_FEEDBACK_MIN_CHARS) {
        return text({
          ok: false,
          error:
            'Para dejar la venta en "Revisar por promotor" escribe en reviewNotes qué debe corregir el promotor (mínimo 5 caracteres). Los rejectionReasons son opcionales.',
        })
      }
      const who = sale.staff ? `${sale.staff.firstName} ${sale.staff.lastName}`.trim() : 'sin promotor'
      const otro = cayoEnOtro([sale.id, who, sale.venue?.name ?? null, sale.payment ? String(sale.payment.amount) : null])
      if (otro) return otro
      if (!confirm) {
        return text({
          ok: false,
          requiresConfirmation: true,
          change: {
            saleVerificationId,
            from: 'PENDING',
            decision,
            promoter: who,
            store: sale.venue?.name ?? null,
            amount: sale.payment ? Number(sale.payment.amount) : null,
          },
          message: `Vas a ${decision === 'approve' ? 'APROBAR (→ COMPLETED, "venta correcta")' : decision === 'reject' ? 'RECHAZAR para corrección (→ FAILED, el promotor la corrige en el TPV)' : 'RECHAZAR DEFINITIVAMENTE (→ REJECTED, pérdida terminal)'} la venta de ${who}${sale.venue?.name ? ` en ${sale.venue.name}` : ''}. Confirma con el operador; luego vuelve a llamar con confirm:true.`,
        })
      }
      try {
        const result = await reviewOrgSaleVerification(scope.activeOrg, {
          saleVerificationId,
          reviewedById: scope.staffId,
          decision: DECISION_MAP[decision],
          rejectionReasons,
          reviewNotes,
        })
        // If the status moved between our preview read and the service call (race),
        // the service resolved it as a no-op: nothing was written, so nothing to audit.
        const noOp = (result as { idempotentNoOp?: true })?.idempotentNoOp === true
        if (!noOp) {
          await auditMcpWrite(scope, {
            action: 'SALE_VERIFICATION_REVIEWED_VIA_MCP',
            entity: 'SaleVerification',
            entityId: saleVerificationId,
            venueId: sale.venueId,
            data: { decision: DECISION_MAP[decision], rejectionReasons: rejectionReasons ?? [], reviewNotes: reviewNotes ?? null },
          })
        }
        return text({
          ok: true,
          ...(noOp ? { idempotent: true } : {}),
          saleVerificationId,
          decision: DECISION_MAP[decision],
          status: (result as { status?: string })?.status ?? null,
        })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  server.tool(
    'reopen_sale_verification',
    'Reopen an APPROVED (COMPLETED) sale verification — revert it to PENDING so the back-office can re-evaluate it. Only COMPLETED sales can be reopened. The SIM stays SOLD and the sale keeps its payment, but a commission the promoter already has for that sale is taken back at the next commission review if it is still not approved by then, and approving it later does not return it. reason is mandatory (≥5 chars). By DEFAULT this only PREVIEWS; call again with confirm:true. This WRITES — OWNER-only (requires sale-verifications:reopen).',
    {
      saleVerificationId: z.string().min(1).describe('The verification id (must currently be COMPLETED)'),
      reason: z.string().min(5).describe('Why you are reopening it (min 5 chars) — recorded in the audit log'),
      confirm: z.boolean().optional().describe('Must be true to actually apply; without it you get a preview'),
    },
    async ({ saleVerificationId, reason, confirm }) => {
      requireOrgPermission('sale-verifications:reopen')
      const sale = await ventaComoEsta(scope.activeOrg, saleVerificationId)
      if (!sale) return text({ ok: false, error: 'No encontré esa venta en tu organización.' })
      if (sale.status !== 'COMPLETED')
        return text({ ok: false, error: `Sólo se reabre una venta «Aprobada»; ésta está en «${ESTADO[sale.status]}».` })
      const comision = await comisionDe(sale)
      const deLaComision = queHaceLaComision(comision, sale, { status: 'PENDING' }, puedeEn(sale.venueId, 'cash-out:read'))
      const otra = cayoEnOtro([sale, enQueEsta(comision)])
      if (otra) return otra
      if (!confirm) {
        return text({
          ok: false,
          requiresConfirmation: true,
          change: { saleVerificationId, from: 'COMPLETED', to: 'PENDING' },
          message: [
            `Se reabre ${cualVenta(sale)}: pasa de «Aprobada» a «${ESTADO.PENDING}».`,
            sale.reviewedById && `Ya no dice que la revisó ${nombre(sale.reviewedBy)}.`,
            sale.reviewNotes && `Se borra el comentario que tenía: «${sale.reviewNotes}».`,
            'El SIM sigue vendido y el cobro no cambia.',
            deLaComision,
          ]
            .filter(Boolean)
            .join(' '),
        })
      }
      try {
        const result = await reopenOrgSaleVerification(scope.activeOrg, {
          saleVerificationId,
          reopenedById: scope.staffId,
          reason,
          visto: operationHash(sale),
        })
        await auditMcpWrite(scope, {
          action: 'SALE_VERIFICATION_REOPENED_VIA_MCP',
          entity: 'SaleVerification',
          entityId: saleVerificationId,
          venueId: sale.venueId,
          data: { reason },
        })
        return text({
          ok: true,
          saleVerificationId,
          status: (result as { status?: string })?.status ?? 'PENDING',
          message: `Quedó reabierta ${cualVenta(sale)}.${faltaSuComision(deLaComision)}`,
        })
      } catch (err) {
        return text(porQueNo(err))
      }
    },
  )

  server.tool(
    'edit_sale_verification',
    'Correct a sale verification (OWNER back-office fix): amount (PESOS), paymentForm (CASH/CARD/OTHER), isPortabilidad, and/or status (PENDING/COMPLETED/FAILED/REJECTED). reason is mandatory (≥5 chars). The amount also moves the order of that sale. Does NOT recompute a commission already given. ⚠️ Changing status AWAY from COMPLETED: a commission the promoter already has for that sale is taken back at the next commission review if it is still not approved by then. By DEFAULT this only PREVIEWS exactly what would be saved (or why it cannot be); call again with confirm:true. This WRITES — OWNER-only (requires sale-verifications:edit). Si status="FAILED" ("Revisar por promotor"), reviewNotes es obligatorio (mín. 5 caracteres). Cuando la organización tiene activado el número de vinculación, también corrige linkingNumber (número de vinculación) y/o portedNumber (número portado, sólo en una portabilidad): 10 dígitos, o 9 con allowNineDigits:true después de preguntarle al operador. Corrige el número en una edición aparte: si mandas un número junto con amount, paymentForm, isPortabilidad, status o reviewNotes, no se guarda nada.',
    {
      saleVerificationId: z.string().min(1).describe('The verification id'),
      amount: z
        .number()
        .min(0)
        .transform(sinRuido(2))
        .refine(isWholeCents, 'Hasta 2 decimales')
        .optional()
        .describe('New amount in PESOS (major units), e.g. 250'),
      paymentForm: z.enum(['CASH', 'CARD', 'OTHER']).optional().describe('Forma de pago'),
      isPortabilidad: z.boolean().optional().describe('true = portabilidad; false = línea nueva'),
      status: z.enum(['PENDING', 'COMPLETED', 'FAILED', 'REJECTED']).optional().describe('New verification status'),
      reason: z.string().min(5).describe('Why (min 5 chars) — recorded in the activity log'),
      reviewNotes: z.string().optional().describe('Qué debe corregir el promotor — OBLIGATORIO (mín. 5 caracteres) cuando status="FAILED"'),
      linkingNumber: z
        .string()
        .optional()
        .describe('Número de vinculación corregido (10 dígitos; 9 sólo con allowNineDigits:true). Sin otros campos'),
      portedNumber: z
        .string()
        .optional()
        .describe('Número portado corregido, sólo en una portabilidad (10 dígitos; 9 sólo con allowNineDigits:true). Sin otros campos'),
      allowNineDigits: z.boolean().optional().describe('true = el operador confirmó guardar un número de 9 dígitos'),
      confirm: z.boolean().optional().describe('Must be true to actually apply; without it you get a preview'),
    },
    async ({
      saleVerificationId,
      amount,
      paymentForm,
      isPortabilidad,
      status,
      reason,
      reviewNotes,
      linkingNumber,
      portedNumber,
      allowNineDigits,
      confirm,
    }) => {
      requireOrgPermission('sale-verifications:edit')
      const sale = await fetchSaleForPreview(saleVerificationId)
      if (!sale) return text({ ok: false, error: 'No encontré esa venta en tu organización.' })
      const hasNumbers = linkingNumber !== undefined || portedNumber !== undefined
      const hasOther = amount !== undefined || paymentForm !== undefined || isPortabilidad !== undefined || status !== undefined
      // Codex plan r1 #5: dos servicios en una llamada podrían dejar una parte guardada; se rechaza antes de escribir.
      // reviewNotes también cuenta: el camino de números no la guarda y se perdería en silencio.
      if (hasNumbers && (hasOther || reviewNotes !== undefined)) {
        return text({
          ok: false,
          error:
            'Corrige el número en una edición aparte: manda linkingNumber/portedNumber sin amount, paymentForm, isPortabilidad, status ni reviewNotes.',
        })
      }
      if (hasNumbers) return editSaleNumbers(sale, { linkingNumber, portedNumber, allowNineDigits, reason, confirm })
      if (!hasOther) {
        return text({
          ok: false,
          error: 'Indica al menos un campo a cambiar (amount, paymentForm, isPortabilidad, status, linkingNumber o portedNumber).',
        })
      }
      if (status === 'FAILED' && (reviewNotes?.trim().length ?? 0) < PROMOTER_FEEDBACK_MIN_CHARS) {
        return text({
          ok: false,
          error:
            'Para dejar la venta en "Revisar por promotor" escribe en reviewNotes qué debe corregir el promotor (mínimo 5 caracteres).',
        })
      }
      const cambio = { saleVerificationId, editedById: scope.staffId, amount, paymentForm, isPortabilidad, status, reason, reviewNotes }
      try {
        // Lo que se enseña sale de quien lo guarda: corre completo y se deshace. Si lo va a rechazar, se dice antes de pedir el sí.
        const ensayo = await ensayarEdicionDeVenta(scope.activeOrg, cambio)
        const { hoy, queda } = ensayo
        const comision = hoy.status !== queda.status || hoy.isPortabilidad !== queda.isPortabilidad ? await comisionDe(queda) : null
        const otra = cayoEnOtro([hoy, queda, enQueEsta(comision)])
        if (otra) return otra
        const deLaComision = queHaceLaComision(comision, hoy, queda, puedeEn(hoy.venueId, 'cash-out:read'))
        const frases = queCambia(hoy, queda)
        if (!frases.length) return text({ ok: false, error: 'Esa venta ya está así: no hay nada que cambiar.' })
        if (!confirm)
          return text({
            ok: false,
            requiresConfirmation: true,
            change: {
              saleVerificationId,
              from: { status: hoy.status, isPortabilidad: hoy.isPortabilidad, amount: Number(hoy.payment.amount) },
              to: { amount, paymentForm, isPortabilidad, status },
            },
            message: [
              `Se corrige ${cualVenta(hoy)}.`,
              ...frases,
              reviewNotes?.trim() &&
                queda.reviewNotes !== reviewNotes.trim() &&
                `El comentario «${reviewNotes.trim()}» no se guarda: sólo va en «${ESTADO.FAILED}» o «${ESTADO.REJECTED}».`,
              deLaComision,
            ]
              .filter(Boolean)
              .join(' '),
          })
        const result = await editOrgSaleVerification(scope.activeOrg, { ...cambio, visto: operationHash(ensayo) })
        await auditMcpWrite(scope, {
          action: 'SALE_VERIFICATION_EDITED_VIA_MCP',
          entity: 'SaleVerification',
          entityId: saleVerificationId,
          venueId: sale.venueId,
          data: { amount, paymentForm, isPortabilidad, status, reason },
        })
        return text({
          ok: true,
          saleVerificationId,
          updated: { amount, paymentForm, isPortabilidad, status },
          status: (result as { status?: string })?.status ?? null,
          message: `Quedó corregida ${cualVenta(hoy)}.${faltaSuComision(deLaComision)}`,
        })
      } catch (err) {
        // Codex R13-3: un cobro del protocolo de costo no cambia de dinero desde aquí (409 `PAYMENT_PROTECTED_BY_COST_PROTOCOL`):
        // el rechazo viaja con su código para que el operador sepa que va por reembolso/anulación, no por otra edición.
        return failed(err)
      }
    },
  )
}
