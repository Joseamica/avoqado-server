import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import prisma from '@/utils/prismaClient'
import type { McpScope } from '../scope'
import { hastaDecimales, sinRuido } from '../decimales'
import { createGuard } from '../guard'
import { noSePuede, text } from '../respond'
import { auditMcpWrite } from '../audit'
import { isWholeCents } from '@/services/product-variants/variantNaming'
import { createDiscount, updateDiscount } from '@/services/dashboard/discount.dashboard.service'
import { listarDescuentosAplicados } from '@/services/dashboard/descuentosAplicados.service'
import { aparatosQuePonenSoloElDescuento } from '@/services/dashboard/descuentoEnLaCaja/aparatos.service'
import type { ReceiptDevices } from '@/services/dashboard/receiptLayout/readiness.service'
import { validarCambioDeDescuento, valorAlEditar } from '@/services/dashboard/reglasDeDescuento'
import { formatoPesos } from '@/services/giftCards/giftCardLimits'
import { EN_LA_CAJA_SIN_CUPON, revisarCambio } from '@/services/shared/descuentoSoloEnLaCajaTx'
import { DIAS } from './loyaltyPromotions'

// D14 v2 (Codex r2 #2): los errores de tipo de los límites, en español; 0 y negativos los decide la regla única.
const limiteDeUsos = z
  .number({ invalid_type_error: 'El límite de usos debe ser un número' })
  .int('El límite de usos debe ser un número entero')
import { createCouponCode, exigirCodigoLibre } from '@/services/dashboard/coupon.dashboard.service'
import { planGateMessage } from '../planGate'
import { type Discount, DiscountType } from '@prisma/client'
import { es } from 'date-fns/locale'
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import { cayoEnOtro, siSeRepite } from '../loQueSeVio'

const DISCOUNT_TYPE_MAP: Record<string, DiscountType> = {
  percentage: DiscountType.PERCENTAGE,
  fixed_amount: DiscountType.FIXED_AMOUNT,
  comp: DiscountType.COMP,
}

/** Los premios de referidos comparten nombre entre sí («Premio de referidos 15 %») y nadie los edita: no son candidatos al buscar. */
const SIN_PREMIOS_DE_REFERIDOS = { OR: [{ source: null }, { source: { not: 'REFERRAL_TIER' } }] }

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

const EN_LOS_DEMAS = 'En el iPad todavía no se pone solo: ahí tu equipo lo escoge al cobrar.'
const SON_CAJAS = ['POS_ANDROID', 'TPV_ANDROID']
/**
 * Qué decir de las cajas (tabletas, PC y terminales de cobro); el iPad va aparte: todavía no hay versión que lo haga.
 * `donde` es en qué ventas entra: sin ninguna caja con la versión no hay, para no prometer nada.
 */
function lasCajas({ supporting, notSupporting }: ReceiptDevices): { cuantas: string; donde?: string } {
  const total = supporting + notSupporting.filter(a => SON_CAJAS.includes(a.platform)).length
  if (total === 0) return { cuantas: notSupporting.length ? EN_LOS_DEMAS : 'Todavía no vemos ninguna caja de este negocio.' }
  if (supporting === 0) return { cuantas: 'Ninguna de tus cajas tiene todavía la versión que lo pone sola: actualízalas primero.' }
  const conOtros = supporting + notSupporting.length > total
  const yOtros = conOtros ? ` ${EN_LOS_DEMAS}` : ''
  if (supporting < total)
    return {
      cuantas: `${supporting} de tus ${total} cajas ya ${supporting === 1 ? 'tiene' : 'tienen'} la versión que lo pone sola: en las demás tu equipo lo escoge al cobrar.${yOtros}`,
      donde: 'se pone solo en las ventas de los productos que participan, en cada caja que ya tenga la versión.',
    }
  return {
    cuantas: `${total === 1 ? 'Tu caja ya tiene' : `Tus ${total} cajas ya tienen`} la versión que lo pone sola.${yOtros}`,
    donde: `la caja lo pone sola en ${conOtros ? 'las' : 'todas las'} ventas de los productos que participan.`,
  }
}

type Alcance = Pick<Discount, 'scope' | 'targetItemIds' | 'targetCategoryIds'>
/** hz:2eb4740a:D15: ¿entra en algo que se agenda? La cuenta de una cita la abre el SERVIDOR, con el descuento de la hora de la cita. */
async function entraEnCitas(venueId: string, d: Alcance): Promise<boolean> {
  const porCategoria = d.scope === 'CATEGORY'
  const ids = porCategoria ? d.targetCategoryIds : d.targetItemIds
  const suyos = ids.length > 0 && (porCategoria ? { categoryId: { in: ids } } : { id: { in: ids } })
  const where = { venueId, active: true, type: { in: ['APPOINTMENTS_SERVICE' as const, 'CLASS' as const] }, ...suyos }
  return !!(await prisma.product.findFirst({ where, select: { id: true } }))
}
const EN_CITAS = 'En las citas entra al marcar la llegada, según la hora de la cita, sin importar la versión de tu caja.'

/** En qué entra, por su nombre. Sin lista entra en TODO: es lo más caro de prender sin querer, así que se dice antes del «sí». */
async function enQueEntra(venueId: string, d: Alcance): Promise<string> {
  const porCategoria = d.scope === 'CATEGORY'
  const ids = porCategoria ? d.targetCategoryIds : d.targetItemIds
  if (ids.length === 0) return 'Entra en todos tus productos.'
  const where = { venueId, id: { in: ids } }
  const nombre = { where, select: { name: true }, orderBy: { name: 'asc' as const } }
  const [total, filas] = porCategoria
    ? await Promise.all([prisma.menuCategory.count({ where }), prisma.menuCategory.findMany({ ...nombre, take: 5 })])
    : await Promise.all([prisma.product.count({ where }), prisma.product.findMany({ ...nombre, take: 5 })])
  const cuantos = `${total} ${porCategoria ? (total === 1 ? 'categoría' : 'categorías') : total === 1 ? 'producto' : 'productos'}`
  const nombres = filas.map(f => f.name).join(', ') + (total > filas.length ? ` y ${total - filas.length} más` : '')
  return `Entra en ${cuantos}${nombres ? `: ${nombres}` : ''}.`
}

/** Qué motivo decir: el que nadie escogió no es un descuento que alguien dio «sin motivo». */
const motivoLegible = (d: { reason: string | null; isAutomatic: boolean }) =>
  d.reason ?? (d.isAutomatic ? 'La puso sola la caja, la tienda en línea o una liga de pago' : 'Sin motivo')

export function registerDiscountTools(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)

  server.tool(
    'list_discounts',
    'Discounts & promotions configured in a venue you can access: name, type (PERCENTAGE = % off, FIXED_AMOUNT = money off, COMP = comp), value, conditions (minimum purchase, max discount, uses per customer), whether active, whether the ONLINE STORE applies it by itself, whether the REGISTER (POS) puts it by itself, and how many coupon codes it has. Defaults to active ones. Answers "¿qué promociones / descuentos tengo activos?". Pass venueId.',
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
          isAutomatic: true,
          autoApplyInPos: true,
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
          automatic: d.isAutomatic, // se aplica solo en la TIENDA EN LÍNEA
          autoApplyInPos: d.autoApplyInPos, // la CAJA lo pone sola
          couponCodes: d._count.couponCodes,
          ...(d.deactivatedReason ? { deactivatedReason: d.deactivatedReason } : {}),
        })),
      })
    },
  )

  server.tool(
    'list_applied_discounts',
    'Discounts that were actually GIVEN on sales in a venue you can access, for a period: totals and a breakdown by REASON (the reason the cashier picked at the POS when the venue requires one; "Sin motivo" when staff gave none; "La puso sola la caja…" when nobody picked it: the register, the online store or a payment link put it by itself), plus a page of the individual discounts with ticket number, discount name, amount (pesos), reason, comment, who applied it and who approved it. Answers "¿por qué se dieron descuentos esta semana?" / "¿cuánto se descontó por queja del cliente?". Dates are the venue\'s calendar days (YYYY-MM-DD); without dates, the last 30 days. Only live sales (not cancelled). Pass venueId.',
    {
      venueId: z.string().describe('Venue (must be in your scope)'),
      from: z.string().optional().describe('First day, YYYY-MM-DD (venue-local)'),
      to: z.string().optional().describe('Last day, YYYY-MM-DD (venue-local)'),
      reason: z
        .string()
        .optional()
        .describe(
          'Only this exact reason; use "__SIN_MOTIVO__" for the ones staff gave without a reason, "__AUTOMATICO__" for the ones nobody picked',
        ),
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
          porMotivo: r.porMotivo.map(m => ({ ...m, reason: motivoLegible(m) })),
          motivosRecortados: r.motivosRecortados,
          descuentos: r.rows.map(d => ({
            fecha: d.createdAt.toISOString(),
            folio: d.orderNumber,
            descuento: d.name,
            monto: d.amount,
            motivo: motivoLegible(d),
            automatico: d.isAutomatic,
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
    'Create a NEW discount / promotion in a venue you can access: name, type (percentage / fixed_amount / comp) and value — for percentage 0–100, for fixed_amount the money off, comp = full comp. Optionally a minimum purchase, a maximum discount cap, and whether it applies by itself in the online store. It is always for the WHOLE order, and the REGISTER cannot put one like that by itself: if they want that ("que se ponga solo en la caja"), do not create it here; the owner creates it in the dashboard (Promociones › Descuentos) by product or category. This WRITES — requires discounts:create. (Creating the promo is config; APPLYING it to a live order is a separate money-touching action.)',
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
      automatic: z.boolean().optional().describe('ONLINE STORE only: apply by itself to signed-in customers when conditions are met'),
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
            // hz:3d4be3d8:D3: aquí nace sin marcar para la caja; eso se prende aparte (`set_discount_auto_apply_in_pos`).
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
    'set_discount_auto_apply_in_pos',
    'Turn ON or OFF that the REGISTER (POS) puts an existing discount by itself on every sale of its products, without staff picking it ("se pone solo en la caja"), in a venue you can access. It also goes by itself on the bill of an appointment or class, by the time of the appointment, not of the arrival. Only a percentage discount on products or categories, without conditions, coupon codes or assigned customers, can go by itself: if it cannot, it answers why. This is NOT the online store (that is the automatic option of create_discount). It changes what customers pay, so by DEFAULT it only PREVIEWS; call again with confirm:true to apply. If the name matches several discounts it returns the candidates with their id. This WRITES — requires discounts:update.',
    {
      venueId: z.string().describe('Venue that owns the discount (must be in your scope)'),
      discount: z.string().min(1).describe('Discount name or part of it (see list_discounts), or the exact id of a returned candidate'),
      enabled: z.boolean().describe('true = the register puts it by itself; false = staff pick it at checkout'),
      confirm: z.boolean().optional().describe('Must be true to actually change it; without it you get a preview'),
    },
    async ({ venueId, discount, enabled, confirm }) => {
      const where = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('discounts:update', venueId) // el mismo permiso que editarlo en el panel
      const gate = await planGateMessage(venueId, 'PROMOTIONS', 'Las promociones') // PRO tier
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      const matches = await prisma.discount.findMany({
        where: {
          ...where,
          AND: [SIN_PREMIOS_DE_REFERIDOS, { OR: [{ id: discount }, { name: { contains: discount, mode: 'insensitive' as const } }] }],
        },
        select: {
          id: true,
          name: true,
          type: true,
          value: true,
          scope: true,
          targetItemIds: true,
          targetCategoryIds: true,
          active: true,
          autoApplyInPos: true,
          daysOfWeek: true,
          timeFrom: true,
          timeUntil: true,
          validFrom: true,
          validUntil: true,
          venue: { select: { timezone: true } },
        },
        take: 5,
      })
      const d = matches.find(m => m.id === discount) ?? matches[0]
      if (!d) return text({ ok: false, error: `No encontré un descuento que coincida con "${discount}".` })
      if (matches.length > 1 && d.id !== discount)
        return text({
          ok: false,
          ambiguous: true,
          error: `"${discount}" coincide con varios descuentos: escoge uno por su id.`,
          matches: matches.map(m => ({ id: m.id, name: m.name })),
        })

      const otro = cayoEnOtro(d)
      if (otro) return otro
      const ahora = new Date()
      const noEmpieza = d.validFrom !== null && d.validFrom > ahora
      const enCitas = enabled && (await entraEnCitas(venueId, d))
      const noEntra = !d.active
        ? 'Está apagado: la caja no lo pondrá hasta que lo actives.'
        : d.validUntil && d.validUntil < ahora
          ? `Su vigencia ya terminó: la caja no lo pondrá hasta que le cambies las fechas.${enCitas ? ' Una cita de cuando seguía vigente todavía lo lleva.' : ''}`
          : null
      if (d.autoApplyInPos === enabled) {
        const message = enabled
          ? [
              `«${d.name}» ya está marcado para ponerse solo en la caja.`,
              enCitas && d.active ? EN_CITAS : null,
              noEntra ?? (noEmpieza ? 'Su vigencia todavía no empieza.' : null),
              lasCajas(await aparatosQuePonenSoloElDescuento(venueId)).cuantas,
            ]
              .filter(Boolean)
              .join(' ')
          : `«${d.name}» ya no se pone solo en la caja.`
        return text({ ok: true, unchanged: true, message })
      }

      try {
        if (!confirm) {
          await revisarCambio(prisma, { venueId, discountId: d.id, cambio: { autoApplyInPos: enabled } }) // si no puede, su motivo
          const [from, to] = enabled ? ['no', 'sí'] : ['sí', 'no']
          const horas = d.timeFrom && d.timeUntil ? `de ${d.timeFrom} a ${d.timeUntil}` : ''
          const elDia = (f: Date) => `el ${formatInTimeZone(f, d.venue.timezone, "d 'de' MMMM 'de' yyyy", { locale: es })}`
          const hasta = d.validUntil && d.validUntil >= ahora ? `hasta ${elDia(d.validUntil)}` : ''
          const horario = [...d.daysOfWeek.map(dia => DIAS[dia]), horas, hasta].filter(Boolean).join(', ')
          const cajas = enabled ? lasCajas(await aparatosQuePonenSoloElDescuento(venueId)) : null
          const desdeCuando =
            noEntra ??
            (d.validFrom && noEmpieza
              ? `Su vigencia empieza ${elDia(d.validFrom)}${cajas?.donde ? `: desde ese día ${cajas.donde}` : '.'}`
              : cajas?.donde && `Desde ese momento ${cajas.donde}`)
          return text({
            ok: false,
            requiresConfirmation: true,
            change: { discount: d.name, label: 'Se pone solo en la caja', from, to },
            message: [
              `«${d.name}» (${Number(d.value)} %): se pone solo en la caja: ${from} → ${to}.`,
              enabled ? await enQueEntra(venueId, d) : null,
              enCitas ? EN_CITAS : null,
              enabled && horario ? `Sólo ${horario}.` : null,
              enabled ? desdeCuando : 'La caja deja de ponerlo sola: tu equipo lo escoge al cobrar.',
              cajas?.cuantas,
            ]
              .filter(Boolean)
              .join(' '),
          })
        }
        // Al prenderlo va completo lo que el dueño vio, como lo manda el panel: si alguien lo cambia después de compararlo, no se prende otra cosa.
        const { type, scope: alcance, targetItemIds, targetCategoryIds, daysOfWeek, timeFrom, timeUntil, validFrom, validUntil } = d
        const loQueVio = {
          type,
          value: Number(d.value),
          scope: alcance,
          targetItemIds,
          targetCategoryIds,
          daysOfWeek,
          timeFrom,
          timeUntil,
          validFrom,
          validUntil,
        }
        const updated = await updateDiscount(venueId, d.id, { autoApplyInPos: enabled, ...(enabled && loQueVio) })
        await auditMcpWrite(scope, {
          action: 'DISCOUNT_UPDATED',
          entity: 'Discount',
          entityId: d.id,
          venueId,
          data: { name: updated.name, autoApplyInPos: updated.autoApplyInPos },
        })
        return text({ ok: true, discount: { id: d.id, name: updated.name, enabled: updated.autoApplyInPos } })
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
        where: { ...where, name: { contains: discountName, mode: 'insensitive' as const }, AND: [SIN_PREMIOS_DE_REFERIDOS] },
        select: { id: true, name: true, autoApplyInPos: true },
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
      if (matches[0].autoApplyInPos) return text({ ok: false, error: EN_LA_CAJA_SIN_CUPON })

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
