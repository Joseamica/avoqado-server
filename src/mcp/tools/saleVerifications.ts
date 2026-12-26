import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { hasPermission } from '@/services/access/access.service'
import prisma from '@/utils/prismaClient'
import type { McpScope } from '../scope'
import { sinRuido } from '../decimales'
import { ScopeError, enforceWriteScope } from '../guard'
import { cayoEnOtro } from '../loQueSeVio'
import { text } from '../respond'
import { auditMcpWrite } from '../audit'
import { isWholeCents } from '@/services/product-variants/variantNaming'
import { PROMOTER_FEEDBACK_MIN_CHARS } from '@/services/dashboard/sale-verification.dashboard.service'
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
  setOrgSaleVerificationNumbers,
} from '@/services/dashboard/sale-verification.org.dashboard.service'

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
    'List INDIVIDUAL sale verifications (the back-office approval queue) for your organization — the per-sale detail behind the confirmed-sales counters. Each row is one sale with its status (PENDING/COMPLETED/FAILED/REJECTED), the promoter, the store, the SIM(s), and — when not approved — WHY. Filter by status (e.g. FAILED = las que el promotor debe corregir; REJECTED = rechazadas), by promoter (staffId), by portabilidad, or free `search` (ICCID / promoter name). When the organization has the número de vinculación turned on, each row also carries linkingNumber (número de vinculación) and portedNumber (número portado), who set each one (…Source: TPV, BACKOFFICE, EXTERNAL_SALE, IMPORT) and when (…SetAt), and numberAlerts: LINKING_DUPLICATE (la vinculación ya está registrada en otra venta, con cuál; el número portado sí puede repetirse), NOT_10_DIGITS, LINKING_MISSING / PORTED_MISSING; and a `search` of 9 or 10 digits (spaces or dashes allowed) finds the sale by its número de vinculación or portado. Answers "muéstrame las ventas en revisión / rechazadas y por qué", "¿qué tiene pendiente de corregir el promotor X?". Paginated. Serialized-inventory / PlayTelecom back-office. IMPORTANT: a row with hasVerification:false is a payment that was recorded WITHOUT its sale verification (no SIM, no promoter, no photos) — its `id` is the PAYMENT id, not a verification id, so it CANNOT be approved, rejected or edited. Report those rows as incomplete sales that need support; never pass their id to review_sale_verification.',
    {
      status: z.enum(['PENDING', 'COMPLETED', 'FAILED', 'REJECTED']).optional().describe('Filter by verification status'),
      staffId: z.string().optional().describe('Only sales by this promoter (staffId)'),
      isPortabilidad: z.boolean().optional().describe('true = only portabilidades; false = only líneas nuevas'),
      search: z.string().optional().describe('Free text: ICCID, promoter name, or a 9 or 10 digit número de vinculación / portado'),
      pageSize: z.number().int().positive().max(100).optional().describe('Rows per page (default 20)'),
      pageNumber: z.number().int().positive().optional().describe('1-based page (default 1)'),
    },
    async ({ status, staffId, isPortabilidad, search, pageSize, pageNumber }) => {
      requireReviewAccess()
      const res = await listOrgSaleVerifications(scope.activeOrg, {
        status: status as never,
        staffId,
        isPortabilidad,
        search,
        pageSize: pageSize ?? 20,
        pageNumber: pageNumber ?? 1,
      })
      return text(res)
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
        staff: { select: { firstName: true, lastName: true } },
        venue: { select: { name: true } },
        payment: { select: { amount: true } },
      },
    })
  }
  /** El rechazo de un servicio viaja con su código (p. ej. `PAYMENT_PROTECTED_BY_COST_PROTOCOL`, `LINKING_NUMBER_DISABLED`). */
  function failed(err: unknown) {
    const code = (err as { code?: unknown }).code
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
    const needsNineOk = !args.allowNineDigits && changes.some(c => c.to.length === 9)
    if (!args.confirm || needsNineOk) {
      const label = { linkingNumber: 'número de vinculación', portedNumber: 'número portado' }
      const lines = changes.map(c => `${label[c.field]} ${c.from ?? '(vacío)'} → ${c.to}`).join('; ')
      return text({
        ok: false,
        requiresConfirmation: true,
        change: { saleVerificationId: sale.id, numbers: Object.fromEntries(changes.map(c => [c.field, { from: c.from, to: c.to }])) },
        message: needsNineOk
          ? `Vas a CORREGIR en la venta ${sale.id}: ${lines}. Tiene 9 dígitos. ¿Guardarlo así? Pregúntale al operador; si dice que sí, vuelve a llamar con allowNineDigits:true y confirm:true.`
          : `Vas a CORREGIR en la venta ${sale.id}: ${lines}. Queda como corregido por el back-office. Confirma con el operador; luego vuelve a llamar con confirm:true.`,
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
    'Reopen an APPROVED (COMPLETED) sale verification — revert it to PENDING so the back-office can re-evaluate it. Only COMPLETED sales can be reopened. The SIM stays SOLD and no money moves — this only changes the documentation-review state. reason is mandatory (≥5 chars). By DEFAULT this only PREVIEWS; call again with confirm:true. This WRITES — OWNER-only (requires sale-verifications:reopen).',
    {
      saleVerificationId: z.string().min(1).describe('The verification id (must currently be COMPLETED)'),
      reason: z.string().min(5).describe('Why you are reopening it (min 5 chars) — recorded in the audit log'),
      confirm: z.boolean().optional().describe('Must be true to actually apply; without it you get a preview'),
    },
    async ({ saleVerificationId, reason, confirm }) => {
      requireOrgPermission('sale-verifications:reopen')
      const sale = await fetchSaleForPreview(saleVerificationId)
      if (!sale) return text({ ok: false, error: 'No encontré esa venta en tu organización.' })
      if (sale.status !== 'COMPLETED') {
        return text({ ok: false, error: `Solo se pueden reabrir ventas COMPLETED (esta está en estado ${sale.status}).` })
      }
      if (!confirm) {
        return text({
          ok: false,
          requiresConfirmation: true,
          change: { saleVerificationId, from: 'COMPLETED', to: 'PENDING' },
          message: `Vas a REABRIR (→ PENDING) la venta ${saleVerificationId}. El SIM sigue vendido y no se mueve dinero. Confirma con el operador; luego vuelve a llamar con confirm:true.`,
        })
      }
      try {
        const result = await reopenOrgSaleVerification(scope.activeOrg, { saleVerificationId, reopenedById: scope.staffId, reason })
        await auditMcpWrite(scope, {
          action: 'SALE_VERIFICATION_REOPENED_VIA_MCP',
          entity: 'SaleVerification',
          entityId: saleVerificationId,
          venueId: sale.venueId,
          data: { reason },
        })
        return text({ ok: true, saleVerificationId, status: (result as { status?: string })?.status ?? 'PENDING' })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  server.tool(
    'edit_sale_verification',
    'Correct a sale verification (OWNER back-office fix): amount (PESOS), paymentForm (CASH/CARD/OTHER), isPortabilidad, and/or status (PENDING/COMPLETED/FAILED/REJECTED). reason is mandatory (≥5 chars). Does NOT recompute commissions. ⚠️ Changing status AWAY from COMPLETED can claw back the promoter\'s Cash Out commission on the next reconciliation. By DEFAULT this only PREVIEWS; call again with confirm:true. This WRITES — OWNER-only (requires sale-verifications:edit). Si status="FAILED" ("Revisar por promotor"), reviewNotes es obligatorio (mín. 5 caracteres). Cuando la organización tiene activado el número de vinculación, también corrige linkingNumber (número de vinculación) y/o portedNumber (número portado, sólo en una portabilidad): 10 dígitos, o 9 con allowNineDigits:true después de preguntarle al operador. Corrige el número en una edición aparte: si mandas un número junto con amount, paymentForm, isPortabilidad, status o reviewNotes, no se guarda nada.',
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
      if (!confirm) {
        const willClawback = status != null && status !== 'COMPLETED' && sale.status === 'COMPLETED'
        return text({
          ok: false,
          requiresConfirmation: true,
          change: {
            saleVerificationId,
            from: { status: sale.status, isPortabilidad: sale.isPortabilidad, amount: sale.payment ? Number(sale.payment.amount) : null },
            to: { amount, paymentForm, isPortabilidad, status },
          },
          message: `Vas a EDITAR la venta ${saleVerificationId}.${willClawback ? ' ⚠️ Cambiar el estado fuera de COMPLETED hará clawback de la comisión Cash Out del promotor en la próxima reconciliación.' : ''} Confirma con el operador; luego vuelve a llamar con confirm:true.`,
        })
      }
      try {
        const result = await editOrgSaleVerification(scope.activeOrg, {
          saleVerificationId,
          editedById: scope.staffId,
          amount,
          paymentForm,
          isPortabilidad,
          status,
          reason,
          reviewNotes,
        })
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
        })
      } catch (err) {
        // Codex R13-3: un cobro del protocolo de costo no cambia de dinero desde aquí (409 `PAYMENT_PROTECTED_BY_COST_PROTOCOL`):
        // el rechazo viaja con su código para que el operador sepa que va por reembolso/anulación, no por otra edición.
        return failed(err)
      }
    },
  )
}
