import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import prisma from '@/utils/prismaClient'
import type { McpScope } from '../scope'
import { hastaDecimales, sinRuido } from '../decimales'
import { createGuard } from '../guard'
import { noSePuede, text } from '../respond'
import { auditMcpWrite } from '../audit'
import { isWholeCents } from '@/services/product-variants/variantNaming'
import { createDiscount } from '@/services/dashboard/discount.dashboard.service'
import { listarDescuentosAplicados } from '@/services/dashboard/descuentosAplicados.service'
import { validarCambioDeDescuento, valorAlEditar } from '@/services/dashboard/reglasDeDescuento'
import { formatoPesos } from '@/services/giftCards/giftCardLimits'

// D14 v2 (Codex r2 #2): los errores de tipo de los límites, en español; 0 y negativos los decide la regla única.
const limiteDeUsos = z
  .number({ invalid_type_error: 'El límite de usos debe ser un número' })
  .int('El límite de usos debe ser un número entero')
import { createCouponCode, exigirCodigoLibre } from '@/services/dashboard/coupon.dashboard.service'
import { planGateMessage } from '../planGate'
import { DiscountType } from '@prisma/client'
import { fromZonedTime } from 'date-fns-tz'
import { cayoEnOtro, siSeRepite } from '../loQueSeVio'

const DISCOUNT_TYPE_MAP: Record<string, DiscountType> = {
  percentage: DiscountType.PERCENTAGE,
  fixed_amount: DiscountType.FIXED_AMOUNT,
  comp: DiscountType.COMP,
}

/**
 * Parse a coupon validity date to a real UTC instant. A bare `YYYY-MM-DD` is resolved in the
 * VENUE timezone (start-of-day, or end-of-day for `validUntil`) — NEVER via `new Date('YYYY-MM-DD')`,
 * which is host-tz midnight and shifts the day a whole calendar day in prod (Node runs UTC). A full
 * ISO 8601 timestamp is trusted as given. Returns null on an unparseable input (M4 fix).
 */
function parseCouponDate(input: string, tz: string, endOfDay: boolean): Date | null {
  if (/^\d{4}-\d{2}-\d{2}$/.test(input)) {
    return fromZonedTime(`${input}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}`, tz)
  }
  const d = new Date(input)
  return isNaN(d.getTime()) ? null : d
}

export function registerDiscountTools(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)

  server.tool(
    'list_discounts',
    'Discounts & promotions configured in a venue you can access: name, type (PERCENTAGE = % off, FIXED_AMOUNT = money off, COMP = comp), value, conditions (minimum purchase, max discount, uses per customer), whether active, and how many coupon codes it has. Defaults to active ones. Answers "¿qué promociones / descuentos tengo activos?". Pass venueId.',
    {
      venueId: z.string().describe('Venue whose discounts to list (must be in your scope)'),
      includeInactive: z.boolean().optional().describe('Also include inactive/deactivated discounts'),
      limit: z.number().int().positive().max(100).optional().describe('Max to return (default 50)'),
    },
    async ({ venueId, includeInactive, limit }) => {
      const where = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('discounts:read', venueId) // read gate — mirror the dashboard's checkPermission
      const discounts = await prisma.discount.findMany({
        where: { ...where, ...(includeInactive ? {} : { active: true }) },
        select: {
          name: true,
          type: true,
          value: true,
          minPurchaseAmount: true,
          maxDiscountAmount: true,
          maxUsesPerCustomer: true,
          active: true,
          deactivatedReason: true,
          _count: { select: { couponCodes: true } },
        },
        orderBy: [{ active: 'desc' }, { name: 'asc' }],
        take: limit ?? 50,
      })
      return text({
        venueId,
        count: discounts.length,
        discounts: discounts.map(d => ({
          name: d.name,
          type: d.type, // PERCENTAGE | FIXED_AMOUNT | COMP
          value: Number(d.value), // % (0–100) for PERCENTAGE, else money amount
          minPurchase: d.minPurchaseAmount != null ? Number(d.minPurchaseAmount) : null,
          maxDiscount: d.maxDiscountAmount != null ? Number(d.maxDiscountAmount) : null,
          maxUsesPerCustomer: d.maxUsesPerCustomer,
          active: d.active,
          couponCodes: d._count.couponCodes,
          ...(d.deactivatedReason ? { deactivatedReason: d.deactivatedReason } : {}),
        })),
      })
    },
  )

  server.tool(
    'list_applied_discounts',
    'Discounts that were actually GIVEN on sales in a venue you can access, for a period: totals and a breakdown by REASON (the reason the cashier picked at the POS when the venue requires one; "Sin motivo" when none), plus a page of the individual discounts with ticket number, discount name, amount (pesos), reason, comment, who applied it and who approved it. Answers "¿por qué se dieron descuentos esta semana?" / "¿cuánto se descontó por queja del cliente?". Dates are the venue\'s calendar days (YYYY-MM-DD); without dates, the last 30 days. Only live sales (not cancelled). Pass venueId.',
    {
      venueId: z.string().describe('Venue (must be in your scope)'),
      from: z.string().optional().describe('First day, YYYY-MM-DD (venue-local)'),
      to: z.string().optional().describe('Last day, YYYY-MM-DD (venue-local)'),
      reason: z.string().optional().describe('Only this exact reason; use "__SIN_MOTIVO__" for discounts without a reason'),
      page: z.number().int().min(1).optional().describe('Page of the list (default 1)'),
      pageSize: z.number().int().min(1).max(100).optional().describe('Rows per page (default 50, max 100)'),
    },
    async ({ venueId, from, to, reason, page, pageSize }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('reports:read', venueId) // mismo candado que el reporte «Descuentos» del dashboard
      try {
        // El MCP siempre usa el día de negocio (4:00 a. m. a 3:59:59.999, hz:117e7d39:D6).
        const r = await listarDescuentosAplicados(venueId, { from, to, reason, page, pageSize, diaDeNegocio: true })
        return text({
          ok: true,
          periodo: { from: r.from.toISOString(), to: r.to.toISOString() },
          totales: r.totales,
          porMotivo: r.porMotivo.map(m => ({ ...m, reason: m.reason ?? 'Sin motivo' })),
          motivosRecortados: r.motivosRecortados,
          descuentos: r.rows.map(d => ({
            fecha: d.createdAt.toISOString(),
            folio: d.orderNumber,
            descuento: d.name,
            monto: d.amount,
            motivo: d.reason ?? 'Sin motivo',
            comentario: d.reasonComment,
            aplico: d.appliedBy,
            aprobo: d.authorizedBy,
          })),
          pagination: r.pagination,
        })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  server.tool(
    'create_discount',
    'Create a NEW discount / promotion in a venue you can access: name, type (percentage / fixed_amount / comp) and value — for percentage 0–100, for fixed_amount the money off, comp = full comp. Optionally a minimum purchase, a maximum discount cap, and whether it applies automatically. This WRITES — requires discounts:create. (Creating the promo is config; APPLYING it to a live order is a separate money-touching action.)',
    {
      venueId: z.string().describe('Venue to create the discount in (must be in your scope)'),
      name: z.string().min(1).describe('Promotion name, e.g. "2x1 martes"'),
      type: z.enum(['percentage', 'fixed_amount', 'comp']).describe('How the discount works'),
      value: z.number().min(0).describe('For percentage: 0–100. For fixed_amount: money off. For comp: ignored.'),
      description: z.string().optional().describe('Description'),
      minPurchase: z
        .number()
        .min(0)
        .transform(sinRuido(2))
        .refine(isWholeCents, 'Hasta 2 decimales')
        .optional()
        .describe('Minimum purchase amount to qualify'),
      maxDiscount: z
        .number()
        .min(0)
        .transform(sinRuido(2))
        .refine(isWholeCents, 'Hasta 2 decimales')
        .optional()
        .describe('Maximum discount amount (cap)'),
      automatic: z.boolean().optional().describe('Apply automatically when conditions are met'),
      confirm: z.boolean().optional().describe('Required to actually create an AUTOMATIC discount; without it you get a preview'),
    },
    async ({ venueId, name, type, value: pedido, description, minPurchase, maxDiscount, automatic, confirm }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('discounts:create', venueId) // write gate (per-venue role)
      const gate = await planGateMessage(venueId, 'PROMOTIONS', 'Las promociones') // PRO tier
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      // Un monto va en centavos; un porcentaje, hasta 4 decimales. Se redondea UNA vez, desde lo que se pidió (hz:39ee10e9:D4, Codex r17).
      const decimales = type === 'fixed_amount' ? 2 : 4
      const value = sinRuido(decimales)(pedido)
      const [cabe, motivo] = hastaDecimales(decimales)
      if (!cabe(value)) return text({ ok: false, error: motivo })
      // A percentage discount caps at 100% — nothing else enforces this (a 500% typo would zero out + overshoot the order).
      if (type === 'percentage' && value > 100) {
        return text({
          ok: false,
          error: `Un descuento porcentual no puede ser mayor a 100% (pediste ${value}%). Para un monto fijo usa type:"fixed_amount".`,
        })
      }
      // Confirm-gate an AUTOMATIC discount (M3): in the online store it applies BY ITSELF, with no
      // staff action, so a mis-created one silently discounts real sales. Manual discounts (staff must
      // pick them per order) are benign config and execute directly.
      // Lo que se guarda: una cortesía siempre es del 100 %, se pida el número que se pida.
      const guardado = valorAlEditar(null, { type: DISCOUNT_TYPE_MAP[type], value }) ?? value
      if (automatic === true && !confirm) {
        const cortesia = type === 'comp'
        const quita =
          (type === 'fixed_amount' ? formatoPesos(guardado) : `el ${guardado} %`) +
          ' de la cuenta (sin contar combos, promociones ni paquetes)' +
          (maxDiscount !== undefined ? `, hasta ${formatoPesos(maxDiscount)}` : '') +
          (minPurchase ? `, en cuentas de ${formatoPesos(minPurchase)} o más` : '')
        const otroNumero = cortesia && value !== 0 && value !== guardado
        siSeRepite()
        return text({
          ok: false,
          requiresConfirmation: true,
          preview: {
            name,
            type: DISCOUNT_TYPE_MAP[type],
            value: guardado,
            ...(otroNumero ? { requestedValue: value } : {}),
            ...(description ? { description } : {}),
            automatic: true,
            minPurchase: minPurchase ?? null,
            maxDiscount: maxDiscount ?? null,
          },
          message: [
            `Se crea ${cortesia ? 'la cortesía' : 'el descuento'} «${name}»: quita ${quita}.`,
            otroNumero ? `Pediste ${value}, pero una cortesía siempre es del 100 %.` : null,
            description ? `Su descripción será «${description}»: es sólo texto, no cambia cuándo se aplica.` : null,
            'Queda activo desde ahora.',
            // hz:3d4be3d8:D3: hoy ninguna caja ni terminal lo pone sola. Si eso cambia, cambia también esta frase.
            'En tu tienda en línea se aplica solo a quien entra con su cuenta; en la caja y en la terminal, tu equipo lo escoge.',
          ]
            .filter(Boolean)
            .join(' '),
        })
      }
      try {
        // Discount.createdById apunta a la membresía (StaffVenue.id), no a la persona: la del dashboard resuelve lo mismo.
        // Un dueño de la organización puede no tener membresía en esa sucursal; entonces el descuento queda sin autor.
        const membership = await prisma.staffVenue.findUnique({
          where: { staffId_venueId: { staffId: scope.staffId, venueId } },
          select: { id: true },
        })
        const d = await createDiscount(
          venueId,
          {
            name,
            type: DISCOUNT_TYPE_MAP[type],
            value,
            ...(description ? { description } : {}),
            ...(minPurchase !== undefined ? { minPurchaseAmount: minPurchase } : {}),
            ...(maxDiscount !== undefined ? { maxDiscountAmount: maxDiscount } : {}),
            ...(automatic !== undefined ? { isAutomatic: automatic } : {}),
          },
          membership?.id,
          scope.staffId,
        )
        await auditMcpWrite(scope, {
          action: 'DISCOUNT_CREATED',
          entity: 'Discount',
          entityId: d.id,
          venueId,
          data: { name, type: DISCOUNT_TYPE_MAP[type], value: automatic === true ? guardado : value },
        })
        // El que no es automático contesta como siempre: así lo revisó el directorio de Claude y OpenAI.
        return text({
          ok: true,
          discount: { id: d.id, name: d.name, type: DISCOUNT_TYPE_MAP[type], value: automatic === true ? guardado : value },
        })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  server.tool(
    'create_coupon',
    'Create a NEW coupon code for an EXISTING discount/promotion in a venue you can access (e.g. code "VERANO20" on the "Verano" discount). Find the discount by name. Optionally limit total uses, uses per customer, a minimum purchase, and a validity window. Customers redeem the code at checkout. This WRITES — requires coupons:create.',
    {
      venueId: z.string().describe('Venue that owns the discount (must be in your scope)'),
      discountName: z.string().min(1).describe('Name of the existing discount this code belongs to (see list_discounts)'),
      code: z.string().min(2).describe('The coupon code customers will type, e.g. "VERANO20"'),
      maxUses: limiteDeUsos.optional().describe('Total redemptions allowed, 1 or more (omit = unlimited)'),
      maxUsesPerCustomer: limiteDeUsos.optional().describe('Redemptions allowed per customer, 1 or more'),
      minPurchase: z
        .number()
        .min(0)
        .transform(sinRuido(2))
        .refine(isWholeCents, 'Hasta 2 decimales')
        .optional()
        .describe('Minimum purchase to redeem'),
      validFrom: z.string().optional().describe('Valid from — AAAA-MM-DD (venue-local start of day) or full ISO 8601'),
      validUntil: z.string().optional().describe('Valid until — AAAA-MM-DD (venue-local end of day) or full ISO 8601'),
      confirm: z.boolean().optional().describe('Required to actually create the coupon; without it you get a preview'),
    },
    async ({ venueId, discountName, code, maxUses, maxUsesPerCustomer, minPurchase, validFrom, validUntil, confirm }) => {
      const where = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('coupons:create', venueId) // write gate (per-venue role)
      // D14 v2: la regla de límites es la única del SERVIDOR (antes `.positive()` respondía en inglés).
      const limiteInvalido = validarCambioDeDescuento(null, { maxUses, maxUsesPerCustomer })
      if (limiteInvalido) return text({ ok: false, error: limiteInvalido })
      const gate = await planGateMessage(venueId, 'PROMOTIONS', 'Las promociones') // PRO tier
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      const matches = await prisma.discount.findMany({
        // Los premios de referidos no llevan cupón y comparten nombre entre sí («Premio de referidos 15 %»): no son candidatos.
        where: {
          ...where,
          name: { contains: discountName, mode: 'insensitive' as const },
          AND: [{ OR: [{ source: null }, { source: { not: 'REFERRAL_TIER' } }] }],
        },
        select: { id: true, name: true },
        take: 5,
      })
      if (matches.length === 0)
        return text({
          ok: false,
          error: `No encontré un descuento que coincida con "${discountName}". Créalo primero con create_discount.`,
        })
      if (matches.length > 1) {
        return text({
          ok: false,
          ambiguous: true,
          error: `"${discountName}" coincide con varios descuentos — sé más específico.`,
          matches: matches.map(m => m.name),
        })
      }

      // M4: parse the validity window venue-local (never bare new Date()) and validate it.
      const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
      const tz = venue?.timezone || 'America/Mexico_City'
      let vf: Date | undefined
      let vu: Date | undefined
      if (validFrom) {
        const d = parseCouponDate(validFrom, tz, false)
        if (!d) return text({ ok: false, error: `validFrom inválido: "${validFrom}". Usa AAAA-MM-DD o una fecha ISO 8601.` })
        vf = d
      }
      if (validUntil) {
        const d = parseCouponDate(validUntil, tz, true)
        if (!d) return text({ ok: false, error: `validUntil inválido: "${validUntil}". Usa AAAA-MM-DD o una fecha ISO 8601.` })
        vu = d
      }
      if (vf && vu && vf >= vu) {
        return text({
          ok: false,
          error: `El rango de validez es inválido: validFrom (${validFrom}) debe ser anterior a validUntil (${validUntil}).`,
        })
      }

      const normalizedCode = code.trim().toUpperCase()
      // M3: confirm-gate — a coupon is an immediately-live, customer-redeemable money-off code.
      const otro = cayoEnOtro(matches[0].id)
      if (otro) return otro
      if (!confirm) {
        const no = await noSePuede(() => exigirCodigoLibre(code))
        if (no) return no
        return text({
          ok: false,
          requiresConfirmation: true,
          preview: {
            code: normalizedCode,
            discount: matches[0].name,
            maxUses: maxUses ?? null,
            maxUsesPerCustomer: maxUsesPerCustomer ?? null,
            minPurchase: minPurchase ?? null,
            validFrom: vf?.toISOString() ?? null,
            validUntil: vu?.toISOString() ?? null,
          },
          message: `Vas a crear el cupón "${normalizedCode}" sobre el descuento "${matches[0].name}"${minPurchase ? `, con compra mínima de $${minPurchase.toFixed(2)}` : ''} — los clientes podrán canjearlo de inmediato. Confirma con confirm:true.`,
        })
      }

      try {
        const coupon = await createCouponCode(venueId, {
          discountId: matches[0].id,
          code: normalizedCode,
          ...(maxUses !== undefined ? { maxUses } : {}),
          ...(maxUsesPerCustomer !== undefined ? { maxUsesPerCustomer } : {}),
          ...(minPurchase !== undefined ? { minPurchaseAmount: minPurchase } : {}),
          ...(vf ? { validFrom: vf } : {}),
          ...(vu ? { validUntil: vu } : {}),
        })
        await auditMcpWrite(scope, {
          action: 'COUPON_CREATED',
          entity: 'CouponCode',
          entityId: (coupon as { id: string }).id,
          venueId,
          data: { code: normalizedCode, discount: matches[0].name },
        })
        return text({ ok: true, coupon: { code: normalizedCode, discount: matches[0].name, maxUses: maxUses ?? null } })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )
}
